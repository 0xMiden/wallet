import { readEarnedBadges, BADGE_STORAGE_KEY } from 'lib/badges/types';
import { isRewardsUiEnabled } from 'lib/feature-flags';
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
import { parseOutcomeCoin } from 'lib/predictions/venues/hyperliquid-hip4/encoding';
import { buildHip4InfoClient } from 'lib/predictions/venues/hyperliquid-hip4/info-client';
import type { TokenPrices } from 'lib/prices/binance';
import { getBridgeConfigSnapshot, type BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { selectPerpsConfig, selectPredictionsConfig, selectRewardsConfig } from 'lib/remote-config/values';

import { computeSeasonalRewards, type ComputeRewardsResult, type RewardsCandidateEvent } from './calculator';
import { resolveRewardsEligibility } from './eligibility';
import {
  clearRewardsHistory,
  isChainTxId,
  normalizeHyperCoreFills,
  readPendingMidenActivity,
  readSettledMidenTransactions
} from './evidence';
import { dispatchRewardsNotifications, evaluatePendingRewardsNotifications } from './notifications';
import { evaluateQuests, questClaimKey } from './quests';
import { DAY_MS, getIsoWeekInfo, resolveActiveSeason, SEASON_1_START_MS } from './seasons';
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
  type RewardsRemoteSeasonOverride,
  type SeasonArchive
} from './types';

const SECONDARY_POLL_MIN_INTERVAL_MS = 60_000;
export const HYPERLIQUID_FILL_PAGE_LIMIT = 2_000;
export const MAX_FILL_PAGES_PER_BURNER = 5;

export interface RewardsFillPair {
  tid: number;
  oid: number;
}

/** Inclusive rewards replay cursor. `acceptedPairs` are the tid/oid pairs already credited at `timeMs`. */
export interface RewardsReplayCursor {
  timeMs: number;
  acceptedPairs: RewardsFillPair[];
}

export interface SettlementCandidateReport {
  outcomeId: number;
  side: number;
  sufficientEvidence: boolean;
}

export interface RewardsIngestResult {
  accepted: boolean;
  acceptedFillPairs: RewardsFillPair[];
  unacceptedFillPairs: RewardsFillPair[];
  settlementCandidates: SettlementCandidateReport[];
}

type StoredFillCursor = BurnerFillCursor & {
  venueClientId?: string;
  acceptedPairs?: RewardsFillPair[];
};

export function rewardsFillPairKey(pair: RewardsFillPair): string {
  return `${pair.tid}:${pair.oid}`;
}

export function rewardsCursorStorageKey(
  venue: 'perps' | 'predictions',
  accountId: string,
  burnerAddress: string,
  venueClientId: string
): string {
  const prefix = venue === 'predictions' ? 'pred' : 'perps';
  return `${prefix}\n${accountId}\n${burnerAddress.trim().toLowerCase()}\n${venueClientId}`;
}

export function parseRewardsCursorStorageKey(cursorKey: string): {
  venue: 'perps' | 'predictions';
  address: string;
  accountId?: string;
  venueClientId?: string;
} | null {
  if (cursorKey.includes('\n')) {
    const [prefix, accountId, address, venueClientId] = cursorKey.split('\n');
    const venue = prefix === 'pred' ? 'predictions' : prefix === 'perps' ? 'perps' : null;
    if (!venue || !address?.trim()) return null;
    return {
      venue,
      address: address.trim(),
      ...(accountId ? { accountId } : {}),
      ...(venueClientId ? { venueClientId } : {})
    };
  }
  const sep = cursorKey.indexOf(':');
  if (sep <= 0) return null;
  const prefix = cursorKey.slice(0, sep);
  const address = cursorKey.slice(sep + 1).trim();
  const venue = prefix === 'pred' ? 'predictions' : prefix === 'perps' ? 'perps' : null;
  if (!venue || !address) return null;
  return { venue, address };
}

export function fillAlreadyAccepted(cursor: RewardsReplayCursor | undefined, fill: PerpsUserFill): boolean {
  if (!cursor || fill.time !== cursor.timeMs) return false;
  const key = rewardsFillPairKey(fill);
  return cursor.acceptedPairs.some(pair => rewardsFillPairKey(pair) === key);
}

/**
 * Advances an inclusive cursor through accepted fills and parks on the oldest unaccepted timestamp.
 * An empty batch leaves the cursor where it is. Pairs retained at the cursor timestamp are capped
 * at `HYPERLIQUID_FILL_PAGE_LIMIT`.
 */
export function advanceRewardsReplayCursor(
  cursor: RewardsReplayCursor | undefined,
  fills: readonly PerpsUserFill[],
  acceptedKeys: ReadonlySet<string>
): RewardsReplayCursor | undefined {
  if (fills.length === 0) return cursor;
  const ordered = [...fills].sort((a, b) => a.time - b.time || a.tid - b.tid || a.oid - b.oid);
  let timeMs = cursor?.timeMs;
  let pairs: RewardsFillPair[] = cursor ? cursor.acceptedPairs.map(pair => ({ ...pair })) : [];
  let changed = false;
  for (const fill of ordered) {
    const key = rewardsFillPairKey(fill);
    if (cursor && fill.time === cursor.timeMs && cursor.acceptedPairs.some(pair => rewardsFillPairKey(pair) === key)) {
      continue;
    }
    if (!acceptedKeys.has(key)) {
      if (timeMs !== fill.time) {
        timeMs = fill.time;
        pairs = [];
      }
      changed = true;
      break;
    }
    if (timeMs !== fill.time) {
      timeMs = fill.time;
      pairs = [{ tid: fill.tid, oid: fill.oid }];
    } else if (
      pairs.length < HYPERLIQUID_FILL_PAGE_LIMIT &&
      !pairs.some(pair => pair.tid === fill.tid && pair.oid === fill.oid)
    ) {
      pairs.push({ tid: fill.tid, oid: fill.oid });
    }
    changed = true;
  }
  if (!changed || timeMs === undefined) return cursor;
  return { timeMs, acceptedPairs: pairs.slice(0, HYPERLIQUID_FILL_PAGE_LIMIT) };
}

