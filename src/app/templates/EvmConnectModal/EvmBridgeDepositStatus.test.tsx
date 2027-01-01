import React from 'react';

import { act, render, screen, fireEvent } from '@testing-library/react';

import { TEST_BRIDGE_CONFIG_SNAPSHOT, TEST_MIDEN_USDC_FAUCET } from 'lib/epoch/testing/bridge-config';
import type { IBridgedReceiveExtraInputs, IBridgedReceivePhase, ITransaction } from 'lib/miden/db/types';
import { ITransactionStatus } from 'lib/miden/db/types';
import type { AssetMetadata } from 'lib/miden/metadata/types';
import type { FailedNoteClaim } from 'lib/miden/transaction/failed-claims';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { NO_EXPLORER_CHAIN } from 'lib/walletconnect/testing/chains';

import { EvmBridgeDepositStatus } from './EvmBridgeDepositStatus';

/**
 * Mirrors `EarnWithdrawStatus.test.tsx` - this screen's own processing/failed body moved onto
 * the same `Hero` shape, so it gets the same coverage: processing vs. failed title, and the
 * recorded-error vs. generic-fallback message.
 */

let mockRowState: { row?: ITransaction; loaded: boolean; readFailed?: true } = { row: undefined, loaded: false };
let mockAssetsMetadata: Record<string, AssetMetadata> = {};

// The screen resolves the delivered faucet synchronously from the store, as the transaction badge does.
jest.mock('lib/store', () => ({
  useWalletStore: <T,>(selector: (state: { assetsMetadata: Record<string, AssetMetadata> }) => T) =>
    selector({ assetsMetadata: mockAssetsMetadata })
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

jest.mock('app/hooks/useMidenFaucetId', () => ({
  __esModule: true,
  default: () => 'native-faucet'
}));

// Real base-unit scaling: the shared `lib/i18n/numbers` manual mock has no `formatBigInt`.
jest.mock('lib/shared/format', () => ({
  formatAmount: (amount: bigint, decimals: number) =>
    jest.requireActual<typeof import('lib/i18n/numbers')>('lib/i18n/numbers').formatBigInt(amount, decimals)
}));

let mockTranslatedFallback = false;
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      if (key === 'bridgeWalletReplyUnconfirmed') return 'Check your wallet activity to see what happened.';
      return mockTranslatedFallback && key === 'transactionErrorDescription' ? 'Visible generic bridge failure' : key;
    }
  }),
  Trans: ({ i18nKey, values }: { i18nKey: string; values: Record<string, string> }) => (
    <>{`${i18nKey}: ${Object.values(values).join(' | ')}`}</>
  )
}));

jest.mock('screens/generating-transaction/useTransactionRow', () => ({
  useTransactionRow: () => mockRowState
}));

jest.mock('components/ui/Spinner', () => ({
  Spinner: () => <div data-testid="spinner" />
}));

let mockRelaySponsor = false;
jest.mock('lib/evm-relay/source', () => ({ isRelayAccountAddress: () => mockRelaySponsor }));

const mockNavigate = jest.fn();
jest.mock('lib/woozie', () => ({
  ...jest.requireActual('lib/woozie'),
  navigate: (path: string) => mockNavigate(path)
}));

jest.mock('components/TokenLogo', () => ({
  TokenLogo: ({ faucetId }: { faucetId: string | undefined }) => <span data-testid={`logo-${faucetId}`} />
}));

// The registry's chains, plus one the wallet knows no explorer for.
jest.mock('lib/walletconnect/config', () => {
  const chains = jest.requireActual<typeof import('lib/walletconnect/testing/chains')>(
    'lib/walletconnect/testing/chains'
  );
  return chains.walletConnectConfigMock([chains.NO_EXPLORER_CHAIN]);
});

// The step list animates with framer; here only its inputs matter.
jest.mock('./UsdcxDepositSteps', () => ({
  UsdcxDepositSteps: ({ sourceChainId, phase, claimFailed }: Record<string, unknown>) => (
    <div
      data-testid="usdcx-deposit-steps"
      data-source-chain={String(sourceChainId)}
      data-claim-failed={String(claimFailed)}
    >
      {String(phase)}
    </div>
  )
}));

// The failed claim of the deposit note: none unless a case sets one; undefined is a read that has not landed.
let mockClaimFailure: FailedNoteClaim | null | undefined = null;
jest.mock('./useDepositClaimFailure', () => ({
  useDepositClaimFailure: () => mockClaimFailure
}));
// The block retries through the transaction queue; here only its placement and inputs matter.
jest.mock('./DepositClaimFailure', () => ({
  DepositClaimFailure: ({ failure, symbol }: { failure: FailedNoteClaim; symbol: string }) => (
    <div data-testid="deposit-claim-failure" data-claim-id={failure.claimId}>
      {symbol}
    </div>
  )
}));

// The Arc leg's own component signs through wagmi; here only its placement and inputs matter.
jest.mock('./UsdcxExecuteAction', () => ({
  UsdcxExecuteAction: ({ txId, sourceChainId, phase, cctp }: Record<string, unknown>) => (
    <div data-testid="usdcx-execute-action" data-tx-id={String(txId)} data-source-chain={String(sourceChainId)}>
      {String(phase)}:{cctp ? 'leg' : 'no-leg'}
    </div>
  )
}));

jest.mock('components/PageHeader', () => ({
  PageHeader: ({ title, onClose }: { title: string; onClose?: () => void }) => (
    <header>
      {title}
      {onClose && <button type="button" aria-label="close" onClick={onClose} />}
    </header>
  )
}));

