// The tab of the page and an optional chain, in the URL hash. Pure: no DOM access.
//
// The hash rule:
// - `#overview`, `#transactions`, `#configuration`: the tab. No hash, or a hash that names no tab: Overview.
// - `#<tab>/<chain id>`: the tab, and a chain to show in it (Overview: the chain card; Transactions: the chain of the
//   list; Configuration: the row of the chain). A chain id that is not a positive integer is ignored.
// - The tab name is case sensitive. Other parts after the chain id make the hash name no chain.

const PAGE_TABS = ['overview', 'transactions', 'configuration'] as const;

export type PageTab = (typeof PAGE_TABS)[number];

export interface PageLocation {
  tab: PageTab;
  /** The chain that the link names, or null. */
  chainId: number | null;
}

const DEFAULT_TAB: PageTab = 'overview';

const CHAIN_RE = /^[1-9][0-9]{0,15}$/;

export function isPageTab(value: string): value is PageTab {
  return PAGE_TABS.some(tab => tab === value);
}

/** The tab and the chain of a hash (`location.hash`, with or without the `#`). */
export function parsePageHash(hash: string): PageLocation {
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  const [name = '', chain, ...rest] = body.split('/');
  if (!isPageTab(name)) return { tab: DEFAULT_TAB, chainId: null };
  if (chain === undefined || rest.length > 0 || !CHAIN_RE.test(chain)) return { tab: name, chainId: null };
  const chainId = Number(chain);
  return { tab: name, chainId: Number.isSafeInteger(chainId) ? chainId : null };
}

/** The hash of a tab and an optional chain: `#configuration/8453`. */
export function pageHash(tab: PageTab, chainId: number | null = null): string {
  return chainId === null ? `#${tab}` : `#${tab}/${chainId}`;
}
