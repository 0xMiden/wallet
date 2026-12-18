// The requests of the change log card. The state is the pure reducer of change-log-model.ts.
// The rules:
// - The card is on the Configuration tab, which mounts only while it is open: the card reads only then.
// - It reads the first page at mount, with each overview read of the page (the Refresh button and the 30 s timer, as
//   the transaction list does), and after each write of the page that the change log records (write-log.ts).
// - One read of the first page at a time; a read asked for during a read runs once after it.
// - A 404 is a Worker older than the change log: no more reads. A session error ends the session; after that, no
//   request runs.
import { useCallback, useEffect, useReducer, useRef } from 'react';

import { fetchAudit } from '@/lib/api';
import { ApiError, errorText, isSessionError } from '@/lib/errors';
import { useOverviewActions, useOverviewState, useRefreshTask } from '@/lib/overview-store';
import { subscribeWrites } from '@/lib/write-log';

import { INITIAL_LOG, logReducer, PAGE_SIZE, type LogState } from './change-log-model';

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function isOldWorker(error: unknown): boolean {
  return error instanceof ApiError && !isSessionError(error) && error.status === 404;
}

export interface ChangeLog {
  state: LogState;
  /** Read the first page again (Try again). */
  retry: () => void;
  loadMore: () => void;
  sessionEnded: boolean;
}

export function useChangeLog(): ChangeLog {
  const { sessionEnded } = useOverviewState();
  const { endSession } = useOverviewActions();
  const [state, dispatch] = useReducer(logReducer, INITIAL_LOG);

  const stateRef = useRef(state);
  stateRef.current = state;
  const endedRef = useRef(sessionEnded);
  endedRef.current = sessionEnded;
  const inflight = useRef(false);
  const again = useRef(false);
  const mounted = useRef(true);
  const controllers = useRef(new Set<AbortController>());

  const fail = useCallback(
    (error: unknown, more: boolean) => {
      if (isOldWorker(error)) {
        dispatch({ type: 'old' });
        return;
      }
      if (isSessionError(error)) endSession();
      const text = errorText(error);
      dispatch(more ? { type: 'more-failed', text } : { type: 'refresh-failed', text });
    },
    [endSession]
  );

  const read = useCallback(async (): Promise<void> => {
    if (endedRef.current || stateRef.current.phase === 'old' || !mounted.current) return;
    if (inflight.current) {
      again.current = true;
      return;
    }
    inflight.current = true;
    const controller = new AbortController();
    controllers.current.add(controller);
    dispatch({ type: 'refresh-start' });
    try {
      const page = await fetchAudit({ limit: PAGE_SIZE, cursor: null, signal: controller.signal });
      if (mounted.current) dispatch({ type: 'refresh-done', page });
    } catch (error) {
      if (!isAbort(error) && mounted.current) fail(error, false);
    } finally {
      controllers.current.delete(controller);
      inflight.current = false;
      if (again.current && mounted.current) {
        again.current = false;
        read().catch(() => {});
      }
    }
  }, [fail]);

  const loadMore = useCallback(() => {
    const current = stateRef.current;
    if (endedRef.current || current.loadingMore || current.nextCursor === null) return;
    const controller = new AbortController();
    controllers.current.add(controller);
    dispatch({ type: 'more-start' });
    fetchAudit({ limit: PAGE_SIZE, cursor: current.nextCursor, signal: controller.signal })
      .then(page => {
        if (mounted.current) dispatch({ type: 'more-done', page });
      })
      .catch((error: unknown) => {
        if (!isAbort(error) && mounted.current) fail(error, true);
      })
      .finally(() => {
        controllers.current.delete(controller);
      });
  }, [fail]);

  useEffect(() => {
    mounted.current = true;
    const open = controllers.current;
    read().catch(() => {});
    const stop = subscribeWrites(() => {
      read().catch(() => {});
    });
    return () => {
      mounted.current = false;
      stop();
      for (const controller of open) controller.abort();
      open.clear();
    };
  }, [read]);

  useRefreshTask(read);

  const retry = useCallback(() => {
    read().catch(() => {});
  }, [read]);

  return { state, retry, loadMore, sessionEnded };
}
