import { NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { createClient } from '@/utils/supabase/server';
import { getUserIdFromClaims } from '@/utils/auth';
import { getAppDb } from '@/utils/db/client';
import { customSkillTypes, skillTypes } from '@/utils/db/schema';
import { getEditionIdBySlug } from '@/utils/editions';

/**
 * GET /api/skill-types?edition_slug=…
 * The edition's skill sets and the user's own custom ones, flagged with is_custom.
 * A fighter's sets (with campaign-shared customs) come from
 * /api/fighters/[id]/available-skills.
 */
export async function GET(request: Request) {
  try {
    const userId = await getUserIdFromClaims(await createClient());
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const editionSlug = new URL(request.url).searchParams.get('edition_slug');
    const editionId = editionSlug ? await getEditionIdBySlug(editionSlug) : null;
    if (!editionId) {
      return NextResponse.json({ error: `Unknown edition '${editionSlug}'` }, { status: 400 });
    }

    const db = getAppDb();
    const [standard, custom] = await Promise.all([
      db.select({ id: skillTypes.id, name: skillTypes.name })
        .from(skillTypes)
        .where(eq(skillTypes.edition_id, editionId)),
      db.select({ id: customSkillTypes.id, name: customSkillTypes.name })
        .from(customSkillTypes)
        .where(and(eq(customSkillTypes.user_id, userId), eq(customSkillTypes.edition_id, editionId))),
    ]);

    return NextResponse.json([
      ...standard.map((t) => ({ ...t, is_custom: false })),
      ...custom.map((t) => ({ ...t, is_custom: true })),
    ]);
  } catch (error) {
    console.error('Error in GET /api/skill-types:', error);
    return NextResponse.json({ error: 'Failed to fetch skill sets' }, { status: 500 });
  }
}
