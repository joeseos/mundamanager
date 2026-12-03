-- Forum bans: moderators ban a member from writing in the forum, for a set time or
-- until lifted. A banned member can still read the forum and use the rest of the app;
-- only the forum's tables and its image folder check the ban.
--
-- Design notes:
-- - One row per ban, never deleted by moderators, so the table is also the record
--   of who banned whom, why, and who lifted it. Banning someone already banned
--   lifts their current ban and starts the new one.
-- - A ban is in force until expires_at (NULL means permanent) unless lifted_at is set.
-- - One guard trigger on each forum table that members write to refuses the write
--   while the writer is banned, with an MM002 message the app shows as it is.
--   Reading, removing your own like or vote, and marking threads read stay open.
--
-- DEPLOY ORDER: apply after 20261202090000_forum_poll_votes_and_close_date.sql.

BEGIN;

CREATE TABLE public.forum_bans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  reason text NOT NULL,
  expires_at timestamp with time zone,
  banned_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  lifted_at timestamp with time zone,
  lifted_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone,
  CONSTRAINT forum_bans_reason_length CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500)
);

COMMENT ON TABLE public.forum_bans IS
  'Members banned from writing in the forum, one row per ban, kept after it ends. The member and moderators can see it.';
COMMENT ON COLUMN public.forum_bans.expires_at IS
  'When the ban ends; NULL for a permanent ban.';
COMMENT ON COLUMN public.forum_bans.lifted_at IS
  'When a moderator ended the ban early, or replaced it with a new one.';

CREATE INDEX forum_bans_user_idx ON public.forum_bans (user_id, created_at DESC);
CREATE INDEX forum_bans_banned_by_idx ON public.forum_bans (banned_by);
CREATE INDEX forum_bans_lifted_by_idx ON public.forum_bans (lifted_by);

-- Also defined in supabase/functions/is_forum_banned.sql (deployed on merge).
CREATE OR REPLACE FUNCTION private.is_forum_banned()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, private
STABLE
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM forum_bans b
    WHERE b.user_id = auth.uid()
    AND b.lifted_at IS NULL
    AND (b.expires_at IS NULL OR b.expires_at > now())
  );
$$;

-- A ban is set by the moderator who makes it and can't be backdated or aimed at a
-- moderator. Setting lifted_at lifts it, once. Only on lifted_at, so a deleted
-- moderator's banned_by/lifted_by going NULL doesn't lift or fail.
CREATE OR REPLACE FUNCTION public.forum_bans_before_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.lifted_at IS NOT NULL THEN
      RAISE EXCEPTION 'This ban was already lifted' USING ERRCODE = 'MM002';
    END IF;
    NEW.lifted_at := now();
    NEW.lifted_by := auth.uid();
    NEW.updated_at := now();
    RETURN NEW;
  END IF;

  IF EXISTS (SELECT 1 FROM profiles p WHERE p.id = NEW.user_id AND p.user_role IN ('admin', 'moderator')) THEN
    RAISE EXCEPTION 'Moderators and admins can''t be banned' USING ERRCODE = 'MM002';
  END IF;
  IF NEW.expires_at <= now() THEN
    RAISE EXCEPTION 'A ban has to end in the future' USING ERRCODE = 'MM002';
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

CREATE TRIGGER forum_bans_before_write
  BEFORE INSERT OR UPDATE OF lifted_at ON public.forum_bans
  FOR EACH ROW EXECUTE FUNCTION public.forum_bans_before_write();

REVOKE ALL ON FUNCTION public.forum_bans_before_write() FROM PUBLIC, anon, authenticated;

ALTER TABLE public.forum_bans ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Members and moderators can view bans"
  ON public.forum_bans FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()) OR (SELECT private.is_forum_moderator()));

CREATE POLICY "Moderators can ban members"
  ON public.forum_bans FOR INSERT
  TO authenticated
  WITH CHECK ((SELECT private.is_forum_moderator()));

