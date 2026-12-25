import { Equipment as BaseEquipment, WeaponProfile, Weapon } from '@/types/equipment';
import type { 
  FighterEffectCategory, 
  FighterEffect, 
  FighterEffects,
  FighterEffectModifier,
  EffectCategoryName,
  TypeSpecificData
} from '@/types/fighter-effect';

// Re-export fighter effect types from centralized location
export type { 
  FighterEffectCategory, 
  FighterEffect, 
  FighterEffects,
  FighterEffectModifier,
  TypeSpecificData
};
export type EffectCategory = EffectCategoryName;

// Re-export types for backward compatibility
export type { WeaponProfile, Weapon };

export interface FighterType {
  id: string;
  fighter_type: string;
  fighter_subtypes: string[];
  gang_type_id: string;
  gang_type: string;
  fighter_specialisation: string;
  fighter_specialisation_id?: string;
  fighter_specialisations?: {
    specialisation_name: string;
  } | null;
  fighter_variant?: string | null;
  alliance_crew_name?: string;
  edition_id?: string | null;
  cost: number;
  movement: number;
  weapon_skill: number;
  ballistic_skill: number;
  strength: number;
  toughness: number;
  wounds: number;
  initiative: number;
  leadership: number;
  cool: number;
  willpower: number;
  intelligence: number;
  attacks: number;
  special_rules?: string[];
  free_skill: boolean;
  default_equipment?: string[];
  is_spyrer?: boolean;
  is_vehicle?: boolean;
}

export interface WargearItem {
  fighter_weapon_id: string;
  wargear_id: string;
  wargear_name: string;
  cost: number;
  is_master_crafted?: boolean;
  sort_order?: number | null;
}

export interface WeaponProps {
  fighter_weapon_id: string;
  weapon_id: string;
  weapon_name: string;
  cost: number;
  weapon_profiles: any[];
  is_master_crafted?: boolean;
  effect_names?: string[]; // Names of effects that target this weapon
  equipment_category?: string; // Equipment category for the weapon
  sort_order?: number | null;
}

export interface Skill {
  id: string;
  name: string;
  xp_cost: number;
  credits_increase: number;
  acquired_at: string;
  is_advance: boolean;
  fighter_injury_id: string | null;
}

export interface VehicleEquipment extends BaseEquipment {
  vehicle_id: string;
  vehicle_equipment_id: string;
  vehicle_weapon_id?: string;
}

export interface Vehicle {
  id: string;
  created_at: string;
  vehicle_name: string;
  vehicle_type_id: string;
  vehicle_type: string;
  cost?: number;
  movement: number;
  front: number;
  side: number;
  rear: number;
  hull_points: number;
  handling: number;
  save: number;
  body_slots?: number;
  body_slots_occupied?: number;
  drive_slots?: number;
  drive_slots_occupied?: number;
  engine_slots?: number;
  engine_slots_occupied?: number;
  special_rules: string[];
  equipment: Array<BaseEquipment & Partial<VehicleEquipment>>;
  effects?: {
    [key: string]: FighterEffect[];
  };
}

// Define a standard skills type that all components should use
export type FighterSkills = Record<string, {
  id: string;
  credits_increase: number;
  xp_cost: number;
  is_advance: boolean;
  /** One of the fighter type's Default Skills */
  is_default?: boolean;
  acquired_at: string;
  fighter_injury_id?: string | null;
  injury_name?: string;
  custom_skill_id?: string | null;
  granted_by_equipment_id?: string;
  /** Hatred (X) target of the injury that granted this skill, if any. See utils/injuryTarget.ts. */
  hatred_target_kind?: 'gang' | 'gang_type' | 'fighter';
  hatred_target_id?: string;
  hatred_target_name?: string;
  hatred_target_colour?: string | null;
}>;

export interface FighterProps {
  id: string;
  fighter_name: string;
  fighter_type: string;
  fighter_type_id?: string;
  custom_fighter_type_id?: string | null;
  /** The fighter type's gang. N23 composition counts only this gang's own models. */
  fighter_gang_type_id?: string | null;
  fighter_custom_gang_type_id?: string | null;
  /** Gang-scoped count_limits for this fighter's type. Null when the type has no rule. */
  min_count?: number | null;
  max_count?: number | null;
  is_custom_fighter?: boolean;
  alliance_crew_name?: string;
  label?: string;
  credits: number;
  movement: number;
  weapon_skill: number;
  ballistic_skill: number;
  strength: number;
  toughness: number;
  wounds: number;
  initiative: number;
  attacks: number;
  leadership: number;
  cool: number;
  willpower: number;
  intelligence: number;
  save?: number | null;
  edition_slug?: string | null;
  xp: number;
  /** null means N/A: this fighter's type cannot gain XP. */
  starting_xp?: number | null;
  kills: number;
  kill_count?: number;
  gang_id?: string;
  campaigns?: Array<{ campaign_id?: string; id?: string }>;
  advancements: {
    characteristics: Record<string, any>;
    skills: Record<string, Skill>;
  };
  weapons: WeaponProps[];
  wargear: WargearItem[];
  special_rules?: string[];
  killed?: boolean;
  retired?: boolean;
  enslaved?: boolean;
  starved?: boolean;
  recovery?: boolean;
  captured?: boolean;
  captured_by_gang_id?: string | null;
  captured_by_gang_name?: string;
  free_skill?: boolean;
  fighter_subtypes: string[];
  promoted_from_prospect?: boolean;
  note?: string;
  effects: {
    injuries: FighterEffect[];
    advancements: FighterEffect[];
    bionics: FighterEffect[];
    cyberteknika: FighterEffect[];
    'gene-smithing': FighterEffect[];
    'rig-glitches': FighterEffect[];
    augmentations: FighterEffect[];
    equipment: FighterEffect[];
    user: FighterEffect[];
    skills: FighterEffect[];
    'power-boosts': FighterEffect[];
    /**
     * Only an N26 vehicle carries this: it is a fighter, so its Lasting Damage
     * sits in its own effects rather than on an attached `vehicles` row.
     */
    'lasting damages'?: FighterEffect[];
  };
  vehicles?: Vehicle[];
  is_spyrer?: boolean;
  is_vehicle?: boolean;
  
