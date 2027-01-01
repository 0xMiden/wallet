import React, { type ButtonHTMLAttributes, type ReactNode } from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

import {
  BorrowAddressTakenError,
  BorrowUnavailableError,
  bringBack,
  markBorrowSaleSeen,
  openLoan,
  retryRefusedLoan,
  startLoanOperation
} from 'lib/borrow/engine';
import { useBorrowLoans, useBorrowMarkets } from 'lib/borrow/hooks';
import { largestSaleWei } from 'lib/borrow/math';
import {
  type BorrowFeeLine,
  BorrowQuoteError,
  type LoanReturnQuote,
  type OpenLoanQuote,
  quoteLoanAction,
  quoteLoanReturn,
  quoteOpenLoan
} from 'lib/borrow/quote';
import { TEST_BASE_MARKET, TEST_ETHEREUM_MARKET } from 'lib/borrow/testing';
import type { BorrowLoanView } from 'lib/borrow/types';
import { HistoryAction, navigate } from 'lib/woozie';

import { useBorrowDraftStore } from './draft';
import { type EarnSides, useEarnSideStore } from './earn-side';
import { EarnSwitch } from './EarnSwitch';
import { ethText } from './format';
import { LoanAction } from './LoanAction';
import { LoanPage } from './LoanPage';
import { OpenAmount } from './OpenAmount';
import { OpenReview } from './OpenReview';
import { borrowLoanPath } from './paths';
import {
  dangerPosition,
  ETH,
  TEST_ACCOUNT,
  TEST_LOAN_ID,
  testLoan,
  testOperation,
  testPosition,
  testState,
  testView,
  USDC
} from './testing';

const mockFunds = { ethWei: 2n * 10n ** 18n, usdcUnits: 2_000_000_000n, feeMissing: false };
const mockOpenMarkets = { list: [TEST_BASE_MARKET, TEST_ETHEREUM_MARKET] };
const mockLocation = { search: '' };
const mockBack = jest.fn();

