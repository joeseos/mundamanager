import { NextResponse } from 'next/server'
import { createClient } from "@/utils/supabase/server";
import { checkAdmin } from "@/utils/auth";
import { EquipmentGangAvailability, EquipmentGangCost, WeaponProfileInput } from "@/types/equipment";
import { CountLimit, FighterTypeGrant } from "@/types/fighter-type";
import { FighterEffectType } from "@/types/fighter-effect";
import { isValidTradePoints } from "@/utils/campaigns/resources";
import { fetchAllRows } from "@/utils/supabase/fetch-all-rows";

type Supabase = Awaited<ReturnType<typeof createClient>>;

/**
 * The rows this screen owns: every grant and deny except vehicle and custom fighter type rows,
 * which belong to other screens. The save deletes everything it reads, so read and delete
 * share this scope.
 */
function scopeToFighterTypeGrants<T>(query: T): T {
  return ['vehicle_type_id', 'custom_fighter_type_id']
    .reduce((q, column) => q.is(column, null), query as any) as T;
}

/** Per-gang costs; rows with a fighter type belong to the fighter type admin. */
function scopeToGangCosts<T>(query: T): T {
  return (query as any).is('fighter_type_id', null) as T;
}

/** Normalize admin Trade Points input: "E" or non-negative integer digits. */
function normalizeAdminTradePoints(value: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (value == null || value === '') {
    return { ok: true, value: '0' };
  }
  const trimmed = String(value).trim().toUpperCase();
  if (!isValidTradePoints(trimmed)) {
    return { ok: false, error: 'Trade Points must be a non-negative integer or E' };
  }
  return { ok: true, value: trimmed };
}

export async function GET(request: Request) {
  const supabase = await createClient();
  const { searchParams } = new URL(request.url);
  const equipment_category = searchParams.get('equipment_category');
  const equipment_type = searchParams.get('equipment_type');
  const id = searchParams.get('id');
  // Dropdowns only need id, name and edition
  const slim = searchParams.get('slim') === 'true';

  // Check admin authorization
  const isAdmin = await checkAdmin(supabase);
  if (!isAdmin) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    if (id) {
      // The save replaces every list read here, so a failed read fails the whole request
      // rather than coming back empty and being saved over the stored rows.
      const [equipment, weaponProfiles, gangCosts, gangAvailabilities, tradingPosts, fighterEffects, fighterTypeGrants] = await Promise.all([
        supabase
          .from('equipment')
          .select(`
            *,
            count_limits!count_limits_equipment_id_fkey(
              gang_type_id,
              gang_origin_id,
              gang_subtype_id,
              for_fighter_type_id,
              min_count,
              max_count
            )
          `)
          .eq('id', id)
          .single()
          .throwOnError(),
        supabase
          .from('weapon_profiles')
          .select('*')
          .eq('equipment_id', id)
          .order('sort_order')
          .throwOnError(),
        scopeToGangCosts(
          supabase
            .from('equipment_discounts')
            .select('gang_type_id, gang_origin_id, adjusted_cost')
            .eq('equipment_id', id)
        ).throwOnError(),
        supabase
          .from('equipment_availability')
          .select('gang_type_id, gang_origin_id, gang_subtype_id, availability, exclusive')
          .eq('equipment_id', id)
          .throwOnError(),
        supabase
          .from('trading_post_equipment')
          .select('trading_post_type_id')
          .eq('equipment_id', id)
          .throwOnError(),
        supabase
          .from('fighter_effect_types')
          .select(`
            id,
            effect_name,
            fighter_effect_category_id,
            type_specific_data,
            sort_order,
            modifiers:fighter_effect_type_modifiers (
              id,
              stat_name,
              default_numeric_value,
              operation
            )
          `)
          .eq('type_specific_data->>equipment_id', id)
          .order('sort_order', { ascending: true, nullsFirst: false })
          .throwOnError(),
        fetchAllRows((from, to) =>
          scopeToFighterTypeGrants(
            supabase
              .from('fighter_type_equipment')
              .select('fighter_type_id, gang_type_id, gang_origin_id, gang_subtype_id, fighter_subtype, fighter_specialisation_id, excluded')
              .eq('equipment_id', id)
          )
            .order('fighter_type_id')
            .order('id')
            .range(from, to)
        ),
      ]);

      return NextResponse.json({
        ...equipment.data,
        weapon_profiles: weaponProfiles.data,
        gang_costs: gangCosts.data,
        gang_availabilities: gangAvailabilities.data,
        trading_post_ids: tradingPosts.data.map(row => row.trading_post_type_id),
        fighter_effects: fighterEffects.data,
        fighter_type_grants: fighterTypeGrants,
      });

    } else if (equipment_category) {
      // Return equipment filtered by category
      const data = await fetchAllRows((from, to) =>
        supabase
          .from('equipment')
          .select('*')
          .eq('equipment_category', equipment_category)
          .order('equipment_name')
          .order('id')
          .range(from, to)
      );

      return NextResponse.json(data);

    } else {
      // Return all equipment, optionally filtered by equipment_type
      // (e.g. Weapon Group dropdown uses ?equipment_type=weapon)
      const data = await fetchAllRows((from, to) => {
        let query = supabase
          .from('equipment')
          .select(slim ? 'id, equipment_name, edition_id' : '*')
          .order('equipment_name')
          .order('id')
          .range(from, to);

        if (equipment_type) {
          query = query.eq('equipment_type', equipment_type);
        }

        return query;
      });

      return NextResponse.json(data);
    }
  } catch (error) {
    console.error('Error in GET equipment:', error);
    return NextResponse.json(
      { error: 'Failed to fetch equipment' },
      { status: 500 }
    );
  }
}

