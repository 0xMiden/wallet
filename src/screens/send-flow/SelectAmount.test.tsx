import React from 'react';

import { act, render, screen, fireEvent } from '@testing-library/react';
import fs from 'fs';
import path from 'path';

import { stepFooterCushionClass } from 'components/flow/footer-cushion';
import { useSlideOnReflow } from 'components/flow/useSlideOnReflow';
import { hapticLight } from 'lib/mobile/haptics';
import { isMobile } from 'lib/platform';
import { USD_QUOTE_MAX_AGE_MS } from 'lib/prices/amount';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';
import { PRIMARY_HEX } from 'utils/brand-colors';

import { SelectAmount, SelectAmountProps } from './SelectAmount';
import { UIToken } from './types';
const mockQuotePrices: Record<string, number> = {};
let mockQuoteObservedAt: number | undefined;
jest.mock('lib/miden/swap/tokens', () => ({
  tokenQuote: (_prices: unknown, id: string) =>
    (mockQuotePrices[id] ?? 0) > 0
      ? {
          price: mockQuotePrices[id],
          observedAt: mockQuoteObservedAt ?? Date.now(),
          change24h: 0,
          percentageChange24h: 0
        }
      : undefined
}));

// Hex -> the `rgb(r, g, b)` form jsdom normalizes an inline `style.backgroundColor` to.
const asRgb = (hex: string): string => {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};

// --- i18n: interpolate the `{ value }` option so approxFiatValue is assertable.
jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && typeof opts === 'object' && 'value' in opts
        ? `${key}:${opts.value}`
        : opts && 'amount' in opts
          ? `${key}:${opts.amount}`
          : key
  })
}));

// --- Platform / haptics.
jest.mock('lib/platform', () => ({
  isMobile: jest.fn(() => false),
  isExtension: () => false,
  isIOS: () => false,
  isAndroid: () => false
}));

jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn()
}));

jest.mock('components/flow/useSlideOnReflow', () => ({ useSlideOnReflow: jest.fn() }));

// --- Child components: stub out presentational internals, but keep the passed
//     nodes (tokenSelector / label / helper) so SelectAmount's own JSX renders.
jest.mock('components/TokenLogo', () => ({
  TokenLogo: ({ faucetId, size }: { faucetId: string | undefined; size?: string }) => (
    <span data-testid="token-logo" data-faucet-id={faucetId} data-size={size} />
  )
}));

jest.mock('components/Button', () => ({
  Button: ({
    title,
    onClick,
    disabled,
    accent
  }: {
    title?: string;
    onClick?: () => void;
    disabled?: boolean;
    accent?: string;
  }) => (
    <button data-testid="confirm-btn" data-accent={accent} onClick={onClick} disabled={disabled}>
      {title}
    </button>
  ),
  ButtonVariant: { Primary: 'Primary', Secondary: 'Secondary', Ghost: 'Ghost' }
}));

jest.mock('app/icons/v2', () => ({
  Icon: ({ name, className }: { name: string; className?: string }) => (
    <span data-testid="icon" data-name={name} className={className} />
  ),
  IconName: { ChevronDown: 'chevron-down', ChevronRightLucide: 'chevron-right', Globe: 'Globe' }
}));

// Callback fixtures separate canonical amounts from localized display text.
type OnValueChange = NonNullable<
  React.ComponentProps<typeof import('components/AmountInput').AmountInput>['onValueChange']
>;

let mockUseRealAmountInput = false;
jest.mock('components/AmountInput', () => {
  const StubAmountInput = ({
    label,
    value,
    error,
    invalid,
    helper,
    secondary,
    tokenSelector,
    showDivider,
    onValueChange,
    'data-testid': dataTestId
  }: {
    label?: React.ReactNode;
    value?: string;
    error?: string;
    invalid?: boolean;
    helper?: React.ReactNode;
    secondary?: React.ReactNode;
    tokenSelector?: React.ReactNode;
    showDivider?: boolean;
    onValueChange?: OnValueChange;
    'data-testid'?: string;
  }) => (
    <div
      data-testid="amount-input"
      data-forwarded-testid={dataTestId}
      data-show-divider={String(showDivider)}
      data-invalid={String(invalid)}
    >
      <div data-testid="ai-label">{label}</div>
      {error !== undefined && <div data-testid="ai-error">{error}</div>}
      {secondary}
      {helper !== undefined && <div data-testid="ai-helper">{helper}</div>}
      <div data-testid="ai-token-selector">{tokenSelector}</div>
      <div data-testid="ai-value">{value}</div>
      <button
        data-testid="ai-change-formatted"
        onClick={() => onValueChange?.('1.5', 'n', { formatted: '۱.۵', value: '1.5', float: 1.5 })}
      />
      <button
        data-testid="ai-change-value"
        onClick={() => onValueChange?.('rawVal', 'n', { formatted: '', value: 'rawVal', float: null })}
      />
      <button data-testid="ai-change-value-novalues" onClick={() => onValueChange?.('rawVal2', 'n', undefined)} />
      <button data-testid="ai-change-empty" onClick={() => onValueChange?.(undefined, 'n', undefined)} />
    </div>
  );
  return {
    AmountInput: (props: React.ComponentProps<typeof import('components/AmountInput').AmountInput>) => {
      const Component = mockUseRealAmountInput
        ? jest.requireActual<typeof import('components/AmountInput')>('components/AmountInput').AmountInput
        : StubAmountInput;
      return <Component {...props} />;
    }
  };
});

