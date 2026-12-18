-- Custom triumphs: campaign owners and arbitrators name a triumph and pick what it
-- measures from the leaderboards the Triumphs tab already ranks. The campaign page
-- shows a leaderboard per custom triumph. The measurement keys are listed in
-- utils/campaigns/triumph-measurements.ts too.
--
-- DEPLOY ORDER: apply before deploying the code; the campaign page reads this table.

BEGIN;

CREATE TABLE public.campaign_custom_triumphs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES public.campaigns(id) ON DELETE CASCADE,
  triumph text NOT NULL,
  measurement text NOT NULL,
  created_by uuid DEFAULT auth.uid() REFERENCES public.profiles(id) ON DELETE SET NULL,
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
COMMENT ON COLUMN public.campaign_custom_triumphs.created_by IS
  'Who added the triumph, so it can move to that user if triumphs later become user-owned custom content.';

CREATE INDEX idx_campaign_custom_triumphs_campaign_id ON public.campaign_custom_triumphs (campaign_id);
CREATE INDEX idx_campaign_custom_triumphs_created_by ON public.campaign_custom_triumphs (created_by);

ALTER TABLE public.campaign_custom_triumphs ENABLE ROW LEVEL SECURITY;

-- Signed-in users read, like campaigns; admins and the campaign's
-- owner/arbitrators write, like campaign_maps. A new row must name its creator.
CREATE POLICY "Allow authenticated users to view campaign custom triumphs"
  ON public.campaign_custom_triumphs FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Only admins or campaign arbs can insert custom triumphs"
  ON public.campaign_custom_triumphs FOR INSERT
  TO authenticated
  WITH CHECK (
    ((SELECT private.is_admin()) OR (SELECT private.is_arb(campaign_custom_triumphs.campaign_id)))
    AND created_by = (SELECT auth.uid())
  );

CREATE POLICY "Only admins or campaign arbs can update custom triumphs"
  ON public.campaign_custom_triumphs FOR UPDATE
  TO authenticated
  USING ((SELECT private.is_admin()) OR (SELECT private.is_arb(campaign_custom_triumphs.campaign_id)))
  WITH CHECK ((SELECT private.is_admin()) OR (SELECT private.is_arb(campaign_custom_triumphs.campaign_id)));

CREATE POLICY "Only admins or campaign arbs can delete custom triumphs"
  ON public.campaign_custom_triumphs FOR DELETE
  TO authenticated
  USING ((SELECT private.is_admin()) OR (SELECT private.is_arb(campaign_custom_triumphs.campaign_id)));

-- Edits change the name and measurement only: a triumph keeps its campaign and creator
REVOKE UPDATE ON public.campaign_custom_triumphs FROM anon, authenticated;
GRANT UPDATE (triumph, measurement, updated_at) ON public.campaign_custom_triumphs TO authenticated;

COMMIT;
