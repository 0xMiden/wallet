import React from 'react';

import { fireEvent, render, screen, within } from '@testing-library/react';

import { ButtonVariant } from 'components/Button';
import { EarnDepositTransaction, ITransactionStatus } from 'lib/miden/db/types';
import { NoteTypeEnum } from 'lib/miden/types';

import { EarnSuccess } from './EarnSuccess';
import type { TransactionSuccessLayoutProps } from './TransactionSuccessLayout';

/**
 * `EarnSuccess` is the routed receipt of a completed `earn-deposit` row, in the layout of its Activity page. These tests
 * read the hero it hands the shared layout, the real rows, and the action wiring. The layout is mocked to capture its
 * props; `react-i18next` returns the caller's `defaultValue`, else the key with its values.
 */

const mockT = (key: string, opts?: { defaultValue?: string; market?: string }) =>
  opts?.defaultValue ?? (opts?.market ? `${key}:${opts.market}` : key);
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT })
}));

jest.mock('components/Button', () => ({
  ButtonVariant: { Primary: 'primary', Secondary: 'secondary', Ghost: 'ghost' }
}));

const mockNavigate = jest.fn();
jest.mock('lib/woozie', () => ({ navigate: (...args: unknown[]) => mockNavigate(...args) }));

jest.mock('lib/miden/metadata', () => ({
  MIDEN_METADATA: { symbol: 'MIDEN', decimals: 6 }
}));

let mockMidenFaucetId: string | null = 'faucet-native';
jest.mock('app/hooks/useMidenFaucetId', () => ({ __esModule: true, default: () => mockMidenFaucetId }));

jest.mock('app/icons/v2', () => ({ Icon: () => null, IconName: { Close: 'close', Earn: 'earn' } }));
jest.mock('app/templates/HashChip', () => ({
  __esModule: true,
  default: ({ hash }: { hash: string }) => <span>{hash}</span>
}));
jest.mock('app/templates/history/TransactionStatus', () => ({
  ExternalLinkValue: ({
    displayValue,
    href,
    onClick
  }: {
    displayValue: React.ReactNode;
    href?: string;
    onClick?: () => void;
  }) => (
    <a data-testid="tx-link" href={href} onClick={onClick}>
      {displayValue}
    </a>
  )
}));
jest.mock('app/templates/history/transactionUtils', () => ({ formatDate: (value: number) => `date:${value}` }));
jest.mock('components/TokenLogo', () => ({
  TokenLogo: ({ faucetId, badge }: { faucetId?: string; badge?: React.ReactNode }) => (
    <span data-testid="token-logo" data-faucet={faucetId}>
      {badge}
    </span>
  )
}));
jest.mock('components/TokenValue', () => ({
  TokenValue: ({ faucetId, children }: { faucetId?: string; children: React.ReactNode }) => (
    <span data-testid="token-value" data-faucet={faucetId}>
      {children}
    </span>
  )
}));
jest.mock('components/ui/DetailCard', () => ({
  DetailRow: ({ label, children }: { label: string; children: React.ReactNode }) => (
    <div data-testid="row" data-label={label}>
      {children}
    </div>
  ),
  DetailDisclosure: () => <div data-testid="disclosure" />
}));
jest.mock('app/templates/history/DetailSection', () => ({
  DetailSection: ({ children }: { children: React.ReactNode }) => <section>{children}</section>
}));
jest.mock('lib/miden-chain/constants', () => ({ getExplorerTxUrl: (hash: string) => `https://explorer/tx/${hash}` }));

// The wallet store only supplies `assetsMetadata`; empty → the USDC fallbacks.
let mockAssetsMetadata:
  | Record<string, { symbol: string; decimals: number; name?: string; scaleIsUnknown?: boolean }>
  | undefined = {};
jest.mock('lib/store', () => ({
  useWalletStore: (selector: (state: { assetsMetadata: unknown }) => unknown) =>
    selector({ assetsMetadata: mockAssetsMetadata })
}));

// The collateral the receipt falls back to comes from the bridge config.
let mockCollateral: { faucetId: string; symbol: string; decimals: number } | null = null;
jest.mock('lib/remote-config/use-feature-availability', () => ({ useBridgeConfigSnapshot: () => ({}) }));
// The vault the document lists for the row's market, if any: none unless a test names one.
let mockListedVault: { name: string } | null = null;
jest.mock('lib/remote-config/values', () => ({
  selectMidenUsdc: () => mockCollateral,
  selectEarnVault: () => mockListedVault
}));

// Captures the last props handed to the shared layout. `mock`-prefixed so
// jest's factory-hoisting allows the out-of-scope reference.
let mockLastLayoutProps: TransactionSuccessLayoutProps | undefined;

