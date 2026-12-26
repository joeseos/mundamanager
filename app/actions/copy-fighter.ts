'use server'

import { invalidateGang, invalidateFighter, invalidateUser } from '@/utils/cache-tags';
import { copyUploadedImages } from '@/utils/copy-uploaded-images';
import { gangImageFolders } from '@/utils/storage-cleanup';
import {createClient} from "@/utils/supabase/server";
import {checkAdmin, getAuthenticatedUser} from "@/utils/auth";
import { syncFighter } from '@/utils/syncVenatorSkillOverrides';
import { isVenatorGang } from '@/utils/venatorSkillAccess';
import { editionsConflict, gangEditionSlug } from '@/types/edition';

import {updateGangFinancials} from '@/utils/gang-rating-and-wealth';
import {logFighterAction} from '@/app/actions/logs/fighter-logs';
import {revalidateTag} from 'next/cache';
import { resolveFighterEditionSlug } from '@/utils/fighter-subtype-grants';
import { shouldClearSpecialisationForSubtypes } from '@/utils/keepTypePromotionN26';
import { grantSkillsForEffects } from '@/app/actions/equipment';

interface CopyFighterParams {
  fighter_id: string;
  target_gang_id: string;
  new_name?: string;
  deduct_credits?: boolean;
  add_to_rating?: boolean;
  copy_as_experienced?: boolean;
  calculated_cost?: number;
  copy_vehicles?: boolean;
}

interface CopyFighterResult {
  success: boolean;
  data?: {
    fighter_id: string;
    fighter_name: string;
    copied_vehicles?: number;
  };
  error?: string;
}

/**
 * Calculate the total cost of everything being copied, based on source fighter data.
 * For experienced copies, uses params.calculated_cost (includes skills cost from client).
 * For base copies, calculates server-side from source data.
 */
function calculateTotalCopyCost(
  sourceFighter: any,
  vehicleEquipment: any[],
  vehicleEffects: any[],
  params: CopyFighterParams
): number {
  if (params.copy_as_experienced) {
    // Experienced copy: modal's calculated_cost includes everything (skills, effects, etc.)
    return params.calculated_cost ?? sourceFighter.credits ?? 0;
  }

  // Base copy: calculate from source data
  const dbBaseCost = sourceFighter.credits || 0;
  const costAdjustment = sourceFighter.cost_adjustment || 0;

  const copiedEquipmentCost = (sourceFighter.fighter_equipment || [])
    .filter((eq: any) => !eq.vehicle_id)
    .reduce((sum: number, eq: any) => sum + (eq.purchase_cost || 0), 0);

  const copiedEffectsCost = (sourceFighter.fighter_effects || [])
    .filter((e: any) => {
      const cat = e.fighter_effect_type?.fighter_effect_category?.category_name;
      return cat !== 'injuries' && cat !== 'advancements' && cat !== 'power-boosts'
        && cat !== 'skills' && !e.fighter_skill_id;
    })
    .reduce((sum: number, e: any) => sum + (e.type_specific_data?.credits_increase || 0), 0);

  let copiedVehicleCost = 0;
  if (params.copy_vehicles !== false && sourceFighter.vehicles?.length > 0) {
    copiedVehicleCost = sourceFighter.vehicles.reduce(
      (sum: number, v: any) => sum + (v.cost || 0), 0
    );
    copiedVehicleCost += vehicleEquipment.reduce(
      (sum: number, eq: any) => sum + (eq.purchase_cost || 0), 0
    );
    copiedVehicleCost += vehicleEffects
      .filter((e: any) => {
        const cat = e.fighter_effect_type?.fighter_effect_category?.category_name;
        return cat !== 'lasting damages';
      })
      .reduce((sum: number, e: any) => sum + (e.type_specific_data?.credits_increase || 0), 0);
  }

  return dbBaseCost + costAdjustment + copiedEquipmentCost + copiedEffectsCost + copiedVehicleCost;
}

/**
 * Skills the fighter type grants on recruitment, as add-fighter.ts reads them. Always
 * stock skills: fighter_defaults has no custom_skill_id column, so if custom default
 * skills are ever added this and the filter in copySkills have to match on that too.
 */
async function getDefaultSkillIds(supabase: any, fighter: any): Promise<Set<string>> {
  const typeColumn = fighter.custom_fighter_type_id ? 'custom_fighter_type_id' : 'fighter_type_id';
  const typeId = fighter.custom_fighter_type_id || fighter.fighter_type_id;
  if (!typeId) return new Set();

  const { data, error } = await supabase
    .from('fighter_defaults')
    .select('skill_id')
    .eq(typeColumn, typeId)
    .not('skill_id', 'is', null);

  if (error) {
    console.warn('Failed to read default skills, copying none:', error.message);
    return new Set();
  }

  return new Set((data || []).map((row: any) => row.skill_id));
}

/**
 * Copy skills onto a fighter just created from sourceFighter: all of them when
 * experienced, otherwise only the type's defaults, inserted free since the type's base
 * cost already covers them. Returns source skill id -> new skill id for effect FKs.
 */
