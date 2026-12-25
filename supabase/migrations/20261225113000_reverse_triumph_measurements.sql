-- Reverse measurements for custom campaign triumphs: most OOA suffered, most losses,
-- and the lowest battles fought, territories, rating, wealth and reputation. The keys
-- are listed in utils/campaigns/triumph-measurements.ts too.
--
-- DEPLOY ORDER: apply before deploying the code; it offers the new keys.

BEGIN;

ALTER TABLE public.campaign_custom_triumphs
  DROP CONSTRAINT campaign_custom_triumphs_measurement_check,
  ADD CONSTRAINT campaign_custom_triumphs_measurement_check CHECK (measurement IN (
    'territories',
    'least_territories',
    'battles_fought',
    'least_battles_fought',
    'victories',
    'losses',
    'ooa_caused',
    'ooa_suffered',
    'rating',
    'lowest_rating',
    'wealth',
    'lowest_wealth',
    'reputation',
    'lowest_reputation',
    'allegiance_victories'
  ));

COMMIT;
