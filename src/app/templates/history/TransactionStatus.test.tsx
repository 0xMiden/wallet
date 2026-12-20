import React from 'react';

import { render, screen } from '@testing-library/react';

import { ITransactionStatus } from 'lib/miden/db/types';

import { ExternalLinkValue, StatusPill, transactionStatusOf } from './TransactionStatus';

// Pull the mocked enum back in with the same shape the component sees.

// `react-i18next` pulls in the full i18n runtime; stub `useTranslation` so
// `t(key)` echoes `t:<key>` back and we can assert which label branch rendered.
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => `t:${key}` })
}));

// `app/icons/v2` is the real barrel that switches an `IconName` onto ~100 SVG
// imports and drags in the Miden chain-constants graph. Replace it with a
// marker `Icon` (surfacing the `name`/`size`/`fill` props ExternalLinkValue
// forwards) plus a minimal `IconName` enum exposing the single member used.
jest.mock('app/icons/v2', () => ({
  __esModule: true,
  IconName: { ArrowRightUp: 'arrow-right-up', Checkmark: 'checkmark', Close: 'close' },
  Icon: ({ name, size, fill, className }: { name: string; size?: string; fill?: string; className?: string }) => (
    <span data-testid="v2-icon" data-name={name} data-size={size} data-fill={fill} className={className} />
  )
}));

// `lib/miden/db/types` transitively imports `lib/miden/types` (the SDK/native
// asset stack). The component only reads the `ITransactionStatus` numeric enum,
// so replace the module with just that enum, preserving the real ordinals
// (Queued=0, GeneratingTransaction=1, Completed=2, Failed=3, Unconfirmed=4).
jest.mock('lib/miden/db/types', () => ({
  __esModule: true,
  ITransactionStatus: {
    Queued: 0,
    GeneratingTransaction: 1,
    Completed: 2,
    Failed: 3,
    Unconfirmed: 4
  }
}));

// The mock above hand-copies the ordinals, so on its own this whole suite would
// keep passing if the real enum were renumbered — every status assertion below is
// really an assertion about the copy. Pin the copy to the original.
it('mocks ITransactionStatus with the real ordinals', () => {
  const actual = jest.requireActual<typeof import('lib/miden/db/types')>('lib/miden/db/types');

  expect(actual.ITransactionStatus.Queued).toBe(0);
  expect(actual.ITransactionStatus.GeneratingTransaction).toBe(1);
  expect(actual.ITransactionStatus.Completed).toBe(2);
  expect(actual.ITransactionStatus.Failed).toBe(3);
  expect(actual.ITransactionStatus.Unconfirmed).toBe(4);
});

describe('ExternalLinkValue', () => {
  it('renders the display value alongside an external anchor and forwarded Icon props', () => {
    const { container } = render(
      <ExternalLinkValue
        displayValue={<span data-testid="disp">0xabc…def</span>}
        href="https://explorer.example/tx/1"
      />
    );

    // Wrapper carries the layout/typography classes. `min-w-0` lets a Pill-with-copy displayValue
    // (whose own `truncate` needs a bounded width) actually shrink within a narrow row instead of
    // forcing it wider; `max-w-full` caps the row at its parent's width so a long value (e.g. a
    // "You (account name)" chip) truncates against that cap instead of overflowing it.
    const root = container.firstChild as HTMLElement;
    expect(root).toHaveClass(
      'flex',
      'min-w-0',
      'max-w-full',
      'items-center',
      'gap-1',
      'text-sm',
      'text-ink',
      'font-medium'
    );

    // The provided ReactNode is rendered verbatim.
    expect(screen.getByTestId('disp')).toHaveTextContent('0xabc…def');

    // External anchor with the security attributes and target, and `shrink-0` so the min-w-0 row
    // squeezes the displayValue rather than the link's own arrow glyph.
    const anchor = container.querySelector('a') as HTMLAnchorElement;
    expect(anchor).toHaveAttribute('href', 'https://explorer.example/tx/1');
    expect(anchor).toHaveAttribute('target', '_blank');
    expect(anchor).toHaveAttribute('rel', 'noreferrer');
    expect(anchor).toHaveClass('shrink-0');

    // Icon forwarded with the ArrowRightUp name + xs size, filled with the tx-other grey token.
    const icon = screen.getByTestId('v2-icon');
    expect(anchor).toContainElement(icon);
    expect(icon).toHaveAttribute('data-name', 'arrow-right-up');
    expect(icon).toHaveAttribute('data-size', 'xs');
    expect(icon).toHaveAttribute('data-fill', 'currentColor');
    expect(icon).toHaveClass('text-tx-other');
  });

  it('renders an accessible button when onClick is supplied and applies ariaLabel to anchors', () => {
    const onClick = jest.fn();
    const { rerender } = render(
      <ExternalLinkValue displayValue="0xabc" onClick={onClick} ariaLabel="viewOnMidenscan" />
    );
    const btn = screen.getByRole('button', { name: 'viewOnMidenscan' });
    btn.click();
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <ExternalLinkValue displayValue="0xabc" href="https://explorer.example/tx/1" ariaLabel="viewOnMidenscan" />
    );
    expect(screen.getByRole('link', { name: 'viewOnMidenscan' })).toHaveAttribute(
      'href',
      'https://explorer.example/tx/1'
    );
  });

  it('renders a plain-string display value', () => {
    render(<ExternalLinkValue displayValue="raw text" href="https://x.test" />);
    expect(screen.getByText('raw text')).toBeInTheDocument();
    expect(screen.getByRole('link')).toHaveAttribute('href', 'https://x.test');
  });
});

