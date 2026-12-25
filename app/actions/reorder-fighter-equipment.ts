'use server'

import { and, eq, inArray, sql } from 'drizzle-orm';
import { invalidateFighter } from '@/utils/cache-tags';
import { createClient } from '@/utils/supabase/server';
import { getAuthenticatedUser } from '@/utils/auth';
import { clientErrorMessage, withUserWrite } from '@/utils/db/client';
import { fighterEquipment } from '@/utils/db/schema';

interface ReorderFighterEquipmentParams {
  fighter_id: string;
  gang_id: string;
  /** fighter_equipment ids in their new order */
  equipment_ids: string[];
}

export async function reorderFighterEquipment(
  params: ReorderFighterEquipmentParams
): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    // RLS decides who may edit: equipment of a gang the user can't edit matches no row
    const updated = await withUserWrite(user.id, (tx) =>
      tx
        .update(fighterEquipment)
        .set({ sort_order: sql`array_position(${sql.param(params.equipment_ids)}::uuid[], ${fighterEquipment.id}) - 1` })
        .where(and(
          eq(fighterEquipment.fighter_id, params.fighter_id),
          inArray(fighterEquipment.id, params.equipment_ids)
        ))
        .returning({ id: fighterEquipment.id })
    );
    if (updated.length === 0) {
      return { success: false, error: 'Equipment not found' };
    }

    invalidateFighter(params.fighter_id, params.gang_id);

    return { success: true };
  } catch (error) {
    console.error('Error reordering fighter equipment:', error);
    return { success: false, error: clientErrorMessage(error, 'Failed to save the equipment order') };
  }
}
