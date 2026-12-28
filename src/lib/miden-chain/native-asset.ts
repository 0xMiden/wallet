import { RpcClient } from '@miden-sdk/miden-sdk/lazy';

import {
  fetchFromStorage,
  onStorageChanged,
  putToStorage,
  type StorageChangeSubscription
} from 'lib/miden/front/storage';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { accountRefToSdk, getBech32AddressFromAccountId } from 'lib/miden/sdk/helpers';
import { DEFAULT_STORAGE_DEADLINE_MS, StorageTimeoutError, withStorageDeadline } from 'lib/miden/storage-deadline';
import {
  getEffectiveFeeFaucetId,
  getEffectiveNetworkName,
  getEffectiveRpcUrl
} from 'lib/miden-chain/effective-endpoints';

import { ensureSdkWasmReady, getRpcEndpoint } from './constants';
import {
  NATIVE_ASSET_FEE_CACHE,
  NATIVE_ASSET_ID_CACHE,
  NATIVE_ASSET_META_CACHE,
  NATIVE_ASSET_SYNCED_ID_CACHE
} from './native-asset-cache-keys';
import { withRpcTimeout } from './rpc-timeout';

export function cacheScope(): string {
  return `${getEffectiveRpcUrl()}|${getEffectiveNetworkName()}`;
}

export type NativeAssetChainMetadata = { symbol: string; decimals: number; scaleIsUnknown?: boolean };
type CachedMetadata = NativeAssetChainMetadata & { faucetId: string };
type CachedFee = { faucetId: string; baseFee: number };
export type NativeAssetSnapshot = { scope: string; revision: number };
type NativeAssetPublisher = (id: string, scope: string) => Promise<void>;

const cacheKey = (name: string, scope = cacheScope()): string => `${name}:${scope}`;
let memCache: string | null = null;
let storedId: string | null = null;
let sdkSyncedId: string | null = null;
let persistedSyncedId: string | null = null;
let metaMemCache: NativeAssetChainMetadata | null = null;
let feeMemCache: number | null = null;
let hydrated = false;
let hydration: Promise<void> | null = null;
let inflight: Promise<string> | null = null;
let metaInflight: Promise<NativeAssetChainMetadata | null> | null = null;
let feeInflight: Promise<number | null> | null = null;
let feeProbedScope: string | null = null;
let feeProbedAt = 0;
// The scope whose header has no fee accessor at all. Narrower than `feeProbedScope`, which also latches a discarded
// implausible fee: only this one lets the claim floor read 0.
let feeAccessorAbsentScope: string | null = null;
let feeProbeRetryAfterMs = 0;
let cachedForScope: string | null = null;
let cachedOverride: string | undefined;
let revision = 0;
let endpointNotification: object | null = null;
let publisher: NativeAssetPublisher | undefined;
let subscriptions: StorageChangeSubscription[] = [];
let storageMutations: Promise<void> = Promise.resolve();
const localWrites = new Map<string, { value: unknown; snapshot: NativeAssetSnapshot }>();

/** Maximum time one native-asset storage read or queued write waits before abandoning a lost reply (#2518). */
export const NATIVE_ASSET_STORAGE_TIMEOUT_MS = DEFAULT_STORAGE_DEADLINE_MS;
const PUBLISHER_QUEUE_TIMEOUT_MS = 20_000;

function queueStorageMutation(
  action: (isLive: () => boolean) => Promise<void>,
  timeoutMs: number = NATIVE_ASSET_STORAGE_TIMEOUT_MS
): Promise<void> {
  const next = storageMutations.then(() => withStorageDeadline(action, 'native-asset-storage-write', timeoutMs));
  storageMutations = next.catch(() => {});
  return next;
}

