import React, { memo, RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { HISTORY_PAGE_SIZE } from 'app/defaults';
import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import { usePageActive } from 'app/layouts/page-active';
import {
  cancelTransactionById,
  ClaimEvidenceLookup,
  getUncompletedTransactions,
  isCancellableTransaction,
  isUserCancelledTransaction,
  supersededFailedConsumeIds,
  suppressedLinkedConsumeIds,
  USER_CANCELLED_TRANSACTION_REASON
} from 'lib/miden/activity';
import {
  formatTransactionStatus,
  IBridgedReceiveExtraInputs,
  IBridgedSendExtraInputs,
  IBridgeInInfo,
  IEarnDepositExtraInputs,
  IEarnWithdrawExtraInputs,
  ITransaction,
  ITransactionStatus,
  ISwitchGuardianExtraInputs,
  nearIntentsSendTrackingOf
} from 'lib/miden/db/types';
import { rotationVerdict } from 'lib/miden/guardian/rotation-verdict';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { getTokenMetadata } from 'lib/miden/metadata/utils';
import { formatMidenName } from 'lib/miden/name/encoding';
import * as Repo from 'lib/miden/repo';
import { getPaybackClaimStates, samePaybackClaimStuck, stuckPaybackClaim } from 'lib/miden/swap/payback-claim';
import {
  compareCompletedHistory,
  comparePageHistory,
  getCompletedTransactionsPage,
  historyCursorOf,
  readLinkedSwapOrderRows,
  type CompletedHistoryCursor
} from 'lib/miden/transaction/get';
import { readsAsNotConfirmed } from 'lib/miden/transaction/submission-feedback';
import { displayTransactionError } from 'lib/miden/transaction/uncertain-burn';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { formatAmount } from 'lib/shared/format';
import { useRetryableSWR } from 'lib/swr';
import { useLastData } from 'lib/swr/last-data';
import useSafeState from 'lib/ui/useSafeState';

import {
  activityCategoryOf,
  type ActivityCounterpartyName,
  activityDappCounterpartyName,
  isPendingActivityEntry
} from './activityGroups';
import { guardianHistoryIcon, historyEntryActionTitle } from './guardianHistoryLabels';
import HistoryView from './HistoryView';
import {
  HistoryEntryType,
  IHistoryEntry,
  midenNameActivityOf,
  midenNameLabelOf,
  reconcileMidenNameActivity
} from './IHistoryEntry';
import type { PendingActivityItem } from './PendingActivityCard';
import { resolveSwapHistoryProgress } from './resolveSwapHistoryProgress';
import {
  earnWithdrawAmountFields,
  historySecondaryAddressOf,
  isUnconfirmedEpochReceive,
  labelHistoryEntry,
  loadedActivityOneClickTracking,
  resolveConsumeExtraAmounts,
  resolveSwapHistoryFields,
  swapSettlementOf
} from './transactionUtils';

type HistoryProps = {
  address: string;
  programId?: string | null;
  numItems?: number;
  scrollParentRef?: RefObject<HTMLDivElement>;
  className?: string;
  fullHistory?: boolean;
  centerEmptyState?: boolean;
  /** Passed to `HistoryView`: a filter's own empty state. */
  emptyState?: React.ReactNode;
  /**
   * `row`: one outlined card of rows, each with its own date, for the short list under a section heading
   * of its own (Token Detail).
   */
  dateStyle?: 'header' | 'row';
  /** The claims a card stands for; the consume row each would repeat is hidden. */
  pendingItems?: PendingActivityItem[];
  /** The cards drawn in the timeline, when fewer than `pendingItems` (a search); defaults to `pendingItems`. */
  drawnPendingItems?: PendingActivityItem[];
  renderPendingItem?: (item: PendingActivityItem) => React.ReactNode;
  tokenId?: string;
  searchQuery?: string;
  filter?: ActivityFilter;
  /**
   * Fired once the reads the current filter needs have answered (the in-flight read alone under Pending), i.e. when
   * the list stops being a spinner, and the host's extra hold `deferInitialLoad` is clear; never while the page is
   * off screen. The hosting screen reports "the user can see their activity" from this; the loading state lives
   * here, so nothing above can derive it.
   */
  onInitialLoad?: () => void;
  /** The host's extra hold on `onInitialLoad`. The report waits while it is set and runs again when it clears. */
  deferInitialLoad?: boolean;
  onLoadingChange?: (loading: boolean) => void;
  externalLoading?: boolean;
  /** Set by a host that draws its own loading bar over the list, so the list draws no spinner of its own. */
  hideLoadingSpinner?: boolean;
  /** Narrows the list further after the search and the filter. */
  predicate?: (entry: IHistoryEntry) => boolean;
  /** Narrows a complete batch after the predicate, including when it is empty. */
  filterEntries?: (entries: readonly IHistoryEntry[]) => IHistoryEntry[];
  counterpartyNameOf?: ActivityCounterpartyName;
  /**
   * Renders something other than the date-grouped timeline over the SAME loaded entries, with the
   * paging this component owns. The Groups view uses it; everything else gets `HistoryView`.
   */
  renderEntries?: (view: HistoryEntriesView) => React.ReactNode;
};

/** What `renderEntries` is handed: the loaded entries plus the paging state that produced them. */
export interface HistoryEntriesView {
  entries: IHistoryEntry[];
  initialLoading: boolean;
  /** A read the current filter needs failed. */
  loadError: boolean;
  /** Re-runs whichever read is running. */
  onRetry: () => void;
  /**
   * False once the history is exhausted, and also while the settled read is not running (off screen, or under
   * Pending), so it is final only for a page on screen off Pending. The Groups view passes this through.
   */
  hasMore: boolean;
  loadMore: (page: number) => Promise<void>;
}

/** Whether an activity row answers a search; `query` is already lowercased. */
export function historyEntryMatchesSearch(
  entry: IHistoryEntry,
  query: string,
  t: (key: string) => string,
  counterpartyNameOf?: ActivityCounterpartyName
): boolean {
  return Boolean(
    historyEntryActionTitle(entry, t).toLowerCase().includes(query) ||
    entry.token?.toLowerCase().includes(query) ||
    // A swap row shows the asset it asks for as well as the one it gives.
    entry.requestedToken?.toLowerCase().includes(query) ||
    // A batch claim displays its secondary assets on the row, so searching
    // for one has to find it, or typing a symbol the user can see hides
    // the very row showing it.
    entry.extraAmounts?.some(extra => extra.token.toLowerCase().includes(query)) ||
    entry.secondaryAddress?.toLowerCase().includes(query) ||
    activityDappCounterpartyName(entry, counterpartyNameOf)?.toLowerCase().includes(query) ||
    entry.recipientName?.toLowerCase().includes(query) ||
    // The row title shows the full name ("alice.miden"), so search for it too.
    (entry.midenNameLabel !== undefined && formatMidenName(entry.midenNameLabel).includes(query))
  );
}

// The chips above the activity list. `pending` shows the notes that wait for a
// claim and the wallet's own transactions still in flight, so it removes every
// settled history row. Each other chip but `all` is an `ActivityCategory`.
export type ActivityFilter = 'all' | 'pending' | 'transfer' | 'swap' | 'earn' | 'others' | 'arcade';

/** Whether a row shows under a filter chip. */
function matchesActivityFilter(filter: ActivityFilter, entry: IHistoryEntry): boolean {
  switch (filter) {
    case 'all':
    case 'arcade':
      return true;
    // Only rows still in flight; the settled rows kept for this key (and paged ones) stay out.
    case 'pending':
      return isPendingActivityEntry(entry);
    case 'transfer':
    case 'swap':
    case 'earn':
    case 'others':
      return activityCategoryOf(entry) === filter;
  }
}

type HistoryEntriesPage = {
  entries: IHistoryEntry[];
  /** Ids from the store page, before linked-consume suppression. */
  rawIds: readonly string[];
  rawCount: number;
  hasMore: boolean;
  nextCursor: CompletedHistoryCursor | null;
};

type ScopedEntries = {
  key: string;
  entries: IHistoryEntry[];
  /** Raw ids of pages already merged below the head. The head's ids stay on that page. */
  rawIds: ReadonlySet<string>;
  cursor: CompletedHistoryCursor | null;
  cursorInitialized: boolean;
  hasMore: boolean;
};

const NO_SCOPED_ENTRIES: ScopedEntries = {
  key: '',
  entries: [],
  rawIds: new Set(),
  cursor: null,
  cursorInitialized: false,
  hasMore: true
};

type HistoryGap = {
  /** Raw ids that already formed a contiguous history when the gap opened. Backfill pages do not join it. */
  boundary: ReadonlySet<string>;
  latestCursor: CompletedHistoryCursor;
  activeCursors: CompletedHistoryCursor[];
  blockedCursor: CompletedHistoryCursor | null;
};

const rawTransactionIds = (transactions: readonly { id?: string }[]): string[] => {
  const ids: string[] = [];
  for (const tx of transactions) {
    if (typeof tx.id === 'string') ids.push(tx.id);
  }
  return ids;
};

const sharesRawId = (ids: readonly string[], known: ReadonlySet<string>): boolean => {
  for (const id of ids) {
    if (known.has(id)) return true;
  }
  return false;
};

const unionRawIds = (current: ReadonlySet<string>, more: readonly string[]): ReadonlySet<string> => {
  let next: Set<string> | undefined;
  for (const id of more) {
    if ((next ?? current).has(id)) continue;
    next ??= new Set(current);
    next.add(id);
  }
  return next ?? current;
};

const sameHistoryCursor = (left: CompletedHistoryCursor, right: CompletedHistoryCursor): boolean =>
  left.effectiveTimestamp === right.effectiveTimestamp &&
  left.transactionId === right.transactionId &&
  left.status === right.status &&
  left.initiatedAt === right.initiatedAt;

const completeHistoryOrder = (
  order: CompletedHistoryCursor | undefined
): order is CompletedHistoryCursor & { status: ITransactionStatus; initiatedAt: number } =>
  order?.status !== undefined && order.initiatedAt !== undefined;

const isOlderThanCursor = (entry: IHistoryEntry, cursor: CompletedHistoryCursor): boolean => {
  if (entry.historyOrder) {
    return comparePageHistory(entry.historyOrder, cursor) < 0;
  }
  return (
    entry.timestamp < cursor.effectiveTimestamp ||
    (entry.timestamp === cursor.effectiveTimestamp && entry.txId !== undefined && entry.txId < cursor.transactionId)
  );
};

const NO_NOTES: ReadonlySet<string> = new Set();

const History = memo<HistoryProps>(
  ({
    address,
    className,
    numItems,
    scrollParentRef,
    fullHistory,
    centerEmptyState,
    emptyState,
    dateStyle,
    tokenId,
    searchQuery,
    filter,
    onInitialLoad,
    predicate,
    filterEntries,
    counterpartyNameOf,
    renderEntries,
    pendingItems,
    drawnPendingItems,
    renderPendingItem,
    onLoadingChange,
    externalLoading = false,
    deferInitialLoad = false,
    hideLoadingSpinner = false
  }) => {
    const { t } = useTranslation();
    const safeStateKey = useMemo(() => ['history', address, tokenId].join('_'), [address, tokenId]);
    const onScreen = usePageActive();
    const readingCompleted = onScreen && filter !== 'pending';
    const readingCompletedRef = useRef(readingCompleted);
    readingCompletedRef.current = readingCompleted;
    const [isLoading, setIsLoading] = useState(false);
    // Rows and their raw continuation cursor share a scope. Reset them during
    // layout so a page from the previous account or token cannot be rendered.
    // Plain state: `useSafeState` drops a write made before its mount effect, and on a warm cache (Home reads the
    // same key) the layout effect below records the only head page there will be in this list's first commit.
    const [scopedRest, setScopedRest] = useState<ScopedEntries>(NO_SCOPED_ENTRIES);
    const scopedRestRef = useRef(scopedRest);
    scopedRestRef.current = scopedRest;
    const activeRest = scopedRest.key === safeStateKey ? scopedRest : { ...NO_SCOPED_ENTRIES, key: safeStateKey };
    const restEntries = activeRest.entries;
    const hasMore = activeRest.hasMore;

    // A layout effect invalidates page requests before paint when the account
    // or token changes. The counter rejects an A → B → A round trip too.
    const scopeRef = useRef(0);
    const settledWorkGen = useRef(0);
    const loadedRowsRefreshGen = useRef(0);
    // Set when a refresh does not meet the loaded raw ids. Backfill pages must not replace `boundary`.
    const historyGapRef = useRef<HistoryGap | null>(null);
    const latestPageRef = useRef<{ key: string; page: HistoryEntriesPage } | null>(null);
    const startGapFill = (gap: HistoryGap, cursor: CompletedHistoryCursor) => {
      if (!readingCompletedRef.current || gap.activeCursors.length > 0) return;
      if (gap.blockedCursor && sameHistoryCursor(gap.blockedCursor, cursor)) return;
      gap.activeCursors.push(cursor);
      const scope = scopeRef.current;
      const work = settledWorkGen.current;
      void fillHistoryGap(
        address,
        tokenId,
        cursor,
        gap.boundary,
        safeStateKey,
        () =>
          readingCompletedRef.current &&
          historyGapRef.current === gap &&
          scopeRef.current === scope &&
          settledWorkGen.current === work &&
          sameHistoryCursor(gap.latestCursor, cursor),
        setScopedRest,
        outcome => {
          gap.activeCursors = gap.activeCursors.filter(active => !sameHistoryCursor(active, cursor));
          if (historyGapRef.current !== gap) return;
          if (!sameHistoryCursor(gap.latestCursor, cursor)) {
            startGapFill(gap, gap.latestCursor);
            return;
          }
          if (outcome === 'finished') historyGapRef.current = null;
          if (outcome === 'stalled') gap.blockedCursor = cursor;
        }
      );
    };
    useLayoutEffect(() => {
      scopeRef.current += 1;
      loadedRowsRefreshGen.current += 1;
      historyGapRef.current = null;
      setIsLoading(false);
    }, [safeStateKey]);

    useLayoutEffect(() => {
      if (!readingCompleted) {
        settledWorkGen.current += 1;
        historyGapRef.current = null;
        setIsLoading(false);
      }
      return () => {
        settledWorkGen.current += 1;
        historyGapRef.current = null;
      };
    }, [readingCompleted]);

    // A retained page off screen is not read, so neither transaction read runs there. The Pending filter shows
    // transfer cards and in-flight transactions only, so the settled-history read (and its paging) stops under it
    // while the in-flight read keeps running.
    const readingPending = onScreen;

    // A read that is not running holds a null key rather than a paused one: another History on the same account
    // (the Activity tab kept under a pushed group page) shares these keys, and SWR sends a key's refreshes (Retry,
    // the cancel refresh, its error retry) to the first hook subscribed to it, so a paused subscriber would swallow
    // them. A key that comes back is read again through `revalidateIfStale` (deduped inside the 3 s window), or
    // `revalidateOnMount` the first time a hook runs it. No `keepPreviousData`: both keys carry the address and token,
    // so it would show another account's (or token's) rows while this one loads.
    const completedKey = [`latest-transactions`, address, tokenId];
    const pendingKey = [`latest-pending-transactions`, address, tokenId];
    const {
      data: liveTransactions,
      error: latestError,
      mutate: mutateLatest
    } = useRetryableSWR(
      readingCompleted ? completedKey : null,
      // The head page refresh also refreshes swaps already loaded on older pages below.
      async () => fetchTransactionsAsHistoryEntries(address, undefined, tokenId, true),
      {
        revalidateOnMount: true,
        revalidateIfStale: true,
        refreshInterval: 10_000,
        dedupingInterval: 3_000,
        // SWR keeps a deeply equal head and still calls this. The layout effect on `latestHistoryPage`
        // is not a refresh: it only initializes the cursor, records the page, and merges the displaced one.
        onSuccess: page => {
          if (!readingCompletedRef.current) return;
          const generation = ++loadedRowsRefreshGen.current;
          const loaded = scopedRestRef.current.key === safeStateKey ? scopedRestRef.current : NO_SCOPED_ENTRIES;
          const olderSwapIds = loaded.cursorInitialized ? loadedSwapTxIds(loaded.entries) : [];
          const olderMutableIds = loaded.cursorInitialized ? loadedMutableActivityTxIds(loaded.entries) : [];
          const olderRegistrationIds = loaded.cursorInitialized
            ? loaded.entries.flatMap(entry =>
                entry.txType === 'register-name' && entry.txId !== undefined ? [entry.txId] : []
              )
            : [];
          const scope = scopeRef.current;
          const work = settledWorkGen.current;
          const key = safeStateKey;
          if (olderSwapIds.length > 0) {
            const olderSwapIdSet = new Set(olderSwapIds);
            void readLoadedSwapSettlement(olderSwapIds).then(fresh => {
              if (
                fresh === null ||
                generation !== loadedRowsRefreshGen.current ||
                scopeRef.current !== scope ||
                settledWorkGen.current !== work
              ) {
                return;
              }
              setScopedRest(state => patchLoadedSwapSettlement(state, key, olderSwapIdSet, fresh));
            });
          }
          if (olderMutableIds.length > 0 || olderRegistrationIds.length > 0) {
            const olderMutableIdSet = new Set(olderMutableIds);
            const olderRegistrationIdSet = new Set(olderRegistrationIds);
            const refreshIds = [...new Set([...olderMutableIds, ...olderRegistrationIds])];
            void readLoadedActivityStatus(refreshIds).then(fresh => {
              if (
                fresh === null ||
                generation !== loadedRowsRefreshGen.current ||
                scopeRef.current !== scope ||
                settledWorkGen.current !== work
              ) {
                return;
              }
              setScopedRest(state =>
                patchLoadedActivityStatus(state, key, olderMutableIdSet, fresh, olderRegistrationIdSet)
              );
            });
          }
          if (!loaded.cursorInitialized) return;
          const previous = latestPageRef.current;
          if (previous?.key !== key) return;
          const gap = historyGapRef.current;
          if (gap) {
            if (sharesRawId(page.rawIds, gap.boundary) || page.nextCursor == null) {
              historyGapRef.current = null;
              return;
            }
            if (!sameHistoryCursor(page.nextCursor, gap.latestCursor)) {
              gap.latestCursor = page.nextCursor;
              gap.blockedCursor = null;
            }
            startGapFill(gap, page.nextCursor);
            return;
          }
          const previousIds = new Set(previous.page.rawIds);
          if (sharesRawId(page.rawIds, previousIds) || page.nextCursor == null) return;
          for (const id of loaded.rawIds) previousIds.add(id);
          const boundary = previousIds;
          const nextGap: HistoryGap = {
            boundary,
            latestCursor: page.nextCursor,
            activeCursors: [],
            blockedCursor: null
          };
          historyGapRef.current = nextGap;
          startGapFill(nextGap, page.nextCursor);
        }
      }
    );
    const latestHistoryPage = useLastData(completedKey, readingCompleted, liveTransactions);
    useLayoutEffect(() => {
      if (latestHistoryPage === undefined) return;
      const previous = latestPageRef.current;
      latestPageRef.current = { key: safeStateKey, page: latestHistoryPage };
      setScopedRest(currentState => {
        const current = currentState.key === safeStateKey ? currentState : { ...NO_SCOPED_ENTRIES, key: safeStateKey };
        if (!current.cursorInitialized) {
          return {
            ...current,
            cursor: latestHistoryPage.nextCursor,
            cursorInitialized: true,
            hasMore: latestHistoryPage.hasMore
          };
        }
        if (previous?.key !== safeStateKey) return current;
        const displaced = latestHistoryPage.nextCursor
          ? previous.page.entries.filter(entry => isOlderThanCursor(entry, latestHistoryPage.nextCursor!))
          : previous.page.entries;
        // Recording the page does not move a frozen gap boundary or cancel its walk.
        return {
          ...current,
          entries: mergeAndSort(current.entries, displaced),
          rawIds: unionRawIds(current.rawIds, previous.page.rawIds)
        };
      });
    }, [latestHistoryPage, safeStateKey, setScopedRest]);

    const {
      data: livePendingTransactions,
      error: pendingError,
      mutate: mutateTx
    } = useRetryableSWR(
      readingPending ? pendingKey : null,
      async () => fetchPendingTransactionsAsHistoryEntries(address, tokenId),
      {
        revalidateOnMount: true,
        revalidateIfStale: true,
        refreshInterval: 5_000,
        dedupingInterval: 3_000
      }
    );
    const latestPendingTransactions = useLastData(pendingKey, readingPending, livePendingTransactions);

    // A read the list needs is loading while it holds no data (live, or kept for this key) and no error: the
    // settled read unless Pending, the in-flight read always. So a page mounted off screen stays loading, and reports
    // no initial load, until it is on screen and its reads have answered. The spinner reads `initialLoading`. The
    // report reads `initialLoading` and the host's extra hold `deferInitialLoad`.
    const transactionsLoading = latestHistoryPage === undefined && !latestError;
    const pendingLoading = latestPendingTransactions === undefined && !pendingError;
    const initialLoading = filter === 'pending' ? pendingLoading : transactionsLoading || pendingLoading;
    // The list is the reads that run together, so either failing is a failed load; Retry re-runs whichever runs.
    // Under Pending the settled read holds a null key, so it holds no error either.
    const loadError = Boolean(latestError || pendingError);
    const historyLoading = onScreen && (initialLoading || isLoading);
    useEffect(() => {
      onLoadingChange?.(historyLoading);
    }, [historyLoading, onLoadingChange]);
    useEffect(() => () => onLoadingChange?.(false), [onLoadingChange]);
    useEffect(() => {
      if (!onScreen || initialLoading || deferInitialLoad) return;
      onInitialLoad?.();
    }, [onScreen, initialLoading, deferInitialLoad, onInitialLoad]);

    const pendingTransactions = useMemo(
      () =>
        latestPendingTransactions?.map(tx => {
          // A structural op already in flight gets no Cancel — see
          // `isCancellableTransaction`. The pending list is Queued +
          // GeneratingTransaction, so this is the only place the distinction can
          // be made before the affordance is attached.
          if (!isCancellableTransaction({ status: tx.status, type: tx.txType })) return tx;
          tx.cancel = async () => {
            if (tx.txId) {
              await cancelTransactionById(tx.txId, USER_CANCELLED_TRANSACTION_REASON);
              mutateTx();
            }
          };
          return tx;
        }) || [],
      [latestPendingTransactions, mutateTx]
    );

    // Labelled here, over the paged rows too, so every row and the search below follow a config publish.
    const bridgeConfig = useBridgeConfigSnapshot({ load: false });
    // The rows read the id during render (`isFaucetRequest`), which is false while it is unknown, and
    // they are memoized on the entry object, so discovery must recompute `allEntries` to relabel them.
    const nativeFaucetId = useNativeFeeFaucetId();
    // Don't sort the pending transactions, earliest should come first as they are processed first.
    // No network hides a row here: a Mainnet consume of the native asset sent by its faucet is a
    // bridge-in, since the USDCx faucet mints every bridged-in note, not a faucet drip.
    const allEntries = useMemo(() => {
      const pendingTxIds = new Set(pendingTransactions.flatMap(entry => (entry.txId ? [entry.txId] : [])));
      return pendingTransactions
        .concat(
          mergeAndSort(latestHistoryPage?.entries ?? [], restEntries).filter(
            entry => !entry.txId || !pendingTxIds.has(entry.txId)
          )
        )
        .map(entry => labelHistoryEntry(bridgeConfig, entry));
      // `nativeFaucetId` is a trigger only: the labelled entries are new objects once it changes.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [bridgeConfig, latestHistoryPage, restEntries, pendingTransactions, nativeFaucetId]);

    const loadMore = async (_page: number) => {
      if (!readingCompletedRef.current) return;
      // already loading, don't make duplicate calls
      if (isLoading) {
        return;
      }
      const current = scopedRest.key === safeStateKey ? scopedRest : NO_SCOPED_ENTRIES;
      if (!current.cursorInitialized || !current.hasMore || current.cursor === null) return;
      setIsLoading(true);
      const scope = scopeRef.current;
      const work = settledWorkGen.current;
      const key = safeStateKey;
      const cursor = current.cursor;
      try {
        const olderPage = await fetchTransactionsAsHistoryEntries(address, cursor, tokenId);
        // Answer for a scope the user has since left: its rows are another
        // account's history.
        if (!readingCompletedRef.current || scopeRef.current !== scope || settledWorkGen.current !== work) {
          return;
        }
        // Merge against the stored rows, not this render's: a closure from the first render after a switch
        // still holds the old scope's.
        setScopedRest(previous => {
          const currentRest = previous.key === key ? previous : { ...NO_SCOPED_ENTRIES, key };
          return {
            ...currentRest,
            entries: mergeAndSort(currentRest.entries, olderPage.entries),
            rawIds: unionRawIds(currentRest.rawIds, olderPage.rawIds),
            cursor: olderPage.nextCursor,
            cursorInitialized: true,
            hasMore: olderPage.hasMore
          };
        });
      } catch (error) {
        // Stop paging on failure. Clearing `isLoading` without this would spin:
        // the infinite scroller re-arms on every parent render (and SWR re-renders
        // this on a timer), so a persistently failing page would be retried for
        // the rest of the session. Leaving `isLoading` set instead would wedge
        // pagination permanently, so neither flag alone is the answer — the list
        // keeps everything already loaded and simply stops extending.
        if (!readingCompletedRef.current || scopeRef.current !== scope || settledWorkGen.current !== work) {
          return;
        }
        console.error(
          `Failed to load history before ${cursor.effectiveTimestamp}/${cursor.transactionId} for ${address}${
            tokenId ? ` token ${tokenId}` : ''
          }`,
          error
        );
        // Same reasoning as the success path: do not disable pagination for a
        // scope the user has already moved on to.
        setScopedRest(previous => (previous.key === key ? { ...previous, hasMore: false } : previous));
      } finally {
        if (readingCompletedRef.current && scopeRef.current === scope && settledWorkGen.current === work) {
          setIsLoading(false);
        }
      }
    };

    // A card stands in for the consume row only while there is still something to DO with it: a
    // claim in flight (the card holds the spinner) or one that failed (the card offers Retry).
    // An ACCEPTED transfer has no card any more — it is an ordinary row in this feed, drawn by
    // the same component as every other settled transaction — so its consume row must come
    // through rather than be hidden behind a card that no longer exists.
    const representedNotes: ReadonlySet<string> = new Set(
      pendingItems?.filter(item => item.status === 'claiming' || item.status === 'failed').map(item => item.note.id)
    );
    // A note that leaves that set (its claim completed, auto-consume took it, a decline, a filter chip) can still
    // have its failed attempts in settled reads fetched before its claim was Completed, which is what supersedes them
    // (#771). Only the settled read holds Failed rows, and it runs only while the in-flight read does, so the note
    // stays hidden until a refresh started after it left settles with the settled read running; the fresh read then
    // decides. The set as last committed covers the render in which a note leaves, which paints before any effect.
    // The held notes are a ref, filled in the same step that empties the committed set: a state update queued from
    // the effect is skipped by a higher-priority render, which would then hide the note through neither set and find
    // no hold to restart for. The state is only a counter a release bumps to draw the rows it frees, and a counter
    // never nets back to the value last rendered.
    const committedNotes = useRef<ReadonlySet<string>>(NO_NOTES);
    const heldNotes = useRef<ReadonlySet<string>>(NO_NOTES);
    const [, setReleases] = useSafeState(0);
    const refreshSeq = useRef(0);
    // Written only by the effect, which runs after every commit and does nothing on one with no leave and no read
    // starting, so a refresh that settles after the page left the screen (or went to Pending) sees the read stopped:
    // the page then still draws its pre-refresh rows, attempts included.
    const settledReadRunning = useRef(readingCompleted);
    useEffect(() => {
      const leaving = [...committedNotes.current].filter(id => !representedNotes.has(id));
      committedNotes.current = representedNotes;
      const readStarted = readingCompleted && !settledReadRunning.current;
      settledReadRunning.current = readingCompleted;
      if (leaving.length > 0) heldNotes.current = new Set([...heldNotes.current, ...leaving]);
      // A settled read that was off when the last refresh settled still owes the held notes one. No timer: a refresh
      // that never settles keeps them hidden until the next leave's refresh settles or History unmounts, even while
      // the other read keeps updating.
      if (leaving.length === 0 && !(readStarted && heldNotes.current.size > 0)) return;
      const seq = ++refreshSeq.current;
      const startedRunning = readingCompleted;
      void Promise.allSettled([mutateLatest(), mutateTx()]).then(() => {
        // Only the latest refresh started after every leave, and SWR discards an older fetch that a newer mutate
        // replaced, so an earlier refresh can settle on stale data. A read not running was not refreshed at all.
        if (startedRunning && settledReadRunning.current && seq === refreshSeq.current) {
          heldNotes.current = NO_NOTES;
          setReleases(n => n + 1);
        }
      });
    });
    const hiddenNotes = new Set([...representedNotes, ...committedNotes.current, ...heldNotes.current]);
    let entries: IHistoryEntry[] = reconcileMidenNameActivity(allEntries).filter(
      entry =>
        !(
          entry.txType === 'consume' &&
          entry.consumedNoteIds?.length &&
          entry.consumedNoteIds.every(id => hiddenNotes.has(id))
        )
    );
    if (searchQuery?.trim()) {
      const query = searchQuery.toLowerCase();
      entries = entries.filter(e => historyEntryMatchesSearch(e, query, t, counterpartyNameOf));
    }
    if (filter && filter !== 'all') {
      // The categories read the tx type, so a failed row (FAILED icon) stays in its category.
      entries = filter === 'arcade' && !predicate ? [] : entries.filter(e => matchesActivityFilter(filter, e));
    }
    // A caller narrows what the search and the filter already left.
    if (predicate) {
      entries = entries.filter(predicate);
    }
    if (filterEntries) entries = filterEntries(entries);
    if (numItems) {
      const maxIndex = Math.min(numItems, entries.length);
      entries = entries.slice(0, maxIndex);
    }

    const onRetry = () => {
      const gap = historyGapRef.current;
      if (gap) historyGapRef.current = { ...gap, activeCursors: [], blockedCursor: null };
      void mutateLatest();
      void mutateTx();
    };

    if (renderEntries) {
      return (
        <>
          {renderEntries({
            entries,
            initialLoading,
            loadError,
            onRetry,
            hasMore: readingCompleted && hasMore,
            loadMore
          })}
        </>
      );
    }

    return (
      <HistoryView
        entries={entries ?? []}
        counterpartyNameOf={counterpartyNameOf}
        initialLoading={externalLoading || initialLoading}
        hideLoadingSpinner={hideLoadingSpinner}
        loadError={loadError}
        onRetry={onRetry}
        loadMore={loadMore}
        // Paging reads settled rows, so it stops wherever that read is off: under Pending, where every settled row
        // is filtered out, and off screen.
        // A capped list stops paging once it is full.
        hasMore={readingCompleted && hasMore && !(numItems && entries.length >= numItems)}
        maxRows={numItems}
        scrollParentRef={scrollParentRef}
        tokenId={tokenId}
        fullHistory={fullHistory}
        centerEmptyState={centerEmptyState}
        emptyState={emptyState}
        dateStyle={dateStyle}
        pendingItems={drawnPendingItems ?? pendingItems}
        renderPendingItem={renderPendingItem}
        className={className}
      />
    );
  }
);

export default History;

/** Completed swaps are the union of rows that need fill progress and rows that need payback state. */
const completedSwapOrderIds = (txs: readonly ITransaction[]): string[] => {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const tx of txs) {
    if (tx.type !== 'swap' || tx.status !== ITransactionStatus.Completed || seen.has(tx.id)) continue;
    seen.add(tx.id);
    ids.push(tx.id);
  }
  return ids;
};

/**
 * One `extraInputs.swapOrderTxId` read for the completed swaps in `txs`, shared by fill progress and payback
 * state. An empty union does not touch the index; `null` means the shared read failed.
 */
async function enrichCompletedSwapHistory(txs: ITransaction[]): Promise<{
  swapProgress: Awaited<ReturnType<typeof resolveSwapHistoryProgress>>;
  paybackStates: Awaited<ReturnType<typeof getPaybackClaimStates>>;
}> {
  const orderIds = completedSwapOrderIds(txs);
  let linkedRows: readonly ITransaction[] | null | undefined;
  if (orderIds.length > 0) {
    try {
      linkedRows = await readLinkedSwapOrderRows(orderIds);
    } catch {
      linkedRows = null;
    }
  }
  return {
    swapProgress: await resolveSwapHistoryProgress(txs, linkedRows),
    paybackStates: await getPaybackClaimStates(txs, linkedRows)
  };
}

const loadedSwapTxIds = (entries: readonly IHistoryEntry[]): string[] => {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.txType !== 'swap' || entry.txId === undefined || seen.has(entry.txId)) continue;
    seen.add(entry.txId);
    ids.push(entry.txId);
  }
  return ids;
};

