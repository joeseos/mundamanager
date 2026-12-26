'use server'

import { invalidateGang, invalidateGangRoster, invalidateFighter, invalidateGangCampaignMembership, invalidateGangStash, invalidateGangFinancials } from '@/utils/cache-tags';
import { createClient } from "@/utils/supabase/server";
import { and, eq, inArray, sql } from 'drizzle-orm';
import { clientErrorMessage, getAppDb, withUserWrite } from '@/utils/db/client';
import { customTradingPostEquipment, fighterEffects, fighterEffectTypes, fighterEquipment } from '@/utils/db/schema';
import { equipmentHasEffect, insertEffectsFromTypes, readEffectTypes, type InsertedEffect } from '@/utils/fighter-effect-inserts';
import type { TypeSpecificData } from '@/types/fighter-effect';
import { getGangFightersByIds, WEAPON_PROFILE_COLUMNS } from '@/app/lib/shared/gang-data';

import { updateGangFinancials } from '@/utils/gang-rating-and-wealth';
import { logEquipmentAction } from './logs/equipment-logs';
import { getFighterTotalCost } from '@/app/lib/shared/fighter-data';
import { getAuthenticatedUser } from '@/utils/auth';
import { BEAST_OWNER_STATUS, fighterRowCostTarget, STATUS_COLUMNS, vehicleCostTarget } from '@/utils/fighter-status';
import { EquipmentGrants, ResourceCost, CostResourcePayload, isBeastWargear } from '@/types/equipment';
import { createExoticBeastsForEquipment, invalidateBeastOwnerCache, stashItemFighters, type CreatedFamiliar } from '@/utils/exotic-beasts';
import { syncSubtypeGrants } from '@/utils/fighter-subtype-grants';
import { grantedSkillsFromEffect } from '@/utils/effect-modifiers';
import { clearHardpointReference } from './vehicle-hardpoints';
import { deductGangResource, returnGangResource, parseTradePointsCost, REPUTATION_RESOURCE_NAME } from '@/utils/campaigns/resources';
import { gangEditionSlug, hasMasterCraftedWeapons, hasTradePoints } from '@/types/edition';
import { chosenGrantOptions, grantedEquipment, insertGrantedEquipment } from '@/utils/equipment-grants';
import { EQUIPMENT_LOCKED_IN_TRADE, equipmentLockedInTrade } from '@/utils/campaign-trade-locks';

interface BuyEquipmentParams {
  equipment_id?: string;
  custom_equipment_id?: string;
  gang_id: string;
  fighter_id?: string;
  vehicle_id?: string;
  manual_cost?: number;
  master_crafted?: boolean;
  use_base_cost_for_rating?: boolean;
  buy_for_gang_stash?: boolean;
  selected_effect_ids?: string[];
  equipment_target?: { target_equipment_id: string; effect_type_id: string };
  target_equipment_id?: string;
  listed_cost?: number;
  selected_grant_equipment_ids?: string[];
  resourceCost?: ResourceCost;
  campaign_gang_id?: string;
  /** Manual Trade Points override (numeric string or "E"). */
  manual_trade_points?: string;
}

interface DeleteEquipmentParams {
  fighter_equipment_id: string;
  gang_id: string;
  fighter_id: string;
  vehicle_id?: string;
}

interface EquipmentActionResult {
  success: boolean;
  data?: any;
  error?: string;
}

// Stash-specific delete params/result
interface StashDeleteParams {
  stash_id: string;
}

interface StashActionResult {
  success: boolean;
  data?: any;
  error?: string;
}

type GrantingEffect = {
  id: string;
  type_specific_data?: any;
};

export type GrantedSkill = { skill_id: string; skill_name: string };

/**
 * Effect-granted skills, as insertEffectFromType does it. Removal is the
 * fighter_skills.fighter_effect_id cascade.
 *
 * Like that function this never reuses an existing row: reusing means selling
 * the equipment cascades away a skill the fighter bought with XP.
 *
 * Returns the skills it granted, for callers that update the UI from the response.
 */
export async function grantSkillsForEffects(
  supabase: any,
  fighterId: string | null | undefined,
  effects: GrantingEffect[] | null | undefined,
  userId: string
): Promise<GrantedSkill[]> {
  // N23 vehicle-only effects grant nothing; on N26 a vehicle is a fighter
  if (!fighterId) return [];

  // Zero cost: the equipment's price and the effect's credits_increase already
  // drive rating.
  const rows = (effects ?? []).flatMap(effect =>
    grantedSkillsFromEffect(effect).map(skillId => ({
      fighter_id: fighterId,
      skill_id: skillId,
      user_id: userId,
      credits_increase: 0,
      xp_cost: 0,
      is_advance: false,
      fighter_effect_id: effect.id
    }))
  );
  if (rows.length === 0) return [];

  const { data: skills, error } = await supabase
    .from('fighter_skills')
    .insert(rows)
    .select('skill_id, skills!skill_id ( name )');

  if (error) {
    console.error('Failed to insert granted skills:', error);
    return [];
  }

  return (skills ?? []).map((skill: any) => ({ skill_id: skill.skill_id, skill_name: skill.skills?.name ?? '' }));
}