async function writeScoped(
  snapshot: NativeAssetSnapshot,
  name: string,
  value: unknown,
  isLive: () => boolean = () => true
): Promise<void> {
  if (!isLive() || !isCurrent(snapshot)) return;
  const key = cacheKey(name, snapshot.scope);
  localWrites.set(key, { value, snapshot });
  await putToStorage(key, value);
}
const listeners = new Set<(id: string) => void>();
// The claim-floor hook retries an unknown fee on this same cooldown. It does not clear the probe latch.
export const FEE_PROBE_RETRY_COOLDOWN_MS = 60_000;
/** How old this realm's last successful header read may be before an effect check reads it again. */
export const CHAIN_FEE_MAX_AGE_MS = 60_000;
const MAX_PLAUSIBLE_BASE_FEE = 1e7;

function isPlausibleBaseFee(fee: number): boolean {
  return Number.isFinite(fee) && fee >= 0 && fee <= MAX_PLAUSIBLE_BASE_FEE;
}

function emit(): void {
  endpointNotification = null;
  listeners.forEach(fn => {
    try {
      fn(memCache ?? '');
    } catch (err) {
      console.warn('native-asset listener error', err);
    }
  });
}

function queueEndpointNotification(): void {
  if (endpointNotification) return;
  const pending = {};
  endpointNotification = pending;
  // Getters can invalidate endpoints during React render.
  queueMicrotask(() => {
    if (endpointNotification === pending) emit();
  });
}

function clearIdentityData(): void {
  revision++;
  metaMemCache = null;
  feeMemCache = null;
  feeProbedScope = null;
  feeProbedAt = 0;
  feeAccessorAbsentScope = null;
  feeProbeRetryAfterMs = 0;
  inflight = null;
  metaInflight = null;
  feeInflight = null;
}

function invalidateOnEndpointChange(): void {
  const scope = cacheScope();
  const override = getEffectiveFeeFaucetId();
  const scopeChanged = cachedForScope !== null && cachedForScope !== scope;
  const overrideChanged = cachedForScope !== null && cachedOverride !== override;
  cachedForScope = scope;
  cachedOverride = override;
  if (scopeChanged) {
    clearIdentityData();
    subscriptions.forEach(stop => stop());
    subscriptions = [];
    memCache = storedId = sdkSyncedId = persistedSyncedId = null;
    hydrated = false;
    hydration = null;
    queueEndpointNotification();
  } else if (overrideChanged) {
    clearIdentityData();
    memCache = override ? null : (sdkSyncedId ?? storedId);
    queueEndpointNotification();
  }
}

export function captureNativeAssetSnapshot(scope = cacheScope()): NativeAssetSnapshot {
  invalidateOnEndpointChange();
  return { scope, revision };
}

function isCurrent(snapshot: NativeAssetSnapshot): boolean {
  invalidateOnEndpointChange();
  return snapshot.scope === cacheScope() && snapshot.revision === revision;
}

function canonicalId(id: string): string {
  return getBech32AddressFromAccountId(accountRefToSdk(id));
}

function adoptIdentity(id: string | null, notify = true): void {
  if (memCache === id) return;
  clearIdentityData();
  memCache = id;
  if (notify) emit();
}

function adoptStoredId(value: unknown, notify = true): void {
  if (persistedSyncedId !== value) persistedSyncedId = null;
  storedId = typeof value === 'string' && value ? value : null;
  if (!getEffectiveFeeFaucetId()) adoptIdentity(sdkSyncedId ?? storedId, notify);
}

function adoptSyncedId(value: unknown, notify = true): void {
  if (persistedSyncedId !== value) persistedSyncedId = null;
  const previous = sdkSyncedId;
  sdkSyncedId = typeof value === 'string' && value ? value : null;
  if (!getEffectiveFeeFaucetId()) adoptIdentity(sdkSyncedId ?? storedId, notify);
  if (notify && previous !== sdkSyncedId) emit();
}

function adoptMetadata(value: unknown): void {
  if (
    !value ||
    typeof value !== 'object' ||
    !('faucetId' in value) ||
    value.faucetId !== memCache ||
    !('symbol' in value) ||
    typeof value.symbol !== 'string' ||
    !('decimals' in value) ||
    typeof value.decimals !== 'number' ||
    !Number.isInteger(value.decimals) ||
    value.decimals < 0 ||
    value.decimals > 255 ||
    ('scaleIsUnknown' in value && value.scaleIsUnknown === true)
  )
    return;
  const meta = { symbol: value.symbol, decimals: value.decimals };
  if (!hasKnownScale({ ...meta, name: meta.symbol })) return;
  metaMemCache = meta;
  emit();
}

