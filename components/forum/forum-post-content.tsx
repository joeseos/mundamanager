'use client';

import { useState, useSyncExternalStore } from 'react';
import { useRouter } from 'next/navigation';
import { LuCheck, LuFlag, LuHeart, LuPencil, LuQuote, LuTrash2 } from 'react-icons/lu';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import Modal from '@/components/ui/modal';
import { ForumPostForm } from '@/components/forum/forum-post-form';
import { useForumThreadViewer, useForumViewer } from '@/components/forum/forum-viewer';
import { useForumQuote } from '@/components/forum/forum-reply-box';
import { ForumReportDialog } from '@/components/forum/forum-reports';
import { deleteForumPost, editForumPost, setForumPollVote, setForumPostLike } from '@/app/actions/forum';
import type { ForumPoll as ForumPollData } from '@/app/lib/forum';
import { FORUM_POLL_BLOCK, forumPollToday, isForumPollClosed } from '@/utils/forum-poll';

interface ForumPostContentProps {
  post: {
    id: string;
    post_number: number;
    author_id: string | null;
    author: string | null;
    content: string;
    like_count: number;
    poll: ForumPollData | null;
  };
  /** Edited along with the opening post. */
  threadTitle: string;
  /** A locked thread's poll is closed. */
  threadLocked: boolean;
  /** The page the post is on, which a quote links back to. */
  pagePath: string;
}

const QUOTE_ATTRIBUTION = 'Originally posted by ';
const POST_CLASS = 'forum-post prose max-w-none [&_li]:marker:text-red-800';

/**
 * A quote of the post for a reply: its text without the forum quotes it holds
 * itself, under a line naming its author and linking back to it.
 */
function quoteHtml(post: ForumPostContentProps['post'], pagePath: string): string {
  const quoted = new DOMParser().parseFromString(post.content, 'text/html').body;
  // Blockquotes the author made themselves stay
  quoted.querySelectorAll('blockquote').forEach((nested) => {
    if (nested.firstElementChild?.textContent?.startsWith(QUOTE_ATTRIBUTION)) nested.remove();
  });
  // A reply can't hold a poll
  quoted.querySelectorAll('figure[data-type="poll"]').forEach((poll) => poll.remove());
  // Plain profile links in the quote, so quoting doesn't notify the people the post mentions again
  quoted.querySelectorAll('a[data-type="mention"]').forEach((mention) => mention.removeAttribute('data-type'));

  const blockquote = document.createElement('blockquote');
  const attribution = blockquote.appendChild(document.createElement('p'));
  attribution.append(QUOTE_ATTRIBUTION);
  const link = attribution.appendChild(document.createElement('strong')).appendChild(document.createElement('a'));
  link.href = `${pagePath}#post-${post.post_number}`;
  link.textContent = post.author ?? 'Unknown User';
  blockquote.append(...quoted.childNodes);
  // An empty paragraph after it, so the reply isn't typed into the quote
  return `${blockquote.outerHTML}<p></p>`;
}

/** The post's likes, with a heart that likes it when the viewer can. */
function ForumLikeButton({ post }: Pick<ForumPostContentProps, 'post'>) {
  const { userId } = useForumViewer();
  const { data: viewer, setLiked } = useForumThreadViewer();
  const [saving, setSaving] = useState(false);
  const likes = viewer?.likes[post.id];
  const liked = likes?.liked ?? false;
  const count = likes?.count ?? post.like_count;
  const heart = (
    <>
      <LuHeart className={`h-4 w-4 ${liked ? 'fill-current text-red-800' : ''}`} />
      {count > 0 && <span className="ml-1">{count}</span>}
    </>
  );

  // Only a count until the viewer's likes load, on their own posts, and while banned
  if (!likes || userId === post.author_id || viewer?.ban) {
    return count > 0 ? (
      <span className="flex items-center h-9 px-3 text-sm text-muted-foreground" aria-label={`${count} likes`}>
        {heart}
      </span>
    ) : null;
  }

  const toggle = async () => {
    setSaving(true);
    setLiked(post.id, !liked);
    const result = await setForumPostLike({ postId: post.id, liked: !liked });
    if (!result.success) {
      setLiked(post.id, liked);
      toast.error(result.error);
    }
    setSaving(false);
  };

  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={toggle}
      disabled={saving}
      aria-pressed={liked}
      title={liked ? 'Unlike' : 'Like'}
      aria-label={liked ? 'Unlike' : 'Like'}
    >
      {heart}
    </Button>
  );
}

