-- True when the caller has any role in a campaign the gang is ACCEPTED in.
CREATE OR REPLACE FUNCTION private.is_gang_campaign_member(gang_id_param uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, private
STABLE
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM campaign_gangs cg
    JOIN campaign_members cm ON cm.campaign_id = cg.campaign_id
    WHERE cg.gang_id = gang_id_param
    AND cg.status = 'ACCEPTED'
    AND cm.user_id = (SELECT auth.uid())
    AND cm.role IN ('OWNER', 'ARBITRATOR', 'MEMBER')
  );
$$;
