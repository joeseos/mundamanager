'use client';

import { useState } from 'react';
import { LuBan } from 'react-icons/lu';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import Modal from '@/components/ui/modal';
import { Textarea } from '@/components/ui/textarea';
import UserSearchBar, { type UserSearchResult } from '@/components/shared/user-search-bar';
import { banForumUser, liftForumBan } from '@/app/actions/forum';
import type { ForumBan } from '@/app/lib/forum';

// Same limit as banForumUser
const REASON_MAX_LENGTH = 500;

const DURATIONS = [
  { label: '1 day', days: 1 },
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
  { label: 'Permanent', days: null },
] as const;

/**
 * Tells a banned member why they can't post, in place of the reply box or new thread form.
 * Rendered only in the browser, so the end shows in the member's own time zone.
 */
export function ForumBanNotice({ ban }: { ban: ForumBan }) {
  return (
    <div className="flex gap-2 rounded-md border p-3 text-sm">
      <LuBan className="h-4 w-4 mt-0.5 shrink-0 text-red-800" />
      <p>
        You are banned from posting in the forum{' '}
        {ban.expires_at
          ? `until ${new Date(ban.expires_at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}`
          : 'permanently'}
        .
        <span className="block text-muted-foreground break-words">Reason: {ban.reason}</span>
      </p>
    </div>
  );
}

/** Picks a member, a reason and a length, and bans them from writing in the forum. */
export function ForumBanMemberButton() {
  const [open, setOpen] = useState(false);
  const [member, setMember] = useState<UserSearchResult | null>(null);
  const [reason, setReason] = useState('');
  const [duration, setDuration] = useState(0);

  const close = () => {
    setOpen(false);
    setMember(null);
    setReason('');
    setDuration(0);
  };

  const ban = async () => {
    if (!member) return false;
    const result = await banForumUser({ userId: member.id, reason, days: DURATIONS[duration].days });
    if (!result.success) {
      toast.error(result.error);
      return false;
    }
    toast.success(`${member.username} is banned from the forum`);
    close();
    return true;
  };

  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        Ban member
      </Button>
      {open && (
        <Modal
          title="Ban Member"
          helper="They can still read the forum and use the rest of Munda Manager, but can't post, reply, like, vote or report."
          content={
            <div className="space-y-3">
              {member ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">{member.username}</span>
                  <Button variant="outline" size="sm" onClick={() => setMember(null)}>
                    Change
                  </Button>
                </div>
              ) : (
                <UserSearchBar placeholder="Search for a member" onSelect={setMember} />
              )}
              <div>
                <label htmlFor="forum-ban-duration" className="block text-sm font-medium text-muted-foreground mb-1">
                  Length
                </label>
                <select
                  id="forum-ban-duration"
                  value={duration}
                  onChange={(e) => setDuration(Number(e.target.value))}
                  className="w-full p-2 border rounded-md bg-background"
                >
                  {DURATIONS.map(({ label }, index) => (
                    <option key={label} value={index}>
                      {label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="forum-ban-reason" className="block text-sm font-medium text-muted-foreground mb-1">
                  Reason, shown to the member
                </label>
                <Textarea
                  id="forum-ban-reason"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  maxLength={REASON_MAX_LENGTH}
                  rows={3}
                />
              </div>
            </div>
          }
          onClose={close}
          onConfirm={ban}
          confirmText="Ban"
          confirmDisabled={!member || !reason.trim()}
        />
      )}
    </>
  );
}

/** Ends a ban early. */
export function ForumLiftBanButton({ banId }: { banId: string }) {
  const [saving, setSaving] = useState(false);

  const lift = async () => {
    setSaving(true);
    const result = await liftForumBan(banId);
    if (!result.success) toast.error(result.error);
    setSaving(false);
  };

  return (
    <Button variant="outline" size="sm" onClick={lift} disabled={saving}>
      Lift
    </Button>
  );
}
