import { ITransactionStatus, type ITransaction } from 'lib/miden/db/types';
import type { TokenBalanceData } from 'lib/miden/front/balance';
import type { PortfolioObservation } from 'lib/miden/portfolio-observations';

import {
  computePerformance,
  loadPerformance,
  resolvePerformancePeriod,
  type PerformanceQuery,
  type PerformanceToken
} from './performance';
import { redactPrompt } from './redactor';

jest.mock('lib/miden/swap/tokens', () => ({
  canonicalFaucetId: (id: string) => id.toLowerCase(),
  normalizedFaucetId: (id: string) => id.toLowerCase(),
  priceSymbolFor: (_id: string, symbol: string) => symbol.toUpperCase(),
  tokenQuote: (_prices: unknown, id: string) =>
    id === 'faucet-eth'
      ? { price: 110, change24h: 0, percentageChange24h: 0, kind: 'market' }
      : id === 'faucet-usdcx'
        ? { price: 1, change24h: 0, percentageChange24h: 0, kind: 'fixed' }
        : id === 'faucet-test'
          ? { price: 1, change24h: 0, percentageChange24h: 0, kind: 'nominal' }
          : undefined
}));

const DAY = 86_400_000;
const NOW = new Date(2026, 9, 15, 12, 0).getTime();
const OCT_1 = new Date(2026, 9, 1).getTime();
const OCT_5 = new Date(2026, 9, 5).getTime();
const OCT_8 = new Date(2026, 9, 8).getTime();
const SEP_20 = new Date(2026, 8, 20).getTime();
const UNIT = 1_000_000n;

const query = (changes: Partial<PerformanceQuery> = {}): PerformanceQuery => ({
  op: 'query_performance',
  asset: null,
  window: 'last_30d',
  count: null,
  unit: null,
  since_month: null,
  since_day: null,
  focus: 'overall',
  ...changes
});

let rowId = 0;
const row = (at: number, changes: Partial<ITransaction>): ITransaction => ({
  id: `tx-${++rowId}`,
  type: 'consume',
  accountId: 'account-a',
  status: ITransactionStatus.Completed,
  initiatedAt: at / 1000 - 5,
  completedAt: at / 1000,
  displayMessage: '',
  displayIcon: 'DEFAULT',
  ...changes
});

const eth = (heldNow: bigint): PerformanceToken => ({
  key: 'faucet-eth',
  symbol: 'ETH',
  decimals: 6,
  heldNow,
  priceNow: 110,
  historySymbol: 'ETH'
});
const usdcx = (heldNow: bigint): PerformanceToken => ({
  key: 'faucet-usdcx',
  symbol: 'USDCX',
  decimals: 6,
  heldNow,
  priceNow: 1
});
const ETH_HISTORY = new Map([
  [
    'ETH',
    [
      { time: OCT_1, value: 100 },
      { time: OCT_8, value: 105 }
    ]
  ]
]);
const october = { startMs: OCT_1, endMs: NOW, clipped: false };

