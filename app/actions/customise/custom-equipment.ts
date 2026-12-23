'use server';

import { invalidateUserCustoms } from '@/utils/cache-tags';
import { createClient } from "@/utils/supabase/server";
import { getAuthenticatedUser } from '@/utils/auth';
import { getEditionIdBySlug } from '@/utils/editions';
import { getCustomDescriptionLengthError, normalizeCustomDescription } from './custom-constants';
import { removeItemFromAllCollections } from './custom-collections';
import { isBeastWargear } from '@/types/equipment';

/**
 * The fighter type a beast wargear item creates, or null for any other item. Beast
 * wargear can't be saved without one of the user's own types from its edition.
 */
async function requireBeastType(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  category: { category_name: string; edition_id: string },
  beastTypeId?: string | null
): Promise<string | null> {
  if (!isBeastWargear(category.category_name)) return null;
  if (!beastTypeId) throw new Error(`${category.category_name} equipment needs a fighter type`);

  const { data: beastType, error } = await supabase
    .from('custom_fighter_types')
    .select('id')
    .eq('id', beastTypeId)
    .eq('user_id', userId)
    .eq('edition_id', category.edition_id)
    .single();
  if (error) throw new Error(`Failed to find the fighter type: ${error.message}`);
  return beastType.id;
}

async function linkBeast(
  supabase: Awaited<ReturnType<typeof createClient>>,
  equipmentId: string,
  beastTypeId: string
) {
  const { error } = await supabase
    .from('exotic_beasts')
    .insert({ custom_equipment_id: equipmentId, custom_fighter_type_id: beastTypeId });
  if (error) throw new Error(`Failed to link the fighter type: ${error.message}`);
}

export async function updateCustomEquipment(
  equipmentId: string,
  updates: {
    equipment_name?: string;
    cost?: number;
    equipment_category_id?: string;
    equipment_type?: 'wargear' | 'weapon';
    availability?: string | null;
    trade_points?: string;
    is_consumable?: boolean;
    description?: string | null;
    beast_custom_fighter_type_id?: string | null;
  }
) {
  let normalizedDescription: string | null | undefined;
  if (updates.description !== undefined) {
    normalizedDescription = normalizeCustomDescription(updates.description);
    const lengthError = getCustomDescriptionLengthError(normalizedDescription);
    if (lengthError) {
      throw new Error(lengthError);
    }
  }

  const supabase = await createClient();
  
  // Get the current user
  const user = await getAuthenticatedUser(supabase);
  

  // Prepare the update data
  const { beast_custom_fighter_type_id, ...columns } = updates;
  const updateData: any = {
    ...columns,
    updated_at: new Date().toISOString()
  };
  
  // Trim equipment name if it's being updated
  if (updates.equipment_name !== undefined) {
    updateData.equipment_name = updates.equipment_name.trimEnd();
  }

  if (updates.description !== undefined) {
    updateData.description = normalizedDescription;
  }
  
  // Resolve by id, not by name: a name matches more than one row now that
  // categories are edition-scoped. The name column is denormalised, so keep it
  // in step with the id.
  let beastTypeId: string | null | undefined;
  if (updates.equipment_category_id) {
    const { data: categoryData, error: categoryError } = await supabase
      .from('equipment_categories')
      .select('id, category_name, edition_id')
      .eq('id', updates.equipment_category_id)
      .single();

    if (categoryError) {
      console.error('Error fetching equipment category:', categoryError);
      throw new Error(`Failed to find equipment category: ${categoryError.message}`);
    }

    updateData.equipment_category_id = categoryData.id;
    updateData.equipment_category = categoryData.category_name;
    beastTypeId = await requireBeastType(supabase, user.id, categoryData, beast_custom_fighter_type_id);
  }

  // Bought copies keep their beast, so the item must stay beast wargear
  if (beastTypeId === null) {
    const { data: links, error: linkError } = await supabase
      .from('exotic_beasts')
      .select('id')
      .eq('custom_equipment_id', equipmentId);
    if (linkError) throw new Error(`Failed to read the fighter type: ${linkError.message}`);
    if (links.length > 0) throw new Error('Equipment that adds a fighter cannot change category');
  }

  // Update the equipment, but only if it belongs to the current user
  const { data, error } = await supabase
    .from('custom_equipment')
    .update(updateData)
    .eq('id', equipmentId)
    .eq('user_id', user.id) // Security: only update user's own equipment
    .select()
    .single();

  if (error) {
    console.error('Error updating custom equipment:', error);
    throw new Error(`Failed to update equipment: ${error.message}`);
  }

  if (beastTypeId) {
    const { data: links, error: linkError } = await supabase
      .from('exotic_beasts')
      .update({ custom_fighter_type_id: beastTypeId, updated_at: new Date().toISOString() })
      .eq('custom_equipment_id', equipmentId)
      .select('id');
    if (linkError) throw new Error(`Failed to update the fighter type: ${linkError.message}`);
    if (links.length === 0) await linkBeast(supabase, equipmentId, beastTypeId);
  }

  invalidateUserCustoms(user.id);

  return { ...data, beast_custom_fighter_type_id: beastTypeId };
}

