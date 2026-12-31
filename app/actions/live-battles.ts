'use server';

import { invalidateGangCampaignMembership, invalidateCampaignBattles, invalidateCampaignTerritories, invalidateLiveBattle, invalidateLiveBattles, invalidateFighter } from '@/utils/cache-tags';
import { invalidateBeastOwnerCache } from '@/utils/exotic-beasts';
import { formatXpBreakdown } from '@/app/actions/logs/log-helpers';
import { createClient, createServiceRoleClient } from '@/utils/supabase/server';
import { getAuthenticatedUser } from '@/utils/auth';

import { after } from 'next/server';
import { and, eq, sql } from 'drizzle-orm';
import { getAppDb, withUserWrite } from '@/utils/db/client';
import { editions, liveBattleFighters, liveBattleParticipants, liveBattles } from '@/utils/db/schema';
import { updateGang } from '@/app/actions/update-gang';
import { getGangFightersList } from '@/app/lib/shared/gang-data';
import type { GangFighter } from '@/types/gang';
import {
  applyConditionsUpdate,
  crewRating,
  hasDualActivation,
  newLiveBattleRecord,
  normalizeLiveBattleRecord,
  liveBattleScenarioLabel,
  type LiveBattleCondition,
  type LiveBattleInjuryRecord,
  type LiveBattleRecord,
  type LiveBattleStatus,
  type StartingRating,
} from '@/types/live-battle';
import { LIVE_BATTLE_SCENARIO_PARTS_SELECT } from '@/app/lib/live-battles/get-live-battle-data';
import { checkCampaignArbitrator } from '@/utils/user-permissions';
import { deleteFighterInjury } from '@/app/actions/fighter-injury';
import { canLeaveBattlefield, editionsConflict, gangEditionJoin, gangEditionSlug } from '@/types/edition';
import {
  customPartNames,
  participantSideJob,
  SCENARIO_PARTS,
  type BattleParticipant,
  type ParticipantSideJob,
} from '@/types/campaign';
import { parseParticipants } from '@/utils/battle-winners';
import { checkScenarioParts, type ScenarioPartEdit, type ScenarioParts } from '@/utils/scenario-parts';

/**
 * Gangs have no edition of their own — it is always derived via the gang type,
 * official or custom, same fallback order as getGangBasic.
 */
const GANG_EDITION_SELECT = `
  gang_types!gang_type_id ( editions:edition_id ( id, slug ) ),
  custom_gang_type:custom_gang_types!custom_gang_type_id ( editions:edition_id ( id, slug ) )
`;

// =============================================================================
// Authorization Helpers
// =============================================================================

// Site admins and campaign OWNERs/ARBITRATORs (checkCampaignArbitrator) can act
// on any live battle in their campaign. Mirrors the RLS policies on the live
// battle tables (private.is_admin() OR private.is_arb(campaign_id)) and the gang
// page permission model.
async function canManageLiveBattle(
  userId: string,
  liveBattle: { created_by: string | null; campaign_id: string | null }
): Promise<boolean> {
  if (liveBattle.created_by === userId) return true;
  return checkCampaignArbitrator(userId, liveBattle.campaign_id);
}

async function verifyLiveBattleManager(
  liveBattleId: string,
  userId: string
): Promise<{ authorized: boolean; error?: string }> {
  const liveBattle = await getAppDb().query.liveBattles.findFirst({
    columns: { created_by: true, campaign_id: true },
    where: eq(liveBattles.id, liveBattleId),
  });

  if (!liveBattle) return { authorized: false, error: 'Live battle not found' };
  if (!(await canManageLiveBattle(userId, liveBattle)))
    return { authorized: false, error: 'Only the live battle creator or an arbitrator can perform this action' };
  return { authorized: true };
}

// Authorizes the user's own participant slot, or any slot for arbitrators.
// NOTE: callers that need a participant row MUST pass `participantId` — the
// no-participantId form authorizes whole-live-battle actions and returns no
// participantId when the caller is an arbitrator without a gang in the live battle.
async function verifyLiveBattleParticipant(
  liveBattleId: string,
  userId: string,
  participantId?: string
): Promise<{ authorized: boolean; participantId?: string; error?: string }> {
  const db = getAppDb();
  if (participantId) {
    const participant = await db.query.liveBattleParticipants.findFirst({
      columns: { id: true, user_id: true },
      where: and(eq(liveBattleParticipants.id, participantId), eq(liveBattleParticipants.live_battle_id, liveBattleId)),
      with: { live_battle: { columns: { campaign_id: true } } },
    });

    if (!participant)
      return { authorized: false, error: 'You are not a participant in this live battle' };
    if (participant.user_id !== userId && !(await checkCampaignArbitrator(userId, participant.live_battle?.campaign_id ?? null)))
      return { authorized: false, error: 'You are not a participant in this live battle' };
    return { authorized: true, participantId: participant.id };
  }

  // Arbitrators (not the live battle creator) may act without a gang in it —
  // same rights they have over the players' gang pages.
  const liveBattle = await db.query.liveBattles.findFirst({
    columns: { campaign_id: true },
    where: eq(liveBattles.id, liveBattleId),
    with: { participants: { columns: { id: true }, where: eq(liveBattleParticipants.user_id, userId), limit: 1 } },
  });
  const [participant] = liveBattle?.participants ?? [];
  if (participant) return { authorized: true, participantId: participant.id };
  if (liveBattle && (await checkCampaignArbitrator(userId, liveBattle.campaign_id)))
    return { authorized: true };
  return { authorized: false, error: 'You are not a participant in this live battle' };
}

// =============================================================================
// Live Battle Lifecycle
// =============================================================================

export async function createLiveBattle(params: {
  campaign_id?: string;
  scenario?: string;
  gang_ids?: string[];
  /** An accepted challenge to play; its gangs, roles, scenario and side jobs replace the ones above. */
  campaign_battle_id?: string;
} & ScenarioParts): Promise<{ success: boolean; live_battle_id?: string; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    let challengeRoles = new Map<string, BattleParticipant['role']>();
    let challengeSideJobs = new Map<string, ParticipantSideJob>();
    let existingLiveBattleId: string | undefined;
    if (params.campaign_battle_id) {
      const [{ data: challenge }, { data: existingLiveBattle }] = await Promise.all([
        supabase
          .from('campaign_battles')
          .select('campaign_id, scenario, deployment_id, objective_id, crew_selection_id, deployment_name, objective_name, crew_selection_name, status, participants')
          .eq('id', params.campaign_battle_id)
          .maybeSingle(),
        supabase
          .from('live_battles')
          .select('id')
          .eq('campaign_battle_id', params.campaign_battle_id)
          .limit(1)
          .maybeSingle(),
      ]);
      if (!challenge) return { success: false, error: 'Challenge not found' };
      existingLiveBattleId = existingLiveBattle?.id;
      if (challenge.status !== 'challenge_accepted')
        return { success: false, error: 'Only an accepted challenge can be played as a live battle' };

      const challengeParticipants = parseParticipants(challenge.participants as string);
      challengeRoles = new Map(challengeParticipants.map((p) => [p.gang_id, p.role]));
      challengeSideJobs = new Map(challengeParticipants.map((p) => [p.gang_id, participantSideJob(p)]));
      params = {
        campaign_id: challenge.campaign_id,
        scenario: challenge.scenario || undefined,
        deployment_id: challenge.deployment_id,
        objective_id: challenge.objective_id,
        crew_selection_id: challenge.crew_selection_id,
        deployment_name: challenge.deployment_name,
        objective_name: challenge.objective_name,
        crew_selection_name: challenge.crew_selection_name,
        gang_ids: [...challengeRoles.keys()],
        campaign_battle_id: params.campaign_battle_id,
      };
    }

    const { data: profile } = await supabase
      .from('profiles')
      .select('username')
      .eq('id', user.id)
      .single();
    const senderName = profile?.username || 'Someone';

    // Fetched before the insert so it can serve both the participant rows and the
    // edition resolution below.
    const { data: gangs } = params.gang_ids?.length
      ? await supabase
          .from('gangs')
          .select(`
            id,
            user_id,
            ${GANG_EDITION_SELECT}
          `)
          .in('id', params.gang_ids)
      : { data: null };

    // Same rule as editing the battle log: a participating gang's owner or an arbitrator.
    if (
      params.campaign_battle_id &&
      !gangs?.some((g) => g.user_id === user.id) &&
      !(await checkCampaignArbitrator(user.id, params.campaign_id ?? null))
    ) {
      return { success: false, error: 'Only a gang in this challenge or an arbitrator can play it' };
    }
    // A challenge already being played opens its live battle rather than starting a second one.
    if (existingLiveBattleId) return { success: true, live_battle_id: existingLiveBattleId };

    // Nothing stops a skirmish "New Battle" from pairing gangs of different
    // editions — the opponent pickers filter, but a server action is a public
    // endpoint, so the rule is enforced here too. Rejecting rather than picking
    // one arbitrarily: .in() does not preserve input order, so "the creating
    // gang's edition" is not something the returned array can be trusted to say.
    const gangEditions = (gangs ?? []).map((g) => gangEditionSlug(g));
    const hasEditionConflict = gangEditions.some((slug) =>
      gangEditions.some((other) => editionsConflict(slug, other))
    );
    if (hasEditionConflict) {
      return {
        success: false,
        error: 'All gangs in a battle must be from the same edition',
      };
    }

    // The ruleset is derived server-side and never accepted from the client. A
    // campaign fixes it for every live battle in it; a skirmish live battle takes it from
    // the gangs that are playing, which the check above has confirmed agree.
    // live_battles.edition_id is NOT NULL, so the insert fails if both miss.
    let editionId: string | null = null;

    if (params.campaign_id) {
      // campaigns.campaign_type_id has no FK, so PostgREST cannot embed through it.
      const { data: campaign } = await supabase
        .from('campaigns')
        .select('campaign_type_id')
        .eq('id', params.campaign_id)
        .single();

      if (campaign?.campaign_type_id) {
        const { data: campaignType } = await supabase
          .from('campaign_types')
          .select('edition_id')
          .eq('id', campaign.campaign_type_id)
          .single();
        editionId = campaignType?.edition_id ?? null;
      }
    }

    if (!editionId && gangs?.length) {
      editionId = gangs.map((g) => gangEditionJoin(g)?.id ?? null).find((id) => id) ?? null;
    }

    // A challenge's side jobs were checked when it was saved.
    const scenarioParts = await checkScenarioParts(supabase, async () => editionId, params, [], params.scenario);
    if ('error' in scenarioParts) return { success: false, error: scenarioParts.error };

    const { data, error } = await supabase
      .from('live_battles')
      .insert({
        created_by: user.id,
        campaign_id: params.campaign_id || null,
        scenario: params.scenario || null,
        deployment_id: params.deployment_id ?? null,
        objective_id: params.objective_id ?? null,
        crew_selection_id: params.crew_selection_id ?? null,
        ...customPartNames(params),
        status: 'pre_battle',
        edition_id: editionId,
        campaign_battle_id: params.campaign_battle_id ?? null,
      })
      .select('id')
      .single();

    if (error) return { success: false, error: error.message };

    const liveBattleId = data.id;

    if (gangs && gangs.length > 0) {
      const participants = gangs.map((g) => {
        const sideJob = challengeSideJobs.get(g.id);
        return {
          live_battle_id: liveBattleId,
          user_id: g.user_id,
          gang_id: g.id,
          role: challengeRoles.get(g.id) ?? 'none',
          side_job_id: sideJob?.side_job_id ?? null,
          side_job_name: sideJob?.side_job_name ?? null,
        };
      });

      await supabase.from('live_battle_participants').insert(participants);

      const otherGangs = gangs.filter((g) => g.user_id && g.user_id !== user.id);

      if (otherGangs.length > 0) {
        await supabase.from('notifications').insert(
          otherGangs.map((g) => ({
            receiver_id: g.user_id,
            sender_id: user.id,
            type: 'battle_invite',
            text: `${senderName} added you to a live battle.`,
            link: `/gang/${g.id}/live-battle/${liveBattleId}`,
            dismissed: false,
          }))
        );
      }
      invalidateLiveBattle(liveBattleId);
      for (const g of gangs) {
        invalidateLiveBattles(g.id);
      }
    }

    return { success: true, live_battle_id: liveBattleId };
  } catch (err) {
    console.error('Error creating live battle:', err);
    return { success: false, error: 'Failed to create live battle' };
  }
}

