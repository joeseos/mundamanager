-- Bootstrap: restore the standard Supabase public-schema grants
--
-- The schema snapshot is dumped with `--no-privileges`, so every GRANT is
-- stripped out of ../schema/schema.public.sql. On the hosted project these
-- grants already exist, but a freshly loaded local database ends up with tables
-- that the API roles cannot see, which makes PostgREST return empty/forbidden
-- for everything. This re-applies the grants Supabase normally sets up so the
-- local API behaves like production. Row Level Security still gates actual row
-- access — these are the coarse schema/role grants RLS is evaluated on top of.

grant usage on schema public to anon, authenticated, service_role;

grant all on all tables    in schema public to anon, authenticated, service_role;
grant all on all routines  in schema public to anon, authenticated, service_role;
grant all on all sequences in schema public to anon, authenticated, service_role;

-- profiles: users may only write their own username.
-- Same as supabase/migrations/20261023110000_restrict_profiles_column_grants.sql.
revoke insert, update, truncate, references, trigger on table public.profiles from public, anon, authenticated;
grant update (username, updated_at) on table public.profiles to authenticated;
grant insert (id, username) on table public.profiles to authenticated;

-- gangs: note_private is read by the server only.
-- Same as supabase/migrations/20261223081000_gang_private_notes_access.sql.
revoke select on table public.gangs from anon, authenticated;
grant select (
  id, created_at, last_updated, user_id, name, gang_type, gang_type_id,
  custom_gang_type_id, gang_subtypes, gang_affiliation_id, gang_origin_id,
  alliance_id, alignment, gang_colour, gang_portrait_id, image_url, positioning,
  credits, reputation, rating, wealth, trade_points, note, note_backstory,
  note_private_updated_at, hidden, is_favourite, favourite_order
) on table public.gangs to anon, authenticated;

-- live_battle_participants: rows can't be moved to another live battle, user or gang.
-- Same as supabase/migrations/20261226100000_drop_battle_session_leftovers.sql.
revoke update on table public.live_battle_participants from anon, authenticated;
grant update (
  ready, role, side_job_id, side_job_name, side_job_completed,
  is_winner, claimed_territory, credits_earned, reputation_change, resource_changes
) on table public.live_battle_participants to authenticated;

alter default privileges in schema public grant all on tables    to anon, authenticated, service_role;
alter default privileges in schema public grant all on routines  to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
