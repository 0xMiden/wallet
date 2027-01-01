import { registerPlatformNotificationSink, setAlertsRuntimeContext } from 'lib/alerts/dispatcher';
import { useAlertsStore } from 'lib/alerts/store';
import { BORROW_TOLD_KEY, tellBorrowNotices } from 'lib/borrow/alert-delivery';
import type { LoanPositionQuery } from 'lib/borrow/reads';
import type { BorrowLoan, BorrowMarketState, LoanPosition } from 'lib/borrow/types';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';

import { BORROW_NEXT_READ_KEY, checkBorrowLoans } from './borrow-loan-check';

const mockStorage = new Map<string, unknown>();
jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: async (keys: string[]) => Object.fromEntries(keys.map(key => [key, mockStorage.get(key)])),
    set: async (items: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(items)) mockStorage.set(key, value);
    },
    remove: async (keys: string[]) => {
      for (const key of keys) mockStorage.delete(key);
    }
  })
}));

const mockLoans = jest.fn<Promise<BorrowLoan[]>, []>();
jest.mock('lib/miden/repo', () => ({ borrowLoans: { toArray: () => mockLoans() } }));

const mockOrder: string[] = [];
const mockInitConfig = jest.fn(async () => {
  mockOrder.push('config');
});
jest.mock('lib/remote-config/runtime', () => ({
  ...jest.requireActual('lib/remote-config/runtime'),
  initBridgeConfig: () => mockInitConfig()
}));
const mockMarket = jest.fn<BorrowMarketConfig | null, [string]>();
jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual('lib/remote-config/values'),
  selectBorrowMarket: (_config: unknown, id: string) => mockMarket(id)
}));

const mockMarkets = jest.fn<Promise<Map<string, BorrowMarketState>>, [readonly BorrowMarketConfig[]]>();
const mockPositions = jest.fn<Promise<Map<string, LoanPosition>>, [readonly LoanPositionQuery[]]>();
jest.mock('lib/borrow/reads', () => ({
  readBorrowMarkets: (markets: readonly BorrowMarketConfig[]) => mockMarkets(markets),
  readLoanPositions: (queries: readonly LoanPositionQuery[]) => mockPositions(queries)
}));

const ADDRESS = '0x1111111111111111111111111111111111111111';
const market: BorrowMarketConfig = {
  id: 'aave-base',
  name: 'Aave',
  protocol: 'aave-v3',
  chainId: 8453,
  pool: ADDRESS,
  collateral: { symbol: 'ETH', contractAddress: ADDRESS },
  loan: { symbol: 'USDC', contractAddress: ADDRESS },
  swapRouter: ADDRESS,
  borrowEnabled: true
};
const stateAt = (ethUsd: number): BorrowMarketState => ({
  market,
  ethPrice: BigInt(ethUsd) * 10n ** 8n,
  usdcPrice: 10n ** 8n,
  maxLtvBps: 7500n,
  liquidationThresholdBps: 8000n,
  liquidationPenaltyBps: 500n,
  borrowRate: 0.04,
  supplyRate: 0.01,
  availableUsdc: 10n ** 12n,
  takesLoans: true,
  readAt: 1
});
const loanOf = (over: Partial<BorrowLoan> = {}): BorrowLoan => ({
  id: 'account-a:0',
  accountId: 'account-a',
  loanIndex: 0,
  address: ADDRESS,
  marketId: market.id,
  chainId: market.chainId,
  phase: 'open',
  createdAt: 1,
  updatedAt: 1,
  borrowedUnits: '1600000000',
  repaidUnits: '0',
  ...over
});
// Other people can sell the ETH of this position at an ETH price of $2,000.
const position: LoanPosition = {
  collateralWei: 10n ** 18n,
  debtUnits: 1_600_000_000n,
  idleEthWei: 0n,
  idleWethWei: 0n,
  idleUsdcUnits: 0n,
  readAt: 1
};
const SAFE = 2700;
const NEAR_THE_LINE = 2410; // 17%
const LOW = 2250; // 11%

const MINUTE = 60_000;
const START = Date.UTC(2027, 0, 1);
const sink = jest.fn();
let now = START;

const ethAt = (ethUsd: number) => mockMarkets.mockResolvedValue(new Map([[market.id, stateAt(ethUsd)]]));
const alarmAt = async (minute: number) => {
  now = START + minute * MINUTE;
  await checkBorrowLoans();
};

beforeEach(() => {
  jest.clearAllMocks();
  mockStorage.clear();
  mockOrder.length = 0;
  now = START;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  useAlertsStore.getState().reset();
  setAlertsRuntimeContext({ accountPublicKey: null, network: 'mainnet', locked: false });
  registerPlatformNotificationSink(sink);
  mockLoans.mockResolvedValue([loanOf()]);
  mockMarket.mockReturnValue(market);
  mockPositions.mockImplementation(async queries => {
    mockOrder.push('positions');
    return new Map(queries.map(({ key }) => [key, position]));
  });
  ethAt(SAFE);
});
afterEach(() => {
  registerPlatformNotificationSink(null);
  jest.restoreAllMocks();
});

