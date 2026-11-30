import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { hapticLight } from 'lib/mobile/haptics';

import { Pill } from './Pill';

jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));

beforeEach(() => {
  jest.clearAllMocks();
});

it('renders a label as static text, with no button semantics', () => {
  render(
    <Pill data-testid="pill" icon={<svg data-testid="glyph" />}>
      Miden
    </Pill>
  );

  const pill = screen.getByTestId('pill');
  expect(pill.tagName).toBe('SPAN');
  expect(pill).toHaveTextContent('Miden');
  expect(screen.getByTestId('glyph')).toBeInTheDocument();
});

it('sizes a bare SVG icon, which the build leaves without width or height', () => {
  const { container } = render(<Pill icon={<svg data-testid="glyph" />}>Address Book</Pill>);

  const slot = container.querySelector('[data-testid="glyph"]')?.parentElement;
  expect(slot?.className).toContain('[&>svg]:h-full');
  expect(slot?.className).toContain('[&>svg]:w-full');
});

it('becomes a button when tappable, and reports its pressed state', () => {
  const onClick = jest.fn();
  render(
    <Pill data-testid="pill" onClick={onClick} selected tone="selected">
      Sepolia
    </Pill>
  );

  const pill = screen.getByTestId('pill');
  fireEvent.click(pill);

  expect(pill.tagName).toBe('BUTTON');
  expect(pill).toHaveAttribute('aria-pressed', 'true');
  expect(pill).toHaveClass('bg-accent-tint', 'text-accent-tint-ink');
  expect(onClick).toHaveBeenCalledTimes(1);
});

it('keeps one geometry per size, whatever the tone', () => {
  const { rerender } = render(
    <Pill data-testid="pill" tone="neutral">
      A
    </Pill>
  );
  const neutral = screen.getByTestId('pill').className;

  rerender(
    <Pill data-testid="pill" tone="selected">
      A
    </Pill>
  );
  const selected = screen.getByTestId('pill').className;

  // Same height, padding and gap; only the colors differ. A selected pill that
  // added a border would be 2px wider than its neighbours.
  for (const geometry of ['h-8', 'px-3', 'gap-1.5', 'rounded-full', 'border']) {
    expect(neutral).toContain(geometry);
    expect(selected).toContain(geometry);
  }
});

it('is always positioned, so an absolutely-positioned sibling behind it paints underneath', () => {
  render(<Pill data-testid="pill">A</Pill>);
  expect(screen.getByTestId('pill')).toHaveClass('relative');
});

it('sizes small pills for status badges', () => {
  render(
    <Pill data-testid="pill" size="sm" tone="positive">
      Earning
    </Pill>
  );

  expect(screen.getByTestId('pill')).toHaveClass('h-6', 'px-2', 'text-badge', 'text-positive-tint-ink');
});

