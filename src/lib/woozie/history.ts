import { useLayoutEffect } from 'react';

import useForceUpdate from 'use-force-update';

import { USE_LOCATION_HASH_AS_URL } from 'lib/woozie/config';

export enum HistoryAction {
  Pop = 'popstate',
  Push = 'pushstate',
  Replace = 'replacestate'
}

export type NavigationSource = 'bottom_nav' | 'home_actions' | 'edge_swipe';

export interface PatchedHistory extends History {
  lastAction: HistoryAction;
  navigationSource?: NavigationSource;
  position: number;
  pushState(data: unknown, unused: string, url?: string | URL | null, source?: NavigationSource): void;
  replaceState(data: unknown, unused: string, url?: string | URL | null, source?: NavigationSource): void;
}

export type HistoryListener = () => void;

const listeners = new Set<HistoryListener>();
// The History API has no completion signal for a traversal that never moves.
const EDGE_SWIPE_POP_MS = 1000;
let previousPushHref: string | undefined;
let pendingEdgeSwipe: { href: string; expiresAt: number; timer: number } | undefined;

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
      (window.history as PatchedHistory).replaceState(state, title, url, source);
      break;
  }
}

export function go(delta: number) {
  /* c8 ignore start */ if (typeof window === 'undefined') return; /* c8 ignore stop */
  forgetTraversal();
  window.history.go(delta);
}

export function goBack(source?: 'edge_swipe') {
  if (source !== 'edge_swipe' || !previousPushHref || previousPushHref === window.location.href) {
    go(-1);
    return;
  }

  clearPendingEdgeSwipe();
  pendingEdgeSwipe = {
    href: previousPushHref,
    expiresAt: performance.now() + EDGE_SWIPE_POP_MS,
    timer: window.setTimeout(clearPendingEdgeSwipe, EDGE_SWIPE_POP_MS)
  };
  previousPushHref = undefined;
  try {
    window.history.go(-1);
  } catch (error) {
    clearPendingEdgeSwipe();
    throw error;
  }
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
  forgetTraversal();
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
  window.addEventListener('pagehide', forgetTraversal);
}

function clearPendingEdgeSwipe() {
  if (pendingEdgeSwipe) window.clearTimeout(pendingEdgeSwipe.timer);
  pendingEdgeSwipe = undefined;
}

function forgetTraversal() {
  clearPendingEdgeSwipe();
  previousPushHref = undefined;
}

function handlePopstate(event: PopStateEvent) {
  const matchesSwipe =
    event.isTrusted &&
    pendingEdgeSwipe?.href === window.location.href &&
    performance.now() < pendingEdgeSwipe.expiresAt;
  forgetTraversal();
  patchHistory(HistoryAction.Pop, matchesSwipe ? 'edge_swipe' : undefined);
  notifyListeners();
}
function handlePushstate(event: Event) {
  clearPendingEdgeSwipe();
  const source: unknown = event instanceof CustomEvent ? event.detail : undefined;
  patchHistory(HistoryAction.Push, source === 'bottom_nav' || source === 'home_actions' ? source : undefined);
  notifyListeners();
}
function handleReplacestate(event: Event) {
  clearPendingEdgeSwipe();
  const source: unknown = event instanceof CustomEvent ? event.detail : undefined;
  patchHistory(HistoryAction.Replace, source === 'edge_swipe' ? source : undefined);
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
    const previousHref = window.location.href;
    const result = original.apply(this, args.slice(0, 3));
    if (eventType === HistoryAction.Push) previousPushHref = previousHref;

    const detail = eventType === HistoryAction.Push || previousHref !== window.location.href ? args[3] : undefined;
    const event = new CustomEvent(eventType, { detail });
    (event as any).state = args[0];
    window.dispatchEvent(event);

    return result;
  };
}
