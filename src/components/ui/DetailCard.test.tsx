import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { hapticLight } from 'lib/mobile/haptics';

import { DetailCard, DetailDisclosure, DetailRow } from './DetailCard';

jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));
// The disclosure's rows slide open on the `reveal` preset; the test reads the DOM, not the motion.
jest.mock('framer-motion', () => {
  const React = jest.requireActual('react');
  return {
    AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    motion: {
      div: React.forwardRef(
        ({ initial: _i, animate: _a, exit: _e, transition: _t, ...props }: any, ref: React.Ref<HTMLDivElement>) => (
          <div ref={ref} {...props} />
        )
      )
    },
    useReducedMotion: () => false
  };
});

jest.mock('components/TokenLogo', () => ({
  TokenLogo: ({ faucetId }: { faucetId: string | undefined }) => (
    <span data-testid="token-logo" data-faucet-id={faucetId} />
  )
}));

describe('DetailCard', () => {
  it('lays rows flat on the page by default, under the header rule, with hairlines between them', () => {
    const { container } = render(
      <DetailCard>
        <DetailRow label="A">1</DetailRow>
        <DetailRow label="B">2</DetailRow>
      </DetailCard>
    );

    const wrapper = container.firstChild as HTMLElement;
    const [rule, list] = Array.from(wrapper.children);
    expect(rule).toHaveClass('h-1', 'rounded-full', 'bg-fill');
    expect(list).toHaveClass('divide-y', 'divide-hairline');
    expect(list).not.toHaveClass('bg-fill', 'rounded-2xl');
  });

  it('draws no rule for a list that sits under a rule of its own', () => {
    const { container } = render(
      <DetailCard rule={false} className="mt-6">
        <DetailRow label="A">1</DetailRow>
      </DetailCard>
    );

    expect(container.firstChild as HTMLElement).toHaveClass('divide-y', 'mt-6');
  });

  it('keeps the fill card for a caller that asks for it', () => {
    const { container } = render(
      <DetailCard surface="fill">
        <DetailRow label="A">1</DetailRow>
      </DetailCard>
    );

    expect(container.firstChild as HTMLElement).toHaveClass('bg-fill', 'rounded-2xl', 'divide-y');
  });

  it('draws the token logo before an amount', () => {
    render(
      <DetailCard>
        <DetailRow label="Fee" token={{ faucetId: 'faucet-a' }}>
          1 USDCx
        </DetailRow>
      </DetailCard>
    );

    expect(screen.getByTestId('token-logo')).toHaveAttribute('data-faucet-id', 'faucet-a');
  });

  it('draws a badge on the label line, after the label', () => {
    const { container } = render(
      <DetailCard>
        <DetailRow label="To" stacked badge={<span data-testid="tag">New</span>}>
          addr
        </DetailRow>
      </DetailCard>
    );

    const label = container.querySelector('[data-slot="label"]') as HTMLElement;
    expect(label).toContainElement(screen.getByTestId('tag'));
    expect(label.textContent).toBe('ToNew');
  });

  it('draws no badge slot without a badge', () => {
    const { container } = render(
      <DetailCard>
        <DetailRow label="To">addr</DetailRow>
      </DetailCard>
    );

    expect(container.querySelector('[data-slot="badge"]')).toBeNull();
  });

  it('forwards a caller className for margin/layout', () => {
    const { container } = render(<DetailCard className="mt-6">child</DetailCard>);
    expect(container.firstChild as HTMLElement).toHaveClass('mt-6');
  });

  it('sets a heading-face card in Nunito with semibold row labels', () => {
    const { container } = render(
      <DetailCard face="heading">
        <DetailRow label="Rate">1 ETH</DetailRow>
      </DetailCard>
    );

    expect(screen.getByText('Rate')).toHaveClass('text-body-sm', 'font-semibold');
    expect(container.querySelector('.divide-y')).toHaveClass('face-heading');
  });

  it('keeps the default card in the sans face with regular labels', () => {
    const { container } = render(
      <DetailCard>
        <DetailRow label="Rate">1 ETH</DetailRow>
      </DetailCard>
    );

    expect(screen.getByText('Rate')).not.toHaveClass('font-semibold');
    expect(container.firstChild as HTMLElement).not.toHaveClass('face-heading');
  });

  it('uses plain padding, semibold heading labels, and aligned DetailDisclosure gutters without descendant specificity overrides', () => {
    const { container, rerender } = render(
      <DetailCard>
        <DetailRow label="Amount">10 MIDEN</DetailRow>
        <DetailDisclosure title="Advanced" open onOpenChange={jest.fn()} data-testid="disc">
          <DetailRow label="Transfer type">Private</DetailRow>
        </DetailDisclosure>
      </DetailCard>
    );

    const list = container.querySelector('.divide-y') as HTMLElement;
    for (const cls of ['[&>*]:px-0', '[&>*]:py-4', '[&_[data-slot=label]]:font-extrabold']) {
      expect(list).not.toHaveClass(cls);
    }

    expect(screen.getByText('Amount')).toHaveClass('font-extrabold');
    expect(screen.getByText('10 MIDEN')).toHaveClass('text-ink');
    const amountRow = screen.getByText('Amount').closest('div') as HTMLElement;
    expect(amountRow).toHaveClass('px-0', 'py-4');

    const discOuter = screen.getByTestId('disc');
    for (const cls of ['px-0', 'py-4']) expect(discOuter).not.toHaveClass(cls);
    const discToggle = screen.getByRole('button', { name: /Advanced/ });
    expect(discToggle).toHaveClass('px-0', 'py-4');
    for (const cls of ['px-4', 'py-3']) expect(discToggle).not.toHaveClass(cls);

    const childRow = screen.getByText('Transfer type').closest('div') as HTMLElement;
    expect(childRow).toHaveClass('px-0', 'py-4');
    for (const cls of ['px-4', 'py-3']) expect(childRow).not.toHaveClass(cls);

    rerender(
      <DetailCard face="heading">
        <DetailRow label="Rate">1 ETH</DetailRow>
        <DetailDisclosure title="Advanced" summaryPlacement="below" open onOpenChange={jest.fn()} data-testid="disc">
          <DetailRow label="Transfer type">Private</DetailRow>
        </DetailDisclosure>
        <DetailDisclosure title="More" summaryPlacement="end" open onOpenChange={jest.fn()} data-testid="disc-end">
          <DetailRow label="Route">Direct</DetailRow>
        </DetailDisclosure>
      </DetailCard>
    );
    expect(screen.getByText('Rate')).toHaveClass('font-semibold');
    expect(screen.getByText('Rate')).not.toHaveClass('font-extrabold');
    expect(screen.getByText('Advanced')).toHaveClass('font-semibold');
    expect(screen.getByText('Advanced')).not.toHaveClass('font-extrabold');
    expect(screen.getByText('Advanced')).toHaveAttribute('data-slot', 'label');
    expect(screen.getByText('More')).toHaveClass('font-semibold');
    expect(screen.getByText('More')).not.toHaveClass('font-extrabold');
    expect(screen.getByText('More')).toHaveAttribute('data-slot', 'label');

    rerender(
      <DetailCard surface="fill">
        <DetailRow label="Amount">10 MIDEN</DetailRow>
        <DetailDisclosure title="Advanced" open onOpenChange={jest.fn()} data-testid="disc">
          <DetailRow label="Transfer type">Private</DetailRow>
        </DetailDisclosure>
      </DetailCard>
    );
    expect(screen.getByText('Amount').closest('div')).toHaveClass('px-4', 'py-3');
    expect(screen.getByRole('button', { name: /Advanced/ })).toHaveClass('px-4', 'py-3');
    expect(screen.getByText('Transfer type').closest('div')).toHaveClass('px-4', 'py-3');
  });
});