const loadedMutableActivityTxIds = (entries: readonly IHistoryEntry[]): string[] => {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const mutable =
      entry.isUnconfirmed ||
      entry.txType === 'bridged-send' ||
      entry.txType === 'bridged-receive' ||
      entry.txType === 'earn-deposit' ||
      entry.txType === 'earn-withdraw' ||
      entry.oneClickTracking !== undefined ||
      (entry.txType === 'consume' && entry.bridgeInProvider !== undefined);
    if (!mutable || entry.txId === undefined || seen.has(entry.txId)) continue;
    seen.add(entry.txId);
    ids.push(entry.txId);
  }
  return ids;
};

async function readLoadedActivityStatus(ids: readonly string[]): Promise<Map<string, ITransaction> | null> {
  if (ids.length === 0) return new Map();
  try {
    const rows = await Repo.transactions.bulkGet([...ids]);
    return new Map(rows.filter((row): row is ITransaction => row !== undefined).map(row => [row.id, row]));
  } catch {
    return null;
  }
}

const loadedActivityStatusFields = (tx: ITransaction): Partial<IHistoryEntry> => {
  const isCancelled = isUserCancelledTransaction(tx.error);
  const bridge = tx.type === 'bridged-send' ? (tx.extraInputs as IBridgedSendExtraInputs | undefined) : undefined;
  const bridgedReceive =
    tx.type === 'bridged-receive' ? (tx.extraInputs as IBridgedReceiveExtraInputs | undefined) : undefined;
  const walletReplyUnconfirmed = isUnconfirmedEpochReceive(bridgedReceive);
  const bridgeIn: IBridgeInInfo | undefined =
    tx.type === 'consume' ? (tx.extraInputs?.bridgeIn ?? tx.backupBridgeReceipt?.bridgeIn) : undefined;
  const earnWithdraw: IEarnWithdrawExtraInputs | undefined = tx.type === 'earn-withdraw' ? tx.extraInputs : undefined;
  const earnDeposit: IEarnDepositExtraInputs | undefined = tx.type === 'earn-deposit' ? tx.extraInputs : undefined;
  return {
    status: tx.status,
    message: isCancelled
      ? 'Cancelled'
      : tx.status === ITransactionStatus.Failed
        ? 'Transaction failed'
        : (tx.backupBridgeReceipt?.displayMessage ?? tx.displayMessage),
    transactionIcon:
      tx.status === ITransactionStatus.Failed ? 'FAILED' : tx.recovered ? guardianHistoryIcon(tx.type) : tx.displayIcon,
    errorMessage: walletReplyUnconfirmed ? undefined : displayTransactionError(tx),
    isCancelled,
    isUnconfirmed: walletReplyUnconfirmed || readsAsNotConfirmed(tx),
    bridgeInWalletReplyUnconfirmed: walletReplyUnconfirmed,
    bridgeClaimStatus: bridge?.claimStatus,
    bridgeDestinationChain: bridge?.destinationChain,
    bridgeEpochStatus: bridge?.epochStatus,
    bridgeFillTxHash: bridge?.fillTxHash,
    bridgeFillChainId: bridge?.fillChainId,
    outputNoteIds: tx.outputNoteIds,
    bridgeReclaimHeight: bridge?.reclaimHeight,
    bridgeReclaimNoteId: bridge?.reclaimNoteId,
    bridgeSubmitClaimed: bridge?.submitClaimed,
    bridgeInPhase: bridgedReceive?.phase,
    bridgeInStoppedBeforeSource:
      !tx.restoredFromBackup &&
      !tx.recovered &&
      !bridgedReceive?.evmTxHash &&
      !bridgedReceive?.intentNonce &&
      !bridgedReceive?.bridgeOperation?.approvals?.length &&
      bridgedReceive?.bridgeOperation?.sourceAttempt?.phase === 'stopped-before-source',
    bridgeInLockedDeposit: bridgedReceive?.epochLockedDeposit,
    bridgeInFundsAtSource: bridgedReceive?.fundsAtSourceAt !== undefined,
    bridgeInProvider: bridgedReceive?.provider ?? bridgeIn?.provider,
    oneClickTracking: loadedActivityOneClickTracking(tx),
    earnWithdrawPhase: earnWithdraw?.phase,
    earnDepositStatus: earnDeposit?.epochStatus
  };
};