function adoptFee(value: unknown): void {
  if (
    !value ||
    typeof value !== 'object' ||
    !('faucetId' in value) ||
    value.faucetId !== memCache ||
    !('baseFee' in value) ||
    typeof value.baseFee !== 'number' ||
    !isPlausibleBaseFee(value.baseFee)
  )
    return;
  // This realm's own header read is what an effect check just decoded with. A value another realm stored
  // must not replace it while that read is fresh, and `fresh()` must not vouch for it afterwards.
  if (feeProbedScope === cacheScope() && Date.now() - feeProbedAt <= CHAIN_FEE_MAX_AGE_MS) return;
  feeMemCache = value.baseFee;
  emit();
}

async function hydrateFromStorage(): Promise<void> {
  invalidateOnEndpointChange();
  if (hydration) return hydration;
  const scope = cacheScope();
  if (subscriptions.length === 0) {
    const listen = (name: string, adopt: (value: unknown) => void): StorageChangeSubscription =>
      onStorageChanged<unknown>(cacheKey(name, scope), value => {
        if (scope !== cacheScope()) return;
        invalidateOnEndpointChange();
        const ownWrite = localWrites.get(cacheKey(name, scope));
        if (ownWrite && Object.is(ownWrite.value, value) && !isCurrent(ownWrite.snapshot)) return;
        adopt(value);
      });
    subscriptions = [
      listen(NATIVE_ASSET_ID_CACHE, adoptStoredId),
      listen(NATIVE_ASSET_SYNCED_ID_CACHE, adoptSyncedId),
      listen(NATIVE_ASSET_META_CACHE, adoptMetadata),
      listen(NATIVE_ASSET_FEE_CACHE, adoptFee)
    ];
  }
  // Attach before reading, including a popup whose first read is an empty key.
  const snapshot = captureNativeAssetSnapshot();
  let pending!: Promise<void>;
  pending = (async () => {
    try {
      const [, id, syncedId, metadata, fee] = await withStorageDeadline(
        () =>
          Promise.all([
            Promise.all(subscriptions.map(subscription => subscription.attached)),
            fetchFromStorage<string>(cacheKey(NATIVE_ASSET_ID_CACHE, scope)),
            fetchFromStorage<string>(cacheKey(NATIVE_ASSET_SYNCED_ID_CACHE, scope)),
            fetchFromStorage<CachedMetadata>(cacheKey(NATIVE_ASSET_META_CACHE, scope)),
            fetchFromStorage<CachedFee>(cacheKey(NATIVE_ASSET_FEE_CACHE, scope))
          ]),
        'native-asset-hydrate',
        NATIVE_ASSET_STORAGE_TIMEOUT_MS
      );
      if (!isCurrent(snapshot)) return;
      adoptStoredId(id, false);
      adoptSyncedId(syncedId, false);
      const configured = getEffectiveFeeFaucetId();
      if (configured && (id || syncedId)) {
        const configuredSnapshot = captureNativeAssetSnapshot();
        await ensureSdkWasmReady();
        if (!isCurrent(configuredSnapshot)) return;
        adoptIdentity(canonicalId(configured), false);
      }
      adoptMetadata(metadata);
      adoptFee(fee);
      hydrated = true;
    } catch (err) {
      console.warn('native-asset storage read failed', err);
      if (err instanceof StorageTimeoutError) throw err;
    } finally {
      if (hydration === pending) hydration = null;
    }
  })();
  hydration = pending;
  return pending;
}

/** Offscreen installs a runtime publisher; other realms persist through platform storage. */
export function setNativeAssetPublisher(next: NativeAssetPublisher): void {
  publisher = next;
}

