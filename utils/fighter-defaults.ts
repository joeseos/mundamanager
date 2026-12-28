import 'server-only';

import { randomUUID } from 'crypto';
import { eq, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { AppDb, AppTx } from '@/utils/db/client';
import { fighterEquipment, fighterSkills } from '@/utils/db/schema';
import { insertEffectsFromTypes } from '@/utils/fighter-effect-inserts';
import type { EquipmentGrants } from '@/types/equipment';
import type { TypeSpecificData } from '@/types/fighter-effect';

/** An equipment row a new fighter is given. Custom equipment ids carry a custom_ prefix. */
export interface PlannedEquipment {
  /** The fighter_defaults row it comes from, so an accessory can name the weapon it is fitted to */
  default_id?: string;
  equipment_id: string;
  original_cost: number;
  is_editable: boolean;
  fighter_skill_id?: string;
}

export const isCustomId = (equipmentId: string) => equipmentId.startsWith('custom_');

/** Equipment ids a fixed grant gives. Choice grants have no step to choose from when a fighter is created. */
export function fixedGrantIds(grants: unknown): string[] {
  const config = grants as EquipmentGrants | null;
  return config?.selection_type === 'fixed' ? config.options.map(option => option.equipment_id) : [];
}

/** A fighter type's default skills and equipment, by fighter_type_id or custom_fighter_type_id. */
export function readFighterDefaults(db: AppDb, typeColumn: AnyPgColumn, typeId: string) {
  return db.query.fighterDefaults.findMany({
    columns: { id: true, equipment_id: true, custom_equipment_id: true, target_fighter_default_id: true },
    where: eq(typeColumn, typeId),
    with: {
      skill: { columns: { id: true, name: true, grants_equipment: true } },
      equipment: { columns: { cost: true, is_editable: true } },
      custom_equipment: { columns: { cost: true, is_editable: true } },
    },
  });
}

/**
 * What a new fighter of the type is given: its default skills, and its default equipment
 * (several copies allowed), with the weapon each accessory is fitted to. One plan can
 * be inserted for several fighters.
 */
export function planFighterDefaults(defaults: Awaited<ReturnType<typeof readFighterDefaults>>) {
  const fittedWeaponByDefaultId = new Map<string, string>(defaults.flatMap(row => row.target_fighter_default_id
    ? [[row.id, row.target_fighter_default_id] as const]
    : []
  ));

  const equipment: PlannedEquipment[] = [];
  for (const row of defaults) {
    const item = row.equipment ?? row.custom_equipment;
    if (!item) continue;
    equipment.push({
      default_id: row.id,
      equipment_id: row.equipment ? row.equipment_id! : `custom_${row.custom_equipment_id}`,
      original_cost: item.cost || 0,
      is_editable: item.is_editable || false,
    });
  }

  return {
    skills: defaults.flatMap(row => row.skill ? [row.skill] : []),
    equipment,
    fittedWeaponByDefaultId,
  };
}

export type FighterDefaultsPlan = ReturnType<typeof planFighterDefaults>;

/** The catalog rows of everything the plan gives, including the gear its skills come with, and their fixed effects. */
export async function readPlannedEquipment(db: AppDb, plan: FighterDefaultsPlan) {
  const plannedIds = [
    ...plan.equipment.map(item => item.equipment_id),
    ...plan.skills.flatMap(skill => fixedGrantIds(skill.grants_equipment)),
  ];
  const equipmentIds = Array.from(new Set(plannedIds.filter(id => !isCustomId(id))));
  const customEquipmentIds = Array.from(new Set(
    plannedIds.filter(isCustomId).map(id => id.replace('custom_', ''))
  ));

  const [catalog, customCatalog, effectTypes] = await Promise.all([
    equipmentIds.length > 0
      ? db.query.equipment.findMany({
          columns: { id: true, equipment_category: true, cost: true, grants_equipment: true },
          where: (row, { inArray }) => inArray(row.id, equipmentIds),
        })
      : [],
    customEquipmentIds.length > 0
      ? db.query.customEquipment.findMany({
          columns: { id: true, equipment_category: true },
          where: (row, { inArray }) => inArray(row.id, customEquipmentIds),
        })
      : [],
    // Only fixed effects apply on their own; editable ones are added later in the edit modal
    equipmentIds.length > 0
      ? db.query.fighterEffectTypes.findMany({
          columns: { id: true, effect_name: true, type_specific_data: true, sort_order: true },
          where: (row, { inArray }) => inArray(sql<string>`${row.type_specific_data}->>'equipment_id'`, equipmentIds),
          with: {
            fighter_effect_type_modifiers: { columns: { id: true, stat_name: true, default_numeric_value: true, operation: true } },
          },
        })
      : [],
  ]);

  const fixedEffectsByEquipmentId = new Map<string, typeof effectTypes>();
  for (const effectType of effectTypes) {
    const data = effectType.type_specific_data as { equipment_id?: string; is_editable?: boolean } | null;
    if (!data?.equipment_id || data.is_editable === true) continue;
    fixedEffectsByEquipmentId.set(data.equipment_id, [...(fixedEffectsByEquipmentId.get(data.equipment_id) ?? []), effectType]);
  }

  return {
    equipmentById: new Map(catalog.map(item => [item.id, item])),
    customEquipmentById: new Map(customCatalog.map(item => [item.id, item])),
    fixedEffectsByEquipmentId,
  };
}

export type PlannedEquipmentCatalog = Awaited<ReturnType<typeof readPlannedEquipment>>;

/**
 * Gives a new fighter the plan's skills, then its equipment with the gear the skills come
 * with, then the equipment's fixed effects. Every row is owned by the gang owner (userId).
 * Run it in withUserWrite, in the transaction that creates the fighter.
 */
export async function insertFighterDefaults(
  tx: AppTx,
  fighter: { id: string; gangId: string; userId: string },
  plan: FighterDefaultsPlan,
  { equipmentById, fixedEffectsByEquipmentId }: PlannedEquipmentCatalog
) {
  // Skills before equipment: gear a skill comes with links to its fighter_skills row
  const insertedSkills = plan.skills.length > 0
    ? await tx.insert(fighterSkills)
        .values(plan.skills.map(skill => ({ fighter_id: fighter.id, skill_id: skill.id, user_id: fighter.userId })))
        .returning({ id: fighterSkills.id, skill_id: fighterSkills.skill_id })
    : [];

  // Gear a skill comes with is free and deleted with the skill
  const skillGrantedEquipment = insertedSkills.flatMap(row =>
    fixedGrantIds(plan.skills.find(skill => skill.id === row.skill_id)?.grants_equipment).flatMap(equipmentId => {
      const item = equipmentById.get(equipmentId);
      return item ? [{ equipment_id: equipmentId, original_cost: item.cost || 0, is_editable: false, fighter_skill_id: row.id }] : [];
    })
  );

  // The default rows get their ids here, so an accessory's effect can name the row of
  // the weapon it is fitted to
  const rowIdByDefaultId = new Map<string, string>(plan.equipment.flatMap(item => item.default_id ? [[item.default_id, randomUUID()]] : []));
  const fittedWeaponByRowId = new Map<string, string>(Array.from(plan.fittedWeaponByDefaultId, ([accessory, weapon]) =>
    [rowIdByDefaultId.get(accessory)!, rowIdByDefaultId.get(weapon)!]
  ));
  const defaultIdByRowId = new Map(Array.from(rowIdByDefaultId, ([defaultId, rowId]) => [rowId, defaultId]));

  const equipmentRows: PlannedEquipment[] = [...plan.equipment, ...skillGrantedEquipment];
  const insertedEquipment = equipmentRows.length > 0
    ? await tx.insert(fighterEquipment)
        .values(equipmentRows.map(item => ({
          id: item.default_id && rowIdByDefaultId.get(item.default_id),
          fighter_id: fighter.id,
          equipment_id: isCustomId(item.equipment_id) ? null : item.equipment_id,
          custom_equipment_id: isCustomId(item.equipment_id) ? item.equipment_id.replace('custom_', '') : null,
          original_cost: item.original_cost,
          purchase_cost: 0, // Defaults are free, and Add Fighter's selections are paid in the fighter cost
          gang_id: fighter.gangId,
          user_id: fighter.userId,
          is_editable: item.is_editable,
          fighter_skill_id: item.fighter_skill_id ?? null,
        })))
        .returning({
          id: fighterEquipment.id,
          equipment_id: fighterEquipment.equipment_id,
          custom_equipment_id: fighterEquipment.custom_equipment_id,
        })
    : [];

  const insertedEffects = await insertEffectsFromTypes(tx, insertedEquipment.flatMap(item =>
    (item.equipment_id ? fixedEffectsByEquipmentId.get(item.equipment_id) ?? [] : []).map(effectType => ({
      effectType,
      fighterId: fighter.id,
      vehicleId: null,
      fighterEquipmentId: item.id,
      // An upgrade's target is the weapon the accessory is fitted to
      targetEquipmentId: (effectType.type_specific_data as { applies_to?: string } | null)?.applies_to === 'equipment'
        ? fittedWeaponByRowId.get(item.id)
        : undefined,
    }))
  ));

  // The fixed effects' credits add to the fighter's cost, as fighter-cost.ts counts them
  const effectsCost = insertedEffects.reduce(
    (sum, effect) => sum + ((effect.type_specific_data as TypeSpecificData | null)?.credits_increase || 0),
    0
  );

  return {
    // With the fighter_defaults row each came from, if any
    insertedEquipment: insertedEquipment.map(item => ({ ...item, default_id: defaultIdByRowId.get(item.id) })),
    insertedEffects,
    effectsCost,
  };
}
