import React from 'react';

import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';

import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';

import { AmountInput, normalizeDecimalInput } from './AmountInput';

jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));
let mockMobile = false;
jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isMobile: () => mockMobile }));

// Mock the Icon component / IconName enum used by the error row. Keeps the DOM
// tiny and lets us assert which icon variant was requested.
jest.mock('app/icons/v2', () => ({
  Icon: ({ name, size, className }: any) => (
    <span data-testid="icon" data-name={name} data-size={size} className={className} />
  ),
  IconName: {
    InformationFill: 'InformationFill'
  }
}));

// The clear button names itself through i18n; `t` echoes the key back.
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

// Convenience: the underlying react-currency-input-field renders a plain
// <input>; we tag it with data-testid so every test can grab it directly.
let mockAppLocale = 'en';
jest.mock('lib/i18n/core', () => ({ getCurrentLocale: () => mockAppLocale }));

afterEach(() => {
  mockAppLocale = 'en';
});

const TESTID = 'amount';
const getInput = () => screen.getByTestId(TESTID) as HTMLInputElement;

describe('AmountInput', () => {
  it('shows a compact estimate while preserving exact input and callback precision through focus and blur', () => {
    const onValueChange = jest.fn();
    const exact = '0.040060070075077579';
    render(
      <AmountInput
        value={exact}
        unfocusedDisplayValue="≈ 0.04006007"
        decimalsLimit={18}
        maxLength={80}
        data-testid={TESTID}
        onValueChange={onValueChange}
      />
    );
    expect(getInput()).toHaveValue(exact);
    expect(screen.getByText('≈ 0.04006007')).toBeInTheDocument();
    fireEvent.focus(getInput());
    expect(screen.queryByText('≈ 0.04006007')).not.toBeInTheDocument();
    expect(getInput()).toHaveValue(exact);
    fireEvent.blur(getInput());
    expect(screen.getByText('≈ 0.04006007')).toBeInTheDocument();
    expect(getInput()).toHaveValue(exact);
    for (const [value] of onValueChange.mock.calls) expect(value).toBe(exact);
  });

  it('keeps the same focused control when a computed amount becomes user-edited', () => {
    const { rerender } = render(
      <AmountInput
        value="0.040060070075077579"
        unfocusedDisplayValue="≈ 0.04006007"
        decimalsLimit={18}
        maxLength={80}
        data-testid={TESTID}
      />
    );
    const input = getInput();
    act(() => input.focus());
    rerender(
      <AmountInput value="0.05" unfocusedDisplayValue="0.05" decimalsLimit={18} maxLength={80} data-testid={TESTID} />
    );
    expect(getInput()).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(getInput()).toHaveValue('0.05');
  });

  describe('amountTextSize scaling (via input className)', () => {
    it('uses text-[4rem] for a short value (< 7 chars)', () => {
      render(<AmountInput value="123" data-testid={TESTID} />);
      expect(getInput()).toHaveClass('text-[4rem]');
    });

    it('uses text-5xl for a value of 7-9 chars', () => {
      render(<AmountInput value="1234567" data-testid={TESTID} />);
      expect(getInput()).toHaveClass('text-5xl');
    });

    it('uses text-4xl for a value of 10-12 chars', () => {
      render(<AmountInput value="1234567890" data-testid={TESTID} />);
      expect(getInput()).toHaveClass('text-4xl');
    });

    it('uses text-3xl for a value of 13+ chars', () => {
      render(<AmountInput value="1234567890123" data-testid={TESTID} />);
      expect(getInput()).toHaveClass('text-3xl');
      // No fixed 4rem beside the step: Tailwind emits the arbitrary size after text-3xl, so it would win.
      expect(getInput()).not.toHaveClass('text-[4rem]');
    });

    it('falls back to length 4 (text-[4rem]) when value is undefined', () => {
      render(<AmountInput data-testid={TESTID} />);
      expect(getInput()).toHaveClass('text-[4rem]');
    });

    it('falls back to length 4 (text-[4rem]) when value is an empty string', () => {
      // Empty string has length 0, so the `|| 4` fallback branch is exercised.
      render(<AmountInput value="" data-testid={TESTID} />);
      expect(getInput()).toHaveClass('text-[4rem]');
    });
  });

  describe('input color state', () => {
    it('keeps a cleared invalid input red and accessible without an error row', () => {
      render(<AmountInput value="" invalid helper="Available 200 USDC" data-testid={TESTID} />);

      expect(getInput()).toHaveClass('text-negative-ink', 'placeholder-red-500');
      expect(getInput()).toHaveAttribute('aria-invalid', 'true');
      expect(screen.queryByTestId('icon')).not.toBeInTheDocument();
      expect(screen.getByText('Available 200 USDC')).toBeInTheDocument();
    });

    it('renders red text/placeholder classes when there is an error', () => {
      render(<AmountInput value="10" error="Too much" data-testid={TESTID} />);
      const input = getInput();
      expect(input).toHaveClass('text-negative-ink', 'placeholder-red-500');
      expect(input).not.toHaveClass('text-ink');
    });

    it('renders black text when a value is present and there is no error', () => {
      render(<AmountInput value="10" data-testid={TESTID} />);
      const input = getInput();
      expect(input).toHaveClass('text-ink');
      expect(input).not.toHaveClass('text-negative-ink');
    });

    it('renders grey text/placeholder when there is neither value nor error', () => {
      render(<AmountInput data-testid={TESTID} />);
      const input = getInput();
      expect(input).toHaveClass('text-grey-300', 'placeholder-grey-300');
    });
  });

  describe('label', () => {
    it('does not render a label element when label is omitted', () => {
      const { container } = render(<AmountInput data-testid={TESTID} />);
      // The first child of the root is the amount row (not a heading span).
      expect(container.querySelector('span.font-heading')).toBeNull();
    });

    it('renders a string label inside a heading span', () => {
      render(<AmountInput label="Select Amount" data-testid={TESTID} />);
      const label = screen.getByText('Select Amount');
      expect(label.tagName).toBe('SPAN');
      expect(label).toHaveClass('font-heading', 'text-2xl', 'font-bold', 'text-muted');
    });

    it('renders a ReactNode label as-is (not wrapped in a heading span)', () => {
      render(<AmountInput label={<div data-testid="custom-label">Custom</div>} data-testid={TESTID} />);
      const custom = screen.getByTestId('custom-label');
      expect(custom).toBeInTheDocument();
      expect(custom.tagName).toBe('DIV');
      // The node-label branch must NOT wrap it in the heading span.
      expect(screen.queryByText('Custom')).not.toHaveClass('font-heading');
    });
  });

  describe('error / helper rows', () => {
    it('renders the error row with an info icon and the error text', () => {
      render(<AmountInput error="Insufficient balance" data-testid={TESTID} />);

      const icon = screen.getByTestId('icon');
      expect(icon).toHaveAttribute('data-name', 'InformationFill');
      expect(icon).toHaveAttribute('data-size', 'xs');
      expect(icon).toHaveClass('text-negative-ink');

      const message = screen.getByText('Insufficient balance');
      expect(message).toHaveClass('text-negative-ink', 'text-sm');
    });

    it('renders the helper row when a helper is provided and there is no error', () => {
      render(<AmountInput helper={<span data-testid="helper">Available 200 USDC</span>} data-testid={TESTID} />);

      expect(screen.getByTestId('helper')).toBeInTheDocument();
      // No error icon should be present in the helper branch.
      expect(screen.queryByTestId('icon')).not.toBeInTheDocument();
    });

    it('prefers the error row over the helper when both are provided', () => {
      render(
        <AmountInput error="Bad" helper={<span data-testid="helper">Should not show</span>} data-testid={TESTID} />
      );

      expect(screen.getByText('Bad')).toBeInTheDocument();
      expect(screen.getByTestId('icon')).toBeInTheDocument();
      // The helper branch is skipped entirely when there's an error.
      expect(screen.queryByTestId('helper')).not.toBeInTheDocument();
    });

    it('renders neither row when there is no error and no helper', () => {
      render(<AmountInput data-testid={TESTID} />);

      expect(screen.queryByTestId('icon')).not.toBeInTheDocument();
      // The input still renders; only the error/helper rows are absent.
      expect(getInput()).toBeInTheDocument();
    });
  });

  describe('token selector', () => {
    it('renders the token selector when provided', () => {
      render(<AmountInput tokenSelector={<button data-testid="token">USDC</button>} data-testid={TESTID} />);
      expect(screen.getByTestId('token')).toBeInTheDocument();
    });

    it('sits 8px under the helper line with no divider, and 16px under the divider', () => {
      const token = <button data-testid="token">USDC</button>;
      const { rerender } = render(
        <AmountInput showDivider={false} helper="Available 0" tokenSelector={token} data-testid={TESTID} />
      );
      expect(screen.getByTestId('token').parentElement).toHaveClass('mt-2');

      rerender(<AmountInput showDivider helper="Available 0" tokenSelector={token} data-testid={TESTID} />);
      expect(screen.getByTestId('token').parentElement).toHaveClass('mt-4');
    });

    it('does not render a token selector chip when omitted', () => {
      render(<AmountInput data-testid={TESTID} />);
      expect(screen.queryByTestId('token')).not.toBeInTheDocument();
    });
  });

  describe('divider', () => {
    it('renders by default', () => {
      render(<AmountInput data-testid={TESTID} />);
      expect(screen.getByTestId('amount-token-divider')).toBeInTheDocument();
    });

    it('can be hidden by the caller', () => {
      render(<AmountInput showDivider={false} data-testid={TESTID} />);
      expect(screen.queryByTestId('amount-token-divider')).not.toBeInTheDocument();
    });

    it('takes the flow it is told it belongs to, and the brand orange otherwise', () => {
      const { rerender } = render(<AmountInput data-testid={TESTID} />);
      expect(screen.getByTestId('amount-token-divider')).toHaveClass('bg-primary-500');

      rerender(<AmountInput accent="swap" data-testid={TESTID} />);
      expect(screen.getByTestId('amount-token-divider')).toHaveClass('bg-accent-swap');
    });
  });

  describe('prefix and alignment', () => {
    it('draws a prefix outside the input, so the value stays bare digits and screen readers skip it', () => {
      render(<AmountInput prefix="$" value="25" aria-label="Limit" data-testid={TESTID} />);

      const input = screen.getByTestId(TESTID);
      expect(input).toHaveValue('25');
      expect(input).toHaveAccessibleName('Limit');
      const prefix = screen.getByText('$');
      expect(prefix).toHaveAttribute('aria-hidden', 'true');
      expect(prefix).not.toContainElement(input);
    });

    it('left-aligns by default: one baseline row, the input spanning it', () => {
      render(<AmountInput prefix="$" value="25" data-testid={TESTID} />);

      const input = screen.getByTestId(TESTID);
      expect(input).toHaveClass('text-left', 'w-full');
      expect(screen.getByText('$').parentElement).toHaveClass('items-baseline');
    });

    it('centres the prefix and a value-sized input as one, the prefix smaller and raised', () => {
      render(<AmountInput align="center" prefix="$" value="25" data-testid={TESTID} />);

      const input = screen.getByTestId(TESTID);
      expect(input).toHaveClass('text-center', 'min-w-full');
      expect(input).not.toHaveClass('w-full');
      const prefix = screen.getByText('$');
      expect(prefix).toHaveClass('text-[0.6em]', 'text-muted');
      expect(prefix.parentElement).toHaveClass('justify-center');
      // The invisible sizing copy holds the value, so the input is exactly as wide as it.
      expect(input.parentElement?.querySelector('[aria-hidden="true"].invisible')).toHaveTextContent('25');
    });

    it('steps a centred row and a left prefix down with a long value, with no fixed 4rem', () => {
      const { unmount } = render(<AmountInput align="center" prefix="$" value="1234567890123" data-testid={TESTID} />);
      const row = screen.getByText('$').parentElement!;
      expect(row).toHaveClass('text-3xl');
      expect(row).not.toHaveClass('text-[4rem]');
      unmount();

      render(<AmountInput prefix="$" value="1234567890123" data-testid={TESTID} />);
      expect(screen.getByText('$')).toHaveClass('text-3xl');
    });

    it('keeps a short centred row at 4rem, set once', () => {
      render(<AmountInput align="center" prefix="$" value="25" data-testid={TESTID} />);
      const row = screen.getByText('$').parentElement!;
      expect(row.className.split(/\s+/).filter(name => name === 'text-[4rem]')).toHaveLength(1);
    });

    it('sizes a centred empty field to its placeholder', () => {
      render(<AmountInput align="center" placeholder="0" value="" data-testid={TESTID} />);

      expect(screen.getByTestId(TESTID).parentElement?.querySelector('.invisible')).toHaveTextContent('0');
    });
  });

  describe('input props passthrough', () => {
    it('uses the default placeholder of 0.00', () => {
      render(<AmountInput data-testid={TESTID} />);
      expect(getInput()).toHaveAttribute('placeholder', '0.00');
    });

    it('honours a custom placeholder', () => {
      render(<AmountInput placeholder="enter amount" data-testid={TESTID} />);
      expect(getInput()).toHaveAttribute('placeholder', 'enter amount');
    });

    it('applies the caller-supplied className to the root element', () => {
      const { container } = render(<AmountInput className="my-root" data-testid={TESTID} />);
      expect(container.firstChild).toHaveClass('flex', 'flex-col', 'my-root');
    });

    it('disables the input when disabled is true', () => {
      render(<AmountInput disabled data-testid={TESTID} />);
      expect(getInput()).toBeDisabled();
    });

    it('reflects the controlled value in the input', () => {
      render(<AmountInput value="42" data-testid={TESTID} />);
      expect(getInput()).toHaveValue('42');
    });

    it('forwards autoFocus to the input (input receives focus on mount)', () => {
      render(<AmountInput autoFocus data-testid={TESTID} />);
      expect(getInput()).toHaveFocus();
    });
  });

  describe('canonical numeric entry', () => {
    it.each(['fa-IR', 'ar-EG'])('preserves every typed digit under ambient %s numbering', ambientLocale => {
      mockAppLocale = ambientLocale.replace('-', '_');
      const RealNumberFormat = Intl.NumberFormat;
      const spy = jest
        .spyOn(Intl, 'NumberFormat')
        .mockImplementation((locale, options) => new RealNumberFormat(locale || ambientLocale, options));
      const onValueChange = jest.fn();
      const ControlledAmount = () => {
        const [value, setValue] = React.useState('');
        return (
          <AmountInput
            value={value}
            onValueChange={(next, name, values) => {
              onValueChange(next, name, values);
              setValue(next || '');
            }}
            data-testid={TESTID}
          />
        );
      };

      try {
        render(<ControlledAmount />);
        for (const key of ['1', '2', '.', '5']) {
          fireEvent.change(getInput(), { target: { value: `${getInput().value}${key}` } });
        }
        expect(getInput()).toHaveValue('12.5');
        expect(onValueChange.mock.calls.map(([value]) => value)).toEqual(['1', '12', '12.', '12.5']);
        expect(onValueChange).toHaveBeenLastCalledWith(
          '12.5',
          undefined,
          expect.objectContaining({ value: '12.5', formatted: '12.5' })
        );
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('interaction', () => {
    it.each([
      ['00.15', '0.15'],
      ['.15', '0.15'],
      ['00012.34', '12.34'],
      ['0.', '0.'],
      ['', ''],
      ['0.0000', '0.0000']
    ])('keeps exact decimal text when editing %s', (typed, expected) => {
      const onValueChange = jest.fn();
      function Owner() {
        const [value, setValue] = React.useState(typed === '' ? '1' : '');
        return (
          <AmountInput
            value={value}
            preservePrecision
            onValueChange={next => {
              onValueChange(next);
              setValue(next ?? '');
            }}
            data-testid={TESTID}
          />
        );
      }
      render(<Owner />);
      fireEvent.change(getInput(), { target: { value: typed } });
      expect(getInput()).toHaveValue(expected);
      expect(onValueChange).toHaveBeenLastCalledWith(expected || undefined);
    });

    it('preserves a negative sign and all fractional zeroes without rounding a large integer', () => {
      const onValueChange = jest.fn();
      function Owner() {
        const [value, setValue] = React.useState('');
        return (
          <AmountInput
            value={value}
            preservePrecision
            allowNegativeValue
            maxLength={80}
            onValueChange={next => {
              onValueChange(next);
              setValue(next ?? '');
            }}
            data-testid={TESTID}
          />
        );
      }
      render(<Owner />);
      fireEvent.change(getInput(), { target: { value: '-00090071992547409931234567890.0000' } });
      expect(getInput()).toHaveValue('-90071992547409931234567890.0000');
      expect(onValueChange).toHaveBeenLastCalledWith('-90071992547409931234567890.0000');
    });

    it('adds the zero before a negative fractional amount', () => {
      const onValueChange = jest.fn();
      function Owner() {
        const [value, setValue] = React.useState('');
        return (
          <AmountInput
            value={value}
            preservePrecision
            allowNegativeValue
            onValueChange={next => {
              onValueChange(next);
              setValue(next ?? '');
            }}
            data-testid={TESTID}
          />
        );
      }
      render(<Owner />);
      fireEvent.change(getInput(), { target: { value: '-.15' } });
      expect(getInput()).toHaveValue('-0.15');
      expect(onValueChange).toHaveBeenLastCalledWith('-0.15');
    });

    it('maps a caret inside the removed integer prefix and preserves a fractional selection', async () => {
      function Owner() {
        const [value, setValue] = React.useState('');
        return (
          <AmountInput
            value={value}
            preservePrecision
            onValueChange={next => setValue(next ?? '')}
            data-testid={TESTID}
          />
        );
      }
      render(<Owner />);
      const input = getInput();
      fireEvent.change(input, { target: { value: '00012.34', selectionStart: 2, selectionEnd: 2 } });
      expect(input).toHaveValue('12.34');
      expect(input.selectionStart).toBe(0);
      expect(input.selectionEnd).toBe(0);

      fireEvent.change(input, { target: { value: '0012.34', selectionStart: 5, selectionEnd: 7 } });
      expect(input).toHaveValue('12.34');
      await waitFor(() => expect(input.selectionStart).toBe(3));
      expect(input.selectionEnd).toBe(5);
    });

    it('fires onValueChange when the user changes the input', () => {
      const onValueChange = jest.fn();
      render(<AmountInput onValueChange={onValueChange} data-testid={TESTID} />);

      fireEvent.change(getInput(), { target: { value: '5' } });

      expect(onValueChange).toHaveBeenCalled();
    });

    it('preserves redundant trailing zeros while rejecting excess nonzero precision', () => {
      const onValueChange = jest.fn();
      render(
        <AmountInput
          value="1.23"
          preservePrecision
          decimalsLimit={2}
          maxLength={80}
          onValueChange={onValueChange}
          data-testid={TESTID}
        />
      );

      fireEvent.change(getInput(), { target: { value: '1.2300' } });
      expect(onValueChange).toHaveBeenCalledWith('1.2300');

      onValueChange.mockClear();
      fireEvent.change(getInput(), { target: { value: '1.2301' } });
      expect(onValueChange).not.toHaveBeenCalled();
    });

    // #433 — on a comma-decimal keyboard/locale (es, de, fr, …) the user types a
    // comma for the decimal point. Group separators are disabled, so a comma can
    // only mean "decimal": normalize it to a dot before parsing so the emitted
    // value stays "."-normalized for the transaction pipeline.
    it('normalizes a typed comma decimal separator to a dot', () => {
      const onValueChange = jest.fn();
      render(<AmountInput onValueChange={onValueChange} data-testid={TESTID} />);

      fireEvent.change(getInput(), { target: { value: '1,5' } });

      expect(onValueChange).toHaveBeenCalledWith('1.5', undefined, expect.objectContaining({ value: '1.5' }));
    });

    it('normalizes a comma in a sub-one value (0,001 → 0.001)', () => {
      const onValueChange = jest.fn();
      render(<AmountInput onValueChange={onValueChange} data-testid={TESTID} />);

      fireEvent.change(getInput(), { target: { value: '0,001' } });

      expect(onValueChange).toHaveBeenCalledWith('0.001', undefined, expect.objectContaining({ value: '0.001' }));
    });

    it('leaves a dot decimal separator unchanged', () => {
      const onValueChange = jest.fn();
      render(<AmountInput onValueChange={onValueChange} data-testid={TESTID} />);

      fireEvent.change(getInput(), { target: { value: '2.75' } });

      expect(onValueChange).toHaveBeenCalledWith('2.75', undefined, expect.objectContaining({ value: '2.75' }));
    });

    it('treats commas as thousands groupings when a dot is present (pasted 1,000.50)', () => {
      // A dot is already the decimal point, so the commas are groupings — drop
      // them rather than collapse into a broken multi-dot value.
      const onValueChange = jest.fn();
      render(<AmountInput onValueChange={onValueChange} data-testid={TESTID} />);

      fireEvent.change(getInput(), { target: { value: '1,000.50' } });

      expect(onValueChange).toHaveBeenCalledWith('1000.50', undefined, expect.objectContaining({ value: '1000.50' }));
    });

    it('accepts a comma decimal on a dot-group locale (de-DE) — guards groupSeparator=""', () => {
      // react-currency-input-field derives its group separator from the ambient
      // locale (via Intl.NumberFormat) even with grouping disabled. On a de-DE
      // device the group separator is ".", which would strip our normalized dot
      // and re-break the fix — unless the field pins groupSeparator="". Force the
      // ambient locale to de-DE so this test fails if that prop is ever removed.
      const RealNumberFormat = Intl.NumberFormat;
      const spy = jest
        .spyOn(Intl, 'NumberFormat')
        .mockImplementation(
          ((_locale?: unknown, options?: Intl.NumberFormatOptions) =>
            new RealNumberFormat('de-DE', options)) as unknown as typeof Intl.NumberFormat
        );

      try {
        const onValueChange = jest.fn();
        render(<AmountInput onValueChange={onValueChange} data-testid={TESTID} />);

        fireEvent.change(getInput(), { target: { value: '1,5' } });

        expect(onValueChange).toHaveBeenCalledWith('1.5', undefined, expect.objectContaining({ value: '1.5' }));
      } finally {
        spy.mockRestore();
      }
    });

    it('focuses the input when the amount row is clicked', () => {
      const { container } = render(<AmountInput data-testid={TESTID} />);
      const row = container.querySelector('.cursor-text') as HTMLElement;
      expect(row).not.toBeNull();

      expect(getInput()).not.toHaveFocus();
      fireEvent.click(row);
      expect(getInput()).toHaveFocus();
    });
  });

  describe('loading', () => {
    const skeleton = (container: HTMLElement) => container.querySelector('[data-slot="skeleton"]');

    it('keeps the input slot width while loading, so the unit control does not move', () => {
      const { container } = render(
        <AmountInput value="" loading unitControl={<span>USDC</span>} data-testid={TESTID} />
      );
      expect(skeleton(container)?.parentElement).toHaveClass('min-w-0', 'flex-1');
    });

    it('does not stretch the skeleton in the centred layout', () => {
      const { container } = render(<AmountInput value="" loading align="center" data-testid={TESTID} />);
      expect(skeleton(container)?.parentElement).not.toHaveClass('flex-1');
    });

    it('draws the skeleton in the requested tone', () => {
      const { container, rerender } = render(<AmountInput value="" loading data-testid={TESTID} />);
      expect(skeleton(container)).toHaveClass('bg-fill');

      rerender(<AmountInput value="" loading skeletonTone="onFill" data-testid={TESTID} />);
      expect(skeleton(container)).toHaveClass('bg-fill-pressed');
    });
  });

  describe('clear action (#503)', () => {
    const clearButton = () => screen.queryByRole('button', { name: 'clear' });

    it('offers a clear action only while there is an amount and the field is editable and loaded', () => {
      const { rerender } = render(<AmountInput value="" data-testid={TESTID} />);
      expect(clearButton()).toBeNull();

      rerender(<AmountInput value="12.5" data-testid={TESTID} />);
      expect(clearButton()).not.toBeNull();

      rerender(<AmountInput value="12.5" disabled data-testid={TESTID} />);
      expect(clearButton()).toBeNull();

      rerender(<AmountInput value="12.5" loading data-testid={TESTID} />);
      expect(clearButton()).toBeNull();
    });

    it("clears through the field's own value change, as deleting the amount does, and keeps focus", () => {
      const onValueChange = jest.fn();
      const Owner = () => {
        const [value, setValue] = React.useState('12.5');
        return (
          <AmountInput
            value={value}
            onValueChange={(next, name, values) => {
              onValueChange(next, name, values);
              setValue(next ?? '');
            }}
            data-testid={TESTID}
          />
        );
      };
      render(<Owner />);

      fireEvent.click(screen.getByRole('button', { name: 'clear' }));

      expect(onValueChange).toHaveBeenLastCalledWith(undefined, undefined, { float: null, formatted: '', value: '' });
      expect(getInput()).toHaveValue('');
      expect(getInput()).toHaveFocus();
      expect(clearButton()).toBeNull();
    });

    it('sits at the end of a left-aligned row, the input free to shrink for it', () => {
      render(<AmountInput value="12.5" data-testid={TESTID} />);
      const clear = screen.getByRole('button', { name: 'clear' });
      expect(getInput()).toHaveClass('w-full', 'min-w-0');
      expect(clear.parentElement).toBe(getInput().parentElement);
      expect(clear).toHaveClass('ml-1', 'self-center');
      expect(clear).not.toHaveClass('-mr-3');
      expect(clear).not.toHaveClass('absolute');
    });

    it('sits inline after the amount in a centred row, centring with it as one group', () => {
      const { rerender } = render(<AmountInput align="center" prefix="$" value="25" data-testid={TESTID} />);
      const row = screen.getByText('$').parentElement!;
      const clear = screen.getByRole('button', { name: 'clear' });
      const amount = getInput().parentElement!;
      expect(clear.parentElement).toBe(row);
      expect(amount.nextElementSibling).toBe(clear);
      expect(row).toHaveClass('justify-center');
      expect(clear).toHaveClass('shrink-0', 'self-center');
      expect(clear).not.toHaveClass('absolute');
      // A value too long for the row scrolls inside the input instead of overflowing it.
      expect(amount).toHaveClass('min-w-0');

      rerender(<AmountInput align="center" prefix="$" value="" data-testid={TESTID} />);
      expect(screen.queryByRole('button', { name: 'clear' })).toBeNull();
      expect(row.querySelector('[aria-hidden="true"].h-11')).toBeNull();
    });

    it('holds the clear slot with an invisible spacer while a centred field with a value is disabled', () => {
      const { container, rerender } = render(<AmountInput align="center" value="25" disabled data-testid={TESTID} />);
      const amount = getInput().parentElement!;
      const spacer = amount.nextElementSibling as HTMLElement;
      expect(screen.queryByRole('button', { name: 'clear' })).toBeNull();
      expect(spacer).toHaveAttribute('aria-hidden', 'true');
      expect(spacer).toHaveClass('h-11', 'w-11', 'shrink-0');

      rerender(<AmountInput align="center" value="" disabled data-testid={TESTID} />);
      expect(container.querySelector('.h-11.w-11')).toBeNull();

      rerender(<AmountInput value="25" disabled data-testid={TESTID} />);
      expect(container.querySelector('.h-11.w-11')).toBeNull();
    });
  });

  describe('normalizeDecimalInput', () => {
    it('turns a comma decimal into a dot', () => {
      expect(normalizeDecimalInput('1,5')).toBe('1.5');
      expect(normalizeDecimalInput('0,001')).toBe('0.001');
    });

    it('leaves a dot decimal untouched', () => {
      expect(normalizeDecimalInput('2.75')).toBe('2.75');
      expect(normalizeDecimalInput('42')).toBe('42');
    });

    it('drops commas as groupings when a dot is already present', () => {
      expect(normalizeDecimalInput('1,000.50')).toBe('1000.50');
    });
  });
});

describe('user-visible error reporting', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
  });

  it('reports its displayed error once on the field surface after the dwell', () => {
    render(<AmountInput errorId="usdcxFaucetUnavailable" error="Failed" />);
    act(() => jest.advanceTimersByTime(999));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(1));
    expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
    expect(reportUserVisibleError).toHaveBeenCalledWith('usdcxFaucetUnavailable', 'field');
    act(() => jest.advanceTimersByTime(5000));
    expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, null])('does not report an error without an identifier: %p', errorId => {
    render(<AmountInput errorId={errorId} error="Failed" />);
    act(() => jest.advanceTimersByTime(1000));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it('does not report when it is not showing an error', () => {
    render(<AmountInput errorId="usdcxFaucetUnavailable" invalid helper="Hint" />);
    act(() => jest.advanceTimersByTime(1000));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it('cancels reporting when the error clears within the dwell', () => {
    const { rerender } = render(<AmountInput errorId="usdcxFaucetUnavailable" error="Failed" />);
    act(() => jest.advanceTimersByTime(999));
    rerender(<AmountInput errorId="usdcxFaucetUnavailable" invalid helper="Hint" />);
    act(() => jest.advanceTimersByTime(1000));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });
});

it('reports fixed producer diagnostics only while its error is visibly rendered', async () => {
  jest.useFakeTimers();
  jest.mocked(reportUserVisibleError).mockClear();
  const evidence = { kind: 'burn_fee', burnFeeFailure: 'dry_run_failed' };
  const props: React.ComponentProps<typeof AmountInput> = {
    errorId: 'usdcxBurnFeeUnavailable',
    error: 'Fee unavailable'
  };
  const { rerender } = render(<AmountInput {...Object.assign(props, { errorDiagnostics: evidence })} />);
  await act(async () => jest.advanceTimersByTimeAsync(1000));
  expect(reportUserVisibleError).toHaveBeenCalledWith('usdcxBurnFeeUnavailable', 'field', evidence);
  jest.mocked(reportUserVisibleError).mockClear();
  rerender(<AmountInput {...Object.assign({}, props, { error: undefined, errorDiagnostics: evidence })} />);
  await act(async () => jest.advanceTimersByTimeAsync(2000));
  expect(reportUserVisibleError).not.toHaveBeenCalled();
  jest.useRealTimers();
});

it('tucks the token selector beside the label and steps the figure down', () => {
  const selector = <button type="button">pick</button>;
  const view = render(<AmountInput label="Pay" value="25" preservePrecision groupLines tokenSelector={selector} />);
  const slot = () => screen.getByText('pick').parentElement;
  expect(slot()).not.toHaveClass('absolute');
  expect(screen.getByRole('textbox')).toHaveClass('text-[4rem]');
  const button = screen.getByText('pick');
  view.rerender(<AmountInput label="Pay" value="25" preservePrecision groupLines tucked tokenSelector={selector} />);
  expect(slot()).toHaveClass('absolute', 'right-0');
  expect(screen.getByRole('textbox')).toHaveClass('text-5xl');
  // The same button: a tap that also closes the keyboard still lands on it.
  expect(screen.getByText('pick')).toBe(button);
});

it('puts an error in the place of the first line, so the lines under the amount keep their number', () => {
  const props = { value: '1', errorInPlace: true, error: 'Too much' };
  const view = render(<AmountInput {...props} secondary="$1.00" helper="0.5 available" />);
  expect(screen.getByText('Too much')).toBeInTheDocument();
  expect(screen.queryByText('$1.00')).not.toBeInTheDocument();
  expect(screen.getByText('0.5 available')).toBeInTheDocument();

  view.rerender(<AmountInput {...props} helper="0.5 available" />);
  expect(screen.getByText('Too much')).toBeInTheDocument();
  expect(screen.queryByText('0.5 available')).not.toBeInTheDocument();
});

it('clears on a phone without raising a keyboard that was put away, and keeps one that is up', () => {
  mockMobile = true;
  const onValueChange = jest.fn();
  render(<AmountInput value="25" preservePrecision onValueChange={onValueChange} />);
  const field = screen.getByRole('textbox');
  act(() => field.focus());

  fireEvent.click(screen.getByRole('button', { name: 'clear' }));
  expect(onValueChange).toHaveBeenCalledWith(undefined);
  expect(field).not.toHaveFocus();

  document.documentElement.dataset.keyboardOpen = 'true';
  fireEvent.click(screen.getByRole('button', { name: 'clear' }));
  expect(field).toHaveFocus();
  delete document.documentElement.dataset.keyboardOpen;
  mockMobile = false;
});
