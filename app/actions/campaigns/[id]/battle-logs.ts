'use server';

// Battle log API operations
import { invalidateGangCampaignMembership, invalidateCampaignBattles, invalidateCampaignTerritories, invalidateLiveBattle } from '@/utils/cache-tags';
import { createClient } from "@/utils/supabase/server";
import { cache } from 'react';
import { logBattleResult, logTerritoryClaimed, logTerritoryLost } from "../../logs/gang-campaign-logs";

import type { SupabaseClient } from '@supabase/supabase-js';
import { getWinnerIds, getClaimerGangId, enrichWinners, parseParticipants } from '@/utils/battle-winners';
import { normaliseParticipants, territoryClaimerFor, getAttackerDefenderIds } from '@/utils/battle-participants';
import { getAuthenticatedUser } from '@/utils/auth';
import { checkCampaignArbitrator } from '@/utils/user-permissions';
import {
  challengeAnswerStatuses,
  customPartName,
  customPartNames,
  SCENARIO_PARTS,
  type BattleParticipant,
  type BattleStatus,
} from '@/types/campaign';
import { checkScenarioParts } from '@/utils/scenario-parts';
import { and, eq, ne } from 'drizzle-orm';
import { clientErrorMessage, withUserWrite } from '@/utils/db/client';
import { campaignBattles } from '@/utils/db/schema';

/**
 * Type definition for territory claim
 */
export interface TerritoryClaimRequest {
  campaign_territory_id: string;
}

/**
 * Interface for battle log creation/update parameters.
 * Multi-winner battles flag every winning participant with `is_winner: true`
 * and (optionally) one with `claimed_territory: true`. Callers may instead pass
 * `territory_claimed_by_gang_id` and the server will normalise the claim flag.
 */
export interface BattleLogParams {
  /** N23: the scenario's name. N26: an optional name for it, beside its parts. Empty is saved as NULL. */
  scenario: string;
  note: string | null;
  participants: BattleParticipant[];
  claimed_territories?: TerritoryClaimRequest[];
  /**
   * Optional explicit territory claimer. If supplied, the server flags the
   * matching participant with `claimed_territory: true`. Required when
   * `participants` contains more than one `is_winner: true` entry and a
   * territory is being claimed.
   */
  territory_claimed_by_gang_id?: string | null;
  created_at?: string;
  cycle?: number | null;
  /**
   * N26: what was rolled on the scenario tables, as scenario_table_entries ids.
   * Left out, a battle keeps what it has; null clears it.
   */
  deployment_id?: string | null;
  objective_id?: string | null;
  crew_selection_id?: string | null;
  /** N26: a custom part's name, sent with the part's id; ignored while that is set. */
  deployment_name?: string | null;
  objective_name?: string | null;
  crew_selection_name?: string | null;
  /**
   * 'played' files a challenge's battle report; challenge_issued / accepted /
   * declined are the challenged gangs' answer, which only their owners or an
   * arbitrator may change.
   */
  status?: BattleStatus;
}

/**
 * Helper function to log battle results for all participants.
 * Each gang flagged as a winner is logged as 'won'; non-winners as 'lost'
 * when at least one winner exists, otherwise everyone draws.
 * Reduces code duplication and fixes N+1 query problem.
 */
async function logBattleParticipantResults(
  supabase: SupabaseClient,
  participants: BattleParticipant[],
  effectiveWinnerIds: string[],
  scenario: string,
  campaign: { campaign_name: string },
  territory: TerritoryBeforeClaim | null,
  claimerGangId: string | null,
  claimerGangName: string | null
) {
  try {
    if (!Array.isArray(participants) || participants.length === 0) {
      return;
    }

    const previousHolderId = previousTerritoryHolder(territory, claimerGangId);
    // Batch fetch all gang names upfront to avoid N+1 queries.
    // The previous holder may not have fought in the battle.
    const allGangIds = [...participants.map((p) => p.gang_id), previousHolderId].filter(Boolean);
    const { data: allGangs } = await supabase
      .from('gangs')
      .select('id, name')
      .in('id', allGangIds);

    const gangNameMap = new Map(allGangs?.map((g: any) => [g.id, g.name]) || []);
    const winnerSet = new Set(effectiveWinnerIds);

    // Log results for each participant
    for (const participant of participants) {
      if (!participant.gang_id) continue;

      const gangName = gangNameMap.get(participant.gang_id);
      if (!gangName) continue;

      let result: 'won' | 'lost' | 'draw';
      if (winnerSet.size === 0) {
        result = 'draw';
      } else if (winnerSet.has(participant.gang_id)) {
        result = 'won';
      } else {
        result = 'lost';
      }

      // Get all other gang names in the battle (already fetched)
      const otherParticipants = participants.filter((p) => p.gang_id !== participant.gang_id);
      const opponentNames = otherParticipants
        .map((p) => gangNameMap.get(p.gang_id))
        .filter((name): name is string => Boolean(name));
      const opponentName = opponentNames.join(', ') || 'Unknown';

      await logBattleResult({
        gang_id: participant.gang_id,
        gang_name: gangName as string,
        campaign_name: campaign.campaign_name,
        opponent_name: opponentName,
        scenario,
        result,
        is_attacker:
          participant.role === 'attacker'
            ? true
            : participant.role === 'defender'
              ? false
              : undefined,
      });
    }

    // Log territory claims for the chosen claimer (or sole winner) only
    if (territory?.territory_name && claimerGangId && claimerGangName) {
      const isCustom = !territory.territory_id;
      const previousHolderName = previousHolderId ? gangNameMap.get(previousHolderId) : null;
      await logTerritoryClaimed({
        gang_id: claimerGangId,
        gang_name: claimerGangName,
        territory_name: territory.territory_name,
        campaign_name: campaign.campaign_name,
        is_custom: isCustom,
        from_gang_name: previousHolderName,
      });
      if (previousHolderId && previousHolderName) {
        await logTerritoryLost({
          gang_id: previousHolderId,
          gang_name: previousHolderName,
          territory_name: territory.territory_name,
          campaign_name: campaign.campaign_name,
          is_custom: isCustom,
          to_gang_name: claimerGangName,
        });
      }
    }
  } catch (logError) {
    console.error('Error logging battle results:', logError);
    // Don't fail the main operation if logging fails
  }
}

