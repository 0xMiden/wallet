import React from 'react';

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { formatUnits, parseUnits } from 'viem';

import { deriveBridgeRoutes } from 'lib/bridge/catalog';
import { assetKey } from 'lib/bridge/core/assets';
import { bindTransferQuote, type QuoteRequest, type TransferQuote } from 'lib/bridge/core/quote';
import type { BridgeReviewContext } from 'lib/bridge/core/review';
import type { BridgeRoute } from 'lib/bridge/core/routes';
import { accounts, native, now, referenceSnapshot } from 'lib/bridge/testing/fixtures';
import { submitReviewedBridge } from 'lib/bridge/wallet-submit';
import { quoteBridgeTransfer } from 'lib/bridge/wallet-transport';
import {
  cancelLockWithdrawal,
  finishLockWithdrawal,
  retryLockedDeposit,
  startLockWithdrawal
} from 'lib/epoch/bridge-in-recovery';
import { switchWebWalletChain } from 'lib/epoch/client';
import { EpochReviewChangedError } from 'lib/epoch/review-error';
import { tagBalanceSnapshot } from 'lib/miden/balance-snapshot';
import type { TokenBalanceData } from 'lib/miden/front/balance';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { WalletStatus } from 'lib/shared/types';
import { initiateUsdcxBurn, readUsdcxMinimumBurn } from 'lib/usdcx/burn';
import type { BurnFeeReserve } from 'lib/usdcx/use-burn-fee-reserve';
import { createLocationState, HistoryAction, Provider as LocationProvider } from 'lib/woozie';
import { WalletType } from 'screens/onboarding/types';

import { CommandDraftProvider, useCommandDrafts } from '../command-drafts';
import { CommandWorkbench } from '../CommandWorkbench';
import { CommandBridge } from './CommandBridge';
import { selectCommandBridgeRoute } from './testing/select-route';
import { useCommandBridge } from './useCommandBridge';

jest.mock('framer-motion', () => ({
  ...jest.requireActual<typeof import('framer-motion')>('framer-motion'),
  useReducedMotion: () => true
}));

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
let mockSnapshot: BridgeConfigSnapshot;
let mockLocked = false;
let mockIsMobile = false;
let mockRpc = 'https://wallet-rpc.example/private';
let mockAddress = accounts.evmAddress;
let mockFee: BurnFeeReserve;
let mockNativeCorroborated = true;
let mockNativeScaleKnown = true;
let mockNativeFaucetId = native.faucetId;
jest.mock('lib/platform', () => ({
  ...jest.requireActual<typeof import('lib/platform')>('lib/platform'),
  isMobile: () => mockIsMobile
}));
jest.mock('lib/bridge/operation', () => ({
  ...jest.requireActual('lib/bridge/operation'),
  findAdmittedBridgeOperation: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('lib/token-list/useTokenLogoUri', () => ({ useTokenLogoUri: () => undefined }));
jest.mock('lib/usdcx/burn', () => ({ readUsdcxMinimumBurn: jest.fn(), initiateUsdcxBurn: jest.fn() }));
jest.mock('lib/miden/activity', () => ({
  requestSWTransactionProcessing: jest.fn(),
  startBackgroundTransactionProcessing: jest.fn()
}));
jest.mock('lib/usdcx/use-burn-fee-reserve', () => ({ useBurnFeeReserve: () => mockFee }));
jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual('lib/miden-chain/native-asset'),
  cacheScope: () => 'rpc-a|testnet',
  getNativeAssetIdSync: () => mockNativeFaucetId,
  getVerificationBaseFeeSync: () => 10,
  getNativeAssetMetadataSync: () => ({ symbol: 'USDCx', decimals: 6, scaleIsUnknown: false }),
  getSdkSyncedNativeAssetIdSync: () =>
    mockNativeCorroborated ? jest.requireActual('lib/bridge/testing/fixtures').native.faucetId : null
}));
jest.mock('lib/miden/metadata/resolve', () => ({
  resolveDisplayMetadata: () => ({
    symbol: mockNativeScaleKnown ? 'USDCx' : 'Unknown',
    name: mockNativeScaleKnown ? 'USDCx' : 'Unknown',
    decimals: 6,
    scaleIsUnknown: !mockNativeScaleKnown
  })
}));
const mockBalances: Record<string, TokenBalanceData[]> = {};
const mockState = {
  unlockId: 'session-one',
  status: WalletStatus.Ready,
  currentAccount: { publicKey: accounts.midenAccount, type: WalletType.OffChain },
  balances: mockBalances,
  balancesLoading: {},
  balanceReadFailed: {},
  tokenPricesStatus: 'ready',
  tokenPrices: {}
};
jest.mock('@reown/appkit/react', () => ({
  useAppKitNetwork: () => ({ chainId: 11155111 }),
  useDisconnect: () => ({ disconnect: jest.fn() })
}));
const mockBackFallback = jest.fn();
jest.mock('app/hooks/useBackWithFallback', () => ({ useBackWithFallback: () => mockBackFallback }));
jest.mock('app/hooks/useNativeFeeFaucetId', () => ({ __esModule: true, default: () => null }));
const mockRetryBalanceRead = jest.fn(() => Promise.resolve());
let mockBalanceReadInFlight = false;
let mockBalanceReadLoading = false;
let mockBalanceReadFailed = false;
let mockBalanceRefreshFailed = false;
jest.mock('lib/miden/front', () => ({
  useMidenContext: () => ({ locked: mockLocked, signTransaction: jest.fn() }),
  useAllBalances: () => ({
    mutate: mockRetryBalanceRead,
    balanceReadInFlight: mockBalanceReadInFlight,
    isLoading: mockBalanceReadLoading,
    readFailed: mockBalanceReadFailed,
    balanceRefreshFailed: mockBalanceRefreshFailed
  }),
  useAllTokensBaseMetadata: () => ({})
}));
jest.mock('lib/miden/front/guardian-sync', () => ({ zustandProvider: {} }));
jest.mock('lib/remote-config/use-feature-availability', () => ({ useBridgeConfigSnapshot: () => mockSnapshot }));
jest.mock('lib/remote-config/runtime', () => ({ getBridgeConfigSnapshot: () => mockSnapshot }));
jest.mock('lib/bridge/wallet-transport', () => ({ quoteBridgeTransfer: jest.fn() }));
jest.mock('lib/bridge/wallet-submit', () => ({
  ...jest.requireActual('lib/bridge/wallet-submit'),
  submitReviewedBridge: jest.fn()
}));
jest.mock('lib/epoch/bridge-in-recovery', () => ({
  cancelLockWithdrawal: jest.fn(),
  finishLockWithdrawal: jest.fn(),
  retryLockedDeposit: jest.fn(),
  startLockWithdrawal: jest.fn()
}));
jest.mock('lib/epoch/client', () => ({
  buildEpochWalletClient: jest.fn(),
  getEvmConnection: jest.fn(),
  switchWebWalletChain: jest.fn()
}));
jest.mock('lib/walletconnect/native', () => ({ ensureNativeSessionChain: jest.fn() }));
jest.mock('lib/walletconnect/useEvmWalletConnection', () => ({
  useEvmWalletConnection: () => ({
    address: mockAddress,
    connected: true,
    nativeReown: {},
    useNativeReownWallet: false
  })
}));
jest.mock('lib/store', () => ({
  useWalletStore: Object.assign((select: (state: typeof mockState) => unknown) => select(mockState), {
    getState: () => mockState
  })
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getEffectiveNetworkName: jest.fn(() => 'testnet'),
  getEffectiveRpcUrl: () => mockRpc
}));

const scope = { accountId: accounts.midenAccount, network: 'testnet', rpcUrl: 'https://wallet-rpc.example/private' };
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <CommandDraftProvider scope={{ ...scope, accountId: mockState.currentAccount.publicKey, rpcUrl: mockRpc }}>
    {children}
  </CommandDraftProvider>
);
const useConsumer = () => ({ bridge: useCommandBridge(), drafts: useCommandDrafts() });
function quote(request: QuoteRequest, received = '1'): TransferQuote {
  if (
    request.route.provider === 'xreserve' &&
    request.route.mode === 'receive' &&
    request.route.source.network === 'sepolia'
  )
    return bindTransferQuote(request, {
      kind: 'cctp',
      received,
      fee: '0.01',
      authorization: { signedQuote: '0x1234', feeTotalAmount: 10000n },
      validity: { kind: 'time', expiresAt: now + 60000 }
    });
  return bindTransferQuote(request, {
    kind:
      request.route.provider === 'epoch'
        ? 'epoch'
        : request.route.provider === 'xreserve'
          ? request.route.mode === 'send'
            ? 'withdrawal'
            : 'arc-deposit'
          : 'agglayer',
    received,
    validity: { kind: 'time', expiresAt: now + 60000 }
  });
}
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(submitReviewedBridge).mockReset();
  jest.mocked(readUsdcxMinimumBurn).mockResolvedValue(1_000_000n);
  delete mockBalances[accounts.midenAccount];
  jest.spyOn(Date, 'now').mockReturnValue(now);
  mockSnapshot = referenceSnapshot('testnet');
  mockLocked = false;
  mockIsMobile = false;
  mockRpc = scope.rpcUrl;
  jest.mocked(getEffectiveNetworkName).mockReturnValue(MIDEN_NETWORK_NAME.TESTNET);
  mockState.currentAccount.publicKey = accounts.midenAccount;
  mockState.currentAccount.type = WalletType.OffChain;
  mockState.status = WalletStatus.Ready;
  mockState.unlockId = 'session-one';
  mockAddress = accounts.evmAddress;
  mockFee = {
    status: 'measured',
    reserve: 300n,
    faucetId: native.faucetId,
    scope: '0eab4363008ac48565a556005f9429c4a85838ec79dc00c463d15dcbb4c14c5c'
  };
  mockNativeCorroborated = true;
  mockNativeScaleKnown = true;
  mockNativeFaucetId = native.faucetId;
  mockBalanceReadInFlight = false;
  mockBalanceReadLoading = false;
  mockBalanceReadFailed = false;
  mockBalanceRefreshFailed = false;
  jest.mocked(quoteBridgeTransfer).mockImplementation(async request => quote(request));
});
afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

