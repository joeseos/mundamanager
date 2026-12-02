'use client';

import { useState } from 'react';
import { LuCheck } from 'react-icons/lu';
import { toast } from 'sonner';
import { useForumThreadViewer, useForumViewer } from '@/components/forum/forum-viewer';
import { setForumPollVote } from '@/app/actions/forum';
import type { ForumPoll as ForumPollData } from '@/app/lib/forum';

/**
 * An opening post's poll: the votes for each option, which signed-in users pick to
 * vote and pick again to take back. The page's counts show until the viewer's load.
 */
export function ForumPoll({ postId, poll, closed }: { postId: string; poll: ForumPollData; closed: boolean }) {
  const { userId, loading } = useForumViewer();
  const { data: viewer, setPoll } = useForumThreadViewer();
  const [saving, setSaving] = useState(false);
  const live = viewer?.poll;
  const counts = live?.counts ?? poll.counts;
  const voters = live?.voters ?? poll.voters;
  const votes = live?.votes ?? [];
  const canVote = live !== undefined && !closed;

  const vote = async (option: number) => {
    setSaving(true);
    const result = await setForumPollVote({ postId, option, voted: !votes.includes(option) });
    if (result.poll) setPoll(result.poll);
    else toast.error(result.error);
    setSaving(false);
  };

  return (
    <div className="not-prose my-3 rounded-md border p-4">
      <div className="mb-3 flex items-start justify-between gap-3">
        <p className="font-semibold">{poll.question}</p>
        <span className="shrink-0 text-sm text-muted-foreground">
          {voters} {voters === 1 ? 'voter' : 'voters'}
          {closed && ' · Closed'}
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