describe('checkBorrowLoans', () => {
  it.each([
    ['no loan', []],
    ['only loans with no debt', [loanOf({ phase: 'closed' }), loanOf({ phase: 'closing' }), loanOf({ phase: 'ended' })]]
  ])('with %s, makes one database read and nothing else', async (_name, loans) => {
    mockLoans.mockResolvedValue(loans);
    await alarmAt(0);

    expect(mockLoans).toHaveBeenCalledTimes(1);
    expect(mockInitConfig).not.toHaveBeenCalled();
    expect(mockMarkets).not.toHaveBeenCalled();
    expect(mockPositions).not.toHaveBeenCalled();
    expect(mockStorage.size).toBe(0);
  });

  it('loads the config before the chain reads, and reads all loans in one call', async () => {
    const other = loanOf({ id: 'account-b:0', accountId: 'account-b' });
    mockLoans.mockResolvedValue([loanOf(), other]);
    await alarmAt(0);

    expect(mockOrder).toEqual(['config', 'positions']);
    expect(mockMarkets).toHaveBeenCalledWith([market]);
    expect(mockPositions.mock.calls[0]?.[0].map(({ key }) => key)).toEqual(['account-a:0', 'account-b:0']);
  });

  it('reads a safe loan every 5 minutes', async () => {
    for (let minute = 0; minute <= 10; minute += 1) await alarmAt(minute);
    expect(mockPositions).toHaveBeenCalledTimes(3);
    expect(sink).not.toHaveBeenCalled();
  });

  it('reads a loan under 20% of room every minute, and a safe one beside it still every 5 minutes', async () => {
    const risky = loanOf({ id: 'account-b:0', accountId: 'account-b' });
    mockLoans.mockResolvedValue([loanOf(), risky]);
    mockPositions.mockImplementation(
      async queries =>
        new Map(
          queries.map(({ key }) => [key, key === risky.id ? position : { ...position, collateralWei: 2n * 10n ** 18n }])
        )
    );
    ethAt(NEAR_THE_LINE);
    for (let minute = 0; minute <= 5; minute += 1) await alarmAt(minute);

    const keys = mockPositions.mock.calls.map(([queries]) => queries.map(({ key }) => key));
    expect(keys).toEqual([
      ['account-a:0', risky.id],
      [risky.id],
      [risky.id],
      [risky.id],
      [risky.id],
      ['account-a:0', risky.id]
    ]);
  });

  it('reads a loan again when the clock was set back', async () => {
    await alarmAt(600);
    await alarmAt(0);
    expect(mockPositions).toHaveBeenCalledTimes(2);
  });

  it('gives one notice for a loan and level, also when a page tells at the same time', async () => {
    ethAt(LOW);
    const page = { loan: loanOf(), market, position, state: stateAt(LOW), stale: false };
    await Promise.all([checkBorrowLoans(), tellBorrowNotices([page])]);
    await alarmAt(1);

    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink.mock.calls[0][0]).toMatchObject({ severity: 'caution', accountPublicKey: 'account-a' });
  });

  it.each([
    ['market', () => mockMarkets.mockResolvedValue(new Map())],
    ['position', () => mockPositions.mockResolvedValue(new Map())]
  ])('a failed %s read gives no notice, resets nothing, and is tried at the next alarm', async (_name, fail) => {
    const told = { 'account-a:0': { room: 'low' } };
    mockStorage.set(BORROW_TOLD_KEY, told);
    fail();
    await alarmAt(0);
    await alarmAt(1);

    expect(sink).not.toHaveBeenCalled();
    expect(mockStorage.get(BORROW_TOLD_KEY)).toEqual(told);
    expect(mockPositions).toHaveBeenCalledTimes(2);
  });

  it('makes no chain read for a market that the config does not list', async () => {
    mockMarket.mockReturnValue(null);
    await alarmAt(0);
    expect(mockMarkets).not.toHaveBeenCalled();
    expect(mockPositions).not.toHaveBeenCalled();
  });

  it('does not reject when the database fails, and checks again at the next alarm', async () => {
    mockLoans.mockRejectedValueOnce(new Error('no database'));
    await expect(checkBorrowLoans()).resolves.toBeUndefined();
    await alarmAt(1);
    expect(mockPositions).toHaveBeenCalledTimes(1);
  });

  it('runs one check at a time', async () => {
    await Promise.all([checkBorrowLoans(), checkBorrowLoans()]);
    expect(mockLoans).toHaveBeenCalledTimes(1);
  });

  it('tells about a sale that the recorder puts on the loan', async () => {
    const sale = { ethWei: '1', paidUnits: '1', at: 50, seen: false };
    const recordSale = jest.fn(async (loan: BorrowLoan) => ({ ...loan, sale }));
    await checkBorrowLoans(recordSale);

    expect(recordSale).toHaveBeenCalledWith(loanOf(), position);
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink.mock.calls[0][0]).toMatchObject({ title: 'Some of your ETH was sold' });
  });

  it('still gives the room notice when the recorder fails', async () => {
    ethAt(LOW);
    await checkBorrowLoans(() => Promise.reject(new Error('locked')));
    expect(sink).toHaveBeenCalledTimes(1);
  });

  it('keeps no time for a loan that is gone', async () => {
    await alarmAt(0);
    mockLoans.mockResolvedValue([loanOf({ id: 'account-b:0' })]);
    await alarmAt(1);
    expect(Object.keys(Object(mockStorage.get(BORROW_NEXT_READ_KEY)))).toEqual(['account-b:0']);
  });
});
