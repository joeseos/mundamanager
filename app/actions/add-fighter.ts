'use server'

import { and, eq, sql } from 'drizzle-orm';
import { invalidateFighter } from '@/utils/cache-tags';
import { createClient } from "@/utils/supabase/server";
import { getAuthenticatedUser } from "@/utils/auth";
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { clientErrorMessage, getAppDb, withUserWrite, type AppDb } from '@/utils/db/client';
import {
  campaignMembers,
  customShared,
  fighterEffectModifiers,
  fighterDefaults,
  fighterEffects,
  fighterEquipment,
  fighters,
  fighterSkills,
  fighterTypeGangCost,
  gangs,
} from '@/utils/db/schema';
import { WEAPON_PROFILE_COLUMNS } from '@/app/lib/shared/gang-data';
import { syncFighter } from '@/utils/syncVenatorSkillOverrides';

import { createExoticBeastsForEquipment, type CreatedFamiliar } from '@/utils/exotic-beasts';
import { syncSubtypeGrants } from '@/utils/fighter-subtype-grants';
import { grantSkillsForEffects } from './equipment';
import { updateGangFinancials } from '@/utils/gang-rating-and-wealth';
import { logFighterAction } from '@/app/actions/logs/fighter-logs';
import { mapArchetypeSkillAccessToOverrides } from '@/utils/archetypeEligibility';
import { assertArchetypeAssignable } from '@/utils/assertArchetypeAssignable';
import { gangEditionSlug } from '@/types/edition';
import { isVenatorGang } from '@/utils/venatorSkillAccess';
import { shouldClearSpecialisationForSubtypes } from '@/utils/keepTypePromotionN26';
import { isBeastWargear, type EquipmentGrantOption, type EquipmentGrants } from '@/types/equipment';
import { chosenGrantOptions, insertGrantedEquipment } from '@/utils/equipment-grants';

interface SelectedEquipment {
  equipment_id: string;
  cost: number;
  quantity?: number;
  effect_ids?: string[];
  is_editable?: boolean;
}

interface AddFighterParams {
  fighter_name: string;
  fighter_type_id: string;
  gang_id: string;
  cost?: number;
  selected_equipment?: SelectedEquipment[];
  default_equipment?: SelectedEquipment[];
  use_base_cost_for_rating?: boolean;
  use_delegation_cost?: boolean;
  fighter_gang_legacy_id?: string;
  selected_archetype_id?: string;
  /** Options chosen per equipment id that grants a choice, e.g. an Outrider Quad's weapon */
  selected_grant_equipment_ids?: Record<string, string[]>;
}

const STAT_NAMES = [
  'movement', 'weapon_skill', 'ballistic_skill', 'strength', 'toughness', 'wounds',
  'initiative', 'attacks', 'leadership', 'cool', 'willpower', 'intelligence',
] as const;
type StatName = typeof STAT_NAMES[number];
type BaseStats = Record<StatName, number> & { save: number | null };

interface AddFighterResult {
  success: boolean;
  data?: {
    fighter_id: string;
    fighter_name: string;
    fighter_type: string;
    fighter_subtypes: string[];
    fighter_specialisation_id?: string | null;
    fighter_variant?: string | null;
    free_skill: boolean;
    starting_xp: number | null;
    cost: number;
    rating_cost: number;
    total_cost: number;
    base_stats: BaseStats;
    current_stats: BaseStats;
    stats: BaseStats & { xp: number; kills: number };
    equipment: Array<{
      fighter_equipment_id: string;
      equipment_id?: string;
      custom_equipment_id?: string;
      equipment_name: string;
      equipment_type: string;
      equipment_category: string;
      cost: number;
      weapon_profiles?: any[];
      is_editable: boolean;
    }>;
    skills: Array<{
      skill_id: string;
      skill_name: string;
    }>;
    special_rules?: string[];
    created_familiars?: CreatedFamiliar[];
    applied_effects?: Array<{
      id: string;
      effect_name: string;
      type_specific_data?: any;
      created_at: string;
      category_name?: string;
      fighter_effect_modifiers: Array<{
        fighter_effect_id: string;
        stat_name: string;
        numeric_value: number;
        operation: string;
      }>;
    }>;
  };
  error?: string;
  /** Set when the fighter was created but archetype skill-access overrides failed */
  warning?: string;
}