export async function buyEquipmentForFighter(params: BuyEquipmentParams): Promise<EquipmentActionResult> {
  try {
    const supabase = await createClient();
    
    // Get the current user
    const user = await getAuthenticatedUser(supabase);
    

    // Validate parameters
    if (!params.gang_id) {
      throw new Error('gang_id is required');
    }

    if (!params.buy_for_gang_stash && (!params.fighter_id && !params.vehicle_id)) {
      throw new Error('fighter_id or vehicle_id is required for non-stash purchases');
    }

    // Resource-based purchase. Reputation lives on the gangs row; every other
    // resource lives in campaign_gang_resources and is deducted separately.
    const resourceCost = params.resourceCost && params.resourceCost.amount > 0 ? params.resourceCost : undefined;
    const isResourcePurchase = !!resourceCost;
    const isReputationPurchase = resourceCost?.resourceName === REPUTATION_RESOURCE_NAME;
    const isCampaignResourcePurchase = isResourcePurchase && !isReputationPurchase;
    if (isCampaignResourcePurchase && !params.campaign_gang_id) {
      throw new Error('campaign_gang_id is required for resource-based purchases');
    }

    // Effects the item comes with (chosen in the modal), and an upgrade it puts on
    // another of the fighter's items when the client already picked the target
    const forFighterOrVehicle = !params.buy_for_gang_stash;
    const customEquipmentId = params.custom_equipment_id;
    const selectedEffectIds = forFighterOrVehicle && !customEquipmentId ? [...new Set(params.selected_effect_ids)] : [];
    const upgradeTargetId = params.equipment_target?.target_equipment_id || params.target_equipment_id;
    // A fighter's only: an upgrade effect has no vehicle
    const upgradeTypeId = forFighterOrVehicle && params.fighter_id && params.equipment_id && upgradeTargetId
      ? params.equipment_target?.effect_type_id
      : undefined;
    const effectTypeIds = upgradeTypeId ? [...selectedEffectIds, upgradeTypeId] : selectedEffectIds;
    const tradingPostItem = params.equipment_id
      ? eq(customTradingPostEquipment.equipment_id, params.equipment_id)
      : customEquipmentId && eq(customTradingPostEquipment.custom_equipment_id, customEquipmentId);

    // Every signed-in user may read these tables, so they are read over the direct
    // connection with no claims; the writes below run as the user, so the tables'
    // RLS policies decide who may make them.
    const db = getAppDb();
    const [gang, vehicle, fighterRow, equipmentDetails, effectTypes, campaignGang, tradingPostCosts] = await Promise.all([
      db.query.gangs.findFirst({
        columns: { credits: true, user_id: true, rating: true, wealth: true, trade_points: true },
        where: (row, { eq }) => eq(row.id, params.gang_id),
        with: {
          gang_types: { columns: {}, with: { editions: { columns: { slug: true } } } },
          custom_gang_type: { columns: {}, with: { editions: { columns: { slug: true } } } },
        },
      }),

      // Vehicle assignment check (only if needed)
      params.vehicle_id && forFighterOrVehicle
        ? db.query.vehicles.findFirst({
            columns: { fighter_id: true },
            where: (row, { eq }) => eq(row.id, params.vehicle_id!),
            with: { fighter: { columns: STATUS_COLUMNS } },
          })
        : undefined,

      // Fighter row: fighter_name feeds beast creation, fighter_pet_id lets the
      // owner-cache invalidation below skip its lookup for the 97% of fighters
      // that are not pets, and its status (or an exotic beast's owner's) decides
      // whether the purchase counts toward rating.
      params.fighter_id && forFighterOrVehicle
        ? db.query.fighters.findFirst({
            columns: { fighter_name: true, fighter_pet_id: true, ...STATUS_COLUMNS },
            where: (row, { eq }) => eq(row.id, params.fighter_id!),
            with: BEAST_OWNER_STATUS,
          })
        : undefined,

      params.equipment_id
        ? db.query.equipment.findFirst({
            columns: { equipment_name: true, equipment_type: true, equipment_category: true, cost: true, trade_points: true, is_editable: true, grants_equipment: true, stash_only: true },
            where: (row, { eq }) => eq(row.id, params.equipment_id!),
            with: {
              exotic_beasts: { columns: { id: true } },
              weapon_profiles: {
                columns: WEAPON_PROFILE_COLUMNS,
                orderBy: (row, { asc }) => [sql`${row.sort_order} asc nulls last`, asc(row.profile_name)],
              },
            },
          })
        : customEquipmentId
          ? Promise.all([
              db.query.customEquipment.findFirst({
                columns: { equipment_name: true, equipment_type: true, equipment_category: true, cost: true, trade_points: true, is_editable: true },
                where: (row, { eq }) => eq(row.id, customEquipmentId),
              }),
              db.query.customWeaponProfiles.findMany({
                columns: WEAPON_PROFILE_COLUMNS,
                where: (row, { eq, or }) => or(eq(row.custom_equipment_id, customEquipmentId), eq(row.weapon_group_id, customEquipmentId)),
                orderBy: (row, { asc }) => [sql`${row.sort_order} asc nulls last`, asc(row.profile_name)],
              }),
            ]).then(([custom, profiles]) => custom && { ...custom, grants_equipment: null, stash_only: false, exotic_beasts: [], weapon_profiles: profiles })
          : undefined,

      effectTypeIds.length > 0 ? readEffectTypes(db, inArray(fighterEffectTypes.id, effectTypeIds)) : [],

      isCampaignResourcePurchase
        ? db.query.campaignGangs.findFirst({
            columns: { id: true },
            where: (row, { and, eq }) => and(eq(row.id, params.campaign_gang_id!), eq(row.gang_id, params.gang_id)),
          })
        : undefined,

      // The resource amount the trading posts that sell this item for it ask
      resourceCost && tradingPostItem
        ? db
            .select({ amount: customTradingPostEquipment.cost_resource_amount })
            .from(customTradingPostEquipment)
            .where(and(
              tradingPostItem,
              isReputationPurchase ? eq(customTradingPostEquipment.cost_reputation, true)
                : resourceCost.typeResourceId ? eq(customTradingPostEquipment.cost_type_resource_id, resourceCost.typeResourceId)
                : resourceCost.campaignResourceId ? eq(customTradingPostEquipment.cost_campaign_resource_id, resourceCost.campaignResourceId)
                : undefined,
            ))
        : [],
    ]);

    // Every gang has an owner; the column is only nullable in the schema
    if (!gang?.user_id) {
      throw new Error('Gang not found');
    }
    if (params.vehicle_id && forFighterOrVehicle && !vehicle) {
      throw new Error('Failed to load the fighter or vehicle');
    }
    if (!equipmentDetails) {
      if (params.equipment_id) throw new Error('Equipment not found');
      if (customEquipmentId) throw new Error('Custom equipment not found');
      throw new Error('Either equipment_id or custom_equipment_id is required');
    }
    if (equipmentDetails.stash_only && forFighterOrVehicle) {
      throw new Error('This item can only be bought into the gang stash');
    }

    const vehicleAssignedFighterId = vehicle?.fighter_id || null;
    // Only gear on an active fighter counts toward rating: a beast's gear rolls
    // into its owner and a vehicle's into its assigned fighter, and a vehicle
    // without crew counts toward wealth only. An inactive fighter's whole cost
    // is added back when they return.
    const costTarget = params.fighter_id ? fighterRowCostTarget(fighterRow) : vehicleCostTarget(vehicle?.fighter);
    /**
     * null only when the row was actually read and says this fighter is not a
     * pet. A missing read stays undefined so the helper falls back to its own
     * lookup rather than silently skipping the invalidation.
     */
    const fighterPetId = fighterRow ? fighterRow.fighter_pet_id ?? null : undefined;

    // Both columns are nullable in the schema only: every row has a name and a cost
    const equipmentName = equipmentDetails.equipment_name ?? 'Unknown';
    const baseCost = equipmentDetails.cost ?? 0;
    const weaponProfiles = equipmentDetails.equipment_type === 'weapon' ? equipmentDetails.weapon_profiles : [];

    // Calculate final costs
    // We trust the client's listed_cost (the adjusted price from UI) because:
    // 1. The client has already called get_equipment_with_discounts with correct gang_id
    // 2. Users can already manipulate manual_cost if desired
    // 3. Redundant server-side RPC call was removed for performance (previously missed gang_id parameter)
    const finalPurchaseCost = params.manual_cost ?? params.listed_cost ?? baseCost;
    let ratingCost = params.use_base_cost_for_rating
      ? (params.listed_cost ?? baseCost)
      : finalPurchaseCost;

    const editionSlug = gangEditionSlug(gang);

    // Gated server-side: params come from the browser, so the hidden checkbox
    // must not be the only thing stopping this.
    const masterCrafted =
      equipmentDetails.equipment_type === 'weapon'
      && !!params.master_crafted
      && hasMasterCraftedWeapons(editionSlug);
    if (masterCrafted) {
      ratingCost = Math.ceil((ratingCost * 1.25) / 5) * 5;
    }

    if (isCampaignResourcePurchase && !campaignGang) {
      throw new Error('Invalid campaign_gang_id for this gang');
    }
    if (!isResourcePurchase) {
      if (finalPurchaseCost > 0 && (gang.credits ?? 0) < finalPurchaseCost) {
        throw new Error(`Gang has insufficient credits. Required: ${finalPurchaseCost}, Available: ${gang.credits ?? 0}`);
      }
    } else {
      const configuredAmounts = tradingPostCosts.flatMap(({ amount }) => amount ?? []);
      if (configuredAmounts.length > 0 && !configuredAmounts.includes(resourceCost!.amount)) {
        throw new Error('Resource amount does not match configured cost');
      }
    }

    // Trade Points (N26). The cost comes from the client alongside manual_cost — the
    // modal already resolved the discounted catalog value via get_equipment_detailed_data.
    const tradePointsCost = hasTradePoints(editionSlug)
      ? parseTradePointsCost(params.manual_trade_points ?? equipmentDetails.trade_points)
      : 0;

    // Validate before any write so the ordinary "can't afford it" case never has to unwind.
    const currentTradePoints = Number(gang.trade_points ?? 0);
    if (tradePointsCost > currentTradePoints) {
      throw new Error(`Gang has insufficient Trade Points. Required: ${tradePointsCost}, Available: ${currentTradePoints}`);
    }

    const costResourcePayload: { cost_resource?: CostResourcePayload } = resourceCost
      ? { cost_resource: {
          name: resourceCost.resourceName,
          amount: resourceCost.amount,
          ...(params.campaign_gang_id && { campaign_gang_id: params.campaign_gang_id }),
          ...(resourceCost.typeResourceId && { campaign_type_resource_id: resourceCost.typeResourceId }),
          ...(resourceCost.campaignResourceId && { campaign_resource_id: resourceCost.campaignResourceId }),
        }}
      : {};

    const effectTypeById = new Map(effectTypes.map((effectType) => [effectType.id, effectType]));
    const itemEffectTypes = selectedEffectIds.flatMap((id) => effectTypeById.get(id) ?? []);
    const upgradeType = upgradeTypeId && effectTypeById.get(upgradeTypeId);
    if (upgradeTypeId && !upgradeType) {
      throw new Error('The provided fighter effect type ID does not exist');
    }

    // The item with its effects and upgrade, in one transaction so none is left half applied
    let newEquipmentId: string;
    let appliedEffects: (InsertedEffect & { category_name: string | null })[];
    try {
      ({ newEquipmentId, appliedEffects } = await withUserWrite(user.id, async (tx) => {
        const [inserted] = await tx.insert(fighterEquipment).values({
          gang_id: params.gang_id,
          fighter_id: params.buy_for_gang_stash ? null : params.fighter_id,
          vehicle_id: params.buy_for_gang_stash ? null : params.vehicle_id,
          equipment_id: params.equipment_id,
          custom_equipment_id: params.custom_equipment_id,
          original_cost: baseCost,
          purchase_cost: ratingCost,
          ...(params.buy_for_gang_stash && { gang_stash: true }),
          user_id: gang.user_id,
          is_master_crafted: masterCrafted,
          is_editable: equipmentDetails.is_editable || false,
          ...costResourcePayload
        }).returning({ id: fighterEquipment.id });

        const effects = await insertEffectsFromTypes(tx, [
          ...itemEffectTypes.map((effectType) => ({
            effectType,
            fighterId: params.fighter_id || null,
            vehicleId: params.vehicle_id || null,
            fighterEquipmentId: inserted.id,
          })),
          ...(upgradeType ? [{
            effectType: upgradeType,
            fighterId: params.fighter_id!,
            vehicleId: null,
            fighterEquipmentId: inserted.id,
            targetEquipmentId: upgradeTargetId,
          }] : []),
        ]);
        return {
          newEquipmentId: inserted.id,
          // The upgrade's cost was never counted here, so only the item's own effects
          appliedEffects: itemEffectTypes.map((effectType, index) => ({
            ...effects[index],
            category_name: effectType.fighter_effect_category?.category_name ?? null,
          })),
        };
      }));
    } catch (insertError) {
      console.error('Failed to insert fighter_equipment:', insertError);
      throw new Error(params.buy_for_gang_stash ? 'Failed to add to gang stash' : 'Failed to add equipment');
    }
    // Deleting the item cascades to its granted equipment, effects, loadout entries and
    // fighter_exotic_beasts, and each beast's own fighters row cascades from there via fighter_pet_id
    const deletePurchase = () => withUserWrite(user.id, (tx) => tx.delete(fighterEquipment).where(eq(fighterEquipment.id, newEquipmentId)));

    // Deduct the campaign resource after a successful insert so a failed insert never costs
    // the gang anything. Reputation is not handled here — it lives on the gangs row, so it
    // rides the single updateGangFinancials write below alongside credits and Trade Points.
    if (isCampaignResourcePurchase) {
      try {
        await deductGangResource(supabase, params.campaign_gang_id!, resourceCost!.amount, resourceCost!.typeResourceId, resourceCost!.campaignResourceId);
      } catch (err) {
        await deletePurchase();
        throw err;
      }
    }

    // The item, its grants and its effects add to the fighter's or vehicle's cost; costTarget
    // decides where that counts (rating, or wealth only for a vehicle without crew)
    let ratingDelta = params.buy_for_gang_stash ? 0 : ratingCost;
    let grantsRatingDelta = 0;

    // Track granted equipment for logging after gang update
    const grantedEquipmentForLogging: Array<{ equipment_name: string; purchase_cost: number }> = [];

    // Handle equipment grants (equipment that automatically includes other items)
    if (params.equipment_id && !params.buy_for_gang_stash) {
      const grantsConfig = equipmentDetails.grants_equipment as EquipmentGrants | null;

      if (grantsConfig && grantsConfig.options && grantsConfig.options.length > 0) {
        const granted = await insertGrantedEquipment(
          supabase,
          chosenGrantOptions(grantsConfig, params.selected_grant_equipment_ids),
          {
            granted_by_equipment_id: newEquipmentId,
            gang_id: params.gang_id,
            fighter_id: params.fighter_id,
            vehicle_id: params.vehicle_id,
            user_id: gang.user_id
          }
        );

        for (const item of granted) {
          grantsRatingDelta += item.purchase_cost;

          // Track for logging after gang update
          grantedEquipmentForLogging.push({
            equipment_name: item.equipment?.equipment_name ?? 'Unknown',
            purchase_cost: item.purchase_cost
          });
        }
      }
    }

    ratingDelta += appliedEffects.reduce(
      (sum, effect) => sum + ((effect.type_specific_data as TypeSpecificData | null)?.credits_increase || 0),
      0
    );

    await syncSubtypeGrants(supabase, params.fighter_id, { granted: appliedEffects });

    // Name for beast creation — from the fighter row read in the opening batch.
    const fighterName: string | null = fighterRow?.fighter_name ?? null;

    // Handle familiar creation. A beast needs an owner, so beast wargear creates its fighter
    // when bought for a fighter; any other item (the Trazior Pattern Sentry Gun) in the stash.
    let createdFamiliars: CreatedFamiliar[] = [];
    let createdFamiliarsRatingDelta = 0;
    const createsFamiliars = isBeastWargear(equipmentDetails.equipment_category)
      ? !!params.fighter_id && !params.buy_for_gang_stash
      : !!params.buy_for_gang_stash && equipmentDetails.exotic_beasts.length > 0;

    if (createsFamiliars) {
      try {
        const familiarResult = await createExoticBeastsForEquipment({
          equipmentId: params.equipment_id,
          customEquipmentId: params.custom_equipment_id,
          ownerFighterId: params.buy_for_gang_stash ? null : params.fighter_id!,
          ownerFighterName: fighterName,
          gangId: params.gang_id,
          userId: gang.user_id,
          fighterEquipmentId: newEquipmentId
        });

        if (familiarResult.success && familiarResult.createdFamiliars.length > 0) {
          createdFamiliars = familiarResult.createdFamiliars;

          // Calculate rating delta from familiar costs
          createdFamiliarsRatingDelta = createdFamiliars.reduce(
            (sum, familiar) => sum + (familiar.credits || 0),
            0
          );
        }
      } catch (beastCreationError) {
        // Clean up the equipment that was just inserted since the beast it grants failed to create
        await deletePurchase();
        throw beastCreationError;
      }
    }

    // Calculate deltas for gang updates
    const totalRatingDelta = ratingDelta + createdFamiliarsRatingDelta + grantsRatingDelta;
    const stashValueDelta = params.buy_for_gang_stash ? ratingCost : 0;

    // Update gang credits, rating, wealth and Trade Points using centralized helper.
    // Credits, Trade Points and reputation all live on the gangs row and move in this one
    // UPDATE, so a purchase paid in more than one of them can never end up with one spent
    // and another not.
    const financialResult = await updateGangFinancials(supabase, {
      gangId: params.gang_id,
      ratingDelta: totalRatingDelta,
      costTarget,
      creditsDelta: isResourcePurchase ? 0 : -finalPurchaseCost - grantsRatingDelta,
      tradePointsDelta: -tradePointsCost,
      reputationDelta: isReputationPurchase ? -resourceCost!.amount : 0,
      stashValueDelta
    });

    if (!financialResult.success) {
      // Nothing has been paid for, so unwind the purchase rather than leaving the gang
      // holding free equipment
      try {
        await deletePurchase();
        if (isCampaignResourcePurchase) {
          await returnGangResource(supabase, params.campaign_gang_id!, resourceCost!.amount, resourceCost!.typeResourceId, resourceCost!.campaignResourceId);
        }
      } catch (unwindErr) {
        console.error('Failed to unwind purchase after gang financials update failed:', unwindErr);
      }
      throw new Error(financialResult.error || 'Failed to update gang financials');
    }

    // Log equipment actions AFTER gang rating is updated (so logs show correct rating)
    const logContext = {
      gang_id: params.gang_id,
      fighter_id: params.fighter_id,
      vehicle_id: params.vehicle_id,
      user_id: user.id,
      oldCredits: financialResult.oldValues?.credits,
      oldRating: financialResult.oldValues?.rating,
      oldWealth: financialResult.oldValues?.wealth,
      newCredits: financialResult.newValues?.credits,
      newRating: financialResult.newValues?.rating,
      newWealth: financialResult.newValues?.wealth
    };
    try {
      await logEquipmentAction({
        ...logContext,
        equipment_name: equipmentName,
        purchase_cost: finalPurchaseCost,
        action_type: 'purchased',
        ...(resourceCost && {
          resource_cost_name: resourceCost.resourceName,
          resource_cost_amount: resourceCost.amount
        })
      });
    } catch (logError) {
      console.error('Failed to log equipment action:', logError);
    }

    // Log granted equipment
    for (const grantedItem of grantedEquipmentForLogging) {
      try {
        await logEquipmentAction({
          ...logContext,
          equipment_name: grantedItem.equipment_name,
          purchase_cost: grantedItem.purchase_cost,
          action_type: 'granted'
        });
      } catch (logError) {
        console.error('Failed to log granted equipment:', logError);
      }
    }

    if (isResourcePurchase) {
      invalidateGangCampaignMembership(params.gang_id);
    }

    // Optimized cache invalidation - use granular approach
    if (params.fighter_id) {
      // Always invalidate fighter equipment/credits/rating for a purchase on a fighter
      invalidateFighter(params.fighter_id, params.gang_id);
      createdFamiliars.forEach(familiar => invalidateFighter(familiar.id, params.gang_id));
      // If this fighter is a beast, invalidate the owner's cache
      await invalidateBeastOwnerCache(params.fighter_id, params.gang_id, supabase, fighterPetId);
    } else if (params.vehicle_id) {
      invalidateGangRoster(params.gang_id);
      if (vehicleAssignedFighterId) {
        invalidateFighter(vehicleAssignedFighterId, params.gang_id); invalidateGangFinancials(params.gang_id);
      }
    } else {
      // Gang stash purchases
      invalidateGangStash(params.gang_id);
      invalidateGang(params.gang_id);
    }

    // Build response data to match RPC format
    let responseData: any = {};

    // Build equipment record based on type
    const equipmentRecord = {
      id: newEquipmentId,
      user_id: user.id,
      fighter_id: params.fighter_id,
      vehicle_id: params.vehicle_id,
      equipment_id: params.equipment_id,
      custom_equipment_id: params.custom_equipment_id,
      original_cost: baseCost,
      purchase_cost: ratingCost,
      is_master_crafted: masterCrafted
    };

    // stashValueDelta is 0 outside the stash, so one wealth formula fits every response.
    const gangRecord = {
      id: params.gang_id,
      credits: financialResult.newValues?.credits ?? ((gang.credits ?? 0) - finalPurchaseCost),
      rating: financialResult.newValues?.rating ?? Math.max(0, (gang.rating || 0) + totalRatingDelta),
      wealth: financialResult.newValues?.wealth ?? Math.max(0, (gang.wealth || 0) + totalRatingDelta - finalPurchaseCost + stashValueDelta)
    };
    const gangRecordWithTradePoints = {
      ...gangRecord,
      trade_points: financialResult.newValues?.trade_points ?? gang.trade_points
    };

    if (params.buy_for_gang_stash) {
      // Gang stash response format (now using fighter_equipment table)
      responseData = {
        updategangsCollection: {
          records: [gangRecordWithTradePoints]
        },
        insertIntofighter_equipmentCollection: {
          records: [{
            id: newEquipmentId,
            gang_id: params.gang_id,
            fighter_id: null,
            vehicle_id: null,
            equipment_id: params.equipment_id,
            custom_equipment_id: params.custom_equipment_id,
            original_cost: baseCost,
            purchase_cost: ratingCost,
            gang_stash: true,
            is_master_crafted: masterCrafted,
            wargear_details: {
              name: equipmentName,
              cost: baseCost
            }
          }]
        },
        rating_cost: ratingCost,
        purchase_cost: finalPurchaseCost
      };
    } else {
      // Fighter/vehicle equipment response format
      const newEquipment: any = {
        ...equipmentRecord,
        wargear_details: {
          name: equipmentName,
          cost: baseCost
        }
      };

      // A regular weapon shows its first profile, a custom weapon all of them
      if (weaponProfiles.length > 0) {
        if (params.custom_equipment_id) {
          newEquipment.custom_weapon_profiles = weaponProfiles;
        } else {
          newEquipment.default_profile = weaponProfiles[0];
        }
      }

      // Build collections data
      if (params.fighter_id) {
        responseData = {
          updatefightersCollection: {
            records: [{
              id: params.fighter_id,
              credits: 0 // Fighter credits are handled separately
            }]
          },
          updategangsCollection: {
            records: [gangRecordWithTradePoints]
          },
          insertIntofighter_equipmentCollection: {
            records: [newEquipment]
          },
          rating_cost: ratingCost,
          purchase_cost: finalPurchaseCost
        };
      } else if (params.vehicle_id) {
        responseData = {
          updatevehiclesCollection: {
            records: [{
              id: params.vehicle_id
            }]
          },
          updategangsCollection: {
            records: [gangRecord]
          },
          insertIntofighter_equipmentCollection: {
            records: [newEquipment]
          },
          rating_cost: ratingCost,
          purchase_cost: finalPurchaseCost
        };
      }

      // Add effect information if any were applied
      if (appliedEffects.length > 0) {
        responseData.success = true;
        responseData.equipment_effect = appliedEffects[0]; // Include first effect in response
        if (params.fighter_id) {
          responseData.fighter = {
            id: params.fighter_id,
            xp: 0 // Would need to fetch actual XP if needed
          };
        }
      }
    }

    // The created fighters as the gang page shows them; their owner is read too, for
    // its name and status
    if (createdFamiliars.length > 0) {
      const familiarIds = createdFamiliars.map(familiar => familiar.id);
      const fighterIds = params.fighter_id ? [params.fighter_id, ...familiarIds] : familiarIds;
      const fighters = await getGangFightersByIds(params.gang_id, fighterIds, editionSlug);
      responseData.created_familiars = fighters.filter(fighter => familiarIds.includes(fighter.id));
    }

    return {
      success: true,
      data: responseData
    };
  } catch (error) {
    console.error('Error in buyEquipmentForFighter server action:', error);
    return {
      success: false,
      error: clientErrorMessage(error, 'An unknown error occurred')
    };
  }
}

