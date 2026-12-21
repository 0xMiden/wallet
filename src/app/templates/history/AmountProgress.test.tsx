import React from 'react';

import { render, screen } from '@testing-library/react';

import { AmountProgress } from './AmountProgress';

// The fill's target width is its `animate` scale; show it as an attribute so a test can read it.
jest.mock('framer-motion', () => ({
  ...jest.requireActual('framer-motion'),
  motion: {
    div: ({
      animate,
      initial: _initial,
      transition: _transition,
      ...rest
    }: React.HTMLAttributes<HTMLDivElement> & {
      animate: { scaleX: number };
      initial?: { scaleX: number };
      transition?: object;
      'data-testid'?: string;
    }) => <div data-scale-x={String(animate.scaleX)} {...rest} />
  }
}));

const renderBar = (props: Partial<React.ComponentProps<typeof AmountProgress>> = {}) =>
  render(
    <AmountProgress
      percentage={40}
      aboveZero
      label="0.4 of 1 USDC deposited"
      percentageText="40%"
      labelId="amount-progress-label"
      fillClassName="bg-tx-swap"
      fillTestId="amount-progress-fill"
      labelTestId="amount-progress-label-text"
      className="mt-5"
      {...props}
    />
  );

describe('AmountProgress', () => {
  it('draws a known value: the bar value, the fill, the label and the percentage', () => {
    renderBar();

    const bar = screen.getByRole('progressbar');
    expect(bar).toHaveAttribute('aria-valuenow', '40');
    expect(bar).toHaveAttribute('aria-valuemin', '0');
    expect(bar).toHaveAttribute('aria-valuemax', '100');
    expect(bar).toHaveAttribute('aria-valuetext', '40%');
    expect(bar).toHaveAttribute('aria-labelledby', 'amount-progress-label');
    expect(bar.closest('section')).toHaveAttribute('aria-labelledby', 'amount-progress-label');
    expect(bar.closest('section')).toHaveClass('mt-5');
    expect(screen.getByTestId('amount-progress-fill')).toHaveClass(
      'h-full',
      'origin-left',
      'rounded-full',
      'bg-tx-swap'
    );
    const label = screen.getByTestId('amount-progress-label-text');
    expect(label).toHaveAttribute('id', 'amount-progress-label');
    expect(label).toHaveTextContent('0.4 of 1 USDC deposited');
    expect(screen.getByText('40%')).toBeInTheDocument();
  });

  it('draws an unknown value with no fill, no percentage and no value, which is the indeterminate state', () => {
    renderBar({ percentage: undefined, percentageText: undefined, aboveZero: false });

    const bar = screen.getByRole('progressbar');
    expect(bar).not.toHaveAttribute('aria-valuenow');
    expect(bar).not.toHaveAttribute('aria-valuetext');
    expect(screen.queryByTestId('amount-progress-fill')).not.toBeInTheDocument();
    expect(screen.queryByText('40%')).not.toBeInTheDocument();
    expect(screen.getByTestId('amount-progress-label-text')).toHaveTextContent('0.4 of 1 USDC deposited');
  });

  it('draws a small fill for a value above zero that rounds to zero percent', () => {
    renderBar({ percentage: 0, percentageText: '<0.1%', aboveZero: true });

    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
    expect(screen.getByTestId('amount-progress-fill')).toHaveAttribute('data-scale-x', '0.001');
    expect(screen.getByText('<0.1%')).toBeInTheDocument();
  });

  it('draws no fill for zero, and the exact scale for a known value', () => {
    const { unmount } = renderBar({ percentage: 0, percentageText: '0%', aboveZero: false });
    expect(screen.getByTestId('amount-progress-fill')).toHaveAttribute('data-scale-x', '0');
    unmount();

    renderBar();
    expect(screen.getByTestId('amount-progress-fill')).toHaveAttribute('data-scale-x', '0.4');
  });

  it('draws its children after the label line, inside the same section', () => {
    render(
      <AmountProgress
        percentage={10}
        aboveZero
        label="label"
        percentageText="10%"
        labelId="child-label"
        fillClassName="bg-tx-swap"
      >
        <span data-testid="child">child</span>
      </AmountProgress>
    );

    expect(screen.getByRole('progressbar').closest('section')).toContainElement(screen.getByTestId('child'));
  });
});