describe('DetailRow', () => {
  it('renders the muted label and the ink value', () => {
    render(<DetailRow label="Network">Miden</DetailRow>);

    const label = screen.getByText('Network');
    // Inter, not the ancestor's Nunito: `DetailSection` (history) wraps its
    // cards in `font-heading`, and the label must stay Inter under it.
    expect(label).toHaveClass('text-body-sm', 'text-muted');

    const value = screen.getByText('Miden');
    expect(value).toHaveClass('text-value', 'text-ink');
  });

  it('does not break an unstacked value, which is always short', () => {
    render(<DetailRow label="Network">Miden</DetailRow>);
    expect(screen.getByText('Miden')).not.toHaveClass('break-all');
  });

  it('breaks a stacked value, for a full address that must wrap instead of overflow', () => {
    render(
      <DetailRow label="To" stacked>
        0xabc...def
      </DetailRow>
    );
    expect(screen.getByText('0xabc...def')).toHaveClass('break-all');
  });

  it('lays the value out beside the label by default, right-aligned', () => {
    const { container } = render(<DetailRow label="Network">Miden</DetailRow>);
    const row = container.firstChild as HTMLElement;
    expect(row).toHaveClass('items-start');
    expect(row).not.toHaveClass('flex-col');
  });

  it('stacks the value under the label when stacked is set, for a full address', () => {
    const { container } = render(
      <DetailRow label="To" stacked>
        0xabc...def
      </DetailRow>
    );
    const row = container.firstChild as HTMLElement;
    expect(row).toHaveClass('flex-col');
    expect(screen.getByText('0xabc...def')).toBeInTheDocument();
  });

  it('renders a sub line under the value when provided', () => {
    render(
      <DetailRow label="Network fee" sub="Estimated, reserved from Available">
        0.001 MDN
      </DetailRow>
    );
    expect(screen.getByText('Estimated, reserved from Available')).toHaveClass('text-muted');
  });

  it('renders an info hint beside the label, inside the label line', () => {
    render(
      <DetailRow label="Rate" info={<button data-testid="rate-info">i</button>}>
        1 ETH
      </DetailRow>
    );
    const label = screen.getByText('Rate');
    expect(label).toContainElement(screen.getByTestId('rate-info'));
  });

  it('renders no hint when none is provided', () => {
    render(<DetailRow label="Rate">1 ETH</DetailRow>);
    expect(screen.getByText('Rate').children).toHaveLength(0);
  });

  it('renders no action when none is provided', () => {
    render(<DetailRow label="Network">Miden</DetailRow>);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('renders the action as a small selected pill that fires its handler with a haptic', () => {
    const onClick = jest.fn();
    render(
      <DetailRow
        label="Expires"
        action={{ label: 'Edit', onClick, 'aria-haspopup': 'dialog', 'data-testid': 'detail-edit' }}
      >
        In 2 days
      </DetailRow>
    );

    const action = screen.getByRole('button', { name: 'Edit' });
    // `text-accent-primary` is 2.64:1 on `fill`, under AA; the selected pill's
    // `accent-tint-ink` on its own tint clears 4.5:1.
    expect(action).toHaveClass('h-6', 'rounded-full', 'bg-accent-tint', 'text-accent-tint-ink');
    expect(action).not.toHaveClass('text-accent-primary');
    expect(action).toHaveAttribute('data-testid', 'detail-edit');
    expect(action).toHaveAttribute('aria-haspopup', 'dialog');

    fireEvent.click(action);
    expect(hapticLight).toHaveBeenCalledTimes(1);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('renders a disabled action as a disabled pill that fires neither its handler nor the haptic', () => {
    jest.mocked(hapticLight).mockClear();
    const onClick = jest.fn();
    render(
      <DetailRow label="Expires" action={{ label: 'Edit', onClick, disabled: true }}>
        In 2 days
      </DetailRow>
    );

    const action = screen.getByRole('button', { name: 'Edit' });
    expect(action).toBeDisabled();
    expect(action).toHaveClass('h-6', 'bg-accent-tint', 'opacity-50');

    fireEvent.click(action);
    expect(hapticLight).not.toHaveBeenCalled();
    expect(onClick).not.toHaveBeenCalled();
  });

  it('forwards data-testid to the row root', () => {
    render(
      <DetailRow label="Address" data-testid="detail-address">
        0xabc
      </DetailRow>
    );
    expect(screen.getByTestId('detail-address')).toBeInTheDocument();
  });

  it('forwards a caller className to the row root for layout', () => {
    const { container } = render(
      <DetailRow label="Address" className="mt-2">
        0xabc
      </DetailRow>
    );
    expect(container.firstChild).toHaveClass('mt-2');
  });
});

describe('DetailRow onClick', () => {
  it('tints the label of a pressed row on the bare page, and greys the row only on a card', () => {
    const rows = (
      <>
        <DetailRow label="Transfer type" onClick={jest.fn()} data-testid="row">
          Private
        </DetailRow>
        <DetailDisclosure title="Advanced" open={false} onOpenChange={jest.fn()} data-testid="disc">
          <DetailRow label="A">1</DetailRow>
        </DetailDisclosure>
      </>
    );
    const { rerender } = render(<DetailCard>{rows}</DetailCard>);
    expect(screen.getByTestId('row')).not.toHaveClass('active:bg-fill-pressed');
    expect(screen.getByTestId('disc-toggle')).not.toHaveClass('active:bg-fill-pressed');
    expect(screen.getByTestId('row')).toHaveClass('active:[&_[data-slot=label]]:text-accent-primary');
    expect(screen.getByTestId('disc-toggle')).toHaveClass('active:[&_[data-slot=label]]:text-accent-primary');

    rerender(<DetailCard surface="fill">{rows}</DetailCard>);
    expect(screen.getByTestId('row')).toHaveClass('active:bg-fill-pressed');
    expect(screen.getByTestId('disc-toggle')).toHaveClass('active:bg-fill-pressed');
    expect(screen.getByTestId('disc-toggle')).not.toHaveClass('active:[&_[data-slot=label]]:text-accent-primary');
  });

  it('opens from anywhere on the row while its (i) stays a separate button', () => {
    const onClick = jest.fn();
    const onInfo = jest.fn();
    render(
      <DetailRow
        label="Expires"
        info={
          <button type="button" onClick={onInfo}>
            About
          </button>
        }
        onClick={onClick}
        aria-haspopup="dialog"
        data-testid="row"
      >
        In 7 days
      </DetailRow>
    );

    const open = screen.getByRole('button', { name: 'Expires In 7 days' });
    expect(open).toBe(screen.getByTestId('row-open'));
    expect(open).toHaveAttribute('aria-haspopup', 'dialog');
    const about = screen.getByRole('button', { name: 'About' });
    expect(open).not.toContainElement(about);

    fireEvent.click(about);
    expect(onInfo).toHaveBeenCalledTimes(1);
    expect(onClick).not.toHaveBeenCalled();
    fireEvent.click(open);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders the whole row as a button with a trailing chevron and fires its handler with a haptic', () => {
    const onClick = jest.fn();
    render(
      <DetailRow label="Transfer type" onClick={onClick} data-testid="row">
        Private
      </DetailRow>
    );
    const row = screen.getByTestId('row');
    expect(row.tagName).toBe('BUTTON');
    expect(row).toHaveClass('w-full', 'text-left');
    expect(row.querySelector('svg')).not.toBeNull();

    fireEvent.click(row);
    expect(hapticLight).toHaveBeenCalledTimes(1);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('declares the sheet the row opens with aria-haspopup', () => {
    render(
      <DetailRow label="Transfer type" onClick={jest.fn()} aria-haspopup="dialog" data-testid="row">
        Private
      </DetailRow>
    );
    expect(screen.getByTestId('row')).toHaveAttribute('aria-haspopup', 'dialog');
  });

  it('renders a disabled row as a disabled button that fires neither its handler nor the haptic', () => {
    const onClick = jest.fn();
    render(
      <DetailRow label="Transfer type" onClick={onClick} disabled data-testid="row">
        Private
      </DetailRow>
    );
    const row = screen.getByTestId('row');
    expect(row).toBeDisabled();
    expect(row).toHaveClass('w-full', 'text-left', 'active:bg-fill-pressed', 'disabled:opacity-50');
    expect(row.querySelector('svg')).not.toBeNull();

    fireEvent.click(row);
    expect(hapticLight).not.toHaveBeenCalled();
    expect(onClick).not.toHaveBeenCalled();
  });

  it('draws no chevron on a plain row', () => {
    render(
      <DetailRow label="Network" data-testid="row">
        Miden
      </DetailRow>
    );
    expect(screen.getByTestId('row').tagName).toBe('DIV');
    expect(screen.getByTestId('row').querySelector('svg')).toBeNull();
  });
});

describe('DetailDisclosure', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const Harness: React.FC<{ initialOpen?: boolean; emphasis?: boolean }> = ({
    initialOpen = false,
    emphasis = false
  }) => {
    const [open, setOpen] = React.useState(initialOpen);
    return (
      <DetailCard>
        <DetailDisclosure
          title="Advanced options"
          summary="Private · In 7 days"
          summaryEmphasis={emphasis}
          open={open}
          onOpenChange={setOpen}
          data-testid="advanced"
        >
          <DetailRow label="Transfer type">Private</DetailRow>
        </DetailDisclosure>
      </DetailCard>
    );
  };

  it('starts closed with the summary visible and the rows hidden, and exposes the state to assistive tech', () => {
    render(<Harness />);
    const toggle = screen.getByRole('button', { name: /Advanced options/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveAttribute('aria-controls');
    expect(screen.getByTestId('advanced-summary')).toHaveTextContent('Private · In 7 days');
    expect(screen.getByTestId('advanced-summary')).toHaveClass('text-muted');
    expect(screen.queryByText('Transfer type')).not.toBeInTheDocument();
  });

  it('opens on tap with a haptic, hiding the summary and revealing the rows under a hairline', () => {
    render(<Harness />);
    const toggle = screen.getByRole('button', { name: /Advanced options/ });
    fireEvent.click(toggle);

    expect(hapticLight).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByTestId('advanced-summary')).not.toBeInTheDocument();
    const region = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
    expect(region).not.toBeNull();
    expect(region).toContainElement(screen.getByText('Transfer type'));
    expect(region?.firstElementChild).toHaveClass('divide-y', 'divide-hairline', 'border-t', 'border-hairline');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('advanced-summary')).toBeInTheDocument();
  });

  it("keeps a heading-face card's semibold labels on the rows it reveals", () => {
    render(
      <DetailCard face="heading">
        <DetailDisclosure title="Advanced options" open onOpenChange={jest.fn()}>
          <DetailRow label="Transfer type" onClick={jest.fn()}>
            Private
          </DetailRow>
          <DetailRow label="Expires">In 7 days</DetailRow>
        </DetailDisclosure>
      </DetailCard>
    );
    expect(screen.getByText('Transfer type')).toHaveClass('font-semibold');
    expect(screen.getByText('Expires')).toHaveClass('font-semibold');
  });

  it('draws an emphasised summary in accent-tint-ink, the one accent that reads on fill', () => {
    render(<Harness emphasis />);
    expect(screen.getByTestId('advanced-summary')).toHaveClass('text-accent-tint-ink');
    expect(screen.getByTestId('advanced-summary')).not.toHaveClass('text-muted');
  });
});

it('hands its ref to the row, so a dropdown can hang from it', () => {
  const ref = React.createRef<HTMLElement>();
  render(
    <DetailRow ref={ref} label="Type" onClick={() => {}} data-testid="row">
      Private
    </DetailRow>
  );
  expect(ref.current).toBe(screen.getByTestId('row'));
});

it('hands its ref to a row without its own press, so a dropdown can hang from it', () => {
  const ref = React.createRef<HTMLElement>();
  render(
    <DetailRow ref={ref} label="Expires" action={{ label: 'Edit', onClick: () => {} }} data-testid="row">
      In 1 day
    </DetailRow>
  );
  expect(ref.current).toBe(screen.getByTestId('row'));
  expect(ref.current?.tagName).toBe('DIV');
  expect(ref.current).toContainElement(screen.getByRole('button', { name: 'Edit' }));
});

it('sets a fold that is a card of its own as a list row, with a quiet summary', () => {
  render(
    <DetailCard surface="outline" face="heading">
      <DetailDisclosure
        title="Token info"
        summary="mm1a"
        summaryPlacement="end"
        titleStyle="row"
        open={false}
        onOpenChange={jest.fn()}
      >
        <DetailRow label="Type">Fungible</DetailRow>
      </DetailDisclosure>
    </DetailCard>
  );
  expect(screen.getByText('Token info')).toHaveClass('text-row-title', 'text-ink');
  expect(screen.getByText('mm1a')).toHaveClass('text-caption-heading', 'text-muted');
});
