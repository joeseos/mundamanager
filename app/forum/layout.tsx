import type { ReactNode } from 'react';
import { ForumViewerProvider } from '@/components/forum/forum-viewer';
import { ForumRelativeTimeBoot } from '@/components/forum/forum-relative-time';

export default function ForumLayout({ children }: { children: ReactNode }) {
  return (
    <ForumViewerProvider>
      <ForumRelativeTimeBoot />
      {children}
    </ForumViewerProvider>
  );
}
