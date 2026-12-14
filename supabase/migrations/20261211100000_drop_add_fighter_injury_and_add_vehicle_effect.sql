-- Apply AFTER the deploy is live: the app before it still calls both functions.
-- Lasting injuries and vehicle damage are now written by the server actions over Drizzle.
DROP FUNCTION IF EXISTS public.add_fighter_injury(uuid, uuid, uuid, uuid, uuid);
DROP FUNCTION IF EXISTS public.add_vehicle_effect(uuid, uuid, uuid, uuid);
