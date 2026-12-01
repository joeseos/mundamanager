import { BreadcrumbBar } from "@/components/breadcrumb-bar";
import { createClient } from "@/utils/supabase/server";
import { getUserIdFromClaims } from "@/utils/auth";
import { getGangCore } from "@/app/lib/shared/gang-data";
import { getLiveBattleCached } from "@/app/lib/live-battles/get-live-battle-data";

export default async function LiveBattleBreadcrumb({
  params,
}: {
  params: Promise<{ id: string; liveBattleId: string }>;
}) {
  const { id, liveBattleId } = await params;

  // Read over the direct connection, which doesn't check who is asking, so
  // confirm the user first. Reads the pages' cached entries instead of new queries.
  const userId = await getUserIdFromClaims(await createClient());
  const [gangData, liveBattle] = userId
    ? await Promise.all([getGangCore(id).catch(() => null), getLiveBattleCached(liveBattleId).catch(() => null)])
    : [null, null];

  return (
    <BreadcrumbBar
      items={[
        { label: gangData?.name || 'Gang', href: `/gang/${id}` },
        { label: `Live Battles - ${liveBattle?.created_at ? new Date(liveBattle.created_at).toISOString().slice(0, 10) : 'Live Battle'}` },
      ]}
    />
  );
}
