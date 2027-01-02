import React, { useState } from 'react';

import { userEvent } from '@storybook/test';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { PageActiveContext } from 'app/layouts/page-active';
import { FlowPresentationProvider } from 'components/flow/FlowPresentation';
import { isAgglayerFaucetAllowed } from 'lib/agglayer/allowed-faucets';
import { initiateB2AggBridge } from 'lib/agglayer/b2agg';
import { confirmSensitiveAction } from 'lib/biometric';
import { bindTransferQuote, type QuoteRequest, type QuoteValidity, type TransferQuote } from 'lib/bridge/core/quote';
import { accounts, connections, referenceSnapshot } from 'lib/bridge/testing/fixtures';
import { quoteBridgeTransfer } from 'lib/bridge/wallet-transport';
import { bridgeEpochSend } from 'lib/epoch';
import { EpochCollateralNoteMismatchError } from 'lib/epoch/collateral-guard';
import {
  TEST_BRIDGE_CONFIG_SNAPSHOT,
  TEST_MIDEN_USDC_FAUCET as MIDEN_USDC_FAUCET
} from 'lib/epoch/testing/bridge-config';
import { stringToBigInt } from 'lib/i18n/numbers';
import { deserializeInternalError, serializeInternalError } from 'lib/intercom/helpers';
import { initiateSendTransaction, requestSWTransactionProcessing } from 'lib/miden/activity';
import { probeHardwareProtector } from 'lib/miden/back/protector-probe';
import { tagBalanceSnapshot } from 'lib/miden/balance-snapshot';
import { zustandProvider } from 'lib/miden/front/guardian-sync';
import { CalendarRecallReviewRequiredError } from 'lib/miden/helpers';
import { TEST_SWAP_TOKENS, TEST_TOKEN_IETH } from 'lib/miden/swap/testing/registry';
import { _setSwapTokensForTest } from 'lib/miden/swap/tokens';
import { initMobileBackHandler } from 'lib/mobile/back-handler';
import { isValidNearIntentsAddress } from 'lib/one-click/address';
import { OneClickHttpError } from 'lib/one-click/client';
import { OneClickDeadlineError } from 'lib/one-click/deadline';
import {
  NearIntentsSendQuoteChangedError,
  NearIntentsSendSupersededError,
  startNearIntentsSend
} from 'lib/one-click/send';
import type { NearIntentsSendPair } from 'lib/one-click/send';
import type { NearIntentsConfig, OneClickQuoteResponse } from 'lib/one-click/types';
import { isExtension } from 'lib/platform';
import type { BridgeFeature, FeatureAvailability } from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { useFeatureAvailability } from 'lib/remote-config/use-feature-availability';
import { isDelegateProofEnabled } from 'lib/settings/helpers';
import { WalletStatus } from 'lib/shared/types';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';
import { initiateUsdcxBurn, readUsdcxMinimumBurn } from 'lib/usdcx/burn';
import { useBurnFeeReserve, type BurnFeeReserve } from 'lib/usdcx/use-burn-fee-reserve';
import { UsdcxBurnError } from 'lib/usdcx/withdrawal';
import { createLocationState, goBack, navigate } from 'lib/woozie';
import { CommandDraftProvider, type CommandSendRecall, useCommandDrafts } from 'screens/command/command-drafts';
import { CommandShell } from 'screens/command/CommandShell';
import { WalletType } from 'screens/onboarding/types';
import { isValidMidenAddress } from 'utils/miden';

import { dateTimeToRecallBlocks } from './RecallCalendarDrawer';
import { nearIntentsSendFailureId, ReviewTransaction } from './ReviewTransaction';
import { clearSendDraft, consumeSendDraft, setSendDraft } from './send-draft';
import { enterSendFlow, hasActiveSendSession, hasOpenSendFlow, settleSendFlow } from './send-telemetry';
import type { NearIntentsSendQuote, NearIntentsSendQuoteParams } from './useNearIntentsSendQuote';

// This verified-list fixture assigns explicit price assets to the test faucets.
const mockVerifiedPriceAssets = new Map<string, string>();
jest.mock('lib/token-list/runtime', () => ({
  ...jest.requireActual<typeof import('lib/token-list/runtime')>('lib/token-list/runtime'),
  peekTokenPriceAssets: () => mockVerifiedPriceAssets
}));
beforeEach(() => {
  mockVerifiedPriceAssets.clear();
  for (const token of TEST_SWAP_TOKENS) {
    if (token.priceSymbol) mockVerifiedPriceAssets.set(token.faucetId, token.priceSymbol);
  }
});

// Install swap fixtures for tests that also read swap metadata.
beforeAll(() => _setSwapTokensForTest(TEST_SWAP_TOKENS));
afterAll(() => _setSwapTokensForTest(undefined));

// ---------------------------------------------------------------------------
// Mutable per-test state read by the hook mocks. All prefixed with `mock` so
// they are legal to reference from hoisted jest.mock factories.
// ---------------------------------------------------------------------------
let mockSearch = '';
let mockReviewNetwork = 'devnet';
let mockReviewRpcUrl = 'https://rpc.review.example';
let mockFullPage = false;
let mockHistoryPosition = 1;
let mockLocationPathname: string | undefined;
let mockApplyReviewRedirect = false;
let mockUseRealReviewRouting = false;
let mockPublicKey: string | null = 'pubkey-1';
let mockIsNewRecipient: boolean | undefined;
const mockUseIsNewRecipient = jest.fn((..._args: unknown[]): boolean | undefined => undefined);
let mockBalanceData: any[] | undefined;
let mockBalancesLoading = false;
let mockBalanceReadFailed = false;
let mockBalanceReadInFlight = false;
const mockRetryBalanceRead = jest.fn();
let mockReviewSubmit: (() => void | Promise<void>) | undefined;
let mockTokensMeta: any[] = [];
let mockDetectedChain: 'miden' | 'ethereum' | 'solana' = 'miden';
const reviewedEpochBinding: { address: string; validity: QuoteValidity } = {
  address: '0x2222222222222222222222222222222222222222',
  validity: { kind: 'provider' }
};
let mockEpochQuote: {
  validity?: QuoteValidity;
  amount?: string;
  loading: boolean;
  error: null;
  symbol: string;
  address?: string;
  decimals?: number;
} = {
  amount: undefined,
  loading: false,
  error: null,
  symbol: 'USDC'
};
let mockEpochQuoteArgs: { amount?: bigint } = {};
let mockBurnMinimum = 1_000_000n;
let mockUseRealBurnMinimum = false;
const REVIEWED_BURN_FEE: BurnFeeReserve = {
  status: 'measured',
  reserve: 298n,
  faucetId: 'mtst1usdcxnative',
  scope: '0eab4363008ac48565a556005f9429c4a85838ec79dc00c463d15dcbb4c14c5c'
};
let mockBurnFeeReserve: BurnFeeReserve = REVIEWED_BURN_FEE;
let mockNativeVerified = true;
jest.mock('lib/usdcx/use-burn-fee-reserve', () => ({
  useBurnFeeReserve: jest.fn(() => mockBurnFeeReserve)
}));
// The native asset's chain metadata; null until a test discovers one, as before discovery.
let mockNativeMetadata: { symbol: string; decimals: number } | null = null;
jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));

jest.mock('lib/bridge/wallet-transport', () => ({ quoteBridgeTransfer: jest.fn() }));
jest.mock('lib/usdcx/burn', () => ({
  initiateUsdcxBurn: jest.fn(async () => 'burn-tx'),
  readUsdcxMinimumBurn: jest.fn()
}));
jest.mock('lib/usdcx/use-burn-minimum', () => ({
  useBurnMinimum: (enabled: boolean) => {
    const useMinimum = mockUseRealBurnMinimum
      ? jest.requireActual<typeof import('lib/usdcx/use-burn-minimum')>('lib/usdcx/use-burn-minimum').useBurnMinimum
      : () => mockBurnMinimum;
    return useMinimum(enabled);
  }
}));

let mockAccountType = WalletType.OffChain;
const mockWalletStoreState = {
  get balances() {
    return { 'pubkey-1': mockBalanceData };
  },
  get balanceReadFailed() {
    return { 'pubkey-1': mockBalanceReadFailed };
  },
  balancesLoading: {},
  balanceRefreshFailed: {},
  status: WalletStatus.Ready,
  unlockId: 'unlock-1',
  get currentAccount() {
    return mockPublicKey ? { publicKey: mockPublicKey, type: mockAccountType } : null;
  },
  tokenPrices: { USDC: { price: 2 } } as Record<string, { price: number; observedAt?: number }>,
  setLastCompletedTxHash: jest.fn(),
  assessSpendingLimit: jest.fn(),
  readSpendingLimit: jest.fn()
};

type TelemetryHandle = {
  flowId?: string;
  runId?: string;
  complete: jest.Mock;
  cancel: jest.Mock;
  fail: jest.Mock;
  step: jest.Mock;
};
const telemetryHandles: TelemetryHandle[] = [];
const beginFlowMock = jest.fn((_flow: string) => {
  const handle: TelemetryHandle = {
    flowId: `flow-review-${telemetryHandles.length + 1}`,
    runId: 'run-review-12345678901',
    complete: jest.fn(),
    cancel: jest.fn(),
    fail: jest.fn(),
    step: jest.fn()
  };
  telemetryHandles.push(handle);
  return handle;
});
const classifyErrorMock = jest.fn((_error: unknown) => 'rpc');
const reportTelemetryEventMock = jest.fn();
let mockMobileBackHandler: (() => boolean | void) | null = null;
let mockNativeBackListener: (() => void) | undefined;
let mockIsMobile = false;
const mockMinimizeApp = jest.fn();

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

// RpcClient lives on the lazy SDK subpath (mapped to wasmMock, which has no
// RpcClient). Provide a controllable class + expose its header fn.
// The network banner now tops this screen, so the wallet names the chain on every surface that
// commits value. Its sheet and the effective-endpoint lookup are tested in their own suites;
// stubbing only those keeps the banner itself real here, so the assertion is not on a stub.
// The bridged price entries the testnet config names (the manual mock beside the module).
jest.mock('lib/miden/swap/bridge-price-allowlist');
// This realm's bridge config: the real, unloaded one, or the loaded testnet one a case sets.
let mockBridgeSnapshot: BridgeConfigSnapshot | undefined;
let mockBridgeAvailability: FeatureAvailability = { state: 'available' };
jest.mock('lib/remote-config/use-feature-availability', () => ({
  ...jest.requireActual<typeof import('lib/remote-config/use-feature-availability')>(
    'lib/remote-config/use-feature-availability'
  ),
  useFeatureAvailability: jest.fn(() => mockBridgeAvailability)
}));
jest.mock('lib/remote-config/runtime', () =>
  jest
    .requireActual<typeof import('lib/epoch/testing/bridge-config')>('lib/epoch/testing/bridge-config')
    .remoteConfigRuntimeMock(() => mockBridgeSnapshot)
);
afterEach(() => {
  mockBridgeSnapshot = undefined;
});
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getEffectiveRpcUrl: () => mockReviewRpcUrl,
  getEffectiveNetworkName: () => mockReviewNetwork,
  getTestNetworkNameKey: () => 'testnet'
}));
jest.mock('components/NetworkModeSheet', () => ({ NetworkModeSheet: () => null }));

jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  const getBlockHeaderByNumber = jest.fn();
  class RpcClient {
    endpoint: string;
    constructor(endpoint: string) {
      this.endpoint = endpoint;
    }
    getBlockHeaderByNumber() {
      return getBlockHeaderByNumber();
    }
  }
  return { RpcClient, __getBlockHeaderByNumber: getBlockHeaderByNumber };
});

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    // The recall note names its amount, a fee label its fee asset, a USDCx payout line its amount and network,
    // and the Advanced options summary its transfer type and expiration; every other key reads as itself.
    t: (
      key: string,
      params?: { amount?: string; symbol?: string; network?: string; transferType?: string; expiration?: string }
    ) =>
      key === 'recallReturnsNote' && params?.amount
        ? `${key} ${params.amount}`
        : key === 'advancedOptionsSummary'
          ? `${params?.transferType} · ${params?.expiration}`
          : params?.symbol !== undefined
            ? `${key}|${params.symbol}`
            : params?.amount !== undefined
              ? [key, params.amount, params.network].filter(part => part !== undefined).join('|')
              : key
  })
}));

jest.mock('app/env', () => ({
  useAppEnv: () => ({ fullPage: mockFullPage })
}));

jest.mock('./SendStepLayout', () => ({
  SendStepLayout: ({ title, onBack, onClose, children, footer }: any) => (
    <div data-testid="review-layout">
      <h1>{title}</h1>
      <button data-testid="back-btn" aria-label="back" onClick={onBack}>
        back
      </button>
      <button data-testid="close-btn" aria-label="close" onClick={onClose}>
        close
      </button>
      <div data-testid="hero">{children}</div>
      <div data-testid="footer">{footer}</div>
    </div>
  )
}));
jest.mock('components/NetworkChip', () => ({
  NetworkLogo: ({ kind }: any) => <span data-testid="network-logo" data-kind={kind} />
}));

// Set by a test that needs the mock challenge to hand back an authorization for a DIFFERENT
// account than the one the challenge itself was opened for - a stale/forged credential, which the
// real `SpendingLimitChallenge` never produces (its authorization always carries the challenge's
// own `source.accountId`) but which `runSameChainSend`/`runBridgeSend` must independently refuse.
let mockAuthorizationAccountOverride: string | undefined;

jest.mock('components/SpendingLimitChallenge', () => ({
  SpendingLimitChallenge: (props: any) => {
    const source = props.assessment ?? props.unpriced;
    return (
      <div data-testid="spending-limit-challenge">
        <span>{source.revision}</span>
        <span data-testid="challenge-kind">{props.assessment !== undefined ? 'assessment' : 'unpriced'}</span>
        <button
          type="button"
          onClick={() =>
            props.onResult({
              kind: props.assessment !== undefined ? 'usd' : 'unpriced',
              id: 'authorization-1',
              accountId: mockAuthorizationAccountOverride ?? source.accountId,
              revision: source.revision,
              issuedAt: 120,
              expiresAt: 240
            })
          }
        >
          authorize-limit
        </button>
        <button type="button" onClick={() => props.onResult(undefined)}>
          cancel-limit
        </button>
      </div>
    );
  }
}));

// The public notice slides in and out on the `reveal` preset; the tests read the DOM, not the
// motion, and a real exit animation would keep a dismissed notice mounted past the assertion.
jest.mock('framer-motion', () => {
  const React = jest.requireActual('react');
  return {
    AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    motion: {
      div: React.forwardRef(
        ({ initial: _i, animate: _a, exit: _e, transition: _t, ...props }: any, ref: React.Ref<HTMLDivElement>) => (
          <div ref={ref} {...props} />
        )
      ),
      span: React.forwardRef(
        ({ initial: _i, animate: _a, exit: _e, transition: _t, ...props }: any, ref: React.Ref<HTMLSpanElement>) => (
          <span ref={ref} {...props} />
        )
      )
    },
    useReducedMotion: () => false
  };
});

jest.mock('components/ui/DetailCard', () => ({
  DetailCard: ({ children }: any) => <div data-testid="rows">{children}</div>,
  DetailRow: ({
    label,
    children,
    info,
    token,
    action,
    sub,
    badge,
    onClick,
    disabled,
    'aria-haspopup': hasPopup,
    'data-testid': testId
  }: any) => (
    <div data-testid={testId ?? 'review-row'}>
      <span data-testid="row-label">{label}</span>
      {info}
      {badge !== undefined && <span data-testid="row-badge">{badge}</span>}
      {children !== undefined && <span data-testid="row-children">{children}</span>}
      {token !== undefined && <span data-testid="row-token-logo" data-faucet-id={token.faucetId} />}
      {action && (
        <button
          type="button"
          data-testid={action['data-testid']}
          aria-haspopup={action['aria-haspopup']}
          disabled={action.disabled}
          onClick={action.onClick}
        >
          {action.label}
        </button>
      )}
      {onClick && (
        <button
          type="button"
          data-testid={`${testId}-open`}
          aria-haspopup={hasPopup}
          disabled={disabled}
          onClick={onClick}
        >
          open
        </button>
      )}
      {sub !== undefined && <span data-testid="row-note">{sub}</span>}
    </div>
  ),
  // Like the real one, the rows inside render only while open and the summary only while closed.
  DetailDisclosure: ({
    title,
    summary,
    summarySub,
    summaryEmphasis,
    open,
    onOpenChange,
    children,
    'data-testid': testId
  }: any) => (
    <div data-testid={testId} data-open={String(open)} data-emphasis={String(Boolean(summaryEmphasis))}>
      <button type="button" data-testid={`${testId}-toggle`} onClick={() => onOpenChange(!open)}>
        {title}
      </button>
      {!open && summary && (
        <span data-testid={`${testId}-summary`}>{summarySub ? `${summary} · ${summarySub}` : summary}</span>
      )}
      {open && children}
    </div>
  )
}));
jest.mock('./TransferTypeDrawer', () => ({
  TransferTypeDrawer: (props: any) => (
    <div data-testid="transfer-type-drawer" data-open={String(props.open)} data-value={props.value}>
      <button type="button" data-testid="transfer-type-pick-public" onClick={() => props.onChange('public')}>
        public
      </button>
      <button type="button" data-testid="transfer-type-pick-private" onClick={() => props.onChange('private')}>
        private
      </button>
      <button type="button" data-testid="transfer-type-close" onClick={() => props.onOpenChange(false)}>
        close
      </button>
    </div>
  )
}));
jest.mock('components/TokenLogo', () => ({
  TokenLogo: ({ faucetId }: { faucetId?: string }) => <span data-testid="token-logo" data-faucet-id={faucetId} />
}));
jest.mock('components/Button', () => ({
  ButtonVariant: { Primary: 'primary', Secondary: 'secondary' },
  Button: ({ title, variant: _variant, isLoading: _isLoading, accent, ...rest }: any) => {
    if (rest['data-testid'] === 'send-review-submit') mockReviewSubmit = rest.onClick;
    return (
      <button type="button" data-accent={accent} {...rest}>
        {title}
      </button>
    );
  }
}));

// The review confirms with a swipe; a keyboard press on the real control confirms too. Here it is a plain
// button so a click stands for the completed swipe.
jest.mock('components/ui/SwipeToConfirm', () => ({
  SwipeToConfirm: ({ label, onConfirm, disabled, loading, showLabelWhileLoading, accent, ...rest }: any) => {
    if (rest['data-testid'] === 'send-review-submit') mockReviewSubmit = onConfirm;
    return (
      <button
        type="button"
        data-accent={accent}
        data-loading={loading ? 'true' : 'false'}
        data-show-label-while-loading={showLabelWhileLoading ? 'true' : 'false'}
        disabled={disabled}
        onClick={onConfirm}
        {...rest}
      >
        {label}
      </button>
    );
  }
}));

jest.mock('lib/biometric', () => ({
  confirmSensitiveAction: jest.fn()
}));

jest.mock('lib/miden/back/protector-probe', () => ({
  probeHardwareProtector: jest.fn()
}));

jest.mock('lib/agglayer/allowed-faucets', () => ({
  isAgglayerFaucetAllowed: jest.fn()
}));

jest.mock('lib/agglayer/b2agg', () => ({
  initiateB2AggBridge: jest.fn()
}));

jest.mock('lib/epoch', () => ({
  EPOCH_DESTINATION_CHAIN_ID: 11155111,
  bridgeEpochSend: jest.fn()
}));
const mockReviewReadEpochSdk = jest.fn();
jest.mock('../../lib/epoch/sdk', () => ({
  getEpochReadOnlySdk: (...args: unknown[]) => mockReviewReadEpochSdk(...args)
}));

jest.mock('lib/i18n/numbers', () => ({
  formatUsd: jest.requireActual('lib/i18n/numbers').formatUsd,
  formatBigInt: jest.requireActual('lib/i18n/numbers').formatBigInt,
  stringToBigInt: jest.fn(),
  // The deep-link balance guard compares base units. The stringToBigInt stand-in above is a fixed
  // return, so the guard has to call the real helper.
  typedAmountExceedsBalance: (...a: [string, number, number]) =>
    jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers').typedAmountExceedsBalance(...a),
  amountExceedsTokenDecimals: (...a: [string, number]) =>
    jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers').amountExceedsTokenDecimals(...a)
}));

jest.mock('lib/miden/activity', () => ({
  initiateSendTransaction: jest.fn(),
  requestSWTransactionProcessing: jest.fn()
}));

jest.mock('lib/miden/front', () => ({
  useAccount: () => ({ publicKey: mockPublicKey }),
  useAllBalances: () => ({
    data: mockBalanceData,
    isLoading: mockBalancesLoading,
    readFailed: mockBalanceReadFailed,
    balanceReadInFlight: mockBalanceReadInFlight,
    mutate: mockRetryBalanceRead
  }),
  useAllTokensBaseMetadata: () => mockTokensMeta
}));

jest.mock('lib/miden/front/client', () => ({
  useMidenContext: () => ({ signTransaction: jest.fn() })
}));

// Distinct, so an assertion on it fails for any other provider.
jest.mock('lib/miden/front/guardian-sync', () => ({
  zustandProvider: { provider: 'zustand' }
}));

jest.mock('lib/miden/sdk/helpers', () => ({
  canonicalWalletAccountId: (id: string) => mockCanonicalId(id),
  sameWalletAccountId: (a: string, b: string) => mockCanonicalId(a) === mockCanonicalId(b)
}));

// USDCx is the chain's native asset, so the faucet the review accepts is the discovered one.
const USDCX_FAUCET_ID_BECH32 = 'mtst1usdcxnative';
function mockCanonicalId(id: string) {
  return id === USDCX_FAUCET_ID_BECH32 ? '0x111111111111111111111111111111' : id;
}
let mockNativeAssetSyncId: string | null = USDCX_FAUCET_ID_BECH32;
let mockNetworkFeeDetailsOverride:
  | ReturnType<typeof import('app/hooks/useNetworkFeeEstimate').useNetworkFeeEstimateDetails>
  | undefined;
jest.mock('app/hooks/useNetworkFeeEstimate', () => {
  const actual = jest.requireActual<typeof import('app/hooks/useNetworkFeeEstimate')>(
    'app/hooks/useNetworkFeeEstimate'
  );
  return {
    ...actual,
    useNetworkFeeEstimateDetails: () =>
      mockNetworkFeeDetailsOverride !== undefined
        ? mockNetworkFeeDetailsOverride
        : actual.useNetworkFeeEstimateDetails()
  };
});
jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual<typeof import('lib/miden-chain/native-asset')>('lib/miden-chain/native-asset'),
  getNativeAssetIdSync: () => mockNativeAssetSyncId,
  getVerificationBaseFeeSync: () => (mockReviewNetwork === 'testnet' ? 7 : null),
  getVerificationBaseFee: async () => (mockReviewNetwork === 'testnet' ? 7 : null),
  captureNativeAssetSnapshot: () => ({ scope: 'rpc-a|testnet', revision: 1 }),
  getSdkSyncedNativeAssetIdSync: () => (mockNativeVerified ? 'mtst1usdcxnative' : null),
  cacheScope: () => 'rpc-a|testnet',
  getNativeAssetMetadataSync: () => mockNativeMetadata
}));

jest.mock('lib/miden-chain/constants', () => ({
  // The real network names and default: the network banner's pill pulls in the icon set, which reads
  // both at import.
  ...jest.requireActual('lib/miden-chain/constants'),
  ensureSdkWasmReady: jest.fn(),
  getRpcEndpoint: jest.fn(() => 'https://rpc.example')
}));

jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn()
}));
jest.mock('@capacitor/app', () => ({
  App: {
    addListener: async (event: string, listener: () => void) => {
      if (event === 'backButton') mockNativeBackListener = listener;
      return { remove: async () => undefined };
    },
    minimizeApp: () => mockMinimizeApp()
  }
}));
jest.mock('lib/mobile/useMobileBackHandler', () => ({
  useMobileBackHandler: (cb: () => boolean | void, deps: unknown[], options?: { overlay: boolean }) => {
    // The page's own handler: a closed popover registers in the overlay tier and passes the press on.
    if (!options?.overlay) mockMobileBackHandler = cb;
    jest
      .requireActual<typeof import('lib/mobile/useMobileBackHandler')>('lib/mobile/useMobileBackHandler')
      .useMobileBackHandler(cb, deps, options);
  }
}));
jest.mock('lib/platform', () => ({
  isExtension: jest.fn(() => false),
  isMobile: () => mockIsMobile,
  isDesktop: () => false,
  isIOS: () => false,
  isAndroid: () => mockIsMobile
}));

jest.mock('lib/settings/helpers', () => ({
  isDelegateProofEnabled: jest.fn(() => false)
}));

jest.mock('lib/store', () => ({
  useWalletStore: Object.assign(
    (selector?: (state: typeof mockWalletStoreState) => unknown) =>
      selector ? selector(mockWalletStoreState) : mockWalletStoreState,
    { getState: () => mockWalletStoreState }
  )
}));

jest.mock('app/hooks/useBackWithFallback', () => ({
  useBackWithFallback: jest.requireActual<typeof import('app/hooks/useBackWithFallback')>(
    'app/hooks/useBackWithFallback'
  ).useBackWithFallback
}));
jest.mock('screens/command/CommandDock', () => ({ CommandDock: () => null }));
jest.mock('screens/command/CommandHeader', () => ({ CommandHeader: () => null }));
jest.mock('screens/command/CommandPalette', () => ({ CommandPalette: () => null }));
jest.mock('screens/command/CommandPortfolio', () => ({ CommandPortfolio: () => null }));
jest.mock('lib/woozie', () => {
  const actual = jest.requireActual<typeof import('lib/woozie')>('lib/woozie');
  const readFixtureLocation = () => ({ search: mockSearch });
  function FixtureRedirect({ to }: { to: string }) {
    jest.requireActual<typeof import('react')>('react').useEffect(() => {
      if (mockApplyReviewRedirect) mockLocationPathname = to;
    }, [to]);
    return <div data-testid="redirect">redirect:{to}</div>;
  }
  return {
    createLocationState: () =>
      mockUseRealReviewRouting
        ? actual.createLocationState()
        : {
            href: `/#/send/review?${mockSearch}`,
            historyPosition: mockHistoryPosition,
            search: mockSearch,
            pathname: mockLocationPathname ?? '/send/review'
          },
    listen: (listener: Parameters<typeof actual.listen>[0]) =>
      mockUseRealReviewRouting ? actual.listen(listener) : () => undefined,
    goBack: jest.fn(),
    navigate: jest.fn((...args: Parameters<typeof actual.navigate>) => {
      if (mockUseRealReviewRouting) actual.navigate(...args);
    }),
    HistoryAction: actual.HistoryAction,
    Redirect: ({ to }: { to: string }) =>
      mockUseRealReviewRouting ? <actual.Redirect to={to} /> : <FixtureRedirect to={to} />,
    useLocation: () => {
      const useReviewLocation = mockUseRealReviewRouting ? actual.useLocation : readFixtureLocation;
      return useReviewLocation();
    }
  };
});

jest.mock('utils/miden', () => {
  const validate = jest.fn(() => true);
  return {
    isValidMidenAddress: validate,
    isValidRecipientAddress: validate,
    detectAddressChain: () => mockDetectedChain
  };
});

