'use server'

import { fighterLockedInTradeNote } from '@/types/campaign-trade';
import { TAGS, invalidateGang, invalidateFighter, invalidateGangOverview, invalidateGangCampaignMembership, invalidateGangFinancials, invalidateCampaignResources } from '@/utils/cache-tags';
import { createClient } from "@/utils/supabase/server";
import { and, desc, eq, ilike, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { clientErrorMessage, getAppDb, withUserWrite, type AppDb, type AppTx } from '@/utils/db/client';
import {
  campaignGangResources,
  campaignGangs,
  campaigns,
  campaignTradeItems,
  campaignTypeResources,
  editions,
  fighterEffects,
  fighterEffectTypes,
  fighterEquipment,
  fighterExoticBeasts,
  fighters,
  fighterSkillAccessOverride,
  fighterSubtypes,
  gangs,
} from '@/utils/db/schema';
import { insertFighterInjury, insertStatAdjustments } from '@/utils/fighter-effect-inserts';

import { revalidateTag } from 'next/cache';
import { logFighterInjury, logFighterRecovery } from './logs/gang-fighter-logs';
import { getAuthenticatedUser } from '@/utils/auth';
import { getFighterTotalCost, getVehicleTotalCost } from '@/app/lib/shared/fighter-data';
import { logFighterAction } from './logs/fighter-logs';
import { countsTowardRating, hasKilledStatusFlag } from '@/utils/fighter-status';
import { updateGangFinancials, updateGangRatingSimple, GangFinancialUpdateResult } from '@/utils/gang-rating-and-wealth';
import { insertFighterOoaRecords } from './fighter-ooa-records';
import { allowsMultipleSubtypes, hasStartingXp, namedTypeKeepsSubtypes } from '@/types/edition';
import { fighterEditionSlug } from '@/utils/fighter-subtype-grants';
import { shouldClearSpecialisationForSubtypes } from '@/utils/keepTypePromotionN26';
import { assertArchetypeAssignable } from '@/utils/assertArchetypeAssignable';
import { mapArchetypeSkillAccessToOverrides } from '@/utils/archetypeEligibility';
import { syncFighter } from '@/utils/syncVenatorSkillOverrides';
import { isVenatorGang } from '@/utils/venatorSkillAccess';
import { gangEditionSlug } from '@/types/edition';
import { invalidateBeastOwnerCache } from '@/utils/exotic-beasts';
import { xpAfterStartingXpChange } from '@/utils/advancementRanks';

// Every signed-in user may read these tables, so they are read with no claims.
// The writes run as the user, so the tables' RLS policies decide who may make them.

/** Effects that came with the fighter's death, removed when it comes back */
async function readKilledStatusEffects(db: AppDb, fighterId: string) {
  const effects = await db
    .select({ id: fighterEffects.id, effect_name: fighterEffects.effect_name, type_specific_data: fighterEffects.type_specific_data })
    .from(fighterEffects)
    .where(eq(fighterEffects.fighter_id, fighterId));
  return effects.filter((effect) => hasKilledStatusFlag(effect.type_specific_data));
}
interface EditFighterStatusParams {
  fighter_id: string;
  action: 'kill' | 'retire' | 'sell' | 'release' | 'rescue' | 'starve' | 'recover' | 'capture' | 'delete';
  sell_value?: number;
  refund?: boolean;
  captured_by_gang_id?: string | null;
}

export interface UpdateFighterDetailsParams {
  fighter_id: string;
  fighter_name?: string;
  label?: string;
  kills?: number;
  kill_count?: number;
  cost_adjustment?: number;
  special_rules?: string[];
  fighter_subtypes?: string[];
  fighter_type?: string;
  fighter_type_id?: string | null;
  custom_fighter_type_id?: string | null;
  fighter_specialisation?: string | null;
  fighter_specialisation_id?: string | null;
  fighter_variant?: string | null;
  note?: string;
  note_backstory?: string;
  fighter_gang_legacy_id?: string | null;
  selected_archetype_id?: string | null;
  /** Recruitment XP. Current XP moves by the same amount, so XP earned in play is kept. */
  starting_xp?: number;
  // New: optional stat adjustments to be applied as user effects
  stat_adjustments?: Record<string, number>;
}

/** Trim, drop empties, dedupe while preserving first-seen order. */
function normalizeFighterSubtypeNames(subtypes: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of subtypes) {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}


/** editionSlug is nullable: an unresolved edition is legacy N23, not a failure */
async function validateFighterSubtypesForUpdate(
  editionSlug: string | null,
  subtypes: string[],
  currentSubtypes?: string[] | null
): Promise<
  | { ok: true; subtypes: string[] }
  | { ok: false; error: string }
> {
  const normalized = normalizeFighterSubtypeNames(subtypes);
  const previous = normalizeFighterSubtypeNames(
    Array.isArray(currentSubtypes) ? currentSubtypes : []
  );

  // N23 cannot wipe a non-empty list. N26 may store [].
  // allowsMultipleSubtypes(null) is false, so an unresolved edition keeps the
  // legacy rule instead of accepting a blank list.
  if (!allowsMultipleSubtypes(editionSlug) && normalized.length === 0 && previous.length > 0) {
    return {
      ok: false,
      error: 'At least one fighter subtype is required.',
    };
  }

  // allowsMultipleSubtypes(null) is false, so an unresolved edition keeps the
  // legacy single-subtype rule instead of rejecting the save outright.
  if (!allowsMultipleSubtypes(editionSlug) && normalized.length > 1) {
    return {
      ok: false,
      error: 'This edition only allows one fighter subtype.',
    };
  }

  // No edition means no catalog to check against; legacy rows keep their names.
  if (editionSlug && normalized.length > 0) {
    const catalog = await getAppDb()
      .select({ subtype_name: fighterSubtypes.subtype_name })
      .from(fighterSubtypes)
      .innerJoin(editions, eq(editions.id, fighterSubtypes.edition_id))
      .where(eq(editions.slug, editionSlug));

    const validNames = new Set(catalog.map((row) => row.subtype_name));
    // Names the fighter already carries are grandfathered — 133 fighters hold
    // alliance-crew subtypes that were never rows in fighter_subtypes.
    const unknown = normalized.filter(
      name => !validNames.has(name) && !previous.includes(name)
    );
    if (unknown.length > 0) {
      return {
        ok: false,
        error: `Unknown fighter subtype(s) for this edition: ${unknown.join(', ')}`,
      };
    }
  }

  return { ok: true, subtypes: normalized };
}


interface EditFighterResult {
  success: boolean;
  data?: {
    fighter?: any;
    gang?: {
      id: string;
      credits: number;
      rating?: number;
      wealth?: number;
    };
    redirectTo?: string;
    xp?: number;
    total_xp?: number;
    kills?: number;
    kill_count?: number;
  };
  error?: string;
  /** Partial-success note (e.g. archetype saved but skill-access overrides failed) */
  warning?: string;
  fighter?: {
    id: string;
    fighter_name: string;
    label?: string;
    kills?: number;
    kill_count?: number;
    cost_adjustment?: number;
  };
}

export async function editFighterStatus(params: EditFighterStatusParams): Promise<EditFighterResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const db = getAppDb();
    const [fighter, [lockedInTrade]] = await Promise.all([
      db.query.fighters.findFirst({
        columns: {
          id: true, fighter_name: true, gang_id: true, credits: true,
          killed: true, retired: true, enslaved: true, starved: true, recovery: true, captured: true,
          captured_by_gang_id: true, fighter_pet_id: true,
        },
        where: (row, { eq }) => eq(row.id, params.fighter_id),
        with: { gang: { columns: { credits: true, rating: true, wealth: true } } },
      }),
      db
        .select({ id: campaignTradeItems.id })
        .from(campaignTradeItems)
        .where(and(eq(campaignTradeItems.fighter_id, params.fighter_id), eq(campaignTradeItems.locked, true)))
        .limit(1),
    ]);

    if (!fighter?.gang_id) {
      throw new Error('Fighter not found');
    }
    if (!fighter.gang) {
      throw new Error('Gang not found');
    }
    if (lockedInTrade) {
      return { success: false, error: fighterLockedInTradeNote };
    }

    const gang = fighter.gang;
    const gangId = fighter.gang_id;
    const fighterName = fighter.fighter_name ?? '';

    /** Sets the fighter's columns, in `tx` when other writes go with it; `where` narrows the row */
    const setFighter = async (
      tx: AppTx | null,
      values: Partial<typeof fighters.$inferInsert>,
      where?: SQL
    ) => {
      const update = (t: AppTx) => t
        .update(fighters)
        .set({ ...values, updated_at: new Date().toISOString() })
        .where(and(eq(fighters.id, params.fighter_id), where))
        .returning();
      const [updated] = await (tx ? update(tx) : withUserWrite(user.id, update));
      if (!updated) throw new Error('Failed to update fighter');
      return updated;
    };

    // Helper to adjust rating and wealth by delta - uses centralized helper
    // Returns financial result for logging
    const adjustRating = async (delta: number, creditsDelta: number = 0) => {
      return await updateGangFinancials(supabase, {
        gangId,
        ratingDelta: delta,
        creditsDelta
      });
    };

    // Helper to compute effective fighter total cost (includes vehicles, effects, skills, beasts, adjustments)
    const getEffectiveCost = async () => {
      try {
        return await getFighterTotalCost(params.fighter_id);
      } catch (e) {
        console.error('Failed to compute fighter total cost for rating adjustment:', e);
        return 0;
      }
    };

    const logStatusChange = async (actionType: Parameters<typeof logFighterAction>[0]['action_type'], financialResult?: GangFinancialUpdateResult) => {
      try {
        await logFighterAction({
          gang_id: gangId,
          fighter_id: params.fighter_id,
          fighter_name: fighterName,
          action_type: actionType,
          ...(financialResult && {
            oldCredits: financialResult.oldValues?.credits,
            oldRating: financialResult.oldValues?.rating,
            oldWealth: financialResult.oldValues?.wealth,
            newCredits: financialResult.newValues?.credits,
            newRating: financialResult.newValues?.rating,
            newWealth: financialResult.newValues?.wealth
          })
        });
      } catch (logError) {
        console.error(`Failed to log ${actionType}:`, logError);
      }
    };

    // Handle different actions
    switch (params.action) {
      case 'kill': {
        // Check if fighter is CURRENTLY active (before kill toggle)
        const wasActive = countsTowardRating(fighter);

        const willBeKilled = !fighter.killed;
        // Coming back removes the effects its death brought
        const killedStatusEffects = willBeKilled ? [] : await readKilledStatusEffects(db, params.fighter_id);
        const removedKilledStatusEffectCredits = killedStatusEffects.reduce((sum: number, effect) => {
          return sum + ((effect.type_specific_data as { credits_increase?: number } | null)?.credits_increase || 0);
        }, 0);

        // Check if fighter WILL BE active (after kill toggle)
        const willBeActive = willBeKilled ? false : countsTowardRating({ ...fighter, killed: false });

        // Delta = change in active status
        let delta = 0;
        if (wasActive && !willBeActive) {
          delta = -(await getEffectiveCost()); // Became inactive
        } else if (!wasActive && willBeActive) {
          delta = Math.max(0, (await getEffectiveCost()) - removedKilledStatusEffectCredits); // Became active
        }
        // else: stayed inactive, delta = 0

        // Granted skills go with the effects (fighter_skills.fighter_effect_id cascade)
        const updatedFighter = await withUserWrite(user.id, async (tx) => {
          if (killedStatusEffects.length > 0) {
            await tx.delete(fighterEffects).where(inArray(fighterEffects.id, killedStatusEffects.map((effect) => effect.id)));
          }
          return setFighter(tx, {
            killed: willBeKilled,
            recovery: willBeKilled ? false : fighter.recovery, // Clear recovery if killing
          });
        });

        const financialResult = await adjustRating(delta);

        invalidateFighter(params.fighter_id, gangId);
        await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);

        for (const effect of killedStatusEffects) {
          await logFighterRecovery({
            gang_id: gangId,
            fighter_id: params.fighter_id,
            fighter_name: fighterName,
            recovery_type: 'injury_removed',
            recovered_from: effect.effect_name ?? ''
          });
        }
        await logStatusChange(willBeKilled ? 'fighter_killed' : 'fighter_resurrected', financialResult);

        return {
          success: true,
          data: {
            fighter: updatedFighter,
            gang: {
              id: gangId,
              credits: financialResult.newValues?.credits ?? gang.credits ?? 0,
              rating: financialResult.newValues?.rating ?? gang.rating ?? undefined,
              wealth: financialResult.newValues?.wealth ?? gang.wealth ?? undefined
            }
          }
        };
      }

      case 'retire': {
        // Check if fighter is CURRENTLY active (before retire toggle)
        const wasActive = countsTowardRating(fighter);

        const willBeRetired = !fighter.retired;

        // Check if fighter WILL BE active (after retire toggle)
        const willBeActive = willBeRetired ? false : countsTowardRating({ ...fighter, retired: false });

        // Delta = change in active status
        let delta = 0;
        if (wasActive && !willBeActive) {
          delta = -(await getEffectiveCost()); // Became inactive
        } else if (!wasActive && willBeActive) {
          delta = +(await getEffectiveCost()); // Became active
        }
        // else: stayed inactive, delta = 0

        const updatedFighter = await setFighter(null, {
          retired: willBeRetired,
          recovery: willBeRetired ? false : fighter.recovery, // Clear recovery if retiring
        });

        const financialResult = await adjustRating(delta);
        invalidateFighter(params.fighter_id, gangId);
        await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);

        await logStatusChange(willBeRetired ? 'fighter_retired' : 'fighter_unretired', financialResult);

        return {
          success: true,
          data: { fighter: updatedFighter }
        };
      }

      case 'sell': {
        if (params.sell_value === undefined || params.sell_value === null || params.sell_value < 0) {
          throw new Error('Invalid sell value provided');
        }

        // Only subtract cost if fighter is currently active
        const isActive = countsTowardRating(fighter);
        const delta = isActive ? -(await getEffectiveCost()) : 0;

        // Enslave the fighter (clearing recovery) and touch the gang
        const updatedFighter = await withUserWrite(user.id, async (tx) => {
          const [updated] = await Promise.all([
            setFighter(tx, { enslaved: true, recovery: false }),
            tx.update(gangs).set({ last_updated: new Date().toISOString() }).where(eq(gangs.id, gangId)),
          ]);
          return updated;
        });

        // Update credits, rating and wealth using centralized helper (credits delta is positive for sell)
        const financialResult = await adjustRating(delta, params.sell_value);
        
        if (!financialResult.success) {
          throw new Error(financialResult.error || 'Failed to update gang financials');
        }

        invalidateFighter(params.fighter_id, gangId);
        invalidateGangFinancials(gangId);
        await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);

        await logStatusChange('fighter_enslaved', financialResult);

        return {
          success: true,
          data: { 
            fighter: updatedFighter,
            gang: {
              id: gangId,
              credits: financialResult.newValues?.credits ?? 0
            }
          }
        };
      }

      case 'release': {
        // Check if fighter is CURRENTLY active (before release)
        const wasActive = countsTowardRating(fighter);

        if (!fighter.enslaved) {
          return {
            success: true,
            data: { fighter }
          };
        }

        const updatedFighter = await setFighter(null, { enslaved: false });

        // Check if fighter WILL BE active (after release)
        const willBeActive = countsTowardRating({ ...fighter, enslaved: false });

        // Delta = change in active status
        let delta = 0;
        if (!wasActive && willBeActive) {
          delta = +(await getEffectiveCost()); // Became active
        }
        // else: stayed inactive (still killed or retired), delta = 0

        const financialResult = await adjustRating(delta);

        await logStatusChange('fighter_released', financialResult);

        invalidateFighter(params.fighter_id, gangId);
        await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);

        return {
          success: true,
          data: { fighter: updatedFighter }
        };
      }

      case 'starve': {
        if (fighter.starved) {
          // Feeding the fighter takes 1 Meat from one of the gang's accepted
          // campaigns that has it, the one with the most first
          const [meat] = await db
            .select({
              campaign_id: campaignGangs.campaign_id,
              meat_resource_id: campaignTypeResources.id,
              gang_resource_id: campaignGangResources.id,
              quantity: campaignGangResources.quantity,
            })
            .from(campaignGangs)
            .innerJoin(campaigns, eq(campaigns.id, campaignGangs.campaign_id))
            .leftJoin(campaignTypeResources, and(
              eq(campaignTypeResources.campaign_type_id, campaigns.campaign_type_id),
              ilike(campaignTypeResources.resource_name, 'meat'),
            ))
            .leftJoin(campaignGangResources, and(
              eq(campaignGangResources.campaign_gang_id, campaignGangs.id),
              eq(campaignGangResources.campaign_type_resource_id, campaignTypeResources.id),
            ))
            .where(and(eq(campaignGangs.gang_id, gangId), eq(campaignGangs.status, 'ACCEPTED')))
            .orderBy(sql`${campaignTypeResources.id} is null`, desc(sql`coalesce(${campaignGangResources.quantity}, 0)`))
            .limit(1);

          if (!meat) {
            return { success: false, error: 'No accepted campaign found for this gang' };
          }
          if (!meat.meat_resource_id) {
            return { success: false, error: 'Meat resource not found for this campaign type' };
          }
          const gangResourceId = meat.gang_resource_id;
          if (!gangResourceId || (meat.quantity ?? 0) < 1) {
            return { success: false, error: 'Not enough meat to feed fighter' };
          }

          // The Meat and the fighter's hunger, together
          const updatedFighter = await withUserWrite(user.id, async (tx) => {
            const [spent] = await tx
              .update(campaignGangResources)
              .set({ quantity: sql`${campaignGangResources.quantity} - 1`, updated_at: new Date().toISOString() })
              .where(and(eq(campaignGangResources.id, gangResourceId), sql`${campaignGangResources.quantity} >= 1`))
              .returning({ id: campaignGangResources.id });
            return spent ? setFighter(tx, { starved: false }) : null;
          });
          if (!updatedFighter) {
            return { success: false, error: 'Not enough meat to feed fighter' };
          }

          await logStatusChange('fighter_fed');

          invalidateFighter(params.fighter_id, gangId);
          await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);
          // Feeding spends a Meat row in campaign_gang_resources; the standings show
          // per-gang resource quantities, and that entry rides campaign-resources-{id}.
          if (meat.campaign_id) invalidateCampaignResources(meat.campaign_id);
          invalidateGangCampaignMembership(gangId);

          return {
            success: true,
            data: { fighter: updatedFighter }
          };
        } else {
          // Starving the fighter (no meat logic)
          const updatedFighter = await setFighter(null, { starved: true });

          await logStatusChange('fighter_starved');

          invalidateFighter(params.fighter_id, gangId);
          await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);

          return {
            success: true,
            data: { fighter: updatedFighter }
          };
        }
      }

      case 'recover': {
        const updatedFighter = await setFighter(null, { recovery: !fighter.recovery });

        // Log the recovery status change
        await logFighterRecovery({
          gang_id: gangId,
          fighter_id: params.fighter_id,
          fighter_name: fighterName,
          recovery_type: fighter.recovery ? 'recovered' : 'sent_to_recovery'
        });

        invalidateFighter(params.fighter_id, gangId);
        await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);

        return {
          success: true,
          data: { fighter: updatedFighter }
        };
      }

      case 'capture': {
        if (fighter.captured) {
          return {
            success: true,
            data: { fighter }
          };
        }

        // A captured fighter carries the Captured lasting injury, once
        const [[existingCaptured], [capturedType]] = await Promise.all([
          db
            .select({ id: fighterEffects.id })
            .from(fighterEffects)
            .where(and(eq(fighterEffects.fighter_id, params.fighter_id), eq(fighterEffects.effect_name, 'Captured')))
            .limit(1),
          db
            .select({ id: fighterEffectTypes.id })
            .from(fighterEffectTypes)
            .where(eq(fighterEffectTypes.effect_name, 'Captured'))
            .limit(1),
        ]);
        if (!existingCaptured && !capturedType) {
          throw new Error('Captured lasting injury type not found');
        }

        // The status and the injury, together
        const updatedFighter = await withUserWrite(user.id, async (tx) => {
          const updated = await setFighter(tx, {
            captured: true,
            captured_by_gang_id: params.captured_by_gang_id ?? null,
            recovery: false,
          }, eq(fighters.captured, false));
          if (!existingCaptured) {
            await insertFighterInjury(tx, { fighterId: params.fighter_id, injuryTypeId: capturedType.id });
          }
          return updated;
        });

        if (!existingCaptured) {
          await logFighterInjury({
            gang_id: gangId,
            fighter_id: params.fighter_id,
            fighter_name: fighterName,
            injury_name: 'Captured'
          });
        }
        await logStatusChange('fighter_captured');

        invalidateFighter(params.fighter_id, gangId);
        await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);
        // The capturing gang's pages show this fighter as captured
        if (params.captured_by_gang_id) {
          invalidateGang(params.captured_by_gang_id);
        }

        return {
          success: true,
          data: { fighter: updatedFighter }
        };
      }

      case 'rescue': {
        if (!fighter.captured) {
          return {
            success: true,
            data: { fighter }
          };
        }

        // The status and the Captured injury, together
        const updatedFighter = await withUserWrite(user.id, async (tx) => {
          const [updated] = await Promise.all([
            setFighter(tx, { captured: false, captured_by_gang_id: null }, eq(fighters.captured, true)),
            tx.delete(fighterEffects).where(and(eq(fighterEffects.fighter_id, params.fighter_id), eq(fighterEffects.effect_name, 'Captured'))),
          ]);
          return updated;
        });

        // Log fighter rescue from captivity
        await logStatusChange('fighter_released');

        invalidateFighter(params.fighter_id, gangId);
        await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);
        // The gang that held this fighter no longer shows it as captured
        if (fighter.captured_by_gang_id) {
          invalidateGang(fighter.captured_by_gang_id);
        }

        return {
          success: true,
          data: { fighter: updatedFighter }
        };
      }

      case 'delete': {
        // Calculate fighter cost before deletion (for rating delta and logging)
        // Captured fighters still count toward rating (their cost was never subtracted,
        // unlike killed/retired/enslaved which had cost subtracted at status change time)
        const shouldSubtractCost = countsTowardRating(fighter) || fighter.captured;

        // Refund: base cost + equipment cost. For Exotic Beasts owned by this fighter,
        // also the beast's own equipment (the beast's base cost is already covered by the
        // owner's beast-granting equipment row). Exotic Beast Advancements (skills/effects
        // credits_increase + cost_adjustment) are intentionally NOT refunded.
        // Read before the delete, which cascades to the equipment.
        const ownedBeasts = db
          .select({ id: fighterExoticBeasts.fighter_pet_id })
          .from(fighterExoticBeasts)
          .where(eq(fighterExoticBeasts.fighter_owner_id, params.fighter_id));
        const [effectiveCost, vehicle, [equipment]] = await Promise.all([
          shouldSubtractCost ? getEffectiveCost() : 0,
          // Its vehicle stays in the gang, unassigned (the delete cascades)
          db.query.vehicles.findFirst({ columns: { id: true }, where: (row, { eq }) => eq(row.fighter_id, params.fighter_id) }),
          params.refund
            ? db
                .select({ cost: sql<number>`coalesce(sum(${fighterEquipment.purchase_cost}), 0)`.mapWith(Number) })
                .from(fighterEquipment)
                .where(or(eq(fighterEquipment.fighter_id, params.fighter_id), inArray(fighterEquipment.fighter_id, ownedBeasts)))
            : [{ cost: 0 }],
        ]);
        const vehicleCost = vehicle ? await getVehicleTotalCost(vehicle.id) : 0;
        const refundAmount = params.refund ? (fighter.credits || 0) + equipment.cost : 0;

        await withUserWrite(user.id, (tx) => tx.delete(fighters).where(eq(fighters.id, params.fighter_id)));

        // Clean up fighter images from storage
        try {
          // List files in the fighters directory to find the fighter's images
          const { data: files } = await supabase.storage
            .from('users-images')
            .list(`gangs/${gangId}/fighters/`);

          const filesToRemove: string[] = [];

          if (files) {
            // Find all files that start with the fighter ID
            files.forEach(file => {
              if (file.name.startsWith(`${params.fighter_id}_`) || file.name === `${params.fighter_id}.webp`) {
                filesToRemove.push(`gangs/${gangId}/fighters/${file.name}`);
              }
            });
          }

          // Remove all matching files
          if (filesToRemove.length > 0) {
            await supabase.storage
              .from('users-images')
              .remove(filesToRemove);
          }
        } catch (imageError) {
          // Log the error but don't fail the fighter deletion
          console.error('Error cleaning up fighter images:', imageError);
        }

        // Update gang rating and wealth
        // - Rating decreases by full cost (fighter + vehicle) for active fighters
        // - Wealth decreases by fighter cost only (vehicle stays in gang as unassigned)
        // Use stashValueDelta (not creditsDelta) to preserve vehicle value in wealth without adding actual credits
        const financialResult = await updateGangFinancials(supabase, {
          gangId,
          ratingDelta: -effectiveCost,
          creditsDelta: refundAmount,
          stashValueDelta: vehicleCost  // Add back vehicle cost to wealth (0 if no vehicle or inactive)
        });
        // The gang page also lists the vehicle as unassigned now
        invalidateFighter(params.fighter_id, gangId);
        invalidateGang(gangId);
        if (refundAmount) invalidateGangFinancials(gangId);
        await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);

        // Log fighter removal
        try {
          await logFighterAction({
            gang_id: gangId,
            fighter_id: params.fighter_id,
            fighter_name: fighterName,
            action_type: 'fighter_removed',
            fighter_credits: effectiveCost,
            status_reason: fighter.killed ? 'killed' : fighter.retired ? 'retired' : fighter.enslaved ? 'enslaved' : null,
            oldCredits: financialResult.oldValues?.credits,
            oldRating: financialResult.oldValues?.rating,
            oldWealth: financialResult.oldValues?.wealth,
            newCredits: financialResult.newValues?.credits,
            newRating: financialResult.newValues?.rating,
            newWealth: financialResult.newValues?.wealth
          });
        } catch (logError) {
          console.error('Failed to log fighter removal:', logError);
        }

        return {
          success: true,
          data: { 
            redirectTo: `/gang/${gangId}`
          }
        };
      }

      default:
        throw new Error('Invalid action specified');
    }

  } catch (error) {
    console.error('Error in editFighterStatus server action:', error);
    return {
      success: false,
      error: clientErrorMessage(error, 'An unknown error occurred')
    };
  }
}