export async function cancelLiveBattle(
  liveBattleId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const { data: liveBattle } = await supabase
      .from('live_battles')
      .select('created_by, campaign_id, status')
      .eq('id', liveBattleId)
      .single();

    if (!liveBattle) return { success: false, error: 'Live battle not found' };
    if (
      !(await canManageLiveBattle(user.id, liveBattle)) &&
      !(await verifyLiveBattleParticipant(liveBattleId, user.id)).authorized
    )
      return { success: false, error: 'Only a player, the live battle creator or an arbitrator can cancel' };
    if (liveBattle.status === 'completed')
      return { success: false, error: 'Cannot cancel a completed live battle' };

    const { data: participants } = await supabase
      .from('live_battle_participants')
      .select('gang_id')
      .eq('live_battle_id', liveBattleId);

    const { error } = await supabase
      .from('live_battles')
      .delete()
      .eq('id', liveBattleId);

    if (error) return { success: false, error: error.message };

    invalidateLiveBattle(liveBattleId);
    if (participants) {
      for (const p of participants) {
        invalidateLiveBattles(p.gang_id);
      }
    }

    return { success: true };
  } catch (err) {
    console.error('Error cancelling live battle:', err);
    return { success: false, error: 'Failed to cancel live battle' };
  }
}

async function updateLiveBattleAsManager(
  liveBattleId: string,
  updateFields: Record<string, unknown>,
  options?: {
    requireStatus?: string;
    statusError?: string;
    /** Runs once the caller may manage the live battle; returns an error to refuse the update. */
    check?: (
      supabase: Awaited<ReturnType<typeof createClient>>,
      liveBattle: { edition_id: string | null }
    ) => Promise<string | undefined>;
  }
): Promise<{ success: boolean; error?: string }> {
  const supabase = await createClient();
  const user = await getAuthenticatedUser(supabase);

  const { data: liveBattle } = await supabase
    .from('live_battles')
    .select('created_by, campaign_id, status, edition_id')
    .eq('id', liveBattleId)
    .single();

  if (!liveBattle) return { success: false, error: 'Live battle not found' };
  if (!(await canManageLiveBattle(user.id, liveBattle)))
    return { success: false, error: 'Only the live battle creator or an arbitrator can perform this action' };
  if (options?.requireStatus && liveBattle.status !== options.requireStatus)
    return { success: false, error: options.statusError || 'Invalid live battle status' };
  const checkError = await options?.check?.(supabase, liveBattle);
  if (checkError) return { success: false, error: checkError };

  const { error } = await supabase
    .from('live_battles')
    .update({ ...updateFields, updated_at: new Date().toISOString() })
    .eq('id', liveBattleId);

  if (error) return { success: false, error: error.message };

  invalidateLiveBattle(liveBattleId);
  return { success: true };
}

export async function setLiveBattleScenario(
  liveBattleId: string,
  scenario: string
): Promise<{ success: boolean; error?: string }> {
  try {
    return await updateLiveBattleAsManager(liveBattleId, { scenario });
  } catch (err) {
    console.error('Error setting scenario:', err);
    return { success: false, error: 'Failed to set scenario' };
  }
}

/**
 * N26: sets one of the live battle's Deployment, Objective and Crew before the
 * battle: picks an entry, types a custom name, or clears it.
 */
export async function setLiveBattleScenarioParts(
  liveBattleId: string,
  edit: ScenarioPartEdit
): Promise<{ success: boolean; error?: string }> {
  try {
    const part = SCENARIO_PARTS.find(({ key }) => key === edit.key);
    if (!part) return { success: false, error: 'Unknown scenario part' };
    const entryId = edit.entryId || null;

    return await updateLiveBattleAsManager(
      liveBattleId,
      {
        [part.key]: entryId,
        [part.nameKey]: entryId ? null : String(edit.typedName ?? '').trim() || null,
      },
      {
        requireStatus: 'pre_battle',
        statusError: 'The scenario can only be changed during pre-battle',
        check: async (supabase, liveBattle) => {
          const result = await checkScenarioParts(supabase, async () => liveBattle.edition_id, { [edit.key]: entryId }, []);
          return 'error' in result ? result.error : undefined;
        },
      }
    );
  } catch (err) {
    console.error('Error setting scenario parts:', err);
    return { success: false, error: 'Failed to set scenario' };
  }
}

/**
 * Multi-winner support: persist `is_winner` and `claimed_territory` flags on
 * each `live_battle_participants` row, and keep `live_battles.winner_gang_id`
 * in sync with the territory claimer (or the first winner) as a legacy fallback.
 *
 * Pass an empty array (or omit `winners`) to record a draw — every flag is cleared
 * and `winner_gang_id` is set to NULL.
 */
export async function setLiveBattleWinners(
  liveBattleId: string,
  winners: Array<{ gang_id: string; claimed_territory?: boolean }>
): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const auth = await verifyLiveBattleManager(liveBattleId, user.id);
    if (!auth.authorized) return { success: false, error: auth.error };

    const claimers = winners.filter((w) => w.claimed_territory === true);
    if (claimers.length > 1) {
      return { success: false, error: 'Only one winner can claim a territory' };
    }
    const claimerGangId = claimers[0]?.gang_id ?? null;

    const { data: liveBattleParticipants } = await supabase
      .from('live_battle_participants')
      .select('id, gang_id')
      .eq('live_battle_id', liveBattleId);

    if (!liveBattleParticipants) {
      return { success: false, error: 'Live battle has no participants' };
    }

    const winnerGangSet = new Set(winners.map((w) => w.gang_id));
    const invalidWinner = winners.find(
      (w) => !liveBattleParticipants.some((p) => p.gang_id === w.gang_id)
    );
    if (invalidWinner) {
      return { success: false, error: 'A selected winner is not a live battle participant' };
    }

    // Update each participant row. Doing this row-by-row keeps things simple
    // and avoids the awkward CASE statement that a single SQL update would need
    // to write different values for is_winner / claimed_territory per row.
    const updateResults = await Promise.all(
      liveBattleParticipants.map((p) =>
        supabase
          .from('live_battle_participants')
          .update({
            is_winner: winnerGangSet.has(p.gang_id),
            claimed_territory: claimerGangId !== null && p.gang_id === claimerGangId,
          })
          .eq('id', p.id)
      )
    );
    const failedUpdate = updateResults.find((r) => r.error);
    if (failedUpdate) {
      return {
        success: false,
        error: `Failed to update participant flags: ${failedUpdate.error!.message}`,
      };
    }

    // Legacy winner_gang_id: prefer the territory claimer; otherwise the first
    // winner; NULL for draws. Mirrors the campaign battle action.
    const legacyWinnerGangId: string | null =
      claimerGangId ?? winners[0]?.gang_id ?? null;
    const { error: liveBattleUpdateError } = await supabase
      .from('live_battles')
      .update({
        winner_gang_id: legacyWinnerGangId,
        updated_at: new Date().toISOString(),
      })
      .eq('id', liveBattleId);
    if (liveBattleUpdateError) {
      return { success: false, error: `Failed to update live battle: ${liveBattleUpdateError.message}` };
    }

    invalidateLiveBattle(liveBattleId);
    return { success: true };
  } catch (err) {
    console.error('Error setting live battle winners:', err);
    return { success: false, error: 'Failed to set winners' };
  }
}

