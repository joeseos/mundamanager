'use server';

import { refresh } from 'next/cache';
import { after } from 'next/server';
import type { PostgrestError, SupabaseClient } from '@supabase/supabase-js';
import { createClient } from '@/utils/supabase/server';
import { getAuthenticatedUser, getClaims, isForumModeratorRole } from '@/utils/auth';
import {
  invalidateForumArticles,
  invalidateForumThread,
  invalidateForumThreadList,
  invalidateForumThreadPosts,
} from '@/utils/cache-tags';
import { isHtmlEffectivelyEmpty } from '@/utils/htmlCleanUp';
import { sanitizeArticleHtml } from '@/utils/sanitize-notification-html';
import {
  FORUM_THREADS_PER_PAGE,
  type ForumArticleSubmission,
  type ForumBan,
  forumArticlePath,
  forumCategoryPath,
  forumMentionIds,
  forumPollBlocks,
  type ForumPollResults,
  forumPostHref,
  type ForumTag,
  forumThreadPath,
  getForumArticleSubmission,
  getForumBan,
  getForumCategories,
  type ForumPostLikes,
  getForumPollResults,
  getForumPollVotes,
  getForumPostLikes,
  getForumPosts,
  getForumTags,
  getForumThread,
  getForumUnreadThreadNumbers,
} from '@/app/lib/forum';
import { type ForumPollDefinition, normaliseForumPoll } from '@/utils/forum-poll';

export interface ForumActionResult {
  success: boolean;
  error?: string;
  /** Where the client goes next: the new thread, or the post just made or edited. */
  path?: string;
}

// Same limits as the forum_threads and forum_posts check constraints
const TITLE_MAX_LENGTH = 150;
const CONTENT_MAX_LENGTH = 50000;

// The thread and its category, for the post's URL and the cache tags, and its author for reply notifications
const THREAD_SELECT = 'number, title, category_id, author_id, article_published_at, forum_categories(slug)';

interface ThreadRow {
  number: number;
  title: string;
  category_id: string;
  author_id: string | null;
  article_published_at: string | null;
  forum_categories: { slug: string } | null;
}

const isArticle = (thread: ThreadRow) => thread.article_published_at !== null;

function validateTitle(title: string): string | null {
  if (!title) return 'Give the thread a title';
  if (title.length > TITLE_MAX_LENGTH) return `Titles can be at most ${TITLE_MAX_LENGTH} characters`;
  return null;
}

function validateContent(content: string): string | null {
  if (content.length > CONTENT_MAX_LENGTH) return 'This post is too long';
  // What the page will show, so a post of only stripped markup counts as empty
  if (isHtmlEffectivelyEmpty(sanitizeArticleHtml(content))) return 'Write something first';
  return null;
}

/**
 * The forum triggers raise their messages for the user with SQLSTATE MM002
 * (posting limits, a locked thread, a removed post). Anything else is logged:
 * RLS refusals (42501) get `refusal`, other errors the fallback.
 */
function writeErrorMessage(error: PostgrestError, fallback: string, refusal = "You can't post here"): string {
  if (error.code === 'MM002') return error.message;
  console.error(fallback, error);
  return error.code === '42501' ? refusal : fallback;
}

/** The post's poll as forum_posts.poll saves it, or why it can't be posted. */
function readPoll(content: string): ForumPollDefinition | null | string {
  const blocks = forumPollBlocks(sanitizeArticleHtml(content));
  if (blocks.length > 1) return 'A post can have only one poll';
  return blocks.length ? normaliseForumPoll(blocks[0]) : null;
}

function postPath(thread: ThreadRow, postNumber: number): string {
  return forumPostHref(forumThreadPath(thread.forum_categories?.slug ?? '', thread.number, thread.title), postNumber);
}

// So one post can't notify a crowd
const MENTION_NOTIFY_LIMIT = 10;

/**
 * Notifies the people a new post mentions, and `replyTo` (the thread's author on
 * a reply) unless they're mentioned too. Edits notify no one, so editing a
 * mention out and back in can't notify someone again. Runs after the response,
 * as the post is saved by now, so a failure is only logged.
 */
