import { NextResponse } from "next/server";
import { asc, eq, inArray } from "drizzle-orm";
import { createClient } from "@/utils/supabase/server";
import { getUserIdFromClaims } from "@/utils/auth";
import { checkPermission } from "@/utils/user-permissions";
import { clientErrorMessage, getAppDb, withUserWrite, type AppTx } from "@/utils/db/client";
import { campaignTypeResources, campaignTypes, campaignTypeSideJobRewards, tradingPostTypes } from "@/utils/db/schema";
import { invalidateCampaignCatalogLists } from "@/utils/cache-tags";
import { isDiceAmount } from "@/utils/dice";
import { CAMPAIGN_PHASE_MAX_LENGTH } from "@/types/campaign";

/** A Side Job reward as the admin form sends it: the resource by name, null for credits. */
type SideJobRewardInput = { phase: string; resource_name: string | null; amount: string };

/** The signed-in admin's id, or null for anyone else. */
async function getAdminId() {
  const userId = await getUserIdFromClaims(await createClient());
  return userId && (await checkPermission(userId)).is_admin ? userId : null;
}

/** Trimmed phase names, or null for none; undefined when the value is not a list of names. */
function parsePhases(phases: unknown): string[] | null | undefined {
  if (phases === null) return null;
  if (!Array.isArray(phases) || phases.some((phase) => typeof phase !== 'string')) return undefined;
  const names = phases
    .map((phase: string) => phase.trim())
    .filter((name, index, all) => name && all.findIndex((other) => other.toLowerCase() === name.toLowerCase()) === index);
  if (names.some((name) => name.length > CAMPAIGN_PHASE_MAX_LENGTH)) return undefined;
  return names.length > 0 ? names : null;
}

const INVALID_PHASES = `phases must be a list of names of ${CAMPAIGN_PHASE_MAX_LENGTH} characters or less, or null`;

/** Trimmed rewards, or undefined when one names no phase of the list or is not dice notation. */
function parseSideJobRewards(rewards: unknown, phases: string[]): SideJobRewardInput[] | undefined {
  if (!Array.isArray(rewards)) return undefined;
  const parsed: SideJobRewardInput[] = [];
  for (const reward of rewards) {
    const phase = typeof reward?.phase === 'string' ? reward.phase.trim() : '';
    const resourceName = typeof reward?.resource_name === 'string' ? reward.resource_name.trim() || null : null;
    const amount = typeof reward?.amount === 'string' ? reward.amount.trim().toUpperCase().replace(/X/g, 'x') : '';
    if (!phases.includes(phase) || !isDiceAmount(amount)) return undefined;
    if (parsed.some((other) => other.phase === phase && other.resource_name === resourceName)) return undefined;
    parsed.push({ phase, resource_name: resourceName, amount });
  }
  return parsed;
}

const INVALID_SIDE_JOB_REWARDS =
  "side_job_rewards must name a phase of the campaign type once per resource, with an amount such as D3x10";

/** Whether any of these trading post ids is unknown. */
async function unknownTradingPosts(tradingPosts: string[]): Promise<boolean> {
  if (tradingPosts.length === 0) return false;
  const rows = await getAppDb()
    .select({ id: tradingPostTypes.id })
    .from(tradingPostTypes)
    .where(inArray(tradingPostTypes.id, tradingPosts));
  return rows.length !== new Set(tradingPosts).size;
}

/** Sets a campaign type's resources to these names, keeping the rows of names it already has. */
async function syncResources(tx: AppTx, campaignTypeId: string, resources: string[]) {
  const names = resources.map((resource) => resource.trim()).filter(Boolean);
  const existing = await tx
    .select({ id: campaignTypeResources.id, resource_name: campaignTypeResources.resource_name })
    .from(campaignTypeResources)
    .where(eq(campaignTypeResources.campaign_type_id, campaignTypeId));

  const toDelete = existing.filter((row) => !names.includes(row.resource_name)).map((row) => row.id);
  const toInsert = names.filter((name) => !existing.some((row) => row.resource_name === name));

  if (toDelete.length > 0) {
    await tx.delete(campaignTypeResources).where(inArray(campaignTypeResources.id, toDelete));
  }
  if (toInsert.length > 0) {
    await tx.insert(campaignTypeResources).values(toInsert.map((resource_name) => ({ campaign_type_id: campaignTypeId, resource_name })));
  }
}