/**
 * @deprecated Use `setLiveBattleWinners` to support multi-winner battles. This
 * thin shim is kept so existing callers that only know about a single winner
 * (or want to record a draw via `null`) continue to work.
 */
export async function setLiveBattleWinner(
  liveBattleId: string,
  winnerGangId: string | null
): Promise<{ success: boolean; error?: string }> {
  return setLiveBattleWinners(
    liveBattleId,
    winnerGangId ? [{ gang_id: winnerGangId, claimed_territory: false }] : []
  );
}

export async function advanceRound(
  liveBattleId: string,
  direction: 'forward' | 'back' = 'forward'
): Promise<{ success: boolean; newRound?: number; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const auth = await verifyLiveBattleParticipant(liveBattleId, user.id);
    if (!auth.authorized) return { success: false, error: auth.error };

    const serviceSupabase = createServiceRoleClient();

    const { data: liveBattle, error: liveBattleError } = await serviceSupabase
      .from('live_battles')
      .select('status, round')
      .eq('id', liveBattleId)
      .single();

    if (liveBattleError) return { success: false, error: liveBattleError.message };
    if (!liveBattle) return { success: false, error: 'Live battle not found' };
    if (liveBattle.status !== 'active')
      return { success: false, error: 'Live battle is not active' };
    if (direction === 'back' && liveBattle.round <= 1)
      return { success: false, error: 'Already at round 1' };

    const nextRound = direction === 'forward' ? liveBattle.round + 1 : liveBattle.round - 1;

    const { error: updateError } = await serviceSupabase
      .from('live_battles')
      .update({ round: nextRound, updated_at: new Date().toISOString() })
      .eq('id', liveBattleId);

    if (updateError) return { success: false, error: updateError.message };

    const { data: fighters, error: fightersError } = await serviceSupabase
      .from('live_battle_fighters')
      .select('id, fighter_id, live_battle_record')
      .eq('live_battle_id', liveBattleId);

    if (fightersError) {
      console.error('[advanceRound] Failed to load fighters after round advanced:', {
        liveBattleId,
        newRound: nextRound,
        error: fightersError.message,
      });
    } else if (fighters && fighters.length > 0) {
      const fighterIds = fighters.map((f) => f.fighter_id);
      const { data: fighterDetails, error: fighterDetailsError } = await serviceSupabase
        .from('fighters')
        .select('id, special_rules')
        .in('id', fighterIds);

      if (fighterDetailsError) {
        console.error('[advanceRound] Failed to load fighter details after round advanced:', {
          liveBattleId,
          newRound: nextRound,
          error: fighterDetailsError.message,
        });
      } else {
        const rulesMap = new Map(
          (fighterDetails ?? []).map((f: any) => [f.id, f.special_rules as string[] | null])
        );

        const activationResults = await Promise.all(
          fighters.map((f) => {
            const rules = rulesMap.get(f.fighter_id);
            const isDual = hasDualActivation(rules);
            // Injured fighters are Out of Action and fighters who left the
            // battlefield are out of play, so neither gets a fresh activation.
            // An injured fighter can still be granted one manually via
            // updateActivations; one who left must be put back in play first.
            const current = normalizeLiveBattleRecord(f.live_battle_record);
            const outOfPlay = current.injuries.length > 0 || current.left_battlefield === true;
            const record: LiveBattleRecord = { ...current, activations: outOfPlay ? 0 : isDual ? 2 : 1 };
            return serviceSupabase
              .from('live_battle_fighters')
              .update({ live_battle_record: record })
              .eq('id', f.id);
          })
        );

        const activationErrors = activationResults
          .map((result) => result.error)
          .filter((error): error is NonNullable<typeof error> => Boolean(error));
        if (activationErrors.length > 0) {
          console.error('[advanceRound] Activation refresh failed after round advanced:', {
            liveBattleId,
            newRound: nextRound,
            errors: activationErrors.map((error) => error.message),
          });
        }
      }
    }

    invalidateLiveBattle(liveBattleId);
    return { success: true, newRound: nextRound };
  } catch (err) {
    console.error('Error changing round:', err);
    return { success: false, error: 'Failed to change round' };
  }
}

// =============================================================================
// Participant Management
// =============================================================================

export async function toggleParticipantReady(
  liveBattleId: string,
  participantId: string
): Promise<{ success: boolean; battleStarted?: boolean; error?: string }> {
  try {
    const user = await getAuthenticatedUser(await createClient());

    const auth = await verifyLiveBattleParticipant(liveBattleId, user.id, participantId);
    if (!auth.authorized) return { success: false, error: auth.error };

    // A Ready in pre-battle may start the battle, which needs every gang's roster
    // for its crew value. Loaded before the transaction: a roster read takes a
    // pooled connection of its own, which must not wait while the row lock is held.
    const rosters = new Map<string, GangFighter[]>();
    const beforeToggle = await getAppDb().query.liveBattles.findFirst({
      columns: { status: true },
      where: eq(liveBattles.id, liveBattleId),
      with: { participants: { columns: { id: true, gang_id: true, ready: true } } },
    });
    const readying = !beforeToggle?.participants.find((p) => p.id === participantId)?.ready;
    if (beforeToggle?.status === 'pre_battle' && readying) {
      await Promise.all(
        beforeToggle.participants.map(async (p) =>
          rosters.set(p.gang_id, await getGangFightersList(p.gang_id, { expandLoadoutsForPrint: true }))
        )
      );
    }

    const outcome = await withUserWrite(user.id, async (tx) => {
      // Locked so that two players readying at once run one after the other,
      // and the second one sees the first one's Ready and starts the battle.
      const [liveBattle] = await tx
        .select({ status: liveBattles.status })
        .from(liveBattles)
        .where(eq(liveBattles.id, liveBattleId))
        .for('update');
      if (!liveBattle || (liveBattle.status !== 'pre_battle' && liveBattle.status !== 'post_battle'))
        return { error: 'Can only toggle ready during pre-battle or post-battle' };

      const [participant] = await tx
        .update(liveBattleParticipants)
        .set({ ready: sql`not coalesce(${liveBattleParticipants.ready}, false)` })
        .where(and(eq(liveBattleParticipants.id, participantId), eq(liveBattleParticipants.live_battle_id, liveBattleId)))
        .returning({ ready: liveBattleParticipants.ready });
      if (!participant) return { error: 'Participant not found' };
      if (!participant.ready || liveBattle.status !== 'pre_battle') return { battleStarted: false };

      const participants = await tx.query.liveBattleParticipants.findMany({
        columns: { id: true, gang_id: true, ready: true },
        where: eq(liveBattleParticipants.live_battle_id, liveBattleId),
        with: {
          gang: { columns: { rating: true } },
          fighters: {
            columns: { fighter_id: true, loadout_id: true },
            with: { fighter: { columns: { credits: true } } },
          },
        },
      });
      if (participants.length < 2 || !participants.every((p) => p.ready)) return { battleStarted: false };

      // Every gang's ratings are frozen as the battle starts, so reinforcements
      // and purchases during it don't change them. They go on the live battle row
      // because a player may not update the other gangs' participant rows.
      const startingRatings: Record<string, StartingRating> = {};
      for (const p of participants) {
        const roster = rosters.get(p.gang_id);
        // Throwing rolls the Ready back, so the player can simply press it again.
        if (!roster) throw new Error(`No roster loaded for gang ${p.gang_id}`);
        startingRatings[p.id] = { crew_rating: crewRating(p.fighters, roster), gang_rating: p.gang?.rating ?? 0 };
      }
      await tx
        .update(liveBattles)
        .set({ status: 'active', starting_ratings: startingRatings, updated_at: new Date().toISOString() })
        .where(eq(liveBattles.id, liveBattleId));
      return { battleStarted: true };
    });
    if ('error' in outcome) return { success: false, error: outcome.error };

    invalidateLiveBattle(liveBattleId);
    return { success: true, battleStarted: outcome.battleStarted };
  } catch (err) {
    console.error('Error toggling ready:', err);
    return { success: false, error: 'Failed to toggle ready' };
  }
}