async function notifyForumPost(
  supabase: SupabaseClient,
  params: { senderId: string; thread: ThreadRow; postNumber: number; content: string; replyTo?: string | null },
) {
  const { senderId, thread } = params;
  const mentioned = [...forumMentionIds(sanitizeArticleHtml(params.content))]
    .filter((id) => id !== senderId)
    .slice(0, MENTION_NOTIFY_LIMIT);
  const replyTo = params.replyTo && params.replyTo !== senderId && !mentioned.includes(params.replyTo) ? params.replyTo : null;
  if (!mentioned.length && !replyTo) return;

  // Also checks the mentioned ids are real users
  const { data: profiles, error } = await supabase.from('profiles').select('id, username').in('id', [senderId, ...mentioned]);
  if (error) {
    console.error('Failed to send the forum notifications', error);
    return;
  }

  const sender = profiles.find((profile) => profile.id === senderId)?.username ?? 'Someone';
  const notification = { sender_id: senderId, link: postPath(thread, params.postNumber) };
  const rows = profiles
    .filter((profile) => profile.id !== senderId)
    .map((profile) => ({
      ...notification,
      receiver_id: profile.id,
      type: 'forum_mention',
      text: `${sender} mentioned you in "${thread.title}".`,
    }));
  if (replyTo) {
    rows.push({ ...notification, receiver_id: replyTo, type: 'forum_reply', text: `${sender} replied to your thread "${thread.title}".` });
  }

  const { error: insertError } = await supabase.from('notifications').insert(rows);
  if (insertError) console.error('Failed to send the forum notifications', insertError);
}

export async function createForumThread(params: {
  categoryId: string;
  title: string;
  content: string;
  tagIds: string[];
}): Promise<ForumActionResult> {
  const title = params.title.trim();
  const invalid = validateTitle(title) ?? validateContent(params.content);
  if (invalid) return { success: false, error: invalid };
  const poll = readPoll(params.content);
  if (typeof poll === 'string') return { success: false, error: poll };

  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    // Starts the thread, its opening post and its tags in one transaction
    const { data: thread, error } = await supabase
      .rpc('create_forum_thread', {
        p_category_id: params.categoryId,
        p_title: title,
        p_content: params.content,
        p_tag_ids: params.tagIds,
        p_poll: poll,
      })
      .select(THREAD_SELECT)
      .single<ThreadRow>();
    if (error) return { success: false, error: writeErrorMessage(error, 'Failed to start the thread') };

    after(() => notifyForumPost(supabase, { senderId: user.id, thread, postNumber: 1, content: params.content }));
    invalidateForumThreadList(thread.category_id, thread.number);
    return { success: true, path: postPath(thread, 1) };
  } catch (error) {
    console.error('Failed to start the thread', error);
    return { success: false, error: 'Failed to start the thread' };
  }
}

export async function replyToForumThread(params: {
  threadId: string;
  content: string;
}): Promise<ForumActionResult> {
  const invalid = validateContent(params.content);
  if (invalid) return { success: false, error: invalid };

  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const { data: post, error } = await supabase
      .from('forum_posts')
      .insert({ thread_id: params.threadId, author_id: user.id, content: params.content })
      .select(`post_number, forum_threads(${THREAD_SELECT})`)
      .single<{ post_number: number; forum_threads: ThreadRow }>();
    if (error) return { success: false, error: writeErrorMessage(error, 'Failed to post the reply') };

    const thread = post.forum_threads;
    after(() =>
      notifyForumPost(supabase, {
        senderId: user.id,
        thread,
        postNumber: post.post_number,
        content: params.content,
        replyTo: thread.author_id,
      }),
    );
    invalidateForumThread(thread.category_id, thread.number, isArticle(thread));
    return { success: true, path: postPath(thread, post.post_number) };
  } catch (error) {
    console.error('Failed to post the reply', error);
    return { success: false, error: 'Failed to post the reply' };
  }
}