export async function deleteEquipmentFromFighter(params: DeleteEquipmentParams): Promise<EquipmentActionResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    // Read with no claims (every signed-in user may), before the delete cascades the effects away
    const item = await getAppDb().query.fighterEquipment.findFirst({
      columns: { id: true, fighter_id: true, vehicle_id: true, purchase_cost: true },
      where: (row, { eq }) => eq(row.id, params.fighter_equipment_id),
      with: {
        equipment: { columns: { equipment_name: true, cost: true } },
        custom_equipment: { columns: { equipment_name: true, cost: true } },
        fighter_effects: {
          columns: { id: true, effect_name: true, type_specific_data: true },
          with: { fighter_effect_modifiers: { columns: { stat_name: true, numeric_value: true } } },
        },
        fighter: { columns: { fighter_pet_id: true, ...STATUS_COLUMNS }, with: BEAST_OWNER_STATUS },
        vehicle: { columns: {}, with: { fighter: { columns: STATUS_COLUMNS } } },
      },
    });
    if (!item) {
      throw new Error(`Equipment with ID ${params.fighter_equipment_id} not found`);
    }

    // Any hardpoint that holds this weapon is cleared: hardpoints survive weapon removal
    const [granted] = await Promise.all([
      grantedEquipment(supabase, item),
      item.vehicle_id && clearHardpointReference(supabase, item.id, item.vehicle_id),
    ]);

    // The item, the equipment it granted (e.g. an Outrider Quad's weapon, which the delete
    // cascades to) and its effects come off the fighter's cost; an inactive fighter's cost
    // is already out of rating (see fighterCostTarget). A vehicle's follows its crew, or
    // counts toward wealth only without one.
    const effects = item.fighter_effects as (typeof item.fighter_effects[number] & { type_specific_data: TypeSpecificData | null })[];
    const effectsCredits = effects.reduce((sum, effect) => sum + (effect.type_specific_data?.credits_increase || 0), 0);
    const ratingDelta = -(item.purchase_cost || 0) - granted.cost - effectsCredits;
    const costTarget = item.fighter_id ? fighterRowCostTarget(item.fighter)
      : item.vehicle_id ? vehicleCostTarget(item.vehicle?.fighter)
      : 'none';
    // Only a hint when the row belongs to the fighter the invalidation below
    // targets; otherwise undefined forces a lookup
    const fighterPetId = item.fighter && item.fighter_id === params.fighter_id ? item.fighter.fighter_pet_id ?? null : undefined;

    // Cascades to the effects and the equipment it granted
    await withUserWrite(user.id, (tx) => tx.delete(fighterEquipment).where(eq(fighterEquipment.id, item.id)));

    // After the cascade, so the survivor check sees only what remains
    await syncSubtypeGrants(supabase, item.fighter_id, { revoked: effects });

    const equipmentName = item.equipment?.equipment_name || item.custom_equipment?.equipment_name || 'Unknown Equipment';
    try {
      await logEquipmentAction({
        gang_id: params.gang_id,
        fighter_id: item.fighter_id ?? undefined,
        vehicle_id: item.vehicle_id ?? undefined,
        equipment_name: equipmentName,
        purchase_cost: item.purchase_cost || 0,
        action_type: 'sold'
      });
    } catch (logError) {
      console.error('Failed to log equipment deletion:', logError);
    }

    if (ratingDelta !== 0 && costTarget !== 'none') {
      await updateGangFinancials(supabase, { gangId: params.gang_id, ratingDelta, costTarget });
    }

    // Fresh total cost, so the page updates without waiting for revalidation
    let freshFighterTotalCost = null;
    try {
      freshFighterTotalCost = await getFighterTotalCost(params.fighter_id);
    } catch (fighterRefreshError) {
      console.warn('Could not refresh fighter total cost:', fighterRefreshError);
    }

    // Revoked skills surface through this too
    invalidateFighter(params.fighter_id, params.gang_id);
    // If this fighter is a beast, invalidate the owner's cache
    await invalidateBeastOwnerCache(params.fighter_id, params.gang_id, supabase, fighterPetId);

    return {
      success: true,
      data: {
        deletedEquipment: {
          id: item.id,
          equipment_name: equipmentName,
          cost: item.equipment?.cost || item.custom_equipment?.cost || item.purchase_cost || 0,
          fighter_id: item.fighter_id,
          vehicle_id: item.vehicle_id
        },
        deletedEffects: effects,
        updatedFighterTotalCost: freshFighterTotalCost
      }
    };
  } catch (error) {
    console.error('Error in deleteEquipmentFromFighter server action:', error);
    return {
      success: false,
      error: clientErrorMessage(error, 'Failed to delete equipment')
    };
  }
}

