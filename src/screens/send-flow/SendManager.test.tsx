import React from 'react';

import { userEvent } from '@storybook/test';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';

import { FlowLayout } from 'components/flow/FlowLayout';
import {
  TEST_MIDEN_USDC_FAUCET as MIDEN_USDC_FAUCET,
  publishMockBridgeSnapshot
} from 'lib/epoch/testing/bridge-config';
import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import { TEST_SWAP_TOKENS, TEST_TOKEN_IBTC, TEST_TOKEN_IETH } from 'lib/miden/swap/testing/registry';
import { _setSwapTokensForTest } from 'lib/miden/swap/tokens';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { USD_QUOTE_MAX_AGE_MS } from 'lib/prices/amount';
import type { TokenPriceInfo } from 'lib/prices/binance';
import { hasUnquotedDefaultPrice } from 'lib/prices/unquoted-default';
import type { UsdcxBurnFeeEstimate } from 'lib/shared/types';
import { ROUTE_DWELL_MS } from 'lib/telemetry/use-route-dwell';
import { currentUsdcxFeeScope } from 'lib/usdcx/fee-scope';
import { useCommandDrafts } from 'screens/command/command-drafts';
import { CommandShell } from 'screens/command/CommandShell';
import { MidenAddressError } from 'utils/miden';

import { AmountShortcuts } from './AmountShortcuts';
import type { SendNetwork } from './bridge-networks';
import {
  clearSendDraft,
  compactSendAdmissionKey,
  consumeSendDraft,
  setSendDraft,
  writeCompactSendAdmission
} from './send-draft';
import {
  beginSendSubmitting,
  enterSendFlow,
  hasActiveSendSession,
  hasOpenSendFlow,
  reportSendStep,
  settleSendFlow,
  transitionSendStep
} from './send-telemetry';
import { RECIPIENT_VALIDATION_DEBOUNCE_MS, SendFlow } from './SendManager';
import { SendFlowStep, UIToken } from './types';
import type { EpochQuoteState } from './useEpochQuote';
import { useNearIntentsSendQuote } from './useNearIntentsSendQuote';
import { WalletType } from '../onboarding/types';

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

/**
 * SendManager is a Navigator-hosted, react-hook-form-driven multi-step send
 * flow. We drive it through the exported `SendFlow` wrapper (which also
 * exercises NavigatorWrapper) and mock every module boundary so each branch is
 * reachable deterministically:
 *   - `components/Navigator` is mocked so `cardStack`, `navigateTo`, `goBack`
 *     and the rendered route are fully controllable (this also lets us hit
 *     `renderStep`'s default branch with an unknown route name).
 *   - The four step/drawer child components are mocked into thin harnesses that
 *     surface their props and expose buttons/inputs to fire the callbacks.
 *   - Data hooks, platform gates, the wallet store and woozie navigation are all
 *     jest.fn()s steered per test.
 * The real `./send-draft`, `./types`, `../onboarding/types`, react-hook-form
 * and yup are kept so their integration with SendManager is exercised for real.
 */

// ---------------------------------------------------------------------------
// Mutable control state (all read lazily inside mock factory closures).
// ---------------------------------------------------------------------------
let mockPathname = '/send';
let mockSearch = '';
let mockCardStack: { name: string }[] = [{ name: SendFlowStep.SelectRecipient }];
let mockRenderRouteName: string | undefined;
let mockRealNavigator = false;
let mockLastAmountChange: ((value: string) => void) | undefined;
// The anchorRef each recipient dropdown opens from, recorded so a test can prove it is that pill.
let mockAccountsAnchor: React.RefObject<HTMLElement> | undefined;
let mockAddContactAnchor: React.RefObject<HTMLElement> | undefined;
let mockScanAnchor: React.RefObject<HTMLElement> | undefined;

let mockSelectedToken: any = { id: 'T1', name: 'TKN', decimals: 2, balance: 100, fiatPrice: 1 };
let mockSelectedContact: any = { id: '0xcontact', name: 'Alice', isOwned: false, contactType: 'external' };
let mockRouteFeatureAvailability: Partial<
  Record<'fastBridgeOut' | 'bridgeOut', { state: 'available' | 'loading' | 'unavailable'; reason?: 'off' }>
> = {};
let mockSlowStatus: 'allowed' | 'loading' | 'unsupported' | 'error' = 'allowed';
jest.mock('./useAgglayerEligibility', () => ({ useAgglayerEligibility: () => mockSlowStatus }));
jest.mock('lib/remote-config/use-feature-availability', () => ({
  ...jest.requireActual<typeof import('lib/remote-config/use-feature-availability')>(
    'lib/remote-config/use-feature-availability'
  ),
  useFeatureAvailability: (feature: 'fastBridgeOut' | 'bridgeOut') =>
    mockRouteFeatureAvailability[feature] ?? { state: 'available' }
}));

let capturedBackHandler: (() => boolean) | null = null;
let capturedBackHandlerDeps: unknown[] | null = null;

/** Same comparison React uses for a deps array: same length, `Object.is` per slot. */
function sameDeps(a: unknown[], b: unknown[]): boolean {
  return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
}

const navigateToMock = jest.fn();
const goBackMock = jest.fn();
const navigateMock = jest.fn();

const useAccountMock = jest.fn(() => ({ publicKey: 'me-pk' }) as any);
const useAllAccountsMock = jest.fn(() => [] as any[]);
const useAllBalancesMock = jest.fn((_address?: string): { data: any; isLoading?: boolean } => ({ data: undefined }));
let mockBalancesLoading = false;
let mockHiddenTokensLoaded = true;
let mockHiddenTokenIds = new Set<string>();
let mockRpcUrl = 'https://testnet.example';
const nameRegistryScope = () => JSON.stringify([getEffectiveNetworkName(), mockRpcUrl]);
const useAllTokensBaseMetadataMock = jest.fn(() => ({}) as any);
const useFilteredContactsMock = jest.fn(() => ({ contacts: [] as any[] }));
const useRecentRecipientsMock = jest.fn((_accountId?: string | null) => [] as any[]);
const useHideNavbarWhileOpenMock = jest.fn();
const useMobileBackHandlerMock = jest.fn();

const isValidMidenAddressMock = jest.fn((addr: string) => !!addr && addr.startsWith('0x'));
const stringToBigIntMock = jest.fn((s: string) => BigInt(Math.floor(parseFloat(s || '0'))));
const isScanAvailableMock = jest.fn(() => false);
const scanQRCodeMock = jest.fn();
// `isMobile` now selects the scan path: mobile keeps the native plugin
// (`scanQRCode`), the extension opens the webcam ScanQrDrawer. Defaults to true
// so the existing native-scan tests below exercise `scanQRCode` unchanged; the
// extension drawer tests flip it to false.
const isMobileMock = jest.fn(() => true);
const clipboardReadMock = jest.fn();
// The bridged price entries the testnet config names (the manual mock beside the module).
let mockSendNetwork = 'devnet';
// Testnet before any document has been accepted, as on a first start that cannot reach the config repo.
let mockSendConfigLoaded = true;
jest.mock('lib/remote-config/runtime', () => {
  const fixture = jest.requireActual<typeof import('lib/epoch/testing/bridge-config')>(
    'lib/epoch/testing/bridge-config'
  );
  const devnet = { ...fixture.TEST_BRIDGE_CONFIG_SNAPSHOT, network: 'devnet' };
  const unloaded = { ...fixture.TEST_BRIDGE_CONFIG_SNAPSHOT, config: null, derived: null, status: 'loading' as const };
  return fixture.remoteConfigRuntimeMock(() => {
    if (mockSendNetwork !== 'testnet') return devnet;
    return mockSendConfigLoaded ? fixture.TEST_BRIDGE_CONFIG_SNAPSHOT : unloaded;
  });
});

jest.mock('lib/miden/swap/bridge-price-allowlist');
jest.mock('@capacitor/clipboard', () => ({ Clipboard: { read: () => clipboardReadMock() } }));
// The token prices under test follow the default rule, no price without a quote; pinned here against
// Developer Settings' nominal $1 switch (lib/prices/unquoted-default). The nominal fee case flips it.
jest.mock('lib/prices/unquoted-default', () => ({ hasUnquotedDefaultPrice: jest.fn(() => false) }));
const mockedHasUnquotedDefaultPrice = jest.mocked(hasUnquotedDefaultPrice);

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
    flowId: `flow-sm-${telemetryHandles.length + 1}`,
    runId: 'run-sm-123456789012',
    complete: jest.fn(),
    cancel: jest.fn(),
    fail: jest.fn(),
    step: jest.fn()
  };
  telemetryHandles.push(handle);
  return handle;
});
const classifyErrorMock = jest.fn((_error: unknown) => 'unknown');
const reportTelemetryEventMock = jest.fn();

const closeTransactionModalMock = jest.fn();
const setLastCompletedTxHashMock = jest.fn();
// The real store, whose balance maps the real balance hook reads in the cases that run it in place of the mock.
const realWalletStore = () => jest.requireActual<typeof import('lib/store')>('lib/store').useWalletStore;
const walletStoreState = {
  tokenPrices: { USDC: { price: 3 } } as Record<string, { price: number }>,
  isTransactionModalOpen: false,
  lastCompletedTxHash: null as string | null,
  closeTransactionModal: closeTransactionModalMock,
  setLastCompletedTxHash: setLastCompletedTxHashMock,
  get balances() {
    return realWalletStore().getState().balances;
  },
  get balancesLoading() {
    return realWalletStore().getState().balancesLoading;
  },
  get balanceReadFailed() {
    return realWalletStore().getState().balanceReadFailed;
  },
  get balanceReadInFlight() {
    return realWalletStore().getState().balanceReadInFlight;
  },
  get balancesLastFetched() {
    return realWalletStore().getState().balancesLastFetched;
  },
  // A read the real hook starts stores nothing; a case lands its rows itself.
  fetchBalances: jest.fn(async () => undefined)
};

// ---------------------------------------------------------------------------
// Module mocks.
// ---------------------------------------------------------------------------
jest.mock('screens/command/CommandHomePrompts', () => ({ CommandHomePrompts: () => null }));
jest.mock('screens/command/CommandPortfolio', () => ({ CommandPortfolio: () => null }));
jest.mock('screens/command/CommandRecentActions', () => ({ CommandRecentActions: () => null }));

jest.mock('components/Navigator', () => {
  const actual = jest.requireActual<typeof import('components/Navigator')>('components/Navigator');
  return {
    __esModule: true,
    useNavigator: () =>
      mockRealNavigator
        ? actual.useNavigator()
        : { navigateTo: navigateToMock, goBack: goBackMock, cardStack: mockCardStack },
    NavigatorProvider: ({ children, initialRouteName, initialRouteNames, ...props }: any) =>
      mockRealNavigator ? (
        <actual.NavigatorProvider initialRouteNames={initialRouteNames} {...props}>
          {children}
        </actual.NavigatorProvider>
      ) : (
        <div data-testid="nav-provider" data-initial-stack={(initialRouteNames ?? [initialRouteName]).join(',')}>
          {children}
        </div>
      ),
    Navigator: ({ renderRoute }: any) => {
      if (mockRealNavigator) return <actual.Navigator renderRoute={renderRoute} />;
      const name = mockRenderRouteName ?? mockCardStack[mockCardStack.length - 1]?.name;
      return <div data-testid="navigator">{renderRoute({ name, animationIn: 'push', animationOut: 'pop' }, 0)}</div>;
    }
  };
});

jest.mock('./SelectRecipient', () => ({
  SelectRecipient: (props: any) =>
    mockRealNavigator ? (
      <FlowLayout title="Recipient" onBack={props.onBack} footer={<button onClick={props.onConfirm}>Continue</button>}>
        <div data-testid="select-recipient">
          <button data-testid="sr-network-sepolia" onClick={() => props.onSelectNetwork('sepolia')} />
          <textarea data-testid="sr-input" onChange={props.onAddressChange} />
          <button data-testid="sr-confirm" onClick={props.onConfirm} />
        </div>
      </FlowLayout>
    ) : (
      <div data-testid="select-recipient">
        <span data-testid="sr-address">{props.address}</span>
        <span data-testid="sr-network">{props.network ?? ''}</span>
        <span data-testid="sr-valid">{String(props.isValidAddress)}</span>
        <span data-testid="sr-evidence">{JSON.stringify(props.errorDiagnostics ?? null)}</span>
        <span data-testid="sr-error">{props.error ?? ''}</span>
        <span data-testid="sr-name">{props.recipientName ?? ''}</span>
        <textarea data-testid="sr-input" onChange={props.onAddressChange} />
        <span data-testid="sr-canadd">{String(props.canAddContact)}</span>
        <span data-testid="sr-recents">{JSON.stringify(props.recents)}</span>
        <span data-testid="sr-networks">{JSON.stringify(props.networks.map((n: any) => n.id))}</span>
        <button data-testid="sr-addressbook" ref={props.addressBookAnchorRef} onClick={props.onAddressBook} />
        <button data-testid="sr-addcontact" ref={props.addContactAnchorRef} onClick={props.onAddContact} />
        <button data-testid="sr-selectrecent" onClick={() => props.onSelectRecent(props.recents[0])} />
        {props.onScan && <button data-testid="sr-scan" ref={props.scanAnchorRef} onClick={props.onScan} />}
        {props.onPaste && !props.address && <button data-testid="sr-paste" onClick={props.onPaste} />}
        {!props.isValidAddress && (
          <button data-testid="sr-network-miden" onClick={() => props.onSelectNetwork('miden')} />
        )}
        {props.networks.map((network: { id: string }) => (
          <button
            key={network.id}
            data-testid={`sr-network-${network.id}`}
            onClick={() => props.onSelectNetwork(network.id)}
          />
        ))}
        <button data-testid="sr-confirm" onClick={props.onConfirm} />
      </div>
    )
}));

jest.mock('./ScanQrDrawer', () => ({
  ScanQrDrawer: (props: any) => {
    mockScanAnchor = props.anchorRef;
    return (
      <div data-testid="scan-qr-drawer">
        <span data-testid="scan-open">{String(props.open)}</span>
        <button
          data-testid="scan-detected"
          onClick={() => props.onDetected('mtst1aplqzwh6s4gvcyzsvx726y6xvsgt5qv5qruqqypuyph')}
        />
        <button data-testid="scan-error" onClick={() => props.onError('cameraPermissionDenied')} />
        <button data-testid="scan-close" onClick={() => props.onOpenChange(false)} />
      </div>
    );
  }
}));

jest.mock('./SendAmount', () => ({
  SendAmount: (props: any) =>
    mockRealNavigator ? (
      <FlowLayout title="Amount" onBack={props.onBack} footer={<button onClick={props.onConfirm}>Continue</button>}>
        <div data-testid="select-amount">
          <button data-testid="sa-confirm" onClick={props.onConfirm} />
        </div>
      </FlowLayout>
    ) : (
      <div data-testid="select-amount">
        <span data-testid="sa-token">{props.token ? props.token.name : 'no-token'}</span>
        <span data-testid="sa-token-id">{props.token ? props.token.id : ''}</span>
        <span data-testid="sa-fiat-price">{props.token ? String(props.token.fiatPrice) : ''}</span>
        <span data-testid="sa-balance">{props.token ? String(props.token.balance) : ''}</span>
        <span data-testid="sa-decimals">{props.token ? String(props.token.decimals) : ''}</span>
        <span data-testid="sa-scale-known">{props.token ? String(props.token.scaleIsKnown) : ''}</span>
        <span data-testid="sa-amount">{props.amount}</span>
        <span data-testid="sa-valid">{String(props.isValidAmount)}</span>
        {props.token?.id === mockUsdcxTokenId && props.token && (
          <AmountShortcuts
            balance={props.token.balance}
            decimals={props.token.decimals}
            scaleIsKnown={props.token.scaleIsKnown}
            onAmountChange={props.onAmountChange}
            disabled={props.maxDisabled}
            testIdPrefix="send-amount"
          />
        )}
        <span data-testid="sa-max-disabled">{String(!!props.maxDisabled)}</span>
        <span data-testid="sa-token-held">{String(!!props.tokenHeld)}</span>
        <span data-testid="sa-error">{props.error ?? ''}</span>
        <span data-testid="sa-diagnostics">{JSON.stringify(props.errorDiagnostics ?? null)}</span>
        <span data-testid="sa-error-values">{JSON.stringify(props.errorValues ?? null)}</span>
        <span data-testid="sa-recipient">{props.recipientName ?? props.recipientAddress}</span>
        <span data-testid="sa-network">{props.network ?? ''}</span>
        <button type="button" data-testid="sa-receive" onClick={props.onReceive} />
        <input
          data-testid="sa-input"
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
            mockLastAmountChange = props.onAmountChange;
            props.onAmountChange(e.target.value);
          }}
        />
        <button type="button" data-testid="sa-selecttoken" onClick={props.onSelectToken} />
        {props.onBack && <button type="button" data-testid="sa-back" onClick={props.onBack} />}
        <button type="button" data-testid="sa-confirm" onClick={props.onConfirm} />
      </div>
    )
}));

jest.mock('./SelectToken', () => ({
  SelectTokenDrawer: (props: any) => (
    <div data-testid="token-drawer">
      <span data-testid="td-open">{String(props.open)}</span>
      <span data-testid="td-usdcx-only">{String(props.usdcxOnly)}</span>
      <span data-testid="td-chain">{props.destinationNetwork?.chainId}</span>
      <button data-testid="td-select" onClick={() => props.onSelect(mockSelectedToken)} />
      <button data-testid="td-close" onClick={() => props.onOpenChange(false)} />
    </div>
  )
}));

jest.mock('./AccountsList', () => ({
  AccountsListDrawer: (props: any) => {
    mockAccountsAnchor = props.anchorRef;
    return (
      <div data-testid="accounts-drawer">
        <span data-testid="ad-open">{String(props.open)}</span>
        <span data-testid="ad-recipient">{props.recipientAccountId ?? ''}</span>
        <span data-testid="ad-accounts">{JSON.stringify(props.accounts)}</span>
        <button data-testid="ad-select" onClick={() => props.onSelectContact(mockSelectedContact)} />
        <button data-testid="ad-close" onClick={() => props.onOpenChange(false)} />
      </div>
    );
  }
}));

// The add-contact sheet has its own tests; stub it to its observable props.
jest.mock('./AddContactDrawer', () => ({
  AddContactDrawer: (props: any) => {
    mockAddContactAnchor = props.anchorRef;
    return (
      <div data-testid="add-contact-drawer">
        <span data-testid="acd-open">{String(props.open)}</span>
        <span data-testid="acd-address">{props.address ?? ''}</span>
        <span data-testid="acd-network">{props.network ?? ''}</span>
        <button data-testid="acd-close" onClick={() => props.onOpenChange(false)} />
        {/* Lets a test put the sheet into the in-flight-write state the real SheetBody reports. */}
        <button data-testid="acd-busy" onClick={() => props.onBusyChange?.(true)} />
      </div>
    );
  }
}));

// Recents come from Dexie; drive them from the test instead of the real DB.
jest.mock('./useRecentRecipients', () => ({
  useRecentRecipients: (...a: any[]) => useRecentRecipientsMock(...a)
}));

let mockBridgeNetworks: Array<{ id: string; name: string; chainId: number }> = [];
// When set, the networks every send offers, one stable array as the real list is while the snapshot holds.
// An entry with `nearIntentsChainId` is a bridge network that NEAR Intents also serves.
let mockOfferedNetworks: Array<{ id: string; name: string; chainId: number; nearIntentsChainId?: string }> | undefined;
// The NEAR Intents networks that the union list adds after the bridge networks. Empty while NEAR Intents is off.
const SOLANA_NETWORK: SendNetwork = {
  id: 'solana',
  name: 'Solana',
  kind: 'solana',
  nearIntentsChainId: 'sol',
  bridge: false
};
let mockNearIntentsNetworks: SendNetwork[] = [];
jest.mock('./bridge-networks', () => {
  // One union array per pair of source arrays, as the real list is one array per snapshot.
  const unions = new WeakMap<object, WeakMap<object, SendNetwork[]>>();
  const union = (
    bridges: Array<{ id: string; name: string; chainId: number; nearIntentsChainId?: string }>,
    near: SendNetwork[]
  ) => {
    const byNear = unions.get(bridges) ?? new WeakMap<object, SendNetwork[]>();
    unions.set(bridges, byNear);
    const cached = byNear.get(near);
    if (cached) return cached;
    const list: SendNetwork[] = [
      ...bridges.map(network => ({ ...network, kind: 'evm' as const, bridge: true })),
      ...near
    ];
    byNear.set(near, list);
    return list;
  };
  const sepolia = { id: 'sepolia', name: 'Sepolia', chainId: 11155111 };
  // The testnet USDCx destinations, in the destination table's order.
  const usdcxNetworks = [
    { id: 'arc-testnet', name: 'Arc Testnet', chainId: 5042002 },
    sepolia,
    { id: 'arbitrum-sepolia', name: 'Arbitrum Sepolia', chainId: 421614 },
    { id: 'base-sepolia', name: 'Base Sepolia', chainId: 84532 }
  ];
  const sepoliaOnly = [sepolia];
  return {
    defaultBridgeNetwork: () => sepolia,
    get BRIDGE_NETWORKS() {
      return mockBridgeNetworks;
    },
    getBridgeNetwork: (id: string | undefined) =>
      [...(mockOfferedNetworks ?? usdcxNetworks), ...mockBridgeNetworks].find(chain => chain.id === id),
    usdcxBridgeNetworks: () => usdcxNetworks,
    defaultUsdcxBridgeNetwork: () => usdcxNetworks[0],
    isUsdcxBridgeNetwork: (id: string | undefined) => usdcxNetworks.some(n => n.id === id),
    isEpochBridgeNetwork: (id: string | undefined) => id === sepolia.id,
    sendNetworks: (usdcxWithdrawals: boolean) =>
      union(mockOfferedNetworks ?? (usdcxWithdrawals ? usdcxNetworks : sepoliaOnly), mockNearIntentsNetworks),
    isSendNetworkId: (value: string | null | undefined) =>
      [...mockBridgeNetworks, ...mockNearIntentsNetworks].some(network => network.id === value)
  };
});

// Route support is tested with real config reads in send-token-routes.test.ts.
const mockUnsupportedSendTokens = new Set<string>();
// Set by a test that needs both bridge routes; unset, the token routes follow the rules below.
let mockTokenRoutes: { epoch: boolean; agglayer: boolean } | undefined;
jest.mock('./send-token-routes', () => ({
  canSendTokenToNetwork: (
    _snapshot: object,
    faucetId: string,
    network?: { bridge?: boolean; chainId?: number; nearIntentsChainId?: string }
  ) => {
    if (network?.nearIntentsChainId !== undefined) return true;
    const chainId = network?.bridge ? network.chainId : undefined;
    if (chainId === undefined) return true;
    if (mockTokenRoutes) return mockTokenRoutes.epoch || mockTokenRoutes.agglayer;
    if (mockUnsupportedSendTokens.has(faucetId)) return false;
    return chainId === 11155111 || chainId === 137 || faucetId === mockUsdcxTokenId;
  },
  sendTokenRoutes: (_snapshot: object, faucetId: string, chainId: number) => ({
    epoch: mockTokenRoutes
      ? mockTokenRoutes.epoch
      : (chainId === 11155111 || chainId === 137) && !mockUnsupportedSendTokens.has(faucetId),
    agglayer: mockTokenRoutes?.agglayer ?? false,
    usdcx: faucetId === mockUsdcxTokenId && chainId !== 137
  })
}));

// USDCx withdrawal is offered only for the token id a test names; unset, every token takes the Epoch route.
let mockUsdcxTokenId: string | undefined;
let mockUsdcxWithdrawalNetwork = true;
let mockFaucetMinimum = 1_000_000n;
jest.mock('lib/usdcx/use-burn-minimum', () => ({ useBurnMinimum: () => mockFaucetMinimum }));
jest.mock('lib/usdcx/withdrawal', () => ({
  ...jest.requireActual<typeof import('lib/usdcx/withdrawal')>('lib/usdcx/withdrawal'),
  isUsdcxWithdrawalAvailable: (tokenId: string | undefined, chainId?: number) =>
    !!tokenId && tokenId === mockUsdcxTokenId && chainId !== 137,
  isUsdcxWithdrawalNetwork: () => mockUsdcxWithdrawalNetwork
}));

let mockEpochAmount: string | undefined;
// The Epoch output token's contract: the test document's Sepolia Epoch USDC unless a case sets another.
const TEST_EPOCH_USDC_ADDRESS = '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69';
let mockEpochAddress: `0x${string}` = TEST_EPOCH_USDC_ADDRESS;
let mockEpochDecimals = 6;
let mockEpochQuote: EpochQuoteState | undefined;
const useEpochQuoteMock = jest.fn(
  (_args: { faucetId?: string; enabled: boolean }): EpochQuoteState =>
    mockEpochQuote ?? {
      amount: mockEpochAmount,
      symbol: 'USDC',
      loading: false,
      validity: { kind: 'provider' },
      address: mockEpochAddress,
      decimals: mockEpochDecimals
    }
);
// Output quotes a case gives by contract. Any other contract goes to the real EVM price source.
let mockEvmOutputQuotes: Record<string, TokenPriceInfo> = {};
jest.mock('lib/prices/evm', () => {
  const actual = jest.requireActual<typeof import('lib/prices/evm')>('lib/prices/evm');
  return {
    ...actual,
    evmQuote: (...args: Parameters<typeof actual.evmQuote>) => {
      const [, , address] = args;
      return (address === undefined ? undefined : mockEvmOutputQuotes[address]) ?? actual.evmQuote(...args);
    }
  };
});
jest.mock('./useEpochQuote', () => ({
  useEpochQuote: (args: any) => useEpochQuoteMock(args)
}));
jest.mock('./useNearIntentsSendQuote', () => {
  const actual = jest.requireActual<typeof import('./useNearIntentsSendQuote')>('./useNearIntentsSendQuote');
  return { ...actual, useNearIntentsSendQuote: jest.fn(actual.useNearIntentsSendQuote) };
});

