import { type RefObject, useCallback, useLayoutEffect } from 'react';

import { useReducedMotion } from 'framer-motion';

import { type CarrySnapshot, flyCarried, snapshotCarried } from 'components/flow/carry';
import { durations, releaseEffectWhenDone } from 'lib/animation';
import { isMobile } from 'lib/platform';

/**
 * A transaction opening out of its Activity row: the row's icon and amount move up into the detail page's hero while
 * the rest of the page fades in around them. Going back only fades the page away. Both sides mark the two with `data-carry`
 * and the transaction's id. A detail page opened any other way (a prompt, a receipt, a link) slides in as before.
 */

/** A receipt that took longer than this to load has nothing left to continue from: its page is already up. */
const ARRIVAL_TTL_MS = 600;

interface OpenedReceipt {
  txId: string;
  /** The row's icon and amount as drawn when it was tapped. */
  values: CarrySnapshot;
  at: number;
}

// One detail page is open over the list at a time.
let opened: OpenedReceipt | null = null;

/** Whether the detail page of `txId` was opened from its row, so it fades in around the flight. */
export const receiptOpenedFromRow = (txId: string): boolean =>
  opened !== null && opened.txId === txId && performance.now() - opened.at < ARRIVAL_TTL_MS;

/** The list's side: returns what a row calls as it opens its transaction. */
export function useReceiptRows(): (txId: string, row: HTMLElement) => void {
  const still = !!useReducedMotion() || !isMobile();
  return useCallback(
    (txId, row) => {
      opened = still ? null : { txId, values: snapshotCarried(row), at: performance.now() };
    },
    [still]
  );
}

/** The detail page's side: once its hero is drawn (`ready`), the row's values fly into it. */
export function useReceiptArrival(page: RefObject<HTMLElement>, txId: string, ready: boolean): void {
  useLayoutEffect(
    () => () => {
      if (opened?.txId === txId) opened = null;
    },
    [txId]
  );
  useLayoutEffect(() => {
    const root = page.current;
    if (!ready || !root || opened?.txId !== txId) return undefined;
    const receipt = opened;
    if (performance.now() - receipt.at < ARRIVAL_TTL_MS) {
      flyCarried(receipt.values, root);
      // The lines either side of the amount come in once it has landed between them, not under it on its way.
      for (const line of root.querySelectorAll<HTMLElement>('[data-carry-late]')) {
        const animation = line.animate?.([{ opacity: 0 }, { opacity: 1 }], {
          duration: durations.fast * 1000,
          delay: durations.normal * 1000,
          fill: 'backwards'
        });
        if (animation) releaseEffectWhenDone(animation);
      }
    }
    return () => {
      if (opened === receipt) opened = null;
    };
  }, [page, ready, txId]);
}
