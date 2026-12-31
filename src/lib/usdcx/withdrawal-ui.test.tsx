// Register the shared SDK mocks before loading the real wallet modules.
import './testing/burn-boundaries';

import React from 'react';

import {
  FungibleAsset,
  NetworkAccountTarget,
  NoteAttachmentScheme,
  TransactionRequest
} from '@miden-sdk/miden-sdk/lazy';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { deriveBridgeRoutes } from 'lib/bridge/catalog';
import { accounts as fixtureAccounts, native, now, referenceSnapshot } from 'lib/bridge/testing/fixtures';
import { tagBalanceSnapshot } from 'lib/miden/balance-snapshot';
import type { IConsumedAssetTotal } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { assessOutgoingSpendingLimitDetails } from 'lib/miden/spending-limits/queue';
import { generateTransaction } from 'lib/miden/transaction';
import { WalletStatus } from 'lib/shared/types';
import { CommandBridge } from 'screens/command/bridge/CommandBridge';
import { selectCommandBridgeRoute } from 'screens/command/bridge/testing/select-route';
import { CommandDraftProvider } from 'screens/command/command-drafts';
import { CommandWorkbench } from 'screens/command/CommandWorkbench';
import { ReviewTransaction } from 'screens/send-flow/ReviewTransaction';

import { getUsdcxDestination } from './constant';
import { currentUsdcxFeeScope } from './fee-scope';

const { faucetProof, fetchMock, mockLeaf, mockMinimumProof, mockOwnNotes, mockSubmit, mockVault, payoutIntent } =
  jest.requireActual<typeof import('./testing/burn-boundaries')>('./testing/burn-boundaries');