jest.mock('./SendRoute', () => ({
  SendRoute: (props: any) =>
    mockRealNavigator ? (
      <FlowLayout title="Route" onBack={props.onBack} footer={<button onClick={props.onConfirm}>Confirm</button>}>
        <div data-testid="select-route" />
      </FlowLayout>
    ) : (
      <>
        <span data-testid="route-fee">{String(props.fastFeeUsd)}</span>
        <span data-testid="route-selected">{props.route}</span>
        <span data-testid="route-blocked">{String(props.eligibility.blocked)}</span>
        <span data-testid="route-bridges">{String(props.bridgeRoutesAvailable)}</span>
        <span data-testid="route-near-intents">
          {props.nearIntents
            ? `${props.nearIntents.chainId}:${props.nearIntents.recipient}:${String(props.nearIntents.amount)}`
            : ''}
        </span>
        <span data-testid="route-near-intents-quote">{props.nearIntentsQuote.status}</span>
        <span data-testid="route-usdcx">{String(props.usdcxAvailable)}</span>
        <span data-testid="route-usdcx-fee-error">{props.usdcxPayout?.feeIssue}</span>
        <span data-testid="route-usdcx-payout">
          {props.usdcxPayout ? `${props.usdcxPayout.chainId}:${props.usdcxPayout.amount}` : ''}
        </span>
        <button data-testid="route-select-slow" onClick={() => props.onRouteChange('agglayer')} />
        <button data-testid="route-select-usdcx" onClick={() => props.onRouteChange('usdcx')} />
        <button data-testid="route-pick-near-intents" onClick={() => props.onRouteChange('near-intents')} />
        <button data-testid="route-confirm" onClick={props.onConfirm} />
      </>
    )
}));

// The burn fee dry run behind `useBurnFeeReserve`; it never answers unless a case says otherwise.
const mockEstimateUsdcxBurnFee = jest.fn<Promise<UsdcxBurnFeeEstimate>, [string, number]>(() => new Promise(() => {}));
jest.mock('lib/miden/front/client', () => ({
  useMidenContext: () => ({ estimateUsdcxBurnFee: mockEstimateUsdcxBurnFee })
}));

jest.mock('lib/miden/front', () => ({
  useAccount: () => useAccountMock(),
  useAllAccounts: () => useAllAccountsMock(),
  useAllBalances: (address: string) => ({ isLoading: mockBalancesLoading, ...useAllBalancesMock(address) }),
  useAllTokensBaseMetadata: () => useAllTokensBaseMetadataMock()
}));
jest.mock('lib/miden/front/claimable-notes', () => ({
  useClaimableNotes: () => ({ data: undefined, isLoading: false })
}));
jest.mock('app/hooks/useHiddenTokens', () => ({
  useHiddenTokens: () => ({ loaded: mockHiddenTokensLoaded, isHidden: (id: string) => mockHiddenTokenIds.has(id) })
}));
jest.mock('lib/miden-chain/effective-endpoints', () => {
  const listeners = new Set<() => void>();
  return {
    ...jest.requireActual('lib/miden-chain/effective-endpoints'),
    getEffectiveRpcUrl: () => mockRpcUrl,
    subscribeEffectiveEndpoints: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emitEffectiveEndpointsChange: () => listeners.forEach(listener => listener())
  };
});
let mockBaseFee: number | null = 0;
jest.mock('app/hooks/useVerificationBaseFee', () => ({
  __esModule: true,
  default: () => mockBaseFee
}));
let mockNativeId: string | null = 'MIDEN-ID';
jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual<typeof import('lib/miden-chain/native-asset')>('lib/miden-chain/native-asset'),
  getNativeAssetIdSync: () => mockNativeId,
  cacheScope: () => `${mockRpcUrl}|${mockSendNetwork}`
}));
jest.mock('app/hooks/useNativeFeeFaucetId', () => ({
  __esModule: true,
  default: () => mockNativeId
}));
jest.mock('app/hooks/useHasUnreadActivity', () => ({
  useHasUnreadActivity: () => false
}));
jest.mock('lib/miden/front/use-filtered-contacts.hook', () => ({
  useFilteredContacts: () => useFilteredContactsMock()
}));
jest.mock('lib/miden/sdk/helpers', () => ({
  ...jest.requireActual('lib/miden/sdk/helpers'),
  accountIdStringToSdk: (id: string) => ({ toString: () => id })
}));
jest.mock('lib/mobile/useHideNavbarWhileOpen', () => ({
  useHideNavbarWhileOpen: (...a: any[]) => useHideNavbarWhileOpenMock(...a)
}));
jest.mock('lib/mobile/useMobileBackHandler', () => ({
  useMobileBackHandler: (cb: any, deps: any) => useMobileBackHandlerMock(cb, deps)
}));
jest.mock('lib/platform', () => ({ isExtension: () => false, isMobile: () => isMobileMock() }));
jest.mock('lib/qr', () => ({
  isScanAvailable: () => isScanAvailableMock(),
  scanQRCode: () => scanQRCodeMock()
}));
jest.mock('lib/store', () => ({
  useWalletStore: Object.assign((selector: (state: typeof walletStoreState) => unknown) => selector(walletStoreState), {
    getState: () => walletStoreState
  })
}));
jest.mock('lib/woozie', () => ({
  createLocationState: () => ({ historyPosition: 1, href: '/send' }),
  goBack: () => goBackMock(),
  listen: () => () => undefined,
  navigate: (...a: any[]) => navigateMock(...a),
  useLocation: () => ({ pathname: mockPathname, search: mockSearch })
}));
jest.mock('utils/miden', () => {
  const actual = jest.requireActual<typeof import('utils/miden')>('utils/miden');
  return {
    MidenAddressError: actual.MidenAddressError,
    isValidMidenAddress: (a: string) => {
      if (!isValidMidenAddressMock(a)) throw new actual.MidenAddressError('invalid');
      return true;
    },
    isValidEthereumAddress: (a: string) => a.startsWith('0x') && a.length > 2,
    // A Solana address passes by its format alone, as the real check does.
    isValidRecipientAddress: (a: string) => {
      if (a.trim() === MOCK_SOLANA_ADDRESS) return true;
      try {
        return Boolean(isValidMidenAddressMock(a));
      } catch {
        return false;
      }
    },
    detectAddressChain: (a: string) => {
      const trimmed = a.trim();
      if (a.startsWith('0x')) return 'ethereum';
      if (
        trimmed === MOCK_SOLANA_ADDRESS ||
        jest
          .requireActual<typeof import('lib/one-click/address')>('lib/one-click/address')
          .detectNearIntentsAddressKind(trimmed) === 'solana'
      ) {
        return 'solana';
      }
      return 'miden';
    }
  };
});
const MOCK_SOLANA_ADDRESS = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
jest.mock('lib/i18n/numbers', () => ({
  balanceLowerBound: jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers').balanceLowerBound,
  stringToBigInt: (...a: any[]) => (stringToBigIntMock as jest.Mock)(...a),
  // The balance check has to see the real digit shift. The stand-in above floors through parseFloat,
  // which is the comparison this suite is pinning.
  typedAmountExceedsBalance: (...a: [string, number, number]) =>
    jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers').typedAmountExceedsBalance(...a),
  amountExceedsTokenDecimals: (...a: [string, number]) =>
    jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers').amountExceedsTokenDecimals(...a)
}));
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
// The real `./send-telemetry` is kept so the cross-route handoff it exists for is
// exercised for real; only the reporting primitive underneath it is mocked.
jest.mock('lib/telemetry', () => ({
  beginFlow: (flow: string) => beginFlowMock(flow),
  classifyError: (error: unknown) => classifyErrorMock(error)
}));
jest.mock('lib/telemetry/report-flow', () => ({
  reportTelemetryEvent: (event: unknown) => reportTelemetryEventMock(event)
}));

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------
const renderFlow = (isLoading = false) => render(<SendFlow isLoading={isLoading} />);

beforeEach(() => {
  mockFaucetMinimum = 1_000_000n;
  mockSendNetwork = 'devnet';
  mockSendConfigLoaded = true;
  jest.clearAllMocks();
  clearSendDraft();
  mockPathname = '/send';
  mockSearch = '';
  mockCardStack = [{ name: SendFlowStep.SelectRecipient }];
  mockRenderRouteName = undefined;
  mockRealNavigator = false;
  mockLastAmountChange = undefined;
  mockEpochAmount = undefined;
  mockEpochQuote = undefined;
  mockEpochAddress = TEST_EPOCH_USDC_ADDRESS;
  mockEpochDecimals = 6;
  mockEvmOutputQuotes = {};
  mockUsdcxTokenId = undefined;
  mockUnsupportedSendTokens.clear();
  mockTokenRoutes = undefined;
  mockRouteFeatureAvailability = {};
  mockSlowStatus = 'allowed';
  mockUsdcxWithdrawalNetwork = true;
  mockNearIntentsNetworks = [];
  mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 2, balance: 100, fiatPrice: 1 };
  mockSelectedContact = { id: '0xcontact', name: 'Alice', isOwned: false, contactType: 'external' };
  capturedBackHandler = null;
  capturedBackHandlerDeps = null;

  useAccountMock.mockReturnValue({ publicKey: 'me-pk' });
  useAllAccountsMock.mockReturnValue([]);
  mockBaseFee = 0;
  mockBalancesLoading = false;
  mockHiddenTokensLoaded = true;
  mockHiddenTokenIds = new Set();
  mockRpcUrl = 'https://testnet.example';
  mockNativeId = 'MIDEN-ID';
  useAllBalancesMock.mockReturnValue({ data: undefined });
  useAllTokensBaseMetadataMock.mockReturnValue({});
  useFilteredContactsMock.mockReturnValue({ contacts: [] });
  isScanAvailableMock.mockReturnValue(false);
  isMobileMock.mockReturnValue(true);
  isValidMidenAddressMock.mockImplementation((addr: string) => !!addr && addr.startsWith('0x'));
  stringToBigIntMock.mockImplementation((s: string) => BigInt(Math.floor(parseFloat(s || '0'))));

  walletStoreState.isTransactionModalOpen = false;
  walletStoreState.lastCompletedTxHash = null;
  mockNameSupported = false;

  // Capture the back-button handler the way registration actually picks one. The real hook
  // registers inside `useEffect(..., [...deps, onScreen])` with `handler` deliberately excluded
  // from the deps, so the live handler is the one from the render that last CHANGED a dep, not the
  // newest one. Re-capturing on every render hands tests the freshest closure and makes a value
  // missing from the deps array impossible to catch.
  useMobileBackHandlerMock.mockImplementation((cb: any, deps: unknown[] = []) => {
    if (!capturedBackHandlerDeps || !sameDeps(deps, capturedBackHandlerDeps)) {
      capturedBackHandlerDeps = deps;
      capturedBackHandler = cb;
    }
  });
});

afterEach(() => {
  clearSendDraft();
});

