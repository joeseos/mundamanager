'use server'

import { invalidateGang, invalidateGangOverview, invalidateGangCampaignMembership, invalidateGangFinancials, invalidateCampaignResources, invalidateUser } from '@/utils/cache-tags';
import { createClient } from "@/utils/supabase/server";

import { updateGangFinancials } from '@/utils/gang-rating-and-wealth';
import { getAuthenticatedUser } from '@/utils/auth';
import { isUuidArray } from '@/utils/uuid';
import { logGangResourceChanges } from './logs/gang-resource-logs';
import { createGangLog } from './logs/gang-logs';
import { gangEditionSlug, hasTradePoints } from '@/types/edition';
import { sanitizeResourceReason } from '@/utils/sanitize-resource-reason';

interface UpdateGangParams {
  gang_id: string;
  campaign_gang_id?: string; // Required for resource updates
  name?: string;
  credits?: number;
  credits_operation?: 'add' | 'subtract';
  credits_reason?: string;
  alignment?: string;
  gang_colour?: string;
  alliance_id?: string | null;
  gang_affiliation_id?: string | null;
  gang_origin_id?: string | null;
  reputation?: number;
  reputation_operation?: 'add' | 'subtract';
  reputation_reason?: string;
  trade_points?: number;
  trade_points_operation?: 'add' | 'subtract';
  trade_points_reason?: string;
  // Dynamic resources - array of updates for campaign_gang_resources
  resources?: Array<{
    resource_id: string;
    resource_name: string;
    is_custom: boolean;
    quantity_delta: number;
    reason?: string;
  }>;
  gang_subtypes?: string[];
  note?: string;
  note_backstory?: string;
  note_private?: string;
  hidden?: boolean;
}

interface UpdateGangResult {
  success: boolean;
  data?: {
    gang_id: string;
    name: string;
    credits: number;
    rating: number;
    wealth: number;
    reputation: number;
    trade_points: number;
    alignment: string;
    alliance_id: string | null;
    alliance_name?: string;
    gang_affiliation_id: string | null;
    gang_affiliation_name?: string;
    gang_origin_id: string | null;
    gang_origin_name?: string;
    gang_colour: string;
    last_updated: string;
    note_private_updated_at?: string;
    gang_subtypes: Array<{id: string, subtype: string}>;
    resources?: Array<{
      resource_id: string;
      resource_name: string;
      quantity: number;
      is_custom: boolean;
    }>;
    failedResources?: Array<{
      resource_name: string;
      error: string;
    }>;
  };
  error?: string;
}

