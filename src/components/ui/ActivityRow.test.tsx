import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { PageActiveContext, TabActiveContext } from 'app/layouts/page-active';
import { springs, tabBarSwap } from 'lib/animation';
import { hapticLight } from 'lib/mobile/haptics';

import ActivityRowDefault, { ActivityRow } from './ActivityRow';
import { Card, FOCUSABLE_CLASSES } from './Card';

jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn()
}));

// The row's projection must never SCALE: a full `layout` distorts the plain
// rounded avatar and status dot, whose radius is a class Framer cannot read.
// Surface the prop on both elements the row can be (a div, or a button when it
// opens something) so a revert to bare `layout` on either fails here.
// Surface whileTap too: on a real div, framer's press gesture adds tabIndex=0,
// which a mock that drops the prop would hide.
// Spread the real module rather than listing exports: the row reaches
// `useReducedMotion` indirectly through `useMotion(springs.settle)`, and a
// hand-listed factory that misses one such export throws on every render.
jest.mock('framer-motion', () => {
  const ReactActual = jest.requireActual('react');
  return {
    ...jest.requireActual('framer-motion'),
    useReducedMotion: () => false,
    motion: {
      div: ReactActual.forwardRef(
        (
          { children, layout, whileTap, transition, ...rest }: Record<string, unknown> & { children?: React.ReactNode },
          ref: React.Ref<HTMLDivElement>
        ) => (
          <div
            ref={ref}
            data-layout={String(layout)}
            data-transition={JSON.stringify(transition)}
            data-while-tap={whileTap ? 'on' : undefined}
            {...rest}
          >
            {children}
          </div>
        )
      ),
      button: ReactActual.forwardRef(
        (
          { children, layout, whileTap, transition, ...rest }: Record<string, unknown> & { children?: React.ReactNode },
          ref: React.Ref<HTMLButtonElement>
        ) => (
          <button
            ref={ref}
            data-layout={String(layout)}
            data-transition={JSON.stringify(transition)}
            data-while-tap={whileTap ? 'on' : undefined}
            {...rest}
          >
            {children}
          </button>
        )
      )
    }
  };
});

