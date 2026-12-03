-- Let every member of a campaign read the logs of the gangs in it.
--
-- Until now gang_logs SELECT allowed only the gang owner, Owners/Arbitrators
-- of a campaign the gang is ACCEPTED in, and admins. A plain MEMBER got no
-- rows, so they could not follow how other gangs developed, and the campaign
-- Logs modal silently showed them only their own gang's entries.
--
-- Hidden gangs stay limited to their owner and the campaign's Owners and
-- Arbitrators, as on the gang page. Read access only: INSERT and DELETE on
-- gang_logs are unchanged.
--
-- Safe to run again: the function is replaced and the policy is dropped
-- before it is recreated.

BEGIN;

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

DROP POLICY IF EXISTS "Users can view logs for their gangs or campaigns they moderate" ON public.gang_logs;
DROP POLICY IF EXISTS "Users can view logs for their gangs or campaigns they are in" ON public.gang_logs;
CREATE POLICY "Users can view logs for their gangs or campaigns they are in" ON public.gang_logs
  FOR SELECT TO authenticated
  USING (
    (SELECT private.is_admin())
    OR gang_id IN (SELECT g.id FROM public.gangs g WHERE g.user_id = (SELECT auth.uid()))
    OR private.can_view_gang_logs(gang_id)
  );

COMMIT;