// IndexedDB returns a fresh copy of an array field (outputNoteIds) on every read, so it is equal by its elements.
const sameLoadedField = (shown: unknown, fresh: unknown): boolean =>
  Array.isArray(shown) && Array.isArray(fresh)
    ? shown.length === fresh.length && shown.every((value, index) => value === fresh[index])
    : shown === fresh;

export const patchLoadedActivityStatus = (
  state: ScopedEntries,
  key: string,
  ids: ReadonlySet<string>,
  fresh: ReadonlyMap<string, ITransaction>,
  registrationIds?: ReadonlySet<string>
): ScopedEntries => {
  if (state.key !== key) return state;
  let changed = false;
  const entries = state.entries.map(entry => {
    if (entry.txId === undefined) return entry;
    const refreshStatus = ids.has(entry.txId);
    const refreshName = registrationIds?.has(entry.txId) === true && entry.txType === 'register-name';
    if (!refreshStatus && !refreshName) return entry;
    const row = fresh.get(entry.txId);
    if (row === undefined) return entry;
    const fields: Partial<IHistoryEntry> = refreshStatus ? loadedActivityStatusFields(row) : {};
    if (refreshName && row.type === 'register-name') Object.assign(fields, midenNameActivityOf(row));
    // Every read gives a new tracking object. Every tracking write moves `updatedAt`, so an equal stamp keeps the
    // shown object and the row does not render again.
    if (refreshStatus && entry.oneClickTracking?.updatedAt === fields.oneClickTracking?.updatedAt) {
      fields.oneClickTracking = entry.oneClickTracking;
    }
    if (
      entry.bridgeDestinationChain &&
      fields.bridgeDestinationChain &&
      entry.bridgeDestinationChain.id === fields.bridgeDestinationChain.id &&
      entry.bridgeDestinationChain.name === fields.bridgeDestinationChain.name
    ) {
      fields.bridgeDestinationChain = entry.bridgeDestinationChain;
    }
    if (Object.entries(fields).every(([field, value]) => sameLoadedField(entry[field as keyof IHistoryEntry], value))) {
      return entry;
    }
    changed = true;
    return { ...entry, ...fields };
  });
  return changed ? { ...state, entries } : state;
};