it('puts a status pill on its opaque tint, not a translucent wash of the status color', () => {
  render(
    <Pill data-testid="pill" tone="negative">
      Failed
    </Pill>
  );

  // A translucent wash takes on the surface beneath and fell under 4.5:1 on `fill`.
  expect(screen.getByTestId('pill')).toHaveClass('bg-negative-tint');
  expect(screen.getByTestId('pill').className).not.toMatch(/bg-status-negative\//);
});

it('draws the status word alone, with no dot', () => {
  const { container } = render(<Pill tone="positive">Earning</Pill>);
  expect(container.querySelector('[aria-hidden="true"]')).toBeNull();
});

it('gives a seed word the same quiet fill as a neutral pill', () => {
  render(
    <Pill data-testid="pill" tone="word">
      apple
    </Pill>
  );

  expect(screen.getByTestId('pill')).toHaveClass('bg-fill', 'text-ink');
});

it('leaves color choices to the caller on a plain pill', () => {
  render(
    <Pill data-testid="pill" tone="plain" className="bg-network-miden-tint">
      Miden
    </Pill>
  );

  const pill = screen.getByTestId('pill');
  expect(pill).not.toHaveClass('bg-fill', 'bg-accent-tint');
  expect(pill).toHaveClass('bg-network-miden-tint');
});

it('defaults a plain pill’s border to transparent, so it never shows a stray currentColor ring', () => {
  render(
    <Pill data-testid="pill" tone="plain">
      Miden
    </Pill>
  );

  expect(screen.getByTestId('pill')).toHaveClass('border-transparent');
});

it('lets a caller’s own border color replace the plain-tone default instead of losing to it', () => {
  render(
    <Pill data-testid="pill" tone="plain" className="border-network-miden-border">
      Miden
    </Pill>
  );

  const pill = screen.getByTestId('pill');
  // `border-transparent` and the caller's border color are both "border-color" utilities;
  // whichever wins in Tailwind's compiled (alphabetical) order would otherwise silently beat
  // the caller's class regardless of prop order, so only one may be present here.
  expect(pill).toHaveClass('border-network-miden-border');
  expect(pill).not.toHaveClass('border-transparent');
});

describe('haptic', () => {
  it('fires hapticLight on every tap by default', () => {
    const onClick = jest.fn();
    render(
      <Pill data-testid="pill" onClick={onClick}>
        Paste
      </Pill>
    );

    fireEvent.click(screen.getByTestId('pill'));
    fireEvent.click(screen.getByTestId('pill'));

    expect(hapticLight).toHaveBeenCalledTimes(2);
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it('fires no haptic at all when haptic is false, leaving it to the caller', () => {
    const onClick = jest.fn();
    render(
      <Pill data-testid="pill" onClick={onClick} haptic={false}>
        received
      </Pill>
    );

    fireEvent.click(screen.getByTestId('pill'));

    expect(hapticLight).not.toHaveBeenCalled();
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

it('does not fire while disabled', () => {
  const onClick = jest.fn();
  render(
    <Pill data-testid="pill" onClick={onClick} disabled>
      Max
    </Pill>
  );

  fireEvent.click(screen.getByTestId('pill'));

  expect(onClick).not.toHaveBeenCalled();
  expect(screen.getByTestId('pill')).toBeDisabled();
});

describe('variants', () => {
  it.each([
    ['neutral', ['bg-fill', 'text-ink', 'border-transparent']],
    ['word', ['bg-fill', 'text-ink', 'border-transparent']],
    ['selected', ['bg-accent-tint', 'text-accent-tint-ink', 'border-transparent']],
    ['positive', ['bg-positive-tint', 'text-positive-tint-ink', 'border-transparent']],
    ['warning', ['bg-pending-tint', 'text-pending-tint-ink', 'border-transparent']],
    ['negative', ['bg-negative-tint', 'text-negative-tint-ink', 'border-transparent']],
    ['inactive', ['bg-fill-pressed', 'text-ink', 'border-transparent']],
    ['muted', ['bg-fill', 'text-muted', 'border-transparent']],
    ['plain', ['border-transparent']]
  ] as const)('gives the %s tone its colors', (tone, classes) => {
    render(
      <Pill data-testid="pill" tone={tone}>
        A
      </Pill>
    );
    expect(screen.getByTestId('pill')).toHaveClass(...classes);
  });

  it('defaults to the neutral tone at the md size', () => {
    render(<Pill data-testid="pill">A</Pill>);
    expect(screen.getByTestId('pill')).toHaveClass('bg-fill', 'text-ink', 'h-8', 'px-3', 'text-pill');
  });

  it.each([
    ['xs', ['h-5', 'gap-1', 'px-2', 'text-badge', 'font-semibold'], ['-ml-0.5', 'h-3', 'w-3']],
    ['sm', ['h-6', 'gap-1', 'px-2', 'text-badge'], ['-ml-0.5', 'h-3.5', 'w-3.5']],
    ['md', ['h-8', 'gap-1.5', 'px-3', 'text-pill'], ['-ml-1', 'h-4', 'w-4']],
    ['lg', ['h-10', 'gap-1.5', 'px-3.5', 'text-pill'], ['-ml-1', 'h-4', 'w-4']],
    ['tag', ['h-4.5', 'gap-1', 'px-1.5', 'text-tag'], ['-ml-0.5', 'h-3', 'w-3']]
  ] as const)('sizes the %s pill and its icon box', (size, pillClasses, iconClasses) => {
    render(
      <Pill data-testid="pill" size={size} icon={<svg data-testid="glyph" />}>
        A
      </Pill>
    );
    expect(screen.getByTestId('pill')).toHaveClass('rounded-full', 'border', ...pillClasses);
    expect(screen.getByTestId('glyph').parentElement).toHaveClass('shrink-0', ...iconClasses);
  });

  // tailwind-merge reads an unregistered `text-*` as a colour, so the muted ink would drop the label's type.
  it('keeps the tag label type beside the muted ink', () => {
    render(
      <Pill data-testid="pill" size="tag" tone="muted">
        Unverified
      </Pill>
    );
    expect(screen.getByTestId('pill')).toHaveClass('text-tag', 'text-muted');
  });
});

it('draws an inverse pill as a darker well of the colored surface under it, in that surface’s ink', () => {
  render(
    <Pill data-testid="pill" tone="inverse">
      0.00 (0.00%)
    </Pill>
  );

  expect(screen.getByTestId('pill')).toHaveClass('bg-surface-balance-pill', 'text-surface-balance-fg');
});

// A status whose content changes on screen is a polite live region. The prop is a boolean rather
// than an ARIA string: there was only ever one legal value, and StatusBadge is its only caller.
it('becomes a polite live region when told it is live', () => {
  const { rerender } = render(
    <Pill data-testid="pill" tone="warning">
      Pending
    </Pill>
  );
  expect(screen.getByTestId('pill')).not.toHaveAttribute('role');

  rerender(
    <Pill data-testid="pill" tone="warning" live>
      Pending
    </Pill>
  );
  expect(screen.getByTestId('pill')).toHaveAttribute('role', 'status');
  expect(screen.getByTestId('pill')).toHaveAttribute('aria-live', 'polite');
});

// The deposit status pill is a static span. A tappable pill is a button. Both copy `data-phase`.
it('forwards data-phase on a static pill and on a button', () => {
  const { rerender } = render(
    <Pill data-testid="pill" data-phase="processing">
      Processing
    </Pill>
  );
  const span = screen.getByTestId('pill');
  expect(span.tagName).toBe('SPAN');
  expect(span).toHaveAttribute('data-phase', 'processing');

  rerender(
    <Pill data-testid="pill" data-phase="processing" onClick={jest.fn()}>
      Processing
    </Pill>
  );
  const button = screen.getByTestId('pill');
  expect(button.tagName).toBe('BUTTON');
  expect(button).toHaveAttribute('data-phase', 'processing');
});

// Only the static branch renders the live region, so a tappable pill can never be one: the props
// are mutually exclusive at the type level rather than silently dropped at runtime, and a
// `role="status"` on the `<button>` would replace its button role. A compile-time assertion - if
// the union stops rejecting the pair, the directive is unused and `yarn ts` fails on it.
it('does not typecheck as both live and tappable - a live pill is never a button', () => {
  const element = (
    // @ts-expect-error `live` and `onClick` are mutually exclusive at the type level.
    <Pill onClick={jest.fn()} live>
      Pending
    </Pill>
  );
  expect(element).toBeTruthy();
});

describe('trailingIcon', () => {
  it('draws the trailing glyph after the label, sized like the leading one and pushed to the far end', () => {
    render(
      <Pill data-testid="pill" icon={<svg data-testid="lead" />} trailingIcon={<svg data-testid="trail" />}>
        Testnet
      </Pill>
    );

    const pill = screen.getByTestId('pill');
    const trailBox = screen.getByTestId('trail').parentElement!;
    expect(pill.lastElementChild).toBe(trailBox);
    expect(trailBox).toHaveClass('ml-auto', 'shrink-0', 'h-4', 'w-4', '-mr-1');
    expect(screen.getByTestId('lead').parentElement).toHaveClass('h-4', 'w-4', '-ml-1');
  });

  it.each([
    ['xs', 'h-3', 'w-3', '-mr-0.5'],
    ['sm', 'h-3.5', 'w-3.5', '-mr-0.5'],
    ['tag', 'h-3', 'w-3', '-mr-0.5']
  ] as const)('sizes the trailing glyph for %s', (size, h, w, mr) => {
    render(
      <Pill size={size} trailingIcon={<svg data-testid="trail" />}>
        Testnet
      </Pill>
    );

    expect(screen.getByTestId('trail').parentElement).toHaveClass(h, w, mr);
  });

  it('draws nothing after the label without one', () => {
    render(<Pill data-testid="pill">Testnet</Pill>);

    expect(screen.getByTestId('pill').children).toHaveLength(1);
  });
});

describe('popup semantics', () => {
  it('announces a tappable pill that opens a sheet, and whether it is open', () => {
    render(
      <Pill onClick={jest.fn()} aria-haspopup="dialog" aria-expanded={false}>
        Testnet
      </Pill>
    );

    const button = screen.getByRole('button', { name: 'Testnet' });
    expect(button).toHaveAttribute('aria-haspopup', 'dialog');
    expect(button).toHaveAttribute('aria-expanded', 'false');
  });

  it('leaves both off when the caller does not set them', () => {
    render(<Pill onClick={jest.fn()}>Testnet</Pill>);

    const button = screen.getByRole('button', { name: 'Testnet' });
    expect(button).not.toHaveAttribute('aria-haspopup');
    expect(button).not.toHaveAttribute('aria-expanded');
  });
});

it('hands its ref to the pill, tappable or not, so a dropdown can hang from it', () => {
  const button = React.createRef<HTMLElement>();
  const tag = React.createRef<HTMLElement>();
  render(
    <>
      <Pill ref={button} onClick={() => {}} data-testid="button">
        Open
      </Pill>
      <Pill ref={tag} data-testid="tag">
        Tag
      </Pill>
    </>
  );
  expect(button.current).toBe(screen.getByTestId('button'));
  expect(tag.current).toBe(screen.getByTestId('tag'));
});
