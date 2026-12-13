'use server';

import { invalidateFighter } from '@/utils/cache-tags';
import { createClient } from '@/utils/supabase/server';
import { and, count, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { clientErrorMessage, getAppDb, withUserWrite, type AppDb } from '@/utils/db/client';
import {
  customSkills,
  fighterDefaults,
  fighterEffects,
  fighterEffectTypes,
  fighterEquipment,
  fighterExoticBeasts,
  fighters,
  fighterSkills,
  skills,
  skillTypes,
} from '@/utils/db/schema';
import { insertEffectFromType, insertEffectsFromTypes, readEffectType, readEffectTypes } from '@/utils/fighter-effect-inserts';

import { getAuthenticatedUser } from '@/utils/auth';
import { updateGangRatingSimple, updateGangFinancials } from '@/utils/gang-rating-and-wealth';
import { countsTowardRating } from '@/utils/fighter-status';
import {
  gangEditionSlug,
  hasChampionLeaderTypePromotion,
  hasCumulativeXp,
  hasGangerChampionKeepTypePromotion,
  hasProspectSpecialisationPromotion,
  hasSharedAdvancementTable,
} from '@/types/edition';
import {
  N26_CHAMPION_PROMOTION_SKILL_ID,
  N26_CHAMPION_PROMOTION_SKILL_NAME,
  N26_OUTCAST_LEADER_PET_STARTING_XP,
  N26_OUTCAST_LEADER_STARTING_XP,
  N26_PROSPECT_PROMOTION_CREDITS,
  buildN26ChampionLeaderPromotionSubtypes,
  canPromoteToN26OutcastLeader,
  buildN26GangerChampionDemotionSubtypes,
  buildN26GangerChampionPromotionSubtypes,
  buildN26ProspectDemotionSubtypes,
  buildN26ProspectPromotionSubtypes,
  getN26ProspectSpecialisation,
  isN26GangerChampionPromotionSkillGrant,
  isN26ProspectPromotionSkillBlockedByHigherRank,
  isN26ProspectPromotionUndoCandidate,
} from '@/utils/keepTypePromotionN26';

import { 
  logCharacteristicAdvancement, 
  logSkillAdvancement, 
  logSkillAdvancementDeletion,
  logRolledGangerAdvancement,
  logRolledSkillAdvancement
} from './logs/gang-fighter-logs';
import { logEquipmentAction } from './logs/equipment-logs';
import { logFighterAction } from './logs/fighter-logs';
import type { GangLogActionResult } from './logs/gang-logs';
import { updateFighterDetails } from './edit-fighter';
import { invalidateBeastOwnerCache } from '@/utils/exotic-beasts';
import type { EquipmentGrants } from '@/types/equipment';
import { formatFighterSubtypeDisplay } from '@/utils/fighterSubtypeDisplay';
import { isLegendaryNameSkillSet } from '@/utils/skillSetRank';


// Every signed-in user may read these tables, so they are read with no claims.
// The writes run as the user, so the tables' RLS policies decide who may make them.

const EDITION_SLUG = { columns: {}, with: { editions: { columns: { slug: true } } } } as const;

// A fighter's gang owner and type, and its edition via the gang's (custom) gang type.
const GANG_EDITION = {
  columns: { user_id: true, gang_type_id: true },
  with: { gang_types: EDITION_SLUG, custom_gang_type: EDITION_SLUG },
} as const;

// Whether an Advancement costs XP is edition-specific, so every action that
// touches a fighter's XP balance loads the edition alongside the fighter.
const FIGHTER_XP_COLUMNS = {
  id: true, gang_id: true, xp: true, free_skill: true, fighter_name: true,
  killed: true, retired: true, enslaved: true, captured: true, fighter_pet_id: true,
} as const;

// The roll loggers need the edition too, but none of the XP balance.
function readRollLoggerFighter(fighterId: string) {
  return getAppDb().query.fighters.findFirst({
    columns: { gang_id: true, fighter_name: true, fighter_subtypes: true },
    where: (row, { eq }) => eq(row.id, fighterId),
    with: { gang: GANG_EDITION },
  });
}
/**
 * Whether the fighter may take another Advancement right now.
 *
 * N23 buys Advancements with XP and so can be short of it. N26 earns them by
 * rank, and that rank is not enforced: groups decide between themselves when a
 * model may advance, and the app records the decision rather than refusing it.
 * Returns an error message, or null when the Advancement may proceed.
 */
function advancementBlockedReason(
  fighter: any,
  spendsXp: boolean,
  xpCost: number,
): string | null {
  return spendsXp && fighter.xp < xpCost ? 'Insufficient XP' : null;
}

// Type for power boost type_specific_data
interface PowerBoostTypeData {
  kill_cost?: number;
  credits_increase?: number;
}

// Types for advancement operations
export interface AddCharacteristicAdvancementParams {
  fighter_id: string;
  fighter_effect_type_id: string;
  xp_cost: number;
  credits_increase: number;
}

export interface AddSkillAdvancementParams {
  fighter_id: string;
  skill_id?: string;
  custom_skill_id?: string;
  xp_cost: number;
  /** Added to gang rating. When is_advance is false (direct purchase), also deducted from gang stash. */
  credits_increase: number;
  is_advance?: boolean;
}

/**
 * Server-only options for {@link addSkillAdvancementInternal}. Never expose on
 * the exported `addSkillAdvancement` action params — clients must not set these.
 */
type AddSkillAdvancementInternalOptions = {
  /**
   * When true with is_advance false: increase rating without deducting stash,
   * and do not clear free_skill. Used for N26 keep-type promotion grants.
   */
  ratingOnly?: boolean;
};

export interface PromotionWithSkillAdvancementParams {
  fighter_id: string;
  /** Omit both for a promotion without a skill Advancement (the Promote modal). */
  skill_id?: string;
  custom_skill_id?: string;
  xp_cost: number;
  credits_increase: number;
  promotion: {
    fighter_type: string;
    fighter_type_id: string;
    fighter_subtypes: string[];
    special_rules: string[];
    fighter_specialisation?: string | null;
    fighter_specialisation_id?: string | null;
  };
}

export interface N26ProspectPromotionParams {
  fighter_id: string;
  fighter_specialisation_id: string;
  special_rules?: string[];
}

export interface N26GangerChampionPromotionParams {
  fighter_id: string;
  special_rules?: string[];
}

export interface N26ChampionLeaderPromotionParams {
  fighter_id: string;
  fighter_type_id: string;
  special_rules?: string[];
}

export interface N26OutcastLeaderPromotionParams {
  fighter_id: string;
  special_rules?: string[];
}

export interface DeleteAdvancementParams {
  fighter_id: string;
  advancement_id: string;
  advancement_type: 'skill' | 'characteristic';
}

export interface AdvancementResult {
  success: boolean;
  error?: string;
  /** Partial-success note (e.g. promoted, but a pet's Starting XP was not set) */
  warning?: string;
  fighter?: {
    id: string;
    xp: number;
    starting_xp?: number | null;
  };
  advancement?: {
    credits_increase: number;
    /** fighter_skills.id when a skill was inserted */
    id?: string;
  };
  remaining_xp?: number;
  /**
   * When deleting an N26 keep-type promotion skill, the demoted fighter details
   * so the client can patch local state without a full reload.
   */
  fighter_details?: {
    fighter_subtypes: string[];
    fighter_specialisation: string | null;
    fighter_specialisation_id: string | null;
    special_rules: string[];
    promoted_from_prospect?: boolean;
  };
  /** False when rating changed without a stash refund (e.g. Prospect promotion undo). */
  refund_stash?: boolean;
  effect?: {
    id: string;
    effect_name: string;
    type_specific_data: any;
    created_at: string;
    fighter_effect_modifiers: Array<{
      id: string;
      fighter_effect_id: string;
      stat_name: string;
      numeric_value: number;
    }>;
  } | null;
}


export async function addCharacteristicAdvancement(
  params: AddCharacteristicAdvancementParams
): Promise<AdvancementResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const db = getAppDb();
    const [fighter, effectType, [{ existing }]] = await Promise.all([
      db.query.fighters.findFirst({
        columns: FIGHTER_XP_COLUMNS,
        where: (row, { eq }) => eq(row.id, params.fighter_id),
        with: { gang: GANG_EDITION },
      }),
      readEffectType(db, params.fighter_effect_type_id),
      db
        .select({ existing: count() })
        .from(fighterEffects)
        .where(and(eq(fighterEffects.fighter_id, params.fighter_id), eq(fighterEffects.fighter_effect_type_id, params.fighter_effect_type_id))),
    ]);

    if (!fighter?.gang_id) {
      return { success: false, error: 'Fighter not found' };
    }
    const gangId = fighter.gang_id;
    const fighterXp = fighter.xp ?? 0;

    // N26 earns Advancements by reaching a rank rather than buying them, so its
    // XP total only ever grows and there is nothing to afford.
    const spendsXp = !hasCumulativeXp(gangEditionSlug(fighter.gang));

    const blockedReason = advancementBlockedReason({ xp: fighterXp }, spendsXp, params.xp_cost);
    if (blockedReason) {
      return { success: false, error: blockedReason };
    }

    // The advancement as an effect, with only this
    // characteristic's modifier, and the XP it costs, together
    const statName = (effectType.effect_name ?? '').toLowerCase().replace(/ /g, '_');
    const { insertedEffect, updatedFighter } = await withUserWrite(user.id, async (tx) => {
      const insertedEffect = await insertEffectFromType(tx, {
        effectType,
        fighterId: params.fighter_id,
        vehicleId: null,
        typeSpecificData: {
          ...(effectType.type_specific_data as object | null),
          times_increased: existing + 1,
          xp_cost: params.xp_cost,
          credits_increase: params.credits_increase,
        },
        modifiers: (defaults) => {
          const modifiers = defaults.filter((modifier) => modifier.stat_name === statName);
          if (modifiers.length === 0) throw new Error('Modifier template not found');
          return modifiers;
        },
      });

      // Characteristics come from the effect's modifier; only the XP changes here
      const [updatedFighter] = await tx
        .update(fighters)
        .set({ xp: spendsXp ? fighterXp - params.xp_cost : fighterXp, updated_at: new Date().toISOString() })
        .where(eq(fighters.id, params.fighter_id))
        .returning({ id: fighters.id, xp: fighters.xp });
      if (!updatedFighter) throw new Error('Failed to update fighter XP');

      return { insertedEffect, updatedFighter: { id: updatedFighter.id, xp: updatedFighter.xp ?? 0 } };
    });

    // Update gang rating and wealth (+credits_increase) — only for active fighters
    if (countsTowardRating(fighter)) {
      await updateGangRatingSimple(supabase, gangId, params.credits_increase || 0);
    }

    invalidateFighter(params.fighter_id, gangId);
    // If this is a beast fighter, also invalidate owner's cache
    await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);

    await logCharacteristicAdvancement({
      gang_id: gangId,
      fighter_id: params.fighter_id,
      fighter_name: fighter.fighter_name ?? '',
      characteristic_name: effectType.effect_name ?? '',
      xp_cost: params.xp_cost,
      credits_increase: params.credits_increase,
      remaining_xp: updatedFighter.xp,
      include_gang_rating: true,
      spends_xp: spendsXp
    });

    return {
      success: true,
      fighter: updatedFighter,
      advancement: {
        credits_increase: params.credits_increase
      },
      remaining_xp: updatedFighter.xp,
      effect: insertedEffect
    };

  } catch (error) {
    console.error('Error adding characteristic advancement:', error);
    return { 
      success: false, 
      error: clientErrorMessage(error, 'Unknown error occurred') 
    };
  }
}

