import 'server-only';

import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { AppDb, AppTx } from '@/utils/db/client';
import {
  campaignGangs,
  customGangTypes,
  fighterEffectModifiers,
  fighterEffects,
  fighterEffectTypes,
  fighterSkills,
  fighters,
  gangs,
  gangTypes,
  skills,
  vehicles,
} from '@/utils/db/schema';
import { grantedSkillsFromEffect } from '@/utils/effect-modifiers';
import { requiredHatredTarget } from '@/utils/injuryTarget';
import type { FighterEffect, FighterEffectModifier } from '@/types/fighter-effect';

/** Categories a fighter's injury can come from. An N26 vehicle is a fighter, so its lasting damage is too. */
const INJURY_CATEGORIES = ['injuries', 'rig-glitches', 'lasting damages'];

/** Stat adjustments typed into the edit modals: one +1 and one -1 type per stat */
const USER_EFFECT_CATEGORY_ID = '3d582ae1-2c18-4e1a-93a9-0c7c5731a96a';

type EffectTypeRow = typeof fighterEffectTypes.$inferSelect;
type ModifierTemplate = { id: string; stat_name: string | null; default_numeric_value: number | null; operation: string | null };

/** An effect type with its default modifiers, as readEffectTypes returns it */
type EffectTypeWithModifiers = Pick<EffectTypeRow, 'id' | 'effect_name' | 'type_specific_data' | 'sort_order'> & {
  fighter_effect_type_modifiers: ModifierTemplate[];
};

/** A modifier to store on the effect: one of the type's defaults, or a caller's value */
type EffectModifierValues = { stat_name: string | null; numeric_value: number | null; operation: string | null };

export type InsertedEffect = Omit<FighterEffect, 'fighter_effect_modifiers'>
  & Required<Pick<FighterEffect, 'fighter_effect_type_id' | 'type_specific_data' | 'created_at'>>
  & { fighter_effect_modifiers: Required<FighterEffectModifier>[] };

type EffectToInsert = {
  effectType: EffectTypeWithModifiers;
  fighterId: string | null;
  vehicleId: string | null;
  fighterEquipmentId?: string | null;
  targetEquipmentId?: string | null;
  fighterSkillId?: string | null;
  /** Replaces the type's data; null stores none */
  typeSpecificData?: EffectTypeRow['type_specific_data'];
  /** Picks from, or replaces, the type's default modifiers */
  modifiers?: (defaults: (EffectModifierValues & { id: string })[]) => EffectModifierValues[];
};

/** Effect types with their category and default modifiers, in one query */
export function readEffectTypes(tx: AppDb | AppTx, where: SQL | undefined) {
  return tx.query.fighterEffectTypes.findMany({
    columns: { id: true, effect_name: true, type_specific_data: true, sort_order: true, fighter_effect_category_id: true },
    where,
    with: {
      fighter_effect_category: { columns: { category_name: true } },
      fighter_effect_type_modifiers: { columns: { id: true, stat_name: true, default_numeric_value: true, operation: true } },
    },
  });
}

export async function readEffectType(tx: AppDb | AppTx, effectTypeId: string) {
  const [effectType] = await readEffectTypes(tx, eq(fighterEffectTypes.id, effectTypeId));
  if (!effectType) throw new Error('The provided fighter effect type ID does not exist');
  return effectType;
}

/** The gang owner, whoever adds the effect (e.g. an arbitrator), so they can edit and remove it */
function gangOwner(effect: { fighterId: string | null; vehicleId: string | null }) {
  return effect.fighterId
    ? sql`(select ${gangs.user_id} from ${gangs} join ${fighters} on ${fighters.gang_id} = ${gangs.id} where ${fighters.id} = ${effect.fighterId})`
    : sql`(select ${gangs.user_id} from ${gangs} join ${vehicles} on ${vehicles.gang_id} = ${gangs.id} where ${vehicles.id} = ${effect.vehicleId})`;
}

/**
 * Adds effects of the given types to fighters or N23 vehicles, with the types'
 * default modifiers and, on a fighter, the skills they grant, in two statements
 * however many there are: the effects with their skills, then the modifiers.
 * The modifiers can't join the first: their RLS policy looks up the effect, and
 * a statement doesn't see its own inserts. The skills are always new rows, as
 * grantSkillsForEffects does: reusing one the fighter already has would let
 * removing the effect delete it. fighter_effect_id cascades them away.
 *
 * Run it in withUserWrite, so the tables' RLS policies decide who may add them.
 */