/** Only successful SDK syncs may populate the separately persisted protocol identity. */
export async function recordSyncedFeeFaucetId(
  id: string,
  snapshot: NativeAssetSnapshot,
  assertLive: () => void = () => {}
): Promise<boolean> {
  await ensureSdkWasmReady();
  assertLive();
  if (!isCurrent(snapshot)) return false;
  const resolved = canonicalId(id);
  const previousProof = sdkSyncedId;
  sdkSyncedId = storedId = resolved;
  if (!getEffectiveFeeFaucetId()) adoptIdentity(resolved);
  if (previousProof !== resolved) emit();
  // Capture the revision after identity adoption, which invalidates earlier metadata and header reads.
  const adopted = captureNativeAssetSnapshot();
  assertLive();
  let acknowledged = !publisher && persistedSyncedId === resolved;
  try {
    if (publisher || persistedSyncedId !== resolved) {
      await queueStorageMutation(
        async isLive => {
          if (!isLive()) return;
          assertLive();
          if (!isCurrent(adopted)) return;
          if (publisher) await publisher(id, snapshot.scope);
          else {
            await writeScoped(adopted, NATIVE_ASSET_SYNCED_ID_CACHE, resolved, isLive);
            if (!isLive()) return;
            assertLive();
            await writeScoped(adopted, NATIVE_ASSET_ID_CACHE, resolved, isLive);
          }
          if (!isLive()) return;
          assertLive();
          if (isCurrent(adopted)) {
            persistedSyncedId = resolved;
            acknowledged = true;
          }
        },
        publisher ? PUBLISHER_QUEUE_TIMEOUT_MS : NATIVE_ASSET_STORAGE_TIMEOUT_MS
      );
    }
  } catch (err) {
    if (err instanceof WebAssembly.RuntimeError) throw err;
    console.warn('native-asset storage write failed', err);
  }
  assertLive();
  if (isCurrent(adopted)) primeNativeAssetId();
  return acknowledged && isCurrent(adopted);
}

async function discover(keepFeeOnFailedRead = false): Promise<string> {
  await ensureSdkWasmReady();
  const snapshot = captureNativeAssetSnapshot();
  const configured = getEffectiveFeeFaucetId();
  const id = configured ? canonicalId(configured) : (sdkSyncedId ?? storedId);
  if (!id) throw new Error('fee faucet is not known until the first successful chain sync');
  const rpc = new RpcClient(getRpcEndpoint());
  const header = await withRpcTimeout(() => rpc.getBlockHeaderByNumber(undefined), 'native-asset-discover');
  let baseFee: number | null = null;
  let feeReadThrew = false;
  let accessorAbsent = false;
  try {
    const read = header.verificationBaseFee?.();
    accessorAbsent = read === undefined;
    if (typeof read === 'number' && isPlausibleBaseFee(read)) baseFee = read;
    else if (typeof read === 'number')
      console.warn('native-asset verification base fee out of plausible range, ignoring', read);
  } catch (err) {
    console.warn('native-asset verification base fee read failed', err);
    feeReadThrew = true;
  }
  if (isCurrent(snapshot)) {
    adoptIdentity(id);
    if (!(feeReadThrew && keepFeeOnFailedRead)) feeMemCache = baseFee;
    if (feeReadThrew) feeProbeRetryAfterMs = Date.now() + FEE_PROBE_RETRY_COOLDOWN_MS;
    else {
      feeProbedScope = snapshot.scope;
      feeProbedAt = Date.now();
    }
    if (!feeReadThrew && accessorAbsent) feeAccessorAbsentScope = snapshot.scope;
    emit();
    const adopted = captureNativeAssetSnapshot();
    try {
      await queueStorageMutation(async isLive => {
        await writeScoped(adopted, NATIVE_ASSET_ID_CACHE, id, isLive);
        if (isLive() && baseFee !== null)
          await writeScoped(adopted, NATIVE_ASSET_FEE_CACHE, { faucetId: id, baseFee }, isLive);
      });
    } catch (err) {
      console.warn('native-asset storage write failed', err);
    }
  }
  return id;
}