jest.mock('./RecallCalendarDrawer', () => ({
  combineDateAndTime:
    jest.requireActual<typeof import('./RecallCalendarDrawer')>('./RecallCalendarDrawer').combineDateAndTime,
  SECONDS_PER_BLOCK: 3,
  dateTimeToRecallBlocks: jest.fn(() => 999),
  RecallCalendarDrawer: (props: any) => (
    <div data-testid="recall-drawer" data-open={String(props.open)} data-recall-time={props.recallTime}>
      <button type="button" data-testid="recall-pick-never" onClick={() => props.onRecallNever()}>
        recall-never
      </button>
      <button type="button" data-testid="recall-pick-blocks" onClick={() => props.onRecallBlocksChange('42')}>
        recall-blocks
      </button>
      <button type="button" data-testid="recall-pick-time" onClick={() => props.onRecallTimeChange('09:37')}>
        recall-time
      </button>
      <button
        type="button"
        data-testid="recall-pick-date"
        onClick={() => props.onRecallDateChange(new Date(Date.now() + 86_400_000))}
      >
        recall-date
      </button>
      <button
        type="button"
        data-testid="recall-pick-calendar"
        onClick={() => {
          const date = new Date();
          date.setDate(date.getDate() + 2);
          date.setHours(0, 0, 0, 0);
          const picker = jest.requireActual<typeof import('./RecallCalendarDrawer')>('./RecallCalendarDrawer');
          const conversion = jest.requireMock<typeof import('./RecallCalendarDrawer')>('./RecallCalendarDrawer');
          props.onRecallDateChange(date);
          props.onRecallTimeChange('14:00');
          props.onRecallBlocksChange(
            String(conversion.dateTimeToRecallBlocks(picker.combineDateAndTime(date, '14:00')))
          );
          props.onCalendarTargetChange(date, '14:00');
          props.onOpenChange(false);
        }}
      >
        pick-calendar-target
      </button>
      <button
        type="button"
        data-testid="recall-pick-same-preset"
        onClick={() => {
          const date = props.recallDate;
          if (!date) throw new Error('Expected seeded default date');
          const time = props.recallTime;
          const picker = jest.requireActual<typeof import('./RecallCalendarDrawer')>('./RecallCalendarDrawer');
          const conversion = jest.requireMock<typeof import('./RecallCalendarDrawer')>('./RecallCalendarDrawer');
          props.onRecallDateChange(date);
          props.onRecallTimeChange(time);
          props.onRecallBlocksChange(String(conversion.dateTimeToRecallBlocks(picker.combineDateAndTime(date, time))));
          props.onCalendarTargetChange(date, time);
          props.onOpenChange(false);
        }}
      >
        pick-same-preset
      </button>
    </div>
  )
}));

jest.mock('./send-draft', () => {
  const actual = jest.requireActual<typeof import('./send-draft')>('./send-draft');
  return { ...actual, clearSendDraft: jest.fn(actual.clearSendDraft) };
});

// The Miden Name lookup and the network deployment check. By default the network
// has no deployment, so the suites above see the plain address behaviour.
let mockNameSupported = false;
const resolveMidenNameMock = jest.fn<Promise<string | null>, [string, { signal?: AbortSignal }?]>();
jest.mock('lib/miden/name/config', () => ({
  ...jest.requireActual('lib/miden/name/config'),
  isMidenNameSupported: () => mockNameSupported
}));
jest.mock('lib/miden/name/resolver', () => ({
  resolveMidenName: (label: string, options?: { signal?: AbortSignal }) => resolveMidenNameMock(label, options)
}));

// The real `./send-telemetry` is kept: this page settling the flow the send form
// began is the whole point of that module, so it must not be stubbed out.
jest.mock('lib/telemetry', () => ({
  beginFlow: (flow: string) => beginFlowMock(flow),
  classifyError: (error: unknown) => classifyErrorMock(error)
}));
jest.mock('lib/telemetry/report-flow', () => ({
  reportTelemetryEvent: (event: unknown) => reportTelemetryEventMock(event)
}));

jest.mock('./useIsNewRecipient', () => ({
  useIsNewRecipient: (...a: unknown[]) => mockUseIsNewRecipient(...a)
}));

// NEAR Intents: the quote hook, the send start and the Solana network are stand-ins; their own suites test them.
let mockNearIntentsQuote: NearIntentsSendQuote = { status: 'idle' };
let mockNearIntentsQuoteArgs: NearIntentsSendQuoteParams | undefined;
let mockNearIntentsConfig: NearIntentsConfig | null = null;
jest.mock('./useNearIntentsSendQuote', () => ({
  ...jest.requireActual<typeof import('./useNearIntentsSendQuote')>('./useNearIntentsSendQuote'),
  useNearIntentsSendQuote: (args: NearIntentsSendQuoteParams) => {
    mockNearIntentsQuoteArgs = args;
    return mockNearIntentsQuote;
  }
}));
jest.mock('lib/one-click/send', () => ({
  ...jest.requireActual<typeof import('lib/one-click/send')>('lib/one-click/send'),
  startNearIntentsSend: jest.fn()
}));
jest.mock('lib/one-click/config', () => ({
  ...jest.requireActual<typeof import('lib/one-click/config')>('lib/one-click/config'),
  useNearIntentsConfig: () => mockNearIntentsConfig
}));
jest.mock('lib/one-click/address', () => ({
  ...jest.requireActual<typeof import('lib/one-click/address')>('lib/one-click/address'),
  isValidNearIntentsAddress: jest.fn(() => true)
}));
jest.mock('./bridge-networks', () => {
  const actual = jest.requireActual<typeof import('./bridge-networks')>('./bridge-networks');
  const solana = { id: 'solana', name: 'Solana', kind: 'solana', nearIntentsChainId: 'sol', bridge: false };
  return {
    ...actual,
    getSendNetwork: (id: string | undefined) => (id === 'solana' ? solana : actual.getSendNetwork(id)),
    isSendNetworkId: (id: string | null | undefined) => id === 'solana' || actual.isSendNetworkId(id)
  };
});
jest.mock('./useEpochQuote', () => ({
  useEpochQuote: (args: { amount?: bigint }) => {
    mockEpochQuoteArgs = args;
    return mockEpochQuote;
  }
}));

// ---------------------------------------------------------------------------
// Typed handles to the mocks
// ---------------------------------------------------------------------------
const confirmMock = confirmSensitiveAction as jest.Mock;
const initiateB2AggBridgeMock = initiateB2AggBridge as jest.Mock;
const bridgeEpochSendMock = bridgeEpochSend as jest.Mock;
const stringToBigIntMock = stringToBigInt as jest.Mock;
const initiateMock = initiateSendTransaction as jest.Mock;
const requestSWMock = requestSWTransactionProcessing as jest.Mock;
const isExtensionMock = isExtension as jest.Mock;
const isDelegateProofEnabledMock = isDelegateProofEnabled as jest.Mock;
const isValidMidenAddressMock = isValidMidenAddress as jest.Mock;
const goBackMock = goBack as jest.Mock;
const navigateMock = navigate as jest.Mock;
const clearSendDraftMock = clearSendDraft as jest.Mock;
const dateTimeToRecallBlocksMock = dateTimeToRecallBlocks as jest.Mock;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

/** Advanced options is collapsed by default; the expiration and transfer-type rows live under it. */
const openAdvancedOptions = async () => {
  fireEvent.click(screen.getByTestId('review-advanced-options-toggle'));
  await flush();
};
/** The closed Advanced options summary names the window once the seeding effect has run. */
const waitForExpirySeeded = () =>
  waitFor(() => expect(screen.getByTestId('review-advanced-options-summary').textContent).toMatch(/ · In .+/));
function deferred<T = unknown>() {
  let resolve!: (v?: T) => void;
  let reject!: (e?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res as (v?: T) => void;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const VALID_TOKEN = {
  tokenId: 'tok1',
  metadata: { symbol: 'MDN', decimals: 8 },
  balance: 100,
  fiatPrice: 2
};

// Same token, but its faucet never resolved — so `metadata.decimals` is the
// unknown-token placeholder's guess of 6 rather than anything the faucet said.
const UNSCALED_TOKEN = {
  tokenId: 'tok1',
  metadata: { symbol: 'Unknown', name: 'Unknown', decimals: 6, scaleIsUnknown: true },
  balance: 100,
  fiatPrice: 0
};

const PROVISIONAL_USDCX_BALANCE = {
  ...UNSCALED_TOKEN,
  tokenId: USDCX_FAUCET_ID_BECH32,
  metadata: { ...UNSCALED_TOKEN.metadata, symbol: 'USDCX', name: 'USDCX' },
  balance: 0,
  balanceBaseUnits: '0'
};

const setValidRoute = (tokenId = VALID_TOKEN.tokenId) => {
  mockSearch = `amount=5&to=0xrecipient&tokenId=${tokenId}`;
  mockBalanceData = [{ ...VALID_TOKEN, tokenId }];
};

const breachAssessment = (overrides: Record<string, unknown> = {}) => ({
  accountId: 'pubkey-1',
  usdAmount: 12345n,
  revision: 'revision-1',
  assessedAt: 100,
  breach: { spent: 90n, proposedTotal: 12435n, limit: 100n, overBy: 12335n, resetAt: 200 },
  ...overrides
});

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
  mockBridgeAvailability = { state: 'available' };
  mockIsMobile = false;
  mockAccountType = WalletType.OffChain;
  jest.resetAllMocks();
  const actualSendDraft = jest.requireActual<typeof import('./send-draft')>('./send-draft');
  actualSendDraft.clearSendDraft();
  jest.mocked(clearSendDraft).mockImplementation(actualSendDraft.clearSendDraft);
  jest.mocked(useFeatureAvailability).mockImplementation(() => mockBridgeAvailability);
  mockBurnMinimum = 1_000_000n;
  mockWalletStoreState.status = WalletStatus.Ready;
  mockWalletStoreState.unlockId = 'unlock-1';
  jest.mocked(initiateUsdcxBurn).mockResolvedValue('burn-tx');
  mockAuthorizationAccountOverride = undefined;

  // Base implementations (resetAllMocks wipes impls).
  confirmMock.mockResolvedValue(true);
  stringToBigIntMock.mockReturnValue(12345n);
  initiateMock.mockResolvedValue('tx-abc');
  initiateB2AggBridgeMock.mockResolvedValue('tx-bridge');
  jest.mocked(isAgglayerFaucetAllowed).mockResolvedValue(true);
  bridgeEpochSendMock.mockResolvedValue({ txId: 'tx-epoch' });
  dateTimeToRecallBlocksMock.mockReturnValue(999);
  isExtensionMock.mockReturnValue(false);
  isDelegateProofEnabledMock.mockReturnValue(false);
  isValidMidenAddressMock.mockReturnValue(true);
  mockWalletStoreState.setLastCompletedTxHash.mockReset();
  mockWalletStoreState.assessSpendingLimit.mockResolvedValue(undefined);
  mockWalletStoreState.readSpendingLimit.mockReset();
  mockWalletStoreState.readSpendingLimit.mockResolvedValue({
    accountId: 'pubkey-1',
    limit: 100_000_000n,
    revision: 'revision-1',
    createdAt: 1,
    updatedAt: 2
  });

  // Base route state.
  mockSearch = '';
  mockReviewNetwork = 'devnet';
  mockReviewRpcUrl = 'https://rpc.review.example';
  mockFullPage = false;
  mockHistoryPosition = 1;
  mockLocationPathname = undefined;
  mockApplyReviewRedirect = false;
  mockUseRealReviewRouting = false;
  mockPublicKey = 'pubkey-1';
  mockIsNewRecipient = undefined;
  mockUseIsNewRecipient.mockImplementation(() => mockIsNewRecipient);
  mockBalanceData = undefined;
  mockBalancesLoading = false;
  mockBalanceReadFailed = false;
  mockBalanceReadInFlight = false;
  mockRetryBalanceRead.mockResolvedValue(undefined);
  mockReviewSubmit = undefined;
  mockTokensMeta = [];
  mockDetectedChain = 'miden';
  mockEpochQuote = { amount: undefined, loading: false, error: null, symbol: 'USDC' };
  mockEpochQuoteArgs = {};
  mockNativeMetadata = null;
  mockNameSupported = false;
  mockNativeAssetSyncId = USDCX_FAUCET_ID_BECH32;
  mockNetworkFeeDetailsOverride = undefined;
  mockNativeVerified = true;
  mockBurnFeeReserve = { ...REVIEWED_BURN_FEE };
  jest.mocked(useBurnFeeReserve).mockImplementation(() => mockBurnFeeReserve);
  mockNearIntentsQuote = { status: 'idle' };
  mockNearIntentsQuoteArgs = undefined;
  mockNearIntentsConfig = null;
  jest.mocked(isValidNearIntentsAddress).mockReturnValue(true);

  delete process.env.MIDEN_E2E_TEST;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  delete (globalThis as any).__TEST_SET_SHARE_PRIVATELY__;
});

