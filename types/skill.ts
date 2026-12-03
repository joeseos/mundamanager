/** Skill picker data, as /api/fighters/[id]/available-skills returns it. */

export interface SkillAccess {
  skill_type_id: string;
  access_level: 'primary' | 'secondary' | 'allowed' | 'denied' | null; // default from fighter type
  override_access_level: 'primary' | 'secondary' | 'allowed' | 'denied' | null; // override from archetype
  skill_type_name: string;
}

export interface SkillTypeOption {
  id: string;
  name: string;
  is_custom?: boolean;
}

export interface SkillInSet {
  skill_id: string;
  skill_name: string;
  skill_type_id: string;
  available: boolean;
  usable?: boolean;
  usable_by?: string[] | null;
}

export interface AcquisitionType {
  name: string;
  type_id: string;
  xp_cost: number;
  credit_cost: number;
}

/** A skill the fighter could take (`available` false once it has it). */
export interface FighterSkill extends SkillInSet {
  is_custom: boolean;
  cost: number;
  available_acquisition_types: AcquisitionType[];
}

/** What a skill costs to take as an Advancement. */
export const SKILL_ACQUISITION_TYPES = [
  { type_id: 'primary_selected', name: 'Selected Primary', xp_cost: 9, credit_cost: 20 },
  { type_id: 'primary_random', name: 'Random Primary', xp_cost: 6, credit_cost: 20 },
  { type_id: 'secondary_selected', name: 'Selected Secondary', xp_cost: 12, credit_cost: 35 },
  { type_id: 'secondary_random', name: 'Random Secondary', xp_cost: 9, credit_cost: 35 },
  { type_id: 'any_random', name: 'Random Any', xp_cost: 15, credit_cost: 50 },
] as const satisfies readonly AcquisitionType[];

/** A Legendary Name has its own two. */
export const LEGENDARY_NAME_ACQUISITION_TYPES = [
  { type_id: 'selected', name: 'Selected', xp_cost: 6, credit_cost: 5 },
  { type_id: 'random', name: 'Random', xp_cost: 3, credit_cost: 5 },
] as const satisfies readonly AcquisitionType[];
