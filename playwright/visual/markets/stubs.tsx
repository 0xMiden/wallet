// Hermetic module stubs & rich cross-venue fixtures for Tier 1 Markets visual captures.
// Keep ZERO runtime imports from src/lib/* so aliased modules never cycle with Zustand stores.
import React, {
  AnchorHTMLAttributes,
  FC,
  ReactElement,
  ReactNode,
  useEffect,
  useMemo,
  useSyncExternalStore
} from 'react';

import BigNumber from 'bignumber.js';
import { mutate } from 'swr';
import type { PerpsInfoClient } from '../../../src/lib/perps/info-client';
import type { Address } from 'viem';

import type { IPredictionsTransfer } from '../../../src/lib/miden/db/types';
import type { PerpsBurnerSnapshot, PerpsMarket } from '../../../src/lib/perps/types';
import type { PredictionsFundingAdapter } from '../../../src/lib/predictions/funding/adapter';
import type {
  CandleBar,
  L2BookLevel,
  PredictionBurnerAccountSnapshot,
  PredictionMergedOrderBook,
  PredictionOutcomeMarket,
  PredictionQuestionGroup,
  PredictionSettledOutcome
} from '../../../src/lib/predictions/types';
import type { KlineSeries, TokenPriceInfo, TokenPrices } from '../../../src/lib/prices/binance';
import type { BridgeConfigSnapshot } from '../../../src/lib/remote-config/runtime';
import type { PerpsConfig, PredictionsConfig } from '../../../src/lib/remote-config/schema';

export type VisualFixtureMode = 'active' | 'onboarding' | 'loading' | 'predictions-loading' | 'closeOnly';
export type VisualGeoMode = 'full' | 'spot-only' | 'perps-only';

export const NOW_MS = Date.now() - 30_000;
export const DAY_MS = 86_400_000;
export const ACCOUNT_PUB = 'mm1fixtureaccount';
export const BURNER_0 = '0xFf1200000000000000000000000000000000E32d' as Address;

export function getVisualFixtureMode(): VisualFixtureMode {
  const mode = new URLSearchParams(window.location.search).get('state');
  if (
    mode === 'onboarding' ||
    mode === 'loading' ||
    mode === 'predictions-loading' ||
    mode === 'closeOnly' ||
    mode === 'active'
  ) {
    return mode;
  }
  return 'active';
}

export function getVisualGeoMode(): VisualGeoMode {
  const geo = new URLSearchParams(window.location.search).get('geo');
  if (geo === 'spot-only' || geo === 'perps-only') return geo;
  return 'full';
}

// --- Spot token fixtures (Miden + major assets) ---
export interface FixtureSwapToken {
  faucetId: string;
  symbol: string;
  decimals: number;
  priceSymbol?: string;
}

export const SPOT_FAUCET_MIDEN = 'mtst1midenfaucet000000000000001';
export const SPOT_FAUCET_USDCX = 'mtst1usdcxfaucet000000000000002';
export const SPOT_FAUCET_ETH = 'mtst1ethfaucet00000000000000003';
export const SPOT_FAUCET_BTC = 'mtst1btcfaucet00000000000000004';
export const SPOT_FAUCET_SOL = 'mtst1solfaucet00000000000000005';
export const SPOT_FAUCET_SUI = 'mtst1suifaucet00000000000000006';

export const FIXTURE_SWAP_TOKENS: FixtureSwapToken[] = [
  { faucetId: SPOT_FAUCET_MIDEN, symbol: 'MIDEN', decimals: 6, priceSymbol: 'MIDEN' },
  { faucetId: SPOT_FAUCET_USDCX, symbol: 'USDCx', decimals: 6, priceSymbol: 'USDC' },
  { faucetId: SPOT_FAUCET_ETH, symbol: 'ETH', decimals: 8, priceSymbol: 'ETH' },
  { faucetId: SPOT_FAUCET_BTC, symbol: 'BTC', decimals: 8, priceSymbol: 'BTC' },
  { faucetId: SPOT_FAUCET_SOL, symbol: 'SOL', decimals: 8, priceSymbol: 'SOL' },
  { faucetId: SPOT_FAUCET_SUI, symbol: 'SUI', decimals: 8, priceSymbol: 'SUI' }
];

export const FIXTURE_ALL_METADATA: Record<
  string,
  { symbol: string; name: string; decimals: number; scaleIsUnknown?: boolean }
> = {
  [SPOT_FAUCET_MIDEN]: { symbol: 'MIDEN', name: 'Miden', decimals: 6 },
  [SPOT_FAUCET_USDCX]: { symbol: 'USDCx', name: 'USDCx', decimals: 6 },
  [SPOT_FAUCET_ETH]: { symbol: 'ETH', name: 'Ethereum', decimals: 8 },
  [SPOT_FAUCET_BTC]: { symbol: 'BTC', name: 'Bitcoin', decimals: 8 },
  [SPOT_FAUCET_SOL]: { symbol: 'SOL', name: 'Solana', decimals: 8 },
  [SPOT_FAUCET_SUI]: { symbol: 'SUI', name: 'Sui', decimals: 8 }
};

export const FIXTURE_BALANCES = [
  {
    tokenId: SPOT_FAUCET_MIDEN,
    tokenSlug: 'MIDEN',
    metadata: FIXTURE_ALL_METADATA[SPOT_FAUCET_MIDEN],
    balance: 1850,
    balanceBaseUnits: '1850000000',
    fiatPrice: 1.42,
    change24h: 12.4
  },
  {
    tokenId: SPOT_FAUCET_USDCX,
    tokenSlug: 'USDCx',
    metadata: FIXTURE_ALL_METADATA[SPOT_FAUCET_USDCX],
    balance: 1250,
    balanceBaseUnits: '1250000000',
    fiatPrice: 1,
    change24h: 0
  },
  {
    tokenId: SPOT_FAUCET_ETH,
    tokenSlug: 'ETH',
    metadata: FIXTURE_ALL_METADATA[SPOT_FAUCET_ETH],
    balance: 0.45,
    balanceBaseUnits: '45000000',
    fiatPrice: 3520,
    change24h: 4.85
  },
  {
    tokenId: SPOT_FAUCET_BTC,
    tokenSlug: 'BTC',
    metadata: FIXTURE_ALL_METADATA[SPOT_FAUCET_BTC],
    balance: 0,
    balanceBaseUnits: '0',
    fiatPrice: 98420,
    change24h: 2.15
  },
  {
    tokenId: SPOT_FAUCET_SOL,
    tokenSlug: 'SOL',
    metadata: FIXTURE_ALL_METADATA[SPOT_FAUCET_SOL],
    balance: 0,
    balanceBaseUnits: '0',
    fiatPrice: 214.6,
    change24h: -3.4
  },
  {
    tokenId: SPOT_FAUCET_SUI,
    tokenSlug: 'SUI',
    metadata: FIXTURE_ALL_METADATA[SPOT_FAUCET_SUI],
    balance: 0,
    balanceBaseUnits: '0',
    fiatPrice: 4.18,
    change24h: 8.9
  }
];

function makePriceInfo(price: number, pct: number): TokenPriceInfo {
  return {
    kind: 'market',
    price,
    change24h: (price * pct) / 100,
    percentageChange24h: pct,
    observedAt: NOW_MS,
    provider: 'binance'
  };
}

export const FIXTURE_TOKEN_PRICES: TokenPrices = {
  MIDEN: makePriceInfo(1.42, 12.4),
  USDC: makePriceInfo(1.0, 0.01),
  ETH: makePriceInfo(3520, 4.85),
  BTC: makePriceInfo(98420, 2.15),
  SOL: makePriceInfo(214.6, -3.4),
  SUI: makePriceInfo(4.18, 8.9)
};