/** Edits a post. On a thread's opening post, `title` renames the thread too. */
export async function editForumPost(params: {
  postId: string;
  content: string;
  title?: string;
}): Promise<ForumActionResult> {
  const title = params.title?.trim();
  const invalid = (title === undefined ? null : validateTitle(title)) ?? validateContent(params.content);
  if (invalid) return { success: false, error: invalid };
  const poll = readPoll(params.content);
  if (typeof poll === 'string') return { success: false, error: poll };

  try {
    const supabase = await createClient();
    await getAuthenticatedUser(supabase);

    // RLS limits this to the author's own posts (and moderators), so other posts match no row
    const { data: post, error } = await supabase
      .from('forum_posts')
      .update({ content: params.content, poll })
      .eq('id', params.postId)
      .select(`post_number, thread_id, forum_threads(${THREAD_SELECT})`)
      .maybeSingle<{ post_number: number; thread_id: string; forum_threads: ThreadRow }>();
    if (error) return { success: false, error: writeErrorMessage(error, 'Failed to save the post') };
    if (!post) return { success: false, error: "You can't edit this post" };

    const thread = post.forum_threads;
    const renamed = title !== undefined && post.post_number === 1 && title !== thread.title;
    let titleError: PostgrestError | null = null;
    if (renamed) {
      ({ error: titleError } = await supabase.from('forum_threads').update({ title }).eq('id', post.thread_id));
      if (!titleError) thread.title = title;
    }

    // The content is saved even if the rename failed, so clear its cache either way.
    // Only a new title shows outside the thread, and an article's opening post on its card.
    const articleChanged = post.post_number === 1 && isArticle(thread);
    if (renamed && !titleError) invalidateForumThreadList(thread.category_id, thread.number, articleChanged);
    else {
      invalidateForumThreadPosts(thread.number);
      if (articleChanged) invalidateForumArticles();
    }
    if (titleError) return { success: false, error: writeErrorMessage(titleError, 'Failed to rename the thread') };
    return { success: true, path: postPath(thread, post.post_number) };
  } catch (error) {
    console.error('Failed to save the post', error);
    return { success: false, error: 'Failed to save the post' };
  }
}

const MODERATORS_ONLY = 'Only moderators can delete posts';

/**
 * Removes a post (moderators only). Removing a thread's opening post deletes the
 * thread; any other post keeps its place as "This post was removed".
 */
export async function deleteForumPost(postId: string): Promise<ForumActionResult> {
  try {
    const supabase = await createClient();
    await getAuthenticatedUser(supabase);

    const { data: post, error: readError } = await supabase
      .from('forum_posts')
      .select(`post_number, thread_id, forum_threads(${THREAD_SELECT})`)
      .eq('id', postId)
      .single<{ post_number: number; thread_id: string; forum_threads: ThreadRow }>();
    if (readError) throw readError;
    const thread = post.forum_threads;

    // RLS limits both to moderators: the thread delete matches no row, the post update is refused
    if (post.post_number === 1) {
      const { data: deleted, error } = await supabase
        .from('forum_threads')
        .delete()
        .eq('id', post.thread_id)
        .select('id');
      if (error) return { success: false, error: writeErrorMessage(error, 'Failed to delete the thread', MODERATORS_ONLY) };
      if (!deleted.length) return { success: false, error: MODERATORS_ONLY };

      invalidateForumThreadList(thread.category_id, thread.number, isArticle(thread));
      return { success: true, path: forumCategoryPath(thread.forum_categories?.slug ?? '') };
    }

    // The trigger sets deleted_at itself, empties the content and keeps it as a revision
    const { data: removed, error } = await supabase
      .from('forum_posts')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', postId)
      .select('id');
    if (error) return { success: false, error: writeErrorMessage(error, 'Failed to delete the post', MODERATORS_ONLY) };
    if (!removed.length) return { success: false, error: MODERATORS_ONLY };

    // The thread list shows nothing of a reply but the count, which a removal keeps
    invalidateForumThreadPosts(thread.number);
    return { success: true, path: postPath(thread, post.post_number) };
  } catch (error) {
    console.error('Failed to delete the post', error);
    return { success: false, error: 'Failed to delete the post' };
  }
}

