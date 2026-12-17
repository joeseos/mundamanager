-- Tells the receiver's browsers that their notifications changed.
--
-- Sends a persisted broadcast on the private topic notifications:<receiver_id>.
-- The header subscribes with replay, so a tab that was hidden or closed learns on
-- its next join whether anything changed while it was away (Realtime keeps these
-- messages for 72 hours) and fetches the list only then. The payload is only the
-- id: /api/notifications stays the one source of the list.
--
-- Expired rows are not shown, so deleting them needs no message.
-- realtime.send catches its own errors, so a Realtime failure never fails the write.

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
