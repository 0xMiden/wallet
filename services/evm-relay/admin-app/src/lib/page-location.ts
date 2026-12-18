// The tab of the page in the URL hash (page-hash.ts has the rule). The hash is the only state: a tab change sets the
// hash, so a reload keeps the tab, the Back button goes to the tab before, and a link can open a tab and a chain.
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { pageHash, parsePageHash, type PageLocation, type PageTab } from './page-hash';

/** How long the element of a linked chain stays marked. */
const CHAIN_MARK_MS = 2400;

function subscribe(listener: () => void): () => void {
  window.addEventListener('hashchange', listener);
  return () => window.removeEventListener('hashchange', listener);
}

function hashNow(): string {
  return window.location.hash;
}

export interface PageLocationState extends PageLocation {
  /** The raw hash. A new value is a new visit: the linked chain is shown again. */
  hash: string;
}

/** The tab and the linked chain of the URL hash. The component renders again on each hash change. */
export function usePageLocation(): PageLocationState {
  const hash = useSyncExternalStore(subscribe, hashNow);
  return useMemo(() => ({ ...parsePageHash(hash), hash }), [hash]);
}

/**
 * Open a tab, and optionally a chain in it. This adds a history entry, so the Back button goes to the tab before. A
 * tab change with no chain starts at the top of the page.
 */
export function openTab(tab: PageTab, chainId: number | null = null): void {
  const next = pageHash(tab, chainId);
  if (window.location.hash === next) return;
  window.location.hash = next;
  if (chainId === null) window.scrollTo({ top: 0 });
}

function visible(element: Element): element is HTMLElement {
  return element instanceof HTMLElement && element.getClientRects().length > 0;
}

/**
 * The chain that a link names, on a tab that shows it: scroll its element (`data-chain-target="<id>"`) into view,
 * give it the focus, and mark it for CHAIN_MARK_MS. Returns the chain to mark now, or null.
 * @param active the tab of the caller is the tab of the hash
 * @param ready the elements of the chains are on the page (the first overview read is done)
 */
export function useChainTarget(location: PageLocationState, active: boolean, ready: boolean): number | null {
  const [marked, setMarked] = useState<number | null>(null);
  const [shownFor, setShownFor] = useState<string | null>(null);
  const { chainId, hash } = location;

  useEffect(() => {
    if (!active || !ready || chainId === null || shownFor === hash) return;
    const element = [...document.querySelectorAll(`[data-chain-target="${chainId}"]`)].find(visible);
    setShownFor(hash);
    if (element === undefined) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    element.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
    element.focus({ preventScroll: true });
    setMarked(chainId);
  }, [active, ready, chainId, hash, shownFor]);

  useEffect(() => {
    if (marked === null) return undefined;
    const timer = window.setTimeout(() => setMarked(null), CHAIN_MARK_MS);
    return () => window.clearTimeout(timer);
  }, [marked]);

  return marked;
}