const MODERATORS_ONLY_FLAGS = 'Only moderators can pin, lock or publish threads';
const MODERATORS_ONLY_MOVE = 'Only moderators can move threads';

/**
 * Pins or locks a thread, or publishes it as an article, or undoes it (moderators
 * only). The trigger stamps the publish time.
 */
export async function setForumThreadFlag(params: {
  threadId: string;
  flag: 'is_pinned' | 'is_locked' | 'is_article';
  value: boolean;
}): Promise<ForumActionResult> {
  const { flag, value } = params;
  // Server actions can be called with anything, so don't let the flag name another column
  if (flag !== 'is_pinned' && flag !== 'is_locked' && flag !== 'is_article') return { success: false, error: 'Unknown setting' };
  if (typeof value !== 'boolean') return { success: false, error: 'Unknown setting' };
  const publishing = flag === 'is_article' && value;
  const update = flag === 'is_article' ? { article_published_at: value ? new Date().toISOString() : null } : { [flag]: value };

  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    // RLS lets only the author and moderators update a thread, and the trigger refuses the author
    let query = supabase.from('forum_threads').update(update).eq('id', params.threadId);
    // Only an unpublished thread, so publishing twice doesn't notify the author twice
    if (publishing) query = query.is('article_published_at', null);
    const { data: thread, error } = await query.select(THREAD_SELECT).maybeSingle<ThreadRow>();
    if (error) return { success: false, error: writeErrorMessage(error, 'Failed to update the thread', MODERATORS_ONLY_FLAGS) };
    if (!thread) return { success: false, error: publishing ? 'This thread is already an article' : MODERATORS_ONLY_FLAGS };

    if (publishing) after(() => notifyArticleAuthor(supabase, user.id, thread, 'published'));
    // Unpublishing leaves article_published_at empty, but the card still has to go
    invalidateForumThread(thread.category_id, thread.number, flag === 'is_article' || isArticle(thread));
    return { success: true };
  } catch (error) {
    console.error('Failed to update the thread', error);
    return { success: false, error: 'Failed to update the thread' };
  }
}

/** Moves a thread to another category (moderators only). */
export async function moveForumThread(params: { threadId: string; categoryId: string }): Promise<ForumActionResult> {
  try {
    const supabase = await createClient();
    await getAuthenticatedUser(supabase);

    const { data: from, error: readError } = await supabase
      .from('forum_threads')
      .select('category_id')
      .eq('id', params.threadId)
      .maybeSingle();
    if (readError) throw readError;
    if (!from) return { success: false, error: 'This thread no longer exists' };
    if (from.category_id === params.categoryId) return { success: false, error: 'The thread is already in that category' };

    // RLS lets only the author and moderators update a thread, and the trigger refuses the author
    const { data: thread, error } = await supabase
      .from('forum_threads')
      .update({ category_id: params.categoryId })
      .eq('id', params.threadId)
      .select(THREAD_SELECT)
      .maybeSingle<ThreadRow>();
    if (error) return { success: false, error: writeErrorMessage(error, 'Failed to move the thread', MODERATORS_ONLY_MOVE) };
    if (!thread) return { success: false, error: MODERATORS_ONLY_MOVE };

    // Both categories' lists and counts change
    invalidateForumThread(from.category_id, thread.number);
    invalidateForumThreadList(thread.category_id, thread.number, isArticle(thread));
    return { success: true, path: postPath(thread, 1) };
  } catch (error) {
    console.error('Failed to move the thread', error);
    return { success: false, error: 'Failed to move the thread' };
  }
}

