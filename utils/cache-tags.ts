import { revalidateTag } from 'next/cache';

/**
 * Cache Tag System for Munda Manager
 *
 * Entity-scoped tags: each piece of data has ONE authoritative cached home
 * per key space (gang bundle, campaign entries, user lists), and every
 * additional displayed copy carries a tag its write path provably fires —
 * from a choke point, not hand-written per call site.
 *
 * Read side                                  | Busted by
 * -------------------------------------------|------------------------------
 * gang-{id}        gang core, campaign        | any gang/fighter mutation
 *                  captives                  |
 * gang-roster-{id} fighters AND all gang     | any fighter OR vehicle
 *                  vehicles, their equipment,| mutation — NOT
 *                  effects, loadouts, stats  | updateGangFinancials
 *                  (45 KB - 1 MB); campaign  |
 *                  OOA counts (Triumphs)     |
 * gang-overview-{id} name/rating/wealth/     | updateGangFinancials (choke
 *                  credits copies on other   | point) + gang name/reputation
 *                  pages (campaign, home)    | edits — NOT xp/image/loadouts
 * gang-campaigns-{id} gang's campaigns bundle| join/leave/allegiance changes
 * gang-positioning-{id} card positioning     | drag/reorder only
 * gang-stash-{id}  stash equipment           | stash mutations
 * fighter-{id}     id→gang resolver +        | fighter mutations (always
 *                  advancement caches        | alongside gang-{id})
 * campaign-core-{id}  the campaigns row itself  | campaign settings/image/discord
 * campaign-members-{id} members, gangs, standings| member + campaign-gang mutations
 * campaign-territories-{id} rows and ownership   | territory mutations
 * campaign-battles-{id} battle logs              | battle log + challenge mutations
 * campaign-allegiances-{id} allegiance catalog   | allegiance mutations
 * campaign-resources-{id} resource catalog +     | resource mutations + gang resource
 *                  per-gang resource rows        | edits
 * campaign-map-{id} map and its objects          | map editor mutations
 * campaign-captives-{id} captives held by gangs  | fighter capture/rescue
 * campaign-trades-{id}    campaign trades        | trade mutations
 * campaign-trading-posts-{id} shared custom TPs  | custom-share mutations
 * user-{id}        profile/gang list/        | profile, list, social
 *                  campaign list/friends     | mutations
 * custom-{id}      custom content            | customise mutations
 * global-gang-types gang type catalog +      | any admin gang-type write
 *                  home-card portraits/names |
 * global-gang-portraits catalogue file paths | catalogue row rename/delete
 *                  joined onto gangs         | (invalidateGangPortraits) |
 * global-campaign-portraits catalogue paths  | catalogue row rename/delete
 *                  joined onto campaigns     | (invalidateCampaignPortraits) |
 * global-gang-rules gang rules and their   | admin gang rule and
 *                  effect types              | rule effect type writes
 * forum-index      forum categories with     | category edits and thread
 *                  counts and latest thread  | count changes (new, move,
 *                  (category page counts)    | delete); else every 60 s
 * forum-category-{id} a category's thread    | any change to a thread in it
 *                  list pages                | (new, reply, rename, pin,
 *                                            | lock, move, delete, like on
 *                                            | the opening post)
 * forum-thread-{number} a thread and its     | any change to the thread or
 *                  post pages                | its posts, likes included;
 *                                            | post pages also refresh
 *                                            | every 60 s
 * forum-articles   published articles' cards | publishing, and any change
 *                                            | to an article's thread or
 *                                            | opening post; else every
 *                                            | 60 s
 */
