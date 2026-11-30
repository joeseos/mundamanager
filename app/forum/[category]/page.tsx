import { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { LuHeart, LuLock, LuPin } from 'react-icons/lu';
import {
  FORUM_POSTS_PER_PAGE,
  FORUM_THREADS_PER_PAGE,
  formatForumDate,
  formatForumReplies,
  forumCategoryPath,
  forumPageCount,
  forumPostHref,
  forumReplyCount,
  forumThreadPath,
  getForumCategory,
  getForumThreads,
  parseForumPage,
} from '@/app/lib/forum';
import { ForumPagination, ForumThreadPageLinks } from '@/components/forum/forum-pagination';
import { ForumRelativeTime } from '@/components/forum/forum-relative-time';
import { CogwheelPortrait } from '@/components/ui/cogwheel-portrait';
import { ForumCategoryImage } from '@/components/forum/forum-category-image';
import { ForumNewThreadButton } from '@/components/forum/forum-new-thread';
import { ForumTagChips } from '@/components/forum/forum-tag-chips';
import { ForumThreadTitleLink, ForumUnreadThreadsProvider } from '@/components/forum/forum-viewer';
import { YakTribeBadge } from '@/components/forum/yaktribe-badge';

/** Also renders page/[page], the category's later pages. */
interface ForumCategoryPageProps {
  params: Promise<{ category: string; page?: string }>;
}

// None at build: each renders on its first visit, then is cached
export async function generateStaticParams() {
  return [];
}

export async function generateMetadata({ params }: ForumCategoryPageProps): Promise<Metadata> {
  const category = await getForumCategory((await params).category);
  if (!category) return {};
  return {
    title: `${category.name} - Forum - Munda Manager`,
    description: category.description ?? undefined,
  };
}

export default async function ForumCategoryPage({ params }: ForumCategoryPageProps) {
  const { category: slug, page: pageParam } = await params;
  const category = await getForumCategory(slug);
  const page = parseForumPage(pageParam);
  if (!category || page === null) notFound();

  if (pageParam === '1') redirect(forumCategoryPath(category.slug));

  // Checked before the read, so out-of-range pages add no data cache entries
  const pageCount = forumPageCount(category.thread_count, FORUM_THREADS_PER_PAGE);
  if (page > pageCount) notFound();

  const threads = await getForumThreads(category.id, page);

  return (
    <main className="flex min-h-screen flex-col items-center">
      <div className="w-full bg-card shadow-md rounded-lg p-4">
        {/* Phones: the description and count drop under the image and button, so they get the full width */}
        <div className="grid grid-cols-[auto_1fr_auto] items-start">
          {category.image_url && (
            <ForumCategoryImage url={category.image_url} className="mt-1 mr-3 size-10 object-contain sm:row-span-3" />
          )}
          <h1 className="col-start-2 min-w-0 text-2xl font-bold">{category.name}</h1>
          <div className="col-start-3 row-start-1 ml-2 sm:row-span-3">
            <ForumNewThreadButton category={category} categoryPath={forumCategoryPath(category.slug)} />
          </div>
          {category.description && (
            <p className="col-span-full sm:col-span-1 sm:col-start-2 text-muted-foreground">{category.description}</p>
          )}
          <p className="col-span-full sm:col-span-1 sm:col-start-2 text-sm text-muted-foreground">
            {category.thread_count} {category.thread_count === 1 ? 'thread' : 'threads'}
          </p>
        </div>

        {threads.length === 0 ? (
          <p className="text-muted-foreground italic text-center mt-4">No threads yet.</p>
        ) : (
          <ForumUnreadThreadsProvider
            categoryId={category.id}
            page={page}
            threadNumbers={threads.map((thread) => thread.number)}>
            <div className="mt-4 hidden sm:flex items-center gap-4 border-b pb-2 text-sm font-medium">
              <div className="flex flex-1 min-w-0 items-center gap-3">
                <div className="w-14 shrink-0" />
                <div className="min-w-0">Thread</div>
              </div>
              <div className="w-24 text-center shrink-0">Replies</div>
              <div className="w-48 min-w-0 shrink-0">Last Activity</div>
            </div>
            <ul className="divide-y mt-4 sm:mt-0">
              {threads.map((thread) => {
                const path = forumThreadPath(category.slug, thread.number, thread.title);
                return (
                  <li
                    key={thread.number}
                    className="py-1.5 first:pt-0 sm:first:pt-1.5 last:pb-0 flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-4"
                  >
                    <div className="group relative flex flex-1 min-w-0 flex-col gap-1 sm:flex-row sm:items-center sm:gap-4">
                      <div className="flex flex-1 min-w-0 items-center gap-3">
                        <CogwheelPortrait name={thread.author} src={thread.author_avatar_url} className="size-14 text-base" />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            {thread.is_pinned && <LuPin className="h-4 w-4 shrink-0 text-red-800" aria-label="Pinned" />}
                            {thread.is_locked && <LuLock className="h-4 w-4 shrink-0 text-muted-foreground" aria-label="Locked" />}
                            <ForumThreadTitleLink
                              number={thread.number}
                              href={path}
                              title={thread.title}
                            />
                            <ForumThreadPageLinks
                              path={path}
                              pageCount={forumPageCount(thread.post_count, FORUM_POSTS_PER_PAGE)}
                            />
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
                            <span>
                              {thread.author ?? 'Unknown User'}
                              {thread.author_imported && <YakTribeBadge className="ml-1.5" />}
                              {' '}· <span className="whitespace-nowrap">{formatForumDate(thread.created_at, true)}</span>
                              {thread.like_count > 0 && (
                                <>
                                  {' '}· <span className="whitespace-nowrap"><LuHeart className="inline h-3.5 w-3.5 align-[-2px]" aria-label="Likes" /> {thread.like_count}</span>
                                </>
                              )}
                            </span>
                            <ForumTagChips tags={thread.tags} className="contents" />
                          </div>
                        </div>
                      </div>
                      {/* Phones: under the text column, as the column headers are hidden */}
                      <div className="pl-17 sm:pl-0 text-sm text-muted-foreground sm:w-24 sm:text-center shrink-0">
                        <span className="sm:hidden">{formatForumReplies(thread.post_count)}</span>
                        <span className="hidden sm:inline">{forumReplyCount(thread.post_count)}</span>
                      </div>
                    </div>
                    <Link
                      href={forumPostHref(path, thread.post_count)}
                      prefetch={false}
                      className="group/activity block pl-17 sm:pl-0 text-sm text-muted-foreground sm:w-48 min-w-0 shrink-0"
                    >
                      <span className="transition-colors group-hover/activity:text-red-800 sm:block">
                        <ForumRelativeTime date={thread.last_post_at}>{formatForumDate(thread.last_post_at, true)}</ForumRelativeTime>
                      </span>{' '}
                      <span className="wrap-break-word sm:block sm:truncate">by {thread.last_post_author ?? 'Unknown User'}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </ForumUnreadThreadsProvider>
        )}

        <ForumPagination path={forumCategoryPath(category.slug)} page={page} pageCount={pageCount} className="border-t pt-4" />
      </div>
    </main>
  );
}