export async function changeLiveBattlePhase(
  liveBattleId: string,
  direction: 'forward' | 'back'
): Promise<{ success: boolean; error?: string }> {
  try {
    const user = await getAuthenticatedUser(await createClient());

    const auth = await verifyLiveBattleManager(liveBattleId, user.id);
    if (!auth.authorized) return { success: false, error: auth.error };

    const transitions: Record<string, Record<string, LiveBattleStatus>> = {
      forward: { active: 'post_battle' },
      back: { active: 'pre_battle', post_battle: 'active' },
    };

    const outcome = await withUserWrite(user.id, async (tx) => {
      // Locked so that two phase changes at once can't both decide from the same status.
      const [liveBattle] = await tx
        .select({ status: liveBattles.status })
        .from(liveBattles)
        .where(eq(liveBattles.id, liveBattleId))
        .for('update');
      if (!liveBattle) return { error: 'Live battle not found' };

      const targetStatus = transitions[direction]?.[liveBattle.status];
      if (!targetStatus) return { error: 'Invalid phase transition' };

      await tx
        .update(liveBattles)
        .set({
          status: targetStatus,
          // Crews can change again in pre-battle, so the ratings are frozen anew at the next start.
          ...(targetStatus === 'pre_battle' && { starting_ratings: null }),
          updated_at: new Date().toISOString(),
        })
        .where(eq(liveBattles.id, liveBattleId));
      await tx
        .update(liveBattleParticipants)
        .set({ ready: false })
        .where(eq(liveBattleParticipants.live_battle_id, liveBattleId));
      return {};
    });
    if ('error' in outcome) return { success: false, error: outcome.error };

    invalidateLiveBattle(liveBattleId);
    return { success: true };
  } catch (err) {
    console.error('Error changing live battle phase:', err);
    return { success: false, error: 'Failed to change live battle phase' };
  }
}

// Completing the live battle files the challenge with the live battle's gangs, so they must stay the challenge's.
const CHALLENGE_GANGS_FIXED = "This live battle plays a challenge, so its gangs can't change. Cancel the live battle to change the challenge.";

export async function addParticipant(params: {
  live_battle_id: string;
  gang_id: string;
  user_id: string;
  role?: 'attacker' | 'defender' | 'none';
}): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const currentUser = await getAuthenticatedUser(supabase);

    const { data: currentProfile } = await supabase
      .from('profiles')
      .select('username')
      .eq('id', currentUser.id)
      .single();
    const senderName = currentProfile?.username || 'Someone';

    // Verify live battle exists and is active
    const { data: liveBattle } = await supabase
      .from('live_battles')
      .select('id, status, campaign_id, created_by, campaign_battle_id, editions:edition_id ( slug )')
      .eq('id', params.live_battle_id)
      .single();

    if (!liveBattle) return { success: false, error: 'Live battle not found' };
    if (liveBattle.status !== 'pre_battle')
      return { success: false, error: 'Can only add players during pre-battle' };
    if (!(await canManageLiveBattle(currentUser.id, liveBattle)))
      return { success: false, error: 'Only the live battle creator or an arbitrator can add participants' };
    if (liveBattle.campaign_battle_id) return { success: false, error: CHALLENGE_GANGS_FIXED };

    // Validate gang belongs to the specified user
    const { data: gangOwner } = await supabase
      .from('gangs')
      .select(`user_id, ${GANG_EDITION_SELECT}`)
      .eq('id', params.gang_id)
      .single();
    if (gangOwner?.user_id !== params.user_id)
      return { success: false, error: 'User does not own this gang' };

    // The live battle's ruleset is already fixed; a gang from another edition would
    // play by rules the live battle is not running. Same guard as createLiveBattle,
    // against the live battle rather than the other participants.
    if (editionsConflict((liveBattle as any).editions?.slug, gangEditionSlug(gangOwner))) {
      return {
        success: false,
        error: 'This gang is from a different edition than the battle',
      };
    }

    // If campaign live battle, validate gang is in the campaign
    if (liveBattle.campaign_id) {
      const { data: campaignGang } = await supabase
        .from('campaign_gangs')
        .select('id')
        .eq('campaign_id', liveBattle.campaign_id)
        .eq('gang_id', params.gang_id)
        .maybeSingle();

      if (!campaignGang)
        return { success: false, error: 'Gang is not in this campaign' };
    }

    const { error } = await supabase
      .from('live_battle_participants')
      .insert({
        live_battle_id: params.live_battle_id,
        user_id: params.user_id,
        gang_id: params.gang_id,
        role: params.role || 'none',
      });

    if (error) {
      if (error.code === '23505')
        return { success: false, error: 'Gang is already in this live battle' };
      return { success: false, error: error.message };
    }

    await supabase
      .from('live_battle_participants')
      .update({ ready: false })
      .eq('live_battle_id', params.live_battle_id);

    invalidateLiveBattle(params.live_battle_id);
    invalidateLiveBattles(params.gang_id);

    // Send notification if adding someone else
    if (params.user_id !== currentUser.id) {
      await supabase.from('notifications').insert({
        receiver_id: params.user_id,
        sender_id: currentUser.id,
        type: 'battle_invite',
        text: `${senderName} invited you to a live battle.`,
        link: `/gang/${params.gang_id}/live-battle/${params.live_battle_id}`,
        dismissed: false,
      });
    }

    return { success: true };
  } catch (err) {
    console.error('Error adding participant:', err);
    return { success: false, error: 'Failed to add participant' };
  }
}

export async function removeParticipant(
  liveBattleId: string,
  participantId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    // Allow live battle creator or self-removal
    const { data: participant } = await supabase
      .from('live_battle_participants')
      .select('user_id, gang_id, live_battles(campaign_battle_id)')
      .eq('id', participantId)
      .eq('live_battle_id', liveBattleId)
      .single();

    if (!participant) return { success: false, error: 'Participant not found' };

    const isSelfRemoval = participant.user_id === user.id;
    if (!isSelfRemoval) {
      const auth = await verifyLiveBattleManager(liveBattleId, user.id);
      if (!auth.authorized) return { success: false, error: 'Only the live battle creator or an arbitrator can remove other participants' };
    }

    const liveBattle = Array.isArray(participant.live_battles)
      ? participant.live_battles[0]
      : participant.live_battles;
    if (liveBattle?.campaign_battle_id) return { success: false, error: CHALLENGE_GANGS_FIXED };

    const { error } = await supabase
      .from('live_battle_participants')
      .delete()
      .eq('id', participantId)
      .eq('live_battle_id', liveBattleId);

    if (error) return { success: false, error: error.message };

    invalidateLiveBattle(liveBattleId);
    invalidateLiveBattles(participant.gang_id);
    return { success: true };
  } catch (err) {
    console.error('Error removing participant:', err);
    return { success: false, error: 'Failed to remove participant' };
  }
}

export async function updateParticipantRole(
  liveBattleId: string,
  participantId: string,
  role: 'attacker' | 'defender' | 'none'
): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const { data: liveBattle } = await supabase
      .from('live_battles')
      .select('id, status, created_by, campaign_id')
      .eq('id', liveBattleId)
      .single();

    if (!liveBattle) return { success: false, error: 'Live battle not found' };
    if (liveBattle.status !== 'pre_battle')
      return { success: false, error: 'Roles can only be changed during pre-battle' };

    const { data: participant } = await supabase
      .from('live_battle_participants')
      .select('user_id')
      .eq('id', participantId)
      .eq('live_battle_id', liveBattleId)
      .single();

    if (!participant) return { success: false, error: 'Participant not found' };

    if (participant.user_id !== user.id && !(await canManageLiveBattle(user.id, liveBattle)))
      return { success: false, error: 'Not authorized to change this role' };

    const { error } = await supabase
      .from('live_battle_participants')
      .update({ role })
      .eq('id', participantId)
      .eq('live_battle_id', liveBattleId);

    if (error) return { success: false, error: error.message };

    invalidateLiveBattle(liveBattleId);
    return { success: true };
  } catch (err) {
    console.error('Error updating participant role:', err);
    return { success: false, error: 'Failed to update role' };
  }
}

/**
 * N26: a gang's Side Job, rolled before the battle by its owner (or whoever
 * manages the live battle), like its role: an entry, a custom name, or neither
 * to clear it. Changing it clears its completion.
 */
export async function updateParticipantSideJob(
  liveBattleId: string,
  participantId: string,
  sideJob: Pick<ParticipantSideJob, 'side_job_id' | 'side_job_name'>
): Promise<{ success: boolean; error?: string }> {
  try {
    const { side_job_id = null, side_job_name = null } = participantSideJob(sideJob);
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const [{ data: liveBattle }, { data: participant }] = await Promise.all([
      supabase
        .from('live_battles')
        .select('id, status, created_by, campaign_id, edition_id')
        .eq('id', liveBattleId)
        .single(),
      supabase
        .from('live_battle_participants')
        .select('user_id, gang_id')
        .eq('id', participantId)
        .eq('live_battle_id', liveBattleId)
        .single(),
    ]);

    if (!liveBattle) return { success: false, error: 'Live battle not found' };
    if (liveBattle.status !== 'pre_battle')
      return { success: false, error: 'Side Jobs can only be changed during pre-battle' };
    if (!participant) return { success: false, error: 'Participant not found' };
    if (participant.user_id !== user.id && !(await canManageLiveBattle(user.id, liveBattle)))
      return { success: false, error: 'Not authorized to change this Side Job' };

    const check = await checkScenarioParts(
      supabase,
      async () => liveBattle.edition_id,
      {},
      [{ gang_id: participant.gang_id, side_job_id }]
    );
    if ('error' in check) return { success: false, error: check.error };

    const { error } = await supabase
      .from('live_battle_participants')
      .update({ side_job_id, side_job_name, side_job_completed: false })
      .eq('id', participantId)
      .eq('live_battle_id', liveBattleId);

    if (error) return { success: false, error: error.message };

    invalidateLiveBattle(liveBattleId);
    return { success: true };
  } catch (err) {
    console.error('Error updating side job:', err);
    return { success: false, error: 'Failed to update Side Job' };
  }
}

