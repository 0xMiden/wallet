import { useEffect, useRef, useState } from 'react';

import { subscribeToLiveQuery } from 'lib/dexie-live-query';
import { canShowDepositClaimFailure, readDepositClaimFailure } from 'lib/miden/activity/bridge-in-claim';
import type { ITransaction } from 'lib/miden/db/types';
import type { FailedNoteClaim } from 'lib/miden/transaction/failed-claims';
import { getNativeAssetId } from 'lib/miden-chain/native-asset';

/** The interval of the re-read that a clock change alone needs (a note hold that ends, a next attempt that passes). */
const REREAD_MS = 60_000;

/**
 * Live failed claim of a deposit's minted note (`lib/miden/activity/bridge-in-claim`). The deposit row's own
 * subscription sees only the deposit, so a claim that the queue retries, or another claim that takes the note, would
 * leave a stale failure on screen. `liveQuery` reads again when a row that the read touched changes.
 *
 * It returns the failure, null when there is none, and undefined while the first read of a deposit that can show one
 * has not landed. A row that cannot show a failed claim reads null at once and reads nothing.
 *
 * The subscription is keyed on the deposit's id, phase and status, not on the row object: the row subscription gives a
 * new object on each write to the deposit.
 */
export function useDepositClaimFailure(deposit: ITransaction | undefined): FailedNoteClaim | null | undefined {
  const eligible = deposit !== undefined && canShowDepositClaimFailure(deposit);
  const depositRef = useRef(deposit);
  depositRef.current = deposit;
  const depositId = eligible ? deposit.id : undefined;
  const phase = eligible ? deposit.extraInputs?.phase : undefined;
  const status = eligible ? deposit.status : undefined;
  const key = depositId === undefined ? undefined : `${depositId}|${phase}|${status}`;
  // The value is kept with the key it was read for, so a value of another deposit or phase never shows.
  const [read, setRead] = useState<{ key: string; failure: FailedNoteClaim | null } | null>(null);

  useEffect(() => {
    if (depositId === undefined || key === undefined) return undefined;
    let alive = true;
    let pushCount = 0;
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const land = (failure: FailedNoteClaim | null) => setRead({ key, failure });
    // A failed first read reads as no failure, so the screen does not wait on it. A later read can still land.
    const onError = (error: unknown) => {
      console.warn('[deposit] could not read the claim of the deposit note', error);
      if (alive && pushCount === 0) land(null);
    };

    // The native asset is read before the query, so the query makes only Dexie reads.
    getNativeAssetId().then(nativeAssetId => {
      if (!alive) return;
      const readFailure = async (): Promise<FailedNoteClaim | null> => {
        const current = depositRef.current;
        if (current === undefined || current.id !== depositId) return null;
        return (await readDepositClaimFailure(current, nativeAssetId)) ?? null;
      };
      unsubscribe = subscribeToLiveQuery(readFailure, {
        next: value => {
          if (!alive) return;
          pushCount++;
          land(value);
        },
        error: onError
      });
      // A read on a slow clock: time alone can end a note hold, which no write announces. A read never lands over a
      // push that came after it started, since the push saw the newer write.
      timer = setInterval(() => {
        const pushesAtStart = pushCount;
        readFailure().then(value => {
          if (alive && pushesAtStart === pushCount) land(value);
        }, onError);
      }, REREAD_MS);
    }, onError);

    return () => {
      alive = false;
      clearInterval(timer);
      unsubscribe?.();
    };
  }, [depositId, key]);

  if (key === undefined) return null;
  return read?.key === key ? read.failure : undefined;
}
