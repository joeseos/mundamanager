import type { CampaignResource } from '@/utils/campaigns/resources';
import { scenarioLabel } from '@/types/campaign';
import type { GangFighter } from '@/types/gang';
import { hasCrewRating } from '@/types/edition';

export type LiveBattleStatus = 'pre_battle' | 'active' | 'post_battle' | 'completed';

export const statusLabels: Record<LiveBattleStatus, string> = {
  pre_battle: 'Pre-Battle',
  active: 'Active',
  post_battle: 'Post-Battle',
  completed: 'Completed',
};

export const statusColors: Record<LiveBattleStatus, string> = {
  pre_battle: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  active: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  post_battle: 'bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200',
  completed: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
};

export function formatLiveBattleDate(dateStr: string) {
  const date = new Date(dateStr);
  const d = date.toISOString().slice(0, 10);
  const t = date.toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  });
  return `${d} ${t}`;
}

export interface LiveBattle {
  id: string;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  campaign_id: string | null;
  scenario: string | null;
  /** N26: what was rolled on the scenario tables, as scenario_table_entries ids. */
  deployment_id?: string | null;
  objective_id?: string | null;
  crew_selection_id?: string | null;
  /** N26: a custom Deployment, Objective or Crew named by hand instead of rolled. Null while its id is set. */
  deployment_name?: string | null;
  objective_name?: string | null;
  crew_selection_name?: string | null;
  /** N26: the rolled entries' names, embedded by the live battle loaders. */
  deployment?: { name: string } | null;
  objective?: { name: string } | null;
  crew_selection?: { name: string } | null;
  status: LiveBattleStatus;
  winner_gang_id: string | null;
  round: number;
  campaign_battle_id: string | null;
  claimed_territory: string | null;
  /** Each participant's ratings when the battle went Active, by participant id. Null before then. */
  starting_ratings?: Record<string, StartingRating> | null;
  /**
   * Ruleset the live battle is played under, flattened from live_battles.edition_id
   * by the loader. Null means no edition-specific behaviour applies.
   */
  edition_slug?: string | null;
}

/** A gang's ratings when its live battle started; reinforcements and later purchases don't change them. */
export interface StartingRating {
  crew_rating: number;
  gang_rating: number;
}

type CrewRow = { fighter_id: string; loadout_id?: string | null; fighter?: { credits?: number | null } | null };
type RatedGangFighter = Pick<GangFighter, 'id' | 'active_loadout_id' | 'loadout_cost' | 'credits'>;

/** Match a roster entry by fighter id and loadout, falling back to the first row for that fighter. */
export function findGangFighter<T extends Pick<GangFighter, 'id' | 'active_loadout_id'>>(
  list: T[],
  fighterId: string,
  loadoutId?: string | null
): T | undefined {
  return list.find((gf) => gf.id === fighterId && gf.active_loadout_id === (loadoutId ?? undefined))
    ?? list.find((gf) => gf.id === fighterId);
}

/** What a crew costs: each fighter at the cost of the loadout it fights with. */
export function crewRating(crew: CrewRow[], gangFighters: RatedGangFighter[]): number {
  return crew.reduce((sum, f) => {
    const match = findGangFighter(gangFighters, f.fighter_id, f.loadout_id);
    return sum + (match ? (match.loadout_cost ?? match.credits) : (f.fighter?.credits ?? 0));
  }, 0);
}

/**
 * A gang's rating in its live battle (crew value or gang rating, by edition):
 * frozen when the battle started, live while the crews are still being chosen.
 */
export function liveBattleRating(
  liveBattle: Pick<LiveBattle, 'edition_slug' | 'starting_ratings'>,
  participant: { id: string; gang?: { rating?: number | null }; fighters?: CrewRow[] },
  gangFighters: RatedGangFighter[]
): number {
  const starting = liveBattle.starting_ratings?.[participant.id];
  if (!hasCrewRating(liveBattle.edition_slug)) return starting?.gang_rating ?? participant.gang?.rating ?? 0;
  return starting?.crew_rating ?? crewRating(participant.fighters ?? [], gangFighters);
}

/** What a live battle is called: its scenario name, or else its Deployment and Objective on N26, picked or custom. */
export function liveBattleScenarioLabel(
  liveBattle: Pick<LiveBattle, 'scenario' | 'deployment' | 'objective' | 'deployment_name' | 'objective_name'>
): string {
  return scenarioLabel(
    liveBattle.scenario,
    liveBattle.deployment?.name ?? liveBattle.deployment_name,
    liveBattle.objective?.name ?? liveBattle.objective_name
  );
}