/** N26: whether a gang completed its Side Job, recorded after the battle like its credits. */
export async function setSideJobCompleted(
  liveBattleId: string,
  participantId: string,
  completed: boolean
): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const auth = await verifyLiveBattleParticipant(liveBattleId, user.id, participantId);
    if (!auth.authorized) return { success: false, error: auth.error };

    const [{ data: liveBattle }, { data: participant }] = await Promise.all([
      supabase.from('live_battles').select('status').eq('id', liveBattleId).single(),
      supabase
        .from('live_battle_participants')
        .select('side_job_id, side_job_name')
        .eq('id', participantId)
        .eq('live_battle_id', liveBattleId)
        .single(),
    ]);
    if (liveBattle?.status !== 'post_battle')
      return { success: false, error: 'A Side Job can only be completed after the battle' };
    // Only a gang with a Side Job, rolled or custom, can have completed it. The
    // update checks the one read is still there. (PostgREST also filters the
    // rows an update returns, so an `or` of both columns breaks `.select('id')`.)
    const sideJobColumn = participant?.side_job_id ? 'side_job_id' : participant?.side_job_name ? 'side_job_name' : null;
    if (!sideJobColumn) return { success: false, error: 'This gang has no Side Job' };

    const { data: updated, error } = await supabase
      .from('live_battle_participants')
      .update({ side_job_completed: completed })
      .eq('id', participantId)
      .eq('live_battle_id', liveBattleId)
      .not(sideJobColumn, 'is', null)
      .select('id');

    if (error) return { success: false, error: error.message };
    if (!updated?.length) return { success: false, error: 'This gang has no Side Job' };

    invalidateLiveBattle(liveBattleId);
    return { success: true };
  } catch (err) {
    console.error('Error setting side job completed:', err);
    return { success: false, error: 'Failed to update Side Job' };
  }
}

// =============================================================================
// Fighter Management
// =============================================================================

export async function removeFighterFromLiveBattle(
  liveBattleId: string,
  fighterId: string,
  participantId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const auth = await verifyLiveBattleParticipant(liveBattleId, user.id, participantId);
    if (!auth.authorized) return { success: false, error: auth.error };

    const { data: liveBattle } = await supabase
      .from('live_battles')
      .select('status')
      .eq('id', liveBattleId)
      .single();
    if (liveBattle?.status !== 'pre_battle')
      return { success: false, error: 'Crew can only be changed during pre-battle' };

    const { data: deleted, error } = await supabase
      .from('live_battle_fighters')
      .delete()
      .eq('live_battle_id', liveBattleId)
      .eq('fighter_id', fighterId)
      .eq('participant_id', auth.participantId!)
      .select('id');

    if (error) return { success: false, error: error.message };
    if (!deleted || deleted.length === 0)
      return { success: false, error: 'Fighter not found in your crew' };

    invalidateLiveBattle(liveBattleId);
    return { success: true };
  } catch (err) {
    console.error('Error removing fighter:', err);
    return { success: false, error: 'Failed to remove fighter' };
  }
}

export async function updateFighterLoadout(
  liveBattleId: string,
  fighterId: string,
  loadoutId: string | undefined,
  participantId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const auth = await verifyLiveBattleParticipant(liveBattleId, user.id, participantId);
    if (!auth.authorized) return { success: false, error: auth.error };

    const { data: liveBattle } = await supabase
      .from('live_battles')
      .select('status')
      .eq('id', liveBattleId)
      .single();
    if (liveBattle?.status !== 'pre_battle')
      return { success: false, error: 'Crew can only be changed during pre-battle' };

    const { data: updated, error } = await supabase
      .from('live_battle_fighters')
      .update({ loadout_id: loadoutId ?? null })
      .eq('live_battle_id', liveBattleId)
      .eq('fighter_id', fighterId)
      .eq('participant_id', auth.participantId!)
      .select('id');

    if (error) return { success: false, error: error.message };
    if (!updated || updated.length === 0)
      return { success: false, error: 'Fighter not found in your crew' };

    invalidateLiveBattle(liveBattleId);
    return { success: true };
  } catch (err) {
    console.error('Error updating fighter loadout:', err);
    return { success: false, error: 'Failed to update loadout' };
  }
}

type LiveBattleFighterSource = { special_rules: string[] | null; starting_xp: number | null };

/**
 * The given fighters from the participant's gang, for adding them to the
 * live battle. Fails if any of them is in another gang.
 */
async function loadParticipantFighters(
  supabase: Awaited<ReturnType<typeof createClient>>,
  participantId: string,
  fighterIds: string[]
): Promise<{ fighters: Map<string, LiveBattleFighterSource> } | { error: string }> {
  const { data: participant } = await supabase
    .from('live_battle_participants')
    .select('gang_id')
    .eq('id', participantId)
    .single();
  if (!participant) return { error: 'Participant not found' };

  const { data: validFighters } = await supabase
    .from('fighters')
    .select('id, special_rules, starting_xp')
    .eq('gang_id', participant.gang_id)
    .in('id', fighterIds);
  const fighters = new Map<string, LiveBattleFighterSource>(
    (validFighters ?? []).map((f: any) => [f.id, { special_rules: f.special_rules ?? null, starting_xp: f.starting_xp ?? null }])
  );
  if (fighterIds.some((id) => !fighters.has(id)))
    return { error: 'One or more fighters do not belong to your gang' };
  return { fighters };
}

export async function bulkAddFightersToLiveBattle(params: {
  live_battle_id: string;
  participant_id: string;
  fighter_entries: { fighter_id: string; loadout_id?: string }[];
}): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const auth = await verifyLiveBattleParticipant(params.live_battle_id, user.id, params.participant_id);
    if (!auth.authorized) return { success: false, error: auth.error };

    const { data: liveBattle } = await supabase
      .from('live_battles')
      .select('status')
      .eq('id', params.live_battle_id)
      .single();
    // Reinforcements join during the battle; changing the crew otherwise stays pre-battle only.
    if (liveBattle?.status !== 'pre_battle' && liveBattle?.status !== 'active')
      return { success: false, error: 'Fighters can only be added before or during the battle' };

    const loaded = await loadParticipantFighters(
      supabase,
      auth.participantId!,
      params.fighter_entries.map((e) => e.fighter_id)
    );
    if ('error' in loaded) return { success: false, error: loaded.error };

    const rows = params.fighter_entries.map((entry) => {
      return {
        live_battle_id: params.live_battle_id,
        participant_id: auth.participantId!,
        fighter_id: entry.fighter_id,
        ...(entry.loadout_id ? { loadout_id: entry.loadout_id } : {}),
        live_battle_record: newLiveBattleRecord(loaded.fighters.get(entry.fighter_id)!),
      };
    });

    const { error } = await supabase
      .from('live_battle_fighters')
      // Never overwrite a fighter already in the crew: that would reset its live battle record.
      .upsert(rows, { onConflict: 'live_battle_id,fighter_id', ignoreDuplicates: true });

    if (error) return { success: false, error: error.message };

    invalidateLiveBattle(params.live_battle_id);
    return { success: true };
  } catch (err) {
    console.error('Error bulk adding fighters:', err);
    return { success: false, error: 'Failed to add fighters' };
  }
}

/**
 * Post-battle: adds gang fighters who weren't in the crew (e.g. reinforcements)
 * with the participation XP they earned, which completion pays with the crew's.
 * Fighters already in the live battle are left as they are.
 */
export async function addParticipationXpFighters(params: {
  live_battle_id: string;
  participant_id: string;
  fighter_entries: { fighter_id: string; participation_xp: number }[];
}): Promise<{ success: boolean; error?: string }> {
  try {
    if (params.fighter_entries.some((e) => !Number.isInteger(e.participation_xp) || e.participation_xp < 1))
      return { success: false, error: 'Participation XP must be a whole number of 1 or more' };

    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const auth = await verifyLiveBattleParticipant(params.live_battle_id, user.id, params.participant_id);
    if (!auth.authorized) return { success: false, error: auth.error };

    const { data: liveBattle } = await supabase
      .from('live_battles')
      .select('status')
      .eq('id', params.live_battle_id)
      .single();
    if (liveBattle?.status !== 'post_battle')
      return { success: false, error: 'Fighters can only be added for participation XP during post-battle' };

    const loaded = await loadParticipantFighters(
      supabase,
      auth.participantId!,
      params.fighter_entries.map((e) => e.fighter_id)
    );
    if ('error' in loaded) return { success: false, error: loaded.error };

    const rows = params.fighter_entries.map((entry) => ({
      live_battle_id: params.live_battle_id,
      participant_id: auth.participantId!,
      fighter_id: entry.fighter_id,
      live_battle_record: {
        ...newLiveBattleRecord(loaded.fighters.get(entry.fighter_id)!, entry.participation_xp),
        participation_xp_confirmed: true,
      },
    }));

    const { error } = await supabase
      .from('live_battle_fighters')
      .upsert(rows, { onConflict: 'live_battle_id,fighter_id', ignoreDuplicates: true });

    if (error) return { success: false, error: error.message };

    invalidateLiveBattle(params.live_battle_id);
    return { success: true };
  } catch (err) {
    console.error('Error adding fighters for participation XP:', err);
    return { success: false, error: 'Failed to add fighters' };
  }
}

