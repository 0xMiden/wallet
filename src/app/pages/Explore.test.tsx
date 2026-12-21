import React from 'react';

import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import BigNumber from 'bignumber.js';

import { resetHiddenTokens, useHiddenTokens } from 'app/hooks/useHiddenTokens';
import { homeReveal } from 'lib/animation';
import {
  TEST_BRIDGE_CONFIG_SNAPSHOT,
  TEST_MIDEN_USDC_FAUCET as MIDEN_USDC_FAUCET,
  TEST_NATIVE_ETH_FAUCET as MIDEN_AGGLAYER_FAUCET_ID
} from 'lib/epoch/testing/bridge-config';
import { deferred } from 'lib/epoch/testing/earn-locks';
import { tagBalanceSnapshot } from 'lib/miden/balance-snapshot';
import { fetchFromStorage, putToStorage } from 'lib/miden/front/storage';
import { TEST_SWAP_TOKENS, TEST_TOKEN_IBTC, TEST_TOKEN_IETH, TEST_TOKEN_IUSDT } from 'lib/miden/swap/testing/registry';
import { _setSwapTokensForTest } from 'lib/miden/swap/tokens';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/constants';
import {
  adoptEndpointState,
  buildDefaultOverrideFor,
  getEffectiveNetworkName,
  getEffectiveRpcUrl,
  getEndpointState
} from 'lib/miden-chain/effective-endpoints';
import { hapticLight } from 'lib/mobile/haptics';
import { usePerpsStore } from 'lib/perps/store';
import { usePredictionsStore } from 'lib/predictions/store';
import type { TokenPrices } from 'lib/prices';
import { _resetDisplayFeedForTest, readDisplayFeed, writeDisplayFeed } from 'lib/prices/display-feed';
import { hasUnquotedDefaultPrice } from 'lib/prices/unquoted-default';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { useRewardsStore } from 'lib/rewards/store';
import { HIDE_DUST_TOKENS_STORAGE_KEY } from 'lib/settings/constants';
import { setHideDustTokensSetting } from 'lib/settings/dust';
import { evictCachedLogoDataUrl, resetTokenLogoDataCache, warmTokenLogoDataUrl } from 'lib/token-list/logo-data-cache';

// utils/miden.isHexAddress is a pure `startsWith('0x')` helper with no imports —
// used for real so the redirect branch reflects production behaviour.
import Explore from './Explore';
import { armHomeReveal, takeHomeReveal } from './home-reveal';

// The testnet document's swap registry (IETH priced at ETH), in place of the one the wallet used to compile in.
beforeAll(() => _setSwapTokensForTest(TEST_SWAP_TOKENS));
afterAll(() => _setSwapTokensForTest(undefined));

// The figures under test follow the default rule, no figure without a quote; pinned here against
// Developer Settings' nominal $1 switch (lib/prices/unquoted-default). The nominal case flips it.
// The bridged price entries the testnet config names (the manual mock beside the module).
jest.mock('lib/miden/swap/bridge-price-allowlist');
// Set verified price assets directly. Swap metadata does not set price assets.
const mockVerifiedPriceAssets = new Map<string, string>();
let mockTokenBaskets: Map<string, string[]> | undefined;
let mockTokenLogos: Map<string, string> | null | undefined;
let mockPeekTokenLogos: ((network: string) => Map<string, string> | null | undefined) | undefined;
let mockLoadTokenLogos: ((network: string) => Promise<Map<string, string> | null>) | undefined;
const mockTokenListListeners = new Set<(network: string) => void>();
jest.mock('lib/token-list/runtime', () => ({
  ...jest.requireActual<typeof import('lib/token-list/runtime')>('lib/token-list/runtime'),
  peekTokenPriceAssets: () => mockVerifiedPriceAssets,
  peekTokenBaskets: () => mockTokenBaskets,
  peekTokenLogos: (network: string) => (mockPeekTokenLogos ? mockPeekTokenLogos(network) : mockTokenLogos),
  loadTokenLogos: (network: string) => (mockLoadTokenLogos ? mockLoadTokenLogos(network) : Promise.resolve(null)),
  onTokenListUpdated: (listener: (network: string) => void) => {
    mockTokenListListeners.add(listener);
    return () => {
      mockTokenListListeners.delete(listener);
    };
  }
}));
beforeEach(() => {
  mockVerifiedPriceAssets.clear();
  mockVerifiedPriceAssets.set(TEST_TOKEN_IETH.faucetId, 'ETH');
  mockVerifiedPriceAssets.set(TEST_TOKEN_IBTC.faucetId, 'BTC');
  mockTokenBaskets = undefined;
  mockTokenLogos = undefined;
  mockPeekTokenLogos = undefined;
  mockLoadTokenLogos = undefined;
  mockTokenListListeners.clear();
  mockNumberSymbols = { group: ',', decimal: '.' };
});

// This realm's bridge config: the real, unloaded one, or the loaded testnet one a case sets.
let mockBridgeSnapshot: BridgeConfigSnapshot | undefined;
jest.mock('lib/remote-config/runtime', () =>
  jest
    .requireActual<typeof import('lib/epoch/testing/bridge-config')>('lib/epoch/testing/bridge-config')
    .remoteConfigRuntimeMock(() => mockBridgeSnapshot)
);
afterEach(() => {
  mockBridgeSnapshot = undefined;
});
let mockRewardsUiEnabled = false;
jest.mock('lib/feature-flags', () => ({
  ...jest.requireActual<typeof import('lib/feature-flags')>('lib/feature-flags'),
  isRewardsUiEnabled: () => mockRewardsUiEnabled
}));
jest.mock('lib/prices/unquoted-default', () => ({ hasUnquotedDefaultPrice: jest.fn(() => false) }));
const mockedHasUnquotedDefaultPrice = jest.mocked(hasUnquotedDefaultPrice);

// ---------------------------------------------------------------------------
// Explore is the wallet "home" page. It composes a lot of leaf UI (Balance,
// BalanceCard, AccountsDrawer, SearchInput, AssetRow, HomePrompts) and wires up
// several effects (auto-consume of claimable notes, redirect-on-hex-address,
// and a commented-out faucet poll). None of the leaf components carry Explore's
// own logic, so every import is stubbed to a minimal, behaviour-preserving
// double and we exercise Explore's branches directly:
//   - midenNotes memo: auto-consume disabled / no notes / faucet filtering
//   - autoConsume: extension vs. background dispatch, skip already-claiming,
//     skip when nothing to claim
//   - hex-address redirect (returns null + navigates to /reset-required)
//   - filteredTokens memo: empty search sort, and symbol/name search matching
//   - HomeOverview interactions: open accounts drawer, search, asset-row click
//
// Mutable `mock*`-prefixed module vars let each test drive the stubbed hooks;
// the "mock" prefix is required for jest.mock factory hoisting.
// ---------------------------------------------------------------------------

let mockFaucetId: string | null = 'faucet-native';
let mockAccount: { publicKey: string; requiresHotKeyRotation?: boolean } = { publicKey: 'mtst1account' };
let mockAllBalances: any;
let mockClaimableNotes: any;
let mockClaimableNotesAreCached = false;
let mockAutoConsume = false;
let mockDelegateProof = false;
let mockTokenPrices: Record<string, unknown> = {};
let mockNumberSymbols = { group: ',', decimal: '.' };
let mockBalancesLoading = false;
let mockBaseFee: number | null = 0;
let mockFloorFee: number | null | undefined;

const mockSignTransaction = jest.fn();
const mockMutateBalances = jest.fn();
const mockMutateClaimableNotes = jest.fn();
const mockInitiateConsumeTransaction = jest.fn();
// The suite's batch enqueue fails, so the page falls back to one claim per note, which the per-note assertions follow;
// a test that sets its own implementation gets the batch path.
const mockInitiateConsumeNotesTransaction = jest.fn();
const mockRequestSWTransactionProcessing = jest.fn();
const mockStartBackgroundTransactionProcessing = jest.fn();
const mockNavigate = jest.fn();
const mockClearNoteReceivedNotification = jest.fn();

const mockReducedMotion = { value: false };
jest.mock('framer-motion', () => ({
  ...jest.requireActual('framer-motion'),
  useReducedMotion: () => mockReducedMotion.value
}));

