import 'server-only';

import { createClient } from "@/utils/supabase/server";
import { eq } from 'drizzle-orm';
import { getAppDb, withUserWrite, type AppTx } from '@/utils/db/client';
import { fighterDefaults, fighterExoticBeasts, fighters } from '@/utils/db/schema';
import { insertFighterDefaults, planFighterDefaults, readFighterDefaults, readPlannedEquipment } from '@/utils/fighter-defaults';
import { syncSubtypeGrants } from '@/utils/fighter-subtype-grants';
import type { InsertedEffect } from '@/utils/fighter-effect-inserts';
import { invalidateFighter } from '@/utils/cache-tags';
import { beastCost } from '@/utils/fighter-cost';
import { fighterRowCostTarget, STATUS_COLUMNS, type FighterCostTarget } from '@/utils/fighter-status';
import { isBeastWargear } from '@/types/equipment';

/** Embed for a fighter_equipment row: the fighters it grants, with what was added to them. */
export const GRANTED_FIGHTERS_COLUMNS = `
  granted_fighters:fighter_exotic_beasts!fk_fighter_equipment_cascade (
    fighter_pet_id,
    pet:fighters!fighter_pet_id (
      fighter_equipment!fighter_id (purchase_cost),
      fighter_effects (type_specific_data)
    )
  )
`;

/**
 * The fighters a stash item keeps in the stash with it, and the stash value their
 * gear and effects add (see fighterCostTarget). Only an item that is not beast
 * wargear does (the Trazior Pattern Sentry Gun's card); a beast goes to its owner.
 * Pass the row's GRANTED_FIGHTERS_COLUMNS, read before the item is removed: the
 * delete cascades to them.
 */
export function stashItemFighters(
  equipmentCategory: string | null | undefined,
  grantedFighters: any[]
): { ids: string[]; gearValue: number } {
  const kept = isBeastWargear(equipmentCategory) ? [] : grantedFighters;
  const gearValue = kept.reduce((sum: number, { pet }: any) =>
    sum +
    (pet?.fighter_equipment ?? []).reduce((s: number, item: any) => s + (item.purchase_cost || 0), 0) +
    (pet?.fighter_effects ?? []).reduce((s: number, effect: any) => s + (effect.type_specific_data?.credits_increase || 0), 0),
  0);
  return { ids: kept.map((link: { fighter_pet_id: string }) => link.fighter_pet_id), gearValue };
}

/**
 * What the beasts an item comes with add to their owner's cost, as beastCost counts it.
 * Read it before the item is removed, since the delete cascades to them. `equipment` is
 * their gear, which moves to the stash with the item. `rest` is their fighter type cost,
 * skills, effects and cost adjustment, which stay on the owner. `costTarget` is where
 * the owner's cost counts.
 */
export async function itemBeastsCost(
  fighterEquipmentId: string
): Promise<{ equipment: number; rest: number; costTarget: FighterCostTarget }> {
  const links = await getAppDb().query.fighterExoticBeasts.findMany({
    columns: {},
    where: (link, { eq }) => eq(link.fighter_equipment_id, fighterEquipmentId),
    with: {
      fighters: { columns: STATUS_COLUMNS },
      pet: {
        columns: { cost_adjustment: true, ...STATUS_COLUMNS },
        with: {
          fighter_types: { columns: { cost: true } },
          fighter_equipment: { columns: { purchase_cost: true } },
          fighter_skills: { columns: { credits_increase: true } },
          fighter_effects: { columns: { type_specific_data: true } },
        },
      },
    },
  });

  let equipment = 0;
  let rest = 0;
  for (const { pet } of links) {
    const cost = pet && beastCost({
      ...pet,
      base_cost: pet.fighter_types?.cost,
      equipment_stashed: false,
      equipment: pet.fighter_equipment,
      skills: pet.fighter_skills,
      effects: pet.fighter_effects,
    });
    if (!cost) continue;
    equipment += cost.equipment;
    rest += cost.total - cost.equipment;
  }
  const owner = links[0]?.fighters;
  return { equipment, rest, costTarget: owner ? fighterRowCostTarget({ ...owner, beast_link: null }) : 'none' };
}

