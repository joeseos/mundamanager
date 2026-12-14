import { NextResponse } from 'next/server'
import { createClient } from "@/utils/supabase/server";
import { checkAdmin } from "@/utils/auth";
import { WeaponProfileInput, EquipmentAvailability, EquipmentOriginAvailability, EquipmentSubtypeAvailability, GangAdjustedCost, GangOriginAdjustedCost } from "@/types/equipment";
import { CountLimit, FighterTypeGrant } from "@/types/fighter-type";
import {
  FighterEffectType,
  FighterEffectTypeModifier,
  FighterEffectCategory
} from "@/types/fighter-effect";
import { isValidTradePoints } from "@/utils/campaigns/resources";
import { fetchAllRows } from "@/utils/supabase/fetch-all-rows";

interface FighterTypeEquipment {
  fighter_type_id: string;
  equipment_id: string;
}

/**
 * The rows this screen owns: every grant and deny except vehicle and custom fighter type rows,
 * which belong to other screens. The save deletes everything it reads, so read and delete
 * share this scope.
 */
function scopeToFighterTypeGrants<T>(query: T): T {
  return ['vehicle_type_id', 'custom_fighter_type_id']
    .reduce((q, column) => q.is(column, null), query as any) as T;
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
      // Fetch equipment details
      const { data: equipment, error } = await supabase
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
        .single();

      if (error) throw error;

      // First fetch the adjustedCosts (gang type-based)
      const { data: adjustedCosts, error: adjustedCostsError } = await supabase
        .from('equipment_discounts')
        .select('adjusted_cost, gang_type_id')
        .eq('equipment_id', id)
        .is('fighter_type_id', null)
        .not('gang_type_id', 'is', null);

      if (adjustedCostsError) throw adjustedCostsError;

      // Fetch gang origin adjusted costs
      const { data: originAdjustedCosts, error: originAdjustedCostsError } = await supabase
        .from('equipment_discounts')
        .select(`
          adjusted_cost,
          gang_origin_id,
          gang_origins!gang_origin_id (
            origin_name
          )
        `)
        .eq('equipment_id', id)
        .is('fighter_type_id', null)
        .not('gang_origin_id', 'is', null);

      if (originAdjustedCostsError) {
        console.warn('Error fetching origin adjusted costs from equipment_discounts:', originAdjustedCostsError);
      }

      // Fetch equipment availabilities (gang-based)
      const { data: availabilities, error: availabilitiesError } = await supabase
        .from('equipment_availability')
        .select('availability, gang_type_id, exclusive')
        .eq('equipment_id', id)
        .not('gang_type_id', 'is', null);

      // Don't throw error if the query fails or returns empty, just log it
      if (availabilitiesError) {
        console.warn('Error fetching from equipment_availability:', availabilitiesError);
      }

      // Fetch equipment origin availabilities (gang origin-based)
      const { data: originAvailabilities, error: originAvailabilitiesError } = await supabase
        .from('equipment_availability')
        .select(`
          availability,
          gang_origin_id,
          gang_origins!gang_origin_id (
            origin_name
          )
        `)
        .eq('equipment_id', id)
        .not('gang_origin_id', 'is', null);

      // Don't throw error if the query fails or returns empty, just log it
      if (originAvailabilitiesError) {
        console.warn('Error fetching origin availabilities from equipment_availability:', originAvailabilitiesError);
      }

      // Fetch equipment subtype availabilities (gang subtype-based)
      const { data: subtypeAvailabilities, error: subtypeAvailabilitiesError } = await supabase
        .from('equipment_availability')
        .select(`
          availability,
          gang_subtype_id,
          gang_subtype_types!gang_subtype_id (
            subtype
          )
        `)
        .eq('equipment_id', id)
        .not('gang_subtype_id', 'is', null);

      // Don't throw error if the query fails or returns empty, just log it
      if (subtypeAvailabilitiesError) {
        console.warn('Error fetching subtype availabilities from equipment_availability:', subtypeAvailabilitiesError);
      }

      // Fetch trading post associations
      const { data: tradingPostAssociations, error: tradingPostError } = await supabase
        .from('trading_post_equipment')
        .select('trading_post_type_id')
        .eq('equipment_id', id);

      // Don't throw error if the query fails, just log it
      if (tradingPostError) {
        console.warn('Error fetching trading post associations:', tradingPostError);
      }

      // Then fetch all gang types
      const { data: gangTypes, error: gangTypesError } = await supabase
        .from('gang_types')
        .select('id, gang_type');

      if (gangTypesError) throw gangTypesError;

      // Create a map of gang type IDs to names
      const gangTypeMap = new Map(
        gangTypes.map((gt: { id: string; gang_type: string }) => 
          [gt.id, gt.gang_type]
        )
      );

      // Format the adjustedCosts with null check
      interface AdjustedCostData {
        adjusted_cost: string;
        gang_type_id: string | null;
      }

      const formattedAdjustedCosts = (adjustedCosts as AdjustedCostData[] || [])
        .filter(d => d.gang_type_id !== null)
        .map(d => ({
          gang_type: gangTypeMap.get(d.gang_type_id!) || '',
          gang_type_id: d.gang_type_id!,
          adjusted_cost: parseInt(d.adjusted_cost)
        }));

      // Format the origin adjusted costs
      interface OriginAdjustedCostData {
        adjusted_cost: string;
        gang_origin_id: string | null;
        gang_origins: { origin_name: string } | null;
      }

      const formattedOriginAdjustedCosts = (originAdjustedCosts || [])
        .filter((d: any) => d && d.gang_origin_id !== null && d.gang_origins)
        .map((d: any) => ({
          origin_name: d.gang_origins.origin_name,
          gang_origin_id: d.gang_origin_id,
          adjusted_cost: parseInt(d.adjusted_cost)
        }));

      // Format the availabilities with null check
      interface AvailabilityData {
        availability: string | null;
        gang_type_id: string | null;
        exclusive?: boolean;
      }

      const formattedAvailabilities = (availabilities as AvailabilityData[] || [])
        .filter(a => a && a.gang_type_id !== null)
        .map(a => ({
          gang_type: gangTypeMap.get(a.gang_type_id!) || '',
          gang_type_id: a.gang_type_id!,
          availability: a.availability,
          exclusive: a.exclusive ?? false
        }));

      // Format the origin availabilities
      interface OriginAvailabilityData {
        availability: string;
        gang_origin_id: string | null;
        gang_origins: { origin_name: string } | null;
      }

      const formattedOriginAvailabilities = (originAvailabilities || [])
        .filter((a: any) => a && a.gang_origin_id !== null && a.gang_origins)
        .map((a: any) => ({
          origin_name: a.gang_origins.origin_name,
          gang_origin_id: a.gang_origin_id,
          availability: a.availability
        }));

      // Format the subtype availabilities
      interface SubtypeAvailabilityData {
        availability: string;
        gang_subtype_id: string | null;
        gang_subtype_types: { subtype: string } | null;
      }

      const formattedSubtypeAvailabilities = (subtypeAvailabilities || [])
        .filter((a: any) => a && a.gang_subtype_id !== null && a.gang_subtype_types)
        .map((a: any) => ({
          subtype: a.gang_subtype_types.subtype,
          gang_subtype_id: a.gang_subtype_id,
          availability: a.availability
        }));

      // Format trading post associations
      const tradingPostIds = (tradingPostAssociations || []).map(tp => tp.trading_post_type_id);

      // Fetch trading post types for the component to display names
      const { data: tradingPostTypes, error: tradingPostTypesError } = await supabase
        .from('trading_post_types')
        .select('id, trading_post_name, edition_id')
        .order('trading_post_name');

      // Don't throw error if the query fails, just log it
      if (tradingPostTypesError) {
        console.warn('Error fetching trading post types:', tradingPostTypesError);
      }

      // Fetch fighter effects for this equipment
      let fighterEffects: FighterEffectType[] = [];
      let fighterEffectCategories: FighterEffectCategory[] = [];
      
      try {
        // Fetch fighter effect categories first
        const { data: categories, error: categoriesError } = await supabase
          .from('fighter_effect_categories')
          .select('id, category_name')
          .order('category_name');

        if (categoriesError) {
          console.warn('Error fetching fighter effect categories:', categoriesError);
        } else {
          fighterEffectCategories = categories || [];
        }

        // Fetch fighter effects for this equipment
        const { data: effects, error: effectsError } = await supabase
          .from('fighter_effect_types')
          .select(`
            id,
            effect_name,
            fighter_effect_category_id,
            type_specific_data,
            sort_order,
            fighter_effect_type_modifiers (
              id,
              stat_name,
              default_numeric_value,
              operation
            )
          `)
          .eq('type_specific_data->>equipment_id', id)
          .order('sort_order', { ascending: true, nullsFirst: false });

        if (effectsError) {
          console.warn('Error fetching fighter effects:', effectsError);
        } else {
          // Transform the data structure to match what the component expects
          fighterEffects = (effects || []).map((effect: any) => ({
            id: effect.id,
            effect_name: effect.effect_name,
            fighter_effect_category_id: effect.fighter_effect_category_id,
            type_specific_data: effect.type_specific_data,
            sort_order: effect.sort_order ?? null,
            modifiers: effect.fighter_effect_type_modifiers || []
          }));
        }
      } catch (error) {
        console.warn('Error in fighter effects fetch:', error);
      }

      // Fetch weapon profiles if this is a weapon
      let weaponProfiles: any[] = [];
      if (equipment.equipment_type === 'weapon') {
        try {
          const { data: profiles, error: profilesError } = await supabase
            .from('weapon_profiles')
            .select('*')
            .eq('equipment_id', id)
            .order('sort_order');

          if (profilesError) {
            console.warn('Error fetching weapon profiles:', profilesError);
          } else {
            weaponProfiles = profiles || [];
          }
        } catch (error) {
          console.warn('Error in weapon profiles fetch:', error);
        }
      }

      // Fetch all fighter types and which ones have this equipment
      let allFighterTypes: any[] = [];
      let fighterTypesWithEquipment: any[] = [];
      
      try {
        // Fetch all fighter types
        try {
          allFighterTypes = await fetchAllRows((from, to) =>
            supabase
              .from('fighter_types')
              .select(`
                id,
                fighter_type,
                gang_type,
                fighter_subtypes,
                fighter_variant,
                edition_id,
                fighter_specialisations(
                  specialisation_name
                )
              `)
              .order('gang_type')
              .order('fighter_type')
              .order('id')
              .range(from, to)
          );
        } catch (fighterTypesError) {
          console.warn('Error fetching fighter types:', fighterTypesError);
        }

        // Fetch fighter types that have this equipment
        try {
          fighterTypesWithEquipment = await fetchAllRows((from, to) =>
            scopeToFighterTypeGrants(
              supabase
                .from('fighter_type_equipment')
                .select('fighter_type_id, gang_type_id, gang_origin_id, gang_subtype_id, fighter_subtype, fighter_specialisation_id, excluded')
                .eq('equipment_id', id)
            )
              .order('fighter_type_id')
              .order('id')
              .range(from, to)
          );
        } catch (equipmentFighterTypesError) {
          console.warn('Error fetching fighter types with equipment:', equipmentFighterTypesError);
        }
      } catch (error) {
        console.warn('Error in fighter types fetch:', error);
      }

      // Fetch all equipment for the grants dropdown; clients filter by edition_id
      let allEquipment: { id: string; equipment_name: string; edition_id?: string | null }[] = [];
      try {
        allEquipment = await fetchAllRows((from, to) =>
          supabase
            .from('equipment')
            .select('id, equipment_name, edition_id')
            .order('equipment_name')
            .order('id')
            .range(from, to)
        );
      } catch (error) {
        console.warn('Error fetching equipment for grants dropdown:', error);
      }

      return NextResponse.json({
        ...equipment,
        gang_adjusted_costs: formattedAdjustedCosts,
        gang_origin_adjusted_costs: formattedOriginAdjustedCosts || [],
        equipment_availabilities: formattedAvailabilities || [],
        equipment_origin_availabilities: formattedOriginAvailabilities || [],
        equipment_subtype_availabilities: formattedSubtypeAvailabilities || [],
        trading_post_associations: tradingPostIds,
        trading_post_types: tradingPostTypes || [],
        fighter_effects: fighterEffects,
        fighter_effect_categories: fighterEffectCategories,
        weapon_profiles: weaponProfiles,
        all_fighter_types: allFighterTypes,
        fighter_types_with_equipment: fighterTypesWithEquipment,
        all_equipment: allEquipment || [],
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

export async function POST(request: Request) {
  const supabase = await createClient();

  try {
    const isAdmin = await checkAdmin(supabase);
    if (!isAdmin) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const data = await request.json();
    const {
      equipment_name,
      availability,
      cost,
      trade_points,
      variants,
      equipment_category_id,
      equipment_type,
      core_equipment,
      weapon_profiles,
      fighter_types,
      gang_adjusted_costs,
      equipment_availabilities,
      edition_id
    } = data;

    // First get the category name from the ID
    const { data: categoryData, error: categoryError } = await supabase
      .from('equipment_categories')
      .select('category_name')
      .eq('id', equipment_category_id)
      .single();

    if (categoryError) throw categoryError;

    const normalizedTradePoints = normalizeAdminTradePoints(trade_points);
    if (!normalizedTradePoints.ok) {
      return NextResponse.json({ error: normalizedTradePoints.error }, { status: 400 });
    }

    // Create the equipment
    const { data: equipment, error: equipmentError } = await supabase
      .from('equipment')
      .insert({
        equipment_name: equipment_name.trimEnd(),
        availability: availability.trimEnd(),
        cost,
        trade_points: normalizedTradePoints.value,
        variants,
        equipment_category: categoryData.category_name,
        equipment_category_id,
        equipment_type: equipment_type.toLowerCase(),
        core_equipment,
        edition_id: edition_id || null
      })
      .select()
      .single();

    if (equipmentError) throw equipmentError;

    // If this is a weapon and has profiles, insert them
    if (equipment_type.toLowerCase() === 'weapon' && weapon_profiles && weapon_profiles.length > 0) {
      const weaponId = equipment.id;
      const cleanedWeaponProfiles = weapon_profiles.map((profile: WeaponProfileInput) => ({
        ...profile,
        equipment_id: weaponId,
        profile_name: profile.profile_name.trimEnd(),
        // Set weapon_group_id to either the selected weapon's ID or this weapon's ID
        weapon_group_id: profile.weapon_group_id || weaponId,
        // Properly handle explicit null values
        range_short: profile.range_short === null ? '' : profile.range_short || '',
        range_long: profile.range_long === null ? '' : profile.range_long || '',
        acc_short: profile.acc_short === null ? '' : profile.acc_short || '',
        acc_long: profile.acc_long === null ? '' : profile.acc_long || '',
        strength: profile.strength === null ? '' : profile.strength || '',
        ap: profile.ap === null ? '' : profile.ap || '',
        damage: profile.damage === null ? '' : profile.damage || '',
        // Nullable, unlike the columns above: NULL means the edition has no
        // Lethality characteristic rather than an unfilled one
        lethality: profile.lethality || null,
        ammo: profile.ammo === null ? '' : profile.ammo || '',
        traits: profile.traits === null ? '' : profile.traits || ''
      }));

      const { error: profileError } = await supabase
        .from('weapon_profiles')
        .insert(cleanedWeaponProfiles);

      if (profileError) throw profileError;
    }

    // Handle fighter types if provided
    if (fighter_types && fighter_types.length > 0) {
      const { error: fighterTypesError } = await supabase
        .from('fighter_type_equipment')
        .insert(
          fighter_types.map((fighter_type_id: string) => ({
            fighter_type_id,
            equipment_id: equipment.id,
            updated_at: new Date().toISOString()
          }))
        );
      
      if (fighterTypesError) throw fighterTypesError;
    }

    // Handle gang adjustedCosts if provided
    if (gang_adjusted_costs && gang_adjusted_costs.length > 0) {
      const adjustedCostRecords = gang_adjusted_costs.map((adjusted_cost: Pick<GangAdjustedCost, 'gang_type_id' | 'adjusted_cost'>) => ({
        equipment_id: equipment.id,
        gang_type_id: adjusted_cost.gang_type_id,
        adjusted_cost: adjusted_cost.adjusted_cost.toString(),
        fighter_type_id: null
      }));

      const { error: adjustedCostsError } = await supabase
        .from('equipment_discounts')
        .insert(adjustedCostRecords);
      
      if (adjustedCostsError) throw adjustedCostsError;
    }

    // Handle equipment availabilities if provided
    if (equipment_availabilities && equipment_availabilities.length > 0) {
      const availabilityRecords = equipment_availabilities.map((avail: Pick<EquipmentAvailability, 'gang_type_id' | 'availability' | 'exclusive'>) => ({
        equipment_id: equipment.id,
        gang_type_id: avail.gang_type_id,
        availability: avail.availability ? avail.availability.trimEnd() : null,
        exclusive: avail.exclusive ?? false
      }));

      const { error: availabilityError } = await supabase
        .from('equipment_availability')
        .insert(availabilityRecords);
      
      // Log but don't throw on insert error for availabilities
      if (availabilityError) {
        console.warn('Error inserting into equipment_availability:', availabilityError);
      }
    }

    return NextResponse.json(equipment);
  } catch (error) {
    console.error('Error in POST equipment:', error);
    return NextResponse.json(
      { 
        error: 'Failed to create equipment',
        details: error instanceof Error ? error.message : 'Unknown error'
      },
      { status: 500 }
    );
  }
}

export async function PATCH(request: Request) {
  const supabase = await createClient();
  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');

  if (!id) {
    return NextResponse.json({ error: 'Equipment ID is required' }, { status: 400 });
  }

  try {
    const isAdmin = await checkAdmin(supabase);
    if (!isAdmin) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const data = await request.json();
    const {
      equipment_name,
      availability,
      cost,
      trade_points,
      variants,
      equipment_category,
      equipment_category_id,
      equipment_type,
      core_equipment,
      is_editable,
      is_consumable,
      stash_only,
      weapon_profiles,
      fighter_type_grants,
      gang_adjusted_costs,
      gang_origin_adjusted_costs,
      equipment_availabilities,
      equipment_origin_availabilities,
      equipment_subtype_availabilities,
      fighter_effects,
      grants_equipment,
      edition_id,
      count_limits
    } = data;

    const normalizedTradePoints = normalizeAdminTradePoints(trade_points);
    if (!normalizedTradePoints.ok) {
      return NextResponse.json({ error: normalizedTradePoints.error }, { status: 400 });
    }

    // Update equipment
    const { error: equipmentError } = await supabase
      .from('equipment')
      .update({
        equipment_name,
        availability,
        cost,
        trade_points: normalizedTradePoints.value,
        variants,
        equipment_category,
        equipment_category_id,
        equipment_type,
        core_equipment,
        grants_equipment: grants_equipment || null,
        is_editable,
        is_consumable: is_consumable ?? false,
        stash_only: stash_only ?? false,
        edition_id: edition_id || null,
        updated_at: new Date().toISOString()
      })
      .eq('id', id);

    if (equipmentError) throw equipmentError;

    // Handle weapon profiles if this is a weapon
    if (equipment_type === 'weapon' && weapon_profiles) {
      // Delete existing profiles
      const { error: deleteError } = await supabase
        .from('weapon_profiles')
        .delete()
        .eq('equipment_id', id);

      if (deleteError) throw deleteError;

      // Insert new profiles
      if (weapon_profiles.length > 0) {
        const { error: profilesError } = await supabase
          .from('weapon_profiles')
          .insert(
            weapon_profiles.map((profile: WeaponProfileInput) => ({
              equipment_id: id,
              profile_name: profile.profile_name.trimEnd(),
              range_short: profile.range_short,
              range_long: profile.range_long,
              acc_short: profile.acc_short,
              acc_long: profile.acc_long,
              strength: profile.strength,
              ap: profile.ap,
              damage: profile.damage,
              lethality: profile.lethality || null,
              ammo: profile.ammo,
              traits: profile.traits,
              weapon_group_id: profile.weapon_group_id || id,
              sort_order: profile.sort_order
            }))
          );

        if (profilesError) throw profilesError;
      }
    }

    // Handle fighter type associations
    if (fighter_type_grants !== undefined) {
      const { error: deleteError } = await scopeToFighterTypeGrants(
        supabase
          .from('fighter_type_equipment')
          .delete()
          .eq('equipment_id', id)
      );

      if (deleteError) throw deleteError;

      if (Array.isArray(fighter_type_grants) && fighter_type_grants.length > 0) {
        // fighter_type_equipment_fighter_scope_uidx is NULLS NOT DISTINCT, so a
        // repeated scope is a unique violation rather than a no-op.
        const seen = new Set<string>();
        const grantRecords = (fighter_type_grants as FighterTypeGrant[])
          .map(grant => ({
            fighter_type_id: grant.fighter_type_id ?? null,
            equipment_id: id,
            gang_type_id: grant.gang_type_id ?? null,
            gang_origin_id: grant.gang_origin_id ?? null,
            gang_subtype_id: grant.gang_subtype_id ?? null,
            fighter_subtype: grant.fighter_subtype ?? null,
            fighter_specialisation_id: grant.fighter_specialisation_id ?? null,
            excluded: grant.excluded ?? false,
            updated_at: new Date().toISOString()
          }))
          .filter(record => {
            const key = [
              record.fighter_type_id, record.gang_type_id, record.gang_origin_id,
              record.gang_subtype_id, record.fighter_subtype, record.fighter_specialisation_id
            ].map(part => part ?? '').join('|');
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });

        const { error: insertError } = await supabase
          .from('fighter_type_equipment')
          .insert(grantRecords);

        if (insertError) throw insertError;
      }
    }

    // Handle Gang adjustedCosts
    if (gang_adjusted_costs) {
      // First, delete existing gang type adjustedCosts for this equipment
      const { error: deleteError } = await supabase
        .from('equipment_discounts')
        .delete()
        .eq('equipment_id', id)
        .is('fighter_type_id', null)
        .not('gang_type_id', 'is', null);

      if (deleteError) throw deleteError;

      // If there are new adjustedCosts to add
      if (gang_adjusted_costs.length > 0) {
        // Add type for the adjusted_cost in the map function
        const adjustedCostRecords = gang_adjusted_costs.map((adjusted_cost: Pick<GangAdjustedCost, 'gang_type_id' | 'adjusted_cost'>) => ({
          equipment_id: id,
          gang_type_id: adjusted_cost.gang_type_id,
          adjusted_cost: adjusted_cost.adjusted_cost.toString(),
          fighter_type_id: null,
          gang_origin_id: null
        }));

        if (adjustedCostRecords.length > 0) {
          const { error: insertError } = await supabase
            .from('equipment_discounts')
            .insert(adjustedCostRecords);

          if (insertError) throw insertError;
        }
      }
    }

    // Handle Gang origin adjustedCosts
    if (gang_origin_adjusted_costs !== undefined) {
      // First, delete existing gang origin adjustedCosts for this equipment
      const { error: deleteError } = await supabase
        .from('equipment_discounts')
        .delete()
        .eq('equipment_id', id)
        .is('fighter_type_id', null)
        .not('gang_origin_id', 'is', null);

      // Log but don't throw on delete error
      if (deleteError) {
        console.warn('Error deleting gang origin costs from equipment_discounts:', deleteError);
      }

      // If there are new origin adjustedCosts to add
      if (Array.isArray(gang_origin_adjusted_costs) && gang_origin_adjusted_costs.length > 0) {
        const originAdjustedCostRecords = gang_origin_adjusted_costs.map((adjusted_cost: Pick<GangOriginAdjustedCost, 'gang_origin_id' | 'adjusted_cost'>) => ({
          equipment_id: id,
          gang_origin_id: adjusted_cost.gang_origin_id,
          adjusted_cost: adjusted_cost.adjusted_cost.toString(),
          fighter_type_id: null,
          gang_type_id: null
        }));

        if (originAdjustedCostRecords.length > 0) {
          const { error: insertError } = await supabase
            .from('equipment_discounts')
            .insert(originAdjustedCostRecords);

          // Log but don't throw on insert error
          if (insertError) {
            console.warn('Error inserting gang origin costs into equipment_discounts:', insertError);
          }
        }
      }
    }

    // Handle equipment availabilities
    if (equipment_availabilities !== undefined) {
      // First, delete all existing gang type availabilities for this equipment
      const { error: deleteError } = await supabase
        .from('equipment_availability')
        .delete()
        .eq('equipment_id', id)
        .not('gang_type_id', 'is', null);

      // Log but don't throw on delete error
      if (deleteError) {
        console.warn('Error deleting gang type availabilities from equipment_availability:', deleteError);
      }

      // If there are new availabilities to add
      if (Array.isArray(equipment_availabilities) && equipment_availabilities.length > 0) {
        const availabilityRecords = equipment_availabilities.map((avail: Pick<EquipmentAvailability, 'gang_type_id' | 'availability' | 'exclusive'>) => ({
          equipment_id: id,
          gang_type_id: avail.gang_type_id,
          availability: avail.availability ? avail.availability.trimEnd() : null,
          gang_origin_id: null,
          exclusive: avail.exclusive ?? false
        }));

        if (availabilityRecords.length > 0) {
          const { error: insertError } = await supabase
            .from('equipment_availability')
            .insert(availabilityRecords);

          // Log but don't throw on insert error
          if (insertError) {
            console.warn('Error inserting gang type availabilities into equipment_availability:', insertError);
          }
        }
      }
    }

    // Handle equipment origin availabilities
    if (equipment_origin_availabilities !== undefined) {
      // First, delete all existing gang origin availabilities for this equipment
      const { error: deleteError } = await supabase
        .from('equipment_availability')
        .delete()
        .eq('equipment_id', id)
        .not('gang_origin_id', 'is', null);

      // Log but don't throw on delete error
      if (deleteError) {
        console.warn('Error deleting gang origin availabilities from equipment_availability:', deleteError);
      }

      // If there are new origin availabilities to add
      if (Array.isArray(equipment_origin_availabilities) && equipment_origin_availabilities.length > 0) {
        const originAvailabilityRecords = equipment_origin_availabilities.map((avail: Pick<EquipmentOriginAvailability, 'gang_origin_id' | 'availability'>) => ({
          equipment_id: id,
          gang_origin_id: avail.gang_origin_id,
          availability: avail.availability.trimEnd(),
          gang_type_id: null
        }));

        if (originAvailabilityRecords.length > 0) {
          const { error: insertError } = await supabase
            .from('equipment_availability')
            .insert(originAvailabilityRecords);

          // Log but don't throw on insert error
          if (insertError) {
            console.warn('Error inserting gang origin availabilities into equipment_availability:', insertError);
          }
        }
      }
    }

    // Handle equipment subtype availabilities
    if (equipment_subtype_availabilities !== undefined) {
      // First, delete all existing gang subtype availabilities for this equipment
      const { error: deleteError } = await supabase
        .from('equipment_availability')
        .delete()
        .eq('equipment_id', id)
        .not('gang_subtype_id', 'is', null);

      // Log but don't throw on delete error
      if (deleteError) {
        console.warn('Error deleting gang subtype availabilities from equipment_availability:', deleteError);
      }

      // If there are new subtype availabilities to add
      if (Array.isArray(equipment_subtype_availabilities) && equipment_subtype_availabilities.length > 0) {
        const subtypeAvailabilityRecords = equipment_subtype_availabilities.map((avail: Pick<EquipmentSubtypeAvailability, 'gang_subtype_id' | 'availability'>) => ({
          equipment_id: id,
          gang_subtype_id: avail.gang_subtype_id,
          availability: avail.availability.trimEnd(),
          gang_type_id: null,
          gang_origin_id: null
        }));

        if (subtypeAvailabilityRecords.length > 0) {
          const { error: insertError } = await supabase
            .from('equipment_availability')
            .insert(subtypeAvailabilityRecords);

          // Log but don't throw on insert error
          if (insertError) {
            console.warn('Error inserting gang subtype availabilities into equipment_availability:', insertError);
          }
        }
      }
    }

    // Only when sent: a client whose limits never loaded sends none, and must not wipe them.
    if (Array.isArray(count_limits)) {
      const { error: deleteCountLimitsError } = await supabase
        .from('count_limits')
        .delete()
        .eq('equipment_id', id);

      if (deleteCountLimitsError) {
        console.error('Error deleting existing count limits:', deleteCountLimitsError);
        throw deleteCountLimitsError;
      }

      if (count_limits.length > 0) {
        const countLimitRecords = (count_limits as CountLimit[]).map(row => ({
          equipment_id: id,
          gang_type_id: row.gang_type_id ?? null,
          gang_origin_id: row.gang_origin_id ?? null,
          gang_subtype_id: row.gang_subtype_id ?? null,
          for_fighter_type_id: row.for_fighter_type_id ?? null,
          min_count: row.min_count ?? null,
          max_count: row.max_count ?? null,
          updated_at: new Date().toISOString()
        }));

        const { error: insertCountLimitsError } = await supabase
          .from('count_limits')
          .insert(countLimitRecords);

        if (insertCountLimitsError) {
          console.error('Error inserting count limits:', insertCountLimitsError);
          throw insertCountLimitsError;
        }
      }
    }

    // Handle fighter effects if provided
    if (fighter_effects !== undefined) {

      if (Array.isArray(fighter_effects)) {
        // Get existing effect IDs for this equipment to determine what to delete
        const { data: existingEffects, error: fetchError } = await supabase
          .from('fighter_effect_types')
          .select('id, effect_name, type_specific_data')
          .eq('type_specific_data->>equipment_id', id);

        // If the JSON operator query fails or returns no results, try a broader query
        let finalExistingEffects = existingEffects;
        if (!existingEffects || existingEffects.length === 0) {
          const { data: allEffects, error: allEffectsError } = await supabase
            .from('fighter_effect_types')
            .select('id, effect_name, type_specific_data')
            .not('type_specific_data', 'is', null);

          if (!allEffectsError && allEffects) {
            // Filter manually for effects that have this equipment_id
            finalExistingEffects = allEffects.filter(effect => {
              try {
                const typeData = effect.type_specific_data;
                return typeData && 
                       typeof typeData === 'object' && 
                       'equipment_id' in typeData && 
                       typeData.equipment_id === id;
              } catch (e) {
                console.error('Error parsing type_specific_data:', e);
                return false;
              }
            });
          }
        }

        if (finalExistingEffects && finalExistingEffects.length > 0) {
          // Create a set of current effect IDs from the request
          const currentEffectIds = new Set(fighter_effects.map(effect => effect.id));
          
          // Find effects to delete (existing effects not in the current list)
          const effectsToDelete = (finalExistingEffects || [])
            .filter(existing => existing.id && !currentEffectIds.has(existing.id))
            .map(effect => effect.id);
          
          // Delete effects that are no longer in the list
          if (effectsToDelete.length > 0) {
            
            // First delete associated modifiers
            for (const effectId of effectsToDelete) {
              const { error: deleteModifiersError } = await supabase
                .from('fighter_effect_type_modifiers')
                .delete()
                .eq('fighter_effect_type_id', effectId);
              
              if (deleteModifiersError) {
                console.error('Error deleting modifiers for effect', effectId, ':', deleteModifiersError);
              }
            }
            
            // Then delete the effects themselves
            const { error: deleteEffectsError } = await supabase
              .from('fighter_effect_types')
              .delete()
              .in('id', effectsToDelete);
            
            if (deleteEffectsError) {
              console.error('Error deleting effects:', deleteEffectsError);
            }
          } else if (fighter_effects.length === 0 && finalExistingEffects && finalExistingEffects.length > 0) {
            // Special case: if fighter_effects is empty but we have existing effects, delete all
            const allEffectIds = finalExistingEffects.map(effect => effect.id);
            
            // First delete associated modifiers
            for (const effectId of allEffectIds) {
              const { error: deleteModifiersError } = await supabase
                .from('fighter_effect_type_modifiers')
                .delete()
                .eq('fighter_effect_type_id', effectId);
              
              if (deleteModifiersError) {
                console.error('Error deleting modifiers for effect', effectId, ':', deleteModifiersError);
              }
            }
            
            // Then delete all effects
            const { error: deleteAllEffectsError } = await supabase
              .from('fighter_effect_types')
              .delete()
              .in('id', allEffectIds);
            
            if (deleteAllEffectsError) {
              console.error('Error deleting all effects:', deleteAllEffectsError);
            }
          }
        }
      }

      // Process fighter effects (only if there are effects to process)
      if (fighter_effects.length > 0) {
        for (const effect of fighter_effects) {
          const isNewEffect = effect.id.indexOf('temp-') === 0;
          
          if (isNewEffect) {
            // Create new effect
            
            // Create fighter effect type
            const { data: newEffect, error: createEffectError } = await supabase
              .from('fighter_effect_types')
              .insert({
                effect_name: effect.effect_name,
                fighter_effect_category_id: effect.fighter_effect_category_id,
                type_specific_data: effect.type_specific_data || { equipment_id: id },
                sort_order: effect.sort_order ?? null,
                edition_id
              })
              .select()
              .single();
            
            if (createEffectError) {
              console.error('Error creating fighter effect:', createEffectError);
              continue; // Skip to next effect
            }
            
            // Create modifiers for this effect
            if (effect.modifiers && effect.modifiers.length > 0) {
              const modifiersToCreate = effect.modifiers.map((modifier: any) => ({
                fighter_effect_type_id: newEffect.id,
                stat_name: modifier.stat_name,
                default_numeric_value: modifier.default_numeric_value,
                operation: modifier.operation || 'add'
              }));
              
              const { error: createModifiersError } = await supabase
                .from('fighter_effect_type_modifiers')
                .insert(modifiersToCreate);
              
              if (createModifiersError) {
                console.error('Error creating modifiers:', createModifiersError);
              }
            }
          } else {
            // Handle existing effect and its modifiers
            
            // First update the effect
            const { error: updateEffectError } = await supabase
              .from('fighter_effect_types')
              .update({
                effect_name: effect.effect_name,
                fighter_effect_category_id: effect.fighter_effect_category_id,
                type_specific_data: effect.type_specific_data || { equipment_id: id },
                sort_order: effect.sort_order ?? null,
                edition_id
              })
              .eq('id', effect.id);
            
            if (updateEffectError) {
              console.error('Error updating fighter effect:', updateEffectError);
              continue; // Skip to next effect
            }
            
            if (effect.modifiers) {
              // Get existing modifiers for this effect
              const { data: existingModifiers, error: fetchModifiersError } = await supabase
                .from('fighter_effect_type_modifiers')
                .select('id')
                .eq('fighter_effect_type_id', effect.id);
              
              if (fetchModifiersError) {
                console.error('Error fetching existing modifiers:', fetchModifiersError);
              } else {
                // Create a set of current modifier IDs from the request
                const currentModifierIds = new Set(
                  effect.modifiers
                    .filter((mod: any) => mod.id && mod.id.indexOf('temp-') !== 0)
                    .map((mod: any) => mod.id)
                );
                
                // Find modifiers to delete (existing modifiers not in the current list)
                const modifiersToDelete = (existingModifiers || [])
                  .filter(existing => existing.id && !currentModifierIds.has(existing.id))
                  .map(modifier => modifier.id);
                
                // Delete modifiers that are no longer in the list
                if (modifiersToDelete.length > 0) {
                  
                  const { error: deleteModifiersError } = await supabase
                    .from('fighter_effect_type_modifiers')
                    .delete()
                    .in('id', modifiersToDelete);
                  
                  if (deleteModifiersError) {
                    console.error('Error deleting modifiers:', deleteModifiersError);
                  }
                }
              }
              
              // Handle individual modifiers
              for (const modifier of effect.modifiers) {
                const isNewModifier = !modifier.id || modifier.id.indexOf('temp-') === 0;
                
                if (isNewModifier) {
                  // Create new modifier
                  const { error: createModifierError } = await supabase
                    .from('fighter_effect_type_modifiers')
                    .insert({
                      fighter_effect_type_id: effect.id,
                      stat_name: modifier.stat_name,
                      default_numeric_value: modifier.default_numeric_value,
                      operation: modifier.operation || 'add'
                    });
                  
                  if (createModifierError) {
                    console.error('Error creating modifier:', createModifierError);
                  }
                } else {
                  // Update existing modifier
                  const { error: updateModifierError } = await supabase
                    .from('fighter_effect_type_modifiers')
                    .update({
                      stat_name: modifier.stat_name,
                      default_numeric_value: modifier.default_numeric_value,
                      operation: modifier.operation || 'add'
                    })
                    .eq('id', modifier.id);
                  
                  if (updateModifierError) {
                    console.error('Error updating modifier:', updateModifierError);
                  }
                }
              }
            }
          }
        }
      }
    }

    return NextResponse.json({ success: true });

  } catch (error) {
    console.error('Error updating equipment:', error);
    return NextResponse.json(
      { 
        error: 'Failed to update equipment',
        details: error instanceof Error ? error.message : 'Unknown error'
      },
      { status: 500 }
    );
  }
} 