describe('Command Send review controller', () => {
  function DraftReader() {
    const { readDraft } = useCommandDrafts();
    const draft = readDraft('send');
    return <output data-testid="command-send-draft">{JSON.stringify(draft)}</output>;
  }
  const renderCommandReview = () =>
    render(
      <CommandDraftProvider scope={{ accountId: 'pubkey-1', network: 'devnet', rpcUrl: 'rpc' }}>
        <FlowPresentationProvider value="command">
          <DraftReader />
          <ReviewTransaction />
        </FlowPresentationProvider>
      </CommandDraftProvider>
    );

  it('routes a cold Command review Back to Send once instead of traversing wallet history', () => {
    setValidRoute();
    mockHistoryPosition = 0;
    render(
      <CommandShell
        scope={{ accountId: 'pubkey-1', network: 'devnet', rpcUrl: 'rpc' }}
        route={{ kind: 'flow', action: 'send' }}
      >
        <ReviewTransaction />
      </CommandShell>
    );
    const back = screen.getByRole('button', { name: 'back' });
    fireEvent.click(back);
    fireEvent.click(back);
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).toHaveBeenCalledWith('/send', 'replacestate');
    expect(goBackMock).not.toHaveBeenCalled();
  });

  it('traverses only once to the existing composer when Command review has history', () => {
    setValidRoute();
    mockHistoryPosition = 2;
    render(
      <CommandShell
        scope={{ accountId: 'pubkey-1', network: 'devnet', rpcUrl: 'rpc' }}
        route={{ kind: 'flow', action: 'send' }}
      >
        <ReviewTransaction />
      </CommandShell>
    );
    const back = screen.getByRole('button', { name: 'back' });
    fireEvent.click(back);
    fireEvent.click(back);
    expect(goBackMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('pins the real controller submit inside the one Command footer without a second button', () => {
    setValidRoute();
    render(
      <CommandShell
        scope={{ accountId: 'pubkey-1', network: 'devnet', rpcUrl: 'rpc' }}
        route={{ kind: 'flow', action: 'send' }}
      >
        <ReviewTransaction />
      </CommandShell>
    );
    const submit = screen.getByTestId('send-review-submit');
    expect(submit.closest('footer')).toHaveAttribute('data-command-footer', 'true');
    expect(submit).toHaveAttribute('type', 'submit');
    const form = screen.getByTestId('command-send-review');
    expect(submit).toHaveAttribute('form', form.id);
    if (!(submit instanceof HTMLButtonElement)) throw new Error('Submit must be a button');
    expect(submit.form).toBe(form);
    expect(screen.getAllByTestId('send-review-submit')).toHaveLength(1);
    expect(screen.getAllByTestId('command-workbench')).toHaveLength(1);
  });

  it('refuses concurrent form Enter/click while admission is pending and uses the same private initiator', async () => {
    setValidRoute();
    const pending = deferred();
    mockWalletStoreState.assessSpendingLimit.mockReturnValue(pending.promise);
    renderCommandReview();
    expect(screen.getByTestId('command-send-review')).toBeInTheDocument();
    const form = screen.getByTestId('command-send-review');
    expect(form.tagName).toBe('FORM');
    const submit = screen.getByTestId('send-review-submit');
    submit.focus();
    await userEvent.keyboard('{Enter}');
    await userEvent.click(submit);
    pending.resolve();
    await waitFor(() => expect(initiateMock).toHaveBeenCalledTimes(1));
    expect(mockWalletStoreState.assessSpendingLimit).toHaveBeenCalledTimes(1);
  });

  it('keeps the original Command payment pending across review departure and opens its admitted row without another confirmation', async () => {
    setValidRoute();
    mockFullPage = true;
    const queued = deferred<string>();
    initiateMock.mockReturnValue(queued.promise);
    const scope = { accountId: 'pubkey-1', network: 'devnet', rpcUrl: 'rpc' };
    function AdmissionSend({ reviewOpen }: { reviewOpen: boolean }) {
      const drafts = useCommandDrafts();
      const [prepared, setPrepared] = useState(false);
      return (
        <>
          <button
            onClick={() => {
              drafts.writeDraft('send', { amount: '5', recipientAddress: '0xrecipient', tokenId: 'tok1' });
              setPrepared(true);
            }}
          >
            Prepare payment
          </button>
          <DraftReader />
          {prepared && reviewOpen && <ReviewTransaction />}
        </>
      );
    }
    const shell = (reviewOpen: boolean) => (
      <CommandShell scope={scope} route={{ kind: 'flow', action: 'send' }}>
        <AdmissionSend reviewOpen={reviewOpen} />
      </CommandShell>
    );
    const view = render(shell(true));
    fireEvent.click(screen.getByRole('button', { name: 'Prepare payment' }));
    fireEvent.click(screen.getByTestId('send-review-submit'));
    await waitFor(() => expect(initiateMock).toHaveBeenCalledTimes(1));
    expect(confirmMock).toHaveBeenCalledTimes(1);
    view.rerender(shell(false));
    view.rerender(shell(true));
    await waitFor(() => expect(screen.getByTestId('send-review-submit')).toBeDisabled());
    expect(initiateMock).toHaveBeenCalledTimes(1);
    expect(confirmMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      queued.resolve('tx-original');
      await queued.promise;
    });
    await waitFor(() =>
      expect(screen.getByTestId('redirect')).toHaveTextContent('/generating-transaction-full/tx-original')
    );
    expect(screen.queryByTestId('send-review-submit')).not.toBeInTheDocument();
    expect(screen.getByTestId('command-send-draft')).toBeEmptyDOMElement();
    expect(initiateMock).toHaveBeenCalledTimes(1);
    expect(confirmMock).toHaveBeenCalledTimes(1);
  });

  it.each(['agglayer', 'usdcx'] as const)(
    'resumes the pending Command %s review after Back and keeps its receipt when worker wake-up fails',
    async route => {
      mockDetectedChain = 'ethereum';
      mockFullPage = true;
      isExtensionMock.mockReturnValue(true);
      const bridge =
        route === 'agglayer'
          ? { tokenId: 'tok1', network: 'sepolia', metadata: VALID_TOKEN.metadata }
          : { tokenId: USDCX_FAUCET_ID_BECH32, network: 'arc-testnet', metadata: { symbol: 'USDCX', decimals: 6 } };
      const amount = '5.000001';
      const to = '0x1111111111111111111111111111111111111111';
      const reviewId = 'original-handoff';
      mockSearch = `amount=${amount}&to=${to}&tokenId=${bridge.tokenId}&network=${bridge.network}&route=${route}&commandReviewId=${reviewId}`;
      mockNativeMetadata = { symbol: 'USDCX', decimals: 6 };
      mockBalanceData = [{ ...VALID_TOKEN, tokenId: bridge.tokenId, metadata: bridge.metadata }];
      const queue = route === 'agglayer' ? initiateB2AggBridgeMock : jest.mocked(initiateUsdcxBurn);
      const queued = deferred<string>();
      queue.mockReturnValueOnce(queued.promise);
      requestSWMock.mockImplementationOnce(() => {
        throw new Error('worker unavailable');
      });
      const scope = { accountId: 'pubkey-1', network: 'devnet', rpcUrl: 'rpc' };
      function Session({ reviewOpen }: { reviewOpen: boolean }) {
        const drafts = useCommandDrafts();
        const [prepared, setPrepared] = useState(false);
        return (
          <>
            <button
              onClick={() => {
                drafts.writeDraft('send', {
                  amount,
                  recipientAddress: to,
                  tokenId: bridge.tokenId,
                  bridgeNetwork: bridge.network,
                  bridgeRoute: route,
                  reviewId
                });
                setPrepared(true);
              }}
            >
              Prepare payment
            </button>
            {prepared && reviewOpen && <ReviewTransaction />}
          </>
        );
      }
      const shell = (reviewOpen: boolean) => (
        <CommandShell scope={scope} route={{ kind: 'flow', action: 'send' }}>
          <Session reviewOpen={reviewOpen} />
        </CommandShell>
      );
      const view = render(shell(true));
      fireEvent.click(screen.getByRole('button', { name: 'Prepare payment' }));
      await waitFor(() => expect(screen.getByTestId('send-review-submit')).toBeEnabled());
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await waitFor(() => expect(queue).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole('button', { name: 'back' }));
      view.rerender(shell(false));
      view.rerender(shell(true));
      expect(screen.getByTestId('send-review-submit')).toBeDisabled();
      await act(async () => queued.resolve('original-bridge-row'));
      await waitFor(() =>
        expect(screen.getByTestId('redirect')).toHaveTextContent('/generating-transaction-full/original-bridge-row')
      );
      expect(requestSWMock).toHaveBeenCalledTimes(1);
      expect(queue).toHaveBeenCalledTimes(1);
      expect(confirmMock).toHaveBeenCalledTimes(1);
    }
  );

  it('aborts pending Command epoch admission when bridgeEpochSend returns without txId after Back and unmount', async () => {
    mockDetectedChain = 'ethereum';
    mockFullPage = true;
    const amount = '5';
    const to = '0x1111111111111111111111111111111111111111';
    const reviewId = 'epoch-no-tx';
    mockSearch = `amount=${amount}&to=${to}&tokenId=tok1&network=sepolia&route=epoch&commandReviewId=${reviewId}`;
    mockBalanceData = [VALID_TOKEN];
    mockEpochQuote = {
      ...reviewedEpochBinding,
      amount: '4.8',
      decimals: 6,
      loading: false,
      error: null,
      symbol: 'USDC'
    };
    const queued = deferred<{ txId?: string }>();
    bridgeEpochSendMock.mockReturnValueOnce(queued.promise as any);
    const scope = { accountId: 'pubkey-1', network: 'devnet', rpcUrl: 'rpc' };
    function Session({ reviewOpen }: { reviewOpen: boolean }) {
      const drafts = useCommandDrafts();
      const [prepared, setPrepared] = useState(false);
      return (
        <>
          <button
            onClick={() => {
              drafts.writeDraft('send', {
                amount,
                recipientAddress: to,
                tokenId: 'tok1',
                bridgeNetwork: 'sepolia',
                bridgeRoute: 'epoch',
                reviewId
              });
              setPrepared(true);
            }}
          >
            Prepare payment
          </button>
          {prepared && reviewOpen && <ReviewTransaction />}
        </>
      );
    }
    const shell = (reviewOpen: boolean) => (
      <CommandShell scope={scope} route={{ kind: 'flow', action: 'send' }}>
        <Session reviewOpen={reviewOpen} />
      </CommandShell>
    );
    const view = render(shell(true));
    fireEvent.click(screen.getByRole('button', { name: 'Prepare payment' }));
    await waitFor(() => expect(screen.getByTestId('send-review-submit')).toBeEnabled());
    fireEvent.click(screen.getByTestId('send-review-submit'));
    await waitFor(() => expect(bridgeEpochSendMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'back' }));
    view.rerender(shell(false));
    view.rerender(shell(true));
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    await act(async () => {
      queued.resolve({});
      await queued.promise;
    });
    await flush();
    await waitFor(() => expect(screen.getByTestId('send-review-submit')).toBeEnabled());
    expect(screen.queryByTestId('redirect')).not.toBeInTheDocument();
  });

  function ReviewSession({ recall }: { recall?: CommandSendRecall }) {
    const drafts = useCommandDrafts();
    const [open, setOpen] = useState(false);
    return (
      <>
        <button
          onClick={() => {
            if (!drafts.readDraft('send'))
              drafts.writeDraft('send', {
                amount: '7.123456',
                recipientAddress: '0xrecipient',
                tokenId: 'tok1',
                recall
              });
            setOpen(true);
          }}
        >
          Open review
        </button>
        <button onClick={() => setOpen(false)}>Leave review</button>
        <output data-testid="saved-review-input">{JSON.stringify(drafts.readDraft('send'))}</output>
        <output data-testid="saved-send-admission">{JSON.stringify(drafts.readSendAdmission())}</output>
        {open && <ReviewTransaction />}
      </>
    );
  }
  const reviewSession = (recall?: CommandSendRecall) => (
    <CommandDraftProvider scope={{ accountId: 'pubkey-1', network: 'devnet', rpcUrl: 'rpc' }}>
      <FlowPresentationProvider value="command">
        <ReviewSession recall={recall} />
      </FlowPresentationProvider>
    </CommandDraftProvider>
  );
  const openSession = (recall?: CommandSendRecall, balancesLoaded = true) => {
    mockSearch = 'amount=7.123456&to=0xrecipient&tokenId=tok1';
    mockBalanceData = balancesLoaded ? [VALID_TOKEN] : undefined;
    const view = render(reviewSession(recall));
    fireEvent.click(screen.getByRole('button', { name: 'Open review' }));
    return view;
  };

  it('requires the existing spending-limit challenge in Command before any native send', async () => {
    setValidRoute();
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
    renderCommandReview();
    fireEvent.click(screen.getByTestId('send-review-submit'));
    await waitFor(() => expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument());
    expect(confirmMock).not.toHaveBeenCalled();
    expect(initiateMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' }));
    await waitFor(() =>
      expect(initiateMock).toHaveBeenCalledWith(
        'pubkey-1',
        '0xrecipient',
        'tok1',
        'private',
        12345n,
        999,
        false,
        expect.objectContaining({ accountId: 'pubkey-1', revision: 'revision-1' })
      )
    );
  });

  it('does not start a send after the account changes while admission is pending', async () => {
    setValidRoute();
    const pending = deferred();
    mockWalletStoreState.assessSpendingLimit.mockReturnValue(pending.promise);
    const view = renderCommandReview();
    fireEvent.click(screen.getByTestId('send-review-submit'));
    mockPublicKey = 'another-account';
    view.rerender(
      <CommandDraftProvider scope={{ accountId: 'another-account', network: 'devnet', rpcUrl: 'rpc' }}>
        <FlowPresentationProvider value="command">
          <DraftReader />
          <ReviewTransaction />
        </FlowPresentationProvider>
      </CommandDraftProvider>
    );
    await act(async () => pending.resolve());
    expect(initiateMock).not.toHaveBeenCalled();
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it.each(['network', 'RPC'] as const)(
    'refuses a pending real review admission after %s changes and does not revive its draft on return',
    async kind => {
      mockSearch = 'amount=7.123456&to=0xrecipient&tokenId=tok1';
      mockBalanceData = [VALID_TOKEN];
      const pending = deferred();
      mockWalletStoreState.assessSpendingLimit.mockReturnValue(pending.promise);
      const scope = { accountId: 'pubkey-1', network: 'devnet', rpcUrl: 'rpc' };
      const review = (nextScope: typeof scope) => (
        <CommandDraftProvider scope={nextScope}>
          <FlowPresentationProvider value="command">
            <DraftReader />
            <ReviewSession />
          </FlowPresentationProvider>
        </CommandDraftProvider>
      );
      const view = render(review(scope));
      fireEvent.click(screen.getByRole('button', { name: 'Open review' }));
      expect(screen.getByTestId('command-send-draft')).toHaveTextContent('7.123456');
      fireEvent.click(screen.getByTestId('send-review-submit'));
      if (kind === 'network') mockReviewNetwork = 'testnet';
      else mockReviewRpcUrl = 'https://another-rpc.example';
      view.rerender(review({ ...scope, [kind === 'network' ? 'network' : 'rpcUrl']: 'changed' }));
      await act(async () => pending.resolve());
      expect(initiateMock).not.toHaveBeenCalled();
      expect(confirmMock).not.toHaveBeenCalled();
      mockReviewNetwork = 'devnet';
      mockReviewRpcUrl = 'https://rpc.review.example';
      view.rerender(review(scope));
      expect(screen.getByTestId('command-send-draft')).toBeEmptyDOMElement();
      expect(initiateMock).not.toHaveBeenCalled();
    }
  );

  it('does not submit or resurrect a real pending review draft across account A → B → A', async () => {
    setValidRoute();
    const pending = deferred();
    mockWalletStoreState.assessSpendingLimit.mockReturnValue(pending.promise);
    function PreparedReview() {
      const { writeDraft } = useCommandDrafts();
      const [ready, setReady] = useState(false);
      return (
        <>
          <button
            type="button"
            onClick={() => {
              writeDraft('send', { amount: '5', recipientAddress: '0xrecipient', tokenId: 'tok1' });
              setReady(true);
            }}
          >
            Prepare review
          </button>
          <DraftReader />
          {ready && <ReviewTransaction />}
        </>
      );
    }
    const review = (accountId: string) => (
      <CommandShell
        key={accountId}
        scope={{ accountId, network: 'devnet', rpcUrl: 'rpc' }}
        route={{ kind: 'flow', action: 'send' }}
      >
        <PreparedReview />
      </CommandShell>
    );
    const view = render(review('pubkey-1'));
    fireEvent.click(screen.getByRole('button', { name: 'Prepare review' }));
    expect(screen.getByTestId('command-send-draft')).toHaveTextContent('0xrecipient');
    fireEvent.click(screen.getByTestId('send-review-submit'));
    mockPublicKey = 'account-b';
    view.rerender(review('account-b'));
    expect(screen.getByTestId('command-send-draft')).toBeEmptyDOMElement();
    mockPublicKey = 'pubkey-1';
    view.rerender(review('pubkey-1'));
    await act(async () => pending.resolve());
    expect(screen.getByTestId('command-send-draft')).toBeEmptyDOMElement();
    expect(initiateMock).not.toHaveBeenCalled();
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('keeps the original Command row after an optional worker nudge throws', async () => {
    setValidRoute();
    isExtensionMock.mockReturnValue(true);
    requestSWMock.mockImplementation(() => {
      throw new Error('worker nudge unavailable');
    });
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      renderCommandReview();
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await waitFor(() => expect(screen.getByTestId('redirect')).toHaveTextContent('/generating-transaction/tx-abc'));
      expect(requestSWMock).toHaveBeenCalledTimes(1);
      expect(initiateMock).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('send-review-submit')).not.toBeInTheDocument();
    } finally {
      error.mockRestore();
    }
  });

  it('releases a rejected local atomic Send queue so the same Command review can retry', async () => {
    setValidRoute();
    initiateMock.mockRejectedValueOnce(new Error('local queue rejected before insert'));
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      renderCommandReview();
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await waitFor(() => expect(initiateMock).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.getByTestId('send-review-submit')).toBeEnabled());
      expect(screen.getByTestId('review-error')).toHaveTextContent('local queue rejected before insert');
      expect(navigateMock).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await waitFor(() => expect(initiateMock).toHaveBeenCalledTimes(2));
      expect(confirmMock).toHaveBeenCalledTimes(2);
      expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/tx-abc', 'replacestate');
    } finally {
      error.mockRestore();
    }
  });

  it('refuses a stale Command-authored review link after its in-memory handoff is gone', () => {
    setValidRoute();
    mockSearch += '&commandReviewId=old-handoff';
    renderCommandReview();
    expect(screen.getByTestId('redirect')).toHaveTextContent('/send');
    expect(screen.queryByTestId('send-review-submit')).not.toBeInTheDocument();
    expect(initiateMock).not.toHaveBeenCalled();
  });

  it('accepts a matching live Command handoff but not its link after the provider unmounts', () => {
    setValidRoute();
    mockSearch += '&commandReviewId=matching-handoff';
    function AuthoredReview({ reviewId = 'matching-handoff' }: { reviewId?: string }) {
      const { writeDraft } = useCommandDrafts();
      const [ready, setReady] = useState(false);
      return (
        <>
          <button
            type="button"
            onClick={() => {
              writeDraft('send', {
                amount: '5',
                recipientAddress: '0xrecipient',
                tokenId: 'tok1',
                reviewId
              });
              setReady(true);
            }}
          >
            Prepare review
          </button>
          {ready && <ReviewTransaction />}
        </>
      );
    }
    const view = render(
      <CommandShell
        scope={{ accountId: 'pubkey-1', network: 'devnet', rpcUrl: 'rpc' }}
        route={{ kind: 'flow', action: 'send' }}
      >
        <AuthoredReview />
      </CommandShell>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Prepare review' }));
    expect(screen.queryByTestId('redirect')).not.toBeInTheDocument();
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    view.unmount();
    const other = render(
      <CommandShell
        scope={{ accountId: 'pubkey-1', network: 'devnet', rpcUrl: 'rpc' }}
        route={{ kind: 'flow', action: 'send' }}
      >
        <AuthoredReview reviewId="different-handoff" />
      </CommandShell>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Prepare review' }));
    expect(screen.getByTestId('redirect')).toHaveTextContent('/send');
    other.unmount();
    renderCommandReview();
    expect(screen.getByTestId('redirect')).toHaveTextContent('/send');
    expect(initiateMock).not.toHaveBeenCalled();
  });

  it('allows a newly prepared Command draft with identical terms after the original row was admitted', async () => {
    openSession({ kind: 'never' });
    fireEvent.click(screen.getByTestId('send-review-submit'));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(initiateMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('redirect')).toHaveTextContent('/generating-transaction/tx-abc'));
    expect(screen.getByTestId('saved-review-input')).toBeEmptyDOMElement();
    expect(initiateMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Leave review' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open review' }));
    expect(screen.queryByTestId('redirect')).not.toBeInTheDocument();
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    fireEvent.click(screen.getByTestId('send-review-submit'));
    await waitFor(() => expect(initiateMock).toHaveBeenCalledTimes(2));
    expect(confirmMock).toHaveBeenCalledTimes(2);
  });

  it('abandons a pending review on lock/remount without reviving an old draft or submitting', async () => {
    const pending = deferred();
    mockWalletStoreState.assessSpendingLimit.mockReturnValue(pending.promise);
    const view = openSession();
    expect(screen.getByTestId('saved-review-input')).toHaveTextContent('7.123456');
    fireEvent.click(screen.getByTestId('send-review-submit'));
    view.unmount(); // Locked wallet removes the review and its draft provider.
    await act(async () => pending.resolve());
    renderCommandReview();
    expect(screen.getByTestId('command-send-draft')).toBeEmptyDOMElement();
    expect(initiateMock).not.toHaveBeenCalled();
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('restores public and Never across review Back without retaining authorization', async () => {
    openSession();
    fireEvent.click(screen.getByTestId('transfer-type-pick-public'));
    fireEvent.click(screen.getByTestId('recall-pick-never'));
    expect(screen.getByTestId('saved-review-input')).toHaveTextContent('"kind":"never"');
    fireEvent.click(screen.getByRole('button', { name: 'Leave review' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open review' }));
    // Command keeps its button; only the standalone review confirms with a swipe.
    expect(screen.getByTestId('send-review-submit')).toHaveTextContent('sendPublicly');
    await openAdvancedOptions();
    expect(screen.queryByTestId('review-advanced-options-summary')).not.toBeInTheDocument();
    expect(screen.getByTestId('review-row-expiration')).toHaveTextContent('never');
    fireEvent.click(screen.getByTestId('send-review-submit'));
    await waitFor(() =>
      expect(initiateMock).toHaveBeenCalledWith('pubkey-1', '0xrecipient', 'tok1', 'public', 12345n, undefined, false)
    );
  });

  it('restores the literal custom date/time/relative blocks instead of the default seven days', async () => {
    openSession();
    fireEvent.click(screen.getByTestId('recall-pick-date'));
    fireEvent.click(screen.getByTestId('recall-pick-time'));
    fireEvent.click(screen.getByTestId('recall-pick-blocks'));
    expect(screen.getByTestId('saved-review-input')).toHaveTextContent('"blocks":"42"');
    fireEvent.click(screen.getByRole('button', { name: 'Leave review' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open review' }));
    expect(screen.getByTestId('recall-drawer')).toHaveAttribute('data-recall-time', '09:37');
    expect(screen.getByTestId('saved-review-input')).toHaveTextContent('"blocks":"42"');
    fireEvent.click(screen.getByTestId('send-review-submit'));
    await waitFor(() =>
      expect(initiateMock).toHaveBeenCalledWith('pubkey-1', '0xrecipient', 'tok1', 'private', 12345n, 42, false)
    );
  });

  it('reprojects a user-picked calendar instant at the original queue edge after reopening', async () => {
    jest.useFakeTimers({ doNotFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
    try {
      jest.setSystemTime(new Date(2030, 0, 1, 12));
      openSession();
      dateTimeToRecallBlocksMock.mockClear().mockReturnValueOnce(42).mockReturnValue(20);
      await openAdvancedOptions();
      fireEvent.click(screen.getByTestId('review-row-expiration-open'));
      expect(screen.getByTestId('recall-drawer')).toHaveAttribute('data-open', 'true');
      fireEvent.click(screen.getByTestId('recall-pick-calendar'));
      expect(screen.getByTestId('recall-drawer')).toHaveAttribute('data-open', 'false');
      expect(dateTimeToRecallBlocksMock).toHaveBeenLastCalledWith(new Date(2030, 0, 3, 14));
      const pickedRecall = JSON.parse(screen.getByTestId('saved-review-input').textContent ?? '{}').recall;
      expect(pickedRecall).toBeDefined();
      const reviewedExpiration = screen.getByTestId('review-row-expiration').textContent;

      fireEvent.click(screen.getByRole('button', { name: 'Leave review' }));
      jest.setSystemTime(new Date(2030, 0, 2, 12));
      fireEvent.click(screen.getByRole('button', { name: 'Open review' }));
      expect(JSON.parse(screen.getByTestId('saved-review-input').textContent ?? '{}').recall).toEqual(pickedRecall);
      await openAdvancedOptions();
      const reopenedExpiration = screen.getByTestId('review-row-expiration').textContent;
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await waitFor(() => expect(initiateMock).toHaveBeenCalledTimes(1));
      expect(initiateMock).toHaveBeenLastCalledWith(
        'pubkey-1',
        '0xrecipient',
        'tok1',
        'private',
        12345n,
        20,
        false,
        undefined,
        undefined,
        new Date(2030, 0, 3, 14).toISOString()
      );
      expect(dateTimeToRecallBlocksMock).toHaveBeenLastCalledWith(new Date(2030, 0, 3, 14));
      expect(reopenedExpiration).toBe(reviewedExpiration);
      expect(reopenedExpiration).toMatch(/2030/);
      expect(reopenedExpiration).toMatch(/14:00|2:00/);
      expect(reopenedExpiration).toMatch(/estim/i);
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows fresh-review copy when calendar admission can no longer reserve a block', async () => {
    jest.useFakeTimers({ doNotFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
    try {
      jest.setSystemTime(new Date(2030, 0, 3, 13, 59, 59));
      openSession();
      dateTimeToRecallBlocksMock.mockReturnValue(1);
      initiateMock.mockRejectedValueOnce(new CalendarRecallReviewRequiredError());
      await openAdvancedOptions();
      fireEvent.click(screen.getByTestId('review-row-expiration-open'));
      fireEvent.click(screen.getByTestId('recall-pick-calendar'));
      fireEvent.click(screen.getByTestId('send-review-submit'));

      expect(await screen.findByTestId('review-error')).toHaveTextContent('recallReviewChanged');
      expect(initiateMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('saved-send-admission')).toBeEmptyDOMElement();
    } finally {
      jest.useRealTimers();
    }
  });

  it('refuses a calendar instant expired during spending assessment before admission and permits a fresh choice', async () => {
    jest.useFakeTimers({ doNotFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
    try {
      jest.setSystemTime(new Date(2030, 0, 1, 12));
      const assessment = deferred<undefined>();
      mockWalletStoreState.assessSpendingLimit.mockReturnValueOnce(assessment.promise);
      openSession();
      await openAdvancedOptions();
      fireEvent.click(screen.getByTestId('review-row-expiration-open'));
      fireEvent.click(screen.getByTestId('recall-pick-calendar'));
      expect(screen.getByTestId('send-review-submit')).toBeEnabled();
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await waitFor(() => expect(mockWalletStoreState.assessSpendingLimit).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId('send-review-submit')).toBeDisabled();
      jest.setSystemTime(new Date(2030, 0, 4, 12));
      await act(async () => assessment.resolve(undefined));
      await waitFor(() => {
        if (!screen.queryByTestId('review-error') && initiateMock.mock.calls.length === 0)
          throw new Error('Assessment has not reached a terminal outcome');
      });
      expect(initiateMock).not.toHaveBeenCalled();
      expect(screen.getByTestId('saved-send-admission')).toBeEmptyDOMElement();
      expect(screen.getByTestId('review-error')).toHaveTextContent('recallTimeInPast');
      expect(screen.getByTestId('send-review-submit')).toBeDisabled();
      fireEvent.click(screen.getByTestId('review-row-expiration-open'));
      fireEvent.click(screen.getByTestId('recall-pick-calendar'));
      expect(screen.getByTestId('send-review-submit')).toBeEnabled();
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await waitFor(() => expect(initiateMock).toHaveBeenCalledTimes(1));
    } finally {
      jest.useRealTimers();
    }
  });

  it('treats an explicit same-minute seven-day preset as calendar, not a new relative offset', async () => {
    jest.useFakeTimers({ doNotFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
    try {
      jest.setSystemTime(new Date(2030, 0, 1, 12));
      openSession();
      await openAdvancedOptions();
      fireEvent.click(screen.getByTestId('review-row-expiration-open'));
      expect(screen.getByTestId('recall-drawer')).toHaveAttribute('data-recall-time', '12:00');
      fireEvent.click(screen.getByTestId('recall-pick-same-preset'));
      expect(screen.getByTestId('saved-review-input')).toHaveTextContent('"kind":"calendar"');
      expect(screen.getByTestId('review-row-expiration')).toHaveTextContent('recallEstimated');
      expect(initiateMock).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('refuses a calendar instant expired while the spending-limit authorization is open', async () => {
    jest.useFakeTimers({ doNotFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
    try {
      jest.setSystemTime(new Date(2030, 0, 1, 12));
      mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
      openSession();
      await openAdvancedOptions();
      fireEvent.click(screen.getByTestId('review-row-expiration-open'));
      fireEvent.click(screen.getByTestId('recall-pick-calendar'));
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await waitFor(() => expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument());
      expect(initiateMock).not.toHaveBeenCalled();
      jest.setSystemTime(new Date(2030, 0, 4, 12));
      fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' }));
      await waitFor(() => expect(screen.getByTestId('review-error')).toHaveTextContent('recallTimeInPast'));
      expect(initiateMock).not.toHaveBeenCalled();
      expect(screen.getByTestId('saved-send-admission')).toBeEmptyDOMElement();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['Never', { kind: 'never' } as CommandSendRecall, 'never', undefined],
    [
      'custom',
      {
        kind: 'scheduled',
        date: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        time: '23:59',
        blocks: '42'
      } as CommandSendRecall,
      'expiresInSeconds',
      42
    ]
  ])(
    'keeps restored %s after late balance readiness without seeding the seven-day default',
    async (_name, recall, label, blocks) => {
      const view = openSession(recall, false);
      expect(screen.getByTestId('saved-review-input')).toHaveTextContent(`"kind":"${recall.kind}"`);
      mockBalanceData = [VALID_TOKEN];
      view.rerender(reviewSession(recall));
      await openAdvancedOptions();
      expect(screen.getByTestId('review-row-expiration')).toHaveTextContent(label);
      expect(screen.getByTestId('recall-drawer')).toHaveAttribute(
        'data-recall-time',
        recall.kind === 'scheduled' ? '23:59' : '12:00'
      );
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await waitFor(() =>
        expect(initiateMock).toHaveBeenCalledWith('pubkey-1', '0xrecipient', 'tok1', 'private', 12345n, blocks, false)
      );
      expect(dateTimeToRecallBlocksMock).not.toHaveBeenCalled();
    }
  );

  it('refuses an expired restored custom date until Never is explicitly reselected', () => {
    openSession({ kind: 'scheduled', date: new Date(0).toISOString(), time: '09:37', blocks: '42' });
    expect(screen.getByTestId('review-error')).toHaveTextContent('recallTimeInPast');
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    expect(initiateMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('recall-pick-never'));
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    expect(initiateMock).not.toHaveBeenCalled();
  });

  it('revalidates a Command deep link rather than trusting its missing network', () => {
    mockDetectedChain = 'ethereum';
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1';
    mockBalanceData = [VALID_TOKEN];
    renderCommandReview();
    expect(screen.queryByTestId('send-review-submit')).not.toBeInTheDocument();
    expect(bridgeEpochSendMock).not.toHaveBeenCalled();
  });

  it('rejects a review URL after its draft recipient was edited', () => {
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1';
    mockBalanceData = [VALID_TOKEN];
    function Seed() {
      const { writeDraft } = useCommandDrafts();
      const [ready, setReady] = useState(false);
      return (
        <>
          <button
            onClick={() => {
              writeDraft('send', { amount: '5', recipientAddress: '0xdifferent', tokenId: 'tok1' });
              setReady(true);
            }}
          >
            Edit recipient
          </button>
          {ready && <ReviewTransaction />}
        </>
      );
    }
    render(
      <CommandDraftProvider scope={{ accountId: 'pubkey-1', network: 'devnet', rpcUrl: 'rpc' }}>
        <FlowPresentationProvider value="command">
          <Seed />
        </FlowPresentationProvider>
      </CommandDraftProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit recipient' }));
    expect(screen.queryByTestId('send-review-submit')).not.toBeInTheDocument();
    expect(initiateMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Deep-link redirect guards
// ---------------------------------------------------------------------------
describe('USDCx burn review', () => {
  beforeEach(() => {
    mockDetectedChain = 'ethereum';
    mockNativeMetadata = { symbol: 'USDCX', decimals: 6 };
    mockBalanceData = [{ ...VALID_TOKEN, tokenId: USDCX_FAUCET_ID_BECH32, metadata: { symbol: 'USDCX', decimals: 6 } }];
    mockSearch = `amount=5.000001&to=0x1111111111111111111111111111111111111111&tokenId=${USDCX_FAUCET_ID_BECH32}&network=arc-testnet&route=usdcx`;
  });

  const balancePlaceholders = {
    empty: [],
    'native zero': [
      {
        ...VALID_TOKEN,
        tokenId: USDCX_FAUCET_ID_BECH32,
        metadata: { symbol: 'USDCX', decimals: 6 },
        balance: 0,
        balanceBaseUnits: '0'
      }
    ]
  };

  it.each(Object.entries(balancePlaceholders))(
    'keeps the %s pending balance placeholder on the USDCx burn review',
    async (_label, placeholder) => {
      const landedBalances = mockBalanceData;
      mockBalancesLoading = true;
      mockBalanceData = placeholder;
      const { rerender } = render(<ReviewTransaction />);
      await flush();

      expect(screen.queryByTestId('redirect')).not.toBeInTheDocument();
      expect(screen.getByTestId('send-review-submit')).toBeDisabled();
      expect(screen.queryByTestId('review-error')).not.toBeInTheDocument();

      // A disabled button suppresses click events, so invoke the handler itself.
      expect(mockReviewSubmit).toEqual(expect.any(Function));
      await act(async () => {
        await mockReviewSubmit?.();
      });
      expect(mockWalletStoreState.assessSpendingLimit).not.toHaveBeenCalled();
      expect(confirmMock).not.toHaveBeenCalled();
      expect(initiateUsdcxBurn).not.toHaveBeenCalled();

      mockBalancesLoading = false;
      mockBalanceData = landedBalances;
      rerender(<ReviewTransaction />);
      await flush();

      expect(screen.queryByTestId('redirect')).not.toBeInTheDocument();
      expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    }
  );

  it.each(['compact', 'command'] as const)(
    'offers balance retry after a failed initial USDCx read in %s review',
    async presentation => {
      const landedBalances = mockBalanceData;
      mockBalancesLoading = true;
      mockBalanceData = [];
      const review = () => (
        <FlowPresentationProvider value={presentation}>
          <ReviewTransaction />
        </FlowPresentationProvider>
      );
      const { rerender } = render(review());
      await flush();
      expect(screen.queryByText('tokenDetailBalanceUnavailable')).not.toBeInTheDocument();

      mockBalanceReadFailed = true;
      rerender(review());
      await flush();
      expect(screen.queryByTestId('redirect')).not.toBeInTheDocument();
      expect(screen.getByTestId('send-review-submit')).toBeDisabled();
      expect(screen.getByText('tokenDetailBalanceUnavailable')).toBeInTheDocument();
      const retry = screen.getByRole('button', { name: 'retry' });
      fireEvent.click(retry);
      expect(mockRetryBalanceRead).toHaveBeenCalledTimes(1);
      expect(initiateUsdcxBurn).not.toHaveBeenCalled();

      mockBalanceReadInFlight = true;
      rerender(review());
      await flush();
      expect(screen.getByRole('button', { name: 'retry' })).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'retry' }));
      expect(mockRetryBalanceRead).toHaveBeenCalledTimes(1);

      mockBalanceReadFailed = false;
      mockBalanceReadInFlight = false;
      mockBalancesLoading = false;
      mockBalanceData = landedBalances;
      rerender(review());
      await flush();
      expect(screen.queryByText('tokenDetailBalanceUnavailable')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'retry' })).not.toBeInTheDocument();
      expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    }
  );

  it.each(Object.entries(balancePlaceholders))(
    'redirects a loaded USDCx burn when the landed snapshot is %s',
    async (_label, placeholder) => {
      mockBalanceData = placeholder;
      render(<ReviewTransaction />);
      await flush();

      expect(screen.getByTestId('redirect').textContent).toBe('redirect:/send');
      expect(initiateUsdcxBurn).not.toHaveBeenCalled();
    }
  );

  it('submits the exact base-unit burn and shows Circle fee as varying, with no payout bound', async () => {
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByText('usdcxCircleWithdrawalNotice')).toBeInTheDocument();
    expect(screen.getByText('networkFeeMax')).toBeInTheDocument();
    expect(screen.getByText('0.000298 USDCX')).toBeInTheDocument();
    expect(useBurnFeeReserve).toHaveBeenCalledWith({ accountPublicKey: 'pubkey-1', destinationChainId: 5042002 });
    expect(screen.getByText('usdcxPayoutFeeVaries')).toBeInTheDocument();
    expect(screen.queryByTestId('usdcx-payout-net')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('send-review-submit'));
    await waitFor(() =>
      expect(initiateUsdcxBurn).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: 5_000_001n,
          faucetId: USDCX_FAUCET_ID_BECH32,
          destinationChainId: 5042002,
          destinationAddress: '0x1111111111111111111111111111111111111111',
          networkFeeBudget: {
            faucetId: USDCX_FAUCET_ID_BECH32,
            maxAmount: '298',
            scope: REVIEWED_BURN_FEE.scope
          }
        })
      )
    );
    expect(bridgeEpochSend).not.toHaveBeenCalled();
    expect(initiateB2AggBridge).not.toHaveBeenCalled();
  });

  const unreviewable: [string, BurnFeeReserve][] = [
    ['pending', { status: 'pending' }],
    ['failed', { status: 'failed' }],
    ['wrong faucet', { ...REVIEWED_BURN_FEE, faucetId: 'other' }],
    [
      'stale source',
      { ...REVIEWED_BURN_FEE, scope: 'ac86888532e6c070013d6f92d90a251ff6e97b0fac34bb6819db27298ac309f4' }
    ]
  ];
  it.each(unreviewable)('does not confirm an unreviewable native fee quote %s', async (_label, estimate) => {
    mockBurnFeeReserve = estimate;
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    fireEvent.click(screen.getByTestId('send-review-submit'));
    expect(initiateUsdcxBurn).not.toHaveBeenCalled();
  });

  it('shows loading for a current measured fee awaiting native scale', async () => {
    mockNativeMetadata = null;
    mockBalancesLoading = true;
    mockBalanceData = [PROVISIONAL_USDCX_BALANCE];
    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    expect(screen.queryByText('usdcxBurnFeeUnavailable')).not.toBeInTheDocument();
    expect(screen.getByText('loading', { selector: '[role="status"]' })).toBeInTheDocument();
    expect(screen.queryByText('0.000298 USDCX')).not.toBeInTheDocument();
  });

  it.each(unreviewable.slice(2))(
    'shows an unreviewable %s fee as unavailable even while waiting for native scale',
    async (_label, estimate) => {
      mockNativeMetadata = null;
      mockBalancesLoading = true;
      mockBalanceData = [PROVISIONAL_USDCX_BALANCE];
      mockBurnFeeReserve = estimate;
      render(<ReviewTransaction />);
      await flush();

      expect(screen.getByText('usdcxBurnFeeUnavailable')).toBeInTheDocument();
      expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    }
  );

  it('does not confirm a native fee whose scale is unknown', async () => {
    mockNativeMetadata = null;
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
  });

  it('does not confirm a fee identity the synchronized SDK has not corroborated', async () => {
    mockNativeVerified = false;
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
  });

  it.each([
    ['base-sepolia', 84532],
    ['arbitrum-sepolia', 421614]
  ])('accepts a USDCx deep link targeting %s', async (network, chainId) => {
    mockSearch = mockSearch.replace('network=arc-testnet', `network=${network}`);
    render(<ReviewTransaction />);
    await flush();
    fireEvent.click(screen.getByTestId('send-review-submit'));
    await waitFor(() =>
      expect(initiateUsdcxBurn).toHaveBeenCalledWith(expect.objectContaining({ destinationChainId: chainId }))
    );
  });

  it('rejects a USDCx deep link targeting a network that is not a destination', async () => {
    mockSearch = mockSearch.replace('network=arc-testnet', 'network=mainnet');
    render(<ReviewTransaction />);
    await flush();
    expect(screen.queryByTestId('send-review-submit')).not.toBeInTheDocument();
    expect(initiateUsdcxBurn).not.toHaveBeenCalled();
  });

  it('disables submission below the minimum burn, naming it', async () => {
    mockBurnMinimum = 1_000_000n;
    mockSearch = mockSearch.replace('amount=5.000001', 'amount=0.999999');
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByText('1 USDCx')).toBeInTheDocument();
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    expect(screen.getByTestId('review-error')).toHaveTextContent('usdcxBelowMinimumBurn|1');
  });

  it('accepts a burn at the minimum', async () => {
    mockBurnMinimum = 1_000_000n;
    mockSearch = mockSearch.replace('amount=5.000001', 'amount=1');
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
  });

  describe('testnet Circle withdrawals to Ethereum Sepolia', () => {
    const quote = jest.mocked(quoteBridgeTransfer);
    function priced(request: QuoteRequest, received = '0.500001'): TransferQuote {
      return bindTransferQuote(request, {
        kind: 'withdrawal',
        fee: '2.499999',
        received,
        validity: { kind: 'time', expiresAt: Date.now() + 60_000 }
      });
    }
    function balance(units: string, capturedAt = Date.now()) {
      mockBalanceData = [
        {
          tokenId: USDCX_FAUCET_ID_BECH32,
          metadata: { symbol: 'USDCx', decimals: 6 },
          balance: Number(units) / 1_000_000,
          balanceBaseUnits: units
        }
      ];
      tagBalanceSnapshot(
        mockBalanceData,
        {
          network: 'testnet',
          effectiveNetwork: 'testnet',
          rpcUrl: mockReviewRpcUrl,
          accountNonce: '3',
          capturedAt
        },
        'pubkey-1'
      );
    }
    beforeEach(() => {
      mockReviewNetwork = 'testnet';
      mockNativeMetadata = { symbol: 'USDCx', decimals: 6 };
      mockSearch = mockSearch.replace('amount=5.000001', 'amount=3').replace('network=arc-testnet', 'network=sepolia');
      balance('3000298');
      quote.mockImplementation(async request => priced(request));
    });

    async function expectSubmissionBlocked(message: string) {
      render(<ReviewTransaction />);
      await flush();
      expect(screen.getByRole('alert')).toHaveTextContent(message);
      expect(screen.getByTestId('send-review-submit')).toBeDisabled();
      const submit = mockReviewSubmit;
      if (!submit) throw new Error('Missing review submit handler');
      await act(async () => submit());
      expect(mockWalletStoreState.assessSpendingLimit).not.toHaveBeenCalled();
      expect(initiateUsdcxBurn).not.toHaveBeenCalled();
    }

    it.each([
      ['2.83', 'usdcxBelowMinimumBurn|3'],
      ['2.9999999', 'usdcxInvalidAmount']
    ])('refuses a %s URL even if a caller bypasses the disabled button', async (amount, error) => {
      mockSearch = mockSearch.replace('amount=3', 'amount=' + amount);
      await expectSubmissionBlocked(error);
      expect(quote).not.toHaveBeenCalled();
    });

    it.each(['compact', 'command'] as const)(
      'discloses the mobile Guardian key restriction before %s confirmation even at 5 USDCx',
      async presentation => {
        mockAccountType = WalletType.Guardian;
        mockSearch = mockSearch.replace('amount=3', 'amount=5');
        balance('5000298');
        quote.mockImplementation(async request => priced(request, '2.500001'));
        const review = () => (
          <FlowPresentationProvider value={presentation}>
            <ReviewTransaction />
          </FlowPresentationProvider>
        );
        const view = render(review());
        await flush();
        expect(screen.queryByText('usdcxSepoliaGuardianNotice')).not.toBeInTheDocument();
        expect(screen.getByTestId('send-review-submit')).toBeEnabled();

        mockIsMobile = true;
        view.rerender(review());
        await flush();
        expect(screen.getByText('usdcxSepoliaGuardianNotice')).toBeVisible();
        // Account type alone cannot distinguish a native key from a software key.
        expect(screen.getByTestId('send-review-submit')).toBeEnabled();
        expect(initiateUsdcxBurn).not.toHaveBeenCalled();
      }
    );

    it('does not request a quote or accept a swipe on mobile until the balance snapshot is fresh', async () => {
      mockIsMobile = true;
      balance('3000298', Date.now() - 60_000);
      const view = render(<ReviewTransaction />);
      await flush();
      expect(screen.getByTestId('send-review-submit')).toBeDisabled();
      expect(quote).not.toHaveBeenCalled();
      expect(screen.getByTestId('review-balance-retry')).toBeEnabled();
      balance('3000298');
      view.rerender(<ReviewTransaction />);
      await flush();
      expect(screen.getByTestId('usdcx-payout-net')).toHaveTextContent('0.500001 USDC');
      expect(screen.queryByText('usdcxSepoliaGuardianNotice')).not.toBeInTheDocument();
      expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    });

    it('invalidates immediately when the balance snapshot expires before the quote deadline', async () => {
      jest.useFakeTimers();
      try {
        // Offset capturedAt by 10s so expiry (t0 + 50s) does not align with the 15s poll interval.
        balance('3000298', Date.now() - 10_000);
        quote.mockImplementation(async request => ({
          ...priced(request),
          validity: { kind: 'time', expiresAt: Date.now() + 120_000 }
        }));
        render(<ReviewTransaction />);
        await flush();
        expect(screen.getByTestId('send-review-submit')).toBeEnabled();
        expect(screen.getByTestId('usdcx-payout-net')).toHaveTextContent('0.500001 USDC');

        act(() => jest.advanceTimersByTime(49_999));
        expect(screen.getByTestId('send-review-submit')).toBeEnabled();
        expect(screen.getByTestId('usdcx-payout-net')).toHaveTextContent('0.500001 USDC');

        act(() => jest.advanceTimersByTime(1));
        expect(screen.getByTestId('send-review-submit')).toBeDisabled();
        expect(screen.queryByTestId('usdcx-payout-net')).not.toBeInTheDocument();
        expect(screen.getByTestId('review-balance-retry')).toBeEnabled();
        expect(screen.getByRole('alert')).toHaveTextContent('tokenDetailBalanceUnavailable');
      } finally {
        jest.useRealTimers();
      }
    });

    it('removes expired terms even when the proof of balance is newer', async () => {
      jest.useFakeTimers();
      try {
        balance('3000298');
        const view = render(<ReviewTransaction />);
        await flush();
        expect(screen.getByTestId('send-review-submit')).toBeEnabled();
        act(() => jest.advanceTimersByTime(59_999));
        balance('3000298');
        view.rerender(<ReviewTransaction />);
        expect(screen.getByTestId('send-review-submit')).toBeEnabled();
        act(() => jest.advanceTimersByTime(1));
        expect(screen.getByTestId('send-review-submit')).toBeDisabled();
        expect(screen.queryByTestId('usdcx-payout-net')).not.toBeInTheDocument();
        expect(screen.getByTestId('review-quote-retry')).toBeEnabled();
        expect(quote).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it.each([
      ['3000000', 'amountMustBeLessThanBalance'],
      ['3000298.0', 'tokenDetailBalanceUnavailable']
    ])('refuses %s balance units and explains why', async (units, message) => {
      balance(units);
      await expectSubmissionBlocked(message);
      expect(quote).not.toHaveBeenCalled();
    });

    it('keeps Command Send spending authorization with the reviewed operation', async () => {
      mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
      render(
        <FlowPresentationProvider value="command">
          <ReviewTransaction />
        </FlowPresentationProvider>
      );
      await flush();
      fireEvent.click(screen.getByTestId('send-review-submit'));
      fireEvent.click(await screen.findByRole('button', { name: 'authorize-limit' }));
      await waitFor(() =>
        expect(initiateUsdcxBurn).toHaveBeenCalledWith(
          expect.objectContaining({
            operation: expect.objectContaining({ operationId: expect.any(String) }),
            spendingLimitAuthorization: expect.objectContaining({ id: 'authorization-1' })
          })
        )
      );
    });

    it.each(['offline', 'invalid total'])('blocks spending on a payout quote failure (%s)', async reason => {
      if (reason === 'offline') quote.mockRejectedValueOnce(new Error('offline'));
      else quote.mockImplementationOnce(async request => priced(request, '1'));
      await expectSubmissionBlocked('usdcxPayoutQuoteUnavailable');
      expect(quote).toHaveBeenCalledTimes(1);
    });

    it('discards a late quote after locking and requires fresh terms on return', async () => {
      const delayed = deferred<TransferQuote>();
      quote.mockReturnValueOnce(delayed.promise);
      const view = render(<ReviewTransaction />);
      await flush();
      expect(quote).toHaveBeenCalledTimes(1);
      mockWalletStoreState.status = WalletStatus.Locked;
      view.rerender(<ReviewTransaction />);
      await act(async () => delayed.resolve(priced(quote.mock.calls[0]![0])));
      expect(screen.getByTestId('send-review-submit')).toBeDisabled();
      expect(screen.queryByTestId('usdcx-payout-net')).not.toBeInTheDocument();
      mockWalletStoreState.status = WalletStatus.Ready;
      view.rerender(<ReviewTransaction />);
      await flush();
      expect(quote).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    });

    it('requires a current session even at the 5 USDCx proof fallback threshold', async () => {
      mockSearch = mockSearch.replace('amount=3', 'amount=5');
      balance('5000298');
      quote.mockImplementation(async request => priced(request, '2.500001'));
      render(<ReviewTransaction />);
      await flush();
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await waitFor(() => expect(initiateUsdcxBurn).toHaveBeenCalledTimes(1));
      const { checks, operation } = jest.mocked(initiateUsdcxBurn).mock.calls[0]![0];
      expect(operation?.review.quote?.received).toBe('2.500001');
      await expect(checks?.readCurrent()).resolves.toMatchObject({ amount: '5' });
      mockWalletStoreState.status = WalletStatus.Locked;
      expect(checks?.assertSessionCurrent).toThrow('usdcxPayoutQuoteUnavailable');
      mockWalletStoreState.status = WalletStatus.Ready;
      mockWalletStoreState.unlockId = 'unlock-2';
      expect(checks?.assertSessionCurrent).toThrow('usdcxPayoutQuoteUnavailable');
      await expect(checks?.readCurrent()).rejects.toThrow('usdcxPayoutQuoteUnavailable');
    });

    it('drops Command Send approval and requotes on same-account unlock without observing a locked render', async () => {
      mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
      const commandReview = () => (
        <FlowPresentationProvider value="command">
          <ReviewTransaction />
        </FlowPresentationProvider>
      );
      const view = render(commandReview());
      await flush();
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await flush();
      expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument();
      const delayed = deferred<TransferQuote>();
      quote.mockReturnValueOnce(delayed.promise);
      mockWalletStoreState.unlockId = 'unlock-2';
      view.rerender(commandReview());
      await flush();
      expect(quote).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
      expect(screen.queryByTestId('usdcx-payout-net')).not.toBeInTheDocument();
      expect(screen.getByTestId('send-review-submit')).toBeDisabled();
      await act(async () => delayed.resolve(priced(quote.mock.calls[1]![0])));
      expect(screen.getByTestId('send-review-submit')).toBeEnabled();
      expect(initiateUsdcxBurn).not.toHaveBeenCalled();
    });

    it('rechecks the wallet balance before submission even ahead of a render', async () => {
      render(<ReviewTransaction />);
      await flush();
      const submit = screen.getByTestId('send-review-submit');
      expect(submit).toBeEnabled();
      balance('3000000');
      fireEvent.click(submit);
      await flush();
      expect(initiateUsdcxBurn).not.toHaveBeenCalled();
      expect(screen.getByTestId('send-review-submit')).toBeDisabled();
      expect(screen.getByTestId('review-error')).toHaveTextContent('amountMustBeLessThanBalance');
    });

    it('invalidates and surfaces retry when the quote expires before the initial submit click', async () => {
      jest.useFakeTimers();
      try {
        balance('3000298');
        render(<ReviewTransaction />);
        await flush();
        const submit = screen.getByTestId('send-review-submit');
        expect(submit).toBeEnabled();
        jest.setSystemTime(Date.now() + 60_000);
        balance('3000298');
        fireEvent.click(submit);
        await flush();
        expect(mockWalletStoreState.assessSpendingLimit).not.toHaveBeenCalled();
        expect(initiateUsdcxBurn).not.toHaveBeenCalled();
        expect(screen.getByTestId('send-review-submit')).toBeDisabled();
        expect(screen.queryByTestId('usdcx-payout-net')).not.toBeInTheDocument();
        expect(screen.getByTestId('review-error')).toHaveTextContent('usdcxPayoutQuoteUnavailable');
        expect(screen.getByTestId('review-quote-retry')).toBeEnabled();
      } finally {
        jest.useRealTimers();
      }
    });

    it.each([
      ['usdcxBurnMinimumUnavailable', undefined, 'usdcxBurnMinimumUnavailable'],
      ['usdcxBelowMinimumBurn', { amount: '4' }, 'usdcxBelowMinimumBurn|4']
    ] satisfies [string, { amount: string } | undefined, string][])(
      'retains the specific faucet refusal %s before Circle can quote',
      async (id, values, expected) => {
        quote.mockRejectedValueOnce(new UsdcxBurnError(id, values));
        await expectSubmissionBlocked(expected);
        expect(quote).toHaveBeenCalledTimes(1);
      }
    );

    it('localizes a provider refusal without exposing raw submission details', async () => {
      jest.mocked(initiateUsdcxBurn).mockRejectedValueOnce(new Error('Circle withdrawal estimate changed'));
      render(<ReviewTransaction />);
      await flush();
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await flush();
      expect(screen.getByTestId('review-error')).toHaveTextContent('bridgeReviewChanged');
      expect(screen.getByTestId('send-review-submit')).toBeDisabled();
      expect(screen.getByTestId('review-quote-retry')).toBeEnabled();
    });

    it('requires a new review after the burn owner rejects changed quote terms', async () => {
      jest.mocked(initiateUsdcxBurn).mockRejectedValueOnce(new UsdcxBurnError('usdcxPayoutQuoteUnavailable'));
      render(<ReviewTransaction />);
      await flush();
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await flush();
      expect(screen.getByTestId('send-review-submit')).toBeDisabled();
      quote.mockImplementation(async request => ({
        ...priced(request, '0.500002'),
        fee: '2.499998'
      }));
      fireEvent.click(screen.getByTestId('review-quote-retry'));
      await flush();
      expect(screen.getByTestId('usdcx-payout-net')).toHaveTextContent('0.500002 USDC');
      expect(initiateUsdcxBurn).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    });

    it('drops the original spending challenge if the recipient changes before authorization', async () => {
      mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
      const view = render(<ReviewTransaction />);
      await flush();
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await flush();
      expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument();
      mockSearch = mockSearch.replace(accounts.evmAddress, '0x' + '2'.repeat(40));
      view.rerender(<ReviewTransaction />);
      await flush();
      expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
      expect(initiateUsdcxBurn).not.toHaveBeenCalled();
    });

    it('keeps the Sepolia quote active across rerenders with a fresh equivalent fee reserve', async () => {
      const pending = deferred<TransferQuote>();
      let capturedSignal: AbortSignal | undefined;
      let capturedRequest: QuoteRequest | undefined;
      quote.mockImplementationOnce((request, signal) => {
        capturedRequest = request;
        capturedSignal = signal;
        return pending.promise;
      });
      const view = render(<ReviewTransaction />);
      await flush();
      expect(quote).toHaveBeenCalledTimes(1);
      mockBurnFeeReserve = { ...REVIEWED_BURN_FEE };
      view.rerender(<ReviewTransaction />);
      await flush();
      expect(quote).toHaveBeenCalledTimes(1);
      expect(capturedSignal?.aborted).toBe(false);
      await act(async () => pending.resolve(priced(capturedRequest!)));
      await flush();
      expect(screen.getByTestId('send-review-submit')).toBeEnabled();
      mockBurnFeeReserve = { ...REVIEWED_BURN_FEE };
      view.rerender(<ReviewTransaction />);
      await flush();
      expect(quote).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    });

    it('vetoes expiry during spending admission and surfaces quote retry', async () => {
      jest.useFakeTimers();
      try {
        balance('3000298');
        const pending = deferred<undefined>();
        mockWalletStoreState.assessSpendingLimit.mockReturnValueOnce(pending.promise);
        render(<ReviewTransaction />);
        await flush();
        const submit = screen.getByTestId('send-review-submit');
        expect(submit).toBeEnabled();
        fireEvent.click(submit);
        expect(mockWalletStoreState.assessSpendingLimit).toHaveBeenCalledTimes(1);
        jest.setSystemTime(Date.now() + 60_000);
        balance('3000298');
        await act(async () => pending.resolve(undefined));
        expect(confirmMock).not.toHaveBeenCalled();
        expect(initiateUsdcxBurn).not.toHaveBeenCalled();
        expect(screen.getByTestId('send-review-submit')).toBeDisabled();
        expect(screen.queryByTestId('usdcx-payout-net')).not.toBeInTheDocument();
        expect(screen.getByTestId('review-error')).toHaveTextContent('usdcxPayoutQuoteUnavailable');
        expect(screen.getByTestId('review-quote-retry')).toBeEnabled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('vetoes a fee change during spending admission without submitting the stale quote', async () => {
      jest.useFakeTimers();
      try {
        balance('3000298');
        const pending = deferred<undefined>();
        mockWalletStoreState.assessSpendingLimit.mockReturnValueOnce(pending.promise);
        const view = render(<ReviewTransaction />);
        await flush();
        const submit = screen.getByTestId('send-review-submit');
        expect(submit).toBeEnabled();
        fireEvent.click(submit);
        expect(mockWalletStoreState.assessSpendingLimit).toHaveBeenCalledTimes(1);
        mockBurnFeeReserve = { ...REVIEWED_BURN_FEE, reserve: 297n };
        view.rerender(<ReviewTransaction />);
        await act(async () => pending.resolve(undefined));
        expect(confirmMock).not.toHaveBeenCalled();
        expect(initiateUsdcxBurn).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it('rejects precision that would otherwise silently round', async () => {
    mockSearch = mockSearch.replace('amount=5.000001', 'amount=5.0000001');
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    expect(screen.getByText('usdcxInvalidAmount')).toBeInTheDocument();
  });

  it.each([
    ['5.', 5_000_000n],
    ['5.0000000', 5_000_000n],
    ['5.5000000', 5_500_000n]
  ])(
    'accepts valid USDCx burn amount "%s" that AmountInput and SendManager allow',
    async (amount, expectedBaseUnits) => {
      mockSearch = mockSearch.replace('amount=5.000001', `amount=${amount}`);
      render(<ReviewTransaction />);
      await flush();
      expect(screen.queryByText('usdcxInvalidAmount')).not.toBeInTheDocument();
      expect(screen.getByTestId('send-review-submit')).toBeEnabled();
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await waitFor(() =>
        expect(initiateUsdcxBurn).toHaveBeenCalledWith(expect.objectContaining({ amount: expectedBaseUnits }))
      );
    }
  );

  it('parses leading-dot USDCx burn amount ".5" instead of rejecting it as invalid', async () => {
    mockBurnMinimum = 1_000_000n;
    mockSearch = mockSearch.replace('amount=5.000001', 'amount=.5');
    render(<ReviewTransaction />);
    await flush();
    expect(screen.queryByText('usdcxInvalidAmount')).not.toBeInTheDocument();
    expect(screen.getByTestId('review-error')).toHaveTextContent('usdcxBelowMinimumBurn|1');
  });

  it('trims padded EVM destination addresses before calling initiateUsdcxBurn', async () => {
    mockSearch = mockSearch.replace(
      'to=0x1111111111111111111111111111111111111111',
      'to=%200x1111111111111111111111111111111111111111%20'
    );
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    fireEvent.click(screen.getByTestId('send-review-submit'));
    await waitFor(() =>
      expect(initiateUsdcxBurn).toHaveBeenCalledWith(
        expect.objectContaining({ destinationAddress: '0x1111111111111111111111111111111111111111' })
      )
    );
  });

  it('marks the withdrawal notice for the e2e harness', async () => {
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('usdcx-burn-notice')).toHaveTextContent('usdcxCircleWithdrawalNotice');
  });

  it('names the native fee asset in the burn fee row, never MIDEN', async () => {
    mockNativeMetadata = { symbol: 'USDCx', decimals: 6 };
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByText('usdcxSponsorshipFee|USDCx')).toBeInTheDocument();
  });

  it('rejects a deep link trying to burn a different faucet', async () => {
    mockBalanceData = [VALID_TOKEN];
    mockSearch = mockSearch.replace(USDCX_FAUCET_ID_BECH32, 'tok1');
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('redirect')).toBeInTheDocument();
    expect(initiateUsdcxBurn).not.toHaveBeenCalled();
  });

  it('names the allowance and the network a refused burn carries', async () => {
    jest
      .mocked(initiateUsdcxBurn)
      .mockRejectedValueOnce(
        new UsdcxBurnError('usdcxSendMoreThanPayoutFee', { amount: '0.1', network: 'Arc Testnet' })
      );
    render(<ReviewTransaction />);
    await flush();
    fireEvent.click(screen.getByTestId('send-review-submit'));
    await waitFor(() =>
      expect(screen.getByTestId('review-error')).toHaveTextContent('usdcxSendMoreThanPayoutFee|0.1|Arc Testnet')
    );
  });

  it('refuses a Sepolia URL on a network that does not match the testnet configuration', async () => {
    mockSearch = mockSearch.replace('network=arc-testnet', 'network=sepolia');
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('redirect')).toBeInTheDocument();
    expect(quoteBridgeTransfer).not.toHaveBeenCalled();
    expect(initiateUsdcxBurn).not.toHaveBeenCalled();
  });
});

describe('ReviewTransaction — redirect guards', () => {
  it('redirects to /send when required params are missing', async () => {
    mockSearch = ''; // no tokenId, empty amount, empty to
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('redirect').textContent).toBe('redirect:/send');
  });

  it('redirects when the amount is not greater than zero', async () => {
    mockSearch = 'amount=0&to=0xrecipient&tokenId=tok1';
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('redirect').textContent).toBe('redirect:/send');
  });

  it('redirects when the recipient address is invalid', async () => {
    mockSearch = 'amount=5&to=bad&tokenId=tok1';
    isValidMidenAddressMock.mockReturnValue(false);
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('redirect').textContent).toBe('redirect:/send');
  });

  it('redirects when a deep link tries to send to the current account', async () => {
    mockSearch = 'amount=5&to=pubkey-1&tokenId=tok1';
    mockBalanceData = [VALID_TOKEN];

    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByTestId('redirect').textContent).toBe('redirect:/send');
  });

  it('redirects when balances are loaded but the token id has no match', async () => {
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1';
    mockBalanceData = [{ ...VALID_TOKEN, tokenId: 'other' }];
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('redirect').textContent).toBe('redirect:/send');
  });

  it('redirects a same-chain review while a matching zero row is still loading', async () => {
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1';
    mockBalancesLoading = true;
    mockBalanceData = [{ ...VALID_TOKEN, balance: 0 }];
    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByTestId('redirect').textContent).toBe('redirect:/send');
  });

  it('redirects when the amount exceeds the token balance', async () => {
    mockSearch = 'amount=500&to=0xrecipient&tokenId=tok1';
    mockBalanceData = [VALID_TOKEN]; // balance 100 < 500
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('redirect').textContent).toBe('redirect:/send');
  });

  it('redirects when a typed base unit exceeds an 18-decimal token balance', async () => {
    mockSearch = 'amount=1.000000000000000001&to=0xrecipient&tokenId=tok1';
    mockBalanceData = [{ ...VALID_TOKEN, balance: 1, metadata: { ...VALID_TOKEN.metadata, decimals: 18 } }];
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('redirect').textContent).toBe('redirect:/send');
  });

  // Epoch and Agglayer settle on Sepolia alone; the send flow clears a non-USDCx token on these chains, and this is the
  // backstop for a link that skips the flow.
  it.each([
    ['arc-testnet', 'epoch'],
    ['base-sepolia', 'epoch'],
    ['arbitrum-sepolia', 'epoch'],
    ['arc-testnet', 'agglayer'],
    ['base-sepolia', 'agglayer'],
    ['arbitrum-sepolia', 'agglayer']
  ])('redirects a bridge link to %s on the %s route', async (network, route) => {
    mockDetectedChain = 'ethereum';
    mockSearch = `amount=5&to=0xrecipient&tokenId=tok1&network=${network}&route=${route}`;
    mockBalanceData = [VALID_TOKEN];
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('redirect').textContent).toBe('redirect:/send');
  });
});

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
describe('ReviewTransaction — rendering', () => {
  it('draws no fiat line for a token the price feed does not list, not the store $1 default', async () => {
    setValidRoute();
    mockBalanceData = [{ tokenId: 'tok1', metadata: { symbol: 'UNLISTED', decimals: 8 }, balance: 100, fiatPrice: 1 }];
    render(<ReviewTransaction />);
    await flush();

    const hero = within(screen.getByTestId('review-amount'));
    expect(hero.getByText('5 UNLISTED')).toBeInTheDocument();
    expect(hero.queryByText('approxFiatValue')).not.toBeInTheDocument();
  });

  it('values a swap token at the asset it stands for', async () => {
    // The document lists IETH, which testnet names Test iETH.
    mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
    mockSearch = `amount=5&to=0xrecipient&tokenId=${TEST_TOKEN_IETH.faucetId}`;
    mockBalanceData = [
      { tokenId: TEST_TOKEN_IETH.faucetId, metadata: { symbol: 'IETH', decimals: 8 }, balance: 10, fiatPrice: 0 }
    ];
    mockWalletStoreState.tokenPrices = { ETH: { price: 3, observedAt: Date.now() } };
    try {
      render(<ReviewTransaction />);
      await flush();

      const hero = within(screen.getByTestId('review-amount'));
      expect(hero.getByText('5 Test iETH')).toBeInTheDocument();
      expect(hero.getByText('approxFiatValue')).toBeInTheDocument();
    } finally {
      mockWalletStoreState.tokenPrices = { USDC: { price: 2 } };
    }
  });

  it('renders header, hero and detail rows, seeding the 7-day expiration', async () => {
    setValidRoute();
    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByRole('heading', { level: 1, name: 'reviewDetails' })).toBeInTheDocument();
    expect(screen.getByTestId('back-btn')).toBeInTheDocument();
    // The network is a plain value with its mark, not a chip; the fee has no inline note.
    expect(screen.getByTestId('network-logo')).toHaveAttribute('data-kind', 'miden');
    expect(screen.queryByText('networkFeeEstimateNote')).not.toBeInTheDocument();
    // The amount is inside the hero; the unquoted asset has no inferred fiat value.
    const hero = within(screen.getByTestId('review-amount'));
    expect(hero.getByText('5 MDN')).toBeInTheDocument();
    expect(screen.getByTestId('token-logo')).toHaveAttribute('data-faucet-id', VALID_TOKEN.tokenId);
    expect(hero.queryByText('approxFiatValue')).not.toBeInTheDocument();
    // Recipient row value shows the full address directly with no truncation or masking button label.
    const recipientRow = screen.getByTestId('review-row-to');
    expect(recipientRow).toHaveTextContent('0xrecipient');

    // Seeding effect ran -> recallDate seeded -> capitalized relative
    // label + reclaim note both present.
    // Advanced options starts closed, its summary naming the default transfer type and the window.
    await waitForExpirySeeded();
    expect(screen.getByTestId('review-advanced-options')).toHaveAttribute('data-open', 'false');
    expect(screen.getByTestId('review-advanced-options-summary').textContent).toMatch(/^private · In .+/);
    expect(screen.queryByTestId('review-row-expiration')).not.toBeInTheDocument();
    expect(screen.queryByTestId('review-row-transfer-type')).not.toBeInTheDocument();
    await openAdvancedOptions();
    expect(screen.getByTestId('review-row-transfer-type-open')).toBeInTheDocument();
    // The whole expiry row opens its sheet, and what happens after it opens from the row's (i).
    const expiration = within(screen.getByTestId('review-row-expiration'));
    expect(expiration.getByTestId('row-label')).toHaveTextContent('expires');
    expect(expiration.getByTestId('row-children').textContent).toMatch(/^In .+/);
    expect(expiration.getByTestId('review-row-expiration-open')).toBeInTheDocument();
    expect(screen.queryByText('recallReturnsNote 5 MDN')).not.toBeInTheDocument();
    fireEvent.click(expiration.getByTestId('review-recall-note'));
    expect(await screen.findByText('recallReturnsNote 5 MDN')).toBeInTheDocument();
    // Relative blocks-until-recall — no block height involved (#308).
    expect(dateTimeToRecallBlocksMock).toHaveBeenCalledWith(expect.any(Date));
  });

  it('shows a shortened recipient address and the full address in a bubble on tap', async () => {
    const longRecipient = 'mtst1qp0abcdefghijklmnopqrstuvwxyz0123456789';
    setValidRoute();
    mockSearch = `amount=5&to=${longRecipient}&tokenId=${VALID_TOKEN.tokenId}`;
    render(<ReviewTransaction />);
    await flush();
    const addr = screen.getByTestId('review-recipient-address');
    expect(addr).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('review-recipient-address-bubble')).not.toBeInTheDocument();
    fireEvent.click(addr);
    await flush();
    expect(addr).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('review-recipient-address-bubble')).toHaveTextContent(longRecipient);
  });

  it('renders with an undefined token when balances have not loaded (hero symbol empty)', async () => {
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1';
    mockBalanceData = undefined; // token undefined but tokenInvalid guard is skipped
    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByTestId('review-amount').textContent).toBe('5');

    // onSubmit early-returns because there is no token: nothing fires.
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });
    await flush();
    expect(confirmMock).not.toHaveBeenCalled();
    expect(initiateMock).not.toHaveBeenCalled();
  });

  it('invokes goBack from the header back button', async () => {
    setValidRoute();
    render(<ReviewTransaction />);
    await flush();

    fireEvent.click(screen.getByTestId('back-btn'));
    expect(goBackMock).toHaveBeenCalledTimes(1);
    // Back keeps the draft, so the form reopens with what was entered.
    expect(clearSendDraftMock).not.toHaveBeenCalled();
  });

  it('abandons the send from the header X: clears the draft, then goes home', async () => {
    setValidRoute();
    render(<ReviewTransaction />);
    await flush();

    fireEvent.click(screen.getByTestId('close-btn'));
    expect(clearSendDraftMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).toHaveBeenCalledWith('/');
    expect(clearSendDraftMock.mock.invocationCallOrder[0]).toBeLessThan(navigateMock.mock.invocationCallOrder[0]!);
  });

  it('opens the recall calendar drawer via the expiration Edit pill', async () => {
    setValidRoute();
    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByTestId('recall-drawer').getAttribute('data-open')).toBe('false');
    await openAdvancedOptions();
    expect(screen.getByTestId('review-row-expiration-open')).toHaveAttribute('aria-haspopup', 'dialog');
    fireEvent.click(screen.getByTestId('review-row-expiration-open'));
    await flush();
    expect(screen.getByTestId('recall-drawer').getAttribute('data-open')).toBe('true');
  });

  it.each([
    [40, 'expiresInSeconds'], // 40 blocks * 3s = 120s  (< 180 → seconds)
    [400, 'expiresInMinutes'] // 400 blocks * 3s = 1200s (< 1800 → minutes)
  ])('renders the precise expiration label derived from recallBlocks=%d', async (blocks, expectedLabel) => {
    // The label reads the relative recall offset (recallBlocks), NOT the picked
    // absolute instant, so it always matches the window the send will apply.
    dateTimeToRecallBlocksMock.mockReturnValue(blocks);
    setValidRoute();
    const { unmount } = render(<ReviewTransaction />);
    await flush();

    expect(screen.getByTestId('review-advanced-options-summary').textContent).toBe(`private · ${expectedLabel}`);
    await openAdvancedOptions();
    expect(within(screen.getByTestId('review-row-expiration')).getByText(expectedLabel)).toBeInTheDocument();
    unmount();
  });

  it('never shows "None" while a recall offset is attached (label derives from the offset, not the clock)', async () => {
    // recallBlocks set → P2IDE, so the note IS recallable — the label must surface
    // the window and never "None" (which would imply a plain P2ID). Being offset-
    // derived, it also can't count down to "None" or snap backwards as time passes.
    dateTimeToRecallBlocksMock.mockReturnValue(1); // 1 block * 3s = 3s window
    setValidRoute();
    const { unmount } = render(<ReviewTransaction />);
    await flush();
    await openAdvancedOptions();

    expect(screen.queryByText('none')).not.toBeInTheDocument();
    expect(screen.getByText('expiresInSeconds')).toBeInTheDocument();
    unmount();
  });

  it('renders the slow bridge route without a Miden expiration row', async () => {
    mockDetectedChain = 'ethereum';
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=agglayer';
    mockBalanceData = [VALID_TOKEN];

    render(<ReviewTransaction />);
    await flush();

    expect(screen.getAllByText('Sepolia').length).toBeGreaterThan(0);
    expect(screen.getByText('slow slowArrival')).toBeInTheDocument();
    expect(screen.queryByTestId('review-recall-note')).not.toBeInTheDocument();
    expect(dateTimeToRecallBlocksMock).not.toHaveBeenCalled();
    // A bridge has neither a transfer type nor an expiration, so nothing to fold away.
    expect(screen.queryByTestId('review-advanced-options')).not.toBeInTheDocument();
    expect(screen.queryByTestId('transfer-type-drawer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('review-public-notice')).not.toBeInTheDocument();
  });

  it('renders the fast bridge route loading state from the Epoch quote', async () => {
    mockDetectedChain = 'ethereum';
    mockEpochQuote = { amount: '4.8', loading: true, error: null, symbol: 'USDC' };
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
    mockBalanceData = [VALID_TOKEN];

    const { container } = render(<ReviewTransaction />);
    await flush();

    expect(screen.getByText('fast fastArrival')).toBeInTheDocument();
    expect(container.querySelector('[data-slot="skeleton"]')).toBeInTheDocument();
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
  });

  it.each([
    { amount: '4.8', decimals: 6, minimum: 4_800_000n },
    { amount: '1.000000000000000001', decimals: 18, minimum: 1_000_000_000_000_000_001n }
  ])(
    'passes the reviewed output in exact $decimals-decimal base units to Epoch before signing',
    async ({ amount, decimals, minimum }) => {
      mockDetectedChain = 'ethereum';
      mockEpochQuote = { ...reviewedEpochBinding, amount, decimals, loading: false, error: null, symbol: 'USDC' };
      mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
      mockBalanceData = [VALID_TOKEN];
      render(<ReviewTransaction />);
      await flush();
      await act(async () => {
        fireEvent.click(screen.getByTestId('send-review-submit'));
      });
      await flush();
      expect(bridgeEpochSendMock).toHaveBeenCalledWith(expect.objectContaining({ minimumOutputBaseUnits: minimum }));
    }
  );

  it('passes actual quote validity and token identity together with the reviewed positive floor', async () => {
    mockDetectedChain = 'ethereum';
    mockEpochQuote = {
      amount: '4.8',
      decimals: 6,
      address: '0x2222222222222222222222222222222222222222',
      validity: { kind: 'provider' },
      loading: false,
      error: null,
      symbol: 'USDC'
    };
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
    mockBalanceData = [VALID_TOKEN];
    render(<ReviewTransaction />);
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });
    await flush();
    expect(bridgeEpochSendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        minimumOutputBaseUnits: 4800000n,
        reviewedQuote: {
          validity: { kind: 'provider' },
          outputTokenDecimals: 6,
          outputTokenAddress: '0x2222222222222222222222222222222222222222'
        }
      })
    );
  });

  it.each<QuoteValidity | undefined>([undefined, { kind: 'time', expiresAt: 0 }])(
    'cannot authorize compact Epoch output without live provider validity case %#',
    async validity => {
      mockDetectedChain = 'ethereum';
      mockEpochQuote = {
        amount: '4.8',
        decimals: 6,
        address: '0x2222222222222222222222222222222222222222',
        validity,
        loading: false,
        error: null,
        symbol: 'USDC'
      };
      mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
      mockBalanceData = [VALID_TOKEN];
      render(<ReviewTransaction />);
      await flush();
      expect(screen.getByTestId('send-review-submit')).toBeDisabled();
      expect(bridgeEpochSendMock).not.toHaveBeenCalled();
    }
  );

  it('cannot authorize an Epoch output whose token precision is unresolved', async () => {
    mockDetectedChain = 'ethereum';
    mockEpochQuote = { amount: '4.8', loading: false, error: null, symbol: 'USDC' };
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
    mockBalanceData = [VALID_TOKEN];
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    expect(bridgeEpochSendMock).not.toHaveBeenCalled();
  });

  it.each([undefined, '0'])('cannot submit Epoch without a positive reviewed quote: %s', async amount => {
    mockDetectedChain = 'ethereum';
    mockEpochQuote = { amount, loading: false, error: null, symbol: 'USDC' };
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
    mockBalanceData = [VALID_TOKEN];
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    expect(bridgeEpochSendMock).not.toHaveBeenCalled();
  });

  // What arrives is the quote at most, so "you receive" rounds it down.
  it('rounds the Fast route quote down in "you receive", never up', async () => {
    mockDetectedChain = 'ethereum';
    mockEpochQuote = { amount: '10.655599', loading: false, error: null, symbol: 'USDC' };
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
    mockBalanceData = [VALID_TOKEN];

    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByText('≈ 10.65 Test Epoch USDC')).toBeInTheDocument();
  });

  it('uses the configured testnet label for the output token in "you receive"', async () => {
    mockDetectedChain = 'ethereum';
    mockEpochQuote = {
      amount: '2',
      loading: false,
      error: null,
      symbol: 'USDC.e',
      address: '0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefd69'
    };
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
    mockBalanceData = [VALID_TOKEN];

    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByText('≈ 2 Test Epoch USDC')).toBeInTheDocument();
  });

  it('shows a Fast Sepolia ETH or WETH output under its own symbol', async () => {
    mockDetectedChain = 'ethereum';
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
    mockBalanceData = [VALID_TOKEN];

    mockEpochQuote = { amount: '2', loading: false, error: null, symbol: 'ETH' };
    const eth = render(<ReviewTransaction />);
    await flush();
    expect(screen.getByText('≈ 2 ETH')).toBeInTheDocument();
    eth.unmount();

    mockEpochQuote = { amount: '2', loading: false, error: null, symbol: 'WETH' };
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByText('≈ 2 WETH')).toBeInTheDocument();
  });

  // 12.3450 separates the kinds: down reads 12.34 and up 12.35, so only an exact 12.345 is typed.
  // Agglayer carries the bridgeable token 1:1, so the line names the sent token, never the Fast route's USDC.
  it('shows the Slow route "you receive" as typed, in the sent token, without its trailing zero', async () => {
    mockDetectedChain = 'ethereum';
    mockSearch = 'amount=12.3450&to=0xrecipient&tokenId=tok1&network=sepolia&route=agglayer';
    mockBalanceData = [VALID_TOKEN];

    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByText('≈ 12.345 MDN')).toBeInTheDocument();
    expect(screen.queryByText(/12\.345 (USDC|Test Epoch USDC)/)).not.toBeInTheDocument();
  });

  describe('testnet bridge USDC label', () => {
    beforeEach(() => {
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
    });

    it('names the Fast route output by the testnet label in "you receive"', async () => {
      mockDetectedChain = 'ethereum';
      mockEpochQuote = { amount: '10.655599', loading: false, error: null, symbol: 'USDC' };
      mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
      mockBalanceData = [VALID_TOKEN];

      render(<ReviewTransaction />);
      await flush();

      expect(screen.getByText('≈ 10.65 Test Epoch USDC')).toBeInTheDocument();
    });

    it('names the Fast route output by the testnet label while the token read has not succeeded', async () => {
      mockBridgeSnapshot = { ...TEST_BRIDGE_CONFIG_SNAPSHOT, derived: null };
      mockDetectedChain = 'ethereum';
      mockEpochQuote = { amount: '10.655599', loading: false, error: null, symbol: 'USDC' };
      mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
      mockBalanceData = [VALID_TOKEN];

      render(<ReviewTransaction />);
      await flush();

      expect(screen.getByText('≈ 10.65 Test Epoch USDC')).toBeInTheDocument();
    });

    it('holds a review of another token while Testnet config is unavailable, without leaving it', async () => {
      mockBridgeSnapshot = { ...TEST_BRIDGE_CONFIG_SNAPSHOT, config: null, derived: null, status: 'loading' };
      setValidRoute(MIDEN_USDC_FAUCET);
      mockBalanceData = [{ ...VALID_TOKEN, tokenId: MIDEN_USDC_FAUCET, metadata: { symbol: 'USDC', decimals: 6 } }];
      render(<ReviewTransaction />);
      await flush();
      expect(screen.queryByTestId('redirect')).not.toBeInTheDocument();
      expect(screen.getByTestId('send-review-submit')).toBeDisabled();
      expect(screen.getByTestId('review-held-notice')).toHaveTextContent('sendTokenAvailabilityChecking');
      await act(async () => {
        fireEvent.click(screen.getByTestId('send-review-submit'));
      });
      await flush();
      expect(confirmMock).not.toHaveBeenCalled();
      expect(initiateSendTransaction).not.toHaveBeenCalled();
    });

    it('lets a native-asset review confirm while Testnet config is unavailable', async () => {
      mockBridgeSnapshot = { ...TEST_BRIDGE_CONFIG_SNAPSHOT, config: null, derived: null, status: 'loading' };
      setValidRoute(USDCX_FAUCET_ID_BECH32);
      render(<ReviewTransaction />);
      await flush();
      await waitForExpirySeeded();
      expect(screen.queryByTestId('redirect')).not.toBeInTheDocument();
      expect(screen.getByTestId('send-review-submit')).toBeEnabled();
      expect(screen.queryByTestId('review-held-notice')).not.toBeInTheDocument();
      await act(async () => {
        fireEvent.click(screen.getByTestId('send-review-submit'));
      });
      await flush();
      expect(initiateSendTransaction).toHaveBeenCalledWith(
        'pubkey-1',
        '0xrecipient',
        USDCX_FAUCET_ID_BECH32,
        'private',
        12345n,
        999,
        false
      );
    });

    it('redirects a retired Epoch USDC deep link to the new send flow', async () => {
      setValidRoute(MIDEN_USDC_FAUCET);
      mockBalanceData = [{ ...VALID_TOKEN, tokenId: MIDEN_USDC_FAUCET, metadata: { symbol: 'USDC', decimals: 6 } }];

      render(<ReviewTransaction />);
      await flush();

      expect(screen.getByTestId('redirect')).toHaveTextContent('/send');
      expect(screen.queryByTestId('send-review-submit')).not.toBeInTheDocument();
    });

    it('does not render a new recallable send for the retired faucet', async () => {
      setValidRoute(MIDEN_USDC_FAUCET);
      mockBalanceData = [{ ...VALID_TOKEN, tokenId: MIDEN_USDC_FAUCET, metadata: { symbol: 'USDC', decimals: 6 } }];

      render(<ReviewTransaction />);
      await flush();

      expect(screen.getByTestId('redirect')).toHaveTextContent('/send');
      expect(screen.queryByTestId('review-recall-note')).not.toBeInTheDocument();
    });
  });
});

// ---------------------------------------------------------------------------
// Submit pipeline
// ---------------------------------------------------------------------------
describe('ReviewTransaction — onSubmit', () => {
  const clickSubmit = async () => {
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });
    await flush();
  };

  it.each([
    ['same-chain', 'miden', ''],
    ['Epoch', 'ethereum', '&network=sepolia&route=epoch'],
    ['Agglayer', 'ethereum', '&network=sepolia&route=agglayer']
  ])('refuses a direct %s review URL with digits past token precision', async (_label, chain, suffix) => {
    const actualNumbers = jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers');
    stringToBigIntMock.mockImplementation(actualNumbers.stringToBigInt);
    mockDetectedChain = chain as 'miden' | 'ethereum';
    mockSearch = `amount=1.001&to=0xrecipient&tokenId=tok1${suffix}`;
    mockBalanceData = [{ ...VALID_TOKEN, metadata: { ...VALID_TOKEN.metadata, decimals: 2 } }];
    render(<ReviewTransaction />);
    await flush();

    expect(mockEpochQuoteArgs.amount).toBeUndefined();
    expect(screen.getByTestId('review-error')).toHaveTextContent('amountExceedsTokenDecimals');
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    await clickSubmit();
    expect(initiateMock).not.toHaveBeenCalled();
    expect(bridgeEpochSendMock).not.toHaveBeenCalled();
    expect(initiateB2AggBridgeMock).not.toHaveBeenCalled();
  });

  // This screen is reachable by URL and re-derives its own token, so it cannot
  // rely on the amount screen having refused. Every conversion below it runs
  // `stringToBigInt(amount, token.decimals)`: at the placeholder's guessed 6, a
  // "5" typed for an 18-decimal faucet authorises a transfer a trillion times
  // smaller than the one being confirmed, irreversibly.
  describe('a token whose scale never resolved', () => {
    beforeEach(() => {
      setValidRoute();
      mockBalanceData = [UNSCALED_TOKEN];
    });

    it('refuses to submit and says why, instead of converting by a guess', async () => {
      render(<ReviewTransaction />);
      await flush();

      await clickSubmit();

      expect(confirmMock).not.toHaveBeenCalled();
      expect(initiateMock).not.toHaveBeenCalled();
      expect(screen.getByTestId('review-error').textContent).toBe('unknownTokenScale');
    });

    it('disables the CTA rather than waiting for the press to reject it', async () => {
      render(<ReviewTransaction />);
      await flush();

      expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    });

    it('gives the CTA the send flow colour', async () => {
      mockBalanceData = [VALID_TOKEN];
      render(<ReviewTransaction />);
      await flush();

      expect(screen.getByTestId('send-review-submit')).toHaveAttribute('data-accent', 'send');
    });

    it('leaves an ordinary token CTA alone', async () => {
      mockBalanceData = [VALID_TOKEN];
      render(<ReviewTransaction />);
      await flush();

      expect(screen.getByTestId('send-review-submit')).not.toBeDisabled();
      expect(screen.queryByTestId('review-error')).not.toBeInTheDocument();
    });
  });

  it('runs the full private send pipeline (non-extension, popup route)', async () => {
    setValidRoute();
    render(<ReviewTransaction />);
    await flush();
    // Wait until the recall blocks have been seeded.
    await waitForExpirySeeded();

    await clickSubmit();

    expect(mockWalletStoreState.assessSpendingLimit).toHaveBeenCalledWith('pubkey-1', [
      { faucetId: 'tok1', amount: 12345n }
    ]);
    expect(confirmMock).toHaveBeenCalledWith('confirmSendReason', expect.any(Function));
    expect(mockWalletStoreState.setLastCompletedTxHash).toHaveBeenCalledWith(null);
    expect(initiateMock).toHaveBeenCalledWith('pubkey-1', '0xrecipient', 'tok1', 'private', 12345n, 999, false);
    expect(requestSWMock).not.toHaveBeenCalled();
    expect(clearSendDraftMock).toHaveBeenCalled();
    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/tx-abc', 'replacestate');
  });

  it('uses strict authentication instead of the ordinary confirmation for a spending-limit breach', async () => {
    setValidRoute();
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument();
    expect(screen.getByTestId('challenge-kind')).toHaveTextContent('assessment');
    expect(confirmMock).not.toHaveBeenCalled();
    expect(initiateMock).not.toHaveBeenCalled();

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' })));
    await flush();

    expect(initiateMock).toHaveBeenCalledWith(
      'pubkey-1',
      '0xrecipient',
      'tok1',
      'private',
      12345n,
      999,
      false,
      expect.objectContaining({
        id: 'authorization-1',
        accountId: 'pubkey-1',
        revision: 'revision-1'
      })
    );
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('discards an authorization for a different account instead of sending against it', async () => {
    // `SpendingLimitChallenge` always mints an authorization bound to the account its own
    // assessment named; this plants a forged/stale one directly to prove `runSameChainSend`
    // refuses it on its own, the same way the dApp custom-transaction gate refuses forged fields.
    setValidRoute();
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
    mockAuthorizationAccountOverride = 'pubkey-someone-else';
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' })));
    await flush();

    expect(initiateMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
  });

  it('opens the unvalued challenge when the pre-check cannot price the transaction', async () => {
    setValidRoute();
    mockWalletStoreState.assessSpendingLimit.mockRejectedValue({
      code: 'SPENDING_LIMIT_PRICE_UNAVAILABLE',
      symbol: 'MDN'
    });
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(mockWalletStoreState.readSpendingLimit).toHaveBeenCalledWith('pubkey-1');
    expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument();
    expect(screen.getByTestId('challenge-kind')).toHaveTextContent('unpriced');
    expect(confirmMock).not.toHaveBeenCalled();
    expect(initiateMock).not.toHaveBeenCalled();
  });

  it('falls back to the generic error when the pre-check itself cannot open the unpriced challenge', async () => {
    // Distinct from the "no configured limit" fallback above: here `readSpendingLimit` fails
    // outright (a storage fault), reached from `onSubmit`'s OWN catch rather than
    // `runSameChainSend`'s - the pre-check throws before either send path is ever entered.
    setValidRoute();
    mockWalletStoreState.assessSpendingLimit.mockRejectedValue({
      code: 'SPENDING_LIMIT_PRICE_UNAVAILABLE',
      symbol: 'MDN'
    });
    mockWalletStoreState.readSpendingLimit.mockRejectedValue(new Error('storage offline'));
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
    expect(screen.getByTestId('send-review-submit')).not.toBeDisabled();
    expect(screen.getByTestId('review-error')).toBeInTheDocument();
  });

  it('opens the unvalued challenge when the actual send cannot be priced', async () => {
    setValidRoute();
    initiateMock.mockRejectedValue({ code: 'SPENDING_LIMIT_PRICE_UNAVAILABLE', symbol: 'MDN' });
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument();
    expect(screen.getByTestId('challenge-kind')).toHaveTextContent('unpriced');
  });

  it('opens the unvalued challenge from a rejection that actually crossed the intercom port', async () => {
    // Unlike the raw-object rejections above (the in-process shape mobile/desktop reject with),
    // this is what the extension's popup <-> SW port actually delivers: the real `serializeInternalError`
    // followed by the real `deserializeInternalError`, round-tripping a price-unavailable refusal through
    // the intercom wire format rather than assuming it survives untouched.
    setValidRoute();
    initiateMock.mockRejectedValue(
      deserializeInternalError(
        serializeInternalError({
          message: 'No current price is available for MDN',
          code: 'SPENDING_LIMIT_PRICE_UNAVAILABLE',
          symbol: 'MDN'
        })
      )
    );
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument();
    expect(screen.getByTestId('challenge-kind')).toHaveTextContent('unpriced');
  });

  it('re-enables the submit button when the drawer authorize path cannot open the unpriced challenge', async () => {
    // `handleSpendingLimitResult` fires `runSameChainSend(authorization)` without awaiting it and
    // with no catch of its own - unlike `onSubmit`, which has a surrounding catch that would mask
    // this. This is the one call path where a throw inside `openUnpricedChallenge` used to leave
    // the button disabled forever with no visible error.
    setValidRoute();
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
    initiateMock.mockRejectedValue({ code: 'SPENDING_LIMIT_PRICE_UNAVAILABLE', symbol: 'MDN' });
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument();

    mockWalletStoreState.readSpendingLimit.mockRejectedValue(new Error('storage offline'));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' })));
    await flush();

    expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
    expect(screen.getByTestId('send-review-submit')).not.toBeDisabled();
    expect(screen.getByTestId('review-error')).toBeInTheDocument();
  });

  it('falls back to a generic error when the price-unavailable pre-check has no configured limit to read', async () => {
    setValidRoute();
    mockWalletStoreState.assessSpendingLimit.mockRejectedValue({
      code: 'SPENDING_LIMIT_PRICE_UNAVAILABLE',
      symbol: 'MDN'
    });
    mockWalletStoreState.readSpendingLimit.mockResolvedValue(undefined);
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
    expect(screen.getByTestId('review-error')).toBeInTheDocument();
  });

  it.each<[string, BridgeFeature]>([
    ['agglayer', 'bridgeOut'],
    ['epoch', 'fastBridgeOut']
  ])('blocks a direct review link when the selected %s withdrawal is off', async (route, feature) => {
    mockDetectedChain = 'ethereum';
    mockSearch = `amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=${route}`;
    mockBalanceData = [VALID_TOKEN];
    mockBridgeAvailability = { state: 'unavailable', reason: 'off', detail: 'route is off' };
    render(<ReviewTransaction />);
    await flush();

    expect(useFeatureAvailability).toHaveBeenLastCalledWith(feature, { hold: true, chainId: 11155111 });
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    await clickSubmit();
    expect(initiateB2AggBridgeMock).not.toHaveBeenCalled();
    expect(bridgeEpochSendMock).not.toHaveBeenCalled();
  });

  it('bridges over the Slow route with the faucet of the token being sent', async () => {
    mockDetectedChain = 'ethereum';
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=agglayer';
    mockBalanceData = [VALID_TOKEN];
    initiateB2AggBridgeMock.mockResolvedValue('tx-agg');
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(isAgglayerFaucetAllowed).toHaveBeenCalledWith('tok1', 'https://rpc.review.example', 11155111);
    expect(initiateB2AggBridgeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 12345n,
        faucetId: 'tok1',
        destinationAddress: '0xrecipient',
        senderPublicKey: 'pubkey-1',
        guardianProvider: zustandProvider
      })
    );
    // The bridge build reads the destination network from the config; the review passes none.
    expect(initiateB2AggBridgeMock.mock.calls[0]![0]).not.toHaveProperty('destinationNetwork');
    expect(initiateB2AggBridgeMock.mock.calls[0]?.[0].guardianProvider).toBe(zustandProvider);
  });

  it('refuses a Slow bridge-out of a token the registry does not list (#1276)', async () => {
    mockDetectedChain = 'ethereum';
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=agglayer';
    mockBalanceData = [VALID_TOKEN];
    jest.mocked(isAgglayerFaucetAllowed).mockResolvedValue(false);
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(initiateB2AggBridgeMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('review-error')).toHaveTextContent('agglayerTokenUnsupported');
  });

  it('refuses a Slow bridge-out when the registry cannot be read (#1276)', async () => {
    mockDetectedChain = 'ethereum';
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=agglayer';
    mockBalanceData = [VALID_TOKEN];
    jest.mocked(isAgglayerFaucetAllowed).mockRejectedValue(new Error('registry down'));
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(initiateB2AggBridgeMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('review-error')).toHaveTextContent('registry down');
  });

  it('uses strict authentication before building an Agglayer bridge request', async () => {
    mockDetectedChain = 'ethereum';
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=agglayer';
    mockBalanceData = [VALID_TOKEN];
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument();
    expect(confirmMock).not.toHaveBeenCalled();
    expect(initiateB2AggBridgeMock).not.toHaveBeenCalled();

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' })));
    await flush();

    expect(initiateB2AggBridgeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 12345n,
        faucetId: 'tok1',
        senderPublicKey: 'pubkey-1',
        spendingLimitAuthorization: expect.objectContaining({ id: 'authorization-1', revision: 'revision-1' })
      })
    );
  });

  it('discards a bridge authorization for a different account instead of bridging against it', async () => {
    mockDetectedChain = 'ethereum';
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=agglayer';
    mockBalanceData = [VALID_TOKEN];
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
    mockAuthorizationAccountOverride = 'pubkey-someone-else';
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' })));
    await flush();

    expect(initiateB2AggBridgeMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
  });

  it('re-enables the bridge submit button when the drawer authorize path cannot open the unpriced challenge', async () => {
    mockDetectedChain = 'ethereum';
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=agglayer';
    mockBalanceData = [VALID_TOKEN];
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
    initiateB2AggBridgeMock.mockRejectedValue({ code: 'SPENDING_LIMIT_PRICE_UNAVAILABLE', symbol: 'MDN' });
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument();

    mockWalletStoreState.readSpendingLimit.mockRejectedValue(new Error('storage offline'));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' })));
    await flush();

    expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
    expect(screen.getByTestId('send-review-submit')).not.toBeDisabled();
    expect(screen.getByTestId('review-error')).toBeInTheDocument();
  });

  it('stringifies a non-Error bridge rejection instead of showing an empty message', async () => {
    mockDetectedChain = 'ethereum';
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=agglayer';
    mockBalanceData = [VALID_TOKEN];
    initiateB2AggBridgeMock.mockRejectedValue('bridge relay unreachable');
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(screen.getByTestId('review-error')).toHaveTextContent('bridge relay unreachable');
  });

  it('shows a real Error bridge rejection by its own message', async () => {
    mockDetectedChain = 'ethereum';
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=agglayer';
    mockBalanceData = [VALID_TOKEN];
    initiateB2AggBridgeMock.mockRejectedValue(new Error('bridge relay timed out'));
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(screen.getByTestId('review-error')).toHaveTextContent('bridge relay timed out');
  });

  it('opens the unvalued challenge when the actual bridge send cannot be priced', async () => {
    mockDetectedChain = 'ethereum';
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=agglayer';
    mockBalanceData = [VALID_TOKEN];
    initiateB2AggBridgeMock.mockRejectedValue({ code: 'SPENDING_LIMIT_PRICE_UNAVAILABLE', symbol: 'MDN' });
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument();
    expect(screen.getByTestId('challenge-kind')).toHaveTextContent('unpriced');
  });

  it('keeps the ordinary confirmation and sends no authorization for a below-limit bridge', async () => {
    mockDetectedChain = 'ethereum';
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=agglayer';
    mockBalanceData = [VALID_TOKEN];
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(mockWalletStoreState.assessSpendingLimit).toHaveBeenCalledWith('pubkey-1', [
      { faucetId: 'tok1', amount: 12345n }
    ]);
    expect(confirmMock).toHaveBeenCalledWith('confirmSendReason', expect.any(Function));
    expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
    expect(initiateB2AggBridgeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 12345n,
        senderPublicKey: 'pubkey-1',
        spendingLimitAuthorization: undefined
      })
    );
  });

  it('reopens an Epoch bridge challenge when external preparation outlives authorization', async () => {
    mockDetectedChain = 'ethereum';
    mockEpochQuote = {
      ...reviewedEpochBinding,
      amount: '4.8',
      decimals: 6,
      loading: false,
      error: null,
      symbol: 'USDC'
    };
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
    mockBalanceData = [VALID_TOKEN];
    const firstAssessment = breachAssessment({
      breach: { spent: 90n, proposedTotal: 12435n, limit: 100n, overBy: 12335n, resetAt: null }
    });
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(firstAssessment);
    bridgeEpochSendMock.mockRejectedValue({
      code: 'SPENDING_LIMIT_AUTHORIZATION_REQUIRED',
      assessment: { ...firstAssessment, revision: 'revision-2', assessedAt: 240 }
    });
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' })));
    await flush();

    expect(bridgeEpochSendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        spendingLimitAuthorization: expect.objectContaining({ id: 'authorization-1', revision: 'revision-1' })
      })
    );
    expect(screen.getByTestId('spending-limit-challenge')).toHaveTextContent('revision-2');
    // The hero now carries the fiat subtitle too, so assert the value inside it
    // rather than the whole hero's text.
    expect(within(screen.getByTestId('review-amount')).getByText('5 MDN')).toBeInTheDocument();
  });

  it('cancels a spending-limit challenge without queueing or losing the review draft', async () => {
    setValidRoute();
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(
      breachAssessment({ breach: { spent: 90n, proposedTotal: 12435n, limit: 100n, overBy: 12335n, resetAt: null } })
    );
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    fireEvent.click(screen.getByRole('button', { name: 'cancel-limit' }));
    await flush();

    expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
    expect(initiateMock).not.toHaveBeenCalled();
    // The hero now carries the fiat subtitle too, so assert the value inside it
    // rather than the whole hero's text.
    expect(within(screen.getByTestId('review-amount')).getByText('5 MDN')).toBeInTheDocument();
  });

  it('cancels a bridge challenge before any external bridge work', async () => {
    mockDetectedChain = 'ethereum';
    mockEpochQuote = {
      ...reviewedEpochBinding,
      amount: '4.8',
      decimals: 6,
      loading: false,
      error: null,
      symbol: 'USDC'
    };
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
    mockBalanceData = [VALID_TOKEN];
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(
      breachAssessment({ breach: { spent: 90n, proposedTotal: 12435n, limit: 100n, overBy: 12335n, resetAt: null } })
    );
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    fireEvent.click(screen.getByRole('button', { name: 'cancel-limit' }));
    await flush();

    expect(bridgeEpochSendMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
    // The hero now carries the fiat subtitle too, so assert the value inside it
    // rather than the whole hero's text.
    expect(within(screen.getByTestId('review-amount')).getByText('5 MDN')).toBeInTheDocument();
  });

  it('reopens the challenge with the final atomic assessment when authorization expires or loses a race', async () => {
    setValidRoute();
    const firstAssessment = breachAssessment();
    const finalAssessment = {
      ...firstAssessment,
      revision: 'revision-2',
      assessedAt: 121,
      breach: { ...firstAssessment.breach, spent: 95n, proposedTotal: 12440n, overBy: 12340n }
    };
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(firstAssessment);
    initiateMock.mockRejectedValue({
      code: 'SPENDING_LIMIT_AUTHORIZATION_REQUIRED',
      assessment: finalAssessment
    });
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' })));
    await flush();

    expect(screen.getByTestId('spending-limit-challenge')).toHaveTextContent('revision-2');
    // The hero now carries the fiat subtitle too, so assert the value inside it
    // rather than the whole hero's text.
    expect(within(screen.getByTestId('review-amount')).getByText('5 MDN')).toBeInTheDocument();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('nudges the service worker and uses the full-page route on extension', async () => {
    setValidRoute();
    mockFullPage = true;
    isExtensionMock.mockReturnValue(true);
    render(<ReviewTransaction />);
    await flush();
    await waitForExpirySeeded();

    await clickSubmit();

    expect(requestSWMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction-full/tx-abc', 'replacestate');
  });

  it('forwards the delegate-proof flag from settings', async () => {
    setValidRoute();
    isDelegateProofEnabledMock.mockReturnValue(true);
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    const call = initiateMock.mock.calls[0];
    expect(call[6]).toBe(true);
  });

  it('aborts when biometric confirmation is declined', async () => {
    setValidRoute();
    confirmMock.mockResolvedValue(false);
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(initiateMock).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();

    // isSubmitting was reset, so a subsequent confirmed attempt goes through.
    confirmMock.mockResolvedValue(true);
    await clickSubmit();
    expect(initiateMock).toHaveBeenCalledTimes(1);
  });

  it('confirms with the shared hardware-only protector probe', async () => {
    setValidRoute();
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(confirmMock).toHaveBeenCalledWith('confirmSendReason', probeHardwareProtector);
  });

  it("shows the review screen's own error, and sends nothing, when the protector probe rejects", async () => {
    setValidRoute();
    confirmMock.mockRejectedValue(new Error('protector check failed'));
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(initiateMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('review-error')).toHaveTextContent('protector check failed');
  });

  it('logs and resets when transaction creation throws', async () => {
    setValidRoute();
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    initiateMock.mockRejectedValue(new Error('create failed'));
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(consoleSpy).toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();

    // isSubmitting reset -> retry works.
    initiateMock.mockResolvedValue('tx-retry');
    await clickSubmit();
    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/tx-retry', 'replacestate');
    consoleSpy.mockRestore();
  });

  it('no-ops when there is no public key', async () => {
    setValidRoute();
    mockPublicKey = null;
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(confirmMock).not.toHaveBeenCalled();
    expect(initiateMock).not.toHaveBeenCalled();
  });

  it('ignores a second submit while the first is still in flight', async () => {
    setValidRoute();
    const confirmD = deferred<boolean>();
    confirmMock.mockReturnValue(confirmD.promise);
    render(<ReviewTransaction />);
    await flush();

    // First click: sets isSubmitting, then awaits the pending confirmation.
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });
    // Second click: guarded out because isSubmitting is now true.
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });

    await act(async () => {
      confirmD.resolve(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();

    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(initiateMock).toHaveBeenCalledTimes(1);
  });

  it('closes an open spending-limit challenge when the active account changes underneath it', async () => {
    setValidRoute();
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
    const view = render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument();

    mockPublicKey = 'pubkey-2';
    await act(async () => view.rerender(<ReviewTransaction />));

    expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Advanced options: the transfer type
// ---------------------------------------------------------------------------
describe('ReviewTransaction — transfer type', () => {
  it('opens the transfer-type sheet from the row under Advanced options', async () => {
    setValidRoute();
    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByTestId('transfer-type-drawer')).toHaveAttribute('data-open', 'false');
    expect(screen.getByTestId('transfer-type-drawer')).toHaveAttribute('data-value', 'private');
    await openAdvancedOptions();
    expect(screen.getByTestId('review-row-transfer-type')).toBeInTheDocument();
    expect(screen.getByTestId('review-row-transfer-type-open')).toHaveAttribute('aria-haspopup', 'dialog');
    fireEvent.click(screen.getByTestId('review-row-transfer-type-open'));
    await flush();
    expect(screen.getByTestId('transfer-type-drawer')).toHaveAttribute('data-open', 'true');
  });

  it('keeps the choice and its consequence visible once Advanced options is closed again', async () => {
    setValidRoute();
    render(<ReviewTransaction />);
    await flush();

    // Private by default: the plain CTA, no notice, a quiet summary.
    expect(screen.getByTestId('send-review-submit').textContent).toBe('sendPayment');
    expect(screen.queryByRole('button', { name: 'continue' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('review-public-notice')).not.toBeInTheDocument();
    expect(screen.getByTestId('review-advanced-options')).toHaveAttribute('data-emphasis', 'false');

    await openAdvancedOptions();
    fireEvent.click(screen.getByTestId('transfer-type-pick-public'));
    await flush();
    fireEvent.click(screen.getByTestId('transfer-type-close'));
    await flush();

    // The row and the sheet agree, the CTA says what it will do and the notice spells out the cost.
    expect(screen.getByTestId('transfer-type-drawer')).toHaveAttribute('data-value', 'public');
    expect(within(screen.getByTestId('review-row-transfer-type')).getByText('public')).toBeInTheDocument();
    expect(screen.getByTestId('send-review-submit').textContent).toBe('sendPublicly');
    expect(screen.queryByRole('button', { name: 'continue' })).not.toBeInTheDocument();
    expect(screen.getByTestId('review-public-notice')).toBeInTheDocument();
    expect(screen.getByTestId('review-public-notice')).toHaveAttribute('data-tone', 'warning');
    expect(screen.getByText('publicTransferNotice')).toBeInTheDocument();

    // Folding Advanced options away hides the rows but not the choice: the summary names it, in
    // the emphasised ink, and the notice stays on the page.
    await openAdvancedOptions();
    expect(screen.getByTestId('review-advanced-options')).toHaveAttribute('data-open', 'false');
    expect(screen.getByTestId('review-advanced-options-summary').textContent).toMatch(/^public · In .+/);
    expect(screen.getByTestId('review-advanced-options')).toHaveAttribute('data-emphasis', 'true');
    expect(screen.getByTestId('review-public-notice')).toBeInTheDocument();
    expect(screen.getByTestId('send-review-submit').textContent).toBe('sendPublicly');
  });

  it('submits a PUBLIC note after the sheet picked Public, and a private one again after Private', async () => {
    setValidRoute();
    render(<ReviewTransaction />);
    await flush();
    await openAdvancedOptions();
    // A send that goes through leaves the page; a failed one hands the choices back.
    initiateMock.mockRejectedValueOnce(new Error('send failed'));

    fireEvent.click(screen.getByTestId('transfer-type-pick-public'));
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });
    await flush();
    expect(initiateMock).toHaveBeenLastCalledWith('pubkey-1', '0xrecipient', 'tok1', 'public', 12345n, 999, false);

    fireEvent.click(screen.getByTestId('transfer-type-pick-private'));
    await flush();
    expect(screen.getByTestId('send-review-submit').textContent).toBe('sendPayment');
    expect(screen.queryByTestId('review-public-notice')).not.toBeInTheDocument();
  });

  it('freezes the transfer type and the expiration from the press until the send settles', async () => {
    setValidRoute();
    const assessment = deferred<undefined>();
    mockWalletStoreState.assessSpendingLimit.mockReturnValue(assessment.promise);
    render(<ReviewTransaction />);
    await flush();
    await openAdvancedOptions();
    fireEvent.click(screen.getByTestId('transfer-type-pick-public'));
    await flush();

    const recallTimeBefore = screen.getByTestId('recall-drawer').getAttribute('data-recall-time');

    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });

    expect(screen.getByTestId('review-row-transfer-type-open')).toBeDisabled();
    expect(screen.getByTestId('review-row-expiration-open')).toBeDisabled();
    fireEvent.click(screen.getByTestId('review-row-transfer-type-open'));
    fireEvent.click(screen.getByTestId('review-row-expiration-open'));
    await flush();
    expect(screen.getByTestId('transfer-type-drawer')).toHaveAttribute('data-open', 'false');
    expect(screen.getByTestId('recall-drawer')).toHaveAttribute('data-open', 'false');
    // A sheet already on screen, or one closing, can still hand a change back.
    fireEvent.click(screen.getByTestId('transfer-type-pick-private'));
    fireEvent.click(screen.getByTestId('recall-pick-never'));
    fireEvent.click(screen.getByTestId('recall-pick-blocks'));
    fireEvent.click(screen.getByTestId('recall-pick-time'));
    fireEvent.click(screen.getByTestId('recall-pick-date'));
    await flush();

    await act(async () => {
      assessment.resolve(undefined);
    });
    await flush();

    // What went out and what the page shows still agree: public, with the 7-day window.
    expect(initiateMock).toHaveBeenLastCalledWith('pubkey-1', '0xrecipient', 'tok1', 'public', 12345n, 999, false);
    expect(screen.getByTestId('recall-drawer').getAttribute('data-recall-time')).toBe(recallTimeBefore);
    await openAdvancedOptions();
    expect(screen.getByTestId('review-advanced-options')).toHaveAttribute('data-open', 'false');
    expect(screen.getByTestId('review-public-notice')).toBeInTheDocument();
    expect(screen.getByTestId('review-advanced-options-summary').textContent).toMatch(/^public · In .+/);
    expect(screen.getByTestId('send-review-submit').textContent).toBe('sendPublicly');
  });
});

// ---------------------------------------------------------------------------
// E2E-only share-privately hook
// ---------------------------------------------------------------------------
describe('ReviewTransaction — E2E share-privately hook', () => {
  it('does not expose the setter outside the E2E harness', async () => {
    setValidRoute();
    render(<ReviewTransaction />);
    await flush();
    expect((globalThis as any).__TEST_SET_SHARE_PRIVATELY__).toBeUndefined();
  });

  it('exposes a setter that flips the send to PUBLIC, then cleans up on unmount', async () => {
    process.env.MIDEN_E2E_TEST = 'true';
    setValidRoute();
    const { unmount } = render(<ReviewTransaction />);
    await flush();

    const setter = (globalThis as any).__TEST_SET_SHARE_PRIVATELY__;
    expect(typeof setter).toBe('function');

    await act(async () => {
      setter(false);
    });
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });
    await flush();

    expect(initiateMock).toHaveBeenCalledWith('pubkey-1', '0xrecipient', 'tok1', 'public', 12345n, 999, false);

    unmount();
    expect((globalThis as any).__TEST_SET_SHARE_PRIVATELY__).toBeUndefined();
  });

  // This screen commits value, so it names the network. The registry test proves the element is
  // in the file; this proves it actually renders - which is the distinction a source match could
  // not make, and how a banner once shipped behind an early return.
  it('names the network it will commit on', () => {
    // Without params the screen redirects and renders nothing, so the params are the test.
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1';
    render(<ReviewTransaction />);

    expect(screen.getByTestId('network-mode-banner')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// `send` telemetry flow. This page owns the terminal call for a flow the send
// form (a separate React tree) began.
// ---------------------------------------------------------------------------
describe('ReviewTransaction — send telemetry', () => {
  /** Throwing accessor so a missing handle names how many flows were begun. */
  const handleAt = (index: number): TelemetryHandle => {
    const handle = telemetryHandles[index];
    if (!handle) throw new Error(`no flow was begun at index ${index} (begun: ${telemetryHandles.length})`);
    return handle;
  };

  /** Everything this suite handed to telemetry, for the privacy assertions. */
  const telemetryPayload = () =>
    JSON.stringify({
      begun: beginFlowMock.mock.calls,
      settled: telemetryHandles.map(handle => [
        handle.complete.mock.calls,
        handle.cancel.mock.calls,
        handle.fail.mock.calls,
        handle.step.mock.calls
      ])
    });

  const clickSubmit = async () => {
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });
    await flush();
  };

  beforeEach(() => {
    // The outer beforeEach resets every mock, implementations included.
    beginFlowMock.mockImplementation((_flow: string) => {
      const handle: TelemetryHandle = {
        flowId: `flow-review-${telemetryHandles.length + 1}`,
        runId: 'run-review-12345678901',
        complete: jest.fn(),
        cancel: jest.fn(),
        fail: jest.fn(),
        step: jest.fn()
      };
      telemetryHandles.push(handle);
      return handle;
    });
    classifyErrorMock.mockImplementation((_error: unknown) => 'rpc');
    // The handle is module-scoped by design; drop any a previous test left open.
    settleSendFlow(flow => flow.cancel());
    beginFlowMock.mockClear();
    classifyErrorMock.mockClear();
    reportTelemetryEventMock.mockClear();
    mockMobileBackHandler = null;
    telemetryHandles.length = 0;
  });

  it('completes the flow the send form began, without beginning a second one', async () => {
    enterSendFlow();
    setValidRoute();
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(beginFlowMock).toHaveBeenCalledTimes(1);
    expect(beginFlowMock).toHaveBeenCalledWith('send');
    expect(handleAt(0).complete).toHaveBeenCalledTimes(1);
    expect(handleAt(0).cancel).not.toHaveBeenCalled();
  });

  it('begins a flow for a submit reached without one (deep link into review)', async () => {
    setValidRoute();
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(beginFlowMock).toHaveBeenCalledWith('send');
    expect(handleAt(0).complete).toHaveBeenCalledTimes(1);
  });

  it('reports a broad error kind when transaction creation fails', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    setValidRoute();
    initiateMock.mockRejectedValue(new Error('rpc error: node unreachable at mtst1recipient'));
    enterSendFlow();
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(handleAt(0).fail).toHaveBeenCalledWith('rpc');
    expect(handleAt(0).complete).not.toHaveBeenCalled();
    // The caught error is classified, never forwarded.
    expect(classifyErrorMock).toHaveBeenCalledWith(expect.any(Error));
    expect(telemetryPayload()).not.toContain('node unreachable');
    consoleSpy.mockRestore();
  });

  it('gives a retry after a failed submit its own flow', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    setValidRoute();
    initiateMock.mockRejectedValueOnce(new Error('rpc down')).mockResolvedValue('tx-retry');
    enterSendFlow();
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    await clickSubmit();

    expect(beginFlowMock).toHaveBeenCalledTimes(2);
    expect(handleAt(0).fail).toHaveBeenCalledWith('rpc');
    expect(handleAt(1).complete).toHaveBeenCalledTimes(1);
    consoleSpy.mockRestore();
  });

  it('cancels an open flow when the user leaves review without submitting', async () => {
    enterSendFlow();
    setValidRoute();
    const { unmount } = render(<ReviewTransaction />);
    await flush();

    unmount();

    expect(handleAt(0).cancel).toHaveBeenCalledTimes(1);
  });

  it('leaves a settled flow alone on unmount, so a completed send is never re-reported', async () => {
    enterSendFlow();
    setValidRoute();
    const { unmount } = render(<ReviewTransaction />);
    await flush();
    await clickSubmit();

    unmount();

    expect(handleAt(0).complete).toHaveBeenCalledTimes(1);
    expect(handleAt(0).cancel).not.toHaveBeenCalled();
  });

  it('does not begin a flow for a review page that only ever redirects', async () => {
    mockSearch = '';
    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByTestId('redirect')).toBeInTheDocument();
    expect(beginFlowMock).not.toHaveBeenCalled();
  });

  it('never passes the recipient address or the amount to telemetry', async () => {
    mockSearch = 'amount=4200&to=mtst1recipientaddress&tokenId=tok1';
    mockBalanceData = [{ ...VALID_TOKEN, balance: 10_000 }];
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(beginFlowMock.mock.calls.length).toBeGreaterThan(0);
    expect(telemetryPayload()).not.toContain('mtst1recipientaddress');
    expect(telemetryPayload()).not.toContain('4200');
    expect(telemetryPayload()).not.toContain('tok1');
  });

  it('never passes the recipient address or the amount to telemetry when the submit fails', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockSearch = 'amount=4200&to=mtst1recipientaddress&tokenId=tok1';
    mockBalanceData = [{ ...VALID_TOKEN, balance: 10_000 }];
    initiateMock.mockRejectedValue(new Error('rpc down'));
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(handleAt(0).fail).toHaveBeenCalledTimes(1);
    expect(telemetryPayload()).not.toContain('mtst1recipientaddress');
    expect(telemetryPayload()).not.toContain('4200');
    expect(telemetryPayload()).not.toContain('tok1');
    consoleSpy.mockRestore();
  });

  it('leaves the flow open across a spending-limit challenge and completes it once authorized', async () => {
    enterSendFlow();
    setValidRoute();
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument();
    expect(confirmMock).not.toHaveBeenCalled();
    expect(handleAt(0).complete).not.toHaveBeenCalled();
    expect(handleAt(0).fail).not.toHaveBeenCalled();
    expect(handleAt(0).cancel).not.toHaveBeenCalled();

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' })));
    await flush();

    expect(beginFlowMock).toHaveBeenCalledTimes(1);
    expect(handleAt(0).complete).toHaveBeenCalledTimes(1);
    expect(handleAt(0).step).toHaveBeenCalledWith('submitting');
    expect(telemetryPayload()).not.toContain('0xrecipient');
    expect(telemetryPayload()).not.toContain('tok1');
  });

  it('does not settle when the send itself raises a spending-limit challenge', async () => {
    enterSendFlow();
    setValidRoute();
    const assessment = breachAssessment();
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(assessment);
    initiateMock.mockRejectedValue({
      code: 'SPENDING_LIMIT_AUTHORIZATION_REQUIRED',
      assessment: { ...assessment, revision: 'revision-2', assessedAt: 121 }
    });
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' })));
    await flush();

    expect(screen.getByTestId('spending-limit-challenge')).toHaveTextContent('revision-2');
    expect(handleAt(0).fail).not.toHaveBeenCalled();
    expect(handleAt(0).complete).not.toHaveBeenCalled();
    expect(handleAt(0).cancel).not.toHaveBeenCalled();
    expect(handleAt(0).step).toHaveBeenCalledWith('submitting');
  });

  it('does not settle when the user cancels confirmation', async () => {
    enterSendFlow();
    setValidRoute();
    confirmMock.mockResolvedValue(false);
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(initiateMock).not.toHaveBeenCalled();
    expect(handleAt(0).complete).not.toHaveBeenCalled();
    expect(handleAt(0).fail).not.toHaveBeenCalled();
    expect(handleAt(0).cancel).not.toHaveBeenCalled();
  });

  it('keeps the open flow alive on back button click and emits review back instead of cancelling', async () => {
    enterSendFlow();
    setValidRoute();
    const { unmount } = render(<ReviewTransaction />);
    await flush();

    goBackMock.mockImplementationOnce(() => {
      mockLocationPathname = '/send';
    });
    fireEvent.click(screen.getByTestId('back-btn'));
    expect(goBack).toHaveBeenCalledTimes(1);
    expect(hasOpenSendFlow()).toBe(true);

    unmount();
    expect(handleAt(0).cancel).not.toHaveBeenCalled();
    expect(reportTelemetryEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'step',
        flow: 'send',
        flowId: 'flow-review-1',
        step: 'review',
        stepAction: 'back',
        complete: true
      })
    );
  });

  it('handles mobile hardware back on review by emitting back and keeping the flow open', async () => {
    enterSendFlow();
    setValidRoute();
    const { unmount } = render(<ReviewTransaction />);
    await flush();

    goBackMock.mockImplementationOnce(() => {
      mockLocationPathname = '/send';
    });
    expect(mockMobileBackHandler?.()).toBe(true);
    expect(goBack).toHaveBeenCalledTimes(1);
    expect(hasOpenSendFlow()).toBe(true);

    unmount();
    expect(handleAt(0).cancel).not.toHaveBeenCalled();
    expect(reportTelemetryEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'step',
        flow: 'send',
        step: 'review',
        stepAction: 'back',
        complete: true
      })
    );
  });

  it.each(['same-chain', 'Epoch', 'AggLayer', 'USDCx'] as const)(
    'native back during %s admission still owns the returned row id',
    async route => {
      mockIsMobile = true;
      await initMobileBackHandler();
      expect(mockNativeBackListener).toEqual(expect.any(Function));

      const row = deferred<string>();
      let producer = initiateMock;
      setValidRoute();
      if (route !== 'same-chain') {
        mockDetectedChain = 'ethereum';
        if (route === 'Epoch') {
          mockEpochQuote = {
            ...reviewedEpochBinding,
            amount: '4.8',
            decimals: 6,
            loading: false,
            error: null,
            symbol: 'USDC'
          };
          mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
          producer = bridgeEpochSendMock;
        } else if (route === 'AggLayer') {
          mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=agglayer';
          producer = initiateB2AggBridgeMock;
        } else {
          mockNativeMetadata = { symbol: 'USDCX', decimals: 6 };
          mockBalanceData = [
            { ...VALID_TOKEN, tokenId: USDCX_FAUCET_ID_BECH32, metadata: { symbol: 'USDCX', decimals: 6 } }
          ];
          mockSearch = `amount=5.000001&to=0x1111111111111111111111111111111111111111&tokenId=${USDCX_FAUCET_ID_BECH32}&network=arc-testnet&route=usdcx`;
          producer = initiateUsdcxBurn as jest.Mock;
        }
      }
      producer.mockReturnValueOnce(route === 'Epoch' ? row.promise.then(txId => ({ txId })) : row.promise);

      enterSendFlow();
      render(<ReviewTransaction />);
      await flush();
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await waitFor(() => expect(producer).toHaveBeenCalledTimes(1));

      goBackMock.mockImplementationOnce(() => {
        mockLocationPathname = '/send';
      });
      act(() => mockNativeBackListener?.());
      expect(mockMinimizeApp).not.toHaveBeenCalled();

      await act(async () => row.resolve('tx-admitted'));
      await flush();

      expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/tx-admitted', 'replacestate');
      expect(goBackMock).not.toHaveBeenCalled();
      expect(producer).toHaveBeenCalledTimes(1);
      expect(handleAt(0).complete).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    ['Back', 'back-btn'],
    ['Close', 'close-btn']
  ])('header %s during same-chain admission does not abandon the pending row', async (_action, testId) => {
    const row = deferred<string>();
    initiateMock.mockReturnValueOnce(row.promise);
    enterSendFlow();
    setValidRoute();
    render(<ReviewTransaction />);
    await flush();
    fireEvent.click(screen.getByTestId('send-review-submit'));
    await waitFor(() => expect(initiateMock).toHaveBeenCalledTimes(1));

    const departure = screen.queryByTestId(testId);
    if (departure) fireEvent.click(departure);
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    await act(async () => row.resolve('tx-admitted'));
    await flush();

    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/tx-admitted', 'replacestate');
    expect(goBackMock).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalledWith('/');
    expect(initiateMock).toHaveBeenCalledTimes(1);
  });

  const setCompactReview = (entry: string) => {
    setValidRoute();
    mockSearch += `&reviewEntry=${entry}`;
  };

  it('a same-chain row that resolves while review is unmounted opens on the same review entry', async () => {
    setCompactReview('resolve-before-review-remount');
    const row = deferred<string>();
    initiateMock.mockReturnValueOnce(row.promise);
    const review = render(<ReviewTransaction />);
    await clickSubmit();
    review.unmount();

    await act(async () => row.resolve('row-before-remount'));
    expect(navigateMock).not.toHaveBeenCalled();
    render(<ReviewTransaction />);
    await flush();

    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/row-before-remount', 'replacestate');
    expect(initiateMock).toHaveBeenCalledTimes(1);
  });

  it('a same-chain row that resolves after the same review entry remounts opens that row', async () => {
    setCompactReview('resolve-after-review-remount');
    const row = deferred<string>();
    initiateMock.mockReturnValueOnce(row.promise);
    const review = render(<ReviewTransaction />);
    await clickSubmit();
    review.unmount();

    render(<ReviewTransaction />);
    await act(async () => row.resolve('row-after-remount'));
    await flush();

    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/row-after-remount', 'replacestate');
    expect(initiateMock).toHaveBeenCalledTimes(1);
  });

  it('remounting the same review entry while same-chain admission is pending does not start a second row', async () => {
    setCompactReview('pending-review-remount');
    const row = deferred<string>();
    initiateMock.mockReturnValueOnce(row.promise);
    const review = render(<ReviewTransaction />);
    await clickSubmit();
    review.unmount();

    render(<ReviewTransaction />);
    await clickSubmit();
    const producers = initiateMock.mock.calls.length;
    await act(async () => row.resolve('row-pending-remount'));

    expect(producers).toBe(1);
  });

  it('an Epoch row that resolves while review is unmounted opens on the same review entry', async () => {
    mockDetectedChain = 'ethereum';
    mockEpochQuote = {
      ...reviewedEpochBinding,
      amount: '4.8',
      decimals: 6,
      loading: false,
      error: null,
      symbol: 'USDC'
    };
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch&reviewEntry=epoch-remount';
    mockBalanceData = [VALID_TOKEN];
    const row = deferred<{ txId: string }>();
    bridgeEpochSendMock.mockReturnValueOnce(row.promise);
    const review = render(<ReviewTransaction />);
    await clickSubmit();
    expect(bridgeEpochSendMock).toHaveBeenCalledTimes(1);
    review.unmount();

    await act(async () => row.resolve({ txId: 'epoch-before-remount' }));
    expect(navigateMock).not.toHaveBeenCalled();
    render(<ReviewTransaction />);
    await flush();

    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/epoch-before-remount', 'replacestate');
  });

  it('a row that resolves while the account is null opens after the original account returns', async () => {
    setCompactReview('locked-account-remount');
    const row = deferred<string>();
    initiateMock.mockReturnValueOnce(row.promise);
    const review = render(<ReviewTransaction />);
    await clickSubmit();
    review.unmount();

    mockPublicKey = null;
    await act(async () => row.resolve('row-while-locked'));
    expect(navigateMock).not.toHaveBeenCalled();
    mockPublicKey = 'pubkey-1';
    render(<ReviewTransaction />);
    await flush();

    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/row-while-locked', 'replacestate');
  });

  it('admission stamps the one-shot draft with its review entry', async () => {
    setCompactReview('admission-draft-entry');
    setSendDraft({ amount: '5', recipientAddress: '0xrecipient', tokenId: 'tok1' });
    const row = deferred<string>();
    initiateMock.mockReturnValueOnce(row.promise);
    render(<ReviewTransaction />);
    await clickSubmit();
    const draft = consumeSendDraft();
    await act(async () => row.resolve('row-draft-entry'));

    expect(draft).toEqual(expect.objectContaining({ reviewEntry: 'admission-draft-entry' }));
  });

  it.each([
    ['a pending', false],
    ['an admitted', true]
  ])('recovers %s row even when the reviewed balance has changed', async (status, admitted) => {
    setCompactReview(`review-with-changed-balance-${status.replace(' ', '-')}`);
    const row = deferred<string>();
    const transactionId = `row-with-changed-balance-${status.replace(' ', '-')}`;
    initiateMock.mockReturnValueOnce(row.promise);
    const view = render(<ReviewTransaction />);
    await clickSubmit();
    expect(initiateMock).toHaveBeenCalledTimes(1);
    view.unmount();

    if (admitted) await act(async () => row.resolve(transactionId));
    mockBalanceData = [{ ...VALID_TOKEN, balance: 0, balanceBaseUnits: '0' }];
    mockApplyReviewRedirect = true;
    render(<ReviewTransaction />);
    if (!admitted) await act(async () => row.resolve(transactionId));
    await flush();

    expect(navigateMock).toHaveBeenCalledWith(`/generating-transaction/${transactionId}`, 'replacestate');
    expect(initiateMock).toHaveBeenCalledTimes(1);
  });

  const realWoozie = jest.requireActual<typeof import('lib/woozie')>('lib/woozie');

  function ReviewRoute() {
    const { pathname } = realWoozie.useLocation();
    return pathname === '/send/review' ? <ReviewTransaction /> : null;
  }

  function RealReviewRouter() {
    return (
      <realWoozie.LocationProvider>
        <ReviewRoute />
      </realWoozie.LocationProvider>
    );
  }

  function enterRealReviewRoute(entry: string) {
    setCompactReview(entry);
    mockUseRealReviewRouting = true;
    navigateMock.mockImplementation(realWoozie.navigate);
    realWoozie.navigate(`/send/review?${mockSearch}`, realWoozie.HistoryAction.Replace);
  }

  it.each(['mounted', 'pending remount', 'admitted remount'] as const)(
    'stays on progress after compact Send handoff through Woozie (%s)',
    async mode => {
      enterRealReviewRoute(`review-with-real-router-${mode.replace(' ', '-')}`);
      const row = deferred<string>();
      const transactionId = 'settled-real-router-row';
      initiateMock.mockReturnValueOnce(row.promise);
      const view = render(<RealReviewRouter />);
      await clickSubmit();
      if (mode !== 'mounted') view.unmount();
      if (mode === 'admitted remount') await act(async () => row.resolve(transactionId));
      mockBalanceData = [{ ...VALID_TOKEN, balance: 0, balanceBaseUnits: '0' }];

      const paths: string[] = [];
      const unlisten = realWoozie.listen(() => paths.push(realWoozie.createLocationState().pathname));
      try {
        if (mode === 'mounted') view.rerender(<RealReviewRouter />);
        else render(<RealReviewRouter />);
        if (mode !== 'admitted remount') await act(async () => row.resolve(transactionId));
        await flush();

        const progressPath = `/generating-transaction/${transactionId}`;
        expect(realWoozie.createLocationState().pathname).toBe(progressPath);
        expect(paths).toEqual([progressPath]);
        expect(initiateMock).toHaveBeenCalledTimes(1);
      } finally {
        unlisten();
      }
    }
  );

  it('redirects a fresh compact Send with insufficient balance through Woozie', async () => {
    enterRealReviewRoute('fresh-invalid-balance-real-router');
    mockBalanceData = [{ ...VALID_TOKEN, balance: 0, balanceBaseUnits: '0' }];
    render(<RealReviewRouter />);
    await flush();

    expect(realWoozie.createLocationState().pathname).toBe('/send');
    expect(initiateMock).not.toHaveBeenCalled();
  });

  it('a different review entry can submit while another entry is pending', async () => {
    setCompactReview('first-independent-entry');
    const first = deferred<string>();
    initiateMock.mockReturnValueOnce(first.promise).mockResolvedValueOnce('row-independent');
    const review = render(<ReviewTransaction />);
    await clickSubmit();
    review.unmount();

    setCompactReview('second-independent-entry');
    render(<ReviewTransaction />);
    await clickSubmit();
    await act(async () => first.resolve('row-original-entry'));

    expect(initiateMock).toHaveBeenCalledTimes(2);
    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/row-independent', 'replacestate');
    expect(navigateMock).not.toHaveBeenCalledWith('/generating-transaction/row-original-entry', 'replacestate');
  });

  it("a different account does not take a pending review entry's row", async () => {
    setCompactReview('entry-scoped-to-account');
    const row = deferred<string>();
    initiateMock.mockReturnValueOnce(row.promise);
    const review = render(<ReviewTransaction />);
    await clickSubmit();
    review.unmount();

    mockPublicKey = 'pubkey-2';
    render(<ReviewTransaction />);
    await act(async () => row.resolve('row-for-first-account'));

    expect(navigateMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
  });

  it('keeps a new review telemetry generation separate from a previously parked admission', async () => {
    const firstRow = deferred<string>();
    const secondRow = deferred<string>();
    initiateMock.mockReturnValueOnce(firstRow.promise).mockReturnValueOnce(secondRow.promise);
    setCompactReview('telemetry-original-review');
    const review = render(<ReviewTransaction />);
    await clickSubmit();
    review.unmount();

    setCompactReview('telemetry-new-review');
    render(<ReviewTransaction />);
    await clickSubmit();
    expect(initiateMock).toHaveBeenCalledTimes(2);
    expect(handleAt(0).cancel).toHaveBeenCalledTimes(1);

    await act(async () => firstRow.resolve('previous-admitted-row'));
    expect(handleAt(1).complete).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
    await act(async () => secondRow.resolve('new-admitted-row'));
    expect(handleAt(1).complete).toHaveBeenCalledTimes(1);
    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/new-admitted-row', 'replacestate');
  });

  it('a failed admission releases the review entry so the same review can submit again', async () => {
    setCompactReview('failed-review-entry');
    const row = deferred<string>();
    initiateMock.mockReturnValueOnce(row.promise).mockResolvedValueOnce('row-after-recovery');
    const review = render(<ReviewTransaction />);
    await clickSubmit();
    review.unmount();

    await act(async () => row.reject(new Error('mock admission declined')));
    render(<ReviewTransaction />);
    await clickSubmit();

    expect(initiateMock).toHaveBeenCalledTimes(2);
    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/row-after-recovery', 'replacestate');
  });

  it('covering the review during same-chain admission does not arm a second confirm', async () => {
    const row = deferred<string>();
    initiateMock.mockReturnValueOnce(row.promise);
    enterSendFlow();
    setValidRoute();
    const review = (active: boolean) => (
      <PageActiveContext.Provider value={active}>
        <ReviewTransaction />
      </PageActiveContext.Provider>
    );
    const view = render(review(true));
    await flush();
    fireEvent.click(screen.getByTestId('send-review-submit'));
    await waitFor(() => expect(initiateMock).toHaveBeenCalledTimes(1));

    view.rerender(review(false));
    view.rerender(review(true));
    const wasDisabled = screen.getByTestId('send-review-submit').hasAttribute('disabled');
    if (!wasDisabled) {
      fireEvent.click(screen.getByTestId('send-review-submit'));
      await flush();
    }
    await act(async () => row.resolve('tx-admitted'));
    await flush();

    expect(initiateMock).toHaveBeenCalledTimes(1);
    expect(wasDisabled).toBe(true);
    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/tx-admitted', 'replacestate');
  });

  it('does not misclassify a submit following a pre-submit assessSpendingLimit error as a retry', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      enterSendFlow();
      setValidRoute();
      mockWalletStoreState.assessSpendingLimit
        .mockRejectedValueOnce(new Error('limit read failed'))
        .mockResolvedValueOnce(undefined as any);
      render(<ReviewTransaction />);
      await flush();

      await clickSubmit();
      await clickSubmit();

      expect(initiateMock).toHaveBeenCalledTimes(1);
      expect(handleAt(0).complete).toHaveBeenCalledTimes(1);
      expect(reportTelemetryEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          phase: 'step',
          flow: 'send',
          step: 'review',
          stepAction: 'submit'
        })
      );
      expect(reportTelemetryEventMock).not.toHaveBeenCalledWith(
        expect.objectContaining({
          stepAction: 'retry'
        })
      );
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('carries passive post-failure review dwell into retry and closes failed flowId with no post-ended events', async () => {
    let clock = 2_000;
    const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => clock);
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      enterSendFlow();
      setValidRoute();
      initiateMock.mockRejectedValueOnce(new Error('rpc down')).mockResolvedValueOnce('tx-ok');
      const firstView = render(<ReviewTransaction />);
      await flush();

      let stepCountAtFail = -1;
      handleAt(0).fail.mockImplementationOnce(() => {
        stepCountAtFail = reportTelemetryEventMock.mock.calls.length;
      });
      await clickSubmit();
      expect(stepCountAtFail).toBeGreaterThanOrEqual(2);
      const stepEventsAfterFail = () =>
        reportTelemetryEventMock.mock.calls.map(([event]) => event).filter(event => event?.flowId === 'flow-review-1');
      const countBeforeRetry = stepEventsAfterFail().length;

      clock += 350;
      await clickSubmit();

      expect(handleAt(0).fail).toHaveBeenCalledWith('rpc');
      expect(handleAt(1).complete).toHaveBeenCalledTimes(1);
      expect(stepEventsAfterFail()).toHaveLength(countBeforeRetry);
      expect(reportTelemetryEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          phase: 'step',
          flow: 'send',
          flowId: 'flow-review-2',
          step: 'review',
          stepAction: 'retry',
          visibleMs: 350,
          complete: true
        })
      );
      firstView.unmount();

      // Failed submit followed by navigation unmount emits no post-ended review leave and clears active session.
      reportTelemetryEventMock.mockClear();
      initiateMock.mockRejectedValueOnce(new Error('rpc down again'));
      enterSendFlow();
      const secondView = render(<ReviewTransaction />);
      await flush();
      await clickSubmit();
      clock += 180;
      secondView.unmount();

      expect(handleAt(2).fail).toHaveBeenCalledWith('rpc');
      expect(handleAt(2).cancel).not.toHaveBeenCalled();
      expect(hasActiveSendSession()).toBe(false);
      expect(reportTelemetryEventMock.mock.calls.map(([event]) => event)).toEqual([
        expect.objectContaining({
          phase: 'step',
          flow: 'send',
          flowId: 'flow-review-3',
          step: 'review',
          stepAction: 'submit',
          complete: true
        }),
        expect.objectContaining({
          phase: 'step',
          flow: 'send',
          flowId: 'flow-review-3',
          step: 'submitting',
          stepAction: 'leave',
          complete: true
        })
      ]);
    } finally {
      consoleSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it('keeps the open flow alive and emits review back on history popstate unmount to /send', async () => {
    enterSendFlow();
    setValidRoute();
    const { unmount } = render(<ReviewTransaction />);
    await flush();

    mockLocationPathname = '/send';
    unmount();

    expect(createLocationState().pathname).toBe('/send');
    expect(handleAt(0).cancel).not.toHaveBeenCalled();
    expect(reportTelemetryEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'step',
        flow: 'send',
        flowId: 'flow-review-1',
        step: 'review',
        stepAction: 'back',
        complete: true
      })
    );
  });

  it('restores review step when bridgeEpochSend resolves without txId', async () => {
    mockDetectedChain = 'ethereum';
    mockEpochQuote = {
      ...reviewedEpochBinding,
      amount: '4.8',
      decimals: 6,
      loading: false,
      error: null,
      symbol: 'USDC'
    };
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
    mockBalanceData = [VALID_TOKEN];
    bridgeEpochSendMock.mockResolvedValueOnce({} as any);
    enterSendFlow();
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    fireEvent.click(screen.getByTestId('close-btn'));

    expect(reportTelemetryEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ step: 'submitting', stepAction: 'back', complete: true })
    );
    expect(reportTelemetryEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ step: 'review', stepAction: 'close', complete: true })
    );
  });

  it('holds Epoch review until an empty producer result allows another submit', async () => {
    mockDetectedChain = 'ethereum';
    mockEpochQuote = {
      ...reviewedEpochBinding,
      amount: '4.8',
      decimals: 6,
      loading: false,
      error: null,
      symbol: 'USDC'
    };
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
    mockBalanceData = [VALID_TOKEN];
    const attempt1 = deferred<{ txId?: string }>();
    const attempt2 = deferred<{ txId?: string }>();
    bridgeEpochSendMock.mockReturnValueOnce(attempt1.promise as any).mockReturnValueOnce(attempt2.promise as any);
    enterSendFlow();
    render(<ReviewTransaction />);
    await flush();

    fireEvent.click(screen.getByTestId('send-review-submit'));
    await waitFor(() => expect(bridgeEpochSendMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('back-btn'));
    expect(goBackMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();

    await act(async () => attempt1.resolve({}));
    await flush();

    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    expect(reportTelemetryEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ step: 'submitting', stepAction: 'back' })
    );
    fireEvent.click(screen.getByTestId('send-review-submit'));
    await waitFor(() => expect(bridgeEpochSendMock).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();

    await act(async () => {
      attempt2.resolve({ txId: 'epoch-tx-2' });
      await attempt2.promise;
    });
    await flush();

    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/epoch-tx-2', 'replacestate');
    expect(handleAt(0).complete).toHaveBeenCalledTimes(1);
    expect(reportTelemetryEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'step',
        flow: 'send',
        step: 'submitting',
        stepAction: 'continue',
        complete: true
      })
    );
  });

  it('cancels open flows and clears post-failure dwell when Back from direct review returns to a non-/send route', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      setValidRoute();
      mockHistoryPosition = 2;
      enterSendFlow();

      const firstView = render(<ReviewTransaction />);
      await flush();

      goBackMock.mockImplementationOnce(() => {
        mockLocationPathname = '/';
      });
      fireEvent.click(screen.getByTestId('back-btn'));
      firstView.unmount();

      expect(handleAt(0).cancel).toHaveBeenCalledTimes(1);
      expect(hasOpenSendFlow()).toBe(false);
      expect(hasActiveSendSession()).toBe(false);
      expect(reportTelemetryEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          phase: 'step',
          flow: 'send',
          flowId: 'flow-review-1',
          step: 'review',
          stepAction: 'leave'
        })
      );
      expect(reportTelemetryEventMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ flowId: 'flow-review-1', stepAction: 'back' })
      );

      // Failed direct submit followed by Back to '/' clears postFailureDwell without cancelling or emitting post-ended steps.
      reportTelemetryEventMock.mockClear();
      initiateMock.mockRejectedValueOnce(new Error('rpc down'));
      const secondView = render(<ReviewTransaction />);
      await flush();
      await clickSubmit();
      expect(handleAt(1).fail).toHaveBeenCalledWith('rpc');
      expect(hasActiveSendSession()).toBe(true);
      const eventsBeforeBack = reportTelemetryEventMock.mock.calls.length;

      goBackMock.mockImplementationOnce(() => {
        mockLocationPathname = '/';
      });
      fireEvent.click(screen.getByTestId('back-btn'));
      secondView.unmount();

      expect(hasActiveSendSession()).toBe(false);
      expect(handleAt(1).cancel).not.toHaveBeenCalled();
      expect(reportTelemetryEventMock.mock.calls.length).toBe(eventsBeforeBack);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('routes cold-opened compact review Back via /send fallback without wedging close controls', async () => {
    setValidRoute();
    mockHistoryPosition = 0;
    const { unmount } = render(<ReviewTransaction />);
    await flush();

    fireEvent.click(screen.getByTestId('back-btn'));
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).toHaveBeenCalledWith('/send', 'replacestate');
    expect(goBackMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('close-btn'));
    expect(navigateMock).toHaveBeenCalledWith('/');
    unmount();
  });

  it('keeps review step intact when Epoch quote becomes incomplete before post-challenge submit', async () => {
    mockDetectedChain = 'ethereum';
    mockEpochQuote = {
      ...reviewedEpochBinding,
      amount: '4.8',
      decimals: 6,
      loading: false,
      error: null,
      symbol: 'USDC'
    };
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
    mockBalanceData = [VALID_TOKEN];
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
    enterSendFlow();
    const { rerender } = render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    mockEpochQuote = {
      amount: '4.8',
      loading: false,
      error: null,
      symbol: 'USDC',
      address: undefined,
      decimals: undefined,
      validity: undefined
    };
    rerender(<ReviewTransaction />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' })));
    await flush();
    fireEvent.click(screen.getByTestId('close-btn'));

    expect(bridgeEpochSendMock).not.toHaveBeenCalled();
    expect(reportTelemetryEventMock).not.toHaveBeenCalledWith(expect.objectContaining({ step: 'submitting' }));
    expect(reportTelemetryEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ step: 'review', stepAction: 'close', complete: true })
    );
  });

  it('restores review step when an in-flight post-challenge bridge submit is superseded by account change', async () => {
    mockDetectedChain = 'ethereum';
    mockEpochQuote = {
      ...reviewedEpochBinding,
      amount: '4.8',
      decimals: 6,
      loading: false,
      error: null,
      symbol: 'USDC'
    };
    mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
    mockBalanceData = [VALID_TOKEN];
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
    const pendingBridge = deferred<{ txId?: string }>();
    bridgeEpochSendMock.mockReturnValueOnce(pendingBridge.promise as any);
    enterSendFlow();
    const { rerender } = render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' })));
    await flush();

    mockPublicKey = 'pubkey-2';
    rerender(<ReviewTransaction />);
    await flush();

    pendingBridge.resolve({});
    await flush();
    fireEvent.click(screen.getByTestId('close-btn'));

    const submittingBackCalls = reportTelemetryEventMock.mock.calls.filter(
      ([event]) => event?.step === 'submitting' && event?.stepAction === 'back' && event?.complete === true
    );
    expect(submittingBackCalls).toHaveLength(1);
    expect(reportTelemetryEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ step: 'review', stepAction: 'close', complete: true })
    );
  });

  it('ignores stale same-chain txId completion after account change without completing telemetry or navigating', async () => {
    enterSendFlow();
    setValidRoute();
    const pendingSend = deferred<string>();
    initiateMock.mockReturnValueOnce(pendingSend.promise);
    const { rerender } = render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    mockPublicKey = 'pubkey-2';
    rerender(<ReviewTransaction />);
    await flush();

    await act(async () => {
      pendingSend.resolve('stale-tx-1');
    });
    await flush();

    expect(handleAt(0).complete).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('close-btn'));
    expect(reportTelemetryEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ step: 'review', stepAction: 'close', complete: true })
    );
  });

  it('ignores stale same-chain and Epoch rejections after account change without failing flow or marking retry', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      enterSendFlow();
      setValidRoute();
      const pendingSend = deferred<string>();
      initiateMock.mockReturnValueOnce(pendingSend.promise).mockResolvedValueOnce('fresh-tx-2');
      const { rerender, unmount } = render(<ReviewTransaction />);
      await flush();

      await clickSubmit();
      mockPublicKey = 'pubkey-2';
      rerender(<ReviewTransaction />);
      await flush();

      await act(async () => {
        pendingSend.reject(new Error('stale rpc boom'));
      });
      await flush();

      expect(handleAt(0).fail).not.toHaveBeenCalled();
      expect(screen.queryByTestId('review-error')).not.toBeInTheDocument();

      reportTelemetryEventMock.mockClear();
      await clickSubmit();
      expect(handleAt(0).complete).toHaveBeenCalledTimes(1);
      expect(reportTelemetryEventMock).toHaveBeenCalledWith(
        expect.objectContaining({ step: 'review', stepAction: 'submit', complete: true })
      );
      expect(reportTelemetryEventMock).not.toHaveBeenCalledWith(expect.objectContaining({ stepAction: 'retry' }));
      unmount();

      // Stale Epoch rejection after unmount + fresh enterSendFlow never tears down the new session.
      const pendingBridge = deferred<{ txId?: string }>();
      mockDetectedChain = 'ethereum';
      mockEpochQuote = {
        ...reviewedEpochBinding,
        amount: '4.8',
        decimals: 6,
        loading: false,
        error: null,
        symbol: 'USDC'
      };
      mockSearch = 'amount=5&to=0xrecipient&tokenId=tok1&network=sepolia&route=epoch';
      bridgeEpochSendMock.mockReturnValueOnce(pendingBridge.promise as any);
      mockPublicKey = 'pubkey-1';
      enterSendFlow();
      const firstView = render(<ReviewTransaction />);
      await flush();
      await clickSubmit();
      firstView.unmount();

      settleSendFlow(flow => flow.cancel());
      reportTelemetryEventMock.mockClear();
      enterSendFlow();
      mockDetectedChain = 'miden';
      setValidRoute();
      const freshView = render(<ReviewTransaction />);
      await flush();

      await act(async () => {
        pendingBridge.reject(new Error('stale bridge fail'));
      });
      await flush();

      expect(handleAt(2).fail).not.toHaveBeenCalled();
      expect(screen.queryByTestId('review-error')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('close-btn'));
      expect(reportTelemetryEventMock).toHaveBeenCalledWith(
        expect.objectContaining({ flowId: 'flow-review-3', step: 'review', stepAction: 'close', complete: true })
      );
      freshView.unmount();
    } finally {
      consoleSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Miden Name recipient (the `name` URL value)
// ---------------------------------------------------------------------------
describe('ReviewTransaction — Miden Name recipient', () => {
  let warnSpy: jest.SpyInstance;
  const clickSubmit = async () => {
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });
    await flush();
  };

  beforeEach(() => {
    mockNameSupported = true;
    mockSearch = 'amount=5&to=mtst1alice&tokenId=tok1&name=alice.miden';
    mockBalanceData = [VALID_TOKEN];
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('shows the name above the address when a new lookup gives the same address', async () => {
    resolveMidenNameMock.mockResolvedValue('mtst1alice');
    render(<ReviewTransaction />);
    await flush();

    expect(resolveMidenNameMock).toHaveBeenCalledWith('alice', expect.objectContaining({ signal: expect.anything() }));
    expect(screen.getByTestId('review-recipient-name').textContent).toBe('alice.miden');
    expect(screen.getByText('mtst1alice')).toBeInTheDocument();
  });

  it('drops the old name when the RPC changes and rechecks it against that endpoint', async () => {
    resolveMidenNameMock.mockResolvedValueOnce('mtst1alice').mockResolvedValueOnce('mtst1mallory');
    const view = render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('review-recipient-name')).toHaveTextContent('alice.miden');

    mockReviewRpcUrl = 'https://another-rpc.example';
    view.rerender(<ReviewTransaction />);
    expect(screen.queryByTestId('review-recipient-name')).not.toBeInTheDocument();
    await flush();

    expect(resolveMidenNameMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('review-recipient-name')).not.toBeInTheDocument();
    expect(screen.getByText('mtst1alice')).toBeInTheDocument();
  });

  it('drops the name when the new lookup gives a different address', async () => {
    resolveMidenNameMock.mockResolvedValue('mtst1mallory');
    render(<ReviewTransaction />);
    await flush();

    expect(screen.queryByTestId('review-recipient-name')).not.toBeInTheDocument();
    expect(screen.getByText('mtst1alice')).toBeInTheDocument();
    expect(warnSpy).toHaveBeenCalled();
  });

  it('drops the name when the name is not found or the lookup fails', async () => {
    resolveMidenNameMock.mockResolvedValueOnce(null);
    const first = render(<ReviewTransaction />);
    await flush();
    expect(screen.queryByTestId('review-recipient-name')).not.toBeInTheDocument();
    first.unmount();

    resolveMidenNameMock.mockRejectedValueOnce(new Error('rpc down'));
    render(<ReviewTransaction />);
    await flush();
    expect(screen.queryByTestId('review-recipient-name')).not.toBeInTheDocument();
  });

  it('drops the name without a lookup on a network without a deployment', async () => {
    mockNameSupported = false;
    render(<ReviewTransaction />);
    await flush();

    expect(resolveMidenNameMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('review-recipient-name')).not.toBeInTheDocument();
    expect(warnSpy).toHaveBeenCalled();
  });

  it('does no lookup when there is no name', async () => {
    mockSearch = 'amount=5&to=mtst1alice&tokenId=tok1';
    render(<ReviewTransaction />);
    await flush();

    expect(resolveMidenNameMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('review-recipient-name')).not.toBeInTheDocument();
  });

  it('signs the `to` address, never the name', async () => {
    confirmMock.mockResolvedValue(true);
    resolveMidenNameMock.mockResolvedValue('mtst1alice');
    render(<ReviewTransaction />);
    await flush();
    await waitForExpirySeeded();

    await clickSubmit();

    expect(initiateMock).toHaveBeenCalledWith(
      'pubkey-1',
      'mtst1alice',
      'tok1',
      'private',
      12345n,
      999,
      false,
      undefined,
      undefined,
      undefined,
      'alice.miden'
    );
  });
});