export async function insertEffectsFromTypes(tx: AppTx, effects: EffectToInsert[]): Promise<InsertedEffect[]> {
  if (effects.length === 0) return [];

  // Ids made here, so the skills and modifiers can name their effect without reading it back
  const rows = effects.map((effect) => {
    const defaults = effect.effectType.fighter_effect_type_modifiers.map((modifier) => ({
      id: modifier.id,
      stat_name: modifier.stat_name,
      numeric_value: modifier.default_numeric_value,
      operation: modifier.operation,
    }));
    return { id: randomUUID(), effect, modifiers: effect.modifiers ? effect.modifiers(defaults) : defaults };
  });

  // N23 vehicle-only effects grant nothing; on N26 a vehicle is a fighter.
  // Zero cost: the effect's credits_increase already drives rating.
  const skillRows = rows.flatMap(({ id, effect }) => effect.fighterId
    ? grantedSkillsFromEffect(effect.effectType).map((skillId) => ({
        fighter_id: effect.fighterId,
        skill_id: skillId,
        user_id: gangOwner(effect),
        credits_increase: 0,
        xp_cost: 0,
        is_advance: false,
        fighter_effect_id: id,
      }))
    : []
  );
  const base = skillRows.length > 0
    ? tx.with(tx.$with('granted_skills').as(tx.insert(fighterSkills).values(skillRows)))
    : tx;

  const inserted = await base
    .insert(fighterEffects)
    .values(rows.map(({ id, effect }) => ({
      id,
      fighter_id: effect.fighterId,
      vehicle_id: effect.vehicleId,
      fighter_effect_type_id: effect.effectType.id,
      effect_name: effect.effectType.effect_name,
      type_specific_data: effect.typeSpecificData !== undefined ? effect.typeSpecificData : effect.effectType.type_specific_data,
      sort_order: effect.effectType.sort_order,
      user_id: gangOwner(effect),
      fighter_equipment_id: effect.fighterEquipmentId ?? null,
      target_equipment_id: effect.targetEquipmentId ?? null,
      fighter_skill_id: effect.fighterSkillId ?? null,
    })))
    .returning();

  const modifierRows = rows.flatMap(({ id, modifiers }) => modifiers.map((modifier) => ({
    fighter_effect_id: id,
    stat_name: modifier.stat_name,
    numeric_value: modifier.numeric_value,
    operation: modifier.operation ?? 'add',
  })));
  const modifiers = modifierRows.length === 0 ? [] : await tx
    .insert(fighterEffectModifiers)
    .values(modifierRows)
    .returning({
      id: fighterEffectModifiers.id,
      fighter_effect_id: fighterEffectModifiers.fighter_effect_id,
      stat_name: fighterEffectModifiers.stat_name,
      numeric_value: fighterEffectModifiers.numeric_value,
      operation: fighterEffectModifiers.operation,
    });

  const byId = new Map(inserted.map((effect) => [effect.id, effect]));
  return rows.map(({ id, effect }) => {
    const row = byId.get(id)!;
    return {
      id,
      effect_name: row.effect_name ?? '',
      fighter_effect_type_id: effect.effectType.id,
      fighter_equipment_id: row.fighter_equipment_id,
      fighter_effect_modifiers: modifiers.filter((modifier) => modifier.fighter_effect_id === id),
      type_specific_data: row.type_specific_data,
      sort_order: row.sort_order,
      created_at: row.created_at,
    } as InsertedEffect;
  });
}

export async function insertEffectFromType(tx: AppTx, effect: EffectToInsert): Promise<InsertedEffect> {
  const [inserted] = await insertEffectsFromTypes(tx, [effect]);
  return inserted;
}

/** Names of granted skills, one per id, for responses that list them */
export async function grantedSkillNames(tx: AppTx, effects: { type_specific_data?: unknown }[]) {
  const skillIds = effects.flatMap(grantedSkillsFromEffect);
  if (skillIds.length === 0) return [];
  const rows = await tx.select({ id: skills.id, name: skills.name }).from(skills).where(inArray(skills.id, skillIds));
  const names = new Map(rows.map((row) => [row.id, row.name ?? '']));
  return skillIds.map((skillId) => ({ skill_id: skillId, skill_name: names.get(skillId) ?? '' }));
}