async function copySkills(
  supabase: any,
  sourceFighter: any,
  targetFighterId: string,
  userId: string,
  copyAsExperienced: boolean | undefined
): Promise<{ skillIdMap: Map<string, string>; error?: string }> {
  const skillIdMap = new Map<string, string>();
  // Gear-granted skills are granted again from the copied gear's effects
  // (grantCopiedEquipmentSkills), linked to the copy's own gear
  const sourceSkills = (sourceFighter.fighter_skills || []).filter(
    (skill: any) => !skill.fighter_effect?.fighter_equipment_id
  );
  if (sourceSkills.length === 0) return { skillIdMap };

  let skillsToCopy = sourceSkills;
  if (!copyAsExperienced) {
    const defaultSkillIds = await getDefaultSkillIds(supabase, sourceFighter);
    skillsToCopy = sourceSkills.filter((skill: any) => skill.skill_id && defaultSkillIds.has(skill.skill_id));
  }
  if (skillsToCopy.length === 0) return { skillIdMap };

  const skillRows = skillsToCopy.map((skill: any) => ({
    fighter_id: targetFighterId,
    skill_id: skill.skill_id,
    custom_skill_id: skill.custom_skill_id ?? null,
    credits_increase: copyAsExperienced ? (skill.credits_increase ?? 0) : 0,
    xp_cost: copyAsExperienced ? (skill.xp_cost ?? 0) : 0,
    is_advance: copyAsExperienced ? (skill.is_advance ?? false) : false,
    user_id: userId
  }));

  const { data: insertedSkills, error } = await supabase
    .from('fighter_skills')
    .insert(skillRows)
    .select('id');

  if (error) return { skillIdMap, error: error.message };

  skillsToCopy.forEach((skill: any, i: number) => {
    if (insertedSkills?.[i]?.id) skillIdMap.set(skill.id, insertedSkills[i].id);
  });

  return { skillIdMap };
}

/** Grants the skills that the copied effects of copied gear come with. */
async function grantCopiedEquipmentSkills(
  supabase: any,
  fighterId: string,
  copiedEffects: Array<{ type_specific_data: any; fighter_equipment_id: string | null }>,
  insertedEffects: Array<{ id: string }>,
  userId: string
): Promise<void> {
  await grantSkillsForEffects(
    supabase,
    fighterId,
    copiedEffects.flatMap((effect, index) =>
      effect.fighter_equipment_id && insertedEffects[index]
        ? [{ id: insertedEffects[index].id, type_specific_data: effect.type_specific_data }]
        : []
    ),
    userId
  );
}

/**
 * Points copied effect-granted skills (injuries) at the copy's own copies of
 * their effects.
 */
async function linkCopiedEffectSkills(
  supabase: any,
  sourceSkills: any[] | null | undefined,
  skillIdMap: Map<string, string>,
  sourceEffects: Array<{ id: string }>,
  insertedEffects: Array<{ id: string }>
): Promise<boolean> {
  const effectIdMap = new Map(sourceEffects.map((effect, index) => [effect.id, insertedEffects[index]?.id]));

  for (const skill of sourceSkills ?? []) {
    const newSkillId = skillIdMap.get(skill.id);
    const newEffectId = effectIdMap.get(skill.fighter_effect_id);
    if (!newSkillId || !newEffectId) continue;
    const { error } = await supabase
      .from('fighter_skills')
      .update({ fighter_effect_id: newEffectId })
      .eq('id', newSkillId);
    if (error) return false;
  }

  return true;
}