/**
 * A beast's cost rolls up into its owner, so changing a beast invalidates the
 * OWNER's cached data, not just its own. Callers fire this after any mutation
 * that could alter a beast's cost.
 *
 * Only 3% of fighters are beasts, so pass `fighterPetId` whenever the caller
 * already holds the fighters row — `null` skips the lookup entirely. Omit it
 * only when the row isn't at hand; the lookup then runs as before.
 * (`fighters.fighter_pet_id` is a safe predicate: no fighter has a link row
 * without it set.)
 *
 * maybeSingle() rather than single(), which would make PostgREST return
 * PGRST116 for every ordinary fighter.
 */
export async function invalidateBeastOwnerCache(
  fighterId: string,
  gangId: string,
  supabase: any,
  fighterPetId?: string | null
) {
  if (fighterPetId === null) return;

  // fighters.fighter_pet_id is the PK of the link row, so a supplied value is a
  // direct primary-key read; without one, fall back to scanning by pet id.
  const query = supabase.from('fighter_exotic_beasts').select('fighter_owner_id');
  const { data: ownerData } = await (fighterPetId
    ? query.eq('id', fighterPetId)
    : query.eq('fighter_pet_id', fighterId)
  ).maybeSingle();

  // fighter_owner_id is nullable: a beast created into the gang stash has no
  // owner fighter, so there is nothing to invalidate.
  if (ownerData?.fighter_owner_id) {
    invalidateFighter(ownerData.fighter_owner_id, gangId);
  }
}

export interface ExoticBeastCreationParams {
  /** A catalog item's id, or a custom item's in customEquipmentId. */
  equipmentId?: string | null;
  customEquipmentId?: string | null;
  ownerFighterId: string | null;  // null for items that keep their fighter in the stash
  gangId: string;
  /** The gang owner, who owns the new rows (not the buyer, e.g. an arbitrator) */
  userId: string;
  /** The signed-in user, whose RLS policies decide whether the rows may be written */
  writerId: string;
  fighterEquipmentId: string; // The equipment that grants the beast
}

/**
 * A fighter created for an item, with what it adds: to its owner's cost, or, for a
 * fighter kept in the stash, to the item's stash value.
 */
export interface CreatedFamiliar {
  id: string;
  credits: number;
}

/** The type columns a beast copies, the same for a catalog and a custom type */
const BEAST_TYPE_COLUMNS = {
  id: true, fighter_type: true, fighter_subtypes: true, cost: true,
  movement: true, weapon_skill: true, ballistic_skill: true, strength: true, toughness: true, wounds: true,
  initiative: true, attacks: true, leadership: true, cool: true, willpower: true, intelligence: true, save: true,
  special_rules: true, starting_xp: true, free_skill: true,
} as const;

/**
 * What creating the fighters an item comes with takes: each one's type, and its type's
 * default skills and equipment. Empty for the many items that come with none.
 */
export async function readExoticBeasts(item: { equipmentId?: string | null; customEquipmentId?: string | null }) {
  const equipmentColumn = item.customEquipmentId ? 'custom_equipment_id' : 'equipment_id';
  const equipmentId = item.customEquipmentId ?? item.equipmentId;
  if (!equipmentId) throw new Error('No equipment to create a beast for');

  // Every signed-in user may read these tables, so they are read with no claims
  const db = getAppDb();
  const beastConfigs = await db.query.exoticBeasts.findMany({
    columns: { fighter_type_id: true, custom_fighter_type_id: true },
    where: (beast, { eq }) => eq(beast[equipmentColumn], equipmentId),
    with: {
      fighter_type: { columns: BEAST_TYPE_COLUMNS },
      custom_fighter_type: { columns: BEAST_TYPE_COLUMNS },
    },
  });

  return Promise.all(beastConfigs.map(async (config) => {
    const fighterType = config.fighter_type ?? config.custom_fighter_type;
    if (!fighterType) throw new Error('The fighter type of an exotic beast was not found');
    const defaults = await (config.custom_fighter_type_id
      ? readFighterDefaults(db, fighterDefaults.custom_fighter_type_id, config.custom_fighter_type_id)
      : readFighterDefaults(db, fighterDefaults.fighter_type_id, config.fighter_type_id!));
    const plan = planFighterDefaults(defaults);
    return { config, fighterType, plan, catalog: await readPlannedEquipment(db, plan) };
  }));
}

export type ExoticBeastsToCreate = Awaited<ReturnType<typeof readExoticBeasts>>;

