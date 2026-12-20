import React from 'react';

import { userEvent } from '@storybook/test';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';

import {
  CommandFlowBackProvider,
  FlowPresentationProvider,
  useCommandFlowBack
} from 'components/flow/FlowPresentation';
import { WorkbenchLayout } from 'components/flow/WorkbenchLayout';
import { confirmSensitiveAction } from 'lib/biometric';
import { EarnDepositReviewChangedError, earnMarketForVault, openEarnPosition, quoteEarnDeposit } from 'lib/epoch';
import { probeHardwareProtector } from 'lib/miden/back/protector-probe';
import {
  SpendingLimitAuthorizationRequiredError,
  SpendingLimitPriceUnavailableError
} from 'lib/miden/spending-limits/types';
import { hapticLight } from 'lib/mobile/haptics';
import { isMobile } from 'lib/platform';
import { __resetRouteFlowsForTest, hasOpenRouteFlow } from 'lib/telemetry/route-flow';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';
import { CommandWorkbench } from 'screens/command/CommandWorkbench';

import { EARN_DATA } from './data';
import EarnDepositReview from './EarnDepositReview';

const commandFallbackBack = jest.fn();
const EarnCommandReview = ({ vaultId }: { vaultId: string }) => {
  const back = useCommandFlowBack()?.activeBack;
  return (
    <WorkbenchLayout title="Earn" onBack={back ?? commandFallbackBack}>
      <EarnDepositReview vaultId={vaultId} />
    </WorkbenchLayout>
  );
};

// --- react-i18next: echo the key back, and fold interpolation options into the
//     returned string so we can assert the interpolated route/reward values
//     (mirrors the swap-flow ReviewSwap sibling test).
// The network banner now tops this screen, so the wallet names the chain on every surface that
// commits value. Its sheet and the effective-endpoint lookup are tested in their own suites;
// stubbing only those keeps the banner itself real here, so the assertion is not on a stub.
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getTestNetworkNameKey: () => 'testnet'
}));
jest.mock('components/NetworkModeSheet', () => ({ NetworkModeSheet: () => null }));

// A load that did not fully succeed is driven per test; the default is a clean load.
let mockLoadState: { isLoading: boolean; vaultsPending?: boolean; error?: string; loadError?: string } = {
  isLoading: false
};
const mockRefetch = jest.fn();

jest.mock('framer-motion', () => ({
  ...jest.requireActual<typeof import('framer-motion')>('framer-motion'),
  useReducedMotion: () => true
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const values = opts ? Object.values(opts) : [];
      return values.length > 0 ? `${key}_${values.join('_')}` : key;
    }
  })
}));

// --- woozie router: mutable location + spyable navigate.
const mockLocation = { search: '' };
const mockNavigate = jest.fn();

jest.mock('app/hooks/useBackWithFallback', () => ({ useBackWithFallback: () => commandFallbackBack }));
jest.mock('lib/woozie', () => ({
  navigate: (...args: unknown[]) => mockNavigate(...args),
  goBack: jest.fn(),
  Redirect: ({ to }: { to: string }) => <div data-testid="redirect">{to}</div>,
  useLocation: () => mockLocation
}));

// --- Platform / haptics.
jest.mock('lib/platform', () => ({
  isMobile: jest.fn(() => false),
  // The network-fee row resolves the native asset's metadata. That chain reaches
  // `lib/miden/front/storage`, which calls `isExtension` to pick its change listener.
  // A partial platform mock makes that call throw.
  isExtension: jest.fn(() => true)
}));

jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn()
}));

const mockMobileBackHandlers: Array<{ handler: (source?: 'edge_swipe') => boolean | void; unregister: jest.Mock }> = [];
jest.mock('lib/mobile/back-handler', () => ({
  ...jest.requireActual<typeof import('lib/mobile/back-handler')>('lib/mobile/back-handler'),
  registerMobileBackHandler: (handler: (source?: 'edge_swipe') => boolean | void) => {
    const unregister = jest.fn();
    mockMobileBackHandlers.push({ handler, unregister });
    return unregister;
  }
}));
const latestMobileBackHandler = () =>
  mockMobileBackHandlers.filter(entry => entry.unregister.mock.calls.length === 0).at(-1)?.handler;

jest.mock('lib/biometric', () => ({
  confirmSensitiveAction: jest.fn()
}));

jest.mock('lib/miden/back/protector-probe', () => ({
  probeHardwareProtector: jest.fn()
}));

// --- Epoch SDK barrel (wasm + network clients): only the deposit entry point
//     and the collateral id helper are used by this screen.
jest.mock('lib/epoch', () => ({
  earnCollateralFaucetId: () => 'mtst1usdc',
  // The market of a vault, tagged with the vault's uid so a test can see which vault it came from.
  earnMarketForVault: jest.fn((vault: { marketUid: string; chainId: string }) => ({
    marketUid: vault.marketUid,
    protocolHash: '0xprotocol',
    underlying: '0xunderlying',
    chainId: Number(vault.chainId)
  })),
  earnVaultTakesDeposits: (vault: { canOpen: boolean; listing: { depositsEnabled: boolean } }) =>
    vault.canOpen && vault.listing.depositsEnabled,
  openEarnPosition: jest.fn(() => Promise.resolve()),
  // 0.83% off the deposit, as Epoch's testnet allocator quotes it (#1350).
  quoteEarnDeposit: jest.fn((target: { amount: bigint; market: { marketUid: string }; outputDecimals: number }) =>
    Promise.resolve({
      amountAtomic: target.amount.toString(),
      collateralFaucetId: '0xcollateral',
      marketUid: target.market.marketUid,
      allocatorUrl: 'https://allocator.test',
      outputDecimals: target.outputDecimals,
      expectedAtomic: ((target.amount * 9917n) / 10000n).toString(),
      minimumAtomic: ((((target.amount * 9917n) / 10000n) * 99n) / 100n).toString(),
      expiresAt: Date.now() + 60_000
    })
  ),
  EarnDepositReviewChangedError: class EarnDepositReviewChangedError extends Error {
    constructor() {
      super('earnDepositRefresh');
    }
  }
}));

// The collateral comes from the bridge config: the testnet USDC faucet, at 6 decimals.
const USDC = { faucetId: '0x537c15a622074e91188aa894456c52', symbol: 'USDC', decimals: 6 };
let mockCollateral: typeof USDC | null = USDC;
// What the collateral hook says while `mockCollateral` is null.
let mockCollateralWait: 'loading' | 'unavailable' = 'loading';
beforeEach(() => {
  mockCollateralWait = 'loading';
});
let mockNetworkFeeDetails: ReturnType<typeof import('app/hooks/useNetworkFeeEstimate').useNetworkFeeEstimateDetails>;
jest.mock('app/hooks/useNetworkFeeEstimate', () => ({
  ...jest.requireActual<typeof import('app/hooks/useNetworkFeeEstimate')>('app/hooks/useNetworkFeeEstimate'),
  useNetworkFeeEstimateDetails: () => mockNetworkFeeDetails
}));
jest.mock('lib/remote-config/use-feature-availability', () => ({ useBridgeConfigSnapshot: () => ({}) }));
jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual<typeof import('lib/remote-config/values')>('lib/remote-config/values'),
  selectMidenUsdc: () => mockCollateral
}));

const mockWalletStoreState = {
  assessSpendingLimit: jest.fn(),
  readSpendingLimit: jest.fn()
};
jest.mock('lib/store', () => ({
  useWalletStore: (selector: (state: typeof mockWalletStoreState) => unknown) => selector(mockWalletStoreState)
}));

// Set by a test that needs the mock challenge to hand back an authorization for a DIFFERENT
// account than the one the challenge itself was opened for - a stale/forged credential, which the
// real `SpendingLimitChallenge` never produces (its authorization always carries the challenge's
// own `source.accountId`) but which `runOpenPosition` must independently refuse.
let mockAuthorizationAccountOverride: string | undefined;
let latestChallengeOnResult: ((authorization?: unknown) => void) | undefined;

jest.mock('components/SpendingLimitChallenge', () => ({
  SpendingLimitChallenge: (props: any) => {
    latestChallengeOnResult = props.onResult;
    const source = props.assessment ?? props.unpriced;
    return (
      <div data-testid="spending-limit-challenge">
        <span>{source.revision}</span>
        <span data-testid="challenge-kind">{props.assessment !== undefined ? 'assessment' : 'unpriced'}</span>
        <button
          type="button"
          onClick={() =>
            props.onResult({
              kind: props.assessment !== undefined ? 'usd' : 'unpriced',
              id: 'authorization-1',
              accountId: mockAuthorizationAccountOverride ?? source.accountId,
              revision: source.revision,
              issuedAt: 100,
              expiresAt: 220
            })
          }
        >
          authorize-limit
        </button>
        <button type="button" onClick={() => props.onResult(undefined)}>
          cancel-limit
        </button>
      </div>
    );
  }
}));

// --- Wallet context: the screen needs the account's EVM address (the deposit
//     owner) plus `signTransaction` for the guardian-signed Miden note.
const mockAccount: { publicKey: string; evmAddress?: string; type?: string } = {
  publicKey: 'mm1testaccount',
  evmAddress: '0xdeadbeef'
};

jest.mock('lib/miden/front', () => ({
  useAccount: () => mockAccount
}));

const mockSignTransaction = jest.fn();
jest.mock('lib/miden/front/client', () => ({
  useMidenContext: () => ({ signTransaction: mockSignTransaction })
}));

jest.mock('lib/miden/front/guardian-sync', () => ({
  zustandProvider: { kind: 'zustand-provider' }
}));

// --- Live earn data: serve the static demo fixture instead of the SWR-backed
//     Epoch positions hook.
jest.mock('./useEarnPositions', () => {
  const { EARN_DATA } = jest.requireActual<typeof import('./data')>('./data');
  return {
    ...jest.requireActual<typeof import('./useEarnPositions')>('./useEarnPositions'),
    useEarnPositions: () => ({
      summary: EARN_DATA.summary,
      positions: EARN_DATA.positions,
      // A vault whose numeric `aprPercent` disagrees with its display string `apy`, so a
      // projection reading the wrong one is caught (see 'deposit projection' below).
      vaults: [
        ...EARN_DATA.vaults,
        { ...EARN_DATA.vaults[0]!, id: 'mismatched-apy-vault', apy: '5.24%', aprPercent: 9 }
      ],
      ...mockLoadState,
      refetch: mockRefetch
    })
  };
});

// --- Chart wrapper: render children directly so the projection JSX still runs.
jest.mock('lib/ui/charts', () => ({
  ChartContainer: ({ children }: { children: React.ReactNode }) => <div data-testid="chart-container">{children}</div>
}));

// --- recharts primitives: light stand-ins (jsdom can't lay out SVG charts).
//     `AreaChart` deliberately drops its children: the source's chart JSX
//     (<defs>/<linearGradient>/<Area>/<XAxis>/…) is still evaluated as
//     createElement args (so its lines are covered), but not mounted — mounting
//     raw SVG tags into a <div> only produces noisy jsdom casing warnings.
jest.mock('recharts', () => ({
  __esModule: true,
  AreaChart: () => <div data-testid="area-chart" />,
  Area: () => <div data-testid="area" />,
  XAxis: () => <div data-testid="x-axis" />,
  YAxis: () => <div data-testid="y-axis" />,
  ReferenceLine: () => <div data-testid="reference-line" />
}));

// --- Presentational children: keep just enough to assert the wiring.
jest.mock('components/TokenLogo', () => ({
  TokenLogo: ({ faucetId, size }: { faucetId: string | undefined; size?: string }) => (
    <span data-testid="token-logo" data-faucet-id={faucetId} data-size={size} />
  )
}));

jest.mock('components/Button', () => ({
  Button: ({
    title,
    onClick,
    type,
    form,
    disabled,
    iconLeft,
    'aria-busy': busy,
    accent
  }: {
    title?: string;
    onClick?: () => void;
    type?: 'button' | 'submit';
    form?: string;
    disabled?: boolean;
    iconLeft?: React.ReactNode;
    'aria-busy'?: boolean;
    accent?: string;
  }) => (
    <button
      aria-busy={busy}
      type={type ?? 'button'}
      form={form}
      data-testid="open-position-btn"
      data-accent={accent}
      onClick={onClick}
      disabled={disabled}
    >
      {iconLeft}
      {title}
    </button>
  ),
  ButtonVariant: { Primary: 'Primary', Secondary: 'Secondary', Ghost: 'Ghost' }
}));