  // Base stats (original values)
  base_stats: {
    movement: number;
    weapon_skill: number;
    ballistic_skill: number;
    strength: number;
    toughness: number;
    wounds: number;
    initiative: number;
    attacks: number;
    leadership: number;
    cool: number;
    willpower: number;
    intelligence: number;
  };
  
  // Current stats (after modifications)
  current_stats: {
    movement: number;
    weapon_skill: number;
    ballistic_skill: number;
    strength: number;
    toughness: number;
    wounds: number;
    initiative: number;
    attacks: number;
    leadership: number;
    cool: number;
    willpower: number;
    intelligence: number;
  };

  skills?: FighterSkills; // Use the standardized type

  fighter_specialisation?: {
    fighter_specialisation: string;
    fighter_specialisation_id: string;
  } | null;
  fighter_variant?: string | null;

  owner_id?: string; // Fighter who owns this fighter (for exotic beasts / pets)
  owner_name?: string; // Name of the fighter who owns this fighter (for exotic beasts)
  /** Derived: the owner's primary status label, e.g. Recovery. */
  owner_status?: string | null;
  beast_equipment_stashed?: boolean; // Whether the equipment granting this beast is in stash
  stash_value?: number; // Set for a fighter kept in the stash by its item: its gear and effects, counted in stash value
  image_url?: string; // URL to the fighter's image
  active_loadout_id?: string; // ID of the currently active loadout
  loadout_cost?: number; // Cost with active loadout equipment only (for fighter card display)
  selected_archetype_id?: string | null; // ID of the selected skill archetype (for Underhive Outcasts)
}

// Update the FIGHTER_SUBTYPES to include all subtypes from fighterSubtypeRankN23 / fighterSubtypeRankN26
export const FIGHTER_SUBTYPES = [
  'Leader',
  'Champion',
  'Prospect',
  'Specialist',
  'Ganger',
  'Juve',
  'Crew',
  'Exotic Beast',
  'Exotic Beast Specialist',
  'Brute',
  'Beast',
  'Pet'
] as const;

export type FighterSubtype = typeof FIGHTER_SUBTYPES[number];

// Archetype interface for Underhive Outcasts skill access
export interface Archetype {
  id: string;
  name: string;
  description: string | null;
  fighter_subtype_id: string | null;
  skill_access: Array<{
    skill_type_id: string;
    access_level: 'primary' | 'secondary';
  }>;
}

// Custom Fighter Type interface
export interface CustomFighterType {
  id: string;
  user_id: string | null;
  fighter_type: string | null;
  gang_type: string | null;
  cost: number | null;
  movement?: number | null;
  weapon_skill?: number | null;
  ballistic_skill?: number | null;
  strength?: number | null;
  toughness?: number | null;
  wounds?: number | null;
  initiative?: number | null;
  attacks?: number | null;
  leadership?: number | null;
  cool?: number | null;
  willpower?: number | null;
  intelligence?: number | null;
  gang_type_id?: string | null;
  custom_gang_type_id?: string | null;
  /** N26 Sv. Null on editions without the characteristic. */
  save?: number | null;
  /** N26 starting XP. Null means N/A — the fighter can never gain XP. */
  starting_xp?: number | null;
  /** N26 makes vehicles fighter types rather than a catalog of their own. */
  is_vehicle?: boolean;
  special_rules?: string[] | null;
  free_skill?: boolean | null;
  delegation_cost?: number | null;
  fighter_subtypes: string[];
  description?: string | null;
  skill_access?: {
    skill_type_id: string;
    access_level: 'primary' | 'secondary' | 'allowed';
    skill_type_name?: string;
    is_custom?: boolean;
  }[];
  default_skills?: {
    skill_id: string;
    skill_name: string;
    skill_type_id: string;
  }[];
  default_equipment?: {
    equipment_id: string;
    equipment_name: string;
  }[];
  equipment_list?: {
    equipment_id: string;
    equipment_name: string;
  }[];
  created_at: string;
  updated_at?: string | null;
  edition_slug?: string | null;
}

export interface FighterDetailsPatch {
  fighter_subtypes?: string[];
  fighter_type?: string;
  fighter_type_id?: string;
  fighter_specialisation?: string | null;
  fighter_specialisation_id?: string | null;
  special_rules?: string[];
  promoted_from_prospect?: boolean;
  xp?: number;
  starting_xp?: number | null;
}
