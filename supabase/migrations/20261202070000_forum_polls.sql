-- Forum polls: a thread's opening post can hold one poll, written as a block in
-- the post's text. The server action reads it out of the HTML into
-- forum_posts.poll, and votes go in forum_poll_votes, one row per option picked.

ALTER TABLE public.forum_posts
  ADD COLUMN poll jsonb CHECK (
    poll IS NULL
    OR (
      jsonb_typeof(poll->'question') = 'string'
      AND jsonb_typeof(poll->'options') = 'array'
      AND jsonb_array_length(poll->'options') BETWEEN 2 AND 10
      AND jsonb_typeof(poll->'multiple') = 'boolean'
    )
  );

-- Only an opening post has a poll, its question and options are text within the
-- editor's limits, and only moderators can change it once it has votes, which
-- clears them, as they would count for other answers, or once its thread is
-- locked. Runs after
-- forum_posts_before_insert (triggers fire by name), which numbers the post.
CREATE OR REPLACE FUNCTION public.forum_posts_poll_rules()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
BEGIN
  IF NEW.poll IS NOT NULL AND NEW.post_number <> 1 THEN
    RAISE EXCEPTION 'Only a thread''s opening post can have a poll'
      USING ERRCODE = 'MM002';
  END IF;
  IF NEW.poll IS NOT NULL AND (
    jsonb_typeof(NEW.poll->'question') IS DISTINCT FROM 'string'
    OR length(NEW.poll->>'question') NOT BETWEEN 1 AND 200
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(NEW.poll->'options') o
      WHERE jsonb_typeof(o) <> 'string' OR length(o #>> '{}') NOT BETWEEN 1 AND 100
    )
  ) THEN
    RAISE EXCEPTION 'This poll isn''t valid'
      USING ERRCODE = 'MM002';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.poll IS DISTINCT FROM OLD.poll AND NOT private.is_forum_moderator() THEN
    IF (SELECT t.is_locked FROM forum_threads t WHERE t.id = OLD.thread_id) THEN
      RAISE EXCEPTION 'This thread is locked'
        USING ERRCODE = 'MM002';
    END IF;
    IF EXISTS (SELECT 1 FROM forum_poll_votes v WHERE v.post_id = NEW.id) THEN
      RAISE EXCEPTION 'The poll has votes, so it can''t be changed'
        USING ERRCODE = 'MM002';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.poll IS DISTINCT FROM OLD.poll THEN
    DELETE FROM forum_poll_votes v WHERE v.post_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TABLE public.forum_poll_votes (
  post_id uuid NOT NULL REFERENCES public.forum_posts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  -- The answer's place in forum_posts.poll->'options', from 0
  option smallint NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, user_id, option)
);

CREATE INDEX forum_poll_votes_user_idx
  ON public.forum_poll_votes (user_id);

CREATE TRIGGER forum_posts_poll_rules
  BEFORE INSERT OR UPDATE OF poll ON public.forum_posts
  FOR EACH ROW
  EXECUTE FUNCTION public.forum_posts_poll_rules();

-- Votes: only on a real answer of a post's poll, and not once its thread is
-- locked, which closes the poll. On a one-answer poll a new vote replaces the old.
CREATE OR REPLACE FUNCTION public.forum_poll_votes_before_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  poll jsonb;
  is_locked boolean;
BEGIN
  SELECT p.poll, t.is_locked INTO poll, is_locked
  FROM forum_posts p
  JOIN forum_threads t ON t.id = p.thread_id
  WHERE p.id = NEW.post_id AND p.deleted_at IS NULL
  -- Waits for a poll being changed at the same moment, whose votes it clears
  FOR SHARE OF p;

  IF poll IS NULL OR NEW.option < 0 OR NEW.option >= jsonb_array_length(poll->'options') THEN
    RAISE EXCEPTION 'This poll has no such answer'
      USING ERRCODE = 'MM002';
  END IF;
  IF is_locked THEN
    RAISE EXCEPTION 'This poll is closed'
      USING ERRCODE = 'MM002';
  END IF;

  IF NOT (poll->>'multiple')::boolean THEN
    -- One vote at a time for the user on this poll, so two at once can't both stay
    PERFORM pg_advisory_xact_lock(hashtext(NEW.post_id::text || NEW.user_id::text));
    DELETE FROM forum_poll_votes v WHERE v.post_id = NEW.post_id AND v.user_id = NEW.user_id;
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER forum_poll_votes_before_insert
  BEFORE INSERT ON public.forum_poll_votes
  FOR EACH ROW
  EXECUTE FUNCTION public.forum_poll_votes_before_insert();

REVOKE ALL ON FUNCTION public.forum_posts_poll_rules() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.forum_poll_votes_before_insert() FROM PUBLIC, anon, authenticated;

-- Users see and change only their own votes. The thread page counts them on
-- the server, through app_server (auth.uid() NULL).
ALTER TABLE public.forum_poll_votes ENABLE ROW LEVEL SECURITY;

CREATE POLICY "App server can count poll votes"
  ON public.forum_poll_votes FOR SELECT
  TO app_server
  USING (true);

CREATE POLICY "Users can view their own poll votes"
  ON public.forum_poll_votes FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()));

CREATE POLICY "Users can vote in polls"
  ON public.forum_poll_votes FOR INSERT
  TO authenticated
  WITH CHECK (user_id = (SELECT auth.uid()));

-- Not once the thread is locked. RLS leaves out the deletes that follow a deleted post or account.
CREATE POLICY "Users can take back their poll votes"
  ON public.forum_poll_votes FOR DELETE
  TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND NOT EXISTS (
      SELECT 1
      FROM public.forum_posts p
      JOIN public.forum_threads t ON t.id = p.thread_id
      WHERE p.id = post_id AND t.is_locked
    )
  );

REVOKE ALL ON public.forum_poll_votes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.forum_poll_votes TO authenticated;
GRANT ALL ON public.forum_poll_votes TO service_role;
GRANT INSERT (poll), UPDATE (poll) ON public.forum_posts TO authenticated;

-- create_forum_thread takes the opening post's poll. Also defined in
-- supabase/functions/create_forum_thread.sql (deployed on merge).
DROP FUNCTION IF EXISTS public.create_forum_thread(uuid, text, text, uuid[]);

CREATE OR REPLACE FUNCTION public.create_forum_thread(
  p_category_id uuid,
  p_title text,
  p_content text,
  p_tag_ids uuid[] DEFAULT '{}',
  p_poll jsonb DEFAULT NULL
)
RETURNS public.forum_threads
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  thread forum_threads%ROWTYPE;
BEGIN
  INSERT INTO forum_threads (category_id, title, author_id)
  VALUES (p_category_id, p_title, auth.uid())
  RETURNING * INTO thread;

  INSERT INTO forum_posts (thread_id, author_id, content, poll)
  VALUES (thread.id, auth.uid(), p_content, p_poll);

  PERFORM set_forum_thread_tags(thread.id, p_tag_ids);

  RETURN thread;
END;
$$;

REVOKE ALL ON FUNCTION public.create_forum_thread(uuid, text, text, uuid[], jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_forum_thread(uuid, text, text, uuid[], jsonb) TO authenticated, service_role;
