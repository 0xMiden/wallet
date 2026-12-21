import {
  canonicalLogoFaucetKey,
  isPngDataUrl,
  isVerifiedTokenLogoUrl,
  isVerifiedTokenLogoUrlForFaucet,
  MAX_CACHED_SIDEBAR_LOGOS,
  MAX_LOGO_PNG_BYTES,
  MAX_TOTAL_LOGO_DATA_URL_CHARS,
  readSidebarHomeLogos,
  type SidebarHomeLogos,
  VERIFIED_TOKEN_LOGO_URL_RE
} from 'lib/extension/sidebar-home-logos';
import { createListenerSet } from 'lib/listener-set';
import { normalizedFaucetId } from 'lib/miden/swap/tokens';
import { getEffectiveNetworkName, subscribeEffectiveEndpoints } from 'lib/miden-chain/effective-endpoints';
import { isExtension } from 'lib/platform';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { u8ToB64 } from 'lib/shared/helpers';
import { WalletStatus } from 'lib/shared/types';
import { onStorageCleared } from 'lib/storage-cleared';
import { useWalletStore } from 'lib/store';

const FAILED_COOLDOWN_MS = 30_000;
const LOGO_FETCH_TIMEOUT_MS = 10_000;
const PERSIST_DEBOUNCE_MS = 50;
const MAX_WARN_LOGS = 20;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const PERSISTED_NETWORK_RE = /^(mainnet|testnet|devnet)$/;
export const SIDEBAR_TOKEN_LOGOS_STORAGE_KEY_PREFIX = 'sidebar_token_logos_v1:';

export function sidebarTokenLogosStorageKey(networkName: string): string {
  return `${SIDEBAR_TOKEN_LOGOS_STORAGE_KEY_PREFIX}${networkName}`;
}

const uriToDataUrl = new Map<string, string>();
const warmHydratedUris = new Set<string>();
let totalDataUrlChars = 0;
const faucetLogosByNetwork = new Map<string, Map<string, string>>();
const inFlight = new Map<string, Promise<string | undefined>>();
const inFlightControllers = new Map<string, AbortController>();
const inFlightNetworks = new Map<string, Set<string>>();
const failedUntil = new Map<string, number>();
const evictedFailedUntil = new Map<string, number>();
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingPersistNetworks = new Set<string>();
const persistedHydrateInFlight = new Map<string, Promise<void>>();
const persistedHydratedNetworks = new Set<string>();
const networkHydrateEpoch = new Map<string, number>();
const networkMutatedKeys = new Map<string, Set<string>>();
let listeners = createListenerSet();
let hydratedWarmRef: object | null = null;
let lastObservedNetwork: string | null = null;
let warnLogCount = 0;
let cacheEpoch = 0;

function bumpNetworkHydrateEpoch(networkName: string): void {
  networkHydrateEpoch.set(networkName, (networkHydrateEpoch.get(networkName) ?? 0) + 1);
}

function markKeyMutated(networkName: string, key: string): void {
  if (!networkName || !key) return;
  let keys = networkMutatedKeys.get(networkName);
  if (!keys) {
    keys = new Set();
    networkMutatedKeys.set(networkName, keys);
  }
  keys.add(key);
}

function isKeyMutatedInEpoch(networkName: string, key: string): boolean {
  return networkMutatedKeys.get(networkName)?.has(key) ?? false;
}

function isPersistableNetwork(networkName: string): boolean {
  return PERSISTED_NETWORK_RE.test(networkName);
}

function logoKeyOf(faucetId: string): string {
  return canonicalLogoFaucetKey(normalizedFaucetId(faucetId));
}