/** Replaces a thread's tags (its author and moderators; on a locked thread only moderators). */
export async function setForumThreadTags(params: { threadId: string; tagIds: string[] }): Promise<ForumActionResult> {
  try {
    const supabase = await createClient();
    await getAuthenticatedUser(supabase);

    const { data: thread, error } = await supabase
      .rpc('set_forum_thread_tags', { p_thread_id: params.threadId, p_tag_ids: params.tagIds })
      .select(THREAD_SELECT)
      .single<ThreadRow>();
    if (error) return { success: false, error: writeErrorMessage(error, 'Failed to update the tags') };

    invalidateForumThread(thread.category_id, thread.number, isArticle(thread));
    return { success: true };
  } catch (error) {
    console.error('Failed to update the tags', error);
    return { success: false, error: 'Failed to update the tags' };
  }
}

/** Every tag, loaded when the Edit tags dialog opens. */
export async function getForumTagOptions(): Promise<ForumTag[]> {
  return getForumTags();
}

/** The categories a moderator can move a thread to, loaded when the Move dialog opens. */
export async function getForumMoveCategories(): Promise<{ id: string; name: string }[]> {
  return (await getForumCategories()).map(({ id, name }) => ({ id, name }));
}

export interface ForumPollViewer extends ForumPollResults {
  /** The answers the viewer picked. */
  votes: number[];
}

export interface ForumThreadViewerData {
  /** By post id. */
  likes: Record<string, ForumPostLikes>;
  /** The opening post's poll, on the thread's first page. */
  poll: ForumPollViewer | null;
  submission: ForumArticleSubmission | null;
  /** The viewer's ban from the forum, which hides what they can't do. */
  ban: ForumBan | null;
}

/**
 * The thread page's parts for the signed-in viewer alone, loaded by the browser
 * so the page itself stays static: the page's likes, the thread's article
 * suggestion for its author and moderators, and the viewer's ban.
 */
export async function getForumThreadViewer(params: { threadNumber: number; page: number }): Promise<ForumThreadViewerData | null> {
  const [claims, thread] = await Promise.all([createClient().then(getClaims), getForumThread(params.threadNumber)]);
  if (!claims || !thread) return null;
  const posts = await getForumPosts(thread, params.page);
  // Only the author and moderators can see a suggestion, and publishing ends it
  const showSuggestion =
    !thread.article_published_at && (claims.userId === thread.author_id || isForumModeratorRole(claims.profile?.user_role));
  const pollPost = posts.find((post) => post.poll);
  const [likes, submission, poll, ban] = await Promise.all([
    getForumPostLikes(claims.userId, posts.map((post) => post.id)),
    showSuggestion ? getForumArticleSubmission(claims.userId, thread.id) : null,
    pollPost?.poll ? getForumPollViewer(claims.userId, pollPost.id, pollPost.poll) : null,
    getForumBan(claims.userId),
  ]);
  return { likes, submission, poll, ban };
}

async function getForumPollViewer(userId: string, postId: string, poll: ForumPollDefinition): Promise<ForumPollViewer> {
  const [results, votes] = await Promise.all([getForumPollResults(postId, poll), getForumPollVotes(userId, postId)]);
  return { ...results, votes };
}

/**
 * Records that the signed-in user has read the thread up to its last post as the
 * page showed it, so a post the cached page didn't show stays unread.
 */
export async function markForumThreadRead(params: { threadId: string; lastPostAt: string }): Promise<void> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);
    const { error } = await supabase
      .from('forum_thread_reads')
      .upsert({ user_id: user.id, thread_id: params.threadId, last_read_at: params.lastPostAt });
    if (error) throw error;
  } catch (error) {
    console.error('Failed to mark the thread read', error);
  }
}

/** Which of a category page's threads have posts the signed-in user hasn't read, loaded by the browser so the page stays static. */
export async function getForumUnreadThreads(threadNumbers: number[]): Promise<number[]> {
  // Server actions can be called with anything: at most a page of thread numbers
  if (!Array.isArray(threadNumbers) || threadNumbers.length > FORUM_THREADS_PER_PAGE || !threadNumbers.every(Number.isInteger)) {
    return [];
  }
  const claims = await createClient().then(getClaims);
  return claims ? getForumUnreadThreadNumbers(claims.userId, threadNumbers) : [];
}

