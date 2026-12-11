import 'server-only';

import { and, count, eq, inArray } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { AppTx } from '@/utils/db/client';
import {
  campaignGangs,
  customGangTypes,
  fighterEffectCategories,
  fighterEffectModifiers,
  fighterEffects,
  fighterEffectTypeModifiers,
  fighterEffectTypes,
  fighterSkills,
  fighters,
  gangs,
  gangTypes,
} from '@/utils/db/schema';
import { grantedSkillsFromEffect } from '@/utils/effect-modifiers';
import { requiredHatredTarget } from '@/utils/injuryTarget';
import type { FighterEffect } from '@/types/fighter-effect';

/** Categories a fighter's injury can come from. An N26 vehicle is a fighter, so its lasting damage is too. */
const INJURY_CATEGORIES = ['injuries', 'rig-glitches', 'lasting damages'];

type EffectType = typeof fighterEffectTypes.$inferSelect;

export type InsertedEffect = FighterEffect & { fighter_effect_type_id: string };

export async function readEffectType(tx: AppTx, effectTypeId: string): Promise<EffectType> {
  const [effectType] = await tx.select().from(fighterEffectTypes).where(eq(fighterEffectTypes.id, effectTypeId));
  if (!effectType) throw new Error('The provided fighter effect type ID does not exist');
  return effectType;
}

/**
 * Adds an effect of `effectType` to a fighter or an N23 vehicle with the type's
 * default modifiers, and on a fighter the skills it grants. The skills are always
 * new rows, as grantSkillsForEffects does: reusing one the fighter already has
 * would let removing the effect delete it. fighter_effect_id cascades them away.
 *
 * Run it in withUserWrite, so the tables' RLS policies decide who may add it.
 */
export async function insertEffectFromType(
  tx: AppTx,
  params: {
    effectType: EffectType;
    fighterId: string | null;
    vehicleId: string | null;
    /** The gang owner, so they can edit and remove the effect */
    userId: string;
    fighterEquipmentId?: string | null;
    typeSpecificData?: EffectType['type_specific_data'];
    skipModifier?: (statName: string | null) => boolean;
  }
): Promise<InsertedEffect> {
  const { effectType } = params;

  const [effect] = await tx
    .insert(fighterEffects)
    .values({
      fighter_id: params.fighterId,
      vehicle_id: params.vehicleId,
      fighter_effect_type_id: effectType.id,
      effect_name: effectType.effect_name,
      type_specific_data: params.typeSpecificData ?? effectType.type_specific_data,
      user_id: params.userId,
      fighter_equipment_id: params.fighterEquipmentId ?? null,
    })
    .returning();

  const defaults = await tx
    .select({ stat_name: fighterEffectTypeModifiers.stat_name, numeric_value: fighterEffectTypeModifiers.default_numeric_value })
    .from(fighterEffectTypeModifiers)
    .where(eq(fighterEffectTypeModifiers.fighter_effect_type_id, effectType.id));
  const modifierRows = defaults
    .filter((modifier) => !params.skipModifier?.(modifier.stat_name))
    .map((modifier) => ({ ...modifier, fighter_effect_id: effect.id }));
  const modifiers = modifierRows.length === 0 ? [] : await tx
    .insert(fighterEffectModifiers)
    .values(modifierRows)
    .returning({
      id: fighterEffectModifiers.id,
      fighter_effect_id: fighterEffectModifiers.fighter_effect_id,
      stat_name: fighterEffectModifiers.stat_name,
      numeric_value: fighterEffectModifiers.numeric_value,
    });

  // N23 vehicle-only effects grant nothing; on N26 a vehicle is a fighter
  const skillIds = params.fighterId ? grantedSkillsFromEffect(effectType) : [];
  if (skillIds.length > 0) {
    await tx.insert(fighterSkills).values(skillIds.map((skillId) => ({
      fighter_id: params.fighterId,
      skill_id: skillId,
      user_id: params.userId,
      fighter_effect_id: effect.id,
    })));
  }

  return {
    id: effect.id,
    effect_name: effect.effect_name ?? '',
    fighter_effect_type_id: effectType.id,
    fighter_effect_modifiers: modifiers,
    type_specific_data: effect.type_specific_data,
    created_at: effect.created_at,
  } as InsertedEffect;
}

