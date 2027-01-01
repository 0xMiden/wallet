import React from 'react';

import { act, render, screen, fireEvent, within } from '@testing-library/react';

import { CommandFlowBackProvider, FlowPresentationProvider } from 'components/flow/FlowPresentation';
import type { IEarnWithdrawExtraInputs, ITransaction } from 'lib/miden/db/types';
import { ITransactionStatus } from 'lib/miden/db/types';
import type { AssetMetadata } from 'lib/miden/metadata/types';
import type { NativeAssetChainMetadata } from 'lib/miden-chain/native-asset';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';
import { navigate } from 'lib/woozie';
import { resolveCommandRoute } from 'screens/command/command-routes';
import { CommandWorkbench } from 'screens/command/CommandWorkbench';
import type { TransactionSuccessLayoutProps } from 'screens/generating-transaction/success/TransactionSuccessLayout';

import { EarnWithdrawStatus } from './EarnWithdrawStatus';

let mockRowState: { row?: ITransaction; loaded: boolean; readFailed?: true } = { row: undefined, loaded: false };
let mockSuccessProps: TransactionSuccessLayoutProps | undefined;
let mockRealSuccess = false;
let mockAssetsMetadata: Record<string, AssetMetadata> = {};
let mockNativeMetadata: NativeAssetChainMetadata | null = null;
const mockRowSubscriptionStart = jest.fn();

// Foreign delivery uses the store; native delivery uses resolved chain metadata.
jest.mock('lib/store', () => ({
  useWalletStore: <T,>(selector: (state: { assetsMetadata: Record<string, AssetMetadata> }) => T) =>
    selector({ assetsMetadata: mockAssetsMetadata })
}));

jest.mock('app/hooks/useMidenFaucetId', () => ({
  __esModule: true,
  default: () => 'native-faucet'
}));

jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetIdSync: () => 'native-faucet',
  getNativeAssetMetadataSync: () => mockNativeMetadata
}));