// --- Shared header: expose the vault it received so we can assert vault lookup.
// Stub the shared earn widgets to probes that keep their wiring assertable.
jest.mock('./components', () => {
  const R = require('react');
  return {
    __esModule: true,
    earnSubjectTitle: ({ protocol }: { protocol: string }) => protocol,
    EarnSubjectSubtitle: ({ subject }: { subject: { asset: string; network: string } }) =>
      `${subject.asset} on ${subject.network}`,
    EarnAssetMark: ({ asset, network, decorative }: { asset: string; network: string; decorative?: boolean }) =>
      R.createElement('span', {
        'data-testid': 'earn-asset-mark',
        'data-asset': asset,
        'data-network': network,
        'data-decorative': String(Boolean(decorative))
      }),
    EarnAmountUnit: ({ symbol, faucetId }: { symbol: string; faucetId: string | undefined }) =>
      R.createElement(
        'span',
        null,
        R.createElement('span', { 'data-testid': 'token-logo', 'data-faucet-id': faucetId, 'data-size': 'md' }),
        symbol
      ),
    EarnHero: ({
      labelId,
      value,
      unit,
      label,
      labelClassName,
      figureClassName
    }: {
      labelId: string;
      value: React.ReactNode;
      unit?: React.ReactNode;
      label: string;
      labelClassName?: string;
      figureClassName?: string;
    }) =>
      R.createElement(
        'section',
        { 'data-testid': 'earn-hero', id: labelId },
        R.createElement('span', { className: figureClassName }, value),
        unit,
        R.createElement('span', { className: labelClassName }, label)
      ),
    // A probe that shows only for a vault that accepts no deposits, as the real notice does.
    EarnVaultClosedNotice: ({ canOpen }: { canOpen?: boolean }) =>
      canOpen === false ? R.createElement('div', { 'data-testid': 'earn-vault-closed-notice' }) : null
  };
});

// Sentinels for the amount step's entry type, so a review that copies the classes instead of
// reading AmountInput's exports is caught.
jest.mock('components/AmountInput', () => ({
  ...jest.requireActual<typeof import('components/AmountInput')>('components/AmountInput'),
  amountCaptionClassName: 'amount-caption-sentinel',
  amountFigureClassName: (value?: string) => `amount-figure-sentinel-${value}`
}));

const mockOpenEarnPosition = openEarnPosition as jest.Mock;
const mockConfirmSensitive = confirmSensitiveAction as jest.Mock;

const AAVE_VAULT = EARN_DATA.vaults[2]!; // The Aave V3 USDC market on Base, which accepts deposits.
const MORPHO_VAULT = EARN_DATA.vaults[0]!; // A Morpho USDC market on the same chain, which accepts deposits.
const CLOSED_VAULT = EARN_DATA.vaults[1]!; // A Morpho market that accepts no deposits now.

// Bound, as the amount step links it, to the collateral the case mocks; only `unbound` names no faucet.
const renderReview = (vaultId: string, search = '', { unbound = false } = {}) => {
  const faucetId = unbound || search.includes('collateral=') ? undefined : mockCollateral?.faucetId;
  mockLocation.search = faucetId ? `${search ? `${search}&` : '?'}collateral=${encodeURIComponent(faucetId)}` : search;
  return render(<EarnDepositReview vaultId={vaultId} />);
};

/** The review once its deposit quote has landed: the CTA confirms only a quoted deposit (#1350). */
const renderQuotedReview = async (...args: Parameters<typeof renderReview>) => {
  const view = renderReview(...args);
  await act(async () => {});
  return view;
};

const breachAssessment = (overrides: Record<string, unknown> = {}) => ({
  accountId: 'mm1testaccount',
  usdAmount: 1_000_000_000n,
  revision: 'revision-1',
  assessedAt: 100,
  breach: { spent: 1n, proposedTotal: 1_000_000_001n, limit: 2n, overBy: 999_999_999n, resetAt: 200 },
  ...overrides
});

