-- Align the last four numeric sort_order columns with the other sort columns,
-- which are all integer. Every stored value is a whole number (checked
-- 2026-12-25), so the cast loses nothing.
--
-- Each ALTER rewrites its table under an ACCESS EXCLUSIVE lock. fighter_effects
-- is about 250 MB with indexes, so run this at a quiet time.

ALTER TABLE public.weapon_profiles
  ALTER COLUMN sort_order TYPE integer USING sort_order::integer;

ALTER TABLE public.custom_weapon_profiles
  ALTER COLUMN sort_order TYPE integer USING sort_order::integer;

ALTER TABLE public.fighter_effect_types
  ALTER COLUMN sort_order TYPE integer USING sort_order::integer;

ALTER TABLE public.fighter_effects
  ALTER COLUMN sort_order TYPE integer USING sort_order::integer;
