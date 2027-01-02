// Campaign-related type definitions
//
// The Discord bot edge function (Deno) imports this file too, so it must not import anything.

/**
 * Gang reference used when gang is nested under another entity.
 * Uses clean names for id/name, but keeps database column names for gang_type/gang_colour.
 */
export interface GangReference {
  id: string;
  name: string;
  gang_type?: string;
  gang_colour?: string;
}

/**
 * Battle participant with role and gang association.
 * `is_winner` and `claimed_territory` are optional flags stored on the
 * `campaign_battles.participants` JSONB to support multi-winner battles.
 * Both default to `false` when omitted. At most one participant may have
 * `claimed_territory: true`, and only if `is_winner` is also true.
 */
export interface BattleParticipant {
  role: 'attacker' | 'defender' | 'none';
  gang_id: string;
  is_winner?: boolean;
  claimed_territory?: boolean;
  /**
   * N26: the Side Job this gang rolled (a scenario_table_entries id) or, for a
   * custom one, its name; and whether it was completed.
   */
  side_job_id?: string | null;
  side_job_name?: string | null;
  side_job_completed?: boolean;
}

export type ParticipantSideJob = Pick<BattleParticipant, 'side_job_id' | 'side_job_name' | 'side_job_completed'>;

/**
 * A gang's Side Job as campaign_battles.participants keeps it: its entry or,
 * with none, its custom name, and whether it was completed. Empty when the
 * gang has neither.
 */
export function participantSideJob(sideJob: ParticipantSideJob): ParticipantSideJob {
  const name = sideJob.side_job_name?.trim();
  if (!sideJob.side_job_id && !name) return {};
  return {
    ...(sideJob.side_job_id ? { side_job_id: sideJob.side_job_id } : { side_job_name: name }),
    side_job_completed: sideJob.side_job_completed === true,
  };
}

/**
 * Lifecycle of a battle log. A challenge round creates `challenge_pending` slots
 * (one per gang, no opponent yet); the gang's owner issues it, the challenged
 * gang answers, and filing the report converts the same row to `played`.
 */
export type BattleStatus =
  | 'challenge_pending'
  | 'challenge_issued'
  | 'challenge_accepted'
  | 'challenge_declined'
  | 'played';

export const battleStatusLabels: Record<BattleStatus, string> = {
  challenge_pending: 'Open',
  challenge_issued: 'Issued',
  challenge_accepted: 'Accepted',
  challenge_declined: 'Declined',
  played: 'Played',
};

export const battleStatusColors: Record<BattleStatus, string> = {
  challenge_pending: 'bg-muted text-muted-foreground',
  challenge_issued: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  challenge_accepted: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  challenge_declined: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
  played: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
};

/** The challenged gang's answer, changeable until the battle is played. */
export const challengeAnswerStatuses: BattleStatus[] = [
  'challenge_issued',
  'challenge_accepted',
  'challenge_declined',
];

/** Rows cached before the status column existed have none; they are all played. */
export function battleStatusOf(battle: Pick<Battle, 'status'>): BattleStatus {
  return battle.status ?? 'played';
}

export function isPlayedBattle(battle: Pick<Battle, 'status'>): boolean {
  return battleStatusOf(battle) === 'played';
}

/**
 * Battle/Battle log data structure
 */
export interface Battle {
  id: string;
  created_at: string;
  updated_at?: string | null;
  scenario_number?: number | null;
  scenario_name?: string;
  scenario?: string;
  /** N26: what was rolled on the scenario tables, as scenario_table_entries ids. */
  deployment_id?: string | null;
  objective_id?: string | null;
  crew_selection_id?: string | null;
  /** N26: a custom Deployment, Objective or Crew named by hand instead of rolled. Null while its id is set. */
  deployment_name?: string | null;
  objective_name?: string | null;
  crew_selection_name?: string | null;
  note?: string | null;
  participants?: BattleParticipant[] | string | null;
  campaign_territory_id?: string | null;
  territory_name?: string;
  cycle?: number | null;
  status?: BattleStatus;
  /** Gang that issued the challenge. Not the attacker: that is a scenario role. */
  challenger_gang_id?: string | null;
  /** Gang the challenge was issued to. Null on a slot with no opponent yet. */
  challenged_gang_id?: string | null;
  /** Place in its challenge round's order, from 1. Null outside a round. */
  challenge_order?: number | null;
  attacker?: GangReference;
  defender?: GangReference;
  winner?: GangReference;
  /**
   * Full list of winning gangs for the battle. For single-winner battles this
   * mirrors `winner` as a one-element array. Multi-winner battles populate every
   * winning gang here. Empty / undefined means a draw.
   */
  winners?: GangReference[];
  /**
   * The gang that claimed the battle's territory (if any). Always one of
   * `winners` when present.
   */
  territory_claimer?: GangReference | null;
}

