import { type FC, useEffect, useState } from 'react';

import { subscribeToLiveQuery } from 'lib/dexie-live-query';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectBorrowMarkets } from 'lib/remote-config/values';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import type { BorrowLoanRecord } from './record';
import { allLoans } from './repo';
import { accountsToScan, canSignForBorrow, scanPlaceOf } from './scan-marks';

/** How often the wallet continues a running operation. */
export const BORROW_ADVANCE_MS = 5_000;
/** How often it looks for a forced sale. An open Borrow page reads more often. */
export const BORROW_LOOK_MS = 5 * 60_000;
/** The first scan for unknown loans leaves the start of the wallet to other work. */
export const BORROW_SCAN_DELAY_MS = 5_000;
/** Money can still come to the address of a loan for some time after its end. */
const CLOSED_LOOK_MS = 48 * 60 * 60_000;

const runs = ({ operation: op }: BorrowLoanRecord) =>
  op !== undefined && (op.status === 'running' || op.job !== undefined || op.executedAt !== undefined);

const needsLook = ({ phase, closedAt, lateTrips }: BorrowLoanRecord) =>
  phase !== 'closed' || lateTrips !== undefined || (closedAt !== undefined && Date.now() - closedAt < CLOSED_LOOK_MS);

/** Calls `run` now and then every `ms` while the wallet is on screen. */
function useTimer(run: (() => Promise<void>) | undefined, ms: number): void {
  useEffect(() => {
    if (run === undefined) return undefined;
    const tick = () => {
      if (!document.hidden) run().catch(error => console.warn('[borrow] The loan watcher failed', error));
    };
    tick();
    const timer = setInterval(tick, ms);
    return () => clearInterval(timer);
  }, [run, ms]);
}

async function advanceAll(): Promise<void> {
  const loans = (await allLoans()).filter(runs);
  if (loans.length === 0) return;
  const { advanceLoan } = await import('./engine');
  await Promise.all(loans.map(({ id }) => advanceLoan(id)));
}

async function lookAtAll(): Promise<void> {
  const loans = (await allLoans()).filter(needsLook);
  if (loans.length === 0) return;
  const { refreshBorrowLoans } = await import('./live');
  await refreshBorrowLoans(loans);
  const late = loans.filter(({ lateTrips }) => lateTrips !== undefined);
  if (late.length === 0) return;
  const { followLateTrips } = await import('./engine');
  await Promise.all(late.map(({ id }) => followLateTrips(id)));
}

/**
 * Scans for the loans that this device does not know, some time after the page is on screen. A scan that failed runs
 * again with backoff. When all scans are complete it reads the storage one time, with no request and no timer. Gives
 * the function that stops it.
 */
function startScans(accountIds: string[], places: string[]): () => void {
  let live = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const warn = (error: unknown) => console.warn('[borrow] The loan scan failed', error);
  const scanIn = (ms: number, failures: number) => {
    if (live) timer = setTimeout(() => scan(failures).catch(warn), ms);
  };
  const scan = async (failures: number) => {
    const [{ runBorrowScans }, { borrowBackoffMs }] = await Promise.all([import('./recovery'), import('./failures')]);
    const complete = await runBorrowScans(accountIds, () => live);
    if (!complete) scanIn(borrowBackoffMs(failures + 1), failures + 1);
  };
  accountsToScan(accountIds, places)
    .then(wanted => {
      if (wanted.length > 0) scanIn(BORROW_SCAN_DELAY_MS, 0);
    })
    .catch(warn);
  return () => {
    live = false;
    clearTimeout(timer);
  };
}

/**
 * Continues the operations of all loans, and looks for forced sales, from any open wallet page. It also scans each
 * account one time for loans that this device does not know. After that, a wallet with no loan pays for one database
 * query and one storage read: no request and no timer.
 */
export const BorrowWatcher: FC = () => {
  const ready = useWalletStore(store => store.status === WalletStatus.Ready);
  const ids = useWalletStore(({ accounts, seedPhraseStatus }) =>
    accounts
      .filter(account => canSignForBorrow(account, seedPhraseStatus === 'stored'))
      .map(({ publicKey }) => publicKey)
      .join()
  );
  const places = selectBorrowMarkets(useBridgeConfigSnapshot()).map(scanPlaceOf).join();
  const [work, setWork] = useState({ runs: false, looks: false });

  useEffect(() => {
    if (!ready) return undefined;
    return subscribeToLiveQuery(allLoans, {
      next: loans =>
        setWork(known => {
          const next = { runs: loans.some(runs), looks: loans.some(needsLook) };
          return next.runs === known.runs && next.looks === known.looks ? known : next;
        }),
      error: error => console.warn('[borrow] The loans cannot be read from the database', error)
    });
  }, [ready]);

  useEffect(() => {
    if (!ready || ids === '' || places === '') return undefined;
    return startScans(ids.split(','), places.split(','));
  }, [ready, ids, places]);

  useTimer(ready && work.runs ? advanceAll : undefined, BORROW_ADVANCE_MS);
  useTimer(ready && work.looks ? lookAtAll : undefined, BORROW_LOOK_MS);
  return null;
};