// The real English texts, so a key that does not exist fails a test.
jest.mock('react-i18next', () => {
  const texts = jest.requireActual<Record<string, string>>('../../../public/_locales/en/en.json');
  const t = (key: string, values: Record<string, unknown> = {}) =>
    Object.entries(values).reduce(
      (text, [name, value]) => text.replace(`$${name}$`, String(value)),
      texts[key] ?? `missing:${key}`
    );
  return { useTranslation: () => ({ t }) };
});
jest.mock('lib/borrow/hooks', () => ({
  useBorrowLoans: jest.fn(),
  useBorrowMarkets: jest.fn(),
  useNextBorrowAddress: () => '0x00000000000000000000000000000000000000aa'
}));
jest.mock('lib/borrow/engine', () => ({
  BorrowAddressTakenError: class extends Error {},
  BorrowUnavailableError: class extends Error {},
  BorrowBusyError: class extends Error {},
  openLoan: jest.fn(),
  startLoanOperation: jest.fn(),
  bringBack: jest.fn(),
  retryRefusedLoan: jest.fn(),
  markBorrowSaleSeen: jest.fn()
}));
jest.mock('lib/borrow/quote', () => {
  class BorrowQuoteError extends Error {
    fee?: { microUsd: bigint };
    largestWei?: bigint;
    constructor(
      readonly code: string,
      message: string,
      options: { fee?: { microUsd: bigint }; largestWei?: bigint } = {}
    ) {
      super(message);
      this.fee = options.fee;
      this.largestWei = options.largestWei;
    }
  }
  return {
    BorrowQuoteError,
    quoteOpenLoan: jest.fn(),
    quoteLoanAction: jest.fn(),
    quoteLoanReturn: jest.fn(),
    readFastEthLimit: jest.fn(async () => 10n ** 21n)
  };
});
jest.mock('./useBorrowFunds', () => {
  const faucets = { eth: 'faucet-eth', ethDecimals: 8, usdc: 'faucet-usdc' };
  return { useBorrowFaucets: () => faucets, useBorrowFunds: () => ({ faucets, ...mockFunds }) };
});
jest.mock('lib/remote-config/use-feature-availability', () => {
  const snapshot = {};
  return { useBridgeConfigSnapshot: () => snapshot };
});
jest.mock('lib/remote-config/values', () => ({ selectOpenBorrowMarkets: () => mockOpenMarkets.list }));
jest.mock('lib/miden/front', () => ({ useAccount: () => ({ publicKey: 'mm1account' }) }));
jest.mock('lib/miden/front/client', () => ({ useMidenContext: () => ({ signTransaction: jest.fn() }) }));
jest.mock('lib/miden/front/guardian-sync', () => ({ zustandProvider: {} }));
jest.mock('lib/store', () => {
  const store = { assessSpendingLimit: async () => ({}), readSpendingLimit: async () => undefined };
  return { useWalletStore: (select: (value: typeof store) => unknown) => select(store) };
});
jest.mock('lib/biometric', () => ({ confirmSensitiveAction: async () => true }));
jest.mock('lib/miden/back/protector-probe', () => ({ probeHardwareProtector: jest.fn() }));
jest.mock('lib/mobile/useMobileBackHandler', () => ({ useMobileBackHandler: jest.fn() }));
jest.mock('lib/mobile/useSwipeDownToClose', () => ({ useSwipeDownToClose: jest.fn() }));
jest.mock('app/hooks/useBackWithFallback', () => ({ useBackWithFallback: () => mockBack }));
jest.mock('app/layouts/page-active', () => ({
  ...jest.requireActual<typeof import('app/layouts/page-active')>('app/layouts/page-active'),
  usePageActive: () => true
}));
jest.mock('lib/woozie', () => ({
  navigate: jest.fn(),
  useLocation: () => mockLocation,
  Redirect: ({ to }: { to: string }) => <div data-testid="redirect">{to}</div>,
  HistoryAction: { Push: 'pushstate', Replace: 'replacestate' }
}));
jest.mock('screens/deposit-flow/pending-deposit-route', () => ({
  depositNetworkName: (chainId: number) => (chainId === 1 ? 'Ethereum' : 'Base'),
  newDepositPath: () => '/bridge/deposit?new=1'
}));
jest.mock('components/TokenLogo', () => ({ TokenLogo: () => null }));
jest.mock('components/NetworkChip', () => ({ NetworkLogo: () => null }));
jest.mock('components/NetworkModeBanner', () => ({ NetworkModeBanner: () => null }));
jest.mock('components/SpendingLimitChallenge', () => ({ SpendingLimitChallenge: () => null }));
jest.mock('app/icons/v2', () => ({ Icon: () => null, IconName: {} }));
jest.mock('components/flow/FlowLayout', () => ({
  FlowLayout: ({ title, children, footer }: { title: string; children: ReactNode; footer: ReactNode }) => (
    <main>
      <h1>{title}</h1>
      {children}
      <footer>{footer}</footer>
    </main>
  )
}));
jest.mock('screens/generating-transaction/success/TransactionSuccessLayout', () => ({
  TransactionSuccessLayout: ({ title, children }: { title: string; children: ReactNode }) => (
    <main>
      <h1>{title}</h1>
      {children}
    </main>
  ),
  ReceiptRows: ({ rows }: { rows: { label: string; value: string }[] }) =>
    rows.map(({ label, value }) => <p key={label}>{`${label}: ${value}`}</p>)
}));
jest.mock('screens/generating-transaction/components', () => ({
  TransactionStepRow: ({ label, state, meta }: { label: string; state: string; meta?: string }) => (
    <p data-testid={`step-${state}`}>{`${label} ${meta ?? ''}`.trim()}</p>
  )
}));
jest.mock('components/ui/SwipeToConfirm', () => ({
  // A click stands for the completed swipe.
  SwipeToConfirm: ({
    label,
    onConfirm,
    disabled,
    'data-testid': testId
  }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; onConfirm: () => void; 'data-testid': string }) => (
    <button type="button" disabled={disabled} onClick={onConfirm} data-testid={testId}>
      {label}
    </button>
  )
}));
jest.mock('lib/ui/drawer', () => {
  const Part = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return {
    Drawer: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div>{children}</div> : null),
    DrawerContent: Part,
    DrawerHeader: Part,
    DrawerFooter: Part,
    DrawerTitle: Part,
    DrawerDescription: Part
  };
});

