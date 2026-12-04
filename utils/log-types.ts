/**
 * Shared action type → display label map for log UIs.
 */
import { downtimePhaseName } from '@/types/edition';
import { POST_CYCLE_LOG_TYPE_LABELS, postCycleLogType } from '@/utils/postCycleActions';

export const CAMPAIGN_ACTION_TYPES = [
  'campaign_joined',
  'campaign_left',
  'battle_won',
  'battle_lost',
  'battle_draw',
  'territory_claimed',
  'territory_lost',
  'campaign_credits_granted',
  'campaign_trade_points_cleared',
  'campaign_trade_proposed',
  'campaign_trade_bid',
  'campaign_trade_accepted',
  'campaign_trade_declined',
  'campaign_trade_cancelled',
] as const;

export const LOG_TYPE_LABELS: Record<string, string> = {
  // Credits & reputation
  'credits_earned': 'Credits earned',
  'credits_spent': 'Credits spent',
  'credits_changed': 'Credits changed',
  'reputation_gained': 'Reputation gained',
  'reputation_lost': 'Reputation lost',
  'reputation_changed': 'Reputation changed',

  // Fighter lifecycle
  'fighter_added': 'Fighter added',
  'fighter_removed': 'Fighter removed',
  'fighter_killed': 'Fighter killed',
  'fighter_resurrected': 'Fighter resurrected',
  'fighter_retired': 'Fighter retired',
  'fighter_unretired': 'Fighter unretired',
  'fighter_enslaved': 'Fighter enslaved',
  'fighter_rescued': 'Fighter rescued',
  'fighter_starved': 'Fighter starved',
  'fighter_fed': 'Fighter fed',
  'fighter_captured': 'Fighter captured',
  'fighter_released': 'Fighter released',
  'fighter_copied': 'Fighter copied',
  'fighter_promoted': 'Fighter promoted',

  // Fighter stats
  'fighter_xp_changed': 'XP changed',
  'fighter_total_xp_changed': 'Total XP changed',
  'fighter_starting_xp_changed': 'Starting XP changed',
  'fighter_kills_changed': 'OOA count changed',
  'fighter_OOA_changed': 'OOA count changed',
  'fighter_kill_count_changed': 'Kill count changed',
  'fighter_cost_adjusted': 'Cost adjusted',

  // Fighter advancement
  'fighter_characteristic_advancement': 'Characteristic Advancement',
  'fighter_skill_advancement': 'Skill Advancement',
  'fighter_skill_learned': 'Skill learned',
  'fighter_skill_removed': 'Skill removed',
  'fighter_characteristic_removed': 'Characteristic removed',
  'fighter_injured': 'Fighter injured',
  'fighter_recovered': 'Fighter recovered',
  'injury_roll': 'Lasting Injury roll',
  'skill_advancement_roll': 'Skill Advancement roll',
  'ganger_advancement_roll': 'Ganger Advancement roll',

  // Equipment
  'equipment_purchased': 'Equipment purchased',
  'equipment_purchased_to_stash': 'Equipment purchased to stash',
  'equipment_sold': 'Equipment sold',
  'Equipment removed': 'Equipment removed',
  'equipment_moved_to_stash': 'Equipment moved to stash',
  'equipment_moved_from_stash': 'Equipment moved from stash',
  'equipment_granted': 'Equipment granted',

  // Vehicles
  'vehicle_added': 'Vehicle added',
  'vehicle_deleted': 'Vehicle removed',
  'vehicle_sold': 'Vehicle sold',
  'vehicle_updated': 'Vehicle updated',
  'vehicle_removed': 'Vehicle removed',
  'vehicle_cost_changed': 'Vehicle cost changed',
  'vehicle_assigned': 'Vehicle assigned',
  'vehicle_unassigned': 'Vehicle unassigned',
  'vehicle_assignment_changed': 'Vehicle assigned',
  'vehicle_name_changed': 'Vehicle name changed',

  // Vehicle equipment
  'vehicle_equipment_purchased': 'Vehicle equipment purchased',
  'vehicle_equipment_sold': 'Vehicle equipment sold',
  'Vehicle equipment removed': 'Vehicle equipment removed',
  'vehicle_equipment_moved_to_stash': 'Vehicle equipment to stash',
  'vehicle_equipment_moved_from_stash': 'Vehicle equipment from stash',
  'vehicle_equipment_granted': 'Vehicle equipment granted',

  // Vehicle damage
  'vehicle_damage_added': 'Vehicle Lasting Damage sustained',
  'vehicle_damage_removed': 'Vehicle Lasting Damage removed',
  'vehicle_damage_repaired': 'Vehicle Lasting Damage repaired',
  'vehicle_damage_roll': 'Vehicle Lasting Damage roll',

  // Gang
  'stash_update': 'Stash updated',
  'alignment_change': 'Alignment changed',
  'gang_created': 'Gang created',
  'crew_roll': 'Crew roll',
  'trading_post_roll': 'Trading Post roll',
  'gang_deleted': 'Gang deleted',
  'name_change': 'Name changed',
  'name_changed': 'Name changed',
  'gang_type_changed': 'Gang type changed',

  // Gang Tactics
  'tactics_card_roll': 'Gang Tactics roll',
  'tactics_card_added': 'Gang Tactic added',
  'tactics_card_removed': 'Gang Tactic removed',

  // Post-cycle Actions (N26)
  ...POST_CYCLE_LOG_TYPE_LABELS,

  // Campaign
  'campaign_joined': 'Campaign joined',
  'campaign_left': 'Campaign left',
  'battle_won': 'Battle won',
  'battle_lost': 'Battle lost',
  'battle_draw': 'Battle draw',
  'territory_claimed': 'Territory claimed',
  'territory_lost': 'Territory lost',
  'campaign_credits_granted': 'Credits granted',
  'campaign_trade_points_cleared': 'Trade Points cleared',
  'campaign_trade_proposed': 'Trade proposed',
  'campaign_trade_bid': 'Trade bid',
  'campaign_trade_accepted': 'Trade accepted',
  'campaign_trade_declined': 'Trade declined',
  'campaign_trade_cancelled': 'Trade cancelled',
};

