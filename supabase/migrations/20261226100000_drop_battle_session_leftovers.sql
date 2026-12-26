-- Finish the battle sessions -> live battles rename (20261121140000).
-- Drops the old-name views kept for tabs on the previous deploy, renames the
-- three foreign keys that kept their old names for those views, and restates
-- the live battle policies without battle session aliases. The policy
-- expressions are unchanged apart from alias names, except that players can no
-- longer add themselves to a live battle or move their participant row.

BEGIN;

DROP VIEW public.battle_session_fighters, public.battle_session_participants, public.battle_sessions;

ALTER TABLE public.live_battles RENAME CONSTRAINT battle_sessions_crew_selection_id_fkey TO live_battles_crew_selection_id_fkey;
ALTER TABLE public.live_battles RENAME CONSTRAINT battle_sessions_deployment_id_fkey TO live_battles_deployment_id_fkey;
ALTER TABLE public.live_battles RENAME CONSTRAINT battle_sessions_objective_id_fkey TO live_battles_objective_id_fkey;

-- live_battles
ALTER POLICY "Admins, arbs, creator or participants can delete live battle" ON public.live_battles
  USING (
    (SELECT private.is_admin())
    OR (SELECT private.is_arb(live_battles.campaign_id))
    OR created_by = (SELECT auth.uid())
    OR id IN (SELECT lbp.live_battle_id FROM public.live_battle_participants lbp WHERE lbp.user_id = (SELECT auth.uid()))
  );

ALTER POLICY "Admins, arbs, creator or participants can update live battle" ON public.live_battles
  USING (
    (SELECT private.is_admin())
    OR (SELECT private.is_arb(live_battles.campaign_id))
    OR created_by = (SELECT auth.uid())
    OR id IN (SELECT lbp.live_battle_id FROM public.live_battle_participants lbp WHERE lbp.user_id = (SELECT auth.uid()))
  )
  WITH CHECK (
    (SELECT private.is_admin())
    OR (SELECT private.is_arb(live_battles.campaign_id))
    OR created_by = (SELECT auth.uid())
    OR id IN (SELECT lbp.live_battle_id FROM public.live_battle_participants lbp WHERE lbp.user_id = (SELECT auth.uid()))
  );

-- live_battle_participants
ALTER POLICY "Admins, arbs, creator or self can delete participants" ON public.live_battle_participants
  USING (
    (SELECT private.is_admin())
    OR EXISTS (
      SELECT 1 FROM public.live_battles lb
      WHERE lb.id = live_battle_participants.live_battle_id
        AND (lb.created_by = (SELECT auth.uid()) OR private.is_arb(lb.campaign_id))
    )
    OR user_id = (SELECT auth.uid())
  );

-- Only the creator, an arbitrator or an admin adds participants (createLiveBattle
-- and addParticipant both check canManageLiveBattle), so the self branch goes.
ALTER POLICY "Admins, arbs, creator or self can insert participants" ON public.live_battle_participants
  RENAME TO "Admins, arbs or creator can insert participants";
ALTER POLICY "Admins, arbs or creator can insert participants" ON public.live_battle_participants
  WITH CHECK (
    (SELECT private.is_admin())
    OR EXISTS (
      SELECT 1 FROM public.live_battles lb
      WHERE lb.id = live_battle_participants.live_battle_id
        AND (lb.created_by = (SELECT auth.uid()) OR private.is_arb(lb.campaign_id))
    )
  );

ALTER POLICY "Admins, arbs, creator or self can update participants" ON public.live_battle_participants
  USING (
    (SELECT private.is_admin())
    OR EXISTS (
      SELECT 1 FROM public.live_battles lb
      WHERE lb.id = live_battle_participants.live_battle_id
        AND (lb.created_by = (SELECT auth.uid()) OR private.is_arb(lb.campaign_id))
    )
    OR user_id = (SELECT auth.uid())
  )
  WITH CHECK (
    (SELECT private.is_admin())
    OR EXISTS (
      SELECT 1 FROM public.live_battles lb
      WHERE lb.id = live_battle_participants.live_battle_id
        AND (lb.created_by = (SELECT auth.uid()) OR private.is_arb(lb.campaign_id))
    )
    OR user_id = (SELECT auth.uid())
  );

-- Players still update their own row (ready, side job, outcome, resources), but
-- no one may move a row to another live battle, user or gang.
REVOKE UPDATE ON public.live_battle_participants FROM anon, authenticated;
GRANT UPDATE (
  ready, role, side_job_id, side_job_name, side_job_completed,
  is_winner, claimed_territory, credits_earned, reputation_change, resource_changes
) ON public.live_battle_participants TO authenticated;

-- live_battle_fighters
ALTER POLICY "Admins, arbs or own participant can delete fighters" ON public.live_battle_fighters
  USING (
    (SELECT private.is_admin())
    OR EXISTS (
      SELECT 1 FROM public.live_battles lb
      WHERE lb.id = live_battle_fighters.live_battle_id AND private.is_arb(lb.campaign_id)
    )
    OR participant_id IN (SELECT lbp.id FROM public.live_battle_participants lbp WHERE lbp.user_id = (SELECT auth.uid()))
  );

ALTER POLICY "Admins, arbs or own participant can insert fighters" ON public.live_battle_fighters
  WITH CHECK (
    (SELECT private.is_admin())
    OR EXISTS (
      SELECT 1 FROM public.live_battles lb
      WHERE lb.id = live_battle_fighters.live_battle_id AND private.is_arb(lb.campaign_id)
    )
    OR participant_id IN (SELECT lbp.id FROM public.live_battle_participants lbp WHERE lbp.user_id = (SELECT auth.uid()))
  );

ALTER POLICY "Admins, arbs or own participant can update fighters" ON public.live_battle_fighters
  USING (
    (SELECT private.is_admin())
    OR EXISTS (
      SELECT 1 FROM public.live_battles lb
      WHERE lb.id = live_battle_fighters.live_battle_id AND private.is_arb(lb.campaign_id)
    )
    OR participant_id IN (SELECT lbp.id FROM public.live_battle_participants lbp WHERE lbp.user_id = (SELECT auth.uid()))
  )
  WITH CHECK (
    (SELECT private.is_admin())
    OR EXISTS (
      SELECT 1 FROM public.live_battles lb
      WHERE lb.id = live_battle_fighters.live_battle_id AND private.is_arb(lb.campaign_id)
    )
    OR participant_id IN (SELECT lbp.id FROM public.live_battle_participants lbp WHERE lbp.user_id = (SELECT auth.uid()))
  );

COMMIT;
