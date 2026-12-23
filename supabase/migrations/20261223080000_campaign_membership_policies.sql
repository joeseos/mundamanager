-- Enforces in the database what the app already does when players and gangs
-- join a campaign:
--   * the Owner row a player adds for themselves is the campaign creator's, and
--     only while the campaign has no members (createCampaign)
--   * only the Owner hands over the Owner role (updateMemberRole)
--   * a gang is ACCEPTED only by its own owner, so an Owner or Arbitrator adds
--     someone else's gang as PENDING (addGangToCampaign, acceptGangInvite)
--   * a campaign_gangs row stays with its campaign and gang
--   * a gang keeps its owner when an Arbitrator edits it
-- Site admins are exempt. SECURITY DEFINER functions and the service role
-- bypass these policies, as before.

BEGIN;

-- campaign_members ------------------------------------------------------------

DROP POLICY IF EXISTS "Only campaign ARBITRATOR/OWNER or system admin can invite membe" ON public.campaign_members;
DROP POLICY IF EXISTS "Creators, arbitrators and admins can add campaign members" ON public.campaign_members;
CREATE POLICY "Creators, arbitrators and admins can add campaign members" ON public.campaign_members
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT private.is_admin())
    OR (
      (SELECT private.is_arb(campaign_members.campaign_id))
      AND (
        role IS DISTINCT FROM 'OWNER'
        -- The caller is the Owner, or the player already is: a player has one
        -- row for each gang they bring
        OR EXISTS (
          SELECT 1
          FROM public.campaign_members cm
          WHERE cm.campaign_id = campaign_members.campaign_id
            AND cm.role = 'OWNER'
            AND cm.user_id IN ((SELECT auth.uid()), campaign_members.user_id)
        )
      )
    )
    OR (
      user_id = (SELECT auth.uid())
      AND role = 'OWNER'
      AND EXISTS (
        SELECT 1
        FROM public.campaigns c
        WHERE c.id = campaign_members.campaign_id
          AND c.created_by = (SELECT auth.uid())
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.campaign_members cm
        WHERE cm.campaign_id = campaign_members.campaign_id
      )
    )
  );

-- USING is unchanged: Owners, Arbitrators and admins update members.
ALTER POLICY "Only campaign ARBITRATOR/OWNER or system admin can update membe" ON public.campaign_members
  WITH CHECK (
    (SELECT private.is_admin())
    OR (
      (SELECT private.is_arb(campaign_members.campaign_id))
      AND (
        role IS DISTINCT FROM 'OWNER'
        -- The caller is the Owner, or the player already is: a player has one
        -- row for each gang they bring
        OR EXISTS (
          SELECT 1
          FROM public.campaign_members cm
          WHERE cm.campaign_id = campaign_members.campaign_id
            AND cm.role = 'OWNER'
            AND cm.user_id IN ((SELECT auth.uid()), campaign_members.user_id)
        )
      )
    )
  );

-- campaign_gangs --------------------------------------------------------------

-- The old UPDATE policy has a line break in its name, stored as CRLF or LF
-- depending on the database, so both are dropped by what they are.
DO $$
DECLARE
  policy_name text;
BEGIN
  FOR policy_name IN
    SELECT policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'campaign_gangs'
      AND cmd IN ('INSERT', 'UPDATE')
  LOOP
    EXECUTE format('DROP POLICY %I ON public.campaign_gangs', policy_name);
  END LOOP;
END $$;

CREATE POLICY "Gang owners, arbitrators and admins can add campaign gangs" ON public.campaign_gangs
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT private.is_admin())
    OR (
      (SELECT private.is_arb(campaign_gangs.campaign_id))
      AND status IS DISTINCT FROM 'ACCEPTED'
    )
    OR (
      campaign_id IN (
        SELECT cm.campaign_id
        FROM public.campaign_members cm
        WHERE cm.user_id = (SELECT auth.uid())
      )
      AND gang_id IN (
        SELECT g.id
        FROM public.gangs g
        WHERE g.user_id = (SELECT auth.uid())
      )
    )
  );

CREATE POLICY "Gang owners, arbitrators and admins can update campaign gangs" ON public.campaign_gangs
  FOR UPDATE TO authenticated
  USING (
    (SELECT private.is_admin())
    OR (SELECT private.is_arb(campaign_gangs.campaign_id))
    OR user_id = (SELECT auth.uid())
  )
  WITH CHECK (
    (SELECT private.is_admin())
    OR (
      (
        (SELECT private.is_arb(campaign_gangs.campaign_id))
        OR user_id = (SELECT auth.uid())
      )
      -- The subquery reads the row as it was before the update
      AND EXISTS (
        SELECT 1
        FROM public.campaign_gangs old
        WHERE old.id = campaign_gangs.id
          AND old.campaign_id = campaign_gangs.campaign_id
          AND old.gang_id = campaign_gangs.gang_id
          AND (
            old.status = 'ACCEPTED'
            OR campaign_gangs.status IS DISTINCT FROM 'ACCEPTED'
            OR campaign_gangs.gang_id IN (
              SELECT g.id
              FROM public.gangs g
              WHERE g.user_id = (SELECT auth.uid())
            )
          )
      )
    )
  );

-- gangs -----------------------------------------------------------------------

DROP POLICY IF EXISTS "Only gang owner, admin, or arbitrator can update" ON public.gangs;
CREATE POLICY "Only gang owner, admin, or arbitrator can update" ON public.gangs
  FOR UPDATE TO authenticated
  USING (
    (SELECT private.is_admin())
    OR user_id = (SELECT auth.uid())
    OR private.is_gang_arb(id)
  )
  -- USING decides who may update. The subquery reads the row as it was before
  -- the update, so the owner can't change.
  WITH CHECK (
    (SELECT private.is_admin())
    OR user_id = (SELECT g.user_id FROM public.gangs g WHERE g.id = gangs.id)
  );

COMMIT;