export async function addSkillAdvancement(
  params: AddSkillAdvancementParams
): Promise<AdvancementResult> {
  return addSkillAdvancementInternal(params);
}

/**
 * Internal skill grant. Accepts server-only options that must never be part of
 * the exported action's public params (clients can invent any field on the
 * exported action).
 */
async function addSkillAdvancementInternal(
  params: AddSkillAdvancementParams & AddSkillAdvancementInternalOptions
): Promise<AdvancementResult> {
  try {
    if (!params.skill_id && !params.custom_skill_id) {
      return { success: false, error: 'Either skill_id or custom_skill_id must be provided' };
    }

    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    // Effect types the skill comes with, linked by its id
    const linkKey = params.skill_id ? 'skill_id' : 'custom_skill_id';
    const linkedSkillId = params.skill_id || params.custom_skill_id;

    const db = getAppDb();
    const [fighter, skill, customSkill, linkedEffectTypes] = await Promise.all([
      db.query.fighters.findFirst({
        columns: FIGHTER_XP_COLUMNS,
        where: (row, { eq }) => eq(row.id, params.fighter_id),
        with: { gang: { ...GANG_EDITION, columns: { ...GANG_EDITION.columns, credits: true } } },
      }),
      params.skill_id
        ? db.query.skills.findFirst({
            columns: { name: true, grants_equipment: true },
            where: (row, { eq }) => eq(row.id, params.skill_id!),
            with: { skill_type: { columns: { name: true } } },
          })
        : undefined,
      params.custom_skill_id
        ? db.query.customSkills.findFirst({
            columns: { skill_name: true },
            where: (row, { eq }) => eq(row.id, params.custom_skill_id!),
          })
        : undefined,
      readEffectTypes(db, sql`${fighterEffectTypes.type_specific_data}->>${linkKey} = ${linkedSkillId}`)
        .then((types) => types.filter((effectType) => effectType.fighter_effect_category?.category_name === 'skills')),
    ]);

    if (!fighter?.gang_id || !fighter.gang?.user_id) {
      return { success: false, error: 'Fighter not found' };
    }
    const gangId = fighter.gang_id;
    const fighterXp = fighter.xp ?? 0;
    const editionSlug = gangEditionSlug(fighter.gang);

    // N26 earns Advancements by reaching a rank rather than buying them, so its
    // XP total only ever grows and there is nothing to afford.
    const spendsXp = !hasCumulativeXp(editionSlug);

    const blockedReason = advancementBlockedReason({ xp: fighterXp }, spendsXp, params.xp_cost);
    if (blockedReason) {
      return { success: false, error: blockedReason };
    }

    const isAdvance = params.is_advance ?? true;
    // N26 Legendary Names are never the free starting skill, and their credits go on the fighter's worth, not the stash.
    const isLegendaryName = !isAdvance && isLegendaryNameSkillSet(skill?.skill_type?.name ?? '', editionSlug);
    const ratingOnly = Boolean(params.ratingOnly) || (isLegendaryName && params.credits_increase > 0);
    const creditsIncrease = params.credits_increase || 0;
    // A starting skill bought directly is paid from the stash
    const paidFromStash = creditsIncrease > 0 && !isAdvance && !ratingOnly;
    if (paidFromStash && (fighter.gang.credits ?? 0) < creditsIncrease) {
      return { success: false, error: 'Insufficient gang credits' };
    }

    // Granted equipment is free and linked to the skill (fighter_skill_id), so
    // deleting the skill deletes it. Only fixed grants: nothing to choose here.
    const grantsConfig = skill?.grants_equipment as EquipmentGrants | null | undefined;
    const grantOptions = grantsConfig?.selection_type === 'fixed' ? grantsConfig.options : [];
    const grantableItems = grantOptions.length > 0
      ? await db.query.equipment.findMany({
          columns: { id: true, equipment_name: true, cost: true },
          where: (row, { inArray }) => inArray(row.id, grantOptions.map((option) => option.equipment_id)),
        })
      : [];
    // One item per option, so an item listed twice is granted twice
    const grantedItems = grantOptions.flatMap((option) => grantableItems.find((item) => item.id === option.equipment_id) ?? []);

    // Owned by the gang owner, whoever adds it (e.g. an arbitrator)
    const gangOwnerId = fighter.gang.user_id;

    // The skill, its effects and gear, and the fighter's XP, together
    const { skillId, updatedFighter } = await withUserWrite(user.id, async (tx) => {
      const [insertedSkill] = await tx.insert(fighterSkills).values({
        fighter_id: params.fighter_id,
        credits_increase: params.credits_increase,
        xp_cost: params.xp_cost,
        is_advance: isAdvance,
        user_id: gangOwnerId,
        updated_at: new Date().toISOString(),
        skill_id: params.skill_id || null,
        custom_skill_id: params.custom_skill_id || null,
      }).returning({ id: fighterSkills.id });

      const [, [updatedFighter]] = await Promise.all([
        insertEffectsFromTypes(tx, linkedEffectTypes.map((effectType) => ({
          effectType,
          fighterId: params.fighter_id,
          vehicleId: null,
          fighterSkillId: insertedSkill.id,
        }))),
        // Set free_skill to false only for a starting skill (is_advance: false) while the
        // fighter is missing one; Advancements are bought with XP. ratingOnly grants
        // (N26 Prospect promotion) and Legendary Names also leave free_skill alone.
        tx
          .update(fighters)
          .set({
            xp: spendsXp ? fighterXp - params.xp_cost : fighterXp,
            ...(!isAdvance && !params.ratingOnly && !isLegendaryName && fighter.free_skill && { free_skill: false }),
            updated_at: new Date().toISOString(),
          })
          .where(eq(fighters.id, params.fighter_id))
          .returning({ id: fighters.id, xp: fighters.xp, free_skill: fighters.free_skill }),
        grantedItems.length > 0 && tx.insert(fighterEquipment).values(grantedItems.map((item) => ({
          gang_id: gangId,
          fighter_id: params.fighter_id,
          equipment_id: item.id,
          original_cost: item.cost,
          purchase_cost: 0,
          fighter_skill_id: insertedSkill.id,
          user_id: gangOwnerId,
        }))),
      ]);
      if (!updatedFighter) throw new Error('Failed to update fighter');

      return { skillId: insertedSkill.id, updatedFighter: { ...updatedFighter, xp: updatedFighter.xp ?? 0 } };
    });

    // Update gang rating and wealth. We capture the before/after snapshots so the
    // gang log can render a "Gang Rating: A → B | Wealth: C → D" line.
    let financialsBefore: { rating: number; wealth: number } | undefined;
    let financialsAfter: { rating: number; wealth: number } | undefined;
    if (creditsIncrease > 0 && (paidFromStash || countsTowardRating(fighter))) {
      // An Advancement or rating-only grant only increases rating; a starting skill
      // bought directly is also deducted from the stash
      const result = await updateGangFinancials(supabase, {
        gangId,
        ratingDelta: countsTowardRating(fighter) ? creditsIncrease : 0,
        creditsDelta: paidFromStash ? -creditsIncrease : 0
      });
      if (result.oldValues && result.newValues) {
        financialsBefore = { rating: result.oldValues.rating, wealth: result.oldValues.wealth };
        financialsAfter = { rating: result.newValues.rating, wealth: result.newValues.wealth };
      }
    }

    invalidateFighter(params.fighter_id, gangId);
    // If this is a beast fighter, also invalidate owner's cache
    await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);

    await logSkillAdvancement({
      gang_id: gangId,
      fighter_id: params.fighter_id,
      fighter_name: fighter.fighter_name ?? '',
      skill_name: skill?.name || customSkill?.skill_name || 'Unknown Skill',
      xp_cost: params.xp_cost,
      credits_increase: params.credits_increase,
      remaining_xp: updatedFighter.xp,
      is_advance: isAdvance,
      spends_xp: spendsXp,
      ...(financialsBefore && financialsAfter
        ? { gang_financials_before: financialsBefore, gang_financials_after: financialsAfter }
        : {}),
      ...(paidFromStash ? { credits_deducted: creditsIncrease } : {})
    });

    for (const item of grantedItems) {
      await logEquipmentAction({
        gang_id: gangId,
        fighter_id: params.fighter_id,
        equipment_name: item.equipment_name ?? '',
        purchase_cost: 0,
        action_type: 'granted',
        user_id: user.id
      });
    }

    return {
      success: true,
      fighter: updatedFighter,
      advancement: {
        credits_increase: params.credits_increase,
        id: skillId,
      },
      remaining_xp: updatedFighter.xp
    };

  } catch (error) {
    console.error('Error adding skill advancement:', error);
    return { 
      success: false, 
      error: clientErrorMessage(error, 'Unknown error occurred') 
    };
  }
}

