import { NextResponse, type NextRequest } from 'next/server';
import { sql } from 'drizzle-orm';
import { getAppDb } from '@/utils/db/client';
import { FORUM_POSTS_PER_PAGE, forumPageCount, forumPageHref, forumPostHref } from '@/app/lib/forum';

// A Cloudflare redirect rule sends every yaktribe.games address here, so old links to
// threads and posts imported from YakTribe open their new page, and anything else the
// forum. The import keeps the old ids in yaktribe.thread_map and yaktribe.post_map.
// Delete this once the old links no longer matter, and point the rule at /forum.

// …/threads/title.12/, …/threads/title.12/page-3, …/threads/title.12/post-345 and …/posts/345/
const OLD_LINK = /^community\/(threads|posts)\/(?:[^/]*\.)?(\d{1,9})(?=\/|$)(?:\/page-([1-9]\d{0,3}))?(?:\/post-(\d{1,9}))?/;

export async function GET(request: NextRequest, { params }: { params: Promise<{ path?: string[] }> }) {
  const { path = [] } = await params;
  const [, kind, id, page, post] = OLD_LINK.exec(path.join('/')) ?? [];
  const isThread = kind === 'threads';
  const postId = isThread ? post : id;
  const db = getAppDb();
  let href: string | undefined;
  if (postId) {
    const [row] = await db.execute<{ path: string; post_number: number }>(sql`
      SELECT t.path, p.post_number FROM yaktribe.post_map p JOIN yaktribe.thread_map t USING (xf_thread_id)
      WHERE p.xf_post_id = ${Number(postId)}`);
    if (row) href = forumPostHref(row.path, row.post_number);
  }
  // A thread link whose post wasn't imported (hidden or deleted) still opens the thread
  if (!href && isThread) {
    const [row] = await db.execute<{ path: string; post_count: number }>(sql`
      SELECT m.path, t.post_count FROM yaktribe.thread_map m JOIN forum_threads t ON t.id = m.thread_id
      WHERE m.xf_thread_id = ${Number(id)}`);
    if (row) {
      // Hidden posts weren't imported, so a thread can have fewer pages than it had on YakTribe
      href = forumPageHref(row.path, Math.min(Number(page ?? 1), forumPageCount(row.post_count, FORUM_POSTS_PER_PAGE)));
    }
  }
  // Found links move for good. Anything else goes to the forum, uncached, so nothing remembers it as the new address.
  const response = NextResponse.redirect(new URL(href ?? '/forum', request.url), href ? 308 : 307);
  response.headers.set('Cache-Control', href ? 'public, s-maxage=86400' : 'no-store');
  return response;
}
