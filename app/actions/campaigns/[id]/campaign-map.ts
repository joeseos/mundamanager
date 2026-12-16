'use server';

import { randomUUID } from 'crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { invalidateCampaignMap, invalidateCampaignTerritories } from '@/utils/cache-tags';
import { createClient } from "@/utils/supabase/server";
import { getAuthenticatedUser } from '@/utils/auth';
import { checkCampaignArbitrator } from '@/utils/user-permissions';
import { removeStorageFolders } from '@/utils/storage-cleanup';
import { clientErrorMessage, withUserWrite } from '@/utils/db/client';
import { campaignMaps, campaignMapObjects } from '@/utils/db/schema';
import type { CampaignMapObjectRow, CampaignMapRow } from '@/types/campaign';

type HexCoords = { x: number; y: number; z: number };

export interface SaveCampaignMapParams {
  campaignId: string;
  /** The map the editor opened, or null to create one. */
  mapId: string | null;
  backgroundImageUrl: string;
  hexGridEnabled: boolean;
  hexSize: number;
  /** Saved objects the user removed. */
  deletedObjectIds: string[];
  /** Every object on the map: saved ones carry `id`, new ones only `tempId`. */
  objects: Array<{
    id?: string;
    tempId: string;
    object_type: string;
    geometry: Record<string, unknown>;
    properties?: Record<string, unknown>;
  }>;
  /** Changed territory links. `mapObjectId` is a saved object's id or a new object's tempId. */
  associations: Array<{
    territoryId: string;
    mapObjectId: string | null;
    mapHexCoords: HexCoords | null;
    showNameOnMap: boolean;
  }>;
}

/**
 * Saves the whole map editor state in one transaction: the map row, removed and
 * changed objects, and territory links. A failure leaves nothing half-saved.
 */
export async function saveCampaignMap(params: SaveCampaignMapParams) {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    // The map tables' policies allow only arbitrators, but any member may update territories.
    if (!(await checkCampaignArbitrator(user.id, params.campaignId))) {
      return { success: false as const, error: 'Insufficient permissions' };
    }

    const newObjects = params.objects.filter(o => !o.id);
    const savedObjects = params.objects.filter(o => o.id);
    const tempIdToId = new Map(newObjects.map(o => [o.tempId, randomUUID()]));

    // A link to a new object names it by tempId. A hex link replaces an object link.
    const associations = params.associations.map(a => ({
      territoryId: a.territoryId,
      mapObjectId: a.mapHexCoords || !a.mapObjectId ? null : (tempIdToId.get(a.mapObjectId) ?? a.mapObjectId),
      mapHexCoords: a.mapHexCoords,
      showNameOnMap: a.showNameOnMap,
    }));

    const saved = await withUserWrite(user.id, async (tx) => {
      const fields = {
        background_image_url: params.backgroundImageUrl,
        hex_grid_enabled: params.hexGridEnabled,
        hex_size: params.hexSize,
      };
      // A new map fails the campaign_id unique key if someone else created one meanwhile.
      const [map] = params.mapId
        ? await tx
            .update(campaignMaps)
            .set({ ...fields, updated_at: sql`now()` })
            .where(and(eq(campaignMaps.id, params.mapId), eq(campaignMaps.campaign_id, params.campaignId)))
            .returning()
        : await tx.insert(campaignMaps).values({ ...fields, campaign_id: params.campaignId }).returning();
      if (!map) throw new Error('This map was deleted. Close the editor and try again.');

      if (params.deletedObjectIds.length > 0) {
        await tx
          .delete(campaignMapObjects)
          .where(and(
            inArray(campaignMapObjects.id, params.deletedObjectIds),
            eq(campaignMapObjects.campaign_map_id, map.id),
          ));
      }

      if (newObjects.length > 0) {
        await tx.insert(campaignMapObjects).values(newObjects.map(o => ({
          id: tempIdToId.get(o.tempId)!,
          campaign_map_id: map.id,
          object_type: o.object_type,
          geometry: o.geometry,
          properties: o.properties ?? {},
        })));
      }

      if (savedObjects.length > 0) {
        const rows = savedObjects.map(o => ({
          id: o.id,
          object_type: o.object_type,
          geometry: o.geometry,
          properties: o.properties ?? {},
        }));
        const updated = await tx.execute(sql`
          update campaign_map_objects o
          set object_type = v.object_type, geometry = v.geometry, properties = v.properties, updated_at = now()
          from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
            as v(id uuid, object_type text, geometry jsonb, properties jsonb)
          where o.id = v.id and o.campaign_map_id = ${map.id}
          returning o.id
        `);
        // An object removed elsewhere since the editor opened.
        if (updated.length !== rows.length) throw new Error('A map object no longer exists. Reopen the editor and try again.');
      }

      if (associations.length > 0) {
        const rows = associations.map(a => ({
          id: a.territoryId,
          map_object_id: a.mapObjectId,
          map_hex_coords: a.mapHexCoords,
          show_name_on_map: a.showNameOnMap,
        }));
        await tx.execute(sql`
          update campaign_territories t
          set map_object_id = v.map_object_id, map_hex_coords = v.map_hex_coords, show_name_on_map = v.show_name_on_map
          from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
            as v(id uuid, map_object_id uuid, map_hex_coords jsonb, show_name_on_map boolean)
          where t.id = v.id and t.campaign_id = ${params.campaignId}
        `);
      }

      const objects = await tx.select().from(campaignMapObjects).where(eq(campaignMapObjects.campaign_map_id, map.id));
      return {
        map: map as CampaignMapRow,
        objects: objects.map(o => ({ ...o, properties: o.properties ?? {} })) as CampaignMapObjectRow[],
      };
    });

    invalidateCampaignMap(params.campaignId);
    // Removed objects SET NULL their territories' map_object_id, and links live on the territory rows.
    if (params.deletedObjectIds.length > 0 || associations.length > 0) {
      invalidateCampaignTerritories(params.campaignId);
    }
    return { success: true as const, data: { ...saved, associations } };
  } catch (error) {
    console.error('Error in saveCampaignMap:', error);
    return { success: false as const, error: clientErrorMessage(error, 'Failed to save map') };
  }
}

/**
 * Fully delete a campaign's map, its child objects and any uploaded map
 * images. `campaign_map_objects.campaign_map_id` is ON DELETE CASCADE, and
 * `campaign_territories.map_object_id` ON DELETE SET NULL.
 */
export async function deleteCampaignMap(params: { campaignId: string }) {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    if (!(await checkCampaignArbitrator(user.id, params.campaignId))) {
      return { success: false, error: 'Insufficient permissions' };
    }

    await withUserWrite(user.id, (tx) =>
      tx.delete(campaignMaps).where(eq(campaignMaps.campaign_id, params.campaignId))
    );

    // Storage cleanup uses the service role: the arbitrator check above is what allows it.
    await removeStorageFolders([`campaigns/${params.campaignId}/map/`]);

    invalidateCampaignMap(params.campaignId);
    invalidateCampaignTerritories(params.campaignId);
    return { success: true };
  } catch (error) {
    console.error('Error in deleteCampaignMap:', error);
    return { success: false, error: clientErrorMessage(error, 'Failed to delete campaign map') };
  }
}
