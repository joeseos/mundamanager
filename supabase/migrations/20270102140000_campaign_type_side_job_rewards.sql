-- N26 Side Job rewards. The rulebook gives no Side Job a reward of its own: a
-- completed Side Job pays by campaign phase (Core Campaign: D3x10 credits in
-- Occupation, D6x10 in Takeover). So a reward belongs to a phase of a campaign
-- type, and the live battle Wrap-up shows the one for its campaign's current
-- phase.
--
-- A reward is paid in credits or in one of the campaign type's resources, and a
-- phase may pay several. phase is a name in campaign_types.phases, which is a
-- list of names, so no FK sees it: the admin form saves a type's rewards with
-- its phases, and the save drops rewards of a phase it removes.
--
-- DEPLOY ORDER: apply before deploying the code; the campaign type catalog reads this table.

BEGIN;

CREATE TABLE public.campaign_type_side_job_rewards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone,
  campaign_type_id uuid NOT NULL REFERENCES public.campaign_types(id) ON DELETE CASCADE,
  phase text NOT NULL,
  campaign_type_resource_id uuid REFERENCES public.campaign_type_resources(id) ON DELETE CASCADE,
  amount text NOT NULL,
  -- Dice notation the Wrap-up rolls: '10', 'D3', '2D6', 'D3+1', 'D3x10'.
  CONSTRAINT campaign_type_side_job_rewards_amount_check
    CHECK (amount ~ '^([0-9]+|[0-9]*D[0-9]+(\+[0-9]+)?)(x[0-9]+)?$'),
  CONSTRAINT campaign_type_side_job_rewards_phase_resource_key
    UNIQUE NULLS NOT DISTINCT (campaign_type_id, phase, campaign_type_resource_id)
);

COMMENT ON TABLE public.campaign_type_side_job_rewards IS
  'What a gang earns for completing its N26 Side Job, by campaign phase: one row per phase and resource';
COMMENT ON COLUMN public.campaign_type_side_job_rewards.phase IS
  'A phase name in campaign_types.phases, matched against campaigns.current_phase.';
COMMENT ON COLUMN public.campaign_type_side_job_rewards.campaign_type_resource_id IS
  'The campaign type resource paid. NULL pays credits.';
COMMENT ON COLUMN public.campaign_type_side_job_rewards.amount IS
  'How much, in dice notation: ''D3x10'' is D3 times 10.';

-- The unique key leads with campaign_type_id, so it serves that FK too.
CREATE INDEX idx_campaign_type_side_job_rewards_resource_id
  ON public.campaign_type_side_job_rewards (campaign_type_resource_id)
  WHERE campaign_type_resource_id IS NOT NULL;

ALTER TABLE public.campaign_type_side_job_rewards ENABLE ROW LEVEL SECURITY;

-- Same shape as campaign_type_resources: readable by signed-in users, written by admins.
CREATE POLICY "Authenticated users can view campaign type side job rewards"
  ON public.campaign_type_side_job_rewards FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Only admin can create campaign type side job rewards"
  ON public.campaign_type_side_job_rewards FOR INSERT
  TO authenticated
  WITH CHECK ((SELECT private.is_admin()));

CREATE POLICY "Only admin can update campaign type side job rewards"
  ON public.campaign_type_side_job_rewards FOR UPDATE
  TO authenticated
  USING ((SELECT private.is_admin()))
  WITH CHECK ((SELECT private.is_admin()));

CREATE POLICY "Only admin can delete campaign type side job rewards"
  ON public.campaign_type_side_job_rewards FOR DELETE
  TO authenticated
  USING ((SELECT private.is_admin()));

-- The N26 Core Campaign's rewards (Core Rulebook 2026, p123).
INSERT INTO public.campaign_type_side_job_rewards (campaign_type_id, phase, amount)
SELECT ct.id, reward.phase, reward.amount
FROM public.campaign_types ct
JOIN public.editions e ON e.id = ct.edition_id
CROSS JOIN (VALUES ('Occupation', 'D3x10'), ('Takeover', 'D6x10')) AS reward (phase, amount)
WHERE ct.campaign_type_name = 'Core Campaign'
  AND e.slug = 'n26'
  AND ct.phases ? reward.phase
ON CONFLICT DO NOTHING;

COMMIT;
