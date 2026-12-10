import { readEarnedBadges, BADGE_STORAGE_KEY } from 'lib/badges/types';
import { midenClientProxy } from 'lib/miden/back/miden-client-proxy';
import { isStored } from 'lib/miden/back/safe-storage';
import { fetchFromStorage, inStorageTurn, putToStorage } from 'lib/miden/front/storage';
import { isSyncFused, noteProbeFailure, noteSyncSuccess } from 'lib/miden/front/sync-fuse';
import * as Repo from 'lib/miden/repo';
import { withWasmClientLock } from 'lib/miden/sdk/miden-client';
import { WASM_LOCK_SYNC_WATCHDOG_MS } from 'lib/miden/sdk/wasm-client-poison';
import {
  getActiveOverride,
  getEffectiveNetworkName,
  hasCustomEndpointOverride
} from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { buildPerpsInfoClient } from 'lib/perps/info-client';
import type { PerpsUserFill } from 'lib/perps/types';
import type { PredictionHoldingPosition, PredictionSettledOutcome } from 'lib/predictions/types';
import { buildHip4InfoClient } from 'lib/predictions/venues/hyperliquid-hip4/info-client';
import type { TokenPrices } from 'lib/prices/binance';
import { getBridgeConfigSnapshot, type BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { selectPerpsConfig, selectPredictionsConfig, selectRewardsConfig } from 'lib/remote-config/values';

import { computeSeasonalRewards, type ComputeRewardsResult, type RewardsCandidateEvent } from './calculator';
import { resolveRewardsEligibility } from './eligibility';
import {
  isChainTxId,
  normalizeHyperCoreFills,
  readPendingMidenActivity,
  readSettledMidenTransactions
} from './evidence';
import { dispatchRewardsNotifications, evaluatePendingRewardsNotifications } from './notifications';
import { evaluateQuests, questClaimKey } from './quests';
import { DAY_MS, resolveActiveSeason, SEASON_1_START_MS } from './seasons';
import {
  getRewardsLifecycleGeneration,
  invalidateRewardsLifecycle,
  registerRewardsResetHook,
  sanitizeRewardsPrefs,
  sanitizeRewardsState,
  sanitizeSeasonArchives,
  useRewardsStore
} from './store';
import { tierForPoints } from './tiers';
import {
  REWARDS_ARCHIVES_STORAGE_KEY,
  REWARDS_CURSORS_STORAGE_KEY,
  REWARDS_PREFS_STORAGE_KEY,
  REWARDS_STATE_STORAGE_KEY,
  type BurnerFillCursor,
  type IRewardsReceipt,
  type PendingRewardsActivity,
  type RewardsCursorsMap,
  type RewardsPersistedState,
  type SeasonArchive
} from './types';

const SECONDARY_POLL_MIN_INTERVAL_MS = 60_000;
const HYPERLIQUID_FILL_PAGE_LIMIT = 2_000;
const MAX_FILL_PAGES_PER_BURNER = 5;

const walletStillStored = () => isStored('vault_check');

function defaultIsMainnetActive(): boolean {
  return getEffectiveNetworkName() === MIDEN_NETWORK_NAME.MAINNET && !hasCustomEndpointOverride(getActiveOverride());
}

function defaultJitterWait(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function randomSecondaryJitterMs(): number {
  return 1_500 + Math.floor(Math.random() * 2_500);
}

/**
 * Reconstructs previously persisted HyperCore candidate events (`perps-fill`, `pred-fill`, `pred-outcome`)
 * from Dexie `Repo.rewardsReceipts` so lock/popup/extension restarts NEVER lose earned HyperCore receipts
 * when `REWARDS_CURSORS_STORAGE_KEY` only queries delta fills (`lastFillTimeMs + 1`).
 */
export function reconstructHyperCoreEvents(receipts: readonly IRewardsReceipt[]): RewardsCandidateEvent[] {
  const out: RewardsCandidateEvent[] = [];
  for (const r of receipts) {
    const meta = r.meta;
    if (!meta) continue;
    if (r.vertical === 'perps' && typeof meta.coin === 'string' && typeof meta.oid === 'number') {
      out.push({
        kind: 'perps-fill',
        id: r.id,
        accountId: r.accountId,
        burnerLower: typeof meta.burnerLower === 'string' ? meta.burnerLower : '0x',
        oid: meta.oid,
        coin: meta.coin,
        side: meta.side === 'A' ? 'A' : 'B',
        dir: typeof meta.dir === 'string' ? meta.dir : '',
        notionalUsd: r.notionalUsd,
        feeUsd: typeof meta.feeUsd === 'number' && Number.isFinite(meta.feeUsd) ? meta.feeUsd : 0,
        settledAt: r.settledAt
      });
    } else if (r.vertical === 'predictions' && typeof meta.outcomeId === 'number' && typeof meta.oid === 'number') {
      out.push({
        kind: 'pred-fill',
        id: r.id,
        accountId: r.accountId,
        burnerLower: typeof meta.burnerLower === 'string' ? meta.burnerLower : '0x',
        oid: meta.oid,
        outcomeId: meta.outcomeId,
        outcomeSide: meta.outcomeSide === 1 ? 1 : 0,
        action: meta.action === 'sell' ? 'sell' : 'buy',
        notionalUsd: r.notionalUsd,
        settledAt: r.settledAt,
        ...(typeof meta.minOrderNotionalUsd === 'number' && Number.isFinite(meta.minOrderNotionalUsd)
          ? { minOrderNotionalUsd: meta.minOrderNotionalUsd }
          : {})
      });
    } else if (
      r.vertical === 'pred-win' &&
      typeof meta.outcomeId === 'number' &&
      typeof meta.totalCostUsd === 'number' &&
      typeof meta.netProfitUsd === 'number'
    ) {
      out.push({
        kind: 'pred-outcome',
        id: r.id,
        accountId: r.accountId,
        burnerLower: 'wallet',
        outcomeId: meta.outcomeId,
        totalCostUsd: meta.totalCostUsd,
        netProfitUsd: meta.netProfitUsd,
        settledAt: r.settledAt
      });
    }
  }
  return out;
}

export interface PerpsSnapshotIngestInput {
  accountId: string;
  burnerAddress: string;
  fills: readonly PerpsUserFill[];
  isTestnet: boolean;
}

export interface PredictionsSnapshotIngestInput {
  accountId: string;
  burnerAddress: string;
  fills: readonly PerpsUserFill[];
  holdings?: readonly PredictionHoldingPosition[];
  settledOutcomes?: Readonly<Record<number, PredictionSettledOutcome>>;
  isTestnet: boolean;
  minOrderNotionalUsd?: number;
}

export interface SecondaryBurnerDescriptor {
  venue: 'perps' | 'predictions';
  accountId: string;
  address: string;
  apiUrl: string;
  activated: boolean;
  isTestnet: boolean;
  hasEvmKey: boolean;
  isActiveBurner?: boolean;
  minOrderNotionalUsd?: number;
}

export interface RewardsAccountMeta {
  publicKey: string;
  evmAddress?: string;
}

export interface RewardsVenueSnapshotMeta {
  hydratedAccountPublicKey: string | null;
  burnerLoadError: string | null;
  activeBurnerIndex: number;
  hasAnyExposure: boolean;
  burnerSnapshots: Record<number, { address?: string; activated?: boolean }>;
}

export interface RewardsRuntimeBridge {
  getWalletAccounts: () => readonly RewardsAccountMeta[];
  getPerpsState: () => RewardsVenueSnapshotMeta | null;
  getPredictionsState: () => RewardsVenueSnapshotMeta | null;
}

const EMPTY_RUNTIME_BRIDGE: RewardsRuntimeBridge = {
  getWalletAccounts: () => [],
  getPerpsState: () => null,
  getPredictionsState: () => null
};

export interface RewardsEngineDeps {
  now: () => number;
  isMainnet: () => boolean;
  getAccounts: () => string[];
  getAccountMetas: () => readonly RewardsAccountMeta[];
  getExposureFlags: () => { hasPerpsExposure: boolean; hasPredictionsExposure: boolean };
  getBridgeSnapshot: () => BridgeConfigSnapshot;
  getPrices: () => TokenPrices | undefined;
  readMidenEvents: (accounts: readonly string[], prices?: TokenPrices) => Promise<RewardsCandidateEvent[]>;
  readPendingActivity: (accounts: readonly string[]) => Promise<PendingRewardsActivity[]>;
  readPersistedSeasonReceipts: (seasonId: string) => Promise<IRewardsReceipt[]>;
  getSecondaryBurners: () => SecondaryBurnerDescriptor[];
  fetchBurnerFills: (
    venue: 'perps' | 'predictions',
    apiUrl: string,
    address: string,
    startTimeMs: number
  ) => Promise<PerpsUserFill[]>;
  canVerifyWasm: () => boolean;
  verifyChainTxCommitted: (txId: string, checkable: () => boolean) => Promise<boolean | null>;
  reportWasmVerified: () => void;
  fetchStorage: (key: string) => Promise<unknown>;
  putStorage: (key: string, value: unknown) => Promise<void>;
  inTurn: <T>(name: string, op: () => Promise<T>) => Promise<T>;
  isWalletStored: () => Promise<boolean>;
  replaceSeasonReceipts: (
    seasonId: string,
    receipts: ComputeRewardsResult['receipts'],
    isCurrent?: () => boolean
  ) => Promise<void>;
  notify: typeof dispatchRewardsNotifications;
  randomJitterMs: () => number;
  waitMs: (ms: number) => Promise<void>;
}

class RewardsLifecycleAbortedError extends Error {
  constructor() {
    super('Rewards lifecycle invalidated during receipt replacement');
  }
}

function rewardsAccountIdentity(accounts: readonly string[]): string {
  return JSON.stringify([...accounts].sort());
}

type DispatchedQuestClaim = {
  token: number;
  accountIdentity: string;
};

const dispatchedQuestClaims = new Map<string, DispatchedQuestClaim>();
const dispatchedQuestClaimListeners = new Set<() => void>();
let dispatchedQuestClaimToken = 0;
let readPublishedRewardAccounts: () => readonly string[] = () => [];

function dispatchedQuestClaimMapKey(accountIdentity: string, questKey: string): string {
  return `${accountIdentity}\n${questKey}`;
}

function notifyDispatchedQuestClaims(): void {
  for (const listener of [...dispatchedQuestClaimListeners]) {
    try {
      listener();
    } catch {
      // A view update must not abandon or fail the claim that changed the reservation.
    }
  }
}

export function readRewardsAccountIdentity(): string {
  return rewardsAccountIdentity(readPublishedRewardAccounts());
}

export function isDispatchedQuestClaimReserved(accountIdentity: string, questKey: string): boolean {
  return dispatchedQuestClaims.has(dispatchedQuestClaimMapKey(accountIdentity, questKey));
}

export function subscribeDispatchedQuestClaims(listener: () => void): () => void {
  dispatchedQuestClaimListeners.add(listener);
  return () => {
    dispatchedQuestClaimListeners.delete(listener);
  };
}

function beginDispatchedQuestClaim(accountIdentity: string, questKey: string): number | null {
  const mapKey = dispatchedQuestClaimMapKey(accountIdentity, questKey);
  if (dispatchedQuestClaims.has(mapKey)) return null;
  const token = ++dispatchedQuestClaimToken;
  dispatchedQuestClaims.set(mapKey, { token, accountIdentity });
  notifyDispatchedQuestClaims();
  return token;
}

function noteCanonicalQuestClaim(accountIdentity: string, questKey: string, token: number): boolean {
  const mapKey = dispatchedQuestClaimMapKey(accountIdentity, questKey);
  const existing = dispatchedQuestClaims.get(mapKey);
  if (existing) return existing.token === token;
  dispatchedQuestClaims.set(mapKey, { token, accountIdentity });
  notifyDispatchedQuestClaims();
  return true;
}

function endDispatchedQuestClaim(accountIdentity: string, token: number): void {
  let released = false;
  for (const [mapKey, entry] of dispatchedQuestClaims) {
    if (entry.token === token && entry.accountIdentity === accountIdentity) {
      dispatchedQuestClaims.delete(mapKey);
      released = true;
    }
  }
  if (released) notifyDispatchedQuestClaims();
}

function createDefaultDeps(getBridge: () => RewardsRuntimeBridge): RewardsEngineDeps {
  return {
    now: () => Date.now(),
    isMainnet: defaultIsMainnetActive,
    getAccounts: () =>
      getBridge()
        .getWalletAccounts()
        .map(a => a.publicKey),
    getAccountMetas: () => getBridge().getWalletAccounts(),
    getExposureFlags: () => ({
      hasPerpsExposure: Boolean(getBridge().getPerpsState()?.hasAnyExposure),
      hasPredictionsExposure: Boolean(getBridge().getPredictionsState()?.hasAnyExposure)
    }),
    getBridgeSnapshot: () => getBridgeConfigSnapshot(),
    getPrices: () => undefined,
    readMidenEvents: (accounts, prices) => readSettledMidenTransactions(accounts, prices),
    readPendingActivity: accounts => readPendingMidenActivity(accounts),
    readPersistedSeasonReceipts: seasonId =>
      Repo.rewardsReceipts
        .where('seasonId')
        .equals(seasonId)
        .toArray()
        .catch(() => []),
    getSecondaryBurners: () => {
      const out: SecondaryBurnerDescriptor[] = [];
      const bridge = getBridge();
      const accountsByKey = new Map(bridge.getWalletAccounts().map(a => [a.publicKey, a]));
      const snap = getBridgeConfigSnapshot();
      const perpsCfg = selectPerpsConfig(snap);
      const predCfg = selectPredictionsConfig(snap);

      const perpsState = bridge.getPerpsState();
      if (perpsState?.hydratedAccountPublicKey && perpsCfg?.apiUrl) {
        const acct = accountsByKey.get(perpsState.hydratedAccountPublicKey);
        const hasEvmKey = Boolean(acct?.evmAddress) && perpsState.burnerLoadError !== 'no-evm-key';
        for (const [idxStr, burnerSnap] of Object.entries(perpsState.burnerSnapshots)) {
          const idx = Number(idxStr);
          if (!burnerSnap?.address) continue;
          out.push({
            venue: 'perps',
            accountId: perpsState.hydratedAccountPublicKey,
            address: burnerSnap.address,
            apiUrl: perpsCfg.apiUrl,
            activated: Boolean(burnerSnap.activated),
            isTestnet: perpsCfg.isTestnet === true,
            hasEvmKey,
            isActiveBurner: idx === perpsState.activeBurnerIndex
          });
        }
      }

      const predState = bridge.getPredictionsState();
      if (predState?.hydratedAccountPublicKey && predCfg?.apiUrl) {
        const acct = accountsByKey.get(predState.hydratedAccountPublicKey);
        const hasEvmKey = Boolean(acct?.evmAddress) && predState.burnerLoadError !== 'no-evm-key';
        for (const [idxStr, burnerSnap] of Object.entries(predState.burnerSnapshots)) {
          const idx = Number(idxStr);
          if (!burnerSnap?.address) continue;
          out.push({
            venue: 'predictions',
            accountId: predState.hydratedAccountPublicKey,
            address: burnerSnap.address,
            apiUrl: predCfg.apiUrl,
            activated: Boolean(burnerSnap.activated),
            isTestnet: predCfg.isTestnet === true,
            hasEvmKey,
            isActiveBurner: idx === predState.activeBurnerIndex,
            minOrderNotionalUsd: predCfg.minOrderNotionalUsd
          });
        }
      }
      return out;
    },
    fetchBurnerFills: async (venue, apiUrl, address, startTimeMs) => {
      const hexAddress = (address.startsWith('0x') ? address : `0x${address}`) as `0x${string}`;
      if (venue === 'perps') {
        return buildPerpsInfoClient({ apiUrl }).fetchUserFillsByTime(hexAddress, startTimeMs);
      }
      return buildHip4InfoClient({ apiUrl }).fetchUserFillsByTime(hexAddress, startTimeMs);
    },
    canVerifyWasm: () => defaultIsMainnetActive() && !isSyncFused('rewards-verdict') && !isSyncFused('idle-sync'),
    verifyChainTxCommitted: (txId, checkable) =>
      withWasmClientLock<boolean | null>(
        async () => (checkable() ? (await midenClientProxy.getTransactionCommitState(txId)) === 'committed' : null),
        { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'rewards-commit-verdict' }
      ).catch((error: unknown) => {
        noteProbeFailure('rewards-verdict', error);
        return null;
      }),
    reportWasmVerified: () => noteSyncSuccess('rewards-verdict'),
    fetchStorage: key => fetchFromStorage(key),
    putStorage: (key, value) => putToStorage(key, value),
    inTurn: (name, op) => inStorageTurn(name, op),
    isWalletStored: () => walletStillStored(),
    replaceSeasonReceipts: async (seasonId, receipts, isCurrent) => {
      await Repo.db.transaction('rw', Repo.rewardsReceipts, async () => {
        if (isCurrent && !isCurrent()) return;
        await Repo.rewardsReceipts.where('seasonId').equals(seasonId).delete();
        if (isCurrent && !isCurrent()) throw new RewardsLifecycleAbortedError();
        if (receipts.length > 0) {
          await Repo.rewardsReceipts.bulkPut(receipts);
        }
      });
    },
    notify: (candidates, nowMs) => dispatchRewardsNotifications(candidates, nowMs),
    randomJitterMs: randomSecondaryJitterMs,
    waitMs: defaultJitterWait
  };
}

function buildSeasonArchive(prevState: RewardsPersistedState, archivedAt: number): SeasonArchive | null {
  const match = /^season-(\d+)$/.exec(prevState.seasonId);
  const fallbackSeasonNumber = match ? Number(match[1]) : 1;
  const seasonNumber = prevState.seasonNumber ?? fallbackSeasonNumber;
  const fallbackSeason = resolveActiveSeason(
    SEASON_1_START_MS + Math.max(0, fallbackSeasonNumber - 1) * 90 * 24 * 60 * 60 * 1000
  );
  const peakTierId = tierForPoints(prevState.totalPoints).id;
  return {
    seasonId: prevState.seasonId,
    seasonNumber,
    startsAt: prevState.seasonStartsAt ?? fallbackSeason.startsAt,
    endsAt: prevState.seasonEndsAt ?? fallbackSeason.endsAt,
    totalPoints: prevState.totalPoints,
    volumePoints: prevState.receiptPoints,
    questPoints: prevState.questPoints,
    bonusPoints: Math.max(0, prevState.totalPoints - prevState.receiptPoints - prevState.questPoints),
    peakTierId,
    longestStreakWeeks: prevState.streak.longestWeeks,
    estimatedFeesSavedUsd: prevState.estimatedFeesSavedUsd,
    archivedAt
  };
}

export function createRewardsEngine(customDeps: Partial<RewardsEngineDeps> = {}) {
  let runtimeBridge: RewardsRuntimeBridge = EMPTY_RUNTIME_BRIDGE;
  const deps: RewardsEngineDeps = { ...createDefaultDeps(() => runtimeBridge), ...customDeps };
  readPublishedRewardAccounts = () => deps.getAccounts();

  let stopped = false;
  let running = false;
  let dirty = false;
  let pendingForceSecondary = false;
  let activeRunPromise: Promise<void> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSecondaryPollAt = 0;

  // In-memory normalized HyperCore delta cache (always merged on top of persisted Repo.rewardsReceipts).
  const activeIngestedEvents = new Map<string, RewardsCandidateEvent[]>();
  const polledSecondaryEvents = new Map<string, RewardsCandidateEvent[]>();
  const knownBurners = new Map<string, { venue: 'perps' | 'predictions'; accountId: string; address: string }>();
  const committedTxIds = new Set<string>();

  function mergeEventBucket(
    bucket: Map<string, RewardsCandidateEvent[]>,
    key: string,
    events: readonly RewardsCandidateEvent[]
  ): void {
    const prev = bucket.get(key) ?? [];
    if (prev.length === 0) {
      bucket.set(key, [...events]);
      return;
    }
    const merged = new Map<string, RewardsCandidateEvent>();
    for (const ev of prev) merged.set(ev.id, ev);
    for (const ev of events) merged.set(ev.id, ev);
    bucket.set(key, [...merged.values()]);
  }

  function mergeHyperCoreEvents(persistedReceipts: readonly IRewardsReceipt[]): RewardsCandidateEvent[] {
    const livePredOutcomeIds = new Set<number>();
    for (const list of polledSecondaryEvents.values()) {
      for (const ev of list) {
        if (ev.kind === 'pred-outcome') livePredOutcomeIds.add(ev.outcomeId);
      }
    }
    for (const list of activeIngestedEvents.values()) {
      for (const ev of list) {
        if (ev.kind === 'pred-outcome') livePredOutcomeIds.add(ev.outcomeId);
      }
    }

    const byId = new Map<string, RewardsCandidateEvent>();
    for (const ev of reconstructHyperCoreEvents(persistedReceipts)) {
      if (ev.kind === 'pred-outcome' && ev.id === `pred-win:${ev.outcomeId}` && livePredOutcomeIds.has(ev.outcomeId)) {
        continue;
      }
      byId.set(ev.id, ev);
    }
    for (const list of polledSecondaryEvents.values()) {
      for (const ev of list) byId.set(ev.id, ev);
    }
    for (const list of activeIngestedEvents.values()) {
      for (const ev of list) byId.set(ev.id, ev);
    }
    return [...byId.values()];
  }

  function scheduleRefresh(delayMs = 250): void {
    if (stopped) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void refresh();
    }, delayMs);
  }

  function ingestPerpsSnapshot(input: PerpsSnapshotIngestInput): void {
    if (stopped || input.isTestnet !== false || !deps.isMainnet()) return;
    const key = `perps:${input.burnerAddress.trim().toLowerCase()}`;
    const events = normalizeHyperCoreFills({
      accountId: input.accountId,
      burnerAddress: input.burnerAddress,
      perpsFills: input.fills,
      perpsIsTestnet: false
    });
    mergeEventBucket(activeIngestedEvents, key, events);
    scheduleRefresh();
  }

  function ingestPredictionsSnapshot(input: PredictionsSnapshotIngestInput): void {
    if (stopped || input.isTestnet !== false || !deps.isMainnet()) return;
    const key = `pred:${input.burnerAddress.trim().toLowerCase()}`;
    const events = normalizeHyperCoreFills({
      accountId: input.accountId,
      burnerAddress: input.burnerAddress,
      predictionsFills: input.fills,
      predictionsHoldings: input.holdings,
      settledOutcomes: input.settledOutcomes,
      predictionsIsTestnet: false,
      minPredOrderNotionalUsd: input.minOrderNotionalUsd
    });
    mergeEventBucket(activeIngestedEvents, key, events);
    scheduleRefresh();
  }

  async function pollSecondaryBurners(
    nowMs: number,
    seasonStartsAt: number,
    existingCursors: RewardsCursorsMap,
    force: boolean
  ): Promise<{ cursors: RewardsCursorsMap; updated: boolean }> {
    const bridgeSnap = deps.getBridgeSnapshot();
    const perpsCfg = selectPerpsConfig(bridgeSnap);
    const predCfg = selectPredictionsConfig(bridgeSnap);
    const evmAccountIds = new Set(
      deps
        .getAccountMetas()
        .filter(a => Boolean(a.evmAddress))
        .map(a => a.publicKey)
    );

    for (const [cursorKey, cursor] of Object.entries(existingCursors)) {
      if (!cursor?.accountId || knownBurners.has(cursorKey)) continue;
      const sep = cursorKey.indexOf(':');
      if (sep <= 0) continue;
      const prefix = cursorKey.slice(0, sep);
      const addrLower = cursorKey.slice(sep + 1).trim();
      if (!addrLower) continue;
      const venue = prefix === 'pred' ? 'predictions' : prefix === 'perps' ? 'perps' : null;
      if (!venue) continue;
      knownBurners.set(cursorKey, { venue, accountId: cursor.accountId, address: addrLower });
    }

    const liveDescriptors = deps.getSecondaryBurners();
    const combinedByKey = new Map<string, SecondaryBurnerDescriptor>();
    for (const b of liveDescriptors) {
      const addrLower = b.address.trim().toLowerCase();
      if (!b.hasEvmKey || !b.activated || b.isTestnet || !addrLower) continue;
      const k = `${b.venue === 'predictions' ? 'pred' : 'perps'}:${addrLower}`;
      knownBurners.set(k, { venue: b.venue, accountId: b.accountId, address: b.address.trim() });
      combinedByKey.set(k, b);
    }

    for (const [k, cached] of knownBurners.entries()) {
      if (combinedByKey.has(k) || !evmAccountIds.has(cached.accountId)) continue;
      const cfg = cached.venue === 'predictions' ? predCfg : perpsCfg;
      if (!cfg?.apiUrl || cfg.isTestnet === true) continue;
      combinedByKey.set(k, {
        venue: cached.venue,
        accountId: cached.accountId,
        address: cached.address,
        apiUrl: cfg.apiUrl,
        activated: true,
        isTestnet: false,
        hasEvmKey: true,
        isActiveBurner: false,
        ...(cached.venue === 'predictions' ? { minOrderNotionalUsd: predCfg?.minOrderNotionalUsd } : {})
      });
    }

    const nextCursors: RewardsCursorsMap = { ...existingCursors };
    let anyUpdated = false;

    for (const [k, b] of combinedByKey.entries()) {
      const existing = nextCursors[k];
      if (!existing && b.isActiveBurner && !activeIngestedEvents.has(k)) {
        // Leave missing so backfill runs below when throttled check allows.
      } else if (existing && !existing.accountId) {
        nextCursors[k] = { ...existing, accountId: b.accountId };
        anyUpdated = true;
      }
    }

    if (!force && nowMs - lastSecondaryPollAt < SECONDARY_POLL_MIN_INTERVAL_MS) {
      return { cursors: nextCursors, updated: anyUpdated };
    }
    lastSecondaryPollAt = nowMs;

    const descriptors = [...combinedByKey.entries()]
      .filter(
        ([k, b]) =>
          !(
            b.isActiveBurner &&
            activeIngestedEvents.has(k) &&
            ((activeIngestedEvents.get(k)?.length ?? 0) > 0 || existingCursors[k] !== undefined)
          )
      )
      .map(([, b]) => b);
    if (descriptors.length === 0) return { cursors: nextCursors, updated: anyUpdated };

    for (let i = 0; i < descriptors.length; i++) {
      if (stopped) break;
      const b = descriptors[i]!;
      const burnerLower = b.address.trim().toLowerCase();
      const cursorKey = `${b.venue === 'predictions' ? 'pred' : 'perps'}:${burnerLower}`;
      const existing = nextCursors[cursorKey];
      let startTime =
        existing && existing.lastFillTimeMs >= seasonStartsAt ? existing.lastFillTimeMs + 1 : seasonStartsAt;

      const accumulatedFills: PerpsUserFill[] = [];
      let page = 0;
      let maxTime = existing?.lastFillTimeMs ?? 0;

      while (page < MAX_FILL_PAGES_PER_BURNER && !stopped) {
        if (i > 0 || page > 0) {
          const jitter = deps.randomJitterMs();
          if (jitter > 0) await deps.waitMs(jitter);
        }
        if (stopped) break;
        let batch: PerpsUserFill[];
        try {
          batch = await deps.fetchBurnerFills(b.venue, b.apiUrl, b.address, startTime);
        } catch {
          break;
        }
        if (!Array.isArray(batch) || batch.length === 0) break;
        accumulatedFills.push(...batch);
        for (const f of batch) {
          if (typeof f.time === 'number' && Number.isFinite(f.time) && f.time > maxTime) {
            maxTime = f.time;
          }
        }
        if (batch.length < HYPERLIQUID_FILL_PAGE_LIMIT) break;
        startTime = maxTime + 1;
        page += 1;
      }

      if (accumulatedFills.length > 0) {
        const events = normalizeHyperCoreFills({
          accountId: b.accountId,
          burnerAddress: b.address,
          ...(b.venue === 'perps' ? { perpsFills: accumulatedFills } : { predictionsFills: accumulatedFills }),
          perpsIsTestnet: b.isTestnet,
          predictionsIsTestnet: b.isTestnet,
          minPredOrderNotionalUsd: b.minOrderNotionalUsd
        });
        mergeEventBucket(polledSecondaryEvents, cursorKey, events);

        const cursor: BurnerFillCursor = { lastFillTimeMs: maxTime, updatedAt: nowMs, accountId: b.accountId };
        nextCursors[cursorKey] = cursor;
        anyUpdated = true;
      } else if (!existing) {
        nextCursors[cursorKey] = {
          lastFillTimeMs: Math.max(0, seasonStartsAt - 1),
          updatedAt: nowMs,
          accountId: b.accountId
        };
        anyUpdated = true;
      }
    }

    return { cursors: nextCursors, updated: anyUpdated };
  }

  async function filterVerifiedMidenEvents(
    midenEvents: readonly RewardsCandidateEvent[],
    alreadyCommittedReceiptIds: ReadonlySet<string>,
    isStillCurrent: () => boolean
  ): Promise<RewardsCandidateEvent[]> {
    const verified: RewardsCandidateEvent[] = [];
    const currentCheck = () => isStillCurrent() && deps.canVerifyWasm();

    let madeWasmCall = false;
    let allProbesSucceeded = true;

    for (const ev of midenEvents) {
      const txIds = 'verifyTxIds' in ev && Array.isArray(ev.verifyTxIds) ? ev.verifyTxIds.filter(isChainTxId) : [];
      if (ev.kind === 'bridge-in' && txIds.length === 0) continue;
      if (txIds.length === 0 || alreadyCommittedReceiptIds.has(ev.id) || txIds.every(id => committedTxIds.has(id))) {
        txIds.forEach(id => committedTxIds.add(id));
        verified.push(ev);
        continue;
      }
      if (!deps.canVerifyWasm()) {
        allProbesSucceeded = false;
        continue;
      }

      let allEventTxsCommitted = true;
      for (const txId of txIds) {
        if (committedTxIds.has(txId)) continue;
        madeWasmCall = true;
        const verdict = await deps.verifyChainTxCommitted(txId, currentCheck);
        if (verdict === true) {
          committedTxIds.add(txId);
        } else {
          allEventTxsCommitted = false;
          if (verdict === null) allProbesSucceeded = false;
        }
      }
      if (allEventTxsCommitted) {
        verified.push(ev);
      }
    }
    if (madeWasmCall && allProbesSucceeded) {
      if (currentCheck()) deps.reportWasmVerified();
    }
    return verified;
  }

  async function runPass(forceSecondaryPoll = false): Promise<void> {
    const lifecycleGeneration = getRewardsLifecycleGeneration();
    const accounts = deps.getAccounts();
    if (stopped || accounts.length === 0) return;

    const fingerprint = JSON.stringify([...accounts].sort());
    const nowMs = deps.now();
    const snapshot = deps.getBridgeSnapshot();
    const rewardsConfigFingerprint = JSON.stringify(selectRewardsConfig(snapshot));
    const rewardsCfg = selectRewardsConfig(snapshot);
    const perpsCfg = selectPerpsConfig(snapshot);
    const predCfg = selectPredictionsConfig(snapshot);
    const exposure = deps.getExposureFlags();
    const accountsByKey = new Map(deps.getAccountMetas().map(a => [a.publicKey, a]));
    const hasEvmKey = accounts.some(pk => Boolean(accountsByKey.get(pk)?.evmAddress));

    const eligibility = resolveRewardsEligibility(snapshot, {
      hasEvmKey,
      hasPerpsExposure: exposure.hasPerpsExposure,
      hasPredictionsExposure: exposure.hasPredictionsExposure
    });

    const isCurrent = () =>
      !stopped &&
      getRewardsLifecycleGeneration() === lifecycleGeneration &&
      JSON.stringify([...deps.getAccounts()].sort()) === fingerprint &&
      deps.isMainnet() &&
      JSON.stringify(selectRewardsConfig(deps.getBridgeSnapshot())) === rewardsConfigFingerprint;

    if (!deps.isMainnet() || !eligibility.isMainnet || rewardsCfg?.enabled === false) {
      // Fail closed off-mainnet / under custom endpoint overrides / remote kill switch: purge in-memory UI exposure.
      useRewardsStore.getState().resetMemory();
      useRewardsStore.setState({ eligibility });
      return;
    }

    const [rawPrevState, rawArchives, rawPrefs, rawCursors, rawBadges, midenRawEvents, pendingActivity] =
      await Promise.all([
        deps.fetchStorage(REWARDS_STATE_STORAGE_KEY).catch(() => null),
        deps.fetchStorage(REWARDS_ARCHIVES_STORAGE_KEY).catch(() => null),
        deps.fetchStorage(REWARDS_PREFS_STORAGE_KEY).catch(() => null),
        deps.fetchStorage(REWARDS_CURSORS_STORAGE_KEY).catch(() => null),
        deps.fetchStorage(BADGE_STORAGE_KEY).catch(() => null),
        deps.readMidenEvents(accounts, deps.getPrices()),
        deps.readPendingActivity(accounts)
      ]);

    if (!isCurrent()) return;

    const prevState = sanitizeRewardsState(rawPrevState);
    const archives = sanitizeSeasonArchives(rawArchives);
    const prefs = sanitizeRewardsPrefs(rawPrefs);
    const existingCursors: RewardsCursorsMap =
      rawCursors && typeof rawCursors === 'object' ? (rawCursors as RewardsCursorsMap) : {};

    const season = resolveActiveSeason(Math.max(nowMs, prevState?.highWaterNowMs ?? 0), rewardsCfg?.season);
    const priorSeasonIds = new Set<string>(
      archives.filter(a => a.seasonId !== season.id && a.endsAt >= season.startsAt - 365 * DAY_MS).map(a => a.seasonId)
    );
    if (prevState && prevState.seasonId !== season.id) {
      priorSeasonIds.add(prevState.seasonId);
    }
    const [persistedReceipts, ...priorReceiptLists] = await Promise.all([
      deps.readPersistedSeasonReceipts(season.id),
      ...[...priorSeasonIds].map(id => deps.readPersistedSeasonReceipts(id))
    ]);
    if (!isCurrent()) return;
    const priorReceipts = priorReceiptLists.flat();
    const { cursors: nextCursors, updated: cursorsUpdated } = await pollSecondaryBurners(
      nowMs,
      season.startsAt,
      existingCursors,
      forceSecondaryPoll
    );
    if (!isCurrent()) return;

    const prevReceiptIds = new Set(persistedReceipts.map(r => r.id));
    const verifiedMidenEvents = await filterVerifiedMidenEvents(midenRawEvents, prevReceiptIds, isCurrent);
    if (!isCurrent()) return;

    const legacyBadgeEvents: RewardsCandidateEvent[] = [];
    if (season.id === 'season-1') {
      const earned = readEarnedBadges(rawBadges);
      const alreadyCreditedSet = new Set(prevState?.legacyBadgesCredited ?? []);
      const hasPreS1 = (kind: RewardsCandidateEvent['kind']) =>
        verifiedMidenEvents.some(ev => ev.kind === kind && ev.settledAt < SEASON_1_START_MS);
      const hasInS1 = (kind: RewardsCandidateEvent['kind']) =>
        verifiedMidenEvents.some(ev => ev.kind === kind && ev.settledAt >= SEASON_1_START_MS);
      for (const badgeId of earned) {
        const eligibleLegacy =
          alreadyCreditedSet.has(badgeId) ||
          (badgeId === 'first-swap'
            ? hasPreS1('swap') || !hasInS1('swap')
            : badgeId === 'first-deposit'
              ? hasPreS1('bridge-in') || !hasInS1('bridge-in')
              : badgeId === 'first-send'
                ? hasPreS1('send') || !hasInS1('send')
                : true);
        if (eligibleLegacy) {
          legacyBadgeEvents.push({
            kind: 'legacy-badge',
            id: `legacy-badge:${badgeId}`,
            badgeId,
            accountId: accounts[0]!,
            settledAt: season.startsAt
          });
        }
      }
    }

    const combinedEvents: RewardsCandidateEvent[] = [
      ...verifiedMidenEvents,
      ...mergeHyperCoreEvents([...persistedReceipts, ...priorReceipts]),
      ...legacyBadgeEvents
    ];

    let updatedArchives = [...archives];
    if (
      prevState &&
      prevState.seasonId !== season.id &&
      prevState.totalPoints > 0 &&
      !updatedArchives.some(a => a.seasonId === prevState.seasonId)
    ) {
      const rolled = buildSeasonArchive(prevState, nowMs);
      if (rolled) updatedArchives.push(rolled);
    }

    const prevArchive =
      updatedArchives.filter(a => a.seasonId !== season.id).sort((a, b) => b.seasonNumber - a.seasonNumber)[0] ?? null;

    const claimedQuestKeys = prevState?.claimedQuestKeys ?? {};
    const commonComputeFields = {
      events: combinedEvents,
      nowMs,
      highWaterNowMs: prevState?.highWaterNowMs ?? 0,
      claimedQuestKeys,
      prevSeasonArchive: prevArchive,
      perpsMaxBuilderFeeBps: perpsCfg?.maxBuilderFeeBps ?? 0,
      predictionsMaxBuilderFeeBps: predCfg?.maxBuilderFeeBps ?? 0,
      obsidianOmitsBuilder: rewardsCfg?.obsidianOmitsBuilder === true,
      remoteSeasonOverride: rewardsCfg?.season
    };

    let computed = computeSeasonalRewards({
      ...commonComputeFields,
      questPointsInSeason: 0
    });
    let questEval = evaluateQuests({
      result: computed,
      eligibility,
      nowMs,
      claimedQuestKeys
    });

    if (Object.keys(questEval.claimableQuestPointsByKey).length > 0) {
      computed = computeSeasonalRewards({
        ...commonComputeFields,
        questPointsInSeason: 0,
        claimedQuestPointsByKey: questEval.claimableQuestPointsByKey
      });
      questEval = evaluateQuests({
        result: computed,
        eligibility,
        nowMs,
        claimedQuestKeys
      });
    }

    const existingNotified = prevState?.notifiedKeys ?? {};
    let finalState: RewardsPersistedState = {
      ...computed.state,
      notifiedKeys: { ...existingNotified },
      pendingCount: pendingActivity.length
    };

    const notifCandidates = evaluatePendingRewardsNotifications({
      state: finalState,
      notifiedKeys: existingNotified,
      prefs,
      nowMs,
      remoteSeasonOverride: rewardsCfg?.season
    });
    if (!(await deps.isWalletStored()) || !isCurrent()) return;
    const newlyDispatched = await deps.notify(notifCandidates, nowMs);
    if (!isCurrent()) return;
    if (Object.keys(newlyDispatched).length > 0) {
      finalState = {
        ...finalState,
        notifiedKeys: { ...finalState.notifiedKeys, ...newlyDispatched }
      };
    }

    let addedConcurrentClaim = false;
    await deps.inTurn(BADGE_STORAGE_KEY, async () => {
      if (!isCurrent() || !(await deps.isWalletStored()) || !isCurrent()) return;

      const concurrentRaw = await deps.fetchStorage(REWARDS_STATE_STORAGE_KEY).catch(() => null);
      if (!isCurrent()) return;
      const concurrentState = sanitizeRewardsState(concurrentRaw);
      const concurrentClaims = concurrentState?.claimedQuestKeys ?? {};
      let mergedClaims = finalState.claimedQuestKeys;
      for (const [k, ts] of Object.entries(concurrentClaims)) {
        if (mergedClaims[k] === undefined) {
          if (!addedConcurrentClaim) mergedClaims = { ...mergedClaims };
          mergedClaims[k] = ts;
          addedConcurrentClaim = true;
        }
      }
      if (addedConcurrentClaim) {
        dirty = true;
        finalState = { ...finalState, claimedQuestKeys: mergedClaims };
      }

      if (computed.receipts.length > 0 || persistedReceipts.length > 0) {
        try {
          await deps.replaceSeasonReceipts(computed.seasonId, computed.receipts, isCurrent);
        } catch (err) {
          if (err instanceof RewardsLifecycleAbortedError) return;
          throw err;
        }
      }
      const hasPersistableState =
        prevState !== null ||
        [
          computed.receipts.length,
          finalState.totalPoints,
          finalState.pendingCount,
          finalState.legacyBadgesCredited.length,
          Object.keys(finalState.claimedQuestKeys).length,
          Object.keys(finalState.notifiedKeys).length
        ].some(n => n > 0);
      const storageWrites: Array<[string, unknown]> = [];
      if (hasPersistableState) {
        storageWrites.push([REWARDS_STATE_STORAGE_KEY, finalState]);
      }
      if (updatedArchives.length !== archives.length) {
        storageWrites.push([REWARDS_ARCHIVES_STORAGE_KEY, updatedArchives]);
      }
      if (cursorsUpdated) {
        storageWrites.push([REWARDS_CURSORS_STORAGE_KEY, nextCursors]);
      }
      for (const [key, value] of storageWrites) {
        if (!isCurrent()) return;
        await deps.putStorage(key, value);
      }
    });

    if (isCurrent() && !addedConcurrentClaim) {
      useRewardsStore.getState().applySnapshot({
        state: finalState,
        receipts: computed.receipts,
        quests: questEval.quests,
        pending: pendingActivity,
        archives: updatedArchives,
        eligibility
      });
    }
  }

  async function refresh(options?: { forceSecondaryPoll?: boolean }): Promise<void> {
    if (stopped) return;
    const lifecycleGeneration = getRewardsLifecycleGeneration();
    dirty = true;
    if (options?.forceSecondaryPoll === true) {
      pendingForceSecondary = true;
    }
    if (running && activeRunPromise) {
      await activeRunPromise;
      return;
    }
    running = true;
    activeRunPromise = (async () => {
      try {
        while (dirty && !stopped) {
          dirty = false;
          const forceNext = pendingForceSecondary;
          pendingForceSecondary = false;
          await runPass(forceNext);
        }
      } catch (err) {
        if (!stopped && getRewardsLifecycleGeneration() === lifecycleGeneration) {
          useRewardsStore.getState().setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        running = false;
        activeRunPromise = null;
      }
    })();
    await activeRunPromise;
  }

  async function claimQuest(questIdOrKey: string): Promise<boolean> {
    const accountIdentity = rewardsAccountIdentity(deps.getAccounts());
    const token = beginDispatchedQuestClaim(accountIdentity, questIdOrKey);
    if (token === null) return false;
    const lifecycleGeneration = getRewardsLifecycleGeneration();
    try {
      let storeState = useRewardsStore.getState();
      const knownQuest = storeState.quests.find(q => questClaimKey(q) === questIdOrKey || q.id === questIdOrKey);
      if (knownQuest && !noteCanonicalQuestClaim(accountIdentity, questClaimKey(knownQuest), token)) return false;
      if (storeState.quests.length === 0) {
        await refresh();
        storeState = useRewardsStore.getState();
      }
      const targetQuest = storeState.quests.find(q => questClaimKey(q) === questIdOrKey || q.id === questIdOrKey);
      if (!targetQuest || !targetQuest.completed || targetQuest.claimed) return false;

      const claimKey = questClaimKey(targetQuest);
      if (!noteCanonicalQuestClaim(accountIdentity, claimKey, token)) return false;
      let wrote = false;

      await deps.inTurn(BADGE_STORAGE_KEY, async () => {
        if (stopped || !(await deps.isWalletStored())) return;
        const rawPrev = await deps.fetchStorage(REWARDS_STATE_STORAGE_KEY).catch(() => null);
        const prev = sanitizeRewardsState(rawPrev);
        if (!prev) return;
        if (prev.claimedQuestKeys[claimKey] !== undefined) return;
        if (getRewardsLifecycleGeneration() !== lifecycleGeneration) return;
        if (!deps.isMainnet() || selectRewardsConfig(deps.getBridgeSnapshot())?.enabled === false) return;
        const nowMs = Math.max(deps.now(), prev.highWaterNowMs);
        const nextState: RewardsPersistedState = {
          ...prev,
          claimedQuestKeys: { ...prev.claimedQuestKeys, [claimKey]: nowMs },
          updatedAt: nowMs
        };
        await deps.putStorage(REWARDS_STATE_STORAGE_KEY, nextState);
        wrote = true;
      });

      if (wrote) {
        await refresh();
      }
      return wrote;
    } finally {
      endDispatchedQuestClaim(accountIdentity, token);
    }
  }

  function resetMemory(): void {
    invalidateRewardsLifecycle();
    dirty = false;
    pendingForceSecondary = false;
    activeIngestedEvents.clear();
    polledSecondaryEvents.clear();
    knownBurners.clear();
    committedTxIds.clear();
    lastSecondaryPollAt = 0;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  let unsubResetHook: (() => void) | null = null;
  if (typeof registerRewardsResetHook === 'function') {
    unsubResetHook = registerRewardsResetHook(() => resetMemory());
  }

  function stop(): void {
    stopped = true;
    unsubResetHook?.();
    unsubResetHook = null;
    resetMemory();
  }

  function start(): void {
    stopped = false;
    if (!unsubResetHook && typeof registerRewardsResetHook === 'function') {
      unsubResetHook = registerRewardsResetHook(() => resetMemory());
    }
  }

  function setRuntimeBridge(bridge: RewardsRuntimeBridge): void {
    runtimeBridge = bridge;
  }

  return {
    ingestPerpsSnapshot,
    ingestPredictionsSnapshot,
    refresh,
    claimQuest,
    resetMemory,
    stop,
    start,
    setRuntimeBridge
  };
}

export const rewardsEngine = createRewardsEngine();