// Create equipment
export async function POST(request: Request) {
  return saveEquipment(request, null);
}

// Update existing equipment and its related records
export async function PATCH(request: Request) {
  const id = new URL(request.url).searchParams.get('id');
  if (!id) {
    return NextResponse.json({ error: 'Equipment ID is required' }, { status: 400 });
  }
  return saveEquipment(request, id);
}

/**
 * Add and Edit Equipment share one form, so they share one save: the equipment
 * row is inserted or updated, then every related table is replaced the same way.
 * On new equipment the deletes find nothing.
 */
async function saveEquipment(request: Request, existingId: string | null) {
  const supabase = await createClient();
  const action = existingId ? 'updating' : 'creating';

  try {
    const isAdmin = await checkAdmin(supabase);
    if (!isAdmin) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const data = await request.json();

    const tradePoints = normalizeAdminTradePoints(data.trade_points);
    if (!tradePoints.ok) {
      return NextResponse.json({ error: tradePoints.error }, { status: 400 });
    }

    const { data: category } = await supabase
      .from('equipment_categories')
      .select('category_name')
      .eq('id', data.equipment_category_id)
      .single()
      .throwOnError();

    const equipmentRow = {
      equipment_name: data.equipment_name.trim(),
      availability: data.availability,
      cost: data.cost,
      trade_points: tradePoints.value,
      equipment_category: category.category_name,
      equipment_category_id: data.equipment_category_id,
      equipment_type: data.equipment_type,
      core_equipment: data.core_equipment,
      is_editable: data.is_editable,
      is_consumable: data.is_consumable,
      stash_only: data.stash_only,
      grants_equipment: data.grants_equipment,
      edition_id: data.edition_id,
      updated_at: new Date().toISOString()
    };

    let id: string;
    if (existingId) {
      await supabase.from('equipment').update(equipmentRow).eq('id', existingId).throwOnError();
      id = existingId;
    } else {
      const { data: inserted } = await supabase
        .from('equipment')
        .insert(equipmentRow)
        .select('id')
        .single()
        .throwOnError();
      id = inserted.id;
    }

    /** Swaps the equipment's rows in a table for the submitted ones. */
    const replaceRows = async (table: string, rows: object[], scope = <T,>(query: T) => query) => {
      await scope(supabase.from(table).delete().eq('equipment_id', id)).throwOnError();
      if (rows.length > 0) {
        await supabase.from(table).insert(rows.map(row => ({ ...row, equipment_id: id }))).throwOnError();
      }
    };

    // Profiles are kept when the equipment is no longer a weapon
    if (data.equipment_type === 'weapon') {
      await replaceRows('weapon_profiles', (data.weapon_profiles as WeaponProfileInput[]).map(profile => ({
        profile_name: profile.profile_name.trim(),
        range_short: profile.range_short,
        range_long: profile.range_long,
        acc_short: profile.acc_short,
        acc_long: profile.acc_long,
        strength: profile.strength,
        ap: profile.ap,
        damage: profile.damage,
        // Nullable, unlike the columns above: NULL means the edition has no
        // Lethality characteristic rather than an unfilled one
        lethality: profile.lethality || null,
        ammo: profile.ammo,
        traits: profile.traits,
        // Without another weapon picked, the profile belongs to this one
        weapon_group_id: profile.weapon_group_id || id,
        sort_order: profile.sort_order
      })));
    }

    await replaceRows('fighter_type_equipment', (data.fighter_type_grants as FighterTypeGrant[]).map(grant => ({
      fighter_type_id: grant.fighter_type_id,
      gang_type_id: grant.gang_type_id,
      gang_origin_id: grant.gang_origin_id,
      gang_subtype_id: grant.gang_subtype_id,
      fighter_subtype: grant.fighter_subtype,
      fighter_specialisation_id: grant.fighter_specialisation_id ?? null,
      excluded: grant.excluded,
      updated_at: new Date().toISOString()
    })), scopeToFighterTypeGrants);

    await replaceRows('equipment_discounts', (data.gang_costs as EquipmentGangCost[]).map(row => ({
      gang_type_id: row.gang_type_id,
      gang_origin_id: row.gang_origin_id,
      adjusted_cost: row.adjusted_cost
    })), scopeToGangCosts);

    await replaceRows('equipment_availability', (data.gang_availabilities as EquipmentGangAvailability[]).map(row => ({
      gang_type_id: row.gang_type_id,
      gang_origin_id: row.gang_origin_id,
      gang_subtype_id: row.gang_subtype_id,
      availability: row.availability,
      exclusive: row.exclusive
    })));

    await replaceRows('count_limits', (data.count_limits as CountLimit[]).map(row => ({
      gang_type_id: row.gang_type_id,
      gang_origin_id: row.gang_origin_id,
      gang_subtype_id: row.gang_subtype_id,
      for_fighter_type_id: row.for_fighter_type_id ?? null,
      min_count: row.min_count,
      max_count: row.max_count,
      updated_at: new Date().toISOString()
    })));

    await replaceRows('trading_post_equipment', (data.trading_post_ids as string[]).map(trading_post_type_id => ({
      trading_post_type_id
    })));

    await saveFighterEffects(supabase, id, data.edition_id, data.fighter_effects);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(`Error ${action} equipment:`, error);
    return NextResponse.json(
      {
        error: `Error ${action} equipment`,
        details: error instanceof Error ? error.message : 'Unknown error'
      },
      { status: 500 }
    );
  }
}

