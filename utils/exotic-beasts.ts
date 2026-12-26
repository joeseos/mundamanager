import 'server-only';

import { createClient } from "@/utils/supabase/server";
import { getAppDb } from '@/utils/db/client';
import { invalidateFighter } from '@/utils/cache-tags';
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
  ownerFighterName: string | null;
  gangId: string;
  userId: string;
  fighterEquipmentId: string; // The equipment that grants the beast
}

/** A fighter created for an item, with what it adds to the gang's rating. */
export interface CreatedFamiliar {
  id: string;
  credits: number;
}

export interface ExoticBeastCreationResult {
  success: boolean;
  createdFamiliars: CreatedFamiliar[];
  error?: string;
}

/**
 * Creates exotic beasts for equipment that grants them
 * Used when equipment is purchased, moved from stash, or added as default equipment to a fighter
 * 
 * @param params - The parameters needed to create the exotic beast
 * @returns Promise containing success status and the created fighters' ids and rating
 */
export async function createExoticBeastsForEquipment(
  params: ExoticBeastCreationParams
): Promise<ExoticBeastCreationResult> {
  try {
    const equipmentColumn = params.customEquipmentId ? 'custom_equipment_id' : 'equipment_id';
    const equipmentId = params.customEquipmentId ?? params.equipmentId;
    if (!equipmentId) throw new Error('No equipment to create a beast for');

    // Nearly every purchase asks and almost no equipment grants a beast, so the
    // check runs over the direct connection and the full read only when it does.
    const grantsBeast = await getAppDb().query.exoticBeasts.findFirst({
      columns: { id: true },
      where: (beast, { eq }) => eq(beast[equipmentColumn], equipmentId),
    });
    if (!grantsBeast) {
      return { success: true, createdFamiliars: [] };
    }

    const supabase = await createClient();
    const createdFamiliars: CreatedFamiliar[] = [];

    const { data: beastConfigs } = await supabase
      .from('exotic_beasts')
      .select(`
        *,
        fighter_types (
          id,
          fighter_type,
          fighter_subtypes,
          cost,
          movement,
          weapon_skill,
          ballistic_skill,
          strength,
          toughness,
          wounds,
          initiative,
          attacks,
          leadership,
          cool,
          willpower,
          intelligence,
          save,
          special_rules,
          starting_xp
        ),
        custom_fighter_types (
          id,
          fighter_type,
          fighter_subtypes,
          movement,
          weapon_skill,
          ballistic_skill,
          strength,
          toughness,
          wounds,
          initiative,
          attacks,
          leadership,
          cool,
          willpower,
          intelligence,
          save,
          special_rules,
          starting_xp,
          free_skill
        )
      `)
      .eq(equipmentColumn, equipmentId);

    if (!beastConfigs || beastConfigs.length === 0) {
      return { success: true, createdFamiliars: [] };
    }

    
    // Create beast fighters for each beast config
    for (const beastConfig of beastConfigs) {
      const fighterType = beastConfig.fighter_types ?? beastConfig.custom_fighter_types;
      if (!fighterType) {
        console.warn('No fighter type found for beast config:', beastConfig.id);
        continue;
      }

      const typeColumn = beastConfig.custom_fighter_type_id ? 'custom_fighter_type_id' : 'fighter_type_id';

      // Create the beast fighter
      const { data: newFighter, error: createError } = await supabase
        .from('fighters')
        .insert({
          fighter_name: fighterType.fighter_type,
          fighter_type: fighterType.fighter_type,
          fighter_type_id: beastConfig.fighter_type_id,
          custom_fighter_type_id: beastConfig.custom_fighter_type_id,
          // From the fighter type, so each edition gets its own name for this
          // (N23 'Exotic Beast', N26 'Pet') without branching on the edition,
          // and a type that is no beast (the Trazior Pattern Sentry Gun) gets none.
          fighter_subtypes: fighterType.fighter_subtypes ?? [],
          gang_id: params.gangId,
          user_id: params.userId, // Gang owner, not the buyer (e.g. an arbitrator)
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
          special_rules: fighterType.special_rules || [],
          free_skill: fighterType.free_skill,
          // A beast is recruited like any other fighter, so it starts on its
          // type's Starting XP and records that as its recruitment value. The
          // column has no default, so omitting starting_xp would store NULL —
          // N/A, a model that can never gain XP — for every beast and pet.
          xp: fighterType.starting_xp ?? 0,
          starting_xp: fighterType.starting_xp ?? null
        })
        .select('id')
        .single();

      if (createError || !newFighter) {
        console.error('Error creating beast fighter:', createError);
        continue;
      }

      await addDefaultEquipmentToBeast(supabase, newFighter.id, typeColumn, fighterType.id, params.userId, params.gangId);
      await addDefaultSkillsToBeast(supabase, newFighter.id, typeColumn, fighterType.id, params.userId);

      // Create ownership record
      const { data: ownershipRecord, error: ownershipError } = await supabase
        .from('fighter_exotic_beasts')
        .insert({
          fighter_owner_id: params.ownerFighterId || null,  // null for stash
          fighter_pet_id: newFighter.id,
          fighter_equipment_id: params.fighterEquipmentId
        })
        .select('id')
        .single();

      if (ownershipError || !ownershipRecord) {
        // Clean up the orphaned beast fighter
        await supabase.from('fighters').delete().eq('id', newFighter.id);
        throw new Error(`Failed to create beast ownership record: ${ownershipError?.message || 'No record returned'}`);
      }

      // Link the beast to its ownership record for cascade deletion
      const { error: linkError } = await supabase
        .from('fighters')
        .update({ fighter_pet_id: ownershipRecord.id })
        .eq('id', newFighter.id);

      if (linkError) {
        // Clean up both the ownership record and the beast fighter
        await supabase.from('fighter_exotic_beasts').delete().eq('id', ownershipRecord.id);
        await supabase.from('fighters').delete().eq('id', newFighter.id);
        throw new Error(`Failed to link beast to ownership record: ${linkError.message}`);
      }

      createdFamiliars.push({
        id: newFighter.id,
        // A fighter kept in the stash costs nothing: its item's cost is stash value.
        // Nor does a custom beast: its owner pays the item's cost, not the type's own.
        credits: params.ownerFighterId ? fighterType.cost || 0 : 0,
      });
    }

    return { success: true, createdFamiliars };
  } catch (error) {
    console.error('Error in exotic beast creation process:', error);
    throw error;
  }
}

