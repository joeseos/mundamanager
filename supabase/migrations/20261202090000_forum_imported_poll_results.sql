-- Polls can have up to 25 answers, so YakTribe's largest (24) import as polls.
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

-- Imported YakTribe polls are closed and keep their final counts in
-- forum_posts.poll->'results' ({ counts: number[], voters: number }), as their
-- voters have no profiles to hold votes. Only the import writes results (with
-- triggers off), an edit that leaves the poll as it was keeps them, and only
-- moderators can change the poll, as one with votes.
CREATE OR REPLACE FUNCTION public.forum_posts_poll_rules()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.poll ? 'results' AND NEW.poll = OLD.poll - 'results' THEN
    NEW.poll := OLD.poll;
  END IF;
  IF NEW.poll ? 'results' AND NEW.poll->'results' IS DISTINCT FROM OLD.poll->'results' THEN
    RAISE EXCEPTION 'This poll isn''t valid'
      USING ERRCODE = 'MM002';
  END IF;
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
    IF OLD.poll ? 'results' OR EXISTS (SELECT 1 FROM forum_poll_votes v WHERE v.post_id = NEW.id) THEN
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

-- An imported poll is closed, like one in a locked thread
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
  IF is_locked OR poll ? 'results' THEN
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
