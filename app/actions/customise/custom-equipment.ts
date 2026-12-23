'use server';

import { invalidateUserCustoms } from '@/utils/cache-tags';
import { createClient } from "@/utils/supabase/server";
import { getAuthenticatedUser } from '@/utils/auth';
import { getEditionIdBySlug } from '@/utils/editions';
import { getCustomDescriptionLengthError, normalizeCustomDescription } from './custom-constants';
import { removeItemFromAllCollections } from './custom-collections';
import { isBeastWargear } from '@/types/equipment';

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
  const updateData: any = {
    ...updates,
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
  if (updates.equipment_category_id) {
    const { data: categoryData, error: categoryError } = await supabase
      .from('equipment_categories')
      .select('id, category_name')
      .eq('id', updates.equipment_category_id)
      .single();

    if (categoryError) {
      console.error('Error fetching equipment category:', categoryError);
      throw new Error(`Failed to find equipment category: ${categoryError.message}`);
    }

    updateData.equipment_category_id = categoryData.id;
    updateData.equipment_category = categoryData.category_name;

    const { data: current, error: currentError } = await supabase
      .from('custom_equipment')
      .select('equipment_category, exotic_beasts (id)')
      .eq('id', equipmentId)
      .single();
    if (currentError) throw new Error(`Failed to read the equipment: ${currentError.message}`);

    // A beast's equipment is created with its fighter type and keeps its category
    if (current.equipment_category !== categoryData.category_name
      && (isBeastWargear(categoryData.category_name) || current.exotic_beasts.length > 0)) {
      throw new Error(`Equipment cannot change category from ${current.equipment_category} to ${categoryData.category_name}`);
    }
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

  invalidateUserCustoms(user.id);

  return data;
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
    if (typeError) throw new Error(`Failed to delete the fighter type: ${typeError.message}`);
    await removeItemFromAllCollections(supabase, user.id, [{ type: 'fighter_type', id: beastType.id }]);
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
  /** Beast wargear only, which createCustomFighter creates with its fighter type */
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
    .select('id, category_name')
    .eq('id', data.equipment_category_id)
    .single();

  if (categoryError) {
    console.error('Error fetching equipment category:', categoryError);
    throw new Error(`Failed to find equipment category: ${categoryError.message}`);
  }

  if (isBeastWargear(categoryData.category_name) && !data.beast_custom_fighter_type_id) {
    throw new Error(`${categoryData.category_name} equipment is created with its fighter type`);
  }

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

  if (data.beast_custom_fighter_type_id) {
    const { error: linkError } = await supabase
      .from('exotic_beasts')
      .insert({ custom_equipment_id: newEquipment.id, custom_fighter_type_id: data.beast_custom_fighter_type_id });
    if (linkError) throw new Error(`Failed to link the fighter type: ${linkError.message}`);
  }

  invalidateUserCustoms(user.id);

  return newEquipment;
} 