export async function copyFighter(params: CopyFighterParams): Promise<CopyFighterResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);
    const isAdmin = await checkAdmin(supabase);

    const { data: sourceFighter, error: fetchError } = await supabase
      .from('fighters')
      .select(`
        *,
        fighter_equipment(
          id,
          equipment_id,
          custom_equipment_id,
          purchase_cost,
          original_cost,
          is_master_crafted,
          is_editable,
          vehicle_id,
          fighter_skill_id,
          sort_order
        ),
        fighter_skills(
          id,
          skill_id,
          custom_skill_id,
          credits_increase,
          xp_cost,
          is_advance,
          fighter_effect_id, fighter_effect:fighter_effects!fighter_skills_fighter_effect_id_fkey(fighter_equipment_id)
        ),
        fighter_effects(
          id,
          effect_name,
          fighter_effect_type_id,
          type_specific_data,
          fighter_equipment_id,
          target_equipment_id,
          fighter_skill_id,
          fighter_effect_type:fighter_effect_type_id(
            fighter_effect_category:fighter_effect_category_id(
              category_name
            )
          ),
          fighter_effect_modifiers(
            stat_name,
            numeric_value,
            operation
          )
        ),
        fighter_injuries(
          injury_id,
          injury_name,
          code_1,
          code_2,
          characteristic_1,
          characteristic_2
        ),
        vehicles(
          id,
          vehicle_name,
          vehicle_type_id,
          vehicle_type,
          movement,
          front,
          side,
          rear,
          hull_points,
          handling,
          save,
          body_slots,
          body_slots_occupied,
          drive_slots,
          drive_slots_occupied,
          engine_slots,
          engine_slots_occupied,
          special_rules,
          cost
        ),
        fighter_exotic_beasts!fighter_exotic_beasts_fighter_owner_id_fkey(
          id,
          fighter_owner_id,
          fighter_pet_id,
          fighter_equipment_id
        )
      `)
      .eq('id', params.fighter_id)
      .single();

    if (fetchError || !sourceFighter) {
      console.error('Error fetching fighter:', fetchError);
      return { success: false, error: `Fighter not found: ${fetchError?.message || 'Unknown error'}` };
    }

    const editionSlug = await resolveFighterEditionSlug(supabase, params.fighter_id);

    // Fetch vehicle equipment separately (linked via vehicle_id, not fighter_id)
    let vehicleEquipment: any[] = [];
    if (sourceFighter.vehicles?.length > 0) {
      const vehicleIds = sourceFighter.vehicles.map((v: any) => v.id);

      const { data: vEquip } = await supabase
        .from('fighter_equipment')
        .select('*')
        .in('vehicle_id', vehicleIds);

      vehicleEquipment = vEquip || [];
    }

    // Fetch vehicle effects (lasting damages, upgrades)
    let vehicleEffects: any[] = [];
    if (sourceFighter.vehicles?.length > 0) {
      const vehicleIds = sourceFighter.vehicles.map((v: any) => v.id);

      const { data: vEffects } = await supabase
        .from('fighter_effects')
        .select(`
          *,
          fighter_effect_modifiers(*),
          fighter_effect_type:fighter_effect_type_id(
            fighter_effect_category:fighter_effect_category_id(
              category_name
            )
          )
        `)
        .in('vehicle_id', vehicleIds);

      vehicleEffects = vEffects || [];
    }

    const { data: gangs, error: gangError } = await supabase
      .from('gangs')
      .select(`
        id, user_id, rating, credits, gang_type, custom_gang_type_id,
        gang_types!gang_type_id ( editions:edition_id ( slug ) ),
        custom_gang_types!custom_gang_type_id ( editions:edition_id ( slug ) )
      `)
      .in('id', [sourceFighter.gang_id, params.target_gang_id]);

    const sourceGang = gangs?.find((g: any) => g.id === sourceFighter.gang_id);
    // The gang the copy joins: its credits, owner and gang type apply from here on
    const gang = gangs?.find((g: any) => g.id === params.target_gang_id);

    if (gangError || !sourceGang || !gang) {
      return { success: false, error: 'Gang not found' };
    }

    if (gang.user_id !== user.id && !isAdmin) {
      return { success: false, error: 'Unauthorized: You do not own this gang' };
    }

    if (sourceGang.user_id !== gang.user_id) {
      return { success: false, error: 'Can only copy fighters to a gang with the same owner' };
    }

    if (editionsConflict(gangEditionSlug(sourceGang), gangEditionSlug(gang))) {
      return { success: false, error: 'Can only copy fighters to a gang of the same edition' };
    }

    // Calculate the total cost of everything being copied (server-side, authoritative)
    const totalCopyCost = calculateTotalCopyCost(
      sourceFighter, vehicleEquipment, vehicleEffects, params
    );

    if (params.deduct_credits) {
      const currentCredits = gang.credits || 0;
      if (currentCredits < totalCopyCost) {
        return {
          success: false,
          error: `Not enough credits. Gang has ${currentCredits} credits but copy costs ${totalCopyCost}`
        };
      }
    }

    const { data: maxPositionData } = await supabase
      .from('fighters')
      .select('position')
      .eq('gang_id', params.target_gang_id)
      .order('position', { ascending: false })
      .limit(1)
      .single();

    const nextPosition = (maxPositionData?.position ?? -1) + 1;
    const newFighterName = params.new_name || sourceFighter.fighter_name;
    const copySpecialisation = shouldClearSpecialisationForSubtypes(
      editionSlug,
      sourceFighter.fighter_subtypes
    )
      ? { fighter_specialisation: null, fighter_specialisation_id: null }
      : {
          fighter_specialisation: sourceFighter.fighter_specialisation,
          fighter_specialisation_id: sourceFighter.fighter_specialisation_id,
        };

    const fighterData: any = {
      gang_id: params.target_gang_id,
      fighter_name: newFighterName,
      fighter_type: sourceFighter.fighter_type,
      fighter_type_id: sourceFighter.fighter_type_id,
      fighter_subtypes: sourceFighter.fighter_subtypes || [],
      fighter_specialisation: copySpecialisation.fighter_specialisation,
      fighter_specialisation_id: copySpecialisation.fighter_specialisation_id,
      promoted_from_prospect: sourceFighter.promoted_from_prospect ?? false,
      fighter_variant: sourceFighter.fighter_variant,
      custom_fighter_type_id: sourceFighter.custom_fighter_type_id,
      fighter_gang_legacy_id: sourceFighter.fighter_gang_legacy_id,
      user_id: gang.user_id,

      movement: sourceFighter.movement,
      weapon_skill: sourceFighter.weapon_skill,
      ballistic_skill: sourceFighter.ballistic_skill,
      strength: sourceFighter.strength,
      toughness: sourceFighter.toughness,
      wounds: sourceFighter.wounds,
      initiative: sourceFighter.initiative,
      attacks: sourceFighter.attacks,
      leadership: sourceFighter.leadership,
      cool: sourceFighter.cool,
      willpower: sourceFighter.willpower,
      intelligence: sourceFighter.intelligence,
      save: sourceFighter.save ?? null,
      is_vehicle: sourceFighter.is_vehicle ?? false,

      // Recruitment XP is a property of the fighter type, not of what the copy
      // went on to earn, so it survives a non-experienced copy. Resetting it to 0
      // would move an N26 fighter recruited at 13 XP onto the 3-wide Rookie track.
      // NULL means N/A and copies across as such; xp still falls back to 0,
      // which is a number even when the model has no recruitment value.
      starting_xp: sourceFighter.starting_xp,
      xp: params.copy_as_experienced ? sourceFighter.xp : (sourceFighter.starting_xp ?? 0),
      total_xp: params.copy_as_experienced ? sourceFighter.total_xp : 0,
      kills: params.copy_as_experienced ? sourceFighter.kills : 0,

      credits: sourceFighter.credits,
      cost_adjustment: sourceFighter.cost_adjustment,

      special_rules: sourceFighter.special_rules,
      free_skill: sourceFighter.free_skill,
      label: sourceFighter.label,
      image_url: null, // Gets its own copy of the source's image once the copy is complete
      note: sourceFighter.note,
      note_backstory: sourceFighter.note_backstory,

      killed: false,
      retired: false,
      enslaved: false,
      captured: false,
      recovery: false,
      starved: false,

      position: nextPosition
    };

    const { data: newFighter, error: insertError } = await supabase
      .from('fighters')
      .insert(fighterData)
      .select('id, fighter_name')
      .single();

    if (insertError || !newFighter) {
      return { success: false, error: `Failed to copy fighter: ${insertError?.message}` };
    }

    const newFighterId = newFighter.id;

    const gangEditionForSync = gangEditionSlug(gang);
    if (isVenatorGang(gangEditionForSync, gang.gang_type, Boolean(gang.custom_gang_type_id))) {
      try {
        await syncFighter(
          {
            fighterId: newFighterId,
            gangId: params.target_gang_id,
            gangType: gang.gang_type,
            editionSlug: gangEditionForSync,
            isCustomGangType: Boolean(gang.custom_gang_type_id),
            subtypes: Array.isArray(fighterData.fighter_subtypes)
              ? fighterData.fighter_subtypes
              : [],
          },
          supabase,
        );
      } catch (err) {
        console.error('syncFighter failed after copy-fighter', err);
        const { error: deleteErr } = await supabase.from('fighters').delete().eq('id', newFighterId);
        if (deleteErr) {
          console.error('Failed to roll back copied fighter after syncFighter failure', deleteErr);
          return {
            success: false,
            error: 'Failed to copy fighter skill access, and the incomplete copy could not be removed. Please delete it and try again.',
          };
        }
        return {
          success: false,
          error: 'Failed to copy fighter skill access. Please try again.',
        };
      }
    }

    // Vehicle ID mapping for equipment remapping
    const vehicleIdMap = new Map<string, string>();
    let copiedVehicleCount = 0;

    // Beast fighter IDs for rollback
    const newBeastFighterIds: string[] = [];

    const imageCopies = [{ id: newFighterId, sourceUrl: sourceFighter.image_url }];

    // Helper function to rollback (delete the created fighter) on error
    const rollbackFighter = async (errorMessage: string) => {
      console.error('Rolling back fighter creation due to error:', errorMessage);

      // Delete any created beast fighters (beast ownership records and effects cascade)
      if (newBeastFighterIds.length > 0) {
        await supabase.from('fighters').delete().in('id', newBeastFighterIds);
      }

      // Delete any created vehicles first (due to FK constraint)
      if (vehicleIdMap.size > 0) {
        const newVehicleIds = Array.from(vehicleIdMap.values());
        await supabase.from('vehicles').delete().in('id', newVehicleIds);
      }

      // Delete the fighter
      await supabase.from('fighters').delete().eq('id', newFighterId);

      return { success: false, error: errorMessage };
    };

    // Copy vehicles (if enabled and fighter has vehicles)
    if (params.copy_vehicles !== false && sourceFighter.vehicles?.length > 0) {
      for (const vehicle of sourceFighter.vehicles) {
        const vehicleInsertData: any = {
          vehicle_name: vehicle.vehicle_name,
          vehicle_type_id: vehicle.vehicle_type_id,
          vehicle_type: vehicle.vehicle_type,
          movement: vehicle.movement,
          front: vehicle.front,
          side: vehicle.side,
          rear: vehicle.rear,
          hull_points: vehicle.hull_points,
          handling: vehicle.handling,
          save: vehicle.save,
          body_slots: vehicle.body_slots,
          body_slots_occupied: vehicle.body_slots_occupied,
          drive_slots: vehicle.drive_slots,
          drive_slots_occupied: vehicle.drive_slots_occupied,
          engine_slots: vehicle.engine_slots,
          engine_slots_occupied: vehicle.engine_slots_occupied,
          special_rules: vehicle.special_rules,
          cost: vehicle.cost,
          gang_id: params.target_gang_id,
          fighter_id: newFighterId
        };

        const { data: newVehicle, error: vehicleError } = await supabase
          .from('vehicles')
          .insert(vehicleInsertData)
          .select()
          .single();

        if (vehicleError || !newVehicle) {
          return await rollbackFighter(`Failed to copy vehicle: ${vehicleError?.message}`);
        }

        vehicleIdMap.set(vehicle.id, newVehicle.id);
        copiedVehicleCount++;
      }
    }

    // Copy skills before equipment — the skill ID map feeds fighter_skill_id on
    // effects and on skill-granted equipment
    const { skillIdMap, error: skillsError } = await copySkills(
      supabase, sourceFighter, newFighterId, gang.user_id, params.copy_as_experienced
    );

    if (skillsError) {
      return await rollbackFighter(`Failed to copy skills: ${skillsError}`);
    }

    // Copy equipment (fighter equipment only - no vehicle_id)
    // Build equipment ID map for effect FK remapping
    const equipmentIdMap = new Map<string, string>();

    if (sourceFighter.fighter_equipment && sourceFighter.fighter_equipment.length > 0) {
      const sourceEquipNonVehicle = sourceFighter.fighter_equipment
        .filter((eq: any) => !eq.vehicle_id);

      for (const eq of sourceEquipNonVehicle) {
        // Skill-granted equipment goes with its skill; a base copy that left the
        // skill behind leaves the item behind too
        const mappedSkillId = eq.fighter_skill_id ? skillIdMap.get(eq.fighter_skill_id) : null;
        if (eq.fighter_skill_id && !mappedSkillId) continue;

        const { data: inserted, error: equipmentError } = await supabase
          .from('fighter_equipment')
          .insert({
            fighter_id: newFighterId,
            equipment_id: eq.equipment_id,
            custom_equipment_id: eq.custom_equipment_id,
            purchase_cost: eq.purchase_cost,
            original_cost: eq.original_cost,
            is_master_crafted: eq.is_master_crafted || false,
            is_editable: eq.is_editable || false,
            fighter_skill_id: mappedSkillId,
            sort_order: eq.sort_order,
            gang_id: params.target_gang_id,
            user_id: gang.user_id
          })
          .select('id')
          .single();

        if (equipmentError) {
          return await rollbackFighter(`Failed to copy equipment: ${equipmentError.message}`);
        }

        if (inserted) {
          equipmentIdMap.set(eq.id, inserted.id);
        }
      }
    }

    // Copy vehicle equipment (if vehicles were copied) — extend equipment ID map
    if (vehicleIdMap.size > 0 && vehicleEquipment.length > 0) {
      const sourceVehicleEquipFiltered = vehicleEquipment
        .filter((eq: any) => vehicleIdMap.has(eq.vehicle_id));

      for (const eq of sourceVehicleEquipFiltered) {
        const { data: inserted, error: vehicleEquipError } = await supabase
          .from('fighter_equipment')
          .insert({
            vehicle_id: vehicleIdMap.get(eq.vehicle_id),
            equipment_id: eq.equipment_id,
            custom_equipment_id: eq.custom_equipment_id,
            purchase_cost: eq.purchase_cost,
            original_cost: eq.original_cost,
            is_master_crafted: eq.is_master_crafted || false,
            is_editable: eq.is_editable || false,
            sort_order: eq.sort_order,
            gang_id: params.target_gang_id,
            user_id: gang.user_id
          })
          .select('id')
          .single();

        if (vehicleEquipError) {
          return await rollbackFighter(`Failed to copy vehicle equipment: ${vehicleEquipError.message}`);
        }

        if (inserted) {
          equipmentIdMap.set(eq.id, inserted.id);
        }
      }
    }

    // Copy effects and modifiers (when experienced: all effects; when not: exclude injuries and advancements)
    if (sourceFighter.fighter_effects && sourceFighter.fighter_effects.length > 0) {
      const effectsToCopyList = params.copy_as_experienced
        ? sourceFighter.fighter_effects
        : sourceFighter.fighter_effects.filter((effect: any) => {
            const categoryName = effect.fighter_effect_type?.fighter_effect_category?.category_name;
            return categoryName !== 'injuries' && categoryName !== 'advancements' && categoryName !== 'power-boosts'
              && categoryName !== 'skills' && !effect.fighter_skill_id;
          });

      if (effectsToCopyList.length > 0) {
        const effectsToCopy = effectsToCopyList.map((effect: any) => {
          let mappedEquipId: string | null = null;
          if (effect.fighter_equipment_id) {
            mappedEquipId = equipmentIdMap.get(effect.fighter_equipment_id) || null;
            if (!mappedEquipId) {
              console.warn(`Equipment ID remap miss: fighter_equipment_id ${effect.fighter_equipment_id} not found in map`);
            }
          }
          let mappedTargetId: string | null = null;
          if (effect.target_equipment_id) {
            mappedTargetId = equipmentIdMap.get(effect.target_equipment_id) || null;
            if (!mappedTargetId) {
              console.warn(`Equipment ID remap miss: target_equipment_id ${effect.target_equipment_id} not found in map`);
            }
          }
          let mappedSkillId: string | null = null;
          if (effect.fighter_skill_id) {
            mappedSkillId = skillIdMap.get(effect.fighter_skill_id) || null;
            if (!mappedSkillId) {
              console.warn(`Skill ID remap miss: fighter_skill_id ${effect.fighter_skill_id} not found in map`);
            }
          }
          return {
            fighter_id: newFighterId,
            effect_name: effect.effect_name,
            fighter_effect_type_id: effect.fighter_effect_type_id,
            type_specific_data: effect.type_specific_data,
            fighter_equipment_id: mappedEquipId,
            target_equipment_id: mappedTargetId,
            fighter_skill_id: mappedSkillId,
            user_id: gang.user_id
          };
        });

        const { data: insertedEffects, error: effectsError } = await supabase
          .from('fighter_effects')
          .insert(effectsToCopy)
          .select('id');

        if (effectsError) {
          return await rollbackFighter(`Failed to copy effects: ${effectsError.message}`);
        }

        if (insertedEffects) {
          await grantCopiedEquipmentSkills(supabase, newFighterId, effectsToCopy, insertedEffects, gang.user_id);
          if (!await linkCopiedEffectSkills(supabase, sourceFighter.fighter_skills, skillIdMap, effectsToCopyList, insertedEffects)) {
            return await rollbackFighter('Failed to link a copied skill to its copied injury');
          }

          const allModifiers: any[] = [];
          effectsToCopyList.forEach((sourceEffect: any, index: number) => {
            const newEffectId = insertedEffects[index]?.id;
            if (newEffectId && sourceEffect.fighter_effect_modifiers) {
              sourceEffect.fighter_effect_modifiers.forEach((modifier: any) => {
                allModifiers.push({
                  fighter_effect_id: newEffectId,
                  stat_name: modifier.stat_name,
                  numeric_value: modifier.numeric_value,
                  operation: modifier.operation ?? null
                });
              });
            }
          });

          if (allModifiers.length > 0) {
            const { error: modifiersError } = await supabase
              .from('fighter_effect_modifiers')
              .insert(allModifiers);

            if (modifiersError) {
              return await rollbackFighter(`Failed to copy effect modifiers: ${modifiersError.message}`);
            }
          }
        }
      }
    }

    // Copy injuries (only if copying as experienced)
    if (params.copy_as_experienced && sourceFighter.fighter_injuries && sourceFighter.fighter_injuries.length > 0) {
      const injuriesToCopy = sourceFighter.fighter_injuries.map((injury: any) => ({
        fighter_id: newFighterId,
        injury_id: injury.injury_id,
        injury_name: injury.injury_name,
        code_1: injury.code_1,
        code_2: injury.code_2,
        characteristic_1: injury.characteristic_1,
        characteristic_2: injury.characteristic_2
      }));

      const { error: injuriesError } = await supabase
        .from('fighter_injuries')
        .insert(injuriesToCopy);

      if (injuriesError) {
        return await rollbackFighter(`Failed to copy injuries: ${injuriesError.message}`);
      }
    }

    // Copy vehicle effects (lasting damages, upgrades) if vehicles were copied. When not copy_as_experienced, exclude lasting damages.
    if (vehicleIdMap.size > 0 && vehicleEffects.length > 0) {
      for (const effect of vehicleEffects) {
        if (!vehicleIdMap.has(effect.vehicle_id)) continue;

        if (!params.copy_as_experienced) {
          const categoryName = effect.fighter_effect_type?.fighter_effect_category?.category_name;
          if (categoryName === 'lasting damages') continue;
        }

        let mappedEquipId: string | null = null;
        if (effect.fighter_equipment_id) {
          mappedEquipId = equipmentIdMap.get(effect.fighter_equipment_id) || null;
          if (!mappedEquipId) {
            console.warn(`Equipment ID remap miss: fighter_equipment_id ${effect.fighter_equipment_id} not found in map`);
          }
        }
        let mappedTargetId: string | null = null;
        if (effect.target_equipment_id) {
          mappedTargetId = equipmentIdMap.get(effect.target_equipment_id) || null;
          if (!mappedTargetId) {
            console.warn(`Equipment ID remap miss: target_equipment_id ${effect.target_equipment_id} not found in map`);
          }
        }
        const effectInsertData = {
          vehicle_id: vehicleIdMap.get(effect.vehicle_id),
          effect_name: effect.effect_name,
          fighter_effect_type_id: effect.fighter_effect_type_id,
          type_specific_data: effect.type_specific_data,
          fighter_equipment_id: mappedEquipId,
          target_equipment_id: mappedTargetId,
          user_id: gang.user_id
        };

        const { data: newEffect, error: effectError } = await supabase
          .from('fighter_effects')
          .insert(effectInsertData)
          .select('id')
          .single();

        if (effectError) {
          return await rollbackFighter(`Failed to copy vehicle effect: ${effectError.message}`);
        }

        // Copy effect modifiers
        if (newEffect && effect.fighter_effect_modifiers?.length > 0) {
          const modifiersToCopy = effect.fighter_effect_modifiers.map((m: any) => ({
            fighter_effect_id: newEffect.id,
            stat_name: m.stat_name,
            numeric_value: m.numeric_value,
            operation: m.operation ?? null
          }));

          const { error: modifiersError } = await supabase
            .from('fighter_effect_modifiers')
            .insert(modifiersToCopy);

          if (modifiersError) {
            return await rollbackFighter(`Failed to copy vehicle effect modifiers: ${modifiersError.message}`);
          }
        }
      }
    }

    // Copy exotic beasts
    if (sourceFighter.fighter_exotic_beasts && sourceFighter.fighter_exotic_beasts.length > 0) {
      for (const beastRecord of sourceFighter.fighter_exotic_beasts) {
        // Fetch full beast fighter data
        const { data: beastFighter, error: beastFetchError } = await supabase
          .from('fighters')
          .select(`
            *,
            fighter_equipment(id, equipment_id, custom_equipment_id, purchase_cost, original_cost, is_master_crafted, is_editable, fighter_skill_id, sort_order),
            fighter_skills(id, skill_id, custom_skill_id, credits_increase, xp_cost, is_advance, fighter_effect_id, fighter_effect:fighter_effects!fighter_skills_fighter_effect_id_fkey(fighter_equipment_id)),
            fighter_effects(
              id, effect_name, fighter_effect_type_id, type_specific_data,
              fighter_equipment_id, target_equipment_id, fighter_skill_id,
              fighter_effect_type:fighter_effect_type_id(
                fighter_effect_category:fighter_effect_category_id(category_name)
              ),
              fighter_effect_modifiers(stat_name, numeric_value, operation)
            )
          `)
          .eq('id', beastRecord.fighter_pet_id)
          .single();

        if (beastFetchError || !beastFighter) {
          return await rollbackFighter(`Failed to fetch beast fighter: ${beastFetchError?.message}`);
        }

        // Insert new beast fighter (fighter_pet_id set to null initially, linked after ownership record)
        const beastSpecialisation = shouldClearSpecialisationForSubtypes(
          editionSlug,
          beastFighter.fighter_subtypes
        )
          ? { fighter_specialisation: null, fighter_specialisation_id: null }
          : {
              fighter_specialisation: beastFighter.fighter_specialisation,
              fighter_specialisation_id: beastFighter.fighter_specialisation_id,
            };

        const { data: newBeastFighter, error: beastInsertError } = await supabase
          .from('fighters')
          .insert({
            gang_id: params.target_gang_id,
            fighter_name: beastFighter.fighter_name,
            fighter_type: beastFighter.fighter_type,
            fighter_type_id: beastFighter.fighter_type_id,
            fighter_subtypes: beastFighter.fighter_subtypes || [],
            fighter_specialisation: beastSpecialisation.fighter_specialisation,
            fighter_specialisation_id: beastSpecialisation.fighter_specialisation_id,
            fighter_variant: beastFighter.fighter_variant,
            custom_fighter_type_id: beastFighter.custom_fighter_type_id,
            fighter_gang_legacy_id: beastFighter.fighter_gang_legacy_id,
            user_id: gang.user_id,
            movement: beastFighter.movement,
            weapon_skill: beastFighter.weapon_skill,
            ballistic_skill: beastFighter.ballistic_skill,
            strength: beastFighter.strength,
            toughness: beastFighter.toughness,
            wounds: beastFighter.wounds,
            initiative: beastFighter.initiative,
            attacks: beastFighter.attacks,
            leadership: beastFighter.leadership,
            cool: beastFighter.cool,
            willpower: beastFighter.willpower,
            intelligence: beastFighter.intelligence,
            save: beastFighter.save ?? null,
            starting_xp: beastFighter.starting_xp,
            xp: params.copy_as_experienced ? beastFighter.xp : (beastFighter.starting_xp ?? 0),
            total_xp: params.copy_as_experienced ? beastFighter.total_xp : 0,
            kills: params.copy_as_experienced ? beastFighter.kills : 0,
            credits: beastFighter.credits,
            cost_adjustment: beastFighter.cost_adjustment,
            special_rules: beastFighter.special_rules,
            free_skill: beastFighter.free_skill,
            label: beastFighter.label,
            image_url: null,
            note: beastFighter.note,
            note_backstory: beastFighter.note_backstory,
            killed: false,
            retired: false,
            enslaved: false,
            captured: false,
            recovery: false,
            starved: false,
            fighter_pet_id: null
          })
          .select('id')
          .single();

        if (beastInsertError || !newBeastFighter) {
          return await rollbackFighter(`Failed to copy beast fighter: ${beastInsertError?.message}`);
        }

        newBeastFighterIds.push(newBeastFighter.id);
        imageCopies.push({ id: newBeastFighter.id, sourceUrl: beastFighter.image_url });

        // Copy beast skills first — the skill ID map relinks skill-granted equipment
        const { skillIdMap: beastSkillIdMap, error: beastSkillsError } = await copySkills(
          supabase, beastFighter, newBeastFighter.id, gang.user_id, params.copy_as_experienced
        );

        if (beastSkillsError) {
          return await rollbackFighter(`Failed to copy beast skills: ${beastSkillsError}`);
        }

        // Copy beast equipment — build per-beast equipment ID map for effect FK remapping
        const beastEquipmentIdMap = new Map<string, string>();
        if (beastFighter.fighter_equipment && beastFighter.fighter_equipment.length > 0) {
          for (const eq of beastFighter.fighter_equipment) {
            const mappedSkillId = eq.fighter_skill_id ? beastSkillIdMap.get(eq.fighter_skill_id) : null;
            if (eq.fighter_skill_id && !mappedSkillId) continue;

            const { data: insertedBeastEquip, error: beastEquipError } = await supabase
              .from('fighter_equipment')
              .insert({
                fighter_id: newBeastFighter.id,
                equipment_id: eq.equipment_id,
                custom_equipment_id: eq.custom_equipment_id,
                purchase_cost: eq.purchase_cost,
                original_cost: eq.original_cost,
                is_master_crafted: eq.is_master_crafted || false,
                is_editable: eq.is_editable || false,
                fighter_skill_id: mappedSkillId,
                sort_order: eq.sort_order,
                gang_id: params.target_gang_id,
                user_id: gang.user_id
              })
              .select('id')
              .single();

            if (beastEquipError) {
              return await rollbackFighter(`Failed to copy beast equipment: ${beastEquipError.message}`);
            }
            if (insertedBeastEquip) {
              beastEquipmentIdMap.set(eq.id, insertedBeastEquip.id);
            }
          }
        }

        // Copy beast effects and modifiers
        if (beastFighter.fighter_effects && beastFighter.fighter_effects.length > 0) {
          const beastEffectsToCopyList = params.copy_as_experienced
            ? beastFighter.fighter_effects
            : beastFighter.fighter_effects.filter((effect: any) => {
                const categoryName = effect.fighter_effect_type?.fighter_effect_category?.category_name;
                return categoryName !== 'injuries' && categoryName !== 'advancements' && categoryName !== 'power-boosts'
                  && categoryName !== 'skills' && !effect.fighter_skill_id;
              });

          if (beastEffectsToCopyList.length > 0) {
            const beastEffectsToCopy = beastEffectsToCopyList.map((effect: any) => {
              let mappedEquipId: string | null = null;
              if (effect.fighter_equipment_id) {
                mappedEquipId = beastEquipmentIdMap.get(effect.fighter_equipment_id) || null;
                if (!mappedEquipId) {
                  console.warn(`Beast equipment ID remap miss: fighter_equipment_id ${effect.fighter_equipment_id} not found in map`);
                }
              }
              let mappedTargetId: string | null = null;
              if (effect.target_equipment_id) {
                mappedTargetId = beastEquipmentIdMap.get(effect.target_equipment_id) || null;
                if (!mappedTargetId) {
                  console.warn(`Beast equipment ID remap miss: target_equipment_id ${effect.target_equipment_id} not found in map`);
                }
              }
              let mappedSkillId: string | null = null;
              if (effect.fighter_skill_id) {
                mappedSkillId = beastSkillIdMap.get(effect.fighter_skill_id) || null;
                if (!mappedSkillId) {
                  console.warn(`Beast skill ID remap miss: fighter_skill_id ${effect.fighter_skill_id} not found in map`);
                }
              }
              return {
                fighter_id: newBeastFighter.id,
                effect_name: effect.effect_name,
                fighter_effect_type_id: effect.fighter_effect_type_id,
                type_specific_data: effect.type_specific_data,
                fighter_equipment_id: mappedEquipId,
                target_equipment_id: mappedTargetId,
                fighter_skill_id: mappedSkillId,
                user_id: gang.user_id
              };
            });

            const { data: insertedBeastEffects, error: beastEffectsError } = await supabase
              .from('fighter_effects')
              .insert(beastEffectsToCopy)
              .select('id');

            if (beastEffectsError) {
              return await rollbackFighter(`Failed to copy beast effects: ${beastEffectsError.message}`);
            }

            if (insertedBeastEffects) {
              await grantCopiedEquipmentSkills(supabase, newBeastFighter.id, beastEffectsToCopy, insertedBeastEffects, gang.user_id);
              if (!await linkCopiedEffectSkills(supabase, beastFighter.fighter_skills, beastSkillIdMap, beastEffectsToCopyList, insertedBeastEffects)) {
                return await rollbackFighter('Failed to link a copied beast skill to its copied injury');
              }

              const allBeastModifiers: any[] = [];
              beastEffectsToCopyList.forEach((sourceEffect: any, index: number) => {
                const newEffectId = insertedBeastEffects[index]?.id;
                if (newEffectId && sourceEffect.fighter_effect_modifiers) {
                  sourceEffect.fighter_effect_modifiers.forEach((modifier: any) => {
                    allBeastModifiers.push({
                      fighter_effect_id: newEffectId,
                      stat_name: modifier.stat_name,
                      numeric_value: modifier.numeric_value,
                      operation: modifier.operation ?? null
                    });
                  });
                }
              });

              if (allBeastModifiers.length > 0) {
                const { error: beastModifiersError } = await supabase
                  .from('fighter_effect_modifiers')
                  .insert(allBeastModifiers);

                if (beastModifiersError) {
                  return await rollbackFighter(`Failed to copy beast effect modifiers: ${beastModifiersError.message}`);
                }
              }
            }
          }
        }

        // Create ownership record — remap fighter_equipment_id via the owner's equipmentIdMap
        const { data: ownershipRecord, error: ownershipError } = await supabase
          .from('fighter_exotic_beasts')
          .insert({
            fighter_owner_id: newFighterId,
            fighter_pet_id: newBeastFighter.id,
            fighter_equipment_id: beastRecord.fighter_equipment_id
              ? equipmentIdMap.get(beastRecord.fighter_equipment_id) || null
              : null
          })
          .select('id')
          .single();

        if (ownershipError || !ownershipRecord) {
          return await rollbackFighter(`Failed to create beast ownership record: ${ownershipError?.message}`);
        }

        // Link the beast fighter back to the ownership record
        const { error: beastLinkError } = await supabase
          .from('fighters')
          .update({ fighter_pet_id: ownershipRecord.id })
          .eq('id', newBeastFighter.id);

        if (beastLinkError) {
          return await rollbackFighter(`Failed to link beast fighter to ownership record: ${beastLinkError.message}`);
        }
      }
    }

    // Update rating/wealth using helper (handles cache invalidation)
    // totalCopyCost includes everything being copied (base + equipment + effects + vehicles)
    const financialResult = await updateGangFinancials(supabase, {
      gangId: params.target_gang_id,
      ratingDelta: totalCopyCost,
      creditsDelta: params.deduct_credits ? -totalCopyCost : 0,
      costTarget: params.add_to_rating === false ? 'none' : 'rating'
    });

    if (!financialResult.success) {
      return await rollbackFighter(financialResult.error || 'Failed to update gang financials');
    }

    // Update last_updated separately (not part of financials)
    if (params.deduct_credits) {
      await supabase
        .from('gangs')
        .update({ last_updated: new Date().toISOString() })
        .eq('id', params.target_gang_id);
    }

    const [, fightersFolder] = gangImageFolders(params.target_gang_id);
    await copyUploadedImages(supabase, 'fighters', fightersFolder, imageCopies);

    invalidateFighter(newFighterId, params.target_gang_id);
    invalidateUser(gang.user_id);

    // Invalidate vehicle-related caches if vehicles were copied
    if (copiedVehicleCount > 0) {
      invalidateGang(params.target_gang_id);
    }

    await logFighterAction({
      gang_id: params.target_gang_id,
      fighter_id: newFighterId,
      fighter_name: newFighterName,
      action_type: 'fighter_copied',
      fighter_credits: totalCopyCost,
      source_fighter_name: sourceFighter.fighter_name,
      copy_type: params.copy_as_experienced ? 'experienced' : 'base',
      user_id: user.id,
      oldCredits: financialResult.oldValues?.credits,
      oldRating: financialResult.oldValues?.rating,
      oldWealth: financialResult.oldValues?.wealth,
      newCredits: financialResult.newValues?.credits,
      newRating: financialResult.newValues?.rating,
      newWealth: financialResult.newValues?.wealth
    });

    return {
      success: true,
      data: {
        fighter_id: newFighterId,
        fighter_name: newFighterName,
        copied_vehicles: copiedVehicleCount > 0 ? copiedVehicleCount : undefined
      }
    };

  } catch (error) {
    console.error('Error copying fighter:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    };
  }
}
