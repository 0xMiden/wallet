import React from 'react';

import { act, render, screen, fireEvent } from '@testing-library/react';

import { paymentTracking } from 'lib/one-click/testing/payment-tracking';
import { isMobile } from 'lib/platform';

import HistoryItem from './HistoryItem';
import { bridgeRowDisplay, isBridgeInEntry, isFaucetRequest } from './transactionUtils';

// `react-i18next` pulls in the full i18n runtime; stub `useTranslation` so
// `t(key)` echoes `t:<key>` back and we can assert which label branch rendered.
// The mock keeps its interpolation arguments so tests can assert what each label was given.
const mockT = jest.fn((key: string, _options?: Record<string, unknown>) => `t:${key}`);
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT })
}));

// `useAppEnv` reads a module-scoped holder so individual tests can flip
// `compact` (drives the `isMobile() || compact` trim branch) without a provider.
let mockCompact = false;
jest.mock('app/env', () => ({
  useAppEnv: () => ({ compact: mockCompact })
}));

// `lib/platform.isMobile` is the other half of the address-trim branch — a
// steerable jest.fn so each test picks the mobile / desktop path. `isExtension`
// is stubbed too: `./transactionUtils`'s real module (loaded below via
// `jest.requireActual`) pulls in `lib/i18n`, which reads it at import time.
jest.mock('lib/platform', () => ({
  isMobile: jest.fn(() => false),
  isExtension: jest.fn(() => false)
}));

// `AddressShortView` pulls in the real address-truncation util; replace it with
// a marker that surfaces the `address` + `trim` props HistoryItem forwards so we
// can assert the trim decision directly.
jest.mock('app/atoms/AddressShortView', () => ({
  __esModule: true,
  default: ({ address, trim }: { address: string; trim?: boolean }) => (
    <span data-testid="addr" data-trim={String(trim)}>
      {address}
    </span>
  )
}));

// `components/Button` drags in framer-motion / haptics / icon barrels. Replace
// it with a plain <button> that forwards `onClick`, `data-testid` and children,
// and re-export the `ButtonVariant` enum the component references.
jest.mock('components/Button', () => ({
  __esModule: true,
  ButtonVariant: { Primary: 'primary', Secondary: 'secondary', Ghost: 'ghost' },
  Button: ({
    children,
    onClick,
    className,
    variant,
    'data-testid': testId
  }: {
    children?: React.ReactNode;
    onClick?: (e: React.MouseEvent<HTMLButtonElement, MouseEvent>) => void;
    className?: string;
    variant?: string;
    'data-testid'?: string;
  }) => (
    <button type="button" data-testid={testId} data-variant={variant} className={className} onClick={onClick}>
      {children}
    </button>
  )
}));

// `lib/woozie`'s real `Link` depends on the woozie location/history/analytics
// stack. Replace it with a plain anchor that exposes the `to` target so the
// non-explorer navigation branch is assertable.
jest.mock('lib/woozie', () => ({
  Link: ({ to, children }: { to: string; children?: React.ReactNode }) => (
    <span data-testid="woozie-link" data-to={to}>
      {children}
    </span>
  )
}));

// The icon renderer and the swap/faucet utils each import the Miden SDK &
// date-fns; stub them. `isFaucetRequest` is a steerable jest.fn driving the
// title / (unused here) icon faucet branch.
jest.mock('./TransactionIcon', () => ({
  __esModule: true,
  default: ({ entry, size }: { entry: { transactionIcon?: string }; size?: string }) => (
    <div data-testid="tx-icon" data-size={size} data-icon={entry.transactionIcon ?? 'none'} />
  )
}));
jest.mock('./transactionUtils', () => ({
  isFaucetRequest: jest.fn(() => false),
  formatMoneyAmount: jest.requireActual('./transactionUtils').formatMoneyAmount,
  bridgeRowDisplay: jest.fn(),
  bridgeInRowDisplay: jest.requireActual('./transactionUtils').bridgeInRowDisplay,
  nextNearIntentsEntryExpiryAt: jest.requireActual('./transactionUtils').nextNearIntentsEntryExpiryAt,
  bridgeBadgeStatusOf: jest.requireActual('./transactionUtils').bridgeBadgeStatusOf,
  hasOwnBridgeBadge: jest.requireActual('./transactionUtils').hasOwnBridgeBadge,
  isReceiveEntry: jest.requireActual('./transactionUtils').isReceiveEntry,
  isBridgeInEntry: jest.fn(() => false),
  isEarnWithdrawEntry: (entry: { txType?: string }) => entry.txType === 'earn-withdraw',
  earnDepositSettlementOf: (entry: { earnDepositStatus?: string }) => entry.earnDepositStatus ?? 'pending'
}));