/** Dedupes unaccepted fills by tid/oid and caps the book at one venue page. */
export function retainUnacceptedFills(
  existing: readonly PerpsUserFill[],
  incoming: readonly PerpsUserFill[],
  limit = HYPERLIQUID_FILL_PAGE_LIMIT
): { pending: PerpsUserFill[]; cursorFloor: number | null } {
  const byId = new Map<string, PerpsUserFill>();
  for (const fill of existing) byId.set(rewardsFillPairKey(fill), fill);
  for (const fill of incoming) {
    const key = rewardsFillPairKey(fill);
    if (!byId.has(key)) byId.set(key, fill);
  }
  const ordered = [...byId.values()].sort((a, b) => a.time - b.time || a.tid - b.tid || a.oid - b.oid);
  if (ordered.length <= limit) return { pending: ordered, cursorFloor: null };
  return { pending: ordered.slice(0, limit), cursorFloor: ordered[0]!.time };
}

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

type PredictionOutcomeEvent = Extract<RewardsCandidateEvent, { kind: 'pred-outcome' }>;

function readSettlementParts(encoded: string, outcomeId: number): PredictionOutcomeEvent[] {
  try {
    const parts: unknown = JSON.parse(encoded);
    if (!Array.isArray(parts)) return [];
    const isPart = (value: unknown): value is PredictionOutcomeEvent => {
      if (!value || typeof value !== 'object') return false;
      const row = value as Partial<PredictionOutcomeEvent>;
      return (
        row.kind === 'pred-outcome' &&
        row.outcomeId === outcomeId &&
        typeof row.accountId === 'string' &&
        typeof row.burnerLower === 'string' &&
        row.burnerLower !== 'wallet' &&
        (row.id === `pred-outcome:${row.burnerLower}:${outcomeId}:0` ||
          row.id === `pred-outcome:${row.burnerLower}:${outcomeId}:1`) &&
        Number.isFinite(row.totalCostUsd) &&
        Number.isFinite(row.netProfitUsd) &&
        Number.isFinite(row.settledAt)
      );
    };
    return parts.every(isPart) ? parts : [];
  } catch {
    return [];
  }
}