// =============================================================================
// Live Battle Record — XP & Injury Tracking
// =============================================================================

/**
 * One read-modify-write of a fighter's live battle record, in one transaction
 * as the user. The row is locked while it is changed, so two quick edits made
 * through here can't overwrite each other (advanceRound and completeLiveBattle
 * still write the record without the lock). The UPDATE policy (admin, the
 * campaign's arbitrators or the fighter's own player) also applies to the
 * locking read, so a fighter the user may not change reads as not found.
 */
async function withLiveBattleRecord(
  liveBattleFighterId: string,
  updateFn: (record: LiveBattleRecord, editionSlug: string | null) => LiveBattleRecord | { error: string }
): Promise<{ success: boolean; error?: string }> {
  try {
    const user = await getAuthenticatedUser(await createClient());

    const outcome = await withUserWrite(user.id, async (tx) => {
      const [fighter] = await tx
        .select({
          record: liveBattleFighters.live_battle_record,
          liveBattleId: liveBattleFighters.live_battle_id,
          editionSlug: editions.slug,
        })
        .from(liveBattleFighters)
        .innerJoin(liveBattles, eq(liveBattles.id, liveBattleFighters.live_battle_id))
        .leftJoin(editions, eq(editions.id, liveBattles.edition_id))
        .where(eq(liveBattleFighters.id, liveBattleFighterId))
        .for('update', { of: liveBattleFighters });
      if (!fighter) return { error: 'Fighter not found' };

      const result = updateFn(normalizeLiveBattleRecord(fighter.record), fighter.editionSlug);
      if ('error' in result) return result;

      await tx
        .update(liveBattleFighters)
        .set({ live_battle_record: result })
        .where(eq(liveBattleFighters.id, liveBattleFighterId));
      return { liveBattleId: fighter.liveBattleId };
    });
    if ('error' in outcome) return { success: false, error: outcome.error };

    invalidateLiveBattle(outcome.liveBattleId);
    return { success: true };
  } catch (err) {
    console.error('Error updating live battle record:', err);
    return { success: false, error: 'Failed to update fighter' };
  }
}

export async function updateLiveBattleXp(params: {
  live_battle_fighter_id: string;
  xp_earned: number;
}): Promise<{ success: boolean; error?: string }> {
  return withLiveBattleRecord(params.live_battle_fighter_id, (record) => ({
    ...record,
    xp_earned: params.xp_earned,
  }));
}

export async function updateLiveBattleParticipationXp(params: {
  live_battle_fighter_id: string;
  participation_xp: number;
}): Promise<{ success: boolean; error?: string }> {
  if (!Number.isInteger(params.participation_xp) || params.participation_xp < 0)
    return { success: false, error: 'Participation XP must be a whole number of 0 or more' };
  return withLiveBattleRecord(params.live_battle_fighter_id, (record) =>
    record.participation_xp_awarded
      ? { error: 'Participation XP was already added to this fighter' }
      : { ...record, participation_xp: params.participation_xp, participation_xp_confirmed: true }
  );
}

/**
 * Saves the Fighter Actions modal's Confirm as one read-modify-write of the
 * record: the conditions and, on N26, whether the fighter left the battlefield.
 */
export async function updateLiveBattleConditions(params: {
  live_battle_fighter_id: string;
  conditions: LiveBattleCondition[];
  left_battlefield?: boolean;
}): Promise<{ success: boolean; error?: string }> {
  // A server action accepts any JSON, so anything but `true` reads as false.
  const leftBattlefield =
    params.left_battlefield === undefined ? undefined : params.left_battlefield === true;
  return withLiveBattleRecord(
    params.live_battle_fighter_id,
    (record, editionSlug) => {
      if (leftBattlefield !== undefined && !canLeaveBattlefield(editionSlug))
        return { error: 'Leaving the battlefield is not available in this edition' };
      return applyConditionsUpdate(record, params.conditions, leftBattlefield);
    }
  );
}

export async function updateActivations(params: {
  live_battle_fighter_id: string;
  activations: number;
}): Promise<{ success: boolean; error?: string }> {
  return withLiveBattleRecord(params.live_battle_fighter_id, (record) => ({
    ...record,
    activations: params.activations,
  }));
}

export async function addLiveBattleInjury(params: {
  live_battle_fighter_id: string;
  injury: LiveBattleInjuryRecord;
}): Promise<{ success: boolean; error?: string }> {
  return withLiveBattleRecord(params.live_battle_fighter_id, (record) => ({
    ...record,
    injuries: [...record.injuries, params.injury],
  }));
}

/**
 * Removes a lasting injury added in this battle from the fighter and from the
 * live battle record. One already deleted on the fighter page only leaves the record.
 * The fighter is deleted from first, so the record's read-modify-write stays short.
 */
export async function removeLiveBattleInjury(params: {
  live_battle_fighter_id: string;
  injury_id: string;
}): Promise<{ success: boolean; error?: string }> {
  const supabase = await createClient();
  const { data: liveBattleFighter, error: fetchError } = await supabase
    .from('live_battle_fighters')
    .select('fighter_id, live_battle_record')
    .eq('id', params.live_battle_fighter_id)
    .single();
  if (fetchError || !liveBattleFighter) return { success: false, error: 'Fighter not found' };
  if (!normalizeLiveBattleRecord(liveBattleFighter.live_battle_record).injuries.some((i) => i.fighter_effect_id === params.injury_id))
    return { success: false, error: 'Injury not found' };

  const { data: effect, error: effectError } = await supabase
    .from('fighter_effects')
    .select('id')
    .eq('id', params.injury_id)
    .eq('fighter_id', liveBattleFighter.fighter_id)
    .maybeSingle();
  if (effectError) return { success: false, error: effectError.message };
  if (effect) {
    const deleted = await deleteFighterInjury({ fighter_id: liveBattleFighter.fighter_id, injury_id: params.injury_id });
    if (!deleted.success) return { success: false, error: deleted.error ?? 'Failed to remove the injury' };
  }

  return withLiveBattleRecord(params.live_battle_fighter_id, (record) => ({
    ...record,
    injuries: record.injuries.filter((i) => i.fighter_effect_id !== params.injury_id),
  }));
}

export async function updateLiveBattleNote(params: {
  live_battle_fighter_id: string;
  note: string;
}): Promise<{ success: boolean; error?: string }> {
  return withLiveBattleRecord(params.live_battle_fighter_id, (record) => ({
    ...record,
    note: params.note || undefined,
  }));
}

// =============================================================================
// Gang Outcomes — Applied Directly
// =============================================================================

export async function updateGangOutcome(params: {
  participant_id: string;
  gang_id: string;
  credits_change?: number;
  credits_operation?: 'add' | 'subtract';
  reputation_change?: number;
  reputation_operation?: 'add' | 'subtract';
}): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const { data: participant, error: fetchError } = await supabase
      .from('live_battle_participants')
      .select('live_battle_id, credits_earned, reputation_change')
      .eq('id', params.participant_id)
      .single();

    if (fetchError || !participant)
      return { success: false, error: 'Participant not found' };

    const auth = await verifyLiveBattleParticipant(participant.live_battle_id, user.id, params.participant_id);
    if (!auth.authorized) return { success: false, error: auth.error };

    const gangUpdateParams: {
      gang_id: string;
      credits?: number;
      credits_operation?: 'add' | 'subtract';
      reputation?: number;
      reputation_operation?: 'add' | 'subtract';
    } = { gang_id: params.gang_id };
    const liveBattleUpdate: Record<string, number> = {};

    if (params.credits_change !== undefined && params.credits_operation) {
      gangUpdateParams.credits = params.credits_change;
      gangUpdateParams.credits_operation = params.credits_operation;
      const delta = params.credits_operation === 'add' ? params.credits_change : -params.credits_change;
      liveBattleUpdate.credits_earned = participant.credits_earned + delta;
    }

    if (params.reputation_change !== undefined && params.reputation_operation) {
      gangUpdateParams.reputation = params.reputation_change;
      gangUpdateParams.reputation_operation = params.reputation_operation;
      const delta = params.reputation_operation === 'add' ? params.reputation_change : -params.reputation_change;
      liveBattleUpdate.reputation_change = participant.reputation_change + delta;
    }

    const gangResult = await updateGang(gangUpdateParams);
    if (!gangResult.success) return { success: false, error: gangResult.error };

    if (Object.keys(liveBattleUpdate).length > 0) {
      await supabase
        .from('live_battle_participants')
        .update(liveBattleUpdate)
        .eq('id', params.participant_id);
    }

    await supabase
      .from('live_battles')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', participant.live_battle_id);

    invalidateLiveBattle(participant.live_battle_id);
    return { success: true };
  } catch (err) {
    console.error('Error updating gang outcome:', err);
    return { success: false, error: 'Failed to update gang outcome' };
  }
}

// =============================================================================
// Resource Outcomes — Campaign Resources
// =============================================================================

