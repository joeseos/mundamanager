'use server'

import { TAGS, invalidateGang, invalidateFighter, invalidateGangStash, invalidateGangFinancials, invalidateUser } from '@/utils/cache-tags';
import { createClient } from "@/utils/supabase/server";
import { getAuthenticatedUser } from "@/utils/auth";
import { revalidateTag } from 'next/cache';

import { updateGangFinancials } from '@/utils/gang-rating-and-wealth';
import { logEquipmentAction } from './logs/equipment-logs';
import type { GrantedSkill } from './equipment';
import { inArray, or, sql } from 'drizzle-orm';
import { clientErrorMessage, getAppDb, withUserWrite } from '@/utils/db/client';
import { fighterEffectTypes, fighterEquipment, fighterExoticBeasts } from '@/utils/db/schema';
import { grantedSkillNames, insertEffectsFromTypes, readEffectTypes } from '@/utils/fighter-effect-inserts';
import { WEAPON_PROFILE_COLUMNS } from '@/app/lib/shared/gang-data';
import type { TypeSpecificData } from '@/types/fighter-effect';
import { syncSubtypeGrants } from '@/utils/fighter-subtype-grants';
import { fighterCostTarget, FighterCostTarget, vehicleCostTarget } from '@/utils/fighter-status';
import { invalidateBeastOwnerCache } from '@/utils/exotic-beasts';
import { isBeastWargear } from '@/types/equipment';
import { EQUIPMENT_LOCKED_IN_TRADE, equipmentLockedInTrade } from '@/utils/campaign-trade-locks';

export interface MoveFromStashItem {
  stash_id: string;
  selected_effect_ids?: string[];
  equipment_target?: { target_equipment_id: string; effect_type_id: string };
}

interface MoveFromStashParams {
  items: MoveFromStashItem[];
  fighter_id?: string;
  vehicle_id?: string;
}

export interface MoveFromStashItemResult {
  stash_id: string;
  success: boolean;
  equipment_id?: string;
  weapon_profiles?: any[];
  applied_effects?: any[];
  error?: string;
}

export interface MoveFromStashResult {
  success: boolean;
  item_results: MoveFromStashItemResult[];
  updated_gang_rating?: number;
  updated_gang_wealth?: number;
  affected_beast_ids?: string[];
  /** Set when the gear changed the fighter's subtypes */
  fighter_subtypes?: string[];
  granted_skills?: GrantedSkill[];
  error?: string;
}

const STATUS_COLUMNS = { killed: true, retired: true, enslaved: true, captured: true } as const;