describe('EarnDepositReview', () => {
  it('submits the original deposit review form once on keyboard Enter in the real Command footer', async () => {
    mockLocation.search = `?amount=1&collateral=${encodeURIComponent(USDC.faucetId)}`;
    render(
      <FlowPresentationProvider value="command">
        <CommandFlowBackProvider>
          <CommandWorkbench route={{ kind: 'flow', action: 'earn' }} container={document.body}>
            <EarnDepositReview vaultId={AAVE_VAULT.id} />
          </CommandWorkbench>
        </CommandFlowBackProvider>
      </FlowPresentationProvider>
    );
    await act(async () => {});
    expect(screen.getByRole('heading', { level: 2, name: AAVE_VAULT.protocol })).toBeVisible();
    const footer = screen.getByTestId('command-footer');
    const confirm = within(footer).getByTestId('open-position-btn');
    const form = document.getElementById('earn-deposit-review-form');
    expect(form).toBeInstanceOf(HTMLFormElement);
    expect(confirm).toHaveAttribute('form', 'earn-deposit-review-form');
    expect(confirm).toHaveAttribute('type', 'submit');
    expect(confirm).toBeEnabled();
    expect(screen.getAllByTestId('open-position-btn')).toHaveLength(1);
    expect(screen.getByTestId('earn-deposit-review-page').querySelector('[data-slot="footer"]')).toBeNull();
    if (!(form instanceof HTMLFormElement)) throw new Error('missing Earn deposit review form');
    confirm.focus();
    expect(confirm).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));
  });

  it('does not submit a disabled Command deposit review button on keyboard Enter', async () => {
    mockLocation.search = `?amount=1&collateral=${encodeURIComponent(USDC.faucetId)}`;
    render(
      <FlowPresentationProvider value="command">
        <CommandFlowBackProvider>
          <CommandWorkbench route={{ kind: 'flow', action: 'earn' }} container={document.body}>
            <EarnDepositReview vaultId={CLOSED_VAULT.id} />
          </CommandWorkbench>
        </CommandFlowBackProvider>
      </FlowPresentationProvider>
    );
    const confirm = within(screen.getByTestId('command-footer')).getByTestId('open-position-btn');
    expect(confirm).toBeDisabled();
    confirm.focus();
    expect(confirm).not.toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(mockOpenEarnPosition).not.toHaveBeenCalled();
  });

  it('uses the visible workbench Back for the actual deposit review instead of a fallback', async () => {
    mockLocation.search = '?amount=1&collateral=0x537c15a622074e91188aa894456c52';
    commandFallbackBack.mockClear();
    render(
      <FlowPresentationProvider value="command">
        <CommandFlowBackProvider>
          <EarnCommandReview vaultId={AAVE_VAULT.id} />
        </CommandFlowBackProvider>
      </FlowPresentationProvider>
    );
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'earnOpenPosition' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'back' }));
    expect(jest.requireMock<{ goBack: jest.Mock }>('lib/woozie').goBack).toHaveBeenCalledTimes(1);
    expect(commandFallbackBack).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    jest.clearAllMocks();
    mockNetworkFeeDetails = undefined;
    mockAuthorizationAccountOverride = undefined;
    mockLocation.search = '';
    mockAccount.publicKey = 'mm1testaccount';
    mockAccount.evmAddress = '0xdeadbeef';
    mockAccount.type = undefined;
    (isMobile as jest.Mock).mockReturnValue(false);
    mockOpenEarnPosition.mockResolvedValue(undefined);
    mockCollateral = USDC;
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(undefined);
    mockWalletStoreState.readSpendingLimit.mockResolvedValue({
      accountId: 'mm1testaccount',
      limit: 100_000_000n,
      revision: 'revision-1',
      createdAt: 1,
      updatedAt: 2
    });
    mockConfirmSensitive.mockResolvedValue(true);
  });

  describe('deposit amount header', () => {
    it('renders the page shell, resolves the vault by id, and shows the parsed amount + asset logo', () => {
      renderReview(AAVE_VAULT.id, '?amount=1000');

      expect(screen.getByTestId('earn-deposit-review-page')).toBeInTheDocument();

      // Vault resolved by id (not the first vault): its title and its mark both come from it.
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^Aave V3$/);
      expect(screen.getByText(/^USDC on /)).toBeInTheDocument();
      const mark = screen.getByTestId('earn-asset-mark');
      expect(mark).toHaveAttribute('data-asset', 'USDC');
      expect(screen.getByRole('banner')).toContainElement(mark);
      // The subtitle names the pair, so the mark beside it is decorative: announced once.
      expect(mark).toHaveAttribute('data-decorative', 'true');

      // Amount from the query string, as typed: never padded.
      expect(within(screen.getByTestId('earn-hero')).getByText('1000')).toBeInTheDocument();

      // The deposit asset is always USDC (Epoch Earn is USDC-only); the collateral faucet keys its logo.
      const logo = screen.getByTestId('token-logo');
      expect(logo).toHaveAttribute('data-faucet-id', USDC.faucetId);
      expect(logo).toHaveAttribute('data-size', 'md');
      expect(screen.getAllByText('USDC').length).toBeGreaterThan(0);
    });

    it("sets the caption and the figure in the amount step's own entry type", () => {
      renderReview(AAVE_VAULT.id, '?amount=1,000.50');

      const hero = screen.getByTestId('earn-hero');
      expect(within(hero).getByText('earnDepositAmountTitle')).toHaveClass('amount-caption-sentinel');
      // Sized by the figure as shown, not the raw query value.
      expect(within(hero).getByText('1000.5').parentElement).toHaveClass(
        'amount-figure-sentinel-1000.5',
        'mt-3',
        'text-ink'
      );
    });

    it('names no vault in the header when the vaultId matches nothing', () => {
      renderReview('does-not-exist', '?amount=500');

      // The header gets the vault it found, never the placeholder vault: it names the route instead.
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^earnDeposit$/);
      expect(screen.queryByTestId('earn-asset-mark')).toBeNull();
      expect(within(screen.getByTestId('earn-hero')).getByText('500')).toBeInTheDocument();
      // No vault id => nothing to deposit into => CTA disabled.
      expect(screen.getByTestId('open-position-btn')).toBeDisabled();
    });

    it('gives the CTA the earn flow colour', () => {
      renderReview(AAVE_VAULT.id, '?amount=500');

      expect(screen.getByTestId('open-position-btn')).toHaveAttribute('data-accent', 'earn');
    });

    it('strips thousands separators and trailing zeros from the amount', () => {
      renderReview(AAVE_VAULT.id, '?amount=1,234.50');
      expect(within(screen.getByTestId('earn-hero')).getByText('1234.5')).toBeInTheDocument();
    });

    // The deposit is the typed amount exactly, so a third decimal is never rounded away.
    it('shows a typed amount exactly, never rounded to two decimals', () => {
      renderReview(AAVE_VAULT.id, '?amount=0.015');
      expect(within(screen.getByTestId('earn-hero')).getByText('0.015')).toBeInTheDocument();
    });

    it('defaults the amount to 0 when the query string has no amount param', () => {
      renderReview(AAVE_VAULT.id, '');
      expect(within(screen.getByTestId('earn-hero')).getByText('0')).toBeInTheDocument();
    });

    // The typed hero reads it as 0 by itself; the parsed amount must too, or the CTA offers to
    // deposit NaN and the projection reads $NaN.
    it('reads a non-numeric amount as 0 in the hero, the CTA and the projection', () => {
      renderReview(AAVE_VAULT.id, '?amount=not-a-number');
      expect(within(screen.getByTestId('earn-hero')).getByText('0')).toBeInTheDocument();
      expect(screen.getByTestId('open-position-btn')).toBeDisabled();
      expect(screen.getAllByText('earnProjectedRewardAmount_$0.00')).toHaveLength(3);
    });
  });

  describe('open position CTA', () => {
    // Guardian accounts are supported: the collateral note is built as a
    // recallable P2IDE custom proposal in `generateTransaction`, so the CTA is
    // never gated on account type. This fails if the old guardian block returns.
    it('lets a Guardian account open a position', async () => {
      mockAccount.type = 'guardian';
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      const cta = screen.getByTestId('open-position-btn');
      expect(cta).toBeEnabled();
      expect(screen.queryByText('earnDepositGuardianUnsupported')).not.toBeInTheDocument();

      fireEvent.click(cta);
      await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));
    });

    it('adds no haptic of its own and opens the Epoch position with the scaled amount + account owner', async () => {
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      const cta = screen.getByTestId('open-position-btn');
      expect(cta).toHaveTextContent('earnOpenPosition');
      expect(cta).toBeEnabled();

      fireEvent.click(cta);
      expect(cta).toBeDisabled();
      expect(cta).toHaveAttribute('aria-busy', 'true');
      expect(cta.querySelector('svg circle')).not.toBeNull();

      // No haptic of its own: the shared `Button` fires the tap haptic, and a second call buzzed twice.
      // `Button` is mocked here, so this pins only that the screen adds no call; Button's own tests pin its haptic.
      expect(hapticLight).not.toHaveBeenCalled();
      await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));

      const call = mockOpenEarnPosition.mock.calls[0]![0];
      // Commas stripped, then scaled by the USDC decimals (6).
      expect(call.amount).toBe(1_000_000_000n);
      expect(call.evmAddress).toBe('0xdeadbeef');
      expect(call.senderPublicKey).toBe('mm1testaccount');
      expect(call.deps.signTransaction).toBe(mockSignTransaction);
    });

    it.each([
      ['the Aave V3 vault', AAVE_VAULT],
      ['a Morpho vault on the same chain', MORPHO_VAULT]
    ])('opens the position in the market of the chosen vault: %s', async (_name, vault) => {
      await renderQuotedReview(vault.id, '?amount=10');

      fireEvent.click(screen.getByTestId('open-position-btn'));

      await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));
      expect(earnMarketForVault).toHaveBeenCalledWith(vault.info);
      expect(mockOpenEarnPosition.mock.calls[0]![0].market).toEqual({
        marketUid: vault.info!.marketUid,
        protocolHash: '0xprotocol',
        underlying: '0xunderlying',
        chainId: 8453
      });
      expect(mockOpenEarnPosition.mock.calls[0]![0].protocol).toBe(vault.info!.listing.protocol);
    });

    it('opens nothing, and says why, for a vault that accepts no deposits now', async () => {
      renderReview(CLOSED_VAULT.id, '?amount=10');

      const cta = screen.getByTestId('open-position-btn');
      expect(cta).toBeDisabled();
      expect(screen.getByTestId('earn-vault-closed-notice')).toBeInTheDocument();
      // One reason at a time: the collateral says nothing over a closed vault.
      expect(screen.queryByTestId('earn-collateral-notice')).toBeNull();
      fireEvent.click(cta);
      await act(async () => {});
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
    });

    it('draws no closed-vault notice for an open vault', () => {
      renderReview(AAVE_VAULT.id, '?amount=10');

      expect(screen.queryByTestId('earn-vault-closed-notice')).toBeNull();
    });

    it('scales by the collateral the config names and deposits that collateral', async () => {
      mockCollateral = { faucetId: '0x00000000000000000000000000e2e0', symbol: 'tUSDC', decimals: 2 };
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      fireEvent.click(screen.getByTestId('open-position-btn'));

      await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));
      expect(mockOpenEarnPosition.mock.calls[0]![0]).toMatchObject({ amount: 100_000n, collateral: mockCollateral });
    });

    it('opens nothing for an amount finer than the collateral scale', async () => {
      renderReview(AAVE_VAULT.id, '?amount=1.0000001');

      const cta = screen.getByTestId('open-position-btn');
      expect(cta).toBeEnabled();
      fireEvent.click(cta);

      await waitFor(() => expect(screen.getByTestId('earn-deposit-review-error')).toBeInTheDocument());
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
    });

    it('deposits nothing while the config names no collateral', async () => {
      mockCollateral = null;
      renderReview(AAVE_VAULT.id, `?amount=1,000&collateral=${USDC.faucetId}`);

      fireEvent.click(screen.getByTestId('open-position-btn'));

      expect(screen.getByTestId('open-position-btn')).toBeDisabled();
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
    });

    it('confirms the deposit with the earn-deposit reason and the shared hardware-only protector probe', async () => {
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      fireEvent.click(screen.getByTestId('open-position-btn'));

      await waitFor(() =>
        expect(mockConfirmSensitive).toHaveBeenCalledWith('confirmEarnDepositReason', probeHardwareProtector)
      );
      await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));
    });

    it('does not open the position when biometric confirmation is declined, leaving the CTA usable again', async () => {
      mockConfirmSensitive.mockResolvedValue(false);
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');
      const cta = screen.getByTestId('open-position-btn');

      fireEvent.click(cta);
      await waitFor(() => expect(mockConfirmSensitive).toHaveBeenCalledTimes(1));

      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
      await waitFor(() => expect(cta).toBeEnabled());

      mockConfirmSensitive.mockResolvedValue(true);
      fireEvent.click(cta);
      await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));
    });

    it("shows the screen's own error, and deposits nothing, when the protector probe rejects", async () => {
      mockConfirmSensitive.mockRejectedValue(new Error('protector check failed'));
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      fireEvent.click(screen.getByTestId('open-position-btn'));

      expect(await screen.findByText('protector check failed')).toBeInTheDocument();
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
    });

    it('requires strict authentication before any Earn quote or intent work when over limit', async () => {
      mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      fireEvent.click(screen.getByTestId('open-position-btn'));

      expect(await screen.findByTestId('spending-limit-challenge')).toBeInTheDocument();
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' }));
      await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));
      expect(mockOpenEarnPosition).toHaveBeenCalledWith(
        expect.objectContaining({
          spendingLimitAuthorization: expect.objectContaining({ id: 'authorization-1', revision: 'revision-1' })
        })
      );
    });

    it('discards an authorization that no longer matches the deposit it was minted for', async () => {
      // The assessment names another account, so the authorization the challenge returns is bound
      // to an account other than the one opening this deposit. Honouring it would spend this
      // deposit against a credential issued for something else.
      mockWalletStoreState.assessSpendingLimit.mockResolvedValue(
        breachAssessment({ accountId: 'mm1someotheraccount' })
      );
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      await waitFor(() => expect(mockWalletStoreState.assessSpendingLimit).toHaveBeenCalled());

      // Asserting before the pre-check settles passes vacuously. A mismatched assessment must
      // not open the drawer at all, including the commit before the staleness effect runs.
      await act(async () => {
        await mockWalletStoreState.assessSpendingLimit.mock.results[0]!.value;
      });
      await waitFor(() => expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument());
      expect(await screen.findByText('earnFailedToOpenPosition')).toBeInTheDocument();
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
    });

    it('discards a forged authorization for a different account instead of depositing against it', async () => {
      // `SpendingLimitChallenge` always mints an authorization bound to the account its own
      // assessment named; this plants a forged/stale one directly to prove `runOpenPosition`
      // refuses it on its own, independently of the staleness guard above.
      mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
      mockAuthorizationAccountOverride = 'mm1someotheraccount';
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      fireEvent.click(await screen.findByRole('button', { name: 'authorize-limit' }));

      await waitFor(() => expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument());
      expect(await screen.findByText('earnFailedToOpenPosition')).toBeInTheDocument();
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
    });

    it('opens the unvalued challenge when the pre-check cannot price the deposit', async () => {
      mockWalletStoreState.assessSpendingLimit.mockRejectedValue({
        code: 'SPENDING_LIMIT_PRICE_UNAVAILABLE',
        symbol: 'USDC'
      });
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      fireEvent.click(screen.getByTestId('open-position-btn'));

      await waitFor(() => expect(mockWalletStoreState.readSpendingLimit).toHaveBeenCalledWith('mm1testaccount'));
      expect(await screen.findByTestId('spending-limit-challenge')).toBeInTheDocument();
      expect(screen.getByTestId('challenge-kind')).toHaveTextContent('unpriced');
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
    });

    it('falls back to the generic error when the pre-check itself cannot open the unpriced challenge', async () => {
      // Distinct from the success case above: `readSpendingLimit` fails outright (a storage
      // fault), reached from `handleOpenPosition`'s own catch before `runOpenPosition` is entered.
      mockWalletStoreState.assessSpendingLimit.mockRejectedValue(new SpendingLimitPriceUnavailableError('USDC'));
      mockWalletStoreState.readSpendingLimit.mockRejectedValue(new Error('storage offline'));
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      fireEvent.click(screen.getByTestId('open-position-btn'));

      // Price-unavailable errors must still map to localized fallback copy rather than leaking
      // their English Error.message or the inner storage failure's message.
      expect(await screen.findByText('earnFailedToOpenPosition')).toBeInTheDocument();
      expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
    });

    it('shows a real Error rejection from the pre-check by its own message', async () => {
      jest.useFakeTimers();
      jest.mocked(reportUserVisibleError).mockClear();
      // Not price-unavailable and not an authorization-required breach - a genuine pre-check
      // failure, which must surface as itself rather than the generic fallback copy.
      mockWalletStoreState.assessSpendingLimit.mockRejectedValue(new Error('assessment backend down'));
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      fireEvent.click(screen.getByTestId('open-position-btn'));

      expect(await screen.findByText('assessment backend down')).toBeInTheDocument();
      act(() => jest.advanceTimersByTime(1000));
      expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([
        [
          'raw_earn_deposit_submit_failed',
          'notice',
          { kind: 'earn_deposit_submit', earnDepositSubmitOrigin: 'preflight' }
        ]
      ]);
    });

    it('falls back to a generic error when the price-unavailable pre-check has no configured limit to read', async () => {
      mockWalletStoreState.assessSpendingLimit.mockRejectedValue(new SpendingLimitPriceUnavailableError('USDC'));
      mockWalletStoreState.readSpendingLimit.mockResolvedValue(undefined);
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      fireEvent.click(screen.getByTestId('open-position-btn'));

      expect(await screen.findByText('earnFailedToOpenPosition')).toBeInTheDocument();
      expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
    });

    it('opens the unvalued challenge when the actual deposit cannot be priced', async () => {
      mockOpenEarnPosition.mockRejectedValue(new SpendingLimitPriceUnavailableError('USDC'));
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      fireEvent.click(screen.getByTestId('open-position-btn'));

      expect(await screen.findByTestId('spending-limit-challenge')).toBeInTheDocument();
      expect(screen.getByTestId('challenge-kind')).toHaveTextContent('unpriced');
    });

    it('re-enables the CTA when the drawer authorize path cannot open the unpriced challenge', async () => {
      // `runOpenPosition`'s own `openUnpricedChallenge` attempt throws here, not the pre-check's -
      // reached only once a breach already opened the challenge and the user re-authorizes into an
      // actual deposit that itself cannot be priced.
      mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
      mockOpenEarnPosition.mockRejectedValue(new SpendingLimitPriceUnavailableError('USDC'));
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      expect(await screen.findByTestId('spending-limit-challenge')).toBeInTheDocument();

      mockWalletStoreState.readSpendingLimit.mockRejectedValue(new Error('storage offline'));
      fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' }));

      expect(await screen.findByText('earnFailedToOpenPosition')).toBeInTheDocument();
      expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
    });

    it('cancels the Earn challenge before quote or intent work and preserves the amount', async () => {
      mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      fireEvent.click(await screen.findByRole('button', { name: 'cancel-limit' }));

      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
      expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
      expect(within(screen.getByTestId('earn-hero')).getByText('1000')).toBeInTheDocument();
    });

    it('reopens the challenge after a stale Earn authorization without losing the deposit amount', async () => {
      const firstAssessment = breachAssessment({
        breach: { spent: 1n, proposedTotal: 1_000_000_001n, limit: 2n, overBy: 999_999_999n, resetAt: null }
      });
      mockWalletStoreState.assessSpendingLimit.mockResolvedValue(firstAssessment);
      mockOpenEarnPosition.mockRejectedValue(
        new SpendingLimitAuthorizationRequiredError({ ...firstAssessment, revision: 'revision-2', assessedAt: 240 })
      );
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      fireEvent.click(await screen.findByRole('button', { name: 'authorize-limit' }));

      expect(await screen.findByTestId('spending-limit-challenge')).toHaveTextContent('revision-2');
      expect(within(screen.getByTestId('earn-hero')).getByText('1000')).toBeInTheDocument();
    });

    it('settles the route flow and surfaces an error when openEarnPosition returns an assessment for another account', async () => {
      mockOpenEarnPosition.mockRejectedValueOnce(
        new SpendingLimitAuthorizationRequiredError(breachAssessment({ accountId: 'mm1otheraccount' }))
      );
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      fireEvent.click(screen.getByTestId('open-position-btn'));

      expect(await screen.findByText('earnFailedToOpenPosition')).toBeInTheDocument();
      expect(hasOpenRouteFlow('earn')).toBe(false);
      expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
    });

    it('settles the earn route flow when a challenge opened from openEarnPosition receives a forged authorization', async () => {
      __resetRouteFlowsForTest();
      mockOpenEarnPosition.mockRejectedValueOnce(new SpendingLimitAuthorizationRequiredError(breachAssessment()));
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1,000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      expect(await screen.findByTestId('spending-limit-challenge')).toBeInTheDocument();

      mockAuthorizationAccountOverride = 'mm1forged';
      try {
        fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' }));
        expect(await screen.findByText('earnFailedToOpenPosition')).toBeInTheDocument();
        expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
        expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1);
        expect(hasOpenRouteFlow('earn')).toBe(false);
      } finally {
        mockAuthorizationAccountOverride = undefined;
      }
    });

    it('routes to the generating-transaction page as soon as the tx row exists', async () => {
      mockOpenEarnPosition.mockImplementation((args: { onRowCreated: (txId: string) => void }) => {
        args.onRowCreated('tx/1');
        return Promise.resolve();
      });

      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');
      fireEvent.click(screen.getByTestId('open-position-btn'));

      await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/generating-transaction-full/tx%2F1'));
    });

    it('surfaces an error and never calls the SDK when the account has no EVM address', async () => {
      jest.useFakeTimers();
      jest.mocked(reportUserVisibleError).mockClear();
      mockAccount.evmAddress = undefined;
      renderReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));

      expect(await screen.findByText('earnNoEvmAddress')).toBeInTheDocument();
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
      act(() => jest.advanceTimersByTime(1000));
      expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([['earnNoEvmAddress', 'notice']]);
    });

    it('surfaces the SDK error message when opening the position rejects', async () => {
      mockOpenEarnPosition.mockRejectedValue(new Error('allocator unreachable'));
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));

      expect(await screen.findByText('allocator unreachable')).toBeInTheDocument();
    });

    it('reports user-visible raw submit failure only after the full display dwell', async () => {
      jest.useFakeTimers();
      jest.mocked(reportUserVisibleError).mockClear();
      mockOpenEarnPosition.mockRejectedValue(new Error('allocator unreachable'));
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      await act(async () => fireEvent.click(screen.getByTestId('open-position-btn')));

      expect(screen.getByText('allocator unreachable')).toBeInTheDocument();
      expect(reportUserVisibleError).not.toHaveBeenCalled();
      act(() => jest.advanceTimersByTime(999));
      expect(reportUserVisibleError).not.toHaveBeenCalled();
      act(() => jest.advanceTimersByTime(1));
      expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([
        [
          'raw_earn_deposit_submit_failed',
          'notice',
          { kind: 'earn_deposit_submit', earnDepositSubmitOrigin: 'open_position' }
        ]
      ]);
    });

    it('does not report user-visible raw submit failure unmounted before dwell', async () => {
      jest.useFakeTimers();
      jest.mocked(reportUserVisibleError).mockClear();
      mockOpenEarnPosition.mockRejectedValue(new Error('allocator unreachable'));
      const view = await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      await act(async () => fireEvent.click(screen.getByTestId('open-position-btn')));

      expect(screen.getByText('allocator unreachable')).toBeInTheDocument();
      expect(reportUserVisibleError).not.toHaveBeenCalled();
      act(() => jest.advanceTimersByTime(999));
      expect(reportUserVisibleError).not.toHaveBeenCalled();
      view.unmount();
      act(() => jest.advanceTimersByTime(2000));
      expect(reportUserVisibleError).not.toHaveBeenCalled();
    });

    it('falls back to a generic message when the rejection is not an Error', async () => {
      jest.useFakeTimers();
      jest.mocked(reportUserVisibleError).mockClear();
      mockOpenEarnPosition.mockRejectedValue('nope');
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));

      expect(await screen.findByText('earnFailedToOpenPosition')).toBeInTheDocument();
      act(() => jest.advanceTimersByTime(1000));
      expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([['earnFailedToOpenPosition', 'notice']]);
    });

    // Double-tapping the CTA must not open two positions.
    it('ignores a second tap while the first submission is in flight', async () => {
      let release: () => void = () => {};
      mockOpenEarnPosition.mockImplementation(() => new Promise<void>(resolve => (release = resolve)));
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      const cta = screen.getByTestId('open-position-btn');
      fireEvent.click(cta);
      fireEvent.click(cta);

      await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));
      await act(async () => {
        release();
      });
    });

    it('disables the CTA for a zero amount', () => {
      renderReview(AAVE_VAULT.id, '?amount=0');
      expect(screen.getByTestId('open-position-btn')).toBeDisabled();
    });
  });

  // #1350: the review says what the market credits and what the route costs before the user confirms.
  describe('the deposit quote', () => {
    const mockQuote = quoteEarnDeposit as jest.Mock;

    it('shows the credit, the floor and the route fee once the quote lands', async () => {
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      expect(mockQuote).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: 1_000_000_000n,
          collateral: USDC,
          outputDecimals: AAVE_VAULT.info!.underlying.decimals,
          evmAddress: '0xdeadbeef'
        }),
        expect.any(AbortSignal)
      );
      expect(screen.getByTestId('earn-deposit-receipt')).toHaveTextContent('991.7');
      expect(screen.getByTestId('earn-deposit-minimum')).toHaveTextContent('981.78');
      expect(screen.getByTestId('earn-deposit-route-fee')).toHaveTextContent('8.3');
    });

    it('surfaces quote error on un-aborted AbortError and ignores AbortError after unmount', async () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      let rejectPending1: ((reason?: unknown) => void) | undefined;
      let rejectPending2: ((reason?: unknown) => void) | undefined;
      mockQuote.mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectPending1 = reject)));

      const view1 = renderReview(AAVE_VAULT.id, '?amount=1000');
      let view2: ReturnType<typeof renderReview> | undefined;
      let view3: ReturnType<typeof renderReview> | undefined;
      try {
        const signal1 = mockQuote.mock.calls[0]?.[1] as AbortSignal | undefined;
        expect(signal1?.aborted).toBe(false);
        const upstreamAbort = Object.assign(new Error('Aborted'), { name: 'AbortError' });
        await act(async () => {
          rejectPending1?.(upstreamAbort);
        });
        expect(screen.getByTestId('earn-deposit-quote-error')).toHaveTextContent('earnDepositQuoteUnavailable');
        expect(screen.getByRole('button', { name: 'earnWithdrawRefreshQuote' })).toBeInTheDocument();
        expect(warnSpy).toHaveBeenCalledWith('[earn] deposit quote failed', upstreamAbort);
        view1.unmount();
        expect(signal1?.aborted).toBe(true);

        mockQuote.mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectPending2 = reject)));
        view2 = renderReview(AAVE_VAULT.id, '?amount=1000');
        const signal2 = mockQuote.mock.calls[1]?.[1] as AbortSignal | undefined;
        expect(signal2?.aborted).toBe(false);
        const warnCountAfterView1 = warnSpy.mock.calls.length;
        view2.unmount();
        expect(signal2?.aborted).toBe(true);
        await act(async () => {
          rejectPending2?.(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        });
        expect(screen.queryByTestId('earn-deposit-quote-error')).toBeNull();
        expect(warnSpy).toHaveBeenCalledTimes(warnCountAfterView1);

        mockQuote.mockImplementationOnce(() => new Promise(() => {}));
        view3 = renderReview(AAVE_VAULT.id, '?amount=1000');
        const signal3 = mockQuote.mock.calls[2]?.[1] as AbortSignal | undefined;
        expect(signal3?.aborted).toBe(false);
        view3.unmount();
        expect(signal3?.aborted).toBe(true);
      } finally {
        view1.unmount();
        view2?.unmount();
        view3?.unmount();
        warnSpy.mockRestore();
      }
    });

    it('keeps the CTA disabled until the quote lands', async () => {
      let land: (value: unknown) => void = () => {};
      mockQuote.mockImplementationOnce(() => new Promise(resolve => (land = resolve)));
      renderReview(AAVE_VAULT.id, '?amount=1000');

      const cta = screen.getByTestId('open-position-btn');
      expect(cta).toBeDisabled();
      expect(cta).toHaveAttribute('aria-busy', 'true');
      fireEvent.click(cta);
      await act(async () => {});
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
      await act(async () =>
        land({
          amountAtomic: '1000000000',
          collateralFaucetId: '0xcollateral',
          marketUid: AAVE_VAULT.info!.marketUid,
          allocatorUrl: 'https://allocator.test',
          outputDecimals: 6,
          expectedAtomic: '991700000',
          minimumAtomic: '981783000',
          expiresAt: Date.now() + 60_000
        })
      );
      expect(cta).toBeEnabled();
    });

    it('passes the reviewed quote to the deposit', async () => {
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');
      const review = await mockQuote.mock.results[0]!.value;

      fireEvent.click(screen.getByTestId('open-position-btn'));

      await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));
      expect(mockOpenEarnPosition.mock.calls[0]![0].review).toEqual(review);
    });

    it('says the quote is unavailable, offers a refresh, and opens nothing', async () => {
      mockQuote.mockRejectedValueOnce(new Error('earnDepositQuoteUnavailable'));
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      expect(screen.getByTestId('earn-deposit-quote-error')).toHaveTextContent('earnDepositQuoteUnavailable');
      expect(screen.getByRole('button', { name: 'earnOpenPosition' })).toBeDisabled();

      fireEvent.click(screen.getByRole('button', { name: 'earnWithdrawRefreshQuote' }));
      await act(async () => {});
      expect(mockQuote).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId('earn-deposit-quote-error')).toBeNull();
      expect(screen.getByTestId('open-position-btn')).toBeEnabled();
    });

    it('asks for a new quote when the deposit refuses a changed one', async () => {
      let resolveRefresh: (value: unknown) => void = () => {};
      mockQuote.mockResolvedValueOnce({
        amountAtomic: '1000000000',
        collateralFaucetId: '0xcollateral',
        marketUid: AAVE_VAULT.info!.marketUid,
        allocatorUrl: 'https://allocator.test',
        outputDecimals: 6,
        expectedAtomic: '991700000',
        minimumAtomic: '981783000',
        expiresAt: Date.now() + 60_000
      });
      mockQuote.mockImplementationOnce(() => new Promise(resolve => (resolveRefresh = resolve)));
      mockOpenEarnPosition.mockRejectedValueOnce(new EarnDepositReviewChangedError());
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      const cta = screen.getByRole('button', { name: 'earnOpenPosition' });
      fireEvent.click(cta);

      await waitFor(() =>
        expect(screen.getByTestId('earn-deposit-review-error')).toHaveTextContent('earnDepositRefresh')
      );
      expect(cta).toBeDisabled();
      expect(mockQuote).toHaveBeenCalledTimes(2);

      await act(async () =>
        resolveRefresh({
          amountAtomic: '1000000000',
          collateralFaucetId: '0xcollateral',
          marketUid: AAVE_VAULT.info!.marketUid,
          allocatorUrl: 'https://allocator.test',
          outputDecimals: 6,
          expectedAtomic: '990000000',
          minimumAtomic: '980100000',
          expiresAt: Date.now() + 60_000
        })
      );
      expect(cta).toBeEnabled();
      expect(screen.getByTestId('earn-deposit-receipt')).toHaveTextContent('990');
    });

    it('drops the refresh notice if the replacement quote is unavailable', async () => {
      mockOpenEarnPosition.mockRejectedValueOnce(new EarnDepositReviewChangedError());
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');
      mockQuote.mockRejectedValueOnce(new Error('earnDepositQuoteUnavailable'));

      fireEvent.click(screen.getByRole('button', { name: 'earnOpenPosition' }));

      await waitFor(() =>
        expect(screen.getByTestId('earn-deposit-quote-error')).toHaveTextContent('earnDepositQuoteUnavailable')
      );
      expect(screen.queryByTestId('earn-deposit-review-error')).toBeNull();
      expect(screen.getByRole('button', { name: 'earnOpenPosition' })).toBeDisabled();
    });

    it('refreshes an expired quote automatically while keeping the review active until it lands', async () => {
      jest.useFakeTimers();
      let resolveExpiry: (value: unknown) => void = () => {};
      mockQuote
        .mockResolvedValueOnce({
          amountAtomic: '1000000000',
          collateralFaucetId: '0xcollateral',
          marketUid: AAVE_VAULT.info!.marketUid,
          allocatorUrl: 'https://allocator.test',
          outputDecimals: 6,
          expectedAtomic: '991700000',
          minimumAtomic: '981783000',
          expiresAt: Date.now() + 60_000
        })
        .mockImplementationOnce(() => new Promise(resolve => (resolveExpiry = resolve)));
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      await act(async () => {
        jest.advanceTimersByTime(60_000);
      });

      expect(mockQuote).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('earn-deposit-receipt')).toHaveTextContent('991.7');
      expect(screen.getByRole('button', { name: 'earnOpenPosition' })).toBeEnabled();

      await act(async () =>
        resolveExpiry({
          amountAtomic: '1000000000',
          collateralFaucetId: '0xcollateral',
          marketUid: AAVE_VAULT.info!.marketUid,
          allocatorUrl: 'https://allocator.test',
          outputDecimals: 6,
          expectedAtomic: '995000000',
          minimumAtomic: '985050000',
          expiresAt: Date.now() + 60_000
        })
      );
      expect(screen.getByTestId('earn-deposit-receipt')).toHaveTextContent('995');
    });

    it('surfaces quote error instead of freezing an expired quote when refresh hits an un-aborted AbortError', async () => {
      jest.useFakeTimers();
      try {
        let rejectExpiry: (reason?: unknown) => void = () => {};
        mockQuote
          .mockResolvedValueOnce({
            amountAtomic: '1000000000',
            collateralFaucetId: '0xcollateral',
            marketUid: AAVE_VAULT.info!.marketUid,
            allocatorUrl: 'https://allocator.test',
            outputDecimals: 6,
            expectedAtomic: '991700000',
            minimumAtomic: '981783000',
            expiresAt: Date.now() + 60_000
          })
          .mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectExpiry = reject)));
        await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

        await act(async () => {
          jest.advanceTimersByTime(60_000);
        });

        const refreshSignal = mockQuote.mock.calls[1]?.[1] as AbortSignal | undefined;
        expect(refreshSignal?.aborted).toBe(false);
        await act(async () => {
          rejectExpiry(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        });

        expect(screen.getByTestId('earn-deposit-quote-error')).toHaveTextContent('earnDepositQuoteUnavailable');
        expect(screen.getByRole('button', { name: 'earnWithdrawRefreshQuote' })).toBeInTheDocument();
        expect(screen.getByTestId('earn-deposit-receipt')).toHaveTextContent('—');
        expect(screen.getByTestId('earn-deposit-receipt')).not.toHaveTextContent('991.7');
        expect(screen.getByRole('button', { name: 'earnOpenPosition' })).toBeDisabled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('names no fee amount when the collateral and the market token cannot be compared', async () => {
      mockCollateral = { ...USDC, symbol: 'MIDEN' };
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      expect(screen.getByTestId('earn-deposit-route-fee')).toHaveTextContent('earnDepositRouteFeeIncluded');
    });

    it('pauses quote expiry refresh while SpendingLimitChallenge is open and resumes when cancelled', async () => {
      jest.useFakeTimers();
      const initialQuote = {
        amountAtomic: '1000000000',
        collateralFaucetId: '0xcollateral',
        marketUid: AAVE_VAULT.info!.marketUid,
        allocatorUrl: 'https://allocator.test',
        outputDecimals: 6,
        expectedAtomic: '991700000',
        minimumAtomic: '981783000',
        expiresAt: Date.now() + 60_000
      };
      const replacementQuote = {
        ...initialQuote,
        expectedAtomic: '950000000',
        minimumAtomic: '940500000',
        expiresAt: Date.now() + 180_000
      };
      mockQuote.mockResolvedValueOnce(initialQuote).mockResolvedValueOnce(replacementQuote);
      mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      expect(await screen.findByTestId('spending-limit-challenge')).toBeInTheDocument();

      await act(async () => {
        jest.advanceTimersByTime(60_000);
      });
      expect(mockQuote).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('earn-deposit-receipt')).toHaveTextContent('991.7');

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'cancel-limit' }));
      });
      await act(async () => {
        jest.advanceTimersByTime(0);
      });
      expect(mockQuote).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('earn-deposit-receipt')).toHaveTextContent('950');
    });

    it('keeps the reviewed quote across SpendingLimitChallenge even if an in-flight expiry quote settles', async () => {
      jest.useFakeTimers();
      const initialQuote = {
        amountAtomic: '1000000000',
        collateralFaucetId: '0xcollateral',
        marketUid: AAVE_VAULT.info!.marketUid,
        allocatorUrl: 'https://allocator.test',
        outputDecimals: 6,
        expectedAtomic: '991700000',
        minimumAtomic: '981783000',
        expiresAt: Date.now() + 60_000
      };
      const lowerQuote = {
        ...initialQuote,
        expectedAtomic: '950000000',
        minimumAtomic: '940500000',
        expiresAt: Date.now() + 180_000
      };
      let resolveInFlight: (value: unknown) => void = () => {};
      mockQuote
        .mockResolvedValueOnce(initialQuote)
        .mockImplementationOnce(() => new Promise(resolve => (resolveInFlight = resolve)));
      mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      await act(async () => {
        jest.advanceTimersByTime(60_000);
      });
      expect(mockQuote).toHaveBeenCalledTimes(2);

      fireEvent.click(screen.getByTestId('open-position-btn'));
      expect(await screen.findByTestId('spending-limit-challenge')).toBeInTheDocument();

      await act(async () => {
        resolveInFlight(lowerQuote);
      });
      expect(screen.getByTestId('earn-deposit-receipt')).toHaveTextContent('991.7');

      fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' }));
      await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));
      expect(mockOpenEarnPosition.mock.calls[0]![0].review).toEqual(initialQuote);
    });

    it('ignores an in-flight expiry quote failure while confirmation is in progress', async () => {
      jest.useFakeTimers();
      const initialQuote = {
        amountAtomic: '1000000000',
        collateralFaucetId: '0xcollateral',
        marketUid: AAVE_VAULT.info!.marketUid,
        allocatorUrl: 'https://allocator.test',
        outputDecimals: 6,
        expectedAtomic: '991700000',
        minimumAtomic: '981783000',
        expiresAt: Date.now() + 60_000
      };
      let rejectInFlight: (reason?: unknown) => void = () => {};
      mockQuote
        .mockResolvedValueOnce(initialQuote)
        .mockImplementationOnce(() => new Promise((_, reject) => (rejectInFlight = reject)));
      let resolveConfirm: (ok: boolean) => void = () => {};
      mockConfirmSensitive.mockImplementationOnce(() => new Promise(resolve => (resolveConfirm = resolve)));
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      await act(async () => {
        jest.advanceTimersByTime(60_000);
      });
      expect(mockQuote).toHaveBeenCalledTimes(2);

      fireEvent.click(screen.getByTestId('open-position-btn'));
      await waitFor(() => expect(mockConfirmSensitive).toHaveBeenCalledTimes(1));

      await act(async () => {
        rejectInFlight(new Error('earnDepositQuoteUnavailable'));
      });
      expect(screen.queryByTestId('earn-deposit-quote-error')).toBeNull();

      await act(async () => {
        resolveConfirm(true);
      });
      await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));
      expect(mockOpenEarnPosition.mock.calls[0]![0].review).toEqual(initialQuote);
    });

    it('aborts submission when account identity changes during biometric confirmation and settles the new target quote', async () => {
      let resolveConfirm: (ok: boolean) => void = () => {};
      mockConfirmSensitive.mockImplementationOnce(() => new Promise(resolve => (resolveConfirm = resolve)));
      let resolveSwitchedQuote: (value: unknown) => void = () => {};
      mockQuote.mockResolvedValueOnce({
        amountAtomic: '1000000000',
        collateralFaucetId: '0xcollateral',
        marketUid: AAVE_VAULT.info!.marketUid,
        allocatorUrl: 'https://allocator.test',
        outputDecimals: 6,
        expectedAtomic: '991700000',
        minimumAtomic: '981783000',
        expiresAt: Date.now() + 60_000
      });
      mockQuote.mockImplementationOnce(() => new Promise(resolve => (resolveSwitchedQuote = resolve)));
      const view = await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      await waitFor(() => expect(mockConfirmSensitive).toHaveBeenCalledTimes(1));

      mockAccount.publicKey = 'mm1otheraccount';
      mockAccount.evmAddress = '0xcafebabe';
      view.rerender(<EarnDepositReview vaultId={AAVE_VAULT.id} />);
      expect(screen.getByTestId('open-position-btn')).toHaveAttribute('aria-busy', 'true');

      await act(async () => {
        resolveConfirm(true);
      });
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();

      await act(async () =>
        resolveSwitchedQuote({
          amountAtomic: '1000000000',
          collateralFaucetId: '0xcollateral',
          marketUid: AAVE_VAULT.info!.marketUid,
          allocatorUrl: 'https://allocator.test',
          outputDecimals: 6,
          expectedAtomic: '992000000',
          minimumAtomic: '982080000',
          expiresAt: Date.now() + 60_000
        })
      );
      expect(screen.getByTestId('open-position-btn')).toHaveAttribute('aria-busy', 'false');
      expect(screen.getByTestId('open-position-btn')).toBeEnabled();
      expect(screen.getByTestId('earn-deposit-receipt')).toHaveTextContent('992');
    });

    it('dismisses SpendingLimitChallenge and settles the new quote when evmAddress changes while the challenge is open', async () => {
      mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
      let resolveNewAddressQuote: (value: unknown) => void = () => {};
      mockQuote.mockResolvedValueOnce({
        amountAtomic: '1000000000',
        collateralFaucetId: '0xcollateral',
        marketUid: AAVE_VAULT.info!.marketUid,
        allocatorUrl: 'https://allocator.test',
        outputDecimals: 6,
        expectedAtomic: '991700000',
        minimumAtomic: '981783000',
        expiresAt: Date.now() + 60_000
      });
      mockQuote.mockImplementationOnce(() => new Promise(resolve => (resolveNewAddressQuote = resolve)));
      const view = await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      expect(await screen.findByTestId('spending-limit-challenge')).toBeInTheDocument();

      mockAccount.evmAddress = '0xcafebabe';
      view.rerender(<EarnDepositReview vaultId={AAVE_VAULT.id} />);

      await waitFor(() => expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument());
      expect(screen.getByTestId('open-position-btn')).toHaveAttribute('aria-busy', 'true');

      await act(async () =>
        resolveNewAddressQuote({
          amountAtomic: '1000000000',
          collateralFaucetId: '0xcollateral',
          marketUid: AAVE_VAULT.info!.marketUid,
          allocatorUrl: 'https://allocator.test',
          outputDecimals: 6,
          expectedAtomic: '993000000',
          minimumAtomic: '983070000',
          expiresAt: Date.now() + 60_000
        })
      );
      expect(screen.getByTestId('open-position-btn')).toHaveAttribute('aria-busy', 'false');
      expect(screen.getByTestId('open-position-btn')).toBeEnabled();
      expect(screen.getByTestId('earn-deposit-receipt')).toHaveTextContent('993');
    });

    it('refuses SpendingLimitChallenge authorization if evmAddress changed before the guard effect runs', async () => {
      mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      expect(await screen.findByTestId('spending-limit-challenge')).toBeInTheDocument();

      mockAccount.evmAddress = '0xcafebabe';
      fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' }));

      await waitFor(() => expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument());
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
    });

    it('silently dismisses SpendingLimitChallenge authorization without error if account switched before the guard effect runs', async () => {
      mockWalletStoreState.assessSpendingLimit.mockResolvedValue(breachAssessment());
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      expect(await screen.findByTestId('spending-limit-challenge')).toBeInTheDocument();

      try {
        mockAccount.publicKey = 'mm1otheraccount';
        mockAccount.evmAddress = undefined;
        fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' }));

        await waitFor(() => expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument());
        expect(mockOpenEarnPosition).not.toHaveBeenCalled();
        expect(screen.queryByText('earnFailedToOpenPosition')).not.toBeInTheDocument();
        expect(screen.queryByText('earnNoEvmAddress')).not.toBeInTheDocument();
      } finally {
        mockAccount.publicKey = 'mm1testaccount';
        mockAccount.evmAddress = '0xdeadbeef';
      }
    });

    it('clears isSubmitting cleanly when account drifts during assessSpendingLimit or confirmSensitiveAction throws synchronously', async () => {
      let resolveAssess: (value: unknown) => void = () => {};
      mockWalletStoreState.assessSpendingLimit.mockImplementationOnce(
        () => new Promise(resolve => (resolveAssess = resolve))
      );
      const view = await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      const cta = screen.getByTestId('open-position-btn');
      fireEvent.click(cta);
      expect(cta).toHaveAttribute('aria-busy', 'true');
      expect(cta).toBeDisabled();

      mockAccount.publicKey = 'mm1otheraccount';
      await act(async () => {
        resolveAssess(breachAssessment());
      });
      expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
      expect(cta).toHaveAttribute('aria-busy', 'false');
      expect(cta).toBeEnabled();

      mockAccount.publicKey = 'mm1testaccount';
      view.rerender(<EarnDepositReview vaultId={AAVE_VAULT.id} />);
      await act(async () => {});

      mockConfirmSensitive.mockImplementationOnce(() => {
        throw new Error('sync protector failure');
      });
      fireEvent.click(cta);
      expect(await screen.findByText('sync protector failure')).toBeInTheDocument();
      expect(cta).toHaveAttribute('aria-busy', 'false');
      expect(cta).toBeEnabled();
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
    });
  });

  describe('cancellation on Back or unmount', () => {
    beforeEach(() => {
      __resetRouteFlowsForTest();
      latestChallengeOnResult = undefined;
    });

    it('cancels without opening the position or reopening telemetry when unmounted during assessSpendingLimit', async () => {
      let resolveAssess: (value: unknown) => void = () => {};
      mockWalletStoreState.assessSpendingLimit.mockImplementationOnce(
        () => new Promise(resolve => (resolveAssess = resolve))
      );
      const view = await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');
      expect(hasOpenRouteFlow('earn')).toBe(true);

      fireEvent.click(screen.getByTestId('open-position-btn'));
      view.unmount();
      expect(hasOpenRouteFlow('earn')).toBe(false);

      await act(async () => {
        resolveAssess(undefined);
      });

      expect(mockConfirmSensitive).not.toHaveBeenCalled();
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(hasOpenRouteFlow('earn')).toBe(false);
    });

    it('cancels synchronously on Back click during assessSpendingLimit before unmount settles', async () => {
      let resolveAssess: (value: unknown) => void = () => {};
      mockWalletStoreState.assessSpendingLimit.mockImplementationOnce(
        () => new Promise(resolve => (resolveAssess = resolve))
      );
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      fireEvent.click(screen.getByRole('button', { name: 'back' }));

      await act(async () => {
        resolveAssess(undefined);
      });

      expect(jest.requireMock<{ goBack: jest.Mock }>('lib/woozie').goBack).toHaveBeenCalledTimes(1);
      expect(mockConfirmSensitive).not.toHaveBeenCalled();
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
      expect(mockNavigate).not.toHaveBeenCalled();
    });

    it('cancels without calling openEarnPosition when unmounted during confirmSensitiveAction', async () => {
      let resolveConfirm: (value: boolean) => void = () => {};
      mockConfirmSensitive.mockImplementationOnce(() => new Promise(resolve => (resolveConfirm = resolve)));
      const view = await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      await waitFor(() => expect(mockConfirmSensitive).toHaveBeenCalledTimes(1));
      view.unmount();
      expect(hasOpenRouteFlow('earn')).toBe(false);

      await act(async () => {
        resolveConfirm(true);
      });

      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(hasOpenRouteFlow('earn')).toBe(false);
    });

    it('ignores readSpendingLimit resolution when unmounted during openUnpricedChallenge', async () => {
      let resolveLimit: (value: unknown) => void = () => {};
      mockWalletStoreState.assessSpendingLimit.mockRejectedValueOnce({
        code: 'SPENDING_LIMIT_PRICE_UNAVAILABLE',
        symbol: 'USDC'
      });
      mockWalletStoreState.readSpendingLimit.mockImplementationOnce(
        () => new Promise(resolve => (resolveLimit = resolve))
      );
      const view = await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      await waitFor(() => expect(mockWalletStoreState.readSpendingLimit).toHaveBeenCalledTimes(1));
      view.unmount();

      await act(async () => {
        resolveLimit({
          accountId: 'mm1testaccount',
          limit: 100_000_000n,
          revision: 'rev-1',
          createdAt: 1,
          updatedAt: 2
        });
      });

      expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
      expect(hasOpenRouteFlow('earn')).toBe(false);
    });

    it('aborts openEarnPosition signal and ignores late onRowCreated when Back or unmount runs pre-row', async () => {
      let capturedArgs: { signal?: AbortSignal; onRowCreated?: (txId: string) => void } | undefined;
      let rejectOpen: (reason: unknown) => void = () => {};
      mockOpenEarnPosition.mockImplementationOnce(args => {
        capturedArgs = args;
        return new Promise((_resolve, reject) => {
          rejectOpen = reject;
        });
      });
      const view = await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));
      expect(capturedArgs?.signal?.aborted).toBe(false);

      fireEvent.click(screen.getByRole('button', { name: 'back' }));
      expect(capturedArgs?.signal?.aborted).toBe(true);

      view.unmount();
      capturedArgs?.onRowCreated?.('tx-late');
      expect(mockNavigate).not.toHaveBeenCalled();

      await act(async () => {
        rejectOpen(new Error('late error'));
      });
      expect(hasOpenRouteFlow('earn')).toBe(false);
    });

    it('does not abort signal when onRowCreated triggers navigation unmount', async () => {
      let capturedSignal: AbortSignal | undefined;
      let finishOpen: () => void = () => {};
      let view: ReturnType<typeof renderReview>;
      mockOpenEarnPosition.mockImplementationOnce(args => {
        capturedSignal = args.signal;
        return new Promise<void>(resolve => {
          finishOpen = resolve;
          args.onRowCreated?.('tx-1');
        });
      });
      mockNavigate.mockImplementationOnce(() => {
        view.unmount();
      });

      view = await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');
      fireEvent.click(screen.getByTestId('open-position-btn'));

      await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/generating-transaction-full/tx-1'));
      expect(capturedSignal?.aborted).toBe(false);
      expect(hasOpenRouteFlow('earn')).toBe(false);

      await act(async () => {
        finishOpen();
      });
      expect(hasOpenRouteFlow('earn')).toBe(false);
    });

    it('ignores readSpendingLimit resolution when Back is clicked without unmount', async () => {
      let resolveLimit: (value: unknown) => void = () => {};
      mockWalletStoreState.assessSpendingLimit.mockRejectedValueOnce({
        code: 'SPENDING_LIMIT_PRICE_UNAVAILABLE',
        symbol: 'USDC'
      });
      mockWalletStoreState.readSpendingLimit.mockImplementationOnce(
        () => new Promise(resolve => (resolveLimit = resolve))
      );
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      await waitFor(() => expect(mockWalletStoreState.readSpendingLimit).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole('button', { name: 'back' }));

      await act(async () => {
        resolveLimit({
          accountId: 'mm1testaccount',
          limit: 100_000_000n,
          revision: 'rev-1',
          createdAt: 1,
          updatedAt: 2
        });
      });

      expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
      expect(screen.queryByTestId('earn-deposit-review-error')).not.toBeInTheDocument();
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
    });

    it('does not show an error or trigger unpriced challenge when assessSpendingLimit rejects after Back click', async () => {
      let rejectAssess: (reason: unknown) => void = () => {};
      mockWalletStoreState.assessSpendingLimit.mockImplementationOnce(
        () => new Promise((_resolve, reject) => (rejectAssess = reject))
      );
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      fireEvent.click(screen.getByRole('button', { name: 'back' }));

      await act(async () => {
        rejectAssess({ code: 'SPENDING_LIMIT_PRICE_UNAVAILABLE', symbol: 'USDC' });
      });

      expect(mockWalletStoreState.readSpendingLimit).not.toHaveBeenCalled();
      expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
      expect(screen.queryByTestId('earn-deposit-review-error')).not.toBeInTheDocument();
      expect(mockConfirmSensitive).not.toHaveBeenCalled();
      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
    });

    it('ignores late confirmSensitiveAction resolution after Back click without unmount', async () => {
      let resolveConfirm: (value: boolean) => void = () => {};
      mockConfirmSensitive.mockImplementationOnce(() => new Promise(resolve => (resolveConfirm = resolve)));
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      await waitFor(() => expect(mockConfirmSensitive).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole('button', { name: 'back' }));

      await act(async () => {
        resolveConfirm(true);
      });

      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
      expect(mockNavigate).not.toHaveBeenCalled();
    });

    it('does not refresh quote or show an error when openEarnPosition rejects with review changed after Back click', async () => {
      let rejectOpen: (reason: unknown) => void = () => {};
      mockOpenEarnPosition.mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectOpen = reject)));
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');
      const quoteCallsBefore = jest.mocked(quoteEarnDeposit).mock.calls.length;

      fireEvent.click(screen.getByTestId('open-position-btn'));
      await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole('button', { name: 'back' }));

      await act(async () => {
        rejectOpen(new EarnDepositReviewChangedError());
      });

      expect(jest.mocked(quoteEarnDeposit)).toHaveBeenCalledTimes(quoteCallsBefore);
      expect(screen.queryByTestId('earn-deposit-review-error')).not.toBeInTheDocument();
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(hasOpenRouteFlow('earn')).toBe(true);
    });

    it('ignores readSpendingLimit resolution when Back is clicked during runOpenPosition unpriced challenge fallback', async () => {
      let rejectOpen: (reason: unknown) => void = () => {};
      let resolveLimit: (value: unknown) => void = () => {};
      mockOpenEarnPosition.mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectOpen = reject)));
      mockWalletStoreState.readSpendingLimit.mockImplementationOnce(
        () => new Promise(resolve => (resolveLimit = resolve))
      );
      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));

      await act(async () => {
        rejectOpen({ code: 'SPENDING_LIMIT_PRICE_UNAVAILABLE', symbol: 'USDC' });
      });
      await waitFor(() => expect(mockWalletStoreState.readSpendingLimit).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole('button', { name: 'back' }));

      await act(async () => {
        resolveLimit({
          accountId: 'mm1testaccount',
          limit: 100_000_000n,
          revision: 'rev-1',
          createdAt: 1,
          updatedAt: 2
        });
      });

      expect(screen.queryByTestId('spending-limit-challenge')).not.toBeInTheDocument();
      expect(screen.queryByTestId('earn-deposit-review-error')).not.toBeInTheDocument();
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(hasOpenRouteFlow('earn')).toBe(true);
    });

    it('keeps a retry locked while a cancelled first openEarnPosition attempt later rejects', async () => {
      let rejectFirst: (reason: unknown) => void = () => {};
      let secondOnRowCreated: ((txId: string) => void) | undefined;
      let finishSecond: () => void = () => {};
      mockOpenEarnPosition
        .mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectFirst = reject)))
        .mockImplementationOnce(args => {
          secondOnRowCreated = args.onRowCreated;
          return new Promise<void>(resolve => {
            finishSecond = resolve;
          });
        });

      await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId('open-position-btn')).toBeDisabled();

      fireEvent.click(screen.getByRole('button', { name: 'back' }));
      expect(screen.getByTestId('open-position-btn')).not.toBeDisabled();

      fireEvent.click(screen.getByTestId('open-position-btn'));
      await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(2));
      expect(screen.getByTestId('open-position-btn')).toBeDisabled();
      expect(screen.getByTestId('open-position-btn')).toHaveAttribute('aria-busy', 'true');

      await act(async () => {
        rejectFirst(new Error('stale first attempt failure'));
      });
      expect(screen.getByTestId('open-position-btn')).toBeDisabled();
      expect(screen.getByTestId('open-position-btn')).toHaveAttribute('aria-busy', 'true');
      expect(screen.queryByTestId('earn-deposit-review-error')).not.toBeInTheDocument();

      await act(async () => {
        secondOnRowCreated?.('tx-2');
        finishSecond();
      });
      expect(mockNavigate).toHaveBeenCalledWith('/generating-transaction-full/tx-2');
    });

    it('ignores late SpendingLimitChallenge authorization after unmount', async () => {
      mockWalletStoreState.assessSpendingLimit.mockResolvedValueOnce(breachAssessment());
      const view = await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');

      fireEvent.click(screen.getByTestId('open-position-btn'));
      expect(await screen.findByTestId('spending-limit-challenge')).toBeInTheDocument();
      const lateOnResult = latestChallengeOnResult;
      view.unmount();

      await act(async () => {
        lateOnResult?.({
          kind: 'usd',
          id: 'authorization-late',
          accountId: 'mm1testaccount',
          revision: 'rev-1',
          issuedAt: 100,
          expiresAt: 220
        });
      });

      expect(mockOpenEarnPosition).not.toHaveBeenCalled();
    });

    it('cancels uncommitted openEarnPosition and settles new quote cleanly when account identity or target drifts', async () => {
      try {
        let capturedArgs:
          | {
              signal?: AbortSignal;
              beforeCommit?: () => void;
              onRowCreated?: (txId: string) => void;
            }
          | undefined;
        mockOpenEarnPosition.mockImplementationOnce(args => {
          capturedArgs = args;
          return new Promise<void>(() => {});
        });

        const view = await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');
        fireEvent.click(screen.getByTestId('open-position-btn'));
        await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));
        expect(capturedArgs?.signal?.aborted).toBe(false);

        // Mutate account identity and rerender while openEarnPosition is pending pre-commit.
        mockAccount.publicKey = 'mm1driftedaccount';
        view.rerender(<EarnDepositReview vaultId={AAVE_VAULT.id} />);
        await act(async () => {});

        expect(capturedArgs?.signal?.aborted).toBe(true);
        capturedArgs?.onRowCreated?.('tx-stale');
        expect(mockNavigate).not.toHaveBeenCalled();
        expect(screen.getByTestId('open-position-btn')).not.toBeDisabled();

        // Target drift (amount change) also cancels uncommitted pending openEarnPosition.
        let secondArgs: { signal?: AbortSignal } | undefined;
        mockOpenEarnPosition.mockImplementationOnce(args => {
          secondArgs = args;
          return new Promise<void>(() => {});
        });
        fireEvent.click(screen.getByTestId('open-position-btn'));
        await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(2));
        expect(secondArgs?.signal?.aborted).toBe(false);

        mockLocation.search = `?amount=500&collateral=${encodeURIComponent(USDC.faucetId)}`;
        view.rerender(<EarnDepositReview vaultId={AAVE_VAULT.id} />);
        await act(async () => {});
        expect(secondArgs?.signal?.aborted).toBe(true);
      } finally {
        mockAccount.publicKey = 'mm1testaccount';
        mockAccount.evmAddress = '0xdeadbeef';
      }
    });

    it('throws EarnDepositReviewChangedError without self-aborting in beforeCommit when identity drifts before effect flush', async () => {
      try {
        let capturedArgs: { signal?: AbortSignal; beforeCommit?: () => void } | undefined;
        let rejectPending: (err: unknown) => void = () => {};
        mockOpenEarnPosition.mockImplementationOnce(args => {
          capturedArgs = args;
          return new Promise<void>((_resolve, reject) => {
            rejectPending = reject;
          });
        });

        await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');
        fireEvent.click(screen.getByTestId('open-position-btn'));
        await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));

        mockAccount.evmAddress = '0x9999999999999999999999999999999999999999';
        let thrown: unknown;
        try {
          capturedArgs?.beforeCommit?.();
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(EarnDepositReviewChangedError);
        expect(capturedArgs?.signal?.aborted).toBe(false);

        const quoteCallsBefore = jest.mocked(quoteEarnDeposit).mock.calls.length;
        await act(async () => {
          rejectPending(thrown);
        });
        expect(hasOpenRouteFlow('earn')).toBe(false);
        expect(screen.queryByTestId('earn-deposit-review-error')).not.toBeInTheDocument();
        const postDriftQuoteAddresses = jest
          .mocked(quoteEarnDeposit)
          .mock.calls.slice(quoteCallsBefore)
          .map(([target]) => target.evmAddress);
        expect(postDriftQuoteAddresses).toEqual(['0x9999999999999999999999999999999999999999']);
        expect(screen.getByTestId('open-position-btn')).not.toBeDisabled();
      } finally {
        mockAccount.publicKey = 'mm1testaccount';
        mockAccount.evmAddress = '0xdeadbeef';
      }
    });

    it('registers useMobileBackHandler, ignores Back during rowCommitting, and settles unmount/post-commit without navigating when unmounted', async () => {
      mockMobileBackHandlers.length = 0;
      const isMobileMock = jest.mocked(isMobile);
      const goBackMock = jest.requireMock<{ goBack: jest.Mock }>('lib/woozie').goBack;

      try {
        isMobileMock.mockReturnValue(true);
        let capturedArgs:
          | {
              signal?: AbortSignal;
              onRowCommitting?: () => void;
              onRowCreated?: (txId: string) => void;
            }
          | undefined;
        let rejectPending: (err: unknown) => void = () => {};
        mockOpenEarnPosition.mockImplementationOnce(args => {
          capturedArgs = args;
          return new Promise<void>((_resolve, reject) => {
            rejectPending = reject;
          });
        });

        const view = await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');
        expect(latestMobileBackHandler()).toBeDefined();

        fireEvent.click(screen.getByTestId('open-position-btn'));
        await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));

        // 1. Both header Back and mobile hardware/edge-swipe back are ignored while rowCommitting.
        capturedArgs?.onRowCommitting?.();
        fireEvent.click(screen.getByRole('button', { name: 'back' }));
        expect(latestMobileBackHandler()?.('edge_swipe')).toBe(true);
        expect(goBackMock).not.toHaveBeenCalled();
        expect(capturedArgs?.signal?.aborted).toBe(false);

        // 2. Identity drift & external unmount during rowCommitting preserve commit and settle telemetry without navigating.
        mockAccount.publicKey = 'mm1driftedaftercommit';
        view.rerender(<EarnDepositReview vaultId={AAVE_VAULT.id} />);
        expect(capturedArgs?.signal?.aborted).toBe(false);
        view.unmount();
        expect(hasOpenRouteFlow('earn')).toBe(true);
        capturedArgs?.onRowCreated?.('tx-committed-unmounted');
        expect(hasOpenRouteFlow('earn')).toBe(false);
        expect(mockNavigate).not.toHaveBeenCalled();
        mockAccount.publicKey = 'mm1testaccount';
        await act(async () => {
          rejectPending(new Error('late ignore'));
        });

        // 3. External unmount during rowCommitting followed by DB commit failure settles route flow cancelled.
        __resetRouteFlowsForTest();
        mockNavigate.mockClear();
        goBackMock.mockClear();
        let argsFail!: NonNullable<typeof capturedArgs>;
        let rejectFailCommit!: (err: unknown) => void;
        mockOpenEarnPosition.mockImplementationOnce(args => {
          argsFail = args;
          return new Promise<void>((_resolve, reject) => {
            rejectFailCommit = reject;
          });
        });
        const viewFail = await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');
        fireEvent.click(screen.getByTestId('open-position-btn'));
        await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(2));
        argsFail.onRowCommitting?.();
        viewFail.unmount();
        expect(hasOpenRouteFlow('earn')).toBe(true);
        await act(async () => {
          rejectFailCommit(new Error('idb commit failed'));
        });
        expect(hasOpenRouteFlow('earn')).toBe(false);
        expect(mockNavigate).not.toHaveBeenCalled();

        // 4. Mounted onRowCreated navigates, unblocks Back, and ignores post-row rejections via isAttemptActive.
        __resetRouteFlowsForTest();
        mockNavigate.mockClear();
        goBackMock.mockClear();
        let argsMounted!: NonNullable<typeof capturedArgs>;
        let rejectMounted!: (err: unknown) => void;
        mockOpenEarnPosition.mockImplementationOnce(args => {
          argsMounted = args;
          return new Promise<void>((_resolve, reject) => {
            rejectMounted = reject;
          });
        });
        const viewMounted = await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');
        fireEvent.click(screen.getByTestId('open-position-btn'));
        await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(3));
        argsMounted.onRowCommitting?.();
        argsMounted.onRowCreated?.('tx-clear-committing');
        expect(mockNavigate).toHaveBeenCalledWith('/generating-transaction-full/tx-clear-committing');
        expect(hasOpenRouteFlow('earn')).toBe(false);
        await act(async () => {
          rejectMounted(new Error('post-row solve failure'));
        });
        expect(screen.queryByTestId('earn-deposit-review-error')).not.toBeInTheDocument();
        expect(hasOpenRouteFlow('earn')).toBe(false);
        expect(latestMobileBackHandler()?.()).toBe(true);
        expect(goBackMock).toHaveBeenCalledTimes(1);
        viewMounted.unmount();

        // 5. While SpendingLimitChallenge is open, mobile back yields (returns false) to let overlay close.
        __resetRouteFlowsForTest();
        goBackMock.mockClear();
        mockWalletStoreState.assessSpendingLimit.mockResolvedValueOnce(breachAssessment());
        const viewChallenge = await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');
        fireEvent.click(screen.getByTestId('open-position-btn'));
        expect(await screen.findByTestId('spending-limit-challenge')).toBeInTheDocument();
        expect(latestMobileBackHandler()?.()).toBe(false);
        expect(goBackMock).not.toHaveBeenCalled();
        viewChallenge.unmount();
      } finally {
        isMobileMock.mockReturnValue(false);
        mockAccount.publicKey = 'mm1testaccount';
        mockAccount.evmAddress = '0xdeadbeef';
      }
    });

    it('reuses the single preflight ReviewAttempt across handoff to openEarnPosition', async () => {
      let capturedSignal: AbortSignal | undefined;
      mockOpenEarnPosition.mockImplementationOnce(args => {
        capturedSignal = args.signal;
        return new Promise<void>(() => {});
      });

      const view = await renderQuotedReview(AAVE_VAULT.id, '?amount=1000');
      const RealAbortController = globalThis.AbortController;
      const abortControllerSpy = jest
        .spyOn(globalThis, 'AbortController')
        .mockImplementation(() => new RealAbortController());
      try {
        fireEvent.click(screen.getByTestId('open-position-btn'));
        await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));

        expect(abortControllerSpy).toHaveBeenCalledTimes(1);
        expect(capturedSignal).toBe(abortControllerSpy.mock.results[0]?.value.signal);
      } finally {
        abortControllerSpy.mockRestore();
        view.unmount();
      }
    });
  });

  describe('the pinned footer', () => {
    it('sits on the page margin, the same on every platform', () => {
      (isMobile as jest.Mock).mockReturnValue(true);
      renderReview(AAVE_VAULT.id, '?amount=1000');
      const footer = screen.getByTestId('open-position-btn').parentElement!;

      expect(footer).toHaveAttribute('data-slot', 'footer');
      // The 16px page margin the shared frame brings, not the 24/32px this page picked by platform.
      expect(footer).toHaveClass('px-4', 'shrink-0');
      expect(footer.className).not.toMatch(/px-6|px-8/);
    });
  });

  describe('deposit projection', () => {
    it('renders the projection chart and the three projected reward tiles', () => {
      renderReview(AAVE_VAULT.id, '?amount=1000');

      // Chart plumbing rendered.
      expect(screen.getByTestId('chart-container')).toBeInTheDocument();
      expect(screen.getByTestId('area-chart')).toBeInTheDocument();

      // Projection labels (keys echoed by the i18n mock).
      expect(screen.getByText('earnProjection1Month')).toBeInTheDocument();
      expect(screen.getByText('earnProjection6Months')).toBeInTheDocument();
      expect(screen.getByText('earnProjection1Year')).toBeInTheDocument();

      // Rewards = amount × APY fraction × year fraction, 2dp, interpolated into
      // the reward key. The fixture vault's aprPercent (its total APR) is 5.12 => 0.0512.
      expect(screen.getByText('earnProjectedRewardAmount_$4.27')).toBeInTheDocument();
      expect(screen.getByText('earnProjectedRewardAmount_$25.60')).toBeInTheDocument();
      expect(screen.getByText('earnProjectedRewardAmount_$51.20')).toBeInTheDocument();
    });

    it('projects from aprPercent rather than the parsed apy string when they differ', () => {
      // aprPercent=9 on the mismatched vault => 0.09, not 0.0524 from its "5.24%" apy string.
      renderReview('mismatched-apy-vault', '?amount=1000');

      expect(screen.getByText('earnProjectedRewardAmount_$7.50')).toBeInTheDocument();
      expect(screen.getByText('earnProjectedRewardAmount_$45.00')).toBeInTheDocument();
      expect(screen.getByText('earnProjectedRewardAmount_$90.00')).toBeInTheDocument();
    });

    it('renders the static detail rows including the route built from the vault', () => {
      renderReview(AAVE_VAULT.id, '?amount=1000');

      expect(screen.getByText('earnCollateralLabel')).toBeInTheDocument();
      expect(screen.getByText('earnCollateralValue')).toBeInTheDocument();

      expect(screen.getByText('earnEstimatedTime')).toBeInTheDocument();
      expect(screen.getByText('earnEstimatedTimeValue')).toBeInTheDocument();

      // Route label reuses the shared `route` key; value interpolates protocol + network.
      expect(screen.getByText('route')).toBeInTheDocument();
      expect(screen.getByText('earnDepositRoute_Aave V3_Base')).toBeInTheDocument();
    });

    it('sets the projection and the details on outline cards inside one heading-face wrapper', () => {
      renderReview(AAVE_VAULT.id, '?amount=1000');

      const projection = screen.getByTestId('chart-container').closest<HTMLElement>('.rounded-2xl');
      const details = screen.getByText('earnCollateralLabel').closest<HTMLElement>('.divide-y');
      expect(projection).toHaveClass('bg-page', 'border', 'border-hairline');
      expect(projection).not.toHaveClass('bg-fill');
      // The details are flat rows under the rule, no card.
      expect(details).toHaveClass('divide-y', 'divide-hairline');
      expect(details).not.toHaveClass('rounded-2xl', 'bg-fill');
      const wrapper = projection?.parentElement;
      expect(wrapper).toHaveClass('face-heading');
      expect(wrapper).toContainElement(details);
    });

    it('renders zero rewards when the amount is zero', () => {
      renderReview(AAVE_VAULT.id, '?amount=0');
      expect(within(screen.getByTestId('earn-hero')).getByText('0')).toBeInTheDocument();
      // All three reward tiles collapse to +$0.00.
      expect(screen.getAllByText('earnProjectedRewardAmount_$0.00')).toHaveLength(3);
    });

    it('treats a missing aprPercent as zero (placeholder vault, `?? 0` branch)', () => {
      renderReview('does-not-exist', '?amount=1000');
      expect(screen.getAllByText('earnProjectedRewardAmount_$0.00')).toHaveLength(3);
    });
  });

  // This screen commits value, so it names the network. The registry test proves the element is
  // in the file; this proves it actually renders - the distinction a source match cannot make.
  it('names the network it will commit on', () => {
    renderReview('vault-1', '?amount=10');

    expect(screen.getByTestId('network-mode-banner')).toBeInTheDocument();
  });
});

