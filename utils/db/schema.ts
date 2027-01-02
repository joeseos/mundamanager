import {
  bigint,
  boolean,
  customType,
  date,
  integer,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import type { LiveBattleParticipant, LiveBattleStatus, LiveBattleRecord } from '@/types/live-battle';
import type { BattleParticipant, BattleStatus, ScenarioTableType } from '@/types/campaign';
import type { CampaignTradeItemKind, CampaignTradeStatus } from '@/types/campaign-trade';
import type { TriumphMeasurement } from '@/utils/campaigns/triumph-measurements';
import type { CollectionItem } from '@/app/actions/customise/custom-collections';
import type { NotificationType } from '@/utils/notifications';
import type { ForumPollDefinition } from '@/utils/forum-poll';

/**
 * Drizzle schema for the tables read or written over the direct database connection
 * (utils/db/client.ts). The tables themselves are defined by
 * supabase/migrations; these definitions mirror supabase/schema/schema.public.sql
 * and must be kept in step with it when a migration changes these tables.
 *
 * Column types are chosen so values come back as the Data API returns them:
 * numeric and bigint as numbers, timestamps and dates as strings, jsonb
 * untouched. Relational queries read nested rows as JSON built by Postgres,
 * which already encodes every value the way the Data API does. A row's own
 * timestamps are the exception: they arrive in Postgres's text form
 * ('2026-10-16 11:03:30+00', not '2026-10-16T11:03:30+00:00'), so a query that
 * returns them selects them with to_json in its extras.
 */

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

// jsonb is passed through as Postgres returned it. Drizzle's own jsonb() would
// JSON.parse string values again, turning e.g. the string "2" into the number 2.
// Written values are serialised here, since Drizzle turns off postgres.js's own.
const json = customType<{ data: Json }>({
  dataType: () => 'jsonb',
  toDriver: (value) => JSON.stringify(value),
});
// Written as one JSON array that Postgres unpacks into jsonb[], as the Data API does.
const jsonArray = customType<{ data: Json[] }>({
  dataType: () => 'jsonb[]',
  toDriver: (value) => sql`array(select e from jsonb_array_elements(${JSON.stringify(value)}::jsonb) with ordinality as t(e, i) order by i)`,
});

export const alignment = pgEnum('alignment', ['Outlaw', 'Law Abiding', 'Unaligned']);

export const gangs = pgTable('gangs', {
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  user_id: uuid('user_id'),
  name: text('name'),
  gang_type: text('gang_type'),
  credits: numeric('credits', { mode: 'number' }),
  last_updated: timestamp('last_updated', { withTimezone: true, mode: 'string' }),
  reputation: numeric('reputation', { mode: 'number' }),
  rating: numeric('rating', { mode: 'number' }),
  id: uuid('id').defaultRandom().primaryKey(),
  gang_type_id: uuid('gang_type_id'),
  alignment: alignment('alignment'),
  positioning: json('positioning').$type<Record<string, any>>(),
  note: text('note'),
  alliance_id: uuid('alliance_id'),
  gang_subtypes: json('gang_subtypes').$type<string[]>(),
  gang_colour: text('gang_colour'),
  image_url: text('image_url'),
  note_backstory: text('note_backstory'),
  gang_affiliation_id: uuid('gang_affiliation_id'),
  gang_origin_id: uuid('gang_origin_id'),
  wealth: numeric('wealth', { mode: 'number' }),
  hidden: boolean('hidden').default(false),
  is_favourite: boolean('is_favourite').default(false).notNull(),
  favourite_order: integer('favourite_order'),
  custom_gang_type_id: uuid('custom_gang_type_id'),
  note_private: text('note_private'),
  note_private_updated_at: timestamp('note_private_updated_at', { withTimezone: true, mode: 'string' }),
  trade_points: numeric('trade_points', { mode: 'number' }).default(0).notNull(),
  gang_portrait_id: uuid('gang_portrait_id'),
});

export const gangLogs = pgTable('gang_logs', {
  id: uuid('id').defaultRandom().primaryKey(),
  gang_id: uuid('gang_id').notNull(),
  user_id: uuid('user_id'),
  action_type: text('action_type').notNull(),
  description: text('description').notNull(),
  fighter_id: uuid('fighter_id'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  vehicle_id: uuid('vehicle_id'),
});

export const fighters = pgTable('fighters', {
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  fighter_name: text('fighter_name'),
  fighter_type: text('fighter_type'),
  credits: numeric('credits', { mode: 'number' }),
  movement: numeric('movement', { mode: 'number' }),
  weapon_skill: numeric('weapon_skill', { mode: 'number' }),
  ballistic_skill: numeric('ballistic_skill', { mode: 'number' }),
  strength: numeric('strength', { mode: 'number' }),
  toughness: numeric('toughness', { mode: 'number' }),
  wounds: numeric('wounds', { mode: 'number' }),
  initiative: numeric('initiative', { mode: 'number' }),
  leadership: numeric('leadership', { mode: 'number' }),
  cool: numeric('cool', { mode: 'number' }),
  willpower: numeric('willpower', { mode: 'number' }),
  intelligence: numeric('intelligence', { mode: 'number' }),
  attacks: numeric('attacks', { mode: 'number' }),
  id: uuid('id').defaultRandom().primaryKey(),
  fighter_type_id: uuid('fighter_type_id'),
  gang_id: uuid('gang_id'),
  kills: numeric('kills', { mode: 'number' }).default(0),
  xp: numeric('xp', { mode: 'number' }).default(0),
  special_rules: jsonArray('special_rules').$type<string[]>(),
  position: integer('position').default(0).notNull(),
  total_xp: numeric('total_xp', { mode: 'number' }).default(0),
  free_skill: boolean('free_skill'),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  starved: boolean('starved').default(false).notNull(),
  killed: boolean('killed').default(false).notNull(),
  retired: boolean('retired').default(false).notNull(),
  enslaved: boolean('enslaved').default(false).notNull(),
  note: text('note'),
  cost_adjustment: numeric('cost_adjustment', { mode: 'number' }).default(0),
  label: text('label'),
  recovery: boolean('recovery').default(false).notNull(),
  user_id: uuid('user_id').default(sql`auth.uid()`),
  fighter_specialisation_id: uuid('fighter_specialisation_id'),
  fighter_specialisation: text('fighter_specialisation'),
  fighter_pet_id: uuid('fighter_pet_id'),
  image_url: text('image_url'),
  note_backstory: text('note_backstory'),
  captured: boolean('captured').default(false).notNull(),
  fighter_gang_legacy_id: uuid('fighter_gang_legacy_id'),
  custom_fighter_type_id: uuid('custom_fighter_type_id'),
  current_loadout: integer('current_loadout'),
  kill_count: numeric('kill_count', { mode: 'number' }),
  active_loadout_id: uuid('active_loadout_id'),
  selected_archetype_id: uuid('selected_archetype_id'),
  captured_by_gang_id: uuid('captured_by_gang_id'),
  save: numeric('save', { mode: 'number' }),
  fighter_subtypes: json('fighter_subtypes').$type<string[]>().default(sql`'[]'::jsonb`).notNull(),
  is_vehicle: boolean('is_vehicle').default(false).notNull(),
  starting_xp: numeric('starting_xp', { mode: 'number' }),
  fighter_variant: text('fighter_variant'),
  promoted_from_prospect: boolean('promoted_from_prospect').default(false).notNull(),
});

export const fighterGangLegacy = pgTable('fighter_gang_legacy', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  name: text('name'),
  fighter_type_id: uuid('fighter_type_id'),
  edition_id: uuid('edition_id').notNull(),
});

export const fighterTypes = pgTable('fighter_types', {
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  fighter_type: text('fighter_type').notNull(),
  gang_type: text('gang_type').notNull(),
  cost: numeric('cost', { mode: 'number' }),
  movement: numeric('movement', { mode: 'number' }),
  weapon_skill: numeric('weapon_skill', { mode: 'number' }),
  ballistic_skill: numeric('ballistic_skill', { mode: 'number' }),
  strength: numeric('strength', { mode: 'number' }),
  toughness: numeric('toughness', { mode: 'number' }),
  wounds: numeric('wounds', { mode: 'number' }),
  initiative: numeric('initiative', { mode: 'number' }),
  leadership: numeric('leadership', { mode: 'number' }),
  cool: numeric('cool', { mode: 'number' }),
  willpower: numeric('willpower', { mode: 'number' }),
  intelligence: numeric('intelligence', { mode: 'number' }),
  attacks: numeric('attacks', { mode: 'number' }),
  id: uuid('id').defaultRandom().primaryKey(),
  gang_type_id: uuid('gang_type_id').notNull(),
  special_rules: jsonArray('special_rules'),
  free_skill: boolean('free_skill'),
  is_gang_addition: boolean('is_gang_addition').default(false),
  limitation: numeric('limitation', { mode: 'number' }),
  alignment: alignment('alignment'),
  fighter_specialisation_id: uuid('fighter_specialisation_id'),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  fighter_specialisation: text('fighter_specialisation'),
  alliance_id: uuid('alliance_id'),
  alliance_crew_name: text('alliance_crew_name'),
  is_spyrer: boolean('is_spyrer').default(false),
  delegation_cost: numeric('delegation_cost', { mode: 'number' }),
  is_dramatis_personae: boolean('is_dramatis_personae').default(false).notNull(),
  edition_id: uuid('edition_id').notNull(),
  save: numeric('save', { mode: 'number' }),
  fighter_subtypes: json('fighter_subtypes').$type<string[]>().default(sql`'[]'::jsonb`).notNull(),
  starting_xp: numeric('starting_xp', { mode: 'number' }),
  is_vehicle: boolean('is_vehicle').default(false).notNull(),
  fighter_variant: text('fighter_variant'),
});

export const fighterTypeGangCost = pgTable('fighter_type_gang_cost', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  fighter_type_id: uuid('fighter_type_id'),
  gang_type_id: uuid('gang_type_id'),
  adjusted_cost: numeric('adjusted_cost', { mode: 'number' }),
  gang_affiliation_id: uuid('gang_affiliation_id'),
});