const isStoredSwap = (row: ITransaction | undefined): row is ITransaction => row?.type === 'swap';

type LoadedSwapSettlement = {
  row: ITransaction;
  progress: { swapFillProgress?: string } | undefined;
  paybackStuck: IHistoryEntry['paybackClaimStuck'];
};

/** Null means a read failed, so the caller keeps fields already shown. */
async function readLoadedSwapSettlement(ids: readonly string[]): Promise<Map<string, LoadedSwapSettlement> | null> {
  if (ids.length === 0) return new Map();
  let rows: (ITransaction | undefined)[];
  try {
    rows = await Repo.transactions.bulkGet([...ids]);
  } catch {
    return null;
  }
  const swaps = rows.filter(isStoredSwap);
  if (swaps.length === 0) return new Map();
  let enriched: Awaited<ReturnType<typeof enrichCompletedSwapHistory>>;
  try {
    enriched = await enrichCompletedSwapHistory(swaps);
  } catch {
    return null;
  }
  const completed = swaps.filter(tx => tx.status === ITransactionStatus.Completed);
  // Missing states for all completed swaps means the shared read failed.
  if (completed.length > 0 && completed.every(tx => !enriched.paybackStates.has(tx.id))) return null;
  const fresh = new Map<string, LoadedSwapSettlement>();
  for (const row of swaps) {
    fresh.set(row.id, {
      row,
      progress: enriched.swapProgress.get(row.id),
      paybackStuck: stuckPaybackClaim(enriched.paybackStates.get(row.id))
    });
  }
  return fresh;
}