/** Equipment fields an upgrade's modifiers can change, which only a weapon has */
const WEAPON_FIELDS = new Set(['range_short', 'range_long', 'acc_short', 'acc_long', 'strength', 'ap', 'damage', 'lethality', 'ammo']);

export async function applyEquipmentEffect(params: {
  modifier_equipment_id: string;
  target_equipment_id: string;
  effect_type_id: string;
  fighter_id: string;
  gang_id: string;
}): Promise<EquipmentActionResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const db = getAppDb();
    const [items, [effectType], alreadyApplied] = await Promise.all([
      db.query.fighterEquipment.findMany({
        columns: { id: true, fighter_id: true },
        where: (row, { inArray }) => inArray(row.id, [params.modifier_equipment_id, params.target_equipment_id]),
        with: {
          equipment: { columns: { equipment_type: true } },
          custom_equipment: { columns: { equipment_type: true } },
        },
      }),
      readEffectTypes(db, eq(fighterEffectTypes.id, params.effect_type_id)),
      equipmentHasEffect(db, {
        fighterEquipmentId: params.modifier_equipment_id,
        effectTypeIds: [params.effect_type_id],
        targetEquipmentId: params.target_equipment_id,
      }),
    ]);

    const modifierRow = items.find((row) => row.id === params.modifier_equipment_id);
    const targetRow = items.find((row) => row.id === params.target_equipment_id);
    // Two distinct items: an item can't upgrade itself
    if (items.length !== 2 || !modifierRow || !targetRow) {
      return { success: false, error: 'Equipment not found' };
    }
    if (modifierRow.fighter_id !== targetRow.fighter_id || modifierRow.fighter_id !== params.fighter_id) {
      return { success: false, error: 'Mismatched ownership' };
    }
    if (!effectType) {
      return { success: false, error: 'Effect type not found' };
    }
    const targetType = targetRow.equipment?.equipment_type || targetRow.custom_equipment?.equipment_type;
    if (targetType !== 'weapon' && effectType.fighter_effect_type_modifiers.some((modifier) => WEAPON_FIELDS.has(modifier.stat_name ?? ''))) {
      return { success: false, error: 'Selected target is not a weapon' };
    }
    if (alreadyApplied) {
      return { success: false, error: 'Effect already exists' };
    }

    await withUserWrite(user.id, (tx) =>
      insertEffectsFromTypes(tx, [{
        effectType,
        fighterId: params.fighter_id,
        vehicleId: null,
        fighterEquipmentId: params.modifier_equipment_id,
        targetEquipmentId: params.target_equipment_id,
      }])
    );

    invalidateFighter(params.fighter_id, params.gang_id);
    invalidateGangFinancials(params.gang_id);

    return { success: true };
  } catch (e) {
    return { success: false, error: clientErrorMessage(e, 'Failed to apply the upgrade') };
  }
}