const MICRO_USD = 1_000_000n;
const network: BorrowFeeLine = { kind: 'network', token: 'ETH', units: 1n, microUsd: 30_000n };
const { address } = testLoan();
const quoteBase = () => ({
  market: TEST_BASE_MARKET,
  state: testState(),
  accountId: TEST_ACCOUNT,
  address,
  fees: [network],
  feesMicroUsd: 400_000n,
  feeLimitMicroUsd: 30_000n,
  aboveUsualFee: false,
  position: testPosition(),
  quotedAt: Date.now()
});

const show = (page: ReactNode) =>
  render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{page}</SWRConfig>);
const withLoans = (...loans: BorrowLoanView[]) =>
  jest.mocked(useBorrowLoans).mockReturnValue({ loans, isLoading: false, error: false, refetch: jest.fn() });
const withMarkets = (...states: ReturnType<typeof testState>[]) =>
  jest.mocked(useBorrowMarkets).mockReturnValue({ states, isLoading: false, error: false, refetch: jest.fn() });
const loanPage = (view: BorrowLoanView) => {
  withLoans(view);
  return show(<LoanPage loanId={TEST_LOAN_ID} />);
};
const text = (testId: string) => screen.getByTestId(testId).textContent;
const click = (testId: string) => fireEvent.click(screen.getByTestId(testId));
const enabled = (testId: string) => waitFor(() => expect(screen.getByTestId(testId)).toBeEnabled());

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(mockFunds, { ethWei: 2n * ETH, usdcUnits: 2000n * USDC, feeMissing: false });
  mockOpenMarkets.list = [TEST_BASE_MARKET, TEST_ETHEREUM_MARKET];
  mockLocation.search = '';
  withLoans();
  withMarkets(testState());
  useBorrowDraftStore.getState().clear();
  useEarnSideStore.setState({ accountId: '', side: undefined });
});