export const fighterTypeAvailability = pgTable('fighter_type_availability', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  fighter_type_id: uuid('fighter_type_id'),
  fighter_subtype: text('fighter_subtype'),
  gang_type_id: uuid('gang_type_id'),
  gang_origin_id: uuid('gang_origin_id'),
  gang_subtype_id: uuid('gang_subtype_id'),
  excluded: boolean('excluded').default(false).notNull(),
});

export const fighterTypeEquipment = pgTable('fighter_type_equipment', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  equipment_id: uuid('equipment_id'),
  fighter_type_id: uuid('fighter_type_id'),
  vehicle_type_id: uuid('vehicle_type_id'),
  custom_fighter_type_id: uuid('custom_fighter_type_id'),
  gang_type_id: uuid('gang_type_id'),
  gang_origin_id: uuid('gang_origin_id'),
  gang_subtype_id: uuid('gang_subtype_id'),
  fighter_subtype: text('fighter_subtype'),
  excluded: boolean('excluded').default(false).notNull(),
  fighter_specialisation_id: uuid('fighter_specialisation_id'),
});

export const equipmentDiscounts = pgTable('equipment_discounts', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  equipment_id: uuid('equipment_id'),
  gang_type_id: uuid('gang_type_id'),
  fighter_type_id: uuid('fighter_type_id'),
  adjusted_cost: numeric('adjusted_cost', { mode: 'number' }),
  gang_origin_id: uuid('gang_origin_id'),
  trade_points: text('trade_points'),
});

export const fighterEquipmentSelections = pgTable('fighter_equipment_selections', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  fighter_type_id: uuid('fighter_type_id').unique(),
  equipment_selection: json('equipment_selection'),
});

export const countLimits = pgTable('count_limits', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  fighter_type_id: uuid('fighter_type_id'),
  gang_type_id: uuid('gang_type_id'),
  gang_origin_id: uuid('gang_origin_id'),
  gang_subtype_id: uuid('gang_subtype_id'),
  min_count: integer('min_count'),
  max_count: integer('max_count'),
  equipment_id: uuid('equipment_id'),
  for_fighter_type_id: uuid('for_fighter_type_id'),
});

export const customFighterTypes = pgTable('custom_fighter_types', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  fighter_type: text('fighter_type'),
  gang_type: text('gang_type'),
  cost: numeric('cost', { mode: 'number' }),
  movement: numeric('movement', { mode: 'number' }),
  weapon_skill: numeric('weapon_skill', { mode: 'number' }),
  ballistic_skill: numeric('ballistic_skill', { mode: 'number' }),
  strength: numeric('strength', { mode: 'number' }),
  toughness: numeric('toughness', { mode: 'number' }),
  wounds: numeric('wounds', { mode: 'number' }),
  initiative: numeric('initiative', { mode: 'number' }),
  attacks: numeric('attacks', { mode: 'number' }),
  leadership: numeric('leadership', { mode: 'number' }),
  cool: numeric('cool', { mode: 'number' }),
  willpower: numeric('willpower', { mode: 'number' }),
  intelligence: numeric('intelligence', { mode: 'number' }),
  gang_type_id: uuid('gang_type_id'),
  special_rules: json('special_rules').$type<string[]>(),
  free_skill: boolean('free_skill'),
  user_id: uuid('user_id'),
  custom_gang_type_id: uuid('custom_gang_type_id'),
  description: text('description'),
  edition_id: uuid('edition_id').notNull(),
  save: numeric('save', { mode: 'number' }),
  fighter_subtypes: json('fighter_subtypes').$type<string[]>().default(sql`'[]'::jsonb`).notNull(),
  starting_xp: numeric('starting_xp', { mode: 'number' }),
  is_vehicle: boolean('is_vehicle').default(false).notNull(),
  fighter_variant: text('fighter_variant'),
});

export const fighterTypeSkillAccess = pgTable('fighter_type_skill_access', {
  id: uuid('id').defaultRandom().primaryKey(),
  fighter_type_id: uuid('fighter_type_id'),
  skill_type_id: uuid('skill_type_id'),
  access_level: text('access_level').$type<'primary' | 'secondary' | 'allowed'>().notNull(),
  custom_fighter_type_id: uuid('custom_fighter_type_id'),
  custom_skill_type_id: uuid('custom_skill_type_id'),
});

export const fighterSubtypes = pgTable('fighter_subtypes', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  subtype_name: text('subtype_name'),
  standard_subtype: boolean('standard_subtype').default(false),
  edition_id: uuid('edition_id').notNull(),
});

// A fighter's own skill set access, over its type's (set by archetypes and the
// Skill Access editor). One of skill_type_id / custom_skill_type_id is set.
export const fighterSkillAccessOverride = pgTable('fighter_skill_access_override', {
  id: uuid('id').defaultRandom().primaryKey(),
  fighter_id: uuid('fighter_id').notNull(),
  skill_type_id: uuid('skill_type_id'),
  custom_skill_type_id: uuid('custom_skill_type_id'),
  access_level: text('access_level').$type<'primary' | 'secondary' | 'allowed' | 'denied'>().notNull(),
  user_id: uuid('user_id'),
});

export const fighterDefaults = pgTable('fighter_defaults', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  fighter_type_id: uuid('fighter_type_id'),
  equipment_id: uuid('equipment_id'),
  skill_id: uuid('skill_id'),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  custom_fighter_type_id: uuid('custom_fighter_type_id'),
  custom_equipment_id: uuid('custom_equipment_id'),
  target_fighter_default_id: uuid('target_fighter_default_id'),
});

export const editions = pgTable('editions', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  released_at: date('released_at', { mode: 'string' }),
  is_current: boolean('is_current').default(false).notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
});

export const fighterSpecialisations = pgTable('fighter_specialisations', {
  id: uuid('id').defaultRandom().primaryKey(),
  specialisation_name: text('specialisation_name'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
});

export const skillAccessArchetypes = pgTable('skill_access_archetypes', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  description: text('description'),
  skill_access: json('skill_access').default(sql`'[]'::jsonb`).notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  fighter_subtype_id: uuid('fighter_subtype_id'),
});

export const vehicles = pgTable('vehicles', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  vehicle_name: text('vehicle_name'),
  movement: numeric('movement', { mode: 'number' }),
  front: numeric('front', { mode: 'number' }),
  side: numeric('side', { mode: 'number' }),
  rear: numeric('rear', { mode: 'number' }),
  hull_points: numeric('hull_points', { mode: 'number' }),
  handling: numeric('handling', { mode: 'number' }),
  save: numeric('save', { mode: 'number' }),
  body_slots: numeric('body_slots', { mode: 'number' }),
  drive_slots: numeric('drive_slots', { mode: 'number' }),
  engine_slots: numeric('engine_slots', { mode: 'number' }),
  special_rules: json('special_rules'),
  fighter_id: uuid('fighter_id'),
  body_slots_occupied: numeric('body_slots_occupied', { mode: 'number' }),
  drive_slots_occupied: numeric('drive_slots_occupied', { mode: 'number' }),
  engine_slots_occupied: numeric('engine_slots_occupied', { mode: 'number' }),
  vehicle_type_id: uuid('vehicle_type_id'),
  cost: numeric('cost', { mode: 'number' }),
  vehicle_type: text('vehicle_type'),
  gang_id: uuid('gang_id'),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  hardpoints: numeric('hardpoints', { mode: 'number' }),
});

export const vehicleTypes = pgTable('vehicle_types', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  vehicle_type: text('vehicle_type'),
  movement: numeric('movement', { mode: 'number' }),
  front: numeric('front', { mode: 'number' }),
  side: numeric('side', { mode: 'number' }),
  rear: numeric('rear', { mode: 'number' }),
  hull_points: numeric('hull_points', { mode: 'number' }),
  handling: numeric('handling', { mode: 'number' }),
  save: numeric('save', { mode: 'number' }),
  body_slots: numeric('body_slots', { mode: 'number' }),
  drive_slots: numeric('drive_slots', { mode: 'number' }),
  engine_slots: numeric('engine_slots', { mode: 'number' }),
  special_rules: json('special_rules'),
  body_slots_occupied: numeric('body_slots_occupied', { mode: 'number' }),
  drive_slots_occupied: numeric('drive_slots_occupied', { mode: 'number' }),
  engine_slots_occupied: numeric('engine_slots_occupied', { mode: 'number' }),
  gang_type_id: uuid('gang_type_id'),
  cost: numeric('cost', { mode: 'number' }),
  hardpoints: json('hardpoints'),
  edition_id: uuid('edition_id').notNull(),
});

export const fighterEquipment = pgTable('fighter_equipment', {
  equipment_id: uuid('equipment_id'),
  fighter_id: uuid('fighter_id'),
  id: uuid('id').defaultRandom().primaryKey(),
  purchase_cost: numeric('purchase_cost', { mode: 'number' }),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  original_cost: numeric('original_cost', { mode: 'number' }),
  vehicle_id: uuid('vehicle_id'),
  user_id: uuid('user_id').default(sql`auth.uid()`),
  is_master_crafted: boolean('is_master_crafted').default(false).notNull(),
  custom_equipment_id: uuid('custom_equipment_id'),
  gang_stash: boolean('gang_stash').default(false),
  gang_id: uuid('gang_id'),
  loadout_id: integer('loadout_id'),
  is_editable: boolean('is_editable').default(false),
  granted_by_equipment_id: uuid('granted_by_equipment_id'),
  cost_resource: json('cost_resource').$type<{ name: string; amount: number }>(),
  fighter_skill_id: uuid('fighter_skill_id'),
});