describe('EarnDepositReview after a failed load', () => {
  afterEach(() => {
    mockLoadState = { isLoading: false };
  });

  it('says the load failed, with Retry, instead of offering to open a position in a placeholder vault', () => {
    mockLoadState = { isLoading: false, error: 'boom', loadError: 'boom' };
    renderReview('no-such-vault', '?amount=10');

    expect(screen.getByRole('alert')).toHaveTextContent('earnVaultLoadError');
    expect(screen.getByRole('alert')).not.toHaveTextContent('earnPositionsLoadError');
    expect(screen.queryByRole('button', { name: 'earnOpenPosition' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it('reports user-visible error: says the load failed, with Retry, instead of offering to open a position in a placeholder vault', () => {
    jest.useFakeTimers();
    mockRefetch.mockClear();
    jest.mocked(reportUserVisibleError).mockClear();
    mockLoadState = { isLoading: false, error: 'boom', loadError: 'boom' };
    renderReview('no-such-vault', '?amount=10');

    expect(screen.getByRole('alert')).toHaveTextContent('earnVaultLoadError');
    expect(screen.getByRole('alert')).not.toHaveTextContent('earnPositionsLoadError');
    expect(screen.queryByRole('button', { name: 'earnOpenPosition' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
    act(() => jest.advanceTimersByTime(1000));
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([['earnVaultLoadError', 'notice']]);
  });

  it('keeps the failure said while a retry is out, with no vault in the header', () => {
    mockLoadState = { isLoading: false, error: 'boom', loadError: 'boom' };
    renderReview('no-such-vault', '?amount=10');

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^earnDeposit$/);
    expect(screen.queryByTestId('earn-asset-mark')).toBeNull();
  });

  it('draws nothing it has not loaded during a first load with no error', () => {
    mockLoadState = { isLoading: true };
    renderReview('no-such-vault', '?amount=10');

    expect(screen.getByRole('status', { name: 'loading' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'earnOpenPosition' })).toBeNull();
    expect(screen.queryByText('earnDepositAmountTitle')).toBeNull();
  });

  it('reports user-visible error: draws nothing it has not loaded during a first load with no error', () => {
    jest.useFakeTimers();
    jest.mocked(reportUserVisibleError).mockClear();
    mockLoadState = { isLoading: true };
    renderReview('no-such-vault', '?amount=10');

    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'earnOpenPosition' })).toBeNull();
    expect(screen.queryByText('earnDepositAmountTitle')).toBeNull();
    act(() => jest.advanceTimersByTime(1000));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it('waits for a vault catalogue still pending after the positions read landed', () => {
    mockLoadState = { isLoading: false, vaultsPending: true };
    renderReview('no-such-vault', '?amount=10');

    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'earnOpenPosition' })).toBeNull();
    expect(screen.queryByText('earnDepositAmountTitle')).toBeNull();
  });

  it('draws a vault it has while the catalogue is pending', () => {
    mockLoadState = { isLoading: false, vaultsPending: true };
    renderReview(AAVE_VAULT.id, '?amount=10');

    expect(screen.getByRole('button', { name: 'earnOpenPosition' })).toBeInTheDocument();
  });

  it("shows no notice over a found vault when only one owner's positions failed", () => {
    mockLoadState = { isLoading: false, error: 'owner unavailable' };
    renderReview(AAVE_VAULT.id, '?amount=10');

    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'earnOpenPosition' })).toBeInTheDocument();
  });

  it('keeps a vault it already has, under the notice', () => {
    mockLoadState = { isLoading: false, error: 'boom', loadError: 'boom' };
    renderReview(AAVE_VAULT.id, '?amount=10');

    expect(screen.getByRole('alert')).toHaveTextContent('earnVaultLoadError');
    expect(screen.getByRole('alert')).not.toHaveTextContent('earnPositionsLoadError');
    expect(screen.getByRole('button', { name: 'earnOpenPosition' })).toBeInTheDocument();
  });
});

