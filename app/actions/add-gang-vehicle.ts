'use server'

import { invalidateGang, invalidateGangFinancials } from '@/utils/cache-tags';
import { createClient } from "@/utils/supabase/server";
import { getAuthenticatedUser } from "@/utils/auth";
import { eq } from 'drizzle-orm';
import { clientErrorMessage, getAppDb, withUserWrite } from '@/utils/db/client';
import { fighterEffects, gangs, vehicles, vehicleTypes } from '@/utils/db/schema';

import { updateGangFinancials } from "@/utils/gang-rating-and-wealth";
import { logVehicleAction } from "./logs/vehicle-logs";
import { getAllowedLocomotionOptions } from "@/utils/vehicle-locomotion";

interface AddGangVehicleParams {
  gangId: string;
  vehicleTypeId: string;
  cost: number;
  vehicleName: string;
  baseCost?: number;
  locomotionChoice?: string;
}

interface AddGangVehicleResult {
  success: boolean;
  error?: string;
  vehicle?: any;
  gangCredits?: number;
  gangWealth?: number;
  paymentCost?: number;
  baseCost?: number;
}

// The 'Weapon hardpoint' effect type every new vehicle's hardpoints are made from
const HARDPOINT_EFFECT_TYPE_ID = '4a203d9c-b47b-4c29-9e17-b687fd50b8e9';

