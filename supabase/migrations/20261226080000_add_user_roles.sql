-- User roles move from profiles.user_role to their own table. Users may update
-- their own profiles row, so only column grants kept them from making
-- themselves admin; nobody but an admin can write user_roles.
--
-- One row per admin or moderator; a user with no row is a normal user.
-- The role helpers read this table instead of profiles, so the RLS policies
-- that call private.is_admin() / private.is_forum_moderator() don't change.
--
-- DEPLOY ORDER: apply before merge. profiles.user_role stays until
-- 20261226081000_drop_profiles_user_role.sql (after the deploy), so the live
-- app keeps working in between. Don't change roles between the two.

BEGIN;

CREATE TABLE public.user_roles (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('admin', 'moderator')),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone
);

COMMENT ON TABLE public.user_roles IS
  'Admins and moderators. A user with no row is a normal user. Only admins write it.';

INSERT INTO public.user_roles (user_id, role)
SELECT id, user_role
FROM public.profiles
WHERE user_role IN ('admin', 'moderator');

REVOKE ALL ON public.user_roles FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_roles TO authenticated;
GRANT ALL ON public.user_roles TO service_role;

ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;

-- The Admin and Moderator badges show who holds a role anyway
CREATE POLICY "Signed-in users can view user roles" ON public.user_roles
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY "Admins can insert user roles" ON public.user_roles
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.is_admin()));

CREATE POLICY "Admins can update user roles" ON public.user_roles
  FOR UPDATE TO authenticated
  USING ((SELECT private.is_admin()))
  WITH CHECK ((SELECT private.is_admin()));

CREATE POLICY "Admins can delete user roles" ON public.user_roles
  FOR DELETE TO authenticated
  USING ((SELECT private.is_admin()));

-- Also defined in supabase/functions/is_admin.sql (deployed on merge).
CREATE OR REPLACE FUNCTION private.is_admin()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, private
STABLE
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM user_roles r
    WHERE r.user_id = auth.uid()
    AND r.role = 'admin'
  );
$$;

-- Also defined in supabase/functions/is_forum_moderator.sql (deployed on merge).
CREATE OR REPLACE FUNCTION private.is_forum_moderator()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, private
STABLE
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM user_roles r
    WHERE r.user_id = auth.uid()
    AND r.role IN ('admin', 'moderator')
  );
$$;

-- Also defined in supabase/functions/check_permission.sql (deployed on merge).
CREATE OR REPLACE FUNCTION public.check_permission(
  p_user_id UUID,
  p_campaign_id UUID DEFAULT NULL,
  p_gang_id UUID DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_is_admin BOOLEAN := FALSE;
  v_campaign_role TEXT := NULL;
BEGIN
  v_is_admin := EXISTS (
    SELECT 1 FROM user_roles r WHERE r.user_id = p_user_id AND r.role = 'admin'
  );

  IF p_campaign_id IS NOT NULL THEN
    SELECT
      CASE
        WHEN bool_or(cm.role = 'OWNER') THEN 'OWNER'
        WHEN bool_or(cm.role = 'ARBITRATOR') THEN 'ARBITRATOR'
        WHEN bool_or(cm.role = 'MEMBER') THEN 'MEMBER'
        ELSE NULL
      END INTO v_campaign_role
    FROM campaign_members cm
    WHERE cm.campaign_id = p_campaign_id
      AND cm.user_id = p_user_id;

  ELSIF p_gang_id IS NOT NULL THEN
    SELECT
      CASE
        WHEN bool_or(cm.role = 'OWNER') THEN 'OWNER'
        WHEN bool_or(cm.role = 'ARBITRATOR') THEN 'ARBITRATOR'
        WHEN bool_or(cm.role = 'MEMBER') THEN 'MEMBER'
        ELSE NULL
      END INTO v_campaign_role
    FROM campaign_gangs cg
    INNER JOIN campaign_members cm ON cm.campaign_id = cg.campaign_id AND cm.user_id = p_user_id
    WHERE cg.gang_id = p_gang_id
      AND cg.status = 'ACCEPTED';
  END IF;

  RETURN json_build_object(
    'is_admin', v_is_admin,
    'campaign_role', v_campaign_role
  );
END;
$$;

-- Also defined in supabase/functions/custom_access_token_hook.sql (deployed on merge).
CREATE OR REPLACE FUNCTION public.custom_access_token_hook(event jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  claims jsonb;
  profile_row record;
BEGIN
  claims := event->'claims';

  SELECT
    r.role AS user_role,
    p.username,
    p.patreon_tier_id,
    p.patreon_tier_title,
    p.patron_status
  INTO profile_row
  FROM public.profiles p
  LEFT JOIN public.user_roles r ON r.user_id = p.id
  WHERE p.id = (event->>'user_id')::uuid;

  IF NOT FOUND THEN
    RETURN event;
  END IF;

  claims := jsonb_set(
    claims,
    '{user_profile}',
    jsonb_build_object(
      'user_role', COALESCE(profile_row.user_role, 'user'),
      'username', profile_row.username,
      'patreon_tier_id', profile_row.patreon_tier_id,
      'patreon_tier_title', profile_row.patreon_tier_title,
      'patron_status', profile_row.patron_status
    )
  );

  event := jsonb_set(event, '{claims}', claims);

  RETURN event;
END;
$$;

CREATE OR REPLACE FUNCTION public.forum_bans_before_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private'
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.lifted_at := now();
    NEW.lifted_by := auth.uid();
    NEW.updated_at := now();
    RETURN NEW;
  END IF;

  IF EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = NEW.user_id AND r.role IN ('admin', 'moderator')) THEN
    RAISE EXCEPTION 'Moderators and admins can''t be banned' USING ERRCODE = 'MM002';
  END IF;

  NEW.banned_by := auth.uid();
  NEW.created_at := now();
  NEW.updated_at := NULL;
  NEW.lifted_at := NULL;
  NEW.lifted_by := NULL;

  -- The new ban replaces the member's current one
  UPDATE forum_bans b
  SET lifted_at = now()
  WHERE b.user_id = NEW.user_id
    AND b.lifted_at IS NULL
    AND (b.expires_at IS NULL OR b.expires_at > now());

  RETURN NEW;
END;
$$;

-- Replaced by check_permission in 20260625120000, whose DROP never reached
-- production. Nothing calls it, and it read profiles.user_role.
DROP FUNCTION IF EXISTS public.get_gang_permissions(uuid, uuid);

COMMIT;