jest.mock('./TransactionSuccessLayout', () => ({
  __esModule: true,
  TransactionSuccessLayout: (props: TransactionSuccessLayoutProps) => {
    mockLastLayoutProps = props;
    return (
      <div data-testid="layout">
        <span data-testid="header-title">{props.headerTitle}</span>
        <span data-testid="title">{props.title}</span>
        {props.summary && (
          <div data-testid="hero">
            {props.summary.visual}
            <span data-testid="eyebrow">{props.summary.eyebrow}</span>
            <span data-testid="amount">{props.summary.amount}</span>
            <span data-testid="caption">{props.summary.caption}</span>
          </div>
        )}
        <button data-testid="primary" onClick={props.primaryAction.onClick}>
          {props.primaryAction.label}
        </button>
        {props.secondaryAction && (
          <button data-testid="secondary" onClick={props.secondaryAction.onClick}>
            {props.secondaryAction.label}
          </button>
        )}
        <button data-testid="close" aria-label="close" onClick={props.onClose} />
        {props.children}
      </div>
    );
  },
  // Earn derives its own amount (USDC-denominated), so it reaches the fee through
  // this hook rather than `useReceiptAmount`.
  useReceiptFeeText: () => mockFeeText
}));

let mockFeeText: string | undefined = '0.17 MIDEN';

/** A completed earn-deposit row: 10 USDC (6dp base units) into DUMMY_LENDING. */
const earnDeposit = (epochStatus?: 'pending' | 'confirmed' | 'failed', amount = 10_000_000n) => {
  const row = new EarnDepositTransaction(
    'mtst1sender',
    amount,
    '0x0000000000000000000000000000000000000001',
    'DUMMY_LENDING:11155111:0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69',
    'mtst1faucet',
    { recipientId: 'mtst1allocator', noteType: NoteTypeEnum.Public, recallBlocks: 2000 }
  );
  return Object.assign(row, {
    status: ITransactionStatus.Completed,
    completedAt: 1234,
    extraInputs: { ...row.extraInputs, epochStatus }
  });
};

const labels = () => screen.getAllByTestId('row').map(row => row.getAttribute('data-label'));
const row = (label: string) => screen.getAllByTestId('row').find(item => item.getAttribute('data-label') === label);