CREATE POLICY "Moderators can lift bans"
  ON public.forum_bans FOR UPDATE
  TO authenticated
  USING ((SELECT private.is_forum_moderator()))
  WITH CHECK ((SELECT private.is_forum_moderator()));

CREATE POLICY forum_bans_admin_delete_policy
  ON public.forum_bans FOR DELETE
  TO authenticated
  USING ((SELECT private.is_admin()));

REVOKE ALL ON public.forum_bans FROM PUBLIC, anon, authenticated;
GRANT SELECT, DELETE ON public.forum_bans TO authenticated;
GRANT INSERT (user_id, reason, expires_at) ON public.forum_bans TO authenticated;
GRANT UPDATE (lifted_at) ON public.forum_bans TO authenticated;
GRANT ALL ON public.forum_bans TO service_role;

-- Refuses a write to the forum while the writer is banned
CREATE OR REPLACE FUNCTION public.forum_ban_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
BEGIN
  IF private.is_forum_banned() THEN
    RAISE EXCEPTION 'You are banned from the forum' USING ERRCODE = 'MM002';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

REVOKE ALL ON FUNCTION public.forum_ban_guard() FROM PUBLIC, anon, authenticated;

-- New threads (create_forum_thread too) and renames
CREATE TRIGGER forum_ban_guard
  BEFORE INSERT OR UPDATE OF title ON public.forum_threads
  FOR EACH ROW EXECUTE FUNCTION public.forum_ban_guard();

-- Posts, edits and polls; moderators removing a banned member's post aren't banned themselves
CREATE TRIGGER forum_ban_guard
  BEFORE INSERT OR UPDATE OF content, poll ON public.forum_posts
  FOR EACH ROW EXECUTE FUNCTION public.forum_ban_guard();

CREATE TRIGGER forum_ban_guard
  BEFORE INSERT ON public.forum_post_likes
  FOR EACH ROW EXECUTE FUNCTION public.forum_ban_guard();

CREATE TRIGGER forum_ban_guard
  BEFORE INSERT ON public.forum_poll_votes
  FOR EACH ROW EXECUTE FUNCTION public.forum_ban_guard();

CREATE TRIGGER forum_ban_guard
  BEFORE INSERT ON public.forum_reports
  FOR EACH ROW EXECUTE FUNCTION public.forum_ban_guard();

CREATE TRIGGER forum_ban_guard
  BEFORE INSERT OR UPDATE ON public.forum_article_submissions
  FOR EACH ROW EXECUTE FUNCTION public.forum_ban_guard();

-- Tags on your own thread (set_forum_thread_tags)
CREATE TRIGGER forum_ban_guard
  BEFORE INSERT OR DELETE ON public.forum_thread_tags
  FOR EACH ROW EXECUTE FUNCTION public.forum_ban_guard();

-- Post images: as in 20261023140000_create_forum.sql, and not while banned
DROP POLICY IF EXISTS "Forum images can be uploaded by their owner" ON storage.objects;
DROP POLICY IF EXISTS "Forum images can be updated by their owner" ON storage.objects;

CREATE POLICY "Forum images can be uploaded by their owner"
    ON storage.objects FOR INSERT
    TO authenticated
    WITH CHECK (
        bucket_id = 'users-images'
        AND SPLIT_PART(name, '/', 1) = 'forum'
        AND SPLIT_PART(name, '/', 2) = (SELECT auth.uid())::text
        AND NOT (SELECT private.is_forum_banned())
    );

CREATE POLICY "Forum images can be updated by their owner"
    ON storage.objects FOR UPDATE
    TO authenticated
    USING (
        bucket_id = 'users-images'
        AND SPLIT_PART(name, '/', 1) = 'forum'
        AND SPLIT_PART(name, '/', 2) = (SELECT auth.uid())::text
    )
    WITH CHECK (
        bucket_id = 'users-images'
        AND SPLIT_PART(name, '/', 1) = 'forum'
        AND SPLIT_PART(name, '/', 2) = (SELECT auth.uid())::text
        AND NOT (SELECT private.is_forum_banned())
    );

COMMIT;