type TerritoryBeforeClaim = { territory_name: string | null; territory_id: string | null; gang_id: string | null };

/** The territory being claimed, read before the claim so its previous holder is known. */
async function territoryBeforeClaim(supabase: SupabaseClient, territoryId: string | null) {
  if (!territoryId) return null;
  const { data } = await supabase
    .from('campaign_territories')
    .select('territory_name, territory_id, gang_id')
    .eq('id', territoryId)
    .maybeSingle();
  return data as TerritoryBeforeClaim | null;
}

/** The gang the claimer takes the territory from, if any. */
const previousTerritoryHolder = (territory: TerritoryBeforeClaim | null, claimerGangId: string | null) =>
  territory?.gang_id && territory.gang_id !== claimerGangId ? territory.gang_id : null;

/** The campaign's edition, which a battle's scenario parts must come from. */
const campaignEditionId = (supabase: SupabaseClient, campaignId: string) => async () => {
  const { data, error } = await supabase.from('campaigns').select('campaign_types (edition_id)').eq('id', campaignId).single();
  if (error) throw error;
  const campaignType: any = Array.isArray(data?.campaign_types) ? data.campaign_types[0] : data?.campaign_types;
  return campaignType?.edition_id as string | undefined;
};

/**
 * Create a new battle log using direct Supabase client
 */
