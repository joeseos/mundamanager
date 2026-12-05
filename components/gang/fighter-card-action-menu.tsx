'use client';

import React, {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useFloating, offset, flip, shift } from '@floating-ui/react-dom';
import { useFighterCardModals } from './fighter-card-modals-context';
import { fighterLockedInTradeNote } from '@/types/campaign-trade';

interface FighterCardActionMenuProps {
  fighterId: string;
  /** N23 Crew with an attached vehicle, or an N26 vehicle — which is a fighter in its own right. */
  hasLastingDamage: boolean;
  isCaptured?: boolean;
  isKilled?: boolean;
  isSpyrer?: boolean;
  disableLink?: boolean;
  children: ReactNode;
}

/** Max movement (px) to count as a tap on menu items; avoids firing when user is scrolling */
const MENU_TAP_MOVE_THRESHOLD = 10;
/** Collapse touchstart + pointerdown from the same tap so the menu is not toggled twice. */
const MENU_TOGGLE_COALESCE_MS = 100;

export function FighterCardActionMenu({
  fighterId,
  hasLastingDamage,
  isCaptured = false,
  isKilled = false,
  isSpyrer = false,
  disableLink = false,
  children,
}: FighterCardActionMenuProps) {
  const modalsContext = useFighterCardModals();
  const [coords, setCoords] = useState<{ x: number; y: number } | null>(null);
  const ignoreClickRef = useRef(false);
  const referenceElementRef = useRef<HTMLDivElement | null>(null);
  const menuTouchStartRef = useRef<{ x: number; y: number } | null>(null);
  const lastToggleAtRef = useRef(0);

  // Only one card's action menu is open at a time; context holds which fighter id is open
  const isOpen = modalsContext?.openActionMenuFighterId === fighterId;
  const setOpenActionMenuFighterId = modalsContext?.setOpenActionMenuFighterId;

  const { refs, floatingStyles, update } = useFloating({
    placement: 'left-end',
    strategy: 'fixed',
    middleware: [offset(24), flip(), shift({ padding: 8 })],
  });

  const closeMenu = useCallback(() => {
    setOpenActionMenuFighterId?.(null);
    setCoords(null);
  }, [setOpenActionMenuFighterId]);

  const [prevOpenMenuFighterId, setPrevOpenMenuFighterId] = useState(modalsContext?.openActionMenuFighterId);
  if (modalsContext?.openActionMenuFighterId !== prevOpenMenuFighterId) {
    setPrevOpenMenuFighterId(modalsContext?.openActionMenuFighterId);
    if (modalsContext?.openActionMenuFighterId !== fighterId) {
      setCoords(null);
    }
  }

  // Update floating position when reference element is set
  useEffect(() => {
    if (isOpen && coords && referenceElementRef.current) {
      // Use requestAnimationFrame to ensure DOM is updated before calling update
      requestAnimationFrame(() => {
        if (referenceElementRef.current) {
          update();
        }
      });
    }
  }, [isOpen, coords, update]);

  // Outside click and Escape handling
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeMenu();
      }
    };

    const handlePointerDown = (event: MouseEvent | TouchEvent) => {
      const floatingEl = refs.floating.current;
      if (!floatingEl) return;
      const target = event.target as Node | null;
      if (target && floatingEl.contains(target)) return;
      // The trigger owns open/close; treating it as an outside click would
      // fight the toggle (and can close a menu that the same tap just opened).
      if (target instanceof Element && target.closest('[data-fighter-card-menu-trigger]')) {
        return;
      }
      closeMenu();
    };

    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, closeMenu]);

  const toggleMenuAt = useCallback(
    (clientX: number, clientY: number) => {
      if (!modalsContext || disableLink || !setOpenActionMenuFighterId) return;

      const now = performance.now();
      if (now - lastToggleAtRef.current < MENU_TOGGLE_COALESCE_MS) return;
      lastToggleAtRef.current = now;

      if (isOpen) {
        closeMenu();
      } else {
        setOpenActionMenuFighterId(fighterId);
        setCoords({ x: clientX, y: clientY });
      }
      ignoreClickRef.current = true;
    },
    [modalsContext, disableLink, setOpenActionMenuFighterId, fighterId, closeMenu, isOpen],
  );

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (disableLink) return;
    // Only primary button
    if (event.button !== 0) return;

    const target = event.target as HTMLElement | null;
    // Only intercept when pressing on the icon (menu trigger)
    if (!target?.closest('[data-fighter-card-menu-trigger]')) {
      return;
    }

    // Keep the press from reaching the card underneath (and dnd-kit's PointerSensor,
    // which would otherwise start a drag after a 600ms hold on the trigger).
    event.stopPropagation();
    event.preventDefault();

    // Touch is handled in touchstart so one tap does not open then immediately close.
    if (event.pointerType === 'touch') return;

    toggleMenuAt(event.clientX, event.clientY);
  };

  // Handle touch events separately for mobile, so a long press on the icon opens our menu
  const handleTouchStart = (event: React.TouchEvent<HTMLDivElement>) => {
    if (disableLink) return;

    const target = event.target as HTMLElement | null;
    // Only intercept touch on the menu trigger icon
    if (!target?.closest('[data-fighter-card-menu-trigger]')) {
      return;
    }

    // Keep the press from reaching the card underneath
    event.stopPropagation();
    // Prevent browser's native long-press context menu (e.g. "Open in new tab" on the link).
    event.preventDefault();

    const touch = event.touches[0];
    if (touch) {
      toggleMenuAt(touch.clientX, touch.clientY);
    }
  };

  // Prevent native browser context menu (e.g. "Open in new tab", "Copy link") when
  // long-pressing on the menu trigger icon on mobile - allows our custom menu to show instead
  const handleContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest('[data-fighter-card-menu-trigger]')) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const handleClickCapture = (event: React.MouseEvent<HTMLDivElement>) => {
    if (ignoreClickRef.current) {
      event.preventDefault();
      event.stopPropagation();
      ignoreClickRef.current = false;
    }
  };

  const handleAddXp = () => {
    if (!modalsContext) return;
    closeMenu();
    modalsContext.openXpModal(fighterId);
  };

  // Touch handlers so menu items respond on first tap on mobile (avoid synthetic click delay / focus-then-click)
  const handleMenuTouchStart = (e: React.TouchEvent<HTMLButtonElement>) => {
    const t = e.touches[0];
    if (t) menuTouchStartRef.current = { x: t.clientX, y: t.clientY };
  };

  const handleMenuTouchEnd = (
    e: React.TouchEvent<HTMLButtonElement>,
    action: () => void,
  ) => {
    const start = menuTouchStartRef.current;
    menuTouchStartRef.current = null;
    const t = e.changedTouches[0];
    if (!t || !start) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    const distSq = dx * dx + dy * dy;
    if (distSq <= MENU_TAP_MOVE_THRESHOLD * MENU_TAP_MOVE_THRESHOLD) {
      e.preventDefault();
      action();
    }
  };

  const handleAddInjury = () => {
    if (!modalsContext) return;
    closeMenu();
    modalsContext.openInjuryModal(fighterId, { openAddModal: true });
  };

  const handleAddVehicleDamage = () => {
    if (!modalsContext) return;
    if (!hasLastingDamage) return;
    closeMenu();
    modalsContext.openVehicleDamageModal(fighterId, { openAddModal: true });
  };

  const isLockedInTrade = modalsContext?.lockedFighterIds.has(fighterId) ?? false;

  const handleRescueFighter = () => {
    if (!modalsContext || isLockedInTrade) return;
    closeMenu();
    modalsContext.rescueFighter(fighterId);
  };

  const handleResurrectFighter = () => {
    if (!modalsContext) return;
    closeMenu();
    modalsContext.resurrectFighter(fighterId);
  };

  // If context is not available (e.g. print views), just render children without menu behaviour
  if (!modalsContext) {
    return <>{children}</>;
  }

  return (
    <div
      // flex flex-col + grow/min-h-0 are no-ops unless an ancestor has a definite height (e.g. a
      // card-view grid row stretched to its tallest card) — see components/gang/fighter-card.tsx.
      className="relative flex flex-col grow min-h-0"
      onPointerDownCapture={handlePointerDown}
      onTouchStartCapture={handleTouchStart}
      onContextMenuCapture={handleContextMenu}
      onClickCapture={handleClickCapture}
    >
      {children}

      {/* Invisible reference element at pointer position */}
      {isOpen && coords && (
        <div
          ref={(node) => {
            referenceElementRef.current = node;
            refs.setReference(node);
          }}
          style={{
            position: 'fixed',
            left: coords.x,
            top: coords.y,
            width: 0,
            height: 0,
            pointerEvents: 'none',
          }}
          aria-hidden="true"
        />
      )}

      {isOpen && coords && (
        <div
          ref={(node) => {
            refs.setFloating(node);
          }}
          style={floatingStyles}
          className="z-50 min-w-[12rem] rounded-md border bg-popover p-1 text-popover-foreground shadow-md print:hidden"
        >
          <button
            type="button"
            className="block w-full rounded-sm px-3 py-2.5 text-left text-sm hover:bg-accent hover:text-accent-foreground"
            onClick={handleAddXp}
            onTouchStart={handleMenuTouchStart}
            onTouchEnd={(e) => handleMenuTouchEnd(e, handleAddXp)}
          >
            Add XP
          </button>
          <button
            type="button"
            className="block w-full rounded-sm px-3 py-2.5 text-left text-sm hover:bg-accent hover:text-accent-foreground"
            onClick={handleAddInjury}
            onTouchStart={handleMenuTouchStart}
            onTouchEnd={(e) => handleMenuTouchEnd(e, handleAddInjury)}
          >
            {isSpyrer ? 'Add Rig Glitches' : 'Add Lasting Injuries'}
          </button>
          {hasLastingDamage && (
            <button
              type="button"
              className="block w-full rounded-sm px-3 py-2.5 text-left text-sm hover:bg-accent hover:text-accent-foreground"
              onClick={handleAddVehicleDamage}
              onTouchStart={handleMenuTouchStart}
              onTouchEnd={(e) => handleMenuTouchEnd(e, handleAddVehicleDamage)}
            >
              Add Lasting Damage
            </button>
          )}
          {isCaptured && (
            <button
              type="button"
              className="block w-full rounded-sm px-3 py-2.5 text-left text-sm hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-50"
              disabled={isLockedInTrade}
              title={isLockedInTrade ? fighterLockedInTradeNote : undefined}
              onClick={handleRescueFighter}
              onTouchStart={handleMenuTouchStart}
              onTouchEnd={(e) => handleMenuTouchEnd(e, handleRescueFighter)}
            >
              Rescue Fighter
            </button>
          )}
          {isKilled && (
            <button
              type="button"
              className="block w-full rounded-sm px-3 py-2.5 text-left text-sm hover:bg-accent hover:text-accent-foreground"
              onClick={handleResurrectFighter}
              onTouchStart={handleMenuTouchStart}
              onTouchEnd={(e) => handleMenuTouchEnd(e, handleResurrectFighter)}
            >
              Resurrect Fighter
            </button>
          )}
        </div>
      )}
    </div>
  );
}