// ---------------------------------------------------------------------------
// Rendering / step selection.
// ---------------------------------------------------------------------------
describe('SendManager rendering', () => {
  it('renders the recipient step by default and hides nothing (navbar stays)', () => {
    renderFlow();
    expect(screen.getByTestId('select-recipient')).toBeInTheDocument();
    expect(screen.getByTestId('send-flow')).toBeInTheDocument();
    // currentStep === SelectRecipient on /send -> pastRecipientStep false.
    expect(useHideNavbarWhileOpenMock).toHaveBeenCalledWith(false);
    // Drawers start closed.
    expect(screen.getByTestId('td-open')).toHaveTextContent('false');
    expect(screen.getByTestId('ad-open')).toHaveTextContent('false');
  });

  it('renders the amount step and hides the navbar past the recipient step', () => {
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    renderFlow();
    expect(screen.getByTestId('select-amount')).toBeInTheDocument();
    expect(useHideNavbarWhileOpenMock).toHaveBeenCalledWith(true);
  });

  it.each([SendFlowStep.SelectAmount, SendFlowStep.Route])(
    'hides the top home actions on %s and restores them on back',
    step => {
      mockCardStack = [{ name: step }];
      const view = renderFlow();
      expect(document.body).toHaveAttribute('data-hide-home-actions');
      mockCardStack = [{ name: SendFlowStep.SelectRecipient }];
      view.rerender(<SendFlow isLoading={false} />);
      expect(document.body).not.toHaveAttribute('data-hide-home-actions');
    }
  );

  it('links the amount step fee shortfall notice to Receive', () => {
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    renderFlow();

    fireEvent.click(screen.getByTestId('sa-receive'));

    expect(navigateMock).toHaveBeenCalledWith('/receive');
  });

  it('asks for the navbar hold past the recipient step on any route, leaving visibility to the hook', () => {
    mockPathname = '/';
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    renderFlow();
    expect(useHideNavbarWhileOpenMock).toHaveBeenCalledWith(true);
    expect(useHideNavbarWhileOpenMock).not.toHaveBeenCalledWith(false);
  });

  it('renders the default (empty) branch for an unknown route name', () => {
    mockRenderRouteName = 'TotallyUnknownStep';
    renderFlow();
    expect(screen.getByTestId('navigator')).toBeInTheDocument();
    expect(screen.queryByTestId('select-recipient')).not.toBeInTheDocument();
    expect(screen.queryByTestId('select-amount')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Contacts list memoization.
// ---------------------------------------------------------------------------
describe('contact list assembly', () => {
  it('maps owned accounts (public/private/guardian) and external contacts, filtering self and dupes', () => {
    useAccountMock.mockReturnValue({ publicKey: 'me-pk' });
    useAllAccountsMock.mockReturnValue([
      { publicKey: 'me-pk', name: 'Me', isPublic: true, type: WalletType.OnChain }, // filtered (self)
      { publicKey: 'pub-1', name: 'Pub', isPublic: true, type: WalletType.OnChain },
      { publicKey: 'priv-1', name: 'Priv', isPublic: false, type: WalletType.OffChain },
      { publicKey: 'guard-1', name: 'Guard', isPublic: false, type: WalletType.Guardian }
    ]);
    useFilteredContactsMock.mockReturnValue({
      contacts: [
        { address: 'me-pk', name: 'SelfAddr' }, // filtered (self)
        { address: 'pub-1', name: 'DupOfOwned' }, // filtered (dup of owned account)
        { address: '0xext', name: 'External' } // kept
      ]
    });

    renderFlow();
    const accounts = JSON.parse(screen.getByTestId('ad-accounts').textContent || '[]');
    expect(accounts).toEqual([
      { id: 'pub-1', name: 'Pub', isOwned: true, contactType: 'public', isGuardian: false },
      { id: 'priv-1', name: 'Priv', isOwned: true, contactType: 'private', isGuardian: false },
      { id: 'guard-1', name: 'Guard', isOwned: true, contactType: 'private', isGuardian: true },
      { id: '0xext', name: 'External', isOwned: false, contactType: 'external' }
    ]);
  });

  it('excludes bare, uniform-uppercase, and re-tagged Miden address-book duplicates of active and owned accounts', () => {
    useAccountMock.mockReturnValue({ publicKey: 'mtst1alice_1' });
    useAllAccountsMock.mockReturnValue([
      { publicKey: 'mtst1alice_0', name: 'Alice', isPublic: true, type: WalletType.OnChain },
      { publicKey: 'mtst1bob_0', name: 'Bob', isPublic: false, type: WalletType.OffChain }
    ]);
    useFilteredContactsMock.mockReturnValue({
      contacts: [
        { address: 'mtst1alice', name: 'SelfBare' },
        { address: 'MTST1ALICE', name: 'SelfUpper' },
        { address: 'mtst1bob', name: 'DupBobBare' },
        { address: 'MTST1BOB_1', name: 'DupBobRetagged' },
        { address: '0xext', name: 'External' }
      ]
    });

    renderFlow();
    const accounts = JSON.parse(screen.getByTestId('ad-accounts').textContent || '[]');
    expect(accounts).toEqual([
      { id: 'mtst1bob_0', name: 'Bob', isOwned: true, contactType: 'private', isGuardian: false },
      { id: '0xext', name: 'External', isOwned: false, contactType: 'external' }
    ]);

    fireEvent.change(screen.getByTestId('sr-input'), { target: { value: 'mtst1alice_1' } });
    expect(screen.getByTestId('sr-name')).toHaveTextContent('');
  });
});

// ---------------------------------------------------------------------------
// Stale completion-modal dismissal effect.
// ---------------------------------------------------------------------------
describe('stale transaction modal dismissal', () => {
  it('closes an open modal and clears the last completed hash when entering /send', () => {
    walletStoreState.isTransactionModalOpen = true;
    walletStoreState.lastCompletedTxHash = '0xdone';
    renderFlow();
    expect(closeTransactionModalMock).toHaveBeenCalledWith(true);
    expect(setLastCompletedTxHashMock).toHaveBeenCalledWith(null);
  });

  it('does nothing when the modal is closed and there is no completed hash', () => {
    renderFlow();
    expect(closeTransactionModalMock).not.toHaveBeenCalled();
    expect(setLastCompletedTxHashMock).not.toHaveBeenCalled();
  });

  it('skips the dismissal entirely when not on the /send path', () => {
    mockPathname = '/';
    walletStoreState.isTransactionModalOpen = true;
    walletStoreState.lastCompletedTxHash = '0xdone';
    renderFlow();
    expect(closeTransactionModalMock).not.toHaveBeenCalled();
    expect(setLastCompletedTxHashMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Mobile back handler branches.
// ---------------------------------------------------------------------------
describe('Command Send uses the real SendManager form', () => {
  const validQuote: EpochQuoteState = {
    amount: '1.98',
    symbol: 'USDC',
    loading: false,
    validity: { kind: 'provider' }
  };
  const bridgeCommand = () => (
    <CommandShell
      scope={{ accountId: 'me-pk', network: 'devnet', rpcUrl: 'https://testnet.example' }}
      route={{ kind: 'flow', action: 'send' }}
    >
      <SendFlow isLoading={false} />
    </CommandShell>
  );
  const openBridge = (quote = validQuote) => {
    mockEpochQuote = quote;
    useAllBalancesMock.mockReturnValue({
      data: [
        { tokenId: 'T1', metadata: { symbol: 'TKN', decimals: 6 }, balance: 500 },
        { tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 10 }
      ]
    });
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 6, scaleIsKnown: true, balance: 500, fiatPrice: 1 };
    const view = render(bridgeCommand());
    fireEvent.change(screen.getByTestId('sr-input'), { target: { value: '0xrecipient' } });
    fireEvent.click(screen.getByTestId('sr-network-sepolia'));
    fireEvent.click(screen.getByTestId('td-select'));
    fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '2' } });
    return view;
  };

  it('keeps the Command send draft destination consistent as typing and contacts change the recipient', async () => {
    const evmAddress = `0x${'1'.repeat(40)}`;
    const midenAddress = 'mtst1recipient';
    isValidMidenAddressMock.mockImplementation(address => address === midenAddress || address.length === 42);
    mockNameSupported = true;
    resolveMidenNameMock.mockResolvedValue(midenAddress);
    jest.useFakeTimers();

    function SavedDestination() {
      const draft = useCommandDrafts().readDraft('send');
      return <output data-testid="draft-destination">{draft ? (draft.bridgeNetwork ?? '') : 'no draft'}</output>;
    }
    const command = (key: string) => (
      <CommandShell
        scope={{ accountId: 'me-pk', network: 'devnet', rpcUrl: 'https://testnet.example' }}
        route={{ kind: 'flow', action: 'send' }}
      >
        <SendFlow key={key} isLoading={false} />
        <SavedDestination />
      </CommandShell>
    );
    const destinations = () => ({
      live: screen.getByTestId('sr-network').textContent,
      saved: screen.getByTestId('draft-destination').textContent
    });
    const typeRecipient = async (value: string) => {
      fireEvent.change(screen.getByTestId('sr-input'), { target: { value } });
      await act(async () => {
        jest.advanceTimersByTime(RECIPIENT_VALIDATION_DEBOUNCE_MS);
      });
    };

    try {
      const view = render(command('initial'));
      fireEvent.click(screen.getByTestId('sr-network-sepolia'));
      fireEvent.change(screen.getByTestId('sr-input'), { target: { value: '0' } });
      const partial = destinations();
      expect(screen.getByTestId('sr-error')).toHaveTextContent('invalidMidenAccountId');
      await typeRecipient('0x');
      const incomplete = destinations();
      await typeRecipient(evmAddress);
      const matching = destinations();

      mockSelectedContact = { ...mockSelectedContact, id: `0x${'2'.repeat(40)}` };
      fireEvent.click(screen.getByTestId('ad-select'));
      const networklessContact = destinations();
      mockSelectedContact = { ...mockSelectedContact, id: `0x${'3'.repeat(40)}`, network: 'base-sepolia' };
      fireEvent.click(screen.getByTestId('ad-select'));
      const explicitContact = destinations();

      await typeRecipient('recipient.miden');
      const resolvedMiden = destinations();
      view.rerender(command('remounted'));
      await act(async () => {
        jest.advanceTimersByTime(RECIPIENT_VALIDATION_DEBOUNCE_MS);
      });

      expect({
        partial,
        incomplete,
        matching,
        networklessContact,
        explicitContact,
        resolvedMiden,
        remounted: destinations()
      }).toEqual({
        partial: { live: 'sepolia', saved: 'sepolia' },
        incomplete: { live: 'sepolia', saved: 'sepolia' },
        matching: { live: 'sepolia', saved: 'sepolia' },
        networklessContact: { live: 'sepolia', saved: 'sepolia' },
        explicitContact: { live: 'base-sepolia', saved: 'base-sepolia' },
        resolvedMiden: { live: 'miden', saved: '' },
        remounted: { live: 'miden', saved: '' }
      });
    } finally {
      resolveMidenNameMock.mockReset();
      jest.useRealTimers();
    }
  });

  it.each([
    { network: 'solana', displayed: '' },
    { network: 'miden', displayed: '' },
    { network: 'sepolia', displayed: 'sepolia' }
  ])('reconciles $network when malformed EVM text is pasted into Command Send', ({ network, displayed }) => {
    isMobileMock.mockReturnValue(false);
    mockNearIntentsNetworks = [SOLANA_NETWORK];
    render(bridgeCommand());

    fireEvent.click(screen.getByTestId(`sr-network-${network}`));
    fireEvent.input(screen.getByTestId('sr-input'), { inputType: 'insertFromPaste', target: { value: '0x' } });

    expect(screen.getByTestId('sr-network').textContent).toBe(displayed);
    expect(screen.getByTestId('sr-address')).toHaveTextContent(/^0x$/);
    expect(screen.getByTestId('sr-error')).toHaveTextContent('invalidEthereumAddress');
  });

  it('clears a stale Solana selection from the restored Command draft', () => {
    mockNearIntentsNetworks = [SOLANA_NETWORK];

    function RestoredSend() {
      const { readDraft, writeDraft } = useCommandDrafts();
      const draft = readDraft('send');
      if (!draft) {
        return (
          <button
            onClick={() =>
              writeDraft('send', {
                amount: '7',
                recipientAddress: '0xrecipient',
                tokenId: 'T1',
                bridgeNetwork: 'solana'
              })
            }
          >
            Restore Send
          </button>
        );
      }
      return (
        <>
          <SendFlow isLoading={false} />
          <output data-testid="draft-destination">{draft.bridgeNetwork}</output>
        </>
      );
    }

    render(
      <CommandShell
        scope={{ accountId: 'me-pk', network: 'devnet', rpcUrl: 'https://testnet.example' }}
        route={{ kind: 'flow', action: 'send' }}
      >
        <RestoredSend />
      </CommandShell>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Restore Send' }));

    expect(screen.getByTestId('draft-destination')).toBeEmptyDOMElement();
  });

  it('enables the Command NEAR Intents preview only for a valid recipient on the selected network', () => {
    const evmAddress = `0x${'1'.repeat(40)}`;
    isValidMidenAddressMock.mockImplementation(address => address === evmAddress);
    mockOfferedNetworks = [{ id: 'sepolia', name: 'Sepolia', chainId: 11155111, nearIntentsChainId: 'eth' }];
    try {
      render(bridgeCommand());
      fireEvent.click(screen.getByTestId('sr-network-sepolia'));
      fireEvent.change(screen.getByTestId('sr-input'), { target: { value: '0x' } });
      const previewCalls = jest.mocked(useNearIntentsSendQuote).mock.calls;
      const incomplete = previewCalls.at(-1)?.[0].enabled;
      fireEvent.change(screen.getByTestId('sr-input'), { target: { value: evmAddress } });

      expect([incomplete, previewCalls.at(-1)?.[0].enabled]).toEqual([false, true]);
    } finally {
      mockOfferedNetworks = undefined;
    }
  });

  it.each<EpochQuoteState>([
    { loading: true, symbol: 'USDC' },
    { loading: false, symbol: 'USDC', error: 'Simulated quote failure' },
    { ...validQuote, validity: { kind: 'time', expiresAt: 1 } },
    { ...validQuote, amount: '0' }
  ])('requires a current dynamic quote for Review when Epoch reports %j', async quote => {
    openBridge(quote);

    expect(screen.getByTestId('command-send-review')).toBeDisabled();
    screen.getByTestId('sa-input').focus();
    await userEvent.keyboard('{Enter}');
    fireEvent.click(screen.getByTestId('route-confirm'));
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('can Review AggLayer while the dynamic Epoch quote failed', () => {
    mockTokenRoutes = { epoch: true, agglayer: true };
    openBridge({ loading: false, symbol: 'USDC', error: 'Simulated quote failure' });
    expect(screen.getByTestId('command-send-review')).toBeDisabled();

    fireEvent.click(screen.getByTestId('route-select-slow'));
    expect(screen.getByTestId('command-send-review')).toBeEnabled();
    fireEvent.click(screen.getByTestId('command-send-review'));
    expect(navigateMock).toHaveBeenCalledWith(expect.stringContaining('route=agglayer'));
  });

  it('rechecks the dynamic quote expiration at the moment of handoff', () => {
    const now = jest.spyOn(Date, 'now');
    const expiresAt = Date.now() + 60_000;
    try {
      openBridge({ ...validQuote, validity: { kind: 'time', expiresAt } });
      expect(screen.getByTestId('command-send-review')).toBeEnabled();

      now.mockReturnValue(expiresAt);
      fireEvent.click(screen.getByTestId('route-confirm'));
      expect(navigateMock).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it.each(['loading', 'unsupported', 'error'] as const)(
    'refuses Command Review and direct Enter while Slow registry is %s',
    async status => {
      mockTokenRoutes = { epoch: true, agglayer: true };
      mockSlowStatus = status;
      openBridge();
      fireEvent.click(screen.getByTestId('route-select-slow'));
      expect(screen.getByTestId('route-selected')).toHaveTextContent('agglayer');
      expect(screen.getByTestId('command-send-review')).toBeDisabled();
      screen.getByTestId('sa-input').focus();
      await userEvent.keyboard('{Enter}');
      fireEvent.click(screen.getByTestId('route-confirm'));
      expect(navigateMock).not.toHaveBeenCalled();
      expect(screen.getByTestId('sa-amount')).toHaveTextContent('2');
    }
  );

  it.each([
    ['fastBridgeOut', 'loading'],
    ['fastBridgeOut', 'unavailable'],
    ['bridgeOut', 'loading'],
    ['bridgeOut', 'unavailable']
  ] as const)('refuses a %s feature while %s even via Enter', async (feature, state) => {
    mockRouteFeatureAvailability = { [feature]: state === 'loading' ? { state } : { state, reason: 'off' } };
    if (feature === 'bridgeOut') mockTokenRoutes = { epoch: true, agglayer: true };
    openBridge();
    if (feature === 'bridgeOut') fireEvent.click(screen.getByTestId('route-select-slow'));
    expect(screen.getByTestId('command-send-review')).toBeDisabled();
    screen.getByTestId('sa-input').focus();
    await userEvent.keyboard('{Enter}');
    fireEvent.click(screen.getByTestId('route-confirm'));
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('enforces the inclusive Sepolia minimum in Command Send even via Enter and route confirmation', async () => {
    mockSendNetwork = 'testnet';
    stringToBigIntMock.mockImplementation((value: string) => BigInt(Math.round(Number(value) * 1_000_000)));
    mockUsdcxTokenId = 'T1';
    openBridge();
    expect(screen.getByTestId('route-selected')).toHaveTextContent('usdcx');
    expect(screen.getByTestId('command-send-review')).toBeDisabled();
    screen.getByTestId('sa-input').focus();
    await userEvent.keyboard('{Enter}');
    fireEvent.click(screen.getByTestId('route-confirm'));
    expect(navigateMock).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '3.000000' } });
    expect(screen.getByTestId('command-send-review')).toBeEnabled();
    fireEvent.click(screen.getByTestId('command-send-review'));
    expect(navigateMock).toHaveBeenCalledWith(expect.stringContaining('route=usdcx'));
  });

  it('refuses USDCx once it becomes unavailable without changing the recipient or amount', async () => {
    mockUsdcxTokenId = 'T1';
    const view = openBridge();
    expect(screen.getByTestId('route-selected')).toHaveTextContent('usdcx');
    mockUsdcxTokenId = undefined;
    view.rerender(bridgeCommand());
    expect(screen.getByTestId('route-selected')).toHaveTextContent('usdcx');
    expect(screen.getByTestId('command-send-review')).toBeDisabled();
    screen.getByTestId('sa-input').focus();
    await userEvent.keyboard('{Enter}');
    fireEvent.click(screen.getByTestId('route-confirm'));
    expect(navigateMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('sa-amount')).toHaveTextContent('2');
  });

  it('uses the pinned footer as the amount form submit on Enter, with one review handoff after a click', async () => {
    openBridge();
    const field = screen.getByTestId('sa-input');
    const submit = screen.getByTestId('command-send-review');
    const form = field.closest('form');
    expect(form).not.toBeNull();
    expect(submit).toHaveAttribute('type', 'submit');
    expect(submit).toHaveAttribute('form', form?.id);
    if (!(submit instanceof HTMLButtonElement)) throw new Error('Review must be a button');
    expect(submit.form).toBe(form);
    field.focus();
    await userEvent.keyboard('{Enter}');
    expect(navigateMock).toHaveBeenCalledTimes(1);
    fireEvent.click(submit);
    expect(navigateMock).toHaveBeenCalledTimes(1);
  });

  it('keeps token and route pickers non-submitting inside the composed form', () => {
    mockTokenRoutes = { epoch: true, agglayer: true };
    openBridge();
    expect(screen.getByTestId('command-send-review')).toBeEnabled();
    fireEvent.click(screen.getByTestId('sa-selecttoken'));
    expect(screen.getByTestId('td-open')).toHaveTextContent('true');
    fireEvent.click(screen.getByTestId('route-select-slow'));
    expect(screen.getByTestId('route-selected')).toHaveTextContent('agglayer');
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('allows the admitted Slow route through the same guarded Review handler', () => {
    mockTokenRoutes = { epoch: true, agglayer: true };
    openBridge();
    fireEvent.click(screen.getByTestId('route-select-slow'));
    expect(screen.getByTestId('command-send-review')).toBeEnabled();
    fireEvent.click(screen.getByTestId('command-send-review'));
    expect(navigateMock).toHaveBeenCalledWith(expect.stringContaining('route=agglayer'));
  });

  it('gives a Command-authored Send review link an ephemeral handoff identity', () => {
    openBridge();
    fireEvent.click(screen.getByTestId('command-send-review'));
    const path: unknown = navigateMock.mock.calls[0]?.[0];
    if (typeof path !== 'string') throw new Error('Missing Command review handoff');
    expect(new URL(path, 'https://wallet.invalid').searchParams.get('commandReviewId')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
  });

  it.each([
    ['pending', 'bridge', '/send/review?', 'none'],
    ['admitted', 'bridge', '/generating-transaction-full/original-bridge-row', 'none'],
    ['pending', 'Miden Name', '/send/review?', 'matching'],
    ['pending', 'Miden Name', '/send/review?', 'old registry'],
    ['pending', 'Miden Name', '/send/review?', 'different address']
  ])('resumes the original %s %s Send to %s with %s metadata', async (status, kind, destination, nameMetadata) => {
    mockTokenRoutes = { epoch: true, agglayer: true };
    useAllBalancesMock.mockReturnValue({
      data: [{ tokenId: 'T1', metadata: { symbol: 'TKN', decimals: 6 }, balance: 500 }]
    });
    const bridge = kind === 'bridge';
    const recipientAddress = bridge ? '0xrecipient' : 'mtst1alice';
    if (!bridge) {
      mockNameSupported = true;
      isValidMidenAddressMock.mockImplementation(address => address === recipientAddress);
      if (nameMetadata === 'old registry') resolveMidenNameMock.mockResolvedValueOnce(recipientAddress);
    }
    const bridgeNetwork = bridge ? 'sepolia' : undefined;
    const bridgeRoute = bridge ? 'agglayer' : undefined;
    const intent = JSON.stringify(['original-handoff', '2', recipientAddress, 'T1', bridgeNetwork, bridgeRoute]);
    function Session() {
      const drafts = useCommandDrafts();
      const [back, setBack] = React.useState(false);
      return back ? (
        <>
          <SendFlow isLoading={false} />
          <button onClick={() => drafts.finishSendAdmission(intent, 'original-bridge-row')}>Queue completed</button>
        </>
      ) : (
        <button
          onClick={() => {
            drafts.writeDraft('send', {
              reviewId: 'original-handoff',
              amount: '2',
              recipientAddress,
              tokenId: 'T1',
              bridgeNetwork,
              bridgeRoute,
              ...(!bridge && {
                midenName: {
                  label: 'alice',
                  address: nameMetadata === 'different address' ? 'mtst1alternate' : recipientAddress,
                  input: 'Alice.miden',
                  registryScope: nameMetadata === 'old registry' ? 'old registry scope' : nameRegistryScope()
                }
              })
            });
            drafts.beginSendAdmission(intent);
            setBack(true);
          }}
        >
          Back from pending review
        </button>
      );
    }
    render(
      <CommandShell
        scope={{ accountId: 'me-pk', network: 'devnet', rpcUrl: 'https://testnet.example' }}
        route={{ kind: 'flow', action: 'send' }}
      >
        <Session />
      </CommandShell>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Back from pending review' }));
    await waitFor(() => expect(screen.getByTestId('command-send-review')).toBeEnabled());
    if (status === 'admitted') fireEvent.click(screen.getByRole('button', { name: 'Queue completed' }));
    fireEvent.click(screen.getByTestId('command-send-review'));
    expect(navigateMock).toHaveBeenCalledTimes(1);
    const expected = status === 'pending' ? 'commandReviewId=original-handoff' : destination;
    expect(navigateMock).toHaveBeenCalledWith(expect.stringContaining(expected));
    const params = new URL(navigateMock.mock.calls[0][0], 'https://wallet.invalid').searchParams;
    expect(params.get('to')).toBe(status === 'pending' ? recipientAddress : null);
    expect(params.get('name')).toBe(nameMetadata === 'matching' ? 'alice.miden' : null);
    expect(screen.getByTestId('sr-address')).toHaveTextContent(
      bridge || nameMetadata === 'different address' ? recipientAddress : 'Alice.miden'
    );
  });

  it('edits recipient and exact six-decimal amount together, then restores both after review Back', () => {
    mockEpochQuote = validQuote;
    useAllBalancesMock.mockReturnValue({
      data: [
        { tokenId: 'T1', metadata: { symbol: 'TKN', decimals: 6 }, balance: 500 },
        { tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 10 }
      ]
    });
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 6, balance: 500, fiatPrice: 1 };
    const command = (review: boolean) => (
      <CommandShell
        scope={{ accountId: 'me-pk', network: 'devnet', rpcUrl: 'https://testnet.example' }}
        route={{ kind: 'flow', action: 'send' }}
      >
        {review ? <div data-testid="review-placeholder" /> : <SendFlow isLoading={false} />}
      </CommandShell>
    );
    const view = render(command(false));
    fireEvent.change(screen.getByTestId('sr-input'), { target: { value: '0xrecipient' } });
    fireEvent.click(screen.getByTestId('sr-network-sepolia'));
    fireEvent.click(screen.getByTestId('td-select'));
    fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '7.123456' } });
    expect(screen.getByTestId('sa-amount')).toHaveTextContent('7.123456');
    expect(screen.getByTestId('send-flow')).toContainElement(screen.getByTestId('command-send-composer'));
    expect(screen.getByTestId('command-details')).toContainElement(screen.getByTestId('route-selected'));
    expect(screen.getByTestId('command-send-review').closest('footer')).toHaveAttribute('data-command-footer', 'true');
    fireEvent.click(screen.getByTestId('command-send-review'));
    expect(navigateMock).toHaveBeenCalledWith(expect.stringContaining('amount=7.123456'));
    view.rerender(command(true));
    view.rerender(command(false));
    expect(screen.getByTestId('sr-address')).toHaveTextContent('0xrecipient');
    expect(screen.getByTestId('sa-amount')).toHaveTextContent('7.123456');
  });

  it('refuses canonical self-send and wrong-network addresses without a review handoff', () => {
    render(
      <CommandShell
        scope={{ accountId: 'me-pk', network: 'devnet', rpcUrl: 'https://testnet.example' }}
        route={{ kind: 'flow', action: 'send' }}
      >
        <SendFlow isLoading={false} />
      </CommandShell>
    );
    fireEvent.change(screen.getByTestId('sr-input'), { target: { value: 'me-pk' } });
    expect(screen.getByTestId('sr-error')).toHaveTextContent('cannotSendToSelf');
    expect(screen.getByTestId('command-send-review')).toBeDisabled();
    isValidMidenAddressMock.mockImplementation(() => {
      throw new MidenAddressError('wrong-network');
    });
    fireEvent.change(screen.getByTestId('sr-input'), { target: { value: 'mtst1other' } });
    expect(screen.getByTestId('sr-error')).toHaveTextContent('midenAddressWrongNetwork');
    expect(screen.getByTestId('command-send-review')).toBeDisabled();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('refuses uniform-uppercase Miden self-send against a tagged wallet account', () => {
    useAccountMock.mockReturnValue({ publicKey: 'mtst1alice_0' });
    render(
      <CommandShell
        scope={{ accountId: 'mtst1alice_0', network: 'devnet', rpcUrl: 'https://testnet.example' }}
        route={{ kind: 'flow', action: 'send' }}
      >
        <SendFlow isLoading={false} />
      </CommandShell>
    );
    fireEvent.change(screen.getByTestId('sr-input'), { target: { value: 'MTST1ALICE' } });
    expect(screen.getByTestId('sr-error')).toHaveTextContent('cannotSendToSelf');
    expect(screen.getByTestId('command-send-review')).toBeDisabled();
  });

  it('refuses an unknown-scale token and keeps the amount literal for correction', () => {
    mockSelectedToken = { id: 'T1', name: 'Unknown', decimals: 6, scaleIsKnown: false, balance: 500, fiatPrice: 0 };
    render(
      <CommandShell
        scope={{ accountId: 'me-pk', network: 'devnet', rpcUrl: 'https://testnet.example' }}
        route={{ kind: 'flow', action: 'send' }}
      >
        <SendFlow isLoading={false} />
      </CommandShell>
    );
    fireEvent.change(screen.getByTestId('sr-input'), { target: { value: '0xrecipient' } });
    fireEvent.click(screen.getByTestId('td-select'));
    fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '7.123456' } });
    expect(screen.getByTestId('sa-amount')).toHaveTextContent('7.123456');
    expect(screen.getByTestId('command-send-review')).toBeDisabled();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it.each([
    ['account', { accountId: 'different-account', network: 'devnet', rpcUrl: 'https://testnet.example' }],
    ['network', { accountId: 'me-pk', network: 'testnet', rpcUrl: 'https://testnet.example' }],
    ['RPC', { accountId: 'me-pk', network: 'devnet', rpcUrl: 'https://other.example' }]
  ])('clears a real Send draft on %s change and refuses its stale callback across A → B → A', (_kind, changedScope) => {
    useAllBalancesMock.mockReturnValue({
      data: [
        { tokenId: 'T1', metadata: { symbol: 'TKN', decimals: 6 }, balance: 500 },
        { tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 10 }
      ]
    });
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 6, scaleIsKnown: true, balance: 500, fiatPrice: 1 };
    const scope = { accountId: 'me-pk', network: 'devnet', rpcUrl: 'https://testnet.example' };
    const command = (nextScope: typeof scope) => (
      <CommandShell key={JSON.stringify(nextScope)} scope={nextScope} route={{ kind: 'flow', action: 'send' }}>
        <SendFlow isLoading={false} />
      </CommandShell>
    );
    const view = render(command(scope));
    fireEvent.change(screen.getByTestId('sr-input'), { target: { value: '0xrecipient' } });
    fireEvent.click(screen.getByTestId('td-select'));
    fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '333.123456' } });
    const staleAmountChange = mockLastAmountChange;
    expect(screen.getByTestId('sa-amount')).toHaveTextContent('333.123456');
    view.rerender(command(changedScope));
    expect(screen.getByTestId('command-send-review')).toBeDisabled();
    act(() => staleAmountChange?.('999'));
    view.rerender(command(scope));
    expect(screen.getByTestId('sa-amount')).toBeEmptyDOMElement();
    expect(screen.getByTestId('command-send-review')).toBeDisabled();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('drops the real Send draft and late input after lock/remount', () => {
    useAllBalancesMock.mockReturnValue({
      data: [
        { tokenId: 'T1', metadata: { symbol: 'TKN', decimals: 6 }, balance: 500 },
        { tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 10 }
      ]
    });
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 6, scaleIsKnown: true, balance: 500, fiatPrice: 1 };
    const view = render(bridgeCommand());
    fireEvent.change(screen.getByTestId('sr-input'), { target: { value: '0xrecipient' } });
    fireEvent.click(screen.getByTestId('td-select'));
    fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '333.123456' } });
    const staleAmountChange = mockLastAmountChange;
    view.rerender(null); // Lock removes CommandShell and its memory-only draft provider.
    act(() => staleAmountChange?.('999'));
    view.rerender(bridgeCommand());
    expect(screen.getByTestId('sa-amount')).toBeEmptyDOMElement();
    expect(screen.getByTestId('command-send-review')).toBeDisabled();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('restores 333.123456 on minimize/reopen, but not after an account-scope remount', () => {
    useAllBalancesMock.mockReturnValue({
      data: [
        { tokenId: 'T1', metadata: { symbol: 'TKN', decimals: 6 }, balance: 500 },
        { tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 10 }
      ]
    });
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 6, balance: 500, fiatPrice: 1 };
    const command = (open: boolean, accountId = 'me-pk') => (
      <CommandShell
        key={accountId}
        scope={{ accountId, network: 'devnet', rpcUrl: 'https://testnet.example' }}
        route={{ kind: 'flow', action: 'send' }}
      >
        {open ? <SendFlow isLoading={false} /> : null}
      </CommandShell>
    );
    const view = render(command(true));
    fireEvent.change(screen.getByTestId('sr-input'), { target: { value: '0xrecipient' } });
    fireEvent.click(screen.getByTestId('td-select'));
    fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '333.123456' } });
    view.rerender(command(false));
    view.rerender(command(true));
    expect(screen.getByTestId('sr-address')).toHaveTextContent('0xrecipient');
    expect(screen.getByTestId('sa-amount')).toHaveTextContent('333.123456');
    useAccountMock.mockReturnValue({ publicKey: 'different-account' });
    view.rerender(command(true, 'different-account'));
    expect(screen.getByTestId('sr-address')).toBeEmptyDOMElement();
    expect(screen.getByTestId('sa-amount')).toBeEmptyDOMElement();
  });
});

describe('compact Send with the real Navigator', () => {
  it('pops Route to Amount and Amount to Recipient without leaving Send', async () => {
    mockRealNavigator = true;
    renderFlow();
    fireEvent.change(screen.getByTestId('sr-input'), { target: { value: '0xabc' } });
    fireEvent.click(screen.getByTestId('sr-network-sepolia'));
    fireEvent.click(screen.getByTestId('sr-confirm'));
    expect(await screen.findByTestId('select-amount')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('sa-confirm'));
    expect(await screen.findByTestId('select-route')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'back' }));
    expect(await screen.findByTestId('select-amount')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'back' }));
    expect(await screen.findByTestId('select-recipient')).toBeInTheDocument();
    expect(goBackMock).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
  });
});

