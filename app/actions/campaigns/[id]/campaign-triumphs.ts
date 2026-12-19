'use server';

import { and, eq, sql } from 'drizzle-orm';
import { invalidateCampaignCustomTriumphs } from '@/utils/cache-tags';
import { createClient } from '@/utils/supabase/server';
import { getAuthenticatedUser } from '@/utils/auth';
import { clientErrorMessage, withUserWrite } from '@/utils/db/client';
import { campaignCustomTriumphs } from '@/utils/db/schema';
import {
  isTriumphMeasurement,
  type CampaignCustomTriumph,
  type TriumphMeasurement,
} from '@/utils/campaigns/triumph-measurements';

type TriumphResult =
  | { success: true; data: CampaignCustomTriumph }
  | { success: false; error: string };

interface SaveCampaignTriumphParams {
  campaignId: string;
  triumph: string;
  measurement: TriumphMeasurement;
}

const RETURNED = {
  id: campaignCustomTriumphs.id,
  triumph: campaignCustomTriumphs.triumph,
  measurement: campaignCustomTriumphs.measurement,
};

function validate(params: SaveCampaignTriumphParams): string | null {
  const name = typeof params.triumph === 'string' ? params.triumph.trim() : '';
  if (!name) return 'Triumph name is required';
  if (name.length > 100) return 'Triumph name must be 100 characters or less';
  if (!isTriumphMeasurement(params.measurement)) return 'Pick what the triumph measures';
  return null;
}

/**
 * Create a custom triumph for a campaign. RLS limits it to the campaign's
 * owners and arbitrators (and admins).
 */
export async function createCampaignTriumph(params: SaveCampaignTriumphParams): Promise<TriumphResult> {
  const invalid = validate(params);
  if (invalid) return { success: false, error: invalid };

  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const [row] = await withUserWrite(user.id, (tx) =>
      tx
        .insert(campaignCustomTriumphs)
        .values({
          campaign_id: params.campaignId,
          triumph: params.triumph.trim(),
          measurement: params.measurement,
        })
        .returning(RETURNED)
    );

    invalidateCampaignCustomTriumphs(params.campaignId);
    return { success: true, data: row };
  } catch (error) {
    console.error('Error creating campaign triumph:', error);
    return { success: false, error: clientErrorMessage(error, 'Failed to add triumph') };
  }
}

/**
 * Rename a custom triumph or change what it measures
 */
export async function updateCampaignTriumph(
  params: SaveCampaignTriumphParams & { triumphId: string }
): Promise<TriumphResult> {
  const invalid = validate(params);
  if (invalid) return { success: false, error: invalid };

  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    // A triumph the user may not edit matches no row, the same as a missing one
    const [row] = await withUserWrite(user.id, (tx) =>
      tx
        .update(campaignCustomTriumphs)
        .set({
          triumph: params.triumph.trim(),
          measurement: params.measurement,
          updated_at: sql`now()`,
        })
        .where(and(
          eq(campaignCustomTriumphs.id, params.triumphId),
          eq(campaignCustomTriumphs.campaign_id, params.campaignId)
        ))
        .returning(RETURNED)
    );

    if (!row) return { success: false, error: 'Triumph not found' };

    invalidateCampaignCustomTriumphs(params.campaignId);
    return { success: true, data: row };
  } catch (error) {
    console.error('Error updating campaign triumph:', error);
    return { success: false, error: clientErrorMessage(error, 'Failed to update triumph') };
  }
}

export async function deleteCampaignTriumph(params: {
  campaignId: string;
  triumphId: string;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const deleted = await withUserWrite(user.id, (tx) =>
      tx
        .delete(campaignCustomTriumphs)
        .where(and(
          eq(campaignCustomTriumphs.id, params.triumphId),
          eq(campaignCustomTriumphs.campaign_id, params.campaignId)
        ))
        .returning({ id: campaignCustomTriumphs.id })
    );

    if (deleted.length === 0) return { success: false, error: 'Triumph not found' };

    invalidateCampaignCustomTriumphs(params.campaignId);
    return { success: true };
  } catch (error) {
    console.error('Error deleting campaign triumph:', error);
    return { success: false, error: clientErrorMessage(error, 'Failed to delete triumph') };
  }
}