export async function updateGang(params: UpdateGangParams): Promise<UpdateGangResult> {
  try {
    const supabase = await createClient();
    
    // Ensure the caller is authenticated (RLS handles write permissions)
    await getAuthenticatedUser(supabase);

    if (params.gang_subtypes !== undefined && !isUuidArray(params.gang_subtypes)) {
      return { success: false, error: 'Invalid gang subtypes' };
    }

    // Get gang information (RLS will handle permissions)
    const { data: gang, error: gangError } = await supabase
      .from('gangs')
      .select(`
        id, user_id, name, credits, reputation, trade_points, rating, wealth, alliance_id,
        gang_types!gang_type_id ( editions:edition_id ( slug ) ),
        custom_gang_types!custom_gang_type_id ( editions:edition_id ( slug ) )
      `)
      .eq('id', params.gang_id)
      .single();

    if (gangError || !gang) {
      throw new Error('Gang not found');
    }

    // Prepare update object
    const updates: any = {
      last_updated: new Date().toISOString()
    };

    // Track what changed for cache invalidation
    let creditsChanged = false;

    // Add name if provided
    if (params.name !== undefined) {
      updates.name = params.name.trimEnd();
    }

    // Add notes if provided
    if (params.note !== undefined) {
      updates.note = params.note;
    }

    if (params.note_backstory !== undefined) {
      updates.note_backstory = params.note_backstory;
    }

    if (params.note_private !== undefined) {
      updates.note_private = params.note_private;
      updates.note_private_updated_at = updates.last_updated;
    }

    // Add alignment if provided
    if (params.alignment !== undefined) {
      if (!['Law Abiding', 'Outlaw'].includes(params.alignment)) {
        throw new Error("Invalid alignment value. Must be 'Law Abiding' or 'Outlaw'");
      }
      updates.alignment = params.alignment;
    }

    // Add gang_colour if provided
    if (params.gang_colour !== undefined) {
      updates.gang_colour = params.gang_colour;
    }

    // Add alliance_id if provided
    if (params.alliance_id !== undefined) {
      updates.alliance_id = params.alliance_id;
    }

    // Add gang_affiliation_id if provided
    if (params.gang_affiliation_id !== undefined) {
      updates.gang_affiliation_id = params.gang_affiliation_id;
    }

    // Add gang_origin_id if provided
    if (params.gang_origin_id !== undefined) {
      updates.gang_origin_id = params.gang_origin_id;
    }

    // Add hidden if provided
    if (params.hidden !== undefined) {
      updates.hidden = params.hidden;
    }

    // Campaign resources are now handled separately via campaign_gang_resources table
    // (removed legacy resource fields from gangs table)

    // Handle credits and reputation changes (still on gangs table)
    // Track if credits will change (handled by updateGangFinancials)
    if (params.credits !== undefined && params.credits_operation) {
      creditsChanged = true;
    }

    if (params.reputation !== undefined && params.reputation_operation) {
      updates.reputation = params.reputation_operation === 'add'
        ? (gang.reputation || 0) + params.reputation
        : (gang.reputation || 0) - params.reputation;
    }

    // Gate the write on the gang's own edition, derived server-side via its gang
    // type, so the resource can never be set for an edition that lacks it even if
    // a client sends the field.
    let tradePointsChanged = false;
    if (params.trade_points !== undefined && params.trade_points_operation) {
      const editionSlug = gangEditionSlug(gang);
      if (!hasTradePoints(editionSlug)) {
        throw new Error('Trade Points is not available for this gang edition');
      }
      updates.trade_points = params.trade_points_operation === 'add'
        ? (gang.trade_points || 0) + params.trade_points
        : (gang.trade_points || 0) - params.trade_points;
      tradePointsChanged = true;
    }

    // Handle gang subtypes - store as JSONB array
    if (params.gang_subtypes !== undefined) {
      updates.gang_subtypes = params.gang_subtypes;
    }

    // While allied, a gang's rating includes its ally's listed Tithe Price, so forming,
    // breaking or switching an alliance moves the rating by the difference. What was
    // paid for it is the separate credits change.
    let ratingDelta = 0;
    if (params.alliance_id !== undefined && params.alliance_id !== gang.alliance_id) {
      const { data: tithes, error: tithesError } = await supabase
        .from('alliances')
        .select('id, tithe_cost')
        .in('id', [gang.alliance_id, params.alliance_id].filter(Boolean));
      if (tithesError) {
        throw new Error(`Failed to read alliance tithes: ${tithesError.message}`);
      }
      const titheOf = (allianceId: string | null) =>
        Number(tithes?.find(a => a.id === allianceId)?.tithe_cost ?? 0);
      ratingDelta = titheOf(params.alliance_id) - titheOf(gang.alliance_id);
    }

    // Credits and rating move before the gang row is written: the deduction is the step
    // that can fail (not enough credits), and failing here leaves nothing changed.
    if (creditsChanged || ratingDelta !== 0) {
      const financialResult = await updateGangFinancials(supabase, {
        gangId: params.gang_id,
        creditsDelta: creditsChanged
          ? (params.credits_operation === 'add' ? params.credits! : -params.credits!)
          : 0,
        ratingDelta
      });

      if (!financialResult.success) {
        throw new Error(financialResult.error || 'Failed to update gang financials');
      }
    }

    // Perform the gang update
    const { data: updatedGang, error: gangUpdateError } = await supabase
      .from("gangs")
      .update(updates)
      .eq('id', params.gang_id)
      .select(`
        id,
        name,
        credits,
        rating,
        wealth,
        reputation,
        trade_points,
        alignment,
        alliance_id,
        gang_affiliation_id,
        gang_origin_id,
        gang_colour,
        last_updated,
        note_private_updated_at
      `)
      .single();

    if (gangUpdateError) {
      throw new Error(`Failed to update gang: ${gangUpdateError.message}`);
    }

    // Handle campaign resource updates if provided
    let updatedResources: Array<{resource_id: string; resource_name: string; quantity: number; is_custom: boolean}> = [];
    let failedResources: Array<{resource_name: string; error: string}> = [];
    let oldResourceStates: Record<string, number> = {};
    let newResourceStates: Record<string, number> = {};

    if (params.resources && params.resources.length > 0 && params.campaign_gang_id) {
      // Fetch current resource values for logging
      const resourceIds = params.resources.map(r => r.resource_id);
      const customResourceIds = params.resources.filter(r => r.is_custom).map(r => r.resource_id);
      const predefinedResourceIds = params.resources.filter(r => !r.is_custom).map(r => r.resource_id);

      // Get existing resources for this campaign gang
      let existingResources: any[] = [];
      
      if (predefinedResourceIds.length > 0 || customResourceIds.length > 0) {
        const orConditions = [];
        if (predefinedResourceIds.length > 0) {
          orConditions.push(`campaign_type_resource_id.in.(${predefinedResourceIds.join(',')})`);
        }
        if (customResourceIds.length > 0) {
          orConditions.push(`campaign_resource_id.in.(${customResourceIds.join(',')})`);
        }

        const { data } = await supabase
          .from('campaign_gang_resources')
          .select('id, campaign_type_resource_id, campaign_resource_id, quantity')
          .eq('campaign_gang_id', params.campaign_gang_id)
          .or(orConditions.join(','));
        
        existingResources = data || [];
      }

      // Update or insert each resource
      for (const resource of params.resources) {
        const resourceColumn = resource.is_custom ? 'campaign_resource_id' : 'campaign_type_resource_id';
        const otherColumn = resource.is_custom ? 'campaign_type_resource_id' : 'campaign_resource_id';
        const existing = existingResources.find(r => 
          (resource.is_custom && r.campaign_resource_id === resource.resource_id) ||
          (!resource.is_custom && r.campaign_type_resource_id === resource.resource_id)
        );

        const oldQuantity = existing?.quantity || 0;
        const newQuantity = oldQuantity + resource.quantity_delta;

        // Store for logging
        oldResourceStates[resource.resource_name] = oldQuantity;
        newResourceStates[resource.resource_name] = newQuantity;

        if (existing) {
          // Update existing resource
          const { error: updateError } = await supabase
            .from('campaign_gang_resources')
            .update({ 
              quantity: newQuantity,
              updated_at: new Date().toISOString()
            })
            .eq('id', existing.id);

          if (updateError) {
            console.error('Failed to update resource:', updateError);
            failedResources.push({
              resource_name: resource.resource_name,
              error: updateError.message
            });
          } else {
            updatedResources.push({
              resource_id: resource.resource_id,
              resource_name: resource.resource_name,
              quantity: newQuantity,
              is_custom: resource.is_custom
            });
          }
        } else {
          // Create new resource record
          const insertData: any = {
            campaign_gang_id: params.campaign_gang_id,
            [resourceColumn]: resource.resource_id,
            [otherColumn]: null,
            quantity: newQuantity
          };

          const { error: insertError } = await supabase
            .from('campaign_gang_resources')
            .insert(insertData);

          if (insertError) {
            console.error('Failed to insert resource:', insertError);
            failedResources.push({
              resource_name: resource.resource_name,
              error: insertError.message
            });
          } else {
            updatedResources.push({
              resource_id: resource.resource_id,
              resource_name: resource.resource_name,
              quantity: newQuantity,
              is_custom: resource.is_custom
            });
          }
        }
      }
    }

    // Fetch alliance name if alliance_id was updated
    let allianceName: string | null = null;
    if (params.alliance_id !== undefined && updatedGang.alliance_id) {
      const { data: allianceData, error: allianceError } = await supabase
        .from('alliances')
        .select('alliance_name')
        .eq('id', updatedGang.alliance_id)
        .single();

      if (!allianceError && allianceData) {
        allianceName = allianceData.alliance_name;
      }
    }

    // Fetch gang affiliation name if gang_affiliation_id was updated
    let gangAffiliationName: string | null = null;
    if (params.gang_affiliation_id !== undefined) {
      if (updatedGang.gang_affiliation_id) {
        const { data: affiliationData, error: affiliationError } = await supabase
          .from('gang_affiliation')
          .select('name')
          .eq('id', updatedGang.gang_affiliation_id)
          .single();

        if (!affiliationError && affiliationData) {
          gangAffiliationName = affiliationData.name;
        }
      } else {
        // If gang_affiliation_id is null, set name to empty
        gangAffiliationName = '';
      }
    }

    // Fetch updated gang subtypes if they were changed
    let gangSubtypes: Array<{id: string, subtype: string}> = [];
    if (params.gang_subtypes !== undefined && params.gang_subtypes.length > 0) {
      const { data: subtypesData, error: subtypesError } = await supabase
        .from('gang_subtype_types')
        .select('id, subtype')
        .in('id', params.gang_subtypes);

      if (!subtypesError && subtypesData) {
        gangSubtypes = subtypesData.map((row: { id: string; subtype: string }) => ({
          id: row.id,
          subtype: row.subtype
        }));
      }
    }

    // Granular cache invalidation based on what changed

    // Always invalidate basic gang data if gang settings changed
    if (params.name !== undefined || params.alignment !== undefined ||
        params.gang_colour !== undefined || params.alliance_id !== undefined ||
        params.gang_affiliation_id !== undefined || params.gang_origin_id !== undefined ||
        params.hidden !== undefined) {
      invalidateGang(params.gang_id);
      invalidateGangOverview(params.gang_id);
    }

    // Notes show only on the gang's own pages
    if (params.note !== undefined || params.note_backstory !== undefined ||
        params.note_private !== undefined) {
      invalidateGang(params.gang_id);
    }
    
    // Credits, rating and wealth were updated above
    if (creditsChanged || ratingDelta !== 0) {
      invalidateGangFinancials(params.gang_id);
    }
    
    // Reputation and trade points live in the gang core entry, and their
    // cross-page copies under the overview tag
    if ((params.reputation !== undefined && params.reputation_operation) || tradePointsChanged) {
      invalidateGangFinancials(params.gang_id);
    }

    // Invalidate campaign resources cache if resources were updated
    if (params.resources && params.resources.length > 0 && params.campaign_gang_id) {
      // Get campaign_id to invalidate campaign caches
      const { data: campaignGang } = await supabase
        .from('campaign_gangs')
        .select('campaign_id')
        .eq('id', params.campaign_gang_id)
        .single();

      if (campaignGang) {
        invalidateCampaignResources(campaignGang.campaign_id);
      }
      
      // Invalidate gang's campaign data cache (includes resources for gang page)
      invalidateGangCampaignMembership(params.gang_id);
    }
    
    // If gang subtypes were updated, invalidate basic gang data
    if (params.gang_subtypes !== undefined) {
      invalidateGang(params.gang_id);
    }

    // NOTE: No need to invalidate COMPOSITE_GANG_FIGHTERS_LIST - gang page uses specific granular tags

    // No campaign-wide bust here: the campaign entries that copy this gang's display
    // fields (standings, territory owners, battle-log names) subscribe to
    // gang-overview-{id}, which updateGangFinancials and the rename path already fire.

    // Saving trims the name, so an old trailing space alone is not a rename
    if (params.name !== undefined && updatedGang.name !== gang.name.trimEnd()) {
      await createGangLog({
        gang_id: params.gang_id,
        action_type: 'name_changed',
        description: `Gang name changed from "${gang.name}" to "${updatedGang.name}".`,
        user_id: gang.user_id ?? undefined,
      });
    }

    // Log resource changes (campaign resources + credits/reputation)
    try {
      const oldState: Record<string, number> = {
        ...oldResourceStates,
        credits: gang.credits,
        rating: gang.rating || 0,
        wealth: gang.wealth || 0,
        reputation: gang.reputation || 0
      };

      const newState: Record<string, number> = {
        ...newResourceStates,
        // Read back after the financial update, so these are the values it wrote
        credits: updatedGang.credits ?? 0,
        rating: updatedGang.rating ?? 0,
        wealth: updatedGang.wealth ?? 0,
        reputation: updates.reputation ?? (gang.reputation || 0)
      };

      // Only include Trade Points in the log when it actually changed, so
      // non-N26 gangs never get a spurious "trade points" log entry.
      if (tradePointsChanged) {
        oldState['trade points'] = gang.trade_points || 0;
        newState['trade points'] = updates.trade_points ?? (gang.trade_points || 0);
      }

      const reasons: Record<string, string> = {};
      const creditsReason = sanitizeResourceReason(params.credits_reason);
      if (creditsReason) {
        reasons['credits'] = creditsReason;
      }
      const reputationReason = sanitizeResourceReason(params.reputation_reason);
      if (reputationReason) {
        reasons['reputation'] = reputationReason;
      }
      const tradePointsReason = sanitizeResourceReason(params.trade_points_reason);
      if (tradePointsReason) {
        reasons['trade points'] = tradePointsReason;
      }
      if (params.resources) {
        for (const resource of params.resources) {
          const reason = sanitizeResourceReason(resource.reason);
          if (reason) {
            reasons[resource.resource_name] = reason;
          }
        }
      }

      // Only log if something changed
      if (Object.keys(oldResourceStates).length > 0 || creditsChanged || ratingDelta !== 0 || (params.reputation !== undefined && params.reputation_operation) || tradePointsChanged) {
        // Use gang owner's user_id so logs are attributed to the owner even
        // when an arbitrator edits on their behalf (matches gang-campaign-logs).
        // Ownerless gangs fall back to the caller inside createGangLog.
        await logGangResourceChanges({
          gang_id: params.gang_id,
          oldState,
          newState,
          user_id: gang.user_id ?? undefined,
          ...(Object.keys(reasons).length > 0 ? { reasons } : {}),
        });
      }
    } catch (logError) {
      // Log the error but don't fail the update
      console.error('Failed to log gang resource changes:', logError);
    }

    // Home page gangs list cache (server-side, user-scoped)
    invalidateUser(gang.user_id);

    return {
      success: true,
      data: {
        gang_id: updatedGang.id,
        name: updatedGang.name,
        credits: updatedGang.credits,
        rating: updatedGang.rating ?? 0,
        wealth: updatedGang.wealth ?? 0,
        reputation: updatedGang.reputation,
        trade_points: updatedGang.trade_points,
        alignment: updatedGang.alignment,
        alliance_id: updatedGang.alliance_id,
        alliance_name: allianceName || undefined,
        gang_affiliation_id: updatedGang.gang_affiliation_id,
        gang_affiliation_name: gangAffiliationName || undefined,
        gang_origin_id: updatedGang.gang_origin_id,
        gang_origin_name: undefined, // Frontend handles display
        gang_colour: updatedGang.gang_colour,
        last_updated: updatedGang.last_updated,
        note_private_updated_at: updatedGang.note_private_updated_at ?? undefined,
        gang_subtypes: gangSubtypes,
        resources: updatedResources.length > 0 ? updatedResources : undefined,
        failedResources: failedResources.length > 0 ? failedResources : undefined
      }
    };

  } catch (error) {
    console.error('Error in updateGang server action:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'An unknown error occurred'
    };
  }
}