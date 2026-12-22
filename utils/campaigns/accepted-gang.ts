import type { SupabaseClient } from '@supabase/supabase-js';

export async function isAcceptedCampaignGang(
  supabase: SupabaseClient,
  campaignId: string,
  gangId: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from('campaign_gangs')
    .select('id')
    .eq('campaign_id', campaignId)
    .eq('gang_id', gangId)
    .eq('status', 'ACCEPTED')
    .maybeSingle();
  if (error) throw error;
  return !!data;
}