const replaceSwapSettlementFields = (entry: IHistoryEntry, fresh: LoadedSwapSettlement): IHistoryEntry => {
  const settlement = swapSettlementOf(fresh.row);
  const progress = fresh.progress?.swapFillProgress;
  const stuck = fresh.paybackStuck;
  if (
    entry.swapSettlement === settlement &&
    entry.swapFillProgress === progress &&
    samePaybackClaimStuck(entry.paybackClaimStuck, stuck)
  ) {
    return entry;
  }
  const next: IHistoryEntry = { ...entry };
  if (settlement === undefined) delete next.swapSettlement;
  else next.swapSettlement = settlement;
  if (progress === undefined) delete next.swapFillProgress;
  else next.swapFillProgress = progress;
  if (stuck === undefined) delete next.paybackClaimStuck;
  else next.paybackClaimStuck = stuck;
  return next;
};

const patchLoadedSwapSettlement = (
  state: ScopedEntries,
  key: string,
  ids: ReadonlySet<string>,
  fresh: ReadonlyMap<string, LoadedSwapSettlement>
): ScopedEntries => {
  if (state.key !== key) return state;
  let changed = false;
  const entries = state.entries.map(entry => {
    if (entry.txType !== 'swap' || entry.txId === undefined || !ids.has(entry.txId)) return entry;
    const row = fresh.get(entry.txId);
    if (row === undefined) return entry;
    const next = replaceSwapSettlementFields(entry, row);
    if (next !== entry) changed = true;
    return next;
  });
  return changed ? { ...state, entries } : state;
};