describe('on-screen step back button', () => {
  it('opens a fresh flow on the recipient step', () => {
    renderFlow();

    expect(screen.getByTestId('nav-provider')).toHaveAttribute('data-initial-stack', SendFlowStep.SelectRecipient);
  });

  it('reopens a restored draft with the recipient step under Amount, so back reaches the address', () => {
    setSendDraft({ amount: '7', recipientAddress: '0xrecip', tokenId: 'T1' });
    renderFlow();

    expect(screen.getByTestId('nav-provider')).toHaveAttribute(
      'data-initial-stack',
      `${SendFlowStep.SelectRecipient},${SendFlowStep.SelectAmount}`
    );
  });

  it('pops to the recipient step from Amount', () => {
    mockCardStack = [{ name: SendFlowStep.SelectRecipient }, { name: SendFlowStep.SelectAmount }];
    renderFlow();

    fireEvent.click(screen.getByTestId('sa-back'));

    expect(goBackMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('closes the flow when Amount is the root step (restored draft)', () => {
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    renderFlow();

    fireEvent.click(screen.getByTestId('sa-back'));

    expect(goBackMock).not.toHaveBeenCalled();
    expect(navigateMock).toHaveBeenCalledWith('/');
  });
});

describe('mobile back handler', () => {
  it('closes the contacts drawer first when it is open', () => {
    renderFlow();
    act(() => {
      fireEvent.click(screen.getByTestId('sr-addressbook'));
    });
    expect(screen.getByTestId('ad-open')).toHaveTextContent('true');

    let result: boolean | undefined;
    act(() => {
      result = capturedBackHandler!();
    });
    expect(result).toBe(true);
    expect(screen.getByTestId('ad-open')).toHaveTextContent('false');
    expect(goBackMock).not.toHaveBeenCalled();
  });

  it('does not close the add-contact drawer on mobile back while its save is in flight', () => {
    renderFlow();
    act(() => {
      fireEvent.click(screen.getByTestId('sr-addcontact'));
    });
    expect(screen.getByTestId('acd-open')).toHaveTextContent('true');
    act(() => {
      fireEvent.click(screen.getByTestId('acd-busy'));
    });

    // This path writes the sheet's open state directly, so it never reaches the drawer's own
    // dismiss guard. Tearing the sheet down here destroys the only node that can report a failed
    // save. The gesture is still consumed, so back does not fall through to the Navigator.
    let result: boolean | undefined;
    act(() => {
      result = capturedBackHandler!();
    });
    expect(result).toBe(true);
    expect(screen.getByTestId('acd-open')).toHaveTextContent('true');
    expect(goBackMock).not.toHaveBeenCalled();
  });

  it('closes the add-contact drawer before anything else', () => {
    renderFlow();
    act(() => {
      fireEvent.click(screen.getByTestId('sr-addcontact'));
    });
    expect(screen.getByTestId('acd-open')).toHaveTextContent('true');

    let result: boolean | undefined;
    act(() => {
      result = capturedBackHandler!();
    });
    expect(result).toBe(true);
    expect(screen.getByTestId('acd-open')).toHaveTextContent('false');
    expect(goBackMock).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('closes the token drawer when it is open (and no contacts drawer)', () => {
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    renderFlow();
    act(() => {
      fireEvent.click(screen.getByTestId('sa-selecttoken'));
    });
    expect(screen.getByTestId('td-open')).toHaveTextContent('true');

    let result: boolean | undefined;
    act(() => {
      result = capturedBackHandler!();
    });
    expect(result).toBe(true);
    expect(screen.getByTestId('td-open')).toHaveTextContent('false');
    expect(goBackMock).not.toHaveBeenCalled();
  });

  it('pops the navigator when there is more than one card and no drawers', () => {
    mockCardStack = [{ name: SendFlowStep.SelectRecipient }, { name: SendFlowStep.SelectAmount }];
    renderFlow();
    let result: boolean | undefined;
    act(() => {
      result = capturedBackHandler!();
    });
    expect(result).toBe(true);
    expect(goBackMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('closes the whole flow (navigate home) on the first step', () => {
    mockCardStack = [{ name: SendFlowStep.SelectRecipient }];
    renderFlow();
    let result: boolean | undefined;
    act(() => {
      result = capturedBackHandler!();
    });
    expect(result).toBe(true);
    expect(goBackMock).not.toHaveBeenCalled();
    expect(navigateMock).toHaveBeenCalledWith('/');
  });
});

// ---------------------------------------------------------------------------
// Recent recipients + saving a new contact.
// ---------------------------------------------------------------------------
describe('recent recipients', () => {
  it('resolves recent addresses against the contact list and fills the recipient on tap', () => {
    useAllAccountsMock.mockReturnValue([
      { publicKey: '0xalice', name: 'Alice', isPublic: true, type: 'standard' },
      { publicKey: 'me', name: 'Me', isPublic: true, type: 'standard' }
    ]);
    useRecentRecipientsMock.mockReturnValue([
      { address: '0xAlice', chain: 'ethereum', networkName: 'Sepolia', sendCount: 2 },
      { address: '0xstranger', chain: 'ethereum', sendCount: 1 }
    ]);
    renderFlow();

    // The first recent matches a wallet account (case-insensitively) and picks
    // up its name; the unknown one stays nameless.
    const recents = JSON.parse(screen.getByTestId('sr-recents').textContent!);
    expect(recents[0]).toMatchObject({ address: '0xAlice', name: 'Alice', networkName: 'Sepolia' });
    expect(recents[1].name).toBeUndefined();

    act(() => {
      fireEvent.click(screen.getByTestId('sr-selectrecent'));
    });
    expect(screen.getByTestId('sr-address')).toHaveTextContent('0xAlice');
  });

  it('keeps Solana contact matching case-sensitive', () => {
    useFilteredContactsMock.mockReturnValue({
      contacts: [{ address: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', name: 'Treasury' }]
    });
    useRecentRecipientsMock.mockReturnValue([
      { address: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', chain: 'solana', networkName: 'Solana', sendCount: 2 },
      { address: '9wzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', chain: 'solana', networkName: 'Solana', sendCount: 1 }
    ]);
    renderFlow();

    const recents = JSON.parse(screen.getByTestId('sr-recents').textContent!);
    expect(recents[0].name).toBe('Treasury');
    expect(recents[1].name).toBeUndefined();
  });

  it('keeps the matched contact name and suppresses add-to-contacts when tapping a bare Miden recent for a tagged contact', () => {
    isValidMidenAddressMock.mockImplementation((addr: string) => addr.startsWith('mtst1'));
    useFilteredContactsMock.mockReturnValue({
      contacts: [{ address: 'mtst1alice_0', name: 'Alice' }]
    });
    useRecentRecipientsMock.mockReturnValue([
      { address: 'mtst1alice', chain: 'miden', sendCount: 2, isLastSent: true }
    ]);
    renderFlow();

    const recents = JSON.parse(screen.getByTestId('sr-recents').textContent!);
    expect(recents[0].name).toBe('Alice');

    act(() => {
      fireEvent.click(screen.getByTestId('sr-selectrecent'));
    });

    expect(screen.getByTestId('sr-address')).toHaveTextContent('mtst1alice');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
    expect(screen.getByTestId('sr-name')).toHaveTextContent('Alice');
    expect(screen.getByTestId('sr-canadd')).toHaveTextContent('false');
  });

  it('normalizes uppercase bare Miden recents via selectRecentRecipients, matches tagged wallet accounts, and selects', () => {
    isValidMidenAddressMock.mockImplementation((addr: string) => addr.startsWith('mtst1'));
    useAllAccountsMock.mockReturnValue([
      { publicKey: 'mtst1alice_0', name: 'Alice Account', isPublic: true, type: 'standard' },
      { publicKey: 'me-pk', name: 'Me', isPublic: true, type: 'standard' }
    ]);
    const { selectRecentRecipients } =
      jest.requireActual<typeof import('./useRecentRecipients')>('./useRecentRecipients');
    const uppercaseSend: ITransaction = {
      id: 'tx-uppercase-miden',
      type: 'send',
      accountId: 'me-pk',
      secondaryAccountId: 'MTST1ALICE',
      initiatedAt: 100,
      completedAt: 200,
      status: ITransactionStatus.Completed,
      displayIcon: 'SEND'
    };
    useRecentRecipientsMock.mockReturnValue(selectRecentRecipients([uppercaseSend], 'me-pk'));
    renderFlow();

    const recents = JSON.parse(screen.getByTestId('sr-recents').textContent!);
    expect(recents[0].address).toBe('mtst1alice');
    expect(recents[0].name).toBe('Alice Account');

    act(() => {
      fireEvent.click(screen.getByTestId('sr-selectrecent'));
    });

    expect(screen.getByTestId('sr-address')).toHaveTextContent('mtst1alice');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
    expect(screen.getByTestId('sr-name')).toHaveTextContent('Alice Account');
    expect(screen.getByTestId('sr-canadd')).toHaveTextContent('false');

    act(() => {
      fireEvent.change(screen.getByTestId('sr-input'), { target: { value: 'MTST1ALICE' } });
    });
    expect(screen.getByTestId('sr-name')).toHaveTextContent('Alice Account');
  });

  it('does not coerce mixed-case Miden recents to lowercase on select', () => {
    isValidMidenAddressMock.mockImplementation((addr: string) => addr.startsWith('mtst1'));
    useRecentRecipientsMock.mockReturnValue([{ address: 'Mtst1Alice', chain: 'miden', sendCount: 1 }]);
    renderFlow();

    act(() => {
      fireEvent.click(screen.getByTestId('sr-selectrecent'));
    });

    expect(screen.getByTestId('sr-address')).toHaveTextContent('Mtst1Alice');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('false');
  });

  it('preserves uppercase casing when selecting a non-Miden recent', () => {
    const solUpper = '9WZDXWBBMKG8ZTBNMQUXVQRAYRZZDSGYDLVL9ZYTAWWM';
    useRecentRecipientsMock.mockReturnValue([{ address: solUpper, chain: 'solana', sendCount: 1 }]);
    renderFlow();

    act(() => {
      fireEvent.click(screen.getByTestId('sr-selectrecent'));
    });

    expect(screen.getByTestId('sr-address')).toHaveTextContent(solUpper);
  });

  it('queries recents for the active account', () => {
    renderFlow();
    expect(useRecentRecipientsMock).toHaveBeenCalledWith('me-pk');
  });

  it('ignores tag-only contacts and recipients with empty recipientKey', () => {
    useFilteredContactsMock.mockReturnValue({
      contacts: [{ address: '_tag', name: 'Bad' }]
    });
    useRecentRecipientsMock.mockReturnValue([{ address: '_other', chain: 'miden', sendCount: 1 }]);
    renderFlow();

    const recents = JSON.parse(screen.getByTestId('sr-recents').textContent!);
    expect(recents[0].name).toBeUndefined();

    act(() => {
      fireEvent.change(screen.getByTestId('sr-input'), { target: { value: '_other' } });
    });

    expect(screen.getByTestId('sr-name')).toHaveTextContent('');
  });
});

describe('adding an unknown recipient to contacts', () => {
  it('offers to save a valid address that is not a known contact, and forwards it to the sheet', () => {
    renderFlow();
    expect(screen.getByTestId('sr-canadd')).toHaveTextContent('false');

    act(() => {
      fireEvent.change(screen.getByTestId('sr-input'), { target: { value: '0xstranger' } });
    });

    expect(screen.getByTestId('sr-canadd')).toHaveTextContent('true');

    act(() => {
      fireEvent.click(screen.getByTestId('sr-addcontact'));
    });
    expect(screen.getByTestId('acd-open')).toHaveTextContent('true');
    expect(screen.getByTestId('acd-address')).toHaveTextContent('0xstranger');
  });

  it('does not offer to save an address that is already a contact', () => {
    useAllAccountsMock.mockReturnValue([
      { publicKey: '0xalice', name: 'Alice', isPublic: true, type: 'standard' },
      { publicKey: 'me', name: 'Me', isPublic: true, type: 'standard' }
    ]);
    renderFlow();

    act(() => {
      fireEvent.change(screen.getByTestId('sr-input'), { target: { value: '0xalice' } });
    });

    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
    expect(screen.getByTestId('sr-canadd')).toHaveTextContent('false');
  });

  it('does not offer to save an invalid address', () => {
    renderFlow();

    act(() => {
      fireEvent.change(screen.getByTestId('sr-input'), { target: { value: 'not-an-address' } });
    });

    expect(screen.getByTestId('sr-canadd')).toHaveTextContent('false');
  });

  const withWasmInit = async (addrs: string[], hex: string, fn: (resolve: () => void) => Promise<void>) => {
    const sdk = require('@miden-sdk/miden-sdk/lazy');
    const { _resetCanonicalWalletAccountIdsForTest } = require('lib/miden/sdk/helpers');
    let ready = false;
    let resolve!: () => void;
    const readyPromise = new Promise<void>(r => {
      resolve = r;
    });
    const bech32Spy = jest.spyOn(sdk.Address, 'fromBech32').mockImplementation(((a: string) => {
      if (!ready) throw new Error('WASM not ready');
      if (addrs.includes(a)) return { accountId: () => ({ toString: () => hex }) };
      throw new Error(`unexpected bech32: ${a}`);
    }) as never);
    const readySpy = jest.spyOn(sdk.MidenClient, 'ready').mockImplementation(() => readyPromise);
    try {
      _resetCanonicalWalletAccountIdsForTest();
      await fn(async () => {
        await act(async () => {
          ready = true;
          resolve();
          await readyPromise;
        });
      });
    } finally {
      bech32Spy.mockRestore();
      readySpy.mockRestore();
      _resetCanonicalWalletAccountIdsForTest();
    }
  };

  it('recomputes allContactsList after SDK WASM readiness so owned-account self-exclusion updates', async () => {
    const selfAlias = 'mtst1selfalias';
    useAllAccountsMock.mockReturnValue([
      { publicKey: 'me-pk', name: 'Me', isPublic: true, type: 'standard' },
      { publicKey: selfAlias, name: 'SelfAlias', isPublic: true, type: 'standard' }
    ]);
    await withWasmInit([selfAlias, 'me-pk'], '0x000000000000000000000000000002', async finishWasm => {
      renderFlow();
      expect(JSON.parse(screen.getByTestId('ad-accounts').textContent!)).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: selfAlias, name: 'SelfAlias' })])
      );
      await finishWasm();
      await waitFor(() =>
        expect(JSON.parse(screen.getByTestId('ad-accounts').textContent!)).not.toEqual(
          expect.arrayContaining([expect.objectContaining({ id: selfAlias })])
        )
      );
    });
  });

  it('recomputes contactByKey after SDK WASM readiness while allContactsList remains unchanged', async () => {
    const b32 = 'mtst1alice';
    const alias = 'mtst1alicealias';
    isValidMidenAddressMock.mockImplementation(addr => addr.startsWith('mtst1'));
    useAllAccountsMock.mockReturnValue([{ publicKey: 'me-pk', name: 'Me', isPublic: true, type: 'standard' }]);
    useFilteredContactsMock.mockReturnValue({ contacts: [{ address: b32, name: 'Alice' }] });
    await withWasmInit([b32, alias], '0x000000000000000000000000000001', async finishWasm => {
      renderFlow();
      act(() => {
        fireEvent.change(screen.getByTestId('sr-input'), { target: { value: alias } });
      });
      expect(screen.getByTestId('sr-name')).toHaveTextContent('');
      expect(screen.getByTestId('sr-canadd')).toHaveTextContent('true');
      await finishWasm();
      await waitFor(() => expect(screen.getByTestId('sr-name')).toHaveTextContent('Alice'));
      expect(screen.getByTestId('sr-canadd')).toHaveTextContent('false');
    });
  });
});

// ---------------------------------------------------------------------------
// Recipient address entry + validation.
// ---------------------------------------------------------------------------
describe('recipient address entry', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const type = (value: string) =>
    act(() => {
      fireEvent.change(screen.getByTestId('sr-input'), { target: { value } });
    });
  /** The user stopped typing: the validation runs. */
  const stopTyping = () =>
    act(() => {
      jest.advanceTimersByTime(RECIPIENT_VALIDATION_DEBOUNCE_MS);
    });

  it('shows the recipient error only after the user stopped typing for a second', () => {
    renderFlow();
    type('not-an-address');
    expect(screen.getByTestId('sr-error')).toHaveTextContent('');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('false');

    act(() => {
      jest.advanceTimersByTime(RECIPIENT_VALIDATION_DEBOUNCE_MS - 1);
    });
    expect(screen.getByTestId('sr-error')).toHaveTextContent('');

    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(screen.getByTestId('sr-error')).toHaveTextContent('invalidMidenAccountId');
  });

  it('restarts the wait on every keystroke', () => {
    renderFlow();
    type('not-an');
    act(() => {
      jest.advanceTimersByTime(RECIPIENT_VALIDATION_DEBOUNCE_MS - 1);
    });
    type('not-an-address');
    act(() => {
      jest.advanceTimersByTime(RECIPIENT_VALIDATION_DEBOUNCE_MS - 1);
    });
    expect(screen.getByTestId('sr-error')).toHaveTextContent('');
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(screen.getByTestId('sr-error')).toHaveTextContent('invalidMidenAccountId');
  });

  it('binds unexpected validation to the current form error and clears it for an empty recipient', () => {
    renderFlow();
    type('not-an-address');
    stopTyping();
    expect(JSON.parse(screen.getByTestId('sr-evidence').textContent!)).toEqual({
      kind: 'recipient_validation',
      recipientValidationStage: 'validator_exception'
    });
    type('   ');
    stopTyping();
    expect(screen.getByTestId('sr-evidence')).toHaveTextContent('null');
    expect(screen.getByTestId('sr-error')).toBeEmptyDOMElement();
  });

  it('sets and clears the recipient error as the address becomes invalid/valid', () => {
    renderFlow();
    // Invalid address -> manual error, isValidAddress false.
    type('not-an-address');
    stopTyping();
    expect(screen.getByTestId('sr-error')).toHaveTextContent('invalidMidenAccountId');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('false');
    expect(screen.getByTestId('sr-address')).toHaveTextContent('not-an-address');

    // A new keystroke removes the error at once; a valid address keeps it away.
    type('0xvalid');
    expect(screen.getByTestId('sr-error')).toHaveTextContent('');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
    stopTyping();
    expect(screen.getByTestId('sr-error')).toHaveTextContent('');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
  });

  it('clears the recipient error when the address is emptied, and validates nothing', () => {
    renderFlow();
    type('not-an-address');
    stopTyping();
    expect(screen.getByTestId('sr-error')).toHaveTextContent('invalidMidenAccountId');

    type('   ');
    stopTyping();
    expect(screen.getByTestId('sr-error')).toHaveTextContent('');
  });

  it('clears the typing validation on unmount', () => {
    const view = renderFlow();
    type('not-an-address');
    view.unmount();
    isValidMidenAddressMock.mockClear();
    stopTyping();
    expect(isValidMidenAddressMock).not.toHaveBeenCalled();
  });

  it('rejects the current Miden account as a typed recipient', () => {
    isValidMidenAddressMock.mockImplementation((address: string) => address === 'me-pk');
    renderFlow();

    type('me-pk');
    stopTyping();

    expect(screen.getByTestId('sr-error')).toHaveTextContent('cannotSendToSelf');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('false');
  });

  it('uses the Ethereum-specific error for a malformed 0x recipient', () => {
    renderFlow();

    type('0x');
    stopTyping();

    expect(screen.getByTestId('sr-error')).toHaveTextContent('invalidEthereumAddress');
  });

  it('validates uniform-uppercase Miden addresses with canonical contact lookup while rejecting mixed-case and wrong-network', () => {
    const actualUtilsMiden = jest.requireActual<typeof import('utils/miden')>('utils/miden');
    const bare = 'mtst1ap2autzy2mgkuqt6hx3qscrkd5hsxefv';
    const tagged = `${bare}_qr7qqq9wr6w`;
    isValidMidenAddressMock.mockImplementation(address => actualUtilsMiden.isValidMidenAddress(address));
    useFilteredContactsMock.mockReturnValue({
      contacts: [{ address: tagged, name: 'Alice' }]
    });
    renderFlow();

    type(bare.toUpperCase());
    stopTyping();
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
    expect(screen.getByTestId('sr-error')).toHaveTextContent('');
    expect(screen.getByTestId('sr-name')).toHaveTextContent('Alice');

    type(tagged.toUpperCase());
    stopTyping();
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
    expect(screen.getByTestId('sr-error')).toHaveTextContent('');
    expect(screen.getByTestId('sr-name')).toHaveTextContent('Alice');

    type('Mtst1ap2autzy2mgkuqt6hx3qscrkd5hsxefv');
    stopTyping();
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('false');
    expect(screen.getByTestId('sr-error')).toHaveTextContent('invalidMidenAccountId');
    expect(screen.getByTestId('sr-name')).toHaveTextContent('');

    type('MM1QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L');
    stopTyping();
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('false');
    expect(screen.getByTestId('sr-error')).toHaveTextContent('midenAddressWrongNetwork');
  });

  it('normalizes a valid uniform-uppercase Miden address when handing off to review', () => {
    const actualUtilsMiden = jest.requireActual<typeof import('utils/miden')>('utils/miden');
    const upperAddress = 'MTST1APLQZWH6S4GVCYZSVX726Y6XVSGT5QV5QRUQQYPUYPH';
    isValidMidenAddressMock.mockImplementation(address => actualUtilsMiden.isValidMidenAddress(address));
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 2, balance: 1e9, fiatPrice: 1 };
    const view = renderFlow();

    type(upperAddress);
    stopTyping();
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');

    mockCardStack = [{ name: SendFlowStep.SelectRecipient }, { name: SendFlowStep.SelectAmount }];
    view.rerender(<SendFlow isLoading={false} />);
    act(() => {
      fireEvent.click(screen.getByTestId('td-select'));
      fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '5' } });
    });
    act(() => {
      fireEvent.click(screen.getByTestId('sa-confirm'));
    });

    expect(navigateMock).toHaveBeenCalledTimes(1);
    const url = String(navigateMock.mock.calls[0][0]);
    const params = new URLSearchParams(url.slice(url.indexOf('?') + 1));
    expect(params.get('to')).toBe(upperAddress.toLowerCase());
  });

  it('advances to the amount step when confirming the recipient', () => {
    renderFlow();
    act(() => {
      fireEvent.click(screen.getByTestId('sr-confirm'));
    });
    expect(navigateToMock).toHaveBeenCalledWith(SendFlowStep.SelectAmount);
  });

  it('selects a contact from the address book, clearing the recipient error', () => {
    mockSelectedContact = { id: '0xpicked', name: 'Bob', isOwned: false, contactType: 'external' };
    renderFlow();
    act(() => {
      fireEvent.click(screen.getByTestId('ad-select'));
    });
    expect(screen.getByTestId('sr-address')).toHaveTextContent('0xpicked');
    expect(screen.getByTestId('ad-recipient')).toHaveTextContent('0xpicked');
  });

  it('requires an explicit network even for the only offered destination', () => {
    mockBridgeNetworks = [{ id: 'sepolia', name: 'Sepolia', chainId: 11155111 }];
    try {
      mockSelectedContact = { id: '0xpicked', name: 'Bob', isOwned: false, contactType: 'external' };
      renderFlow();
      act(() => {
        fireEvent.click(screen.getByTestId('ad-select'));
      });

      expect(screen.getByTestId('sr-network')).toBeEmptyDOMElement();
      fireEvent.click(screen.getByTestId('sr-network-sepolia'));
      expect(screen.getByTestId('sr-network')).toHaveTextContent('sepolia');
    } finally {
      mockBridgeNetworks = [];
    }
  });

  it('requires an explicit network when more than one destination is offered', () => {
    mockOfferedNetworks = [
      { id: 'base-sepolia', name: 'Base Sepolia', chainId: 84532 },
      { id: 'arc-testnet', name: 'Arc Testnet', chainId: 5042002 }
    ];
    mockBridgeNetworks = mockOfferedNetworks;
    try {
      mockSelectedContact = { id: '0xpicked', name: 'Bob', isOwned: false, contactType: 'external' };
      renderFlow();
      act(() => {
        fireEvent.click(screen.getByTestId('ad-select'));
      });

      expect(screen.getByTestId('sr-network')).toBeEmptyDOMElement();
      fireEvent.click(screen.getByTestId('sr-network-arc-testnet'));
      expect(screen.getByTestId('sr-network')).toHaveTextContent('arc-testnet');
    } finally {
      mockOfferedNetworks = undefined;
      mockBridgeNetworks = [];
    }
  });

  it('keeps the destination picked before the recipient types an EVM address', () => {
    mockOfferedNetworks = [
      { id: 'sepolia', name: 'Sepolia', chainId: 11155111 },
      { id: 'base-sepolia', name: 'Base Sepolia', chainId: 84532 }
    ];
    mockBridgeNetworks = mockOfferedNetworks;
    try {
      renderFlow();

      fireEvent.click(screen.getByTestId('sr-network-base-sepolia'));
      type('0');
      stopTyping();
      expect(screen.getByTestId('sr-error')).toHaveTextContent('invalidMidenAccountId');
      expect(screen.getByTestId('sr-network')).toHaveTextContent('base-sepolia');

      type('0xrecipient');

      expect(screen.getByTestId('sr-network')).toHaveTextContent('base-sepolia');
    } finally {
      mockOfferedNetworks = undefined;
      mockBridgeNetworks = [];
    }
  });

  it('selects no network when none is offered', () => {
    mockOfferedNetworks = [];
    mockBridgeNetworks = [{ id: 'sepolia', name: 'Sepolia', chainId: 11155111 }];
    try {
      mockSelectedContact = { id: '0xpicked', name: 'Bob', isOwned: false, contactType: 'external' };
      renderFlow();
      act(() => {
        fireEvent.click(screen.getByTestId('ad-select'));
      });

      expect(screen.getByTestId('sr-network')).toBeEmptyDOMElement();
    } finally {
      mockOfferedNetworks = undefined;
      mockBridgeNetworks = [];
    }
  });

  it("preselects a 0x contact's saved network when it is picked", () => {
    mockSelectedContact = { id: '0xpicked', name: 'Bob', isOwned: false, contactType: 'external', network: 'sepolia' };
    renderFlow();
    act(() => {
      fireEvent.click(screen.getByTestId('ad-select'));
    });

    expect(screen.getByTestId('sr-network')).toHaveTextContent('sepolia');
    // The add-contact sheet gets the same network, so saving keeps what was chosen.
    expect(screen.getByTestId('acd-network')).toHaveTextContent('sepolia');
  });

  it("starts with the recipient and saved network handed over by a contact's page", () => {
    mockSearch = '?to=0xfromcontact&network=sepolia';
    mockBridgeNetworks = [
      { id: 'sepolia', name: 'Sepolia', chainId: 11155111 },
      { id: 'base', name: 'Base', chainId: 84532 }
    ];
    try {
      renderFlow();

      expect(screen.getByTestId('sr-address')).toHaveTextContent('0xfromcontact');
      expect(screen.getByTestId('sr-network')).toHaveTextContent('sepolia');
    } finally {
      mockBridgeNetworks = [];
    }
  });

  it('validates a handed-over recipient like a typed one', () => {
    mockSearch = '?to=me-pk';
    renderFlow();

    expect(screen.getByTestId('sr-error')).toHaveTextContent('cannotSendToSelf');
  });

  it('rejects the current account when it is selected from contacts', () => {
    mockSelectedContact = { id: 'me-pk', name: 'Me', isOwned: true, contactType: 'public' };
    renderFlow();

    act(() => {
      fireEvent.click(screen.getByTestId('ad-select'));
    });

    expect(screen.getByTestId('sr-address')).toHaveTextContent('me-pk');
    expect(screen.getByTestId('sr-error')).toHaveTextContent('cannotSendToSelf');
  });

  it.each([
    ['me-pk', 'cannotSendToSelf'],
    ['0xscanned', '']
  ])('validates a scanned recipient %s against the current account', async (address, expectedError) => {
    isScanAvailableMock.mockReturnValue(true);
    scanQRCodeMock.mockResolvedValue({ success: true, address });
    renderFlow();

    await act(async () => {
      fireEvent.click(screen.getByTestId('sr-scan'));
      await Promise.resolve();
    });

    expect(screen.getByTestId('sr-address')).toHaveTextContent(address);
    expect(screen.getByTestId('sr-error')).toHaveTextContent(expectedError);
  });

  it('hangs each recipient dropdown from its own pill, not the shared pill row', () => {
    isScanAvailableMock.mockReturnValue(true);
    renderFlow();

    expect(mockAccountsAnchor?.current).toBe(screen.getByTestId('sr-addressbook'));
    expect(mockAddContactAnchor?.current).toBe(screen.getByTestId('sr-addcontact'));
    expect(mockScanAnchor?.current).toBe(screen.getByTestId('sr-scan'));
  });

  it('surfaces a QR scanner error other than cancellation', async () => {
    isScanAvailableMock.mockReturnValue(true);
    scanQRCodeMock.mockResolvedValue({ success: false, errorKey: 'cameraDenied' });
    renderFlow();

    await act(async () => {
      fireEvent.click(screen.getByTestId('sr-scan'));
      await Promise.resolve();
    });

    expect(screen.getByTestId('sr-error')).toHaveTextContent('cameraDenied');
  });

  it('ignores QR scan cancellation', async () => {
    isScanAvailableMock.mockReturnValue(true);
    scanQRCodeMock.mockResolvedValue({ success: false, errorKey: 'scanCancelled' });
    renderFlow();

    await act(async () => {
      fireEvent.click(screen.getByTestId('sr-scan'));
      await Promise.resolve();
    });

    expect(screen.getByTestId('sr-error')).toHaveTextContent('');
  });

  it('pastes a trimmed address from the native clipboard on mobile and validates it', async () => {
    clipboardReadMock.mockResolvedValue({ type: 'text/plain', value: '  me-pk\n' });
    renderFlow();

    await act(async () => {
      fireEvent.click(screen.getByTestId('sr-paste'));
      await Promise.resolve();
    });

    expect(screen.getByTestId('sr-address')).toHaveTextContent('me-pk');
    expect(screen.getByTestId('sr-error')).toHaveTextContent('cannotSendToSelf');
  });

  it('clears an incompatible network after pasting a valid EVM address', async () => {
    const address = `0x${'1'.repeat(40)}`;
    clipboardReadMock.mockResolvedValue({ type: 'text/plain', value: address });
    mockNearIntentsNetworks = [SOLANA_NETWORK];
    renderFlow();

    fireEvent.click(screen.getByTestId('sr-network-solana'));
    expect(screen.getByTestId('sr-address')).toBeEmptyDOMElement();
    expect(screen.getByTestId('sr-network')).toHaveTextContent(/^solana$/);

    await act(async () => {
      fireEvent.click(screen.getByTestId('sr-paste'));
    });

    expect(screen.getByTestId('sr-address')).toHaveTextContent(address);
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
    expect(screen.getByTestId('sr-network')).toBeEmptyDOMElement();

    fireEvent.change(screen.getByTestId('sr-input'), { target: { value: '' } });
    expect(screen.getByTestId('sr-network')).toBeEmptyDOMElement();
  });

  it.each([
    { network: 'solana', displayed: '' },
    { network: 'miden', displayed: '' },
    { network: 'sepolia', displayed: 'sepolia' }
  ])(
    'reconciles $network after pasting malformed EVM text from the native clipboard',
    async ({ network, displayed }) => {
      clipboardReadMock.mockResolvedValue({ type: 'text/plain', value: '0x' });
      mockNearIntentsNetworks = [SOLANA_NETWORK];
      renderFlow();

      fireEvent.click(screen.getByTestId(`sr-network-${network}`));
      await act(async () => {
        fireEvent.click(screen.getByTestId('sr-paste'));
      });

      expect(screen.getByTestId('sr-network').textContent).toBe(displayed);
      expect(screen.getByTestId('sr-address')).toHaveTextContent(/^0x$/);
      expect(screen.getByTestId('sr-error')).toHaveTextContent('invalidEthereumAddress');
    }
  );

  it('clears a Solana selection when malformed EVM text is pasted into the stepped Send textarea', () => {
    isMobileMock.mockReturnValue(false);
    isValidMidenAddressMock.mockReturnValue(false);
    mockNearIntentsNetworks = [SOLANA_NETWORK];
    renderFlow();

    fireEvent.click(screen.getByTestId('sr-network-solana'));
    fireEvent.input(screen.getByTestId('sr-input'), { inputType: 'insertFromPaste', target: { value: '0x' } });

    expect(screen.getByTestId('sr-network')).toBeEmptyDOMElement();
    expect(screen.getByTestId('sr-address')).toHaveTextContent(/^0x$/);
    expect(screen.getByTestId('sr-error')).toHaveTextContent('invalidEthereumAddress');
  });

  it('clears a stale Solana selection when a valid EVM recipient is restored from a compact draft', () => {
    mockNearIntentsNetworks = [SOLANA_NETWORK];
    setSendDraft({ amount: '7', recipientAddress: '0xrecipient', tokenId: 'T1', bridgeNetwork: 'solana' });
    renderFlow();
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');

    type('0');

    expect(screen.getByTestId('sr-network')).toBeEmptyDOMElement();
  });

  it('clears the previous network after pasting unrecognized text', async () => {
    clipboardReadMock.mockResolvedValue({ type: 'text/plain', value: 'not an address' });
    renderFlow();

    fireEvent.click(screen.getByTestId('sr-network-sepolia'));
    expect(screen.getByTestId('sr-network')).toHaveTextContent(/^sepolia$/);

    await act(async () => {
      fireEvent.click(screen.getByTestId('sr-paste'));
    });

    expect(screen.getByTestId('sr-address')).toHaveTextContent('not an address');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('false');
    expect(screen.getByTestId('sr-network')).toBeEmptyDOMElement();
  });

  it('leaves the address untouched when the clipboard is empty or unreadable', async () => {
    clipboardReadMock.mockResolvedValueOnce({ type: 'text/plain', value: '   ' });
    clipboardReadMock.mockRejectedValueOnce(new Error('denied'));
    renderFlow();

    for (let i = 0; i < 2; i++) {
      await act(async () => {
        fireEvent.click(screen.getByTestId('sr-paste'));
        await Promise.resolve();
      });
    }

    expect(screen.getByTestId('sr-address')).toHaveTextContent('');
    expect(screen.getByTestId('sr-error')).toHaveTextContent('');
  });

  // Off mobile there is no read that works: a WebView's readText() raises the platform's paste
  // callout instead of returning text, and in the extension it never settles, because the manifest
  // holds clipboardWrite and not clipboardRead. The pill is gated like the scanner rather than
  // offered and silently doing nothing; the field is a textarea, so the platform's paste still works.
  it('offers no paste control off mobile', () => {
    isMobileMock.mockReturnValue(false);
    renderFlow();

    expect(screen.queryByTestId('sr-paste')).not.toBeInTheDocument();
  });

  it('ignores a clipboard that holds no text, so an image cannot become the recipient', async () => {
    clipboardReadMock.mockResolvedValue({
      type: 'image/png',
      value: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='
    });
    renderFlow();

    await act(async () => {
      fireEvent.click(screen.getByTestId('sr-paste'));
      await Promise.resolve();
    });

    expect(screen.getByTestId('sr-address')).toHaveTextContent('');
    expect(screen.getByTestId('sr-error')).toHaveTextContent('');
  });

  it('lets the token/contacts drawers be closed via onOpenChange', () => {
    renderFlow();
    act(() => {
      fireEvent.click(screen.getByTestId('sr-addressbook'));
    });
    expect(screen.getByTestId('ad-open')).toHaveTextContent('true');
    act(() => {
      fireEvent.click(screen.getByTestId('ad-close'));
    });
    expect(screen.getByTestId('ad-open')).toHaveTextContent('false');
  });
});

// ---------------------------------------------------------------------------
// Extension webcam QR scan (non-mobile scan path -> ScanQrDrawer).
// ---------------------------------------------------------------------------
describe('extension webcam QR scan', () => {
  beforeEach(() => {
    // Extension context: not mobile, but scanning is available via the webcam.
    isMobileMock.mockReturnValue(false);
    isScanAvailableMock.mockReturnValue(true);
  });

  it('opens the webcam scan drawer instead of invoking the native plugin', () => {
    renderFlow();
    expect(screen.getByTestId('scan-open')).toHaveTextContent('false');

    act(() => {
      fireEvent.click(screen.getByTestId('sr-scan'));
    });

    expect(screen.getByTestId('scan-open')).toHaveTextContent('true');
    // The native mobile scanner must never run on the extension path.
    expect(scanQRCodeMock).not.toHaveBeenCalled();
  });

  it('populates the recipient input and runs validation on a drawer-detected address', () => {
    // Accept the scanned mtst1 address so a cleared error proves validation ran.
    isValidMidenAddressMock.mockImplementation((addr: string) => addr.startsWith('mtst1') || addr.startsWith('0x'));
    renderFlow();

    act(() => {
      fireEvent.click(screen.getByTestId('scan-detected'));
    });

    expect(screen.getByTestId('sr-address')).toHaveTextContent('mtst1aplqzwh6s4gvcyzsvx726y6xvsgt5qv5qruqqypuyph');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
    expect(screen.getByTestId('sr-error')).toHaveTextContent('');
  });

  it('surfaces a drawer scan error on the recipient field', () => {
    renderFlow();

    act(() => {
      fireEvent.click(screen.getByTestId('scan-error'));
    });

    expect(screen.getByTestId('sr-error')).toHaveTextContent('cameraPermissionDenied');
  });
});

// ---------------------------------------------------------------------------
// Amount entry + validation (amount step).
// ---------------------------------------------------------------------------
describe('amount entry', () => {
  const renderAmountStep = () => {
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    return renderFlow();
  };

  const selectToken = () => {
    act(() => {
      fireEvent.click(screen.getByTestId('td-select'));
    });
  };

  const typeAmount = (value: string) => {
    act(() => {
      fireEvent.change(screen.getByTestId('sa-input'), { target: { value } });
    });
  };

  it('blocks the amount step when the account holds no MIDEN to pay the fee', () => {
    // The fee is withdrawn from the account's own vault, so a token-only holder
    // cannot move anything. Without this the form stays enabled and the failure
    // lands after biometric confirmation, reading as a lost transaction.
    mockBaseFee = 10000;
    useAllBalancesMock.mockReturnValue({
      data: [
        { tokenId: 'T1', metadata: { symbol: 'TKN', decimals: 2 }, balance: 50, fiatPrice: 1 },
        { tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 0, fiatPrice: 1 }
      ]
    });
    renderAmountStep();
    selectToken();
    typeAmount('10');
    expect(screen.getByTestId('sa-error')).toHaveTextContent('insufficientFeeAsset');
    expect(screen.getByTestId('sa-valid')).toHaveTextContent('false');
  });

  it('says so before any amount is typed, not after the send is composed', () => {
    // The blocker used to wait for an amount, so a token-only holder filled in a recipient
    // and an amount before learning nothing was sendable. Nothing about that verdict depends
    // on the amount -- swap and earn deposit both say it on mount. Breaks if the check moves
    // back below the empty-amount guard.
    mockBaseFee = 10000;
    useAllBalancesMock.mockReturnValue({
      data: [
        { tokenId: 'T1', metadata: { symbol: 'TKN', decimals: 2 }, balance: 50, fiatPrice: 1 },
        { tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 0, fiatPrice: 1 }
      ]
    });
    renderAmountStep();
    selectToken();

    expect(screen.getByTestId('sa-error')).toHaveTextContent('insufficientFeeAsset');
  });

  it('does not block on a chain that charges no fee', () => {
    mockBaseFee = 0;
    useAllBalancesMock.mockReturnValue({
      data: [
        { tokenId: 'T1', metadata: { symbol: 'TKN', decimals: 2 }, balance: 50, fiatPrice: 1 },
        { tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 0, fiatPrice: 1 }
      ]
    });
    renderAmountStep();
    selectToken();
    typeAmount('10');
    expect(screen.getByTestId('sa-error')).not.toHaveTextContent('insufficientFeeAsset');
  });

  it.each([true, false])('waits for the balance before checking fees (mobile: %s)', mobile => {
    isMobileMock.mockReturnValue(mobile);
    mockBaseFee = 10000;
    mockBalancesLoading = true;
    useAllBalancesMock.mockReturnValue({
      data: [{ tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 0, fiatPrice: 1 }]
    });
    const view = renderAmountStep();
    expect(screen.getByTestId('sa-error')).toBeEmptyDOMElement();
    expect(screen.getByTestId('sa-valid')).toHaveTextContent('false');

    selectToken();
    typeAmount('5');
    expect(screen.getByTestId('sa-error')).toBeEmptyDOMElement();

    mockBalancesLoading = false;
    useAllBalancesMock.mockReturnValue({
      data: [{ tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 10, fiatPrice: 1 }]
    });
    view.rerender(<SendFlow isLoading={false} />);
    typeAmount('');
    expect(screen.getByTestId('sa-error')).not.toHaveTextContent('insufficientFeeAsset');
    expect(screen.getByTestId('sa-valid')).toHaveTextContent('false');
  });

  it('checks the resolved balance even when the amount is still empty', () => {
    mockBaseFee = 10000;
    mockBalancesLoading = true;
    useAllBalancesMock.mockReturnValue({
      data: [{ tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 0, fiatPrice: 1 }]
    });
    const view = renderAmountStep();
    expect(screen.getByTestId('sa-error')).toBeEmptyDOMElement();

    mockBalancesLoading = false;
    view.rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-error')).toHaveTextContent('insufficientFeeAsset');

    useAllBalancesMock.mockReturnValue({
      data: [{ tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 10, fiatPrice: 1 }]
    });
    view.rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-error')).toBeEmptyDOMElement();
    expect(screen.getByTestId('sa-valid')).toHaveTextContent('false');
  });

  it('flags a non-positive amount as invalid', () => {
    renderAmountStep();
    typeAmount('0');
    expect(screen.getByTestId('sa-error')).toHaveTextContent('invalidAmount');
    expect(screen.getByTestId('sa-valid')).toHaveTextContent('false');
  });

  it('flags an amount above the selected token balance', () => {
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 2, balance: 100, fiatPrice: 1 };
    renderAmountStep();
    selectToken();
    expect(screen.getByTestId('sa-token')).toHaveTextContent('TKN');
    typeAmount('200');
    expect(screen.getByTestId('sa-error')).toHaveTextContent('amountMustBeLessThanBalance');
  });

  it('rejects a typed base unit above an 18-decimal token balance', () => {
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 18, balance: 1, fiatPrice: 1, scaleIsKnown: true };
    renderAmountStep();
    selectToken();
    typeAmount('1.000000000000000001');

    expect(screen.getByTestId('sa-error')).toHaveTextContent('amountMustBeLessThanBalance');
    expect(screen.getByTestId('sa-valid')).toHaveTextContent('false');
    act(() => fireEvent.click(screen.getByTestId('sa-confirm')));
    expect(navigateToMock).not.toHaveBeenCalled();
  });

  it('accepts a valid amount within balance', () => {
    renderAmountStep();
    selectToken();
    typeAmount('5');
    expect(screen.getByTestId('sa-error')).toHaveTextContent('');
    expect(screen.getByTestId('sa-valid')).toHaveTextContent('true');
  });

  it('accepts a positive amount when no token is selected yet (balance check skipped)', () => {
    renderAmountStep();
    typeAmount('5');
    expect(screen.getByTestId('sa-error')).toHaveTextContent('');
  });

  it('treats an empty amount string as invalid (falls back to 0)', () => {
    renderAmountStep();
    typeAmount('5'); // seed a value so clearing it actually fires onChange
    typeAmount('');
    expect(screen.getByTestId('sa-error')).toHaveTextContent('invalidAmount');
    expect(screen.getByTestId('sa-valid')).toHaveTextContent('false');
  });
});

