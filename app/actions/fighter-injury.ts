'use server';

import { TAGS, invalidateGang, invalidateFighter } from '@/utils/cache-tags';
import { createClient } from '@/utils/supabase/server';
import { and, eq } from 'drizzle-orm';
import { clientErrorMessage, getAppDb, withUserWrite } from '@/utils/db/client';
import { fighterEffects, fighterEffectTypes, fighters } from '@/utils/db/schema';
import { insertFighterInjury, type InsertedEffect } from '@/utils/fighter-effect-inserts';

import { updateGangRatingSimple, updateGangFinancials } from '@/utils/gang-rating-and-wealth';
import { logFighterInjury, logFighterRecovery, logRolledFighterInjury } from './logs/gang-fighter-logs';
import { logFighterAction } from './logs/fighter-logs';
import { getAuthenticatedUser } from '@/utils/auth';

import { revalidateTag } from 'next/cache';
import type { GangLogActionResult } from './logs/gang-logs';
import { countsTowardRating, hasKilledStatusFlag } from '@/utils/fighter-status';
import { getFighterTotalCost } from '@/app/lib/shared/fighter-data';
import { gangEditionSlug } from '@/types/edition';
import { grantedSkillsFromEffect } from '@/utils/effect-modifiers';

export interface AddFighterInjuryParams {
  fighter_id: string;
  injury_type_id: string;
  send_to_recovery?: boolean;
  set_killed?: boolean;
  set_captured?: boolean;
  captured_by_gang_id?: string | null;
  target_equipment_id?: string;
  /**
   * Hatred (X) target for the Enmity lasting injuries — a gang, gang type or
   * fighter id. Which kind is expected comes from the effect type's declared
   * `hatred_target`; insertFighterInjury validates the id against it. Always optional:
   * skirmish play has no opponent to name.
   */
  hatred_target_id?: string | null;
}

export interface VerifyAndLogRolledFighterInjuryParams {
  fighter_id: string;
  injury_type_id: string;
  injury_table: string;
  dice_data: any;
}

export interface DeleteFighterInjuryParams {
  fighter_id: string;
  injury_id: string;
}

export interface InjuryResult {
  success: boolean;
  error?: string;
  injury?: InsertedEffect;
  recovery_status?: boolean;
  captured_status?: boolean;
  killed_status?: boolean;
  gang?: {
    id: string;
    credits: number;
    rating: number;
    wealth: number;
  };
}

export async function verifyAndLogRolledFighterInjury(params: VerifyAndLogRolledFighterInjuryParams
): Promise<GangLogActionResult> {
  try {
    await getAuthenticatedUser(await createClient());

    // Every signed-in user may read these tables, so they are read with no claims
    const db = getAppDb();
    const [[fighter], [fighterEffectType]] = await Promise.all([
      db.select({ gang_id: fighters.gang_id, fighter_name: fighters.fighter_name })
        .from(fighters)
        .where(eq(fighters.id, params.fighter_id)),
      db.select({ effect_name: fighterEffectTypes.effect_name })
        .from(fighterEffectTypes)
        .where(eq(fighterEffectTypes.id, params.injury_type_id)),
    ]);

    if (!fighter) {
      throw new Error('Fighter not found');
    }

    if (!fighterEffectType) {
      throw new Error('Injury not found!');
    }

    return await logRolledFighterInjury({
      gang_id: fighter.gang_id!,
      fighter_id: params.fighter_id,
      fighter_name: fighter.fighter_name!,
      injury_name: fighterEffectType.effect_name!,
      injury_table: params.injury_table,
      dice_data: params.dice_data
    });
  } catch (error) {
    console.error('Failed to log the injury roll:', error);
    return {
      success: false,
      error: clientErrorMessage(error, 'Unknown error occurred')
    };
  }
}

const FIGHTER_STATUS_COLUMNS = {
  gang_id: fighters.gang_id,
  fighter_name: fighters.fighter_name,
  killed: fighters.killed,
  retired: fighters.retired,
  enslaved: fighters.enslaved,
  captured: fighters.captured,
  recovery: fighters.recovery,
};

