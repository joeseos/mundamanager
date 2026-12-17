import { createClient } from "@/utils/supabase/server";
import { NextResponse } from "next/server";
import { fetchLiveBattleDirect } from "@/app/lib/live-battles/get-live-battle-data";
import { getUserIdFromClaims } from "@/utils/auth";

/**
 * GET /api/live-battles/[id]
 * The live battle, read fresh (not from the data cache) for the battle page's
 * refetch after a realtime change.
 */
export async function GET(
  request: Request,
  props: { params: Promise<{ id: string }> }
) {
  const { id } = await props.params;
  const supabase = await createClient();

  try {
    // The battle is read over the direct connection, which doesn't check who
    // is asking, so confirm the user first
    if (!await getUserIdFromClaims(supabase)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const liveBattle = await fetchLiveBattleDirect(id);
    if (!liveBattle) {
      return NextResponse.json({ error: 'Live battle not found' }, { status: 404 });
    }
    return NextResponse.json(liveBattle);
  } catch (error) {
    console.error('Error fetching live battle:', error);
    return NextResponse.json({ error: 'Failed to fetch live battle' }, { status: 500 });
  }
}
