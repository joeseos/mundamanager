'use server';

import { invalidateUserCustoms } from '@/utils/cache-tags';
import { createClient } from '@/utils/supabase/server';
import { getAuthenticatedUser } from '@/utils/auth';
import { getEditionIdBySlug } from '@/utils/editions';
import { CustomFighterType } from '@/types/fighter';
import { beastSubtypeName, withEditionSlug } from '@/types/edition';
import { isBeastWargear } from '@/types/equipment';
import { getCustomDescriptionLengthError, normalizeCustomDescription } from './custom-constants';
import { removeItemFromAllCollections } from './custom-collections';
import { createCustomEquipment } from './custom-equipment';

/**
 * Starting XP has three states, and `?? 0` would collapse two of them: null is a
 * real value (N/A — the fighter can never gain XP), while an omitted field means
 * the caller has no opinion and gets the editions-without-the-concept default.
 */
const startingXpFor = (value?: number | null): number | null =>
  value === undefined ? 0 : value;

export interface CreateCustomFighterData {
  fighter_type: string | null;
  gang_type: string;
  gang_type_id?: string;
  custom_gang_type_id?: string;
  cost: number | null;
  description?: string | null;
  movement?: number | null;
  weapon_skill?: number | null;
  ballistic_skill?: number | null;
  strength?: number | null;
  toughness?: number | null;
  wounds?: number | null;
  initiative?: number | null;
  attacks?: number | null;
  leadership?: number | null;
  cool?: number | null;
  willpower?: number | null;
  intelligence?: number | null;
  save?: number | null;
  starting_xp?: number | null;
  is_vehicle?: boolean;
  special_rules: string[];
  free_skill: boolean;
  fighter_subtypes: string[];
  skill_access: {
    skill_type_id: string;
    access_level: 'primary' | 'secondary' | 'allowed';
    is_custom?: boolean;
  }[];
  default_skills?: string[];
  default_equipment?: string[];
  equipment_list?: string[];
  edition_slug?: string;
  /** A beast is bought as equipment, so one without any needs this to create it. */
  beast_equipment?: BeastEquipmentData;
}

export type BeastEquipmentData = Omit<
  Parameters<typeof createCustomEquipment>[0],
  'equipment_category_id' | 'edition_slug' | 'beast_custom_fighter_type_id'
>;

const isBeastType = (data: CreateCustomFighterData) =>
  data.fighter_subtypes.includes(beastSubtypeName(data.edition_slug));

/** Creates the equipment a beast is bought as, in its edition's beast category. */
async function createBeastEquipment(
  supabase: Awaited<ReturnType<typeof createClient>>,
  beast: { id: string; edition_id: string },
  equipment: BeastEquipmentData,
  editionSlug?: string | null
): Promise<string> {
  const { data: categories, error } = await supabase
    .from('equipment_categories')
    .select('id, category_name')
    .eq('edition_id', beast.edition_id);
  if (error) throw new Error(`Failed to find equipment category: ${error.message}`);
  const category = categories.find(row => isBeastWargear(row.category_name));
  if (!category) throw new Error('This edition has no equipment category for beasts');

  const created = await createCustomEquipment({
    ...equipment,
    equipment_category_id: category.id,
    edition_slug: editionSlug ?? undefined,
    beast_custom_fighter_type_id: beast.id,
  });
  return created.id;
}

