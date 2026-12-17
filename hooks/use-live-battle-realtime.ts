'use client';

import { useEffect, useRef, useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { createClient } from '@/utils/supabase/client';

// Every live battle action writes a live_battles, live_battle_participants or
// live_battle_fighters row, so these change events are what refresh the other
// players' tabs. The acting tab refreshes itself straight after its save.
export function useLiveBattleRealtime(liveBattleId: string) {
  const queryClient = useQueryClient();
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressedRef = useRef(false);
  const suppressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ['live-battle', liveBattleId] }),
    [queryClient, liveBattleId]
  );

  useEffect(() => {
    const supabase = createClient();

    const debouncedRefresh = () => {
      if (suppressedRef.current) return;
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(refresh, 300);
    };

    const dbChannel = supabase
      .channel(`live-battle-db-${liveBattleId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'live_battles',
          filter: `id=eq.${liveBattleId}`,
        },
        debouncedRefresh
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'live_battle_fighters',
          filter: `live_battle_id=eq.${liveBattleId}`,
        },
        debouncedRefresh
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'live_battle_participants',
          filter: `live_battle_id=eq.${liveBattleId}`,
        },
        debouncedRefresh
      )
      .subscribe();

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      if (suppressTimerRef.current) clearTimeout(suppressTimerRef.current);
      supabase.removeChannel(dbChannel);
    };
  }, [liveBattleId, refresh]);

  const suppressRefetch = useCallback(() => {
    suppressedRef.current = true;
    if (suppressTimerRef.current) clearTimeout(suppressTimerRef.current);
    suppressTimerRef.current = setTimeout(() => {
      suppressedRef.current = false;
    }, 2000);
  }, []);

  return { refresh, suppressRefetch };
}