export async function updateParticipantResources(params: {
  participant_id: string;
  gang_id: string;
  campaign_gang_id: string;
  resource: {
    resource_id: string;
    resource_name: string;
    is_custom: boolean;
    quantity_delta: number;
  };
}): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const { data: participant, error: fetchError } = await supabase
      .from('live_battle_participants')
      .select('live_battle_id, resource_changes')
      .eq('id', params.participant_id)
      .single();

    if (fetchError || !participant)
      return { success: false, error: 'Participant not found' };

    const auth = await verifyLiveBattleParticipant(participant.live_battle_id, user.id, params.participant_id);
    if (!auth.authorized) return { success: false, error: auth.error };

    const gangResult = await updateGang({
      gang_id: params.gang_id,
      campaign_gang_id: params.campaign_gang_id,
      resources: [params.resource],
    });
    if (!gangResult.success) return { success: false, error: gangResult.error };

    const existing: Array<{
      resource_id: string;
      resource_name: string;
      is_custom: boolean;
      quantity_delta: number;
    }> = participant.resource_changes ?? [];

    const idx = existing.findIndex((r) => r.resource_id === params.resource.resource_id);
    if (idx >= 0) {
      existing[idx] = {
        ...existing[idx],
        quantity_delta: existing[idx].quantity_delta + params.resource.quantity_delta,
      };
    } else {
      existing.push({
        resource_id: params.resource.resource_id,
        resource_name: params.resource.resource_name,
        is_custom: params.resource.is_custom,
        quantity_delta: params.resource.quantity_delta,
      });
    }

    await supabase
      .from('live_battle_participants')
      .update({ resource_changes: existing })
      .eq('id', params.participant_id);

    await supabase
      .from('live_battles')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', participant.live_battle_id);

    invalidateLiveBattle(participant.live_battle_id);
    return { success: true };
  } catch (err) {
    console.error('Error updating participant resources:', err);
    return { success: false, error: 'Failed to update resources' };
  }
}

// =============================================================================
// Complete Live Battle
// =============================================================================