export async function createBattleLog(campaignId: string, params: BattleLogParams) {
  try {
    const supabase = await createClient();

    const {
      scenario,
      note,
      participants: rawParticipants,
      claimed_territories = [],
      territory_claimed_by_gang_id = null,
      created_at,
      cycle,
      status = 'played',
    } = params;

    if (claimed_territories.length > 1) {
      throw new Error('Only a single territory claim per battle is supported');
    }

    const newTerritoryId = claimed_territories.length > 0
      ? claimed_territories[0].campaign_territory_id
      : null;

    // A challenge has no result yet: its territory is staked, not claimed.
    const isChallenge = status !== 'played';
    const { participants, effectiveWinnerIds, claimerGangId } = normaliseParticipants(
      rawParticipants,
      isChallenge
        ? null
        : territoryClaimerFor(newTerritoryId, territory_claimed_by_gang_id, getClaimerGangId({ participants: rawParticipants }))
    );

    // The first gang issues the challenge to every other gang. Answering it on the
    // challenged gangs' behalf is guarded the same way as in updateBattleLog.
    let challengerGangId: string | null = null;
    let challengedGangId: string | null = null;
    if (isChallenge) {
      if (!challengeAnswerStatuses.includes(status)) {
        return { success: false as const, error: 'A challenge must be issued, accepted or declined' };
      }
      const gangIds = Array.from(new Set(participants.map((p) => p.gang_id)));
      if (gangIds.length < 2) {
        return { success: false as const, error: 'A challenge needs at least two gangs' };
      }
      challengerGangId = gangIds[0];
      const opponentIds = gangIds.slice(1);
      challengedGangId = opponentIds[0];
      const user = await getAuthenticatedUser(supabase);
      if (!(await ownsGangOrArbitrates(supabase, user.id, campaignId, [challengerGangId]))) {
        return { success: false as const, error: 'Only the challenging gang can issue this challenge' };
      }
      if (
        status !== 'challenge_issued' &&
        !(await ownsGangOrArbitrates(supabase, user.id, campaignId, opponentIds))
      ) {
        return { success: false as const, error: 'Only a challenged gang can answer this challenge' };
      }
    }

    const scenarioParts = await checkScenarioParts(supabase, campaignEditionId(supabase, campaignId), params, participants, scenario);
    if ('error' in scenarioParts) {
      return { success: false as const, error: scenarioParts.error };
    }
    const scenarioLabel = scenarioParts.label;

    // Derive attacker/defender from the (normalised) participants for return enrichment.
    const { attacker_id, defender_id } = getAttackerDefenderIds(participants);

    const { data: battle, error: battleError } = await supabase
      .from('campaign_battles')
      .insert([
        {
          campaign_id: campaignId,
          scenario: scenario || null,
          deployment_id: params.deployment_id ?? null,
          objective_id: params.objective_id ?? null,
          crew_selection_id: params.crew_selection_id ?? null,
          ...customPartNames(params),
          note,
          participants: JSON.stringify(participants),
          created_at: created_at ?? new Date().toISOString(),
          campaign_territory_id: newTerritoryId,
          cycle,
          ...(isChallenge
            ? { status, challenger_gang_id: challengerGangId, challenged_gang_id: challengedGangId }
            : {}),
        },
      ])
      .select()
      .single();

    if (battleError) throw battleError;

    // Process territory claim for the chosen claimer (if any).
    const claimedTerritory = claimed_territories.length > 0 && !!claimerGangId;
    const territoryBefore = claimedTerritory ? await territoryBeforeClaim(supabase, newTerritoryId) : null;
    const previousHolderId = previousTerritoryHolder(territoryBefore, claimerGangId);
    if (claimedTerritory) {
      for (const territory of claimed_territories) {
        const { error } = await supabase
          .from('campaign_territories')
          .update({ gang_id: claimerGangId })
          .eq('id', territory.campaign_territory_id)
          .eq('campaign_id', campaignId);

        if (error) {
          throw new Error(`Failed to claim territory: ${error.message}`);
        }
      }
    }

    // Fetch gang names needed for return enrichment and activity logging.
    const winnerNameLookupIds = Array.from(new Set(effectiveWinnerIds));
    const [
      { data: attacker },
      { data: defender },
      { data: winnerGangs },
      { data: campaign },
    ] = await Promise.all([
      attacker_id
        ? supabase.from('gangs').select('name').eq('id', attacker_id).maybeSingle()
        : Promise.resolve({ data: null }),
      defender_id
        ? supabase.from('gangs').select('name').eq('id', defender_id).maybeSingle()
        : Promise.resolve({ data: null }),
      winnerNameLookupIds.length > 0
        ? supabase.from('gangs').select('id, name').in('id', winnerNameLookupIds)
        : Promise.resolve({ data: [] as { id: string; name: string }[] }),
      supabase.from('campaigns').select('campaign_name').eq('id', campaignId).maybeSingle(),
    ]);

    const { winnersEnriched, claimerEnriched, primaryWinner } = enrichWinners(
      winnerGangs as { id: string; name: string }[] | null,
      effectiveWinnerIds,
      claimerGangId
    );

    // Log battle results for all participating gangs
    if (campaign && !isChallenge) {
      await logBattleParticipantResults(
        supabase,
        participants,
        effectiveWinnerIds,
        scenarioLabel,
        campaign,
        territoryBefore,
        claimerGangId,
        claimerEnriched?.name ?? null
      );
    }

    // Transform the response to match the expected format
    const transformedBattle = {
      ...battle,
      cycle: battle.cycle,
      attacker: attacker?.name ? { id: attacker_id, name: attacker.name } : undefined,
      defender: defender?.name ? { id: defender_id, name: defender.name } : undefined,
      winner: primaryWinner ?? undefined,
      winners: winnersEnriched,
      territory_claimer: claimerEnriched,
    };

    invalidateCampaignBattles(campaignId);
    if (claimedTerritory) {
      invalidateCampaignTerritories(campaignId);
    }
    if (previousHolderId) {
      invalidateGangCampaignMembership(previousHolderId);
    }
    // Invalidate every winner's campaign cache so their stats refresh.
    for (const winnerId of effectiveWinnerIds) {
      invalidateGangCampaignMembership(winnerId);
    }

    return { success: true as const, data: transformedBattle };
  } catch (error) {
    console.error('Error creating battle log:', error);
    return {
      success: false as const,
      error: error instanceof Error ? error.message : 'Failed to create battle log'
    };
  }
}

/**
 * Update an existing battle log using direct Supabase client
 */