function makeSparkPoints(
  base: number,
  pct: number,
  symbol = 'MIDEN',
  count = 24
): Array<{ time: number; value: number }> {
  const seed = Array.from(symbol).reduce((acc, ch, idx) => acc + ch.charCodeAt(0) * (idx + 3), 0);
  const dir = pct >= 0 ? 1 : -1;
  const amp = Math.max(base * (0.014 + (seed % 5) * 0.003), 0.001);
  const phase = (seed % 11) * 0.55;
  const freq = 0.65 + (seed % 4) * 0.25;
  const start = NOW_MS - count * 3_600_000;
  return Array.from({ length: count }, (_, i) => {
    const progress = i / Math.max(1, count - 1);
    const wave = Math.sin(i * freq + phase) * amp * 0.72 + Math.cos(i * 1.35 + phase * 0.5) * amp * 0.3;
    const trend = dir * amp * 1.45 * (progress - 0.5);
    return {
      time: start + i * 3_600_000,
      value: Math.max(0.0001, base * (1 - pct / 200) + trend + wave)
    };
  });
}

// --- Perps market & account fixtures ---
export const FIXTURE_PERPS_MARKETS: PerpsMarket[] = [
  {
    assetIndex: 0,
    coin: 'BTC',
    szDecimals: 4,
    maxLeverage: 40,
    onlyIsolated: false,
    markPx: '98420',
    oraclePx: '98405',
    midPx: '98420',
    prevDayPx: '96200',
    change24hPct: 2.31,
    dayNtlVlm: '4250000000',
    openInterest: '8500',
    fundingRate: '0.000125',
    nextFundingTime: NOW_MS + 3_600_000
  },
  {
    assetIndex: 1,
    coin: 'ETH',
    szDecimals: 3,
    maxLeverage: 40,
    onlyIsolated: false,
    markPx: '3520',
    oraclePx: '3518',
    midPx: '3520',
    prevDayPx: '3357',
    change24hPct: 4.86,
    dayNtlVlm: '1920000000',
    openInterest: '92000',
    fundingRate: '0.000180',
    nextFundingTime: NOW_MS + 3_600_000
  },
  {
    assetIndex: 2,
    coin: 'SOL',
    szDecimals: 2,
    maxLeverage: 20,
    onlyIsolated: false,
    markPx: '214.6',
    oraclePx: '214.5',
    midPx: '214.6',
    prevDayPx: '222.15',
    change24hPct: -3.4,
    dayNtlVlm: '890000000',
    openInterest: '410000',
    fundingRate: '-0.000065',
    nextFundingTime: NOW_MS + 3_600_000
  },
  {
    assetIndex: 3,
    coin: 'HYPE',
    szDecimals: 2,
    maxLeverage: 10,
    onlyIsolated: false,
    markPx: '28.4',
    oraclePx: '28.35',
    midPx: '28.4',
    prevDayPx: '24.6',
    change24hPct: 15.45,
    dayNtlVlm: '540000000',
    openInterest: '2800000',
    fundingRate: '0.000310',
    nextFundingTime: NOW_MS + 3_600_000
  },
  {
    assetIndex: 4,
    coin: 'SUI',
    szDecimals: 1,
    maxLeverage: 10,
    onlyIsolated: false,
    markPx: '4.18',
    oraclePx: '4.17',
    midPx: '4.18',
    prevDayPx: '3.84',
    change24hPct: 8.85,
    dayNtlVlm: '310000000',
    openInterest: '14500000',
    fundingRate: '0.000095',
    nextFundingTime: NOW_MS + 3_600_000
  },
  {
    assetIndex: 5,
    coin: 'ARB',
    szDecimals: 1,
    maxLeverage: 10,
    onlyIsolated: false,
    markPx: '1.14',
    oraclePx: '1.14',
    midPx: '1.14',
    prevDayPx: '1.19',
    change24hPct: -4.2,
    dayNtlVlm: '185000000',
    openInterest: '22000000',
    fundingRate: '-0.000040',
    nextFundingTime: NOW_MS + 3_600_000
  }
];

export const FIXTURE_PERPS_MIDS: Record<string, string> = Object.fromEntries(
  FIXTURE_PERPS_MARKETS.map(m => [m.coin, m.markPx])
);

export const FIXTURE_PERPS_ACTIVE_SNAPSHOT: PerpsBurnerSnapshot = {
  burnerIndex: 0,
  address: BURNER_0,
  activated: true,
  accountValueUsd: '1485.40',
  withdrawableUsd: '820.15',
  clearinghouse: {
    marginSummary: {
      accountValue: '1485.40',
      totalNtlPos: '4921.00',
      totalRawUsd: '1485.40',
      totalMarginUsed: '492.10'
    },
    withdrawable: '820.15',
    assetPositions: [
      {
        type: 'oneWay',
        position: {
          coin: 'BTC',
          szi: '0.05',
          leverage: { type: 'cross', value: 10 },
          entryPx: '95400',
          positionValue: '4921.00',
          unrealizedPnl: '151.00',
          returnOnEquity: '0.306',
          liquidationPx: '81250',
          marginUsed: '492.10',
          maxLeverage: 40
        }
      }
    ]
  },
  openOrders: [
    {
      coin: 'ETH',
      side: 'B',
      limitPx: '3420',
      sz: '0.5',
      origSz: '0.5',
      oid: 901,
      timestamp: NOW_MS - 1_800_000
    }
  ],
  updatedAt: NOW_MS
};

export const FIXTURE_PERPS_EMPTY_SNAPSHOT: PerpsBurnerSnapshot = {
  burnerIndex: 0,
  address: BURNER_0,
  activated: false,
  accountValueUsd: '0',
  withdrawableUsd: '0',
  clearinghouse: null,
  openOrders: [],
  updatedAt: NOW_MS
};