const PROMOTION_FIGHTER_COLUMNS = {
  id: true, gang_id: true, fighter_name: true,
  fighter_subtypes: true, fighter_type: true, fighter_type_id: true,
  fighter_specialisation: true, fighter_specialisation_id: true, special_rules: true,
} as const;

function readPromotionFighter(fighterId: string) {
  return getAppDb().query.fighters.findFirst({
    columns: PROMOTION_FIGHTER_COLUMNS,
    where: (row, { eq }) => eq(row.id, fighterId),
    with: { gang: GANG_EDITION },
  });
}

type KeepTypePromotionFighterSnapshot = NonNullable<Awaited<ReturnType<typeof readPromotionFighter>>>;

/** Logs a finished promotion with what it changed. */
async function logFighterPromotion(
  before: KeepTypePromotionFighterSnapshot,
  after: { fighter_type: string | null; fighter_subtypes: string[]; fighter_specialisation?: string | null }
): Promise<void> {
  const editionSlug = gangEditionSlug(before.gang);
  const changes: string[] = [];
  if (after.fighter_type !== before.fighter_type) {
    changes.push(`Type: ${before.fighter_type ?? 'None'} → ${after.fighter_type ?? 'None'}`);
  }
  const subtypesBefore = formatFighterSubtypeDisplay(before.fighter_subtypes, editionSlug);
  const subtypesAfter = formatFighterSubtypeDisplay(after.fighter_subtypes, editionSlug);
  if (subtypesAfter !== subtypesBefore) {
    changes.push(`Subtypes: ${subtypesBefore} → ${subtypesAfter}`);
  }
  if ((after.fighter_specialisation ?? null) !== (before.fighter_specialisation ?? null)) {
    changes.push(`Specialisation: ${before.fighter_specialisation ?? 'None'} → ${after.fighter_specialisation ?? 'None'}`);
  }

  await logFighterAction({
    // Every fighter has a gang; the column is only nullable in the schema
    gang_id: before.gang_id!,
    fighter_id: before.id,
    fighter_name: before.fighter_name ?? '',
    action_type: 'fighter_promoted',
    promotion_changes: changes,
  });
}

/**
 * Promotes a fighter to a new fighter type, optionally adding a skill advancement
 * as one logical operation. If the skill step fails after promotion succeeds,
 * the fighter's subtype/type is reverted.
 */
