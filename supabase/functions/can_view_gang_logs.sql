-- True when the caller's role in a campaign the gang is ACCEPTED in lets them
-- read its logs: Owners and Arbitrators always, Members unless the gang is
-- hidden (as on the gang page). Used by the gang_logs SELECT policy.
CREATE OR REPLACE FUNCTION private.can_view_gang_logs(gang_id_param uuid)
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
    JOIN gangs g ON g.id = cg.gang_id
    WHERE cg.gang_id = gang_id_param
    AND cg.status = 'ACCEPTED'
    AND cm.user_id = (SELECT auth.uid())
    AND (cm.role IN ('OWNER', 'ARBITRATOR') OR (cm.role = 'MEMBER' AND NOT g.hidden))
  );
$$;