const baseToken = (overrides: Partial<UIToken> = {}): UIToken => ({
  id: 't1',
  name: 'USDC',
  decimals: 6,
  balance: 200,
  fiatPrice: 0.2,
  scaleIsKnown: true,
  ...overrides
});

const renderComponent = (props: Partial<SelectAmountProps> = {}) => {
  const defaults: SelectAmountProps = {
    token: baseToken(),
    amount: '10',
    isValidAmount: true,
    onAmountChange: jest.fn(),
    onSelectToken: jest.fn(),
    onConfirm: jest.fn()
  };
  const token = props.token ?? defaults.token;
  if (token) mockQuotePrices[token.id] = token.fiatPrice ?? 0;
  return render(<SelectAmount {...defaults} {...props} />);
};

describe('SelectAmount', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockQuoteObservedAt = undefined;
    (isMobile as jest.Mock).mockReturnValue(false);
  });

  it.each([true, false])('marks a cleared amount invalid without an error message (mobile: %s)', mobile => {
    jest.mocked(isMobile).mockReturnValue(mobile);
    renderComponent({ amount: '', isValidAmount: false, error: 'invalidAmount' });

    expect(screen.getByTestId('amount-input')).toHaveAttribute('data-invalid', 'true');
    expect(screen.queryByTestId('ai-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('ai-helper')).toHaveTextContent('available 200 USDC');
    expect(screen.getByTestId('confirm-btn')).toBeDisabled();
  });

  it('expires the available-balance USD estimate without a store update', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-10-22T12:00:00Z'));
    mockQuotePrices.t1 = 0.2;
    mockQuoteObservedAt = Date.now();
    try {
      renderComponent();
      expect(screen.getByTestId('ai-helper')).toHaveTextContent('approxFiatValue:$40.00');

      act(() => jest.advanceTimersByTime(USD_QUOTE_MAX_AGE_MS));
      expect(screen.getByTestId('ai-helper')).toHaveTextContent('approxFiatValue:$40.00');
      act(() => jest.advanceTimersByTime(1));

      expect(screen.getByTestId('ai-helper')).not.toHaveTextContent('approxFiatValue');
    } finally {
      jest.useRealTimers();
    }
  });

  it('applies a percentage shortcut from the selected token balance when enabled', () => {
    const onAmountChange = jest.fn();
    renderComponent({
      showAmountShortcuts: true,
      token: baseToken({ balance: 12.345678 }),
      onAmountChange
    });

    fireEvent.click(screen.getByTestId('amount-shortcut-25'));
    expect(onAmountChange).toHaveBeenCalledWith('3.086419');
  });

  describe('page variant', () => {
    it('renders the network pill, amount field, token logo, balance helper and confirm CTA', () => {
      renderComponent();

      // Network pill (default showNetworkPill = true).
      expect(screen.getByText('miden')).toBeInTheDocument();

      // The token's faucet keys its logo.
      const logo = screen.getByTestId('token-logo');
      expect(logo).toHaveAttribute('data-faucet-id', 't1');
      expect(logo).toHaveAttribute('data-size', 'sm');

      // Token name chip + chevron icon.
      expect(screen.getByText('USDC')).toBeInTheDocument();
      expect(screen.getByTestId('icon')).toHaveAttribute('data-name', 'chevron-down');
      expect(screen.getByTestId('send-token-selector')).toHaveClass('rounded-full', 'bg-input-bg');

      // Default label + forwarded testid.
      expect(screen.getByTestId('ai-label')).toHaveTextContent('selectAmount');
      expect(screen.getByTestId('amount-input')).toHaveAttribute('data-forwarded-testid', 'send-amount-input');

      // Balance helper: trimmed balance + fiat value (200 * 0.2 = $40.00).
      const helper = screen.getByTestId('ai-helper');
      expect(helper).toHaveTextContent('available 200 USDC');
      expect(helper).toHaveTextContent('approxFiatValue:$40.00');

      // Confirm CTA enabled with default title.
      const confirm = screen.getByTestId('confirm-btn');
      expect(confirm).toHaveTextContent('confirm');
      expect(confirm).not.toBeDisabled();
    });

    it('trims trailing zeros but preserves real decimals in the balance helper', () => {
      renderComponent({ token: baseToken({ balance: 200.5, fiatPrice: 1 }) });
      const helper = screen.getByTestId('ai-helper');
      expect(helper).toHaveTextContent('available 200.5 USDC');
      expect(helper).toHaveTextContent('approxFiatValue:$200.50');
    });

    it('leaves the token name out of the balance when the selector under it says it', () => {
      renderComponent({ showBalanceSymbol: false });
      const helper = screen.getByTestId('ai-helper');
      expect(helper).toHaveTextContent('balanceAvailable:200');
      expect(helper).not.toHaveTextContent('USDC');
    });

    it('never quotes an available balance above the real one', () => {
      // The fee reserve makes a long fractional tail the normal case for the
      // native token: a 12.345678 balance caps at 12.045677999999999. Rounded to
      // 4dp that reads "12.0457" — more than the form will accept — so a user
      // typing the quoted figure back in is rejected as over balance, with no Max
      // button to fall back on. Rounding down cannot overstate it.
      renderComponent({ token: baseToken({ balance: 12.045677999999999, fiatPrice: 0 }) });
      const helper = screen.getByTestId('ai-helper');
      expect(helper).toHaveTextContent('available 12.0456 USDC');
      expect(helper).not.toHaveTextContent('12.0457');
    });

    it('calls onConfirm when the enabled confirm button is clicked', () => {
      const onConfirm = jest.fn();
      renderComponent({ onConfirm });
      fireEvent.click(screen.getByTestId('confirm-btn'));
      expect(onConfirm).toHaveBeenCalledTimes(1);
    });

    it('disables the confirm button when the amount is invalid', () => {
      renderComponent({ isValidAmount: false });
      expect(screen.getByTestId('confirm-btn')).toBeDisabled();
    });

    it('disables the confirm button when there is no token', () => {
      renderComponent({ token: undefined });
      expect(screen.getByTestId('confirm-btn')).toBeDisabled();
    });

    it('disables the confirm button when onConfirm is omitted even if the amount is valid', () => {
      renderComponent({ onConfirm: undefined });
      expect(screen.getByTestId('confirm-btn')).toBeDisabled();
    });

    it('uses the confirmTitle override for the CTA', () => {
      renderComponent({ confirmTitle: 'Swap Now' });
      expect(screen.getByTestId('confirm-btn')).toHaveTextContent('Swap Now');
    });

    it('draws the confirm CTA in the accent it is given', () => {
      renderComponent({ accent: 'earn' });
      expect(screen.getByTestId('confirm-btn')).toHaveAttribute('data-accent', 'earn');
    });

    // 12px text needs 4.5:1, which white on the light fills never reaches: the flow's ink on its tint.
    it('draws the network pill in the flow ink on its tint', () => {
      renderComponent({ accent: 'send' });

      const pill = screen.getByText('miden');
      expect(pill).toHaveClass('bg-accent-send-tint', 'text-accent-send-ink');
      expect(pill).not.toHaveClass('text-pure-white', 'bg-accent-send');
    });

    it('hides the network pill when showNetworkPill is false', () => {
      renderComponent({ showNetworkPill: false });
      expect(screen.queryByText('miden')).not.toBeInTheDocument();
    });

    // The amount typed here is converted to base units with `token.decimals`.
    // When those are the unknown-token placeholder's guess of 6, a "1" typed for
    // an 18-decimal faucet is a millionth of what the screen says — so the flow
    // stops at the point of entry rather than at the confirmation.
    describe('a token whose scale never resolved', () => {
      const unscaled = () => baseToken({ name: 'Unknown', scaleIsKnown: false });

      it('blocks the confirm CTA', () => {
        renderComponent({ token: unscaled() });
        expect(screen.getByTestId('confirm-btn')).toBeDisabled();
      });

      it('says so in place of an available balance it cannot vouch for', () => {
        renderComponent({ token: unscaled() });
        const helper = screen.getByTestId('ai-helper');
        expect(helper).toHaveTextContent('unknownTokenScale');
        expect(helper).not.toHaveTextContent('available');
      });

      it('withholds the fiat estimate, which is that same balance times a price', () => {
        renderComponent({ token: unscaled() });
        expect(screen.getByTestId('ai-helper')).not.toHaveTextContent('approxFiatValue');
      });
    });

    it.each([true, false])(
      'shows a balance whose read is still pending as loading, with no figure or fiat estimate (scale known: %s)',
      scaleIsKnown => {
        renderComponent({ token: { ...baseToken({ scaleIsKnown }), balance: null } });
        const helper = screen.getByTestId('ai-helper');
        expect(helper).toHaveTextContent(/^loading$/);
        expect(helper).not.toHaveTextContent('approxFiatValue');
      }
    );

    it('hides the balance helper when showBalanceHelper is false', () => {
      renderComponent({ showBalanceHelper: false });
      expect(screen.getByTestId('ai-helper')).not.toHaveTextContent('available');
    });

    it('omits the misleading "$0.00" fiat line when the token has no fiat price (swap DEX tokens, #461)', () => {
      renderComponent({ token: baseToken({ balance: 5, fiatPrice: 0 }) });
      const helper = screen.getByTestId('ai-helper');
      expect(helper).toHaveTextContent('available');
      expect(helper).not.toHaveTextContent('approxFiatValue');
    });

    it('shows the available-balance helper even in embedded mode when showBalanceHelper is on (#461)', () => {
      // The swap "You Pay" field is embedded but must still show how much is
      // spendable — previously embedded mode always stripped the helper.
      renderComponent({ embedded: true, token: baseToken({ balance: 200 }) });
      expect(screen.getByTestId('ai-helper')).toHaveTextContent('available');
    });

    it('keeps the balance helper off an embedded field when showBalanceHelper is false (swap "You Receive")', () => {
      renderComponent({ embedded: true, showBalanceHelper: false });
      expect(screen.getByTestId('ai-helper')).not.toHaveTextContent('available');
    });

    it('renders children below the amount field', () => {
      renderComponent({ children: <div data-testid="extra-child">extra</div> });
      expect(screen.getByTestId('extra-child')).toBeInTheDocument();
    });

    it('applies the mobile horizontal padding when isMobile() is true', () => {
      (isMobile as jest.Mock).mockReturnValue(true);
      const { container } = renderComponent();
      expect(container.firstChild).toHaveClass('px-8');
      expect(container.firstChild).not.toHaveClass('px-6');
    });

    it('applies the desktop horizontal padding when isMobile() is false', () => {
      const { container } = renderComponent();
      expect(container.firstChild).toHaveClass('px-6');
    });

    // The earn deposit step's header sits on the 16px page margin: the field takes it on every
    // platform, and starts where the earn pages' first line does.
    it.each([true, false])('takes the page margin and the earn start with pageInset (mobile: %s)', mobile => {
      jest.mocked(isMobile).mockReturnValue(mobile);
      const { container } = renderComponent({ pageInset: true });

      const page = container.firstElementChild;
      expect(page).toHaveClass('px-4');
      expect(page).not.toHaveClass('px-6');
      expect(page).not.toHaveClass('px-8');
      const body = page?.firstElementChild;
      expect(body).toHaveClass('pt-7');
      expect(body).not.toHaveClass('pt-10');
    });

    // #1109: the CTA's bottom padding is the shared cushion, never a literal of its own, so it follows the tab bar
    // (and drops to 1rem on the slide pages that host this step) instead of pinning a fixed 6rem.
    it('pins its CTA on the shared cushion', () => {
      const { container } = renderComponent();
      const footer = container.querySelector('[data-navbar-cushion="true"]');
      expect(footer).not.toBeNull();
      expect(footer).toHaveClass('pt-4');
      expect(footer).toHaveClass(stepFooterCushionClass());
      expect(footer!.className).not.toContain('6rem');

      // Keyboard padding snaps (lib/mobile/keyboard-inset.ts): animating it reflows every frame. The
      // footer adds no transition of its own, and main.css exempts a flow footer's cushion collapse.
      expect(footer!.className).not.toContain('transition-[padding-bottom]');
      expect(footer).toHaveAttribute('data-flow-footer');
    });
  });

  it("snaps a flow footer's cushion: main.css sets no transition on it", () => {
    const css = fs.readFileSync(path.join(__dirname, '../../main.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const bodies = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g), ([, selector = '', body = '']) => ({
      selector: selector.trim(),
      body: body.trim()
    }))
      .filter(rule => rule.selector === "[data-navbar-cushion='true'][data-flow-footer]")
      .map(rule => rule.body);
    expect(bodies.some(body => /(^|;)\s*transition:\s*none\s*(;|$)/.test(body))).toBe(true);
  });

  describe('token selector', () => {
    it('shows the divider only after both an amount and token are present', () => {
      const { rerender } = renderComponent({ amount: '', token: undefined });
      expect(screen.getByTestId('amount-input')).toHaveAttribute('data-show-divider', 'false');

      rerender(
        <SelectAmount
          token={baseToken()}
          amount=""
          isValidAmount={false}
          onAmountChange={jest.fn()}
          onSelectToken={jest.fn()}
          onConfirm={jest.fn()}
        />
      );
      expect(screen.getByTestId('amount-input')).toHaveAttribute('data-show-divider', 'false');

      rerender(
        <SelectAmount
          token={baseToken()}
          amount="10"
          isValidAmount
          onAmountChange={jest.fn()}
          onSelectToken={jest.fn()}
          onConfirm={jest.fn()}
        />
      );
      expect(screen.getByTestId('amount-input')).toHaveAttribute('data-show-divider', 'true');
    });

    // The same typed amount and token as above, with the rule turned off (the earn deposit step, the swap).
    it.each([false, true])('draws no divider with showAmountDivider false (embedded: %s)', embedded => {
      renderComponent({ embedded, showAmountDivider: false });
      expect(screen.getByTestId('amount-input')).toHaveAttribute('data-show-divider', 'false');
    });

    it('fires haptic feedback and onSelectToken when tapped', () => {
      const onSelectToken = jest.fn();
      renderComponent({ onSelectToken });
      fireEvent.click(screen.getByTestId('send-token-selector'));
      expect(hapticLight).toHaveBeenCalledTimes(1);
      expect(onSelectToken).toHaveBeenCalledTimes(1);
    });

    it('renders "select a token" text and no logo when no token is selected (page variant)', () => {
      renderComponent({ token: undefined });
      expect(screen.getByText('selectAToken')).toBeInTheDocument();
      expect(screen.queryByTestId('token-logo')).not.toBeInTheDocument();
      // Page variant (not embedded) with no token renders neither logo nor "$".
      expect(screen.getByTestId('ai-token-selector')).not.toHaveTextContent('$');
    });
  });

  describe('canonical amount changes', () => {
    it('stores the canonical value when the formatted value uses Persian digits', () => {
      const onAmountChange = jest.fn();
      renderComponent({ onAmountChange });
      fireEvent.click(screen.getByTestId('ai-change-formatted'));
      expect(onAmountChange).toHaveBeenCalledWith('1.5');
    });

    it('falls back to the raw value when formatted is empty', () => {
      const onAmountChange = jest.fn();
      renderComponent({ onAmountChange });
      fireEvent.click(screen.getByTestId('ai-change-value'));
      expect(onAmountChange).toHaveBeenCalledWith('rawVal');
    });

    it('falls back to the raw value when the values object is undefined', () => {
      const onAmountChange = jest.fn();
      renderComponent({ onAmountChange });
      fireEvent.click(screen.getByTestId('ai-change-value-novalues'));
      expect(onAmountChange).toHaveBeenCalledWith('rawVal2');
    });

    it('emits an empty string when neither formatted nor raw value is present', () => {
      const onAmountChange = jest.fn();
      renderComponent({ onAmountChange });
      fireEvent.click(screen.getByTestId('ai-change-empty'));
      expect(onAmountChange).toHaveBeenCalledWith('');
    });
  });

  describe('label and error', () => {
    it('renders the label override in place of the default', () => {
      renderComponent({ label: 'You Pay' });
      expect(screen.getByTestId('ai-label')).toHaveTextContent('You Pay');
      expect(screen.getByTestId('ai-label')).not.toHaveTextContent('selectAmount');
    });

    it('translates and renders the error when present', () => {
      renderComponent({ error: 'amountTooHigh' });
      expect(screen.getByTestId('ai-error')).toHaveTextContent('amountTooHigh');
    });

    it('keeps the field invalid but drops its message with hideErrorText, for a caller that draws it', () => {
      renderComponent({ amount: '', error: 'insufficientFeeAsset', hideErrorText: true });
      expect(screen.getByTestId('amount-input')).toHaveAttribute('data-invalid', 'true');
      expect(screen.queryByTestId('ai-error')).not.toBeInTheDocument();
    });

    it('renders no error row when error is undefined', () => {
      renderComponent({ error: undefined });
      expect(screen.queryByTestId('ai-error')).not.toBeInTheDocument();
    });
  });

  describe('embedded variant', () => {
    it('renders only the amount field (no chrome) with a token', () => {
      renderComponent({ embedded: true });
      expect(screen.getByTestId('amount-input')).toBeInTheDocument();
      expect(screen.getByTestId('token-logo')).toBeInTheDocument();
      // No network pill / confirm button (embedded strips the chrome), but the
      // available-balance helper now shows — it's controlled by showBalanceHelper,
      // not by embedded (#461).
      expect(screen.queryByText('miden')).not.toBeInTheDocument();
      expect(screen.queryByTestId('confirm-btn')).not.toBeInTheDocument();
      expect(screen.getByTestId('ai-helper')).toHaveTextContent('available');
    });

    it('renders the "$" placeholder chip when embedded with no token', () => {
      renderComponent({ embedded: true, token: undefined });
      expect(screen.getByTestId('ai-token-selector')).toHaveTextContent('$');
      expect(screen.getByText('selectAToken')).toBeInTheDocument();
      expect(screen.queryByTestId('token-logo')).not.toBeInTheDocument();
      expect(screen.queryByTestId('confirm-btn')).not.toBeInTheDocument();

      // Avatar's `color` prop, not a `bg-*` className: the circle sits behind an icon, not a
      // block of layout, so the fill is content, and Avatar applies it as an inline style.
      const circle = screen.getByText('$').parentElement as HTMLElement;
      expect(circle.style.backgroundColor).toBe(asRgb('#2F6BED'));
      expect(circle.className).not.toContain('bg-[#2F6BED]');
    });

    it('ignores children in the embedded variant', () => {
      renderComponent({ embedded: true, children: <div data-testid="extra-child">extra</div> });
      expect(screen.queryByTestId('extra-child')).not.toBeInTheDocument();
    });
  });

  // A cross-chain deposit swaps the Miden chip for a two-row destination
  // selector, and the CTA additionally waits on a chosen network.
  describe('bridge variant', () => {
    const sepolia = { id: 'sepolia' as const, name: 'Sepolia', chainId: 11155111 };

    /** The destination-network row: the last button inside the bridge selector. */
    const networkRow = (): HTMLButtonElement => {
      const buttons = screen.getByTestId('ai-token-selector').querySelectorAll('button');
      const last = buttons.item(buttons.length - 1);
      if (!last) throw new Error('bridge selector rendered no buttons');
      return last;
    };

    it('replaces the Miden pill with the token + destination-network selector', () => {
      renderComponent({ isBridge: true, network: sepolia, outputSymbol: 'USDC' });

      expect(screen.queryByText('miden')).not.toBeInTheDocument();
      const selector = screen.getByTestId('ai-token-selector');
      expect(selector).toHaveTextContent('USDC');
      expect(selector).toHaveTextContent('Sepolia');
      expect(screen.getByTestId('token-logo')).toHaveAttribute('data-faucet-id', 't1');
      // Arrival hint: "{network} · arrives as {symbol}".
      expect(selector).toHaveTextContent('receiveOnArrivesAs');
    });

    it('prompts for a network and blocks the CTA until one is chosen', () => {
      renderComponent({ isBridge: true, network: undefined });

      expect(screen.getByText('selectNetwork')).toBeInTheDocument();
      expect(screen.getByTestId('confirm-btn')).toBeDisabled();
    });

    it('enables the CTA once a network is chosen', () => {
      renderComponent({ isBridge: true, network: sepolia });
      expect(screen.getByTestId('confirm-btn')).toBeEnabled();
    });

    it('opens the token and network pickers with haptic feedback', () => {
      const onSelectToken = jest.fn();
      const onSelectNetwork = jest.fn();
      renderComponent({ isBridge: true, network: sepolia, onSelectToken, onSelectNetwork });

      fireEvent.click(screen.getByTestId('send-token-selector'));
      expect(onSelectToken).toHaveBeenCalled();

      fireEvent.click(networkRow());
      expect(onSelectNetwork).toHaveBeenCalled();
      expect(hapticLight).toHaveBeenCalledTimes(2);
    });

    it('tolerates a missing network handler', () => {
      renderComponent({ isBridge: true, network: sepolia, onSelectNetwork: undefined });

      expect(() => fireEvent.click(networkRow())).not.toThrow();
    });

    it.each([true, false])(
      'names the token by its label in the selector and the Available line, logo on its faucet (bridge: %s)',
      isBridge => {
        renderComponent({ isBridge, network: sepolia, tokenLabel: 'Test Epoch USDC' });

        expect(screen.getByTestId('ai-token-selector')).toHaveTextContent('Test Epoch USDC');
        expect(screen.getByTestId('ai-helper')).toHaveTextContent('available 200 Test Epoch USDC');
        expect(screen.getByTestId('token-logo')).toHaveAttribute('data-faucet-id', 't1');
      }
    );

    it('shows the "$" placeholder while no token is chosen', () => {
      renderComponent({ isBridge: true, token: undefined, network: sepolia });

      expect(screen.getByTestId('ai-token-selector')).toHaveTextContent('$');
      expect(screen.getByText('selectAToken')).toBeInTheDocument();

      const circle = screen.getByText('$').parentElement as HTMLElement;
      expect(circle.style.backgroundColor).toBe(PRIMARY_HEX);
      expect(circle.className).not.toContain('bg-primary-500');
    });

    it('colors the destination-network circle via Avatar’s color prop, not a className', () => {
      renderComponent({ isBridge: true, network: sepolia });

      const globeIcon = screen.getByTestId('ai-token-selector').querySelector('[data-name="Globe"]');
      const circle = globeIcon?.parentElement as HTMLElement;
      expect(circle.style.backgroundColor).toBe(PRIMARY_HEX);
      expect(circle.className).not.toContain('bg-primary-500');
      expect(globeIcon).toHaveClass('text-accent-brand-on');
      expect(globeIcon).not.toHaveClass('text-pure-white');
    });
  });

  // `formatBalance` keeps 4dp but expands so a dust balance never reads as 0.
  describe('balance helper precision', () => {
    it('trims trailing zeros on an ordinary balance', () => {
      renderComponent({ token: baseToken({ balance: 12.5 }) });
      expect(screen.getByTestId('ai-helper')).toHaveTextContent('available 12.5 USDC');
    });

    it('shows a spendable balance and its fiat estimate without changing Max at the precision limit', () => {
      const onAmountChange = jest.fn();
      renderComponent({
        showAmountShortcuts: true,
        token: baseToken({ balance: 10000.3, decimals: 12, fiatPrice: 0.05 }),
        onAmountChange
      });

      fireEvent.click(screen.getByTestId('amount-shortcut-max'));
      expect(onAmountChange).toHaveBeenCalledWith('10000.29999999999');

      const helper = screen.getByTestId('ai-helper');
      expect(helper).toHaveTextContent('available 10000.2999 USDC');
      expect(screen.getByTitle('available 10000.29999999999 USDC')).toBeVisible();
      expect(helper).toHaveTextContent('approxFiatValue:$500.01');
    });

    it('expands past 4dp rather than rounding a dust balance to zero', () => {
      renderComponent({ token: baseToken({ balance: 0.00001234, fiatPrice: 0.2 }) });
      expect(screen.getByTestId('ai-helper')).toHaveTextContent('available 0.000012 USDC');
    });
  });

  it('pins its CTA in a flow footer that slides and snaps its cushion, like every flow page', () => {
    renderComponent();

    const footer = screen.getByTestId('confirm-btn').parentElement!;
    expect(footer).toHaveAttribute('data-navbar-cushion', 'true');
    expect(footer).toHaveAttribute('data-flow-footer');
    expect(footer.className).not.toContain('transition-[padding-bottom]');
    expect(useSlideOnReflow).toHaveBeenCalledWith(expect.objectContaining({ current: footer }));
  });

  describe('an Available figure that changes', () => {
    beforeEach(() => {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
      });
    });

    afterEach(() => {
      Reflect.deleteProperty(window, 'matchMedia');
    });

    type Figures = { available: string; fiat: string };
    const figures = (): Figures => {
      const [available, fiat] = Array.from(screen.getByTestId('ai-helper').querySelectorAll('.tabular-nums'));
      return { available: available?.textContent ?? '', fiat: fiat?.textContent ?? '' };
    };
    const amountOf = (text: string) => Number(text.replace(/[^\d.]/g, ''));

    /** The figures right after the change, and every figure shown until the count is done. */
    const change = async (from: UIToken, to: UIToken) => {
      const props: SelectAmountProps = {
        amount: '10',
        isValidAmount: true,
        onAmountChange: jest.fn(),
        onSelectToken: jest.fn(),
        onConfirm: jest.fn()
      };
      mockQuotePrices[from.id] = from.fiatPrice ?? 0;
      mockQuotePrices[to.id] = to.fiatPrice ?? 0;
      const { rerender } = render(<SelectAmount {...props} token={from} />);
      const helper = screen.getByTestId('ai-helper');
      const frames: Figures[] = [];
      const observer = new MutationObserver(() => frames.push(figures()));
      observer.observe(helper, { characterData: true, childList: true, subtree: true });

      rerender(<SelectAmount {...props} token={to} />);
      const first = figures();
      frames.push(first);
      await act(() => new Promise(resolve => setTimeout(resolve, 800)));
      observer.disconnect();
      frames.push(figures());
      return { first, frames };
    };

    const TOKEN_A = baseToken({ id: 'a', name: 'USDC', balance: 12000, fiatPrice: 0.2 });
    const TOKEN_B = baseToken({ id: 'b', name: 'ETH', balance: 0.25, fiatPrice: 2 });

    it("lands on the new token's Available balance instead of counting from the old one", async () => {
      const { first, frames } = await change(TOKEN_A, TOKEN_B);

      expect(first.available).toBe('available 0.25 ETH');
      expect(frames.filter(frame => amountOf(frame.available) > 0.25)).toEqual([]);
    });

    it("lands on the new token's fiat value instead of counting from the old one", async () => {
      const { first, frames } = await change(TOKEN_A, TOKEN_B);

      expect(amountOf(first.fiat)).toBe(0.5);
      expect(frames.filter(frame => amountOf(frame.fiat) > 0.5)).toEqual([]);
    });

    it('still counts the Available balance when the same token changes', async () => {
      const { frames } = await change(TOKEN_A, { ...TOKEN_A, balance: 15000 });

      expect(frames.some(frame => amountOf(frame.available) > 12000 && amountOf(frame.available) < 15000)).toBe(true);
      expect(frames[frames.length - 1]?.available).toBe('available 15000 USDC');
    });

    it('still counts the fiat value when the same token changes', async () => {
      const { frames } = await change(TOKEN_A, { ...TOKEN_A, balance: 15000 });

      expect(frames.some(frame => amountOf(frame.fiat) > 2400 && amountOf(frame.fiat) < 3000)).toBe(true);
      expect(amountOf(frames[frames.length - 1]?.fiat ?? '')).toBe(3000);
    });
  });
});

