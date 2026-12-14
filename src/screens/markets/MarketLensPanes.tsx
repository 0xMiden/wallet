import React, { FC, memo, ReactNode, useLayoutEffect, useRef } from 'react';

import { useReducedMotion } from 'framer-motion';

import { PageActiveContext, usePageActive } from 'app/layouts/page-active';
import { cancelSpring, durations, playKeyframes } from 'lib/animation';
import type { MarketLensId } from 'lib/markets/types';
import { cn } from 'lib/ui/util';

export interface MarketLensPaneDescriptor {
  id: MarketLensId;
  active?: boolean;
  render: () => ReactNode;
}

interface PaneProps {
  id: MarketLensId;
  active: boolean;
  inert: boolean;
  node: ReactNode;
}

const LensPane = memo(function LensPane({ id, active, inert, node }: PaneProps) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (inert) el.setAttribute('inert', '');
    else el.removeAttribute('inert');
  }, [inert]);

  return (
    <div ref={ref} data-markets-pane={id} className="min-h-0 flex-1 overflow-y-auto">
      <PageActiveContext.Provider value={active}>{node}</PageActiveContext.Provider>
    </div>
  );
});

function hidePane(el: HTMLElement) {
  cancelSpring(el);
  el.style.display = 'none';
  el.style.visibility = 'hidden';
  el.style.setProperty('content-visibility', 'hidden');
  for (const prop of ['opacity', 'transform', 'pointer-events']) el.style.removeProperty(prop);
}

function showPane(el: HTMLElement) {
  cancelSpring(el);
  el.style.display = '';
  el.style.removeProperty('visibility');
  el.style.removeProperty('content-visibility');
  el.style.opacity = '1';
  el.style.removeProperty('transform');
  el.style.removeProperty('pointer-events');
}

/**
 * Retains visited Market lens panes mounted (preserving scroll + Perps/Predictions WebSocket state)
 * while pausing inactive background polling via `PageActiveContext` and playing a compositor cross-fade.
 */