export async function addFighterInjury(
  params: AddFighterInjuryParams
): Promise<InjuryResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    // Every signed-in user may read these tables, so they are read with no claims.
    // The writes run as the user, so the RLS policies decide who may injure the fighter.
    const db = getAppDb();
    const [[fighter], [injuryType], [existingCaptured]] = await Promise.all([
      db.select(FIGHTER_STATUS_COLUMNS).from(fighters).where(eq(fighters.id, params.fighter_id)),
      db.select({ type_specific_data: fighterEffectTypes.type_specific_data })
        .from(fighterEffectTypes)
        .where(eq(fighterEffectTypes.id, params.injury_type_id)),
      params.set_captured
        ? db.select({ id: fighterEffects.id })
            .from(fighterEffects)
            .where(and(eq(fighterEffects.fighter_id, params.fighter_id), eq(fighterEffects.effect_name, 'Captured')))
            .limit(1)
        : [],
    ]);

    if (!fighter) {
      return { success: false, error: 'Fighter not found' };
    }

    if (existingCaptured) {
      return { success: false, error: 'Fighter already has the Captured lasting injury' };
    }

    if (!injuryType) {
      return { success: false, error: 'Injury type not found' };
    }

    const gangId = fighter.gang_id!;
    const shouldSetKilled = !!params.set_killed || hasKilledStatusFlag(injuryType.type_specific_data || {});

    let preInjuryCost = 0;
    if (shouldSetKilled && !fighter.killed && countsTowardRating(fighter)) {
      try {
        preInjuryCost = await getFighterTotalCost(params.fighter_id);
      } catch (e) {
        console.error('Failed to compute pre-injury fighter total cost for killed injury rating adjustment:', e);
      }
    }

    const statusUpdates: { recovery?: boolean; killed?: boolean; captured?: boolean; captured_by_gang_id?: string | null } = {};
    if (params.send_to_recovery) statusUpdates.recovery = true;
    if (shouldSetKilled) {
      statusUpdates.killed = true;
      statusUpdates.recovery = false;
    }
    if (params.set_captured) {
      statusUpdates.captured = true;
      statusUpdates.captured_by_gang_id = params.captured_by_gang_id ?? null;
      statusUpdates.recovery = false;
    }

    // The injury and the status it sets are saved together
    let injury: InsertedEffect;
    try {
      injury = await withUserWrite(user.id, async (tx) => {
        const added = await insertFighterInjury(tx, {
          fighterId: params.fighter_id,
          injuryTypeId: params.injury_type_id,
          targetEquipmentId: params.target_equipment_id || null,
          hatredTargetId: params.hatred_target_id?.trim() || null,
        });
        if (Object.keys(statusUpdates).length > 0) {
          await tx.update(fighters).set(statusUpdates).where(eq(fighters.id, params.fighter_id));
        }
        return added;
      });
    } catch (error) {
      console.error('Database error:', error);
      return { success: false, error: clientErrorMessage(error, 'Failed to add injury') };
    }

    // A fatal injury's credits_increase is not added: the fighter's whole cost leaves the rating
    const delta = ((injury.type_specific_data as any)?.credits_increase || 0) as number;
    if (delta && !shouldSetKilled) {
      await updateGangRatingSimple(supabase, gangId, delta);
    }

    let killedFinancialResult = null;
    // Use pre-write cost to avoid stale unstable_cache reads within this request.
    if (shouldSetKilled && !fighter.killed && countsTowardRating(fighter) && preInjuryCost !== 0) {
      killedFinancialResult = await updateGangRatingSimple(supabase, gangId, -preInjuryCost);
    }

    if (fighter.fighter_name) {
      await logFighterInjury({
        gang_id: gangId,
        fighter_id: params.fighter_id,
        fighter_name: fighter.fighter_name,
        injury_name: injury.effect_name
      });

      if (shouldSetKilled && !fighter.killed) {
        await logFighterAction({
          gang_id: gangId,
          fighter_id: params.fighter_id,
          fighter_name: fighter.fighter_name,
          action_type: 'fighter_killed',
          oldCredits: killedFinancialResult?.oldValues?.credits,
          oldRating: killedFinancialResult?.oldValues?.rating,
          oldWealth: killedFinancialResult?.oldValues?.wealth,
          newCredits: killedFinancialResult?.newValues?.credits,
          newRating: killedFinancialResult?.newValues?.rating,
          newWealth: killedFinancialResult?.newValues?.wealth
        });
      }
    }

    // Invalidate fighter cache
    invalidateFighter(params.fighter_id, gangId);

    // The capturing gang's pages show this fighter as captured
    if (params.set_captured && params.captured_by_gang_id) {
      invalidateGang(params.captured_by_gang_id);
    }

    // If injury grants skills, invalidate skills cache
    if (grantedSkillsFromEffect(injury).length > 0) {
      revalidateTag(TAGS.fighter(params.fighter_id), { expire: 0 });
    }

    return {
      success: true,
      injury,
      recovery_status: statusUpdates.recovery,
      captured_status: statusUpdates.captured,
      killed_status: statusUpdates.killed,
      gang: killedFinancialResult?.newValues
        ? {
            id: gangId,
            credits: killedFinancialResult.newValues.credits,
            rating: killedFinancialResult.newValues.rating,
            wealth: killedFinancialResult.newValues.wealth
          }
        : undefined
    };

  } catch (error) {
    console.error('Error adding fighter injury:', error);
    return {
      success: false,
      error: clientErrorMessage(error, 'Unknown error occurred')
    };
  }
}