function buildValidatedLogoRecord(networkName: string, excludeWarmOnly: boolean): SidebarHomeLogos {
  const entries = faucetLogosByNetwork.get(networkName);
  const record: SidebarHomeLogos = {};
  if (!entries || entries.size === 0) return record;
  let count = 0;
  let totalChars = 0;
  for (const [faucetId, uri] of entries) {
    if (count >= MAX_CACHED_SIDEBAR_LOGOS) break;
    if (excludeWarmOnly && warmHydratedUris.has(uri)) continue;
    const dataUrl = uriToDataUrl.get(uri);
    const key = canonicalLogoFaucetKey(faucetId);
    if (!dataUrl || !key || !isVerifiedTokenLogoUrlForFaucet(key, uri)) continue;
    if (!isPngDataUrl(dataUrl) || totalChars + dataUrl.length > MAX_TOTAL_LOGO_DATA_URL_CHARS) continue;
    record[key] = { uri, dataUrl };
    count += 1;
    totalChars += dataUrl.length;
  }
  return record;
}

function clearPersistTimers(): void {
  for (const timer of persistTimers.values()) clearTimeout(timer);
  persistTimers.clear();
}

function schedulePersist(networkName: string): void {
  if (!isExtension() || !isPersistableNetwork(networkName)) return;
  if (typeof getStorageProvider !== 'function') return;
  if (!persistedHydratedNetworks.has(networkName)) {
    pendingPersistNetworks.add(networkName);
    void hydratePersistedTokenLogos(networkName);
    return;
  }
  const existing = persistTimers.get(networkName);
  if (existing !== undefined) clearTimeout(existing);
  const scheduledEpoch = cacheEpoch;
  const scheduledNetEpoch = networkHydrateEpoch.get(networkName) ?? 0;
  const timer = setTimeout(() => {
    persistTimers.delete(networkName);
    if (
      scheduledEpoch !== cacheEpoch ||
      scheduledNetEpoch !== (networkHydrateEpoch.get(networkName) ?? 0) ||
      !isExtension() ||
      !isPersistableNetwork(networkName) ||
      !persistedHydratedNetworks.has(networkName)
    ) {
      return;
    }
    const storageKey = sidebarTokenLogosStorageKey(networkName);
    const payload = buildValidatedLogoRecord(networkName, true);
    let provider;
    try {
      provider = getStorageProvider();
    } catch {
      return;
    }
    // Persist `{}` instead of remove() so Chrome never echoes `newValue: undefined` for self-evictions
    // and never leaks state when removing a missing key.
    void Promise.resolve(provider.set({ [storageKey]: payload })).catch(error => warnLogoFailure(storageKey, error));
  }, PERSIST_DEBOUNCE_MS);
  persistTimers.set(networkName, timer);
}

function isFailedIn(map: Map<string, number>, uri: string): boolean {
  const until = map.get(uri);
  if (until === undefined) return false;
  if (until <= Date.now()) {
    map.delete(uri);
    return false;
  }
  return true;
}

function isFailed(uri: string): boolean {
  return isFailedIn(failedUntil, uri);
}

function isEvictedFailed(uri: string): boolean {
  return isFailedIn(evictedFailedUntil, uri);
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
  inFlightNetworks.delete(uri);
  controller?.abort();
}

