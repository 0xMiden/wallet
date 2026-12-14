import { App } from '@capacitor/app';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';

import { hasExtensionRuntime } from 'lib/platform';
import { PLATFORM_RESET_STORAGE_KEY } from 'lib/platform-auth/types';

import { DEFAULT_CLAIM_LINK_BASE_URL, parseClaimLinkUrl } from './payload';
import type { ParsedClaimLinkPayload } from './types';

export const CLAIM_LINK_HOST = 'bread.miden.xyz';
export const PENDING_CLAIM_LINK_KEY = 'bread:pending-claim-link';
export const PENDING_CLAIM_TAKEN_KEY = 'bread:pending-claim-taken';

const DEDUPE_MS = 2_000;
const MAX_TAKEN_HISTORY = 16;

export interface PendingClaimLink {
  url: string;
  payload: ParsedClaimLinkPayload;
}

type Listener = () => void;

const listeners = new Set<Listener>();
let pending: PendingClaimLink | null | undefined;
let pendingCreateRoute = false;
let lastDigest: string | null = null;
let lastAt = 0;
let discardGeneration = 0;
let stopCapture: (() => void) | null = null;
let captureRefs = 0;

const SCHEME_CLAIM_REGEX = /^com\.miden\.wallet:\/\/([^/?#]+)([^?#]*)(#.*)?$/i;
const SCHEME_CREATE_REGEX = /^com\.miden\.wallet:\/\/([^/?#]+)([^?#]*)(?:\?[^#]*)?(#.*)?$/i;
const CLAIM_DIGEST_REGEX = /^[0-9a-f]{64}$/;

function claimDigest(url: string): string {
  return bytesToHex(sha256(utf8ToBytes(url)));
}

function readStorage(key: string): string | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    // Environments without sessionStorage still hold in-memory state.
  }
}

function readTakenList(): string[] {
  const raw = readStorage(PENDING_CLAIM_TAKEN_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const history = new Set<string>();
      for (const item of parsed) {
        if (typeof item !== 'string') continue;
        const legacy = CLAIM_DIGEST_REGEX.test(item) ? null : parseIncomingClaimUrl(item);
        const digest = legacy ? claimDigest(legacy.url) : item;
        if (!CLAIM_DIGEST_REGEX.test(digest)) continue;
        history.delete(digest);
        history.add(digest);
      }
      const digests = [...history].slice(-MAX_TAKEN_HISTORY);
      const migrated = JSON.stringify(digests);
      if (migrated !== raw) writeStorage(PENDING_CLAIM_TAKEN_KEY, migrated);
      return digests;
    }
  } catch {
    // Rewrite corrupted taken list below.
  }
  writeStorage(PENDING_CLAIM_TAKEN_KEY, JSON.stringify([]));
  return [];
}

function recordTaken(digest: string): void {
  const existing = readTakenList().filter(item => item !== digest);
  existing.push(digest);
  if (existing.length > MAX_TAKEN_HISTORY) {
    existing.splice(0, existing.length - MAX_TAKEN_HISTORY);
  }
  writeStorage(PENDING_CLAIM_TAKEN_KEY, JSON.stringify(existing));
}

function unmarkTaken(digest: string): void {
  const filtered = readTakenList().filter(item => item !== digest);
  writeStorage(PENDING_CLAIM_TAKEN_KEY, filtered.length > 0 ? JSON.stringify(filtered) : null);
}

export function isRedPacketsCreateDeepLink(raw: string): boolean {
  if (!raw || typeof raw !== 'string') return false;
  const match = raw.trim().match(SCHEME_CREATE_REGEX);
  if (!match) return false;
  const host = match[1]!.toLowerCase();
  const path = match[2]!.replace(/\/+$/, '');
  return host === 'red-packets' && path === '/new';
}

export function getPendingCreateRedPacketRoute(): boolean {
  return pendingCreateRoute;
}

export function clearPendingCreateRedPacketRoute(): void {
  if (!pendingCreateRoute) return;
  pendingCreateRoute = false;
  notify();
}

/**
 * Parses an incoming universal link (`https://bread.miden.xyz/claim#v=1&p=...`) or custom scheme
 * (`com.miden.wallet://claim#v=1&p=...`), returning the canonical claim URL + decoded payload, or `null`.
 * Query-string payloads, userinfo/port spoofing, and foreign hosts are strictly refused.
 */
export function parseIncomingClaimUrl(raw: string): PendingClaimLink | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let hash = '';
  const schemeMatch = trimmed.match(SCHEME_CLAIM_REGEX);
  if (schemeMatch) {
    const rawHost = schemeMatch[1]!;
    const pathname = schemeMatch[2]!;
    if (rawHost.includes('@') || rawHost.includes(':')) return null;
    if (rawHost.toLowerCase() !== 'claim') return null;
    if (pathname !== '' && pathname !== '/') return null;
    hash = schemeMatch[3] ?? '';
  } else {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      return null;
    }

    const protocol = parsedUrl.protocol.toLowerCase();
    if (protocol !== 'https:') return null;
    if (parsedUrl.username !== '' || parsedUrl.password !== '' || parsedUrl.port !== '') return null;
    if (parsedUrl.search !== '') return null;
    if (parsedUrl.hostname.toLowerCase() !== CLAIM_LINK_HOST || parsedUrl.pathname !== '/claim') return null;
    hash = parsedUrl.hash;
  }

  if (!hash.startsWith('#')) return null;
  const params = new URLSearchParams(hash.slice(1));
  if (params.get('v') !== '1') return null;
  const rawPayload = params.get('p');
  if (!rawPayload) return null;

  const canonicalUrl = `${DEFAULT_CLAIM_LINK_BASE_URL}#v=1&p=${rawPayload}`;
  const payload = parseClaimLinkUrl(canonicalUrl);
  return payload ? { url: canonicalUrl, payload } : null;
}