// ---------------------------------------------------------------------------
// Token-change revalidation effect.
// ---------------------------------------------------------------------------
describe('revalidation when the token changes', () => {
  const renderAmountStep = () => {
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    return renderFlow();
  };

  it('re-flags a restored over-balance amount after its token is selected', () => {
    setSendDraft({ amount: '1.000000000000000001', recipientAddress: '0xrecip', tokenId: 'T1' });
    useAllBalancesMock.mockReturnValue({
      data: [{ tokenId: 'T1', metadata: { symbol: 'TKN', decimals: 18 }, balance: 1, fiatPrice: 1 }]
    });
    renderAmountStep();

    expect(screen.getByTestId('sa-amount')).toHaveTextContent('1.000000000000000001');
    expect(screen.getByTestId('sa-error')).toHaveTextContent('amountMustBeLessThanBalance');
    expect(screen.getByTestId('sa-valid')).toHaveTextContent('false');
  });

  it('does nothing when there is no amount yet', () => {
    renderAmountStep();
    act(() => {
      fireEvent.click(screen.getByTestId('td-select')); // token changes, amount empty
    });
    expect(screen.getByTestId('sa-error')).toHaveTextContent('');
  });

  it('re-flags an over-balance amount when a token is picked after typing', () => {
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 2, balance: 10, fiatPrice: 1 };
    renderAmountStep();
    act(() => {
      fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '50' } });
    });
    act(() => {
      fireEvent.click(screen.getByTestId('td-select'));
    });
    expect(screen.getByTestId('sa-error')).toHaveTextContent('amountMustBeLessThanBalance');
  });

  it('flags an invalid amount when a token is picked after typing zero', () => {
    renderAmountStep();
    act(() => {
      fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '0' } });
    });
    act(() => {
      fireEvent.click(screen.getByTestId('td-select'));
    });
    expect(screen.getByTestId('sa-error')).toHaveTextContent('invalidAmount');
  });

  it('clears the amount error when a token is picked and the amount fits', () => {
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 2, balance: 100, fiatPrice: 1 };
    renderAmountStep();
    act(() => {
      fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '5' } });
    });
    act(() => {
      fireEvent.click(screen.getByTestId('td-select'));
    });
    expect(screen.getByTestId('sa-error')).toHaveTextContent('');
  });

  it('keeps an amount intact and blocks review when the selected token cannot represent it', () => {
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 2, balance: 100, fiatPrice: 1, scaleIsKnown: true };
    renderAmountStep();
    act(() => fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '1.123456' } }));
    act(() => fireEvent.click(screen.getByTestId('td-select')));

    expect(screen.getByTestId('sa-amount')).toHaveTextContent('1.123456');
    expect(screen.getByTestId('sa-error')).toHaveTextContent('amountExceedsTokenDecimals');
    expect(screen.getByTestId('sa-valid')).toHaveTextContent('false');
    expect(useEpochQuoteMock).toHaveBeenLastCalledWith(expect.objectContaining({ amount: undefined }));
    act(() => fireEvent.click(screen.getByTestId('sa-confirm')));
    expect(navigateToMock).not.toHaveBeenCalled();
  });

  it('shows the precision error when a finer amount is typed after token selection', () => {
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 2, balance: 100, fiatPrice: 1, scaleIsKnown: true };
    renderAmountStep();
    act(() => fireEvent.click(screen.getByTestId('td-select')));
    act(() => fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '1.123456' } }));

    expect(screen.getByTestId('sa-token')).toHaveTextContent('TKN');
    expect(screen.getByTestId('sa-error')).toHaveTextContent('amountExceedsTokenDecimals');
  });

  it('refuses a restored amount the selected token cannot represent before review', () => {
    const amount = '1.123456';
    setSendDraft({
      amount,
      recipientAddress: 'mtst1aplqzwh6s4gvcyzsvx726y6xvsgt5qv5qruqqypuyph',
      tokenId: 'T1'
    });
    useAllBalancesMock.mockReturnValue({
      data: [{ tokenId: 'T1', metadata: { symbol: 'TKN', decimals: 2 }, balance: 100, fiatPrice: 1 }]
    });
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    renderFlow();

    act(() => fireEvent.click(screen.getByTestId('sa-confirm')));

    expect(screen.getByTestId('sa-error')).toHaveTextContent('amountExceedsTokenDecimals');
    expect(navigateMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Confirm amount -> hand off to the review page.
// ---------------------------------------------------------------------------
describe('confirming the amount', () => {
  const renderAmountStep = () => {
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    return renderFlow();
  };

  it('routes an Ethereum recipient to bridge route selection', () => {
    mockSelectedContact = { id: '0xrecip', name: 'R', isOwned: false, contactType: 'external' };
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 2, balance: 100, fiatPrice: 1 };
    renderAmountStep();
    // Set recipient (via contacts drawer), token (via token drawer) and amount.
    act(() => {
      fireEvent.click(screen.getByTestId('ad-select'));
    });
    act(() => {
      fireEvent.click(screen.getByTestId('td-select'));
    });
    act(() => {
      fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '5' } });
    });

    act(() => {
      fireEvent.click(screen.getByTestId('sa-confirm'));
    });

    expect(consumeSendDraft()).toBeNull();
    expect(navigateToMock).toHaveBeenCalledWith(SendFlowStep.Route);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('does nothing when required fields are missing', () => {
    renderAmountStep();
    act(() => {
      fireEvent.click(screen.getByTestId('sa-confirm'));
    });
    expect(navigateMock).not.toHaveBeenCalled();
    expect(consumeSendDraft()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Token preselection effect + NavigatorWrapper wiring.
// ---------------------------------------------------------------------------
describe('token preselection', () => {
  const balanceData = [
    { tokenId: MIDEN_USDC_FAUCET, metadata: { symbol: 'TKN', decimals: 2 }, balance: 42, fiatPrice: 3 }
  ];

  it('preselects the token from the tokenId search param when a balance matches', () => {
    mockSearch = `?tokenId=${MIDEN_USDC_FAUCET}`;
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    useAllBalancesMock.mockReturnValue({ data: balanceData });
    renderFlow();
    expect(screen.getByTestId('sa-token')).toHaveTextContent('TKN');
  });

  it('preselects the token from a restored draft tokenId', () => {
    setSendDraft({ amount: '7', recipientAddress: '0xrecip', tokenId: MIDEN_USDC_FAUCET });
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    useAllBalancesMock.mockReturnValue({ data: balanceData });
    renderFlow();
    expect(screen.getByTestId('sa-token')).toHaveTextContent('TKN');
    // Draft values seed the form.
    expect(screen.getByTestId('sa-amount')).toHaveTextContent('7');
  });

  it('values a preselected token at its feed price', () => {
    mockSearch = `?tokenId=${MIDEN_USDC_FAUCET}`;
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    useAllBalancesMock.mockReturnValue({ data: balanceData });
    renderFlow();
    expect(screen.getByTestId('sa-fiat-price')).toHaveTextContent(/^3$/);
  });

  it('gives a preselected token the feed does not list no price, not the store $1 default', () => {
    mockSearch = '?tokenId=U1';
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    useAllBalancesMock.mockReturnValue({
      data: [{ tokenId: 'U1', metadata: { symbol: 'UNLISTED', decimals: 2 }, balance: 5, fiatPrice: 1 }]
    });
    renderFlow();
    expect(screen.getByTestId('sa-token')).toHaveTextContent('UNLISTED');
    expect(screen.getByTestId('sa-fiat-price')).toHaveTextContent(/^0$/);
  });

  it('values a preselected swap token at the asset it stands for', () => {
    mockSearch = `?tokenId=${TEST_TOKEN_IETH.faucetId}`;
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    useAllBalancesMock.mockReturnValue({
      data: [{ tokenId: TEST_TOKEN_IETH.faucetId, metadata: { symbol: 'IETH', decimals: 8 }, balance: 2, fiatPrice: 0 }]
    });
    walletStoreState.tokenPrices = { ETH: { price: 3000 } };
    try {
      renderFlow();
      expect(screen.getByTestId('sa-token')).toHaveTextContent('IETH');
      expect(screen.getByTestId('sa-fiat-price')).toHaveTextContent(/^3000$/);
    } finally {
      walletStoreState.tokenPrices = { USDC: { price: 3 } };
    }
  });

  describe('after the user picks another token', () => {
    const T2 = TEST_TOKEN_IBTC.faucetId;
    const threeTokens = (t2Balance = 7) => [
      { tokenId: 'T1', metadata: { symbol: 'TKN', decimals: 2 }, balance: 42, fiatPrice: 0 },
      { tokenId: T2, metadata: { symbol: 'TK2', decimals: 2 }, balance: t2Balance, fiatPrice: 0 },
      { tokenId: 'T3', metadata: { symbol: 'TK3', decimals: 2 }, balance: 9, fiatPrice: 0 }
    ];

    const preselectT1ThenPickT2 = () => {
      mockSearch = '?tokenId=T1';
      mockCardStack = [{ name: SendFlowStep.SelectAmount }];
      mockSelectedToken = { id: T2, name: 'TK2', decimals: 2, balance: 7, fiatPrice: 0, scaleIsKnown: true };
      useAllBalancesMock.mockReturnValue({ data: threeTokens() });
      const utils = renderFlow();
      expect(screen.getByTestId('sa-token')).toHaveTextContent('TKN');
      act(() => {
        fireEvent.click(screen.getByTestId('td-select'));
      });
      expect(screen.getByTestId('sa-token')).toHaveTextContent('TK2');
      return utils;
    };

    afterEach(() => {
      walletStoreState.tokenPrices = { USDC: { price: 3 } };
    });

    it('keeps the picked token when prices refresh, and gives it the price that lands', () => {
      const { rerender } = preselectT1ThenPickT2();
      walletStoreState.tokenPrices = { USDC: { price: 3 }, BTC: { price: 5 } };
      rerender(<SendFlow isLoading={false} />);
      expect(screen.getByTestId('sa-token')).toHaveTextContent('TK2');
      expect(screen.getByTestId('sa-fiat-price')).toHaveTextContent(/^5$/);
    });

    it('keeps the picked token when balances refresh, and copies its new balance', () => {
      const { rerender } = preselectT1ThenPickT2();
      useAllBalancesMock.mockReturnValue({ data: threeTokens(11) });
      rerender(<SendFlow isLoading={false} />);
      expect(screen.getByTestId('sa-token')).toHaveTextContent('TK2');
      expect(screen.getByTestId('sa-balance')).toHaveTextContent(/^11$/);
    });

    it('applies the same preselection again after it went away', () => {
      const { rerender } = preselectT1ThenPickT2();
      mockSearch = '';
      rerender(<SendFlow isLoading={false} />);
      expect(screen.getByTestId('sa-token')).toHaveTextContent('TK2');
      mockSearch = '?tokenId=T1';
      rerender(<SendFlow isLoading={false} />);
      expect(screen.getByTestId('sa-token')).toHaveTextContent('TKN');
    });

    it('applies a new preselected token once', () => {
      const { rerender } = preselectT1ThenPickT2();
      mockSearch = '?tokenId=T3';
      rerender(<SendFlow isLoading={false} />);
      expect(screen.getByTestId('sa-token')).toHaveTextContent('TK3');

      mockSelectedToken = { id: T2, name: 'TK2', decimals: 2, balance: 7, fiatPrice: 0, scaleIsKnown: true };
      act(() => {
        fireEvent.click(screen.getByTestId('td-select'));
      });
      useAllBalancesMock.mockReturnValue({ data: threeTokens() });
      rerender(<SendFlow isLoading={false} />);
      expect(screen.getByTestId('sa-token')).toHaveTextContent('TK2');
    });

    it('keeps the picked token when a preselected token that was absent appears', () => {
      mockSearch = '?tokenId=T1';
      mockCardStack = [{ name: SendFlowStep.SelectAmount }];
      mockSelectedToken = { id: T2, name: 'TK2', decimals: 2, balance: 7, fiatPrice: 0, scaleIsKnown: true };
      useAllBalancesMock.mockReturnValue({ data: threeTokens().filter(t => t.tokenId !== 'T1') });
      const { rerender } = renderFlow();
      expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
      act(() => {
        fireEvent.click(screen.getByTestId('td-select'));
      });
      useAllBalancesMock.mockReturnValue({ data: threeTokens() });
      rerender(<SendFlow isLoading={false} />);
      expect(screen.getByTestId('sa-token')).toHaveTextContent('TK2');
    });

    it('keeps a picked token that leaves the balances at a zero balance the amount step cannot confirm', () => {
      mockCardStack = [{ name: SendFlowStep.SelectAmount }];
      walletStoreState.tokenPrices = { BTC: { price: 5 } };
      mockSelectedToken = { id: T2, name: 'TK2', decimals: 2, balance: 7, fiatPrice: 5, scaleIsKnown: false };
      useAllBalancesMock.mockReturnValue({
        data: [{ tokenId: T2, metadata: { symbol: 'TK2', decimals: 2, scaleIsUnknown: true }, balance: 7 }]
      });
      const { rerender } = renderFlow();
      act(() => {
        fireEvent.click(screen.getByTestId('td-select'));
      });
      act(() => {
        fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '5' } });
      });
      expect(screen.getByTestId('sa-valid')).toHaveTextContent('true');

      useAllBalancesMock.mockReturnValue({ data: threeTokens().filter(t => t.tokenId !== T2) });
      rerender(<SendFlow isLoading={false} />);
      expect(screen.getByTestId('sa-token')).toHaveTextContent(/^TK2$/);
      expect(screen.getByTestId('sa-token-id')).toHaveTextContent(new RegExp(`^${T2}$`));
      expect(screen.getByTestId('sa-balance')).toHaveTextContent(/^0$/);
      expect(screen.getByTestId('sa-decimals')).toHaveTextContent(/^2$/);
      expect(screen.getByTestId('sa-fiat-price')).toHaveTextContent(/^5$/);
      expect(screen.getByTestId('sa-scale-known')).toHaveTextContent(/^false$/);
      expect(screen.getByTestId('sa-error')).toHaveTextContent('amountMustBeLessThanBalance');
      expect(screen.getByTestId('sa-valid')).toHaveTextContent('false');
    });

    it('keeps the balance of a picked token a still-loading snapshot does not list', () => {
      mockCardStack = [{ name: SendFlowStep.SelectAmount }];
      mockSelectedToken = { id: T2, name: 'TK2', decimals: 2, balance: 7, fiatPrice: 0, scaleIsKnown: true };
      mockBalancesLoading = true;
      useAllBalancesMock.mockReturnValue({
        data: [{ tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 0 }]
      });
      const { rerender } = renderFlow();
      act(() => {
        fireEvent.click(screen.getByTestId('td-select'));
      });
      useAllBalancesMock.mockReturnValue({
        data: [{ tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 1 }]
      });
      rerender(<SendFlow isLoading={false} />);
      expect(screen.getByTestId('sa-balance')).toHaveTextContent(/^7$/);
    });
  });

  describe('when the token row gains its real scale', () => {
    const placeholderRow = {
      tokenId: 'T2',
      metadata: { symbol: 'TK2', decimals: 6, scaleIsUnknown: true },
      balance: 7
    };
    const resolvedRow = { tokenId: 'T2', metadata: { symbol: 'TK2', decimals: 8 }, balance: 7 };

    it('rebuilds a preselected token from the resolved row', () => {
      mockSearch = '?tokenId=T2';
      mockCardStack = [{ name: SendFlowStep.SelectAmount }];
      useAllBalancesMock.mockReturnValue({ data: [placeholderRow] });
      const { rerender } = renderFlow();
      expect(screen.getByTestId('sa-decimals')).toHaveTextContent(/^6$/);
      expect(screen.getByTestId('sa-scale-known')).toHaveTextContent('false');
      useAllBalancesMock.mockReturnValue({ data: [resolvedRow] });
      rerender(<SendFlow isLoading={false} />);
      expect(screen.getByTestId('sa-decimals')).toHaveTextContent(/^8$/);
      expect(screen.getByTestId('sa-scale-known')).toHaveTextContent('true');
    });

    it('rebuilds a token picked in the drawer from the resolved row', () => {
      mockCardStack = [{ name: SendFlowStep.SelectAmount }];
      mockSelectedToken = { id: 'T2', name: 'TK2', decimals: 6, balance: 7, fiatPrice: 0, scaleIsKnown: false };
      useAllBalancesMock.mockReturnValue({ data: [placeholderRow] });
      const { rerender } = renderFlow();
      act(() => {
        fireEvent.click(screen.getByTestId('td-select'));
      });
      expect(screen.getByTestId('sa-decimals')).toHaveTextContent(/^6$/);
      useAllBalancesMock.mockReturnValue({ data: [resolvedRow] });
      rerender(<SendFlow isLoading={false} />);
      expect(screen.getByTestId('sa-token')).toHaveTextContent('TK2');
      expect(screen.getByTestId('sa-decimals')).toHaveTextContent(/^8$/);
      expect(screen.getByTestId('sa-scale-known')).toHaveTextContent('true');
    });
  });

  it('does not preselect when balances have not loaded yet', () => {
    mockSearch = '?tokenId=T1';
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    useAllBalancesMock.mockReturnValue({ data: undefined });
    renderFlow();
    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
  });

  it('does not preselect when no balance matches the tokenId', () => {
    mockSearch = '?tokenId=NOPE';
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    useAllBalancesMock.mockReturnValue({ data: balanceData });
    renderFlow();
    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
  });

  it('selects the only sendable token when there is no tokenId', () => {
    mockSearch = '';
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    useAllBalancesMock.mockReturnValue({ data: balanceData });
    renderFlow();
    expect(screen.getByTestId('sa-token')).toHaveTextContent('TKN');
  });
});

describe('single sendable token default', () => {
  const native = { tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 10 };
  const other = { tokenId: 'OTHER', metadata: { symbol: 'OTHER', decimals: 6 }, balance: 20 };

  beforeEach(() => {
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
  });

  it('fills only the token and leaves amount, navigation and the picker under user control', () => {
    useAllBalancesMock.mockReturnValue({ data: [native] });
    renderFlow();
    expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^MIDEN-ID$/);
    expect(screen.getByTestId('sa-amount')).toBeEmptyDOMElement();
    expect(screen.getByTestId('sa-valid')).toHaveTextContent('false');
    expect(navigateMock).not.toHaveBeenCalled();
    expect(navigateToMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('sa-selecttoken'));
    expect(screen.getByTestId('td-open')).toHaveTextContent('true');
  });

  it('starts on the network token when several can be sent', () => {
    useAllBalancesMock.mockReturnValue({ data: [other, native] });
    renderFlow();
    expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^MIDEN-ID$/);
  });

  it.each([{ rows: [] }, { rows: [{ ...native, balance: 0 }] }])('leaves no default for $rows', ({ rows }) => {
    useAllBalancesMock.mockReturnValue({ data: rows });
    renderFlow();
    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
  });

  it('waits for balance loading and then selects from the resolved snapshot', () => {
    mockBalancesLoading = true;
    useAllBalancesMock.mockReturnValue({ data: [native] });
    const { rerender } = renderFlow();
    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
    mockBalancesLoading = false;
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^MIDEN-ID$/);
  });

  it('waits for wallet and hidden-token loading, and excludes hidden tokens', () => {
    mockHiddenTokensLoaded = false;
    mockHiddenTokenIds = new Set(['OTHER']);
    useAllBalancesMock.mockReturnValue({ data: [native, other] });
    const { rerender } = renderFlow(true);
    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
    mockHiddenTokensLoaded = true;
    rerender(<SendFlow isLoading={true} />);
    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^MIDEN-ID$/);
  });

  it('does not default an unknown scale, then selects once its metadata resolves', () => {
    useAllBalancesMock.mockReturnValue({ data: [{ ...other, metadata: { ...other.metadata, scaleIsUnknown: true } }] });
    const { rerender } = renderFlow();
    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
    useAllBalancesMock.mockReturnValue({ data: [other] });
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^OTHER$/);
  });

  it('excludes a native balance held entirely by the fee reserve', () => {
    mockBaseFee = 1_000_000;
    useAllBalancesMock.mockReturnValue({ data: [native, other] });
    renderFlow();
    expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^OTHER$/);
  });

  it('leaves no default when the account cannot pay the known fee', () => {
    mockBaseFee = 1_000_000;
    useAllBalancesMock.mockReturnValue({ data: [{ ...native, balance: 0 }, other] });
    renderFlow();
    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
    expect(screen.getByTestId('sa-error')).toHaveTextContent('insufficientFeeAsset');
  });

  it('keeps a manual choice across later balance and price refreshes', () => {
    useAllBalancesMock.mockReturnValue({ data: [native] });
    const { rerender } = renderFlow();
    mockSelectedToken = { id: 'OTHER', name: 'OTHER', decimals: 6, balance: 20, fiatPrice: 0, scaleIsKnown: true };
    fireEvent.click(screen.getByTestId('td-select'));
    useAllBalancesMock.mockReturnValue({ data: [native, other] });
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^OTHER$/);
  });

  it('keeps an existing default when another funded token arrives', () => {
    useAllBalancesMock.mockReturnValue({ data: [native] });
    const { rerender } = renderFlow();
    useAllBalancesMock.mockReturnValue({ data: [native, other] });
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^MIDEN-ID$/);
  });

  it('clears an exhausted automatic token and waits when no candidate remains', () => {
    useAllBalancesMock.mockReturnValue({ data: [native] });
    const { rerender } = renderFlow();
    fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '2' } });
    useAllBalancesMock.mockReturnValue({ data: [{ ...native, balance: 0 }] });
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
    expect(screen.getByTestId('sa-amount')).toBeEmptyDOMElement();
  });

  it('keeps an automatic token and its amount when only the bridge config changes', () => {
    useAllBalancesMock.mockReturnValue({ data: [native] });
    const { rerender } = renderFlow();
    pickEvmRecipient();
    expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^MIDEN-ID$/);
    fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '2' } });
    // A failed read in a new derivation, with the destination unchanged.
    mockUnsupportedSendTokens.add(native.tokenId);
    mockSendNetwork = 'testnet';
    try {
      rerender(<SendFlow isLoading={false} />);
      expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^MIDEN-ID$/);
      expect(screen.getByTestId('sa-amount')).toHaveTextContent('2');
    } finally {
      mockSendNetwork = 'devnet';
    }
  });

  it('resets token and amount on an account change and waits for its balances', () => {
    useAllBalancesMock.mockReturnValue({ data: [native] });
    const { rerender } = renderFlow();
    fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '2' } });
    useAccountMock.mockReturnValue({ publicKey: 'new-account' });
    mockBalancesLoading = true;
    useAllBalancesMock.mockReturnValue({ data: undefined });
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
    expect(screen.getByTestId('sa-amount')).toBeEmptyDOMElement();
    mockBalancesLoading = false;
    useAllBalancesMock.mockReturnValue({ data: [other] });
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^OTHER$/);
  });

  it('resets on an effective network change and does not reuse the old balance snapshot', () => {
    useAllBalancesMock.mockReturnValue({ data: [native] });
    const { rerender } = renderFlow();
    fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '2' } });
    mockRpcUrl = 'https://devnet.example';
    // The save that changed the network dropped every cached balance.
    mockBalancesLoading = true;
    useAllBalancesMock.mockReturnValue({ data: undefined });
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
    expect(screen.getByTestId('sa-amount')).toBeEmptyDOMElement();
    mockBalancesLoading = false;
    useAllBalancesMock.mockReturnValue({ data: [other] });
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^OTHER$/);
  });

  it('waits for a new snapshot when the account and the network change in the same render', () => {
    useAllBalancesMock.mockReturnValue({ data: [native] });
    const { rerender } = renderFlow();
    useAccountMock.mockReturnValue({ publicKey: 'new-account' });
    mockRpcUrl = 'https://devnet.example';
    // The save that changed the network dropped every cached balance, the new account's too.
    mockBalancesLoading = true;
    useAllBalancesMock.mockReturnValue({ data: undefined });
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
    mockBalancesLoading = false;
    useAllBalancesMock.mockReturnValue({ data: [other] });
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^OTHER$/);
  });

  it('selects only a destination-compatible token after the network changes', () => {
    mockUsdcxTokenId = 'OTHER';
    mockCardStack = [{ name: SendFlowStep.SelectRecipient }];
    useAllBalancesMock.mockReturnValue({ data: [native, other] });
    const { rerender } = renderFlow();
    fireEvent.change(screen.getByTestId('sr-input'), { target: { value: '0xrecip' } });
    fireEvent.click(screen.getByTestId('sr-network-arc-testnet'));
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^OTHER$/);
  });

  describe('with the real balance hook', () => {
    const { useAllBalances } = jest.requireActual<typeof import('lib/miden/front/balance')>('lib/miden/front/balance');
    const store = realWalletStore();
    const noMetadata = {};
    const land = (address: string, rows: any[]) =>
      store.setState(state => ({
        balances: { ...state.balances, [address]: rows },
        balancesLoading: { ...state.balancesLoading, [address]: false },
        balancesLastFetched: { ...state.balancesLastFetched, [address]: Date.now() }
      }));
    let consoleErrorSpy: jest.SpyInstance;

    beforeEach(() => {
      store.setState({ balances: {}, balancesLoading: {}, balancesLastFetched: {} });
      land('me-pk', [native]);
      useAllBalancesMock.mockImplementation((address = '') => useAllBalances(address, noMetadata));
      // React only warns about an effect that re-renders forever, and the loop never ends; failing on the warning does.
      const consoleError = console.error;
      consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        if (String(args[0]).includes('Maximum update depth exceeded')) throw new Error(String(args[0]));
        consoleError(...args);
      });
    });

    afterEach(() => consoleErrorSpy.mockRestore());

    it('settles after switching to an account with no cached balances', () => {
      const { rerender } = renderFlow();
      expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^MIDEN-ID$/);
      useAccountMock.mockReturnValue({ publicKey: 'uncached-pk' });
      rerender(<SendFlow isLoading={false} />);
      expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
      expect(screen.getByTestId('sa-amount')).toBeEmptyDOMElement();
    });

    describe('after a network change drops the cached balances', () => {
      const fresh = { tokenId: 'FRESH', metadata: { symbol: 'FRESH', decimals: 6 }, balance: 3 };
      // What a Developer Settings save does in this realm.
      const saveNewNetwork = () => {
        mockRpcUrl = 'https://devnet.example';
        store.getState().clearBalances();
      };

      beforeEach(() => land('other-pk', [other]));

      it('chooses no token for an account whose rows were cached before the change until its new snapshot lands', () => {
        const { rerender } = renderFlow();
        expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^MIDEN-ID$/);
        saveNewNetwork();
        rerender(<SendFlow isLoading={false} />);
        useAccountMock.mockReturnValue({ publicKey: 'other-pk' });
        rerender(<SendFlow isLoading={false} />);
        expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
        land('other-pk', [fresh]);
        rerender(<SendFlow isLoading={false} />);
        expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^FRESH$/);
      });

      it('chooses no token in a Send screen mounted after the change until a new snapshot lands', () => {
        saveNewNetwork();
        const { rerender } = renderFlow();
        expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
        land('me-pk', [fresh]);
        rerender(<SendFlow isLoading={false} />);
        expect(screen.getByTestId('sa-token-id')).toHaveTextContent(/^FRESH$/);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// `send` telemetry flow.
// ---------------------------------------------------------------------------
describe('send telemetry', () => {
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
      classified: classifyErrorMock.mock.calls,
      failed: telemetryHandles.map(handle => handle.fail.mock.calls),
      steps: telemetryHandles.map(handle => handle.step.mock.calls)
    });

  beforeEach(() => {
    // Scoped to this block: route dwell is a timer, and advancing the clock for
    // every other suite would count a visit those tests never made.
    jest.useFakeTimers();
    // The flow handle is module-scoped (it outlives this route on purpose), so
    // discard any handle a previous test left open.
    settleSendFlow(flow => flow.cancel());
    beginFlowMock.mockClear();
    classifyErrorMock.mockClear();
    reportTelemetryEventMock.mockClear();
    telemetryHandles.length = 0;
  });

  afterEach(() => jest.useRealTimers());

  /**
   * Let the route settle. Arriving at /send no longer begins the flow on its
   * own: the carousel commits a route on every swipe release, so a route has to
   * hold still to count as a visit. See `useRouteDwell`.
   */
  const dwell = () => act(() => void jest.advanceTimersByTime(ROUTE_DWELL_MS));

  /** Render and stay, which is what a user who meant to send does. */
  const renderSend = (isLoading = false) => {
    const rendered = renderFlow(isLoading);
    dwell();
    return rendered;
  };

  const reachReview = (amount: string, recipient: string) => {
    mockSelectedContact = { id: recipient, name: 'R', isOwned: false, contactType: 'external' };
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 2, balance: 1e9, fiatPrice: 1 };
    isValidMidenAddressMock.mockImplementation((addr: string) => addr === recipient);
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    const rendered = renderSend();
    act(() => {
      fireEvent.click(screen.getByTestId('ad-select'));
    });
    act(() => {
      fireEvent.click(screen.getByTestId('td-select'));
    });
    act(() => {
      fireEvent.change(screen.getByTestId('sa-input'), { target: { value: amount } });
    });
    act(() => {
      fireEvent.click(screen.getByTestId('sa-confirm'));
    });
    return rendered;
  };

  it('begins the send flow on entry to /send', () => {
    renderSend();

    expect(beginFlowMock).toHaveBeenCalledTimes(1);
    expect(beginFlowMock).toHaveBeenCalledWith('send');
  });

  it('begins one flow per entry, not one per render', () => {
    renderSend();
    act(() => {
      fireEvent.change(screen.getByTestId('sr-input'), { target: { value: '0xrecip' } });
    });
    act(() => {
      fireEvent.click(screen.getByTestId('sr-addressbook'));
    });

    expect(beginFlowMock).toHaveBeenCalledTimes(1);
  });

  it('cancels the flow when the user leaves the send flow without handing off', () => {
    const { unmount } = renderSend();

    unmount();

    expect(handleAt(0).cancel).toHaveBeenCalledTimes(1);
    expect(handleAt(0).complete).not.toHaveBeenCalled();
  });

  const latestReviewEntry = () => {
    const url: string = navigateMock.mock.calls.at(-1)?.[0];
    return new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('reviewEntry');
  };

  it('compact continue to review puts an opaque reviewEntry on the review location', () => {
    reachReview('5', 'mtst1recipient');
    expect(latestReviewEntry()).toMatch(/^[a-f0-9-]{36}$/i);
  });

  it('a second compact handoff mints a different reviewEntry for the same amount recipient and token', () => {
    const firstReview = reachReview('5', 'mtst1recipient');
    const first = latestReviewEntry();
    firstReview.unmount();
    consumeSendDraft();
    reachReview('5', 'mtst1recipient');

    expect(latestReviewEntry()).not.toBe(first);
  });

  it('reopens the pending review entry from its restored draft after the lock', () => {
    const reviewEntry = 'parked-draft-review-entry';
    const key = compactSendAdmissionKey(reviewEntry, {
      accountId: 'me-pk',
      network: getEffectiveNetworkName(),
      rpcUrl: mockRpcUrl
    });
    writeCompactSendAdmission(key, { sessionToken: 0 });
    setSendDraft({ amount: '5', recipientAddress: 'mtst1recipient', tokenId: 'T1', reviewEntry });
    try {
      reachReview('5', 'mtst1recipient');

      expect(latestReviewEntry()).toBe(reviewEntry);
    } finally {
      writeCompactSendAdmission(key);
    }
  });

  it('keeps the flow open across the handoff to the review page', () => {
    const { unmount } = reachReview('5', 'mtst1recipient');
    expect(navigateMock).toHaveBeenCalledWith(expect.stringContaining('/send/review'));

    unmount();

    // Settling here would report every successful send as abandoned-at-review;
    // the review page owns the terminal call.
    expect(handleAt(0).cancel).not.toHaveBeenCalled();
    expect(handleAt(0).complete).not.toHaveBeenCalled();
  });

  it('reports nothing while another home page is showing, since the carousel keeps this one mounted', () => {
    // TabLayout renders Overview / Send / Receive / Earn / Swap as one carousel
    // and mounts all of them at once, for the whole session. A mount-triggered
    // flow therefore began a send on every app open and never ended it, because
    // swiping away does not unmount this screen — a phantom abandoned send per
    // launch, which is what the shipped build was actually reporting.
    mockPathname = '/';

    renderSend();

    expect(beginFlowMock).not.toHaveBeenCalled();
  });

  it('reports nothing for a pane only passed through', () => {
    // Quick taps and back pops through Send each navigate, so /send is
    // committed on the way past. Before the dwell gate that emitted a matched,
    // plausible, entirely meaningless send: begun and abandoned at
    // `select_recipient`, by a user who never stopped there.
    mockPathname = '/';
    const view = renderFlow();

    mockPathname = '/send';
    view.rerender(<SendFlow isLoading={false} />);
    act(() => void jest.advanceTimersByTime(ROUTE_DWELL_MS - 1));

    mockPathname = '/receive';
    view.rerender(<SendFlow isLoading={false} />);
    dwell();

    expect(beginFlowMock).not.toHaveBeenCalled();
  });

  it('records the send as abandoned when the user swipes away, without waiting for an unmount', () => {
    const view = renderSend();
    expect(beginFlowMock).toHaveBeenCalledWith('send');

    mockPathname = '/';
    view.rerender(<SendFlow isLoading={false} />);

    expect(handleAt(0).cancel).toHaveBeenCalledTimes(1);
  });

  it('never passes the recipient address or the amount to telemetry', () => {
    reachReview('4200', 'mtst1recipientaddress');

    expect(beginFlowMock.mock.calls.length).toBeGreaterThan(0);
    expect(telemetryPayload()).not.toContain('mtst1recipientaddress');
    expect(telemetryPayload()).not.toContain('4200');
  });

  it('completes and clears the open send flow on Command admitted-send shortcut', async () => {
    mockTokenRoutes = { epoch: true, agglayer: true };
    useAllBalancesMock.mockReturnValue({
      data: [
        { tokenId: 'T1', metadata: { symbol: 'TKN', decimals: 6 }, balance: 500 },
        { tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 10 }
      ]
    });
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 6, scaleIsKnown: true, balance: 500, fiatPrice: 1 };
    const intent = JSON.stringify(['original-handoff', '2', '0xrecipient', 'T1', 'sepolia', 'agglayer']);
    function Session() {
      const drafts = useCommandDrafts();
      const [ready, setReady] = React.useState(false);
      return ready ? (
        <>
          <SendFlow isLoading={false} />
          <button onClick={() => drafts.finishSendAdmission(intent, 'tx-admitted-1')}>Queue completed</button>
        </>
      ) : (
        <button
          onClick={() => {
            drafts.writeDraft('send', {
              reviewId: 'original-handoff',
              amount: '2',
              recipientAddress: '0xrecipient',
              tokenId: 'T1',
              bridgeNetwork: 'sepolia',
              bridgeRoute: 'agglayer'
            });
            drafts.beginSendAdmission(intent);
            setReady(true);
          }}
        >
          Seed pending
        </button>
      );
    }

    const view = render(
      <CommandShell
        scope={{ accountId: 'me-pk', network: 'devnet', rpcUrl: 'https://testnet.example' }}
        route={{ kind: 'flow', action: 'send' }}
      >
        <Session />
      </CommandShell>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Seed pending' }));
    dwell();
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('command-send-review')).toBeEnabled();
    expect(hasOpenSendFlow()).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Queue completed' }));
    fireEvent.click(screen.getByTestId('command-send-review'));
    expect(navigateMock).toHaveBeenCalledWith('/generating-transaction-full/tx-admitted-1');
    expect(handleAt(0).complete).toHaveBeenCalledTimes(1);
    expect(hasOpenSendFlow()).toBe(false);

    view.unmount();
    expect(handleAt(0).cancel).not.toHaveBeenCalled();

    renderSend();
    expect(beginFlowMock).toHaveBeenCalledTimes(2);
  });

  it('adopts returning active send session immediately on remount and cancels if left before 600ms while preserving dwell gate for fresh swipes', () => {
    enterSendFlow();
    reportSendStep('review');
    transitionSendStep('back');
    expect(hasActiveSendSession()).toBe(true);

    mockPathname = '/send';
    const returning = renderFlow();
    act(() => void jest.advanceTimersByTime(100));
    returning.unmount();

    expect(beginFlowMock).toHaveBeenCalledTimes(1);
    expect(handleAt(0).cancel).toHaveBeenCalledTimes(1);
    expect(hasActiveSendSession()).toBe(false);
    expect(reportTelemetryEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'step',
        flow: 'send',
        flowId: 'flow-sm-1',
        step: 'select_recipient',
        stepAction: 'leave',
        complete: true
      })
    );

    // Fresh swipe past /send without an active session still enforces the 600ms dwell gate.
    mockPathname = '/';
    const swipe = renderFlow();
    mockPathname = '/send';
    swipe.rerender(<SendFlow isLoading={false} />);
    act(() => void jest.advanceTimersByTime(100));
    swipe.unmount();
    expect(beginFlowMock).toHaveBeenCalledTimes(1);
  });

  it('clears handoff guard and re-enters step on retained mobile slide return, including after submit failure', () => {
    const first = reachReview('5', 'mtst1recipient');
    mockPathname = '/send/review';
    first.rerender(<SendFlow isLoading={false} />);
    act(() => {
      reportSendStep('review');
      transitionSendStep('back');
    });

    mockPathname = '/send';
    first.rerender(<SendFlow isLoading={false} />);
    expect(hasOpenSendFlow()).toBe(true);

    mockPathname = '/';
    first.rerender(<SendFlow isLoading={false} />);
    expect(handleAt(0).cancel).toHaveBeenCalledTimes(1);
    expect(reportTelemetryEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'step',
        flow: 'send',
        flowId: 'flow-sm-1',
        step: 'select_amount',
        stepAction: 'leave',
        complete: true
      })
    );
    first.unmount();

    // Returning to retained SendManager after a failed Review submit opens a fresh flow.
    mockPathname = '/send';
    const second = reachReview('5', 'mtst1recipient');
    mockPathname = '/send/review';
    second.rerender(<SendFlow isLoading={false} />);
    act(() => {
      beginSendSubmitting(false);
      settleSendFlow(flow => flow.fail('rpc'));
      transitionSendStep('back');
    });

    mockPathname = '/send';
    second.rerender(<SendFlow isLoading={false} />);
    expect(beginFlowMock).toHaveBeenCalledTimes(3);
    expect(hasOpenSendFlow()).toBe(true);

    mockPathname = '/';
    second.rerender(<SendFlow isLoading={false} />);
    expect(handleAt(2).cancel).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Miden Name recipient (`alice.miden`), on a network with a Miden Name deployment.
