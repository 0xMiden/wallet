import React from 'react';

import { render, within } from '@testing-library/react';

import { HistoryEntryType, IHistoryEntry } from './IHistoryEntry';
import TransactionIcon, { getTransactionIconBackgroundColor } from './TransactionIcon';
import { bridgeStatusOf, isFaucetRequest, TRANSACTION_COLORS } from './transactionUtils';

// `app/icons/v2` is the real barrel that switches an `IconName` onto one of
// ~100 SVG imports and pulls in `lib/miden-chain/constants`. Replace it with a
// marker `Icon` (exposing the `name`/`size`/`className` props the SWAP branch
// forwards) plus a minimal `IconName` enum, so the SWAP path is assertable
// without the barrel's heavy dependency graph.
jest.mock('app/icons/v2', () => ({
  __esModule: true,
  IconName: { Convert: 'convert', Close: 'close', Earn: 'earn', Key: 'key' },
  Icon: ({ name, size, className }: { name: string; size?: string; className?: string }) => (
    <div data-testid="v2-icon" data-name={name} data-size={size} className={className} />
  )
}));

// `transactionUtils` imports date-fns, i18n and the Miden metadata/native-asset
// stack. Stub it down to the two symbols this component uses: a steerable
// `isFaucetRequest` (drives the faucet branch) and the color constants that
// feed the inline `backgroundColor` styles.
jest.mock('./transactionUtils', () => ({
  __esModule: true,
  bridgeStatusOf: jest.fn(() => 'confirmed'),
  isFaucetRequest: jest.fn(() => false),
  // Faithful to the real one-liner (`entry.earnDepositStatus ?? 'pending'`) so the
  // failed-lending-leg branch is exercised, not stubbed away.
  earnDepositSettlementOf: (entry: { earnDepositStatus?: string }) => entry.earnDepositStatus ?? 'pending',
  TRANSACTION_COLORS: jest.requireActual('./transactionUtils').TRANSACTION_COLORS
}));

const NATIVE_FAUCET = 'miden-native-faucet';

// Only the real `isFaucetRequest` reads it, in the one test that swaps it in.
jest.mock('lib/miden-chain/native-asset', () => ({ getNativeAssetIdSync: () => NATIVE_FAUCET }));

const mockIsFaucetRequest = isFaucetRequest as jest.MockedFunction<typeof isFaucetRequest>;
const mockBridgeStatusOf = bridgeStatusOf as jest.MockedFunction<typeof bridgeStatusOf>;

// The SVG imports (faucet / rotate / receive / send) resolve to the `svg`
// string host element via the jest svgMock, so each renders as a real
// `<svg class="…">` we can query and inspect.
const makeEntry = (overrides: Partial<IHistoryEntry> = {}): IHistoryEntry =>
  ({
    key: 'k1',
    address: 'addr-1',
    timestamp: 0,
    message: 'msg',
    type: HistoryEntryType.CompletedTransaction,
    txType: 'send',
    ...overrides
  }) as IHistoryEntry;

const root = (container: HTMLElement) => container.firstChild as HTMLElement;

beforeEach(() => {
  // Call history must start empty: several tests assert a branch short-circuits
  // *before* reaching `isFaucetRequest` / `bridgeStatusOf`.
  jest.clearAllMocks();
  mockIsFaucetRequest.mockReturnValue(false);
  mockBridgeStatusOf.mockReturnValue('confirmed');
});