// --- Predictions market & account fixtures ---
export const FIXTURE_MARKETS: PredictionOutcomeMarket[] = [
  {
    venue: 'hyperliquid-hip4',
    outcomeId: 101,
    title: 'Will BTC close above $100,000 on Dec 31?',
    shortLabel: 'BTC > $100k',
    description: 'Resolves Yes if BTC settles strictly above $100,000 USD on Dec 31.',
    category: 'crypto',
    sideSpecs: [
      {
        side: 0,
        label: 'Yes',
        shortLabel: 'Yes',
        encoding: 1010,
        coin: '#1010',
        balanceCoin: '+1010',
        assetId: 100_001_010
      },
      {
        side: 1,
        label: 'No',
        shortLabel: 'No',
        encoding: 1011,
        coin: '#1011',
        balanceCoin: '+1011',
        assetId: 100_001_011
      }
    ],
    yesPx: '0.64',
    noPx: '0.36',
    prevYesPx: '0.60',
    change24hPct: 6.7,
    dayNtlVlm: '1250000',
    midPx: '0.64',
    markPx: '0.64',
    settled: false,
    closeTime: NOW_MS + 14 * DAY_MS
  },
  {
    venue: 'hyperliquid-hip4',
    outcomeId: 102,
    questionId: 10,
    title: 'Fed Decision: Cut 25bps',
    shortLabel: 'Cut 25bps',
    description: 'FOMC policy rate resolution for Cut 25bps.',
    category: 'macro',
    sideSpecs: [
      {
        side: 0,
        label: 'Yes',
        shortLabel: 'Yes',
        encoding: 1020,
        coin: '#1020',
        balanceCoin: '+1020',
        assetId: 100_001_020
      },
      {
        side: 1,
        label: 'No',
        shortLabel: 'No',
        encoding: 1021,
        coin: '#1021',
        balanceCoin: '+1021',
        assetId: 100_001_021
      }
    ],
    yesPx: '0.58',
    noPx: '0.42',
    prevYesPx: '0.52',
    change24hPct: 11.5,
    dayNtlVlm: '780000',
    midPx: '0.58',
    markPx: '0.58',
    settled: false,
    closeTime: NOW_MS + 10 * DAY_MS
  },
  {
    venue: 'hyperliquid-hip4',
    outcomeId: 105,
    questionId: 10,
    title: 'Fed Decision: Hold Steady',
    shortLabel: 'Hold Steady',
    description: 'FOMC policy rate resolution for Hold Steady.',
    category: 'macro',
    sideSpecs: [
      {
        side: 0,
        label: 'Yes',
        shortLabel: 'Yes',
        encoding: 1050,
        coin: '#1050',
        balanceCoin: '+1050',
        assetId: 100_001_050
      },
      {
        side: 1,
        label: 'No',
        shortLabel: 'No',
        encoding: 1051,
        coin: '#1051',
        balanceCoin: '+1051',
        assetId: 100_001_051
      }
    ],
    yesPx: '0.35',
    noPx: '0.65',
    prevYesPx: '0.39',
    change24hPct: -10.3,
    dayNtlVlm: '540000',
    midPx: '0.35',
    markPx: '0.35',
    settled: false,
    closeTime: NOW_MS + 10 * DAY_MS
  },
  {
    venue: 'hyperliquid-hip4',
    outcomeId: 106,
    questionId: 10,
    title: 'Fed Decision: Hike 25bps',
    shortLabel: 'Hike 25bps',
    description: 'FOMC policy rate resolution for Hike 25bps.',
    category: 'macro',
    sideSpecs: [
      {
        side: 0,
        label: 'Yes',
        shortLabel: 'Yes',
        encoding: 1060,
        coin: '#1060',
        balanceCoin: '+1060',
        assetId: 100_001_060
      },
      {
        side: 1,
        label: 'No',
        shortLabel: 'No',
        encoding: 1061,
        coin: '#1061',
        balanceCoin: '+1061',
        assetId: 100_001_061
      }
    ],
    yesPx: '0.07',
    noPx: '0.93',
    prevYesPx: '0.09',
    change24hPct: -22.2,
    dayNtlVlm: '190000',
    midPx: '0.07',
    markPx: '0.07',
    settled: false,
    closeTime: NOW_MS + 10 * DAY_MS
  },
  {
    venue: 'hyperliquid-hip4',
    outcomeId: 103,
    title: 'Will ETH hit $4,200 this month?',
    shortLabel: 'ETH > $4.2k',
    description: 'Resolves Yes if ETH trades at or above $4,200 UTC.',
    category: 'crypto',
    sideSpecs: [
      {
        side: 0,
        label: 'Yes',
        shortLabel: 'Yes',
        encoding: 1030,
        coin: '#1030',
        balanceCoin: '+1030',
        assetId: 100_001_030
      },
      {
        side: 1,
        label: 'No',
        shortLabel: 'No',
        encoding: 1031,
        coin: '#1031',
        balanceCoin: '+1031',
        assetId: 100_001_031
      }
    ],
    yesPx: '0.46',
    noPx: '0.54',
    prevYesPx: '0.41',
    change24hPct: 12.2,
    dayNtlVlm: '620000',
    midPx: '0.46',
    markPx: '0.46',
    settled: false,
    closeTime: NOW_MS + 7 * DAY_MS
  },
  {
    venue: 'hyperliquid-hip4',
    outcomeId: 107,
    title: 'SOL flip BNB market cap in Q4?',
    shortLabel: 'SOL > BNB',
    description: 'Compares CoinGecko end-of-quarter circulating market caps.',
    category: 'crypto',
    sideSpecs: [
      {
        side: 0,
        label: 'Yes',
        shortLabel: 'Yes',
        encoding: 1070,
        coin: '#1070',
        balanceCoin: '+1070',
        assetId: 100_001_070
      },
      {
        side: 1,
        label: 'No',
        shortLabel: 'No',
        encoding: 1071,
        coin: '#1071',
        balanceCoin: '+1071',
        assetId: 100_001_071
      }
    ],
    yesPx: '0.31',
    noPx: '0.69',
    prevYesPx: '0.34',
    change24hPct: -8.8,
    dayNtlVlm: '410000',
    midPx: '0.31',
    markPx: '0.31',
    settled: false,
    closeTime: NOW_MS + 20 * DAY_MS
  }
];

export const FIXTURE_GROUPS: PredictionQuestionGroup[] = [
  {
    groupKey: 'q:10',
    questionId: 10,
    title: 'Federal Reserve December Rate Decision',
    category: 'macro',
    outcomes: [FIXTURE_MARKETS[1]!, FIXTURE_MARKETS[2]!, FIXTURE_MARKETS[3]!],
    totalDayNtlVlm: 1_510_000,
    settled: false
  },
  {
    groupKey: 'o:101',
    title: FIXTURE_MARKETS[0]!.title,
    category: 'crypto',
    outcomes: [FIXTURE_MARKETS[0]!],
    totalDayNtlVlm: 1_250_000,
    settled: false
  },
  {
    groupKey: 'o:103',
    title: FIXTURE_MARKETS[4]!.title,
    category: 'crypto',
    outcomes: [FIXTURE_MARKETS[4]!],
    totalDayNtlVlm: 620_000,
    settled: false
  },
  {
    groupKey: 'o:107',
    title: FIXTURE_MARKETS[5]!.title,
    category: 'crypto',
    outcomes: [FIXTURE_MARKETS[5]!],
    totalDayNtlVlm: 410_000,
    settled: false
  }
];

export function buildCandlesForMid(mid: number, count = 24): CandleBar[] {
  const stepMs = 3_600_000;
  const start = NOW_MS - count * stepMs;
  const bars: CandleBar[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = start + i * stepMs;
    const wave = Math.sin(i * 0.6) * (mid * 0.03);
    const o = Math.max(0.01, mid * 0.98 + wave);
    const c = Math.max(0.01, i === count - 1 ? mid : o * (i % 2 === 0 ? 1.012 : 0.992));
    const h = Math.max(o, c) * 1.015;
    const l = Math.max(0.01, Math.min(o, c) * 0.985);
    bars.push({
      t,
      T: t + stepMs - 1,
      s: 'BTC',
      i: '1h',
      o: o.toFixed(mid >= 100 ? 1 : 2),
      c: c.toFixed(mid >= 100 ? 1 : 2),
      h: h.toFixed(mid >= 100 ? 1 : 2),
      l: l.toFixed(mid >= 100 ? 1 : 2),
      v: String(800 + i * 35),
      n: 12 + (i % 6)
    });
  }
  return bars;
}

export function buildBookForMid(outcomeId: number, mid: number): PredictionMergedOrderBook {
  const yesBids: L2BookLevel[] = [];
  const yesAsks: L2BookLevel[] = [];
  const noBids: L2BookLevel[] = [];
  const noAsks: L2BookLevel[] = [];
  for (let lvl = 1; lvl <= 5; lvl += 1) {
    const bidPx = Math.max(0.01, mid - lvl * 0.01);
    const askPx = Math.min(0.99, mid + lvl * 0.01);
    const sz = String(50 + lvl * 35);
    yesBids.push({ px: bidPx.toFixed(2), sz, n: 1 });
    yesAsks.push({ px: askPx.toFixed(2), sz, n: 1 });
    noBids.push({ px: (1 - askPx).toFixed(2), sz, n: 1 });
    noAsks.push({ px: (1 - bidPx).toFixed(2), sz, n: 1 });
  }
  return { outcomeId, yesCoin: `#${outcomeId * 10}`, time: NOW_MS, yesBids, yesAsks, noBids, noAsks };
}