// Fetch a custom fighter type with all its related data (skill access, default
// skills, default equipment, and equipment list) transformed into CustomFighterType.
// Shared by createCustomFighter and updateCustomFighter to avoid duplication.
async function getCompleteCustomFighter(
  supabase: Awaited<ReturnType<typeof createClient>>,
  fighterId: string
): Promise<{ data?: CustomFighterType; error?: string }> {
  const { data: completeFighter, error: fetchError } = await supabase
    .from('custom_fighter_types')
    .select(`
      *,
      editions:edition_id (slug),
      fighter_type_skill_access (
        skill_type_id,
        custom_skill_type_id,
        access_level,
        skill_types (
          id,
          name
        ),
        custom_skill_types (
          id,
          name
        )
      ),
      fighter_defaults!fighter_defaults_custom_fighter_type_id_fkey (
        skill_id,
        equipment_id,
        custom_equipment_id,
        skills (
          id,
          name,
          skill_type_id
        ),
        equipment (
          id,
          equipment_name
        ),
        custom_equipment (
          id,
          equipment_name
        )
      ),
      custom_fighter_type_equipment (
        equipment_id,
        custom_equipment_id,
        equipment (
          id,
          equipment_name
        ),
        custom_equipment (
          id,
          equipment_name
        )
      )
    `)
    .eq('id', fighterId)
    .single();

  if (fetchError) {
    console.error('Error fetching complete fighter data:', fetchError);
    return { error: `Failed to fetch complete fighter data: ${fetchError.message}` };
  }

  // Transform the data to match CustomFighterType interface
  const skillAccessData = (completeFighter.fighter_type_skill_access || []) as any[];
  const defaultsData = (completeFighter.fighter_defaults || []) as any[];
  const equipmentListData = (completeFighter.custom_fighter_type_equipment || []) as any[];

  const transformedFighter: CustomFighterType = {
    ...withEditionSlug(completeFighter),
    skill_access: skillAccessData.map((sa) => ({
      skill_type_id: sa.skill_type_id || sa.custom_skill_type_id,
      access_level: sa.access_level,
      skill_type_name: sa.skill_types?.name || sa.custom_skill_types?.name || 'Unknown',
      is_custom: !!sa.custom_skill_type_id
    })),
    default_skills: defaultsData
      .filter((d) => d.skill_id)
      .map((d) => ({
        skill_id: d.skill_id,
        skill_name: d.skills?.name || 'Unknown',
        skill_type_id: d.skills?.skill_type_id || ''
      })),
    default_equipment: [
      ...defaultsData
        .filter((d) => d.equipment_id)
        .map((d) => ({
          equipment_id: d.equipment_id,
          equipment_name: d.equipment?.equipment_name || 'Unknown'
        })),
      ...defaultsData
        .filter((d) => d.custom_equipment_id)
        .map((d) => ({
          equipment_id: `custom_${d.custom_equipment_id}`,
          equipment_name: `${d.custom_equipment?.equipment_name || 'Unknown'} (Custom)`
        }))
    ],
    equipment_list: [
      ...equipmentListData
        .filter((e) => e.equipment_id)
        .map((e) => ({
          equipment_id: e.equipment_id,
          equipment_name: e.equipment?.equipment_name || 'Unknown'
        })),
      ...equipmentListData
        .filter((e) => e.custom_equipment_id)
        .map((e) => ({
          equipment_id: `custom_${e.custom_equipment_id}`,
          equipment_name: `${e.custom_equipment?.equipment_name || 'Unknown'} (Custom)`
        }))
    ]
  };

  return { data: transformedFighter };
}

/**
 * A fighter belongs to its custom gang type's edition, not to whichever tab the
 * caller was on. Falls back to the slug only when there is no gang type to ask.
 */
async function resolveFighterEditionId(
  supabase: Awaited<ReturnType<typeof createClient>>,
  data: CreateCustomFighterData
): Promise<string | null> {
  const parentQuery = data.custom_gang_type_id
    ? supabase
        .from('custom_gang_types')
        .select('edition_id, editions:edition_id (slug)')
        .eq('id', data.custom_gang_type_id)
    : data.gang_type_id
      ? supabase
          .from('gang_types')
          .select('edition_id, editions:edition_id (slug)')
          .eq('id', data.gang_type_id)
      : null;

  if (!parentQuery) return getEditionIdBySlug(data.edition_slug);

  const { data: parent, error } = await parentQuery.single();
  if (error || !parent?.edition_id) {
    return getEditionIdBySlug(data.edition_slug);
  }

  const parentSlug = withEditionSlug(parent).edition_slug;
  if (data.edition_slug && parentSlug && data.edition_slug !== parentSlug) {
    console.warn(
      `createCustomFighter: edition_slug "${data.edition_slug}" conflicts with the gang type's ` +
      `edition (${parentSlug}); using the gang type's.`
    );
  }

  return parent.edition_id;
}