async function fetchTransactionsAsHistoryEntries(
  address: string,
  cursor?: CompletedHistoryCursor | null,
  tokenId?: string,
  fromEnd?: boolean
): Promise<HistoryEntriesPage> {
  const page = await getCompletedTransactionsPage({
    accountId: address,
    limit: HISTORY_PAGE_SIZE,
    includeFailed: true,
    tokenId,
    ...(fromEnd ? { fromEnd: true } : { cursor })
  });
  const rawIds = rawTransactionIds(page.transactions);
  const visibleTransactions = await suppressLinkedConsumes(page.transactions);
  // One linked-row read for the page. Fill progress keeps completed consumes from it, and payback state keeps
  // the failed and in-flight rows, then its note-coverage reads. A failed read leaves both absent.
  const { swapProgress, paybackStates } = await enrichCompletedSwapHistory(visibleTransactions);
  const entries = visibleTransactions.map(async tx => {
    const isCancelled = isUserCancelledTransaction(tx.error);
    const updateMessageForFailed = isCancelled
      ? 'Cancelled'
      : tx.status === ITransactionStatus.Failed
        ? 'Transaction failed'
        : (tx.backupBridgeReceipt?.displayMessage ?? tx.displayMessage);
    const icon =
      tx.status === ITransactionStatus.Failed ? 'FAILED' : tx.recovered ? guardianHistoryIcon(tx.type) : tx.displayIcon;
    const tokenMetadata = tx.faucetId ? await getTokenMetadata(tx.faucetId) : undefined;
    const bridge = tx.type === 'bridged-send' ? (tx.extraInputs as IBridgedSendExtraInputs | undefined) : undefined;
    const bridgeIn: IBridgeInInfo | undefined =
      tx.type === 'consume' ? (tx.extraInputs?.bridgeIn ?? tx.backupBridgeReceipt?.bridgeIn) : undefined;
    const bridgedReceive =
      tx.type === 'bridged-receive' ? (tx.extraInputs as IBridgedReceiveExtraInputs | undefined) : undefined;
    const walletReplyUnconfirmed = isUnconfirmedEpochReceive(bridgedReceive);
    const earnWithdraw: IEarnWithdrawExtraInputs | undefined = tx.type === 'earn-withdraw' ? tx.extraInputs : undefined;
    const earnDeposit: IEarnDepositExtraInputs | undefined = tx.type === 'earn-deposit' ? tx.extraInputs : undefined;
    const guardianSwitch: ISwitchGuardianExtraInputs | undefined =
      tx.type === 'switch-guardian' ? tx.extraInputs : undefined;
    // Source side (USDC) while in flight, destination side once the bridged note
    // was consumed — see `earnWithdrawAmountFields`.
    const earnWithdrawFields = earnWithdraw
      ? earnWithdrawAmountFields(earnWithdraw, tx.amount, tokenMetadata)
      : undefined;
    // Swap faucets are usually absent from wallet metadata — resolve both
    // sides through the DEX registry instead of the generic path.
    const swapFields = tx.type === 'swap' ? await resolveSwapHistoryFields(tx) : undefined;
    const nearIntents = nearIntentsSendTrackingOf(tx);
    const nearIntentsOrigin = nearIntents?.direction === 'miden-to-evm' ? nearIntents.originAsset : undefined;
    const extraAmounts = await resolveConsumeExtraAmounts(tx);
    const entry = {
      address: address,
      key: `completed-${tx.id}`,
      dappOrigins: tx.dappOrigins,
      initiatingDappOrigin: tx.restoredFromBackup || tx.recovered ? undefined : tx.initiatingDappOrigin,
      guardianRecovered: tx.recovered === true,
      guardianReclaimed: tx.recovery?.reclaimed,
      hotKeyAdded: tx.type === 'replace-hot-key' && tx.extraInputs?.mode === 'add',
      revokedSignerCommitment: tx.type === 'replace-hot-key' ? tx.extraInputs?.revokedSignerCommitment : undefined,
      // Same fallback the query sorts by (`getCompletedTransactions`) and the
      // detail view renders. A terminal row is not guaranteed to carry
      // `completedAt`, and the day grouping builds a Date from this with no
      // fallback of its own — one missing value takes down the whole list.
      timestamp: tx.completedAt || tx.initiatedAt,
      ...(typeof tx.initiatedAt === 'number' ? { historyOrder: historyCursorOf(tx) } : {}),
      message: updateMessageForFailed,
      status: tx.status,
      type: HistoryEntryType.CompletedTransaction,
      transactionIcon: icon,
      amount: earnWithdrawFields
        ? earnWithdrawFields.amount
        : swapFields
          ? swapFields.amount
          : // `!== undefined`, not truthiness: `0n` is a real total. A claim whose
            // primary faucet sums to zero would otherwise render no amount at all,
            // and take every secondary asset down with it (see `buildRowProps`).
            //
            // `hasKnownScale` withholds the number when the faucet resolved only
            // to the unknown-token placeholder, whose 6 decimals are a guess: the
            // asset is still NAMED below, so the row keeps its headline slot
            // rather than promoting a secondary over it.
            tx.amount !== undefined && hasKnownScale(tokenMetadata)
            ? formatAmount(tx.amount, tokenMetadata?.decimals)
            : tx.amount !== undefined && nearIntentsOrigin?.decimals !== undefined
              ? formatAmount(tx.amount, nearIntentsOrigin.decimals)
              : undefined,
      token: earnWithdrawFields
        ? earnWithdrawFields.token
        : swapFields
          ? swapFields.token
          : hasKnownScale(tokenMetadata)
            ? tokenMetadata?.symbol
            : (nearIntentsOrigin?.symbol ?? tokenMetadata?.symbol),
      extraAmounts: extraAmounts.length > 0 ? extraAmounts : undefined,
      earnWithdrawPhase: earnWithdraw?.phase,
      // The Miden collateral note landing is only half a deposit — the chip
      // tracks the Sepolia lending leg.
      earnDepositStatus: earnDeposit?.epochStatus,
      requestedAmount: swapFields?.requestedAmount,
      requestedToken: swapFields?.requestedToken,
      requestedFaucetId: swapFields?.requestedFaucetId,
      swapSettlement: swapSettlementOf(tx),
      ...(swapProgress.get(tx.id) ?? {}),
      paybackClaimStuck: stuckPaybackClaim(paybackStates.get(tx.id)),
      // Bridge rows have no Miden recipient — surface the EVM destination instead.
      secondaryAddress: historySecondaryAddressOf(tx),
      recipientName: tx.recipientName,
      ...midenNameActivityOf(tx),
      txId: tx.id,
      consumedNoteIds: tx.type === 'consume' ? (tx.noteIds ?? (tx.noteId ? [tx.noteId] : [])) : undefined,
      noteType: tx.noteType,
      faucetId: tx.faucetId,
      txType: tx.type,
      previousGuardianEndpoint: guardianSwitch?.previousGuardianEndpoint,
      newGuardianEndpoint: guardianSwitch?.newGuardianEndpoint,
      guardianSwitchVerdict: rotationVerdict(tx)?.kind,
      errorMessage: walletReplyUnconfirmed ? undefined : displayTransactionError(tx),
      isCancelled,
      isUnconfirmed: walletReplyUnconfirmed || readsAsNotConfirmed(tx),
      bridgeInWalletReplyUnconfirmed: walletReplyUnconfirmed,
      bridgeProvider: bridge?.provider,
      bridgeDestinationAddress: bridge?.destinationAddress,
      bridgeDestinationNetwork: bridge?.destinationNetwork,
      bridgeDestinationChain: bridge?.destinationChain,
      bridgeAgglayerRoute: bridge?.agglayerRoute,
      bridgeClaimStatus: bridge?.claimStatus,
      bridgeOutputAmount: bridge?.outputAmount,
      bridgeOutputSymbol: bridge?.outputSymbol,
      bridgeIntentNonce: bridge?.intentNonce,
      bridgeFillTxHash: bridge?.fillTxHash,
      bridgeFillChainId: bridge?.fillChainId,
      bridgeEpochStatus: bridge?.epochStatus,
      usdcxBurn: bridge?.usdcxBurn,
      bridgeSettledAt: (tx.completedAt ?? tx.initiatedAt) * 1000,
      outputNoteIds: tx.outputNoteIds,
      bridgeReclaimHeight: bridge?.reclaimHeight,
      bridgeReclaimNoteId: bridge?.reclaimNoteId,
      bridgeSubmitClaimed: bridge?.submitClaimed,
      restoredFromBackup: tx.restoredFromBackup,
      bridgeInProvider: bridgedReceive?.provider ?? bridgeIn?.provider,
      // A NEAR Intents deposit reads Expired from its tracking deadline (`bridgeBadgeStatusOf`).
      oneClickTracking: loadedActivityOneClickTracking(tx),
      bridgeInSourceAddress: bridgedReceive?.sourceAddress ?? bridgeIn?.intentOwner,
      bridgeInSourceChainId: bridgedReceive?.sourceChainId,
      bridgeInSourceAmount: bridgedReceive?.sourceAmount ?? bridgeIn?.sourceAmount,
      bridgeInSourceSymbol: bridgedReceive?.sourceSymbol ?? bridgeIn?.sourceSymbol,
      bridgeInSourceToken: bridgedReceive?.agglayerDelivery?.originToken ?? bridgeIn?.sourceToken,
      bridgeInEvmTxHash: bridgedReceive?.evmTxHash ?? bridgeIn?.evmTxHash,
      bridgeInPhase: bridgedReceive?.phase,
      bridgeInStoppedBeforeSource:
        !tx.restoredFromBackup &&
        !tx.recovered &&
        !bridgedReceive?.evmTxHash &&
        !bridgedReceive?.intentNonce &&
        !bridgedReceive?.bridgeOperation?.approvals?.length &&
        bridgedReceive?.bridgeOperation?.sourceAttempt?.phase === 'stopped-before-source',
      bridgeInLockedDeposit: bridgedReceive?.epochLockedDeposit,
      bridgeInFundsAtSource: bridgedReceive?.fundsAtSourceAt !== undefined,
      bridgeInCctp: bridgedReceive?.cctp,
      bridgeInOutputAmount: bridgedReceive?.outputAmount,
      bridgeInOutputSymbol: bridgedReceive?.outputSymbol,
      bridgeInMidenNoteId: bridgedReceive?.midenNoteId ?? bridgeIn?.midenNoteId,
      midenNameLabel: midenNameLabelOf(tx)
    } as IHistoryEntry;

    return entry;
  });

  return {
    entries: await Promise.all(entries),
    rawIds,
    rawCount: page.rawCount,
    hasMore: page.hasMore,
    nextCursor: page.nextCursor
  };
}