describe('the review of a new loan', () => {
  const openQuote = (): OpenLoanQuote => ({
    ...quoteBase(),
    kind: 'open',
    ltvBps: 3000n,
    borrowUnits: 500n * USDC,
    send: {
      token: 'ETH',
      faucetId: 'faucet-eth',
      midenDecimals: 8,
      midenUnits: 84_000_000n,
      units: (84n * ETH) / 100n,
      expected: 1n,
      minimum: 1n
    },
    receive: { token: 'USDC', expected: 499n * USDC, minimum: 498n * USDC }
  });
  const review = () => {
    useBorrowDraftStore.getState().write(TEST_ACCOUNT, { usdc: '500' });
    return show(<OpenReview />);
  };
  const quoted = (value: OpenLoanQuote) => jest.mocked(quoteOpenLoan).mockResolvedValue(value);

  it('shows the sale price and the loss with Details closed, in its first frame', async () => {
    quoted(openQuote());
    review();
    expect(screen.queryByTestId('borrow-fees')).not.toBeInTheDocument();
    expect(text('borrow-risk')).toMatch(/\$[\d,]+/);
    expect(text('borrow-risk')).toMatch(/0\.\d+ ETH/);
    await enabled('borrow-sign');
    expect(text('borrow-headline')).toContain('499 USDC');
  });

  it('moves to the loan when the engine stored it, and does not wait for the network', async () => {
    quoted(openQuote());
    jest.mocked(openLoan).mockImplementation(async (_input, deps) => {
      deps.onStarted?.({ loanId: TEST_LOAN_ID, operationId: 'operation' });
      return new Promise(() => undefined);
    });
    review();
    await enabled('borrow-sign');
    click('borrow-sign');
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(borrowLoanPath(TEST_LOAN_ID), HistoryAction.Replace));
    expect(useBorrowDraftStore.getState().usdc).toBe('');
    expect(screen.queryByTestId('redirect')).not.toBeInTheDocument();
  });

  it.each([
    [
      'the relay does not take Borrow',
      () => new BorrowUnavailableError('the relay refused'),
      /not available right now/i
    ],
    ['another tab took the address', () => new BorrowAddressTakenError(), /again/i]
  ])('keeps the amount when %s', async (_, error, message) => {
    quoted(openQuote());
    jest.mocked(openLoan).mockRejectedValue(error());
    review();
    await enabled('borrow-sign');
    click('borrow-sign');
    expect(await screen.findByTestId('borrow-sign-error')).toHaveTextContent(message);
    expect(useBorrowDraftStore.getState().usdc).toBe('500');
    expect(navigate).not.toHaveBeenCalled();
    expect(openLoan).toHaveBeenCalledTimes(1);
  });

  it('offers Base with one tap when the fee on Ethereum is too high', async () => {
    withMarkets(testState(), testState({ market: TEST_ETHEREUM_MARKET }));
    useBorrowDraftStore.getState().write(TEST_ACCOUNT, { marketId: TEST_ETHEREUM_MARKET.id });
    jest
      .mocked(quoteOpenLoan)
      .mockRejectedValue(
        new BorrowQuoteError('fee-too-high', 'fee', { fee: { microUsd: 4n * MICRO_USD, limitMicroUsd: MICRO_USD } })
      );
    review();
    expect(await screen.findByTestId('borrow-problem-fee-too-high')).toHaveTextContent('$4.00');
    expect(screen.getByTestId('borrow-sign')).toBeDisabled();
    click('borrow-use-other');
    expect(useBorrowDraftStore.getState()).toMatchObject({ marketId: TEST_BASE_MARKET.id, usdc: '500' });
  });

  it('goes to the amount page without an amount', () => {
    show(<OpenReview />);
    expect(text('redirect')).toBe('/earn/borrow/new');
  });
});

describe('the amount page', () => {
  it('sends a user with no ETH to Deposit', () => {
    mockFunds.ethWei = 0n;
    show(<OpenAmount />);
    click('borrow-continue');
    expect(navigate).toHaveBeenCalledWith('/bridge/deposit?new=1');
  });

  it('says when the price is not known, and when the pool is closed', () => {
    withMarkets();
    const { unmount } = show(<OpenAmount />);
    expect(screen.getByTestId('borrow-blocked')).toBeInTheDocument();
    expect(screen.getByTestId('borrow-continue')).toBeDisabled();
    unmount();
    withMarkets(testState({ takesLoans: false }));
    show(<OpenAmount />);
    expect(text('borrow-blocked')).toContain('Base');
  });
});

