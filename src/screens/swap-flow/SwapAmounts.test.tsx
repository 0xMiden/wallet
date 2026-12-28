import React from 'react';

import { act, render, screen, fireEvent } from '@testing-library/react';
import fs from 'fs';
import path from 'path';

import { FlowPresentationProvider } from 'components/flow/FlowPresentation';
import { useSlideOnReflow } from 'components/flow/useSlideOnReflow';
import { TEST_TOKEN_IETH } from 'lib/miden/swap/testing/registry';
import { hapticLight } from 'lib/mobile/haptics';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';
import { SendStepLayout } from 'screens/send-flow/SendStepLayout';

import { SwapAmounts, SwapAmountsProps } from './SwapAmounts';

// `var`: the platform is read while the modules load, before a `let` here would exist.
var mockPlatform = { mobile: false };
jest.mock('components/flow/useSlideOnReflow', () => ({ useSlideOnReflow: jest.fn() }));

// --- i18n: echo the key back so we can assert against raw translation keys.
// The navbar is hidden while the keyboard is up; drive it per test.

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

// --- Haptics: the swap-direction toggle fires hapticLight before onSwapDirection.
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn()
}));

// --- framer-motion: render `motion.button` as a plain <button> that forwards
//     onClick + DOM props and strips the framer-only `whileTap` prop (which
//     jsdom would otherwise warn about as an unknown DOM attribute).
jest.mock('framer-motion', () => ({
  motion: {
    button: React.forwardRef(({ children, whileTap, animate, transition, ...props }: any, ref: any) => (
      <button ref={ref} data-animate={JSON.stringify(animate)} {...props}>
        {children}
      </button>
    )),
    span: React.forwardRef(({ children, initial, animate, transition, exit, layout, ...props }: any, ref: any) => (
      <span ref={ref} {...props}>
        {children}
      </span>
    )),
    div: React.forwardRef(({ children, initial, animate, transition, ...props }: any, ref: any) => (
      <div ref={ref} data-animate={JSON.stringify(animate)} data-initial={JSON.stringify(initial ?? null)} {...props}>
        {children}
      </div>
    ))
  },
  useReducedMotion: () => false,
  // The amount field's animated figure.
  AnimatePresence: ({ children }: any) => <>{children}</>
}));

// --- Button: forward the props SwapAmounts sets so we can drive/assert the CTA.
jest.mock('components/Button', () => ({
  Button: ({
    title,
    onClick,
    disabled,
    variant,
    accent,
    children,
    'aria-label': ariaLabel,
    'data-testid': dataTestId
  }: {
    title?: string;
    onClick?: () => void;
    disabled?: boolean;
    variant?: string;
    accent?: string;
    children?: React.ReactNode;
    'aria-label'?: string;
    'data-testid'?: string;
  }) => (
    <button
      data-testid={dataTestId}
      data-variant={variant}
      data-accent={accent}
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel}
    >
      {children ?? title}
    </button>
  ),
  ButtonVariant: { Primary: 'primary', Secondary: 'secondary', Ghost: 'ghost' }
}));

// --- SelectAmount: capture every prop SwapAmounts wires in. The two instances
//     are distinguished by their (echoed) label — 'youPay' / 'youReceive'. The
//     mapped UIToken is serialized to `data-token` so we can assert the
//     swapTokenToUIToken transformation, and two buttons surface the
//     onAmountChange / onSelectToken callbacks.
let mockRealAmountDisplay = false;
let mockCapturePrecision = false;
jest.mock('components/AmountInput', () => ({
  ...jest.requireActual('components/AmountInput'),
  AmountInput: (props: any) => {
    if (mockCapturePrecision) {
      return (
        <div data-testid="captured-amount-input" data-label={props.label} data-decimals-limit={props.decimalsLimit} />
      );
    }
    const { AmountInput } = jest.requireActual<typeof import('components/AmountInput')>('components/AmountInput');
    return <AmountInput {...props} />;
  }
}));
let mockOnKeyboard = true;
const mockKeyboardBar = jest.fn();
jest.mock('lib/mobile/amount-keyboard-bar', () => ({
  useAmountKeyboardBar: (...args: unknown[]) => {
    mockKeyboardBar(...args);
    return mockOnKeyboard;
  }
}));
jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isMobile: () => mockPlatform?.mobile ?? false
}));
jest.mock('../send-flow/SelectAmount', () => ({
  SelectAmount: (props: any) => {
    if (mockRealAmountDisplay) {
      const { SelectAmount } = jest.requireActual<typeof import('screens/send-flow/SelectAmount')>(
        'screens/send-flow/SelectAmount'
      );
      return <SelectAmount {...props} />;
    }
    // The label is a styled node now; its text is still 'youPay' / 'youReceive'.
    const key = typeof props.label === 'string' ? props.label : props.label?.props?.children;
    return (
      <div
        data-testid={`select-amount-${key}`}
        data-embedded={String(props.embedded)}
        data-show-balance-helper={String(props.showBalanceHelper)}
        data-show-amount-shortcuts={String(props.showAmountShortcuts)}
        data-show-amount-divider={String(props.showAmountDivider)}
        data-amount={props.amount}
        data-valid={String(props.isValidAmount)}
        data-error={props.error}
        data-hide-error-text={String(Boolean(props.hideErrorText))}
        data-token-label={props.tokenLabel}
        data-token={JSON.stringify(props.token)}
      >
        <button data-testid={`sa-change-${key}`} onClick={() => props.onAmountChange('changed')} />
        <button data-testid={`sa-select-${key}`} onClick={() => props.onSelectToken()} />
      </div>
    );
  }
}));

jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getTestNetworkNameKey: () => 'testnet'
}));

// The testnet document, whose swap tokens name the iETH faucet the labels read.
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => jest.requireActual('lib/epoch/testing/bridge-config').TEST_BRIDGE_CONFIG_SNAPSHOT
}));

type SwapToken = SwapAmountsProps['offerToken'];

const offerToken: SwapToken = {
  symbol: 'IMIDEN',
  faucetId: 'faucet-offer',
  decimals: 8
};

const requestToken: SwapToken = {
  symbol: 'IETH',
  faucetId: 'faucet-req',
  decimals: 8
};

const renderComponent = (props: Partial<SwapAmountsProps> = {}) => {
  const defaults: SwapAmountsProps = {
    offerToken,
    offerBalance: 100,
    offerAmount: '10',
    onOfferAmountChange: jest.fn(),
    onSelectOfferToken: jest.fn(),
    requestToken,
    requestAmount: '5',
    onRequestAmountChange: jest.fn(),
    onSelectRequestToken: jest.fn(),
    onSwapDirection: jest.fn(),
    onConfirm: jest.fn(),
    canProceed: true,
    statusMessage: undefined,
    statusIsError: false
  };
  return render(<SwapAmounts {...defaults} {...props} />);
};

const parseToken = (el: HTMLElement) => JSON.parse(el.getAttribute('data-token') as string);

