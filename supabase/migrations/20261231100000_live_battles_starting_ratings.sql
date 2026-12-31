-- Each gang's ratings when its live battle went Active, keyed by participant id:
-- { "<participant_id>": { "crew_rating": 1150, "gang_rating": 1420 } }.
-- Written with status = 'active' and cleared on Back to Pre-Battle.
-- Apply BEFORE merge: the app selects every live_battles column.
ALTER TABLE public.live_battles ADD COLUMN starting_ratings jsonb;
