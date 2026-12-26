import { cache } from 'react';
import { unstable_cache } from 'next/cache';
import { and, asc, between, desc, eq, inArray, isNotNull, isNull, lt, max, min, ne, or, type SQL, sql } from 'drizzle-orm';
import { alias, QueryBuilder, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { getAppDb, withUserClaims } from '@/utils/db/client';
import {
  forumArticleSubmissions,
  forumBans,
  forumCategories,
  forumImportedAuthors,
  forumPollVotes,
  forumPostLikes,
  forumReports,
  forumPosts,
  forumTags,
  forumThreadReads,
  forumThreads,
  forumThreadTags,
  profiles,
  userRoles,
} from '@/utils/db/schema';
import { TAGS } from '@/utils/cache-tags';
import { sanitizeArticleHtml } from '@/utils/sanitize-notification-html';
import { escapeHtml } from '@/utils/html';
import { decodeHtmlEntities } from '@/utils/htmlCleanUp';
import { slugifyHeading } from '@/utils/user-guide-content';
import { FORUM_POLL_BLOCK, type ForumPollDefinition, isForumPollClosed } from '@/utils/forum-poll';

export const FORUM_THREADS_PER_PAGE = 25;
export const FORUM_POSTS_PER_PAGE = 20;

export interface ForumCategory {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  /** Public URL of the image shown beside the category. Null hides it. */
  image_url: string | null;
  moderators_only: boolean;
  thread_count: number;
  latest_thread: {
    number: number;
    title: string;
    last_post_at: string;
    last_post_author: string | null;
  } | null;
}

export interface ForumTag {
  id: string;
  name: string;
}

export interface ForumThreadSummary {
  number: number;
  title: string;
  tags: ForumTag[];
  author: string | null;
  /** The author is an imported author with no account: imported posts nobody has claimed, or whose claimer deleted their account. */
  author_imported: boolean;
  author_avatar_url: string | null;
  is_pinned: boolean;
  is_locked: boolean;
  post_count: number;
  /** The opening post's likes, which count as the thread's. */
  like_count: number;
  created_at: string;
  last_post_at: string;
  last_post_author: string | null;
}

export interface ForumThread extends Omit<ForumThreadSummary, 'like_count'> {
  id: string;
  author_id: string | null;
  /** Set when a moderator published the thread as an article. */
  article_published_at: string | null;
  category: { id: string; slug: string; name: string };
}

export interface ForumPost {
  id: string;
  post_number: number;
  author_id: string | null;
  author: string | null;
  /** As in ForumThreadSummary */
  author_imported: boolean;
  author_avatar_url: string | null;
  author_patreon_tier_id: string | null;
  author_patreon_tier_title: string | null;
  author_role: string | null;
  /** Sanitized HTML; empty once a moderator has removed the post. */
  content: string;
  is_removed: boolean;
  like_count: number;
  /** The opening post's poll, if it has one. */
  poll: ForumPoll | null;
  created_at: string;
  updated_at: string | null;
}

export interface ForumPollResults {
  /** Votes for each answer, in the poll's order. */
  counts: number[];
  /** Users who voted, as several answers can come from one user. */
  voters: number;
}

export interface ForumPoll extends ForumPollDefinition, ForumPollResults {
  /** Past its last day when the page was rendered; the browser checks again, as the page is cached. */
  closed: boolean;
}

/**
 * Forum reads, over the direct connection like the articles and reference data:
 * the pages are public and RLS lets everyone read the forum tables. Each read
 * carries the tag its write path will bust (see utils/cache-tags.ts). Post
 * content is sanitized here, once per cache entry, because RLS lets any
 * signed-in user write posts directly, past the app.
 *
 * Timestamps go through to_json so they come back as ISO strings.
 */
const iso = (column: AnyPgColumn | SQL) => sql<string>`to_json(${column})`;

const author = alias(profiles, 'author');
const lastPostAuthor = alias(profiles, 'last_post_author');
const importedAuthor = alias(forumImportedAuthors, 'imported_author');
const openingPost = alias(forumPosts, 'opening_post');
const reporter = alias(profiles, 'reporter');

/**
 * Imported posts that nobody has claimed have no author_id, so
 * they show the imported author's name. Joined on imported_author_id, which the
 * import sets on every post and opening post's thread.
 */
const authorName = sql<string | null>`coalesce(${author.username}, ${importedAuthor.username})`;
const authorImported = sql<boolean>`(${author.id} is null and ${importedAuthor.id} is not null)`;

/** The imported author of the thread's last post, when that post has no author. The last post's number is the post count. */
const lastPostImportedAuthor = sql<string | null>`(${new QueryBuilder()
  .select({ username: forumImportedAuthors.username })
  .from(forumPosts)
  .innerJoin(forumImportedAuthors, eq(forumImportedAuthors.id, forumPosts.imported_author_id))
  .where(
    and(
      eq(forumPosts.thread_id, forumThreads.id),
      eq(forumPosts.post_number, forumThreads.post_count),
      isNull(forumPosts.author_id)
    )
  )})`;

/** Categories in index order, each with its most recently active thread. */
export const getForumCategories = unstable_cache(
  async (): Promise<ForumCategory[]> => {
    const latest = getAppDb()
      .select({
        number: forumThreads.number,
        title: forumThreads.title,
        latest_post_at: iso(forumThreads.last_post_at).as('latest_post_at'),
        last_post_author_id: forumThreads.last_post_author_id,
        last_post_imported_author: lastPostImportedAuthor.as('last_post_imported_author'),
      })
      .from(forumThreads)
      .where(eq(forumThreads.category_id, forumCategories.id))
      .orderBy(desc(forumThreads.last_post_at))
      .limit(1)
      .as('latest');

    const rows = await getAppDb()
      .select({
        id: forumCategories.id,
        slug: forumCategories.slug,
        name: forumCategories.name,
        description: forumCategories.description,
        image_url: forumCategories.image_url,
        moderators_only: forumCategories.moderators_only,
        thread_count: forumCategories.thread_count,
        latest_number: latest.number,
        latest_title: latest.title,
        latest_last_post_at: latest.latest_post_at,
        latest_last_post_author: sql<string | null>`coalesce(${lastPostAuthor.username}, ${latest.last_post_imported_author})`,
      })
      .from(forumCategories)
      .leftJoinLateral(latest, sql`true`)
      .leftJoin(lastPostAuthor, eq(lastPostAuthor.id, latest.last_post_author_id))
      .orderBy(asc(forumCategories.position), asc(forumCategories.name));

    return rows.map(({ latest_number, latest_title, latest_last_post_at, latest_last_post_author, ...category }) => ({
      ...category,
      latest_thread:
        latest_number === null
          ? null
          : {
              number: latest_number,
              title: latest_title!,
              last_post_at: latest_last_post_at!,
              last_post_author: latest_last_post_author,
            },
    }));
  },
  ['forum-categories-v2'],
  { tags: [TAGS.forumIndex()], revalidate: 60 }
);

// cache(): a page, its metadata and its breadcrumb share one lookup per request
export const getForumCategory = cache(async (slug: string): Promise<ForumCategory | null> => {
  const categories = await getForumCategories();
  return categories.find((category) => category.slug === slug) ?? null;
});

/** The thread's tags in name order, as a JSON array, so a list stays one query. */
const threadTags = sql<ForumTag[]>`coalesce((
  select json_agg(json_build_object('id', ${forumTags.id}, 'name', ${forumTags.name}) order by ${forumTags.name})
  from ${forumThreadTags} join ${forumTags} on ${forumTags.id} = ${forumThreadTags.tag_id}
  where ${forumThreadTags.thread_id} = ${forumThreads.id}
), '[]'::json)`;

const THREAD_SUMMARY_COLUMNS = {
  number: forumThreads.number,
  title: forumThreads.title,
  tags: threadTags,
  author: authorName,
  author_imported: authorImported,
  author_avatar_url: author.avatar_url,
  is_pinned: forumThreads.is_pinned,
  is_locked: forumThreads.is_locked,
  post_count: forumThreads.post_count,
  created_at: iso(forumThreads.created_at),
  last_post_at: iso(forumThreads.last_post_at),
  last_post_author: sql<string | null>`coalesce(${lastPostAuthor.username}, ${lastPostImportedAuthor})`,
};

/** One page of a category's threads: pinned first, then by latest post. */
export function getForumThreads(categoryId: string, page: number): Promise<ForumThreadSummary[]> {
  return unstable_cache(
    async () =>
      getAppDb()
        .select({ ...THREAD_SUMMARY_COLUMNS, like_count: sql<number>`coalesce(${openingPost.like_count}, 0)` })
        .from(forumThreads)
        .leftJoin(author, eq(author.id, forumThreads.author_id))
        .leftJoin(importedAuthor, eq(importedAuthor.id, forumThreads.imported_author_id))
        .leftJoin(lastPostAuthor, eq(lastPostAuthor.id, forumThreads.last_post_author_id))
        .leftJoin(openingPost, and(eq(openingPost.thread_id, forumThreads.id), eq(openingPost.post_number, 1)))
        .where(eq(forumThreads.category_id, categoryId))
        .orderBy(desc(forumThreads.is_pinned), desc(forumThreads.last_post_at))
        .limit(FORUM_THREADS_PER_PAGE)
        .offset((page - 1) * FORUM_THREADS_PER_PAGE),
    ['forum-threads-v4', categoryId, String(page)],
    { tags: [TAGS.forumCategory(categoryId)], revalidate: false }
  )();
}

// cache(): shared by the page, its metadata and its breadcrumb, as above
export const getForumThread = cache((number: number): Promise<ForumThread | null> =>
  unstable_cache(
    async () => {
      const [thread] = await getAppDb()
        .select({
          ...THREAD_SUMMARY_COLUMNS,
          id: forumThreads.id,
          author_id: forumThreads.author_id,
          article_published_at: sql<string | null>`to_json(${forumThreads.article_published_at})`,
          category: {
            id: forumCategories.id,
            slug: forumCategories.slug,
            name: forumCategories.name,
          },
        })
        .from(forumThreads)
        .innerJoin(forumCategories, eq(forumCategories.id, forumThreads.category_id))
        .leftJoin(author, eq(author.id, forumThreads.author_id))
        .leftJoin(importedAuthor, eq(importedAuthor.id, forumThreads.imported_author_id))
        .leftJoin(lastPostAuthor, eq(lastPostAuthor.id, forumThreads.last_post_author_id))
        .where(eq(forumThreads.number, number));
      return thread ?? null;
    },
    ['forum-thread-v4', String(number)],
    { tags: [TAGS.forumThread(number)], revalidate: false }
  )()
);

/**
 * One page of a thread's posts, oldest first. Post numbers run 1, 2, 3... with
 * no gaps (posts are removed, never deleted), so a page is a range of them.
 * Refreshes every 60 s so changes to the authors' profiles (name, avatar, role) show.
 */
export function getForumPosts(thread: Pick<ForumThread, 'id' | 'number'>, page: number): Promise<ForumPost[]> {
  return unstable_cache(
    async () => {
      const rows = await getAppDb()
        .select({
          id: forumPosts.id,
          post_number: forumPosts.post_number,
          author_id: forumPosts.author_id,
          author: authorName,
          author_imported: authorImported,
          author_avatar_url: author.avatar_url,
          author_patreon_tier_id: author.patreon_tier_id,
          author_patreon_tier_title: author.patreon_tier_title,
          author_role: userRoles.role,
          content: forumPosts.content,
          deleted_at: forumPosts.deleted_at,
          like_count: forumPosts.like_count,
          poll: forumPosts.poll,
          created_at: iso(forumPosts.created_at),
          updated_at: sql<string | null>`to_json(${forumPosts.updated_at})`,
        })
        .from(forumPosts)
        .leftJoin(author, eq(author.id, forumPosts.author_id))
        .leftJoin(userRoles, eq(userRoles.user_id, forumPosts.author_id))
        .leftJoin(importedAuthor, eq(importedAuthor.id, forumPosts.imported_author_id))
        .where(
          and(
            eq(forumPosts.thread_id, thread.id),
            between(forumPosts.post_number, (page - 1) * FORUM_POSTS_PER_PAGE + 1, page * FORUM_POSTS_PER_PAGE)
          )
        )
        .orderBy(asc(forumPosts.post_number));

      const posts = await Promise.all(
        rows.map(async ({ deleted_at, content, poll, ...post }) => ({
          ...post,
          content: deleted_at ? '' : sanitizeArticleHtml(content),
          is_removed: deleted_at !== null,
          poll: poll && !deleted_at ? { ...poll, ...(await getForumPollResults(post.id, poll)), closed: isForumPollClosed(poll) } : null,
        })),
      );

      // A mention shows the user's current name, whatever text the post saved with it
      const mentioned = [...new Set(posts.flatMap((post) => [...forumMentionIds(post.content)]))];
      if (!mentioned.length) return posts;
      const names = new Map(
        (await getAppDb().select({ id: profiles.id, username: profiles.username }).from(profiles).where(inArray(profiles.id, mentioned)))
          .map(({ id, username }) => [id, username]),
      );
      return posts.map((post) => ({
        ...post,
        content: post.content.replace(MENTION, (_, tag: string) => {
          const name = escapeHtml(names.get(mentionId(tag) ?? '') ?? 'Unknown User');
          // data-label too, which the editor shows when the post is edited
          return `${tag.replace(/data-label="[^"]*"/, `data-label="${name}"`)}@${name}</a>`;
        }),
      }));
    },
    ['forum-posts-v3', String(thread.number), String(page)],
    { tags: [TAGS.forumThread(thread.number)], revalidate: 60 }
  )();
}

export interface ForumPostLikes {
  count: number;
  liked: boolean;
}

/** These posts' likes as they are now, and whether the user has liked each. Per viewer, so not cached; RLS shows a user only their own likes. */
export async function getForumPostLikes(userId: string, postIds: string[]): Promise<Record<string, ForumPostLikes>> {
  if (!postIds.length) return {};
  const rows = await withUserClaims(userId, (tx) =>
    tx
      .select({ id: forumPosts.id, count: forumPosts.like_count, liked: sql<boolean>`${forumPostLikes.user_id} is not null` })
      .from(forumPosts)
      .leftJoin(forumPostLikes, and(eq(forumPostLikes.post_id, forumPosts.id), eq(forumPostLikes.user_id, userId)))
      .where(inArray(forumPosts.id, postIds))
  );
  return Object.fromEntries(rows.map(({ id, ...likes }) => [id, likes]));
}

/** The votes in a post's poll as they are now. Counted by the server, as RLS shows a user only their own votes. */
export async function getForumPollResults(postId: string, poll: ForumPollDefinition): Promise<ForumPollResults> {
  const db = getAppDb();
  const [counts, [{ voters }]] = await Promise.all([
    db
      .select({ option: forumPollVotes.option, count: sql<number>`count(*)::int` })
      .from(forumPollVotes)
      .where(eq(forumPollVotes.post_id, postId))
      .groupBy(forumPollVotes.option),
    db
      // A vote is a user's or an imported author's
      .select({ voters: sql<number>`count(distinct coalesce(${forumPollVotes.user_id}, ${forumPollVotes.imported_author_id}))::int` })
      .from(forumPollVotes)
      .where(eq(forumPollVotes.post_id, postId)),
  ]);
  return {
    counts: poll.options.map((_, index) => counts.find(({ option }) => option === index)?.count ?? 0),
    voters,
  };
}

/** The answers the user picked in a post's poll. */
export async function getForumPollVotes(userId: string, postId: string): Promise<number[]> {
  const rows = await withUserClaims(userId, (tx) =>
    tx
      .select({ option: forumPollVotes.option })
      .from(forumPollVotes)
      .where(and(eq(forumPollVotes.post_id, postId), eq(forumPollVotes.user_id, userId)))
  );
  return rows.map(({ option }) => option);
}

/**
 * Of the given threads, the ones with a post the user hasn't read: never opened,
 * or posted in since they last were. The user's own latest post doesn't count.
 */
export async function getForumUnreadThreadNumbers(userId: string, threadNumbers: number[]): Promise<number[]> {
  if (!threadNumbers.length) return [];
  const rows = await withUserClaims(userId, (tx) =>
    tx
      .select({ number: forumThreads.number })
      .from(forumThreads)
      .leftJoin(forumThreadReads, and(eq(forumThreadReads.thread_id, forumThreads.id), eq(forumThreadReads.user_id, userId)))
      .where(
        and(
          inArray(forumThreads.number, threadNumbers),
          or(isNull(forumThreads.last_post_author_id), ne(forumThreads.last_post_author_id, userId)),
          or(isNull(forumThreadReads.last_read_at), lt(forumThreadReads.last_read_at, forumThreads.last_post_at))
        )
      )
  );
  return rows.map((row) => row.number);
}

export function forumCategoryPath(categorySlug: string): string {
  return `/forum/${categorySlug}`;
}

/** /forum/<category slug>/<number>-<title slug>. Only the number identifies the thread. */
export function forumThreadPath(categorySlug: string, number: number, title: string): string {
  return `/forum/${categorySlug}/${number}-${slugifyHeading(title)}`;
}

// The sanitizer keeps data-type="mention" only on mentions, with a lowercase uuid it has checked as data-id
const MENTION = /(<a [^>]*data-type="mention"[^>]*>)[\s\S]*?<\/a>/g;
const mentionId = (tag: string) => /data-id="([^"]+)"/.exec(tag)?.[1];