// ---------------------------------------------------------------------------
describe('Miden Name recipient', () => {
  const DEBOUNCE_MS = 400;
  let warnSpy: jest.SpyInstance;

  interface Deferred {
    promise: Promise<string | null>;
    resolve: (value: string | null) => void;
  }

  function deferredAddress(): Deferred {
    let resolve: (value: string | null) => void = () => undefined;
    const promise = new Promise<string | null>(res => {
      resolve = res;
    });
    return { promise, resolve };
  }

  const typeRecipient = (value: string) => {
    act(() => {
      fireEvent.change(screen.getByTestId('sr-input'), { target: { value } });
    });
  };

  /**
   * Let the lookup debounce and the typing validation fire, and the lookup
   * promise settle. The typing validation waits longer than the lookup.
   */
  const runLookup = async () => {
    await act(async () => {
      jest.advanceTimersByTime(RECIPIENT_VALIDATION_DEBOUNCE_MS);
    });
    await act(async () => {
      await Promise.resolve();
    });
  };

  beforeEach(() => {
    jest.useFakeTimers();
    mockNameSupported = true;
    resolveMidenNameMock.mockReset();
    // Resolved bech32 addresses do not start with 0x, so they are Miden addresses here.
    isValidMidenAddressMock.mockImplementation((addr: string) => addr.startsWith('mtst1') || addr === 'me-pk');
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    warnSpy.mockRestore();
  });

  it('on a network without a deployment, a name input shows the address error and does no lookup', async () => {
    mockNameSupported = false;
    renderFlow();

    typeRecipient('alice.miden');
    await runLookup();

    expect(screen.getByTestId('sr-error')).toHaveTextContent('invalidMidenAccountId');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('false');
    expect(resolveMidenNameMock).not.toHaveBeenCalled();
  });

  it('does no lookup for a bech32 address', async () => {
    renderFlow();

    typeRecipient('mtst1recipient');
    await runLookup();

    expect(resolveMidenNameMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
  });

  it('shows resolving, then the name, and sends the resolved address with the name to review', async () => {
    resolveMidenNameMock.mockResolvedValue('mtst1alice');
    const view = renderFlow();

    typeRecipient('Alice.miden');
    // No lookup state on the field while the user types.
    expect(screen.getByTestId('sr-error')).toHaveTextContent('');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('false');

    // The lookup waits for the debounce.
    act(() => {
      jest.advanceTimersByTime(DEBOUNCE_MS - 1);
    });
    expect(resolveMidenNameMock).not.toHaveBeenCalled();

    await runLookup();
    expect(resolveMidenNameMock).toHaveBeenCalledTimes(1);
    expect(resolveMidenNameMock.mock.calls[0]?.[0]).toBe('alice');
    expect(screen.getByTestId('sr-error')).toHaveTextContent('');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
    expect(screen.getByTestId('sr-name')).toHaveTextContent('alice.miden');

    // Continue to the amount step and on to review.
    mockCardStack = [{ name: SendFlowStep.SelectRecipient }, { name: SendFlowStep.SelectAmount }];
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 2, balance: 1e9, fiatPrice: 1 };
    view.rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-recipient')).toHaveTextContent('alice.miden');
    act(() => {
      fireEvent.click(screen.getByTestId('td-select'));
    });
    act(() => {
      fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '5' } });
    });
    act(() => {
      fireEvent.click(screen.getByTestId('sa-confirm'));
    });

    expect(navigateMock).toHaveBeenCalledTimes(1);
    const url: string = navigateMock.mock.calls[0][0];
    const params = new URLSearchParams(url.slice(url.indexOf('?') + 1));
    expect(url.startsWith('/send/review?')).toBe(true);
    expect(params.get('to')).toBe('mtst1alice');
    expect(params.get('name')).toBe('alice.miden');

    // The draft keeps the name, so backing out of review shows it again.
    expect(consumeSendDraft()).toEqual({
      amount: '5',
      recipientAddress: 'Alice.miden',
      tokenId: 'T1',
      bridgeNetwork: undefined,
      bridgeRoute: undefined,
      midenName: { label: 'alice', address: 'mtst1alice', input: 'Alice.miden', registryScope: nameRegistryScope() }
    });
  });

  it('recognizes a saved contact by the resolved name address', async () => {
    useFilteredContactsMock.mockReturnValue({ contacts: [{ address: 'mtst1alice', name: 'Alice' }] });
    resolveMidenNameMock.mockResolvedValue('mtst1alice');
    renderFlow();
    typeRecipient('alice.miden');
    await runLookup();
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
    expect(screen.getByTestId('sr-canadd')).toHaveTextContent('false');
  });

  it('blocks a name that is not found', async () => {
    resolveMidenNameMock.mockResolvedValue(null);
    renderFlow();

    typeRecipient('ghost.miden');
    await runLookup();

    expect(screen.getByTestId('sr-error')).toHaveTextContent('midenNameNotFound');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('false');
    expect(screen.getByTestId('sr-name')).toHaveTextContent('');
  });

  it('shows the lookup failure when the lookup throws', async () => {
    resolveMidenNameMock.mockRejectedValue(new Error('rpc down'));
    renderFlow();

    typeRecipient('alice.miden');
    await runLookup();

    expect(screen.getByTestId('sr-error')).toHaveTextContent('midenNameResolveFailed');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('false');
  });

  it('ignores the result of a lookup for an input that changed', async () => {
    const alice = deferredAddress();
    const bob = deferredAddress();
    resolveMidenNameMock.mockReturnValueOnce(alice.promise).mockReturnValueOnce(bob.promise);
    renderFlow();

    typeRecipient('alice.miden');
    await act(async () => {
      jest.advanceTimersByTime(DEBOUNCE_MS);
    });
    typeRecipient('bob.miden');
    // The change aborts the first lookup.
    expect(resolveMidenNameMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    // The user stopped typing: the field shows the lookup of bob.
    await act(async () => {
      jest.advanceTimersByTime(RECIPIENT_VALIDATION_DEBOUNCE_MS);
    });

    // The old lookup settles late: nothing changes.
    await act(async () => {
      alice.resolve('mtst1alice');
      await Promise.resolve();
    });
    expect(screen.getByTestId('sr-error')).toHaveTextContent('midenNameResolving');
    expect(screen.getByTestId('sr-name')).toHaveTextContent('');

    await act(async () => {
      bob.resolve('mtst1bob');
      await Promise.resolve();
    });
    expect(screen.getByTestId('sr-error')).toHaveTextContent('');
    expect(screen.getByTestId('sr-name')).toHaveTextContent('bob.miden');
  });

  it('blocks a name that resolves to the current account', async () => {
    resolveMidenNameMock.mockResolvedValue('me-pk');
    renderFlow();

    typeRecipient('me.miden');
    await act(async () => {
      jest.advanceTimersByTime(DEBOUNCE_MS);
    });

    expect(screen.getByTestId('sr-valid')).toHaveTextContent('false');
    expect(screen.getByTestId('sr-error')).toHaveTextContent('cannotSendToSelf');
    navigateToMock.mockClear();
    fireEvent.click(screen.getByTestId('sr-confirm'));
    expect(navigateToMock).not.toHaveBeenCalledWith(SendFlowStep.SelectAmount);
  });

  it('blocks the review handoff for a name that resolves to the current account', async () => {
    resolveMidenNameMock.mockResolvedValue('me-pk');
    const view = renderFlow();

    typeRecipient('me.miden');
    await act(async () => {
      jest.advanceTimersByTime(DEBOUNCE_MS);
    });

    mockCardStack = [{ name: SendFlowStep.SelectRecipient }, { name: SendFlowStep.SelectAmount }];
    mockSelectedToken = { id: 'T1', name: 'TKN', decimals: 2, balance: 1e9, fiatPrice: 1 };
    view.rerender(<SendFlow isLoading={false} />);
    fireEvent.click(screen.getByTestId('td-select'));
    fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '5' } });
    navigateMock.mockClear();

    fireEvent.click(screen.getByTestId('sa-confirm'));

    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('clears the debounce timer on unmount', async () => {
    const view = renderFlow();

    typeRecipient('alice.miden');
    view.unmount();
    await act(async () => {
      jest.advanceTimersByTime(DEBOUNCE_MS * 2);
    });

    expect(resolveMidenNameMock).not.toHaveBeenCalled();
  });

  it('checks a restored name again when the RPC changes while Send stays mounted', async () => {
    setSendDraft({
      amount: '5',
      recipientAddress: 'alice.miden',
      tokenId: 'T1',
      midenName: { label: 'alice', address: 'mtst1alice', input: 'alice.miden', registryScope: nameRegistryScope() }
    });
    renderFlow();
    expect(resolveMidenNameMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
    resolveMidenNameMock.mockResolvedValueOnce('mtst1alternate');
    act(() => {
      mockRpcUrl = 'https://another-rpc.example';
      jest
        .requireMock<{ emitEffectiveEndpointsChange: () => void }>('lib/miden-chain/effective-endpoints')
        .emitEffectiveEndpointsChange();
    });
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('false');
    expect(screen.getByTestId('sr-name')).toBeEmptyDOMElement();
    await runLookup();
    expect(resolveMidenNameMock).toHaveBeenCalledWith('alice', expect.objectContaining({ signal: expect.anything() }));
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
  });

  it('restores a resolved name from the draft without a new lookup', async () => {
    setSendDraft({
      amount: '5',
      recipientAddress: 'alice.miden',
      tokenId: 'T1',
      midenName: { label: 'alice', address: 'mtst1alice', input: 'alice.miden', registryScope: nameRegistryScope() }
    });
    mockCardStack = [{ name: SendFlowStep.SelectRecipient }];
    renderFlow();
    await runLookup();

    expect(resolveMidenNameMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('sr-name')).toHaveTextContent('alice.miden');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
    expect(screen.getByTestId('sr-error')).toHaveTextContent('');
  });
});