/** Likes a post, or takes the like back. RLS refuses likes on your own posts and removed ones. */
export async function setForumPostLike(params: { postId: string; liked: boolean }): Promise<ForumActionResult> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const like = { post_id: params.postId, user_id: user.id };
    // The post comes back with the like, for the cache tags
    const likes = supabase.from('forum_post_likes');
    const { data, error } = await (params.liked ? likes.upsert(like, { ignoreDuplicates: true }) : likes.delete().match(like))
      .select(`forum_posts(post_number, forum_threads(${THREAD_SELECT}))`)
      .maybeSingle<{ forum_posts: { post_number: number; forum_threads: ThreadRow } }>();
    if (error) throw error;
    // Liking twice, or taking back a like that's gone, changes nothing
    if (!data) return { success: true };

    // The category list shows the opening post's likes
    const { post_number, forum_threads: thread } = data.forum_posts;
    if (post_number === 1) invalidateForumThread(thread.category_id, thread.number);
    else invalidateForumThreadPosts(thread.number);
    return { success: true };
  } catch (error) {
    console.error('Failed to update the like', error);
    return { success: false, error: 'Failed to update the like' };
  }
}

/**
 * Votes for an answer in a post's poll, or takes the vote back. On a one-answer poll
 * a vote replaces the last one. The forum triggers refuse votes once the thread is locked.
 */
export async function setForumPollVote(params: {
  postId: string;
  option: number;
  voted: boolean;
}): Promise<ForumActionResult & { poll?: ForumPollViewer }> {
  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const vote = { post_id: params.postId, user_id: user.id, option: params.option };
    const votes = supabase.from('forum_poll_votes');
    const { error } = await (params.voted ? votes.upsert(vote, { onConflict: 'post_id,user_id,option', ignoreDuplicates: true }) : votes.delete().match(vote));
    if (error) return { success: false, error: writeErrorMessage(error, 'Failed to save the vote', 'This poll is closed') };

    const { data: post, error: postError } = await supabase
      .from('forum_posts')
      .select(`poll, forum_threads(${THREAD_SELECT})`)
      .eq('id', params.postId)
      .single<{ poll: ForumPollDefinition | null; forum_threads: ThreadRow }>();
    if (postError) throw postError;
    if (!post.poll) return { success: false, error: 'This poll was removed' };

    // The page shows the poll's counts
    invalidateForumThreadPosts(post.forum_threads.number);
    return { success: true, poll: await getForumPollViewer(user.id, params.postId, post.poll) };
  } catch (error) {
    console.error('Failed to save the vote', error);
    return { success: false, error: 'Failed to save the vote' };
  }
}

// Same limits as the forum_reports check constraint; the minimum asks for more than "not good"
const REPORT_REASON_MIN_LENGTH = 50;
const REPORT_REASON_MAX_LENGTH = 500;

/**
 * Reports a post to the moderators, saying why.
 * RLS refuses your own posts and removed ones, and a post can be reported once.
 */
export async function reportForumPost(params: { postId: string }, reason: string): Promise<ForumActionResult> {
  // Server actions can be called with anything
  const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
  // In characters, as Postgres counts them, not UTF-16 units
  const reasonLength = [...trimmedReason].length;
  if (reasonLength < REPORT_REASON_MIN_LENGTH) {
    return { success: false, error: `Say why you are reporting it in at least ${REPORT_REASON_MIN_LENGTH} characters` };
  }
  if (reasonLength > REPORT_REASON_MAX_LENGTH) {
    return { success: false, error: `Reasons can be at most ${REPORT_REASON_MAX_LENGTH} characters` };
  }

  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    const { error } = await supabase.from('forum_reports').insert({
      post_id: params.postId,
      reporter_id: user.id,
      reason: trimmedReason,
    });
    if (error?.code === '23505') return { success: false, error: 'You already reported this' };
    if (error) return { success: false, error: writeErrorMessage(error, 'Failed to report the post', "You can't report this post") };
    return { success: true };
  } catch (error) {
    console.error('Failed to report the post', error);
    return { success: false, error: 'Failed to report the post' };
  }
}