it('disables both selectors and review when the current catalog offers no route', () => {
  mockSnapshot = { ...mockSnapshot, config: null, derived: null, status: 'loading' };
  render(<CommandBridge />, { wrapper });
  expect(screen.getByTestId('command-bridge-source-network')).toBeDisabled();
  expect(screen.getByTestId('command-bridge-source-token')).toBeDisabled();
  expect(screen.getByTestId('command-bridge-destination-token')).toBeDisabled();
  const form = screen.getByTestId('command-bridge').querySelector('form');
  if (!form) throw new Error('Missing Command Bridge form');
  expect(within(form).queryByText('commandBridgeEnvironment')).toBeNull();
  expect(within(form).queryByText('commandBridgeChangeNetwork')).toBeNull();
  expect(screen.getByRole('button', { name: 'reviewDetails' })).toBeDisabled();
  expect(screen.getByText('commandBridgeNoRoutes')).toBeVisible();
  expect(quoteBridgeTransfer).not.toHaveBeenCalled();
  expect(submitReviewedBridge).not.toHaveBeenCalled();
});

it('the real Bridge consumer stores exact unsigned direction, amount and external account in the shared Command draft', () => {
  const { result } = renderHook(useConsumer, { wrapper });
  act(() => {
    result.current.bridge.setDirection('out');
    result.current.bridge.setAmount('1.000001');
    result.current.bridge.setExternalAccountId('0x2222222222222222222222222222222222222222');
  });
  expect(result.current.drafts.readDraft('bridge')).toEqual(
    expect.objectContaining({
      direction: 'out',
      amount: '1.000001',
      externalAccountId: '0x2222222222222222222222222222222222222222'
    })
  );
  expect(result.current.bridge.amount).toBe('1.000001');
});

it('retains literal source input on a compatible provider change but discards the actual reviewed consent', async () => {
  const { result } = renderHook(useConsumer, { wrapper });
  const agglayer = result.current.bridge.routes.find(
    item => item.provider === 'agglayer' && item.source.symbol === 'USDC'
  );
  const epoch = result.current.bridge.routes.find(item => item.provider === 'epoch' && item.source.symbol === 'USDC');
  if (!agglayer || !epoch) throw new Error('Missing compatible real catalog sources');
  act(() => result.current.bridge.selectRoute(agglayer.id));
  act(() => result.current.bridge.setAmount('1.00000000'));
  // No ceiling is needed to isolate provider selection; current cap guard remains real.
  mockSnapshot.config!.limits = undefined;
  act(() => result.current.bridge.setAmount('1.00000000'));
  await waitFor(() => expect(result.current.bridge.canReview).toBe(true));
  act(() => result.current.bridge.reviewTransfer());
  expect(result.current.bridge.review?.amount).toBe('1.00000000');
  act(() => result.current.bridge.selectRoute(epoch.id));
  expect(result.current.bridge.amount).toBe('1.00000000');
  expect(result.current.bridge.review).toBeUndefined();
  expect(result.current.bridge.quote).toBeNull();
  expect(result.current.bridge.blocked).toBe(true);
});

it('source asset changes clear input while withdrawal destination browsing never switches the EVM source', () => {
  const { result } = renderHook(useConsumer, { wrapper });
  act(() => result.current.bridge.setDirection('out'));
  const routes = result.current.bridge.routes;
  const usdc = routes.find(item => item.provider === 'agglayer' && item.source.symbol === 'USDC');
  const eth = routes.find(item => item.provider === 'agglayer' && item.source.symbol === 'ETH');
  if (!usdc || !eth) throw new Error('Missing real native source choices');
  act(() => result.current.bridge.selectRoute(usdc.id));
  act(() => result.current.bridge.setAmount('1.00000000'));
  act(() => result.current.bridge.selectRoute(eth.id));
  expect(result.current.bridge.amount).toBe('');
  expect(switchWebWalletChain).not.toHaveBeenCalled();
});

it('a late quote cannot replace the current amount or grant its review', async () => {
  const pending: Array<{ request: QuoteRequest; resolve: (quote: TransferQuote) => void }> = [];
  jest
    .mocked(quoteBridgeTransfer)
    .mockImplementation(request => new Promise(resolve => pending.push({ request, resolve })));
  const { result } = renderHook(useConsumer, { wrapper });
  act(() => result.current.bridge.setDirection('out'));
  const route = result.current.bridge.routes.find(item => item.provider === 'agglayer');
  if (!route) throw new Error('Missing real source');
  act(() => result.current.bridge.selectRoute(route.id));
  act(() => result.current.bridge.setExternalAccountId(accounts.evmAddress));
  act(() => result.current.bridge.setAmount('1'));
  act(() => result.current.bridge.setAmount('2'));
  expect(pending).toHaveLength(2);
  const [first, second] = pending;
  if (!first || !second) throw new Error('Missing actual pending quote requests');
  await act(async () => second.resolve(quote(second.request, '2')));
  expect(result.current.bridge.quote?.received).toBe('2');
  await act(async () => first.resolve(quote(first.request, '1')));
  expect(result.current.bridge.amount).toBe('2');
  expect(result.current.bridge.quote?.received).toBe('2');
  expect(result.current.bridge.review).toBeUndefined();
});

it.each(['account', 'rpc', 'lock'])('scope %s clears unsigned selections and rejects retained stale setters', kind => {
  const { result, rerender } = renderHook(useConsumer, { wrapper });
  const staleSetter = result.current.bridge.setAmount;
  act(() => result.current.bridge.setAmount('1.00000000'));
  if (kind === 'account') mockState.currentAccount.publicKey = '0x287149ae66116cf114eebd60bb7381';
  if (kind === 'rpc') mockRpc = 'https://changed-rpc.example';
  if (kind === 'lock') mockLocked = true;
  rerender();
  expect(result.current.bridge.amount).toBe('');
  act(() => staleSetter('99'));
  expect(result.current.bridge.amount).toBe('');
  expect(result.current.drafts.readDraft('bridge')).toBeUndefined();
});

it('A to B to A never revives a retained setter from the original account scope', () => {
  const { result, rerender } = renderHook(useConsumer, { wrapper });
  const staleSetter = result.current.bridge.setAmount;
  act(() => result.current.bridge.setAmount('1.00000000'));
  mockState.currentAccount.publicKey = '0x287149ae66116cf114eebd60bb7381';
  rerender();
  mockState.currentAccount.publicKey = accounts.midenAccount;
  rerender();
  act(() => staleSetter('99'));
  expect(result.current.bridge.amount).toBe('');
  expect(result.current.drafts.readDraft('bridge')).toBeUndefined();
  act(() => result.current.bridge.setAmount('2.00000000'));
  expect(result.current.bridge.amount).toBe('2.00000000');
});

it('a retained setter after minimize/unmount cannot overwrite the reopened consumer shared draft', () => {
  let setter: (value: string) => void = () => undefined;
  let readDraft: ReturnType<typeof useCommandDrafts>['readDraft'] | undefined;
  function Consumer() {
    const bridge = useCommandBridge();
    setter = bridge.setAmount;
    readDraft = useCommandDrafts().readDraft;
    return <span data-testid="amount">{bridge.amount}</span>;
  }
  const view = (show: boolean) => <CommandDraftProvider scope={scope}>{show && <Consumer />}</CommandDraftProvider>;
  const { rerender } = render(view(true));
  act(() => setter('1.00000000'));
  const staleSetter = setter;
  rerender(view(false));
  rerender(view(true));
  act(() => staleSetter('99'));
  expect(screen.getByTestId('amount')).toHaveTextContent('1.00000000');
  expect(readDraft?.('bridge')?.amount).toBe('1.00000000');
  act(() => setter('2.00000000'));
  expect(screen.getByTestId('amount')).toHaveTextContent('2.00000000');
  expect(readDraft?.('bridge')?.amount).toBe('2.00000000');
});