export async function deleteFighterInjury(
  params: DeleteFighterInjuryParams
): Promise<InjuryResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    // Every signed-in user may read these tables, so they are read with no claims.
    // The writes run as the user, so the RLS policies decide who may remove the injury.
    const db = getAppDb();
    const [[fighter], [injury]] = await Promise.all([
      db.select(FIGHTER_STATUS_COLUMNS).from(fighters).where(eq(fighters.id, params.fighter_id)),
      db.select({ fighter_id: fighterEffects.fighter_id, effect_name: fighterEffects.effect_name, type_specific_data: fighterEffects.type_specific_data })
        .from(fighterEffects)
        .where(eq(fighterEffects.id, params.injury_id)),
    ]);

    if (!fighter) {
      return { success: false, error: 'Fighter not found' };
    }

    if (!injury || injury.fighter_id !== params.fighter_id) {
      return { success: false, error: 'Injury not found or does not belong to this fighter' };
    }

    const gangId = fighter.gang_id!;
    const removedKilledStatusEffect = hasKilledStatusFlag(injury.type_specific_data);
    const willBeActiveAfterResurrection = countsTowardRating({ ...fighter, killed: false });
    let preDeletionCost = 0;

    if (removedKilledStatusEffect && fighter.killed && willBeActiveAfterResurrection) {
      try {
        preDeletionCost = await getFighterTotalCost(params.fighter_id);
      } catch (e) {
        console.error('Failed to compute pre-deletion fighter total cost for killed injury removal rating adjustment:', e);
      }
    }

    // Deleting the injury cascades its modifiers and granted skills. The fighter
    // comes back to life with its last killed-status effect.
    let resurrected: boolean;
    try {
      resurrected = await withUserWrite(user.id, async (tx) => {
        await tx.delete(fighterEffects).where(eq(fighterEffects.id, params.injury_id));
        if (!removedKilledStatusEffect || !fighter.killed) return false;

        const remainingEffects = await tx
          .select({ type_specific_data: fighterEffects.type_specific_data })
          .from(fighterEffects)
          .where(eq(fighterEffects.fighter_id, params.fighter_id));
        if (remainingEffects.some(effect => hasKilledStatusFlag(effect.type_specific_data))) return false;

        await tx.update(fighters)
          .set({ killed: false, updated_at: new Date().toISOString() })
          .where(eq(fighters.id, params.fighter_id));
        return true;
      });
    } catch (error) {
      console.error('Database error:', error);
      return { success: false, error: clientErrorMessage(error, 'Failed to delete injury') };
    }

    // Decrease rating by injury credits_increase if present.
    // Fatal injuries skip applying credits_increase when added, so do not reverse it on removal.
    const creditsIncrease = ((injury.type_specific_data as any)?.credits_increase || 0) as number;
    if (creditsIncrease && !removedKilledStatusEffect) {
      await updateGangRatingSimple(supabase, gangId, -creditsIncrease);
    }

    let resurrectedFinancialResult = null;
    const resurrectedRatingDelta = resurrected && !countsTowardRating(fighter) && willBeActiveAfterResurrection
      ? preDeletionCost - creditsIncrease
      : 0;
    if (resurrectedRatingDelta !== 0) {
      resurrectedFinancialResult = await updateGangRatingSimple(supabase, gangId, resurrectedRatingDelta);
    }

    // Log the injury removal as recovery
    if (fighter.fighter_name) {
      await logFighterRecovery({
        gang_id: gangId,
        fighter_id: params.fighter_id,
        fighter_name: fighter.fighter_name,
        recovery_type: 'injury_removed',
        recovered_from: injury.effect_name!
      });

      if (resurrected) {
        await logFighterAction({
          gang_id: gangId,
          fighter_id: params.fighter_id,
          fighter_name: fighter.fighter_name,
          action_type: 'fighter_resurrected',
          oldCredits: resurrectedFinancialResult?.oldValues?.credits,
          oldRating: resurrectedFinancialResult?.oldValues?.rating,
          oldWealth: resurrectedFinancialResult?.oldValues?.wealth,
          newCredits: resurrectedFinancialResult?.newValues?.credits,
          newRating: resurrectedFinancialResult?.newValues?.rating,
          newWealth: resurrectedFinancialResult?.newValues?.wealth
        });
      }
    }

    // Invalidate fighter cache (granted skills are in it too)
    invalidateFighter(params.fighter_id, gangId);

    return {
      success: true,
      killed_status: resurrected ? false : undefined,
      gang: resurrectedFinancialResult?.newValues
        ? {
            id: gangId,
            credits: resurrectedFinancialResult.newValues.credits,
            rating: resurrectedFinancialResult.newValues.rating,
            wealth: resurrectedFinancialResult.newValues.wealth
          }
        : undefined
    };

  } catch (error) {
    console.error('Error deleting fighter injury:', error);
    return {
      success: false,
      error: clientErrorMessage(error, 'Unknown error occurred')
    };
  }
}