function hydratePending(): PendingClaimLink | null {
  if (pending !== undefined) return pending;
  readTakenList();
  const stored = readStorage(PENDING_CLAIM_LINK_KEY);
  const parsed = stored ? parseIncomingClaimUrl(stored) : null;
  if (stored && !parsed) writeStorage(PENDING_CLAIM_LINK_KEY, null);
  pending = parsed;
  return pending;
}

function notify(): void {
  listeners.forEach(listener => listener());
}

/** Returns a referentially stable snapshot for `useSyncExternalStore`. */
export function getPendingClaimLink(): PendingClaimLink | null {
  return hydratePending();
}

export function subscribePendingClaimLink(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Accepts an incoming claim URL or iMessage composer create URL if valid. */
export function acceptClaimLink(
  rawUrl: string,
  now = Date.now(),
  options?: { fromLaunch?: boolean; fromPageLoad?: boolean }
): boolean {
  if (isRedPacketsCreateDeepLink(rawUrl)) {
    pendingCreateRoute = true;
    notify();
    return true;
  }
  const parsed = parseIncomingClaimUrl(rawUrl);
  if (!parsed) return false;

  const digest = claimDigest(parsed.url);
  const current = hydratePending();
  if (options?.fromLaunch && current !== null) {
    // Launch link arrived after a newer live link; suppress re-offering on reload once live link is taken.
    recordTaken(digest);
    return false;
  }
  if ((options?.fromLaunch || options?.fromPageLoad) && readTakenList().includes(digest)) return false;

  if (digest === lastDigest && now - lastAt < DEDUPE_MS) return false;

  if (current && current.url !== parsed.url) {
    recordTaken(claimDigest(current.url));
  }
  unmarkTaken(digest);

  lastDigest = digest;
  lastAt = now;
  pending = parsed;
  writeStorage(PENDING_CLAIM_LINK_KEY, parsed.url);
  notify();
  return true;
}

/** Atomically reads and clears the pending claim link so it is consumed at most once. */
export function takePendingClaimLink(): PendingClaimLink | null {
  const current = hydratePending();
  if (!current) return null;
  pending = null;
  writeStorage(PENDING_CLAIM_LINK_KEY, null);
  recordTaken(claimDigest(current.url));
  notify();
  return current;
}

export function clearPendingClaimLink(): void {
  void takePendingClaimLink();
}

export function discardPendingClaimLinksForWalletReplacement(): void {
  const current = hydratePending();
  if (current) recordTaken(claimDigest(current.url));
  discardGeneration += 1;
  const changed = current !== null || pendingCreateRoute;
  pending = null;
  pendingCreateRoute = false;
  lastDigest = null;
  lastAt = 0;
  if (readStorage(PENDING_CLAIM_LINK_KEY) !== null) writeStorage(PENDING_CLAIM_LINK_KEY, null);
  if (changed) notify();
}

const WEB_CLAIM_PATH_SUFFIXES = ['/index.html', '/fullpage.html', '/popup.html', '/sidepanel.html', '/claim'];

function isClaimEntryPath(pathname: string): boolean {
  return pathname === '/' || WEB_CLAIM_PATH_SUFFIXES.some(suffix => pathname.endsWith(suffix));
}

function checkWebLocationHash(fromPageLoad = false): void {
  if (typeof window === 'undefined' || !window.location) return;
  const hash = window.location.hash;
  if (!hash || !hash.includes('p=')) return;
  if (isClaimEntryPath(window.location.pathname)) {
    acceptClaimLink(`${DEFAULT_CLAIM_LINK_BASE_URL}${hash}`, Date.now(), { fromPageLoad });
  }
}

export function startClaimLinkCapture(): () => void {
  captureRefs += 1;
  if (!stopCapture) {
    let disposed = false;
    let listenerHandle: { remove: () => Promise<void> } | null = null;
    let stopReset: (() => void) | undefined;
    const launchGeneration = discardGeneration;

    checkWebLocationHash(true);
    const onHashChange = () => checkWebLocationHash();
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      // Capture phase runs before Woozie's bubble-phase popstate/Redirect rewrites an unrecognized `#v=1&p=` hash to `#/`.
      window.addEventListener('popstate', onHashChange, true);
      window.addEventListener('hashchange', onHashChange, true);
    }

    Promise.resolve(App.addListener('appUrlOpen', event => acceptClaimLink(event.url)))
      .then(handle => {
        if (disposed) void handle.remove();
        else listenerHandle = handle;
      })
      .catch(error => console.warn('[claim-links] appUrlOpen listener failed:', error));

    if (typeof hasExtensionRuntime === 'function' && hasExtensionRuntime()) {
      void import('lib/miden/front/storage')
        .then(async ({ fetchFromStorage, onStorageChanged }) => {
          if (disposed) return;
          let resetPending = false;
          let sawStorageChange = false;
          const observeReset = (marker: unknown) => {
            const wasPending = resetPending;
            resetPending = marker != null;
            if (resetPending || wasPending) discardPendingClaimLinksForWalletReplacement();
          };
          const subscription = onStorageChanged<unknown>(PLATFORM_RESET_STORAGE_KEY, marker => {
            sawStorageChange = true;
            observeReset(marker);
          });
          stopReset = subscription;
          await subscription.attached;
          const marker = await fetchFromStorage(PLATFORM_RESET_STORAGE_KEY);
          if (!disposed && !sawStorageChange) observeReset(marker);
        })
        .catch(() => console.warn('[claim-links] extension reset observation failed'));
    }

    Promise.resolve(App.getLaunchUrl())
      .then(launch => {
        if (!disposed && launch?.url) {
          if (launchGeneration === discardGeneration) {
            acceptClaimLink(launch.url, Date.now(), { fromLaunch: true });
          } else {
            const discarded = parseIncomingClaimUrl(launch.url);
            if (discarded) recordTaken(claimDigest(discarded.url));
          }
        }
      })
      .catch(error => console.warn('[claim-links] getLaunchUrl failed:', error));

    stopCapture = () => {
      disposed = true;
      stopReset?.();
      if (listenerHandle) {
        void listenerHandle.remove();
        listenerHandle = null;
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('popstate', onHashChange, true);
        window.removeEventListener('hashchange', onHashChange, true);
      }
    };
  }

  return () => {
    captureRefs = Math.max(0, captureRefs - 1);
    if (captureRefs === 0 && stopCapture) {
      const stop = stopCapture;
      stopCapture = null;
      stop();
    }
  };
}

export function __resetPendingClaimLinksForTest(): void {
  if (stopCapture) {
    stopCapture();
    stopCapture = null;
  }
  captureRefs = 0;
  pending = undefined;
  pendingCreateRoute = false;
  lastDigest = null;
  lastAt = 0;
  discardGeneration = 0;
  listeners.clear();
}
