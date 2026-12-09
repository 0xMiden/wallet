import { BADGE_STORAGE_KEY } from 'lib/badges/types';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { encodeOutcome, outcomeCoin } from 'lib/predictions/venues/hyperliquid-hip4/encoding';

import { createRewardsEngine } from './engine';
import { SEASON_1_START_MS, SEASON_DURATION_MS } from './seasons';
import { useRewardsStore } from './store';
import { REWARDS_ARCHIVES_STORAGE_KEY, REWARDS_CURSORS_STORAGE_KEY, REWARDS_STATE_STORAGE_KEY } from './types';

jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getActiveOverride: jest.fn(() => null),
  getEffectiveNetworkName: jest.fn(() => 'mainnet'),
  hasCustomEndpointOverride: jest.fn(() => false)
}));
jest.mock('lib/feature-flags', () => ({
  isSwapEnabled: jest.fn(() => true)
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

describe('rewards/engine', () => {
  beforeEach(() => {
    useRewardsStore.getState().resetMemory();
  });

  it('ingests active fills, polls only activated+EVM secondary burners sequentially with cursor pagination, and persists state + quests', async () => {
    const storage = new Map<string, unknown>([[BADGE_STORAGE_KEY, ['first-swap', 'miniapp-explorer']]]);
    const replaceReceipts = jest.fn(async () => {});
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
      readPersistedSeasonReceipts: async () => [],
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
          dailyUsage: {},
          legacyCreditGranted: false,
          legacyBadgesCredited: [],
          pendingCount: 0,
          updatedAt: SEASON_1_START_MS + 1000
        }
      ]
    ]);
    const replaceReceipts = jest.fn(async () => {});
    const putStorage = jest.fn(async (k: string, v: unknown) => {
      storage.set(k, v);
    });
    let walletPresent = true;

    const engine = createRewardsEngine({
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
    });

    await engine.refresh();
    // Season 1 archived cleanly and Season 2 receives Bronze carryover grace!
    const archives = storage.get(REWARDS_ARCHIVES_STORAGE_KEY) as any[];
    expect(archives).toHaveLength(1);
    expect(archives[0]?.seasonId).toBe('season-1');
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
    let latestReceipts: any[] = [];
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
      replaceSeasonReceipts: async (_s: string, r: any[]) => {
        latestReceipts = r;
      },
      notify: async () => ({}),
      randomJitterMs: () => 0,
      waitMs: async () => {}
    };

    const e1 = createRewardsEngine(deps);
    e1.ingestPerpsSnapshot({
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
    });
    await e1.refresh();
    expect(reportWasmVerified).not.toHaveBeenCalled();
    expect(latestReceipts.some(r => r.vertical === 'perps')).toBe(true);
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
        return [];
      },
      readPendingActivity: async () => [],
      readPersistedSeasonReceipts: async () => [],
      getSecondaryBurners: () => [],
      fetchBurnerFills: async () => [],
      canVerifyWasm: () => true,
      verifyChainTxCommitted: async () => true,
      reportWasmVerified: jest.fn(),
      fetchStorage: async k => storage.get(k) ?? null,
      putStorage: async (k, v) => {
        storage.set(k, v);
      },
      inTurn: async (_k, op) => op(),
      isWalletStored: async () => true,
      replaceSeasonReceipts: async () => {},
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
    expect(claimResolved).toBe(false);

    releaseSlowRead();
    await inflightRefresh;
    const ok = await claimPromise;
    expect(ok).toBe(true);
    expect(useRewardsStore.getState().state?.questPoints).toBe(100);
    expect(useRewardsStore.getState().state?.totalPoints).toBeGreaterThan(initialPts);
    engine.stop();
  });
});