export const SETTLED_104: PredictionSettledOutcome = {
  outcomeId: 104,
  settledPxBySide: ['1', '0'],
  settleFractionSide0: 1,
  winningSide: 0,
  settledAt: NOW_MS - DAY_MS
};

export const ACTIVE_PREDICTIONS_SNAPSHOT: PredictionBurnerAccountSnapshot = {
  burnerIndex: 0,
  address: BURNER_0,
  userRole: 'user',
  activated: true,
  spotUsdcUsd: '215.00',
  spotUsdcAvailableUsd: '140.00',
  perpWithdrawableUsd: '0',
  perpAccountValueUsd: '0',
  outcomeSharesValueUsd: '32.00',
  clearinghouse: null,
  spotBalances: [{ coin: 'USDC', token: 0, total: '215.00', hold: '0' }],
  holdings: [
    {
      outcomeId: 101,
      side: 0,
      encoding: 1010,
      balanceCoin: '+1010',
      coin: '#1010',
      assetId: 100_001_010,
      shares: '50',
      holdShares: '0',
      availableShares: '50',
      markPx: '0.64',
      entryNtlUsd: '28.00',
      marketValueUsd: '32.00'
    }
  ],
  openOrders: [
    { coin: '#1010', side: 'B', limitPx: '0.58', sz: '15', origSz: '15', oid: 4001, timestamp: NOW_MS - 3_600_000 }
  ],
  updatedAt: NOW_MS
};

// --- Woozie navigation & location stubs ---
export const HistoryAction = { Pop: 'pop', Push: 'push', Replace: 'replace' } as const;
export const NavigationSource = { Unknown: 'unknown', User: 'user', Programmatic: 'programmatic' } as const;
type WoozieLocation = { pathname: string; search: string; hash?: string; state: null; trigger: string };
type WoozieTo =
  | string
  | { pathname?: string; search?: string; hash?: string }
  | ((lctn: WoozieLocation) => string | { pathname?: string; search?: string; hash?: string });

function resolveToUrl(to: WoozieTo, current: WoozieLocation): string {
  const resolved = typeof to === 'function' ? to(current) : to;
  if (typeof resolved === 'string') return resolved;
  return `${resolved.pathname ?? current.pathname}${resolved.search ?? ''}${resolved.hash ?? ''}`;
}

export function createLocationState(): WoozieLocation {
  const u = new URL(window.location.href);
  return { pathname: u.pathname, search: u.search, hash: u.hash, state: null, trigger: HistoryAction.Push };
}

export function createLocationUpdates(to: WoozieTo, lctn: WoozieLocation = createLocationState()): WoozieLocation {
  const url = resolveToUrl(to, lctn);
  const u = new URL(url, window.location.origin);
  return { pathname: u.pathname, search: u.search, hash: u.hash, state: null, trigger: HistoryAction.Push };
}

export function navigate(to: string | { pathname?: string; search?: string; hash?: string }) {
  const url =
    typeof to === 'string' ? to : `${to.pathname ?? window.location.pathname}${to.search ?? ''}${to.hash ?? ''}`;
  window.history.pushState(null, '', url);
  window.dispatchEvent(new Event('popstate'));
}
export function goBack() {
  window.history.back();
}
export function useLocation(): WoozieLocation {
  const href = useSyncExternalStore(
    fn => {
      window.addEventListener('popstate', fn);
      return () => window.removeEventListener('popstate', fn);
    },
    () => window.location.pathname + window.location.search
  );
  const u = new URL(href, window.location.origin);
  return { pathname: u.pathname, search: u.search, hash: u.hash, state: null, trigger: HistoryAction.Push };
}

export interface LinkProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  to: WoozieTo;
  replace?: boolean;
  testID?: string;
  testIDProperties?: Record<string, unknown>;
}
export const Link: FC<LinkProps> = ({
  to,
  replace: _replace,
  testID: _testID,
  testIDProperties: _testIDProperties,
  onClick,
  target,
  children,
  ...rest
}) => {
  const lctn = useLocation();
  const href = resolveToUrl(to, lctn);
  return (
    <a
      href={href}
      target={target}
      onClick={evt => {
        onClick?.(evt);
        if (!evt.defaultPrevented && evt.button === 0 && (!target || target === '_self')) {
          evt.preventDefault();
          navigate(href);
        }
      }}
      {...rest}
    >
      {children}
    </a>
  );
};

export const Redirect: FC<{ to: WoozieTo; push?: boolean; fallback?: ReactElement | null }> = ({
  to,
  fallback = null
}) => {
  const lctn = useLocation();
  useEffect(() => {
    navigate(resolveToUrl(to, lctn));
  }, [to, lctn]);
  return fallback;
};

export const Provider: FC<{ children?: ReactNode }> = ({ children }) => <>{children}</>;
export const Router = { createMap: (routes: unknown) => routes, resolve: () => null };

// --- Platform & Environment ---
export const IS_DEV_ENV = false;
export enum WindowType {
  Popup = 'popup',
  FullPage = 'fullPage',
  SidePanel = 'sidePanel',
  ConfirmWindow = 'confirmWindow'
}
export const useAppEnv = () => {
  const surface = new URLSearchParams(window.location.search).get('surface');
  return {
    windowType:
      surface === 'command' ? WindowType.FullPage : surface === 'extension' ? WindowType.SidePanel : WindowType.Popup,
    fullPage: surface === 'command',
    sidePanel: surface === 'extension',
    popup: surface !== 'command' && surface !== 'extension',
    confirmWindow: false
  };
};
export const useOptionalAppEnv = () => useAppEnv();
export const OpenInFullPage: FC = () => null;
export const isCapacitor = () => false;
export const hasExtensionRuntime = () => false;
export const reloadInPlace = () => undefined;
export const isExtension = () => {
  const s = new URLSearchParams(window.location.search).get('surface');
  return s === 'extension' || s === 'command';
};
export const isIOS = () => false;
export const isAndroid = () => false;
export const isMobile = () => !isExtension();
export const isTauri = () => false;
export const isDesktop = () => new URLSearchParams(window.location.search).get('surface') === 'command';
export const getPlatform = () =>
  isDesktop() ? ('desktop' as const) : isExtension() ? ('extension' as const) : ('mobile' as const);
export const platform = { isCapacitor, isExtension, isIOS, isAndroid, isMobile, isTauri, isDesktop, getPlatform };

// --- Hooks, Haptics, Telemetry, Storage ---
export const useBackWithFallback = () => () => goBack();
export const useHardwareProtector = () => ({ hasHardwareProtector: true });
export const hapticLight = async () => undefined;
export const hapticMedium = async () => undefined;
export const hapticHeavy = async () => undefined;
export const hapticSuccess = async () => undefined;
export const hapticWarning = async () => undefined;
export const hapticError = async () => undefined;
export const hapticSelection = async () => undefined;
export const hapticDragSnap = hapticMedium;
export const hapticBubbleAttach = hapticMedium;
export const hapticBubbleRelease = hapticHeavy;
export const useCloseOnBack = () => undefined;
export const useHideNavbarWhileOpen = () => undefined;
export const beginFlow = () => ({
  complete: () => undefined,
  step: () => undefined,
  cancel: () => undefined,
  fail: () => undefined
});
export const classifyError = () => 'unknown';
export const clearLegacyAnalyticsStorage = async () => undefined;
export const useUserVisibleError = () => undefined;
export const openExternalUrl = async () => undefined;
export const useHasUnreadActivity = (): boolean => new URLSearchParams(window.location.search).get('unread') !== '0';