async function discoverMetadata(id: string): Promise<NativeAssetChainMetadata | null> {
  const snapshot = captureNativeAssetSnapshot();
  const { fetchChainTokenMetadata } = await import('lib/miden/metadata');
  if (!isCurrent(snapshot) || memCache !== id) return null;
  try {
    const chain = await fetchChainTokenMetadata(id);
    if (!hasKnownScale(chain) || !Number.isInteger(chain.decimals) || chain.decimals < 0 || chain.decimals > 255)
      return null;
    const meta: NativeAssetChainMetadata = { symbol: chain.symbol, decimals: chain.decimals };
    if (!isCurrent(snapshot) || memCache !== id) return null;
    metaMemCache = meta;
    emit();
    try {
      await queueStorageMutation(isLive =>
        writeScoped(snapshot, NATIVE_ASSET_META_CACHE, { ...meta, faucetId: id }, isLive)
      );
    } catch (err) {
      console.warn('native-asset meta storage write failed', err);
    }
    return meta;
  } catch (err) {
    console.warn('native-asset metadata discovery failed', err);
    return null;
  }
}

export function getNativeAssetIdSync(): string | null {
  invalidateOnEndpointChange();
  return memCache;
}
export function getSdkSyncedNativeAssetIdSync(): string | null {
  invalidateOnEndpointChange();
  return sdkSyncedId;
}
export function getVerificationBaseFeeSync(): number | null {
  invalidateOnEndpointChange();
  return feeMemCache;
}
export function isVerificationBaseFeeKnownAbsent(): boolean {
  invalidateOnEndpointChange();
  return feeProbedScope === cacheScope() && feeMemCache === null;
}

function probeFee(keepFeeOnFailedRead: boolean): Promise<number | null> {
  if (feeInflight) return feeInflight;
  const snapshot = captureNativeAssetSnapshot();
  let pending!: Promise<number | null>;
  pending = (async () => {
    try {
      await discover(keepFeeOnFailedRead);
      return isCurrent(snapshot) ? feeMemCache : null;
    } catch (err) {
      console.warn('native-asset fee discovery failed', err);
      if (isCurrent(snapshot)) feeProbeRetryAfterMs = Date.now() + FEE_PROBE_RETRY_COOLDOWN_MS;
      return null;
    } finally {
      if (feeInflight === pending) feeInflight = null;
    }
  })();
  feeInflight = pending;
  return pending;
}

function isClaimFloorFeeAbsent(): boolean {
  invalidateOnEndpointChange();
  return feeAccessorAbsentScope === cacheScope() && feeMemCache === null;
}

/**
 * The fee an unattended claim measures against. 0 on a chain whose header has no fee accessor, so nothing is held
 * back, as on a chain that charges nothing; null while unknown, a discarded implausible fee included, which the floor
 * refuses.
 */
export async function getClaimFloorBaseFee(): Promise<number | null> {
  const fee = await getVerificationBaseFee();
  return fee ?? (isClaimFloorFeeAbsent() ? 0 : null);
}

export function getClaimFloorBaseFeeSync(): number | null {
  return getVerificationBaseFeeSync() ?? (isClaimFloorFeeAbsent() ? 0 : null);
}

export async function getVerificationBaseFee(): Promise<number | null> {
  invalidateOnEndpointChange();
  if (feeMemCache !== null) return feeMemCache;
  const snapshot = captureNativeAssetSnapshot();
  try {
    if (!hydrated) await hydrateFromStorage();
    if (feeMemCache !== null) return feeMemCache;
    await getNativeAssetId();
  } catch (err) {
    console.warn('native-asset fee discovery failed', err);
    if (!(err instanceof StorageTimeoutError) && isCurrent(snapshot)) {
      feeProbeRetryAfterMs = Date.now() + FEE_PROBE_RETRY_COOLDOWN_MS;
    }
    return null;
  }
  if (feeMemCache !== null || feeProbedScope === cacheScope() || Date.now() < feeProbeRetryAfterMs) return feeMemCache;
  return probeFee(false);
}