/** The users sanitized post HTML mentions. */
export function forumMentionIds(html: string): Set<string> {
  return new Set(Array.from(html.matchAll(MENTION), ([, tag]) => mentionId(tag)).filter((id) => id !== undefined));
}

/** The poll blocks in sanitized post HTML, as the editor saved them: still to be checked. */
export function forumPollBlocks(html: string): unknown[] {
  return Array.from(html.matchAll(new RegExp(FORUM_POLL_BLOCK, 'g')), ([block]) => {
    try {
      return JSON.parse(decodeURIComponent(/data-poll="([^"]*)"/.exec(block)?.[1] ?? ''));
    } catch {
      return null;
    }
  });
}

/** A page of a thread or category: page 1 is the bare path, the others add /page/<n>. */
export function forumPageHref(path: string, page: number): string {
  return page === 1 ? path : `${path}/page/${page}`;
}

/** A post in its thread: the page it's on, scrolled to it. */
export function forumPostHref(threadPath: string, postNumber: number): string {
  return `${forumPageHref(threadPath, Math.ceil(postNumber / FORUM_POSTS_PER_PAGE))}#post-${postNumber}`;
}

/** The thread number from a `<number>-<title slug>` URL segment, or null. */
export function parseForumThreadNumber(segment: string): number | null {
  const match = /^([1-9]\d{0,14})(?:-|$)/.exec(segment);
  return match ? Number(match[1]) : null;
}

