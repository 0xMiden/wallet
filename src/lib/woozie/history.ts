import { useLayoutEffect } from 'react';

import useForceUpdate from 'use-force-update';

import { USE_LOCATION_HASH_AS_URL } from 'lib/woozie/config';

export enum HistoryAction {
  Pop = 'popstate',
  Push = 'pushstate',
  Replace = 'replacestate'
}

export type NavigationSource = 'bottom_nav' | 'home_actions';

export interface PatchedHistory extends History {
  lastAction: HistoryAction;
  navigationSource?: NavigationSource;
  position: number;
  pushState(data: unknown, unused: string, url?: string | URL | null, source?: NavigationSource): void;
}

export type HistoryListener = () => void;

const listeners = new Set<HistoryListener>();

export function listen(listener: HistoryListener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useHistory() {
  const forceUpdate = useForceUpdate();
  useLayoutEffect(() => listen(forceUpdate), [forceUpdate]);
}

export function changeState(
  action: HistoryAction.Push | HistoryAction.Replace,
  state: unknown,
  url: string,
  source?: NavigationSource
) {
  /* c8 ignore start */ if (typeof window === 'undefined') return; /* c8 ignore stop */

  const title = ''; // Deprecated stuff

  if (USE_LOCATION_HASH_AS_URL) {
    const { pathname, search } = window.location;
    url = createUrl(pathname, search, url);
  }

  switch (action) {
    case HistoryAction.Push:
      (window.history as PatchedHistory).pushState(state, title, url, source);
      break;

    case HistoryAction.Replace:
      window.history.replaceState(state, title, url);
      break;
  }
}

export function go(delta: number) {
  /* c8 ignore start */ if (typeof window === 'undefined') return; /* c8 ignore stop */
  window.history.go(delta);
}

export function goBack() {
  go(-1);
}

export function goForward() {
  go(1);
}

export function createUrl(pathname: string = '/', search: string = '', hash: string = ''): string {
  if (search && !search.startsWith('?')) {
    search = `?${search}`;
  }
  if (hash && !hash.startsWith('#')) {
    hash = `#${hash}`;
  }
  return `${pathname}${search}${hash}`;
}

export function resetHistoryPosition() {
  /* c8 ignore start */ if (typeof window === 'undefined') return; /* c8 ignore stop */
  (window.history as PatchedHistory).position = 0;
  notifyListeners();
}

// Only run side effects in browser context (not in service workers)
if (typeof window !== 'undefined') {
  patchMethod('pushState', HistoryAction.Push);
  patchMethod('replaceState', HistoryAction.Replace);

  window.addEventListener(HistoryAction.Pop, handlePopstate);
  window.addEventListener(HistoryAction.Push, handlePushstate);
  window.addEventListener(HistoryAction.Replace, handleReplacestate);
}

function handlePopstate() {
  patchHistory(HistoryAction.Pop);
  notifyListeners();
}
function handlePushstate(event: Event) {
  const source: unknown = event instanceof CustomEvent ? event.detail : undefined;
  patchHistory(HistoryAction.Push, source === 'bottom_nav' || source === 'home_actions' ? source : undefined);
  notifyListeners();
}
function handleReplacestate() {
  patchHistory(HistoryAction.Replace);
  notifyListeners();
}

function patchHistory(action: HistoryAction, navigationSource?: NavigationSource) {
  const patchedHistory = window.history as PatchedHistory;
  const popAction = action === HistoryAction.Pop ? -1 : 0;
  const position = (patchedHistory.position ?? 0) + (action === HistoryAction.Push ? 1 : popAction);

  Object.assign(patchedHistory, {
    lastAction: action,
    navigationSource,
    position
  });
}

function notifyListeners() {
  listeners.forEach(listener => listener());
}

function patchMethod(method: string, eventType: HistoryAction) {
  const history = window.history as any;
  const original = history[method];

  history[method] = function (...args: unknown[]) {
    const result = original.apply(this, args.slice(0, 3));

    const event = new CustomEvent(eventType, { detail: args[3] });
    (event as any).state = args[0];
    window.dispatchEvent(event);

    return result;
  };
}
