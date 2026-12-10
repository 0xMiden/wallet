// Hermetic module stubs & fixture data for fast headless Playwright visual captures.
// Keep ZERO runtime imports from src/lib/* so aliased modules never cycle with src/lib/predictions/store.ts.
import React, { AnchorHTMLAttributes, FC, ReactElement, ReactNode, useEffect, useSyncExternalStore } from 'react';

import BigNumber from 'bignumber.js';
import type { Address } from 'viem';

import type { IPredictionsTransfer } from '../../../src/lib/miden/db/types';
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

export type VisualFixtureMode = 'unexposed' | 'active' | 'closeOnly' | 'onboarding';

export const NOW_MS = 1_765_200_000_000;
export const DAY_MS = 86_400_000;
export const ACCOUNT_PUB = 'mm1fixtureaccount';
export const BURNER_0 = '0xFf1200000000000000000000000000000000E32d' as Address;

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
    title: 'BTC Settlement Price Index',
    shortLabel: 'BTC Index',
    description: 'Linear payout across $80,000-$120,000 index range.',
    category: 'macro',
    sideSpecs: [
      {
        side: 0,
        label: 'Long',
        shortLabel: 'Long',
        encoding: 1030,
        coin: '#1030',
        balanceCoin: '+1030',
        assetId: 100_001_030
      },
      {
        side: 1,
        label: 'Short',
        shortLabel: 'Short',
        encoding: 1031,
        coin: '#1031',
        balanceCoin: '+1031',
        assetId: 100_001_031
      }
    ],
    scalarBounds: { isScalar: true, low: 80_000, high: 120_000, unit: 'USD' },
    yesPx: '0.46',
    noPx: '0.54',
    prevYesPx: '0.42',
    change24hPct: 9.5,
    dayNtlVlm: '620000',
    midPx: '0.46',
    markPx: '0.46',
    settled: false,
    closeTime: NOW_MS + 7 * DAY_MS
  },
  {
    venue: 'hyperliquid-hip4',
    outcomeId: 104,
    title: 'Will ETH hold above $3,000?',
    shortLabel: 'ETH > $3k',
    description: 'Resolved Yes based on daily reference index close.',
    category: 'crypto',
    sideSpecs: [
      {
        side: 0,
        label: 'Yes',
        shortLabel: 'Yes',
        encoding: 1040,
        coin: '#1040',
        balanceCoin: '+1040',
        assetId: 100_001_040
      },
      {
        side: 1,
        label: 'No',
        shortLabel: 'No',
        encoding: 1041,
        coin: '#1041',
        balanceCoin: '+1041',
        assetId: 100_001_041
      }
    ],
    yesPx: '1',
    noPx: '0',
    prevYesPx: '0.88',
    change24hPct: 13.6,
    dayNtlVlm: '950000',
    midPx: '1',
    markPx: '1',
    settled: true,
    winningSide: 0,
    settleFraction: 1,
    closeTime: NOW_MS - DAY_MS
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
    groupKey: 'o:104',
    title: FIXTURE_MARKETS[5]!.title,
    category: 'crypto',
    outcomes: [FIXTURE_MARKETS[5]!],
    totalDayNtlVlm: 950_000,
    settled: true
  },
  {
    groupKey: 'o:103',
    title: FIXTURE_MARKETS[4]!.title,
    category: 'macro',
    outcomes: [FIXTURE_MARKETS[4]!],
    totalDayNtlVlm: 620_000,
    settled: false
  }
];