export interface LiveBattleParticipant {
  id: string;
  live_battle_id: string;
  user_id: string;
  gang_id: string;
  role: 'attacker' | 'defender' | 'none';
  /** N26: the gang's Side Job (a scenario_table_entries id) or custom Side Job name, and whether it was completed. */
  side_job_id?: string | null;
  side_job_name?: string | null;
  side_job_completed?: boolean;
  credits_earned: number;
  reputation_change: number;
  ready: boolean | null;
  /**
   * Multi-winner support: any number of participants in a live battle may be flagged
   * as a winner. Defaults to `false`. Draws have no participants with
   * `is_winner = true`.
   */
  is_winner?: boolean;
  /**
   * The single winner that claimed the battle's territory (if any). Only one
   * participant per live battle may have `claimed_territory = true`, and they must
   * also be flagged as `is_winner`.
   */
  claimed_territory?: boolean;
  resource_changes: Array<{
    resource_id: string;
    resource_name: string;
    is_custom: boolean;
    quantity_delta: number;
  }>;
  created_at: string;
  gang?: {
    id: string;
    name: string | null;
    /** Picks the house Side Jobs an N26 gang may roll on. */
    gang_type_id?: string | null;
    gang_type_name?: string;
    gang_colour?: string | null;
    rating?: number | null;
  };
  profile?: {
    username: string;
    patreon_tier_id?: string | null;
    patreon_tier_title?: string | null;
  };
}

export interface LiveBattleInjuryRecord {
  fighter_effect_id: string;
  fighter_effect_type_id: string;
  effect_name: string;
  send_to_recovery: boolean;
  set_captured: boolean;
}

export interface LiveBattleCondition {
  key: string;
  name: string;
  value?: number;
  /** Out of Ammo / Jammed: the weapon it is on, and on N26 the profile. One entry per weapon or profile. */
  fighter_weapon_id?: string;
  weapon_profile_id?: string;
  /** Out of Ammo / Jammed: the weapon, or "Weapon (Profile)" on N26, as named when it was marked. */
  target_name?: string;
}

export interface LiveBattleRecord {
  xp_earned: number;
  /**
   * Participation XP the fighter gains when the battle is completed. A fighter
   * joins the crew at 1 (0 if their type can't gain XP); players lower or raise
   * it in the Participation XP modal. Missing on live battles crewed before it
   * existed, which award none.
   */
  participation_xp?: number;
  /**
   * Set once completion has added participation_xp to the fighter, so a live battle
   * put back into post-battle and completed again doesn't pay it twice, and the
   * amount can't change after it was paid.
   */
  participation_xp_awarded?: boolean;
  /**
   * Set when a player confirms the Participation XP modal. Completion only
   * pays confirmed participation XP, so nothing is added without a confirm.
   */
  participation_xp_confirmed?: boolean;
  injuries: LiveBattleInjuryRecord[];
  conditions: LiveBattleCondition[];
  note?: string;
  activations: number;
  /** N26: removed from play without going Out of Action, so no fresh activations. */
  left_battlefield?: boolean;
}

/** Special rules that give a fighter two activations a round. */
const DUAL_ACTIVATION_RULES = ['Spyre Hunter', 'Aranthian Beauty Plating'];

export const hasDualActivation = (rules?: string[] | null) =>
  rules?.some((r) => DUAL_ACTIVATION_RULES.includes(r)) ?? false;

/**
 * A fighter's record when they join the live battle. A type that can't gain XP
 * (starting XP N/A) joins with 0 participation XP instead of 1.
 */
export function newLiveBattleRecord(
  fighter: { special_rules?: string[] | null; starting_xp?: number | null },
  participationXp = fighter.starting_xp === null ? 0 : 1
): LiveBattleRecord {
  return {
    xp_earned: 0,
    participation_xp: participationXp,
    injuries: [],
    conditions: [],
    activations: hasDualActivation(fighter.special_rules) ? 2 : 1,
  };
}

/**
 * A stored live_battle_record with its defaults filled in. Spreads the stored
 * record first, so an optional field survives every rewrite without each
 * caller having to list it.
 */
export function normalizeLiveBattleRecord(raw?: Partial<LiveBattleRecord> | null): LiveBattleRecord {
  return {
    ...raw,
    xp_earned: raw?.xp_earned ?? 0,
    injuries: raw?.injuries ?? [],
    conditions: raw?.conditions ?? [],
    activations: raw?.activations ?? 1,
  };
}

/**
 * The record after the Fighter Actions modal's Confirm. Shared by the server
 * action and the optimistic update. Leaving the battlefield spends the
 * fighter's remaining activations for the round; undefined leaves it as is.
 */
export function applyConditionsUpdate(
  record: LiveBattleRecord,
  conditions: LiveBattleCondition[],
  leftBattlefield?: boolean
): LiveBattleRecord {
  if (leftBattlefield === undefined) return { ...record, conditions };
  return {
    ...record,
    conditions,
    left_battlefield: leftBattlefield || undefined,
    activations: leftBattlefield ? 0 : record.activations,
  };
}

export interface LiveBattleFighter {
  id: string;
  live_battle_id: string;
  participant_id: string;
  fighter_id: string;
  loadout_id?: string | null;
  live_battle_record: LiveBattleRecord;
  created_at: string;
  fighter?: {
    id: string;
    fighter_name: string | null;
    fighter_type?: string;
    credits?: number | null;
    special_rules?: string[] | null;
  };
}

export interface LiveBattleFull extends LiveBattle {
  participants: (LiveBattleParticipant & {
    fighters: LiveBattleFighter[];
  })[];
  campaign_name?: string | null;
  /** The challenge this live battle plays, which its completion files. */
  linked_battle?: { campaign_territory_id: string | null; cycle: number | null; note: string | null } | null;
  campaign_resources?: CampaignResource[];
  campaign_gang_ids?: Record<string, string>;
}
