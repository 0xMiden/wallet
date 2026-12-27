import { FungibleAsset } from '@miden-sdk/miden-sdk/lazy';
import BigNumber from 'bignumber.js';

import { getFaucetIdSetting } from 'lib/miden/assets';
import { midenClientProxy } from 'lib/miden/back/miden-client-proxy';
import { beginBalanceSnapshot, type BalanceSnapshot } from 'lib/miden/balance-snapshot';
import { fetchFromStorage, putToStorage } from 'lib/miden/front';
import { TokenBalanceData } from 'lib/miden/front/balance';
import { isSyncFused, noteProbeFailure, noteSyncSuccess, syncFuseUntilMs } from 'lib/miden/front/sync-fuse';
import { getGuardianCommitmentFromAccount } from 'lib/miden/guardian/account';
import { AssetMetadata, DEFAULT_TOKEN_METADATA, fetchChainTokenMetadata } from 'lib/miden/metadata';
import { getNativeDisplayMetadataSync } from 'lib/miden/metadata/native';
import {
  applyOverrideFor,
  getTokenMetadataOverrides,
  overrideFor,
  TokenMetadataOverrides
} from 'lib/miden/metadata/overrides';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { ensureTokensMetadataSchema } from 'lib/miden/metadata/storage';
import { getBech32AddressFromAccountId } from 'lib/miden/sdk/helpers';
import {
  getCurrentWasmLockHold,
  getMidenClient,
  tryWithWasmClientLock,
  withWasmClientLock,
  type WasmLockHold
} from 'lib/miden/sdk/miden-client';
import { WASM_LOCK_SYNC_WATCHDOG_MS, WasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';
import { withStorageDeadline } from 'lib/miden/storage-deadline';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { getNativeAssetIdSync } from 'lib/miden-chain/native-asset';
import { withRpcTimeout } from 'lib/miden-chain/rpc-timeout';
import type { TokenPrices } from 'lib/prices';

import { balancePrice } from './balancePrice';
import { ALL_TOKENS_BASE_METADATA_STORAGE_KEY, setTokensBaseMetadata } from '../../miden/front/assets';

export interface FetchBalancesOptions {
  /** Plain provenance of the vault read; the caller tags the final rows only when they land. */
  onSnapshot?: (snapshot: BalanceSnapshot) => void;
  /** Callback to update asset metadata in the store */
  setAssetsMetadata?: (metadata: Record<string, AssetMetadata>) => void;
  /**
   * The faucet's own record of a token, never an entry an override made: only a faucet with one skips the
   * metadata fetch. The store passes its accessor; without it, `tokenMetadatas` are taken as the records.
   */
  faucetMetadataOf?: (faucetId: string) => AssetMetadata | undefined;
  /** Called for each faucet whose row this read built with an override, so the landing can apply the current one */
  onOverrideApplied?: (faucetId: string) => void;
  /** Called once with the display faucet setting this read builds the MIDEN row for, so the landing records that one */
  onDisplayFaucetId?: (faucetId: string | null) => void;
  /** Token prices from Binance API (symbol -> { price, change24h }) */
  tokenPrices?: TokenPrices;
  /**
   * Queue for the WASM lock instead of skipping when it is busy. The store's fetchBalances
   * action, the one caller, passes `balances[address] === undefined`: with nothing on
   * screen yet, a skipping read starves while the sync and note reads keep the lock's
   * queue full (#1123), while a refresh must never wait, or it reopens the SelectToken
   * stall described below.
   */
  waitForLock?: boolean;
  /** False once the caller's read is obsolete (for example, storage became unavailable mid-flight). */
  isCurrent?: () => boolean;
}

/**
 * One balance read in flight per address. The store's fetchBalances action, which the
 * Ready-time read and the `useAllBalances` poll both go through, holds an address here
 * while its read runs and skips one already held, so no reader queues a second hold
 * behind another's read. It releases the address in `finally`.
 */
export const fetchingAddresses = new Set<string>();

/**
 * The most time a read takes after it releases the WASM lock. It exceeds the sequential inner deadlines in that part:
 * schema check (10 s) + native-asset hydration (10 s) + native faucet discovery (two attempts of 15 s) +
 * native-asset write (10 s) + metadata lookups (15 s) + batched metadata write (10 s) = 85 s, plus 5 s margin.
 */
export const BALANCE_ROWS_TIMEOUT_MS = 90_000;

/** Plain diagnostics only: observing a skipped E2E read must not take the lock or grant a fused probe. */
export function balanceReadStateForTest(address: string) {
  const hold = getCurrentWasmLockHold();
  return {
    inFlight: fetchingAddresses.has(address),
    fused: isSyncFused('balances'),
    fuseUntilMs: syncFuseUntilMs('balances'),
    network: `${getEffectiveNetworkName()}:${getEffectiveRpcUrl()}`,
    lock:
      hold === null ? null : { label: hold.label, pauseCount: hold.pauseCount, normalCeilingMs: hold.normalCeilingMs }
  };
}

type SdkAccount = NonNullable<Awaited<ReturnType<Awaited<ReturnType<typeof getMidenClient>>['getAccount']>>>;

const UNRESOLVED_RETRY_BASE_MS = 30_000;
const UNRESOLVED_RETRY_MAX_MS = 15 * 60_000;

/**
 * Faucets whose metadata could not be resolved, and the earliest time to try
 * them again.
 *
 * Two bad options meet here. Persisting the placeholder answers the question
 * forever with a guess — the skip filter below never asks again, so the wrong
 * decimals outlive whatever caused the failure. Not persisting it re-asks on
 * every refresh, and balances refresh every few seconds, so a faucet that
 * simply cannot be read turns into a permanent RPC drip.
 *
 * So neither is stored: the record stays absent, and the retry is spaced out
 * here instead. A faucet that resolves later still heals, and one that never
 * will costs a request every quarter of an hour rather than every five seconds.
 * Module-scoped because it is a rate limit, not state — losing it on reload
 * only means one more attempt.
 */
const unresolvedFaucets = new Map<string, { attempts: number; nextAttemptAt: number }>();

function shouldRetryUnresolved(assetId: string, now: number): boolean {
  const seen = unresolvedFaucets.get(assetId);
  return seen === undefined || now >= seen.nextAttemptAt;
}

function recordUnresolved(assetId: string, now: number): void {
  const attempts = (unresolvedFaucets.get(assetId)?.attempts ?? 0) + 1;
  const backoff = Math.min(UNRESOLVED_RETRY_BASE_MS * 2 ** (attempts - 1), UNRESOLVED_RETRY_MAX_MS);
  unresolvedFaucets.set(assetId, { attempts, nextAttemptAt: now + backoff });
}

/** Exported for tests: the backoff is process-wide and would otherwise leak between cases. */
export function __resetUnresolvedFaucetsForTest(): void {
  unresolvedFaucets.clear();
}

/**
 * E2E-only: parse a Guardian account's on-chain auth structure (signer set +
 * procedure thresholds) with `AccountInspector` — a pure storage read, no
 * signing/load — and stash it on `globalThis.__TEST_GUARDIAN_AUTH_STRUCTURE__`
 * keyed by address, so `__TEST_GUARDIAN_AUTH__` can serve it without any WASM
 * call. No-op for non-multisig accounts. Tree-shaken from production.
 *
 * Also stashes the active guardian-operator commitment via
 * `getGuardianCommitmentFromAccount` — a SEPARATE storage slot
 * (`GUARDIAN_SLOT_NAMES.PUBLIC_KEY`) from the multisig `signerCommitments`
 * (`[hot, cold]`) that `AccountInspector` reads. A guardian switch changes
 * this commitment while the signer set / `update_guardian` threshold stay
 * put, so verifying a switch requires this field, not `signerCommitments`.
 */
async function captureGuardianAuthStructureForTest(address: string, account: SdkAccount): Promise<void> {
  try {
    const { AccountInspector } = await import('@openzeppelin/miden-multisig-client');
    const config = AccountInspector.fromAccount(account);
    if (!config.signerCommitments || config.signerCommitments.length === 0) {
      // eslint-disable-next-line no-console
      console.log('[E2E] captureGuardianAuthStructure: not a multisig account (0 signers), skipping', address);
      return;
    }
    const holder = globalThis as {
      __TEST_GUARDIAN_AUTH_STRUCTURE__?: Record<
        string,
        {
          threshold: number;
          signerCommitments: string[];
          signerSchemes?: Array<'ecdsa' | 'falcon' | null>;
          guardianScheme?: 'ecdsa' | 'falcon' | null;
          procedureThresholds: Record<string, number>;
          guardianCommitment?: string;
        }
      >;
    };
    holder.__TEST_GUARDIAN_AUTH_STRUCTURE__ = {
      ...(holder.__TEST_GUARDIAN_AUTH_STRUCTURE__ ?? {}),
      [address]: {
        threshold: config.threshold,
        signerCommitments: config.signerCommitments,
        signerSchemes: config.signerCommitments.map((commitment, index) => {
          const signer = config.signers?.[index];
          return signer?.commitment === commitment ? signer.scheme : null;
        }),
        guardianScheme: config.guardianScheme,
        procedureThresholds: Object.fromEntries(config.procedureThresholds),
        guardianCommitment: getGuardianCommitmentFromAccount(account)
      }
    };
    // eslint-disable-next-line no-console
    console.log('[E2E] captureGuardianAuthStructure: stashed', address, 'signers=', config.signerCommitments.length);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.log('[E2E] captureGuardianAuthStructure failed:', e instanceof Error ? e.message : String(e));
  }
}

/**
 * Fetch all token balances for an account
 *
 * This is the single source of truth for balance fetching logic.
 * Called only by the store's fetchBalances action, which every reader goes through.
 *
 * By default the `getAccount` WASM read runs under a NON-BLOCKING attempt on
 * the wallet WASM mutex (`tryWithWasmClientLock`): it must not stall behind long
 * writes like `syncState` (stacking a blocking mutex on top of the SDK's queue
 * used to hang the Send-flow SelectToken tile past Playwright's 10s click
 * budget), but it also must not run un-serialized while a transaction holds the
 * lock - during a transaction's `_withInnerWebClient` window the SDK runs an
 * un-locked read inline and double-borrows the WASM RefCell, trapping the
 * client. If the lock is busy this returns `null` (skip this refresh; the
 * caller keeps its prior balances and retries next cycle). With
 * `options.waitForLock` it queues instead and returns `null` only when the
 * `balances` sync fuse is lit. Metadata fetching uses RpcClient directly and doesn't touch the WASM client,
 * so it stays outside the lock.
 */
export async function fetchBalances(
  address: string,
  tokenMetadatas: Record<string, AssetMetadata>,
  options: FetchBalancesOptions = {}
): Promise<TokenBalanceData[] | null> {
  const {
    faucetMetadataOf = (faucetId: string) => tokenMetadatas[faucetId],
    onSnapshot,
    waitForLock = false,
    isCurrent = () => true
  } = options;

  // The faucets' own records, never a store entry an override made: the overrides read from storage
  // apply on top, so a reset that landed while this read was in flight is not undone by it.
  const localMetadatas: Record<string, AssetMetadata> = {};
  for (const id of Object.keys(tokenMetadatas)) {
    const record = faucetMetadataOf(id);
    if (record) localMetadatas[id] = record;
  }

  // Read the account under the wallet WASM mutex. `getAccount` borrows the
  // WebClient's single RefCell; while a transaction is mid-`_withInnerWebClient`
  // (or a `syncState` runs) an un-locked read would run inline / double-borrow
  // and trap the client. Acquiring the lock around the read closes that window.
  // By default this is a NON-BLOCKING attempt: we skip (not queue) when the
  // lock is busy, so we never stall behind long writes; `waitForLock` queues.
  // Bounded at the SYNC ceiling rather than left on the 5-minute backstop (#777): a
  // skipping read wins the instant-after-eviction window by chance; a waiting read
  // queued behind the evicted holder wins it reliably instead, since it is already
  // next in line. Either way the read has to rebuild the client, and the new
  // client's genesis fetch goes to the node that just parked.
  // Fused (#777): this probe's own last holds were evicted by the watchdog, which means
  // the realm's call is parked and the client the next lap builds parks on it too.
  // Skipping is the same outcome the non-blocking try already produces when the mutex is
  // busy — `null`, which callers read as "no fresh balances this lap" and leaves the
  // displayed figures alone — so the fused path needs no new contract, only the same one
  // taken earlier and without a 120s hold and a leaked client to pay for it.
  // The lock is asked for before any storage await, so a caller running ahead of the
  // React effects (the Ready-time read) is queued ahead of the first sync (#1123).
  if (isSyncFused('balances') || !isCurrent()) return null;

  const readAccount = async (hold: WasmLockHold) => {
    if (!isCurrent()) return null;
    const finishSnapshot = beginBalanceSnapshot();
    const acc = await midenClientProxy.getAccount(address);

    // E2E-only: capture a Guardian account's on-chain auth structure while we
    // already hold the account, so `__TEST_GUARDIAN_AUTH__` can read it as a
    // plain value instead of its own blocking-eval WASM read (which gets starved
    // on the single-threaded iOS main thread). The structure is immutable, so a
    // slightly-old capture is correct. Gated on MIDEN_E2E_TEST, tree-shaken from
    // production.
    if (process.env.MIDEN_E2E_TEST === 'true' && acc) {
      // Guarded on its own, not merely behind it: the capture dynamically imports the
      // multisig client and then makes its OWN WASM calls on this borrowed account, so
      // an eviction during the account read above must stop it here. Reachable only
      // under the flag - but the resilience suite is exactly the one that drives
      // evictions at a real client, which is where a double borrow would surface.
      if (getCurrentWasmLockHold() !== hold) {
        throw new WasmClientPoisonedError('watchdog', new Error('balance read abandoned before the E2E capture'));
      }
      await captureGuardianAuthStructureForTest(address, acc);
    }

    // Checked immediately before the vault read, and after EVERY await above it -
    // the account read and, under the E2E flag, the guardian-auth capture. An eviction
    // during either releases the mutex without stopping this callback, and `vault()` is
    // a WASM call on an object borrowed from the client's RefCell, so continuing is the
    // double borrow the lock exists to prevent rather than a merely stale read.
    if (getCurrentWasmLockHold() !== hold) {
      throw new WasmClientPoisonedError('watchdog', new Error('balance read abandoned before the vault read'));
    }

    // `fungibleAssets()` is on the Account object (not the shared WebClient
    // RefCell); extract it here so the rest of the fn works off plain values.
    const acctAssets = acc ? (acc.vault().fungibleAssets() as FungibleAsset[]) : [];
    return { account: (acc ?? null) as typeof acc | null, assets: acctAssets, snapshot: finishSnapshot(acc) };
  };
  const lockOptions = { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'balances' };
  const reportFailure = (e: unknown): never => {
    // Report before rethrowing, so this probe accumulates its own evidence. Bounding the
    // hold capped one park at 120s; only the fuse stops the wallet re-entering that park
    // — and leaking the client it poisoned — on the very next refresh, indefinitely.
    if (isCurrent()) noteProbeFailure('balances', e);
    throw e;
  };

  const read = waitForLock
    ? await withWasmClientLock(readAccount, lockOptions).then(value => ({ ran: true as const, value }), reportFailure)
    : await tryWithWasmClientLock(readAccount, lockOptions).catch(reportFailure);

  if (!read.ran) {
    // A `withWasmClientLock` op (a transaction or sync) holds the client — skip
    // this refresh so we neither stall behind it nor race its inner window.
    // Deliberately NOT reported to the fuse either way: no hold was taken, so this lap
    // is evidence of nothing about the node.
    return null;
  }
  if (!read.value || !isCurrent()) return null;
  // The call went through, which is the one observation that puts this probe's fuse out.
  noteSyncSuccess('balances');
  const { account, assets } = read.value;
  onSnapshot?.(read.value.snapshot);

  // The lock is free from here, so its watchdog does not limit the storage waits below. The caller holds the
  // address in `fetchingAddresses` until this settles: without a limit, one lost reply stops each later refresh.
  return withStorageDeadline(
    isLive =>
      buildBalanceRows(address, account, assets, localMetadatas, {
        ...options,
        faucetMetadataOf,
        isCurrent: () => isLive() && isCurrent()
      }),
    'balance-rows',
    BALANCE_ROWS_TIMEOUT_MS
  );
}

/** Builds the rows of a landed account read. It runs outside the WASM lock and stops when `isCurrent` is false. */
async function buildBalanceRows(
  address: string,
  account: SdkAccount | null,
  assets: FungibleAsset[],
  localMetadatas: Record<string, AssetMetadata>,
  options: FetchBalancesOptions & Required<Pick<FetchBalancesOptions, 'faucetMetadataOf' | 'isCurrent'>>
): Promise<TokenBalanceData[] | null> {
  const {
    setAssetsMetadata,
    faucetMetadataOf,
    onOverrideApplied,
    onDisplayFaucetId,
    tokenPrices = {},
    isCurrent
  } = options;
  const balances: TokenBalanceData[] = [];

  // This read publishes the cached records below. Clear an old-shape cache first, so they do not survive the clear.
  await ensureTokensMetadataSchema(fetchFromStorage, putToStorage, isCurrent).catch(error =>
    console.warn('Token metadata cache check failed', error)
  );
  if (!isCurrent()) return null;
  const cachedMetadatas =
    (await fetchFromStorage<Record<string, AssetMetadata>>(ALL_TOKENS_BASE_METADATA_STORAGE_KEY)) || {};
  if (!isCurrent()) return null;
  // Read from storage, not from the store: the Ready-time read can run before the provider loads them.
  // The cached records below replace the store's entries, so the overrides are applied again to each row.
  const overrides = await getTokenMetadataOverrides().catch((error): TokenMetadataOverrides => {
    console.warn('Token metadata overrides read failed', error);
    return {};
  });
  if (!isCurrent()) return null;
  const midenFaucetId = await getFaucetIdSetting();
  if (!isCurrent()) return null;
  onDisplayFaucetId?.(midenFaucetId);
  const actualNativeId = getNativeAssetIdSync();

  // Fetch missing metadata OUTSIDE the lock — RpcClient doesn't use the WASM client
  const fetchedMetadatas: Record<string, AssetMetadata> = { ...cachedMetadatas };

  // Fetch missing metadata for non-MIDEN tokens
  {
    const now = Date.now();
    const metadataFetchPromises = assets
      .filter(asset => {
        const assetId = getBech32AddressFromAccountId(asset.faucetId());
        return (
          assetId !== actualNativeId &&
          !cachedMetadatas[assetId] &&
          !faucetMetadataOf(assetId) &&
          shouldRetryUnresolved(assetId, now)
        );
      })
      .map(async asset => {
        if (!isCurrent()) return;
        const assetId = getBech32AddressFromAccountId(asset.faucetId());
        // A lookup can fail two ways, and both used to end the same: the guess
        // was written to the store as though it were the answer. It throws when
        // the RPC or the WASM client is unavailable, and it RETURNS the
        // placeholder when the faucet was reached but could not be read. The
        // second is the one that hid here — it lands on the success path, so it
        // was persisted despite `fetchChainTokenMetadata` deliberately not caching
        // it "so a later fetch can retry".
        //
        // Either way the placeholder is used for THIS refresh only: it goes to
        // `localMetadatas`, which keeps the token on screen, and never to
        // `fetchedMetadatas`, which is what gets persisted and published.
        try {
          // Bounded to one attempt: this read holds the address's in-flight entry, and a node that
          // accepts the lookup and never answers would otherwise hold it for the session.
          // Pass `() => false` so `fetchChainTokenMetadata` skips side-effect persistence inside the RPC wait;
          // `buildBalanceRows` persists all newly resolved records once in a single batch below.
          const tokenMetadata = await withRpcTimeout(
            () => fetchChainTokenMetadata(assetId, () => false),
            'balance-token-metadata',
            {
              retries: 0
            }
          );
          if (!isCurrent()) return;
          if (hasKnownScale(tokenMetadata)) {
            fetchedMetadatas[assetId] = tokenMetadata;
            unresolvedFaucets.delete(assetId);
          } else {
            localMetadatas[assetId] = tokenMetadata;
            recordUnresolved(assetId, now);
          }
        } catch (e) {
          if (!isCurrent()) return;
          console.warn('Failed to fetch metadata for', assetId, e);
          localMetadatas[assetId] = DEFAULT_TOKEN_METADATA;
          recordUnresolved(assetId, now);
        }
      });
    await Promise.all(metadataFetchPromises);
    if (!isCurrent()) return null;
  }

  // Handle case where account doesn't exist (outside the lock)
  if (!account) {
    console.warn(`Account not found: ${address}`);
    // Can only fabricate a "0 MIDEN" row once discovery has learned the
    // native asset ID. Until then return [] and let the UI render a skeleton.
    if (!midenFaucetId) return [];
    const nativeMetadata = getNativeDisplayMetadataSync(localMetadatas[midenFaucetId], midenFaucetId);
    return [
      {
        tokenId: midenFaucetId,
        tokenSlug: nativeMetadata.symbol,
        metadata: nativeMetadata,
        ...balancePrice(tokenPrices, midenFaucetId, nativeMetadata.symbol),
        balance: 0,
        balanceBaseUnits: '0'
      }
    ];
  }

  // Update metadata stores with newly fetched metadata (outside the lock)
  const toPersist: Record<string, AssetMetadata> = {};
  for (const [id, metadata] of Object.entries(fetchedMetadatas)) {
    localMetadatas[id] = metadata;
    // A record that came from the cache is already stored: only a record this read resolved needs a write.
    if (metadata !== cachedMetadatas[id]) toPersist[id] = metadata;
  }
  if (Object.keys(toPersist).length > 0) {
    if (!isCurrent()) return null;
    try {
      await setTokensBaseMetadata(toPersist, isCurrent);
    } catch (error) {
      console.warn('Failed to persist token metadata', error);
    }
  }
  for (const [id, metadata] of Object.entries(fetchedMetadatas)) {
    if (!isCurrent()) return null;
    setAssetsMetadata?.({ [id]: metadata });
  }

  // Build balance list
  let hasMiden = false;
  const nativeMetadata = getNativeDisplayMetadataSync(localMetadatas[midenFaucetId ?? ''], midenFaucetId);

  for (const asset of assets) {
    const tokenId = getBech32AddressFromAccountId(asset.faucetId());
    const isMiden = tokenId === midenFaucetId;

    if (isMiden) {
      hasMiden = true;
    }

    // The placeholder rather than a `continue`: an unresolved faucet is a real
    // holding, and dropping the row hides an asset the user owns. It carries
    // `scaleIsUnknown`, so the row renders as a name without a quantity instead
    // of a number derived from guessed decimals. This also keeps the token
    // visible while its lookup is in backoff, and matches what the sync path
    // (`updateBalancesFromSyncData`) already does for the same case.
    const tokenMetadata =
      tokenId === actualNativeId
        ? getNativeDisplayMetadataSync(localMetadatas[tokenId], tokenId)
        : isMiden
          ? nativeMetadata
          : applyOverrideFor(tokenId, localMetadatas[tokenId] ?? DEFAULT_TOKEN_METADATA, overrides);
    if (tokenId !== actualNativeId && !isMiden && overrideFor(overrides, tokenId)) onOverrideApplied?.(tokenId);

    const balance = new BigNumber(asset.amount().toString()).div(10 ** tokenMetadata.decimals);

    balances.push({
      tokenId,
      tokenSlug: tokenMetadata.symbol,
      metadata: tokenMetadata,
      ...balancePrice(tokenPrices, tokenId, tokenMetadata.symbol),
      balance: balance.toNumber(),
      balanceBaseUnits: asset.amount().toString()
    });
  }

  // Always include MIDEN token (even if balance is 0) — but only if we
  // actually know what ID the native asset is. Pre-discovery we omit the
  // placeholder row; the UI shows a skeleton until discovery resolves and a
  // re-fetch adds the correct row.
  if (!hasMiden && midenFaucetId) {
    balances.push({
      tokenId: midenFaucetId,
      tokenSlug: nativeMetadata.symbol,
      metadata: nativeMetadata,
      ...balancePrice(tokenPrices, midenFaucetId, nativeMetadata.symbol),
      balance: 0,
      balanceBaseUnits: '0'
    });
  }

  return balances;
}