// ---------------------------------------------------------------------------
// Fast-route fee: only a priced token of known scale has a dollar input.
// ---------------------------------------------------------------------------
describe('fast-route fee', () => {
  // The output token is priced like the input, from a ready quote: the Review's `EvmUsdValue` source.
  const ETH_OUTPUT_ADDRESS = '0x0000000000000000000000000000000000000eth';
  beforeEach(() => {
    const prices = { USDC: { price: 3, observedAt: Date.now() } };
    walletStoreState.tokenPrices = prices;
  });
  afterEach(() => {
    walletStoreState.tokenPrices = { USDC: { price: 3 } };
  });

  const renderRouteStep = (metadata: Record<string, unknown>, tokenId = 'T1', { amount = '5', quote = '4' } = {}) => {
    setSendDraft({ amount, recipientAddress: '0xrecip', tokenId, bridgeNetwork: 'sepolia' });
    mockCardStack = [{ name: SendFlowStep.Route }];
    mockEpochAmount = quote;
    useAllBalancesMock.mockReturnValue({ data: [{ tokenId, metadata, balance: 42, fiatPrice: 0 }] });
    renderFlow();
    return screen.getByTestId('route-fee');
  };

  // 5 sent at $3 is $15; 4 USDC out at the feed's $3 is $12.
  it('is the dollar input less the dollar value of the quoted USDC for a priced token', () => {
    expect(renderRouteStep({ symbol: 'TKN', decimals: 2 }, MIDEN_USDC_FAUCET)).toHaveTextContent(/^3$/);
  });

  it('values the output at the USD price of its own token, not as dollars', () => {
    mockEpochAddress = ETH_OUTPUT_ADDRESS;
    mockEpochDecimals = 18;
    mockEvmOutputQuotes = {
      [ETH_OUTPUT_ADDRESS]: {
        price: 2000,
        observedAt: Date.now(),
        change24h: 0,
        percentageChange24h: 0,
        kind: 'market'
      }
    };
    // $15 sent, 0.006 ETH out at $2000 is $12.
    expect(renderRouteStep({ symbol: 'TKN', decimals: 2 }, MIDEN_USDC_FAUCET, { quote: '0.006' })).toHaveTextContent(
      /^3$/
    );
  });

  it('is absent when the output token has no USD price, not the whole input', () => {
    mockEpochAddress = ETH_OUTPUT_ADDRESS;
    mockEpochDecimals = 18;
    expect(renderRouteStep({ symbol: 'TKN', decimals: 2 }, MIDEN_USDC_FAUCET, { quote: '0.00096' })).toHaveTextContent(
      /^undefined$/
    );
  });

  it('is absent when the output token quote is stale', () => {
    mockEpochAddress = ETH_OUTPUT_ADDRESS;
    mockEvmOutputQuotes = {
      [ETH_OUTPUT_ADDRESS]: {
        price: 2000,
        observedAt: Date.now() - USD_QUOTE_MAX_AGE_MS - 1,
        change24h: 0,
        percentageChange24h: 0,
        kind: 'market'
      }
    };
    expect(renderRouteStep({ symbol: 'TKN', decimals: 2 }, MIDEN_USDC_FAUCET, { quote: '0.006' })).toHaveTextContent(
      /^undefined$/
    );
  });

  it('is absent for a token the feed does not price, not $0', () => {
    expect(renderRouteStep({ symbol: 'UNLISTED', decimals: 2 })).toHaveTextContent(/^undefined$/);
  });

  it('is absent for a priced token whose scale is unknown', () => {
    expect(renderRouteStep({ symbol: 'TKN', decimals: 2, scaleIsUnknown: true }, MIDEN_USDC_FAUCET)).toHaveTextContent(
      /^undefined$/
    );
  });

  // The nominal $1 is a display figure, so 1000 tokens at it are not $1000 the user sends.
  it('is absent for a token valued only at the nominal $1, not the $995 it would invent', () => {
    mockedHasUnquotedDefaultPrice.mockReturnValue(true);
    try {
      expect(
        renderRouteStep({ symbol: 'IMIDEN', decimals: 2 }, 'T1', { amount: '1000', quote: '5' })
      ).toHaveTextContent(/^undefined$/);
    } finally {
      mockedHasUnquotedDefaultPrice.mockReturnValue(false);
    }
  });

  it('stops using the sent token quote once it expires, without any other update', () => {
    jest.useFakeTimers();
    try {
      walletStoreState.tokenPrices = {
        USDC: { price: 3, observedAt: Date.now() }
      } as typeof walletStoreState.tokenPrices;
      const fee = renderRouteStep({ symbol: 'TKN', decimals: 2 }, MIDEN_USDC_FAUCET);
      expect(fee).toHaveTextContent(/^3$/);

      act(() => {
        jest.advanceTimersByTime(USD_QUOTE_MAX_AGE_MS + 1);
      });

      expect(screen.getByTestId('route-fee')).toHaveTextContent(/^undefined$/);
    } finally {
      jest.useRealTimers();
      walletStoreState.tokenPrices = { USDC: { price: 3 } };
    }
  });

  it('keeps the fee of a token the feed prices while the nominal rate is on', () => {
    mockedHasUnquotedDefaultPrice.mockReturnValue(true);
    try {
      expect(renderRouteStep({ symbol: 'TKN', decimals: 2 }, MIDEN_USDC_FAUCET)).toHaveTextContent(/^3$/);
    } finally {
      mockedHasUnquotedDefaultPrice.mockReturnValue(false);
    }
  });
});

// ---------------------------------------------------------------------------
// USDCx withdrawal: the token decides the route, the destinations and the Epoch quote.
// ---------------------------------------------------------------------------
const pickToken = (token: Pick<UIToken, 'id' | 'name' | 'decimals' | 'balance' | 'fiatPrice'>) => {
  mockSelectedToken = token;
  act(() => {
    fireEvent.click(screen.getByTestId('td-select'));
  });
};

const pickEvmRecipient = (network?: string) => {
  mockSelectedContact = { id: '0xrecip', name: 'R', isOwned: false, contactType: 'external', network };
  act(() => {
    fireEvent.click(screen.getByTestId('ad-select'));
  });
};

describe('USDCx withdrawal wiring', () => {
  const usdcxToken = { id: 'USDCX', name: 'USDCx', decimals: 6, balance: 100, fiatPrice: 1 };
  const otherToken = { id: 'T1', name: 'TKN', decimals: 2, balance: 100, fiatPrice: 1 };

  const offeredNetworks = () => JSON.parse(screen.getByTestId('sr-networks').textContent!);

  beforeEach(() => {
    mockUsdcxTokenId = usdcxToken.id;
  });

  it('switches the route to USDCx for the USDCx token and back to Epoch for another', () => {
    mockCardStack = [{ name: SendFlowStep.Route }];
    renderFlow();
    pickEvmRecipient();
    expect(screen.getByTestId('route-selected')).toHaveTextContent(/^epoch$/);

    pickToken(usdcxToken);
    expect(screen.getByTestId('route-selected')).toHaveTextContent(/^usdcx$/);
    expect(screen.getByTestId('route-usdcx')).toHaveTextContent(/^true$/);

    pickToken(otherToken);
    expect(screen.getByTestId('route-selected')).toHaveTextContent(/^epoch$/);
    expect(screen.getByTestId('route-usdcx')).toHaveTextContent(/^false$/);
  });

  it('keeps Arc selected and clears another token picked after USDCx', () => {
    const { rerender } = renderFlow();
    pickToken(usdcxToken);
    pickEvmRecipient('arc-testnet');
    expect(screen.getByTestId('sr-network')).toHaveTextContent(/^arc-testnet$/);

    pickToken(otherToken);
    expect(screen.getByTestId('sr-network')).toHaveTextContent(/^arc-testnet$/);
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
  });

  it('offers all bridge destinations before and after token selection', () => {
    renderFlow();
    expect(offeredNetworks()).toEqual(['arc-testnet', 'sepolia', 'arbitrum-sepolia', 'base-sepolia']);
    pickToken(usdcxToken);
    pickEvmRecipient();
    expect(offeredNetworks()).toEqual(['arc-testnet', 'sepolia', 'arbitrum-sepolia', 'base-sepolia']);

    pickToken(otherToken);
    expect(offeredNetworks()).toEqual(['arc-testnet', 'sepolia', 'arbitrum-sepolia', 'base-sepolia']);
  });

  it('offers Sepolia and clears a saved destination that is no longer eligible', () => {
    mockUsdcxWithdrawalNetwork = false;
    const { rerender } = renderFlow();
    pickToken(otherToken);
    mockSelectedContact = { id: '0xrecip', name: 'R', isOwned: false, contactType: 'external', network: 'arc-testnet' };
    act(() => {
      fireEvent.click(screen.getByTestId('ad-select'));
    });

    expect(offeredNetworks()).toEqual(['sepolia']);
    expect(screen.getByTestId('sr-network')).toBeEmptyDOMElement();
    fireEvent.click(screen.getByTestId('sr-network-sepolia'));
    expect(screen.getByTestId('sr-network')).toHaveTextContent(/^sepolia$/);
    expect(screen.getByTestId('td-usdcx-only')).toHaveTextContent('false');
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token')).toHaveTextContent('TKN');
  });

  it('clears a selected destination when the effective network stops offering it', () => {
    const { rerender } = renderFlow();
    pickEvmRecipient();
    fireEvent.click(screen.getByTestId('sr-network-arc-testnet'));
    expect(screen.getByTestId('sr-network')).toHaveTextContent(/^arc-testnet$/);

    mockUsdcxWithdrawalNetwork = false;
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sr-network')).toBeEmptyDOMElement();
    expect(useEpochQuoteMock).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
  });

  it.each(['arc-testnet', 'base-sepolia', 'arbitrum-sepolia'])(
    'keeps %s selected and clears an unsupported token',
    network => {
      const { rerender } = renderFlow();
      pickToken(otherToken);
      fireEvent.click(screen.getByTestId(`sr-network-${network}`));
      pickEvmRecipient();
      expect(screen.getByTestId('sr-network')).toHaveTextContent(network);
      expect(screen.getByTestId('td-usdcx-only')).toHaveTextContent('true');
      mockCardStack = [{ name: SendFlowStep.SelectAmount }];
      rerender(<SendFlow isLoading={false} />);
      expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
      pickToken(otherToken);
      expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
      pickToken(usdcxToken);
      expect(screen.getByTestId('sa-token')).toHaveTextContent('USDCx');
    }
  );

  it('disables the Epoch quote on the USDCx path and enables it for another token on the same bridge send', () => {
    renderFlow();
    pickToken(usdcxToken);
    pickEvmRecipient();
    expect(useEpochQuoteMock).toHaveBeenLastCalledWith(expect.objectContaining({ faucetId: 'USDCX', enabled: false }));

    fireEvent.click(screen.getByTestId('sr-network-sepolia'));
    pickToken(otherToken);
    expect(useEpochQuoteMock).toHaveBeenLastCalledWith(expect.objectContaining({ faucetId: 'T1', enabled: true }));
  });

  it('revalidates restored and typed Sepolia Circle amounts against the inclusive gross minimum', () => {
    mockSendNetwork = 'testnet';
    stringToBigIntMock.mockImplementation((value: string) => BigInt(Math.round(Number(value) * 1_000_000)));
    setSendDraft({
      amount: '2.83',
      recipientAddress: '0xrecip',
      tokenId: usdcxToken.id,
      bridgeNetwork: 'sepolia',
      bridgeRoute: 'usdcx'
    });
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    useAllBalancesMock.mockReturnValue({
      data: [{ tokenId: usdcxToken.id, metadata: { symbol: 'USDCx', decimals: 6 }, balance: 100, fiatPrice: 0 }]
    });
    renderFlow();
    expect(screen.getByTestId('sa-valid')).toHaveTextContent('false');
    const type = (value: string) => fireEvent.change(screen.getByTestId('sa-input'), { target: { value } });
    expect(screen.getByTestId('sa-error')).toHaveTextContent(/^usdcxBelowMinimumBurn$/);
    expect(screen.getByTestId('sa-error-values')).toHaveTextContent('{"amount":"3"}');
    mockFaucetMinimum = 4_000_000n;
    type('3');
    expect(screen.getByTestId('sa-error-values')).toHaveTextContent('{"amount":"4"}');
    type('4');
    expect(screen.getByTestId('sa-valid')).toHaveTextContent('true');
  });

  it('blocks a restored sub-minimum Circle withdrawal even from Route', () => {
    mockSendNetwork = 'testnet';
    // Six decimals, as USDCx has; the shared mock drops them.
    stringToBigIntMock.mockImplementation((s: string) => BigInt(Math.round(parseFloat(s) * 1_000_000)));
    setSendDraft({
      amount: '2.5',
      recipientAddress: '0xrecip',
      tokenId: usdcxToken.id,
      bridgeNetwork: 'sepolia',
      bridgeRoute: 'usdcx'
    });
    mockCardStack = [{ name: SendFlowStep.Route }];
    useAllBalancesMock.mockReturnValue({
      data: [{ tokenId: usdcxToken.id, metadata: { symbol: 'USDCx', decimals: 6 }, balance: 100, fiatPrice: 0 }]
    });
    renderFlow();
    expect(screen.getByTestId('route-usdcx-payout')).toHaveTextContent(/^11155111:2500000$/);
    fireEvent.click(screen.getByTestId('route-confirm'));
    expect(navigateMock).not.toHaveBeenCalled();

    pickToken(otherToken);
    expect(screen.getByTestId('route-usdcx-payout')).toBeEmptyDOMElement();
  });
});

// ---------------------------------------------------------------------------
// The measured fee reserve of a USDCx burn of the native token.
// ---------------------------------------------------------------------------
describe('USDCx burn fee reserve', () => {
  // 9.909734 USDCx at base fee 7: the static reserve holds back 210 base units (cap 9.909524) and the measured one
  // 315 (cap 9.909419), so 9.9095 fits only the static cap.
  const NATIVE = 'MIDEN-ID';
  const never = () => new Promise<UsdcxBurnFeeEstimate>(() => {});
  const measured = (reserve: bigint): UsdcxBurnFeeEstimate => ({
    outcome: 'measured',
    reserve,
    faucetId: NATIVE,
    scope: currentUsdcxFeeScope()
  });

  const openBurn = (step: SendFlowStep, amount = '') => {
    setSendDraft({
      amount,
      recipientAddress: '0xrecip',
      tokenId: NATIVE,
      bridgeNetwork: 'arc-testnet',
      bridgeRoute: 'usdcx'
    });
    mockCardStack = [{ name: step }];
    return renderFlow();
  };

  const typeAmount = (value: string) => {
    act(() => {
      fireEvent.change(screen.getByTestId('sa-input'), { target: { value } });
    });
  };

  beforeEach(() => {
    mockUsdcxTokenId = NATIVE;
    mockBaseFee = 7;
    stringToBigIntMock.mockImplementation((s: string) => BigInt(Math.round(parseFloat(s) * 1_000_000)));
    useAllBalancesMock.mockReturnValue({
      data: [{ tokenId: NATIVE, metadata: { symbol: 'USDCx', decimals: 6 }, balance: 9.909734, fiatPrice: 0 }]
    });
    mockEstimateUsdcxBurnFee.mockReset().mockImplementation(never);
  });

  it('disables Max and Continue and says the fee is being measured before any amount is typed', () => {
    openBurn(SendFlowStep.SelectAmount);

    expect(screen.getByTestId('sa-max-disabled')).toHaveTextContent(/^true$/);
    expect(screen.getByTestId('sa-valid')).toHaveTextContent(/^false$/);
    expect(screen.getByTestId('sa-error')).toHaveTextContent(/^usdcxBurnFeeMeasuring$/);
    expect(mockEstimateUsdcxBurnFee).toHaveBeenCalledTimes(1);
  });

  it('keeps the measuring message and Continue disabled for an amount below the static cap', () => {
    openBurn(SendFlowStep.SelectAmount);

    typeAmount('5');

    expect(screen.getByTestId('sa-error')).toHaveTextContent(/^usdcxBurnFeeMeasuring$/);
    expect(screen.getByTestId('sa-valid')).toHaveTextContent(/^false$/);
  });

  it('keeps Max and Continue disabled with the failure message once the estimate and its retry fail', async () => {
    mockEstimateUsdcxBurnFee.mockResolvedValue({ outcome: 'failed' });
    openBurn(SendFlowStep.SelectAmount);

    await waitFor(() => expect(mockEstimateUsdcxBurnFee).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('sa-error')).toHaveTextContent(/^usdcxBurnFeeUnavailable$/));
    typeAmount('5');

    expect(screen.getByTestId('sa-error')).toHaveTextContent(/^usdcxBurnFeeUnavailable$/);
    expect(screen.getByTestId('sa-max-disabled')).toHaveTextContent(/^true$/);
    expect(screen.getByTestId('sa-valid')).toHaveTextContent(/^false$/);
    expect(mockEstimateUsdcxBurnFee).toHaveBeenCalledTimes(2);
  });

  it('passes only closed failure evidence alongside the unavailable fee warning', async () => {
    const failed: UsdcxBurnFeeEstimate = { outcome: 'failed' };
    mockEstimateUsdcxBurnFee.mockResolvedValue(
      Object.assign(failed, { failure: 'dry_run_failed', message: 'private-account amount=123' })
    );
    openBurn(SendFlowStep.SelectAmount);
    await waitFor(() => expect(screen.getByTestId('sa-error')).toHaveTextContent(/^usdcxBurnFeeUnavailable$/));
    expect(screen.getByTestId('sa-diagnostics')).toHaveTextContent(
      JSON.stringify({ kind: 'burn_fee', burnFeeFailure: 'dry_run_failed' })
    );
    expect(screen.getByTestId('sa-diagnostics')).not.toHaveTextContent('private-account');
  });

  it.each([
    [3.000314, '2.999999', 'false'],
    [3.000315, '3', 'true']
  ])('rechecks Sepolia MAX for a balance of %s after reserving the measured fee', async (balance, amount, valid) => {
    mockSendNetwork = 'testnet';
    mockEstimateUsdcxBurnFee.mockResolvedValue(measured(315n));
    useAllBalancesMock.mockReturnValue({
      data: [{ tokenId: NATIVE, metadata: { symbol: 'USDCx', decimals: 6 }, balance, fiatPrice: 0 }]
    });
    setSendDraft({
      amount: '',
      recipientAddress: '0xrecip',
      tokenId: NATIVE,
      bridgeNetwork: 'sepolia',
      bridgeRoute: 'usdcx'
    });
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    renderFlow();
    await waitFor(() => expect(screen.getByTestId('send-amount-max')).toBeEnabled());
    fireEvent.click(screen.getByTestId('send-amount-max'));
    expect(screen.getByTestId('sa-amount').textContent).toBe(amount);
    expect(screen.getByTestId('sa-valid').textContent).toBe(valid);
  });

  it('caps the amount at the measured reserve once it lands', async () => {
    mockEstimateUsdcxBurnFee.mockResolvedValue(measured(315n));
    openBurn(SendFlowStep.SelectAmount);
    await act(async () => {});

    expect(screen.getByTestId('sa-max-disabled')).toHaveTextContent(/^false$/);
    expect(Number(screen.getByTestId('sa-balance').textContent)).toBeCloseTo(9.909419, 6);
    typeAmount('9.9095');
    expect(screen.getByTestId('sa-error')).toHaveTextContent(/^amountMustBeLessThanBalance$/);
  });

  it('measures once per account and chain, not again for another recipient', async () => {
    mockEstimateUsdcxBurnFee.mockResolvedValue(measured(315n));
    openBurn(SendFlowStep.SelectAmount);
    await act(async () => {});

    mockSelectedContact = { id: '0xother', name: 'Other', isOwned: false, contactType: 'external' };
    act(() => {
      fireEvent.click(screen.getByTestId('ad-select'));
    });
    await act(async () => {});

    expect(screen.getByTestId('sa-recipient')).toHaveTextContent(/^0xother$/);
    expect(mockEstimateUsdcxBurnFee).toHaveBeenCalledTimes(1);
    expect(mockEstimateUsdcxBurnFee).toHaveBeenCalledWith('me-pk', 5042002);
  });

  it('refuses review from the Route step while the fee is measured and for an amount the measured reserve exceeds', async () => {
    let land: (estimate: UsdcxBurnFeeEstimate) => void = () => {};
    mockEstimateUsdcxBurnFee.mockImplementation(
      () =>
        new Promise(resolve => {
          land = resolve;
        })
    );
    // Accepted under the static cap, which the old flow applied while the dry run ran.
    openBurn(SendFlowStep.Route, '9.9095');

    fireEvent.click(screen.getByTestId('route-confirm'));
    expect(navigateMock).not.toHaveBeenCalled();

    await act(async () => land(measured(315n)));
    fireEvent.click(screen.getByTestId('route-confirm'));

    expect(navigateMock).not.toHaveBeenCalled();
    expect(consumeSendDraft()).toBeNull();
  });

  it('compares a typed base unit before handing a native burn from Route to review', async () => {
    const amount = '1.000000000000000001';
    mockBaseFee = 0;
    useAllBalancesMock.mockReturnValue({
      data: [{ tokenId: NATIVE, metadata: { symbol: 'MIDEN', decimals: 18 }, balance: 1, fiatPrice: 0 }]
    });
    mockEstimateUsdcxBurnFee.mockResolvedValue(measured(0n));
    openBurn(SendFlowStep.Route, amount);
    await act(async () => {});

    fireEvent.click(screen.getByTestId('route-confirm'));

    expect(navigateMock).not.toHaveBeenCalled();
    expect(consumeSendDraft()).toBeNull();
  });

  it('hands an amount the measured reserve covers to review', async () => {
    mockEstimateUsdcxBurnFee.mockResolvedValue(measured(315n));
    openBurn(SendFlowStep.Route, '9.9094');
    await act(async () => {});

    fireEvent.click(screen.getByTestId('route-confirm'));

    expect(navigateMock).toHaveBeenCalledWith(expect.stringMatching(/^\/send\/review\?/));
  });

  // A burn that costs nothing is a measurement, so the static cap applies, and it keeps the full balance on a zero fee.
  it('enables Max for the full balance under a measured zero reserve at a zero base fee', async () => {
    mockBaseFee = 0;
    mockEstimateUsdcxBurnFee.mockResolvedValue(measured(0n));
    openBurn(SendFlowStep.SelectAmount);
    await act(async () => {});

    expect(screen.getByTestId('sa-max-disabled')).toHaveTextContent(/^false$/);
    expect(screen.getByTestId('sa-balance')).toHaveTextContent(/^9\.909734$/);
    typeAmount('9.909734');
    expect(screen.getByTestId('sa-error')).toBeEmptyDOMElement();
    expect(screen.getByTestId('sa-valid')).toHaveTextContent(/^true$/);
  });

  it('hands the full balance to review under a measured zero reserve at a zero base fee', async () => {
    mockBaseFee = 0;
    mockEstimateUsdcxBurnFee.mockResolvedValue(measured(0n));
    openBurn(SendFlowStep.Route, '9.909734');
    await act(async () => {});

    fireEvent.click(screen.getByTestId('route-confirm'));

    expect(navigateMock).toHaveBeenCalledWith(expect.stringMatching(/^\/send\/review\?/));
  });
});

