import React, { useState } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { IconName } from 'app/icons/v2';

import { MarketLensId, MarketLensOption, MarketsLensRail } from './MarketsLensRail';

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
    const ControlledRail = () => {
      const [val, setVal] = useState<MarketLensId>('pulse');
      return (
        <MarketsLensRail
          options={BASE_OPTIONS}
          value={val}
          onChange={next => {
            onChange(next);
            setVal(next);
          }}
          ariaLabel="Markets views"
        />
      );
    };
    render(<ControlledRail />);

    const group = screen.getByRole('radiogroup', { name: 'Markets views' });
    fireEvent.keyDown(group, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith('predictions');

    fireEvent.keyDown(group, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith('perps');

    fireEvent.keyDown(group, { key: 'Home' });
    expect(onChange).toHaveBeenLastCalledWith('pulse');

    fireEvent.keyDown(group, { key: 'End' });
    expect(onChange).toHaveBeenLastCalledWith('predictions');

    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('pulse');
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
    expect(screen.getByTestId('markets-lens-count-pulse')).toHaveTextContent('24');
    expect(screen.getByTestId('markets-lens-count-spot')).toHaveTextContent('12');
    expect(screen.getByRole('radio', { name: 'All, 24' })).toBeInTheDocument();
  });

  it('activates only the matching persistent venue sheen', () => {
    render(<MarketsLensRail options={BASE_OPTIONS} value="perps" onChange={jest.fn()} ariaLabel="Markets views" />);

    const rail = screen.getByTestId('markets-lens-rail');
    expect(rail.querySelector('[data-lens-sheen="perps"]')?.className).toContain('opacity-100');
    expect(rail.querySelector('[data-lens-sheen="pulse"]')?.className).toContain('opacity-0');
    expect(rail.querySelector('[data-lens-sheen="spot"]')?.className).toContain('opacity-0');
    expect(rail.querySelector('[data-lens-sheen="predictions"]')?.className).toContain('opacity-0');
  });

  it('centers the raised slot from transform-invariant center when active tab is mid-press scale(0.96)', () => {
    const offsetWSpy = jest.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(80);
    const offsetHSpy = jest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(44);
    const boundsSpy = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      const tid = this.getAttribute('data-testid');
      if (tid === 'markets-lens-spot') {
        // Scaled 0.96 around center x=120 -> width 76.8, left=81.6
        return new DOMRect(81.6, 0.88, 76.8, 42.24);
      }
      if (tid === 'markets-lens-pulse') {
        return new DOMRect(0, 0, 80, 44);
      }
      return new DOMRect(0, 0, 320, 44);
    });

    try {
      const { rerender } = render(
        <MarketsLensRail options={BASE_OPTIONS} value="pulse" onChange={jest.fn()} ariaLabel="Markets views" />
      );
      rerender(<MarketsLensRail options={BASE_OPTIONS} value="spot" onChange={jest.fn()} ariaLabel="Markets views" />);

      const slot = screen.getByTestId('markets-lens-rail').querySelector('[aria-hidden="true"]') as HTMLElement;
      expect(parseFloat(slot.style.left)).toBeCloseTo(80, 1);
      expect(parseFloat(slot.style.width)).toBe(80);
      expect(parseFloat(slot.style.height)).toBe(36);
    } finally {
      offsetWSpy.mockRestore();
      offsetHSpy.mockRestore();
      boundsSpy.mockRestore();
    }
  });
});