/**
 * Campaign gang representation
 */
export interface CampaignGang {
  id: string;
  name: string;
  /** Null for a custom gang type. Picks the house Side Jobs an N26 gang may roll on. */
  gang_type_id?: string | null;
  gang_colour?: string;
  campaign_member_id?: string;
  user_id?: string;
  owner_username?: string;
  /** campaign_gangs.status: only ACCEPTED gangs can be picked for a new battle. */
  status?: string | null;
}

/** A `campaign_maps` row. */
export interface CampaignMapRow {
  id: string;
  campaign_id: string;
  background_image_url: string;
  hex_grid_enabled: boolean;
  hex_size: number;
  created_at: string;
  updated_at: string | null;
}

/** A `campaign_map_objects` row. */
export interface CampaignMapObjectRow {
  id: string;
  campaign_map_id: string;
  object_type: string;
  geometry: Record<string, unknown>;
  properties: Record<string, unknown>;
  created_at: string;
  updated_at: string | null;
}

export interface CampaignMapBundle {
  map: CampaignMapRow | null;
  objects: CampaignMapObjectRow[];
}

/**
 * A campaign territory as the cached reader and the add/create mutations return
 * it (shapeCampaignTerritory), with the gang that controls it.
 */
export interface Territory {
  id: string;
  territory_id: string | null;
  territory_name: string;
  /** Catalog name when linked via territory_id; null for custom territories. */
  original_territory_name: string | null;
  is_custom: boolean;
  gang_id: string | null;
  created_at: string;
  ruined: boolean;
  default_gang_territory: boolean;
  playing_card: string | null;
  description: string | null;
  credits: number | null;
  map_object_id: string | null;
  map_hex_coords: { x: number; y: number; z: number } | null;
  show_name_on_map: boolean;
  owning_gangs: CampaignTerritoryGang[];
}

/** An optimistic change to one campaign territory, which the campaign page applies to its state. */
export interface TerritoryUpdate {
  action: 'assign' | 'remove' | 'update' | 'delete' | 'restore';
  territoryId: string;
  /** For 'restore': the row as it was before a mutation that then failed. */
  territory?: Territory;
  /** For 'restore' after a delete: where the row used to sit. */
  index?: number;
  gangId?: string;
  /** For 'assign': the gang, when the caller already holds it. */
  gangData?: CampaignTerritoryGang;
  updates?: Partial<Pick<
    Territory,
    | 'ruined'
    | 'default_gang_territory'
    | 'playing_card'
    | 'description'
    | 'territory_name'
    | 'credits'
    | 'map_object_id'
    | 'map_hex_coords'
    | 'show_name_on_map'
  >>;
}

/**
 * Scenario definition
 */
export interface Scenario {
  id: string;
  scenario_name: string | null;
  scenario_number: number | null;
  edition_slug?: string | null;
}

/**
 * N26 battles have no scenarios to pick from. A scenario is made of its parts,
 * each rolled on a printed D6 table: a Deployment, an Objective and a Crew
 * selection, plus a Side Job for each gang. `scenario_tables` are those tables
 * (`table_type` says which part a table supplies) and `scenario_table_entries`
 * their lines. These types describe what can be rolled; what a battle rolled
 * is stored on the battle itself.
 */
export const SCENARIO_TABLE_TYPES = ['deployment', 'objective', 'side_job', 'crew_selection'] as const;

export type ScenarioTableType = (typeof SCENARIO_TABLE_TYPES)[number];

