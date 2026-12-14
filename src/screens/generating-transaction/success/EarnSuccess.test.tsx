import React from 'react';

import { render, screen, fireEvent } from '@testing-library/react';

import { ButtonVariant } from 'components/Button';
import { EarnDepositTransaction } from 'lib/miden/db/types';
import { NoteTypeEnum } from 'lib/miden/types';

import { EarnSuccess } from './EarnSuccess';
import type { ReceiptRow, TransactionSuccessLayoutProps } from './TransactionSuccessLayout';

/**
 * `EarnSuccess` is the routed receipt for a completed `earn-deposit` row: a
 * "{amount} {symbol} ↑ {market}" summary pill plus Market / Total Deposited /
 * Transaction ID rows, all derived from the tracking row. These tests assert
 * the derived strings and the action wiring (Done → onDoneClick, View Details →
 * navigate('/earn/positions'), close → onDoneClick).
 *
 * We mock the shared layout module to (a) keep coverage scoped to
 * `EarnSuccess.tsx` and (b) capture the props/rows it derives. `react-i18next`
 * is mocked to return the caller's `defaultValue` (or the raw key), mirroring
 * the sibling `TransactionSuccess.test.tsx`.
 */

const mockT = (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key;
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT })
}));

// EarnSuccess only needs the `ButtonVariant` enum from this module. Provide the
// real string values so `variant` assertions are meaningful without pulling in
// the full Button component tree.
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
let mockLastRows: ReceiptRow[] | undefined;
let mockLastPill: { lhs?: React.ReactNode; rhs?: React.ReactNode; separator?: React.ReactNode } | undefined;