const noSubscription = () => () => {};

/**
 * An opening post's poll: the votes for each option, which signed-in users pick to
 * vote and pick again to take back. The page's counts show until the viewer's load.
 */
function ForumPoll({ postId, poll, threadLocked }: { postId: string; poll: ForumPollData; threadLocked: boolean }) {
  // The cached page's answer until hydrated, then today's
  const today = useSyncExternalStore(noSubscription, forumPollToday, () => null);
  const closed = threadLocked || (today === null ? poll.closed : isForumPollClosed(poll, today));
  const { userId, loading } = useForumViewer();
  const { data: viewer, setPoll } = useForumThreadViewer();
  const [saving, setSaving] = useState(false);
  // Until a reload after the poll was edited, the viewer's counts can be for the old answers
  const live = viewer?.poll?.counts.length === poll.options.length ? viewer.poll : undefined;
  const counts = live?.counts ?? poll.counts;
  const voters = live?.voters ?? poll.voters;
  const votes = live?.votes ?? [];
  const canVote = live !== undefined && !closed && !viewer?.ban;

  const vote = async (option: number) => {
    setSaving(true);
    const result = await setForumPollVote({ postId, option, voted: !votes.includes(option) });
    if (result.poll) setPoll(result.poll);
    else toast.error(result.error);
    setSaving(false);
  };

  return (
    <div className="not-prose my-3 rounded-md border p-4">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="font-semibold">{poll.question}</p>
        <span className="shrink-0 text-sm text-muted-foreground">
          {voters} {voters === 1 ? 'voter' : 'voters'}
          {closed ? ' · Closed' : poll.closes_on && ` · Open until ${poll.closes_on}`}
        </span>
      </div>
      <ul className="space-y-1">
        {poll.options.map((option, index) => {
          const voted = votes.includes(index);
          const percent = voters ? Math.round((counts[index] / voters) * 100) : 0;
          const result = (
            <>
              <span className="flex justify-between gap-3 text-sm">
                <span className={`flex min-w-0 items-center gap-1 break-words ${voted ? 'font-semibold' : ''}`}>
                  {voted && <LuCheck className="h-4 w-4 shrink-0" aria-label="Your vote" />}
                  {option}
                </span>
                <span className="shrink-0 tabular-nums">
                  {counts[index]} ({percent}%)
                </span>
              </span>
              <span className="mt-1 block h-2 rounded bg-muted">
                <span
                  className={`block h-2 rounded ${voted ? 'bg-red-800' : 'bg-neutral-500'}`}
                  style={{ width: `${percent}%` }}
                />
              </span>
            </>
          );
          return (
            <li key={index}>
              {canVote ? (
                <button
                  type="button"
                  onClick={() => vote(index)}
                  disabled={saving}
                  aria-pressed={voted}
                  className="block w-full rounded px-2 py-1 text-left hover:bg-muted disabled:opacity-70"
                >
                  {result}
                </button>
              ) : (
                <div className="px-2 py-1">{result}</div>
              )}
            </li>
          );
        })}
      </ul>
      {canVote ? (
        <p className="mt-2 px-2 text-xs text-muted-foreground">
          {poll.multiple ? 'Pick any options' : 'Pick one option'}, and pick again to take a vote back.
        </p>
      ) : (
        !closed && !loading && userId === null && <p className="mt-2 px-2 text-xs text-muted-foreground">Sign in to vote.</p>
      )}
    </div>
  );
}

/** A post's text, with the voting box in place of its poll's text. Also shows an article's opening post. */
export function ForumPostBody({
  post,
  threadLocked,
  className = '',
}: Pick<ForumPostContentProps, 'threadLocked'> & {
  post: Pick<ForumPostContentProps['post'], 'id' | 'content' | 'poll'>;
  className?: string;
}) {
  const pollBlock = post.poll ? FORUM_POLL_BLOCK.exec(post.content) : null;
  if (!post.poll || !pollBlock) {
    return <div className={`${POST_CLASS} ${className}`} dangerouslySetInnerHTML={{ __html: post.content }} />;
  }
  return (
    <div className={`${POST_CLASS} ${className}`}>
      {/* As .prose trims the post's own first and last margins */}
      <div className="[&>:first-child]:mt-0" dangerouslySetInnerHTML={{ __html: post.content.slice(0, pollBlock.index) }} />
      <ForumPoll postId={post.id} poll={post.poll} threadLocked={threadLocked} />
      <div
        className="[&>:last-child]:mb-0"
        dangerouslySetInnerHTML={{ __html: post.content.slice(pollBlock.index + pollBlock[0].length) }}
      />
    </div>
  );
}

