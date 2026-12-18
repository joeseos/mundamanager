-- Custom triumphs: campaign owners and arbitrators name a triumph and pick what it
-- measures from the leaderboards the Triumphs tab already ranks. The campaign page
-- shows a leaderboard per custom triumph. The measurement keys are listed in
-- utils/campaigns/triumph-measurements.ts too.

BEGIN;

CREATE TABLE public.campaign_custom_triumphs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES public.campaigns(id) ON DELETE CASCADE,
  triumph text NOT NULL,
  measurement text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone,
  CONSTRAINT campaign_custom_triumphs_triumph_length CHECK (char_length(btrim(triumph)) BETWEEN 1 AND 100),
  CONSTRAINT campaign_custom_triumphs_measurement_check CHECK (measurement IN (
    'territories',
    'battles_fought',
    'victories',
    'ooa_caused',
    'rating',
    'wealth',
    'reputation',
    'allegiance_victories'
  ))
);

COMMENT ON TABLE public.campaign_custom_triumphs IS
  'Triumphs created by owners/arbitrators for one campaign, each ranked by one measurement';

CREATE INDEX idx_campaign_custom_triumphs_campaign_id ON public.campaign_custom_triumphs (campaign_id);

ALTER TABLE public.campaign_custom_triumphs ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Anyone can view campaign custom triumphs"
  ON public.campaign_custom_triumphs FOR SELECT
  USING (true);

CREATE POLICY "Admins or campaign arbs can insert campaign custom triumphs"
  ON public.campaign_custom_triumphs FOR INSERT
  TO authenticated
  WITH CHECK ((SELECT private.is_admin()) OR (SELECT private.is_arb(campaign_id)));

CREATE POLICY "Admins or campaign arbs can update campaign custom triumphs"
  ON public.campaign_custom_triumphs FOR UPDATE
  TO authenticated
  USING ((SELECT private.is_admin()) OR (SELECT private.is_arb(campaign_id)))
  WITH CHECK ((SELECT private.is_admin()) OR (SELECT private.is_arb(campaign_id)));

CREATE POLICY "Admins or campaign arbs can delete campaign custom triumphs"
  ON public.campaign_custom_triumphs FOR DELETE
  TO authenticated
  USING ((SELECT private.is_admin()) OR (SELECT private.is_arb(campaign_id)));

COMMIT;
