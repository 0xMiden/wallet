import { useEffect, useMemo, useState } from 'react';

import { subscribeToLiveQuery } from 'lib/dexie-live-query';
import { type FailedNoteClaim, readFailedNoteClaims } from 'lib/miden/transaction/failed-claims';

const NO_FAILED_CLAIMS: ReadonlyMap<string, FailedNoteClaim> = new Map();

function sameClaim(left: FailedNoteClaim, right: FailedNoteClaim): boolean {
  return (
    left.noteId === right.noteId &&
    left.claimId === right.claimId &&
    left.error === right.error &&
    left.rawError === right.rawError &&
    left.failedAt === right.failedAt &&
    left.failureCount === right.failureCount &&
    left.nextAttemptAt === right.nextAttemptAt &&
    left.entryPoint === right.entryPoint
  );
}

/**
 * The next map of failed claims. An entry with equal content keeps its old object, and an equal map keeps its old
 * identity, so a consumer does not render again for each emission of the live query.
 */
export function mergeFailedNoteClaims(
  previous: ReadonlyMap<string, FailedNoteClaim>,
  next: ReadonlyMap<string, FailedNoteClaim>
): ReadonlyMap<string, FailedNoteClaim> {
  if (next.size === 0) return previous.size === 0 ? previous : NO_FAILED_CLAIMS;
  let changed = previous.size !== next.size;
  const merged = new Map<string, FailedNoteClaim>();
  for (const [noteId, claim] of next) {
    const old = previous.get(noteId);
    if (old !== undefined && sameClaim(old, claim)) merged.set(noteId, old);
    else {
      merged.set(noteId, claim);
      changed = true;
    }
  }
  return changed ? merged : previous;
}

/**
 * The failed claims of `noteIds` for `accountId` (`readFailedNoteClaims`), one entry for each note that has one. A
 * Dexie live query reads them, so a claim that fails or that runs again in any realm (the service worker, the
 * offscreen document, this page) updates the map. The map keeps its identity while its content stays the same.
 *
 * Time changes the result only through `holdsNotes`, at the end of a held claim's evidence window, and no consumer
 * needs that moment exactly. Thus the hook sets no timer: the next write to the table reads the clock again.
 */
export function useFailedNoteClaims(
  accountId: string | undefined,
  noteIds: readonly string[]
): ReadonlyMap<string, FailedNoteClaim> {
  // The ids as one sorted key, so a new array with the same notes does not start a new subscription.
  const idsKey = useMemo(() => [...new Set(noteIds)].sort().join(','), [noteIds]);
  const [state, setState] = useState<{ accountId: string; claims: ReadonlyMap<string, FailedNoteClaim> }>();

  useEffect(() => {
    if (accountId === undefined || idsKey === '') {
      setState(undefined);
      return;
    }
    const ids = idsKey.split(',');
    return subscribeToLiveQuery(() => readFailedNoteClaims(accountId, ids), {
      next: claims =>
        setState(previous => {
          // Entries of another account are never kept, so the first read of an account starts from empty.
          const base = previous?.accountId === accountId ? previous.claims : NO_FAILED_CLAIMS;
          const merged = mergeFailedNoteClaims(base, claims);
          return previous?.accountId === accountId && merged === previous.claims
            ? previous
            : { accountId, claims: merged };
        }),
      error: error => console.warn('[failed-claims] Could not read failed claims', error)
    });
  }, [accountId, idsKey]);

  // The map of a previous account is not shown while the read of this account runs. A change of the note list keeps
  // the map until the new read arrives, so a failed note does not leave a surface for one render.
  return state !== undefined && state.accountId === accountId ? state.claims : NO_FAILED_CLAIMS;
}