describe('ReviewTransaction user-visible errors', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockUseRealBurnMinimum = true;
    jest.mocked(readUsdcxMinimumBurn).mockResolvedValue(1_000_000n);
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    mockUseRealBurnMinimum = false;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const expectReport = async (id: string) => {
    await act(async () => jest.advanceTimersByTimeAsync(999));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    await act(async () => jest.advanceTimersByTimeAsync(1));
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([[id, 'review']]);
    await act(async () => jest.advanceTimersByTimeAsync(1000));
    expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
  };

  const setBurnRoute = (amount = '5.000001') => {
    mockDetectedChain = 'ethereum';
    mockNativeMetadata = { symbol: 'USDCX', decimals: 6 };
    mockBalanceData = [{ ...VALID_TOKEN, tokenId: USDCX_FAUCET_ID_BECH32, metadata: { symbol: 'USDCX', decimals: 6 } }];
    mockSearch = `amount=${amount}&to=0x1111111111111111111111111111111111111111&tokenId=${USDCX_FAUCET_ID_BECH32}&network=arc-testnet&route=usdcx`;
  };

  const setEpochRoute = () => {
    const connection = connections.testnet.find(
      entry => entry.provider === 'epoch' && entry.evm.symbol === 'DAI' && !entry.disabled && entry.routes.send
    );
    const faucetId = connection?.miden.faucetId;
    const outputAddress = connection?.evm.address;
    if (!connection || !faucetId || !outputAddress) throw new Error('Missing active Epoch DAI fixture');
    const snapshot = referenceSnapshot('testnet');
    stringToBigIntMock.mockImplementation(
      jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers').stringToBigInt
    );
    mockBridgeSnapshot = snapshot;
    mockReviewNetwork = 'testnet';
    mockPublicKey = accounts.midenAccount;
    mockDetectedChain = 'ethereum';
    mockBalanceData = [
      {
        ...VALID_TOKEN,
        tokenId: faucetId,
        metadata: { symbol: connection.miden.symbol, decimals: connection.miden.decimals }
      }
    ];
    mockEpochQuote = {
      amount: '4.8',
      loading: false,
      error: null,
      symbol: connection.evm.symbol,
      address: outputAddress,
      decimals: connection.evm.decimals,
      validity: { kind: 'provider' }
    };
    mockSearch = `amount=5&to=${accounts.evmAddress}&tokenId=${faucetId}&network=${connection.evm.network}&route=epoch`;
    return snapshot;
  };

  it('localizes and reports the actual Epoch review refusal after its SDK initialization await', async () => {
    const snapshot = setEpochRoute();
    const changed = structuredClone(snapshot);
    const allocator = changed.config?.['bridge-providers'].epoch;
    if (!allocator) throw new Error('Missing Epoch allocator fixture');
    const originalAllocatorUrl = allocator.allocatorUrl;
    allocator.allocatorUrl = 'https://changed-allocator.example/private';
    const solve = jest.fn();
    mockReviewReadEpochSdk.mockImplementation(async () => {
      mockBridgeSnapshot = changed;
      return { getTaskData: jest.fn(), getIntentQuote: jest.fn(), solveIntent: solve };
    });
    bridgeEpochSendMock.mockImplementation(
      jest.requireActual<typeof import('lib/epoch/epoch-send')>('lib/epoch/epoch-send').bridgeEpochSend
    );
    render(<ReviewTransaction />);
    await flush();
    expect(screen.queryByTestId('review-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });
    expect(bridgeEpochSendMock).toHaveBeenCalledTimes(1);
    expect(mockReviewReadEpochSdk).toHaveBeenCalledTimes(1);
    expect(mockReviewReadEpochSdk).toHaveBeenCalledWith(accounts.evmAddress, originalAllocatorUrl);
    expect(solve).not.toHaveBeenCalled();
    await act(async () => jest.advanceTimersByTimeAsync(1000));
    expect({
      text: screen.getByTestId('review-error').textContent,
      reports: jest.mocked(reportUserVisibleError).mock.calls
    }).toEqual({ text: 'bridgeReviewChanged', reports: [['bridgeReviewChanged', 'review']] });
  });

  it.each([
    new Error('Epoch SDK failed at https://sdk.example/private?amount=123.45'),
    new EpochCollateralNoteMismatchError('amount')
  ])('preserves the Epoch SDK or localized collateral failure without sending its text (%s)', async reason => {
    setEpochRoute();
    bridgeEpochSendMock.mockRejectedValue(reason);
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });
    expect(bridgeEpochSendMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('review-error')).toHaveTextContent(reason.message);
    await expectReport('raw_send_submit_failed');
  });

  it('reports a raw burn submit failure by its site code while retaining its message', async () => {
    setBurnRoute();
    const message = 'Faucet https://faucet.invalid/private?amount=123.45 failed for mtst1private';
    jest.mocked(initiateUsdcxBurn).mockRejectedValueOnce(new Error(message));
    render(<ReviewTransaction />);
    await flush();
    expect(screen.queryByTestId('review-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });

    expect(screen.getByTestId('review-error')).toHaveTextContent(message);
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    await expectReport('raw_send_submit_failed');
  });

  it('reports an unrepresentable review amount with its precision error id', async () => {
    const actualNumbers = jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers');
    stringToBigIntMock.mockImplementation(actualNumbers.stringToBigInt);
    mockSearch = 'amount=1.001&to=0xrecipient&tokenId=tok1';
    mockBalanceData = [{ ...VALID_TOKEN, metadata: { ...VALID_TOKEN.metadata, decimals: 2 } }];
    render(<ReviewTransaction />);
    await flush();

    expect(mockEpochQuoteArgs.amount).toBeUndefined();
    expect(screen.getByTestId('review-error')).toHaveTextContent('amountExceedsTokenDecimals');
    await expectReport('amountExceedsTokenDecimals');
  });

  it('reports the specific UsdcxBurnError code from a burn submit refusal', async () => {
    setBurnRoute();
    jest.mocked(initiateUsdcxBurn).mockRejectedValueOnce(new UsdcxBurnError('usdcxUnsupportedFaucet'));
    render(<ReviewTransaction />);
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });

    expect(screen.getByTestId('review-error')).toHaveTextContent('usdcxUnsupportedFaucet');
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    await expectReport('usdcxUnsupportedFaucet');
  });

  it('waits for burn balance data without reporting an invalid amount', async () => {
    setBurnRoute();
    const balances = mockBalanceData;
    mockBalanceData = undefined;
    const { rerender } = render(<ReviewTransaction />);
    await flush();
    await act(async () => jest.advanceTimersByTimeAsync(1000));

    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    expect({
      error: screen.queryByTestId('review-error')?.textContent,
      reports: jest.mocked(reportUserVisibleError).mock.calls
    }).toEqual({ error: undefined, reports: [] });

    mockBalanceData = balances;
    rerender(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
  });

  it('waits to report unknown native scale until the USDCx balance lands', async () => {
    setBurnRoute();
    mockNativeMetadata = null;
    mockBalancesLoading = true;
    mockBalanceData = [PROVISIONAL_USDCX_BALANCE];
    const { rerender } = render(<ReviewTransaction />);
    await flush();
    await act(async () => jest.advanceTimersByTimeAsync(1000));

    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    expect(screen.queryByTestId('review-error')).not.toBeInTheDocument();
    expect(reportUserVisibleError).not.toHaveBeenCalled();

    mockBalancesLoading = false;
    mockBalanceData = [{ ...PROVISIONAL_USDCX_BALANCE, balance: 100, balanceBaseUnits: '100000000' }];
    rerender(<ReviewTransaction />);
    await flush();

    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    expect(screen.getByTestId('review-error')).toHaveTextContent('unknownTokenScale');
    await expectReport('unknownTokenScale');
  });

  it('does not report the immediate minimum or a pending minimum read as a failure', async () => {
    setBurnRoute();
    const minimum = deferred<bigint>();
    jest.mocked(readUsdcxMinimumBurn).mockReturnValueOnce(minimum.promise);
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByText('1 USDCx')).toBeVisible();
    expect(screen.queryByTestId('review-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    await act(async () => jest.advanceTimersByTimeAsync(2000));
    expect(reportUserVisibleError).not.toHaveBeenCalled();

    await act(async () => minimum.resolve(1_000_000n));
    await act(async () => jest.advanceTimersByTimeAsync(1000));
    expect(screen.queryByTestId('review-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it('reports a raw same-chain submit failure by its site code while retaining the message', async () => {
    setValidRoute();
    const message = 'Send 123.45 to mtst1private failed at https://send.invalid/private';
    initiateMock.mockRejectedValueOnce(new Error(message));
    render(<ReviewTransaction />);
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });

    expect(screen.getByTestId('review-error')).toHaveTextContent(message);
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    await expectReport('raw_send_submit_failed');
  });

  it.each([
    new Error('Bridge 123.45 to 0xprivate failed at https://bridge.invalid/private'),
    'Bridge 123.45 to 0xprivate failed at https://bridge.invalid/private'
  ])('reports a raw bridge submit failure without forwarding its runtime value (%s)', async reason => {
    setValidRoute();
    mockDetectedChain = 'ethereum';
    mockSearch += '&network=sepolia&route=agglayer';
    initiateB2AggBridgeMock.mockRejectedValueOnce(reason);
    render(<ReviewTransaction />);
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });

    expect(screen.getByTestId('review-error')).toHaveTextContent(reason instanceof Error ? reason.message : reason);
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    await expectReport('raw_send_submit_failed');
  });

  it('reports the locally known Agglayer token refusal by its translation key', async () => {
    setValidRoute();
    mockDetectedChain = 'ethereum';
    mockSearch += '&network=sepolia&route=agglayer';
    jest.mocked(isAgglayerFaucetAllowed).mockResolvedValueOnce(false);
    render(<ReviewTransaction />);
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });

    expect(screen.getByTestId('review-error')).toHaveTextContent('agglayerTokenUnsupported');
    expect(initiateB2AggBridge).not.toHaveBeenCalled();
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    await expectReport('agglayerTokenUnsupported');
  });

  it('reports a raw pre-submit assessment failure on the review surface', async () => {
    setValidRoute();
    const message = 'Assessment for mtst1private failed at https://limits.invalid/private?amount=123.45';
    mockWalletStoreState.assessSpendingLimit.mockRejectedValueOnce(new Error(message));
    render(<ReviewTransaction />);
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });

    expect(screen.getByTestId('review-error')).toHaveTextContent(message);
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    expect(initiateMock).not.toHaveBeenCalled();
    await expectReport('raw_send_submit_failed');
  });

  it('reports a typed burn submit refusal by its code without forwarding translated parameters', async () => {
    setBurnRoute();
    jest
      .mocked(initiateUsdcxBurn)
      .mockRejectedValueOnce(
        new UsdcxBurnError('usdcxSendMoreThanPayoutFee', { amount: '0.1', network: 'Arc Testnet' })
      );
    render(<ReviewTransaction />);
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });

    expect(screen.getByTestId('review-error')).toHaveTextContent('usdcxSendMoreThanPayoutFee|0.1|Arc Testnet');
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    await expectReport('usdcxSendMoreThanPayoutFee');
  });

  it.each([
    { amount: '5.0000001', minimum: 5_000_000n, id: 'usdcxInvalidAmount', text: 'usdcxInvalidAmount' },
    { amount: '5.000001', minimum: 6_000_000n, id: 'usdcxBelowMinimumBurn', text: 'usdcxBelowMinimumBurn|6' },
    { amount: '0.999999', minimum: 1_000_000n, id: 'usdcxBelowMinimumBurn', text: 'usdcxBelowMinimumBurn|1' }
  ])('reports the displayed $id burn validation refusal after 1000 ms', async ({ amount, minimum, id, text }) => {
    setBurnRoute(amount);
    jest.mocked(readUsdcxMinimumBurn).mockResolvedValueOnce(minimum);
    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByTestId('review-error')).toHaveTextContent(text);
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    await expectReport(id);
  });

  it('reports unknownTokenScale on the review surface while its send remains blocked', async () => {
    setValidRoute();
    mockBalanceData = [UNSCALED_TOKEN];
    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByTestId('review-error')).toHaveTextContent('unknownTokenScale');
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    await expectReport('unknownTokenScale');
  });
});

