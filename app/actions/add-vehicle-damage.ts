'use server'

import { invalidateGang, invalidateFighter } from '@/utils/cache-tags';
import { createClient } from '@/utils/supabase/server';
import { eq } from 'drizzle-orm';
import { clientErrorMessage, getAppDb, withUserWrite } from '@/utils/db/client';
import { fighterEffectTypes, fighters, gangs, vehicles } from '@/utils/db/schema';
import { insertEffectFromType, readEffectType } from '@/utils/fighter-effect-inserts';
import type { FighterEffect } from '@/types/fighter-effect';

import { getAuthenticatedUser } from '@/utils/auth';
import { logVehicleAction, logRolledVehicleDamage } from './logs/vehicle-logs';
import type { GangLogActionResult } from './logs/gang-logs';
import { updateGangRatingSimple, GangFinancialUpdateResult } from '@/utils/gang-rating-and-wealth';

export interface VerifyAndLogRolledVehicleDamageParams {
  vehicle_id: string;
  fighter_id: string;
  gang_id: string;
  damage_type_id: string;
  damage_table: string;
  dice_data: { result: number };
}

export async function verifyAndLogRolledVehicleDamage(
  params: VerifyAndLogRolledVehicleDamageParams
): Promise<GangLogActionResult> {
  try {
    await getAuthenticatedUser(await createClient());

    // Every signed-in user may read these tables, so they are read with no claims
    const db = getAppDb();
    const [[vehicle], [damageType], [fighter]] = await Promise.all([
      db.select({ vehicle_name: vehicles.vehicle_name }).from(vehicles).where(eq(vehicles.id, params.vehicle_id)),
      db.select({ effect_name: fighterEffectTypes.effect_name }).from(fighterEffectTypes).where(eq(fighterEffectTypes.id, params.damage_type_id)),
      db.select({ fighter_name: fighters.fighter_name }).from(fighters).where(eq(fighters.id, params.fighter_id)),
    ]);

    if (!vehicle) {
      throw new Error('Vehicle not found');
    }

    if (!damageType) {
      throw new Error('Damage type not found');
    }

    return await logRolledVehicleDamage({
      gang_id: params.gang_id,
      vehicle_id: params.vehicle_id,
      vehicle_name: vehicle.vehicle_name || 'Unknown Vehicle',
      fighter_id: params.fighter_id,
      fighter_name: fighter?.fighter_name ?? undefined,
      damage_name: damageType.effect_name!,
      damage_table: params.damage_table,
      dice_data: params.dice_data
    });
  } catch (error) {
    console.error('Failed to log vehicle damage roll:', error);
    return {
      success: false,
      error: clientErrorMessage(error, 'Unknown error occurred')
    };
  }
}

const VEHICLE_DAMAGE_CATEGORY_ID = 'a993261a-4172-4afb-85bf-f35e78a1189f';

interface AddVehicleDamageParams {
  vehicleId: string;
  fighterId: string;
  gangId: string;
  damageId: string;
  damageName: string;
}

interface AddVehicleDamageResult {
  success: boolean;
  data?: FighterEffect;
  error?: string;
}

/** N23 vehicle damage, on the vehicle. An N26 vehicle is a fighter, so its damage goes through addFighterInjury. */
export async function addVehicleDamage(params: AddVehicleDamageParams): Promise<AddVehicleDamageResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    // Every signed-in user may read these tables, so they are read with no claims.
    // The insert runs as the user, so the RLS policies decide who may damage the vehicle.
    const db = getAppDb();
    const [[vehicle], [fighter]] = await Promise.all([
      db.select({ fighter_id: vehicles.fighter_id, vehicle_name: vehicles.vehicle_name, owner_id: gangs.user_id })
        .from(vehicles)
        .innerJoin(gangs, eq(gangs.id, vehicles.gang_id))
        .where(eq(vehicles.id, params.vehicleId)),
      db.select({ fighter_name: fighters.fighter_name }).from(fighters).where(eq(fighters.id, params.fighterId)),
    ]);

    if (!vehicle) {
      throw new Error('Vehicle not found');
    }

    let damage: FighterEffect;
    try {
      damage = await withUserWrite(user.id, async (tx) => {
        const effectType = await readEffectType(tx, params.damageId);
        if (effectType.fighter_effect_category_id !== VEHICLE_DAMAGE_CATEGORY_ID) {
          throw new Error('The provided fighter effect type does not belong to the specified category');
        }
        return insertEffectFromType(tx, { effectType, fighterId: null, vehicleId: params.vehicleId, userId: vehicle.owner_id! });
      });
    } catch (error) {
      console.error('Error adding vehicle damage:', error);
      throw new Error(clientErrorMessage(error, 'Failed to add vehicle damage'));
    }

    // Damage adds to the rating only while the vehicle has crew
    let financialResult: GangFinancialUpdateResult | null = null;
    const delta = ((damage.type_specific_data as any)?.credits_increase || 0) as number;
    if (vehicle.fighter_id && delta) {
      financialResult = await updateGangRatingSimple(supabase, params.gangId, delta);
    }

    // Log vehicle damage action
    try {
      await logVehicleAction({
        gang_id: params.gangId,
        vehicle_id: params.vehicleId,
        vehicle_name: vehicle.vehicle_name || 'Unknown Vehicle',
        fighter_id: params.fighterId,
        fighter_name: fighter?.fighter_name ?? undefined, // Optional: pass to avoid extra fetch
        damage_name: params.damageName,
        action_type: 'vehicle_damage_added',
        user_id: user.id,
        oldCredits: financialResult?.oldValues?.credits,
        oldRating: financialResult?.oldValues?.rating,
        oldWealth: financialResult?.oldValues?.wealth,
        newCredits: financialResult?.newValues?.credits,
        newRating: financialResult?.newValues?.rating,
        newWealth: financialResult?.newValues?.wealth
      });
    } catch (logError) {
      console.error('Failed to log vehicle damage action:', logError);
    }

    // Invalidate cache for vehicle effects
    invalidateGang(params.gangId); if (params.fighterId) invalidateFighter(params.fighterId, params.gangId);

    return {
      success: true,
      data: damage
    };
  } catch (error) {
    console.error('Error in addVehicleDamage:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    };
  }
}