export const TAGS = {
  gang: (id: string) => `gang-${id}`,
  gangRoster: (id: string) => `gang-roster-${id}`,
  gangOverview: (id: string) => `gang-overview-${id}`,
  gangCampaigns: (id: string) => `gang-campaigns-${id}`,
  gangPositioning: (id: string) => `gang-positioning-${id}`,
  gangStash: (id: string) => `gang-stash-${id}`,
  gangTacticsCards: (id: string) => `gang-tactics-cards-${id}`,
  fighter: (id: string) => `fighter-${id}`,
  campaignCore: (id: string) => `campaign-core-${id}`,
  campaignMembers: (id: string) => `campaign-members-${id}`,
  campaignTerritories: (id: string) => `campaign-territories-${id}`,
  campaignBattles: (id: string) => `campaign-battles-${id}`,
  campaignAllegiances: (id: string) => `campaign-allegiances-${id}`,
  campaignResources: (id: string) => `campaign-resources-${id}`,
  campaignCustomTriumphs: (id: string) => `campaign-custom-triumphs-${id}`,
  campaignOoaCounts: (id: string) => `campaign-ooa-counts-${id}`,
  campaignMap: (id: string) => `campaign-map-${id}`,
  campaignCaptives: (id: string) => `campaign-captives-${id}`,
  campaignTrades: (id: string) => `campaign-trades-${id}`,
  campaignTradingPosts: (id: string) => `campaign-trading-posts-${id}`,
  user: (id: string) => `user-${id}`,
  customs: (userId: string) => `custom-${userId}`,
  permission: (userId: string, gangId: string) => `check-permission-${userId}-${gangId}`,
  // All cached permission entries for one user, across every gang (busted on sign-in)
  userPermissions: (userId: string) => `user-permissions-${userId}`,

  // Live battles keep their own namespace: live battles mutate frequently
  // and must not thrash the gang bundles.
  liveBattle: (id: string) => `base-live-battle-${id}`,
  gangLiveBattles: (gangId: string) => `gang-live-battles-${gangId}`,

  // Global reference data
  globalEditions: () => 'global-editions',
  globalGangTypes: () => 'global-gang-types',
  globalGangPortraits: () => 'global-gang-portraits',
  globalCampaignPortraits: () => 'global-campaign-portraits',
  globalGangRules: () => 'global-gang-rules',
  globalTerritories: () => 'global-territories-list',
  globalScenarios: () => 'global-scenarios',
  globalScenarioTables: () => 'global-scenario-tables',
  globalTradingPostTypes: () => 'global-trading-post-types',
  globalPatreonSupporters: () => 'global-patreon-supporters',
  globalUserCount: () => 'global-user-count',
  globalGangCount: () => 'global-gang-count',
  globalCampaignCount: () => 'global-campaign-count',
  globalGangActivity: () => 'global-gang-activity',
  globalCampaignActivity: () => 'global-campaign-activity',
  userGuides: () => 'user-guides',
  forumIndex: () => 'forum-index',
  forumCategory: (id: string) => `forum-category-${id}`,
  forumThread: (number: number) => `forum-thread-${number}`,
  forumArticles: () => 'forum-articles',
  campaignTypes: () => 'campaign-types',
  campaignTriumphs: () => 'campaign-triumphs',
} as const;

const bust = (tag: string) => revalidateTag(tag, { expire: 0 });

// =============================================================================
// INVALIDATION API
// =============================================================================

/** Any gang-shaped data changed (gang core row and/or its fighters). */
export const invalidateGang = (gangId: string) => {
  bust(TAGS.gang(gangId));
  bust(TAGS.gangRoster(gangId));
};

/**
 * Roster contents changed without a fighter being involved — the bundle holds ALL gang vehicles,
 * assigned or not, with their equipment and effects.
 */
export const invalidateGangRoster = (gangId: string) => {
  bust(TAGS.gangRoster(gangId));
};

/** A fighter changed. Always busts the owning gang's bundle too. */
export const invalidateFighter = (fighterId: string, gangId: string) => {
  bust(TAGS.fighter(fighterId));
  bust(TAGS.gang(gangId));
  bust(TAGS.gangRoster(gangId));
};

/**
 * The gang's cross-page display fields changed (name/rating/wealth/credits/
 * reputation). Fired automatically by updateGangFinancials — do NOT call by
 * hand from actions unless the action changes those fields without going
 * through the financials helper (e.g. gang rename).
 */
export const invalidateGangOverview = (gangId: string) => {
  bust(TAGS.gangOverview(gangId));
};