export const equipment = pgTable('equipment', {
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  equipment_name: text('equipment_name'),
  availability: text('availability'),
  cost: numeric('cost', { mode: 'number' }),
  variants: text('variants'),
  id: uuid('id').defaultRandom().primaryKey(),
  equipment_category: text('equipment_category').notNull(),
  equipment_type: text('equipment_type'),
  core_equipment: boolean('core_equipment'),
  equipment_category_id: uuid('equipment_category_id').notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  is_editable: boolean('is_editable').default(false),
  grants_equipment: json('grants_equipment'),
  is_consumable: boolean('is_consumable').default(false),
  edition_id: uuid('edition_id').notNull(),
  trade_points: text('trade_points').default(sql`'0'::text`).notNull(),
  stash_only: boolean('stash_only').default(false).notNull(),
});

export const weaponProfiles = pgTable('weapon_profiles', {
  equipment_id: uuid('equipment_id').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  profile_name: text('profile_name'),
  range_short: text('range_short').notNull(),
  range_long: text('range_long').notNull(),
  acc_short: text('acc_short').notNull(),
  acc_long: text('acc_long').notNull(),
  strength: text('strength').notNull(),
  ap: text('ap').notNull(),
  damage: text('damage').notNull(),
  ammo: text('ammo').notNull(),
  traits: text('traits'),
  id: uuid('id').defaultRandom().primaryKey(),
  weapon_group_id: uuid('weapon_group_id'),
  sort_order: integer('sort_order'),
  lethality: text('lethality'),
});

export const customEquipment = pgTable('custom_equipment', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  equipment_name: text('equipment_name'),
  availability: text('availability'),
  cost: numeric('cost', { mode: 'number' }),
  variant: text('variant'),
  equipment_category: text('equipment_category'),
  equipment_category_id: uuid('equipment_category_id'),
  equipment_type: text('equipment_type'),
  user_id: uuid('user_id').notNull(),
  is_editable: boolean('is_editable').default(false),
  is_consumable: boolean('is_consumable').default(false),
  description: text('description'),
  edition_id: uuid('edition_id').notNull(),
  trade_points: text('trade_points').default(sql`'0'::text`).notNull(),
});

export const customWeaponProfiles = pgTable('custom_weapon_profiles', {
  custom_equipment_id: uuid('custom_equipment_id').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  profile_name: text('profile_name'),
  range_short: text('range_short').notNull(),
  range_long: text('range_long').notNull(),
  acc_short: text('acc_short').notNull(),
  acc_long: text('acc_long').notNull(),
  strength: text('strength').notNull(),
  ap: text('ap').notNull(),
  damage: text('damage').notNull(),
  ammo: text('ammo').notNull(),
  traits: text('traits'),
  id: uuid('id').defaultRandom().primaryKey(),
  weapon_group_id: uuid('weapon_group_id'),
  sort_order: integer('sort_order'),
  user_id: uuid('user_id'),
  lethality: text('lethality'),
});

export const customFighterTypeEquipment = pgTable('custom_fighter_type_equipment', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  equipment_id: uuid('equipment_id'),
  custom_equipment_id: uuid('custom_equipment_id'),
  custom_fighter_type_id: uuid('custom_fighter_type_id'),
  user_id: uuid('user_id'),
});

export const fighterSkills = pgTable('fighter_skills', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  fighter_id: uuid('fighter_id'),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  skill_id: uuid('skill_id'),
  is_advance: boolean('is_advance').default(false).notNull(),
  credits_increase: bigint('credits_increase', { mode: 'number' }),
  xp_cost: numeric('xp_cost', { mode: 'number' }),
  fighter_injury_id: uuid('fighter_injury_id'),
  user_id: uuid('user_id'),
  fighter_effect_id: uuid('fighter_effect_id'),
  custom_skill_id: uuid('custom_skill_id'),
});

export const skillTypes = pgTable('skill_types', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  name: text('name').notNull(),
  legendary_name: boolean('legendary_name').default(false).notNull(),
  edition_id: uuid('edition_id').notNull(),
});

export const skills = pgTable('skills', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  name: text('name'),
  skill_type_id: uuid('skill_type_id'),
  gang_origin_id: uuid('gang_origin_id'),
  grants_equipment: json('grants_equipment'),
  usable_by: text('usable_by').array(),
});

export const customSkills = pgTable('custom_skills', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  skill_name: text('skill_name'),
  user_id: uuid('user_id'),
  skill_type_id: uuid('skill_type_id'),
  custom_skill_type_id: uuid('custom_skill_type_id'),
  description: text('description'),
});

export const customSkillTypes = pgTable('custom_skill_types', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  name: text('name'),
  user_id: uuid('user_id'),
  edition_id: uuid('edition_id').notNull(),
});