/**
 * Deletes a post's reports up to the last one the moderator saw, leaving the post
 * as it is (moderators only). Later reports stay for another look.
 */
export async function dismissForumPostReports(params: { postId: string; reportedUntil: string }): Promise<ForumActionResult> {
  try {
    const supabase = await createClient();
    await getAuthenticatedUser(supabase);

    // RLS lets only moderators delete reports
    const { data, error } = await supabase
      .from('forum_reports')
      .delete()
      .eq('post_id', params.postId)
      .lte('created_at', params.reportedUntil)
      .select('post_id');
    if (error) throw error;
    // The moderation page reads reports uncached, so re-render it in this response,
    // also when another moderator already handled them
    refresh();
    if (!data.length) return { success: false, error: 'These reports were already handled' };
    return { success: true };
  } catch (error) {
    console.error('Failed to dismiss the reports', error);
    return { success: false, error: 'Failed to dismiss the reports' };
  }
}

type ForumArticleDecision = 'published' | Exclude<ForumArticleSubmission['status'], 'submitted'>;

const ARTICLE_NOTIFICATION_TEXT: Record<ForumArticleDecision, (title: string) => string> = {
  published: (title) => `Your thread "${title}" was published as an article.`,
  changes_requested: (title) => `A moderator asked for changes before your thread "${title}" is published.`,
  declined: (title) => `Your thread "${title}" was not published as an article.`,
};

/** Tells the thread's author what became of it as an article. Runs after the response, so a failure is only logged. */
async function notifyArticleAuthor(supabase: SupabaseClient, senderId: string, thread: ThreadRow, decision: ForumArticleDecision) {
  if (!thread.author_id || thread.author_id === senderId) return;
  const { error } = await supabase.from('notifications').insert({
    sender_id: senderId,
    receiver_id: thread.author_id,
    type: 'forum_article',
    text: ARTICLE_NOTIFICATION_TEXT[decision](thread.title),
    link: decision === 'published' ? forumArticlePath(thread.number, thread.title) : postPath(thread, 1),
  });
  if (error) console.error('Failed to send the article notification', error);
}

const AUTHOR_ONLY = "Only the thread's author can suggest it";

/** Suggests the thread as an article (its author only), or resubmits it after a moderator asked for changes. */
export async function submitForumArticle(threadId: string): Promise<ForumActionResult> {
  try {
    const supabase = await createClient();
    await getAuthenticatedUser(supabase);

    // The trigger only lets the author resubmit, and only after changes were asked for
    const submissions = supabase.from('forum_article_submissions');
    const { data: resubmitted, error: updateError } = await submissions
      .update({ status: 'submitted' })
      .eq('thread_id', threadId)
      .eq('status', 'changes_requested')
      .select('thread_id');
    if (updateError) return { success: false, error: writeErrorMessage(updateError, 'Failed to submit the thread', AUTHOR_ONLY) };

    if (!resubmitted.length) {
      // RLS lets only the thread's author insert
      const { error } = await submissions.insert({ thread_id: threadId });
      if (error?.code === '23505') return { success: false, error: 'This thread was already suggested' };
      if (error) return { success: false, error: writeErrorMessage(error, 'Failed to submit the thread', AUTHOR_ONLY) };
    }
    return { success: true };
  } catch (error) {
    console.error('Failed to submit the thread', error);
    return { success: false, error: 'Failed to submit the thread' };
  }
}

const REVIEW_NOTE_MAX_LENGTH = 2000;
const MODERATORS_ONLY_REVIEW = 'Only moderators can answer a suggestion';