// `className` forwarded: the real Button caps its width unless the caller lifts it (#1469).
jest.mock('components/Button', () => ({
  Button: ({
    children,
    onClick,
    title,
    className
  }: {
    children?: React.ReactNode;
    onClick?: React.MouseEventHandler<HTMLButtonElement>;
    title?: string;
    className?: string;
  }) => (
    <button type="button" className={className} onClick={onClick}>
      {children ?? title}
    </button>
  ),
  ButtonVariant: { Primary: 'Primary', Secondary: 'Secondary' }
}));

jest.mock('screens/generating-transaction/components', () => ({
  TransactionHeroIcon: ({ state }: { state: string }) => <div data-testid="hero-state">{state}</div>
}));

// `fillForArrow` surfaced as an attribute: the real badge paints it into an SVG the stub does
// not draw, and a bridge screen handing it the default (the Send blue) is the bug below.
jest.mock('screens/generating-transaction/TransactionSummaryBadge', () => ({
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

// Children rendered, so the submitted branch's own badge is reachable from this suite.
jest.mock('screens/generating-transaction/success/TransactionSuccessLayout', () => ({
  TransactionSuccessLayout: ({
    title,
    summary,
    footerDescription,
    secondaryAction,
    primaryAction,
    children
  }: {
    title: string;
    summary?: { visual: React.ReactNode; eyebrow: string; amount: React.ReactNode; caption?: React.ReactNode };
    footerDescription?: string;
    secondaryAction?: { label: string; onClick: () => void };
    primaryAction?: { label: string; onClick: () => void };
    children?: React.ReactNode;
  }) => (
    <div data-testid="success-layout">
      {summary ? (
        <div data-testid="success-summary">
          {summary.visual}
          {summary.eyebrow} {summary.amount} {summary.caption}
        </div>
      ) : (
        title
      )}
      <p data-testid="success-footer">{footerDescription}</p>
      {primaryAction && <button onClick={primaryAction.onClick}>{primaryAction.label}</button>}
      {secondaryAction && <button onClick={secondaryAction.onClick}>{secondaryAction.label}</button>}
      {children}
    </div>
  )
}));

const makeRow = (extraInputs: IBridgedReceiveExtraInputs, overrides: Partial<ITransaction> = {}): ITransaction => ({
  id: 'bridge-1',
  type: 'bridged-receive',
  accountId: 'miden-account',
  amount: 0n,
  faucetId: 'miden-usdc',
  status: ITransactionStatus.Completed,
  initiatedAt: 1,
  completedAt: 1,
  displayMessage: 'Bridging in',
  displayIcon: 'DEFAULT',
  extraInputs,
  ...overrides
});

const makeInputs = (overrides: Partial<IBridgedReceiveExtraInputs> = {}): IBridgedReceiveExtraInputs => ({
  provider: 'epoch',
  sourceAddress: '0x1111111111111111111111111111111111111111',
  sourceAmount: '12.5000',
  sourceSymbol: 'USDC',
  phase: 'submitting',
  ...overrides
});

describe('EvmBridgeDepositStatus', () => {
  const onDone = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    mockRowState = { row: undefined, loaded: false };
    mockAssetsMetadata = { 'miden-usdc': { symbol: 'USDC', name: 'USDC', decimals: 6 } };
    mockClaimFailure = null;
  });

  describe('a deposit whose note claim failed', () => {
    const CLAIM_FAILURE: FailedNoteClaim = {
      noteId: 'note-1',
      claimId: 'claim-1',
      error: 'Proof failed',
      failedAt: 1_700_000_000,
      failureCount: 1,
      nextAttemptAt: 1_700_000_900
    };
    const usdcxRow = (overrides: Partial<IBridgedReceiveExtraInputs>) =>
      makeRow(makeInputs({ provider: 'usdcx', sourceChainId: 5042002, evmTxHash: '0xabc', ...overrides }));

    it('keeps an attested deposit Pending with no extra block while no claim failed', () => {
      mockRowState = { row: usdcxRow({ phase: 'ready' }), loaded: true };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(screen.getByText('pending')).toBeInTheDocument();
      expect(screen.getByTestId('deposit-success-note')).toHaveTextContent('usdcxAttested');
      expect(screen.queryByTestId('deposit-claim-failure')).not.toBeInTheDocument();
      expect(screen.getByTestId('usdcx-deposit-steps')).toHaveAttribute('data-claim-failed', 'false');
    });

    it('names the failed claim in place of Pending and drops the "minted shortly" note', () => {
      mockClaimFailure = CLAIM_FAILURE;
      mockRowState = { row: usdcxRow({ phase: 'ready' }), loaded: true };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(screen.getByText('depositClaimFailedStatus')).toBeInTheDocument();
      expect(screen.queryByText('pending')).not.toBeInTheDocument();
      expect(screen.queryByTestId('deposit-success-note')).not.toBeInTheDocument();
      expect(screen.getByTestId('deposit-claim-failure')).toHaveAttribute('data-claim-id', 'claim-1');
      expect(screen.getByTestId('deposit-claim-failure')).toHaveTextContent('USDC');
      expect(screen.getByTestId('usdcx-deposit-steps')).toHaveAttribute('data-claim-failed', 'true');
    });

    it('shows the block, not "Bridge delivery timed out", on a deposit timed out after attestation', () => {
      mockClaimFailure = CLAIM_FAILURE;
      mockRowState = {
        row: usdcxRow({ phase: 'failed', readyAt: 10, error: 'Bridge delivery timed out.' }),
        loaded: true
      };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(screen.getByTestId('success-layout')).toBeInTheDocument();
      expect(screen.getByTestId('deposit-claim-failure')).toBeInTheDocument();
      expect(screen.queryByText('bridgeDepositFailed')).not.toBeInTheDocument();
      expect(screen.queryByText('Bridge delivery timed out.')).not.toBeInTheDocument();
    });

    it('waits on the claim read before it shows a timed-out deposit as failed', () => {
      mockClaimFailure = undefined;
      mockRowState = {
        row: usdcxRow({ phase: 'failed', readyAt: 10, error: 'Bridge delivery timed out.' }),
        loaded: true
      };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(screen.getByTestId('spinner')).toBeInTheDocument();
      expect(screen.queryByText('bridgeDepositFailed')).not.toBeInTheDocument();
    });
  });

  it('withholds destination execute on a stale row read and restores the original leg after recovery', () => {
    const row = makeRow(
      makeInputs({
        provider: 'usdcx',
        phase: 'ready',
        sourceChainId: 84532,
        cctp: { sourceDomain: 6, message: '0x12', attestation: '0xab' }
      })
    );
    mockRowState = { row, loaded: true };
    const view = render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);
    expect(screen.getByTestId('usdcx-execute-action')).toBeInTheDocument();

    mockRowState = { row, loaded: true, readFailed: true };
    view.rerender(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);
    expect(screen.getByText('historyDetailsLoadError')).toBeInTheDocument();
    expect(screen.queryByTestId('usdcx-execute-action')).not.toBeInTheDocument();

    mockRowState = { row, loaded: true };
    view.rerender(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);
    expect(screen.getByTestId('usdcx-execute-action')).toBeInTheDocument();
  });

  it('shows a spinner until a transaction row is available', () => {
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);
    expect(screen.getByTestId('spinner')).toBeInTheDocument();
  });

  it('shows the processing title and description before the deposit is submitted', () => {
    mockRowState = { row: makeRow(makeInputs()), loaded: true };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

    expect(screen.getByText('bridgeDepositProcessing')).toBeInTheDocument();
    expect(screen.getByText('bridgeDepositProcessingDescription')).toBeInTheDocument();
    expect(screen.getByTestId('hero-state')).toHaveTextContent('processing');
    expect(screen.getByTestId('summary-badge').textContent).toBe('12.5 USDC → Miden');
    // A bridge row is the slate wherever it is drawn, so its arrow is too - not the badge's
    // default, which is the Send flow's blue.
    expect(screen.getByTestId('summary-badge')).toHaveAttribute('data-arrow-fill', 'var(--tx-bridge)');

    fireEvent.click(screen.getByRole('button', { name: 'hide' }));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('hides dismissal during an active USDCx submission (next prompt: %s)', awaiting => {
    mockRowState = { row: makeRow(makeInputs({ provider: 'usdcx' })), loaded: true };
    render(
      <EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} submissionPending awaitingNextConfirmation={awaiting} />
    );

    expect(screen.queryByRole('button', { name: 'close' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'hide' })).not.toBeInTheDocument();
    expect(screen.getByTestId('hero-state')).toHaveTextContent('processing');
  });

  it.each(['failed', 'delivering', 'ready', 'received'] satisfies IBridgedReceivePhase[])(
    'restores dismissal at %s even if the submission callback has not settled yet',
    phase => {
      mockRowState = { row: makeRow(makeInputs({ provider: 'usdcx', phase })), loaded: true };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} submissionPending />);
      fireEvent.click(screen.getByRole('button', { name: 'done' }));
      expect(onDone).toHaveBeenCalledTimes(1);
    }
  );

  it('allows a submitted hash awaiting background receipt recovery to be hidden after local work settles', () => {
    mockRowState = { row: makeRow(makeInputs({ provider: 'usdcx' })), loaded: true };
    const view = render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} submissionPending />);
    view.rerender(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);
    fireEvent.click(screen.getByRole('button', { name: 'hide' }));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it.each(['epoch', 'agglayer'] as const)('keeps %s processing dismissible', provider => {
    mockRowState = { row: makeRow(makeInputs({ provider })), loaded: true };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} submissionPending />);
    fireEvent.click(screen.getByRole('button', { name: 'hide' }));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('names the pending wallet confirmation while the deposit waits for the next prompt', () => {
    // #1290: between the approve landing and the bridge prompt opening the wallet is silent for
    // several seconds, and the generic processing copy reads as "done" - users left mid-flow.
    mockRowState = { row: makeRow(makeInputs()), loaded: true };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} awaitingNextConfirmation />);

    expect(screen.getByText('bridgeDepositAwaitingNextConfirmation')).toBeInTheDocument();
    expect(screen.getByText('bridgeDepositAwaitingNextConfirmationDescription')).toBeInTheDocument();
    expect(screen.queryByText('bridgeDepositProcessingDescription')).not.toBeInTheDocument();
    // The wait appears while the user is looking at their wallet, so it is announced.
    expect(screen.getByTestId('bridge-deposit-processing-description')).toHaveAttribute('role', 'status');
    // Still in flight: the spinner state and the Hide affordance are unchanged.
    expect(screen.getByTestId('hero-state')).toHaveTextContent('processing');
    expect(screen.getByRole('button', { name: 'hide' })).toBeInTheDocument();
  });

  it('keeps the failure message when a confirmation was pending as the deposit failed', () => {
    // A rejected prompt sets the row to failed; the stale "waiting" copy must not outrank the error.
    mockRowState = {
      row: makeRow(makeInputs({ phase: 'failed', error: 'user rejected the bridge request' })),
      loaded: true
    };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} awaitingNextConfirmation />);

    expect(screen.getByText('bridgeDepositFailed')).toBeInTheDocument();
    expect(screen.getByText('user rejected the bridge request')).toBeInTheDocument();
    expect(screen.queryByText('bridgeDepositAwaitingNextConfirmation')).not.toBeInTheDocument();
  });

  it('shows the failed title and its recorded error', () => {
    mockRowState = {
      row: makeRow(makeInputs({ phase: 'failed', error: 'solver rejected the deposit' })),
      loaded: true
    };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

    expect(screen.getByText('bridgeDepositFailed')).toBeInTheDocument();
    expect(screen.getByText('solver rejected the deposit')).toBeInTheDocument();
    expect(screen.getByTestId('hero-state')).toHaveTextContent('failed');

    fireEvent.click(screen.getByRole('button', { name: 'done' }));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  const legacyError = 'An unknown RPC error occurred. Details: Request expired';

  it.each([
    { rowKind: 'display ID only', error: undefined },
    { rowKind: 'display ID and legacy raw error', error: legacyError }
  ])('localizes an unconfirmed wallet reply with $rowKind', ({ error }) => {
    const inputs = makeInputs({ phase: 'failed', error });
    Reflect.set(inputs, 'errorId', 'bridgeWalletReplyUnconfirmed');
    mockRowState = { row: makeRow(inputs), loaded: true };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

    expect(screen.getByText('Check your wallet activity to see what happened.')).toBeInTheDocument();
    expect(screen.queryByText(legacyError)).not.toBeInTheDocument();
  });

  it('falls back to the generic transaction error for an unstamped failure', () => {
    mockRowState = { row: makeRow(makeInputs({ phase: 'failed' })), loaded: true };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

    expect(screen.getByText('transactionErrorDescription')).toBeInTheDocument();
  });

  // #1469: the in-flight and failed branches drew their own frame, so on a screen wider than the
  // Button's 370px cap the CTA sat at the left gutter and the root scrolled a long error sideways.
  describe('layout wider than the button cap', () => {
    const LONG_TOKEN_ERROR = `execution reverted: 0x${'ab'.repeat(100)}`;

    it.each([
      ['hide', makeInputs()],
      ['done', makeInputs({ phase: 'failed', error: LONG_TOKEN_ERROR })]
    ])('pins an uncapped %s button in the shared flow footer', (name, inputs) => {
      mockRowState = { row: makeRow(inputs), loaded: true };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      const button = screen.getByRole('button', { name });
      expect(button).toHaveClass('w-full', 'max-w-none');
      expect(button.closest('[data-flow-footer]')).not.toBeNull();
    });

    it('wraps a failure message with an unbreakable token inside the body', () => {
      mockRowState = { row: makeRow(makeInputs({ phase: 'failed', error: LONG_TOKEN_ERROR })), loaded: true };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      const message = screen.getByTestId('bridge-deposit-processing-description');
      expect(message).toHaveTextContent(LONG_TOKEN_ERROR);
      // Only `anywhere` lowers the min-content width the centred column sizes this line to.
      expect(message).toHaveClass('w-full', 'wrap-anywhere', 'select-text');
      expect(message.closest('[data-home-pane-body="true"]')).toHaveClass('overflow-x-hidden');
    });

    it('closes from the header while the deposit is in flight', () => {
      mockRowState = { row: makeRow(makeInputs()), loaded: true };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      fireEvent.click(screen.getByRole('button', { name: 'close' }));
      expect(onDone).toHaveBeenCalledTimes(1);
    });
  });

  const facts = () => screen.getByTestId('deposit-success-facts');

  it('moves to the success layout once the deposit is submitted, and says the funds are still to come', () => {
    mockRowState = {
      row: makeRow(makeInputs({ phase: 'delivering', outputAmount: '12.345678', outputSymbol: 'USDC' })),
      loaded: true
    };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

    // Rounded as it will be credited, over what was sent for it.
    const summary = screen.getByTestId('success-summary');
    expect(summary).toHaveTextContent('nearIntentsDepositTitle 12.34 USDC depositYouSentFrom: 12.5 USDC | Sepolia');
    expect(summary).toContainElement(screen.getByTestId('logo-miden-usdc'));
    expect(facts()).toHaveTextContent('statuspending');
    expect(facts()).toHaveTextContent('routefast · bridgeRouteViaEpoch');
    expect(screen.getByTestId('deposit-success-note')).toHaveTextContent('bridgeDepositDeliveryDescription');
    expect(screen.queryByTestId('summary-badge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('usdcx-deposit-steps')).not.toBeInTheDocument();
  });

  it.each([
    ['epoch', 'routefast · bridgeRouteViaEpoch'],
    ['agglayer', 'routeslow · bridgeRouteViaAgglayer']
  ] as const)('says You deposited and drops the note once a %s deposit is received', (provider, route) => {
    mockRowState = {
      row: makeRow(makeInputs({ provider, phase: 'received' }), { amount: 12_500_000n }),
      loaded: true
    };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

    expect(screen.getByTestId('success-summary')).toHaveTextContent('youDeposited 12.5 USDC crossChainFromNetwork');
    expect(facts()).toHaveTextContent('statusconfirmed');
    expect(facts()).toHaveTextContent(route);
    expect(screen.queryByTestId('deposit-success-note')).not.toBeInTheDocument();
  });

  // Confirmed on Miden, its note not yet in the wallet.
  it('does not say You deposited before the funds are in the wallet', () => {
    mockRowState = { row: makeRow(makeInputs({ phase: 'ready' })), loaded: true };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

    expect(facts()).toHaveTextContent('statusconfirmed');
    expect(screen.getByTestId('success-summary')).not.toHaveTextContent('youDeposited');
    expect(screen.getByTestId('deposit-success-note')).toBeInTheDocument();
  });

  it("opens a Fast deposit's Activity page, and links its source transaction to the explorer of its chain", () => {
    mockRowState = {
      row: makeRow(makeInputs({ phase: 'delivering', sourceChainId: 5042002, evmTxHash: '0xabc' })),
      loaded: true
    };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

    expect(facts()).toHaveTextContent('oneClickOriginNetworkArc Testnet');
    expect(facts().querySelector('a[href="https://explorer.testnet.arc.io/tx/0xabc"]')).not.toBeNull();
    fireEvent.click(screen.getByText('viewInActivities'));
    expect(mockNavigate).toHaveBeenCalledWith('/history-details/bridge-1');
  });

  it('links nothing for a Fast deposit from a chain the wallet knows no explorer for', () => {
    mockRowState = {
      row: makeRow(makeInputs({ phase: 'delivering', sourceChainId: NO_EXPLORER_CHAIN.id, evmTxHash: '0xabc' })),
      loaded: true
    };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

    expect(facts()).toHaveTextContent('txIdLabel');
    expect(facts().querySelector('a')).toBeNull();
  });

  describe('USDCx (Circle xReserve) route', () => {
    const DEPOSIT_HASH = `0x${'c'.repeat(64)}`;
    const usdcxInputs = (overrides: Partial<IBridgedReceiveExtraInputs> = {}) =>
      makeInputs({
        provider: 'usdcx',
        outputAmount: '12.5',
        outputSymbol: 'USDCx',
        phase: 'delivering',
        evmTxHash: DEPOSIT_HASH,
        ...overrides
      });

    it('leads with the USDCx that arrives, then one list of facts, and no pair of amounts', () => {
      mockRowState = { row: makeRow(usdcxInputs()), loaded: true };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      const summary = screen.getByTestId('success-summary');
      expect(summary).toHaveTextContent('nearIntentsDepositTitle 12.5 USDCx crossChainFromNetwork');
      expect(summary).toContainElement(screen.getByTestId('logo-miden-usdc'));
      expect(facts()).toHaveTextContent('oneClickOriginNetworkSepolia');
      expect(facts()).toHaveTextContent('usdcxRouteName · bridgeRouteViaCircle');
      expect(screen.queryByTestId('summary-badge')).not.toBeInTheDocument();
      expect(screen.queryByTestId('history-more-details')).not.toBeInTheDocument();
    });

    it('names what was sent when a fee made it more than what arrived', () => {
      mockRowState = {
        row: makeRow(usdcxInputs({ phase: 'received', sourceAmount: '1284.547219', outputAmount: '1284.417219' }), {
          amount: 1_284_417_219n
        }),
        loaded: true
      };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      const summary = screen.getByTestId('success-summary');
      expect(summary).toHaveTextContent('youDeposited 1284.41 USDC');
      expect(summary).toHaveTextContent('depositYouSentFrom: 1284.55 USDC | Sepolia');
    });

    // Credited amounts round down, so 1284.537219 reads 1284.53: the same money, not a fee.
    it('names no second amount when all of a long amount arrived', () => {
      mockRowState = {
        row: makeRow(usdcxInputs({ phase: 'received', sourceAmount: '1284.537219', outputAmount: '1284.537219' }), {
          amount: 1_284_537_219n
        }),
        loaded: true
      };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      const summary = screen.getByTestId('success-summary');
      expect(summary).toHaveTextContent('youDeposited 1284.53 USDC crossChainFromNetwork');
      expect(summary).not.toHaveTextContent('depositYouSentFrom');
    });

    it("opens the deposit's own Activity page", () => {
      mockRowState = { row: makeRow(usdcxInputs()), loaded: true };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      fireEvent.click(screen.getByText('viewInActivities'));
      expect(mockNavigate).toHaveBeenCalledWith('/history-details/bridge-1');
      expect(onDone).not.toHaveBeenCalled();
    });

    it('uses the recorded Arc source chain for the route and explorer', () => {
      mockRowState = { row: makeRow(usdcxInputs({ sourceChainId: 5042002 })), loaded: true };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);
      expect(facts()).toHaveTextContent('oneClickOriginNetworkArc Testnet');
      expect(facts().querySelector(`a[href="https://explorer.testnet.arc.io/tx/${DEPOSIT_HASH}"]`)).not.toBeNull();
    });

    it('offers no explorer for a source chain the wallet knows no explorer for', () => {
      mockRowState = { row: makeRow(usdcxInputs({ sourceChainId: NO_EXPLORER_CHAIN.id })), loaded: true };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(facts()).toHaveTextContent('oneClickOriginNetworkNo Explorer');
      expect(facts()).toHaveTextContent('txIdLabel');
      expect(facts().querySelector('a')).toBeNull();
    });

    // The app-root watcher writes the phase; the screen reads the row and polls nothing.
    it('waits for the attestation while the row is delivering', () => {
      mockRowState = { row: makeRow(usdcxInputs()), loaded: true };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(facts()).toHaveTextContent('statuspending');
      expect(screen.getByTestId('deposit-success-note')).toHaveTextContent('usdcxAwaitingAttestation');
    });

    // An executor-route row (Base Sepolia) hands its in-flight copy to the Arc-leg component, which
    // explains each step and offers the execute; the page's own note stands down.
    it('shows the Arc leg for an executor-route row while it is delivering', () => {
      mockRowState = {
        row: makeRow(
          usdcxInputs({ sourceChainId: 84532, cctp: { sourceDomain: 6, message: '0x12', attestation: '0xab' } })
        ),
        loaded: true
      };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(facts()).toHaveTextContent('oneClickOriginNetworkBase Sepolia');
      expect(screen.queryByTestId('deposit-success-note')).not.toBeInTheDocument();
      const action = screen.getByTestId('usdcx-execute-action');
      expect(action).toHaveAttribute('data-source-chain', '84532');
      expect(action).toHaveTextContent('delivering:leg');
    });

    it('keeps the direct route copy for an Arc row', () => {
      mockRowState = { row: makeRow(usdcxInputs({ sourceChainId: 5042002 })), loaded: true };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(screen.getByTestId('deposit-success-note')).toHaveTextContent('usdcxAwaitingAttestation');
    });

    it('reads Pending after attestation while the minted note awaits claim', () => {
      mockRowState = { row: makeRow(usdcxInputs({ phase: 'ready' })), loaded: true };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(screen.getByTestId('deposit-success-note')).toHaveTextContent('usdcxAttested');
      expect(facts()).toHaveTextContent('statuspending');
    });

    it('reads Completed once the minted note is received', () => {
      mockRowState = { row: makeRow(usdcxInputs({ phase: 'received' })), loaded: true };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(facts()).toHaveTextContent('statuscompleted');
      expect(screen.getByTestId('deposit-success-note')).toHaveTextContent('usdcxReceived');
    });
  });

  const unsubmittedPhases: IBridgedReceivePhase[] = ['submitting', 'failed'];
  const summaryText = () => screen.getByTestId('success-summary').textContent;

  // The deposit is what the wallet signed for, so it never reads less than left the account: 10.6512 reads 10.66,
  // where down and half-up both read 10.65.
  it.each(unsubmittedPhases)('rounds a long Fast deposit up in the %s state instead of showing every digit', phase => {
    mockRowState = { row: makeRow(makeInputs({ phase, sourceAmount: '10.6512' })), loaded: true };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

    const badge = screen.getByTestId('summary-badge');
    expect(badge.textContent).toMatch(/^10\.66 USDC → /);
    expect(badge).not.toHaveTextContent('10.6512');
  });

  it.each(['delivering', 'received'] satisfies IBridgedReceivePhase[])(
    'rounds what a Fast deposit sent up in the %s state',
    phase => {
      mockRowState = {
        row: makeRow(makeInputs({ phase, sourceAmount: '10.6512', outputAmount: '10.5' }), { amount: 10_500_000n }),
        loaded: true
      };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(summaryText()).toContain('depositYouSentFrom: 10.66 USDC | Sepolia');
    }
  );

  it('expands the decimals of a tiny amount instead of showing zero', () => {
    mockRowState = { row: makeRow(makeInputs({ phase: 'submitting', sourceAmount: '0.000001234' })), loaded: true };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

    expect(screen.getByTestId('summary-badge')).toHaveTextContent('0.0000013 USDC');
  });

  it('shows the credited amount once received, never the quote', () => {
    mockRowState = {
      row: makeRow(makeInputs({ phase: 'received', outputAmount: '150.2', outputSymbol: 'USDC' }), {
        amount: 150_123_456n
      }),
      loaded: true
    };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

    expect(summaryText()).toContain('youDeposited 150.12 USDC');
  });

  it('names the asset without a number once received when the delivered faucet has no known scale', () => {
    mockRowState = {
      row: makeRow(makeInputs({ phase: 'received', outputAmount: '150.2', outputSymbol: 'USDC' }), {
        amount: 150_123_456n,
        faucetId: 'unresolved-faucet'
      }),
      loaded: true
    };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

    expect(summaryText()).toContain('youDeposited USDC depositYouSentFrom: 12.5 USDC | Sepolia');
  });

  // The bridge delivers ETH under its own symbol, which has no precision of its own in the display policy.
  it.each(['ETH', 'IETH'])('keeps six decimals of a Slow ETH deposit credited as %s, and no fee', symbol => {
    mockAssetsMetadata = { 'miden-eth': { symbol, name: 'Ether', decimals: 18 } };
    mockRowState = {
      row: makeRow(
        makeInputs({
          provider: 'agglayer',
          sourceAmount: '0.0151234567',
          sourceSymbol: 'ETH',
          outputAmount: '0.0151234567',
          outputSymbol: symbol,
          phase: 'received'
        }),
        { amount: 15_123_456_700_000_000n, faucetId: 'miden-eth' }
      ),
      loaded: true
    };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

    expect(summaryText()).toContain(`youDeposited 0.015123 ${symbol} crossChainFromNetwork`);
  });

  it('shows a Slow amount as typed, without a trailing separator', () => {
    mockRowState = {
      row: makeRow(
        makeInputs({
          provider: 'agglayer',
          sourceAmount: '1.',
          sourceSymbol: 'ETH',
          outputAmount: '1.',
          outputSymbol: 'ETH',
          phase: 'delivering'
        })
      ),
      loaded: true
    };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

    expect(summaryText()).toContain('nearIntentsDepositTitle 1 ETH crossChainFromNetwork');
  });

  // Past ETH's six decimals: 0.0151235 reads 0.015123 rounded down and 0.015124 rounded up.
  it('shows the Slow route amounts as typed, not rounded at the asset precision', () => {
    mockRowState = {
      row: makeRow(
        makeInputs({
          provider: 'agglayer',
          sourceAmount: '0.0151235',
          sourceSymbol: 'ETH',
          outputAmount: '0.0151235',
          outputSymbol: 'ETH',
          phase: 'delivering'
        })
      ),
      loaded: true
    };
    render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

    expect(summaryText()).toContain('nearIntentsDepositTitle 0.0151235 ETH crossChainFromNetwork');
  });

  describe('testnet bridge USDC label', () => {
    beforeEach(() => {
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      mockAssetsMetadata = { [TEST_MIDEN_USDC_FAUCET]: { symbol: 'USDC', name: 'USDC', decimals: 6 } };
    });

    it('names what a Fast deposit brings by the testnet label in flight, and what was sent by its symbol', () => {
      mockRowState = {
        row: makeRow(makeInputs({ phase: 'delivering', outputAmount: '12', outputSymbol: 'USDC' }), {
          faucetId: TEST_MIDEN_USDC_FAUCET
        }),
        loaded: true
      };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(summaryText()).toContain('12 Test Epoch USDC depositYouSentFrom: 12.5 USDC | Sepolia');
    });

    it('names what a Fast deposit brought by the testnet label once received, and what was sent by its symbol', () => {
      mockRowState = {
        row: makeRow(makeInputs({ phase: 'received', outputAmount: '150.2', outputSymbol: 'USDC' }), {
          faucetId: TEST_MIDEN_USDC_FAUCET,
          amount: 150_123_456n
        }),
        loaded: true
      };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(summaryText()).toContain('150.12 Test Epoch USDC depositYouSentFrom: 12.5 USDC | Sepolia');
    });

    it('names a USDC deposit by the testnet label while the token read has not succeeded', () => {
      mockBridgeSnapshot = { ...TEST_BRIDGE_CONFIG_SNAPSHOT, derived: null };
      mockRowState = {
        row: makeRow(makeInputs({ phase: 'delivering', outputAmount: '12', outputSymbol: 'USDC' }), {
          faucetId: TEST_MIDEN_USDC_FAUCET
        }),
        loaded: true
      };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(summaryText()).toContain('12 Test Epoch USDC depositYouSentFrom: 12.5 USDC | Sepolia');
    });

    it('names the source of a Slow USDC deposit by the testnet label while it is signed, as its Review did', () => {
      mockRowState = {
        row: makeRow(
          makeInputs({
            provider: 'agglayer',
            sourceAmount: '12.5',
            sourceSymbol: 'USDC',
            outputAmount: '12.5',
            outputSymbol: 'USDC',
            phase: 'submitting'
          }),
          { faucetId: '' }
        ),
        loaded: true
      };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(screen.getByTestId('summary-badge').textContent).toBe('12.5 Test Epoch USDC → Miden');
    });

    it('names a Slow ERC-20 deposit by its own symbol', () => {
      mockRowState = {
        row: makeRow(
          makeInputs({
            provider: 'agglayer',
            sourceAmount: '1.5',
            sourceSymbol: 'WBTC',
            outputAmount: '1.5',
            outputSymbol: 'WBTC',
            phase: 'delivering',
            agglayerDelivery: { originToken: '0x00000000000000000000000000000000000000d1' }
          }),
          { faucetId: '' }
        ),
        loaded: true
      };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(summaryText()).toContain('nearIntentsDepositTitle 1.5 WBTC');
    });

    it('keeps a Slow ETH deposit on ETH', () => {
      mockRowState = {
        row: makeRow(
          makeInputs({
            provider: 'agglayer',
            sourceAmount: '0.015',
            sourceSymbol: 'ETH',
            outputAmount: '0.015',
            outputSymbol: 'ETH',
            phase: 'delivering'
          }),
          { faucetId: '' }
        ),
        loaded: true
      };
      render(<EvmBridgeDepositStatus txId="bridge-1" onDone={onDone} />);

      expect(summaryText()).toContain('nearIntentsDepositTitle 0.015 ETH');
    });
  });
});

const mockReportUserVisibleError = jest.fn();
jest.mock('lib/telemetry/user-visible-error', () => ({
  ...jest.requireActual('lib/telemetry/user-visible-error'),
  reportUserVisibleError: (...args: unknown[]) => mockReportUserVisibleError(...args)
}));

const expectErrorAfterDwell = async (id: string, surface: string) => {
  await act(async () => {
    jest.advanceTimersByTime(999);
  });
  expect(mockReportUserVisibleError.mock.calls).toEqual([]);
  await act(async () => {
    jest.advanceTimersByTime(1);
  });
  expect(mockReportUserVisibleError.mock.calls).toEqual([[id, surface]]);
  await act(async () => {
    jest.advanceTimersByTime(1000);
  });
  expect(mockReportUserVisibleError.mock.calls).toEqual([[id, surface]]);
};

describe('user-visible watched bridge failures', () => {
  const show = (phase: IBridgedReceivePhase, error?: string, id = 'bridge-1') => {
    mockRowState = { loaded: true, row: makeRow(makeInputs({ phase, error }), { id }) };
  };
  beforeEach(() => {
    jest.clearAllMocks();
    mockTranslatedFallback = true;
    mockRelaySponsor = false;
    jest.useFakeTimers();
    mockRowState = { loaded: false };
  });
  afterEach(() => {
    jest.useRealTimers();
    mockTranslatedFallback = false;
  });

  it.each([
    [
      'raw reason',
      'private deposit 42 https://synthetic.invalid/0xabc',
      'private deposit 42 https://synthetic.invalid/0xabc',
      'raw_bridge_deposit_failed'
    ],
    ['empty reason', '', 'Visible generic bridge failure', 'transactionErrorDescription'],
    ['generic fallback', undefined, 'Visible generic bridge failure', 'transactionErrorDescription']
  ])('reports an observed live failure with %s once', async (_label, error, copy, id) => {
    show('submitting');
    const view = render(<EvmBridgeDepositStatus txId="bridge-1" onDone={jest.fn()} />);
    show('failed', error);
    view.rerender(<EvmBridgeDepositStatus txId="bridge-1" onDone={jest.fn()} />);
    expect(screen.getByTestId('bridge-deposit-processing-description')).toHaveTextContent(copy!);
    await expectErrorAfterDwell(id!, 'status_screen');
  });

  it('shows a known lock without reporting the expired wallet reply', async () => {
    const error = 'legacy RPC payload';
    const inputs = makeInputs({
      phase: 'failed',
      error,
      errorId: 'bridgeWalletReplyUnconfirmed',
      epochLockedDeposit: {
        sponsorAddress: '0x1111111111111111111111111111111111111111',
        chainId: 1,
        lockId: '1',
        tokenAddress: '0x2222222222222222222222222222222222222222',
        isNative: false,
        amount: '1000000',
        taskTypeString: 'bridge',
        intentData: {},
        lockedAt: 1
      }
    });
    mockRowState = { row: makeRow(inputs), loaded: true };
    render(<EvmBridgeDepositStatus txId="bridge-1" newSubmissionTxId="bridge-1" onDone={jest.fn()} />);

    expect(screen.getByText('epochDepositLocked')).toBeInTheDocument();
    expect(screen.queryByText('Check your wallet activity to see what happened.')).not.toBeInTheDocument();
    expect(screen.queryByText(error)).not.toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(mockReportUserVisibleError.mock.calls).toEqual([]);
  });

  it.each([
    ['external sponsor', false, 'epochDepositWithdrawnBody'],
    ['relay sponsor', true, 'epochDepositRelayWithdrawnBody']
  ])(
    'shows neutral withdrawn copy without reporting when a locked %s deposit withdraws',
    async (_label, relay, bodyKey) => {
      mockRelaySponsor = relay;
      const baseLock = {
        sponsorAddress: '0x1111111111111111111111111111111111111111',
        chainId: 1,
        lockId: '1',
        tokenAddress: '0x2222222222222222222222222222222222222222',
        isNative: false,
        amount: '1000000',
        taskTypeString: 'bridge',
        intentData: {},
        lockedAt: 1
      };
      const makeLockInputs = (withdrawnAt?: number) =>
        makeInputs({
          phase: 'failed',
          error: 'legacy RPC payload',
          errorId: 'bridgeWalletReplyUnconfirmed',
          epochLockedDeposit: withdrawnAt === undefined ? baseLock : { ...baseLock, withdrawnAt }
        });

      mockRowState = { row: makeRow(makeLockInputs()), loaded: true };
      const view = render(<EvmBridgeDepositStatus txId="bridge-1" newSubmissionTxId="bridge-1" onDone={jest.fn()} />);
      expect(screen.getByText('epochDepositLocked')).toBeInTheDocument();

      mockRowState = { row: makeRow(makeLockInputs(2)), loaded: true };
      view.rerender(<EvmBridgeDepositStatus txId="bridge-1" newSubmissionTxId="bridge-1" onDone={jest.fn()} />);

      expect(screen.getByText('epochDepositWithdrawn')).toBeInTheDocument();
      const description = screen.getByTestId('bridge-deposit-processing-description');
      expect(description).toHaveTextContent(bodyKey);
      expect(description).toHaveAttribute('role', 'status');
      expect(screen.queryByText('Check your wallet activity to see what happened.')).not.toBeInTheDocument();
      expect(screen.queryByText('legacy RPC payload')).not.toBeInTheDocument();
      await act(async () => {
        jest.advanceTimersByTime(1000);
      });
      expect(mockReportUserVisibleError.mock.calls).toEqual([]);
    }
  );

  it('keeps the same raw failure episode when only its displayed details change', async () => {
    show('submitting');
    const view = render(<EvmBridgeDepositStatus txId="bridge-1" onDone={jest.fn()} />);
    show('failed', 'private first reason');
    view.rerender(<EvmBridgeDepositStatus txId="bridge-1" onDone={jest.fn()} />);
    await act(async () => {
      jest.advanceTimersByTime(500);
    });
    show('failed', 'private updated reason');
    view.rerender(<EvmBridgeDepositStatus txId="bridge-1" onDone={jest.fn()} />);
    expect(screen.getByText('private updated reason')).toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(499);
    });
    expect(mockReportUserVisibleError.mock.calls).toEqual([]);
    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    expect(mockReportUserVisibleError.mock.calls).toEqual([['raw_bridge_deposit_failed', 'status_screen']]);
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(mockReportUserVisibleError.mock.calls).toEqual([['raw_bridge_deposit_failed', 'status_screen']]);
  });

  it.each(['already failed', 'first loaded', 'reopened', 'selected row changed'])(
    'keeps the %s persisted failure quiet',
    async scenario => {
      if (scenario !== 'first loaded')
        show(scenario === 'selected row changed' ? 'submitting' : 'failed', 'past failure');
      const view = render(<EvmBridgeDepositStatus txId="bridge-1" onDone={jest.fn()} />);
      if (scenario === 'reopened') {
        view.unmount();
        render(<EvmBridgeDepositStatus txId="bridge-1" onDone={jest.fn()} />);
      } else {
        const nextId = scenario === 'selected row changed' ? 'bridge-2' : 'bridge-1';
        show('failed', 'past failure', nextId);
        view.rerender(<EvmBridgeDepositStatus txId={nextId} onDone={jest.fn()} />);
      }
      expect(screen.getByTestId('bridge-deposit-processing-description')).toHaveTextContent('past failure');
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      expect(mockReportUserVisibleError.mock.calls).toEqual([]);
    }
  );

  it.each(['recover', 'unmount', 'row change'])('cancels a watched failure on %s before dwell', async action => {
    show('submitting');
    const view = render(<EvmBridgeDepositStatus txId="bridge-1" onDone={jest.fn()} />);
    show('failed', 'short failure');
    view.rerender(<EvmBridgeDepositStatus txId="bridge-1" onDone={jest.fn()} />);
    await act(async () => {
      jest.advanceTimersByTime(999);
    });
    if (action === 'unmount') view.unmount();
    else {
      const nextId = action === 'row change' ? 'bridge-2' : 'bridge-1';
      show('submitting', undefined, nextId);
      view.rerender(<EvmBridgeDepositStatus txId={nextId} onDone={jest.fn()} />);
    }
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(screen.queryByText('short failure')).not.toBeInTheDocument();
    expect(mockReportUserVisibleError.mock.calls).toEqual([]);
  });

  it('keeps loading, signing and the next-confirmation wait quiet', async () => {
    const view = render(<EvmBridgeDepositStatus txId="bridge-1" onDone={jest.fn()} />);
    expect(screen.getByTestId('spinner')).toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    show('submitting');
    view.rerender(<EvmBridgeDepositStatus txId="bridge-1" onDone={jest.fn()} awaitingNextConfirmation />);
    expect(screen.getByTestId('bridge-deposit-processing-description')).toHaveAttribute('role', 'status');
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    show('delivering');
    view.rerender(<EvmBridgeDepositStatus txId="bridge-1" onDone={jest.fn()} />);
    expect(screen.getByTestId('success-layout')).toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(mockReportUserVisibleError.mock.calls).toEqual([]);
  });
});