function recordFailedUntil(uri: string, evicted = false): void {
  const target = evicted ? evictedFailedUntil : failedUntil;
  target.delete(uri);
  if (target.size >= MAX_CACHED_SIDEBAR_LOGOS) {
    const oldest = target.keys().next().value;
    if (oldest !== undefined) target.delete(oldest);
  }
  target.set(uri, Date.now() + FAILED_COOLDOWN_MS);
  if (evicted) {
    failedUntil.delete(uri);
    if (failedUntil.size >= MAX_CACHED_SIDEBAR_LOGOS) {
      const oldest = failedUntil.keys().next().value;
      if (oldest !== undefined) failedUntil.delete(oldest);
    }
    failedUntil.set(uri, Date.now() + FAILED_COOLDOWN_MS);
  }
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

function removeFaucetEntriesForUri(uri: string, trackMutation = true): string[] {
  const affectedNetworks: string[] = [];
  for (const [network, entries] of faucetLogosByNetwork) {
    let removedHere = false;
    for (const [faucetId, mappedUri] of entries) {
      if (mappedUri === uri) {
        entries.delete(faucetId);
        if (trackMutation) markKeyMutated(network, canonicalLogoFaucetKey(faucetId));
        removedHere = true;
      }
    }
    if (removedHere) affectedNetworks.push(network);
    if (entries.size === 0) faucetLogosByNetwork.delete(network);
  }
  return affectedNetworks;
}

function deleteCachedUri(uri: string, trackMutation = true): { removed: boolean; affectedNetworks: string[] } {
  let removed = false;
  const existing = uriToDataUrl.get(uri);
  if (existing !== undefined) {
    uriToDataUrl.delete(uri);
    totalDataUrlChars -= existing.length;
    removed = true;
  }
  warmHydratedUris.delete(uri);
  const affectedNetworks = removeFaucetEntriesForUri(uri, trackMutation);
  if (affectedNetworks.length > 0) removed = true;
  return { removed, affectedNetworks };
}

function setFaucetLogo(networkName: string, faucetId: string, uri: string, trackMutation = true): boolean {
  const key = logoKeyOf(faucetId);
  if (!key) return false;
  let networkMap = faucetLogosByNetwork.get(networkName);
  if (!networkMap) {
    networkMap = new Map();
    faucetLogosByNetwork.set(networkName, networkMap);
  }
  if (networkMap.get(key) === uri) return false;
  networkMap.set(key, uri);
  if (trackMutation) markKeyMutated(networkName, key);
  return true;
}

function storeCachedLogo(
  networkName: string,
  faucetId: string,
  uri: string,
  dataUrl: string,
  evict: boolean,
  persistable: boolean
): { stored: boolean; changed: boolean; promoted: boolean } {
  const key = logoKeyOf(faucetId);
  if (!key || !isVerifiedTokenLogoUrlForFaucet(key, uri) || !isPngDataUrl(dataUrl)) {
    return { stored: false, changed: false, promoted: false };
  }
  const trackMutation = evict || persistable;
  const existing = uriToDataUrl.get(uri);
  if (existing !== undefined) {
    if (!evict || existing === dataUrl) {
      const promoted = persistable ? warmHydratedUris.delete(uri) : false;
      if (promoted) markKeyMutated(networkName, key);
      const mappingChanged = setFaucetLogo(networkName, key, uri, trackMutation);
      return { stored: true, changed: trackMutation ? mappingChanged : false, promoted };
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
    return { stored: false, changed: false, promoted: false };
  }

  uriToDataUrl.set(uri, dataUrl);
  totalDataUrlChars += dataUrl.length;
  const promoted = persistable ? warmHydratedUris.delete(uri) : false;
  if (promoted) markKeyMutated(networkName, key);
  setFaucetLogo(networkName, key, uri, trackMutation);
  return { stored: true, changed: true, promoted };
}

function readWarmWindowLogos(networkName: string): void {
  if (lastObservedNetwork === null) lastObservedNetwork = networkName;
  if (typeof window === 'undefined') return;
  const entry = window.sidebarWarmLogos;
  if (!entry || !isWarmWindowScopeMatch(entry, networkName)) return;
  if (entry !== hydratedWarmRef) {
    hydratedWarmRef = entry;
    const validated = readSidebarHomeLogos(entry.logos);
    if (!validated) return;
    for (const [key, logo] of Object.entries(validated)) {
      if (
        isEvictedFailed(logo.uri) ||
        faucetLogosByNetwork.get(networkName)?.has(key) ||
        isKeyMutatedInEpoch(networkName, key)
      ) {
        continue;
      }
      const wasPresent = uriToDataUrl.has(logo.uri);
      const { stored } = storeCachedLogo(networkName, key, logo.uri, logo.dataUrl, false, false);
      if (stored && !wasPresent) warmHydratedUris.add(logo.uri);
      if (!stored && uriToDataUrl.size >= MAX_CACHED_SIDEBAR_LOGOS) break;
    }
  }
}

export function hydratePersistedTokenLogos(networkName: string): Promise<void> {
  if (!isExtension() || !isPersistableNetwork(networkName) || typeof getStorageProvider !== 'function') {
    return Promise.resolve();
  }
  if (lastObservedNetwork === null) lastObservedNetwork = networkName;
  if (persistedHydratedNetworks.has(networkName)) return Promise.resolve();
  const pending = persistedHydrateInFlight.get(networkName);
  if (pending) return pending;

  const startedEpoch = cacheEpoch;
  const startedNetEpoch = networkHydrateEpoch.get(networkName) ?? 0;
  const storageKey = sidebarTokenLogosStorageKey(networkName);
  let task!: Promise<void>;
  task = (async () => {
    try {
      const stored = await getStorageProvider().get([storageKey]);
      if (startedEpoch !== cacheEpoch || (networkHydrateEpoch.get(networkName) ?? 0) !== startedNetEpoch) return;
      const validated = readSidebarHomeLogos(stored?.[storageKey]);
      let changed = false;
      if (validated) {
        for (const [key, logo] of Object.entries(validated)) {
          if (isEvictedFailed(logo.uri) || isKeyMutatedInEpoch(networkName, key)) continue;
          // Skip entries already populated by a fresher fetch in this realm.
          if (uriToDataUrl.has(logo.uri) && !warmHydratedUris.has(logo.uri)) {
            if (setFaucetLogo(networkName, key, logo.uri)) changed = true;
            continue;
          }
          const existingWarm = uriToDataUrl.get(logo.uri);
          const replaceWarm = warmHydratedUris.has(logo.uri) && existingWarm !== logo.dataUrl;
          // Free unpromoted warm-only slots before inserting a persisted entry, never evicting promoted entries.
          if (!uriToDataUrl.has(logo.uri) || replaceWarm) {
            const neededDelta =
              existingWarm !== undefined ? logo.dataUrl.length - existingWarm.length : logo.dataUrl.length;
            while (
              (!uriToDataUrl.has(logo.uri) && uriToDataUrl.size >= MAX_CACHED_SIDEBAR_LOGOS) ||
              totalDataUrlChars + neededDelta > MAX_TOTAL_LOGO_DATA_URL_CHARS
            ) {
              const victim = warmHydratedUris.values().next().value;
              if (victim === undefined) break;
              if (victim === logo.uri) {
                warmHydratedUris.delete(victim);
                const victimBytes = uriToDataUrl.get(victim);
                if (victimBytes !== undefined) {
                  uriToDataUrl.delete(victim);
                  totalDataUrlChars -= victimBytes.length;
                }
                continue;
              }
              deleteCachedUri(victim, false);
            }
            if (replaceWarm && existingWarm !== undefined) {
              const postReplaceChars = totalDataUrlChars - (uriToDataUrl.has(logo.uri) ? existingWarm.length : 0);
              if (postReplaceChars + logo.dataUrl.length <= MAX_TOTAL_LOGO_DATA_URL_CHARS) {
                uriToDataUrl.delete(logo.uri);
                warmHydratedUris.delete(logo.uri);
                totalDataUrlChars = postReplaceChars;
              } else {
                continue;
              }
            }
          }
          const { stored: ok, changed: entryChanged } = storeCachedLogo(
            networkName,
            key,
            logo.uri,
            logo.dataUrl,
            false,
            true
          );
          if (ok && entryChanged) changed = true;
        }
      }
      persistedHydratedNetworks.add(networkName);
      if (pendingPersistNetworks.delete(networkName)) {
        schedulePersist(networkName);
      }
      if (changed) listeners.notify();
    } catch (error) {
      warnLogoFailure(storageKey, error);
    } finally {
      if (persistedHydrateInFlight.get(networkName) === task) {
        persistedHydrateInFlight.delete(networkName);
      }
    }
  })();

  persistedHydrateInFlight.set(networkName, task);
  return task;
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
  const key = faucetId !== undefined ? logoKeyOf(faucetId) : '';
  if (listedLogo !== undefined) {
    return key && isVerifiedTokenLogoUrlForFaucet(key, listedLogo) ? uriToDataUrl.get(listedLogo) : undefined;
  }
  if (tokenListSettled || !key) return undefined;
  const uri = faucetLogosByNetwork.get(networkName)?.get(key);
  return uri ? uriToDataUrl.get(uri) : undefined;
}

export function evictCachedLogoDataUrl(dataUrl: string): void {
  if (!dataUrl) return;
  const evictedUris: string[] = [];
  for (const [uri, cached] of uriToDataUrl) {
    if (cached === dataUrl) evictedUris.push(uri);
  }
  let removed = evictedUris.length > 0;
  const affectedNetworks = new Set<string>();
  const activeNetwork = typeof getEffectiveNetworkName === 'function' ? getEffectiveNetworkName() : '';
  for (const uri of evictedUris) {
    abortInFlightUri(uri);
    const result = deleteCachedUri(uri);
    for (const net of result.affectedNetworks) affectedNetworks.add(net);
    recordFailedUntil(uri, true);
  }
  if (
    typeof window !== 'undefined' &&
    window.sidebarWarmLogos?.logos &&
    isWarmWindowScopeMatch(window.sidebarWarmLogos, activeNetwork)
  ) {
    const { logos } = window.sidebarWarmLogos;
    for (const [faucetId, entry] of Object.entries(logos)) {
      const key = canonicalLogoFaucetKey(faucetId);
      const validEntry = Boolean(
        key &&
        entry &&
        typeof entry === 'object' &&
        isVerifiedTokenLogoUrlForFaucet(key, entry.uri) &&
        isPngDataUrl(entry.dataUrl)
      );
      if (!validEntry) {
        delete logos[faucetId];
      } else if (entry.dataUrl === dataUrl) {
        abortInFlightUri(entry.uri);
        recordFailedUntil(entry.uri, true);
        delete logos[faucetId];
        markKeyMutated(activeNetwork, key);
        affectedNetworks.add(activeNetwork);
        removed = true;
      }
    }
    if (Object.keys(logos).length === 0) {
      delete window.sidebarWarmLogos;
      hydratedWarmRef = null;
    }
  }
  for (const net of affectedNetworks) schedulePersist(net);
  if (removed) listeners.notify();
}

export function warmTokenLogoDataUrl(networkName: string, faucetId: string, uri: string): Promise<string | undefined> {
  const key = faucetId ? logoKeyOf(faucetId) : '';
  if (!isSidepanelContext() || !key || !isVerifiedTokenLogoUrlForFaucet(key, uri)) {
    return Promise.resolve(undefined);
  }
  readWarmWindowLogos(networkName);
  const cached = uriToDataUrl.get(uri);
  if (cached !== undefined && !warmHydratedUris.has(uri)) {
    if (setFaucetLogo(networkName, key, uri)) {
      schedulePersist(networkName);
      listeners.notify();
    }
    return Promise.resolve(cached);
  }
  if (isFailed(uri)) return Promise.resolve(undefined);
  const pending = inFlight.get(uri);
  if (pending) {
    const startedEpoch = cacheEpoch;
    const startedNetEpoch = networkHydrateEpoch.get(networkName) ?? 0;
    const wasWarmOnly = warmHydratedUris.has(uri);
    let waiters = inFlightNetworks.get(uri);
    if (!waiters) {
      waiters = new Set();
      inFlightNetworks.set(uri, waiters);
    }
    waiters.add(networkName);
    const activeWaiters = waiters;
    return pending.then(dataUrl => {
      if (
        !(
          dataUrl &&
          startedEpoch === cacheEpoch &&
          startedNetEpoch === (networkHydrateEpoch.get(networkName) ?? 0) &&
          activeWaiters.has(networkName) &&
          !isFailed(uri)
        )
      ) {
        return undefined;
      }
      if (uriToDataUrl.get(uri) === dataUrl) {
        const promoted = warmHydratedUris.delete(uri) || wasWarmOnly;
        if (promoted) markKeyMutated(networkName, key);
        const mappingChanged = setFaucetLogo(networkName, key, uri);
        if (mappingChanged || promoted) schedulePersist(networkName);
        if (mappingChanged) listeners.notify();
        return dataUrl;
      }
      const { stored, changed, promoted } = storeCachedLogo(networkName, key, uri, dataUrl, true, true);
      if (stored && (changed || promoted || wasWarmOnly)) schedulePersist(networkName);
      if (stored && changed) listeners.notify();
      return stored ? dataUrl : undefined;
    });
  }

  const startedEpoch = cacheEpoch;
  const startedNetEpoch = networkHydrateEpoch.get(networkName) ?? 0;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException(`Request timed out after ${LOGO_FETCH_TIMEOUT_MS} ms`, 'TimeoutError')),
    LOGO_FETCH_TIMEOUT_MS
  );
  const leaderWaiters = new Set([networkName]);
  inFlightControllers.set(uri, controller);
  inFlightNetworks.set(uri, leaderWaiters);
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
      const leaderStillValid =
        startedNetEpoch === (networkHydrateEpoch.get(networkName) ?? 0) && leaderWaiters.has(networkName);
      if (!leaderStillValid) {
        // Keep returning dataUrl for any surviving cross-network joiner without repopulating the cleared network.
        result = dataUrl;
        return result;
      }
      const { stored, changed, promoted } = storeCachedLogo(networkName, key, uri, dataUrl, true, true);
      if (stored && (changed || promoted)) schedulePersist(networkName);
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
        inFlightNetworks.delete(uri);
      }
    }
    if (shouldNotify) listeners.notify();
    return result;
  })();

  if (!settled) inFlight.set(uri, task);
  return task.then(dataUrl =>
    startedEpoch === cacheEpoch &&
    startedNetEpoch === (networkHydrateEpoch.get(networkName) ?? 0) &&
    leaderWaiters.has(networkName)
      ? dataUrl
      : undefined
  );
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
        const key = logoKeyOf(id);
        if (key) normalizedSettled.set(key, uri);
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
        const key = canonicalLogoFaucetKey(faucetId);
        if (!key || !entry || normalizedSettled.get(key) !== entry.uri) {
          delete logos[faucetId];
        }
      }
      if (Object.keys(logos).length === 0) {
        delete window.sidebarWarmLogos;
        hydratedWarmRef = null;
      }
    }
    const removedUris = new Set<string>();
    let pruned = false;
    if (entries && entries.size > 0) {
      for (const [faucetId, uri] of entries) {
        const key = canonicalLogoFaucetKey(faucetId);
        if (normalizedSettled.get(key) !== uri) {
          entries.delete(faucetId);
          markKeyMutated(networkName, key);
          removedUris.add(uri);
          pruned = true;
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
      if (pruned) schedulePersist(networkName);
    }
    for (const [uri, waiters] of [...inFlightNetworks.entries()]) {
      if (!waiters.has(networkName)) continue;
      const match = VERIFIED_TOKEN_LOGO_URL_RE.exec(uri);
      const key = match ? canonicalLogoFaucetKey(match[1] ?? '') : '';
      if (!key || normalizedSettled.get(key) !== uri) {
        waiters.delete(networkName);
        if (waiters.size === 0 && !isUriReferenced(uri)) abortInFlightUri(uri);
      }
    }
    if (!entries || entries.size === 0) return undefined;
  } else if (!entries || entries.size === 0) {
    return undefined;
  }
  const snapshot = buildValidatedLogoRecord(networkName, false);
  return Object.keys(snapshot).length > 0 ? snapshot : undefined;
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

export function clearNetworkSidebarLogos(networkName: string): void {
  bumpNetworkHydrateEpoch(networkName);
  networkMutatedKeys.delete(networkName);
  pendingPersistNetworks.delete(networkName);
  const timer = persistTimers.get(networkName);
  if (timer !== undefined) {
    clearTimeout(timer);
    persistTimers.delete(networkName);
  }
  for (const [uri, waiters] of [...inFlightNetworks.entries()]) {
    if (!waiters.delete(networkName)) continue;
    if (waiters.size === 0) {
      abortInFlightUri(uri);
    }
  }
  persistedHydratedNetworks.delete(networkName);
  persistedHydrateInFlight.delete(networkName);
  let removed = false;
  const entries = faucetLogosByNetwork.get(networkName);
  if (entries) {
    const candidateUris = new Set(entries.values());
    faucetLogosByNetwork.delete(networkName);
    removed = entries.size > 0;
    for (const uri of candidateUris) {
      if (!isUriReferenced(uri)) {
        const existing = uriToDataUrl.get(uri);
        if (existing !== undefined) {
          uriToDataUrl.delete(uri);
          warmHydratedUris.delete(uri);
          totalDataUrlChars -= existing.length;
          removed = true;
        }
      }
    }
  }
  if (typeof window !== 'undefined' && window.sidebarWarmLogos?.networkName === networkName) {
    delete window.sidebarWarmLogos;
    hydratedWarmRef = null;
    removed = true;
  }
  if (removed) listeners.notify();
}

export function clearWarmSidebarLogos(): void {
  cacheEpoch += 1;
  networkHydrateEpoch.clear();
  networkMutatedKeys.clear();
  pendingPersistNetworks.clear();
  clearPersistTimers();
  for (const controller of inFlightControllers.values()) controller.abort();
  inFlightControllers.clear();
  inFlight.clear();
  inFlightNetworks.clear();
  uriToDataUrl.clear();
  warmHydratedUris.clear();
  totalDataUrlChars = 0;
  faucetLogosByNetwork.clear();
  failedUntil.clear();
  evictedFailedUntil.clear();
  persistedHydratedNetworks.clear();
  persistedHydrateInFlight.clear();
  hydratedWarmRef = null;
  if (typeof window !== 'undefined' && window.sidebarWarmLogos) {
    delete window.sidebarWarmLogos;
  }
}

function hydrateIfReadySidepanel(): void {
  if (!isSidepanelContext() || typeof getEffectiveNetworkName !== 'function') return;
  if (useWalletStore?.getState?.()?.status !== WalletStatus.Ready) return;
  void hydratePersistedTokenLogos(getEffectiveNetworkName());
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
    evictedFailedUntil.clear();
  });
  window.addEventListener('sidebar-warm-logos-cleared', () => {
    let removed = false;
    for (const uri of [...warmHydratedUris]) {
      if (deleteCachedUri(uri, false).removed) removed = true;
    }
    hydratedWarmRef = null;
    if (removed) listeners.notify();
  });
}
if (typeof chrome !== 'undefined' && typeof chrome.storage?.onChanged?.addListener === 'function') {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    for (const [storageKey, change] of Object.entries(changes)) {
      if (!storageKey.startsWith(SIDEBAR_TOKEN_LOGOS_STORAGE_KEY_PREFIX)) continue;
      if (change?.newValue === undefined) {
        clearNetworkSidebarLogos(storageKey.slice(SIDEBAR_TOKEN_LOGOS_STORAGE_KEY_PREFIX.length));
      }
    }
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
      uriToDataUrl.size > 0 ||
      faucetLogosByNetwork.size > 0 ||
      inFlight.size > 0 ||
      failedUntil.size > 0 ||
      persistedHydrateInFlight.size > 0 ||
      persistedHydratedNetworks.size > 0;
    if ((warmNetwork && activeNetwork !== warmNetwork) || hasOtherNetwork || (networkChanged && hasState)) {
      clearWarmSidebarLogos();
      hydrateIfReadySidepanel();
    } else if (networkChanged) {
      hydrateIfReadySidepanel();
    }
  });
}
if (typeof useWalletStore?.subscribe === 'function') {
  useWalletStore.subscribe(
    s => s.status,
    (status, prevStatus) => {
      if (status === WalletStatus.Locked || (prevStatus === WalletStatus.Ready && status !== WalletStatus.Ready)) {
        clearWarmSidebarLogos();
      } else if (status === WalletStatus.Ready && prevStatus !== WalletStatus.Ready) {
        hydrateIfReadySidepanel();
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
        hydrateIfReadySidepanel();
      }
    }
  );
}
