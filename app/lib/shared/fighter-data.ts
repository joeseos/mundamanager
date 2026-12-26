import { TAGS } from '@/utils/cache-tags';
import { unstable_cache } from 'next/cache';
import { cache } from 'react';

import { getAppDb, type AppDb } from '@/utils/db/client';
import type { GangFighter } from '@/types/gang';
import {
  type GangCampaign,
  getGangCampaigns,
  getGangCore,
  getGangFightersBundle,
  getGangPositioning,
} from '@/app/lib/shared/gang-data';
import { assembleFighterView, selectGangFighterIndex } from '@/utils/gang-assembly';
import { fighterTotalCost, vehicleCost, type VehicleCostRows } from '@/utils/fighter-cost';
import { isUuid } from '@/utils/uuid';
import { sanitizeNoteHtml } from '@/utils/sanitize-notification-html';
import { getCampaignTrades } from '@/app/lib/campaigns/[id]/get-campaign-data';
import { tradeLockedFighterIds } from '@/types/campaign-trade';

/**
 * The fighter page's fighter: the gang page's fighter with its own edition and
 * every skill (in or out of the active loadout), plus what only the fighter page shows.
 */
export interface FighterPageFighter extends Omit<GangFighter, 'min_count' | 'max_count'> {
  /** The catalog type's subtypes, for undoing a keep-type promotion; empty for a custom type. */
  fighter_type_subtypes: string[];
  note_backstory: string | null;
  selected_archetype_id: string | null;
  selected_archetype: { id: string; name: string } | null;
  fighter_gang_legacy_id: string | null;
  fighter_gang_legacy: { id: string; fighter_type_id: string | null; name: string | null } | null;
  campaigns: GangCampaign[];
  locked_in_trade: boolean;
  refund_credits: number;
}

// =============================================================================
// BASE DATA FUNCTIONS - Drizzle reads over the direct connection (utils/db)
// =============================================================================

/** The fighter row with its custom type, gang legacy and skill access archetype. */
function fighterBasicQuery(db: AppDb, fighterId: string) {
  return db.query.fighters.findFirst({
    columns: {
      id: true,
      fighter_name: true,
      label: true,
      note: true,
      note_backstory: true,
      credits: true,
      cost_adjustment: true,
      movement: true,
      weapon_skill: true,
      ballistic_skill: true,
      strength: true,
      toughness: true,
      wounds: true,
      initiative: true,
      attacks: true,
      leadership: true,
      cool: true,
      willpower: true,
      intelligence: true,
      save: true,
      xp: true,
      // null means N/A: this fighter's type cannot gain XP
      starting_xp: true,
      special_rules: true,
      fighter_subtypes: true,
      is_vehicle: true,
      fighter_type: true,
      fighter_type_id: true,
      custom_fighter_type_id: true,
      fighter_gang_legacy_id: true,
      fighter_specialisation_id: true,
      promoted_from_prospect: true,
      fighter_variant: true,
      killed: true,
      starved: true,
      retired: true,
      enslaved: true,
      recovery: true,
      captured: true,
      captured_by_gang_id: true,
      free_skill: true,
      kills: true,
      kill_count: true,
      gang_id: true,
      fighter_pet_id: true,
      image_url: true,
      position: true,
      active_loadout_id: true,
      selected_archetype_id: true,
    },
    where: (fighter, { eq }) => eq(fighter.id, fighterId),
    with: {
      custom_fighter_type: {
        columns: { is_vehicle: true },
        with: { editions: { columns: { slug: true } } },
      },
      fighter_gang_legacy: { columns: { id: true, fighter_type_id: true, name: true } },
      selected_archetype: { columns: { id: true, name: true } },
    },
  });
}

/**
 * Get fighter basic information (stats, name, type, etc.)
 * Cache: BASE_FIGHTER_BASIC
 * cache(): the page and its breadcrumb share one read per request (no effect in actions or routes)
 */
export const getFighterBasic = cache(async (fighterId: string) => {
  // The id comes from the URL; Postgres would reject a malformed one
  if (!isUuid(fighterId)) return null;

  return unstable_cache(
    async () => (await fighterBasicQuery(getAppDb(), fighterId)) ?? null,
    [`fighter-basic-v6-${fighterId}`],
    {
      tags: [TAGS.fighter(fighterId)],
      revalidate: false
    }
  )();
});

/** A vehicle's own cost columns and the equipment and effects it carries. */
const vehicleCostColumns = {
  columns: { cost: true },
  with: {
    fighter_equipment: { columns: { purchase_cost: true } },
    fighter_effects: { columns: { type_specific_data: true } },
  },
} as const;

