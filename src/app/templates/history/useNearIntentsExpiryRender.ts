import { useEffect, useState } from 'react';

import type { IHistoryEntry } from './IHistoryEntry';
import { nextNearIntentsEntryExpiryAt } from './transactionUtils';

/** The longest delay that `setTimeout` keeps. A longer delay fires at once. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Draw the component again when the next NEAR Intents deposit of `entries` starts to show as expired. The badge and
 * the amount read the time when they draw, and no data change occurs at the deadline, so without this the row reads
 * Waiting for deposit until some other change draws it again. It keeps one timer for all the rows, not one each
 * second.
 */
export function useNearIntentsExpiryRender(entries: readonly IHistoryEntry[]): void {
  const [drawCount, setDrawCount] = useState(0);
  const nextExpiryAt = nextNearIntentsEntryExpiryAt(entries, Date.now());
  useEffect(() => {
    if (nextExpiryAt === undefined) return;
    const delay = Math.min(Math.max(nextExpiryAt - Date.now(), 0), MAX_TIMER_DELAY_MS);
    const timer = setTimeout(() => setDrawCount(count => count + 1), delay);
    return () => clearTimeout(timer);
    // `drawCount` arms the timer again when it fired before the deadline, with the same next expiry time.
  }, [nextExpiryAt, drawCount]);
}