/**
 * Creates the fighters an item comes with (an exotic beast or pet, or the Trazior Pattern
 * Sentry Gun's card), each with its type's default skills, equipment and the equipment's
 * fixed effects, as Add Fighter gives a new fighter (but not the equipment that gear itself
 * comes with). Run it in withUserWrite, in the
 * caller's transaction, so a beast is never saved without its gear. Afterwards, sync
 * the subtypes each one's insertedEffects grant.
 */
export async function insertExoticBeasts(
  tx: AppTx,
  beasts: ExoticBeastsToCreate,
  item: Pick<ExoticBeastCreationParams, 'ownerFighterId' | 'gangId' | 'userId' | 'fighterEquipmentId'>
): Promise<Array<CreatedFamiliar & { insertedEffects: InsertedEffect[] }>> {
  const created: Array<CreatedFamiliar & { insertedEffects: InsertedEffect[] }> = [];
  for (const { config, fighterType, plan, catalog } of beasts) {
    const [beast] = await tx.insert(fighters).values({
      fighter_name: fighterType.fighter_type,
      fighter_type: fighterType.fighter_type,
      fighter_type_id: config.fighter_type_id,
      custom_fighter_type_id: config.custom_fighter_type_id,
      // From the fighter type, so each edition gets its own name for this
      // (N23 'Exotic Beast', N26 'Pet') without branching on the edition,
      // and a type that is no beast (the Trazior Pattern Sentry Gun) gets none.
      fighter_subtypes: (fighterType.fighter_subtypes ?? []) as string[],
      gang_id: item.gangId,
      user_id: item.userId,
      credits: 0,
      movement: fighterType.movement,
      weapon_skill: fighterType.weapon_skill,
      ballistic_skill: fighterType.ballistic_skill,
      strength: fighterType.strength,
      toughness: fighterType.toughness,
      wounds: fighterType.wounds,
      initiative: fighterType.initiative,
      attacks: fighterType.attacks,
      leadership: fighterType.leadership,
      cool: fighterType.cool,
      willpower: fighterType.willpower,
      intelligence: fighterType.intelligence,
      save: fighterType.save ?? null,
      special_rules: (fighterType.special_rules as string[] | null) || [],
      free_skill: fighterType.free_skill,
      // A beast is recruited like any other fighter, so it starts on its
      // type's Starting XP and records that as its recruitment value. The
      // column has no default, so omitting starting_xp would store NULL —
      // N/A, a model that can never gain XP — for every beast and pet.
      xp: fighterType.starting_xp ?? 0,
      starting_xp: fighterType.starting_xp ?? null,
    }).returning({ id: fighters.id });

    const { insertedEffects, effectsCost } = await insertFighterDefaults(
      tx, { id: beast.id, gangId: item.gangId, userId: item.userId }, plan, catalog
    );

    // The ownership record, and the beast's link to it for cascade deletion
    const [ownership] = await tx.insert(fighterExoticBeasts).values({
      fighter_owner_id: item.ownerFighterId,
      fighter_pet_id: beast.id,
      fighter_equipment_id: item.fighterEquipmentId,
    }).returning({ id: fighterExoticBeasts.id });
    await tx.update(fighters).set({ fighter_pet_id: ownership.id }).where(eq(fighters.id, beast.id));

    created.push({
      id: beast.id,
      insertedEffects,
      // A fighter kept in the stash has no cost of its own: its item's cost is stash value.
      // Nor does a custom beast: its owner pays the item's cost, not the type's own.
      // Its gear's effects count either way, as fighter-cost.ts counts them.
      credits: (item.ownerFighterId && !config.custom_fighter_type_id ? fighterType.cost || 0 : 0) + effectsCost,
    });
  }
  return created;
}

/**
 * Creates the fighters an item comes with (see insertExoticBeasts), in a transaction of
 * their own, for an item that was already bought.
 *
 * @returns The created fighters' ids and what each adds to the gang's rating or stash value
 */
export async function createExoticBeastsForEquipment(
  params: ExoticBeastCreationParams
): Promise<CreatedFamiliar[]> {
  const beasts = await readExoticBeasts(params);
  if (beasts.length === 0) return [];

  const created = await withUserWrite(params.writerId, (tx) => insertExoticBeasts(tx, beasts, params));

  // Default gear can grant a subtype, as on a new fighter
  const supabase = await createClient();
  for (const beast of created) {
    await syncSubtypeGrants(supabase, beast.id, { granted: beast.insertedEffects });
  }

  return created.map(({ id, credits }) => ({ id, credits }));
}
