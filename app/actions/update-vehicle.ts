'use server'

import { invalidateGang, invalidateGangRoster, invalidateFighter, invalidateGangFinancials } from '@/utils/cache-tags';
import { createClient } from '@/utils/supabase/server';

import { getAuthenticatedUser } from '@/utils/auth';
import { withUserWrite } from '@/utils/db/client';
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
  data?: any;
  error?: string;
}

export async function updateVehicle(params: UpdateVehicleParams): Promise<UpdateVehicleResult> {
  try {
    const supabase = await createClient();

    // Get the current user with optimized getClaims()
    const user = await getAuthenticatedUser(supabase);

    // Get current vehicle data to compare name
    const { data: currentVehicle, error: currentError } = await supabase
      .from('vehicles')
      .select('vehicle_name, fighter_id, gang_id')
      .eq('id', params.vehicleId)
      .single();

    if (currentError || !currentVehicle) {
      throw new Error('Vehicle not found');
    }

    const oldVehicleName = currentVehicle.vehicle_name;
    const nameChanged = oldVehicleName !== params.vehicleName.trimEnd();

    // Update the vehicle
    const { data, error } = await supabase
      .from('vehicles')
      .update({
        vehicle_name: params.vehicleName.trimEnd(),
        special_rules: params.specialRules,
        updated_at: new Date().toISOString()
      })
      .eq('id', params.vehicleId)
      .select()
      .single();

    if (error) {
      console.error('Error updating vehicle:', error);
      throw new Error(error.message || 'Failed to update vehicle');
    }

    // Stat adjustments are 'user' effects holding the typed values, as on fighters
    if (params.statAdjustments && Object.keys(params.statAdjustments).length > 0) {
      try {
        await withUserWrite(user.id, (tx) =>
          insertStatAdjustments(tx, {
            fighterId: null,
            vehicleId: params.vehicleId,
            userId: user.id,
            adjustments: params.statAdjustments!,
          })
        );
      } catch (error) {
        // Don't throw - allow the vehicle update to succeed even if stat adjustments fail
        console.error('Error applying stat adjustments:', error);
      }
    }

    // Log name change if applicable
    if (nameChanged) {
      try {
        // Fetch fighter name if vehicle is assigned
        let fighterName: string | undefined;
        if (currentVehicle.fighter_id) {
          const { data: fighterData } = await supabase
            .from('fighters')
            .select('fighter_name')
            .eq('id', currentVehicle.fighter_id)
            .single();
          fighterName = fighterData?.fighter_name;
        }

        // Name changes don't affect financials, so we don't pass financial fields
        // This prevents them from being displayed in the log description
        await logVehicleAction({
          gang_id: currentVehicle.gang_id,
          vehicle_id: params.vehicleId,
          vehicle_name: params.vehicleName.trimEnd(), // Required: pass new vehicle name
          fighter_id: currentVehicle.fighter_id || undefined,
          fighter_name: fighterName, // Optional: pass to avoid extra fetch
          action_type: 'vehicle_name_changed',
          old_name: oldVehicleName,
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

    return {
      success: true,
      data
    };

  } catch (error) {
    console.error('Error in updateVehicle server action:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'An unknown error occurred'
    };
  }
} 