export interface UpdateFighterXpWithOoaParams {
  fighter_id: string;
  xp_to_add: number;
  ooa_count?: number; // Number of OOA actions to add to kills
  /** XP breakdown by case id (e.g. { seriousInjury: 2, outOfAction: 2 }) for rich log format */
  xp_breakdown?: Record<string, number>;
  /** Optional note for Misc. XP - logged if present when misc is in breakdown */
  xp_misc_note?: string;
  /** Campaign the OOA/wreck happened in (for context, optional) */
  campaign_id?: string;
  /** Optional records of opposing fighters taken OOA / vehicles wrecked. Snapshots are computed server-side. Omit injured_fighter_id for an unknown target. */
  ooa_records?: Array<{
    injured_fighter_id?: string;
    event_type: 'out_of_action' | 'vehicle_wrecked';
  }>;
}


export async function updateFighterXpWithOoa(params: UpdateFighterXpWithOoaParams): Promise<EditFighterResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const fighter = await getAppDb().query.fighters.findFirst({
      columns: { gang_id: true, xp: true, kills: true, kill_count: true, fighter_name: true, fighter_type: true, fighter_subtypes: true, fighter_pet_id: true },
      where: (row, { eq }) => eq(row.id, params.fighter_id),
      with: {
        fighter_types: { columns: { is_spyrer: true } },
        gang: { columns: { name: true } },
      },
    });

    if (!fighter?.gang_id) {
      throw new Error('Fighter not found');
    }
    const gangId = fighter.gang_id;
    const fighterName = fighter.fighter_name ?? '';

    // A Spyrer's kill count buys its power boosts, so OOA adds to it too
    const isSpyrer = fighter.fighter_types?.is_spyrer ?? false;

    const [updatedFighter] = await withUserWrite(user.id, (tx) => tx
      .update(fighters)
      .set({
        xp: (fighter.xp ?? 0) + params.xp_to_add,
        kills: (fighter.kills ?? 0) + (params.ooa_count || 0),
        kill_count: isSpyrer ? (fighter.kill_count || 0) + (params.ooa_count || 0) : fighter.kill_count,
        updated_at: new Date().toISOString(),
      })
      .where(eq(fighters.id, params.fighter_id))
      .returning({ id: fighters.id, xp: fighters.xp, kills: fighters.kills, kill_count: fighters.kill_count })
    );
    if (!updatedFighter) throw new Error('Failed to update fighter');

    // Log XP change (combined with OOA when both change)
    try {
      await logFighterAction({
        gang_id: gangId,
        fighter_id: params.fighter_id,
        fighter_name: fighterName,
        action_type: 'fighter_xp_changed',
        old_value: fighter.xp ?? 0,
        new_value: updatedFighter.xp ?? 0,
        user_id: user.id,
        xp_breakdown: params.xp_breakdown,
        xp_misc_note: params.xp_misc_note,
        ...(params.ooa_count && params.ooa_count > 0 && {
          old_ooa: fighter.kills ?? 0,
          new_ooa: updatedFighter.kills ?? 0
        })
      });
    } catch (logError) {
      console.error('Failed to log fighter XP change:', logError);
    }

    // Record OOA / vehicle-wreck targets (optional). Failure here does not fail the XP write.
    if (params.ooa_records && params.ooa_records.length > 0) {
      try {
        await insertFighterOoaRecords(supabase, {
          causing_fighter_id: params.fighter_id,
          causing_fighter_name: fighterName,
          causing_fighter_type: fighter.fighter_type,
          causing_fighter_subtypes: fighter.fighter_subtypes ?? [],
          causing_gang_id: gangId,
          causing_gang_name: fighter.gang?.name ?? null,
          campaign_id: params.campaign_id,
          records: params.ooa_records
        });
      } catch (recordError) {
        console.error('Failed to record fighter OOA/wreck targets:', recordError);
      }
    }

    // Invalidate cache - surgical XP-only invalidation
    revalidateTag(TAGS.fighter(params.fighter_id), { expire: 0 });
    invalidateGang(gangId);
    await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);

    return {
      success: true,
      data: {
        fighter: updatedFighter,
        xp: updatedFighter.xp ?? 0,
        total_xp: updatedFighter.xp ?? 0,
        kills: updatedFighter.kills ?? 0,
        kill_count: updatedFighter.kill_count ?? undefined
      }
    };
  } catch (error) {
    console.error('Error updating fighter XP with OOA:', error);
    return {
      success: false,
      error: clientErrorMessage(error, 'An unknown error occurred')
    };
  }
}