describe('StatusPill', () => {
  const pill = (container: HTMLElement) => container.firstChild as HTMLElement;

  it('renders the completed variant as a positive-toned pill', () => {
    const { container } = render(<StatusPill status={ITransactionStatus.Completed} />);

    expect(pill(container)).toHaveClass('text-positive-tint-ink');
    expect(pill(container)).toHaveTextContent('t:confirmed');
  });

  it('reports an unsettled swap as pending even though its row is Completed', () => {
    // A swap row is Completed once the order note exists -- the place-order
    // transaction confirmed, the swap itself has not. Reading "Confirmed" there
    // contradicts both the history list and the order status on the receipt.
    const { container } = render(<StatusPill status={ITransactionStatus.Completed} swapSettlement="pending" />);

    expect(pill(container)).toHaveTextContent('t:pending');
    expect(pill(container)).not.toHaveTextContent('t:confirmed');
  });

  it('reports a reclaimed swap as reclaimed, and tones it like a cancellation', () => {
    const { container } = render(<StatusPill status={ITransactionStatus.Completed} swapSettlement="reclaimed" />);

    expect(pill(container)).toHaveTextContent('t:reclaimed');
    expect(pill(container)).toHaveClass('bg-fill-pressed', 'text-ink');
  });

  it("inks a cancellation for the neutral pill rather than inheriting the failure pill's tone", () => {
    // A user cancellation is recorded as a failure (`cancel.ts`), so it is BOTH
    // Failed and cancelled -- the tone ternary has to branch on muted first or
    // this pill gets the failure pill's color.
    const { container } = render(<StatusPill status={ITransactionStatus.Failed} isCancelled />);

    expect(pill(container)).toHaveTextContent('t:cancelled');
    expect(pill(container)).toHaveClass('bg-fill-pressed', 'text-ink');
    expect(pill(container)).not.toHaveClass('text-negative-tint-ink');
  });

  it('lets failure outrank a reported settlement rather than labelling it in red', () => {
    // A failed swap never placed its order, so it has no settlement to report.
    // Taking the caller's word for one produced a pill reading "Pending" in
    // failure red -- two different outcomes at once, with the actionable one
    // spelled only in colour.
    const { container } = render(<StatusPill status={ITransactionStatus.Failed} swapSettlement="pending" />);

    expect(pill(container)).toHaveTextContent('t:failed');
    expect(pill(container)).toHaveClass('text-negative-tint-ink');
  });

  it('reports a swap whose payout claim is stuck ahead of its settlement, in the negative tone (#1644)', () => {
    const { container } = render(
      <StatusPill status={ITransactionStatus.Completed} swapSettlement="pending" paybackClaimStuck />
    );

    expect(pill(container)).toHaveTextContent('t:swapPaybackStuck');
    expect(pill(container)).toHaveClass('text-negative-tint-ink');
  });

  it('lets failure and cancellation outrank a stuck payout claim', () => {
    expect(transactionStatusOf({ status: ITransactionStatus.Failed, paybackClaimStuck: true })).toBe('failed');
    expect(transactionStatusOf({ status: ITransactionStatus.Failed, isCancelled: true, paybackClaimStuck: true })).toBe(
      'cancelled'
    );
  });

  it('renders the failed variant as a negative-toned pill', () => {
    const { container } = render(<StatusPill status={ITransactionStatus.Failed} />);

    expect(pill(container)).toHaveClass('text-negative-tint-ink');
    expect(pill(container)).toHaveTextContent('t:failed');
  });

  it('reports an unconfirmed row as not confirmed, in the pending tone, even while also cancelled', () => {
    // isUnconfirmed wins over isCancelled (#1250): a stamped user cancel is both, and the
    // row's outcome is unknown rather than a settled cancellation.
    const { container } = render(<StatusPill status={ITransactionStatus.Failed} isUnconfirmed isCancelled />);

    expect(pill(container)).toHaveTextContent('t:notConfirmed');
    expect(pill(container)).toHaveClass('bg-pending-tint', 'text-pending-tint-ink');
    expect(pill(container)).not.toHaveTextContent('t:cancelled');
  });

  it('renders the in-progress (warning) fallback when status is undefined', () => {
    const { container } = render(<StatusPill />);

    expect(pill(container)).toHaveClass('text-pending-tint-ink');

    expect(pill(container)).toHaveTextContent('t:inProgress');
  });

  it('treats non-terminal statuses (Queued / GeneratingTransaction) as in-progress', () => {
    const { container: queued } = render(<StatusPill status={ITransactionStatus.Queued} />);
    expect(pill(queued)).toHaveTextContent('t:inProgress');

    const { container: generating } = render(<StatusPill status={ITransactionStatus.GeneratingTransaction} />);
    expect(pill(generating)).toHaveTextContent('t:inProgress');
  });

  it('is the 24px md StatusBadge, a live region because the status changes on screen', () => {
    const { container } = render(<StatusPill status={ITransactionStatus.Queued} testId="history-status-pill" />);

    expect(pill(container)).toHaveClass('h-6', 'bg-pending-tint', 'text-pending-tint-ink');
    expect(screen.getByRole('status')).toBe(screen.getByTestId('history-status-pill'));
    // The word alone: no dot, in flight or not.
    expect(pill(container).querySelector('[aria-hidden="true"]')).toBeNull();
  });
});