const memStorage = new Map<string, unknown>();
export const getStorageProvider = () => ({
  get: async (keys: string[]) =>
    Object.fromEntries(keys.map(k => [k, memStorage.get(k)]).filter(([, v]) => v !== undefined)),
  set: async (obj: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(obj)) memStorage.set(k, v);
  },
  remove: async (keys: string[]) => {
    for (const k of keys) memStorage.delete(k);
  }
});
export const fetchFromStorage = async <T,>(key: string): Promise<T | null> =>
  (memStorage.get(key) as T | undefined) ?? null;
export const preloadStorage = async (keys: string[]): Promise<void> => {
  await Promise.all(
    keys.map(async key => {
      const value = await fetchFromStorage(key);
      await mutate(key, value, { revalidate: false });
    })
  );
};
export const putToStorage = async <T,>(key: string, value: T): Promise<void> => {
  memStorage.set(key, value);
};
export const inStorageTurn = async <T,>(_key: string, fn: () => Promise<T>): Promise<T> => fn();
export const onStorageChanged = () => () => undefined;
export const registerStorageReread = () => undefined;

// --- Miden Front, Balances, Swap Tokens, Prices, TokenList ---
export const useAccount = () => ({ publicKey: ACCOUNT_PUB, name: 'Main Wallet' });
export const useAllTokensBaseMetadata = () => FIXTURE_ALL_METADATA;
export const useAllBalances = () => ({
  data: FIXTURE_BALANCES,
  isLoading: false,
  readFailed: false,
  balanceRefreshFailed: false,
  balanceReadInFlight: false
});
export const useAllTokensRefresher = () => undefined;
export const useClaimableNotes = () => ({ data: [], isLoading: false });
export const isCurrentClaimableNotesRead = () => true;
export const useTrackedPosition = () => ({ position: undefined, trackingSince: 0 });
export const useMidenFaucetId = () => SPOT_FAUCET_MIDEN;
export const useHiddenTokens = () => ({
  loaded: true,
  canHide: () => true,
  isHidden: () => false,
  hide: async () => undefined,
  unhide: async () => undefined,
  hiddenError: null
});
export const useActivityClaimList = () => ({
  representedItems: [],
  listItems: [],
  renderPendingItem: () => null,
  isLoadingNotes: false
});
export const History: FC = () => (
  <div className="rounded-2xl bg-fill p-4 text-caption text-muted">No recent token transfers yet.</div>
);
export const WalletPostQuantumBadge: FC = () => null;

export const getSwapTokens = () => FIXTURE_SWAP_TOKENS;
export const getSwapPartners = (faucetId: string) => FIXTURE_SWAP_TOKENS.filter(t => t.faucetId !== faucetId);
export const getSwapTokenByFaucetId = (faucetId?: string) => FIXTURE_SWAP_TOKENS.find(t => t.faucetId === faucetId);
export const getSwapTokenBySymbol = (sym: string) =>
  FIXTURE_SWAP_TOKENS.find(t => t.symbol.toLowerCase() === sym.toLowerCase());
export const normalizedFaucetId = (id: string) => id.trim().toLowerCase();
export const canonicalFaucetId = normalizedFaucetId;
export const priceSymbolFor = (faucetId: string, symbol: string) => {
  const found = FIXTURE_SWAP_TOKENS.find(t => normalizedFaucetId(t.faucetId) === normalizedFaucetId(faucetId));
  return (found?.priceSymbol ?? FIXTURE_TOKEN_PRICES[symbol]) ? (found?.priceSymbol ?? symbol) : undefined;
};
export const strictPriceSymbolFor = priceSymbolFor;
export const quoteMayArrive = () => true;
export const useSwapTokens = () => FIXTURE_SWAP_TOKENS;

export const peekTokenSymbols = () => new Map(FIXTURE_SWAP_TOKENS.map(t => [t.faucetId, t.symbol]));
export const peekTokenDecimals = () => new Map(FIXTURE_SWAP_TOKENS.map(t => [t.faucetId, t.decimals]));
export const peekTokenPriceAssets = () =>
  new Map(FIXTURE_SWAP_TOKENS.filter(t => t.priceSymbol).map(t => [t.faucetId, t.priceSymbol!]));
export const peekDeclaredBasketFaucetIds = () => new Set<string>();
export const peekTokenPriceAllowlistSnapshot = () => ({
  priceAssets: peekTokenPriceAssets(),
  declaredBasketIds: peekDeclaredBasketFaucetIds()
});
export const useTokenVerification = (): 'verified' => 'verified';

function svgBadgeDataUri(bg: string, fg: string, glyph: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="32" fill="${bg}"/><text x="32" y="39" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="800" font-size="22" fill="${fg}">${glyph}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}
const LOGO_BY_FAUCET: Record<string, string> = {
  [SPOT_FAUCET_MIDEN]: svgBadgeDataUri('#FF5500', '#FFFFFF', 'M'),
  [SPOT_FAUCET_USDCX]: svgBadgeDataUri('#2775CA', '#FFFFFF', '$'),
  [SPOT_FAUCET_ETH]: svgBadgeDataUri('#627EEA', '#FFFFFF', 'E'),
  [SPOT_FAUCET_BTC]: svgBadgeDataUri('#F7931A', '#FFFFFF', 'B'),
  [SPOT_FAUCET_SOL]: svgBadgeDataUri('#14F195', '#0B0B0F', 'S'),
  [SPOT_FAUCET_SUI]: svgBadgeDataUri('#4DA2FF', '#FFFFFF', 'S')
};
const TOKEN_LOGOS = new Map(Object.entries(LOGO_BY_FAUCET));
export const useTokenLogoUri = (faucetId?: string) =>
  faucetId ? LOGO_BY_FAUCET[normalizedFaucetId(faucetId)] : undefined;

export const selectDisplayQuotes = (live: TokenPrices) => live;
export const useCachedDisplayQuotes = () => FIXTURE_TOKEN_PRICES;
export const useQuoteClock = () => undefined;
const FIXTURE_KLINE_RATES: Record<string, { price: number; percentageChange24h: number }> = {
  HYPE: { price: 28.4, percentageChange24h: 15.45 },
  ARB: { price: 1.14, percentageChange24h: -4.2 }
};

const cachedKlines = Object.fromEntries(
  Object.entries({ ...FIXTURE_KLINE_RATES, ...FIXTURE_TOKEN_PRICES }).map(([symbol, info]) => {
    const quote = FIXTURE_TOKEN_PRICES[symbol];
    const provider = quote?.kind === 'market' ? quote.provider : undefined;
    const key = provider ? `${symbol}:1D:${provider}` : `${symbol}:1D`;
    return [
      key,
      {
        fetchedAt: NOW_MS,
        series: { points: makeSparkPoints(info.price, info.percentageChange24h, symbol), stepMs: 3_600_000 }
      }
    ];
  })
);
memStorage.set('display_klines_v1', cachedKlines);

export const useDisplayKlines = (symbols: readonly string[] | undefined) =>
  useMemo(() => {
    const out = new Map<string, KlineSeries>();
    for (const sym of symbols ?? []) {
      const info = FIXTURE_TOKEN_PRICES[sym] ?? FIXTURE_KLINE_RATES[sym] ?? FIXTURE_TOKEN_PRICES.SOL!;
      out.set(sym, {
        points: makeSparkPoints(info.price, info.percentageChange24h, sym),
        stepMs: 3_600_000
      });
    }
    return out;
  }, [symbols]);