/**
 * Effects are updated in place, never deleted and inserted again: the effects fighters
 * already carry point at these rows and are deleted along with them.
 */
async function saveFighterEffects(supabase: Supabase, equipmentId: string, editionId: string, effects: FighterEffectType[]) {
  // The form gives an effect it adds a temp- id
  const isNew = (effect: FighterEffectType) => effect.id.startsWith('temp-');

  const keptIds = effects.filter(effect => !isNew(effect)).map(effect => effect.id);
  let removed = supabase
    .from('fighter_effect_types')
    .delete()
    .eq('type_specific_data->>equipment_id', equipmentId);
  if (keptIds.length > 0) {
    removed = removed.not('id', 'in', `(${keptIds.join(',')})`);
  }
  await removed.throwOnError();

  for (const effect of effects) {
    const effectRow = {
      effect_name: effect.effect_name,
      fighter_effect_category_id: effect.fighter_effect_category_id,
      type_specific_data: { ...effect.type_specific_data, equipment_id: equipmentId },
      sort_order: effect.sort_order ?? null,
      edition_id: editionId
    };

    let effectId = effect.id;
    if (isNew(effect)) {
      const { data: inserted } = await supabase
        .from('fighter_effect_types')
        .insert(effectRow)
        .select('id')
        .single()
        .throwOnError();
      effectId = inserted.id;
    } else {
      await supabase.from('fighter_effect_types').update(effectRow).eq('id', effectId).throwOnError();
      await supabase.from('fighter_effect_type_modifiers').delete().eq('fighter_effect_type_id', effectId).throwOnError();
    }

    if (effect.modifiers.length > 0) {
      await supabase
        .from('fighter_effect_type_modifiers')
        .insert(effect.modifiers.map(modifier => ({
          fighter_effect_type_id: effectId,
          stat_name: modifier.stat_name,
          default_numeric_value: modifier.default_numeric_value,
          operation: modifier.operation || 'add'
        })))
        .throwOnError();
    }
  }
}