// Delete an item directly from the gang stash
export async function deleteEquipmentFromStash(params: StashDeleteParams): Promise<StashActionResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const [row, lockedInTrade] = await Promise.all([
      getAppDb().query.fighterEquipment.findFirst({
        columns: { id: true, gang_id: true, gang_stash: true, purchase_cost: true },
        where: (item, { eq }) => eq(item.id, params.stash_id),
        with: {
          equipment: { columns: { equipment_category: true } },
          custom_equipment: { columns: { equipment_category: true } },
          // The fighters it keeps in the stash, with the gear whose value goes with them
          granted_fighters: {
            columns: { fighter_pet_id: true },
            with: {
              pet: {
                columns: {},
                with: {
                  fighter_equipment: { columns: { purchase_cost: true } },
                  fighter_effects: { columns: { type_specific_data: true } },
                },
              },
            },
          },
        },
      }),
      equipmentLockedInTrade(supabase, [params.stash_id]),
    ]);
    if (!row?.gang_id) return { success: false, error: 'Stash item not found' };
    if (!row.gang_stash) return { success: false, error: 'Item is not in gang stash' };
    if (lockedInTrade) return { success: false, error: EQUIPMENT_LOCKED_IN_TRADE };
    const gangId = row.gang_id;

    // Includes the equipment it granted, which the delete cascades to
    const purchaseCost = (row.purchase_cost || 0) + (await grantedEquipment(supabase, row)).cost;
    const stashFighters = stashItemFighters((row.equipment ?? row.custom_equipment)?.equipment_category, row.granted_fighters);

    await withUserWrite(user.id, (tx) => tx.delete(fighterEquipment).where(eq(fighterEquipment.id, row.id)));

    // Stash value loses the item and the gear of the fighters it kept in the stash
    const stashValueDelta = -(purchaseCost + stashFighters.gearValue);
    const financialResult = stashValueDelta !== 0
      ? await updateGangFinancials(supabase, { gangId, stashValueDelta })
      : null;

    invalidateGangStash(gangId);
    invalidateGang(gangId);
    stashFighters.ids.forEach((fighterId) => invalidateFighter(fighterId, gangId));
    return {
      success: true,
      data: {
        wealth: financialResult?.newValues?.wealth,
        removed_fighter_ids: stashFighters.ids
      }
    };
  } catch (e) {
    return { success: false, error: clientErrorMessage(e, 'Failed to delete the stash item') };
  }
}