// --- Endpoints & Remote Config ---
export enum MIDEN_NETWORK_NAME {
  MAINNET = 'mainnet',
  TESTNET = 'testnet',
  DEVNET = 'devnet',
  LOCALNET = 'localnet'
}
export const DEFAULT_NETWORK = MIDEN_NETWORK_NAME.TESTNET;
export const NETWORK_STORAGE_ID = 'network_id';
export const ensureSdkWasmReady = async () => undefined;
export const getRpcEndpoint = () => 'https://rpc.testnet.miden.io';
export const getExplorerTxUrl = (id: string) => `https://testnet.midenscan.com/tx/${id}`;
export const getNetworkId = () => ({});
export const isOtherNetworkGuardian = () => false;
export const getGuardianOptionsForNetwork = () => [];
export const getGuardianEndpointsForNetwork = () => [];
export const MIDEN_METADATA = { decimals: 6, symbol: 'MIDEN', name: 'Miden' };
export const DEFAULT_TOKEN_METADATA = { decimals: 6, symbol: 'UNKNOWN', name: 'Unknown' };
export const DESKTOP_STORAGE_PREFIX = 'miden:';
export const ENDPOINT_OVERRIDE_STORAGE_KEY = 'endpoint_override';
export const createUrl = (base: string) => base;
export const listen = () => () => undefined;
export const openCommandHome = async () => undefined;
export const openInFullPage = async () => undefined;
export const openUrlInNewTab = async () => undefined;
export const AppEnvProvider: FC<{ children?: ReactNode }> = ({ children }) => <>{children}</>;
export const MidenProvider: FC<{ children?: ReactNode }> = ({ children }) => <>{children}</>;
export const useMidenContext = () => ({ ready: true, locked: false, hydrated: true });
export const useNetwork = () => ({ id: 'testnet', name: 'Testnet' });
export const useSetNetworkId = () => () => undefined;
export const useAllAccounts = () => [{ publicKey: ACCOUNT_PUB, name: 'Main Wallet' }];
export const request = async () => ({});
export const useStorage = <T,>(key: string, fallback: T) =>
  [(memStorage.get(key) as T | undefined) ?? fallback, async () => undefined] as const;
export const useLocalStorage = <T,>(_k: string, fallback: T) => [fallback, () => undefined] as const;
export const readLocalStorage = () => null;
export const writeLocalStorage = () => undefined;
export const inVerdictTurn = () => false;
export const rereadStorageCache = async () => undefined;
export const peekTokenLogos = () => TOKEN_LOGOS;
export const peekVerifiedFaucetIds = () => new Set(FIXTURE_SWAP_TOKENS.map(t => t.faucetId));
export const loadTokenLogos = async () => peekTokenLogos();
export const loadVerifiedFaucetIds = async () => peekVerifiedFaucetIds();
export const peekTokenBaskets = () => new Map();
export const loadTokenPriceAssets = async () => undefined;
export const ensureTokenPriceAssets = async () => 'ready' as const;
export const loadTokenFaucetsBySymbol = async () => ({});
export const preloadTokenList = async () => undefined;
export const isSwapPair = () => true;
export const getDefaultSwapPair = () => null;
export const tokenQuote = (_prices: TokenPrices, faucetId: string, symbol: string) => {
  const sym = priceSymbolFor(faucetId, symbol);
  return sym ? FIXTURE_TOKEN_PRICES[sym] : undefined;
};
export const marketLookupPending = () => false;
export const getPriceAssets = () =>
  new Map(FIXTURE_SWAP_TOKENS.filter(t => t.priceSymbol).map(t => [t.faucetId, t.priceSymbol!]));
export const getPriceSymbols = () => ['MIDEN', 'USDC', 'ETH', 'BTC', 'SOL', 'SUI'];
export const primeCachedDisplayQuotes = async () => undefined;
export const getTestNetworkNameKey = () => 'testnet';
export const isEndpointOverrideActive = () => false;
export const getActiveOverride = () => null;
export const hasCustomEndpointOverride = () => false;
export const isNoteTransportConfigured = () => false;
export const isFaucetConfigured = () => false;
export const getEffectiveDefaultGuardianEndpoint = () => 'https://guardian.testnet.miden.io';
export const getEffectiveGuardianUrl = () => 'https://guardian.testnet.miden.io';
export const getEffectiveFaucetApiUrl = () => 'https://faucet.testnet.miden.io';
export const getEffectiveFaucetUrl = () => 'https://faucet.testnet.miden.io';
export const epochArrivingTokenName = (s: string) => s;
export const evmUsdcLabel = () => 'USDC';
export const bridgeInSourceLabel = () => 'Bridge';
export const epochOutputIsBridgeUsdc = () => false;
export const isNewTransferTokenHeld = () => false;
export const initFeatureEligibility = async () => undefined;
export const initBridgeConfig = async () => undefined;
export const ensureBridgeConfig = async () => null;
export const ensureBridgeConfigForNetwork = async () => STATIC_BRIDGE_SNAPSHOT;
export const ensurePerpsBackendEligibility = async () => true;
export const ensurePredictionsBackendEligibility = async () => true;
export const runTrackedPerpsTransfer = async () => undefined;
export const fetchBurnerAccountSnapshot = async () => FIXTURE_PERPS_ACTIVE_SNAPSHOT;
export const isMissingEvmKeyError = () => false;
export const runSharedPerpsTransferReconcile = async () => undefined;
export const fetchPredictionBurnerAccountSnapshot = async () => ACTIVE_PREDICTIONS_SNAPSHOT;
export const getIntercom = () => null;
export const isWalletReadyNow = () => true;
export const selectIsLocked = () => false;
export const selectIsReady = () => true;
export const selectIsIdle = () => false;
export const reloadEndpointOverridesInSW = async () => undefined;
export const loadEndpointOverrides = async () => undefined;
export const whenEndpointOverridesLoaded = async () => undefined;
export const hasDeveloperNetworkChoice = () => false;
export const useSecretState = () => [null, () => undefined] as const;
export const getTokensBaseMetadata = async () => FIXTURE_ALL_METADATA;
export const searchAssets = () => [];
export const isNetworkChoiceOverride = () => false;
export const fetchTokenMetadata = async () => ({ base: DEFAULT_TOKEN_METADATA, detailed: {} });
export const isMidenAsset = () => true;
export const faucetMetadataOf = () => undefined;
export const prepareRecipientHistory = async () => undefined;
export const followEffectiveNetwork = () => () => undefined;
export const usePassiveStorage = <T,>(_k: string, fallback: T) => [fallback, async () => undefined] as const;
export const MIDEN_NETWORK_ENDPOINTS: Record<string, string> = { testnet: 'https://rpc.testnet.miden.io' };
export const MIDEN_NETWORKS: Array<{ id: string; name: string }> = [{ id: 'testnet', name: 'Testnet' }];
export const getEffectiveNoteTransportUrl = () => 'https://transport.testnet.miden.io';
export const getEffectiveProverUrl = () => 'https://prover.testnet.miden.io';
export const getBuiltInGuardianOptionsForNetwork = () => [];
export const midenTokenLabelFor = (_cfg: unknown, _id: string, fallback?: string) => fallback ?? 'MIDEN';
export const applyEndpointOverride = async () => undefined;
export const buildNetworkChoiceOverride = () => ({});
export const clearEndpointOverride = async () => undefined;
export const forgetDeveloperNetworkChoice = async () => undefined;
export const adoptEndpointState = () => undefined;
export const sameEndpointState = () => true;
export const useContacts = () => [];
export const buildDefaultOverrideFor = () => ({});
export const importDb = async () => undefined;
export const getEffectiveAllowNoGuardian = () => true;
export const hasSentToRecipient = async () => false;
export const useSwapPickerTokens = () => FIXTURE_SWAP_TOKENS;
export const swapAvailability = () => ({ enabled: true });

