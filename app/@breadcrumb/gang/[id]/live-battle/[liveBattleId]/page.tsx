import { eq } from "drizzle-orm";
import { BreadcrumbBar } from "@/components/breadcrumb-bar";
import { createClient } from "@/utils/supabase/server";
import { getUserIdFromClaims } from "@/utils/auth";
import { getAppDb } from "@/utils/db/client";
import { liveBattles } from "@/utils/db/schema";
import { getGangCore } from "@/app/lib/shared/gang-data";
import { isUuid } from "@/utils/uuid";

export default async function LiveBattleBreadcrumb({
  params,
}: {
  params: Promise<{ id: string; liveBattleId: string }>;
}) {
  const { id, liveBattleId } = await params;

  // Read over the direct connection, which doesn't check who is asking, so
  // confirm the user first. Every server action on the page renders this again.
  const userId = await getUserIdFromClaims(await createClient());
  const [gangData, liveBattle] = userId
    ? await Promise.all([
        getGangCore(id).catch(() => null),
        isUuid(liveBattleId)
          ? getAppDb().query.liveBattles.findFirst({ columns: { created_at: true }, where: eq(liveBattles.id, liveBattleId) }).catch(() => undefined)
          : undefined,
      ])
    : [null, undefined];

  return (
    <BreadcrumbBar
      items={[
        { label: gangData?.name || 'Gang', href: `/gang/${id}` },
        { label: `Live Battles - ${liveBattle?.created_at ? new Date(liveBattle.created_at).toISOString().slice(0, 10) : 'Live Battle'}` },
      ]}
    />
  );
}
