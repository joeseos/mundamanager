'use client';

import { useEffect, useMemo, useRef } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { queryOptions, useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { toast } from 'sonner';
import { createClient } from '@/utils/supabase/client';
import { NOTIFICATION_TOASTER_ID } from '@/utils/notification-toast';
import type { Notification } from '@/app/lib/notifications';

// How long a tab can stay hidden before it drops its realtime channel. With no
// channels left the Supabase client closes the tab's WebSocket, which is what
// counts towards the project's concurrent Realtime connection quota.
const HIDDEN_UNSUBSCRIBE_DELAY_MS = 30_000;

// How often to retry subscribing while the socket is still closing.
const SOCKET_CLOSING_RETRY_MS = 250;

// Change events come in bursts (marking several notifications as read sends one
// UPDATE per row), so they are coalesced into one refetch.
const CHANGE_REFETCH_DEBOUNCE_MS = 300;

// Replay starts this long before the list was read, so a change committed while
// the response was on its way is replayed, not missed.
const REPLAY_OVERLAP_MS = 10_000;

// A dropped connection usually rejoins within seconds (retries after 1, 2, 5 and
// 10 s), and the rejoin replays what was missed. Past this, refetch once instead.
const REJOIN_GRACE_MS = 30_000;

// Realtime keeps broadcasts for 72 hours, so a list read longer ago than this is
// refetched on join instead of trusting replay (e.g. a laptop asleep for days).
const REPLAY_MAX_AGE_MS = 48 * 60 * 60 * 1000;

export const notificationsQueryKey = (userId: string) => ['notifications', userId] as const;
const deleteMutationKey = (userId: string) => ['notifications', userId, 'delete'] as const;
const markReadMutationKey = (userId: string) => ['notifications', userId, 'mark-read'] as const;

const NO_NOTIFICATIONS: Notification[] = [];

// syncedAt is the server's time of the response, the point replay starts from
type NotificationsData = { notifications: Notification[]; syncedAt: string };

// Never stale on its own: the realtime channel replays what changed since
// syncedAt and refetches only then.
const notificationsQuery = (userId: string) =>
  queryOptions({
    queryKey: notificationsQueryKey(userId),
    queryFn: async ({ signal }): Promise<NotificationsData> => {
      const response = await fetch('/api/notifications', { signal });
      if (!response.ok) throw new Error('Failed to fetch notifications');
      return {
        notifications: await response.json(),
        syncedAt: new Date(response.headers.get('date') ?? Date.now()).toISOString(),
      };
    },
    staleTime: Infinity,
    // Without a list there is nothing to replay from, so a failed fetch is
    // retried when the tab is next shown
    refetchOnWindowFocus: query => (query.state.status === 'error' ? 'always' : false),
  });

const selectNotifications = (data: NotificationsData) => data.notifications;
const selectHasList = () => true;

// A channel being removed is handed back by supabase.channel() for the same topic
// until its removal finishes, so a new join waits for it. Module level, because the
// browser client is shared and an effect re-run must wait for the previous run's.
let leaving: Promise<unknown> = Promise.resolve();

// The notifications as the user should see them: the cached list with the
// deletes and mark-as-reads that are still being written applied on top.
// Keeping pending changes out of the cache means a fetch that lands mid-write
// can't undo them, and a write that fails simply drops out.
export function useNotifications(userId: string) {
  const { data, refetch } = useQuery({ ...notificationsQuery(userId), select: selectNotifications });
  const pendingDeletes = useMutationState({
    filters: { mutationKey: deleteMutationKey(userId), status: 'pending' },
    select: mutation => mutation.state.variables as string,
  });
  const pendingReads = useMutationState({
    filters: { mutationKey: markReadMutationKey(userId), status: 'pending' },
    select: mutation => mutation.state.variables as string[],
  });

  const notifications = useMemo(() => {
    if (!data) return NO_NOTIFICATIONS;
    if (pendingDeletes.length === 0 && pendingReads.length === 0) return data;

    const deleted = new Set(pendingDeletes);
    const read = new Set(pendingReads.flat());
    return data
      .filter(n => !deleted.has(n.id))
      .map(n => (read.has(n.id) && !n.dismissed ? { ...n, dismissed: true } : n));
  }, [data, pendingDeletes, pendingReads]);

  return { notifications, refetch };
}

export function useUnreadNotificationCount(userId: string) {
  const { notifications } = useNotifications(userId);
  return useMemo(() => notifications.filter(n => !n.dismissed).length, [notifications]);
}

const NOTIFICATIONS_HREF = '/account#notifications';
const NEW_NOTIFICATION_TOAST_MS = 8_000;

function showNewNotificationToast(count: number, onView: () => void) {
  toast.message(count === 1 ? 'You received a new notification' : `You received ${count} new notifications`, {
    toasterId: NOTIFICATION_TOASTER_ID,
    duration: NEW_NOTIFICATION_TOAST_MS,
    action: {
      label: 'View all notifications',
      onClick: onView,
    },
    classNames: {
      toast: 'flex-wrap',
      actionButton: 'mt-1 !ml-0 w-full basis-full justify-center !h-8 !px-3 !text-sm',
    },
  });
}

// Newest notification already accounted for in this browser, so a later visit can
// toast what arrived while the tab was closed or the user was signed out.
const toastCursorKey = (userId: string) => `notification-toast-cursor:${userId}`;

type ToastCursor = {
  createdAt: string;
  ids: string[]; // Notifications that share createdAt and have already been accounted for
};

function readToastCursor(userId: string): ToastCursor | null {
  try {
    const raw = localStorage.getItem(toastCursorKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ToastCursor;
    if (typeof parsed?.createdAt !== 'string' || !Array.isArray(parsed.ids)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeToastCursor(userId: string, cursor: ToastCursor) {
  try {
    localStorage.setItem(toastCursorKey(userId), JSON.stringify(cursor));
  } catch {
    // Storage can be unavailable. Toasts for this visit still work.
  }
}

function cursorFromNotifications(notifications: Notification[]): ToastCursor | null {
  const createdAt = notifications.reduce(
    (newest, notification) => (notification.created_at > newest ? notification.created_at : newest),
    ''
  );
  if (!createdAt) return null;
  return {
    createdAt,
    ids: notifications.filter(notification => notification.created_at === createdAt).map(notification => notification.id),
  };
}

// Moves the cursor forward only through arrivals just announced. An empty list keeps
// the previous server cursor, and a row we did not announce cannot jump past it.
function settledCursor(stored: ToastCursor, announced: Notification[]): ToastCursor {
  let createdAt = stored.createdAt;
  let ids = stored.ids;
  for (const notification of announced) {
    if (notification.created_at > createdAt) {
      createdAt = notification.created_at;
      ids = [notification.id];
    } else if (notification.created_at === createdAt && !ids.includes(notification.id)) {
      ids = [...ids, notification.id];
    }
  }
  return { createdAt, ids };
}

function laterCursor(a: ToastCursor | null, b: ToastCursor | null): ToastCursor | null {
  if (!a) return b;
  if (!b) return a;
  if (a.createdAt > b.createdAt) return a;
  if (b.createdAt > a.createdAt) return b;
  return { createdAt: a.createdAt, ids: [...new Set([...a.ids, ...b.ids])] };
}

function cursorsEqual(a: ToastCursor, b: ToastCursor) {
  if (a.createdAt !== b.createdAt || a.ids.length !== b.ids.length) return false;
  return a.ids.every((id, index) => id === b.ids[index]);
}

function isUnseenArrival(notification: Notification, cursor: ToastCursor) {
  if (notification.dismissed) return false;
  if (notification.created_at > cursor.createdAt) return true;
  return notification.created_at === cursor.createdAt && !cursor.ids.includes(notification.id);
}

// Ids already toasted in this page session, so the header and the account page
// cannot each announce the same arrival.
const toastedIds = new Set<string>();

function claimArrivals(notifications: Notification[]): Notification[] {
  const fresh: Notification[] = [];
  for (const notification of notifications) {
    if (toastedIds.has(notification.id)) continue;
    toastedIds.add(notification.id);
    fresh.push(notification);
  }
  return fresh;
}

// Toasts when a notification arrives while the site is open, and on the next visit
// for any that arrived while this browser was closed or signed out. The first list
// this browser sees only sets the cursor, so an existing unread backlog is not
// announced as new. An older row that slides into the latest-20 window is not new.
export function useNotificationToasts(userId: string) {
  const { data, isSuccess } = useQuery({ ...notificationsQuery(userId), select: selectNotifications });
  const router = useRouter();
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  const cursorRef = useRef<ToastCursor | null>(null);
  const readyRef = useRef(false);
  const userIdRef = useRef(userId);

  useEffect(() => {
    pathnameRef.current = pathname;
  }, [pathname]);

  useEffect(() => {
    // A user switch must drop the previous cursor before this effect reads it.
    // Doing that here keeps the ref writes out of render.
    if (userIdRef.current !== userId) {
      userIdRef.current = userId;
      cursorRef.current = null;
      readyRef.current = false;
    }

    if (!isSuccess || !data) return;

    const stored = laterCursor(readyRef.current ? cursorRef.current : null, readToastCursor(userId));
    // The first successful list in this browser is a baseline. Later fetches with
    // no cursor yet (the first list was empty) still announce real arrivals.
    const establishingBaseline = !readyRef.current && !stored;
    const missed = establishingBaseline
      ? []
      : stored
        ? data.filter(notification => isUnseenArrival(notification, stored))
        : data.filter(notification => !notification.dismissed);
    const claimed = claimArrivals(missed);
    if (claimed.length > 0) {
      showNewNotificationToast(claimed.length, () => {
        if (pathnameRef.current === '/account') {
          document.getElementById('notifications')?.scrollIntoView();
          return;
        }
        router.push(NOTIFICATIONS_HREF);
      });
    }

    // No cursor yet: the whole list is the baseline. Otherwise only announced
    // rows move the cursor forward.
    const next = stored ? settledCursor(stored, claimed) : cursorFromNotifications(data);
    if (next) {
      cursorRef.current = next;
      if (!stored || !cursorsEqual(stored, next)) writeToastCursor(userId, next);
    }
    readyRef.current = true;
  }, [data, isSuccess, router, userId]);
}

// A write that useNotifications shows straight away while it is pending. Once
// it succeeds, the cached list is updated to match. A fetch still running at
// that point may have read the rows from before the write and would overwrite
// that, so it is restarted.
function useNotificationsMutation<TVariables>(
  userId: string,
  mutationKey: readonly unknown[],
  write: (variables: TVariables) => Promise<void>,
  apply: (notifications: Notification[], variables: TVariables) => Notification[]
) {
  const queryClient = useQueryClient();
  const queryKey = notificationsQueryKey(userId);

  return useMutation({
    mutationKey,
    mutationFn: write,
    onSuccess: (_data, variables) => {
      queryClient.setQueryData<NotificationsData>(
        queryKey,
        old => old && { ...old, notifications: apply(old.notifications, variables) }
      );
      if (queryClient.isFetching({ queryKey }) > 0) {
        queryClient.invalidateQueries({ queryKey });
      }
    },
    onError: error => {
      console.error('Error updating notifications:', error);
    },
  });
}

export function useMarkNotificationsRead(userId: string) {
  return useNotificationsMutation<string[]>(
    userId,
    markReadMutationKey(userId),
    async ids => {
      const response = await fetch('/api/notifications', { method: 'PATCH', body: JSON.stringify({ ids }) });
      if (!response.ok) throw new Error(`Failed to mark notifications read: status ${response.status}`);
    },
    (notifications, ids) =>
      notifications.map(n => (ids.includes(n.id) && !n.dismissed ? { ...n, dismissed: true } : n))
  );
}

export function useDeleteNotification(userId: string) {
  return useNotificationsMutation<string>(
    userId,
    deleteMutationKey(userId),
    async id => {
      const response = await fetch(`/api/notifications/${id}`, { method: 'DELETE' });
      // A 404 means it is already gone, e.g. removed by the server action that answered it
      if (!response.ok && response.status !== 404) {
        throw new Error(`Failed to delete notification: status ${response.status}`);
      }
    },
    (notifications, id) => notifications.filter(n => n.id !== id)
  );
}

// Keeps the notifications query current. The database broadcasts every change on
// the user's private topic and Realtime keeps those messages, so each join replays
// what changed since the list was read and refetches only if something did.
// A hidden tab drops the channel after a grace period and joins again once visible.
export function useNotificationsRealtime(userId: string) {
  const queryClient = useQueryClient();
  // Join once there is a list, so replay can start from when it was read. A failed
  // refetch keeps the list, so this stays true.
  const hasList = useQuery({ ...notificationsQuery(userId), select: selectHasList }).data === true;

  useEffect(() => {
    if (!hasList) return;

    const supabase = createClient();
    const queryKey = notificationsQueryKey(userId);
    const topic = `notifications:${userId}`;

    let cancelled = false;
    let channel: RealtimeChannel | null = null;
    let hideTimer: ReturnType<typeof setTimeout> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let changeTimer: ReturnType<typeof setTimeout> | null = null;
    // Set from a failed join until the next successful one, even once it has fired
    let rejoinTimer: ReturnType<typeof setTimeout> | null = null;

    const handleChange = () => {
      if (changeTimer) clearTimeout(changeTimer);
      changeTimer = setTimeout(() => queryClient.invalidateQueries({ queryKey }), CHANGE_REFETCH_DEBOUNCE_MS);
    };

    // Replay starts from when the cached list was read. A list too old to replay
    // from is refetched now, and replay covers only what changes meanwhile.
    const replaySince = () => {
      const syncedAt = queryClient.getQueryData<NotificationsData>(queryKey)?.syncedAt;
      if (!syncedAt) return null;

      const since = Date.parse(syncedAt) - REPLAY_OVERLAP_MS;
      if (Date.now() - since <= REPLAY_MAX_AGE_MS) return since;
      queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
      return Date.now() - REPLAY_OVERLAP_MS;
    };

    const subscribe = () => {
      if (cancelled || channel || document.visibilityState !== 'visible') return;

      // Right after its last channel is removed the socket may still be
      // closing, and connect() is a no-op until it has closed.
      if (supabase.realtime.isDisconnecting()) {
        retryTimer = setTimeout(subscribe, SOCKET_CLOSING_RETRY_MS);
        return;
      }

      const since = replaySince();
      if (since === null) return;

      try {
        const joining = supabase.channel(topic, {
          config: {
            private: true,
            // One replayed message is enough to know the list is out of date
            broadcast: { replay: { since, limit: 1 } },
          },
        });
        channel = joining.on('broadcast', { event: 'change' }, handleChange).subscribe(status => {
          if (status === 'SUBSCRIBED') {
            if (rejoinTimer) clearTimeout(rejoinTimer);
            rejoinTimer = null;
            return;
          }
          if (status !== 'CHANNEL_ERROR' && status !== 'TIMED_OUT') return;

          // The client rejoins by itself (after a dropped connection, a phone waking
          // up). Point that rejoin's replay at the list now cached, so it brings only
          // what changed since then rather than refetching on every reconnect.
          const rejoinSince = replaySince();
          if (rejoinSince !== null) {
            const { config } = joining.joinPush.payload() as { config: { broadcast: object } };
            joining.updateJoinPayload({
              config: { ...config, broadcast: { ...config.broadcast, replay: { since: rejoinSince, limit: 1 } } },
            });
          }

          // Nothing is replayed while joins keep failing, so refetch once per failed
          // streak if it outlasts a normal reconnect
          rejoinTimer ??= setTimeout(handleChange, REJOIN_GRACE_MS);
        });
      } catch (error) {
        console.error('Error setting up realtime subscription:', error);
      }
    };

    const unsubscribe = () => {
      if (!channel) return;

      // The next join replays from the cached list, so a pending fallback refetch isn't needed
      if (rejoinTimer) clearTimeout(rejoinTimer);
      rejoinTimer = null;
      leaving = supabase.removeChannel(channel);
      channel = null;
    };

    const handleVisibilityChange = () => {
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }

      if (document.visibilityState === 'hidden') {
        hideTimer = setTimeout(unsubscribe, HIDDEN_UNSUBSCRIBE_DELAY_MS);
      } else if (!channel) {
        // Nothing refreshed the realtime token while the socket was closed, and
        // a join with an expired token is rejected.
        Promise.allSettled([leaving, supabase.realtime.setAuth()]).then(subscribe);
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    leaving.then(subscribe);

    return () => {
      cancelled = true;
      if (hideTimer) clearTimeout(hideTimer);
      if (retryTimer) clearTimeout(retryTimer);
      if (changeTimer) clearTimeout(changeTimer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      unsubscribe();
    };
  }, [userId, hasList, queryClient]);
}
