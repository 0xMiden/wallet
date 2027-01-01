import React from 'react';

import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';

import { TEST_BRIDGE_CONFIG_SNAPSHOT, TEST_MIDEN_USDC_FAUCET } from 'lib/epoch/testing/bridge-config';
import { ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import { TransactionSuccess } from './TransactionSuccess';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key }),
  Trans: ({ i18nKey, values }: { i18nKey: string; values?: Record<string, string> }) => (
    <>{[i18nKey, ...Object.values(values ?? {})].join('_')}</>
  )
}));

jest.mock('components/Button', () => ({
  Button: ({
    children,
    onClick,
    title,
    accent
  }: {
    children: React.ReactNode;
    onClick?: () => void;
    title?: string;
    accent?: string;
  }) => (
    <button data-testid="done-button" data-title={title} data-accent={accent} onClick={onClick}>
      {children}
    </button>
  ),
  ButtonVariant: { Primary: 'Primary' }
}));

const mockNavigate = jest.fn();

jest.mock('lib/woozie', () => ({
  ...jest.requireActual('lib/woozie'),
  navigate: (to: string) => mockNavigate(to)
}));

const mockMidenMeta: { symbol: string | undefined; decimals: number } = { symbol: 'MIDEN', decimals: 6 };

jest.mock('lib/miden/metadata', () => ({
  get MIDEN_METADATA() {
    return mockMidenMeta;
  },
  // Real value. `useReceiptAmount` routes a claim through
  // `formatConsumeAssetParts`, whose whole point is that an unresolved
  // NON-native faucet reads Unknown rather than MIDEN.
  DEFAULT_TOKEN_METADATA: { symbol: 'Unknown', decimals: 6, scaleIsUnknown: true }
}));

let mockNativeAssetId: string | null = null;

jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetIdSync: () => mockNativeAssetId,
  // The receipts' token logos resolve through the swap registry, which asks for the SDK-synced id too.
  getSdkSyncedNativeAssetIdSync: () => mockNativeAssetId,
  getNativeAssetMetadataSync: () => (mockNativeAssetId === null ? null : mockMidenMeta)
}));

// Explicit, because `__mocks__/app/hooks/useMidenFaucetId.ts` is picked up
// automatically for this specifier and hard-codes a non-null id. Under that
// mock `mockNativeAssetId` never reaches the component, so every case below
// silently ran with a resolved native faucet — including the ones written to
// exercise the unresolved path.
jest.mock('app/hooks/useMidenFaucetId', () => ({
  __esModule: true,
  default: () => mockNativeAssetId
}));

jest.mock('lib/shared/format', () => ({
  formatAmount: (amount: bigint) => String(amount)
}));

const mockState = {
  assetsMetadata: {} as Record<string, { symbol?: string; decimals?: number }> | undefined,
  tokenPrices: {}
};

/** The colour of the receipt's direction mark, the badge on the token logo. */
const directionMarkColor = (container: HTMLElement): string | undefined =>
  container.querySelector<HTMLElement>('[style*="background-color"]')?.style.backgroundColor;

const mockOpenExternalUrl = jest.fn();
jest.mock('lib/mobile/external-browser', () => ({
  openExternalUrl: (options: { url: string; title: string }) => mockOpenExternalUrl(options)
}));

// The guardian success view resolves provider names and renders the v2 Icon
// barrel; both are stubbed so the dispatcher test stays lightweight.
jest.mock('app/hooks/useCurrentGuardianEndpoint', () => ({
  guardianEndpointDisplayName: (endpoint: string | undefined, unknown: string) =>
    endpoint ? `guardian(${endpoint})` : unknown
}));

jest.mock('app/icons/v2', () => ({
  __esModule: true,
  IconName: new Proxy({}, { get: (_t, prop) => String(prop) }),
  Icon: ({ name }: { name: string }) => <span data-testid="v2-icon" data-name={name} />
}));

jest.mock('components/TokenUsdValue', () => ({
  TokenUsdValue: () => <span data-testid="token-usd-value" />
}));

jest.mock('components/TokenLogo', () => ({
  // An absent faucet reads 'none', so a test can still tell it from an empty-string id.
  TokenLogo: ({ faucetId, badge }: { faucetId: string | undefined; badge?: React.ReactNode }) => (
    <span data-testid="receipt-token-logo" data-faucet-id={faucetId ?? 'none'}>
      {badge}
    </span>
  )
}));

jest.mock('lib/store', () => ({
  useWalletStore: (selector?: (state: typeof mockState) => unknown) => (selector ? selector(mockState) : mockState)
}));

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

const baseTransaction = (overrides: Partial<ITransaction> = {}): ITransaction =>
  ({
    id: 'tx-1',
    type: 'send',
    accountId: 'acct',
    status: 0,
    initiatedAt: 0,
    displayIcon: 'SEND',
    ...overrides
  }) as ITransaction;