it('minimize/reopen restores only unsigned literals, never quote/review/signature or submit permission', async () => {
  function Consumer() {
    const bridge = useCommandBridge();
    return (
      <>
        <span data-testid="amount">{bridge.amount}</span>
        <span data-testid="review">{String(Boolean(bridge.review))}</span>
        <button
          onClick={() => {
            bridge.setDirection('out');
            bridge.setAmount('1.000001');
            bridge.setExternalAccountId(accounts.evmAddress);
          }}
        >
          edit
        </button>
      </>
    );
  }
  const view = (show: boolean) => <CommandDraftProvider scope={scope}>{show && <Consumer />}</CommandDraftProvider>;
  const { rerender } = render(view(true));
  act(() => screen.getByText('edit').click());
  expect(screen.getByTestId('amount')).toHaveTextContent('1.000001');
  rerender(view(false));
  rerender(view(true));
  expect(screen.getByTestId('amount')).toHaveTextContent('1.000001');
  expect(screen.getByTestId('review')).toHaveTextContent('false');
  await waitFor(() => expect(quoteBridgeTransfer).toHaveBeenCalled());
  rerender(
    <CommandDraftProvider key="reload" scope={scope}>
      <Consumer />
    </CommandDraftProvider>
  );
  expect(screen.getByTestId('amount')).toBeEmptyDOMElement();
  expect(screen.getByTestId('review')).toHaveTextContent('false');
});

function composeCircle() {
  const consumer = renderHook(useConsumer, { wrapper });
  act(() => consumer.result.current.bridge.setDirection('out'));
  const route = consumer.result.current.bridge.routes.find(item => item.provider === 'xreserve');
  if (!route) throw new Error('Missing available actual Circle catalog route');
  act(() => consumer.result.current.bridge.selectRoute(route.id));
  act(() => {
    consumer.result.current.bridge.setAmount('6');
    consumer.result.current.bridge.setExternalAccountId(accounts.evmAddress);
  });
  expect(consumer.result.current.bridge.route?.provider).toBe('xreserve');
  return consumer;
}

it('captures only the measured displayed native cap in Circle review, never in its unsigned draft', async () => {
  const { result } = composeCircle();
  await waitFor(() => expect(result.current.bridge.canReview).toBe(true));
  act(() => result.current.bridge.reviewTransfer());
  expect(result.current.bridge.review?.networkFeeBudget).toEqual({
    faucetId: native.faucetId,
    maxAmount: '300',
    scope: mockFee.scope
  });
  expect(result.current.drafts.readDraft('bridge')).not.toHaveProperty('networkFeeBudget');
});

it.each(['pending', 'failed', 'wrong faucet', 'wrong source', 'unknown scale', 'uncorroborated native'])(
  'cannot review Circle from a %s native fee measurement',
  async kind => {
    if (kind === 'pending') mockFee = { status: 'pending' };
    if (kind === 'failed') mockFee = { status: 'failed' };
    if (kind === 'wrong faucet') mockFee.faucetId = 'other';
    if (kind === 'wrong source') mockFee.scope = 'b'.repeat(64);
    if (kind === 'unknown scale') mockNativeScaleKnown = false;
    if (kind === 'uncorroborated native') mockNativeCorroborated = false;
    const { result } = composeCircle();
    await waitFor(() => expect(result.current.bridge.quote).not.toBeNull());
    expect(result.current.bridge.canReview).toBe(false);
    act(() => result.current.bridge.reviewTransfer());
    expect(result.current.bridge.review).toBeUndefined();
  }
);

it('invalidates actual Circle review on a changed displayed native cap, not same-cap transport churn', async () => {
  const { result, rerender } = composeCircle();
  await waitFor(() => expect(result.current.bridge.canReview).toBe(true));
  act(() => result.current.bridge.reviewTransfer());
  const original = result.current.bridge.review;
  expect(original).toBeDefined();
  mockFee = { ...mockFee };
  rerender();
  expect(result.current.bridge.review).toBe(original);
  mockFee = { ...mockFee, reserve: 301n };
  rerender();
  expect(result.current.bridge.review).toBeUndefined();
});

it('opens the wallet recovery list from Bridge entry without starting a recovery or a transfer', () => {
  const previousUrl = window.location.href;
  const previousState: unknown = window.history.state;
  window.history.replaceState(null, '', '#/bridge/deposit');
  try {
    render(
      <CommandDraftProvider scope={scope}>
        <CommandWorkbench route={{ kind: 'flow', action: 'bridge' }} container={null}>
          <CommandBridge />
        </CommandWorkbench>
      </CommandDraftProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'recoverLockedFunds' }));
    expect(createLocationState()).toMatchObject({
      pathname: '/settings/recover-funds',
      search: '',
      trigger: HistoryAction.Push
    });
    expect(screen.queryByRole('button', { name: 'confirm' })).not.toBeInTheDocument();
    expect(quoteBridgeTransfer).not.toHaveBeenCalled();
    expect(submitReviewedBridge).not.toHaveBeenCalled();
    expect(startLockWithdrawal).not.toHaveBeenCalled();
    expect(finishLockWithdrawal).not.toHaveBeenCalled();
    expect(cancelLockWithdrawal).not.toHaveBeenCalled();
    expect(retryLockedDeposit).not.toHaveBeenCalled();
  } finally {
    window.history.replaceState(previousState, '', previousUrl);
  }
});

it('shows the exact reviewed native maximum in the actual Command Bridge workbench disclosure', async () => {
  render(
    <CommandDraftProvider scope={scope}>
      <CommandWorkbench route={{ kind: 'flow', action: 'bridge' }} container={null}>
        <CommandBridge />
      </CommandWorkbench>
    </CommandDraftProvider>
  );
  fireEvent.click(screen.getByRole('radio', { name: 'commandBridgeOut' }));
  const route = deriveBridgeRoutes(mockSnapshot).find(item => item.provider === 'xreserve' && item.mode === 'send');
  if (!route) throw new Error('Missing native Circle fixture');
  selectCommandBridgeRoute(route);
  fireEvent.change(screen.getByRole('textbox', { name: 'amount' }), { target: { value: '6' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'commandBridgeExternalAccount' }), {
    target: { value: accounts.evmAddress }
  });
  fireEvent.click(screen.getByText('commandDetails'));
  const details = screen.getByTestId('command-details');
  await waitFor(() => expect(within(details).getByText('6 USDCx', { exact: true })).toBeVisible());
  expect(within(details).getByText('amount', { exact: true })).toBeVisible();
  expect(within(details).queryByText('commandBridgeSourceTotal')).toBeNull();
  expect(within(details).getByText('networkFeeMax')).toBeVisible();
  expect(within(details).getByText('0.0003 USDCx')).toBeVisible();

  fireEvent.click(screen.getByRole('radio', { name: 'bridgeInTitle' }));
  const incoming = deriveBridgeRoutes(mockSnapshot).find(
    item => item.provider === 'xreserve' && item.mode === 'receive' && item.source.network === 'sepolia'
  );
  if (!incoming) throw new Error('Missing actual CCTP source fixture');
  selectCommandBridgeRoute(incoming);
  fireEvent.change(screen.getByRole('textbox', { name: 'amount' }), { target: { value: '1' } });
  await waitFor(() => expect(within(details).getByText('1.01 USDC', { exact: true })).toBeVisible());
  expect(within(details).getByText('commandBridgeSourceTotal')).toBeVisible();
  expect(within(details).queryByText('networkFeeMax')).toBeNull();

  fireEvent.click(screen.getByRole('radio', { name: 'commandBridgeOut' }));
  selectCommandBridgeRoute(route);
  fireEvent.change(screen.getByRole('textbox', { name: 'amount' }), { target: { value: '6' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'commandBridgeExternalAccount' }), {
    target: { value: accounts.evmAddress }
  });
  await waitFor(() => expect(screen.getByRole('button', { name: 'reviewDetails' })).toBeEnabled());
  const form = screen.getByRole('textbox', { name: 'amount' }).closest('form');
  if (!form) throw new Error('Missing real Command Bridge form');
  fireEvent.submit(form);
  expect(screen.getByRole('button', { name: 'confirm' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'recoverLockedFunds' })).not.toBeInTheDocument();
  expect(screen.getByText('networkFeeMax')).toBeVisible();
  expect(screen.getByText('0.0003 USDCx')).toBeVisible();
});

function removeCircleWithdrawals() {
  if (!mockSnapshot.config) throw new Error('Missing current configuration');
  for (const chain of Object.values(mockSnapshot.config.supportedEvmChains)) {
    if (chain.bridges.usdcx) chain.bridges.usdcx.withdrawalEnabled = false;
  }
}

it('clears source input before quoting a different fallback when the selected provider disappears', async () => {
  const { result, rerender } = composeCircle();
  await waitFor(() => expect(result.current.bridge.quote).not.toBeNull());
  expect(result.current.bridge.amount).toBe('6');
  jest.mocked(quoteBridgeTransfer).mockClear();
  removeCircleWithdrawals();
  rerender();
  expect(result.current.bridge.route?.provider).not.toBe('xreserve');
  expect(result.current.bridge.amount).toBe('');
  expect(result.current.bridge.quote).toBeNull();
  expect(result.current.bridge.review).toBeUndefined();
  expect(result.current.drafts.readDraft('bridge')?.amount ?? '').toBe('');
  expect(jest.mocked(quoteBridgeTransfer).mock.calls.filter(([request]) => request.amount === '6')).toHaveLength(0);
});