export async function completeLiveBattle(
  liveBattleId: string,
  options?: { campaign_territory_id?: string; note?: string; cycle?: number | null }
): Promise<{
  success: boolean;
  campaign_battle_id?: string;
  error?: string;
  /** The battle completed, but some participation XP couldn't be added. */
  participation_xp_error?: string;
}> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const auth = await verifyLiveBattleManager(liveBattleId, user.id);
    if (!auth.authorized) return { success: false, error: auth.error };

    // Parallel fetch: live battle, participants, profile, and territory name (if applicable)
    const [
      { data: liveBattle },
      { data: allParticipants, error: participantsError },
      { data: userProfile },
      territoryResult,
    ] = await Promise.all([
      supabase
        .from('live_battles')
        .select(`
          status, campaign_id, scenario, deployment_id, objective_id, crew_selection_id,
          deployment_name, objective_name, crew_selection_name, ${LIVE_BATTLE_SCENARIO_PARTS_SELECT},
          winner_gang_id, created_at, campaign_battle_id,
          challenge:campaign_battle_id (
            scenario, deployment_id, objective_id, crew_selection_id, deployment_name, objective_name, crew_selection_name,
            note, participants,
            campaign_territory_id, cycle, status
          )
        `)
        .eq('id', liveBattleId)
        .single(),
      supabase
        .from('live_battle_participants')
        .select('id, gang_id, user_id, role, is_winner, claimed_territory, side_job_id, side_job_name, side_job_completed')
        .eq('live_battle_id', liveBattleId),
      supabase.from('profiles').select('username').eq('id', user.id).single(),
      options?.campaign_territory_id
        ? supabase
            .from('campaign_territories')
            .select('territory_name, territory_id, gang_id')
            .eq('id', options.campaign_territory_id)
            .single()
        : Promise.resolve({ data: null }),
    ]);

    if (!liveBattle) return { success: false, error: 'Live battle not found' };
    if (liveBattle.status !== 'post_battle')
      return { success: false, error: 'Live battle must be in post-battle to complete' };
    if (participantsError || !allParticipants)
      return { success: false, error: 'Failed to load live battle participants' };

    const senderName = userProfile?.username || 'Someone';
    const claimed_territory = territoryResult?.data?.territory_name ?? null;
    const territoryIsCustom = territoryResult?.data ? !territoryResult.data.territory_id : false;

    // Derive the effective winner set
    const flaggedWinnerIds: string[] =
      allParticipants
        .filter((p) => p.is_winner === true)
        .map((p) => p.gang_id);
    const effectiveWinnerIds: string[] =
      flaggedWinnerIds.length > 0
        ? flaggedWinnerIds
        : liveBattle.winner_gang_id
          ? [liveBattle.winner_gang_id]
          : [];
    const winnerGangSet = new Set(effectiveWinnerIds);
    const claimerGangId: string | null =
      allParticipants.find((p) => p.claimed_territory === true)?.gang_id
      ?? liveBattle.winner_gang_id
      ?? null;

    // --- Campaign battle log (inline write, no createBattleLog call) ---
    // A live battle played from a challenge files that challenge; any other inserts a new log.
    const challenge = Array.isArray(liveBattle.challenge) ? liveBattle.challenge[0] : liveBattle.challenge;
    if (challenge?.status === 'played')
      return { success: false, error: 'This challenge has already been filed as played' };

    // N26: what the live battle rolled, checked as it was set.
    const scenarioParts = Object.fromEntries(
      SCENARIO_PARTS.flatMap(({ key, nameKey }) => [[key, liveBattle[key] ?? null], [nameKey, liveBattle[nameKey] ?? null]])
    );
    // The name embeds are to-one, though typed as lists.
    const scenarioLabel = liveBattleScenarioLabel(liveBattle as any);

    let campaign_battle_id: string | undefined = liveBattle.campaign_battle_id ?? undefined;
    let dispossessedGangId: string | null = null;
    let claimedTerritory = false;
    // Undoes the log write if a later step fails.
    let rollbackBattleLog = async () => {};
    if (liveBattle.campaign_id) {
      const battleParticipants = allParticipants.map((p) => ({
        role: p.role,
        gang_id: p.gang_id,
        is_winner: winnerGangSet.has(p.gang_id),
        claimed_territory: claimerGangId !== null && p.gang_id === claimerGangId,
        ...participantSideJob(p),
      }));
      const battleLog = {
        scenario: liveBattle.scenario || null,
        ...scenarioParts,
        note: options?.note || null,
        participants: JSON.stringify(battleParticipants),
        campaign_territory_id: options?.campaign_territory_id || null,
        cycle: options?.cycle ?? null,
      };

      if (challenge) {
        // Keeps the challenge's date, as filing it by hand does. The status guard lets
        // only one filing win, so the rollback below never undoes someone else's.
        const { data: filed, error: battleError } = await supabase
          .from('campaign_battles')
          .update({ ...battleLog, status: 'played', updated_at: new Date().toISOString() })
          .eq('id', campaign_battle_id!)
          .neq('status', 'played')
          .select('id');

        if (battleError || !filed?.length) {
          if (battleError) console.error('Error filing challenge battle log:', battleError);
          return { success: false, error: 'Failed to file the challenge battle log' };
        }
        rollbackBattleLog = async () => {
          const { error: restoreError } = await supabase
            .from('campaign_battles')
            .update(challenge)
            .eq('id', campaign_battle_id!);
          if (restoreError) console.error('Failed to restore challenge battle log:', restoreError);
        };
      } else {
        const { data: battle, error: battleError } = await supabase
          .from('campaign_battles')
          .insert([{
            ...battleLog,
            campaign_id: liveBattle.campaign_id,
            created_at: liveBattle.created_at ?? new Date().toISOString(),
          }])
          .select('id')
          .single();

        if (battleError) {
          console.error('Error creating campaign battle log:', battleError);
          return { success: false, error: 'Failed to create campaign battle log' };
        }
        campaign_battle_id = battle.id;
        rollbackBattleLog = async () => {
          const { error: deleteError } = await supabase.from('campaign_battles').delete().eq('id', battle.id);
          if (deleteError) console.error('Failed to rollback campaign battle:', deleteError);
        };
      }

      // Claim territory in same flow
      const claimTerritoryId = claimerGangId ? options?.campaign_territory_id : undefined;
      claimedTerritory = !!claimTerritoryId;
      if (claimTerritoryId) {
        // Who held it, read with the territory above: their log and campaign tab need it
        const previousHolderId = territoryResult?.data?.gang_id;
        if (previousHolderId && previousHolderId !== claimerGangId) {
          dispossessedGangId = previousHolderId;
        }

        const { error: claimError } = await supabase
          .from('campaign_territories')
          .update({ gang_id: claimerGangId })
          .eq('id', claimTerritoryId)
          .eq('campaign_id', liveBattle.campaign_id);

        if (claimError) {
          await rollbackBattleLog();
          return { success: false, error: `Failed to claim territory: ${claimError.message}` };
        }
      }
    }

    // --- Core state change ---
    const { data: updated, error } = await supabase
      .from('live_battles')
      .update({
        status: 'completed',
        campaign_battle_id: campaign_battle_id || null,
        claimed_territory,
        updated_at: new Date().toISOString(),
      })
      .eq('id', liveBattleId)
      .eq('status', 'post_battle')
      .select('id');

    if (error || !updated || updated.length === 0) {
      await rollbackBattleLog();
      return { success: false, error: error?.message || 'Live battle was already completed' };
    }

    // --- Participation XP ---
    // After the status guard, so concurrent completions pay it once; the
    // per-fighter flag covers a live battle put back into post-battle and completed
    // again. Service role: the live battle manager may not own every gang's
    // fighters. Crew rows are client-writable, so a fighter is only paid when
    // they belong to the gang of the participant their row is filed under.
    const participationLogs: { gang_id: string; user_id: string; fighter_id: string; action_type: string; description: string; created_at: string }[] = [];
    let participationXpError: string | undefined;
    try {
      const serviceSupabase = createServiceRoleClient();
      const { data: liveBattleFighters, error: liveBattleFightersError } = await serviceSupabase
        .from('live_battle_fighters')
        .select('id, participant_id, fighter_id, live_battle_record')
        .eq('live_battle_id', liveBattleId);
      if (liveBattleFightersError) throw liveBattleFightersError;

      const gangByParticipant = new Map(allParticipants.map((p) => [p.id, p.gang_id]));
      const awards = new Map<string, { rowId: string; gangId: string; xp: number; record: LiveBattleRecord }>();
      for (const sf of liveBattleFighters ?? []) {
        const record = normalizeLiveBattleRecord(sf.live_battle_record);
        const xp = record.participation_xp;
        const gangId = gangByParticipant.get(sf.participant_id);
        if (!gangId || !record.participation_xp_confirmed || record.participation_xp_awarded) continue;
        if (typeof xp !== 'number' || !Number.isInteger(xp) || xp <= 0) continue;
        awards.set(sf.fighter_id, { rowId: sf.id, gangId, xp, record });
      }

      if (awards.size > 0) {
        const { data: awardedFighters, error: awardedFightersError } = await serviceSupabase
          .from('fighters')
          .select('id, gang_id, xp, fighter_name, fighter_pet_id')
          .in('id', [...awards.keys()]);
        if (awardedFightersError) throw awardedFightersError;

        const failedNames: string[] = [];
        await Promise.all((awardedFighters ?? []).map(async (fighter) => {
          const award = awards.get(fighter.id)!;
          if (fighter.gang_id !== award.gangId) return;
          // Flag first: if paying then fails, the player is told to add it by
          // hand, rather than a missing flag paying it again on a re-completion.
          const { error: markError } = await serviceSupabase
            .from('live_battle_fighters')
            .update({ live_battle_record: { ...award.record, participation_xp_awarded: true } })
            .eq('id', award.rowId);
          if (markError) {
            console.error(`Failed to mark participation XP as awarded on ${award.rowId}:`, markError);
            failedNames.push(fighter.fighter_name);
            return;
          }
          const newXp = (fighter.xp ?? 0) + award.xp;
          const { error: xpError } = await serviceSupabase
            .from('fighters')
            .update({ xp: newXp, updated_at: new Date().toISOString() })
            .eq('id', fighter.id);
          if (xpError) {
            console.error(`Failed to award participation XP to fighter ${fighter.id}:`, xpError);
            failedNames.push(fighter.fighter_name);
            return;
          }
          participationLogs.push({
            gang_id: fighter.gang_id,
            user_id: user.id,
            fighter_id: fighter.id,
            action_type: 'fighter_xp_changed',
            description: `Fighter "${fighter.fighter_name}" gained ${award.xp} XP (${formatXpBreakdown({ battleParticipation: award.xp })})\nXP: ${fighter.xp ?? 0} → ${newXp}`,
            created_at: new Date().toISOString(),
          });
          invalidateFighter(fighter.id, fighter.gang_id);
          await invalidateBeastOwnerCache(fighter.id, fighter.gang_id, serviceSupabase, fighter.fighter_pet_id ?? null);
        }));
        if (failedNames.length > 0)
          participationXpError = `Couldn't add participation XP to ${failedNames.join(', ')}. Add it on their fighter page${failedNames.length > 1 ? 's' : ''}.`;
      }
    } catch (xpErr) {
      console.error('Error awarding participation XP:', xpErr);
      participationXpError = "Couldn't add participation XP. Add it on the fighters' pages.";
    }

    // Invalidate live battle cache so the client renders the completed state. After
    // the award, so a refetch can't cache the records without their awarded flag.
    invalidateLiveBattle(liveBattleId);

    // === Everything below runs AFTER the response is sent ===
    after(async () => {
      try {
        // Fetch gang names + owner IDs for logging (one query)
        // The dispossessed gang may not have fought in the battle.
        const gangIds = [...allParticipants.map((p) => p.gang_id), ...(dispossessedGangId ? [dispossessedGangId] : [])];
        const { data: gangs } = await supabase
          .from('gangs')
          .select('id, name, user_id')
          .in('id', gangIds);
        const gangMap = new Map<string, { id: string; name: string; user_id: string }>(
          gangs?.map((g) => [g.id, g]) || []
        );

        let resolvedCampaignName = 'Standalone Battle';
        if (liveBattle.campaign_id) {
          const { data: campaign } = await supabase
            .from('campaigns')
            .select('campaign_name')
            .eq('id', liveBattle.campaign_id)
            .single();
          resolvedCampaignName = campaign?.campaign_name || 'Campaign';
        }

        // Build all gang logs in one batch
        const logs: { gang_id: string; user_id: string; fighter_id?: string; action_type: string; description: string; created_at: string }[] = [];

        for (const p of allParticipants) {
          const gang = gangMap.get(p.gang_id);
          if (!gang) continue;

          let result: 'won' | 'lost' | 'draw';
          if (winnerGangSet.size === 0) {
            result = 'draw';
          } else if (winnerGangSet.has(p.gang_id)) {
            result = 'won';
          } else {
            result = 'lost';
          }

          const opponents = allParticipants
            .filter((op) => op.gang_id !== p.gang_id)
            .map((op) => gangMap.get(op.gang_id)?.name)
            .filter(Boolean)
            .join(', ');

          const roleText =
            p.role === 'attacker'
              ? 'attacked'
              : p.role === 'defender'
                ? 'defended against'
                : 'fought';
          const resultText =
            result === 'won' ? 'Victory!' : result === 'lost' ? 'Defeat' : 'Draw';

          logs.push({
            gang_id: p.gang_id,
            user_id: gang.user_id,
            action_type: `battle_${result}`,
            description: `Gang "${gang.name}" ${roleText} "${opponents || 'Unknown'}" in "${scenarioLabel || 'Unknown Scenario'}" (Campaign: ${resolvedCampaignName}). Result: ${resultText}`,
            created_at: new Date().toISOString(),
          });
        }

        logs.push(...participationLogs);

        // Territory claim log — added to same batch, only when the claim was made
        if (claimedTerritory && claimerGangId && claimed_territory) {
          const claimer = gangMap.get(claimerGangId);
          const dispossessed = dispossessedGangId ? gangMap.get(dispossessedGangId) : undefined;
          if (claimer) {
            const territoryType = territoryIsCustom ? 'custom territory' : 'territory';
            logs.push({
              gang_id: claimerGangId,
              user_id: claimer.user_id,
              action_type: 'territory_claimed',
              description: `Gang "${claimer.name}" claimed ${territoryType} "${claimed_territory}"${dispossessed ? ` from gang "${dispossessed.name}"` : ''} in campaign "${resolvedCampaignName}"`,
              created_at: new Date().toISOString(),
            });
            if (dispossessed) {
              logs.push({
                gang_id: dispossessed.id,
                user_id: dispossessed.user_id,
                action_type: 'territory_lost',
                description: `Gang "${dispossessed.name}" lost ${territoryType} "${claimed_territory}" to gang "${claimer.name}" in campaign "${resolvedCampaignName}"`,
                created_at: new Date().toISOString(),
              });
            }
          }
        }

        // Service role: the live battle manager may not own the other gangs, and in a
        // standalone live battle gang_logs RLS denies their rows, which rolled back the
        // whole batch. Every row is built server-side from the live battle's own data.
        if (logs.length > 0) {
          const { error: logsError } = await createServiceRoleClient()
            .from('gang_logs')
            .insert(logs);
          if (logsError) console.error('Error writing live battle gang logs:', logsError);
        }

        // Notifications — one insert
        const notifications = allParticipants
          .filter((p) => p.user_id !== user.id)
          .map((p) => ({
            receiver_id: p.user_id,
            sender_id: user.id,
            type: 'info',
            text: `${senderName} completed a live battle.`,
            link: `/gang/${p.gang_id}/live-battle/${liveBattleId}`,
            dismissed: false,
          }));
        if (notifications.length > 0) {
          await supabase.from('notifications').insert(notifications);
        }

        // Deferred cache invalidation
        for (const p of allParticipants) {
          invalidateLiveBattles(p.gang_id);
        }
        if (liveBattle.campaign_id) {
          invalidateCampaignBattles(liveBattle.campaign_id);
          if (claimedTerritory) {
            invalidateCampaignTerritories(liveBattle.campaign_id);
          }
          for (const wid of effectiveWinnerIds) {
            invalidateGangCampaignMembership(wid);
          }
          if (dispossessedGangId) {
            invalidateGangCampaignMembership(dispossessedGangId);
          }
        }
      } catch (afterErr) {
        console.error('Error in deferred battle completion work:', afterErr);
      }
    });

    return { success: true, campaign_battle_id, participation_xp_error: participationXpError };
  } catch (err) {
    console.error('Error completing live battle:', err);
    return { success: false, error: 'Failed to complete live battle' };
  }
}

