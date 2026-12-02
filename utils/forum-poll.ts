// A forum poll as the opening post's text holds it (a block in the editor) and
// forum_posts.poll saves it. Shared by the editor and the server, so it imports nothing.

export interface ForumPollDefinition {
  question: string;
  options: string[];
  /** Voters can pick several answers. */
  multiple: boolean;
  /** A YakTribe poll's final counts: imported polls are closed, as their voters have no profiles. */
  results?: { counts: number[]; voters: number };
}

export const FORUM_POLL_QUESTION_MAX_LENGTH = 200;
export const FORUM_POLL_OPTION_MAX_LENGTH = 100;
// Same limits as the forum_posts.poll check constraint
export const FORUM_POLL_MIN_OPTIONS = 2;
export const FORUM_POLL_MAX_OPTIONS = 10;

/** A poll as the editor saves it, trimmed and without blank answers, or why it can't be posted. */
export function normaliseForumPoll(value: unknown): ForumPollDefinition | string {
  const poll = (value ?? {}) as Partial<Record<keyof ForumPollDefinition, unknown>>;
  const question = typeof poll.question === 'string' ? poll.question.trim() : '';
  const options = (Array.isArray(poll.options) ? poll.options : [])
    .map((option) => (typeof option === 'string' ? option.trim() : ''))
    .filter(Boolean);
  if (!question) return 'Give the poll a question';
  if (question.length > FORUM_POLL_QUESTION_MAX_LENGTH) return `Poll questions can be at most ${FORUM_POLL_QUESTION_MAX_LENGTH} characters`;
  if (options.length < FORUM_POLL_MIN_OPTIONS) return `Give the poll at least ${FORUM_POLL_MIN_OPTIONS} answers`;
  if (options.length > FORUM_POLL_MAX_OPTIONS) return `Polls can have at most ${FORUM_POLL_MAX_OPTIONS} answers`;
  if (options.some((option) => option.length > FORUM_POLL_OPTION_MAX_LENGTH)) {
    return `Poll answers can be at most ${FORUM_POLL_OPTION_MAX_LENGTH} characters`;
  }
  return { question, options, multiple: poll.multiple === true };
}

/**
 * A poll block in sanitized post HTML: a figure holding the poll as URI-encoded JSON in
 * data-poll (no characters HTML escapes),
 * around the question and options as text for anywhere that shows the post's HTML
 * as it is. The editor puts no figure inside it, so the first closing figure ends it.
 */
export const FORUM_POLL_BLOCK = /<figure [^>]*data-type="poll"[^>]*>[\s\S]*?<\/figure>/;