/** Asks the author for changes to a suggested thread, or declines it (moderators only). Publishing is setForumThreadFlag. */
export async function reviewForumArticle(params: {
  threadId: string;
  status: 'changes_requested' | 'declined';
  note?: string;
}): Promise<ForumActionResult> {
  // Server actions can be called with anything
  if (params.status !== 'changes_requested' && params.status !== 'declined') return { success: false, error: 'Unknown decision' };
  const note = params.note?.trim() || null;
  if (!note && params.status === 'changes_requested') return { success: false, error: 'Say what should change' };
  if (note && note.length > REVIEW_NOTE_MAX_LENGTH) {
    return { success: false, error: `Notes can be at most ${REVIEW_NOTE_MAX_LENGTH} characters` };
  }

  try {
    const supabase = await createClient();
    const user = await getAuthenticatedUser(supabase);

    // Only a waiting suggestion, so answering twice doesn't notify twice; the trigger refuses non-moderators
    const { data, error } = await supabase
      .from('forum_article_submissions')
      .update({ status: params.status, review_note: note })
      .eq('thread_id', params.threadId)
      .eq('status', 'submitted')
      .select(`forum_threads(${THREAD_SELECT})`)
      .maybeSingle<{ forum_threads: ThreadRow }>();
    if (error) return { success: false, error: writeErrorMessage(error, 'Failed to answer the suggestion', MODERATORS_ONLY_REVIEW) };
    if (!data) return { success: false, error: 'This suggestion was already answered' };

    after(() => notifyArticleAuthor(supabase, user.id, data.forum_threads, params.status));
    return { success: true };
  } catch (error) {
    console.error('Failed to answer the suggestion', error);
    return { success: false, error: 'Failed to answer the suggestion' };
  }
}

// Same limit as the forum_bans check constraint
const BAN_REASON_MAX_LENGTH = 500;
const BAN_MAX_DAYS = 365;
const MODERATORS_ONLY_BANS = 'Only moderators can ban members';

/**
 * Bans a member from writing in the forum for `days`, or permanently when null
 * (moderators only). A new ban replaces the member's current one.
 */
export async function banForumUser(params: { userId: string; reason: string; days: number | null }): Promise<ForumActionResult> {
  // Server actions can be called with anything
  const reason = typeof params.reason === 'string' ? params.reason.trim() : '';
  if (!reason) return { success: false, error: 'Say why the member is banned' };
  if ([...reason].length > BAN_REASON_MAX_LENGTH) {
    return { success: false, error: `Reasons can be at most ${BAN_REASON_MAX_LENGTH} characters` };
  }
  const { days } = params;
  if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= BAN_MAX_DAYS)) {
    return { success: false, error: 'Unknown ban length' };
  }

  try {
    const supabase = await createClient();
    await getAuthenticatedUser(supabase);

    // RLS lets only moderators ban, and the trigger refuses banning a moderator
    const { error } = await supabase.from('forum_bans').insert({
      user_id: params.userId,
      reason,
      expires_at: days === null ? null : new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString(),
    });
    if (error) return { success: false, error: writeErrorMessage(error, 'Failed to ban the member', MODERATORS_ONLY_BANS) };
    // The moderation page reads bans uncached
    refresh();
    return { success: true };
  } catch (error) {
    console.error('Failed to ban the member', error);
    return { success: false, error: 'Failed to ban the member' };
  }
}

/** Ends a ban before its time (moderators only). */
export async function liftForumBan(banId: string): Promise<ForumActionResult> {
  try {
    const supabase = await createClient();
    await getAuthenticatedUser(supabase);

    // RLS lets only moderators lift a ban; the trigger sets when and by whom
    const { data, error } = await supabase
      .from('forum_bans')
      .update({ lifted_at: new Date().toISOString() })
      .eq('id', banId)
      .is('lifted_at', null)
      .select('id');
    if (error) return { success: false, error: writeErrorMessage(error, 'Failed to lift the ban', MODERATORS_ONLY_BANS) };
    refresh();
    if (!data.length) return { success: false, error: 'This ban was already lifted' };
    return { success: true };
  } catch (error) {
    console.error('Failed to lift the ban', error);
    return { success: false, error: 'Failed to lift the ban' };
  }
}
