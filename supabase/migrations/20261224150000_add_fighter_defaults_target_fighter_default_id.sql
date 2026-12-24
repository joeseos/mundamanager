-- A default weapon accessory (e.g. Infra-sight) can name the default weapon it
-- is fitted to, so a hired fighter gets it attached to that weapon.
ALTER TABLE public.fighter_defaults
  ADD COLUMN target_fighter_default_id uuid REFERENCES public.fighter_defaults(id) ON DELETE SET NULL;

CREATE INDEX fighter_defaults_target_fighter_default_id_idx
  ON public.fighter_defaults (target_fighter_default_id)
  WHERE target_fighter_default_id IS NOT NULL;
