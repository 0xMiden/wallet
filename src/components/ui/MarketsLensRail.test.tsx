import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { IconName } from 'app/icons/v2';

import { MarketLensOption, MarketsLensRail } from './MarketsLensRail';

const BASE_OPTIONS: readonly MarketLensOption[] = [
  { id: 'pulse', label: 'Pulse', icon: IconName.Markets },
  { id: 'spot', label: 'Spot', icon: IconName.Convert },
  { id: 'perps', label: 'Perps', icon: IconName.Perps },
  { id: 'predictions', label: 'Predict', icon: IconName.Predictions }
];

describe('MarketsLensRail', () => {
  it('renders radio buttons with accessible state and notifies only on real changes', () => {
    const onChange = jest.fn();
    render(<MarketsLensRail options={BASE_OPTIONS} value="pulse" onChange={onChange} ariaLabel="Markets views" />);

    const pulseBtn = screen.getByRole('radio', { name: 'Pulse' });
    const perpsBtn = screen.getByRole('radio', { name: 'Perps' });
    expect(pulseBtn).toHaveAttribute('aria-checked', 'true');
    expect(perpsBtn).toHaveAttribute('aria-checked', 'false');
    expect(pulseBtn.className).toContain('h-11');
    expect(pulseBtn.className).toContain('min-w-11');

    fireEvent.click(pulseBtn);
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.click(perpsBtn);
    expect(onChange).toHaveBeenCalledWith('perps');
  });

  it('supports keyboard ArrowRight / ArrowLeft / Home / End roving selection', () => {
    const onChange = jest.fn();
    render(<MarketsLensRail options={BASE_OPTIONS} value="pulse" onChange={onChange} ariaLabel="Markets views" />);

    const group = screen.getByRole('radiogroup', { name: 'Markets views' });
    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('spot');

    fireEvent.keyDown(group, { key: 'End' });
    expect(onChange).toHaveBeenLastCalledWith('predictions');

    fireEvent.keyDown(group, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith('predictions');

    fireEvent.keyDown(group, { key: 'Home' });
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it('renders searchMode count badges and command variant icons without clipping', () => {
    const searchOptions: readonly MarketLensOption[] = [
      { id: 'pulse', label: 'All', badge: 24, icon: IconName.Markets },
      { id: 'spot', label: 'Spot', badge: 12, icon: IconName.Convert },
      { id: 'perps', label: 'Perps', badge: 6, icon: IconName.Perps },
      { id: 'predictions', label: 'Predict', badge: 6, icon: IconName.Predictions }
    ];
    render(
      <MarketsLensRail
        options={searchOptions}
        value="spot"
        onChange={jest.fn()}
        variant="command"
        searchMode
        ariaLabel="Search filter"
      />
    );

    const rail = screen.getByTestId('markets-lens-rail');
    expect(rail).toHaveAttribute('data-variant', 'command');
    expect(rail).toHaveAttribute('data-search-mode', 'true');
    expect(rail).toHaveAttribute('data-active-lens', 'spot');
    expect(screen.getByText('(24)')).toBeInTheDocument();
    expect(screen.getByText('(12)')).toBeInTheDocument();
  });

  it('activates only the matching persistent venue sheen', () => {
    render(<MarketsLensRail options={BASE_OPTIONS} value="perps" onChange={jest.fn()} ariaLabel="Markets views" />);

    const rail = screen.getByTestId('markets-lens-rail');
    expect(rail.querySelector('[data-lens-sheen="perps"]')?.className).toContain('opacity-100');
    expect(rail.querySelector('[data-lens-sheen="pulse"]')?.className).toContain('opacity-0');
    expect(rail.querySelector('[data-lens-sheen="spot"]')?.className).toContain('opacity-0');
    expect(rail.querySelector('[data-lens-sheen="predictions"]')?.className).toContain('opacity-0');
  });
});