describe('resolvePerformancePeriod', () => {
  const start = (changes: Partial<PerformanceQuery>, first?: number) =>
    resolvePerformancePeriod(query(changes), NOW, first);

  it('resolves calendar periods in local time', () => {
    expect(start({ window: 'prev_month' })).toEqual({
      startMs: new Date(2026, 8, 1).getTime(),
      endMs: OCT_1,
      clipped: false
    });
    expect(start({ window: 'this_week' }).startMs).toBe(new Date(2026, 9, 12).getTime());
    expect(start({ window: 'today' }).startMs).toBe(new Date(2026, 9, 15).getTime());
    expect(start({ window: 'this_month' }).startMs).toBe(OCT_1);
    expect(start({ window: 'this_year' }).startMs).toBe(new Date(2026, 0, 1).getTime());
    expect(start({ window: 'last_24h' }).startMs).toBe(NOW - DAY);
    expect(start({ window: 'last_7d' }).startMs).toBe(NOW - 7 * DAY);
    expect(start({ window: 'last_30d' }).startMs).toBe(NOW - 30 * DAY);
  });

  it('counts back whole units and falls back to 30 days for a count it cannot read', () => {
    expect(start({ window: 'last_n', count: 3, unit: 'month' }).startMs).toBe(new Date(2026, 6, 15, 12, 0).getTime());
    expect(start({ window: 'last_n', count: 2, unit: 'week' }).startMs).toBe(NOW - 14 * DAY);
    expect(start({ window: 'last_n', count: 90, unit: 'day' }).startMs).toBe(NOW - 90 * DAY);
    expect(start({ window: 'last_n', count: null, unit: 'day' }).startMs).toBe(NOW - 30 * DAY);
    expect(start({ window: 'last_n', count: 0, unit: 'week' }).startMs).toBe(NOW - 30 * DAY);
  });

  it('takes the most recent past occurrence of a date and keeps it inside its month', () => {
    expect(start({ window: 'since_date', since_month: 3, since_day: 3 }).startMs).toBe(new Date(2026, 2, 3).getTime());
    expect(start({ window: 'since_date', since_month: 12, since_day: 3 }).startMs).toBe(
      new Date(2025, 11, 3).getTime()
    );
    expect(start({ window: 'since_date', since_month: 2, since_day: 31 }).startMs).toBe(
      new Date(2026, 1, 28).getTime()
    );
    expect(start({ window: 'since_date', since_month: 10, since_day: null }).startMs).toBe(OCT_1);
    expect(start({ window: 'since_date', since_month: null, since_day: null }).startMs).toBe(NOW - 30 * DAY);
  });

  it('starts all time at the first activity and clips anything older than a year', () => {
    expect(start({ window: 'all_time' }, SEP_20)).toEqual({ startMs: SEP_20, endMs: NOW, clipped: false });
    expect(start({ window: 'all_time' }, NOW - 800 * DAY)).toEqual({
      startMs: NOW - 365 * DAY,
      endMs: NOW,
      clipped: true
    });
    expect(start({ window: 'last_n', count: 24, unit: 'month' }).clipped).toBe(true);
  });
});