/** The stats with the effects' modifiers applied, for immediate display. */
function calculateStatsWithEffects(
  baseStats: BaseStats,
  appliedEffects: Array<{ fighter_effect_modifiers: Array<{ stat_name: string; numeric_value: number; operation: string }> }>
): BaseStats {
  const stats = { ...baseStats };
  for (const modifier of appliedEffects.flatMap(effect => effect.fighter_effect_modifiers)) {
    const stat = modifier.stat_name.toLowerCase() as StatName;
    if (!STAT_NAMES.includes(stat)) continue;
    stats[stat] = modifier.operation === 'set' ? modifier.numeric_value : stats[stat] + modifier.numeric_value;
  }
  return stats;
}

/** Equipment ids a fixed grant gives. Choice grants have no step to choose from when recruiting. */
function fixedGrantIds(grants: unknown): string[] {
  const config = grants as EquipmentGrants | null;
  return config?.selection_type === 'fixed' ? config.options.map(option => option.equipment_id) : [];
}

const isCustomId = (equipmentId: string) => equipmentId.startsWith('custom_');

/** A fighter type's default skills and equipment, by fighter_type_id or custom_fighter_type_id. */
function fighterDefaultsFor(db: AppDb, typeColumn: AnyPgColumn, typeId: string) {
  return db.query.fighterDefaults.findMany({
    columns: { equipment_id: true, custom_equipment_id: true },
    where: eq(typeColumn, typeId),
    with: {
      skill: { columns: { id: true, name: true, grants_equipment: true } },
      equipment: { columns: { cost: true, is_editable: true } },
      custom_equipment: { columns: { cost: true, is_editable: true } },
    },
  });
}

