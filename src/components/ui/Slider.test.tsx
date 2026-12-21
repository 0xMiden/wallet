import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { hapticLight } from 'lib/mobile/haptics';

import { Slider } from './Slider';

jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

describe('Slider', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders an accessible slider with current value and snap preset pills', () => {
    const onChange = jest.fn();
    render(
      <Slider
        value={10}
        min={1}
        max={40}
        step={1}
        presets={[2, 5, 10, 20, 40]}
        formatPreset={v => `${v}x`}
        aria-label="Leverage"
        accent="perps"
        onChange={onChange}
      />
    );

    const slider = screen.getByRole('slider', { name: 'Leverage' });
    expect(slider).toHaveAttribute('aria-valuenow', '10');
    expect(slider).toHaveAttribute('aria-valuemin', '1');
    expect(slider).toHaveAttribute('aria-valuemax', '40');

    const preset20 = screen.getByRole('button', { name: '20x' });
    fireEvent.click(preset20);
    expect(hapticLight).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(20);
  });

  it('exposes which leverage preset is selected as the slider value changes', () => {
    const props = { min: 1, max: 40, presets: [2, 5, 10, 20, 40], onChange: jest.fn(), 'aria-label': 'Leverage' };
    const { rerender } = render(<Slider {...props} value={10} />);
    const preset10 = screen.getByRole('button', { name: '10' });
    const preset20 = screen.getByRole('button', { name: '20' });

    expect(preset10).toHaveAttribute('aria-pressed', 'true');
    expect(preset20).toHaveAttribute('aria-pressed', 'false');

    rerender(<Slider {...props} value={20} />);
    expect(preset10).toHaveAttribute('aria-pressed', 'false');
    expect(preset20).toHaveAttribute('aria-pressed', 'true');

    rerender(<Slider {...props} value={15} />);
    expect(preset10).toHaveAttribute('aria-pressed', 'false');
    expect(preset20).toHaveAttribute('aria-pressed', 'false');
  });

  it('disables slider and preset buttons when disabled', () => {
    const onChange = jest.fn();
    render(
      <Slider
        value={5}
        min={1}
        max={20}
        presets={[5, 10]}
        formatPreset={v => `${v}x`}
        aria-label="Leverage"
        disabled
        onChange={onChange}
      />
    );

    const preset10 = screen.getByRole('button', { name: '10x' });
    expect(preset10).toBeDisabled();
    fireEvent.click(preset10);
    expect(onChange).not.toHaveBeenCalled();
  });
});