export async function updateFighterDetails(params: UpdateFighterDetailsParams): Promise<EditFighterResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const editionSlugOnly = { columns: {}, with: { editions: { columns: { slug: true } } } } as const;
    const db = getAppDb();
    const [fighter, typeRow, archetype] = await Promise.all([
      db.query.fighters.findFirst({
        columns: {
          gang_id: true, cost_adjustment: true, kills: true, kill_count: true,
          killed: true, retired: true, enslaved: true, captured: true,
          fighter_name: true, fighter_subtypes: true, selected_archetype_id: true, fighter_pet_id: true, xp: true, starting_xp: true,
        },
        where: (row, { eq }) => eq(row.id, params.fighter_id),
        with: {
          gang: {
            columns: { user_id: true, gang_type_id: true, gang_type: true, custom_gang_type_id: true },
            with: { gang_types: editionSlugOnly, custom_gang_type: editionSlugOnly },
          },
          fighter_types: editionSlugOnly,
          custom_fighter_type: editionSlugOnly,
        },
      }),
      params.fighter_type_id
        ? db.query.fighterTypes.findFirst({
            columns: { fighter_variant: true, fighter_specialisation_id: true },
            where: (row, { eq }) => eq(row.id, params.fighter_type_id!),
          })
        : undefined,
      params.selected_archetype_id
        ? db.query.skillAccessArchetypes.findFirst({
            columns: { skill_access: true },
            where: (row, { eq }) => eq(row.id, params.selected_archetype_id!),
          })
        : undefined,
    ]);

    if (!fighter?.gang_id || !fighter.gang) {
      throw new Error('Fighter not found');
    }
    const gang = fighter.gang;
    const gangId = fighter.gang_id;
    // null is legacy N23 (no edition resolved)
    const editionSlug = fighterEditionSlug(gang, fighter.fighter_types?.editions, fighter.custom_fighter_type?.editions);

    const wasActive = countsTowardRating(fighter);
    const previousAdjustment = fighter.cost_adjustment || 0;
    const previousKills: number = fighter.kills || 0;
    const previousKillCount: number = fighter.kill_count || 0;

    // Build update object with only provided fields
    const updateData: Partial<typeof fighters.$inferInsert> = {
      updated_at: new Date().toISOString()
    };

    if (params.fighter_name !== undefined) updateData.fighter_name = params.fighter_name.trimEnd();
    if (params.label !== undefined) updateData.label = params.label;
    if (params.kills !== undefined) updateData.kills = Number(params.kills) || 0;
    if (params.kill_count !== undefined) updateData.kill_count = Number(params.kill_count) || 0;
    if (params.cost_adjustment !== undefined) updateData.cost_adjustment = params.cost_adjustment;
    if (params.special_rules !== undefined) updateData.special_rules = params.special_rules;

    if (params.fighter_subtypes !== undefined) {
      const validated = await validateFighterSubtypesForUpdate(editionSlug, params.fighter_subtypes, fighter.fighter_subtypes);
      if (!validated.ok) {
        return { success: false, error: validated.error };
      }
      updateData.fighter_subtypes = validated.subtypes;
    }
    if (params.fighter_type !== undefined) updateData.fighter_type = params.fighter_type;
    if (params.fighter_type_id !== undefined) updateData.fighter_type_id = params.fighter_type_id;
    if (params.custom_fighter_type_id !== undefined) updateData.custom_fighter_type_id = params.custom_fighter_type_id;
    if (params.fighter_specialisation !== undefined) updateData.fighter_specialisation = params.fighter_specialisation;
    if (params.fighter_specialisation_id !== undefined) updateData.fighter_specialisation_id = params.fighter_specialisation_id;

    // An explicit specialisation from the caller wins over the type row's.
    // N26 named type does not own specialisation, so a retype must not copy it.
    if (params.fighter_type_id !== undefined || params.custom_fighter_type_id !== undefined) {
      // Adopt the new row's variant, but never clear one just because the type changed.
      if (params.fighter_variant !== undefined) {
        updateData.fighter_variant = params.fighter_variant;
      } else if (typeRow?.fighter_variant) {
        updateData.fighter_variant = typeRow.fighter_variant;
      }
      if (
        params.fighter_specialisation_id === undefined &&
        !namedTypeKeepsSubtypes(editionSlug)
      ) {
        updateData.fighter_specialisation_id = typeRow?.fighter_specialisation_id ?? null;
      }
    }

    // Specialisation is only valid with the Specialist subtype. Skip rename-only
    // (and other unrelated) saves so we do not rewrite nulls unless this payload
    // actually touches type, subtypes, or specialisation.
    const touchesSpecialisationScope =
      params.fighter_subtypes !== undefined ||
      params.fighter_type !== undefined ||
      params.fighter_type_id !== undefined ||
      params.custom_fighter_type_id !== undefined ||
      params.fighter_specialisation !== undefined ||
      params.fighter_specialisation_id !== undefined;

    const effectiveSubtypes: string[] = updateData.fighter_subtypes ?? fighter.fighter_subtypes ?? [];
    if (touchesSpecialisationScope && shouldClearSpecialisationForSubtypes(editionSlug, effectiveSubtypes)) {
      updateData.fighter_specialisation = null;
      updateData.fighter_specialisation_id = null;
    }
    if (params.note !== undefined) updateData.note = params.note;
    if (params.note_backstory !== undefined) updateData.note_backstory = params.note_backstory;
    if (params.fighter_gang_legacy_id !== undefined) updateData.fighter_gang_legacy_id = params.fighter_gang_legacy_id;

    // Advancements are counted from Starting XP, so XP moves with it; see
    // xpAfterStartingXpChange.
    const previousStartingXp: number | null = fighter.starting_xp ?? null;
    const previousXp: number = fighter.xp ?? 0;
    const changesStartingXp =
      params.starting_xp !== undefined && params.starting_xp !== previousStartingXp;

    if (changesStartingXp) {
      const startingXp = params.starting_xp!;
      if (!Number.isInteger(startingXp) || startingXp < 0) {
        return { success: false, error: 'Starting XP must be a whole number of 0 or more.' };
      }
      if (!hasStartingXp(editionSlug)) {
        return { success: false, error: 'This edition has no Starting XP.' };
      }
      updateData.starting_xp = startingXp;
      updateData.xp = xpAfterStartingXpChange(previousXp, previousStartingXp, startingXp);
    }

    // Archetype: reject illegal assigns; clear when subtypes invalidate the current one
    const previousArchetypeId: string | null = fighter.selected_archetype_id ?? null;
    let clearedArchetype = false;
    let archetypeIdForOverrides: string | null = null;

    const wantsExplicitClear =
      params.selected_archetype_id !== undefined && !params.selected_archetype_id;
    const wantsAssignableCheck =
      Boolean(params.selected_archetype_id) ||
      (params.selected_archetype_id === undefined &&
        params.fighter_subtypes !== undefined &&
        Boolean(previousArchetypeId));

    if (wantsExplicitClear) {
      updateData.selected_archetype_id = null;
      if (previousArchetypeId) clearedArchetype = true;
    } else if (wantsAssignableCheck) {
      const checkArchetypeAssignable = (archetypeId: string) =>
        assertArchetypeAssignable(supabase, {
          gangTypeId: gang.gang_type_id,
          fighterSubtypes: effectiveSubtypes,
          archetypeId,
          editionSlug,
        });

      if (params.selected_archetype_id) {
        const assignable = await checkArchetypeAssignable(params.selected_archetype_id);
        if (!assignable.ok) {
          // Same save also changed subtypes: drop the stale archetype instead of failing the edit
          if (params.fighter_subtypes !== undefined) {
            updateData.selected_archetype_id = null;
            if (previousArchetypeId) clearedArchetype = true;
          } else {
            return { success: false, error: assignable.error };
          }
        } else {
          updateData.selected_archetype_id = params.selected_archetype_id;
          if (params.selected_archetype_id !== previousArchetypeId) {
            archetypeIdForOverrides = params.selected_archetype_id;
          }
        }
      } else if (previousArchetypeId) {
        // Subtypes changed without an explicit archetype write — drop if no longer assignable
        const assignable = await checkArchetypeAssignable(previousArchetypeId);
        if (!assignable.ok) {
          updateData.selected_archetype_id = null;
          clearedArchetype = true;
        }
      }
    }

    // Skill-access overrides follow the persisted archetype (server-derived, not client-supplied)
    const archetypeSkillAccess = archetypeIdForOverrides && Array.isArray(archetype?.skill_access)
      ? mapArchetypeSkillAccessToOverrides(archetype.skill_access as { skill_type_id: string; access_level: string }[])
      : null;
    const hasStatAdjustments = !!params.stat_adjustments && Object.keys(params.stat_adjustments).length > 0;

    // The fighter, its archetype's skill access and its stat adjustments, together
    const written = await withUserWrite(user.id, async (tx) => {
      const [updatedFighter] = await tx
        .update(fighters)
        .set(updateData)
        .where(and(
          eq(fighters.id, params.fighter_id),
          // The new XP was computed from the values read above. Write only while they
          // still hold, so an XP award saved in the meantime is not overwritten.
          ...(changesStartingXp ? [
            fighter.xp == null ? isNull(fighters.xp) : eq(fighters.xp, fighter.xp),
            previousStartingXp == null ? isNull(fighters.starting_xp) : eq(fighters.starting_xp, previousStartingXp),
          ] : []),
        ))
        .returning({
          id: fighters.id,
          fighter_name: fighters.fighter_name,
          label: fighters.label,
          kills: fighters.kills,
          kill_count: fighters.kill_count,
          cost_adjustment: fighters.cost_adjustment,
          fighter_subtypes: fighters.fighter_subtypes,
          selected_archetype_id: fighters.selected_archetype_id,
          xp: fighters.xp,
          starting_xp: fighters.starting_xp,
        });
      if (!updatedFighter) return null;

      if (clearedArchetype || archetypeSkillAccess) {
        await tx.delete(fighterSkillAccessOverride).where(eq(fighterSkillAccessOverride.fighter_id, params.fighter_id));
      }
      if (archetypeSkillAccess && archetypeSkillAccess.length > 0) {
        await tx.insert(fighterSkillAccessOverride).values(archetypeSkillAccess.map((access) => ({
          fighter_id: params.fighter_id,
          skill_type_id: access.skill_type_id,
          access_level: access.access_level,
          user_id: gang.user_id,
        })));
      }

      // Stat adjustments are 'user' effects holding the typed values
      const statAdjustmentsAdded = hasStatAdjustments
        ? await insertStatAdjustments(tx, { fighterId: params.fighter_id, vehicleId: null, adjustments: params.stat_adjustments! })
        : 0;

      return { updatedFighter, statAdjustmentsAdded };
    });

    if (!written) {
      // No row matched: XP or Starting XP changed since the read
      if (changesStartingXp) {
        return {
          success: false,
          error: "This fighter's XP changed at the same time. Reload the page and try again.",
        };
      }
      throw new Error('Failed to update fighter');
    }
    const { updatedFighter, statAdjustmentsAdded } = written;
    const updatedFighterName = updatedFighter.fighter_name ?? '';

    // If cost_adjustment changed and fighter is active, update rating and wealth by delta
    let costAdjustmentDelta = 0;
    let costAdjustmentFinancialResult: GangFinancialUpdateResult | null = null;
    if (params.cost_adjustment !== undefined && wasActive) {
      costAdjustmentDelta = (params.cost_adjustment || 0) - previousAdjustment;
      if (costAdjustmentDelta !== 0) {
        costAdjustmentFinancialResult = await updateGangRatingSimple(supabase, gangId, costAdjustmentDelta);
      }
    }

    if (statAdjustmentsAdded > 0) {
      invalidateGang(gangId);
      invalidateGangOverview(gangId);
    }

    const renamed = updatedFighter.fighter_name !== fighter.fighter_name;

    // Log relevant fighter changes
    try {
      if (renamed) {
        await logFighterAction({
          gang_id: gangId,
          fighter_id: params.fighter_id,
          fighter_name: updatedFighterName,
          action_type: 'name_changed',
          old_value: fighter.fighter_name ?? '',
          user_id: user.id
        });
      }

      if (params.kills !== undefined && previousKills !== updatedFighter.kills) {
        await logFighterAction({
          gang_id: gangId,
          fighter_id: params.fighter_id,
          fighter_name: updatedFighterName,
          action_type: 'fighter_kills_changed',
          old_value: previousKills,
          new_value: updatedFighter.kills ?? 0,
          user_id: user.id
        });
      }

      if (params.kill_count !== undefined && previousKillCount !== updatedFighter.kill_count) {
        await logFighterAction({
          gang_id: gangId,
          fighter_id: params.fighter_id,
          fighter_name: updatedFighterName,
          action_type: 'fighter_kill_count_changed',
          old_value: previousKillCount,
          new_value: updatedFighter.kill_count ?? 0,
          user_id: user.id
        });
      }

      if (params.cost_adjustment !== undefined && costAdjustmentDelta !== 0) {
        await logFighterAction({
          gang_id: gangId,
          fighter_id: params.fighter_id,
          fighter_name: updatedFighterName,
          action_type: 'fighter_cost_adjusted',
          old_value: previousAdjustment,
          new_value: params.cost_adjustment,
          user_id: user.id,
          oldCredits: costAdjustmentFinancialResult?.oldValues?.credits,
          oldRating: costAdjustmentFinancialResult?.oldValues?.rating,
          oldWealth: costAdjustmentFinancialResult?.oldValues?.wealth,
          newCredits: costAdjustmentFinancialResult?.newValues?.credits,
          newRating: costAdjustmentFinancialResult?.newValues?.rating,
          newWealth: costAdjustmentFinancialResult?.newValues?.wealth
        });
      }

      if (changesStartingXp) {
        await logFighterAction({
          gang_id: gangId,
          fighter_id: params.fighter_id,
          fighter_name: updatedFighterName,
          action_type: 'fighter_starting_xp_changed',
          old_value: previousStartingXp ?? undefined,
          new_value: updatedFighter.starting_xp ?? undefined,
          old_xp: previousXp,
          new_xp: updatedFighter.xp ?? undefined,
          user_id: user.id
        });
      }
    } catch (logError) {
      console.error('Failed to log fighter details changes:', logError);
    }

    let archetypeSkillAccessWarning: string | undefined;
    const archetypeTouchedOverrides = clearedArchetype || Boolean(archetypeIdForOverrides);
    const isCustomGangType = Boolean(gang.custom_gang_type_id);
    const gangEdition = gangEditionSlug(gang);
    if (
      (params.fighter_subtypes !== undefined || archetypeTouchedOverrides) &&
      isVenatorGang(gangEdition, gang.gang_type, isCustomGangType)
    ) {
      try {
        await syncFighter(
          {
            fighterId: params.fighter_id,
            gangId,
            gangType: gang.gang_type,
            editionSlug: gangEdition,
            isCustomGangType,
            subtypes: effectiveSubtypes,
          },
          supabase,
        );
      } catch (err) {
        console.error('syncFighter failed after edit-fighter', err);
        archetypeSkillAccessWarning = 'Fighter updated but skill access save failed. Please try again via Customise Skill Set Access.';
      }
    }

    // Invalidate cache (already handles BASE_FIGHTER_BASIC and COMPOSITE_GANG_FIGHTERS_LIST)
    invalidateFighter(params.fighter_id, gangId);
    await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);

    // A renamed owner shows on its beasts' cards
    if (renamed) {
      const ownedBeasts = await db
        .select({ id: fighterExoticBeasts.fighter_pet_id })
        .from(fighterExoticBeasts)
        .where(eq(fighterExoticBeasts.fighter_owner_id, params.fighter_id));
      ownedBeasts.forEach((beast) => {
        if (beast.id) revalidateTag(TAGS.fighter(beast.id), { expire: 0 });
      });
    }

    return {
      success: true,
      warning: archetypeSkillAccessWarning,
      data: { 
        fighter: updatedFighter
      }
    };
  } catch (error) {
    console.error('Error updating fighter details:', error);
    return {
      success: false,
      error: clientErrorMessage(error, 'An unknown error occurred')
    };
  }
}