/**
 * Credits/rating/wealth changed: gang pages AND the cross-page copies
 * (campaign standings, home cards). updateGangFinancials calls this for
 * every financial write in the app.
 *
 * Deliberately does NOT bust gangRoster: rating is derived from fighters but
 * stored on the gangs row, so money moving alters nothing the roster holds.
 * A write that also changes roster contents must say so itself —
 * invalidateFighter for a fighter, invalidateGangRoster for a vehicle.
 */
export const invalidateGangFinancials = (gangId: string) => {
  bust(TAGS.gang(gangId));
  bust(TAGS.gangOverview(gangId));
};

/** The gang joined/left a campaign or its allegiance changed. */
export const invalidateGangCampaignMembership = (gangId: string) => {
  bust(TAGS.gangCampaigns(gangId));
};

/** Positioning drag only — never rebuilds the fighters bundle. */
export const invalidateGangPositioning = (gangId: string) => {
  bust(TAGS.gangPositioning(gangId));
};

/** Stash contents changed — never rebuilds the fighters bundle by itself. */
export const invalidateGangStash = (gangId: string) => {
  bust(TAGS.gangStash(gangId));
};

/**
 * The gang's tactics cards changed (added, described or removed). That list
 * only — nothing feeds rating, credits or the fighters bundle.
 */
export const invalidateGangTacticsCards = (gangId: string) => {
  bust(TAGS.gangTacticsCards(gangId));
};

/** The campaigns row changed: name, status, description, note, image, discord, cycle. */
export const invalidateCampaignCore = (campaignId: string) => {
  bust(TAGS.campaignCore(campaignId));
};

/** Membership changed: members, roles, or a gang's campaign_gangs row. */
export const invalidateCampaignMembers = (campaignId: string) => {
  bust(TAGS.campaignMembers(campaignId));
};

/** Territory rows, their ownership, or their map association changed. */
export const invalidateCampaignTerritories = (campaignId: string) => {
  bust(TAGS.campaignTerritories(campaignId));
};

/** Battle logs changed. */
export const invalidateCampaignBattles = (campaignId: string) => {
  bust(TAGS.campaignBattles(campaignId));
};

/** The allegiance catalog changed (created, renamed or deleted). */
export const invalidateCampaignAllegiances = (campaignId: string) => {
  bust(TAGS.campaignAllegiances(campaignId));
};

/** The resource catalog or a gang's resource quantities changed. */
export const invalidateCampaignResources = (campaignId: string) => {
  bust(TAGS.campaignResources(campaignId));
};

/** The campaign's custom triumphs changed (created, edited or deleted). */
export const invalidateCampaignCustomTriumphs = (campaignId: string) => {
  bust(TAGS.campaignCustomTriumphs(campaignId));
};

/** One of the campaign's OOA records was added, edited or deleted by hand. */
export const invalidateCampaignOoaCounts = (campaignId: string) => {
  bust(TAGS.campaignOoaCounts(campaignId));
};

/** The map or its objects changed. */
export const invalidateCampaignMap = (campaignId: string) => {
  bust(TAGS.campaignMap(campaignId));
};

/** A fighter was captured or rescued in this campaign. */
export const invalidateCampaignCaptives = (campaignId: string) => {
  bust(TAGS.campaignCaptives(campaignId));
};

/** Campaign trades or trade items changed. */
export const invalidateCampaignTrades = (campaignId: string) => {
  bust(TAGS.campaignTrades(campaignId));
};

/** The set of custom trading posts shared into the campaign changed. */
export const invalidateCampaignTradingPosts = (campaignId: string) => {
  bust(TAGS.campaignTradingPosts(campaignId));
};

/**
 * Every campaign subject at once. Only for mutations that invalidate the whole
 * campaign — deleting it. Anything narrower must name its subject.
 */
export const invalidateCampaignAll = (campaignId: string) => {
  bust(TAGS.campaignCore(campaignId));
  bust(TAGS.campaignMembers(campaignId));
  bust(TAGS.campaignTerritories(campaignId));
  bust(TAGS.campaignBattles(campaignId));
  bust(TAGS.campaignAllegiances(campaignId));
  bust(TAGS.campaignResources(campaignId));
  bust(TAGS.campaignCustomTriumphs(campaignId));
  bust(TAGS.campaignOoaCounts(campaignId));
  bust(TAGS.campaignMap(campaignId));
  bust(TAGS.campaignCaptives(campaignId));
  bust(TAGS.campaignTrades(campaignId));
  bust(TAGS.campaignTradingPosts(campaignId));
};