jest.mock('react-i18next', () => ({
  // Interpolations are appended to the key, so a test can read the count or name a label was given.
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${Object.values(params).join(':')}` : key)
  })
}));

jest.mock('lib/i18n/core', () => ({
  ...jest.requireActual<typeof import('lib/i18n/core')>('lib/i18n/core'),
  getNumberSymbols: () => mockNumberSymbols
}));

let mockLegacyFeeIdentity: string | undefined;
jest.mock('app/hooks/useMidenFaucetId', () => ({
  __esModule: true,
  default: () => mockLegacyFeeIdentity ?? mockFaucetId
}));
jest.mock('app/hooks/useNativeFeeFaucetId', () => ({ __esModule: true, default: () => mockFaucetId }));
jest.mock('app/hooks/useVerificationBaseFee', () => ({
  __esModule: true,
  default: () => mockBaseFee,
  useClaimFloorBaseFee: () => (mockFloorFee === undefined ? mockBaseFee : mockFloorFee)
}));

// Balance is a render-prop that hands its child the total fiat BigNumber; the child converts it
// to a number for `AnimatedNumber` and formats it through the (mocked) toLocalFormat.
let mockPortfolioTotal: BigNumber | null = new BigNumber(0);
let mockBalanceChange: { absolute: number; percentage: number } | null = null;
let mockRealBalance = false;
jest.mock('app/templates/Balance', () => ({
  __esModule: true,
  default: (props: {
    children: (b: BigNumber | null, change: { absolute: number; percentage: number } | null) => React.ReactElement;
  }) => {
    if (mockRealBalance) {
      const Actual = jest.requireActual<typeof import('app/templates/Balance')>('app/templates/Balance').default;
      return <Actual>{props.children}</Actual>;
    }
    return props.children(mockPortfolioTotal, mockBalanceChange);
  }
}));
let mockCachedQuotes: TokenPrices | undefined;
jest.mock('lib/prices/display-cache', () => ({
  ...jest.requireActual('lib/prices/display-cache'),
  useCachedDisplayQuotes: () => mockCachedQuotes
}));

jest.mock('app/templates/HomePrompts', () => ({
  __esModule: true,
  default: ({
    account,
    balances,
    claimableNotes,
    fundingNotes,
    tokenPrices
  }: {
    account: { publicKey: string };
    balances?: unknown[];
    claimableNotes?: unknown[];
    fundingNotes?: unknown[];
    tokenPrices: Record<string, unknown>;
  }) => (
    <div
      data-testid="home-prompts"
      data-balance-count={balances?.length ?? 0}
      data-note-count={claimableNotes?.length ?? 0}
      data-funding-notes={fundingNotes === undefined ? 'unloaded' : String(fundingNotes.length)}
      data-price-symbols={Object.keys(tokenPrices).join(',')}
    >
      {account?.publicKey}
    </div>
  )
}));

jest.mock('screens/deposit-flow/PendingDepositHomeRow', () => ({
  PendingDepositHomeRow: ({ accountPublicKey }: { accountPublicKey: string }) => (
    <div data-testid="pending-deposit-home-row">{accountPublicKey}</div>
  )
}));

jest.mock('components/AssetRow', () => ({
  AssetRow: ({ asset, onClick, sparkline }: { asset: any; onClick: () => void; sparkline?: boolean }) => (
    <button
      data-testid="asset-row"
      data-token={asset.tokenId}
      data-sparkline={sparkline === false ? 'off' : 'on'}
      onClick={onClick}
    >
      {asset.metadata.symbol}
    </button>
  )
}));

jest.mock('components/ConnectivityIssueBanner', () => ({
  ConnectivityIssueBanner: () => <div data-testid="connectivity-banner" />
}));

jest.mock('components/Loader', () => ({
  Loader: (props: React.HTMLAttributes<HTMLDivElement>) => <div data-testid="refresh-loader" {...props} />
}));

jest.mock('components/ui', () => ({
  AnimatedNumber: ({ value, format }: { value: number | null; format: (value: number) => string }) =>
    typeof value === 'number' && Number.isFinite(value) ? <span>{format(value)}</span> : null,
  BalanceCard: ({
    accountNumber,
    accountId,
    accountAlias,
    amount,
    onMore,
    state,
    delta
  }: {
    accountNumber: string;
    accountId: string;
    accountAlias?: string;
    amount: React.ReactNode;
    onMore: () => void;
    state?: string;
    // Surfaced so a test can see what Home passes: a stub that drops it makes the call site
    // unobservable, which is how a fabricated change pill shipped.
    delta?: { absolute: string; percentage: string };
  }) => (
    <div
      data-testid="balance-card"
      data-state={state}
      data-delta={delta === undefined ? 'none' : 'passed'}
      data-delta-absolute={delta?.absolute}
      data-delta-percentage={delta?.percentage}
    >
      <span data-testid="balance-account-number">{accountNumber}</span>
      <span data-testid="balance-account-id">{accountId}</span>
      <span data-testid="balance-account-alias">{accountAlias ?? 'none'}</span>
      <span data-testid="balance-amount">{amount}</span>
      <button data-testid="balance-more" onClick={onMore}>
        more
      </button>
    </div>
  ),
  AccountsDrawer: ({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) =>
    open ? (
      <div data-testid="accounts-drawer">
        <button data-testid="drawer-close" onClick={() => onOpenChange(false)}>
          close
        </button>
      </div>
    ) : null,
  AssetListItemSkeleton: (props: { 'data-testid'?: string }) => <div data-testid={props['data-testid']} />,
  // Forwards its ref like the real TextAction, so a test can assert focus lands on this button.
  TextAction: React.forwardRef<
    HTMLButtonElement,
    { children: React.ReactNode; onClick: () => void; 'aria-label'?: string }
  >(({ children, onClick, 'aria-label': ariaLabel }, ref) => (
    <button ref={ref} type="button" aria-label={ariaLabel} onClick={onClick}>
      {children}
    </button>
  )),
  ErrorLine: ({ children, 'data-testid': dataTestId }: { children?: React.ReactNode; 'data-testid'?: string }) =>
    children ? (
      <p role="alert" data-testid={dataTestId}>
        {children}
      </p>
    ) : null,
  Pill: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
  Skeleton: ({ className }: { className?: string }) => <div className={className} />,
  UsdAmount: ({ amount, className }: { amount?: number | string | null; className?: string }) => (
    <span className={className}>{`$${Number(amount ?? 0).toFixed(2)}`}</span>
  ),
  SearchInput: ({
    value,
    onChange,
    placeholder
  }: {
    value: string;
    onChange: (v: string) => void;
    placeholder: string;
  }) => (
    <input
      data-testid="search-input"
      placeholder={placeholder}
      value={value}
      onChange={e => onChange(e.target.value)}
    />
  )
}));

jest.mock('lib/i18n/numbers', () => ({
  toLocalFormat: (v: unknown) => String(v)
}));

jest.mock('lib/miden/activity', () => ({
  initiateConsumeNotesTransaction: (...args: any[]) => mockInitiateConsumeNotesTransaction(...args),
  initiateConsumeTransaction: (...args: any[]) => mockInitiateConsumeTransaction(...args),
  requestSWTransactionProcessing: (...args: any[]) => mockRequestSWTransactionProcessing(...args),
  startBackgroundTransactionProcessing: (...args: any[]) => mockStartBackgroundTransactionProcessing(...args)
}));

jest.mock('lib/mobile/native-notifications', () => ({
  clearNoteReceivedNotification: (...args: any[]) => mockClearNoteReceivedNotification(...args)
}));

jest.mock('lib/epoch', () => ({
  reconcileEarnWithdrawals: jest.fn().mockResolvedValue(undefined)
}));

let mockNetworkId: string | undefined;
jest.mock('lib/miden/front', () => ({
  useAccount: () => mockAccount,
  useAllBalances: () => ({ data: mockAllBalances, mutate: mockMutateBalances, isLoading: mockBalancesLoading }),
  useAllTokensBaseMetadata: () => ({}),
  useMidenContext: () => ({ signTransaction: mockSignTransaction }),
  useNetwork: () => ({
    id: mockNetworkId ?? jest.requireActual('lib/miden-chain/effective-endpoints').getEffectiveNetworkName()
  })
}));

jest.mock('lib/miden/front/claimable-notes', () => ({
  useClaimableNotes: () => ({
    data: mockClaimableNotes,
    isFallback: mockClaimableNotesAreCached,
    mutate: mockMutateClaimableNotes
  })
}));

jest.mock('lib/miden/front/guardian-sync', () => ({
  zustandProvider: { name: 'zustand-provider' }
}));

// The owned Miden Name reads Dexie; a test sets the label directly.
let mockOwnedMidenName: string | undefined;
jest.mock('lib/miden/name/registrations', () => ({
  useOwnedMidenName: () => mockOwnedMidenName
}));

// `lib/settings/helpers` is mocked without the haptic setting, so the real haptics would throw.
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));
const mockHapticLight = jest.mocked(hapticLight);

// The hidden-token set is the real module store (`useHiddenTokens`); only its storage is stubbed.
let mockStoredHiddenTokens: string[] | null = null;
jest.mock('lib/miden/front/storage', () => ({
  ...jest.requireActual('lib/miden/front/storage'),
  fetchFromStorage: jest.fn(),
  putToStorage: jest.fn(),
  onStorageChanged: jest.fn(() => () => {}),
  registerStorageReread: jest.fn()
}));
const mockReadStorage = jest.mocked(fetchFromStorage);
const mockWriteStorage = jest.mocked(putToStorage);

// The factory owns the state: the token registry reads the platform while it loads, before any
// `let` in this file is initialised.
jest.mock('lib/platform', () => {
  const state = { isExtension: true, isMobile: true };
  return { state, isExtension: () => state.isExtension, isMobile: () => state.isMobile };
});
const mockPlatform: { isExtension: boolean; isMobile: boolean } = jest.requireMock('lib/platform').state;

jest.mock('lib/settings/helpers', () => ({
  isAutoConsumeEnabled: () => mockAutoConsume,
  isDelegateProofEnabled: () => mockDelegateProof
}));

// The wallet store's lock state, as the claim guard reads it.
let mockWalletReady = true;
jest.mock('lib/store', () => ({
  isWalletReadyNow: () => mockWalletReady,
  // The feed reports 'ready' in the commit that lands its quotes, and 'loading' until then.
  useWalletStore: (selector: (s: any) => unknown) =>
    selector({
      currentAccount: mockAccount,
      tokenPrices: mockTokenPrices,
      tokenPricesStatus: Object.keys(mockTokenPrices).length > 0 ? 'ready' : 'loading'
    })
}));

jest.mock('lib/woozie', () => ({
  navigate: (...args: any[]) => mockNavigate(...args)
}));

jest.mock('utils/string', () => ({
  truncateAddress: (addr: string) => (addr ? addr.slice(0, 8) : '')
}));

const makeToken = (tokenId: string, symbol: string, name?: string, balance = 100) => ({
  tokenId,
  balance,
  metadata: { symbol, name }
});

const makeNote = (id: string, faucetId: string, isBeingClaimed = false, swapOrder?: { autoConsume: boolean }) => ({
  id,
  faucetId,
  isBeingClaimed,
  swapOrder,
  standardPayment: true
});

// Render + flush the auto-consume effect's chained promises (initiate ->
// Promise.all -> mutate -> dispatch) so assertions see the settled state.
const renderExplore = async () => {
  let result!: ReturnType<typeof render>;
  await act(async () => {
    result = render(<Explore />);
  });
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  return result;
};

describe('Explore', () => {
  let consoleErrorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    document.documentElement.classList.remove('dark');
    mockFaucetId = 'faucet-native';
    mockAccount = { publicKey: 'mtst1account' };
    mockNetworkId = undefined;
    mockOwnedMidenName = undefined;
    mockAllBalances = [];
    mockPortfolioTotal = new BigNumber(0);
    mockBalanceChange = null;
    mockRealBalance = false;
    mockCachedQuotes = undefined;
    mockClaimableNotes = undefined;
    mockClaimableNotesAreCached = false;
    mockPlatform.isExtension = true;
    mockPlatform.isMobile = true;
    mockAutoConsume = false;
    mockDelegateProof = false;
    mockTokenPrices = {};
    mockBalancesLoading = false;
    mockBaseFee = 0;
    mockFloorFee = undefined;
    resetHiddenTokens();
    mockStoredHiddenTokens = null;
    mockReadStorage.mockReset();
    mockReadStorage.mockImplementation((key: string) =>
      Promise.resolve(key.startsWith('hidden-tokens:') ? mockStoredHiddenTokens : null)
    );
    mockWriteStorage.mockReset();
    // A save reads the set inside its turn, so a write lands where the next read finds it.
    mockWriteStorage.mockImplementation((key: string, value: unknown) => {
      if (key.startsWith('hidden-tokens:')) mockStoredHiddenTokens = Array.isArray(value) ? value : null;
      return Promise.resolve();
    });
    mockInitiateConsumeTransaction.mockResolvedValue(undefined);
    mockInitiateConsumeNotesTransaction.mockRejectedValue(new Error('batch enqueue failed'));
    mockWalletReady = true;
    mockMutateBalances.mockResolvedValue(undefined);
    mockMutateClaimableNotes.mockResolvedValue(undefined);
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  describe('sidebar Home publisher', () => {
    const extensionOrigin = 'chrome-extension://wallet/';
    const postMessage = jest.fn();
    let receive!: (message: unknown) => void;
    let connectSpy!: jest.Mock;
    let ports: Array<{
      postMessage: jest.Mock;
      disconnect: jest.Mock;
      triggerDisconnect: () => void;
    }>;
    let root: HTMLDivElement;
    let view: HTMLDivElement;
    let amount: HTMLSpanElement;
    let mount: HTMLDivElement;
    let unmount: (() => void) | undefined;
    let originalPath: string;
    let originalChrome: typeof chrome;
    let visibility: PropertyDescriptor | undefined;

    const advance = (ms: number) =>
      act(async () => {
        await jest.advanceTimersByTimeAsync(ms);
      });

    beforeEach(async () => {
      jest.useFakeTimers();
      ports = [];
      connectSpy = jest.fn(() => {
        let onDisconnectListener: (() => void) | undefined;
        const disconnect = jest.fn();
        const entry = {
          postMessage,
          disconnect,
          triggerDisconnect: () => {
            onDisconnectListener?.();
          }
        };
        ports.push(entry);
        return {
          postMessage,
          disconnect,
          onDisconnect: {
            addListener: (listener: () => void) => {
              onDisconnectListener = listener;
            }
          },
          onMessage: { addListener: (listener: typeof receive) => (receive = listener) }
        };
      });
      mockPlatform.isMobile = false;
      originalPath = window.location.href;
      window.history.replaceState(null, '', '/sidepanel.html');
      originalChrome = globalThis.chrome;
      globalThis.chrome = {
        runtime: {
          id: 'wallet',
          getURL: () => extensionOrigin,
          connect: connectSpy
        }
      } as unknown as typeof chrome;
      visibility = Object.getOwnPropertyDescriptor(Element.prototype, 'checkVisibility');
      Object.defineProperty(Element.prototype, 'checkVisibility', { value: () => true, configurable: true });

      root = document.createElement('div');
      root.id = 'root';
      view = document.createElement('div');
      view.dataset.sidebarHomeView = '';
      const home = document.createElement('div');
      home.dataset.pageLayer = '/';
      const ready = document.createElement('span');
      ready.dataset.sidebarHomePromptsReady = '';
      ready.hidden = true;
      amount = document.createElement('span');
      amount.textContent = '100 USD';
      mount = document.createElement('div');
      home.append(ready, amount, mount);
      view.appendChild(home);
      root.appendChild(view);
      document.body.appendChild(root);
      await act(async () => {
        ({ unmount } = render(<Explore />, { container: mount }));
      });
      await advance(200);
    });

    afterEach(() => {
      unmount?.();
      unmount = undefined;
      root.remove();
      if (visibility) Object.defineProperty(Element.prototype, 'checkVisibility', visibility);
      else Reflect.deleteProperty(Element.prototype, 'checkVisibility');
      globalThis.chrome = originalChrome;
      window.history.replaceState(null, '', originalPath);
      jest.useRealTimers();
    });

    it('publishes only after the departing slide is gone from the Home capture', async () => {
      expect(postMessage).toHaveBeenCalled();
      postMessage.mockClear();
      const slide = document.createElement('section');
      slide.dataset.pageLayer = '/activity/group/category';
      slide.textContent = 'Outgoing route';
      act(() => {
        delete view.dataset.sidebarHomeView;
        view.appendChild(slide);
        receive('refresh');
      });
      await advance(150);
      expect(postMessage).not.toHaveBeenCalled();

      act(() => {
        view.dataset.sidebarHomeView = '';
        receive('refresh');
      });
      await advance(150);
      expect(postMessage).not.toHaveBeenCalled();

      act(() => slide.remove());
      await advance(150);
      expect(postMessage).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(postMessage.mock.calls[0][0])).not.toContain('Outgoing route');
    });

    it('publishes the settled amount once instead of publishing each animated text update', async () => {
      expect(postMessage).toHaveBeenCalled();
      postMessage.mockClear();
      const balance = amount;
      for (const text of ['101 USD', '102 USD', '103 USD']) {
        act(() => {
          balance.textContent = text;
        });
        await advance(17);
      }

      expect(postMessage).not.toHaveBeenCalled();
      await advance(150);
      expect(postMessage).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(postMessage.mock.calls[0][0])).toContain('103 USD');
    });

    it('republishes with resolved PNG data URLs and logos when a token logo finishes caching', async () => {
      const uri = 'https://raw.githubusercontent.com/0xMiden/token-list/main/logos/mtst1cached/logo.png';
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
      const originalFetch = global.fetch;
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'image/png' }),
        arrayBuffer: async () => pngBytes.buffer.slice(pngBytes.byteOffset, pngBytes.byteOffset + pngBytes.byteLength)
      }) as unknown as typeof fetch;

      const img = document.createElement('img');
      img.setAttribute('src', uri);
      view.firstElementChild?.appendChild(img);

      try {
        await advance(150);
        postMessage.mockClear();
        const expectedDataUrl = `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`;

        await act(async () => {
          await warmTokenLogoDataUrl(getEffectiveNetworkName(), 'mtst1cached', uri);
        });
        expect(postMessage).not.toHaveBeenCalled();
        await advance(50);
        expect(postMessage).not.toHaveBeenCalled();
        await advance(100);
        expect(postMessage).toHaveBeenCalledTimes(1);
        const payload = postMessage.mock.calls[0][0] as {
          visual: unknown;
          logos?: Record<string, { uri: string; dataUrl: string }>;
        };
        expect(payload.logos?.mtst1cached).toEqual({ uri, dataUrl: expectedDataUrl });
        expect(JSON.stringify(payload.visual)).toContain(expectedDataUrl);

        // Evicting a cached logo triggers a debounced republish omitting the evicted data URL.
        postMessage.mockClear();
        act(() => {
          evictCachedLogoDataUrl(expectedDataUrl);
        });
        await advance(150);
        expect(postMessage).toHaveBeenCalledTimes(1);
        const evictedPayload = postMessage.mock.calls[0][0] as {
          visual: unknown;
          logos?: Record<string, { uri: string; dataUrl: string }>;
        };
        expect(evictedPayload.logos).toBeUndefined();
        expect(JSON.stringify(evictedPayload.visual)).not.toContain(expectedDataUrl);

        // Mutating img.src in place also triggers a debounced republish.
        postMessage.mockClear();
        act(() => {
          img.setAttribute('src', '/misc/token-logos/default.svg');
        });
        await advance(150);
        expect(postMessage).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(postMessage.mock.calls[0][0].visual)).toContain('/misc/token-logos/default.svg');

        // Unhydrated window.sidebarWarmLogos hydrates before captureSidebarVisual runs.
        const warmUri = 'https://raw.githubusercontent.com/0xMiden/token-list/main/logos/mtst1warmpub/logo.png';
        const warmDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
        window.sidebarWarmLogos = {
          accountId: 'mtst1account',
          networkName: getEffectiveNetworkName(),
          logos: { mtst1warmpub: { uri: warmUri, dataUrl: warmDataUrl } }
        };
        postMessage.mockClear();
        act(() => {
          img.setAttribute('src', warmUri);
        });
        await advance(150);
        expect(postMessage).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(postMessage.mock.calls[0][0].visual)).toContain(warmDataUrl);
        expect(postMessage.mock.calls[0][0].logos?.mtst1warmpub).toEqual({ uri: warmUri, dataUrl: warmDataUrl });

        // onTokenListUpdated for another network is ignored; active network prunes without DOM src change.
        mockTokenLogos = new Map();
        postMessage.mockClear();
        act(() => {
          for (const listener of mockTokenListListeners) listener('other-network');
        });
        await advance(150);
        expect(postMessage).not.toHaveBeenCalled();
        act(() => {
          for (const listener of mockTokenListListeners) listener(getEffectiveNetworkName());
        });
        await advance(150);
        expect(postMessage).toHaveBeenCalledTimes(1);
        expect(postMessage.mock.calls[0][0].logos).toBeUndefined();
        expect(JSON.stringify(postMessage.mock.calls[0][0].visual)).not.toContain(warmDataUrl);

        // Settled token list dropping the faucet omits it from both logos and visual (for URI and inline data URL).
        window.sidebarWarmLogos = {
          accountId: 'mtst1account',
          networkName: getEffectiveNetworkName(),
          logos: { mtst1warmpub: { uri: warmUri, dataUrl: warmDataUrl } }
        };
        mockTokenLogos = new Map();
        postMessage.mockClear();
        act(() => {
          img.setAttribute('src', warmUri);
          img.setAttribute('alt', 'stale-uri');
        });
        await advance(150);
        expect(postMessage).toHaveBeenCalledTimes(1);
        expect(postMessage.mock.calls[0][0].logos).toBeUndefined();
        expect(JSON.stringify(postMessage.mock.calls[0][0].visual)).not.toContain(warmDataUrl);

        postMessage.mockClear();
        act(() => {
          img.setAttribute('src', warmDataUrl);
        });
        await advance(150);
        expect(postMessage).toHaveBeenCalledTimes(1);
        expect(postMessage.mock.calls[0][0].logos).toBeUndefined();
        expect(JSON.stringify(postMessage.mock.calls[0][0].visual)).not.toContain(warmDataUrl);
      } finally {
        img.remove();
        delete window.sidebarWarmLogos;
        mockTokenLogos = undefined;
        global.fetch = originalFetch;
        resetTokenLogoDataCache();
      }
    });

    it('watches initial loadTokenLogos settlement for the active network and ignores stale/rejected loads', async () => {
      const prevEndpoint = getEndpointState();
      const resolvers: Array<(val: Map<string, string> | null) => void> = [];
      const rejectors: Array<(err: Error) => void> = [];
      const requestedNetworks: string[] = [];
      mockLoadTokenLogos = jest.fn(network => {
        requestedNetworks.push(network);
        return new Promise<Map<string, string> | null>((res, rej) => {
          resolvers.push(res);
          rejectors.push(rej);
        });
      });
      mockPeekTokenLogos = () => undefined;

      try {
        // Trigger subscribeEffectiveEndpoints so watchTokenList runs with our mock.
        act(() => {
          adoptEndpointState({
            override: buildDefaultOverrideFor(MIDEN_NETWORK_NAME.MAINNET),
            feeFaucetId: prevEndpoint.feeFaucetId
          });
        });
        await advance(150);
        postMessage.mockClear();

        resolvers[0]!(new Map());
        await advance(150);
        expect(requestedNetworks[0]).toBe(MIDEN_NETWORK_NAME.MAINNET);
        expect(postMessage).toHaveBeenCalledTimes(1);

        // Stale load from a previous network resolving after switching away does not publish.
        act(() => {
          adoptEndpointState({
            override: buildDefaultOverrideFor(MIDEN_NETWORK_NAME.TESTNET),
            feeFaucetId: prevEndpoint.feeFaucetId
          });
        });
        await advance(150);
        act(() => {
          adoptEndpointState({
            override: buildDefaultOverrideFor(MIDEN_NETWORK_NAME.MAINNET),
            feeFaucetId: prevEndpoint.feeFaucetId
          });
        });
        await advance(150);
        postMessage.mockClear();
        resolvers[1]!(new Map());
        await advance(150);
        expect(postMessage).not.toHaveBeenCalled();

        // Rejection does not throw unhandled or publish.
        postMessage.mockClear();
        rejectors[2]!(new Error('offline'));
        await advance(150);
        expect(postMessage).not.toHaveBeenCalled();

        // Pending load resolving after unmount does not publish.
        act(() => {
          adoptEndpointState({
            override: buildDefaultOverrideFor(MIDEN_NETWORK_NAME.TESTNET),
            feeFaucetId: prevEndpoint.feeFaucetId
          });
        });
        await advance(150);
        postMessage.mockClear();
        act(() => {
          unmount?.();
          unmount = undefined;
        });
        resolvers[3]!(new Map());
        await advance(150);
        expect(postMessage).not.toHaveBeenCalled();
      } finally {
        act(() => {
          adoptEndpointState(prevEndpoint);
        });
      }
    });

    it('drops settled zero-exposure strips instead of republishing stale warm strips', async () => {
      const prevPerps = usePerpsStore.getState();
      const prevPred = usePredictionsStore.getState();
      window.sidebarWarmStrips = {
        accountId: 'mtst1account',
        networkName: getEffectiveNetworkName(),
        strips: {
          perps: { totalExposureUsd: 4.65, positionCount: 0, totalUnrealizedPnl: 0 },
          predictions: {
            totalExposureUsd: 75.5,
            positionCount: 1,
            totalUnrealizedPnl: 10.5,
            hasCostBasis: true,
            closeOnly: false
          }
        }
      };
      act(() => {
        usePerpsStore.setState({ loaded: true, exposureChecking: false, hasAnyExposure: false, burnerSnapshots: {} });
        usePredictionsStore.setState({
          loaded: true,
          exposureChecking: false,
          hasAnyExposure: false,
          burnerSnapshots: {}
        });
      });
      try {
        postMessage.mockClear();
        act(() => receive('refresh'));
        await advance(150);
        expect(postMessage).toHaveBeenCalledTimes(1);
        expect(postMessage.mock.calls[0][0].strips).toBeUndefined();
      } finally {
        delete window.sidebarWarmStrips;
        act(() => {
          usePerpsStore.setState(prevPerps);
          usePredictionsStore.setState(prevPred);
        });
      }
    });

    it('publishes warm strips instead of partial multi-burner snapshots while exposure checking is unsettled', async () => {
      const prevPerps = usePerpsStore.getState();
      const prevPred = usePredictionsStore.getState();
      const warmStrips = {
        perps: { totalExposureUsd: 4.65, positionCount: 1, totalUnrealizedPnl: 0.25 },
        predictions: {
          totalExposureUsd: 75.5,
          positionCount: 1,
          totalUnrealizedPnl: 10.5,
          hasCostBasis: true,
          closeOnly: false
        }
      };
      window.sidebarWarmStrips = {
        accountId: 'mtst1account',
        networkName: getEffectiveNetworkName(),
        strips: warmStrips
      };
      act(() => {
        usePerpsStore.setState({
          loaded: true,
          exposureChecking: true,
          hasAnyExposure: true,
          totalExposureUsd: 540.25,
          burners: [{ index: 0, address: '0x11' } as never, { index: 1, address: '0x22' } as never],
          burnerSnapshots: {
            0: {
              burnerIndex: 0,
              address: '0x11',
              userRole: 'user',
              activated: true,
              accountValueUsd: '540.25',
              withdrawableUsd: '300.00',
              spotUsdcUsd: '0',
              clearinghouse: {
                marginSummary: {
                  accountValue: '540.25',
                  totalNtlPos: '1000',
                  totalRawUsd: '500',
                  totalMarginUsed: '240.25'
                },
                crossMarginSummary: {
                  accountValue: '540.25',
                  totalNtlPos: '1000',
                  totalRawUsd: '500',
                  totalMarginUsed: '240.25'
                },
                crossMaintenanceMarginUsed: '25',
                withdrawable: '300',
                assetPositions: [
                  {
                    type: 'oneWay',
                    position: {
                      coin: 'BTC',
                      szi: '0.01',
                      leverage: { type: 'cross', value: 10 },
                      entryPx: '95000',
                      positionValue: '980',
                      unrealizedPnl: '30.5',
                      returnOnEquity: '0.3',
                      liquidationPx: '70000',
                      marginUsed: '98',
                      maxLeverage: 40
                    }
                  }
                ],
                time: 1_700_000_000_000
              },
              openOrders: [],
              updatedAt: 1_700_000_000_000
            }
          }
        });
        usePredictionsStore.setState({
          loaded: true,
          exposureChecking: true,
          hasAnyExposure: true,
          totalExposureUsd: 120,
          burners: [{ index: 0, address: '0x11' } as never, { index: 1, address: '0x22' } as never],
          burnerSnapshots: {
            0: {
              burnerIndex: 0,
              address: '0x11',
              userRole: 'user',
              activated: true,
              spotUsdcUsd: '20',
              perpWithdrawableUsd: '0',
              perpAccountValueUsd: '0',
              outcomeSharesValueUsd: '100',
              clearinghouse: null,
              spotBalances: [],
              openOrders: [],
              holdings: [
                {
                  outcomeId: 1,
                  marketId: 1,
                  question: 'Test market',
                  side: 'yes',
                  shares: '10',
                  priceUsd: '1',
                  marketValueUsd: '100',
                  entryNtlUsd: '90'
                } as never
              ],
              updatedAt: 1
            }
          }
        });
      });
      try {
        await advance(200);
        postMessage.mockClear();
        act(() => receive('refresh'));
        await advance(150);
        expect(postMessage).toHaveBeenCalledTimes(1);
        expect(postMessage.mock.calls[0][0].strips).toEqual(warmStrips);

        act(() => {
          usePerpsStore.setState({ exposureChecking: false });
          usePredictionsStore.setState({ exposureChecking: false });
        });
        await advance(200);
        postMessage.mockClear();
        act(() => receive('refresh'));
        await advance(150);
        expect(postMessage).toHaveBeenCalledTimes(1);
        expect(postMessage.mock.calls[0][0].strips).toEqual({
          perps: { totalExposureUsd: 540.25, positionCount: 1, totalUnrealizedPnl: 30.5 },
          predictions: {
            totalExposureUsd: 120,
            positionCount: 1,
            totalUnrealizedPnl: 10,
            hasCostBasis: true,
            closeOnly: false
          }
        });
      } finally {
        delete window.sidebarWarmStrips;
        act(() => {
          usePerpsStore.setState(prevPerps);
          usePredictionsStore.setState(prevPred);
        });
      }
    });

    it('reconnects with backoff after onDisconnect and resumes DOM mutation publishing', async () => {
      expect(connectSpy).toHaveBeenCalledTimes(1);
      postMessage.mockClear();

      act(() => {
        ports[0]!.triggerDisconnect();
      });
      await advance(200);
      expect(connectSpy).toHaveBeenCalledTimes(1);

      await advance(100);
      expect(connectSpy).toHaveBeenCalledTimes(2);
      expect(postMessage).toHaveBeenCalledTimes(1);

      postMessage.mockClear();
      act(() => {
        amount.textContent = '105 USD';
      });
      await advance(150);
      expect(postMessage).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(postMessage.mock.calls[0][0])).toContain('105 USD');

      await advance(1_000);
      postMessage.mockImplementationOnce(() => {
        throw new Error('disconnected pipe');
      });
      act(() => {
        receive('refresh');
      });
      await advance(50);
      expect(ports[1]!.disconnect).toHaveBeenCalledTimes(1);
      await advance(250);
      expect(connectSpy).toHaveBeenCalledTimes(3);
    });

    it('backs off exponentially across repeated disconnects, resets after stability, stops after cap despite DOM mutations, and cancels timers on unmount', async () => {
      expect(connectSpy).toHaveBeenCalledTimes(1);

      act(() => {
        ports[0]!.triggerDisconnect();
      });
      await advance(250);
      expect(connectSpy).toHaveBeenCalledTimes(2);

      act(() => {
        ports[1]!.triggerDisconnect();
      });
      await advance(450);
      expect(connectSpy).toHaveBeenCalledTimes(2);
      await advance(50);
      expect(connectSpy).toHaveBeenCalledTimes(3);

      // Staying open past the stability window resets backoff delay back to 250ms.
      await advance(1_000);
      act(() => {
        ports[2]!.triggerDisconnect();
      });
      await advance(250);
      expect(connectSpy).toHaveBeenCalledTimes(4);

      // Exhaust the remaining 5 retries of the 6-attempt budget: 500, 1000, 2000, 4000, 5000ms.
      for (const delay of [500, 1_000, 2_000, 4_000, 5_000]) {
        const lastPort = ports[ports.length - 1]!;
        act(() => {
          lastPort.triggerDisconnect();
        });
        await advance(delay);
      }
      expect(connectSpy).toHaveBeenCalledTimes(9);

      // A 7th immediate disconnect stops scheduling retries while idle.
      act(() => {
        ports[8]!.triggerDisconnect();
      });
      await advance(10_000);
      expect(connectSpy).toHaveBeenCalledTimes(9);

      // A subsequent DOM mutation while disconnected respects the 6-attempt cap.
      postMessage.mockClear();
      act(() => {
        amount.textContent = '106 USD';
      });
      await advance(150);
      expect(connectSpy).toHaveBeenCalledTimes(9);
      expect(postMessage).not.toHaveBeenCalled();

      // Explicit endpoint recovery still reconnects after the cap and cancels pending timers on unmount.
      const prevEndpointState = getEndpointState();
      try {
        act(() => {
          adoptEndpointState({
            override: {
              ...buildDefaultOverrideFor(MIDEN_NETWORK_NAME.MAINNET),
              rpcUrl: 'https://rpc-cap-recovery.example'
            },
            feeFaucetId: prevEndpointState.feeFaucetId
          });
        });
        expect(connectSpy).toHaveBeenCalledTimes(10);
        await advance(50);
        expect(JSON.stringify(postMessage.mock.calls[0]?.[0])).toContain('106 USD');

        act(() => {
          ports[9]!.triggerDisconnect();
        });
        unmount?.();
        unmount = undefined;
        await advance(5_000);
        expect(connectSpy).toHaveBeenCalledTimes(10);
      } finally {
        act(() => {
          adoptEndpointState(prevEndpointState);
        });
      }
    });

    it('reconnects immediately on effective endpoint updates with unchanged account, vault, and visibility', async () => {
      expect(connectSpy).toHaveBeenCalledTimes(1);
      postMessage.mockClear();
      const prevEndpointState = getEndpointState();

      try {
        act(() => {
          adoptEndpointState({
            override: {
              ...buildDefaultOverrideFor(MIDEN_NETWORK_NAME.MAINNET),
              rpcUrl: 'https://rpc-reconnected.example'
            },
            feeFaucetId: prevEndpointState.feeFaucetId
          });
        });
        expect(ports[0]!.disconnect).toHaveBeenCalledTimes(1);
        expect(connectSpy).toHaveBeenCalledTimes(2);
        await advance(50);
        expect(postMessage).toHaveBeenCalledTimes(1);
      } finally {
        act(() => {
          adoptEndpointState(prevEndpointState);
        });
      }
    });

    it('preserves exponential backoff and 6-attempt cap when DOM mutations happen inside stability window', async () => {
      expect(connectSpy).toHaveBeenCalledTimes(1);

      act(() => {
        ports[0]!.triggerDisconnect();
      });
      await advance(250);
      expect(connectSpy).toHaveBeenCalledTimes(2);

      // Mutate DOM while activePort is connected and before the 1000ms stability window completes.
      act(() => {
        amount.textContent = '107 USD';
      });
      await advance(50);

      act(() => {
        ports[1]!.triggerDisconnect();
      });
      await advance(450);
      expect(connectSpy).toHaveBeenCalledTimes(2);
      await advance(50);
      expect(connectSpy).toHaveBeenCalledTimes(3);

      // Repeated disconnects accompanied by DOM mutations still reach the 6-attempt cap (5000ms).
      const observedAmount = amount;
      for (const [index, delay] of [1_000, 2_000, 4_000, 5_000].entries()) {
        const currentPort = ports[ports.length - 1]!;
        act(() => {
          observedAmount.textContent = `${108 + index} USD`;
        });
        await advance(50);
        act(() => {
          currentPort.triggerDisconnect();
        });
        await advance(delay);
      }
      expect(connectSpy).toHaveBeenCalledTimes(7);

      const cappedPort = ports[6]!;
      act(() => {
        cappedPort.triggerDisconnect();
      });
      await advance(10_000);
      expect(connectSpy).toHaveBeenCalledTimes(7);

      // DOM mutations while capped after 6 failed attempts do not bypass the cap.
      act(() => {
        amount.textContent = '120 USD';
      });
      await advance(50);
      expect(connectSpy).toHaveBeenCalledTimes(7);

      // Explicit recovery via effective endpoint updates resets backoff and resumes 250ms retries after stability.
      const prevEndpointState = getEndpointState();
      try {
        act(() => {
          adoptEndpointState({
            override: {
              ...buildDefaultOverrideFor(MIDEN_NETWORK_NAME.MAINNET),
              rpcUrl: 'https://rpc-cap-recovery-2.example'
            },
            feeFaucetId: prevEndpointState.feeFaucetId
          });
        });
        expect(connectSpy).toHaveBeenCalledTimes(8);
        await advance(1_000);
        act(() => {
          ports[7]!.triggerDisconnect();
        });
        await advance(250);
        expect(connectSpy).toHaveBeenCalledTimes(9);
      } finally {
        act(() => {
          adoptEndpointState(prevEndpointState);
        });
      }
    });
  });

  describe('dust tokens', () => {
    const listedIds = () => screen.queryAllByTestId('asset-row').map(row => row.getAttribute('data-token'));
    const quote = (price: number) => ({ price, change24h: 0, percentageChange24h: 0 });

    beforeEach(() => {
      _setSwapTokensForTest(undefined);
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      // Native dust, IETH worth $0.0009, IBTC worth exactly $0.001, and a token with no quote.
      mockAllBalances = [
        makeToken('faucet-native', 'MIDEN', 'Miden', 0.0001),
        makeToken(TEST_TOKEN_IETH.faucetId, TEST_TOKEN_IETH.symbol, 'Ether', 0.0009),
        makeToken(TEST_TOKEN_IBTC.faucetId, TEST_TOKEN_IBTC.symbol, 'Bitcoin', 0.001),
        makeToken('faucet-unquoted', 'NOQ', 'No quote', 0.0000001)
      ];
      mockTokenPrices = { MIDEN: quote(1), ETH: quote(1), BTC: quote(1) };
    });

    afterEach(() => {
      localStorage.removeItem(HIDE_DUST_TOKENS_STORAGE_KEY);
      _setSwapTokensForTest(TEST_SWAP_TOKENS);
    });

    it('hides a token worth less than a tenth of a cent by default, but not the native or an unquoted token', async () => {
      await renderExplore();
      expect(listedIds()).toEqual(['faucet-native', TEST_TOKEN_IBTC.faucetId, 'faucet-unquoted']);
      expect(screen.queryByTestId('hidden-assets')).not.toBeInTheDocument();
    });

    it('lists dust tokens when the setting is off, and hides them again when it goes back on', async () => {
      await renderExplore();
      act(() => setHideDustTokensSetting(false));
      expect(listedIds()).toContain(TEST_TOKEN_IETH.faucetId);
      act(() => setHideDustTokensSetting(true));
      expect(listedIds()).not.toContain(TEST_TOKEN_IETH.faucetId);
    });
  });

  describe('base rendering', () => {
    it('reorders stable balances when the verified price assets change', async () => {
      _setSwapTokensForTest(undefined);
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      mockAllBalances = [
        makeToken(TEST_TOKEN_IETH.faucetId, TEST_TOKEN_IETH.symbol, 'Ether', 1),
        makeToken(TEST_TOKEN_IBTC.faucetId, TEST_TOKEN_IBTC.symbol, 'Bitcoin', 1)
      ];
      mockTokenPrices = {
        ETH: { price: 100, change24h: 0, percentageChange24h: 0 },
        BTC: { price: 50, change24h: 0, percentageChange24h: 0 }
      };
      const listedIds = () => screen.getAllByTestId('asset-row').map(row => row.getAttribute('data-token'));
      try {
        const view = await renderExplore();
        expect(listedIds()).toEqual([TEST_TOKEN_IETH.faucetId, TEST_TOKEN_IBTC.faucetId]);

        mockVerifiedPriceAssets.set(TEST_TOKEN_IETH.faucetId, 'BTC');
        mockVerifiedPriceAssets.set(TEST_TOKEN_IBTC.faucetId, 'ETH');
        view.rerender(<Explore />);
        expect(listedIds()).toEqual([TEST_TOKEN_IBTC.faucetId, TEST_TOKEN_IETH.faucetId]);
      } finally {
        _setSwapTokensForTest(TEST_SWAP_TOKENS);
      }
    });

    // A source failed without ruling ETH out: the run reports ready, but IETH's quote can still change the total.
    it('keeps the dash when the feed is ready and a held market is still pending', async () => {
      _resetDisplayFeedForTest();
      mockAllBalances = [
        makeToken('faucet-native', 'MIDEN', 'Miden', 1),
        makeToken(TEST_TOKEN_IETH.faucetId, TEST_TOKEN_IETH.symbol, 'Ether', 1)
      ];
      mockTokenPrices = { MIDEN: { price: 1, change24h: 0, percentageChange24h: 0 } };
      mockPortfolioTotal = new BigNumber(100);
      mockBalanceChange = { absolute: 1, percentage: 1 };
      await renderExplore();
      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^\u2014$/);
      expect(screen.getByTestId('balance-card')).toHaveAttribute('data-delta', 'none');
    });

    it('shows the total when the feed is ready while an unmapped holding still waits on bridge config', async () => {
      _resetDisplayFeedForTest();
      mockVerifiedPriceAssets.set('faucet-usdcx', 'USDCX');
      mockAllBalances = [
        makeToken('faucet-mico', 'MICO', 'Mico', 1),
        makeToken('faucet-usdcx', 'USDCX', 'USD Coin', 1)
      ];
      mockTokenPrices = { USDCX: { price: 1, change24h: 0, percentageChange24h: 0 } };
      mockPortfolioTotal = new BigNumber(7.25);
      await renderExplore();
      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^7\.25$/);
    });

    it('shows the total when the feed is ready while a basket value is still absent', async () => {
      _resetDisplayFeedForTest();
      mockTokenBaskets = new Map([['mtst1basket', ['BLUEDW']]]);
      mockVerifiedPriceAssets.set('mtst1basket', 'BLUEDW');
      mockAllBalances = [makeToken('mtst1basket', 'BASKET', 'Basket', 1)];
      mockTokenPrices = { ETH: { price: 1, change24h: 0, percentageChange24h: 0 } };
      mockPortfolioTotal = new BigNumber(100);
      await renderExplore();
      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^100\.00$/);
    });

    it('updates price readiness on a verified price asset change with an unchanged empty feed', async () => {
      _setSwapTokensForTest(undefined);
      mockedHasUnquotedDefaultPrice.mockReturnValue(true);
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      mockAllBalances = [makeToken(TEST_TOKEN_IETH.faucetId, TEST_TOKEN_IETH.symbol, 'Ether', 1)];
      mockTokenPrices = {};
      mockPortfolioTotal = new BigNumber(100);
      try {
        const view = await renderExplore();
        expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^\u2014$/);

        mockVerifiedPriceAssets.delete(TEST_TOKEN_IETH.faucetId);
        view.rerender(<Explore />);
        expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^100.00$/);
      } finally {
        mockedHasUnquotedDefaultPrice.mockReturnValue(false);
        _setSwapTokensForTest(TEST_SWAP_TOKENS);
      }
    });

    it('renders the page shell, banner, balance card, prompts and asset rows', async () => {
      mockAllBalances = [
        makeToken('faucet-native', 'MIDEN', 'Miden'),
        makeToken('t-btc', 'BTC', 'Bitcoin'),
        makeToken('t-eth', 'ETH')
      ];
      // Prices loaded → the real total renders (the mocked Balance hands 0).
      mockTokenPrices = { MIDEN: { price: 1, change24h: 0, percentageChange24h: 0 } };

      await renderExplore();

      expect(screen.getByTestId('explore-page')).toBeInTheDocument();
      expect(screen.getByTestId('connectivity-banner')).toBeInTheDocument();
      expect(screen.queryByTestId('home-arcade-banner')).not.toBeInTheDocument();
      expect(screen.getByTestId('balance-card')).toBeInTheDocument();
      // amount is `toLocalFormat(balance)` with no symbol (the card's unit says USD), and account
      // fields flow through.
      expect(screen.getByTestId('balance-amount')).toHaveTextContent('0');
      expect(screen.getByTestId('balance-amount')).not.toHaveTextContent('$');
      expect(screen.getByTestId('balance-account-id')).toHaveTextContent('mtst1account');
      expect(screen.getByTestId('balance-account-number')).toHaveTextContent('mtst1acc');
      expect(screen.getByTestId('home-prompts')).toHaveTextContent('mtst1account');

      const rows = screen.getAllByTestId('asset-row');
      expect(rows).toHaveLength(3);
      expect(rows[0]).toHaveAttribute('data-token', 'faucet-native');
      // No owned Miden Name: the card shows the address alone.
      expect(screen.getByTestId('balance-account-alias')).toHaveTextContent('none');
    });

    it('passes the owned Miden Name to the balance card as the account alias', async () => {
      mockOwnedMidenName = 'alice';
      await renderExplore();

      expect(screen.getByTestId('balance-account-alias')).toHaveTextContent('alice.miden');
      // The copy target stays the full address.
      expect(screen.getByTestId('balance-account-id')).toHaveTextContent('mtst1account');
    });

    it('puts the pending deposit row of the account under the Deposit and Withdraw tiles, above Assets', async () => {
      await renderExplore();

      const row = screen.getByTestId('pending-deposit-home-row');
      expect(row).toHaveTextContent('mtst1account');
      const tiles = screen.getByTestId('home-move-actions');
      const assets = screen.getByTestId('asset-list');
      expect(tiles.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING
      );
      expect(row.compareDocumentPosition(screen.getByTestId('home-prompts')) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING
      );
      expect(row.compareDocumentPosition(assets) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING
      );
    });

    it('places Red Packets and Rewards right below Deposit/Withdraw with uniform column spacing', async () => {
      mockRewardsUiEnabled = true;
      const prevRewards = useRewardsStore.getState();
      mockNetworkId = MIDEN_NETWORK_NAME.MAINNET;
      useRewardsStore.setState({ isHydrated: true });
      try {
        await renderExplore();

        const moveActions = screen.getByTestId('home-move-actions');
        const redPackets = screen.getByTestId('red-packets-home-strip');
        const rewards = screen.getByTestId('rewards-home-strip');
        const pendingDeposit = screen.getByTestId('pending-deposit-home-row');

        expect(moveActions).not.toHaveClass('pb-1.5');
        expect(moveActions.parentElement).not.toHaveClass('gap-2');
        expect(moveActions.parentElement).not.toContainElement(redPackets);
        expect(redPackets.compareDocumentPosition(rewards) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
          Node.DOCUMENT_POSITION_FOLLOWING
        );
        expect(rewards.compareDocumentPosition(pendingDeposit) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
          Node.DOCUMENT_POSITION_FOLLOWING
        );
      } finally {
        mockRewardsUiEnabled = false;
        mockNetworkId = undefined;
        useRewardsStore.setState({
          isHydrated: prevRewards.isHydrated,
          state: prevRewards.state,
          quests: prevRewards.quests
        });
      }
    });

    it("formats the balance card with the active locale's number symbols", async () => {
      mockNumberSymbols = { group: '.', decimal: ',' };
      mockPortfolioTotal = new BigNumber(1234.5);
      mockAllBalances = [makeToken('faucet-native', 'MIDEN', 'Miden')];
      mockTokenPrices = { MIDEN: { price: 1, change24h: 0, percentageChange24h: 0 } };

      await renderExplore();

      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^1\.234,50$/);
    });

    it('hands the faucet lifecycle only a live note list, never the cached fallback', async () => {
      // The hook serves last session's saved list first. A faucet baseline taken
      // from it would count any native note newer than that cache as this
      // request's mint arriving, so the funding list stays unloaded until live.
      mockClaimableNotes = [makeNote('note-1', 'faucet-native')];
      mockClaimableNotesAreCached = true;
      await renderExplore();
      expect(screen.getByTestId('home-prompts')).toHaveAttribute('data-funding-notes', 'unloaded');
      // The attention list is unaffected: the pending-notes card may show cached notes.
      expect(screen.getByTestId('home-prompts')).toHaveAttribute('data-note-count', '1');
    });

    it('hands the faucet lifecycle the live note list once it has landed', async () => {
      mockClaimableNotes = [makeNote('note-1', 'faucet-native')];
      mockClaimableNotesAreCached = false;
      await renderExplore();
      expect(screen.getByTestId('home-prompts')).toHaveAttribute('data-funding-notes', '1');
    });

    it('puts the balance card in its loading state until the first balance read completes (#844)', async () => {
      // Right after a recovery the store has no entry for the address yet, so
      // the hook hands back a zero placeholder with `isLoading: true`. The card
      // must show its skeleton, not a "$0.00" that reads as lost funds.
      mockAllBalances = [makeToken('faucet-native', 'MIDEN', 'Miden', 0)];
      mockTokenPrices = { MIDEN: { price: 1, change24h: 0, percentageChange24h: 0 } };
      mockBalancesLoading = true;

      await renderExplore();

      expect(screen.getByTestId('balance-card')).toHaveAttribute('data-state', 'loading');
    });

    it('returns the balance card to its default state once balances have loaded', async () => {
      mockAllBalances = [makeToken('faucet-native', 'MIDEN', 'Miden', 100)];
      mockTokenPrices = { MIDEN: { price: 1, change24h: 0, percentageChange24h: 0 } };
      mockBalancesLoading = false;

      await renderExplore();

      expect(screen.getByTestId('balance-card')).toHaveAttribute('data-state', 'default');
    });

    it('shows a loading row, not the zero placeholder, in Assets until the first balance read completes (#1123)', async () => {
      // The hook hands back a "0 MIDEN" placeholder while nothing has been read. Under a
      // loading card that row still said the imported wallet was empty.
      mockAllBalances = [makeToken('faucet-native', 'MIDEN', 'Miden', 0)];
      mockBalancesLoading = true;

      await renderExplore();

      expect(screen.getByTestId('asset-row-skeleton')).toBeInTheDocument();
      expect(screen.queryAllByTestId('asset-row')).toHaveLength(0);
      expect(screen.getByTestId('asset-list')).toHaveAttribute('aria-busy', 'true');
    });

    it('replaces the loading row with the asset rows once balances have loaded', async () => {
      mockAllBalances = [makeToken('faucet-native', 'MIDEN', 'Miden', 100)];
      mockBalancesLoading = false;

      await renderExplore();

      expect(screen.queryByTestId('asset-row-skeleton')).not.toBeInTheDocument();
      expect(screen.getAllByTestId('asset-row')).toHaveLength(1);
      expect(screen.getByTestId('asset-list')).toHaveAttribute('aria-busy', 'false');
    });

    it('shows the portfolio total as "—" when no prices have loaded, not a fabricated $1-based figure (gap 16)', async () => {
      mockAllBalances = [makeToken('faucet-native', 'MIDEN', 'Miden', 100)];
      mockTokenPrices = {}; // price feed unavailable / not yet loaded

      await renderExplore();

      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^—$/);
    });

    const cachedEth = (change24h: number): TokenPrices => ({
      ETH: {
        price: 2,
        observedAt: Date.now(),
        kind: 'market',
        change24h,
        percentageChange24h: change24h
      }
    });
    const scopeSnapshot = (rpcUrl = getEffectiveRpcUrl()) => {
      tagBalanceSnapshot(
        mockAllBalances,
        {
          network: getEffectiveNetworkName(),
          effectiveNetwork: getEffectiveNetworkName(),
          rpcUrl,
          accountNonce: '1',
          capturedAt: Date.now()
        },
        mockAccount.publicKey
      );
    };

    it('shows the cached total and movement when live prices have not loaded and the balance snapshot is in scope', async () => {
      mockRealBalance = true;
      mockCachedQuotes = cachedEth(0.5);
      mockAllBalances = [makeToken(TEST_TOKEN_IETH.faucetId, 'IETH', 'IETH', 7.25)];
      mockTokenPrices = {};
      mockBalancesLoading = true;

      const view = await renderExplore();

      expect(screen.getByTestId('balance-card')).toHaveAttribute('data-state', 'loading');
      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^—$/);

      mockBalancesLoading = false;
      view.rerender(<Explore />);
      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^—$/);
      expect(screen.getByTestId('balance-card')).toHaveAttribute('data-state', 'default');

      scopeSnapshot('https://other.example/rpc');
      view.rerender(<Explore />);
      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^—$/);
      expect(screen.getByTestId('balance-card')).toHaveAttribute('data-delta', 'none');

      scopeSnapshot();
      view.rerender(<Explore />);
      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^14\.50$/);
      expect(screen.getByTestId('balance-card')).toHaveAttribute('data-delta-absolute', '+$3.63');
      expect(screen.getByTestId('balance-card')).toHaveAttribute('data-delta-percentage', '+33.33%');
    });

    it('keeps the movement when a browser resume clears live quotes until refresh succeeds', async () => {
      mockRealBalance = true;
      mockCachedQuotes = cachedEth(-0.5);
      mockTokenPrices = mockCachedQuotes;
      mockAllBalances = [makeToken(TEST_TOKEN_IETH.faucetId, 'IETH', 'IETH', 8)];
      scopeSnapshot();

      const { rerender } = await renderExplore();
      const card = screen.getByTestId('balance-card');
      expect(card).toHaveAttribute('data-delta-absolute', '-$4.00');
      expect(card).toHaveAttribute('data-delta-percentage', '-20.00%');

      mockTokenPrices = {};
      rerender(<Explore />);
      expect(card).toHaveAttribute('data-delta-absolute', '-$4.00');
      expect(card).toHaveAttribute('data-delta-percentage', '-20.00%');

      mockTokenPrices = cachedEth(0.25);
      rerender(<Explore />);
      expect(card).toHaveAttribute('data-delta-absolute', '+$2.00');
      expect(card).toHaveAttribute('data-delta-percentage', '+14.29%');
    });

    it('keeps the cached total but waits for a pending holding before showing its movement', async () => {
      mockRealBalance = true;
      mockCachedQuotes = cachedEth(0.5);
      mockTokenPrices = {};
      mockAllBalances = [
        makeToken(TEST_TOKEN_IETH.faucetId, 'IETH', 'Ether', 8),
        makeToken(TEST_TOKEN_IBTC.faucetId, 'IBTC', 'Bitcoin', 1)
      ];
      scopeSnapshot();

      const { rerender } = await renderExplore();

      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^16\.00$/);
      expect(screen.getByTestId('balance-card')).toHaveAttribute('data-delta', 'none');

      mockTokenPrices = {
        ...mockCachedQuotes,
        BTC: { kind: 'market', price: 8, change24h: 0, percentageChange24h: 0, observedAt: Date.now() }
      };
      rerender(<Explore />);
      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^24\.00$/);
      expect(screen.getByTestId('balance-card')).toHaveAttribute('data-delta-absolute', '+$4.00');
      expect(screen.getByTestId('balance-card')).toHaveAttribute('data-delta-percentage', '+20.00%');
    });

    it('keeps a cache-only total as a dash until hidden tokens have loaded', async () => {
      let resolveHidden: (value: null) => void = () => {};
      mockReadStorage.mockImplementation((key: string) => {
        if (String(key).startsWith('hidden-tokens:')) return new Promise(resolve => (resolveHidden = resolve));
        return Promise.resolve(null);
      });
      mockRealBalance = true;
      mockCachedQuotes = cachedEth(0.5);
      mockAllBalances = [makeToken(TEST_TOKEN_IETH.faucetId, 'IETH', 'IETH', 7.25)];
      mockTokenPrices = {};
      scopeSnapshot();

      await renderExplore();
      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^—$/);
      expect(screen.getByTestId('balance-card')).toHaveAttribute('data-delta', 'none');

      await act(async () => {
        resolveHidden(null);
      });
      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^14\.50$/);
      expect(screen.getByTestId('balance-card')).toHaveAttribute('data-delta', 'passed');
    });

    it('keeps the dash when a cached quote still cannot value the holding', async () => {
      mockRealBalance = true;
      mockCachedQuotes = cachedEth(0);
      mockAllBalances = [
        {
          tokenId: TEST_TOKEN_IETH.faucetId,
          balance: 7.25,
          metadata: { symbol: 'IETH', name: 'IETH', scaleIsUnknown: true }
        }
      ];
      mockTokenPrices = {};
      scopeSnapshot();

      await renderExplore();

      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^—$/);
    });

    it('shows the cached total when the only live quote is stale and cannot price the holding', async () => {
      mockRealBalance = true;
      const now = Date.now();
      mockCachedQuotes = {
        ETH: {
          price: 2,
          observedAt: now,
          kind: 'market',
          change24h: Number.NaN,
          percentageChange24h: Number.NaN
        }
      };
      mockTokenPrices = {
        ETH: { price: 0, change24h: 1, percentageChange24h: 0, observedAt: now - 16 * 60_000, kind: 'market' }
      };
      mockAllBalances = [makeToken(TEST_TOKEN_IETH.faucetId, 'IETH', 'IETH', 7.25)];
      scopeSnapshot();

      await renderExplore();

      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^14\.50$/);
      expect(screen.getByTestId('balance-card')).toHaveAttribute('data-delta', 'none');
    });

    it('shows a cached total from a quote and a balance proof older than the spend windows', async () => {
      mockRealBalance = true;
      const hourAgo = Date.now() - 60 * 60_000;
      mockCachedQuotes = {
        ETH: { price: 2, observedAt: hourAgo, kind: 'market', change24h: Number.NaN, percentageChange24h: Number.NaN }
      };
      mockAllBalances = [makeToken(TEST_TOKEN_IETH.faucetId, 'IETH', 'IETH', 7.25)];
      mockTokenPrices = {};
      tagBalanceSnapshot(
        mockAllBalances,
        {
          network: getEffectiveNetworkName(),
          effectiveNetwork: getEffectiveNetworkName(),
          rpcUrl: getEffectiveRpcUrl(),
          accountNonce: '1',
          capturedAt: Date.now() - 2 * 60 * 60_000
        },
        mockAccount.publicKey
      );

      await renderExplore();

      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^14\.50$/);
      expect(screen.getByTestId('balance-card')).toHaveAttribute('data-delta', 'none');
    });

    it('keeps the dash once a cached quote is more than a day old', async () => {
      mockRealBalance = true;
      mockCachedQuotes = { ETH: { ...cachedEth(0).ETH!, observedAt: Date.now() - 25 * 60 * 60_000 } };
      mockAllBalances = [makeToken(TEST_TOKEN_IETH.faucetId, 'IETH', 'IETH', 7.25)];
      mockTokenPrices = {};
      scopeSnapshot();

      await renderExplore();

      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^\u2014$/);
    });

    it('shows the dash placeholder when the account holds tokens and none of them has a price', async () => {
      mockTokenPrices = { ETH: { price: 3000, change24h: 0, percentageChange24h: 0 } };
      mockPortfolioTotal = null;

      await renderExplore();

      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^\u2014$/);
    });

    // The installed 1.18.2 wallet: USDCx (fixed $1) beside a token no list prices (MICO on mainnet).
    const holdUsdcxAndUnlisted = () => {
      mockRealBalance = true;
      mockVerifiedPriceAssets.set(TEST_TOKEN_IUSDT.faucetId, 'USDCX');
      mockAllBalances = [
        makeToken('mtst1unlisted', 'MICO', 'Mico', 12.5),
        makeToken(TEST_TOKEN_IUSDT.faucetId, 'USDCX', 'USDCx', 7.25)
      ];
      mockTokenPrices = {};
    };

    it('shows the total before any price loads when a held token has no price asset to wait for', async () => {
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      holdUsdcxAndUnlisted();

      await renderExplore();

      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^7\.25$/);
    });

    it('keeps the dash while the bridge config that could still price that token is loading', async () => {
      holdUsdcxAndUnlisted();

      await renderExplore();

      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^\u2014$/);
    });

    // Gamecoin on mainnet: listed, but no exchange quotes it. A fresh document cannot know that until its own feed run.
    it('waits for a listed token until the feed rules it out, then waits again if the verdict is deleted', async () => {
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      mockRealBalance = true;
      mockVerifiedPriceAssets.set(TEST_TOKEN_IUSDT.faucetId, 'USDCX');
      mockVerifiedPriceAssets.set('mtst1gamecoin', 'GC');
      mockAllBalances = [
        makeToken('mtst1gamecoin', 'GC', 'Gamecoin', 40),
        makeToken(TEST_TOKEN_IUSDT.faucetId, 'USDCX', 'USDCx', 7.25)
      ];
      mockTokenPrices = {};
      const view = await renderExplore();
      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^\u2014$/);

      const network = getEffectiveNetworkName();
      await writeDisplayFeed(network, {}, ['GC']);
      try {
        view.rerender(<Explore />);
        expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^7\.25$/);

        mockReadStorage.mockResolvedValueOnce(null);
        await readDisplayFeed(network, Date.now(), '');
        view.rerender(<Explore />);
        expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^\u2014$/);
      } finally {
        _resetDisplayFeedForTest();
      }
    });

    it('shows an empty wallet as 0.00 before any price loads', async () => {
      mockRealBalance = true;
      mockAllBalances = [];
      mockTokenPrices = {};

      await renderExplore();

      expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^0\.00$/);
    });

    it('shows the total off mainnet before any price has loaded when no held token is one the feed lists', async () => {
      mockedHasUnquotedDefaultPrice.mockReturnValue(true);
      mockAllBalances = [makeToken('faucet-native', 'MIDEN', 'Miden', 100)];
      mockTokenPrices = {};
      mockPortfolioTotal = new BigNumber(100);

      try {
        await renderExplore();

        expect(screen.getByTestId('balance-amount')).toHaveTextContent('100');
        expect(screen.getByTestId('balance-amount')).not.toHaveTextContent('\u2014');
      } finally {
        mockedHasUnquotedDefaultPrice.mockReturnValue(false);
      }
    });

    // IETH is priced at ETH, which never takes the nominal rate: the total without it would be the
    // native token's alone, short by whatever the IETH is worth.
    it('shows the dash off mainnet before any price has loaded when a held token is one the feed lists', async () => {
      mockedHasUnquotedDefaultPrice.mockReturnValue(true);
      mockAllBalances = [
        makeToken('faucet-native', 'MIDEN', 'Miden', 100),
        makeToken(TEST_TOKEN_IETH.faucetId, 'IETH', 'IETH', 0.1)
      ];
      mockTokenPrices = {};
      mockPortfolioTotal = new BigNumber(100);

      try {
        await renderExplore();

        expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^\u2014$/);
      } finally {
        mockedHasUnquotedDefaultPrice.mockReturnValue(false);
      }
    });

    // Balance sums none of these, so the listed symbol they are priced at (ETH) has no part in the
    // total to wait for.
    describe('off mainnet before any price has loaded, a held IETH the total leaves out', () => {
      const renderBeforeAnyPrice = async () => {
        mockedHasUnquotedDefaultPrice.mockReturnValue(true);
        mockTokenPrices = {};
        mockPortfolioTotal = new BigNumber(100);
        await renderExplore();
      };

      afterEach(() => {
        mockedHasUnquotedDefaultPrice.mockReturnValue(false);
      });

      it('does not hold back the total when it is hidden', async () => {
        mockAllBalances = [
          makeToken('faucet-native', 'MIDEN', 'Miden', 100),
          makeToken(TEST_TOKEN_IETH.faucetId, 'IETH', 'IETH', 0.1)
        ];
        mockStoredHiddenTokens = [TEST_TOKEN_IETH.faucetId];

        await renderBeforeAnyPrice();

        expect(screen.getByTestId('hidden-assets-toggle')).toHaveTextContent('hiddenAssetsCount:1');
        expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^100.00$/);
      });

      it('does not hold back the total when its balance is zero', async () => {
        mockAllBalances = [
          makeToken('faucet-native', 'MIDEN', 'Miden', 100),
          makeToken(TEST_TOKEN_IETH.faucetId, 'IETH', 'IETH', 0)
        ];

        await renderBeforeAnyPrice();

        expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^100.00$/);
      });

      it('does not hold back the total when its scale is unknown', async () => {
        mockAllBalances = [
          makeToken('faucet-native', 'MIDEN', 'Miden', 100),
          {
            tokenId: TEST_TOKEN_IETH.faucetId,
            balance: 0.1,
            metadata: { symbol: 'IETH', name: 'IETH', scaleIsUnknown: true }
          }
        ];

        await renderBeforeAnyPrice();

        expect(screen.getByTestId('balance-amount')).toHaveTextContent(/^100.00$/);
      });
    });

    // The same rule as the "$-" total above, one row down: a change figure the app does not have is
    // not displayed. Home passed a hardcoded +0.00 / 0.00% before, so the card showed a fabricated
    // zero-change pill on every visit.
    it('passes no change figure until a real price-change source exists', async () => {
      await renderExplore();

      expect(screen.getByTestId('balance-card')).toHaveAttribute('data-delta', 'none');
    });

    it('keeps the native asset first and orders the remaining assets by descending fiat value', async () => {
      mockAllBalances = [
        makeToken('faucet-native', 'MIDEN', 'Miden', 100),
        makeToken(MIDEN_AGGLAYER_FAUCET_ID, 'ETH', 'Ethereum', 1),
        makeToken(TEST_TOKEN_IBTC.faucetId, 'BTC', 'Bitcoin', 2)
      ];
      mockTokenPrices = {
        MIDEN: { price: 1, change24h: 0, percentageChange24h: 0 },
        ETH: { price: 50, change24h: 0, percentageChange24h: 0 },
        BTC: { price: 100, change24h: 0, percentageChange24h: 0 }
      };

      await renderExplore();

      const tokens = screen.getAllByTestId('asset-row').map(row => row.getAttribute('data-token'));
      expect(tokens).toEqual(['faucet-native', TEST_TOKEN_IBTC.faucetId, MIDEN_AGGLAYER_FAUCET_ID]);
    });

    it('orders by the price-symbol value, IETH at ETH, and puts tokens with no price after every priced one', async () => {
      mockAllBalances = [
        makeToken('faucet-native', 'MIDEN', 'Miden', 100),
        makeToken('t-other', 'OTH', 'Other', 1000),
        makeToken(MIDEN_AGGLAYER_FAUCET_ID, 'ETH', 'Ethereum', 1),
        makeToken(TEST_TOKEN_IETH.faucetId, 'IETH', 'IETH', 0.1)
      ];
      mockTokenPrices = { ETH: { price: 3000, change24h: 0, percentageChange24h: 0 } };

      await renderExplore();

      // ETH 1 * 3000 = 3000, IETH 0.1 * 3000 (its ETH quote) = 300, OTH has no quote at all.
      const tokens = screen.getAllByTestId('asset-row').map(row => row.getAttribute('data-token'));
      expect(tokens).toEqual(['faucet-native', MIDEN_AGGLAYER_FAUCET_ID, TEST_TOKEN_IETH.faucetId, 't-other']);
    });

    it('ranks a token whose scale is unknown as worth nothing, even when its symbol is quoted', async () => {
      mockAllBalances = [
        makeToken('faucet-native', 'MIDEN', 'Miden', 100),
        makeToken(MIDEN_AGGLAYER_FAUCET_ID, 'ETH', 'Ethereum', 1),
        // The placeholder's guessed decimals make this balance meaningless; at the ETH quote it
        // would outrank everything by a factor of a million.
        {
          tokenId: TEST_TOKEN_IETH.faucetId,
          balance: 1_000_000,
          metadata: { symbol: 'ETH', name: 'Unknown', scaleIsUnknown: true }
        }
      ];
      mockTokenPrices = { ETH: { price: 3000, change24h: 0, percentageChange24h: 0 } };

      await renderExplore();

      const tokens = screen.getAllByTestId('asset-row').map(row => row.getAttribute('data-token'));
      expect(tokens).toEqual(['faucet-native', MIDEN_AGGLAYER_FAUCET_ID, TEST_TOKEN_IETH.faucetId]);
    });

    it('renders with no asset rows when balances are undefined (destructuring default)', async () => {
      mockAllBalances = undefined;

      await renderExplore();

      expect(screen.getByTestId('explore-page')).toBeInTheDocument();
      expect(screen.queryAllByTestId('asset-row')).toHaveLength(0);
    });

    it('passes the existing claimable notes and token prices to home prompts', async () => {
      mockClaimableNotes = [makeNote('note-1', 'faucet-native')];
      mockTokenPrices = { MIDEN: { price: 2 } };

      await renderExplore();

      expect(screen.getByTestId('home-prompts')).toHaveAttribute('data-note-count', '1');
      expect(screen.getByTestId('home-prompts')).toHaveAttribute('data-price-symbols', 'MIDEN');
    });

    it('keeps notes the page itself auto-consumes out of home prompts (#811)', async () => {
      mockAutoConsume = true;
      mockClaimableNotes = [
        makeNote('auto', 'faucet-native'),
        makeNote('manual', 'other-faucet'),
        makeNote('manual-swap', 'faucet-native', false, { autoConsume: false })
      ];

      await renderExplore();

      expect(screen.getByTestId('home-prompts')).toHaveAttribute('data-note-count', '2');
    });

    it('keeps a native note worth too little to auto-consume on home prompts', async () => {
      mockAutoConsume = true;
      mockBaseFee = 10;
      // One render must drop the note a consume already covers and keep the dust note: a raw list would count three.
      mockClaimableNotes = [
        { ...makeNote('dust', 'faucet-native'), amount: '1' },
        { ...makeNote('claiming', 'faucet-native', true), amount: '1000000' },
        makeNote('manual', 'other-faucet')
      ];

      await renderExplore();

      expect(screen.getByTestId('home-prompts')).toHaveAttribute('data-note-count', '2');
    });
  });

  describe('hex-address redirect', () => {
    it('returns null and navigates to /reset-required when the address is hex', async () => {
      mockAccount = { publicKey: '0xdeadbeef' };
      mockAllBalances = [makeToken('t1', 'AAA')];

      const { container } = await renderExplore();

      // Component early-returns null: no page shell rendered.
      expect(container).toBeEmptyDOMElement();
      expect(screen.queryByTestId('explore-page')).toBeNull();
      expect(mockNavigate).toHaveBeenCalledWith('/reset-required');
    });

    it('does not navigate for a non-hex (bech32) address', async () => {
      mockAccount = { publicKey: 'mtst1account' };

      await renderExplore();

      expect(mockNavigate).not.toHaveBeenCalledWith('/reset-required');
      expect(screen.getByTestId('explore-page')).toBeInTheDocument();
    });
  });

  describe('asset list', () => {
    beforeEach(() => {
      mockAllBalances = [
        makeToken('faucet-native', 'MIDEN', 'Miden'),
        makeToken('t-btc', 'BTC', 'Bitcoin'),
        makeToken('t-eth', 'ETH')
      ];
    });

    it('lists every token under the Assets heading with no search box', async () => {
      await renderExplore();
      expect(screen.getAllByTestId('asset-row')).toHaveLength(3);
      expect(screen.queryByTestId('search-input')).toBeNull();
    });
  });

  describe('hidden assets', () => {
    const KEY = 'hidden-tokens:v1:testnet:mtst1account';
    const rowsIn = (testId: string) =>
      within(screen.getByTestId(testId))
        .getAllByTestId('asset-row')
        .map(row => row.getAttribute('data-token'));
    // Opens the section only if it is closed, so no case but the first depends on the default.
    const openSection = async () => {
      const toggle = screen.getByTestId('hidden-assets-toggle');
      if (toggle.getAttribute('aria-expanded') === 'true') return;
      await act(async () => {
        fireEvent.click(toggle);
      });
    };
    const unhideSpam = async () => {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'unhideTokenLabel:Free Airdrop' }));
      });
    };

    beforeEach(() => {
      mockAllBalances = [
        makeToken('faucet-native', 'MIDEN', 'Miden'),
        makeToken('t-btc', 'BTC', 'Bitcoin'),
        makeToken('t-spam', 'SPAM', 'Free Airdrop')
      ];
    });

    it('moves a hidden token out of the asset list into a Hidden assets section, collapsed, with its count', async () => {
      mockStoredHiddenTokens = ['t-spam'];
      await renderExplore();

      expect(mockReadStorage).toHaveBeenCalledWith(KEY);
      expect(rowsIn('asset-list')).toEqual(['faucet-native', 't-btc']);
      const toggle = screen.getByTestId('hidden-assets-toggle');
      expect(toggle).toHaveTextContent('hiddenAssetsCount:1');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByTestId('hidden-asset-list')).toBeNull();
    });

    it('names a hidden bridge faucet by the testnet label on its Unhide button', async () => {
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      mockAllBalances = [makeToken('faucet-native', 'MIDEN', 'Miden'), makeToken(MIDEN_USDC_FAUCET, 'USDC', 'USDC')];
      mockStoredHiddenTokens = [MIDEN_USDC_FAUCET];
      await renderExplore();
      await openSection();

      expect(screen.getByRole('button', { name: 'unhideTokenLabel:Test Epoch USDC' })).toBeInTheDocument();
    });

    it('opens the section to list each hidden token without a sparkline, and opens its page from the row', async () => {
      mockStoredHiddenTokens = ['t-spam'];
      await renderExplore();
      await openSection();

      const toggle = screen.getByTestId('hidden-assets-toggle');
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      const region = screen.getByRole('region', { name: 'hiddenAssets' });
      expect(toggle).toHaveAttribute('aria-controls', region.id);
      expect(rowsIn('hidden-asset-list')).toEqual(['t-spam']);
      const hiddenRow = within(screen.getByTestId('hidden-asset-list')).getByTestId('asset-row');
      expect(hiddenRow).toHaveAttribute('data-sparkline', 'off');
      expect(within(screen.getByTestId('asset-list')).getAllByTestId('asset-row')[0]).toHaveAttribute(
        'data-sparkline',
        'on'
      );

      await act(async () => {
        fireEvent.click(hiddenRow);
      });
      expect(mockNavigate).toHaveBeenCalledWith('/token-detail/t-spam');
    });

    it('puts a token back in the asset list when it is unhidden, and drops the empty section', async () => {
      mockStoredHiddenTokens = ['t-spam'];
      await renderExplore();
      await openSection();

      await unhideSpam();

      await waitFor(() => expect(rowsIn('asset-list')).toEqual(['faucet-native', 't-btc', 't-spam']));
      expect(mockWriteStorage).toHaveBeenLastCalledWith(KEY, []);
      expect(screen.queryByTestId('hidden-assets')).toBeNull();
    });

    it('keeps a token hidden and says so when unhiding it cannot be saved, until a later Unhide succeeds', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        // A second hidden token keeps the section, and so its error line, on the page after the retry.
        mockStoredHiddenTokens = ['t-spam', 't-junk'];
        mockAllBalances = [...mockAllBalances, makeToken('t-junk', 'JUNK', 'Junk Token')];
        mockWriteStorage.mockRejectedValueOnce(new Error('Storage unavailable'));
        await renderExplore();
        await openSection();

        await unhideSpam();

        expect(await screen.findByTestId('hidden-assets-error')).toHaveTextContent('hiddenTokensError');
        expect(rowsIn('hidden-asset-list')).toEqual(['t-spam', 't-junk']);
        expect(rowsIn('asset-list')).toEqual(['faucet-native', 't-btc']);

        await unhideSpam();

        await waitFor(() => expect(rowsIn('asset-list')).toEqual(['faucet-native', 't-btc', 't-spam']));
        expect(screen.getByTestId('hidden-assets-toggle')).toHaveAttribute('aria-expanded', 'true');
        expect(rowsIn('hidden-asset-list')).toEqual(['t-junk']);
        expect(screen.queryByTestId('hidden-assets-error')).toBeNull();
      } finally {
        warn.mockRestore();
      }
    });

    it('keeps the section open with its error when an Unhide that emptied it fails after the empty state rendered', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const write = deferred<void>();
      try {
        mockStoredHiddenTokens = ['t-spam'];
        await renderExplore();
        await openSection();
        mockWriteStorage.mockImplementationOnce(() => write.promise);

        await unhideSpam();
        // The optimistic empty state has committed while the write is still held.
        await waitFor(() => expect(screen.queryByTestId('hidden-assets')).toBeNull());

        await act(async () => {
          write.reject(new Error('Storage unavailable'));
        });

        expect(await screen.findByTestId('hidden-assets-error')).toHaveTextContent('hiddenTokensError');
        expect(screen.getByTestId('hidden-assets-toggle')).toHaveAttribute('aria-expanded', 'true');
        expect(rowsIn('hidden-asset-list')).toEqual(['t-spam']);
        expect(rowsIn('asset-list')).toEqual(['faucet-native', 't-btc']);
      } finally {
        mockWriteStorage.mockReset();
        warn.mockRestore();
      }
    });

    it('never filters the native token, even when the stored set holds its id', async () => {
      mockStoredHiddenTokens = ['faucet-native', 't-spam'];
      await renderExplore();

      expect(rowsIn('asset-list')).toEqual(['faucet-native', 't-btc']);
      expect(screen.getByTestId('hidden-assets-toggle')).toHaveTextContent('hiddenAssetsCount:1');
    });

    it('counts only hidden tokens the account holds', async () => {
      mockStoredHiddenTokens = ['t-spam', 't-gone'];
      await renderExplore();

      expect(rowsIn('asset-list')).toEqual(['faucet-native', 't-btc']);
      expect(screen.getByTestId('hidden-assets-toggle')).toHaveTextContent('hiddenAssetsCount:1');
    });

    it('shows no Hidden assets section when no held token is hidden', async () => {
      mockStoredHiddenTokens = ['t-gone'];
      await renderExplore();

      expect(rowsIn('asset-list')).toEqual(['faucet-native', 't-btc', 't-spam']);
      expect(screen.queryByTestId('hidden-assets')).toBeNull();
    });

    it("still hands HomePrompts every balance and a hidden token's incoming transfer", async () => {
      mockStoredHiddenTokens = ['t-spam'];
      mockClaimableNotes = [makeNote('note-spam', 't-spam')];
      await renderExplore();

      const prompts = screen.getByTestId('home-prompts');
      expect(prompts).toHaveAttribute('data-balance-count', '3');
      expect(prompts).toHaveAttribute('data-note-count', '1');
    });

    it("reads the new account's set when the account changes", async () => {
      mockReadStorage.mockImplementation((key: string) => Promise.resolve(key === KEY ? ['t-spam'] : null));
      const { rerender } = await renderExplore();
      expect(rowsIn('asset-list')).toEqual(['faucet-native', 't-btc']);

      mockAccount = { publicKey: 'mtst1other' };
      await act(async () => {
        rerender(<Explore />);
      });

      await waitFor(() => expect(rowsIn('asset-list')).toEqual(['faucet-native', 't-btc', 't-spam']));
      expect(mockReadStorage).toHaveBeenCalledWith('hidden-tokens:v1:testnet:mtst1other');
      expect(screen.queryByTestId('hidden-assets')).toBeNull();
    });

    it('shows no Hidden assets section while balances load', async () => {
      mockStoredHiddenTokens = ['t-spam'];
      mockBalancesLoading = true;
      await renderExplore();

      expect(screen.getByTestId('asset-row-skeleton')).toBeInTheDocument();
      expect(screen.queryByTestId('hidden-assets')).toBeNull();
    });

    it('closes again on a second toggle, taking the list away, and calls hapticLight on each tap', async () => {
      mockStoredHiddenTokens = ['t-spam'];
      await renderExplore();
      const toggle = screen.getByTestId('hidden-assets-toggle');

      await act(async () => {
        fireEvent.click(toggle);
      });
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(mockHapticLight).toHaveBeenCalledTimes(1);

      await act(async () => {
        fireEvent.click(toggle);
      });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      // The reveal preset plays an exit animation, so the list leaves the DOM a tick later.
      await waitFor(() => expect(screen.queryByTestId('hidden-asset-list')).toBeNull());
      expect(mockHapticLight).toHaveBeenCalledTimes(2);
    });

    // Both accounts' sets are read before the switch that matters, so no empty render can reset the section: only
    // the key on HiddenAssets does.
    const switchTo = async (rerender: (ui: React.ReactElement) => void, publicKey: string) => {
      mockAccount = { publicKey };
      await act(async () => {
        rerender(<Explore />);
      });
      await screen.findByTestId('hidden-assets-toggle');
    };

    it('closes the disclosure on an account switch, even if it was left open', async () => {
      mockStoredHiddenTokens = ['t-spam'];
      const { rerender } = await renderExplore();
      const first = mockAccount.publicKey;
      await switchTo(rerender, 'mtst1other');
      await switchTo(rerender, first);
      await openSection();
      expect(screen.getByTestId('hidden-assets-toggle')).toHaveAttribute('aria-expanded', 'true');

      await switchTo(rerender, 'mtst1other');

      expect(screen.getByTestId('hidden-assets-toggle')).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByTestId('hidden-asset-list')).toBeNull();
    });

    it("carries no Unhide error to another account's section", async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        mockStoredHiddenTokens = ['t-spam'];
        const { rerender } = await renderExplore();
        const first = mockAccount.publicKey;
        await switchTo(rerender, 'mtst1other');
        await openSection();
        mockWriteStorage.mockRejectedValueOnce(new Error('Storage unavailable'));
        await unhideSpam();
        expect(await screen.findByTestId('hidden-assets-error')).toBeInTheDocument();

        await switchTo(rerender, first);
        expect(screen.getByTestId('hidden-assets-toggle')).toHaveAttribute('aria-expanded', 'false');
        // The error line renders only while the section is open, so the check for a stale one is made open.
        await openSection();
        expect(screen.getByTestId('hidden-assets-toggle')).toHaveAttribute('aria-expanded', 'true');
        expect(screen.queryByTestId('hidden-assets-error')).toBeNull();
        expect(rowsIn('hidden-asset-list')).toEqual(['t-spam']);
      } finally {
        warn.mockRestore();
      }
    });

    it('moves focus to the remaining Unhide action, then to the asset list once the section empties', async () => {
      mockStoredHiddenTokens = ['t-spam', 't-junk'];
      mockAllBalances = [
        makeToken('faucet-native', 'MIDEN', 'Miden'),
        makeToken('t-btc', 'BTC', 'Bitcoin'),
        makeToken('t-spam', 'SPAM', 'Free Airdrop'),
        makeToken('t-junk', 'JUNK', 'Junk Token')
      ];
      await renderExplore();
      await openSection();
      const junkUnhide = screen.getByRole('button', { name: 'unhideTokenLabel:Junk Token' });

      // A plain click runs in RTL's synchronous act, so the save has not landed yet: focus moves at click time.
      fireEvent.click(screen.getByRole('button', { name: 'unhideTokenLabel:Free Airdrop' }));
      expect(rowsIn('hidden-asset-list')).toEqual(['t-spam', 't-junk']);
      expect(document.activeElement).toBe(junkUnhide);
      await waitFor(() => expect(rowsIn('hidden-asset-list')).toEqual(['t-junk']));
      expect(document.activeElement).toBe(junkUnhide);

      fireEvent.click(junkUnhide);
      expect(document.activeElement).toBe(screen.getByTestId('asset-list'));
      await waitFor(() => expect(screen.queryByTestId('hidden-assets')).toBeNull());
      expect(document.activeElement).toBe(screen.getByTestId('asset-list'));
      // Named by the Assets heading above it, so a screen reader announces where focus landed.
      expect(document.activeElement).toBe(screen.getByRole('group', { name: 'assets' }));
    });

    describe('with two hidden rows', () => {
      const spamUnhide = () => screen.getByRole('button', { name: 'unhideTokenLabel:Free Airdrop' });
      const junkUnhide = () => screen.getByRole('button', { name: 'unhideTokenLabel:Junk Token' });
      const writesToKey = () => mockWriteStorage.mock.calls.filter(([key]) => key === KEY).length;

      beforeEach(() => {
        mockStoredHiddenTokens = ['t-spam', 't-junk'];
        mockAllBalances = [...mockAllBalances, makeToken('t-junk', 'JUNK', 'Junk Token')];
      });

      it('hands focus to the asset list when the last two rows are unhidden before the first save lands', async () => {
        await renderExplore();
        await openSection();

        // Back to back: the first save's optimistic entry has not landed, so both rows are still listed.
        fireEvent.click(spamUnhide());
        fireEvent.click(junkUnhide());

        expect(document.activeElement).toBe(screen.getByTestId('asset-list'));
        await waitFor(() => expect(screen.queryByTestId('hidden-assets')).toBeNull());
        expect(document.activeElement).toBe(screen.getByTestId('asset-list'));
      });

      it("saves once when one row's Unhide is tapped twice", async () => {
        await renderExplore();
        await openSection();

        fireEvent.click(spamUnhide());
        fireEvent.click(spamUnhide());

        await waitFor(() => expect(rowsIn('hidden-asset-list')).toEqual(['t-junk']));
        expect(writesToKey()).toBe(1);
        expect(screen.getByTestId('hidden-assets-toggle')).toHaveAttribute('aria-expanded', 'true');
        expect(screen.queryByTestId('hidden-assets-error')).toBeNull();
      });

      it('lets a token unhidden and hidden again be unhidden again', async () => {
        await renderExplore();
        await openSection();
        await unhideSpam();
        await waitFor(() => expect(rowsIn('hidden-asset-list')).toEqual(['t-junk']));

        const outside = renderHook(() => useHiddenTokens('mtst1account'));
        await waitFor(() => expect(outside.result.current.loaded).toBe(true));
        await act(async () => {
          await outside.result.current.hide('t-spam');
        });
        outside.unmount();
        await waitFor(() => expect(rowsIn('hidden-asset-list')).toContain('t-spam'));

        await unhideSpam();

        await waitFor(() => expect(rowsIn('asset-list')).toContain('t-spam'));
        expect(writesToKey()).toBe(3);
      });
    });

    it('starts collapsed after the section empties, once a later hide fills it again', async () => {
      mockStoredHiddenTokens = ['t-spam'];
      await renderExplore();
      await openSection();
      expect(screen.getByTestId('hidden-assets-toggle')).toHaveAttribute('aria-expanded', 'true');

      await unhideSpam();
      await waitFor(() => expect(screen.queryByTestId('hidden-assets')).toBeNull());

      // A hide from outside this page (the same module-level store) fills the section back up.
      const outside = renderHook(() => useHiddenTokens('mtst1account'));
      await waitFor(() => expect(outside.result.current.loaded).toBe(true));
      await act(async () => {
        await outside.result.current.hide('t-btc');
      });
      outside.unmount();

      const toggle = await screen.findByTestId('hidden-assets-toggle');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
    });

    it("drops a failed Unhide's error when the section empties, so a later refill opens without it", async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        mockStoredHiddenTokens = ['t-spam'];
        await renderExplore();
        await openSection();
        mockWriteStorage.mockRejectedValueOnce(new Error('Storage unavailable'));
        await unhideSpam();
        expect(await screen.findByTestId('hidden-assets-error')).toBeInTheDocument();
        expect(rowsIn('hidden-asset-list')).toEqual(['t-spam']);

        // Another page empties the section, with no Unhide of this one's pending, then a hide refills it.
        const outside = renderHook(() => useHiddenTokens('mtst1account'));
        await waitFor(() => expect(outside.result.current.loaded).toBe(true));
        await act(async () => {
          await outside.result.current.unhide('t-spam');
        });
        await waitFor(() => expect(screen.queryByTestId('hidden-assets')).toBeNull());
        await act(async () => {
          await outside.result.current.hide('t-btc');
        });
        outside.unmount();

        expect(await screen.findByTestId('hidden-assets-toggle')).toHaveAttribute('aria-expanded', 'false');
        await openSection();
        expect(screen.getByTestId('hidden-assets-toggle')).toHaveAttribute('aria-expanded', 'true');
        expect(rowsIn('hidden-asset-list')).toEqual(['t-btc']);
        expect(screen.queryByTestId('hidden-assets-error')).toBeNull();
      } finally {
        warn.mockRestore();
      }
    });

    it('still collapses when another page empties the section', async () => {
      mockStoredHiddenTokens = ['t-spam'];
      await renderExplore();
      await openSection();

      const outside = renderHook(() => useHiddenTokens('mtst1account'));
      await waitFor(() => expect(outside.result.current.loaded).toBe(true));
      await act(async () => {
        await outside.result.current.unhide('t-spam');
      });
      await waitFor(() => expect(screen.queryByTestId('hidden-assets')).toBeNull());
      await act(async () => {
        await outside.result.current.hide('t-spam');
      });
      outside.unmount();

      const toggle = await screen.findByTestId('hidden-assets-toggle');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByTestId('hidden-asset-list')).toBeNull();
    });
  });

  describe('HomeOverview interactions', () => {
    beforeEach(() => {
      mockAllBalances = [makeToken('t-abc', 'ABC', 'Alpha')];
    });

    it('opens and closes the accounts drawer via BalanceCard onMore', async () => {
      await renderExplore();

      expect(screen.queryByTestId('accounts-drawer')).toBeNull();

      await act(async () => {
        fireEvent.click(screen.getByTestId('balance-more'));
      });
      expect(screen.getByTestId('accounts-drawer')).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByTestId('drawer-close'));
      });
      expect(screen.queryByTestId('accounts-drawer')).toBeNull();
    });

    it('navigates to the token detail page when an asset row is clicked', async () => {
      await renderExplore();

      await act(async () => {
        fireEvent.click(screen.getByTestId('asset-row'));
      });

      expect(mockNavigate).toHaveBeenCalledWith('/token-detail/t-abc');
    });
  });

  describe('pull to refresh', () => {
    it('refreshes balances and claimable notes after a downward pull from the top', async () => {
      await renderExplore();
      const scroller = screen.getByTestId('explore-scroll-container');

      fireEvent.touchStart(scroller, { touches: [{ clientX: 50, clientY: 0 }] });
      fireEvent.touchMove(scroller, { touches: [{ clientX: 50, clientY: 180 }] });

      expect(screen.getByTestId('pull-to-refresh-indicator').firstChild).toHaveClass('rotate-180');

      fireEvent.touchEnd(scroller, { changedTouches: [{ clientX: 50, clientY: 180 }] });

      await waitFor(() => {
        expect(mockMutateBalances).toHaveBeenCalledTimes(1);
        expect(mockMutateClaimableNotes).toHaveBeenCalledTimes(1);
      });
    });

    it('does not refresh for a short pull', async () => {
      await renderExplore();
      const scroller = screen.getByTestId('explore-scroll-container');

      fireEvent.touchStart(scroller, { touches: [{ clientX: 50, clientY: 0 }] });
      fireEvent.touchMove(scroller, { touches: [{ clientX: 50, clientY: 60 }] });
      fireEvent.touchEnd(scroller, { changedTouches: [{ clientX: 50, clientY: 60 }] });

      expect(mockMutateBalances).not.toHaveBeenCalled();
      expect(mockMutateClaimableNotes).not.toHaveBeenCalled();
    });

    it('does not activate pull to refresh in dark mode', async () => {
      document.documentElement.classList.add('dark');
      await renderExplore();
      const scroller = screen.getByTestId('explore-scroll-container');

      fireEvent.touchStart(scroller, { touches: [{ clientX: 50, clientY: 0 }] });
      fireEvent.touchMove(scroller, { touches: [{ clientX: 50, clientY: 180 }] });
      fireEvent.touchEnd(scroller, { changedTouches: [{ clientX: 50, clientY: 180 }] });

      expect(mockMutateBalances).not.toHaveBeenCalled();
      expect(mockMutateClaimableNotes).not.toHaveBeenCalled();
    });

    it('is disabled outside the mobile app', async () => {
      mockPlatform.isMobile = false;
      await renderExplore();
      const scroller = screen.getByTestId('explore-scroll-container');

      expect(screen.queryByTestId('pull-to-refresh-indicator')).not.toBeInTheDocument();

      fireEvent.touchStart(scroller, { touches: [{ clientX: 50, clientY: 0 }] });
      fireEvent.touchMove(scroller, { touches: [{ clientX: 50, clientY: 180 }] });
      fireEvent.touchEnd(scroller, { changedTouches: [{ clientX: 50, clientY: 180 }] });

      expect(mockMutateBalances).not.toHaveBeenCalled();
      expect(mockMutateClaimableNotes).not.toHaveBeenCalled();
    });
  });

  describe('auto-consume of claimable notes', () => {
    it('does nothing when auto-consume is disabled', async () => {
      mockAutoConsume = false;
      mockClaimableNotes = [makeNote('n1', 'faucet-native')];

      await renderExplore();

      expect(mockInitiateConsumeTransaction).not.toHaveBeenCalled();
      expect(mockRequestSWTransactionProcessing).not.toHaveBeenCalled();
      expect(mockStartBackgroundTransactionProcessing).not.toHaveBeenCalled();
    });

    it('does nothing when auto-consume is enabled but there are no claimable notes', async () => {
      mockAutoConsume = true;
      mockClaimableNotes = undefined; // hits the `!claimableNotes` guard in the memo

      await renderExplore();

      expect(mockInitiateConsumeTransaction).not.toHaveBeenCalled();
    });

    it('does nothing when notes exist but none match the faucet id', async () => {
      mockAutoConsume = true;
      mockClaimableNotes = [makeNote('n1', 'other-faucet')];

      await renderExplore();

      expect(mockInitiateConsumeTransaction).not.toHaveBeenCalled();
    });

    it('leaves the native notes of a rotation-pending account to its rotation gate (#805)', async () => {
      mockAutoConsume = true;
      mockAccount = { publicKey: 'mtst1account', requiresHotKeyRotation: true };
      mockClaimableNotes = [makeNote('n1', 'faucet-native')];

      await renderExplore();

      expect(mockInitiateConsumeTransaction).not.toHaveBeenCalled();
      expect(mockRequestSWTransactionProcessing).not.toHaveBeenCalled();
      expect(mockStartBackgroundTransactionProcessing).not.toHaveBeenCalled();
    });

    it('never auto-consumes a native note that only the cached list has shown', async () => {
      mockAutoConsume = true;
      mockClaimableNotes = [{ ...makeNote('cached', 'faucet-native'), fromCache: true }];

      await renderExplore();

      expect(mockInitiateConsumeTransaction).not.toHaveBeenCalled();
      expect(mockRequestSWTransactionProcessing).not.toHaveBeenCalled();
      expect(mockStartBackgroundTransactionProcessing).not.toHaveBeenCalled();
    });

    it('auto-claims nothing on Home while the fee is unknown', async () => {
      mockAutoConsume = true;
      mockBaseFee = 0;
      mockFloorFee = null;
      mockClaimableNotes = [makeNote('n1', 'faucet-native'), makeNote('n2', 'faucet-native')];

      await renderExplore();

      expect(mockInitiateConsumeNotesTransaction).not.toHaveBeenCalled();
      expect(mockInitiateConsumeTransaction).not.toHaveBeenCalled();
      expect(mockRequestSWTransactionProcessing).not.toHaveBeenCalled();
      expect(mockStartBackgroundTransactionProcessing).not.toHaveBeenCalled();
    });

    it('leaves native swap notes to the swap settlement path', async () => {
      mockAutoConsume = true;
      mockClaimableNotes = [makeNote('swap-note', 'faucet-native', false, { autoConsume: false })];

      await renderExplore();

      expect(mockInitiateConsumeTransaction).not.toHaveBeenCalled();
      expect(mockRequestSWTransactionProcessing).not.toHaveBeenCalled();
      expect(mockStartBackgroundTransactionProcessing).not.toHaveBeenCalled();
    });

    it('fee identity: auto-consumes A while legacy B remains manual and sorts first', async () => {
      mockLegacyFeeIdentity = 'legacy-B';
      mockAutoConsume = true;
      mockBaseFee = 7;
      mockPlatform.isExtension = true;
      mockClaimableNotes = [
        { ...makeNote('actual-note', 'faucet-native'), amount: '1000000' },
        { ...makeNote('legacy-note', 'legacy-B'), amount: '1000000' }
      ];
      mockAllBalances = [makeToken('faucet-native', 'USDCX'), makeToken('legacy-B', 'LEGACY')];
      await renderExplore();
      expect(mockInitiateConsumeTransaction).toHaveBeenCalledWith(
        'mtst1account',
        expect.objectContaining({ id: 'actual-note' }),
        expect.any(Boolean),
        false,
        'auto_consume',
        expect.any(Function),
        7
      );
      expect(mockInitiateConsumeTransaction).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('home-prompts')).toHaveAttribute('data-note-count', '1');
      expect(screen.getAllByTestId('asset-row')[0]).toHaveAttribute('data-token', 'legacy-B');
    });

    it('consumes matching, not-yet-claiming notes and dispatches via the SW on extension', async () => {
      mockAutoConsume = true;
      mockDelegateProof = true;
      mockPlatform.isExtension = true;
      mockClaimableNotes = [
        makeNote('n1', 'faucet-native', false), // consumed
        makeNote('n2', 'faucet-native', true), // already claiming -> skipped
        makeNote('n3', 'other-faucet', false) // wrong faucet -> filtered out
      ];

      await renderExplore();

      expect(mockInitiateConsumeTransaction).toHaveBeenCalledTimes(1);
      expect(mockInitiateConsumeTransaction).toHaveBeenCalledWith(
        'mtst1account',
        expect.objectContaining({ id: 'n1' }),
        true, // isDelegatedProvingEnabled
        false,
        'auto_consume',
        expect.any(Function),
        0
      );
      expect(mockMutateClaimableNotes).toHaveBeenCalled();
      expect(mockRequestSWTransactionProcessing).toHaveBeenCalledTimes(1);
      expect(mockStartBackgroundTransactionProcessing).not.toHaveBeenCalled();
    });

    it('clears the stale note-received notification once auto-consume takes over (#459)', async () => {
      mockAutoConsume = true;
      mockDelegateProof = false;
      mockPlatform.isExtension = false;
      mockClaimableNotes = [makeNote('n1', 'faucet-native', false)];

      await renderExplore();

      expect(mockInitiateConsumeTransaction).toHaveBeenCalledTimes(1);
      // The "click to claim" notification is obsolete once the wallet auto-claims
      // the note — dismiss it so it doesn't linger and open to "nothing to claim".
      expect(mockClearNoteReceivedNotification).toHaveBeenCalled();
    });

    it('does not clear the note notification when there is nothing to auto-consume', async () => {
      mockAutoConsume = true;
      mockClaimableNotes = [];

      await renderExplore();

      expect(mockInitiateConsumeTransaction).not.toHaveBeenCalled();
      expect(mockClearNoteReceivedNotification).not.toHaveBeenCalled();
    });

    it('dispatches background processing (with signer + provider) when not an extension', async () => {
      mockAutoConsume = true;
      mockDelegateProof = false;
      mockPlatform.isExtension = false;
      mockClaimableNotes = [makeNote('n1', 'faucet-native', false)];

      await renderExplore();

      expect(mockInitiateConsumeTransaction).toHaveBeenCalledTimes(1);
      expect(mockInitiateConsumeTransaction).toHaveBeenCalledWith(
        'mtst1account',
        expect.objectContaining({ id: 'n1' }),
        false,
        false,
        'auto_consume',
        expect.any(Function),
        0
      );
      expect(mockRequestSWTransactionProcessing).not.toHaveBeenCalled();
      expect(mockStartBackgroundTransactionProcessing).toHaveBeenCalledTimes(1);
      expect(mockStartBackgroundTransactionProcessing).toHaveBeenCalledWith(
        mockSignTransaction,
        false,
        expect.objectContaining({ name: 'zustand-provider' })
      );
    });

    it('skips dispatch when every matching note is already being claimed', async () => {
      mockAutoConsume = true;
      mockClaimableNotes = [makeNote('n1', 'faucet-native', true), makeNote('n2', 'faucet-native', true)];

      await renderExplore();

      // midenNotes is non-empty (so hasAutoConsumableNotes is true and the
      // effect fires), but notesToClaim is empty -> early return before dispatch.
      expect(mockInitiateConsumeTransaction).not.toHaveBeenCalled();
      expect(mockMutateClaimableNotes).not.toHaveBeenCalled();
      expect(mockRequestSWTransactionProcessing).not.toHaveBeenCalled();
      expect(mockStartBackgroundTransactionProcessing).not.toHaveBeenCalled();
    });

    it('writes no row and runs no fallback when the lock lands during the batch enqueue', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      mockAutoConsume = true;
      mockPlatform.isExtension = true;
      mockClaimableNotes = [makeNote('n1', 'faucet-native', false), makeNote('n2', 'faucet-native', false)];
      const written: string[][] = [];
      // The claim queue's contract, pinned on real rows in initiate.batch-isolation.test.ts: the lock lands while it
      // reads, and a guard that answers no at the write refuses it.
      mockInitiateConsumeNotesTransaction.mockImplementation(async (...args: any[]) => {
        mockWalletReady = false;
        const canSign = args[7];
        if (typeof canSign === 'function' && !canSign()) throw new Error('Claim not queued');
        written.push(args[1].map((n: { id: string }) => n.id));
        return 'batch-tx';
      });

      await renderExplore();

      expect(mockInitiateConsumeNotesTransaction).toHaveBeenCalledTimes(1);
      expect(written).toEqual([]);
      expect(mockInitiateConsumeTransaction).not.toHaveBeenCalled();
      expect(mockRequestSWTransactionProcessing).not.toHaveBeenCalled();
      expect(mockStartBackgroundTransactionProcessing).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('fee-refused native batch has no single-note fallback or processing kick', async () => {
      const { ClaimFeeRefusedError } = jest.requireActual<typeof import('lib/miden/transaction/initiate')>(
        'lib/miden/transaction/initiate'
      );
      mockAutoConsume = true;
      mockPlatform.isExtension = true;
      mockClaimableNotes = [makeNote('n1', 'faucet-native', false), makeNote('n2', 'faucet-native', false)];
      mockInitiateConsumeNotesTransaction.mockRejectedValueOnce(new ClaimFeeRefusedError());

      const view = await renderExplore();

      expect(mockInitiateConsumeNotesTransaction).toHaveBeenCalledTimes(1);
      expect(mockInitiateConsumeTransaction).not.toHaveBeenCalled();
      expect(mockRequestSWTransactionProcessing).not.toHaveBeenCalled();
      expect(mockStartBackgroundTransactionProcessing).not.toHaveBeenCalled();
      expect(mockClearNoteReceivedNotification).not.toHaveBeenCalled();
      expect(mockMutateClaimableNotes).not.toHaveBeenCalled();
      expect(mockClaimableNotes.map((item: { id: string }) => item.id)).toEqual(['n1', 'n2']);
      view.unmount();

      mockInitiateConsumeNotesTransaction.mockRejectedValueOnce(new Error('batch enqueue failed'));
      mockInitiateConsumeTransaction
        .mockRejectedValueOnce(new ClaimFeeRefusedError())
        .mockRejectedValueOnce(new ClaimFeeRefusedError());
      const fallback = await renderExplore();
      expect(mockInitiateConsumeTransaction).toHaveBeenCalledTimes(2);
      expect(mockRequestSWTransactionProcessing).not.toHaveBeenCalled();
      expect(mockClearNoteReceivedNotification).not.toHaveBeenCalled();
      expect(mockMutateClaimableNotes).not.toHaveBeenCalled();
      fallback.unmount();

      mockInitiateConsumeNotesTransaction.mockRejectedValueOnce(new Error('batch enqueue failed'));
      mockInitiateConsumeTransaction.mockRejectedValueOnce(new ClaimFeeRefusedError());
      await renderExplore();
      expect(mockInitiateConsumeTransaction).toHaveBeenCalledTimes(4);
      expect(mockRequestSWTransactionProcessing).toHaveBeenCalledTimes(1);
      expect(mockClearNoteReceivedNotification).toHaveBeenCalledTimes(1);
    });

    it('consumes multiple matching notes in one pass', async () => {
      mockAutoConsume = true;
      mockClaimableNotes = [makeNote('n1', 'faucet-native', false), makeNote('n2', 'faucet-native', false)];

      await renderExplore();

      expect(mockInitiateConsumeTransaction).toHaveBeenCalledTimes(2);
      const ids = mockInitiateConsumeTransaction.mock.calls.map(c => c[1].id);
      expect(ids).toEqual(expect.arrayContaining(['n1', 'n2']));
    });

    it('claims a backlog at most MAX_NOTES_PER_UNATTENDED_CLAIM notes to a transaction (#1644)', async () => {
      mockAutoConsume = true;
      mockInitiateConsumeNotesTransaction.mockResolvedValue('batch-tx');
      mockClaimableNotes = Array.from({ length: 20 }, (_unused, index) =>
        makeNote(`n${String(index).padStart(2, '0')}`, 'faucet-native', false)
      );

      await renderExplore();

      expect(mockInitiateConsumeNotesTransaction.mock.calls.map(call => call[1].length)).toEqual([8, 8, 4]);
      const queued = mockInitiateConsumeNotesTransaction.mock.calls.flatMap(call =>
        call[1].map((n: { id: string }) => n.id)
      );
      expect(new Set(queued).size).toBe(20);
      expect(mockInitiateConsumeTransaction).not.toHaveBeenCalled();
    });

    it('passes unfiltered live claimableNotes as fundingNotes even while a peer swap payback is held', async () => {
      jest.useFakeTimers();
      try {
        const startMs = 1_800_000_000_000;
        jest.setSystemTime(startMs);
        const nowSec = Math.floor(startMs / 1000);
        const heldPeer = {
          ...makeNote('peer-held', 'faucet-native'),
          peerSwapPayback: true,
          receivedAt: nowSec - (600 - 10)
        };
        mockClaimableNotes = [heldPeer, makeNote('faucet-mint', 'faucet-native')];

        await act(async () => {
          render(<Explore />);
        });

        expect(screen.getByTestId('home-prompts')).toHaveAttribute('data-funding-notes', '2');

        await act(async () => {
          jest.advanceTimersByTime(10_500);
        });

        expect(screen.getByTestId('home-prompts')).toHaveAttribute('data-funding-notes', '2');
      } finally {
        jest.useRealTimers();
      }
    });
  });

  // AnimatedNumber renders its first value as-is and counts only on a change, so a figure keyed by
  // the account lands on a switch. These pin the key: a new node for another account, the same
  // node within one account. (AnimatedNumber.test.tsx owns the counting itself.)
  describe('an account switch', () => {
    beforeEach(() => {
      // Without a loaded price the total renders the dash, not the AnimatedNumber node.
      mockTokenPrices = { MIDEN: { price: 1, change24h: 0, percentageChange24h: 0 } };
    });

    // The AnimatedNumber stub's own span; the balance-amount span around it is never keyed.
    const totalNode = () => screen.getByTestId('balance-amount').firstChild;

    it('mounts a new total for another account', async () => {
      mockPortfolioTotal = new BigNumber(100);
      const { rerender } = await renderExplore();
      const before = totalNode();
      expect(before).not.toBeNull();

      mockAccount = { publicKey: 'mtst1other' };
      mockPortfolioTotal = new BigNumber(5);
      act(() => {
        rerender(<Explore />);
      });

      expect(totalNode()).not.toBe(before);
      expect(screen.getByTestId('balance-amount')).toHaveTextContent('5');
    });

    it('keeps the total node within the same account', async () => {
      mockPortfolioTotal = new BigNumber(100);
      const { rerender } = await renderExplore();
      const before = totalNode();

      mockPortfolioTotal = new BigNumber(5);
      act(() => {
        rerender(<Explore />);
      });

      expect(totalNode()).toBe(before);
    });

    it('mounts a new row for a token both accounts hold', async () => {
      mockAllBalances = [makeToken('t1', 'TOK', 'Token', 100)];
      const { rerender } = await renderExplore();
      const before = screen.getByTestId('asset-row');

      mockAccount = { publicKey: 'mtst1other' };
      mockAllBalances = [makeToken('t1', 'TOK', 'Token', 50)];
      act(() => {
        rerender(<Explore />);
      });

      expect(screen.getByTestId('asset-row')).not.toBe(before);
    });

    it('keeps the row node when only the balance of the same account changes', async () => {
      mockAllBalances = [makeToken('t1', 'TOK', 'Token', 100)];
      const { rerender } = await renderExplore();
      const before = screen.getByTestId('asset-row');

      mockAllBalances = [makeToken('t1', 'TOK', 'Token', 50)];
      act(() => {
        rerender(<Explore />);
      });

      expect(screen.getByTestId('asset-row')).toBe(before);
    });

    it('keeps HomeOverview state across an address change (only the figures are keyed)', async () => {
      const { rerender } = await renderExplore();
      fireEvent.click(screen.getByTestId('balance-more'));
      expect(screen.getByTestId('accounts-drawer')).toBeInTheDocument();

      mockAccount = { publicKey: 'mtst1other' };
      act(() => {
        rerender(<Explore />);
      });

      expect(screen.getByTestId('accounts-drawer')).toBeInTheDocument();
    });
  });

  describe('Home load-in reveal', () => {
    let originalAnimate: typeof HTMLElement.prototype.animate;
    let animateMock: jest.Mock;
    let cancelMocks: jest.Mock[];

    beforeEach(() => {
      originalAnimate = HTMLElement.prototype.animate;
      cancelMocks = [];
      animateMock = jest.fn(() => {
        const cancel = jest.fn();
        cancelMocks.push(cancel);
        return { cancel } as unknown as Animation;
      });
      HTMLElement.prototype.animate = animateMock;
      mockReducedMotion.value = false;
      takeHomeReveal();
    });

    afterEach(() => {
      HTMLElement.prototype.animate = originalAnimate;
      mockReducedMotion.value = false;
      takeHomeReveal();
    });

    it('plays once when armed, never replays on re-render or Back remount, and plays again after re-arming', async () => {
      armHomeReveal();
      const first = await renderExplore();

      expect(animateMock).toHaveBeenCalledTimes(5);
      const delays = animateMock.mock.calls.map(call => (call[1] as KeyframeAnimationOptions).delay);
      expect(delays).toEqual([0, 1, 2, 3, 4].map(i => i * homeReveal.staggerMs));

      // Same mount re-render must not replay.
      act(() => {
        first.rerender(<Explore />);
      });
      expect(animateMock).toHaveBeenCalledTimes(5);

      // Navigating away cancels in-flight animations; a Back remount without Unlock must not replay.
      first.unmount();
      cancelMocks.forEach(cancel => expect(cancel).toHaveBeenCalledTimes(1));
      animateMock.mockClear();

      const backMount = await renderExplore();
      expect(animateMock).not.toHaveBeenCalled();
      backMount.unmount();

      // Re-arming (next Unlock mount) reveals once on the next Home mount.
      armHomeReveal();
      const afterUnlock = await renderExplore();
      expect(animateMock).toHaveBeenCalledTimes(5);
      afterUnlock.unmount();
    });

    it('skips animating under reduced motion and consumes the armed reveal so turning it off later does not replay', async () => {
      mockReducedMotion.value = true;
      armHomeReveal();
      const first = await renderExplore();
      expect(animateMock).not.toHaveBeenCalled();
      first.unmount();

      mockReducedMotion.value = false;
      const backMount = await renderExplore();
      expect(animateMock).not.toHaveBeenCalled();
      backMount.unmount();
    });

    it('skips animating when cached Home is already painted and consumes the armed reveal', async () => {
      const cachedHome = document.createElement('main');
      cachedHome.dataset.sidebarCachedHome = '';
      document.body.appendChild(cachedHome);
      try {
        armHomeReveal();
        const first = await renderExplore();
        expect(animateMock).not.toHaveBeenCalled();
        first.unmount();
      } finally {
        cachedHome.remove();
      }

      const backMount = await renderExplore();
      expect(animateMock).not.toHaveBeenCalled();
      backMount.unmount();

      armHomeReveal();
      const afterUnlock = await renderExplore();
      expect(animateMock).toHaveBeenCalledTimes(5);
      afterUnlock.unmount();
    });
  });
});

beforeEach(() => {
  mockLegacyFeeIdentity = undefined;
});