export async function createCustomFighter(data: CreateCustomFighterData): Promise<{ success: boolean; data?: CustomFighterType; beast_equipment_id?: string; error?: string }> {
  const description = normalizeCustomDescription(data.description);
  const lengthError = getCustomDescriptionLengthError(description);
  if (lengthError) {
    return { success: false, error: lengthError };
  }
  if (isBeastType(data) && !data.beast_equipment) {
    return { success: false, error: `${beastSubtypeName(data.edition_slug)} fighter types need equipment to be bought as` };
  }

  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const { data: newCustomFighter, error: insertError } = await supabase
      .from('custom_fighter_types')
      .insert({
        user_id: user.id,
        fighter_type: data.fighter_type,
        gang_type: data.gang_type,
        gang_type_id: data.custom_gang_type_id ? null : data.gang_type_id,
        custom_gang_type_id: data.custom_gang_type_id || null,
        // A beast costs its owner the price of its equipment
        cost: isBeastType(data) ? 0 : data.cost,
        description,
        movement: data.movement,
        weapon_skill: data.weapon_skill,
        ballistic_skill: data.ballistic_skill,
        strength: data.strength,
        toughness: data.toughness,
        wounds: data.wounds,
        initiative: data.initiative,
        attacks: data.attacks,
        leadership: data.leadership,
        cool: data.cool,
        willpower: data.willpower,
        intelligence: data.intelligence,
        save: data.save ?? null,
        starting_xp: startingXpFor(data.starting_xp),
        is_vehicle: data.is_vehicle ?? false,
        special_rules: data.special_rules,
        free_skill: data.free_skill,
        fighter_subtypes: data.fighter_subtypes,
        edition_id: await resolveFighterEditionId(supabase, data),
        created_at: new Date().toISOString()
      })
      .select()
      .single();

    if (insertError) {
      console.error('Error creating custom fighter type:', insertError);
      return { success: false, error: `Failed to create custom fighter type: ${insertError.message}` };
    }

    // Handle skill access if provided
    if (data.skill_access && Array.isArray(data.skill_access) && data.skill_access.length > 0) {
      const skillAccessRows = data.skill_access.map((row) => ({
        custom_fighter_type_id: newCustomFighter.id,
        fighter_type_id: null,
        skill_type_id: row.is_custom ? null : row.skill_type_id,
        custom_skill_type_id: row.is_custom ? row.skill_type_id : null,
        access_level: row.access_level
      }));

      const { error: skillAccessError } = await supabase
        .from('fighter_type_skill_access')
        .insert(skillAccessRows);

      if (skillAccessError) {
        console.error('Error inserting skill access:', skillAccessError);
        return { success: false, error: `Failed to create skill access: ${skillAccessError.message}` };
      }
    }

    // Handle default skills if provided
    if (data.default_skills && Array.isArray(data.default_skills) && data.default_skills.length > 0) {
      const defaultSkillsRows = data.default_skills.map((skillId) => ({
        custom_fighter_type_id: newCustomFighter.id,
        fighter_type_id: null,
        skill_id: skillId
      }));

      const { error: defaultSkillsError } = await supabase
        .from('fighter_defaults')
        .insert(defaultSkillsRows);

      if (defaultSkillsError) {
        console.error('Error inserting default skills:', defaultSkillsError);
        return { success: false, error: `Failed to create default skills: ${defaultSkillsError.message}` };
      }
    }

    // Handle default equipment if provided
    if (data.default_equipment && Array.isArray(data.default_equipment) && data.default_equipment.length > 0) {
      const defaultEquipmentRows = data.default_equipment.map((equipmentId) => {
        // Check if this is a custom equipment ID (prefixed with 'custom_')
        const isCustomEquipment = equipmentId.startsWith('custom_');

        return {
          custom_fighter_type_id: newCustomFighter.id,
          fighter_type_id: null,
          equipment_id: isCustomEquipment ? null : equipmentId,
          custom_equipment_id: isCustomEquipment ? equipmentId.replace('custom_', '') : null
        };
      });

      const { error: defaultEquipmentError } = await supabase
        .from('fighter_defaults')
        .insert(defaultEquipmentRows);

      if (defaultEquipmentError) {
        console.error('Error inserting default equipment:', defaultEquipmentError);
        return { success: false, error: `Failed to create default equipment: ${defaultEquipmentError.message}` };
      }
    }

    // Handle equipment list if provided
    if (data.equipment_list && Array.isArray(data.equipment_list) && data.equipment_list.length > 0) {
      const equipmentListRows = data.equipment_list.map((equipmentId) => {
        // Check if this is a custom equipment ID (prefixed with 'custom_')
        const isCustomEquipment = equipmentId.startsWith('custom_');

        return {
          user_id: user.id,
          custom_fighter_type_id: newCustomFighter.id,
          equipment_id: isCustomEquipment ? null : equipmentId,
          custom_equipment_id: isCustomEquipment ? equipmentId.replace('custom_', '') : null
        };
      });

      const { error: equipmentListError } = await supabase
        .from('custom_fighter_type_equipment')
        .insert(equipmentListRows);

      if (equipmentListError) {
        console.error('Error inserting equipment list:', equipmentListError);
        return { success: false, error: `Failed to create equipment list: ${equipmentListError.message}` };
      }
    }

    // Fetch the complete fighter data with skill access, default skills/equipment, and equipment list
    const { data: transformedFighter, error: completeError } = await getCompleteCustomFighter(supabase, newCustomFighter.id);
    if (completeError || !transformedFighter) {
      return { success: false, error: completeError || 'Failed to fetch complete fighter data' };
    }

    const beastEquipmentId = isBeastType(data)
      ? await createBeastEquipment(supabase, newCustomFighter, data.beast_equipment!, transformedFighter.edition_slug)
      : undefined;

    invalidateUserCustoms(user.id);
    return { success: true, data: transformedFighter, beast_equipment_id: beastEquipmentId };
  } catch (error) {
    console.error('Error in createCustomFighter:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    };
  }
}