/**
 * Pages from `cursor` until one raw id is already in `boundary`, or the store has no further page.
 * Merges visible rows only. Does not write the older cursor or `hasMore` when the boundary is met,
 * and does not add the fetched ids to `boundary`.
 */
async function fillHistoryGap(
  address: string,
  tokenId: string | undefined,
  cursor: CompletedHistoryCursor,
  boundary: ReadonlySet<string>,
  key: string,
  isCurrent: () => boolean,
  setScopedRest: (update: (state: ScopedEntries) => ScopedEntries) => void,
  onFinish: (outcome: 'finished' | 'stalled' | 'failed' | 'superseded') => void
): Promise<void> {
  let next: CompletedHistoryCursor | null = cursor;
  while (next) {
    if (!isCurrent()) {
      onFinish('superseded');
      return;
    }
    const requestCursor = next;
    let page: HistoryEntriesPage;
    try {
      page = await fetchTransactionsAsHistoryEntries(address, requestCursor, tokenId);
    } catch {
      onFinish(isCurrent() ? 'failed' : 'superseded');
      return;
    }
    if (!isCurrent()) {
      onFinish('superseded');
      return;
    }
    const reached = sharesRawId(page.rawIds, boundary);
    setScopedRest(state => {
      if (state.key !== key) return state;
      return {
        ...state,
        entries: mergeAndSort(state.entries, page.entries),
        rawIds: unionRawIds(state.rawIds, page.rawIds)
      };
    });
    if (!isCurrent()) {
      onFinish('superseded');
      return;
    }
    const stalled = page.nextCursor != null && sameHistoryCursor(page.nextCursor, requestCursor);
    if (stalled) {
      onFinish('stalled');
      return;
    }
    if (reached || !page.hasMore || page.nextCursor == null) {
      if (!reached && !page.hasMore) {
        setScopedRest(state => (state.key === key ? { ...state, hasMore: false } : state));
      }
      onFinish(isCurrent() ? 'finished' : 'superseded');
      return;
    }
    next = page.nextCursor;
  }
}

