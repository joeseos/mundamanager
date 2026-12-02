-- Imported polls keep their votes: a vote is a user's or, like an imported post,
-- an imported author's, until the author's posts are claimed. Imported votes are
-- written by the import, with triggers off.
ALTER TABLE public.forum_poll_votes DROP CONSTRAINT forum_poll_votes_pkey;
ALTER TABLE public.forum_poll_votes ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE public.forum_poll_votes
  ADD COLUMN imported_author_id uuid REFERENCES public.forum_imported_authors(id) ON DELETE CASCADE,
  ADD CONSTRAINT forum_poll_votes_one_voter CHECK (num_nonnulls(user_id, imported_author_id) = 1);

CREATE UNIQUE INDEX forum_poll_votes_user_key
  ON public.forum_poll_votes (post_id, user_id, option);
-- Led by the author, so deleting an imported author (a rerun of the import) finds their votes
CREATE UNIQUE INDEX forum_poll_votes_imported_author_key
  ON public.forum_poll_votes (imported_author_id, post_id, option);

-- Polls can have up to 25 answers.
-- Same limit as FORUM_POLL_MAX_OPTIONS in utils/forum-poll.ts.
ALTER TABLE public.forum_posts DROP CONSTRAINT forum_posts_poll_check;
ALTER TABLE public.forum_posts ADD CONSTRAINT forum_posts_poll_check CHECK (
  poll IS NULL
  OR (
    jsonb_typeof(poll->'question') = 'string'
    AND jsonb_typeof(poll->'options') = 'array'
    AND jsonb_array_length(poll->'options') BETWEEN 2 AND 25
    AND jsonb_typeof(poll->'multiple') = 'boolean'
  )
);

-- A poll can have a last day for votes, poll->>'closes_on' (YYYY-MM-DD, UTC like
-- the forum's other dates). Changing only that keeps the votes, so an author can
-- set or move it once the poll has votes.

-- A poll takes no votes, and none back, in a locked thread or after its last day
CREATE OR REPLACE FUNCTION private.forum_poll_closed(poll jsonb, thread_locked boolean)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT thread_locked OR (poll->>'closes_on')::date < (now() AT TIME ZONE 'UTC')::date
$$;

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
    OR (NEW.poll ? 'closes_on' AND (NEW.poll->>'closes_on') !~ '^\d{4}-\d{2}-\d{2}$')
  ) THEN
    RAISE EXCEPTION 'This poll isn''t valid'
      USING ERRCODE = 'MM002';
  END IF;
  -- Votes compare against it as a date, so the cast refuses a day that doesn't exist
  PERFORM (NEW.poll->>'closes_on')::date;
  IF TG_OP = 'UPDATE' AND NEW.poll IS DISTINCT FROM OLD.poll AND NOT private.is_forum_moderator() THEN
    IF (SELECT t.is_locked FROM forum_threads t WHERE t.id = OLD.thread_id) THEN
      RAISE EXCEPTION 'This thread is locked'
        USING ERRCODE = 'MM002';
    END IF;
    IF (NEW.poll - 'closes_on') IS DISTINCT FROM (OLD.poll - 'closes_on')
      AND EXISTS (SELECT 1 FROM forum_poll_votes v WHERE v.post_id = NEW.id) THEN
      RAISE EXCEPTION 'The poll has votes, so it can''t be changed'
        USING ERRCODE = 'MM002';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.poll - 'closes_on') IS DISTINCT FROM (OLD.poll - 'closes_on') THEN
    DELETE FROM forum_poll_votes v WHERE v.post_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

-- No votes after the poll's last day, as in a locked thread
CREATE OR REPLACE FUNCTION public.forum_poll_votes_before_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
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
  IF private.forum_poll_closed(poll, is_locked) THEN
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

-- Votes can't be taken back once the poll is closed either
DROP POLICY "Users can take back their poll votes" ON public.forum_poll_votes;
CREATE POLICY "Users can take back their poll votes"
  ON public.forum_poll_votes FOR DELETE
  TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND NOT EXISTS (
      SELECT 1
      FROM public.forum_posts p
      JOIN public.forum_threads t ON t.id = p.thread_id
      WHERE p.id = post_id AND private.forum_poll_closed(p.poll, t.is_locked)
    )
  );
