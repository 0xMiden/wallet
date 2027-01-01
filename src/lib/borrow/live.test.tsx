import React, { type PropsWithChildren } from 'react';

import { act, render, renderHook, waitFor } from '@testing-library/react';
import type { Address } from 'viem';

import { PageActiveContext } from 'app/layouts/page-active';
import { registerPlatformNotificationSink, setAlertsRuntimeContext } from 'lib/alerts/dispatcher';
import { useAlertsStore } from 'lib/alerts/store';
import { publishMockBridgeSnapshot, TEST_BRIDGE_CONFIG_SNAPSHOT } from 'lib/epoch/testing/bridge-config';
import { checkBorrowLoans } from 'lib/extension/borrow-loan-check';
import * as Repo from 'lib/miden/repo';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';
import { type SeedPhraseStatus, WalletStatus } from 'lib/shared/types';

import { BORROW_ADVANCE_MS, BORROW_LOOK_MS, BORROW_SCAN_DELAY_MS, BorrowWatcher } from './BorrowWatcher';
import { useBorrowLoans, useBorrowMarkets, useNextBorrowAddress } from './hooks';
import { _resetBorrowLiveForTest, BORROW_LIVE_KEY, getBorrowLive, refreshBorrowLoans } from './live';
import type { BorrowLoanRecord } from './record';
import { recoverBorrowLoans, runBorrowScans } from './recovery';
import { allLoans, getLoan } from './repo';
import { BORROW_SCAN_KEY, markScanned, noteNewWallet, scanPlaceOf } from './scan-marks';
import { TEST_BASE_MARKET, TEST_ETHEREUM_MARKET } from './testing';
import type { BorrowMarketState, LoanPosition } from './types';

const realSetTimeout = globalThis.setTimeout;
const ACCOUNT = 'account-a';
const ETH = 10n ** 18n;
const mockAddressOf = (index: number): Address => `0x${(index + 1).toString(16).padStart(40, '0')}`;

const mockStorage = new Map<string, unknown>();
jest.mock('lib/platform/storage-adapter', () => ({
  ...jest.requireActual<typeof import('lib/platform/storage-adapter')>('lib/platform/storage-adapter'),
  getStorageProvider: () => ({
    get: async (keys: string[]) =>
      Object.fromEntries(keys.filter(key => mockStorage.has(key)).map(key => [key, mockStorage.get(key)])),
    // The real storage keeps JSON, so a bigint would be an error.
    set: async (items: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(items)) mockStorage.set(key, JSON.parse(JSON.stringify(value)));
    },
    remove: async (keys: string[]) => keys.forEach(key => mockStorage.delete(key))
  })
}));

let mockSnapshot: BridgeConfigSnapshot;
jest.mock('lib/remote-config/runtime', () =>
  jest
    .requireActual<typeof import('lib/epoch/testing/bridge-config')>('lib/epoch/testing/bridge-config')
    .remoteConfigRuntimeMock(() => mockSnapshot)
);

let mockWallet: {
  status: WalletStatus;
  seedPhraseStatus?: SeedPhraseStatus;
  accounts: { publicKey: string; hdIndex: number; evmAddress?: string; guardianNoteRecoveryPending?: boolean }[];
};
jest.mock('lib/store', () => {
  const state = () => ({
    ...mockWallet,
    getBorrowLoanAddress: async (_id: string, index: number) => mockAddressOf(index)
  });
  return {
    useWalletStore: Object.assign((select: (value: ReturnType<typeof state>) => unknown) => select(state()), {
      getState: state
    })
  };
});
jest.mock('lib/miden/front', () => ({ useAccount: () => ({ publicKey: 'account-a' }) }));

const mockMarketsRead = jest.fn<Promise<Map<string, BorrowMarketState>>, [readonly BorrowMarketConfig[]]>();
const mockPositionsRead = jest.fn<
  Promise<Map<string, LoanPosition>>,
  [readonly { key: string; market: BorrowMarketConfig; address: Address }[]]