/**
 * Reconstructs previously persisted HyperCore candidate events (`perps-fill`, `pred-fill`, `pred-outcome`)
 * from Dexie `Repo.rewardsReceipts` so lock/popup/extension restarts NEVER lose earned HyperCore receipts
 * when a later poll rereads the inclusive cursor timestamp and skips pairs already accepted there.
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
      const parts =
        typeof meta.settlementParts === 'string' ? readSettlementParts(meta.settlementParts, meta.outcomeId) : [];
      if (parts.length > 0) {
        out.push(...parts);
        continue;
      }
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
  basisFills?: readonly PerpsUserFill[];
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
    readPersistedSeasonReceipts: seasonId => Repo.rewardsReceipts.where('seasonId').equals(seasonId).toArray(),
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

function updateSeasonOverrideHistory(
  prevState: RewardsPersistedState | null,
  activeOverride: RewardsRemoteSeasonOverride | undefined,
  nowMs: number
): RewardsRemoteSeasonOverride[] {
  const history = [...(prevState?.seasonOverrideHistory ?? [])];
  const previousNow = prevState?.highWaterNowMs ?? -1;
  if (!prevState?.seasonOverrideHistory && prevState?.seasonNumber && prevState.seasonStartsAt !== undefined) {
    const startsAt = prevState.seasonStartsAt;
    const endsAt = prevState.seasonEndsAt;
    const scheduled = resolveActiveSeason(startsAt);
    if (
      endsAt !== undefined &&
      endsAt > startsAt &&
      (prevState.seasonId !== scheduled.id || startsAt !== scheduled.startsAt || endsAt !== scheduled.endsAt)
    ) {
      history.push({ id: prevState.seasonId, number: prevState.seasonNumber, startsAt, endsAt });
    }
  }
  const previous = history[0];
  if (previous && previous.id === prevState?.seasonId && previous.endsAt > previousNow) {
    if (previous.id === activeOverride?.id) {
      history[0] = { ...previous, endsAt: activeOverride.endsAt };
      return history;
    }
    history[0] = { ...previous, endsAt: Math.min(previous.endsAt, Math.max(nowMs, previousNow + 1)) };
  }
  if (activeOverride) {
    // A newly delivered override cannot reassign events from an already processed period.
    const startsAt = Math.max(activeOverride.startsAt, previousNow + 1, history[0]?.endsAt ?? 0);
    if (startsAt < activeOverride.endsAt) history.unshift({ ...activeOverride, startsAt });
  }
  return history;
}

function hyperCoreEventKey(venue: 'perps' | 'predictions', burnerAddress: string): string {
  const prefix = venue === 'predictions' ? 'pred' : 'perps';
  return `${prefix}:${burnerAddress.trim().toLowerCase()}`;
}

function hyperCoreFillId(venue: 'perps' | 'predictions', burnerLower: string, fill: PerpsUserFill): string {
  const token = fill.hash || fill.tid;
  return venue === 'perps'
    ? `perps:${burnerLower}:${token}:${fill.oid}:${fill.tid}`
    : `pred:${burnerLower}:${token}:${fill.oid}:${fill.tid}`;
}

function rejectedIngest(fills: readonly PerpsUserFill[]): RewardsIngestResult {
  return {
    accepted: false,
    acceptedFillPairs: [],
    unacceptedFillPairs: fills.map(fill => ({ tid: fill.tid, oid: fill.oid })),
    settlementCandidates: []
  };
}

function settlementReports(
  burnerLower: string,
  holdings: readonly PredictionHoldingPosition[] | undefined,
  settledOutcomes: Readonly<Record<number, PredictionSettledOutcome>> | undefined,
  eventIds: ReadonlySet<string>
): SettlementCandidateReport[] {
  if (!holdings) return [];
  const reports: SettlementCandidateReport[] = [];
  for (const holding of holdings) {
    const settled = holding.settled ?? settledOutcomes?.[holding.outcomeId];
    if (!settled) continue;
    const shares = Number(holding.shares);
    if (!Number.isFinite(shares) || shares <= 0) continue;
    reports.push({
      outcomeId: holding.outcomeId,
      side: holding.side,
      sufficientEvidence: eventIds.has(`pred-outcome:${burnerLower}:${holding.outcomeId}:${holding.side}`)
    });
  }
  return reports;
}

function partitionAcceptedFills(
  venue: 'perps' | 'predictions',
  burnerLower: string,
  fills: readonly PerpsUserFill[],
  eventIds: ReadonlySet<string>
): { accepted: PerpsUserFill[]; unaccepted: PerpsUserFill[] } {
  const ordered = [...fills].sort((a, b) => a.time - b.time || a.tid - b.tid || a.oid - b.oid);
  const accepted: PerpsUserFill[] = [];
  const unaccepted: PerpsUserFill[] = [];
  let blockedAt: number | null = null;
  for (const fill of ordered) {
    if (blockedAt !== null && fill.time > blockedAt) {
      unaccepted.push(fill);
      continue;
    }
    const outcomeCoin = parseOutcomeCoin(fill.coin) !== null;
    const ignoredCoin = venue === 'predictions' ? !outcomeCoin : outcomeCoin || /^[#+@]/.test(fill.coin);
    if (!ignoredCoin && !eventIds.has(hyperCoreFillId(venue, burnerLower, fill))) {
      blockedAt = fill.time;
      unaccepted.push(fill);
      continue;
    }
    accepted.push(fill);
  }
  return { accepted, unaccepted };
}

function ingestResultFromEvents(
  venue: 'perps' | 'predictions',
  burnerLower: string,
  fills: readonly PerpsUserFill[],
  events: readonly RewardsCandidateEvent[],
  holdings?: readonly PredictionHoldingPosition[],
  settledOutcomes?: Readonly<Record<number, PredictionSettledOutcome>>
): { result: RewardsIngestResult; eventsToMerge: RewardsCandidateEvent[] } {
  const eventIds = new Set(events.map(event => event.id));
  const { accepted, unaccepted } = partitionAcceptedFills(venue, burnerLower, fills, eventIds);
  const acceptedIds = new Set(accepted.map(fill => hyperCoreFillId(venue, burnerLower, fill)));
  const reports = venue === 'predictions' ? settlementReports(burnerLower, holdings, settledOutcomes, eventIds) : [];
  const fillEvents = events.filter(
    event => (event.kind === 'perps-fill' || event.kind === 'pred-fill') && acceptedIds.has(event.id)
  );
  const outcomeEvents = events.filter(event => {
    if (event.kind !== 'pred-outcome') return false;
    return reports.some(
      report =>
        report.sufficientEvidence && event.id === `pred-outcome:${burnerLower}:${report.outcomeId}:${report.side}`
    );
  });
  const acceptedFlag = accepted.length > 0 || outcomeEvents.length > 0;
  return {
    result: {
      accepted: acceptedFlag,
      acceptedFillPairs: accepted.map(fill => ({ tid: fill.tid, oid: fill.oid })),
      unacceptedFillPairs: unaccepted.map(fill => ({ tid: fill.tid, oid: fill.oid })),
      settlementCandidates: reports
    },
    eventsToMerge: acceptedFlag ? [...fillEvents, ...outcomeEvents] : []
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
  const queuedQuestClaims = new Set<{
    accountIdentity: string;
    generation: number;
    questKey: string;
    token: number;
    committed: boolean;
  }>();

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

  function mergeHyperCoreEvents(persistedReceipts: readonly IRewardsReceipt[]) {
    const cachedEvents = new Set<RewardsCandidateEvent>();
    const legacyOutcomeIds = new Set<number>();
    const byId = new Map<string, RewardsCandidateEvent>();
    for (const ev of reconstructHyperCoreEvents(persistedReceipts)) {
      if (ev.kind === 'pred-outcome' && ev.burnerLower === 'wallet') legacyOutcomeIds.add(ev.outcomeId);
      byId.set(ev.id, ev);
    }
    for (const buckets of [polledSecondaryEvents, activeIngestedEvents]) {
      for (const list of buckets.values()) {
        for (const ev of list) {
          cachedEvents.add(ev);
          // Older wallet totals cannot be split or combined with overlapping live evidence.
          if (ev.kind === 'pred-outcome' && legacyOutcomeIds.has(ev.outcomeId)) continue;
          byId.set(ev.id, ev);
        }
      }
    }
    return { events: [...byId.values()], cachedEvents };
  }

  function discardPersistedHyperCoreEvents(
    cachedEvents: ReadonlySet<RewardsCandidateEvent>,
    receipts: readonly IRewardsReceipt[]
  ) {
    if (cachedEvents.size === 0) return;
    const persistedIds = new Set(reconstructHyperCoreEvents(receipts).map(event => event.id));
    for (const bucket of [polledSecondaryEvents, activeIngestedEvents]) {
      for (const [key, events] of bucket) {
        const pending = events.filter(event => !cachedEvents.has(event) || !persistedIds.has(event.id));
        // An empty active bucket still records that the burner is supplying live fills.
        if (pending.length !== events.length) bucket.set(key, pending);
      }
    }
  }

  function scheduleRefresh(delayMs = 250): void {
    if (stopped) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void refresh();
    }, delayMs);
  }

  function ingestPerpsSnapshot(input: PerpsSnapshotIngestInput): RewardsIngestResult {
    if (stopped || input.isTestnet !== false || !deps.isMainnet()) return rejectedIngest(input.fills);
    const burnerLower = input.burnerAddress.trim().toLowerCase();
    const events = normalizeHyperCoreFills({
      accountId: input.accountId,
      burnerAddress: input.burnerAddress,
      perpsFills: input.fills,
      perpsIsTestnet: false
    });
    const { result, eventsToMerge } = ingestResultFromEvents('perps', burnerLower, input.fills, events);
    if (eventsToMerge.length > 0) {
      mergeEventBucket(activeIngestedEvents, hyperCoreEventKey('perps', burnerLower), eventsToMerge);
      scheduleRefresh();
    }
    return result;
  }

  function ingestPredictionsSnapshot(input: PredictionsSnapshotIngestInput): RewardsIngestResult {
    if (stopped || input.isTestnet !== false || !deps.isMainnet()) return rejectedIngest(input.fills);
    const burnerLower = input.burnerAddress.trim().toLowerCase();
    const evidenceFills = input.basisFills?.length
      ? [...new Map([...input.basisFills, ...input.fills].map(fill => [rewardsFillPairKey(fill), fill])).values()].sort(
          (left, right) => left.time - right.time || left.tid - right.tid || left.oid - right.oid
        )
      : input.fills;
    const events = normalizeHyperCoreFills({
      accountId: input.accountId,
      burnerAddress: input.burnerAddress,
      predictionsFills: evidenceFills,
      predictionsHoldings: input.holdings,
      settledOutcomes: input.settledOutcomes,
      predictionsIsTestnet: false,
      minPredOrderNotionalUsd: input.minOrderNotionalUsd
    });
    const { result, eventsToMerge } = ingestResultFromEvents(
      'predictions',
      burnerLower,
      input.fills,
      events,
      input.holdings,
      input.settledOutcomes
    );
    if (eventsToMerge.length > 0) {
      mergeEventBucket(activeIngestedEvents, hyperCoreEventKey('predictions', burnerLower), eventsToMerge);
      scheduleRefresh();
    }
    return result;
  }

  async function pollSecondaryBurners(
    nowMs: number,
    seasonStartsAt: number,
    existingCursors: RewardsCursorsMap,
    force: boolean,
    isCurrent: () => boolean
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
      const parsed = parseRewardsCursorStorageKey(cursorKey);
      if (!parsed) continue;
      knownBurners.set(cursorKey, { venue: parsed.venue, accountId: cursor.accountId, address: parsed.address });
    }

    const liveDescriptors = deps.getSecondaryBurners();
    const combinedByKey = new Map<string, SecondaryBurnerDescriptor>();
    for (const b of liveDescriptors) {
      const addrLower = b.address.trim().toLowerCase();
      if (!b.hasEvmKey || !b.activated || b.isTestnet || !addrLower || !b.apiUrl) continue;
      const k = rewardsCursorStorageKey(b.venue, b.accountId, addrLower, b.apiUrl);
      knownBurners.set(k, { venue: b.venue, accountId: b.accountId, address: b.address.trim() });
      combinedByKey.set(k, b);
    }

    for (const [k, cached] of knownBurners.entries()) {
      if (combinedByKey.has(k) || !evmAccountIds.has(cached.accountId)) continue;
      const cfg = cached.venue === 'predictions' ? predCfg : perpsCfg;
      if (!cfg?.apiUrl || cfg.isTestnet === true) continue;
      const parsed = parseRewardsCursorStorageKey(k);
      if (parsed?.venueClientId && parsed.venueClientId !== cfg.apiUrl) continue;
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
      const eventKey = hyperCoreEventKey(b.venue, b.address);
      const existing = nextCursors[k];
      if (!existing && b.isActiveBurner && !activeIngestedEvents.has(eventKey)) {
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

    const descriptors = [...combinedByKey.entries()].filter(([k, b]) => {
      const eventKey = hyperCoreEventKey(b.venue, b.address);
      const cursor = existingCursors[k];
      return !(
        b.isActiveBurner &&
        activeIngestedEvents.has(eventKey) &&
        cursor &&
        cursor.lastFillTimeMs >= seasonStartsAt
      );
    });
    if (descriptors.length === 0) return { cursors: nextCursors, updated: anyUpdated };

    for (let i = 0; i < descriptors.length; i++) {
      if (stopped) break;
      const [cursorKey, b] = descriptors[i]!;
      const burnerLower = b.address.trim().toLowerCase();
      const existing = nextCursors[cursorKey] as StoredFillCursor | undefined;
      const storedReplay =
        existing && existing.lastFillTimeMs >= seasonStartsAt
          ? {
              timeMs: existing.lastFillTimeMs,
              acceptedPairs: Array.isArray(existing.acceptedPairs) ? existing.acceptedPairs : []
            }
          : undefined;
      let startTime = storedReplay ? storedReplay.timeMs : seasonStartsAt;
      let replay = storedReplay;

      const acceptedFills: PerpsUserFill[] = [];
      let page = 0;
      let parkedOnUnaccepted = false;

      while (page < MAX_FILL_PAGES_PER_BURNER && !stopped) {
        if (i > 0 || page > 0) {
          const jitter = deps.randomJitterMs();
          if (jitter > 0) await deps.waitMs(jitter);
        }
        if (!isCurrent()) break;
        let batch: PerpsUserFill[];
        try {
          batch = await deps.fetchBurnerFills(b.venue, b.apiUrl, b.address, startTime);
        } catch {
          break;
        }
        if (!isCurrent() || !Array.isArray(batch) || batch.length === 0) break;
        const replayNow = replay;
        const fresh = batch.filter(fill => !fillAlreadyAccepted(replayNow, fill));
        if (fresh.length === 0) break;
        const batchEvents = normalizeHyperCoreFills({
          accountId: b.accountId,
          burnerAddress: b.address,
          ...(b.venue === 'perps' ? { perpsFills: fresh } : { predictionsFills: fresh }),
          perpsIsTestnet: b.isTestnet,
          predictionsIsTestnet: b.isTestnet,
          minPredOrderNotionalUsd: b.minOrderNotionalUsd
        });
        const eventIds = new Set(batchEvents.map(event => event.id));
        const { accepted, unaccepted } = partitionAcceptedFills(b.venue, burnerLower, fresh, eventIds);
        if (accepted.length > 0) {
          acceptedFills.push(...accepted);
          const acceptedKeys = new Set(accepted.map(fill => rewardsFillPairKey(fill)));
          replay = advanceRewardsReplayCursor(replay, accepted, acceptedKeys) ?? replay;
        }
        if (unaccepted.length > 0) {
          const oldest = unaccepted.reduce((min, fill) => Math.min(min, fill.time), Number.POSITIVE_INFINITY);
          replay =
            advanceRewardsReplayCursor(
              replay,
              unaccepted.filter(fill => fill.time === oldest),
              new Set()
            ) ?? replay;
          parkedOnUnaccepted = true;
          break;
        }
        if (batch.length < HYPERLIQUID_FILL_PAGE_LIMIT || !replay) break;
        startTime = replay.timeMs;
        page += 1;
      }

      if (!isCurrent()) return { cursors: existingCursors, updated: false };

      if (acceptedFills.length > 0 && replay) {
        const events = normalizeHyperCoreFills({
          accountId: b.accountId,
          burnerAddress: b.address,
          ...(b.venue === 'perps' ? { perpsFills: acceptedFills } : { predictionsFills: acceptedFills }),
          perpsIsTestnet: b.isTestnet,
          predictionsIsTestnet: b.isTestnet,
          minPredOrderNotionalUsd: b.minOrderNotionalUsd
        });
        mergeEventBucket(polledSecondaryEvents, cursorKey, events);
        const cursor: StoredFillCursor = {
          lastFillTimeMs: replay.timeMs,
          updatedAt: nowMs,
          accountId: b.accountId,
          venueClientId: b.apiUrl,
          acceptedPairs: replay.acceptedPairs
        };
        nextCursors[cursorKey] = cursor;
        anyUpdated = true;
      } else if (parkedOnUnaccepted && replay) {
        const cursor: StoredFillCursor = {
          lastFillTimeMs: replay.timeMs,
          updatedAt: nowMs,
          accountId: b.accountId,
          venueClientId: b.apiUrl,
          acceptedPairs: replay.acceptedPairs
        };
        nextCursors[cursorKey] = cursor;
        anyUpdated = true;
      } else if (!existing) {
        const cursor: StoredFillCursor = {
          lastFillTimeMs: Math.max(0, seasonStartsAt - 1),
          updatedAt: nowMs,
          accountId: b.accountId,
          venueClientId: b.apiUrl
        };
        nextCursors[cursorKey] = cursor;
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
        if (!isStillCurrent()) return verified;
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

  async function runPass(forceSecondaryPoll = false, trustedClockMs = 0): Promise<void> {
    const lifecycleGeneration = getRewardsLifecycleGeneration();
    const accounts = deps.getAccounts();
    if (stopped || accounts.length === 0) return;

    const fingerprint = JSON.stringify([...accounts].sort());
    const accountIdentity = rewardsAccountIdentity(accounts);
    // A claim queued during this pass needs a later pass that reads evidence after the request.
    const questClaims = [...queuedQuestClaims].filter(
      claim => !claim.committed && claim.generation === lifecycleGeneration && claim.accountIdentity === accountIdentity
    );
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
      clearRewardsHistory();
      useRewardsStore.getState().resetMemory();
      useRewardsStore.setState({ eligibility });
      return;
    }

    const [rawPrevState, rawArchives, rawCursors, rawBadges, midenRawEvents, pendingActivity] = await Promise.all([
      deps.fetchStorage(REWARDS_STATE_STORAGE_KEY),
      deps.fetchStorage(REWARDS_ARCHIVES_STORAGE_KEY),
      deps.fetchStorage(REWARDS_CURSORS_STORAGE_KEY).catch(() => null),
      deps.fetchStorage(BADGE_STORAGE_KEY).catch(() => null),
      deps.readMidenEvents(accounts, deps.getPrices()),
      deps.readPendingActivity(accounts)
    ]);

    if (!isCurrent()) return;

    const prevState = sanitizeRewardsState(rawPrevState);
    const archives = sanitizeSeasonArchives(rawArchives);
    const existingCursors: RewardsCursorsMap =
      rawCursors && typeof rawCursors === 'object' ? (rawCursors as RewardsCursorsMap) : {};

    const highWaterNowMs = Math.max(trustedClockMs, prevState?.highWaterNowMs ?? 0);
    const effectiveNow = Math.max(nowMs, highWaterNowMs);
    const remoteOverride = rewardsCfg?.season;
    const activeOverride =
      remoteOverride && effectiveNow >= remoteOverride.startsAt && effectiveNow < remoteOverride.endsAt
        ? remoteOverride
        : undefined;
    const season = resolveActiveSeason(effectiveNow, activeOverride);
    const seasonOverrideHistory = updateSeasonOverrideHistory(prevState, activeOverride, effectiveNow);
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
    const persistedSnapshot = JSON.stringify([rawPrevState, rawArchives, rawCursors, persistedReceipts]);
    const priorReceipts = priorReceiptLists.flat();
    const { cursors: nextCursors, updated: cursorsUpdated } = await pollSecondaryBurners(
      nowMs,
      season.startsAt,
      existingCursors,
      forceSecondaryPoll,
      isCurrent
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

    const hyperCore = mergeHyperCoreEvents([...persistedReceipts, ...priorReceipts]);
    const combinedEvents: RewardsCandidateEvent[] = [...verifiedMidenEvents, ...hyperCore.events, ...legacyBadgeEvents];

    const nextArchiveSnapshots = [...archives];
    if (
      prevState &&
      prevState.seasonId !== season.id &&
      prevState.totalPoints > 0 &&
      !nextArchiveSnapshots.some(a => a.seasonId === prevState.seasonId)
    ) {
      const rolled = buildSeasonArchive(prevState, effectiveNow);
      if (rolled) {
        const previousOverride = seasonOverrideHistory.find(window => window.id === prevState.seasonId);
        nextArchiveSnapshots.push(previousOverride ? { ...rolled, endsAt: previousOverride.endsAt } : rolled);
      }
    }

    const updatedArchives = nextArchiveSnapshots.filter(a => a.seasonId !== season.id);
    const prevArchive =
      updatedArchives
        .filter(a => a.seasonNumber === season.number - 1 && a.endsAt <= season.startsAt)
        .sort((a, b) => b.endsAt - a.endsAt)[0] ?? null;

    const claimedQuestKeys = prevState?.claimedQuestKeys ?? {};
    const storedPillarTarget = prevState?.seasonId === season.id ? prevState.claimedSeasonalPillarTarget : undefined;
    const commonComputeFields = {
      events: combinedEvents,
      nowMs,
      highWaterNowMs,
      claimedQuestKeys,
      prevSeasonArchive: prevArchive,
      perpsMaxBuilderFeeBps: perpsCfg?.maxBuilderFeeBps ?? 0,
      predictionsMaxBuilderFeeBps: predCfg?.maxBuilderFeeBps ?? 0,
      obsidianOmitsBuilder: rewardsCfg?.obsidianOmitsBuilder === true,
      remoteSeasonOverride: activeOverride,
      seasonOverrideHistory
    };

    let computed = computeSeasonalRewards({
      ...commonComputeFields,
      questPointsInSeason: 0
    });
    const scoringNowMs = Math.max(effectiveNow, computed.allTimeTrustedHighWaterMs);
    const isScoringSeason = (at: number) => {
      const current = resolveActiveSeason(at, remoteOverride);
      return current.id === season.id && current.startsAt === season.startsAt && current.endsAt === season.endsAt;
    };
    if (!isScoringSeason(scoringNowMs)) {
      // Reload receipts and archives for the same season the trusted evidence selects.
      if (isCurrent()) await runPass(forceSecondaryPoll, scoringNowMs);
      return;
    }
    let questEval = evaluateQuests({
      result: computed,
      eligibility,
      nowMs,
      claimedQuestKeys,
      claimedSeasonalPillarTarget: storedPillarTarget
    });

    const verifiedStoredPoints = questEval.claimableQuestPointsByKey;
    const streakKey = `${season.id}:seasonal-streak`;
    const visibleClaimKeys = (keys: Record<string, number>, points: Record<string, number>) => {
      if (keys[streakKey] === undefined || points[streakKey] !== undefined) return keys;
      // Keep the saved timestamp for later evidence replays without marking an unverified streak as claimed.
      const visible = { ...keys };
      delete visible[streakKey];
      return visible;
    };
    const streakClaimedAt = claimedQuestKeys[streakKey];
    if (streakClaimedAt !== undefined) {
      delete verifiedStoredPoints[streakKey];
      if (isScoringSeason(streakClaimedAt)) {
        // A streak can spend a shield earned by an earlier claim, but cannot fund its own shield.
        const earlierClaims = Object.fromEntries(
          Object.entries(claimedQuestKeys).filter(([, claimedAt]) => claimedAt < streakClaimedAt)
        );
        const earlierPoints = Object.fromEntries(
          Object.entries(verifiedStoredPoints).filter(([key]) => earlierClaims[key] !== undefined)
        );
        const streakReplay = computeSeasonalRewards({
          ...commonComputeFields,
          events: combinedEvents.filter(event => event.settledAt <= streakClaimedAt),
          nowMs: streakClaimedAt,
          highWaterNowMs: 0,
          claimedQuestKeys: earlierClaims,
          questPointsInSeason: 0,
          claimedQuestPointsByKey: earlierPoints
        });
        const streakPoints = evaluateQuests({
          result: streakReplay,
          eligibility,
          nowMs: streakClaimedAt,
          claimedQuestKeys: { [streakKey]: streakClaimedAt }
        }).claimableQuestPointsByKey[streakKey];
        if (streakPoints !== undefined) verifiedStoredPoints[streakKey] = streakPoints;
      }
    }

    const hasVerifiedStoredPoints = Object.keys(verifiedStoredPoints).length > 0;
    if (hasVerifiedStoredPoints) {
      computed = computeSeasonalRewards({
        ...commonComputeFields,
        questPointsInSeason: 0,
        claimedQuestPointsByKey: verifiedStoredPoints
      });
    }
    if (hasVerifiedStoredPoints || streakClaimedAt !== undefined) {
      questEval = evaluateQuests({
        result: computed,
        eligibility,
        nowMs,
        claimedQuestKeys: visibleClaimKeys(claimedQuestKeys, verifiedStoredPoints),
        claimedSeasonalPillarTarget: storedPillarTarget
      });
    }

    const existingNotified = prevState?.notifiedKeys ?? {};
    let finalState = computed.state;

    if (!(await deps.isWalletStored()) || !isCurrent()) return;

    let committedSnapshot = false;
    await deps.inTurn(BADGE_STORAGE_KEY, async () => {
      if (!isCurrent() || !(await deps.isWalletStored()) || !isCurrent()) return;

      const latest = await Promise.all([
        deps.fetchStorage(REWARDS_STATE_STORAGE_KEY),
        deps.fetchStorage(REWARDS_ARCHIVES_STORAGE_KEY),
        deps.fetchStorage(REWARDS_CURSORS_STORAGE_KEY).catch(() => null),
        deps.readPersistedSeasonReceipts(season.id)
      ]);
      if (!isCurrent()) return;
      if (JSON.stringify(latest) !== persistedSnapshot) {
        dirty = true;
        pendingForceSecondary ||= forceSecondaryPoll;
        return;
      }

      const rawPrefs = await deps.fetchStorage(REWARDS_PREFS_STORAGE_KEY).catch(() => undefined);
      if (!isCurrent()) return;
      const notifCandidates =
        !isRewardsUiEnabled() || rawPrefs === undefined
          ? []
          : evaluatePendingRewardsNotifications({
              state: computed.state,
              notifiedKeys: existingNotified,
              prefs: sanitizeRewardsPrefs(rawPrefs),
              nowMs: scoringNowMs,
              remoteSeasonOverride: activeOverride
            });
      const newlyDispatched = await deps.notify(notifCandidates, nowMs);
      if (!isCurrent()) return;

      const storedResult = computed;
      const storedQuestEval = questEval;
      let pillarTarget = storedPillarTarget;
      const claimTime = questClaims.length > 0 ? Math.max(deps.now(), scoringNowMs) : scoringNowMs;
      const claimWeek = getIsoWeekInfo(claimTime).weekKey;
      const claimsToCommit = new Map<string, { claim: (typeof questClaims)[number]; weekly: boolean }>();
      if (questClaims.length > 0 && isScoringSeason(claimTime)) {
        for (const claim of questClaims) {
          const quest = questEval.quests.find(q => questClaimKey(q) === claim.questKey || q.id === claim.questKey);
          if (!quest?.completed || quest.claimed) continue;
          const key = questClaimKey(quest);
          const weekly = quest.category === 'weekly';
          const alreadyClaimed =
            claimedQuestKeys[key] !== undefined && (key !== streakKey || verifiedStoredPoints[streakKey] !== undefined);
          if (alreadyClaimed || (weekly && quest.periodKey !== `${season.id}:${claimWeek}`)) {
            continue;
          }
          if (noteCanonicalQuestClaim(accountIdentity, key, claim.token)) claimsToCommit.set(key, { claim, weekly });
        }
      }
      if (claimsToCommit.size > 0) {
        const nextClaimKeys = { ...claimedQuestKeys };
        for (const key of claimsToCommit.keys()) nextClaimKeys[key] = claimTime;
        const pillarKey = `${season.id}:seasonal-pillars`;
        const newPillarTarget = claimsToCommit.has(pillarKey)
          ? questEval.quests.find(quest => questClaimKey(quest) === pillarKey)?.target
          : undefined;
        const candidatePoints = evaluateQuests({
          result: computed,
          eligibility,
          nowMs,
          claimedQuestKeys: nextClaimKeys,
          claimedSeasonalPillarTarget: newPillarTarget ?? pillarTarget
        }).claimableQuestPointsByKey;
        const verified = { ...verifiedStoredPoints };
        for (const key of claimsToCommit.keys()) {
          const points = candidatePoints[key];
          if (points === undefined) {
            claimsToCommit.delete(key);
            delete nextClaimKeys[key];
          } else {
            verified[key] = points;
          }
        }
        if (claimsToCommit.size > 0) {
          if (claimsToCommit.has(pillarKey)) pillarTarget = newPillarTarget;
          computed = computeSeasonalRewards({
            ...commonComputeFields,
            claimedQuestKeys: nextClaimKeys,
            questPointsInSeason: 0,
            claimedQuestPointsByKey: verified
          });
          questEval = evaluateQuests({
            result: computed,
            eligibility,
            nowMs,
            claimedQuestKeys: visibleClaimKeys(nextClaimKeys, verified),
            claimedSeasonalPillarTarget: pillarTarget
          });
        }
      }
      const walletState = (state: RewardsPersistedState, target = storedPillarTarget): RewardsPersistedState => ({
        ...state,
        ...(seasonOverrideHistory.length > 0 ? { seasonOverrideHistory } : {}),
        ...(target !== undefined ? { claimedSeasonalPillarTarget: target } : {}),
        notifiedKeys: { ...existingNotified, ...newlyDispatched },
        pendingCount: pendingActivity.length
      });
      finalState = walletState(computed.state, pillarTarget);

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
      // Preserve the old recap until the replacement active state is durable.
      if (nextArchiveSnapshots.length !== archives.length) {
        storageWrites.push([REWARDS_ARCHIVES_STORAGE_KEY, nextArchiveSnapshots]);
      }
      if (hasPersistableState) {
        storageWrites.push([REWARDS_STATE_STORAGE_KEY, finalState]);
      }
      if (updatedArchives.length !== nextArchiveSnapshots.length) {
        storageWrites.push([REWARDS_ARCHIVES_STORAGE_KEY, updatedArchives]);
      }
      if (cursorsUpdated) {
        storageWrites.push([REWARDS_CURSORS_STORAGE_KEY, nextCursors]);
      }
      let replacedReceipts = false;
      let writtenState = false;
      try {
        if (computed.receipts.length > 0 || persistedReceipts.length > 0) {
          await deps.replaceSeasonReceipts(season.id, computed.receipts, isCurrent);
          replacedReceipts = true;
        }
        for (const [key, value] of storageWrites) {
          if (!isCurrent()) return;
          const writesState = key === REWARDS_STATE_STORAGE_KEY;
          if (writesState && claimsToCommit.size > 0) {
            const commitTime = Math.max(deps.now(), claimTime);
            const hasWeeklyClaim = [...claimsToCommit.values()].some(({ weekly }) => weekly);
            if (!isScoringSeason(commitTime) || (hasWeeklyClaim && getIsoWeekInfo(commitTime).weekKey !== claimWeek)) {
              // Finalize the previous period's activity without the expired claim before rebuilding the recap.
              computed = storedResult;
              questEval = storedQuestEval;
              finalState = walletState(computed.state);
              claimsToCommit.clear();
              if (replacedReceipts) await deps.replaceSeasonReceipts(season.id, computed.receipts, isCurrent);
              dirty = true;
            }
          }
          if (!isCurrent()) return;
          await deps.putStorage(key, writesState ? finalState : value);
          if (writesState) {
            writtenState = true;
            for (const { claim } of claimsToCommit.values()) claim.committed = true;
          }
        }
      } catch (err) {
        if (err instanceof RewardsLifecycleAbortedError) return;
        // Never leave newer receipts paired with the older state after a rejected write.
        if (replacedReceipts && !writtenState && isCurrent()) {
          await deps.replaceSeasonReceipts(season.id, persistedReceipts, isCurrent).catch(restoreError => {
            console.warn('[rewards] Failed to restore receipts after state write error:', restoreError);
          });
        }
        throw err;
      }
      committedSnapshot = true;
    });

    if (isCurrent() && committedSnapshot) {
      discardPersistedHyperCoreEvents(hyperCore.cachedEvents, computed.receipts);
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
    const generation = getRewardsLifecycleGeneration();
    const token = beginDispatchedQuestClaim(accountIdentity, questIdOrKey);
    if (token === null) return false;
    const knownQuest = useRewardsStore
      .getState()
      .quests.find(q => questClaimKey(q) === questIdOrKey || q.id === questIdOrKey);
    const questKey = knownQuest ? questClaimKey(knownQuest) : questIdOrKey;
    const claim = { accountIdentity, generation, questKey, token, committed: false };
    try {
      if (knownQuest && (!knownQuest.completed || knownQuest.claimed)) return false;
      if (!noteCanonicalQuestClaim(accountIdentity, questKey, token)) return false;
      queuedQuestClaims.add(claim);
      await refresh();
      return claim.committed;
    } finally {
      queuedQuestClaims.delete(claim);
      endDispatchedQuestClaim(accountIdentity, token);
    }
  }

  function resetMemory(): void {
    invalidateRewardsLifecycle();
    clearRewardsHistory();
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