/** Replaces a campaign type's Side Job rewards, naming each resource by its row after syncResources. */
async function replaceSideJobRewards(tx: AppTx, campaignTypeId: string, rewards: SideJobRewardInput[]) {
  await tx.delete(campaignTypeSideJobRewards).where(eq(campaignTypeSideJobRewards.campaign_type_id, campaignTypeId));
  if (rewards.length === 0) return;

  const resources = await tx
    .select({ id: campaignTypeResources.id, resource_name: campaignTypeResources.resource_name })
    .from(campaignTypeResources)
    .where(eq(campaignTypeResources.campaign_type_id, campaignTypeId));
  const values = rewards.map((reward) => {
    const resource = reward.resource_name ? resources.find((row) => row.resource_name === reward.resource_name) : null;
    if (reward.resource_name && !resource) throw new Error(`Side Job reward names an unknown resource: ${reward.resource_name}`);
    return { campaign_type_id: campaignTypeId, phase: reward.phase, campaign_type_resource_id: resource?.id ?? null, amount: reward.amount };
  });
  await tx.insert(campaignTypeSideJobRewards).values(values);
}

/** Campaign types with their resources and Side Job rewards, as the admin form reads them. */
function readCampaignTypes(id?: string) {
  return getAppDb().query.campaignTypes.findMany({
    columns: { id: true, campaign_type_name: true, image_url: true, trading_posts: true, phases: true, edition_id: true },
    where: id ? eq(campaignTypes.id, id) : undefined,
    orderBy: asc(campaignTypes.campaign_type_name),
    with: {
      campaign_type_resources: { columns: { id: true, resource_name: true } },
      side_job_rewards: {
        columns: { phase: true, amount: true },
        with: { resource: { columns: { resource_name: true } } },
      },
    },
  }).then((rows) => rows.map(({ side_job_rewards, ...campaignType }) => ({
    ...campaignType,
    side_job_rewards: side_job_rewards.map(({ resource, ...reward }) => ({ ...reward, resource_name: resource?.resource_name ?? null })),
  })));
}

