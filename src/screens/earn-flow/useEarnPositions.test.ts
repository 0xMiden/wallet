import React from 'react';

import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

import { PageActiveContext } from 'app/layouts/page-active';
import type { EarnPositionsResult, EarnVaultInfo } from 'lib/epoch';
import { fetchEarnPositions, POSITIONS_PAGE_LIMIT, positionsBudgetDelayMs } from 'lib/epoch';
import { ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import { fetchFromStorage } from 'lib/miden/front/storage';
import * as Repo from 'lib/miden/repo';
import { clearStorage } from 'lib/miden/reset';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import type { Probe } from 'lib/remote-config/derive';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { BridgeConfig, EarnVaultConfig } from 'lib/remote-config/schema';
import { bridgeConfigBaseUrl } from 'lib/remote-config/source';
import { annotateUiProducer } from 'lib/telemetry/ui-producer-diagnostics';

import { EARN_POSITIONS_STORAGE_PREFIX, earnItemLoadState, useEarnPositions } from './useEarnPositions';

const mockAccount: { publicKey: string; evmAddress?: string } = {
  publicKey: 'miden-account',
  evmAddress: '0xABCDEF'
};
const mockUseRetryableSWR = jest.fn();
const mockEarnDepositRows: Array<{
  id?: string;
  type: string;
  accountId: string;
  initiatedAt: number;
  restoredFromBackup?: boolean;
  extraInputs: {
    protocol?: string;
    evmRecipient?: string;
    marketUid?: string;
    epochStatus?: string;
    phase?: string;
  };
}> = [];

const mockClearPortfolioObservations = jest.fn(async () => {});
let mockRepoTransactionsOverride: typeof Repo.transactions | undefined;
const defaultMockTransactions = {
  where: jest.fn((_index: string) => ({
    anyOf: (...types: string[]) => ({
      filter: (predicate: (row: (typeof mockEarnDepositRows)[number]) => boolean) => ({
        toArray: async () => mockEarnDepositRows.filter(row => types.includes(row.type) && predicate(row))
      }),
      toArray: async () => mockEarnDepositRows.filter(row => types.includes(row.type))
    }),
    equals: (type: string) => ({
      filter: (predicate: (row: (typeof mockEarnDepositRows)[number]) => boolean) => ({
        toArray: async () => mockEarnDepositRows.filter(row => row.type === type && predicate(row))
      }),
      toArray: async () => mockEarnDepositRows.filter(row => row.type === type)
    })
  })),
  filter: (predicate: (row: (typeof mockEarnDepositRows)[number]) => boolean) => ({
    toArray: async () => mockEarnDepositRows.filter(predicate)
  })
};
jest.mock('lib/miden/repo', () => ({
  portfolioObservations: { clear: () => mockClearPortfolioObservations() },
  positionEvents: { clear: async () => undefined },
  perpsTransfers: { clear: async () => undefined },
  predictionsTransfers: { clear: async () => undefined },
  get transactions() {
    return mockRepoTransactionsOverride ?? defaultMockTransactions;
  }
}));

// A live query that runs once on subscribe and again on each `emitDbChange`, as Dexie runs one again after a write.
const mockLiveQueries = new Set<() => Promise<void>>();
let useActualLiveQuery = false;
let actualLiveQueryDeliveries = 0;
jest.mock('lib/dexie-live-query', () => ({
  subscribeToLiveQuery: <T>(
    query: () => T | Promise<T>,
    observer: { next: (value: T) => void; error?: (err: unknown) => void }
  ) => {
    if (useActualLiveQuery) {
      return jest
        .requireActual<typeof import('lib/dexie-live-query')>('lib/dexie-live-query')
        .subscribeToLiveQuery(query, {
          next: value => {
            actualLiveQueryDeliveries += 1;
            observer.next(value);
          },
          error: observer.error ?? (() => undefined)
        });
    }
    let active = true;
    const run = async () => {
      const value = await query();
      if (active) observer.next(value);
    };
    mockLiveQueries.add(run);
    run();
    return () => {
      active = false;
      mockLiveQueries.delete(run);
    };
  }
}));
const emitDbChange = async () => {
  await Promise.all([...mockLiveQueries].map(run => run()));
};

jest.mock('lib/miden/front', () => ({
  useAccount: () => mockAccount
}));

// The desktop store: localStorage, which a wallet reset wipes in this realm.
jest.mock('lib/platform', () => ({
  ...jest.requireActual<typeof import('lib/platform')>('lib/platform'),
  isMobile: () => false,
  isDesktop: () => true,
  isExtension: () => false
}));

// A wallet reset rediscovers the native asset over RPC.
jest.mock('lib/miden-chain/native-asset', () => ({
  resetNativeAssetCache: jest.fn(async () => {}),
  primeNativeAssetId: jest.fn()
}));

jest.mock('lib/epoch', () => {
  const positions = jest.requireActual<typeof import('lib/epoch/positions')>('lib/epoch/positions');
  const budget = jest.requireActual<typeof import('lib/epoch/positions-budget')>('lib/epoch/positions-budget');
  const pools = jest.requireActual<typeof import('lib/epoch/pools-read')>('lib/epoch/pools-read');
  return {
    carryForward: positions.carryForward,
    positionsBudgetDelayMs: jest.fn((_count: number, _limit?: number) => 0),
    POSITIONS_PAGE_LIMIT: budget.POSITIONS_PAGE_LIMIT,
    EARN_LENDER_FAMILY_NAMES: pools.EARN_LENDER_FAMILY_NAMES,
    earnLenderFamily: pools.earnLenderFamily,
    earnVaultTakesDeposits: pools.earnVaultTakesDeposits,
    fetchEarnPositions: jest.fn()
  };
});

jest.mock('lib/swr', () => ({
  useRetryableSWR: (...args: unknown[]) => mockUseRetryableSWR(...args)
}));

// The realm's getters find both values, so only a hook that names what its own snapshot lacks reports an error.
jest.mock('lib/remote-config/values', () => {
  const actual = jest.requireActual<typeof import('lib/remote-config/values')>('lib/remote-config/values');
  return {
    ...actual,
    getEpochPositionsUrl: () => 'https://positions.test',
    getEarnMarket: () => ({
      marketUid: 'DUMMY_LENDING:11155111:0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69',
      protocolHash: '0x7a2ccf6fa10307c054284131a341a8d8cbd10ec7d3cc469fbf369c40fd86d0f9',
      underlying: '0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefd69',
      chainId: 11155111
    })
  };
});

const POSITIONS_URL = 'https://positions.test';
const MARKET_UID = 'DUMMY_LENDING:11155111:0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69';
// The document's entry for the market of the fixtures below.
const LISTING: EarnVaultConfig = {
  id: 'dummy-lending-sepolia-usdc',
  marketUid: 'dummy_lending:11155111:0xasset',
  name: 'Dummy Lending USDC',
  protocol: 'dummy-lending',
  depositsEnabled: true
};

// The catalogue's vault of the same market as the position.
const vault: EarnVaultInfo = {
  marketUid: 'DUMMY_LENDING:11155111:0xasset',
  lenderKey: 'DUMMY_LENDING',
  lenderFamily: 'DUMMY_LENDING',
  lenderName: 'Dummy Lending',
  marketName: 'Dummy Lending',
  logoUri: '',
  chainId: '11155111',
  underlying: { address: '0xasset', symbol: 'USDC', decimals: 6 },
  depositApr: 5,
  aprTotal: 5,
  canOpen: true,
  listing: LISTING
};

const SEPOLIA_ROUTE: BridgeConfig['supportedEvmChains'] = {
  sepolia: {
    chainId: 11155111,
    bridges: {
      epoch: {
        depositEnabled: true,
        withdrawalEnabled: true,
        tokens: { USDC: { contractAddress: '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69', outputs: [] } }
      }
    }
  }
};
const READY_CONFIG: BridgeConfig = {
  network: 'testnet',
  version: 1,
  'bridge-providers': { epoch: { positionsUrl: POSITIONS_URL }, agglayer: {}, usdcx: {} },
  supportedEvmChains: SEPOLIA_ROUTE,
  features: { earn: true, nearIntents: false },
  earn: { vaults: [LISTING] }
};
const READY: BridgeConfigSnapshot = {
  network: 'testnet',
  status: 'ready',
  config: READY_CONFIG,
  derived: {
    network: 'testnet',
    version: 1,
    derivedAt: 0,
    chains: {},
    agglayer: { indexer: { state: 'skipped' } },
    epoch: {
      allocator: { state: 'skipped' },
      allocatorAccount: { state: 'skipped' },
      midenUsdcFaucet: { state: 'skipped' },
      market: {
        state: 'ok',
        value: {
          marketUid: MARKET_UID,
          protocolHash: '0x7a2ccf6fa10307c054284131a341a8d8cbd10ec7d3cc469fbf369c40fd86d0f9',
          underlying: '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69',
          chainId: 11155111
        }
      },
      vaults: { state: 'ok', value: [vault] }
    }
  },
  lastFetch: null
};
const LOADING: BridgeConfigSnapshot = {
  network: 'testnet',
  status: 'loading',
  config: null,
  derived: null,
  lastFetch: null
};
/** READY, with the derivation's vault catalogue answered as `vaults`. */
function withCatalog(vaults: Probe<EarnVaultInfo[]>): BridgeConfigSnapshot {
  if (!READY.derived) throw new Error('READY carries a derivation');
  return { ...READY, derived: { ...READY.derived, epoch: { ...READY.derived.epoch, vaults } } };
}
/** READY, with the Earn market read answered as `market`. */
function withMarketRead(market: NonNullable<BridgeConfigSnapshot['derived']>['epoch']['market']): BridgeConfigSnapshot {
  if (!READY.derived) throw new Error('READY carries a derivation');
  return { ...READY, derived: { ...READY.derived, epoch: { ...READY.derived.epoch, market } } };
}
let mockConfigSnapshot = READY;
const mockConfigListeners = new Set<() => void>();
const publishConfig = (next: BridgeConfigSnapshot) => {
  mockConfigSnapshot = next;
  mockConfigListeners.forEach(listener => listener());
};
jest.mock('lib/remote-config/use-feature-availability', () => {
  const { useSyncExternalStore } = jest.requireActual<typeof import('react')>('react');
  const subscribe = (listener: () => void) => {
    mockConfigListeners.add(listener);
    return () => {
      mockConfigListeners.delete(listener);
    };
  };
  return { useBridgeConfigSnapshot: () => useSyncExternalStore(subscribe, () => mockConfigSnapshot) };
});

const position = {
  owner: '0xabcdef',
  marketUid: 'DUMMY_LENDING:11155111:0xasset',
  lenderKey: 'DUMMY_LENDING',
  lenderName: 'Dummy Lending',
  chainId: '11155111',
  deposits: '10',
  withdrawable: '9.5',
  depositsUSD: 10,
  depositApr: 5,
  symbol: 'USDC',
  underlyingAddress: '0xasset',
  decimals: 6,
  priceUsd: 1
};

// No type: the hook no longer reads a result's `vaults`, and the empty list here only keeps it assignable while
// `fetchEarnPositions` still returns the field.
const liveResult = {
  positions: [position],
  vaults: [],
  totalDepositsUSD: 10,
  owners: ['0xabcdef'],
  errors: [{ owner: '0xother', error: 'owner unavailable' }]
};

// The SWR key of the fixtures' account on READY, and the storage key of its stored copy.
const KEY = ['earn-positions', 'miden-account', '0xABCDEF', 'testnet', POSITIONS_URL, LISTING.marketUid];
const STORAGE_KEY = EARN_POSITIONS_STORAGE_PREFIX + JSON.stringify(KEY);
const readStored = () => fetchFromStorage<{ at: number; result: EarnPositionsResult }>(STORAGE_KEY);

describe('useEarnPositions', () => {
  beforeEach(() => {
    mockEarnDepositRows.length = 0;
    jest.clearAllMocks();
    localStorage.clear();
    mockAccount.publicKey = 'miden-account';
    mockAccount.evmAddress = '0xABCDEF';
    mockConfigSnapshot = READY;
  });

  it.each([
    [
      'all failed with carried positions',
      ['owner-a'],
      [{ owner: 'owner-a', error: 'failed', stage: 'request' }],
      [position],
      'complete_failure',
      'request'
    ],
    [
      'one empty owner succeeded',
      ['owner-a', 'owner-b'],
      [{ owner: 'owner-a', error: 'failed', stage: 'response_decode' }],
      [],
      'partial_failure',
      'response_decode'
    ],
    [
      'legacy error has no owned stage',
      ['owner-a'],
      [{ owner: 'owner-a', error: 'failed' }],
      [],
      'complete_failure',
      'unrecorded'
    ],
    [
      'first displayed error owns its stage',
      ['owner-a', 'owner-b'],
      [
        { owner: 'owner-a', error: 'first', stage: 'position_decode' },
        { owner: 'owner-b', error: 'second', stage: 'request' }
      ],
      [],
      'complete_failure',
      'position_decode'
    ]
  ])('reports the matching closed load evidence when %s', (_name, owners, errors, positions, outcome, stage) => {
    mockUseRetryableSWR.mockReturnValue({ data: { ...liveResult, owners, errors, positions }, isLoading: false });
    const { result } = renderHook(() => useEarnPositions());
    expect(Reflect.get(result.current, 'errorDiagnostics')).toEqual({
      kind: 'earn_positions_load',
      earnPositionsLoadStage: stage,
      earnPositionsLoadOutcome: outcome
    });
  });

  it('reports the local configuration fallback without inventing a request', () => {
    mockConfigSnapshot = { ...READY, config: null };
    mockUseRetryableSWR.mockReturnValue({});
    const { result } = renderHook(() => useEarnPositions());
    expect(Reflect.get(result.current, 'errorDiagnostics')).toEqual({
      kind: 'earn_positions_load',
      earnPositionsLoadStage: 'configuration',
      earnPositionsLoadOutcome: 'complete_failure'
    });
    expect(fetchEarnPositions).not.toHaveBeenCalled();
  });

  it('uses only the selected rejection root and clears evidence after success', () => {
    const root = new Error('private-owner 0x1234 amount 1234.56');
    annotateUiProducer(root, 'earnPositionsLoadError', 'notice', {
      kind: 'earn_positions_load',
      earnPositionsLoadStage: 'owner_lookup',
      earnPositionsLoadOutcome: 'complete_failure'
    });
    mockUseRetryableSWR.mockReturnValue({ error: root });
    const { result, rerender } = renderHook(() => useEarnPositions());
    expect(Reflect.get(result.current, 'errorDiagnostics')).toEqual({
      kind: 'earn_positions_load',
      earnPositionsLoadStage: 'owner_lookup',
      earnPositionsLoadOutcome: 'complete_failure'
    });
    mockUseRetryableSWR.mockReturnValue({ data: { ...liveResult, errors: [] } });
    rerender();
    expect(Reflect.get(result.current, 'errorDiagnostics')).toBeUndefined();
  });

  it('reports complete failure for a rejected refresh with retained partial data', () => {
    const partial = {
      ...liveResult,
      owners: ['owner-a', 'owner-b'],
      errors: [{ owner: 'owner-a', error: 'first owner failed', stage: 'request' }]
    };
    mockUseRetryableSWR.mockReturnValue({ data: partial });
    const { result, rerender } = renderHook(() => useEarnPositions());
    expect(result.current.errorDiagnostics).toEqual({
      kind: 'earn_positions_load',
      earnPositionsLoadStage: 'request',
      earnPositionsLoadOutcome: 'partial_failure'
    });

    const root = new Error('private-owner 0x1234 amount 1234.56');
    annotateUiProducer(root, 'earnPositionsLoadError', 'notice', {
      kind: 'earn_positions_load',
      earnPositionsLoadStage: 'owner_lookup',
      earnPositionsLoadOutcome: 'complete_failure'
    });
    mockUseRetryableSWR.mockReturnValue({ data: partial, error: root });
    rerender();
    expect(result.current.error).toBe('first owner failed');
    expect(result.current.errorDiagnostics).toEqual({
      kind: 'earn_positions_load',
      earnPositionsLoadStage: 'request',
      earnPositionsLoadOutcome: 'complete_failure'
    });
  });

  it.each(['private primitive rejection', new Error('custom unobserved rejection')])(
    'does not invent a stage for an unobserved hook rejection',
    error => {
      mockUseRetryableSWR.mockReturnValue({ error });
      const { result } = renderHook(() => useEarnPositions());
      expect(Reflect.get(result.current, 'errorDiagnostics')).toEqual({
        kind: 'earn_positions_load',
        earnPositionsLoadStage: 'unrecorded',
        earnPositionsLoadOutcome: 'complete_failure'
      });
    }
  );

  it('maps live positions and vaults into display data', () => {
    mockUseRetryableSWR.mockReturnValue({ data: liveResult, isLoading: false });

    const { result } = renderHook(() => useEarnPositions());

    expect(result.current.positions).toHaveLength(1);
    expect(result.current.positions[0]).toMatchObject({
      owner: '0xabcdef',
      protocol: 'Dummy Lending',
      asset: 'USDC',
      network: 'Sepolia',
      amount: '$10.00'
    });
    expect(result.current.vaults[0]).toMatchObject({
      id: 'dummy-lending-sepolia-usdc',
      name: 'Dummy Lending USDC',
      protocol: 'Dummy Lending',
      fundingAsset: 'USDCx',
      apy: '5.00%',
      canOpen: true,
      info: vault
    });
    // The position links to the vault of its own market.
    expect(result.current.positions[0]?.vaultId).toBe(result.current.vaults[0]?.id);
    expect(result.current.summary).toMatchObject({
      totalDepositedUsd: 10,
      blendedApyPercent: 5
    });
    expect(result.current.error).toBe('owner unavailable');
    expect(result.current.isLoading).toBe(false);
  });

  it('takes the newest local deposit protocol for this account, owner, and market', async () => {
    const marketUid = 'AAVE_V3:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
    const unlisted = { ...position, owner: '0xabcDEF', marketUid, lenderKey: 'AAVE_V3', lenderName: 'Aave V3' };
    const row = (
      initiatedAt: number,
      protocol: string,
      owner: string,
      market: string,
      accountId = 'miden-account',
      restoredFromBackup = false
    ) => ({
      type: 'earn-deposit',
      accountId,
      initiatedAt,
      restoredFromBackup,
      extraInputs: { protocol, evmRecipient: owner, marketUid: market }
    });
    mockEarnDepositRows.push(
      row(10, 'dummy-lending', '0xabcdef', marketUid),
      row(30, 'aave', '0xAbCdEf', marketUid.toLowerCase()),
      row(20, '1delta', ' 0xABCDEF ', marketUid),
      row(40, 'dummy-lending', '0xabcdef', 'OTHER:8453:0x1'),
      row(50, '1delta', '0xabcdef', marketUid, 'other-account'),
      row(60, 'dummy-lending', '0xother', marketUid),
      row(70, '1delta', '0xabcdef', marketUid, 'miden-account', true)
    );
    mockUseRetryableSWR.mockReturnValue({
      data: { ...liveResult, positions: [unlisted], vaults: [] },
      isLoading: false
    });

    const { result } = renderHook(() => useEarnPositions());

    await waitFor(() => expect(result.current.positions[0]?.epochProtocol).toBe('1delta'));
    expect(result.current.positions[0]?.protocol).toBe('Aave V3');
  });

  it('keeps the document protocol ahead of a newer local deposit', async () => {
    mockEarnDepositRows.push({
      type: 'earn-deposit',
      accountId: 'miden-account',
      initiatedAt: 50,
      extraInputs: { protocol: '1delta', evmRecipient: '0xabcdef', marketUid: position.marketUid }
    });
    mockUseRetryableSWR.mockReturnValue({
      data: { ...liveResult, positions: [{ ...position, epochProtocol: 'dummy-lending' }] },
      isLoading: false
    });

    const { result } = renderHook(() => useEarnPositions());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.positions[0]).toMatchObject({ epochProtocol: 'dummy-lending' });
  });

  it('shows the vaults the current document lists, in its order and under its entry, and no other', () => {
    const other: EarnVaultInfo = {
      ...vault,
      marketUid: 'AAVE_V3:11155111:0xasset',
      lenderKey: 'AAVE_V3',
      lenderFamily: 'AAVE_V3',
      listing: { ...LISTING, id: 'aave-v3-sepolia-usdc', marketUid: 'aave_v3:11155111:0xasset', name: 'Aave' }
    };
    const unlisted: EarnVaultInfo = { ...vault, marketUid: 'EULER_V2:11155111:0xasset', lenderKey: 'EULER_V2' };
    const renamed = { ...LISTING, name: 'Dummy Lending (renamed)' };
    mockConfigSnapshot = {
      ...withCatalog({ state: 'ok', value: [vault, unlisted, other] }),
      config: { ...READY_CONFIG, earn: { vaults: [other.listing, renamed] } }
    };
    mockUseRetryableSWR.mockReturnValue({ data: liveResult, isLoading: false });

    const { result } = renderHook(() => useEarnPositions());

    expect(result.current.vaults.map(item => [item.id, item.name])).toEqual([
      ['aave-v3-sepolia-usdc', 'Aave'],
      ['dummy-lending-sepolia-usdc', 'Dummy Lending (renamed)']
    ]);
  });

  it("shows the derivation's vaults before any positions read lands", () => {
    mockUseRetryableSWR.mockReturnValue({ data: undefined, isLoading: true });

    const { result } = renderHook(() => useEarnPositions());

    expect(result.current.isLoading).toBe(true);
    expect(result.current.vaults.map(item => item.id)).toEqual(['dummy-lending-sepolia-usdc']);
  });

  it.each<[string, BridgeConfigSnapshot]>([
    ['failed', withCatalog({ state: 'error', message: 'Epoch pools page 2 failed' })],
    ['not derived yet', { ...READY, derived: null }]
  ])('shows no vault and no load failure when the catalogue is %s', (_case, snapshot) => {
    mockConfigSnapshot = snapshot;
    mockUseRetryableSWR.mockReturnValue({ data: { ...liveResult, errors: [] }, isLoading: false });

    const { result } = renderHook(() => useEarnPositions());

    expect(result.current.vaults).toEqual([]);
    expect(result.current.positions).toHaveLength(1);
    expect(result.current.loadError).toBeUndefined();
    expect(result.current.error).toBeUndefined();
  });

  it('reports the vaults pending while the document lists vaults and no derivation settled their catalogue', () => {
    mockConfigSnapshot = { ...READY, derived: null };
    // The positions read lands first.
    mockUseRetryableSWR.mockReturnValue({ data: { ...liveResult, errors: [] }, isLoading: false });

    const { result } = renderHook(() => useEarnPositions());

    expect(result.current.isLoading).toBe(false);
    expect(result.current.vaults).toEqual([]);
    expect(result.current.vaultsPending).toBe(true);

    act(() => publishConfig(READY));
    expect(result.current.vaultsPending).toBe(false);
    expect(result.current.vaults.map(item => item.id)).toEqual(['dummy-lending-sepolia-usdc']);
  });

  it.each<[string, BridgeConfigSnapshot]>([
    ['read', READY],
    ['failed', withCatalog({ state: 'error', message: 'Epoch pools page 2 failed' })],
    ['skipped', withCatalog({ state: 'skipped' })],
    ['absent', withCatalog({ state: 'absent' })],
    ['loading with no document, which lists no vault', LOADING]
  ])('reports no pending vaults when the catalogue is %s', (_case, snapshot) => {
    mockConfigSnapshot = snapshot;
    mockUseRetryableSWR.mockReturnValue({ data: undefined, isLoading: true });

    const { result } = renderHook(() => useEarnPositions());

    expect(result.current.vaultsPending).toBe(false);
  });

  it("draws a listed vault's document logo on the vault and on a position in its market", () => {
    const listing = { ...LISTING, logo: 'icons/dummy-lending.svg' };
    mockConfigSnapshot = { ...READY, config: { ...READY_CONFIG, earn: { vaults: [listing] } } };
    mockUseRetryableSWR.mockReturnValue({ data: liveResult, isLoading: false });

    const { result } = renderHook(() => useEarnPositions());

    const expected = `${bridgeConfigBaseUrl('testnet')}/icons/dummy-lending.svg`;
    expect(result.current.vaults[0]?.logoUrl).toBe(expected);
    expect(result.current.positions[0]?.logoUrl).toBe(expected);
  });

  it('gives no logo URL to a vault whose listing names none, or to a position in an unlisted market', () => {
    mockUseRetryableSWR.mockReturnValue({
      data: { ...liveResult, positions: [position, { ...position, marketUid: 'AAVE_V3:11155111:0xasset' }] },
      isLoading: false
    });

    const { result } = renderHook(() => useEarnPositions());

    expect(result.current.vaults[0]).not.toHaveProperty('logoUrl');
    expect(result.current.positions.map(item => item.logoUrl)).toEqual([undefined, undefined]);
  });

  it('reports a per-owner positions error as error only, never as a request failure', () => {
    mockUseRetryableSWR.mockReturnValue({ data: liveResult, isLoading: false });

    const { result } = renderHook(() => useEarnPositions());

    expect(result.current.vaults).toHaveLength(1);
    expect(result.current.error).toBe('owner unavailable');
    // Present and unset: the hook exposes loadError, and an owner's failure is not a request failure.
    expect(result.current).toHaveProperty('loadError', undefined);
  });

  it('reports no failed load when every owner failed', () => {
    const twoOwners = { ...liveResult, owners: ['0xabcdef', '0xother'] };
    const bothFailed = [...liveResult.errors, { owner: '0xabcdef', error: 'positions request failed (429)' }];
    mockUseRetryableSWR.mockReturnValue({ data: { ...twoOwners, errors: bothFailed }, isLoading: false });
    const { result } = renderHook(() => useEarnPositions());

    // The catalogue does not come from the owners: the vaults are current, and the positions report the failure.
    expect(result.current.vaults).toHaveLength(1);
    expect(result.current.loadError).toBeUndefined();
    expect(result.current.error).toBe('owner unavailable');
  });

  it('reports a request failure as both loadError and error', () => {
    mockUseRetryableSWR.mockReturnValue({ data: undefined, isLoading: false, error: new Error('owner lookup failed') });

    const { result } = renderHook(() => useEarnPositions());

    expect(result.current.loadError).toBe('owner lookup failed');
    expect(result.current.error).toBe('owner lookup failed');
  });

  it('returns empty lists and a summary with no figures yet before the first response', () => {
    mockUseRetryableSWR.mockReturnValue({ data: undefined, isLoading: true });

    const { result } = renderHook(() => useEarnPositions());

    expect(result.current.positions).toEqual([]);
    // Not zeros: a zero is a value, and the summary would count up from it when the read lands.
    expect(result.current.summary).toEqual({
      totalRewardsUsd: null,
      blendedApyPercent: null,
      totalDepositedUsd: null,
      estimatedRewardsUsd: null
    });
    expect(result.current.error).toBeUndefined();
    expect(result.current.loadError).toBeUndefined();
    expect(result.current.isLoading).toBe(true);
  });

  it('reports zeros once a completed read finds no positions', () => {
    mockUseRetryableSWR.mockReturnValue({
      data: { positions: [], totalDepositsUSD: 0, owners: [], errors: [] },
      isLoading: false
    });

    const { result } = renderHook(() => useEarnPositions());

    expect(result.current.summary).toEqual({
      totalRewardsUsd: 0,
      blendedApyPercent: 0,
      totalDepositedUsd: 0,
      estimatedRewardsUsd: 0
    });
  });

  it("reads only the lowercased wallet address, never another owner of the account's deposit rows", async () => {
    let loadPositions: (() => Promise<EarnPositionsResult>) | undefined;
    let receivedKey: unknown;
    let receivedConfig: unknown;
    mockUseRetryableSWR.mockImplementation(
      (key: unknown, fetcher: () => Promise<EarnPositionsResult>, config: unknown) => {
        receivedKey = key;
        loadPositions = fetcher;
        receivedConfig = config;
        return { data: undefined, isLoading: true };
      }
    );
    // A legacy deposit row of the account that names another owner.
    mockEarnDepositRows.push({
      type: 'earn-deposit',
      accountId: 'miden-account',
      initiatedAt: 1,
      extraInputs: { evmRecipient: '0x2222222222222222222222222222222222222222', marketUid: MARKET_UID }
    });
    jest.mocked(fetchEarnPositions).mockResolvedValue(liveResult);

    renderHook(() => useEarnPositions());

    // The first render's, before the fetcher records a read. The mocked tests share SWR's default cache, and so the
    // hook's record of it, so no later one may assume this key has none.
    expect(receivedConfig).toEqual({
      revalidateIfStale: true,
      refreshInterval: 0,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      dedupingInterval: 3_000,
      shouldRetryOnError: false
    });
    if (!loadPositions) throw new Error('positions fetcher was not registered');
    await loadPositions();

    expect(receivedKey).toEqual(KEY);
    expect(fetchEarnPositions).toHaveBeenCalledWith({
      accountId: 'miden-account',
      owners: ['0xabcdef']
    });

    // A covered page holds a null key, not a paused one.
    renderHook(() => useEarnPositions(), {
      wrapper: ({ children }: { children: React.ReactNode }) =>
        React.createElement(PageActiveContext.Provider, { value: false }, children)
    });
    expect(receivedKey).toBeNull();
    // The read above stored its result, which this mount shows once its storage read lands.
    await act(() => new Promise(resolve => setTimeout(resolve, 0)));
  });

  it('reads no owner and waits for no request budget when the wallet has no derived EVM address', async () => {
    let loadPositions: (() => Promise<EarnPositionsResult>) | undefined;
    mockAccount.evmAddress = undefined;
    mockUseRetryableSWR.mockImplementation((_key: unknown, fetcher: () => Promise<EarnPositionsResult>) => {
      loadPositions = fetcher;
      return { data: undefined, isLoading: false };
    });
    // A deposit row of the account names an owner, but the read takes no owner from it.
    mockEarnDepositRows.push({
      type: 'earn-deposit',
      accountId: 'miden-account',
      initiatedAt: 1,
      extraInputs: { evmRecipient: '0x2222222222222222222222222222222222222222', marketUid: MARKET_UID }
    });
    const empty = { positions: [], totalDepositsUSD: 0, owners: [], errors: [] };
    jest.mocked(fetchEarnPositions).mockResolvedValue(empty);

    renderHook(() => useEarnPositions());

    if (!loadPositions) throw new Error('positions fetcher was not registered');
    expect(await loadPositions()).toEqual(empty);

    expect(fetchEarnPositions).toHaveBeenCalledWith({ accountId: 'miden-account', owners: [] });
    expect(positionsBudgetDelayMs).not.toHaveBeenCalled();
  });

  describe('before the config names the positions host, with the real SWR', () => {
    const realSWR = jest.requireActual('lib/swr').useRetryableSWR;
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(SWRConfig, { value: { provider: () => new Map(), dedupingInterval: 0 } }, children);

    it('reads nothing and shows no error, then reads at once when the config lands', async () => {
      mockUseRetryableSWR.mockImplementation(realSWR);
      jest.mocked(fetchEarnPositions).mockImplementation(async () => {
        if (!mockConfigSnapshot.config) throw new Error('The bridge config has no usable epoch.positionsUrl.');
        return liveResult;
      });
      publishConfig(LOADING);
      const { result } = renderHook(() => useEarnPositions(), { wrapper });
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      expect(fetchEarnPositions).not.toHaveBeenCalled();
      expect(result.current.error).toBeUndefined();
      expect(result.current.isLoading).toBe(true);

      act(() => publishConfig(READY));
      await waitFor(() => expect(result.current.positions).toHaveLength(1));
      expect(fetchEarnPositions).toHaveBeenCalledTimes(1);
    });

    it.each<[string, BridgeConfig | null, string]>([
      ['names no config', null, 'The bridge config has no usable epoch.positionsUrl.'],
      [
        'names no positions host',
        { ...READY_CONFIG, 'bridge-providers': { ...READY_CONFIG['bridge-providers'], epoch: {} } },
        'The bridge config has no usable epoch.positionsUrl.'
      ],
      [
        'names the positions host but lists no Earn vault',
        { ...READY_CONFIG, features: { earn: false, nearIntents: false }, earn: undefined },
        'The bridge config has no usable Earn vault.'
      ]
    ])(
      'settles at once as a failed load, reading nothing, when a loaded snapshot %s',
      async (_case, config, message) => {
        mockUseRetryableSWR.mockImplementation(realSWR);
        publishConfig({ ...READY, config });
        const { result } = renderHook(() => useEarnPositions(), { wrapper });
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0));
        });
        expect(result.current.loadError).toBe(message);
        expect(result.current.error).toBe(message);
        expect(result.current.isLoading).toBe(false);
        expect(fetchEarnPositions).not.toHaveBeenCalled();
      }
    );

    // Only the document says what the network configures: a snapshot with no accepted document keeps the error and its
    // Retry, and no derived value (a market read skipped or failed, no derivation at all) decides it.
    it.each<[string, BridgeConfigSnapshot, boolean]>([
      ['no accepted document, a config outage', { ...READY, config: null, derived: null }, false],
      [
        'a document with no positions host',
        {
          ...READY,
          config: { ...READY_CONFIG, 'bridge-providers': { ...READY_CONFIG['bridge-providers'], epoch: {} } }
        },
        true
      ],
      // The Epoch bridge routes do not configure Earn: a document with none still offers its listed vaults.
      ['a document with no Epoch route', { ...READY, config: { ...READY_CONFIG, supportedEvmChains: {} } }, false],
      [
        'a document that lists no Earn vault',
        { ...READY, config: { ...READY_CONFIG, features: { earn: false, nearIntents: false }, earn: undefined } },
        true
      ],
      ['a configured document with no derivation yet', { ...READY, derived: null }, false],
      ['a configured document whose market read was skipped', withMarketRead({ state: 'skipped' }), false],
      ['a market read that failed', withMarketRead({ state: 'error', message: 'positions 503' }), false],
      ['a configured document', READY, false],
      ['a snapshot still loading', LOADING, false]
    ])(
      'reports Earn as not on this network only when its document configures none: %s',
      async (_case, snapshot, expected) => {
        mockUseRetryableSWR.mockImplementation(realSWR);
        jest.mocked(fetchEarnPositions).mockRejectedValue(new Error('positions 503'));
        publishConfig(snapshot);
        const { result } = renderHook(() => useEarnPositions(), { wrapper });
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0));
        });
        expect(result.current.notOnNetwork).toBe(expected);
      }
    );

    it('reads again at once when the config moves the positions host', async () => {
      mockUseRetryableSWR.mockImplementation(realSWR);
      jest.mocked(fetchEarnPositions).mockResolvedValue(liveResult);
      const { result } = renderHook(() => useEarnPositions(), { wrapper });
      await waitFor(() => expect(result.current.positions).toHaveLength(1));
      const moved = {
        ...READY_CONFIG,
        'bridge-providers': { ...READY_CONFIG['bridge-providers'], epoch: { positionsUrl: 'https://moved.test' } }
      };
      act(() => publishConfig({ ...READY, config: moved }));
      await waitFor(() => expect(fetchEarnPositions).toHaveBeenCalledTimes(2));
    });

    it('reads from the document alone, before any derivation lands', async () => {
      mockUseRetryableSWR.mockImplementation(realSWR);
      jest.mocked(fetchEarnPositions).mockResolvedValue(liveResult);
      publishConfig({ ...READY, derived: null });
      const { result } = renderHook(() => useEarnPositions(), { wrapper });

      await waitFor(() => expect(result.current.positions).toHaveLength(1));
      expect(fetchEarnPositions).toHaveBeenCalledTimes(1);
      expect(result.current.notOnNetwork).toBe(false);
      // The vaults wait for the derivation's catalogue; the positions do not.
      expect(result.current.vaults).toEqual([]);

      act(() => publishConfig(READY));
      expect(result.current.vaults).toHaveLength(1);
      // The key names no derived value, so the derivation landing reads nothing again.
      expect(fetchEarnPositions).toHaveBeenCalledTimes(1);
    });
  });

  describe('across an account switch, with the real SWR', () => {
    const realSWR = jest.requireActual('lib/swr').useRetryableSWR;
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(SWRConfig, { value: { provider: () => new Map(), dedupingInterval: 0 } }, children);

    afterEach(() => {
      mockAccount.publicKey = 'miden-account';
      mockAccount.evmAddress = '0xABCDEF';
    });

    it("never shows the previous account's positions while the next account's load is pending", async () => {
      mockUseRetryableSWR.mockImplementation(realSWR);
      jest.mocked(fetchEarnPositions).mockResolvedValueOnce(liveResult);
      const { result, rerender } = renderHook(() => useEarnPositions(), { wrapper });
      await waitFor(() => expect(result.current.positions).toHaveLength(1));

      jest.mocked(fetchEarnPositions).mockReturnValueOnce(new Promise(() => undefined));
      mockAccount.publicKey = 'another-account';
      mockAccount.evmAddress = '0x123456';
      rerender();

      expect(result.current.positions).toEqual([]);
      expect(result.current.isLoading).toBe(true);
    });
  });

  describe('on and off screen, with the real SWR', () => {
    type Earn = ReturnType<typeof useEarnPositions>;
    const realSWR = jest.requireActual('lib/swr').useRetryableSWR;

    function Probe({ report }: { report: (earn: Earn) => void }) {
      report(useEarnPositions());
      return null;
    }
    const page = (onScreen: boolean, report: (earn: Earn) => void) =>
      React.createElement(PageActiveContext.Provider, { value: onScreen }, React.createElement(Probe, { report }));

    beforeEach(() => {
      mockUseRetryableSWR.mockImplementation(realSWR);
    });

    it('retries on the page that is showing when a covered page of the same account mounted first', async () => {
      jest.mocked(fetchEarnPositions).mockResolvedValue(liveResult).mockRejectedValueOnce(new Error('lookup down'));
      // One cache for both, as the app's pages share one: the covered Earn pane under a slide earn page.
      const cache = new Map();
      let showing: Earn | undefined;
      await act(async () => {
        render(
          React.createElement(
            SWRConfig,
            { value: { provider: () => cache } },
            page(false, () => undefined),
            page(true, earn => (showing = earn))
          )
        );
      });
      await waitFor(() => expect(showing?.loadError).toBe('lookup down'));
      expect(fetchEarnPositions).toHaveBeenCalledTimes(1);

      await act(async () => showing?.refetch());
      await waitFor(() => expect(fetchEarnPositions).toHaveBeenCalledTimes(2));
    });

    // One hook whose page each test puts on or off screen, in a cache of its own.
    let onScreen = true;
    const renderOnPage = () => {
      const cache = new Map();
      return renderHook(() => useEarnPositions(), {
        wrapper: ({ children }: { children: React.ReactNode }) =>
          React.createElement(
            SWRConfig,
            { value: { provider: () => cache } },
            React.createElement(PageActiveContext.Provider, { value: onScreen }, children)
          )
      });
    };
    // Past the hook's own 3 s dedupe window, so a read again is SWR revalidating a key that comes back.
    const pastDedupe = () => act(() => new Promise(resolve => setTimeout(resolve, 3_100)));
    const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 100)));
    beforeEach(() => {
      onScreen = true;
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('never reads while its page is covered', async () => {
      onScreen = false;
      await act(async () => {
        renderOnPage();
      });

      expect(fetchEarnPositions).not.toHaveBeenCalled();
    });

    it('reads again once when its page comes back into view, whatever the age of its last read', async () => {
      jest.mocked(fetchEarnPositions).mockResolvedValue(liveResult);
      const { result, rerender } = renderOnPage();
      await waitFor(() => expect(result.current.positions).toHaveLength(1));
      expect(fetchEarnPositions).toHaveBeenCalledTimes(1);

      onScreen = false;
      rerender();
      await pastDedupe();
      onScreen = true;
      rerender();
      await waitFor(() => expect(fetchEarnPositions).toHaveBeenCalledTimes(2));
      await settle();
      expect(fetchEarnPositions).toHaveBeenCalledTimes(2);
    }, 10_000);

    it('reads again once when another Earn page mounts past the dedupe window', async () => {
      jest.mocked(fetchEarnPositions).mockResolvedValue(liveResult);
      const cache = new Map();
      let first: Earn | undefined;
      const pages = (second: boolean) =>
        React.createElement(
          SWRConfig,
          { value: { provider: () => cache } },
          page(true, earn => (first = earn)),
          second ? page(true, () => undefined) : null
        );
      const { rerender } = render(pages(false));
      await waitFor(() => expect(first?.positions).toHaveLength(1));
      expect(fetchEarnPositions).toHaveBeenCalledTimes(1);

      await pastDedupe();
      rerender(pages(true));
      await waitFor(() => expect(fetchEarnPositions).toHaveBeenCalledTimes(2));
      await settle();
      expect(fetchEarnPositions).toHaveBeenCalledTimes(2);
    }, 10_000);

    it('reads nothing on a reconnect', async () => {
      jest.mocked(fetchEarnPositions).mockResolvedValue(liveResult);
      const { result } = renderOnPage();
      await waitFor(() => expect(result.current.positions).toHaveLength(1));
      expect(fetchEarnPositions).toHaveBeenCalledTimes(1);

      await pastDedupe();
      act(() => {
        window.dispatchEvent(new Event('online'));
      });
      await settle();
      expect(fetchEarnPositions).toHaveBeenCalledTimes(1);
    }, 10_000);

    it('reads again when its page comes back after a load that failed before any request', async () => {
      jest.mocked(fetchEarnPositions).mockResolvedValue(liveResult).mockRejectedValueOnce(new Error('lookup down'));
      const { result, rerender } = renderOnPage();
      await waitFor(() => expect(result.current.loadError).toBe('lookup down'));
      expect(fetchEarnPositions).toHaveBeenCalledTimes(1);

      onScreen = false;
      rerender();
      await pastDedupe();
      onScreen = true;
      rerender();
      await waitFor(() => expect(fetchEarnPositions).toHaveBeenCalledTimes(2));
    }, 10_000);

    it('keeps showing what it loaded while its page is covered', async () => {
      jest.mocked(fetchEarnPositions).mockResolvedValue(liveResult);
      const { result, rerender } = renderOnPage();
      await waitFor(() => expect(result.current.positions).toHaveLength(1));

      onScreen = false;
      rerender();

      expect(result.current.positions).toHaveLength(1);
      expect(result.current.vaults).toHaveLength(1);
      expect(result.current.isLoading).toBe(false);
    });

    it('keeps showing its error while its page is covered', async () => {
      jest.mocked(fetchEarnPositions).mockRejectedValueOnce(new Error('lookup down'));
      const { result, rerender } = renderOnPage();
      await waitFor(() => expect(result.current.loadError).toBe('lookup down'));

      onScreen = false;
      rerender();

      expect(result.current.loadError).toBe('lookup down');
      expect(result.current.isLoading).toBe(false);
    });

    it("never shows the previous account's error once the account switches", async () => {
      jest
        .mocked(fetchEarnPositions)
        .mockRejectedValueOnce(new Error('lookup down'))
        .mockReturnValueOnce(new Promise(() => undefined));
      const { result, rerender } = renderOnPage();
      await waitFor(() => expect(result.current.loadError).toBe('lookup down'));

      mockAccount.publicKey = 'another-account';
      mockAccount.evmAddress = '0x123456';
      rerender();

      expect(result.current.loadError).toBeUndefined();
      expect(result.current.isLoading).toBe(true);
    });

    it('reads as loading, not empty, when mounted on a covered page', () => {
      onScreen = false;
      const { result } = renderOnPage();

      expect(result.current.isLoading).toBe(true);
    });

    describe('on a fake clock', () => {
      // The budget wait is 0 on this clock, so every read calls `fetchEarnPositions` at once and its calls count the reads.
      const reads = () => jest.mocked(fetchEarnPositions).mock.calls.length;
      // Moves the clock, and SWR's timers and the hook's with it, settling every read that starts on the way.
      const advance = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));

      // A read with no failure: neither the request nor any owner.
      const okResult = { ...liveResult, errors: [] };

      beforeEach(() => {
        jest.useFakeTimers();
        jest.mocked(positionsBudgetDelayMs).mockImplementation((_count, _limit) => 0);
        jest.mocked(fetchEarnPositions).mockResolvedValue(okResult);
      });

      afterEach(() => {
        cleanup();
        jest.useRealTimers();
      });

      it('reads nothing 10 s after a successful read, and refreshes 3 minutes after it began', async () => {
        renderOnPage();
        await advance(0);
        expect(reads()).toBe(1);

        await advance(10_100);
        expect(reads()).toBe(1);
        await advance(169_800);
        expect(reads()).toBe(1);
        await advance(200);
        expect(reads()).toBe(2);
      });

      it('retries a failed read 10 s, 30 s, then every 60 s after it began, and starts over after a success', async () => {
        jest.mocked(fetchEarnPositions).mockResolvedValue(liveResult);
        renderOnPage();
        await advance(0);
        expect(reads()).toBe(1);

        // Reads at 10 s, 40 s, 100 s and 160 s.
        for (const wait of [10_000, 30_000, 60_000, 60_000]) {
          const before = reads();
          await advance(wait - 100);
          expect(reads()).toBe(before);
          await advance(100);
          expect(reads()).toBe(before + 1);
        }

        // A read with no failure at 220 s ends the backoff: the next waits 3 minutes.
        jest.mocked(fetchEarnPositions).mockResolvedValue(okResult);
        await advance(60_000);
        expect(reads()).toBe(6);
        await advance(179_900);
        expect(reads()).toBe(6);

        // A failure after it is retried 10 s after it again.
        jest.mocked(fetchEarnPositions).mockResolvedValue(liveResult);
        await advance(100);
        expect(reads()).toBe(7);
        await advance(9_900);
        expect(reads()).toBe(7);
        await advance(100);
        expect(reads()).toBe(8);
      });

      it('waits for a page budget slot before the read of a page return', async () => {
        // The budget answers in page slots (`POSITIONS_PAGE_LIMIT`, never the review reserve): the mount read gets
        // one at once, the read of the page return finds the page allowance spent for 54.9 s. The arithmetic of the
        // rolling window is the budget module's own test (positions.test.ts); this pins that the hook asks for a
        // page slot and starts no read before the budget frees one.
        const asked: Array<[number, number | undefined]> = [];
        jest.mocked(positionsBudgetDelayMs).mockImplementation((count, limit) => {
          asked.push([count, limit]);
          return asked.length === 2 && limit === POSITIONS_PAGE_LIMIT ? 54_900 : 0;
        });
        const { rerender } = renderOnPage();
        await advance(5_000);
        expect(reads()).toBe(1);
        onScreen = false;
        rerender();
        await advance(100);
        onScreen = true;
        rerender();
        await advance(100);
        expect(asked).toEqual([
          [1, POSITIONS_PAGE_LIMIT],
          [1, POSITIONS_PAGE_LIMIT]
        ]);
        expect(reads()).toBe(1);

        await advance(54_799);
        expect(reads()).toBe(1);
        await advance(101);
        expect(reads()).toBe(2);
      });

      it('a Retry moves the next refresh to 3 minutes after it', async () => {
        const { result } = renderOnPage();
        await advance(0);
        expect(reads()).toBe(1);

        await advance(6_000);
        act(() => result.current.refetch());
        await advance(0);
        expect(reads()).toBe(2);

        await advance(179_900);
        expect(reads()).toBe(2);
        await advance(200);
        expect(reads()).toBe(3);
      });

      it('a failed read is retried 10 s after it began, and nothing sooner', async () => {
        // SWR's first error retry, were it on, would wait a random share of its interval; this pins it at 2x.
        jest.spyOn(Math, 'random').mockReturnValue(0.9);
        jest.mocked(fetchEarnPositions).mockRejectedValueOnce(new Error('lookup down'));
        const { result } = renderOnPage();
        await advance(0);
        expect(result.current.loadError).toBe('lookup down');

        await advance(9_900);
        expect(reads()).toBe(1);
        await advance(200);
        expect(reads()).toBe(2);
      });

      // A failed first read, so a retry falls due at 10 s and waits for the document and the network.
      it('no automatic read while the document is hidden', async () => {
        jest.mocked(fetchEarnPositions).mockResolvedValue(liveResult);
        const visibility = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        renderOnPage();
        await advance(0);

        await advance(90_000);
        expect(reads()).toBe(1);

        visibility.mockReturnValue('visible');
        await advance(10_000);
        expect(reads()).toBe(2);
      });

      it('no automatic read while the device is offline', async () => {
        jest.mocked(fetchEarnPositions).mockResolvedValue(liveResult);
        const online = jest.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        renderOnPage();
        await advance(0);

        await advance(90_000);
        expect(reads()).toBe(1);

        online.mockReturnValue(true);
        await advance(10_000);
        expect(reads()).toBe(2);
      });

      it('no automatic read while its page is covered', async () => {
        const { rerender } = renderOnPage();
        await advance(3_400);
        expect(reads()).toBe(1);

        onScreen = false;
        rerender();
        await advance(90_000);
        expect(reads()).toBe(1);
        // And no timer left waiting to start one.
        expect(jest.getTimerCount()).toBe(0);

        // Back on screen SWR reads on the next frame, which re-arms every hook registered for the key; covered again,
        // none is left.
        onScreen = true;
        rerender();
        await advance(100);
        expect(reads()).toBe(2);

        onScreen = false;
        rerender();
        await advance(3_100);
        expect(jest.getTimerCount()).toBe(0);
      });

      it('an unmounted page starts no read', async () => {
        const cache = new Map();
        let showing: Earn | undefined;
        const pages = (both: boolean) =>
          React.createElement(
            SWRConfig,
            { value: { provider: () => cache } },
            both ? page(true, () => undefined) : null,
            page(true, earn => (showing = earn))
          );
        const { rerender, unmount } = render(pages(true));
        await advance(3_400);
        expect(reads()).toBe(1);

        rerender(pages(false));
        await advance(3_400);
        act(() => showing?.refetch());
        await advance(0);
        expect(reads()).toBe(2);

        // The next refresh waits 3 minutes after the Retry.
        await advance(179_900);
        expect(reads()).toBe(2);
        await advance(200);
        expect(reads()).toBe(3);

        // The remaining page leaves too, after reads that re-armed every hook registered for the key: none is left.
        unmount();
        await advance(3_100);
        expect(jest.getTimerCount()).toBe(0);
      });

      it('an account switch re-arms from the new key', async () => {
        const { rerender } = renderOnPage();
        await advance(3_400);
        expect(reads()).toBe(1);

        mockAccount.publicKey = 'another-account';
        mockAccount.evmAddress = '0x123456';
        rerender();
        await advance(0);
        expect(reads()).toBe(2);
        expect(fetchEarnPositions).toHaveBeenLastCalledWith({ accountId: 'another-account', owners: ['0x123456'] });

        await advance(179_900);
        expect(reads()).toBe(2);
        await advance(200);
        expect(reads()).toBe(3);
      });

      // An Earn row of the fixtures' account, in flight until a test settles it.
      const pushRow = (type: 'earn-deposit' | 'earn-withdraw', inputs: { epochStatus?: string; phase?: string }) => {
        const row = { id: `${type}-1`, type, accountId: 'miden-account', initiatedAt: 1, extraInputs: inputs };
        mockEarnDepositRows.push(row);
        return row;
      };

      it.each([
        ['a deposit is confirmed', 'earn-deposit', { epochStatus: 'pending' }, { epochStatus: 'confirmed' }],
        ['a deposit fails', 'earn-deposit', { epochStatus: 'pending' }, { epochStatus: 'failed' }],
        ['a withdrawal is redeemed', 'earn-withdraw', { phase: 'redeeming' }, { phase: 'delivering' }],
        ['a withdrawal is received', 'earn-withdraw', { phase: 'delivering' }, { phase: 'received' }],
        ['a withdrawal fails', 'earn-withdraw', { phase: 'redeeming' }, { phase: 'failed' }]
      ] as const)('reads once at once when %s', async (_name, type, inFlight, settled) => {
        const row = pushRow(type, inFlight);
        renderOnPage();
        await advance(5_000);
        expect(reads()).toBe(1);

        row.extraInputs = settled;
        await act(emitDbChange);
        await advance(0);
        expect(reads()).toBe(2);

        // The same settlement seen again asks for nothing.
        await act(emitDbChange);
        await advance(60_000);
        expect(reads()).toBe(2);
      });

      it('reads nothing for a new Earn row that is still in flight', async () => {
        renderOnPage();
        await advance(5_000);

        pushRow('earn-withdraw', { phase: 'redeeming' });
        await act(emitDbChange);
        await advance(60_000);
        expect(reads()).toBe(1);
      });

      it('a settled send row triggers no read', async () => {
        const filterSpy = jest.spyOn(Repo.transactions, 'filter');
        try {
          renderOnPage();
          await advance(5_000);
          expect(reads()).toBe(1);

          const sendRow = {
            id: 'send-1',
            type: 'send',
            accountId: 'miden-account',
            initiatedAt: 1,
            extraInputs: { epochStatus: 'confirmed', phase: 'received' }
          };
          mockEarnDepositRows.push(sendRow);
          await act(emitDbChange);
          await advance(60_000);
          expect(reads()).toBe(1);
          expect(filterSpy).toHaveBeenCalled();
          expect(
            filterSpy.mock.calls.every(([predicate]) => !predicate(sendRow as Parameters<typeof predicate>[0]))
          ).toBe(true);
        } finally {
          filterSpy.mockRestore();
        }

        await act(async () => {
          cleanup();
        });
        jest.useRealTimers();
        const actualRepo = jest.requireActual<typeof import('lib/miden/repo')>('lib/miden/repo');
        const actualFilterSpy = jest.spyOn(actualRepo.transactions, 'filter');
        const whereSpy = jest.spyOn(actualRepo.transactions, 'where');
        const origOpenCursor = actualRepo.transactions.core.openCursor.bind(actualRepo.transactions.core);
        const origQuery = actualRepo.transactions.core.query.bind(actualRepo.transactions.core);
        const coveredTypes = new Set<string>();
        const recordTypeRange = (req: { query: { index: { name: string | null }; range: unknown } }) => {
          if (req.query.index.name !== 'type') return;
          const range = req.query.range as { values?: unknown[]; lower?: unknown; upper?: unknown };
          if (Array.isArray(range.values)) {
            for (const value of range.values) {
              if (typeof value === 'string') coveredTypes.add(value);
            }
          } else if (typeof range.lower === 'string' && typeof range.upper === 'string') {
            for (const candidate of ['earn-deposit', 'earn-withdraw']) {
              if (range.lower <= candidate && candidate <= range.upper) coveredTypes.add(candidate);
            }
          }
        };
        actualRepo.transactions.core.openCursor = req => {
          recordTypeRange(req);
          return origOpenCursor(req);
        };
        actualRepo.transactions.core.query = req => {
          recordTypeRange(req);
          return origQuery(req);
        };
        mockRepoTransactionsOverride = actualRepo.transactions;
        jest.mocked(fetchEarnPositions).mockResolvedValue({ ...liveResult, positions: [], errors: [] });
        try {
          await actualRepo.transactions.clear();
          await actualRepo.transactions.bulkAdd([
            {
              id: 'earn-dep-real',
              type: 'earn-deposit',
              accountId: 'miden-account',
              initiatedAt: 100,
              status: ITransactionStatus.Completed,
              displayIcon: 'SEND',
              extraInputs: {
                evmRecipient: '0xabcdef',
                marketUid: MARKET_UID,
                sourceFaucetId: 'faucet-1',
                epochStatus: 'confirmed'
              }
            },
            {
              id: 'send-real-1',
              type: 'send',
              accountId: 'miden-account',
              initiatedAt: 101,
              status: ITransactionStatus.Completed,
              displayIcon: 'SEND'
            }
          ]);

          renderOnPage();
          await waitFor(() => expect(coveredTypes.has('earn-withdraw')).toBe(true), { timeout: 5_000 });
          await waitFor(() => expect(reads()).toBe(2), { timeout: 5_000 });
          expect([...coveredTypes].sort()).toEqual(['earn-deposit', 'earn-withdraw']);
          expect(whereSpy).toHaveBeenCalledWith('type');
          expect(actualFilterSpy).not.toHaveBeenCalled();

          await actualRepo.transactions.add({
            id: 'send-real-2',
            type: 'send',
            accountId: 'miden-account',
            initiatedAt: 102,
            status: ITransactionStatus.Completed,
            displayIcon: 'SEND'
          });
          await act(emitDbChange);
          await act(() => new Promise(resolve => setTimeout(resolve, 50)));
          expect(reads()).toBe(2);
          expect(actualFilterSpy).not.toHaveBeenCalled();
        } finally {
          cleanup();
          mockRepoTransactionsOverride = undefined;
          actualRepo.transactions.core.openCursor = origOpenCursor;
          actualRepo.transactions.core.query = origQuery;
          whereSpy.mockRestore();
          actualFilterSpy.mockRestore();
          await actualRepo.transactions.clear();
        }
      });

      it("reads nothing when another account's Earn row settles", async () => {
        const row = pushRow('earn-deposit', { epochStatus: 'pending' });
        row.accountId = 'another-account';
        renderOnPage();
        await advance(5_000);

        row.extraInputs = { epochStatus: 'confirmed' };
        await act(emitDbChange);
        await advance(60_000);
        expect(reads()).toBe(1);
      });

      it('reads once when the page comes back after a row settled while it was covered', async () => {
        const row = pushRow('earn-withdraw', { phase: 'delivering' });
        const { rerender } = renderOnPage();
        await advance(5_000);
        expect(reads()).toBe(1);

        onScreen = false;
        rerender();
        row.extraInputs = { phase: 'received' };
        await act(emitDbChange);
        await advance(5_000);
        expect(reads()).toBe(1);

        onScreen = true;
        rerender();
        await advance(5_000);
        expect(reads()).toBe(2);
      });

      it('two pages of the account read once for one settlement', async () => {
        const row = pushRow('earn-deposit', { epochStatus: 'pending' });
        const cache = new Map();
        render(
          React.createElement(
            SWRConfig,
            { value: { provider: () => cache } },
            page(true, () => undefined),
            page(true, () => undefined)
          )
        );
        await advance(5_000);
        expect(reads()).toBe(1);

        row.extraInputs = { epochStatus: 'confirmed' };
        await act(emitDbChange);
        await advance(5_000);
        expect(reads()).toBe(2);
      });

      it('a settlement while a read is out reads once more after it settles', async () => {
        const row = pushRow('earn-deposit', { epochStatus: 'pending' });
        renderOnPage();
        await advance(5_000);
        expect(reads()).toBe(1);

        let finish: (result: EarnPositionsResult) => void = () => undefined;
        jest.mocked(fetchEarnPositions).mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
        await advance(175_000);
        expect(reads()).toBe(2);

        row.extraInputs = { epochStatus: 'confirmed' };
        await act(emitDbChange);
        await advance(1_000);
        expect(reads()).toBe(2);

        await act(async () => finish(okResult));
        await advance(0);
        expect(reads()).toBe(3);
        await advance(60_000);
        expect(reads()).toBe(3);
      });
    });

    it('observes a newly settled earn-withdraw write through real Dexie subscribeToLiveQuery even past 64 earn-deposit rows', async () => {
      const actualRepo = jest.requireActual<typeof import('lib/miden/repo')>('lib/miden/repo');
      mockRepoTransactionsOverride = actualRepo.transactions;
      useActualLiveQuery = true;
      actualLiveQueryDeliveries = 0;
      jest.mocked(positionsBudgetDelayMs).mockImplementation(() => 0);
      jest.mocked(fetchEarnPositions).mockResolvedValue({
        ...liveResult,
        positions: [],
        totalDepositsUSD: 0,
        errors: []
      });
      const origOpenCursor = actualRepo.transactions.core.openCursor.bind(actualRepo.transactions.core);
      const origQuery = actualRepo.transactions.core.query.bind(actualRepo.transactions.core);
      const origCount = actualRepo.transactions.core.count.bind(actualRepo.transactions.core);
      const seenBaselineTx = new Set<object>();
      actualRepo.transactions.core.openCursor = req => {
        seenBaselineTx.add(req.trans);
        return origOpenCursor(req);
      };
      actualRepo.transactions.core.query = req => {
        seenBaselineTx.add(req.trans);
        return origQuery(req);
      };
      actualRepo.transactions.core.count = req => {
        seenBaselineTx.add(req.trans);
        return origCount(req);
      };
      try {
        await actualRepo.transactions.clear();
        const withdrawExtra = {
          evmOwner: '0xabcdef',
          marketUid: MARKET_UID,
          destinationFaucetId: 'faucet-1',
          sourceAmount: '1',
          sourceSymbol: 'USDC',
          phase: 'redeeming' as const
        };
        const seeded: ITransaction[] = [
          ...Array.from(
            { length: 70 },
            (_, i): ITransaction => ({
              id: `earn-dep-${String(i).padStart(2, '0')}`,
              type: 'earn-deposit',
              accountId: 'miden-account',
              initiatedAt: 100 + i,
              status: ITransactionStatus.Completed,
              displayIcon: 'SEND',
              extraInputs: {
                evmRecipient: '0xabcdef',
                marketUid: MARKET_UID,
                sourceFaucetId: 'faucet-1',
                epochStatus: 'confirmed'
              }
            })
          ),
          {
            id: 'withdraw-1',
            type: 'earn-withdraw',
            accountId: 'miden-account',
            initiatedAt: 500,
            status: ITransactionStatus.GeneratingTransaction,
            displayIcon: 'RECEIVE',
            extraInputs: withdrawExtra
          }
        ];
        await actualRepo.transactions.bulkAdd(seeded);
        seenBaselineTx.clear();

        renderOnPage();
        await waitFor(() => expect(fetchEarnPositions).toHaveBeenCalledTimes(1), { timeout: 5_000 });
        await waitFor(() => expect(actualLiveQueryDeliveries).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
        expect(seenBaselineTx.size).toBe(1);

        await actualRepo.transactions.update('withdraw-1', {
          status: ITransactionStatus.Completed,
          completedAt: 505,
          extraInputs: { ...withdrawExtra, phase: 'delivering' }
        });

        await waitFor(() => expect(fetchEarnPositions).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      } finally {
        cleanup();
        actualRepo.transactions.core.openCursor = origOpenCursor;
        actualRepo.transactions.core.query = origQuery;
        actualRepo.transactions.core.count = origCount;
        useActualLiveQuery = false;
        mockRepoTransactionsOverride = undefined;
        await actualRepo.transactions.clear();
      }
    });
  });

  describe('a retry after a failed load, with the real SWR', () => {
    const realSWR = jest.requireActual('lib/swr').useRetryableSWR;
    const renderInCache = () => {
      const cache = new Map();
      return renderHook(() => useEarnPositions(), {
        wrapper: ({ children }: { children: React.ReactNode }) =>
          React.createElement(SWRConfig, { value: { provider: () => cache } }, children)
      });
    };

    beforeEach(() => {
      mockUseRetryableSWR.mockImplementation(realSWR);
    });

    it('keeps the error and reports no loading while the retry is out', async () => {
      jest
        .mocked(fetchEarnPositions)
        .mockRejectedValueOnce(new Error('lookup down'))
        .mockReturnValueOnce(new Promise(() => undefined));
      const { result } = renderInCache();
      await waitFor(() => expect(result.current.loadError).toBe('lookup down'));

      await act(async () => result.current.refetch());
      await waitFor(() => expect(fetchEarnPositions).toHaveBeenCalledTimes(2));

      // SWR's own isLoading is true here (a read out, no data): the hook's is not, since an error is kept.
      expect(result.current.isLoading).toBe(false);
      expect(result.current.loadError).toBe('lookup down');
    });

    it('sends no second request when Retry is tapped again while its read is out', async () => {
      jest
        .mocked(fetchEarnPositions)
        .mockRejectedValueOnce(new Error('lookup down'))
        .mockReturnValueOnce(new Promise(() => undefined));
      const { result } = renderInCache();
      await waitFor(() => expect(result.current.loadError).toBe('lookup down'));

      await act(async () => result.current.refetch());
      await waitFor(() => expect(fetchEarnPositions).toHaveBeenCalledTimes(2));
      await act(async () => result.current.refetch());
      await act(() => new Promise(resolve => setTimeout(resolve, 50)));

      expect(fetchEarnPositions).toHaveBeenCalledTimes(2);
    });

    it('keeps what its sole owner last loaded when a Retry finds it failed, stale until a read loads it', async () => {
      jest
        .mocked(fetchEarnPositions)
        .mockResolvedValueOnce(liveResult)
        .mockResolvedValueOnce({
          ...liveResult,
          positions: [],
          totalDepositsUSD: 0,
          errors: [{ owner: '0xabcdef', error: 'positions request failed (429)' }]
        })
        .mockResolvedValueOnce({ ...liveResult, errors: [] });
      const { result } = renderInCache();
      await waitFor(() => expect(result.current.positions).toHaveLength(1));

      await act(async () => result.current.refetch());
      await waitFor(() => expect(result.current.error).toBe('positions request failed (429)'));

      expect(result.current.positions).toHaveLength(1);
      expect(result.current.loadError).toBeUndefined();
      expect(result.current.positions[0]?.stale).toBe(true);

      await act(async () => result.current.refetch());
      await waitFor(() => expect(result.current.error).toBeUndefined());
      expect(result.current.positions[0]?.stale).toBe(false);
    });

    it('marks what it keeps under a failed read stale until a read loads', async () => {
      jest.mocked(fetchEarnPositions).mockResolvedValue(liveResult);
      const { result } = renderInCache();
      await waitFor(() => expect(result.current.positions).toHaveLength(1));

      jest.mocked(fetchEarnPositions).mockRejectedValueOnce(new Error('lookup down'));
      await act(async () => result.current.refetch());
      await waitFor(() => expect(result.current.loadError).toBe('lookup down'));

      expect(result.current.positions).toHaveLength(1);
      expect(result.current.positions[0]?.stale).toBe(true);

      await act(async () => result.current.refetch());
      await waitFor(() => expect(result.current.loadError).toBeUndefined());
      expect(result.current.positions[0]?.stale).toBe(false);
    });
  });

  describe('the stored copy of the last read, with the real SWR', () => {
    const realSWR = jest.requireActual('lib/swr').useRetryableSWR;
    // A fresh cache per mount: a new realm, as every extension popup open is.
    const renderCold = () => {
      const cache = new Map();
      return renderHook(() => useEarnPositions(), {
        wrapper: ({ children }: { children: React.ReactNode }) =>
          React.createElement(SWRConfig, { value: { provider: () => cache } }, children)
      });
    };
    const storedResult = { ...liveResult, errors: [] };
    const laterResult = { ...liveResult, positions: [{ ...position, withdrawable: '7.25' }], errors: [] };
    // A read the test settles.
    const pendingRead = () => {
      let settle: (result: EarnPositionsResult) => void = () => undefined;
      jest.mocked(fetchEarnPositions).mockReturnValueOnce(
        new Promise(resolve => {
          settle = resolve;
        })
      );
      return (result: EarnPositionsResult) => settle(result);
    };

    beforeEach(() => {
      mockUseRetryableSWR.mockImplementation(realSWR);
    });

    it('paints the stored read at once on a cold mount, every position stale, and reads at once', async () => {
      await getStorageProvider().set({ [STORAGE_KEY]: { at: Date.now(), result: storedResult } });
      const settleRead = pendingRead();

      const { result } = renderCold();

      await waitFor(() => expect(result.current.positions).toHaveLength(1));
      expect(result.current.isLoading).toBe(false);
      expect(result.current.positions[0]).toMatchObject({ withdrawable: '9.5', stale: true });
      expect(result.current.summary.totalDepositedUsd).toBe(10);
      expect(result.current.error).toBeUndefined();
      // Its read began at mount, although the stored copy is less than 10 s old.
      expect(fetchEarnPositions).toHaveBeenCalledTimes(1);

      await act(async () => settleRead(laterResult));
      await waitFor(() => expect(result.current.positions[0]?.withdrawable).toBe('7.25'));
      expect(result.current.positions[0]?.stale).toBe(false);
    });

    it('replaces the stored copy on every successful read, without its errors', async () => {
      jest.mocked(fetchEarnPositions).mockResolvedValueOnce(liveResult);
      const { result } = renderCold();
      await waitFor(() => expect(result.current.positions).toHaveLength(1));
      await waitFor(async () => expect((await readStored())?.result.positions[0]?.withdrawable).toBe('9.5'));
      expect((await readStored())?.result.errors).toEqual([]);

      jest.mocked(fetchEarnPositions).mockResolvedValueOnce(laterResult);
      await act(async () => result.current.refetch());
      await waitFor(async () => expect((await readStored())?.result.positions[0]?.withdrawable).toBe('7.25'));
    });

    it('keeps the stored copy when a read fails, and shows it stale beside the failure', async () => {
      const stored = { at: 1, result: storedResult };
      await getStorageProvider().set({ [STORAGE_KEY]: stored });
      jest.mocked(fetchEarnPositions).mockRejectedValueOnce(new Error('lookup down'));

      const { result } = renderCold();

      await waitFor(() => expect(result.current.loadError).toBe('lookup down'));
      await waitFor(() => expect(result.current.positions).toHaveLength(1));
      expect(result.current.positions[0]?.stale).toBe(true);
      expect(await readStored()).toEqual(stored);
    });

    it("carries a failed owner's positions from the stored copy on a cold mount", async () => {
      await getStorageProvider().set({ [STORAGE_KEY]: { at: 1, result: storedResult } });
      const settleRead = pendingRead();
      const { result } = renderCold();
      await waitFor(() => expect(result.current.positions).toHaveLength(1));

      await act(async () =>
        settleRead({ ...liveResult, positions: [], errors: [{ owner: '0xabcdef', error: 'positions 429' }] })
      );

      await waitFor(() => expect(result.current.error).toBe('positions 429'));
      expect(result.current.positions).toHaveLength(1);
      expect(result.current.positions[0]?.stale).toBe(true);
    });

    it("never shows another account's stored copy, and removes the copy of the key it leaves", async () => {
      jest.mocked(fetchEarnPositions).mockResolvedValueOnce(liveResult);
      const { result, rerender } = renderCold();
      await waitFor(async () => expect(await readStored()).not.toBeNull());

      jest.mocked(fetchEarnPositions).mockReturnValueOnce(new Promise(() => undefined));
      mockAccount.publicKey = 'another-account';
      mockAccount.evmAddress = '0x123456';
      rerender();

      expect(result.current.positions).toEqual([]);
      expect(result.current.isLoading).toBe(true);
      await waitFor(async () => expect(await readStored()).toBeNull());
    });

    it('is removed by a wallet reset, so the next mount shows nothing stored', async () => {
      await getStorageProvider().set({ [STORAGE_KEY]: { at: 1, result: storedResult } });

      await clearStorage(false);

      expect(mockClearPortfolioObservations).toHaveBeenCalledTimes(1);
      expect(await readStored()).toBeNull();
      jest.mocked(fetchEarnPositions).mockReturnValueOnce(new Promise(() => undefined));
      const { result } = renderCold();
      await act(() => new Promise(resolve => setTimeout(resolve, 50)));
      expect(result.current.positions).toEqual([]);
      expect(result.current.isLoading).toBe(true);
    });
  });
});

describe('earnItemLoadState', () => {
  it('has the item: neither failed nor pending, even while a refresh loads', () => {
    expect(earnItemLoadState({}, { isLoading: true })).toEqual({ loadFailed: false, pending: false });
  });

  it('is pending while the item is missing and the load has not settled', () => {
    expect(earnItemLoadState(undefined, { isLoading: true })).toEqual({ loadFailed: false, pending: true });
  });

  it('has failed when the item is missing and the load errored', () => {
    expect(earnItemLoadState(undefined, { isLoading: false, error: 'boom' })).toEqual({
      loadFailed: true,
      pending: false
    });
  });

  it('is neither when the item is missing after a clean load', () => {
    expect(earnItemLoadState(undefined, { isLoading: false })).toEqual({ loadFailed: false, pending: false });
  });

  it('is failed and not pending when the item is missing, still loading and errored', () => {
    expect(earnItemLoadState(undefined, { isLoading: true, error: 'boom' })).toEqual({
      loadFailed: true,
      pending: false
    });
  });
});