jest.mock('./useEarnCollateral', () => ({
  useEarnCollateralState: () =>
    mockCollateral ? { state: 'resolved', collateral: mockCollateral } : { state: mockCollateralWait, collateral: null }
}));

describe('native USDCx funding', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAccount.publicKey = 'mm1testaccount';
    mockAccount.evmAddress = '0xdeadbeef';
    mockOpenEarnPosition.mockResolvedValue(undefined);
    mockWalletStoreState.assessSpendingLimit.mockResolvedValue(undefined);
    mockConfirmSensitive.mockResolvedValue(true);
  });

  it('shows USDCx and uses its exact faucet and atomic amount for a native deposit', async () => {
    mockCollateral = { faucetId: '0x4cbdcaffe75f0a317482224dae6436', symbol: 'USDCx', decimals: 6 };
    await renderQuotedReview(AAVE_VAULT.id, '?amount=1.25&collateral=0x4cbdcaffe75f0a317482224dae6436');
    expect(within(screen.getByTestId('earn-hero')).getByText('USDCx')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('open-position-btn'));
    await waitFor(() =>
      expect(mockOpenEarnPosition).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: 1250000n,
          collateral: { faucetId: '0x4cbdcaffe75f0a317482224dae6436', symbol: 'USDCx', decimals: 6 }
        })
      )
    );
  });

  it('refuses review for an old collateral identity after the frontend switches to USDCx', () => {
    mockCollateral = { faucetId: '0x4cbdcaffe75f0a317482224dae6436', symbol: 'USDCx', decimals: 6 };
    renderReview(AAVE_VAULT.id, '?amount=1&collateral=0x5b043dcb48d5721106f7a1ceb2b804');
    expect(screen.getByTestId('open-position-btn')).toBeDisabled();
    expect(screen.getByTestId('earn-collateral-notice')).toHaveTextContent('earnCollateralMismatch');
  });

  it('reports user-visible error: refuses review for an old collateral identity after the frontend switches to USDCx', () => {
    jest.useFakeTimers();
    jest.mocked(reportUserVisibleError).mockClear();
    mockCollateral = { faucetId: '0x4cbdcaffe75f0a317482224dae6436', symbol: 'USDCx', decimals: 6 };
    renderReview(AAVE_VAULT.id, '?amount=1&collateral=0x5b043dcb48d5721106f7a1ceb2b804');
    expect(screen.getByTestId('open-position-btn')).toBeDisabled();
    expect(screen.getByTestId('earn-collateral-notice')).toHaveTextContent('earnCollateralMismatch');
    act(() => jest.advanceTimersByTime(1000));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it.each<['loading' | 'unavailable', string]>([
    ['loading', 'earnCollateralLoading'],
    ['unavailable', 'earnCollateralUnavailable']
  ])('says why the deposit waits while the collateral is %s', async (wait, key) => {
    mockCollateral = null;
    mockCollateralWait = wait;
    renderReview(AAVE_VAULT.id, '?amount=1.25&collateral=0x4cbdcaffe75f0a317482224dae6436');
    expect(screen.getByTestId('open-position-btn')).toBeDisabled();
    expect(screen.getByTestId('earn-collateral-notice')).toHaveTextContent(key);
    fireEvent.click(screen.getByTestId('open-position-btn'));
    await act(async () => {});
    expect(mockOpenEarnPosition).not.toHaveBeenCalled();
  });

  it('sends a review link that names no faucet back to the amount step, depositing nothing', async () => {
    mockCollateral = { faucetId: '0x4cbdcaffe75f0a317482224dae6436', symbol: 'USDCx', decimals: 6 };
    renderReview(AAVE_VAULT.id, '?amount=1.25', { unbound: true });
    expect(screen.getByTestId('redirect').textContent).toBe(`/earn/vaults/${AAVE_VAULT.id}/deposit`);
    expect(screen.queryByTestId('open-position-btn')).toBeNull();
    await act(async () => {});
    expect(mockOpenEarnPosition).not.toHaveBeenCalled();
  });

  it('submits a review link that names the current faucet', async () => {
    mockCollateral = { faucetId: '0x4cbdcaffe75f0a317482224dae6436', symbol: 'USDCx', decimals: 6 };
    await renderQuotedReview(AAVE_VAULT.id, '?amount=1.25');
    expect(screen.queryByTestId('redirect')).toBeNull();
    expect(screen.queryByTestId('earn-collateral-notice')).toBeNull();
    fireEvent.click(screen.getByTestId('open-position-btn'));
    await waitFor(() => expect(mockOpenEarnPosition).toHaveBeenCalledTimes(1));
    expect(mockOpenEarnPosition.mock.calls[0]![0]).toMatchObject({ amount: 1_250_000n, collateral: mockCollateral });
  });

  it('omits TokenLogo on the networkFeeMax row when networkFeeDetails.faucetId is unresolved', () => {
    mockNetworkFeeDetails = {
      amount: 1230n,
      decimals: 6,
      faucetId: null as unknown as string,
      symbol: 'MIDEN'
    };
    const view = renderReview(AAVE_VAULT.id, '?amount=1.25');
    const feeRow = screen.getByText('networkFeeMax').closest('.divide-y > div') as HTMLElement;
    expect(feeRow).toHaveTextContent('0.0013 MIDEN');
    expect(within(feeRow).queryByTestId('token-logo')).toBeNull();

    mockNetworkFeeDetails = {
      amount: 1230n,
      decimals: 6,
      faucetId: 'fee-faucet',
      symbol: 'MIDEN'
    };
    view.rerender(<EarnDepositReview vaultId={AAVE_VAULT.id} />);
    expect(within(feeRow).getByTestId('token-logo')).toHaveAttribute('data-faucet-id', 'fee-faucet');
  });
});

jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));

afterEach(() => jest.useRealTimers());
