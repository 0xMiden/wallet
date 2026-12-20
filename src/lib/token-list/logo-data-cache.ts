import {
  isPngDataUrl,
  isVerifiedTokenLogoUrl,
  MAX_CACHED_SIDEBAR_LOGOS,
  MAX_LOGO_PNG_BYTES,
  MAX_TOTAL_LOGO_DATA_URL_CHARS,
  type SidebarCachedLogo,
  type SidebarHomeLogos
} from 'lib/extension/sidebar-home-logos';
import { normalizedFaucetId } from 'lib/miden/swap/tokens';
import { getEffectiveNetworkName, subscribeEffectiveEndpoints } from 'lib/miden-chain/effective-endpoints';
import { isExtension } from 'lib/platform';
import { WalletStatus } from 'lib/shared/types';
import { onStorageCleared } from 'lib/storage-cleared';
import { useWalletStore } from 'lib/store';

const FAILED_COOLDOWN_MS = 30_000;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const uriToDataUrl = new Map<string, string>();
let totalDataUrlChars = 0;
const faucetLogosByNetwork = new Map<string, Map<string, SidebarCachedLogo>>();
const inFlight = new Map<string, Promise<string | undefined>>();
const failedUntil = new Map<string, number>();
const listeners = new Set<() => void>();
let hydratedWarmRef: object | null = null;
let cacheEpoch = 0;

function isFailed(uri: string): boolean {
  const until = failedUntil.get(uri);
  if (until === undefined) return false;
  if (until <= Date.now()) {
    failedUntil.delete(uri);
    return false;
  }
  return true;
}

function removeFaucetEntriesForUri(uri: string): void {
  for (const [network, entries] of faucetLogosByNetwork) {
    for (const [faucetId, logo] of entries) {
      if (logo.uri === uri) entries.delete(faucetId);
    }
    if (entries.size === 0) faucetLogosByNetwork.delete(network);
  }
}

function deleteCachedUri(uri: string): void {
  const existing = uriToDataUrl.get(uri);
  if (existing !== undefined) {
    uriToDataUrl.delete(uri);
    totalDataUrlChars -= existing.length;
  }
  removeFaucetEntriesForUri(uri);
}

function setFaucetLogo(networkName: string, faucetId: string, uri: string, dataUrl: string): void {
  let networkMap = faucetLogosByNetwork.get(networkName);
  if (!networkMap) {
    networkMap = new Map();
    faucetLogosByNetwork.set(networkName, networkMap);
  }
  networkMap.set(normalizedFaucetId(faucetId), { uri, dataUrl });
}

function storeCachedLogo(
  networkName: string,
  faucetId: string,
  uri: string,
  dataUrl: string,
  evict: boolean
): { stored: boolean; changed: boolean } {
  if (!isVerifiedTokenLogoUrl(uri) || !isPngDataUrl(dataUrl)) {
    return { stored: false, changed: false };
  }
  const existing = uriToDataUrl.get(uri);
  if (existing !== undefined) {
    if (!evict) {
      setFaucetLogo(networkName, faucetId, uri, existing);
      return { stored: true, changed: false };
    }
    if (existing === dataUrl) {
      setFaucetLogo(networkName, faucetId, uri, existing);
      return { stored: true, changed: false };
    }
    // Replace existing URI entry before checking capacity for the updated length.
    uriToDataUrl.delete(uri);
    totalDataUrlChars -= existing.length;
  }

  if (dataUrl.length > MAX_TOTAL_LOGO_DATA_URL_CHARS) {
    return { stored: false, changed: false };
  }

  if (evict) {
    while (
      uriToDataUrl.size >= MAX_CACHED_SIDEBAR_LOGOS ||
      totalDataUrlChars + dataUrl.length > MAX_TOTAL_LOGO_DATA_URL_CHARS
    ) {
      const oldestUri = uriToDataUrl.keys().next().value;
      if (oldestUri === undefined) break;
      deleteCachedUri(oldestUri);
    }
  } else if (
    uriToDataUrl.size >= MAX_CACHED_SIDEBAR_LOGOS ||
    totalDataUrlChars + dataUrl.length > MAX_TOTAL_LOGO_DATA_URL_CHARS
  ) {
    return { stored: false, changed: false };
  }

  uriToDataUrl.set(uri, dataUrl);
  totalDataUrlChars += dataUrl.length;
  setFaucetLogo(networkName, faucetId, uri, dataUrl);
  return { stored: true, changed: true };
}