const mockIsMobile = isMobile as jest.MockedFunction<typeof isMobile>;
const mockIsFaucetRequest = isFaucetRequest as jest.MockedFunction<typeof isFaucetRequest>;
const mockBridgeRowDisplay = bridgeRowDisplay as jest.MockedFunction<typeof bridgeRowDisplay>;

// Minimal shape — HistoryItem only reads the fields exercised below; the real
// IHistoryEntry type is erased at runtime, so a plain object cast is enough.
type Entry = Record<string, unknown>;

const makeEntry = (overrides: Entry = {}): any => ({
  key: 'k1',
  address: 'addr-1',
  timestamp: 0,
  message: 'Sent tokens',
  type: 1,
  txType: 'send',
  txId: 'tx-123',
  ...overrides
});

/** The HistoryContent root carries `py-4`; grab it to assert border classes. */
const contentRoot = (container: HTMLElement) => container.querySelector('div.py-4') as HTMLElement;

beforeEach(() => {
  mockCompact = false;
  mockT.mockClear();
  mockIsMobile.mockReturnValue(false);
  mockIsFaucetRequest.mockReturnValue(false);
});

describe('HistoryItem', () => {
  it('titles a recovered add-device row as an added device', () => {
    render(
      <HistoryItem entry={makeEntry({ guardianRecovered: true, txType: 'replace-hot-key', hotKeyAdded: true })} />
    );
    expect(screen.getByText('t:guardianHistoryDeviceAdded')).toBeInTheDocument();
    expect(screen.queryByText('t:guardianHistoryDeviceReplaced')).not.toBeInTheDocument();
  });

  it('titles a recovered revocation as a revoked device', () => {
    render(
      <HistoryItem
        entry={makeEntry({
          guardianRecovered: true,
          txType: 'replace-hot-key',
          revokedSignerCommitment: `0x${'ab'.repeat(32)}`
        })}
      />
    );
    expect(screen.getByText('t:deviceRevoked')).toBeInTheDocument();
  });

  it('titles a legacy row with no stored message by its action', () => {
    render(<HistoryItem entry={makeEntry({ message: undefined, txType: 'send' })} />);
    expect(screen.getByText('t:sent')).toBeInTheDocument();
  });

  it('shows an unconfirmed Epoch Receive quote without a positive credit', () => {
    mockCompact = true;
    render(
      <HistoryItem
        entry={makeEntry({
          txType: 'bridged-receive',
          transactionIcon: 'RECEIVE',
          bridgeInProvider: 'epoch',
          bridgeInPhase: 'failed',
          bridgeInWalletReplyUnconfirmed: true,
          isUnconfirmed: true,
          amount: '5',
          token: 'USDC'
        })}
      />
    );

    expect(screen.getByText('t:notConfirmed')).toBeInTheDocument();
    expect(screen.queryByText('+5')).not.toBeInTheDocument();
    expect(screen.getByText('5')).not.toHaveClass('text-positive-tint-ink');
  });

  it('shows a bridge row output under its label', () => {
    jest.mocked(bridgeRowDisplay).mockReturnValue({
      inSymbol: 'USDC',
      outSymbol: 'USDC',
      inLabel: 'Test Epoch USDC',
      outLabel: 'Test Epoch USDC',
      outAmount: '4.98',
      providerLabel: 'Epoch',
      network: 'Sepolia',
      status: 'confirmed'
    });

    render(<HistoryItem entry={makeEntry({ txType: 'bridged-send' })} fullHistory lastEntry={false} />);

    expect(screen.getByText('4.98 Test Epoch USDC')).toBeInTheDocument();
  });

  it('names a trip to a loan and what left Miden, without the route or the loan address', () => {
    jest.mocked(bridgeRowDisplay).mockReturnValue({
      inSymbol: 'ETH',
      outSymbol: 'ETH',
      inLabel: 'ETH',
      outLabel: 'ETH',
      outAmount: '0.49',
      providerLabel: 'Epoch',
      network: 'Base',
      status: 'pending'
    });

    render(
      <HistoryItem
        entry={makeEntry({
          txType: 'bridged-send',
          amount: '0.5',
          secondaryAddress: '0x1111111111111111111111111111111111111111',
          borrow: { loanId: 'account:0', operationId: 'operation', kind: 'open' }
        })}
        fullHistory
      />
    );

    expect(screen.getByText('t:borrowTripEthLocked')).toBeInTheDocument();
    expect(screen.getByText('-0.5 ETH')).toBeInTheDocument();
    expect(screen.queryByText('t:bridgeRowVia')).not.toBeInTheDocument();
    expect(screen.queryByTestId('addr')).not.toBeInTheDocument();
  });

  it('shows a NEAR Intents send with the quoted destination amount, its symbol and the destination chain', () => {
    mockBridgeRowDisplay.mockImplementation(jest.requireActual('./transactionUtils').bridgeRowDisplay);

    render(
      <HistoryItem
        entry={makeEntry({
          txType: 'bridged-send',
          token: 'MUSDC',
          amount: '5',
          bridgeProvider: 'near-intents',
          bridgeDestinationNetwork: -1,
          bridgeDestinationChain: { id: 'sol', name: 'Solana' },
          oneClickTracking: {
            direction: 'miden-to-evm',
            phase: 'processing',
            destinationAsset: { assetId: 'sol-sol', blockchain: 'sol', symbol: 'SOL', decimals: 9 },
            quote: { quote: { amountOutFormatted: '2.5' } }
          }
        })}
        fullHistory
        lastEntry={false}
      />
    );

    expect(screen.getByText('2.5 SOL')).toBeInTheDocument();
    expect(screen.queryByText('5 SOL')).not.toBeInTheDocument();
    expect(screen.getByText('t:bridgeRowTitle')).toBeInTheDocument();
    expect(screen.getByText('t:bridgeRowVia')).toBeInTheDocument();
    expect(mockT).toHaveBeenCalledWith('bridgeRowTitle', { from: 'MUSDC', to: 'SOL' });
    expect(mockT).toHaveBeenCalledWith('bridgeRowVia', { provider: '1Click', network: 'Solana' });
  });

  it('shows no destination amount for a NEAR Intents send without a destination quote', () => {
    mockBridgeRowDisplay.mockImplementation(jest.requireActual('./transactionUtils').bridgeRowDisplay);

    render(
      <HistoryItem
        entry={makeEntry({
          txType: 'bridged-send',
          token: 'MUSDC',
          amount: '5',
          bridgeProvider: 'near-intents',
          bridgeDestinationNetwork: -1,
          bridgeDestinationChain: { id: 'sol', name: 'Solana' },
          bridgeOutputSymbol: 'SOL'
        })}
        fullHistory
        lastEntry={false}
      />
    );

    expect(screen.queryByText(/ SOL$/)).not.toBeInTheDocument();
    expect(screen.getByText('t:bridgeRowTitle')).toBeInTheDocument();
  });

  it.each([
    ['pending', undefined, 't:usdcxBurnPending'],
    ['consuming', undefined, 't:usdcxBurnConsuming'],
    ['confirmed', undefined, 't:usdcxBurnConfirmed'],
    ['confirmed', { balance: '1000000', blockNumber: '42' }, 't:confirmed'],
    ['discarded', undefined, 't:usdcxBurnDiscarded']
  ] as const)('renders a USDCx %s burn with its own title and badge', (phase, destinationBalanceConfirmed, label) => {
    mockBridgeRowDisplay.mockReturnValue({
      inSymbol: 'USDCx',
      outSymbol: 'USDC',
      inLabel: 'Miden USDCx',
      outLabel: 'Sepolia USDC',
      outAmount: '10',
      providerLabel: 'USDCx',
      network: 'Sepolia',
      status: 'pending'
    });

    render(
      <HistoryItem
        entry={makeEntry({
          txType: 'bridged-send',
          bridgeProvider: 'usdcx',
          usdcxBurn: {
            noteId: 'burn-note',
            destinationDomain: 0,
            phase,
            destinationBalanceConfirmed
          }
        })}
      />
    );

    expect(screen.getByText('t:usdcxBurnTitle')).toBeInTheDocument();
    expect(screen.getByText(label)).toBeInTheDocument();
  });

  it('renders the explorer-link (anchor) variant with receive styling, address, amount, token and cancel button', () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    const entry = makeEntry({
      transactionIcon: 'RECEIVE',
      message: 'Received 5 MIDEN',
      secondaryAddress: '0xsender',
      amount: 123n,
      token: 'MIDEN',
      cancel,
      explorerLink: 'https://explorer.example/tx/123'
    });

    const { container } = render(<HistoryItem entry={entry} fullHistory lastEntry={false} className="extra-class" />);

    // Outer wrapper carries the passed className.
    expect(container.firstChild).toHaveClass('w-full', 'text-ink', 'extra-class');

    // Explorer-link branch: a real <a> with the external-link attributes.
    const anchor = container.querySelector('a[href]') as HTMLAnchorElement;
    expect(anchor).toHaveAttribute('href', 'https://explorer.example/tx/123');
    expect(anchor).toHaveAttribute('target', '_blank');
    expect(anchor).toHaveAttribute('rel', 'noreferrer');
    expect(anchor).toHaveAttribute('draggable', 'false');
    expect(screen.queryByTestId('woozie-link')).toBeNull();

    // Icon is forwarded with size="sm".
    const icon = screen.getByTestId('tx-icon');
    expect(icon).toHaveAttribute('data-size', 'sm');
    expect(icon).toHaveAttribute('data-icon', 'RECEIVE');

    // Title falls back to the message (not a faucet request).
    expect(screen.getByText('Received 5 MIDEN')).toBeInTheDocument();

    // isReceive (icon === RECEIVE) => "from" label + trim=false (desktop, not compact).
    expect(screen.getByText(/t:from/)).toBeInTheDocument();
    expect(screen.getByTestId('addr')).toHaveAttribute('data-trim', 'false');
    expect(screen.getByTestId('addr')).toHaveTextContent('0xsender');

    // Positive amount in the positive ink, token symbol.
    const amount = screen.getByText('+123');
    expect(amount).toHaveClass('text-positive-tint-ink');
    expect(screen.getByText('MIDEN')).toBeInTheDocument();

    // Cancel button present with selector testid + label.
    const cancelBtn = screen.getByTestId('Explore/CancelTransaction');
    expect(cancelBtn).toHaveTextContent('t:cancel');

    // fullHistory && !lastEntry => the thin card border; !lastEntry => border-b.
    expect(contentRoot(container)).toHaveClass('border-b', 'border-b-border-card', 'border-b-[0.27px]');
  });

  it('renders the woozie Link variant and omits optional blocks', () => {
    const entry = makeEntry({
      transactionIcon: undefined,
      message: 'Consuming',
      secondaryAddress: undefined,
      amount: undefined,
      token: undefined,
      cancel: undefined,
      explorerLink: undefined,
      txId: 'tx-999'
    });

    const { container } = render(<HistoryItem entry={entry} fullHistory={false} lastEntry />);

    // No explorer link => internal Link to the details route.
    expect(container.querySelector('a[href]')).toBeNull();
    expect(screen.getByTestId('woozie-link')).toHaveAttribute('data-to', '/history-details/tx-999');

    // Title = message.
    expect(screen.getByText('Consuming')).toBeInTheDocument();

    // No secondaryAddress => no address row; no amount => no amount block; no cancel.
    expect(screen.queryByTestId('addr')).toBeNull();
    expect(screen.queryByText(/t:from/)).toBeNull();
    expect(screen.queryByText('+', { exact: false })).toBeNull();
    expect(screen.queryByTestId('Explore/CancelTransaction')).toBeNull();

    // lastEntry => no border-b; fullHistory false => no card border.
    const root = contentRoot(container);
    expect(root).not.toHaveClass('border-b');
    expect(root).not.toHaveClass('border-b-border-card');
  });

  it('renders send styling (negative amount, red) and trims the address on mobile', () => {
    mockIsMobile.mockReturnValue(true);
    const entry = makeEntry({
      transactionIcon: 'SEND',
      message: 'Sent 9 MIDEN',
      secondaryAddress: '0xrecipient',
      amount: 456n,
      token: 'MIDEN',
      explorerLink: undefined
    });

    const { container } = render(<HistoryItem entry={entry} fullHistory={false} lastEntry={false} />);

    // Not receive => "to" label, negative amount, red class.
    expect(screen.getByText(/t:to/)).toBeInTheDocument();
    const amount = screen.getByText('-456');
    expect(amount).toHaveClass('text-negative-tint-ink');
    expect(amount).not.toHaveClass('text-positive-tint-ink');

    // isMobile() true => trim=true.
    expect(screen.getByTestId('addr')).toHaveAttribute('data-trim', 'true');

    // !lastEntry => border-b, but fullHistory false => no card border.
    const root = contentRoot(container);
    expect(root).toHaveClass('border-b');
    expect(root).not.toHaveClass('border-b-border-card');
  });

  it('rounds outgoing amounts up and incoming amounts down', () => {
    const { rerender } = render(
      <HistoryItem entry={makeEntry({ transactionIcon: 'SEND', amount: 1.2345, token: 'MIDEN' })} />
    );

    expect(screen.getByText('-1.24')).toBeInTheDocument();
    rerender(<HistoryItem entry={makeEntry({ transactionIcon: 'RECEIVE', amount: 1.2345, token: 'MIDEN' })} />);

    expect(screen.getByText('+1.23')).toBeInTheDocument();
  });

  it('localizes a failed summary row whose stored message is the English sentinel', () => {
    render(<HistoryItem entry={makeEntry({ message: 'Transaction failed' })} />);
    expect(screen.getByText('t:transactionFailedNotificationTitle')).toBeInTheDocument();
  });

  it('shows the faucet-request title when isFaucetRequest is true', () => {
    mockIsFaucetRequest.mockReturnValue(true);
    const entry = makeEntry({
      transactionIcon: 'RECEIVE',
      message: 'this-message-should-be-ignored',
      explorerLink: 'https://explorer.example/tx/abc'
    });

    render(<HistoryItem entry={entry} />);

    expect(screen.getByText('t:faucetRequest')).toBeInTheDocument();
    expect(screen.queryByText('this-message-should-be-ignored')).toBeNull();
  });

  // A retried claim loses its "Consuming" message (retry clears it), so its in-flight entry
  // reads "Generating transaction" with no icon; it is still a receive (#1102).
  it('reads a faucet claim in flight as received from the faucet', () => {
    mockIsFaucetRequest.mockReturnValue(true);
    const entry = makeEntry({
      transactionIcon: undefined,
      txType: 'consume',
      message: 'Generating transaction',
      secondaryAddress: 'faucet-id',
      amount: 5n,
      token: 'MIDEN'
    });

    render(<HistoryItem entry={entry} />);

    expect(screen.getByText('t:faucetRequest')).toBeInTheDocument();
    expect(screen.getByText(/t:from/)).toBeInTheDocument();
    expect(screen.queryByText(/t:to/)).toBeNull();
    expect(screen.getByText('+5')).toHaveClass('text-positive-tint-ink');
  });

  it('reads an ordinary claim in flight as received from its sender', () => {
    const entry = makeEntry({
      transactionIcon: undefined,
      txType: 'consume',
      message: 'Generating transaction',
      secondaryAddress: 'sender',
      amount: 5n,
      token: 'MIDEN'
    });

    render(<HistoryItem entry={entry} />);

    expect(screen.getByText(/t:from/)).toBeInTheDocument();
    expect(screen.getByText('+5')).toHaveClass('text-positive-tint-ink');
  });

  it('keeps a send in flight reading "to" with a negative amount', () => {
    const entry = makeEntry({
      transactionIcon: undefined,
      txType: 'send',
      message: 'Sending',
      secondaryAddress: 'recipient',
      amount: 5n,
      token: 'MIDEN'
    });

    render(<HistoryItem entry={entry} />);

    expect(screen.getByText(/t:to/)).toBeInTheDocument();
    expect(screen.getByText('-5')).toHaveClass('text-negative-tint-ink');
  });

  it('trims the address when compact even on desktop (compact branch)', () => {
    mockCompact = true; // isMobile() false, compact true => trim true
    const entry = makeEntry({
      transactionIcon: 'SEND',
      secondaryAddress: '0xrecipient'
    });

    render(<HistoryItem entry={entry} />);

    expect(mockIsMobile).toHaveBeenCalled();
    expect(screen.getByTestId('addr')).toHaveAttribute('data-trim', 'true');
  });

  it('cancels the transaction on click, stopping propagation and preventing default', () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    const parentClick = jest.fn();
    const entry = makeEntry({ cancel, explorerLink: 'https://explorer.example/tx/xyz' });

    render(
      <div onClick={parentClick}>
        <HistoryItem entry={entry} />
      </div>
    );

    const cancelBtn = screen.getByTestId('Explore/CancelTransaction');
    fireEvent.click(cancelBtn);

    expect(cancel).toHaveBeenCalledTimes(1);
    // stopPropagation => the wrapping onClick never sees the event.
    expect(parentClick).not.toHaveBeenCalled();
  });

  it('renders the Smart Withdraw summary row with its phase chip and positive amount', () => {
    const entry = makeEntry({
      txType: 'earn-withdraw',
      earnWithdrawPhase: 'delivering',
      amount: 2n,
      token: 'USDC'
    });

    const { container } = render(<HistoryItem entry={entry} />);

    expect(screen.getByText('t:earnWithdrawRowTitle')).toBeInTheDocument();
    expect(screen.getByText('t:earnWithdrawRowVia')).toBeInTheDocument();
    expect(container.textContent).toContain('+2 USDC');
    expect(screen.getByText(/earnWithdrawStatusDelivering/)).toBeInTheDocument();
  });

  it('hides the amount on a failed Smart Withdraw and shows the failed chip', () => {
    const entry = makeEntry({
      txType: 'earn-withdraw',
      earnWithdrawPhase: 'failed',
      amount: 2n,
      token: 'USDC'
    });

    const { container } = render(<HistoryItem entry={entry} />);

    expect(container.textContent).not.toContain('+2 USDC');
    expect(screen.getByText(/t:failed/)).toBeInTheDocument();
  });

  it('applies no card border when fullHistory is true but it is the last entry', () => {
    const entry = makeEntry({ transactionIcon: 'RECEIVE' });

    const { container } = render(<HistoryItem entry={entry} fullHistory lastEntry />);

    const root = contentRoot(container);
    // lastEntry => no border-b; fullHistory && !lastEntry is false => no card border.
    expect(root).not.toHaveClass('border-b');
    expect(root).not.toHaveClass('border-b-border-card');
  });

  // A Smart Deposit's summary row surfaces the Sepolia lending leg while it is
  // still unsettled — the row itself is Completed the moment the Miden
  // collateral note lands, which would otherwise read as fully done.
  it('shows the lending-leg status badge on a pending Smart Deposit', () => {
    const entry = makeEntry({ txType: 'earn-deposit', earnDepositStatus: 'pending', message: 'Depositing' });

    render(<HistoryItem entry={entry} />);

    const chip = screen.getByTestId('earn-deposit-status');
    expect(chip).toHaveTextContent('t:pending');
    expect(chip).toHaveClass('bg-pending-tint', 'text-pending-tint-ink', 'h-5');
  });

  it('defaults an unstamped lending leg to pending', () => {
    render(<HistoryItem entry={makeEntry({ txType: 'earn-deposit', message: 'Depositing' })} />);
    expect(screen.getByTestId('earn-deposit-status')).toHaveTextContent('t:pending');
  });

  it.each(['Deposited to lending', 'Deposited to Earn'])(
    'localizes the completed Earn deposit label stored as %s',
    message => {
      render(<HistoryItem entry={makeEntry({ txType: 'earn-deposit', message, earnDepositStatus: 'confirmed' })} />);
      expect(screen.getByText('t:earnDepositRowTitle')).toBeInTheDocument();
      expect(screen.queryByText(message)).toBeNull();
    }
  );

  it('shows a failed lending leg', () => {
    const entry = makeEntry({ txType: 'earn-deposit', earnDepositStatus: 'failed', message: 'Depositing' });

    render(<HistoryItem entry={entry} />);

    const chip = screen.getByTestId('earn-deposit-status');
    expect(chip).toHaveTextContent('t:failed');
    expect(chip).toHaveClass('bg-negative-tint', 'text-negative-tint-ink');
  });

  it('renders no chip once the lending leg is confirmed', () => {
    const entry = makeEntry({ txType: 'earn-deposit', earnDepositStatus: 'confirmed', message: 'Depositing' });
    render(<HistoryItem entry={entry} />);
    expect(screen.queryByTestId('earn-deposit-status')).toBeNull();
  });

  it('renders no chip on a cancelled or Miden-failed deposit row', () => {
    const cancelled = makeEntry({ txType: 'earn-deposit', isCancelled: true, earnDepositStatus: 'pending' });
    const { unmount } = render(<HistoryItem entry={cancelled} />);
    expect(screen.queryByTestId('earn-deposit-status')).toBeNull();
    unmount();

    const failed = makeEntry({ txType: 'earn-deposit', transactionIcon: 'FAILED', earnDepositStatus: 'pending' });
    render(<HistoryItem entry={failed} />);
    expect(screen.queryByTestId('earn-deposit-status')).toBeNull();
  });

  it('never renders the chip on a non-deposit row', () => {
    render(<HistoryItem entry={makeEntry({ txType: 'send' })} />);
    expect(screen.queryByTestId('earn-deposit-status')).toBeNull();
  });

  // jsdom does not lay out, so these pin the classes that keep a long line inside the row (#1490): each
  // amount column never shrinks and is capped at half the row, so a short amount or badge keeps its width,
  // and a long line clips with an ellipsis inside the cap, in a line box tall enough for descenders
  // (`leading-none` cut them off once the line clipped).
  describe('long amounts and token names', () => {
    const longAmount = 123456789012345678901234567890n;
    const longToken = 'T'.repeat(40);
    const expectCappedColumn = (lines: HTMLElement[]) => {
      for (const line of lines) {
        expect(line).toHaveClass('truncate', 'max-w-full', 'leading-tight');
        expect(line).not.toHaveClass('leading-none');
      }
      const column = lines[0]?.parentElement;
      expect(column).toHaveClass('shrink-0', 'max-w-1/2');
      expect(column).not.toHaveClass('min-w-0');
    };

    it('keeps a send row amount and token inside the row, beside its title', () => {
      const entry = makeEntry({
        transactionIcon: 'SEND',
        message: 'Sent tokens',
        amount: longAmount,
        token: longToken
      });

      render(<HistoryItem entry={entry} />);

      expect(screen.getByText('Sent tokens')).toBeInTheDocument();
      expectCappedColumn([screen.getByText(`-${longAmount}`), screen.getByText(longToken)]);
    });

    it('keeps the From/To label whole and truncates the address beside it', () => {
      const entry = makeEntry({ transactionIcon: 'SEND', secondaryAddress: `0x${'a'.repeat(80)}`, amount: longAmount });

      render(<HistoryItem entry={entry} />);

      const label = screen.getByText(/t:to/);
      expect(label).toHaveClass('shrink-0');
      const address = screen.getByTestId('addr').parentElement;
      expect(address).toHaveClass('min-w-0', 'truncate');
      expect(address).not.toContainElement(label);
    });

    it('keeps a bridge row amount inside the row, beside its title and status', () => {
      jest.mocked(bridgeRowDisplay).mockReturnValue({
        inSymbol: 'USDC',
        outSymbol: 'USDC',
        inLabel: 'USDC',
        outLabel: longToken,
        outAmount: longAmount.toString(),
        providerLabel: 'Epoch',
        network: 'Sepolia',
        status: 'pending'
      });

      render(<HistoryItem entry={makeEntry({ txType: 'bridged-send' })} />);

      expect(screen.getByText('t:bridgeRowTitle')).toBeInTheDocument();
      const line = screen.getByText(`${longAmount} ${longToken}`);
      expect(line).not.toContainElement(screen.getByText('t:pending'));
      expectCappedColumn([line]);
    });

    it('keeps a Smart Withdraw amount inside the row, beside its title and status', () => {
      const entry = makeEntry({
        txType: 'earn-withdraw',
        earnWithdrawPhase: 'delivering',
        amount: longAmount,
        token: longToken
      });

      render(<HistoryItem entry={entry} />);

      expect(screen.getByText('t:earnWithdrawRowTitle')).toBeInTheDocument();
      const line = screen.getByText(`+${longAmount} ${longToken}`);
      expect(line).not.toContainElement(screen.getByText(/earnWithdrawStatusDelivering/));
      expectCappedColumn([line]);
    });
  });
});