it('does not resurrect a minimized amount under a different source when its saved route disappears', async () => {
  let consumer: ReturnType<typeof useConsumer> | undefined;
  function Consumer() {
    consumer = useConsumer();
    return <span data-testid="source-amount">{consumer.bridge.amount}</span>;
  }
  function current() {
    if (!consumer) throw new Error('Missing actual draft consumer');
    return consumer;
  }
  const view = (shown: boolean) => <CommandDraftProvider scope={scope}>{shown && <Consumer />}</CommandDraftProvider>;
  const { rerender } = render(view(true));
  act(() => current().bridge.setDirection('out'));
  const route = current().bridge.routes.find(item => item.provider === 'xreserve');
  if (!route) throw new Error('Missing real Circle source');
  act(() => current().bridge.selectRoute(route.id));
  act(() => {
    current().bridge.setAmount('6');
    current().bridge.setExternalAccountId(accounts.evmAddress);
  });
  await waitFor(() => expect(current().bridge.quote).not.toBeNull());
  expect(current().drafts.readDraft('bridge')?.route).toBe(route.id);
  rerender(view(false));
  removeCircleWithdrawals();
  jest.mocked(quoteBridgeTransfer).mockClear();
  rerender(view(true));
  expect(current().bridge.route?.provider).not.toBe('xreserve');
  expect(screen.getByTestId('source-amount')).toBeEmptyDOMElement();
  expect(current().drafts.readDraft('bridge')?.amount ?? '').toBe('');
  expect(current().drafts.readDraft('bridge')?.route).not.toBe(route.id);
  expect(jest.mocked(quoteBridgeTransfer).mock.calls.filter(([request]) => request.amount === '6')).toHaveLength(0);
});

it('same-scope batched route selection and literal input never reattach the previous rendered route', () => {
  const { result } = renderHook(useConsumer, { wrapper });
  act(() => result.current.bridge.setDirection('out'));
  const previous = result.current.bridge.route;
  const next = result.current.bridge.routes.find(item => item.source.symbol === 'ETH' && item.id !== previous?.id);
  if (!previous || !next) throw new Error('Missing different actual source choices');
  const currentScopeSetter = result.current.bridge.setAmount;
  act(() => {
    result.current.bridge.selectRoute(next.id);
    currentScopeSetter('2.000000');
  });
  expect(result.current.bridge.route?.id).toBe(next.id);
  expect(result.current.bridge.amount).toBe('2.000000');
  expect(result.current.drafts.readDraft('bridge')).toMatchObject({ route: next.id, amount: '2.000000' });
});

it('same-named assets on another source network clear input and never silently switch the wallet', () => {
  const { result } = renderHook(useConsumer, { wrapper });
  const first = result.current.bridge.routes.find(
    item => item.source.symbol === 'USDC' && item.source.network === 'sepolia'
  );
  const other = result.current.bridge.routes.find(
    item => item.source.symbol === 'USDC' && item.source.network !== 'sepolia'
  );
  if (!first || !other) throw new Error('Missing supported different source networks');
  act(() => result.current.bridge.selectRoute(first.id));
  act(() => result.current.bridge.setAmount('1.000000'));
  expect(result.current.bridge.amount).toBe('1.000000');
  act(() => result.current.bridge.selectRoute(other.id));
  expect(result.current.bridge.route?.id).toBe(other.id);
  expect(result.current.bridge.amount).toBe('');
  expect(result.current.bridge.canReview).toBe(false);
  expect(switchWebWalletChain).not.toHaveBeenCalled();
});

it('keeps the admitted review as readonly original facts when a later measurement or catalog changes', async () => {
  // UI outcome boundary only; actual queue/CAS and source execution are covered by the native-owner suites.
  jest.mocked(submitReviewedBridge).mockImplementation(async (_review, deps) => {
    deps.onOperation('original-row');
    return { kind: 'started', operationId: 'original-row' };
  });
  const { result, rerender } = composeCircle();
  await waitFor(() => expect(result.current.bridge.canReview).toBe(true));
  act(() => result.current.bridge.reviewTransfer());
  const original = result.current.bridge.review;
  await act(async () => result.current.bridge.submit());
  expect(result.current.bridge.operationId).toBe('original-row');
  mockFee = { ...mockFee, reserve: 301n };
  rerender();
  removeCircleWithdrawals();
  rerender();
  expect(result.current.bridge.review).toBe(original);
  expect(result.current.bridge.review?.networkFeeBudget?.maxAmount).toBe('300');
  expect(result.current.bridge.operationId).toBe('original-row');
  expect(result.current.bridge.canReview).toBe(false);
  expect(result.current.drafts.readDraft('bridge')).toBeUndefined();
  await act(async () => result.current.bridge.submit());
  expect(submitReviewedBridge).toHaveBeenCalledTimes(1);
});

it.each(['rpc', 'network'])(
  'the actual live getter refuses an authoritative %s change before any React rerender',
  async changed => {
    const observed: { before?: BridgeReviewContext; returned?: BridgeReviewContext; error?: unknown } = {};
    jest.mocked(submitReviewedBridge).mockImplementation(async (_review, deps) => {
      observed.before = deps.getContext();
      if (changed === 'rpc') mockRpc = 'https://changed-source-rpc.example';
      else jest.mocked(getEffectiveNetworkName).mockReturnValue(MIDEN_NETWORK_NAME.MAINNET);
      try {
        observed.returned = deps.getContext();
      } catch (error) {
        observed.error = error;
      }
      return { kind: 'rejected' };
    });
    const { result } = renderHook(useConsumer, { wrapper });
    act(() => result.current.bridge.setDirection('out'));
    const route = result.current.bridge.routes.find(item => item.provider === 'agglayer');
    if (!route) throw new Error('Missing supported non-Circle native source');
    act(() => result.current.bridge.selectRoute(route.id));
    act(() => {
      result.current.bridge.setAmount('1');
      result.current.bridge.setExternalAccountId(accounts.evmAddress);
    });
    await waitFor(() => expect(result.current.bridge.canReview).toBe(true));
    act(() => result.current.bridge.reviewTransfer());
    await act(async () => result.current.bridge.submit());
    expect(submitReviewedBridge).toHaveBeenCalledTimes(1);
    expect(observed.before).toMatchObject({ amount: '1', accounts, route: { id: route.id } });
    expect(observed.returned).toBeUndefined();
    expect(observed.error).toBeInstanceOf(EpochReviewChangedError);
  }
);

it.each(['amount', 'review', 'submit'])(
  'a retained pre-admission %s callback cannot edit or resubmit the original admitted review',
  async callback => {
    // This observes UI entry guards, not mocked execution authority; real queue/CAS controls stay in owner suites.
    let originalDriveContext: (() => BridgeReviewContext) | undefined;
    jest.mocked(submitReviewedBridge).mockImplementation(async (_review, deps) => {
      originalDriveContext = deps.getContext;
      deps.onOperation('original-row');
      return { kind: 'started', operationId: 'original-row' };
    });
    const { result } = composeCircle();
    await waitFor(() => expect(result.current.bridge.canReview).toBe(true));
    const retainedReview = result.current.bridge.reviewTransfer;
    act(() => retainedReview());
    const original = result.current.bridge.review;
    expect(original).toBeDefined();
    const retainedAmount = result.current.bridge.setAmount;
    const retainedSubmit = result.current.bridge.submit;
    await act(async () => retainedSubmit());
    expect(result.current.bridge.operationId).toBe('original-row');
    expect(originalDriveContext?.()).toMatchObject({ amount: '6', accounts: original?.accounts });
    await act(async () => {
      if (callback === 'amount') retainedAmount('99');
      else if (callback === 'review') retainedReview();
      else await retainedSubmit();
    });
    expect(result.current.bridge.review).toBe(original);
    expect(result.current.bridge.amount).toBe('6');
    expect(result.current.bridge.operationId).toBe('original-row');
    expect(result.current.drafts.readDraft('bridge')).toBeUndefined();
    expect(result.current.bridge.canReview).toBe(false);
    expect(submitReviewedBridge).toHaveBeenCalledTimes(1);
    expect(originalDriveContext?.()).toMatchObject({ amount: '6', accounts: original?.accounts });
  }
);

it('revokes authority but retains original admitted facts after a rejected public outcome', async () => {
  // UI outcome characterization; the original DB/source owners determine what actually happened.
  let originalDriveContext: (() => BridgeReviewContext) | undefined;
  jest.mocked(submitReviewedBridge).mockImplementation(async (_review, deps) => {
    originalDriveContext = deps.getContext;
    deps.onOperation('original-row');
    return { kind: 'rejected', operationId: 'original-row' };
  });
  const { result, rerender } = composeCircle();
  await waitFor(() => expect(result.current.bridge.canReview).toBe(true));
  act(() => result.current.bridge.reviewTransfer());
  const original = result.current.bridge.review;
  await act(async () => result.current.bridge.submit());
  expect(result.current.bridge.operationId).toBe('original-row');
  expect(result.current.bridge.error).toBe(true);
  expect(result.current.bridge.isSubmitting).toBe(false);
  expect(result.current.bridge.canReview).toBe(false);
  expect(result.current.drafts.readDraft('bridge')).toBeUndefined();
  expect(originalDriveContext).toBeDefined();
  expect(() => originalDriveContext?.()).toThrow(EpochReviewChangedError);
  expect(result.current.bridge.review?.amount).toBe('6');
  expect(result.current.bridge.review?.networkFeeBudget?.maxAmount).toBe('300');
  expect(result.current.bridge.review).toBe(original);
  mockFee = { ...mockFee, reserve: 301n };
  removeCircleWithdrawals();
  rerender();
  expect(result.current.bridge.review).toBe(original);
  expect(result.current.bridge.review?.networkFeeBudget?.maxAmount).toBe('300');
  await act(async () => result.current.bridge.submit());
  expect(submitReviewedBridge).toHaveBeenCalledTimes(1);
});