export async function updateBattleLog(campaignId: string, battleId: string, params: BattleLogParams) {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const {
      scenario,
      note,
      participants: rawParticipants,
      claimed_territories = [],
      territory_claimed_by_gang_id = null,
      created_at,
      cycle,
    } = params;

    if (claimed_territories.length > 1) {
      throw new Error('Only a single territory claim per battle is supported');
    }

    const newTerritoryId = claimed_territories.length > 0
      ? claimed_territories[0].campaign_territory_id
      : null;

    // First, verify the battle exists and belongs to the campaign.
    // Fetch participants too so we can invalidate old winners' caches when the
    // winner list changes on an edit.
    const { data: existingBattle, error: checkError } = await supabase
      .from('campaign_battles')
      .select('id, campaign_territory_id, participants, status, challenger_gang_id, challenged_gang_id')
      .eq('id', battleId)
      .eq('campaign_id', campaignId)
      .single();

    if (checkError || !existingBattle) {
      throw new Error('Battle not found or access denied');
    }

    // Derive the old winners so we can bust their caches after the update.
    // Supabase types participants as Json; parseParticipants handles string|array|null at runtime.
    const oldWinnerIds = getWinnerIds(existingBattle as any);

    // Look up the gang currently holding the old territory so we can invalidate their cache.
    // This covers both cases: territory changes (old owner loses it) and same territory with
    // a different winner (old owner is replaced without a release/re-claim cycle).
    let oldTerritoryGangId: string | null = null;
    if (existingBattle.campaign_territory_id) {
      const { data: oldTerritory } = await supabase
        .from('campaign_territories')
        .select('gang_id')
        .eq('id', existingBattle.campaign_territory_id)
        .single();
      oldTerritoryGangId = oldTerritory?.gang_id ?? null;
    }

    const { participants, effectiveWinnerIds, claimerGangId } = normaliseParticipants(
      rawParticipants,
      territoryClaimerFor(newTerritoryId, territory_claimed_by_gang_id, getClaimerGangId({ participants: rawParticipants }))
    );

    const scenarioParts = await checkScenarioParts(supabase, campaignEditionId(supabase, campaignId), params, participants, scenario);
    if ('error' in scenarioParts) {
      return { success: false as const, error: scenarioParts.error };
    }
    const scenarioLabel = scenarioParts.label;

    // A challenge names its opponents through this same form. A new opponent has
    // not answered yet, so changing them (re)issues the challenge.
    const existingStatus = existingBattle.status as BattleStatus;
    const challengerGangId = existingBattle.challenger_gang_id;
    const isOpenChallenge = !!challengerGangId && existingStatus !== 'played';
    // The opponents are derived relative to the challenger, so the challenger must stay in.
    if (isOpenChallenge && !participants.some((p) => p.gang_id === challengerGangId)) {
      return { success: false as const, error: 'The challenging gang cannot be removed from its challenge' };
    }
    const opponentsOf = (gangIds: string[]) =>
      Array.from(new Set(gangIds.filter((id) => id && id !== challengerGangId)));
    const existingOpponentIds = opponentsOf(parseParticipants(existingBattle.participants as any).map((p) => p.gang_id));
    const opponentIds = opponentsOf(participants.map((p) => p.gang_id));
    const challengedGangId = isOpenChallenge ? opponentIds[0] ?? null : existingBattle.challenged_gang_id;
    const opponentChanged =
      isOpenChallenge &&
      (opponentIds.length !== existingOpponentIds.length || opponentIds.some((id) => !existingOpponentIds.includes(id)));
    // Otherwise a challenged gang could hand its challenge on to another gang.
    if (opponentChanged && !(await ownsGangOrArbitrates(supabase, user.id, campaignId, [challengerGangId]))) {
      return { success: false as const, error: 'Only the challenging gang can change the opponents' };
    }

    let nextStatus = params.status;
    if (opponentChanged && nextStatus !== 'played') {
      nextStatus = challengedGangId ? 'challenge_issued' : 'challenge_pending';
    }

    // A challenge being played in a live battle is filed when that live battle completes,
    // so its opponent and status stay as the live battle was started with.
    const { data: linkedLiveBattle } = isOpenChallenge
      ? await supabase
          .from('live_battles')
          .select('id')
          .eq('campaign_battle_id', battleId)
          .neq('status', 'completed')
          .limit(1)
          .maybeSingle()
      : { data: null };
    if (linkedLiveBattle && (opponentChanged || (!!nextStatus && nextStatus !== existingStatus))) {
      return {
        success: false as const,
        error: 'This challenge is being played in a live battle. Complete or cancel the live battle first.',
      };
    }

    // Any other status change is an answer. RLS lets any participant update
    // the row, so who may answer, and from which state, is guarded here.
    const answerChanged =
      !opponentChanged && !!nextStatus && nextStatus !== 'played' && nextStatus !== existingStatus;
    if (answerChanged) {
      if (!challengeAnswerStatuses.includes(existingStatus) || !challengeAnswerStatuses.includes(nextStatus!)) {
        return { success: false as const, error: 'This challenge cannot be answered' };
      }
      if (!(await ownsGangOrArbitrates(supabase, user.id, campaignId, existingOpponentIds))) {
        return { success: false as const, error: 'Only a challenged gang can answer this challenge' };
      }
    }

    // Release old territory if it was removed or changed. Only a played battle
    // ever claimed its territory: on a challenge the territory is staked, not
    // owned, and in a takeover it belongs to the gang being challenged.
    const releasedOldTerritory =
      existingBattle.status === 'played' &&
      !!existingBattle.campaign_territory_id &&
      existingBattle.campaign_territory_id !== newTerritoryId;
    if (releasedOldTerritory) {
      const { error: releaseError } = await supabase
        .from('campaign_territories')
        .update({ gang_id: null })
        .eq('id', existingBattle.campaign_territory_id)
        .eq('campaign_id', campaignId);

      if (releaseError) {
        throw new Error(`Failed to release old territory: ${releaseError.message}`);
      }
    }

    // Claim new territory for the chosen claimer (if any)
    const claimedTerritory = claimed_territories.length > 0 && !!claimerGangId;
    const territoryBefore = claimedTerritory ? await territoryBeforeClaim(supabase, newTerritoryId) : null;
    const previousHolderId = previousTerritoryHolder(territoryBefore, claimerGangId);
    if (claimedTerritory) {
      for (const territory of claimed_territories) {
        const { error: claimError } = await supabase
          .from('campaign_territories')
          .update({ gang_id: claimerGangId })
          .eq('id', territory.campaign_territory_id)
          .eq('campaign_id', campaignId);

        if (claimError) {
          throw new Error(`Failed to claim territory: ${claimError.message}`);
        }
      }
    }

    // Derive attacker/defender from the normalised participants for return enrichment.
    const { attacker_id, defender_id } = getAttackerDefenderIds(participants);

    // Build update payload conditionally including created_at if provided
    const updatePayload: any = {
      scenario: scenario || null,
      note,
      participants: JSON.stringify(participants),
      updated_at: new Date().toISOString(),
      campaign_territory_id: newTerritoryId,
      cycle,
    };
    for (const part of SCENARIO_PARTS) {
      if (params[part.key] === undefined) continue;
      updatePayload[part.key] = params[part.key];
      updatePayload[part.nameKey] = customPartName(params, part);
    }
    if (nextStatus) {
      updatePayload.status = nextStatus;
    }
    // Kept in step with the participants as the first opponent.
    if (isOpenChallenge) {
      updatePayload.challenged_gang_id = challengedGangId;
    }
    if (created_at) {
      updatePayload.created_at = created_at;
    }

    // Update the battle record last — territory operations are already committed
    let battleUpdate = supabase
      .from('campaign_battles')
      .update(updatePayload)
      .eq('id', battleId);
    // An answer only lands on the state it was checked against, so a concurrent answer can't also win.
    if (answerChanged) {
      battleUpdate = battleUpdate.eq('status', existingStatus);
    }
    const { data: battle, error: battleError } = await battleUpdate.select().maybeSingle();

    if (battleError) throw battleError;
    if (!battle) {
      return {
        success: false as const,
        error: answerChanged ? 'This challenge has already been answered' : 'Battle not found',
      };
    }

    // Fetch gang names needed for return enrichment and activity logging.
    const winnerNameLookupIds = Array.from(new Set(effectiveWinnerIds));
    const [
      { data: attacker },
      { data: defender },
      { data: winnerGangs },
      { data: campaign },
    ] = await Promise.all([
      attacker_id
        ? supabase.from('gangs').select('name').eq('id', attacker_id).maybeSingle()
        : Promise.resolve({ data: null }),
      defender_id
        ? supabase.from('gangs').select('name').eq('id', defender_id).maybeSingle()
        : Promise.resolve({ data: null }),
      winnerNameLookupIds.length > 0
        ? supabase.from('gangs').select('id, name').in('id', winnerNameLookupIds)
        : Promise.resolve({ data: [] as { id: string; name: string }[] }),
      supabase.from('campaigns').select('campaign_name').eq('id', campaignId).maybeSingle(),
    ]);

    const { winnersEnriched, claimerEnriched, primaryWinner } = enrichWinners(
      winnerGangs as { id: string; name: string }[] | null,
      effectiveWinnerIds,
      claimerGangId
    );

    // An unplayed challenge has no result to log.
    if (campaign && (nextStatus ?? existingStatus) === 'played') {
      await logBattleParticipantResults(
        supabase,
        participants,
        effectiveWinnerIds,
        scenarioLabel,
        campaign,
        territoryBefore,
        claimerGangId,
        claimerEnriched?.name ?? null
      );
    }

    const challengeIssued = opponentChanged && nextStatus === 'challenge_issued';
    const challengeAnswered =
      answerChanged && (nextStatus === 'challenge_accepted' || nextStatus === 'challenge_declined');
    if (challengeIssued || challengeAnswered) {
      // A failed notification must never fail the save.
      try {
        const [{ data: challengeGangs }, { data: stakedTerritory }, { data: senderProfile }] = await Promise.all([
          supabase
            .from('gangs')
            .select('id, name, user_id')
            .in('id', [challengerGangId, ...opponentIds]),
          challengeIssued && newTerritoryId
            ? supabase.from('campaign_territories').select('territory_name').eq('id', newTerritoryId).maybeSingle()
            : Promise.resolve({ data: null }),
          challengeIssued
            ? supabase.from('profiles').select('username').eq('id', user.id).maybeSingle()
            : Promise.resolve({ data: null }),
        ]);
        const challenger = challengeGangs?.find((g) => g.id === challengerGangId);
        const opponents = (challengeGangs ?? []).filter((g) => opponentIds.includes(g.id));
        const campaignName = campaign?.campaign_name ?? 'Unknown';

        // Issuing tells every challenged gang; an answer tells every other gang in the challenge.
        let notifications: { receiver_id: string; text: string }[] = [];
        if (challenger && challengeIssued) {
          const details = [
            scenarioLabel ? `Scenario: **${scenarioLabel}**` : null,
            stakedTerritory?.territory_name ? `Territory: **${stakedTerritory.territory_name}**` : null,
          ].filter(Boolean);
          notifications = opponents.map((challenged) => ({
            receiver_id: challenged.user_id,
            text:
              `**${senderProfile?.username || 'Someone'}** has challenged your gang **${challenged.name}** with **${challenger.name}** in the campaign **${campaignName}**.` +
              (details.length ? `\n\n${details.join('\n')}` : '') +
              `\n\nOpen the challenge in the campaign's battle logs to accept or decline it.`,
          }));
        } else if (challenger) {
          // An arbitrator may answer for a gang they don't own.
          const answering = opponents.find((g) => g.user_id === user.id) ?? opponents[0];
          const text = `**${answering?.name ?? 'A challenged gang'}** has ${nextStatus === 'challenge_accepted' ? 'accepted' : 'declined'} the challenge from **${challenger.name}** in the campaign **${campaignName}**.`;
          notifications = [challenger, ...opponents]
            .filter((g) => g.id !== answering?.id)
            .map((g) => ({ receiver_id: g.user_id, text }));
        }
        const rows = notifications
          .filter((n, i) => n.receiver_id && n.receiver_id !== user.id &&
            notifications.findIndex((m) => m.receiver_id === n.receiver_id) === i)
          .map((n) => ({
            ...n,
            sender_id: user.id,
            type: challengeIssued ? 'campaign_challenge' : 'info',
            link: `/campaigns/${campaignId}?tab=battles`,
            dismissed: false,
          }));
        if (rows.length) {
          const { error: notifyError } = await supabase.from('notifications').insert(rows);
          if (notifyError) console.error('Error sending challenge notification:', notifyError);
        }
      } catch (notifyError) {
        console.error('Error sending challenge notification:', notifyError);
      }
    }

    // Transform the response to match the expected format
    const transformedBattle = {
      ...battle,
      cycle: battle.cycle,
      attacker: attacker?.name ? { id: attacker_id, name: attacker.name } : undefined,
      defender: defender?.name ? { id: defender_id, name: defender.name } : undefined,
      winner: primaryWinner ?? undefined,
      winners: winnersEnriched,
      territory_claimer: claimerEnriched,
    };

    invalidateCampaignBattles(campaignId);
    // The live battle prefills its report from the challenge.
    if (linkedLiveBattle) {
      invalidateLiveBattle(linkedLiveBattle.id);
    }
    if (releasedOldTerritory || claimedTerritory) {
      invalidateCampaignTerritories(campaignId);
    }
    if (oldTerritoryGangId) {
      invalidateGangCampaignMembership(oldTerritoryGangId);
    }
    if (previousHolderId) {
      invalidateGangCampaignMembership(previousHolderId);
    }
    // Invalidate old winners so a removed gang's stats don't serve stale data.
    for (const oldId of oldWinnerIds) {
      invalidateGangCampaignMembership(oldId);
    }
    // Invalidate every (new) winner's campaign cache so their stats refresh.
    for (const winnerId of effectiveWinnerIds) {
      invalidateGangCampaignMembership(winnerId);
    }

    return { success: true as const, data: transformedBattle };
  } catch (error) {
    console.error('Error updating battle log:', error);
    return {
      success: false as const,
      error: error instanceof Error ? error.message : 'Failed to update battle log'
    };
  }
}