const fixtureVenueConfig = {
  isTestnet: true,
  platforms: { ios: true, android: true, extension: true, desktop: true },
  maxBuilderFeeBps: 0,
  termsVersion: '1'
};
export const FIXTURE_PERPS_CONFIG: PerpsConfig = {
  ...fixtureVenueConfig,
  apiUrl: 'https://perps.fixture.test',
  wsBaseUrl: 'wss://perps.fixture.test/ws',
  maxLeverage: 40
};
export const FIXTURE_PREDICTIONS_CONFIG: PredictionsConfig = {
  ...fixtureVenueConfig,
  apiUrl: 'https://predictions.fixture.test',
  wsBaseUrl: 'wss://predictions.fixture.test/ws',
  venue: 'hyperliquid-hip4',
  minOrderNotionalUsd: 10
};

export const STATIC_BRIDGE_SNAPSHOT: BridgeConfigSnapshot = {
  status: 'ready',
  network: 'testnet',
  config: {
    network: 'testnet',
    version: 1,
    'bridge-providers': { epoch: {}, agglayer: {}, usdcx: {} },
    supportedEvmChains: {},
    features: { earn: false, nearIntents: false, perps: true, predictions: true },
    perps: FIXTURE_PERPS_CONFIG,
    predictions: FIXTURE_PREDICTIONS_CONFIG
  },
  derived: null,
  lastFetch: null
};
export const useBridgeConfigSnapshot = () => STATIC_BRIDGE_SNAPSHOT;
export const useFeatureAvailability = () => ({ status: 'ready', allowed: true });
export const useAnyFeatureAvailability = () => ({ status: 'ready', allowed: true });
export const useBurnerShieldEnabled = () => false;
export const subscribeBridgeConfig = () => () => undefined;
export const getBridgeConfigSnapshot = () => STATIC_BRIDGE_SNAPSHOT;
export const getEffectiveNetworkName = () => 'testnet';
export const getEffectiveRpcUrl = () => 'https://rpc.testnet.miden.io';
export const getEffectiveExplorerUrl = () => 'https://testnet.midenscan.com';
export const getExplorerAccountUrl = (id: string) => `https://testnet.midenscan.com/account/${id}`;
export const getEffectiveFeeFaucetId = () => undefined;
export const subscribeEffectiveEndpoints = () => () => undefined;
export const getEndpointState = () => ({
  network: 'testnet',
  rpcUrl: 'https://rpc.testnet.miden.io',
  feeFaucetId: undefined
});
export const provenBadgeNetwork = () => 'testnet';
export const isRetiredTransferToken = () => false;
export const midenTokenLabel = (_cfg: unknown, _id: string, fallback: string) => fallback;
export const testnetTokenInfo = () => undefined;

// --- WalletStore & Repo ---
const walletStoreState = {
  status: 2,
  currentAccount: { publicKey: ACCOUNT_PUB, name: 'Main Wallet' },
  networks: [{ id: 'testnet', name: 'Testnet' }],
  selectedNetworkId: 'testnet',
  tokenPrices: FIXTURE_TOKEN_PRICES,
  tokenPricesStatus: 'ready' as const,
  tokenMetadataOverrides: {},
  assetsMetadata: FIXTURE_ALL_METADATA,
  tokensMetadata: FIXTURE_ALL_METADATA,
  balances: { [ACCOUNT_PUB]: FIXTURE_BALANCES },
  balancesLoading: { [ACCOUNT_PUB]: false },
  perpsCreateBurner: async () => ({ index: 1, address: BURNER_0, alias: 'Perps 2', createdAt: NOW_MS }),
  perpsRenameBurner: async (_pk: string, idx: number, alias: string) => [
    { index: idx, address: BURNER_0, alias, createdAt: NOW_MS }
  ],
  predictionsCreateBurner: async () => ({ index: 1, address: BURNER_0, alias: 'Predictions 2', createdAt: NOW_MS }),
  predictionsRenameBurner: async (_pk: string, idx: number, alias: string) => [
    { index: idx, address: BURNER_0, alias, createdAt: NOW_MS }
  ]
};
export const useWalletStore = Object.assign(
  <T,>(selector: (s: typeof walletStoreState) => T): T => selector(walletStoreState),
  { subscribe: () => () => undefined, getState: () => walletStoreState }
);

const FIXTURE_TRANSFERS: IPredictionsTransfer[] = [
  {
    id: 'tr-fixture-1',
    accountId: ACCOUNT_PUB,
    burnerIndex: 0,
    burnerAddress: BURNER_0,
    direction: 'deposit',
    rail: 'near-intents',
    status: 'completed',
    amountUsd: '100.00',
    createdAt: NOW_MS - 3_600_000,
    updatedAt: NOW_MS - 3_500_000
  }
];
export const predictionsTransfers = {
  where: () => ({ equals: () => ({ reverse: () => ({ sortBy: async () => FIXTURE_TRANSFERS }) }) })
};
export const claimPackets = { toArray: async () => [] };

// --- Perps Availability & Runtime ---
export function usePerpsAvailability() {
  const geo = getVisualGeoMode();
  const mode = getVisualFixtureMode();
  const allowed = geo !== 'spot-only';
  const closeOnly = mode === 'closeOnly';
  return {
    configResolved: true,
    tradeAvailable: allowed && !closeOnly,
    closeOnly,
    canOpenPerps: allowed,
    recoveryAvailable: allowed
  };
}
export const usePerpsExposureBootstrap = () => undefined;
export const usePerpsTransferReconciler = () => undefined;
export const PerpsRuntimeProvider: FC<{ children?: ReactNode }> = ({ children }) => <>{children}</>;

const mockPerpsInfoClient: Pick<PerpsInfoClient, 'fetchCandleSnapshot' | 'fetchL2Book'> = {
  fetchCandleSnapshot: async (coin, interval) => {
    const market = FIXTURE_PERPS_MARKETS.find(m => m.coin === coin) ?? FIXTURE_PERPS_MARKETS[0]!;
    return buildCandlesForMid(Number(market.markPx)).map(candle => ({ ...candle, s: coin, i: interval }));
  },
  fetchL2Book: async coin => {
    const market = FIXTURE_PERPS_MARKETS.find(m => m.coin === coin) ?? FIXTURE_PERPS_MARKETS[0]!;
    const px = Number(market.markPx);
    return {
      coin: market.coin,
      time: NOW_MS,
      levels: [
        Array.from({ length: 6 }, (_, i) => ({
          px: (px * (1 - (i + 1) * 0.001)).toFixed(2),
          sz: String(2 + i),
          n: 1
        })),
        Array.from({ length: 6 }, (_, i) => ({
          px: (px * (1 + (i + 1) * 0.001)).toFixed(2),
          sz: String(2 + i),
          n: 1
        }))
      ]
    };
  }
};
const noopAsync = async () => undefined;

