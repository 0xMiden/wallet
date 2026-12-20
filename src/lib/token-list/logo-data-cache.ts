import {
  isPngDataUrl,
  isVerifiedTokenLogoUrl,
  isVerifiedTokenLogoUrlForFaucet,
  MAX_CACHED_SIDEBAR_LOGOS,
  MAX_LOGO_PNG_BYTES,
  MAX_TOTAL_LOGO_DATA_URL_CHARS,
  NORMALIZED_FAUCET_ID_RE,
  type SidebarHomeLogos
} from 'lib/extension/sidebar-home-logos';
import { createListenerSet } from 'lib/listener-set';
import { normalizedFaucetId } from 'lib/miden/swap/tokens';
import { getEffectiveNetworkName, subscribeEffectiveEndpoints } from 'lib/miden-chain/effective-endpoints';
import { isExtension } from 'lib/platform';
import { u8ToB64 } from 'lib/shared/helpers';
import { WalletStatus } from 'lib/shared/types';
import { onStorageCleared } from 'lib/storage-cleared';
import { useWalletStore } from 'lib/store';

const FAILED_COOLDOWN_MS = 30_000;
const LOGO_FETCH_TIMEOUT_MS = 10_000;
const MAX_WARN_LOGS = 20;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const uriToDataUrl = new Map<string, string>();
const warmHydratedUris = new Set<string>();
let totalDataUrlChars = 0;
const faucetLogosByNetwork = new Map<string, Map<string, string>>();
const inFlight = new Map<string, Promise<string | undefined>>();
const inFlightControllers = new Map<string, AbortController>();
const failedUntil = new Map<string, number>();
let listeners = createListenerSet();
let hydratedWarmRef: object | null = null;
let lastObservedNetwork: string | null =
  typeof getEffectiveNetworkName === 'function' ? getEffectiveNetworkName() : null;
let warnLogCount = 0;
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

function isSidepanelContext(): boolean {
  return isExtension() && typeof window !== 'undefined' && window.location?.pathname === '/sidepanel.html';
}

function isWarmWindowScopeMatch(entry: NonNullable<Window['sidebarWarmLogos']>, networkName: string): boolean {
  if (entry.networkName !== networkName) return false;
  if (typeof useWalletStore?.getState === 'function') {
    const state = useWalletStore.getState();
    if (state?.status !== WalletStatus.Ready) return false;
    const currentAccountId = state.currentAccount?.publicKey;
    if (!currentAccountId || entry.accountId !== currentAccountId) return false;
  }
  return true;
}

function abortInFlightUri(uri: string): void {
  const controller = inFlightControllers.get(uri);
  inFlight.delete(uri);
  inFlightControllers.delete(uri);
  controller?.abort();
}

function recordFailedUntil(uri: string): void {
  failedUntil.delete(uri);
  if (failedUntil.size >= MAX_CACHED_SIDEBAR_LOGOS) {
    const oldest = failedUntil.keys().next().value;
    if (oldest !== undefined) failedUntil.delete(oldest);
  }
  failedUntil.set(uri, Date.now() + FAILED_COOLDOWN_MS);
}

function warnLogoFailure(uri: string, error: unknown): void {
  if (warnLogCount >= MAX_WARN_LOGS) return;
  warnLogCount += 1;
  const reason = error instanceof Error ? error.message : String(error);
  console.warn(`[logo-data-cache] failed to cache ${uri}: ${reason}`);
}

function cancelBody(res: Response): void {
  void res.body?.cancel?.().catch(() => undefined);
}

async function readCappedPngBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel?.().catch(() => undefined);
        throw new Error(`logo too large: ${total}`);
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
  return new Uint8Array(await res.arrayBuffer());
}

function isUriReferenced(uri: string): boolean {
  for (const entries of faucetLogosByNetwork.values()) {
    for (const mappedUri of entries.values()) {
      if (mappedUri === uri) return true;
    }
  }
  return false;
}

function removeFaucetEntriesForUri(uri: string): boolean {
  let removed = false;
  for (const [network, entries] of faucetLogosByNetwork) {
    for (const [faucetId, mappedUri] of entries) {
      if (mappedUri === uri) {
        entries.delete(faucetId);
        removed = true;
      }
    }
    if (entries.size === 0) faucetLogosByNetwork.delete(network);
  }
  return removed;
}