// The five non-uniform recipient limbs make byte or word reversal observable at the SDK boundary.
const accounts = { ...fixtureAccounts, evmAddress: '0x0102030405060708090a0b0c0d0e0f1011121314' };
const mockScope = {
  accountId: accounts.midenAccount,
  network: 'testnet',
  rpcUrl: 'https://wallet-rpc.example/private'
};
const mockSnapshot = referenceSnapshot('testnet');
mockSnapshot.config!.limits = undefined;
const mockFee = { status: 'measured', reserve: 300n, faucetId: native.faucetId, scope: currentUsdcxFeeScope() };
const mockRows = [
  {
    tokenId: native.faucetId,
    tokenSlug: 'usdcx',
    metadata: { symbol: 'USDCx', name: 'USDCx', decimals: 6 },
    balance: 3.0003,
    balanceBaseUnits: '3000300',
    fiatPrice: 1,
    change24h: 0
  }
];
const mockState = {
  status: WalletStatus.Ready,
  unlockId: 'session-one',
  currentAccount: { publicKey: accounts.midenAccount },
  accounts: [],
  balances: { [accounts.midenAccount]: mockRows },
  balancesLoading: {},
  balanceReadFailed: {},
  tokenPricesStatus: 'ready',
  tokenPrices: {},
  assetsMetadata: {},
  setLastCompletedTxHash: jest.fn(),
  assessSpendingLimit: async (accountId: string, spends: IConsumedAssetTotal[]) =>
    (await assessOutgoingSpendingLimitDetails({ accountId, spends }))?.assessment
};
jest.mock('lib/store', () => ({
  getIntercom: jest.fn(),
  useWalletStore: Object.assign((select: (state: typeof mockState) => unknown) => select(mockState), {
    getState: () => mockState
  })
}));
jest.mock('lib/miden/back/store', () => ({
  store: { getState: () => mockState },
  isUnlocked: () => true
}));
jest.mock('lib/miden/spending-limits/valuation', () => ({ resolveSpendsUsd: async () => 3_000_000n }));
jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () => mockSnapshot,
  subscribeBridgeConfig: () => () => undefined
}));
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => mockSnapshot,
  useFeatureAvailability: () => ({ state: 'available' })
}));
jest.mock('lib/usdcx/use-burn-fee-reserve', () => ({ useBurnFeeReserve: () => mockFee }));
jest.mock('lib/miden/activity', () => ({
  requestSWTransactionProcessing: jest.fn(),
  startBackgroundTransactionProcessing: jest.fn()
}));
jest.mock('lib/miden/front', () => ({
  useAccount: () => mockState.currentAccount,
  useMidenContext: () => ({ locked: false, signTransaction: jest.fn() }),
  useAllBalances: () => ({ data: mockRows, isLoading: false }),
  useAllTokensBaseMetadata: () => ({})
}));
jest.mock('lib/miden/front/client', () => ({ useMidenContext: () => ({ locked: false, signTransaction: jest.fn() }) }));
jest.mock('lib/miden/front/guardian-sync', () => ({ zustandProvider: {} }));
jest.mock('lib/biometric', () => ({ confirmSensitiveAction: async () => true }));
jest.mock('lib/miden/back/protector-probe', () => ({ probeHardwareProtector: jest.fn() }));
jest.mock('lib/token-list/useTokenLogoUri', () => ({ useTokenLogoUri: () => undefined }));
jest.mock('lib/walletconnect/useEvmWalletConnection', () => ({
  useEvmWalletConnection: () => ({ connected: false, nativeReown: {}, useNativeReownWallet: false })
}));
jest.mock('lib/epoch/client', () => ({}));
jest.mock('lib/walletconnect/native', () => ({}));
jest.mock('@reown/appkit/react', () => ({
  useAppKitNetwork: () => ({ chainId: 11155111 }),
  useDisconnect: () => ({ disconnect: jest.fn() })
}));
jest.mock('app/env', () => ({ useAppEnv: () => ({ fullPage: true }) }));
jest.mock('app/hooks/useBackWithFallback', () => ({ useBackWithFallback: () => jest.fn() }));
jest.mock('app/hooks/useNativeFeeFaucetId', () => ({ __esModule: true, default: () => mockFee.faucetId }));
jest.mock('app/hooks/useNetworkFeeEstimate', () => ({
  useNetworkFeeEstimateDetails: () => ({}),
  formatNetworkFeeEstimate: () => ''
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('framer-motion', () => ({
  ...jest.requireActual('framer-motion'),
  useReducedMotion: () => true
}));
jest.mock('screens/send-flow/useIsNewRecipient', () => ({ useIsNewRecipient: () => false }));
jest.mock('screens/send-flow/SendStepLayout', () => ({
  SendStepLayout: ({ children, footer }: { children: React.ReactNode; footer: React.ReactNode }) => (
    <>
      {children}
      {footer}
    </>
  )
}));
jest.mock('lib/woozie', () => ({
  ...jest.requireActual('lib/woozie'),
  useLocation: () => mockLocation,
  createLocationState: () => mockLocation,
  navigate: jest.fn()
}));
const mockLocation = {
  pathname: '/send/review',
  search: new URLSearchParams({
    amount: '3',
    tokenId: native.faucetId,
    to: accounts.evmAddress,
    network: 'sepolia',
    route: 'usdcx'
  }).toString()
};

beforeEach(async () => {
  jest.clearAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(now);
  mockMinimumProof.mockResolvedValue(faucetProof(1_000_000n));
  mockVault.balance = 3_000_300n;
  tagBalanceSnapshot(
    mockRows,
    { ...mockScope, effectiveNetwork: 'testnet', accountNonce: '3', capturedAt: now },
    accounts.midenAccount
  );
  fetchMock.mockImplementation(async (url: string) => {
    if (!url.endsWith('/v1/prepare-withdrawal')) throw new Error('Unexpected request');
    const intent = payoutIntent(getUsdcxDestination(11155111).usdc, accounts.evmAddress);
    intent.spec.value = '2900000';
    const body = { batches: [{ burnIntents: [intent] }] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
  });
  await Repo.spendingLimits.put({
    accountId: accounts.midenAccount,
    revision: 'v1',
    createdAt: 1,
    updatedAt: 1,
    limit: '50000000'
  });
});
afterEach(async () => {
  cleanup();
  await Repo.transactions.clear();
  await Repo.spendingLimits.clear();
  jest.restoreAllMocks();
});

async function send() {
  render(<ReviewTransaction />);
  const submit = screen.getByTestId('send-review-submit');
  await waitFor(() => expect(submit).toBeEnabled());
  expect(screen.getByTestId('usdcx-payout-net')).toHaveTextContent('2.9 USDC');
  expect(screen.getByTestId('usdcx-payout-fee')).toHaveTextContent('0.1 USDC');
  return submit;
}

async function commandBridge() {
  render(
    <CommandDraftProvider scope={mockScope}>
      <CommandWorkbench route={{ kind: 'flow', action: 'bridge' }} container={null}>
        <CommandBridge />
      </CommandWorkbench>
    </CommandDraftProvider>
  );
  fireEvent.click(screen.getByRole('radio', { name: 'commandBridgeOut' }));
  const route = deriveBridgeRoutes(mockSnapshot).find(
    item => item.provider === 'xreserve' && item.mode === 'send' && item.destination.network === 'sepolia'
  );
  if (!route) throw new Error('Missing Circle withdrawal fixture');
  selectCommandBridgeRoute(route);
  fireEvent.change(screen.getByRole('textbox', { name: 'commandBridgeExternalAccount' }), {
    target: { value: accounts.evmAddress }
  });
  fireEvent.change(screen.getByRole('textbox', { name: 'amount' }), { target: { value: '3' } });
  const review = await screen.findByRole('button', { name: 'reviewDetails' });
  await waitFor(() => expect(review).toBeEnabled());
  fireEvent.click(review);
  expect(screen.getByText('2.9 USDC')).toBeVisible();
  expect(screen.getByText('0.1 USDC')).toBeVisible();
  return screen.getByRole('button', { name: 'confirm' });
}

it.each([
  { name: 'Send', review: send },
  { name: 'Command Bridge', review: commandBridge }
])('admits, signs and submits one reviewed 3 USDCx withdrawal from $name', async ({ review }) => {
  const confirm = await review();
  const originalUnlock = mockState.unlockId;
  expect(screen.getByText('usdcxMinimumBurn').parentElement).toHaveTextContent('3 USDCx');
  expect(screen.getByText('networkFeeMax').parentElement).toHaveTextContent('0.0003 USDCx');
  expect(screen.getByText('usdcxEstimatedCircleFee')).toBeVisible();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  jest.spyOn(Date, 'now').mockReturnValue(now + 1000);
  await act(async () => {
    confirm.click();
    confirm.click();
  });
  await waitFor(async () => expect(await Repo.transactions.count()).toBe(1));
  const [row] = await Repo.transactions.toArray();
  if (!row?.requestBytes) throw new Error('Missing admission');
  expect(FungibleAsset).toHaveBeenCalledTimes(1);
  const [faucet, units] = jest.mocked(FungibleAsset).mock.calls[0]!;
  expect(faucet.toString()).toBe(native.faucetId);
  expect(units).toBe(3_000_000n);
  expect(jest.mocked(NetworkAccountTarget).mock.calls[0]?.[0].toString()).toBe(native.faucetId);
  expect(NoteAttachmentScheme).toHaveBeenCalledTimes(1);
  expect(NoteAttachmentScheme).toHaveBeenCalledWith(5);
  const [note] = TransactionRequest.deserialize(row.requestBytes).expectedOutputOwnNotes();
  if (!note) throw new Error('Missing withdrawal note');
  expect(note.id().toString()).toMatch(/^0x[0-9a-f]{64}$/);
  expect(note.metadata().sender().toString()).toBe(accounts.midenAccount);
  expect(note.metadata().tag().asU32()).toBe(0x4255524e);
  const [asset] = note.assets().fungibleAssets();
  expect(asset?.faucetId().toString()).toBe(native.faucetId);
  expect(asset?.amount()).toBe(3_000_000n);
  const withdrawal = note.attachments().find(attachment => attachment.numWords() === 3);
  expect(withdrawal?.toWords().map(word => Array.from(word.toU64s()))).toEqual([
    [0n, 0n, 0n, 0n],
    [0n, 0n, 0n, 0x04030201n],
    [0x08070605n, 0x0c0b0a09n, 0x100f0e0dn, 0x14131211n]
  ]);
  expect(row).toMatchObject({
    spentUsd: 3_000_000n,
    accountId: accounts.midenAccount,
    faucetId: native.faucetId,
    amount: 3_000_000n,
    approvedOutputNoteIds: [note.id().toString()],
    extraInputs: {
      provider: 'usdcx',
      destinationNetwork: 11155111,
      destinationAddress: accounts.evmAddress,
      usdcxBurn: { networkFeeBudget: { faucetId: native.faucetId, maxAmount: '300', scope: mockFee.scope } },
      bridgeOperation: {
        operationId: expect.any(String),
        sepoliaBurn: { expiresAt: now + 60_000, unlockId: originalUnlock, noteId: note.id().toString() },
        review: {
          amount: '3',
          accounts,
          quote: {
            kind: 'withdrawal',
            received: '2.9',
            fee: '0.1',
            validity: { kind: 'time', expiresAt: now + 60_000 }
          },
          route: { mode: 'send', provider: 'xreserve', destination: { network: 'sepolia' } }
        }
      }
    }
  });
  const sign = jest.fn(async () => new Uint8Array([2]));
  await act(async () => {
    await generateTransaction(row, sign, false, {
      getAccounts: async () => [],
      getPublicKeyForCommitment: async () => 'pk',
      signWord: async () => 'sig'
    });
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(mockOwnNotes).toHaveBeenCalledTimes(1);
  expect(mockLeaf).toHaveBeenCalledTimes(1);
  expect(sign).toHaveBeenCalledTimes(1);
  expect(mockSubmit).toHaveBeenCalledTimes(1);
  expect(mockSubmit).toHaveBeenCalledWith(accounts.midenAccount, row.requestBytes, true);
  expect(await Repo.transactions.count()).toBe(1);
});
