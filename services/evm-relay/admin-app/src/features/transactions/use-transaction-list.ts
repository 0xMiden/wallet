// The requests of the transaction list, and the chain choice. The state is in the pure reducer of
// transactions-model.ts; this hook only starts the requests and stores the chain choice.
// The rules:
// - A new chain choice reads the first page of that chain at once. Each overview read refreshes the chosen chain.
// - A refresh stops the refresh before it (one refresh at a time).
// - A session error ends the session of the page. After that, the list sends no request.
// - The list is on its own tab. While the tab is not open (`active` false), it sends no request: an overview read
//   does not refresh it. When the tab opens again, it reads the first page of the chosen chain at once. The rows, the
//   pages that "Load more" added and the chain choice stay in memory while the tab is closed.
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';

import { fetchTransactions } from '@/lib/api';
import { errorText, isSessionError } from '@/lib/errors';
import { useOverview, useOverviewActions, useOverviewState, useRefreshTask } from '@/lib/overview-store';

import { listsReducer, PAGE_SIZE, pickChain, STORAGE_KEY, storedChainId, type ChainList } from './transactions-model';

function readStored(): number | null {
  try {
    return storedChainId(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

function writeStored(chainId: number): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, String(chainId));
  } catch {
    // A browser that refuses storage keeps the choice for this page only.
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

export interface TransactionList {
  /** The chain that the list shows. Null before the first overview, or when the Worker serves no chain. */
  chainId: number | null;
  list: ChainList | undefined;
  /** The operator chose a chain. */
  choose: (chainId: number) => void;
  /** Read the first page of the chain again (the "Try again" action). */
  retry: () => void;
  /** Read the next page. */
  loadMore: () => void;
  /** True after the session ended: every action is off. */
  sessionEnded: boolean;
}

export function useTransactionList(active = true): TransactionList {
  const overview = useOverview();
  const { sessionEnded } = useOverviewState();
  const { endSession } = useOverviewActions();
  const [chosen, setChosen] = useState<number | null>(readStored);
  const [lists, dispatch] = useReducer(listsReducer, new Map<number, ChainList>());

  const chains = overview?.chains ?? [];
  const chainId = pickChain(chains, chosen, null);

  const chainRef = useRef(chainId);
  chainRef.current = chainId;
  const listsRef = useRef(lists);
  listsRef.current = lists;
  const endedRef = useRef(sessionEnded);
  endedRef.current = sessionEnded;
  const activeRef = useRef(active);
  activeRef.current = active;
  const abortRef = useRef<AbortController | null>(null);
  const tokenRef = useRef(0);
  const moreRef = useRef(new Set<number>());

  const refresh = useCallback(
    async (id: number): Promise<void> => {
      if (endedRef.current) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      tokenRef.current += 1;
      const token = tokenRef.current;
      dispatch({ type: 'refresh-start', chainId: id, token });
      try {
        const page = await fetchTransactions(id, { limit: PAGE_SIZE, before: null, signal: controller.signal });
        dispatch({ type: 'refresh-done', chainId: id, token, page });
      } catch (error) {
        if (isAbort(error)) {
          dispatch({ type: 'refresh-aborted', chainId: id, token });
          return;
        }
        if (isSessionError(error)) endSession();
        dispatch({ type: 'refresh-failed', chainId: id, token, text: errorText(error) });
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    [endSession]
  );

  // Each overview read refreshes the chosen chain. On the first load the store runs the tasks before this component
  // knows the chains: the effect below then reads the first page.
  useRefreshTask(() =>
    chainRef.current === null || !activeRef.current ? Promise.resolve() : refresh(chainRef.current)
  );

  // A chain that the Worker does not serve now: the list falls back to another chain and stores it, as the present
  // page does.
  useEffect(() => {
    if (chainId !== null && chainId !== chosen) {
      setChosen(chainId);
      writeStored(chainId);
    }
  }, [chainId, chosen]);

  // A new chain, or the tab opens: read the first page at once.
  useEffect(() => {
    if (chainId === null || !active) return;
    refresh(chainId).catch(() => {});
  }, [chainId, refresh, active]);

  // The session ended: stop the refresh that is out. No request starts after this.
  useEffect(() => {
    if (sessionEnded) abortRef.current?.abort();
  }, [sessionEnded]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const choose = useCallback((id: number) => {
    setChosen(id);
    writeStored(id);
  }, []);

  const retry = useCallback(() => {
    if (chainRef.current !== null) refresh(chainRef.current).catch(() => {});
  }, [refresh]);

  const loadMore = useCallback(() => {
    const id = chainRef.current;
    if (id === null || endedRef.current || !activeRef.current || moreRef.current.has(id)) return;
    const current = listsRef.current.get(id);
    if (current === undefined || !current.loaded || current.loadingMore || current.nextBefore === null) return;
    const before = current.nextBefore;
    moreRef.current.add(id);
    dispatch({ type: 'more-start', chainId: id });
    fetchTransactions(id, { limit: PAGE_SIZE, before })
      .then(page => dispatch({ type: 'more-done', chainId: id, page }))
      .catch((error: unknown) => {
        if (isSessionError(error)) endSession();
        dispatch({ type: 'more-failed', chainId: id, text: errorText(error) });
      })
      .finally(() => {
        moreRef.current.delete(id);
      });
  }, [endSession]);

  return {
    chainId,
    list: chainId === null ? undefined : lists.get(chainId),
    choose,
    retry,
    loadMore,
    sessionEnded
  };
}