describe('ReviewTransaction - new recipient tag', () => {
  it('tags a first-time recipient on the To row', async () => {
    setValidRoute();
    mockIsNewRecipient = true;
    render(<ReviewTransaction />);
    await flush();

    expect(within(screen.getByTestId('review-row-to')).getByTestId('review-new-recipient')).toHaveTextContent(
      'newRecipient'
    );
  });

  it('shows no tag for a recipient sent to before', async () => {
    setValidRoute();
    mockIsNewRecipient = false;
    render(<ReviewTransaction />);
    await flush();

    expect(screen.queryByTestId('review-new-recipient')).not.toBeInTheDocument();
  });

  it('shows no tag while the history is still being read', async () => {
    setValidRoute();
    mockIsNewRecipient = undefined;
    render(<ReviewTransaction />);
    await flush();

    expect(screen.queryByTestId('review-new-recipient')).not.toBeInTheDocument();
  });

  it('keeps Send available with the tag shown', async () => {
    setValidRoute();
    mockIsNewRecipient = true;
    render(<ReviewTransaction />);
    await flush();
    await waitForExpirySeeded();

    expect(screen.getByTestId('review-new-recipient')).toBeInTheDocument();
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });
    await flush();
    expect(initiateMock).toHaveBeenCalledWith('pubkey-1', '0xrecipient', 'tok1', 'private', 12345n, 999, false);
  });

  it('asks about the current account and the reviewed address', async () => {
    setValidRoute();
    render(<ReviewTransaction />);
    await flush();

    expect(mockUseIsNewRecipient).toHaveBeenCalledWith('pubkey-1', '0xrecipient');
  });

  it('tags a first-time 0x recipient too', async () => {
    mockDetectedChain = 'ethereum';
    mockBalanceData = [{ ...VALID_TOKEN, tokenId: USDCX_FAUCET_ID_BECH32, metadata: { symbol: 'USDCX', decimals: 6 } }];
    mockSearch = `amount=5.000001&to=0x1111111111111111111111111111111111111111&tokenId=${USDCX_FAUCET_ID_BECH32}&network=arc-testnet&route=usdcx`;
    mockIsNewRecipient = true;
    render(<ReviewTransaction />);
    await flush();

    expect(mockUseIsNewRecipient).toHaveBeenCalledWith('pubkey-1', '0x1111111111111111111111111111111111111111');
    expect(within(screen.getByTestId('review-row-to')).getByTestId('review-new-recipient')).toBeInTheDocument();
  });
});

