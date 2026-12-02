-- Polls imported from YakTribe keep their votes: a vote is a user's or, like an
-- imported post, an imported author's, until the author's posts are claimed.
-- Imported votes are written by the import, with triggers off.
ALTER TABLE public.forum_poll_votes DROP CONSTRAINT forum_poll_votes_pkey;
ALTER TABLE public.forum_poll_votes ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE public.forum_poll_votes
  ADD COLUMN imported_author_id uuid REFERENCES public.forum_imported_authors(id) ON DELETE CASCADE,
  ADD CONSTRAINT forum_poll_votes_one_voter CHECK (num_nonnulls(user_id, imported_author_id) = 1);

CREATE UNIQUE INDEX forum_poll_votes_user_key
  ON public.forum_poll_votes (post_id, user_id, option);
CREATE UNIQUE INDEX forum_poll_votes_imported_author_key
  ON public.forum_poll_votes (post_id, imported_author_id, option);
-- Deleting an imported author (a rerun of the import) finds their votes
CREATE INDEX forum_poll_votes_imported_author_idx
  ON public.forum_poll_votes (imported_author_id);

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
