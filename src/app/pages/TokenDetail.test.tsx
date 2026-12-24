import React from 'react';

import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';

import { resetHiddenTokens } from 'app/hooks/useHiddenTokens';
import type { PendingActivityItem } from 'app/templates/history/PendingActivityCard';
import {
  CommandFlowBackProvider,
  FlowPresentationProvider,
  useCommandFlowBack
} from 'components/flow/FlowPresentation';
import {
  publishMockBridgeSnapshot,
  TEST_BRIDGE_CONFIG_SNAPSHOT,
  TEST_MIDEN_USDC_FAUCET as MIDEN_USDC_FAUCET
} from 'lib/epoch/testing/bridge-config';
import { deferred } from 'lib/epoch/testing/earn-locks';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { fetchFromStorage, putToStorage } from 'lib/miden/front/storage';
import { TEST_SWAP_TOKENS, TEST_TOKEN_IBTC, TEST_TOKEN_IETH, TEST_TOKEN_IMIDEN } from 'lib/miden/swap/testing/registry';
import { _setSwapTokensForTest, normalizedFaucetId } from 'lib/miden/swap/tokens';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import {
  getNativeAssetIdSync,
  getNativeAssetMetadataSync,
  getSdkSyncedNativeAssetIdSync
} from 'lib/miden-chain/native-asset';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import type { KlinePoint, TokenPrices } from 'lib/prices';
import { USD_QUOTE_MAX_AGE_MS } from 'lib/prices/amount';
import type { KlineSeries } from 'lib/prices/binance';
import { binanceSource } from 'lib/prices/binance-source';
import { _resetDisplayFeedForTest } from 'lib/prices/display-feed';
import { krakenSource } from 'lib/prices/kraken-source';
import { hasUnquotedDefaultPrice } from 'lib/prices/unquoted-default';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { HistoryAction } from 'lib/woozie';

import TokenDetail from './TokenDetail';
import enMessages from '../../../public/_locales/en/en.json';

// This verified-list fixture assigns explicit price assets to the test faucets.
const mockVerifiedPriceAssets = new Map<string, string>();
const mockVerifiedSymbols = new Map<string, string>();
jest.mock('lib/token-list/runtime', () => ({
  ...jest.requireActual<typeof import('lib/token-list/runtime')>('lib/token-list/runtime'),
  peekTokenPriceAssets: () => mockVerifiedPriceAssets,
  peekTokenSymbols: () => mockVerifiedSymbols
}));
beforeEach(() => {
  mockLocation = { pathname: '/token-detail', search: '' };
  mockVerifiedPriceAssets.clear();
  mockVerifiedSymbols.clear();
  for (const token of TEST_SWAP_TOKENS) {
    if (token.priceSymbol) mockVerifiedPriceAssets.set(token.faucetId, token.priceSymbol);
  }
});

// Install swap fixtures for tests that also read swap metadata.
beforeAll(() => _setSwapTokensForTest(TEST_SWAP_TOKENS));
afterAll(() => _setSwapTokensForTest(undefined));

// ---------------------------------------------------------------------------
// Mocks
//
// `TokenDetail.tsx` is a leaf page that wires together a pile of hooks (env,
// account/balances/network, prices, SWR) and heavy presentational children
// (recharts line chart, framer-motion pill, the SDK-backed History template).
// We stub every boundary so the test exercises *this file's* branching — the
// container-class logic, the metadata/symbol/balance fallbacks, the price
// chart's domain math + tooltip renderer, and the copy button — without
// dragging in the real widgets. This mirrors how the sibling `Earn.test.tsx`
// and `AllHistory.test.tsx` stub their children.
// ---------------------------------------------------------------------------

// react-i18next: echo the key back, and fold interpolation options into the
// returned string so the price-change test can assert that the +/- sign and
// value flowed through `tokenDetailChange24h`'s `{{change}}` (mirrors the
// sibling ReviewSwap.test.tsx mock).
// The bridged price entries the testnet config names (the manual mock beside the module).
jest.mock('lib/miden/swap/bridge-price-allowlist');
let mockSwapEnabledOverride: boolean | undefined;
jest.mock('lib/feature-flags', () => {
  const actual = jest.requireActual<typeof import('lib/feature-flags')>('lib/feature-flags');
  return {
    ...actual,
    isSwapEnabled: () => mockSwapEnabledOverride ?? actual.isSwapEnabled()
  };
});

// This realm's bridge config: the real, unloaded one, or the loaded testnet one a case sets.
let mockBridgeSnapshot: BridgeConfigSnapshot | undefined;
jest.mock('lib/remote-config/runtime', () =>
  jest
    .requireActual<typeof import('lib/epoch/testing/bridge-config')>('lib/epoch/testing/bridge-config')
    .remoteConfigRuntimeMock(() => mockBridgeSnapshot)
);
// The build's network unless a case names another.
let mockTestNetworkKey: 'testnet' | 'devnet' | undefined;
let mockWalletNetwork: MIDEN_NETWORK_NAME | undefined;
jest.mock('lib/miden-chain/effective-endpoints', () => {
  const actual = jest.requireActual<typeof import('lib/miden-chain/effective-endpoints')>(
    'lib/miden-chain/effective-endpoints'
  );
  return {
    ...actual,
    getTestNetworkNameKey: () => mockTestNetworkKey ?? actual.getTestNetworkNameKey(),
    getEffectiveNetworkName: () => mockWalletNetwork ?? actual.getEffectiveNetworkName(),
    provenBadgeNetwork: () => mockWalletNetwork ?? actual.provenBadgeNetwork()
  };
});
afterEach(() => {
  mockBridgeSnapshot = undefined;
  mockTestNetworkKey = undefined;
  mockWalletNetwork = undefined;
});
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const values = opts ? Object.values(opts) : [];
      return values.length > 0 ? `${key}_${values.join('_')}` : key;
    }
  })
}));

const mockUseAppEnv = jest.fn();
jest.mock('app/env', () => ({
  useAppEnv: () => mockUseAppEnv()
}));

const mockIsMobile = jest.fn();
jest.mock('lib/platform', () => ({
  isMobile: () => mockIsMobile(),
  // For any module this page loads that branches on the platform. Without it,
  // a call to `isExtension` / `isDesktop` in such a module throws.
  isExtension: () => false,
  hasExtensionRuntime: () => false,
  isDesktop: () => false
}));

const mockUseTrackedPosition = jest.fn();
jest.mock('lib/miden/front/use-tracked-position', () => ({
  useTrackedPosition: (...args: unknown[]) => mockUseTrackedPosition(...args)
}));

const mockUseAccount = jest.fn();
const mockUseAllBalances = jest.fn();
const mockUseAllTokensBaseMetadata = jest.fn();
jest.mock('lib/miden/front', () => ({
  useAccount: () => mockUseAccount(),
  useAllBalances: (...args: unknown[]) => mockUseAllBalances(...args),
  useAllTokensBaseMetadata: () => mockUseAllTokensBaseMetadata()
}));

// The shared claim state the Activity tab reads; the page only filters it to its own token.
let mockActivityItems: PendingActivityItem[] = [];
let mockActivityLoading = false;
const mockUseActivityClaimList = jest.fn();
const mockRenderPendingItem = (item: PendingActivityItem) => <span key={item.note.id}>{item.note.id}</span>;
jest.mock('app/templates/history/useActivityClaimList', () => ({
  useActivityClaimList: (...args: unknown[]) => {
    mockUseActivityClaimList(...args);
    return {
      representedItems: mockActivityItems,
      listItems: mockActivityItems,
      renderPendingItem: mockRenderPendingItem,
      isLoadingNotes: mockActivityLoading
    };
  }
}));

// `useWalletStore(s => s.tokenPrices)` — apply the selector to a controllable
// state object, matching the sibling KeysSettings.test.tsx pattern.
let mockTokenPrices: Record<string, unknown> = {};
let mockTokenPricesStatus: 'loading' | 'ready' | 'error' | undefined;
let mockTokenMetadataOverrides: Record<string, unknown> = {};
const mockSetTokenMetadataOverride = jest.fn();
const mockClearTokenMetadataOverride = jest.fn();
type MockStoreState = {
  tokenPrices: Record<string, unknown>;
  tokenPricesStatus?: 'loading' | 'ready' | 'error';
  tokenMetadataOverrides: Record<string, unknown>;
  setTokenMetadataOverride: typeof mockSetTokenMetadataOverride;
  clearTokenMetadataOverride: typeof mockClearTokenMetadataOverride;
};
jest.mock('lib/store', () => ({
  useWalletStore: (selector: (s: MockStoreState) => unknown) =>
    selector({
      tokenPrices: mockTokenPrices,
      tokenPricesStatus: mockTokenPricesStatus,
      tokenMetadataOverrides: mockTokenMetadataOverrides,
      setTokenMetadataOverride: mockSetTokenMetadataOverride,
      clearTokenMetadataOverride: mockClearTokenMetadataOverride
    })
}));

// The sheet's content stays mounted while it is closed, as the real sheet stays mounted through its
// 500ms exit, so a reopening within that window finds the previous body unless the host remounts it.
// `data-open` exposes the state.
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({
    open,
    onOpenChange,
    children
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    children: React.ReactNode;
  }) => (
    <div data-testid="drawer" data-open={String(open)}>
      <button data-testid="drawer-dismiss" onClick={() => onOpenChange(false)} />
      {children}
    </div>
  ),
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div data-testid="drawer-content">{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div data-testid="drawer-header">{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2 data-testid="drawer-title">{children}</h2>
}));

jest.mock('lib/prices', () => ({
  pricesLoaded: jest.requireActual('lib/prices/binance').pricesLoaded,
  quotedPrice: jest.requireActual('lib/prices/binance').quotedPrice
}));

const mockFetchSourcedKlineSeries = jest.fn();
jest.mock('lib/prices/feed', () => ({
  ...jest.requireActual('lib/prices/feed'),
  fetchSourcedKlineSeries: (...args: unknown[]) => mockFetchSourcedKlineSeries(...args)
}));

// The figures under test follow the default rule, no figure without a quote; pinned here against
// Developer Settings' nominal $1 switch (lib/prices/unquoted-default). The nominal case flips it.
jest.mock('lib/prices/unquoted-default', () => ({ hasUnquotedDefaultPrice: jest.fn(() => false) }));
const mockedHasUnquotedDefaultPrice = jest.mocked(hasUnquotedDefaultPrice);
const mockUseQuoteClock = jest.fn();
jest.mock('lib/prices/use-quote-clock', () => ({
  useQuoteClock: (deadline?: number) => mockUseQuoteClock(deadline)
}));

// Invoke each fetcher, then return the configured render-time payload.
const mockUseRetryableSWR = jest.fn();
jest.mock('lib/swr', () => ({
  useRetryableSWR: (...args: unknown[]) => mockUseRetryableSWR(...args)
}));

// Collapse the chart container to a passthrough so recharts' ResponsiveContainer
// (which needs real layout) never mounts.
jest.mock('lib/ui/charts', () => ({
  ChartContainer: ({ config, children }: { config: { price: { color: string } }; children: React.ReactNode }) => (
    <div data-testid="chart-container" data-color={config.price.color}>
      {children}
    </div>
  )
}));

const mockGoBack = jest.fn();
const mockNavigate = jest.fn();
let mockLocation = { pathname: '/token-detail', search: '' };
let mockHistoryPosition = 1;
jest.mock('lib/woozie', () => ({
  ...jest.requireActual<typeof import('lib/woozie')>('lib/woozie'),
  goBack: (...args: unknown[]) => mockGoBack(...args),
  navigate: (...args: unknown[]) => mockNavigate(...args),
  useLocation: () => mockLocation,
  createLocationState: () => ({
    href: `${mockLocation.pathname}${mockLocation.search}`,
    historyPosition: mockHistoryPosition
  })
}));

const mockHapticSelection = jest.fn();
const mockHapticLight = jest.fn();
const mockHapticMedium = jest.fn();
jest.mock('lib/mobile/haptics', () => ({
  hapticSelection: (...args: unknown[]) => mockHapticSelection(...args),
  hapticLight: (...args: unknown[]) => mockHapticLight(...args),
  hapticMedium: (...args: unknown[]) => mockHapticMedium(...args)
}));

jest.mock('components/PageHeader', () => ({
  PageHeader: ({
    title,
    onBack,
    className,
    actions
  }: {
    title: string;
    onBack: () => void;
    className?: string;
    actions?: React.ReactNode;
  }) => (
    <div data-testid="nav-header" className={className}>
      <span data-testid="nav-title">{title}</span>
      <button data-testid="nav-back" onClick={onBack}>
        back
      </button>
      {actions}
    </div>
  )
}));

jest.mock('components/TokenLogo', () => ({
  TokenLogo: ({
    faucetId,
    size,
    className,
    badge
  }: {
    faucetId: string | undefined;
    size?: string;
    className?: string;
    badge?: React.ReactNode;
  }) => (
    <span data-testid="token-logo" data-faucet-id={faucetId} data-size={size} className={className}>
      {badge}
    </span>
  )
}));

// The sheet's drawer pulls in the dApp browser provider; here it only has to show whether the pill
// opened it, and hand back a way to close it.
jest.mock('components/UnverifiedTokenSheet', () => ({
  UnverifiedTokenSheet: ({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) =>
    open ? <button type="button" data-testid="unverified-token-sheet" onClick={() => onOpenChange(false)} /> : null
}));

// The History template is SWR/SDK-backed; stub it and surface the props
// TokenDetail forwards.
jest.mock('app/templates/history/History', () => ({
  __esModule: true,
  default: (props: {
    address: string;
    tokenId?: string;
    fullHistory?: boolean;
    dateStyle?: string;
    numItems?: number;
    pendingItems?: PendingActivityItem[];
    drawnPendingItems?: PendingActivityItem[];
    renderPendingItem?: (item: PendingActivityItem) => React.ReactNode;
    externalLoading?: boolean;
  }) => (
    <div
      data-testid="history"
      data-address={props.address}
      data-token-id={props.tokenId}
      data-full-history={String(props.fullHistory)}
      data-date-style={props.dateStyle ?? ''}
      data-num-items={props.numItems}
      data-pending-ids={props.pendingItems?.map(item => item.note.id).join(',') ?? ''}
      data-drawn-pending-ids={props.drawnPendingItems?.map(item => item.note.id).join(',') ?? ''}
      data-external-loading={String(props.externalLoading)}
    >
      {(props.drawnPendingItems ?? props.pendingItems ?? []).map(item => props.renderPendingItem?.(item))}
    </div>
  )
}));

// recharts: the line's points and the padded domain are surfaced as data attributes.
jest.mock('recharts', () => ({
  AreaChart: ({ data, children }: { data: unknown; children: React.ReactNode }) => (
    <div data-testid="line-chart" data-points={JSON.stringify(data)}>
      {children}
    </div>
  ),
  Area: () => <div data-testid="line" />,
  ReferenceLine: () => null,
  YAxis: (props: { domain?: [number, number] }) => (
    <div data-testid="yaxis" data-domain={JSON.stringify(props.domain)} />
  )
}));
const chartPoints = (): Array<{ time: number; value: number }> =>
  JSON.parse(screen.getByTestId('line-chart').getAttribute('data-points') ?? '[]');

// framer-motion: `motion.<tag>` -> a plain <tag> with the framer-only props
// stripped (so React doesn't warn), keeping the element a real `button` for the
// pill `Button`. The timeframe control's bubble `layoutId` is surfaced as a data
// attribute so the test can find the one bubble that slides between timeframes,
// and AnimatePresence renders its children as they are.
jest.mock('framer-motion', () => {
  const ReactActual = jest.requireActual('react');
  // Cached per tag: a fresh component type on every access would remount the element each render.
  const cache: Record<string, unknown> = {};
  const build = (tag: string) =>
    ReactActual.forwardRef(
      (
        {
          children,
          layoutId,
          layoutScroll: _layoutScroll,
          transition: _transition,
          whileTap: _whileTap,
          initial: _initial,
          animate: _animate,
          exit: _exit,
          onAnimationComplete: _onAnimationComplete,
          ...rest
        }: {
          children?: React.ReactNode;
          layoutId?: string;
          layoutScroll?: unknown;
          transition?: unknown;
          whileTap?: unknown;
          initial?: unknown;
          animate?: unknown;
          exit?: unknown;
          onAnimationComplete?: unknown;
        },
        ref: unknown
      ) => ReactActual.createElement(tag, { ...rest, ref, 'data-layout-id': layoutId }, children)
    );
  return {
    // The real module underneath, so the value helpers `AnimatedNumber` uses (`useMotionValue`,
    // `animate`) are the real ones; only the element factories below are stubbed.
    ...jest.requireActual('framer-motion'),
    __esModule: true,
    motion: new Proxy({}, { get: (_target, tag: string) => (cache[tag] ??= build(tag)) }),
    AnimatePresence: ({ children }: { children?: React.ReactNode }) => children,
    useReducedMotion: () => false
  };
});

// A faucet the wallet prices (IETH, at ETH), and a realistic bech32 faucet id, long enough to
// exercise HashShortView's middle truncation (default trimAfter 20) the way a real Miden faucet id does.
const TOKEN_ID = TEST_TOKEN_IETH.faucetId;
// A token the wallet gives no name of its own, for the tests that read the symbol the metadata carries.
const PLAIN_ID = TEST_TOKEN_IMIDEN.faucetId;

const mockClipboardWrite = jest.fn();
jest.mock('@capacitor/clipboard', () => ({
  Clipboard: { write: (...args: unknown[]) => mockClipboardWrite(...args) }
}));

const mockGetExplorerAccountUrl = jest.fn();
jest.mock('lib/miden-chain/constants', () => ({
  ...jest.requireActual('lib/miden-chain/constants'),
  getExplorerAccountUrl: (...args: unknown[]) => mockGetExplorerAccountUrl(...args)
}));

const mockVerifyToken = jest.fn();
jest.mock('lib/token-list/useTokenVerification', () => ({
  useTokenVerification: (id: string) => mockVerifyToken(id)
}));

let mockNativeFaucetId: string | null = 'mtst1native';
jest.mock('app/hooks/useMidenFaucetId', () => ({ __esModule: true, default: () => mockNativeFaucetId }));
jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetIdSync: jest.fn(() => null),
  getNativeAssetMetadataSync: jest.fn(() => null),
  getSdkSyncedNativeAssetIdSync: jest.fn(() => null)
}));

