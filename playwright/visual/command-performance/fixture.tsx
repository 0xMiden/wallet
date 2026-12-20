import type { PerformanceResult } from '../../../src/lib/command-ai/performance';

export const hapticLight = () => undefined;
export const useUserVisibleError = () => undefined;

const DAY = 86_400_000;
const at = (month: number, day: number) => new Date(2026, month - 1, day).getTime();

/** A smooth synthetic value line from `from` to `to` with `swing` of movement, `points` long. */
const line = (startMs: number, endMs: number, from: number, to: number, swing: number, points = 30) =>
  Array.from({ length: points }, (_, index) => {
    const share = index / (points - 1);
    return {
      at: startMs + share * (endMs - startMs),
      value: from + (to - from) * share + swing * Math.sin(share * 9) * Math.sin(share * Math.PI)
    };
  });

const base = {
  assetSymbol: null,
  changePct: null,
  deposits: 0,
  withdrawals: 0,
  fees: 0,
  movers: [],
  amounts: [],
  notes: []
};

// Illustrative figures only: the harness renders the production card, never a wallet.
export const PERFORMANCE_CASES: Record<string, PerformanceResult> = {
  prev_month: {
    ...base,
    mode: 'value',
    startMs: at(10, 1),
    endMs: at(11, 1),
    startValue: 3820,
    endValue: 4454.5,
    change: 124.5,
    changePct: 3.2,
    deposits: 510,
    fees: 0.42,
    series: line(at(10, 1), at(11, 1), 3820, 4454.5, 90),
    movers: [
      { symbol: 'ETH', change: 98, pricePct: 4.1 },
      { symbol: 'BTC', change: 38.5, pricePct: 2.2 },
      { symbol: 'MIDEN', change: -12, pricePct: -6.3 }
    ],
    notes: [{ kind: 'unpriced', symbols: ['ZORK'] }]
  },
  last_30d: {
    ...base,
    mode: 'value',
    startMs: at(11, 29) - 30 * DAY,
    endMs: at(11, 29),
    startValue: 4540.7,
    endValue: 4454.5,
    change: -86.2,
    changePct: -1.9,
    series: line(at(11, 29) - 30 * DAY, at(11, 29), 4540.7, 4454.5, 160),
    movers: [
      { symbol: 'BTC', change: 33.8, pricePct: 1.9 },
      { symbol: 'ETH', change: -120, pricePct: -7.9 }
    ]
  },
  this_year: {
    ...base,
    mode: 'value',
    startMs: at(1, 1),
    endMs: at(11, 29),
    startValue: 2892.1,
    endValue: 4454.5,
    change: 612.4,
    changePct: 18.7,
    deposits: 1200,
    withdrawals: 250,
    fees: 3.18,
    series: line(at(1, 1), at(11, 29), 2892.1, 4454.5, 380, 60),
    movers: [
      { symbol: 'ETH', change: 455.2, pricePct: 31.4 },
      { symbol: 'BTC', change: 190.6, pricePct: 12.8 },
      { symbol: 'MIDEN', change: -33.4, pricePct: -18.2 }
    ],
    notes: [{ kind: 'historyStart', at: at(2, 14) }]
  },
  steep_drop: {
    ...base,
    mode: 'value',
    startMs: at(10, 1),
    endMs: at(11, 2),
    startValue: 4000,
    endValue: 3000,
    change: -1000,
    series: Array.from({ length: 32 }, (_, index) => ({
      at: at(10, 1) + index * DAY,
      value: index < 16 ? 4000 : 3000
    }))
  },
  testnet: {
    ...base,
    mode: 'amounts',
    startMs: at(11, 1),
    endMs: at(11, 29),
    startValue: 0,
    endValue: 0,
    change: 0,
    series: [],
    amounts: [
      { symbol: 'MIDEN', decimals: 6, start: 1_200_000_000n, end: 1_450_000_000n },
      { symbol: 'TST', decimals: 6, start: 5_000_000n, end: 5_000_000n }
    ]
  }
};