async function fetchPendingTransactionsAsHistoryEntries(address: string, tokenId?: string): Promise<IHistoryEntry[]> {
  const pendingTransactions = await suppressLinkedConsumes(await getUncompletedTransactions(address, tokenId));

  const entryPromises = pendingTransactions.map(async tx => {
    const entryType =
      tx.status !== ITransactionStatus.Queued
        ? HistoryEntryType.ProcessingTransaction
        : HistoryEntryType.PendingTransaction;
    const tokenMetadata = tx.faucetId ? await getTokenMetadata(tx.faucetId) : undefined;
    const bridge = tx.type === 'bridged-send' ? (tx.extraInputs as IBridgedSendExtraInputs | undefined) : undefined;
    const earnDeposit: IEarnDepositExtraInputs | undefined = tx.type === 'earn-deposit' ? tx.extraInputs : undefined;
    const guardianSwitch: ISwitchGuardianExtraInputs | undefined =
      tx.type === 'switch-guardian' ? tx.extraInputs : undefined;
    const swapFields = tx.type === 'swap' ? await resolveSwapHistoryFields(tx) : undefined;
    const nearIntents = nearIntentsSendTrackingOf(tx);
    const nearIntentsOrigin = nearIntents?.direction === 'miden-to-evm' ? nearIntents.originAsset : undefined;
    const extraAmounts = await resolveConsumeExtraAmounts(tx);
    return {
      key: `pending-${tx.id}`,
      dappOrigins: tx.dappOrigins,
      initiatingDappOrigin: tx.restoredFromBackup || tx.recovered ? undefined : tx.initiatingDappOrigin,
      address: address,
      secondaryMessage: formatTransactionStatus(tx.status),
      timestamp: tx.initiatedAt,
      message: tx.displayMessage || 'Generating transaction',
      status: tx.status,
      amount: swapFields
        ? swapFields.amount
        : // See the completed-history fetcher above: `0n` is a real total, and a
          // faucet that resolved only to the unknown-token placeholder has no
          // trustworthy scale to convert by.
          tx.amount !== undefined && hasKnownScale(tokenMetadata)
          ? formatAmount(tx.amount, tokenMetadata?.decimals)
          : tx.amount !== undefined && nearIntentsOrigin?.decimals !== undefined
            ? formatAmount(tx.amount, nearIntentsOrigin.decimals)
            : undefined,
      token: swapFields
        ? swapFields.token
        : hasKnownScale(tokenMetadata)
          ? tokenMetadata?.symbol
          : (nearIntentsOrigin?.symbol ?? tokenMetadata?.symbol),
      extraAmounts: extraAmounts.length > 0 ? extraAmounts : undefined,
      requestedAmount: swapFields?.requestedAmount,
      requestedToken: swapFields?.requestedToken,
      requestedFaucetId: swapFields?.requestedFaucetId,
      // Bridge rows have no Miden recipient — surface the EVM destination instead.
      secondaryAddress: historySecondaryAddressOf(tx),
      recipientName: tx.recipientName,
      ...midenNameActivityOf(tx),
      txId: tx.id,
      consumedNoteIds: tx.type === 'consume' ? (tx.noteIds ?? (tx.noteId ? [tx.noteId] : [])) : undefined,
      type: entryType,
      noteType: tx.noteType,
      faucetId: tx.faucetId,
      txType: tx.type,
      previousGuardianEndpoint: guardianSwitch?.previousGuardianEndpoint,
      newGuardianEndpoint: guardianSwitch?.newGuardianEndpoint,
      guardianSwitchVerdict: rotationVerdict(tx)?.kind,
      bridgeProvider: bridge?.provider,
      bridgeDestinationAddress: bridge?.destinationAddress,
      bridgeDestinationNetwork: bridge?.destinationNetwork,
      bridgeDestinationChain: bridge?.destinationChain,
      bridgeAgglayerRoute: bridge?.agglayerRoute,
      bridgeClaimStatus: bridge?.claimStatus,
      bridgeOutputAmount: bridge?.outputAmount,
      bridgeOutputSymbol: bridge?.outputSymbol,
      bridgeIntentNonce: bridge?.intentNonce,
      bridgeFillTxHash: bridge?.fillTxHash,
      bridgeFillChainId: bridge?.fillChainId,
      bridgeEpochStatus: bridge?.epochStatus,
      usdcxBurn: bridge?.usdcxBurn,
      bridgeSettledAt: (tx.completedAt ?? tx.initiatedAt) * 1000,
      outputNoteIds: tx.outputNoteIds,
      bridgeReclaimHeight: bridge?.reclaimHeight,
      bridgeReclaimNoteId: bridge?.reclaimNoteId,
      bridgeSubmitClaimed: bridge?.submitClaimed,
      restoredFromBackup: tx.restoredFromBackup,
      earnDepositStatus: earnDeposit?.epochStatus,
      oneClickTracking: loadedActivityOneClickTracking(tx),
      midenNameLabel: midenNameLabelOf(tx)
    } as IHistoryEntry;
  });
  const entries = await Promise.all(entryPromises);
  return entries;
}

/**
 * Suppress consume rows that are the tail of another row's lifecycle while
 * that primary row still exists, so the primary is the single trace
 * (`suppressedLinkedConsumeIds`): a swap order's settlement consume (payback
 * claim or expiry reclaim, linked via `swapOrderTxId`), a bridge receive's
 * consume, and an Earn withdraw's consume while the withdraw has not failed
 * and matches the consume's intent attempt. A dangling reference (primary row
 * gone) falls through to a normal receive row. It also drops a Failed claim
 * row whose every note this account has claimed (`supersededFailedConsumeIds`,
 * #771). Shared by the completed and pending fetches so the two lists can't
 * desynchronize. Token-scoped views stay complete because the token filter
 * (`matchesTokenId` in `lib/miden/transaction/get.ts`) surfaces the swap row
 * on its requested-token page too. Token Detail renders through these
 * fetches and the tab's unread mark (`useHasUnreadActivity`) reads through
 * this as well, so neither shows or counts a row this feed hides.
 */
export async function suppressLinkedConsumes<T extends ITransaction>(
  transactions: T[],
  lookup?: ClaimEvidenceLookup
): Promise<T[]> {
  const [linked, superseded] = await Promise.all([
    suppressedLinkedConsumeIds(transactions),
    supersededFailedConsumeIds(transactions, lookup)
  ]);
  return transactions.filter(tx => !linked.has(tx.id) && !superseded.has(tx.id));
}

function mergeAndSort(base?: IHistoryEntry[], toAppend: IHistoryEntry[] = []) {
  if (!base) return [];

  const uniqueKeys = new Set<string>();
  const uniques: IHistoryEntry[] = [];
  for (const entry of [...base, ...toAppend]) {
    if (!uniqueKeys.has(entry.key)) {
      uniqueKeys.add(entry.key);
      uniques.push(entry);
    }
  }
  uniques.sort((r1, r2) => {
    if (completeHistoryOrder(r1.historyOrder) && completeHistoryOrder(r2.historyOrder)) {
      return compareCompletedHistory(r2.historyOrder, r1.historyOrder);
    }
    return r2.timestamp - r1.timestamp || r2.type - r1.type;
  });
  return uniques;
}
