-- The player's own order for a fighter's or vehicle's equipment, set by drag and drop on the
-- fighter page. Null = not placed: listed after the placed items, by name.
ALTER TABLE public.fighter_equipment
  ADD COLUMN sort_order integer;
