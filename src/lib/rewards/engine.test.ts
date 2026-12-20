import type { Table, Transaction } from 'dexie';

import { BADGE_STORAGE_KEY } from 'lib/badges/types';
import { midenClientProxy } from 'lib/miden/back/miden-client-proxy';
import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as storageMod from 'lib/miden/front/storage';
import * as syncFuseMod from 'lib/miden/front/sync-fuse';
import * as Repo from 'lib/miden/repo';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { buildPerpsInfoClient } from 'lib/perps/info-client';
import { encodeOutcome, outcomeCoin } from 'lib/predictions/venues/hyperliquid-hip4/encoding';
import { buildHip4InfoClient } from 'lib/predictions/venues/hyperliquid-hip4/info-client';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';

import { computeSeasonalRewards } from './calculator';
import {
  advanceRewardsReplayCursor,
  createRewardsEngine,
  HYPERLIQUID_FILL_PAGE_LIMIT,
  isDispatchedQuestClaimReserved,
  readRewardsAccountIdentity,
  reconstructHyperCoreEvents,
  rewardsCursorStorageKey
} from './engine';
import * as notificationsMod from './notifications';
import { getIsoWeekInfo, SEASON_1_START_MS, SEASON_DURATION_MS } from './seasons';
import { invalidateRewardsLifecycle, useRewardsStore } from './store';
import {
  type IRewardsReceipt,
  REWARDS_ARCHIVES_STORAGE_KEY,
  REWARDS_CURSORS_STORAGE_KEY,
  REWARDS_PREFS_STORAGE_KEY,
  REWARDS_STATE_STORAGE_KEY
} from './types';

const claimSwap = (settledAt: number) => ({
  kind: 'swap' as const,
  id: 'claim-swap',
  accountId: 'acc1',
  offeredFaucetId: '0xA',
  requestedFaucetId: '0xB',
  notionalUsd: 100,
  settledAt,
  verifyTxIds: [`0x${'a'.repeat(64)}`]
});

jest.mock('lib/miden/front/storage', () => ({
  fetchFromStorage: jest.fn(async () => null),
  putToStorage: jest.fn(async () => {}),
  inStorageTurn: jest.fn(async (_key: string, op: () => Promise<unknown>) => op()),
  onStorageChanged: jest.fn(),
  registerStorageReread: jest.fn()
}));
jest.mock('lib/miden/front/sync-fuse', () => ({
  isSyncFused: jest.fn(() => false),
  noteProbeFailure: jest.fn(),
  noteSyncSuccess: jest.fn()
}));
jest.mock('./notifications', () => {
  const actual = jest.requireActual('./notifications');
  return {
    ...actual,
    dispatchRewardsNotifications: jest.fn(actual.dispatchRewardsNotifications)
  };
});
jest.mock('lib/miden/sdk/miden-client', () => ({
  withWasmClientLock: jest.fn(async (op: () => Promise<unknown>) => op())
}));
jest.mock('lib/miden/back/miden-client-proxy', () => ({
  midenClientProxy: {
    getTransactionCommitState: jest.fn(async () => 'committed')
  }
}));
jest.mock('lib/miden/back/safe-storage', () => ({
  isStored: jest.fn(async () => true)
}));
jest.mock('lib/perps/info-client', () => ({
  buildPerpsInfoClient: jest.fn(() => ({ fetchUserFillsByTime: jest.fn(async () => []) }))
}));
jest.mock('lib/predictions/venues/hyperliquid-hip4/info-client', () => ({
  buildHip4InfoClient: jest.fn(() => ({ fetchUserFillsByTime: jest.fn(async () => []) }))
}));
jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: jest.fn(() => ({
    network: 'mainnet',
    status: 'ready',
    geo: { decision: 'allowed' },
    config: {
      network: 'mainnet',
      features: { earn: true, nearIntents: true, arcadeGcPurchase: true, perps: true, predictions: true },
      perps: { apiUrl: 'https://api.hl', isTestnet: false, maxBuilderFeeBps: 5 },
      predictions: { apiUrl: 'https://api.hl', isTestnet: false, maxBuilderFeeBps: 5, minOrderNotionalUsd: 5 },
      rewards: { enabled: true }
    }
  }))
}));

jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getActiveOverride: jest.fn(() => null),
  getEffectiveNetworkName: jest.fn(() => 'mainnet'),
  hasCustomEndpointOverride: jest.fn(() => false)
}));
let mockRewardsUiEnabled = false;
jest.mock('lib/feature-flags', () => ({
  ...jest.requireActual<typeof import('lib/feature-flags')>('lib/feature-flags'),
  isSwapEnabled: jest.fn(() => true),
  isRewardsUiEnabled: jest.fn(() => mockRewardsUiEnabled)
}));
jest.mock('lib/remote-config/availability', () => {
  const actual = jest.requireActual('lib/remote-config/availability');
  return {
    ...actual,
    featureAvailability: jest.fn(() => ({ state: 'available' })),
    geoFeatureGate: jest.fn(() => null),
    perpsTradeAvailability: jest.fn(() => ({ state: 'available' })),
    predictionsTradeAvailability: jest.fn(() => ({ state: 'available' })),
    resolvePredictionsAvailability: jest.fn(() => ({ tradeAvailable: true, closeOnly: false }))
  };
});

function makeBridgeSnapshot(overrides: Partial<any> = {}): any {
  return {
    network: MIDEN_NETWORK_NAME.MAINNET,
    status: 'ready',
    geo: { decision: 'allowed' },
    config: {
      network: MIDEN_NETWORK_NAME.MAINNET,
      features: { earn: true, nearIntents: true, arcadeGcPurchase: true, perps: true, predictions: true },
      swap: { etaUrl: 'https://eta.example' },
      perps: { apiUrl: 'https://api.hl', isTestnet: false, maxBuilderFeeBps: 5 },
      predictions: { apiUrl: 'https://api.hl', isTestnet: false, maxBuilderFeeBps: 5 },
      midenName: { enabled: true },
      rewards: { enabled: true },
      ...overrides.config
    },
    ...overrides
  };
}

function makeClaimBridgeSnapshot() {
  return makeBridgeSnapshot({
    derived: {
      epoch: {},
      swap: {
        pairs: {
          state: 'ok',
          value: { tokens: [{ faucetId: '0xA' }, { faucetId: '0xB' }], pairs: [{ faucetIds: ['0xA', '0xB'] }] }
        }
      }
    }
  });
}