describe('TransactionIcon', () => {
  it('draws a trip of a loan with the Earn glyph in the Borrow colour, and its failure as any failure', () => {
    const trip = makeEntry({
      txType: 'bridged-send',
      borrow: { loanId: 'account:0', operationId: 'operation', kind: 'open' }
    });
    const { container, getByTestId, unmount } = render(<TransactionIcon entry={trip} />);
    expect(root(container)).toHaveClass('bg-tx-borrow');
    expect(getByTestId('v2-icon')).toHaveAttribute('data-name', 'earn');
    expect(getTransactionIconBackgroundColor(trip)).toBe('var(--tx-borrow)');
    unmount();

    mockBridgeStatusOf.mockReturnValue('failed');
    const failed = render(<TransactionIcon entry={trip} />);
    expect(root(failed.container)).not.toHaveClass('bg-tx-borrow');
  });

  describe('earn transaction branch', () => {
    it('renders the Earn glyph for an opened position even when its persisted icon is RECEIVE', () => {
      const { container, getByTestId } = render(
        <TransactionIcon entry={makeEntry({ txType: 'earn-deposit', transactionIcon: 'RECEIVE' })} size="lg" />
      );

      expect(root(container)).toHaveClass('w-18', 'h-18', 'rounded-full', 'bg-tx-earn');
      expect(getByTestId('v2-icon')).toHaveAttribute('data-name', 'earn');
      expect(getByTestId('v2-icon')).toHaveAttribute('data-size', 'lg');
    });

    it('renders the failed cross for a failed Smart Withdraw', () => {
      const { container } = render(
        <TransactionIcon entry={makeEntry({ txType: 'earn-withdraw', earnWithdrawPhase: 'failed' })} />
      );

      expect(root(container)).toHaveClass('bg-status-negative');
      expect(container.querySelector('svg')).toBeInTheDocument();
    });

    it('accents earn rows with the earn token and failed withdrawals with red', () => {
      expect(getTransactionIconBackgroundColor(makeEntry({ txType: 'earn-deposit' }))).toBe('var(--tx-earn)');
      expect(
        getTransactionIconBackgroundColor(makeEntry({ txType: 'earn-withdraw', earnWithdrawPhase: 'failed' }))
      ).toBe('var(--status-negative)');
    });

    it('reddens a deposit whose lending leg settled failed (agrees with the Failed chip)', () => {
      // earnDepositStatus 'failed' with a non-FAILED transactionIcon: the Miden collateral
      // note landed but the Sepolia lending leg failed. The accent + glyph must go red so
      // they do not contradict the red "Failed" status chip the activity list renders.
      expect(
        getTransactionIconBackgroundColor(makeEntry({ txType: 'earn-deposit', earnDepositStatus: 'failed' }))
      ).toBe('var(--status-negative)');
      const { container } = render(
        <TransactionIcon entry={makeEntry({ txType: 'earn-deposit', earnDepositStatus: 'failed' })} />
      );
      expect(root(container)).toHaveClass('bg-status-negative');
    });
  });

  it('renders a failed glyph for a terminal bridge failure', () => {
    mockBridgeStatusOf.mockReturnValue('failed');

    const { getByTestId, container } = render(
      <TransactionIcon entry={makeEntry({ txType: 'bridged-send', transactionIcon: 'SEND' })} />
    );

    expect(root(container)).toHaveClass('bg-status-negative');
    expect(getByTestId('v2-icon')).toHaveAttribute('data-name', 'close');
  });

  it('greys an expired NEAR Intents deposit, which is not a failure', () => {
    mockBridgeStatusOf.mockReturnValue('expired');

    const { getByTestId, container } = render(
      <TransactionIcon entry={makeEntry({ txType: 'bridged-receive', bridgeInProvider: 'near-intents' })} />
    );

    expect(root(container)).toHaveClass('bg-tx-other');
    expect(root(container)).not.toHaveClass('bg-status-negative');
    expect(getByTestId('v2-icon')).toHaveAttribute('data-name', 'close');
    expect(getByTestId('v2-icon')).toHaveClass('text-pure-white');
  });

  describe('bridge branch', () => {
    // Every bridge shape — outbound, inbound by txType, and inbound recognised
    // only by its provider stamp — resolves to the same slate swap square.
    it.each([
      ['bridged-send', { txType: 'bridged-send' as const }],
      ['bridged-receive', { txType: 'bridged-receive' as const }],
      ['a provider-stamped row', { bridgeInProvider: 'epoch' as const }]
    ])('renders the slate swap square for %s', (_label, overrides) => {
      const { container } = render(<TransactionIcon entry={makeEntry(overrides)} />);

      const wrapper = root(container);
      expect(wrapper).toHaveClass('rounded-full');
      expect(wrapper).toHaveStyle({ backgroundColor: 'var(--tx-bridge)' });
      expect(wrapper.querySelector('svg')).toHaveClass('w-4.5', 'h-4.5');
    });

    it('sizes the failure cross with the lg Icon', () => {
      mockBridgeStatusOf.mockReturnValue('failed');
      const { getByTestId } = render(<TransactionIcon entry={makeEntry({ txType: 'bridged-send' })} size="lg" />);

      expect(getByTestId('v2-icon')).toHaveAttribute('data-size', 'lg');
      expect(getByTestId('v2-icon')).toHaveClass('text-pure-white');
    });
  });

  describe('guardian operation branch', () => {
    // The detail header draws what the Activity row draws (HistoryView): the Guardian key on the slate.
    it.each([
      ['replace-hot-key', 'replace-hot-key' as const],
      ['switch-guardian', 'switch-guardian' as const],
      ['update-procedure-threshold', 'update-procedure-threshold' as const]
    ])('renders the slate square with the Guardian key for %s, not the receive arrow', (_label, txType) => {
      const { container } = render(
        <TransactionIcon entry={makeEntry({ txType, transactionIcon: 'DEFAULT' })} size="lg" />
      );

      const wrapper = root(container);
      expect(wrapper).toHaveClass('w-18', 'h-18', 'rounded-full');
      expect(wrapper).toHaveStyle({ backgroundColor: 'var(--tx-bridge)' });
      expect(wrapper).not.toHaveStyle({ backgroundColor: TRANSACTION_COLORS.receive });
      expect(wrapper.querySelector('svg')).toBeNull();
      const icon = within(wrapper).getByTestId('v2-icon');
      expect(icon).toHaveAttribute('data-name', 'key');
      expect(icon).toHaveAttribute('data-size', 'lg');
    });

    it('sizes the key glyph for the small row', () => {
      const { getByTestId } = render(
        <TransactionIcon entry={makeEntry({ txType: 'switch-guardian', transactionIcon: 'DEFAULT' })} />
      );

      expect(getByTestId('v2-icon')).toHaveAttribute('data-name', 'key');
      expect(getByTestId('v2-icon')).toHaveAttribute('data-size', 'sm');
    });

    it('renders the failed cross for a failed rotation', () => {
      const { container } = render(
        <TransactionIcon entry={makeEntry({ txType: 'replace-hot-key', transactionIcon: 'FAILED' })} size="lg" />
      );

      const wrapper = root(container);
      expect(wrapper).toHaveClass('bg-status-negative', 'rounded-full');
      expect(wrapper).not.toHaveStyle({ backgroundColor: 'var(--tx-bridge)' });
      expect(wrapper.querySelector('svg')).toHaveClass('w-8', 'h-8');
    });
  });

  describe('cancelled branch', () => {
    it('renders the grey cross and takes precedence over every other branch', () => {
      const { container } = render(
        <TransactionIcon entry={makeEntry({ isCancelled: true, txType: 'bridged-send', transactionIcon: 'FAILED' })} />
      );

      expect(root(container)).toHaveClass('bg-tx-other', 'rounded-full');
      expect(mockBridgeStatusOf).not.toHaveBeenCalled();
    });

    it('renders the FAILED square for a hard transaction failure', () => {
      const { container } = render(<TransactionIcon entry={makeEntry({ transactionIcon: 'FAILED' })} />);

      expect(root(container)).toHaveClass('bg-status-negative', 'rounded-full');
    });

    it('keeps the earn failure cross when the Miden side itself failed', () => {
      const { container } = render(
        <TransactionIcon entry={makeEntry({ txType: 'earn-withdraw', transactionIcon: 'FAILED' })} />
      );

      expect(root(container)).toHaveClass('bg-status-negative');
    });
  });

  describe('unconfirmed branch (#1250)', () => {
    it('renders the pending-tone square ahead of cancelled, failed, bridge and earn', () => {
      const { container } = render(
        <TransactionIcon
          entry={makeEntry({
            isUnconfirmed: true,
            isCancelled: true,
            txType: 'bridged-send',
            transactionIcon: 'FAILED'
          })}
        />
      );

      expect(root(container)).toHaveClass('bg-status-pending', 'rounded-full');
      expect(root(container)).not.toHaveClass('bg-tx-other');
      expect(mockBridgeStatusOf).not.toHaveBeenCalled();
      expect(root(container).querySelector('svg')).toHaveClass('text-pure-white', '[&_path]:fill-pure-white');
    });

    it('does not animate: the row is settled, not literally in flight, unlike the pending spinner', () => {
      const { container } = render(<TransactionIcon entry={makeEntry({ isUnconfirmed: true })} />);

      expect(root(container).querySelector('svg')).not.toHaveClass('animate-spin');
    });
  });

  // The accent feeds both the glyph and the detail-page section dividers, so it
  // has to agree with the glyph branch above for every row shape.
  describe('getTransactionIconBackgroundColor', () => {
    it('greys out a cancelled row ahead of anything else', () => {
      expect(getTransactionIconBackgroundColor(makeEntry({ isCancelled: true, transactionIcon: 'FAILED' }))).toBe(
        'var(--tx-other)'
      );
    });

    it('gives the pending tone to an unconfirmed row ahead of cancelled, failed and bridge', () => {
      expect(
        getTransactionIconBackgroundColor(
          makeEntry({ isUnconfirmed: true, isCancelled: true, txType: 'bridged-send', transactionIcon: 'FAILED' })
        )
      ).toBe('var(--status-pending)');
    });

    it('reddens a hard failure', () => {
      expect(getTransactionIconBackgroundColor(makeEntry({ transactionIcon: 'FAILED' }))).toBe(
        'var(--status-negative)'
      );
    });

    it.each([
      ['bridged-send', { txType: 'bridged-send' as const }],
      ['a provider-stamped row', { bridgeInProvider: 'epoch' as const }]
    ])('uses the slate bridge accent for %s', (_label, overrides) => {
      expect(getTransactionIconBackgroundColor(makeEntry(overrides))).toBe('var(--tx-bridge)');
    });

    it.each([['switch-guardian' as const], ['replace-hot-key' as const], ['update-procedure-threshold' as const]])(
      'gives %s the same slate the activity row paints, not the receive green',
      txType => {
        expect(getTransactionIconBackgroundColor(makeEntry({ txType }))).toBe('var(--tx-bridge)');
      }
    );

    it('reddens a failed bridge', () => {
      mockBridgeStatusOf.mockReturnValue('failed');
      expect(getTransactionIconBackgroundColor(makeEntry({ txType: 'bridged-send' }))).toBe('var(--status-negative)');
    });

    it('greys an expired NEAR Intents deposit', () => {
      mockBridgeStatusOf.mockReturnValue('expired');
      expect(
        getTransactionIconBackgroundColor(makeEntry({ txType: 'bridged-receive', bridgeInProvider: 'near-intents' }))
      ).toBe('var(--tx-other)');
    });

    it('uses the faucet accent for a faucet request', () => {
      mockIsFaucetRequest.mockReturnValue(true);
      expect(getTransactionIconBackgroundColor(makeEntry({ transactionIcon: 'SEND' }))).toBe(TRANSACTION_COLORS.faucet);
    });

    it('uses the faucet accent for a queued faucet claim, whose entry carries no icon', () => {
      mockIsFaucetRequest.mockImplementation(
        jest.requireActual<typeof import('./transactionUtils')>('./transactionUtils').isFaucetRequest
      );
      const claim = makeEntry({
        type: HistoryEntryType.PendingTransaction,
        txType: 'consume',
        faucetId: NATIVE_FAUCET,
        secondaryAddress: NATIVE_FAUCET
      });
      expect(getTransactionIconBackgroundColor(claim)).toBe(TRANSACTION_COLORS.faucet);
    });

    it.each([
      ['SEND', TRANSACTION_COLORS.send],
      ['SWAP', 'var(--tx-swap)'],
      ['RECEIVE', TRANSACTION_COLORS.receive],
      [undefined, TRANSACTION_COLORS.receive]
    ])('maps transactionIcon %s onto its accent', (transactionIcon, expected) => {
      expect(getTransactionIconBackgroundColor(makeEntry({ transactionIcon: transactionIcon as never }))).toBe(
        expected
      );
    });
  });

  describe('pending / processing spinner branch', () => {
    it.each([
      ['PendingTransaction', HistoryEntryType.PendingTransaction],
      ['ProcessingTransaction', HistoryEntryType.ProcessingTransaction]
    ])('renders the spinning PendingIcon (no wrapper) for %s', (_label, type) => {
      const { container } = render(<TransactionIcon entry={makeEntry({ type })} />);

      const svg = root(container);
      expect(svg.tagName.toLowerCase()).toBe('svg');
      // Default size = 'sm' => pending sizing `w-6 h-6`, spin + white icon classes.
      expect(svg).toHaveClass('w-6', 'h-6', 'animate-spin', 'text-pure-white', '[&_path]:fill-pure-white');
      // Pending short-circuits before the faucet check.
      expect(mockIsFaucetRequest).not.toHaveBeenCalled();
    });

    it('uses the lg pending sizing when size="lg"', () => {
      const { container } = render(
        <TransactionIcon entry={makeEntry({ type: HistoryEntryType.PendingTransaction })} size="lg" />
      );

      const svg = root(container);
      expect(svg).toHaveClass('w-8', 'h-8', 'animate-spin');
      expect(svg).not.toHaveClass('w-6', 'h-6');
    });
  });

  describe('faucet-request branch', () => {
    it('renders the faucet circle + FaucetIcon when isFaucetRequest is true (sm)', () => {
      mockIsFaucetRequest.mockReturnValue(true);
      const entry = makeEntry({ transactionIcon: 'RECEIVE' });

      const { container } = render(<TransactionIcon entry={entry} />);

      const wrapper = root(container);
      expect(wrapper.tagName.toLowerCase()).toBe('div');
      expect(wrapper).toHaveClass('w-8.5', 'h-8.5', 'flex', 'items-center', 'justify-center', 'rounded-full');
      expect(wrapper).toHaveStyle({ backgroundColor: TRANSACTION_COLORS.faucet });
      expect(mockIsFaucetRequest).toHaveBeenCalledWith(entry);

      const svg = wrapper.querySelector('svg') as SVGElement;
      expect(svg).toBeInTheDocument();
      // sm icon sizing + white-icon classes.
      expect(svg).toHaveClass('w-4.5', 'h-4.5', 'text-pure-white', '[&_path]:fill-pure-white');
    });

    it('uses the lg container/icon sizing when size="lg"', () => {
      mockIsFaucetRequest.mockReturnValue(true);
      const { container } = render(<TransactionIcon entry={makeEntry()} size="lg" />);

      const wrapper = root(container);
      expect(wrapper).toHaveClass('w-18', 'h-18');
      expect(wrapper.querySelector('svg')).toHaveClass('w-8', 'h-8');
    });

    it('takes precedence over the transactionIcon switch (SEND ignored when faucet)', () => {
      mockIsFaucetRequest.mockReturnValue(true);
      const { container } = render(<TransactionIcon entry={makeEntry({ transactionIcon: 'SEND' })} />);

      // Faucet color, not the send color.
      expect(root(container)).toHaveStyle({ backgroundColor: TRANSACTION_COLORS.faucet });
      expect(root(container)).not.toHaveStyle({ backgroundColor: TRANSACTION_COLORS.send });
    });
  });

  describe('transactionIcon switch', () => {
    it('renders the SEND circle + SendIcon with send color (sendIcon sizing)', () => {
      const { container } = render(<TransactionIcon entry={makeEntry({ transactionIcon: 'SEND' })} />);

      const wrapper = root(container);
      expect(wrapper).toHaveClass('w-8.5', 'h-8.5', 'rounded-full', 'flex', 'items-center', 'justify-center');
      expect(wrapper).toHaveStyle({ backgroundColor: TRANSACTION_COLORS.send });
      // sm sendIcon sizing is `w-3.5 h-3.5`.
      expect(wrapper.querySelector('svg')).toHaveClass('w-3.5', 'h-3.5', 'text-pure-white', '[&_path]:fill-pure-white');
    });

    it('renders the SEND icon at lg sizing (sendIcon w-8 h-8)', () => {
      const { container } = render(<TransactionIcon entry={makeEntry({ transactionIcon: 'SEND' })} size="lg" />);

      expect(root(container)).toHaveClass('w-18', 'h-18');
      expect(root(container).querySelector('svg')).toHaveClass('w-8', 'h-8');
    });

    it('renders the SWAP square + Convert Icon (sm => Icon size "sm")', () => {
      const { getByTestId, container } = render(<TransactionIcon entry={makeEntry({ transactionIcon: 'SWAP' })} />);

      const wrapper = root(container);
      // Swap uses a rounded square with the tx-swap background, not an inline color.
      expect(wrapper).toHaveClass(
        'w-8.5',
        'h-8.5',
        'rounded-full',
        'flex',
        'items-center',
        'justify-center',
        'bg-tx-swap'
      );
      expect(wrapper).not.toHaveAttribute('style');

      const icon = getByTestId('v2-icon');
      expect(icon).toHaveAttribute('data-name', 'convert');
      expect(icon).toHaveAttribute('data-size', 'sm');
      expect(icon).toHaveClass('[&_path]:stroke-pure-white');
    });

    it('maps size="lg" to Icon size "lg" for SWAP', () => {
      const { getByTestId } = render(<TransactionIcon entry={makeEntry({ transactionIcon: 'SWAP' })} size="lg" />);

      expect(getByTestId('v2-icon')).toHaveAttribute('data-size', 'lg');
    });

    it('renders the RECEIVE circle + ReceiveIcon with receive color (icon sizing)', () => {
      const { container } = render(<TransactionIcon entry={makeEntry({ transactionIcon: 'RECEIVE' })} />);

      const wrapper = root(container);
      expect(wrapper).toHaveClass('w-8.5', 'h-8.5', 'rounded-full');
      expect(wrapper).toHaveStyle({ backgroundColor: TRANSACTION_COLORS.receive });
      // RECEIVE uses `config.icon` (w-4.5 h-4.5), unlike SEND's sendIcon.
      expect(wrapper.querySelector('svg')).toHaveClass('w-4.5', 'h-4.5', 'text-pure-white', '[&_path]:fill-pure-white');
    });

    it('falls through to the RECEIVE default when transactionIcon is undefined', () => {
      const { container } = render(<TransactionIcon entry={makeEntry({ transactionIcon: undefined })} />);

      const wrapper = root(container);
      expect(wrapper).toHaveClass('rounded-full');
      expect(wrapper).toHaveStyle({ backgroundColor: TRANSACTION_COLORS.receive });
    });

    it('falls through to the RECEIVE default for an unknown transactionIcon value', () => {
      const { container } = render(
        // Cast: exercise the switch `default` with a value outside the union.
        <TransactionIcon entry={makeEntry({ transactionIcon: 'UNKNOWN' as never })} />
      );

      expect(root(container)).toHaveStyle({ backgroundColor: TRANSACTION_COLORS.receive });
    });
  });
});