/** The page number from /page/<n>, or null when it isn't a whole number from 1. */
export function parseForumPage(value: string | undefined): number | null {
  if (value === undefined) return 1;
  return /^[1-9]\d{0,5}$/.test(value) ? Number(value) : null;
}

export function forumPageCount(itemCount: number, perPage: number): number {
  return Math.max(1, Math.ceil(itemCount / perPage));
}

/** "23 Oct 2026", or "23 Oct 2026, 14:05" when withTime is set. Fixed locale and time zone so server and client render the same text. */
export function formatForumDate(date: string, withTime = false): string {
  const options: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  };
  if (!withTime) return new Date(date).toLocaleDateString('en-GB', options);
  return new Date(date).toLocaleString('en-GB', { ...options, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}

/** Replies in a thread, from its post_count, which includes the opening post. */
export function forumReplyCount(postCount: number): number {
  return Math.max(postCount - 1, 0);
}

/** "3 replies" for a thread's post_count. */
export function formatForumReplies(postCount: number): string {
  const replies = forumReplyCount(postCount);
  return `${replies} ${replies === 1 ? 'reply' : 'replies'}`;
}

export interface ForumArticle {
  number: number;
  title: string;
  category: { slug: string; name: string };
  tags: ForumTag[];
  author: string | null;
  author_avatar_url: string | null;
  post_count: number;
  published_at: string;
  /** The opening post's first image, shown on the article's card. */
  image: string | null;
  /** The start of the opening post's text. */
  excerpt: string;
}

const EXCERPT_LENGTH = 160;
const FIRST_IMAGE = /<img [^>]*src="([^"]+)"/;

