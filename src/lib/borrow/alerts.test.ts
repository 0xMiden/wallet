import { registerPlatformNotificationSink, setAlertsRuntimeContext } from 'lib/alerts/dispatcher';
import { useAlertsStore } from 'lib/alerts/store';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';

import { BORROW_TOLD_KEY, tellBorrowNotices } from './alert-delivery';
import { borrowNotices, type BorrowToldRecord, clearSafeLoans, toldRecordOf, withTold } from './alerts';
import type { BorrowLoan, BorrowLoanView, BorrowMarketState, BorrowOperation } from './types';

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
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getEffectiveNetworkName: () => 'mainnet'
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

const marketState = (ethUsd: number): BorrowMarketState => ({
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

const LOAN_ID = 'account-a:0';
const loan: BorrowLoan = {
  id: LOAN_ID,
  accountId: 'account-a',
  loanIndex: 0,
  address: ADDRESS,
  marketId: market.id,
  chainId: market.chainId,
  phase: 'open',
  createdAt: 1,
  updatedAt: 1,
  borrowedUnits: '1600000000',
  repaidUnits: '0'
};
const operation: BorrowOperation = {
  id: 'operation',
  kind: 'repay',
  status: 'running',
  step: 'send',
  createdAt: 1,
  updatedAt: 1
};

// 1 ETH locked and 1,600 USDC owed at a line of 80%: other people can sell the ETH at $2,000.
const view = (ethUsd: number, over: Partial<BorrowLoan> = {}, more: Partial<BorrowLoanView> = {}): BorrowLoanView => ({
  loan: { ...loan, ...over },
  market,
  position: {
    collateralWei: 10n ** 18n,
    debtUnits: 1_600_000_000n,
    idleEthWei: 0n,
    idleWethWei: 0n,
    idleUsdcUnits: 0n,
    readAt: 1
  },
  state: marketState(ethUsd),
  stale: false,
  ...more
});
const SAFE = 2700;
const NEAR_THE_LINE = 2410; // 17%
const LOW = 2250; // 11%
const URGENT = 2100; // 4%
const noDebt = {
  collateralWei: 10n ** 17n,
  debtUnits: 0n,
  idleEthWei: 0n,
  idleWethWei: 0n,
  idleUsdcUnits: 0n,
  readAt: 1
};

const kindsOf = (views: BorrowLoanView[], told: BorrowToldRecord = {}) =>
  borrowNotices(views, told).map(({ kind }) => kind);

describe('borrowNotices', () => {
  it('tells about a loan under 15% of room, and more urgently under 8%', () => {
    expect(kindsOf([view(SAFE)])).toEqual([]);
    expect(kindsOf([view(NEAR_THE_LINE)])).toEqual([]);
    expect(kindsOf([view(LOW)])).toEqual(['low']);
    expect(kindsOf([view(URGENT)])).toEqual(['urgent']);
  });

  it('tells once for each level, and never goes back from urgent to low', () => {
    const low: BorrowToldRecord = { [LOAN_ID]: { room: 'low' } };
    const urgent: BorrowToldRecord = { [LOAN_ID]: { room: 'urgent' } };
    expect(kindsOf([view(LOW)], low)).toEqual([]);
    expect(kindsOf([view(URGENT)], low)).toEqual(['urgent']);
    expect(kindsOf([view(URGENT)], urgent)).toEqual([]);
    expect(kindsOf([view(LOW)], urgent)).toEqual([]);
  });

  it.each(['send', 'arrive', 'execute'] as const)('still tells while a repayment is in %s', step => {
    expect(kindsOf([view(LOW, { operation: { ...operation, step } })])).toEqual(['low']);
  });

  it('gives nothing for old values, or for values that are not read yet', () => {
    expect(kindsOf([view(URGENT, {}, { stale: true })])).toEqual([]);
    expect(kindsOf([view(URGENT, {}, { position: null })])).toEqual([]);
    expect(kindsOf([view(URGENT, {}, { state: null })])).toEqual([]);
  });

  it('tells about each forced sale that the user has not seen', () => {
    const sale = { ethWei: '1', paidUnits: '1', at: 50, seen: false };
    const sold = view(SAFE, { sale, operation: { ...operation, step: 'arrive' } });
    const [notice] = borrowNotices([sold], {});
    expect(notice).toMatchObject({ kind: 'sale', loanId: LOAN_ID, accountId: 'account-a', saleAt: 50 });
    if (!notice) throw new Error('no notice');
    const told = withTold({}, notice);
    expect(kindsOf([sold], told)).toEqual([]);
    expect(kindsOf([view(SAFE, { sale: { ...sale, at: 60 } })], told)).toEqual(['sale']);
    expect(kindsOf([view(SAFE, { sale: { ...sale, seen: true } })])).toEqual([]);
  });

  it.each([
    ['take', 'execute'],
    ['return', 'return'],
    ['return', 'unlock']
  ] as const)('gives nothing when a %s in %s lowers the ETH with no sale on the loan', (kind, step) => {
    const less = view(
      SAFE,
      {
        phase: 'closing',
        lastKnown: { collateralWei: '1000000000000000000', debtUnits: '0', at: 1 },
        operation: { ...operation, kind, step }
      },
      { position: noDebt, lockedWei: 9n * 10n ** 17n }
    );
    expect(kindsOf([less])).toEqual([]);
  });
});

describe('clearSafeLoans', () => {
  const told: BorrowToldRecord = { [LOAN_ID]: { room: 'urgent', saleAt: 50 } };

  it('forgets the level once the loan is safe, and keeps the sale', () => {
    const cleared = clearSafeLoans([view(SAFE)], told);
    expect(cleared).toEqual({ [LOAN_ID]: { saleAt: 50 } });
    expect(kindsOf([view(LOW)], cleared)).toEqual(['low']);
  });

  it('forgets the level of a loan with no debt and of a closed loan', () => {
    expect(clearSafeLoans([view(LOW, {}, { position: noDebt })], told)[LOAN_ID]?.room).toBeUndefined();
    expect(clearSafeLoans([view(LOW, { phase: 'closed' }, { position: null })], told)[LOAN_ID]?.room).toBeUndefined();
  });

  it('changes nothing near the line, or with old or missing values', () => {
    expect(clearSafeLoans([view(NEAR_THE_LINE)], told)).toBe(told);
    expect(clearSafeLoans([view(SAFE, {}, { stale: true })], told)).toBe(told);
    expect(clearSafeLoans([view(SAFE, {}, { position: null })], told)).toBe(told);
    expect(clearSafeLoans([], told)).toBe(told);
  });
});

it('reads a stored record and drops what has another shape', () => {
  expect(toldRecordOf(null)).toEqual({});
  expect(toldRecordOf({ a: { room: 'low', saleAt: 5 }, b: 'text', c: { room: 'calm', saleAt: '5' } })).toEqual({
    a: { room: 'low', saleAt: 5 },
    c: { room: undefined, saleAt: undefined }
  });
});

describe('tellBorrowNotices', () => {
  const sink = jest.fn();

  beforeEach(() => {
    mockStorage.clear();
    sink.mockClear();
    useAlertsStore.getState().reset();
    setAlertsRuntimeContext({ accountPublicKey: 'account-a', network: 'mainnet', locked: false });
    registerPlatformNotificationSink(sink);
  });
  afterEach(() => registerPlatformNotificationSink(null));

  it('shows one notification that opens the loan, and not again for the same level', async () => {
    await tellBorrowNotices([view(LOW)]);
    await tellBorrowNotices([view(LOW)]);

    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink.mock.calls[0][0]).toMatchObject({
      title: 'Your loan needs attention',
      severity: 'caution',
      category: 'wallet',
      route: `/earn/borrow/${LOAN_ID}`
    });
    expect(mockStorage.get(BORROW_TOLD_KEY)).toEqual({ [LOAN_ID]: { room: 'low' } });
  });

  it('shows the more urgent level right after the first one', async () => {
    await tellBorrowNotices([view(LOW)]);
    await tellBorrowNotices([view(URGENT)]);

    expect(sink.mock.calls.map(([payload]) => payload.severity)).toEqual(['caution', 'urgent']);
  });

  it('shows a loan again that was safe in between', async () => {
    await tellBorrowNotices([view(LOW)]);
    await tellBorrowNotices([view(SAFE)]);
    await tellBorrowNotices([view(LOW)]);

    expect(sink).toHaveBeenCalledTimes(2);
  });

  it('shows a forced sale with no amount in its text', async () => {
    await tellBorrowNotices([view(SAFE, { sale: { ethWei: '1', paidUnits: '1', at: 50, seen: false } })]);

    expect(sink).toHaveBeenCalledTimes(1);
    const { title, body } = sink.mock.calls[0][0];
    expect(`${title} ${body}`).not.toMatch(/\d/);
  });

  it('tries again later when the user has alerts off', async () => {
    const { setPreferences } = useAlertsStore.getState();
    setPreferences({ enabled: false });
    await tellBorrowNotices([view(LOW)]);
    expect(sink).not.toHaveBeenCalled();
    expect(mockStorage.has(BORROW_TOLD_KEY)).toBe(false);

    setPreferences({ enabled: true });
    await tellBorrowNotices([view(LOW)]);
    expect(sink).toHaveBeenCalledTimes(1);
  });
});
