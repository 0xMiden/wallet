import React from 'react';

import { render, screen } from '@testing-library/react';

import { PositionHealthBar } from './PositionHealthBar';

describe('PositionHealthBar', () => {
  it.each([
    ['safe', 'bg-positive-tint', 'text-positive-tint-ink'],
    ['moderate', 'bg-accent-perps-tint', 'text-accent-perps-ink'],
    ['caution', 'bg-pending-tint', 'text-pending-tint-ink'],
    ['danger', 'bg-negative-tint', 'text-negative-tint-ink']
  ] as const)('renders %s health tone using semantic badge classes', (health, bgCls, inkCls) => {
    render(
      <PositionHealthBar
        health={health}
        distanceToLiqPct={24.5}
        label="24.5% to liq"
        aria-label="Position health"
        data-testid="health-bar"
      />
    );

    const bar = screen.getByRole('progressbar', { name: 'Position health' });
    expect(bar).toHaveAttribute('aria-valuenow', '25');
    expect(screen.getByText('24.5% to liq')).toHaveClass(bgCls, inkCls, 'tabular-nums');
  });

  it('clamps progress bar value between 0 and 100 and handles null distance', () => {
    render(<PositionHealthBar health="safe" distanceToLiqPct={null} label="Isolated · No liq" aria-label="Health" />);

    expect(screen.getByRole('progressbar', { name: 'Health' })).toHaveAttribute('aria-valuenow', '100');
  });
});
