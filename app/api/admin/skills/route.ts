import { NextResponse } from 'next/server'
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { createClient } from "@/utils/supabase/server";
import { checkAdmin, getUserIdFromClaims } from "@/utils/auth";
import { getAppDb, withUserWrite, type AppTx } from "@/utils/db/client";
import { fighterEffectTypeModifiers, fighterEffectTypes, skills, skillTypes } from "@/utils/db/schema";
import type { FighterEffectType } from "@/types/fighter-effect";

/** The signed-in admin's id, or null for anyone else. */
async function getAdminId() {
  const supabase = await createClient();
  const userId = await getUserIdFromClaims(supabase);
  return userId && await checkAdmin(supabase, { id: userId }) ? userId : null;
}

const effectOf = (skillId: string) => eq(sql`${fighterEffectTypes.type_specific_data}->>'skill_id'`, skillId);

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');
  const skillTypeId = searchParams.get('skill_type_id');
  const editionId = searchParams.get('edition_id');

  try {
    if (!await getAdminId()) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const db = getAppDb();

    // One skill with everything the skill form edits
    if (id) {
      const [[skill], effects] = await Promise.all([
        db.select({
          name: skills.name,
          gang_origin_id: skills.gang_origin_id,
          grants_equipment: skills.grants_equipment,
          usable_by: skills.usable_by,
        })
          .from(skills)
          .where(eq(skills.id, id)),
        db.query.fighterEffectTypes.findMany({
          where: effectOf(id),
          orderBy: asc(fighterEffectTypes.sort_order),
          with: { fighter_effect_type_modifiers: true },
        }),
      ]);
      if (!skill) {
        return NextResponse.json({ error: 'Skill not found' }, { status: 404 });
      }

      return NextResponse.json({
        ...skill,
        effects: effects.map(({ fighter_effect_type_modifiers: modifiers, ...effect }) => ({ ...effect, modifiers })),
      });
    }

    // Skills get their edition from their skill set
    const list = await db.select({
      id: skills.id,
      skill_name: skills.name,
      skill_type_id: skills.skill_type_id,
      gang_origin_id: skills.gang_origin_id,
      usable_by: skills.usable_by,
    })
      .from(skills)
      .innerJoin(skillTypes, eq(skillTypes.id, skills.skill_type_id))
      .where(and(
        skillTypeId ? eq(skills.skill_type_id, skillTypeId) : undefined,
        editionId ? eq(skillTypes.edition_id, editionId) : undefined,
      ))
      .orderBy(asc(skills.name));

    return NextResponse.json(skillTypeId ? { skills: list } : list);
  } catch (error) {
    console.error('Error fetching skills:', error);
    return NextResponse.json({ error: 'Failed to fetch skills' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  return saveSkill(request, null);
}

export async function PATCH(request: Request) {
  const id = new URL(request.url).searchParams.get('id');
  if (!id) {
    return NextResponse.json({ error: 'Skill ID is required' }, { status: 400 });
  }
  return saveSkill(request, id);
}

/**
 * Add and Edit Skill share one form, so they share one save: the skill is
 * inserted or updated and its effects are saved, all or nothing.
 */
async function saveSkill(request: Request, existingId: string | null) {
  try {
    const adminId = await getAdminId();
    if (!adminId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();

    const skillRow = {
      name: body.name.trim(),
      skill_type_id: body.skill_type_id,
      gang_origin_id: body.gang_origin_id,
      grants_equipment: body.grants_equipment,
      usable_by: body.usable_by,
    };

    await withUserWrite(adminId, async (tx) => {
      const [saved] = existingId
        ? await tx.update(skills).set(skillRow).where(eq(skills.id, existingId)).returning({ id: skills.id })
        : await tx.insert(skills).values(skillRow).returning({ id: skills.id });
      if (!saved) throw new Error('Skill not found');

      if (body.removed_effect_ids.length > 0) {
        await tx.delete(fighterEffectTypes).where(inArray(fighterEffectTypes.id, body.removed_effect_ids));
      }
      for (const effect of body.effects) {
        await saveEffect(tx, saved.id, body.edition_id, effect);
      }
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error saving skill:', error);
    return NextResponse.json({ error: 'Failed to save skill' }, { status: 500 });
  }
}

/**
 * A stored effect is updated in place, never deleted and inserted again: the effects
 * fighters already carry point at its row and are deleted along with it.
 */
async function saveEffect(tx: AppTx, skillId: string, editionId: string, effect: FighterEffectType) {
  const effectRow = {
    effect_name: effect.effect_name,
    fighter_effect_category_id: effect.fighter_effect_category_id,
    type_specific_data: { ...effect.type_specific_data, skill_id: skillId },
    sort_order: effect.sort_order,
    edition_id: editionId,
  };

  let effectId = effect.id;
  // The form gives an effect it adds a temp- id
  if (effectId.startsWith('temp-')) {
    [{ id: effectId }] = await tx.insert(fighterEffectTypes).values(effectRow).returning({ id: fighterEffectTypes.id });
  } else {
    await tx.update(fighterEffectTypes).set(effectRow).where(eq(fighterEffectTypes.id, effectId));
    await tx.delete(fighterEffectTypeModifiers).where(eq(fighterEffectTypeModifiers.fighter_effect_type_id, effectId));
  }

  if (effect.modifiers.length > 0) {
    await tx.insert(fighterEffectTypeModifiers).values(effect.modifiers.map(modifier => ({
      fighter_effect_type_id: effectId,
      stat_name: modifier.stat_name,
      default_numeric_value: modifier.default_numeric_value,
      operation: modifier.operation,
    })));
  }
}

export async function DELETE(request: Request) {
  try {
    const adminId = await getAdminId();
    if (!adminId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await request.json();
    if (!id) {
      return NextResponse.json({ error: 'Skill ID is required' }, { status: 400 });
    }

    await withUserWrite(adminId, async (tx) => {
      await tx.delete(skills).where(eq(skills.id, id));
      // Nothing in the database ties these to the skill
      await tx.delete(fighterEffectTypes).where(effectOf(id));
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error deleting skill:', error);
    return NextResponse.json({ error: 'Failed to delete skill' }, { status: 500 });
  }
}