// i18n: echo the key plus its interpolated values, so the overflow count can be
// asserted as data rather than as whatever copy `andMoreAssets` currently holds.
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${Object.values(opts).join(',')}` : key)
  })
}));

const baseStatus = 'confirmed' as const;

const renderRow = (props: Partial<React.ComponentProps<typeof ActivityRow>> = {}) =>
  render(<ActivityRow icon={<svg data-testid="glyph" />} title="Sent MIDEN" status={baseStatus} {...props} />);

describe('ActivityRow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('exports the same component as default and named', () => {
    expect(ActivityRowDefault).toBe(ActivityRow);
  });

  it.each([
    ['a plain row', {}],
    ['a row that opens something', { onClick: jest.fn() }]
  ])('animates position only, so a size change cannot scale the round avatar into an oval: %s', (_, props) => {
    const { container } = renderRow(props);

    // Exact value on purpose, both here and on revert: bare `layout` is
    // `layout={true}` and stringifies to 'true', so a mock reading the wrong
    // prop would fail a plain not-'position' check either way and prove nothing.
    expect(container.firstElementChild).toHaveAttribute('data-layout', 'position');
  });

  it('renders the icon, title, and default neutral icon background', () => {
    const { container } = renderRow();

    expect(screen.getByTestId('glyph')).toBeTruthy();
    expect(screen.getByText('Sent MIDEN')).toBeTruthy();
    // default iconBg = 'bg-fill'
    expect(container.querySelector('.bg-fill')).not.toBeNull();
  });

  it('renders the icon tile round, not the retired square token', () => {
    const { container } = renderRow();

    expect(container.querySelector('.bg-fill')?.className).toContain('rounded-full');
    expect(container.querySelector('.rounded-10')).toBeNull();
  });

  it('renders the subtitle in the muted token rather than opacity-50', () => {
    render(<ActivityRow icon={<svg />} title="Sent MIDEN" subtitle="to mtst1aqg...940z" status={baseStatus} />);

    const subtitle = screen.getByText('to mtst1aqg...940z');
    expect(subtitle.className).toContain('text-muted');
    expect(subtitle.className).not.toContain('opacity-50');
  });

  it('renders the timestamp as a muted caption, not a raw hex literal', () => {
    render(<ActivityRow icon={<svg />} title="Sent MIDEN" timestamp="Just now" />);

    const timestamp = screen.getByText('Just now');
    expect(timestamp).toHaveClass('text-caption', 'text-muted');
    expect(timestamp.className).not.toContain('text-[#8E8E93]');
  });

  it('applies a custom iconBg and outer className', () => {
    const { container } = renderRow({ iconBg: 'bg-receive-green', className: 'my-extra-class' });

    expect(container.querySelector('.bg-receive-green')).not.toBeNull();
    expect(container.querySelector('.bg-fill')).toBeNull();
    expect(container.querySelector('.my-extra-class')).not.toBeNull();
  });

  it('takes a row card surface from Card, whose padding replaces its own', () => {
    render(
      <Card asChild padding="row">
        <ActivityRow icon={<svg />} title="Sent MIDEN" status={baseStatus} testId="row" />
      </Card>
    );

    const row = screen.getByTestId('row');
    expect(row).toHaveClass('bg-fill', 'rounded-2xl', 'px-4', 'py-3');
    expect(row).not.toHaveClass('py-4');
    expect(row.className.split(/\s+/).some(c => /^border(-|$)/.test(c))).toBe(false);
  });

  it('renders the subtitle when provided and omits it when absent', () => {
    const { rerender } = render(
      <ActivityRow icon={<svg />} title="Sent MIDEN" subtitle="to mtst1aqg...940z" status={baseStatus} />
    );
    expect(screen.getByText('to mtst1aqg...940z')).toBeTruthy();

    rerender(<ActivityRow icon={<svg />} title="Sent MIDEN" status={baseStatus} />);
    expect(screen.queryByText('to mtst1aqg...940z')).toBeNull();
  });

  it('omits the amount block entirely when no amount is passed', () => {
    renderRow();
    // No amount span present; only the status label text
    expect(screen.getByText('confirmed')).toBeTruthy();
    expect(screen.queryByText('0')).toBeNull();
  });

  describe('amount rendering and formatDisplayAmount', () => {
    it('renders a plain finite amount with a symbol', () => {
      renderRow({ amount: { value: '123.456789', symbol: 'MIDEN', direction: 'neutral' } });

      // ROUND_DOWN to 3 dp
      expect(screen.getByText('123.456')).toBeTruthy();
      // symbol rendered with a leading space
      expect(screen.getByText('MIDEN')).toBeTruthy();
    });

    it('rounds negative amounts up and positive amounts down', () => {
      const { rerender } = renderRow({ amount: { value: '1.2345', direction: 'negative' } });

      expect(screen.getByText('1.235')).toBeTruthy();
      rerender(
        <ActivityRow
          icon={<svg data-testid="glyph" />}
          title="Sent MIDEN"
          status={baseStatus}
          amount={{ value: '1.2345', direction: 'positive' }}
        />
      );

      expect(screen.getByText('1.234')).toBeTruthy();
    });

    it('expands precision instead of truncating a small non-zero amount to zero', () => {
      renderRow({ amount: { value: '0.00012345', symbol: 'MIDEN' } });

      expect(screen.getByText('0.00012')).toBeTruthy();
    });

    // An Earn withdrawal's amount is already formatted by the money helper; the 3-decimal pass
    // would round its 0.0012 to 0.001.
    it('shows a preformatted amount as given instead of re-rounding it', () => {
      const { unmount } = renderRow({ amount: { value: '+0.0012', symbol: 'USDC', preformatted: true } });
      expect(screen.getByText('+0.0012')).toBeTruthy();
      unmount();

      renderRow({ amount: { value: '+0.0012', symbol: 'USDC' } });
      expect(screen.getByText('+0.001')).toBeTruthy();
    });

    it('preserves a leading + sign and formats the remainder', () => {
      renderRow({ amount: { value: '+50.5', direction: 'positive' } });

      expect(screen.getByText('+50.5')).toBeTruthy();
    });

    it('shows a placeholder for an invalid value', () => {
      renderRow({ amount: { value: 'not-a-number' } });

      expect(screen.getByText('—')).toBeTruthy();
    });

    it('shows a placeholder for an invalid signed value', () => {
      renderRow({ amount: { value: '+abc' } });

      expect(screen.getByText('—')).toBeTruthy();
    });

    it('omits the symbol span when no symbol is provided', () => {
      renderRow({ amount: { value: '10' } });

      expect(screen.getByText('10')).toBeTruthy();
      expect(screen.queryByText('MIDEN')).toBeNull();
    });

    it('applies the positive amount color, never the raw status fill', () => {
      renderRow({ amount: { value: '+5', direction: 'positive' } });
      // #90BA89, the old fill, was 2.19:1 on white.
      expect(screen.getByText('+5').className).toContain('text-positive-tint-ink');
      expect(screen.getByText('+5').className).not.toMatch(/text-status-/);
    });

    it('applies the negative amount color, never the raw status fill', () => {
      renderRow({ amount: { value: '-5', direction: 'negative' } });
      expect(screen.getByText('-5').className).toContain('text-negative-tint-ink');
      expect(screen.getByText('-5').className).not.toMatch(/text-status-/);
    });

    it('applies the explicit neutral amount color', () => {
      renderRow({ amount: { value: '5', direction: 'neutral' } });
      expect(screen.getByText('5').className).toContain('text-ink');
    });

    it('defaults to the neutral amount color when direction is undefined', () => {
      renderRow({ amount: { value: '7' } });
      expect(screen.getByText('7').className).toContain('text-ink');
    });
  });

  // A batch claim reads "+20 A, +10 B" on one line. The line is finite and the
  // claim is not (anyone can send the account notes), so past a couple of assets
  // the amount column starves the title beside it and the rest must collapse.
  describe('batch-claim extra assets', () => {
    const extraOf = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ key: `faucet-${i}`, value: `+${i + 1}`, symbol: `T${i}` }));

    it('renders each extra asset inline after the primary amount, separated and same-coloured', () => {
      renderRow({
        testId: 'row',
        amount: { value: '+20', symbol: 'AAA', direction: 'positive', extra: extraOf(2) }
      });

      const amount = screen.getByTestId('row-amount');
      // One flat line: primary first, then each extra in the given order.
      expect(amount.textContent).toBe('+20 AAA, +1 T0, +2 T1');
      // Extras inherit the primary's direction colour — a claim's secondary
      // assets arrived too, so rendering them neutral would read as "unchanged".
      expect(screen.getByText('+1').className).toContain('text-positive-tint-ink');
      expect(screen.queryByTestId('row-amount-extra-overflow')).toBeNull();
    });

    it('addresses each extra by an indexed test id (two faucets can format identically)', () => {
      // A repeated test id makes `getByTestId` ambiguous, and two faucets CAN
      // produce the same "10 Unknown" text, so index is the only handle.
      renderRow({
        testId: 'row',
        amount: {
          value: '+20',
          symbol: 'AAA',
          extra: [
            { key: 'faucet-b', value: '+10', symbol: 'Unknown' },
            { key: 'faucet-c', value: '+10', symbol: 'Unknown' }
          ]
        }
      });

      expect(screen.getByTestId('row-amount-extra-0').textContent).toBe(', +10 Unknown');
      expect(screen.getByTestId('row-amount-extra-1').textContent).toBe(', +10 Unknown');
    });

    it('caps the inline list at two and counts the remainder', () => {
      renderRow({ testId: 'row', amount: { value: '+20', symbol: 'AAA', extra: extraOf(5) } });

      // First two render; the other three collapse.
      expect(screen.getByTestId('row-amount-extra-0')).toBeInTheDocument();
      expect(screen.getByTestId('row-amount-extra-1')).toBeInTheDocument();
      expect(screen.queryByTestId('row-amount-extra-2')).toBeNull();
      expect(screen.getByTestId('row-amount-extra-overflow').textContent).toBe(', andMoreAssets:3');
    });

    it('renders no separator or overflow when there are no extras', () => {
      renderRow({ testId: 'row', amount: { value: '+20', symbol: 'AAA' } });

      expect(screen.getByTestId('row-amount').textContent).toBe('+20 AAA');
      expect(screen.queryByTestId('row-amount-extra-0')).toBeNull();
      expect(screen.queryByTestId('row-amount-extra-overflow')).toBeNull();
    });

    it('formats each extra value through the shared display formatter', () => {
      renderRow({
        testId: 'row',
        amount: { value: '+20', symbol: 'AAA', extra: [{ key: 'f', value: '+1.23456789', symbol: 'BBB' }] }
      });

      // ROUND_DOWN to 3 dp, exactly like the primary amount.
      expect(screen.getByTestId('row-amount-extra-0').textContent).toBe(', +1.234 BBB');
    });

    // An asset whose decimals never resolved is named without a quantity. The
    // row must not leave the gap where the number would have been.
    it('names an extra with no quantity without a stray space', () => {
      renderRow({
        testId: 'row',
        amount: { value: '+20', symbol: 'AAA', extra: [{ key: 'f', value: '', symbol: 'Unknown' }] }
      });

      expect(screen.getByTestId('row-amount-extra-0').textContent).toBe(', Unknown');
    });

    it('names a primary with no quantity without a stray space', () => {
      renderRow({ testId: 'row', amount: { value: '', symbol: 'Unknown' } });

      expect(screen.getByTestId('row-amount').textContent).toBe('Unknown');
    });
  });

  describe('status badge', () => {
    it.each([
      ['confirmed', 'bg-positive-tint', 'text-positive-tint-ink'],
      ['pending', 'bg-pending-tint', 'text-pending-tint-ink'],
      ['failed', 'bg-negative-tint', 'text-negative-tint-ink'],
      ['cancelled', 'bg-fill-pressed', 'text-ink'],
      ['reclaimed', 'bg-fill-pressed', 'text-ink']
    ] as const)('draws %s as the compact StatusBadge on its own tint', (status, tint, ink) => {
      renderRow({ status, testId: 'row' });

      const badge = screen.getByTestId('row-status');
      expect(badge).toHaveTextContent(status);
      // The 20px `sm` badge, never bare colored text on the row's `fill`.
      expect(badge).toHaveClass('h-5', 'rounded-full', tint, ink);
      expect(badge.className).not.toMatch(/text-status-/);
    });

    it('is not a live region: a list of rows must not announce every change', () => {
      renderRow({ status: 'pending', testId: 'row' });
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('omits the status badge entirely when no status is passed', () => {
      render(<ActivityRow icon={<svg />} title="Sent MIDEN" testId="row" />);

      expect(screen.queryByTestId('row-status')).toBeNull();
    });
  });

  it('renders the timestamp when provided', () => {
    renderRow({ timestamp: '2:14 PM' });
    expect(screen.getByText('2:14 PM')).toBeInTheDocument();
  });

  describe('onClick / interaction', () => {
    it('exposes a button role, fires haptics then onClick when clicked', () => {
      const onClick = jest.fn();
      renderRow({ onClick });

      const button = screen.getByRole('button');
      expect(button.className).toContain('cursor-pointer');

      fireEvent.click(button);

      expect(hapticLight).toHaveBeenCalledTimes(1);
      expect(onClick).toHaveBeenCalledTimes(1);
    });

    it('is a native button when it opens something, so focus, Enter and Space come from the element', () => {
      renderRow({ onClick: jest.fn() });

      const button = screen.getByRole('button');
      expect(button.tagName).toBe('BUTTON');
      expect(button).toHaveAttribute('type', 'button');
      expect(button).toHaveAttribute('data-while-tap', 'on');
      expect(button).not.toHaveAttribute('tabindex');
    });

    it('takes keyboard focus, with the card focus ring, when it opens something', () => {
      renderRow({ onClick: jest.fn() });

      const button = screen.getByRole('button');
      // `focus()` also lands on tabindex=-1, which Tab skips: only the absent attribute proves Tab reaches it.
      expect(button).not.toHaveAttribute('tabindex');
      button.focus();
      expect(document.activeElement).toBe(button);
      for (const classes of FOCUSABLE_CLASSES) {
        for (const name of classes.split(' ')) expect(button.className.split(/\s+/)).toContain(name);
      }
    });

    // HistoryView passes the row through `Card asChild`, whose Slot merges Card's classes onto
    // the row's own: the button must end up with both Card's press feedback and the focus ring.
    it('keeps both the card press feedback and the focus ring when a pressable Card wraps it', () => {
      render(
        <Card asChild surface="outline" padding="row" pressable>
          <ActivityRow icon={<svg />} title="Sent MIDEN" status={baseStatus} onClick={jest.fn()} />
        </Card>
      );

      expect(screen.getByRole('button')).not.toHaveAttribute('tabindex');
      const classNames = screen.getByRole('button').className.split(/\s+/);
      expect(classNames).toContain('hover:bg-fill-pressed');
      expect(classNames).toContain('active:bg-fill-pressed');
      for (const classes of FOCUSABLE_CLASSES) {
        for (const name of classes.split(' ')) expect(classNames).toContain(name);
      }
    });

    it('has no button role and does not fire haptics when onClick is absent', () => {
      const { container } = renderRow();

      expect(screen.queryByRole('button')).toBeNull();
      // clicking the row is a no-op
      fireEvent.click(container.firstChild as HTMLElement);
      expect(hapticLight).not.toHaveBeenCalled();
      // the interactive classes are not applied, and the row takes no keyboard focus
      expect((container.firstChild as HTMLElement).className).not.toContain('cursor-pointer');
      expect((container.firstChild as HTMLElement).hasAttribute('tabindex')).toBe(false);
      expect(container.firstChild as HTMLElement).not.toHaveAttribute('data-while-tap');
    });
  });

  it('holds every row to one height: the title and subtitle each keep a single line', () => {
    render(
      <ActivityRow
        testId="row"
        icon={<svg />}
        title="Guardian switched"
        subtitle="OpenZeppelin → Gateway Operator, a subtitle long enough to wrap on a phone"
        status="confirmed"
      />
    );

    expect(screen.getByTestId('row-title')).toHaveClass('truncate');
    expect(screen.getByTestId('row-subtitle')).toHaveClass('truncate');
  });

  // jsdom does not lay out, so these pin the classes that keep a long amount line inside the row (#1490):
  // the amount column never shrinks and is capped at half the row, so a short amount or badge keeps its
  // width, and a long line clips to one line inside the cap with an ellipsis drawn in ink (a button's
  // default text colour is near-black on the dark card).
  it.each<[string, NonNullable<React.ComponentProps<typeof ActivityRow>['amount']>]>([
    ['a 30-digit amount', { value: '+123456789012345678901234567890', symbol: 'MIDEN', direction: 'positive' }],
    ['a 40-character token symbol', { value: '+5', symbol: 'T'.repeat(40), direction: 'positive' }],
    [
      'a batch claim of many assets',
      {
        value: '+20',
        symbol: 'AAA',
        direction: 'positive',
        extra: Array.from({ length: 6 }, (_, i) => ({ key: `faucet-${i}`, value: `+${i + 1}`, symbol: `T${i}` }))
      }
    ]
  ])('keeps %s inside the row, beside its title and status', (_, amount) => {
    renderRow({ testId: 'row', status: 'pending', amount });

    expect(screen.getByTestId('row-title')).toHaveTextContent('Sent MIDEN');
    const line = screen.getByTestId('row-amount');
    const status = screen.getByTestId('row-status');
    expect(line).toHaveClass('truncate', 'max-w-full', 'text-ink');
    expect(line).not.toContainElement(status);
    const column = line.parentElement;
    expect(column).toContainElement(status);
    expect(column).toHaveClass('shrink-0', 'max-w-1/2');
    expect(column).not.toHaveClass('min-w-0');
  });
});

// The same guard through a real row: this suite renders the real ActivityRow and the real badge,
// which the history list suites cannot (they stub the components/ui barrel).
it('renders a status it does not know as the neutral badge, and the row survives', () => {
  renderRow({ status: 'refunded' as never, testId: 'row' });

  const badge = screen.getByTestId('row-status');
  expect(badge).toHaveClass('bg-fill-pressed', 'text-ink');
  expect(screen.getByText('Sent MIDEN')).toBeInTheDocument();
});

// A link that narrows Activity's filter while its tab is hidden lands in the commit that shows the tab
// again (#1198): a row that survives it takes its new place at once, whichever element it renders, and
// its press keeps the settle spring.
describe('ActivityRow - its tab shown again', () => {
  const row = (shown: boolean, onClick: (() => void) | undefined, onScreen = true) => (
    <PageActiveContext.Provider value={onScreen}>
      <TabActiveContext.Provider value={shown}>
        <ActivityRow icon={<svg />} title="Sent MIDEN" status={baseStatus} testId="row" onClick={onClick} />
      </TabActiveContext.Provider>
    </PageActiveContext.Provider>
  );
  const transitionOf = () => JSON.parse(screen.getByTestId('row').getAttribute('data-transition') ?? 'null');

  it.each([
    ['BUTTON', () => undefined],
    ['DIV', undefined]
  ])('as a %s, swaps only its layout in the commit that shows the tab again, then slides', (tag, onClick) => {
    const { rerender } = render(row(true, onClick));
    rerender(row(false, onClick));
    rerender(row(true, onClick));
    expect(screen.getByTestId('row').tagName).toBe(tag);
    expect(transitionOf()).toEqual({ ...springs.settle, layout: tabBarSwap });

    rerender(row(true, onClick));
    expect(transitionOf()).toEqual(springs.settle);
  });

  it.each([
    ['BUTTON', () => undefined],
    ['DIV', undefined]
  ])('as a %s, slides when a slide page uncovers it', (tag, onClick) => {
    const { rerender } = render(row(true, onClick));
    rerender(row(true, onClick, false));
    rerender(row(true, onClick, true));
    expect(screen.getByTestId('row').tagName).toBe(tag);
    expect(transitionOf()).toEqual(springs.settle);
  });
});

describe('ActivityRow in a shared card (appearance="list")', () => {
  it('sets money out in plain ink and money in green, beside the date', () => {
    const { rerender } = render(
      <ActivityRow
        appearance="list"
        testId="row"
        icon={<svg />}
        title="Sent"
        timestamp="Dec 16"
        amount={{ value: '-5', direction: 'negative' }}
      />
    );
    expect(screen.getByTestId('row-amount').firstElementChild).toHaveClass('text-ink');
    expect(screen.getByTestId('row-time')).toHaveTextContent('Dec 16');
    expect(screen.queryByTestId('row-status')).not.toBeInTheDocument();

    rerender(
      <ActivityRow
        appearance="list"
        testId="row"
        icon={<svg />}
        title="Received"
        timestamp="Dec 16"
        status="pending"
        amount={{ value: '+5', direction: 'positive' }}
      />
    );
    expect(screen.getByTestId('row-amount').firstElementChild).toHaveClass('text-positive-tint-ink');
    expect(screen.getByTestId('row-status').parentElement).toBe(screen.getByTestId('row-time').parentElement);
  });
});