/**
 * Applies upgrades to one of a fighter's items, all or none, in one transaction.
 */
export async function applySelfUpgradesToEquipment(params: {
  fighter_equipment_id: string;
  effect_type_ids: string[];
  fighter_id: string;
  gang_id: string;
  credits_increase?: number;
  /** Lets an upgrade go on again when the equipment already has it (Enhance Weapon). */
  allow_repeats?: boolean;
}): Promise<EquipmentActionResult> {
  if (params.effect_type_ids.length === 0) {
    return { success: false, error: 'No effects to apply' };
  }
  // An upgrade picked twice goes on once unless repeats are allowed
  const effectTypeIds = params.allow_repeats ? params.effect_type_ids : [...new Set(params.effect_type_ids)];

  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const db = getAppDb();
    const [item, effectTypes, alreadyApplied] = await Promise.all([
      db.query.fighterEquipment.findFirst({
        columns: { fighter_id: true, gang_id: true },
        where: (row, { eq }) => eq(row.id, params.fighter_equipment_id),
        with: { fighter: { columns: STATUS_COLUMNS, with: BEAST_OWNER_STATUS } },
      }),
      readEffectTypes(db, inArray(fighterEffectTypes.id, effectTypeIds)),
      !params.allow_repeats && equipmentHasEffect(db, {
        fighterEquipmentId: params.fighter_equipment_id,
        effectTypeIds: effectTypeIds,
      }),
    ]);

    if (!item) {
      return { success: false, error: 'Equipment not found' };
    }
    if (item.fighter_id !== params.fighter_id || item.gang_id !== params.gang_id) {
      return { success: false, error: 'Ownership mismatch' };
    }
    if (alreadyApplied) {
      return { success: false, error: 'Effect already exists' };
    }
    const effectTypeById = new Map(effectTypes.map((effectType) => [effectType.id, effectType]));
    if (effectTypeIds.some((id) => !effectTypeById.has(id))) {
      return { success: false, error: 'Effect type not found' };
    }

    await withUserWrite(user.id, (tx) =>
      insertEffectsFromTypes(tx, effectTypeIds.map((id) => ({
        effectType: effectTypeById.get(id)!,
        fighterId: params.fighter_id,
        vehicleId: null,
        fighterEquipmentId: params.fighter_equipment_id,
      })))
    );

    if (params.credits_increase) {
      await updateGangFinancials(supabase, {
        gangId: params.gang_id,
        ratingDelta: params.credits_increase,
        costTarget: fighterRowCostTarget(item.fighter)
      });
    }

    invalidateFighter(params.fighter_id, params.gang_id);

    return { success: true };
  } catch (e) {
    return { success: false, error: clientErrorMessage(e, 'Failed to apply the upgrades') };
  }
}