const vehicleCostRows = (vehicle: {
  cost: number | null;
  fighter_equipment: VehicleCostRows['equipment'];
  fighter_effects: VehicleCostRows['effects'];
}): VehicleCostRows => ({ cost: vehicle.cost, equipment: vehicle.fighter_equipment, effects: vehicle.fighter_effects });

/** The rows getFighterTotalCost adds up: the fighter's own, its vehicles' and its exotic beasts'. */
function fighterCostQuery(db: AppDb, fighterId: string) {
  return db.query.fighters.findFirst({
    columns: { credits: true, cost_adjustment: true },
    where: (fighter, { eq }) => eq(fighter.id, fighterId),
    with: {
      beast_link: { columns: { id: true } },
      fighter_equipment: {
        columns: { purchase_cost: true },
        where: (item, { isNull }) => isNull(item.vehicle_id),
      },
      fighter_skills: { columns: { credits_increase: true } },
      fighter_effects: {
        columns: { type_specific_data: true },
        where: (effect, { isNull }) => isNull(effect.vehicle_id),
      },
      vehicles: vehicleCostColumns,
      fighter_exotic_beasts: {
        columns: { fighter_pet_id: true },
        with: {
          fighter_equipment: { columns: { gang_stash: true } },
          pet: {
            columns: { cost_adjustment: true, killed: true, retired: true, enslaved: true, captured: true },
            with: {
              fighter_equipment: { columns: { purchase_cost: true } },
              fighter_skills: { columns: { credits_increase: true } },
              fighter_effects: { columns: { type_specific_data: true } },
              fighter_types: { columns: { cost: true } },
            },
          },
        },
      },
    },
  });
}

/**
 * Calculate fighter's total cost (base + equipment + skills + effects +
 * vehicles + owned beasts).
 *
 * Deliberately UNCACHED: every consumer is a mutation computing a rating
 * delta or refund, and reading a cache entry mid-write risks stale values
 * (this bit us before — see the pre-write cost comments in fighter-injury).
 * Page rendering derives the same figure from the gang fighters bundle.
 */
export const getFighterTotalCost = async (fighterId: string): Promise<number> => {
  // No fighter has a malformed id, and Postgres would reject it
  if (!isUuid(fighterId)) return 0;

  const fighter = await fighterCostQuery(getAppDb(), fighterId);
  if (!fighter) return 0;

  // Fighters owned by another fighter (exotic beasts) always cost 0
  if (fighter.beast_link) return 0;

  return fighterTotalCost({
    credits: fighter.credits,
    cost_adjustment: fighter.cost_adjustment,
    equipment: fighter.fighter_equipment,
    skills: fighter.fighter_skills,
    effects: fighter.fighter_effects,
    vehicles: fighter.vehicles.map(vehicleCostRows),
    beasts: fighter.fighter_exotic_beasts.flatMap(({ pet, fighter_equipment }) =>
      pet
        ? [{
            base_cost: pet.fighter_types?.cost,
            cost_adjustment: pet.cost_adjustment,
            killed: pet.killed,
            retired: pet.retired,
            enslaved: pet.enslaved,
            captured: pet.captured,
            equipment_stashed: Boolean(fighter_equipment?.gang_stash),
            equipment: pet.fighter_equipment,
            skills: pet.fighter_skills,
            effects: pet.fighter_effects,
          }]
        : []
    ),
  });
};

/** A vehicle's cost with its equipment and effects; uncached, like getFighterTotalCost. */
export const getVehicleTotalCost = async (vehicleId: string): Promise<number> => {
  const vehicle = await getAppDb().query.vehicles.findFirst({
    ...vehicleCostColumns,
    where: (row, { eq }) => eq(row.id, vehicleId),
  });
  return vehicle ? vehicleCost(vehicleCostRows(vehicle)) : 0;
};

// =============================================================================
// COMPOSITE DATA FUNCTIONS - Multi-entity aggregated data
// =============================================================================

/**
 * Everything the fighter page renders, or null when the fighter or its gang
 * does not exist. Callers authenticate first and check permissions against
 * gangOwnerId.
 */