jest.mock('./TransactionSuccessLayout', () => ({
  __esModule: true,
  TransactionSuccessLayout: (props: TransactionSuccessLayoutProps) => {
    mockLastLayoutProps = props;
    return (
      <div data-testid="layout">
        <span data-testid="header-title">{props.headerTitle}</span>
        <span data-testid="title">{props.title}</span>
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
  SuccessSummaryPill: (props: { lhs?: React.ReactNode; rhs?: React.ReactNode; separator?: React.ReactNode }) => {
    mockLastPill = props;
    return (
      <div data-testid="pill">
        {props.lhs} {props.rhs}
      </div>
    );
  },
  ReceiptRows: ({ rows, surface }: { rows: ReceiptRow[]; surface?: 'fill' | 'outline' }) => {
    mockLastRows = rows;
    return (
      <div data-testid="rows" data-surface={surface}>
        {rows.map(row => (
          <div key={row.label}>{row.value}</div>
        ))}
      </div>
    );
  },
  // Earn derives its own amount (USDC-denominated), so it reaches the fee through
  // this hook rather than `useReceiptAmount`. Returns a value so the fee row is
  // exercised here rather than silently absent.
  useReceiptFeeText: () => mockFeeText
}));

let mockFeeText: string | undefined = '0.17 MIDEN';

/** A completed earn-deposit row: 10 USDC (6dp base units) into DUMMY_LENDING. */
const earnDeposit = () =>
  new EarnDepositTransaction(
    'mtst1sender',
    10_000_000n,
    '0x0000000000000000000000000000000000000001',
    'DUMMY_LENDING:11155111:0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69',
    'mtst1faucet',
    { recipientId: 'mtst1allocator', noteType: NoteTypeEnum.Public, recallBlocks: 2000 }
  );

describe('EarnSuccess', () => {
  beforeEach(() => {
    mockLastLayoutProps = undefined;
    mockLastRows = undefined;
    mockLastPill = undefined;
    mockAssetsMetadata = {};
    mockCollateral = { faucetId: 'mtst1faucet', symbol: 'USDC', decimals: 6 };
    mockNavigate.mockClear();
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

    expect(screen.getByTestId('pill')).toHaveTextContent('10 USDC');
  });

  it('renders the earn title and derives the pill from the row (USDC fallback + market name)', () => {
    render(<EarnSuccess transaction={earnDeposit()} onDoneClick={() => {}} />);

    expect(screen.getByTestId('title')).toHaveTextContent("You're Earning!");
    expect(screen.getByTestId('pill')).toHaveTextContent('10 USDC');
    expect(mockLastPill?.rhs).toBe('Dummy Lending');
    expect(mockLastPill?.separator).toBeTruthy();
  });

  it('uses the faucet metadata symbol/decimals when present', () => {
    mockAssetsMetadata = { mtst1faucet: { symbol: 'mUSDC', decimals: 4 } };
    render(<EarnSuccess transaction={earnDeposit()} onDoneClick={() => {}} />);

    expect(screen.getByTestId('pill')).toHaveTextContent('1000 mUSDC');
  });

  it('builds Market, Total Deposited, Network Fee, and Transaction ID rows', () => {
    render(
      <EarnSuccess
        transaction={earnDeposit()}
        txHash="0xabcdef1234567890"
        onDoneClick={() => {}}
        onViewExplorer={() => {}}
      />
    );

    const labels = (mockLastRows ?? []).map(row => row.label);
    // A deposit pays a network fee like any other transaction and the row records it.
    // This receipt showed none, because it derives its own USDC-denominated amount and
    // so never went through the hook that resolved the fee.
    // `t` is the identity function here, so the fee row asserts on its key.
    expect(labels).toEqual(['Market', 'Total Deposited', 'networkFee', 'Transaction ID']);
    expect(mockLastRows?.[0]?.value).toBe('Dummy Lending');
    expect(screen.getByTestId('rows')).toHaveTextContent('10 USDC');
    expect(mockLastRows?.[2]?.value).toBe('0.17 MIDEN');
    expect(mockLastRows?.[2]?.token).toEqual({ faucetId: 'faucet-native' });

    mockMidenFaucetId = null;
    try {
      const deposit = earnDeposit();
      const onDoneClick = jest.fn();
      const { rerender } = render(<EarnSuccess transaction={deposit} onDoneClick={onDoneClick} />);
      const unresolvedFee = (mockLastRows ?? []).find(row => row.label === 'networkFee');
      expect(unresolvedFee?.token).toBeUndefined();

      mockMidenFaucetId = 'faucet-native';
      rerender(<EarnSuccess transaction={deposit} onDoneClick={onDoneClick} />);
      const resolvedFee = (mockLastRows ?? []).find(row => row.label === 'networkFee');
      expect(resolvedFee?.token).toEqual({ faucetId: 'faucet-native' });

      const withExplicitFee = Object.assign(earnDeposit(), { feeFaucetId: 'faucet-explicit' });
      render(<EarnSuccess transaction={withExplicitFee} onDoneClick={onDoneClick} />);
      const explicitFee = (mockLastRows ?? []).find(row => row.label === 'networkFee');
      expect(explicitFee?.token).toEqual({ faucetId: 'faucet-explicit' });
    } finally {
      mockMidenFaucetId = 'faucet-native';
    }
  });

  it('names the market as the document lists its vault, when it lists one', () => {
    mockListedVault = { name: 'Dummy Lending USDC' };
    try {
      render(<EarnSuccess transaction={earnDeposit()} onDoneClick={() => {}} />);

      expect(mockLastRows?.[0]?.value).toBe('Dummy Lending USDC');
      expect(mockLastPill?.rhs).toBe('Dummy Lending USDC');
    } finally {
      mockListedVault = null;
    }
  });

  it('draws its receipt as the shared flat rows, asking for no card', () => {
    render(<EarnSuccess transaction={earnDeposit()} txHash="0xabc" onDoneClick={() => {}} />);

    expect(screen.getByTestId('rows')).not.toHaveAttribute('data-surface');
  });

  it('omits the fee row on a chain that charges nothing', () => {
    mockFeeText = undefined;
    render(<EarnSuccess transaction={earnDeposit()} txHash="0xabc" onDoneClick={() => {}} />);

    expect((mockLastRows ?? []).map(row => row.label)).not.toContain('networkFee');
    mockFeeText = '0.17 MIDEN';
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

  it('renders no pill sides when the row is missing', () => {
    render(<EarnSuccess onDoneClick={() => {}} />);

    expect(mockLastPill?.lhs).toBeUndefined();
    expect(mockLastPill?.rhs).toBeUndefined();
  });
  it('falls back to the symbol of the collateral the config names when the row is that collateral', () => {
    mockCollateral = { faucetId: 'mtst1faucet', symbol: 'tUSDC', decimals: 2 };
    render(<EarnSuccess transaction={earnDeposit()} onDoneClick={() => {}} />);

    expect(screen.getByTestId('pill')).toHaveTextContent('100000 tUSDC');
  });

  it('withholds the amount of a deposit whose faucet the config does not name', () => {
    mockCollateral = { faucetId: 'mtst1other', symbol: 'USDC', decimals: 6 };
    render(<EarnSuccess transaction={earnDeposit()} onDoneClick={() => {}} />);

    expect(mockLastPill?.lhs).toBeUndefined();
    expect((mockLastRows ?? []).map(row => row.label)).not.toContain('Total Deposited');
  });
});