interface DeleteEquipmentEffectParams {
  effect_id: string;
  fighter_id: string;
  gang_id: string;
  fighter_equipment_id: string;
  credits_increase?: number;
}

/**
 * Deletes an equipment effect (self-upgrade effect).
 * This removes the effect from the fighter_effects table.
 */
export async function deleteEquipmentEffect(
  params: DeleteEquipmentEffectParams
): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const db = getAppDb();
    const [effect, fighter] = await Promise.all([
      db.query.fighterEffects.findFirst({
        columns: { id: true },
        where: (row, { and, eq }) => and(eq(row.id, params.effect_id), eq(row.fighter_equipment_id, params.fighter_equipment_id)),
      }),
      params.credits_increase
        ? db.query.fighters.findFirst({
            columns: STATUS_COLUMNS,
            where: (row, { eq }) => eq(row.id, params.fighter_id),
            with: BEAST_OWNER_STATUS,
          })
        : undefined,
    ]);
    if (!effect) {
      return { success: false, error: 'Effect not found or does not belong to this equipment' };
    }

    // Cascades to its modifiers
    await withUserWrite(user.id, (tx) => tx.delete(fighterEffects).where(eq(fighterEffects.id, effect.id)));

    if (params.credits_increase) {
      await updateGangFinancials(supabase, {
        gangId: params.gang_id,
        ratingDelta: -params.credits_increase,
        costTarget: fighterRowCostTarget(fighter)
      });
    }

    invalidateFighter(params.fighter_id, params.gang_id);

    return { success: true };
  } catch (e) {
    return { success: false, error: clientErrorMessage(e, 'Failed to delete the effect') };
  }
}