it('still clears review and authority for a rejection without an admitted row', async () => {
  let originalDriveContext: (() => BridgeReviewContext) | undefined;
  jest.mocked(submitReviewedBridge).mockImplementation(async (_review, deps) => {
    originalDriveContext = deps.getContext;
    return { kind: 'rejected' };
  });
  const { result } = composeCircle();
  await waitFor(() => expect(result.current.bridge.canReview).toBe(true));
  act(() => result.current.bridge.reviewTransfer());
  await act(async () => result.current.bridge.submit());
  expect(result.current.bridge.operationId).toBeUndefined();
  expect(result.current.bridge.review).toBeUndefined();
  expect(result.current.bridge.error).toBe(true);
  expect(result.current.drafts.readDraft('bridge')?.amount).toBe('6');
  expect(() => originalDriveContext?.()).toThrow(EpochReviewChangedError);
  await act(async () => result.current.bridge.submit());
  expect(submitReviewedBridge).toHaveBeenCalledTimes(1);
});

it('keeps the rejected admitted workbench readonly with original disclosure and original-row status', async () => {
  jest.mocked(submitReviewedBridge).mockImplementation(async (_review, deps) => {
    deps.onOperation('original-row');
    return { kind: 'rejected', operationId: 'original-row' };
  });
  const view = () => (
    <CommandDraftProvider scope={scope}>
      <CommandWorkbench route={{ kind: 'flow', action: 'bridge' }} container={null}>
        <CommandBridge />
      </CommandWorkbench>
    </CommandDraftProvider>
  );
  const { rerender } = render(view());
  fireEvent.click(screen.getByRole('radio', { name: 'commandBridgeOut' }));
  const route = deriveBridgeRoutes(mockSnapshot).find(item => item.provider === 'xreserve' && item.mode === 'send');
  if (!route) throw new Error('Missing enabled Circle source');
  selectCommandBridgeRoute(route);
  fireEvent.change(screen.getByRole('textbox', { name: 'amount' }), { target: { value: '6' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'commandBridgeExternalAccount' }), {
    target: { value: accounts.evmAddress }
  });
  fireEvent.click(screen.getByText('commandDetails'));
  await waitFor(() => expect(screen.getByRole('button', { name: 'reviewDetails' })).toBeEnabled());
  const form = screen.getByRole('textbox', { name: 'amount' }).closest('form');
  if (!form) throw new Error('Missing original Command form');
  fireEvent.submit(form);
  expect(screen.getByRole('button', { name: 'confirm' })).toBeEnabled();
  await act(async () => {
    fireEvent.submit(form);
  });
  expect(screen.getByRole('button', { name: 'commandBridgeViewStatus' })).toHaveAttribute('type', 'button');
  // The error line opens its height when it arrives, so it is visible once that has settled.
  await waitFor(() => expect(screen.getByText('bridgeReviewChanged')).toBeVisible());
  expect(screen.getByText('commandBridgeAdmitted')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'recoverLockedFunds' })).not.toBeInTheDocument();
  expect(screen.queryByRole('textbox', { name: 'amount' })).toBeNull();
  mockFee = { ...mockFee, reserve: 301n };
  removeCircleWithdrawals();
  rerender(view());
  expect(screen.getByText('0.0003 USDCx')).toBeVisible();
  expect(screen.queryByText('0.000301 USDCx')).toBeNull();
  expect(screen.queryByRole('button', { name: 'confirm' })).toBeNull();
  fireEvent.submit(form);
  expect(submitReviewedBridge).toHaveBeenCalledTimes(1);
});

it('auto-advances once to review when seeded with an AI autoReview bridge draft, and stays on form after back', async () => {
  const { CommandFlowBackProvider, FlowPresentationProvider } = jest.requireActual<
    typeof import('components/flow/FlowPresentation')
  >('components/flow/FlowPresentation');
  const route = deriveBridgeRoutes(mockSnapshot).find(item => item.provider === 'xreserve' && item.mode === 'send');
  if (!route) throw new Error('Missing enabled Circle source');
  jest.mocked(quoteBridgeTransfer).mockImplementation(async req => quote(req, '5.9'));
  function SeedAndBridge() {
    const drafts = useCommandDrafts();
    const [seeded, setSeeded] = React.useState(false);
    if (!seeded) {
      return (
        <button
          type="button"
          onClick={() => {
            drafts.writeDraft('bridge', {
              direction: 'out',
              route: route!.id,
              amount: '6',
              externalAccountId: accounts.evmAddress,
              autoReview: true
            });
            setSeeded(true);
          }}
        >
          Seed
        </button>
      );
    }
    return <CommandBridge />;
  }
  render(
    <CommandDraftProvider scope={scope}>
      <FlowPresentationProvider value="command">
        <CommandFlowBackProvider>
          <CommandWorkbench route={{ kind: 'flow', action: 'bridge' }} container={null}>
            <SeedAndBridge />
          </CommandWorkbench>
        </CommandFlowBackProvider>
      </FlowPresentationProvider>
    </CommandDraftProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'Seed' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'confirm' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'back' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'reviewDetails' })).toBeEnabled());
});

function receiveRoute(provider: BridgeRoute['provider'], symbol: string): BridgeRoute {
  const route = deriveBridgeRoutes(mockSnapshot).find(
    item => item.mode === 'receive' && item.provider === provider && item.source.symbol === symbol
  );
  if (!route) throw new Error(`Missing ${provider} ${symbol} receive fixture`);
  return route;
}

it('a route row appears only when two providers serve the pair', () => {
  const view = render(<CommandBridge />, { wrapper });
  selectCommandBridgeRoute(receiveRoute('agglayer', 'USDC'));
  expect(screen.getByTestId('command-bridge-via')).toHaveTextContent('commandBridgeVia');
  expect(screen.queryByRole('radiogroup', { name: 'route' })).toBeNull();
  view.unmount();

  mockSnapshot = referenceSnapshot('mainnet');
  render(<CommandBridge />, { wrapper });
  selectCommandBridgeRoute(receiveRoute('agglayer', 'ETH'));
  const group = screen.getByRole('radiogroup', { name: 'route' });
  expect(
    within(group)
      .getAllByRole('radio')
      .map(item => item.dataset.testid)
  ).toEqual(['command-bridge-route-epoch', 'command-bridge-route-agglayer']);
  expect(screen.getByTestId('command-bridge-route-agglayer')).toHaveAttribute('aria-checked', 'true');
  expect(screen.queryByTestId('command-bridge-via')).toBeNull();
  // #2439: each card says how long its route takes and what it costs, where the wallet knows.
  expect(screen.getByTestId('command-bridge-route-agglayer')).toHaveTextContent('commandBridgeRouteTypicalTime');
  expect(screen.getByTestId('command-bridge-route-agglayer')).toHaveTextContent('commandBridgeRouteNoFee');
  expect(screen.getByTestId('command-bridge-route-epoch')).not.toHaveTextContent('commandBridgeRouteTypicalTime');
  fireEvent.click(screen.getByTestId('command-bridge-route-epoch'));
  expect(screen.getByTestId('command-bridge-route-epoch')).toHaveAttribute('aria-checked', 'true');
  expect(screen.getByText('commandBridgeEpochReceiveUnavailable')).toBeVisible();
});

it('an xReserve send card and the sheet label the Circle fee the same: USDC, not USDCx (#2439)', async () => {
  mockSnapshot = referenceSnapshot('mainnet');
  jest.mocked(getEffectiveNetworkName).mockReturnValue(MIDEN_NETWORK_NAME.MAINNET);
  // The xReserve route's Miden source is the native asset; point it at the Epoch send's USDCx faucet so the pair renders two cards.
  const epochSend = deriveBridgeRoutes(mockSnapshot).find(
    item =>
      item.provider === 'epoch' &&
      item.mode === 'send' &&
      item.destination.network === 'ethereum' &&
      item.destination.symbol === 'USDC'
  );
  if (epochSend?.source.kind !== 'miden') throw new Error('Missing mainnet Epoch Ethereum USDC send fixture');
  mockNativeFaucetId = epochSend.source.faucetId;
  jest.mocked(quoteBridgeTransfer).mockImplementation(async request =>
    bindTransferQuote(request, {
      kind: 'withdrawal',
      received: '5.9836',
      fee: '0.0164',
      validity: { kind: 'time', expiresAt: now + 60000 }
    })
  );
  const route = deriveBridgeRoutes(mockSnapshot).find(
    item => item.provider === 'xreserve' && item.mode === 'send' && item.destination.network === 'ethereum'
  );
  if (!route) throw new Error('Missing mainnet xReserve Ethereum send fixture');
  render(
    <CommandDraftProvider scope={scope}>
      <CommandWorkbench route={{ kind: 'flow', action: 'bridge' }} container={null}>
        <CommandBridge />
      </CommandWorkbench>
    </CommandDraftProvider>
  );
  fireEvent.click(screen.getByRole('radio', { name: 'commandBridgeOut' }));
  selectCommandBridgeRoute(route);
  fireEvent.change(screen.getByRole('textbox', { name: 'amount' }), { target: { value: '6' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'commandBridgeExternalAccount' }), {
    target: { value: accounts.evmAddress }
  });
  const xreserveCard = screen.getByTestId('command-bridge-route-xreserve');
  await waitFor(() => expect(xreserveCard).toHaveTextContent('usdcxCircleFee'));
  expect(xreserveCard).toHaveTextContent('USDC');
  expect(xreserveCard).not.toHaveTextContent('USDCx');
  expect(screen.getByTestId('command-bridge-route-epoch')).not.toHaveTextContent('usdcxCircleFee');

  fireEvent.click(screen.getByText('commandDetails'));
  const details = screen.getByTestId('command-details');
  await waitFor(() => expect(within(details).getByText('usdcxCircleFee')).toBeVisible());
  expect(within(details).getByText('0.0164 USDC', { exact: true })).toBeVisible();
});