export interface ClearRigGlitchesDowntimeResult {
  success: boolean;
  clearedCount: number;
  creditCost: number;
  killedStatus?: boolean;
  gangFinancials?: { credits: number; rating: number; wealth: number };
  error?: string;
}

export async function clearRigGlitchesDowntime(params: {
  fighter_id: string;
  glitch_ids: string[];
  credit_cost: number;
}): Promise<ClearRigGlitchesDowntimeResult> {
  try {
    const supabase = await createClient();
    await getAuthenticatedUser(supabase);

    if (params.glitch_ids.length === 0) {
      return { success: false, clearedCount: 0, creditCost: params.credit_cost, error: 'No glitches to clear' };
    }

    if (params.credit_cost < 0) {
      return { success: false, clearedCount: 0, creditCost: params.credit_cost, error: 'Credit cost cannot be negative' };
    }

    // Every signed-in user may read these tables, so they are read with no claims
    const db = getAppDb();
    const fighter = await db.query.fighters.findFirst({
      columns: { gang_id: true, fighter_name: true },
      where: (row, { eq }) => eq(row.id, params.fighter_id),
      with: {
        gang: {
          columns: { credits: true },
          with: {
            gang_types: { columns: {}, with: { editions: { columns: { slug: true } } } },
            custom_gang_type: { columns: {}, with: { editions: { columns: { slug: true } } } },
          },
        },
      },
    });

    if (!fighter) {
      return { success: false, clearedCount: 0, creditCost: params.credit_cost, error: 'Fighter not found' };
    }

    const gang = fighter.gang;
    if (!gang || (gang.credits ?? 0) < params.credit_cost) {
      return { success: false, clearedCount: 0, creditCost: params.credit_cost, error: 'Insufficient credits' };
    }

    let deletedCount = 0;
    let killedStatus: boolean | undefined;

    for (const injuryId of params.glitch_ids) {
      const result = await deleteFighterInjury({ fighter_id: params.fighter_id, injury_id: injuryId });
      if (!result.success) throw new Error(result.error || 'Failed to delete glitch');
      if (result.killed_status !== undefined) killedStatus = result.killed_status;
      deletedCount++;
    }

    const financialResult = await updateGangFinancials(supabase, {
      gangId: fighter.gang_id!,
      creditsDelta: -params.credit_cost,
    });

    if (!financialResult.success) throw new Error(financialResult.error || 'Failed to deduct credits');

    await logFighterAction({
      gang_id: fighter.gang_id!,
      fighter_id: params.fighter_id,
      fighter_name: fighter.fighter_name ?? '',
      action_type: 'rig_glitches_cleared_downtime',
      old_value: deletedCount,
      edition_slug: gangEditionSlug(gang),
      oldCredits: financialResult.oldValues?.credits,
      oldRating:  financialResult.oldValues?.rating,
      oldWealth:  financialResult.oldValues?.wealth,
      newCredits: financialResult.newValues?.credits,
      newRating:  financialResult.newValues?.rating,
      newWealth:  financialResult.newValues?.wealth,
    });

    return {
      success: true,
      clearedCount: deletedCount,
      creditCost: params.credit_cost,
      killedStatus,
      gangFinancials: financialResult.newValues,
    };
  } catch (error) {
    console.error('Error clearing rig glitches via downtime:', error);
    return { success: false, clearedCount: 0, creditCost: params.credit_cost, error: error instanceof Error ? error.message : 'Failed to clear rig glitches' };
  }
}