/**
 * Labels whose wording an edition renames. The map above stays keyed by action
 * type alone; only these few need the reader's edition to resolve.
 */
const EDITION_LABELS: Record<string, (editionSlug?: string | null) => string> = {
  'rig_glitches_cleared_downtime': (editionSlug) =>
    `${downtimePhaseName(editionSlug)} glitch removal`,
};

/**
 * Look up a display label for an action type, falling back to the raw value.
 * Pass the gang's/campaign's edition where it is known — without it, labels the
 * edition renames read in their N23 wording.
 */
export function getLogTypeLabel(
  actionType: string,
  editionSlug?: string | null
): string {
  return (
    EDITION_LABELS[actionType]?.(editionSlug) ??
    LOG_TYPE_LABELS[actionType] ??
    actionType
  );
}

/**
 * Other types a filter also shows: Train writes one log line, typed as the
 * Post-cycle Action, that also records an XP change.
 */
const FILTER_ALSO_MATCHES: Record<string, readonly string[]> = {
  'fighter_xp_changed': [postCycleLogType('train')],
};

export function logMatchesTypeFilter(actionType: string, filterType: string): boolean {
  return actionType === filterType || (FILTER_ALSO_MATCHES[filterType]?.includes(actionType) ?? false);
}

/** Every filter that would show a log of this type, so it is offered even when only aliases are present. */
export function typeFiltersFor(actionType: string): string[] {
  return [
    actionType,
    ...Object.keys(FILTER_ALSO_MATCHES).filter((filter) =>
      FILTER_ALSO_MATCHES[filter].includes(actionType)
    ),
  ];
}