/**
 * Delete a battle log using direct Supabase client
 */
export async function deleteBattleLog(
  campaignId: string,
  battleId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();

    // First, verify the battle exists and belongs to the campaign
    const { data: existingBattle, error: checkError } = await supabase
      .from('campaign_battles')
      .select('id, campaign_territory_id, status')
      .eq('id', battleId)
      .eq('campaign_id', campaignId)
      .single();

    if (checkError || !existingBattle) {
      console.error('Battle not found or access denied', checkError);
      throw new Error('Battle not found or access denied');
    }

    // Deleting it would orphan the live battle, whose completion would then log the battle again.
    if (existingBattle.status !== 'played') {
      const { data: linkedLiveBattle } = await supabase
        .from('live_battles')
        .select('id')
        .eq('campaign_battle_id', battleId)
        .neq('status', 'completed')
        .limit(1)
        .maybeSingle();
      if (linkedLiveBattle) {
        throw new Error('This challenge is being played in a live battle. Complete or cancel the live battle first.');
      }
    }

    // Only a played battle claimed its territory; a challenge merely staked one,
    // so deleting it must leave the current owner alone.
    const claimedTerritory =
      existingBattle.status === 'played' ? existingBattle.campaign_territory_id : null;

    // Look up the gang currently holding the territory so we can invalidate their cache
    let releasedTerritoryGangId: string | null = null;
    if (claimedTerritory) {
      const { data: territory } = await supabase
        .from('campaign_territories')
        .select('gang_id')
        .eq('id', claimedTerritory)
        .single();
      releasedTerritoryGangId = territory?.gang_id ?? null;
    }

    // Release territory before deleting — if this fails, abort to avoid orphaning the territory
    if (claimedTerritory) {
      const { error: releaseError } = await supabase
        .from('campaign_territories')
        .update({ gang_id: null })
        .eq('id', claimedTerritory)
        .eq('campaign_id', campaignId);

      if (releaseError) {
        throw new Error(`Failed to release territory before deleting battle: ${releaseError.message}`);
      }
    }

    // Delete the battle
    const { error: deleteError } = await supabase
      .from('campaign_battles')
      .delete()
      .eq('id', battleId);

    if (deleteError) {
      console.error('Delete error:', deleteError);
      throw deleteError;
    }

    invalidateCampaignBattles(campaignId);
    if (claimedTerritory) {
      invalidateCampaignTerritories(campaignId);
    }
    if (releasedTerritoryGangId) {
      invalidateGangCampaignMembership(releasedTerritoryGangId);
    }

    return { success: true };
  } catch (error) {
    console.error('Error deleting battle log:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to delete battle log'
    };
  }
}