/**
 * A post's text, with Quote for signed-in users, Report for everyone but its author,
 * Edit for its author and moderators, and Delete for moderators.
 */
export function ForumPostContent({ post, threadTitle, threadLocked, pagePath }: ForumPostContentProps) {
  const router = useRouter();
  const { userId, isModerator } = useForumViewer();
  const quote = useForumQuote();
  const { data: viewer, reload } = useForumThreadViewer();
  // Hides Report and Edit; moderators are never banned
  const banned = !!viewer?.ban;
  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmingReport, setConfirmingReport] = useState(false);
  const isOpeningPost = post.post_number === 1;

  const handleDelete = async () => {
    try {
      const result = await deleteForumPost(post.id);
      if (!result.success) throw new Error(result.error);
      router.push(result.path!);
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to delete the post');
      return false;
    }
  };

  if (editing) {
    return (
      <ForumPostForm
        initialTitle={isOpeningPost ? threadTitle : undefined}
        initialContent={post.content}
        placeholder="Write your post..."
        submitText="Save"
        enablePolls={isOpeningPost}
        onSubmit={({ title, content }) =>
          editForumPost({ postId: post.id, content, title: isOpeningPost ? title : undefined })
        }
        onSuccess={() => {
          setEditing(false);
          // A changed poll may have cleared the votes
          if (isOpeningPost) reload();
        }}
        onCancel={() => setEditing(false)}
      />
    );
  }

  return (
    <>
      <ForumPostBody post={post} threadLocked={threadLocked} />
      <div className="flex justify-end gap-1 mt-2 empty:hidden">
        <ForumLikeButton post={post} />
        {userId !== null && quote && (
          <Button
            variant="ghost"
            size="sm"
            className="w-9 p-0"
            onClick={() => quote(quoteHtml(post, pagePath))}
            title="Quote post"
            aria-label="Quote post"
          >
            <LuQuote className="h-4 w-4" />
          </Button>
        )}
        {userId !== null && userId !== post.author_id && !banned && (
          <Button
            variant="ghost"
            size="sm"
            className="w-9 p-0"
            onClick={() => setConfirmingReport(true)}
            title="Report post"
            aria-label="Report post"
          >
            <LuFlag className="h-4 w-4" />
          </Button>
        )}
        {userId !== null && !banned && (userId === post.author_id || isModerator) && (
          <Button
            variant="ghost"
            size="sm"
            className="w-9 p-0"
            onClick={() => setEditing(true)}
            title="Edit post"
            aria-label="Edit post"
          >
            <LuPencil className="h-4 w-4" />
          </Button>
        )}
        {isModerator && (
          <Button
            variant="ghost"
            size="sm"
            className="w-9 p-0 text-red-600 hover:text-red-700"
            onClick={() => setConfirmingDelete(true)}
            title="Delete post"
            aria-label="Delete post"
          >
            <LuTrash2 className="h-4 w-4" />
          </Button>
        )}
      </div>
      {confirmingReport && (
        <ForumReportDialog
          target={{ postId: post.id }}
          title="Report Post"
          question={`Report this post by ${post.author ?? 'Unknown User'} to the moderators?`}
          onClose={() => setConfirmingReport(false)}
        />
      )}
      {confirmingDelete && (
        <Modal
          title={isOpeningPost ? 'Delete Thread' : 'Delete Post'}
          content={
            <p>
              {isOpeningPost
                ? 'This is the opening post, so the whole thread and all its replies will be deleted. This cannot be undone.'
                : `Delete this post by ${post.author ?? 'Unknown User'}? It will show as removed.`}
            </p>
          }
          onClose={() => setConfirmingDelete(false)}
          onConfirm={handleDelete}
          confirmText="Delete"
        />
      )}
    </>
  );
}