export async function moveEquipmentFromStash(params: MoveFromStashParams): Promise<MoveFromStashResult> {
  const supabase = await createClient();

  try {
    if (!params.fighter_id && !params.vehicle_id) {
      throw new Error('Either fighter_id or vehicle_id must be provided');
    }
    if (params.fighter_id && params.vehicle_id) {
      throw new Error('Cannot provide both fighter_id and vehicle_id');
    }
    if (!params.items || params.items.length === 0) {
      throw new Error('At least one item must be provided');
    }

    const user = await getAuthenticatedUser(supabase);
    const stashIds = params.items.map(i => i.stash_id);

    // Every signed-in user may read these tables, so they are read with no claims.
    // The writes run as the user, so the RLS policies decide who may move the items.
    const db = getAppDb();
    const [stashRows, fighter, vehicle, lockedInTrade] = await Promise.all([
      // The items, their names and weapon profiles, and the beasts they come with
      // (with the beasts' own gear, whose value moves with them)
      db.query.fighterEquipment.findMany({
        columns: {
          id: true,
          gang_id: true,
          equipment_id: true,
          custom_equipment_id: true,
          purchase_cost: true,
          is_master_crafted: true,
          granted_by_equipment_id: true,
        },
        where: (row, { and, eq, inArray }) => and(inArray(row.id, stashIds), eq(row.gang_stash, true)),
        with: {
          equipment: {
            columns: { equipment_name: true, equipment_category: true, stash_only: true },
            with: {
              weapon_profiles: {
                columns: { ...WEAPON_PROFILE_COLUMNS, equipment_id: true },
                orderBy: (row, { asc }) => [sql`${row.sort_order} asc nulls last`, asc(row.profile_name)],
              },
            },
          },
          custom_equipment: { columns: { equipment_name: true } },
          granted_fighters: {
            columns: { fighter_pet_id: true },
            with: { pet: { columns: STATUS_COLUMNS, with: { fighter_equipment: { columns: { purchase_cost: true } } } } },
          },
        },
      }),
      params.fighter_id
        ? db.query.fighters.findFirst({
            columns: { gang_id: true, fighter_pet_id: true, ...STATUS_COLUMNS },
            where: (row, { eq }) => eq(row.id, params.fighter_id!),
            with: {
              gang: { columns: { user_id: true } },
              beast_link: { columns: {}, with: { fighters: { columns: STATUS_COLUMNS } } },
            },
          })
        : undefined,
      params.vehicle_id
        ? db.query.vehicles.findFirst({
            columns: { gang_id: true, fighter_id: true },
            where: (row, { eq }) => eq(row.id, params.vehicle_id!),
            with: { gang: { columns: { user_id: true } }, fighter: { columns: STATUS_COLUMNS } },
          })
        : undefined,
      equipmentLockedInTrade(supabase, stashIds),
    ]);

    if (stashRows.length === 0) {
      throw new Error('No valid stash items found');
    }
    const stashById = new Map(stashRows.map(s => [s.id, s]));
    for (const item of params.items) {
      if (!stashById.has(item.stash_id)) {
        throw new Error(`Stash item with ID ${item.stash_id} not found`);
      }
    }
    if (lockedInTrade) {
      throw new Error(EQUIPMENT_LOCKED_IN_TRADE);
    }

    // All items must belong to one gang, the target's
    const gangId = stashRows[0].gang_id!;
    if (stashRows.some(s => s.gang_id !== gangId)) {
      throw new Error('All stash items must belong to the same gang');
    }

    let costTarget: FighterCostTarget;
    if (params.fighter_id) {
      if (!fighter) throw new Error('Fighter not found');
      if (fighter.gang_id !== gangId) throw new Error('Fighter does not belong to the same gang');
      // fighterCostTarget reads a beast's owner as beast_link.owner
      costTarget = fighterCostTarget({ ...fighter, beast_link: fighter.beast_link && { owner: fighter.beast_link.fighters } });
    } else {
      if (!vehicle) throw new Error('Vehicle not found');
      if (vehicle.gang_id !== gangId) throw new Error('Vehicle does not belong to the same gang');
      costTarget = vehicleCostTarget(vehicle.fighter);
    }
    const gangOwnerId = (fighter ?? vehicle)?.gang?.user_id;
    const vehicleFighterId = vehicle?.fighter_id ?? null;
    /** null only when the row says the fighter is not a pet; undefined falls back to a lookup. */
    const fighterPetId = fighter ? fighter.fighter_pet_id ?? null : undefined;

    // Which items can move. An item whose target is in the same batch moves only
    // if that target does, so those come second.
    const batchStashIds = new Set(stashIds);
    const dependsOnBatch = (item: MoveFromStashItem) =>
      !!item.equipment_target && batchStashIds.has(item.equipment_target.target_equipment_id);
    const ordered = [...params.items.filter(i => !dependsOnBatch(i)), ...params.items.filter(dependsOnBatch)];

    const errors = new Map<string, string>();
    const moving: MoveFromStashItem[] = [];
    for (const item of ordered) {
      const stashData = stashById.get(item.stash_id)!;
      if (dependsOnBatch(item) && !moving.some(m => m.stash_id === item.equipment_target!.target_equipment_id)) {
        errors.set(item.stash_id, 'Target weapon from batch failed to move');
      } else if (!stashData.equipment_id && !stashData.custom_equipment_id) {
        errors.set(item.stash_id, 'Item has neither equipment_id nor custom_equipment_id');
      } else if (
        // A stash-only item, or one that keeps its fighter in the stash (the Trazior Pattern Sentry Gun), stays there
        stashData.equipment?.stash_only ||
        (!isBeastWargear(stashData.equipment?.equipment_category) && stashData.granted_fighters.length > 0)
      ) {
        errors.set(item.stash_id, 'This item stays in the gang stash');
      } else {
        moving.push(item);
      }
    }

    // Catalog items bring their effects; custom ones have none
    const isCatalogItem = (item: MoveFromStashItem) => {
      const stashData = stashById.get(item.stash_id)!;
      return !stashData.custom_equipment_id && !!stashData.equipment_id;
    };
    const catalogItems = moving.filter(isCatalogItem);
    const upgradeItems = params.fighter_id ? moving.filter(i => i.equipment_target) : [];
    // A beast's owner becomes the fighter it moves to
    const beastItems = params.fighter_id ? catalogItems.filter(i => stashById.get(i.stash_id)!.granted_fighters.length > 0) : [];

    // The items, their effects and upgrades, and their beasts' new owner are saved together
    const written = moving.length === 0 ? null : await withUserWrite(user.id, async (tx) => {
      const movingIds = moving.map(i => i.stash_id);
      // Granted equipment moved without the item that granted it no longer goes with it
      const unlinkIds = movingIds.filter(id => {
        const grantedBy = stashById.get(id)!.granted_by_equipment_id;
        return grantedBy && !batchStashIds.has(grantedBy);
      });
      const moved = await tx
        .update(fighterEquipment)
        .set({
          fighter_id: params.fighter_id || null,
          vehicle_id: params.vehicle_id || null,
          gang_stash: false,
          ...(unlinkIds.length > 0 && {
            granted_by_equipment_id: sql`case when ${inArray(fighterEquipment.id, unlinkIds)} then null else ${fighterEquipment.granted_by_equipment_id} end`,
          }),
        })
        .where(inArray(fighterEquipment.id, movingIds))
        .returning({ id: fighterEquipment.id });
      if (moved.length !== movingIds.length) throw new Error('Failed to move the equipment');

      // Each catalog item's fixed effects plus the ones picked from its selectable ones,
      // and each upgrade's effect on its target
      const equipmentIds = [...new Set(catalogItems.map(i => stashById.get(i.stash_id)!.equipment_id!))];
      const typeIds = [
        ...catalogItems.flatMap(i => i.selected_effect_ids ?? []),
        ...upgradeItems.map(i => i.equipment_target!.effect_type_id),
      ];
      const effectTypes = equipmentIds.length + typeIds.length === 0 ? [] : await readEffectTypes(tx, or(
        equipmentIds.length > 0 ? inArray(sql`${fighterEffectTypes.type_specific_data}->>'equipment_id'`, equipmentIds) : undefined,
        typeIds.length > 0 ? inArray(fighterEffectTypes.id, typeIds) : undefined,
      ));

      const plan = [
        ...catalogItems.flatMap(item => {
          const equipmentId = stashById.get(item.stash_id)!.equipment_id;
          const selectedIds = item.selected_effect_ids ?? [];
          return effectTypes
            .filter(effectType => {
              const data = effectType.type_specific_data as TypeSpecificData | null;
              const selectable = data?.effect_selection === 'single_select' || data?.effect_selection === 'multiple_select';
              return selectedIds.includes(effectType.id) || (data?.equipment_id === equipmentId && !selectable);
            })
            .map(effectType => ({ stashId: item.stash_id, targetEquipmentId: undefined, effectType }));
        }),
        ...upgradeItems.map(item => {
          const { target_equipment_id, effect_type_id } = item.equipment_target!;
          const effectType = effectTypes.find(type => type.id === effect_type_id);
          if (!effectType) throw new Error('The provided fighter effect type ID does not exist');
          return { stashId: item.stash_id, targetEquipmentId: target_equipment_id, effectType };
        }),
      ];

      const effects = await insertEffectsFromTypes(tx, plan.map(({ stashId, targetEquipmentId, effectType }) => ({
        effectType,
        fighterId: params.fighter_id || null,
        vehicleId: params.vehicle_id || null,
        fighterEquipmentId: stashId,
        targetEquipmentId,
      })));
      const skillNames = params.fighter_id ? await grantedSkillNames(tx, effects) : [];

      if (beastItems.length > 0) {
        await tx
          .update(fighterExoticBeasts)
          .set({ fighter_owner_id: params.fighter_id })
          .where(inArray(fighterExoticBeasts.fighter_equipment_id, beastItems.map(i => i.stash_id)));
      }

      return { steps: plan.map((step, index) => ({ ...step, effect: effects[index] })), skillNames };
    });

    const applied = written?.steps ?? [];
    const grantedSkills: GrantedSkill[] = written?.skillNames ?? [];
    // An upgrade's effect changes its target, not the item, so only the items' own effects grant subtypes and cost
    const itemEffects = applied.filter(step => !step.targetEquipmentId).map(step => step.effect);
    const fighterSubtypes = itemEffects.length > 0
      ? await syncSubtypeGrants(supabase, params.fighter_id, { granted: itemEffects })
      : undefined;

    // A beast's gear counts while the beast is active
    const beastGearCost = (item: MoveFromStashItem) => {
      const stashData = stashById.get(item.stash_id)!;
      if (!params.fighter_id || !isCatalogItem(item) || !isBeastWargear(stashData.equipment?.equipment_category)) return 0;
      return stashData.granted_fighters
        .filter(beast => beast.pet && !beast.pet.killed && !beast.pet.retired && !beast.pet.enslaved && !beast.pet.captured)
        .reduce((sum, beast) => sum + beast.pet!.fighter_equipment.reduce((s, item) => s + (item.purchase_cost || 0), 0), 0);
    };
    const totalEquipmentValue = moving.reduce((sum, item) => sum + (stashById.get(item.stash_id)!.purchase_cost || 0) + beastGearCost(item), 0)
      + itemEffects.reduce((sum, effect) => sum + ((effect.type_specific_data as TypeSpecificData | null)?.credits_increase || 0), 0);
    const affectedBeastIds = beastItems.flatMap(i => stashById.get(i.stash_id)!.granted_fighters.map(beast => beast.fighter_pet_id!));

    // Single financial update: the items leave stash value and join the fighter's cost
    const financialResult = await updateGangFinancials(supabase, {
      gangId,
      ratingDelta: totalEquipmentValue,
      costTarget,
      stashValueDelta: -totalEquipmentValue
    });

    // Single cache invalidation pass
    if (params.fighter_id) {
      invalidateFighter(params.fighter_id, gangId);
      if (catalogItems.some(i => isBeastWargear(stashById.get(i.stash_id)!.equipment?.equipment_category))) {
        revalidateTag(TAGS.fighter(params.fighter_id), { expire: 0 });
      }
      await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighterPetId);
    }
    if (vehicleFighterId) {
      invalidateFighter(vehicleFighterId, gangId);
      invalidateGangFinancials(gangId);
    }
    invalidateGangStash(gangId);
    invalidateGang(gangId);
    if (gangOwnerId) {
      invalidateUser(gangOwnerId);
    }
    affectedBeastIds.forEach(beastId => invalidateFighter(beastId, gangId));

    // Log the batch as a single entry
    if (moving.length > 0) {
      try {
        await logEquipmentAction({
          gang_id: gangId,
          fighter_id: params.fighter_id,
          vehicle_id: params.vehicle_id,
          equipment_name: moving.map(i => {
            const stashData = stashById.get(i.stash_id)!;
            return stashData.equipment?.equipment_name || stashData.custom_equipment?.equipment_name || 'Unknown Equipment';
          }).join(', '),
          purchase_cost: moving.reduce((sum, i) => sum + (stashById.get(i.stash_id)!.purchase_cost || 0), 0),
          action_type: 'moved_from_stash',
          user_id: user.id,
          oldCredits: financialResult.oldValues?.credits,
          oldRating: financialResult.oldValues?.rating,
          oldWealth: financialResult.oldValues?.wealth,
          newCredits: financialResult.newValues?.credits,
          newRating: financialResult.newValues?.rating,
          newWealth: financialResult.newValues?.wealth
        });
      } catch (logError) {
        console.error('Failed to log equipment moved from stash:', logError);
      }
    }

    const itemResults: MoveFromStashItemResult[] = ordered.map(item => {
      const error = errors.get(item.stash_id);
      if (error) return { stash_id: item.stash_id, success: false, error };
      const stashData = stashById.get(item.stash_id)!;
      const appliedEffects = applied
        .filter(step => step.stashId === item.stash_id)
        .map(step => step.targetEquipmentId ? { ...step.effect, target_equipment_id: step.targetEquipmentId } : step.effect);
      return {
        stash_id: item.stash_id,
        success: true,
        equipment_id: item.stash_id,
        weapon_profiles: (isCatalogItem(item) ? stashData.equipment?.weapon_profiles ?? [] : [])
          .map(profile => ({ ...profile, is_master_crafted: stashData.is_master_crafted || false })),
        applied_effects: appliedEffects.length > 0 ? appliedEffects : undefined
      };
    });

    return {
      success: moving.length > 0,
      item_results: itemResults,
      updated_gang_rating: financialResult.newValues?.rating,
      updated_gang_wealth: financialResult.newValues?.wealth,
      ...(affectedBeastIds.length > 0 && { affected_beast_ids: affectedBeastIds }),
      ...(fighterSubtypes && { fighter_subtypes: fighterSubtypes }),
      ...(grantedSkills.length > 0 && { granted_skills: grantedSkills })
    };

  } catch (error) {
    console.error('Error in moveEquipmentFromStash server action:', error);
    return {
      success: false,
      item_results: [],
      error: clientErrorMessage(error, 'Failed to move the equipment')
    };
  }
}