function pickNetwork(side: 'source' | 'destination', network: string) {
  const testId = `command-bridge-${side}-network`;
  fireEvent.click(screen.getByTestId(testId));
  fireEvent.click(within(screen.getByTestId(`${testId}-menu`)).getByTestId(`bridge-option-${network}`));
}

it('changing the To network of a send keeps the Miden From token and the typed amount', () => {
  mockSnapshot = referenceSnapshot('mainnet');
  render(<CommandBridge />, { wrapper });
  fireEvent.click(screen.getByRole('radio', { name: 'commandBridgeOut' }));
  // ETH, not Base's first token (USDCx): losing the Miden asset would show.
  const route = deriveBridgeRoutes(mockSnapshot).find(
    item => item.mode === 'send' && item.provider === 'agglayer' && item.source.symbol === 'ETH'
  );
  if (!route) throw new Error('Missing mainnet ETH send fixture');
  selectCommandBridgeRoute(route);
  fireEvent.change(screen.getByRole('textbox', { name: 'amount' }), { target: { value: '1.5' } });
  pickNetwork('destination', 'base');
  expect(screen.getByTestId('command-bridge-destination-network')).toHaveTextContent('Base');
  expect(screen.getByTestId('command-bridge-source-token')).toHaveTextContent('ETH');
  expect(screen.getByRole('textbox', { name: 'amount' })).toHaveValue('1.5');
});

it('changing the From network of a receive clears the typed amount', () => {
  mockSnapshot = referenceSnapshot('mainnet');
  render(<CommandBridge />, { wrapper });
  selectCommandBridgeRoute(receiveRoute('agglayer', 'ETH'));
  fireEvent.change(screen.getByRole('textbox', { name: 'amount' }), { target: { value: '1.5' } });
  expect(screen.getByRole('textbox', { name: 'amount' })).toHaveValue('1.5');
  pickNetwork('source', 'base');
  expect(screen.getByTestId('command-bridge-source-network')).toHaveTextContent('Base');
  expect(screen.getByRole('textbox', { name: 'amount' })).toHaveValue('');
});

it('same-symbol tokens carry a detail line', () => {
  render(<CommandBridge />, { wrapper });
  const agglayer = receiveRoute('agglayer', 'USDC');
  const epoch = receiveRoute('epoch', 'USDC');
  selectCommandBridgeRoute(agglayer);
  fireEvent.click(screen.getByTestId('command-bridge-destination-token'));
  const menu = screen.getByTestId('command-bridge-destination-token-menu');
  const option = (route: BridgeRoute) => within(menu).getByTestId(`bridge-option-${assetKey(route.destination)}`);
  expect(option(agglayer)).toHaveTextContent('commandBridgeProvider_agglayer · 0xb41ae…');
  expect(option(epoch)).toHaveTextContent('commandBridgeProvider_epoch · 0x5b043…');
  expect(option(receiveRoute('epoch', 'DAI')).textContent).toBe('DAI');
});

it('an assistant-prefilled route is shown by the pills', () => {
  const route = receiveRoute('agglayer', 'USDC');
  function SeedThenBridge() {
    const drafts = useCommandDrafts();
    const [seeded, setSeeded] = React.useState(false);
    if (seeded) return <CommandBridge />;
    return (
      <button
        type="button"
        onClick={() => {
          drafts.writeDraft('bridge', { direction: 'in', route: route.id, amount: '', externalAccountId: '' });
          setSeeded(true);
        }}
      >
        Seed
      </button>
    );
  }
  render(<SeedThenBridge />, { wrapper });
  fireEvent.click(screen.getByRole('button', { name: 'Seed' }));
  expect(screen.getByTestId('command-bridge-source-network')).toHaveTextContent('Sepolia');
  expect(screen.getByTestId('command-bridge-source-token')).toHaveTextContent('USDC');
  expect(screen.getByTestId('command-bridge-destination-network')).toHaveTextContent('miden');
  expect(screen.getByTestId('command-bridge-destination-token')).toHaveTextContent('USDC');
  fireEvent.click(screen.getByTestId('command-bridge-destination-token'));
  const menu = screen.getByTestId('command-bridge-destination-token-menu');
  expect(within(menu).getByTestId(`bridge-option-${assetKey(route.destination)}`)).toHaveAttribute(
    'aria-checked',
    'true'
  );
  expect(
    within(menu).getByTestId(`bridge-option-${assetKey(receiveRoute('epoch', 'USDC').destination)}`)
  ).toHaveAttribute('aria-checked', 'false');
});

it('Escape in a token menu leaves the Command workbench open', async () => {
  const { CommandFlowBackProvider, FlowPresentationProvider } = jest.requireActual<
    typeof import('components/flow/FlowPresentation')
  >('components/flow/FlowPresentation');
  const previousUrl = window.location.href;
  const previousState: unknown = window.history.state;
  window.history.replaceState(null, '', '#/bridge/deposit');
  try {
    render(
      <CommandDraftProvider scope={scope}>
        <FlowPresentationProvider value="command">
          <CommandFlowBackProvider>
            <CommandWorkbench route={{ kind: 'flow', action: 'bridge' }} container={null}>
              <CommandBridge />
            </CommandWorkbench>
          </CommandFlowBackProvider>
        </FlowPresentationProvider>
      </CommandDraftProvider>
    );
    selectCommandBridgeRoute(receiveRoute('agglayer', 'USDC'));
    fireEvent.click(screen.getByTestId('command-bridge-source-token'));
    const search = screen.getByTestId('command-bridge-source-token-search');
    await waitFor(() => expect(search).toHaveFocus());
    fireEvent.keyDown(search, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('command-bridge-source-token-menu')).toBeNull());
    expect(createLocationState().pathname).toBe('/bridge/deposit');
    expect(screen.getByTestId('command-bridge')).toBeVisible();
  } finally {
    window.history.replaceState(previousState, '', previousUrl);
  }
});

