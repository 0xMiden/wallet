import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { SwapTransaction } from 'lib/miden/db/types';
import { TEST_SWAP_TOKENS, TEST_TOKEN_IETH, TEST_TOKEN_IMIDEN } from 'lib/miden/swap/testing/registry';
import { _setSwapTokensForTest } from 'lib/miden/swap/tokens';
import { NoteTypeEnum } from 'lib/miden/types';

import { SwapSuccess } from './SwapSuccess';

// The testnet document's swap registry, in place of the one the wallet used to compile in.
beforeAll(() => _setSwapTokensForTest(TEST_SWAP_TOKENS));
afterAll(() => _setSwapTokensForTest(undefined));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { amount?: string }) => (opts?.amount ? `${key}:${opts.amount}` : key)
  })
}));

jest.mock('components/Button', () => ({
  ...jest.requireActual('components/Button'),
  Button: ({ title }: { title?: string }) => <button type="button">{title}</button>
}));
// The frame is the flow's; this suite reads what the receipt puts in it.
jest.mock('components/flow/FlowLayout', () => ({
  FlowLayout: ({ children, footer }: { children: React.ReactNode; footer: React.ReactNode }) => (
    <div>
      {children}
      {footer}
    </div>
  )
}));
jest.mock('lib/mobile/useHideNavbarWhileOpen', () => ({ useHideNavbarWhileOpen: () => undefined }));
jest.mock('lib/woozie', () => ({ navigate: jest.fn() }));
jest.mock('lib/store', () => ({
  useWalletStore: (selector: (state: { assetsMetadata: unknown }) => unknown) => selector({ assetsMetadata: {} })
}));
jest.mock('app/hooks/useMidenFaucetId', () => ({ __esModule: true, default: () => null }));
// The testnet document, whose swap tokens name the iETH faucet the labels read.
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => jest.requireActual('lib/epoch/testing/bridge-config').TEST_BRIDGE_CONFIG_SNAPSHOT
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getTestNetworkNameKey: () => 'testnet'
}));

// The pill and the fee row have their own suites; this one reads the reserved-funds sentence.
jest.mock('../TransactionSummaryBadge', () => ({
  ...jest.requireActual('../TransactionSummaryBadge'),
  useTransactionSummaryBadgeContent: () => undefined
}));
jest.mock('./TransactionSuccessLayout', () => ({
  TransactionSuccessLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SuccessSummaryPill: () => null,
  ReceiptRows: () => null,
  useReceiptFeeText: () => undefined
}));

const swapTx = (faucetId: string): SwapTransaction =>
  ({
    id: 'tx-1',
    type: 'swap',
    faucetId,
    amount: 5n * 10n ** 8n,
    extraInputs: { requestedFaucetId: TEST_TOKEN_IMIDEN.faucetId, requestedAmount: 3n }
  }) as unknown as SwapTransaction;

describe('SwapSuccess', () => {
  it('names the registry iETH "Test iETH" in the reserved-funds sentence when iETH is the offered side (#477)', () => {
    render(<SwapSuccess transaction={swapTx(TEST_TOKEN_IETH.faucetId)} onDoneClick={jest.fn()} />);

    expect(screen.getByText(/swapOrderReservedNote:5 Test iETH/)).toBeInTheDocument();
  });

  it('leaves another offered token on its symbol', () => {
    render(<SwapSuccess transaction={swapTx(TEST_TOKEN_IMIDEN.faucetId)} onDoneClick={jest.fn()} />);

    expect(screen.getByText(/swapOrderReservedNote:5 IMIDEN/)).toBeInTheDocument();
  });

  it('rounds the offered amount up as the payment and down as the funds that may come back', () => {
    const transaction = { ...swapTx(TEST_TOKEN_IMIDEN.faucetId), amount: 123456789n };
    render(<SwapSuccess transaction={transaction} onDoneClick={jest.fn()} />);

    expect(screen.getByText('swapPaying').parentElement).toHaveTextContent('1.2346 IMIDEN');
    expect(screen.getByText(/swapOrderReservedNote:1\.2345 IMIDEN/)).toBeInTheDocument();
  });

  it('reads as an order still filling: the headline, an open-order status pill and an estimated receipt', () => {
    render(<SwapSuccess transaction={swapTx(TEST_TOKEN_IMIDEN.faucetId)} onDoneClick={jest.fn()} />);

    expect(screen.getByText('swapOrderCreatedHeadline')).toBeInTheDocument();
    // The Activity-detail Status pill in the order's open state, as the order's Activity page shows it.
    expect(screen.getByTestId('swap-success-status')).toHaveTextContent('orderStatusActive');
    expect(screen.getByText('swapReceivingEstimate')).toBeInTheDocument();
  });

  it('marks a private order with its lock tag in the Order type row', () => {
    const transaction: SwapTransaction = { ...swapTx(TEST_TOKEN_IMIDEN.faucetId), noteType: NoteTypeEnum.Private };
    render(<SwapSuccess transaction={transaction} onDoneClick={jest.fn()} />);

    const row = screen.getByTestId('swap-success-order-type');
    expect(row).toHaveTextContent('swapOrderType');
    expect(row).toHaveTextContent('private');
  });

  it('names an order with no note type as public', () => {
    render(<SwapSuccess transaction={swapTx(TEST_TOKEN_IMIDEN.faucetId)} onDoneClick={jest.fn()} />);

    expect(screen.getByTestId('swap-success-order-type')).toHaveTextContent('public');
  });

  it('renders the txHash without an explorer button when onViewExplorer is undefined', () => {
    render(
      <SwapSuccess
        transaction={swapTx(TEST_TOKEN_IMIDEN.faucetId)}
        txHash="0x1234567890abcdef"
        onDoneClick={jest.fn()}
      />
    );

    expect(screen.getByTestId('swap-success-transaction-id')).toHaveTextContent('0x1234567890abcdef');
    expect(screen.queryByRole('button', { name: 'viewOnMidenscan' })).toBeNull();
  });

  it('renders an explorer button when onViewExplorer is provided', () => {
    const onViewExplorer = jest.fn();
    render(
      <SwapSuccess
        transaction={swapTx(TEST_TOKEN_IMIDEN.faucetId)}
        txHash="0x1234567890abcdef"
        onDoneClick={jest.fn()}
        onViewExplorer={onViewExplorer}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'viewOnMidenscan' }));
    expect(onViewExplorer).toHaveBeenCalledTimes(1);
  });
});