/**
 * Adds default equipment to a newly created beast fighter
 *
 * @param supabase - Supabase client instance
 * @param beastFighterId - ID of the beast fighter to add equipment to
 * @param typeColumn - Which fighter type column of fighter_defaults fighterTypeId belongs to
 * @param fighterTypeId - Fighter type ID to get default equipment for
 * @param userId - User ID for the equipment records
 * @param gangId - Gang ID for the equipment records
 */
async function addDefaultEquipmentToBeast(
  supabase: any,
  beastFighterId: string,
  typeColumn: 'fighter_type_id' | 'custom_fighter_type_id',
  fighterTypeId: string,
  userId: string,
  gangId: string
): Promise<void> {
  try {
    // Get default equipment for the beast type
    const { data: defaultEquipmentData } = await supabase
      .from('fighter_defaults')
      .select(`
        equipment_id,
        equipment:equipment_id (cost),
        custom_equipment_id,
        custom_equipment:custom_equipment_id (cost)
      `)
      .eq(typeColumn, fighterTypeId)
      .or('equipment_id.not.is.null,custom_equipment_id.not.is.null');

    // Add each default equipment item
    for (const defaultItem of defaultEquipmentData ?? []) {
      await supabase
        .from('fighter_equipment')
        .insert({
          gang_id: gangId,
          fighter_id: beastFighterId,
          equipment_id: defaultItem.equipment_id,
          custom_equipment_id: defaultItem.custom_equipment_id,
          purchase_cost: 0,
          original_cost: (defaultItem.equipment ?? defaultItem.custom_equipment)?.cost || 0,
          user_id: userId
        });
    }
  } catch (error) {
    console.error('Error adding default equipment to beast:', error);
    // Don't throw - this is not critical enough to fail the entire beast creation
  }
}

/**
 * Adds default skills to a newly created beast fighter
 *
 * @param supabase - Supabase client instance
 * @param beastFighterId - ID of the beast fighter to add skills to
 * @param typeColumn - Which fighter type column of fighter_defaults fighterTypeId belongs to
 * @param fighterTypeId - Fighter type ID to get default skills for
 * @param userId - User ID for the skill records
 */
async function addDefaultSkillsToBeast(
  supabase: any,
  beastFighterId: string,
  typeColumn: 'fighter_type_id' | 'custom_fighter_type_id',
  fighterTypeId: string,
  userId: string
): Promise<void> {
  try {
    // Get default skills for the beast type
    const { data: defaultSkillsData } = await supabase
      .from('fighter_defaults')
      .select('skill_id')
      .eq(typeColumn, fighterTypeId)
      .not('skill_id', 'is', null);

    if (defaultSkillsData && defaultSkillsData.length > 0) {
      await supabase
        .from('fighter_skills')
        .insert(defaultSkillsData.map((skill: { skill_id: string }) => ({
          fighter_id: beastFighterId,
          skill_id: skill.skill_id,
          user_id: userId
        })));
    }
  } catch (error) {
    console.error('Error adding default skills to beast:', error);
    // Don't throw - this is not critical enough to fail the entire beast creation
  }
}
