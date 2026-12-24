import { NextResponse } from 'next/server'
import { createClient } from "@/utils/supabase/server";
import { checkAdmin } from "@/utils/auth";
import { fetchAllRows } from "@/utils/supabase/fetch-all-rows";
import { CountLimit, DefaultEquipmentRow, FighterTypeGrant } from "@/types/fighter-type";

function isNonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

/**
 * The rows this screen owns: grants that apply to the fighter type
 * unconditionally. Anything scoped belongs to the equipment admin and must not
 * be read here, because the save deletes everything it reads — so this is
 * applied to the reads and the delete alike.
 */
function scopeToUnscopedGrants<T>(query: T): T {
  return ['gang_origin_id', 'gang_subtype_id', 'gang_type_id', 'fighter_subtype', 'fighter_specialisation_id']
    .reduce((q, column) => q.is(column, null), query as any)
    .eq('excluded', false) as T;
}

/**
 * The availability rows this screen owns: those naming this fighter type, plus blanket subtype
 * rules on a subtype it carries. The save deletes everything it reads, so read and delete share
 * this scope.
 */
function scopeToOwnedAvailability<T>(query: T, fighterTypeId: string, subtypeNames: string[]): T {
  const blanket = subtypeNames.length > 0
    // Quoted so a name like "Transport (X)" survives the PostgREST filter grammar.
    ? `and(fighter_type_id.is.null,fighter_subtype.in.(${subtypeNames
        .map(name => `"${name.replace(/["\\]/g, '\\$&')}"`)
        .join(',')}))`
    : null;
  return (query as any).or(
    [`fighter_type_id.eq.${fighterTypeId}`, blanket].filter(Boolean).join(',')
  ) as T;
}

// One fighter type with its related records (?id=), or the list, optionally of one gang type
export async function GET(request: Request) {
  const supabase = await createClient();
  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');
  const gang_type_id = searchParams.get('gang_type_id');

  // Check admin authorization
  const isAdmin = await checkAdmin(supabase);
  if (!isAdmin) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    // If specific fighter type ID is provided
    if (id) {
      const { data: fighterType, error } = await supabase
        .from('fighter_types')
        .select(`
          id,
          fighter_type,
          gang_type_id,
          gang_type,
          edition_id,
          fighter_subtypes,
          fighter_specialisation_id,
          fighter_variant,
          cost,
          movement,
          weapon_skill,
          ballistic_skill,
          strength,
          toughness,
          wounds,
          initiative,
          leadership,
          cool,
          willpower,
          intelligence,
          attacks,
          save,
          starting_xp,
          special_rules,
          free_skill,
          is_gang_addition,
          is_spyrer,
          is_vehicle,
          is_dramatis_personae,
          alignment,
          delegation_cost,
          equipment_discounts:equipment_discounts(
            equipment_id,
            adjusted_cost
          ),
          count_limits!count_limits_fighter_type_id_fkey(
            gang_type_id,
            gang_origin_id,
            gang_subtype_id,
            min_count,
            max_count
          )
        `)
        .eq('id', id)
        .single();

      if (error) {
        console.error('Error fetching fighter type:', error);
        throw error;
      }

      // Independent of each other, so fetched together
      const [gangCostsResult, availabilityResult, equipmentSelectionResult, defaultsResult, equipmentListResult, skillAccessResult] = await Promise.all([
        supabase
          .from('fighter_type_gang_cost')
          .select('id, fighter_type_id, gang_type_id, adjusted_cost, gang_affiliation_id')
          .eq('fighter_type_id', id),
        scopeToOwnedAvailability(
          supabase
            .from('fighter_type_availability')
            .select('fighter_type_id, fighter_subtype, gang_type_id, gang_origin_id, gang_subtype_id, excluded'),
          id,
          (fighterType.fighter_subtypes ?? []) as string[]
        ),
        supabase
          .from('fighter_equipment_selections')
          .select('equipment_selection')
          .eq('fighter_type_id', id)
          .maybeSingle(),
        supabase
          .from('fighter_defaults')
          .select('id, equipment_id, skill_id, target_fighter_default_id')
          .eq('fighter_type_id', id),
        scopeToUnscopedGrants(
          supabase
            .from('fighter_type_equipment')
            .select('equipment_id')
            .eq('fighter_type_id', id)
        ),
        supabase
          .from('fighter_type_skill_access')
          .select('skill_type_id, access_level')
          .eq('fighter_type_id', id),
      ]);

      const relatedError = gangCostsResult.error || availabilityResult.error || equipmentSelectionResult.error
        || defaultsResult.error || equipmentListResult.error || skillAccessResult.error;
      if (relatedError) {
        console.error('Error fetching fighter type details:', relatedError);
        throw relatedError;
      }

      const defaults = defaultsResult.data ?? [];

      const formattedFighterType = {
        ...fighterType,
        default_equipment: defaults.filter(d => d.equipment_id).map(d => ({
          id: d.id,
          equipment_id: d.equipment_id,
          target_fighter_default_id: d.target_fighter_default_id,
        })),
        default_skills: defaults.filter(d => d.skill_id).map(d => d.skill_id),
        equipment_list: equipmentListResult.data?.map(e => e.equipment_id) || [],
        equipment_discounts: fighterType.equipment_discounts?.map(d => ({
          equipment_id: d.equipment_id,
          adjusted_cost: d.adjusted_cost
        })) || [],
        equipment_selection: equipmentSelectionResult.data?.equipment_selection || null,
        gang_type_costs: gangCostsResult.data || [],
        skill_access: skillAccessResult.data || [],
        availability: availabilityResult.data || [],
        count_limits: fighterType.count_limits || []
      };

      return NextResponse.json(formattedFighterType);
    }

    // Default case - fetch all fighter types, with optional gang filtering
    const fighterTypes = await fetchAllRows<any>((from, to) => {
      let query = supabase
        .from('fighter_types')
        .select(`
        id,
        fighter_type,
        gang_type_id,
        gang_type,
        edition_id,
        fighter_subtypes,
        fighter_specialisation_id,
        fighter_variant,
        fighter_specialisations(
          specialisation_name
        ),
        cost,
        movement,
        weapon_skill,
        ballistic_skill,
        strength,
        toughness,
        wounds,
        initiative,
        leadership,
        cool,
        willpower,
        intelligence,
        attacks,
        save,
        starting_xp,
        special_rules,
        free_skill,
        is_gang_addition,
        is_spyrer,
        is_vehicle,
        is_dramatis_personae,
        alignment,
        delegation_cost,
        equipment_discounts:equipment_discounts(
          equipment_id,
          adjusted_cost
        )
      `)
        .order('gang_type', { ascending: true })
        .order('fighter_type', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to);

      if (gang_type_id) {
        query = query.eq('gang_type_id', gang_type_id);
      }

      return query;
    });

    // Flatten the fighter_specialisations relation
    const processedFighterTypes = fighterTypes?.map((fighter: any) => ({
      ...fighter,
      fighter_specialisation: fighter.fighter_specialisations?.specialisation_name || null,
      fighter_specialisations: undefined
    }));

    return NextResponse.json(processedFighterTypes);

  } catch (error) {
    console.error('Error in GET fighter-types:', error);
    return NextResponse.json(
      { error: 'Failed to fetch fighter types' },
      { status: 500 }
    );
  }
}

// Create a fighter type
export async function POST(request: Request) {
  return saveFighterType(request, null);
}

// Update an existing fighter type and its related records
export async function PATCH(request: Request) {
  const id = new URL(request.url).searchParams.get('id');
  if (!id) {
    return NextResponse.json({ error: 'Fighter type ID is required' }, { status: 400 });
  }
  return saveFighterType(request, id);
}

/**
 * Add and Edit Fighter Type share one form, so they share one save: the
 * fighter_types row is inserted or updated, then every related table is
 * replaced the same way. On a new fighter type the deletes find nothing.
 */
async function saveFighterType(request: Request, existingId: string | null) {
  const supabase = await createClient();
  const action = existingId ? 'updating' : 'creating';

  try {
    const isAdmin = await checkAdmin(supabase);
    if (!isAdmin) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const data = await request.json();

    // edition_id is derived from the gang type, never taken from the client
    // (the composite FK on (gang_type_id, edition_id) rejects mismatches)
    const { data: gangType, error: gangTypeError } = await supabase
      .from('gang_types')
      .select('gang_type, edition_id')
      .eq('id', data.gang_type_id)
      .single();

    if (gangTypeError) {
      console.error('Error fetching gang type:', gangTypeError);
      throw gangTypeError;
    }

    // Availability is validated before any write: a 400 partway through a six-table save would
    // leave the fighter type half-updated.
    const availabilityRows: FighterTypeGrant[] | null =
      data.availability === undefined ? null : (Array.isArray(data.availability) ? data.availability : []);
    let ownedSubtypes: string[] = [];

    if (availabilityRows) {
      // A new fighter type has no stored subtypes yet, so it owns no blanket subtype rules.
      if (existingId) {
        const { data: stored, error: storedError } = await supabase
          .from('fighter_types')
          .select('fighter_subtypes')
          .eq('id', existingId)
          .single();

        if (storedError) {
          console.error('Error fetching stored fighter subtypes:', storedError);
          throw storedError;
        }

        // Only subtypes the client both loaded and still has. Bounding the delete by the submitted
        // list alone would drop blanket rules the GET never returned; by the stored list alone it
        // would drop ones the client deliberately left out.
        const storedSubtypes = new Set((stored?.fighter_subtypes ?? []) as string[]);
        const submitted: string[] = Array.isArray(data.fighter_subtypes) ? data.fighter_subtypes : [];
        ownedSubtypes = submitted.filter(name => storedSubtypes.has(name));
      }

      // A rule without a fighter subtype targets this fighter type, whose id is set on insert.
      for (const row of availabilityRows) {
        // Mirrors target_chk and scope_chk, for a readable 400 over a constraint name.
        if (row.fighter_subtype && !row.excluded) {
          return NextResponse.json(
            { error: 'A fighter subtype rule names no fighter to add, so it can only be a deny' },
            { status: 400 }
          );
        }
        if (!row.gang_type_id && !row.gang_origin_id && !row.gang_subtype_id) {
          return NextResponse.json(
            { error: 'An availability rule needs at least one of gang type, gang origin or gang subtype' },
            { status: 400 }
          );
        }
        if (row.fighter_subtype && !ownedSubtypes.includes(row.fighter_subtype)) {
          return NextResponse.json(
            { error: `Save the subtype '${row.fighter_subtype}' on this fighter type before adding a rule for it` },
            { status: 400 }
          );
        }
      }
    }

    // A tab opened before rows replaced plain ids would save defaults with no equipment
    if (data.default_equipment?.some((row: DefaultEquipmentRow) => typeof row?.equipment_id !== 'string')) {
      return NextResponse.json({ error: 'Reload the page and save again' }, { status: 400 });
    }

    const fighterTypeRow = {
      fighter_type: data.fighter_type,
      cost: data.cost,
      gang_type_id: data.gang_type_id,
      gang_type: gangType.gang_type,
      edition_id: gangType.edition_id ?? null,
      fighter_subtypes: Array.isArray(data.fighter_subtypes) ? data.fighter_subtypes : [],
      fighter_variant: data.fighter_variant ?? null,
      fighter_specialisation_id: data.fighter_specialisation_id ?? null,
      movement: data.movement,
      weapon_skill: data.weapon_skill,
      ballistic_skill: data.ballistic_skill,
      strength: data.strength,
      toughness: data.toughness,
      wounds: data.wounds,
      initiative: data.initiative,
      attacks: data.attacks,
      leadership: data.leadership,
      cool: data.cool,
      willpower: data.willpower,
      intelligence: data.intelligence,
      save: data.save ?? null,
      // null is N/A: a type that can never gain XP
      starting_xp: data.starting_xp ?? null,
      special_rules: data.special_rules,
      free_skill: data.free_skill,
      is_gang_addition: data.is_gang_addition,
      is_spyrer: data.is_spyrer,
      is_vehicle: data.is_vehicle,
      is_dramatis_personae: data.is_dramatis_personae,
      alignment: data.alignment,
      delegation_cost: data.delegation_cost ?? null,
      updated_at: new Date().toISOString()
    };

    let id: string;
    if (existingId) {
      const { error: updateError } = await supabase
        .from('fighter_types')
        .update(fighterTypeRow)
        .eq('id', existingId);

      if (updateError) {
        console.error('Error updating fighter type:', updateError);
        throw updateError;
      }
      id = existingId;
    } else {
      const { data: inserted, error: insertError } = await supabase
        .from('fighter_types')
        .insert(fighterTypeRow)
        .select('id')
        .single();

      if (insertError) {
        console.error('Error inserting fighter type:', insertError);
        throw insertError;
      }
      id = inserted.id;
    }

    // Delete existing defaults
    const { error: deleteDefaultsError } = await supabase
      .from('fighter_defaults')
      .delete()
      .eq('fighter_type_id', id);

    if (deleteDefaultsError) {
      console.error('Error deleting existing defaults:', deleteDefaultsError);
      throw deleteDefaultsError;
    }

    // Insert new equipment defaults. Rows keep the ids the client sent, since an
    // accessory's target_fighter_default_id points at another row in this list.
    if (data.default_equipment?.length > 0) {
      const equipmentDefaults = (data.default_equipment as DefaultEquipmentRow[]).map(row => ({
        id: row.id,
        fighter_type_id: id,
        equipment_id: row.equipment_id,
        skill_id: null,
        target_fighter_default_id: row.target_fighter_default_id,
      }));

      const { error: insertEquipError } = await supabase
        .from('fighter_defaults')
        .insert(equipmentDefaults);

      if (insertEquipError) {
        console.error('Error inserting equipment defaults:', insertEquipError);
        throw insertEquipError;
      }
    }

    // Insert new skill defaults
    if (data.default_skills?.length > 0) {
      const skillDefaults = data.default_skills.map((skillId: string) => ({
        fighter_type_id: id,
        skill_id: skillId,
        equipment_id: null
      }));

      const { error: insertSkillError } = await supabase
        .from('fighter_defaults')
        .insert(skillDefaults);

      if (insertSkillError) {
        console.error('Error inserting skill defaults:', insertSkillError);
        throw insertSkillError;
      }
    }

    // Handle equipment list
    if (data.equipment_list) {
      // First delete existing equipment list entries
      const { error: deleteError } = await scopeToUnscopedGrants(
        supabase
          .from('fighter_type_equipment')
          .delete()
          .eq('fighter_type_id', id)
      );

      if (deleteError) throw deleteError;

      // Then insert new equipment list entries
      if (data.equipment_list.length > 0) {
        const equipmentList = data.equipment_list.map((equipment_id: string) => ({
          fighter_type_id: id,
          equipment_id
        }));

        const { error: insertError } = await supabase
          .from('fighter_type_equipment')
          .insert(equipmentList);

        if (insertError) throw insertError;
      }
    }

    // Handle equipment adjusted costs
    if (data.equipment_discounts) {
      // First, delete existing adjusted costs for this fighter type
      const { error: deleteError } = await supabase
        .from('equipment_discounts')
        .delete()
        .eq('fighter_type_id', id);

      if (deleteError) throw deleteError;

      // If there are new ones to add
      if (data.equipment_discounts.length > 0) {
        const adjustedCostRecords = data.equipment_discounts.map((adjusted_cost: {
          equipment_id: string;
          adjusted_cost: number;
        }) => ({
          equipment_id: adjusted_cost.equipment_id,
          fighter_type_id: id,
          adjusted_cost: adjusted_cost.adjusted_cost.toString(),
          gang_type_id: null // Set to null since this is a fighter type adjusted_cost
        }));

        const { error: insertError } = await supabase
          .from('equipment_discounts')
          .insert(adjustedCostRecords);

        if (insertError) throw insertError;
      }
    }

    // Every select type counts, optional_single included: a fighter type whose
    // only selection is optional_single would otherwise lose its row on save.
    const hasSelection = Object.values(data.equipment_selection ?? {}).some(
      groups => Object.values(groups as Record<string, unknown>).some(isNonEmptyArray)
    );

    if (hasSelection) {
      const { error: upsertError } = await supabase
        .from('fighter_equipment_selections')
        .upsert({
          fighter_type_id: id,
          equipment_selection: data.equipment_selection
        }, {
          onConflict: 'fighter_type_id',
          ignoreDuplicates: false
        });

      if (upsertError) {
        console.error('Error upserting equipment selection:', upsertError);
        throw upsertError;
      }
    } else {
      const { error: deleteError } = await supabase
        .from('fighter_equipment_selections')
        .delete()
        .eq('fighter_type_id', id);

      if (deleteError) {
        console.error('Error deleting equipment selection:', deleteError);
        throw deleteError;
      }
    }

    // Handle gang-specific costs
    if (Array.isArray(data.gang_type_costs)) {
      // First delete existing costs
      const { error: deleteError } = await supabase
        .from('fighter_type_gang_cost')
        .delete()
        .eq('fighter_type_id', id);

      if (deleteError) {
        console.error('Error deleting existing gang-specific costs:', deleteError);
        throw deleteError;
      }

      // Then insert new costs if any exist
      if (data.gang_type_costs.length > 0) {
        const gangCostsToInsert = data.gang_type_costs.map((cost: any) => ({
          fighter_type_id: id,
          gang_type_id: cost.gang_type_id,
          adjusted_cost: cost.adjusted_cost,
          gang_affiliation_id: cost.gang_affiliation_id || null
        }));

        const { error: insertError } = await supabase
          .from('fighter_type_gang_cost')
          .insert(gangCostsToInsert);

        if (insertError) {
          console.error('Error inserting gang-specific costs:', insertError);
          throw insertError;
        }
      }
    }

    if (availabilityRows) {
      const { error: deleteError } = await scopeToOwnedAvailability(
        supabase.from('fighter_type_availability').delete(),
        id,
        ownedSubtypes
      );

      if (deleteError) {
        console.error('Error deleting existing availability rules:', deleteError);
        throw deleteError;
      }

      if (availabilityRows.length > 0) {
        // scope_uidx is NULLS NOT DISTINCT, so a repeated scope is a unique violation.
        const seen = new Set<string>();
        const availabilityRecords = availabilityRows
          .map(row => ({
            fighter_type_id: row.fighter_subtype ? null : id,
            fighter_subtype: row.fighter_subtype ?? null,
            gang_type_id: row.gang_type_id ?? null,
            gang_origin_id: row.gang_origin_id ?? null,
            gang_subtype_id: row.gang_subtype_id ?? null,
            excluded: row.excluded ?? false,
            updated_at: new Date().toISOString()
          }))
          .filter(record => {
            const key = `${record.fighter_type_id ?? ''}|${record.fighter_subtype ?? ''}|${record.gang_type_id ?? ''}|${record.gang_origin_id ?? ''}|${record.gang_subtype_id ?? ''}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });

        const { error: insertError } = await supabase
          .from('fighter_type_availability')
          .insert(availabilityRecords);

        if (insertError) {
          console.error('Error inserting availability rules:', insertError);
          throw insertError;
        }
      }
    }

    // Only when sent: a client whose rules never loaded sends none, and must not wipe them.
    if (Array.isArray(data.count_limits)) {
      const { error: deleteCountLimitsError } = await supabase
        .from('count_limits')
        .delete()
        .eq('fighter_type_id', id);

      if (deleteCountLimitsError) {
        console.error('Error deleting existing count limits:', deleteCountLimitsError);
        throw deleteCountLimitsError;
      }

      if (data.count_limits.length > 0) {
        const countLimitRecords = (data.count_limits as CountLimit[]).map(row => ({
          fighter_type_id: id,
          gang_type_id: row.gang_type_id ?? null,
          gang_origin_id: row.gang_origin_id ?? null,
          gang_subtype_id: row.gang_subtype_id ?? null,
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

    // Handle skill access
    if (Array.isArray(data.skill_access)) {
      // Delete all existing skill access for this fighter type
      const { error: deleteSkillAccessError } = await supabase
        .from('fighter_type_skill_access')
        .delete()
        .eq('fighter_type_id', id);
      if (deleteSkillAccessError) {
        console.error('Error deleting existing skill access:', deleteSkillAccessError);
        throw deleteSkillAccessError;
      }
      // Insert new skill access rows if any
      if (data.skill_access.length > 0) {
        const skillAccessRows = data.skill_access.map((row: { skill_type_id: string; access_level: 'primary' | 'secondary' | 'allowed' }) => ({
          fighter_type_id: id,
          skill_type_id: row.skill_type_id,
          access_level: row.access_level
        }));
        const { error: insertSkillAccessError } = await supabase
          .from('fighter_type_skill_access')
          .insert(skillAccessRows);
        if (insertSkillAccessError) {
          console.error('Error inserting skill access:', insertSkillAccessError);
          throw insertSkillAccessError;
        }
      }
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(`Error ${action} fighter type:`, error);
    return NextResponse.json(
      {
        error: `Error ${action} fighter type`,
        details: error instanceof Error ? error.message : 'Unknown error'
      },
      { status: 500 }
    );
  }
}