function readWarmWindowLogos(networkName: string): SidebarHomeLogos | null {
  if (typeof window === 'undefined') return null;
  const entry = window.sidebarWarmLogos;
  if (!entry || entry.networkName !== networkName) return null;
  if (typeof useWalletStore?.getState === 'function') {
    const state = useWalletStore.getState();
    if (state?.status !== WalletStatus.Ready) return null;
    const currentAccountId = state.currentAccount?.publicKey;
    if (currentAccountId && entry.accountId !== currentAccountId) return null;
  }
  if (entry !== hydratedWarmRef) {
    hydratedWarmRef = entry;
    for (const [faucetId, logo] of Object.entries(entry.logos ?? {})) {
      if (!logo || typeof logo !== 'object') continue;
      if (!isVerifiedTokenLogoUrl(logo.uri) || !isPngDataUrl(logo.dataUrl)) continue;
      if (isFailed(logo.uri)) continue;
      const { stored } = storeCachedLogo(networkName, faucetId, logo.uri, logo.dataUrl, false);
      if (!stored && uriToDataUrl.size >= MAX_CACHED_SIDEBAR_LOGOS) break;
    }
  }
  return entry.logos;
}

function encodeBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function notifyListeners(): void {
  for (const listener of [...listeners]) listener();
}

export function resolveCachedLogoDataUrl(uri: string): string | undefined {
  if (!isVerifiedTokenLogoUrl(uri)) return undefined;
  return uriToDataUrl.get(uri);
}

export function peekWarmTokenLogo(
  networkName: string,
  faucetId: string | undefined,
  listedLogo: string | undefined,
  tokenListSettled: boolean
): string | undefined {
  readWarmWindowLogos(networkName);
  if (listedLogo !== undefined) {
    return isVerifiedTokenLogoUrl(listedLogo) ? uriToDataUrl.get(listedLogo) : undefined;
  }
  if (tokenListSettled || faucetId === undefined) return undefined;
  const entry = faucetLogosByNetwork.get(networkName)?.get(normalizedFaucetId(faucetId));
  return entry ? uriToDataUrl.get(entry.uri) : undefined;
}

export function evictCachedLogoDataUrl(dataUrl: string): void {
  if (!dataUrl) return;
  const evictedUris: string[] = [];
  for (const [uri, cached] of uriToDataUrl) {
    if (cached === dataUrl) evictedUris.push(uri);
  }
  const now = Date.now();
  for (const uri of evictedUris) {
    deleteCachedUri(uri);
    failedUntil.set(uri, now + FAILED_COOLDOWN_MS);
  }
  if (typeof window !== 'undefined' && window.sidebarWarmLogos?.logos) {
    const { logos } = window.sidebarWarmLogos;
    for (const [faucetId, entry] of Object.entries(logos)) {
      if (!entry || entry.dataUrl === dataUrl || !isVerifiedTokenLogoUrl(entry.uri) || !isPngDataUrl(entry.dataUrl)) {
        delete logos[faucetId];
      }
    }
    if (Object.keys(logos).length === 0) {
      delete window.sidebarWarmLogos;
      hydratedWarmRef = null;
    }
  }
}