describe('SelectAmount user-visible errors', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.mocked(reportUserVisibleError).mockClear();
    mockUseRealAmountInput = true;
  });

  afterEach(() => {
    mockUseRealAmountInput = false;
    jest.useRealTimers();
  });

  it.each(['invalidAmount', 'amountMustBeLessThanBalance'])(
    'reports the visible %s key on the real amount field after 1000 ms',
    async error => {
      renderComponent({ amount: '99', error });
      expect(screen.getByText(error)).toBeVisible();
      expect(screen.getByTestId('send-amount-input')).toHaveAttribute('aria-invalid', 'true');

      await act(async () => jest.advanceTimersByTimeAsync(999));
      expect(reportUserVisibleError).not.toHaveBeenCalled();
      await act(async () => jest.advanceTimersByTimeAsync(1));
      expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([[error, 'field']]);
      await act(async () => jest.advanceTimersByTimeAsync(1000));
      expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
    }
  );

  it('does not report a hidden amount message even while its field stays invalid', async () => {
    renderComponent({ amount: '99', error: 'amountMustBeLessThanBalance', hideErrorText: true });
    expect(screen.getByTestId('send-amount-input')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByText('amountMustBeLessThanBalance')).not.toBeInTheDocument();

    await act(async () => jest.advanceTimersByTimeAsync(2000));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it('reports unknown token scale while its confirmation remains disabled', async () => {
    renderComponent({ token: baseToken({ scaleIsKnown: false }) });
    expect(screen.getByText('unknownTokenScale')).toBeVisible();
    expect(screen.getByTestId('confirm-btn')).toBeDisabled();

    await act(async () => jest.advanceTimersByTimeAsync(999));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    await act(async () => jest.advanceTimersByTimeAsync(1));
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([
      ['unknownTokenScale', 'inline', { kind: 'token_scale', tokenScaleProducer: 'select_amount' }]
    ]);
    await act(async () => jest.advanceTimersByTimeAsync(1000));
    expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
  });

  it('reports only the visible amount error when it hides the unknown-scale balance helper', async () => {
    renderComponent({ token: baseToken({ scaleIsKnown: false }), amount: '99', error: 'invalidAmount' });
    expect(screen.getByText('invalidAmount')).toBeVisible();
    expect(screen.queryByText('unknownTokenScale')).not.toBeInTheDocument();
    expect(screen.getByTestId('confirm-btn')).toBeDisabled();

    await act(async () => jest.advanceTimersByTimeAsync(999));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    await act(async () => jest.advanceTimersByTimeAsync(1));
    expect(jest.mocked(reportUserVisibleError).mock.calls).toContainEqual(['invalidAmount', 'field']);
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([['invalidAmount', 'field']]);
    await act(async () => jest.advanceTimersByTimeAsync(1000));
    expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
  });
});