describe('EarnSuccess', () => {
  beforeEach(() => {
    mockLastLayoutProps = undefined;
    mockAssetsMetadata = {};
    mockCollateral = { faucetId: 'mtst1faucet', symbol: 'USDC', decimals: 6 };
    mockListedVault = null;
    mockFeeText = '0.17 MIDEN';
    mockMidenFaucetId = 'faucet-native';
    mockNavigate.mockClear();
  });

  // The Miden transaction completes before the market takes the deposit, so only a confirmed leg earns.
  it.each([
    ['confirmed', 'youreEarningOn', 'confirmed', ''],
    ['pending', 'youDeposited', 'pending', ''],
    [undefined, 'youDeposited', 'pending', ''],
    ['failed', 'guardianHistoryEarnDeposit', 'failed', 'transaction']
  ] as const)('leads a deposit whose market leg is %s with %s', (epochStatus, eyebrow, status, header) => {
    render(<EarnSuccess transaction={earnDeposit(epochStatus)} onDoneClick={() => {}} />);

    expect(screen.getByTestId('eyebrow')).toHaveTextContent(eyebrow);
    expect(screen.getByTestId('title')).toHaveTextContent(eyebrow);
    expect(screen.getByTestId('header-title').textContent).toBe(header);
    expect(screen.getByTestId('amount')).toHaveTextContent('10 USDC');
    expect(screen.getByTestId('caption')).toHaveTextContent('earnInMarket:Dummy Lending');
    expect(screen.getByTestId('token-logo')).toHaveAttribute('data-faucet', 'mtst1faucet');
    expect(within(row('status')!).getByRole('status')).toHaveTextContent(status);
  });

  it('shows the amount as typed, the one its Activity page shows', () => {
    render(<EarnSuccess transaction={earnDeposit('confirmed', 10_655_500n)} onDoneClick={() => {}} />);

    expect(screen.getByTestId('amount')).toHaveTextContent('10.6555 USDC');
  });

  // A stored record only outranks the USDC constants when it actually resolved.
  // The unknown-token placeholder is not evidence about this faucet, and its
  // guessed 6 decimals would be applied to a deposit denominated in the
  // collateral token the wallet already knows the scale of.
  it('prefers the USDC constants over an unknown-token placeholder record', () => {
    mockAssetsMetadata = {
      mtst1faucet: { symbol: 'Unknown', name: 'Unknown', decimals: 6, scaleIsUnknown: true }
    };
    render(<EarnSuccess transaction={earnDeposit()} onDoneClick={() => {}} />);

    expect(screen.getByTestId('amount')).toHaveTextContent('10 USDC');
  });

  it('uses the faucet metadata symbol/decimals when present', () => {
    mockAssetsMetadata = { mtst1faucet: { symbol: 'mUSDC', decimals: 4 } };
    render(<EarnSuccess transaction={earnDeposit()} onDoneClick={() => {}} />);

    expect(screen.getByTestId('amount')).toHaveTextContent(/^1,?000 mUSDC$/);
  });

  it('falls back to the symbol of the collateral the config names when the row is that collateral', () => {
    mockCollateral = { faucetId: 'mtst1faucet', symbol: 'tUSDC', decimals: 2 };
    render(<EarnSuccess transaction={earnDeposit()} onDoneClick={() => {}} />);

    expect(screen.getByTestId('amount')).toHaveTextContent(/^100,?000 tUSDC$/);
  });

  it('shows Status, Date, Market, Network fee and Transaction ID, with nothing folded', () => {
    render(<EarnSuccess transaction={earnDeposit()} txHash="0xabcdef" onDoneClick={() => {}} />);

    expect(labels()).toEqual(['status', 'date', 'earnMarketLabel', 'networkFee', 'txIdLabel']);
    expect(row('date')).toHaveTextContent('date:1234');
    expect(row('earnMarketLabel')).toHaveTextContent('Dummy Lending');
    expect(row('networkFee')).toHaveTextContent('0.17 MIDEN');
    expect(screen.getByTestId('tx-link')).toHaveAttribute('href', 'https://explorer/tx/0xabcdef');
    expect(screen.queryByTestId('disclosure')).toBeNull();
  });

  it("opens the transaction with the page's own explorer action when it has one", () => {
    const onViewExplorer = jest.fn();
    render(
      <EarnSuccess
        transaction={earnDeposit()}
        txHash="0xabcdef"
        onDoneClick={() => {}}
        onViewExplorer={onViewExplorer}
      />
    );

    expect(screen.getByTestId('tx-link')).not.toHaveAttribute('href');
    fireEvent.click(screen.getByTestId('tx-link'));
    expect(onViewExplorer).toHaveBeenCalledTimes(1);
  });

  it('draws the logo of the token the fee was paid in, else the native one', () => {
    const { rerender } = render(<EarnSuccess transaction={earnDeposit()} onDoneClick={() => {}} />);
    expect(screen.getByTestId('token-value')).toHaveAttribute('data-faucet', 'faucet-native');

    rerender(
      <EarnSuccess
        transaction={Object.assign(earnDeposit(), { feeFaucetId: 'faucet-explicit' })}
        onDoneClick={() => {}}
      />
    );
    expect(screen.getByTestId('token-value')).toHaveAttribute('data-faucet', 'faucet-explicit');

    mockMidenFaucetId = null;
    rerender(<EarnSuccess transaction={earnDeposit()} onDoneClick={() => {}} />);
    expect(screen.getByTestId('token-value')).not.toHaveAttribute('data-faucet');
  });

  it('names the market as the document lists its vault, when it lists one', () => {
    mockListedVault = { name: 'Dummy Lending USDC' };
    render(<EarnSuccess transaction={earnDeposit()} onDoneClick={() => {}} />);

    expect(row('earnMarketLabel')).toHaveTextContent('Dummy Lending USDC');
    expect(screen.getByTestId('caption')).toHaveTextContent('earnInMarket:Dummy Lending USDC');
  });

  it('omits the fee row on a chain that charges nothing', () => {
    mockFeeText = undefined;
    render(<EarnSuccess transaction={earnDeposit()} txHash="0xabc" onDoneClick={() => {}} />);

    expect(labels()).not.toContain('networkFee');
  });

  it('wires Done to onDoneClick and View Details to the positions route', () => {
    const onDoneClick = jest.fn();
    render(<EarnSuccess transaction={earnDeposit()} onDoneClick={onDoneClick} />);

    expect(mockLastLayoutProps!.primaryAction.variant).toBe(ButtonVariant.Primary);
    expect(mockLastLayoutProps!.secondaryAction!.variant).toBe(ButtonVariant.Secondary);

    fireEvent.click(screen.getByTestId('primary'));
    expect(onDoneClick).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('secondary'));
    expect(mockNavigate).toHaveBeenCalledWith('/earn/positions');

    fireEvent.click(screen.getByTestId('close'));
    expect(onDoneClick).toHaveBeenCalledTimes(2);
  });

  it('keeps the plain check and no rows when the row is missing', () => {
    render(<EarnSuccess onDoneClick={() => {}} />);

    expect(screen.queryByTestId('hero')).toBeNull();
    expect(screen.queryByTestId('row')?.getAttribute('data-label') ?? 'networkFee').toBe('networkFee');
  });

  it('withholds the amount of a deposit whose faucet the config does not name', () => {
    mockCollateral = { faucetId: 'mtst1other', symbol: 'USDC', decimals: 6 };
    render(<EarnSuccess transaction={earnDeposit()} onDoneClick={() => {}} />);

    expect(screen.queryByTestId('hero')).toBeNull();
    expect(row('earnMarketLabel')).toHaveTextContent('Dummy Lending');
  });
});