describe('computePerformance', () => {
  it('separates money added from the change prices made, with a time-weighted percent', () => {
    const result = computePerformance({
      period: october,
      nowMs: NOW,
      focus: 'overall',
      tokens: [eth(2n * UNIT), usdcx(500n * UNIT)],
      rows: [
        row(SEP_20, { faucetId: 'faucet-eth', amount: UNIT }),
        row(OCT_5, { faucetId: 'faucet-usdcx', amount: 500n * UNIT }),
        row(OCT_8, { faucetId: 'faucet-eth', amount: UNIT })
      ],
      history: ETH_HISTORY
    });
    expect(result.mode).toBe('value');
    expect(result.startValue).toBeCloseTo(100);
    expect(result.endValue).toBeCloseTo(720);
    expect(result.deposits).toBeCloseTo(605);
    expect(result.withdrawals).toBeCloseTo(0);
    expect(result.change).toBeCloseTo(15);
    // Modified Dietz: 15 / (100 + 500 * 10/14 + 105 * 7/14).
    expect(result.changePct).toBeCloseTo((15 / (100 + (500 * 10) / 14 + 105 * 0.5)) * 100);
    expect(result.movers).toEqual([{ symbol: 'ETH', change: expect.closeTo(15), pricePct: expect.closeTo(10) }]);
    expect(result.series.length).toBeGreaterThanOrEqual(3);
    expect(result.series[0]).toEqual({ at: OCT_1, value: expect.closeTo(100) });
    expect(result.series.at(-1)).toEqual({ at: NOW, value: expect.closeTo(720) });
    expect(result.notes).toEqual([]);
  });

  it('keeps both legs of a swap inside the portfolio, and counts them for one token', () => {
    const rows = [
      row(SEP_20, { faucetId: 'faucet-eth', amount: UNIT }),
      row(OCT_8, { type: 'swap', faucetId: 'faucet-eth', amount: UNIT }),
      row(OCT_8 + 1000, {
        faucetId: 'faucet-usdcx',
        amount: 105n * UNIT,
        extraInputs: { swapOrderTxId: 'tx-swap', swapSettleKind: 'fill' }
      })
    ];
    const input = { period: october, nowMs: NOW, focus: 'overall' as const, rows, history: ETH_HISTORY };
    const whole = computePerformance({ ...input, tokens: [eth(0n), usdcx(105n * UNIT)] });
    expect(whole.deposits).toBeCloseTo(0);
    expect(whole.withdrawals).toBeCloseTo(0);
    expect(whole.change).toBeCloseTo(5);
    expect(whole.movers).toEqual([{ symbol: 'ETH', change: expect.closeTo(5), pricePct: expect.closeTo(10) }]);

    const one = computePerformance({
      ...input,
      tokens: [eth(0n), usdcx(105n * UNIT)],
      assetKeys: new Set(['faucet-eth'])
    });
    expect(one.assetSymbol).toBe('ETH');
    expect(one.withdrawals).toBeCloseTo(105);
    expect(one.change).toBeCloseTo(5);
    expect(one.amounts).toEqual([{ symbol: 'ETH', decimals: 6, start: UNIT, end: 0n }]);
  });

  it('counts a fee as a cost inside the change and reports it apart from money sent', () => {
    const result = computePerformance({
      period: october,
      nowMs: NOW,
      focus: 'overall',
      tokens: [eth(490_000n)],
      rows: [
        row(SEP_20, { faucetId: 'faucet-eth', amount: UNIT }),
        row(OCT_8, {
          type: 'send',
          faucetId: 'faucet-eth',
          amount: 500_000n,
          feeFaucetId: 'faucet-eth',
          feeAmount: 10_000n
        })
      ],
      history: ETH_HISTORY
    });
    expect(result.startValue).toBeCloseTo(100);
    expect(result.withdrawals).toBeCloseTo(52.5);
    expect(result.fees).toBeCloseTo(1.05);
    expect(result.change).toBeCloseTo(6.4);
  });

  it('names tokens it cannot price and leaves them out of the figures', () => {
    const result = computePerformance({
      period: october,
      nowMs: NOW,
      focus: 'overall',
      tokens: [eth(UNIT), { key: 'faucet-foo', symbol: 'FOO', decimals: 6, heldNow: 9n * UNIT }],
      rows: [row(SEP_20, { faucetId: 'faucet-eth', amount: UNIT })],
      history: ETH_HISTORY
    });
    expect(result.endValue).toBeCloseTo(110);
    expect(result.notes).toEqual([{ kind: 'unpriced', symbols: ['FOO'] }]);
  });

  it('shows token amounts then and now when nothing has a USD price', () => {
    const result = computePerformance({
      period: october,
      nowMs: NOW,
      focus: 'overall',
      tokens: [{ key: 'faucet-miden', symbol: 'MIDEN', decimals: 6, heldNow: 1450n * UNIT }],
      rows: [
        row(SEP_20, { faucetId: 'faucet-miden', amount: 1200n * UNIT }),
        row(OCT_8, { faucetId: 'faucet-miden', amount: 250n * UNIT })
      ],
      history: new Map()
    });
    expect(result.mode).toBe('amounts');
    expect(result.amounts).toEqual([{ symbol: 'MIDEN', decimals: 6, start: 1200n * UNIT, end: 1450n * UNIT }]);
  });

  it('marks missing history when later activity explains more than the balance holds', () => {
    const result = computePerformance({
      period: october,
      nowMs: NOW,
      focus: 'overall',
      tokens: [eth(UNIT / 2n)],
      rows: [row(OCT_8, { faucetId: 'faucet-eth', amount: UNIT }), row(OCT_5, { type: 'send' })],
      history: ETH_HISTORY
    });
    expect(result.startValue).toBe(0);
    expect(result.notes).toContainEqual({ kind: 'historyGap' });
  });

  it('says when the history on this device starts inside the period, and when it was clipped', () => {
    const result = computePerformance({
      period: { ...october, clipped: true },
      nowMs: NOW,
      focus: 'overall',
      tokens: [eth(UNIT)],
      rows: [row(OCT_8, { faucetId: 'faucet-eth', amount: UNIT })],
      history: ETH_HISTORY,
      firstActivityMs: OCT_8
    });
    expect(result.notes).toEqual([{ kind: 'historyStart', at: OCT_8 }, { kind: 'clipped' }]);
  });

  it('has nothing to compare for a wallet with no tokens', () => {
    expect(
      computePerformance({ period: october, nowMs: NOW, focus: 'overall', tokens: [], rows: [], history: new Map() })
        .mode
    ).toBe('empty');
  });
});

