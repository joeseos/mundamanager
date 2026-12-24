import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { checkAdmin } from '@/utils/auth';
import { invalidateGangRules } from '@/utils/cache-tags';

// Gang rules are cached globally, so only writes to an effect type a gang rule uses need to bust them.
async function isGangRuleEffect(supabase: Awaited<ReturnType<typeof createClient>>, fighterEffectTypeId: string | null | undefined) {
  if (!fighterEffectTypeId) return false;
  const { count } = await supabase
    .from('gang_rules')
    .select('id', { count: 'exact', head: true })
    .eq('fighter_effect_type_id', fighterEffectTypeId);
  return !!count;
}

export async function GET(request: NextRequest) {
  const supabase = await createClient();
  
  try {
    // Check for admin access
    const isAdmin = await checkAdmin(supabase);
    if (!isAdmin) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');
    const categoryId = searchParams.get('categoryId');
    const fetchCategories = searchParams.get('categories') === 'true';

    // Handle categories request
    if (fetchCategories) {
      const { data, error } = await supabase
        .from('fighter_effect_categories')
        .select('*')
        .order('category_name');
      
      if (error) {
        console.error('Error fetching fighter effect categories:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      
      return NextResponse.json(data || []);
    }
    
    // Handle category filtering
    if (categoryId) {
      const { data, error } = await supabase
        .from('fighter_effect_types')
        .select(`
          id,
          effect_name,
          fighter_effect_category_id,
          type_specific_data,
          sort_order,
          edition_id,
          fighter_effect_categories(id, category_name)
        `)
        .eq('fighter_effect_category_id', categoryId)
        .order('sort_order', { ascending: true, nullsFirst: false })
        .order('effect_name');

      if (error) {
        console.error('Error fetching fighter effects by category:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
      }

      // Get modifiers for each effect type
      if (data && data.length > 0) {
        const { data: modifiers, error: modifiersError } = await supabase
          .from('fighter_effect_type_modifiers')
          .select('*')
          .in('fighter_effect_type_id', data.map(effect => effect.id));

        if (modifiersError) {
          console.error('Error fetching modifiers:', modifiersError);
          return NextResponse.json({ error: modifiersError.message }, { status: 500 });
        }

        // Add modifiers to each fighter effect type
        const fighterEffectTypes = data.map(effect => ({
          ...effect,
          modifiers: modifiers ? modifiers.filter(m => m.fighter_effect_type_id === effect.id) : []
        }));

        return NextResponse.json(fighterEffectTypes);
      }

      return NextResponse.json(data || []);
    }

    // Default query if no categoryId is provided
    let query = supabase
      .from('fighter_effect_types')
      .select(`
        id,
        effect_name,
        fighter_effect_category_id,
        type_specific_data,
        sort_order,
        fighter_effect_categories(id, category_name)
      `);
    
    if (id) {
      query = query.eq('id', id);
    }
    
    let { data: fighterEffectTypes, error } = await query;
    
    if (error) {
      console.error('Error fetching fighter effects:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    
    // If we have effect types, get the modifiers for each
    if (fighterEffectTypes && fighterEffectTypes.length > 0) {
      try {
        // Get all modifiers for these effect types
        const { data: modifiers, error: modifiersError } = await supabase
          .from('fighter_effect_type_modifiers')
          .select('*')
          .in('fighter_effect_type_id', fighterEffectTypes.map(effect => effect.id));
        
        if (modifiersError) {
          console.error('Error fetching modifiers:', modifiersError);
          return NextResponse.json({ error: modifiersError.message }, { status: 500 });
        }
        
        // Add modifiers to each fighter effect type
        fighterEffectTypes = fighterEffectTypes.map(effect => ({
          ...effect,
          modifiers: modifiers ? modifiers.filter(m => m.fighter_effect_type_id === effect.id) : []
        }));
      } catch (modifierError) {
        console.error('Error processing modifiers:', modifierError);
        return NextResponse.json({ error: 'Error processing modifiers' }, { status: 500 });
      }
    }
    
    return NextResponse.json(fighterEffectTypes || []);
  } catch (error) {
    console.error('Unexpected error in GET /fighter-effects:', error);
    return NextResponse.json({ 
      error: error instanceof Error ? error.message : 'An unexpected error occurred' 
    }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const supabase = await createClient();
  
  try {
    // Check for admin access
    const isAdmin = await checkAdmin(supabase);
    if (!isAdmin) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    
    const body = await request.json();
    
    // Check if this is a modifier request
    if (body.fighter_effect_type_id && body.stat_name !== undefined) {
      // Validate required fields
      if (!body.fighter_effect_type_id || !body.stat_name) {
        return NextResponse.json({ error: 'Fighter effect type ID and stat name are required' }, { status: 400 });
      }
      
      // Create fighter effect type modifier
      try {
        const { data, error } = await supabase
          .from('fighter_effect_type_modifiers')
          .insert({
            fighter_effect_type_id: body.fighter_effect_type_id,
            stat_name: body.stat_name,
            default_numeric_value: body.default_numeric_value,
            operation: body.operation || 'add'
          })
          .select()
          .single();
        
        if (error) {
          console.error('Error creating fighter effect modifier:', error);
          return NextResponse.json({ error: error.message }, { status: 500 });
        }
        
        if (await isGangRuleEffect(supabase, body.fighter_effect_type_id)) invalidateGangRules();
        return NextResponse.json(data);
      } catch (error) {
        console.error('Error in modifier creation:', error);
        return NextResponse.json({ 
          error: error instanceof Error ? error.message : 'Error creating modifier' 
        }, { status: 500 });
      }
    }
    
    // Regular fighter effect creation
    
    // Validate required fields
    if (!body.effect_name) {
      return NextResponse.json({ error: 'Effect name is required' }, { status: 400 });
    }
    
    // Ensure equipment_id, when there is one, is a properly formatted string
    let typeSpecificData = null;
    if (body.type_specific_data) {
      if (typeof body.type_specific_data === 'object') {
        // If it's already an object, ensure equipment_id is a string and preserve all other fields
        typeSpecificData = {
          ...body.type_specific_data,
          ...(body.type_specific_data.equipment_id !== undefined && { equipment_id: String(body.type_specific_data.equipment_id) })
        };
      } else if (typeof body.type_specific_data === 'string') {
        // If it's a string, try to parse it as JSON
        try {
          const parsed = JSON.parse(body.type_specific_data);
          typeSpecificData = {
            ...parsed,
            ...(parsed.equipment_id !== undefined && { equipment_id: String(parsed.equipment_id) })
          };
        } catch (e) {
          console.error('Error parsing type_specific_data as JSON:', e);
          return NextResponse.json({ error: 'Invalid JSON in type_specific_data' }, { status: 400 });
        }
      }
    }
    
    // Create fighter effect type
    try {
      const { data, error } = await supabase
        .from('fighter_effect_types')
        .insert({
          effect_name: body.effect_name,
          fighter_effect_category_id: body.fighter_effect_category_id || null,
          type_specific_data: typeSpecificData,
          sort_order: body.sort_order ?? null,
          edition_id: body.edition_id || null
        })
        .select()
        .single();

      if (error) {
        console.error('Error creating fighter effect:', error);

        // Try alternative approach if there's a JSON error
        if (error.message.includes('invalid input syntax for type json')) {
          // Try using JSON.stringify and direct DB parameter approach
          const { data: altData, error: altError } = await supabase
            .from('fighter_effect_types')
            .insert({
              effect_name: body.effect_name,
              fighter_effect_category_id: body.fighter_effect_category_id || null,
              type_specific_data: JSON.stringify(typeSpecificData),
              sort_order: body.sort_order ?? null,
              edition_id: body.edition_id || null
            })
            .select()
            .single();
          
          if (altError) {
            console.error('Alternative approach also failed:', altError);
            return NextResponse.json({ error: altError.message }, { status: 500 });
          }
          
          return NextResponse.json(altData);
        }
        
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      
      return NextResponse.json(data);
    } catch (insertError) {
      console.error('Exception during insert operation:', insertError);
      return NextResponse.json({ 
        error: insertError instanceof Error ? insertError.message : 'Error during insert operation' 
      }, { status: 500 });
    }
  } catch (error: any) {
    console.error('Error in POST handler:', error);
    return NextResponse.json({ 
      error: error instanceof Error ? error.message : 'An unexpected error occurred'
    }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  const supabase = await createClient();

  try {
    // Check for admin access
    const isAdmin = await checkAdmin(supabase);
    if (!isAdmin) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ error: 'Effect ID is required' }, { status: 400 });
    }

    const body = await request.json();

    // Validate required fields
    if (!body.effect_name) {
      return NextResponse.json({ error: 'Effect name is required' }, { status: 400 });
    }

    // Prepare type_specific_data if provided
    let typeSpecificData = body.type_specific_data;
    if (typeSpecificData && typeof typeSpecificData === 'string') {
      try {
        typeSpecificData = JSON.parse(typeSpecificData);
      } catch (e) {
        console.error('Error parsing type_specific_data:', e);
        return NextResponse.json({ error: 'Invalid JSON in type_specific_data' }, { status: 400 });
      }
    }

    // Update fighter effect type
    const { data, error } = await supabase
      .from('fighter_effect_types')
      .update({
        effect_name: body.effect_name,
        fighter_effect_category_id: body.fighter_effect_category_id || null,
        ...(typeSpecificData !== undefined && { type_specific_data: typeSpecificData }),
        ...(body.sort_order !== undefined && { sort_order: body.sort_order ?? null }),
        ...(body.edition_id !== undefined && { edition_id: body.edition_id || null })
      })
      .eq('id', id)
      .select()
      .single();

    if (error) {
      console.error('Error updating fighter effect:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    if (await isGangRuleEffect(supabase, id)) invalidateGangRules();
    return NextResponse.json(data);
  } catch (error: any) {
    console.error('Error in PATCH handler:', error);
    return NextResponse.json({
      error: error instanceof Error ? error.message : 'An unexpected error occurred'
    }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  const supabase = await createClient();

  try {
    // Check for admin access
    const isAdmin = await checkAdmin(supabase);
    if (!isAdmin) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');
    const isModifier = searchParams.get('is_modifier') === 'true';
    
    if (!id) {
      return NextResponse.json({ error: 'ID is required' }, { status: 400 });
    }
    
    // If it's a modifier, just delete it
    if (isModifier) {
      const { data: deleted, error } = await supabase
        .from('fighter_effect_type_modifiers')
        .delete()
        .eq('id', id)
        .select('fighter_effect_type_id')
        .maybeSingle();
      
      if (error) {
        console.error('Error deleting fighter effect modifier:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      
      if (await isGangRuleEffect(supabase, deleted?.fighter_effect_type_id)) invalidateGangRules();
      return NextResponse.json({ success: true });
    }
    
    // Checked before the delete, which cascades to the effect type's gang_rules rows
    const isGangRule = await isGangRuleEffect(supabase, id);

    // For fighter effect type, first delete related modifiers
    const { error: modifiersError } = await supabase
      .from('fighter_effect_type_modifiers')
      .delete()
      .eq('fighter_effect_type_id', id);
    
    if (modifiersError) {
      console.error('Error deleting modifiers:', modifiersError);
      return NextResponse.json({ error: modifiersError.message }, { status: 500 });
    }
    
    // Then delete the fighter effect type
    const { error } = await supabase
      .from('fighter_effect_types')
      .delete()
      .eq('id', id);
    
    if (error) {
      console.error('Error deleting fighter effect:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    
    if (isGangRule) invalidateGangRules();
    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error('Error in DELETE handler:', error);
    return NextResponse.json({ 
      error: error instanceof Error ? error.message : 'An unexpected error occurred'
    }, { status: 500 });
  }
} 