export async function getFighterPageData(fighterId: string) {
  // Fetch basic fighter data first to check if fighter exists and resolve the gang
  const fighterBasic = await getFighterBasic(fighterId);

  // A fighter without a gang has no page
  if (!fighterBasic?.gang_id) return null;

  // The fighter's data comes from the SAME cache entries the gang page uses
  // (core + fighters bundle + campaigns bundle) — usually warm after any
  // gang page visit. The bundle is read ONCE: both the fighter view and the
  // navigation roster are pure selectors over it.
  const [gangBasic, gangPositioning, bundle, gangCampaigns] = await Promise.all([
    getGangCore(fighterBasic.gang_id),
    getGangPositioning(fighterBasic.gang_id),
    getGangFightersBundle(fighterBasic.gang_id),
    getGangCampaigns(fighterBasic.gang_id),
  ]);

  // Check if gang exists (shouldn't happen but handle gracefully)
  if (!gangBasic) return null;

  const view = assembleFighterView(bundle, fighterId);
  if (!view) return null;
  const { fighter, equipment, skills, beastCostsByEquipmentId, loadouts, fighterType } = view;
  const gangFighters = selectGangFighterIndex(bundle);

  // Campaign data already processed and includes trading post names (from getGangCampaigns)
  const campaigns = gangCampaigns;
  // A trade can only include a fighter as a captive, so only captured fighters can be locked
  const acceptedCampaign = fighter.captured && campaigns.find((campaign) => campaign.status === 'ACCEPTED');
  const lockedInTrade = acceptedCampaign
    ? tradeLockedFighterIds(await getCampaignTrades(acceptedCampaign.campaign_id, 100)).has(fighterId)
    : false;

  // Custom fighter type gang info is embedded in fighterBasic via the FK join
  const customFighterTypeInfo = fighterBasic.custom_fighter_type ?? null;
  const isCustomFighterType = Boolean(fighterBasic.custom_fighter_type_id);
  const isVehicle = isCustomFighterType
    ? Boolean(customFighterTypeInfo?.is_vehicle)
    : Boolean(fighterType?.is_vehicle);
  const fighterEditionSlug = isCustomFighterType
    ? customFighterTypeInfo?.editions?.slug ?? (isVehicle ? gangBasic.edition_slug : null)
    : fighterType?.editions?.slug ?? null;

  // Compute refund credits for deletion: owner base cost + all owner equipment purchase_cost
  // + each owned beast's own equipment purchase_cost (beast base is already in the owner's
  // beast-granting equipment purchase_cost). Exotic Beast Advancements are excluded.
  // Mirrors the server-side refund calculation in edit-fighter.ts case 'delete'.
  const refundCredits = fighter.owner_id
    ? 0
    : (fighterBasic.credits || 0)
        + equipment.reduce((sum: number, eq: any) => sum + (eq.purchase_cost || 0), 0)
        + Object.values(beastCostsByEquipmentId).reduce((sum, b) => sum + b.equipment, 0);

  const pageFighter: FighterPageFighter = {
    ...fighter,
    edition_slug: fighterEditionSlug,
    is_vehicle: isVehicle,
    // Prefer the fighter type's own gang; fall back to the owning gang's type so the
    // promotion dropdown is never silently empty (e.g. when a custom gang type was deleted).
    fighter_gang_type_id: fighter.fighter_gang_type_id || gangBasic.gang_type_id || null,
    fighter_custom_gang_type_id: fighter.fighter_custom_gang_type_id || gangBasic.custom_gang_type_id || null,
    fighter_type_subtypes: Array.isArray(fighterType?.fighter_subtypes) ? fighterType.fighter_subtypes : [],
    skills,
    note_backstory: sanitizeNoteHtml(fighterBasic.note_backstory),
    selected_archetype_id: fighterBasic.selected_archetype_id,
    selected_archetype: fighterBasic.selected_archetype,
    fighter_gang_legacy_id: fighterBasic.fighter_gang_legacy_id,
    fighter_gang_legacy: fighterBasic.fighter_gang_legacy,
    campaigns,
    locked_in_trade: lockedInTrade,
    refund_credits: refundCredits,
  };

  // Assemble the fighter data structure
  const fighterData = {
    fighter: pageFighter,
    gang: {
      id: gangBasic.id,
      user_id: gangBasic.user_id,
      name: gangBasic.name,
      credits: gangBasic.credits,
      reputation: gangBasic.reputation,
      trade_points: gangBasic.trade_points,
      edition_slug: gangBasic.edition_slug ?? null,
      gang_type: gangBasic.gang_type,
      gang_type_id: gangBasic.gang_type_id,
      custom_gang_type_id: gangBasic.custom_gang_type_id,
      venator_ranks_incomplete: gangBasic.venator_ranks_incomplete ?? false,
      gang_affiliation_id: gangBasic.gang_affiliation_id,
      gang_affiliation_name: gangBasic.gang_affiliation?.name,
      positioning: gangPositioning
    },
    equipment,
    loadouts,
  };

  return { fighterData, gangFighters, gangOwnerId: gangBasic.user_id };
}

export type FighterPageData = NonNullable<Awaited<ReturnType<typeof getFighterPageData>>>;