describe('rewards/engine', () => {
  beforeEach(() => {
    mockRewardsUiEnabled = false;
    useRewardsStore.getState().resetMemory();
  });

  it('ingests active fills, polls only activated+EVM secondary burners sequentially with cursor pagination, and persists state + quests', async () => {
    const storage = new Map<string, unknown>([[BADGE_STORAGE_KEY, ['first-swap', 'miniapp-explorer']]]);
    let persistedReceipts: IRewardsReceipt[] = [];
    const replaceReceipts = jest.fn(async (_season: string, receipts: IRewardsReceipt[]) => {
      persistedReceipts = receipts;
    });
    const fetchBurnerFills = jest.fn(async (_venue: any, _url: string, address: string) => {
      if (address === '0xb2') {
        return [
          {
            coin: outcomeCoin(encodeOutcome(8, 0)),
            px: '0.5',
            sz: '100',
            side: 'B' as const,
            time: SEASON_1_START_MS + 10_000,
            oid: 99,
            fee: '0.05',
            tid: 99,
            hash: '0xh99',
            dir: 'Buy',
            startPosition: '0',
            closedPnl: '0',
            crossed: true
          }
        ];
      }
      return [];
    });

    const engine = createRewardsEngine({
      now: () => SEASON_1_START_MS + 60_000,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1', evmAddress: '0xevm1' }],
      getExposureFlags: () => ({ hasPerpsExposure: true, hasPredictionsExposure: true }),
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => [],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => persistedReceipts,
      getSecondaryBurners: () => [
        // Activated EVM burner -> polled
        {
          venue: 'predictions',
          accountId: 'acc1',
          address: '0xb2',
          apiUrl: 'https://api.hl',
          activated: true,
          isTestnet: false,
          hasEvmKey: true
        },
        // Unactivated burner -> SKIPPED
        {
          venue: 'perps',
          accountId: 'acc1',
          address: '0xb3',
          apiUrl: 'https://api.hl',
          activated: false,
          isTestnet: false,
          hasEvmKey: true
        },
        // Single-key (no EVM key) -> SKIPPED
        {
          venue: 'perps',
          accountId: 'acc1',
          address: '0xb4',
          apiUrl: 'https://api.hl',
          activated: true,
          isTestnet: false,
          hasEvmKey: false
        }
      ],
      fetchBurnerFills,
      canVerifyWasm: () => true,
      verifyChainTxCommitted: async () => true,
      reportWasmVerified: jest.fn(),
      fetchStorage: async k => storage.get(k) ?? null,
      putStorage: async (k, v) => {
        storage.set(k, v);
      },
      inTurn: async (_k, op) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: replaceReceipts,
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });

    engine.ingestPerpsSnapshot({
      accountId: 'acc1',
      burnerAddress: '0xb0',
      fills: [
        {
          coin: 'ETH',
          px: '2000',
          sz: '3',
          side: 'B',
          time: SEASON_1_START_MS + 5_000,
          oid: 1,
          fee: '2',
          tid: 1,
          hash: '0xh1',
          dir: 'Open Long',
          startPosition: '0',
          closedPnl: '0',
          crossed: true
        }
      ],
      isTestnet: false
    });

    await engine.refresh({ forceSecondaryPoll: true });

    // Only activated + hasEvmKey secondary burner was fetched
    expect(fetchBurnerFills).toHaveBeenCalledTimes(1);
    expect(fetchBurnerFills).toHaveBeenCalledWith('predictions', 'https://api.hl', '0xb2', SEASON_1_START_MS);
    expect(storage.has(REWARDS_CURSORS_STORAGE_KEY)).toBe(true);
    expect(replaceReceipts).toHaveBeenCalledTimes(1);

    const store = useRewardsStore.getState();
    // $6,000 perps = 550 + legacy badges (2*150=300) + $50 pred (10) -> >= 860 (Bronze tier!)
    expect(store.state?.tierId).toBe('bronze');
    expect(store.state?.totalPoints).toBeGreaterThanOrEqual(850);

    // Pioneer perps quest completed -> claim it!
    const perpsQuest = store.quests.find(q => q.id === 'pioneer-first-perps');
    expect(perpsQuest?.completed).toBe(true);
    const claimed = await engine.claimQuest('pioneer-first-perps');
    expect(claimed).toBe(true);
    expect(useRewardsStore.getState().state?.questPoints).toBe(100);
    engine.stop();
  });

  it('aborts persistence cleanly when walletStillStored() turns false, and archives on Season Rollover', async () => {
    const s2Now = SEASON_1_START_MS + SEASON_DURATION_MS + 10_000;
    const storage = new Map<string, unknown>([
      [
        REWARDS_STATE_STORAGE_KEY,
        {
          version: 1,
          seasonId: 'season-1',
          highWaterNowMs: SEASON_1_START_MS + 1000,
          totalPoints: 3_000,
          receiptPoints: 2_500,
          questPoints: 500,
          tierId: 'silver',
          feeTierId: 'silver',
          carryoverTierId: null,
          streak: {
            currentWeeks: 2,
            longestWeeks: 4,
            lastActiveWeek: '2026-W50',
            shieldsHeld: 1,
            shieldsGrantedTiers: [],
            activeDaysThisWeek: [],
            multiplierBps: 12000,
            atRisk: false,
            weekEndsInMs: 0
          },
          claimedQuestKeys: {},
          shieldGrantedKeys: {},
          notifiedKeys: {},
          seasonEarnPeakUsd: 0,
          estimatedFeesSavedUsd: 12.5,
          legacyBadgesCredited: [],
          pendingCount: 0,
          updatedAt: SEASON_1_START_MS + 1000
        }
      ]
    ]);
    const replaceReceipts = jest.fn(async () => {});
    let archiveWriteFails = true;
    const putStorage = jest.fn(async (k: string, v: unknown) => {
      if (archiveWriteFails && k === REWARDS_ARCHIVES_STORAGE_KEY) throw new Error('archive unavailable');
      storage.set(k, v);
    });
    let walletPresent = true;

    const deps: NonNullable<Parameters<typeof createRewardsEngine>[0]> = {
      now: () => s2Now,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1', evmAddress: '0xevm1' }],
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => [],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [],
      getSecondaryBurners: () => [],
      fetchBurnerFills: async () => [],
      canVerifyWasm: () => true,
      verifyChainTxCommitted: async () => true,
      reportWasmVerified: jest.fn(),
      fetchStorage: async k => storage.get(k) ?? null,
      putStorage,
      inTurn: async (_k, op) => op(),
      isWalletStored: async () => walletPresent,
      replaceSeasonReceipts: replaceReceipts,
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    };

    const failedEngine = createRewardsEngine(deps);
    await failedEngine.refresh();
    expect(useRewardsStore.getState().lastError).toBe('archive unavailable');
    expect(storage.get(REWARDS_STATE_STORAGE_KEY)).toMatchObject({ seasonId: 'season-1' });
    expect(storage.has(REWARDS_ARCHIVES_STORAGE_KEY)).toBe(false);
    failedEngine.stop();

    archiveWriteFails = false;
    const engine = createRewardsEngine(deps);
    await engine.refresh();

    // Season 1 archived cleanly and Season 2 receives Bronze carryover grace!
    const archives = storage.get(REWARDS_ARCHIVES_STORAGE_KEY) as any[];
    expect(archives).toHaveLength(1);
    expect(archives[0]).toMatchObject({
      seasonId: 'season-1',
      seasonNumber: 1,
      startsAt: SEASON_1_START_MS,
      endsAt: SEASON_1_START_MS + SEASON_DURATION_MS
    });
    expect(useRewardsStore.getState().state?.seasonId).toBe('season-2');
    expect(useRewardsStore.getState().state?.feeTierId).toBe('bronze');

    // Now test wallet wipe before inTurn write -> zero storage mutation!
    walletPresent = false;
    putStorage.mockClear();
    replaceReceipts.mockClear();
    await engine.refresh();
    expect(putStorage).not.toHaveBeenCalled();
    expect(replaceReceipts).not.toHaveBeenCalled();
    engine.stop();
  });

  it('reconstructs persisted HyperCore receipts across lock/restart, preserves probe failure streak, and clears off-mainnet', async () => {
    const storage = new Map<string, unknown>();
    let latestReceipts: IRewardsReceipt[] = [];
    let onReplaceReceipts: (() => void) | undefined;
    const reportWasmVerified = jest.fn();
    let mainnetFlag = true;

    const deps = {
      now: () => SEASON_1_START_MS + 120_000,
      isMainnet: () => mainnetFlag,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1', evmAddress: '0xevm1' }],
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => [
        {
          kind: 'send' as const,
          id: `send:${'0x' + 'a'.repeat(64)}`,
          accountId: 'acc1',
          recipientKey: '0xbob',
          notionalUsd: 25,
          settledAt: SEASON_1_START_MS + 50_000,
          verifyTxIds: ['0x' + 'a'.repeat(64)]
        }
      ],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => latestReceipts,
      getSecondaryBurners: () => [],
      fetchBurnerFills: async () => [],
      canVerifyWasm: () => true,
      // Simulate WASM verdict returning null (fuse/unavailable) -> reportWasmVerified must NOT run
      verifyChainTxCommitted: async () => null,
      reportWasmVerified,
      fetchStorage: async (k: string) => storage.get(k) ?? null,
      putStorage: async (k: string, v: unknown) => {
        storage.set(k, v);
      },
      inTurn: async <T>(_k: string, op: () => Promise<T>): Promise<T> => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: async (_s: string, receipts: IRewardsReceipt[]) => {
        latestReceipts = receipts;
        const onReplace = onReplaceReceipts;
        onReplaceReceipts = undefined;
        onReplace?.();
      },
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    };

    const e1 = createRewardsEngine(deps);
    const liveSnapshot: Parameters<typeof e1.ingestPerpsSnapshot>[0] = {
      accountId: 'acc1',
      burnerAddress: '0xb0',
      fills: [
        {
          coin: 'ETH',
          px: '2000',
          sz: '3',
          side: 'B',
          time: SEASON_1_START_MS + 10_000,
          oid: 7,
          fee: '1',
          tid: 7,
          hash: '0xh7',
          dir: 'Open Long',
          startPosition: '0',
          closedPnl: '0',
          crossed: true
        }
      ],
      isTestnet: false
    };
    e1.ingestPerpsSnapshot(liveSnapshot);
    onReplaceReceipts = () => {
      e1.ingestPerpsSnapshot({
        ...liveSnapshot,
        fills: [{ ...liveSnapshot.fills[0]!, px: '2500' }]
      });
    };
    await e1.refresh();
    expect(latestReceipts.find(r => r.vertical === 'perps')?.notionalUsd).toBe(6000);
    await e1.refresh();
    expect(latestReceipts.find(r => r.vertical === 'perps')?.notionalUsd).toBe(7500);
    expect(reportWasmVerified).not.toHaveBeenCalled();
    expect(latestReceipts.some(r => r.vertical === 'perps')).toBe(true);
    expect(latestReceipts).not.toContainEqual(expect.objectContaining({ id: `send:${'0x' + 'a'.repeat(64)}` }));
    latestReceipts = latestReceipts.map(r => (r.vertical === 'perps' ? { ...r, notionalUsd: 5000 } : r));
    await e1.refresh();
    expect(latestReceipts.find(r => r.vertical === 'perps')?.notionalUsd).toBe(5000);
    const ptsBeforeLock = useRewardsStore.getState().state?.totalPoints ?? 0;
    expect(ptsBeforeLock).toBeGreaterThan(0);

    // Simulate full lock / reload with fresh engine instance & empty in-memory fills -> persisted Perps receipt survives!
    e1.stop();
    const e2 = createRewardsEngine(deps);
    await e2.refresh();
    expect(useRewardsStore.getState().state?.totalPoints).toBe(ptsBeforeLock);
    expect(latestReceipts.some(r => r.vertical === 'perps')).toBe(true);

    // Switching off mainnet immediately purges store memory!
    mainnetFlag = false;
    await e2.refresh();
    expect(useRewardsStore.getState().state).toBeNull();
    e2.stop();
  });

  it('awaits queued dirty refresh pass when claimQuest runs during an active refresh', async () => {
    const storage = new Map<string, unknown>();
    let releaseSlowRead!: () => void;
    let blockNextRead = false;
    let claimTurns = 0;
    let persistedReceipts: IRewardsReceipt[] = [];

    const engine = createRewardsEngine({
      now: () => SEASON_1_START_MS + 10_000,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1', evmAddress: '0xevm1' }],
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => {
        if (blockNextRead) {
          blockNextRead = false;
          await new Promise<void>(resolve => {
            releaseSlowRead = resolve;
          });
        }
        return [
          {
            kind: 'earn-deposit' as const,
            id: 'earn-1',
            accountId: 'acc1',
            notionalUsd: 100,
            settledAt: SEASON_1_START_MS + 1_000
          }
        ];
      },
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => persistedReceipts,
      getSecondaryBurners: () => [],
      fetchBurnerFills: async () => [],
      canVerifyWasm: () => true,
      verifyChainTxCommitted: async () => true,
      reportWasmVerified: jest.fn(),
      fetchStorage: async k => storage.get(k) ?? null,
      putStorage: async (k, v) => {
        storage.set(k, v);
      },
      inTurn: async (key, op) => {
        if (key === BADGE_STORAGE_KEY) claimTurns += 1;
        return op();
      },
      isWalletStored: async () => true,
      replaceSeasonReceipts: async (_season, receipts) => {
        persistedReceipts = receipts;
      },
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });

    engine.ingestPerpsSnapshot({
      accountId: 'acc1',
      burnerAddress: '0xb0',
      fills: [
        {
          coin: 'ETH',
          px: '2000',
          sz: '3',
          side: 'B',
          time: SEASON_1_START_MS + 5_000,
          oid: 1,
          fee: '2',
          tid: 1,
          hash: '0xh1',
          dir: 'Open Long',
          startPosition: '0',
          closedPnl: '0',
          crossed: true
        }
      ],
      isTestnet: false
    });

    // Seed initial snapshot so pioneer-first-perps is completed & claimable.
    await engine.refresh();
    const initialPts = useRewardsStore.getState().state?.totalPoints ?? 0;
    expect(useRewardsStore.getState().quests.find(q => q.id === 'pioneer-first-perps')?.completed).toBe(true);

    expect(useRewardsStore.getState().quests.find(q => q.id === 'pioneer-first-earn')?.completed).toBe(true);

    // Trigger an in-flight refresh that pauses inside readMidenEvents.
    blockNextRead = true;
    const inflightRefresh = engine.refresh();
    await Promise.resolve();

    let claimResolved = false;
    const claimPromise = engine.claimQuest('pioneer-first-perps').then(ok => {
      claimResolved = true;
      return ok;
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    const canonicalKey = 'season-1:pioneer-first-perps';
    const identity = readRewardsAccountIdentity();
    let independentClaim: Promise<boolean> | undefined;
    try {
      expect(claimResolved).toBe(false);
      expect(isDispatchedQuestClaimReserved(identity, canonicalKey)).toBe(true);
      const turnsBeforeReplay = claimTurns;
      await expect(engine.claimQuest(canonicalKey)).resolves.toBe(false);
      expect(claimTurns).toBe(turnsBeforeReplay);

      independentClaim = engine.claimQuest('pioneer-first-earn');
      expect(isDispatchedQuestClaimReserved(identity, 'season-1:pioneer-first-earn')).toBe(true);
      expect(claimTurns).toBe(turnsBeforeReplay);
    } finally {
      releaseSlowRead();
    }
    await inflightRefresh;
    const ok = await claimPromise;
    expect(ok).toBe(true);
    await expect(independentClaim).resolves.toBe(true);
    expect(isDispatchedQuestClaimReserved(identity, canonicalKey)).toBe(false);
    expect(isDispatchedQuestClaimReserved(identity, 'season-1:pioneer-first-earn')).toBe(false);
    expect(useRewardsStore.getState().state?.questPoints).toBe(200);
    expect(useRewardsStore.getState().state?.totalPoints).toBeGreaterThan(initialPts);
    engine.stop();
  });

  it.each([
    { points: 0, detailed: false, concurrent: false },
    { points: 25, detailed: false, concurrent: false },
    { points: 25, detailed: true, concurrent: false },
    { points: 25, detailed: true, concurrent: true }
  ])('preserves wallet outcome points after a partial refresh %j', async ({ points, detailed, concurrent }) => {
    const legacyReceipt: IRewardsReceipt = {
      id: 'pred-win:77',
      seasonId: 'season-1',
      accountId: 'acc1',
      vertical: 'pred-win' as const,
      settledAt: SEASON_1_START_MS + 5_000,
      utcDay: '2026-09-25',
      utcWeek: '2026-W39',
      notionalUsd: points ? 2.5 : 1.5,
      rawPoints: points,
      creditedPoints: points,
      meta: { outcomeId: 77, totalCostUsd: points ? 10 : 5, netProfitUsd: points ? 2.5 : 1.5 }
    };
    const persistedOutcomeReceipt = detailed
      ? computeSeasonalRewards({
          events: [
            {
              kind: 'pred-outcome',
              id: 'pred-outcome:0xb1:77:0',
              accountId: 'acc1',
              burnerLower: '0xb1',
              outcomeId: 77,
              totalCostUsd: 5,
              netProfitUsd: 1.5,
              settledAt: legacyReceipt.settledAt
            },
            {
              kind: 'pred-outcome',
              id: 'pred-outcome:0xb2:77:0',
              accountId: 'acc1',
              burnerLower: '0xb2',
              outcomeId: 77,
              totalCostUsd: 5,
              netProfitUsd: 1,
              settledAt: legacyReceipt.settledAt
            }
          ],
          nowMs: SEASON_1_START_MS + 10_000,
          highWaterNowMs: 0,
          claimedQuestKeys: {},
          questPointsInSeason: 0
        }).receipts[0]!
      : legacyReceipt;
    const latestReceipts: IRewardsReceipt[] = concurrent ? [] : [persistedOutcomeReceipt];
    let concurrentWritePending = concurrent;
    const engine = createRewardsEngine({
      now: () => SEASON_1_START_MS + 10_000,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1', evmAddress: '0x1111111111111111111111111111111111111111' }],
      getExposureFlags: () => ({ hasPerpsExposure: false, hasPredictionsExposure: true }),
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => [],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [...latestReceipts],
      getSecondaryBurners: () => [],
      fetchBurnerFills: async () => [],
      canVerifyWasm: () => false,
      verifyChainTxCommitted: async () => null,
      reportWasmVerified: jest.fn(),
      fetchStorage: async () => null,
      putStorage: async () => {},
      inTurn: async (_n, op) => {
        if (concurrentWritePending) {
          concurrentWritePending = false;
          latestReceipts.push(persistedOutcomeReceipt);
        }
        return op();
      },
      isWalletStored: async () => true,
      replaceSeasonReceipts: async (_s, receipts) => {
        latestReceipts.splice(0, latestReceipts.length, ...receipts);
      },
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });

    const ingestion = engine.ingestPredictionsSnapshot({
      accountId: 'acc1',
      burnerAddress: '0xb1',
      fills: [],
      holdings: [
        {
          outcomeId: 77,
          side: 0,
          encoding: 770,
          balanceCoin: '#770',
          coin: '#770',
          assetId: 77,
          shares: detailed ? '7' : '6.5',
          holdShares: '0',
          availableShares: detailed ? '7' : '6.5',
          markPx: '1',
          entryNtlUsd: '5',
          marketValueUsd: detailed ? '7' : '6.5'
        }
      ],
      settledOutcomes: {
        77: {
          outcomeId: 77,
          settledPxBySide: ['1', '0'],
          settleFractionSide0: 1,
          winningSide: 0,
          settledAt: SEASON_1_START_MS + 5_000
        }
      },
      isTestnet: false
    });
    expect(ingestion.settlementCandidates[0]?.sufficientEvidence).toBe(true);
    await engine.refresh();

    const currentReceipt = () => latestReceipts.find(r => r.id === 'pred-win:77');
    const expectedProfit = detailed ? 3 : legacyReceipt.meta?.netProfitUsd;
    expect(currentReceipt()?.creditedPoints).toBe(points);
    expect(currentReceipt()?.meta?.netProfitUsd).toBe(expectedProfit);

    engine.stop();
    engine.start();
    await engine.refresh();
    expect(currentReceipt()?.creditedPoints).toBe(points);
    expect(currentReceipt()?.meta?.netProfitUsd).toBe(expectedProfit);
    engine.stop();
  });

  it('ingests empty-fill settled prediction holdings and passes minOrderNotionalUsd on active & secondary flows', async () => {
    const latestReceipts: any[] = [];
    const storage = new Map<string, unknown>();
    const engine = createRewardsEngine({
      now: () => SEASON_1_START_MS + 20_000,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1', evmAddress: '0x1111111111111111111111111111111111111111' }],
      getExposureFlags: () => ({ hasPerpsExposure: false, hasPredictionsExposure: true }),
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => [],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [],
      getSecondaryBurners: () => [],
      fetchBurnerFills: async () => [],
      canVerifyWasm: () => false,
      verifyChainTxCommitted: async () => null,
      reportWasmVerified: jest.fn(),
      fetchStorage: async k => storage.get(k) ?? null,
      putStorage: async (k, v) => {
        storage.set(k, v);
      },
      inTurn: async (_n, op) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: async (_s, receipts) => {
        latestReceipts.splice(0, latestReceipts.length, ...receipts);
      },
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });

    engine.ingestPredictionsSnapshot({
      accountId: 'acc1',
      burnerAddress: '0xb1',
      fills: [
        {
          coin: outcomeCoin(encodeOutcome(12, 0)),
          px: '0.5',
          sz: '12',
          side: 'B',
          time: SEASON_1_START_MS + 5_000,
          oid: 101,
          fee: '0.01',
          tid: 101,
          hash: '0xh101',
          dir: 'Buy',
          startPosition: '0',
          closedPnl: '0',
          crossed: true
        }
      ],
      holdings: [
        {
          outcomeId: 12,
          side: 0,
          encoding: 120,
          balanceCoin: '#120',
          coin: '#120',
          assetId: 12,
          shares: '10',
          holdShares: '0',
          availableShares: '10',
          markPx: '1',
          entryNtlUsd: '5',
          marketValueUsd: '10'
        }
      ],
      settledOutcomes: {
        12: {
          outcomeId: 12,
          settledPxBySide: ['1', '0'],
          settleFractionSide0: 1,
          winningSide: 0
        }
      },
      isTestnet: false,
      minOrderNotionalUsd: 10
    });
    await engine.refresh();

    // $6 fill < custom $10 minOrderNotionalUsd -> below floor; $5 profit >= $2 win floor -> pred-win credited
    expect(latestReceipts.find(r => r.vertical === 'predictions')?.creditedPoints ?? 0).toBe(0);
    expect(latestReceipts.find(r => r.id === 'pred-win:12')?.creditedPoints).toBe(25);
    engine.stop();
  });

  it.each([false, true])('backfills active Perps history (live fill: %s)', async hasLiveFill => {
    const storage = new Map<string, unknown>();
    let selectedAccount = 'acc1';
    const historical = {
      coin: 'BTC',
      px: '50000',
      sz: '0.002',
      side: 'B' as const,
      time: SEASON_1_START_MS + 5_000,
      oid: 501,
      fee: '0.05',
      tid: 501,
      hash: '0xp501',
      dir: 'Open Long',
      startPosition: '0',
      closedPnl: '0',
      crossed: true
    };
    const fetchBurnerFills = jest.fn(async (_v: any, _u: string, address: string) =>
      address.toLowerCase() === '0xperps_acc1' ? [historical] : []
    );

    const engine = createRewardsEngine({
      now: () => SEASON_1_START_MS + 100_000,
      isMainnet: () => true,
      getAccounts: () => ['acc1', 'acc2'],
      getAccountMetas: () => [
        { publicKey: 'acc1', evmAddress: '0x1111' },
        { publicKey: 'acc2', evmAddress: '0x2222' }
      ],
      getExposureFlags: () => ({ hasPerpsExposure: true, hasPredictionsExposure: false }),
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => [],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [],
      getSecondaryBurners: () =>
        selectedAccount === 'acc1'
          ? [
              {
                venue: 'perps',
                accountId: 'acc1',
                address: '0xPerps_Acc1',
                apiUrl: 'https://api.hl',
                activated: true,
                isTestnet: false,
                hasEvmKey: true,
                isActiveBurner: true
              }
            ]
          : [],
      fetchBurnerFills,
      canVerifyWasm: () => false,
      verifyChainTxCommitted: async () => null,
      reportWasmVerified: jest.fn(),
      fetchStorage: async k => storage.get(k) ?? null,
      putStorage: async (k, v) => {
        storage.set(k, v);
      },
      inTurn: async (_n, op) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: async () => {},
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });

    engine.ingestPerpsSnapshot({
      accountId: 'acc1',
      burnerAddress: '0xPerps_Acc1',
      fills: hasLiveFill
        ? [{ ...historical, time: SEASON_1_START_MS + 10_000, tid: 502, oid: 502, hash: '0xp502' }]
        : [],
      isTestnet: false
    });
    await engine.refresh({ forceSecondaryPoll: true });
    expect(fetchBurnerFills).toHaveBeenCalledWith('perps', 'https://api.hl', '0xPerps_Acc1', SEASON_1_START_MS);
    const savedCursors = storage.get(REWARDS_CURSORS_STORAGE_KEY) as Record<string, { accountId?: string }>;
    const perpsCursorKey = rewardsCursorStorageKey('perps', 'acc1', '0xPerps_Acc1', 'https://api.hl');
    expect(savedCursors[perpsCursorKey]?.accountId).toBe('acc1');

    // Switch active account to acc2: getSecondaryBurners() now returns [], yet cached knownBurners still polls acc1's burner!
    // The next read is inclusive of the accepted fill timestamp and skips that tid/oid pair.
    fetchBurnerFills.mockClear();
    selectedAccount = 'acc2';
    await engine.refresh({ forceSecondaryPoll: true });
    expect(fetchBurnerFills).toHaveBeenCalledWith('perps', 'https://api.hl', '0xPerps_Acc1', SEASON_1_START_MS + 5_000);
    engine.stop();
  });

  it('reconstructs perps, predictions, and pred-win receipts while skipping malformed meta', () => {
    const reconstructed = reconstructHyperCoreEvents([
      {
        id: 'missing-meta',
        seasonId: 'season-1',
        accountId: 'acc1',
        vertical: 'perps',
        settledAt: SEASON_1_START_MS,
        utcDay: '2026-09-25',
        utcWeek: '2026-W39',
        notionalUsd: 100,
        rawPoints: 10,
        creditedPoints: 10
      },
      {
        id: 'perps-fill:1',
        seasonId: 'season-1',
        accountId: 'acc1',
        vertical: 'perps',
        settledAt: SEASON_1_START_MS,
        utcDay: '2026-09-25',
        utcWeek: '2026-W39',
        notionalUsd: 200,
        rawPoints: 20,
        creditedPoints: 20,
        meta: { coin: 'BTC', oid: 1, side: 'A', dir: 'Close Long', burnerLower: '0xab', feeUsd: 0.2 }
      },
      {
        id: 'pred-fill:2',
        seasonId: 'season-1',
        accountId: 'acc1',
        vertical: 'predictions',
        settledAt: SEASON_1_START_MS,
        utcDay: '2026-09-25',
        utcWeek: '2026-W39',
        notionalUsd: 50,
        rawPoints: 10,
        creditedPoints: 10,
        meta: { outcomeId: 8, oid: 2, outcomeSide: 1, action: 'sell', burnerLower: '0xcd' }
      },
      {
        id: 'pred-win:8',
        seasonId: 'season-1',
        accountId: 'acc1',
        vertical: 'pred-win',
        settledAt: SEASON_1_START_MS,
        utcDay: '2026-09-25',
        utcWeek: '2026-W39',
        notionalUsd: 50,
        rawPoints: 25,
        creditedPoints: 25,
        meta: { outcomeId: 8, totalCostUsd: 50, netProfitUsd: 30 }
      }
    ]);
    expect(reconstructed.map(e => e.id)).toEqual(['perps-fill:1', 'pred-fill:2', 'pred-win:8']);
  });

  it('exercises default deps bridge, claimQuest guards, WASM failure verdicts, and off-mainnet kill switch', async () => {
    const defaultEngine = createRewardsEngine({
      readMidenEvents: async () => [],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [],
      replaceSeasonReceipts: async () => {},
      fetchStorage: async () => null,
      putStorage: async () => {},
      inTurn: async (_n, op) => op(),
      notify: async () => ({})
    });
    defaultEngine.setRuntimeBridge({
      getWalletAccounts: () => [{ publicKey: 'acc1', evmAddress: '0x1111' }],
      getPerpsState: () => ({
        hydratedAccountPublicKey: 'acc1',
        burnerLoadError: null,
        activeBurnerIndex: 0,
        hasAnyExposure: true,
        burnerSnapshots: { 0: { address: '0xPerps1', activated: true } }
      }),
      getPredictionsState: () => ({
        hydratedAccountPublicKey: 'acc1',
        burnerLoadError: null,
        activeBurnerIndex: 0,
        hasAnyExposure: true,
        burnerSnapshots: { 0: { address: '0xPred1', activated: true } }
      })
    });

    await defaultEngine.refresh({ forceSecondaryPoll: true });
    expect(useRewardsStore.getState().isHydrated).toBe(true);

    // Non-existent / unclaimable / stopped claimQuest returns false cleanly
    expect(await defaultEngine.claimQuest('does-not-exist')).toBe(false);
    defaultEngine.stop();
    expect(await defaultEngine.claimQuest('pioneer-first-swap')).toBe(false);
    defaultEngine.start();

    // Off-mainnet / kill-switch fails closed and purges store
    const { getEffectiveNetworkName } = jest.requireMock('lib/miden-chain/effective-endpoints');
    getEffectiveNetworkName.mockReturnValueOnce('testnet');
    const gatedEngine = createRewardsEngine({
      now: () => SEASON_1_START_MS + 1000,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1' }],
      getExposureFlags: () => ({ hasPerpsExposure: false, hasPredictionsExposure: false }),
      getBridgeSnapshot: () => makeBridgeSnapshot({ config: { rewards: { enabled: false } } })
    });
    await gatedEngine.refresh();
    expect(useRewardsStore.getState().eligibility?.isMainnet).toBe(false);
    gatedEngine.stop();
  });

  it('exercises full createDefaultDeps (Repo, storage, sync-fuse, chain commit verdict, notifications) and fallback paths', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(SEASON_1_START_MS + 10_000);
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const kv = new Map<string, unknown>([[BADGE_STORAGE_KEY, ['first-deposit', 'first-send']]]);
    const txHash = '0x' + 'c'.repeat(64);
    const bulkPut = jest.fn(async () => undefined);
    const del = jest.fn(async () => 0);
    let receiptReadError: Error | null = null;

    const origFetchStorage = jest.mocked(storageMod.fetchFromStorage).getMockImplementation();
    const origPutStorage = jest.mocked(storageMod.putToStorage).getMockImplementation();
    const origInTurn = jest.mocked(storageMod.inStorageTurn).getMockImplementation();
    const origFused = jest.mocked(syncFuseMod.isSyncFused).getMockImplementation();
    const origDispatch = jest.mocked(notificationsMod.dispatchRewardsNotifications).getMockImplementation();

    jest.mocked(storageMod.fetchFromStorage).mockImplementation(async (k: string) => (kv.get(k) ?? null) as any);
    jest.mocked(storageMod.putToStorage).mockImplementation(async (k: string, v: unknown) => {
      kv.set(k, v);
    });
    jest.mocked(storageMod.inStorageTurn).mockImplementation(async (_n: string, op: () => Promise<unknown>) => op());
    jest.mocked(syncFuseMod.isSyncFused).mockReturnValue(false);
    jest.mocked(syncFuseMod.noteSyncSuccess).mockClear();
    jest.mocked(syncFuseMod.noteProbeFailure).mockClear();
    jest.mocked(notificationsMod.dispatchRewardsNotifications).mockResolvedValue({ 'streak-at-risk': Date.now() });

    let nameRow: ITransaction = {
      id: 'rn-1',
      type: 'register-name',
      accountId: 'acc1',
      status: ITransactionStatus.Completed,
      badgeNetwork: 'mainnet',
      initiatedAt: SEASON_1_START_MS + 1000,
      completedAt: SEASON_1_START_MS + 2000,
      transactionId: txHash,
      displayIcon: 'DEFAULT',
      extraInputs: { phase: 'owned' }
    };
    jest.spyOn(Repo.transactions, 'where').mockImplementation((() => ({
      anyOf: (keys: readonly unknown[]) => ({
        each: async (visit: (row: ITransaction) => void) => {
          if (keys.some(key => Array.isArray(key) && key[1] === ITransactionStatus.Completed)) visit(nameRow);
        }
      })
    })) as any);
    const revisions = Repo.db.table(Repo.Table.RewardsTransactionRevision);
    jest.spyOn(Repo.rewardsReceipts, 'where').mockImplementation((() => ({
      equals: () => ({
        toArray: async () => {
          if (receiptReadError) throw receiptReadError;
          return [];
        },
        delete: del
      })
    })) as any);
    jest.spyOn(Repo.rewardsReceipts, 'bulkPut').mockImplementation(bulkPut as any);
    const realTransaction = Repo.db.transaction.bind(Repo.db);
    let beforeReceiptWrite: (() => void) | undefined;
    jest.spyOn(Repo.db, 'transaction').mockImplementation((async (
      mode: 'r' | 'rw',
      tables: Table | Table[],
      cb: (tx?: Transaction) => Promise<unknown>
    ) => {
      if (mode === 'r') return realTransaction(mode, Array.isArray(tables) ? tables : [tables], cb);
      beforeReceiptWrite?.();
      return cb();
    }) as any);

    const perpsFetch = jest.fn(async () => []);
    const predFetch = jest.fn(async () => []);
    jest.mocked(buildPerpsInfoClient).mockReturnValue({ fetchUserFillsByTime: perpsFetch } as any);
    jest.mocked(buildHip4InfoClient).mockReturnValue({ fetchUserFillsByTime: predFetch } as any);

    try {
      const pureEngine = createRewardsEngine();
      // Empty runtime bridge -> 0 accounts early exit
      await pureEngine.refresh();

      // Bridge with missing-address burner entry + non-0x address normalization + notifications
      pureEngine.setRuntimeBridge({
        getWalletAccounts: () => [{ publicKey: 'acc1', evmAddress: '0x1111' }],
        getPerpsState: () => ({
          hydratedAccountPublicKey: 'acc1',
          burnerLoadError: null,
          activeBurnerIndex: 0,
          hasAnyExposure: true,
          burnerSnapshots: {
            0: { address: 'abcd1234', activated: true },
            1: { activated: true }
          }
        }),
        getPredictionsState: () => ({
          hydratedAccountPublicKey: 'acc1',
          burnerLoadError: null,
          activeBurnerIndex: 0,
          hasAnyExposure: true,
          burnerSnapshots: {
            0: { address: '0xef56', activated: true },
            1: { activated: true }
          }
        })
      });

      await pureEngine.refresh({ forceSecondaryPoll: true });
      expect(perpsFetch).toHaveBeenCalledWith('0xabcd1234', expect.any(Number));
      expect(predFetch).toHaveBeenCalledWith('0xef56', expect.any(Number));
      expect(syncFuseMod.noteSyncSuccess).toHaveBeenCalledWith('rewards-verdict');
      expect(bulkPut).toHaveBeenCalled();

      bulkPut.mockClear();
      del.mockClear();
      receiptReadError = new Error('receipts unavailable');
      await pureEngine.refresh();
      expect(useRewardsStore.getState().lastError).toBe('receipts unavailable');
      expect(del).not.toHaveBeenCalled();
      expect(bulkPut).not.toHaveBeenCalled();
      receiptReadError = null;

      // Second refresh hits alreadyCommittedReceiptIds & committedTxIds fast-skip + ingest debounce clear
      pureEngine.ingestPerpsSnapshot({ accountId: 'acc1', burnerAddress: '0xabcd1234', fills: [], isTestnet: false });
      pureEngine.ingestPerpsSnapshot({ accountId: 'acc1', burnerAddress: '0xabcd1234', fills: [], isTestnet: false });
      await pureEngine.refresh();

      // WASM probe rejection -> noteProbeFailure branch; syncFuse=true -> canVerifyWasm()===false
      nameRow = {
        ...nameRow,
        id: 'rn-2',
        transactionId: '0x' + 'd'.repeat(64),
        initiatedAt: SEASON_1_START_MS + 3000,
        completedAt: SEASON_1_START_MS + 4000
      };
      await revisions.add({});
      jest.mocked(midenClientProxy.getTransactionCommitState).mockRejectedValueOnce(new Error('wasm dead'));
      await pureEngine.refresh();
      expect(syncFuseMod.noteProbeFailure).toHaveBeenCalledWith('rewards-verdict', expect.any(Error));

      jest.mocked(syncFuseMod.isSyncFused).mockReturnValue(true);
      await pureEngine.refresh();

      // Default replaceSeasonReceipts aborts cleanly without bulkPut or lastError when resetMemory fires mid-tx
      jest.mocked(syncFuseMod.isSyncFused).mockReturnValue(false);
      bulkPut.mockClear();
      del.mockClear();
      useRewardsStore.getState().resetMemory();
      del.mockImplementationOnce(async () => {
        pureEngine.resetMemory();
        return 0;
      });
      await pureEngine.refresh();
      expect(del).toHaveBeenCalledTimes(1);
      expect(bulkPut).not.toHaveBeenCalled();
      expect(useRewardsStore.getState().lastError).toBeNull();

      // Pre-delete invalidation inside Dexie rw tx handler also skips delete and bulkPut
      del.mockClear();
      let reachedReceiptWrite = false;
      beforeReceiptWrite = () => {
        reachedReceiptWrite = true;
        pureEngine.resetMemory();
      };
      await pureEngine.refresh();
      expect(reachedReceiptWrite).toBe(true);
      expect(del).not.toHaveBeenCalled();
      expect(bulkPut).not.toHaveBeenCalled();
      beforeReceiptWrite = undefined;

      // Stopped engine ignores ingest/claim
      pureEngine.stop();
      pureEngine.ingestPerpsSnapshot({ accountId: 'acc1', burnerAddress: '0x1', fills: [], isTestnet: false });
      pureEngine.ingestPredictionsSnapshot({
        accountId: 'acc1',
        burnerAddress: '0x2',
        fills: [],
        holdings: [],
        settledOutcomes: {},
        isTestnet: false
      });
    } finally {
      jest.mocked(storageMod.fetchFromStorage).mockImplementation(origFetchStorage ?? (async () => null));
      jest.mocked(storageMod.putToStorage).mockImplementation(origPutStorage ?? (async () => {}));
      jest.mocked(storageMod.inStorageTurn).mockImplementation(origInTurn ?? (async (_k, op) => op()));
      jest.mocked(syncFuseMod.isSyncFused).mockImplementation(origFused ?? (() => false));
      if (origDispatch) {
        jest.mocked(notificationsMod.dispatchRewardsNotifications).mockImplementation(origDispatch);
      }
      await revisions.clear();
      jest.restoreAllMocks();
    }
  });

  it('covers reconstructHyperCoreEvents fallbacks, persisted cursor upgrade/errors, custom season archive, fingerprint bailout, and claim guards', async () => {
    // reconstructHyperCoreEvents fallback branches (missing meta fields)
    const fallbackEvents = reconstructHyperCoreEvents([
      {
        id: 'perps-fill:fallback',
        seasonId: 'season-1',
        accountId: 'acc1',
        vertical: 'perps',
        settledAt: SEASON_1_START_MS,
        utcDay: '2026-10-01',
        utcWeek: '2026-W40',
        notionalUsd: 50,
        rawPoints: 5,
        creditedPoints: 5,
        meta: { coin: 'BTC', oid: 1 }
      },
      {
        id: 'pred-fill:fallback',
        seasonId: 'season-1',
        accountId: 'acc1',
        vertical: 'predictions',
        settledAt: SEASON_1_START_MS,
        utcDay: '2026-10-01',
        utcWeek: '2026-W40',
        notionalUsd: 25,
        rawPoints: 5,
        creditedPoints: 5,
        meta: { outcomeId: 4, oid: 2 }
      }
    ]);
    expect(fallbackEvents[0]).toMatchObject({ burnerLower: '0x', dir: '', feeUsd: 0 });
    expect(fallbackEvents[1]).toMatchObject({ burnerLower: '0x', outcomeSide: 0, action: 'buy' });

    // Persisted cursor recovery (missing accountId upgrade, unknown prefix, testnet skip, fetch error, full page pagination)
    const storage = new Map<string, unknown>([
      [
        REWARDS_STATE_STORAGE_KEY,
        { version: 1, seasonId: 'custom-season', totalPoints: 100, streak: { currentWeeks: 0 } }
      ],
      [
        REWARDS_CURSORS_STORAGE_KEY,
        {
          'perps:0xOldUpper': { lastFillMs: SEASON_1_START_MS, lastPolledAt: 0 },
          'perps:0xBroken': { lastFillMs: 0, lastPolledAt: 0, accountId: '' },
          'other:0xIgnorable': { lastFillMs: 0, lastPolledAt: 0, accountId: 'acc1' },
          'pred:0xPredCached': { lastFillMs: SEASON_1_START_MS, lastPolledAt: 0, accountId: 'acc1' }
        }
      ]
    ]);
    const bigPage = Array.from({ length: 2000 }, (_, i) => ({
      coin: 'ETH',
      px: '100',
      sz: '0.2',
      side: 'B' as const,
      time: SEASON_1_START_MS + 10_000 + i,
      oid: 100 + i,
      fee: '0.01',
      tid: 100 + i,
      hash: `0xpage${i}`,
      dir: 'Open Long',
      startPosition: '0',
      closedPnl: '0',
      crossed: true
    }));
    const fetchBurnerFills = jest.fn(async (venue: string, _url: string, addr: string) => {
      if (venue === 'perps' && addr === '0xOldUpper') {
        throw new Error('upstream 500');
      }
      if (venue === 'pred' || venue === 'predictions') {
        return bigPage.length === 2000 && addr === '0xPredCached'
          ? (() => {
              // return 2000 first time only? keep finite by advancing lastFillMs >= highWater; stop after 1st full page? Wait engine loops while batch.length === 2000 -> make second call return []!
              return [];
            })()
          : [];
      }
      return [];
    });

    let accountsCall = 0;
    const snapTestnetPred = makeBridgeSnapshot({
      config: {
        network: MIDEN_NETWORK_NAME.MAINNET,
        features: { earn: true, nearIntents: true, arcadeGcPurchase: true, perps: true, predictions: true },
        perps: { apiUrl: 'https://api.hl', isTestnet: false, maxBuilderFeeBps: 0 },
        predictions: { apiUrl: 'https://api.hl', isTestnet: true, maxBuilderFeeBps: 0 },
        rewards: { enabled: true }
      }
    });

    const cursorEngine = createRewardsEngine({
      now: () => SEASON_1_START_MS + 50_000,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1', evmAddress: '0x1' }],
      getExposureFlags: () => ({ hasPerpsExposure: true, hasPredictionsExposure: false }),
      getBridgeSnapshot: () => snapTestnetPred,
      readMidenEvents: async () => [],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [],
      getSecondaryBurners: () => [
        {
          venue: 'perps',
          accountId: 'acc1',
          address: '0xOldUpper',
          apiUrl: 'https://api.hl',
          activated: true,
          isTestnet: false,
          hasEvmKey: true,
          isActiveBurner: false
        }
      ],
      fetchBurnerFills,
      canVerifyWasm: () => false,
      verifyChainTxCommitted: async () => null,
      reportWasmVerified: jest.fn(),
      fetchStorage: async k => storage.get(k) ?? null,
      putStorage: async (k, v) => {
        storage.set(k, v);
      },
      inTurn: async (_n, op) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: async () => {},
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });

    await cursorEngine.refresh({ forceSecondaryPoll: true });
    expect(storage.get(REWARDS_ARCHIVES_STORAGE_KEY)).toBeDefined();

    // Multi-page fill pagination + stop mid-poll branch
    const pagedStorage = new Map<string, unknown>();
    let pageCalls = 0;
    const pagedEngine = createRewardsEngine({
      now: () => SEASON_1_START_MS + 60_000,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1', evmAddress: '0x1' }],
      getExposureFlags: () => ({ hasPerpsExposure: true, hasPredictionsExposure: false }),
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => [],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [],
      getSecondaryBurners: () => [
        {
          venue: 'perps',
          accountId: 'acc1',
          address: '0xpaged',
          apiUrl: 'https://api.hl',
          activated: true,
          isTestnet: false,
          hasEvmKey: true,
          isActiveBurner: false
        }
      ],
      fetchBurnerFills: async () => {
        pageCalls += 1;
        return pageCalls === 1 ? bigPage : [];
      },
      canVerifyWasm: () => false,
      verifyChainTxCommitted: async () => null,
      reportWasmVerified: jest.fn(),
      fetchStorage: async k => pagedStorage.get(k) ?? null,
      putStorage: async (k, v) => {
        pagedStorage.set(k, v);
      },
      inTurn: async (_n, op) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: async () => {},
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });
    await pagedEngine.refresh({ forceSecondaryPoll: true });
    expect(pageCalls).toBe(2);

    // Fingerprint change bailout, refresh error catch, and claimQuest guards
    const readStaleReceipts = jest.fn(async () => []);
    const notifyStale = jest.fn(async () => ({}));
    const previousSnapshot = useRewardsStore.getState().state;
    const flakyEngine = createRewardsEngine({
      now: () => SEASON_1_START_MS + 70_000,
      isMainnet: () => true,
      getAccounts: () => (accountsCall++ === 0 ? ['acc1'] : ['acc1', 'acc2']),
      getAccountMetas: () => [{ publicKey: 'acc1' }],
      getExposureFlags: () => ({ hasPerpsExposure: false, hasPredictionsExposure: false }),
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => [],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: readStaleReceipts,
      getSecondaryBurners: () => [],
      fetchBurnerFills: async () => [],
      canVerifyWasm: () => false,
      verifyChainTxCommitted: async () => null,
      reportWasmVerified: jest.fn(),
      fetchStorage: async () => null,
      putStorage: async () => {},
      inTurn: async (_n, op) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: async () => {},
      notify: notifyStale,
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });
    await flakyEngine.refresh();
    expect(readStaleReceipts).not.toHaveBeenCalled();
    expect(notifyStale).not.toHaveBeenCalled();
    expect(useRewardsStore.getState().state).toBe(previousSnapshot);

    const errorEngine = createRewardsEngine({
      now: () => SEASON_1_START_MS + 70_000,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1' }],
      getExposureFlags: () => ({ hasPerpsExposure: false, hasPredictionsExposure: false }),
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => {
        throw new Error('dexie offline');
      },
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [],
      getSecondaryBurners: () => [],
      fetchBurnerFills: async () => [],
      canVerifyWasm: () => false,
      verifyChainTxCommitted: async () => null,
      reportWasmVerified: jest.fn(),
      fetchStorage: async () => null,
      putStorage: async () => {},
      inTurn: async (_n, op) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: async () => {},
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });
    await errorEngine.refresh();
    expect(useRewardsStore.getState().lastError).toBe('dexie offline');
    errorEngine.stop();

    useRewardsStore.setState({ quests: [] });
    expect(await flakyEngine.claimQuest('pioneer-first-swap')).toBe(false);

    // Already-claimed & missing-prevState & !isWalletStored inTurn bailouts
    let prevStored: any = { version: 1, seasonId: 'season-1', claimedQuestKeys: { 'season-1:pioneer-first-swap': 1 } };
    let walletStored = true;
    let settledSwap = false;
    const claimPutSpy = jest.fn(async () => {});
    const claimEngine = createRewardsEngine({
      now: () => SEASON_1_START_MS + 80_000,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1' }],
      getExposureFlags: () => ({ hasPerpsExposure: false, hasPredictionsExposure: false }),
      getBridgeSnapshot: makeClaimBridgeSnapshot,
      readMidenEvents: async () => (settledSwap ? [claimSwap(SEASON_1_START_MS + 79_000)] : []),
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [],
      getSecondaryBurners: () => [],
      fetchBurnerFills: async () => [],
      canVerifyWasm: () => true,
      verifyChainTxCommitted: async () => true,
      reportWasmVerified: jest.fn(),
      fetchStorage: async k => (k === REWARDS_STATE_STORAGE_KEY ? prevStored : null),
      putStorage: claimPutSpy,
      inTurn: async (_n, op) => op(),
      isWalletStored: async () => walletStored,
      replaceSeasonReceipts: async () => {},
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });
    useRewardsStore.setState({
      quests: [
        {
          id: 'pioneer-first-swap',
          category: 'pioneer',
          periodKey: 'season-1',
          titleKey: 't',
          descriptionKey: 'd',
          points: 100,
          current: 1,
          target: 1,
          completed: true,
          claimed: false,
          actionTarget: 'swap',
          actionRoute: '/swap'
        }
      ]
    });
    await expect(claimEngine.claimQuest('pioneer-first-swap')).resolves.toBe(false);
    expect(claimPutSpy).toHaveBeenCalledWith(
      REWARDS_STATE_STORAGE_KEY,
      expect.objectContaining({ claimedQuestKeys: { 'season-1:pioneer-first-swap': 1 } })
    );

    claimPutSpy.mockClear();
    prevStored = null;
    await expect(claimEngine.claimQuest('pioneer-first-swap')).resolves.toBe(false);
    expect(claimPutSpy).not.toHaveBeenCalled();

    claimPutSpy.mockClear();
    prevStored = { version: 1, seasonId: 'season-1', claimedQuestKeys: {} };
    walletStored = false;
    await expect(claimEngine.claimQuest('pioneer-first-swap')).resolves.toBe(false);
    expect(claimPutSpy).not.toHaveBeenCalled();

    walletStored = true;
    settledSwap = true;
    await claimEngine.refresh();
    expect(useRewardsStore.getState().quests.find(q => q.id === 'pioneer-first-swap')?.completed).toBe(true);
    settledSwap = false;
    claimPutSpy.mockClear();
    await expect(claimEngine.claimQuest('pioneer-first-swap')).resolves.toBe(false);
    expect(claimPutSpy).not.toHaveBeenCalledWith(
      REWARDS_STATE_STORAGE_KEY,
      expect.objectContaining({
        claimedQuestKeys: expect.objectContaining({ 'season-1:pioneer-first-swap': expect.any(Number) })
      })
    );
    expect(useRewardsStore.getState().state?.questPoints).toBe(0);

    // Fingerprint mid-refresh check
    expect(getBridgeConfigSnapshot()).toBeDefined();
    cursorEngine.stop();
    pagedEngine.stop();
    flakyEngine.stop();
    claimEngine.stop();
  });

  it('hydrates fresh empty mainnet wallets in memory without writing empty storage or receipt rows', async () => {
    const putStorage = jest.fn(async () => {});
    const replaceSeasonReceipts = jest.fn(async () => {});
    const emptyEngine = createRewardsEngine({
      now: () => SEASON_1_START_MS + 10_000,
      isMainnet: () => true,
      getAccounts: () => ['acc-fresh'],
      getAccountMetas: () => [{ publicKey: 'acc-fresh', evmAddress: '0xevm1' }],
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => [],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [],
      getSecondaryBurners: () => [],
      fetchBurnerFills: async () => [],
      canVerifyWasm: () => true,
      verifyChainTxCommitted: async () => true,
      reportWasmVerified: jest.fn(),
      fetchStorage: async () => null,
      putStorage,
      inTurn: async (_k, op) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts,
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });

    await emptyEngine.refresh();
    expect(useRewardsStore.getState().isHydrated).toBe(true);
    expect(useRewardsStore.getState().state?.totalPoints).toBe(0);
    expect(putStorage).not.toHaveBeenCalled();
    expect(replaceSeasonReceipts).not.toHaveBeenCalled();
    emptyEngine.stop();
  });

  it('suppresses rewards notification candidates when Rewards UI is disabled while still tracking points', async () => {
    const now = SEASON_1_START_MS + SEASON_DURATION_MS - 1_000;
    const storage = new Map<string, unknown>([[REWARDS_PREFS_STORAGE_KEY, { notificationsEnabled: true }]]);
    const notify = jest.fn(async (candidates: readonly notificationsMod.RewardsNotificationCandidate[]) =>
      Object.fromEntries(candidates.map(({ key }) => [key, now]))
    );
    const engine = createRewardsEngine({
      now: () => now,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1' }],
      getExposureFlags: () => ({ hasPerpsExposure: false, hasPredictionsExposure: false }),
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => [
        { kind: 'earn-deposit', id: 'earn-recap', accountId: 'acc1', notionalUsd: 100, settledAt: now - 1_000 }
      ],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [],
      getSecondaryBurners: () => [],
      fetchStorage: async key => storage.get(key) ?? null,
      putStorage: async (key, value) => {
        storage.set(key, value);
      },
      inTurn: async (_key, op) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: async () => {},
      notify
    });

    try {
      await engine.refresh();
      expect(useRewardsStore.getState().state?.totalPoints).toBeGreaterThan(0);
      expect(notify).toHaveBeenCalledWith([], expect.any(Number));
      expect(useRewardsStore.getState().state?.notifiedKeys).toEqual({});
    } finally {
      engine.stop();
    }
  });

  it.each([
    { prefsAtCommit: 'enabled', expectedKeys: ['rewards:season-recap:season-1'] },
    { prefsAtCommit: 'disabled', expectedKeys: [] },
    { prefsAtCommit: 'unreadable', expectedKeys: [] }
  ])('reads $prefsAtCommit notification prefs inside the storage turn', async ({ prefsAtCommit, expectedKeys }) => {
    mockRewardsUiEnabled = true;
    const now = SEASON_1_START_MS + SEASON_DURATION_MS - 1_000;
    const storage = new Map<string, unknown>([[REWARDS_PREFS_STORAGE_KEY, { notificationsEnabled: true }]]);
    let prefsUnavailable = false;
    let enterTurn!: () => void;
    const entered = new Promise<void>(resolve => {
      enterTurn = resolve;
    });
    let releaseTurn!: () => void;
    const released = new Promise<void>(resolve => {
      releaseTurn = resolve;
    });
    const notify = jest.fn(async (candidates: readonly notificationsMod.RewardsNotificationCandidate[]) =>
      Object.fromEntries(candidates.map(({ key }) => [key, now]))
    );
    const engine = createRewardsEngine({
      now: () => now,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1' }],
      getExposureFlags: () => ({ hasPerpsExposure: false, hasPredictionsExposure: false }),
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => [
        { kind: 'earn-deposit', id: 'earn-recap', accountId: 'acc1', notionalUsd: 100, settledAt: now - 1_000 }
      ],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [],
      getSecondaryBurners: () => [],
      fetchStorage: async key => {
        if (key === REWARDS_PREFS_STORAGE_KEY && prefsUnavailable) throw new Error('Preferences unavailable');
        return storage.get(key) ?? null;
      },
      putStorage: async (key, value) => {
        storage.set(key, value);
      },
      inTurn: async (_key, op) => {
        enterTurn();
        await released;
        return op();
      },
      isWalletStored: async () => true,
      replaceSeasonReceipts: async () => {},
      notify
    });

    try {
      const refresh = engine.refresh();
      await entered;
      if (prefsAtCommit === 'disabled') storage.set(REWARDS_PREFS_STORAGE_KEY, { notificationsEnabled: false });
      prefsUnavailable = prefsAtCommit === 'unreadable';
      releaseTurn();
      await refresh;

      expect(useRewardsStore.getState().state?.totalPoints).toBeGreaterThan(0);
      expect(notify.mock.calls.flatMap(([candidates]) => candidates.map(({ key }) => key))).toEqual(expectedKeys);
      expect(Object.keys(useRewardsStore.getState().state?.notifiedKeys ?? {})).toEqual(expectedKeys);
    } finally {
      releaseTurn();
      engine.stop();
    }
  });

  it('rejects bridge-in events missing verifyTxIds in filterVerifiedMidenEvents while preserving verified ones', async () => {
    const putStorage = jest.fn(async () => {});
    let replaced: any[] = [];
    const e = createRewardsEngine({
      now: () => SEASON_1_START_MS + 10_000,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1', evmAddress: '0xevm1' }],
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => [
        {
          kind: 'bridge-in',
          id: 'bridge-in:unproven',
          accountId: 'acc1',
          notionalUsd: 200,
          settledAt: SEASON_1_START_MS + 5_000
        },
        {
          kind: 'bridge-in',
          id: 'bridge-in:proven',
          accountId: 'acc1',
          notionalUsd: 100,
          settledAt: SEASON_1_START_MS + 6_000,
          verifyTxIds: ['0x' + 'b'.repeat(64)]
        }
      ],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [],
      getSecondaryBurners: () => [],
      fetchBurnerFills: async () => [],
      canVerifyWasm: () => true,
      verifyChainTxCommitted: async () => true,
      reportWasmVerified: jest.fn(),
      fetchStorage: async () => null,
      putStorage,
      inTurn: async (_k, op) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: async (_s, r) => {
        replaced = r;
      },
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });

    await e.refresh();
    expect(replaced.some(r => r.id === 'bridge-in:unproven')).toBe(false);
    expect(replaced.some(r => r.id === 'bridge-in:proven')).toBe(true);
    e.stop();
  });

  it('retains below-floor HyperCore fill metadata and minOrderNotionalUsd across restart and cursor advancement', async () => {
    const storage = new Map<string, unknown>();
    let latestReceipts: any[] = [];
    let perpsCursorPollCount = 0;
    let predStage = 0;

    const makeDeps = () => ({
      now: () => SEASON_1_START_MS + 120_000,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1', evmAddress: '0xevm1' }],
      getBridgeSnapshot: () => ({
        ...makeBridgeSnapshot(),
        config: {
          ...makeBridgeSnapshot().config,
          predictions: { apiUrl: 'https://api.hl', isTestnet: false, maxBuilderFeeBps: 5, minOrderNotionalUsd: 15 }
        }
      }),
      readMidenEvents: async () => [],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => latestReceipts,
      getSecondaryBurners: () => [
        {
          accountId: 'acc1',
          venue: 'perps' as const,
          address: '0xsec',
          apiUrl: 'https://api.hl',
          activated: true,
          isTestnet: false,
          hasEvmKey: true
        },
        {
          accountId: 'acc1',
          venue: 'predictions' as const,
          address: '0xsec',
          apiUrl: 'https://api.hl',
          activated: true,
          isTestnet: false,
          hasEvmKey: true,
          minOrderNotionalUsd: 15
        }
      ],
      fetchBurnerFills: async (venue: 'perps' | 'predictions', _url: string, _addr: string, startMs: number) => {
        if (venue === 'perps') {
          perpsCursorPollCount += 1;
          if (startMs <= SEASON_1_START_MS) {
            return [
              {
                coin: 'ETH',
                px: '6',
                sz: '1',
                side: 'B' as const,
                time: SEASON_1_START_MS + 10_000,
                oid: 50,
                fee: '0.01',
                tid: 501,
                hash: '0xh501',
                dir: 'Open Long',
                startPosition: '0',
                closedPnl: '0',
                crossed: true
              }
            ];
          }
          // Cursor advanced past +10_000 -> poll only returns fill 2 ($6)
          return [
            {
              coin: 'ETH',
              px: '6',
              sz: '1',
              side: 'B' as const,
              time: SEASON_1_START_MS + 20_000,
              oid: 50,
              fee: '0.01',
              tid: 502,
              hash: '0xh502',
              dir: 'Open Long',
              startPosition: '1',
              closedPnl: '0',
              crossed: true
            }
          ];
        }
        // Predictions: fill 1 ($8 < $15 floor), then fill 2 ($5 => $13 < $15 still below-floor!), then fill 3 ($4 => $17 >= $15!)
        if (startMs <= SEASON_1_START_MS) {
          return [
            {
              coin: outcomeCoin(encodeOutcome(9, 0)),
              px: '0.5',
              sz: '16',
              side: 'B' as const,
              time: SEASON_1_START_MS + 10_000,
              oid: 60,
              fee: '0.01',
              tid: 601,
              hash: '0xh601',
              dir: 'Buy',
              startPosition: '0',
              closedPnl: '0',
              crossed: true
            }
          ];
        }
        if (predStage === 1) {
          return [
            {
              coin: outcomeCoin(encodeOutcome(9, 0)),
              px: '0.5',
              sz: '10',
              side: 'B' as const,
              time: SEASON_1_START_MS + 20_000,
              oid: 60,
              fee: '0.01',
              tid: 602,
              hash: '0xh602',
              dir: 'Buy',
              startPosition: '16',
              closedPnl: '0',
              crossed: true
            }
          ];
        }
        return [
          {
            coin: outcomeCoin(encodeOutcome(9, 0)),
            px: '0.5',
            sz: '8',
            side: 'B' as const,
            time: SEASON_1_START_MS + 30_000,
            oid: 60,
            fee: '0.01',
            tid: 603,
            hash: '0xh603',
            dir: 'Buy',
            startPosition: '26',
            closedPnl: '0',
            crossed: true
          }
        ];
      },
      canVerifyWasm: () => true,
      verifyChainTxCommitted: async () => true,
      reportWasmVerified: jest.fn(),
      fetchStorage: async (k: string) => storage.get(k) ?? null,
      putStorage: async (k: string, v: unknown) => {
        storage.set(k, v);
      },
      inTurn: async (_k: string, op: any) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: async (_s: string, r: any[]) => {
        latestReceipts = r;
      },
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });

    // Engine 1 records initial partial fills (both below floor) & advances cursors past +10_000
    const e1 = createRewardsEngine(makeDeps());
    await e1.refresh({ forceSecondaryPoll: true });
    expect(latestReceipts.find(r => r.id === 'perps:0xsec:0xh501:50:501')?.statusReason).toBe('below-floor');
    expect(latestReceipts.find(r => r.id === 'pred:0xsec:0xh601:60:601')?.statusReason).toBe('below-floor');
    const reconstructedBeforeRestart = reconstructHyperCoreEvents(latestReceipts);
    expect(reconstructedBeforeRestart).toHaveLength(2);
    expect(reconstructedBeforeRestart.find(e => e.id === 'pred:0xsec:0xh601:60:601')).toMatchObject({
      minOrderNotionalUsd: 15
    });
    e1.stop();

    // Restart Engine 2 (cursor now > +10_000): Perps $6+$6=$12 crosses $10 floor; Pred $8+$5=$13 stays below $15 floor!
    predStage = 1;
    const e2 = createRewardsEngine(makeDeps());
    await e2.refresh({ forceSecondaryPoll: true });
    expect(perpsCursorPollCount).toBeGreaterThanOrEqual(2);
    expect(latestReceipts.find(r => r.id === 'perps:0xsec:0xh501:50:501')?.statusReason).toBe('credited');
    expect(latestReceipts.find(r => r.id === 'perps:0xsec:0xh502:50:502')?.statusReason).toBe('credited');
    expect(latestReceipts.find(r => r.id === 'pred:0xsec:0xh601:60:601')?.statusReason).toBe('below-floor');
    expect(latestReceipts.find(r => r.id === 'pred:0xsec:0xh602:60:602')?.statusReason).toBe('below-floor');
    e2.stop();

    // Restart Engine 3: Pred fill 3 ($4 => $17 >= $15) lifts all 3 fills to credited
    predStage = 2;
    const e3 = createRewardsEngine(makeDeps());
    await e3.refresh({ forceSecondaryPoll: true });
    expect(latestReceipts.find(r => r.id === 'pred:0xsec:0xh601:60:601')?.statusReason).toBe('credited');
    expect(latestReceipts.find(r => r.id === 'pred:0xsec:0xh601:60:601')?.meta?.minOrderNotionalUsd).toBe(15);
    expect(latestReceipts.find(r => r.id === 'pred:0xsec:0xh602:60:602')?.statusReason).toBe('credited');
    expect(latestReceipts.find(r => r.id === 'pred:0xsec:0xh603:60:603')?.statusReason).toBe('credited');
    e3.stop();
  });

  it('preserves custom remote seasonNumber and dates across rollover archives for next-season carryover', async () => {
    const s9Start = Date.UTC(2027, 0, 1, 0, 0, 0);
    const s9End = Date.UTC(2027, 1, 15, 0, 0, 0);
    const s10Start = s9End;
    const s10End = Date.UTC(2027, 4, 15, 0, 0, 0);
    let nowMs = s9Start + 60_000;
    let override = { id: 'season-custom-9', number: 9, startsAt: s9Start, endsAt: s9End };
    const storage = new Map<string, unknown>();

    const deps = {
      now: () => nowMs,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1', evmAddress: '0xevm1' }],
      getBridgeSnapshot: () => ({
        ...makeBridgeSnapshot(),
        config: {
          ...makeBridgeSnapshot().config,
          rewards: { enabled: true, season: override }
        }
      }),
      readMidenEvents: async () =>
        Array.from({ length: 5 }, (_, i) => ({
          kind: 'swap' as const,
          id: `sw-s9-d${i}`,
          accountId: 'acc1',
          offeredFaucetId: '0xA',
          requestedFaucetId: '0xB',
          notionalUsd: 10_000,
          settledAt: s9Start + i * 24 * 60 * 60_000 + 10_000,
          verifyTxIds: [`0x${String(i + 1).repeat(64)}`]
        })),
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [],
      getSecondaryBurners: () => [],
      fetchBurnerFills: async () => [],
      canVerifyWasm: () => true,
      verifyChainTxCommitted: async () => true,
      reportWasmVerified: jest.fn(),
      fetchStorage: async (k: string) => storage.get(k) ?? null,
      putStorage: async (k: string, v: unknown) => {
        storage.set(k, v);
      },
      inTurn: async (_k: string, op: () => Promise<any>) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: async () => {},
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    };

    const e1 = createRewardsEngine(deps);
    await e1.refresh();
    expect(useRewardsStore.getState().state).toMatchObject({
      seasonId: 'season-custom-9',
      seasonNumber: 9,
      seasonStartsAt: s9Start,
      seasonEndsAt: s9End
    });
    e1.stop();

    // Rollover from season-custom-9 (number 9) to season 10 -> archive MUST retain number 9 & dates + grant carryover!
    nowMs = s10Start + 10_000;
    override = { id: 'season-10', number: 10, startsAt: s10Start, endsAt: s10End };
    const e2 = createRewardsEngine(deps);
    await e2.refresh();

    const archives = storage.get(REWARDS_ARCHIVES_STORAGE_KEY) as any[];
    expect(archives).toHaveLength(1);
    expect(archives[0]).toMatchObject({
      seasonId: 'season-custom-9',
      seasonNumber: 9,
      startsAt: s9Start,
      endsAt: s9End,
      peakTierId: 'silver'
    });
    expect(useRewardsStore.getState().state?.carryoverTierId).toBe('bronze');
    expect(useRewardsStore.getState().state?.feeTierId).toBe('bronze');
    e2.stop();
  });

  it.each([
    ['expires', 4, false, false],
    ['is removed early', 3, false, false],
    ['expires after an upgrade', 4, true, false],
    ['expires past the device clock', 4, false, true]
  ])(
    'resumes the scheduled season without reassigning events when an override %s',
    async (_reason, endDay, legacy, clockLag) => {
      const day = 24 * 60 * 60_000;
      const scheduledStart = SEASON_1_START_MS + SEASON_DURATION_MS;
      const resumeAt = scheduledStart + endDay * day;
      const custom = {
        id: 'season-custom-9',
        number: 9,
        startsAt: scheduledStart + 2 * day,
        endsAt: scheduledStart + 4 * day
      };
      let now = scheduledStart + day;
      let useStaleClock = false;
      let evidenceBefore = Number.POSITIVE_INFINITY;
      let override: typeof custom | undefined;
      const storage = new Map<string, unknown>();
      const receipts = new Map<string, IRewardsReceipt[]>();
      const events = [
        { id: 'scheduled-swap', settledAt: now - 1_000 },
        { id: 'custom-swap', settledAt: custom.startsAt + 1_000 },
        { id: 'resumed-swap', settledAt: resumeAt }
      ].map(event => ({
        ...event,
        kind: 'swap' as const,
        accountId: 'acc1',
        offeredFaucetId: '0xA',
        requestedFaucetId: '0xB',
        notionalUsd: 1_000
      }));

      const deps: NonNullable<Parameters<typeof createRewardsEngine>[0]> = {
        now: () => (useStaleClock ? resumeAt - 1_000 : now),
        isMainnet: () => true,
        getAccounts: () => ['acc1'],
        getAccountMetas: () => [{ publicKey: 'acc1' }],
        getBridgeSnapshot: () => {
          const snapshot = makeBridgeSnapshot();
          snapshot.config.rewards = { enabled: true, season: override };
          return snapshot;
        },
        readMidenEvents: async () => events.filter(event => event.settledAt <= now && event.settledAt < evidenceBefore),
        readPendingActivity: async () => [],
        readPersistedSeasonReceipts: async id =>
          (receipts.get(id) ?? []).filter(receipt => receipt.settledAt < evidenceBefore),
        getSecondaryBurners: () => [],
        fetchStorage: async key => storage.get(key) ?? null,
        putStorage: async (key, value) => {
          storage.set(key, value);
        },
        inTurn: async (_key, op) => op(),
        isWalletStored: async () => true,
        replaceSeasonReceipts: async (id, seasonReceipts) => {
          receipts.set(id, seasonReceipts);
        },
        notify: async () => ({})
      };

      const engine = createRewardsEngine(deps);
      await engine.refresh();
      expect(useRewardsStore.getState().state?.seasonId).toBe('season-2');
      expect(receipts.get('season-2')?.map(receipt => receipt.id)).toEqual(['scheduled-swap']);

      now = custom.startsAt + 2_000;
      override = custom;
      await engine.refresh();
      expect(useRewardsStore.getState().state?.seasonId).toBe(custom.id);
      expect(receipts.get(custom.id)?.map(receipt => receipt.id)).toEqual(['custom-swap']);
      engine.stop();
      if (legacy) {
        storage.set(REWARDS_STATE_STORAGE_KEY, {
          ...useRewardsStore.getState().state,
          seasonOverrideHistory: undefined
        });
      }

      now = resumeAt;
      if (!clockLag) override = undefined;
      useStaleClock = clockLag;
      let restarted = createRewardsEngine(deps);
      try {
        await restarted.refresh();
        const { state, archives } = useRewardsStore.getState();
        expect(state?.seasonId).toBe('season-2');
        expect(archives.map(archive => archive.seasonId)).toEqual([custom.id]);
        expect(archives[0]?.endsAt).toBe(resumeAt);
        expect(receipts.get('season-2')?.map(receipt => receipt.id)).toEqual(['scheduled-swap', 'resumed-swap']);
        expect(receipts.get(custom.id)?.map(receipt => receipt.id)).toEqual(['custom-swap']);
        const storedArchives = storage.get(REWARDS_ARCHIVES_STORAGE_KEY);
        expect(storedArchives).toEqual(archives);

        expect(storage.get(REWARDS_STATE_STORAGE_KEY)).toMatchObject({ highWaterNowMs: resumeAt });
        restarted.stop();
        useRewardsStore.getState().resetMemory();
        evidenceBefore = resumeAt;

        restarted = createRewardsEngine(deps);
        await restarted.refresh();
        expect(useRewardsStore.getState().state).toMatchObject({
          seasonId: 'season-2',
          highWaterNowMs: resumeAt
        });
        expect(useRewardsStore.getState().archives).toEqual(archives);
        expect(receipts.get('season-2')?.map(receipt => receipt.id)).toEqual(['scheduled-swap']);

        evidenceBefore = Number.POSITIVE_INFINITY;
        await restarted.refresh();
        expect(receipts.get('season-2')?.map(receipt => receipt.id)).toEqual(['scheduled-swap', 'resumed-swap']);

        useStaleClock = false;
        now = scheduledStart + SEASON_DURATION_MS;
        await restarted.refresh();
        expect(useRewardsStore.getState().archives.map(archive => archive.seasonId)).toEqual([custom.id, 'season-2']);
      } finally {
        restarted.stop();
      }
    }
  );

  it('retains prior-season HyperCore-only streak continuity across rollover after engine restart', async () => {
    const w51Tue = Date.UTC(2026, 11, 15, 12, 0, 0);
    const w52Tue = Date.UTC(2026, 11, 22, 12, 0, 0);
    const w53Thu = Date.UTC(2026, 11, 31, 12, 0, 0); // In season-2 (starts 2026-12-30)

    const storage = new Map<string, unknown>();
    const receiptsBySeason = new Map<string, any[]>();
    let nowMs = w52Tue + 60_000;

    const makeDeps = () => ({
      now: () => nowMs,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1', evmAddress: '0xevm1' }],
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => [],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async (seasonId: string) => receiptsBySeason.get(seasonId) ?? [],
      getSecondaryBurners: () => [],
      fetchBurnerFills: async () => [],
      canVerifyWasm: () => true,
      verifyChainTxCommitted: async () => true,
      reportWasmVerified: jest.fn(),
      fetchStorage: async (k: string) => storage.get(k) ?? null,
      putStorage: async (k: string, v: unknown) => {
        storage.set(k, v);
      },
      inTurn: async (_k: string, op: () => Promise<any>) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: async (seasonId: string, rows: any[]) => {
        receiptsBySeason.set(seasonId, rows);
      },
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });

    // Season 1: HyperCore-only activity in consecutive weeks W51 (Perps) & W52 (Predictions)
    const e1 = createRewardsEngine(makeDeps());
    e1.ingestPerpsSnapshot({
      accountId: 'acc1',
      burnerAddress: '0xb0',
      fills: [
        {
          coin: 'ETH',
          px: '2000',
          sz: '0.5',
          side: 'B',
          time: w51Tue,
          oid: 701,
          fee: '0.5',
          tid: 701,
          hash: '0xh701',
          dir: 'Open Long',
          startPosition: '0',
          closedPnl: '0',
          crossed: true
        }
      ],
      isTestnet: false
    });
    e1.ingestPredictionsSnapshot({
      accountId: 'acc1',
      burnerAddress: '0xb0',
      fills: [
        {
          coin: outcomeCoin(encodeOutcome(14, 0)),
          px: '0.5',
          sz: '100',
          side: 'B',
          time: w52Tue,
          oid: 702,
          fee: '0.05',
          tid: 702,
          hash: '0xh702',
          dir: 'Buy',
          startPosition: '0',
          closedPnl: '0',
          crossed: true
        }
      ],
      isTestnet: false
    });
    await e1.refresh();
    expect(useRewardsStore.getState().state?.streak.currentWeeks).toBe(2);
    expect(receiptsBySeason.get('season-1')?.length).toBeGreaterThanOrEqual(2);
    e1.stop();

    // Restart engine in Season 2 (W53) with empty in-memory fills -> must recover W51+W52 from season-1 receipts!
    nowMs = w53Thu + 60_000;
    const e2 = createRewardsEngine(makeDeps());
    e2.ingestPerpsSnapshot({
      accountId: 'acc1',
      burnerAddress: '0xb0',
      fills: [
        {
          coin: 'ETH',
          px: '2000',
          sz: '0.5',
          side: 'B',
          time: w53Thu,
          oid: 703,
          fee: '0.5',
          tid: 703,
          hash: '0xh703',
          dir: 'Open Long',
          startPosition: '0',
          closedPnl: '0',
          crossed: true
        }
      ],
      isTestnet: false
    });
    await e2.refresh();

    expect(useRewardsStore.getState().state?.seasonId).toBe('season-2');
    expect(useRewardsStore.getState().state?.streak.currentWeeks).toBe(3);
    expect(receiptsBySeason.get('season-1')?.length).toBeGreaterThanOrEqual(2);
    e2.stop();

    // Restart AGAIN after rollover archive already persisted (prevState.seasonId === 'season-2', archives has 'season-1')
    useRewardsStore.getState().resetMemory();
    const e3 = createRewardsEngine(makeDeps());
    await e3.refresh();
    expect(useRewardsStore.getState().state?.seasonId).toBe('season-2');
    expect(useRewardsStore.getState().state?.streak.currentWeeks).toBe(3);
    expect(receiptsBySeason.get('season-1')?.length).toBeGreaterThanOrEqual(2);
    e3.stop();
  });

  it('fences in-flight runPass against rewards disablement, off-mainnet transition, resetMemory, and stop', async () => {
    mockRewardsUiEnabled = true;
    let currentNowMs = SEASON_1_START_MS + 60_000;
    const storage = new Map<string, unknown>();
    let latestReceipts: any[] = [];
    let rewardsEnabled = true;
    let mainnetFlag = true;
    let releaseRead!: () => void;
    let rejectRead: ((err: Error) => void) | null = null;
    let blockNextRead = false;
    let rejectNextRead = false;
    let accountsList = ['acc1'];
    let deferNotify = false;
    let releaseNotify!: () => void;
    let deferReceiptsRead = false;
    let releaseReceiptsRead!: () => void;
    let deferBurnerFetch = false;
    let releaseBurnerFetch!: () => void;
    let deferVerify = false;
    let releaseVerify!: () => void;
    let deferWalletCheckCall: number | null = null;
    let walletCheckCalls = 0;
    let releaseWalletCheck!: (v: boolean) => void;
    let deferInTurn = false;
    let releaseInTurn!: () => void;
    let deferConcurrentFetchCall = false;
    let stateFetchCount = 0;
    let releaseConcurrentFetch!: () => void;
    let deferReplaceReceipts = false;
    let releaseReplaceReceipts!: () => void;
    let deferPutStorageKey: string | null = null;
    let releasePutStorage!: () => void;

    const notify = jest.fn(async (): Promise<Record<string, number>> => {
      if (!accountsList.includes('acc1')) return {};
      if (deferNotify) {
        await new Promise<void>(resolve => {
          releaseNotify = resolve;
        });
      }
      return { 'rewards:tier-up:bronze': currentNowMs };
    });
    const putStorage = jest.fn(async (k: string, v: unknown) => {
      if (deferPutStorageKey === k) {
        await new Promise<void>(resolve => {
          releasePutStorage = resolve;
        });
      }
      storage.set(k, v);
    });
    const replaceSeasonReceipts = jest.fn(async (_s: string, rows: any[]) => {
      if (deferReplaceReceipts) {
        await new Promise<void>(resolve => {
          releaseReplaceReceipts = resolve;
        });
      }
      latestReceipts = rows;
    });
    const readPersistedSeasonReceipts = jest.fn(async () => {
      if (deferReceiptsRead) {
        await new Promise<void>(resolve => {
          releaseReceiptsRead = resolve;
        });
      }
      return latestReceipts;
    });
    const fetchBurnerFills = jest.fn(async () => {
      if (deferBurnerFetch) {
        await new Promise<void>(resolve => {
          releaseBurnerFetch = resolve;
        });
        return [
          {
            coin: 'ETH',
            px: '2000',
            sz: '1',
            side: 'B' as const,
            time: SEASON_1_START_MS + 9_000,
            oid: 12,
            tid: 12,
            fee: '1',
            hash: '0xstale',
            dir: 'Open Long',
            startPosition: '0',
            closedPnl: '0',
            crossed: true
          }
        ];
      }
      return [];
    });
    const verifyChainTxCommitted = jest.fn(async () => {
      if (deferVerify) {
        await new Promise<void>(resolve => {
          releaseVerify = resolve;
        });
      }
      return true;
    });
    const reportWasmVerified = jest.fn();
    const isWalletStored = jest.fn(async () => {
      walletCheckCalls += 1;
      if (deferWalletCheckCall === walletCheckCalls) {
        return await new Promise<boolean>(resolve => {
          releaseWalletCheck = resolve;
        });
      }
      return true;
    });
    const inTurn = jest.fn(async (_k: string, op: () => Promise<unknown>) => {
      if (deferInTurn) {
        await new Promise<void>(resolve => {
          releaseInTurn = resolve;
        });
      }
      return op();
    });
    const fetchStorage = jest.fn(async (k: string) => {
      if (k === REWARDS_STATE_STORAGE_KEY) {
        stateFetchCount += 1;
        if (deferConcurrentFetchCall && stateFetchCount >= 2) {
          await new Promise<void>(resolve => {
            releaseConcurrentFetch = resolve;
          });
        }
      }
      return storage.get(k) ?? null;
    });

    const engine = createRewardsEngine({
      now: () => currentNowMs,
      isMainnet: () => mainnetFlag,
      getAccounts: () => accountsList,
      getAccountMetas: () => accountsList.map(acc => ({ publicKey: acc, evmAddress: '0xevm1' })),
      getBridgeSnapshot: () => ({
        ...makeBridgeSnapshot(),
        config: {
          ...makeBridgeSnapshot().config,
          rewards: { enabled: rewardsEnabled }
        }
      }),
      readMidenEvents: async () => {
        if (!accountsList.includes('acc1')) return [];
        if (rejectNextRead) {
          return await new Promise<any[]>((_resolve, reject) => {
            rejectRead = reject;
          });
        }
        if (blockNextRead) {
          await new Promise<void>(resolve => {
            releaseRead = resolve;
          });
        }
        return [
          {
            kind: 'swap' as const,
            id: 'sw-fence-1',
            accountId: 'acc1',
            offeredFaucetId: '0xA',
            requestedFaucetId: '0xB',
            notionalUsd: 10_000,
            settledAt: SEASON_1_START_MS + 10_000,
            verifyTxIds: ['0x' + 'c'.repeat(64)]
          }
        ];
      },
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts,
      getSecondaryBurners: () =>
        accountsList.includes('acc1')
          ? [
              {
                venue: 'perps' as const,
                accountId: 'acc1',
                address: '0xburner1',
                apiUrl: 'https://api.example',
                activated: true,
                isTestnet: false,
                hasEvmKey: true,
                isActiveBurner: true
              }
            ]
          : [],
      fetchBurnerFills,
      canVerifyWasm: () => true,
      verifyChainTxCommitted,
      reportWasmVerified,
      fetchStorage,
      putStorage,
      inTurn: inTurn as any,
      isWalletStored,
      replaceSeasonReceipts,
      notify,
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });

    // 1. Mid-pass rewards.enabled -> false during Promise.all reads must stop before persisted receipt reads
    blockNextRead = true;
    const pDisable = engine.refresh();
    await new Promise(r => setTimeout(r, 10));
    rewardsEnabled = false;
    releaseRead();
    await pDisable;
    expect(readPersistedSeasonReceipts).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(replaceSeasonReceipts).not.toHaveBeenCalled();
    expect(putStorage).not.toHaveBeenCalled();
    expect(useRewardsStore.getState().state).toBeNull();

    // 2. Mid-pass mainnet -> testnet switch during readPersistedSeasonReceipts stops before secondary polling
    rewardsEnabled = true;
    mainnetFlag = true;
    blockNextRead = false;
    deferReceiptsRead = true;
    const pNetwork = engine.refresh();
    await new Promise(r => setTimeout(r, 10));
    mainnetFlag = false;
    releaseReceiptsRead();
    await pNetwork;
    expect(fetchBurnerFills).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(replaceSeasonReceipts).not.toHaveBeenCalled();
    expect(putStorage).not.toHaveBeenCalled();
    expect(useRewardsStore.getState().state).toBeNull();

    // 3. Mid-pass resetMemory() during pollSecondaryBurners stops before WASM chain verification
    mainnetFlag = true;
    deferReceiptsRead = false;
    deferBurnerFetch = true;
    const pReset = engine.refresh({ forceSecondaryPoll: true });
    await new Promise(r => setTimeout(r, 10));
    engine.resetMemory();
    accountsList = ['acc2'];
    releaseBurnerFetch();
    await pReset;
    expect(verifyChainTxCommitted).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(replaceSeasonReceipts).not.toHaveBeenCalled();
    expect(putStorage).not.toHaveBeenCalled();
    expect(useRewardsStore.getState().state).toBeNull();

    deferBurnerFetch = false;
    await engine.refresh();
    expect(replaceSeasonReceipts).not.toHaveBeenCalled();
    expect(putStorage).not.toHaveBeenCalled();
    expect(useRewardsStore.getState().receipts).toEqual([]);
    expect(useRewardsStore.getState().state?.totalPoints ?? 0).toBe(0);
    useRewardsStore.getState().resetMemory();
    notify.mockClear();
    inTurn.mockClear();
    accountsList = ['acc1'];

    // 4. Invalidation during verifyChainTxCommitted suppresses reportWasmVerified
    deferVerify = true;
    const pVerify = engine.refresh();
    await new Promise(r => setTimeout(r, 10));
    invalidateRewardsLifecycle();
    releaseVerify();
    await pVerify;
    expect(reportWasmVerified).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();

    // 5. Invalidation during pre-notify isWalletStored check stops before notify()
    deferVerify = false;
    walletCheckCalls = 0;
    deferWalletCheckCall = 1;
    const pWalletCheck = engine.refresh();
    await new Promise(r => setTimeout(r, 10));
    invalidateRewardsLifecycle();
    releaseWalletCheck(true);
    await pWalletCheck;
    expect(verifyChainTxCommitted).toHaveBeenCalledTimes(2);
    expect(notify).not.toHaveBeenCalled();

    // 6. Invalidation during deferred notify() cancels writes even after acquiring the turn
    deferWalletCheckCall = null;
    deferNotify = true;
    const pStoreResetDuringNotify = engine.refresh();
    await new Promise(r => setTimeout(r, 10));
    expect(notify).toHaveBeenCalledTimes(1);
    useRewardsStore.getState().resetMemory();
    releaseNotify();
    await pStoreResetDuringNotify;
    expect(inTurn).toHaveBeenCalledTimes(1);
    expect(replaceSeasonReceipts).not.toHaveBeenCalled();
    expect(putStorage).not.toHaveBeenCalled();
    expect(useRewardsStore.getState().state).toBeNull();

    // 7. Account switch while waiting to enter inTurn skips inside-inTurn wallet/storage work
    notify.mockClear();
    deferNotify = false;
    deferInTurn = true;
    walletCheckCalls = 0;
    const pInTurnLock = engine.refresh();
    await new Promise(r => setTimeout(r, 10));
    expect(walletCheckCalls).toBe(1);
    accountsList = ['acc2'];
    releaseInTurn();
    await pInTurnLock;
    expect(walletCheckCalls).toBe(1);
    expect(replaceSeasonReceipts).not.toHaveBeenCalled();
    expect(putStorage).not.toHaveBeenCalled();

    // 8. Account switch during concurrentRaw fetch inside inTurn stops before replaceSeasonReceipts
    accountsList = ['acc1'];
    deferInTurn = false;
    stateFetchCount = 0;
    deferConcurrentFetchCall = true;
    const pConcurrent = engine.refresh();
    await new Promise(r => setTimeout(r, 10));
    accountsList = ['acc2'];
    releaseConcurrentFetch();
    await pConcurrent;
    expect(replaceSeasonReceipts).not.toHaveBeenCalled();
    expect(putStorage).not.toHaveBeenCalled();

    // 9. Invalidation during replaceSeasonReceipts stops before putStorage writes
    accountsList = ['acc1'];
    deferConcurrentFetchCall = false;
    deferReplaceReceipts = true;
    const pReplace = engine.refresh();
    await new Promise(r => setTimeout(r, 10));
    invalidateRewardsLifecycle();
    releaseReplaceReceipts();
    await pReplace;
    expect(putStorage).not.toHaveBeenCalled();

    // 10. Invalidation during the archive write prevents advancing the active season
    deferReplaceReceipts = false;
    storage.set(REWARDS_STATE_STORAGE_KEY, {
      version: 1,
      seasonId: 'season-1',
      seasonNumber: 1,
      totalPoints: 200,
      tierId: 'starter'
    });
    currentNowMs = SEASON_1_START_MS + SEASON_DURATION_MS + 60_000;
    putStorage.mockClear();
    deferPutStorageKey = REWARDS_ARCHIVES_STORAGE_KEY;
    const pPut = engine.refresh();
    await new Promise(r => setTimeout(r, 10));
    expect(putStorage).toHaveBeenCalledWith(REWARDS_ARCHIVES_STORAGE_KEY, expect.anything());
    invalidateRewardsLifecycle();
    releasePutStorage();
    await pPut;
    expect(putStorage).not.toHaveBeenCalledWith(REWARDS_STATE_STORAGE_KEY, expect.anything());
    expect(useRewardsStore.getState().state).toBeNull();

    // 11. Failure thrown after resetMemory() (while engine not stopped) does not pollute lastError
    currentNowMs = SEASON_1_START_MS + 60_000;
    deferPutStorageKey = null;
    rejectNextRead = true;
    const pErr = engine.refresh();
    await new Promise(r => setTimeout(r, 10));
    engine.resetMemory();
    rejectRead!(new Error('stale pass failure'));
    await pErr;
    expect(useRewardsStore.getState().lastError).toBeNull();

    // Clean pass afterwards works normally
    rejectNextRead = false;
    storage.clear();
    latestReceipts = [];
    await engine.refresh();
    expect(latestReceipts.length).toBeGreaterThan(0);
    expect(useRewardsStore.getState().state?.totalPoints).toBeGreaterThan(0);
    engine.stop();
  });

  it('rechecks eligibility and lifecycle inside the claim storage turn before writing', async () => {
    const prevState = {
      version: 1,
      seasonId: 'season-1',
      claimedQuestKeys: {}
    };
    const quest = {
      id: 'pioneer-first-swap',
      category: 'pioneer' as const,
      periodKey: 'season-1',
      titleKey: 't',
      descriptionKey: 'd',
      points: 100,
      current: 1,
      target: 1,
      completed: true,
      claimed: false,
      actionTarget: 'swap' as const,
      actionRoute: '/swap'
    };

    const notify = jest.fn(async () => ({}));
    async function claimWhile(
      mutate: (flags: { mainnet: boolean; enabled: boolean }) => void,
      cold = false,
      failWrite = false
    ) {
      const flags = { mainnet: true, enabled: true };
      let enterTurn!: () => void;
      const entered = new Promise<void>(resolve => {
        enterTurn = resolve;
      });
      let release = (): void => undefined;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const putStorage = jest.fn(async () => {
        if (failWrite) throw new Error('state write failed');
      });
      const engine = createRewardsEngine({
        now: () => SEASON_1_START_MS + 80_000,
        isMainnet: () => flags.mainnet,
        getAccounts: () => ['acc1'],
        getAccountMetas: () => [{ publicKey: 'acc1' }],
        getExposureFlags: () => ({ hasPerpsExposure: false, hasPredictionsExposure: false }),
        getBridgeSnapshot: () => {
          const snapshot = makeClaimBridgeSnapshot();
          snapshot.config.rewards = { enabled: flags.enabled };
          return snapshot;
        },
        readMidenEvents: async () => [
          { ...claimSwap(SEASON_1_START_MS + 79_000), notionalUsd: 1_700 },
          {
            ...claimSwap(SEASON_1_START_MS + 78_000),
            id: 'claim-swap-two',
            notionalUsd: 1_000,
            verifyTxIds: [`0x${'b'.repeat(64)}`]
          }
        ],
        readPendingActivity: async () => [],
        readPersistedSeasonReceipts: async () => [],
        getSecondaryBurners: () => [],
        fetchBurnerFills: async () => [],
        canVerifyWasm: () => true,
        verifyChainTxCommitted: async () => true,
        reportWasmVerified: jest.fn(),
        fetchStorage: async key => {
          if (key === REWARDS_PREFS_STORAGE_KEY) return { notificationsEnabled: true };
          return key === REWARDS_STATE_STORAGE_KEY && !cold ? prevState : null;
        },
        putStorage,
        inTurn: async (_name, op) => {
          enterTurn();
          await gate;
          return op();
        },
        isWalletStored: async () => true,
        replaceSeasonReceipts: async () => {},
        notify,
        randomJitterMs: () => 0,
        waitMs: async () => {}
      });
      useRewardsStore.setState({ quests: cold ? [] : [quest] });
      const claim = engine.claimQuest('pioneer-first-swap');
      await entered;
      mutate(flags);
      release();
      const wrote = await claim;
      engine.stop();
      return { wrote, writes: putStorage.mock.calls };
    }

    await expect(claimWhile(() => undefined)).resolves.toEqual({
      wrote: true,
      writes: expect.arrayContaining([
        [
          REWARDS_STATE_STORAGE_KEY,
          expect.objectContaining({
            questPoints: 100,
            tierId: 'bronze',
            claimedQuestKeys: expect.objectContaining({
              'season-1:pioneer-first-swap': SEASON_1_START_MS + 80_000
            })
          })
        ]
      ])
    });
    await expect(claimWhile(() => undefined, true)).resolves.toMatchObject({ wrote: true });
    notify.mockClear();
    await expect(claimWhile(() => undefined, false, true)).resolves.toMatchObject({ wrote: false });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith([], SEASON_1_START_MS + 80_000);
    const blocked = { wrote: false, writes: [] };
    await expect(
      claimWhile(flags => {
        flags.mainnet = false;
      })
    ).resolves.toEqual(blocked);
    await expect(
      claimWhile(flags => {
        flags.enabled = false;
      })
    ).resolves.toEqual(blocked);
    await expect(
      claimWhile(() => {
        invalidateRewardsLifecycle();
      })
    ).resolves.toEqual(blocked);
  });

  it.each([
    {
      name: 'season rollover before the turn',
      boundary: SEASON_1_START_MS + SEASON_DURATION_MS,
      weekly: false,
      holdAt: 'turn'
    },
    { name: 'ISO week rollover before the turn', boundary: Date.UTC(2026, 9, 5), weekly: true, holdAt: 'turn' },
    {
      name: 'season rollover during notification dispatch',
      boundary: SEASON_1_START_MS + SEASON_DURATION_MS,
      weekly: false,
      holdAt: 'notify'
    },
    {
      name: 'ISO week rollover during notification dispatch',
      boundary: Date.UTC(2026, 9, 5),
      weekly: true,
      holdAt: 'notify'
    },
    {
      name: 'ISO week rollover during receipt replacement',
      boundary: Date.UTC(2026, 9, 5),
      weekly: true,
      holdAt: 'receipts'
    },
    {
      name: 'season rollover during receipt replacement',
      boundary: SEASON_1_START_MS + SEASON_DURATION_MS,
      weekly: false,
      holdAt: 'receipts'
    },
    {
      name: 'a failed season-state write',
      boundary: SEASON_1_START_MS + SEASON_DURATION_MS,
      weekly: false,
      holdAt: 'failed-state'
    }
  ])('rejects a claim queued across $name without recording the key', async ({ boundary, weekly, holdAt }) => {
    let now = boundary - 1;
    let enterTurn!: () => void;
    const entered = new Promise<void>(resolve => {
      enterTurn = resolve;
    });
    let releaseTurn!: () => void;
    const released = new Promise<void>(resolve => {
      releaseTurn = resolve;
    });
    const hold = async () => {
      enterTurn();
      await released;
    };
    const prevState = { version: 1, seasonId: 'season-1', highWaterNowMs: now, claimedQuestKeys: {} };
    const storage = new Map<string, unknown>([[REWARDS_STATE_STORAGE_KEY, prevState]]);
    const receipts = new Map<string, IRewardsReceipt[]>();
    const putStorage = jest.fn(async (key: string, value: unknown) => {
      if (holdAt === 'failed-state' && key === REWARDS_STATE_STORAGE_KEY) throw new Error('state unavailable');
      storage.set(key, value);
    });
    const engine = createRewardsEngine({
      now: () => now,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1' }],
      getExposureFlags: () => ({ hasPerpsExposure: false, hasPredictionsExposure: false }),
      getBridgeSnapshot: makeClaimBridgeSnapshot,
      readMidenEvents: async () => [claimSwap(boundary - 2)],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async seasonId => receipts.get(seasonId) ?? [],
      getSecondaryBurners: () => [],
      canVerifyWasm: () => true,
      verifyChainTxCommitted: async () => true,
      fetchStorage: async key => storage.get(key) ?? null,
      putStorage,
      inTurn: async (_key, op) => {
        if (holdAt === 'turn') await hold();
        return op();
      },
      isWalletStored: async () => true,
      replaceSeasonReceipts: async (seasonId, rows) => {
        if (holdAt === 'receipts' || holdAt === 'failed-state') await hold();
        receipts.set(seasonId, rows);
      },
      notify: async () => {
        if (holdAt === 'notify') await hold();
        return {};
      }
    });
    const questId = weekly ? 'wk-swap-25' : 'pioneer-first-swap';
    const periodKey = weekly ? `season-1:${getIsoWeekInfo(now).weekKey}` : 'season-1';
    useRewardsStore.setState({
      quests: [
        {
          id: questId,
          category: weekly ? 'weekly' : 'pioneer',
          periodKey,
          titleKey: 't',
          descriptionKey: 'd',
          points: 100,
          current: 1,
          target: 1,
          completed: true,
          claimed: false,
          actionTarget: 'swap',
          actionRoute: '/swap'
        }
      ]
    });

    try {
      const claim = engine.claimQuest(`${periodKey}:${questId}`);
      await entered;
      if (holdAt !== 'failed-state') now = boundary;
      releaseTurn();
      expect(await claim).toBe(false);
      const storedState = storage.get(REWARDS_STATE_STORAGE_KEY) as { claimedQuestKeys: Record<string, number> };
      expect(storedState.claimedQuestKeys[`${periodKey}:${questId}`]).toBeUndefined();
      const oldReceiptPoints = receipts.get('season-1')?.reduce((sum, row) => sum + row.creditedPoints, 0) ?? 0;
      const archivePoints = (storage.get(REWARDS_ARCHIVES_STORAGE_KEY) as { volumePoints: number }[] | undefined)?.[0]
        ?.volumePoints;
      expect(archivePoints).toBe(holdAt === 'receipts' && !weekly ? oldReceiptPoints : undefined);
      expect(oldReceiptPoints).toBe(holdAt === 'failed-state' ? 0 : 25);
    } finally {
      releaseTurn();
      engine.stop();
    }
  });

  it.each([
    { name: 'replays a valid seasonal streak claim after an earlier shield grant', claimedDay: 35, verified: true },
    { name: 'allows retrying a premature seasonal streak claim after it qualifies', claimedDay: 2, verified: false }
  ])('$name', async ({ claimedDay, verified }) => {
    const day = 86_400_000;
    const savedClaimAt = SEASON_1_START_MS + claimedDay * day;
    const now = SEASON_1_START_MS + 35 * day + 1_000;
    const streakKey = 'season-1:seasonal-streak';
    const storage = new Map<string, unknown>([
      [
        REWARDS_STATE_STORAGE_KEY,
        {
          version: 1,
          seasonId: 'season-1',
          claimedQuestKeys: {
            'season-1:pioneer-first-swap': SEASON_1_START_MS + day,
            [streakKey]: savedClaimAt
          }
        }
      ]
    ]);
    const events = [0, 0, 4, 18, 25, 33].map((offset, index) => ({
      ...claimSwap(SEASON_1_START_MS + offset * day + index + 1),
      id: `streak-swap-${index}`,
      verifyTxIds: [`0x${String(index + 1).repeat(64)}`],
      notionalUsd: index === 0 ? 1_700 : index === 1 ? 1_000 : 50
    }));
    const deps: Partial<Parameters<typeof createRewardsEngine>[0]> = {
      now: () => now,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1' }],
      getExposureFlags: () => ({ hasPerpsExposure: false, hasPredictionsExposure: false }),
      getBridgeSnapshot: makeClaimBridgeSnapshot,
      readMidenEvents: async () => events,
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [],
      getSecondaryBurners: () => [],
      canVerifyWasm: () => true,
      verifyChainTxCommitted: async () => true,
      fetchStorage: async key => storage.get(key) ?? null,
      putStorage: async (key, value) => {
        storage.set(key, value);
      },
      inTurn: async (_key, op) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: async () => {},
      notify: async () => ({})
    };
    const engine = createRewardsEngine(deps);
    await engine.refresh();
    expect(useRewardsStore.getState().quests.find(quest => quest.id === 'seasonal-streak')).toMatchObject({
      claimed: verified,
      completed: true
    });
    expect(storage.get(REWARDS_STATE_STORAGE_KEY)).toMatchObject({
      questPoints: verified ? 400 : 100,
      claimedQuestKeys: { [streakKey]: savedClaimAt }
    });
    expect(await engine.claimQuest(streakKey)).toBe(!verified);
    expect(storage.get(REWARDS_STATE_STORAGE_KEY)).toMatchObject({
      questPoints: 400,
      claimedQuestKeys: { [streakKey]: verified ? savedClaimAt : now }
    });
    await engine.refresh();
    expect(useRewardsStore.getState().quests.find(quest => quest.id === 'seasonal-streak')?.claimed).toBe(true);
    expect(storage.get(REWARDS_STATE_STORAGE_KEY)).toMatchObject({ questPoints: 400 });
    engine.stop();
  });

  it('reports settlement evidence and rejects stopped, ineligible, or incomplete snapshots', () => {
    const engine = createRewardsEngine({
      now: () => SEASON_1_START_MS + 10_000,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1', evmAddress: '0xevm' }],
      getExposureFlags: () => ({ hasPerpsExposure: false, hasPredictionsExposure: true }),
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => [],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [],
      getSecondaryBurners: () => [],
      fetchBurnerFills: async () => [],
      canVerifyWasm: () => false,
      verifyChainTxCommitted: async () => null,
      reportWasmVerified: jest.fn(),
      fetchStorage: async () => null,
      putStorage: async () => {},
      inTurn: async (_n, op) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: async () => {},
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });
    const holding = {
      outcomeId: 3,
      side: 0 as const,
      encoding: 30,
      balanceCoin: '+30',
      coin: '#30',
      assetId: 30,
      shares: '4',
      holdShares: '0',
      availableShares: '4',
      markPx: '1',
      marketValueUsd: '4'
    };
    const settled = {
      outcomeId: 3,
      settledPxBySide: ['1', '0'] as [string, string],
      settleFractionSide0: 1,
      winningSide: 0 as const,
      settledAt: SEASON_1_START_MS + 1_000
    };
    const incomplete = engine.ingestPredictionsSnapshot({
      accountId: 'acc1',
      burnerAddress: '0xlocal',
      fills: [],
      holdings: [holding],
      settledOutcomes: { 3: settled },
      isTestnet: false
    });
    expect(incomplete.accepted).toBe(false);
    expect(incomplete.settlementCandidates).toEqual([{ outcomeId: 3, side: 0, sufficientEvidence: false }]);

    const local = engine.ingestPredictionsSnapshot({
      accountId: 'acc1',
      burnerAddress: '0xlocal',
      fills: [],
      holdings: [{ ...holding, entryNtlUsd: '4', settled }],
      settledOutcomes: {},
      isTestnet: false
    });
    expect(local.accepted).toBe(true);
    expect(local.settlementCandidates).toEqual([{ outcomeId: 3, side: 0, sufficientEvidence: true }]);

    const olderFill = {
      coin: '#30',
      px: '0.5',
      sz: '4',
      side: 'B' as const,
      time: SEASON_1_START_MS + 500,
      hash: '0xhistorical',
      tid: 5,
      oid: 6,
      fee: '0',
      feeToken: 'USDC',
      startPosition: '0',
      dir: 'Open Long',
      closedPnl: '0',
      crossed: true
    };
    const perpsFill = { ...olderFill, coin: 'BTC', time: olderFill.time + 1, tid: 7, oid: 8 };
    const perps = engine.ingestPerpsSnapshot({
      accountId: 'acc1',
      burnerAddress: '0xlocal',
      fills: [olderFill, perpsFill],
      isTestnet: false
    });
    expect(perps.acceptedFillPairs).toContainEqual({ tid: perpsFill.tid, oid: perpsFill.oid });
    expect(perps.unacceptedFillPairs).toEqual([]);

    const historical = engine.ingestPredictionsSnapshot({
      accountId: 'acc1',
      burnerAddress: '0xlocal',
      fills: [],
      basisFills: [olderFill],
      holdings: [holding],
      settledOutcomes: { 3: { ...settled, settledAt: undefined } },
      isTestnet: false
    });
    expect(historical.acceptedFillPairs).toEqual([]);
    expect(historical.settlementCandidates).toEqual([{ outcomeId: 3, side: 0, sufficientEvidence: true }]);

    expect(
      engine.ingestPerpsSnapshot({ accountId: 'acc1', burnerAddress: '0x1', fills: [], isTestnet: true }).accepted
    ).toBe(false);

    engine.stop();
    expect(
      engine.ingestPredictionsSnapshot({
        accountId: 'acc1',
        burnerAddress: '0xlocal',
        fills: [],
        holdings: [{ ...holding, entryNtlUsd: '4', settled }],
        isTestnet: false
      }).accepted
    ).toBe(false);
  });

  it('keeps an inclusive venue cursor and credits each shared-timestamp tid/oid once', async () => {
    const storage = new Map<string, unknown>();
    let latestReceipts: IRewardsReceipt[] = [];
    const at = SEASON_1_START_MS + 8_000;
    const fill = (tid: number, oid: number, sz = '1') => ({
      coin: 'ETH',
      px: '100',
      sz,
      side: 'B' as const,
      time: at,
      oid,
      fee: '0.01',
      tid,
      hash: `0xh${tid}`,
      dir: 'Open Long',
      startPosition: '0',
      closedPnl: '0',
      crossed: true
    });
    let round = 0;
    const starts: number[] = [];
    let apiUrl = 'https://api.hl';
    const fetchBurnerFills = jest.fn(async (_venue: string, url: string, _addr: string, startMs: number) => {
      starts.push(startMs);
      if (url !== 'https://api.hl') return [fill(7, 70)];
      round += 1;
      if (round === 1) return [fill(1, 11)];
      if (round === 2) return [fill(1, 11), fill(2, 22)];
      return [fill(1, 11), fill(2, 22), fill(3, 33, '0')];
    });
    const engine = createRewardsEngine({
      now: () => SEASON_1_START_MS + 90_000,
      isMainnet: () => true,
      getAccounts: () => ['acc1'],
      getAccountMetas: () => [{ publicKey: 'acc1', evmAddress: '0xevm' }],
      getExposureFlags: () => ({ hasPerpsExposure: true, hasPredictionsExposure: false }),
      getBridgeSnapshot: () => makeBridgeSnapshot(),
      readMidenEvents: async () => [],
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => latestReceipts,
      getSecondaryBurners: () => [
        {
          venue: 'perps',
          accountId: 'acc1',
          address: '0xcursor',
          apiUrl,
          activated: true,
          isTestnet: false,
          hasEvmKey: true,
          isActiveBurner: false
        }
      ],
      fetchBurnerFills,
      canVerifyWasm: () => false,
      verifyChainTxCommitted: async () => null,
      reportWasmVerified: jest.fn(),
      fetchStorage: async key => storage.get(key) ?? null,
      putStorage: async (key, value) => {
        storage.set(key, value);
      },
      inTurn: async (_name, op) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: async (_season, receipts) => {
        latestReceipts = receipts;
      },
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    });
    const key = rewardsCursorStorageKey('perps', 'acc1', '0xcursor', 'https://api.hl');
    const saved = () =>
      (
        storage.get(REWARDS_CURSORS_STORAGE_KEY) as Record<
          string,
          { lastFillTimeMs: number; acceptedPairs?: { tid: number; oid: number }[] }
        >
      )[key];

    await engine.refresh({ forceSecondaryPoll: true });
    expect(starts[0]).toBe(SEASON_1_START_MS);
    expect(saved()?.lastFillTimeMs).toBe(at);
    expect(saved()?.acceptedPairs).toEqual([{ tid: 1, oid: 11 }]);

    await engine.refresh({ forceSecondaryPoll: true });
    expect(starts[1]).toBe(at);
    expect(saved()?.acceptedPairs).toEqual([
      { tid: 1, oid: 11 },
      { tid: 2, oid: 22 }
    ]);
    expect(saved()!.acceptedPairs!.length).toBeLessThanOrEqual(HYPERLIQUID_FILL_PAGE_LIMIT);
    expect(latestReceipts.filter(receipt => receipt.id.includes('0xh1') || receipt.id.includes('0xh2'))).toHaveLength(
      2
    );

    await engine.refresh({ forceSecondaryPoll: true });
    expect(starts[2]).toBe(at);
    expect(saved()?.lastFillTimeMs).toBe(at);
    expect(saved()?.acceptedPairs?.some(pair => pair.tid === 3)).toBe(false);

    apiUrl = 'https://api.other';
    await engine.refresh({ forceSecondaryPoll: true });
    expect(fetchBurnerFills).toHaveBeenCalledWith('perps', 'https://api.other', '0xcursor', SEASON_1_START_MS);
    expect(saved()?.lastFillTimeMs).toBe(at);
    engine.stop();
  });

  it('caps retained accepted pairs at the venue page and does not advance an empty batch', () => {
    const time = 50_000;
    const fills = Array.from({ length: HYPERLIQUID_FILL_PAGE_LIMIT + 1 }, (_, index) => ({
      coin: 'ETH',
      px: '1',
      sz: '1',
      side: 'B' as const,
      time,
      oid: index + 1,
      fee: '0',
      tid: index + 1,
      hash: `0x${index}`,
      dir: '',
      startPosition: '0',
      closedPnl: '0',
      crossed: true
    }));
    const accepted = new Set(fills.slice(0, HYPERLIQUID_FILL_PAGE_LIMIT).map(fill => `${fill.tid}:${fill.oid}`));
    const cursor = advanceRewardsReplayCursor(undefined, fills, accepted);
    expect(cursor?.timeMs).toBe(time);
    expect(cursor?.acceptedPairs).toHaveLength(HYPERLIQUID_FILL_PAGE_LIMIT);
    expect(advanceRewardsReplayCursor(cursor, [], new Set())).toEqual(cursor);
  });
});
