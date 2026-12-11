'use server'

import { invalidateGang, invalidateGangRoster, invalidateFighter, invalidateGangFinancials } from '@/utils/cache-tags';
import { createClient } from '@/utils/supabase/server';

import { getAuthenticatedUser } from '@/utils/auth';
import { eq } from 'drizzle-orm';
import { clientErrorMessage, getAppDb, withUserWrite } from '@/utils/db/client';
import { fighters, vehicles } from '@/utils/db/schema';
import { insertStatAdjustments } from '@/utils/fighter-effect-inserts';
import { logVehicleAction } from './logs/vehicle-logs';

interface UpdateVehicleParams {
  vehicleId: string;
  vehicleName: string;
  specialRules: string[];
  gangId: string;
  assignedFighterId?: string;
  statAdjustments?: Record<string, number>;
}

interface UpdateVehicleResult {
  success: boolean;
  error?: string;
}

export async function updateVehicle(params: UpdateVehicleParams): Promise<UpdateVehicleResult> {
  try {
    const supabase = await createClient();

    // Get the current user with optimized getClaims()
    const user = await getAuthenticatedUser(supabase);

    // Every signed-in user may read these tables, so they are read with no claims
    const [currentVehicle] = await getAppDb()
      .select({
        vehicle_name: vehicles.vehicle_name,
        fighter_id: vehicles.fighter_id,
        gang_id: vehicles.gang_id,
        fighter_name: fighters.fighter_name,
      })
      .from(vehicles)
      .leftJoin(fighters, eq(fighters.id, vehicles.fighter_id))
      .where(eq(vehicles.id, params.vehicleId));

    if (!currentVehicle?.gang_id) {
      throw new Error('Vehicle not found');
    }

    const vehicleName = params.vehicleName.trimEnd();
    const oldVehicleName = currentVehicle.vehicle_name;
    const nameChanged = oldVehicleName !== vehicleName;

    // The vehicle and its stat adjustments ('user' effects holding the typed values)
    // are saved together, as the user, so the RLS policies decide who may edit it
    await withUserWrite(user.id, async (tx) => {
      const [updated] = await tx
        .update(vehicles)
        .set({ vehicle_name: vehicleName, special_rules: params.specialRules, updated_at: new Date().toISOString() })
        .where(eq(vehicles.id, params.vehicleId))
        .returning({ id: vehicles.id });
      if (!updated) throw new Error('Failed to update vehicle');

      if (params.statAdjustments && Object.keys(params.statAdjustments).length > 0) {
        await insertStatAdjustments(tx, { fighterId: null, vehicleId: params.vehicleId, adjustments: params.statAdjustments });
      }
    });

    // Log name change if applicable
    if (nameChanged) {
      try {
        // Name changes don't affect financials, so we don't pass financial fields
        // This prevents them from being displayed in the log description
        await logVehicleAction({
          gang_id: currentVehicle.gang_id,
          vehicle_id: params.vehicleId,
          vehicle_name: vehicleName,
          fighter_id: currentVehicle.fighter_id || undefined,
          fighter_name: currentVehicle.fighter_name ?? undefined,
          action_type: 'vehicle_name_changed',
          old_name: oldVehicleName ?? undefined,
          user_id: user.id
          // Financial fields omitted - name changes don't affect financials
        });
      } catch (logError) {
        console.error('Failed to log vehicle name change:', logError);
        // Don't fail the main operation for logging errors
      }
    }

    // The vehicle lives in the gang bundle whether or not it is assigned to a
    // fighter, so the gang cache always refreshes (previously unassigned
    // vehicle edits invalidated nothing). Gang id comes from the vehicle row,
    // not the caller. Stat-adjustment effects can carry credit costs, so the
    // cross-page financial copies refresh too.
    invalidateGangFinancials(currentVehicle.gang_id);
    invalidateGangRoster(currentVehicle.gang_id);
    if (params.assignedFighterId) {
      invalidateFighter(params.assignedFighterId, currentVehicle.gang_id);
    }

    return { success: true };

  } catch (error) {
    console.error('Error in updateVehicle server action:', error);
    return {
      success: false,
      error: clientErrorMessage(error, 'Failed to update vehicle')
    };
  }
} 