/**
 * Published articles, newest first: threads a moderator published, shown by their
 * opening post. Refreshes every 60 s so changes to the authors' profiles show.
 */
export const getForumArticles = unstable_cache(
  async (): Promise<ForumArticle[]> => {
    const rows = await getAppDb()
      .select({
        number: forumThreads.number,
        title: forumThreads.title,
        category: { slug: forumCategories.slug, name: forumCategories.name },
        tags: threadTags,
        author: author.username,
        author_avatar_url: author.avatar_url,
        post_count: forumThreads.post_count,
        published_at: iso(forumThreads.article_published_at),
        content: openingPost.content,
      })
      .from(forumThreads)
      .innerJoin(forumCategories, eq(forumCategories.id, forumThreads.category_id))
      .innerJoin(openingPost, and(eq(openingPost.thread_id, forumThreads.id), eq(openingPost.post_number, 1)))
      .leftJoin(author, eq(author.id, forumThreads.author_id))
      .where(isNotNull(forumThreads.article_published_at))
      .orderBy(desc(forumThreads.article_published_at), desc(forumThreads.number));

    // From the sanitized HTML, so a card only shows an image the post itself could
    return rows.map(({ content, ...article }) => {
      const html = sanitizeArticleHtml(content);
      const image = FIRST_IMAGE.exec(html)?.[1];
      const text = decodeHtmlEntities(html.replace(FORUM_POLL_BLOCK, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
      return {
        ...article,
        image: image ? decodeHtmlEntities(image) : null,
        excerpt: text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH).trimEnd()}…` : text,
      };
    });
  },
  ['forum-articles-v2'],
  { tags: [TAGS.forumArticles()], revalidate: 60 }
);

// cache(): the page, its metadata and its breadcrumb share one lookup per request
export const getForumArticle = cache(async (number: number): Promise<ForumArticle | null> => {
  const articles = await getForumArticles();
  return articles.find((article) => article.number === number) ?? null;
});

/** Every tag, by name, for the tag picker. Tags are edited in the database, so the list refreshes every 60 s. */
export const getForumTags = unstable_cache(
  async (): Promise<ForumTag[]> =>
    getAppDb().select({ id: forumTags.id, name: forumTags.name }).from(forumTags).orderBy(asc(forumTags.name)),
  ['forum-tags'],
  { revalidate: 60 }
);

export type ForumArticleSubmission = Pick<typeof forumArticleSubmissions.$inferSelect, 'status' | 'review_note'>;

/** Where the author's suggestion of the thread stands. RLS shows it only to the author and moderators. */
export async function getForumArticleSubmission(userId: string, threadId: string): Promise<ForumArticleSubmission | null> {
  const [submission] = await withUserClaims(userId, (tx) =>
    tx
      .select({ status: forumArticleSubmissions.status, review_note: forumArticleSubmissions.review_note })
      .from(forumArticleSubmissions)
      .where(eq(forumArticleSubmissions.thread_id, threadId))
  );
  return submission ?? null;
}

export interface ForumArticleQueueItem {
  number: number;
  title: string;
  category_slug: string;
  author: string | null;
  submitted_at: string;
}

/** Suggestions waiting for a moderator, oldest first. Moderators only and rarely read, so not cached. */
export function getForumArticleQueue(userId: string): Promise<ForumArticleQueueItem[]> {
  return withUserClaims(userId, (tx) =>
    tx
      .select({
        number: forumThreads.number,
        title: forumThreads.title,
        category_slug: forumCategories.slug,
        author: author.username,
        submitted_at: iso(forumArticleSubmissions.submitted_at),
      })
      .from(forumArticleSubmissions)
      .innerJoin(forumThreads, eq(forumThreads.id, forumArticleSubmissions.thread_id))
      .innerJoin(forumCategories, eq(forumCategories.id, forumThreads.category_id))
      .leftJoin(author, eq(author.id, forumThreads.author_id))
      .where(eq(forumArticleSubmissions.status, 'submitted'))
      .orderBy(asc(forumArticleSubmissions.submitted_at))
  );
}

/** /articles/<number>-<title slug>, numbered like the thread. */
export function forumArticlePath(number: number, title: string): string {
  return `/articles/${number}-${slugifyHeading(title)}`;
}

export interface ForumReport {
  post_id: string;
  post_number: number;
  thread_number: number;
  thread_title: string;
  category_slug: string;
  author: string | null;
  /** First report first. */
  reports: { reporter: string; reason: string }[];
  last_reported_at: string;
}

/** Reported posts still up, longest waiting first. Moderators only and rarely read, so not cached. */
export function getForumReports(userId: string): Promise<ForumReport[]> {
  return withUserClaims(userId, (tx) =>
    tx
      .select({
        post_id: forumPosts.id,
        post_number: forumPosts.post_number,
        thread_number: forumThreads.number,
        thread_title: forumThreads.title,
        category_slug: forumCategories.slug,
        author: authorName,
        reports: sql<ForumReport['reports']>`json_agg(json_build_object('reporter', ${reporter.username}, 'reason', ${forumReports.reason}) order by ${forumReports.created_at})`,
        last_reported_at: iso(max(forumReports.created_at)),
      })
      .from(forumReports)
      .innerJoin(reporter, eq(reporter.id, forumReports.reporter_id))
      .innerJoin(forumPosts, eq(forumPosts.id, forumReports.post_id))
      .innerJoin(forumThreads, eq(forumThreads.id, forumPosts.thread_id))
      .innerJoin(forumCategories, eq(forumCategories.id, forumThreads.category_id))
      .leftJoin(author, eq(author.id, forumPosts.author_id))
      .leftJoin(importedAuthor, eq(importedAuthor.id, forumPosts.imported_author_id))
      // A removed post has been dealt with
      .where(isNull(forumPosts.deleted_at))
      .groupBy(forumPosts.id, forumThreads.id, forumCategories.slug, author.username, importedAuthor.username)
      .orderBy(min(forumReports.created_at))
  );
}

/** A ban in force: not lifted, and permanent or not ended yet, as private.is_forum_banned() checks it. */
const banInForce = and(isNull(forumBans.lifted_at), or(isNull(forumBans.expires_at), sql`${forumBans.expires_at} > now()`));

export interface ForumBan {
  /** Null for a permanent ban. */
  expires_at: string | null;
}

/** When the user's ban in force ends, if they have one. The reason is for moderators, so it isn't read. */
export async function getForumBan(userId: string): Promise<ForumBan | null> {
  const [ban] = await withUserClaims(userId, (tx) =>
    tx
      .select({ expires_at: iso(forumBans.expires_at) })
      .from(forumBans)
      .where(and(eq(forumBans.user_id, userId), banInForce))
      .orderBy(desc(forumBans.created_at))
      .limit(1)
  );
  return ban ?? null;
}

export interface ForumBanListItem extends ForumBan {
  id: string;
  reason: string;
  user_id: string;
  username: string;
  banned_by: string | null;
  created_at: string;
}

const bannedMember = alias(profiles, 'banned_member');
const banningModerator = alias(profiles, 'banning_moderator');

/** Bans in force, newest first. Moderators only and rarely read, so not cached. */
export function getForumBans(userId: string): Promise<ForumBanListItem[]> {
  return withUserClaims(userId, (tx) =>
    tx
      .select({
        id: forumBans.id,
        user_id: forumBans.user_id,
        username: bannedMember.username,
        reason: forumBans.reason,
        expires_at: iso(forumBans.expires_at),
        banned_by: banningModerator.username,
        created_at: iso(forumBans.created_at),
      })
      .from(forumBans)
      .innerJoin(bannedMember, eq(bannedMember.id, forumBans.user_id))
      .leftJoin(banningModerator, eq(banningModerator.id, forumBans.banned_by))
      .where(banInForce)
      .orderBy(desc(forumBans.created_at))
  );
}

/** Threads the user started or last posted in, whose cached headers and lists show their name. */
export async function getUserForumThreads(userId: string) {
  return getAppDb()
    .select({
      number: forumThreads.number,
      category_id: forumThreads.category_id,
      article_published_at: forumThreads.article_published_at,
    })
    .from(forumThreads)
    .where(or(eq(forumThreads.author_id, userId), eq(forumThreads.last_post_author_id, userId)));
}