/** Fields stored on the injury for its Hatred (X) target; snapshots, not kept in sync on rename. */
async function hatredTargetData(
  tx: AppTx,
  effectType: EffectType,
  gangId: string,
  targetId: string
): Promise<Record<string, string | null>> {
  const kind = requiredHatredTarget(effectType.type_specific_data);
  if (!kind) throw new Error('This lasting injury does not take a Hatred target');

  const sharesCampaign = async (otherGangId: string) => {
    const other = alias(campaignGangs, 'other');
    const [row] = await tx
      .select({ id: campaignGangs.id })
      .from(campaignGangs)
      .innerJoin(other, eq(other.campaign_id, campaignGangs.campaign_id))
      .where(and(
        eq(campaignGangs.gang_id, gangId),
        eq(campaignGangs.status, 'ACCEPTED'),
        eq(other.gang_id, otherGangId),
        eq(other.status, 'ACCEPTED'),
      ))
      .limit(1);
    return !!row;
  };

  let name: string | null;
  let colour: string | null = null;

  if (kind === 'gang') {
    if (targetId === gangId) throw new Error("Hatred target gang cannot be the fighter's own gang");
    if (!(await sharesCampaign(targetId))) throw new Error("Hatred target gang must share a campaign with the fighter's gang");
    const [gang] = await tx.select({ name: gangs.name, colour: gangs.gang_colour }).from(gangs).where(eq(gangs.id, targetId));
    if (!gang) throw new Error('Hatred target gang does not exist');
    name = gang.name;
    colour = gang.colour;
  } else if (kind === 'gang_type') {
    // Global catalog, so no campaign check (works in skirmish). Official types
    // in the fighter's edition only, or an N23 type could land on an N26 fighter.
    const [gang] = await tx
      .select({ editionId: gangTypes.edition_id, customEditionId: customGangTypes.edition_id })
      .from(gangs)
      .leftJoin(gangTypes, eq(gangTypes.id, gangs.gang_type_id))
      .leftJoin(customGangTypes, eq(customGangTypes.id, gangs.custom_gang_type_id))
      .where(eq(gangs.id, gangId));
    const [gangType] = await tx
      .select({ name: gangTypes.gang_type })
      .from(gangTypes)
      .where(and(eq(gangTypes.id, targetId), eq(gangTypes.edition_id, gang.editionId ?? gang.customEditionId!)));
    name = gangType?.name ?? null;
    if (!name) throw new Error("Hatred target gang type does not exist in the fighter's edition");
  } else {
    const [fighter] = await tx.select({ name: fighters.fighter_name, gangId: fighters.gang_id }).from(fighters).where(eq(fighters.id, targetId));
    if (!fighter?.gangId) throw new Error('Hatred target fighter does not exist');
    if (fighter.gangId === gangId) throw new Error("Hatred target fighter cannot belong to the fighter's own gang");
    if (!(await sharesCampaign(fighter.gangId))) {
      throw new Error("Hatred target fighter must belong to a gang sharing a campaign with the fighter's gang");
    }
    name = fighter.name;
  }

  return {
    hatred_target_kind: kind,
    hatred_target_id: targetId,
    hatred_target_name: name,
    hatred_target_colour: colour,
  };
}

/**
 * Adds a lasting injury, rig glitch or (N26) lasting damage to a fighter. Run it
 * in withUserWrite. The fighter's first Partially Deafened adds no Leadership
 * modifier; later ones do.
 */
export async function insertFighterInjury(
  tx: AppTx,
  params: {
    fighterId: string;
    injuryTypeId: string;
    targetEquipmentId?: string | null;
    /** Optional: skirmish play has no opponent to name */
    hatredTargetId?: string | null;
  }
): Promise<InsertedEffect> {
  const [[fighter], effectType, categories] = await Promise.all([
    tx
      .select({ gangId: gangs.id, ownerId: gangs.user_id })
      .from(fighters)
      .innerJoin(gangs, eq(gangs.id, fighters.gang_id))
      .where(eq(fighters.id, params.fighterId)),
    readEffectType(tx, params.injuryTypeId),
    tx
      .select({ id: fighterEffectCategories.id })
      .from(fighterEffectCategories)
      .where(inArray(fighterEffectCategories.category_name, INJURY_CATEGORIES)),
  ]);
  if (!fighter) throw new Error('Fighter not found');
  if (!categories.some((category) => category.id === effectType.fighter_effect_category_id)) {
    throw new Error('The provided fighter effect type is not an injury, rig glitch or lasting damage');
  }

  const typeSpecificData = {
    ...(effectType.type_specific_data as Record<string, EffectType['type_specific_data']> | null),
    ...(params.hatredTargetId && await hatredTargetData(tx, effectType, fighter.gangId, params.hatredTargetId)),
  };

  let isFirstPartiallyDeafened = false;
  if (effectType.effect_name === 'Partially Deafened') {
    const [{ existing }] = await tx
      .select({ existing: count() })
      .from(fighterEffects)
      .where(and(eq(fighterEffects.fighter_id, params.fighterId), eq(fighterEffects.fighter_effect_type_id, effectType.id)));
    isFirstPartiallyDeafened = existing === 0;
  }

  return insertEffectFromType(tx, {
    effectType,
    fighterId: params.fighterId,
    vehicleId: null,
    userId: fighter.ownerId!,
    fighterEquipmentId: params.targetEquipmentId,
    typeSpecificData,
    skipModifier: (statName) => isFirstPartiallyDeafened && statName === 'leadership',
  });
}
