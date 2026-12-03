-- /api/fighters/[id]/available-skills reads skills over Drizzle now.
-- Apply after the deploy that stops calling this function.
DROP FUNCTION IF EXISTS public.get_available_skills(uuid);