// The hidden-token set is the real module store (`useHiddenTokens`); only its storage is stubbed.
jest.mock('lib/miden/front/storage', () => ({
  fetchFromStorage: jest.fn(),
  putToStorage: jest.fn(),
  inStorageTurn: jest.requireActual('lib/miden/front/storage').inStorageTurn,
  onStorageChanged: jest.fn(() => () => {}),
  registerStorageReread: jest.fn()
}));
const mockReadStorage = jest.mocked(fetchFromStorage);
const mockWriteStorage = jest.mocked(putToStorage);

const mockOpenExternalUrl = jest.fn();
jest.mock('lib/mobile/external-browser', () => ({
  openExternalUrl: (...args: unknown[]) => mockOpenExternalUrl(...args)
}));

type Overrides = {
  appEnv?: { fullPage: boolean; sidePanel: boolean };
  isMobile?: boolean;
  balances?: unknown;
  metadata?: Record<string, unknown>;
  network?: MIDEN_NETWORK_NAME;
  priceInfo?: {
    price: number;
    change24h: number;
    percentageChange24h?: number;
    observedAt?: number;
    provider?: 'binance' | 'kraken';
  };
  tokenPrices?: Record<string, unknown>;
  cachedPrices?: TokenPrices;
  tokenPricesStatus?: 'loading' | 'ready' | 'error';
  klineData?: KlinePoint[] | null;
  /** The first kline load still in flight: SWR reports `data: undefined`. */
  klineLoading?: boolean;
  /** `null` simulates a build with no explorer configured; omitted uses a default URL. */
  explorerUrl?: string | null;
  /** Fields `useAllBalances` reports beside the rows. */
  balanceStatus?: {
    readFailed?: boolean;
    balanceRefreshFailed?: boolean;
    balanceReadInFlight?: boolean;
    isLoading?: boolean;
  };
};

function configure(o: Overrides = {}) {
  mockUseAppEnv.mockReturnValue(o.appEnv ?? { fullPage: false, sidePanel: false });
  mockIsMobile.mockReturnValue(o.isMobile ?? false);
  mockUseAccount.mockReturnValue({ publicKey: 'pk-123' });
  mockUseAllBalances.mockReturnValue({
    data: o.balances === undefined ? [{ tokenId: TOKEN_ID, balance: 12.5, metadata: { symbol: 'ETH' } }] : o.balances,
    ...o.balanceStatus
  });
  mockUseAllTokensBaseMetadata.mockReturnValue(o.metadata ?? {});
  mockWalletNetwork = o.network;
  mockTokenPricesStatus = o.tokenPricesStatus;
  // The default token is ETH, so `priceInfo` is ETH's quote; `tokenPrices` replaces the whole feed.
  mockTokenPrices = o.tokenPrices ?? {
    ETH: {
      percentageChange24h: 0,
      observedAt: Date.now(),
      provider: 'binance' as const,
      ...(o.priceInfo ?? { price: 2000, change24h: 3.2, percentageChange24h: 0.1 }),
      kind: 'market' as const
    }
  };
  mockGetExplorerAccountUrl.mockReturnValue(
    o.explorerUrl === null ? undefined : (o.explorerUrl ?? `https://testnet.midenscan.com/account/${TOKEN_ID}`)
  );
  mockFetchSourcedKlineSeries.mockResolvedValue({ series: { points: [], stepMs: 300_000 }, provider: 'binance' });
  const data = o.klineLoading
    ? undefined
    : o.klineData === undefined
      ? [
          { time: 1_700_000_000_000, value: 1 },
          { time: 1_700_000_060_000, value: 2 },
          { time: 1_700_000_120_000, value: 3 }
        ]
      : o.klineData;
  mockUseRetryableSWR.mockImplementation((key: unknown, fetcher: () => unknown) => {
    Promise.resolve(fetcher()).catch(() => undefined);
    if (!Array.isArray(key)) return {};
    if (key[0] === 'cached-display-market-quotes') {
      return { data: o.cachedPrices && { network: key[1], listKey: key[2], quotes: o.cachedPrices } };
    }
    if (key[0] === 'cached-display-klines') return { data: data === undefined ? undefined : new Map() };
    if (key[0] !== 'display-klines' || data === undefined) return {};
    const now = Date.now();
    return {
      data: new Map(
        key
          .slice(3)
          .map((request: string) => [
            request.split(':')[0],
            { requestedAt: now, fetchedAt: now, series: { points: data ?? [], stepMs: 60_000 } }
          ])
      )
    };
  });
}

const renderPage = (o?: Overrides, tokenId: string = TOKEN_ID) => {
  configure(o);
  return render(<TokenDetail tokenId={tokenId} />);
};

/** Token info starts folded for a token the page has no reason to doubt; a test that reads its rows unfolds it. */
const openInfo = () => {
  const toggle = screen.getByTestId('token-detail-info-fold-toggle');
  if (toggle.getAttribute('aria-expanded') === 'false') fireEvent.click(toggle);
};
const renderInfo = (o?: Overrides, tokenId: string = TOKEN_ID) => {
  const view = renderPage(o, tokenId);
  openInfo();
  return view;
};

/** What the page says about its quote: a warning on the page, the sentence behind the price's (i), or a Token info row. */
const quoteContext = () => {
  if (!screen.queryByTestId('token-detail-quote-context')) openInfo();
  const context = screen.getByTestId('token-detail-quote-context');
  if (context.tagName !== 'BUTTON') return context;
  if (!screen.queryByRole('tooltip')) fireEvent.click(context);
  return screen.getByRole('tooltip');
};
const reader = () => screen.getByTestId('token-detail-chart-reader');
/** A touch on the line, drawn 200px wide from `left`, at `x` px along it. jsdom has no layout and no PointerEvent. */
const pointer = (type: 'pointerDown' | 'pointerMove', clientX: number) => {
  const event = createEvent[type](reader());
  Object.defineProperties(event, { clientX: { value: clientX }, pointerType: { value: 'touch' } });
  fireEvent(reader(), event);
};
let chartLeft = 0;
const hold = (x: number, left = 100) => {
  chartLeft = left;
  reader().getBoundingClientRect = () => new DOMRect(left, 0, 200, 130);
  pointer('pointerDown', left + x);
};
const movePointer = (x: number) => pointer('pointerMove', chartLeft + x);
const title = () => screen.getByTestId('token-detail-title');

const pendingItem = (
  id: string,
  faucetId: string,
  status: PendingActivityItem['status'] = 'pending',
  amount = '1500000'
): PendingActivityItem => ({
  note: {
    id,
    faucetId,
    amount,
    senderAddress: 'mtst1sender',
    isBeingClaimed: false,
    type: 'unknown',
    metadata: { name: 'Test token', symbol: 'ETH', decimals: 6 }
  },
  status
});

beforeEach(() => {
  jest.clearAllMocks();
  mockHistoryPosition = 1;
  mockSwapEnabledOverride = true;
  mockActivityItems = [];
  mockActivityLoading = false;
  mockTokenPrices = {};
  mockTokenPricesStatus = undefined;
  mockTokenMetadataOverrides = {};
  mockSetTokenMetadataOverride.mockReset().mockResolvedValue(undefined);
  mockClearTokenMetadataOverride.mockReset().mockResolvedValue(undefined);
  mockNativeFaucetId = 'mtst1native';
  jest.mocked(getNativeAssetIdSync).mockReturnValue(null);
  jest.mocked(getNativeAssetMetadataSync).mockReturnValue(null);
  jest.mocked(getSdkSyncedNativeAssetIdSync).mockReturnValue(null);
  resetHiddenTokens();
  _resetDisplayFeedForTest();
  mockReadStorage.mockReset();
  // Unread by default: most cases never look at the row, and a read settling after a synchronous
  // case ends would update the page outside act().
  mockReadStorage.mockImplementation(() => new Promise(() => {}));
  mockWriteStorage.mockReset();
  mockWriteStorage.mockResolvedValue(undefined);
});