/**
 * Adds an equipment's effect: one it comes with, a chosen upgrade, or an upgrade
 * on another of the fighter's items (`targetEquipmentId`). `checkDuplicate`
 * refuses an effect the item already has on that target.
 */
export async function insertEquipmentEffect(
  tx: AppTx,
  params: {
    effectTypeId: string;
    fighterId: string | null;
    vehicleId: string | null;
    fighterEquipmentId: string;
    targetEquipmentId?: string | null;
    checkDuplicate?: boolean;
  }
): Promise<InsertedEffect> {
  const [effectType, [existing]] = await Promise.all([
    readEffectType(tx, params.effectTypeId),
    params.checkDuplicate
      ? tx
          .select({ id: fighterEffects.id })
          .from(fighterEffects)
          .where(and(
            eq(fighterEffects.fighter_equipment_id, params.fighterEquipmentId),
            eq(fighterEffects.fighter_effect_type_id, params.effectTypeId),
            params.targetEquipmentId ? eq(fighterEffects.target_equipment_id, params.targetEquipmentId) : undefined,
          ))
          .limit(1)
      : [],
  ]);
  if (existing) throw new Error('Effect already exists');

  return insertEffectFromType(tx, {
    effectType,
    fighterId: params.fighterId,
    vehicleId: params.vehicleId,
    fighterEquipmentId: params.fighterEquipmentId,
    targetEquipmentId: params.targetEquipmentId,
  });
}

/**
 * Stores a fighter's or vehicle's typed stat adjustments, e.g. { movement: 2 },
 * as 'user' effects holding the typed value, not the type's ±1. Returns how
 * many it added; a stat with no matching type is skipped.
 */
export async function insertStatAdjustments(
  tx: AppTx,
  params: {
    fighterId: string | null;
    vehicleId: string | null;
    adjustments: Record<string, number>;
  }
): Promise<number> {
  const userTypes = await readEffectTypes(tx, eq(fighterEffectTypes.fighter_effect_category_id, USER_EFFECT_CATEGORY_ID));

  const effects = Object.entries(params.adjustments).flatMap(([statName, delta]): EffectToInsert[] => {
    const value = Number(delta);
    const effectType = value
      ? userTypes.find((type) => type.fighter_effect_type_modifiers.some((modifier) =>
          modifier.stat_name === statName && Math.sign(modifier.default_numeric_value ?? 0) === Math.sign(value)))
      : undefined;
    if (!effectType) return [];
    return [{
      effectType,
      fighterId: params.fighterId,
      vehicleId: params.vehicleId,
      typeSpecificData: null,
      modifiers: () => [{ stat_name: statName, numeric_value: value, operation: null }],
    }];
  });

  await insertEffectsFromTypes(tx, effects);
  return effects.length;
}