export async function deleteCustomFighter(id: string): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    // First verify the custom fighter belongs to the user
    const { data: customFighter, error: fetchError } = await supabase
      .from('custom_fighter_types')
      .select('id, user_id')
      .eq('id', id)
      .eq('user_id', user.id)
      .single();

    if (fetchError) {
      console.error('Error fetching custom fighter:', fetchError);
      return { success: false, error: `Custom fighter not found: ${fetchError.message}` };
    }

    if (!customFighter) {
      return { success: false, error: 'Custom fighter type not found or not owned by user' };
    }

    // Delete the custom fighter type (skill access and default skills will cascade delete)
    const { error: deleteError } = await supabase
      .from('custom_fighter_types')
      .delete()
      .eq('id', id)
      .eq('user_id', user.id);

    // Its equipment still creates it
    if (deleteError?.code === '23503') {
      return { success: false, error: 'This fighter type is bought as custom equipment. Delete that equipment first.' };
    }
    if (deleteError) {
      console.error('Error deleting custom fighter type:', deleteError);
      return { success: false, error: `Failed to delete custom fighter type: ${deleteError.message}` };
    }

    await removeItemFromAllCollections(supabase, user.id, [{ type: 'fighter_type', id }]);

    invalidateUserCustoms(user.id);
    return { success: true };
  } catch (error) {
    console.error('Error in deleteCustomFighter:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    };
  }
}