describe('TokenDetail', () => {
  describe('available, pending and reconciling balance', () => {
    it('labels the balance as Available', () => {
      renderPage();
      expect(within(screen.getByTestId('token-detail-available')).getByText('available')).toBeInTheDocument();
    });

    it('adds labelled to-claim and claiming lines for this token only, never summed into Available', () => {
      mockActivityItems = [
        pendingItem('a', TOKEN_ID, 'pending', '1500000'),
        pendingItem('b', TOKEN_ID, 'failed', '500000'),
        pendingItem('c', TOKEN_ID, 'claiming', '250000'),
        pendingItem('other', 'mtst1other', 'pending', '9000000')
      ];
      renderPage();

      expect(screen.getByTestId('token-detail-pending-claim')).toHaveTextContent('tokenDetailToClaim_2.00');
      expect(screen.getByTestId('token-detail-pending-claiming')).toHaveTextContent('tokenDetailClaiming_0.25');
      expect(screen.getByTestId('token-detail-available')).toHaveTextContent('12.5 ETH');
    });

    it('excludes held peer swap paybacks from the to-claim summary line', () => {
      const heldPeer = {
        ...pendingItem('peer-held', TOKEN_ID, 'pending', '1000000'),
        peerPaybackHoldUntil: Math.floor(Date.now() / 1000) + 300
      };
      mockActivityItems = [heldPeer, pendingItem('normal', TOKEN_ID, 'pending', '500000')];
      renderPage();

      expect(screen.getByTestId('token-detail-pending-claim')).toHaveTextContent('tokenDetailToClaim_0.50');
    });

    it('draws no pending line when no authoritative claim exists', () => {
      mockActivityItems = [pendingItem('other', 'mtst1other')];
      renderPage();

      expect(screen.queryByTestId('token-detail-pending-claim')).not.toBeInTheDocument();
      expect(screen.queryByTestId('token-detail-pending-claiming')).not.toBeInTheDocument();
    });

    it('counts a note once even when the shared state lists it twice', () => {
      mockActivityItems = [
        pendingItem('dup', TOKEN_ID, 'pending', '1000000'),
        pendingItem('dup', TOKEN_ID, 'pending', '1000000')
      ];
      renderPage();

      expect(screen.getByTestId('token-detail-pending-claim')).toHaveTextContent('tokenDetailToClaim_1.00');
    });

    it('draws no amount for a claim whose faucet scale is unknown', () => {
      const item = pendingItem('guess', TOKEN_ID);
      item.note.metadata = { name: 'x', symbol: 'ETH', decimals: 6, scaleIsUnknown: true } as never;
      mockActivityItems = [item];
      renderPage();

      expect(screen.queryByTestId('token-detail-pending-claim')).not.toBeInTheDocument();
    });

    it('keeps the last confirmed amount and says it is updating while a read is in flight', () => {
      renderPage({ balanceStatus: { balanceReadInFlight: true } });

      expect(screen.getByTestId('token-detail-available')).toHaveTextContent('12.5 ETH');
      expect(screen.getByTestId('token-detail-balance-state')).toHaveTextContent('tokenDetailBalanceUpdating');
    });

    it('leaves a shown amount alone when a stale failure flag lingers, never calling it stale or zero', () => {
      renderPage({ balanceStatus: { readFailed: true } });

      expect(screen.getByTestId('token-detail-available')).toHaveTextContent('12.5 ETH');
      expect(screen.queryByTestId('token-detail-balance-state')).not.toBeInTheDocument();
    });

    it('says the balance could not be loaded when the first read failed', () => {
      renderPage({ balanceStatus: { isLoading: true, readFailed: true, balanceReadInFlight: true } });

      expect(screen.getByTestId('token-detail-balance-state')).toHaveTextContent('tokenDetailBalanceUnavailable');
    });

    it('draws no state line while the first read is simply in flight with no confirmed amount', () => {
      renderPage({ balanceStatus: { isLoading: true, balanceReadInFlight: true } });

      expect(screen.queryByTestId('token-detail-balance-state')).not.toBeInTheDocument();
    });

    it('says the balance is updating while one of its notes is being claimed', () => {
      mockActivityItems = [pendingItem('c', TOKEN_ID, 'claiming')];
      renderPage();

      expect(screen.getByTestId('token-detail-balance-state')).toHaveTextContent('tokenDetailBalanceUpdating');
    });

    it('draws no state line when the balance is settled', () => {
      renderPage();
      expect(screen.queryByTestId('token-detail-balance-state')).not.toBeInTheDocument();
    });

    it('warns when a balance refresh fails while keeping the last confirmed available amount', () => {
      renderPage({ balanceStatus: { balanceRefreshFailed: true } });

      expect(screen.getByTestId('token-detail-available')).toHaveTextContent('12.5 ETH');
      const state = screen.getByTestId('token-detail-balance-state');
      expect(state).toHaveTextContent('tokenDetailBalanceRefreshFailed');
      expect(state).toHaveAttribute('role', 'status');
      expect(state).toHaveClass('text-pending-tint-ink');
    });

    it('shows updating while a retry is in flight and settles cleanly once the refresh lands', () => {
      configure({ balanceStatus: { balanceRefreshFailed: true, balanceReadInFlight: true } });
      const { rerender } = render(<TokenDetail tokenId={TOKEN_ID} />);
      expect(screen.getByTestId('token-detail-balance-state')).toHaveTextContent('tokenDetailBalanceUpdating');

      configure({ balanceStatus: { balanceRefreshFailed: false, balanceReadInFlight: false } });
      rerender(<TokenDetail tokenId={TOKEN_ID} />);
      expect(screen.queryByTestId('token-detail-balance-state')).not.toBeInTheDocument();
    });

    it('lists the latest five inline and links to the full activity', () => {
      renderPage();

      expect(screen.getByTestId('history')).toHaveAttribute('data-num-items', '5');
      fireEvent.click(within(screen.getByTestId('token-detail-activity')).getByRole('button', { name: 'seeAll' }));
      expect(mockNavigate).toHaveBeenCalledWith('/history');
    });

    it('keeps every mixed-faucet note represented in History but draws only this token cards', () => {
      mockActivityItems = [pendingItem('this', TOKEN_ID, 'claiming'), pendingItem('other', 'mtst1other', 'claiming')];
      mockActivityLoading = true;
      renderPage();

      const history = screen.getByTestId('history');
      expect(mockUseActivityClaimList).toHaveBeenCalledWith('', 'all');
      expect(history).toHaveAttribute('data-pending-ids', 'this,other');
      expect(history).toHaveAttribute('data-drawn-pending-ids', 'this');
      expect(history).toHaveAttribute('data-external-loading', 'true');
      expect(within(history).getByText('this')).toBeInTheDocument();
      expect(within(history).queryByText('other')).not.toBeInTheDocument();
    });
  });

  it('renders the hero with the resolved symbol, balance and fiat value', () => {
    renderPage();

    expect(title()).toHaveTextContent('ETH');
    // PageHeader has no horizontal padding of its own — the page supplies it,
    // or the back button's hit area is clipped by an overflow-hidden ancestor.
    expect(screen.getByTestId('nav-header')).toHaveClass('px-4');
    // The market price is the page's number; what is held of it sits under the chart: 12.5 at $2000.
    expect(screen.getByTestId('token-detail-market-price')).toHaveTextContent('$2,000.00');
    expect(screen.getByTestId('token-detail-available')).toHaveTextContent('12.5 ETH');
    expect(screen.getByTestId('token-detail-value')).toHaveTextContent('$25,000.00');
  });

  it('values IETH and charts it at ETH, the symbol the feed quotes it under', () => {
    configure({
      balances: [{ tokenId: TEST_TOKEN_IETH.faucetId, balance: 0.38, metadata: { symbol: 'IETH' } }],
      tokenPrices: {
        ETH: {
          price: 3000,
          change24h: 45,
          percentageChange24h: 1.5,
          observedAt: Date.now(),
          provider: 'binance' as const,
          kind: 'market' as const
        }
      }
    });
    render(<TokenDetail tokenId={TEST_TOKEN_IETH.faucetId} />);

    // 0.38 * 3000, never 0.38 * $1.
    expect(within(screen.getByTestId('token-detail-value')).getByText('$1,140.00')).toBeInTheDocument();
    expect(screen.getByTestId('token-detail-price')).toBeInTheDocument();
    expect(screen.getByTestId('token-detail-price-change')).toHaveTextContent('▲ $44.33 (1.50%)');
    expect(screen.getByRole('radiogroup', { name: 'chartTimeframe' })).toBeInTheDocument();
    expect(mockFetchSourcedKlineSeries).toHaveBeenCalledWith('ETH', '1D', 'binance');
  });

  it('values SDK-authenticated native USDCX at $1 on a level line, without a feed', () => {
    const nativeId = 'mtst1native-usdcx';
    mockNativeFaucetId = nativeId;
    jest.mocked(getNativeAssetIdSync).mockReturnValue(nativeId);
    jest.mocked(getNativeAssetMetadataSync).mockReturnValue({ symbol: 'USDCX', decimals: 6 });
    jest.mocked(getSdkSyncedNativeAssetIdSync).mockReturnValue(nativeId);
    renderPage(
      {
        balances: [{ tokenId: nativeId, balance: 1, metadata: { symbol: 'USDCX', name: 'USDCX', decimals: 6 } }],
        tokenPrices: {}
      },
      nativeId
    );

    expect(screen.getByTestId('token-detail-market-price')).toHaveTextContent('$1.00');
    expect(screen.getByTestId('token-detail-value')).toHaveTextContent('$1.00');
    expect(screen.getByTestId('token-detail-price-change')).toHaveTextContent(/^\$0\.00 \(0\.00%\)$/);
    const line = () => chartPoints();
    expect(line().map(point => point.value)).toEqual(Array(49).fill(1));
    const dayStart = line()[0]!.time;
    // Its right end is the rate now: a dot, which steps aside while a moment is read.
    expect(screen.getByTestId('token-detail-chart-now')).toHaveStyle({ backgroundColor: 'var(--ds-positive-ink)' });
    fireEvent.click(screen.getByTestId('token-detail-timeframe-1W'));
    expect(screen.getByTestId('token-detail-price-range')).toHaveTextContent('tokenDetailRangeWeek');
    expect(line()[0]!.time).toBeLessThan(dayStart);
    expect(mockFetchSourcedKlineSeries).not.toHaveBeenCalled();
  });

  it('values a basket token at its net asset value without a move or a market chart', () => {
    renderPage({
      tokenPrices: {
        ETH: { price: 2, change24h: 0, percentageChange24h: 0, observedAt: Date.now(), kind: 'basket' as const }
      }
    });

    expect(screen.getByTestId('token-detail-hero')).toHaveTextContent('tokenDetailAvailableValue_$25.00');
    expect(screen.getByTestId('token-detail-unit-price')).toHaveTextContent('$2.00');
    expect(screen.queryByTestId('token-detail-price')).not.toBeInTheDocument();
    expect(screen.queryByTestId('token-detail-price-change')).not.toBeInTheDocument();
    expect(screen.queryByTestId('token-detail-composition')).not.toBeInTheDocument();
    expect(mockFetchSourcedKlineSeries).not.toHaveBeenCalled();
  });

  it('charts a basket from its tokens and shows the composition read from its vault', () => {
    const now = Date.now();
    renderPage({
      tokenPrices: {
        ETH: {
          price: 2,
          change24h: 0,
          percentageChange24h: 0,
          observedAt: now,
          kind: 'basket' as const,
          composition: [
            { faucetId: 'mtst1btc', symbol: 'WBTC', priceSymbol: 'BTC', weight: 0.6 },
            { faucetId: 'mtst1sol', symbol: 'SOL', priceSymbol: 'SOL', weight: 0.4 }
          ]
        },
        BTC: {
          price: 60000,
          change24h: 0,
          percentageChange24h: 1,
          observedAt: now,
          provider: 'binance',
          kind: 'market' as const
        },
        SOL: {
          price: 90,
          change24h: 0,
          percentageChange24h: 1,
          observedAt: now,
          provider: 'binance',
          kind: 'market' as const
        }
      }
    });

    expect(screen.getByTestId('token-detail-value')).toHaveTextContent('$25.00');
    expect(screen.getByTestId('token-detail-price')).toBeInTheDocument();
    // Every token up 1% moves the basket 1%.
    expect(screen.getByTestId('token-detail-price-change')).toHaveTextContent('▲ $0.02 (1.00%)');
    expect(mockFetchSourcedKlineSeries).toHaveBeenCalledWith('BTC', '1D', 'binance');
    expect(mockFetchSourcedKlineSeries).toHaveBeenCalledWith('SOL', '1D', 'binance');

    const composition = screen.getByTestId('token-detail-composition');
    expect(within(composition).getByText('basketComposition')).toBeInTheDocument();
    const items = within(composition).getAllByTestId('token-detail-composition-item');
    expect(items.map(item => item.textContent)).toEqual(['WBTC60.0%', 'SOL40.0%']);
    const segments = within(composition).getAllByTestId('token-detail-composition-segment');
    expect(segments.map(segment => segment.style.width)).toEqual(['60%', '40%']);
  });

  it('loads basket candles by constituent symbols without encoding the current weights in their cache key', () => {
    const now = Date.now();
    renderPage({
      tokenPrices: {
        ETH: {
          price: 2,
          change24h: 0,
          percentageChange24h: 0,
          observedAt: now,
          kind: 'basket' as const,
          composition: [
            { faucetId: 'mtst1btc', symbol: 'WBTC', priceSymbol: 'BTC', weight: 0.600004 },
            { faucetId: 'mtst1sol', symbol: 'SOL', priceSymbol: 'SOL', weight: 0.399996 }
          ]
        },
        BTC: {
          price: 60000,
          change24h: 0,
          percentageChange24h: 1,
          observedAt: now,
          provider: 'binance',
          kind: 'market' as const
        },
        SOL: {
          price: 90,
          change24h: 0,
          percentageChange24h: 1,
          observedAt: now,
          provider: 'binance',
          kind: 'market' as const
        }
      }
    });

    const keys = mockUseRetryableSWR.mock.calls.map(([key]) => key);
    expect(keys).toContainEqual(['display-klines', '1D', null, 'BTC:binance', 'SOL:binance']);
  });

  it('charts a basket without a move while one of its tokens has no market quote', () => {
    renderPage({
      tokenPrices: {
        ETH: {
          price: 2,
          change24h: 0,
          percentageChange24h: 0,
          observedAt: Date.now(),
          kind: 'basket' as const,
          composition: [{ faucetId: 'mtst1btc', symbol: 'WBTC', priceSymbol: 'BTC', weight: 1 }]
        }
      }
    });

    expect(screen.getByTestId('token-detail-price')).toBeInTheDocument();
    expect(screen.queryByTestId('token-detail-price-change')).not.toBeInTheDocument();
    expect(screen.getByTestId('token-detail-composition')).toBeInTheDocument();
  });

  it('shows no fiat line and no price section for a token the feed does not quote', () => {
    // Prices have loaded, and ETH is not among them.
    renderPage({
      tokenPrices: {
        BTC: {
          price: 60000,
          change24h: 0,
          percentageChange24h: 0,
          observedAt: Date.now(),
          provider: 'binance',
          kind: 'market' as const
        }
      }
    });

    const hero = screen.getByTestId('token-detail-hero');
    expect(within(hero).getByText('12.50')).toBeInTheDocument();
    // The amount alone, with no value beside it.
    expect(hero.querySelector('p')).toHaveTextContent(/^available$/);
    expect(screen.queryByTestId('token-detail-price')).not.toBeInTheDocument();
  });

  it('keeps the fiat line unavailable for an unquoted asset when nominal pricing is enabled', () => {
    const unquotedId = 'mtst1unquoted';
    mockedHasUnquotedDefaultPrice.mockReturnValue(true);
    try {
      renderPage(
        {
          balances: [{ tokenId: unquotedId, balance: 12.5, metadata: { symbol: 'LOCAL', decimals: 2 } }],
          tokenPrices: {
            BTC: {
              price: 60000,
              change24h: 0,
              percentageChange24h: 0,
              observedAt: Date.now(),
              provider: 'binance',
              kind: 'market'
            }
          }
        },
        unquotedId
      );

      const hero = screen.getByTestId('token-detail-hero');
      expect(within(hero).getByText('12.50')).toBeInTheDocument();
      expect(hero.querySelector('p')).toHaveTextContent(/^available$/);
    } finally {
      mockedHasUnquotedDefaultPrice.mockReturnValue(false);
    }
  });

  it('shows the placeholder dash for the price while prices have not loaded, never a value', () => {
    renderPage({ tokenPrices: {} });

    const hero = screen.getByTestId('token-detail-hero');
    expect(within(hero).getByText('12.50')).toBeInTheDocument();
    expect(hero.querySelector('p')).toHaveTextContent(/^available$/);
    expect(screen.getByTestId('token-detail-unit-price')).toHaveTextContent('\u2014');
  });

  // MICO on mainnet: no list prices it, so no feed answer can give it a fiat line to wait for.
  it('shows no fiat line for a token no list prices, even before prices load', () => {
    mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
    const unlistedId = 'mtst1unlisted';
    renderPage(
      {
        balances: [{ tokenId: unlistedId, balance: 12.5, metadata: { symbol: 'MICO', decimals: 4 } }],
        tokenPrices: {}
      },
      unlistedId
    );

    const hero = screen.getByTestId('token-detail-hero');
    expect(within(hero).getByText('12.50')).toBeInTheDocument();
    expect(hero.querySelector('p')).toHaveTextContent(/^available$/);
  });

  // IETH is priced at ETH, which never takes the nominal rate, so its line waits on the feed.
  it('shows the placeholder dash for the price off mainnet while prices have not loaded, for a listed token', () => {
    mockedHasUnquotedDefaultPrice.mockReturnValue(true);
    try {
      renderPage({
        balances: [{ tokenId: TEST_TOKEN_IETH.faucetId, balance: 0.38, metadata: { symbol: 'IETH' } }],
        tokenPrices: {}
      });

      const hero = screen.getByTestId('token-detail-hero');
      expect(within(hero).getByText('0.38')).toBeInTheDocument();
      expect(hero.querySelector('p')).toHaveTextContent(/^available$/);
      expect(screen.getByTestId('token-detail-unit-price')).toHaveTextContent('\u2014');
    } finally {
      mockedHasUnquotedDefaultPrice.mockReturnValue(false);
    }
  });

  // A cold page: only the stored feed run knows that no market quotes ETH, so the page must read it.
  it('says the price is not known when the stored feed already ruled the market out', async () => {
    const feedKey = `display_feed_v1:${getEffectiveNetworkName()}`;
    mockReadStorage.mockImplementation(key =>
      key === feedKey
        ? Promise.resolve({ fetchedAt: Date.now(), baskets: {}, unquoted: ['ETH'] })
        : new Promise(() => {})
    );
    const view = renderPage({ tokenPrices: {} });
    await act(async () => {});
    view.rerender(<TokenDetail tokenId={TOKEN_ID} />);

    const hero = screen.getByTestId('token-detail-hero');
    expect(within(hero).getByText('12.50')).toBeInTheDocument();
    expect(hero.querySelector('p')).toHaveTextContent(/^available$/);
    expect(screen.getByTestId('token-detail-unit-price')).toHaveTextContent('tokenDetailPnlUnknown');
  });

  // The E2E fixture has no market quote, even when the nominal display setting is on.
  it('shows no fiat line or price section without a quote for the E2E fixture token', () => {
    const previousE2e = process.env.MIDEN_E2E_TEST;
    process.env.MIDEN_E2E_TEST = 'true';
    mockedHasUnquotedDefaultPrice.mockReturnValue(true);
    try {
      renderPage(
        {
          balances: [{ tokenId: 'mtst1fixture', balance: 12.5, metadata: { symbol: 'TST' } }],
          tokenPrices: {
            ETH: {
              price: 2000,
              change24h: 0,
              percentageChange24h: 0,
              observedAt: Date.now(),
              provider: 'binance',
              kind: 'market' as const
            }
          }
        },
        'mtst1fixture'
      );

      const hero = screen.getByTestId('token-detail-hero');
      expect(within(hero).getByText('12.50')).toBeInTheDocument();
      expect(hero.querySelector('p')).toHaveTextContent(/^available$/);
      expect(screen.queryByTestId('token-detail-price')).not.toBeInTheDocument();
    } finally {
      mockedHasUnquotedDefaultPrice.mockReturnValue(false);
      if (previousE2e === undefined) delete process.env.MIDEN_E2E_TEST;
      else process.env.MIDEN_E2E_TEST = previousE2e;
    }
  });

  it('draws the token over one big number: its 72px logo, its name as the page heading, the price', () => {
    renderPage();

    const hero = screen.getByTestId('token-detail-hero');
    const logo = within(hero).getByTestId('token-logo');
    expect(logo).toHaveAttribute('data-faucet-id', TOKEN_ID);
    expect(logo).toHaveClass('size-18!');
    expect(within(hero).getByRole('heading', { level: 1 })).toBe(title());
    expect(within(hero).getByTestId('token-detail-figure')).toHaveClass('text-5xl', 'text-ink');
  });

  it.each([
    [1, 'text-5xl'],
    [82365.07, 'text-5xl'],
    [123456789.12, 'text-4xl']
  ])('draws a price of %p at %s: only a long number steps down', (price, size) => {
    renderPage({ priceInfo: { price, change24h: 0 } });
    expect(screen.getByTestId('token-detail-figure')).toHaveClass(size, 'leading-[1.05]');
  });

  it('puts what is held in boxes, with semi-bold labels', () => {
    renderPage();
    const holdings = screen.getByTestId('token-detail-holdings');
    expect(holdings).toHaveClass('grid', 'grid-cols-2', 'gap-2');
    for (const [testId, label] of [
      ['token-detail-available', 'available'],
      ['token-detail-value', 'tokenDetailValue']
    ] as const) {
      const box = within(holdings).getByTestId(testId);
      expect(box).toHaveClass('bg-metric');
      expect(box).not.toHaveClass('bg-fill');
      expect(within(box).getByText(label)).toHaveClass('font-semibold');
    }
  });

  // 0.00949 is 0.0094 to spend: neither figure may round it up.
  it('rounds the amount and its value down, to the same digits', () => {
    renderPage({
      balances: [{ tokenId: TOKEN_ID, balance: 0.00949, metadata: { symbol: 'ETH' } }],
      priceInfo: { price: 1, change24h: 0 }
    });
    expect(screen.getByTestId('token-detail-available')).toHaveTextContent('0.0094 ETH');
    expect(screen.getByTestId('token-detail-value')).toHaveTextContent('$0.0094');
  });

  it('multiplies in decimals, so rounding down does not lose a cent to float error', () => {
    renderPage({
      balances: [{ tokenId: TOKEN_ID, balance: 4.35, metadata: { symbol: 'ETH' } }],
      priceInfo: { price: 100, change24h: 0 }
    });
    expect(screen.getByTestId('token-detail-value')).toHaveTextContent('$435.00');
  });

  it('expands precision for a small non-zero balance and its value', () => {
    renderPage({
      balances: [{ tokenId: TOKEN_ID, balance: 0.001234, metadata: { symbol: 'ETH' } }],
      priceInfo: { price: 2, change24h: 0 }
    });

    expect(screen.getByTestId('token-detail-available')).toHaveTextContent('0.0012 ETH');
    expect(screen.getByTestId('token-detail-value')).toHaveTextContent('$0.0024');
  });

  it('forwards account address, tokenId and fullHistory to the History template', () => {
    renderPage();

    // Under its own section header. `fullHistory` is what selects the Activity tab's shared rows
    // (`Card` + `ActivityRow`) and the shared `EmptyState` (covered in HistoryView.test.tsx).
    const history = within(screen.getByTestId('token-detail-activity')).getByTestId('history');
    expect(history).toHaveAttribute('data-address', 'pk-123');
    expect(history).toHaveAttribute('data-token-id', TOKEN_ID);
    expect(history).toHaveAttribute('data-full-history', 'true');
  });

  // The caption list starts flush under the heading on its own; a margin pulling it up would also
  // pull up History's empty, error and loading branches, which keep their own spacing.
  it('hands History the caption style without a negative margin', () => {
    renderPage();

    const section = screen.getByTestId('token-detail-activity');
    const history = within(section).getByTestId('history');
    expect(history).toHaveAttribute('data-date-style', 'caption');
    const negativeMargins: string[] = [];
    for (let node = history.parentElement; node && node !== section; node = node.parentElement) {
      negativeMargins.push(...Array.from(node.classList).filter(name => name.startsWith('-m')));
    }
    expect(negativeMargins).toEqual([]);
  });

  it('calls goBack from the navigation header', () => {
    renderPage();

    fireEvent.click(screen.getByTestId('nav-back'));

    expect(mockGoBack).toHaveBeenCalledTimes(1);
  });

  it('navigates to /send with the tokenId and to /receive from the action buttons', () => {
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    expect(mockNavigate).toHaveBeenCalledWith({ pathname: '/send', search: `?tokenId=${TOKEN_ID}` });

    fireEvent.click(screen.getByRole('button', { name: 'receive' }));
    expect(mockNavigate).toHaveBeenCalledWith('/receive');
  });

  it('draws Send and Receive as a pill pair, each in the colour of the flow it opens', () => {
    renderPage();

    const send = screen.getByTestId('token-detail-send');
    const receive = screen.getByTestId('token-detail-receive');
    expect(send).toBe(screen.getByRole('button', { name: 'send' }));
    expect(receive).toBe(screen.getByRole('button', { name: 'receive' }));
    // The 48px pill, each filled with its own flow's action colour — the tab bar's pairing.
    expect(send).toHaveClass('rounded-full', 'h-12', 'bg-accent-send', 'flex-1');
    expect(receive).toHaveClass('rounded-full', 'h-12', 'bg-accent-receive', 'flex-1');
    expect(send.className).not.toContain('bg-accent-primary');
    expect(receive.className).not.toContain('bg-fill');
    // 10px apart, each taking half the row.
    expect(send.parentElement).toBe(receive.parentElement);
    expect(send.parentElement).toHaveClass('flex', 'gap-2.5');
    // The tap haptic comes from Button itself.
    fireEvent.click(send);
    expect(mockHapticLight).toHaveBeenCalled();
  });

  it('separates sections with spacing, not full-width rules', () => {
    const { container } = renderPage();

    expect(container.querySelector('hr')).toBeNull();
    expect(screen.getByTestId('token-detail-price').parentElement).toHaveClass('gap-8', 'px-4');
  });

  it('orders the page: price, holdings, activity, token info', () => {
    renderPage();
    const sections = ['price', 'holdings', 'activity', 'info'].map(id => screen.getByTestId(`token-detail-${id}`));
    for (const [index, section] of sections.slice(1).entries()) {
      expect(sections[index]!.compareDocumentPosition(section)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
    const heading = within(screen.getByTestId('token-detail-activity')).getByRole('heading', { level: 2 });
    expect(heading).toHaveTextContent('recentActivity');
    expect(heading).toHaveClass('text-title-section', 'text-ink');
    expect(enMessages.recentActivity).toBe('Recent activity');
  });

  describe('symbol / metadata / balance fallbacks', () => {
    it('falls back to allTokensMetadata when the token is absent from balances', () => {
      // Empty balances -> no matching token -> metadata comes from the
      // allTokensMetadata map keyed by tokenId.
      renderPage({ balances: [], metadata: { [PLAIN_ID]: { symbol: 'BTC' } } }, PLAIN_ID);

      expect(title()).toHaveTextContent('BTC');
      // token undefined -> balance defaults to 0.
      expect(screen.getByText('0.00')).toBeInTheDocument();
    });

    it('shows the "unknown" symbol and zero balance when nothing resolves', () => {
      // balances undefined path (optional chaining short-circuits) + empty
      // metadata map -> metadata undefined -> symbol falls back to t('unknown').
      renderPage({ balances: null, metadata: {} }, PLAIN_ID);

      expect(title()).toHaveTextContent('unknown');
      // The logo is keyed by the faucet alone, so an unresolved symbol still asks for this faucet's logo.
      expect(screen.getByTestId('token-logo')).toHaveAttribute('data-faucet-id', PLAIN_ID);
    });

    it('handles a matched token whose balance is nullish', () => {
      renderPage({ balances: [{ tokenId: PLAIN_ID, metadata: { symbol: 'USDC' } }] }, PLAIN_ID);

      expect(title()).toHaveTextContent('USDC');
      // balance ?? 0 -> "0.00".
      expect(screen.getByText('0.00')).toBeInTheDocument();
    });
  });

  // jsdom has no `matchMedia`, so AnimatedNumber only travels once a test installs one.
  describe('a balance still loading', () => {
    beforeEach(() => {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
      });
    });

    afterEach(() => {
      Reflect.deleteProperty(window, 'matchMedia');
    });

    it('shows an em dash, not $0.00, when the quote is ready and the balance read has not landed', () => {
      const metadata = { symbol: 'ETH', name: 'Ether', decimals: 18 };
      configure({ metadata: { [TOKEN_ID]: metadata } });
      const unread = {
        data: [{ tokenId: TOKEN_ID, balance: 0, metadata }],
        isLoading: true,
        isValidating: true,
        mutate: jest.fn()
      };
      mockUseAllBalances.mockReturnValue(unread);
      const { rerender } = render(<TokenDetail tokenId={TOKEN_ID} />);

      const holdings = screen.getByTestId('token-detail-holdings');
      expect(holdings).not.toHaveTextContent('0.00');
      expect(screen.getByTestId('token-detail-available')).toHaveTextContent('\u2014');
      expect(screen.getByTestId('token-detail-value')).toHaveTextContent('\u2014');

      mockUseAllBalances.mockReturnValue({ ...unread, isLoading: false, isValidating: false });
      rerender(<TokenDetail tokenId={TOKEN_ID} />);
      expect(screen.getByTestId('token-detail-value')).toHaveTextContent('$0.00');
    });

    it('shows the placeholder while balances load, then lands on the first balance and its fiat value', () => {
      configure({ metadata: { [TOKEN_ID]: { symbol: 'ETH', name: 'Ether', decimals: 18 } } });
      mockUseAllBalances.mockReturnValue({ data: undefined });
      const { rerender } = render(<TokenDetail tokenId={TOKEN_ID} />);

      // Both wait on the same dash, never a fabricated 0.00 or $0.00.
      expect(screen.getByTestId('token-detail-available')).toHaveTextContent('\u2014');
      expect(screen.getByTestId('token-detail-value')).toHaveTextContent('\u2014');
      expect(screen.getByTestId('token-detail-holdings')).not.toHaveTextContent('0.00');

      mockUseAllBalances.mockReturnValue({
        data: [{ tokenId: TOKEN_ID, balance: 12.5, metadata: { symbol: 'ETH' } }]
      });
      rerender(<TokenDetail tokenId={TOKEN_ID} />);

      expect(screen.getByTestId('token-detail-available')).toHaveTextContent('12.5 ETH');
      expect(screen.getByTestId('token-detail-value')).toHaveTextContent('$25,000.00');
    });
  });

  // The hero is the most emphatic number in the wallet. For a faucet whose
  // decimals never resolved, `balance` was divided by the placeholder's guessed
  // 6 upstream, so it is not this user's holding — and the fiat line under it is
  // that same wrong number multiplied by a price.
  describe('a token whose scale never resolved', () => {
    const unresolved = { symbol: 'Unknown', name: 'Unknown', decimals: 6, scaleIsUnknown: true };

    it('shows an em dash instead of a quantity', () => {
      renderPage({
        balances: [{ tokenId: TOKEN_ID, balance: 12.5, metadata: unresolved }],
        priceInfo: { price: 2000, change24h: 0 }
      });

      expect(screen.getByTestId('token-detail-available')).toHaveTextContent(/—$/);
      expect(screen.getByTestId('token-detail-value')).toHaveTextContent(/—$/);
      expect(screen.getByTestId('token-detail-holdings')).not.toHaveTextContent('12.5');
    });

    it('omits the fiat line rather than pricing a quantity it does not have', () => {
      renderPage({
        balances: [{ tokenId: TOKEN_ID, balance: 12.5, metadata: unresolved }],
        tokenPrices: {
          ETH: {
            price: 2000,
            change24h: 0,
            percentageChange24h: 0,
            observedAt: Date.now(),
            provider: 'binance',
            kind: 'market' as const
          }
        }
      });

      // The market price elsewhere on the page is a price PER token and does not
      // depend on the scale, so it stays. What goes is 12.5 × $2000, the value
      // of a holding the wallet cannot size.
      expect(screen.getByTestId('token-detail-price')).toBeInTheDocument();
      expect(screen.queryByText('$25,000.00')).not.toBeInTheDocument();
    });

    it('still names the token in the header and the logo', () => {
      renderPage({ balances: [{ tokenId: PLAIN_ID, balance: 12.5, metadata: unresolved }] }, PLAIN_ID);

      expect(title()).toHaveTextContent('Unknown');
    });
  });

  describe('container sizing', () => {
    it('uses the full-size class on mobile', () => {
      const { container } = renderPage({ isMobile: true });
      expect((container.firstChild as HTMLElement).className).toContain('h-full w-full');
    });

    it('uses the full-size class in the side panel', () => {
      const { container } = renderPage({ isMobile: false, appEnv: { fullPage: false, sidePanel: true } });
      expect((container.firstChild as HTMLElement).className).toContain('h-full w-full');
    });

    it('uses the wide class on the full page', () => {
      const { container } = renderPage({ isMobile: false, appEnv: { fullPage: true, sidePanel: false } });
      expect((container.firstChild as HTMLElement).className).toContain('w-[600px]');
    });

    it('uses the popup class otherwise', () => {
      const { container } = renderPage({ isMobile: false, appEnv: { fullPage: false, sidePanel: false } });
      expect((container.firstChild as HTMLElement).className).toContain('w-[360px]');
    });
  });

  describe('price chart', () => {
    it.each([
      [1.0001, '$1.000100'],
      [0.99999, '$0.999990'],
      [0.9999995, '$1.000000'],
      [0.0000001234, '$0.00000012']
    ])('shows the USDC unit price %p with six decimals', (price, display) => {
      renderPage(
        {
          balances: [{ tokenId: MIDEN_USDC_FAUCET, balance: 1, metadata: { symbol: 'USDC', decimals: 6 } }],
          tokenPrices: {
            USDC: {
              price,
              change24h: 0,
              percentageChange24h: 0,
              observedAt: Date.now(),
              provider: 'binance',
              kind: 'market' as const
            }
          }
        },
        MIDEN_USDC_FAUCET
      );

      expect(screen.getByTestId('token-detail-market-price')).toHaveTextContent(display);
      hold(0);
      expect(screen.getByTestId('token-detail-market-price')).toHaveTextContent('$1.000000');
    });

    it('shows the percent change, not the USD change, for a large-price token', () => {
      // A realistic BTC quote: down $335.30 in USD, which is -0.405% of the price 24h ago. The page
      // once read the USD figure as a percent and showed "-335.3%".
      renderPage({
        priceInfo: { price: 82365.071, change24h: -335.3, percentageChange24h: -0.40541 }
      });

      const change = screen.getByTestId('token-detail-price-change');
      expect(change).toHaveTextContent('▼ $335.28 (0.41%)');
      expect(change).toHaveClass('text-negative-tint-ink');
      expect(screen.getByTestId('token-detail-price-range')).toHaveTextContent('tokenDetailRangeDay');
    });

    it.each([
      [3.2, 'text-positive-ink', '▲ $62.02 (3.20%)', '--ds-positive-ink'],
      [-1.5, 'text-negative-tint-ink', '▼ $30.46 (1.50%)', '--ds-negative-tint-ink'],
      // Rounds to 0.00 as shown, so neither an arrow nor a colour.
      [-0.004, null, '$0.08 (0.00%)', '--ds-muted'],
      [0, null, '$0.00 (0.00%)', '--ds-muted']
    ])('shows a %p%% day and draws the line in its colour', (percentageChange24h, inkClass, text, colour) => {
      // A USD change far from the percent, so a line that read `change24h` would fail.
      renderPage({ priceInfo: { price: 2000, change24h: percentageChange24h * 100, percentageChange24h } });

      const change = screen.getByTestId('token-detail-price-change');
      expect(change.textContent).toBe(text);
      expect(change.getAttribute('class')).toBe(inkClass);
      expect(screen.getByTestId('chart-container')).toHaveAttribute('data-color', `var(${colour})`);
    });

    it('measures every range but the day from the start of its own line', () => {
      renderPage({
        priceInfo: { price: 2000, change24h: 0, percentageChange24h: 5 },
        klineData: [
          { time: 1_700_000_000_000, value: 2500 },
          { time: 1_700_000_060_000, value: 2000 }
        ]
      });
      expect(screen.getByTestId('token-detail-price-change')).toHaveTextContent('(5.00%)');

      fireEvent.click(screen.getByTestId('token-detail-timeframe-1W'));

      expect(screen.getByTestId('token-detail-price-change')).toHaveTextContent('▼ $500.00 (20.00%)');
      expect(screen.getByTestId('token-detail-price-range')).toHaveTextContent('tokenDetailRangeWeek');
      expect(screen.getByTestId('chart-container')).toHaveAttribute('data-color', 'var(--ds-negative-tint-ink)');
    });

    describe('holding the line', () => {
      const price = () => screen.getByTestId('token-detail-market-price');

      it('reads that moment in the big number while held, and the live price again once let go', () => {
        renderPage();
        expect(screen.queryByTestId('token-detail-chart-now')).toBeNull();

        hold(0);
        expect(price()).toHaveTextContent('$1.00');
        expect(mockHapticLight).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('token-detail-chart-cursor')).toHaveStyle({ left: '0%' });
        // A time of day, not the range's name.
        expect(screen.getByTestId('token-detail-price-range')).toHaveTextContent(/^\d\d:\d\d$/);

        movePointer(100);
        expect(price()).toHaveTextContent('$2.00');
        fireEvent.pointerUp(reader());
        expect(price()).toHaveTextContent('$2,000.00');
        expect(screen.queryByTestId('token-detail-chart-cursor')).toBeNull();
        expect(screen.getByTestId('token-detail-price-range')).toHaveTextContent('tokenDetailRangeDay');
      });

      it('lets go when the touch turns into a scroll', () => {
        renderPage();
        hold(0);
        fireEvent.pointerCancel(reader());
        expect(price()).toHaveTextContent('$2,000.00');
      });

      it('leaves a touch at the screen edge to the back swipe', () => {
        renderPage();
        hold(0, 10);
        movePointer(100);
        expect(price()).toHaveTextContent('$2,000.00');
        expect(mockHapticLight).not.toHaveBeenCalled();
      });

      it('is a slider for the keyboard', () => {
        renderPage();
        expect(reader()).toHaveAttribute('role', 'slider');
        expect(reader()).toHaveAttribute('aria-valuenow', '2');
        fireEvent.keyDown(reader(), { key: 'ArrowLeft' });
        expect(price()).toHaveTextContent('$2.00');
        expect(reader()).toHaveAttribute('aria-valuetext', expect.stringContaining('$2.00'));
        fireEvent.keyDown(reader(), { key: 'Home' });
        expect(price()).toHaveTextContent('$1.00');
        fireEvent.blur(reader());
        expect(price()).toHaveTextContent('$2,000.00');
      });
    });

    it('shows a skeleton in the chart slot until the first kline load resolves', () => {
      renderPage({ klineLoading: true });

      const price = screen.getByTestId('token-detail-price');
      expect(price.querySelector('[data-slot="skeleton"]')).not.toBeNull();
      expect(screen.queryByTestId('line-chart')).not.toBeInTheDocument();
      // The price and its change do not wait on the chart.
      expect(screen.getByTestId('token-detail-price-change')).toBeInTheDocument();
    });

    it('keeps the previous line dimmed, busy and without prices until the selected timeframe has loaded', async () => {
      const hour = deferred<{ series: KlineSeries; provider: 'binance' }>();
      const now = Date.now();
      const candles = (start: number, end: number) => ({
        provider: 'binance' as const,
        series: {
          stepMs: 60_000,
          points: [
            { time: now - 60_000, value: start },
            { time: now, value: end }
          ]
        }
      });
      configure();
      mockReadStorage.mockResolvedValue(null);
      mockUseRetryableSWR.mockImplementation(jest.requireActual<typeof import('lib/swr')>('lib/swr').useRetryableSWR);
      mockFetchSourcedKlineSeries.mockImplementation((_symbol, timeframe) =>
        timeframe === '1D' ? Promise.resolve(candles(10, 20)) : hour.promise
      );
      render(
        <SWRConfig value={{ provider: () => new Map() }}>
          <TokenDetail tokenId={TOKEN_ID} />
        </SWRConfig>
      );
      await waitFor(() => expect(screen.getByTestId('yaxis')).toHaveAttribute('data-domain', '[9.5,20.5]'));

      fireEvent.click(screen.getByTestId('token-detail-timeframe-1H'));
      await waitFor(() => expect(mockFetchSourcedKlineSeries).toHaveBeenCalledWith('ETH', '1H', 'binance'));
      const chart = screen.getByTestId('token-detail-chart');
      expect(chart).toHaveClass('opacity-40', 'pointer-events-none');
      expect(chart).toHaveAttribute('aria-busy', 'true');
      // Its figures stay the day's until the hour's line is in, and it cannot be read.
      expect(screen.getByTestId('token-detail-price-range')).toHaveTextContent('tokenDetailRangeDay');
      hold(0);
      expect(screen.queryByTestId('token-detail-chart-cursor')).toBeNull();
      fireEvent.pointerUp(reader());

      await act(async () => hour.resolve(candles(30, 40)));
      await waitFor(() => expect(screen.getByTestId('yaxis')).toHaveAttribute('data-domain', '[29.5,40.5]'));
      expect(chart).not.toHaveClass('opacity-40');
      expect(chart).not.toHaveAttribute('aria-busy');
      expect(screen.getByTestId('token-detail-price-range')).toHaveTextContent('tokenDetailRangeHour');
    });

    it.each([
      ['empty', []],
      ['null', null]
    ])('shows unavailable history instead of a fabricated flat line when kline data is %s', (_state, klineData) => {
      renderPage({ klineData });

      expect(screen.getByTestId('token-detail-chart-unavailable')).toHaveTextContent('unavailable');
      expect(screen.queryByTestId('line-chart')).not.toBeInTheDocument();
    });

    it('computes a padded y-domain from real kline data', () => {
      renderPage(); // default kline [1,2,3]

      const domain = JSON.parse(screen.getByTestId('yaxis').getAttribute('data-domain') as string);
      const padding = (3 - 1) * 0.05;
      expect(domain).toEqual([1 - padding, 3 + padding]);
    });

    it('switches timeframes, firing haptics and re-running the kline query', () => {
      const latestKlineQuery = () =>
        mockUseRetryableSWR.mock.calls.filter(([key]) => Array.isArray(key) && key[0] === 'display-klines').at(-1);
      renderPage();

      // Default active timeframe is 1D.
      expect(latestKlineQuery()).toEqual([
        ['display-klines', '1D', null, 'ETH:binance'],
        expect.any(Function),
        expect.objectContaining({ dedupingInterval: 60_000 })
      ]);

      fireEvent.click(screen.getByRole('radio', { name: '1H' }));
      expect(mockHapticSelection).toHaveBeenCalledTimes(1);
      expect(latestKlineQuery()).toEqual([
        ['display-klines', '1H', null, 'ETH:binance'],
        expect.any(Function),
        expect.anything()
      ]);

      fireEvent.click(screen.getByRole('radio', { name: '1W' }));
      expect(mockHapticSelection).toHaveBeenCalledTimes(2);
      expect(latestKlineQuery()).toEqual([
        ['display-klines', '1W', null, 'ETH:binance'],
        expect.any(Function),
        expect.anything()
      ]);

      // Every timeframe chip is present.
      for (const tf of ['1H', '1D', '1W', '1M', 'YTD']) {
        expect(screen.getByRole('radio', { name: tf })).toBeInTheDocument();
      }
    });

    it('renders the timeframes as the shared segmented control, the selected one on the solid accent bubble', () => {
      renderPage();

      const option = (tf: string) => screen.getByTestId(`token-detail-timeframe-${tf}`);
      const bubbleIn = (tf: string) => option(tf).querySelector('[data-slot="motion-highlight"]');

      // Equal-width segments across the chart: the columns of the group's grid, 44px tall.
      expect(screen.getByRole('radiogroup', { name: 'chartTimeframe' })).toHaveClass(
        'grid',
        'w-full',
        'grid-flow-col',
        'auto-cols-fr'
      );
      expect(option('1D')).toHaveClass('min-w-0', 'h-11');

      expect(option('1D')).toHaveAttribute('role', 'radio');
      expect(option('1D')).toHaveAttribute('aria-checked', 'true');
      expect(option('1W')).toHaveAttribute('aria-checked', 'false');
      expect(bubbleIn('1D')).toHaveClass('bg-accent-primary', 'shadow-raised');
      expect(option('1D')).toHaveClass('text-accent-brand-on');
      expect(bubbleIn('1W')).toBeNull();

      fireEvent.click(option('1W'));

      expect(mockHapticSelection).toHaveBeenCalledTimes(1);
      expect(option('1W')).toHaveAttribute('aria-checked', 'true');
      expect(option('1D')).toHaveAttribute('aria-checked', 'false');
      expect(bubbleIn('1W')).not.toBeNull();
      expect(bubbleIn('1D')).toBeNull();
      // One bubble, carried over on the same layoutId, so it slides rather than cross-fading.
      expect(document.querySelectorAll('[data-slot="motion-highlight"]')).toHaveLength(1);
    });

    it('stays silent when the active timeframe is tapped again', () => {
      renderPage();

      fireEvent.click(screen.getByTestId('token-detail-timeframe-1D'));

      expect(mockHapticSelection).not.toHaveBeenCalled();
    });
  });

  describe('token info card', () => {
    it('starts folded behind the short id, and unfolds on a tap', () => {
      renderPage();
      const toggle = screen.getByTestId('token-detail-info-fold-toggle');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(toggle).toHaveTextContent('tokenInfo');
      expect(toggle).toHaveTextContent(`${TOKEN_ID.slice(0, 8)}…${TOKEN_ID.slice(-4)}`);
      expect(screen.queryByTestId('token-detail-explorer')).toBeNull();
      fireEvent.click(toggle);
      expect(screen.getByTestId('token-detail-explorer')).toBeInTheDocument();
    });

    it.each([
      ['an unverified token', 'unverified', { symbol: 'ETH' }],
      ['a token whose scale is unknown', 'verified', { symbol: 'ETH', decimals: 6, scaleIsUnknown: true }]
    ])('starts open for %s, whose details the user should see', (_case, verification, metadata) => {
      mockVerifyToken.mockReturnValue(verification);
      renderPage({ balances: [{ tokenId: TOKEN_ID, balance: 1, metadata }] });
      expect(screen.getByTestId('token-detail-info-fold-toggle')).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByTestId('token-detail-explorer')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('token-detail-info-fold-toggle'));
      expect(screen.queryByTestId('token-detail-explorer')).toBeNull();
    });

    it('shows a distinct metadata name while keeping the symbol as the page title', () => {
      const name = 'Synthetic Testnet Asset Name 32';
      renderInfo({
        balances: [{ tokenId: TOKEN_ID, balance: 12.5, metadata: { name, symbol: 'IETH', decimals: 8 } }]
      });

      expect(title()).toHaveTextContent('IETH');
      expect(within(screen.getByTestId('token-detail-name')).getByText(name)).toBeInTheDocument();
    });

    it('omits a duplicate token name when it is the symbol', () => {
      renderInfo({ balances: [{ tokenId: TOKEN_ID, balance: 1, metadata: { name: 'IETH', symbol: 'IETH' } }] });

      expect(screen.queryByTestId('token-detail-name')).not.toBeInTheDocument();
    });

    it('reveals the full faucet id through an accessible disclosure', () => {
      renderInfo();

      const toggle = screen.getByTestId('token-detail-contract-toggle');
      expect(toggle).toHaveAttribute('type', 'button');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      toggle.focus();
      expect(toggle).toHaveFocus();
      fireEvent.click(toggle);

      const fullId = screen.getByTestId('token-detail-full-faucet-id');
      expect(fullId.textContent).toBe(TOKEN_ID);
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(document.getElementById(toggle.getAttribute('aria-controls') ?? '')).toContainElement(fullId);
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByTestId('token-detail-full-faucet-id')).not.toBeInTheDocument();
    });

    it('renders the faucet id under the name the transaction page uses, trimmed and copyable', () => {
      renderInfo({ network: MIDEN_NETWORK_NAME.DEVNET });

      const info = screen.getByTestId('token-detail-info');
      const contract = within(info).getByTestId('token-detail-contract');
      // The shared DetailCard: flat rows on the page with hairlines between them.
      expect(contract.parentElement).toHaveClass('divide-y', 'divide-hairline');
      expect(contract.parentElement).not.toHaveClass('rounded-2xl');
      // One name for one thing: "Faucet ID", as the transaction detail page says it.
      expect(within(contract).getByText('faucetId')).toBeInTheDocument();

      const toggle = within(contract).getByRole('button', { expanded: false });
      expect(toggle).toHaveTextContent(`${TOKEN_ID.slice(0, 8)}…${TOKEN_ID.slice(-4)}`);
      expect(toggle).not.toHaveTextContent(TOKEN_ID);
      fireEvent.click(toggle);
      expect(within(contract).getByTestId('token-detail-full-faucet-id')).toHaveTextContent(TOKEN_ID);
      const copy = within(contract).getByRole('button', { name: 'copyToClipboard' });
      expect(copy).toHaveAttribute('data-testid', 'token-detail-copy-contract');
      expect(copy).toHaveClass('text-ink');

      expect(within(info).getByText('fungible')).toBeInTheDocument();
      expect(within(info).getByText('devnet')).toBeInTheDocument();
    });

    // The legacy network list and its stored id never name mainnet, so they read Testnet on a mainnet wallet.
    it("names the wallet's own network, Mainnet on a mainnet wallet", () => {
      renderInfo({ network: MIDEN_NETWORK_NAME.MAINNET });

      expect(within(screen.getByTestId('token-detail-info')).getByText('mainnet')).toBeInTheDocument();
      expect(enMessages.mainnet).toBe('Mainnet');
    });

    it('copies the full faucet id, not the truncated display value', async () => {
      mockClipboardWrite.mockResolvedValue(undefined);
      renderInfo();

      fireEvent.click(screen.getByTestId('token-detail-contract-toggle'));
      const copy = screen.getByTestId('token-detail-copy-contract');

      await act(async () => {
        fireEvent.click(copy);
      });

      expect(mockClipboardWrite).toHaveBeenCalledWith({ string: TOKEN_ID });
      expect(mockHapticLight).toHaveBeenCalled();
      // Its name follows the action through: after the copy it announces that it copied.
      expect(copy).toHaveAccessibleName('copied');
    });

    it('opens the MidenScan explorer for this faucet in the in-app browser', () => {
      const explorerUrl = `https://devnet.midenscan.com/account/${TOKEN_ID}`;
      renderInfo({ explorerUrl });

      expect(mockGetExplorerAccountUrl).toHaveBeenCalledWith(TOKEN_ID);

      const explorerRow = screen.getByTestId('token-detail-explorer');
      expect(explorerRow).toHaveTextContent('viewOnMidenscan');
      // The arrow svg ships with fill="none", so it draws only with a fill of its own, like the glyph it
      // replaced; it is decoration beside the label.
      const arrow = explorerRow.querySelector('svg');
      expect(arrow).toHaveAttribute('fill', 'currentColor');
      expect(arrow).toHaveAttribute('aria-hidden', 'true');

      fireEvent.click(explorerRow);

      expect(mockOpenExternalUrl).toHaveBeenCalledWith({ url: explorerUrl, title: 'Midenscan' });
      expect(mockHapticLight).toHaveBeenCalled();
    });

    it('hides the MidenScan row on a build with no explorer configured', () => {
      renderInfo({ explorerUrl: null });

      expect(screen.queryByTestId('token-detail-explorer')).not.toBeInTheDocument();
      expect(mockOpenExternalUrl).not.toHaveBeenCalled();
    });

    it("shows the faucet's description first, stacked under its label", () => {
      const description = 'A bridged stablecoin that the Miden faucet mints one to one against USDC.';
      renderInfo({ balances: [{ tokenId: PLAIN_ID, balance: 1, metadata: { symbol: 'ETH', description } }] }, PLAIN_ID);

      const info = screen.getByTestId('token-detail-info');
      const row = within(info).getByTestId('token-detail-description');
      expect(within(row).getByText('tokenDescription')).toBeInTheDocument();
      expect(within(row).getByText(description)).toBeInTheDocument();
      // Stacked, so the long text wraps under the label instead of being cut beside it.
      expect(row).toHaveClass('flex-col');
      // It describes the token, so it comes before the identifier rows.
      expect(row.nextElementSibling).toBe(within(info).getByTestId('token-detail-contract'));
    });

    it('reads the description from the base metadata when the balances do not list the token', () => {
      renderInfo(
        { balances: [], metadata: { [PLAIN_ID]: { symbol: 'ETH', description: 'From the faucet.' } } },
        PLAIN_ID
      );

      expect(screen.getByTestId('token-detail-description')).toHaveTextContent('From the faucet.');
    });

    it.each([
      ['undefined', undefined],
      ['empty', '']
    ])('shows no description row when the description is %s', (_case, description) => {
      renderInfo({ balances: [{ tokenId: PLAIN_ID, balance: 1, metadata: { symbol: 'ETH', description } }] }, PLAIN_ID);

      expect(screen.getByTestId('token-detail-contract')).toBeInTheDocument();
      expect(screen.queryByTestId('token-detail-description')).not.toBeInTheDocument();
      expect(screen.queryByText('tokenDescription')).not.toBeInTheDocument();
    });

    it.each([
      ['another', 'From the faucet.'],
      ['no', undefined]
    ])(
      "describes testnet iETH in the wallet's words when the faucet carries %s description (#477)",
      (_case, description) => {
        mockTestNetworkKey = 'testnet';
        // The document lists IETH at this faucet.
        mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
        renderInfo({ balances: [{ tokenId: TOKEN_ID, balance: 1, metadata: { symbol: 'IETH', description } }] });

        const row = screen.getByTestId('token-detail-description');
        expect(row).toHaveTextContent('testIethDescription');
        expect(row).not.toHaveTextContent('From the faucet.');
      }
    );

    it("shows the faucet's own description for iETH off testnet", () => {
      mockTestNetworkKey = 'devnet';
      renderInfo({
        balances: [{ tokenId: TOKEN_ID, balance: 1, metadata: { symbol: 'IETH', description: 'From the faucet.' } }]
      });

      const row = screen.getByTestId('token-detail-description');
      expect(row).toHaveTextContent('From the faucet.');
      expect(row).not.toHaveTextContent('testIethDescription');
    });
  });

  describe('the Unverified mark', () => {
    it.each(['verified', 'unknown'] as const)('hides the Unverified mark for a %s token', verification => {
      mockVerifyToken.mockReturnValue(verification);
      renderPage();

      expect(screen.queryByTestId('token-detail-unverified')).not.toBeInTheDocument();
      expect(mockVerifyToken).toHaveBeenCalledWith(TOKEN_ID);
    });

    it('marks an unverified token with a badge on its logo and a pill that opens the explanation', () => {
      mockVerifyToken.mockReturnValue('unverified');
      renderPage();

      // The warning badge rides on the token's own mark.
      expect(within(screen.getByTestId('token-logo')).getByTestId('token-detail-unverified-badge')).toBeInTheDocument();

      const mark = screen.getByTestId('token-detail-unverified');
      // In the hero, under its number, not buried further down the page.
      expect(screen.getByTestId('token-detail-hero').lastElementChild).toBe(mark);

      // One tinted pill: the warning glyph, "Unverified token", an info glyph; no paragraph on the page.
      const pill = screen.getByTestId('token-detail-unverified-pill');
      expect(pill).toHaveTextContent('unverifiedTokenTitle');
      expect(pill).toHaveClass('text-pending-tint-ink');
      expect(within(mark).queryByRole('note')).not.toBeInTheDocument();

      // Tapping it opens the sheet and reports it expanded; closing the sheet collapses it.
      expect(screen.queryByTestId('unverified-token-sheet')).not.toBeInTheDocument();
      expect(pill).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(pill);
      expect(screen.getByTestId('unverified-token-sheet')).toBeInTheDocument();
      expect(pill).toHaveAttribute('aria-expanded', 'true');
      fireEvent.click(screen.getByTestId('unverified-token-sheet'));
      expect(screen.queryByTestId('unverified-token-sheet')).not.toBeInTheDocument();
    });

    it('draws no badge on the logo of a verified token', () => {
      mockVerifyToken.mockReturnValue('verified');
      renderPage();

      expect(screen.queryByTestId('token-detail-unverified-badge')).not.toBeInTheDocument();
    });
  });

  describe('hiding the token', () => {
    const KEY = 'hidden-tokens:v1:testnet:pk-123';
    const toggle = () => screen.getByTestId('token-detail-hide-toggle');
    const renderReady = async (stored: string[] = []) => {
      mockReadStorage.mockResolvedValue(stored);
      renderInfo();
      await waitFor(() => expect(toggle()).toBeEnabled());
    };

    it("offers Hide token with the eye-off glyph, in the explorer row's text-action style", async () => {
      await renderReady();

      expect(within(screen.getByTestId('token-detail-info')).getByTestId('token-detail-hide-toggle')).toBe(toggle());
      expect(toggle()).toHaveTextContent('hideToken');
      expect(toggle()).toHaveClass('text-action', 'text-accent-tint-ink');
      const glyph = toggle().querySelector('svg');
      expect(glyph).toHaveAttribute('name', 'eye-off');
      expect(glyph).toHaveAttribute('aria-hidden', 'true');
      expect(screen.queryByTestId('token-detail-hidden-notice')).toBeNull();
      expect(screen.queryByTestId('token-detail-hidden-unreadable')).toBeNull();
    });

    it('hides the token on tap, stays on the page, and flips the row to Unhide with a note', async () => {
      await renderReady();

      fireEvent.click(toggle());

      await waitFor(() => expect(toggle()).toHaveTextContent('unhideToken'));
      expect(mockWriteStorage).toHaveBeenCalledWith(KEY, [normalizedFaucetId(TOKEN_ID)]);
      expect(mockHapticMedium).toHaveBeenCalledTimes(1);
      expect(toggle().querySelector('svg')).toHaveAttribute('name', 'eye');
      const notice = screen.getByTestId('token-detail-hidden-notice');
      expect(notice).toHaveTextContent('tokenHiddenNotice');
      expect(notice).toHaveAttribute('data-variant', 'inline');
      expect(notice).toHaveAttribute('role', 'status');
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(mockGoBack).not.toHaveBeenCalled();
    });

    it('unhides a hidden token from the same row and drops the note', async () => {
      await renderReady([TOKEN_ID]);
      expect(toggle()).toHaveTextContent('unhideToken');
      expect(screen.getByTestId('token-detail-hidden-notice')).toBeInTheDocument();

      fireEvent.click(toggle());

      await waitFor(() => expect(toggle()).toHaveTextContent('hideToken'));
      expect(mockWriteStorage).toHaveBeenCalledWith(KEY, []);
      expect(screen.queryByTestId('token-detail-hidden-notice')).toBeNull();
    });

    it('offers no row for the native token', () => {
      mockNativeFaucetId = TOKEN_ID;
      renderInfo();

      expect(screen.queryByTestId('token-detail-hide-toggle')).toBeNull();
      expect(screen.getByTestId('token-detail-explorer')).toBeInTheDocument();
    });

    it('offers no row before the native token is known', () => {
      mockNativeFaucetId = null;
      renderInfo();

      expect(screen.queryByTestId('token-detail-hide-toggle')).toBeNull();
    });

    it.each([
      ['the native token', () => TOKEN_ID],
      ['a page before the native token is known', () => null]
    ])('shows no unreadable note for %s, which offers no row', async (_label, nativeId) => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        mockNativeFaucetId = nativeId();
        mockReadStorage.mockRejectedValue(new Error('Read unavailable'));
        renderInfo();

        // The store marks the set unreadable right after this warning.
        await waitFor(() => expect(warn).toHaveBeenCalled());
        expect(screen.queryByTestId('token-detail-hidden-unreadable')).toBeNull();
        expect(screen.queryByTestId('token-detail-hide-toggle')).toBeNull();
      } finally {
        warn.mockRestore();
      }
    });

    it('keeps the row disabled while the hidden set is being read', () => {
      renderInfo();

      expect(toggle()).toBeDisabled();
      expect(toggle()).toHaveTextContent('hideToken');
      expect(screen.queryByTestId('token-detail-hidden-unreadable')).toBeNull();
      expect(screen.queryByTestId('token-detail-hidden-error')).toBeNull();
    });

    it('keeps the row disabled and shows a note, not the alert, when the hidden set cannot be read', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      mockReadStorage.mockRejectedValue(new Error('Read unavailable'));
      renderInfo();

      const note = await screen.findByTestId('token-detail-hidden-unreadable');
      expect(note).toHaveTextContent('hiddenTokensUnreadable');
      expect(note).toHaveAttribute('role', 'note');
      expect(screen.queryByTestId('token-detail-hidden-error')).toBeNull();
      expect(toggle()).toBeDisabled();
      warn.mockRestore();
    });

    it('keeps the row usable after a failed save, so a retry stores it', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      mockWriteStorage.mockRejectedValueOnce(new Error('Storage unavailable'));
      await renderReady();

      fireEvent.click(toggle());
      expect(await screen.findByTestId('token-detail-hidden-error')).toHaveTextContent('hiddenTokensError');
      expect(screen.queryByTestId('token-detail-hidden-unreadable')).toBeNull();
      expect(toggle()).toHaveTextContent('hideToken');
      expect(toggle()).toBeEnabled();

      fireEvent.click(toggle());
      await waitFor(() => expect(toggle()).toHaveTextContent('unhideToken'));
      expect(screen.queryByTestId('token-detail-hidden-error')).toBeNull();
      warn.mockRestore();
    });

    // The page stays mounted across an account switch; only TokenInfo's key keeps a save result on its own account.
    const switchAccount = (view: ReturnType<typeof render>) => {
      mockUseAccount.mockReturnValue({ publicKey: 'pk-456' });
      view.rerender(<TokenDetail tokenId={TOKEN_ID} />);
      openInfo();
    };

    it("does not show one account's failed save on the next account's page", async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        mockReadStorage.mockResolvedValue([]);
        const view = renderInfo();
        await waitFor(() => expect(toggle()).toBeEnabled());
        mockWriteStorage.mockRejectedValueOnce(new Error('Storage unavailable'));
        fireEvent.click(toggle());
        expect(await screen.findByTestId('token-detail-hidden-error')).toBeInTheDocument();

        switchAccount(view);

        await waitFor(() => expect(toggle()).toBeEnabled());
        expect(screen.queryByTestId('token-detail-hidden-error')).toBeNull();
      } finally {
        warn.mockRestore();
      }
    });

    it('lands a save still pending at an account switch on no page', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        mockReadStorage.mockResolvedValue([]);
        const view = renderInfo();
        await waitFor(() => expect(toggle()).toBeEnabled());
        let failWrite!: (error: Error) => void;
        mockWriteStorage.mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, reject) => {
              failWrite = reject;
            })
        );
        fireEvent.click(toggle());
        await waitFor(() => expect(mockWriteStorage).toHaveBeenCalledTimes(1));

        switchAccount(view);
        await waitFor(() => expect(toggle()).toBeEnabled());
        await act(async () => {
          failWrite(new Error('Storage unavailable'));
        });

        expect(screen.queryByTestId('token-detail-hidden-error')).toBeNull();
        expect(toggle()).toHaveTextContent('hideToken');
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('editing the token details', () => {
    const shownMetadata = { name: 'Ether', symbol: 'ETH', decimals: 8 };
    const unknownScaleMetadata = { name: 'Unknown', symbol: 'Unknown', decimals: 6, scaleIsUnknown: true };
    // A token whose faucet scale is unknown, with the decimals the user stated.
    const userScaleMetadata = { ...shownMetadata, scaleIsUnknown: false, scaleFromOverride: true };
    const renderEditable = (o: Overrides = {}) =>
      renderInfo({ balances: [{ tokenId: PLAIN_ID, balance: 12.5, metadata: shownMetadata }], ...o }, PLAIN_ID);
    const renderWithMetadata = (metadata: Record<string, unknown>) =>
      renderEditable({ balances: [{ tokenId: PLAIN_ID, balance: 1, metadata }] });
    const action = () => screen.getByTestId('token-detail-edit');
    const field = (name: 'name' | 'symbol' | 'decimals') => screen.getByTestId(`edit-token-${name}`);
    const sheetOpen = () => screen.getByTestId('drawer').getAttribute('data-open');

    it('offers the action in the token info card, styled like the other text actions', () => {
      renderEditable();

      expect(within(screen.getByTestId('token-detail-info')).getByTestId('token-detail-edit')).toBe(action());
      expect(action()).toHaveTextContent('editTokenDetails');
      expect(action()).toHaveClass('text-action', 'text-accent-tint-ink');
      expect(action()).toHaveAttribute('aria-haspopup', 'dialog');
      expect(action()).toHaveAttribute('aria-expanded', 'false');
    });

    it('offers no action for the native token', () => {
      mockNativeFaucetId = PLAIN_ID;
      renderEditable();

      expect(screen.queryByTestId('token-detail-edit')).toBeNull();
      expect(screen.queryByTestId('drawer')).toBeNull();
    });

    it('offers no action before the native token is known', () => {
      mockNativeFaucetId = null;
      renderEditable();

      expect(screen.queryByTestId('token-detail-edit')).toBeNull();
    });

    it('opens the sheet with the values the page shows, and a light haptic', () => {
      renderWithMetadata(userScaleMetadata);
      expect(sheetOpen()).toBe('false');

      fireEvent.click(action());

      expect(mockHapticLight).toHaveBeenCalled();
      expect(sheetOpen()).toBe('true');
      expect(action()).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByTestId('drawer-title')).toHaveTextContent('editTokenDetailsTitle');
      expect(field('name')).toHaveValue('Ether');
      expect(field('symbol')).toHaveValue('ETH');
      expect(field('decimals')).toHaveValue('8');
      expect(screen.getByTestId('edit-token-notice')).toHaveTextContent('tokenMetadataOverrideNotice');
    });

    it('leaves the decimals empty for a token whose scale is a guess, so the user must state it', () => {
      renderWithMetadata(unknownScaleMetadata);

      fireEvent.click(action());

      expect(field('decimals')).toHaveValue('');
    });

    it('hides the decimals field and the notice for a token whose faucet scale is known', () => {
      renderEditable();

      fireEvent.click(action());

      expect(screen.queryByTestId('edit-token-decimals')).toBeNull();
      expect(screen.queryByTestId('edit-token-notice')).toBeNull();
      expect(field('name')).toHaveValue('Ether');
    });

    it.each([
      ['an unknown-scale token', unknownScaleMetadata],
      ['a token whose decimals the user set', userScaleMetadata]
    ])('shows the decimals field and the notice for %s', (_label, metadata) => {
      renderWithMetadata(metadata);

      fireEvent.click(action());

      expect(field('decimals')).toBeInTheDocument();
      expect(screen.getByTestId('edit-token-notice')).toHaveTextContent('tokenMetadataOverrideNotice');
    });

    it('shows an error under each field that is not valid, and saves nothing', () => {
      renderWithMetadata(unknownScaleMetadata);
      fireEvent.click(action());

      fireEvent.change(field('name'), { target: { value: '   ' } });
      fireEvent.change(field('symbol'), { target: { value: 'A-SYMBOL-TOO-LONG' } });
      fireEvent.change(field('decimals'), { target: { value: '19' } });
      fireEvent.click(screen.getByTestId('edit-token-save'));

      expect(screen.getByTestId('edit-token-name-error')).toHaveTextContent('tokenNameInvalid_32');
      expect(screen.getByTestId('edit-token-symbol-error')).toHaveTextContent('tokenSymbolInvalid_12');
      expect(screen.getByTestId('edit-token-decimals-error')).toHaveTextContent('tokenDecimalsInvalid_18');
      expect(field('name')).toHaveAttribute('aria-invalid', 'true');
      expect(mockSetTokenMetadataOverride).not.toHaveBeenCalled();
      expect(sheetOpen()).toBe('true');
    });

    it.each(['1.5', '-1', 'abc', ''])('refuses %p as decimals', decimals => {
      renderWithMetadata(unknownScaleMetadata);
      fireEvent.click(action());

      fireEvent.change(field('decimals'), { target: { value: decimals } });
      fireEvent.click(screen.getByTestId('edit-token-save'));

      expect(screen.getByTestId('edit-token-decimals-error')).toBeInTheDocument();
      expect(screen.queryByTestId('edit-token-name-error')).toBeNull();
      expect(mockSetTokenMetadataOverride).not.toHaveBeenCalled();
    });

    it('clears a field error when the user edits the field', () => {
      renderEditable();
      fireEvent.click(action());
      fireEvent.change(field('name'), { target: { value: '' } });
      fireEvent.click(screen.getByTestId('edit-token-save'));
      expect(screen.getByTestId('edit-token-name-error')).toBeInTheDocument();

      fireEvent.change(field('name'), { target: { value: 'E' } });

      expect(screen.queryByTestId('edit-token-name-error')).toBeNull();
    });

    it('saves the trimmed values with the symbol upper-cased, then closes the sheet', async () => {
      renderWithMetadata(unknownScaleMetadata);
      fireEvent.click(action());

      fireEvent.change(field('name'), { target: { value: '  My Ether  ' } });
      fireEvent.change(field('symbol'), { target: { value: ' meth ' } });
      fireEvent.change(field('decimals'), { target: { value: ' 18 ' } });
      fireEvent.click(screen.getByTestId('edit-token-save'));

      expect(mockSetTokenMetadataOverride).toHaveBeenCalledWith(PLAIN_ID, {
        name: 'My Ether',
        symbol: 'METH',
        decimals: 18
      });
      await waitFor(() => expect(sheetOpen()).toBe('false'));
    });

    it("saves a known-scale token's name and symbol only, so no stored decimals outlive the save", async () => {
      mockTokenMetadataOverrides = { [PLAIN_ID]: { name: 'Ether', symbol: 'ETH', decimals: 2 } };
      renderEditable();
      fireEvent.click(action());

      fireEvent.change(field('name'), { target: { value: 'My Ether' } });
      fireEvent.click(screen.getByTestId('edit-token-save'));

      expect(mockSetTokenMetadataOverride).toHaveBeenCalledTimes(1);
      expect(mockSetTokenMetadataOverride.mock.calls[0]).toStrictEqual([PLAIN_ID, { name: 'My Ether', symbol: 'ETH' }]);
      await waitFor(() => expect(sheetOpen()).toBe('false'));
    });

    it('keeps the sheet open with an error when the save fails', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        mockSetTokenMetadataOverride.mockRejectedValue(new Error('Storage unavailable'));
        renderEditable();
        fireEvent.click(action());

        fireEvent.click(screen.getByTestId('edit-token-save'));

        expect(await screen.findByTestId('edit-token-save-error')).toHaveTextContent('tokenMetadataSaveError');
        expect(sheetOpen()).toBe('true');
        expect(screen.getByTestId('edit-token-save')).toBeEnabled();
      } finally {
        warn.mockRestore();
      }
    });

    it('does not close while the save is in flight', async () => {
      let finishSave: () => void = () => {};
      mockSetTokenMetadataOverride.mockImplementation(
        () =>
          new Promise<void>(resolve => {
            finishSave = resolve;
          })
      );
      renderEditable();
      fireEvent.click(action());
      fireEvent.click(screen.getByTestId('edit-token-save'));

      fireEvent.click(screen.getByTestId('drawer-dismiss'));
      expect(sheetOpen()).toBe('true');

      await act(async () => {
        finishSave();
      });
      expect(sheetOpen()).toBe('false');
    });

    it('starts each opening from the values on the page, not from an earlier draft', () => {
      renderEditable();
      fireEvent.click(action());
      fireEvent.change(field('name'), { target: { value: 'Draft' } });
      fireEvent.click(screen.getByTestId('drawer-dismiss'));

      // Closed, and the body is still mounted with the draft, as through the real sheet's exit.
      expect(sheetOpen()).toBe('false');
      expect(field('name')).toHaveValue('Draft');

      fireEvent.click(action());

      expect(sheetOpen()).toBe('true');
      expect(field('name')).toHaveValue('Ether');
    });

    it('offers the reset only when the token has an override', () => {
      renderEditable();
      fireEvent.click(action());

      expect(screen.queryByTestId('edit-token-reset')).toBeNull();
    });

    it('resets to the faucet values with a medium haptic, then closes the sheet', async () => {
      mockTokenMetadataOverrides = { [PLAIN_ID]: { symbol: 'ETH' } };
      renderEditable();
      fireEvent.click(action());

      fireEvent.click(screen.getByTestId('edit-token-reset'));

      expect(screen.getByTestId('edit-token-reset')).toHaveTextContent('resetToFaucetValues');
      expect(mockHapticMedium).toHaveBeenCalled();
      expect(mockClearTokenMetadataOverride).toHaveBeenCalledWith(PLAIN_ID);
      expect(mockSetTokenMetadataOverride).not.toHaveBeenCalled();
      await waitFor(() => expect(sheetOpen()).toBe('false'));
    });

    it('says an edited token is edited, on the folded row and on the edit row', () => {
      mockTokenMetadataOverrides = { [PLAIN_ID]: { name: 'Mine' } };
      renderEditable();

      const toggle = screen.getByTestId('token-detail-info-fold-toggle');
      fireEvent.click(toggle);
      expect(toggle).toHaveTextContent('tokenMetadataEdited');
      fireEvent.click(toggle);
      const pill = screen.getByTestId('token-detail-edited');
      expect(pill).toHaveTextContent('tokenMetadataEdited');
      expect(within(screen.getByTestId('token-detail-info')).getByTestId('token-detail-edited')).toBe(pill);
    });

    it('shows no Edited pill without an override', () => {
      mockTokenMetadataOverrides = { 'mtst1another-faucet': { name: 'Mine' } };
      renderEditable();

      expect(screen.queryByTestId('token-detail-edited')).toBeNull();
    });

    it('shows no Edited pill for the native token, whose override is never applied', () => {
      mockNativeFaucetId = PLAIN_ID;
      mockTokenMetadataOverrides = { [PLAIN_ID]: { name: 'Mine' } };
      renderEditable();

      expect(screen.queryByTestId('token-detail-edited')).toBeNull();
    });

    it('offers no edit for testnet iETH, which the wallet names itself, and no Edited pill for an override stored before (#477)', () => {
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      mockTokenMetadataOverrides = { [TOKEN_ID]: { name: 'Mine', symbol: 'MINE' } };
      renderInfo({
        balances: [{ tokenId: TOKEN_ID, balance: 1, metadata: { name: 'iETH', symbol: 'IETH', decimals: 8 } }]
      });

      expect(title()).toHaveTextContent('Test iETH');
      expect(screen.queryByTestId('token-detail-edit')).toBeNull();
      expect(screen.queryByTestId('token-detail-edited')).toBeNull();
    });

    it('offers the edit for iETH off testnet, where the wallet gives it no name', () => {
      mockTestNetworkKey = 'devnet';
      renderInfo({
        balances: [{ tokenId: TOKEN_ID, balance: 1, metadata: { name: 'iETH', symbol: 'IETH', decimals: 8 } }]
      });

      expect(screen.getByTestId('token-detail-edit')).toBeInTheDocument();
    });
  });
});