export function buildCandlesForMid(mid: number, count = 24): CandleBar[] {
  const stepMs = 3_600_000;
  const start = NOW_MS - count * stepMs;
  const bars: CandleBar[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = start + i * stepMs;
    const wave = Math.sin(i * 0.6) * 0.03;
    const o = Math.min(0.95, Math.max(0.05, mid - 0.02 + wave));
    const c =
      i === count - 1
        ? Math.min(0.99, Math.max(0.01, mid))
        : Math.min(0.96, Math.max(0.04, o + (i % 2 === 0 ? 0.015 : -0.01)));
    const h = Math.min(0.99, Math.max(o, c) + 0.015);
    const l = Math.max(0.01, Math.min(o, c) - 0.015);
    bars.push({
      t,
      T: t + stepMs - 1,
      s: '#1010',
      i: '1h',
      o: o.toFixed(2),
      c: c.toFixed(2),
      h: h.toFixed(2),
      l: l.toFixed(2),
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

export const ACTIVE_SNAPSHOT: PredictionBurnerAccountSnapshot = {
  burnerIndex: 0,
  address: BURNER_0,
  userRole: 'user',
  activated: true,
  spotUsdcUsd: '100.00',
  spotUsdcAvailableUsd: '100.00',
  perpWithdrawableUsd: '0',
  perpAccountValueUsd: '0',
  outcomeSharesValueUsd: '32.00',
  clearinghouse: null,
  spotBalances: [{ coin: 'USDC', token: 0, total: '100.00', hold: '0' }],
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

export const EMPTY_SNAPSHOT: PredictionBurnerAccountSnapshot = {
  burnerIndex: 0,
  address: BURNER_0,
  userRole: 'missing',
  activated: false,
  spotUsdcUsd: '0',
  spotUsdcAvailableUsd: '0',
  perpWithdrawableUsd: '0',
  perpAccountValueUsd: '0',
  outcomeSharesValueUsd: '0',
  clearinghouse: null,
  spotBalances: [],
  holdings: [],
  openOrders: [],
  updatedAt: NOW_MS
};

export function getVisualFixtureMode(): VisualFixtureMode {
  const mode = new URLSearchParams(window.location.search).get('state');
  if (mode === 'active' || mode === 'closeOnly' || mode === 'onboarding') return mode;
  return 'unexposed';
}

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
  const handleClick = (evt: React.MouseEvent<HTMLAnchorElement>) => {
    onClick?.(evt);
    if (!evt.defaultPrevented && evt.button === 0 && (!target || target === '_self')) {
      evt.preventDefault();
      navigate(href);
    }
  };
  return (
    <a href={href} target={target} onClick={handleClick} {...rest}>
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

export const Router = {
  createMap: (routes: unknown) => routes,
  resolve: () => null
};

// --- Hook & UI helper stubs ---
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
export const beginFlow = () => ({ complete: () => undefined });
export const classifyError = () => 'unknown';
export const clearLegacyAnalyticsStorage = async () => undefined;
export const useUserVisibleError = () => undefined;

export const isCapacitor = () => false;
export const hasExtensionRuntime = () => false;
export const reloadInPlace = () => undefined;
export const isExtension = () => new URLSearchParams(window.location.search).get('surface') === 'extension';
export const isIOS = () => false;
export const isAndroid = () => false;
export const isMobile = () => new URLSearchParams(window.location.search).get('surface') !== 'extension';
export const isTauri = () => false;
export const isDesktop = () => false;
export const getPlatform = () => (isExtension() ? ('extension' as const) : ('mobile' as const));
export const platform = {
  isCapacitor,
  isExtension,
  isIOS,
  isAndroid,
  isMobile,
  isTauri,
  isDesktop,
  getPlatform
};

export const HIDE_BALANCES_STORAGE_KEY = 'command_hide_balances';
export const REDACTED_AMOUNT_TEXT = '••••••';
export const useHideBalances = () => false;
export const formatPrivateAmount = (value: string, hidden?: boolean) => (hidden ? REDACTED_AMOUNT_TEXT : value);
export const useMarketsPublicFeeds = () => undefined;
export const useEnsurePublicMarketQuotes = () => undefined;
export const usePublicMarketsCatalog = () => ({
  spotRows: [],
  perpsMarkets: [],
  predictionMarkets: FIXTURE_MARKETS,
  perpsAvailable: true,
  predictionsAvailable: true
});
export const useMarketsCatalog = () => ({
  account: { publicKey: ACCOUNT_PUB },
  balancesLoading: false,
  spotRows: [],
  tokenPrices: {},
  cachedQuotes: {},
  perpsMarkets: [],
  predictionMarkets: FIXTURE_MARKETS,
  perpsAvailable: true,
  predictionsAvailable: true,
  hideBalances: false
});

export const fetchFromStorage = async () => null;
export const putToStorage = async () => undefined;
export const onStorageChanged = () => () => undefined;
export const registerStorageReread = () => undefined;
export const inStorageTurn = async <T,>(_key: string, fn: () => Promise<T>): Promise<T> => fn();
export const useNonSuspendingStorage = <T,>(_key: string, fallback: T): T => fallback;

export const getStorageProvider = () => ({
  get: async () => ({}),
  set: async () => undefined,
  remove: async () => undefined
});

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
  where: () => ({
    equals: () => ({
      reverse: () => ({
        sortBy: async () => FIXTURE_TRANSFERS
      })
    })
  })
};

const walletStoreState = {
  status: 2, // WalletStatus.Ready without runtime import of lib/shared/types
  currentAccount: { publicKey: ACCOUNT_PUB, name: 'Main Wallet' },
  networks: [{ id: 'testnet', name: 'Testnet' }],
  balances: {
    [ACCOUNT_PUB]: [
      {
        tokenId: 'mtst1usdcx',
        tokenSlug: 'USDCx',
        metadata: { symbol: 'USDCx', name: 'USDCx', decimals: 6 },
        balance: 250,
        fiatPrice: 1,
        change24h: 0
      }
    ]
  },
  predictionsCreateBurner: async () => ({ index: 1, address: BURNER_0, alias: 'Predictions 2', createdAt: NOW_MS }),
  predictionsRenameBurner: async (_pk: string, idx: number, alias: string) => [
    { index: idx, address: BURNER_0, alias, createdAt: NOW_MS }
  ]
};
export const useWalletStore = Object.assign(
  <T,>(selector: (s: typeof walletStoreState) => T): T => selector(walletStoreState),
  { subscribe: () => () => undefined, getState: () => walletStoreState }
);

export const buildWalletPredictionsSigner = () => ({
  predictionsListBurners: async () => [{ index: 0, address: BURNER_0, alias: 'Predictions 1', createdAt: NOW_MS }],
  predictionsPreviewBurnerAddresses: async () => [{ index: 0, address: BURNER_0 }],
  predictionsRestoreBurners: async () => []
});

export function usePredictionsAvailability() {
  const mode = getVisualFixtureMode();
  const closeOnly = mode === 'closeOnly';
  return {
    configResolved: true,
    tradeAvailable: !closeOnly,
    closeOnly,
    canOpenPredictions: true
  };
}

export function usePerpsAvailability() {
  return {
    configResolved: true,
    tradeAvailable: true,
    closeOnly: false,
    canOpenPerps: true
  };
}

export function useHasUnreadActivity(): boolean {
  return new URLSearchParams(window.location.search).get('unread') !== '0';
}

export const subscribeBridgeConfig = () => () => undefined;
export const getBridgeConfigSnapshot = () => STATIC_BRIDGE_SNAPSHOT;
export const getEffectiveNetworkName = () => 'testnet';
export const getEffectiveRpcUrl = () => 'https://rpc.testnet.miden.io';
export const getEffectiveExplorerUrl = () => 'https://testnet.midenscan.com';
export const getEffectiveFeeFaucetId = () => undefined;
export const subscribeEffectiveEndpoints = () => () => undefined;
export const getEndpointState = () => ({
  network: 'testnet',
  rpcUrl: 'https://rpc.testnet.miden.io',
  feeFaucetId: undefined
});

export const syncActivePredictionsTransfers = async () => false;

const recoveredBurner = {
  index: 0,
  address: BURNER_0,
  activatedOnHyperCore: true,
  spotUsdcUsd: '100.00',
  perpWithdrawableUsd: '0',
  outcomeSharesCount: 50,
  hasOpenOrdersOrPositions: true
};
export async function scanPredictionsBurners(opts: { onDiscovered?: (d: typeof recoveredBurner) => void }) {
  opts.onDiscovered?.(recoveredBurner);
  return { discovered: [recoveredBurner], highestScannedIndex: 5, stoppedByGapLimit: true };
}
export async function scanNextPredictionsBurnerBatch(_opts: { onDiscovered?: (d: typeof recoveredBurner) => void }) {
  return { discovered: [], highestScannedIndex: 10, stoppedByGapLimit: false };
}

const mockAdapters: PredictionsFundingAdapter[] = [
  {
    rail: 'near-intents',
    isAvailable: () => true,
    getMinWithdrawUsd: () => 5,
    quoteDeposit: async ({ amountUsd }) => {
      const fee = '0.25';
      const net = BigNumber.max(0, new BigNumber(amountUsd).minus(fee)).toFixed(2);
      return {
        rail: 'near-intents',
        direction: 'deposit',
        inputAmountUsd: amountUsd,
        feeUsd: fee,
        activationFeeUsd: '0',
        estimatedNetUsd: net,
        estimatedSeconds: 15
      };
    },
    executeDeposit: async () => {
      throw new Error('fixture-no-submit');
    },
    quoteWithdraw: async ({ amountUsd }) => {
      const fee = '1.00';
      const net = BigNumber.max(0, new BigNumber(amountUsd).minus(fee)).toFixed(2);
      return {
        rail: 'near-intents',
        direction: 'withdraw',
        inputAmountUsd: amountUsd,
        feeUsd: fee,
        activationFeeUsd: '0',
        estimatedNetUsd: net,
        estimatedSeconds: 30
      };
    },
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
    const mid = side === 0 ? Number(market.yesPx) : Number(market.noPx);
    return buildCandlesForMid(mid);
  },
  fetchMergedOrderBook: async (outcomeId: number) => {
    const market = FIXTURE_MARKETS.find(m => m.outcomeId === outcomeId) ?? FIXTURE_MARKETS[0]!;
    return buildBookForMid(outcomeId, Number(market.yesPx));
  },
  fetchSettledOutcome: async (outcomeId: number) => (outcomeId === 104 ? SETTLED_104 : null),
  fetchSettledOutcomesForHoldings: async () => ({ 104: SETTLED_104 }),
  fetchUserFillsByTime: async () => [
    {
      coin: '#1010',
      px: '0.56',
      sz: '50',
      side: 'B' as const,
      time: NOW_MS - 7_200_000,
      closedPnl: '0',
      oid: 1,
      tid: 1
    },
    {
      coin: '#1040',
      px: '0.62',
      sz: '50',
      side: 'B' as const,
      time: NOW_MS - 3 * DAY_MS,
      closedPnl: '0',
      oid: 2,
      tid: 2
    }
  ],
  getWsConnection: () => ({
    subscribeOutcomeCandles: () => () => undefined,
    subscribeOutcomeBook: () => () => undefined,
    reset: () => undefined
  }),
  dispose: () => undefined
};

const STATIC_BRIDGE_SNAPSHOT = { status: 'ready', network: 'testnet', config: null, derived: null, lastFetch: null };
const STATIC_PREDICTIONS_CONFIG = {
  venue: 'hyperliquid-hip4' as const,
  apiUrl: 'https://fixture.local',
  wsBaseUrl: 'wss://fixture.local',
  isTestnet: true,
  platforms: { ios: true, android: true, extension: true, desktop: true },
  maxBuilderFeeBps: 0,
  minOrderNotionalUsd: 1,
  termsVersion: '1'
};
const noopRefresh = async () => undefined;

export function usePredictionsRuntime() {
  const mode = getVisualFixtureMode();
  return {
    closeOnly: mode === 'closeOnly',
    tradeAvailable: mode !== 'closeOnly',
    canOpenPredictions: true,
    snapshot: STATIC_BRIDGE_SNAPSHOT,
    predictionsConfig: STATIC_PREDICTIONS_CONFIG,
    accountPublicKey: ACCOUNT_PUB,
    venueClient: mockVenueClient,
    fundingAdapters: mockAdapters,
    marketsLoading: false,
    marketsError: false,
    refreshSnapshot: noopRefresh,
    refreshMarkets: noopRefresh
  };
}
