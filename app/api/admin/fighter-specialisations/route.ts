import { NextResponse } from 'next/server'
import { createClient } from "@/utils/supabase/server";
import { checkAdmin } from "@/utils/auth";

export async function GET(request: Request) {

  const supabase = await createClient();

  try {
    // Check admin authorization
    const isAdmin = await checkAdmin(supabase);
    if (!isAdmin) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Query fighter_specialisations table
    const { data: fighterSpecialisations, error } = await supabase
      .from('fighter_specialisations')
      .select('id, specialisation_name')
      .order('specialisation_name');

    if (error) {
      console.error('Database error:', error);
      return NextResponse.json({ 
        error: 'Database error', 
        details: error.message 
      }, { status: 500 });
    }

    if (!fighterSpecialisations || fighterSpecialisations.length === 0) {
      return NextResponse.json([]); // Return empty array instead of error
    }

    return NextResponse.json(fighterSpecialisations);

  } catch (error) {
    console.error('Error in GET fighter specialisations:', error);
    return NextResponse.json(
      { 
        error: 'Error fetching fighter specialisations',
        details: error instanceof Error ? error.message : 'Unknown error'
      },
      { status: 500 }
    );
  }
}
