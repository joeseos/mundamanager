'use client';

import { useSyncExternalStore } from 'react';
import { clientScriptProps } from '@/components/client-theme-provider';

// Re-renders each minute in the browser. Null on the server and while hydrating, so cached HTML keeps the fixed date
function subscribe(onTick: () => void) {
  const id = window.setInterval(onTick, 60_000);
  return () => window.clearInterval(id);
}
const currentMinute = () => Math.floor(Date.now() / 60_000);
const serverMinute = () => null;

/** Self-contained, as the boot script inlines it with toString. */
function relativeLabel(date: Date, fixed: string): string {
  const now = Date.now();
  const days = Math.floor(now / 86_400_000) - Math.floor(date.getTime() / 86_400_000);
  if (days === 1) {
    return `Yesterday, ${date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' })}`;
  }
  if (days !== 0) return fixed;
  const minutes = Math.floor((now - date.getTime()) / 60_000);
  if (minutes < 1) return 'Today, just now';
  const relative = new Intl.RelativeTimeFormat('en-GB');
  return `Today, ${minutes < 60 ? relative.format(-minutes, 'minute') : relative.format(-Math.floor(minutes / 60), 'hour')}`;
}

/**
 * Runs from the static HTML before first paint: gives each forum time its relative
 * label as the parser adds it, so the fixed date the server rendered isn't shown first.
 * Stops once the document is parsed; React keeps the labels up to date from then on.
 */
function bootRelativeTimes(label: typeof relativeLabel) {
  const done = new WeakSet<Element>();
  const update = () => {
    for (const time of document.querySelectorAll('time[data-forum-relative]')) {
      if (done.has(time) || !time.textContent) continue;
      done.add(time);
      time.textContent = label(new Date(time.getAttribute('datetime')!), time.textContent);
    }
  };
  const observer = new MutationObserver(update);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', () => {
    update();
    observer.disconnect();
  });
}

/** Rendered once, before any ForumRelativeTime, by the forum layout. */
export function ForumRelativeTimeBoot() {
  return (
    <script
      suppressHydrationWarning
      {...clientScriptProps}
      dangerouslySetInnerHTML={{ __html: `(${bootRelativeTimes})(${relativeLabel})` }}
    />
  );
}

/** "Today, 32 minutes ago" or "Yesterday, 14:05" in the browser, otherwise the fixed date the server rendered. UTC, like the other forum times. */
export function ForumRelativeTime({ date, children }: { date: string; children: string }) {
  const minute = useSyncExternalStore(subscribe, currentMinute, serverMinute);
  return (
    // The boot script has already set the label when React hydrates
    <time dateTime={new Date(date).toISOString()} title={children} data-forum-relative suppressHydrationWarning className="whitespace-nowrap">
      {minute === null ? children : relativeLabel(new Date(date), children)}
    </time>
  );
}