describe('TransactionSuccess', () => {
  beforeAll(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterAll(() => {
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  });

  beforeEach(() => {
    mockState.assetsMetadata = {};
    mockMidenMeta.symbol = 'MIDEN';
    mockNativeAssetId = null;
  });

  const renderInto = async (element: React.ReactElement) => {
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(element);
    });
    return { container, root };
  };

  it('renders the bare success screen with no receipt rows when no transaction data', async () => {
    const { container, root } = await renderInto(<TransactionSuccess onDoneClick={() => {}} />);

    // No transaction -> generic title (send-typed transactions get "Payment sent!").
    expect(container.textContent).toContain('Transaction complete!');
    // No amount, no destination, no txHash → no receipt rows, no amount block.
    expect(container.textContent).not.toContain('Total Paid');
    expect(container.textContent).not.toContain('Transaction ID');
    expect(container.querySelectorAll('button[aria-label="viewOnMidenscan"]')).toHaveLength(0);

    act(() => root.unmount());
  });

  it('offers a home action on the confirmed Falcon switch receipt', async () => {
    const onDoneClick = jest.fn();
    const { container, root } = await renderInto(
      <TransactionSuccess
        transaction={baseTransaction({
          type: 'switch-signature-scheme' as ITransaction['type'],
          status: ITransactionStatus.Completed
        })}
        onDoneClick={onDoneClick}
      />
    );

    expect(container.textContent).toContain('signatureSchemeSwitched');
    const home = container.querySelector<HTMLButtonElement>('[data-testid="done-button"][data-title="backToHomepage"]');
    expect(home).not.toBeNull();
    act(() => home?.click());
    expect(onDoneClick).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });

  it('names a send of the testnet bridge faucet by its label on the receipt', async () => {
    mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
    mockState.assetsMetadata = { [TEST_MIDEN_USDC_FAUCET]: { symbol: 'USDC', decimals: 6 } };
    const { container, root } = await renderInto(
      <TransactionSuccess
        transaction={baseTransaction({
          amount: 12345n,
          faucetId: TEST_MIDEN_USDC_FAUCET,
          secondaryAccountId: 'mtst1aprecipient_addr1234'
        })}
        onDoneClick={() => {}}
      />
    );

    expect(container.textContent).toContain('0.02 Test Epoch USDC');
    expect(container.textContent).not.toContain('0.02 USDC');
    act(() => root.unmount());
  });

  it('pins the completion CTAs outside the scroll region so they are never clipped (#463)', async () => {
    // A send transaction with a hash renders BOTH the primary (Done) and the
    // secondary (View in Activities) CTA — the latter is the one the report says
    // gets clipped in the ~360x600 popup. They must live OUTSIDE the scrollable
    // receipt body, in a non-shrinking footer, so a short viewport scrolls the
    // body instead of pushing the buttons off-screen.
    const { container, root } = await renderInto(
      <TransactionSuccess
        onDoneClick={() => {}}
        transaction={baseTransaction({ type: 'send', status: 2, transactionId: '0xabcdef', amount: 1000000n })}
      />
    );

    const scrollRegion = container.querySelector('.overflow-y-auto');
    expect(scrollRegion).not.toBeNull();

    const ctas = container.querySelectorAll('[data-testid="done-button"]');
    expect(ctas.length).toBeGreaterThan(0);
    ctas.forEach(cta => {
      // The CTA must NOT be inside the scroll body (or a short popup clips it)...
      expect(scrollRegion!.contains(cta)).toBe(false);
      // ...and must sit in a shrink-0 footer that can't be compressed away.
      expect(cta.closest('.shrink-0')).not.toBeNull();
    });

    act(() => root.unmount());
  });

  it('renders amount, destination and source-tx rows for a fully-populated transaction', async () => {
    mockState.assetsMetadata = { 'faucet-1': { symbol: 'TST', decimals: 6 } };
    const onViewExplorer = jest.fn();
    const { container, root } = await renderInto(
      <TransactionSuccess
        transaction={baseTransaction({
          amount: 12345n,
          faucetId: 'faucet-1',
          secondaryAccountId: 'mtst1aprecipient_addr1234'
        })}
        txHash="0xabcdef1234567890"
        onDoneClick={() => {}}
        onViewExplorer={onViewExplorer}
      />
    );

    // The Activity layout: "You sent" over the amount, then the transfer's rows.
    expect(container.textContent).toContain('youSent');
    expect(container.textContent).toContain('0.02 TST');
    expect(container.textContent).toContain('to');
    expect(container.textContent).toContain('txIdLabel');
    expect(container.textContent).toContain('0xabcdef1234567890');
    const explorerBtn = container.querySelector('button[aria-label="viewOnMidenscan"]') as HTMLButtonElement;
    expect(explorerBtn).not.toBeNull();
    explorerBtn.click();
    expect(onViewExplorer).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it('relabels the receipt for an accepted transfer: From, Total Accepted and Transfer IDs rows', async () => {
    mockNativeAssetId = 'faucet-native';
    const { container, root } = await renderInto(
      <TransactionSuccess
        transaction={baseTransaction({
          type: 'consume',
          amount: 5n,
          secondaryAccountId: 'mtst1apsender_addr1234',
          noteId: '0xnote1aaaaaaaa',
          noteIds: ['0xnote1aaaaaaaa', '0xnote2bbbbbbbb']
        })}
        txHash="0xabcdef1234567890"
        onDoneClick={() => {}}
      />
    );

    // The Activity layout: "You received", the sender as From, and the transaction id.
    expect(container.textContent).toContain('youReceived');
    expect(container.textContent).toContain('from');
    expect(container.textContent).not.toContain('Total Paid');
    expect(container.textContent).toContain('txIdLabel');
    // And its direction mark is the received green — the colour this claim's icon carries in Activity
    // and on its detail page — not the Send blue and not the Receive action's own token.
    expect(directionMarkColor(container)).toBe('var(--tx-received)');

    act(() => root.unmount());
  });

  // The receipt shows the same claim the detail page does, so it reaches the same conclusion
  // about its colour: a note minted by the faucet wears the dusty rose, not the green.
  it("paints a faucet mint's receipt arrow with the faucet rose", async () => {
    mockNativeAssetId = 'faucet-native';
    mockState.assetsMetadata = { 'faucet-native': { symbol: 'MIDEN', decimals: 6 } };

    const { container, root } = await renderInto(
      <TransactionSuccess
        transaction={baseTransaction({
          type: 'consume',
          amount: 5n,
          faucetId: 'faucet-native',
          secondaryAccountId: 'faucet-native'
        })}
        onDoneClick={() => {}}
      />
    );

    expect(directionMarkColor(container)).toBe('rgb(186, 131, 159)');

    act(() => root.unmount());
  });

  it("paints a bridge-in claim's receipt arrow with the bridge slate", async () => {
    mockState.assetsMetadata = { 'faucet-1': { symbol: 'TST', decimals: 6 } };

    const { container, root } = await renderInto(
      <TransactionSuccess
        transaction={baseTransaction({
          type: 'consume',
          amount: 5n,
          faucetId: 'faucet-1',
          secondaryAccountId: 'bridge',
          extraInputs: { bridgeIn: { provider: 'agglayer' } }
        })}
        onDoneClick={() => {}}
      />
    );

    expect(directionMarkColor(container)).toBe('var(--tx-bridge)');

    act(() => root.unmount());
  });

  // This receipt REPLACES the in-progress summary badge on the same screen a
  // second later. Resolving its amount from the scalar `amount`/`faucetId` pair
  // made the displayed total shrink at the moment of success — "20 AAA,
  // Unknown" while claiming, then "20 AAA" once it landed.
  it('reports every faucet a batch claim swept up, matching the in-progress badge', async () => {
    mockState.assetsMetadata = { 'faucet-a': { symbol: 'AAA', decimals: 6 } };
    const { container, root } = await renderInto(
      <TransactionSuccess
        transaction={baseTransaction({
          type: 'consume',
          amount: 20n,
          faucetId: 'faucet-a',
          secondaryAccountId: 'mtst1apsender_addr1234',
          assetTotals: [
            { faucetId: 'faucet-a', amount: 20n },
            { faucetId: 'faucet-b', amount: 10n }
          ]
        })}
        onDoneClick={() => {}}
      />
    );

    // The `toContain` below is what actually bites: the two failure modes this
    // guards against render "0.00002 AAA, 0.00001 MIDEN" (native fallback for a
    // foreign faucet) and "0.00002 AAA" (secondary dropped), and neither of those contains
    // the string asserted here.
    expect(container.textContent).toContain('0.00002 AAA, Unknown');
    act(() => root.unmount());
  });

  it('uses chain MIDEN metadata for a faucet-less receipt with an empty store', async () => {
    mockNativeAssetId = 'faucet-native';
    const { container, root } = await renderInto(
      <TransactionSuccess transaction={baseTransaction({ amount: 7n })} onDoneClick={() => {}} />
    );
    expect(container.textContent).toContain('7 MIDEN');
    act(() => root.unmount());
  });

  it('renders the source-tx row as static text (no button) when onViewExplorer is absent', async () => {
    const { container, root } = await renderInto(
      <TransactionSuccess transaction={baseTransaction()} txHash="0xdeadbeef0000" onDoneClick={() => {}} />
    );
    expect(container.textContent).toContain('Transaction ID');
    expect(container.querySelectorAll('button[aria-label="viewOnMidenscan"]')).toHaveLength(0);
    act(() => root.unmount());
  });

  it('routes switch-guardian transactions to the guardian success view with the provider transition', async () => {
    const tx = baseTransaction({
      type: 'switch-guardian',
      extraInputs: { previousGuardianEndpoint: 'https://old.gd', newGuardianEndpoint: 'https://new.gd' }
    } as Partial<ITransaction>);
    const { container, root } = await renderInto(<TransactionSuccess transaction={tx} onDoneClick={() => {}} />);

    expect(container.textContent).toContain('guardianSwitchSuccessTitle');
    // Previous → new provider pair resolved from the recorded endpoints.
    expect(container.textContent).toContain('guardian(https://old.gd)');
    expect(container.textContent).toContain('guardian(https://new.gd)');
    expect(container.textContent).toContain('guardianSwitchSuccessInfoTitle');
    expect(container.textContent).toContain('guardianSwitchSuccessInfo1');

    act(() => root.unmount());
  });

  it('titles a paid burn Confirmed', async () => {
    const transaction = baseTransaction({
      type: 'bridged-send',
      status: 2,
      amount: 5_000_000n,
      extraInputs: {
        provider: 'usdcx',
        destinationAddress: '0x1111111111111111111111111111111111111111',
        destinationNetwork: 11155111,
        usdcxBurn: {
          noteId: 'burn-note',
          destinationDomain: 26,
          phase: 'confirmed',
          payout: { transactionHash: `0x${'b'.repeat(64)}`, blockNumber: '120', value: '2436500' }
        }
      }
    });
    const { container, root } = await renderInto(
      <TransactionSuccess transaction={transaction} onDoneClick={() => {}} />
    );
    try {
      expect(container.textContent).toContain('confirmed');
      expect(container.textContent).toContain('usdcxBurnTitle');
      expect(container.textContent).toContain('usdcxBurnConfirmed');
    } finally {
      act(() => root.unmount());
    }
  });

  it('ends the trip to a loan with a way to the loan, and never says that the loan is open', async () => {
    mockState.assetsMetadata = { 'faucet-1': { symbol: 'ETH', decimals: 6 } };
    mockNavigate.mockClear();
    const transaction = baseTransaction({
      type: 'bridged-send',
      status: 2,
      amount: 5n,
      faucetId: 'faucet-1',
      extraInputs: {
        provider: 'epoch',
        destinationAddress: '0x1111111111111111111111111111111111111111',
        destinationNetwork: 11155111,
        outputAmount: '4.9',
        outputSymbol: 'ETH',
        epochStatus: 'pending',
        borrow: { loanId: 'account:0', operationId: 'operation', kind: 'open' }
      }
    });
    const { container, root } = await renderInto(
      <TransactionSuccess transaction={transaction} onDoneClick={() => {}} />
    );
    try {
      expect(container.textContent).toContain('borrowTripEthLocked');
      expect(container.textContent).toContain('5 ETH');
      expect(container.textContent).not.toContain('4.9');
      expect(container.textContent).toContain('borrowTripNext');
      expect(container.textContent).not.toContain('0x1111');
      const [primary] = Array.from(container.querySelectorAll('[data-testid="done-button"]'));
      expect(primary).toHaveAttribute('data-title', 'borrowViewLoan');
      expect(primary).toHaveAttribute('data-accent', 'borrow');
      act(() => {
        primary?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(mockNavigate).toHaveBeenCalledWith('/earn/borrow/account%3A0');
    } finally {
      act(() => root.unmount());
    }
  });

  it('reads the state of a Fast bridge from its row: You bridged only once it arrived', async () => {
    mockState.assetsMetadata = { 'faucet-1': { symbol: 'USDCX', decimals: 6 } };
    const row = (epochStatus: string) =>
      baseTransaction({
        type: 'bridged-send',
        status: 2,
        amount: 10n,
        faucetId: 'faucet-1',
        extraInputs: {
          provider: 'epoch',
          destinationAddress: '0x1111111111111111111111111111111111111111',
          destinationNetwork: 11155111,
          outputAmount: '9.95',
          outputSymbol: 'USDC',
          epochStatus
        }
      });
    const { container, root } = await renderInto(
      <TransactionSuccess transaction={row('pending')} onDoneClick={() => {}} />
    );
    try {
      expect(container.textContent).toContain('bridging9.95 USDC');
      expect(container.textContent).toContain('bridgeYouSentTo_10 USDCX_Sepolia');
      expect(container.textContent).toContain('inProgress');
      expect(container.textContent).toContain('bridgeTrackedInActivity');
      expect(container.textContent).not.toContain('destinationNetwork');
      await act(async () => {
        root.render(<TransactionSuccess transaction={row('confirmed')} onDoneClick={() => {}} />);
      });
      expect(container.textContent).toContain('youBridged9.95 USDC');
      expect(container.textContent).toContain('confirmed');
      expect(container.textContent).not.toContain('bridgeTrackedInActivity');
    } finally {
      act(() => root.unmount());
    }
  });

  it('labels a USDCx receipt as pending until the faucet confirms consumption', async () => {
    const transaction = baseTransaction({
      type: 'bridged-send',
      status: 2,
      amount: 1_000_000n,
      extraInputs: {
        provider: 'usdcx',
        destinationAddress: '0x1111111111111111111111111111111111111111',
        destinationNetwork: 11155111,
        usdcxBurn: { noteId: 'burn-note', destinationDomain: 0, phase: 'pending' }
      }
    });
    const { container, root } = await renderInto(
      <TransactionSuccess transaction={transaction} onDoneClick={() => {}} />
    );
    try {
      expect(container.textContent).toContain('usdcxBurnPending');
      // The review explains the public burn; the receipt says who follows it, in view above its buttons.
      expect(container.textContent).toContain('bridgeTrackedInActivity');
      expect(container.textContent).not.toContain('Payment sent!');
      transaction.extraInputs.usdcxBurn.phase = 'confirmed';
      await act(async () => {
        root.render(<TransactionSuccess transaction={transaction} onDoneClick={() => {}} />);
      });
      expect(container.textContent).toContain('usdcxBurnConfirmed');
      expect(container.textContent).not.toContain('usdcxBurnPending');
      transaction.extraInputs.usdcxBurn.destinationBalanceConfirmed = { balance: '1000000', blockNumber: '101' };
      await act(async () => {
        root.render(<TransactionSuccess transaction={transaction} onDoneClick={() => {}} />);
      });
      expect(container.textContent).toContain('confirmed');
      expect(container.textContent).toContain('usdcxBurnTitle');
      expect(container.textContent).toContain('usdcxBurnConfirmed');
    } finally {
      act(() => root.unmount());
    }
  });

  it('shows a terminal USDCx payout failure without changing the successful burn receipt', async () => {
    const transaction = baseTransaction({
      type: 'bridged-send',
      status: 2,
      amount: 1_000_000n,
      extraInputs: {
        provider: 'usdcx',
        destinationAddress: '0x1111111111111111111111111111111111111111',
        destinationNetwork: 11155111,
        usdcxBurn: {
          noteId: 'burn-note',
          destinationDomain: 0,
          phase: 'confirmed',
          withdrawal: { id: '166c8fa7-a020-45ac-90ec-739b0a647fa6', revision: 257, status: 'failed' }
        }
      }
    });
    const { container, root } = await renderInto(
      <TransactionSuccess transaction={transaction} onDoneClick={() => {}} />
    );
    try {
      expect(container.textContent).toContain('usdcxBurnTitle');
      expect(container.textContent).toContain('usdcxBurnConfirmed');
      expect(container.textContent).toContain('usdcxPayoutFailed');
      expect(container.textContent).not.toContain('usdcxCircleWithdrawalNotice');
    } finally {
      act(() => root.unmount());
    }
  });

  it('reports payoutDelayed for a confirmed USDCx burn past the delay threshold', async () => {
    const transaction = baseTransaction({
      type: 'bridged-send',
      status: 2,
      amount: 1_000_000n,
      completedAt: Math.floor(Date.now() / 1000) - 8 * 60 * 60,
      extraInputs: {
        provider: 'usdcx',
        destinationAddress: '0x1111111111111111111111111111111111111111',
        destinationNetwork: 11155111,
        usdcxBurn: {
          noteId: '0x' + '1'.repeat(64),
          destinationDomain: 0,
          phase: 'confirmed'
        }
      }
    });
    const { container, root } = await renderInto(
      <TransactionSuccess transaction={transaction} onDoneClick={() => {}} />
    );
    try {
      expect(container.textContent).toContain('usdcxBurnTitle');
      expect(container.textContent).toContain('usdcxBurnConfirmed');
      expect(container.textContent).toContain('usdcxPayoutDelayed');
      expect(container.textContent).toContain('usdcxPayoutVerificationDelayedNotice');
    } finally {
      act(() => root.unmount());
    }
  });

  it('routes SendSuccess and BridgeSuccess tx links through onViewExplorer, omits /account/bridge, and leaves consume noteIds to Activity', async () => {
    mockState.assetsMetadata = { 'faucet-1': { symbol: 'TST', decimals: 6 } };
    const onViewExplorer = jest.fn();
    const consumeTx = baseTransaction({
      type: 'consume',
      status: 2,
      amount: 5_000_000n,
      faucetId: 'faucet-1',
      secondaryAccountId: 'bridge',
      noteIds: ['0xnote111111111111', '0xnote222222222222']
    });
    const { container, root } = await renderInto(
      <TransactionSuccess
        transaction={consumeTx}
        txHash="0xtxhash1234567890"
        onDoneClick={() => {}}
        onViewExplorer={onViewExplorer}
      />
    );
    try {
      expect(container.textContent).toContain('youReceived');
      expect(container.querySelector('a[href*="/account/bridge"]')).toBeNull();
      expect(container.textContent).not.toContain('Transfer IDs');
      const btn = container.querySelector('button[aria-label="viewOnMidenscan"]') as HTMLButtonElement;
      expect(btn).not.toBeNull();
      btn.click();
      expect(onViewExplorer).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
    }

    const onBridgeExplorer = jest.fn();
    const bridgeTx = baseTransaction({
      type: 'bridged-send',
      status: 2,
      amount: 1_000_000n,
      extraInputs: {
        provider: 'usdcx',
        destinationAddress: '0x1111111111111111111111111111111111111111',
        destinationNetwork: 11155111,
        usdcxBurn: { noteId: 'burn-note', destinationDomain: 0, phase: 'confirmed' }
      }
    });
    const bridgeView = await renderInto(
      <TransactionSuccess
        transaction={bridgeTx}
        txHash="0xbridgetx12345678"
        onDoneClick={() => {}}
        onViewExplorer={onBridgeExplorer}
      />
    );
    try {
      const btn = bridgeView.container.querySelector('button[aria-label="viewOnMidenscan"]') as HTMLButtonElement;
      expect(btn).not.toBeNull();
      btn.click();
      expect(onBridgeExplorer).toHaveBeenCalledTimes(1);
      expect(bridgeView.container.querySelector('a[aria-label="viewOnBlockExplorer"]')).toHaveAttribute(
        'href',
        expect.stringContaining('0x1111111111111111111111111111111111111111')
      );
    } finally {
      act(() => bridgeView.root.unmount());
    }

    mockOpenExternalUrl.mockClear();
    const sendTx = baseTransaction({
      type: 'send',
      status: 2,
      amount: 2_000_000n,
      faucetId: 'faucet-1',
      secondaryAccountId: 'mtst1recipient00000000000000000000'
    });
    const sendView = await renderInto(<TransactionSuccess transaction={sendTx} onDoneClick={() => {}} />);
    try {
      const destBtn = sendView.container.querySelector('button[aria-label="viewOnMidenscan"]') as HTMLButtonElement;
      expect(destBtn).not.toBeNull();
      destBtn.click();
      expect(mockOpenExternalUrl).toHaveBeenCalledWith(
        expect.objectContaining({
          url: expect.stringContaining('mtst1recipient00000000000000000000'),
          title: 'Midenscan'
        })
      );
    } finally {
      act(() => sendView.root.unmount());
    }
  });

  it('omits the single-faucet USD caption for multi-asset consume claims', async () => {
    mockState.assetsMetadata = {
      'faucet-1': { symbol: 'AAA', decimals: 6 },
      'faucet-2': { symbol: 'BBB', decimals: 6 }
    };
    mockState.tokenPrices = {
      AAA: { price: 2, change24h: 0, percentageChange24h: 0, kind: 'fixed' }
    };
    const singleConsume = baseTransaction({
      type: 'consume',
      status: 2,
      amount: 5_000_000n,
      faucetId: 'faucet-1',
      assetTotals: [{ faucetId: 'faucet-1', amount: 5_000_000n }]
    });
    const singleView = await renderInto(<TransactionSuccess transaction={singleConsume} onDoneClick={() => {}} />);
    try {
      expect(singleView.container.querySelector('[data-testid="token-usd-value"]')).not.toBeNull();
    } finally {
      act(() => singleView.root.unmount());
    }

    const multiConsume = baseTransaction({
      type: 'consume',
      status: 2,
      amount: 5_000_000n,
      faucetId: 'faucet-1',
      assetTotals: [
        { faucetId: 'faucet-1', amount: 5_000_000n },
        { faucetId: 'faucet-2', amount: 3_000_000n }
      ]
    });
    const { container, root } = await renderInto(
      <TransactionSuccess transaction={multiConsume} onDoneClick={() => {}} />
    );
    try {
      expect(container.textContent).toContain('5 AAA, 3 BBB');
      expect(container.textContent).toContain('Total accepted');
      expect(container.textContent).not.toContain('youReceived');
      expect(container.textContent).not.toContain('$10');
      expect(container.querySelector('[data-testid="token-usd-value"]')).toBeNull();
      expect(container.querySelector('[data-testid="receipt-token-logo"]')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it('renders a Fast route row for an epoch bridged send', async () => {
    mockNativeAssetId = 'faucet-native';
    const { container, root } = await renderInto(
      <TransactionSuccess
        transaction={baseTransaction({
          amount: 100n,
          extraInputs: { destinationAddress: '0xethdest1234', destinationNetwork: 1, provider: 'epoch' }
        })}
        onDoneClick={() => {}}
      />
    );
    // Destination address comes from the bridged inputs.
    expect(container.textContent).toContain('to');
    // Bridge sends carry a Route row: speed and provider.
    expect(container.textContent).toContain('route');
    expect(container.textContent).toContain('fast · bridgeRouteViaEpoch');
    act(() => root.unmount());
  });

  describe('NEAR Intents send receipt', () => {
    const oneClick = (phase: string, extra: Record<string, unknown> = {}) => ({
      direction: 'miden-to-evm',
      phase,
      request: { recipient: 'SoLaNaRecipient' },
      quote: { quote: { amountIn: '962490256881558', amountOut: '19650000', minAmountOut: '19400000' } },
      config: {
        serviceUrl: 'https://one-click.example',
        midenAssets: [],
        chains: [{ id: 'sol', name: 'Solana', addressKind: 'solana', tokens: [] }]
      },
      originAsset: { assetId: 'miden-eth', blockchain: 'miden', symbol: 'ETH', decimals: 18, faucetId: '0xfaucet' },
      destinationAsset: { assetId: 'sol-usdc', blockchain: 'sol', symbol: 'USDC', decimals: 6 },
      ...extra
    });
    const rowOf = (shape: string, tracking: Record<string, unknown>): ITransaction =>
      shape === 'bridged-send'
        ? baseTransaction({
            type: 'bridged-send',
            amount: 962490256881558n,
            faucetId: '0xfaucet',
            secondaryAccountId: 'mm1depositaddress',
            extraInputs: { provider: 'near-intents', destinationAddress: 'SoLaNaRecipient', oneClick: tracking }
          })
        : baseTransaction({
            amount: 962490256881558n,
            faucetId: '0xfaucet',
            secondaryAccountId: 'mm1depositaddress',
            extraInputs: { oneClick: tracking }
          });
    const ctaTitles = (container: HTMLElement) =>
      Array.from(container.querySelectorAll('[data-testid="done-button"]')).map(button =>
        button.getAttribute('data-title')
      );

    it.each(['bridged-send', 'send'])(
      'says it is bridging and Activity follows the delivery, with what arrives, what was sent and the minimum, for a %s row',
      async shape => {
        const { container, root } = await renderInto(
          <TransactionSuccess transaction={rowOf(shape, oneClick('processing'))} onDoneClick={() => {}} />
        );

        expect(container.textContent).toContain('bridging19.65 USDC');
        expect(container.textContent).not.toContain('youBridged');
        expect(container.textContent).toContain('bridgeTrackedInActivity');
        // The sent side comes from the row quote: the wallet has no metadata for the faucet here.
        expect(container.textContent).toMatch(/bridgeYouSentTo_0\.00096\d* ETH_Solana/);
        expect(container.textContent).not.toContain('Unknown');
        expect(container.textContent).toContain('SoLaNaRecipient');
        expect(container.textContent).not.toContain('mm1depositaddress');
        expect(container.textContent).toContain('Solana');
        expect(container.textContent).toContain('19.65 USDC');
        expect(container.textContent).toContain('inProgress');
        // ETH left and USDC arrives: the sent token's logo never stands for the other coin in a row.
        expect(container.querySelectorAll('[data-testid="receipt-token-logo"]')).toHaveLength(1);
        expect(container.textContent).toContain('oneClickMinimumReceived');
        expect(container.textContent).toContain('19.4 USDC');
        expect(container.textContent).not.toContain('nearIntentsYouReceived');
        expect(container.textContent).not.toContain('nearIntentsDestinationTransaction');
        expect(container.textContent).not.toContain('fast');
        expect(ctaTitles(container)).toEqual(['done', 'viewInActivities']);
        act(() => root.unmount());
      }
    );

    it('leads with the amount received once 1Click reports it, and leaves the destination transaction to Activity', async () => {
      const tracking = oneClick('delivered', {
        statusResponse: {
          swapDetails: {
            amountOut: '19700000',
            destinationChainTxHashes: [{ hash: '5xSolanaTxHash00000', explorerUrl: 'https://solscan.io/tx/5x' }]
          }
        }
      });
      const { container, root } = await renderInto(
        <TransactionSuccess transaction={rowOf('bridged-send', tracking)} onDoneClick={() => {}} />
      );

      expect(container.textContent).toContain('youBridged19.7 USDC');
      expect(container.textContent).not.toContain('bridgeTrackedInActivity');
      expect(container.textContent).not.toContain('nearIntentsDestinationTransaction');
      expect(container.textContent).toContain('confirmed');
      expect(container.textContent).not.toContain('oneClickMinimumReceived');
      act(() => root.unmount());
    });

    it.each([
      ['refunded', 'nearIntentsSendRefundedTitle', 'nearIntentsSendRefundedDescription'],
      ['failed', 'nearIntentsSendFailedTitle', 'nearIntentsSendFailedDescription'],
      ['expired', 'nearIntentsSendExpiredTitle', 'nearIntentsSendExpiredDescription']
    ])('keeps the failure title and reason of a row that 1Click already reports %s', async (phase, title, text) => {
      const { container, root } = await renderInto(
        <TransactionSuccess
          transaction={rowOf('bridged-send', oneClick(phase, { error: 'Not enough liquidity' }))}
          onDoneClick={() => {}}
        />
      );

      expect(container.textContent).toContain(title);
      expect(container.textContent).toContain(text);
      expect(container.textContent).toContain('Not enough liquidity');
      // What was sent, and nothing about what would have arrived.
      expect(container.textContent).toMatch(/0\.00096\d* ETH/);
      expect(container.textContent).not.toContain('19.65 USDC');
      expect(container.textContent).not.toContain('youBridged');
      expect(container.textContent).not.toContain('oneClickMinimumReceived');
      expect(container.textContent).toContain(phase === 'expired' ? 'statusExpired' : 'failed');
      act(() => root.unmount());
    });

    it('draws the USDCX logo beside the USDC that arrives', async () => {
      const tracking = oneClick('processing', {
        faucetId: '0xusdcx',
        originAsset: { assetId: 'miden-usdcx', blockchain: 'miden', symbol: 'USDCX', decimals: 6 }
      });
      const { container, root } = await renderInto(
        <TransactionSuccess transaction={rowOf('bridged-send', tracking)} onDoneClick={() => {}} />
      );

      expect(container.querySelector('[data-faucet-id="0xusdcx"]')).not.toBeNull();
      act(() => root.unmount());
    });
  });

  it('renders a Slow route row for an agglayer bridged send', async () => {
    const { container, root } = await renderInto(
      <TransactionSuccess
        transaction={baseTransaction({
          amount: 100n,
          extraInputs: { destinationAddress: '0xethdest1234', destinationNetwork: 1, provider: 'agglayer' }
        })}
        onDoneClick={() => {}}
      />
    );
    expect(container.textContent).toContain('slow · bridgeRouteViaAgglayer');
    act(() => root.unmount());
  });

  it('names the NEAR Intents route, with destinationAddress, for a near-intents bridged send', async () => {
    const { container, root } = await renderInto(
      <TransactionSuccess
        transaction={baseTransaction({
          type: 'bridged-send',
          amount: 100n,
          secondaryAccountId: 'mtst1depositaddr',
          extraInputs: {
            destinationAddress: 'So1anaRecipient11111111111111111111111111111',
            destinationNetwork: -1,
            destinationChain: { id: 'sol', name: 'Solana' },
            provider: 'near-intents'
          }
        })}
        onDoneClick={() => {}}
      />
    );
    expect(container.textContent).toContain('route');
    expect(container.textContent).toContain('bridgeRouteNearIntents');
    expect(container.textContent).toContain('toSo1anaR...1111');
    expect(container.textContent).not.toContain('mtst1depositaddr');
    expect(container.textContent).not.toContain('bridgeRouteViaAgglayer');
    act(() => root.unmount());
  });

  it('renders the Guardian rotation view (not the generic fallback) for a switch-guardian tx', async () => {
    const { container, root } = await renderInto(
      <TransactionSuccess
        transaction={baseTransaction({
          type: 'switch-guardian',
          extraInputs: {
            previousGuardianEndpoint: 'https://guardian-testnet.openzeppelin.com',
            newGuardianEndpoint: 'https://guardian-testnet.kodax.com'
          }
        })}
        onDoneClick={() => {}}
      />
    );

    // The dedicated switch-guardian success view is rendered, naming both
    // operators in its previous → new transition line (the mocked display-name
    // helper renders `guardian(<endpoint>)`).
    expect(container.textContent).toContain('guardianSwitchSuccessTitle');
    expect(container.textContent).toContain('guardian(https://guardian-testnet.openzeppelin.com)');
    expect(container.textContent).toContain('guardian(https://guardian-testnet.kodax.com)');
    // NOT the generic SendSuccess fallback.
    expect(container.textContent).not.toContain('Transaction complete!');

    act(() => root.unmount());
  });

  it.each([
    ['undefined extraInputs', undefined],
    ['string extraInputs', 'not-an-object'],
    ['number extraInputs', 5],
    ['object missing destinationAddress', {}],
    ['destinationAddress not a string', { destinationAddress: 123, destinationNetwork: 1, provider: 'epoch' }],
    ['destinationNetwork not a number', { destinationAddress: '0x', destinationNetwork: 'x', provider: 'epoch' }],
    ['unknown provider', { destinationAddress: '0x', destinationNetwork: 1, provider: 'other' }]
  ])('does not treat %s as a bridged send', async (_label, extraInputs) => {
    const { container, root } = await renderInto(
      <TransactionSuccess transaction={baseTransaction({ amount: 100n, extraInputs })} onDoneClick={() => {}} />
    );
    // The same strings the positive cases above assert. The previous three —
    // 'Arriving on Ethereum', 'FAST', 'SLOW' — appear in no receipt at all (the
    // first only in a comment, and the speed copy is 'Fast'/'Slow'), so this case
    // held even when the guard was reduced to `typeof value === 'object'` and
    // every input below rendered as a bridged send.
    expect(container.textContent).not.toContain('Route');
    expect(container.textContent).not.toContain('Via Epoch');
    expect(container.textContent).not.toContain('Fast');
    expect(container.textContent).not.toContain('Slow');
    act(() => root.unmount());
  });

  it.each([
    ['consume', baseTransaction({ type: 'consume' }), 'receive'],
    ['send', baseTransaction({ type: 'send' }), 'send'],
    [
      'bridged-send',
      baseTransaction({
        type: 'bridged-send',
        extraInputs: { destinationAddress: '0xethdest1234', destinationNetwork: 1, provider: 'agglayer' }
      }),
      'send'
    ],
    ['earn-deposit', baseTransaction({ type: 'earn-deposit' }), 'earn'],
    ['swap', baseTransaction({ type: 'swap' }), 'swap'],
    ['switch-guardian', baseTransaction({ type: 'switch-guardian' }), 'brand']
  ])("draws the %s receipt's Done in its flow colour", async (_type, transaction, accent) => {
    const { container, root } = await renderInto(
      <TransactionSuccess transaction={transaction} onDoneClick={() => {}} />
    );

    expect(container.querySelector('[data-testid="done-button"][data-title="done"]')).toHaveAttribute(
      'data-accent',
      accent
    );
    act(() => root.unmount());
  });

  it('invokes onDoneClick from both the Done button and the header close', async () => {
    const onDoneClick = jest.fn();
    const { container, root } = await renderInto(
      <TransactionSuccess transaction={baseTransaction()} onDoneClick={onDoneClick} />
    );

    const doneButton = container.querySelector('[data-testid="done-button"]') as HTMLButtonElement;
    act(() => doneButton.click());
    expect(onDoneClick).toHaveBeenCalledTimes(1);

    const closeButton = container.querySelector('[data-testid="flow-close"]') as HTMLButtonElement;
    act(() => closeButton.click());
    expect(onDoneClick).toHaveBeenCalledTimes(2);

    act(() => root.unmount());
  });

  it('quantifies a faucet-less receipt from authoritative MIDEN metadata', async () => {
    mockNativeAssetId = 'faucet-native';
    const { container, root } = await renderInto(
      <TransactionSuccess transaction={baseTransaction({ amount: 3n })} onDoneClick={() => {}} />
    );
    expect(container.textContent).toContain('3 MIDEN');
    act(() => root.unmount());
  });

  it('withholds a faucet-less receipt quantity before the native scale is resolved', async () => {
    const { container, root } = await renderInto(
      <TransactionSuccess transaction={baseTransaction({ amount: 3n })} onDoneClick={() => {}} />
    );
    expect(container.textContent).toContain('Payment sent!');
    expect(container.textContent).not.toContain('3');
    expect(container.textContent).not.toContain('Total Paid');
    act(() => root.unmount());
  });

  // A NAMED faucet the store cannot resolve is a different case: there is no
  // trustworthy scale for it, and borrowing MIDEN's would misreport the amount.
  it('handles an undefined assetsMetadata store slice without throwing', async () => {
    mockState.assetsMetadata = undefined;
    const { container, root } = await renderInto(
      <TransactionSuccess transaction={baseTransaction({ amount: 9n, faucetId: 'faucet-x' })} onDoneClick={() => {}} />
    );
    // The quantity is withheld entirely — not relabelled. Asserting the absence
    // of "9 MIDEN" alone would still pass if the receipt printed "9 Unknown",
    // which is the same invented number under a different name.
    expect(container.textContent).toContain('Payment sent!');
    expect(container.textContent).not.toContain('9');
    act(() => root.unmount());
  });

  it('quantifies a metadata-confirmed native faucet even with an empty store', async () => {
    mockState.assetsMetadata = {};
    mockNativeAssetId = 'faucet-native';
    const { container, root } = await renderInto(
      <TransactionSuccess
        transaction={baseTransaction({ amount: 9n, faucetId: 'faucet-native' })}
        onDoneClick={() => {}}
      />
    );
    expect(container.textContent).toContain('9 MIDEN');
    act(() => root.unmount());
  });

  it('routes a register-name row to the Miden Name receipt with a "View status" action', async () => {
    const { container, root } = await renderInto(
      <TransactionSuccess
        transaction={baseTransaction({
          id: 'reg-1',
          type: 'register-name',
          amount: 20000000n,
          faucetId: 'faucet-miden',
          secondaryAccountId: 'mtst1registry',
          extraInputs: { label: 'alice', phase: 'submitted' }
        })}
        txHash="0xabcdef1234567890"
        onDoneClick={() => {}}
      />
    );

    expect(container.textContent).toContain('midenNameStepRequestSent');
    expect(container.textContent).toContain('midenNameReceiptName');
    expect(container.textContent).toContain('alice.miden');
    expect(container.textContent).toContain('20 USDCX');
    expect(container.textContent).toContain('Transaction ID');
    expect(container.textContent).not.toContain('Payment sent!');

    const viewStatus = Array.from(container.querySelectorAll('[data-testid="done-button"]')).find(
      button => button.getAttribute('data-title') === 'midenNameViewStatus'
    );
    expect(viewStatus).toBeDefined();
    act(() => {
      viewStatus?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(mockNavigate).toHaveBeenCalledWith('/miden-name/status/reg-1');

    act(() => root.unmount());
  });

  const feeLogoReceiptCases: [string, ITransaction][] = [
    ['send', baseTransaction({ type: 'send', amount: 3n, faucetId: 'faucet-send', feeAmount: 100n })],
    [
      'bridged-send',
      baseTransaction({
        type: 'bridged-send',
        amount: 3n,
        faucetId: 'faucet-bridge',
        feeAmount: 100n,
        extraInputs: { destinationAddress: '0xethdest1234', destinationNetwork: 1, provider: 'epoch' }
      })
    ],
    [
      'register-name',
      baseTransaction({
        id: 'reg-fee',
        type: 'register-name',
        amount: 20000000n,
        faucetId: 'faucet-miden',
        feeAmount: 100n,
        extraInputs: { label: 'alice', phase: 'submitted' }
      })
    ]
  ];

  it.each(feeLogoReceiptCases)(
    'falls back to nativeFaucetId on %s networkFee logo when feeFaucetId is absent',
    async (_label, tx) => {
      mockNativeAssetId = 'faucet-native';
      const { container, root } = await renderInto(<TransactionSuccess transaction={tx} onDoneClick={() => {}} />);

      const logos = Array.from(container.querySelectorAll('[data-testid="receipt-token-logo"]')).map(el =>
        el.getAttribute('data-faucet-id')
      );
      expect(logos).toContain('faucet-native');
      expect(logos).not.toContain('');
      act(() => root.unmount());
    }
  );

  it.each(feeLogoReceiptCases)(
    'omits the networkFee logo on %s when unresolved and populates it once nativeFaucetId resolves',
    async (_label, tx) => {
      mockNativeAssetId = null;
      mockState.assetsMetadata = { '': { symbol: 'MIDEN', decimals: 6 } };
      const { container, root } = await renderInto(<TransactionSuccess transaction={tx} onDoneClick={() => {}} />);

      expect(container.textContent).toContain('networkFee');
      expect(container.textContent).toContain('0.0001 MIDEN');
      const unresolvedLogos = Array.from(container.querySelectorAll('[data-testid="receipt-token-logo"]')).map(el =>
        el.getAttribute('data-faucet-id')
      );
      expect(unresolvedLogos).not.toContain('');
      expect(unresolvedLogos).not.toContain('faucet-native');

      mockNativeAssetId = 'faucet-native';
      await act(async () => {
        root.render(<TransactionSuccess transaction={tx} onDoneClick={() => {}} />);
      });
      const resolvedLogos = Array.from(container.querySelectorAll('[data-testid="receipt-token-logo"]')).map(el =>
        el.getAttribute('data-faucet-id')
      );
      expect(resolvedLogos).toContain('faucet-native');
      act(() => root.unmount());
    }
  );

  it.each(['perps', 'predictions'] as const)(
    'routes %s market deposit transactions to MarketDepositSuccess with receipt rows and venue navigation',
    async venue => {
      mockNavigate.mockClear();
      mockOpenExternalUrl.mockClear();
      const onDoneClick = jest.fn();
      const onViewExplorer = jest.fn();
      const { container, root } = await renderInto(
        <TransactionSuccess
          transaction={baseTransaction({
            id: `mkt-${venue}`,
            type: 'bridged-send',
            status: ITransactionStatus.Completed,
            amount: 50_000_000n,
            extraInputs: {
              provider: venue === 'perps' ? 'near-intents' : 'usdcx',
              marketDeposit: {
                venue,
                transferId: `tr-${venue}`,
                burnerIndex: 0,
                burnerAddress: '0x1111111111111111111111111111111111111111',
                rail: venue === 'perps' ? 'near-intents' : 'usdcx-cctp',
                amountUsd: '50',
                expectedNetUsd: '48.75'
              }
            }
          })}
          marketDepositTransfer={{
            status: 'completed',
            expectedNetUsd: '49.10'
          }}
          txHash="0xabcdef1234567890"
          onDoneClick={onDoneClick}
          onViewExplorer={onViewExplorer}
        />
      );

      expect(container.textContent).toContain('Deposit complete!');
      expect(container.textContent).toContain('Your funds are now available on Hyperliquid.');
      expect(container.textContent).toContain('50 USDCx');
      expect(container.textContent).toContain(venue === 'perps' ? 'Perps' : 'Predictions');
      expect(container.textContent).toContain(venue === 'perps' ? 'bridgeRouteNearIntents' : 'usdcxRouteLabel');
      expect(container.textContent).toContain('$50.00');
      expect(container.textContent).toContain('$49.10');
      expect(container.textContent).toContain('Transaction ID');

      const buttons = Array.from(container.querySelectorAll('[data-testid="done-button"]'));
      const doneBtn = buttons.find(btn => btn.getAttribute('data-title') === 'done');
      const activityBtn = buttons.find(btn => btn.getAttribute('data-title') === 'viewInActivities');
      expect(doneBtn).toHaveAttribute('data-accent', venue);
      expect(activityBtn).toBeDefined();

      act(() => {
        doneBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(onDoneClick).toHaveBeenCalledTimes(1);

      act(() => {
        activityBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(mockNavigate).toHaveBeenCalledWith(venue === 'perps' ? '/perps/history' : '/predictions/history');

      act(() => root.unmount());
    }
  );

  it('formats grouped exact USDCx amounts on the MarketDepositSuccess summary pill', async () => {
    const { container, root } = await renderInto(
      <TransactionSuccess
        transaction={baseTransaction({
          id: 'mkt-grouped',
          type: 'bridged-send',
          status: ITransactionStatus.Completed,
          amount: 1_000_500_000n,
          extraInputs: {
            provider: 'near-intents',
            marketDeposit: {
              venue: 'perps',
              transferId: 'tr-grouped',
              burnerIndex: 0,
              burnerAddress: '0x1111111111111111111111111111111111111111',
              rail: 'near-intents',
              amountUsd: '1000.5',
              expectedNetUsd: '999.25'
            }
          }
        })}
        marketDepositTransfer={{ status: 'completed', expectedNetUsd: '999.25' }}
        txHash="0xabcdef1234567890"
        onDoneClick={jest.fn()}
        onViewExplorer={jest.fn()}
      />
    );
    expect(container.textContent).toContain('1,000.5 USDCx');
    act(() => root.unmount());
  });
});