export function warmTokenLogoDataUrl(networkName: string, faucetId: string, uri: string): Promise<string | undefined> {
  if (!isExtension() || !faucetId || !isVerifiedTokenLogoUrl(uri)) {
    return Promise.resolve(undefined);
  }
  readWarmWindowLogos(networkName);
  const cached = uriToDataUrl.get(uri);
  if (cached !== undefined) {
    setFaucetLogo(networkName, faucetId, uri, cached);
    return Promise.resolve(cached);
  }
  if (isFailed(uri)) return Promise.resolve(undefined);
  const pending = inFlight.get(uri);
  if (pending) {
    const startedEpoch = cacheEpoch;
    return pending.then(dataUrl => {
      if (dataUrl && startedEpoch === cacheEpoch && uriToDataUrl.get(uri) === dataUrl) {
        setFaucetLogo(networkName, faucetId, uri, dataUrl);
      }
      return dataUrl;
    });
  }

  const startedEpoch = cacheEpoch;
  let task!: Promise<string | undefined>;
  task = (async (): Promise<string | undefined> => {
    try {
      const res = await fetch(uri, { mode: 'cors', credentials: 'omit' });
      if (!res.ok) throw new Error(`logo fetch failed: ${res.status}`);
      const mediaType = (res.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
      if (mediaType !== 'image/png') throw new Error(`unexpected content-type: ${mediaType}`);
      const rawLength = res.headers.get('content-length');
      if (rawLength !== null) {
        const contentLength = Number(rawLength);
        if (Number.isFinite(contentLength) && contentLength > MAX_LOGO_PNG_BYTES) {
          throw new Error(`logo too large: ${contentLength}`);
        }
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength <= PNG_MAGIC.length || bytes.byteLength > MAX_LOGO_PNG_BYTES) {
        throw new Error(`invalid logo byte length: ${bytes.byteLength}`);
      }
      for (let i = 0; i < PNG_MAGIC.length; i += 1) {
        if (bytes[i] !== PNG_MAGIC[i]) throw new Error('invalid png magic');
      }
      const dataUrl = `data:image/png;base64,${encodeBase64(bytes)}`;
      if (!isPngDataUrl(dataUrl)) throw new Error('invalid png data url');
      if (startedEpoch !== cacheEpoch) return undefined;
      const { stored, changed } = storeCachedLogo(networkName, faucetId, uri, dataUrl, true);
      if (stored && changed) notifyListeners();
      return stored ? dataUrl : undefined;
    } catch {
      if (startedEpoch === cacheEpoch) {
        failedUntil.set(uri, Date.now() + FAILED_COOLDOWN_MS);
      }
      return undefined;
    } finally {
      if (inFlight.get(uri) === task) inFlight.delete(uri);
    }
  })();

  inFlight.set(uri, task);
  return task;
}

export function snapshotSidebarLogos(networkName: string): SidebarHomeLogos | undefined {
  readWarmWindowLogos(networkName);
  const entries = faucetLogosByNetwork.get(networkName);
  if (!entries || entries.size === 0) return undefined;
  const snapshot: SidebarHomeLogos = {};
  let count = 0;
  let totalChars = 0;
  for (const [faucetId, logo] of entries) {
    if (count >= MAX_CACHED_SIDEBAR_LOGOS) break;
    const dataUrl = uriToDataUrl.get(logo.uri);
    if (!dataUrl || !isVerifiedTokenLogoUrl(logo.uri) || !isPngDataUrl(dataUrl)) continue;
    if (totalChars + dataUrl.length > MAX_TOTAL_LOGO_DATA_URL_CHARS) continue;
    snapshot[faucetId] = { uri: logo.uri, dataUrl };
    count += 1;
    totalChars += dataUrl.length;
  }
  return count > 0 ? snapshot : undefined;
}

export function onTokenLogoCached(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function clearWarmSidebarLogos(): void {
  cacheEpoch += 1;
  uriToDataUrl.clear();
  totalDataUrlChars = 0;
  faucetLogosByNetwork.clear();
  failedUntil.clear();
  hydratedWarmRef = null;
  if (typeof window !== 'undefined' && window.sidebarWarmLogos) {
    delete window.sidebarWarmLogos;
  }
}

export function resetTokenLogoDataCache(): void {
  clearWarmSidebarLogos();
  inFlight.clear();
  listeners.clear();
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('online', () => {
    failedUntil.clear();
  });
}
if (typeof onStorageCleared === 'function') {
  onStorageCleared(() => clearWarmSidebarLogos());
}
if (typeof subscribeEffectiveEndpoints === 'function') {
  subscribeEffectiveEndpoints(() => {
    if (typeof getEffectiveNetworkName !== 'function') return;
    const activeNetwork = getEffectiveNetworkName();
    const warmNetwork = typeof window !== 'undefined' ? window.sidebarWarmLogos?.networkName : undefined;
    const hasOtherNetwork = [...faucetLogosByNetwork.keys()].some(network => network !== activeNetwork);
    if ((warmNetwork && activeNetwork !== warmNetwork) || hasOtherNetwork) {
      clearWarmSidebarLogos();
    }
  });
}
if (typeof useWalletStore?.subscribe === 'function') {
  useWalletStore.subscribe(
    s => s.status,
    (status, prevStatus) => {
      if (status === WalletStatus.Locked || (prevStatus === WalletStatus.Ready && status !== WalletStatus.Ready)) {
        clearWarmSidebarLogos();
      }
    }
  );
  useWalletStore.subscribe(
    s => s.currentAccount?.publicKey ?? null,
    (nextAccountId, prevAccountId) => {
      const warmAccountId = typeof window !== 'undefined' ? window.sidebarWarmLogos?.accountId : undefined;
      if (
        (prevAccountId && nextAccountId !== prevAccountId) ||
        (nextAccountId && warmAccountId && warmAccountId !== nextAccountId)
      ) {
        clearWarmSidebarLogos();
      }
    }
  );
}