describe('loadPerformance', () => {
  const balances: TokenBalanceData[] = [
    {
      tokenId: 'faucet-eth',
      tokenSlug: 'ETH',
      balance: 2,
      balanceBaseUnits: '2000000',
      fiatPrice: 110,
      change24h: 0,
      metadata: { symbol: 'ETH', name: 'Ether', decimals: 6 }
    },
    {
      tokenId: 'faucet-test',
      tokenSlug: 'TST',
      balance: 5,
      balanceBaseUnits: '5000000',
      fiatPrice: 1,
      change24h: 0,
      metadata: { symbol: 'TST', name: 'Test', decimals: 6 }
    }
  ];
  const scope = { accountId: 'account-a', network: 'mainnet', rpcUrl: 'https://rpc.test' };
  const rows = [row(SEP_20, { faucetId: 'faucet-eth', amount: 2n * UNIT })];

  it('reads history for each priced token over a timeframe that reaches the start', async () => {
    const readHistory = jest.fn(async () => ETH_HISTORY.get('ETH')!);
    const { map } = redactPrompt('how did my portfolio do last month', { contacts: [] });
    const result = await loadPerformance(query({ window: 'prev_month' }), {
      scope,
      balances,
      tokenPrices: {},
      map,
      nowMs: NOW,
      readAccountTransactions: async () => rows,
      readHistory
    });
    expect(readHistory).toHaveBeenCalledTimes(1);
    expect(readHistory).toHaveBeenCalledWith('ETH', '1Y');
    expect(result.mode).toBe('value');
    expect(result.startMs).toBe(new Date(2026, 8, 1).getTime());
    expect(result.endMs).toBe(OCT_1);
    // A nominal test-network price is no USD price.
    expect(result.notes).toContainEqual({ kind: 'unpriced', symbols: ['TST'] });

    await loadPerformance(query({ window: 'last_7d' }), {
      scope,
      balances,
      tokenPrices: {},
      map,
      nowMs: NOW,
      readAccountTransactions: async () => rows,
      readHistory
    });
    expect(readHistory).toHaveBeenLastCalledWith('ETH', '1W');
  });

  it('falls back to recorded values when no price history loads', async () => {
    const observation = (capturedAt: number, value: string): PortfolioObservation => ({
      ...scope,
      currency: 'USD',
      bucket: capturedAt,
      capturedAt,
      value,
      coverage: 'complete',
      coverageKey: 'k'
    });
    const result = await loadPerformance(query({ window: 'this_month' }), {
      scope,
      balances: balances.slice(0, 1),
      tokenPrices: {},
      map: redactPrompt('how is my portfolio doing this month', { contacts: [] }).map,
      nowMs: NOW,
      readAccountTransactions: async () => rows,
      readHistory: async () => [],
      readObservations: async () => [
        observation(OCT_1 + DAY, '200'),
        observation(OCT_5, '260'),
        observation(OCT_8, '180'),
        observation(NOW - DAY, '230')
      ]
    });
    expect(result.mode).toBe('recorded');
    expect(result.startValue).toBe(200);
    expect(result.endValue).toBe(230);
    expect(result.change).toBe(30);
    expect(result.changePct).toBeCloseTo(15);
    expect(result.series.map(point => point.value)).toEqual([200, 260, 180, 230]);
    expect(result.notes).toContainEqual({ kind: 'recorded' });
  });

  it('answers for one token the user named', async () => {
    const { map } = redactPrompt('how has my ETH done this month', { contacts: [] });
    const result = await loadPerformance(query({ window: 'this_month', asset: 'ETH' }), {
      scope,
      balances,
      tokenPrices: {},
      map,
      nowMs: NOW,
      readAccountTransactions: async () => rows,
      readHistory: async () => ETH_HISTORY.get('ETH')!
    });
    expect(result.assetSymbol).toBe('ETH');
    expect(result.startValue).toBeCloseTo(200);
    expect(result.endValue).toBeCloseTo(220);
    expect(result.notes).toEqual([]);
  });
});
