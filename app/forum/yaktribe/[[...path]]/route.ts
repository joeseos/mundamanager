import { NextResponse, type NextRequest } from 'next/server';
import { sql } from 'drizzle-orm';
import { getAppDb } from '@/utils/db/client';
import { forumPageHref, forumPostHref } from '@/app/lib/forum';

// A Cloudflare redirect rule sends every yaktribe.games address here, so old links to
// threads and posts imported from YakTribe open their new page, and anything else the
// forum. The import keeps the old ids in yaktribe.thread_map and yaktribe.post_map.
// Delete this once the old links no longer matter, and point the rule at /forum.

// …/threads/title.12/, …/threads/title.12/page-3, …/threads/title.12/post-345 and …/posts/345/
const OLD_LINK = /^community\/(threads|posts)\/(?:[^/]*\.)?(\d{1,9})(?=\/|$)(?:\/page-(\d{1,4}))?(?:\/post-(\d{1,9}))?/i;

export async function GET(request: NextRequest, { params }: { params: Promise<{ path?: string[] }> }) {
  const { path = [] } = await params;
  const [, kind, id, page, post] = OLD_LINK.exec(path.join('/')) ?? [];
  const postId = kind?.toLowerCase() === 'posts' ? id : post;
  const db = getAppDb();
  let href = '/forum';
  if (postId) {
    const [row] = await db.execute<{ path: string; post_number: number }>(sql`
      SELECT t.path, p.post_number FROM yaktribe.post_map p JOIN yaktribe.thread_map t USING (xf_thread_id)
      WHERE p.xf_post_id = ${Number(postId)}`);
    if (row) href = forumPostHref(row.path, row.post_number);
  } else if (id) {
    const [row] = await db.execute<{ path: string }>(sql`SELECT path FROM yaktribe.thread_map WHERE xf_thread_id = ${Number(id)}`);
    if (row) href = forumPageHref(row.path, Number(page ?? 1));
  }
  const response = NextResponse.redirect(new URL(href, request.url), 308);
  // The import doesn't change once it's done, so the CDN can answer repeat visits
  response.headers.set('Cache-Control', 'public, s-maxage=86400');
  return response;
}