export async function addGangVehicle(params: AddGangVehicleParams): Promise<AddGangVehicleResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    // Every signed-in user may read these tables, so they are read with no claims
    const db = getAppDb();
    const [[gang], [vehicleType]] = await Promise.all([
      db.select({ user_id: gangs.user_id, credits: gangs.credits }).from(gangs).where(eq(gangs.id, params.gangId)),
      db.select().from(vehicleTypes).where(eq(vehicleTypes.id, params.vehicleTypeId)),
    ]);

    if (!gang) {
      return {
        success: false,
        error: 'Gang not found'
      };
    }

    if (!vehicleType) {
      return {
        success: false,
        error: 'Vehicle type not found'
      };
    }

    // Calculate costs
    const vehicleCost = params.cost === 0 ? 0 : (params.cost || vehicleType.cost || 0);
    const vehicleBaseCost = params.baseCost !== undefined ? params.baseCost : vehicleCost;
    const gangCredits = gang.credits ?? 0;

    // Check if gang has enough credits (only if vehicle cost > 0)
    if (vehicleCost > 0 && gangCredits < vehicleCost) {
      return {
        success: false,
        error: 'Not enough credits'
      };
    }

    // Validate locomotionChoice against the type-specific allowed set
    if (params.locomotionChoice !== undefined) {
      const allowed = getAllowedLocomotionOptions(vehicleType.vehicle_type ?? '');
      if (!(allowed as readonly string[]).includes(params.locomotionChoice)) {
        return { success: false, error: 'Invalid locomotion choice for this vehicle type' };
      }
    }

    const vehicleSpecialRules = vehicleType.special_rules as string[] || [];
    const hasLocomotionRule = vehicleSpecialRules.includes('Locomotion');

    if (hasLocomotionRule && !params.locomotionChoice) {
      return { success: false, error: 'Locomotion choice is required for this vehicle type' };
    }

    const hardpointTemplates = (Array.isArray(vehicleType.hardpoints) ? vehicleType.hardpoints : []) as {
      operated_by?: string;
      arcs?: string[];
      location?: string;
    }[];

    // The vehicle, its hardpoints and the gang's last update are saved together, as
    // the user, so the RLS policies decide who may add it
    const vehicle = await withUserWrite(user.id, async (tx) => {
      const [vehicle] = await tx
        .insert(vehicles)
        .values({
          vehicle_name: (params.vehicleName || vehicleType.vehicle_type || '').trimEnd(),
          movement: vehicleType.movement,
          front: vehicleType.front,
          side: vehicleType.side,
          rear: vehicleType.rear,
          hull_points: vehicleType.hull_points,
          handling: vehicleType.handling,
          save: vehicleType.save,
          body_slots: vehicleType.body_slots,
          drive_slots: vehicleType.drive_slots,
          engine_slots: vehicleType.engine_slots,
          special_rules: hasLocomotionRule && params.locomotionChoice
            ? vehicleSpecialRules.map(r => r === 'Locomotion' ? params.locomotionChoice! : r)
            : vehicleSpecialRules,
          body_slots_occupied: 0,
          drive_slots_occupied: 0,
          engine_slots_occupied: 0,
          vehicle_type_id: params.vehicleTypeId,
          cost: vehicleBaseCost,
          vehicle_type: vehicleType.vehicle_type,
          gang_id: params.gangId,
          fighter_id: null // Explicitly set as unassigned
        })
        .returning();

      if (hardpointTemplates.length > 0) {
        await tx.insert(fighterEffects).values(hardpointTemplates.map((config, i) => ({
          vehicle_id: vehicle.id,
          fighter_id: null,
          fighter_effect_type_id: HARDPOINT_EFFECT_TYPE_ID,
          effect_name: `Hardpoint ${i + 1}`,
          type_specific_data: {
            operated_by: config.operated_by ?? '',
            arcs: config.arcs || [],
            default_arcs: config.arcs || [],
            credits_increase: 0,
            location: config.location || ''
          },
          sort_order: i + 1,
          user_id: gang.user_id
        })));
      }

      await tx.update(gangs).set({ last_updated: new Date().toISOString() }).where(eq(gangs.id, params.gangId));
      return vehicle;
    });

    // Update credits, rating and wealth using centralized helper
    // For unassigned vehicle: credits down by vehicleCost, stash value up by vehicleBaseCost
    const financialResult = await updateGangFinancials(supabase, {
      gangId: params.gangId,
      creditsDelta: -vehicleCost,
      stashValueDelta: vehicleBaseCost
    });

    if (!financialResult.success) {
      // Remove the vehicle if the gang can't pay; its hardpoints cascade
      await withUserWrite(user.id, (tx) => tx.delete(vehicles).where(eq(vehicles.id, vehicle.id)));
      return {
        success: false,
        error: financialResult.error || 'Failed to update gang financials'
      };
    }

    // Log vehicle addition
    try {
      await logVehicleAction({
        gang_id: params.gangId,
        vehicle_id: vehicle.id,
        vehicle_name: vehicle.vehicle_name ?? '',
        fighter_id: undefined, // Vehicle is created unassigned
        action_type: 'vehicle_added',
        cost: vehicleBaseCost,
        user_id: user.id,
        oldCredits: financialResult.oldValues?.credits,
        oldRating: financialResult.oldValues?.rating,
        oldWealth: financialResult.oldValues?.wealth,
        newCredits: financialResult.newValues?.credits,
        newRating: financialResult.newValues?.rating,
        newWealth: financialResult.newValues?.wealth
      });
    } catch (logError) {
      console.error('Failed to log vehicle addition:', logError);
      // Don't fail the main operation for logging errors
    }

    // The gang bundle holds its vehicles and their count
    invalidateGangFinancials(params.gangId);
    invalidateGang(params.gangId);

    const newCredits = financialResult.newValues?.credits ?? (gangCredits - vehicleCost);
    const newWealth = financialResult.newValues?.wealth;

    return {
      success: true,
      vehicle: {
        ...vehicle,
        gang_credits: newCredits,
        payment_cost: vehicleCost,
        base_cost: vehicleBaseCost
      },
      gangCredits: newCredits,
      gangWealth: newWealth,
      paymentCost: vehicleCost,
      baseCost: vehicleBaseCost
    };
  } catch (error) {
    console.error('Error in addGangVehicle server action:', error);
    return {
      success: false,
      error: clientErrorMessage(error, 'Failed to add vehicle')
    };
  }
}