/**
 * The parts of an N26 scenario rolled once per battle: the battle column each
 * is stored in, and the table it is rolled on. Each may also be Custom, named
 * by hand and kept in its name column instead; see customPartName.
 */
export const SCENARIO_PARTS = [
  { key: 'deployment_id', nameKey: 'deployment_name', tableType: 'deployment', label: 'Deployment', placeholder: 'Select a Deployment' },
  { key: 'objective_id', nameKey: 'objective_name', tableType: 'objective', label: 'Objective', placeholder: 'Select an Objective' },
  { key: 'crew_selection_id', nameKey: 'crew_selection_name', tableType: 'crew_selection', label: 'Crew', placeholder: 'Select a Crew' },
] as const satisfies readonly {
  key: keyof Battle;
  nameKey: keyof Battle;
  tableType: ScenarioTableType;
  label: string;
  placeholder: string;
}[];

export type ScenarioPart = (typeof SCENARIO_PARTS)[number];
export type ScenarioPartKey = ScenarioPart['key'];

/** What the admin edits, and the name of the core table of each type. */
export const SCENARIO_TABLE_TYPE_LABELS: Record<ScenarioTableType, string> = {
  deployment: 'Deployments',
  objective: 'Objectives',
  side_job: 'Side Jobs',
  crew_selection: 'Crew',
};

export function isScenarioTableType(value: unknown): value is ScenarioTableType {
  return typeof value === 'string' && (SCENARIO_TABLE_TYPES as readonly string[]).includes(value);
}

export interface ScenarioTable {
  id: string;
  name: string;
  edition_id: string;
  /** NULL is the edition's core table for its type; a value is that house's Side Jobs table. */
  gang_type_id: string | null;
  table_type: ScenarioTableType;
}

export interface ScenarioTableEntry {
  id: string;
  name: string;
  d6_min: number;
  d6_max: number;
  scenario_table_id: string;
  edition_id: string;
}

/** A scenario table with its entries, as the battle log pickers read it. */
export interface ScenarioTableWithEntries extends ScenarioTable {
  edition_slug: string | null;
  /** For a house table, the house and its alternate lists, which all roll on it. Empty for a core table. */
  gang_type_ids: string[];
  /** In printed table order. */
  entries: ScenarioTableEntry[];
}

/** The edition's core table of a type: the one every gang rolls on. */
export function coreScenarioTable<T extends ScenarioTable>(tables: T[], tableType: ScenarioTableType): T | undefined {
  return tables.find((table) => table.table_type === tableType && !table.gang_type_id);
}

/** The house Side Jobs a gang type may roll on instead of the core ones; alternate lists use their house's. */
export function houseSideJobTable(
  tables: ScenarioTableWithEntries[],
  gangTypeId: string | null | undefined
): ScenarioTableWithEntries | undefined {
  return gangTypeId
    ? tables.find((table) => table.table_type === 'side_job' && table.gang_type_ids.includes(gangTypeId))
    : undefined;
}

/** An N26 battle's scenario parts: each an entry id or, when custom, a name. */
export type ScenarioPartFields = Partial<Record<ScenarioPart['key'] | ScenarioPart['nameKey'], string | null>>;

/**
 * What a battle's scenario is called in lists and logs: the name it was given
 * (an N23 battle's scenario, or an N26 battle's optional scenario name), or
 * else its Deployment and Objective, each its entry's name or custom name.
 */
export function scenarioLabel(
  scenario: string | null | undefined,
  deploymentName?: string | null,
  objectiveName?: string | null
): string {
  return scenario?.trim() || [deploymentName, objectiveName].filter(Boolean).join(' / ');
}

/** A custom part's name: none while the part's entry is picked, and none when blank. */
export function customPartName(battle: ScenarioPartFields, part: ScenarioPart): string | null {
  return battle[part.key] ? null : battle[part.nameKey]?.trim() || null;
}

/** The name columns to save for a battle's parts, each cleaned by customPartName. */
export function customPartNames(battle: ScenarioPartFields): Record<ScenarioPart['nameKey'], string | null> {
  return Object.fromEntries(SCENARIO_PARTS.map((part) => [part.nameKey, customPartName(battle, part)])) as Record<
    ScenarioPart['nameKey'],
    string | null
  >;
}