>();
const mockCount = jest.fn<Promise<number>, [number, Address]>();
jest.mock('./reads', () => ({
  readBorrowMarkets: (markets: readonly BorrowMarketConfig[]) => mockMarketsRead(markets),
  readLoanPositions: (queries: readonly { key: string; market: BorrowMarketConfig; address: Address }[]) =>
    mockPositionsRead(queries),
  borrowClientFor: (chainId: number) => ({
    getTransactionCount: ({ address }: { address: Address }) => mockCount(chainId, address)
  })
}));
const mockLockOf = jest.fn<bigint, [number, Address]>();
jest.mock('./eth-return', () => ({
  readEthLock: async (chainId: number, address: Address) => ({ balance: mockLockOf(chainId, address) }),
  readEthLocks: async (chainId: number, addresses: Address[]) =>
    addresses.map(address => ({ balance: mockLockOf(chainId, address) }))
}));
const mockAdvance = jest.fn(async (_id: string) => undefined);
const mockFollow = jest.fn(async (_id: string) => undefined);
jest.mock('./engine', () => ({
  advanceLoan: (id: string) => mockAdvance(id),
  followLateTrips: (id: string) => mockFollow(id)
}));

let now = Date.UTC(2027, 0, 1);
const stateOf = (market: BorrowMarketConfig): BorrowMarketState => ({
  market,
  ethPrice: 3_000n * 10n ** 8n,
  usdcPrice: 10n ** 8n,
  maxLtvBps: 8_000n,
  liquidationThresholdBps: 8_300n,
  liquidationPenaltyBps: 500n,
  borrowRate: 0.05,
  supplyRate: 0.02,
  availableUsdc: 10n ** 14n,
  takesLoans: true,
  readAt: now
});
const NOTHING = { collateralWei: 0n, debtUnits: 0n, idleEthWei: 0n, idleWethWei: 0n, idleUsdcUnits: 0n };
const positionOf = (change: Partial<LoanPosition> = {}): LoanPosition => ({
  ...NOTHING,
  collateralWei: ETH,
  debtUnits: 900_000_000n,
  readAt: now,
  ...change
});
const loanOf = (change: Partial<BorrowLoanRecord> = {}): BorrowLoanRecord => ({
  id: `${ACCOUNT}:0`,
  accountId: ACCOUNT,
  loanIndex: 0,
  address: mockAddressOf(0),
  marketId: TEST_BASE_MARKET.id,
  chainId: TEST_BASE_MARKET.chainId,
  phase: 'open',
  createdAt: now,
  updatedAt: now,
  borrowedUnits: '900000000',
  repaidUnits: '0',
  lastKnown: { collateralWei: ETH.toString(), debtUnits: '900000000', at: now - 60_000 },
  ...change
});
/** What the chains hold, by address and market id. All other places are empty. */
const chainHolds = (places: Record<string, Partial<LoanPosition>>) =>
  mockPositionsRead.mockImplementation(
    async queries =>
      new Map(
        queries.map(({ key, market, address }) => [
          key,
          { ...NOTHING, readAt: now, ...places[`${address}:${market.id}`] }
        ])
      )
  );

const withMarkets = (...markets: BorrowMarketConfig[]): BridgeConfigSnapshot => {
  const { config } = TEST_BRIDGE_CONFIG_SNAPSHOT;
  if (config === undefined || config === null) throw new Error('no test config');
  return { ...TEST_BRIDGE_CONFIG_SNAPSHOT, config: { ...config, borrow: { markets } } };
};
const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 30)));

