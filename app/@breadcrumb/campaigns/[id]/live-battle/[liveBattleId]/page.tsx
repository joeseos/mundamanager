import { BreadcrumbBar } from "@/components/breadcrumb-bar";
import { createClient } from "@/utils/supabase/server";
import { getUserIdFromClaims } from "@/utils/auth";
import { getLiveBattleCached } from "@/app/lib/live-battles/get-live-battle-data";

export default async function CampaignLiveBattleBreadcrumb({
  params,
}: {
  params: Promise<{ id: string; liveBattleId: string }>;
}) {
  const { id, liveBattleId } = await params;

  // Read over the direct connection, which doesn't check who is asking, so
  // confirm the user first. Reads the page's cached entry, which also has the campaign name.
  const userId = await getUserIdFromClaims(await createClient());
  const liveBattle = userId ? await getLiveBattleCached(liveBattleId).catch(() => null) : null;

  return (
    <BreadcrumbBar
      items={[
        { label: 'Campaigns', href: '/?tab=campaigns' },
        { label: liveBattle?.campaign_name || 'Campaign', href: `/campaigns/${id}` },
        { label: `Live Battles - ${liveBattle?.created_at ? new Date(liveBattle.created_at).toISOString().slice(0, 10) : 'Live Battle'}` },
      ]}
    />
  );
}