export const MarketLensPanes: FC<{
  panes: readonly MarketLensPaneDescriptor[];
  activeLens: MarketLensId;
  searchActive: boolean;
  scrollResetCount?: number;
  className?: string;
}> = ({ panes, activeLens, searchActive, scrollResetCount = 0, className }) => {
  const parentActive = usePageActive();
  const reduceMotion = useReducedMotion();
  const visitedRef = useRef(new Set<MarketLensId>(searchActive ? [] : [activeLens]));
  const renderedRef = useRef<Partial<Record<MarketLensId, ReactNode>>>({});
  const containerRef = useRef<HTMLDivElement>(null);
  const hasInitializedRef = useRef(false);
  const prevLensRef = useRef<MarketLensId>(activeLens);
  const prevSearchActiveRef = useRef<boolean>(searchActive);
  const mountedPanesRef = useRef<Set<MarketLensId>>(new Set());
  const scrollTopsRef = useRef<Partial<Record<MarketLensId, number>>>({});
  const scrollResetValueRef = useRef(scrollResetCount);

  const validIds = new Set(panes.map(p => p.id));
  for (const staleId of Array.from(visitedRef.current)) {
    if (!validIds.has(staleId)) {
      visitedRef.current.delete(staleId);
      delete renderedRef.current[staleId];
      delete scrollTopsRef.current[staleId];
    }
  }

  if (!searchActive) {
    visitedRef.current.add(activeLens);
  }
  for (const pane of panes) {
    const shouldRefreshActive = pane.id === activeLens && !searchActive;
    if (visitedRef.current.has(pane.id) && (shouldRefreshActive || !(pane.id in renderedRef.current))) {
      renderedRef.current[pane.id] = pane.render();
    }
  }

  const paneIdsKey = panes.map(p => p.id).join(',');

  useLayoutEffect(() => {
    const resetScroll = scrollResetValueRef.current !== scrollResetCount;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement) {
      const focusedPane = focused.closest('[data-markets-pane]');
      if (focusedPane && focusedPane.getAttribute('data-markets-pane') !== activeLens) {
        focused.blur();
      }
    }

    const container = containerRef.current;
    if (!container) return;
    const elements = Array.from(container.querySelectorAll<HTMLElement>(':scope > [data-markets-pane]'));
    const previousLens = prevLensRef.current;
    const previousSearchActive = prevSearchActiveRef.current;
    const lensChanged = previousLens !== activeLens;
    const searchChanged = previousSearchActive !== searchActive;
    const shouldSyncVisibility = !hasInitializedRef.current || lensChanged || searchChanged || resetScroll;

    const currentMounted = new Set<MarketLensId>();
    const newlyMountedElements: HTMLElement[] = [];
    for (const el of elements) {
      const paneId = el.getAttribute('data-markets-pane') as MarketLensId | null;
      if (paneId) {
        currentMounted.add(paneId);
        if (!mountedPanesRef.current.has(paneId)) {
          newlyMountedElements.push(el);
        }
      }
    }

    const getScrollContainer = (el: HTMLElement): HTMLElement =>
      el.scrollHeight > el.clientHeight + 1 ? el : (el.parentElement?.closest<HTMLElement>('.overflow-y-auto') ?? el);

    if (shouldSyncVisibility) {
      // Clear container display before measuring/restoring scrollTop so hidden ancestor rules do not zero or drop it.
      container.style.display = '';

      // Pass 1: save scroll positions and hide inactive panes before restoring the active pane's scrollTop
      // (when Desktop Command shares an ancestor .overflow-y-auto scroller, writing active before reading inactive clobbers it).
      for (const el of elements) {
        const paneId = el.getAttribute('data-markets-pane') as MarketLensId | null;
        if (paneId === activeLens && !searchActive) continue;
        if (paneId && el.style.display !== 'none') {
          scrollTopsRef.current[paneId] = getScrollContainer(el).scrollTop;
        }
        hidePane(el);
      }

      container.style.display = searchActive ? 'none' : '';
      if (resetScroll && !searchActive) scrollTopsRef.current[activeLens] = 0;

      // Pass 2: show the active pane and restore its scroll position.
      for (const el of elements) {
        const paneId = el.getAttribute('data-markets-pane') as MarketLensId | null;
        if (paneId !== activeLens || searchActive) continue;
        showPane(el);
        if (paneId) {
          getScrollContainer(el).scrollTop = scrollTopsRef.current[paneId] ?? 0;
        }
        if (!reduceMotion && lensChanged) {
          playKeyframes(
            el,
            [
              { opacity: 0.72, transform: 'translate3d(0, 4px, 0)' },
              { opacity: 1, transform: 'translate3d(0, 0, 0)' }
            ],
            Math.round(durations.fast * 1000),
            { opacity: 1, transform: 'none' }
          );
        }
      }
    } else if (newlyMountedElements.length > 0) {
      for (const el of newlyMountedElements) {
        const paneId = el.getAttribute('data-markets-pane') as MarketLensId | null;
        if (paneId === activeLens && !searchActive) {
          showPane(el);
          if (paneId) {
            getScrollContainer(el).scrollTop = scrollTopsRef.current[paneId] ?? 0;
          }
        } else {
          hidePane(el);
        }
      }
    }

    hasInitializedRef.current = true;
    prevLensRef.current = activeLens;
    prevSearchActiveRef.current = searchActive;
    mountedPanesRef.current = currentMounted;
    scrollResetValueRef.current = scrollResetCount;
  }, [activeLens, paneIdsKey, reduceMotion, scrollResetCount, searchActive]);

  return (
    <div ref={containerRef} className={cn('relative flex min-h-0 flex-1 flex-col', className)}>
      {panes.map(pane => {
        if (!visitedRef.current.has(pane.id)) return null;
        const isCurrent = pane.id === activeLens && !searchActive;
        return (
          <LensPane
            key={pane.id}
            id={pane.id}
            active={Boolean(isCurrent && parentActive && (pane.active ?? true))}
            inert={!isCurrent}
            node={renderedRef.current[pane.id]}
          />
        );
      })}
    </div>
  );
};