/**
 * Get battle data including scenarios using direct Supabase client
 */
export const getBattleData = cache(async function fetchBattleData(campaignId: string): Promise<any> {
  try {
    const supabase = await createClient();

    // Get scenarios
    const { data: scenarios, error: scenariosError } = await supabase
      .from('scenarios')
      .select('id, scenario_name, scenario_number');

    if (scenariosError) throw scenariosError;

    // Get gangs in the campaign with their names
    const { data: campaignGangs, error: gangsError } = await supabase
      .from('campaign_gangs')
      .select(`gang_id, gangs:gang_id ( id, name )`)
      .eq('campaign_id', campaignId);

    if (gangsError) throw gangsError;

    // Transform the data for easier consumption
    const gangs = campaignGangs
      .filter(cg => cg.gangs && cg.gangs.length > 0) // Ensure gangs array is not empty
      .map(cg => ({
        id: cg.gang_id,
        name: cg.gangs[0].name // Access the first gang's name
      }));

    return {
      scenarios,
      gangs
    };
  } catch (error) {
    console.error('Error loading battle data:', error);
    throw error;
  }
}); 
/**
 * Does the caller own one of these gangs, or run the campaign?
 * Challenge actions are narrower than the RLS policy, which admits any gang
 * owner named in `participants`, so each one re-checks the specific gangs.
 */