describe('Command Bridge native Circle withdrawals to Sepolia', () => {
  function balance(units: string, capturedAt = now) {
    const rows: TokenBalanceData[] = [
      {
        tokenId: native.faucetId,
        tokenSlug: 'usdcx',
        metadata: { symbol: 'USDCx', name: 'USDCx', decimals: 6 },
        balance: Number(units) / 1e6,
        balanceBaseUnits: units,
        fiatPrice: 1,
        change24h: 0
      }
    ];
    tagBalanceSnapshot(
      rows,
      { ...scope, effectiveNetwork: scope.network, accountNonce: '3', capturedAt },
      accounts.midenAccount
    );
    mockBalances[accounts.midenAccount] = rows;
  }

  function circleRoute(network: string) {
    const route = deriveBridgeRoutes(mockSnapshot).find(
      item => item.provider === 'xreserve' && item.mode === 'send' && item.destination.network === network
    );
    if (!route) throw new Error('Missing Circle withdrawal fixture');
    return route;
  }

  function payout(request: QuoteRequest) {
    return bindTransferQuote(request, {
      kind: 'withdrawal',
      fee: '0.500001',
      received: formatUnits(parseUnits(request.amount, 6) - 500001n, 6),
      validity: { kind: 'time', expiresAt: now + 60000 }
    });
  }

  beforeEach(() => {
    // The initial tab is inbound. Its optional USD cap has no bearing on the outbound vault read.
    mockSnapshot.config!.limits = undefined;
    jest
      .mocked(submitReviewedBridge)
      .mockImplementation(
        jest.requireActual<typeof import('lib/bridge/wallet-submit')>('lib/bridge/wallet-submit').submitReviewedBridge
      );
    balance('9000300');
    jest.mocked(quoteBridgeTransfer).mockImplementation(async request => payout(request));
  });

  async function enter(amount = '3') {
    const consumer = renderHook(useCommandBridge, { wrapper });
    await act(async () => {
      consumer.result.current.setDirection('out');
      consumer.result.current.selectRoute(circleRoute('sepolia').id);
      consumer.result.current.setExternalAccountId(accounts.evmAddress);
      consumer.result.current.setAmount(amount);
    });
    expect(consumer.result.current.route?.id).toBe(circleRoute('sepolia').id);
    return consumer;
  }

  it('rejects an over-precise amount even if the caller bypasses the disabled controls', async () => {
    const { result } = await enter('2.9999999');
    expect(quoteBridgeTransfer).not.toHaveBeenCalled();
    expect(result.current.canReview).toBe(false);
    act(() => result.current.reviewTransfer());
    await act(async () => result.current.submit());
    expect(submitReviewedBridge).not.toHaveBeenCalled();
  });

  it('uses the higher faucet floor, while a different Circle destination keeps its own policy', async () => {
    jest.mocked(readUsdcxMinimumBurn).mockResolvedValue(4_000_000n);
    const { result } = await enter();
    expect(result.current.canReview).toBe(false);
    await act(async () => result.current.setAmount('4'));
    expect(result.current.canReview).toBe(true);
    act(() => result.current.reviewTransfer());
    await act(async () => {
      result.current.selectRoute(circleRoute('arc-testnet').id);
      result.current.setAmount('1');
    });
    expect(result.current.review).toBeUndefined();
    expect(result.current.canReview).toBe(true);
    await act(async () => result.current.selectRoute(circleRoute('sepolia').id));
    expect(result.current.canReview).toBe(false);
  });

  it.each([
    [undefined, 'unknown'],
    ['3000000', 'insufficient'],
    ['3000299', 'insufficient']
  ])('blocks review with %s balance units', async (units, funding) => {
    if (units === undefined) delete mockBalances[accounts.midenAccount];
    else balance(units);
    const { result } = await enter();
    expect(result.current.funding).toBe(funding);
    expect(result.current.canReview).toBe(false);
    act(() => result.current.reviewTransfer());
    expect(result.current.review).toBeUndefined();
  });

  function expireQuoteWithFreshBalance() {
    // Both the quote and the original balance snapshot expire at the same instant.
    jest.mocked(Date.now).mockReturnValue(now + 60_000);
    balance('9000300', now + 60_000);
  }

  it.each(['deadline', 'balance'])('checks %s again on confirmation without waiting for a rerender', async reason => {
    const { result } = await enter();
    expect(result.current.canReview).toBe(true);
    act(() => result.current.reviewTransfer());
    if (reason === 'deadline') expireQuoteWithFreshBalance();
    else balance('3000000');
    jest.mocked(submitReviewedBridge).mockResolvedValue({ kind: 'rejected' });
    await act(async () => result.current.submit());
    expect(submitReviewedBridge).not.toHaveBeenCalled();
    expect(result.current.review).toBeUndefined();
  });

  it('rejects provider-only quote validity and ignores a late quote after switching away and back', async () => {
    let finish: () => void = () => {};
    jest.mocked(quoteBridgeTransfer).mockImplementationOnce(
      request =>
        new Promise(resolve => {
          finish = () => resolve(payout(request));
        })
    );
    const { result } = await enter();
    await act(async () => result.current.selectRoute(circleRoute('arc-testnet').id));
    jest.mocked(quoteBridgeTransfer).mockImplementationOnce(async request => ({
      ...payout(request),
      validity: { kind: 'provider' }
    }));
    await act(async () => result.current.selectRoute(circleRoute('sepolia').id));
    await act(async () => finish());
    expect(result.current.canReview).toBe(false);
    expect(result.current.quote).toBeNull();
    expect(result.current.quoteFailure?.translationKey).toBe('usdcxPayoutQuoteUnavailable');
  });

  it('discards the prior quote and approval after unlocking the same ready account again', async () => {
    const { result, rerender } = await enter();
    const previousQuote = result.current.quote;
    act(() => result.current.reviewTransfer());
    expect(result.current.review).toBeDefined();
    const staleSubmit = result.current.submit;
    mockState.unlockId = 'session-two';
    await act(async () => rerender());
    expect(result.current.review).toBeUndefined();
    expect(result.current.quote).not.toBe(previousQuote);
    expect(quoteBridgeTransfer).toHaveBeenCalledTimes(2);
    await act(async () => staleSubmit());
    expect(submitReviewedBridge).not.toHaveBeenCalled();
    expect(result.current.canReview).toBe(true);
  });

  it('refuses to review a prior unlock’s quote even before a rerender', async () => {
    const { result } = await enter();
    expect(result.current.canReview).toBe(true);
    mockState.unlockId = 'session-two';
    act(() => result.current.reviewTransfer());
    expect(result.current.review).toBeUndefined();
  });

  it('keeps networkFeeBudget and quote stable when rerendered with a fresh equivalent fee reserve', async () => {
    const { result, rerender } = await enter();
    const initialBudget = result.current.networkFeeBudget;
    const initialQuote = result.current.quote;
    expect(initialBudget).toBeDefined();
    expect(initialQuote).not.toBeNull();
    expect(quoteBridgeTransfer).toHaveBeenCalledTimes(1);
    mockFee = { ...mockFee };
    await act(async () => rerender());
    expect(result.current.networkFeeBudget).toBe(initialBudget);
    expect(result.current.quote).toBe(initialQuote);
    expect(quoteBridgeTransfer).toHaveBeenCalledTimes(1);
    expect(result.current.canReview).toBe(true);
  });

  it('revokes a retained review action after the fee rises and returns to its original value', async () => {
    const { result, rerender } = await enter('5');
    expect(result.current.quote?.received).toBe('4.499999');
    const staleReview = result.current.reviewTransfer;
    mockFee = { ...mockFee, reserve: 301n };
    await act(async () => rerender());
    mockFee = { ...mockFee, reserve: 300n };
    await act(async () => rerender());
    act(() => staleReview());
    expect(result.current.review).toBeUndefined();
    expect(result.current.canReview).toBe(true);
  });

  it('requires a new review after the submission owner rejects changed terms', async () => {
    jest.mocked(submitReviewedBridge).mockResolvedValue({ kind: 'rejected' });
    const { result } = await enter();
    act(() => result.current.reviewTransfer());
    const submit = result.current.submit;
    jest.mocked(quoteBridgeTransfer).mockImplementationOnce(async request => ({
      ...payout(request),
      fee: '0.5',
      received: '2.5'
    }));
    await act(async () => submit());
    expect(result.current.quote?.received).toBe('2.5');
    expect(result.current.review).toBeUndefined();
    await act(async () => submit());
    expect(submitReviewedBridge).toHaveBeenCalledTimes(1);
    act(() => result.current.reviewTransfer());
    expect(result.current.review?.quote?.fee).toBe('0.5');
  });

  it.each(['unlock', 'deadline'])(
    'passes a synchronous %s veto through the wallet adapter to admission',
    async change => {
      const before = jest.fn();
      const committed = jest.fn();
      jest.mocked(initiateUsdcxBurn).mockImplementationOnce(async ({ checks }) => {
        if (!checks?.assertSessionCurrent) throw new Error('Missing admission guard');
        checks.assertSessionCurrent();
        before();
        await Promise.resolve();
        if (change === 'unlock') mockState.unlockId = 'session-two';
        else expireQuoteWithFreshBalance();
        checks.assertSessionCurrent();
        committed();
        return 'row';
      });
      const { result } = await enter();
      act(() => result.current.reviewTransfer());
      await act(async () => result.current.submit());
      expect(before).toHaveBeenCalledTimes(1);
      expect(committed).not.toHaveBeenCalled();
      expect(result.current.operationId).toBeUndefined();
      expect(result.current.review).toBeUndefined();
    }
  );

  it('clears expired consent without continuously requesting quotes and requires a fresh review after retry', async () => {
    const { result, rerender } = await enter();
    act(() => result.current.reviewTransfer());
    expireQuoteWithFreshBalance();
    await act(async () => rerender());
    expect(result.current.review).toBeUndefined();
    expect(result.current.quote).toBeNull();
    expect(quoteBridgeTransfer).toHaveBeenCalledTimes(1);
    jest.mocked(quoteBridgeTransfer).mockImplementationOnce(async request => ({
      ...payout(request),
      validity: { kind: 'time', expiresAt: now + 120000 }
    }));
    await act(async () => result.current.retryQuote());
    expect(result.current.canReview).toBe(true);
    expect(result.current.review).toBeUndefined();
    await act(async () => result.current.submit());
    expect(submitReviewedBridge).not.toHaveBeenCalled();
  });

  function renderWithdrawal(network: string) {
    render(
      <LocationProvider>
        <CommandWorkbench route={{ kind: 'flow', action: 'bridge' }} container={null}>
          <CommandBridge />
        </CommandWorkbench>
      </LocationProvider>,
      { wrapper }
    );
    fireEvent.click(screen.getByRole('radio', { name: 'commandBridgeOut' }));
    selectCommandBridgeRoute(circleRoute(network));
    fireEvent.change(screen.getByRole('textbox', { name: 'commandBridgeExternalAccount' }), {
      target: { value: accounts.evmAddress }
    });
    return screen.getByRole('textbox', { name: 'amount' });
  }

  it('discloses the mobile Guardian key restriction only on Sepolia through confirmation above 5 USDCx', async () => {
    mockIsMobile = true;
    mockState.currentAccount.type = WalletType.Guardian;
    const input = renderWithdrawal('arc-testnet');
    expect(screen.queryByText('usdcxSepoliaGuardianNotice')).not.toBeInTheDocument();
    selectCommandBridgeRoute(circleRoute('sepolia'));
    fireEvent.change(input, { target: { value: '6' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'reviewDetails' })).toBeEnabled());
    expect(screen.getByText('usdcxSepoliaGuardianNotice')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'reviewDetails' }));
    expect(screen.getByRole('button', { name: 'confirm' })).toBeEnabled();
    expect(screen.getByText('usdcxSepoliaGuardianNotice')).toBeVisible();
    expect(initiateUsdcxBurn).not.toHaveBeenCalled();
  });

  it('explains a below-minimum amount before requesting a Circle quote', () => {
    const input = renderWithdrawal('sepolia');
    fireEvent.change(input, { target: { value: '2.83' } });
    expect(screen.getByRole('alert')).toHaveTextContent('usdcxBelowMinimumBurn');
    expect(screen.getByRole('button', { name: 'reviewDetails' })).toBeDisabled();
    expect(quoteBridgeTransfer).not.toHaveBeenCalled();
  });

  it('exposes retryBalanceRead and disables the in-screen retry button while balanceReadInFlight is true', async () => {
    delete mockBalances[accounts.midenAccount];
    const { result, rerender } = await enter();
    expect(result.current.funding).toBe('unknown');
    expect(result.current.balanceReadInFlight).toBe(false);
    await act(async () => result.current.retryBalanceRead());
    expect(mockRetryBalanceRead).toHaveBeenCalledTimes(1);

    mockBalanceReadInFlight = true;
    rerender();
    expect(result.current.balanceReadInFlight).toBe(true);
    cleanup();

    mockBalanceReadInFlight = false;
    mockBalanceReadFailed = false;
    mockBalanceRefreshFailed = false;
    const view = () => (
      <LocationProvider>
        <CommandDraftProvider scope={scope}>
          <CommandWorkbench route={{ kind: 'flow', action: 'bridge' }} container={null}>
            <CommandBridge />
          </CommandWorkbench>
        </CommandDraftProvider>
      </LocationProvider>
    );
    const rendered = render(view());
    fireEvent.click(screen.getByRole('radio', { name: 'commandBridgeOut' }));
    selectCommandBridgeRoute(circleRoute('sepolia'));
    fireEvent.change(screen.getByRole('textbox', { name: 'commandBridgeExternalAccount' }), {
      target: { value: accounts.evmAddress }
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'amount' }), { target: { value: '6' } });
    expect(screen.getByRole('alert')).toHaveTextContent('tokenDetailBalanceUnavailable');
    const retry = screen.getByTestId('command-bridge-balance-retry');
    expect(retry).toBeEnabled();
    fireEvent.click(retry);
    expect(mockRetryBalanceRead).toHaveBeenCalledTimes(2);

    mockBalanceReadInFlight = true;
    rendered.rerender(view());
    expect(screen.getByTestId('command-bridge-balance-retry')).toBeDisabled();
  });

  it('wakes useQuoteClock when the 60s balance snapshot expires before the quote deadline', async () => {
    jest.useFakeTimers({ now });
    jest.spyOn(Date, 'now').mockRestore();
    try {
      balance('9000300', now - 10_000);
      jest.mocked(quoteBridgeTransfer).mockImplementation(async request => ({
        ...payout(request),
        validity: { kind: 'time', expiresAt: now + 120_000 }
      }));
      const { result } = await enter();
      expect(result.current.funding).toBe('funded');
      expect(result.current.canReview).toBe(true);
      act(() => result.current.reviewTransfer());
      expect(result.current.review).toBeDefined();

      // capturedAt is offset by 10s so expiry (50s from now) falls between useQuoteClock's 15s ticks.
      await act(async () => {
        jest.advanceTimersByTime(49_999);
      });
      expect(result.current.funding).toBe('funded');
      expect(result.current.review).toBeDefined();
      await act(async () => {
        jest.advanceTimersByTime(1);
      });
      expect(result.current.funding).toBe('unknown');
      expect(result.current.review).toBeUndefined();
      expect(result.current.quote).toBeNull();
      expect(result.current.canReview).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('invalidates and surfaces an error instead of returning silently when reviewTransfer sees stale balance', async () => {
    const { result } = await enter();
    expect(result.current.canReview).toBe(true);
    balance('3000000');
    await act(async () => result.current.reviewTransfer());
    expect(result.current.review).toBeUndefined();
    expect(result.current.error).toBe(true);
    expect(result.current.funding).toBe('insufficient');
    expect(result.current.quote).toBeNull();
  });

  it('invalidates and surfaces an error instead of returning silently when reviewTransfer sees stale unlock', async () => {
    const { result } = await enter();
    expect(result.current.canReview).toBe(true);
    mockState.unlockId = 'session-two';
    await act(async () => result.current.reviewTransfer());
    expect(result.current.review).toBeUndefined();
    expect(result.current.error).toBe(true);
    expect(quoteBridgeTransfer).toHaveBeenCalledTimes(2);
  });

  it('preserves error across render-phase invalidation when submit detects a changed unlockId', async () => {
    const { result } = await enter();
    act(() => result.current.reviewTransfer());
    expect(result.current.review).toBeDefined();
    mockState.unlockId = 'session-two';
    await act(async () => result.current.submit());
    expect(result.current.review).toBeUndefined();
    expect(result.current.error).toBe(true);
    expect(submitReviewedBridge).not.toHaveBeenCalled();
  });

  it('clears staleReviewError on scope change so bridgeReviewChanged does not flash on the new account', async () => {
    const { result, rerender } = await enter();
    act(() => result.current.reviewTransfer());
    expect(result.current.review).toBeDefined();
    mockState.currentAccount.publicKey = 'mtst1otheraccount';
    await act(async () => {
      await result.current.submit();
      rerender();
    });
    expect(result.current.review).toBeUndefined();
    expect(result.current.error).toBe(false);
    expect(submitReviewedBridge).not.toHaveBeenCalled();
  });

  it('clears staleReviewError when a user reset runs before the revision effect commits', async () => {
    const { result } = await enter();
    act(() => result.current.reviewTransfer());
    mockState.unlockId = 'session-two';
    await act(async () => {
      await result.current.submit();
      result.current.setDirection('in');
    });
    expect(result.current.error).toBe(false);
  });

  it('maps non-refusal UsdcxBurnError quote failures to usdcxPayoutQuoteUnavailable on Sepolia', async () => {
    const { UsdcxBurnError } = jest.requireActual<typeof import('lib/usdcx/withdrawal')>('lib/usdcx/withdrawal');
    const { isUserErrorId } = jest.requireActual<typeof import('lib/telemetry/user-visible-error-contract')>(
      'lib/telemetry/user-visible-error-contract'
    );
    expect(isUserErrorId('usdcxInvalidDestination')).toBe(true);
    jest.mocked(quoteBridgeTransfer).mockRejectedValueOnce(new UsdcxBurnError('bridgeReviewChanged'));
    const { result } = await enter();
    expect(result.current.quoteFailure?.translationKey).toBe('usdcxPayoutQuoteUnavailable');
  });

  it('treats a fresh snapshot as unknown funding when useAllBalances reports balanceRefreshFailed or readFailed', async () => {
    const { result, rerender } = await enter();
    expect(result.current.funding).toBe('funded');
    jest.mocked(quoteBridgeTransfer).mockClear();

    mockBalanceRefreshFailed = true;
    mockBalanceReadInFlight = true;
    await act(async () => {
      rerender();
    });
    expect(result.current.funding).toBe('unknown');
    expect(result.current.canReview).toBe(false);
    expect(quoteBridgeTransfer).not.toHaveBeenCalled();

    mockBalanceReadInFlight = false;
    mockBalanceRefreshFailed = false;
    mockBalanceReadFailed = true;
    await act(async () => {
      rerender();
    });
    expect(result.current.funding).toBe('unknown');
    expect(result.current.canReview).toBe(false);
    cleanup();

    mockBalanceReadFailed = false;
    mockBalanceRefreshFailed = true;
    mockBalanceReadInFlight = true;
    const input = renderWithdrawal('sepolia');
    fireEvent.change(input, { target: { value: '6' } });
    const retryBtn = screen.getByTestId('command-bridge-balance-retry');
    expect(retryBtn).toBeVisible();
    expect(retryBtn).toBeDisabled();
    cleanup();
  });

  it('keeps funding unknown without showing tokenDetailBalanceUnavailable while initial balances load', async () => {
    delete mockBalances[accounts.midenAccount];
    mockBalanceReadLoading = true;
    mockBalanceReadFailed = false;
    mockBalanceRefreshFailed = false;
    jest.mocked(quoteBridgeTransfer).mockClear();
    const { result } = await enter();
    expect(result.current.funding).toBe('unknown');
    expect(result.current.balanceLoading).toBe(true);
    expect(result.current.canReview).toBe(false);
    expect(quoteBridgeTransfer).not.toHaveBeenCalled();

    const view = render(
      <LocationProvider>
        <CommandDraftProvider scope={scope}>
          <CommandWorkbench route={{ kind: 'flow', action: 'bridge' }} container={null}>
            <CommandBridge />
          </CommandWorkbench>
        </CommandDraftProvider>
      </LocationProvider>
    );
    expect(view.queryByText('tokenDetailBalanceUnavailable')).toBeNull();
    view.unmount();
  });
});