describe('the page of a loan', () => {
  it('works on a cold open, and leaves to the Borrow side of the Earn tab', () => {
    loanPage(testView());
    expect(screen.getByTestId('borrow-debt')).toHaveTextContent('500.00 USDC');
    expect(useEarnSideStore.getState()).toMatchObject({ accountId: TEST_ACCOUNT, side: 'borrow' });
  });

  it('shows nothing while the loans load, and leaves when there is no such loan', () => {
    jest.useFakeTimers();
    try {
      show(<LoanPage loanId="mm1account:9" />);
      expect(navigate).not.toHaveBeenCalled();
      act(() => {
        jest.advanceTimersByTime(2_000);
      });
      expect(navigate).toHaveBeenCalledWith('/earn', HistoryAction.Replace);
    } finally {
      jest.useRealTimers();
    }
  });

  it('puts Repay before Sell ETH when the loan is in danger', () => {
    loanPage(testView({}, { position: dangerPosition() }));
    const buttons = screen.getAllByTestId(/^borrow-rescue-/).map(button => button.textContent);
    expect(buttons).toEqual(['Repay', 'Sell ETH']);
    expect(screen.getByTestId('borrow-danger')).toBeInTheDocument();
  });

  it('shows no limit and no sale price without a price', () => {
    const { unmount } = loanPage(testView({}, { state: null }));
    // The first read still runs, so the page does not say yet that there is no price.
    expect(screen.queryByTestId('borrow-no-price')).not.toBeInTheDocument();
    unmount();
    loanPage(testView({}, { state: null, stale: true }));
    expect(screen.getByTestId('borrow-no-price')).toBeInTheDocument();
    expect(screen.getByTestId('borrow-act-more')).toBeDisabled();
    expect(screen.getByTestId('borrow-debt')).toHaveTextContent('500.00 USDC');
  });

  it('keeps the actions open while only the USDC still travels', () => {
    const { unmount } = loanPage(
      testView({ operation: testOperation({ kind: 'more', step: 'deliver', usdcUnits: '5' }) })
    );
    expect(screen.getByTestId('borrow-moving')).toBeInTheDocument();
    expect(screen.getByTestId('borrow-act-repay')).toBeEnabled();
    unmount();
    loanPage(testView({ operation: testOperation({ kind: 'more', step: 'execute', usdcUnits: '5' }) }));
    expect(screen.getByTestId('borrow-act-repay')).toBeDisabled();
  });

  it('opens the sell page again after a sale that became too large', () => {
    loanPage(testView({ operation: testOperation({ kind: 'sell', status: 'refused', refusal: 'sale-too-large' }) }));
    expect(text('borrow-stopped')).toContain('Nothing was sold');
    click('borrow-stopped-again');
    expect(navigate).toHaveBeenCalledWith(`${borrowLoanPath(TEST_LOAN_ID)}/sell`);
  });
});

describe('ETH that waits on its way back', () => {
  const waiting = (unlockAt?: number) =>
    testView(
      { phase: 'closing', operation: testOperation({ kind: 'take', step: 'unlock', unlockAt }) },
      { position: testPosition({ collateralWei: 0n, debtUnits: 0n }), lockedWei: ETH / 2n }
    );

  it.each([
    ['no time', undefined, /^Your ETH waits on Base$/],
    ['a time that is past', Date.now() - 5_000, /^Your ETH waits on Base$/],
    ['a time', Date.now() + 90_000, /^Your ETH waits on Base 1:\d\d$/]
  ])('shows the amount and no error with %s', (_, unlockAt, step) => {
    loanPage(waiting(unlockAt));
    expect(text('borrow-moving-amount')).toBe('0.5 ETH');
    expect(screen.getByText(/It is safe/)).toBeInTheDocument();
    expect(text('step-active')).toMatch(step);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByTestId('borrow-bring-back')).not.toBeInTheDocument();
  });
});