async function ownsGangOrArbitrates(
  supabase: SupabaseClient,
  userId: string,
  campaignId: string,
  gangIds: (string | null)[]
): Promise<boolean> {
  const ids = gangIds.filter((id): id is string => !!id);
  if (ids.length) {
    const { data: gangs } = await supabase
      .from('gangs')
      .select('user_id')
      .in('id', ids);
    if (gangs?.some((g) => g.user_id === userId)) return true;
  }
  return checkCampaignArbitrator(userId, campaignId);
}

export interface ChallengeRoundResult {
  success: boolean;
  created?: number;
  /** The new rows, in the shape getCampaignBattles returns, so the client can append them. */
  battles?: any[];
  error?: string;
}

/**
 * Create a challenge round: one slot per accepted gang, for the given cycle,
 * numbered in `gangOrder`, the order the arbitrator set for issuing challenges.
 * Each slot is a battle log in `challenge_pending` with no opponent yet; the
 * gang's owner names an opponent by editing it, which issues the challenge.
 *
 * Deliberately not idempotent — a campaign may run several rounds per cycle,
 * so a second call creates another round.
 */
export async function generateChallengeRound(
  campaignId: string,
  cycle: number | null,
  gangOrder: string[]
): Promise<ChallengeRoundResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    if (!(await checkCampaignArbitrator(user.id, campaignId))) {
      return { success: false, error: 'Only the campaign arbitrator can create a challenge round' };
    }

    const { data: gangs, error: gangsError } = await supabase
      .from('campaign_gangs')
      .select('gang_id')
      .eq('campaign_id', campaignId)
      .eq('status', 'ACCEPTED');

    if (gangsError) throw gangsError;

    const gangIds = (gangs ?? []).map((g) => g.gang_id).filter(Boolean) as string[];
    if (gangIds.length === 0) {
      return { success: false, error: 'No accepted gangs in this campaign' };
    }
    // A gang accepted after the modal opened is not in gangOrder; it goes last.
    const position = (gangId: string) => {
      const i = gangOrder.indexOf(gangId);
      return i === -1 ? gangOrder.length : i;
    };
    gangIds.sort((a, b) => position(a) - position(b));

    // Number the round after any open challenges, so earlier rounds stay first.
    const { data: lastOpen, error: lastOpenError } = await supabase
      .from('campaign_battles')
      .select('challenge_order')
      .eq('campaign_id', campaignId)
      .neq('status', 'played')
      .not('challenge_order', 'is', null)
      .order('challenge_order', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (lastOpenError) throw lastOpenError;
    const firstOrder = (lastOpen?.challenge_order ?? 0) + 1;

    const rows = gangIds.map((gangId, i) => {
      // Seeding the challenger is what lets the existing RLS UPDATE policy
      // ("any gang owner in participants") cover them filling the slot in.
      // Role stays 'none' — attacker/defender is settled when it is played.
      const { participants } = normaliseParticipants(
        [{ role: 'none', gang_id: gangId }],
        null
      );
      return {
        campaign_id: campaignId,
        status: 'challenge_pending',
        challenger_gang_id: gangId,
        challenged_gang_id: null,
        cycle,
        challenge_order: firstOrder + i,
        participants: JSON.stringify(participants),
      };
    });

    const { data: inserted, error: insertError } = await supabase
      .from('campaign_battles')
      .insert(rows)
      .select('id, created_at, updated_at, scenario, note, participants, campaign_territory_id, cycle, status, challenger_gang_id, challenged_gang_id, challenge_order');
    if (insertError) throw insertError;

    invalidateCampaignBattles(campaignId);
    // A pending slot has no opponent, scenario, winner or territory yet, so the view
    // shape getCampaignBattles would build for it is fully determined by the row.
    const battles = (inserted ?? []).map((battle) => ({
      ...battle,
      scenario: battle.scenario || '',
      scenario_name: '',
      scenario_number: null,
      territory_name: undefined,
      status: battle.status ?? 'played',
      attacker: undefined,
      defender: undefined,
      winner: undefined,
      winners: [],
      territory_claimer: null,
    }));
    return { success: true, created: battles.length, battles };
  } catch (error) {
    console.error('Error generating challenge round:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to create challenge round',
    };
  }
}

