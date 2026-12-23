-- Database Webhook: email_deliveries INSERT -> send-notification-email.
--
-- This is the IMMEDIATE delivery path. It fires the SES worker (fire-and-forget, via
-- pg_net under supabase_functions.http_request) the moment a delivery row is enqueued,
-- so email goes out within a second rather than waiting for the recovery cron.
--
-- APPLIED MANUALLY — do NOT rely on CI for this file:
--   * deploy_supabase_functions.yml only globs supabase/functions/*.sql, not this path.
--   * supabase_schema_snapshot.yml strips supabase_functions.http_request triggers from
--     the snapshot (they embed the header secret), so it will never round-trip here.
-- Keep the real WEBHOOK_SECRET out of source control.
--
-- Recovery fallback: a scheduled invocation of the same function sweeps the outbox even
-- if this webhook is ever missed (see supabase/webhooks/README.md).
--
-- Usage (psql only, it fills in :'webhook_secret'):
--   psql "$SUPABASE_DB_URL" \
--     -v webhook_secret="$WEBHOOK_SECRET" \
--     -f supabase/webhooks/send_notification_email.sql

DROP TRIGGER IF EXISTS "send-notification-email" ON public.email_deliveries;

-- No Authorization header: Supabase answers 401 to the disabled legacy key the Dashboard
-- form puts there.
SELECT format(
   $trigger$
   CREATE TRIGGER "send-notification-email"
      AFTER INSERT ON public.email_deliveries
      FOR EACH ROW
      EXECUTE FUNCTION supabase_functions.http_request(
         'https://iojoritxhpijprgkjfre.supabase.co/functions/v1/send-notification-email',
         'POST', %L, '{}', '5000'
      )
   $trigger$,
   json_build_object(
      'Content-Type', 'application/json',
      'x-supabase-webhook-source', :'webhook_secret'
   )
) \gexec