export async function applyPromotionWithSkillAdvancement(
  params: PromotionWithSkillAdvancementParams
): Promise<AdvancementResult> {
  try {
    await getAuthenticatedUser(await createClient());
    const before = await readPromotionFighter(params.fighter_id);
    if (!before) {
      return { success: false, error: 'Fighter not found' };
    }

    const promotionResult = await updateFighterDetails({
      fighter_id: params.fighter_id,
      fighter_subtypes: params.promotion.fighter_subtypes,
      fighter_type: params.promotion.fighter_type,
      fighter_type_id: params.promotion.fighter_type_id,
      fighter_specialisation: params.promotion.fighter_specialisation ?? null,
      fighter_specialisation_id: params.promotion.fighter_specialisation_id ?? null,
      special_rules: params.promotion.special_rules
    });

    if (!promotionResult.success) {
      return { success: false, error: promotionResult.error || 'Failed to promote fighter' };
    }

    if (!params.skill_id && !params.custom_skill_id) {
      await logFighterPromotion(before, params.promotion);
      return { success: true };
    }

    const skillResult = await addSkillAdvancement({
      fighter_id: params.fighter_id,
      skill_id: params.skill_id,
      custom_skill_id: params.custom_skill_id,
      xp_cost: params.xp_cost,
      credits_increase: params.credits_increase,
      is_advance: true
    });

    if (!skillResult.success) {
      const revertResult = await updateFighterDetails({
        fighter_id: params.fighter_id,
        fighter_subtypes: before.fighter_subtypes ?? undefined,
        fighter_type: before.fighter_type ?? undefined,
        fighter_type_id: before.fighter_type_id ?? undefined,
        fighter_specialisation: before.fighter_specialisation ?? null,
        fighter_specialisation_id: before.fighter_specialisation_id ?? null,
        special_rules: before.special_rules ?? []
      });

      if (!revertResult.success) {
        return {
          success: false,
          error: `${skillResult.error}. Promotion could not be reverted automatically — please check this fighter's subtype and type in Edit Fighter.`
        };
      }

      return { success: false, error: skillResult.error || 'Failed to add skill' };
    }

    await logFighterPromotion(before, params.promotion);

    return skillResult;
  } catch (error) {
    console.error('Error applying promotion with skill advancement:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    };
  }
}

/** Resolve a catalog skill by preferred id, falling back to unique name match. */
async function resolveCatalogSkillId(
  db: AppDb,
  preferredSkillId: string,
  skillName: string
): Promise<{ skillId: string } | { error: string }> {
  const rows = await db
    .select({ id: skills.id, name: skills.name })
    .from(skills)
    .where(or(eq(skills.id, preferredSkillId), eq(skills.name, skillName)));

  if (rows.some((row) => row.id === preferredSkillId && row.name === skillName)) {
    return { skillId: preferredSkillId };
  }
  const skillsByName = rows.filter((row) => row.name === skillName);
  if (skillsByName.length === 0) {
    return { error: `Could not resolve skill "${skillName}"` };
  }
  if (skillsByName.length > 1) {
    return {
      error: `Ambiguous skill name "${skillName}" — expected a single catalog match`,
    };
  }
  return { skillId: skillsByName[0].id };
}

/** Whether the fighter has the skill, by id or by name (catalog or custom) */
async function fighterAlreadyHasSkill(
  db: AppDb,
  fighterId: string,
  skillId: string,
  skillName: string
): Promise<boolean> {
  const [existing] = await db
    .select({ id: fighterSkills.id })
    .from(fighterSkills)
    .leftJoin(skills, eq(skills.id, fighterSkills.skill_id))
    .leftJoin(customSkills, eq(customSkills.id, fighterSkills.custom_skill_id))
    .where(and(
      eq(fighterSkills.fighter_id, fighterId),
      or(eq(fighterSkills.skill_id, skillId), eq(skills.name, skillName), eq(customSkills.skill_name, skillName)),
    ))
    .limit(1);
  return !!existing;
}

/**
 * Shared N26 promotion path: update fighter details, optionally grant a
 * non-Advancement skill (ratingOnly), revert details if the skill grant fails.
 */
async function applyKeepTypePromotionWithSkillGrant(args: {
  fighterId: string;
  before: KeepTypePromotionFighterSnapshot;
  newSubtypes: string[];
  specialRules: string[];
  fighterSpecialisation?: string | null;
  fighterSpecialisationId?: string | null;
  /** When set, overrides before.fighter_type (Champion→Leader type change). */
  fighterType?: string | null;
  /** When set, overrides before.fighter_type_id. */
  fighterTypeId?: string | null;
  /** Also sets Starting XP, which moves XP with it. Not reverted on a failed skill grant. */
  startingXp?: number;
  /** Omit to update details only (e.g. Inspiring already present). */
  skillId?: string;
  creditsIncrease: number;
}): Promise<AdvancementResult> {
  const nextFighterType =
    args.fighterType !== undefined ? args.fighterType : args.before.fighter_type;
  const nextFighterTypeId =
    args.fighterTypeId !== undefined ? args.fighterTypeId : args.before.fighter_type_id;
  const nextSpecialisation =
    args.fighterSpecialisation !== undefined
      ? args.fighterSpecialisation
      : (args.before.fighter_specialisation ?? null);
  const promoted = {
    fighter_type: nextFighterType,
    fighter_subtypes: args.newSubtypes,
    fighter_specialisation: nextSpecialisation,
  };

  const promotionResult = await updateFighterDetails({
    fighter_id: args.fighterId,
    fighter_subtypes: args.newSubtypes,
    fighter_type: nextFighterType ?? undefined,
    fighter_type_id: nextFighterTypeId ?? undefined,
    fighter_specialisation: nextSpecialisation,
    fighter_specialisation_id:
      args.fighterSpecialisationId !== undefined
        ? args.fighterSpecialisationId
        : (args.before.fighter_specialisation_id ?? null),
    special_rules: args.specialRules,
    starting_xp: args.startingXp,
  });

  if (!promotionResult.success) {
    return { success: false, error: promotionResult.error || 'Failed to promote fighter' };
  }

  if (!args.skillId) {
    await logFighterPromotion(args.before, promoted);
    return { success: true, fighter: promotionResult.data?.fighter };
  }

  // Not an Advancement: is_advance false so it does not consume a rank slot.
  // ratingOnly: rating delta without stash deduction (internal option only).
  const skillResult = await addSkillAdvancementInternal({
    fighter_id: args.fighterId,
    skill_id: args.skillId,
    xp_cost: 0,
    credits_increase: args.creditsIncrease,
    is_advance: false,
    ratingOnly: true,
  });

  if (!skillResult.success) {
    const revertResult = await updateFighterDetails({
      fighter_id: args.fighterId,
      fighter_subtypes: args.before.fighter_subtypes ?? undefined,
      fighter_type: args.before.fighter_type ?? undefined,
      fighter_type_id: args.before.fighter_type_id ?? undefined,
      fighter_specialisation: args.before.fighter_specialisation ?? null,
      fighter_specialisation_id: args.before.fighter_specialisation_id ?? null,
      special_rules: args.before.special_rules ?? [],
    });

    if (!revertResult.success) {
      return {
        success: false,
        error: `${skillResult.error}. Promotion could not be reverted automatically — please check this fighter in Edit Fighter.`,
      };
    }

    return { success: false, error: skillResult.error || 'Failed to add skill' };
  }

  await logFighterPromotion(args.before, promoted);

  return {
    success: true,
    fighter: skillResult.fighter,
    advancement: {
      credits_increase: args.creditsIncrease,
      id: skillResult.advancement?.id,
    },
    remaining_xp: skillResult.remaining_xp,
  };
}

/**
 * N26-only: promote a Prospect without changing fighter type.
 * Removes Prospect, adds Ganger + Specialist, sets specialisation, and grants the
 * specialisation skill with +15 credits_increase (rating only).
 * The grant is not an Advancement (is_advance: false), so it does not consume an
 * N26 rank slot; rating-only financials avoid a stash deduction.
 */
export async function applyN26ProspectPromotion(
  params: N26ProspectPromotionParams
): Promise<AdvancementResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const specialisation = getN26ProspectSpecialisation(params.fighter_specialisation_id);
    if (!specialisation) {
      return { success: false, error: 'Invalid specialisation for Prospect promotion' };
    }

    const before = await readPromotionFighter(params.fighter_id);
    if (!before) {
      return { success: false, error: 'Fighter not found' };
    }

    const editionSlug = gangEditionSlug(before.gang);
    if (!hasProspectSpecialisationPromotion(editionSlug)) {
      return { success: false, error: 'Prospect specialisation promotion is not available for this edition' };
    }

    const currentSubtypes: string[] = Array.isArray(before.fighter_subtypes)
      ? before.fighter_subtypes
      : [];
    if (!currentSubtypes.includes('Prospect')) {
      return { success: false, error: 'Only Prospect fighters can use this promotion' };
    }

    const db = getAppDb();
    const skillResolved = await resolveCatalogSkillId(
      db,
      specialisation.preferredSkillId,
      specialisation.skillName
    );
    if ('error' in skillResolved) {
      return {
        success: false,
        error: `${skillResolved.error} for ${specialisation.name}`,
      };
    }

    if (
      await fighterAlreadyHasSkill(
        db,
        params.fighter_id,
        skillResolved.skillId,
        specialisation.skillName
      )
    ) {
      return {
        success: false,
        error: `This fighter already has the skill ${specialisation.skillName}`,
      };
    }

    // Always rebuild subtypes server-side — never trust client-supplied lists.
    const newSubtypes = buildN26ProspectPromotionSubtypes(currentSubtypes);
    const specialRules =
      params.special_rules ??
      (Array.isArray(before.special_rules) ? before.special_rules : []);

    const promotionResult = await applyKeepTypePromotionWithSkillGrant({
      fighterId: params.fighter_id,
      before,
      newSubtypes,
      specialRules,
      fighterSpecialisation: specialisation.name,
      fighterSpecialisationId: specialisation.id,
      skillId: skillResolved.skillId,
      creditsIncrease: N26_PROSPECT_PROMOTION_CREDITS,
    });

    if (promotionResult.success) {
      try {
        await withUserWrite(user.id, (tx) =>
          tx.update(fighters).set({ promoted_from_prospect: true }).where(eq(fighters.id, params.fighter_id))
        );
      } catch (flagError) {
        console.error('Failed to set promoted_from_prospect after Prospect promotion:', flagError);
      }
    }

    return promotionResult;
  } catch (error) {
    console.error('Error applying N26 Prospect promotion:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }
}

/**
 * N26-only: promote a Ganger to Champion without changing fighter type.
 * Removes Ganger, adds Champion, grants Inspiring. Rating unchanged.
 * The grant is not an Advancement (is_advance: false).
 */
export async function applyN26GangerChampionPromotion(
  params: N26GangerChampionPromotionParams
): Promise<AdvancementResult> {
  try {
    const supabase = await createClient();
    await getAuthenticatedUser(supabase);

    const before = await readPromotionFighter(params.fighter_id);
    if (!before) {
      return { success: false, error: 'Fighter not found' };
    }

    const editionSlug = gangEditionSlug(before.gang);
    if (!hasGangerChampionKeepTypePromotion(editionSlug)) {
      return {
        success: false,
        error: 'Ganger to Champion keep-type promotion is not available for this edition',
      };
    }

    const currentSubtypes: string[] = Array.isArray(before.fighter_subtypes)
      ? before.fighter_subtypes
      : [];
    if (!currentSubtypes.includes('Ganger')) {
      return { success: false, error: 'Only Ganger fighters can use this promotion' };
    }
    if (currentSubtypes.includes('Champion')) {
      return { success: false, error: 'This fighter is already a Champion' };
    }

    const db = getAppDb();
    const skillResolved = await resolveCatalogSkillId(
      db,
      N26_CHAMPION_PROMOTION_SKILL_ID,
      N26_CHAMPION_PROMOTION_SKILL_NAME
    );
    if ('error' in skillResolved) {
      return { success: false, error: skillResolved.error };
    }

    const alreadyHasInspiring = await fighterAlreadyHasSkill(
      db,
      params.fighter_id,
      skillResolved.skillId,
      N26_CHAMPION_PROMOTION_SKILL_NAME
    );

    // Always rebuild subtypes server-side — never trust client-supplied lists.
    const newSubtypes = buildN26GangerChampionPromotionSubtypes(currentSubtypes);
    const specialRules =
      params.special_rules ??
      (Array.isArray(before.special_rules) ? before.special_rules : []);

    return await applyKeepTypePromotionWithSkillGrant({
      fighterId: params.fighter_id,
      before,
      newSubtypes,
      specialRules,
      // Keep existing specialisation (if any); do not clear or overwrite.
      // Skip Inspiring grant when already owned — still promote (mirror Leader).
      skillId: alreadyHasInspiring ? undefined : skillResolved.skillId,
      creditsIncrease: 0,
    });
  } catch (error) {
    console.error('Error applying N26 Ganger→Champion promotion:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }
}

/**
 * N26-only: promote a Champion to Leader by selecting a Leader fighter type.
 * Rebuilds subtypes (drop Loner/Champion/Ganger/Prospect, add Leader), keeps
 * existing specialisation, grants Inspiring if missing. Rating unchanged.
 */
export async function applyN26ChampionLeaderPromotion(
  params: N26ChampionLeaderPromotionParams
): Promise<AdvancementResult> {
  try {
    const supabase = await createClient();
    await getAuthenticatedUser(supabase);

    if (!params.fighter_type_id) {
      return { success: false, error: 'A Leader fighter type is required' };
    }

    const before = await readPromotionFighter(params.fighter_id);
    if (!before) {
      return { success: false, error: 'Fighter not found' };
    }

    const editionSlug = gangEditionSlug(before.gang);
    if (!hasChampionLeaderTypePromotion(editionSlug)) {
      return {
        success: false,
        error: 'Champion to Leader promotion is not available for this edition',
      };
    }

    const currentSubtypes: string[] = Array.isArray(before.fighter_subtypes)
      ? before.fighter_subtypes
      : [];
    if (!currentSubtypes.includes('Champion')) {
      return { success: false, error: 'Only Champion fighters can use this promotion' };
    }
    if (currentSubtypes.includes('Leader')) {
      return { success: false, error: 'This fighter is already a Leader' };
    }

    const leaderType = await getAppDb().query.fighterTypes.findFirst({
      columns: { id: true, fighter_type: true, fighter_subtypes: true },
      where: (row, { eq }) => eq(row.id, params.fighter_type_id),
      with: { editions: { columns: { slug: true } } },
    });
    if (!leaderType) {
      return { success: false, error: 'Leader fighter type not found' };
    }

    const leaderEditionSlug = leaderType.editions?.slug;
    if (editionSlug && leaderEditionSlug && leaderEditionSlug !== editionSlug) {
      return { success: false, error: 'Selected fighter type is not available for this edition' };
    }

    const catalogSubtypes = Array.isArray(leaderType.fighter_subtypes)
      ? leaderType.fighter_subtypes as string[]
      : [];
    if (!catalogSubtypes.includes('Leader')) {
      return { success: false, error: 'Selected fighter type is not a Leader' };
    }

    const db = getAppDb();
    const skillResolved = await resolveCatalogSkillId(
      db,
      N26_CHAMPION_PROMOTION_SKILL_ID,
      N26_CHAMPION_PROMOTION_SKILL_NAME
    );
    if ('error' in skillResolved) {
      return { success: false, error: skillResolved.error };
    }

    const alreadyHasInspiring = await fighterAlreadyHasSkill(
      db,
      params.fighter_id,
      skillResolved.skillId,
      N26_CHAMPION_PROMOTION_SKILL_NAME
    );

    // Always rebuild subtypes server-side — never trust client-supplied lists.
    const newSubtypes = buildN26ChampionLeaderPromotionSubtypes(currentSubtypes);
    const specialRules =
      params.special_rules ??
      (Array.isArray(before.special_rules) ? before.special_rules : []);

    return await applyKeepTypePromotionWithSkillGrant({
      fighterId: params.fighter_id,
      before,
      newSubtypes,
      specialRules,
      fighterType: leaderType.fighter_type,
      fighterTypeId: leaderType.id,
      // Keep existing specialisation (if any); do not clear or overwrite.
      skillId: alreadyHasInspiring ? undefined : skillResolved.skillId,
      creditsIncrease: 0,
    });
  } catch (error) {
    console.error('Error applying N26 Champion→Leader promotion:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }
}

/**
 * N26-only: make a Hired Gun in an Outcast gang its Outcast Leader, keeping its
 * type, skills and equipment. Rebuilds subtypes as Champion→Leader does, sets
 * Starting XP 61 and its wargear pets' Starting XP 13. No skill is granted.
 * Rating unchanged.
 *
 * Meant for gang creation, when nothing has been earned yet. Promoted later,
 * a fighter keeps its earned XP but may lose unspent Advancements, since the
 * ranks above 61 are wider; that is accepted rather than compensated for.
 */
export async function applyN26OutcastLeaderPromotion(
  params: N26OutcastLeaderPromotionParams
): Promise<AdvancementResult> {
  try {
    const supabase = await createClient();
    await getAuthenticatedUser(supabase);

    const db = getAppDb();
    const [before, petLinks] = await Promise.all([
      db.query.fighters.findFirst({
        columns: PROMOTION_FIGHTER_COLUMNS,
        where: (row, { eq }) => eq(row.id, params.fighter_id),
        with: {
          gang: GANG_EDITION,
          fighter_types: { columns: { gang_type_id: true } },
          custom_fighter_type: { columns: { gang_type_id: true } },
        },
      }),
      // A pet from the fighter's wargear is linked to it as owner
      db
        .select({ fighter_pet_id: fighterExoticBeasts.fighter_pet_id })
        .from(fighterExoticBeasts)
        .where(eq(fighterExoticBeasts.fighter_owner_id, params.fighter_id)),
    ]);
    if (!before) {
      return { success: false, error: 'Fighter not found' };
    }

    const currentSubtypes: string[] = Array.isArray(before.fighter_subtypes)
      ? before.fighter_subtypes
      : [];
    if (!canPromoteToN26OutcastLeader({
      owningGangTypeId: before.gang?.gang_type_id,
      fighterTypeGangTypeId: before.fighter_types?.gang_type_id ?? before.custom_fighter_type?.gang_type_id,
      subtypes: currentSubtypes,
    })) {
      return {
        success: false,
        error: 'Outcast Leader promotion is only available to Hired Guns in an N26 Outcast gang',
      };
    }

    // Always rebuild subtypes server-side — never trust client-supplied lists.
    const newSubtypes = buildN26ChampionLeaderPromotionSubtypes(currentSubtypes);
    const specialRules =
      params.special_rules ??
      (Array.isArray(before.special_rules) ? before.special_rules : []);

    const promotionResult = await applyKeepTypePromotionWithSkillGrant({
      fighterId: params.fighter_id,
      before,
      newSubtypes,
      specialRules,
      startingXp: N26_OUTCAST_LEADER_STARTING_XP,
      creditsIncrease: 0,
    });
    if (!promotionResult.success) {
      return promotionResult;
    }

    let petFailed = false;
    for (const link of petLinks) {
      if (!link.fighter_pet_id) continue;
      const petResult = await updateFighterDetails({
        fighter_id: link.fighter_pet_id,
        starting_xp: N26_OUTCAST_LEADER_PET_STARTING_XP,
      });
      if (!petResult.success) petFailed = true;
    }

    return {
      ...promotionResult,
      warning: petFailed
        ? `Promoted, but this fighter's pet, if any, could not be given Starting XP ${N26_OUTCAST_LEADER_PET_STARTING_XP}.`
        : undefined,
    };
  } catch (error) {
    console.error('Error applying N26 Outcast Leader promotion:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }
}

export async function deleteAdvancement(
  params: DeleteAdvancementParams
): Promise<AdvancementResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const isSkill = params.advancement_type === 'skill';
    const db = getAppDb();
    const [fighter, skillData, effectData] = await Promise.all([
      db.query.fighters.findFirst({
        columns: {
          ...FIGHTER_XP_COLUMNS,
          ...PROMOTION_FIGHTER_COLUMNS,
          custom_fighter_type_id: true,
          promoted_from_prospect: true,
        },
        where: (row, { eq }) => eq(row.id, params.fighter_id),
        with: {
          gang: GANG_EDITION,
          fighter_types: { columns: { fighter_subtypes: true, free_skill: true } },
          custom_fighter_type: { columns: { free_skill: true } },
        },
      }),
      isSkill
        ? db.query.fighterSkills.findFirst({
            columns: { id: true, fighter_id: true, skill_id: true, custom_skill_id: true, xp_cost: true, credits_increase: true, is_advance: true },
            where: (row, { eq }) => eq(row.id, params.advancement_id),
            with: {
              skill: { columns: { name: true }, with: { skill_type: { columns: { name: true } } } },
              custom_skill: { columns: { skill_name: true } },
            },
          })
        : undefined,
      isSkill
        ? undefined
        : db.query.fighterEffects.findFirst({
            columns: { id: true, fighter_id: true, type_specific_data: true, effect_name: true },
            where: (row, { eq }) => eq(row.id, params.advancement_id),
          }),
    ]);

    if (!fighter?.gang_id) {
      return { success: false, error: 'Fighter not found' };
    }
    const gangId = fighter.gang_id;
    const fighterXp = fighter.xp ?? 0;
    const editionSlug = gangEditionSlug(fighter.gang);

    // Nothing was spent on an N26 Advancement, so deleting one refunds nothing.
    const spendsXp = !hasCumulativeXp(editionSlug);

    let xpToRefund = 0;
    let ratingDelta = 0;
    let refundStash = false; // Whether to refund credits to gang stash (non-advancement skills)
    let newFreeSkillStatus = fighter.free_skill;
    let advancementName = '';
    let isProspectPromotionGrant = false;
    let isGangerChampionPromotionGrant = false;

    if (isSkill) {
      if (!skillData) {
        return { success: false, error: 'Skill not found' };
      }
      if (skillData.fighter_id !== params.fighter_id) {
        return { success: false, error: 'Skill does not belong to this fighter' };
      }

      xpToRefund = skillData.xp_cost || 0;
      ratingDelta -= (skillData.credits_increase || 0);
      refundStash = !skillData.is_advance; // Non-advancement skills paid from stash, so refund on delete
      advancementName = skillData.custom_skill_id
        ? skillData.custom_skill?.skill_name || 'Unknown Custom Skill'
        : skillData.skill?.name ?? '';

      const currentSubtypes = fighter.fighter_subtypes;
      // Catalog subtypes for N26 promotion undo checks
      const catalogSubtypes: string[] = fighter.fighter_type_id && Array.isArray(fighter.fighter_types?.fighter_subtypes)
        ? fighter.fighter_types.fighter_subtypes as string[]
        : [];
      const editionAllowsProspectPromotion = hasProspectSpecialisationPromotion(editionSlug);

      // N26 Prospect keep-type grant: edition + catalog Prospect + post-promo subtypes.
      // Do not use skill/specialisation match alone — native specialised Gangers share those.
      isProspectPromotionGrant = !!fighter.fighter_type_id && isN26ProspectPromotionUndoCandidate({
        editionSlug,
        currentSubtypes,
        catalogSubtypes,
        fighterSpecialisationId: fighter.fighter_specialisation_id,
        skillId: skillData.skill_id,
        skillName: advancementName,
        editionAllowsProspectPromotion,
      });

      // Must undo Champion/Leader first — demoting Prospect while promoted would conflict.
      // Does not rely on catalog Prospect alone: Champion→Leader rewrites fighter_type_id.
      if (
        isN26ProspectPromotionSkillBlockedByHigherRank({
          editionAllowsProspectPromotion,
          fighterSpecialisationId: fighter.fighter_specialisation_id,
          skillId: skillData.skill_id,
          skillName: advancementName,
          currentSubtypes,
          catalogSubtypes,
        })
      ) {
        return {
          success: false,
          error: currentSubtypes.includes('Leader')
            ? 'Remove the Leader subtype in Edit Fighter before undoing the Prospect promotion'
            : 'Undo the Champion promotion (Inspiring) before undoing the Prospect promotion',
        };
      }

      // N26 Ganger→Champion keep-type grant: only demote when catalog type is a
      // Ganger row currently wearing Champion (not a starting Champion type).
      // Custom fighters have no catalog Ganger row to verify, so they are not demoted.
      isGangerChampionPromotionGrant =
        isN26GangerChampionPromotionSkillGrant(currentSubtypes, skillData.skill_id, advancementName) &&
        !!fighter.fighter_type_id &&
        catalogSubtypes.includes('Ganger') &&
        !catalogSubtypes.includes('Champion');

      // A free N26 Legendary Name (5+ XP in one battle) never came from the stash, so nothing goes back.
      if (
        isProspectPromotionGrant ||
        isGangerChampionPromotionGrant ||
        (refundStash && isLegendaryNameSkillSet(skillData.skill?.skill_type?.name ?? '', editionSlug))
      ) {
        refundStash = false;
      }

      // free_skill for both standard and custom fighter types
      const fighterType = fighter.fighter_types ?? fighter.custom_fighter_type;
      const typeColumn = fighter.fighter_type_id ? fighterDefaults.fighter_type_id : fighterDefaults.custom_fighter_type_id;
      const typeId = fighter.fighter_type_id || fighter.custom_fighter_type_id;
      if (fighterType && typeId) {
        const [defaultSkills, remainingSkills] = await Promise.all([
          db
            .select({ skill_id: fighterDefaults.skill_id })
            .from(fighterDefaults)
            .where(and(eq(typeColumn, typeId), sql`${fighterDefaults.skill_id} is not null`)),
          // Effect-granted skills (injuries, equipment) and N26 Legendary Names are
          // not chosen starting skills, so they must not count against the type's
          // default allowance and strand free_skill at false.
          db
            .select({ skill_type_name: skillTypes.name })
            .from(fighterSkills)
            .leftJoin(skills, eq(skills.id, fighterSkills.skill_id))
            .leftJoin(skillTypes, eq(skillTypes.id, skills.skill_type_id))
            .where(and(
              eq(fighterSkills.fighter_id, params.fighter_id),
              isNull(fighterSkills.fighter_effect_id),
              sql`${fighterSkills.id} <> ${skillData.id}`,
            )),
        ]);
        const remainingSkillCount = remainingSkills
          .filter((row) => !isLegendaryNameSkillSet(row.skill_type_name ?? '', editionSlug))
          .length;
        const wasDefaultSkill = defaultSkills.some((row) => row.skill_id === skillData.skill_id);

        // Free while the type gives one, the remaining skills fit in its defaults,
        // and the deleted skill was not a default
        newFreeSkillStatus = !!fighterType.free_skill &&
                             remainingSkillCount <= defaultSkills.length &&
                             !wasDefaultSkill;
      }
    } else {
      if (!effectData) {
        return { success: false, error: 'Effect not found' };
      }
      if (effectData.fighter_id !== params.fighter_id) {
        return { success: false, error: 'Effect does not belong to this fighter' };
      }

      const typeData = effectData.type_specific_data as { xp_cost?: number; credits_increase?: number } | null;
      xpToRefund = typeData?.xp_cost || 0;
      ratingDelta -= (typeData?.credits_increase || 0);
      advancementName = effectData.effect_name ?? '';
    }

    // The skill (with the effects and gear it brought, by cascade) or the effect
    // (with its modifiers), and the XP back, together
    const updatedFighter = await withUserWrite(user.id, async (tx) => {
      await (isSkill
        ? tx.delete(fighterSkills).where(eq(fighterSkills.id, params.advancement_id))
        : tx.delete(fighterEffects).where(eq(fighterEffects.id, params.advancement_id)));
      const [updated] = await tx
        .update(fighters)
        .set({
          xp: spendsXp ? fighterXp + xpToRefund : fighterXp,
          free_skill: newFreeSkillStatus,
          updated_at: new Date().toISOString(),
        })
        .where(eq(fighters.id, params.fighter_id))
        .returning({ id: fighters.id, xp: fighters.xp });
      if (!updated) throw new Error('Failed to update fighter');
      return { id: updated.id, xp: updated.xp ?? 0 };
    });

    invalidateFighter(params.fighter_id, gangId);
    // If this is a beast fighter, also invalidate owner's cache
    await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);

    // Update gang rating and wealth (apply ratingDelta which is negative when deleting)
    if (ratingDelta !== 0 && (refundStash || countsTowardRating(fighter))) {
      // A non-advancement skill was paid from the stash, so it is refunded there too;
      // for an Advancement or effect XP was the currency
      await updateGangFinancials(supabase, {
        gangId,
        ratingDelta: countsTowardRating(fighter) ? ratingDelta : 0,
        creditsDelta: refundStash ? -ratingDelta : 0
      });
    }

    // Undo N26 promotion grants (subtypes)
    let demotedFighterDetails: AdvancementResult['fighter_details'] | undefined;
    if (isProspectPromotionGrant || isGangerChampionPromotionGrant) {
      const specialRules = fighter.special_rules ?? [];
      const demotedSubtypes = isProspectPromotionGrant
        ? buildN26ProspectDemotionSubtypes(fighter.fighter_subtypes)
        : buildN26GangerChampionDemotionSubtypes(fighter.fighter_subtypes);
      const specialisation = isProspectPromotionGrant
        ? { fighter_specialisation: null, fighter_specialisation_id: null }
        : { fighter_specialisation: fighter.fighter_specialisation ?? null, fighter_specialisation_id: fighter.fighter_specialisation_id ?? null };
      const demoteResult = await updateFighterDetails({
        fighter_id: params.fighter_id,
        fighter_subtypes: demotedSubtypes,
        fighter_type: fighter.fighter_type ?? undefined,
        fighter_type_id: fighter.fighter_type_id ?? undefined,
        ...specialisation,
        special_rules: specialRules,
      });
      if (!demoteResult.success) {
        return {
          success: false,
          error: demoteResult.error
            || (isProspectPromotionGrant
              ? 'Skill removed but Prospect demotion failed — please restore Prospect subtypes in Edit Fighter.'
              : 'Skill removed but Ganger demotion failed — please restore Ganger subtype in Edit Fighter.'),
        };
      }
      if (isProspectPromotionGrant) {
        try {
          await withUserWrite(user.id, (tx) =>
            tx.update(fighters).set({ promoted_from_prospect: false }).where(eq(fighters.id, params.fighter_id))
          );
        } catch (flagError) {
          console.error('Failed to clear promoted_from_prospect on Prospect undo:', flagError);
        }
      }
      demotedFighterDetails = {
        fighter_subtypes: demotedSubtypes,
        ...specialisation,
        special_rules: specialRules,
        promoted_from_prospect: isProspectPromotionGrant ? false : fighter.promoted_from_prospect,
      };
    }

    await logSkillAdvancementDeletion({
      gang_id: gangId,
      fighter_id: params.fighter_id,
      fighter_name: fighter.fighter_name ?? '',
      advancement_name: advancementName || 'Unknown Effect/Skill name',
      advancement_type: params.advancement_type,
      xp_refunded: xpToRefund,
      new_xp_total: updatedFighter.xp,
      include_gang_rating: true,
      spends_xp: spendsXp,
      ...(refundStash && Math.abs(ratingDelta) > 0 ? { credits_refunded: Math.abs(ratingDelta) } : {})
    });

    return {
      success: true,
      fighter: updatedFighter,
      remaining_xp: updatedFighter.xp,
      refund_stash: refundStash,
      ...(demotedFighterDetails ? { fighter_details: demotedFighterDetails } : {}),
    };

  } catch (error) {
    console.error('Error deleting advancement:', error);
    return { 
      success: false, 
      error: clientErrorMessage(error, 'Unknown error occurred') 
    };
  }
}

// Power Boost operations for Spyrers

const POWER_BOOST_FIGHTER_COLUMNS = {
  gang_id: true, kill_count: true, killed: true, retired: true, enslaved: true, captured: true, fighter_pet_id: true,
} as const;
export interface AddPowerBoostParams {
  fighter_id: string;
  power_boost_type_id: string;
  kill_cost: number;
  /** Child effect type IDs selected by user (used when power boost has separate child effect types) */
  selected_effect_ids?: string[];
  /** Modifier IDs selected by user (used when parent power boost has effect_selection and multiple modifiers) */
  selected_modifier_ids?: string[];
}

export async function addPowerBoost(
  params: AddPowerBoostParams
): Promise<AdvancementResult> {
  try {
    const supabase = await createClient();

    const user = await getAuthenticatedUser(supabase);

    const selectedModifierIds = params.selected_modifier_ids ?? [];
    const childIds = params.selected_effect_ids ?? [];
    const db = getAppDb();
    const [fighter, effectTypes] = await Promise.all([
      db.query.fighters.findFirst({
        columns: POWER_BOOST_FIGHTER_COLUMNS,
        where: (row, { eq }) => eq(row.id, params.fighter_id),
      }),
      readEffectTypes(db, inArray(fighterEffectTypes.id, [params.power_boost_type_id, ...childIds])),
    ]);

    if (!fighter?.gang_id) {
      return { success: false, error: 'Fighter not found' };
    }
    const gangId = fighter.gang_id;

    // Check if fighter has enough kills
    const currentKillCount = fighter.kill_count || 0;
    if (currentKillCount < params.kill_cost) {
      return { success: false, error: 'Insufficient kills' };
    }

    const effectType = effectTypes.find((type) => type.id === params.power_boost_type_id);
    if (!effectType) throw new Error('Power boost type not found');
    const children = childIds.map((childId) => {
      const child = effectTypes.find((type) => type.id === childId);
      if (!child) throw new Error('Selected effect type not found');
      return child;
    });

    // The power boost with the chosen modifiers (all when none are chosen), its chosen
    // child effects and the kills it costs, together
    const insertedEffect = await withUserWrite(user.id, async (tx) => {
      const [insertedEffect] = await insertEffectsFromTypes(tx, [
        {
          effectType,
          fighterId: params.fighter_id,
          vehicleId: null,
          typeSpecificData: { ...(effectType.type_specific_data as object | null), kill_cost: params.kill_cost },
          modifiers: (defaults) => selectedModifierIds.length > 0
            ? defaults.filter((modifier) => selectedModifierIds.includes(modifier.id))
            : defaults,
        },
        ...children.map((child) => ({ effectType: child, fighterId: params.fighter_id, vehicleId: null })),
      ]);

      // Credits come from the effects; only the kill count changes here
      const [updatedFighter] = await tx
        .update(fighters)
        .set({ kill_count: currentKillCount - params.kill_cost, updated_at: new Date().toISOString() })
        .where(eq(fighters.id, params.fighter_id))
        .returning({ id: fighters.id });
      if (!updatedFighter) throw new Error('Failed to update fighter');

      return insertedEffect;
    });

    const creditsIncrease = (effectType.type_specific_data as PowerBoostTypeData | null)?.credits_increase || 0;

    // Update gang rating and wealth (+credits_increase) — only for active fighters
    if (creditsIncrease > 0 && countsTowardRating(fighter)) {
      const result = await updateGangRatingSimple(supabase, gangId, creditsIncrease);
      if (!result.success) {
        return { success: false, error: 'Failed to update gang rating/wealth: ' + result.error };
      }
    }

    invalidateFighter(params.fighter_id, gangId);
    // If this is a beast fighter, also invalidate owner's cache
    await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);

    return {
      success: true,
      fighter: {
        id: params.fighter_id,
        xp: 0 // Not used for power boosts
      },
      effect: insertedEffect
    };

  } catch (error) {
    console.error('Error adding power boost:', error);
    return {
      success: false,
      error: clientErrorMessage(error, 'Unknown error occurred')
    };
  }
}

export interface DeletePowerBoostParams {
  fighter_id: string;
  power_boost_id: string;
}

export async function deletePowerBoost(
  params: DeletePowerBoostParams
): Promise<AdvancementResult> {
  try {
    const supabase = await createClient();

    const user = await getAuthenticatedUser(supabase);

    const db = getAppDb();
    const [fighter, effectData] = await Promise.all([
      db.query.fighters.findFirst({
        columns: POWER_BOOST_FIGHTER_COLUMNS,
        where: (row, { eq }) => eq(row.id, params.fighter_id),
      }),
      db.query.fighterEffects.findFirst({
        columns: { fighter_id: true, type_specific_data: true },
        where: (row, { eq }) => eq(row.id, params.power_boost_id),
      }),
    ]);

    if (!fighter?.gang_id) {
      return { success: false, error: 'Fighter not found' };
    }
    const gangId = fighter.gang_id;
    if (!effectData) {
      return { success: false, error: 'Power boost not found' };
    }
    if (effectData.fighter_id !== params.fighter_id) {
      return { success: false, error: 'Power boost does not belong to this fighter' };
    }

    const typeData = effectData.type_specific_data as PowerBoostTypeData | null;
    const killCostToRefund = typeData?.kill_cost || 0;
    const creditsToDeduct = typeData?.credits_increase || 0;

    // The effect (with its modifiers) and the kills back, together; credits come from the effects
    await withUserWrite(user.id, async (tx) => {
      await tx.delete(fighterEffects).where(eq(fighterEffects.id, params.power_boost_id));
      const [updatedFighter] = await tx
        .update(fighters)
        .set({ kill_count: (fighter.kill_count || 0) + killCostToRefund, updated_at: new Date().toISOString() })
        .where(eq(fighters.id, params.fighter_id))
        .returning({ id: fighters.id });
      if (!updatedFighter) throw new Error('Failed to update fighter');
    });

    // Update gang rating and wealth (-credits_increase) — only for active fighters
    if (creditsToDeduct > 0 && countsTowardRating(fighter)) {
      const result = await updateGangRatingSimple(supabase, gangId, -creditsToDeduct);
      if (!result.success) {
        return { success: false, error: 'Failed to update gang rating/wealth: ' + result.error };
      }
    }

    invalidateFighter(params.fighter_id, gangId);
    // If this is a beast fighter, also invalidate owner's cache
    await invalidateBeastOwnerCache(params.fighter_id, gangId, supabase, fighter.fighter_pet_id ?? null);

    return {
      success: true,
      fighter: {
        id: params.fighter_id,
        xp: 0 // Not used for power boosts
      }
    };

  } catch (error) {
    console.error('Error deleting power boost:', error);
    return {
      success: false,
      error: clientErrorMessage(error, 'Unknown error occurred')
    };
  }
}

// ---------------------------------------------------------------------------
// Advancement roll logging (gang log) — N23 Ganger / Exotic Beast, N26 any model
// ---------------------------------------------------------------------------

export interface VerifyAndLogRolledGangerAdvancementRollParams {
  fighter_id: string;
  advancement_table: string;
  outcome_label: string;
  dice_data: Record<string, unknown>;
}

const GANGER_ELIGIBLE_SUBTYPES = new Set(['Ganger', 'Exotic Beast']);

/**
 * Whether the edition splits advancement rolls by fighter subtype.
 *
 * N23 does: Gangers and Exotic Beasts roll on their own flat-cost table and log
 * through the roll logger below, while every other subtype rolls for a skill and
 * logs through the skill logger. The two guards are the halves of that routing.
 *
 * N26 has no such split — every model rolls on the one Advancement table — so
 * neither guard applies. Left in place it rejects both directions: an N26 model
 * that is not a Ganger cannot log an Advancement roll, and an N26 Ganger cannot
 * log a skill roll. 'Exotic Beast' is an N23-only subtype, so the list can never
 * rescue an N26 fighter.
 */
const routesRollsBySubtype = (fighter: any): boolean =>
  !hasSharedAdvancementTable(gangEditionSlug(fighter.gang));

const isGangerEligible = (fighter: any): boolean =>
  !!fighter.fighter_subtypes?.some((subtype: string) => GANGER_ELIGIBLE_SUBTYPES.has(subtype));

export async function verifyAndLogRolledGangerAdvancementRoll(
  params: VerifyAndLogRolledGangerAdvancementRollParams
): Promise<GangLogActionResult> {
  try {
    const supabase = await createClient();
    await getAuthenticatedUser(supabase);

    const fighter = await readRollLoggerFighter(params.fighter_id);
    if (!fighter?.gang_id) {
      throw new Error('Fighter not found');
    }

    if (routesRollsBySubtype(fighter) && !isGangerEligible(fighter)) {
      throw new Error('Advancement roll is only for Gangers and Exotic Beasts');
    }

    return await logRolledGangerAdvancement({
      gang_id: fighter.gang_id,
      fighter_id: params.fighter_id,
      fighter_name: fighter.fighter_name ?? '',
      advancement_table: params.advancement_table,
      outcome_label: params.outcome_label,
      dice_data: params.dice_data
    });
  } catch (error) {
    console.error('Failed to log the Ganger / Exotic Beast advancement roll:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    };
  }
}

// ---------------------------------------------------------------------------
// Skill advancement — random roll logging (gang log)
// ---------------------------------------------------------------------------

export interface VerifyAndLogRolledSkillAdvancementRollParams {
  fighter_id: string;
  /** The skill set name the roll was made within. */
  skill_set_name: string;
  /**
   * Effective skill set access level the fighter had when the roll was made,
   * e.g. "Primary", "Secondary", "Allowed", or "Not normally accessible".
   */
  skill_set_access_label: string;
  /** The acquisition type label, e.g. "Random Primary", "Random Secondary", "Random Any". */
  acquisition_type_label: string;
  /** The skill the dice landed on. */
  outcome_label: string;
  dice_data: Record<string, unknown>;
}

/**
 * Logs a random skill advancement roll to the gang log. Where the edition routes
 * rolls by subtype, rejects Ganger / Exotic Beast fighters because they have
 * their own dedicated logging pathway via
 * `verifyAndLogRolledGangerAdvancementRoll`.
 */
export async function verifyAndLogRolledSkillAdvancementRoll(
  params: VerifyAndLogRolledSkillAdvancementRollParams
): Promise<GangLogActionResult> {
  try {
    const supabase = await createClient();
    await getAuthenticatedUser(supabase);

    const fighter = await readRollLoggerFighter(params.fighter_id);
    if (!fighter?.gang_id) {
      throw new Error('Fighter not found');
    }

    if (routesRollsBySubtype(fighter) && isGangerEligible(fighter)) {
      throw new Error('Use the Ganger / Exotic Beast advancement roll logger for this fighter subtype');
    }

    return await logRolledSkillAdvancement({
      gang_id: fighter.gang_id,
      fighter_id: params.fighter_id,
      fighter_name: fighter.fighter_name ?? '',
      skill_set_name: params.skill_set_name,
      skill_set_access_label: params.skill_set_access_label,
      acquisition_type_label: params.acquisition_type_label,
      outcome_label: params.outcome_label,
      dice_data: params.dice_data
    });
  } catch (error) {
    console.error('Failed to log the skill advancement roll:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    };
  }
}