describe('SwapAmounts', () => {
  it('offers only the source as an amount field in Command and shows the receive quote as output', () => {
    render(
      <FlowPresentationProvider value="command">
        <SwapAmounts
          offerToken={offerToken}
          offerBalance={100}
          offerAmount="1.12345678"
          onOfferAmountChange={jest.fn()}
          onSelectOfferToken={jest.fn()}
          requestToken={requestToken}
          requestAmount="2.5"
          onRequestAmountChange={jest.fn()}
          onSelectRequestToken={jest.fn()}
          onSwapDirection={jest.fn()}
          onConfirm={jest.fn()}
          canProceed
        />
      </FlowPresentationProvider>
    );
    expect(screen.getByTestId('select-amount-youPay')).toHaveAttribute('data-amount', '1.12345678');
    expect(screen.queryByTestId('select-amount-youReceive')).not.toBeInTheDocument();
    expect(screen.getByTestId('command-swap-receive')).toHaveTextContent('2.5');
  });
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('layout & token mapping', () => {
    it('passes each selected token precision to its amount input', () => {
      mockRealAmountDisplay = true;
      mockCapturePrecision = true;
      try {
        renderComponent({
          offerToken: { ...offerToken, decimals: 9 },
          requestToken: { ...requestToken, decimals: 2 }
        });

        const inputs = screen.getAllByTestId('captured-amount-input');
        expect(inputs).toHaveLength(2);
        expect(inputs[0]).toHaveAttribute('data-label', 'youPay');
        expect(inputs[0]).toHaveAttribute('data-decimals-limit', '9');
        expect(inputs[1]).toHaveAttribute('data-label', 'youReceive');
        expect(inputs[1]).toHaveAttribute('data-decimals-limit', '2');
      } finally {
        mockCapturePrecision = false;
        mockRealAmountDisplay = false;
      }
    });

    it('renders both stacked SelectAmount fields (You Pay / You Receive), embedded', () => {
      renderComponent();

      const pay = screen.getByTestId('select-amount-youPay');
      const receive = screen.getByTestId('select-amount-youReceive');

      expect(pay).toBeInTheDocument();
      expect(receive).toBeInTheDocument();
      expect(pay).toHaveAttribute('data-embedded', 'true');
      expect(receive).toHaveAttribute('data-embedded', 'true');
    });

    it('draws no rule under a typed amount on either field', () => {
      renderComponent();

      expect(screen.getByTestId('select-amount-youPay')).toHaveAttribute('data-show-amount-divider', 'false');
      expect(screen.getByTestId('select-amount-youReceive')).toHaveAttribute('data-show-amount-divider', 'false');
    });

    it('names the registry iETH "Test iETH" on its side and leaves another token on its symbol (#477)', () => {
      renderComponent({ requestToken: { ...requestToken, faucetId: TEST_TOKEN_IETH.faucetId } });

      expect(screen.getByTestId('select-amount-youReceive')).toHaveAttribute('data-token-label', 'Test iETH');
      expect(screen.getByTestId('select-amount-youPay')).toHaveAttribute('data-token-label', 'IMIDEN');

      renderComponent({ offerToken: { ...offerToken, symbol: 'IETH', faucetId: TEST_TOKEN_IETH.faucetId } });
      expect(screen.getAllByTestId('select-amount-youPay')[1]).toHaveAttribute('data-token-label', 'Test iETH');
    });

    it('shows the available balance on You Pay but not on You Receive (#461)', () => {
      renderComponent({ offerBalance: 42 });

      const pay = screen.getByTestId('select-amount-youPay');
      const receive = screen.getByTestId('select-amount-youReceive');

      // You Pay: the real spendable balance is passed and the field does not opt
      // out of the helper (relies on SelectAmount's default-on; the on-render is
      // covered by SelectAmount's own unit tests).
      expect(parseToken(pay).balance).toBe(42);
      expect(pay).toHaveAttribute('data-show-balance-helper', 'undefined');
      // You Receive (output): balance helper explicitly off.
      expect(receive).toHaveAttribute('data-show-balance-helper', 'false');

      // Amounts are forwarded verbatim.
      expect(pay).toHaveAttribute('data-amount', '10');
      expect(receive).toHaveAttribute('data-amount', '5');
    });

    it('shows spendable-balance shortcuts only on You Pay', () => {
      renderComponent();

      expect(screen.getByTestId('select-amount-youPay')).toHaveAttribute('data-show-amount-shortcuts', 'true');
      expect(screen.getByTestId('select-amount-youReceive')).toHaveAttribute('data-show-amount-shortcuts', 'undefined');
    });

    it('maps the offer SwapToken to a UIToken carrying the offer balance', () => {
      renderComponent({ offerBalance: 42 });
      expect(parseToken(screen.getByTestId('select-amount-youPay'))).toEqual({
        id: 'faucet-offer',
        name: 'IMIDEN',
        decimals: 8,
        scaleIsKnown: true,
        balance: 42,
        fiatPrice: 0
      });
    });

    it("hands each field the token's own symbol and faucet id, the faucet keying its logo", () => {
      renderComponent({
        offerToken: { symbol: 'IETH', faucetId: 'faucet-ieth', decimals: 8 },
        requestToken: { symbol: 'IBTC', faucetId: 'faucet-ibtc', decimals: 8 }
      });
      const pay = screen.getByTestId('select-amount-youPay');
      const receive = screen.getByTestId('select-amount-youReceive');

      expect(parseToken(pay)).toMatchObject({ name: 'IETH', id: 'faucet-ieth' });
      expect(parseToken(receive)).toMatchObject({ name: 'IBTC', id: 'faucet-ibtc' });
    });

    it('maps the request SwapToken to a UIToken with the default zero balance', () => {
      renderComponent();
      expect(parseToken(screen.getByTestId('select-amount-youReceive'))).toEqual({
        id: 'faucet-req',
        name: 'IETH',
        decimals: 8,
        scaleIsKnown: true,
        balance: 0,
        fiatPrice: 0
      });
    });
  });

  describe('offer amount validation', () => {
    it('is valid with no error when the amount is positive and within balance', () => {
      renderComponent({ offerAmount: '10', offerBalance: 100 });
      const pay = screen.getByTestId('select-amount-youPay');
      expect(pay).toHaveAttribute('data-valid', 'true');
      expect(pay).not.toHaveAttribute('data-error');
    });

    it('is invalid with a balance error when the amount exceeds the balance', () => {
      renderComponent({ offerAmount: '150', offerBalance: 100 });
      const pay = screen.getByTestId('select-amount-youPay');
      expect(pay).toHaveAttribute('data-valid', 'false');
      expect(pay).toHaveAttribute('data-error', 'amountMustBeLessThanBalance');
    });

    it('rejects a typed base unit above an 18-decimal offer balance', () => {
      renderComponent({
        offerToken: { ...offerToken, decimals: 18 },
        offerAmount: '1.000000000000000001',
        offerBalance: 1
      });
      const pay = screen.getByTestId('select-amount-youPay');
      expect(pay).toHaveAttribute('data-valid', 'false');
      expect(pay).toHaveAttribute('data-error', 'amountMustBeLessThanBalance');
    });

    it('shows the precision error before the offer balance error', () => {
      renderComponent({
        offerToken: { ...offerToken, decimals: 2 },
        offerAmount: '1.001',
        offerBalance: 1
      });
      const pay = screen.getByTestId('select-amount-youPay');
      expect(pay).toHaveAttribute('data-valid', 'false');
      expect(pay).toHaveAttribute('data-error', 'amountExceedsTokenDecimals');
    });

    it('is invalid with no error when the amount is zero (fails the > 0 check first)', () => {
      renderComponent({ offerAmount: '0', offerBalance: 100 });
      const pay = screen.getByTestId('select-amount-youPay');
      expect(pay).toHaveAttribute('data-valid', 'false');
      expect(pay).not.toHaveAttribute('data-error');
    });

    it('treats an amount exactly equal to the balance as valid (not exceeding)', () => {
      renderComponent({ offerAmount: '100', offerBalance: 100 });
      const pay = screen.getByTestId('select-amount-youPay');
      expect(pay).toHaveAttribute('data-valid', 'true');
      expect(pay).not.toHaveAttribute('data-error');
    });
  });

  describe('missing fee asset', () => {
    it('keeps the pay field red but draws the message itself, under the token', () => {
      renderComponent({ feeAssetMissing: true, offerAmount: '' });

      const pay = screen.getByTestId('select-amount-youPay');
      expect(pay).toHaveAttribute('data-error', 'insufficientFeeAsset');
      expect(pay).toHaveAttribute('data-hide-error-text', 'true');
      const notice = screen.getByTestId('swap-fee-notice');
      // After the field (whose last row is the token selector), not between the amount and token.
      expect(pay.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      // The shared error line, as a standing condition rather than an alert.
      expect(notice).toHaveAttribute('role', 'note');
      expect(notice).toHaveClass('text-negative-ink');
      expect(notice).not.toHaveClass('text-red-500');
      expect(notice).toHaveTextContent('insufficientFeeAssetShort');
    });

    it('is the note alone, with no link or button', () => {
      renderComponent({ feeAssetMissing: true, offerAmount: '' });

      const notice = screen.getByTestId('swap-fee-notice');
      expect(notice.querySelector('button, a')).toBeNull();
    });

    it('shows no notice, and lets the field draw its own errors, when the fee asset is there', () => {
      renderComponent({ offerAmount: '150', offerBalance: 100 });

      expect(screen.queryByTestId('swap-fee-notice')).not.toBeInTheDocument();
      expect(screen.getByTestId('select-amount-youPay')).toHaveAttribute('data-hide-error-text', 'false');
    });
  });

  describe('request amount validation', () => {
    it('is valid when the request amount is positive', () => {
      renderComponent({ requestAmount: '3' });
      expect(screen.getByTestId('select-amount-youReceive')).toHaveAttribute('data-valid', 'true');
    });

    it('is invalid when the request amount is zero/empty', () => {
      renderComponent({ requestAmount: '0' });
      expect(screen.getByTestId('select-amount-youReceive')).toHaveAttribute('data-valid', 'false');
    });

    it('shows a precision error for a request amount the token cannot represent', () => {
      renderComponent({ requestToken: { ...requestToken, decimals: 2 }, requestAmount: '1.001' });
      const receive = screen.getByTestId('select-amount-youReceive');
      expect(receive).toHaveAttribute('data-valid', 'false');
      expect(receive).toHaveAttribute('data-error', 'amountExceedsTokenDecimals');
    });
  });

  describe('field callbacks', () => {
    it('wires the offer field onAmountChange / onSelectToken to the offer handlers', () => {
      const onOfferAmountChange = jest.fn();
      const onSelectOfferToken = jest.fn();
      renderComponent({ onOfferAmountChange, onSelectOfferToken });

      fireEvent.click(screen.getByTestId('sa-change-youPay'));
      expect(onOfferAmountChange).toHaveBeenCalledWith('changed');

      fireEvent.click(screen.getByTestId('sa-select-youPay'));
      expect(onSelectOfferToken).toHaveBeenCalledTimes(1);
    });

    it('wires the request field onAmountChange / onSelectToken to the request handlers', () => {
      const onRequestAmountChange = jest.fn();
      const onSelectRequestToken = jest.fn();
      renderComponent({ onRequestAmountChange, onSelectRequestToken });

      fireEvent.click(screen.getByTestId('sa-change-youReceive'));
      expect(onRequestAmountChange).toHaveBeenCalledWith('changed');

      fireEvent.click(screen.getByTestId('sa-select-youReceive'));
      expect(onSelectRequestToken).toHaveBeenCalledTimes(1);
    });
  });

  describe('swap-direction toggle', () => {
    it('fires haptic feedback then onSwapDirection when tapped', () => {
      const onSwapDirection = jest.fn();
      renderComponent({ onSwapDirection });

      fireEvent.click(screen.getByLabelText('swapDirection'));

      expect(hapticLight).toHaveBeenCalledTimes(1);
      expect(onSwapDirection).toHaveBeenCalledTimes(1);
    });

    it('keeps one pay side and one receive side however many times it flips', () => {
      renderComponent();

      for (let i = 0; i < 3; i += 1) fireEvent.click(screen.getByLabelText('swapDirection'));

      expect(screen.getAllByTestId('swap-pay-side')).toHaveLength(1);
      expect(screen.getAllByTestId('swap-receive-side')).toHaveLength(1);
    });
  });

  describe('confirm CTA', () => {
    it('renders the review button enabled and calls onConfirm when clicked', () => {
      const onConfirm = jest.fn();
      renderComponent({ onConfirm, canProceed: true });

      const cta = screen.getByTestId('swap-review-submit');
      expect(cta).toHaveTextContent('reviewSwap');
      expect(cta).toHaveAttribute('data-variant', 'primary');
      expect(cta).not.toBeDisabled();

      fireEvent.click(cta);
      expect(onConfirm).toHaveBeenCalledTimes(1);
    });

    it('gives the review button the swap flow colour', () => {
      renderComponent({ canProceed: true });

      expect(screen.getByTestId('swap-review-submit')).toHaveAttribute('data-accent', 'swap');
    });

    it('disables the review button when canProceed is false', () => {
      renderComponent({ canProceed: false });
      expect(screen.getByTestId('swap-review-submit')).toBeDisabled();
    });
  });

  describe('direction toggle', () => {
    it('turns the arrow another half turn on each press and lifts the two sides past each other', () => {
      const onSwapDirection = jest.fn();
      renderComponent({ onSwapDirection });

      // Earlier renders in this file stay mounted, so take the newest of each.
      const latest = (testId: string) => screen.getAllByTestId(testId).at(-1)!;
      const toggle = screen.getAllByRole('button', { name: 'swapDirection' }).at(-1)!;
      expect(JSON.parse(toggle.getAttribute('data-animate')!)).toEqual({ rotate: 0 });

      // Nothing lifts before the first press.
      expect(JSON.parse(latest('swap-pay-side').getAttribute('data-initial')!)).toBe(false);
      expect(JSON.parse(latest('swap-receive-side').getAttribute('data-initial')!)).toBe(false);

      fireEvent.click(toggle);
      expect(onSwapDirection).toHaveBeenCalledTimes(1);
      expect(JSON.parse(toggle.getAttribute('data-animate')!)).toEqual({ rotate: 180 });
      // The two sides enter from opposite directions, so they read as trading places.
      expect(JSON.parse(latest('swap-pay-side').getAttribute('data-initial')!)).toEqual({ y: -24, opacity: 0 });
      expect(JSON.parse(latest('swap-receive-side').getAttribute('data-initial')!)).toEqual({ y: 24, opacity: 0 });

      fireEvent.click(toggle);
      expect(JSON.parse(toggle.getAttribute('data-animate')!)).toEqual({ rotate: 360 });
    });
  });

  describe('direction toggle colour', () => {
    it('draws the arrow in the swap on-colour, never a fixed white', () => {
      renderComponent();

      const toggle = screen.getAllByRole('button', { name: 'swapDirection' }).at(-1)!;
      expect(toggle).toHaveClass('bg-accent-swap', 'text-accent-swap-on');
      expect(toggle).not.toHaveClass('text-pure-white');
    });
  });

  describe('status message', () => {
    it('renders nothing when no status message is provided', () => {
      renderComponent({ statusMessage: undefined });
      expect(screen.queryByText('fetching price')).not.toBeInTheDocument();
    });

    it('explains the receive target only once an amount to receive is typed', () => {
      const { unmount } = renderComponent({ requestEdited: true, requestAmount: '' });
      expect(screen.queryByTestId('swap-receive-target-note')).not.toBeInTheDocument();
      unmount();
      renderComponent({ requestEdited: true, requestAmount: '2' });
      expect(screen.getByTestId('swap-receive-target-note')).toBeInTheDocument();
    });

    it('renders a neutral status message when statusIsError is false', () => {
      renderComponent({ statusMessage: 'fetching price', statusIsError: false });
      const msg = screen.getByText('fetching price');
      expect(msg).toBeInTheDocument();
      expect(msg).toHaveClass('text-muted');
      expect(msg).not.toHaveClass('text-negative-tint-ink');
    });

    it('renders an error-styled status message when statusIsError is true', () => {
      renderComponent({ statusMessage: 'pair unavailable', statusIsError: true });
      const msg = screen.getByText('pair unavailable');
      expect(msg).toBeInTheDocument();
      expect(msg).toHaveClass('text-negative-tint-ink');
      expect(msg).not.toHaveClass('text-muted');
    });
  });
});

describe('SwapAmounts — CTA', () => {
  // Not just the same padding: the same component, so the CTA gets the send steps' slide-on-reflow
  // too. Building its own footer is why swap snapped twice on every keyboard close while send only
  // hopped once.
  it("pins its CTA with the same footer a send step uses, so both flows' buttons line up", () => {
    renderComponent();
    const swapFooter = screen.getAllByTestId('swap-review-submit').at(-1)!.closest('[data-flow-footer]');

    render(
      <SendStepLayout tabRoot title="send" footer={<button>send cta</button>}>
        <p>content</p>
      </SendStepLayout>
    );
    const sendFooter = screen.getByText('send cta').parentElement;

    expect(swapFooter).toHaveAttribute('data-flow-footer');
    expect(useSlideOnReflow).toHaveBeenCalledWith(expect.objectContaining({ current: swapFooter }));
    expect(swapFooter?.className).toBe(sendFooter?.className);
    // The keyboard-aware cushion, not the old fixed pb-24. It keeps the navbar-cushion tag: the
    // docked bar draws over the page, so the CTA clears it for as long as it is up.
    expect(swapFooter?.className).toContain('--keyboard-height');
    expect(swapFooter?.getAttribute('data-navbar-cushion')).toBe('true');
  });

  // The footer no longer reads the navbar flag itself: FlowFooter keeps the step cushion and tags
  // the footer, and main.css collapses a tagged cushion to 16px while the navbar is hidden, in the
  // same reflow as the keyboard inset.
  it('drops to a 16px cushion while the navbar is hidden (keyboard up), and keeps the step cushion otherwise', () => {
    renderComponent();
    const footer = screen.getAllByTestId('swap-review-submit').at(-1)!.closest('[data-flow-footer]')!;
    expect(footer.className).toContain('pb-[calc(max(');
    expect(footer).toHaveAttribute('data-navbar-cushion', 'true');

    const css = fs.readFileSync(path.join(__dirname, '../../main.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const collapse = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g), ([, selector = '', body = '']) => ({
      selector: selector.trim(),
      body: body.trim()
    })).filter(rule => rule.selector === "body[data-hide-navbar] [data-navbar-cushion='true']");
    expect(
      collapse.some(rule =>
        /(^|;)\s*padding-bottom:\s*calc\(1rem \+ var\(--wallet-control-safe-bottom, 0px\)\)\s*(;|$)/.test(rule.body)
      )
    ).toBe(true);
  });

  it('asks for an amount first, waits on the quote, then offers the review', () => {
    const cta = () => screen.getByTestId('swap-review-submit');
    const quoteStatus = () => screen.queryByRole('status', { name: 'calculatingQuote' });

    const awaiting = renderComponent({ offerAmount: '', requestLoading: false });
    expect(cta()).toHaveTextContent('enterAmount');
    expect(cta()).toHaveAccessibleName('enterAmount');
    expect(quoteStatus()).toBeNull();
    awaiting.unmount();

    const loading = renderComponent({ offerAmount: '10', requestLoading: true });
    expect(quoteStatus()).toBeInTheDocument();
    // The dots replace the label, not the button's name: it still says what it does.
    expect(cta()).not.toHaveTextContent('reviewSwap');
    expect(cta()).toHaveAccessibleName('reviewSwap');
    loading.unmount();

    renderComponent({ offerAmount: '10', requestLoading: false });
    expect(cta()).toHaveTextContent('reviewSwap');
    expect(quoteStatus()).toBeNull();
  });
});

jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));

describe('user-visible swap amount reports', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.mocked(reportUserVisibleError).mockClear();
    mockRealAmountDisplay = true;
  });
  afterEach(() => {
    mockRealAmountDisplay = false;
    jest.useRealTimers();
  });
  it('reports an over-balance offer on the real amount field', () => {
    renderComponent({ offerAmount: '150', offerBalance: 100 });
    act(() => jest.advanceTimersByTime(1000));
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([['amountMustBeLessThanBalance', 'field']]);
  });
  it('reports the visible fee line once rather than its hidden field error', () => {
    renderComponent({ feeAssetMissing: true, offerAmount: '' });
    expect(screen.getByTestId('swap-fee-notice')).toHaveTextContent('insufficientFeeAssetShort');
    act(() => jest.advanceTimersByTime(1000));
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([['insufficientFeeAssetShort', 'inline']]);
  });
  it('does not report calculating status copy', () => {
    renderComponent({ offerAmount: '1', offerBalance: 100, statusMessage: 'swapCalculating', statusIsError: false });
    act(() => jest.advanceTimersByTime(1000));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });
});

jest.mock('components/ui/AnimatedNumber', () => ({
  AnimatedNumber: ({ value }: { value: number }) => <span>{value}</span>
}));

describe('percentages of the You Pay balance', () => {
  beforeEach(() => {
    mockPlatform.mobile = true;
    mockKeyboardBar.mockClear();
  });
  afterEach(() => {
    mockPlatform.mobile = false;
    mockOnKeyboard = true;
  });

  it('go on the iPhone keyboard and fill the amount to pay', () => {
    const props = { onOfferAmountChange: jest.fn(), onRequestAmountChange: jest.fn() };
    renderComponent({ offerBalance: 100, ...props });

    const [, items, onTap] = mockKeyboardBar.mock.lastCall;
    expect(items.map(({ id }: { id: string }) => id)).toEqual(['25', '50', '75', 'max']);
    onTap('25');
    expect(props.onOfferAmountChange).toHaveBeenCalledWith('25');
    expect(props.onRequestAmountChange).not.toHaveBeenCalled();
    expect(screen.queryByTestId('amount-shortcuts')).not.toBeInTheDocument();
  });

  it('sit under the button where there is no native row', () => {
    mockOnKeyboard = false;
    const onOfferAmountChange = jest.fn();
    renderComponent({ offerBalance: 100, onOfferAmountChange });
    fireEvent.click(screen.getByTestId('swap-amount-50'));
    expect(onOfferAmountChange).toHaveBeenCalledWith('50');
  });

  it('stay on the keyboard, off, for a token with no balance', () => {
    const onOfferAmountChange = jest.fn();
    renderComponent({ offerBalance: 0, onOfferAmountChange });
    const [, items, onTap] = mockKeyboardBar.mock.lastCall;
    expect(items.map(({ disabled }: { disabled: boolean }) => disabled)).toEqual([true, true, true, true]);
    onTap('max');
    expect(onOfferAmountChange).not.toHaveBeenCalled();
  });

  it('are off while the amount to pay is being worked out', () => {
    const onOfferAmountChange = jest.fn();
    renderComponent({ offerBalance: 100, onOfferAmountChange, offerLoading: true });
    const [, items, onTap] = mockKeyboardBar.mock.lastCall;
    expect(items[0].disabled).toBe(true);
    onTap('max');
    expect(onOfferAmountChange).not.toHaveBeenCalled();
  });
});
