-- Private Notes are read by the server, which returns them to people who can
-- edit the gang. The API roles read every other gangs column.
--
-- A column REVOKE does nothing while the whole table is granted, so SELECT is
-- granted per column. A NEW gangs column needs its own
--   GRANT SELECT (new_column) ON public.gangs TO anon, authenticated;
-- in its migration and in supabase/bootstrap/grants.sql, or API reads of it fail
-- with "permission denied".
--
-- Apply after the deploy is live: older server code selects every column when a
-- gang is created or copied.

REVOKE SELECT ON public.gangs FROM anon, authenticated;

GRANT SELECT (
  id, created_at, last_updated, user_id, name, gang_type, gang_type_id,
  custom_gang_type_id, gang_subtypes, gang_affiliation_id, gang_origin_id,
  alliance_id, alignment, gang_colour, gang_portrait_id, image_url, positioning,
  credits, reputation, rating, wealth, trade_points, note, note_backstory,
  note_private_updated_at, hidden, is_favourite, favourite_order
) ON public.gangs TO anon, authenticated;

-- app_server (Drizzle) inherits from authenticated, and reads the whole row
GRANT SELECT ON public.gangs TO app_server;