export const fighterEffects = pgTable('fighter_effects', {
  id: uuid('id').defaultRandom().primaryKey(),
  effect_name: text('effect_name'),
  fighter_id: uuid('fighter_id'),
  fighter_effect_type_id: uuid('fighter_effect_type_id'),
  type_specific_data: json('type_specific_data'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  vehicle_id: uuid('vehicle_id'),
  user_id: uuid('user_id').default(sql`auth.uid()`),
  fighter_equipment_id: uuid('fighter_equipment_id'),
  target_equipment_id: uuid('target_equipment_id'),
  fighter_skill_id: uuid('fighter_skill_id'),
  sort_order: integer('sort_order'),
});

export const fighterEffectTypes = pgTable('fighter_effect_types', {
  id: uuid('id').defaultRandom().primaryKey(),
  effect_name: text('effect_name'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  fighter_effect_category_id: uuid('fighter_effect_category_id'),
  type_specific_data: json('type_specific_data'),
  sort_order: integer('sort_order'),
  edition_id: uuid('edition_id').notNull(),
});

export const fighterEffectTypeModifiers = pgTable('fighter_effect_type_modifiers', {
  id: uuid('id').defaultRandom().primaryKey(),
  fighter_effect_type_id: uuid('fighter_effect_type_id'),
  stat_name: text('stat_name'),
  default_numeric_value: integer('default_numeric_value'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  operation: text('operation'),
});

export const gangRules = pgTable('gang_rules', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  fighter_effect_type_id: uuid('fighter_effect_type_id').notNull(),
  gang_type_id: uuid('gang_type_id').notNull(),
  gang_origin_id: uuid('gang_origin_id'),
  gang_subtype_id: uuid('gang_subtype_id'),
  excluded: boolean('excluded').default(false).notNull(),
});

export const fighterEffectCategories = pgTable('fighter_effect_categories', {
  id: uuid('id').defaultRandom().primaryKey(),
  category_name: text('category_name'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
});

export const fighterEffectModifiers = pgTable('fighter_effect_modifiers', {
  id: uuid('id').defaultRandom().primaryKey(),
  stat_name: text('stat_name'),
  fighter_effect_id: uuid('fighter_effect_id'),
  numeric_value: integer('numeric_value'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  operation: text('operation'),
  user_id: uuid('user_id'),
});

export const exoticBeasts = pgTable('exotic_beasts', {
  id: uuid('id').defaultRandom().primaryKey(),
  fighter_type_id: uuid('fighter_type_id'),
  equipment_id: uuid('equipment_id'),
  custom_equipment_id: uuid('custom_equipment_id'),
  custom_fighter_type_id: uuid('custom_fighter_type_id'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
});

export const fighterExoticBeasts = pgTable('fighter_exotic_beasts', {
  id: uuid('id').defaultRandom().primaryKey(),
  fighter_owner_id: uuid('fighter_owner_id'),
  fighter_pet_id: uuid('fighter_pet_id'),
  fighter_equipment_id: uuid('fighter_equipment_id'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
});

export const fighterLoadouts = pgTable('fighter_loadouts', {
  id: uuid('id').defaultRandom().primaryKey(),
  fighter_id: uuid('fighter_id').notNull(),
  loadout_name: text('loadout_name').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  user_id: uuid('user_id'),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
});

export const fighterLoadoutEquipment = pgTable('fighter_loadout_equipment', {
  loadout_id: uuid('loadout_id').notNull(),
  fighter_equipment_id: uuid('fighter_equipment_id').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
}, (table) => [primaryKey({ columns: [table.loadout_id, table.fighter_equipment_id] })]);

export const alliances = pgTable('alliances', {
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  alliance_type: text('alliance_type'),
  alliance_name: text('alliance_name'),
  alignment: text('alignment'),
  strong_alliance: uuid('strong_alliance'),
  id: uuid('id').defaultRandom().primaryKey(),
  alliance_crew_name: text('alliance_crew_name'),
  edition_id: uuid('edition_id').notNull(),
  tithe_cost: numeric('tithe_cost', { mode: 'number' }),
});

export const gangAffiliation = pgTable('gang_affiliation', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  name: text('name'),
  fighter_type_id: uuid('fighter_type_id'),
  edition_id: uuid('edition_id').notNull(),
});

export const gangOriginCategories = pgTable('gang_origin_categories', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  category_name: text('category_name'),
});

export const gangOrigins = pgTable('gang_origins', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  origin_name: text('origin_name'),
  gang_origin_category_id: uuid('gang_origin_category_id'),
  edition_id: uuid('edition_id').notNull(),
});

export const gangTypes = pgTable('gang_types', {
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  gang_type: text('gang_type').notNull(),
  id: uuid('id').defaultRandom().primaryKey(),
  alignment: alignment('alignment'),
  is_hidden: boolean('is_hidden').default(false),
  trading_post_type_id: uuid('trading_post_type_id'),
  affiliation: boolean('affiliation').default(false),
  gang_origin_category_id: uuid('gang_origin_category_id'),
  edition_id: uuid('edition_id').notNull(),
  parent_gang_type_id: uuid('parent_gang_type_id'),
  parent_gang_type_name: text('parent_gang_type_name'),
});

export const customGangTypes = pgTable('custom_gang_types', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  user_id: uuid('user_id').notNull(),
  gang_type: text('gang_type').notNull(),
  alignment: alignment('alignment'),
  trading_post_type_id: uuid('trading_post_type_id'),
  description: text('description'),
  edition_id: uuid('edition_id').notNull(),
});

export const gangPortraits = pgTable('gang_portraits', {
  id: uuid('id').defaultRandom().primaryKey(),
  storage_path: text('storage_path').notNull(),
  credit: json('credit').notNull(),
  group_label: text('group_label').notNull(),
  style: text('style').notNull(),
  label: text('label'),
});

export const campaignPortraits = pgTable('campaign_portraits', {
  id: uuid('id').defaultRandom().primaryKey(),
  storage_path: text('storage_path').notNull(),
  credit: json('credit').notNull(),
  style: text('style').notNull(),
  campaign_type_id: uuid('campaign_type_id').notNull(),
});

export const gangSkillSetRanks = pgTable('gang_skill_set_ranks', {
  gang_id: uuid('gang_id').notNull(),
  rank: integer('rank').notNull(),
  skill_type_id: uuid('skill_type_id').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
}, (table) => [primaryKey({ columns: [table.gang_id, table.rank] })]);

export const campaignTypes = pgTable('campaign_types', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  campaign_type_name: text('campaign_type_name'),
  description: text('description'),
  image_url: text('image_url'),
  trading_posts: json('trading_posts').$type<string[]>(),
  edition_id: uuid('edition_id').notNull(),
  phases: json('phases').$type<string[]>(),
});

export const campaignTriumphs = pgTable('campaign_triumphs', {
  id: uuid('id').defaultRandom().primaryKey(),
  triumph: text('triumph'),
  criteria: text('criteria'),
  campaign_type_id: uuid('campaign_type_id'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
});

export const campaigns = pgTable('campaigns', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  campaign_name: text('campaign_name'),
  campaign_type_id: uuid('campaign_type_id'),
  status: text('status'),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  note: text('note'),
  description: text('description'),
  image_url: text('image_url'),
  trading_posts: json('trading_posts').$type<string[]>(),
  discord_channel_id: text('discord_channel_id'),
  discord_guild_id: text('discord_guild_id'),
  discord_channel_type: integer('discord_channel_type').default(0).notNull(),
  created_by: uuid('created_by').default(sql`auth.uid()`),
  custom_trading_posts: json('custom_trading_posts').$type<string[]>(),
  allow_join_requests: boolean('allow_join_requests').default(false).notNull(),
  allow_trading: boolean('allow_trading').default(false).notNull(),
  current_cycle: integer('current_cycle'),
  current_phase: text('current_phase'),
  campaign_portrait_id: uuid('campaign_portrait_id'),
  discord_dice_rolls: boolean('discord_dice_rolls').default(false).notNull(),
  discord_dice_roll_channel_id: text('discord_dice_roll_channel_id'),
});

export const campaignMembers = pgTable('campaign_members', {
  id: uuid('id').defaultRandom().primaryKey(),
  user_id: uuid('user_id').notNull(),
  campaign_id: uuid('campaign_id'),
  invited_by: uuid('invited_by'),
  role: text('role'),
  invited_at: timestamp('invited_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  joined_at: timestamp('joined_at', { withTimezone: true, mode: 'string' }),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  is_favourite: boolean('is_favourite').default(false).notNull(),
  favourite_order: integer('favourite_order'),
});

export const campaignGangs = pgTable('campaign_gangs', {
  id: uuid('id').defaultRandom().primaryKey(),
  campaign_id: uuid('campaign_id'),
  user_id: uuid('user_id').notNull(),
  role: text('role'),
  status: text('status'),
  invited_at: timestamp('invited_at', { withTimezone: true, mode: 'string' }),
  joined_at: timestamp('joined_at', { withTimezone: true, mode: 'string' }),
  invited_by: uuid('invited_by'),
  gang_id: uuid('gang_id'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  campaign_member_id: uuid('campaign_member_id'),
  campaign_type_allegiance_id: uuid('campaign_type_allegiance_id'),
  campaign_allegiance_id: uuid('campaign_allegiance_id'),
});

export const campaignTerritories = pgTable('campaign_territories', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  territory_id: uuid('territory_id'),
  campaign_id: uuid('campaign_id'),
  owner: json('owner'),
  territory_name: text('territory_name'),
  gang_id: uuid('gang_id'),
  ruined: boolean('ruined').default(false),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  default_gang_territory: boolean('default_gang_territory').default(false),
  playing_card: text('playing_card'),
  description: text('description'),
  map_object_id: uuid('map_object_id'),
  map_hex_coords: json('map_hex_coords'),
  show_name_on_map: boolean('show_name_on_map').default(true),
  credits: numeric('credits', { mode: 'number' }),
});

export const tradingPostTypes = pgTable('trading_post_types', {
  id: uuid('id').defaultRandom().primaryKey(),
  trading_post_name: text('trading_post_name'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  edition_id: uuid('edition_id').notNull(),
});

export const customTradingPosts = pgTable('custom_trading_posts', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  user_id: uuid('user_id').notNull(),
  custom_trading_post_name: text('custom_trading_post_name').notNull(),
  description: text('description'),
  edition_id: uuid('edition_id').notNull(),
});

export const customTradingPostEquipment = pgTable('custom_trading_post_equipment', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  user_id: uuid('user_id').notNull(),
  custom_trading_post_id: uuid('custom_trading_post_id').notNull(),
  equipment_id: uuid('equipment_id'),
  custom_equipment_id: uuid('custom_equipment_id'),
  cost_override: numeric('cost_override', { mode: 'number' }),
  availability_override: text('availability_override'),
  sort_order: integer('sort_order'),
  cost_type_resource_id: uuid('cost_type_resource_id'),
  cost_campaign_resource_id: uuid('cost_campaign_resource_id'),
  cost_reputation: boolean('cost_reputation').default(false).notNull(),
  cost_resource_amount: numeric('cost_resource_amount', { mode: 'number' }),
  banned: boolean('banned').default(false).notNull(),
});

export const campaignAllegiances = pgTable('campaign_allegiances', {
  id: uuid('id').defaultRandom().primaryKey(),
  campaign_id: uuid('campaign_id').notNull(),
  allegiance_name: text('allegiance_name').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
});

export const campaignTypeAllegiances = pgTable('campaign_type_allegiances', {
  id: uuid('id').defaultRandom().primaryKey(),
  campaign_type_id: uuid('campaign_type_id').notNull(),
  allegiance_name: text('allegiance_name').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
});

export const campaignTypeResources = pgTable('campaign_type_resources', {
  id: uuid('id').defaultRandom().primaryKey(),
  campaign_type_id: uuid('campaign_type_id').notNull(),
  resource_name: text('resource_name').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
});

export const campaignTypeSideJobRewards = pgTable('campaign_type_side_job_rewards', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  campaign_type_id: uuid('campaign_type_id').notNull(),
  phase: text('phase').notNull(),
  campaign_type_resource_id: uuid('campaign_type_resource_id'),
  amount: text('amount').notNull(),
});

export const campaignResources = pgTable('campaign_resources', {
  id: uuid('id').defaultRandom().primaryKey(),
  campaign_id: uuid('campaign_id').notNull(),
  resource_name: text('resource_name').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
});

export const campaignCustomTriumphs = pgTable('campaign_custom_triumphs', {
  id: uuid('id').defaultRandom().primaryKey(),
  campaign_id: uuid('campaign_id').notNull(),
  triumph: text('triumph').notNull(),
  measurement: text('measurement').$type<TriumphMeasurement>().notNull(),
  created_by: uuid('created_by').default(sql`auth.uid()`),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
});

export const campaignGangResources = pgTable('campaign_gang_resources', {
  id: uuid('id').defaultRandom().primaryKey(),
  campaign_gang_id: uuid('campaign_gang_id').notNull(),
  campaign_type_resource_id: uuid('campaign_type_resource_id'),
  campaign_resource_id: uuid('campaign_resource_id'),
  quantity: numeric('quantity', { mode: 'number' }).default(0).notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
});

export const tacticsCards = pgTable('tactics_cards', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  edition_id: uuid('edition_id').notNull(),
  name: text('name').notNull(),
  d66_min: smallint('d66_min'),
  d66_max: smallint('d66_max'),
  tactics_cards_pack_id: uuid('tactics_cards_pack_id').notNull(),
});

export const gangTacticsCards = pgTable('gang_tactics_cards', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  gang_id: uuid('gang_id').notNull(),
  tactics_cards_id: uuid('tactics_cards_id').notNull(),
  description: text('description'),
});

export const gangSubtypeTypes = pgTable('gang_subtype_types', {
  id: uuid('id').defaultRandom().primaryKey(),
  subtype: text('subtype'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  edition_id: uuid('edition_id').notNull(),
});

export const profiles = pgTable('profiles', {
  id: uuid('id').primaryKey(),
  username: text('username').notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).default(sql`timezone('utc'::text, now())`).notNull(),
  avatar_url: text('avatar_url'),
  patreon_user_id: text('patreon_user_id'),
  patron_status: text('patron_status'),
  patreon_tier_title: text('patreon_tier_title'),
  patreon_tier_id: text('patreon_tier_id'),
  patreon_discord_role_ids: text('patreon_discord_role_ids').array(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).default(sql`timezone('utc'::text, now())`),
  welcome_notified_at: timestamp('welcome_notified_at', { withTimezone: true, mode: 'string' }),
  inactive_nudge_notified_at: timestamp('inactive_nudge_notified_at', { withTimezone: true, mode: 'string' }),
});