/**
 * A campaign↔gang relationship changed (join/leave, territory ownership,
 * gang allegiance, gang resources). The choke point for both sides.
 */
export const invalidateCampaignGang = (campaignId: string, gangId: string) => {
  bust(TAGS.campaignMembers(campaignId));
  bust(TAGS.campaignTerritories(campaignId));
  bust(TAGS.campaignCaptives(campaignId));
  bust(TAGS.gangCampaigns(gangId));
};

/** User-scoped data changed (profile, gang/campaign lists, friends, favourites). */
export const invalidateUser = (userId: string) => {
  bust(TAGS.user(userId));
};

/** User custom content changed (equipment/skills/fighters/gang types/TPs/collections). */
export const invalidateUserCustoms = (userId: string) => {
  bust(TAGS.customs(userId));
};

/** Permission context for a user-gang pair changed. */
export const invalidatePermission = (userId: string, gangId: string) => {
  bust(TAGS.permission(userId, gangId));
};

/** Every cached permission entry for a user, across all gangs (fired on sign-in). */
export const invalidateUserPermissions = (userId: string) => {
  bust(TAGS.userPermissions(userId));
};

/** A single live battle's data changed. */
export const invalidateLiveBattle = (liveBattleId: string) => {
  bust(TAGS.liveBattle(liveBattleId));
};

/** A gang's live battle list changed. */
export const invalidateLiveBattles = (gangId: string) => {
  bust(TAGS.gangLiveBattles(gangId));
};

/**
 * Global campaign catalog lists (campaign types + territory templates).
 * Call after admin edits.
 */
export function invalidateCampaignCatalogLists() {
  bust(TAGS.campaignTypes());
  bust(TAGS.globalTerritories());
}

/**
 * Official gang-type catalog changed (name, images, flags). Home cards join
 * that catalog under the same tag.
 */
export function invalidateGangTypesCatalog() {
  bust(TAGS.globalGangTypes());
}

/** A gang rule, or the effect type behind one, changed. Applied at roster assembly. */
export function invalidateGangRules() {
  bust(TAGS.globalGangRules());
}

/** A gang_portraits row's path or identity changed. Joined portrait URLs are cached with the gang. */
export function invalidateGangPortraits() {
  bust(TAGS.globalGangPortraits());
}

/** A campaign_portraits row's path or identity changed. Joined portrait URLs are cached with the campaign. */
export function invalidateCampaignPortraits() {
  bust(TAGS.globalCampaignPortraits());
}

// Global reference data
export const invalidatePatreonSupporters = () => bust(TAGS.globalPatreonSupporters());
export const invalidateUserCount = () => bust(TAGS.globalUserCount());
export const invalidateGangCount = () => bust(TAGS.globalGangCount());
export const invalidateCampaignCount = () => bust(TAGS.globalCampaignCount());
/** An admin saved a user guide (any edition). */
export const invalidateUserGuides = () => bust(TAGS.userGuides());

/** A forum thread was started or renamed: the forum index shows it too. */
export function invalidateForumThreadList(categoryId: string, threadNumber: number, isArticle = false) {
  bust(TAGS.forumIndex());
  invalidateForumThread(categoryId, threadNumber, isArticle);
}

/** A forum thread or one of its posts changed. An article's card shows its thread too. */
export function invalidateForumThread(categoryId: string, threadNumber: number, isArticle = false) {
  bust(TAGS.forumCategory(categoryId));
  bust(TAGS.forumThread(threadNumber));
  if (isArticle) invalidateForumArticles();
}

/** A thread was published or unpublished, or an article's opening post changed. */
export const invalidateForumArticles = () => bust(TAGS.forumArticles());

/** A reply's likes changed: only the thread's own pages show them. */
export function invalidateForumThreadPosts(threadNumber: number) {
  bust(TAGS.forumThread(threadNumber));
}
