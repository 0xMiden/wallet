import React from 'react';

import { render, screen } from '@testing-library/react';

import { MetricCard } from './MetricCard';

describe('MetricCard', () => {
  it('renders label and value using design-system typography roles', () => {
    const { container } = render(<MetricCard label="Margin Used" value="$1,250.00" />);

    expect(screen.getByText('Margin Used')).toHaveClass('text-label', 'text-muted');
    expect(screen.getByText('$1,250.00')).toHaveClass('text-value', 'text-ink');
    expect(container.firstChild).toHaveClass('bg-fill');
  });

  it('merges valueClassName and className cleanly', () => {
    const { container } = render(
      <MetricCard label="Unrealized PnL" value="+$140.00" valueClassName="text-positive-tint-ink" className="mt-2" />
    );

    expect(container.firstChild).toHaveClass('mt-2', 'bg-fill');
    expect(screen.getByText('+$140.00')).toHaveClass('text-positive-tint-ink');
  });
});
