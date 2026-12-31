-- Never read; live_battles.starting_ratings replaces it.
-- Apply AFTER the deploy: until then the app still inserts and selects it.
-- Needs 20261226100000 first, which drops the battle_session_participants view that names this column.
ALTER TABLE public.live_battle_participants DROP COLUMN gang_rating_snapshot;