function deleteCachedUri(uri: string): boolean {
  let removed = false;
  const existing = uriToDataUrl.get(uri);
  if (existing !== undefined) {
    uriToDataUrl.delete(uri);
    totalDataUrlChars -= existing.length;
    removed = true;
  }
  warmHydratedUris.delete(uri);
  if (removeFaucetEntriesForUri(uri)) removed = true;
  return removed;
}

function setFaucetLogo(networkName: string, faucetId: string, uri: string): boolean {
  const key = normalizedFaucetId(faucetId);
  let networkMap = faucetLogosByNetwork.get(networkName);
  if (!networkMap) {
    networkMap = new Map();
    faucetLogosByNetwork.set(networkName, networkMap);
  }
  if (networkMap.get(key) === uri) return false;
  networkMap.set(key, uri);
  return true;
}

function storeCachedLogo(
  networkName: string,
  faucetId: string,
  uri: string,
  dataUrl: string,
  evict: boolean
): { stored: boolean; changed: boolean } {
  const key = normalizedFaucetId(faucetId);
  if (!isVerifiedTokenLogoUrlForFaucet(key, uri) || !isPngDataUrl(dataUrl)) {
    return { stored: false, changed: false };
  }
  const existing = uriToDataUrl.get(uri);
  if (existing !== undefined) {
    if (!evict || existing === dataUrl) {
      if (evict) warmHydratedUris.delete(uri);
      const mappingChanged = setFaucetLogo(networkName, key, uri);
      return { stored: true, changed: evict ? mappingChanged : false };
    }
    // Replace existing URI entry before checking capacity for the updated length.
    uriToDataUrl.delete(uri);
    totalDataUrlChars -= existing.length;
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
  if (evict) warmHydratedUris.delete(uri);
  setFaucetLogo(networkName, key, uri);
  return { stored: true, changed: true };
}

function readWarmWindowLogos(networkName: string): void {
  if (typeof window === 'undefined') return;
  const entry = window.sidebarWarmLogos;
  if (!entry || !isWarmWindowScopeMatch(entry, networkName)) return;
  if (entry !== hydratedWarmRef) {
    hydratedWarmRef = entry;
    for (const [faucetId, logo] of Object.entries(entry.logos ?? {})) {
      if (!logo || typeof logo !== 'object' || !NORMALIZED_FAUCET_ID_RE.test(faucetId)) continue;
      if (!isVerifiedTokenLogoUrlForFaucet(normalizedFaucetId(faucetId), logo.uri) || !isPngDataUrl(logo.dataUrl)) {
        continue;
      }
      if (isFailed(logo.uri)) continue;
      const wasPresent = uriToDataUrl.has(logo.uri);
      const { stored } = storeCachedLogo(networkName, faucetId, logo.uri, logo.dataUrl, false);
      if (stored && !wasPresent) warmHydratedUris.add(logo.uri);
      if (!stored && uriToDataUrl.size >= MAX_CACHED_SIDEBAR_LOGOS) break;
    }
  }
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
    return faucetId !== undefined && isVerifiedTokenLogoUrlForFaucet(normalizedFaucetId(faucetId), listedLogo)
      ? uriToDataUrl.get(listedLogo)
      : undefined;
  }
  if (tokenListSettled || faucetId === undefined) return undefined;
  const uri = faucetLogosByNetwork.get(networkName)?.get(normalizedFaucetId(faucetId));
  return uri ? uriToDataUrl.get(uri) : undefined;
}

export function evictCachedLogoDataUrl(dataUrl: string): void {
  if (!dataUrl) return;
  const evictedUris: string[] = [];
  for (const [uri, cached] of uriToDataUrl) {
    if (cached === dataUrl) evictedUris.push(uri);
  }
  let removed = evictedUris.length > 0;
  const activeNetwork = typeof getEffectiveNetworkName === 'function' ? getEffectiveNetworkName() : '';
  for (const uri of evictedUris) {
    abortInFlightUri(uri);
    deleteCachedUri(uri);
    recordFailedUntil(uri);
  }
  if (
    typeof window !== 'undefined' &&
    window.sidebarWarmLogos?.logos &&
    isWarmWindowScopeMatch(window.sidebarWarmLogos, activeNetwork)
  ) {
    const { logos } = window.sidebarWarmLogos;
    for (const [faucetId, entry] of Object.entries(logos)) {
      const validEntry = Boolean(
        entry &&
        typeof entry === 'object' &&
        NORMALIZED_FAUCET_ID_RE.test(faucetId) &&
        isVerifiedTokenLogoUrlForFaucet(normalizedFaucetId(faucetId), entry.uri) &&
        isPngDataUrl(entry.dataUrl)
      );
      if (!validEntry) {
        delete logos[faucetId];
      } else if (entry.dataUrl === dataUrl) {
        abortInFlightUri(entry.uri);
        recordFailedUntil(entry.uri);
        delete logos[faucetId];
        removed = true;
      }
    }
    if (Object.keys(logos).length === 0) {
      delete window.sidebarWarmLogos;
      hydratedWarmRef = null;
    }
  }
  if (removed) listeners.notify();
}

