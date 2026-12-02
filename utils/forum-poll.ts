// A forum poll as the opening post's text holds it (a block in the editor) and
// forum_posts.poll saves it. Shared by the editor and the server, so it imports nothing.

export interface ForumPollDefinition {
  question: string;
  options: string[];
  /** Voters can pick several answers. */
  multiple: boolean;
  /** The last day votes are taken (YYYY-MM-DD, UTC like the other forum dates); none keeps the poll open. */
  closes_on?: string;
}

export const FORUM_POLL_QUESTION_MAX_LENGTH = 200;
export const FORUM_POLL_OPTION_MAX_LENGTH = 100;
// Same limits as the forum_posts.poll check constraint
export const FORUM_POLL_MIN_OPTIONS = 2;
export const FORUM_POLL_MAX_OPTIONS = 25;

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
  const closesOn = typeof poll.closes_on === 'string' && poll.closes_on ? poll.closes_on : undefined;
  const lastDay = closesOn && new Date(`${closesOn}T00:00:00Z`);
  if (lastDay && (isNaN(lastDay.getTime()) || lastDay.toISOString().slice(0, 10) !== closesOn)) return "The poll's last day isn't a date";
  return { question, options, multiple: poll.multiple === true, ...(closesOn && { closes_on: closesOn }) };
}

/** Today as YYYY-MM-DD in UTC, as a poll's last day is. */
export const forumPollToday = () => new Date().toISOString().slice(0, 10);

/** Whether the poll's last day has passed. */
export function isForumPollClosed(poll: Pick<ForumPollDefinition, 'closes_on'>, today = forumPollToday()): boolean {
  return !!poll.closes_on && today > poll.closes_on;
}

/**
 * A poll block in sanitized post HTML: a figure holding the poll as URI-encoded JSON in
 * data-poll (no characters HTML escapes),
 * around the question and options as text for anywhere that shows the post's HTML
 * as it is. The editor puts no figure inside it, so the first closing figure ends it.
 */
export const FORUM_POLL_BLOCK = /<figure [^>]*data-type="poll"[^>]*>[\s\S]*?<\/figure>/;