export async function updateCustomFighter(id: string, data: CreateCustomFighterData): Promise<{ success: boolean; data?: CustomFighterType; error?: string }> {
  const description = normalizeCustomDescription(data.description);
  const lengthError = getCustomDescriptionLengthError(description);
  if (lengthError) {
    return { success: false, error: lengthError };
  }

  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    // First verify the custom fighter belongs to the user
    const { data: existingFighter, error: fetchError } = await supabase
      .from('custom_fighter_types')
      .select('id, user_id')
      .eq('id', id)
      .eq('user_id', user.id)
      .single();

    if (fetchError || !existingFighter) {
      return { success: false, error: 'Custom fighter not found or not owned by user' };
    }

    const { data: beastLinks, error: beastLinksError } = await supabase
      .from('exotic_beasts')
      .select('id')
      .eq('custom_fighter_type_id', id);
    if (beastLinksError) throw new Error(`Failed to read the fighter's equipment: ${beastLinksError.message}`);

    const beastName = beastSubtypeName(data.edition_slug);
    const needsEquipment = isBeastType(data) && beastLinks.length === 0;
    if (needsEquipment && !data.beast_equipment) {
      return { success: false, error: `${beastName} fighter types need equipment to be bought as` };
    }
    if (!isBeastType(data) && beastLinks.length > 0) {
      return { success: false, error: `This fighter type is bought as custom equipment, so its subtype must stay ${beastName}` };
    }

    // Update the custom fighter
    const { data: updatedCustomFighter, error: updateError } = await supabase
      .from('custom_fighter_types')
      .update({
        fighter_type: data.fighter_type,
        gang_type: data.gang_type,
        gang_type_id: data.custom_gang_type_id ? null : data.gang_type_id,
        custom_gang_type_id: data.custom_gang_type_id || null,
        // A beast costs its owner the price of its equipment
        cost: isBeastType(data) ? 0 : data.cost,
        description,
        movement: data.movement,
        weapon_skill: data.weapon_skill,
        ballistic_skill: data.ballistic_skill,
        strength: data.strength,
        toughness: data.toughness,
        wounds: data.wounds,
        initiative: data.initiative,
        attacks: data.attacks,
        leadership: data.leadership,
        cool: data.cool,
        willpower: data.willpower,
        intelligence: data.intelligence,
        save: data.save ?? null,
        starting_xp: startingXpFor(data.starting_xp),
        is_vehicle: data.is_vehicle ?? false,
        special_rules: data.special_rules,
        free_skill: data.free_skill,
        fighter_subtypes: data.fighter_subtypes,
        // edition_id is deliberately absent: an asset's edition is immutable.
        updated_at: new Date().toISOString()
      })
      .eq('id', id)
      .eq('user_id', user.id)
      .select()
      .single();

    if (updateError) {
      console.error('Error updating custom fighter type:', updateError);
      return { success: false, error: `Failed to update custom fighter type: ${updateError.message}` };
    }

    // Delete existing skill access (will be replaced with new ones)
    const { error: deleteSkillAccessError } = await supabase
      .from('fighter_type_skill_access')
      .delete()
      .eq('custom_fighter_type_id', id);

    if (deleteSkillAccessError) {
      console.error('Error deleting existing skill access:', deleteSkillAccessError);
      return { success: false, error: `Failed to update skill access: ${deleteSkillAccessError.message}` };
    }

    // Handle skill access if provided
    if (data.skill_access && Array.isArray(data.skill_access) && data.skill_access.length > 0) {
      const skillAccessRows = data.skill_access.map((row) => ({
        custom_fighter_type_id: id,
        fighter_type_id: null,
        skill_type_id: row.is_custom ? null : row.skill_type_id,
        custom_skill_type_id: row.is_custom ? row.skill_type_id : null,
        access_level: row.access_level
      }));

      const { error: skillAccessError } = await supabase
        .from('fighter_type_skill_access')
        .insert(skillAccessRows);

      if (skillAccessError) {
        console.error('Error inserting skill access:', skillAccessError);
        return { success: false, error: `Failed to update skill access: ${skillAccessError.message}` };
      }
    }

    // Delete existing default skills and equipment (will be replaced with new ones)
    const { error: deleteDefaultsError } = await supabase
      .from('fighter_defaults')
      .delete()
      .eq('custom_fighter_type_id', id);

    if (deleteDefaultsError) {
      console.error('Error deleting existing defaults:', deleteDefaultsError);
      return { success: false, error: `Failed to update defaults: ${deleteDefaultsError.message}` };
    }

    // Handle default skills if provided
    if (data.default_skills && Array.isArray(data.default_skills) && data.default_skills.length > 0) {
      const defaultSkillsRows = data.default_skills.map((skillId) => ({
        custom_fighter_type_id: id,
        fighter_type_id: null,
        skill_id: skillId
      }));

      const { error: defaultSkillsError } = await supabase
        .from('fighter_defaults')
        .insert(defaultSkillsRows);

      if (defaultSkillsError) {
        console.error('Error inserting default skills:', defaultSkillsError);
        return { success: false, error: `Failed to update default skills: ${defaultSkillsError.message}` };
      }
    }

    // Handle default equipment if provided
    if (data.default_equipment && Array.isArray(data.default_equipment) && data.default_equipment.length > 0) {
      const defaultEquipmentRows = data.default_equipment.map((equipmentId) => {
        // Check if this is a custom equipment ID (prefixed with 'custom_')
        const isCustomEquipment = equipmentId.startsWith('custom_');

        return {
          custom_fighter_type_id: id,
          fighter_type_id: null,
          equipment_id: isCustomEquipment ? null : equipmentId,
          custom_equipment_id: isCustomEquipment ? equipmentId.replace('custom_', '') : null
        };
      });

      const { error: defaultEquipmentError } = await supabase
        .from('fighter_defaults')
        .insert(defaultEquipmentRows);

      if (defaultEquipmentError) {
        console.error('Error inserting default equipment:', defaultEquipmentError);
        return { success: false, error: `Failed to update default equipment: ${defaultEquipmentError.message}` };
      }
    }

    // Delete existing equipment list (will be replaced with new ones)
    const { error: deleteEquipmentListError } = await supabase
      .from('custom_fighter_type_equipment')
      .delete()
      .eq('custom_fighter_type_id', id);

    if (deleteEquipmentListError) {
      console.error('Error deleting existing equipment list:', deleteEquipmentListError);
      return { success: false, error: `Failed to update equipment list: ${deleteEquipmentListError.message}` };
    }

    // Handle equipment list if provided
    if (data.equipment_list && Array.isArray(data.equipment_list) && data.equipment_list.length > 0) {
      const equipmentListRows = data.equipment_list.map((equipmentId) => {
        // Check if this is a custom equipment ID (prefixed with 'custom_')
        const isCustomEquipment = equipmentId.startsWith('custom_');

        return {
          user_id: user.id,
          custom_fighter_type_id: id,
          equipment_id: isCustomEquipment ? null : equipmentId,
          custom_equipment_id: isCustomEquipment ? equipmentId.replace('custom_', '') : null
        };
      });

      const { error: equipmentListError } = await supabase
        .from('custom_fighter_type_equipment')
        .insert(equipmentListRows);

      if (equipmentListError) {
        console.error('Error inserting equipment list:', equipmentListError);
        return { success: false, error: `Failed to update equipment list: ${equipmentListError.message}` };
      }
    }

    // Fetch the complete fighter data with skill access, default skills/equipment, and equipment list
    const { data: transformedFighter, error: completeError } = await getCompleteCustomFighter(supabase, id);
    if (completeError || !transformedFighter) {
      return { success: false, error: completeError || 'Failed to fetch complete fighter data' };
    }

    if (needsEquipment) {
      await createBeastEquipment(supabase, updatedCustomFighter, data.beast_equipment!, transformedFighter.edition_slug);
    }

    invalidateUserCustoms(user.id);
    return { success: true, data: transformedFighter };
  } catch (error) {
    console.error('Error in updateCustomFighter:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    };
  }
}