describe('transactionStatusOf', () => {
  it.each([
    [{ status: ITransactionStatus.Completed }, 'confirmed'],
    [{ status: ITransactionStatus.Failed }, 'failed'],
    [{ status: ITransactionStatus.Queued }, 'inProgress'],
    [{ status: ITransactionStatus.GeneratingTransaction }, 'inProgress'],
    [{}, 'inProgress'],
    [{ status: ITransactionStatus.Failed, isCancelled: true }, 'cancelled'],
    [{ status: ITransactionStatus.Completed, swapSettlement: 'pending' as const }, 'pending'],
    [{ status: ITransactionStatus.Completed, swapSettlement: 'reclaimed' as const }, 'reclaimed'],
    [{ status: ITransactionStatus.Failed, swapSettlement: 'pending' as const }, 'failed'],
    [{ status: ITransactionStatus.Completed, isCancelled: true, swapSettlement: 'reclaimed' as const }, 'cancelled'],
    [{ status: ITransactionStatus.Failed, isUnconfirmed: true }, 'unconfirmed'],
    [{ status: ITransactionStatus.Unconfirmed }, 'unconfirmed'],
    // isUnconfirmed wins over isCancelled: a stamped user cancel is both (#1250).
    [{ status: ITransactionStatus.Failed, isUnconfirmed: true, isCancelled: true }, 'unconfirmed']
  ])('maps %o to %s', (input, expected) => {
    expect(transactionStatusOf(input)).toBe(expected);
  });
});
