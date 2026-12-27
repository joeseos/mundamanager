import type { EquipmentGrants } from '@/types/equipment';

export interface EquipmentOption {
  id: string;
  cost: number;
  /** Optional groups: copies a pick of this option gives (used by strict groups) */
  quantity?: number;
  equipment_name?: string;
  equipment_type?: string;
  equipment_category?: string;
  displayCategory?: string;
  is_editable?: boolean;
}

export interface DefaultEquipment {
  id: string;
  quantity: number;
  equipment_name?: string;
  equipment_type?: string;
  equipment_category?: string;
  cost?: number;
  is_editable?: boolean;
  /** Items this equipment comes with, with option names (get_fighter_types_with_cost) */
  grants_equipment?: EquipmentGrants | null;
}

/**
 * One item in a stored equipment selection group. The admin form saves id/cost/quantity
 * and the replacement fields; get_fighter_types_with_cost adds the equipment details.
 */
export interface EquipmentSelectionItem {
  id: string;
  cost?: number;
  /** A default's starting copies, or the copies a pick of a strict group's replacement gives */
  quantity?: number;
  is_default?: boolean;
  is_editable?: boolean;
  replacement_mode?: 'flexible' | 'strict';
  replacements?: EquipmentSelectionItem[];
  equipment_name?: string;
  equipment_type?: string;
  equipment_category?: string;
}

interface EquipmentSelectionGroups {
  weapons: EquipmentSelectionItem[][];
  wargear: EquipmentSelectionItem[][];
}

/**
 * equipment_selection as stored in fighter_equipment_selections and returned by
 * get_fighter_types_with_cost: groups of items by select_type and category.
 */
export interface EquipmentSelectionDataModel {
  optional: EquipmentSelectionGroups;
  optional_single: EquipmentSelectionGroups;
  single: EquipmentSelectionGroups;
  multiple: EquipmentSelectionGroups;
}

/**
 * Equipment selection category after normalization for gang UI.
 * Represents a single group of equipment choices (e.g. "Weapons (optional)").
 */
export interface EquipmentSelectionCategory {
  name?: string;
  select_type?: 'optional' | 'optional_single' | 'single' | 'multiple';
  default?: DefaultEquipment[];
  options?: EquipmentOption[];
  replacement_mode?: 'flexible' | 'strict';
}

/**
 * Normalized equipment selection keyed by category ID.
 * This is the UI-facing shape produced by normalizeEquipmentSelection().
 */
export interface NormalizedEquipmentSelection {
  [key: string]: EquipmentSelectionCategory;
}

/**
 * A fighter type as the admin list (GET /api/admin/fighter-types) returns it: the columns the
 * admin screens read, nullable where the column is.
 */
export interface FighterTypeRow {
  id: string;
  fighter_type: string;
  fighter_subtypes: string[];
  gang_type_id: string;
  gang_type: string;
  /** The specialisation's name, flattened from fighter_specialisations by the route. */
  fighter_specialisation: string | null;
  fighter_specialisation_id: string | null;
  fighter_variant: string | null;
  edition_id: string;
  cost: number;
  movement: number | null;
  weapon_skill: number | null;
  ballistic_skill: number | null;
  strength: number | null;
  toughness: number | null;
  wounds: number | null;
  initiative: number | null;
  leadership: number | null;
  cool: number | null;
  willpower: number | null;
  intelligence: number | null;
  attacks: number | null;
  special_rules: string[] | null;
  free_skill: boolean | null;
  is_spyrer: boolean | null;
  is_vehicle: boolean;
}

/** A fighter type in the Add Fighter picker, as /api/fighter-types returns it. */
export interface FighterTypeOption extends Pick<FighterTypeRow,
  | 'id' | 'fighter_type' | 'fighter_subtypes' | 'gang_type' | 'gang_type_id' | 'cost'
  | 'movement' | 'weapon_skill' | 'ballistic_skill' | 'strength' | 'toughness' | 'wounds'
  | 'initiative' | 'leadership' | 'cool' | 'willpower' | 'intelligence' | 'attacks'
  | 'fighter_variant' | 'is_vehicle'
> {
  fighter_type_id: string;
  /** From specialisation, so undefined (not null) when the type has none. */
  fighter_specialisation_id?: string;
  custom_gang_type_id?: string | null;
  special_rules: string[];
  total_cost: number;
  save?: number | null;
  edition_slug?: string | null;
  min_count?: number | null;
  max_count?: number | null;
  alignment?: string;
  default_equipment: any[];
  is_gang_addition: boolean;
  alliance_id: string;
  alliance_crew_name: string;
  equipment_selection?: EquipmentSelectionDataModel;
  specialisation?: {
    id: string;
    specialisation_name: string;
  };
  /** Variant family and this row's name within it, both set by /api/fighter-types. */
  typeSubtypeKey?: string;
  variantLabel?: string;
  available_legacies?: Array<{id: string, name: string}>;
  free_skill?: boolean;
  delegation_cost?: number | null;
  is_dramatis_personae?: boolean;
  is_custom_fighter?: boolean;
  /** null means N/A: this type cannot gain XP. */
  starting_xp?: number | null;
  /** True when this pet's equipment is defaulted on a dramatis personae. */
  is_associated_pet?: boolean;
  /** True when this pet's equipment is defaulted on any other fighter type. */
  is_granted_with_fighter?: boolean;
  /** The dramatis fighter type that grants this pet, when is_associated_pet. */
  associated_pet_owner_id?: string | null;
}

/**
 * A grant or deny rule keyed on a fighter type, as the admin editors hold it. The target is
 * fighter_type_id, or — where the table allows it — every fighter carrying fighter_subtype;
 * the gang_* fields narrow which gangs the rule applies in, and excluded flips a grant into a
 * deny. fighter_type_equipment (an entry on a fighter type's Equipment List) and
 * fighter_type_availability (a fighter type offered to or withheld from a gang) both store
 * this shape.
 *
 * Which combinations are legal is the table's business, not the type's: only
 * fighter_type_availability constrains them, requiring exactly one of fighter_type_id /
 * fighter_subtype with a subtype rule always a deny (target_chk), and at least one gang axis
 * set (scope_chk).
 */
export interface FighterTypeGrant {
  fighter_type_id: string | null;
  fighter_subtype: string | null;
  gang_type_id: string | null;
  gang_origin_id: string | null;
  gang_subtype_id: string | null;
  /** fighter_type_equipment only: every fighter with this specialisation, like fighter_subtype. */
  fighter_specialisation_id?: string | null;
  excluded: boolean;
}

/**
 * A count_limits rule as the admin editors hold it: the min/max count for gangs matching its
 * scope. Every scope column null applies to every gang; for_fighter_type_id is equipment only.
 */
export interface CountLimit {
  id?: string | null;
  gang_type_id: string | null;
  gang_origin_id: string | null;
  gang_subtype_id: string | null;
  for_fighter_type_id?: string | null;
  min_count: number | null;
  max_count: number | null;
}

/**
 * A fighter_defaults equipment row as the admin fighter type editor holds it. A row added in
 * the editor gets its id there, so an accessory can point at a weapon added in the same edit.
 * target_fighter_default_id is the default weapon a weapon accessory is fitted to.
 */
export interface DefaultEquipmentRow {
  id: string;
  equipment_id: string;
  target_fighter_default_id: string | null;
}
