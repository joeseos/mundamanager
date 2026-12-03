import { NextResponse } from 'next/server';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { unionAll, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { createClient } from '@/utils/supabase/server';
import { getUserIdFromClaims } from '@/utils/auth';
import { getAppDb } from '@/utils/db/client';
import {
  campaignGangs,
  customShared,
  customSkills,
  customSkillTypes,
  fighterEffectTypes,
  fighterSkillAccessOverride,
  fighterSkills,
  fighterTypeSkillAccess,
  skills,
  skillTypes,
} from '@/utils/db/schema';
import { getFighterBasic } from '@/app/lib/shared/fighter-data';
import { getGangCore } from '@/app/lib/shared/gang-data';
import { checkPermissionCached } from '@/utils/user-permissions';
import { getEditionIdBySlug } from '@/utils/editions';
import { hasCumulativeXp } from '@/types/edition';
import type { SkillAccess, SkillInSet } from '@/components/fighter/edit-fighter/skill-access-modal';

// What a skill costs to take as an Advancement. A Legendary Name has its own two.
const LEGENDARY_NAME_ACQUISITION_TYPES = [
  { type_id: 'selected', name: 'Selected', xp_cost: 6, credit_cost: 5 },
  { type_id: 'random', name: 'Random', xp_cost: 3, credit_cost: 5 },
];
const SKILL_ACQUISITION_TYPES = [
  { type_id: 'primary_selected', name: 'Selected Primary', xp_cost: 9, credit_cost: 20 },
  { type_id: 'primary_random', name: 'Random Primary', xp_cost: 6, credit_cost: 20 },
  { type_id: 'secondary_selected', name: 'Selected Secondary', xp_cost: 12, credit_cost: 35 },
  { type_id: 'secondary_random', name: 'Random Secondary', xp_cost: 9, credit_cost: 35 },
  { type_id: 'any_random', name: 'Random Any', xp_cost: 15, credit_cost: 50 },
];
// N23: these subtypes buy skills off the table above. Gangers and Exotic Beasts buy
// at flat cost off their own table. A rank-based edition has no such split.
const ADVANCEMENT_TABLE_SUBTYPES = ['Leader', 'Champion', 'Juve', 'Specialist', 'Crew', 'Prospect', 'Brute', 'Exotic Beast Specialist'];

const norm = (name: string) => name.trim().toLowerCase();

/**
 * GET /api/fighters/[id]/available-skills
 * What the Add Skill and Advancement modals need, in one request: the fighter's
 * skill sets (`skill_types`), its access to each (`skill_access`), and every skill
 * it could take with costs and acquisition types (`skills`).
 *
 * ?previewFighterTypeId=… returns `skill_access` as it would be after promotion to
 * that type, and with &skillTypeId=… also that set's standard skills.
 */
export async function GET(
  request: Request,
  props: { params: Promise<{ id: string }> }
) {
  const { id: fighterId } = await props.params;
  const { searchParams } = new URL(request.url);
  const previewFighterTypeId = searchParams.get('previewFighterTypeId');
  const previewSkillTypeId = searchParams.get('skillTypeId');

  try {
    const userId = await getUserIdFromClaims(await createClient());
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Cached rows the fighter page has just read
    const fighter = await getFighterBasic(fighterId);
    const gang = fighter?.gang_id ? await getGangCore(fighter.gang_id) : null;
    if (!fighter || !gang) {
      return NextResponse.json({ error: 'Fighter not found' }, { status: 404 });
    }
    const permissions = await checkPermissionCached(userId, gang.id, gang.user_id);
    if (!permissions.canEdit) {
      return NextResponse.json({ error: 'Access denied' }, { status: 403 });
    }
    const editionId = gang.edition_slug ? await getEditionIdBySlug(gang.edition_slug) : null;
    if (!editionId) {
      throw new Error(`Gang ${gang.id} has no known edition`);
    }

    const db = getAppDb();
    const originId = gang.gang_origin_id ?? null;
    const typeFilter = previewFighterTypeId
      ? eq(fighterTypeSkillAccess.fighter_type_id, previewFighterTypeId)
      : fighter.custom_fighter_type_id
        ? eq(fighterTypeSkillAccess.custom_fighter_type_id, fighter.custom_fighter_type_id)
        : // a fighter with no type (68 on prod) matches no rows
        eq(fighterTypeSkillAccess.fighter_type_id, fighter.fighter_type_id as string);

    const [standardSkillTypes, defaults, overrides] = await Promise.all([
      db.select({ id: skillTypes.id, name: skillTypes.name })
        .from(skillTypes)
        .where(eq(skillTypes.edition_id, editionId)),
      db.select({
        skill_type_id: sql<string>`coalesce(${fighterTypeSkillAccess.skill_type_id}, ${fighterTypeSkillAccess.custom_skill_type_id})`,
        access_level: fighterTypeSkillAccess.access_level,
        skill_type_name: sql<string>`coalesce(${skillTypes.name}, ${customSkillTypes.name}, 'Unknown')`,
      })
        .from(fighterTypeSkillAccess)
        .leftJoin(skillTypes, eq(skillTypes.id, fighterTypeSkillAccess.skill_type_id))
        .leftJoin(customSkillTypes, eq(customSkillTypes.id, fighterTypeSkillAccess.custom_skill_type_id))
        .where(typeFilter),
      db.select({
        skill_type_id: sql<string>`coalesce(${fighterSkillAccessOverride.skill_type_id}, ${fighterSkillAccessOverride.custom_skill_type_id})`,
        access_level: fighterSkillAccessOverride.access_level,
        skill_type_name: sql<string>`coalesce(${skillTypes.name}, ${customSkillTypes.name}, 'Unknown')`,
      })
        .from(fighterSkillAccessOverride)
        .leftJoin(skillTypes, eq(skillTypes.id, fighterSkillAccessOverride.skill_type_id))
        .leftJoin(customSkillTypes, eq(customSkillTypes.id, fighterSkillAccessOverride.custom_skill_type_id))
        .where(eq(fighterSkillAccessOverride.fighter_id, fighterId)),
    ]);

    // The type's access, the fighter's overrides over it (UI shows
    // override_access_level ?? access_level), and Primary in the skill set named
    // after the gang's Origin (e.g. "Trocken Mining Clan").
    const overrideBySet = new Map(overrides.map((o) => [o.skill_type_id, o.access_level]));
    const skillAccess: SkillAccess[] = defaults.map((d) => ({
      ...d,
      override_access_level: overrideBySet.get(d.skill_type_id) ?? null,
    }));
    const defaultSetIds = new Set(defaults.map((d) => d.skill_type_id));
    for (const o of overrides) {
      if (!defaultSetIds.has(o.skill_type_id)) {
        skillAccess.push({ ...o, access_level: null, override_access_level: o.access_level });
      }
    }
    const originName = gang.gang_origin?.origin_name;
    const originSet = originName ? standardSkillTypes.find((t) => norm(t.name) === norm(originName)) : undefined;
    if (originSet) {
      const existing = skillAccess.find((a) => a.skill_type_id === originSet.id);
      if (existing) existing.access_level = 'primary';
      else skillAccess.push({ skill_type_id: originSet.id, access_level: 'primary', override_access_level: null, skill_type_name: originSet.name });
    }

    const isVehicle = fighter.is_vehicle;
    const isWalker = isVehicle && fighter.fighter_subtypes.includes('Walker');
    // A skill with no usable_by is unrestricted
    const isUsable = (usableBy: string[] | null) =>
      !usableBy ||
      (!isVehicle && usableBy.includes('fighter')) ||
      (isVehicle && usableBy.includes('vehicle')) ||
      (isWalker && usableBy.includes('walker'));
    const owned = (column: AnyPgColumn, skillId: AnyPgColumn) =>
      sql<boolean>`exists (select 1 from ${fighterSkills} where ${fighterSkills.fighter_id} = ${fighterId} and ${column} = ${skillId})`;
    const fromOrigin = or(isNull(skills.gang_origin_id), originId ? eq(skills.gang_origin_id, originId) : undefined);

    if (previewFighterTypeId) {
      if (!previewSkillTypeId) {
        return NextResponse.json({ skill_access: skillAccess });
      }
      const setSkills = await db.select({
        skill_id: skills.id,
        skill_name: skills.name,
        skill_type_id: skills.skill_type_id,
        usable_by: skills.usable_by,
        owned: owned(fighterSkills.skill_id, skills.id),
      })
        .from(skills)
        .where(and(eq(skills.skill_type_id, previewSkillTypeId), fromOrigin));
      return NextResponse.json({
        skill_access: skillAccess,
        skills: setSkills.map((s): SkillInSet => ({
          skill_id: s.skill_id,
          skill_name: s.skill_name ?? 'Unknown',
          skill_type_id: s.skill_type_id as string,
          available: !s.owned,
          usable_by: s.usable_by,
          usable: isUsable(s.usable_by),
        })),
      });
    }

    // Custom skills and sets the user owns, or that are shared to a campaign the gang is in
    const gangCampaigns = db.select({ id: campaignGangs.campaign_id }).from(campaignGangs)
      .where(eq(campaignGangs.gang_id, gang.id));
    const sharedSkillIds = db.select({ id: customShared.custom_skill_id }).from(customShared)
      .where(inArray(customShared.campaign_id, gangCampaigns));
    const sharedFighterTypeIds = db.select({ id: customShared.custom_fighter_type_id }).from(customShared)
      .where(inArray(customShared.campaign_id, gangCampaigns));

    // The credit cost the effect a skill brings may carry (12 rows today), read in one pass
    const skillCosts = db.select({
      skill_id: sql<string>`${fighterEffectTypes.type_specific_data} ->> 'skill_id'`.as('skill_id'),
      cost: sql<number>`max((${fighterEffectTypes.type_specific_data} ->> 'cost')::int)`.as('cost'),
    }).from(fighterEffectTypes)
      .where(sql`${fighterEffectTypes.type_specific_data} ->> 'skill_id' is not null`)
      .groupBy(sql`1`).as('skill_costs');

    const [customSets, skillRows] = await Promise.all([
      db.select({ id: customSkillTypes.id, name: customSkillTypes.name })
        .from(customSkillTypes)
        .where(and(
          eq(customSkillTypes.edition_id, editionId),
          or(
            eq(customSkillTypes.user_id, userId),
            inArray(customSkillTypes.id, db.select({ id: customSkills.custom_skill_type_id }).from(customSkills)
              .where(inArray(customSkills.id, sharedSkillIds))),
            // Sets that shared custom fighter types have access to
            inArray(customSkillTypes.id, db.select({ id: fighterTypeSkillAccess.custom_skill_type_id }).from(fighterTypeSkillAccess)
              .where(inArray(fighterTypeSkillAccess.custom_fighter_type_id, sharedFighterTypeIds))),
          ),
        )),
      unionAll(
        db.select({
          skill_id: skills.id,
          // A union's ORDER BY sees the first select's column names
          skill_name: sql<string | null>`${skills.name}`.as('skill_name'),
          is_custom: sql<boolean>`false`.as('is_custom'),
          skill_type_id: sql<string>`${skills.skill_type_id}`.as('skill_type_id'),
          skill_type_name: sql<string>`${skillTypes.name}`.as('skill_type_name'),
          legendary_name: sql<boolean>`${skillTypes.legendary_name}`.as('legendary_name'),
          usable_by: skills.usable_by,
          owned: owned(fighterSkills.skill_id, skills.id).as('owned'),
          cost: sql<number>`coalesce(${skillCosts.cost}, 0)`.as('cost'),
        })
          .from(skills)
          .innerJoin(skillTypes, eq(skillTypes.id, skills.skill_type_id))
          .leftJoin(skillCosts, sql`${skillCosts.skill_id} = ${skills.id}::text`)
          .where(and(eq(skillTypes.edition_id, editionId), fromOrigin)),
        db.select({
          skill_id: customSkills.id,
          skill_name: customSkills.skill_name,
          is_custom: sql<boolean>`true`.as('is_custom'),
          skill_type_id: sql<string>`coalesce(${customSkills.skill_type_id}, ${customSkills.custom_skill_type_id})`.as('skill_type_id'),
          skill_type_name: sql<string>`coalesce(${skillTypes.name}, ${customSkillTypes.name})`.as('skill_type_name'),
          legendary_name: sql<boolean>`coalesce(${skillTypes.legendary_name}, false)`.as('legendary_name'),
          usable_by: sql<string[] | null>`null::text[]`.as('usable_by'),
          owned: owned(fighterSkills.custom_skill_id, customSkills.id).as('owned'),
          cost: sql<number>`0`.as('cost'),
        })
          .from(customSkills)
          .leftJoin(skillTypes, eq(skillTypes.id, customSkills.skill_type_id))
          .leftJoin(customSkillTypes, eq(customSkillTypes.id, customSkills.custom_skill_type_id))
          .where(and(
            or(eq(skillTypes.edition_id, editionId), eq(customSkillTypes.edition_id, editionId)),
            or(eq(customSkills.user_id, userId), inArray(customSkills.id, sharedSkillIds)),
          )),
      ).orderBy(sql`skill_type_name`, sql`skill_name`),
    ]);

    // Only an override can deny a set (fighter_type_skill_access has no 'denied')
    const deniedSets = new Set(overrides.filter((o) => o.access_level === 'denied').map((o) => o.skill_type_id));
    const acquisitionTypes =
      hasCumulativeXp(gang.edition_slug) || fighter.fighter_subtypes.some((s) => ADVANCEMENT_TABLE_SUBTYPES.includes(s))
        ? SKILL_ACQUISITION_TYPES
        : [];

    return NextResponse.json({
      skill_types: [
        ...standardSkillTypes.map((t) => ({ ...t, is_custom: false })),
        ...customSets.map((t) => ({ ...t, is_custom: true })),
      ],
      skill_access: skillAccess,
      skills: skillRows
        .filter((s) => !deniedSets.has(s.skill_type_id))
        .map(({ owned: isOwned, legendary_name, skill_type_name, ...s }) => ({
          ...s,
          available: !isOwned,
          usable: isUsable(s.usable_by),
          available_acquisition_types: legendary_name ? LEGENDARY_NAME_ACQUISITION_TYPES : acquisitionTypes,
        })),
    });
  } catch (error) {
    console.error('Error in GET /api/fighters/[id]/available-skills:', error);
    return NextResponse.json({ error: 'Failed to fetch skills' }, { status: 500 });
  }
}