/** Fields stored on the injury for its Hatred (X) target; snapshots, not kept in sync on rename. */
async function hatredTargetData(
  tx: AppTx,
  effectType: EffectTypeWithModifiers,
  gangId: string,
  targetId: string
): Promise<Record<string, string | null>> {
  const kind = requiredHatredTarget(effectType.type_specific_data);
  if (!kind) throw new Error('This lasting injury does not take a Hatred target');

  const sharesCampaign = async (otherGangId: string) => {
    const other = alias(campaignGangs, 'other');
    const [row] = await tx
      .select({ id: campaignGangs.id })
      .from(campaignGangs)
      .innerJoin(other, eq(other.campaign_id, campaignGangs.campaign_id))
      .where(and(
        eq(campaignGangs.gang_id, gangId),
        eq(campaignGangs.status, 'ACCEPTED'),
        eq(other.gang_id, otherGangId),
        eq(other.status, 'ACCEPTED'),
      ))
      .limit(1);
    return !!row;
  };

  let name: string | null;
  let colour: string | null = null;

  if (kind === 'gang') {
    if (targetId === gangId) throw new Error("Hatred target gang cannot be the fighter's own gang");
    if (!(await sharesCampaign(targetId))) throw new Error("Hatred target gang must share a campaign with the fighter's gang");
    const [gang] = await tx.select({ name: gangs.name, colour: gangs.gang_colour }).from(gangs).where(eq(gangs.id, targetId));
    if (!gang) throw new Error('Hatred target gang does not exist');
    name = gang.name;
    colour = gang.colour;
  } else if (kind === 'gang_type') {
    // Global catalog, so no campaign check (works in skirmish). Official types
    // in the fighter's edition only, or an N23 type could land on an N26 fighter.
    const [gang] = await tx
      .select({ editionId: gangTypes.edition_id, customEditionId: customGangTypes.edition_id })
      .from(gangs)
      .leftJoin(gangTypes, eq(gangTypes.id, gangs.gang_type_id))
      .leftJoin(customGangTypes, eq(customGangTypes.id, gangs.custom_gang_type_id))
      .where(eq(gangs.id, gangId));
    const [gangType] = await tx
      .select({ name: gangTypes.gang_type })
      .from(gangTypes)
      .where(and(eq(gangTypes.id, targetId), eq(gangTypes.edition_id, gang.editionId ?? gang.customEditionId!)));
    name = gangType?.name ?? null;
    if (!name) throw new Error("Hatred target gang type does not exist in the fighter's edition");
  } else {
    const [fighter] = await tx.select({ name: fighters.fighter_name, gangId: fighters.gang_id }).from(fighters).where(eq(fighters.id, targetId));
    if (!fighter?.gangId) throw new Error('Hatred target fighter does not exist');
    if (fighter.gangId === gangId) throw new Error("Hatred target fighter cannot belong to the fighter's own gang");
    if (!(await sharesCampaign(fighter.gangId))) {
      throw new Error("Hatred target fighter must belong to a gang sharing a campaign with the fighter's gang");
    }
    name = fighter.name;
  }

  return {
    hatred_target_kind: kind,
    hatred_target_id: targetId,
    hatred_target_name: name,
    hatred_target_colour: colour,
  };
}

/** The injured fighter's gang, and the injury type, checked to be one */
export async function readInjuryContext(tx: AppDb | AppTx, fighterId: string, injuryTypeId: string) {
  const [[fighter], effectType] = await Promise.all([
    tx
      .select({
        gangId: gangs.id,
        sameInjuries: sql<number>`(select count(*)::int from ${fighterEffects} where ${fighterEffects.fighter_id} = ${fighters.id} and ${fighterEffects.fighter_effect_type_id} = ${injuryTypeId})`,
      })
      .from(fighters)
      .innerJoin(gangs, eq(gangs.id, fighters.gang_id))
      .where(eq(fighters.id, fighterId)),
    readEffectType(tx, injuryTypeId),
  ]);
  if (!fighter) throw new Error('Fighter not found');
  if (!INJURY_CATEGORIES.includes(effectType.fighter_effect_category?.category_name ?? '')) {
    throw new Error('The provided fighter effect type is not an injury, rig glitch or lasting damage');
  }
  return { fighter, effectType };
}

/**
 * Adds a lasting injury, rig glitch or (N26) lasting damage to a fighter. Run it
 * in withUserWrite. The fighter's first Partially Deafened adds no Leadership
 * modifier; later ones do. Pass `context` when the caller has read it already.
 */
export async function insertFighterInjury(
  tx: AppTx,
  params: {
    fighterId: string;
    injuryTypeId: string;
    targetEquipmentId?: string | null;
    /** Optional: skirmish play has no opponent to name */
    hatredTargetId?: string | null;
    context?: Awaited<ReturnType<typeof readInjuryContext>>;
  }
): Promise<InsertedEffect> {
  const { fighter, effectType } = params.context ?? await readInjuryContext(tx, params.fighterId, params.injuryTypeId);

  const typeSpecificData = {
    ...(effectType.type_specific_data as Record<string, EffectTypeRow['type_specific_data']> | null),
    ...(params.hatredTargetId && await hatredTargetData(tx, effectType, fighter.gangId, params.hatredTargetId)),
  };

  const isFirstPartiallyDeafened = effectType.effect_name === 'Partially Deafened' && fighter.sameInjuries === 0;

  return insertEffectFromType(tx, {
    effectType,
    fighterId: params.fighterId,
    vehicleId: null,
    fighterEquipmentId: params.targetEquipmentId,
    typeSpecificData,
    modifiers: (defaults) => defaults.filter((modifier) => !(isFirstPartiallyDeafened && modifier.stat_name === 'leadership')),
  });
}