describe('ReviewTransaction — NEAR Intents', () => {
  const RECIPIENT = '7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV';
  const CONFIG: NearIntentsConfig = { serviceUrl: 'https://one-click.example', chains: [], midenAssets: [] };
  const PAIR: NearIntentsSendPair = {
    chain: { id: 'sol', name: 'Solana', addressKind: 'solana', tokens: [] },
    origin: { assetId: 'miden-mdn', blockchain: 'miden', symbol: 'MDN', decimals: 8, faucetId: 'tok1' },
    destination: { assetId: 'sol-usdc', blockchain: 'sol', symbol: 'USDC', decimals: 6 }
  };
  const QUOTE: OneClickQuoteResponse = {
    correlationId: 'correlation',
    timestamp: '2026-11-11T00:00:00.000Z',
    signature: 'signed',
    quoteRequest: {
      dry: true,
      swapType: 'EXACT_INPUT',
      slippageTolerance: 100,
      originAsset: 'miden-mdn',
      depositType: 'ORIGIN_CHAIN',
      destinationAsset: 'sol-usdc',
      amount: '12345',
      refundTo: 'pubkey-1',
      refundType: 'ORIGIN_CHAIN',
      recipient: RECIPIENT,
      recipientType: 'DESTINATION_CHAIN',
      deadline: '2026-11-11T00:05:00.000Z'
    },
    quote: {
      amountIn: '12345',
      amountInFormatted: '0.00012345',
      amountInUsd: '20',
      minAmountIn: '12345',
      amountOut: '19650000',
      amountOutFormatted: '19.65',
      amountOutUsd: '19.65',
      minAmountOut: '19400000',
      timeEstimate: 22
    }
  };
  const READY: NearIntentsSendQuote = { status: 'ready', pair: PAIR, quote: QUOTE };

  const setNearIntentsRoute = (network = 'solana') => {
    mockDetectedChain = 'solana';
    mockSearch = `amount=5&to=${RECIPIENT}&tokenId=tok1&network=${network}&route=near-intents`;
    mockBalanceData = [VALID_TOKEN];
    mockNearIntentsConfig = CONFIG;
    mockNearIntentsQuote = READY;
  };
  const rowText = (testId: string) => within(screen.getByTestId(testId)).getByTestId('row-children').textContent;
  const clickSubmit = async () => {
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-review-submit'));
    });
    await flush();
  };

  beforeEach(() => {
    jest.mocked(startNearIntentsSend).mockResolvedValue('tx-near');
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('asks for the quote of the token, the chain and the recipient', async () => {
    setNearIntentsRoute();
    render(<ReviewTransaction />);
    await flush();

    expect(mockNearIntentsQuoteArgs).toEqual({
      chainId: 'sol',
      faucetId: 'tok1',
      amount: 12345n,
      recipient: RECIPIENT,
      enabled: true
    });
  });

  it('shows the quote, the minimum, the arrival estimate, the route and the refund note, with no Miden options', async () => {
    setNearIntentsRoute();
    render(<ReviewTransaction />);
    await flush();

    expect(screen.queryByTestId('redirect')).not.toBeInTheDocument();
    expect(rowText('review-row-you-receive')).toBe('≈ 19.65 USDC');
    expect(rowText('review-row-minimum-received')).toBe('19.4 USDC');
    expect(rowText('review-row-arrival')).toBe('nearIntentsSendArrivalSeconds');
    expect(screen.getByText('bridgeRouteNearIntents')).toBeInTheDocument();
    expect(screen.getByText('Solana')).toBeInTheDocument();
    expect(screen.getByTestId('near-intents-refund-note')).toHaveTextContent('nearIntentsSendRefundNote');
    expect(screen.queryByTestId('review-advanced-options')).not.toBeInTheDocument();
    expect(screen.queryByTestId('feature-unavailable-notice')).not.toBeInTheDocument();
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
  });

  it.each<NearIntentsSendQuote>([
    { status: 'loading', pair: PAIR },
    { status: 'error', pair: PAIR, errorCode: 'no_liquidity' },
    { status: 'unsupported' }
  ])('keeps the send disabled while the quote is $status', async quote => {
    setNearIntentsRoute();
    mockNearIntentsQuote = quote;
    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
  });

  it('says why when 1Click has no liquidity for the amount', async () => {
    setNearIntentsRoute();
    mockNearIntentsQuote = { status: 'error', pair: PAIR, errorCode: 'no_liquidity' };
    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByTestId('near-intents-route-error')).toHaveTextContent('nearIntentsSendNoLiquidity');
  });

  it('ignores the Epoch and Agglayer features', async () => {
    setNearIntentsRoute();
    mockBridgeAvailability = { state: 'unavailable', reason: 'service-down', detail: 'down' };
    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
  });

  it('redirects to the send form for a network that NEAR Intents does not serve', async () => {
    setNearIntentsRoute('sepolia');
    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByTestId('redirect')).toHaveTextContent('redirect:/send');
  });

  it('redirects to the send form for an address that is not valid on the network', async () => {
    setNearIntentsRoute();
    jest.mocked(isValidNearIntentsAddress).mockReturnValue(false);
    render(<ReviewTransaction />);
    await flush();

    expect(screen.getByTestId('redirect')).toHaveTextContent('redirect:/send');
  });

  it('runs the spending-limit check, starts the send with the reviewed minimum, and opens the progress page', async () => {
    setNearIntentsRoute();
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(mockWalletStoreState.assessSpendingLimit).toHaveBeenCalledWith('pubkey-1', [
      { faucetId: 'tok1', amount: 12345n }
    ]);
    expect(startNearIntentsSend).toHaveBeenCalledWith({
      config: CONFIG,
      pair: PAIR,
      amount: 12345n,
      recipient: RECIPIENT,
      refundTo: 'pubkey-1',
      network: expect.any(String),
      accountId: 'pubkey-1',
      accountAddress: 'pubkey-1',
      reviewedMinAmountOut: 19_400_000n,
      authorization: undefined,
      signal: expect.any(AbortSignal),
      isCurrent: expect.any(Function)
    });
    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/tx-near', 'replacestate');
    expect(initiateMock).not.toHaveBeenCalled();
    expect(bridgeEpochSendMock).not.toHaveBeenCalled();
  });

  it('names the wait for the deposit address on the button while 1Click makes it', async () => {
    setNearIntentsRoute();
    const pending = deferred<string>();
    jest.mocked(startNearIntentsSend).mockReturnValue(pending.promise);
    render(<ReviewTransaction />);
    await flush();
    expect(screen.getByTestId('send-review-submit')).toHaveTextContent('sendPayment');

    await clickSubmit();
    expect(screen.getByTestId('send-review-submit')).toHaveTextContent('nearIntentsSendGeneratingDepositAddress');
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();

    await act(async () => {
      pending.resolve('tx-near');
    });
    await flush();
    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/tx-near', 'replacestate');
  });

  it('keeps SwipeToConfirm label visible while 1Click creates a deposit address on mobile', async () => {
    const prevMobile = mockIsMobile;
    mockIsMobile = true;
    try {
      setNearIntentsRoute();
      const pending = deferred<string>();
      jest.mocked(startNearIntentsSend).mockReturnValue(pending.promise);
      render(<ReviewTransaction />);
      await flush();
      expect(screen.getByTestId('send-review-submit')).toHaveTextContent('swipeToSend');

      await clickSubmit();
      expect(screen.getByTestId('send-review-submit')).toHaveTextContent('nearIntentsSendGeneratingDepositAddress');
      expect(screen.getByTestId('send-review-submit')).toHaveAttribute('data-loading', 'true');
      expect(screen.getByTestId('send-review-submit')).toHaveAttribute('data-show-label-while-loading', 'true');

      await act(async () => {
        pending.resolve('tx-near');
      });
      await flush();
    } finally {
      mockIsMobile = prevMobile;
    }
  });

  it('aborts and marks stale a pending startNearIntentsSend on unmount and ignores superseded rejections', async () => {
    setNearIntentsRoute();
    const handle: TelemetryHandle = { complete: jest.fn(), cancel: jest.fn(), fail: jest.fn(), step: jest.fn() };
    beginFlowMock.mockReturnValue(handle);
    settleSendFlow(flow => flow.cancel());
    const pending = deferred<string>();
    jest.mocked(startNearIntentsSend).mockReturnValue(pending.promise);
    const { unmount } = render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    const arg = jest.mocked(startNearIntentsSend).mock.calls[0]?.[0];
    expect(arg?.signal).toBeInstanceOf(AbortSignal);
    expect(arg?.signal?.aborted).toBe(false);
    unmount();
    expect(arg?.signal?.aborted).toBe(true);
    expect(arg?.isCurrent?.()).toBe(false);

    await act(async () => {
      pending.resolve('tx-near');
    });
    await flush();
    expect(navigateMock).not.toHaveBeenCalled();
    expect(handle.complete).not.toHaveBeenCalled();
    settleSendFlow(flow => flow.cancel());

    jest.mocked(startNearIntentsSend).mockRejectedValueOnce(new NearIntentsSendSupersededError());
    render(<ReviewTransaction />);
    await flush();
    await clickSubmit();
    expect(screen.queryByTestId('review-error')).not.toBeInTheDocument();
  });

  it('aborts and shields a newer account submission when publicKey changes mid-flight', async () => {
    setNearIntentsRoute();
    const handle: TelemetryHandle = { complete: jest.fn(), cancel: jest.fn(), fail: jest.fn(), step: jest.fn() };
    beginFlowMock.mockReturnValue(handle);
    settleSendFlow(flow => flow.cancel());
    const first = deferred<string>();
    const second = deferred<string>();
    jest.mocked(startNearIntentsSend).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { rerender } = render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    const firstArg = jest.mocked(startNearIntentsSend).mock.calls[0]?.[0];
    expect(firstArg?.signal?.aborted).toBe(false);

    mockPublicKey = 'pubkey-2';
    rerender(<ReviewTransaction />);
    await flush();
    expect(firstArg?.signal?.aborted).toBe(true);
    expect(firstArg?.isCurrent?.()).toBe(false);

    await clickSubmit();
    expect(screen.getByTestId('send-review-submit')).toHaveTextContent('nearIntentsSendGeneratingDepositAddress');

    await act(async () => {
      first.resolve('tx-stale');
    });
    await flush();
    expect(handle.complete).not.toHaveBeenCalled();
    expect(screen.getByTestId('send-review-submit')).toHaveTextContent('nearIntentsSendGeneratingDepositAddress');
    expect(navigateMock).not.toHaveBeenCalled();

    // A stale settlement must not unlock `submittingRef` while the newer submission is still running.
    await clickSubmit();
    expect(startNearIntentsSend).toHaveBeenCalledTimes(2);

    await act(async () => {
      second.resolve('tx-fresh');
    });
    await flush();
    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/tx-fresh', 'replacestate');
    settleSendFlow(flow => flow.cancel());
  });

  it('owns a NEAR row returned after native back without starting another quote', async () => {
    mockIsMobile = true;
    await initMobileBackHandler();
    expect(mockNativeBackListener).toEqual(expect.any(Function));
    setNearIntentsRoute();
    const row = deferred<string>();
    const start = jest.mocked(startNearIntentsSend);
    start.mockReturnValueOnce(row.promise);
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    expect(start).toHaveBeenCalledTimes(1);
    goBackMock.mockImplementationOnce(() => {
      mockLocationPathname = '/send';
    });
    act(() => mockNativeBackListener?.());
    expect(start.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    expect(mockMinimizeApp).not.toHaveBeenCalled();

    await act(async () => row.resolve('tx-admitted'));
    await flush();

    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/tx-admitted', 'replacestate');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('a NEAR row that resolves after its admission guard opens on the same review entry', async () => {
    setNearIntentsRoute();
    mockSearch += '&reviewEntry=near-entry-remount';
    const row = deferred<string>();
    const start = jest.mocked(startNearIntentsSend);
    start.mockReturnValueOnce(row.promise);
    const review = render(<ReviewTransaction />);
    await clickSubmit();
    expect(start.mock.calls[0]?.[0].isCurrent?.()).toBe(true);
    review.unmount();

    await act(async () => row.resolve('near-row-before-remount'));
    expect(navigateMock).not.toHaveBeenCalled();
    render(<ReviewTransaction />);
    await flush();

    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/near-row-before-remount', 'replacestate');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('keeps NEAR review active after the deposit passes its pre-queue guard', async () => {
    mockIsMobile = true;
    await initMobileBackHandler();
    setNearIntentsRoute();
    const row = deferred<string>();
    const start = jest.mocked(startNearIntentsSend);
    start.mockReturnValueOnce(row.promise);
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    const input = start.mock.calls[0]?.[0];
    expect(input?.isCurrent?.()).toBe(true);
    act(() => mockNativeBackListener?.());

    expect(input?.signal?.aborted).toBe(false);
    expect(goBackMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();
    await act(async () => row.resolve('tx-admitted'));
    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/tx-admitted', 'replacestate');
  });

  it('gives the button its label back when the deposit address request fails', async () => {
    setNearIntentsRoute();
    jest.mocked(startNearIntentsSend).mockRejectedValue(new Error('1Click request failed (502)'));
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(screen.getByTestId('send-review-submit')).toHaveTextContent('sendPayment');
    expect(screen.getByTestId('review-error')).toHaveTextContent('oneClickSubmitFailed');
  });

  it('passes the spending-limit authorization to the send', async () => {
    setNearIntentsRoute();
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();
    expect(startNearIntentsSend).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByText('authorize-limit'));
    });
    await flush();

    expect(startNearIntentsSend).toHaveBeenCalledWith(
      expect.objectContaining({ authorization: expect.objectContaining({ id: 'authorization-1' }) })
    );
    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction/tx-near', 'replacestate');
  });

  it.each<[string, unknown, string]>([
    [
      'a lower deposit quote',
      new NearIntentsSendQuoteChangedError(19_400_000n, 18_000_000n),
      'nearIntentsSendQuoteChanged'
    ],
    ['an expired quote', new OneClickDeadlineError('expired'), 'nearIntentsSendQuoteExpired'],
    ['no liquidity', new OneClickHttpError(400, 'no_liquidity'), 'nearIntentsSendNoLiquidity'],
    ['a refused recipient', new OneClickHttpError(400, 'invalid_recipient'), 'nearIntentsSendInvalidRecipient'],
    ['any other failure', new Error('1Click request failed (502)'), 'oneClickSubmitFailed']
  ])('shows an inline message for %s', async (_case, error, message) => {
    setNearIntentsRoute();
    jest.mocked(startNearIntentsSend).mockRejectedValue(error);
    render(<ReviewTransaction />);
    await flush();

    await clickSubmit();

    expect(screen.getByTestId('review-error')).toHaveTextContent(message);
    expect(screen.getByTestId('send-review-submit')).toBeEnabled();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('maps every failure to a registered user-visible error id', () => {
    expect(nearIntentsSendFailureId(new Error('x'))).toBe('oneClickSubmitFailed');
    expect(nearIntentsSendFailureId(new OneClickHttpError(500))).toBe('oneClickSubmitFailed');
  });

  it('finishes Command near-intents admission across Back and unmount so returning to Review opens the admitted row', async () => {
    mockFullPage = true;
    const reviewId = 'near-handoff';
    setNearIntentsRoute();
    mockSearch = `amount=5&to=${RECIPIENT}&tokenId=tok1&network=solana&route=near-intents&commandReviewId=${reviewId}`;
    const queued = deferred<string>();
    jest.mocked(startNearIntentsSend).mockReturnValueOnce(queued.promise);
    const scope = { accountId: 'pubkey-1', network: 'devnet', rpcUrl: 'rpc' };
    function NearSession({ reviewOpen }: { reviewOpen: boolean }) {
      const drafts = useCommandDrafts();
      const [prepared, setPrepared] = useState(false);
      return (
        <>
          <button
            onClick={() => {
              drafts.writeDraft('send', {
                amount: '5',
                recipientAddress: RECIPIENT,
                tokenId: 'tok1',
                bridgeNetwork: 'solana',
                bridgeRoute: 'near-intents',
                reviewId
              });
              setPrepared(true);
            }}
          >
            Prepare near payment
          </button>
          {prepared && reviewOpen && <ReviewTransaction />}
        </>
      );
    }
    const shell = (reviewOpen: boolean) => (
      <CommandShell scope={scope} route={{ kind: 'flow', action: 'send' }}>
        <NearSession reviewOpen={reviewOpen} />
      </CommandShell>
    );
    const view = render(shell(true));
    fireEvent.click(screen.getByRole('button', { name: 'Prepare near payment' }));
    await waitFor(() => expect(screen.getByTestId('send-review-submit')).toBeEnabled());
    fireEvent.click(screen.getByTestId('send-review-submit'));
    await waitFor(() => expect(startNearIntentsSend).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'back' }));
    view.rerender(shell(false));
    view.rerender(shell(true));
    expect(screen.getByTestId('send-review-submit')).toBeDisabled();

    await act(async () => {
      queued.resolve('near-admitted-tx');
      await queued.promise;
    });
    await flush();

    await waitFor(() =>
      expect(screen.getByTestId('redirect')).toHaveTextContent('/generating-transaction-full/near-admitted-tx')
    );
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('omits TokenLogo on the standard fee row until fee faucet ID resolves', async () => {
    mockNativeAssetSyncId = null;
    mockNetworkFeeDetailsOverride = {
      amount: 1230n,
      decimals: 6,
      faucetId: null as unknown as string,
      symbol: 'MIDEN'
    };
    setValidRoute();
    const { rerender } = render(<ReviewTransaction />);
    await flush();

    const feeRow = screen.getByText('sendFee').closest('[data-testid="review-row"]') as HTMLElement;
    expect(feeRow).toHaveTextContent('0.0013 MIDEN');
    expect(within(feeRow).queryByTestId('row-token-logo')).toBeNull();

    mockNativeAssetSyncId = 'fee-faucet';
    mockNetworkFeeDetailsOverride = {
      amount: 1230n,
      decimals: 6,
      faucetId: 'fee-faucet',
      symbol: 'MIDEN'
    };
    rerender(<ReviewTransaction />);
    expect(within(feeRow).getByTestId('row-token-logo')).toHaveAttribute('data-faucet-id', 'fee-faucet');
  });
});