export function warmTokenLogoDataUrl(networkName: string, faucetId: string, uri: string): Promise<string | undefined> {
  if (!isSidepanelContext() || !faucetId || !isVerifiedTokenLogoUrlForFaucet(normalizedFaucetId(faucetId), uri)) {
    return Promise.resolve(undefined);
  }
  readWarmWindowLogos(networkName);
  const cached = uriToDataUrl.get(uri);
  if (cached !== undefined && !warmHydratedUris.has(uri)) {
    if (setFaucetLogo(networkName, faucetId, uri)) listeners.notify();
    return Promise.resolve(cached);
  }
  if (isFailed(uri)) return Promise.resolve(undefined);
  const pending = inFlight.get(uri);
  if (pending) {
    const startedEpoch = cacheEpoch;
    return pending.then(dataUrl => {
      if (!(dataUrl && startedEpoch === cacheEpoch && uriToDataUrl.get(uri) === dataUrl)) {
        return undefined;
      }
      if (setFaucetLogo(networkName, faucetId, uri)) {
        listeners.notify();
      }
      return dataUrl;
    });
  }

  const startedEpoch = cacheEpoch;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException(`Request timed out after ${LOGO_FETCH_TIMEOUT_MS} ms`, 'TimeoutError')),
    LOGO_FETCH_TIMEOUT_MS
  );
  inFlightControllers.set(uri, controller);
  let settled = false;
  const task = (async (): Promise<string | undefined> => {
    let result: string | undefined;
    let shouldNotify = false;
    try {
      const res = await fetch(uri, {
        mode: 'cors',
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal
      });
      if (!res.ok) {
        cancelBody(res);
        throw new Error(`logo fetch failed: ${res.status}`);
      }
      const mediaType = (res.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
      if (mediaType !== 'image/png') {
        cancelBody(res);
        throw new Error(`unexpected content-type: ${mediaType}`);
      }
      const rawLength = res.headers.get('content-length');
      if (rawLength !== null) {
        const contentLength = Number(rawLength);
        if (Number.isFinite(contentLength) && contentLength > MAX_LOGO_PNG_BYTES) {
          cancelBody(res);
          throw new Error(`logo too large: ${contentLength}`);
        }
      }
      const bytes = await readCappedPngBytes(res, MAX_LOGO_PNG_BYTES);
      if (bytes.byteLength <= PNG_MAGIC.length || bytes.byteLength > MAX_LOGO_PNG_BYTES) {
        throw new Error(`invalid logo byte length: ${bytes.byteLength}`);
      }
      for (let i = 0; i < PNG_MAGIC.length; i += 1) {
        if (bytes[i] !== PNG_MAGIC[i]) throw new Error('invalid png magic');
      }
      const dataUrl = `data:image/png;base64,${u8ToB64(bytes)}`;
      if (startedEpoch !== cacheEpoch || inFlightControllers.get(uri) !== controller || isFailed(uri)) return undefined;
      const { stored, changed } = storeCachedLogo(networkName, faucetId, uri, dataUrl, true);
      shouldNotify = stored && changed;
      result = stored ? dataUrl : undefined;
    } catch (error) {
      if (startedEpoch === cacheEpoch && inFlightControllers.get(uri) === controller) {
        recordFailedUntil(uri);
        warnLogoFailure(uri, error);
      }
      return undefined;
    } finally {
      settled = true;
      clearTimeout(timer);
      if (inFlightControllers.get(uri) === controller) {
        inFlight.delete(uri);
        inFlightControllers.delete(uri);
      }
    }
    if (shouldNotify) listeners.notify();
    return result;
  })();

  if (!settled) inFlight.set(uri, task);
  return task;
}