describe('HistoryItem for a NEAR Intents deposit into Miden (#2514)', () => {
  const deadline = Date.parse(paymentTracking().fundingDeadline ?? '');
  const deposit = (tracking: Parameters<typeof paymentTracking>[0] = {}) =>
    makeEntry({
      txType: 'bridged-receive',
      token: 'USDCx',
      bridgeInProvider: 'near-intents',
      bridgeInPhase: 'delivering',
      bridgeInOutputAmount: '45.91',
      bridgeInOutputSymbol: 'USDCx',
      bridgeInSourceSymbol: 'USDC',
      oneClickTracking: paymentTracking(tracking)
    });

  beforeEach(() => {
    jest.mocked(isBridgeInEntry).mockImplementation(entry => entry.txType === 'bridged-receive');
  });

  afterEach(() => {
    jest.mocked(isBridgeInEntry).mockImplementation(() => false);
    jest.useRealTimers();
  });

  it('reads Waiting for deposit with its amount before the deadline, then Expired with no amount at the deadline', () => {
    jest.useFakeTimers();
    jest.setSystemTime(deadline - 1_000);

    render(<HistoryItem entry={deposit()} />);

    expect(screen.getByText('t:oneClickStatusPendingDeposit')).toBeInTheDocument();
    expect(screen.getByText('45.91 USDCx')).toBeInTheDocument();

    // No data changes at the deadline: the row's own timer draws it again.
    act(() => {
      jest.advanceTimersByTime(1_000);
    });

    expect(screen.getByText('t:statusExpired')).toBeInTheDocument();
    expect(screen.queryByText('t:oneClickStatusPendingDeposit')).not.toBeInTheDocument();
    expect(screen.queryByText('45.91 USDCx')).not.toBeInTheDocument();
  });

  it('keeps Pending and the amount once 1Click saw the deposit, past the deadline', () => {
    jest.useFakeTimers();
    jest.setSystemTime(deadline + 60_000);

    render(<HistoryItem entry={deposit({ phase: 'processing', providerStatus: 'PROCESSING' })} />);

    expect(screen.getByText('t:pending')).toBeInTheDocument();
    expect(screen.getByText('45.91 USDCx')).toBeInTheDocument();
  });
});
