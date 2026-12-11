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
  equipmentId: string;
  ownerFighterId: string | null;  // null for items that keep their fighter in the stash
  ownerFighterName: string | null;
  gangId: string;
  userId: string;
  fighterEquipmentId: string; // The equipment that grants the beast
}

export interface CreatedFamiliar {
  id: string;
  fighter_name: string;
  fighter_type: string;
  fighter_subtypes: string[];
  fighter_type_id: string;
  /** fighter_types.gang_type_id, so composition can see the beast before the roster reloads. */
  fighter_gang_type_id: string | null;
  /** Exotic beasts are catalog fighter types, so this stays null. */
  fighter_custom_gang_type_id: null;
  credits: number;
  equipment_source: string;
  created_at: string;
  // Owner information (null for stash purchases)
  owner: {
    id: string;
    fighter_name: string;
  } | null;
  // Complete fighter stats
  movement: number;
  weapon_skill: number;
  ballistic_skill: number;
  strength: number;
  toughness: number;
  wounds: number;
  initiative: number;
  attacks: number;
  leadership: number;
  cool: number;
  willpower: number;
  intelligence: number;
  save?: number | null;
  xp: number;
  /** null means N/A: this beast's type cannot gain XP. */
  starting_xp: number | null;
  kills: number;
  special_rules: string[];
  // Equipment and skills
  equipment: Array<{
    fighter_equipment_id: string;
    equipment_id: string;
    equipment_name: string;
    equipment_type: string;
    cost: number;
    weapon_profiles?: any[];
  }>;
  skills: Array<{
    skill_id: string;
    skill_name: string;
  }>;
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
 * @returns Promise containing success status and the created familiars with complete data
 */
export async function createExoticBeastsForEquipment(
  params: ExoticBeastCreationParams
): Promise<ExoticBeastCreationResult> {
  try {
    // Nearly every purchase asks and almost no equipment grants a beast, so the
    // check runs over the direct connection and the full read only when it does.
    const grantsBeast = await getAppDb().query.exoticBeasts.findFirst({
      columns: { id: true },
      where: (beast, { eq }) => eq(beast.equipment_id, params.equipmentId),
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
          starting_xp,
          gang_type_id
        )
      `)
      .eq('equipment_id', params.equipmentId);

    if (!beastConfigs || beastConfigs.length === 0) {
      return { success: true, createdFamiliars: [] };
    }

    
    // Create beast fighters for each beast config
    for (const beastConfig of beastConfigs) {
      const fighterType = beastConfig.fighter_types;
      if (!fighterType) {
        console.warn('No fighter type found for beast config:', beastConfig.id);
        continue;
      }

      // Create the beast fighter
      const { data: newFighter, error: createError } = await supabase
        .from('fighters')
        .insert({
          fighter_name: fighterType.fighter_type,
          fighter_type: fighterType.fighter_type,
          fighter_type_id: beastConfig.fighter_type_id,
          // From the fighter type, so each edition gets its own name for this
          // (N23 'Exotic Beast', N26 'Pet') without branching on the edition,
          // and a type that is no beast (the Trazior Pattern Sentry Gun) gets none.
          fighter_subtypes: fighterType.fighter_subtypes ?? [],
          gang_id: params.gangId,
          // The gang owner, not the column's auth.uid() default: an arbitrator
          // buying the gear would own the beast, and the owner couldn't edit it
          user_id: params.userId,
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
          // A beast is recruited like any other fighter, so it starts on its
          // type's Starting XP and records that as its recruitment value. The
          // column has no default, so omitting starting_xp would store NULL —
          // N/A, a model that can never gain XP — for every beast and pet.
          xp: fighterType.starting_xp ?? 0,
          starting_xp: fighterType.starting_xp ?? null
        })
        .select('id, fighter_name, fighter_type, fighter_subtypes, credits, created_at')
        .single();

      if (createError || !newFighter) {
        console.error('Error creating beast fighter:', createError);
        continue;
      }

      // Add default equipment for the beast
      const equipment = await addDefaultEquipmentToBeast(supabase, newFighter.id, beastConfig.fighter_type_id, params.userId, params.gangId);

      // Get default skills for the beast
      const skills = await addDefaultSkillsToBeast(supabase, newFighter.id, beastConfig.fighter_type_id, params.userId);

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

      // Use the equipment and skills data we just created (no need to fetch again)
      const familiarData = {
        id: newFighter.id,
        fighter_name: newFighter.fighter_name,
        fighter_type: newFighter.fighter_type,
        fighter_subtypes: newFighter.fighter_subtypes || [],
        fighter_type_id: beastConfig.fighter_type_id,
        fighter_gang_type_id: fighterType.gang_type_id ?? null,
        fighter_custom_gang_type_id: null,
        // A fighter kept in the stash costs nothing: its item's cost is stash value
        credits: params.ownerFighterId ? fighterType.cost || 0 : 0,
        equipment_source: 'Granted by equipment',
        created_at: newFighter.created_at,
        // Owner information (null for stash purchases)
        owner: params.ownerFighterId ? {
          id: params.ownerFighterId,
          fighter_name: params.ownerFighterName || ''
        } : null,
        // Complete stats from the fighter type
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
        xp: fighterType.starting_xp ?? 0,
        starting_xp: fighterType.starting_xp ?? null,
        kills: 0,
        special_rules: fighterType.special_rules || [],
        equipment: equipment,
        skills: skills
      };

      createdFamiliars.push(familiarData);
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
 * @param fighterTypeId - Fighter type ID to get default equipment for
 * @param userId - User ID for the equipment records
 * @param gangId - Gang ID for the equipment records
 * @returns Promise containing array of created equipment data
 */
async function addDefaultEquipmentToBeast(
  supabase: any,
  beastFighterId: string,
  fighterTypeId: string,
  userId: string,
  gangId: string
): Promise<Array<{ 
  fighter_equipment_id: string; 
  equipment_id: string; 
  equipment_name: string; 
  equipment_type: string; 
  cost: number; 
  weapon_profiles?: Array<{
    equipment_id: string;
    profile_name: string;
    range_short: string;
    range_long: string;
    acc_short: string;
    acc_long: string;
    strength: string;
    ap: string;
    damage: string;
    ammo: string;
    traits: string;
  }>;
}>> {
  try {
    // Get default equipment for the beast type
    const { data: defaultEquipmentData } = await supabase
      .from('fighter_defaults')
      .select(`
        equipment_id,
        equipment:equipment_id (
          id,
          equipment_name,
          equipment_type,
          equipment_category,
          cost
        )
      `)
      .eq('fighter_type_id', fighterTypeId)
      .not('equipment_id', 'is', null);

    // Add each default equipment item
    if (defaultEquipmentData && defaultEquipmentData.length > 0) {
      const equipmentIds: string[] = [];
      
      for (const defaultItem of defaultEquipmentData) {
        const { data: insertedEquipment } = await supabase
          .from('fighter_equipment')
          .insert({
            gang_id: gangId,
            fighter_id: beastFighterId,
            equipment_id: defaultItem.equipment_id,
            purchase_cost: 0,
            original_cost: (defaultItem.equipment as any)?.cost || 0,
            user_id: userId
          })
          .select('id')
          .single();
          
        if (insertedEquipment) {
          equipmentIds.push(insertedEquipment.id);
        }
      }

      // Get weapon profiles for weapons
      const weaponIds = defaultEquipmentData
        .filter((item: any) => (item.equipment as any)?.equipment_type === 'weapon')
        .map((item: any) => item.equipment_id);

      let weaponProfiles: any[] = [];
      if (weaponIds.length > 0) {
        const { data: profilesData } = await supabase
          .from('weapon_profiles')
          .select('*')
          .in('equipment_id', weaponIds);
        weaponProfiles = profilesData || [];
      }

      // Return the equipment data we just created
      return defaultEquipmentData.map((item: any, index: number) => ({
        fighter_equipment_id: equipmentIds[index] || '',
        equipment_id: item.equipment_id,
        equipment_name: (item.equipment as any)?.equipment_name || '',
        equipment_type: (item.equipment as any)?.equipment_type || '',
        cost: 0,
        weapon_profiles: weaponProfiles.filter((wp: any) => wp.equipment_id === item.equipment_id)
      }));
    }
    
    return [];
  } catch (error) {
    console.error('Error adding default equipment to beast:', error);
    // Don't throw - this is not critical enough to fail the entire beast creation
    return [];
  }
}

/**
 * Adds default skills to a newly created beast fighter
 * 
 * @param supabase - Supabase client instance
 * @param beastFighterId - ID of the beast fighter to add skills to
 * @param fighterTypeId - Fighter type ID to get default skills for
 * @param userId - User ID for the skill records
 * @returns Promise containing array of created skill data
 */
async function addDefaultSkillsToBeast(
  supabase: any,
  beastFighterId: string,
  fighterTypeId: string,
  userId: string
): Promise<Array<{ skill_id: string; skill_name: string }>> {
  try {
    // Get default skills for the beast type
    const { data: defaultSkillsData } = await supabase
      .from('fighter_defaults')
      .select(`
        skill_id,
        skills!skill_id(
          id,
          name
        )
      `)
      .eq('fighter_type_id', fighterTypeId)
      .not('skill_id', 'is', null);

    // Add each default skill
    if (defaultSkillsData && defaultSkillsData.length > 0) {
      
      const skillInserts = defaultSkillsData.map((skill: { skill_id: string }) => ({
        fighter_id: beastFighterId,
        skill_id: skill.skill_id,
        user_id: userId
      }));

      await supabase
        .from('fighter_skills')
        .insert(skillInserts);

      // Return the skills data we just created
      const skillsToReturn = defaultSkillsData.map((skill: { skill_id: string; skills?: { name?: string }; name?: string }) => ({
        skill_id: skill.skill_id,
        skill_name: skill.skills?.name || skill.name || 'Unknown Skill'
      }));
      
      return skillsToReturn;
    }
    
    return [];
  } catch (error) {
    console.error('Error adding default skills to beast:', error);
    // Don't throw - this is not critical enough to fail the entire beast creation
    return [];
  }
}
