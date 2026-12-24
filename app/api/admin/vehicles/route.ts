import { createClient } from '@/utils/supabase/server';
import { NextResponse } from 'next/server';
import { checkAdmin } from '@/utils/auth';
import { VehicleTypeEquipment } from '@/types/vehicle';

export async function GET(request: Request) {
  const supabase = await createClient();

  const isAdmin = await checkAdmin(supabase);
  if (!isAdmin) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const id = new URL(request.url).searchParams.get('id');

  try {
    if (id) {
      const { data } = await supabase
        .from('vehicle_types')
        .select(`
          *,
          equipment:fighter_type_equipment!vehicle_type_id (
            equipment_id,
            gang_origin_id,
            gang_type_id
          )
        `)
        .eq('id', id)
        .single()
        .throwOnError();

      return NextResponse.json(data);
    }

    const { data } = await supabase
      .from('vehicle_types')
      .select('id, vehicle_type, edition_id')
      .order('vehicle_type')
      .throwOnError();

    return NextResponse.json(data);
  } catch (error) {
    console.error('Error fetching vehicle types:', error);
    return NextResponse.json({ error: 'Failed to fetch vehicle types' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  return saveVehicleType(request, null);
}

export async function PATCH(request: Request) {
  const id = new URL(request.url).searchParams.get('id');
  if (!id) {
    return NextResponse.json({ error: 'Vehicle type ID is required' }, { status: 400 });
  }
  return saveVehicleType(request, id);
}

/**
 * Add and Edit Vehicle Type share one form, so they share one save: the vehicle
 * type is inserted or updated, then its Equipment List rows are replaced. On a
 * new vehicle type the delete finds nothing.
 */
async function saveVehicleType(request: Request, existingId: string | null) {
  const supabase = await createClient();

  const isAdmin = await checkAdmin(supabase);
  if (!isAdmin) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const data = await request.json();

    const vehicleTypeRow = {
      vehicle_type: data.vehicle_type.trim(),
      gang_type_id: data.gang_type_id,
      edition_id: data.edition_id,
      cost: data.cost,
      movement: data.movement,
      front: data.front,
      side: data.side,
      rear: data.rear,
      hull_points: data.hull_points,
      handling: data.handling,
      save: data.save,
      body_slots: data.body_slots,
      drive_slots: data.drive_slots,
      engine_slots: data.engine_slots,
      special_rules: data.special_rules,
      hardpoints: data.hardpoints
    };

    let id: string;
    if (existingId) {
      await supabase.from('vehicle_types').update(vehicleTypeRow).eq('id', existingId).throwOnError();
      id = existingId;
    } else {
      const { data: inserted } = await supabase
        .from('vehicle_types')
        .insert(vehicleTypeRow)
        .select('id')
        .single()
        .throwOnError();
      id = inserted.id;
    }

    await supabase.from('fighter_type_equipment').delete().eq('vehicle_type_id', id).throwOnError();

    const equipment = data.equipment as VehicleTypeEquipment[];
    if (equipment.length > 0) {
      await supabase
        .from('fighter_type_equipment')
        .insert(equipment.map(row => ({
          vehicle_type_id: id,
          equipment_id: row.equipment_id,
          gang_origin_id: row.gang_origin_id,
          gang_type_id: row.gang_type_id
        })))
        .throwOnError();
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error saving vehicle type:', error);
    return NextResponse.json({ error: 'Failed to save vehicle type' }, { status: 500 });
  }
}
