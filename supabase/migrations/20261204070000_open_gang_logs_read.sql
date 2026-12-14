-- Gang logs are readable by every signed-in user, like gangs, fighters and
-- their equipment and skills, so campaign players can follow how other gangs
-- develop. Until now only the gang owner, campaign Owners/Arbitrators and
-- admins could read them. INSERT and DELETE are unchanged.

BEGIN;

DROP POLICY IF EXISTS "Users can view logs for their gangs or campaigns they moderate" ON public.gang_logs;
DROP POLICY IF EXISTS "Allow authenticated users to view gang logs" ON public.gang_logs;
CREATE POLICY "Allow authenticated users to view gang logs" ON public.gang_logs
  FOR SELECT TO authenticated
  USING (true);

COMMIT;