/**
 * Renumber the campaign's open challenges in `battleIds` order, the order the
 * arbitrator set for issuing them. Played battles keep their old number.
 */
export async function reorderChallengeRound(
  campaignId: string,
  battleIds: string[]
): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    if (!(await checkCampaignArbitrator(user.id, campaignId))) {
      return { success: false, error: 'Only the campaign arbitrator can reorder a challenge round' };
    }

    // One transaction with the open challenges locked, so a challenge added,
    // played or deleted since the modal opened refuses the whole order rather
    // than renumbering only some of them. RLS limits the update to arbitrators.
    const saved = await withUserWrite(user.id, async (tx) => {
      const open = await tx
        .select({ id: campaignBattles.id })
        .from(campaignBattles)
        .where(and(eq(campaignBattles.campaign_id, campaignId), ne(campaignBattles.status, 'played')))
        .for('update');
      const openIds = new Set(open.map((battle) => battle.id));
      if (openIds.size !== battleIds.length || !battleIds.every((id) => openIds.has(id))) return false;

      for (const [i, battleId] of battleIds.entries()) {
        await tx
          .update(campaignBattles)
          .set({ challenge_order: i + 1 })
          .where(eq(campaignBattles.id, battleId));
      }
      return true;
    });
    if (!saved) {
      return { success: false, error: 'The round has changed. Reopen Challenge Round and try again.' };
    }

    invalidateCampaignBattles(campaignId);
    return { success: true };
  } catch (error) {
    console.error('Error reordering challenge round:', error);
    return {
      success: false,
      error: clientErrorMessage(error, 'Failed to reorder challenge round'),
    };
  }
}