it('does not preselect the retired Epoch faucet from a Testnet token-page link', () => {
  mockSendNetwork = 'testnet';
  mockSearch = `?tokenId=${MIDEN_USDC_FAUCET}`;
  useAllBalancesMock.mockReturnValue({
    data: [{ tokenId: MIDEN_USDC_FAUCET, metadata: { symbol: 'USDC', decimals: 6 }, balance: 100 }]
  });
  mockRenderRouteName = SendFlowStep.SelectAmount;
  renderFlow();
  expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
  expect(screen.getByTestId('sa-token-held')).toHaveTextContent('false');
});

describe('Testnet send while no bridge config document has arrived', () => {
  const T1_ROW = { tokenId: 'T1', metadata: { symbol: 'TKN', decimals: 2 }, balance: 42, fiatPrice: 3 };
  const NATIVE_ROW = { tokenId: 'MIDEN-ID', metadata: { symbol: 'MIDEN', decimals: 6 }, balance: 10, fiatPrice: 0 };
  const pickNative = () => {
    mockSelectedToken = { id: 'MIDEN-ID', name: 'MIDEN', decimals: 6, balance: 10, fiatPrice: 0 };
    act(() => {
      fireEvent.click(screen.getByTestId('td-select'));
    });
  };
  const acceptDocument = () =>
    act(() => {
      mockSendConfigLoaded = true;
      publishMockBridgeSnapshot();
    });

  beforeEach(() => {
    mockSendNetwork = 'testnet';
    mockSendConfigLoaded = false;
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
  });

  it('keeps a restored draft whole until the document names its token as the retired faucet', () => {
    setSendDraft({ amount: '7', recipientAddress: '0xrecip', tokenId: MIDEN_USDC_FAUCET });
    useAllBalancesMock.mockReturnValue({
      data: [{ tokenId: MIDEN_USDC_FAUCET, metadata: { symbol: 'TKN', decimals: 2 }, balance: 42, fiatPrice: 3 }]
    });
    renderFlow();
    expect(screen.getByTestId('sa-token')).toHaveTextContent('TKN');
    expect(screen.getByTestId('sa-amount')).toHaveTextContent('7');
    expect(screen.getByTestId('sa-token-held')).toHaveTextContent('true');

    acceptDocument();

    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
    expect(screen.getByTestId('sa-amount')).toBeEmptyDOMElement();
    expect(screen.getByTestId('sa-token-held')).toHaveTextContent('false');
  });

  it('says why a linked token is not applied, and applies it with no notice once the document arrives', () => {
    mockSearch = '?tokenId=T1';
    useAllBalancesMock.mockReturnValue({ data: [T1_ROW] });
    renderFlow();
    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
    expect(screen.getByTestId('sa-token-held')).toHaveTextContent('true');

    acceptDocument();

    expect(screen.getByTestId('sa-token')).toHaveTextContent('TKN');
    expect(screen.getByTestId('sa-token-held')).toHaveTextContent('false');
  });

  it('says why a restored draft cannot continue, keeping its token and amount, until the document arrives', () => {
    isValidMidenAddressMock.mockImplementation((addr: string) => addr === 'mtst1recipient');
    setSendDraft({ amount: '7', recipientAddress: 'mtst1recipient', tokenId: 'T1' });
    useAllBalancesMock.mockReturnValue({ data: [T1_ROW] });
    renderFlow();
    expect(screen.getByTestId('sa-token')).toHaveTextContent('TKN');
    expect(screen.getByTestId('sa-amount')).toHaveTextContent('7');
    expect(screen.getByTestId('sa-token-held')).toHaveTextContent('true');
    act(() => {
      fireEvent.click(screen.getByTestId('sa-confirm'));
    });
    expect(navigateMock).not.toHaveBeenCalled();

    acceptDocument();

    expect(screen.getByTestId('sa-token')).toHaveTextContent('TKN');
    expect(screen.getByTestId('sa-amount')).toHaveTextContent('7');
    expect(screen.getByTestId('sa-token-held')).toHaveTextContent('false');
    act(() => {
      fireEvent.click(screen.getByTestId('sa-confirm'));
    });
    expect(navigateMock).toHaveBeenCalledWith(expect.stringMatching(/^\/send\/review\?/));
  });

  it("leaves a held row to the picker's notice while nothing is linked or chosen", () => {
    useAllBalancesMock.mockReturnValue({ data: [T1_ROW] });
    renderFlow();
    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
    expect(screen.getByTestId('sa-token-held')).toHaveTextContent('false');
  });

  it('shows no held notice for the native token chosen beside a held row', () => {
    useAllBalancesMock.mockReturnValue({ data: [NATIVE_ROW, T1_ROW] });
    renderFlow();
    pickNative();
    expect(screen.getByTestId('sa-token-id')).toHaveTextContent('MIDEN-ID');
    expect(screen.getByTestId('sa-token-held')).toHaveTextContent('false');
  });

  it('drops a held link from the notice once the user picks the native token instead', () => {
    mockSearch = '?tokenId=T1';
    useAllBalancesMock.mockReturnValue({ data: [NATIVE_ROW, T1_ROW] });
    renderFlow();
    expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
    expect(screen.getByTestId('sa-token-held')).toHaveTextContent('true');

    pickNative();

    expect(screen.getByTestId('sa-token-id')).toHaveTextContent('MIDEN-ID');
    expect(screen.getByTestId('sa-token-held')).toHaveTextContent('false');
  });
});

it('uses Epoch for USDCx on Polygon and passes Polygon to the asset picker', () => {
  mockOfferedNetworks = [
    { id: 'sepolia', name: 'Sepolia', chainId: 11155111 },
    { id: 'polygon', name: 'Polygon', chainId: 137 }
  ];
  try {
    mockUsdcxTokenId = 'native-usdcx';
    mockCardStack = [{ name: SendFlowStep.Route }];
    const { rerender } = renderFlow();
    pickEvmRecipient();
    pickToken({ id: 'native-usdcx', name: 'USDCx', decimals: 6, balance: 10, fiatPrice: 1 });
    expect(screen.getByTestId('route-selected')).toHaveTextContent(/^usdcx$/);
    mockCardStack = [{ name: SendFlowStep.SelectRecipient }];
    rerender(<SendFlow isLoading={false} />);
    fireEvent.click(screen.getByTestId('sr-network-polygon'));
    mockCardStack = [{ name: SendFlowStep.Route }];
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('route-selected')).toHaveTextContent(/^epoch$/);
    expect(screen.getByTestId('route-usdcx')).toHaveTextContent(/^false$/);
    expect(screen.getByTestId('td-chain')).toHaveTextContent('137');
    expect(useEpochQuoteMock).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true }));
  } finally {
    mockOfferedNetworks = undefined;
  }
});

it('keeps the asset and its amount when only the bridge config changes', () => {
  const { rerender } = renderFlow();
  pickEvmRecipient();
  const token = { id: 'flaky-read', name: 'TKN', decimals: 2, balance: 100, fiatPrice: 1 };
  pickToken(token);
  mockCardStack = [{ name: SendFlowStep.SelectAmount }];
  rerender(<SendFlow isLoading={false} />);
  fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '2' } });
  // A failed read in a new derivation, with the destination unchanged.
  mockUnsupportedSendTokens.add(token.id);
  mockSendNetwork = 'testnet';
  try {
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token')).not.toHaveTextContent('no-token');
    expect(screen.getByTestId('sa-amount')).toHaveTextContent('2');
  } finally {
    mockSendNetwork = 'devnet';
  }
});

it('returns to Epoch once a failed Epoch read recovers', () => {
  mockCardStack = [{ name: SendFlowStep.Route }];
  const { rerender } = renderFlow();
  pickEvmRecipient('sepolia');
  pickToken({ id: 'T1', name: 'TKN', decimals: 2, balance: 100, fiatPrice: 1 });
  expect(screen.getByTestId('route-selected')).toHaveTextContent(/^epoch$/);
  try {
    // The Epoch read fails in a new derivation: the route moves to AggLayer.
    mockTokenRoutes = { epoch: false, agglayer: true };
    mockSendNetwork = 'testnet';
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('route-selected')).toHaveTextContent(/^agglayer$/);
    // The read recovers: the automatic move is undone.
    mockTokenRoutes = { epoch: true, agglayer: true };
    mockSendNetwork = 'devnet';
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('route-selected')).toHaveTextContent(/^epoch$/);
  } finally {
    mockSendNetwork = 'devnet';
  }
});

it('keeps a confirmed AggLayer route after the Epoch read recovers', () => {
  const { rerender } = renderFlow();
  pickEvmRecipient('sepolia');
  pickToken({ id: 'T1', name: 'TKN', decimals: 2, balance: 100, fiatPrice: 1 });
  mockCardStack = [{ name: SendFlowStep.SelectAmount }];
  rerender(<SendFlow isLoading={false} />);
  fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '2' } });
  mockCardStack = [{ name: SendFlowStep.Route }];
  try {
    mockTokenRoutes = { epoch: false, agglayer: true };
    mockSendNetwork = 'testnet';
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('route-selected')).toHaveTextContent(/^agglayer$/);
    // The user confirms the AggLayer route: it is now theirs.
    fireEvent.click(screen.getByTestId('route-confirm'));
    mockTokenRoutes = { epoch: true, agglayer: true };
    mockSendNetwork = 'devnet';
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('route-selected')).toHaveTextContent(/^agglayer$/);
  } finally {
    mockSendNetwork = 'devnet';
  }
});

it('keeps the asset and its amount when the destination drops out of the offered networks and returns', () => {
  mockOfferedNetworks = [{ id: 'sepolia', name: 'Sepolia', chainId: 11155111 }];
  try {
    const { rerender } = renderFlow();
    pickEvmRecipient('sepolia');
    const token = { id: 'flaky-read', name: 'TKN', decimals: 2, balance: 100, fiatPrice: 1 };
    pickToken(token);
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    rerender(<SendFlow isLoading={false} />);
    fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '2' } });
    // Every read fails: the chain is not offered for a moment.
    mockOfferedNetworks = [];
    rerender(<SendFlow isLoading={false} />);
    // Another token recovers: the same chain is offered again, while this token's own read still fails.
    mockUnsupportedSendTokens.add(token.id);
    mockOfferedNetworks = [{ id: 'sepolia', name: 'Sepolia', chainId: 11155111 }];
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('sa-token')).not.toHaveTextContent('no-token');
    expect(screen.getByTestId('sa-amount')).toHaveTextContent('2');
  } finally {
    mockOfferedNetworks = undefined;
  }
});

it('clears an unsupported asset and its amount after the destination changes', () => {
  const { rerender } = renderFlow();
  const unsupported = { id: 'unlisted-usdt', name: 'USDT', decimals: 6, balance: 10, fiatPrice: 1 };
  pickToken(unsupported);
  mockCardStack = [{ name: SendFlowStep.SelectAmount }];
  rerender(<SendFlow isLoading={false} />);
  fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '2' } });
  mockUnsupportedSendTokens.add(unsupported.id);
  pickEvmRecipient('sepolia');
  expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
  expect(screen.getByTestId('sa-amount')).toBeEmptyDOMElement();
});

// ---------------------------------------------------------------------------
// NEAR Intents: a Solana, Bitcoin or NEAR recipient, and the NEAR Intents route.
// ---------------------------------------------------------------------------
describe('NEAR Intents send wiring', () => {
  const typeRecipient = (value: string) => {
    act(() => {
      fireEvent.change(screen.getByTestId('sr-input'), { target: { value } });
    });
  };

  const pickContact = (id: string, network?: 'sepolia') => {
    mockSelectedContact = { id, name: 'R', isOwned: false, contactType: 'external', network };
    act(() => {
      fireEvent.click(screen.getByTestId('ad-select'));
    });
  };

  it('refuses a Solana address while NEAR Intents does not serve Solana', () => {
    renderFlow();
    typeRecipient(MOCK_SOLANA_ADDRESS);

    expect(screen.getByTestId('sr-error')).toHaveTextContent('recipientNetworkUnsupported');
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('false');
    expect(screen.getByTestId('sr-network')).toHaveTextContent(/^$/);
  });

  it('selects the one Solana network for a Solana address and offers no "Add to contacts"', () => {
    mockNearIntentsNetworks = [SOLANA_NETWORK];
    renderFlow();
    typeRecipient(` ${MOCK_SOLANA_ADDRESS}`);

    expect(screen.getByTestId('sr-error')).toHaveTextContent(/^$/);
    expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
    expect(screen.getByTestId('sr-network')).toHaveTextContent(/^solana$/);
    expect(screen.getByTestId('sr-canadd')).toHaveTextContent('false');
    expect(screen.getByTestId('sr-networks')).toHaveTextContent('solana');
  });

  it('starts with a Solana recipient and network handed over by a link', () => {
    mockNearIntentsNetworks = [SOLANA_NETWORK];
    mockSearch = `?to=${MOCK_SOLANA_ADDRESS}&network=solana`;
    renderFlow();

    expect(screen.getByTestId('sr-address')).toHaveTextContent(MOCK_SOLANA_ADDRESS);
    expect(screen.getByTestId('sr-network')).toHaveTextContent(/^solana$/);
  });

  it('takes a Solana send through the NEAR Intents route only and hands it to review', () => {
    mockNearIntentsNetworks = [SOLANA_NETWORK];
    mockCardStack = [{ name: SendFlowStep.SelectAmount }];
    const { rerender } = renderFlow();
    pickContact(MOCK_SOLANA_ADDRESS);
    act(() => {
      fireEvent.click(screen.getByTestId('td-select'));
    });
    act(() => {
      fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '5' } });
    });
    expect(screen.getByTestId('sa-network')).toHaveTextContent(/^solana$/);

    act(() => {
      fireEvent.click(screen.getByTestId('sa-confirm'));
    });
    expect(navigateToMock).toHaveBeenCalledWith(SendFlowStep.Route);

    mockCardStack = [{ name: SendFlowStep.Route }];
    rerender(<SendFlow isLoading={false} />);
    expect(screen.getByTestId('route-selected')).toHaveTextContent(/^near-intents$/);
    expect(screen.getByTestId('route-bridges')).toHaveTextContent(/^false$/);
    expect(screen.getByTestId('route-near-intents')).toHaveTextContent(`sol:${MOCK_SOLANA_ADDRESS}:5`);
    expect(screen.getByTestId('route-near-intents-quote')).toHaveTextContent(/^(loading|unsupported)$/);
    expect(useEpochQuoteMock).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));

    act(() => {
      fireEvent.click(screen.getByTestId('route-confirm'));
    });
    const [target] = navigateMock.mock.calls[navigateMock.mock.calls.length - 1];
    const params = new URLSearchParams(String(target).split('?')[1]);
    expect(params.get('network')).toBe('solana');
    expect(params.get('route')).toBe('near-intents');
    expect(params.get('to')).toBe(MOCK_SOLANA_ADDRESS);
  });

  it('goes back to the default route when a Solana recipient changes to an EVM one', () => {
    mockNearIntentsNetworks = [SOLANA_NETWORK];
    mockCardStack = [{ name: SendFlowStep.Route }];
    renderFlow();
    pickContact(MOCK_SOLANA_ADDRESS);
    expect(screen.getByTestId('route-selected')).toHaveTextContent(/^near-intents$/);

    pickContact('0xrecip', 'sepolia');
    expect(screen.getByTestId('route-selected')).toHaveTextContent(/^epoch$/);
    expect(screen.getByTestId('route-bridges')).toHaveTextContent(/^true$/);
    expect(screen.getByTestId('route-near-intents')).toHaveTextContent(/^$/);
  });

  it.each([
    { reason: 'below minimum', amount: '2.83', feeIssue: undefined },
    { reason: 'higher reserve', amount: '3', feeIssue: 'insufficientFeeAsset' },
    { reason: 'fee estimate failed', amount: '3', feeIssue: 'usdcxBurnFeeUnavailable' }
  ])(
    'lets $amount reach Route before applying Circle checks on shared Sepolia ($reason)',
    async ({ amount, feeIssue }) => {
      mockSendNetwork = 'testnet';
      mockUsdcxTokenId = 'MIDEN-ID';
      mockBaseFee = 7;
      mockOfferedNetworks = [{ id: 'sepolia', name: 'Sepolia', chainId: 11155111, nearIntentsChainId: 'eth' }];
      mockEstimateUsdcxBurnFee.mockResolvedValue(
        feeIssue === 'usdcxBurnFeeUnavailable'
          ? { outcome: 'failed' }
          : {
              outcome: 'measured',
              reserve: 315n,
              faucetId: mockUsdcxTokenId,
              scope: currentUsdcxFeeScope()
            }
      );
      stringToBigIntMock.mockImplementation(value => BigInt(Math.round(Number(value) * 1_000_000)));
      const quote = jest.mocked(useNearIntentsSendQuote);
      const original = quote.getMockImplementation()!;
      quote.mockImplementation(({ enabled }) => ({ status: enabled ? 'ready' : 'idle' }));
      try {
        const { rerender } = renderFlow();
        const recipient = '0x' + '1'.repeat(40);
        pickContact(recipient, 'sepolia');
        expect(screen.getByTestId('sr-valid')).toHaveTextContent('true');
        fireEvent.click(screen.getByTestId('sr-confirm'));
        expect(navigateToMock).toHaveBeenCalledWith(SendFlowStep.SelectAmount);
        mockCardStack = [{ name: SendFlowStep.SelectAmount }];
        rerender(<SendFlow isLoading={false} />);
        mockSelectedToken = {
          id: mockUsdcxTokenId,
          name: 'USDCx',
          decimals: 6,
          scaleIsKnown: true,
          // The generic 210-unit reserve leaves exactly 3. Circle's 315-unit estimate leaves less.
          balance: 3.00021,
          fiatPrice: 1
        };
        fireEvent.click(screen.getByTestId('td-select'));
        fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '3.000001' } });
        expect(screen.getByTestId('sa-error')).toHaveTextContent('amountMustBeLessThanBalance');
        fireEvent.click(screen.getByTestId('send-amount-max'));
        expect(screen.getByTestId('sa-amount')).toHaveTextContent(/^3$/);
        if (amount === '2.83') fireEvent.change(screen.getByTestId('sa-input'), { target: { value: amount } });
        expect(screen.getByTestId('sa-error')).toBeEmptyDOMElement();
        expect(screen.getByTestId('sa-scale-known')).toHaveTextContent('true');
        expect(screen.getByTestId('sa-valid')).toHaveTextContent('true');
        expect(mockEstimateUsdcxBurnFee).not.toHaveBeenCalled();
        fireEvent.click(screen.getByTestId('sa-confirm'));
        expect(navigateToMock).toHaveBeenCalledWith(SendFlowStep.Route);

        mockCardStack = [{ name: SendFlowStep.Route }];
        rerender(<SendFlow isLoading={false} />);
        expect(screen.getByTestId('route-selected')).toHaveTextContent(/^usdcx$/);
        expect(screen.getByTestId('route-near-intents')).toHaveTextContent(
          'eth:' + recipient + ':' + (amount === '3' ? '3000000' : '2830000')
        );
        await waitFor(() => expect(screen.getByTestId('route-usdcx-fee-error').textContent).toBe(feeIssue ?? ''));
        expect(screen.getByTestId('route-blocked')).toHaveTextContent('true');
        fireEvent.click(screen.getByTestId('route-confirm'));
        expect(navigateMock).not.toHaveBeenCalled();
        expect(goBackMock).not.toHaveBeenCalled();
        fireEvent.click(screen.getByTestId('route-pick-near-intents'));
        expect(screen.getByTestId('route-usdcx-payout')).toBeEmptyDOMElement();
        expect(screen.getByTestId('route-blocked')).toHaveTextContent('false');
        fireEvent.click(screen.getByTestId('route-select-usdcx'));
        fireEvent.click(screen.getByTestId('route-confirm'));
        expect(navigateMock).not.toHaveBeenCalled();
        fireEvent.click(screen.getByTestId('route-pick-near-intents'));
        fireEvent.click(screen.getByTestId('route-confirm'));
        expect(navigateMock).toHaveBeenCalledWith(expect.stringContaining('route=near-intents'));
      } finally {
        mockOfferedNetworks = undefined;
        quote.mockImplementation(original);
      }
    }
  );

  it('keeps non-bridge tokens eligible, preselectable and non-cleared on dual-route NEAR EVM networks while rejecting bridge-only bypasses', () => {
    mockUnsupportedSendTokens.add('T1');
    mockSearch = '?tokenId=T1';
    useAllBalancesMock.mockReturnValue({
      data: [{ tokenId: 'T1', metadata: { symbol: 'TKN', decimals: 2 }, balance: 42, fiatPrice: 1 }]
    });
    mockOfferedNetworks = [{ id: 'sepolia', name: 'Sepolia', chainId: 11155111, nearIntentsChainId: 'eth' }];
    try {
      mockCardStack = [{ name: SendFlowStep.SelectAmount }];
      const { rerender } = renderFlow();
      pickContact('0xrecip', 'sepolia');
      expect(screen.getByTestId('sa-token')).toHaveTextContent('TKN');
      expect(screen.getByTestId('td-chain')).toHaveTextContent('11155111');

      act(() => {
        fireEvent.change(screen.getByTestId('sa-input'), { target: { value: '5' } });
      });
      mockCardStack = [{ name: SendFlowStep.Route }];
      rerender(<SendFlow isLoading={false} />);
      act(() => {
        fireEvent.click(screen.getByTestId('route-pick-near-intents'));
      });
      expect(screen.getByTestId('route-selected')).toHaveTextContent(/^near-intents$/);

      const callsBefore = navigateMock.mock.calls.length;
      // Dropping nearIntentsChainId while bridgeRoute is still 'near-intents' clears token on rerender and blocks review.
      mockOfferedNetworks = [{ id: 'sepolia', name: 'Sepolia', chainId: 11155111 }];
      rerender(<SendFlow isLoading={false} />);
      act(() => {
        fireEvent.click(screen.getByTestId('route-confirm'));
      });
      expect(navigateMock.mock.calls.length).toBe(callsBefore);

      mockCardStack = [{ name: SendFlowStep.SelectAmount }];
      rerender(<SendFlow isLoading={false} />);
      expect(screen.getByTestId('sa-token')).toHaveTextContent('no-token');
    } finally {
      mockOfferedNetworks = undefined;
    }
  });
});