export const userRoles = pgTable('user_roles', {
  user_id: uuid('user_id').primaryKey(),
  role: text('role').$type<'admin' | 'moderator'>().notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
});

export const friends = pgTable('friends', {
  id: uuid('id').defaultRandom().primaryKey(),
  requester_id: uuid('requester_id').notNull(),
  addressee_id: uuid('addressee_id').notNull(),
  status: varchar('status', { length: 20 }).$type<'pending' | 'accepted' | 'blocked'>().notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow(),
});

export const notifications = pgTable('notifications', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  text: varchar('text').notNull(),
  type: varchar('type').$type<NotificationType>().notNull(),
  sender_id: uuid('sender_id'),
  receiver_id: uuid('receiver_id').notNull(),
  dismissed: boolean('dismissed').default(false).notNull(),
  link: text('link'),
  expires_at: timestamp('expires_at', { withTimezone: true, mode: 'string' }).default(sql`(now() + '30 days'::interval)`).notNull(),
  is_html: boolean('is_html').default(false).notNull(),
  send_id: uuid('send_id'),
});

export const scenarioTables = pgTable('scenario_tables', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  edition_id: uuid('edition_id').notNull(),
  gang_type_id: uuid('gang_type_id'),
  table_type: text('table_type').$type<ScenarioTableType>().notNull(),
  name: text('name').notNull(),
});

export const scenarioTableEntries = pgTable('scenario_table_entries', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  edition_id: uuid('edition_id').notNull(),
  scenario_table_id: uuid('scenario_table_id').notNull(),
  name: text('name').notNull(),
  d6_min: smallint('d6_min').notNull(),
  d6_max: smallint('d6_max').notNull(),
});

export const liveBattles = pgTable('live_battles', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  created_by: uuid('created_by'),
  campaign_id: uuid('campaign_id'),
  scenario: text('scenario'),
  status: text('status').$type<LiveBattleStatus>().default(sql`'''pre_battle''::text'::text`).notNull(),
  winner_gang_id: uuid('winner_gang_id'),
  campaign_battle_id: uuid('campaign_battle_id'),
  round: integer('round').default(1).notNull(),
  claimed_territory: text('claimed_territory'),
  edition_id: uuid('edition_id').notNull(),
  deployment_id: uuid('deployment_id'),
  objective_id: uuid('objective_id'),
  crew_selection_id: uuid('crew_selection_id'),
  crew_selection_name: text('crew_selection_name'),
  deployment_name: text('deployment_name'),
  objective_name: text('objective_name'),
});

export const liveBattleParticipants = pgTable('live_battle_participants', {
  id: uuid('id').defaultRandom().primaryKey(),
  live_battle_id: uuid('live_battle_id').notNull(),
  user_id: uuid('user_id').notNull(),
  gang_id: uuid('gang_id').notNull(),
  role: text('role').$type<LiveBattleParticipant['role']>().default(sql`'none'::text`).notNull(),
  gang_rating_snapshot: integer('gang_rating_snapshot'),
  credits_earned: integer('credits_earned').default(0).notNull(),
  reputation_change: integer('reputation_change').default(0).notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  ready: boolean('ready').default(false),
  is_winner: boolean('is_winner').default(false).notNull(),
  claimed_territory: boolean('claimed_territory').default(false).notNull(),
  resource_changes: json('resource_changes').$type<LiveBattleParticipant['resource_changes']>().default(sql`'[]'::jsonb`).notNull(),
  side_job_id: uuid('side_job_id'),
  side_job_completed: boolean('side_job_completed').default(false).notNull(),
  side_job_name: text('side_job_name'),
});

export const liveBattleFighters = pgTable('live_battle_fighters', {
  id: uuid('id').defaultRandom().primaryKey(),
  live_battle_id: uuid('live_battle_id').notNull(),
  participant_id: uuid('participant_id').notNull(),
  fighter_id: uuid('fighter_id').notNull(),
  live_battle_record: json('live_battle_record').$type<Partial<LiveBattleRecord>>().default(sql`'{"injuries": [], "xp_earned": 0, "conditions": [], "activations": 1}'::jsonb`).notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  loadout_id: uuid('loadout_id'),
});

export const territories = pgTable('territories', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  campaign_type_id: uuid('campaign_type_id'),
  territory_name: text('territory_name').notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  playing_card: text('playing_card'),
  edition_id: uuid('edition_id').notNull(),
  credits: numeric('credits', { mode: 'number' }),
  controlled_gang_type_id: uuid('controlled_gang_type_id'),
  controlled_credits: numeric('controlled_credits', { mode: 'number' }),
});

export const scenarios = pgTable('scenarios', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  scenario_name: text('scenario_name'),
  campaign_type_id: uuid('campaign_type_id'),
  scenario_tags: text('scenario_tags'),
  scenario_number: numeric('scenario_number', { mode: 'number' }),
  edition_id: uuid('edition_id').notNull(),
});

export const campaignBattles = pgTable('campaign_battles', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  scenario_id: uuid('scenario_id'),
  note: text('note'),
  campaign_id: uuid('campaign_id'),
  participants: json('participants').$type<BattleParticipant[] | string>(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  scenario: text('scenario'),
  territory_id: uuid('territory_id'),
  cycle: integer('cycle'),
  campaign_territory_id: uuid('campaign_territory_id'),
  status: text('status').$type<BattleStatus>().default(sql`'played'::text`).notNull(),
  challenger_gang_id: uuid('challenger_gang_id'),
  challenged_gang_id: uuid('challenged_gang_id'),
  deployment_id: uuid('deployment_id'),
  objective_id: uuid('objective_id'),
  crew_selection_id: uuid('crew_selection_id'),
  crew_selection_name: text('crew_selection_name'),
  deployment_name: text('deployment_name'),
  objective_name: text('objective_name'),
  challenge_order: integer('challenge_order'),
});

export const campaignTrades = pgTable('campaign_trades', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  resolved_at: timestamp('resolved_at', { withTimezone: true, mode: 'string' }),
  campaign_id: uuid('campaign_id').notNull(),
  proposer_gang_id: uuid('proposer_gang_id').notNull(),
  counterparty_gang_id: uuid('counterparty_gang_id'),
  parent_trade_id: uuid('parent_trade_id'),
  title: varchar('title', { length: 100 }).notNull(),
  note: text('note'),
  status: text('status').$type<CampaignTradeStatus>().default(sql`'open'::text`).notNull(),
});

export const campaignTradeItems = pgTable('campaign_trade_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  trade_id: uuid('trade_id').notNull(),
  giving_gang_id: uuid('giving_gang_id').notNull(),
  kind: text('kind').$type<CampaignTradeItemKind>().notNull(),
  fighter_id: uuid('fighter_id'),
  fighter_equipment_id: uuid('fighter_equipment_id'),
  amount: numeric('amount', { mode: 'number' }),
  campaign_type_resource_id: uuid('campaign_type_resource_id'),
  campaign_resource_id: uuid('campaign_resource_id'),
  description: text('description'),
  locked: boolean('locked').default(true).notNull(),
});

export const campaignMaps = pgTable('campaign_maps', {
  id: uuid('id').defaultRandom().primaryKey(),
  campaign_id: uuid('campaign_id').notNull(),
  background_image_url: text('background_image_url').notNull(),
  hex_grid_enabled: boolean('hex_grid_enabled').default(false).notNull(),
  hex_size: numeric('hex_size', { mode: 'number' }).default(50).notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow(),
});

export const campaignMapObjects = pgTable('campaign_map_objects', {
  id: uuid('id').defaultRandom().primaryKey(),
  campaign_map_id: uuid('campaign_map_id').notNull(),
  object_type: text('object_type').notNull(),
  geometry: json('geometry').$type<Record<string, unknown>>().notNull(),
  properties: json('properties').$type<Record<string, unknown>>().default(sql`'{}'::jsonb`),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow(),
});

export const customShared = pgTable('custom_shared', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  custom_equipment_id: uuid('custom_equipment_id'),
  custom_fighter_type_id: uuid('custom_fighter_type_id'),
  campaign_id: uuid('campaign_id'),
  user_id: uuid('user_id'),
  custom_skill_id: uuid('custom_skill_id'),
  custom_gang_type_id: uuid('custom_gang_type_id'),
  custom_trading_post_id: uuid('custom_trading_post_id'),
  custom_collection_id: uuid('custom_collection_id'),
  edition_id: uuid('edition_id').notNull(),
});

export const customCollections = pgTable('custom_collections', {
  id: uuid('id').defaultRandom().primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  user_id: uuid('user_id').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  items: json('items').$type<CollectionItem[]>().default(sql`'[]'::jsonb`).notNull(),
  edition_id: uuid('edition_id').notNull(),
});

export const forumCategories = pgTable('forum_categories', {
  id: uuid('id').defaultRandom().primaryKey(),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  image_url: text('image_url'),
  position: integer('position').default(0).notNull(),
  moderators_only: boolean('moderators_only').default(false).notNull(),
  thread_count: integer('thread_count').default(0).notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
});