describe('TokenDetail testnet bridge USDC label', () => {
  it("titles the bridge faucet by the testnet label and keeps its own faucet's logo", () => {
    mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
    renderPage(
      {
        balances: [{ tokenId: MIDEN_USDC_FAUCET, balance: 1, metadata: { symbol: 'USDC', decimals: 6 } }],
        tokenPrices: {}
      },
      MIDEN_USDC_FAUCET
    );

    expect(title()).toHaveTextContent('Test Epoch USDC');
    expect(screen.getByTestId('token-logo')).toHaveAttribute('data-faucet-id', MIDEN_USDC_FAUCET);
  });

  it('retitles the bridge faucet by the label once the bridge config publishes, with no new props', () => {
    renderPage(
      {
        balances: [{ tokenId: MIDEN_USDC_FAUCET, balance: 1, metadata: { symbol: 'USDC', decimals: 6 } }],
        tokenPrices: {}
      },
      MIDEN_USDC_FAUCET
    );
    expect(title()).toHaveTextContent(/^USDC$/);

    act(() => {
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      publishMockBridgeSnapshot();
    });

    expect(title()).toHaveTextContent('Test Epoch USDC');
  });
});

describe('TokenDetail price provenance, freshness and route eligibility (AC1-AC7)', () => {
  it('does not reopen with Binance candles under a Kraken quote while Kraken history loads', async () => {
    const stored = new Map<string, unknown>();
    mockReadStorage.mockImplementation(async key => stored.get(key) ?? null);
    mockWriteStorage.mockImplementation(async (key, value) => {
      stored.set(key, value);
    });

    const binanceHistory = {
      stepMs: 60_000,
      points: [
        { time: 1_700_000_000_000, value: 10 },
        { time: 1_700_000_060_000, value: 20 }
      ]
    };
    const krakenHistory = {
      ...binanceHistory,
      points: [
        { time: 1_700_000_000_000, value: 30 },
        { time: 1_700_000_060_000, value: 40 }
      ]
    };
    let resolveKraken!: (series: KlineSeries) => void;
    const awaitingKraken = new Promise<KlineSeries>(resolve => {
      resolveKraken = resolve;
    });

    const verdict = jest.spyOn(binanceSource, 'verdictOf').mockReturnValue({ state: 'listed' });
    const binance = jest.spyOn(binanceSource, 'fetchHistory').mockResolvedValue(binanceHistory);
    const kraken = jest.spyOn(krakenSource, 'fetchHistory').mockReturnValue(awaitingKraken);
    const open = (provider: 'binance' | 'kraken') => {
      configure({ priceInfo: { price: 40, change24h: 1, provider } });
      mockUseRetryableSWR.mockImplementation(jest.requireActual<typeof import('lib/swr')>('lib/swr').useRetryableSWR);
      mockFetchSourcedKlineSeries.mockImplementation(
        jest.requireActual<typeof import('lib/prices/feed')>('lib/prices/feed').fetchSourcedKlineSeries
      );
      return render(
        <SWRConfig value={{ provider: () => new Map() }}>
          <TokenDetail tokenId={TOKEN_ID} />
        </SWRConfig>
      );
    };

    try {
      const first = open('binance');
      await waitFor(() => expect(screen.getByTestId('yaxis')).toHaveAttribute('data-domain', '[9.5,20.5]'));
      first.unmount();

      // A fresh wallet realm can learn that Binance delisted the pair while the earlier chart is still cached.
      verdict.mockReturnValue({ state: 'unlisted' });
      binance.mockResolvedValue({ points: [], stepMs: Number.NaN });
      const reopened = open('kraken');
      expect(quoteContext()).toHaveTextContent('Kraken');
      await waitFor(() => expect(kraken).toHaveBeenCalledWith('ETH', '1D'));
      expect(screen.queryByTestId('line-chart')).not.toBeInTheDocument();

      await act(async () => resolveKraken(krakenHistory));
      await waitFor(() => expect(screen.getByTestId('yaxis')).toHaveAttribute('data-domain', '[29.5,40.5]'));
      reopened.unmount();

      kraken.mockResolvedValue({ points: [], stepMs: Number.NaN });
      open('kraken');
      await waitFor(() => expect(screen.getByTestId('yaxis')).toHaveAttribute('data-domain', '[29.5,40.5]'));
    } finally {
      verdict.mockRestore();
      binance.mockRestore();
      kraken.mockRestore();
    }
  });

  it('uses the saved basket move instead of the newly refreshed constituent move for a cached basket', () => {
    const observedAt = Date.now();
    renderPage({
      cachedPrices: {
        ETH: {
          price: 2,
          change24h: 0.1,
          percentageChange24h: 4.2,
          observedAt: observedAt - 1_000,
          kind: 'basket',
          composition: [{ faucetId: 'mtst1btc', symbol: 'WBTC', priceSymbol: 'BTC', weight: 1 }]
        }
      },
      tokenPrices: {
        BTC: {
          price: 65_000,
          change24h: 5_000,
          percentageChange24h: 10,
          observedAt,
          provider: 'kraken',
          kind: 'market'
        }
      }
    });

    expect(screen.getByTestId('token-detail-price-change')).toHaveTextContent('▲ $0.08 (4.20%)');
  });

  it('keeps the chart when an identical live quote ages into the last-known display window', () => {
    const observedAt = Date.now();
    const prices: TokenPrices = {
      ETH: {
        price: 2000,
        change24h: -5,
        percentageChange24h: -0.25,
        observedAt,
        provider: 'kraken',
        kind: 'market'
      }
    };
    const { rerender } = renderPage({ tokenPrices: prices, cachedPrices: prices, tokenPricesStatus: 'ready' });
    expect(quoteContext()).toHaveTextContent('tokenDetailMarketQuoteContext');
    expect(screen.getByTestId('line-chart')).toBeInTheDocument();

    const clock = jest.spyOn(Date, 'now').mockReturnValue(observedAt + USD_QUOTE_MAX_AGE_MS + 1);
    try {
      configure({ tokenPrices: prices, cachedPrices: prices, tokenPricesStatus: 'error' });
      rerender(<TokenDetail tokenId={TOKEN_ID} />);
      expect(quoteContext()).toHaveTextContent('tokenDetailQuoteStaleTitle');
      expect(screen.getByTestId('line-chart')).toBeInTheDocument();
      expect(screen.getByTestId('token-detail-price-change')).toHaveTextContent('▼ $5.01 (0.25%)');
    } finally {
      clock.mockRestore();
    }
  });

  it('shows the cached valuation and chart with last-known provenance until a live quote arrives', () => {
    const observedAt = Date.now() - USD_QUOTE_MAX_AGE_MS - 1;
    const cachedPrices: TokenPrices = {
      ETH: {
        price: 2000,
        change24h: -5,
        percentageChange24h: -0.25,
        observedAt,
        provider: 'kraken',
        kind: 'market'
      }
    };
    const { rerender } = renderPage({ tokenPrices: {}, tokenPricesStatus: 'error', cachedPrices });

    expect(within(screen.getByTestId('token-detail-value')).getByText('$25,000.00')).toBeInTheDocument();
    expect(screen.getByTestId('line-chart')).toBeInTheDocument();
    expect(screen.getByTestId('token-detail-price-change')).toHaveTextContent('▼ $5.01 (0.25%)');
    const context = quoteContext();
    expect(context).toHaveTextContent('tokenDetailQuoteStaleTitle');
    expect(context).toHaveTextContent('Kraken');
    expect(context).toHaveTextContent(new Date(observedAt).toLocaleString());

    configure({ cachedPrices, priceInfo: { price: 2005, change24h: 5, percentageChange24h: 0.25 } });
    rerender(<TokenDetail tokenId={TOKEN_ID} />);
    expect(within(screen.getByTestId('token-detail-value')).getByText('$25,062.50')).toBeInTheDocument();
    expect(quoteContext()).toHaveTextContent('tokenDetailMarketQuoteContext');
  });

  it('shows Binance and Kraken market provenance and schedules the 10-minute expiry clock', () => {
    const observedAt = Date.now() - 1_000;
    const { rerender } = renderPage({
      priceInfo: { price: 2000, change24h: 3.2, percentageChange24h: 0.1, observedAt, provider: 'binance' }
    });

    let context = quoteContext();
    expect(context).toHaveTextContent('tokenDetailMarketQuoteContext');
    expect(context).toHaveTextContent('ETH');
    expect(context).toHaveTextContent('Binance');
    expect(context).toHaveTextContent(new Date(observedAt).toLocaleString());
    expect(mockUseQuoteClock).toHaveBeenCalledWith(observedAt + USD_QUOTE_MAX_AGE_MS + 1);

    configure({
      priceInfo: { price: 2005, change24h: 4.1, percentageChange24h: 0.2, observedAt, provider: 'kraken' }
    });
    rerender(<TokenDetail tokenId={TOKEN_ID} />);
    context = quoteContext();
    expect(context).toHaveTextContent('Kraken');
  });

  it('shows fixed 1.00 USD provenance for native USDCX without scheduling clock expiry', () => {
    const nativeId = 'mtst1native-usdcx';
    mockNativeFaucetId = nativeId;
    jest.mocked(getNativeAssetIdSync).mockReturnValue(nativeId);
    jest.mocked(getNativeAssetMetadataSync).mockReturnValue({ symbol: 'USDCX', decimals: 6 });
    jest.mocked(getSdkSyncedNativeAssetIdSync).mockReturnValue(nativeId);
    renderPage(
      {
        balances: [{ tokenId: nativeId, balance: 1, metadata: { symbol: 'USDCX', name: 'USDCX', decimals: 6 } }],
        tokenPrices: {}
      },
      nativeId
    );

    const context = quoteContext();
    expect(context).toHaveTextContent('tokenDetailFixedQuoteContext');
    expect(context).toHaveTextContent('USDCX');
    expect(mockUseQuoteClock).toHaveBeenLastCalledWith(undefined);
  });

  it('shows basket vault provenance and hides stale basket values past 10 minutes', () => {
    const now = Date.now();
    const { rerender } = renderPage({
      tokenPrices: {
        ETH: {
          price: 2,
          change24h: 0,
          percentageChange24h: 0,
          observedAt: now,
          kind: 'basket' as const,
          composition: [{ faucetId: 'mtst1btc', symbol: 'WBTC', priceSymbol: 'BTC', weight: 1 }]
        }
      }
    });

    expect(quoteContext()).toHaveTextContent('tokenDetailBasketQuoteContext');
    expect(mockUseQuoteClock).toHaveBeenCalledWith(now + USD_QUOTE_MAX_AGE_MS + 1);
    expect(screen.getByTestId('token-detail-composition')).toBeInTheDocument();

    configure({
      tokenPrices: {
        ETH: {
          price: 2,
          change24h: 0,
          percentageChange24h: 0,
          observedAt: now - USD_QUOTE_MAX_AGE_MS - 1,
          kind: 'basket' as const,
          composition: [{ faucetId: 'mtst1btc', symbol: 'WBTC', priceSymbol: 'BTC', weight: 1 }]
        }
      }
    });
    rerender(<TokenDetail tokenId={TOKEN_ID} />);

    expect(screen.queryByText(/\$25\.00/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('token-detail-price')).not.toBeInTheDocument();
    expect(screen.queryByTestId('token-detail-composition')).not.toBeInTheDocument();
    expect(quoteContext()).toHaveTextContent('tokenDetailQuoteStaleTitle');
    expect(quoteContext()).toHaveTextContent('tokenDetailQuoteStaleBasketBody');
  });

  it.each([
    ['older than 10 minutes', Date.now() - USD_QUOTE_MAX_AGE_MS - 1],
    ['timestamped in the future', Date.now() + 60_000]
  ])('hides a market quote %s from totals and spot price chart, never showing $0.00', (_label, observedAt) => {
    renderPage({
      priceInfo: { price: 2000, change24h: 0, percentageChange24h: 0, observedAt, provider: 'binance' }
    });

    const hero = screen.getByTestId('token-detail-hero');
    expect(within(hero).getByText('12.50')).toBeInTheDocument();
    expect(hero.querySelector('p')).toHaveTextContent(/^available$/);
    expect(screen.queryByText(/\$0\.00/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('token-detail-price')).not.toBeInTheDocument();
    const context = quoteContext();
    expect(context).toHaveAttribute('data-tone', 'warning');
    expect(context).toHaveTextContent('tokenDetailQuoteStaleTitle');
    expect(context).toHaveTextContent('tokenDetailQuoteStaleMarketBody');
  });

  it('treats missing provider, non-finite timestamp, and error price status without live quote as unavailable', () => {
    const { rerender } = renderPage({
      tokenPrices: {
        ETH: { price: 2000, change24h: 0, percentageChange24h: 0, observedAt: Date.now(), kind: 'market' as const }
      }
    });
    expect(quoteContext()).toHaveTextContent('tokenDetailQuoteUnavailable');
    expect(screen.queryByTestId('token-detail-price')).not.toBeInTheDocument();
    expect(screen.queryByText(/\$0\.00/)).not.toBeInTheDocument();

    configure({
      tokenPrices: {
        ETH: {
          price: 2000,
          change24h: 0,
          percentageChange24h: 0,
          observedAt: Number.NaN,
          provider: 'binance',
          kind: 'market' as const
        }
      }
    });
    rerender(<TokenDetail tokenId={TOKEN_ID} />);
    expect(quoteContext()).toHaveTextContent('tokenDetailQuoteUnavailable');

    configure({
      tokenPrices: {
        ETH: {
          price: 2000,
          change24h: 0,
          percentageChange24h: 0,
          observedAt: Date.now() - USD_QUOTE_MAX_AGE_MS - 1,
          kind: 'market' as const
        }
      }
    });
    rerender(<TokenDetail tokenId={TOKEN_ID} />);
    const expiredMissingProvider = quoteContext();
    // Not a warning on the page: the sentence waits behind the price's (i).
    expect(expiredMissingProvider).toHaveAttribute('role', 'tooltip');
    expect(expiredMissingProvider).toHaveTextContent('tokenDetailQuoteUnavailable');
    expect(expiredMissingProvider).not.toHaveTextContent('tokenDetailQuoteStaleTitle');
    expect(screen.queryByTestId('token-detail-price')).not.toBeInTheDocument();
    expect(screen.getByTestId('token-detail-hero').querySelector('p')).toHaveTextContent(/^available$/);

    configure({ tokenPrices: {}, tokenPricesStatus: 'error' });
    rerender(<TokenDetail tokenId={TOKEN_ID} />);
    const errorContext = quoteContext();
    expect(errorContext).toHaveAttribute('data-tone', 'warning');
    expect(errorContext).toHaveTextContent('tokenDetailQuoteLoadError');
    expect(screen.getByTestId('token-detail-hero').querySelector('p')).toHaveTextContent(/^available$/);
  });

  it('exits quote loading to unavailable once tokenPricesStatus settles ready without a quote', () => {
    renderPage({ tokenPrices: {}, tokenPricesStatus: 'ready' });

    expect(screen.getByTestId('token-detail-hero').querySelector('p')).toHaveTextContent(/^available$/);
    expect(screen.queryByTestId('token-detail-price')).not.toBeInTheDocument();
    const context = quoteContext();
    expect(context).toHaveAttribute('role', 'tooltip');
    expect(screen.getByTestId('token-detail-unit-price')).toHaveTextContent('tokenDetailPnlUnknown');
    expect(context).toHaveTextContent('tokenDetailQuoteUnavailableBody');
  });

  it('values a confirmed genuine zero balance as $0.00 when a fresh quote is ready and explains disabled Send', () => {
    renderPage({ balances: [{ tokenId: TOKEN_ID, balance: 0, metadata: { symbol: 'ETH', decimals: 8 } }] });

    expect(within(screen.getByTestId('token-detail-value')).getByText('$0.00')).toBeInTheDocument();
    const send = screen.getByTestId('token-detail-send');
    expect(send).toBeDisabled();
    expect(send).toHaveAttribute('aria-describedby', screen.getByTestId('token-detail-send-reason').id);
    expect(screen.getByTestId('token-detail-send-reason')).toHaveTextContent('tokenDetailSendNoBalance');
    expect(screen.getByTestId('token-detail-receive')).toBeEnabled();
    expect(screen.queryByRole('button', { name: /swap|bridge/i })).toBeNull();
  });

  it('tells the user to accept pending transfers when Available is 0 and claim notes exist', () => {
    mockActivityItems = [pendingItem('n1', TOKEN_ID, 'pending', '1000000')];
    renderPage({ balances: [{ tokenId: TOKEN_ID, balance: 0, metadata: { symbol: 'ETH', decimals: 8 } }] });

    expect(screen.getByTestId('token-detail-send')).toBeDisabled();
    expect(screen.getByTestId('token-detail-send-reason')).toHaveTextContent('tokenDetailSendPendingOnly');
  });

  it('disables Send with an explanation for retired Testnet tokens, unknown scale, and balance load failures', () => {
    mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
    const { rerender } = renderPage(
      { balances: [{ tokenId: MIDEN_USDC_FAUCET, balance: 10, metadata: { symbol: 'USDC', decimals: 6 } }] },
      MIDEN_USDC_FAUCET
    );
    expect(screen.getByTestId('token-detail-send')).toBeDisabled();
    expect(screen.getByTestId('token-detail-send-reason')).toHaveTextContent('tokenDetailSendRetired');
    expect(screen.getByTestId('token-detail-receive')).toBeEnabled();

    mockBridgeSnapshot = undefined;
    configure({
      balances: [
        { tokenId: PLAIN_ID, balance: 5, metadata: { name: 'U', symbol: 'U', decimals: 6, scaleIsUnknown: true } }
      ]
    });
    rerender(<TokenDetail tokenId={PLAIN_ID} />);
    expect(screen.getByTestId('token-detail-send')).toBeDisabled();
    expect(screen.getByTestId('token-detail-send-reason')).toHaveTextContent('tokenDetailSendUnknownScale');

    configure({ balances: null, metadata: {}, balanceStatus: { isLoading: true, readFailed: true } });
    rerender(<TokenDetail tokenId={PLAIN_ID} />);
    expect(screen.getByTestId('token-detail-send')).toBeDisabled();
    expect(screen.getByTestId('token-detail-send-reason')).toHaveTextContent('tokenDetailSendBalanceUnavailable');
  });

  it('resets unverified sheet state and chart timeframe on account or token changes', () => {
    mockVerifyToken.mockReturnValue('unverified');
    const now = Date.now();
    const { rerender } = renderPage({
      balances: [
        { tokenId: TOKEN_ID, balance: 12.5, metadata: { symbol: 'ETH', decimals: 8 } },
        { tokenId: TEST_TOKEN_IBTC.faucetId, balance: 1.5, metadata: { symbol: 'BTC', decimals: 8 } }
      ],
      tokenPrices: {
        ETH: {
          price: 2000,
          change24h: 3.2,
          percentageChange24h: 0.1,
          observedAt: now,
          provider: 'binance',
          kind: 'market'
        },
        BTC: {
          price: 65000,
          change24h: 120,
          percentageChange24h: 0.2,
          observedAt: now,
          provider: 'binance',
          kind: 'market'
        }
      }
    });

    fireEvent.click(screen.getByTestId('token-detail-unverified-pill'));
    expect(screen.getByTestId('unverified-token-sheet')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('token-detail-timeframe-1W'));
    expect(screen.getByTestId('token-detail-timeframe-1W')).toHaveAttribute('aria-checked', 'true');

    mockUseAccount.mockReturnValue({ publicKey: 'pk-next' });
    rerender(<TokenDetail tokenId={TOKEN_ID} />);
    expect(screen.queryByTestId('unverified-token-sheet')).not.toBeInTheDocument();
    expect(screen.getByTestId('token-detail-timeframe-1D')).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(screen.getByTestId('token-detail-unverified-pill'));
    expect(screen.getByTestId('unverified-token-sheet')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('token-detail-timeframe-1W'));
    expect(screen.getByTestId('token-detail-timeframe-1W')).toHaveAttribute('aria-checked', 'true');

    rerender(<TokenDetail tokenId={TEST_TOKEN_IBTC.faucetId} />);
    expect(screen.queryByTestId('unverified-token-sheet')).not.toBeInTheDocument();
    expect(screen.getByTestId('token-detail-timeframe-1D')).toHaveAttribute('aria-checked', 'true');
  });

  it('isolates multiple same-symbol assets across quotes and claim cards while preserving empty and long history forwarding', () => {
    const fakeEthFaucet = 'mtst1same-symbol-unlisted';
    mockActivityItems = [
      pendingItem('official-claim', TOKEN_ID, 'failed', '1000000'),
      pendingItem('unlisted-claim', fakeEthFaucet, 'pending', '2000000')
    ];
    renderPage(
      {
        balances: [
          { tokenId: TOKEN_ID, balance: 2, metadata: { symbol: 'ETH', decimals: 8 } },
          { tokenId: fakeEthFaucet, balance: 9, metadata: { symbol: 'ETH', decimals: 8 } }
        ]
      },
      fakeEthFaucet
    );

    expect(within(screen.getByTestId('token-detail-hero')).getByText('9.00')).toBeInTheDocument();
    expect(screen.queryByText(/\$18,000\.00/)).not.toBeInTheDocument();
    expect(quoteContext()).toHaveTextContent('tokenDetailQuoteUnavailable');
    expect(screen.getByTestId('token-detail-pending-claim')).toHaveTextContent('tokenDetailToClaim_2.00');
    const history = screen.getByTestId('history');
    expect(history).toHaveAttribute('data-drawn-pending-ids', 'unlisted-claim');
    expect(history).toHaveAttribute('data-num-items', '5');
    expect(screen.queryByText('official-claim')).not.toBeInTheDocument();
  });
});

describe('position profit and loss', () => {
  const held = (balanceBaseUnits: string | undefined, decimals = 6) => ({
    balances: [
      { tokenId: TOKEN_ID, balance: 2, balanceBaseUnits, metadata: { symbol: 'ETH', name: 'Ether', decimals } }
    ]
  });

  beforeEach(() => {
    mockUseTrackedPosition.mockReturnValue({
      position: { quantity: 2_000_000n, costMicro: 3_000_000_000n },
      trackingSince: 0
    });
  });

  it('shows the position of a held, priced token on mainnet, keyed by account, network and faucet', () => {
    renderPage({ network: MIDEN_NETWORK_NAME.MAINNET, ...held('2000000') });
    // 2 ETH at $2000 against $3000 paid.
    expect(screen.getByTestId('token-detail-pnl-value')).toHaveTextContent('+$1,000.00');
    expect(mockUseTrackedPosition).toHaveBeenCalledWith('pk-123', 'mainnet', normalizedFaucetId(TOKEN_ID), true);
  });

  it('shows tracked position amounts and exact-value titles', () => {
    renderPage({ network: MIDEN_NETWORK_NAME.MAINNET, ...held('2000000') });
    const values = [
      ['token-detail-pnl-value', '+$1,000.00'],
      ['token-detail-pnl-cost', '$3,000.00'],
      ['token-detail-pnl-average', '$1,500.00']
    ] as const;
    for (const [testId, value] of values) expect(screen.getByTestId(testId)).toHaveTextContent(value);
    expect(screen.getByTestId('token-detail-pnl-value').querySelector('[title="$1,000"]')).toBeInTheDocument();
    expect(screen.getByTestId('token-detail-pnl-cost').querySelector('[title="$3,000"]')).toBeInTheDocument();
  });

  it('shows nothing off mainnet, with nothing held, or without an exact balance', () => {
    const { unmount } = renderPage({ network: MIDEN_NETWORK_NAME.TESTNET, ...held('2000000') });
    expect(screen.queryByTestId('token-detail-position')).toBeNull();
    unmount();
    for (const units of ['0', undefined, '1.5']) {
      const view = renderPage({ network: MIDEN_NETWORK_NAME.MAINNET, ...held(units) });
      expect(screen.queryByTestId('token-detail-position')).toBeNull();
      view.unmount();
    }
    expect(mockUseTrackedPosition).not.toHaveBeenCalled();
  });

  it('returns from an alert-triggered swap to the original token without reopening the trade', () => {
    const pathname = `/token-detail/${TOKEN_ID}`;
    mockSwapEnabledOverride = true;
    mockLocation = { pathname, search: '?action=trade&alertId=a1' };
    let source = mockLocation;
    mockNavigate.mockImplementation((to, action) => {
      if (action === HistoryAction.Replace) {
        source =
          typeof to === 'string' ? { pathname: to, search: '' } : { pathname: to.pathname, search: to.search ?? '' };
      }
    });
    try {
      const original = renderPage();
      expect(mockNavigate).toHaveBeenNthCalledWith(1, pathname, HistoryAction.Replace);
      expect(mockNavigate).toHaveBeenNthCalledWith(2, { pathname: '/swap', search: `?to=${TOKEN_ID}` });
      original.unmount();

      mockLocation = source;
      const returned = renderPage();
      expect(mockLocation).toEqual({ pathname, search: '' });
      expect(mockNavigate.mock.calls.filter(([to]) => to?.pathname === '/swap')).toHaveLength(1);
      returned.unmount();
    } finally {
      mockNavigate.mockReset();
      mockLocation = { pathname: '', search: '' };
      mockSwapEnabledOverride = undefined;
    }
  });

  it('guards Spot ?action=trade with isSwapEnabled() and replaces query when disabled', () => {
    try {
      mockSwapEnabledOverride = false;
      mockLocation = { pathname: `/token-detail/${TOKEN_ID}`, search: '?action=trade' };
      const { unmount } = renderPage();
      expect(mockNavigate).toHaveBeenCalledWith(`/token-detail/${TOKEN_ID}`, HistoryAction.Replace);
      expect(mockNavigate).not.toHaveBeenCalledWith({ pathname: '/swap', search: `?to=${TOKEN_ID}` });
      unmount();

      mockNavigate.mockClear();
      mockSwapEnabledOverride = true;
      mockLocation = { pathname: `/token-detail/${TOKEN_ID}`, search: '?action=trade&alertId=a1' };
      const view2 = renderPage();
      expect(mockNavigate).toHaveBeenCalledWith({ pathname: '/swap', search: `?to=${TOKEN_ID}` });
      view2.unmount();
    } finally {
      mockLocation = { pathname: '', search: '' };
      mockSwapEnabledOverride = undefined;
    }
  });
});

describe('TokenDetail market discovery (?from=markets)', () => {
  it('passes a quote snapshot when starring a token from its Markets detail', () => {
    const toggle = jest.spyOn(useMarketsWatchlistStore.getState(), 'toggleWatchlist').mockResolvedValue(true);
    try {
      mockLocation = { pathname: `/token-detail/${TOKEN_ID}`, search: '?from=markets' };
      renderPage({ balances: [{ tokenId: TOKEN_ID, balance: 0, metadata: { symbol: 'ETH', decimals: 8 } }] });
      fireEvent.click(screen.getByTestId('token-detail-watchlist-btn'));

      expect(toggle).toHaveBeenCalledWith(
        'spot',
        TOKEN_ID,
        expect.objectContaining({ title: expect.any(String), priceText: '$2,000.00' })
      );
    } finally {
      toggle.mockRestore();
    }
  });

  it('saves the resolved label when starring a token absent from the Spot catalog', () => {
    const tokenId = 'metadata-only-faucet';
    const toggle = jest.spyOn(useMarketsWatchlistStore.getState(), 'toggleWatchlist').mockResolvedValue(true);
    try {
      mockLocation = { pathname: `/token-detail/${tokenId}`, search: '?from=markets' };
      renderPage({ balances: [], metadata: { [tokenId]: { symbol: 'ALT', decimals: 8 } } }, tokenId);
      fireEvent.click(screen.getByTestId('token-detail-watchlist-btn'));

      expect(toggle).toHaveBeenCalledWith('spot', tokenId, { title: 'ALT', subtitle: 'marketsVenueSpot' });
    } finally {
      toggle.mockRestore();
    }
  });

  it('renders price-first hero and Swap CTA for zero-balance tokens opened from Markets without pending claims', () => {
    mockLocation = { pathname: `/token-detail/${TOKEN_ID}`, search: '?from=markets' };
    renderPage({ balances: [{ tokenId: TOKEN_ID, balance: 0, metadata: { symbol: 'ETH', decimals: 8 } }] });

    expect(screen.getByTestId('token-detail-market-price')).toHaveTextContent('$2,000.00');
    expect(screen.queryByTestId('token-detail-send')).toBeNull();
    const swapBtn = screen.getByTestId('token-detail-swap');
    expect(swapBtn).toBeEnabled();
    fireEvent.click(swapBtn);
    expect(mockNavigate).toHaveBeenCalledWith(`/swap?to=${encodeURIComponent(TOKEN_ID)}`);
  });

  it('shows the exact market quote for a token absent from wallet balance rows', () => {
    mockLocation = { pathname: `/token-detail/${TOKEN_ID}`, search: '?from=markets' };
    renderPage({ balances: [] });

    const marketPrice = screen.getByTestId('token-detail-market-price');
    expect(marketPrice).toHaveTextContent('$2,000.00');
    expect(screen.queryByTestId('token-detail-send')).not.toBeInTheDocument();
    expect(screen.getByTestId('token-detail-swap')).toBeEnabled();
    expect(marketPrice).toHaveAttribute('title', '$2,000');
  });

  it('shows price discovery for an unheld listed token without decimals', () => {
    const tokenId = 'unscaled-list-token';
    mockVerifiedSymbols.set(tokenId, 'ALT');
    mockVerifiedPriceAssets.set(tokenId, 'ETH');
    mockLocation = { pathname: `/token-detail/${tokenId}`, search: '?from=markets' };
    const view = renderPage({ balances: [] }, tokenId);

    expect(screen.getByTestId('token-detail-market-price')).toHaveTextContent('$2,000.00');
    expect(screen.queryByTestId('token-detail-send')).not.toBeInTheDocument();

    configure({
      balances: [
        { tokenId, balance: 0, balanceBaseUnits: '1', metadata: { symbol: 'ALT', decimals: 6, scaleIsUnknown: true } }
      ]
    });
    view.rerender(<TokenDetail tokenId={tokenId} />);
    // Something is held, so it is listed under the price, but never as an amount the wallet cannot size.
    expect(screen.getByTestId('token-detail-available')).toHaveTextContent(/—$/);
    expect(screen.getByTestId('token-detail-value')).toHaveTextContent(/—$/);
    expect(screen.getByTestId('token-detail-send')).toBeDisabled();
  });

  it('keeps an unavailable discovery quote as an untitled placeholder', () => {
    mockLocation = { pathname: `/token-detail/${TOKEN_ID}`, search: '?from=markets' };
    renderPage({ balances: [], tokenPrices: {}, tokenPricesStatus: 'ready' });

    const marketPrice = screen.getByTestId('token-detail-market-price');
    expect(marketPrice).toHaveTextContent('\u2014');
    expect(marketPrice).not.toHaveAttribute('title');
  });

  it('shows recent activity, gates Swap with isSwapEnabled, preserves warning notices, and falls back to /markets', () => {
    mockHistoryPosition = 0;
    mockSwapEnabledOverride = false;
    const unlistedTokenId = 'mtst1unlisted-from-markets';
    mockLocation = { pathname: `/token-detail/${unlistedTokenId}`, search: '?from=markets' };
    renderPage(
      {
        balances: [{ tokenId: unlistedTokenId, balance: 2, metadata: { symbol: 'ETH', decimals: 8 } }],
        tokenPrices: {},
        tokenPricesStatus: 'error'
      },
      unlistedTokenId
    );

    expect(screen.getByTestId('token-detail-see-all')).toBeInTheDocument();
    expect(screen.getByTestId('history')).toBeInTheDocument();
    expect(screen.queryByTestId('token-detail-swap')).toBeNull();
    expect(quoteContext()).toHaveTextContent('tokenDetailQuoteUnavailable');

    fireEvent.click(screen.getByTestId('nav-back'));
    expect(mockGoBack).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/markets', HistoryAction.Replace);
  });

  it('renders quoteContext once across inline Notice and TokenInfo for warning and neutral ?from=markets quotes', () => {
    mockLocation = { pathname: `/token-detail/${TOKEN_ID}`, search: '?from=markets' };
    const { rerender } = renderPage({
      balances: [{ tokenId: TOKEN_ID, balance: 2, metadata: { symbol: 'ETH', decimals: 8 } }],
      tokenPrices: {},
      tokenPricesStatus: 'error'
    });

    const warningContexts = screen.getAllByTestId('token-detail-quote-context');
    expect(warningContexts).toHaveLength(1);
    expect(warningContexts[0]).toHaveTextContent('tokenDetailQuoteUnavailable');
    expect(within(screen.getByTestId('token-detail-info')).queryByTestId('token-detail-quote-context')).toBeNull();

    configure({
      balances: [{ tokenId: TOKEN_ID, balance: 2, metadata: { symbol: 'ETH', decimals: 8 } }],
      priceInfo: { price: 2000, change24h: 3.2, percentageChange24h: 0.1, observedAt: Date.now(), provider: 'binance' }
    });
    rerender(<TokenDetail tokenId={TOKEN_ID} />);

    openInfo();
    const infoContexts = screen.getAllByTestId('token-detail-quote-context');
    expect(infoContexts).toHaveLength(1);
    expect(within(screen.getByTestId('token-detail-info')).getByTestId('token-detail-quote-context')).toHaveTextContent(
      'Binance'
    );
  });

  it('registers command flow back handler falling back to / on cold-open without ?from=markets and /markets with ?from=markets', () => {
    const CommandBackTrigger = () => {
      const flowBack = useCommandFlowBack();
      return (
        <button
          type="button"
          data-testid="command-flow-back-trigger"
          disabled={!flowBack?.activeBack}
          onClick={() => flowBack?.activeBack?.()}
        />
      );
    };

    mockHistoryPosition = 0;
    mockLocation = { pathname: `/token-detail/${TOKEN_ID}`, search: '' };
    configure();
    const homeView = render(
      <CommandFlowBackProvider>
        <FlowPresentationProvider value="command">
          <CommandBackTrigger />
          <TokenDetail tokenId={TOKEN_ID} />
        </FlowPresentationProvider>
      </CommandFlowBackProvider>
    );
    const trigger = screen.getByTestId('command-flow-back-trigger');
    expect(trigger).toBeEnabled();
    fireEvent.click(trigger);
    expect(mockGoBack).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/', HistoryAction.Replace);
    homeView.unmount();

    jest.clearAllMocks();
    mockLocation = { pathname: `/token-detail/${TOKEN_ID}`, search: '?from=markets' };
    configure();
    render(
      <CommandFlowBackProvider>
        <FlowPresentationProvider value="command">
          <CommandBackTrigger />
          <TokenDetail tokenId={TOKEN_ID} />
        </FlowPresentationProvider>
      </CommandFlowBackProvider>
    );
    const marketsTrigger = screen.getByTestId('command-flow-back-trigger');
    expect(marketsTrigger).toBeEnabled();
    fireEvent.click(marketsTrigger);
    expect(mockGoBack).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/markets', HistoryAction.Replace);
  });
});