beforeEach(async () => {
  jest.clearAllMocks();
  mockStorage.clear();
  now = Date.UTC(2027, 0, 1);
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockSnapshot = withMarkets(TEST_BASE_MARKET, TEST_ETHEREUM_MARKET);
  mockWallet = { status: WalletStatus.Ready, accounts: [{ publicKey: ACCOUNT, hdIndex: 0, evmAddress: '0x1' }] };
  mockMarketsRead.mockImplementation(async markets => new Map(markets.map(market => [market.id, stateOf(market)])));
  mockPositionsRead.mockImplementation(async queries => new Map(queries.map(({ key }) => [key, positionOf()])));
  mockCount.mockResolvedValue(0);
  mockLockOf.mockReturnValue(0n);
  _resetBorrowLiveForTest();
  await Repo.borrowLoans.clear();
  await Repo.transactions.clear();
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('the hooks', () => {
  it('gives the markets, and then the stored ones in the next session before any read ends', async () => {
    const first = renderHook(() => useBorrowMarkets());
    expect(first.result.current).toMatchObject({ states: [], isLoading: true });
    await waitFor(() => expect(first.result.current.states).toHaveLength(2));
    expect(first.result.current).toMatchObject({ isLoading: false, error: false });
    first.unmount();
    expect(mockStorage.has(BORROW_LIVE_KEY)).toBe(true);

    _resetBorrowLiveForTest();
    mockMarketsRead.mockImplementation(() => new Promise(() => undefined));
    const second = renderHook(() => useBorrowMarkets());
    await waitFor(() => expect(second.result.current.states).toHaveLength(2));
    expect(second.result.current.states[0]).toEqual(stateOf(TEST_BASE_MARKET));
  });

  it('keeps the old values when a read fails, and says so', async () => {
    const { result } = renderHook(() => useBorrowMarkets());
    await waitFor(() => expect(result.current.states).toHaveLength(2));
    mockMarketsRead.mockResolvedValue(new Map([[TEST_BASE_MARKET.id, stateOf(TEST_BASE_MARKET)]]));
    act(() => result.current.refetch());
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.states).toHaveLength(2);
    expect(result.current.isLoading).toBe(false);
  });

  it('is not loading when the document lists no market, and asks nothing', async () => {
    mockSnapshot = withMarkets();
    const { result } = renderHook(() => useBorrowMarkets());
    await settle();
    expect(result.current).toMatchObject({ states: [], isLoading: false, error: false });
    expect(mockMarketsRead).not.toHaveBeenCalled();
  });

  it('gives the loans of the account with their live values', async () => {
    await Repo.borrowLoans.bulkAdd([
      loanOf(),
      loanOf({ id: `${ACCOUNT}:1`, loanIndex: 1, createdAt: now + 1, marketId: TEST_ETHEREUM_MARKET.id }),
      loanOf({ id: 'account-b:0', accountId: 'account-b' })
    ]);
    const { result } = renderHook(() => useBorrowLoans());
    expect(result.current.isLoading).toBe(true);
    await waitFor(() => expect(result.current.loans[0]?.position).not.toBeNull());
    expect(result.current.loans.map(({ loan }) => loan.id)).toEqual([`${ACCOUNT}:1`, `${ACCOUNT}:0`]);
    expect(result.current.loans[1]).toMatchObject({ market: TEST_BASE_MARKET, position: positionOf(), stale: false });
    expect(mockPositionsRead).toHaveBeenCalledTimes(1);

    await settle();
    mockPositionsRead.mockResolvedValue(new Map());
    act(() => result.current.refetch());
    await waitFor(() => expect(result.current.loans[1]?.stale).toBe(true));
    expect(result.current.loans[1]?.position).toEqual(positionOf());
  });

  it('shows ETH in The Compact after a stopped operation', async () => {
    mockLockOf.mockReturnValue(7n);
    await Repo.borrowLoans.bulkAdd([
      loanOf({ phase: 'refused' }),
      loanOf({ id: `${ACCOUNT}:1`, loanIndex: 1, createdAt: now - 1 })
    ]);
    const { result } = renderHook(() => useBorrowLoans());
    await waitFor(() => expect(result.current.loans[0]?.lockedWei).toBe(7n));
    expect(result.current.loans[1]?.lockedWei).toBeUndefined();
    expect(mockLockOf).toHaveBeenCalledTimes(1);
  });

  it('reads nothing while its page is not on screen', async () => {
    await Repo.borrowLoans.add(loanOf());
    const wrapper = ({ children }: PropsWithChildren) => (
      <PageActiveContext.Provider value={false}>{children}</PageActiveContext.Provider>
    );
    const { result } = renderHook(() => ({ ...useBorrowMarkets(), ...useBorrowLoans() }), { wrapper });
    await waitFor(() => expect(result.current.loans).toHaveLength(1));
    await settle();
    expect(mockMarketsRead).not.toHaveBeenCalled();
    expect(mockPositionsRead).not.toHaveBeenCalled();
  });

  it('gives the next address after the records, and then the one that no chain knows', async () => {
    await Repo.borrowLoans.add(loanOf());
    chainHolds({ [`${mockAddressOf(1)}:${TEST_BASE_MARKET.id}`]: { idleEthWei: 1n } });
    let answer = () => undefined;
    const chain = new Promise<void>(resolve => {
      answer = () => {
        resolve();
        return undefined;
      };
    });
    mockCount.mockImplementation(async (_chain, address) => {
      await chain;
      return address === mockAddressOf(2) ? 1 : 0;
    });
    const { result } = renderHook(() => useNextBorrowAddress(ACCOUNT));
    await waitFor(() => expect(result.current).toBe(mockAddressOf(1)));
    answer();
    await waitFor(() => expect(result.current).toBe(mockAddressOf(3)));
  });
});

describe('a forced sale while the wallet is closed', () => {
  it('gives one notice from the alarm, and none when the wallet opens later', async () => {
    const sink = jest.fn();
    useAlertsStore.getState().reset();
    setAlertsRuntimeContext({ accountPublicKey: null, network: 'mainnet', locked: false });
    registerPlatformNotificationSink(sink);
    await Repo.borrowLoans.add(loanOf());
    mockPositionsRead.mockImplementation(
      async queries =>
        new Map(queries.map(({ key }) => [key, positionOf({ collateralWei: ETH / 2n, debtUnits: 200_000_000n })]))
    );

    await checkBorrowLoans();
    expect((await getLoan(loanOf().id))?.sale).toMatchObject({ paidUnits: '700000000', seen: false });
    expect(sink).toHaveBeenCalledTimes(1);

    now += 10 * 60_000;
    await refreshBorrowLoans(await allLoans());
    await checkBorrowLoans();
    expect(sink).toHaveBeenCalledTimes(1);
    expect(getBorrowLive().positions.size).toBe(1);

    // A second sale is a new notice, and only one of the two readers gives it.
    now += 10 * 60_000;
    mockPositionsRead.mockImplementation(
      async queries =>
        new Map(queries.map(({ key }) => [key, positionOf({ collateralWei: ETH / 4n, debtUnits: 50_000_000n })]))
    );
    await Promise.all([refreshBorrowLoans(await allLoans()), checkBorrowLoans()]);
    await refreshBorrowLoans(await allLoans());
    expect(sink).toHaveBeenCalledTimes(2);
    expect((await getLoan(loanOf().id))?.sale?.paidUnits).toBe('850000000');
    registerPlatformNotificationSink(null);
  });
});

describe('BorrowWatcher', () => {
  // The scan for unknown loans is complete.
  beforeEach(() => markScanned(ACCOUNT, [TEST_BASE_MARKET, TEST_ETHEREUM_MARKET].map(scanPlaceOf)));

  it('makes no request and no timer for a wallet with no loan', async () => {
    const timer = jest.spyOn(globalThis, 'setInterval');
    render(<BorrowWatcher />);
    await settle();
    await settle();
    expect(timer.mock.calls.filter(([, ms]) => ms === BORROW_ADVANCE_MS || ms === BORROW_LOOK_MS)).toEqual([]);
    expect(mockMarketsRead).not.toHaveBeenCalled();
    expect(mockPositionsRead).not.toHaveBeenCalled();
    expect(mockCount).not.toHaveBeenCalled();
    expect(mockAdvance).not.toHaveBeenCalled();
  });

  it('does nothing while the wallet is locked', async () => {
    mockWallet.status = WalletStatus.Locked;
    await Repo.borrowLoans.add(loanOf());
    render(<BorrowWatcher />);
    await settle();
    expect(mockPositionsRead).not.toHaveBeenCalled();
  });

  it('looks at an open loan, and continues only a loan with an operation that runs', async () => {
    const operation: BorrowLoanRecord['operation'] = {
      id: 'op',
      kind: 'more',
      status: 'running',
      step: 'execute',
      createdAt: now,
      updatedAt: now
    };
    await Repo.borrowLoans.bulkAdd([loanOf(), loanOf({ id: `${ACCOUNT}:1`, loanIndex: 1, operation })]);
    render(<BorrowWatcher />);
    await waitFor(() => expect(mockAdvance).toHaveBeenCalledWith(`${ACCOUNT}:1`));
    await waitFor(() => expect(mockPositionsRead).toHaveBeenCalledTimes(1));
    expect(mockAdvance).not.toHaveBeenCalledWith(`${ACCOUNT}:0`);
  });

  it('forgets a loan that was closed long ago', async () => {
    await Repo.borrowLoans.add(loanOf({ phase: 'closed', closedAt: now - 72 * 60 * 60_000 }));
    render(<BorrowWatcher />);
    await settle();
    expect(mockPositionsRead).not.toHaveBeenCalled();
  });

  it('looks at a loan that was closed long ago while one of its trips can still arrive', async () => {
    const closedAt = now - 72 * 60 * 60_000;
    await Repo.borrowLoans.add(loanOf({ phase: 'closed', closedAt, openedAt: 1, lateTrips: [{ rowId: 'send' }] }));
    chainHolds({ [`${mockAddressOf(0)}:${TEST_BASE_MARKET.id}`]: { idleUsdcUnits: 400_000_000n } });
    render(<BorrowWatcher />);
    await waitFor(() => expect(mockFollow).toHaveBeenCalledWith(loanOf().id));
    expect(await getLoan(loanOf().id)).toMatchObject({ phase: 'ended' });
  });
});

describe('the recovery', () => {
  const MARKETS = [TEST_BASE_MARKET, TEST_ETHEREUM_MARKET];

  it('finds each loan in its market, and stops after five addresses that were never used', async () => {
    chainHolds({
      [`${mockAddressOf(0)}:${TEST_ETHEREUM_MARKET.id}`]: { collateralWei: ETH, debtUnits: 900n },
      // Some dust on the other chain must not choose the market.
      [`${mockAddressOf(0)}:${TEST_BASE_MARKET.id}`]: { idleEthWei: 1n },
      [`${mockAddressOf(2)}:${TEST_BASE_MARKET.id}`]: { collateralWei: ETH },
      [`${mockAddressOf(3)}:${TEST_BASE_MARKET.id}`]: { idleEthWei: ETH },
      [`${mockAddressOf(6)}:${TEST_BASE_MARKET.id}`]: { idleUsdcUnits: 5_000_000n },
      // Some cents stay after most loans. They cannot pay their own trip.
      [`${mockAddressOf(4)}:${TEST_BASE_MARKET.id}`]: { idleUsdcUnits: 320_000n }
    });
    // A closed loan: it made transactions and holds nothing.
    mockCount.mockImplementation(async (_chain, address) => (address === mockAddressOf(1) ? 4 : 0));
    mockLockOf.mockImplementation((chainId, address) =>
      address === mockAddressOf(7) && chainId === TEST_BASE_MARKET.chainId ? 9n : 0n
    );
    expect(await recoverBorrowLoans(ACCOUNT, MARKETS)).toBe(5);
    const loans = (await allLoans()).sort((a, b) => a.loanIndex - b.loanIndex);
    expect(loans.map(({ loanIndex, phase, marketId }) => [loanIndex, phase, marketId])).toEqual([
      [0, 'open', TEST_ETHEREUM_MARKET.id],
      [2, 'ended', TEST_BASE_MARKET.id],
      [3, 'refused', TEST_BASE_MARKET.id],
      [6, 'ended', TEST_BASE_MARKET.id],
      [7, 'ended', TEST_BASE_MARKET.id]
    ]);
    expect(loans[0]).toMatchObject({ recovered: true, lastKnown: { debtUnits: '900' }, address: mockAddressOf(0) });
    // Three batches of five, each with one read of all markets.
    expect(mockPositionsRead).toHaveBeenCalledTimes(3);
  });

  it('ends when a node says that every address is in use', async () => {
    chainHolds({});
    mockCount.mockResolvedValue(1);
    await expect(recoverBorrowLoans(ACCOUNT, MARKETS)).rejects.toThrow('cannot be read now');
    expect(await allLoans()).toEqual([]);
  });

  it('keeps the record that the wallet has', async () => {
    await Repo.borrowLoans.add(loanOf({ openPrice: '5' }));
    chainHolds({ [`${mockAddressOf(0)}:${TEST_BASE_MARKET.id}`]: { collateralWei: ETH, debtUnits: 900n } });
    expect(await recoverBorrowLoans(ACCOUNT, MARKETS)).toBe(0);
    expect(await getLoan(loanOf().id)).toMatchObject({ openPrice: '5', borrowedUnits: '900000000' });
  });
});

describe('the one scan of each account', () => {
  const live = () => true;
  const basePlace = scanPlaceOf(TEST_BASE_MARKET);
  const ethereumPlace = scanPlaceOf(TEST_ETHEREUM_MARKET);
  const aLoan = { [`${mockAddressOf(0)}:${TEST_BASE_MARKET.id}`]: { collateralWei: ETH, debtUnits: 5n } };
  const marks = () => mockStorage.get(BORROW_SCAN_KEY);
  /** Time passes, and the work that it started ends. The test database runs on the real timers. */
  const pass = (ms: number) =>
    act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
      for (let round = 0; round < 50; round += 1) await new Promise(resolve => realSetTimeout(resolve, 1));
    });
  const startWallet = async () => {
    const view = render(<BorrowWatcher />);
    await pass(0);
    return view;
  };

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'Date', 'performance'] });
    mockStorage.clear();
    chainHolds(aLoan);
  });

  it.each([
    ['a recovery phrase', { evmAddress: '0x1', hdIndex: 0, guardianNoteRecoveryPending: true }],
    ['a private key', { evmAddress: '0x1', hdIndex: 0 }],
    ['a wallet file with no transaction rows', { evmAddress: '0x1', hdIndex: 2 }],
    ['an old restore that has no EVM address yet', { hdIndex: 0 }]
  ])('finds the loan of an account from %s', async (_way, account) => {
    mockWallet = { ...mockWallet, seedPhraseStatus: 'stored', accounts: [{ publicKey: ACCOUNT, ...account }] };
    await startWallet();
    // Nothing is read while the wallet starts.
    expect(mockPositionsRead).not.toHaveBeenCalled();
    await pass(BORROW_SCAN_DELAY_MS);
    expect(await getLoan(`${ACCOUNT}:0`)).toMatchObject({ phase: 'open', recovered: true });
    expect(marks()).toEqual({ done: { [ACCOUNT]: [basePlace, ethereumPlace] } });
  });

  it('does not scan an account that has no EVM key, so it cannot sign for a loan', async () => {
    mockWallet = { ...mockWallet, seedPhraseStatus: 'stored', accounts: [{ publicKey: ACCOUNT, hdIndex: -1 }] };
    await startWallet();
    await pass(10 * BORROW_SCAN_DELAY_MS);
    expect(mockPositionsRead).not.toHaveBeenCalled();
    expect(marks()).toBeUndefined();
  });

  it('marks a new wallet with no request', async () => {
    await noteNewWallet();
    await startWallet();
    await pass(BORROW_SCAN_DELAY_MS);
    expect(mockPositionsRead).not.toHaveBeenCalled();
    expect(mockCount).not.toHaveBeenCalled();
    expect(marks()).toEqual({ done: { [ACCOUNT]: [basePlace, ethereumPlace] } });
  });

  it('scans when the note of a new wallet is old', async () => {
    await noteNewWallet();
    now += 60 * 60_000;
    expect(await runBorrowScans([ACCOUNT], live)).toBe(true);
    expect(await allLoans()).toHaveLength(1);
    expect(marks()).toEqual({ done: { [ACCOUNT]: [basePlace, ethereumPlace] } });
  });

  it('tries a failed scan again with backoff, and marks it only when it is complete', async () => {
    mockPositionsRead.mockResolvedValueOnce(new Map());
    await startWallet();
    await pass(BORROW_SCAN_DELAY_MS);
    expect(mockPositionsRead).toHaveBeenCalledTimes(1);
    expect(marks()).toBeUndefined();
    await pass(10_000);
    expect(marks()).toEqual({ done: { [ACCOUNT]: [basePlace, ethereumPlace] } });
    expect(await allLoans()).toHaveLength(1);
  });

  it('does not mark a scan that failed after its first addresses', async () => {
    mockCount.mockImplementation(async (_chain, address) => {
      if (address === mockAddressOf(7)) throw new Error('no answer');
      return 0;
    });
    expect(await runBorrowScans([ACCOUNT], live)).toBe(false);
    expect(marks()).toBeUndefined();
    // What it found stays, and the next scan goes on.
    expect(await allLoans()).toHaveLength(1);
    mockCount.mockResolvedValue(0);
    expect(await runBorrowScans([ACCOUNT], live)).toBe(true);
    expect(await allLoans()).toHaveLength(1);
  });

  it('marks nothing when the wallet locks during the scan', async () => {
    let unlocked = true;
    mockCount.mockImplementation(async () => {
      unlocked = false;
      return 0;
    });
    await runBorrowScans([ACCOUNT], () => unlocked);
    expect(marks()).toBeUndefined();
    expect(await allLoans()).toEqual([]);
  });

  it('makes no request and no timer at the second start', async () => {
    chainHolds({});
    const first = await startWallet();
    await pass(BORROW_SCAN_DELAY_MS);
    expect(marks()).toEqual({ done: { [ACCOUNT]: [basePlace, ethereumPlace] } });
    first.unmount();
    mockPositionsRead.mockClear();
    mockCount.mockClear();
    const timer = jest.spyOn(globalThis, 'setTimeout');
    await startWallet();
    await pass(60_000);
    expect(mockPositionsRead).not.toHaveBeenCalled();
    expect(mockCount).not.toHaveBeenCalled();
    expect(timer.mock.calls.filter(([, ms]) => ms === BORROW_SCAN_DELAY_MS)).toEqual([]);
  });

  it('scans again when the config adds a market on a new chain, also while the wallet is open', async () => {
    mockSnapshot = withMarkets(TEST_BASE_MARKET);
    chainHolds({ [`${mockAddressOf(1)}:${TEST_ETHEREUM_MARKET.id}`]: { collateralWei: ETH, debtUnits: 7n } });
    await startWallet();
    await pass(BORROW_SCAN_DELAY_MS);
    expect(marks()).toEqual({ done: { [ACCOUNT]: [basePlace] } });
    expect(await allLoans()).toEqual([]);

    mockSnapshot = withMarkets(TEST_BASE_MARKET, TEST_ETHEREUM_MARKET);
    await act(async () => publishMockBridgeSnapshot());
    await pass(BORROW_SCAN_DELAY_MS);
    expect(marks()).toEqual({ done: { [ACCOUNT]: [basePlace, ethereumPlace] } });
    expect(await allLoans()).toMatchObject([{ loanIndex: 1, marketId: TEST_ETHEREUM_MARKET.id, phase: 'open' }]);
  });

  it('asks nothing and marks nothing while the config has no Borrow market', async () => {
    mockSnapshot = withMarkets();
    await startWallet();
    await pass(10 * BORROW_SCAN_DELAY_MS);
    expect(await runBorrowScans([ACCOUNT], live)).toBe(true);
    expect(mockPositionsRead).not.toHaveBeenCalled();
    expect(marks()).toBeUndefined();
  });
});