export const forumThreads = pgTable('forum_threads', {
  id: uuid('id').defaultRandom().primaryKey(),
  number: bigint('number', { mode: 'number' }).notNull(),
  category_id: uuid('category_id').notNull(),
  title: text('title').notNull(),
  author_id: uuid('author_id'),
  is_pinned: boolean('is_pinned').default(false).notNull(),
  is_locked: boolean('is_locked').default(false).notNull(),
  post_count: integer('post_count').default(0).notNull(),
  last_post_at: timestamp('last_post_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  last_post_author_id: uuid('last_post_author_id'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  updated_by: uuid('updated_by'),
  article_published_at: timestamp('article_published_at', { withTimezone: true, mode: 'string' }),
  imported_author_id: uuid('imported_author_id'),
});

export const forumPosts = pgTable('forum_posts', {
  id: uuid('id').defaultRandom().primaryKey(),
  thread_id: uuid('thread_id').notNull(),
  post_number: integer('post_number').notNull(),
  author_id: uuid('author_id'),
  content: text('content').notNull(),
  like_count: integer('like_count').default(0).notNull(),
  poll: json('poll').$type<ForumPollDefinition>(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  deleted_at: timestamp('deleted_at', { withTimezone: true, mode: 'string' }),
  deleted_by: uuid('deleted_by'),
  imported_author_id: uuid('imported_author_id'),
});

export const forumImportedAuthors = pgTable('forum_imported_authors', {
  id: uuid('id').primaryKey(),
  xf_user_id: integer('xf_user_id'),
  username: text('username').notNull(),
  profile_id: uuid('profile_id'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
});

export const forumPostLikes = pgTable('forum_post_likes', {
  post_id: uuid('post_id').notNull(),
  user_id: uuid('user_id').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [primaryKey({ columns: [table.post_id, table.user_id] })]);

export const forumPollVotes = pgTable('forum_poll_votes', {
  post_id: uuid('post_id').notNull(),
  user_id: uuid('user_id'),
  imported_author_id: uuid('imported_author_id'),
  option: smallint('option').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
});

export const forumReports = pgTable('forum_reports', {
  post_id: uuid('post_id').notNull(),
  reporter_id: uuid('reporter_id').notNull(),
  reason: text('reason').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [primaryKey({ columns: [table.post_id, table.reporter_id] })]);

export const forumBans = pgTable('forum_bans', {
  id: uuid('id').defaultRandom().primaryKey(),
  user_id: uuid('user_id').notNull(),
  reason: text('reason').notNull(),
  expires_at: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
  banned_by: uuid('banned_by'),
  lifted_at: timestamp('lifted_at', { withTimezone: true, mode: 'string' }),
  lifted_by: uuid('lifted_by'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
});

export const forumArticleSubmissions = pgTable('forum_article_submissions', {
  thread_id: uuid('thread_id').primaryKey(),
  status: text('status').$type<'submitted' | 'changes_requested' | 'declined'>().default('submitted').notNull(),
  review_note: text('review_note'),
  submitted_at: timestamp('submitted_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  reviewed_at: timestamp('reviewed_at', { withTimezone: true, mode: 'string' }),
  reviewed_by: uuid('reviewed_by'),
});

export const forumTags = pgTable('forum_tags', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
});

export const forumThreadTags = pgTable('forum_thread_tags', {
  thread_id: uuid('thread_id').notNull(),
  tag_id: uuid('tag_id').notNull(),
}, (table) => [primaryKey({ columns: [table.thread_id, table.tag_id] })]);

export const forumThreadReads = pgTable('forum_thread_reads', {
  user_id: uuid('user_id').notNull(),
  thread_id: uuid('thread_id').notNull(),
  last_read_at: timestamp('last_read_at', { withTimezone: true, mode: 'string' }).notNull(),
}, (table) => [primaryKey({ columns: [table.user_id, table.thread_id] })]);

// A one() that names its join columns (fields/references) needs nothing more.
// A many() is matched to the one() pointing back at its table, so where two
// one()s point at the same table, each pair gets a relationName:
// gangs.fighters (gang_id) and gangs.captives (captured_by_gang_id), and
// fighters.fighter_exotic_beasts (fighter_owner_id, not fighter_pet_id).

export const gangsRelations = relations(gangs, ({ one, many }) => ({
  fighters: many(fighters, { relationName: 'gang_fighters' }),
  captives: many(fighters, { relationName: 'gang_captives' }),
  vehicles: many(vehicles),
  alliance: one(alliances, {
    fields: [gangs.alliance_id],
    references: [alliances.id],
  }),
  gang_affiliation: one(gangAffiliation, {
    fields: [gangs.gang_affiliation_id],
    references: [gangAffiliation.id],
  }),
  gang_origin: one(gangOrigins, {
    fields: [gangs.gang_origin_id],
    references: [gangOrigins.id],
  }),
  gang_types: one(gangTypes, {
    fields: [gangs.gang_type_id],
    references: [gangTypes.id],
  }),
  custom_gang_type: one(customGangTypes, {
    fields: [gangs.custom_gang_type_id],
    references: [customGangTypes.id],
  }),
  gang_portrait: one(gangPortraits, {
    fields: [gangs.gang_portrait_id],
    references: [gangPortraits.id],
  }),
  gang_skill_set_ranks: many(gangSkillSetRanks),
  campaign_gangs: many(campaignGangs),
  proposed_trades: many(campaignTrades, { relationName: 'trade_proposer' }),
  counterparty_trades: many(campaignTrades, { relationName: 'trade_counterparty' }),
  given_trade_items: many(campaignTradeItems, { relationName: 'trade_item_giving_gang' }),
}));

export const gangOriginsRelations = relations(gangOrigins, ({ one }) => ({
  gang_origin_categories: one(gangOriginCategories, {
    fields: [gangOrigins.gang_origin_category_id],
    references: [gangOriginCategories.id],
  }),
}));

export const gangTypesRelations = relations(gangTypes, ({ one }) => ({
  gang_origin_categories: one(gangOriginCategories, {
    fields: [gangTypes.gang_origin_category_id],
    references: [gangOriginCategories.id],
  }),
  editions: one(editions, {
    fields: [gangTypes.edition_id],
    references: [editions.id],
  }),
}));

export const customGangTypesRelations = relations(customGangTypes, ({ one }) => ({
  editions: one(editions, {
    fields: [customGangTypes.edition_id],
    references: [editions.id],
  }),
}));

export const gangSkillSetRanksRelations = relations(gangSkillSetRanks, ({ one }) => ({
  gang: one(gangs, {
    fields: [gangSkillSetRanks.gang_id],
    references: [gangs.id],
  }),
}));

export const campaignGangsRelations = relations(campaignGangs, ({ one, many }) => ({
  campaign_member: one(campaignMembers, {
    fields: [campaignGangs.campaign_member_id],
    references: [campaignMembers.id],
  }),
  campaign: one(campaigns, {
    fields: [campaignGangs.campaign_id],
    references: [campaigns.id],
  }),
  campaign_allegiance: one(campaignAllegiances, {
    fields: [campaignGangs.campaign_allegiance_id],
    references: [campaignAllegiances.id],
  }),
  campaign_type_allegiance: one(campaignTypeAllegiances, {
    fields: [campaignGangs.campaign_type_allegiance_id],
    references: [campaignTypeAllegiances.id],
  }),
  campaign_gang_resources: many(campaignGangResources),
  gang: one(gangs, {
    fields: [campaignGangs.gang_id],
    references: [gangs.id],
  }),
}));

export const campaignPortraitsRelations = relations(campaignPortraits, ({ one }) => ({
  campaign_type: one(campaignTypes, {
    fields: [campaignPortraits.campaign_type_id],
    references: [campaignTypes.id],
  }),
}));

export const campaignsRelations = relations(campaigns, ({ one, many }) => ({
  campaign_type: one(campaignTypes, {
    fields: [campaigns.campaign_type_id],
    references: [campaignTypes.id],
  }),
  campaign_portrait: one(campaignPortraits, {
    fields: [campaigns.campaign_portrait_id],
    references: [campaignPortraits.id],
  }),
  campaign_territories: many(campaignTerritories),
  campaign_resources: many(campaignResources),
  campaign_allegiances: many(campaignAllegiances),
  campaign_gangs: many(campaignGangs),
  campaign_trades: many(campaignTrades),
}));

export const campaignTypesRelations = relations(campaignTypes, ({ one, many }) => ({
  campaign_type_resources: many(campaignTypeResources),
  campaign_type_allegiances: many(campaignTypeAllegiances),
  side_job_rewards: many(campaignTypeSideJobRewards),
  editions: one(editions, {
    fields: [campaignTypes.edition_id],
    references: [editions.id],
  }),
}));

export const campaignTerritoriesRelations = relations(campaignTerritories, ({ one }) => ({
  campaign: one(campaigns, {
    fields: [campaignTerritories.campaign_id],
    references: [campaigns.id],
  }),
  gang: one(gangs, {
    fields: [campaignTerritories.gang_id],
    references: [gangs.id],
  }),
  territory: one(territories, {
    fields: [campaignTerritories.territory_id],
    references: [territories.id],
  }),
}));

export const campaignResourcesRelations = relations(campaignResources, ({ one }) => ({
  campaign: one(campaigns, {
    fields: [campaignResources.campaign_id],
    references: [campaigns.id],
  }),
}));

export const campaignTypeResourcesRelations = relations(campaignTypeResources, ({ one }) => ({
  campaign_type: one(campaignTypes, {
    fields: [campaignTypeResources.campaign_type_id],
    references: [campaignTypes.id],
  }),
}));

export const campaignTypeSideJobRewardsRelations = relations(campaignTypeSideJobRewards, ({ one }) => ({
  campaign_type: one(campaignTypes, {
    fields: [campaignTypeSideJobRewards.campaign_type_id],
    references: [campaignTypes.id],
  }),
  resource: one(campaignTypeResources, {
    fields: [campaignTypeSideJobRewards.campaign_type_resource_id],
    references: [campaignTypeResources.id],
  }),
}));

export const campaignGangResourcesRelations = relations(campaignGangResources, ({ one }) => ({
  campaign_gang: one(campaignGangs, {
    fields: [campaignGangResources.campaign_gang_id],
    references: [campaignGangs.id],
  }),
  campaign_type_resource: one(campaignTypeResources, {
    fields: [campaignGangResources.campaign_type_resource_id],
    references: [campaignTypeResources.id],
  }),
  campaign_resource: one(campaignResources, {
    fields: [campaignGangResources.campaign_resource_id],
    references: [campaignResources.id],
  }),
}));

export const fightersRelations = relations(fighters, ({ one, many }) => ({
  gang: one(gangs, {
    fields: [fighters.gang_id],
    references: [gangs.id],
    relationName: 'gang_fighters',
  }),
  captured_by: one(gangs, {
    fields: [fighters.captured_by_gang_id],
    references: [gangs.id],
    relationName: 'gang_captives',
  }),
  fighter_gang_legacy: one(fighterGangLegacy, {
    fields: [fighters.fighter_gang_legacy_id],
    references: [fighterGangLegacy.id],
  }),
  fighter_types: one(fighterTypes, {
    fields: [fighters.fighter_type_id],
    references: [fighterTypes.id],
  }),
  fighter_specialisations: one(fighterSpecialisations, {
    fields: [fighters.fighter_specialisation_id],
    references: [fighterSpecialisations.id],
  }),
  custom_fighter_type: one(customFighterTypes, {
    fields: [fighters.custom_fighter_type_id],
    references: [customFighterTypes.id],
  }),
  selected_archetype: one(skillAccessArchetypes, {
    fields: [fighters.selected_archetype_id],
    references: [skillAccessArchetypes.id],
  }),
  // Set on an exotic beast: the link to the fighter that owns it
  beast_link: one(fighterExoticBeasts, {
    fields: [fighters.fighter_pet_id],
    references: [fighterExoticBeasts.id],
  }),
  fighter_equipment: many(fighterEquipment),
  fighter_skills: many(fighterSkills),
  fighter_effects: many(fighterEffects),
  fighter_exotic_beasts: many(fighterExoticBeasts, { relationName: 'beast_owner' }),
  fighter_loadouts: many(fighterLoadouts),
  vehicles: many(vehicles),
}));

export const fighterTypesRelations = relations(fighterTypes, ({ one, many }) => ({
  editions: one(editions, {
    fields: [fighterTypes.edition_id],
    references: [editions.id],
  }),
  // fighter_type_id, not for_fighter_type_id: that column limits equipment.
  count_limits: many(countLimits, { relationName: 'fighter_type_count_limits' }),
}));

export const countLimitsRelations = relations(countLimits, ({ one }) => ({
  fighter_types: one(fighterTypes, {
    fields: [countLimits.fighter_type_id],
    references: [fighterTypes.id],
    relationName: 'fighter_type_count_limits',
  }),
}));

export const customFighterTypesRelations = relations(customFighterTypes, ({ one }) => ({
  editions: one(editions, {
    fields: [customFighterTypes.edition_id],
    references: [editions.id],
  }),
  custom_gang_type: one(customGangTypes, {
    fields: [customFighterTypes.custom_gang_type_id],
    references: [customGangTypes.id],
  }),
}));

export const fighterTypeSkillAccessRelations = relations(fighterTypeSkillAccess, ({ one }) => ({
  skill_type: one(skillTypes, {
    fields: [fighterTypeSkillAccess.skill_type_id],
    references: [skillTypes.id],
  }),
  custom_skill_type: one(customSkillTypes, {
    fields: [fighterTypeSkillAccess.custom_skill_type_id],
    references: [customSkillTypes.id],
  }),
}));

export const fighterDefaultsRelations = relations(fighterDefaults, ({ one }) => ({
  skill: one(skills, {
    fields: [fighterDefaults.skill_id],
    references: [skills.id],
  }),
  equipment: one(equipment, {
    fields: [fighterDefaults.equipment_id],
    references: [equipment.id],
  }),
  custom_equipment: one(customEquipment, {
    fields: [fighterDefaults.custom_equipment_id],
    references: [customEquipment.id],
  }),
}));

export const customFighterTypeEquipmentRelations = relations(customFighterTypeEquipment, ({ one }) => ({
  equipment: one(equipment, {
    fields: [customFighterTypeEquipment.equipment_id],
    references: [equipment.id],
  }),
  custom_equipment: one(customEquipment, {
    fields: [customFighterTypeEquipment.custom_equipment_id],
    references: [customEquipment.id],
  }),
}));

export const vehiclesRelations = relations(vehicles, ({ one, many }) => ({
  gang: one(gangs, {
    fields: [vehicles.gang_id],
    references: [gangs.id],
  }),
  fighter: one(fighters, {
    fields: [vehicles.fighter_id],
    references: [fighters.id],
  }),
  fighter_equipment: many(fighterEquipment),
  fighter_effects: many(fighterEffects),
}));

export const fighterEquipmentRelations = relations(fighterEquipment, ({ one, many }) => ({
  fighter: one(fighters, {
    fields: [fighterEquipment.fighter_id],
    references: [fighters.id],
  }),
  vehicle: one(vehicles, {
    fields: [fighterEquipment.vehicle_id],
    references: [vehicles.id],
  }),
  equipment: one(equipment, {
    fields: [fighterEquipment.equipment_id],
    references: [equipment.id],
  }),
  custom_equipment: one(customEquipment, {
    fields: [fighterEquipment.custom_equipment_id],
    references: [customEquipment.id],
  }),
  // The fighters the item comes with (a beast, or the Trazior Pattern Sentry Gun's card)
  granted_fighters: many(fighterExoticBeasts),
  fighter_effects: many(fighterEffects),
}));

export const equipmentRelations = relations(equipment, ({ many }) => ({
  weapon_profiles: many(weaponProfiles),
  exotic_beasts: many(exoticBeasts),
}));

export const exoticBeastsRelations = relations(exoticBeasts, ({ one }) => ({
  equipment: one(equipment, {
    fields: [exoticBeasts.equipment_id],
    references: [equipment.id],
  }),
  custom_equipment: one(customEquipment, {
    fields: [exoticBeasts.custom_equipment_id],
    references: [customEquipment.id],
  }),
  // The type of the fighter the item comes with: a catalog or a custom one
  fighter_type: one(fighterTypes, {
    fields: [exoticBeasts.fighter_type_id],
    references: [fighterTypes.id],
  }),
  custom_fighter_type: one(customFighterTypes, {
    fields: [exoticBeasts.custom_fighter_type_id],
    references: [customFighterTypes.id],
  }),
}));

export const weaponProfilesRelations = relations(weaponProfiles, ({ one }) => ({
  equipment: one(equipment, {
    fields: [weaponProfiles.equipment_id],
    references: [equipment.id],
  }),
}));

export const customEquipmentRelations = relations(customEquipment, ({ one, many }) => ({
  custom_weapon_profiles: many(customWeaponProfiles),
  exotic_beasts: many(exoticBeasts),
  editions: one(editions, {
    fields: [customEquipment.edition_id],
    references: [editions.id],
  }),
}));

export const customWeaponProfilesRelations = relations(customWeaponProfiles, ({ one }) => ({
  custom_equipment: one(customEquipment, {
    fields: [customWeaponProfiles.custom_equipment_id],
    references: [customEquipment.id],
  }),
}));

export const skillsRelations = relations(skills, ({ one }) => ({
  skill_type: one(skillTypes, {
    fields: [skills.skill_type_id],
    references: [skillTypes.id],
  }),
}));

export const skillTypesRelations = relations(skillTypes, ({ one }) => ({
  editions: one(editions, {
    fields: [skillTypes.edition_id],
    references: [editions.id],
  }),
}));

export const customSkillsRelations = relations(customSkills, ({ one }) => ({
  skill_type: one(skillTypes, {
    fields: [customSkills.skill_type_id],
    references: [skillTypes.id],
  }),
  custom_skill_type: one(customSkillTypes, {
    fields: [customSkills.custom_skill_type_id],
    references: [customSkillTypes.id],
  }),
}));

export const customSkillTypesRelations = relations(customSkillTypes, ({ one }) => ({
  editions: one(editions, {
    fields: [customSkillTypes.edition_id],
    references: [editions.id],
  }),
}));

export const fighterSkillsRelations = relations(fighterSkills, ({ one }) => ({
  fighter: one(fighters, {
    fields: [fighterSkills.fighter_id],
    references: [fighters.id],
  }),
  skill: one(skills, {
    fields: [fighterSkills.skill_id],
    references: [skills.id],
  }),
  custom_skill: one(customSkills, {
    fields: [fighterSkills.custom_skill_id],
    references: [customSkills.id],
  }),
  fighter_effect: one(fighterEffects, {
    fields: [fighterSkills.fighter_effect_id],
    references: [fighterEffects.id],
  }),
}));

export const fighterEffectsRelations = relations(fighterEffects, ({ one, many }) => ({
  fighter: one(fighters, {
    fields: [fighterEffects.fighter_id],
    references: [fighters.id],
  }),
  vehicle: one(vehicles, {
    fields: [fighterEffects.vehicle_id],
    references: [vehicles.id],
  }),
  fighter_effect_type: one(fighterEffectTypes, {
    fields: [fighterEffects.fighter_effect_type_id],
    references: [fighterEffectTypes.id],
  }),
  // The item the effect comes with, not target_equipment_id
  fighter_equipment: one(fighterEquipment, {
    fields: [fighterEffects.fighter_equipment_id],
    references: [fighterEquipment.id],
  }),
  fighter_effect_modifiers: many(fighterEffectModifiers),
}));

export const fighterEffectTypesRelations = relations(fighterEffectTypes, ({ one, many }) => ({
  fighter_effect_category: one(fighterEffectCategories, {
    fields: [fighterEffectTypes.fighter_effect_category_id],
    references: [fighterEffectCategories.id],
  }),
  fighter_effect_type_modifiers: many(fighterEffectTypeModifiers),
}));

export const fighterEffectTypeModifiersRelations = relations(fighterEffectTypeModifiers, ({ one }) => ({
  fighter_effect_type: one(fighterEffectTypes, {
    fields: [fighterEffectTypeModifiers.fighter_effect_type_id],
    references: [fighterEffectTypes.id],
  }),
}));

export const gangRulesRelations = relations(gangRules, ({ one }) => ({
  fighter_effect_type: one(fighterEffectTypes, {
    fields: [gangRules.fighter_effect_type_id],
    references: [fighterEffectTypes.id],
  }),
}));

export const fighterEffectModifiersRelations = relations(fighterEffectModifiers, ({ one }) => ({
  fighter_effect: one(fighterEffects, {
    fields: [fighterEffectModifiers.fighter_effect_id],
    references: [fighterEffects.id],
  }),
}));

export const fighterExoticBeastsRelations = relations(fighterExoticBeasts, ({ one }) => ({
  // The owner
  fighters: one(fighters, {
    fields: [fighterExoticBeasts.fighter_owner_id],
    references: [fighters.id],
    relationName: 'beast_owner',
  }),
  pet: one(fighters, {
    fields: [fighterExoticBeasts.fighter_pet_id],
    references: [fighters.id],
  }),
  fighter_equipment: one(fighterEquipment, {
    fields: [fighterExoticBeasts.fighter_equipment_id],
    references: [fighterEquipment.id],
  }),
}));

export const fighterLoadoutsRelations = relations(fighterLoadouts, ({ one, many }) => ({
  fighter: one(fighters, {
    fields: [fighterLoadouts.fighter_id],
    references: [fighters.id],
  }),
  fighter_loadout_equipment: many(fighterLoadoutEquipment),
}));

export const fighterLoadoutEquipmentRelations = relations(fighterLoadoutEquipment, ({ one }) => ({
  loadout: one(fighterLoadouts, {
    fields: [fighterLoadoutEquipment.loadout_id],
    references: [fighterLoadouts.id],
  }),
}));

export const gangTacticsCardsRelations = relations(gangTacticsCards, ({ one }) => ({
  tactics_cards: one(tacticsCards, {
    fields: [gangTacticsCards.tactics_cards_id],
    references: [tacticsCards.id],
  }),
}));

export const liveBattlesRelations = relations(liveBattles, ({ one, many }) => ({
  campaign: one(campaigns, {
    fields: [liveBattles.campaign_id],
    references: [campaigns.id],
  }),
  linked_battle: one(campaignBattles, {
    fields: [liveBattles.campaign_battle_id],
    references: [campaignBattles.id],
  }),
  participants: many(liveBattleParticipants),
  editions: one(editions, {
    fields: [liveBattles.edition_id],
    references: [editions.id],
  }),
  deployment: one(scenarioTableEntries, {
    fields: [liveBattles.deployment_id],
    references: [scenarioTableEntries.id],
  }),
  objective: one(scenarioTableEntries, {
    fields: [liveBattles.objective_id],
    references: [scenarioTableEntries.id],
  }),
  crew_selection: one(scenarioTableEntries, {
    fields: [liveBattles.crew_selection_id],
    references: [scenarioTableEntries.id],
  }),
}));

export const liveBattleParticipantsRelations = relations(liveBattleParticipants, ({ one, many }) => ({
  live_battle: one(liveBattles, {
    fields: [liveBattleParticipants.live_battle_id],
    references: [liveBattles.id],
  }),
  gang: one(gangs, {
    fields: [liveBattleParticipants.gang_id],
    references: [gangs.id],
  }),
  profile: one(profiles, {
    fields: [liveBattleParticipants.user_id],
    references: [profiles.id],
  }),
  fighters: many(liveBattleFighters),
}));

export const liveBattleFightersRelations = relations(liveBattleFighters, ({ one }) => ({
  participant: one(liveBattleParticipants, {
    fields: [liveBattleFighters.participant_id],
    references: [liveBattleParticipants.id],
  }),
  fighter: one(fighters, {
    fields: [liveBattleFighters.fighter_id],
    references: [fighters.id],
  }),
}));

export const campaignMembersRelations = relations(campaignMembers, ({ one }) => ({
  profile: one(profiles, {
    fields: [campaignMembers.user_id],
    references: [profiles.id],
  }),
  campaign: one(campaigns, {
    fields: [campaignMembers.campaign_id],
    references: [campaigns.id],
  }),
}));

export const friendsRelations = relations(friends, ({ one }) => ({
  requester: one(profiles, {
    fields: [friends.requester_id],
    references: [profiles.id],
  }),
  addressee: one(profiles, {
    fields: [friends.addressee_id],
    references: [profiles.id],
  }),
}));

export const notificationsRelations = relations(notifications, ({ one }) => ({
  sender: one(profiles, {
    fields: [notifications.sender_id],
    references: [profiles.id],
  }),
}));

export const campaignAllegiancesRelations = relations(campaignAllegiances, ({ one }) => ({
  campaign: one(campaigns, {
    fields: [campaignAllegiances.campaign_id],
    references: [campaigns.id],
  }),
}));

export const campaignTypeAllegiancesRelations = relations(campaignTypeAllegiances, ({ one }) => ({
  campaign_type: one(campaignTypes, {
    fields: [campaignTypeAllegiances.campaign_type_id],
    references: [campaignTypes.id],
  }),
}));

export const campaignBattlesRelations = relations(campaignBattles, ({ one }) => ({
  scenario_details: one(scenarios, {
    fields: [campaignBattles.scenario_id],
    references: [scenarios.id],
  }),
  campaign_territory: one(campaignTerritories, {
    fields: [campaignBattles.campaign_territory_id],
    references: [campaignTerritories.id],
  }),
}));

export const campaignTradesRelations = relations(campaignTrades, ({ one, many }) => ({
  campaign: one(campaigns, {
    fields: [campaignTrades.campaign_id],
    references: [campaigns.id],
  }),
  proposer_gang: one(gangs, {
    fields: [campaignTrades.proposer_gang_id],
    references: [gangs.id],
    relationName: 'trade_proposer',
  }),
  counterparty_gang: one(gangs, {
    fields: [campaignTrades.counterparty_gang_id],
    references: [gangs.id],
    relationName: 'trade_counterparty',
  }),
  parent_trade: one(campaignTrades, {
    fields: [campaignTrades.parent_trade_id],
    references: [campaignTrades.id],
    relationName: 'trade_bids',
  }),
  bids: many(campaignTrades, { relationName: 'trade_bids' }),
  items: many(campaignTradeItems),
}));

export const campaignTradeItemsRelations = relations(campaignTradeItems, ({ one }) => ({
  trade: one(campaignTrades, {
    fields: [campaignTradeItems.trade_id],
    references: [campaignTrades.id],
  }),
  giving_gang: one(gangs, {
    fields: [campaignTradeItems.giving_gang_id],
    references: [gangs.id],
    relationName: 'trade_item_giving_gang',
  }),
  fighter: one(fighters, {
    fields: [campaignTradeItems.fighter_id],
    references: [fighters.id],
  }),
  fighter_equipment: one(fighterEquipment, {
    fields: [campaignTradeItems.fighter_equipment_id],
    references: [fighterEquipment.id],
  }),
  campaign_type_resource: one(campaignTypeResources, {
    fields: [campaignTradeItems.campaign_type_resource_id],
    references: [campaignTypeResources.id],
  }),
  campaign_resource: one(campaignResources, {
    fields: [campaignTradeItems.campaign_resource_id],
    references: [campaignResources.id],
  }),
}));

export const campaignMapsRelations = relations(campaignMaps, ({ many }) => ({
  campaign_map_objects: many(campaignMapObjects),
}));

export const campaignMapObjectsRelations = relations(campaignMapObjects, ({ one }) => ({
  campaign_map: one(campaignMaps, {
    fields: [campaignMapObjects.campaign_map_id],
    references: [campaignMaps.id],
  }),
}));

export const scenarioTablesRelations = relations(scenarioTables, ({ one, many }) => ({
  editions: one(editions, {
    fields: [scenarioTables.edition_id],
    references: [editions.id],
  }),
  entries: many(scenarioTableEntries),
}));

export const scenarioTableEntriesRelations = relations(scenarioTableEntries, ({ one }) => ({
  scenario_table: one(scenarioTables, {
    fields: [scenarioTableEntries.scenario_table_id],
    references: [scenarioTables.id],
  }),
}));

export const scenariosRelations = relations(scenarios, ({ one }) => ({
  editions: one(editions, {
    fields: [scenarios.edition_id],
    references: [editions.id],
  }),
}));

export const tradingPostTypesRelations = relations(tradingPostTypes, ({ one }) => ({
  editions: one(editions, {
    fields: [tradingPostTypes.edition_id],
    references: [editions.id],
  }),
}));

export const territoriesRelations = relations(territories, ({ one }) => ({
  editions: one(editions, {
    fields: [territories.edition_id],
    references: [editions.id],
  }),
  controlled_gang_type: one(gangTypes, {
    fields: [territories.controlled_gang_type_id],
    references: [gangTypes.id],
  }),
}));

export const customSharedRelations = relations(customShared, ({ one }) => ({
  custom_trading_post: one(customTradingPosts, {
    fields: [customShared.custom_trading_post_id],
    references: [customTradingPosts.id],
  }),
}));

export const customTradingPostsRelations = relations(customTradingPosts, ({ one }) => ({
  editions: one(editions, {
    fields: [customTradingPosts.edition_id],
    references: [editions.id],
  }),
}));

export const customCollectionsRelations = relations(customCollections, ({ one }) => ({
  editions: one(editions, {
    fields: [customCollections.edition_id],
    references: [editions.id],
  }),
}));