/**
 * The chain's fee as of a header read THIS realm made within `maxAgeMs`. A value another realm stored
 * is not that read. When none is fresh this makes one, or joins the one in flight, whatever the display
 * cooldown says, and returns the cache only when that read succeeded. A failed read gives null and leaves
 * the cached value for display readers. Null that is not `isVerificationBaseFeeKnownAbsent()` is unknown.
 */
export async function refreshVerificationBaseFee(maxAgeMs: number = CHAIN_FEE_MAX_AGE_MS): Promise<number | null> {
  invalidateOnEndpointChange();
  const fresh = () => feeProbedScope === cacheScope() && Date.now() - feeProbedAt <= maxAgeMs;
  const snapshot = captureNativeAssetSnapshot();
  try {
    if (!hydrated) await hydrateFromStorage();
    if (fresh()) return feeMemCache;
    await getNativeAssetId();
  } catch (err) {
    console.warn('native-asset fee discovery failed', err);
    if (!(err instanceof StorageTimeoutError) && isCurrent(snapshot)) {
      feeProbeRetryAfterMs = Date.now() + FEE_PROBE_RETRY_COOLDOWN_MS;
    }
    return null;
  }
  if (fresh()) return feeMemCache;
  await probeFee(true);
  return fresh() ? feeMemCache : null;
}

export async function getNativeAssetId(): Promise<string> {
  invalidateOnEndpointChange();
  if (memCache) return memCache;
  if (inflight) return inflight;
  let pending!: Promise<string>;
  pending = (async () => {
    try {
      // Re-read an early miss so a realm without change events can heal too.
      if (!hydrated || (!storedId && !sdkSyncedId)) await hydrateFromStorage();
      if (memCache) return memCache;
      return await discover();
    } finally {
      if (inflight === pending) inflight = null;
    }
  })();
  inflight = pending;
  return pending;
}

export function getNativeAssetMetadataSync(): NativeAssetChainMetadata | null {
  invalidateOnEndpointChange();
  return metaMemCache;
}

export async function getNativeAssetMetadata(): Promise<NativeAssetChainMetadata | null> {
  invalidateOnEndpointChange();
  if (metaMemCache) return metaMemCache;
  if (metaInflight) return metaInflight;
  let pending!: Promise<NativeAssetChainMetadata | null>;
  pending = (async () => {
    try {
      if (!hydrated) await hydrateFromStorage();
      if (metaMemCache) return metaMemCache;
      const id = await getNativeAssetId();
      return await discoverMetadata(id);
    } catch (err) {
      if (!(err instanceof StorageTimeoutError)) throw err;
      console.warn('native-asset metadata hydration failed', err);
      return null;
    } finally {
      if (metaInflight === pending) metaInflight = null;
    }
  })();
  metaInflight = pending;
  return pending;
}

export function primeNativeAssetId(): void {
  getNativeAssetId().catch(err => console.warn('primeNativeAssetId (id) failed', err));
  getNativeAssetMetadata().catch(err => console.warn('primeNativeAssetId (metadata) failed', err));
  getVerificationBaseFee().catch(err => console.warn('primeNativeAssetId (base fee) failed', err));
}

export function onNativeAssetChanged(fn: (id: string) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export async function resetNativeAssetCache(): Promise<void> {
  clearIdentityData();
  subscriptions.forEach(stop => stop());
  subscriptions = [];
  memCache = storedId = sdkSyncedId = persistedSyncedId = null;
  hydrated = false;
  hydration = null;
  cachedForScope = null;
  emit();
  const scope = cacheScope();
  try {
    await queueStorageMutation(async isLive => {
      for (const name of [
        NATIVE_ASSET_ID_CACHE,
        NATIVE_ASSET_SYNCED_ID_CACHE,
        NATIVE_ASSET_META_CACHE,
        NATIVE_ASSET_FEE_CACHE
      ]) {
        if (!isLive()) return;
        const key = cacheKey(name, scope);
        localWrites.set(key, { value: null, snapshot: { scope, revision: -1 } });
        await putToStorage(key, null);
      }
    });
  } catch {
    /* Storage may be unavailable during reset. */
  }
}