export async function GET() {
  try {
    if (!await getAdminId()) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    return NextResponse.json(await readCampaignTypes());
  } catch (error) {
    console.error('Error fetching campaign types:', error);
    return NextResponse.json({ error: 'Failed to fetch campaign types' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const adminId = await getAdminId();
    if (!adminId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const { campaign_type_name, image_url, trading_posts, resources, edition_id } = body;

    if (!campaign_type_name?.trim()) {
      return NextResponse.json({ error: 'campaign_type_name is required' }, { status: 400 });
    }
    if (campaign_type_name.trim().length > 200) {
      return NextResponse.json({ error: 'campaign_type_name must be 200 characters or less' }, { status: 400 });
    }
    if (!edition_id) {
      return NextResponse.json({ error: 'edition_id is required' }, { status: 400 });
    }

    // Validate image_url format if provided
    if (image_url && image_url.trim()) {
      try {
        new URL(image_url.trim());
      } catch {
        return NextResponse.json({ error: 'image_url must be a valid URL' }, { status: 400 });
      }
    }

    const phases = parsePhases(body.phases ?? null);
    if (phases === undefined) {
      return NextResponse.json({ error: INVALID_PHASES }, { status: 400 });
    }

    const sideJobRewards = parseSideJobRewards(body.side_job_rewards ?? [], phases ?? []);
    if (sideJobRewards === undefined) {
      return NextResponse.json({ error: INVALID_SIDE_JOB_REWARDS }, { status: 400 });
    }

    if (trading_posts !== undefined && trading_posts !== null && !Array.isArray(trading_posts)) {
      return NextResponse.json({ error: 'trading_posts must be an array or null' }, { status: 400 });
    }
    if (Array.isArray(trading_posts) && await unknownTradingPosts(trading_posts)) {
      return NextResponse.json({ error: 'One or more trading_posts IDs are invalid' }, { status: 400 });
    }

    const campaignType = await withUserWrite(adminId, async (tx) => {
      const [created] = await tx.insert(campaignTypes).values({
        campaign_type_name: campaign_type_name.trim(),
        image_url: image_url?.trim() || null,
        trading_posts: trading_posts ?? null,
        phases,
        edition_id,
      }).returning();

      if (Array.isArray(resources)) await syncResources(tx, created.id, resources);
      await replaceSideJobRewards(tx, created.id, sideJobRewards);
      return created;
    });

    invalidateCampaignCatalogLists();
    return NextResponse.json(campaignType);
  } catch (error) {
    console.error('Error creating campaign type:', error);
    return NextResponse.json(
      { error: clientErrorMessage(error, 'Failed to create campaign type') },
      { status: 500 }
    );
  }
}

export async function PATCH(request: Request) {
  try {
    const adminId = await getAdminId();
    if (!adminId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const { id, campaign_type_name, image_url, trading_posts, resources, edition_id } = body;

    if (!id) {
      return NextResponse.json({ error: 'id is required' }, { status: 400 });
    }

    const updateData: Partial<typeof campaignTypes.$inferInsert> = {};
    if (campaign_type_name !== undefined) {
      const trimmedName = campaign_type_name.trim();
      if (trimmedName.length > 200) {
        return NextResponse.json({ error: 'campaign_type_name must be 200 characters or less' }, { status: 400 });
      }
      updateData.campaign_type_name = trimmedName;
    }
    if (image_url !== undefined) {
      const trimmedUrl = image_url?.trim() || null;
      if (trimmedUrl) {
        try {
          new URL(trimmedUrl);
        } catch {
          return NextResponse.json({ error: 'image_url must be a valid URL' }, { status: 400 });
        }
      }
      updateData.image_url = trimmedUrl;
    }
    if (trading_posts !== undefined) {
      if (trading_posts !== null && !Array.isArray(trading_posts)) {
        return NextResponse.json({ error: 'trading_posts must be an array or null' }, { status: 400 });
      }
      if (Array.isArray(trading_posts) && await unknownTradingPosts(trading_posts)) {
        return NextResponse.json({ error: 'One or more trading_posts IDs are invalid' }, { status: 400 });
      }
      updateData.trading_posts = trading_posts;
    }
    if (body.phases !== undefined) {
      const phases = parsePhases(body.phases);
      if (phases === undefined) {
        return NextResponse.json({ error: INVALID_PHASES }, { status: 400 });
      }
      updateData.phases = phases;
    }
    if (edition_id) {
      updateData.edition_id = edition_id;
    }

    // Rewards are checked against the phases the type has after this save.
    let sideJobRewards: SideJobRewardInput[] | undefined;
    if (body.side_job_rewards !== undefined) {
      const phases = updateData.phases !== undefined
        ? updateData.phases
        : (await getAppDb().query.campaignTypes.findFirst({ columns: { phases: true }, where: eq(campaignTypes.id, id) }))?.phases;
      sideJobRewards = parseSideJobRewards(body.side_job_rewards, phases ?? []);
      if (sideJobRewards === undefined) {
        return NextResponse.json({ error: INVALID_SIDE_JOB_REWARDS }, { status: 400 });
      }
    }

    if (Object.keys(updateData).length === 0 && resources === undefined && sideJobRewards === undefined) {
      return NextResponse.json({ error: 'No fields to update' }, { status: 400 });
    }

    await withUserWrite(adminId, async (tx) => {
      if (Object.keys(updateData).length > 0) {
        await tx.update(campaignTypes).set(updateData).where(eq(campaignTypes.id, id));
      }
      if (Array.isArray(resources)) await syncResources(tx, id, resources);

      if (sideJobRewards) await replaceSideJobRewards(tx, id, sideJobRewards);
    });

    const [updatedCampaignType] = await readCampaignTypes(id);
    invalidateCampaignCatalogLists();
    return NextResponse.json(updatedCampaignType);
  } catch (error) {
    console.error('Error updating campaign type:', error);
    return NextResponse.json(
      { error: clientErrorMessage(error, 'Failed to update campaign type') },
      { status: 500 }
    );
  }
}