export async function deleteCustomEquipment(equipmentId: string): Promise<{ success: boolean; error?: string }> {
  const supabase = await createClient();
  
  // Get the current user
  const user = await getAuthenticatedUser(supabase);
  

  // A bought item outlives its custom equipment, but its beast could then never leave the stash
  const { data: ownedBeasts, error: ownedBeastsError } = await supabase
    .from('fighter_exotic_beasts')
    .select('id, fighter_equipment!fk_fighter_equipment_cascade!inner (custom_equipment_id)')
    .eq('fighter_equipment.custom_equipment_id', equipmentId)
    .limit(1);
  if (ownedBeastsError) throw new Error(`Failed to check for owned beasts: ${ownedBeastsError.message}`);
  if (ownedBeasts.length > 0) {
    return { success: false, error: 'A gang owns this equipment and the fighter it adds, so it cannot be deleted.' };
  }

  const { data: beastType, error: beastTypeError } = await supabase
    .from('custom_fighter_types')
    .select('id, fighters (id), exotic_beasts!inner (id)')
    .eq('exotic_beasts.custom_equipment_id', equipmentId)
    .maybeSingle();
  if (beastTypeError) throw new Error(`Failed to read the fighter type: ${beastTypeError.message}`);

  // Delete the equipment, but only if it belongs to the current user
  const { error } = await supabase
    .from('custom_equipment')
    .delete()
    .eq('id', equipmentId)
    .eq('user_id', user.id); // Security: only delete user's own equipment

  if (error) {
    console.error('Error deleting custom equipment:', error);
    throw new Error(`Failed to delete equipment: ${error.message}`);
  }

  await removeItemFromAllCollections(supabase, user.id, [{ type: 'equipment', id: equipmentId }]);

  // The beast's type goes with its equipment, unless a fighter already uses it
  if (beastType && beastType.fighters.length === 0) {
    const { error: typeError } = await supabase
      .from('custom_fighter_types')
      .delete()
      .eq('id', beastType.id)
      .eq('user_id', user.id);
    // 23503: other equipment still adds it, so it stays
    if (typeError && typeError.code !== '23503') {
      throw new Error(`Failed to delete the fighter type: ${typeError.message}`);
    }
    if (!typeError) await removeItemFromAllCollections(supabase, user.id, [{ type: 'fighter_type', id: beastType.id }]);
  }

  invalidateUserCustoms(user.id);

  return { success: true };
}

export async function createCustomEquipment(data: {
  equipment_name: string | null;
  availability: string | null;
  trade_points?: string;
  cost: number | null;
  equipment_category_id: string;
  equipment_type: 'wargear' | 'weapon';
  is_consumable?: boolean;
  description?: string | null;
  edition_slug?: string;
  /** Required for beast wargear */
  beast_custom_fighter_type_id?: string | null;
}) {
  const description = normalizeCustomDescription(data.description);
  const lengthError = getCustomDescriptionLengthError(description);
  if (lengthError) {
    throw new Error(lengthError);
  }

  const supabase = await createClient();
  
  // Get the current user
  const user = await getAuthenticatedUser(supabase);
  

  // By id, not by name: a category name repeats across editions (Grenades exists
  // in both n23 and n26), so a name lookup matches more than one row.
  const { data: categoryData, error: categoryError } = await supabase
    .from('equipment_categories')
    .select('id, category_name, edition_id')
    .eq('id', data.equipment_category_id)
    .single();

  if (categoryError) {
    console.error('Error fetching equipment category:', categoryError);
    throw new Error(`Failed to find equipment category: ${categoryError.message}`);
  }

  const beastTypeId = await requireBeastType(supabase, user.id, categoryData, data.beast_custom_fighter_type_id);

  // Create the custom equipment
  const { data: newEquipment, error } = await supabase
    .from('custom_equipment')
    .insert({
      user_id: user.id,
      equipment_name: data.equipment_name?.trimEnd() ?? null,
      availability: data.availability,
      trade_points: data.trade_points ?? '0',
      cost: data.cost,
      // The name is denormalised alongside the id; plenty of reads still use it.
      equipment_category: categoryData.category_name,
      equipment_category_id: categoryData.id,
      equipment_type: data.equipment_type,
      is_consumable: data.is_consumable ?? false,
      description,
      edition_id: await getEditionIdBySlug(data.edition_slug),
      created_at: new Date().toISOString()
    })
    .select()
    .single();

  if (error) {
    console.error('Error creating custom equipment:', error);
    throw new Error(`Failed to create equipment: ${error.message}`);
  }

  if (beastTypeId) await linkBeast(supabase, newEquipment.id, beastTypeId);

  invalidateUserCustoms(user.id);

  return { ...newEquipment, beast_custom_fighter_type_id: beastTypeId };
} 