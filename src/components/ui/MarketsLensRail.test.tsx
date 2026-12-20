import React, { useState } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { IconName } from 'app/icons/v2';

import { MarketLensId, MarketLensOption, MarketsLensRail } from './MarketsLensRail';

let mockReduceMotion = false;
jest.mock('framer-motion', () => ({
  ...jest.requireActual('framer-motion'),
  useReducedMotion: () => mockReduceMotion
}));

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
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Predict' }));

    fireEvent.keyDown(group, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith('perps');

    fireEvent.keyDown(group, { key: 'Home' });
    expect(onChange).toHaveBeenLastCalledWith('pulse');

    fireEvent.keyDown(group, { key: 'End' });
    expect(onChange).toHaveBeenLastCalledWith('predictions');

    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('pulse');
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Pulse' }));
  });

  it('keeps one enabled radio in the tab order when the selected lens is unavailable', () => {
    const options = BASE_OPTIONS.map(option => (option.id === 'spot' ? { ...option, disabled: true } : option));
    const onChange = jest.fn();
    const { rerender } = render(
      <MarketsLensRail options={options} value="spot" onChange={onChange} ariaLabel="Markets views" />
    );

    expect(screen.getByRole('radio', { name: 'Spot' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'Pulse' })).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('radio', { name: 'Pulse' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('radio', { name: 'Perps' })).toHaveAttribute('tabindex', '-1');

    rerender(
      <MarketsLensRail
        options={options.slice(0, 3)}
        value="predictions"
        onChange={onChange}
        ariaLabel="Markets views"
      />
    );
    expect(screen.getByRole('radio', { name: 'Pulse' })).toHaveAttribute('tabindex', '0');

    const disabledOptions = BASE_OPTIONS.map(option => ({ ...option, disabled: true }));
    rerender(<MarketsLensRail options={disabledOptions} value="spot" onChange={onChange} ariaLabel="Markets views" />);
    expect(screen.getAllByRole('radio').map(radio => radio.tabIndex)).toEqual([-1, -1, -1, -1]);
    expect(screen.getByRole('radio', { name: 'Spot' })).toHaveAttribute('aria-checked', 'true');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('renders search count badges and a named command icon in each lens', () => {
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
    expect(screen.getByTestId('markets-lens-pulse').querySelector('svg[name="markets"]')).toBeInTheDocument();
    expect(screen.getByTestId('markets-lens-spot').querySelector('svg[name="convert"]')).toBeInTheDocument();
    expect(screen.getByTestId('markets-lens-perps').querySelector('svg[name="perps"]')).toBeInTheDocument();
    expect(screen.getByTestId('markets-lens-predictions').querySelector('svg[name="predictions"]')).toBeInTheDocument();
  });

  it('keeps the lens switch spring running when the observer reports unchanged geometry', () => {
    const originalObserver = globalThis.ResizeObserver;
    let notifyResize: () => void = () => undefined;
    class TestResizeObserver implements ResizeObserver {
      private targets = new Set<Element>();

      constructor(callback: ResizeObserverCallback) {
        notifyResize = () =>
          callback(
            Array.from(this.targets, target => ({
              target,
              contentRect: target.getBoundingClientRect(),
              borderBoxSize: [],
              contentBoxSize: [],
              devicePixelContentBoxSize: []
            })),
            this
          );
      }

      observe(target: Element) {
        this.targets.add(target);
      }

      unobserve(target: Element) {
        this.targets.delete(target);
      }

      disconnect() {
        this.targets.clear();
      }
    }
    Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: TestResizeObserver });
    const width = jest.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(80);
    const height = jest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(44);
    const bounds = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.getAttribute('data-testid') === 'markets-lens-spot') return new DOMRect(80, 0, 80, 44);
      return new DOMRect(0, 0, 80, 44);
    });

    try {
      const props = { options: BASE_OPTIONS, onChange: jest.fn(), ariaLabel: 'Markets views' };
      const { rerender } = render(<MarketsLensRail {...props} value="pulse" />);
      const bubble = screen.getByTestId('markets-lens-rail').querySelector('[data-pressed]');
      if (!bubble) throw new Error('Missing lens highlight');
      const cancel = jest.fn();
      const animate = jest.fn(() => ({ cancel }));
      Object.defineProperty(bubble, 'animate', { configurable: true, value: animate });
      rerender(<MarketsLensRail {...props} value="spot" />);
      expect(animate).toHaveBeenCalledTimes(1);

      act(() => notifyResize());
      expect(cancel).not.toHaveBeenCalled();

      // Sub-pixel center drift (0.75px, below the 1px slide scale threshold) must still re-center the slot.
      bounds.mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute('data-testid') === 'markets-lens-spot') return new DOMRect(80.75, 0, 80, 44);
        return new DOMRect(0, 0, 80, 44);
      });
      act(() => notifyResize());
      const slot = screen.getByTestId('markets-lens-rail').querySelector('[aria-hidden="true"]') as HTMLElement;
      expect(parseFloat(slot.style.left)).toBeCloseTo(80.75, 2);
      expect(cancel).toHaveBeenCalled();
    } finally {
      width.mockRestore();
      height.mockRestore();
      bounds.mockRestore();
      Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: originalObserver });
    }
  });

  it.each([
    ['pulse', 'text-ink'],
    ['spot', 'text-accent-tint-ink'],
    ['perps', 'text-accent-perps-ink'],
    ['predictions', 'text-accent-predictions-ink']
  ] as const)('uses the configured active ink for %s', (value, ink) => {
    render(<MarketsLensRail options={BASE_OPTIONS} value={value} onChange={jest.fn()} ariaLabel="Markets views" />);

    expect(screen.getByTestId(`markets-lens-${value}`)).toHaveClass(ink);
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

  it('activates via Space/Enter, skips disabled options during keyboard nav, and handles pointer press on active lens', () => {
    const onChange = jest.fn();
    const options: readonly MarketLensOption[] = [
      { id: 'pulse', label: 'Pulse', icon: IconName.Markets },
      { id: 'spot', label: 'Spot', icon: IconName.Convert, disabled: true },
      { id: 'perps', label: 'Perps', icon: IconName.Perps },
      { id: 'predictions', label: 'Predict', icon: IconName.Predictions }
    ];

    render(<MarketsLensRail options={options} value="pulse" onChange={onChange} ariaLabel="Markets views" />);

    const pulseBtn = screen.getByTestId('markets-lens-pulse');
    const spotBtn = screen.getByTestId('markets-lens-spot');
    const perpsBtn = screen.getByTestId('markets-lens-perps');
    expect(spotBtn).toBeDisabled();

    for (const key of ['Enter', ' ']) {
      expect(fireEvent.keyDown(perpsBtn, { key })).toBe(true);
      expect(onChange).not.toHaveBeenCalled();
      fireEvent.click(perpsBtn);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledWith('perps');
      onChange.mockClear();
    }

    fireEvent.keyDown(spotBtn, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();

    const group = screen.getByRole('radiogroup', { name: 'Markets views' });
    pulseBtn.focus();
    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenCalledWith('perps');

    const prevDOMMatrix = (globalThis as Record<string, unknown>).DOMMatrixReadOnly;
    Object.defineProperty(globalThis, 'DOMMatrixReadOnly', {
      configurable: true,
      value: class FakeDOMMatrixReadOnly {
        a = 1;
        constructor(t?: string) {
          const m = t?.match(/matrix\(([^,]+),/);
          if (m?.[1]) this.a = Number(m[1]);
        }
      }
    });
    try {
      fireEvent.pointerDown(pulseBtn, { pointerType: 'mouse', button: 0, isPrimary: true });
      const bubble = screen.getByTestId('markets-lens-rail').querySelector('[data-pressed]') as HTMLElement;
      expect(bubble).toHaveAttribute('data-pressed', 'true');
      fireEvent.pointerUp(pulseBtn);
      expect(bubble).toHaveAttribute('data-pressed', 'false');
    } finally {
      if (prevDOMMatrix === undefined) {
        Reflect.deleteProperty(globalThis, 'DOMMatrixReadOnly');
      } else {
        Object.defineProperty(globalThis, 'DOMMatrixReadOnly', { configurable: true, value: prevDOMMatrix });
      }
    }
  });

  it('releases the pressed slot after a controlled lens changes with reduced motion', () => {
    mockReduceMotion = true;
    try {
      const onChange = jest.fn();
      const { rerender } = render(
        <MarketsLensRail options={BASE_OPTIONS} value="pulse" onChange={onChange} ariaLabel="Markets views" />
      );
      const pulse = screen.getByRole('radio', { name: 'Pulse' });
      const bubble = screen.getByTestId('markets-lens-rail').querySelector('[data-pressed]');
      fireEvent.pointerDown(pulse, { pointerType: 'mouse', button: 0, isPrimary: true });
      expect(bubble).toHaveAttribute('data-pressed', 'true');

      rerender(<MarketsLensRail options={BASE_OPTIONS} value="spot" onChange={onChange} ariaLabel="Markets views" />);
      fireEvent.pointerUp(pulse);
      expect(bubble).toHaveAttribute('data-pressed', 'false');
    } finally {
      mockReduceMotion = false;
    }
  });

  it('renders scroll fade masks when scrollable and centers out-of-view active tab via scrollTo', () => {
    const scrollWSpy = jest.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(600);
    const clientWSpy = jest.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(240);
    const boundsSpy = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.getAttribute('role') === 'radiogroup') {
        return new DOMRect(0, 0, 240, 44);
      }
      if (this.getAttribute('data-testid') === 'markets-lens-predictions') {
        return new DOMRect(420, 0, 90, 44);
      }
      return new DOMRect(0, 0, 90, 44);
    });
    const scrollToSpy = jest.fn();
    const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { value: scrollToSpy, configurable: true });

    try {
      const { container, unmount } = render(
        <MarketsLensRail options={BASE_OPTIONS} value="predictions" onChange={jest.fn()} ariaLabel="Markets views" />
      );
      expect(scrollToSpy).toHaveBeenCalledWith({ left: 278, behavior: 'smooth' });
      const scroller = screen.getByRole('radiogroup');
      const leftFade = () => container.querySelector('.bg-gradient-to-r');
      const rightFade = () => container.querySelector('.bg-gradient-to-l');
      expect(leftFade()).not.toBeInTheDocument();
      expect(rightFade()).toBeInTheDocument();

      scroller.scrollLeft = 40;
      fireEvent.scroll(scroller);
      expect(leftFade()).toBeInTheDocument();
      expect(rightFade()).toBeInTheDocument();

      scroller.scrollLeft = 360;
      fireEvent.scroll(scroller);
      expect(leftFade()).toBeInTheDocument();
      expect(rightFade()).not.toBeInTheDocument();
      unmount();
    } finally {
      scrollWSpy.mockRestore();
      clientWSpy.mockRestore();
      boundsSpy.mockRestore();
      if (originalScrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScrollTo);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
    }
  });
});
