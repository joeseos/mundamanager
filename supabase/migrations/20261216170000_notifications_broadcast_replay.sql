-- Notifications reach the browser as persisted private broadcasts with replay,
-- instead of postgres_changes. A tab that rejoins now fetches the list only when
-- a change was replayed, not every time.
--
-- Safe to apply before the deploy: the current client still uses postgres_changes,
-- and this only adds a trigger and a policy. After the deploy, run:
--   ALTER PUBLICATION supabase_realtime DROP TABLE public.notifications;
--   ALTER TABLE public.notifications REPLICA IDENTITY DEFAULT;

BEGIN;

-- Each user may join only their own notification topic
DROP POLICY IF EXISTS "Users receive their own notification changes" ON realtime.messages;
CREATE POLICY "Users receive their own notification changes" ON realtime.messages
  FOR SELECT TO authenticated
  USING (
    realtime.messages.extension = 'broadcast'
    AND realtime.topic() = 'notifications:' || (SELECT auth.uid())::text
  );

-- Copy of supabase/functions/broadcast_notification_change.sql
CREATE OR REPLACE FUNCTION public.broadcast_notification_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = '' AS $$
DECLARE
   v_row public.notifications;
BEGIN
   IF TG_OP = 'DELETE' THEN
      IF OLD.expires_at <= now() THEN
         RETURN NULL;
      END IF;
      v_row := OLD;
   ELSE
      v_row := NEW;
   END IF;

   PERFORM realtime.send(
      jsonb_build_object('id', v_row.id),
      'change',
      'notifications:' || v_row.receiver_id::text,
      true
   );

   RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trigger_broadcast_notification_change ON public.notifications;
CREATE TRIGGER trigger_broadcast_notification_change
    AFTER INSERT OR UPDATE OR DELETE ON public.notifications
    FOR EACH ROW
    EXECUTE FUNCTION public.broadcast_notification_change();

REVOKE ALL ON FUNCTION public.broadcast_notification_change() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.broadcast_notification_change() FROM anon;
GRANT EXECUTE ON FUNCTION public.broadcast_notification_change() TO authenticated;
GRANT EXECUTE ON FUNCTION public.broadcast_notification_change() TO service_role;

COMMIT;
