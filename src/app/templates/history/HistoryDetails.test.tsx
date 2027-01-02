import React from 'react';

import { App } from '@capacitor/app';
import { render, renderHook, screen, fireEvent, act, within } from '@testing-library/react';
import { create } from 'zustand';

import { MobileBackBridge } from 'app/MobileBackBridge';
import { FlowPresentationProvider } from 'components/flow/FlowPresentation';
import { StatusBadge } from 'components/ui/StatusBadge';
import { MIDEN_CHAIN_ID_RENUMBERED_AT } from 'lib/agglayer/constant';
import { selectEarnWithdrawPreparedExecution } from 'lib/epoch/earn-withdraw-policy';
import type { FailedEpochDeposit } from 'lib/epoch/returned-deposit';
import {
  publishMockBridgeSnapshot,
  TEST_BRIDGE_CONFIG_SNAPSHOT,
  TEST_MIDEN_USDC_FAUCET as MIDEN_USDC_FAUCET
} from 'lib/epoch/testing/bridge-config';
import {
  preparedExecution,
  PREPARED_FAUCET,
  PREPARED_OWNER,
  PREPARED_RECIPIENT
} from 'lib/epoch/testing/earn-prepared';
import {
  ITransactionStatus,
  type IOneClickPhase,
  type IOneClickTrackingData,
  type ITransactionType
} from 'lib/miden/db/types';
import { DEFAULT_TOKEN_METADATA, MIDEN_METADATA } from 'lib/miden/metadata/defaults';
import type { AssetMetadata } from 'lib/miden/metadata/types';
import { TEST_TOKEN_IETH } from 'lib/miden/swap/testing/registry';
import {
  REMOTE_PROVER_FAILED_ERROR,
  TRANSACTION_INTERRUPTED_ON_STARTUP,
  TRANSACTION_NEVER_COMMITTED_ERROR,
  TRANSACTION_STUCK_ERROR,
  USER_CANCELLED_TRANSACTION_REASON,
  isUserCancelledTransaction
} from 'lib/miden/transaction/constants';
import type { FailedNoteClaim } from 'lib/miden/transaction/failed-claims';
import { GuardianHoldRetryError } from 'lib/miden/transaction/retry-refusal';
import { GUARDIAN_PENDING_HOLD_SEC } from 'lib/miden/transaction/verdict-rules';
import { initMobileBackHandler, registerMobileBackHandler } from 'lib/mobile/back-handler';
import { _resetEdgeSwipeOwnershipForTest } from 'lib/mobile/useEdgeSwipeBack';
import { paymentTracking } from 'lib/one-click/testing/payment-tracking';
import { isMobile } from 'lib/platform';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { formatAmount } from 'lib/shared/format';
import { findUsdcxDestinationTransaction } from 'lib/usdcx/destination-transaction';
import { NO_EXPLORER_CHAIN } from 'lib/walletconnect/testing/chains';
import { CommandWorkbench } from 'screens/command/CommandWorkbench';

// Imported after the mocks so the module graph is wired to the stubs.
import { getHistoryDetailsSectionPolicy, HistoryDetails } from './HistoryDetails';
import { HistoryEntryType, IHistoryEntry } from './IHistoryEntry';
import { useTransactionActions } from './useTransactionActions';

// The bridged price entries the testnet config names (the manual mock beside the module).
jest.mock('lib/usdcx/destination-transaction', () => ({ findUsdcxDestinationTransaction: jest.fn() }));

jest.mock('lib/miden/swap/bridge-price-allowlist');
jest.mock('@miden-sdk/miden-sdk', () => ({
  ...jest.requireActual('@miden-sdk/miden-sdk'),
  AccountId: {
    fromHex: (value: string) => {
      if (!/^0x[0-9a-f]{28,32}$/.test(value)) throw new Error('invalid account');
      return { toString: () => value };
    }
  }
}));

// ---------------------------------------------------------------------------
// Mutable state the mocks read at call time (must be `mock`-prefixed for jest).
// ---------------------------------------------------------------------------
let mockAccount: { publicKey?: string; name?: string; guardianEndpoint?: string } | undefined = {
  publicKey: 'acct-A',
  name: 'Mine'
};
let mockAllAccounts: Array<{ publicKey: string; name: string; guardianEndpoint?: string }> = [
  { publicKey: 'acct-B', name: 'Other' }
];
interface MetadataStore {
  tokenPrices: Record<string, { price: number; kind?: 'market' | 'fixed' | 'nominal'; observedAt?: number }>;
  assetsMetadata: Record<string, AssetMetadata>;
}

const mockWalletStore = create<MetadataStore>(() => ({
  tokenPrices: { USDC: { price: 2, kind: 'fixed' } },
  assetsMetadata: {}
}));
let mockConfiguredNativeFaucet: string | null = 'configured-native';
let mockChainNativeFaucet: string | null = 'chain-native';
let mockNativeChainMetadata: { symbol: string; decimals: number } | null = { symbol: 'MIDEN', decimals: 6 };
let mockMaxNetworkFee: string | undefined;
let mockRow: Tx | undefined;
let mockRowLoaded = true;
let mockRowReadFailed = false;
const mockRowSubscriptionStart = jest.fn();
let mockSettlementNotes: {
  settled: string[];
  reclaimed: string[];
  settledTransactions: Tx[];
  reclaimedTransactions: Tx[];
} | null = null;

const setMockRow = (row: Tx) => {
  mockRow = row;
};

const setMockSettlementNotes = (notes: {
  settled: string[];
  reclaimed: string[];
  settledTransactions: Tx[];
  reclaimedTransactions: Tx[];
}) => {
  mockSettlementNotes = notes;
};

// ---------------------------------------------------------------------------
// Data / logic dependency mocks.
// ---------------------------------------------------------------------------
const mockRetryEarnWithdrawReceive = jest.fn().mockResolvedValue(undefined);
const mockGetTokenMetadata = jest.fn();
const mockGetSwapTokenByFaucetId = jest.fn();
const mockGoBack = jest.fn();
const mockNavigate = jest.fn();
// useBackWithFallback reads live history at call time, so the position is a knob, not a constant.
// Defaults to a page reached by navigation; the cold-open case sets it to 0 explicitly.
let mockHistoryPosition = 1;
let mockIOS = false;
let mockWalletLocked = false;
const mockCancelTransactionById = jest.fn();
const mockRequeueFailedTransaction = jest.fn();
const mockRequestSWTransactionProcessing = jest.fn();
const mockIsRequeueableTransaction = jest.fn();
const mockAcknowledgementOf = jest.fn((..._a: unknown[]): { attemptId: string | null } | null => null);
const mockCancelSwapOrder = jest.fn();
const mockConfirm = jest.fn();

let mockFeeCopy = 'worker-fee-copy';
jest.mock('lib/i18n', () => ({
  ...jest.requireActual('lib/i18n'),
  getMessage: (key: string) => (key === 'insufficientFeeAsset' ? mockFeeCopy : key)
}));
let mockTelemetryCopy = false;
const mockT = (key: string, opts?: Record<string, string | number | boolean | undefined>) => {
  if (mockTelemetryCopy && key === 'smthWentWrong') return 'Visible generic action failure';
  if (mockTelemetryCopy && key === 'historyDetailsLoadError') return 'Visible detail load failure';
  if (key === 'oneClickNetworkEthereum') return 'Ethereum';
  if (key === 'oneClickNetworkMiden') return 'Miden';
  if (key === 'oneClickNetworkArbitrum') return 'Arbitrum';
  if (key === 'oneClickNetworkOptimism') return 'Optimism';
  if (key === 'insufficientFeeAsset') return mockFeeCopy;
  const values = opts ? Object.values(opts) : [];
  return values.length > 0 ? `${key}_${values.join('_')}` : key;
};

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
  Trans: ({ i18nKey, values }: { i18nKey: string; values?: Record<string, string> }) => <>{mockT(i18nKey, values)}</>
}));

jest.mock('lib/miden/activity', () => ({
  cancelTransactionById: (...args: unknown[]) => mockCancelTransactionById(...args),
  requeueFailedTransaction: (...args: unknown[]) => mockRequeueFailedTransaction(...args),
  requestSWTransactionProcessing: (...args: unknown[]) => mockRequestSWTransactionProcessing(...args),
  isRequeueableTransaction: (...args: unknown[]) => mockIsRequeueableTransaction(...args),
  // The REAL predicate: which rows may be cancelled is exactly what these
  // tests assert, so a reimplementation here would assert the mock instead.
  isCancellableTransaction: jest.requireActual('lib/miden/transaction/retry').isCancellableTransaction,
  acknowledgementOf: (...a: unknown[]) => mockAcknowledgementOf(...a),
  retryEarnWithdrawReceive: (...args: unknown[]) => mockRetryEarnWithdrawReceive(...args),
  USER_CANCELLED_TRANSACTION_REASON: 'Transaction was cancelled by user',
  isUserCancelledTransaction: (error: unknown) => error === 'Transaction was cancelled by user',
  // The REAL predicate, same reasoning as isCancellableTransaction above: which rows read as
  // not-confirmed (#1250) is exactly what the failed-transaction tests below assert.
  isUnconfirmedFailure: jest.requireActual('lib/miden/transaction/constants').isUnconfirmedFailure,
  isOutcomeUnconfirmed: jest.requireActual('lib/miden/transaction/constants').isOutcomeUnconfirmed,
  notConfirmedHintKey: jest.requireActual('lib/miden/transaction/verdict-rules').notConfirmedHintKey
}));

jest.mock('lib/miden/front', () => ({
  useAllAccounts: () => mockAllAccounts,
  useAccount: () => mockAccount
}));

jest.mock('lib/miden/metadata/utils', () => ({
  getTokenMetadata: (...args: unknown[]) => mockGetTokenMetadata(...args)
}));

// This verified-list fixture names the price asset for the transaction's faucet.
jest.mock('lib/token-list/runtime', () => ({
  ...jest.requireActual<typeof import('lib/token-list/runtime')>('lib/token-list/runtime'),
  peekTokenPriceAssets: () => new Map([[TEST_TOKEN_IETH.faucetId, 'ETH']])
}));

jest.mock('lib/miden/swap/tokens', () => ({
  getSwapTokenByFaucetId: (...args: unknown[]) => mockGetSwapTokenByFaucetId(...args),
  normalizedFaucetId: (id: string) => id,
  tokenQuote: jest.requireActual('lib/miden/swap/tokens').tokenQuote
}));

// The real lookup, reading the store's `tokenPrices`.
jest.mock('lib/prices', () => ({
  quotedPrice: jest.requireActual('lib/prices/binance').quotedPrice
}));

// Deterministic formatter so amount assertions are exact (real formatAmount
// pulls in lib/i18n/numbers + MIDEN_METADATA from lib/miden/front).
jest.mock('lib/shared/format', () => ({
  formatAmount: jest.fn((amount: bigint | number | string) => String(amount))
}));

jest.mock('@capacitor/app', () => ({
  App: { addListener: jest.fn(), minimizeApp: jest.fn() }
}));

jest.mock('lib/store', () => ({
  selectIsLocked: () => mockWalletLocked,
  useWalletStore: Object.assign(<T,>(selector: (state: MetadataStore) => T) => mockWalletStore(selector), {
    getState: () => mockWalletStore.getState()
  })
}));

jest.mock('app/hooks/useMidenFaucetId', () => ({
  __esModule: true,
  default: () => mockConfiguredNativeFaucet
}));

// Read once per render of the page, and by nothing under it: that makes it the page's render count.
let mockPageRenders = 0;
jest.mock('app/hooks/useNetworkFeeEstimate', () => ({
  useNetworkFeeEstimate: () => {
    mockPageRenders += 1;
    return mockMaxNetworkFee;
  }
}));

jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual('lib/miden-chain/native-asset'),
  getNativeAssetIdSync: () => mockChainNativeFaucet,
  getNativeAssetMetadataSync: () => mockNativeChainMetadata,
  getSdkSyncedNativeAssetIdSync: () => mockChainNativeFaucet
}));

jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isIOS: () => mockIOS,
  isMobile: jest.fn(() => false)
}));

jest.mock('lib/woozie', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
  goBack: (...args: unknown[]) => mockGoBack(...args),
  navigate: (...args: unknown[]) => mockNavigate(...args),
  // useBackWithFallback reads live history at call time, and useOncePerLocation calls listen() in a
  // mount effect, so without these the whole suite throws on render, not just the back-button cases.
  createLocationState: () => ({
    historyPosition: mockHistoryPosition,
    href: 'http://localhost/#/history-details/tx-1'
  }),
  useLocation: () => ({ pathname: '/history-details/tx-1', historyPosition: mockHistoryPosition }),
  listen: () => () => undefined,
  // The real values, unlike the two sibling suites that mock 'push'/'replace': asserting a literal
  // production never emits would pin the mock rather than the behaviour.
  HistoryAction: { Pop: 'popstate', Push: 'pushstate', Replace: 'replacestate' }
}));

jest.mock('screens/generating-transaction/useTransactionRow', () => ({
  useTransactionRow: (id: string) => {
    React.useEffect(() => {
      mockRowSubscriptionStart(id);
    }, [id]);
    return { row: mockRow, loaded: mockRowLoaded, readFailed: mockRowReadFailed };
  }
}));

let mockPaybackState: { stuck: boolean; failedClaimId?: string; reason?: string } | null = null;
const mockGetPaybackClaimState = jest.fn();
jest.mock('lib/miden/swap/payback-claim', () => ({
  ...jest.requireActual('lib/miden/swap/payback-claim'),
  getPaybackClaimState: (...args: unknown[]) => mockGetPaybackClaimState(...args)
}));
jest.mock('./usePaybackClaimState', () => ({
  usePaybackClaimState: (row: { type?: string } | undefined) => (row?.type === 'swap' ? mockPaybackState : null)
}));

// The failed claim of a deposit note: none unless a case sets one. The block retries through the queue; here only its
// placement and inputs matter.
let mockDepositClaimFailure: FailedNoteClaim | null = null;
jest.mock('../EvmConnectModal/useDepositClaimFailure', () => ({
  useDepositClaimFailure: (row: { type?: string } | undefined) =>
    row?.type === 'bridged-receive' ? mockDepositClaimFailure : null
}));
jest.mock('../EvmConnectModal/DepositClaimFailure', () => ({
  DepositClaimFailure: ({ failure, symbol }: { failure: FailedNoteClaim; symbol: string }) => (
    <div data-testid="deposit-claim-failure" data-claim-id={failure.claimId}>
      {symbol}
    </div>
  )
}));
jest.mock('./useSwapSettlementNotes', () => ({
  useSwapSettlementNotes: (swapTxId: string | undefined) => (swapTxId ? mockSettlementNotes : null)
}));

jest.mock('lib/miden/swap/cancel-order', () => ({
  cancelSwapOrder: (...args: unknown[]) => mockCancelSwapOrder(...args)
}));

// The destructive confirmation sheet, answered by the test. `useConfirm` is
// context-backed, so without this the hook has no provider to read from.
jest.mock('lib/ui/dialog', () => ({ useConfirm: () => mockConfirm }));

// ---------------------------------------------------------------------------
// Presentational dependency mocks - light DOM so the test stays focused on
// HistoryDetails' own branches (mirrors how sibling tests stub sub-components).
// ---------------------------------------------------------------------------
jest.mock('components/ui/Spinner', () => ({
  Spinner: () => <div data-testid="spinner" />
}));

jest.mock('app/layouts/PageLayout', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div data-testid="page-layout">{children}</div>
}));

// Forwards `onClose` (rather than silently dropping it, as the old mock did)
// so a regression that reintroduces a header close control is caught here
// rather than only in the real PageHeader's own suite.
jest.mock('components/PageHeader', () => ({
  PageHeader: ({ title, onBack, onClose }: { title: string; onBack: () => void; onClose?: () => void }) => (
    <div data-testid="screen-header">
      <span data-testid="header-title">{title}</span>
      {onBack && (
        <button data-testid="back-button" onClick={onBack}>
          back
        </button>
      )}
      {onClose && (
        <button data-testid="header-close" onClick={onClose}>
          close
        </button>
      )}
    </div>
  )
}));

jest.mock('../AddressChip', () => ({
  __esModule: true,
  default: ({ address, displayName }: { address: string; displayName?: string }) => (
    <span data-testid="address-chip" data-address={address} data-displayname={displayName ?? ''}>
      {displayName ?? address}
    </span>
  )
}));

jest.mock('../HashChip', () => ({
  __esModule: true,
  default: ({ hash, compactHitArea }: { hash: string; compactHitArea?: boolean }) => (
    <span data-testid="hash-chip" data-compact-hit-area={String(Boolean(compactHitArea))}>
      {hash}
    </span>
  )
}));

jest.mock('components/ui/DetailCard', () => ({
  DetailRow: ({ label, sub, children }: { label: string; sub?: React.ReactNode; children: React.ReactNode }) => (
    <div data-testid="detail-row" data-label={label}>
      {children}
      {sub && <span>{sub}</span>}
    </div>
  ),
  // Always shows its rows, so a test reads which of them are folded by where they sit.
  DetailDisclosure: ({ title, open, children }: { title: string; open: boolean; children: React.ReactNode }) => (
    <div data-testid="detail-disclosure" data-title={title} data-open={open}>
      {children}
    </div>
  )
}));

jest.mock('./DetailSection', () => ({
  DetailSection: ({ title, children }: { title: string; children: React.ReactNode }) => (
    <section data-testid="detail-section" data-title={title}>
      {children}
    </section>
  )
}));

jest.mock('./TransactionStatus', () => ({
  ...jest.requireActual('./TransactionStatus'),
  ExternalLinkValue: ({ displayValue, href }: { displayValue: React.ReactNode; href: string }) => (
    <a data-testid="external-link" href={href}>
      {displayValue}
    </a>
  ),
  StatusPill: ({
    status,
    isCancelled,
    isUnconfirmed,
    swapSettlement
  }: {
    status?: number;
    isCancelled?: boolean;
    isUnconfirmed?: boolean;
    swapSettlement?: string;
  }) => (
    <div
      data-testid="status-pill"
      data-status={String(status)}
      data-cancelled={String(!!isCancelled)}
      data-unconfirmed={String(!!isUnconfirmed)}
      data-swap-settlement={String(swapSettlement)}
    />
  )
}));

// Sentinel explorer helpers (a NON-testnet host) so the link assertions below
// prove the tx/account links are built from the override-aware explorer helpers
// rather than a hardcoded testnet URL. This is the regression guard for the
// dev-settings explorer-override bug: re-hardcoding `testnet.midenscan.com`
// would make these hrefs mismatch and fail the test.
jest.mock('lib/miden-chain/constants', () => ({
  // `constants` re-exports `./networks-config` (MIDEN_NETWORK_NAME, DEFAULT_NETWORK,
  // …) which the icon module and others rely on - keep them via requireActual and
  // override only the two explorer helpers.
  ...jest.requireActual('lib/miden-chain/constants'),
  getExplorerTxUrl: (hash: string) => `https://custom-explorer.test/tx/${hash}`,
  getExplorerAccountUrl: (address: string) => `https://custom-explorer.test/account/${address}`
}));

// The EVM registry's chains, plus one the wallet knows no explorer for.
jest.mock('lib/walletconnect/config', () => {
  const chains = jest.requireActual<typeof import('lib/walletconnect/testing/chains')>(
    'lib/walletconnect/testing/chains'
  );
  return chains.walletConnectConfigMock([chains.NO_EXPLORER_CHAIN]);
});

// The Earn collateral comes from the bridge config: a withdrawal's redeemed side is priced through it, and a
// deposit's summary falls back to it. The snapshot hook follows the runtime mock below, which the labels read.
let mockEarnCollateral: { faucetId: string; symbol: string; decimals: number } | null = null;
jest.mock('lib/remote-config/use-feature-availability', () => {
  const { useSyncExternalStore } = jest.requireActual<typeof import('react')>('react');
  const runtime = jest.requireMock<typeof import('lib/remote-config/runtime')>('lib/remote-config/runtime');
  return {
    useBridgeConfigSnapshot: () => useSyncExternalStore(runtime.subscribeBridgeConfig, runtime.getBridgeConfigSnapshot)
  };
});
jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual<typeof import('lib/remote-config/values')>('lib/remote-config/values'),
  selectMidenUsdc: () => mockEarnCollateral
}));
// This realm's bridge config, which the token labels read: the real, unloaded one, or the loaded testnet one a case sets.
let mockBridgeSnapshot: BridgeConfigSnapshot | undefined;
jest.mock('lib/remote-config/runtime', () =>
  jest
    .requireActual<typeof import('lib/epoch/testing/bridge-config')>('lib/epoch/testing/bridge-config')
    .remoteConfigRuntimeMock(() => mockBridgeSnapshot)
);
// The wallet's own token labels are testnet-only; pin the network rather than lean on the build default.
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getTestNetworkNameKey: () => 'testnet'
}));
afterEach(() => {
  mockBridgeSnapshot = undefined;
});

jest.mock('./TransactionIcon', () => ({
  __esModule: true,
  default: ({ entry, size }: { entry: { message?: string; transactionIcon?: string }; size?: string }) => (
    <div data-testid="tx-icon" data-size={size} data-message={entry.message} data-icon={entry.transactionIcon} />
  ),
  // Reads the shared constant so a future move of the activity hues carries this mock with it;
  // it was left on the retired literal when they last moved.
  getTransactionIconBackgroundColor: () => jest.requireActual('./transactionUtils').TRANSACTION_COLORS.send,
  isGuardianOp: jest.requireActual('./TransactionIcon').isGuardianOp
}));

// The branch adds the EVM bridge claim panel to history details. Stub it here
// so this swap/history unit test does not load Wagmi's ESM-only runtime.
const mockBridgeClaimSection = jest.fn((props: { entry: IHistoryEntry; restoredFromBackup: boolean }) => {
  void props;
});
jest.mock('../EvmConnectModal/EpochLockedDepositAction', () => ({
  EpochLockedDepositAction: ({ state, amountLabel }: { state: string; amountLabel: string }) => (
    <div data-testid="locked-deposit-action">{`${state} ${amountLabel}`}</div>
  )
}));

jest.mock('../EvmConnectModal/ReturnedDepositAction', () => ({
  ReturnedDepositAction: ({ txId, deposit }: { txId: string; deposit: FailedEpochDeposit }) => (
    <div data-testid="returned-deposit-action" data-tx={txId} data-deposit={JSON.stringify(deposit)} />
  )
}));

jest.mock('./BridgeClaimSection', () => ({
  BridgeClaimSection: (props: { entry: IHistoryEntry; restoredFromBackup: boolean }) => {
    mockBridgeClaimSection(props);
    return <div data-testid="bridge-claim-section" />;
  }
}));

jest.mock('./transactionUtils', () => ({
  ...jest.requireActual('./transactionUtils'),
  formatDate: (timestamp: number | string) => `formatted:${timestamp}`
}));

/** The request and quote deadline of the 1Click fixture row (`setOneClickHistoryRow`). */
const ONE_CLICK_FIXTURE_DEADLINE = Date.parse('2026-10-22T12:00:00.000Z');

// ITransactionStatus.Completed === 2 (see lib/miden/db/types).
const STATUS_COMPLETED = 2;
const STATUS_FAILED = 3;
const STATUS_UNCONFIRMED = 4;

type Tx = Record<string, unknown>;

const baseSendTx: Tx = {
  id: 'tx-1',
  accountId: 'acct-A',
  secondaryAccountId: 'acct-B',
  faucetId: 'faucet-1',
  amount: 1000n,
  completedAt: 1_700_000_000,
  displayMessage: 'Sent',
  status: STATUS_COMPLETED,
  displayIcon: 'SEND',
  noteType: 'P2ID',
  outputNoteIds: ['note-1'],
  transactionId: 'ext-tx-1',
  type: 'send',
  extraInputs: undefined
};

/** Drain chained promise microtasks (loadTransaction awaits) inside act. */
const flush = async (ticks = 20) => {
  await act(async () => {
    for (let i = 0; i < ticks; i++) {
      // eslint-disable-next-line no-await-in-loop
      await Promise.resolve();
    }
  });
};

const renderAndLoad = async (props: { transactionId?: string } = {}) => {
  const utils = render(<HistoryDetails transactionId={props.transactionId ?? 'tx-1'} />);
  await flush();
  return utils;
};

/**
 * `getSwapSettlementNotes` collects a note id and the consume that claimed it in
 * the same pass, so it never returns one without the other. Fixtures that named
 * ids alone described a shape production cannot produce; give them the owning
 * consume. `amount: undefined` keeps the derived fill unknown, which is what an
 * ids-only fixture already meant.
 */
const settlementNotes = (settled: string[], reclaimed: string[] = []) => ({
  settled,
  reclaimed,
  settledTransactions:
    settled.length > 0
      ? [{ id: 'settle-consume', transactionId: 'ext-settle', noteIds: settled, amount: undefined }]
      : [],
  reclaimedTransactions:
    reclaimed.length > 0
      ? [{ id: 'reclaim-consume', transactionId: 'ext-reclaim', noteIds: reclaimed, amount: undefined }]
      : []
});

interface SeededTracking {
  orderId: string;
  state: 'active' | 'filled' | 'reclaimed';
  currentDepth: number;
  remainingOffered: bigint;
  remainingRequested: bigint;
}

const trackingStore = () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('lib/miden/swap/order-tracking-store');
};

const seedTracking = (tracking: SeededTracking) => {
  act(() => {
    trackingStore().useSwapOrderTrackingStore.getState().setEntry(tracking.orderId, { tracking, loading: false });
  });
};

const seedUnavailable = (orderId: string) => {
  act(() => {
    trackingStore().useSwapOrderTrackingStore.getState().setEntry(orderId, { tracking: null, loading: false });
  });
};

const rowByLabel = (label: string) =>
  Array.from(document.querySelectorAll('[data-testid="detail-row"]')).find(
    el => el.getAttribute('data-label') === label
  );

const sectionByTitle = (title: string) =>
  Array.from(document.querySelectorAll('[data-testid="detail-section"]')).find(
    el => el.getAttribute('data-title') === title
  );

beforeEach(() => {
  mockFeeCopy = 'worker-fee-copy';
  jest.clearAllMocks();
  mockEarnCollateral = null;
  mockHistoryPosition = 1;
  mockIOS = false;
  jest.mocked(isMobile).mockReturnValue(false);
  mockWalletLocked = false;
  // Keep IndexedDB/Dexie's scheduling primitives real so the global database
  // cleanup hook can complete; only timer-based order polling needs faking.
  jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });

  mockRow = undefined;
  mockRowLoaded = true;
  mockRowReadFailed = false;
  mockPaybackState = null;
  mockDepositClaimFailure = null;
  setMockSettlementNotes(settlementNotes([]));
  trackingStore().useSwapOrderTrackingStore.setState({ entries: {} });
  trackingStore().clearSwapOrderSchedulesForTests();
  mockAccount = { publicKey: 'acct-A', name: 'Mine' };
  mockAllAccounts = [{ publicKey: 'acct-B', name: 'Other' }];
  mockWalletStore.setState({ tokenPrices: { USDC: { price: 2, kind: 'fixed' } }, assetsMetadata: {} });
  mockConfiguredNativeFaucet = 'configured-native';
  mockChainNativeFaucet = 'chain-native';
  mockNativeChainMetadata = { symbol: 'MIDEN', decimals: 6 };
  mockMaxNetworkFee = undefined;

  // Default: token metadata for the tx faucet; requested-faucet lookups get a
  // symbol-less record so the "no symbol" swap branch is reachable.
  mockGetTokenMetadata.mockImplementation((id: string | null) =>
    Promise.resolve(id === 'req-faucet' ? {} : { symbol: 'MID', decimals: 6 })
  );
  mockGetSwapTokenByFaucetId.mockReturnValue(undefined);
  // Mirror the production predicate: Failed + a re-queueable type.
  mockIsRequeueableTransaction.mockImplementation(
    (tx: { status?: number; type: string }) =>
      tx.status === 3 && ['send', 'consume', 'swap', 'bridged-send', 'execute'].includes(tx.type)
  );
  mockAcknowledgementOf.mockReturnValue(null);
  mockCancelTransactionById.mockResolvedValue(undefined);
  mockRequeueFailedTransaction.mockResolvedValue(undefined);
  mockCancelSwapOrder.mockResolvedValue(undefined);
  mockConfirm.mockResolvedValue(true);

  // Reset the deterministic formatAmount default (a test may override it).
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { formatAmount } = require('lib/shared/format');
  formatAmount.mockImplementation((amount: bigint | number | string) => String(amount));

  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.runOnlyPendingTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('HistoryDetails', () => {
  const policyOneClickTracking: IOneClickTrackingData = {
    direction: 'evm-to-miden',
    request: {
      amount: '1000000',
      originAsset: { assetId: 'usdc', blockchain: 'eth', symbol: 'USDC', decimals: 6 },
      destinationAsset: { assetId: 'miden-usdc', blockchain: 'miden', symbol: 'MUSDC', decimals: 6 },
      refundTo: 'refund',
      recipient: 'account',
      deadline: '2026-10-22T12:00:00.000Z',
      slippageTolerance: 100
    },
    quote: {
      correlationId: 'correlation',
      timestamp: '2026-10-22T11:00:00.000Z',
      signature: 'signature',
      quoteRequest: {
        dry: false,
        swapType: 'EXACT_INPUT',
        slippageTolerance: 100,
        originAsset: 'usdc',
        depositType: 'ORIGIN_CHAIN',
        destinationAsset: 'miden-usdc',
        amount: '1000000',
        refundTo: 'refund',
        refundType: 'ORIGIN_CHAIN',
        recipient: 'account',
        recipientType: 'DESTINATION_CHAIN',
        deadline: '2026-10-22T12:00:00.000Z'
      },
      quote: {
        amountIn: '1000000',
        amountInFormatted: '1',
        amountInUsd: '1',
        minAmountIn: '1000000',
        amountOut: '250000000',
        amountOutFormatted: '250',
        amountOutUsd: '250',
        minAmountOut: '240000000',
        depositAddress: 'deposit',
        deadline: '2026-10-22T12:00:00.000Z',
        timeEstimate: 30
      }
    },
    config: {
      serviceUrl: 'https://service.example',
      chains: [],
      midenAssets: [{ id: 'usdc', assetId: 'miden-usdc', faucetId: 'faucet', decimals: 6 }]
    },
    network: 'mainnet',
    accountId: 'account',
    accountAddress: 'account',
    originAsset: { assetId: 'usdc', blockchain: 'eth', symbol: 'USDC', decimals: 6 },
    destinationAsset: { assetId: 'miden-usdc', blockchain: 'miden', symbol: 'MUSDC', decimals: 6 },
    faucetId: 'faucet',
    amount: '245000000',
    phase: 'arriving'
  };

  it.each<{
    label: string;
    type: ITransactionType;
    bridgeProvider?: 'epoch' | 'agglayer' | 'usdcx' | 'near-intents';
    bridgeInProvider?: 'epoch' | 'agglayer' | 'usdcx' | 'near-intents';
    hasOneClick?: boolean;
    oneClickDirection?: 'evm-to-miden' | 'miden-to-evm';
    isCancelled?: boolean;
    isUnconfirmed?: boolean;
    guardianRecovered?: boolean;
    expected: ReturnType<typeof getHistoryDetailsSectionPolicy>;
  }>([
    {
      label: 'send',
      type: 'send',
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'account', to: 'secondary' }
    },
    {
      label: 'send with 1Click tracking',
      type: 'send',
      hasOneClick: true,
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: true, from: 'account', to: 'secondary' }
    },
    {
      label: 'register-name',
      type: 'register-name',
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'account', to: 'secondary' }
    },
    {
      label: 'register-name carrying 1Click tracking',
      type: 'register-name',
      hasOneClick: true,
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'account', to: 'secondary' }
    },
    {
      label: 'consume (plain receive)',
      type: 'consume',
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'secondary', to: 'none' }
    },
    {
      label: 'consume (epoch)',
      type: 'consume',
      bridgeInProvider: 'epoch',
      expected: { bridgeClaim: false, inboundBridge: true, oneClick: false, from: 'none', to: 'none' }
    },
    {
      label: 'consume (agglayer)',
      type: 'consume',
      bridgeInProvider: 'agglayer',
      expected: { bridgeClaim: false, inboundBridge: true, oneClick: false, from: 'none', to: 'none' }
    },
    {
      label: 'consume (usdcx)',
      type: 'consume',
      bridgeInProvider: 'usdcx',
      expected: { bridgeClaim: false, inboundBridge: true, oneClick: false, from: 'none', to: 'none' }
    },
    {
      label: 'consume (near-intents with 1Click)',
      type: 'consume',
      bridgeInProvider: 'near-intents',
      hasOneClick: true,
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: true, from: 'none', to: 'none' }
    },
    {
      label: 'consume (near-intents without 1Click)',
      type: 'consume',
      bridgeInProvider: 'near-intents',
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'none', to: 'none' }
    },
    {
      label: 'execute',
      type: 'execute',
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'secondary', to: 'account' }
    },
    {
      label: 'bridged-send (active)',
      type: 'bridged-send',
      expected: { bridgeClaim: true, inboundBridge: false, oneClick: false, from: 'account', to: 'none' }
    },
    {
      label: 'bridged-send (stamped cancel)',
      type: 'bridged-send',
      isCancelled: true,
      isUnconfirmed: true,
      expected: { bridgeClaim: true, inboundBridge: false, oneClick: false, from: 'account', to: 'none' }
    },
    {
      label: 'bridged-send (unstamped cancel)',
      type: 'bridged-send',
      isCancelled: true,
      isUnconfirmed: false,
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'account', to: 'secondary' }
    },
    {
      label: 'bridged-send (recovered)',
      type: 'bridged-send',
      guardianRecovered: true,
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'account', to: 'secondary' }
    },
    {
      label: 'bridged-send (near-intents with 1Click)',
      type: 'bridged-send',
      bridgeProvider: 'near-intents',
      hasOneClick: true,
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: true, from: 'account', to: 'secondary' }
    },
    {
      label: 'bridged-send (near-intents without 1Click)',
      type: 'bridged-send',
      bridgeProvider: 'near-intents',
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'account', to: 'secondary' }
    },
    {
      label: 'bridged-receive (legacy undefined provider)',
      type: 'bridged-receive',
      expected: { bridgeClaim: false, inboundBridge: true, oneClick: false, from: 'none', to: 'none' }
    },
    {
      label: 'bridged-receive (epoch)',
      type: 'bridged-receive',
      bridgeInProvider: 'epoch',
      expected: { bridgeClaim: false, inboundBridge: true, oneClick: false, from: 'none', to: 'none' }
    },
    {
      label: 'bridged-receive (agglayer)',
      type: 'bridged-receive',
      bridgeInProvider: 'agglayer',
      expected: { bridgeClaim: false, inboundBridge: true, oneClick: false, from: 'none', to: 'none' }
    },
    {
      label: 'bridged-receive (usdcx)',
      type: 'bridged-receive',
      bridgeInProvider: 'usdcx',
      expected: { bridgeClaim: false, inboundBridge: true, oneClick: false, from: 'none', to: 'none' }
    },
    {
      label: 'bridged-receive (near-intents with 1Click)',
      type: 'bridged-receive',
      bridgeInProvider: 'near-intents',
      hasOneClick: true,
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: true, from: 'none', to: 'none' }
    },
    {
      label: 'bridged-receive (near-intents without 1Click)',
      type: 'bridged-receive',
      bridgeInProvider: 'near-intents',
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'none', to: 'none' }
    },
    {
      label: 'earn-deposit',
      type: 'earn-deposit',
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'account', to: 'secondary' }
    },
    {
      label: 'earn-withdraw',
      type: 'earn-withdraw',
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'secondary', to: 'account' }
    },
    {
      label: 'switch-guardian',
      type: 'switch-guardian',
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'none', to: 'none' }
    },
    {
      label: 'replace-hot-key',
      type: 'replace-hot-key',
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'none', to: 'none' }
    },
    {
      label: 'swap',
      type: 'swap',
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'secondary', to: 'account' }
    },
    {
      label: 'update-procedure-threshold',
      type: 'update-procedure-threshold',
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'none', to: 'none' }
    },
    {
      label: 'send (near-intents cancelled)',
      type: 'send',
      hasOneClick: true,
      isCancelled: true,
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'account', to: 'secondary' }
    },
    {
      label: 'bridged-send (near-intents cancelled)',
      type: 'bridged-send',
      bridgeProvider: 'near-intents',
      hasOneClick: true,
      isCancelled: true,
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'account', to: 'secondary' }
    },
    {
      label: 'bridged-send (near-intents guardian-recovered)',
      type: 'bridged-send',
      bridgeProvider: 'near-intents',
      hasOneClick: true,
      guardianRecovered: true,
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: false, from: 'account', to: 'secondary' }
    },
    {
      label: 'bridged-send (near-intents unconfirmed cancelled)',
      type: 'bridged-send',
      bridgeProvider: 'near-intents',
      hasOneClick: true,
      isCancelled: true,
      isUnconfirmed: true,
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: true, from: 'account', to: 'secondary' }
    },
    {
      label: 'send with outbound 1Click tracking',
      type: 'send',
      hasOneClick: true,
      oneClickDirection: 'miden-to-evm',
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: true, from: 'account', to: 'none' }
    },
    {
      label: 'bridged-send (near-intents with outbound 1Click)',
      type: 'bridged-send',
      bridgeProvider: 'near-intents',
      hasOneClick: true,
      oneClickDirection: 'miden-to-evm',
      expected: { bridgeClaim: false, inboundBridge: false, oneClick: true, from: 'account', to: 'none' }
    }
  ])(
    'selects explicit sections and address roles for $label',
    ({
      type,
      bridgeProvider,
      bridgeInProvider,
      hasOneClick,
      oneClickDirection,
      isCancelled,
      isUnconfirmed,
      guardianRecovered,
      expected
    }) => {
      const entry: IHistoryEntry = {
        key: 'policy-entry',
        address: 'account',
        timestamp: 0,
        type: HistoryEntryType.CompletedTransaction,
        txType: type,
        bridgeProvider,
        bridgeInProvider,
        isCancelled,
        isUnconfirmed,
        guardianRecovered,
        oneClickTracking: hasOneClick
          ? oneClickDirection === 'miden-to-evm'
            ? { ...policyOneClickTracking, direction: 'miden-to-evm' }
            : policyOneClickTracking
          : undefined
      };

      expect(getHistoryDetailsSectionPolicy(entry)).toEqual(expected);
    }
  );

  it('falls back to outbound transfer details when a persisted row has no txType and message is Sent', async () => {
    setMockRow({ ...baseSendTx, type: undefined, displayMessage: 'Sent' });
    await renderAndLoad();

    expect(rowByLabel('from')!.querySelector('[data-testid="address-chip"]')).toHaveAttribute('data-address', 'acct-A');
    expect(rowByLabel('to')!.querySelector('[data-testid="address-chip"]')).toHaveAttribute('data-address', 'acct-B');
    expect(sectionByTitle('bridgeDetails')).toBeUndefined();
    expect(screen.queryByTestId('one-click-history-details')).not.toBeInTheDocument();
  });

  it('falls back to inbound transfer details when a persisted row has no txType and message is not Sent', async () => {
    setMockRow({ ...baseSendTx, type: undefined, displayMessage: 'Received' });
    await renderAndLoad();

    expect(rowByLabel('from')!.querySelector('[data-testid="address-chip"]')).toHaveAttribute('data-address', 'acct-B');
    expect(rowByLabel('to')!.querySelector('[data-testid="address-chip"]')).toHaveAttribute('data-address', 'acct-A');
    expect(sectionByTitle('bridgeDetails')).toBeUndefined();
    expect(screen.queryByTestId('one-click-history-details')).not.toBeInTheDocument();
  });

  it('uses only the Command workbench header when reopening the original receipt', async () => {
    setMockRow(baseSendTx);
    render(
      <FlowPresentationProvider value="command">
        <CommandWorkbench route={{ kind: 'operation', id: 'tx-1' }} container={document.body}>
          <HistoryDetails transactionId="tx-1" />
        </CommandWorkbench>
      </FlowPresentationProvider>
    );
    await flush();
    expect(screen.getByTestId('command-workbench')).toBeInTheDocument();
    expect(screen.queryByTestId('screen-header')).not.toBeInTheDocument();
    expect(screen.getByTestId('status-pill')).toHaveAttribute('data-status', String(STATUS_COMPLETED));
  });

  it('opens an original Command receipt with exactly one row subscription', async () => {
    setMockRow(baseSendTx);
    render(
      <FlowPresentationProvider value="command">
        <CommandWorkbench route={{ kind: 'operation', id: 'tx-1' }} container={document.body}>
          <HistoryDetails transactionId="tx-1" />
        </CommandWorkbench>
      </FlowPresentationProvider>
    );
    await flush();
    expect(screen.getByTestId('status-pill')).toHaveAttribute('data-status', String(STATUS_COMPLETED));
    expect(mockRowSubscriptionStart).toHaveBeenCalledTimes(1);
    expect(mockRowSubscriptionStart).toHaveBeenCalledWith('tx-1');
  });

  it('keeps an unknown Command receipt in the original detail error boundary without retry actions', async () => {
    mockRow = undefined;
    render(
      <FlowPresentationProvider value="command">
        <CommandWorkbench route={{ kind: 'operation', id: 'missing-id' }} container={document.body}>
          <HistoryDetails transactionId="missing-id" />
        </CommandWorkbench>
      </FlowPresentationProvider>
    );
    await flush();
    expect(screen.getByText('historyDetailsLoadError')).toBeInTheDocument();
    expect(screen.queryByTestId('history-retry-button')).not.toBeInTheDocument();
    expect(mockRowSubscriptionStart).toHaveBeenCalledTimes(1);
    expect(mockRowSubscriptionStart).toHaveBeenCalledWith('missing-id');
  });

  const setOneClickHistoryRow = (
    originBlockchain = 'eth',
    destinationBlockchain = 'miden',
    direction: 'evm-to-miden' | 'miden-to-evm' = 'evm-to-miden',
    phase: IOneClickPhase = 'arriving',
    chains?: { id: string; name: string; addressKind: string; tokens: [] }[],
    bridgedSend = false,
    overrides: { oneClick?: Record<string, unknown>; extraInputs?: Record<string, unknown> } = {}
  ) => {
    const outbound = direction === 'miden-to-evm';
    const originAssetId = outbound ? 'miden-usdc' : 'usdc';
    const destinationAssetId = outbound ? 'usdc' : 'miden-usdc';
    const rowType = (() => {
      if (!outbound) return 'bridged-receive';
      return bridgedSend ? 'bridged-send' : 'send';
    })();
    setMockRow({
      ...baseSendTx,
      id: 'one-click-history',
      type: rowType,
      extraInputs: {
        provider: 'near-intents',
        sourceAddress: '0xrefund-address',
        sourceChainId: 1,
        phase: 'submitting',
        oneClick: {
          direction,
          request: {
            amount: '1000000',
            originAsset: originAssetId,
            destinationAsset: destinationAssetId,
            refundTo: outbound ? 'account' : 'refund',
            recipient: outbound ? '0x0000000000000000000000000000000000000001' : 'account',
            deadline: '2026-10-22T12:00:00.000Z',
            slippageTolerance: 100
          },
          quote: {
            correlationId: 'correlation',
            timestamp: '2026-10-22T11:00:00.000Z',
            signature: 'signature',
            quoteRequest: {
              dry: false,
              swapType: 'EXACT_INPUT',
              slippageTolerance: 100,
              originAsset: originAssetId,
              depositType: 'ORIGIN_CHAIN',
              destinationAsset: destinationAssetId,
              amount: '1000000',
              refundTo: outbound ? 'account' : 'refund',
              refundType: 'ORIGIN_CHAIN',
              recipient: outbound ? '0x0000000000000000000000000000000000000001' : 'account',
              recipientType: 'DESTINATION_CHAIN',
              deadline: '2026-10-22T12:00:00.000Z'
            },
            quote: {
              amountIn: '1000000',
              amountInFormatted: '1',
              amountInUsd: '1',
              minAmountIn: '1000000',
              amountOut: '250000000',
              amountOutFormatted: '250',
              amountOutUsd: '250',
              minAmountOut: '240000000',
              depositAddress: 'deposit',
              deadline: '2026-10-22T12:00:00.000Z',
              timeEstimate: 30
            }
          },
          config: {
            serviceUrl: 'https://service.example',
            midenAssets: [{ assetId: 'miden-usdc', faucetId: 'faucet', decimals: 6 }],
            ...(chains === undefined ? {} : { chains })
          },
          network: 'mainnet',
          accountId: 'account',
          accountAddress: 'account',
          faucetId: 'faucet',
          amount: '245000000',
          originAsset: {
            assetId: originAssetId,
            blockchain: originBlockchain,
            symbol: outbound ? 'MID' : 'USDC',
            decimals: 6
          },
          destinationAsset: {
            assetId: destinationAssetId,
            blockchain: destinationBlockchain,
            symbol: outbound ? 'USDC' : 'MUSDC',
            decimals: 6
          },
          phase,
          depositAddress: 'deposit',
          providerStatus: 'SUCCESS',
          updatedAt: Date.now(),
          statusResponse: {
            correlationId: 'correlation',
            quoteResponse: { signature: 'signature' },
            status: 'SUCCESS',
            updatedAt: '2026-10-22T11:01:00.000Z',
            swapDetails: {
              intentHashes: [],
              nearTxHashes: [],
              amountIn: '1000000',
              amountOut: '245000000',
              depositedAmount: '1000000',
              originChainTxHashes: [],
              destinationChainTxHashes: []
            }
          },
          ...overrides.oneClick
        },
        // A new NEAR Intents send is a `bridged-send` row: it names the recipient and pays the deposit address.
        ...(bridgedSend
          ? {
              destinationAddress: '0x0000000000000000000000000000000000000001',
              destinationNetwork: 1,
              claimStatus: 'pending'
            }
          : {}),
        ...overrides.extraInputs
      },
      ...(bridgedSend ? { secondaryAccountId: 'mm1depositaddress' } : {})
    });
  };
  it.each([
    ['KNOWN_DEPOSIT_TX', 'known-deposit-tx', 'oneClickStatusKnownDepositTx'],
    ['REFUNDED', 'refunded', 'oneClickStatusRefunded'],
    ['FAILED', 'failed', 'oneClickStatusFailed']
  ] as const)('shows the saved %s provider outcome for a deposit', async (providerStatus, phase, statusLabel) => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(ONE_CLICK_FIXTURE_DEADLINE - 1);
    try {
      const refundReason = 'Deposit amount did not meet the minimum';
      setOneClickHistoryRow('eth', 'miden', 'evm-to-miden', phase, undefined, false, {
        oneClick: {
          providerStatus,
          ...(providerStatus === 'REFUNDED'
            ? {
                statusResponse: {
                  correlationId: 'correlation',
                  status: providerStatus,
                  swapDetails: {
                    refundedAmount: '400000',
                    refundReason,
                    originChainTxHashes: [],
                    destinationChainTxHashes: []
                  }
                }
              }
            : {})
        }
      });

      await renderAndLoad({ transactionId: 'one-click-history' });

      expect(rowByLabel('oneClickProviderStatus')).toHaveTextContent(statusLabel);
      const openDeposit = screen.queryByTestId('history-near-intents-deposit-button');
      expect(openDeposit !== null).toBe(providerStatus === 'KNOWN_DEPOSIT_TX');
      expect(rowByLabel('oneClickRefundAmount')?.textContent?.includes('0.4 USDC') ?? false).toBe(
        providerStatus === 'REFUNDED'
      );
      expect(rowByLabel('oneClickFailureReason')?.textContent?.includes(refundReason) ?? false).toBe(
        providerStatus === 'REFUNDED'
      );
    } finally {
      now.mockRestore();
    }
  });

  it('formats persisted 1Click amounts with their asset decimals and shows the friendly origin network name', async () => {
    setOneClickHistoryRow();
    (formatAmount as jest.Mock).mockClear();

    await renderAndLoad({ transactionId: 'one-click-history' });

    expect(screen.getByTestId('one-click-history-details')).toBeInTheDocument();
    expect(sectionByTitle('bridgeDetails')).toBeUndefined();
    expect(rowByLabel('route')).toHaveTextContent('bridgeRouteNearIntents');
    expect(rowByLabel('noteId')).toBeUndefined();
    expect(rowByLabel('from')).toBeUndefined();
    const linkHosts = screen
      .getAllByRole('link')
      .map(link => link.getAttribute('href'))
      .filter((href): href is string => href !== null)
      .map(href => new URL(href, 'https://wallet.invalid').hostname);
    expect(linkHosts.some(host => host === 'etherscan.io' || host.endsWith('.etherscan.io'))).toBe(false);
    const details = screen.getAllByTestId('detail-row');
    expect(details.find(row => row.getAttribute('data-label') === 'oneClickOriginNetwork')).toHaveTextContent(
      'Ethereum'
    );
    expect(formatAmount).toHaveBeenCalledWith(245000000n, 6);
    expect(rowByLabel('oneClickMinimumOutput')).toHaveTextContent('240 MUSDC');
    expect(rowByLabel('oneClickDepositAmount')).toHaveTextContent(/^1 USDC$/);
  });

  it('shows the friendly destination network name', async () => {
    setOneClickHistoryRow();
    await renderAndLoad({ transactionId: 'one-click-history' });
    const details = screen.getAllByTestId('detail-row');
    expect(details.find(row => row.getAttribute('data-label') === 'oneClickDestinationNetwork')).toHaveTextContent(
      'Miden'
    );
  });

  it('does not show Miden delivery status for an outbound swap reported successful', async () => {
    setOneClickHistoryRow('miden', 'eth', 'miden-to-evm');

    await renderAndLoad({ transactionId: 'one-click-history' });

    expect(screen.getByTestId('one-click-history-details')).toBeInTheDocument();
    expect(screen.queryByText('oneClickDeliveryArriving')).not.toBeInTheDocument();
    expect(
      screen.getAllByTestId('detail-row').some(row => row.getAttribute('data-label') === 'oneClickDeliveryStatus')
    ).toBe(false);
  });

  it('shows the friendly Arbitrum label for the arb route ID', async () => {
    setOneClickHistoryRow('arb');
    await renderAndLoad({ transactionId: 'one-click-history' });
    const details = screen.getAllByTestId('detail-row');
    expect(details.find(row => row.getAttribute('data-label') === 'oneClickOriginNetwork')).toHaveTextContent(
      'Arbitrum'
    );
  });

  it('shows the friendly Optimism label for the op route ID', async () => {
    setOneClickHistoryRow('op');
    await renderAndLoad({ transactionId: 'one-click-history' });
    const details = screen.getAllByTestId('detail-row');
    expect(details.find(row => row.getAttribute('data-label') === 'oneClickOriginNetwork')).toHaveTextContent(
      'Optimism'
    );
  });

  it.each<IOneClickPhase>(['pending-deposit', 'known-deposit-tx', 'incomplete-deposit', 'processing'])(
    'opens the deposit page of an inbound 1Click row in the %s phase',
    async phase => {
      // Before the quote deadline of the fixture: a waiting deposit past it shows as expired.
      const now = jest.spyOn(Date, 'now').mockReturnValue(ONE_CLICK_FIXTURE_DEADLINE - 60_000);
      try {
        setOneClickHistoryRow('eth', 'miden', 'evm-to-miden', phase);
        await renderAndLoad({ transactionId: 'one-click-history' });

        fireEvent.click(screen.getByTestId('history-near-intents-deposit-button'));

        expect(mockNavigate).toHaveBeenCalledWith('/receive/near-intents/one-click-history');
      } finally {
        now.mockRestore();
      }
    }
  );

  describe('an inbound NEAR Intents deposit and its deadline (#2514)', () => {
    let now: jest.SpyInstance<number, []> | undefined;
    afterEach(() => now?.mockRestore());

    const setDeposit = (phase: IOneClickPhase, depositedAmount?: string, originTransactionHash?: string) =>
      setOneClickHistoryRow('eth', 'miden', 'evm-to-miden', phase, undefined, false, {
        extraInputs: { outputAmount: '245', outputSymbol: 'MUSDC' },
        oneClick: {
          depositMemo: 'memo-1',
          originTransactionHash,
          providerStatus: phase === 'incomplete-deposit' ? 'INCOMPLETE_DEPOSIT' : 'PENDING_DEPOSIT',
          statusResponse:
            depositedAmount === undefined
              ? undefined
              : {
                  correlationId: 'correlation',
                  quoteResponse: { signature: 'signature' },
                  status: 'INCOMPLETE_DEPOSIT',
                  updatedAt: '2026-10-22T11:01:00.000Z',
                  swapDetails: {
                    intentHashes: [],
                    nearTxHashes: [],
                    depositedAmount,
                    originChainTxHashes: [],
                    destinationChainTxHashes: []
                  }
                }
        }
      });

    it('shows a waiting deposit with its amount, address, memo and button before the deadline', async () => {
      now = jest.spyOn(Date, 'now').mockReturnValue(ONE_CLICK_FIXTURE_DEADLINE - 1);
      setDeposit('pending-deposit');
      await renderAndLoad({ transactionId: 'one-click-history' });

      expect(screen.getByTestId('history-status-pill')).toHaveTextContent('oneClickStatusPendingDeposit');
      expect(rowByLabel('oneClickProviderStatus')).toHaveTextContent('oneClickStatusPendingDeposit');
      expect(rowByLabel('oneClickOutputAmount')).toHaveTextContent('250 MUSDC');
      expect(rowByLabel('oneClickMinimumOutput')).toHaveTextContent('240 MUSDC');
      expect(rowByLabel('oneClickDepositAddress')).toHaveTextContent('deposit');
      expect(rowByLabel('oneClickDepositMemo')).toHaveTextContent('memo-1');
      expect(screen.getByTestId('history-near-intents-deposit-button')).toBeInTheDocument();
      expect(screen.getByTestId('deposit-hero')).toHaveTextContent('nearIntentsDepositTitle245 MUSDC');
      expect(screen.getByText('depositSendFrom_1 USDC_Ethereum')).toBeInTheDocument();
      // The address is what the user came for, so it is not folded away.
      expect(screen.getByTestId('detail-disclosure').contains(rowByLabel('oneClickDepositAddress') ?? null)).toBe(
        false
      );
      expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    });

    it('shows an expired deposit from the deadline with no amount, address, memo or button', async () => {
      now = jest.spyOn(Date, 'now').mockReturnValue(ONE_CLICK_FIXTURE_DEADLINE);
      setDeposit('pending-deposit');
      await renderAndLoad({ transactionId: 'one-click-history' });

      expect(screen.getByTestId('history-status-pill')).toHaveTextContent('statusExpired');
      expect(rowByLabel('oneClickProviderStatus')).toHaveTextContent('statusExpired');
      expect(rowByLabel('oneClickDepositAddress')).toBeUndefined();
      expect(rowByLabel('oneClickDepositMemo')).toBeUndefined();
      expect(screen.queryByTestId('history-near-intents-deposit-button')).not.toBeInTheDocument();
      expect(screen.queryByText(/245/)).not.toBeInTheDocument();
      expect(screen.getByTestId('deposit-hero')).toHaveTextContent('nearIntentsDepositTitle1 USDC');
      expect(['oneClickOutputAmount', 'oneClickMinimumOutput'].filter(label => rowByLabel(label))).toEqual([]);
      expect(screen.queryByText(/historyDetailsFiatApprox/)).not.toBeInTheDocument();
      expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    });

    it.each([ONE_CLICK_FIXTURE_DEADLINE - 1, ONE_CLICK_FIXTURE_DEADLINE])(
      'keeps a legacy deposit with a known origin transaction open without showing payment instructions at %s',
      async time => {
        now = jest.spyOn(Date, 'now').mockReturnValue(time);
        const originHash = `0x${'a'.repeat(64)}`;
        const explorerUrl = `https://etherscan.io/tx/${originHash}`;
        setOneClickHistoryRow('eth', 'miden', 'evm-to-miden', 'pending-deposit', undefined, false, {
          extraInputs: { outputAmount: '245', outputSymbol: 'MUSDC' },
          oneClick: {
            depositMemo: 'memo-1',
            originTransactionHash: originHash,
            providerStatus: 'PENDING_DEPOSIT',
            statusResponse: {
              correlationId: 'correlation',
              quoteResponse: { signature: 'signature' },
              status: 'PENDING_DEPOSIT',
              updatedAt: '2026-10-22T11:01:00.000Z',
              swapDetails: {
                intentHashes: [],
                nearTxHashes: [],
                amountOut: '250000000',
                depositedAmount: '1000000',
                refundedAmount: '400000',
                originChainTxHashes: [{ hash: originHash, explorerUrl }],
                destinationChainTxHashes: []
              }
            }
          }
        });
        await renderAndLoad({ transactionId: 'one-click-history' });

        expect(screen.getByTestId('history-status-pill')).toHaveTextContent(/^pending$/);
        expect(rowByLabel('oneClickDepositAddress')).toBeUndefined();
        expect(rowByLabel('oneClickDepositMemo')).toBeUndefined();
        expect(rowByLabel('oneClickProviderStatus')).toHaveTextContent('oneClickStatusPendingDeposit');
        expect(screen.getByTestId('history-near-intents-deposit-button')).toBeInTheDocument();
        expect(screen.getByTestId('deposit-hero')).toHaveTextContent('245 MUSDC');
        expect(screen.getByText('depositYouSentFrom_1 USDC_Ethereum')).toBeInTheDocument();
        expect(rowByLabel('oneClickMinimumOutput')).toHaveTextContent('240 MUSDC');
        expect(rowByLabel('oneClickOutputAmount')).toHaveTextContent('250 MUSDC');
        expect(rowByLabel('oneClickDepositAmount')).toHaveTextContent('1 USDC');
        expect(rowByLabel('oneClickRefundAmount')).toHaveTextContent('0.4 USDC');
        expect(rowByLabel('oneClickOriginTransaction')?.querySelector('a')).toHaveAttribute('href', explorerUrl);
      }
    );

    it('shows the deposited part of an incomplete deposit as a progress bar under the hero', async () => {
      now = jest.spyOn(Date, 'now').mockReturnValue(ONE_CLICK_FIXTURE_DEADLINE + 60_000);
      setDeposit('incomplete-deposit', '400000', `0x${'a'.repeat(64)}`);
      await renderAndLoad({ transactionId: 'one-click-history' });

      const bar = screen.getByRole('progressbar');
      expect(bar).toHaveAttribute('aria-valuenow', '40');
      expect(bar).toHaveAttribute('aria-valuetext', 'swapProgressPercent_40');
      expect(screen.getByTestId('near-intents-deposit-progress')).toHaveTextContent(
        'oneClickDepositProgress_0.4_1_USDC'
      );
      expect(screen.getByTestId('near-intents-deposit-progress-fill')).toHaveClass('bg-tx-bridge');
      // The bar sits after the hero and before the first detail section, whose first row is the status.
      const hero = screen.getByTestId('deposit-hero');
      const pill = screen.getByTestId('history-status-pill');
      const firstSection = sectionByTitle('transferDetails');
      expect(hero.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(firstSection).toBeDefined();
      expect(bar.compareDocumentPosition(firstSection ?? bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      // An incomplete deposit still waits for the rest: Waiting for deposit, with its address and Deposit amount.
      expect(pill).toHaveTextContent('oneClickStatusPendingDeposit');
      expect(rowByLabel('oneClickDepositAmount')).toHaveTextContent('0.4 USDC');
      expect(rowByLabel('oneClickDepositAddress')).toHaveTextContent('deposit');
      expect(rowByLabel('oneClickDepositMemo')).toHaveTextContent('memo-1');
      expect(screen.getByTestId('history-near-intents-deposit-button')).toBeInTheDocument();
    });

    it('leads with what arrived, with the sent amount rounded under it and in full in the folded part', async () => {
      setOneClickHistoryRow('eth', 'miden', 'evm-to-miden', 'delivered', undefined, false, {
        extraInputs: { phase: 'received' },
        oneClick: {
          amount: '1278904411',
          quote: {
            quote: { amountIn: '1284537219', amountOut: '1278900000', minAmountOut: '1272100000' }
          },
          statusResponse: {
            swapDetails: {
              amountOut: '1278904411',
              depositedAmount: '1284537219',
              originChainTxHashes: [{ hash: '0xorigin', explorerUrl: '' }],
              destinationChainTxHashes: [{ hash: '0xdestination', explorerUrl: '' }]
            }
          }
        }
      });
      await renderAndLoad({ transactionId: 'one-click-history' });

      expect(screen.getByTestId('deposit-hero')).toHaveTextContent('youDeposited1278.9 MUSDC');
      expect(screen.getByText('depositYouSentFrom_1284.54 USDC_Ethereum')).toBeInTheDocument();
      expect(screen.getAllByTestId('history-status-pill')).toHaveLength(1);
      expect(rowByLabel('status')).toHaveTextContent('confirmed');
      // The headline says it, in the user's word: no row says it was received.
      expect(rowByLabel('received')).toBeUndefined();
      const fold = screen.getByTestId('detail-disclosure');
      expect(fold).toHaveAttribute('data-open', 'false');
      expect(fold.contains(rowByLabel('oneClickOriginTransaction') ?? null)).toBe(false);
      expect(fold.contains(rowByLabel('nearIntentsDestinationTransaction') ?? null)).toBe(true);
      expect(fold.contains(rowByLabel('oneClickDepositAmount') ?? null)).toBe(true);
      expect(rowByLabel('oneClickDepositAmount')).toHaveTextContent('1284.537219 USDC');
    });

    it('shows no bar for a delivered deposit', async () => {
      now = jest.spyOn(Date, 'now').mockReturnValue(ONE_CLICK_FIXTURE_DEADLINE - 1);
      setDeposit('delivered', '1000000');
      await renderAndLoad({ transactionId: 'one-click-history' });

      expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    });
  });

  it.each<IOneClickPhase>(['arriving', 'delivered', 'refunded', 'failed', 'expired'])(
    'offers no deposit page for an inbound 1Click row in the %s phase, after 1Click reports the result',
    async phase => {
      setOneClickHistoryRow('eth', 'miden', 'evm-to-miden', phase);
      await renderAndLoad({ transactionId: 'one-click-history' });

      expect(screen.getByTestId('one-click-history-details')).toBeInTheDocument();
      expect(screen.queryByTestId('history-near-intents-deposit-button')).not.toBeInTheDocument();
    }
  );

  it('offers no deposit page for an outbound 1Click row', async () => {
    setOneClickHistoryRow('miden', 'eth', 'miden-to-evm', 'pending-deposit');
    await renderAndLoad({ transactionId: 'one-click-history' });

    expect(screen.getByTestId('one-click-history-details')).toBeInTheDocument();
    expect(screen.queryByTestId('history-near-intents-deposit-button')).not.toBeInTheDocument();
  });

  it.each([
    ['sol', 'Solana', 'solana'],
    ['btc', 'Bitcoin', 'bitcoin'],
    ['near', 'NEAR', 'near']
  ])(
    'names the %s destination of a NEAR Intents send by the chain name in its stored config',
    async (id, name, kind) => {
      setOneClickHistoryRow('miden', id, 'miden-to-evm', 'processing', [{ id, name, addressKind: kind, tokens: [] }]);
      await renderAndLoad({ transactionId: 'one-click-history' });
      expect(screen.getByText(new RegExp(`^bridgeYouSentTo_.*_${name}$`))).toBeInTheDocument();
    }
  );

  describe('a NEAR Intents send', () => {
    // A new send is a `bridged-send` row with provider `near-intents`; an older build stored a `send` row.
    const statusText = () => screen.getByTestId('near-intents-send-status').textContent;

    it.each<[IOneClickPhase, string]>([
      ['depositing', 'nearIntentsSendStatusSending'],
      ['known-deposit-tx', 'oneClickStatusKnownDepositTx'],
      ['pending-deposit', 'oneClickStatusPendingDeposit'],
      ['incomplete-deposit', 'oneClickStatusIncompleteDeposit'],
      ['processing', 'oneClickStatusProcessing'],
      ['arriving', 'nearIntentsSendStatusDelivered'],
      ['delivered', 'nearIntentsSendStatusDelivered'],
      ['refunded', 'oneClickStatusRefunded'],
      ['failed', 'oneClickStatusFailed'],
      ['expired', 'nearIntentsSendStatusExpired']
    ])('shows a live delivery status for the %s phase', async (phase, status) => {
      setOneClickHistoryRow('miden', 'eth', 'miden-to-evm', phase, undefined, true);
      await renderAndLoad({ transactionId: 'one-click-history' });

      expect(statusText()).toBe(status);
    });

    it.each(['bridged-send', 'send'])(
      'shows the recipient and the 1Click rows, and no Epoch or Agglayer claim, for a %s row',
      async shape => {
        setOneClickHistoryRow(
          'miden',
          'sol',
          'miden-to-evm',
          'processing',
          [{ id: 'sol', name: 'Solana', addressKind: 'solana', tokens: [] }],
          shape === 'bridged-send'
        );
        await renderAndLoad({ transactionId: 'one-click-history' });

        expect(screen.getByTestId('one-click-history-details')).toBeInTheDocument();
        expect(
          screen.getAllByTestId('detail-row').find(row => row.getAttribute('data-label') === 'to')
        ).toHaveTextContent('0x0000000000000000000000000000000000000001');
        expect(screen.getByText(/^bridgeYouSentTo_.*_Solana$/)).toBeInTheDocument();
        expect(screen.queryByTestId('bridge-claim-section')).not.toBeInTheDocument();
        // The sent amount comes from the row's own quote and Miden asset, not the faucet metadata.
        expect(document.body.textContent).toContain('MID');
      }
    );
  });

  const detailRow = (label: string): HTMLElement | null =>
    screen.getAllByTestId('detail-row').find(row => row.getAttribute('data-label') === label) ?? null;

  it('opens a NEAR Intents send as its receipt: what arrives, the main rows, and the rest folded', async () => {
    setOneClickHistoryRow('miden', 'eth', 'miden-to-evm', 'processing', undefined, true);
    await renderAndLoad({ transactionId: 'one-click-history' });

    const hero = screen.getByTestId('bridged-hero');
    // On its way: it says "You bridged" only once it arrived.
    expect(hero).toHaveTextContent(/^bridging245 USDC$/);
    const fold = screen.getByTestId('detail-disclosure');
    expect(fold).toHaveAttribute('data-title', 'moreDetails');
    expect(fold).toHaveAttribute('data-open', 'false');
    // The status is the first row, once, and not also a pill in the hero.
    expect(screen.getAllByTestId('history-status-pill')).toHaveLength(1);
    expect(screen.getAllByTestId('detail-row')[0]).toHaveAttribute('data-label', 'status');
    // The line under the amount names the network, so no row does.
    expect(detailRow('destinationNetwork')).toBeNull();
    for (const label of ['date', 'to', 'oneClickMinimumReceived']) {
      expect(detailRow(label)).not.toBeNull();
      expect(fold).not.toContainElement(detailRow(label));
    }
    for (const label of ['route', 'from', 'oneClickProviderStatus', 'nearIntentsSendDeliveryStatus', 'amountSent']) {
      expect(fold).toContainElement(detailRow(label));
    }
  });

  it.each<IOneClickPhase>(['refunded', 'failed', 'expired'])(
    'never says a %s NEAR Intents send was bridged, and promises no minimum',
    async phase => {
      setOneClickHistoryRow('miden', 'eth', 'miden-to-evm', phase, undefined, true);
      await renderAndLoad({ transactionId: 'one-click-history' });

      const hero = screen.getByTestId('bridged-hero');
      expect(hero).not.toHaveTextContent('youBridged');
      // What was sent, not what would have arrived.
      expect(hero).toHaveTextContent('MID');
      expect(hero).not.toHaveTextContent('USDC');
      expect(screen.getAllByTestId('history-status-pill')).toHaveLength(1);
      expect(screen.getByTestId('detail-disclosure')).toContainElement(detailRow('oneClickMinimumReceived'));
    }
  );

  it('keeps the translated label of a known chain before the name in the stored config', async () => {
    setOneClickHistoryRow('miden', 'eth', 'miden-to-evm', 'processing', [
      { id: 'eth', name: 'Ethereum Mainnet', addressKind: 'evm', tokens: [] }
    ]);
    await renderAndLoad({ transactionId: 'one-click-history' });
    expect(screen.getByText(/^bridgeYouSentTo_.*_Ethereum$/)).toBeInTheDocument();
  });

  it('keeps an unknown route network visible as its raw ID', async () => {
    setOneClickHistoryRow('unknown-chain');
    await renderAndLoad({ transactionId: 'one-click-history' });
    const details = screen.getAllByTestId('detail-row');
    expect(details.find(row => row.getAttribute('data-label') === 'oneClickOriginNetwork')).toHaveTextContent(
      'unknown-chain'
    );
  });

  it('renders an outbound near-intents bridged-send row with 1Click details, destination address, and no claim section', async () => {
    setMockRow({
      ...baseSendTx,
      id: 'one-click-bridged-send',
      type: 'bridged-send',
      secondaryAccountId: 'mtst1depositaddr',
      extraInputs: {
        provider: 'near-intents',
        destinationAddress: 'So1anaRecipient11111111111111111111111111111',
        destinationNetwork: -1,
        destinationChain: { id: 'sol', name: 'Solana' },
        sourceFaucetId: 'faucet',
        claimStatus: 'not-applicable',
        outputAmount: '250',
        outputSymbol: 'USDC',
        oneClick: {
          direction: 'miden-to-evm',
          request: {
            amount: '1000000',
            originAsset: 'miden-usdc',
            destinationAsset: 'sol-usdc',
            refundTo: 'acct-A',
            recipient: 'So1anaRecipient11111111111111111111111111111',
            deadline: '2026-10-22T12:00:00.000Z',
            slippageTolerance: 100
          },
          quote: {
            correlationId: 'correlation',
            timestamp: '2026-10-22T11:00:00.000Z',
            signature: 'signature',
            quoteRequest: {
              dry: false,
              swapType: 'EXACT_INPUT',
              slippageTolerance: 100,
              originAsset: 'miden-usdc',
              depositType: 'ORIGIN_CHAIN',
              destinationAsset: 'sol-usdc',
              amount: '1000000',
              refundTo: 'acct-A',
              refundType: 'ORIGIN_CHAIN',
              recipient: 'So1anaRecipient11111111111111111111111111111',
              recipientType: 'DESTINATION_CHAIN',
              deadline: '2026-10-22T12:00:00.000Z'
            },
            quote: {
              amountIn: '1000000',
              amountInFormatted: '1',
              amountInUsd: '1',
              minAmountIn: '1000000',
              amountOut: '250000000',
              amountOutFormatted: '250',
              amountOutUsd: '250',
              minAmountOut: '240000000',
              depositAddress: 'mtst1depositaddr',
              deadline: '2026-10-22T12:00:00.000Z',
              timeEstimate: 30
            }
          },
          config: {
            serviceUrl: 'https://service.example',
            midenAssets: [{ assetId: 'miden-usdc', faucetId: 'faucet', decimals: 6 }]
          },
          network: 'mainnet',
          accountId: 'acct-A',
          accountAddress: 'acct-A',
          faucetId: 'faucet',
          amount: '1000000',
          originAsset: { assetId: 'miden-usdc', blockchain: 'miden', symbol: 'MUSDC', decimals: 6 },
          destinationAsset: { assetId: 'sol-usdc', blockchain: 'sol', symbol: 'USDC', decimals: 6 },
          phase: 'processing',
          depositAddress: 'mtst1depositaddr',
          providerStatus: 'PROCESSING',
          updatedAt: Date.now()
        }
      }
    });

    await renderAndLoad({ transactionId: 'one-click-bridged-send' });

    expect(mockBridgeClaimSection).not.toHaveBeenCalled();
    expect(screen.getByTestId('one-click-history-details')).toBeInTheDocument();
    expect(screen.queryByTestId('history-near-intents-deposit-button')).not.toBeInTheDocument();
    expect(screen.getByTestId('history-status-pill')).toHaveTextContent('inProgress');
    const toRow = rowByLabel('to');
    expect(toRow).toBeDefined();
    expect(toRow).toHaveTextContent('So1ana');
    expect(toRow!.querySelector('a')).toBeNull();
  });

  it('renders a legacy send near-intents row with a single destination To row and no deposit address', async () => {
    setMockRow({
      ...baseSendTx,
      id: 'one-click-legacy-send',
      type: 'send',
      secondaryAccountId: 'mtst1depositaddr',
      extraInputs: {
        oneClick: {
          direction: 'miden-to-evm',
          request: {
            amount: '1000000',
            originAsset: 'miden-usdc',
            destinationAsset: 'sol-usdc',
            refundTo: 'acct-A',
            recipient: 'So1anaRecipient11111111111111111111111111111',
            deadline: '2026-10-22T12:00:00.000Z',
            slippageTolerance: 100
          },
          quote: {
            correlationId: 'correlation',
            timestamp: '2026-10-22T11:00:00.000Z',
            signature: 'signature',
            quoteRequest: {
              dry: false,
              swapType: 'EXACT_INPUT',
              slippageTolerance: 100,
              originAsset: 'miden-usdc',
              depositType: 'ORIGIN_CHAIN',
              destinationAsset: 'sol-usdc',
              amount: '1000000',
              refundTo: 'acct-A',
              refundType: 'ORIGIN_CHAIN',
              recipient: 'So1anaRecipient11111111111111111111111111111',
              recipientType: 'DESTINATION_CHAIN',
              deadline: '2026-10-22T12:00:00.000Z'
            },
            quote: {
              amountIn: '1000000',
              amountInFormatted: '1',
              amountInUsd: '1',
              minAmountIn: '1000000',
              amountOut: '250000000',
              amountOutFormatted: '250',
              amountOutUsd: '250',
              minAmountOut: '240000000',
              depositAddress: 'mtst1depositaddr',
              deadline: '2026-10-22T12:00:00.000Z',
              timeEstimate: 30
            }
          },
          config: {
            serviceUrl: 'https://service.example',
            midenAssets: [{ assetId: 'miden-usdc', faucetId: 'faucet', decimals: 6 }]
          },
          network: 'mainnet',
          accountId: 'acct-A',
          accountAddress: 'acct-A',
          faucetId: 'faucet',
          amount: '1000000',
          originAsset: { assetId: 'miden-usdc', blockchain: 'miden', symbol: 'MUSDC', decimals: 6 },
          destinationAsset: { assetId: 'sol-usdc', blockchain: 'sol', symbol: 'USDC', decimals: 6 },
          phase: 'processing',
          depositAddress: 'mtst1depositaddr',
          providerStatus: 'PROCESSING',
          updatedAt: Date.now()
        }
      }
    });

    await renderAndLoad({ transactionId: 'one-click-legacy-send' });

    const toRows = Array.from(document.querySelectorAll('[data-testid="detail-row"]')).filter(
      el => el.getAttribute('data-label') === 'to'
    );
    expect(toRows).toHaveLength(1);
    expect(toRows[0]).toHaveTextContent('So1ana');
    expect(toRows[0]).not.toHaveTextContent('mtst1depositaddr');
    expect(toRows[0]!.querySelector('a')).toBeNull();
  });

  it('shows the 1Click destination recipient in To when a legacy send near-intents row is cancelled', async () => {
    setMockRow({
      ...baseSendTx,
      id: 'cancelled-legacy-near-intents',
      type: 'send',
      status: STATUS_FAILED,
      error: USER_CANCELLED_TRANSACTION_REASON,
      secondaryAccountId: 'mtst1depositaddr',
      extraInputs: {
        oneClick: {
          direction: 'miden-to-evm',
          request: {
            amount: '1000000',
            originAsset: 'miden-usdc',
            destinationAsset: 'sol-usdc',
            refundTo: 'acct-A',
            recipient: 'So1anaRecipient11111111111111111111111111111',
            deadline: '2026-10-22T12:00:00.000Z',
            slippageTolerance: 100
          },
          quote: {
            correlationId: 'correlation',
            timestamp: '2026-10-22T11:00:00.000Z',
            signature: 'signature',
            quoteRequest: {
              dry: false,
              swapType: 'EXACT_INPUT',
              slippageTolerance: 100,
              originAsset: 'miden-usdc',
              depositType: 'ORIGIN_CHAIN',
              destinationAsset: 'sol-usdc',
              amount: '1000000',
              refundTo: 'acct-A',
              refundType: 'ORIGIN_CHAIN',
              recipient: 'So1anaRecipient11111111111111111111111111111',
              recipientType: 'DESTINATION_CHAIN',
              deadline: '2026-10-22T12:00:00.000Z'
            },
            quote: {
              amountIn: '1000000',
              amountInFormatted: '1',
              amountInUsd: '1',
              minAmountIn: '1000000',
              amountOut: '250000000',
              amountOutFormatted: '250',
              amountOutUsd: '250',
              minAmountOut: '240000000',
              depositAddress: 'mtst1depositaddr',
              deadline: '2026-10-22T12:00:00.000Z',
              timeEstimate: 30
            }
          },
          config: {
            serviceUrl: 'https://service.example',
            midenAssets: [{ assetId: 'miden-usdc', faucetId: 'faucet', decimals: 6 }]
          },
          network: 'mainnet',
          accountId: 'acct-A',
          accountAddress: 'acct-A',
          faucetId: 'faucet',
          amount: '1000000',
          originAsset: { assetId: 'miden-usdc', blockchain: 'miden', symbol: 'MUSDC', decimals: 6 },
          destinationAsset: { assetId: 'sol-usdc', blockchain: 'sol', symbol: 'USDC', decimals: 6 },
          phase: 'processing',
          depositAddress: 'mtst1depositaddr',
          providerStatus: 'PROCESSING',
          updatedAt: Date.now()
        }
      }
    });

    await renderAndLoad({ transactionId: 'cancelled-legacy-near-intents' });

    const toRow = rowByLabel('to');
    expect(toRow).toBeDefined();
    expect(toRow).toHaveTextContent('So1ana');
    expect(toRow).not.toHaveTextContent('mtst1depositaddr');
    expect(toRow!.querySelector('a')).toBeNull();
  });

  it('hides 1Click details on a cancelled near-intents bridged-send row', async () => {
    setMockRow({
      ...baseSendTx,
      id: 'cancelled-near-intents',
      type: 'bridged-send',
      status: STATUS_FAILED,
      error: USER_CANCELLED_TRANSACTION_REASON,
      extraInputs: {
        provider: 'near-intents',
        destinationAddress: 'So1anaDest111',
        destinationNetwork: -1,
        destinationChain: { id: 'sol', name: 'Solana' },
        oneClick: {
          direction: 'miden-to-evm',
          request: {
            amount: '1000000',
            originAsset: { assetId: 'miden-usdc', blockchain: 'miden', symbol: 'MUSDC', decimals: 6 },
            destinationAsset: { assetId: 'sol-usdc', blockchain: 'sol', symbol: 'USDC', decimals: 6 },
            refundTo: 'acct-A',
            recipient: 'So1anaDest111',
            deadline: '2026-10-22T12:00:00.000Z',
            slippageTolerance: 100
          },
          quote: {
            correlationId: 'corr',
            timestamp: '2026-10-22T11:55:00.000Z',
            signature: 'sig',
            quoteRequest: {
              dry: false,
              swapType: 'EXACT_INPUT',
              slippageTolerance: 100,
              originAsset: 'miden-usdc',
              depositType: 'ORIGIN_CHAIN',
              destinationAsset: 'sol-usdc',
              amount: '1000000',
              refundTo: 'acct-A',
              refundType: 'ORIGIN_CHAIN',
              recipient: 'So1anaDest111',
              recipientType: 'DESTINATION_CHAIN',
              deadline: '2026-10-22T12:00:00.000Z'
            },
            quote: {
              amountIn: '1000000',
              amountInFormatted: '1',
              amountInUsd: '1',
              minAmountIn: '1000000',
              amountOut: '250000000',
              amountOutFormatted: '250',
              amountOutUsd: '250',
              minAmountOut: '240000000',
              depositAddress: 'mtst1depositaddr',
              deadline: '2026-10-22T12:00:00.000Z',
              timeEstimate: 30
            }
          },
          config: {
            serviceUrl: 'https://service.example',
            midenAssets: [{ assetId: 'miden-usdc', faucetId: 'faucet', decimals: 6 }]
          },
          network: 'mainnet',
          accountId: 'acct-A',
          accountAddress: 'acct-A',
          faucetId: 'faucet',
          amount: '1000000',
          originAsset: { assetId: 'miden-usdc', blockchain: 'miden', symbol: 'MUSDC', decimals: 6 },
          destinationAsset: { assetId: 'sol-usdc', blockchain: 'sol', symbol: 'USDC', decimals: 6 },
          phase: 'depositing',
          depositAddress: 'mtst1depositaddr',
          updatedAt: Date.now()
        }
      }
    });

    await renderAndLoad({ transactionId: 'cancelled-near-intents' });

    expect(screen.queryByTestId('one-click-history-details')).not.toBeInTheDocument();
  });

  it.each([
    {
      label: 'cancelled Agglayer bridged-send',
      id: 'cancelled-agglayer-bridged-send',
      provider: 'agglayer' as const,
      extra: { status: STATUS_FAILED, error: USER_CANCELLED_TRANSACTION_REASON }
    },
    {
      label: 'Guardian-recovered Epoch bridged-send',
      id: 'recovered-epoch-bridged-send',
      provider: 'epoch' as const,
      extra: { recovered: true }
    }
  ])(
    'keeps Miden secondaryAccountId on $label rows instead of linking EVM destination to Miden explorer',
    async ({ id, provider, extra }) => {
      setMockRow({
        ...baseSendTx,
        id,
        type: 'bridged-send',
        secondaryAccountId: 'mtst1bridgeallocator',
        ...extra,
        extraInputs: {
          provider,
          destinationAddress: '0x1111111111111111111111111111111111111111',
          destinationNetwork: 1
        }
      });

      await renderAndLoad({ transactionId: id });

      const toRow = rowByLabel('to');
      expect(toRow).toBeDefined();
      expect(toRow!.querySelector('a')).toHaveAttribute(
        'href',
        'https://custom-explorer.test/account/mtst1bridgeallocator'
      );
    }
  );

  it('shows both Guardians on a recovered switch receipt', async () => {
    setMockRow({
      ...baseSendTx,
      type: 'switch-guardian',
      amount: undefined,
      recovered: true,
      restoredFromBackup: true,
      extraInputs: { previousGuardianEndpoint: 'https://old', newGuardianEndpoint: 'https://new' }
    });
    await renderAndLoad();
    expect(screen.getByTestId('guardian-switch-hero')).toHaveTextContent('new');
    expect(screen.getByTestId('guardian-switch-from')).toHaveTextContent('old');
  });

  // Recovered rows carry `recovered`, `restoredFromBackup` and `recovery` together, and a display
  // icon unlike the one the detail page picks for them, so the page's own choice is what shows.
  const recoveredRow = (type: string, reclaimed = false): Tx => ({
    id: 'recovered',
    type,
    accountId: 'acct-A',
    status: 2,
    initiatedAt: 1,
    amount: 7n,
    faucetId: 'faucet',
    displayIcon: type === 'swap' ? 'RECEIVE' : 'SWAP',
    restoredFromBackup: true,
    recovered: true,
    recovery: {
      version: 1,
      network: 'testnet',
      operators: ['https://guardian.example'],
      nonce: 1,
      inputNotes: [],
      outputNotes: [],
      completeness: 'partial',
      reclaimed
    }
  });
  const renderRecovered = async (row: Tx) => {
    setMockRow(row);
    const view = render(<HistoryDetails transactionId="recovered" />);
    await act(async () => {});
    return view;
  };

  it.each([
    { type: 'send', reclaimed: false, title: 'sent', icon: 'SEND' },
    { type: 'consume', reclaimed: false, title: 'received', icon: 'RECEIVE' },
    { type: 'consume', reclaimed: true, title: 'reclaimed', icon: 'RECEIVE' },
    { type: 'swap', reclaimed: false, title: 'guardianHistorySwap', icon: 'SWAP' },
    { type: 'bridged-send', reclaimed: false, title: 'guardianHistoryBridgeOut', icon: 'SEND' },
    { type: 'earn-deposit', reclaimed: false, title: 'guardianHistoryEarnDeposit', icon: 'DEFAULT' }
  ])(
    'uses the standard detail card for a recovered $type (reclaimed $reclaimed) with its recovered title and icon',
    async ({ type, reclaimed, title, icon }) => {
      const view = await renderRecovered(recoveredRow(type, reclaimed));
      expect(screen.getByTestId('page-layout')).toBeInTheDocument();
      expect(sectionByTitle('transferDetails')).toBeDefined();
      expect(screen.getByTestId('tx-icon')).toHaveAttribute('data-message', title);
      expect(screen.getByTestId('tx-icon')).toHaveAttribute('data-icon', icon);
      view.unmount();
    }
  );

  it.each([
    { name: 'a revocation', extraInputs: { revokedSignerCommitment: `0x${'ab'.repeat(32)}` }, title: 'deviceRevoked' },
    { name: 'an added device', extraInputs: { mode: 'add' }, title: 'guardianHistoryDeviceAdded' },
    { name: 'a replaced device', extraInputs: { mode: 'replace' }, title: 'guardianHistoryDeviceReplaced' }
  ])('titles a recovered device change that is $name', async ({ extraInputs, title }) => {
    const view = await renderRecovered({ ...recoveredRow('replace-hot-key'), extraInputs });
    expect(screen.getByTestId('tx-icon')).toHaveAttribute('data-message', title);
    view.unmount();
  });

  it('titles a local consume that gained recovery data with its own message and icon', async () => {
    await renderRecovered({
      ...recoveredRow('consume'),
      recovered: undefined,
      restoredFromBackup: undefined,
      displayMessage: 'Claimed',
      displayIcon: 'DEFAULT'
    });
    expect(screen.getByTestId('tx-icon')).toHaveAttribute('data-message', 'Claimed');
    expect(screen.getByTestId('tx-icon')).toHaveAttribute('data-icon', 'DEFAULT');
  });

  it('shows a recovered swap with no requested token on the standard card, where a local one gets the order card', async () => {
    const recovered = await renderRecovered(recoveredRow('swap'));
    expect(screen.queryByTestId('swap-order-card')).not.toBeInTheDocument();
    expect(sectionByTitle('transferDetails')).toBeDefined();
    recovered.unmount();

    await renderRecovered({ ...recoveredRow('swap'), recovered: undefined });
    expect(screen.getByTestId('swap-order-card')).toBeInTheDocument();
  });

  it('shows no bridge claim for a recovered bridged send, where a local one gets it', async () => {
    const recovered = await renderRecovered(recoveredRow('bridged-send'));
    expect(screen.queryByTestId('bridge-claim-section')).not.toBeInTheDocument();
    recovered.unmount();

    await renderRecovered({ ...recoveredRow('bridged-send'), recovered: undefined });
    expect(screen.getByTestId('bridge-claim-section')).toBeInTheDocument();
  });
  it('shows the fee bound when retrying a Miden transaction', async () => {
    mockMaxNetworkFee = '0.3 MIDEN';
    setMockRow({ ...baseSendTx, status: 3 });
    await renderAndLoad();

    expect(screen.getByTestId('history-retry-button')).toBeInTheDocument();
    expect(screen.getByText('networkFeeMax · 0.3 MIDEN')).toBeInTheDocument();
  });

  describe('reactive metadata', () => {
    const resolved: AssetMetadata = { name: 'Resolved', symbol: 'RES', decimals: 8 };
    const feeMetadata: AssetMetadata = { name: 'Fee', symbol: 'FEE', decimals: 3 };
    const publishMetadata = async (assetsMetadata: Record<string, AssetMetadata>) => {
      act(() => mockWalletStore.setState({ assetsMetadata }));
      await flush();
    };

    beforeEach(() => {
      const { formatBigInt } = jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers');
      jest.mocked(formatAmount).mockImplementation((amount, decimals) => formatBigInt(amount, decimals));
    });

    it('updates a send amount and symbol when unresolved metadata arrives without a row change', async () => {
      mockGetTokenMetadata.mockResolvedValue(DEFAULT_TOKEN_METADATA);
      mockWalletStore.setState({ tokenPrices: { USDC: { price: 2, kind: 'fixed' } } });
      setMockRow({ ...baseSendTx, faucetId: MIDEN_USDC_FAUCET, amount: 250_000_000n });
      await renderAndLoad();
      expect(screen.queryByText(/historyDetailsFiatApprox/)).not.toBeInTheDocument();

      await publishMetadata({ [MIDEN_USDC_FAUCET]: resolved });

      expect(screen.getByText('2.5 RES')).toBeInTheDocument();
      expect(screen.getByText('historyDetailsFiatApprox_$5.00')).toBeInTheDocument();
      expect(mockGetTokenMetadata).toHaveBeenCalledTimes(1);
    });

    it('prefers corrected store metadata over an older known storage result', async () => {
      mockGetTokenMetadata.mockResolvedValue({ name: 'Old', symbol: 'OLD', decimals: 6 });
      setMockRow({ ...baseSendTx, amount: 250_000_000n });
      await renderAndLoad();
      expect(screen.getByText('250 OLD')).toBeInTheDocument();

      await publishMetadata({ 'faucet-1': resolved });

      expect(screen.getByText('2.5 RES')).toBeInTheDocument();
      expect(screen.queryByText('250 OLD')).not.toBeInTheDocument();
      expect(mockGetTokenMetadata).toHaveBeenCalledTimes(1);
    });

    it('reveals a recorded fee when its non-native faucet metadata arrives', async () => {
      mockWalletStore.setState({ assetsMetadata: { 'faucet-1': resolved } });
      mockGetTokenMetadata.mockResolvedValue(DEFAULT_TOKEN_METADATA);
      setMockRow({ ...baseSendTx, feeAmount: 1_250n, feeFaucetId: 'fee-faucet' });
      await renderAndLoad();
      expect(rowByLabel('networkFee')).toBeUndefined();

      await publishMetadata({ 'faucet-1': resolved, 'fee-faucet': feeMetadata });

      expect(rowByLabel('networkFee')?.textContent).toBe('1.25 FEE');
      expect(mockGetTokenMetadata).toHaveBeenCalledTimes(1);
      expect(mockGetTokenMetadata).toHaveBeenCalledWith('fee-faucet');
    });

    it.each(['resolves', 'rejects'] as const)(
      'keeps the visible fee when the previous transaction’s fee metadata %s',
      async outcome => {
        let resolvePrevious!: (metadata: AssetMetadata) => void;
        let rejectPrevious!: (error: Error) => void;
        const oldFee = new Promise<AssetMetadata>((resolve, reject) => {
          resolvePrevious = resolve;
          rejectPrevious = reject;
        });
        mockWalletStore.setState({ assetsMetadata: { 'faucet-1': resolved, 'current-fee': feeMetadata } });
        mockGetTokenMetadata.mockImplementation((id: string) =>
          id === 'old-fee' ? oldFee : Promise.resolve(DEFAULT_TOKEN_METADATA)
        );
        setMockRow({ ...baseSendTx, feeAmount: 1_250n, feeFaucetId: 'old-fee' });
        const { rerender } = await renderAndLoad();
        expect(mockGetTokenMetadata).toHaveBeenCalledWith('old-fee');

        setMockRow({
          ...baseSendTx,
          id: 'tx-2',
          transactionId: 'ext-tx-2',
          feeAmount: 2_500n,
          feeFaucetId: 'current-fee'
        });
        rerender(<HistoryDetails transactionId="tx-2" />);
        await flush();
        expect(rowByLabel('networkFee')).toHaveTextContent('2.5 FEE');
        expect(rowByLabel('txIdLabel')).toHaveTextContent('ext-tx-2');

        await act(async () => {
          if (outcome === 'resolves') {
            resolvePrevious({ name: 'Old fee', symbol: 'OLD', decimals: 3 });
          } else {
            rejectPrevious(new Error('Previous fee lookup failed'));
          }
        });
        await flush();

        expect(rowByLabel('networkFee')).toHaveTextContent('2.5 FEE');
        expect(rowByLabel('txIdLabel')).toHaveTextContent('ext-tx-2');
        expect(screen.queryByText('1.25 OLD')).not.toBeInTheDocument();
        expect(screen.queryByText('Previous fee lookup failed')).not.toBeInTheDocument();
      }
    );

    it('updates the requested swap quote and settled amount without changing the order row', async () => {
      mockWalletStore.setState({ assetsMetadata: { 'faucet-1': { name: 'Offer', symbol: 'OFFER', decimals: 6 } } });
      mockGetTokenMetadata.mockResolvedValue(DEFAULT_TOKEN_METADATA);
      seedUnavailable('42');
      setMockSettlementNotes({
        settled: ['payback'],
        reclaimed: [],
        settledTransactions: [
          { id: 'consume-1', noteIds: ['payback'], amount: 60_000_000n, faucetId: 'requested-faucet' }
        ],
        reclaimedTransactions: []
      });
      setMockRow({
        ...baseSendTx,
        type: 'swap',
        amount: 500_000n,
        extraInputs: { orderId: '42', requestedFaucetId: 'requested-faucet', requestedAmount: 100_000_000n }
      });
      await renderAndLoad();
      expect(screen.getByTestId('swap-order-amount-filled')).toHaveTextContent('swapAmountProgress_');
      expect(screen.getByTestId('swap-order-amount-filled')).not.toHaveTextContent('0.6');

      await publishMetadata({
        'faucet-1': { name: 'Offer', symbol: 'OFFER', decimals: 6 },
        'requested-faucet': resolved
      });

      expect(screen.getByTestId('swap-order-hero').textContent).toBe('0.5 OFFER0.6 RES');
      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe('swapAmountProgress_0.6_1_ RES');
      expect(screen.getByTestId('swap-settled-notes')).toHaveTextContent('swapReceivedAmount_0.6_ RES');
      expect(mockGetTokenMetadata).toHaveBeenCalledTimes(1);
    });

    it('uses authoritative native USDCX scale before a conflicting store entry', async () => {
      mockConfiguredNativeFaucet = 'faucet-1';
      mockChainNativeFaucet = 'faucet-1';
      mockNativeChainMetadata = { symbol: 'USDCX', decimals: 8 };
      mockGetTokenMetadata.mockResolvedValue(MIDEN_METADATA);
      mockWalletStore.setState({ assetsMetadata: { 'faucet-1': resolved } });
      setMockRow({ ...baseSendTx, amount: 2_000_000n });
      await renderAndLoad();

      expect(screen.getByText('0.02 USDCX')).toBeInTheDocument();
      expect(mockGetTokenMetadata).not.toHaveBeenCalled();
    });

    it('retains the actual native fee fallback under a configured faucet override', async () => {
      mockConfiguredNativeFaucet = 'configured-override';
      mockChainNativeFaucet = 'chain-native';
      mockGetTokenMetadata.mockResolvedValue(DEFAULT_TOKEN_METADATA);
      setMockRow({ ...baseSendTx, feeAmount: 1_250_000n, feeFaucetId: 'chain-native' });
      await renderAndLoad();

      expect(rowByLabel('networkFee')?.textContent).toBe('1.25 MIDEN');
    });

    it('keeps swap registry symbols and scales ahead of conflicting store metadata', async () => {
      mockWalletStore.setState({ assetsMetadata: { 'faucet-1': resolved, 'requested-faucet': resolved } });
      mockGetSwapTokenByFaucetId.mockImplementation((id: string) =>
        id === 'faucet-1' ? { symbol: 'REG-OFFER', decimals: 6 } : { symbol: 'REG-WANT', decimals: 3 }
      );
      setMockRow({
        ...baseSendTx,
        type: 'swap',
        amount: 500_000n,
        extraInputs: { orderId: '42', requestedFaucetId: 'requested-faucet', requestedAmount: 1_250n }
      });
      await renderAndLoad();

      expect(screen.getByTestId('swap-order-hero').textContent).toBe('0.5 REG-OFFER1.25 REG-WANT');
      expect(mockGetTokenMetadata).not.toHaveBeenCalled();
    });

    it('names the registry iETH requested token "Test iETH" in the swap hero (#477)', async () => {
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      mockGetSwapTokenByFaucetId.mockImplementation((id: string) =>
        id === TEST_TOKEN_IETH.faucetId ? { symbol: 'IETH', decimals: 8 } : { symbol: 'MIDEN', decimals: 6 }
      );
      setMockRow({
        ...baseSendTx,
        type: 'swap',
        amount: 500_000n,
        extraInputs: { orderId: '42', requestedFaucetId: TEST_TOKEN_IETH.faucetId, requestedAmount: 100_000_000n }
      });
      await renderAndLoad();

      expect(screen.getByTestId('swap-order-hero').textContent).toBe('0.5 MIDEN1 Test iETH');
    });

    it('does not reread known in-memory metadata on a later transaction emission', async () => {
      mockWalletStore.setState({ assetsMetadata: { 'faucet-1': resolved } });
      setMockRow({ ...baseSendTx, amount: 250_000_000n });
      const { rerender } = await renderAndLoad();
      expect(screen.getByText('2.5 RES')).toBeInTheDocument();

      setMockRow({ ...baseSendTx, amount: 300_000_000n });
      rerender(<HistoryDetails transactionId="tx-1" />);
      await flush();

      expect(screen.getByText('3 RES')).toBeInTheDocument();
      expect(mockGetTokenMetadata).not.toHaveBeenCalled();
    });

    it('reuses a known storage result for later transaction emissions', async () => {
      mockGetTokenMetadata.mockResolvedValue(resolved);
      setMockRow({ ...baseSendTx, amount: 250_000_000n });
      const { rerender } = await renderAndLoad();
      setMockRow({ ...baseSendTx, amount: 300_000_000n });
      rerender(<HistoryDetails transactionId="tx-1" />);
      await flush();

      expect(screen.getByText('3 RES')).toBeInTheDocument();
      expect(mockGetTokenMetadata).toHaveBeenCalledTimes(1);
    });

    it('retries unknown storage metadata on a later transaction emission', async () => {
      mockGetTokenMetadata.mockResolvedValueOnce(DEFAULT_TOKEN_METADATA).mockResolvedValue(resolved);
      setMockRow({ ...baseSendTx, amount: 250_000_000n });
      const { rerender } = await renderAndLoad();
      expect(screen.queryByText(/historyDetailsFiatApprox/)).not.toBeInTheDocument();

      setMockRow({ ...baseSendTx, amount: 300_000_000n });
      rerender(<HistoryDetails transactionId="tx-1" />);
      await flush();

      expect(screen.getByText('3 RES')).toBeInTheDocument();
      expect(mockGetTokenMetadata).toHaveBeenCalledTimes(2);
    });

    it('keeps a newer store result when an older storage read finishes late', async () => {
      let finishRead: (metadata: AssetMetadata) => void = () => {
        throw new Error('Storage read not started');
      };
      const pending = new Promise<AssetMetadata>(resolve => {
        finishRead = resolve;
      });
      mockGetTokenMetadata.mockReturnValue(pending);
      setMockRow({ ...baseSendTx, amount: 250_000_000n });
      await renderAndLoad();
      expect(screen.getByTestId('spinner')).toBeInTheDocument();

      await publishMetadata({ 'faucet-1': resolved });
      expect(screen.getByText('2.5 RES')).toBeInTheDocument();
      await act(async () => finishRead({ name: 'Stale', symbol: 'STALE', decimals: 6 }));
      await flush();

      expect(screen.getByText('2.5 RES')).toBeInTheDocument();
      expect(screen.queryByText('250 STALE')).not.toBeInTheDocument();
    });
  });
  describe('private-note delivery warning', () => {
    it('warns on a COMPLETED send whose private note was never delivered', async () => {
      // The status pill answers a different question from this card: the
      // transaction really did land, which is why the row is Completed and must
      // stay that way (Failed would offer a Retry that spends again). The note not
      // reaching the transport is the part the user has to be told about, since a
      // private note is unreachable without its relayed body. An hour old, so still
      // inside the retry window.
      setMockRow({
        ...baseSendTx,
        status: STATUS_COMPLETED,
        noteDelivery: 'undelivered',
        completedAt: Math.floor(Date.now() / 1000) - 60 * 60
      });

      await renderAndLoad();

      const warning = screen.getByTestId('history-note-delivery-warning');
      expect(warning).toBeInTheDocument();
      // `t` is stubbed to echo the key here, so assert on the key: the point is
      // WHICH copy is chosen, not its wording.
      expect(warning.textContent).toBe('noteDeliveryUndeliveredBody');
      // Recovery guidance accompanies the warning - a warning with no action is
      // just a dead end for the one user who most needs a next step.
      expect(screen.getByText('noteDeliveryRecoveryHint')).toBeInTheDocument();
      expect(screen.queryByText('noteDeliveryRetriesStoppedHint')).not.toBeInTheDocument();
    });

    // Once the sweep has stopped pushing, promising automatic retries would be untrue, so the
    // card says what the user can still do.
    it.each(['undelivered', 'pending'] as const)(
      'drops the retry promise from a %s row whose automatic delivery has stopped',
      async noteDelivery => {
        // An hour old, so the flag alone says the sweep has stopped.
        setMockRow({
          ...baseSendTx,
          status: STATUS_COMPLETED,
          noteDelivery,
          completedAt: Math.floor(Date.now() / 1000) - 60 * 60,
          relayRetriesStopped: true
        });

        await renderAndLoad();

        expect(screen.getByText('noteDeliveryRetriesStoppedHint')).toBeInTheDocument();
        expect(screen.queryByText('noteDeliveryRecoveryHint')).not.toBeInTheDocument();
      }
    );

    // The sweep may never visit such a row again to set the flag, so the card works it out itself.
    it.each<[string, Partial<Tx>]>([
      ['a send past the retry window', { completedAt: Math.floor(Date.now() / 1000) - 8 * 24 * 60 * 60 }],
      [
        'a row restored from a backup',
        { completedAt: Math.floor(Date.now() / 1000) - 60 * 60, restoredFromBackup: true }
      ]
    ])('shows the stopped hint for %s with no flag stored', async (_kind, overrides) => {
      setMockRow({ ...baseSendTx, status: STATUS_COMPLETED, noteDelivery: 'undelivered', ...overrides });

      await renderAndLoad();

      expect(screen.getByText('noteDeliveryRetriesStoppedHint')).toBeInTheDocument();
      expect(screen.queryByText('noteDeliveryRecoveryHint')).not.toBeInTheDocument();
    });

    it('warns on a row still recording a PENDING delivery', async () => {
      // 'pending' means the wallet recorded that a relay was owed and never
      // recorded an outcome - the process died mid-relay. No more reassuring than
      // an outright failure, so it is surfaced too.
      setMockRow({
        ...baseSendTx,
        status: STATUS_COMPLETED,
        noteDelivery: 'pending'
      });

      await renderAndLoad();

      const warning = screen.getByTestId('history-note-delivery-warning');
      // Distinct copy from the undelivered case: "we don't know" is not "it failed".
      expect(warning.textContent).toBe('noteDeliveryPendingBody');
    });

    it('shows no warning when the note was relayed', async () => {
      setMockRow({
        ...baseSendTx,
        status: STATUS_COMPLETED,
        noteDelivery: 'relayed'
      });

      await renderAndLoad();

      expect(screen.queryByTestId('history-note-delivery-warning')).not.toBeInTheDocument();
    });

    it('shows no warning for a public send or a row predating the field', async () => {
      // Absent means the question does not apply (public sends carry the whole note
      // on chain) or the row was written by an older build. Neither is a warning.
      setMockRow({ ...baseSendTx, status: STATUS_COMPLETED });

      await renderAndLoad();

      expect(screen.queryByTestId('history-note-delivery-warning')).not.toBeInTheDocument();
    });

    it('confirms delivery once the note has been consumed on chain', async () => {
      // The positive counterpart to the warnings: consumption is the only proof a
      // sender can have that a private note arrived, since the recipient cannot
      // spend a body they never received.
      setMockRow({
        ...baseSendTx,
        status: STATUS_COMPLETED,
        noteDelivery: 'confirmed'
      });

      await renderAndLoad();

      expect(screen.getByTestId('history-note-delivery-confirmed').textContent).toBe('noteDeliveryConfirmedBody');
      expect(screen.queryByTestId('history-note-delivery-warning')).not.toBeInTheDocument();
    });

    it('stays silent on a relayed-but-unconfirmed note rather than warning', async () => {
      // 'relayed' means accepted by the transport with nothing yet proving arrival,
      // and an unclaimed note is the ordinary case - a recipient who simply hasn't
      // claimed looks identical to one who never received it. Warning here would
      // fire on most healthy private sends.
      setMockRow({
        ...baseSendTx,
        status: STATUS_COMPLETED,
        noteDelivery: 'relayed',
        relayAttempts: 4
      });

      await renderAndLoad();

      expect(screen.queryByTestId('history-note-delivery-warning')).not.toBeInTheDocument();
      expect(screen.queryByTestId('history-note-delivery-confirmed')).not.toBeInTheDocument();
    });
  });

  describe('Guardian change details', () => {
    const LAMBDA = 'https://miden-guardian.lambdaclass.com';
    const OZ = 'https://guardian-testnet.openzeppelin.com';
    const switchRow = (extraInputs: Record<string, unknown> = {}, fields: Tx = {}): Tx => ({
      ...baseSendTx,
      ...fields,
      type: 'switch-guardian',
      displayIcon: 'DEFAULT',
      amount: undefined,
      faucetId: undefined,
      outputNoteIds: undefined,
      extraInputs: { newGuardianEndpoint: OZ, ...extraInputs }
    });

    it('renders both providers on brand tiles, old to new, with status and no wallet destination rows', async () => {
      setMockRow({
        ...baseSendTx,
        type: 'switch-guardian',
        displayMessage: 'Guardian switched',
        displayIcon: 'DEFAULT',
        secondaryAccountId: 'misleading-wallet-address',
        amount: undefined,
        faucetId: undefined,
        outputNoteIds: undefined,
        extraInputs: {
          previousGuardianEndpoint: LAMBDA,
          newGuardianEndpoint: OZ
        }
      });
      await renderAndLoad();

      // One heading reads "Guardian switched to" and the new operator; the old one is the caption under it.
      const hero = screen.getByRole('heading', { level: 2 });
      expect(hero).toHaveTextContent('guardianSwitchedTo');
      expect(hero).toHaveTextContent('OpenZeppelin');
      expect(screen.getByTestId('guardian-switch-from')).toHaveTextContent('LambdaClass');
      expect(screen.queryByTestId('guardian-logo-tile')).toBeNull();

      expect(screen.getByTestId('status-pill')).toHaveAttribute('data-status', String(STATUS_COMPLETED));
      expect(screen.queryByTestId('tx-icon')).toBeNull();
      expect(screen.getByTestId('detail-section')).toHaveAttribute('data-title', 'details');
      expect(rowByLabel('date')).toBeDefined();
      expect(rowByLabel('txIdLabel')).toBeDefined();
      expect(rowByLabel('from')).toBeUndefined();
      expect(rowByLabel('to')).toBeUndefined();
    });

    it('keeps legacy metadata readable with an unknown source', async () => {
      setMockRow({
        ...baseSendTx,
        type: 'switch-guardian',
        transactionId: undefined,
        amount: undefined,
        faucetId: undefined,
        outputNoteIds: undefined,
        extraInputs: { newGuardianEndpoint: OZ }
      });
      await renderAndLoad();

      // With no recorded source the hero names the new operator and leaves out the "from" caption.
      expect(screen.getByTestId('guardian-switch-hero')).toHaveTextContent('OpenZeppelin');
      expect(screen.queryByTestId('guardian-switch-from')).toBeNull();
      expect(rowByLabel('txIdLabel')?.textContent).toContain('tx-1');
    });

    it('reads an unconfirmed rotation as Submitted instead of the generic pill', async () => {
      setMockRow({
        ...baseSendTx,
        type: 'switch-guardian',
        displayMessage: 'Guardian switch submitted',
        displayIcon: 'DEFAULT',
        amount: undefined,
        faucetId: undefined,
        outputNoteIds: undefined,
        extraInputs: { newGuardianEndpoint: 'https://new.example', commitUnconfirmed: true }
      });
      await renderAndLoad();

      expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('guardianSwitchSubmittedRowTitle');
      expect(screen.getByText('guardianSwitchSubmittedChip')).toBeInTheDocument();
      expect(screen.queryByTestId('status-pill')).toBeNull();
    });

    it('keeps the generic pill for a committed rotation whose registration did not land', async () => {
      setMockRow({
        ...baseSendTx,
        type: 'switch-guardian',
        displayMessage: 'Guardian switched',
        displayIcon: 'DEFAULT',
        amount: undefined,
        faucetId: undefined,
        outputNoteIds: undefined,
        extraInputs: { newGuardianEndpoint: 'https://new.example', registerFailed: true }
      });
      await renderAndLoad();

      expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('guardianSwitchedTo');
      expect(screen.getByTestId('status-pill')).toHaveAttribute('data-status', String(STATUS_COMPLETED));
      expect(screen.queryByText('guardianSwitchSubmittedChip')).toBeNull();
    });

    it.each([
      [
        'failed',
        switchRow({}, { status: STATUS_FAILED, displayMessage: 'Guardian switch discarded' }),
        'transactionFailedNotificationTitle'
      ],
      ['queued', switchRow({}, { status: 0, displayMessage: 'Switching guardian' }), 'Switching guardian'],
      [
        'cancelled',
        switchRow(
          {},
          {
            status: STATUS_FAILED,
            displayMessage: 'Guardian switch cancelled',
            error: USER_CANCELLED_TRANSACTION_REASON
          }
        ),
        'cancelled'
      ],
      [
        'outcome-unconfirmed',
        switchRow({}, { status: STATUS_UNCONFIRMED, displayMessage: 'Guardian switch outcome unconfirmed' }),
        'notConfirmed'
      ],
      [
        'recovered',
        switchRow(
          {},
          {
            status: STATUS_COMPLETED,
            displayMessage: 'Guardian switched',
            recovered: true,
            restoredFromBackup: true,
            recovery: { reclaimed: false }
          }
        ),
        'guardianHistoryGuardianChanged'
      ]
    ])('uses the %s outcome for the Guardian switch detail heading', async (_state, row, title) => {
      setMockRow(row);
      await renderAndLoad();

      expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(title);
    });

    it('draws the guardian the rotation ran under once, and puts the new key in the details', async () => {
      // The account has since moved to another guardian; the row keeps the one it recorded.
      mockAccount = { publicKey: 'acct-A', name: 'Mine', guardianEndpoint: OZ };
      setMockRow({
        ...baseSendTx,
        type: 'replace-hot-key',
        displayMessage: 'Device key rotated',
        displayIcon: 'DEFAULT',
        amount: undefined,
        faucetId: undefined,
        outputNoteIds: undefined,
        extraInputs: { newHotPublicKey: '0xnewhotkey', guardianEndpoint: LAMBDA }
      });
      await renderAndLoad();

      expect(screen.getByTestId('action-hero')).toHaveTextContent('youReplacedYourdeviceKey');
      // No provider changed, so the Guardian is one row and not the headline.
      expect(rowByLabel('guardianBadge')?.textContent).toContain('LambdaClass');
      expect(screen.queryByText('OpenZeppelin')).toBeNull();
      expect(rowByLabel('status')?.querySelector('[data-testid="status-pill"]')).toHaveAttribute('data-status', '2');

      expect(screen.getByTestId('detail-section')).toHaveAttribute('data-title', 'details');
      expect(rowByLabel('newDeviceKey')?.textContent).toContain('0xnewhotkey');
      // A rotation moves no value: the wallet From/To rows stay off.
      expect(rowByLabel('from')).toBeUndefined();
      expect(rowByLabel('to')).toBeUndefined();
    });

    it('gives a threshold update the details section and no wallet From/To rows', async () => {
      setMockRow({
        ...baseSendTx,
        type: 'update-procedure-threshold',
        displayMessage: 'Account secured',
        displayIcon: 'DEFAULT',
        amount: undefined,
        faucetId: undefined,
        outputNoteIds: undefined,
        extraInputs: { procedure: 'update_guardian', threshold: 2 }
      });
      await renderAndLoad();

      expect(screen.getByTestId('detail-section')).toHaveAttribute('data-title', 'details');
      expect(rowByLabel('from')).toBeUndefined();
      expect(rowByLabel('to')).toBeUndefined();
    });

    it.each([
      [
        'an added key',
        { type: 'replace-hot-key', extraInputs: { newHotPublicKey: '0xk', mode: 'add' } },
        'youAddedAdeviceKey'
      ],
      [
        'a removed key',
        { type: 'replace-hot-key', extraInputs: { revokedSignerCommitment: '0xr' } },
        'youRemovedAdeviceKey'
      ],
      [
        'new security settings',
        { type: 'update-procedure-threshold', extraInputs: {} },
        'youUpdatedYoursecuritySettings'
      ],
      ['an app transaction', { type: 'execute', extraInputs: undefined }, 'youApprovedAnappTransaction'],
      [
        'a failed key change',
        { type: 'replace-hot-key', status: 3, displayIcon: 'FAILED', extraInputs: { newHotPublicKey: '0xk' } },
        'transactionFaileddeviceKey'
      ],
      ['a running app transaction', { type: 'execute', status: 1, extraInputs: undefined }, 'inProgressappTransaction']
    ])('titles %s by what happened', async (_name, row, title) => {
      setMockRow({
        ...baseSendTx,
        displayIcon: 'DEFAULT',
        amount: undefined,
        faucetId: undefined,
        outputNoteIds: undefined,
        ...row
      });
      await renderAndLoad();

      expect(screen.getByTestId('action-hero')).toHaveTextContent(title);
      expect(screen.getAllByTestId('status-pill')).toHaveLength(1);
      expect(rowByLabel('status')?.querySelector('[data-testid="status-pill"]')).not.toBeNull();
    });

    it('names no guardian for a rotation recorded without one, rather than guessing the current one', async () => {
      mockAccount = { publicKey: 'acct-A', name: 'Mine', guardianEndpoint: OZ };
      setMockRow({
        ...baseSendTx,
        type: 'replace-hot-key',
        displayMessage: 'Device key rotated',
        displayIcon: 'DEFAULT',
        amount: undefined,
        faucetId: undefined,
        outputNoteIds: undefined,
        extraInputs: { newHotPublicKey: '0xnewhotkey' }
      });
      await renderAndLoad();

      expect(rowByLabel('guardianBadge')).toBeUndefined();
      expect(screen.queryByText('OpenZeppelin')).toBeNull();
      expect(rowByLabel('newDeviceKey')?.textContent).toContain('0xnewhotkey');
    });
  });

  it.each([
    ['running', { status: 1, transactionId: undefined, outputNoteIds: undefined }, 'sendInProgress', '1'],
    ['failed', { status: 3, displayIcon: 'FAILED', transactionId: undefined, error: 'Refused' }, 'sendFailed', '3']
  ])('leads a %s send with the token and its amount, and folds the accounts', async (name, row, eyebrow, status) => {
    setMockRow({ ...baseSendTx, ...row });
    await renderAndLoad();

    expect(screen.getByText(eyebrow)).toBeInTheDocument();
    expect(screen.queryByText('youSent')).toBeNull();
    expect(rowByLabel('status')?.querySelector('[data-testid="status-pill"]')).toHaveAttribute('data-status', status);
    expect(rowByLabel('to')).toBeDefined();
    expect(screen.getByTestId('detail-disclosure')).toHaveAttribute('data-open', 'false');
    // Only a failure the wallet is sure of says the money stayed.
    expect(screen.queryByText('yourFundsHaveNotMoved') !== null).toBe(name === 'failed');
  });

  describe('loading & error states', () => {
    it('renders the spinner while the transaction is still loading', () => {
      mockRowLoaded = false;
      render(<HistoryDetails transactionId="tx-1" />);
      expect(screen.getByTestId('spinner')).toBeInTheDocument();
      expect(screen.getByTestId('page-layout')).toBeInTheDocument();
    });

    it('renders the error view with the Error message when deriving the row throws an Error', async () => {
      setMockRow({ ...baseSendTx });
      mockGetTokenMetadata.mockRejectedValue(new Error('boom-failure'));
      await renderAndLoad();

      expect(screen.getByText('smthWentWrong')).toBeInTheDocument();
      expect(screen.getByText('boom-failure')).toBeInTheDocument();
      // ID line echoes the transactionId (interpolated into the label key).
      expect(screen.getByText('historyDetailsIdLabel_tx-1')).toBeInTheDocument();
      expect(screen.queryByTestId('spinner')).not.toBeInTheDocument();
    });

    it('falls back to a generic message when the thrown value is not an Error', async () => {
      setMockRow({ ...baseSendTx });
      mockGetTokenMetadata.mockRejectedValue('a plain string');
      await renderAndLoad();
      expect(screen.getByText('historyDetailsLoadError')).toBeInTheDocument();
    });

    it('hides stale Retry on a failed row read and restores the same receipt after recovery', async () => {
      setMockRow({ ...baseSendTx, status: STATUS_FAILED, error: 'previous failure' });
      const view = await renderAndLoad();
      expect(screen.getByTestId('history-retry-button')).toBeInTheDocument();

      mockRowReadFailed = true;
      view.rerender(<HistoryDetails transactionId="tx-1" />);
      await flush();
      expect(screen.getByText('historyDetailsLoadError')).toBeInTheDocument();
      expect(screen.queryByTestId('history-retry-button')).not.toBeInTheDocument();
      expect(mockRequeueFailedTransaction).not.toHaveBeenCalled();

      mockRowReadFailed = false;
      view.rerender(<HistoryDetails transactionId="tx-1" />);
      await flush();
      expect(screen.getByTestId('history-retry-button')).toBeInTheDocument();
      expect(mockRequeueFailedTransaction).not.toHaveBeenCalled();
    });

    it('shows the not-found error when the row subscription settles empty', async () => {
      mockRow = undefined;
      mockRowLoaded = true;
      await renderAndLoad();
      expect(screen.getByText('historyDetailsLoadError')).toBeInTheDocument();
      expect(screen.getByText('historyDetailsIdLabel_tx-1')).toBeInTheDocument();
    });

    it('calls goBack when the header back button is pressed', async () => {
      setMockRow({ ...baseSendTx });
      await renderAndLoad();
      fireEvent.click(screen.getByTestId('back-button'));
      expect(mockGoBack).toHaveBeenCalledTimes(1);
      expect(mockGoBack).toHaveBeenCalledWith();
    });

    // `/history-details/:transactionId` is its own route, so a reload or a deep link opens it with
    // no history behind it, and `goBack()` is `history.go(-1)`, which does nothing there. This
    // page draws its own header instead of PageLayout's toolbar, so nothing else covers it.
    it('falls back to /history when the back button is pressed on a cold-opened page', async () => {
      mockHistoryPosition = 0;
      setMockRow({ ...baseSendTx });
      await renderAndLoad();
      fireEvent.click(screen.getByTestId('back-button'));
      expect(mockNavigate).toHaveBeenCalledWith('/history', 'replacestate');
      expect(mockGoBack).not.toHaveBeenCalled();
    });
  });

  describe('iOS edge-swipe back', () => {
    async function swipeBack(historyPosition: number) {
      mockIOS = true;
      mockHistoryPosition = historyPosition;
      setMockRow({ ...baseSendTx });
      render(
        <div data-page-layer>
          <HistoryDetails transactionId="tx-1" />
        </div>
      );
      await flush();

      const backButton = screen.getByTestId('back-button');
      const start = { identifier: 1, clientX: 5, clientY: 100 };
      const end = { ...start, clientX: 100 };
      fireEvent.touchStart(backButton, { touches: [start] });
      fireEvent.touchMove(backButton, { touches: [end] });
      expect(mockGoBack).not.toHaveBeenCalled();
      expect(mockNavigate).not.toHaveBeenCalled();
      fireEvent.touchEnd(backButton, { changedTouches: [end] });
      return backButton;
    }

    it('labels the committed history pop as an edge swipe and latches the chevron', async () => {
      const backButton = await swipeBack(1);
      expect(mockGoBack).toHaveBeenCalledTimes(1);
      fireEvent.click(backButton);
      expect(mockGoBack).toHaveBeenCalledTimes(1);
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(mockGoBack).toHaveBeenCalledWith('edge_swipe');
    });

    it('labels the cold fallback replace as an edge swipe and latches the chevron', async () => {
      const backButton = await swipeBack(0);
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      fireEvent.click(backButton);
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      expect(mockGoBack).not.toHaveBeenCalled();
      expect(mockNavigate).toHaveBeenCalledWith('/history', 'replacestate', 'edge_swipe');
    });
  });

  describe('native iOS edge-swipe back', () => {
    let onNativeBack: (payload: { canGoBack: boolean }) => void;

    beforeAll(async () => {
      jest.mocked(isMobile).mockReturnValue(true);
      await initMobileBackHandler();
      const backListener = jest.mocked(App.addListener).mock.calls.find(([name]) => name === 'backButton')?.[1];
      if (!backListener) throw new Error('Expected the Capacitor backButton listener');
      onNativeBack = backListener;
    });

    beforeEach(() => {
      _resetEdgeSwipeOwnershipForTest();
      jest.mocked(isMobile).mockReturnValue(true);
      mockIOS = true;
      setMockRow({ ...baseSendTx });
    });

    async function renderNativeBackRoute() {
      render(
        <>
          <MobileBackBridge />
          <HistoryDetails transactionId="tx-1" />
        </>
      );
      await flush();
    }

    it.each([
      { historyPosition: 1, backCalls: [['edge_swipe']], navigateCalls: [] },
      { historyPosition: 0, backCalls: [], navigateCalls: [['/history', 'replacestate', 'edge_swipe']] }
    ])(
      'attributes a native swipe exactly once at history position $historyPosition',
      async ({ historyPosition, backCalls, navigateCalls }) => {
        mockHistoryPosition = historyPosition;
        await renderNativeBackRoute();
        const payload = { canGoBack: historyPosition > 0, source: 'edge_swipe' };

        act(() => onNativeBack(payload));

        expect(mockGoBack.mock.calls).toEqual(backCalls);
        expect(mockNavigate.mock.calls).toEqual(navigateCalls);

        fireEvent.click(screen.getByTestId('back-button'));
        expect(mockGoBack.mock.calls.length + mockNavigate.mock.calls.length).toBe(1);
      }
    );

    it('keeps overlay and lock priority, and leaves ordinary back untagged', async () => {
      await renderNativeBackRoute();
      const payload = { canGoBack: true, source: 'edge_swipe' };
      const overlay = jest.fn(() => true);
      const unregister = registerMobileBackHandler(overlay, { overlay: true });
      try {
        act(() => onNativeBack(payload));
        expect(overlay).toHaveBeenCalledTimes(1);
        expect(mockGoBack).not.toHaveBeenCalled();
      } finally {
        unregister();
      }

      mockWalletLocked = true;
      act(() => onNativeBack(payload));
      expect(mockGoBack).not.toHaveBeenCalled();

      mockWalletLocked = false;
      act(() => onNativeBack({ canGoBack: true }));
      expect(mockGoBack.mock.calls).toEqual([[]]);
      expect(mockNavigate).not.toHaveBeenCalled();
    });
  });

  describe('header close control', () => {
    // The header used to carry a close X for swap rows (a shortcut straight
    // home) alongside the back button. It is gone: the back button is the
    // only way off this page now, for every transaction type.
    it('renders no close X for an ordinary transaction', async () => {
      setMockRow({ ...baseSendTx });
      await renderAndLoad();
      expect(screen.queryByTestId('header-close')).not.toBeInTheDocument();
    });

    it('renders no close X for a swap row either', async () => {
      setMockRow({
        ...baseSendTx,
        type: 'swap',
        amount: undefined,
        faucetId: 'faucet-1',
        outputNoteIds: undefined,
        transactionId: undefined,
        extraInputs: { orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }
      });
      await renderAndLoad();
      expect(screen.queryByTestId('header-close')).not.toBeInTheDocument();
    });
  });

  describe('pending-cancel action', () => {
    const STATUS_QUEUED = 0;

    it('still renders the cancel button for a queued transaction and cancels on click', async () => {
      setMockRow({ ...baseSendTx, status: STATUS_QUEUED, displayMessage: 'Sending' });
      await renderAndLoad();

      const cancelButton = screen.getByTestId('history-cancel-button');
      expect(cancelButton).toBeInTheDocument();

      fireEvent.click(cancelButton);
      await flush();

      expect(mockCancelTransactionById).toHaveBeenCalledWith('tx-1', 'Transaction was cancelled by user');
    });
  });

  describe('sent transaction rendering', () => {
    it('names a send of the bridge faucet by the testnet label and still prices it as USDC', async () => {
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      setMockRow({ ...baseSendTx, faucetId: MIDEN_USDC_FAUCET });
      await renderAndLoad();

      expect(screen.getByText('1000 Test Epoch USDC')).toBeInTheDocument();
      expect(screen.getByText('historyDetailsFiatApprox_$2,000.00')).toBeInTheDocument();
    });

    it('renames a send of the bridge faucet by the testnet label once the bridge config publishes', async () => {
      setMockRow({ ...baseSendTx, faucetId: MIDEN_USDC_FAUCET });
      await renderAndLoad();
      expect(screen.getByText('1000 MID')).toBeInTheDocument();

      act(() => {
        mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
        publishMockBridgeSnapshot();
      });

      expect(screen.getByText('1000 Test Epoch USDC')).toBeInTheDocument();
    });

    it('renders amount, token, fiat, status, date, external tx id, from/to and notes', async () => {
      setMockRow({ ...baseSendTx, faucetId: MIDEN_USDC_FAUCET });
      await renderAndLoad();

      // A completed send leads with the token hero: "You sent" over the amount; the recipient is the To row.
      expect(screen.getByText('youSent')).toBeInTheDocument();
      expect(screen.getByText('1000 MID')).toBeInTheDocument();
      // Fiat: |1000| * price(2) => 2000.00, interpolated into the fiat key.
      expect(screen.getByText('historyDetailsFiatApprox_$2,000.00')).toBeInTheDocument();

      // Status pill fed the raw status.
      expect(screen.getByTestId('status-pill')).toHaveAttribute('data-status', String(STATUS_COMPLETED));

      // Date row uses our formatDate stub.
      expect(rowByLabel('date')?.textContent).toContain('formatted:1700000000');

      // External tx id row → HashChip + explorer link built from getExplorerTxUrl
      // (the override-aware helper), NOT a hardcoded testnet URL.
      const txRow = rowByLabel('txIdLabel')!;
      expect(txRow.querySelector('[data-testid="hash-chip"]')?.textContent).toBe('ext-tx-1');
      expect(txRow.querySelector('a[data-testid="external-link"]')).toHaveAttribute(
        'href',
        'https://custom-explorer.test/tx/ext-tx-1'
      );

      // 'Sent' => from = accountId (matches current account) / to = secondaryAccountId (matches allAccounts).
      const fromChip = rowByLabel('from')!.querySelector('[data-testid="address-chip"]')!;
      expect(fromChip).toHaveAttribute('data-address', 'acct-A');
      expect(fromChip).toHaveAttribute('data-displayname', 'you (Mine)');
      const toChip = rowByLabel('to')!.querySelector('[data-testid="address-chip"]')!;
      expect(toChip).toHaveAttribute('data-address', 'acct-B');
      expect(toChip).toHaveAttribute('data-displayname', 'you (Other)');

      // From/To account links also come from getExplorerAccountUrl (override-aware).
      expect(rowByLabel('from')!.querySelector('a[data-testid="external-link"]')).toHaveAttribute(
        'href',
        'https://custom-explorer.test/account/acct-A'
      );
      expect(rowByLabel('to')!.querySelector('a[data-testid="external-link"]')).toHaveAttribute(
        'href',
        'https://custom-explorer.test/account/acct-B'
      );

      // Notes section: created count = outputNoteIds length.
      expect(rowByLabel('created')?.textContent).toBe('1');

      // Transfer details and Notes are separated by the neutral fill rule, whatever the type.
      const dividers = screen.getAllByTestId('history-section-divider');
      expect(dividers).toHaveLength(2);
      dividers.forEach(divider => expect(divider).toHaveStyle({ backgroundColor: 'var(--ds-fill)' }));

      // Not a swap → no order-tracking card.
      expect(screen.queryByTestId('swap-order-card')).not.toBeInTheDocument();
    });

    // The estimate prices the figure the hero prints, a payment rounded up to 1234.568, not the unrounded amount.
    it('prices a send at the amount its hero shows', async () => {
      const { formatBigInt } = jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers');
      jest.mocked(formatAmount).mockImplementation((amount, decimals) => formatBigInt(amount, decimals));
      setMockRow({ ...baseSendTx, faucetId: MIDEN_USDC_FAUCET, amount: 1_234_567_891n }); // 1234.567891 at 6 decimals.
      await renderAndLoad();

      expect(screen.getByText('1234.568 MID')).toBeInTheDocument();
      expect(screen.getByText('historyDetailsFiatApprox_$2,469.14')).toBeInTheDocument();
      expect(screen.queryByText('historyDetailsFiatApprox_$2,469.13')).not.toBeInTheDocument();
    });

    it('rounds an outgoing amount up in the hero', async () => {
      const { formatBigInt } = jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers');
      jest.mocked(formatAmount).mockImplementation((amount, decimals) => formatBigInt(amount, decimals));
      setMockRow({ ...baseSendTx, faucetId: MIDEN_USDC_FAUCET, amount: 1_234_500n }); // 1.2345 at 6 decimals.
      await renderAndLoad();

      expect(screen.getByText('1.235 MID')).toBeInTheDocument();
    });

    it('estimates IETH at the ETH price, the symbol the feed quotes it under', async () => {
      // The document lists IETH, priced at ETH.
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      mockGetTokenMetadata.mockResolvedValue({ symbol: 'IETH', decimals: 8 });
      mockWalletStore.setState({ tokenPrices: { ETH: { price: 3000, kind: 'fixed' } } });
      setMockRow({ ...baseSendTx, faucetId: TEST_TOKEN_IETH.faucetId, amount: 2n });
      await renderAndLoad();

      expect(screen.getByText('historyDetailsFiatApprox_$6,000.00')).toBeInTheDocument();
    });

    it('gives no estimate for a token the feed does not quote, never a $1 figure', async () => {
      mockWalletStore.setState({ tokenPrices: {} });
      setMockRow({ ...baseSendTx });
      await renderAndLoad();

      expect(screen.getByText('1000 MID')).toBeInTheDocument();
      expect(screen.queryByText(/historyDetailsFiatApprox/)).not.toBeInTheDocument();
    });

    // The placeholder's 6 decimals are a guess. Converting an 18-decimal token by
    // them yields a number a trillion times too large, and the fiat estimate turns
    // that invented quantity into an invented dollar value.
    it('withholds the fiat estimate when the faucet has no known scale', async () => {
      mockGetTokenMetadata.mockResolvedValue({ symbol: 'MID', decimals: 6, scaleIsUnknown: true });
      setMockRow({ ...baseSendTx, faucetId: MIDEN_USDC_FAUCET });
      await renderAndLoad();

      expect(screen.queryByText(/historyDetailsFiatApprox/)).not.toBeInTheDocument();
    });

    it('shows the address itself when the account is unknown (no display name)', async () => {
      setMockRow({ ...baseSendTx, secondaryAccountId: 'stranger' });
      await renderAndLoad();
      const toChip = rowByLabel('to')!.querySelector('[data-testid="address-chip"]')!;
      expect(toChip).toHaveAttribute('data-displayname', '');
      expect(toChip.textContent).toBe('stranger');
    });

    it('swaps from/to for an inbound transaction and hides optional rows when data is absent', async () => {
      setMockRow({
        ...baseSendTx,
        type: 'consume',
        displayMessage: 'Received',
        transactionId: undefined, // no external tx id row
        amount: 0n, // falsy → amount undefined → no amount span / no fiat
        faucetId: undefined, // no metadata → token undefined
        outputNoteIds: ['note-x'] // still has note data
      });
      await renderAndLoad();

      // Inbound: from = secondaryAccountId (acct-B, the note sender), to = accountId (acct-A).
      expect(rowByLabel('from')!.querySelector('[data-testid="address-chip"]')).toHaveAttribute(
        'data-address',
        'acct-B'
      );
      // A receive lands in the open account, so it shows no To row.
      expect(rowByLabel('to')).toBeUndefined();

      // No external tx id row.
      expect(rowByLabel('txIdLabel')).toBeUndefined();
      // No amount span (amount undefined) → fiat also absent.
      expect(screen.queryByText('historyDetailsFiatApprox_$2,000.00')).not.toBeInTheDocument();
    });

    it.each([
      ['queued', 'Sending'],
      ['cancelled', 'Failed']
    ])('keeps From/To pointing outward on a %s send', async (_label, displayMessage) => {
      // `cancelTransaction` overwrites `displayMessage` with 'Failed', and a send
      // reads 'Sending' until it completes. Direction must come from the type, or
      // both of those render "From: <recipient> / To: <your own account>".
      setMockRow({ ...baseSendTx, displayMessage });
      await renderAndLoad();

      expect(rowByLabel('from')!.querySelector('[data-testid="address-chip"]')).toHaveAttribute(
        'data-address',
        'acct-A'
      );
      expect(rowByLabel('to')!.querySelector('[data-testid="address-chip"]')).toHaveAttribute('data-address', 'acct-B');
    });

    it('hides the notes section entirely when there is no note data', async () => {
      setMockRow({ ...baseSendTx, outputNoteIds: undefined });
      await renderAndLoad();
      expect(rowByLabel('created')).toBeUndefined();
    });

    it('treats a present-but-empty-first note id as note data via the outputNoteIds branch', async () => {
      // noteId = outputNoteIds[0] = '' (falsy) but outputNoteIds.length > 0 → hasNoteData true.
      setMockRow({ ...baseSendTx, outputNoteIds: [''] });
      await renderAndLoad();
      expect(rowByLabel('created')?.textContent).toBe('1');
    });

    it('shows a placeholder for an invalid amount and omits fiat', async () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { formatAmount } = require('lib/shared/format');
      formatAmount.mockReturnValue('NaN');
      setMockRow({ ...baseSendTx });
      await renderAndLoad();

      // A non-finite amount shows the shared '—' placeholder in the summary badge.
      expect(screen.getByText('— MID')).toBeInTheDocument();
      // formatFiatDisplayAmount → non-finite → undefined → no fiat line.
      expect(screen.queryByText(/historyDetailsFiatApprox/)).not.toBeInTheDocument();
    });

    it('renders address chips even when there is no current account (optional-chaining branch)', async () => {
      mockAccount = undefined;
      setMockRow({ ...baseSendTx, secondaryAccountId: 'acct-B' });
      await renderAndLoad();
      // account undefined → falls through to allAccounts lookup for the matching id.
      expect(rowByLabel('to')!.querySelector('[data-testid="address-chip"]')).toHaveAttribute(
        'data-displayname',
        'you (Other)'
      );
      // 'acct-A' now matches no account → shown raw.
      expect(rowByLabel('from')!.querySelector('[data-testid="address-chip"]')).toHaveAttribute('data-displayname', '');
    });
  });

  // The faucet behind the asset a row moved: documented in the FAQ, shown
  // nowhere in the app until now (Ivan had to pull the FAQ entry because of it).
  describe('faucet id row', () => {
    it("shows a send's faucet as a copyable chip over the account explorer", async () => {
      setMockRow({ ...baseSendTx });
      await renderAndLoad();

      const row = rowByLabel('faucetId')!;
      expect(row.querySelector('[data-testid="hash-chip"]')?.textContent).toBe('faucet-1');
      // A faucet IS an account, so the link is the account explorer, built from
      // the same override-aware helper the From/To rows use.
      expect(row.querySelector('a[data-testid="external-link"]')).toHaveAttribute(
        'href',
        'https://custom-explorer.test/account/faucet-1'
      );
    });

    it("shows the claimed asset's faucet on a receive", async () => {
      setMockRow({
        ...baseSendTx,
        type: 'consume',
        displayMessage: 'Received',
        displayIcon: 'RECEIVE',
        faucetId: 'faucet-claimed',
        noteId: 'note-1',
        noteIds: ['note-1'],
        outputNoteIds: undefined
      });
      await renderAndLoad();

      expect(rowByLabel('faucetId')?.querySelector('[data-testid="hash-chip"]')?.textContent).toBe('faucet-claimed');
    });

    it('shows the faucet an outbound bridge moved', async () => {
      setMockRow({
        ...baseSendTx,
        type: 'bridged-send',
        faucetId: 'faucet-bridged',
        extraInputs: { provider: 'agglayer', destinationAddress: '0xdest', destinationNetwork: 'sepolia' }
      });
      await renderAndLoad();

      expect(rowByLabel('faucetId')?.querySelector('[data-testid="hash-chip"]')?.textContent).toBe('faucet-bridged');
    });

    it('shows the faucet a lending deposit moved', async () => {
      setMockRow({
        ...baseSendTx,
        type: 'earn-deposit',
        faucetId: 'faucet-deposited',
        displayMessage: 'Deposited to lending',
        extraInputs: {
          evmRecipient: '0x2222222222222222222222222222222222222222',
          marketUid: 'DUMMY_LENDING:11155111:0xunderlying',
          sourceFaucetId: 'faucet-deposited'
        }
      });
      await renderAndLoad();

      expect(rowByLabel('faucetId')?.querySelector('[data-testid="hash-chip"]')?.textContent).toBe('faucet-deposited');
    });

    // A guardian switch, a key rotation and a dApp `execute` move no asset and
    // carry no `faucetId`, so they get no row rather than an empty one.
    it('renders no row for a transaction with no faucet', async () => {
      setMockRow({ ...baseSendTx, type: 'execute', faucetId: undefined, amount: undefined });
      await renderAndLoad();

      expect(rowByLabel('faucetId')).toBeUndefined();
      // Neither shape: no single row, and no per-asset card either.
      expect(sectionByTitle('faucetIds')).toBeUndefined();
    });

    // Accept All consumes every waiting transfer in ONE `consume`, and those
    // notes can come from different faucets. `tx.faucetId` is only the FIRST of
    // them, so the single row above named one faucet and said nothing about the
    // rest - the batch's other assets were attributed to it silently.
    describe('multi-faucet breakdown', () => {
      const batchClaim = (overrides: Tx = {}): Tx => ({
        ...baseSendTx,
        type: 'consume',
        displayMessage: 'Received',
        displayIcon: 'RECEIVE',
        outputNoteIds: undefined,
        noteId: 'note-1',
        noteIds: ['note-1', 'note-2', 'note-3'],
        amount: 20n,
        faucetId: 'faucet-1',
        assetTotals: [
          { faucetId: 'faucet-1', amount: 20n },
          { faucetId: 'faucet-2', amount: 10n },
          { faucetId: 'faucet-3', amount: 5n }
        ],
        ...overrides
      });

      const seedThreeFaucets = () =>
        act(() =>
          mockWalletStore.setState({
            assetsMetadata: {
              'faucet-1': { name: 'Alpha', symbol: 'ALPHA', decimals: 6 },
              'faucet-2': { name: 'Beta', symbol: 'BETA', decimals: 6 },
              'faucet-3': { name: 'Gamma', symbol: 'GAMMA', decimals: 6 }
            }
          })
        );

      it('names every faucet a batch accept swept up, each beside its own asset', async () => {
        seedThreeFaucets();
        setMockRow(batchClaim());
        await renderAndLoad();

        const rows = Array.from(sectionByTitle('faucetIds')!.querySelectorAll('[data-testid="detail-row"]'));
        // Which faucet gave the reader what: the asset and quantity it
        // contributed, not three bare ids under a hero that names one of them.
        expect(rows.map(row => row.getAttribute('data-label'))).toEqual([
          '0.00002 ALPHA',
          '0.00001 BETA',
          '0.000005 GAMMA'
        ]);
        expect(rows.map(row => row.querySelector('[data-testid="hash-chip"]')?.textContent)).toEqual([
          'faucet-1',
          'faucet-2',
          'faucet-3'
        ]);
        // Three DISTINCT account-explorer links, built from the same
        // override-aware helper the From/To and single-faucet rows use.
        expect(rows.map(row => row.querySelector('a[data-testid="external-link"]')?.getAttribute('href'))).toEqual([
          'https://custom-explorer.test/account/faucet-1',
          'https://custom-explorer.test/account/faucet-2',
          'https://custom-explorer.test/account/faucet-3'
        ]);
        // The row that named `tx.faucetId` alone is gone - it IS the bug here.
        expect(rowByLabel('faucetId')).toBeUndefined();
      });

      it('keeps the single row for a claim whose notes all share one faucet', async () => {
        seedThreeFaucets();
        setMockRow(batchClaim({ assetTotals: [{ faucetId: 'faucet-1', amount: 20n }] }));
        await renderAndLoad();

        expect(sectionByTitle('faucetIds')).toBeUndefined();
        expect(rowByLabel('faucetId')?.querySelector('[data-testid="hash-chip"]')?.textContent).toBe('faucet-1');
        expect(rowByLabel('faucetId')?.querySelector('a[data-testid="external-link"]')).toHaveAttribute(
          'href',
          'https://custom-explorer.test/account/faucet-1'
        );
      });

      // An unresolved faucet has no trustworthy scale, so the same rule the
      // badge and the receipt follow applies: name the asset, withhold the
      // quantity, rather than render an 18-decimal token at the placeholder's 6.
      it('names an unresolved faucet without inventing its quantity', async () => {
        act(() =>
          mockWalletStore.setState({ assetsMetadata: { 'faucet-1': { name: 'Alpha', symbol: 'ALPHA', decimals: 6 } } })
        );
        setMockRow(
          batchClaim({
            assetTotals: [
              { faucetId: 'faucet-1', amount: 20n },
              { faucetId: 'faucet-2', amount: 10n }
            ]
          })
        );
        await renderAndLoad();

        const rows = Array.from(sectionByTitle('faucetIds')!.querySelectorAll('[data-testid="detail-row"]'));
        expect(rows.map(row => row.getAttribute('data-label'))).toEqual(['0.00002 ALPHA', 'Unknown']);
      });
    });
  });

  // "You received" says the funds arrived, so only a completed receive leads with it; a claim still
  // queued, running, failed or not confirmed keeps the generic hero and its status pill.
  describe('receive hero', () => {
    const receiveTx = (overrides: Tx = {}): Tx => ({
      ...baseSendTx,
      type: 'consume',
      displayMessage: 'Received',
      displayIcon: 'RECEIVE',
      ...overrides
    });

    it('leads a completed receive with "You received"', async () => {
      setMockRow(receiveTx({ status: 2 }));
      await renderAndLoad();

      expect(screen.getByText('youReceived')).toBeInTheDocument();
    });

    it('lists the same rows as its success page, with the technical ones under More details', async () => {
      setMockRow(receiveTx({ status: 2, noteId: 'note-1', noteIds: ['note-1'], noteType: 'public' }));
      await renderAndLoad();

      const labelsIn = (root: ParentNode) =>
        Array.from(root.querySelectorAll('[data-testid="detail-row"]')).map(row => row.getAttribute('data-label'));
      const fold = screen.getByTestId('detail-disclosure');
      expect(fold).toHaveAttribute('data-title', 'moreDetails');
      expect(labelsIn(fold)).toEqual(['faucetId', 'noteTypeLabel', 'notesConsumed']);
      expect(labelsIn(document).slice(0, 3)).toEqual(['status', 'date', 'from']);
    });

    it.each([
      ['queued', 0],
      ['generating', 1],
      ['failed', 3],
      ['unconfirmed', 4]
    ])('does not say "You received" on a %s receive', async (_label, status) => {
      setMockRow(receiveTx({ status }));
      await renderAndLoad();

      expect(screen.queryByText('youReceived')).not.toBeInTheDocument();
    });

    it('does not show the single-token "You received" hero on a multi-asset consume', async () => {
      setMockRow(
        receiveTx({
          status: 2,
          assetTotals: [
            { faucetId: 'faucet-1', amount: 5_000_000n },
            { faucetId: 'faucet-2', amount: 3_000_000n }
          ]
        })
      );
      await renderAndLoad();

      expect(screen.queryByText('youReceived')).not.toBeInTheDocument();
    });
  });

  // A batch claim consumes INPUT notes, so its Notes card lists what it claimed
  // rather than counting outputs it never created (#732).
  describe('batch-claim notes card', () => {
    const consumeTx = (overrides: Tx = {}): Tx => ({
      ...baseSendTx,
      type: 'consume',
      displayMessage: 'Received',
      displayIcon: 'RECEIVE',
      outputNoteIds: undefined,
      noteType: 'private',
      noteId: 'note-1',
      noteIds: ['note-1', 'note-2', 'note-3'],
      ...overrides
    });

    it('lists the consumed input notes instead of an output count on a completed claim', async () => {
      setMockRow(consumeTx());
      await renderAndLoad();

      expect(rowByLabel('created')).toBeUndefined();
      const consumed = rowByLabel('notesConsumed')!;
      expect(consumed.querySelector('[data-testid="history-consumed-notes"]')).not.toBeNull();
      expect(Array.from(consumed.querySelectorAll('[data-testid="hash-chip"]')).map(chip => chip.textContent)).toEqual([
        'note-1',
        'note-2',
        'note-3'
      ]);
      // Storage mode of the claimed notes, shown only for the two known modes.
      expect(rowByLabel('noteTypeLabel')?.textContent).toBe('private');
    });

    it.each([
      ['queued', 0],
      ['generating', 1],
      ['failed', 3]
    ])('claims nothing yet on a %s row, so the whole card stays closed', async (_label, status) => {
      // `noteIds` is stamped at QUEUE time. Without the status gate the card
      // reports notes as "Consumed" while they are still sitting claimable.
      setMockRow(consumeTx({ status }));
      await renderAndLoad();

      expect(rowByLabel('consumed')).toBeUndefined();
      expect(rowByLabel('notesConsumed')).toBeUndefined();
      // And it must not degrade into "Created: 0" either - the note type alone
      // does not open the card.
      expect(rowByLabel('created')).toBeUndefined();
      expect(rowByLabel('noteTypeLabel')).toBeUndefined();
    });

    it('falls back to the scalar noteId on a legacy claim with no noteIds array', async () => {
      setMockRow(consumeTx({ noteIds: undefined }));
      await renderAndLoad();

      expect(
        Array.from(rowByLabel('notesConsumed')!.querySelectorAll('[data-testid="hash-chip"]')).map(c => c.textContent)
      ).toEqual(['note-1']);
    });

    it('omits the note-type row for a storage mode that is neither private nor public', async () => {
      setMockRow(consumeTx({ noteType: 'P2ID' }));
      await renderAndLoad();
      expect(rowByLabel('noteTypeLabel')).toBeUndefined();
      expect(rowByLabel('notesConsumed')).toBeDefined();
    });

    // A "Claim All" is bounded only by how many notes the user had waiting, so
    // an uncapped list can be hundreds of rows long.
    it('previews five notes behind a "+N more" tap and reveals the rest on click', async () => {
      const noteIds = Array.from({ length: 8 }, (_, i) => `note-${i}`);
      setMockRow(consumeTx({ noteId: noteIds[0], noteIds }));
      await renderAndLoad();

      // Scoped to the notes list: the external-tx-id row renders a chip too.
      const chips = () =>
        Array.from(screen.getByTestId('history-consumed-notes').querySelectorAll('[data-testid="hash-chip"]')).map(
          chip => chip.textContent
        );
      expect(chips()).toEqual(['note-0', 'note-1', 'note-2', 'note-3', 'note-4']);

      const showAll = screen.getByTestId('history-consumed-notes-show-all');
      expect(showAll.textContent).toBe('showAllNotes_3');

      fireEvent.click(showAll);

      expect(chips()).toEqual(noteIds);
      expect(screen.queryByTestId('history-consumed-notes-show-all')).toBeNull();
      // Expanded, every chip still keeps its own tap target (#1046).
      expect(
        Array.from(screen.getByTestId('history-consumed-notes').querySelectorAll('[data-testid="hash-chip"]')).map(
          chip => chip.getAttribute('data-compact-hit-area')
        )
      ).toEqual(Array(8).fill('true'));
    });

    it('gives each chip of a two-note list a compact hit area, while a lone row chip keeps the taller one', async () => {
      // Two notes is the smallest list with a neighbour, so it pins where the opt-out starts.
      setMockRow(consumeTx({ noteId: 'note-0', noteIds: ['note-0', 'note-1'] }));
      await renderAndLoad();

      const list = () => screen.getByTestId('history-consumed-notes');
      const compactFlags = () =>
        Array.from(list().querySelectorAll('[data-testid="hash-chip"]')).map(chip =>
          chip.getAttribute('data-compact-hit-area')
        );
      expect(compactFlags()).toEqual(['true', 'true']);

      // The external-tx-id row renders a chip of its own, outside the list.
      const rowChips = screen.getAllByTestId('hash-chip').filter(chip => !list().contains(chip));
      expect(rowChips.length).toBeGreaterThan(0);
      rowChips.forEach(chip => expect(chip).toHaveAttribute('data-compact-hit-area', 'false'));
    });

    it('leaves a one-note list its taller hit area, since it has no neighbour to protect', async () => {
      setMockRow(consumeTx({ noteId: 'note-0', noteIds: ['note-0'] }));
      await renderAndLoad();

      const chip = screen.getByTestId('history-consumed-notes').querySelector('[data-testid="hash-chip"]');
      expect(chip).toHaveAttribute('data-compact-hit-area', 'false');
    });

    it('shows no expand affordance at exactly the preview count', async () => {
      const noteIds = Array.from({ length: 5 }, (_, i) => `note-${i}`);
      setMockRow(consumeTx({ noteId: noteIds[0], noteIds }));
      await renderAndLoad();

      expect(
        Array.from(screen.getByTestId('history-consumed-notes').querySelectorAll('[data-testid="hash-chip"]')).map(
          c => c.textContent
        )
      ).toEqual(noteIds);
      expect(screen.queryByTestId('history-consumed-notes-show-all')).toBeNull();
    });

    // The estimate is priced off the primary faucet alone, so under a hero that
    // lists several assets it reads as the total while understating it.
    it('suppresses the fiat estimate when the claim spans several faucets', async () => {
      setMockRow(
        consumeTx({
          faucetId: MIDEN_USDC_FAUCET,
          amount: 20n,
          assetTotals: [
            { faucetId: MIDEN_USDC_FAUCET, amount: 20n },
            { faucetId: 'faucet-2', amount: 10n }
          ]
        })
      );
      await renderAndLoad();

      expect(screen.queryByText(/historyDetailsFiatApprox/)).not.toBeInTheDocument();
    });

    it('keeps the fiat estimate when the claim is a single faucet', async () => {
      setMockRow(
        consumeTx({
          faucetId: MIDEN_USDC_FAUCET,
          amount: 20n,
          assetTotals: [{ faucetId: MIDEN_USDC_FAUCET, amount: 20n }]
        })
      );
      await renderAndLoad();

      expect(screen.getByText('historyDetailsFiatApprox_$40.00')).toBeInTheDocument();
    });

    // A claim's hero is its badge, which rounds the amount for display; the estimate prices the exact amount.
    it('prices a claim at the full amount its badge shows', async () => {
      const { formatBigInt } = jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers');
      jest.mocked(formatAmount).mockImplementation((amount, decimals) => formatBigInt(amount, decimals));
      act(() =>
        mockWalletStore.setState({
          assetsMetadata: { [MIDEN_USDC_FAUCET]: { name: 'Mid', symbol: 'MID', decimals: 6 } }
        })
      );
      setMockRow(consumeTx({ faucetId: MIDEN_USDC_FAUCET, amount: 1_234_567_891n })); // 1234.567891 at 6 decimals.
      await renderAndLoad();

      expect(screen.getByText('1234.56 MID')).toBeInTheDocument();
      expect(screen.getByText('historyDetailsFiatApprox_$2,469.14')).toBeInTheDocument();
    });
  });

  describe('swap order tracking', () => {
    // Orders the wallet writes today always carry an expiry, which is what makes
    // auto-settlement reachable; tests covering rows persisted before that stamp
    // existed override it back to undefined.
    const swapTx = (extra: Record<string, unknown>): Tx => ({
      ...baseSendTx,
      type: 'swap',
      amount: undefined,
      faucetId: 'faucet-1',
      outputNoteIds: undefined,
      transactionId: undefined,
      extraInputs: { expiresAt: 1_700_000_120, ...extra }
    });

    it('shows a recovered swap with its requested token and linked receive', async () => {
      mockGetSwapTokenByFaucetId.mockImplementation((faucetId: string) => ({
        symbol: faucetId === 'req-faucet' ? 'IETH' : 'MIDEN',
        decimals: 8
      }));
      setMockRow({
        ...swapTx({ orderId: '42', requestedFaucetId: 'req-faucet', requestedAmount: 30n, autoConsume: false }),
        recovered: true,
        restoredFromBackup: true
      });
      setMockSettlementNotes({
        settled: ['payback'],
        reclaimed: [],
        reclaimedTransactions: [],
        settledTransactions: [
          {
            id: 'receive',
            noteIds: ['payback'],
            amount: 30n,
            faucetId: 'req-faucet',
            completedAt: 1_700_000_100
          }
        ]
      });
      await renderAndLoad();
      expect(screen.getByTestId('swap-order-card')).toBeInTheDocument();
      expect(screen.getByTestId('swap-order-amount-filled')).toHaveTextContent(
        'swapAmountProgress_0.0000003_0.0000003_ IETH'
      );
      expect(screen.getByTestId('swap-settled-notes')).toHaveTextContent('payback');
    });

    it('resolves the requested token via the swap registry and shows a filled order', async () => {
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      // A filled order has nothing outstanding - a lineage reporting 'filled'
      // with a remainder is a shape the protocol cannot produce, and asserting
      // on it hid the difference between a full and a partial fill.
      seedTracking({
        orderId: '42',
        state: 'filled',
        currentDepth: 2,
        remainingOffered: 0n,
        remainingRequested: 0n
      });
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));
      await renderAndLoad();

      expect(screen.getByTestId('swap-order-card')).toBeInTheDocument();
      expect(screen.getByTestId('swap-order-status').textContent).toBe('orderStatusFilled');
      // There is deliberately no fill-count meter: the lineage only tells us
      // how much remains, not how many fills the order will ultimately need.
      expect(screen.queryByTestId('swap-order-fill-rounds')).not.toBeInTheDocument();
      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe(
        'swapAmountProgress_0.00001_0.00001_ ETH'
      );
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');

      expect(mockGetTokenMetadata).not.toHaveBeenCalled();
      expect(screen.queryByText('swapOpenPendingNotes')).not.toBeInTheDocument();
      expect(screen.queryByText('cancel')).not.toBeInTheDocument();
    });

    // The swap hero rounds the offered amount for display; the estimate prices the exact amount, whether or not the order
    // carries a requested amount (without one the summary badge has no content).
    it.each([
      ['an order', { requestedAmount: 1000n }],
      ['an order with no requested amount', {}]
    ])('prices %s at the offered amount its hero shows', async (_label, requested) => {
      const { formatBigInt } = jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers');
      jest.mocked(formatAmount).mockImplementation((amount, decimals) => formatBigInt(amount, decimals));
      setMockRow({
        ...swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', ...requested }),
        faucetId: MIDEN_USDC_FAUCET,
        amount: 1_234_567_891n // 1234.567891 at the mocked faucet's 6 decimals.
      });
      await renderAndLoad();

      expect(within(screen.getByTestId('swap-order-hero')).getByText(/^1234\.5679 /)).toBeInTheDocument();
      expect(screen.getByText('historyDetailsFiatApprox_$2,469.14')).toBeInTheDocument();
    });

    it('does not call an unsettled order Confirmed while the list calls it Pending', async () => {
      // A swap row is Completed the moment the order note is created: the
      // place-order transaction confirmed, the swap did not. The list chip
      // already says Pending, so a Confirmed pill here contradicted both the
      // list and the "Open" line directly beneath it.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedTracking({
        orderId: '42',
        state: 'active',
        currentDepth: 0,
        remainingOffered: 1000n,
        remainingRequested: 1000n
      });
      setMockSettlementNotes(settlementNotes([]));
      setMockRow(
        swapTx({
          orderId: 42n,
          requestedFaucetId: 'req-faucet',
          requestedAmount: 1000n,
          expiresAt: Math.floor(Date.now() / 1000) + 3600
        })
      );

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-status').textContent).toBe('orderStatusActive');
    });

    it('keeps a way off the screen once the order is filled, via the header back button only', async () => {
      // The receipt no longer owns its own dismiss control; the only way off
      // this screen in any order state is the page's own back button.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedTracking({
        orderId: '42',
        state: 'filled',
        currentDepth: 2,
        remainingOffered: 0n,
        remainingRequested: 0n
      });
      setMockSettlementNotes(settlementNotes([]));
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-status').textContent).toBe('orderStatusFilled');
      expect(screen.queryByText('close')).not.toBeInTheDocument();
      expect(screen.getByTestId('back-button')).toBeInTheDocument();
    });

    it('calls a partly-matched open order partially filled, not open', async () => {
      // 600 of 1000 matched on the DEX with the order still live. "Open" alone
      // understates it and the bar would be the only hint that anything landed.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedTracking({
        orderId: '42',
        state: 'active',
        currentDepth: 2,
        remainingOffered: 0n,
        remainingRequested: 400n
      });
      setMockRow(
        swapTx({
          orderId: 42n,
          requestedFaucetId: 'req-faucet',
          requestedAmount: 1000n,
          expiresAt: Math.floor(Date.now() / 1000) + 3600
        })
      );
      await renderAndLoad();

      expect(screen.getByTestId('swap-order-status').textContent).toBe('orderStatusPartiallyFilled');
      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe(
        'swapAmountProgress_0.000006_0.00001_ ETH'
      );
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '60');
    });

    it('does not announce an expired partial fill as Filled', async () => {
      // The protocol's ordinary partial-fill ending: the expiry batch carries a
      // payback, so it is tagged 'settle' and the local stamp reads 'filled',
      // while the lineage - the authority on the order - says reclaimed
      // (playwright/e2e/tests/swap/swap-partial-fill.spec.ts). Announcing
      // "Filled" here told the user their whole order went through.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedTracking({
        orderId: '42',
        state: 'reclaimed',
        currentDepth: 2,
        remainingOffered: 600n,
        remainingRequested: 600n
      });
      setMockSettlementNotes({
        settled: ['payback-note'],
        reclaimed: [],
        settledTransactions: [
          {
            id: 'consume-1',
            transactionId: 'chain-1',
            noteIds: ['payback-note'],
            amount: 400n,
            faucetId: 'req-faucet',
            completedAt: 1_700_000_100
          }
        ],
        reclaimedTransactions: []
      });
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-status').textContent).toBe('orderStatusPartiallyFilledReclaimed');
      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe(
        'swapAmountProgress_0.000004_0.00001_ ETH'
      );
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40');
    });

    it('falls back to token metadata and reports an absent requested amount as unknown, not as zero', async () => {
      // Registry miss → metadata lookup for the requested faucet (returns {} → no symbol/decimals).
      mockGetSwapTokenByFaucetId.mockReturnValue(undefined);
      seedTracking({
        orderId: '7',
        state: 'reclaimed',
        currentDepth: 0,
        remainingOffered: 0n,
        remainingRequested: 5n
      });
      setMockRow(swapTx({ orderId: 7n, requestedFaucetId: 'req-faucet' }));
      await renderAndLoad();

      expect(screen.getByTestId('swap-order-status').textContent).toBe('orderStatusReclaimed');
      // The row carries no requestedAmount, so the total is unknown and the fill
      // derived from it is too. Defaulting the total to 0 used to render
      // "0 of 0 filled" at 0% - a confident claim about an order this receipt
      // knows nothing about. Unknown progress is indeterminate: no bar, no
      // percentage, no aria-valuenow.
      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe('swapAmountProgress_-_-_');
      expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
      expect(screen.queryByTestId('swap-amount-progress-fill')).not.toBeInTheDocument();
      // Prefix match: the stubbed `t` renders this key as `swapProgressPercent_60`,
      // so an exact-string query returns null whether the element is there or not.
      expect(screen.queryByText(/^swapProgressPercent/)).toBeNull();
      // Two metadata calls: tx faucet + requested faucet.
      expect(mockGetTokenMetadata).toHaveBeenCalledWith('req-faucet');
    });

    it('drops the Pending Notes shortcut once the claim has been observed', async () => {
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedTracking({
        orderId: '9',
        state: 'filled',
        currentDepth: 3,
        remainingOffered: 0n,
        remainingRequested: 0n
      });
      setMockSettlementNotes(settlementNotes(['note-x'], []));
      setMockRow(swapTx({ orderId: 9n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n, autoConsume: false }));

      await renderAndLoad();

      expect(screen.queryByText('swapOpenPendingNotes')).not.toBeInTheDocument();
    });

    it('shows the loading label while the first poll is in flight', async () => {
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      setMockRow(swapTx({ orderId: 5n, requestedFaucetId: 'req-faucet' }));
      await renderAndLoad();

      expect(screen.getByTestId('swap-order-status')).toHaveTextContent('loading');
      expect(screen.getByText('swapMatchingDex')).toBeInTheDocument();
    });

    it('reconciles to Filled once settlement notes are seen locally, even if the lineage still reports active (#486)', async () => {
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      // The on-chain lineage lags - it keeps reporting the order as still active
      // even though its own remainder shows the request fully matched...
      seedTracking({
        orderId: '10',
        state: 'active',
        currentDepth: 1,
        remainingOffered: 0n,
        remainingRequested: 0n
      });
      // ...but this wallet has already observed the settlement consume note.
      setMockSettlementNotes(settlementNotes(['note-x'], []));
      setMockRow(swapTx({ orderId: 10n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));

      await renderAndLoad();

      // Local settlement is the source of truth: show Filled and drop the spinner
      // instead of sitting on "Active" with a flickering loader.
      expect(screen.getByTestId('swap-order-status')).toHaveTextContent('orderStatusFilled');
      expect(screen.queryByText('swapMatchingDex')).not.toBeInTheDocument();
    });

    it('reconciles to Reclaimed when the local settlement is a reclaim (#486)', async () => {
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedTracking({
        orderId: '11',
        state: 'active',
        currentDepth: 1,
        remainingOffered: 1000n,
        // Nothing was ever matched, so this is a plain reclaim.
        remainingRequested: 1000n
      });
      setMockSettlementNotes(settlementNotes([], ['note-r']));
      setMockRow(swapTx({ orderId: 11n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-status')).toHaveTextContent('orderStatusReclaimed');
      expect(screen.queryByText('swapMatchingDex')).not.toBeInTheDocument();
    });

    it('treats a mixed settle+reclaim order as Filled - a settle consume outranks a reclaim (#486)', async () => {
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedTracking({
        orderId: '12',
        state: 'active',
        currentDepth: 1,
        remainingOffered: 0n,
        remainingRequested: 0n
      });
      // Paybacks settled in one consume tick, the tip reclaimed in another - both
      // buckets are non-empty. The swap-row chip stamps "Settled" (funds received),
      // so this row must agree rather than showing "Reclaimed".
      setMockSettlementNotes(settlementNotes(['note-s'], ['note-r']));
      setMockRow(swapTx({ orderId: 12n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-status')).toHaveTextContent('orderStatusFilled');
      expect(screen.queryByText('swapMatchingDex')).not.toBeInTheDocument();
    });

    it('renders the swap receipt without polling when the transaction carries no order id', async () => {
      // The transaction can still be inspected while its order id is absent.
      setMockRow(swapTx({ requestedFaucetId: 'req-faucet' }));
      await renderAndLoad();
      expect(screen.getByTestId('swap-order-card')).toBeInTheDocument();
      // Nothing is tracked, so the fill is unknown rather than zero.
      expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
    });

    it('renders an unknown-state receipt for a swap with entirely absent extraInputs', async () => {
      setMockRow({ ...swapTx({}), extraInputs: undefined });
      await renderAndLoad();
      expect(screen.getByTestId('swap-order-card')).toBeInTheDocument();
      // No order id and no requested amount, so neither side of the progress
      // line is known - em dashes, not zeroes that would claim the order
      // definitely filled nothing out of a total of nothing.
      expect(screen.getByTestId('swap-order-amount-filled')).toHaveTextContent('swapAmountProgress_-_-_');
      expect(screen.queryByTestId('swap-amount-progress-fill')).not.toBeInTheDocument();
    });
  });

  describe('swap settlement notes', () => {
    // Orders the wallet writes today always carry an expiry, which is what makes
    // auto-settlement reachable; tests covering rows persisted before that stamp
    // existed override it back to undefined.
    const swapTx = (extra: Record<string, unknown>): Tx => ({
      ...baseSendTx,
      type: 'swap',
      amount: undefined,
      faucetId: 'faucet-1',
      outputNoteIds: undefined,
      transactionId: undefined,
      extraInputs: { expiresAt: 1_700_000_120, ...extra }
    });

    it('lists the notes the suppressed settlement consumes claimed', async () => {
      setMockSettlementNotes({
        settled: ['note-a', 'note-b'],
        reclaimed: ['note-c'],
        settledTransactions: [
          { id: 'c-1', transactionId: 'ext-1', noteIds: ['note-a'], amount: undefined },
          { id: 'c-2', transactionId: 'ext-2', noteIds: ['note-b'], amount: undefined }
        ],
        reclaimedTransactions: [{ id: 'c-3', transactionId: 'ext-3', noteIds: ['note-c'], amount: undefined }]
      });
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet' }));

      await renderAndLoad();

      // Each consume gets its own numbered row, so a multi-fill receipt does not
      // show N rows under one label.
      expect(rowByLabel('consumeTxIdNumber_1')).toBeInTheDocument();
      expect(rowByLabel('consumeTxIdNumber_2')).toBeInTheDocument();
      expect(
        Array.from(screen.getByTestId('swap-settled-notes').querySelectorAll('[data-testid="hash-chip"]')).map(
          note => note.textContent
        )
      ).toEqual(['note-a', 'note-b']);
      expect(
        Array.from(screen.getByTestId('swap-reclaimed-notes').querySelectorAll('[data-testid="hash-chip"]')).map(
          note => note.textContent
        )
      ).toEqual(['note-c']);
      // The card renders even though the swap itself created no output notes.
      expect(screen.queryByText('claimed')).not.toBeInTheDocument();
      expect(screen.getByText('swapFillNote_1')).toBeInTheDocument();
      expect(screen.getByText('swapFillNote_2')).toBeInTheDocument();
      expect(screen.getByText('reclaimed')).toBeInTheDocument();
    });

    it('shows the fill amount, consumed time, swap tx id and consume tx id from settlement metadata', async () => {
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      setMockSettlementNotes({
        settled: ['note-a'],
        reclaimed: [],
        settledTransactions: [
          {
            id: 'consume-local-1',
            transactionId: 'consume-chain-1',
            noteIds: ['note-a'],
            amount: 685n,
            faucetId: 'req-faucet',
            completedAt: 1_700_000_120
          }
        ],
        reclaimedTransactions: []
      });
      setMockRow({
        ...swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }),
        transactionId: 'swap-chain-1'
      });

      await renderAndLoad();

      expect(screen.getByText('swapReceivedAmount_0.0000068_ ETH')).toBeInTheDocument();
      // Pin the scale of the timestamp, not just its presence: reading the
      // epoch-seconds field as milliseconds renders every fill at 1970 and a
      // prefix match cannot see it. Formatted here from the same instant so the
      // assertion does not depend on the runner's timezone.
      const consumedAt = new Intl.DateTimeFormat(undefined, {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).format(new Date(1_700_000_120 * 1000));
      expect(screen.getByText(`swapConsumedAt_${consumedAt}`)).toBeInTheDocument();
      expect(rowByLabel('txIdLabel')).toHaveTextContent('swap-chain-1');
      expect(rowByLabel('consumeTxId')).toHaveTextContent('consume-chain-1');
      // The consume row's hash has to stay a link to the explorer.
      expect(rowByLabel('consumeTxId')?.querySelector('[data-testid="external-link"]')).toHaveAttribute(
        'href',
        expect.stringContaining('consume-chain-1') as unknown as string
      );
      expect(rowByLabel('from')).toHaveTextContent('you (Mine)');
      expect(screen.queryByText('cancel')).not.toBeInTheDocument();
    });

    it('omits the received amount when the consume settled a different faucet than the requested token', async () => {
      // An expired order consumes its requested-token paybacks together with the
      // offered-token tip, and the consume's amount covers only its first input
      // note's faucet - so it can be the offered remainder, which must not be
      // relabelled as funds received in the requested token.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      setMockSettlementNotes({
        settled: ['note-a'],
        reclaimed: [],
        settledTransactions: [
          {
            id: 'consume-local-1',
            transactionId: 'consume-chain-1',
            noteIds: ['note-a'],
            amount: 685n,
            faucetId: 'offered-faucet',
            completedAt: 1_700_000_120
          }
        ],
        reclaimedTransactions: []
      });
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));

      await renderAndLoad();

      expect(screen.queryByText(/^swapReceivedAmount_/)).toBeNull();
      // The row itself still lists what the consume claimed.
      expect(screen.getByTestId('swap-settled-notes')).toHaveTextContent('note-a');
    });

    it('derives the filled amount from the settled consumes when the lineage is unresolvable', async () => {
      // A reinstalled or restored wallet can no longer track the order, so the
      // lineage poll returns null. The fill has to come from what this wallet
      // actually consumed rather than from a 0% bar under a "Filled" label.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedUnavailable('42');
      setMockSettlementNotes({
        settled: ['note-a', 'note-b'],
        reclaimed: [],
        settledTransactions: [
          {
            id: 'consume-1',
            transactionId: 'chain-1',
            noteIds: ['note-a'],
            amount: 400n,
            faucetId: 'req-faucet',
            completedAt: 1_700_000_100
          },
          {
            id: 'consume-2',
            transactionId: 'chain-2',
            noteIds: ['note-b'],
            amount: 200n,
            faucetId: 'req-faucet',
            completedAt: 1_700_000_200
          }
        ],
        reclaimedTransactions: []
      });
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe(
        'swapAmountProgress_0.000006_0.00001_ ETH'
      );
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '60');
      // 600 of 1000 is a partial fill, whatever the lineage would have said.
      expect(screen.getByTestId('swap-order-status').textContent).toBe('orderStatusPartiallyFilled');
    });

    it('reports the fill as unknown, not as smaller, when a consume cannot be attributed', async () => {
      // With no lineage the fill is inferred by summing the settled consumes'
      // amounts. A row whose notes were split across consumes carries no usable
      // amount, so the sum is incomplete - and an incomplete sum is not a
      // smaller fill, it is an unknown one. Adding up only the rows that happen
      // to have amounts stated 400 of 1000 where 600 arrived, which understates
      // the money as confidently as the old double-count overstated it.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedUnavailable('42');
      setMockSettlementNotes({
        settled: ['note-a', 'note-b'],
        reclaimed: [],
        settledTransactions: [
          {
            id: 'consume-1',
            transactionId: 'chain-1',
            noteIds: ['note-a'],
            amount: 400n,
            faucetId: 'req-faucet',
            completedAt: 1_700_000_100
          },
          {
            id: 'consume-2',
            transactionId: 'chain-2',
            noteIds: ['note-b'],
            amount: undefined,
            faucetId: 'req-faucet',
            completedAt: 1_700_000_200
          }
        ],
        reclaimedTransactions: []
      });
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe('swapAmountProgress_-_0.00001_ ETH');
      expect(screen.queryByTestId('swap-amount-progress-fill')).not.toBeInTheDocument();
    });

    it('still sums the fill when an unattributable consume is for the other side of the swap', async () => {
      // The offered-token tip comes back in its own consume and legitimately has
      // no bearing on the requested side, so it must not poison the total the way
      // an unattributable requested-token row does.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedUnavailable('42');
      setMockSettlementNotes({
        settled: ['note-a', 'tip-note'],
        reclaimed: [],
        settledTransactions: [
          {
            id: 'consume-1',
            transactionId: 'chain-1',
            noteIds: ['note-a'],
            amount: 400n,
            faucetId: 'req-faucet',
            completedAt: 1_700_000_100
          },
          {
            id: 'consume-2',
            transactionId: 'chain-2',
            noteIds: ['tip-note'],
            amount: undefined,
            faucetId: 'offered-faucet',
            completedAt: 1_700_000_200
          }
        ],
        reclaimedTransactions: []
      });
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe(
        'swapAmountProgress_0.000004_0.00001_ ETH'
      );
    });

    it('keeps the claim route for a legacy order the wallet will never settle on its own', async () => {
      // Orders persisted before expiry stamping have no `expiresAt`, and
      // `reconcileSwapOrderNotes` only bundles an 'active' order's notes once it
      // expires - so this order is never auto-settled, no matter that
      // `autoConsume` is absent and therefore read as enabled. Trusting that
      // flag alone hid "Go to pending transfers" from precisely the orders whose
      // funds nothing else will ever collect.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedTracking({
        orderId: '42',
        state: 'active',
        currentDepth: 1,
        remainingOffered: 400n,
        remainingRequested: 400n
      });
      setMockRow(
        swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n, expiresAt: undefined })
      );

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-status').textContent).toBe('orderStatusPartiallyFilled');
      expect(screen.getByText('swapOpenPendingNotes')).toBeInTheDocument();
    });

    it('does not let a lagging lineage assert zero over a fill it is already listing', async () => {
      // `remainingRequested` is read off the order's CURRENT tip, so a lineage
      // that has not yet synced the fill still reports the whole request
      // outstanding. That is the same lag that used to leave the status on
      // "Active" after settlement (#486) - but the rule that a local settle
      // consume outranks it was only ever applied to the STATE. Taking the
      // lineage's number first let it state a confident zero over a payback this
      // wallet had consumed and was showing three rows further down, and the
      // false zero stripped the partial-fill qualifier too, upgrading a 40% fill
      // to "Filled".
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedTracking({
        orderId: '42',
        state: 'active',
        currentDepth: 1,
        remainingOffered: 1000n,
        remainingRequested: 1000n
      });
      setMockSettlementNotes({
        settled: ['payback-note'],
        reclaimed: [],
        settledTransactions: [
          {
            id: 'consume-1',
            transactionId: 'chain-1',
            noteIds: ['payback-note'],
            amount: 400n,
            faucetId: 'req-faucet',
            completedAt: 1_700_000_100
          }
        ],
        reclaimedTransactions: []
      });
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe(
        'swapAmountProgress_0.000004_0.00001_ ETH'
      );
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40');
      expect(screen.getByTestId('swap-order-status').textContent).toBe('orderStatusPartiallyFilled');
      expect(screen.getByText('swapReceivedAmount_0.000004_ ETH')).toBeInTheDocument();
    });

    it('reports the fill as unknown when a settlement consume never recorded its faucet', async () => {
      // `settleSwapOrders` queues its consume rows with `faucetId: ''`, and both
      // the stuck-transaction reaper and the killed-consume path can mark such a
      // row Completed without ever stamping the real faucet. Reading the blank
      // string as a mismatch made a settlement that DID deliver funds subtract
      // itself from the fill, and the receipt stated the shortfall as fact.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedUnavailable('42');
      setMockSettlementNotes({
        settled: ['note-a', 'note-b'],
        reclaimed: [],
        settledTransactions: [
          {
            id: 'consume-1',
            transactionId: 'chain-1',
            noteIds: ['note-a'],
            amount: 400n,
            faucetId: 'req-faucet',
            completedAt: 1_700_000_100
          },
          {
            id: 'consume-2',
            transactionId: 'chain-2',
            noteIds: ['note-b'],
            amount: 300n,
            faucetId: '',
            completedAt: 1_700_000_200
          }
        ],
        reclaimedTransactions: []
      });
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe('swapAmountProgress_-_0.00001_ ETH');
      expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
    });

    it('keeps the claim route for a partly filled order whose tip was reclaimed', async () => {
      // "Reclaimed" is a statement about the offered TIP being taken back. The
      // payback notes carrying whatever was matched are an independent P2ID
      // chain, and Pending Notes claims per group - so a manual-claim user can
      // take the tip back and leave the matched funds sitting there. Reading the
      // order's ending as "nothing left to collect" removed the only route to
      // them from a receipt that was simultaneously reporting a 40% fill.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedTracking({
        orderId: '42',
        state: 'reclaimed',
        currentDepth: 1,
        remainingOffered: 600n,
        remainingRequested: 600n
      });
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n, autoConsume: false }));

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe(
        'swapAmountProgress_0.000004_0.00001_ ETH'
      );
      expect(screen.getByTestId('swap-order-status').textContent).toBe('orderStatusPartiallyFilledReclaimed');
      expect(screen.getByText('swapOpenPendingNotes')).toBeInTheDocument();
    });

    it('offers no claim route on a recovered order whose tip was reclaimed after a partial fill', async () => {
      // The fixture above, where a local row shows the route; a recovered row stays out of automation. It is not an
      // open recovered order, so its receipt reads no tracking entry and offers the route on an unknown fill.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedTracking({
        orderId: '42',
        state: 'reclaimed',
        currentDepth: 1,
        remainingOffered: 600n,
        remainingRequested: 600n
      });
      setMockRow({
        ...swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n, autoConsume: false }),
        recovered: true
      });

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe('swapAmountProgress_-_0.00001_ ETH');
      expect(screen.queryByText('swapOpenPendingNotes')).not.toBeInTheDocument();
    });

    it('keeps the claim route on a file-restored order whose tip was reclaimed after a partial fill', async () => {
      // The same fixture restored from a backup file: only a recovered row loses the route.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedTracking({
        orderId: '42',
        state: 'reclaimed',
        currentDepth: 1,
        remainingOffered: 600n,
        remainingRequested: 600n
      });
      setMockRow({
        ...swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n, autoConsume: false }),
        restoredFromBackup: true
      });

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe(
        'swapAmountProgress_0.000004_0.00001_ ETH'
      );
      expect(screen.getByText('swapOpenPendingNotes')).toBeInTheDocument();
    });

    it('does not link a local row id to the explorer as though it were on chain', async () => {
      // A consume the reaper marked Completed never received a chain id, and
      // falling back to the Dexie UUID published it under "Consume tx ID" with a
      // live explorer link - an identity the receipt does not have, and a dead
      // link.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      setMockSettlementNotes({
        settled: ['note-a'],
        reclaimed: [],
        settledTransactions: [
          { id: 'local-uuid-2f8c', transactionId: undefined, noteIds: ['note-a'], amount: undefined }
        ],
        reclaimedTransactions: []
      });
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet' }));

      await renderAndLoad();

      const row = rowByLabel('consumeTxId');
      expect(row).toHaveTextContent('local-uuid-2f8c');
      expect(row?.querySelector('[data-testid="external-link"]')).toBeNull();
    });

    it('reports nothing filled, not a negative fill, when the lineage owes more than was requested', async () => {
      // `remainingRequested` comes from the lineage and the requested total from
      // the persisted row; nothing guarantees they agree. Subtracting without a
      // floor yields a negative filled amount and a negative aria-valuenow.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedTracking({
        orderId: '42',
        state: 'active',
        currentDepth: 1,
        remainingOffered: 1500n,
        remainingRequested: 1500n
      });
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe('swapAmountProgress_0_0.00001_ ETH');
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
    });

    it('reads a reclaimed zero-fill order as 0% with its returned row once the lineage is gone', async () => {
      // After a restart the SDK's tracking cache can be empty. The reclaim of the order's own original note is then
      // the only evidence that nothing filled, and it reaches the receipt through the row's outputNoteIds.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedUnavailable('42');
      setMockSettlementNotes({
        settled: [],
        reclaimed: ['original-pswap'],
        settledTransactions: [],
        reclaimedTransactions: [
          { id: 'return', transactionId: 'ext-return', noteIds: ['original-pswap'], completedAt: 1_700_000_100 }
        ]
      });
      setMockRow({
        ...swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }),
        outputNoteIds: ['original-pswap']
      });

      await renderAndLoad();

      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe('swapAmountProgress_0_0.00001_ ETH');
      expect(screen.getByTestId('swap-reclaimed-notes')).toHaveTextContent('original-pswap');
    });

    it('says nothing has been bundled only when the fill is actually known', async () => {
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedTracking({
        orderId: '42',
        state: 'filled',
        currentDepth: 1,
        remainingOffered: 0n,
        remainingRequested: 0n
      });
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));

      await renderAndLoad();

      expect(screen.getByText('swapNoBundledNotes')).toBeInTheDocument();
    });

    it('withholds the "nothing bundled" claim from a receipt that cannot see the fill', async () => {
      // A restored wallet has no lineage and no tagged consumes, so it cannot
      // tell whether the order settled long ago. Denying it outright is worse
      // than saying nothing; the status line already reads "Not available".
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedUnavailable('42');
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));

      await renderAndLoad();

      expect(screen.queryByText('swapNoBundledNotes')).not.toBeInTheDocument();
    });

    it('offers no claim route for a legacy order that has already gone terminal', async () => {
      // The missing `expiresAt` only strands an order that is still 'active':
      // `reconcileSwapOrderNotes` skips on `active && !expired`, so a terminal
      // order's paybacks are bundled on the next tick whether or not it carries
      // an expiry. Reading the absent stamp as "never self-settles" therefore
      // routed the user to Pending Notes for funds the wallet was about to claim.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedTracking({
        orderId: '42',
        state: 'filled',
        currentDepth: 1,
        remainingOffered: 0n,
        remainingRequested: 0n
      });
      setMockRow(
        swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n, expiresAt: undefined })
      );

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-status').textContent).toBe('orderStatusFilled');
      expect(screen.queryByText('swapOpenPendingNotes')).not.toBeInTheDocument();
    });

    it('offers no claim route once a manual-consume order has been reclaimed', async () => {
      // A reclaim returned the offered tip; there is nothing left to collect, so
      // sending the user to Pending Notes would promise notes that do not exist.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedTracking({
        orderId: '42',
        state: 'reclaimed',
        currentDepth: 1,
        remainingOffered: 1000n,
        remainingRequested: 1000n
      });
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n, autoConsume: false }));

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-status').textContent).toBe('orderStatusReclaimed');
      expect(screen.queryByText('swapOpenPendingNotes')).not.toBeInTheDocument();
    });

    it('never claims a full fill for a partially filled order that settled at expiry', async () => {
      // An expiry batch carrying any payback is tagged 'settle', so a PARTIAL
      // fill reaches `settledOrderState === 'filled'`. Assuming the requested
      // amount there would print a confident, wrong figure on the receipt.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedUnavailable('42');
      setMockSettlementNotes({
        settled: ['payback-note'],
        reclaimed: [],
        settledTransactions: [
          {
            id: 'consume-1',
            transactionId: 'chain-1',
            noteIds: ['payback-note', 'tip-note'],
            amount: 300n,
            faucetId: 'req-faucet',
            completedAt: 1_700_000_100
          }
        ],
        reclaimedTransactions: []
      });
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe(
        'swapAmountProgress_0.000003_0.00001_ ETH'
      );
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '30');
      // The label has to agree with the bar: this is the ordinary outcome for a
      // manual-claim or restored wallet, and "Filled" over a 30% bar is the
      // exact statement this receipt exists to avoid.
      expect(screen.getByTestId('swap-order-status').textContent).toBe('orderStatusPartiallyFilled');
    });

    it('shows an unknown fill as unknown, not as zero', async () => {
      // Offered-token tip only, no lineage: the receipt must neither synthesise
      // a filled amount from the request nor state "0 of 1000", which would
      // assert that nothing arrived. This is also the tip-first expiry consume,
      // where the payback did arrive but its faucet is not the one recorded.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      seedUnavailable('42');
      setMockSettlementNotes({
        settled: ['tip-note'],
        reclaimed: [],
        settledTransactions: [
          {
            id: 'consume-1',
            transactionId: 'chain-1',
            noteIds: ['tip-note'],
            amount: 500n,
            faucetId: 'offered-faucet',
            completedAt: 1_700_000_100
          }
        ],
        reclaimedTransactions: []
      });
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }));

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe('swapAmountProgress_-_0.00001_ ETH');
      // An em dash beside a full-width empty bar reading "0%" still asserted
      // zero in every channel except the one word. Unknown progress draws no
      // bar and exposes no value to assistive technology.
      expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
      expect(screen.queryByTestId('swap-amount-progress-fill')).not.toBeInTheDocument();
    });

    it('resolves the offered side through the swap registry so the hero is not misscaled', async () => {
      // The DEX faucets are usually absent from assetsMetadata, so the generic
      // getTokenMetadata resolves the OFFERED side to Unknown at 6 decimals
      // while the registry says 8. Reading the metadata decimals here scales the
      // hero amount 100x. Encode the decimals into the formatter output so the
      // scale, not just the symbol, is observable in the rendered hero.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { formatAmount } = require('lib/shared/format');
      formatAmount.mockImplementation((amount: bigint, decimals?: number) =>
        jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers').formatBigInt(amount, decimals)
      );
      mockGetSwapTokenByFaucetId.mockImplementation((id: string | undefined) =>
        id === 'faucet-1' ? { symbol: 'IETH', decimals: 8 } : { symbol: 'ETH', decimals: 8 }
      );
      setMockRow({
        ...swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }),
        amount: 500n
      });

      await renderAndLoad();

      const hero = screen.getByTestId('swap-order-card').textContent ?? '';
      expect(hero).toContain('0.000005');
      expect(hero).toContain('IETH');
      expect(hero).not.toContain('0.0005');
      expect(hero).not.toContain('MID');
    });

    it('scales and labels the requested side with the requested token, not the offered one', async () => {
      // The requested faucet is a DEX faucet too, so it is subject to the same
      // Unknown-at-6-decimals fallback as the offered side. `toContain` over the
      // whole card cannot tell which side a symbol or a scale landed on, so pin
      // the amounts to the requested token's own decimals and read the hero's
      // two amount cells as an ordered pair.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { formatAmount } = require('lib/shared/format');
      formatAmount.mockImplementation((amount: bigint, decimals?: number) =>
        jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers').formatBigInt(amount, decimals)
      );
      mockGetSwapTokenByFaucetId.mockImplementation((id: string | undefined) =>
        id === 'faucet-1' ? { symbol: 'IETH', decimals: 6 } : { symbol: 'ETH', decimals: 8 }
      );
      seedTracking({
        orderId: '42',
        state: 'active',
        currentDepth: 1,
        remainingOffered: 0n,
        remainingRequested: 400n
      });
      setMockRow({
        ...swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet', requestedAmount: 1000n }),
        amount: 500n
      });

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-amount-filled').textContent).toBe(
        'swapAmountProgress_0.000006_0.00001_ ETH'
      );
      // Read as an ordered pair: each side keeps its own scale AND its own
      // symbol, so neither can be reading the other's metadata.
      expect(screen.getByTestId('swap-order-hero').textContent).toBe('0.0005 IETH0.00001 ETH');
    });

    it('surfaces the failure reason and the raw error for a failed swap', async () => {
      // A failed swap never placed an order, so it carries neither an orderId
      // nor an expiry: `completeSwapTransaction` stamps both only inside the
      // same write that sets Completed. Building this through `swapTx` gave the
      // one genuinely-failed fixture a shape production cannot produce, and with
      // it a lineage poll and an expiry the real screen would never run.
      mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
      setMockRow({
        ...baseSendTx,
        type: 'swap',
        amount: undefined,
        faucetId: 'faucet-1',
        outputNoteIds: undefined,
        transactionId: undefined,
        extraInputs: { requestedFaucetId: 'req-faucet', requestedAmount: 1000n },
        status: 3,
        error: 'Swap request rejected',
        rawError: 'Error: note script failed at cycle 4211'
      } as Tx);

      await renderAndLoad();

      expect(screen.getByTestId('swap-order-card')).toBeInTheDocument();
      expect(screen.getByTestId('history-failure-reason')).toHaveTextContent('Swap request rejected');
      fireEvent.click(screen.getByText('showFullError'));
      expect(screen.getByText('Error: note script failed at cycle 4211')).toBeInTheDocument();
      // No order to track and no notes to scan for.
      expect(screen.getByTestId('swap-order-status').textContent).toBe('failed');
      // A retry offers the whole swap again, so the receipt must not also be
      // offering its own in-card route out at the same time: the two action
      // groups are rendered by sibling, independently-gated conditionals.
      expect(screen.getByText('retry')).toBeInTheDocument();
      expect(screen.queryByText('swapOpenPendingNotes')).not.toBeInTheDocument();
      expect(screen.queryByText('close')).not.toBeInTheDocument();
    });

    it('omits the reclaimed row when the order only settled', async () => {
      setMockSettlementNotes(settlementNotes(['note-a'], []));
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet' }));

      await renderAndLoad();

      expect(screen.getByTestId('swap-settled-notes')).toHaveTextContent('note-a');
      expect(screen.queryByTestId('swap-reclaimed-notes')).not.toBeInTheDocument();
    });

    it('renders no settlement rows when nothing has settled yet', async () => {
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet' }));

      await renderAndLoad();

      expect(screen.queryByTestId('swap-settled-notes')).not.toBeInTheDocument();
      expect(screen.queryByTestId('swap-reclaimed-notes')).not.toBeInTheDocument();
    });

    it('renders settlement notes supplied by the hook on the next page render', async () => {
      setMockRow(swapTx({ orderId: 42n, requestedFaucetId: 'req-faucet' }));
      const { rerender } = await renderAndLoad();
      expect(screen.queryByTestId('swap-settled-notes')).not.toBeInTheDocument();

      setMockSettlementNotes(settlementNotes(['note-late'], []));
      rerender(<HistoryDetails transactionId="tx-1" />);
      await flush();

      expect(screen.getByTestId('swap-settled-notes')).toHaveTextContent('note-late');
    });
  });

  describe('failed transactions: error card, retry & cancel', () => {
    const STATUS_FAILED = 3;
    const STATUS_QUEUED = 0;

    const failedSendTx = (overrides: Tx = {}): Tx => ({
      ...baseSendTx,
      status: STATUS_FAILED,
      displayMessage: 'Failed',
      displayIcon: 'FAILED',
      error: REMOTE_PROVER_FAILED_ERROR,
      rawError: 'Error: fetch timeout after 30000ms',
      ...overrides
    });

    it('shows the friendly failure reason with a toggleable raw-error disclosure', async () => {
      setMockRow(failedSendTx());
      await renderAndLoad();

      const errorCard = Array.from(document.querySelectorAll('[data-testid="detail-section"]')).find(
        el => el.getAttribute('data-title') === 'error'
      )!;
      expect(errorCard).toBeTruthy();
      expect(errorCard.textContent).toContain(REMOTE_PROVER_FAILED_ERROR);

      // Raw error hidden until the disclosure is toggled.
      expect(errorCard.textContent).not.toContain('fetch timeout');
      fireEvent.click(screen.getByText('showFullError'));
      expect(errorCard.textContent).toContain('Error: fetch timeout after 30000ms');
      fireEvent.click(screen.getByText('hideFullError'));
      expect(errorCard.textContent).not.toContain('fetch timeout');
    });

    it('omits the raw-error disclosure when no rawError was persisted', async () => {
      setMockRow(failedSendTx({ rawError: undefined, error: 'Note is invalid' }));
      await renderAndLoad();

      expect(screen.queryByText('showFullError')).toBeNull();
      expect(screen.getByText('Note is invalid')).toBeInTheDocument();
    });

    it('retries a failed send: re-queues the row, nudges the SW and navigates to the progress page', async () => {
      setMockRow(failedSendTx());
      await renderAndLoad();

      fireEvent.click(screen.getByText('retry'));
      await flush();

      expect(mockRequeueFailedTransaction).toHaveBeenCalledWith('tx-1', {});
      expect(mockRequestSWTransactionProcessing).toHaveBeenCalled();
      expect(mockNavigate).toHaveBeenCalledWith('/generating-transaction/tx-1');
    });

    // The two cancel routes leave an identical row apart from the error string,
    // and that string alone decides whether Retry exists at all. The
    // infra-resilience E2E depends on the distinction: it plants a reaped row
    // precisely so Retry is on screen to click. Stated as a pair because the
    // negative case is what carries the weight - the positive one restates the
    // ordinary failed-send path a few tests up, and passes for any string that
    // is not the hand-cancel text.
    it('offers Retry for a row the reaper failed', async () => {
      setMockRow(failedSendTx({ error: TRANSACTION_STUCK_ERROR }));
      await renderAndLoad();

      expect(screen.getByTestId('history-retry-button')).toBeInTheDocument();
    });

    // A row the reaper failed is unconfirmed, not a plain failure (#1250): its pipeline may
    // still land, and the gate reads the identical row the same way (HotKeyRotationGate.selectors).
    it('renders the unconfirmed pill and the not-confirmed failure card for a row the reaper failed', async () => {
      // `rawError` is cleared: `failedSendTx`'s default value is a classifier-rewrite raw cause
      // (an ordinary timeout), and `isUnconfirmedFailure` reads rawError ahead of error.
      setMockRow(failedSendTx({ error: TRANSACTION_STUCK_ERROR, rawError: undefined }));
      await renderAndLoad();

      expect(screen.getByTestId('status-pill')).toHaveAttribute('data-unconfirmed', 'true');

      const card = Array.from(document.querySelectorAll('[data-testid="detail-section"]')).find(
        el => el.getAttribute('data-title') === 'notConfirmed'
      )!;
      expect(card).toBeTruthy();
      expect(screen.getByTestId('history-unconfirmed-hint')).toBeInTheDocument();
      expect(screen.queryByTestId('history-failure-reason')).toBeNull();
      expect(card.textContent).not.toContain(TRANSACTION_STUCK_ERROR);
      fireEvent.click(within(card as HTMLElement).getByText('showFullError'));
      expect(card.textContent).toContain(TRANSACTION_STUCK_ERROR);
    });

    describe('an Unconfirmed or not-confirmed row (#1081)', () => {
      const STATUS_UNCONFIRMED = 4;
      const checkableEntry = {
        attemptId: 'a1',
        capturedAt: 1_700_000_000,
        source: 'stage',
        transactionId: 'ext-tx-1',
        initialCommitment: '0x02',
        finalCommitment: '0x03',
        initialNonce: '4',
        outputNoteIds: ['note-1'],
        nullifiers: [],
        refBlock: 100,
        refBlockCommitment: '0x06'
      };
      const unconfirmedSendTx = (overrides: Tx = {}): Tx =>
        failedSendTx({
          status: STATUS_UNCONFIRMED,
          mayHaveSubmitted: true,
          submitEvidence: [checkableEntry],
          ...overrides
        });
      const notConfirmedCard = () =>
        Array.from(document.querySelectorAll('[data-testid="detail-section"]')).find(
          el => el.getAttribute('data-title') === 'notConfirmed'
        );

      it('renders the failure card with the may-still-complete hint while its entry is checkable', async () => {
        setMockRow(unconfirmedSendTx());
        await renderAndLoad();

        expect(notConfirmedCard()).toBeTruthy();
        expect(screen.getByTestId('history-unconfirmed-hint')).toHaveTextContent('transactionNotConfirmedHint');
        expect(screen.getByTestId('status-pill')).toHaveAttribute('data-unconfirmed', 'true');
      });

      describe('a row the node refused after its crossing (#2060)', () => {
        const refusal =
          'failed to submit proven transaction: RPC error: grpc request failed for submit_proven_transaction: invalid request parameters';
        const refusedSendTx = (overrides: Tx = {}): Tx =>
          failedSendTx({
            stage: 'submitting',
            mayHaveSubmitted: true,
            error: refusal,
            rawError: refusal,
            ...overrides
          });

        it('reads not confirmed with the checking hint and no refused sentence while the row is judged', async () => {
          setMockRow(refusedSendTx({ submitEvidence: [checkableEntry] }));
          await renderAndLoad();

          expect(notConfirmedCard()).toBeTruthy();
          expect(screen.getByTestId('history-unconfirmed-hint')).toHaveTextContent('transactionNotConfirmedHint');
          expect(screen.queryByTestId('history-failure-reason')).toBeNull();
          expect(screen.queryByText('submissionRejectedByNetwork')).toBeNull();
          expect(screen.getByTestId('status-pill')).toHaveAttribute('data-unconfirmed', 'true');
        });

        it('keeps the row`s own text behind the disclosure', async () => {
          setMockRow(refusedSendTx({ submitEvidence: [checkableEntry] }));
          await renderAndLoad();

          fireEvent.click(screen.getByText('showFullError'));
          expect(screen.getByText(refusal)).toBeInTheDocument();
        });

        it('stays Failed with the refused sentence once the reconciler gave up on its entry', async () => {
          setMockRow(refusedSendTx({ submitEvidence: [{ ...checkableEntry, verdict: 'unresolvable' }] }));
          await renderAndLoad();

          expect(notConfirmedCard()).toBeFalsy();
          expect(screen.getByTestId('history-failure-reason')).toHaveTextContent('submissionRejectedByNetwork');
          expect(screen.getByTestId('status-pill')).toHaveAttribute('data-unconfirmed', 'false');
        });

        it('says why it cannot be retried yet while the Guardian holds its candidate', async () => {
          setMockRow(
            refusedSendTx({
              submitEvidence: [
                {
                  ...checkableEntry,
                  verdict: 'unresolvable',
                  candidateKept: true,
                  capturedAt: Math.floor(Date.now() / 1000) - 60
                }
              ]
            })
          );
          await renderAndLoad();

          expect(screen.getByTestId('history-failure-reason')).toHaveTextContent('submissionHeldByGuardian');
          expect(screen.getByTestId('status-pill')).toHaveAttribute('data-unconfirmed', 'false');
          fireEvent.click(screen.getByText('showFullError'));
          expect(screen.getByText(refusal)).toBeInTheDocument();
        });

        it('keeps reading Not confirmed and says why it cannot be retried yet when nothing judges it', async () => {
          const deadline =
            'failed to submit proven transaction: RPC error: grpc request failed for submit_proven_transaction: request to Miden node timed out; the node may be under heavy load';
          setMockRow(
            refusedSendTx({
              error: deadline,
              rawError: deadline,
              submitEvidence: [
                {
                  ...checkableEntry,
                  verdict: 'unresolvable',
                  candidateKept: true,
                  capturedAt: Math.floor(Date.now() / 1000) - 60
                }
              ]
            })
          );
          await renderAndLoad();

          expect(notConfirmedCard()).toBeTruthy();
          expect(screen.getByTestId('history-unconfirmed-hint')).toHaveTextContent('submissionHeldByGuardian');
          expect(screen.getByTestId('status-pill')).toHaveAttribute('data-unconfirmed', 'true');
        });

        it('stays Failed with the refused sentence once nothing is left to judge', async () => {
          setMockRow(refusedSendTx({ submitEvidence: [{ ...checkableEntry, verdict: 'never-committed' }] }));
          await renderAndLoad();

          expect(notConfirmedCard()).toBeFalsy();
          expect(screen.getByTestId('history-failure-reason')).toHaveTextContent('submissionRejectedByNetwork');
          expect(screen.getByTestId('status-pill')).toHaveAttribute('data-unconfirmed', 'false');
        });

        it('stays Failed with the refused sentence when no entry was ever recorded', async () => {
          setMockRow(refusedSendTx());
          await renderAndLoad();

          expect(screen.getByTestId('history-failure-reason')).toHaveTextContent('submissionRejectedByNetwork');
          expect(screen.getByTestId('status-pill')).toHaveAttribute('data-unconfirmed', 'false');
        });
      });

      describe('a row the node proved never committed (#2060)', () => {
        const provenSendTx = (entry: Tx = {}): Tx =>
          failedSendTx({
            stage: 'submitting',
            mayHaveSubmitted: true,
            neverCommittedAt: 1_700_000_100,
            error: TRANSACTION_NEVER_COMMITTED_ERROR,
            rawError: TRANSACTION_INTERRUPTED_ON_STARTUP,
            submitEvidence: [{ ...checkableEntry, verdict: 'never-committed', ...entry }]
          });

        it('reads Failed with the safe-to-retry sentence, whatever answer its attempt missed', async () => {
          setMockRow(provenSendTx());
          await renderAndLoad();

          expect(notConfirmedCard()).toBeFalsy();
          expect(screen.getByTestId('history-failure-reason')).toHaveTextContent(TRANSACTION_NEVER_COMMITTED_ERROR);
          expect(screen.getByTestId('status-pill')).toHaveAttribute('data-unconfirmed', 'false');
        });

        it('does not invite a retry while the Guardian still holds its candidate', async () => {
          setMockRow(provenSendTx({ candidateKept: true, capturedAt: Math.floor(Date.now() / 1000) - 60 }));
          await renderAndLoad();

          expect(screen.getByTestId('history-failure-reason')).toHaveTextContent('submissionProvenHeldByGuardian');
          expect(screen.queryByText(TRANSACTION_NEVER_COMMITTED_ERROR)).toBeNull();
          expect(screen.getByTestId('status-pill')).toHaveAttribute('data-unconfirmed', 'false');
        });
      });

      it('says the wallet is not checking it once its only entry is unresolvable', async () => {
        setMockRow(unconfirmedSendTx({ submitEvidence: [{ ...checkableEntry, verdict: 'unresolvable' }] }));
        await renderAndLoad();

        expect(notConfirmedCard()).toBeTruthy();
        expect(screen.getByTestId('history-unconfirmed-hint')).toHaveTextContent('transactionUndeterminedHint');
        expect(screen.getByTestId('status-pill')).toHaveAttribute('data-unconfirmed', 'true');
      });

      it('gives a restored row that may have submitted the restored hint', async () => {
        setMockRow(failedSendTx({ restoredFromBackup: true, mayHaveSubmitted: true }));
        await renderAndLoad();

        expect(notConfirmedCard()).toBeTruthy();
        expect(screen.getByTestId('history-unconfirmed-hint')).toHaveTextContent('transactionRestoredHint');
        expect(screen.getByTestId('status-pill')).toHaveAttribute('data-unconfirmed', 'true');
      });
    });

    // A retry would execute the same request and be refused again (#2147). The real predicate, so this says the
    // hook hands it the row's refusal.
    it('withholds Retry for a row whose proposal signing refused', async () => {
      const { isRequeueableTransaction } = jest.requireActual('lib/miden/transaction/retry');
      mockIsRequeueableTransaction.mockImplementation(isRequeueableTransaction);
      setMockRow(failedSendTx({ proposalEffectRefused: true }));
      await renderAndLoad();

      expect(screen.queryByTestId('history-retry-button')).toBeNull();
    });

    it('withholds Retry for a legacy send row with outbound NEAR Intents tracking (with or without loaded row)', async () => {
      const { isRequeueableTransaction } = jest.requireActual('lib/miden/transaction/retry');
      mockIsRequeueableTransaction.mockImplementation(isRequeueableTransaction);
      const outboundTracking = paymentTracking({ direction: 'miden-to-evm' });
      setMockRow(failedSendTx({ extraInputs: { oneClick: outboundTracking } }));
      await renderAndLoad();
      expect(screen.queryByTestId('history-retry-button')).toBeNull();

      const projectedEntry: IHistoryEntry = {
        key: 'failed-legacy-1click',
        address: 'acct-A',
        timestamp: 0,
        type: HistoryEntryType.CompletedTransaction,
        txType: 'send',
        status: STATUS_FAILED,
        oneClickTracking: outboundTracking
      };
      const { result } = renderHook(() => useTransactionActions('tx-1', projectedEntry, undefined));
      expect(result.current.canRetry).toBe(false);
    });

    it('withholds Retry for a row the user cancelled by hand', async () => {
      setMockRow(failedSendTx({ error: USER_CANCELLED_TRANSACTION_REASON }));
      await renderAndLoad();

      expect(screen.queryByTestId('history-retry-button')).toBeNull();
    });

    // Both cases above render against this file's mock of `lib/miden/activity`,
    // which reimplements the predicate rather than re-exporting it. Widening the
    // real one to match the reaper's reason too would leave them green and send
    // the E2E straight back to timing out, so assert the real predicate itself.
    // It lives here, next to what it protects, rather than in
    // `constants.test.ts` - which means: do NOT add a `jest.mock` for
    // `lib/miden/transaction/constants` to this file, or this becomes an
    // assertion about a mock and stops saying anything.
    it('treats only the hand-cancel reason as a user cancel', () => {
      expect(isUserCancelledTransaction(USER_CANCELLED_TRANSACTION_REASON)).toBe(true);
      expect(isUserCancelledTransaction(TRANSACTION_STUCK_ERROR)).toBe(false);
    });

    describe('while the Guardian holds the row`s candidate (#2060)', () => {
      const secondsFromNow = (seconds: number) => Math.floor(Date.now() / 1000) + seconds;
      const heldFor = (seconds: number, overrides: Tx = {}): Tx => ({
        attemptId: 'a1',
        capturedAt: secondsFromNow(seconds) - GUARDIAN_PENDING_HOLD_SEC,
        source: 'stage',
        candidateKept: true,
        ...overrides
      });
      // A new element each time: React skips the render of one it has already seen.
      const page = () => <HistoryDetails transactionId="tx-1" />;

      it('turns Retry off, says until when and hides the fee a Retry would pay', async () => {
        mockMaxNetworkFee = '0.3 MIDEN';
        setMockRow(failedSendTx({ submitEvidence: [heldFor(600)] }));
        await renderAndLoad();

        expect(screen.getByTestId('history-retry-button')).toBeDisabled();
        expect(screen.getByTestId('guardian-hold-notice')).toHaveTextContent('guardianHoldNotice');
        expect(screen.getByTestId('guardian-hold-countdown')).toHaveTextContent('10:00');
        expect(screen.queryByText('networkFeeMax · 0.3 MIDEN')).toBeNull();
      });

      it('leaves the ticking to the notice, so the page renders only for the end of the hold', async () => {
        setMockRow(failedSendTx({ submitEvidence: [heldFor(5)] }));
        await renderAndLoad();
        const rendered = mockPageRenders;

        act(() => {
          jest.advanceTimersByTime(4_000);
        });

        expect(screen.getByTestId('guardian-hold-countdown')).toHaveTextContent('00:01');
        expect(mockPageRenders).toBe(rendered);
      });

      it('gives back Retry, the fee and the row`s own reason the moment the hold ends', async () => {
        mockMaxNetworkFee = '0.3 MIDEN';
        setMockRow(
          failedSendTx({
            stage: 'submitting',
            mayHaveSubmitted: true,
            neverCommittedAt: 1_700_000_100,
            error: TRANSACTION_NEVER_COMMITTED_ERROR,
            rawError: TRANSACTION_INTERRUPTED_ON_STARTUP,
            submitEvidence: [heldFor(3, { verdict: 'never-committed' })]
          })
        );
        await renderAndLoad();
        expect(screen.getByTestId('history-failure-reason')).toHaveTextContent('submissionProvenHeldByGuardian');
        expect(screen.queryByText(TRANSACTION_NEVER_COMMITTED_ERROR)).toBeNull();

        act(() => {
          jest.advanceTimersByTime(3_000);
        });
        await flush();

        expect(screen.getByTestId('history-retry-button')).toBeEnabled();
        expect(screen.queryByTestId('guardian-hold-notice')).toBeNull();
        expect(screen.getByText('networkFeeMax · 0.3 MIDEN')).toBeInTheDocument();
        expect(screen.getByTestId('history-failure-reason')).toHaveTextContent(TRANSACTION_NEVER_COMMITTED_ERROR);
      });

      it('holds Retry anyway too, and drops it with its refusal when the Guardian lets go', async () => {
        const refused = new GuardianHoldRetryError(secondsFromNow(60));
        setMockRow(failedSendTx());
        mockRequeueFailedTransaction.mockRejectedValueOnce(refused);
        mockAcknowledgementOf.mockReturnValue({ attemptId: 'a1' });
        const { rerender } = await renderAndLoad();
        fireEvent.click(screen.getByText('retry'));
        await flush();
        expect(screen.getByTestId('history-retry-error')).toHaveTextContent('guardianHoldRetryRefused');

        setMockRow(failedSendTx({ submitEvidence: [heldFor(60)] }));
        rerender(page());
        await flush();
        expect(screen.getByTestId('history-retry-anyway-button')).toBeDisabled();

        setMockRow(failedSendTx({ submitEvidence: [heldFor(60, { candidateKept: undefined })] }));
        rerender(page());
        await flush();
        expect(screen.queryByTestId('history-retry-error')).toBeNull();
        expect(screen.queryByTestId('history-retry-anyway-button')).toBeNull();
        expect(screen.getByTestId('history-retry-button')).toBeEnabled();
      });

      it('keeps an ordinary refusal when no hold ended', async () => {
        setMockRow(failedSendTx());
        mockRequeueFailedTransaction.mockRejectedValueOnce(new Error('row is gone'));
        const { rerender } = await renderAndLoad();
        fireEvent.click(screen.getByText('retry'));
        await flush();

        setMockRow(failedSendTx({ displayMessage: 'Failed again' }));
        rerender(page());
        await flush();

        expect(screen.getByTestId('history-retry-error')).toHaveTextContent('row is gone');
      });
    });

    it('keeps a refusal and its Retry anyway on the row that met them', async () => {
      setMockRow(failedSendTx());
      mockRequeueFailedTransaction.mockRejectedValueOnce(new Error('may already have reached the network'));
      mockAcknowledgementOf.mockReturnValue({ attemptId: 'a1' });
      const { rerender } = await renderAndLoad();
      fireEvent.click(screen.getByText('retry'));
      await flush();
      expect(screen.getByTestId('history-retry-error')).toBeInTheDocument();

      setMockRow(failedSendTx({ id: 'tx-2' }));
      rerender(<HistoryDetails transactionId="tx-2" />);
      await flush();

      expect(screen.queryByTestId('history-retry-error')).toBeNull();
      expect(screen.queryByTestId('history-retry-anyway-button')).toBeNull();
    });

    // Same contract as the progress screen: a send the wallet cannot verify is
    // refused with an explanation, and only then can the user vouch for it.
    it('offers "retry anyway" after refusing a send it cannot verify', async () => {
      setMockRow(failedSendTx());
      mockRequeueFailedTransaction.mockRejectedValueOnce(new Error('may already have reached the network'));
      mockAcknowledgementOf.mockReturnValue({ attemptId: 'a1' });
      await renderAndLoad();

      expect(screen.queryByTestId('history-retry-anyway-button')).toBeNull();

      fireEvent.click(screen.getByText('retry'));
      await flush();

      expect(screen.getByTestId('history-retry-error').textContent).toContain('may already have reached the network');
      expect(mockNavigate).not.toHaveBeenCalled();

      mockRequeueFailedTransaction.mockResolvedValueOnce(undefined);
      fireEvent.click(screen.getByTestId('history-retry-anyway-button'));
      await flush();

      expect(mockRequeueFailedTransaction).toHaveBeenLastCalledWith('tx-1', { acknowledged: { attemptId: 'a1' } });
      expect(mockNavigate).toHaveBeenCalledWith('/generating-transaction/tx-1');
    });

    it('fee refusal uses localized fee copy and leaves the current view open', async () => {
      const { ClaimFeeRefusedError } = jest.requireActual<typeof import('lib/miden/transaction/initiate')>(
        'lib/miden/transaction/initiate'
      );
      const refusal = new ClaimFeeRefusedError();
      mockFeeCopy = 'localized-fee-copy';
      setMockRow(failedSendTx({ type: 'consume', displayIcon: 'RECEIVE' }));
      mockRequeueFailedTransaction.mockRejectedValueOnce(refusal);
      const log = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await renderAndLoad();
        fireEvent.click(screen.getByTestId('history-retry-button'));
        await flush();

        expect(screen.getByText('localized-fee-copy')).toBeInTheDocument();
        expect(screen.queryByText(refusal.message)).not.toBeInTheDocument();
        expect(mockNavigate).not.toHaveBeenCalled();
        expect(mockRequestSWTransactionProcessing).not.toHaveBeenCalled();
        expect(screen.getByTestId('history-retry-button')).not.toBeDisabled();
        expect(log).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });

    it('does not offer it for an ordinary retry failure', async () => {
      setMockRow(failedSendTx());
      mockRequeueFailedTransaction.mockRejectedValue(new Error('row is gone'));
      mockAcknowledgementOf.mockReturnValue(null);
      await renderAndLoad();

      fireEvent.click(screen.getByText('retry'));
      await flush();

      expect(screen.queryByTestId('history-retry-anyway-button')).toBeNull();
    });

    it('passes back the attempt the rendered refusal named, not the newer attempt on the row (#1081)', async () => {
      setMockRow(failedSendTx());
      mockRequeueFailedTransaction.mockRejectedValueOnce(new Error('may already have reached the network'));
      mockAcknowledgementOf.mockReturnValue({ attemptId: 'a1' });
      await renderAndLoad();
      fireEvent.click(screen.getByText('retry'));
      await flush();
      // Another surface ran attempt a2 meanwhile; the stale button still answers a1, and Retry refuses again.
      setMockRow(failedSendTx({ attemptId: 'a2' }));
      mockRequeueFailedTransaction.mockRejectedValueOnce(new Error('may already have reached the network'));
      mockAcknowledgementOf.mockReturnValue({ attemptId: 'a2' });
      fireEvent.click(screen.getByTestId('history-retry-anyway-button'));
      await flush();
      expect(mockRequeueFailedTransaction).toHaveBeenLastCalledWith('tx-1', { acknowledged: { attemptId: 'a1' } });
      expect(mockNavigate).not.toHaveBeenCalled();
    });

    it('passes { attemptId: null } back for a row with no attempt id (#1081)', async () => {
      setMockRow(failedSendTx());
      mockRequeueFailedTransaction.mockRejectedValueOnce(new Error('may already have reached the network'));
      mockAcknowledgementOf.mockReturnValue({ attemptId: null });
      await renderAndLoad();
      fireEvent.click(screen.getByText('retry'));
      await flush();
      mockRequeueFailedTransaction.mockResolvedValueOnce(undefined);
      fireEvent.click(screen.getByTestId('history-retry-anyway-button'));
      await flush();
      expect(mockRequeueFailedTransaction).toHaveBeenLastCalledWith('tx-1', { acknowledged: { attemptId: null } });
    });

    it('offers no "retry anyway" for the liveness refusal (#1081)', async () => {
      setMockRow(failedSendTx());
      mockRequeueFailedTransaction.mockRejectedValueOnce(new Error('may still be finishing in the background'));
      mockAcknowledgementOf.mockReturnValue(null);
      await renderAndLoad();
      fireEvent.click(screen.getByText('retry'));
      await flush();
      expect(screen.queryByTestId('history-retry-anyway-button')).toBeNull();
    });

    it('surfaces a retry failure inline and does not navigate', async () => {
      setMockRow(failedSendTx());
      mockRequeueFailedTransaction.mockRejectedValue(new Error('row is gone'));
      await renderAndLoad();

      fireEvent.click(screen.getByText('retry'));
      await flush();

      expect(screen.getByText('row is gone')).toBeInTheDocument();
      expect(mockNavigate).not.toHaveBeenCalled();
    });

    it('offers no retry for a failed structural Guardian op', async () => {
      setMockRow(failedSendTx({ type: 'replace-hot-key' }));
      await renderAndLoad();

      expect(screen.queryByText('retry')).toBeNull();
    });

    it('renders a user-cancelled tx with the cancelled pill and no retry button', async () => {
      setMockRow(failedSendTx({ error: 'Transaction was cancelled by user', rawError: undefined }));
      await renderAndLoad();

      expect(screen.getByTestId('status-pill').getAttribute('data-cancelled')).toBe('true');
      // The failure card is titled "cancelled" and retry is suppressed.
      const cancelledCard = Array.from(document.querySelectorAll('[data-testid="detail-section"]')).find(
        el => el.getAttribute('data-title') === 'cancelled'
      );
      expect(cancelledCard).toBeTruthy();
      expect(screen.queryByText('retry')).toBeNull();
    });

    it('falls back to initiatedAt for the date of a row that never completed', async () => {
      setMockRow(failedSendTx({ completedAt: undefined, initiatedAt: 1_600_000_000 }));
      await renderAndLoad();

      expect(rowByLabel('date')!.textContent).toContain('formatted:1600000000');
    });

    it('cancels a still-queued tx with the user-cancelled sentinel', async () => {
      setMockRow({ ...baseSendTx, status: STATUS_QUEUED, error: undefined });
      await renderAndLoad();

      fireEvent.click(screen.getByText('cancel'));
      await flush();

      expect(mockCancelTransactionById).toHaveBeenCalledWith('tx-1', 'Transaction was cancelled by user');
    });

    it('renders the cancel button as the canonical Destructive variant, not a faked-red Primary', async () => {
      setMockRow({ ...baseSendTx, status: STATUS_QUEUED, error: undefined });
      await renderAndLoad();

      const cancelButton = screen.getByText('cancel').closest('button');
      // The variant prop paints the negative state; no stray bg-status-negative
      // className should be fighting it.
      expect(cancelButton).toHaveClass('text-negative-ink');
      expect(cancelButton).not.toHaveClass('bg-status-negative');
    });

    it('shows the cancel failure inline when cancelling throws', async () => {
      setMockRow({ ...baseSendTx, status: STATUS_QUEUED, error: undefined });
      mockCancelTransactionById.mockRejectedValue(new Error('cancel exploded'));
      await renderAndLoad();

      fireEvent.click(screen.getByText('cancel'));
      await flush();

      expect(screen.getByText('cancel exploded')).toBeInTheDocument();
    });
  });

  describe('bridge details', () => {
    const bridgedSendTx: Tx = {
      ...baseSendTx,
      id: 'bridge-out',
      type: 'bridged-send',
      displayMessage: 'Bridged to EVM',
      extraInputs: {
        provider: 'epoch',
        destinationAddress: '0xdest',
        destinationNetwork: 8453,
        claimStatus: 'not-applicable',
        outputAmount: '8.99',
        outputSymbol: 'USDC',
        epochStatus: 'confirmed'
      }
    };

    const bridgedReceiveInputs: Record<string, unknown> = {
      provider: 'epoch',
      sourceAddress: '0xffffffffffffffffffffffffffffffffffffffff',
      sourceAmount: '10',
      sourceSymbol: 'USDC',
      evmTxHash: '0xevmhash',
      phase: 'delivering',
      outputAmount: '9.98',
      outputSymbol: 'USDC'
    };

    const bridgedReceiveTx: Tx = {
      ...baseSendTx,
      id: 'bridge-in',
      type: 'bridged-receive',
      secondaryAccountId: undefined,
      displayMessage: 'Bridging from EVM',
      extraInputs: bridgedReceiveInputs
    };

    const hero = () => screen.getByTestId('deposit-hero');

    it.each([false, true])(
      'shows a pre-source stop on the original Command receipt only while no approval fact exists (late approval=%s)',
      async lateApproval => {
        setMockRow({
          ...bridgedReceiveTx,
          extraInputs: {
            ...bridgedReceiveInputs,
            provider: 'agglayer',
            phase: 'submitting',
            evmTxHash: undefined,
            bridgeOperation: {
              version: 1,
              owner: 'wallet',
              operationId: 'bridge-in',
              revision: 'claim',
              review: {},
              sourceAttempt: { phase: 'stopped-before-source' },
              ...(lateApproval && {
                approvals: [
                  {
                    chainId: 11155111,
                    account: `0x${'1'.repeat(40)}`,
                    token: `0x${'2'.repeat(40)}`,
                    spender: `0x${'3'.repeat(40)}`,
                    amount: '1000000',
                    hash: `0x${'4'.repeat(64)}`
                  }
                ]
              })
            }
          }
        });
        await renderAndLoad({ transactionId: 'bridge-in' });
        expect(screen.getByTestId('history-status-pill')).toHaveTextContent(
          lateApproval ? 'pending' : 'bridgeStoppedBeforeSending'
        );
        expect(screen.queryByText('bridgeReviewChanged')).not.toBeInTheDocument();
      }
    );

    it('passes the RPC transfer hash to the confirmed USDCx withdrawal details', async () => {
      const hash = `0x${'a'.repeat(64)}`;
      jest.mocked(findUsdcxDestinationTransaction).mockResolvedValueOnce(hash);
      setMockRow({
        ...bridgedSendTx,
        amount: 1000000n,
        extraInputs: {
          provider: 'usdcx',
          destinationAddress: '0x1111111111111111111111111111111111111111',
          destinationNetwork: 5042002,
          usdcxBurn: {
            noteId: 'note',
            destinationDomain: 26,
            phase: 'confirmed',
            destinationBalanceBefore: { balance: '0', blockNumber: '100' },
            destinationBalanceConfirmed: { balance: '1000000', blockNumber: '101' }
          }
        }
      });
      await renderAndLoad({ transactionId: 'bridge-out' });
      await flush();
      expect(screen.getByTestId('history-status-pill')).toHaveTextContent('confirmed');
      expect(mockBridgeClaimSection).toHaveBeenLastCalledWith(expect.objectContaining({ destinationTxHash: hash }));
      expect(findUsdcxDestinationTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          chainId: 5042002,
          amount: 1000000n,
          beforeBlock: '100',
          confirmedBlock: '101'
        })
      );
    });

    it('shows Circle confirmation and the payout hash without searching the destination chain', async () => {
      const transactionHash: `0x${string}` = `0x${'b'.repeat(64)}`;
      setMockRow({
        ...bridgedSendTx,
        amount: 5_000_000n,
        extraInputs: {
          provider: 'usdcx',
          destinationAddress: '0x1111111111111111111111111111111111111111',
          destinationNetwork: 5042002,
          usdcxBurn: {
            noteId: 'note',
            destinationDomain: 26,
            phase: 'confirmed',
            destinationBalanceBefore: { balance: '0', blockNumber: '100' },
            payout: { transactionHash }
          }
        }
      });
      await renderAndLoad({ transactionId: 'bridge-out' });
      await flush();
      expect(screen.getByTestId('history-status-pill')).toHaveTextContent('confirmed');
      expect(mockBridgeClaimSection).toHaveBeenLastCalledWith(
        expect.objectContaining({ destinationTxHash: transactionHash, sentAmount: 5_000_000n })
      );
      expect(findUsdcxDestinationTransaction).not.toHaveBeenCalled();
    });

    it('reads Payout delayed on a confirmed burn that stayed unpaid for 2 hours', async () => {
      const confirmedAt = Date.now() - 3 * 3_600_000;
      setMockRow({
        ...bridgedSendTx,
        extraInputs: {
          provider: 'usdcx',
          destinationAddress: '0x1111111111111111111111111111111111111111',
          destinationNetwork: 5042002,
          usdcxBurn: {
            noteId: '0x' + 'ab'.repeat(32),
            destinationDomain: 26,
            phase: 'confirmed',
            confirmedAt
          }
        }
      });
      await renderAndLoad({ transactionId: 'bridge-out' });
      expect(screen.getByTestId('history-status-pill')).toHaveTextContent('usdcxPayoutDelayed');
    });

    // A bridge row created before the amount/quote were stamped still has to
    // render a hero rather than blanking out.
    it('falls back to an em dash on both sides when no amount is known', async () => {
      setMockRow({
        ...bridgedSendTx,
        amount: undefined,
        extraInputs: { provider: 'epoch', destinationAddress: '0xdest', claimStatus: 'not-applicable' }
      });
      await renderAndLoad({ transactionId: 'bridge-out' });

      // Both the "in" amount and the (absent) "out" amount collapse to the dash.
      expect(document.body.textContent?.match(/-/g)?.length).toBeGreaterThanOrEqual(2);
    });

    it('shows the claim section and bridge status pill for an outbound bridge', async () => {
      setMockRow(bridgedSendTx);
      await renderAndLoad({ transactionId: 'bridge-out' });

      expect(screen.getByTestId('bridge-claim-section')).toBeInTheDocument();
      expect(screen.getByText('confirmed')).toBeInTheDocument();
      // The section keeps its notices and its actions; the page has the rows, one "to" among them: the EVM one.
      expect(mockBridgeClaimSection).toHaveBeenLastCalledWith(expect.objectContaining({ actionsOnly: true }));
      expect(screen.getAllByTestId('detail-row').filter(row => row.getAttribute('data-label') === 'to')).toHaveLength(
        1
      );
      expect(rowByLabel('to')).toHaveTextContent('0xdest');
    });

    it('shows 1.2 NEAR for an Agglayer withdrawal, which takes no fee', async () => {
      const { formatBigInt } = jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers');
      jest.mocked(formatAmount).mockImplementation((amount, decimals) => formatBigInt(amount, decimals));
      mockGetTokenMetadata.mockResolvedValue({ symbol: 'NEAR', decimals: 6 });
      setMockRow({
        ...bridgedSendTx,
        amount: 1_200_000n,
        extraInputs: {
          provider: 'agglayer',
          destinationAddress: '0xdest',
          destinationNetwork: 0,
          claimStatus: 'pending'
        }
      });
      await renderAndLoad({ transactionId: 'bridge-out' });

      expect(screen.getByTestId('bridged-hero')).toHaveTextContent(/^bridging1\.2 NEAR$/);
    });

    it('shows a Slow-route bridge-out amount as entered, not cut to two decimals', async () => {
      // Real base-unit scaling: the default mock ignores decimals (`String(amount)`),
      // which can never produce a fractional string to assert against.
      const { formatBigInt } = jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers');
      jest.mocked(formatAmount).mockImplementation((amount, decimals) => formatBigInt(amount, decimals));
      setMockRow({
        ...bridgedSendTx,
        amount: 15000n, // 0.015 at the mocked faucet's 6 decimals.
        extraInputs: {
          provider: 'agglayer',
          destinationAddress: '0xdest',
          destinationNetwork: 1101,
          claimStatus: 'not-applicable'
        }
      });
      await renderAndLoad({ transactionId: 'bridge-out' });

      expect(screen.getByTestId('bridged-hero')).toHaveTextContent(/^bridging0\.015 /);
    });

    // A user-cancelled bridge-out falls out of the bridge hero, so the plain hero shows its typed Miden-side amount.
    it('shows a cancelled bridge-out amount as typed, and prices that amount', async () => {
      const { formatBigInt } = jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers');
      jest.mocked(formatAmount).mockImplementation((amount, decimals) => formatBigInt(amount, decimals));
      mockGetTokenMetadata.mockResolvedValue({ symbol: 'USDC', decimals: 6 });
      mockWalletStore.setState({ tokenPrices: { USDC: { price: 1, kind: 'fixed' } } });
      setMockRow({
        ...bridgedSendTx,
        faucetId: MIDEN_USDC_FAUCET,
        amount: 1_234_567n, // 1.234567 at 6 decimals.
        status: 3,
        displayMessage: 'Failed',
        displayIcon: 'FAILED',
        error: 'Transaction was cancelled by user',
        rawError: undefined
      });
      await renderAndLoad({ transactionId: 'bridge-out' });

      expect(screen.getByTestId('status-pill').getAttribute('data-cancelled')).toBe('true');
      expect(screen.getByText('1.234567')).toBeInTheDocument();
      expect(screen.queryByText('1.234')).not.toBeInTheDocument();
      expect(screen.getByText('historyDetailsFiatApprox_$1.23')).toBeInTheDocument();
    });

    it('rounds a Fast-route bridge-out quote down, without padding', async () => {
      setMockRow({
        ...bridgedSendTx,
        extraInputs: {
          ...(bridgedSendTx.extraInputs as Record<string, unknown>),
          outputAmount: '151.505000000000000001'
        }
      });
      await renderAndLoad({ transactionId: 'bridge-out' });

      expect(screen.getByTestId('bridged-hero')).toHaveTextContent(/^youBridged151\.5 USDC$/);
    });

    const marketDepositTx: Tx = {
      ...bridgedSendTx,
      extraInputs: {
        ...(bridgedSendTx.extraInputs as Record<string, unknown>),
        marketDeposit: {
          venue: 'predictions',
          transferId: 'transfer',
          burnerIndex: 0,
          burnerAddress: '0x1111111111111111111111111111111111111111',
          rail: 'usdcx-cctp',
          amountUsd: '9'
        }
      }
    };

    it('keeps both sides and the whole bridge section on a market deposit', async () => {
      setMockRow(marketDepositTx);
      await renderAndLoad({ transactionId: 'bridge-out' });

      expect(screen.queryByTestId('bridged-hero')).not.toBeInTheDocument();
      expect(mockBridgeClaimSection).toHaveBeenLastCalledWith(expect.objectContaining({ actionsOnly: false }));
    });

    it('leads a bridge out with what arrives, what was sent under it, and folds the technical rows', async () => {
      setMockRow({
        ...bridgedSendTx,
        extraInputs: {
          ...(bridgedSendTx.extraInputs as Record<string, unknown>),
          fillTxHash: '0xfill',
          fillChainId: 8453
        }
      });
      await renderAndLoad({ transactionId: 'bridge-out' });

      expect(screen.getByTestId('bridged-hero')).toHaveTextContent(/^youBridged8\.99 USDC$/);
      expect(screen.getByText(/^bridgeYouSentTo_.*_Base$/)).toBeInTheDocument();
      expect(rowByLabel('status')).toHaveTextContent('confirmed');
      expect(rowByLabel('destinationNetwork')).toBeUndefined();
      expect(rowByLabel('route')).toHaveTextContent('fast · bridgeRouteViaEpoch');
      expect(rowByLabel('nearIntentsDestinationTransaction')).toHaveTextContent('0xfill');
      const fold = screen.getByTestId('detail-disclosure');
      for (const label of ['amountSent', 'from', 'faucetId']) {
        expect(fold.contains(rowByLabel(label) ?? null)).toBe(true);
      }
      expect(fold.contains(rowByLabel('route') ?? null)).toBe(false);
    });

    it('says Bridging, In progress, for one the other chain has not paid yet', async () => {
      setMockRow({
        ...bridgedSendTx,
        extraInputs: { ...(bridgedSendTx.extraInputs as Record<string, unknown>), epochStatus: 'pending' }
      });
      await renderAndLoad({ transactionId: 'bridge-out' });

      expect(screen.getByTestId('bridged-hero')).toHaveTextContent(/^bridging8\.99 USDC$/);
      expect(screen.getByTestId('history-status-pill')).toHaveTextContent('inProgress');
    });

    it('shows the claim of a Slow bridge while it waits, and its transaction once claimed', async () => {
      const slow = { provider: 'agglayer', destinationAddress: '0xdest', destinationNetwork: 0 };
      setMockRow({ ...bridgedSendTx, extraInputs: { ...slow, claimStatus: 'ready' } });
      const view = await renderAndLoad({ transactionId: 'bridge-out' });
      expect(rowByLabel('claimStatus')).toHaveTextContent('claimable');
      expect(rowByLabel('nearIntentsDestinationTransaction')).toBeUndefined();
      view.unmount();

      setMockRow({ ...bridgedSendTx, extraInputs: { ...slow, claimStatus: 'claimed', claimTxHash: '0xclaim' } });
      await renderAndLoad({ transactionId: 'bridge-out' });
      expect(rowByLabel('claimStatus')).toBeUndefined();
      expect(rowByLabel('nearIntentsDestinationTransaction')).toHaveTextContent('0xclaim');
    });

    it('says what was sent, and no arrival, for a Fast bridge that failed', async () => {
      setMockRow({
        ...bridgedSendTx,
        extraInputs: { ...(bridgedSendTx.extraInputs as Record<string, unknown>), epochStatus: 'failed' }
      });
      await renderAndLoad({ transactionId: 'bridge-out' });

      expect(screen.getByTestId('bridged-hero')).toHaveTextContent(/^commandBridge/);
      expect(screen.getByTestId('bridged-hero')).not.toHaveTextContent('8.99');
      expect(screen.queryByText(/^bridgeYouSentTo_/)).not.toBeInTheDocument();
    });

    // The arrow svg ships with fill="none" (see TokenDetail.test.tsx's identical assertion),
    // so it draws only with a fill of its own; unset, the gap between the two amounts is blank.
    it('draws the bridge hero arrow in the muted ink instead of an invisible or pure-black gap', async () => {
      setMockRow(marketDepositTx);
      await renderAndLoad({ transactionId: 'bridge-out' });

      const arrow = document.querySelector('svg[name="arrow-right"]');
      expect(arrow).toHaveAttribute('fill', 'currentColor');
      // `currentColor` alone resolves to black with no ancestor setting a text colour; the
      // auto-flipping token the hero's own symbols already use is what makes it muted ink.
      expect(arrow).toHaveClass('text-muted');
    });

    it('names what a Fast deposit brings by the testnet label, and its exact source amount in the folded rows', async () => {
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      setMockRow({ ...bridgedReceiveTx, faucetId: MIDEN_USDC_FAUCET });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(hero()).toHaveTextContent('nearIntentsDepositTitle9.98 Test Epoch USDC');
      expect(screen.getByText('depositYouSentFrom_10 USDC_Sepolia')).toBeInTheDocument();
      expect(rowByLabel('oneClickDepositAmount')).toHaveTextContent('10 Test Epoch USDC');
    });

    it('lists a Fast deposit like its success page, with one status and the technical rows folded', async () => {
      setMockRow({ ...bridgedReceiveTx, extraInputs: { ...bridgedReceiveInputs, phase: 'received' } });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(hero()).toHaveTextContent('youDeposited');
      expect(screen.getAllByTestId('history-status-pill')).toHaveLength(1);
      expect(rowByLabel('status')).toHaveTextContent('confirmed');
      expect(rowByLabel('oneClickOriginNetwork')).toHaveTextContent('Sepolia');
      const fold = screen.getByTestId('detail-disclosure');
      expect(fold).toHaveAttribute('data-open', 'false');
      for (const label of ['oneClickDepositAmount', 'faucetId', 'noteId'])
        expect(fold.contains(rowByLabel(label) ?? null)).toBe(true);
      for (const label of ['from', 'route', 'txIdLabel']) expect(fold.contains(rowByLabel(label) ?? null)).toBe(false);
      expect(sectionByTitle('bridgeDetails')).toBeUndefined();
      expect(screen.queryByTestId('usdcx-deposit-steps')).not.toBeInTheDocument();
    });

    it('renders an in-flight inbound bridge with EVM source, route and pending note', async () => {
      setMockRow(bridgedReceiveTx);
      await renderAndLoad({ transactionId: 'bridge-in' });

      // From = the EVM source address (Sepolia link), to = our Miden account.
      const fromRow = rowByLabel('from');
      expect(fromRow?.textContent).toContain('0xffffffffffffffffffffffffffffffffffffffff');
      expect(rowByLabel('to')).toBeUndefined();

      // Inbound bridge details card: Fast route, EVM tx hash, note still pending.
      expect(rowByLabel('route')?.textContent).toBe('fast · bridgeRouteViaEpoch');
      expect(screen.getByText('0xevmhash')).toBeInTheDocument();
      expect(rowByLabel('noteId')?.textContent).toContain('pending');
      // Outbound-only claim section stays hidden.
      expect(screen.queryByTestId('bridge-claim-section')).not.toBeInTheDocument();
    });

    it('renders a delivered inbound bridge with its Miden note id and slow-route label', async () => {
      setMockRow({
        ...bridgedReceiveTx,
        extraInputs: {
          ...(bridgedReceiveTx.extraInputs as Record<string, unknown>),
          provider: 'agglayer',
          phase: 'received',
          midenNoteId: '0xminednote'
        }
      });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(rowByLabel('route')?.textContent).toBe('slow · bridgeRouteViaAgglayer');
      expect(screen.getByText('0xminednote')).toBeInTheDocument();
      expect(screen.getByText('confirmed')).toBeInTheDocument();
    });

    it('shows a Slow-route bridge-in amount as entered, not cut to two decimals', async () => {
      setMockRow({
        ...bridgedReceiveTx,
        extraInputs: {
          ...(bridgedReceiveTx.extraInputs as Record<string, unknown>),
          provider: 'agglayer',
          sourceAmount: '0.015',
          sourceSymbol: 'ETH',
          outputAmount: '0.015',
          outputSymbol: 'ETH'
        }
      });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(hero()).toHaveTextContent('0.015 ETH');
      expect(screen.queryByText(/^depositYouSentFrom/)).not.toBeInTheDocument();
    });

    // The deposit is what the wallet signed for, so the hero never shows less than left the account.
    it('rounds a Fast-route bridge-in deposit up, never down', async () => {
      setMockRow({
        ...bridgedReceiveTx,
        extraInputs: {
          ...(bridgedReceiveTx.extraInputs as Record<string, unknown>),
          sourceAmount: '151.5012'
        }
      });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(screen.getByText('depositYouSentFrom_151.51 USDC_Sepolia')).toBeInTheDocument();
      expect(rowByLabel('oneClickDepositAmount')).toHaveTextContent('151.5012 USDC');
    });

    it('shows a Slow-route bridge-in source amount as typed, without its trailing zero', async () => {
      setMockRow({
        ...bridgedReceiveTx,
        extraInputs: {
          ...bridgedReceiveInputs,
          provider: 'agglayer',
          // Past ETH's six display decimals, so only the typed kind shows every digit.
          sourceAmount: '1.23456780',
          sourceSymbol: 'ETH'
        }
      });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(rowByLabel('oneClickDepositAmount')?.textContent).toBe('1.2345678 ETH');
    });

    // The quote is rounded as the credited amount will be, so the headline does not change on arrival.
    it('rounds an in-flight "you receive" amount down', async () => {
      setMockRow({ ...bridgedReceiveTx, extraInputs: { ...bridgedReceiveInputs, outputAmount: '9.6555' } });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(hero()).toHaveTextContent('9.65 USDC');
    });

    it("shows a received bridge-in's credited amount rounded down, once", async () => {
      const { formatBigInt } = jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers');
      jest.mocked(formatAmount).mockImplementation((amount, decimals) => formatBigInt(amount, decimals));
      setMockRow({
        ...bridgedReceiveTx,
        amount: 150_126_456n, // 150.126456 at the mocked faucet's 6 decimals.
        extraInputs: {
          ...bridgedReceiveInputs,
          phase: 'received',
          outputAmount: '150.2'
        }
      });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(hero().textContent).toMatch(/^youDeposited150\.12 /);
    });

    // The fiat line prices the out amount the hero shows. In flight the row's own amount is the
    // quote's tokenOut, while the hero shows the typed "you receive" (minTokenOut).
    it('prices an in-flight bridge-in at the amount its hero receives, not the quote', async () => {
      const { formatBigInt } = jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers');
      jest.mocked(formatAmount).mockImplementation((amount, decimals) => formatBigInt(amount, decimals));
      mockGetTokenMetadata.mockResolvedValue({ symbol: 'USDC', decimals: 6 });
      mockWalletStore.setState({ tokenPrices: { USDC: { price: 1, kind: 'fixed' } } });
      setMockRow({
        ...bridgedReceiveTx,
        faucetId: MIDEN_USDC_FAUCET,
        amount: 10_000_000n, // 10 USDC, the quote's tokenOut.
        extraInputs: { ...bridgedReceiveInputs, outputAmount: '1.505' }
      });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(hero()).toHaveTextContent('1.5 USDC');
      expect(screen.getByText('historyDetailsFiatApprox_$1.51')).toBeInTheDocument();
      expect(screen.queryByText('historyDetailsFiatApprox_$10.00')).not.toBeInTheDocument();
    });

    it('prices a received bridge-in at the credited amount its hero shows, rounded down', async () => {
      const { formatBigInt } = jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers');
      jest.mocked(formatAmount).mockImplementation((amount, decimals) => formatBigInt(amount, decimals));
      mockGetTokenMetadata.mockResolvedValue({ symbol: 'USDC', decimals: 6 });
      mockWalletStore.setState({ tokenPrices: { USDC: { price: 1, kind: 'fixed' } } });
      setMockRow({
        ...bridgedReceiveTx,
        faucetId: MIDEN_USDC_FAUCET,
        amount: 150_126_456n, // 150.126456 at the mocked faucet's 6 decimals.
        extraInputs: {
          ...bridgedReceiveInputs,
          phase: 'received',
          outputAmount: '150.2'
        }
      });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(hero()).toHaveTextContent('150.12 USDC');
      expect(screen.getByText('historyDetailsFiatApprox_$150.12')).toBeInTheDocument();
      expect(screen.queryByText('historyDetailsFiatApprox_$150.13')).not.toBeInTheDocument();
    });

    // Scaling by the placeholder's guess would misreport what arrived, and the source amount is
    // not what was credited either, so the out side shows no number at all.
    it('shows no credited amount for a received bridge-in whose faucet has no known scale', async () => {
      mockGetTokenMetadata.mockResolvedValue(DEFAULT_TOKEN_METADATA);
      setMockRow({
        ...bridgedReceiveTx,
        amount: 150_123_456n,
        extraInputs: {
          ...bridgedReceiveInputs,
          phase: 'received',
          sourceAmount: '10.6555'
        }
      });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(hero().textContent).toBe('youDepositedUSDC');
      expect(screen.getByText('depositYouSentFrom_10.66 USDC_Sepolia')).toBeInTheDocument();
    });

    it("keeps an Earn withdrawal's delivery off the deposit pages, and names no chain a claimed deposit did not record", async () => {
      const consume = (bridgeIn: Record<string, unknown>) => ({
        ...baseSendTx,
        id: 'bridge-consume',
        type: 'consume',
        displayMessage: 'Received',
        displayIcon: 'RECEIVE',
        outputNoteIds: undefined,
        noteIds: ['delivered-note'],
        extraInputs: { bridgeIn: { provider: 'epoch', sourceAmount: '10.6555', sourceSymbol: 'USDC', ...bridgeIn } }
      });

      setMockRow(consume({ earnWithdrawTxId: 'withdrawal-1' }));
      const withdrawal = await renderAndLoad({ transactionId: 'bridge-consume' });
      expect(screen.getByText('10.65')).toBeInTheDocument();
      expect(screen.queryByTestId('deposit-hero')).not.toBeInTheDocument();
      withdrawal.unmount();

      setMockRow(consume({}));
      await renderAndLoad({ transactionId: 'bridge-consume' });
      expect(hero()).toHaveTextContent('youDeposited');
      expect(rowByLabel('oneClickDepositAmount')).toHaveTextContent('10.6555 USDC');
      expect(rowByLabel('oneClickOriginNetwork')).toBeUndefined();
    });

    // The app-root watcher writes `ready` on Circle's attestation; the page reads the row and polls nothing.
    it('shows Pending for an attested USDCx deposit until its Miden note is received', async () => {
      setMockRow({
        ...bridgedReceiveTx,
        extraInputs: {
          provider: 'usdcx',
          sourceAmount: '10',
          sourceSymbol: 'USDC',
          phase: 'ready',
          evmTxHash: `0x${'c'.repeat(64)}`
        }
      });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(screen.getByTestId('history-status-pill')).toHaveTextContent('pending');
      expect(rowByLabel('noteId')?.textContent).toContain('pending');
    });

    describe('a USDCx deposit whose note claim failed', () => {
      const claimFailure: FailedNoteClaim = {
        noteId: 'mint-note',
        claimId: 'claim-1',
        error: 'Proof failed',
        failedAt: 1_700_000_100,
        failureCount: 1,
        nextAttemptAt: 1_700_001_000
      };
      const usdcxInputs = {
        provider: 'usdcx',
        sourceAmount: '10',
        sourceSymbol: 'USDC',
        evmTxHash: `0x${'c'.repeat(64)}`
      };

      it('shows no block and no extra step while no claim failed', async () => {
        setMockRow({ ...bridgedReceiveTx, extraInputs: { ...usdcxInputs, phase: 'ready' } });
        await renderAndLoad({ transactionId: 'bridge-in' });

        expect(screen.queryByTestId('deposit-claim-failure')).not.toBeInTheDocument();
        expect(screen.queryByText('depositClaimFailedStatus')).not.toBeInTheDocument();
      });

      it('reads Not added to balance and shows the claim block on an attested deposit', async () => {
        mockDepositClaimFailure = claimFailure;
        setMockRow({ ...bridgedReceiveTx, extraInputs: { ...usdcxInputs, phase: 'ready' } });
        await renderAndLoad({ transactionId: 'bridge-in' });

        expect(screen.getByTestId('history-status-pill')).toHaveTextContent('depositClaimFailedStatus');
        expect(screen.getByTestId('deposit-claim-failure')).toHaveAttribute('data-claim-id', 'claim-1');
        // The step list draws the failed claim as one more step.
        expect(within(screen.getByTestId('usdcx-deposit-steps')).getByText('depositClaimFailedStatus')).toBeTruthy();
      });

      it('shows the claim block, not "Bridge delivery timed out", on a deposit timed out after attestation', async () => {
        mockDepositClaimFailure = claimFailure;
        setMockRow({
          ...bridgedReceiveTx,
          status: STATUS_FAILED,
          error: 'Bridge delivery timed out.',
          extraInputs: { ...usdcxInputs, phase: 'failed', readyAt: 1_700_000_000, error: 'Bridge delivery timed out.' }
        });
        await renderAndLoad({ transactionId: 'bridge-in' });

        expect(screen.getByTestId('history-status-pill')).toHaveTextContent('depositClaimFailedStatus');
        expect(screen.getByTestId('deposit-claim-failure')).toBeInTheDocument();
        expect(screen.queryByTestId('history-failure-reason')).not.toBeInTheDocument();
        expect(screen.queryByText('Bridge delivery timed out.')).not.toBeInTheDocument();
      });
    });

    it('completes a USDCx deposit once its minted note is received', async () => {
      setMockRow({
        ...bridgedReceiveTx,
        extraInputs: {
          provider: 'usdcx',
          sourceAmount: '10',
          sourceSymbol: 'USDC',
          phase: 'received',
          evmTxHash: `0x${'c'.repeat(64)}`
        }
      });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(screen.getByTestId('history-status-pill')).toHaveTextContent('completed');
    });

    it('leads a Circle deposit with what arrived, folds the technical rows and lists its steps last', async () => {
      const { formatBigInt } = jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers');
      jest.mocked(formatAmount).mockImplementation((amount, decimals) => formatBigInt(amount, decimals));
      setMockRow({
        ...bridgedReceiveTx,
        amount: 1_284_407_219n,
        extraInputs: {
          provider: 'usdcx',
          sourceChainId: 84532,
          sourceAddress: '0xpayer',
          sourceAmount: '1284.537219',
          sourceSymbol: 'USDC',
          outputAmount: '1284.407219',
          phase: 'received',
          midenNoteId: '0xnote',
          evmTxHash: `0x${'c'.repeat(64)}`
        }
      });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(screen.getByTestId('deposit-hero')).toHaveTextContent(/^youDeposited1284\.4 /);
      expect(screen.getByText('depositYouSentFrom_1284.54 USDC_Base Sepolia')).toBeInTheDocument();
      expect(screen.getAllByTestId('history-status-pill')).toHaveLength(1);
      expect(rowByLabel('status')).toHaveTextContent('completed');
      expect(rowByLabel('oneClickOriginNetwork')).toHaveTextContent('Base Sepolia');
      expect(rowByLabel('route')).toHaveTextContent('usdcxRouteName · bridgeRouteViaCircle');

      const fold = screen.getByTestId('detail-disclosure');
      expect(fold).toHaveAttribute('data-open', 'false');
      expect(rowByLabel('oneClickDepositAmount')).toHaveTextContent('1284.537219 USDC');
      for (const label of ['oneClickDepositAmount', 'faucetId', 'noteId'])
        expect(fold.contains(rowByLabel(label) ?? null)).toBe(true);
      for (const label of ['from', 'txIdLabel']) expect(fold.contains(rowByLabel(label) ?? null)).toBe(false);
      const steps = screen.getByTestId('usdcx-deposit-steps');
      expect(fold.compareDocumentPosition(steps) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('shows a failed Circle deposit as what was sent, never as deposited', async () => {
      setMockRow({
        ...bridgedReceiveTx,
        status: STATUS_FAILED,
        error: 'The deposit reverted.',
        extraInputs: {
          provider: 'usdcx',
          sourceChainId: 84532,
          sourceAmount: '10',
          sourceSymbol: 'USDC',
          outputAmount: '9.87',
          phase: 'failed',
          error: 'The deposit reverted.'
        }
      });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(screen.getByTestId('deposit-hero')).toHaveTextContent('nearIntentsDepositTitle10 USDC');
      expect(screen.queryByText('youDeposited')).not.toBeInTheDocument();
      expect(screen.getByTestId('history-status-pill')).toHaveTextContent('failed');
      expect(screen.getByText('The deposit reverted.')).toBeInTheDocument();
    });

    it('opens an old withdrawal-attempt consume as an independent bridge receipt', async () => {
      setMockRow({
        ...baseSendTx,
        id: 'old-attempt-consume',
        type: 'consume',
        displayMessage: 'Received',
        displayIcon: 'RECEIVE',
        outputNoteIds: undefined,
        noteIds: ['delivered-old-note'],
        extraInputs: {
          bridgeIn: {
            provider: 'epoch',
            sourceAmount: '12.5',
            sourceSymbol: 'USDC',
            intentOwner: '0xold-owner',
            intentNonce: 'old-nonce',
            earnWithdrawTxId: 'withdrawal-now-retried',
            earnWithdrawAttemptId: 'old-attempt',
            evmTxHash: '0xold-evm-hash',
            midenNoteId: 'delivered-old-note'
          }
        }
      });

      await renderAndLoad({ transactionId: 'old-attempt-consume' });

      expect(screen.getByText('12.5')).toBeInTheDocument();
      expect(screen.getByText('USDC')).toBeInTheDocument();
      expect(rowByLabel('from')?.textContent).toBe('0xold-owner');
      expect(rowByLabel('from')?.querySelector('a')).toHaveAttribute(
        'href',
        'https://sepolia.etherscan.io/address/0xold-owner'
      );
      expect(rowByLabel('to')).toBeUndefined();
      expect(rowByLabel('route')?.textContent).toBe('fastRouteLabel');
      expect(screen.getByText('0xold-evm-hash').closest('a')).toHaveAttribute(
        'href',
        'https://sepolia.etherscan.io/tx/0xold-evm-hash'
      );
      expect(rowByLabel('noteId')?.textContent).toBe('delivered-old-note');
      expect(screen.getByText('confirmed')).toBeInTheDocument();
      expect(screen.queryByTestId('bridge-claim-section')).not.toBeInTheDocument();
    });

    it('keeps the retry and withdrawal of a locked Fast deposit, headed by what was sent', async () => {
      setMockRow({
        ...bridgedReceiveTx,
        extraInputs: {
          ...bridgedReceiveInputs,
          phase: 'failed',
          epochLockedDeposit: {
            sponsorAddress: '0x1111111111111111111111111111111111111111',
            chainId: 1,
            lockId: '1',
            tokenAddress: '0x2222222222222222222222222222222222222222',
            isNative: false,
            amount: '1000000',
            taskTypeString: 'bridge',
            intentData: {},
            lockedAt: 1
          }
        }
      });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(screen.getByTestId('locked-deposit-action')).toHaveTextContent('locked 10 USDC');
      expect(hero()).toHaveTextContent('nearIntentsDepositTitle10 USDC');
      expect(screen.getByTestId('history-status-pill')).toHaveTextContent('epochDepositLocked');
      expect(screen.queryByTestId('returned-deposit-action')).not.toBeInTheDocument();
    });

    describe('a failed Fast deposit whose funds can be at the deposit address', () => {
      const failedRow = (inputs: Tx = {}, row: Tx = {}): Tx => ({
        ...bridgedReceiveTx,
        error: 'Unknown error',
        ...row,
        extraInputs: {
          ...bridgedReceiveInputs,
          sourceChainId: 8453,
          phase: 'failed',
          error: 'Unknown error',
          ...inputs
        }
      });

      it('reads Failed with its error until the funds are found, and looks for them', async () => {
        setMockRow(failedRow());
        await renderAndLoad({ transactionId: 'bridge-in' });

        expect(screen.getByTestId('history-status-pill')).toHaveTextContent('failed');
        expect(screen.getByTestId('history-failure-reason')).toBeInTheDocument();
        const action = screen.getByTestId('returned-deposit-action');
        expect(action).toHaveAttribute('data-tx', 'bridge-in');
        expect(JSON.parse(action.dataset.deposit ?? '')).toMatchObject({ sourceAmount: '10', sourceSymbol: 'USDC' });
      });

      it('reads Not bridged with no error and no failed mark once the funds are found', async () => {
        setMockRow(failedRow({ fundsAtSourceAt: 1_700_000_100 }));
        await renderAndLoad({ transactionId: 'bridge-in' });

        expect(screen.getByTestId('history-status-pill')).toHaveTextContent('bridgeNotBridged');
        expect(screen.queryByTestId('history-failure-reason')).not.toBeInTheDocument();
        expect(screen.queryByText('Unknown error')).not.toBeInTheDocument();
        expect(hero()).toHaveTextContent('nearIntentsDepositTitle10 USDC');
        expect(hero().querySelector('.bg-status-negative')).toBeNull();
        expect(screen.getByTestId('returned-deposit-action')).toBeInTheDocument();
      });

      it.each([
        ['another route made the deposit', failedRow({ provider: 'agglayer' })],
        ['the deposit is on its way', failedRow({ phase: 'delivering' })],
        ['the row comes from a backup', failedRow({}, { restoredFromBackup: true })]
      ])('looks for no funds when %s', async (_case, row) => {
        setMockRow(row);
        await renderAndLoad({ transactionId: 'bridge-in' });

        expect(screen.queryByTestId('returned-deposit-action')).not.toBeInTheDocument();
      });
    });

    it('shows the source address and transaction unlinked when the source chain has no explorer', async () => {
      setMockRow({
        ...bridgedReceiveTx,
        extraInputs: { ...bridgedReceiveInputs, sourceChainId: NO_EXPLORER_CHAIN.id }
      });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(rowByLabel('from')?.textContent).toBe('0xffffffffffffffffffffffffffffffffffffffff');
      expect(rowByLabel('from')?.querySelector('a')).toBeNull();
      expect(rowByLabel('txIdLabel')?.textContent).toBe('0xevmhash');
      expect(rowByLabel('txIdLabel')?.querySelector('a')).toBeNull();
    });

    it.each([{ noteId: 'legacy-note' }, { noteIds: ['legacy-note'] }])(
      'reads a legacy bridge consume note from its transaction fields: %p',
      async noteFields => {
        setMockRow({
          ...baseSendTx,
          type: 'consume',
          outputNoteIds: undefined,
          ...noteFields,
          extraInputs: { bridgeIn: { provider: 'agglayer' } }
        });
        await renderAndLoad();

        expect(rowByLabel('route')?.textContent).toBe('slow · bridgeRouteViaAgglayer');
        expect(rowByLabel('noteId')?.textContent).toBe('legacy-note');
      }
    );

    it('surfaces the failure reason for a failed inbound bridge', async () => {
      setMockRow({
        ...bridgedReceiveTx,
        error: 'The Epoch bridge intent failed.',
        extraInputs: {
          ...(bridgedReceiveTx.extraInputs as Record<string, unknown>),
          phase: 'failed',
          error: 'The Epoch bridge intent failed.'
        }
      });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(screen.getByTestId('history-status-pill')).toHaveTextContent('failed');
      expect(screen.getByText('The Epoch bridge intent failed.')).toBeInTheDocument();
    });

    it('shows unconfirmed wallet guidance when an Epoch deposit is reopened from Activity', async () => {
      const legacyError = 'opaque RPC payload fixture';
      setMockRow({
        ...bridgedReceiveTx,
        transactionId: undefined,
        outputNoteIds: undefined,
        error: legacyError,
        rawError: legacyError,
        extraInputs: {
          ...bridgedReceiveInputs,
          phase: 'failed',
          evmTxHash: undefined,
          outputAmount: undefined,
          outputSymbol: undefined,
          error: legacyError,
          errorId: 'bridgeWalletReplyUnconfirmed'
        }
      });
      await renderAndLoad({ transactionId: 'bridge-in' });

      expect(screen.getByTestId('history-status-pill')).toHaveTextContent(/^notConfirmed$/);
      expect(screen.getByText('bridgeWalletReplyUnconfirmed')).toBeVisible();
      expect(screen.queryByText(legacyError)).not.toBeInTheDocument();
    });

    // The bridge header pill's own arm checks isUnconfirmed ahead of bridgeStatusOf (#1250
    // F-024), so this row reads "notConfirmed" rather than the route's own failed status.
    it('renders the unconfirmed header pill for a bridged-send row the reaper failed', async () => {
      setMockRow({ ...bridgedSendTx, status: 3, error: TRANSACTION_STUCK_ERROR });
      await renderAndLoad({ transactionId: 'bridge-out' });

      expect(screen.getByTestId('history-status-pill')).toHaveTextContent('notConfirmed');
    });

    it('hands the bridge section the original reclaim account, stamped height and note id (#1250)', async () => {
      mockAccount = { publicKey: 'acct-B', name: 'Other' };
      setMockRow({
        ...bridgedSendTx,
        status: 3,
        error: TRANSACTION_STUCK_ERROR,
        outputNoteIds: undefined,
        extraInputs: {
          ...(bridgedSendTx.extraInputs as Record<string, unknown>),
          epochStatus: undefined,
          reclaimHeight: 3016,
          reclaimNoteId: 'note-stamped'
        }
      });
      await renderAndLoad({ transactionId: 'bridge-out' });

      expect(mockBridgeClaimSection.mock.lastCall![0].entry).toMatchObject({
        address: 'acct-A',
        isUnconfirmed: true,
        bridgeReclaimHeight: 3016,
        bridgeReclaimNoteId: 'note-stamped'
      });
    });

    it('hands the bridge section the submit claim of a route-failed bridge-out (#1250)', async () => {
      setMockRow({
        ...bridgedSendTx,
        status: 3,
        outputNoteIds: undefined,
        extraInputs: {
          ...(bridgedSendTx.extraInputs as Record<string, unknown>),
          epochStatus: 'failed',
          reclaimHeight: 3016,
          reclaimNoteId: 'note-stamped',
          submitClaimed: true
        }
      });
      await renderAndLoad({ transactionId: 'bridge-out' });

      expect(mockBridgeClaimSection.mock.lastCall![0].entry).toMatchObject({
        isUnconfirmed: false,
        bridgeEpochStatus: 'failed',
        bridgeReclaimNoteId: 'note-stamped',
        bridgeSubmitClaimed: true
      });
    });

    it('hands the bridge section the exit hash and pinned deposit of a Slow bridge-out (#1325)', async () => {
      setMockRow({
        ...bridgedSendTx,
        extraInputs: {
          provider: 'agglayer',
          destinationAddress: '0xdest',
          destinationNetwork: 0,
          claimStatus: 'pending',
          agglayerExitTxHash: '0xexit',
          agglayerDepositCnt: 16
        }
      });
      await renderAndLoad({ transactionId: 'bridge-out' });

      expect(mockBridgeClaimSection.mock.lastCall![0].entry).toMatchObject({
        bridgeAgglayerExitTxHash: '0xexit',
        bridgeAgglayerDepositCnt: 16
      });
    });

    // Only the row's stored marks retire it, never its initiation date (#1325).
    describe('bridgeAgglayerExitUnfindable', () => {
      const slow = {
        provider: 'agglayer',
        destinationAddress: '0xdest',
        destinationNetwork: 0,
        claimStatus: 'pending'
      };

      it('follows a stored unfiled mark, whenever the row was initiated', async () => {
        setMockRow({
          ...bridgedSendTx,
          initiatedAt: MIDEN_CHAIN_ID_RENUMBERED_AT,
          extraInputs: { ...slow, agglayerExitUnfiled: true }
        });
        await renderAndLoad({ transactionId: 'bridge-out' });

        expect(mockBridgeClaimSection.mock.lastCall![0].entry).toMatchObject({ bridgeAgglayerExitUnfindable: true });
      });

      it('keeps an unmarked row findable although it was initiated before the renumbering', async () => {
        setMockRow({ ...bridgedSendTx, initiatedAt: MIDEN_CHAIN_ID_RENUMBERED_AT - 1, extraInputs: slow });
        await renderAndLoad({ transactionId: 'bridge-out' });

        expect(mockBridgeClaimSection.mock.lastCall![0].entry).toMatchObject({ bridgeAgglayerExitUnfindable: false });
      });
    });

    // A stamped user cancel may have landed, so it keeps the bridge section like any other
    // unconfirmed bridge-out; an unstamped one never reached the pipeline and falls out of it (#1250).
    it('keeps the bridge section for a stamped user cancel on an Agglayer bridged-send', async () => {
      setMockRow({
        ...bridgedSendTx,
        extraInputs: { ...(bridgedSendTx.extraInputs as Record<string, unknown>), provider: 'agglayer' },
        status: 3,
        error: USER_CANCELLED_TRANSACTION_REASON,
        processingStartedAt: 1_700_000_000
      });
      await renderAndLoad({ transactionId: 'bridge-out' });

      expect(screen.getByTestId('bridge-claim-section')).toBeInTheDocument();
    });

    it('drops the bridge section for an unstamped user cancel on a bridged-send', async () => {
      setMockRow({
        ...bridgedSendTx,
        extraInputs: { ...(bridgedSendTx.extraInputs as Record<string, unknown>), provider: 'agglayer' },
        status: 3,
        error: USER_CANCELLED_TRANSACTION_REASON,
        processingStartedAt: undefined
      });
      await renderAndLoad({ transactionId: 'bridge-out' });

      expect(screen.queryByTestId('bridge-claim-section')).not.toBeInTheDocument();
    });
  });
});

// Smart Withdraw detail: the hero must show the same side as the activity row
// (source USDC in flight, destination asset once delivered), and retry must be
// offered only with evidence for the appropriate source or delivery action.
describe('HistoryDetails earn-withdraw', () => {
  const earnWithdrawTx = (extraInputs: Record<string, unknown>, overrides: Tx = {}): Tx => ({
    ...baseSendTx,
    id: 'tx-1',
    type: 'earn-withdraw',
    accountId: PREPARED_RECIPIENT,
    faucetId: 'faucet-1',
    displayMessage: 'Withdraw from Earn',
    displayIcon: 'DEFAULT',
    extraInputs: {
      phase: 'redeeming',
      evmOwner: '0x1111111111111111111111111111111111111111',
      marketUid: 'DUMMY_LENDING:11155111:0xunderlying',
      sourceAmount: '10.50',
      sourceSymbol: 'USDC',
      destinationFaucetId: PREPARED_FAUCET,
      submissionState: 'preparing',
      submissionAttemptId: 'attempt-1',
      ...extraInputs
    },
    ...overrides
  });

  // Production writes the native faucet as both the row's faucet and the destination the withdrawal credits.
  const nativeWithdrawTx = (extraInputs: Record<string, unknown>, overrides: Tx = {}): Tx =>
    earnWithdrawTx({ destinationFaucetId: 'chain-native', ...extraInputs }, { faucetId: 'chain-native', ...overrides });

  beforeEach(() => {
    mockRetryEarnWithdrawReceive.mockClear();
    mockRetryEarnWithdrawReceive.mockResolvedValue(undefined);
    mockEarnCollateral = { faucetId: MIDEN_USDC_FAUCET, symbol: 'USDC', decimals: 6 };
  });

  it('shows the redeemed source side while the withdrawal is still in flight', async () => {
    setMockRow(earnWithdrawTx({ phase: 'delivering' }, { amount: 999n }));
    await renderAndLoad();

    expect(document.body.textContent).toContain('10.5');
    expect(document.body.textContent).toContain('USDC');
  });

  it('switches to the delivered destination amount once the note is received', async () => {
    setMockRow(earnWithdrawTx({ phase: 'received', outputSymbol: 'MDN' }, { amount: 999n }));
    await renderAndLoad();

    // The source figure is no longer what the hero claims: it is the side that left the market.
    expect(screen.getByText('999 MID')).toBeInTheDocument();
    expect(screen.queryByText('youWithdrew')).toBeInTheDocument();
    expect(rowByLabel('earnWithdrawn')?.textContent).toBe('10.5 USDC');
  });

  // The stored output symbol is the bridged note's source token, so it names no credit whose faucet never resolved.
  it('names no asset for a received withdrawal whose delivered faucet never resolved', async () => {
    mockGetTokenMetadata.mockResolvedValue(undefined);
    setMockRow(earnWithdrawTx({ phase: 'received', outputSymbol: 'USDC' }, { amount: 999n }));
    await renderAndLoad();

    expect(rowByLabel('earnMarketLabel')?.textContent).toBe('Dummy Lending');
    // Only the side that left the market is known, and it says so.
    expect(rowByLabel('earnWithdrawn')?.textContent).toBe('10.5 USDC');
    expect(document.body.textContent?.replace('10.5 USDC', '')).not.toContain('USDC');
  });

  // The amount is already formatted by `earnWithdrawAmountFields`; the hero's 3-decimal pass would
  // round 0.0012 to 0.001, so the detail and the Activity row would disagree.
  it('shows the withdrawal amount as its helper formatted it, not re-rounded', async () => {
    setMockRow(earnWithdrawTx({ phase: 'delivering', sourceAmount: '0.001239' }));
    await renderAndLoad();

    expect(screen.getByText('0.0012 USDC')).toBeInTheDocument();
    expect(screen.queryByText('0.001 USDC')).not.toBeInTheDocument();
  });

  // Until the credit lands the hero prints the redeemed USDC, not the native asset the row's faucet names, so that USDC
  // is what the estimate prices.
  it.each(['redeeming', 'delivering', 'failed'])('prices a %s withdrawal as the USDC its hero shows', async phase => {
    setMockRow(nativeWithdrawTx({ phase, sourceAmount: '10.50' }));
    await renderAndLoad();

    expect(screen.getByText('10.5 USDC')).toBeInTheDocument();
    expect(screen.getByText(/ · historyDetailsFiatApprox_\$21\.00$/)).toBeInTheDocument();
  });

  // No quote means no estimate, not the USDC at $1 a unit. And the helper passes an amount outside the display window
  // through as written; expanding it for the estimate would write out ten million digits.
  it('estimates no fiat value without a quote, or for a withdrawal amount outside the display window', async () => {
    mockWalletStore.setState({ tokenPrices: {} });
    setMockRow(nativeWithdrawTx({ phase: 'delivering', sourceAmount: '10.50' }));
    const { rerender } = await renderAndLoad();

    expect(screen.getByText('10.5 USDC')).toBeInTheDocument();
    expect(screen.queryByText(/historyDetailsFiatApprox/)).not.toBeInTheDocument();

    act(() => mockWalletStore.setState({ tokenPrices: { USDC: { price: 2, kind: 'fixed' } } }));
    setMockRow(nativeWithdrawTx({ phase: 'delivering', sourceAmount: '9e9999999' }));
    rerender(<HistoryDetails transactionId="tx-1" />);
    await flush();

    expect(screen.getByText('9e9999999 USDC')).toBeInTheDocument();
    expect(screen.queryByText(/historyDetailsFiatApprox/)).not.toBeInTheDocument();
  });

  it('omits the approximate fiat value for nominal or stale quotes', async () => {
    mockWalletStore.setState({
      tokenPrices: { USDC: { price: 2, kind: 'nominal', observedAt: Date.now() } }
    });
    setMockRow(nativeWithdrawTx({ phase: 'delivering', sourceAmount: '10.50' }));
    const { rerender } = await renderAndLoad();
    expect(screen.queryByText(/historyDetailsFiatApprox/)).not.toBeInTheDocument();

    act(() =>
      mockWalletStore.setState({
        tokenPrices: { USDC: { price: 2, kind: 'market', observedAt: Date.now() - 10 * 60_000 - 1 } }
      })
    );
    rerender(<HistoryDetails transactionId="tx-1" />);
    await flush();
    expect(screen.queryByText(/historyDetailsFiatApprox/)).not.toBeInTheDocument();
  });

  it('keeps the cross-chain hero for a completed legacy send row with oneClickTracking', async () => {
    setMockRow({
      ...baseSendTx,
      status: 2,
      extraInputs: {
        oneClick: {
          direction: 'miden-to-evm',
          phase: 'delivered',
          depositAddress: '0xdep',
          createdAt: Date.now() - 60_000,
          updatedAt: Date.now(),
          request: {
            recipient: '0x1111111111111111111111111111111111111111',
            originAsset: 'nep141:miden',
            destinationAsset: 'nep141:eth-usdc',
            amount: '1000000'
          },
          originAsset: {
            assetId: 'nep141:miden',
            blockchain: 'miden',
            symbol: 'MID',
            decimals: 6,
            faucetId: 'faucet-1'
          },
          destinationAsset: { assetId: 'nep141:eth-usdc', blockchain: 'eth', symbol: 'USDC', decimals: 6 },
          quote: {
            quote: { amountIn: '1000000', amountOut: '990000', minAmountOut: '980000' }
          }
        }
      }
    });
    await renderAndLoad();
    expect(screen.queryByText('youSent')).not.toBeInTheDocument();
  });

  it('prices no estimate for the redeemed side while the config names no Earn collateral', async () => {
    mockEarnCollateral = null;
    setMockRow(nativeWithdrawTx({ phase: 'delivering', sourceAmount: '10.50' }));
    await renderAndLoad();

    expect(screen.getByText('10.5 USDC')).toBeInTheDocument();
    expect(screen.queryByText(/historyDetailsFiatApprox/)).not.toBeInTheDocument();
  });

  // Once credited the hero prints the native asset, which the feed does not quote whatever its faucet calls itself.
  it('prices no estimate for a received withdrawal credited in the native asset', async () => {
    mockNativeChainMetadata = { symbol: 'USDC', decimals: 6 };
    mockGetTokenMetadata.mockResolvedValue({ symbol: 'USDC', decimals: 6 }); // A USDC-named faucet off the allowlist.
    setMockRow(nativeWithdrawTx({ phase: 'received' }, { amount: 999n }));
    await renderAndLoad();

    expect(screen.getByText('999 USDC')).toBeInTheDocument();
    expect(screen.queryByText(/historyDetailsFiatApprox/)).not.toBeInTheDocument();
  });

  it('prices a received withdrawal that has no credited amount as the USDC it shows', async () => {
    setMockRow(nativeWithdrawTx({ phase: 'received', sourceAmount: '10.50' }, { amount: undefined }));
    await renderAndLoad();

    expect(screen.getByText('10.5 USDC')).toBeInTheDocument();
    expect(screen.getByText(/ · historyDetailsFiatApprox_\$21\.00$/)).toBeInTheDocument();
  });

  // Without extra inputs the hero prints the row's own native amount, so no Earn side is priced as USDC.
  it('prices no estimate for a restored withdrawal with no extra inputs', async () => {
    mockNativeChainMetadata = { symbol: 'USDC', decimals: 6 };
    mockGetTokenMetadata.mockResolvedValue({ symbol: 'USDC', decimals: 6 }); // A USDC-named faucet off the allowlist.
    setMockRow(earnWithdrawTx({}, { faucetId: 'chain-native', extraInputs: undefined, restoredFromBackup: true }));
    await renderAndLoad();

    expect(screen.getByText('1000')).toBeInTheDocument();
    expect(screen.getByText('USDC')).toBeInTheDocument();
    expect(screen.queryByText(/historyDetailsFiatApprox/)).not.toBeInTheDocument();
  });

  // A restore keeps extraInputs as the dump recorded them, so a row can lack its market id.
  it('renders a withdrawal restored without a market id, with no Market row', async () => {
    const { marketUid: _marketUid, ...extraInputs } = earnWithdrawTx({}).extraInputs as Record<string, unknown>;
    setMockRow(earnWithdrawTx({}, { extraInputs }));
    await renderAndLoad();

    expect(screen.getByText('10.5 USDC')).toBeInTheDocument();
    expect(rowByLabel('positionOwnerLabel')).toBeDefined();
    expect(rowByLabel('earnMarketLabel')).toBeUndefined();
  });

  it('shows no Market row for an empty market id', async () => {
    setMockRow(earnWithdrawTx({ marketUid: '' }));
    await renderAndLoad();

    expect(screen.getByText('10.5 USDC')).toBeInTheDocument();
    expect(rowByLabel('earnMarketLabel')).toBeUndefined();
  });

  it('offers retry on a failed withdrawal that never recorded a nonce', async () => {
    setMockRow(earnWithdrawTx({ phase: 'failed', error: 'boom', withdrawIntentNonce: undefined }));
    await renderAndLoad();

    fireEvent.click(screen.getByText('retry'));
    await flush();

    // Full resubmission, not a re-queue of a Miden row.
    expect(mockRetryEarnWithdrawReceive).toHaveBeenCalledWith('tx-1');
    expect(mockRequeueFailedTransaction).not.toHaveBeenCalled();
    // The row is reused in place, so the page reloads rather than navigating.
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('explains why a failed withdrawal with only a legacy nonce cannot be retried', async () => {
    setMockRow(earnWithdrawTx({ phase: 'failed', error: 'boom', withdrawIntentNonce: 'DEAD' }));
    await renderAndLoad();

    expect(screen.queryByText('retry')).toBeNull();
    expect(screen.queryByText('retryEarnDelivery')).toBeNull();
    expect(screen.getByText('withdrawalRecoveryUnavailable')).toBeInTheDocument();
    expect(mockRetryEarnWithdrawReceive).not.toHaveBeenCalled();
  });

  it('hides Retry and explains why a definitively unretryable Sepolia burn cannot be retried', async () => {
    setMockRow({
      id: 'tx-1',
      type: 'bridged-send',
      accountId: 'acct-A',
      status: ITransactionStatus.Failed,
      stage: 'sending',
      initiatedAt: 100,
      processingStartedAt: 110,
      preSubmitStop: true,
      submitEvidence: [{ attemptId: 'a1', capturedAt: 110, source: 'stage', preSubmitEnd: true }],
      displayIcon: 'SEND',
      extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 }
    } as never);
    mockIsRequeueableTransaction.mockReturnValue(true);
    await renderAndLoad();

    expect(screen.queryByText('retry')).toBeNull();
    expect(screen.getByTestId('withdrawal-recovery-unavailable')).toHaveTextContent('withdrawalRecoveryUnavailable');
  });

  it('replaces contradictory never-committed copy and hides withdrawalRecoveryUnavailable for a Sepolia burn with neverCommittedAt', async () => {
    setMockRow({
      id: 'tx-1',
      type: 'bridged-send',
      accountId: 'acct-A',
      status: ITransactionStatus.Failed,
      stage: 'sending',
      initiatedAt: 100,
      processingStartedAt: 110,
      neverCommittedAt: 120,
      error: TRANSACTION_NEVER_COMMITTED_ERROR,
      displayIcon: 'SEND',
      extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 }
    } as never);
    mockIsRequeueableTransaction.mockReturnValue(true);
    await renderAndLoad();

    expect(screen.queryByText('retry')).toBeNull();
    expect(screen.queryByText(TRANSACTION_NEVER_COMMITTED_ERROR)).toBeNull();
    expect(screen.getByTestId('history-failure-reason')).toHaveTextContent('Start a new withdrawal');
    expect(screen.queryByTestId('withdrawal-recovery-unavailable')).toBeNull();
  });

  it('keeps pre-submit-stopped Sepolia burns with Guardian 503 in failed state with withdrawalRecoveryUnavailable', async () => {
    setMockRow({
      id: 'tx-1',
      type: 'bridged-send',
      accountId: 'acct-A',
      status: ITransactionStatus.Failed,
      stage: 'creating-proposal',
      initiatedAt: 100,
      processingStartedAt: 110,
      preSubmitStop: true,
      error: 'GUARDIAN HTTP error 503: Service Unavailable',
      submitEvidence: [{ attemptId: 'a1', capturedAt: 110, source: 'stage', preSubmitEnd: true }],
      displayIcon: 'SEND',
      extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 }
    } as never);
    mockIsRequeueableTransaction.mockReturnValue(true);
    await renderAndLoad();

    expect(screen.queryByText('submissionUnanswered')).toBeNull();
    expect(screen.getByTestId('withdrawal-recovery-unavailable')).toHaveTextContent('withdrawalRecoveryUnavailable');
  });

  it('hides Retry and withdrawalRecoveryUnavailable for a user-cancelled Sepolia burn', async () => {
    setMockRow({
      id: 'tx-1',
      type: 'bridged-send',
      accountId: 'acct-A',
      status: ITransactionStatus.Failed,
      stage: 'queued',
      initiatedAt: 100,
      error: USER_CANCELLED_TRANSACTION_REASON,
      displayIcon: 'SEND',
      extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 }
    } as never);
    mockIsRequeueableTransaction.mockReturnValue(true);
    await renderAndLoad();

    expect(screen.queryByText('retry')).toBeNull();
    expect(screen.queryByTestId('withdrawal-recovery-unavailable')).toBeNull();
  });

  it('updates the action from source Retry to saved delivery Retry and then removes it while progressing', async () => {
    mockMaxNetworkFee = '0.3 MIDEN';
    setMockRow(earnWithdrawTx({ phase: 'failed' }));
    const { rerender } = await renderAndLoad();
    expect(screen.getByText('retry')).toBeInTheDocument();
    expect(screen.queryByText('networkFeeMax · 0.3 MIDEN')).toBeNull();

    const saved = selectEarnWithdrawPreparedExecution(preparedExecution(), {
      owner: PREPARED_OWNER,
      attemptId: 'attempt-1',
      sourceChainId: 11155111,
      destinationChainId: 999999999,
      recipientAccountId: PREPARED_RECIPIENT,
      destinationFaucetId: PREPARED_FAUCET
    });
    if (!saved) throw new Error('invalid prepared execution fixture');
    const deliveredInputs = {
      phase: 'failed',
      submissionState: 'prepared',
      withdrawIntentNonce: '22',
      preparedExecution: saved
    };
    setMockRow(earnWithdrawTx(deliveredInputs));
    rerender(<HistoryDetails transactionId="tx-1" />);
    await flush();
    expect(screen.queryByText('retry')).toBeNull();
    expect(screen.queryByText('networkFeeMax · 0.3 MIDEN')).toBeNull();
    fireEvent.click(screen.getByText('retryEarnDelivery'));
    await flush();
    expect(mockRetryEarnWithdrawReceive).toHaveBeenCalledWith('tx-1');
    expect(mockRequeueFailedTransaction).not.toHaveBeenCalled();

    setMockRow(earnWithdrawTx({ ...deliveredInputs, phase: 'redeeming' }));
    rerender(<HistoryDetails transactionId="tx-1" />);
    await flush();
    expect(screen.queryByText('retryEarnDelivery')).toBeNull();
  });

  it('offers no retry while the withdrawal is still progressing', async () => {
    setMockRow(earnWithdrawTx({ phase: 'delivering' }));
    await renderAndLoad();

    expect(screen.queryByText('retry')).toBeNull();
  });

  it('surfaces a resubmission failure inline', async () => {
    setMockRow(earnWithdrawTx({ phase: 'failed', error: 'boom' }));
    mockRetryEarnWithdrawReceive.mockRejectedValue(new Error('epoch is down'));
    await renderAndLoad();

    fireEvent.click(screen.getByText('retry'));
    await flush();

    expect(screen.getByText('epoch is down')).toBeInTheDocument();
  });

  it('reports the Earn receive retry origin for the displayed refusal', async () => {
    const { annotatePendingRetry } = jest.requireActual<typeof import('lib/telemetry/ui-producer-diagnostics')>(
      'lib/telemetry/ui-producer-diagnostics'
    );
    const failure = new Error('private receive retry failure');
    annotatePendingRetry(failure, 'verdict_busy');
    setMockRow(earnWithdrawTx({ phase: 'failed', error: 'boom' }));
    mockRetryEarnWithdrawReceive.mockRejectedValueOnce(failure);
    await renderAndLoad();
    fireEvent.click(screen.getByText('retry'));
    await flush();
    expect(screen.getByText('private receive retry failure')).toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(mockReportUserVisibleError).toHaveBeenCalledWith('raw_history_retry_failed', 'inline', {
      kind: 'history_retry',
      retryNoticeOrigin: 'history_earn_receive',
      pendingRetryReason: 'verdict_busy'
    });
    expect(mockRetryEarnWithdrawReceive).toHaveBeenCalledWith('tx-1');
    expect(mockRequeueFailedTransaction).not.toHaveBeenCalled();
  });

  it('renders the full withdraw detail card once the intent, settlement tx and note are known', async () => {
    setMockRow(
      earnWithdrawTx(
        {
          phase: 'delivering',
          withdrawIntentNonce: 'NONCE-1',
          evmTxHash: '0xfeed',
          midenNoteId: 'note-delivered'
        },
        { transactionId: undefined }
      )
    );
    await renderAndLoad();

    // Market shows only the protocol segment of the `PROTOCOL:chainId:token` uid.
    expect(rowByLabel('earnMarketLabel')?.textContent).toBe('Dummy Lending');
    expect(rowByLabel('positionOwnerLabel')?.textContent).toContain('0x1111111111111111111111111111111111111111');
    expect(rowByLabel('redeemIntentLabel')?.textContent).toContain('NONCE-1');
    expect(rowByLabel('txIdLabel')?.querySelector('a')).toHaveAttribute(
      'href',
      'https://sepolia.etherscan.io/tx/0xfeed'
    );
    expect(rowByLabel('note')?.textContent).toContain('note-delivered');
  });

  it('links the owner and the settlement tx of a withdrawal to the explorer of its market chain', async () => {
    setMockRow(
      earnWithdrawTx(
        {
          phase: 'delivering',
          marketUid: 'AAVE_V3:42161:0xaf88d065e77c8cc2239327c5edb3a432268e5831',
          evmTxHash: '0xfeed'
        },
        { transactionId: undefined }
      )
    );
    await renderAndLoad();

    expect(rowByLabel('positionOwnerLabel')?.querySelector('a')).toHaveAttribute(
      'href',
      'https://arbiscan.io/address/0x1111111111111111111111111111111111111111'
    );
    expect(rowByLabel('txIdLabel')?.querySelector('a')).toHaveAttribute('href', 'https://arbiscan.io/tx/0xfeed');
  });

  it('shows the owner and the settlement tx of a withdrawal on an unknown chain without a link', async () => {
    setMockRow(
      earnWithdrawTx(
        { phase: 'delivering', marketUid: 'AAVE_V3:999999:0xunderlying', evmTxHash: '0xfeed' },
        { transactionId: undefined }
      )
    );
    await renderAndLoad();

    expect(rowByLabel('positionOwnerLabel')?.querySelector('a')).not.toHaveAttribute('href');
    expect(rowByLabel('txIdLabel')?.textContent).toContain('0xfeed');
    expect(rowByLabel('txIdLabel')?.querySelector('a')).not.toHaveAttribute('href');
  });

  // The market redeems before the money reaches Miden: only a received one reads as withdrawn.
  it.each([
    ['earnWithdrawing', 'redeeming'],
    ['earnWithdrawing', 'delivering'],
    ['youWithdrew', 'received'],
    ['earnWithdrawalLabel', 'failed']
  ])('says %s over the amount of a %s withdrawal', async (eyebrow, phase) => {
    setMockRow(earnWithdrawTx({ phase }, { amount: 999n }));
    await renderAndLoad();

    expect(screen.getByText(eyebrow)).toBeInTheDocument();
    expect(screen.getByText(/^earnFromMarket/)).toBeInTheDocument();
    expect(rowByLabel('status')?.querySelector('[data-testid="history-status-pill"]')).toBeInTheDocument();
    // In flight the hero already shows the side that left the market.
    expect(rowByLabel('earnWithdrawn') !== undefined).toBe(phase === 'received');
  });

  it('leads with the status page rows, keeps a failure in view and folds the technical ones', async () => {
    setMockRow(
      earnWithdrawTx(
        { phase: 'failed', error: 'boom', withdrawIntentNonce: 'NONCE-1', evmTxHash: '0xfeed' },
        { transactionId: undefined, fee: undefined }
      )
    );
    await renderAndLoad();

    const fold = screen.getByTestId('detail-disclosure');
    const rows = Array.from(document.querySelectorAll('[data-testid="detail-row"]'));
    const labels = (items: Element[]) => items.map(row => row.getAttribute('data-label'));
    expect(labels(rows.filter(row => !fold.contains(row)))).toEqual([
      'status',
      'error',
      'date',
      'earnMarketLabel',
      'route',
      'txIdLabel'
    ]);
    expect(rowByLabel('error')?.textContent).toBe('boom');
    expect(rowByLabel('route')?.textContent).toBe('Sepolia → Miden');
    expect(labels(rows.filter(row => fold.contains(row)))).toEqual(
      expect.arrayContaining(['faucetId', 'positionOwnerLabel', 'redeemIntentLabel', 'note'])
    );
  });

  it('falls back to the raw market uid when it has no protocol segment', async () => {
    setMockRow(earnWithdrawTx({ phase: 'redeeming', marketUid: ':11155111:0xabc' }));
    await renderAndLoad();

    expect(rowByLabel('earnMarketLabel')?.textContent).toBe(':11155111:0xabc');
  });

  it('shows the note row as pending until the bridged note lands', async () => {
    setMockRow(earnWithdrawTx({ phase: 'redeeming' }));
    await renderAndLoad();

    expect(rowByLabel('note')?.textContent).toBe('pending');
    expect(rowByLabel('redeemIntentLabel')).toBeUndefined();
  });

  // The initiating context's poller dies with its popup, so an in-flight detail
  // page restarts one - exactly once per nonce - and reloads the row on a timer.
});

// Smart Deposit detail: the row goes database-Completed as soon as the Miden
// collateral note lands, so the pill and the poller both track the separate,
// solver-fulfilled lending leg (`extraInputs.epochStatus`) instead.
describe('HistoryDetails earn-deposit', () => {
  beforeEach(() => {
    // These deposits were made in the collateral the config names.
    mockEarnCollateral = { faucetId: 'faucet-1', symbol: 'USDC', decimals: 6 };
  });

  const earnDepositTx = (extraInputs: Record<string, unknown> = {}, overrides: Tx = {}): Tx => ({
    ...baseSendTx,
    id: 'tx-1',
    type: 'earn-deposit',
    faucetId: 'faucet-1',
    displayMessage: 'Depositing',
    displayIcon: 'DEFAULT',
    status: STATUS_COMPLETED,
    extraInputs: {
      evmRecipient: '0x2222222222222222222222222222222222222222',
      marketUid: 'DUMMY_LENDING:11155111:0xunderlying',
      sourceFaucetId: 'faucet-1',
      ...extraInputs
    },
    ...overrides
  });

  it('renders the deposit detail card with the intent nonce and Sepolia settlement tx', async () => {
    setMockRow(
      earnDepositTx(
        { intentNonce: 'DEP-1', evmTxHash: '0xbeef', epochStatus: 'confirmed' },
        { transactionId: undefined }
      )
    );
    await renderAndLoad();

    expect(rowByLabel('earnMarketLabel')?.textContent).toBe('Dummy Lending');
    expect(rowByLabel('positionOwnerLabel')?.querySelector('a')).toHaveAttribute(
      'href',
      'https://sepolia.etherscan.io/address/0x2222222222222222222222222222222222222222'
    );
    expect(rowByLabel('depositIntentLabel')?.textContent).toContain('DEP-1');
    expect(rowByLabel('earnDepositTransaction')?.querySelector('a')).toHaveAttribute(
      'href',
      'https://sepolia.etherscan.io/tx/0xbeef'
    );
  });

  it.each([
    ['while depositing', 'Depositing', 1],
    ['once deposited', 'Deposited to lending', STATUS_COMPLETED],
    ['after a failure', 'Failed', 3]
  ])('points From/To outward %s', async (_label, displayMessage, status) => {
    // The collateral leaves the user's account (`accountId`) for the Epoch
    // allocator (`secondaryAccountId` = sendParams.recipientId). None of the
    // deposit's display messages is ever 'Sent', so a direction rule keyed on
    // `txType === 'send' || message === 'Sent'` rendered this exactly backwards.
    setMockRow(earnDepositTx({}, { displayMessage, status }));
    await renderAndLoad();

    expect(rowByLabel('from')!.querySelector('[data-testid="address-chip"]')).toHaveAttribute('data-address', 'acct-A');
    expect(rowByLabel('to')!.querySelector('[data-testid="address-chip"]')).toHaveAttribute('data-address', 'acct-B');
  });

  it('keeps the chain symbol on the badge for a deposit of the bridge faucet', async () => {
    mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
    mockEarnCollateral = { faucetId: MIDEN_USDC_FAUCET, symbol: 'USDC', decimals: 6 };
    mockGetTokenMetadata.mockResolvedValue({ symbol: 'USDC', decimals: 6 });
    setMockRow(earnDepositTx({ sourceFaucetId: MIDEN_USDC_FAUCET }, { faucetId: MIDEN_USDC_FAUCET }));
    await renderAndLoad();

    expect(screen.getByText('1000 USDC')).toBeInTheDocument();
    expect(screen.queryByText('1000 Test Epoch USDC')).toBeNull();
  });

  it('falls back to the raw market uid when it has no protocol segment', async () => {
    setMockRow(earnDepositTx({ marketUid: ':11155111:0xabc' }));
    await renderAndLoad();

    expect(rowByLabel('earnMarketLabel')?.textContent).toBe(':11155111:0xabc');
  });

  // A restore keeps extraInputs as the dump recorded them, so a row can lack its market id.
  it('renders a deposit restored without a market id, with no Market row', async () => {
    const { marketUid: _marketUid, ...extraInputs } = earnDepositTx().extraInputs as Record<string, unknown>;
    setMockRow(earnDepositTx({}, { extraInputs }));
    await renderAndLoad();

    expect(screen.getByText(/^1000 \S+$/)).toBeInTheDocument();
    expect(rowByLabel('positionOwnerLabel')).toBeDefined();
    expect(rowByLabel('earnMarketLabel')).toBeUndefined();
  });

  it('shows no Market row for an empty market id', async () => {
    setMockRow(earnDepositTx({ marketUid: '' }));
    await renderAndLoad();

    expect(screen.getByText(/^1000 \S+$/)).toBeInTheDocument();
    expect(rowByLabel('earnMarketLabel')).toBeUndefined();
  });

  // The EVM links go to the explorer of the market's own chain, which the market uid names.
  it.each([
    ['Base', 8453, 'https://basescan.org'],
    ['Arbitrum', 42161, 'https://arbiscan.io'],
    ['Ethereum', 1, 'https://etherscan.io'],
    ['Base Sepolia', 84532, 'https://sepolia.basescan.org']
  ])('links the owner and the tx of a deposit on %s to that chain explorer', async (_name, chainId, explorer) => {
    setMockRow(
      earnDepositTx(
        {
          evmRecipient: '0x9d981c9e8fa515d7fde5a58b9bf4e8c6cacacb16',
          marketUid: `MORPHO_BLUE_D7520AD198B497B6EB75BC690268F4597630DBC12E305E9D4105843BAB36E41D:${chainId}:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`,
          evmTxHash: '0xe54c3744e9b319b21c9f3db739a29d07a547a76388a0f4fc23ff15dedb8b8428',
          epochStatus: 'confirmed'
        },
        { transactionId: undefined }
      )
    );
    await renderAndLoad();

    expect(rowByLabel('positionOwnerLabel')?.querySelector('a')).toHaveAttribute(
      'href',
      `${explorer}/address/0x9d981c9e8fa515d7fde5a58b9bf4e8c6cacacb16`
    );
    expect(rowByLabel('earnDepositTransaction')?.querySelector('a')).toHaveAttribute(
      'href',
      `${explorer}/tx/0xe54c3744e9b319b21c9f3db739a29d07a547a76388a0f4fc23ff15dedb8b8428`
    );
  });

  it.each([
    ['an empty market id', ''],
    ['no market id', undefined]
  ])('keeps the default chain explorer for a deposit with %s', async (_label, marketUid) => {
    const extraInputs = {
      evmRecipient: '0x2222222222222222222222222222222222222222',
      sourceFaucetId: 'faucet-1',
      evmTxHash: '0xbeef'
    };
    setMockRow(
      earnDepositTx(
        {},
        { transactionId: undefined, extraInputs: marketUid === undefined ? extraInputs : { ...extraInputs, marketUid } }
      )
    );
    await renderAndLoad();

    expect(rowByLabel('positionOwnerLabel')?.querySelector('a')).toHaveAttribute(
      'href',
      'https://sepolia.etherscan.io/address/0x2222222222222222222222222222222222222222'
    );
    expect(rowByLabel('earnDepositTransaction')?.querySelector('a')).toHaveAttribute(
      'href',
      'https://sepolia.etherscan.io/tx/0xbeef'
    );
  });

  // A chain the registry does not know, or knows no explorer for, never falls back to another chain's explorer.
  it.each([
    ['a chain the registry does not know', 'MORPHO_BLUE_X:999999:0xunderlying'],
    ['a chain with no explorer', `MORPHO_BLUE_X:${NO_EXPLORER_CHAIN.id}:0xunderlying`],
    ['no chain id', 'MORPHO_BLUE_X:base:0xunderlying']
  ])('shows the owner and the tx without a link for %s', async (_label, marketUid) => {
    setMockRow(earnDepositTx({ marketUid, evmTxHash: '0xbeef' }, { transactionId: undefined }));
    await renderAndLoad();

    expect(rowByLabel('positionOwnerLabel')?.textContent).toContain('0x2222222222222222222222222222222222222222');
    expect(rowByLabel('positionOwnerLabel')?.querySelector('a')).not.toHaveAttribute('href');
    expect(rowByLabel('earnDepositTransaction')?.textContent).toContain('0xbeef');
    expect(rowByLabel('earnDepositTransaction')?.querySelector('a')).not.toHaveAttribute('href');
  });

  // The Review shows the amount exactly as typed; the page's 3-decimal pass would cut 10.6555 to 10.655.
  describe('the amount typed', () => {
    beforeEach(() => {
      const { formatBigInt } = jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers');
      jest.mocked(formatAmount).mockImplementation((amount, decimals) => formatBigInt(amount, decimals));
      mockGetTokenMetadata.mockResolvedValue({ symbol: 'USDC', decimals: 6 });
    });

    it('reads as typed in the hero', async () => {
      setMockRow(earnDepositTx({}, { amount: 10_655_500n }));
      await renderAndLoad();

      expect(screen.getByText('10.6555 USDC')).toBeInTheDocument();
      expect(screen.queryByText('10.655 USDC')).toBeNull();
    });

    it('reads as typed when the market has no name', async () => {
      setMockRow(earnDepositTx({ marketUid: ':11155111:0xabc' }, { amount: 10_655_500n }));
      await renderAndLoad();

      expect(screen.getByText('10.6555 USDC')).toBeInTheDocument();
      expect(screen.queryByText('10.655 USDC')).toBeNull();
    });
  });

  it('omits the intent and settlement rows before the lending leg reports them', async () => {
    setMockRow(earnDepositTx({}, { transactionId: undefined }));
    await renderAndLoad();

    expect(rowByLabel('depositIntentLabel')).toBeUndefined();
    expect(rowByLabel('earnDepositTransaction')).toBeUndefined();
  });

  // The generic StatusPill would read "Completed" the moment the Miden note
  // lands, which is misleading while the lending leg is still unsettled.
  it.each([
    ['pending', undefined],
    ['pending', 'pending'],
    ['confirmed', 'confirmed'],
    ['failed', 'failed']
  ])('shows the lending-leg pill as %s', async (label, epochStatus) => {
    setMockRow(earnDepositTx(epochStatus ? { epochStatus } : {}));
    await renderAndLoad();

    expect(screen.queryByTestId('status-pill')).toBeNull();
    expect(document.body.textContent).toContain(label);
  });

  // The Miden transaction completes before the market takes the deposit: only a confirmed leg earns.
  it.each([
    ['youreEarningOn', { epochStatus: 'confirmed' }, STATUS_COMPLETED],
    ['youDeposited', { epochStatus: 'pending' }, STATUS_COMPLETED],
    ['youDeposited', {}, STATUS_COMPLETED],
    ['guardianHistoryEarnDeposit', { epochStatus: 'failed' }, STATUS_COMPLETED],
    ['guardianHistoryEarnDeposit', {}, 1],
    ['guardianHistoryEarnDeposit', {}, 3]
  ])('says %s over the amount for %j at status %s', async (eyebrow, extraInputs, status) => {
    setMockRow(earnDepositTx(extraInputs, { status }));
    await renderAndLoad();

    expect(screen.getByText(eyebrow)).toBeInTheDocument();
    expect(screen.getByText(/^1000 \S+$/)).toBeInTheDocument();
    expect(screen.getByText(/^earnInMarket/)).toBeInTheDocument();
  });

  it('leads with the receipt rows and folds the technical ones and the notes', async () => {
    setMockRow(
      earnDepositTx(
        { intentNonce: 'DEP-1', evmTxHash: '0xbeef', epochStatus: 'confirmed' },
        { outputNoteIds: ['note-1'] }
      )
    );
    await renderAndLoad();

    const fold = screen.getByTestId('detail-disclosure');
    const labels = (rows: Element[]) => rows.map(row => row.getAttribute('data-label'));
    const rows = Array.from(document.querySelectorAll('[data-testid="detail-row"]'));
    const shown = labels(rows.filter(row => !fold.contains(row)));
    expect(shown.slice(0, 3)).toEqual(['status', 'date', 'earnMarketLabel']);
    expect(shown).toContain('txIdLabel');
    expect(labels(rows.filter(row => fold.contains(row)))).toEqual([
      'from',
      'to',
      'faucetId',
      'positionOwnerLabel',
      'depositIntentLabel',
      'earnDepositTransaction',
      'created'
    ]);
    expect(rowByLabel('status')?.querySelector('[data-testid="history-status-pill"]')).toHaveTextContent('confirmed');
  });

  it('draws the lending leg as the live md StatusBadge in the detail header', async () => {
    setMockRow(earnDepositTx({ epochStatus: 'failed' }));
    await renderAndLoad();

    const badge = screen.getByTestId('history-status-pill');
    expect(badge).toHaveTextContent('failed');
    expect(badge).toHaveAttribute('role', 'status');
    expect(badge).toHaveClass('h-6', 'bg-negative-tint', 'text-negative-tint-ink');
  });

  it('falls back to the Miden status pill until the collateral note lands', async () => {
    // Status 1 === GeneratingTransaction: the deposit hasn't reached Miden yet.
    setMockRow(earnDepositTx({ epochStatus: 'pending' }, { status: 1 }));
    await renderAndLoad();

    expect(screen.getByTestId('status-pill')).toHaveAttribute('data-status', '1');
  });
});

describe('HistoryDetails Miden Name', () => {
  const registerNameTx = (extraInputs: Tx = {}, overrides: Tx = {}): Tx => ({
    ...baseSendTx,
    type: 'register-name',
    secondaryAccountId: 'mtst1registry',
    amount: 20_000_000n,
    displayMessage: 'Name requested',
    extraInputs: {
      label: 'alice',
      network: 'testnet',
      registrationNoteId: '0xregnote',
      phase: 'submitted',
      ...extraInputs
    },
    ...overrides
  });

  it('reads a registration as outbound: From this account, To the registry', async () => {
    setMockRow(registerNameTx());
    await renderAndLoad();

    const from = rowByLabel('from');
    const to = rowByLabel('to');
    expect(from?.querySelector('a')).toHaveAttribute('href', 'https://custom-explorer.test/account/acct-A');
    expect(to?.querySelector('a')).toHaveAttribute('href', 'https://custom-explorer.test/account/mtst1registry');
  });

  it('lists the name, registry, registration note and phase', async () => {
    setMockRow(registerNameTx());
    await renderAndLoad();

    const section = Array.from(document.querySelectorAll('[data-testid="detail-section"]')).find(
      el => el.getAttribute('data-title') === 'midenName'
    );
    expect(section).toBeDefined();
    expect(screen.getByTestId('history-miden-name')).toHaveTextContent('alice.miden');
    expect(rowByLabel('midenNameReceiptRegistry')?.querySelector('a')).toHaveAttribute(
      'href',
      'https://custom-explorer.test/account/mtst1registry'
    );
    expect(rowByLabel('midenNameReceiptNoteId')).toHaveTextContent('0xregnote');
    // `submitted` is not terminal, so the UI state is "claiming".
    expect(screen.getByTestId('history-miden-name-phase')).toHaveTextContent('midenNameStateClaiming');
  });

  it('shows Owned once the name is in the account', async () => {
    setMockRow(registerNameTx({ phase: 'owned' }));
    await renderAndLoad();

    expect(screen.getByTestId('history-miden-name-phase')).toHaveTextContent('midenNameStateOwned');
  });

  it('keeps the reconciled NFA receipt accessible from register-name', async () => {
    setMockRow(registerNameTx({ claimTxId: 'claim-1' }));
    await renderAndLoad();
    expect(rowByLabel('midenNameReceiptTransaction')?.querySelector('a')).toHaveAttribute(
      'href',
      '/history-details/claim-1'
    );
  });

  it('shows Failed for a failed row whose stored phase is not terminal yet', async () => {
    setMockRow(registerNameTx({ phase: 'requested' }, { status: 3 }));
    await renderAndLoad();

    expect(screen.getByTestId('history-miden-name-phase')).toHaveTextContent('midenNameStateFailed');
  });

  // The claim of a name moves only a non-fungible asset: the row has no
  // faucet and no amount, and the page must not invent one.
  it('renders a name claim with no amount as the name, without NaN, undefined or +0', async () => {
    setMockRow({
      ...baseSendTx,
      type: 'consume',
      faucetId: undefined,
      amount: undefined,
      assetTotals: [],
      displayMessage: 'Name received',
      displayIcon: 'RECEIVE',
      secondaryAccountId: 'mtst1registry',
      outputNoteIds: [],
      noteIds: ['0xdelivery'],
      extraInputs: { midenNameClaim: { label: 'alice', registerTxId: 'reg-1' } }
    });
    await renderAndLoad();

    expect(screen.getByText('alice.miden')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/NaN|undefined|\+0/);
    // A claim is not a registration: no registration section.
    expect(screen.queryByTestId('history-miden-name')).toBeNull();
  });
});

describe('HistoryDetails swap order actions', () => {
  const OPEN_ORDER_EXPIRY = Math.floor(Date.now() / 1000) + 600;

  const openSwapTx = (extra: Record<string, unknown> = {}): Tx => ({
    ...baseSendTx,
    type: 'swap',
    amount: undefined,
    faucetId: 'faucet-1',
    outputNoteIds: undefined,
    transactionId: undefined,
    extraInputs: {
      orderId: 42n,
      requestedFaucetId: 'req-faucet',
      requestedAmount: 1000n,
      expiresAt: OPEN_ORDER_EXPIRY,
      ...extra
    }
  });

  const openOrder = async (extra: Record<string, unknown> = {}) => {
    mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
    seedTracking({
      orderId: '42',
      state: 'active',
      currentDepth: 0,
      remainingOffered: 1000n,
      remainingRequested: 1000n
    });
    setMockRow(openSwapTx(extra));
    await renderAndLoad();
  };

  it('confirms before taking a live order back, then brings its expiry forward', async () => {
    await openOrder();

    fireEvent.click(screen.getByTestId('swap-cancel-order-button'));
    await flush();

    // Destructive and irreversible from here, so it goes through the app's
    // confirmation sheet rather than acting on the tap.
    expect(mockConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ destructive: true, confirmLabel: 'swapCancelOrder' })
    );
    expect(mockCancelSwapOrder).toHaveBeenCalledWith('tx-1');
  });

  it('shows a stuck payout claim from the live read, and drops it once the read clears (#1644, F-006)', async () => {
    mockPaybackState = { stuck: true, failedClaimId: 'claim-9', reason: 'guardian' };
    await openOrder();
    expect(screen.getByTestId('swap-payback-stuck')).toHaveTextContent('swapPaybackStuckGuardian');
    expect(screen.getByTestId('swap-retry-payback-button')).toBeInTheDocument();
  });

  // The claim is another row, so nothing on this page can turn its Retry off ahead of time.
  it('keeps the refusal for a payout claim the Guardian holds, in the wallet`s language (#2060)', async () => {
    mockPaybackState = { stuck: true, failedClaimId: 'claim-9', reason: 'guardian' };
    mockGetPaybackClaimState.mockResolvedValue({ stuck: true, failedClaimId: 'claim-9', reason: 'guardian' });
    mockRequeueFailedTransaction.mockRejectedValueOnce(new GuardianHoldRetryError(Math.floor(Date.now() / 1000) + 60));
    await openOrder();

    fireEvent.click(screen.getByTestId('swap-retry-payback-button'));
    await flush();

    expect(screen.getByTestId('swap-retry-payback-button')).toBeEnabled();
    expect(screen.getByTestId('swap-retry-payback-error')).toHaveTextContent('guardianHoldRetryRefused');
  });

  it('shows no stuck payout claim while the live read says none', async () => {
    mockPaybackState = { stuck: false };
    await openOrder();
    expect(screen.queryByTestId('swap-payback-stuck')).not.toBeInTheDocument();
  });

  it('does nothing at all when the confirmation is declined', async () => {
    mockConfirm.mockResolvedValue(false);
    await openOrder();

    fireEvent.click(screen.getByTestId('swap-cancel-order-button'));
    await flush();

    expect(mockCancelSwapOrder).not.toHaveBeenCalled();
    expect(screen.getByTestId('swap-cancel-order-button')).toBeInTheDocument();
  });

  it('surfaces a refused cancel as a notice on the card', async () => {
    mockCancelSwapOrder.mockRejectedValue(new Error('settles manually'));
    await openOrder();

    fireEvent.click(screen.getByTestId('swap-cancel-order-button'));
    await flush();

    expect(screen.getByTestId('swap-cancel-order-error')).toHaveTextContent('settles manually');
  });

  it('offers the cancel beside the claim route on an order with Auto accept off (#2635)', async () => {
    await openOrder({ autoConsume: false });

    expect(screen.getByTestId('swap-cancel-order-button')).toBeInTheDocument();
    expect(screen.getByText('swapOpenPendingNotes')).toBeInTheDocument();
  });

  it('offers no cancel once the order is no longer open', async () => {
    mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
    seedTracking({
      orderId: '42',
      state: 'filled',
      currentDepth: 2,
      remainingOffered: 0n,
      remainingRequested: 0n
    });
    setMockRow(openSwapTx());
    await renderAndLoad();

    expect(screen.queryByTestId('swap-cancel-order-button')).not.toBeInTheDocument();
  });

  // The Activity list reads the settlement stamp (`swapSettlementOf`), not the clock, so the receipt does too: until
  // the tick stamps the expiry, one order must not read Pending there and Returning funds here.
  it('reads a lapsed order the settlement tick has not stamped as pending, with no button and no reclaim notice', async () => {
    await openOrder({ expiresAt: Math.floor(Date.now() / 1000) - 5 });

    expect(screen.getByTestId('swap-order-status')).toHaveTextContent('orderStatusActive');
    expect(screen.getByText('swapMatchingDex')).toBeInTheDocument();
    expect(screen.queryByTestId('swap-cancel-order-pending')).not.toBeInTheDocument();
    expect(screen.queryByTestId('swap-cancel-order-button')).not.toBeInTheDocument();
  });

  it('shows the reclaim notice, and no button, once the tick has stamped the expiry', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    await openOrder({ expiresAt: nowSeconds - 5, expiryTriggeredAt: nowSeconds - 2 });

    expect(screen.getByTestId('swap-order-status')).toHaveTextContent('swapReclaiming');
    expect(screen.queryByText('swapMatchingDex')).not.toBeInTheDocument();
    expect(screen.getByTestId('swap-cancel-order-pending')).toBeInTheDocument();
    expect(screen.queryByTestId('swap-cancel-order-button')).not.toBeInTheDocument();
  });

  it('keeps the returning status on a restored order without offering a reclaim action', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
    setMockRow({
      ...openSwapTx({ expiresAt: nowSeconds - 5, expiryTriggeredAt: nowSeconds - 2 }),
      restoredFromBackup: true
    });
    await renderAndLoad();

    expect(screen.queryByTestId('swap-cancel-order-button')).not.toBeInTheDocument();
  });

  // A row is Queued OR its order is open, never both: an order only exists once
  // the place-order transaction completed. So the page's own Cancel and the
  // card's Cancel swap can never appear together, in either direction.
  it('draws no queued-transaction Cancel beside an open order', async () => {
    await openOrder();

    expect(screen.getByTestId('swap-cancel-order-button')).toBeInTheDocument();
    expect(screen.queryByTestId('history-cancel-button')).not.toBeInTheDocument();
  });

  it('draws no order cancel on a swap that has not been submitted yet', async () => {
    mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
    setMockRow({ ...openSwapTx(), status: 0, displayMessage: 'Swapping' });
    await renderAndLoad();

    expect(screen.getByTestId('history-cancel-button')).toBeInTheDocument();
    expect(screen.queryByTestId('swap-cancel-order-button')).not.toBeInTheDocument();
  });

  it('offers Retry on a failed swap, and re-queues it through the shared handler', async () => {
    mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
    setMockRow({ ...openSwapTx(), status: 3, error: 'prover unavailable' });
    await renderAndLoad();

    // A swap is a re-queueable type: its request is replayed byte-identically,
    // and whether THIS failure is safe to replay is decided by
    // `requeueFailedTransaction` at press time, not guessed at here.
    fireEvent.click(screen.getByTestId('history-retry-button'));
    await flush();

    expect(mockRequeueFailedTransaction).toHaveBeenCalledWith('tx-1', {});
    expect(mockNavigate).toHaveBeenCalledWith('/generating-transaction/tx-1');
  });

  it('offers no Retry on a swap the user cancelled themselves', async () => {
    mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
    setMockRow({ ...openSwapTx(), status: 3, error: USER_CANCELLED_TRANSACTION_REASON });
    await renderAndLoad();

    expect(screen.queryByTestId('history-retry-button')).not.toBeInTheDocument();
  });

  it('surfaces an unverifiable-retry refusal and the acknowledged retry beneath it', async () => {
    mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
    mockRequeueFailedTransaction.mockRejectedValueOnce(new Error('may already have landed'));
    mockAcknowledgementOf.mockReturnValue({ attemptId: 'a1' });
    setMockRow({ ...openSwapTx(), status: 3, error: 'aborted' });
    await renderAndLoad();

    fireEvent.click(screen.getByTestId('history-retry-button'));
    await flush();

    expect(screen.getByTestId('history-retry-error')).toHaveTextContent('may already have landed');

    mockRequeueFailedTransaction.mockResolvedValue(undefined);
    fireEvent.click(screen.getByTestId('history-retry-anyway-button'));
    await flush();

    expect(mockRequeueFailedTransaction).toHaveBeenLastCalledWith('tx-1', { acknowledged: { attemptId: 'a1' } });
  });
});

describe('HistoryDetails Guardian-recovered swap order', () => {
  // Recovery records Auto accept off and no expiry, and this device's SDK never tracked the order: the node's answer
  // about its order note is the lineage, and Cancel swap is how its funds come back (#1487).
  const recoveredOrderTx = (extra: Record<string, unknown> = {}): Tx => ({
    ...baseSendTx,
    id: 'tx-1',
    type: 'swap',
    amount: 70n,
    faucetId: 'faucet-1',
    outputNoteIds: ['order-note'],
    transactionId: undefined,
    displayMessage: undefined,
    restoredFromBackup: true,
    recovered: true,
    recovery: {
      version: 5,
      network: 'testnet',
      operators: [],
      nonce: 2,
      inputNotes: [],
      outputNotes: [
        {
          id: 'order-note',
          assets: [],
          visibility: 'public',
          swap: { orderId: '42', requestedAsset: { faucetId: 'req-faucet', amount: '1000' } }
        }
      ],
      completeness: 'decoded',
      reclaimed: false
    },
    extraInputs: {
      orderId: '42',
      requestedFaucetId: 'req-faucet',
      requestedAmount: 1000n,
      autoConsume: false,
      ...extra
    }
  });

  const openOnNode = () =>
    seedTracking({ orderId: '42', state: 'active', currentDepth: 0, remainingOffered: 70n, remainingRequested: 1000n });

  beforeEach(() => {
    mockGetSwapTokenByFaucetId.mockReturnValue({ symbol: 'ETH', decimals: 8 });
  });

  it('reads an order the node shows open as Pending, with nothing filled and Cancel swap on offer', async () => {
    openOnNode();
    setMockRow(recoveredOrderTx());
    await renderAndLoad();

    expect(screen.getByTestId('swap-order-status')).toHaveTextContent('orderStatusActive');
    expect(screen.getByTestId('swap-order-amount-filled')).toHaveTextContent('swapAmountProgress_0_0.00001_ ETH');
    expect(screen.getByTestId('swap-cancel-order-button')).toBeInTheDocument();
    expect(screen.queryByText('swapOpenPendingNotes')).not.toBeInTheDocument();
  });

  // A partial fill moved what is left on offer to a remainder; the node's answer is its lineage (#1487).
  it('reads a partly filled recovered order as Pending and partially filled, with Cancel swap on offer', async () => {
    seedTracking({ orderId: '42', state: 'active', currentDepth: 1, remainingOffered: 28n, remainingRequested: 400n });
    setMockRow(recoveredOrderTx({ recoveredTip: { noteId: 'remainder-1', depth: 1, remainingOffered: 28n } }));
    await renderAndLoad();

    expect(screen.getByTestId('swap-order-status')).toHaveTextContent('orderStatusPartiallyFilled');
    expect(screen.getByTestId('swap-order-amount-filled')).toHaveTextContent(
      'swapAmountProgress_0.000006_0.00001_ ETH'
    );
    expect(screen.getByTestId('swap-cancel-order-button')).toBeInTheDocument();
  });

  it('returns it through the confirmation sheet and the shared cancel', async () => {
    openOnNode();
    setMockRow(recoveredOrderTx());
    await renderAndLoad();

    fireEvent.click(screen.getByTestId('swap-cancel-order-button'));
    await flush();

    expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ destructive: true }));
    expect(mockCancelSwapOrder).toHaveBeenCalledWith('tx-1');
  });

  it('shows the order as loading, with no button, until the node has answered', async () => {
    setMockRow(recoveredOrderTx());
    await renderAndLoad();

    expect(screen.getByTestId('swap-order-status')).toHaveTextContent('loading');
    expect(screen.queryByTestId('swap-cancel-order-button')).not.toBeInTheDocument();
  });

  it('reads Returning funds once its Cancel is stamped', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    openOnNode();
    setMockRow(recoveredOrderTx({ expiresAt: nowSeconds - 2, expiryTriggeredAt: nowSeconds - 2 }));
    await renderAndLoad();

    expect(screen.getByTestId('swap-cancel-order-pending')).toBeInTheDocument();
    expect(screen.queryByTestId('swap-cancel-order-button')).not.toBeInTheDocument();
  });

  it('offers nothing once the node showed the order note spent', async () => {
    setMockRow(recoveredOrderTx({ orderNoteSpentAt: 1_700_000_100 }));
    await renderAndLoad();

    expect(screen.getByTestId('swap-order-status')).toHaveTextContent('trackingUnavailable');
    expect(screen.queryByTestId('swap-cancel-order-button')).not.toBeInTheDocument();
  });

  // The refused-Cancel check or another realm can close it while the store still holds the poll's last open entry.
  it('reads no stale open entry once its lineage closed it', async () => {
    openOnNode();
    setMockRow(recoveredOrderTx({ orderNoteSpentAt: 1_700_000_100, lineageClosedAt: 1_700_000_100 }));
    await renderAndLoad();

    expect(screen.getByTestId('swap-order-status')).toHaveTextContent('trackingUnavailable');
    expect(screen.queryByTestId('swap-cancel-order-button')).not.toBeInTheDocument();
  });

  it('offers nothing once its lineage closed it settled', async () => {
    setMockRow(recoveredOrderTx({ settledAt: 1_700_000_100, lineageClosedAt: 1_700_000_100 }));
    await renderAndLoad();

    expect(screen.getByTestId('swap-order-status')).toHaveTextContent('trackingUnavailable');
    expect(screen.queryByTestId('swap-cancel-order-button')).not.toBeInTheDocument();
  });

  // The pre-fix recovery reconcile stamped an order closed from a linked payout or reclaim with no lineage read (#1487).
  it.each([
    ['settledAt', { settledAt: 1_700_000_100 }],
    ['reclaimedAt', { reclaimedAt: 1_700_000_100 }]
  ])('reads an order whose %s no lineage read recorded as open, loading until the node answers', async (_l, stamp) => {
    setMockRow(recoveredOrderTx(stamp));
    await renderAndLoad();

    expect(screen.getByTestId('swap-order-status')).toHaveTextContent('loading');
    expect(screen.queryByTestId('swap-cancel-order-button')).not.toBeInTheDocument();
  });

  it('offers Cancel swap on such an order once the node shows it open', async () => {
    openOnNode();
    setMockRow(recoveredOrderTx({ settledAt: 1_700_000_100 }));
    await renderAndLoad();

    expect(screen.getByTestId('swap-order-status')).toHaveTextContent('orderStatusActive');
    expect(screen.getByTestId('swap-cancel-order-button')).toBeInTheDocument();
  });

  // A linked payout may be a partial fill's while the remainder is still on offer: the lineage says it is open (#1487).
  it('keeps Cancel swap on a partly filled recovered order whose payout this wallet claimed', async () => {
    seedTracking({ orderId: '42', state: 'active', currentDepth: 1, remainingOffered: 28n, remainingRequested: 400n });
    setMockRow(recoveredOrderTx({ recoveredTip: { noteId: 'remainder-1', depth: 1, remainingOffered: 28n } }));
    setMockSettlementNotes({
      settled: ['payback'],
      reclaimed: [],
      settledTransactions: [
        { id: 'receive', noteIds: ['payback'], amount: 600n, faucetId: 'req-faucet', completedAt: 1_700_000_100 }
      ],
      reclaimedTransactions: []
    });
    await renderAndLoad();

    expect(screen.getByTestId('swap-order-status')).toHaveTextContent('orderStatusPartiallyFilled');
    expect(screen.getByTestId('swap-order-amount-filled')).toHaveTextContent(
      'swapAmountProgress_0.000006_0.00001_ ETH'
    );
    expect(screen.getByTestId('swap-cancel-order-button')).toBeInTheDocument();
  });
});

const mockReportUserVisibleError = jest.fn();
jest.mock('lib/telemetry/user-visible-error', () => ({
  ...jest.requireActual('lib/telemetry/user-visible-error'),
  reportUserVisibleError: (...args: unknown[]) => mockReportUserVisibleError(...args)
}));

const expectErrorAfterDwell = async (id: string, surface: string) => {
  await act(async () => {
    jest.advanceTimersByTime(999);
  });
  expect(mockReportUserVisibleError.mock.calls).toEqual([]);
  await act(async () => {
    jest.advanceTimersByTime(1);
  });
  expect(mockReportUserVisibleError.mock.calls).toEqual([[id, surface]]);
  await act(async () => {
    jest.advanceTimersByTime(1000);
  });
  expect(mockReportUserVisibleError.mock.calls).toEqual([[id, surface]]);
};

describe('user-visible history action errors', () => {
  beforeEach(() => {
    mockTelemetryCopy = true;
  });
  afterEach(() => {
    mockTelemetryCopy = false;
  });
  it.each([
    [new Error('private cancel amount 42'), 'private cancel amount 42', 'raw_history_cancel_failed'],
    ['non-error refusal', 'Visible generic action failure', 'smthWentWrong']
  ])('reports a live cancel failure with a closed producer identity, branch %#', async (failure, text, id) => {
    setMockRow({ ...baseSendTx, status: 0, completedAt: undefined });
    mockCancelTransactionById.mockRejectedValueOnce(failure);
    await renderAndLoad();
    fireEvent.click(screen.getByTestId('history-cancel-button'));
    await flush();
    expect(screen.getByText(text)).toBeInTheDocument();
    await expectErrorAfterDwell(id, 'inline');
  });

  it.each([
    [new Error('private retry amount 42'), 'private retry amount 42', 'raw_history_retry_failed'],
    ['non-error refusal', 'Visible generic action failure', 'smthWentWrong']
  ])('reports a live retry failure with a closed producer identity, branch %#', async (failure, text, id) => {
    setMockRow({ ...baseSendTx, status: 3, error: 'Stored old failure', displayMessage: 'Failed' });
    mockRequeueFailedTransaction.mockRejectedValueOnce(failure);
    await renderAndLoad();
    fireEvent.click(screen.getByTestId('history-retry-button'));
    await flush();
    expect(screen.getByTestId('history-retry-error')).toHaveTextContent(text);
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    const args =
      id === 'raw_history_retry_failed'
        ? [
            id,
            'inline',
            { kind: 'history_retry', retryNoticeOrigin: 'history_primary', pendingRetryReason: 'unexpected' }
          ]
        : [id, 'inline'];
    expect(mockReportUserVisibleError).toHaveBeenCalledWith(...args);
  });

  it('reports the primary retry reason owned by the displayed error after dwell', async () => {
    const { annotatePendingRetry } = jest.requireActual<typeof import('lib/telemetry/ui-producer-diagnostics')>(
      'lib/telemetry/ui-producer-diagnostics'
    );
    const failure = new Error('private retry amount 42');
    annotatePendingRetry(failure, 'guardian_hold');
    setMockRow({ ...baseSendTx, status: 3, error: 'Stored old failure', displayMessage: 'Failed' });
    mockRequeueFailedTransaction.mockRejectedValueOnce(failure);
    await renderAndLoad();
    fireEvent.click(screen.getByTestId('history-retry-button'));
    await flush();
    expect(screen.getByTestId('history-retry-error')).toHaveTextContent('private retry amount 42');
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(mockReportUserVisibleError).toHaveBeenCalledWith('raw_history_retry_failed', 'inline', {
      kind: 'history_retry',
      retryNoticeOrigin: 'history_primary',
      pendingRetryReason: 'guardian_hold'
    });
    expect(mockRequeueFailedTransaction).toHaveBeenCalledTimes(1);
  });

  it('does not report a retry refusal that settles after switching transaction rows', async () => {
    const { annotatePendingRetry } = jest.requireActual<typeof import('lib/telemetry/ui-producer-diagnostics')>(
      'lib/telemetry/ui-producer-diagnostics'
    );
    const failure = new Error('previous row retry refusal');
    annotatePendingRetry(failure, 'guardian_hold');
    let rejectRetry: (error: Error) => void = () => {};
    mockRequeueFailedTransaction.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectRetry = reject;
      })
    );
    setMockRow({ ...baseSendTx, status: 3, error: 'Stored old failure', displayMessage: 'Failed' });
    const view = await renderAndLoad();
    fireEvent.click(screen.getByTestId('history-retry-button'));
    await flush();
    setMockRow({ ...baseSendTx, id: 'tx-2', status: 3, error: 'Other failure', displayMessage: 'Failed' });
    view.rerender(<HistoryDetails transactionId="tx-2" />);
    await flush();
    await act(async () => {
      rejectRetry(failure);
    });
    await flush();
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(mockReportUserVisibleError).not.toHaveBeenCalled();
  });

  it('reports a live retry fee refusal with insufficientFeeAsset', async () => {
    const { ClaimFeeRefusedError } = jest.requireActual<typeof import('lib/miden/transaction/claim-fee')>(
      'lib/miden/transaction/claim-fee'
    );
    setMockRow({ ...baseSendTx, status: 3, error: 'Stored old failure', displayMessage: 'Failed' });
    mockRequeueFailedTransaction.mockRejectedValueOnce(new ClaimFeeRefusedError());
    mockFeeCopy = 'Visible retry fee refusal';
    await renderAndLoad();
    fireEvent.click(screen.getByTestId('history-retry-button'));
    await flush();
    expect(screen.getByTestId('history-retry-error')).toHaveTextContent('Visible retry fee refusal');
    await expectErrorAfterDwell('insufficientFeeAsset', 'inline');
  });

  it.each([
    [new Error('private derivation failed'), 'private derivation failed', 'raw_history_details_load_failed'],
    ['non-error refusal', 'Visible detail load failure', 'historyDetailsLoadError']
  ])('reports a live detail-load failure with a closed producer identity, branch %#', async (failure, text, id) => {
    setMockRow({ ...baseSendTx });
    mockGetTokenMetadata.mockRejectedValueOnce(failure);
    await renderAndLoad();
    expect(screen.getByText(text)).toBeInTheDocument();
    await expectErrorAfterDwell(id, 'inline');
  });

  it('reports the loaded-empty detail refusal with historyDetailsLoadError', async () => {
    await renderAndLoad();
    expect(screen.getByText('Visible detail load failure')).toBeInTheDocument();
    await expectErrorAfterDwell('historyDetailsLoadError', 'inline');
  });

  it.each(['retry', 'unmount'])('clears a live retry failure on %s before dwell', async control => {
    setMockRow({ ...baseSendTx, status: 3, error: 'Stored old failure', displayMessage: 'Failed' });
    mockRequeueFailedTransaction.mockRejectedValueOnce(new Error('short retry failure'));
    const view = await renderAndLoad();
    fireEvent.click(screen.getByTestId('history-retry-button'));
    await flush();
    expect(screen.getByTestId('history-retry-error')).toHaveTextContent('short retry failure');
    await act(async () => {
      jest.advanceTimersByTime(999);
    });
    if (control === 'retry') {
      fireEvent.click(screen.getByTestId('history-retry-button'));
      await flush();
    } else view.unmount();
    expect(screen.queryByTestId('history-retry-error')).not.toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(mockReportUserVisibleError.mock.calls).toEqual([]);
  });

  it('keeps persisted failure card, ErrorDetails and StatusBadge silent across loading, reopen and account/transaction switch', async () => {
    mockRowLoaded = false;
    const view = render(<HistoryDetails transactionId="tx-1" />);
    expect(screen.getByTestId('spinner')).toBeInTheDocument();
    setMockRow({
      ...baseSendTx,
      status: 3,
      error: 'Stored old failure',
      rawError: 'Stored private details',
      displayMessage: 'Failed'
    });
    mockRowLoaded = true;
    view.rerender(<HistoryDetails transactionId="tx-1" />);
    await flush();
    expect(screen.getByTestId('history-failure-reason')).toHaveTextContent('Stored old failure');
    fireEvent.click(screen.getByText('showFullError'));
    expect(screen.getByText('Stored private details')).toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(mockReportUserVisibleError.mock.calls).toEqual([]);
    view.unmount();
    const reopened = await renderAndLoad();
    expect(screen.getByTestId('history-failure-reason')).toHaveTextContent('Stored old failure');
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    mockAccount = { publicKey: 'acct-B', name: 'Other' };
    setMockRow({
      ...baseSendTx,
      id: 'tx-2',
      accountId: 'acct-B',
      status: 3,
      error: 'Other stored failure',
      displayMessage: 'Failed'
    });
    reopened.rerender(<HistoryDetails transactionId="tx-2" />);
    await flush();
    expect(screen.getByTestId('history-failure-reason')).toHaveTextContent('Other stored failure');
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(mockReportUserVisibleError.mock.calls).toEqual([]);
  });
});

it('keeps the actual persisted Failed StatusBadge silent even with live-region semantics', async () => {
  render(<StatusBadge status="failed" live />);
  expect(screen.getByRole('status')).toHaveTextContent('failed');
  await act(async () => {
    jest.advanceTimersByTime(2000);
  });
  expect(mockReportUserVisibleError.mock.calls).toEqual([]);
});