export function snapshotSidebarLogos(
  networkName: string,
  settledLogos?: Map<string, string> | null
): SidebarHomeLogos | undefined {
  readWarmWindowLogos(networkName);
  const entries = faucetLogosByNetwork.get(networkName);
  if (settledLogos !== undefined) {
    const normalizedSettled = new Map<string, string>();
    if (settledLogos) {
      for (const [id, uri] of settledLogos) {
        normalizedSettled.set(normalizedFaucetId(id), uri);
      }
    }
    if (
      typeof window !== 'undefined' &&
      window.sidebarWarmLogos?.logos &&
      window.sidebarWarmLogos === hydratedWarmRef &&
      isWarmWindowScopeMatch(window.sidebarWarmLogos, networkName)
    ) {
      const { logos } = window.sidebarWarmLogos;
      for (const [faucetId, entry] of Object.entries(logos)) {
        const key = normalizedFaucetId(faucetId);
        if (!entry || normalizedSettled.get(key) !== entry.uri) {
          delete logos[faucetId];
        }
      }
      if (Object.keys(logos).length === 0) {
        delete window.sidebarWarmLogos;
        hydratedWarmRef = null;
      }
    }
    if (!entries || entries.size === 0) return undefined;
    const removedUris = new Set<string>();
    for (const [faucetId, uri] of entries) {
      if (normalizedSettled.get(faucetId) !== uri) {
        entries.delete(faucetId);
        removedUris.add(uri);
      }
    }
    if (entries.size === 0) faucetLogosByNetwork.delete(networkName);
    for (const uri of removedUris) {
      if (!isUriReferenced(uri)) {
        const existing = uriToDataUrl.get(uri);
        if (existing !== undefined) {
          uriToDataUrl.delete(uri);
          warmHydratedUris.delete(uri);
          totalDataUrlChars -= existing.length;
        }
      }
    }
    if (entries.size === 0) return undefined;
  } else if (!entries || entries.size === 0) {
    return undefined;
  }
  const snapshot: SidebarHomeLogos = {};
  let count = 0;
  let totalChars = 0;
  for (const [faucetId, uri] of entries) {
    if (count >= MAX_CACHED_SIDEBAR_LOGOS) break;
    const dataUrl = uriToDataUrl.get(uri);
    if (!dataUrl || !NORMALIZED_FAUCET_ID_RE.test(faucetId) || !isVerifiedTokenLogoUrlForFaucet(faucetId, uri)) {
      continue;
    }
    if (!isPngDataUrl(dataUrl) || totalChars + dataUrl.length > MAX_TOTAL_LOGO_DATA_URL_CHARS) continue;
    snapshot[faucetId] = { uri, dataUrl };
    count += 1;
    totalChars += dataUrl.length;
  }
  return count > 0 ? snapshot : undefined;
}

export function onTokenLogoCached(listener: () => void): () => void {
  return listeners.subscribe(() => {
    try {
      listener();
    } catch (error) {
      console.warn('[logo-data-cache] listener threw:', error);
    }
  });
}

export function clearWarmSidebarLogos(): void {
  cacheEpoch += 1;
  for (const controller of inFlightControllers.values()) controller.abort();
  inFlightControllers.clear();
  inFlight.clear();
  uriToDataUrl.clear();
  warmHydratedUris.clear();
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
  listeners = createListenerSet();
  warnLogCount = 0;
  lastObservedNetwork = typeof getEffectiveNetworkName === 'function' ? getEffectiveNetworkName() : null;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('online', () => {
    failedUntil.clear();
  });
  window.addEventListener('sidebar-warm-logos-cleared', () => {
    let removed = false;
    for (const uri of [...warmHydratedUris]) {
      if (deleteCachedUri(uri)) removed = true;
    }
    hydratedWarmRef = null;
    if (removed) listeners.notify();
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
    const networkChanged = lastObservedNetwork !== null && activeNetwork !== lastObservedNetwork;
    lastObservedNetwork = activeNetwork;
    const hasState =
      uriToDataUrl.size > 0 || faucetLogosByNetwork.size > 0 || inFlight.size > 0 || failedUntil.size > 0;
    if ((warmNetwork && activeNetwork !== warmNetwork) || hasOtherNetwork || (networkChanged && hasState)) {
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