function subscribeFixturePerpsCandles(coin: string, interval: string, onCandle: (payload: unknown) => void) {
  const market = FIXTURE_PERPS_MARKETS.find(entry => entry.coin === coin);
  if (!market) return () => undefined;
  const last = buildCandlesForMid(Number(market.markPx)).at(-1)!;
  const update = (event: Event) => {
    const factor = (event as CustomEvent<number>).detail;
    const close = Number(last.c) * factor;
    onCandle([{ ...last, s: coin, i: interval, c: String(close), l: String(Math.min(Number(last.l), close)) }]);
  };
  window.addEventListener('markets-fixture-perps-candle', update);
  return () => window.removeEventListener('markets-fixture-perps-candle', update);
}

export function usePerpsRuntime() {
  const mode = getVisualFixtureMode();
  return {
    closeOnly: mode === 'closeOnly',
    tradeAvailable: mode !== 'closeOnly',
    canOpenPerps: getVisualGeoMode() !== 'spot-only',
    snapshot: STATIC_BRIDGE_SNAPSHOT,
    perpsConfig: {
      apiUrl: 'https://api.fixture.local',
      wsBaseUrl: 'wss://ws.fixture.local',
      isTestnet: true,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 0,
      maxLeverage: 40,
      termsVersion: '1'
    },
    accountPublicKey: ACCOUNT_PUB,
    refreshSnapshot: noopAsync,
    refreshMarkets: noopAsync,
    infoClient: mockPerpsInfoClient,
    subscribeCandles: subscribeFixturePerpsCandles,
    exchangeClient: { cancelOrders: async () => ({}) }
  };
}

// --- Predictions Availability & Runtime ---
export function usePredictionsAvailability() {
  const geo = getVisualGeoMode();
  const mode = getVisualFixtureMode();
  const allowed = geo === 'full';
  const closeOnly = mode === 'closeOnly';
  return {
    configResolved: true,
    tradeAvailable: allowed && !closeOnly,
    closeOnly,
    canOpenPredictions: allowed
  };
}
export const usePredictionsExposureBootstrap = () => undefined;
export const usePredictionsTransferReconciler = () => undefined;
export const buildWalletPredictionsSigner = () => ({
  predictionsListBurners: async () => [{ index: 0, address: BURNER_0, alias: 'Predictions 1', createdAt: NOW_MS }],
  predictionsPreviewBurnerAddresses: async () => [{ index: 0, address: BURNER_0 }],
  predictionsRestoreBurners: async () => []
});
export const syncActivePredictionsTransfers = async () => false;
export const scanPredictionsBurners = async () => ({
  discovered: [],
  highestScannedIndex: 0,
  stoppedByGapLimit: false
});
export const scanNextPredictionsBurnerBatch = async () => ({
  discovered: [],
  highestScannedIndex: 0,
  stoppedByGapLimit: false
});

const mockAdapters: PredictionsFundingAdapter[] = [
  {
    rail: 'near-intents',
    isAvailable: () => true,
    getMinWithdrawUsd: () => 5,
    quoteDeposit: async ({ amountUsd }) => ({
      rail: 'near-intents',
      direction: 'deposit',
      inputAmountUsd: amountUsd,
      feeUsd: '0.25',
      activationFeeUsd: '0',
      estimatedNetUsd: BigNumber.max(0, new BigNumber(amountUsd).minus('0.25')).toFixed(2),
      estimatedSeconds: 15
    }),
    executeDeposit: async () => {
      throw new Error('fixture-no-submit');
    },
    quoteWithdraw: async ({ amountUsd }) => ({
      rail: 'near-intents',
      direction: 'withdraw',
      inputAmountUsd: amountUsd,
      feeUsd: '1.00',
      activationFeeUsd: '0',
      estimatedNetUsd: BigNumber.max(0, new BigNumber(amountUsd).minus('1.00')).toFixed(2),
      estimatedSeconds: 30
    }),
    executeWithdraw: async () => {
      throw new Error('fixture-no-submit');
    },
    pollTransferStatus: async () => ({ status: 'completed' })
  }
];

const mockVenueClient = {
  venueId: 'hyperliquid-hip4' as const,
  fetchMarkets: async () => ({ outcomes: FIXTURE_MARKETS, groups: FIXTURE_GROUPS }),
  fetchOutcomeCandles: async (outcomeId: number, side: 0 | 1) => {
    const market = FIXTURE_MARKETS.find(m => m.outcomeId === outcomeId) ?? FIXTURE_MARKETS[0]!;
    return buildCandlesForMid(side === 0 ? Number(market.yesPx) : Number(market.noPx));
  },
  fetchMergedOrderBook: async (outcomeId: number) => {
    const market = FIXTURE_MARKETS.find(m => m.outcomeId === outcomeId) ?? FIXTURE_MARKETS[0]!;
    return buildBookForMid(outcomeId, Number(market.yesPx));
  },
  fetchSettledOutcome: async () => null,
  fetchSettledOutcomesForHoldings: async () => ({}),
  fetchUserFillsByTime: async () => [],
  getWsConnection: () => ({
    subscribeOutcomeCandles: () => () => undefined,
    subscribeOutcomeBook: () => () => undefined,
    reset: () => undefined
  }),
  dispose: () => undefined
};

export function usePredictionsRuntime() {
  const mode = getVisualFixtureMode();
  return {
    closeOnly: mode === 'closeOnly',
    tradeAvailable: mode !== 'closeOnly',
    canOpenPredictions: getVisualGeoMode() === 'full',
    snapshot: STATIC_BRIDGE_SNAPSHOT,
    predictionsConfig: {
      venue: 'hyperliquid-hip4' as const,
      apiUrl: 'https://fixture.local',
      wsBaseUrl: 'wss://fixture.local',
      isTestnet: true,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 0,
      minOrderNotionalUsd: 1,
      termsVersion: '1'
    },
    accountPublicKey: ACCOUNT_PUB,
    venueClient: mockVenueClient,
    fundingAdapters: mockAdapters,
    marketsLoading: false,
    marketsError: false,
    refreshSnapshot: noopAsync,
    refreshMarkets: noopAsync
  };
}

// --- Command Shell companion stubs ---
export const CommandAiPlanProvider: FC<{ children?: ReactNode }> = ({ children }) => <>{children}</>;
export const CommandAiPlanBanner: FC = () => null;
export const useOptionalCommandAiPlan = () => null;
export const stepDisplayLabels = () => ({});
export const useCommandPortfolio = () => ({
  canRecord: false,
  capturedAt: NOW_MS,
  shown: true,
  current: true,
  proven: true,
  empty: false,
  held: true,
  staleQuote: false,
  awaitingQuote: false,
  usesCachedPrice: false,
  value: '5460.00',
  coverage: 'complete' as const,
  coverageKey: 'complete',
  tokenPrices: FIXTURE_TOKEN_PRICES,
  livePrices: FIXTURE_TOKEN_PRICES,
  assets: FIXTURE_BALANCES,
  actionBalances: FIXTURE_BALANCES,
  priceMovement24h: { absolute: 218.5, percentage: 4.17 },
  allocation: [
    { tokenId: SPOT_FAUCET_MIDEN, value: 2627, percentage: 48.1 },
    { tokenId: SPOT_FAUCET_ETH, value: 1584, percentage: 29.0 },
    { tokenId: SPOT_FAUCET_USDCX, value: 1250, percentage: 22.9 }
  ],
  priced: [SPOT_FAUCET_MIDEN, SPOT_FAUCET_ETH, SPOT_FAUCET_USDCX],
  unpriced: [],
  isLoading: false
});
export const CommandRecentActions: FC = () => (
  <div className="rounded-2xl bg-fill p-4 text-caption text-muted">Recent swap: 250 USDCx to MIDEN · Settled</div>
);
export const CommandHomePrompts: FC = () => null;