// Real base-unit scaling: the shared `lib/i18n/numbers` manual mock has no `formatBigInt`.
jest.mock('lib/shared/format', () => ({
  formatAmount: (amount: bigint, decimals: number) =>
    jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers').formatBigInt(amount, decimals)
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

jest.mock('app/hooks/useBackWithFallback', () => ({ useBackWithFallback: () => jest.fn() }));
jest.mock('lib/woozie', () => ({
  HistoryAction: jest.requireActual<typeof import('lib/woozie/history')>('lib/woozie/history').HistoryAction,
  useLocation: () => ({ trigger: null, state: null }),
  navigate: jest.fn()
}));

jest.mock('screens/generating-transaction/useTransactionRow', () => ({
  useTransactionRow: (id: string) => {
    React.useEffect(() => {
      mockRowSubscriptionStart(id);
    }, [id]);
    return mockRowState;
  }
}));

jest.mock('components/ui/Spinner', () => ({
  Spinner: () => <div data-testid="spinner" />
}));

jest.mock('components/PageHeader', () => ({
  PageHeader: ({ title, onClose }: { title: string; onClose?: () => void }) => (
    <header>
      {title}
      <button type="button" aria-label="close" onClick={onClose} />
    </header>
  )
}));

jest.mock('components/Button', () => ({
  Button: ({
    children,
    onClick,
    title,
    accent
  }: {
    children?: React.ReactNode;
    onClick?: React.MouseEventHandler<HTMLButtonElement>;
    title?: string;
    accent?: string;
  }) => (
    <button type="button" data-accent={accent} onClick={onClick}>
      {children ?? title}
    </button>
  ),
  ButtonVariant: { Primary: 'Primary', Secondary: 'Secondary' }
}));

jest.mock('lib/remote-config/use-feature-availability', () => ({ useBridgeConfigSnapshot: () => ({}) }));
jest.mock('app/templates/HashChip', () => ({
  __esModule: true,
  default: ({ hash }: { hash: string }) => <span>{hash}</span>
}));
jest.mock('app/templates/history/TransactionStatus', () => ({
  ExternalLinkValue: ({ displayValue, href }: { displayValue: React.ReactNode; href?: string }) => (
    <a href={href}>{displayValue}</a>
  )
}));
jest.mock('components/TokenLogo', () => ({
  TokenLogo: ({ faucetId }: { faucetId?: string }) => <span data-testid="token-logo" data-faucet={faucetId} />
}));

jest.mock('screens/generating-transaction/components', () => ({
  TransactionHeroIcon: ({ state }: { state: string }) => <div data-testid="hero-state">{state}</div>
}));

jest.mock('screens/generating-transaction/TransactionSummaryBadge', () => ({
  earnMarketLabel: (_config: unknown, marketUid: string) => (marketUid.startsWith(':') ? undefined : 'Dummy Lending'),
  // `fillForArrow` surfaced as an attribute: the real badge paints it into an SVG the stub does
  // not draw, and an earn screen handing it the default (the Send blue) is the bug below.
  TransactionSummaryBadge: ({
    lhs,
    rhs,
    fillForArrow
  }: {
    lhs?: React.ReactNode;
    rhs?: React.ReactNode;
    fillForArrow?: string;
  }) => (
    <div data-testid="summary-badge" data-arrow-fill={fillForArrow}>
      {lhs} → {rhs}
    </div>
  )
}));

jest.mock('screens/generating-transaction/success/TransactionSuccessLayout', () => ({
  TransactionSuccessLayout: (props: TransactionSuccessLayoutProps) => {
    mockSuccessProps = props;
    if (mockRealSuccess) {
      const { TransactionSuccessLayout } = jest.requireActual<
        typeof import('screens/generating-transaction/success/TransactionSuccessLayout')
      >('screens/generating-transaction/success/TransactionSuccessLayout');
      return <TransactionSuccessLayout {...props} />;
    }
    return (
      <div data-testid="success-layout">
        <span>{props.headerTitle}</span>
        <h2>{props.title}</h2>
        {props.summary && (
          <div data-testid="hero">
            {props.summary.visual}
            <span data-testid="hero-amount">{props.summary.amount}</span>
            <span data-testid="hero-caption">{props.summary.caption}</span>
          </div>
        )}
        {props.children}
        <button type="button" onClick={props.primaryAction.onClick}>
          {props.primaryAction.label}
        </button>
        {props.secondaryAction && (
          <button type="button" onClick={props.secondaryAction.onClick}>
            {props.secondaryAction.label}
          </button>
        )}
        <button type="button" aria-label="success-close" onClick={props.onClose} />
      </div>
    );
  }
}));

/** The labels of the receipt's rows, in order. */
const rowLabels = () =>
  screen
    .getAllByText(/^(status|error|date|earnMarketLabel|earnWithdrawn|route|networkFee|txIdLabel|moreDetails)$/)
    .map(label => label.textContent);

const makeRow = (extraInputs: IEarnWithdrawExtraInputs, overrides: Partial<ITransaction> = {}): ITransaction => ({
  id: 'withdraw-1',
  type: 'earn-withdraw',
  accountId: 'miden-account',
  amount: 0n,
  faucetId: 'miden-usdc',
  status: ITransactionStatus.Completed,
  initiatedAt: 1,
  completedAt: 1,
  displayMessage: 'Withdrawing from lending',
  displayIcon: 'DEFAULT',
  extraInputs,
  ...overrides
});

const makeInputs = (overrides: Partial<IEarnWithdrawExtraInputs> = {}): IEarnWithdrawExtraInputs => ({
  evmOwner: '0x1111111111111111111111111111111111111111',
  marketUid: 'DUMMY_LENDING:11155111:0xasset',
  destinationFaucetId: 'miden-usdc',
  sourceAmount: '42.2500',
  sourceSymbol: 'USDC',
  phase: 'redeeming',
  ...overrides
});

describe('EarnWithdrawStatus', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRowState = { row: undefined, loaded: false };
    mockSuccessProps = undefined;
    mockRealSuccess = false;
    mockAssetsMetadata = {};
    mockNativeMetadata = null;
  });

  it('keeps a Compact missing-row view unchanged while its first query is pending and after it settles', () => {
    const view = render(<EarnWithdrawStatus txId="withdraw-1" />);
    expect(screen.getByTestId('spinner')).toBeInTheDocument();

    mockRowState = { row: undefined, loaded: true };
    view.rerender(<EarnWithdrawStatus txId="withdraw-1" />);
    expect(screen.getByTestId('spinner')).toBeInTheDocument();
  });

  it('shows a safe exit for an unknown Command Earn operation only after the original row lookup settles', () => {
    const route = resolveCommandRoute('/earn/withdraw-status/missing-id');
    if (!route || route.kind !== 'operation') throw new Error('Earn withdrawal status did not resolve as an operation');
    const view = () => (
      <FlowPresentationProvider value="command">
        <CommandFlowBackProvider>
          <CommandWorkbench route={route} container={document.body}>
            <EarnWithdrawStatus txId={route.id} />
          </CommandWorkbench>
        </CommandFlowBackProvider>
      </FlowPresentationProvider>
    );
    const rendered = render(view());
    expect(screen.getByTestId('spinner')).toBeInTheDocument();
    expect(screen.queryByText('historyDetailsLoadError')).not.toBeInTheDocument();
    expect(mockRowSubscriptionStart).toHaveBeenCalledTimes(1);
    expect(mockRowSubscriptionStart).toHaveBeenCalledWith('missing-id');

    mockRowState = { row: undefined, loaded: true };
    rendered.rerender(view());
    expect(screen.queryByTestId('spinner')).not.toBeInTheDocument();
    expect(screen.getByText('historyDetailsLoadError')).toBeInTheDocument();
    expect(screen.queryByText('missing-id')).not.toBeInTheDocument();
    expect(screen.queryByTestId('summary-badge')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry|submit|withdraw|done|hide/i })).not.toBeInTheDocument();
    expect(mockRowSubscriptionStart).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'viewInActivities' }));
    expect(navigate).toHaveBeenCalledWith('/history');

    mockRowState = { row: makeRow(makeInputs(), { id: route.id }), loaded: true };
    rendered.rerender(view());
    expect(screen.getByText('withdrawalProcessing')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'hide' })).toBeInTheDocument();
    expect(screen.queryByText('historyDetailsLoadError')).not.toBeInTheDocument();
    expect(mockRowSubscriptionStart).toHaveBeenCalledTimes(1);
  });

  it('withholds a stale submitted receipt during a failed row read and restores it after recovery', () => {
    const row = makeRow(makeInputs({ withdrawIntentNonce: 'owner:1' }));
    mockRowState = { row, loaded: true };
    const view = render(<EarnWithdrawStatus txId="withdraw-1" />);
    expect(screen.getByText('earnWithdrawing')).toBeInTheDocument();

    mockRowState = { row, loaded: true, readFailed: true };
    view.rerender(<EarnWithdrawStatus txId="withdraw-1" />);
    expect(screen.getByText('historyDetailsLoadError')).toBeInTheDocument();
    expect(screen.queryByText('earnWithdrawing')).not.toBeInTheDocument();

    mockRowState = { row, loaded: true };
    view.rerender(<EarnWithdrawStatus txId="withdraw-1" />);
    expect(screen.getByText('earnWithdrawing')).toBeInTheDocument();
  });

  it('shows the processing state before the intent is submitted', () => {
    mockRowState = { row: makeRow(makeInputs()), loaded: true };
    render(<EarnWithdrawStatus txId="withdraw-1" />);

    expect(screen.getByText('withdrawalProcessing')).toBeInTheDocument();
    expect(screen.getByText('withdrawalProcessingDescription')).toBeInTheDocument();
    expect(screen.getByTestId('hero-state')).toHaveTextContent('processing');
    expect(screen.getByTestId('summary-badge')).toHaveTextContent('42.25 USDC → Miden');
    // A withdraw is an earn row wherever it is drawn, so its arrow is the earn slate its icon
    // takes in Activity — not the badge's default, which is the Send flow's blue.
    expect(screen.getByTestId('summary-badge')).toHaveAttribute('data-arrow-fill', 'var(--tx-earn)');

    expect(screen.getByRole('button', { name: 'hide' })).toHaveAttribute('data-accent', 'earn');
    fireEvent.click(screen.getByRole('button', { name: 'hide' }));
    expect(navigate).toHaveBeenCalledWith('/');
  });

  it('shows a failed intent and its recorded error', () => {
    mockRowState = {
      row: makeRow(makeInputs({ phase: 'failed', error: 'solver rejected the intent' })),
      loaded: true
    };
    render(<EarnWithdrawStatus txId="withdraw-1" />);

    expect(screen.getByText('withdrawalFailed')).toBeInTheDocument();
    expect(screen.getByText('solver rejected the intent')).toBeInTheDocument();
    expect(screen.getByTestId('hero-state')).toHaveTextContent('failed');

    expect(screen.getByRole('button', { name: 'done' })).toHaveAttribute('data-accent', 'earn');
    fireEvent.click(screen.getByRole('button', { name: 'done' }));
    expect(navigate).toHaveBeenCalledWith('/');
  });

  // #1469, as on the bridge screen this one mirrors: a raw error's unbreakable token must wrap inside
  // the centred column instead of widening it past the page margin.
  it('wraps a recorded error with an unbreakable token', () => {
    const error = `execution reverted: 0x${'ab'.repeat(100)}`;
    mockRowState = { row: makeRow(makeInputs({ phase: 'failed', error })), loaded: true };
    render(<EarnWithdrawStatus txId="withdraw-1" />);

    expect(screen.getByText(error)).toHaveClass('w-full', 'wrap-anywhere', 'select-text');
  });

  it('falls back to the generic transaction error for an unstamped failure', () => {
    mockRowState = { row: makeRow(makeInputs({ phase: 'failed' })), loaded: true };
    render(<EarnWithdrawStatus txId="withdraw-1" />);

    expect(screen.getByText('transactionErrorDescription')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'close' }));
    expect(navigate).toHaveBeenCalledWith('/');
  });

  it('pins the processing status action in the outer Command footer', () => {
    mockRowState = { row: makeRow(makeInputs()), loaded: true };
    render(
      <FlowPresentationProvider value="command">
        <CommandFlowBackProvider>
          <CommandWorkbench route={{ kind: 'operation', id: 'withdraw-1' }} container={document.body}>
            <EarnWithdrawStatus txId="withdraw-1" />
          </CommandWorkbench>
        </CommandFlowBackProvider>
      </FlowPresentationProvider>
    );
    const footer = screen.getByTestId('command-footer');
    expect(within(footer).getByRole('button', { name: 'hide' })).toBeEnabled();
    expect(screen.getAllByRole('button', { name: 'hide' })).toHaveLength(1);
    expect(screen.getByTestId('earn-withdraw-status-page').querySelector('[data-slot="footer"]')).toBeNull();
  });

  it('pins a submitted withdrawal receipt in the outer Command footer, without a second action row', () => {
    mockRealSuccess = true;
    mockRowState = { row: makeRow(makeInputs({ withdrawIntentNonce: 'owner:1' })), loaded: true };
    render(
      <FlowPresentationProvider value="command">
        <CommandFlowBackProvider>
          <CommandWorkbench route={{ kind: 'operation', id: 'withdraw-1' }} container={document.body}>
            <EarnWithdrawStatus txId="withdraw-1" />
          </CommandWorkbench>
        </CommandFlowBackProvider>
      </FlowPresentationProvider>
    );
    const footer = screen.getByTestId('command-footer');
    expect(within(footer).getByRole('button', { name: 'done' })).toBeEnabled();
    expect(within(footer).getByRole('button', { name: 'viewInActivities' })).toBeEnabled();
    expect(screen.getAllByRole('button', { name: 'done' })).toHaveLength(1);
    expect(screen.getAllByTestId('command-footer')).toHaveLength(1);
    expect(screen.getByTestId('command-workbench').querySelector('[data-flow-footer]')).toBeNull();
    fireEvent.click(within(footer).getByRole('button', { name: 'done' }));
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('shows a submitted redeeming intent in the success layout', () => {
    mockRowState = {
      row: makeRow(makeInputs({ withdrawIntentNonce: 'owner:1' })),
      loaded: true
    };
    render(<EarnWithdrawStatus txId="withdraw-1" />);

    expect(screen.getByTestId('success-layout')).toBeInTheDocument();
    expect(screen.getByText('earnWithdrawing')).toBeInTheDocument();
    // The status row is a StatusBadge now, so the word is its own element.
    expect(screen.getByTestId('earn-withdraw-status-badge')).toHaveTextContent('earnWithdrawStatusRedeeming');
    expect(mockSuccessProps?.footerDescription).toBe('withdrawalStartedDescription');
    // The receipt is the earn flow's own: its Done is earn (the layout colours its CTA from `accent`).
    expect(mockSuccessProps?.accent).toBe('earn');
    expect(screen.getByTestId('hero-amount').textContent).toBe('42.25 USDC');
    expect(screen.getByTestId('hero-caption')).toHaveTextContent('earnFromMarket');
    expect(screen.getByTestId('token-logo')).toHaveAttribute('data-faucet', 'miden-usdc');

    fireEvent.click(screen.getByRole('button', { name: 'done' }));
    fireEvent.click(screen.getByRole('button', { name: 'viewInActivities' }));
    fireEvent.click(screen.getByRole('button', { name: 'success-close' }));

    expect(navigate).toHaveBeenNthCalledWith(1, '/');
    expect(navigate).toHaveBeenNthCalledWith(2, '/history');
    expect(navigate).toHaveBeenNthCalledWith(3, '/');
  });

  it("names the market's own chain in the route, never a fixed network", () => {
    mockRowState = {
      row: makeRow(
        makeInputs({
          withdrawIntentNonce: 'owner:1',
          marketUid: 'MORPHO_BLUE_D7520AD198B497B6EB75BC690268F4597630DBC12E305E9D4105843BAB36E41D:8453:0xasset'
        })
      ),
      loaded: true
    };
    const { unmount } = render(<EarnWithdrawStatus txId="withdraw-1" />);
    expect(screen.getByText('Base → Miden')).toBeInTheDocument();
    unmount();

    mockRowState = { row: makeRow(makeInputs({ withdrawIntentNonce: 'owner:1' })), loaded: true };
    render(<EarnWithdrawStatus txId="withdraw-2" />);
    expect(screen.getByText('Sepolia → Miden')).toBeInTheDocument();
  });

  it('keeps a saved but unaccepted withdrawal in processing until acceptance arrives', () => {
    mockRowState = {
      row: makeRow(makeInputs({ submissionState: 'prepared', withdrawIntentNonce: '22' })),
      loaded: true
    };
    const { rerender } = render(<EarnWithdrawStatus txId="withdraw-1" />);

    expect(screen.queryByTestId('success-layout')).toBeNull();
    expect(screen.getByText('withdrawalCheckingDescription')).toBeInTheDocument();
    expect(screen.getByTestId('hero-state')).toHaveTextContent('processing');

    mockRowState = {
      row: makeRow(makeInputs({ submissionState: 'accepted', withdrawIntentNonce: '22' })),
      loaded: true
    };
    rerender(<EarnWithdrawStatus txId="withdraw-1" />);
    expect(screen.getByTestId('success-layout')).toBeInTheDocument();
  });

  it("links the settlement transaction to the market chain's explorer and names an unlisted market by its id", () => {
    mockRowState = {
      row: makeRow(makeInputs({ phase: 'delivering', marketUid: ':8453:0xasset', evmTxHash: '0xfeed' })),
      loaded: true
    };
    render(<EarnWithdrawStatus txId="withdraw-1" />);

    expect(screen.getByText('0xfeed').closest('a')).toHaveAttribute('href', 'https://basescan.org/tx/0xfeed');
    expect(screen.getByText(':8453:0xasset')).toBeInTheDocument();
  });

  it('shows no Market or Route row for a market id that names neither', () => {
    mockRowState = { row: makeRow(makeInputs({ phase: 'delivering', marketUid: '' })), loaded: true };
    render(<EarnWithdrawStatus txId="withdraw-1" />);

    expect(rowLabels()).toEqual(['status', 'date']);
  });

  it('shows the delivering status after Epoch settlement', () => {
    mockRowState = { row: makeRow(makeInputs({ phase: 'delivering' })), loaded: true };
    render(<EarnWithdrawStatus txId="withdraw-1" />);

    // The status row is a StatusBadge now, so the word is its own element.
    expect(screen.getByTestId('earn-withdraw-status-badge')).toHaveTextContent('earnWithdrawStatusDelivering');
    // Nothing is credited yet, so it shows what left the market and does not call it withdrawn.
    expect(screen.getByTestId('hero-amount').textContent).toBe('42.25 USDC');
    expect(screen.getByRole('heading', { name: 'earnWithdrawing' })).toBeInTheDocument();
    expect(rowLabels()).not.toContain('earnWithdrawn');
  });

  it('shows the received status after the Miden note is consumed', () => {
    mockRowState = { row: makeRow(makeInputs({ phase: 'received' })), loaded: true };
    render(<EarnWithdrawStatus txId="withdraw-1" />);

    // The status row is a StatusBadge now, so the word is its own element.
    expect(screen.getByTestId('earn-withdraw-status-badge')).toHaveTextContent('received');
    expect(screen.getByRole('heading', { name: 'youWithdrew' })).toBeInTheDocument();
    // The money arrived, so nothing is still being bridged.
    expect(mockSuccessProps?.footerDescription).toBeUndefined();
  });

  // The hero is what the wallet credited, as Activity shows it, and the withdrawn side has its row, rounded down at the asset's precision. Both remainders sit above half, so
  // half-up, round-up and the typed value would each read differently.
  it('leads with the credited amount once received and keeps the withdrawn side as a row', () => {
    mockNativeMetadata = { symbol: 'MIDEN', decimals: 6 };
    mockRowState = {
      row: makeRow(makeInputs({ phase: 'received', sourceAmount: '42.2599' }), {
        amount: 250_127_456n,
        faucetId: 'native-faucet'
      }),
      loaded: true
    };
    render(<EarnWithdrawStatus txId="withdraw-1" />);

    expect(screen.getByTestId('hero-amount').textContent).toBe('250.12 MIDEN');
    expect(rowLabels()).toEqual(['status', 'date', 'earnMarketLabel', 'earnWithdrawn', 'route']);
    expect(screen.getByText('42.25 USDC')).toBeInTheDocument();
  });

  it('keeps the withdrawn side of a native delivery until its scale is known', () => {
    mockRowState = {
      row: makeRow(makeInputs({ phase: 'received' }), { amount: 250_127_456n, faucetId: 'native-faucet' }),
      loaded: true
    };
    render(<EarnWithdrawStatus txId="withdraw-1" />);
    expect(screen.getByTestId('hero-amount').textContent).toBe('42.25 USDC');
  });

  it('scales a credited native USDCX delivery with authoritative eight decimals', () => {
    mockNativeMetadata = { symbol: 'USDCX', decimals: 8 };
    mockRowState = {
      row: makeRow(makeInputs({ phase: 'received' }), { amount: 250_127_456n, faucetId: 'native-faucet' }),
      loaded: true
    };
    render(<EarnWithdrawStatus txId="withdraw-1" />);
    expect(screen.getByTestId('hero-amount').textContent).toBe('2.5 USDCX');
  });

  // A delivered faucet other than the native one resolves only from the store; without it the withdrawn side stays.
  it('reads a delivered non-native faucet from the store once received', () => {
    mockAssetsMetadata = { 'miden-usdc': { symbol: 'USDC', name: 'USDC', decimals: 6 } };
    mockRowState = {
      row: makeRow(makeInputs({ phase: 'received' }), { amount: 250_127_456n, faucetId: 'miden-usdc' }),
      loaded: true
    };
    render(<EarnWithdrawStatus txId="withdraw-1" />);

    expect(screen.getByTestId('hero-amount').textContent).toBe('250.12 USDC');
  });

  // The row's stored output symbol is the bridged source token, not what arrived, so it names nothing here.
  it('keeps the withdrawn side while the delivered faucet scale is unknown', () => {
    mockRowState = {
      row: makeRow(makeInputs({ phase: 'received', outputSymbol: 'USDC' }), {
        amount: 250_123_456n,
        faucetId: 'unresolved-faucet'
      }),
      loaded: true
    };
    render(<EarnWithdrawStatus txId="withdraw-1" />);

    expect(screen.getByTestId('hero-amount').textContent).toBe('42.25 USDC');
  });
});

jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));

describe('user-visible withdrawal failure reports', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.mocked(reportUserVisibleError).mockClear();
  });
  afterEach(() => jest.useRealTimers());

  it.each(['private solver reason 123.45', undefined])(
    'reports a failure watched while mounted once without leaking %s',
    error => {
      mockRowState = { row: undefined, loaded: false };
      const view = render(<EarnWithdrawStatus txId="withdraw-1" />);
      expect(screen.getByTestId('spinner')).toBeInTheDocument();
      mockRowState = { row: makeRow(makeInputs()), loaded: true };
      view.rerender(<EarnWithdrawStatus txId="withdraw-1" />);
      expect(screen.getByText('withdrawalProcessing')).toBeInTheDocument();
      act(() => jest.advanceTimersByTime(1000));
      expect(reportUserVisibleError).not.toHaveBeenCalled();
      mockRowState = {
        row: makeRow(makeInputs({ phase: 'failed', error })),
        loaded: true
      };
      view.rerender(<EarnWithdrawStatus txId="withdraw-1" />);
      expect(screen.getByText(error ?? 'transactionErrorDescription')).toBeInTheDocument();
      act(() => jest.advanceTimersByTime(999));
      expect(reportUserVisibleError).not.toHaveBeenCalled();
      act(() => jest.advanceTimersByTime(1));
      expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([['raw_earn_withdraw_failed', 'status_screen']]);
      view.rerender(<EarnWithdrawStatus txId="withdraw-1" />);
      act(() => jest.advanceTimersByTime(2000));
      expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
    }
  );

  it('does not report a first loaded persisted failure after spinner or after reopening', () => {
    mockRowState = { row: undefined, loaded: false };
    const view = render(<EarnWithdrawStatus txId="withdraw-1" />);
    expect(screen.getByTestId('spinner')).toBeInTheDocument();
    mockRowState = { row: makeRow(makeInputs({ phase: 'failed', error: 'persisted failure' })), loaded: true };
    view.rerender(<EarnWithdrawStatus txId="withdraw-1" />);
    expect(screen.getByText('persisted failure')).toBeInTheDocument();
    act(() => jest.advanceTimersByTime(1000));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    view.unmount();

    mockRowState = { row: undefined, loaded: false };
    const reopened = render(<EarnWithdrawStatus txId="withdraw-1" />);
    expect(screen.getByTestId('spinner')).toBeInTheDocument();
    mockRowState = { row: makeRow(makeInputs({ phase: 'failed', error: 'persisted failure' })), loaded: true };
    reopened.rerender(<EarnWithdrawStatus txId="withdraw-1" />);
    expect(screen.getByText('persisted failure')).toBeInTheDocument();
    act(() => jest.advanceTimersByTime(1000));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it('does not report a persisted failure when opened or reopened', () => {
    mockRowState = { row: makeRow(makeInputs({ phase: 'failed', error: 'old failure' })), loaded: true };
    const view = render(<EarnWithdrawStatus txId="withdraw-1" />);
    act(() => jest.advanceTimersByTime(1000));
    view.unmount();
    render(<EarnWithdrawStatus txId="withdraw-1" />);
    act(() => jest.advanceTimersByTime(1000));
    expect(screen.getByText('old failure')).toBeInTheDocument();
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it.each<IEarnWithdrawExtraInputs['phase']>(['redeeming', 'delivering', 'received'])(
    'does not report the %s progress state',
    phase => {
      mockRowState = { row: makeRow(makeInputs({ phase })), loaded: true };
      render(<EarnWithdrawStatus txId="withdraw-1" />);
      act(() => jest.advanceTimersByTime(1000));
      expect(reportUserVisibleError).not.toHaveBeenCalled();
    }
  );
});
