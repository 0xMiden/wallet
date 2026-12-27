import { type RefObject, useCallback, useLayoutEffect, useRef } from 'react';

import { useReducedMotion } from 'framer-motion';

import { usePageActive } from 'app/layouts/page-active';
import { peekSwipeBackHandoff } from 'app/layouts/swipe-back-handoff';
import { type CarrySnapshot, flyCarried, snapshotCarried } from 'components/flow/carry';
import { durations } from 'lib/animation';
import { isMobile } from 'lib/platform';

/**
 * A transaction opening out of its Activity row: the row's icon and amount move up into the detail page's hero while
 * the rest of the page fades in around them, and Back carries them home. Both sides mark the two with `data-carry`
 * and the transaction's id. A detail page opened any other way (a prompt, a receipt, a link) slides in as before.
 */

/** A receipt that took longer than this to load has nothing left to continue from: its page is already up. */
const ARRIVAL_TTL_MS = 600;

interface OpenedReceipt {
  txId: string;
  rowKey: string;
  /** The row's icon and amount as drawn when it was tapped. */
  values: CarrySnapshot;
  at: number;
  page: HTMLElement | null;
}

// One detail page is open over the list at a time.
let opened: OpenedReceipt | null = null;

/** Whether the detail page of `txId` was opened from its row, so it fades in around the flight. */
export const receiptOpenedFromRow = (txId: string): boolean => opened?.txId === txId;

/** Goes back without the flight home, for a close that should only show the list again. */
export function skipReceiptReturn(): void {
  if (opened) opened.page = null;
}

/** The list's side: returns what a row calls as it opens its transaction, and brings the values back on return. */
export function useReceiptRows(list: RefObject<HTMLElement>): (txId: string, row: HTMLElement) => void {
  const still = !!useReducedMotion() || !isMobile();
  const active = usePageActive();
  const wasActive = useRef(active);

  useLayoutEffect(() => {
    const returned = active && !wasActive.current;
    wasActive.current = active;
    const root = list.current;
    // A swipe has already moved the page away under the finger.
    if (!returned || still || !root || !opened?.page?.isConnected || peekSwipeBackHandoff()) return;
    const { rowKey, page } = opened;
    const row = root.querySelector<HTMLElement>(`[data-entry-key="${CSS.escape(rowKey)}"]`);
    if (row) flyCarried(snapshotCarried(page), row);
  }, [active, list, still]);

  return useCallback(
    (txId, row) => {
      opened = still
        ? null
        : {
            txId,
            rowKey: row.dataset.entryKey ?? '',
            values: snapshotCarried(row),
            at: performance.now(),
            page: null
          };
    },
    [still]
  );
}

/** The detail page's side: once its hero is drawn (`ready`), the row's values fly into it. */
export function useReceiptArrival(page: RefObject<HTMLElement>, txId: string, ready: boolean): void {
  useLayoutEffect(() => {
    const root = page.current;
    if (!ready || !root || opened?.txId !== txId) return undefined;
    const receipt = opened;
    receipt.page = root;
    if (performance.now() - receipt.at < ARRIVAL_TTL_MS) {
      flyCarried(receipt.values, root);
      // The lines either side of the amount come in once it has landed between them, not under it on its way.
      for (const line of root.querySelectorAll<HTMLElement>('[data-carry-late]')) {
        line.animate?.([{ opacity: 0 }, { opacity: 1 }], {
          duration: durations.fast * 1000,
          delay: durations.normal * 1000,
          fill: 'backwards'
        });
      }
    }
    return () => {
      if (opened === receipt) opened = null;
    };
  }, [page, ready, txId]);
}