describe('the way back', () => {
  const returnQuote: LoanReturnQuote = {
    ...quoteBase(),
    kind: 'return',
    receiveEth: { token: 'ETH', expected: ETH / 4n, minimum: 1n },
    staysWei: 0n,
    staysUsdcUnits: 20_000n
  };
  const sale = { ethWei: '1', paidUnits: '1', at: 1, seen: false };

  it('takes the ETH out of Aave first', async () => {
    jest.mocked(quoteLoanAction).mockImplementation(async input => ({
      ...quoteBase(),
      address: input.address,
      kind: 'take',
      amount: input.amount,
      closes: false,
      returnParts: 3,
      receiveEth: { token: 'ETH', expected: ETH / 4n, minimum: 1n }
    }));
    loanPage(
      testView({ phase: 'ended', sale }, { position: testPosition({ debtUnits: 0n, idleUsdcUnits: 12n * USDC }) })
    );
    click('borrow-ended-back');
    await enabled('borrow-return-sign');
    expect(quoteLoanAction).toHaveBeenCalledWith(expect.objectContaining({ kind: 'take', amount: ETH }));
    expect(quoteLoanReturn).not.toHaveBeenCalled();
    expect(text('borrow-return-eth')).toContain('3 parts');
    // The same operation sends the free USDC.
    expect(text('borrow-return-usdc')).toContain('Up to 12 USDC');
    click('borrow-return-sign');
    await waitFor(() => expect(startLoanOperation).toHaveBeenCalledTimes(1));
    expect(bringBack).not.toHaveBeenCalled();
  });

  it('returns only the free money when Aave holds nothing, with the ETH that waited', async () => {
    jest.mocked(quoteLoanReturn).mockResolvedValue(returnQuote);
    loanPage(
      testView(
        { phase: 'ended' },
        {
          position: testPosition({
            collateralWei: 0n,
            debtUnits: 0n,
            idleEthWei: 3n,
            idleWethWei: 4n,
            idleUsdcUnits: 20_000n
          }),
          lockedWei: ETH / 4n
        }
      )
    );
    // The user paid this loan. No sale took place.
    expect(screen.getByText('You paid back the whole loan.')).toBeInTheDocument();
    expect(screen.queryByTestId('borrow-ended')).not.toBeInTheDocument();
    click('borrow-ended-back');
    await enabled('borrow-return-sign');
    expect(quoteLoanReturn).toHaveBeenCalledWith(
      expect.objectContaining({ wei: ETH / 4n + 7n, wethWei: 4n, usdcUnits: 20_000n })
    );
    expect(screen.getByTestId('borrow-return-small')).toBeInTheDocument();
    click('borrow-return-sign');
    await waitFor(() => expect(bringBack).toHaveBeenCalledWith(TEST_LOAN_ID, expect.anything()));
    expect(startLoanOperation).not.toHaveBeenCalled();
  });

  it('says that the USDC waits only after the ETH came back without it', () => {
    const stayed = testPosition({ collateralWei: 0n, debtUnits: 0n, idleUsdcUnits: 12n * USDC });
    const { unmount } = loanPage(
      testView({ phase: 'ended', operation: testOperation({ kind: 'take', status: 'done' }) }, { position: stayed })
    );
    expect(screen.getByTestId('borrow-return-later')).toBeInTheDocument();
    unmount();
    loanPage(testView({ phase: 'ended' }, { position: stayed }));
    expect(screen.queryByTestId('borrow-return-later')).not.toBeInTheDocument();
  });

  it('shows no success for a loan that never left Miden', () => {
    loanPage(testView({ phase: 'closed', operation: testOperation({ kind: 'open', status: 'failed', step: 'send' }) }));
    expect(screen.getByTestId('borrow-not-opened')).toBeInTheDocument();
    expect(screen.queryByTestId('borrow-not-opened-activity')).not.toBeInTheDocument();
  });

  it('says that the ETH is late, and opens its transaction', () => {
    const operation = testOperation({ kind: 'open', status: 'running', step: 'arrive', late: true, sendTxId: 'tx-2' });
    loanPage(testView({ phase: 'opening', operation }));
    expect(screen.getByText('Your ETH is late')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('borrow-late-activity'));
    expect(navigate).toHaveBeenCalledWith('/history-details/tx-2');
  });

  it('names the late arrival, not Aave, when the loan did not open for it', () => {
    const operation = testOperation({ kind: 'open', status: 'refused', step: 'arrive', late: true });
    loanPage(testView({ phase: 'refused', operation }));
    expect(screen.getByText(/came too late/)).toBeInTheDocument();
  });

  it('opens the transaction when the ETH left Miden and did not arrive', () => {
    const operation = testOperation({ kind: 'open', status: 'failed', step: 'arrive', sendTxId: 'tx-1' });
    loanPage(testView({ phase: 'closed', operation }));
    fireEvent.click(screen.getByTestId('borrow-not-opened-activity'));
    expect(navigate).toHaveBeenCalledWith('/history-details/tx-1');
  });

  it('shows the result of the last batch, not an older read, and asks for a new read', () => {
    const view = testView(
      { lastKnown: { collateralWei: ETH.toString(), debtUnits: '400000000', at: 2_000_000 } },
      { position: testPosition({ collateralWei: 0n, debtUnits: 0n, readAt: 1_000_000 }) }
    );
    const refetch = jest.fn();
    jest.mocked(useBorrowLoans).mockReturnValue({ loans: [view], isLoading: false, error: false, refetch });
    render(<LoanPage loanId={TEST_LOAN_ID} />);
    expect(screen.getByTestId('borrow-debt')).toHaveTextContent('400.00 USDC');
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('does not offer the money of an ended loan again while it comes back', () => {
    loanPage(
      testView(
        { phase: 'ended', sale, operation: testOperation({ kind: 'take', step: 'execute', ethWei: ETH.toString() }) },
        { position: testPosition({ debtUnits: 0n }) }
      )
    );
    expect(screen.queryByTestId('borrow-ended-back')).not.toBeInTheDocument();
    expect(screen.getByTestId('borrow-steps')).toBeInTheDocument();
  });

  it('closes an ended loan that holds nothing more', () => {
    loanPage(testView({ phase: 'ended', sale }, { position: testPosition({ collateralWei: 0n, debtUnits: 0n }) }));
    jest.mocked(markBorrowSaleSeen).mockResolvedValue(undefined);
    click('borrow-ended-done');
    expect(markBorrowSaleSeen).toHaveBeenCalledWith(TEST_LOAN_ID);
  });
});

describe('a loan that did not open', () => {
  const refused = (refusal: 'price-fell' | 'fee-too-high') =>
    testView(
      {
        phase: 'refused',
        openedAt: undefined,
        operation: testOperation({ kind: 'open', status: 'refused', refusal, usdcUnits: (900n * USDC).toString() })
      },
      { position: testPosition({ collateralWei: 0n, debtUnits: 0n, idleEthWei: ETH }) }
    );

  it('offers the loan that fits now', () => {
    jest.mocked(retryRefusedLoan).mockResolvedValue(undefined);
    loanPage(refused('price-fell'));
    click('borrow-retry');
    // 40% of 2,000 USD.
    expect(retryRefusedLoan).toHaveBeenCalledWith(TEST_LOAN_ID, 800n * USDC);
  });

  it('offers only the way back while the fee is too high', async () => {
    jest
      .mocked(quoteOpenLoan)
      .mockRejectedValue(
        new BorrowQuoteError('fee-too-high', 'fee', { fee: { microUsd: 3n * MICRO_USD, limitMicroUsd: MICRO_USD } })
      );
    loanPage(refused('fee-too-high'));
    expect(await screen.findByTestId('borrow-problem-fee-too-high')).toHaveTextContent('$3.00');
    expect(screen.queryByTestId('borrow-retry')).not.toBeInTheDocument();
    expect(screen.getByTestId('borrow-bring-back')).toBeEnabled();
  });
});

describe('the page of an action', () => {
  const action = (view: BorrowLoanView, kind: 'sell' | 'repay' | 'more') => {
    withLoans(view);
    return show(<LoanAction loanId={TEST_LOAN_ID} kind={kind} />);
  };
  const amountOf = () => screen.getByTestId<HTMLInputElement>('borrow-act-amount').value;
  const quoted = (change = {}) =>
    jest.mocked(quoteLoanAction).mockImplementation(async input => ({
      ...quoteBase(),
      address: input.address,
      kind: input.kind,
      amount: input.amount,
      closes: input.closes ?? false,
      ...change
    }));

  it('opens with the largest sale that Aave permits, and says how to sell more', async () => {
    quoted();
    const position = dangerPosition();
    action(testView({}, { position }), 'sell');
    const once = ethText(largestSaleWei(position, testState()), 'down');
    expect(text('borrow-act-part')).toBe(`You can sell ${once} now. Sell again after that for more.`);
    await enabled('borrow-act-sign');
    expect(screen.queryByText('Swipe to close')).not.toBeInTheDocument();
  });

  it('goes to the new limit when the quote refuses the sale', async () => {
    jest.mocked(quoteLoanAction).mockImplementation(async input => {
      if (input.amount > ETH / 20n) throw new BorrowQuoteError('above-sale-limit', 'limit', { largestWei: ETH / 20n });
      return { ...quoteBase(), address: input.address, kind: 'sell', amount: input.amount, closes: false };
    });
    action(testView({}, { position: dangerPosition() }), 'sell');
    await waitFor(() => expect(amountOf()).toBe('0.05'));
    expect(text('borrow-act-part')).toContain('0.05 ETH');
    await enabled('borrow-act-sign');
    // The engine gets the quote of the new amount, and only after the user reviewed it.
    expect(startLoanOperation).not.toHaveBeenCalled();
  });

  it('shows a high fee in view before the signature', async () => {
    quoted({ aboveUsualFee: true, feesMicroUsd: 12n * MICRO_USD });
    action(testView({}, { position: dangerPosition() }), 'sell');
    await enabled('borrow-act-sign');
    expect(text('borrow-act-fee')).toContain('$12.00');
  });

  it('shows what a sale costs before the user borrows more', async () => {
    quoted();
    action(testView(), 'more');
    fireEvent.change(screen.getByTestId('borrow-act-amount'), { target: { value: '100' } });
    expect(text('borrow-risk')).toMatch(/ETH/);
    await enabled('borrow-act-sign');
  });

  it('goes back to the loan as soon as the operation is stored', async () => {
    quoted();
    jest.mocked(startLoanOperation).mockImplementation(async (_id, _quote, deps) => {
      deps.onStarted?.({ loanId: TEST_LOAN_ID, operationId: 'operation' });
      return new Promise(() => undefined);
    });
    action(testView(), 'repay');
    fireEvent.change(screen.getByTestId('borrow-act-amount'), { target: { value: '100' } });
    await enabled('borrow-act-sign');
    click('borrow-act-sign');
    await waitFor(() => expect(mockBack).toHaveBeenCalledTimes(1));
  });

  it('waits for the first read on a cold open, and leaves only when it failed', () => {
    const { unmount } = action(testView({}, { position: null, state: null }), 'repay');
    expect(screen.getByRole('heading', { name: 'Repay' })).toBeInTheDocument();
    expect(screen.queryByTestId('redirect')).not.toBeInTheDocument();
    unmount();
    action(testView({}, { position: null, state: null, stale: true }), 'repay');
    expect(text('redirect')).toBe(borrowLoanPath(TEST_LOAN_ID));
  });

  it('goes to the loan page while another operation runs', () => {
    action(testView({ operation: testOperation() }), 'repay');
    expect(text('redirect')).toBe(borrowLoanPath(TEST_LOAN_ID));
  });
});

describe('the switch of the Earn tab', () => {
  const sides = (change: Partial<EarnSides> = {}): EarnSides => ({
    shown: true,
    side: 'earn',
    choose: jest.fn(),
    loans: [],
    canOpen: true,
    ...change
  });

  it('draws only Earn with no market and no loan', () => {
    show(<EarnSwitch sides={sides({ shown: false })}>Earn content</EarnSwitch>);
    expect(screen.getByText('Earn content')).toBeInTheDocument();
    expect(screen.queryByTestId('earn-side-borrow')).not.toBeInTheDocument();
  });

  it('warns on the Earn side about a loan in danger', () => {
    show(
      <EarnSwitch sides={sides({ loans: [testView({}, { position: dangerPosition() })] })}>Earn content</EarnSwitch>
    );
    expect(text('earn-loan-alert')).toContain('12%');
    click('earn-loan-alert-open');
    expect(navigate).toHaveBeenCalledWith(borrowLoanPath(TEST_LOAN_ID));
  });

  it('offers a second loan next to the first one', () => {
    show(<EarnSwitch sides={sides({ side: 'borrow', loans: [testView()] })}>Earn content</EarnSwitch>);
    click('borrow-new');
    expect(navigate).toHaveBeenCalledWith('/earn/borrow/new');
  });

  it('still shows a loan when no market is open', () => {
    mockOpenMarkets.list = [];
    show(<EarnSwitch sides={sides({ side: 'borrow', canOpen: false, loans: [testView()] })}>Earn content</EarnSwitch>);
    expect(screen.getByTestId('borrow-loan-card')).toHaveTextContent('500.00');
    expect(screen.getByTestId('borrow-card-action')).toBeEnabled();
  });
});