export async function addFighterToGang(params: AddFighterParams): Promise<AddFighterResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);
    const fighterTypeId = params.fighter_type_id;

    // Every signed-in user may read these tables, so they are read over the direct
    // connection with no claims. The writes below run as the user, so the RLS
    // policies on fighters and the rows it owns decide who may add to the gang.
    const db = getAppDb();
    const withEdition = { editions: { columns: { slug: true } } } as const;
    const [customFighterType, fighterType, [gangCost], gang, typeDefaults] = await Promise.all([
      // A custom type the user owns, or one shared to a campaign they are in
      db.query.customFighterTypes.findFirst({
        where: (row, { and, eq, exists, or }) => and(
          eq(row.id, fighterTypeId),
          or(
            eq(row.user_id, user.id),
            exists(
              db.select({ id: customShared.id })
                .from(customShared)
                .innerJoin(campaignMembers, eq(campaignMembers.campaign_id, customShared.campaign_id))
                .where(and(eq(customShared.custom_fighter_type_id, fighterTypeId), eq(campaignMembers.user_id, user.id)))
            )
          )
        ),
        with: withEdition,
      }),
      db.query.fighterTypes.findFirst({
        where: (row, { eq }) => eq(row.id, fighterTypeId),
        with: withEdition,
      }),
      // The gang type's own price for this fighter type, if it has one
      db.select({ adjusted_cost: fighterTypeGangCost.adjusted_cost })
        .from(fighterTypeGangCost)
        .innerJoin(gangs, eq(gangs.gang_type_id, fighterTypeGangCost.gang_type_id))
        .where(and(eq(fighterTypeGangCost.fighter_type_id, fighterTypeId), eq(gangs.id, params.gang_id))),
      db.query.gangs.findFirst({
        columns: { credits: true, user_id: true, gang_type: true, gang_type_id: true, custom_gang_type_id: true },
        where: (row, { eq }) => eq(row.id, params.gang_id),
        with: {
          gang_types: { columns: {}, with: withEdition },
          custom_gang_type: { columns: {}, with: withEdition },
        },
      }),
      // Regular types are the common case; a custom type's defaults are read below
      fighterDefaultsFor(db, fighterDefaults.fighter_type_id, fighterTypeId),
    ]);

    const typeRow = customFighterType ?? fighterType;
    if (!typeRow) {
      throw new Error('Fighter type not found');
    }
    // Every gang has an owner; the column is only nullable in the schema
    if (!gang?.user_id) {
      throw new Error('Gang not found');
    }
    const gangOwnerId = gang.user_id;
    const isCustomFighter = Boolean(customFighterType);
    const defaults = isCustomFighter
      ? await fighterDefaultsFor(db, fighterDefaults.custom_fighter_type_id, fighterTypeId)
      : typeDefaults;
    const editionSlug = typeRow.editions?.slug ?? gangEditionSlug(gang);

    const defaultSkills = defaults.flatMap(row => row.skill ? [row.skill] : []);

    // The rows to insert, in order: the type's defaults (several copies allowed), the
    // modal's defaults the type does not already give, then the user's selections.
    // Custom equipment ids carry a custom_ prefix.
    const plannedEquipment: Array<{ equipment_id: string; original_cost: number; is_editable: boolean; fighter_skill_id?: string }> = [];
    for (const row of defaults) {
      const item = row.equipment ?? row.custom_equipment;
      if (!item) continue;
      plannedEquipment.push({
        equipment_id: row.equipment ? row.equipment_id! : `custom_${row.custom_equipment_id}`,
        original_cost: item.cost || 0,
        is_editable: item.is_editable || false,
      });
    }
    const addedEquipment = new Set(plannedEquipment.map(item => item.equipment_id));
    for (const item of params.default_equipment ?? []) {
      if (addedEquipment.has(item.equipment_id)) continue;
      addedEquipment.add(item.equipment_id);
      for (let i = 0; i < (item.quantity || 1); i++) {
        plannedEquipment.push({ equipment_id: item.equipment_id, original_cost: item.cost || 0, is_editable: item.is_editable || false });
      }
    }
    // Paid for in the fighter cost, and not deduplicated: the user chose each one
    for (const item of params.selected_equipment ?? []) {
      for (let i = 0; i < (item.quantity || 1); i++) {
        plannedEquipment.push({ equipment_id: item.equipment_id, original_cost: item.cost, is_editable: item.is_editable || false });
      }
    }

    // Everything the fighter can be given, including the gear default skills come with
    const plannedIds = [
      ...plannedEquipment.map(item => item.equipment_id),
      ...defaultSkills.flatMap(skill => fixedGrantIds(skill.grants_equipment)),
    ];
    const equipmentIds = Array.from(new Set(plannedIds.filter(id => !isCustomId(id))));
    const customEquipmentIds = Array.from(new Set(
      plannedIds.filter(isCustomId).map(id => id.replace('custom_', ''))
    ));

    const [catalog, customCatalog, effectTypes] = await Promise.all([
      equipmentIds.length > 0
        ? db.query.equipment.findMany({
            columns: { id: true, equipment_name: true, equipment_type: true, equipment_category: true, cost: true, grants_equipment: true },
            where: (row, { inArray }) => inArray(row.id, equipmentIds),
            with: { weapon_profiles: { columns: WEAPON_PROFILE_COLUMNS } },
          })
        : [],
      customEquipmentIds.length > 0
        ? db.query.customEquipment.findMany({
            columns: { id: true, equipment_name: true, equipment_type: true, equipment_category: true },
            where: (row, { inArray }) => inArray(row.id, customEquipmentIds),
            with: { custom_weapon_profiles: { columns: WEAPON_PROFILE_COLUMNS } },
          })
        : [],
      // Only fixed effects apply on their own; editable ones are added later in the edit modal
      equipmentIds.length > 0
        ? db.query.fighterEffectTypes.findMany({
            columns: { id: true, effect_name: true, type_specific_data: true, sort_order: true },
            where: (row, { inArray }) => inArray(sql<string>`${row.type_specific_data}->>'equipment_id'`, equipmentIds),
            with: {
              fighter_effect_category: { columns: { category_name: true } },
              fighter_effect_type_modifiers: { columns: { stat_name: true, default_numeric_value: true, operation: true } },
            },
          })
        : [],
    ]);
    const equipmentById = new Map(catalog.map(item => [item.id, item]));
    const customEquipmentById = new Map(customCatalog.map(({ custom_weapon_profiles, ...item }) =>
      [item.id, { ...item, weapon_profiles: custom_weapon_profiles }]
    ));
    const fixedEffectsByEquipmentId = new Map<string, typeof effectTypes>();
    for (const effectType of effectTypes) {
      const data = effectType.type_specific_data as { equipment_id?: string; is_editable?: boolean } | null;
      if (!data?.equipment_id || data.is_editable === true) continue;
      fixedEffectsByEquipmentId.set(data.equipment_id, [...(fixedEffectsByEquipmentId.get(data.equipment_id) ?? []), effectType]);
    }

    // Equipment grants, e.g. the weapon an Outrider Quad comes with. Resolved before the
    // costs, because the additional cost of a chosen option is paid with the fighter.
    const grantOptionsByEquipmentId = new Map<string, EquipmentGrantOption[]>();
    for (const item of catalog) {
      const grants = item.grants_equipment as EquipmentGrants | null;
      if (!grants?.options?.length) continue;
      const picks = params.selected_grant_equipment_ids?.[item.id];
      // A choice grant nobody chose from grants nothing
      if (grants.selection_type !== 'fixed' && !picks?.length) continue;
      grantOptionsByEquipmentId.set(item.id, chosenGrantOptions(grants, picks));
    }
    const grantsCost = Array.from(grantOptionsByEquipmentId.values())
      .flat()
      .reduce((sum, opt) => sum + opt.additional_cost, 0);

    // Calculate costs
    const baseCost = (isCustomFighter ? null : gangCost?.adjusted_cost) ?? typeRow.cost ?? 0;
    const fighterCost = params.cost ?? baseCost;

    // Calculate equipment cost from selected equipment
    const totalEquipmentCost = params.selected_equipment?.reduce((sum, item) =>
      sum + (item.cost * (item.quantity || 1)), 0) || 0;

    // Calculate rating cost based on use_base_cost_for_rating setting
    const delegationCost = fighterType?.delegation_cost;
    const ratingCost = params.use_base_cost_for_rating
      ? ((params.use_delegation_cost && !isCustomFighter && delegationCost)
          ? delegationCost + totalEquipmentCost
          : baseCost + totalEquipmentCost)
      // The entered cost includes the grants, which their own rows carry
      : Math.max(fighterCost - grantsCost, 0);

    // Check if gang has enough credits (only if fighter cost > 0)
    if (fighterCost > 0 && (gang.credits ?? 0) < fighterCost) {
      throw new Error('Not enough credits to add this fighter with equipment');
    }

    const fighterSubtypes = (typeRow.fighter_subtypes ?? []) as string[];

    // Server-side archetype eligibility (UI check is not sufficient)
    let archetypeIdToPersist: string | null = null;
    if (params.selected_archetype_id) {
      const assignable = await assertArchetypeAssignable(supabase, {
        gangTypeId: gang.gang_type_id,
        fighterSubtypes,
        archetypeId: params.selected_archetype_id,
        editionSlug,
      });
      if (!assignable.ok) {
        return {
          success: false,
          error: assignable.error,
        };
      }

      archetypeIdToPersist = params.selected_archetype_id;
    }

    let archetypeSkillAccessWarning: string | undefined;

    const fighterValues: typeof fighters.$inferInsert = {
      fighter_name: params.fighter_name.trimEnd(),
      gang_id: params.gang_id,
      fighter_type: typeRow.fighter_type,
      fighter_subtypes: fighterSubtypes,
      free_skill: typeRow.free_skill || false,
      credits: ratingCost,
      movement: typeRow.movement,
      weapon_skill: typeRow.weapon_skill,
      ballistic_skill: typeRow.ballistic_skill,
      strength: typeRow.strength,
      toughness: typeRow.toughness,
      wounds: typeRow.wounds,
      initiative: typeRow.initiative,
      attacks: typeRow.attacks,
      leadership: typeRow.leadership,
      cool: typeRow.cool,
      willpower: typeRow.willpower,
      intelligence: typeRow.intelligence,
      save: typeRow.save ?? null,
      // A type with no Starting XP is N/A — it cannot gain XP — and the fighter
      // records that as NULL too. Its xp still starts at 0: the roster reads N/A
      // off starting_xp, and xp stays a number so a house rule can raise it.
      xp: typeRow.starting_xp ?? 0,
      starting_xp: typeRow.starting_xp ?? null,
      is_vehicle: typeRow.is_vehicle ?? false,
      kills: 0,
      special_rules: typeRow.special_rules as string[] | null,
      fighter_gang_legacy_id: params.fighter_gang_legacy_id || null,
      selected_archetype_id: archetypeIdToPersist,
      user_id: gangOwnerId,
      fighter_variant: typeRow.fighter_variant ?? null,
      fighter_type_id: isCustomFighter ? null : fighterTypeId,
      custom_fighter_type_id: isCustomFighter ? fighterTypeId : null,
      fighter_specialisation_id: isCustomFighter || shouldClearSpecialisationForSubtypes(editionSlug, fighterSubtypes)
        ? null
        : fighterType?.fighter_specialisation_id ?? null,
    };

    // The fighter, its default skills, equipment and the equipment's fixed effects are
    // written together, so the fighter is never saved without them
    let created;
    try {
      created = await withUserWrite(user.id, async (tx) => {
        const [fighter] = await tx.insert(fighters).values(fighterValues).returning();

        // Skills before equipment: gear a skill comes with links to its fighter_skills row
        const insertedSkills = defaultSkills.length > 0
          ? await tx.insert(fighterSkills)
              .values(defaultSkills.map(skill => ({ fighter_id: fighter.id, skill_id: skill.id, user_id: gangOwnerId })))
              .returning({ id: fighterSkills.id, skill_id: fighterSkills.skill_id })
          : [];

        // Gear a skill comes with is free and deleted with the skill
        const skillGrantedEquipment = insertedSkills.flatMap(row =>
          fixedGrantIds(defaultSkills.find(skill => skill.id === row.skill_id)?.grants_equipment).flatMap(equipmentId => {
            const item = equipmentById.get(equipmentId);
            return item ? [{ equipment_id: equipmentId, original_cost: item.cost || 0, is_editable: false, fighter_skill_id: row.id }] : [];
          })
        );

        const equipmentRows: typeof plannedEquipment = [...plannedEquipment, ...skillGrantedEquipment];
        const insertedEquipment = equipmentRows.length > 0
          ? await tx.insert(fighterEquipment)
              .values(equipmentRows.map(item => ({
                fighter_id: fighter.id,
                equipment_id: isCustomId(item.equipment_id) ? null : item.equipment_id,
                custom_equipment_id: isCustomId(item.equipment_id) ? item.equipment_id.replace('custom_', '') : null,
                original_cost: item.original_cost,
                purchase_cost: 0, // Defaults are free, and selections are paid in the fighter cost
                gang_id: params.gang_id,
                user_id: gangOwnerId,
                is_editable: item.is_editable,
                fighter_skill_id: item.fighter_skill_id ?? null,
              })))
              .returning({
                id: fighterEquipment.id,
                equipment_id: fighterEquipment.equipment_id,
                custom_equipment_id: fighterEquipment.custom_equipment_id,
                purchase_cost: fighterEquipment.purchase_cost,
                is_editable: fighterEquipment.is_editable,
              })
          : [];

        const effectRows = insertedEquipment.flatMap(item =>
          (item.equipment_id ? fixedEffectsByEquipmentId.get(item.equipment_id) ?? [] : [])
            .map(effectType => ({ fighterEquipmentId: item.id, effectType }))
        );
        const insertedEffects = effectRows.length > 0
          ? await tx.insert(fighterEffects)
              .values(effectRows.map(({ fighterEquipmentId, effectType }) => ({
                fighter_id: fighter.id,
                fighter_effect_type_id: effectType.id,
                effect_name: effectType.effect_name,
                type_specific_data: effectType.type_specific_data,
                sort_order: effectType.sort_order ?? null,
                fighter_equipment_id: fighterEquipmentId,
                user_id: user.id,
              })))
              .returning({ id: fighterEffects.id })
          : [];

        const appliedEffects = effectRows.map(({ effectType }, index) => ({
          id: insertedEffects[index].id,
          effect_name: effectType.effect_name ?? '',
          type_specific_data: effectType.type_specific_data as any,
          created_at: new Date().toISOString(),
          category_name: effectType.fighter_effect_category?.category_name ?? undefined,
          fighter_effect_modifiers: effectType.fighter_effect_type_modifiers.map(modifier => ({
            fighter_effect_id: insertedEffects[index].id,
            stat_name: modifier.stat_name ?? '',
            numeric_value: modifier.default_numeric_value ?? 0,
            operation: modifier.operation || 'add',
          })),
        }));
        // The template's own values; the defaults above are for the response only
        const modifierRows = effectRows.flatMap(({ effectType }, index) =>
          effectType.fighter_effect_type_modifiers.map(modifier => ({
            fighter_effect_id: insertedEffects[index].id,
            stat_name: modifier.stat_name,
            numeric_value: modifier.default_numeric_value,
            operation: modifier.operation || 'add',
          }))
        );
        if (modifierRows.length > 0) {
          await tx.insert(fighterEffectModifiers).values(modifierRows);
        }

        // Credits, rating and wealth move in updateGangFinancials below
        await tx.update(gangs).set({ last_updated: new Date().toISOString() }).where(eq(gangs.id, params.gang_id));

        return { fighter, insertedSkills, insertedEquipment, appliedEffects };
      });
    } catch (error) {
      // Fighter cap from the enforce_gang_fighter_limit trigger
      const cause = (error as { cause?: { code?: string; message?: string } }).cause;
      if (cause?.code === 'MM001') {
        return { success: false, error: cause.message };
      }
      throw error;
    }

    const { fighter: insertedFighter, insertedSkills, insertedEquipment, appliedEffects } = created;
    const fighterId = insertedFighter.id;

    // Apply archetype skill-access overrides when an archetype is selected
    if (archetypeIdToPersist) {
      try {
        const { data: archetypeData, error: archetypeFetchError } = await supabase
          .from('skill_access_archetypes')
          .select('skill_access')
          .eq('id', archetypeIdToPersist)
          .single();

        if (archetypeFetchError || !archetypeData) {
          console.error('Failed to fetch archetype for skill-access overrides:', archetypeFetchError);
          archetypeSkillAccessWarning =
            'Fighter added but skill access save failed. Please try again via Customise Skill Set Access.';
        } else if (archetypeData.skill_access && Array.isArray(archetypeData.skill_access)) {
          const overrides = mapArchetypeSkillAccessToOverrides(archetypeData.skill_access);

          if (overrides.length > 0) {
            const overrideRows = overrides.map(sa => ({
              fighter_id: fighterId,
              skill_type_id: sa.skill_type_id,
              access_level: sa.access_level,
              user_id: gangOwnerId,
            }));

            const { error: overrideError } = await supabase
              .from('fighter_skill_access_override')
              .insert(overrideRows);

            if (overrideError) {
              console.error('Failed to insert archetype skill-access overrides:', overrideError);
              archetypeSkillAccessWarning =
                'Fighter added but skill access save failed. Please try again via Customise Skill Set Access.';
            }
          }
        }
      } catch (archetypeError) {
        console.error('Error applying archetype skill-access overrides:', archetypeError);
        archetypeSkillAccessWarning =
          'Fighter added but skill access save failed. Please try again via Customise Skill Set Access.';
      }
    }

    // Skills and subtypes the default gear's effects grant (no query when they grant none)
    const grantedSkills = await grantSkillsForEffects(supabase, fighterId, appliedEffects, user.id);
    // Default gear can grant a subtype, e.g. a type shipping a Dirt bike
    const grantedSubtypes = await syncSubtypeGrants(supabase, fighterId, { granted: appliedEffects });

    let equipmentWithProfiles = insertedEquipment.map(item => {
      const details = item.custom_equipment_id
        ? customEquipmentById.get(item.custom_equipment_id)
        : equipmentById.get(item.equipment_id!);
      return {
        fighter_equipment_id: item.id,
        equipment_id: item.equipment_id || undefined,
        custom_equipment_id: item.custom_equipment_id || undefined,
        equipment_name: details?.equipment_name || 'Unknown',
        equipment_type: details?.equipment_type || 'unknown',
        equipment_category: details?.equipment_category || 'unknown',
        cost: item.purchase_cost ?? 0,
        weapon_profiles: details?.equipment_type === 'weapon' ? details.weapon_profiles : [],
        is_editable: item.is_editable || false,
      };
    });

    // Create exotic beasts for equipment that grants them
    const allCreatedFamiliars: CreatedFamiliar[] = [];
    let totalFamiliarsRatingDelta = 0;
    for (const item of equipmentWithProfiles) {
      if (!isBeastWargear(item.equipment_category)) continue;
      const familiarResult = await createExoticBeastsForEquipment({
        equipmentId: item.equipment_id!,
        ownerFighterId: fighterId,
        ownerFighterName: insertedFighter.fighter_name ?? '',
        gangId: params.gang_id,
        userId: gangOwnerId,
        fighterEquipmentId: item.fighter_equipment_id
      });

      if (familiarResult.success) {
        allCreatedFamiliars.push(...familiarResult.createdFamiliars);
        for (const familiar of familiarResult.createdFamiliars) {
          totalFamiliarsRatingDelta += familiar.credits || 0;
        }
      }
    }

    // Equipment grants resolved above, linked to the first inserted row of their source
    const grantedEquipment = [];
    for (const [equipmentId, options] of Array.from(grantOptionsByEquipmentId)) {
      const source = insertedEquipment.find(item => item.equipment_id === equipmentId);
      if (!source) continue;
      grantedEquipment.push(...await insertGrantedEquipment(supabase, options, {
        granted_by_equipment_id: source.id,
        fighter_id: fighterId,
        gang_id: params.gang_id,
        user_id: gangOwnerId
      }));
    }

    equipmentWithProfiles = [...equipmentWithProfiles, ...grantedEquipment.map(item => ({
      fighter_equipment_id: item.id,
      equipment_id: item.equipment_id,
      custom_equipment_id: undefined,
      equipment_name: item.equipment?.equipment_name || 'Unknown',
      equipment_type: item.equipment?.equipment_type || 'unknown',
      equipment_category: 'unknown',
      cost: item.purchase_cost,
      weapon_profiles: item.equipment?.weapon_profiles ?? [],
      is_editable: false
    }))];

    // Update gang credits, rating and wealth using centralized helper
    const financialResult = await updateGangFinancials(supabase, {
      gangId: params.gang_id,
      ratingDelta: ratingCost + grantsCost + totalFamiliarsRatingDelta,
      creditsDelta: -fighterCost // Negative because credits were spent
    });

    if (!financialResult.success) {
      throw new Error(financialResult.error || 'Failed to update gang financials');
    }

    // Use granular cache invalidation for fighter addition
    invalidateFighter(fighterId, params.gang_id);

    // Log fighter addition
    try {
      await logFighterAction({
        gang_id: params.gang_id,
        fighter_id: fighterId,
        fighter_name: insertedFighter.fighter_name ?? '',
        action_type: 'fighter_added',
        fighter_credits: ratingCost + grantsCost,
        user_id: user.id,
        oldCredits: financialResult.oldValues?.credits,
        oldRating: financialResult.oldValues?.rating,
        oldWealth: financialResult.oldValues?.wealth,
        newCredits: financialResult.newValues?.credits,
        newRating: financialResult.newValues?.rating,
        newWealth: financialResult.newValues?.wealth
      });
    } catch (logError) {
      console.error('Failed to log fighter addition:', logError);
    }

    const gangEditionForSync = gangEditionSlug(gang);
    if (isVenatorGang(gangEditionForSync, gang.gang_type, Boolean(gang.custom_gang_type_id))) {
      try {
        await syncFighter(
          {
            fighterId,
            gangId: params.gang_id,
            gangType: gang.gang_type,
            editionSlug: gangEditionForSync,
            isCustomGangType: Boolean(gang.custom_gang_type_id),
            subtypes: grantedSubtypes ?? insertedFighter.fighter_subtypes,
          },
          supabase,
        );
      } catch (err) {
        console.error('syncFighter failed after add-fighter', err);
        archetypeSkillAccessWarning =
          'Fighter added but skill access save failed. Please try again via Customise Skill Set Access.';
      }
    }

    // Every stat column is set from the type, so none is null on a new fighter
    const baseStats: BaseStats = {
      ...Object.fromEntries(STAT_NAMES.map(stat => [stat, insertedFighter[stat] ?? 0])) as Record<StatName, number>,
      save: insertedFighter.save,
    };
    const currentStats = calculateStatsWithEffects(baseStats, appliedEffects);

    return {
      success: true,
      warning: archetypeSkillAccessWarning,
      data: {
        fighter_id: fighterId,
        fighter_name: insertedFighter.fighter_name ?? '',
        fighter_type: typeRow.fighter_type ?? '',
        fighter_subtypes: grantedSubtypes ?? insertedFighter.fighter_subtypes,
        fighter_specialisation_id: insertedFighter.fighter_specialisation_id,
        fighter_variant: insertedFighter.fighter_variant,
        free_skill: insertedFighter.free_skill || false,
        starting_xp: insertedFighter.starting_xp ?? null,
        cost: fighterCost,
        rating_cost: ratingCost + grantsCost,
        total_cost: fighterCost,
        base_stats: baseStats,
        // After the default gear's effects, for immediate display
        current_stats: currentStats,
        // Legacy stats field for backward compatibility (use current stats)
        stats: { ...currentStats, xp: insertedFighter.xp ?? 0, kills: insertedFighter.kills ?? 0 },
        equipment: equipmentWithProfiles,
        // Granted first: the client keys skills by name, so a default skill wins
        skills: [
          ...grantedSkills,
          ...insertedSkills.map(row => ({
            skill_id: row.skill_id!,
            skill_name: defaultSkills.find(skill => skill.id === row.skill_id)?.name || ''
          }))
        ],
        special_rules: insertedFighter.special_rules ?? undefined,
        created_familiars: allCreatedFamiliars.length > 0 ? allCreatedFamiliars : undefined,
        applied_effects: appliedEffects.length > 0 ? appliedEffects : undefined
      }
    };

  } catch (error) {
    console.error('Error in addFighterToGang server action:', error);
    return {
      success: false,
      error: clientErrorMessage(error, 'Failed to add fighter')
    };
  }
} 