/** An N26 battle's custom part names, by part. */
export function typedPartNames(battle: ScenarioPartFields): Partial<Record<ScenarioPartKey, string>> {
  return Object.fromEntries(
    SCENARIO_PARTS.flatMap((part) => {
      const name = customPartName(battle, part);
      return name ? [[part.key, name]] : [];
    })
  );
}

/** The first part an N26 battle still needs; a custom part counts. */
export function neededScenarioPart(battle: ScenarioPartFields) {
  return SCENARIO_PARTS.find((part) => !battle[part.key] && !customPartName(battle, part));
}

/** Printed table order: D6 ascending, then name. */
export function compareScenarioTableEntries(
  a: Pick<ScenarioTableEntry, 'name' | 'd6_min'>,
  b: Pick<ScenarioTableEntry, 'name' | 'd6_min'>
): number {
  return a.d6_min - b.d6_min || a.name.localeCompare(b.name);
}

export type CampaignRole = 'OWNER' | 'ARBITRATOR' | 'MEMBER';

export interface CampaignGangResource {
  resource_id: string;
  resource_name: string;
  quantity: number;
  is_custom: boolean;
}

/**
 * A member's gang: its campaign_gangs row (ACCEPTED or PENDING) and the gang,
 * as the campaign members loader returns it.
 */
export interface CampaignMemberGang {
  // Relationship metadata (from the campaign_gangs junction table)
  campaign_gang_id: string;
  campaign_member_id: string;
  status: string | null;

  // Gang data (clean names for id/name, database names for the rest)
  id: string;
  name: string;
  gang_type: string;
  gang_type_id: string | null;
  parent_gang_type_name: string | null;
  gang_colour: string;
  rating: number;
  wealth: number;
  credits: number;
  trade_points: number;
  reputation: number;
  territory_count: number;
  resources: CampaignGangResource[];
  allegiance: {
    id: string;
    name: string;
    is_custom: boolean;
  } | null;
}

/** The gang that controls a territory, as the territory loader reads it. */
export type CampaignTerritoryGang = Pick<
  CampaignMemberGang,
  'id' | 'name' | 'gang_type' | 'parent_gang_type_name' | 'gang_colour'
>;

/**
 * A campaign_members row, as the campaign members loader returns it. A user
 * can hold several rows in one campaign, one per gang slot.
 */
export interface Member {
  id: string;
  user_id: string;
  username: string;
  role: CampaignRole;
  invited_at: string | null;
  joined_at: string | null;
  invited_by: string | null;
  profile: {
    id: string;
    username: string;
    updated_at: string;
  };
  gangs: CampaignMemberGang[];
}

/**
 * Minimal campaign reference used in user-facing lists (home, customise pages)
 */
export interface UserCampaign {
  id: string;
  campaign_name: string | null;
  status: string | null;
  /** Derived from campaign_types; campaigns carry no edition of their own. */
  edition_slug: string | null;
}

/**
 * Campaign type definition (e.g. Dominion, Law & Misrule)
 */
export interface CampaignTypeResource {
  id: string;
  resource_name: string;
}

export const CAMPAIGN_PHASE_MAX_LENGTH = 50;

/** N26: one thing a completed Side Job pays in a campaign phase. */
export interface SideJobReward {
  /** Null pays credits. */
  campaign_type_resource_id: string | null;
  resource_name: string | null;
  /** Dice notation, such as 'D3x10'. */
  amount: string;
}

export interface CampaignType {
  id: string;
  campaign_type_name: string | null;
  image_url?: string | null;
  trading_posts?: string[] | null;
  phases?: string[] | null;
  /** edition_id is written by the admin editor; edition_slug is what app code
   *  reads, resolved server-side. */
  edition_id?: string | null;
  edition_slug?: string | null;
  campaign_type_resources?: CampaignTypeResource[];
  /** Admin editor only: the resource by name, null for credits. */
  side_job_rewards?: { phase: string; resource_name: string | null; amount: string }[];
}
