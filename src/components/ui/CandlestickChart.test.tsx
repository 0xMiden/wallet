import React from 'react';

import { render, screen, waitFor } from '@testing-library/react';

import type { CandleBar } from 'lib/perps/types';

import { CandlestickChart } from './CandlestickChart';

const mockSetData = jest.fn();
const mockUpdate = jest.fn();
const mockCreatePriceLine = jest.fn((options: { title: string }) => ({ id: 'line', title: options.title }));
const mockRemovePriceLine = jest.fn();
const mockRemove = jest.fn();
const mockApplyOptions = jest.fn();
const mockFitContent = jest.fn();
const mockSeriesApplyOptions = jest.fn();
const mockAddSeries = jest.fn(() => ({
  setData: mockSetData,
  update: mockUpdate,
  applyOptions: mockSeriesApplyOptions,
  createPriceLine: mockCreatePriceLine,
  removePriceLine: mockRemovePriceLine
}));
const mockCreateChart = jest.fn(() => ({
  addSeries: mockAddSeries,
  applyOptions: mockApplyOptions,
  timeScale: () => ({ fitContent: mockFitContent }),
  remove: mockRemove
}));

let mockImportError: Error | null = null;

jest.mock(
  'lightweight-charts',
  () => {
    const mod = {
      CandlestickSeries: 'CandlestickSeriesMarker',
      createChart: mockCreateChart
    };
    Object.defineProperty(mod, '__esModule', {
      configurable: true,
      get() {
        if (mockImportError) throw mockImportError;
        return false;
      }
    });
    return mod;
  },
  { virtual: true }
);

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

const SAMPLE_CANDLES: CandleBar[] = [
  {
    t: 1_700_000_000_000,
    T: 1_700_000_060_000,
    s: 'BTC',
    i: '15m',
    o: '95000',
    h: '95500',
    l: '94800',
    c: '95200',
    v: '120',
    n: 50
  },
  {
    t: 1_700_000_060_000,
    T: 1_700_000_120_000,
    s: 'BTC',
    i: '15m',
    o: '95200',
    h: '95800',
    l: '95100',
    c: '95700',
    v: '180',
    n: 75
  }
];

describe('CandlestickChart', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockImportError = null;
  });

  it('renders emptyLabel when candles list is empty without loading lightweight-charts', () => {
    render(<CandlestickChart candles={[]} emptyLabel="No chart data" loadingLabel="Loading chart" />);

    expect(screen.getByText('No chart data')).toBeInTheDocument();
    expect(mockCreateChart).not.toHaveBeenCalled();
  });

  it('dynamically imports lightweight-charts, populates sorted candles, adds price lines, and cleans up on unmount', async () => {
    const { unmount } = render(
      <CandlestickChart
        candles={SAMPLE_CANDLES}
        entryPx={95100}
        liquidationPx={88000}
        entryLabel="Entry"
        liquidationLabel="Liq"
        emptyLabel="No chart data"
        loadingLabel="Loading chart"
      />
    );

    await waitFor(() => expect(mockCreateChart).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockSetData).toHaveBeenCalled());

    expect(mockAddSeries).toHaveBeenCalledWith('CandlestickSeriesMarker', expect.any(Object));
    expect(mockSetData).toHaveBeenCalledWith([
      { time: 1_700_000_000, open: 95000, high: 95500, low: 94800, close: 95200 },
      { time: 1_700_000_060, open: 95200, high: 95800, low: 95100, close: 95700 }
    ]);
    expect(mockCreatePriceLine).toHaveBeenCalledTimes(2);
    expect(mockFitContent).toHaveBeenCalled();

    unmount();
    expect(mockRemove).toHaveBeenCalledTimes(1);
  });

  it('updates the live candle and rollover without replacing the chart or fitting the viewport again', async () => {
    const chart = (candles: CandleBar[], seriesKey = 'BTC:15m') => (
      <CandlestickChart
        candles={candles}
        seriesKey={seriesKey}
        entryPx={95100}
        emptyLabel="No chart data"
        loadingLabel="Loading chart"
      />
    );
    const { rerender } = render(chart(SAMPLE_CANDLES));
    await waitFor(() => expect(mockSetData).toHaveBeenCalledTimes(1));

    const last = { ...SAMPLE_CANDLES[1]!, h: '95900', c: '95900' };
    rerender(chart([SAMPLE_CANDLES[0]!, last]));
    expect(mockUpdate).toHaveBeenNthCalledWith(1, {
      time: 1_700_000_060,
      open: 95200,
      high: 95900,
      low: 95100,
      close: 95900
    });

    const next = { ...last, t: last.T, T: last.T + 60_000, o: last.c };
    rerender(chart([SAMPLE_CANDLES[0]!, last, next]));
    expect(mockUpdate).toHaveBeenNthCalledWith(2, {
      time: 1_700_000_120,
      open: 95900,
      high: 95900,
      low: 95100,
      close: 95900
    });
    expect(mockSetData).toHaveBeenCalledTimes(1);
    expect(mockFitContent).toHaveBeenCalledTimes(1);
    expect(mockCreatePriceLine).toHaveBeenCalledTimes(1);
    expect(mockCreateChart).toHaveBeenCalledTimes(1);
    expect(mockRemove).not.toHaveBeenCalled();

    const corrected = { ...SAMPLE_CANDLES[0]!, l: '94000' };
    rerender(chart([corrected, last, next]));
    expect(mockSetData).toHaveBeenCalledTimes(2);
    expect(mockFitContent).toHaveBeenCalledTimes(1);

    rerender(chart(SAMPLE_CANDLES, 'BTC:1h'));
    expect(mockSetData).toHaveBeenCalledTimes(3);
    expect(mockFitContent).toHaveBeenCalledTimes(2);
    expect(mockCreateChart).toHaveBeenCalledTimes(1);
  });

  it('renders emptyLabel fallback without unhandled rejection when lightweight-charts chunk import fails', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    mockImportError = new Error('ChunkLoadError: loading lightweight-charts failed');
    try {
      const { rerender } = render(
        <CandlestickChart candles={SAMPLE_CANDLES} emptyLabel="No chart data" loadingLabel="Loading chart" />
      );

      await waitFor(() => expect(screen.getByText('No chart data')).toBeInTheDocument());
      expect(screen.queryByText('Loading chart')).not.toBeInTheDocument();
      expect(unhandled).toHaveLength(0);

      // Recovery on prop transition clears loadFailed and retries import
      mockImportError = null;
      rerender(<CandlestickChart candles={[]} emptyLabel="No chart data" loadingLabel="Loading chart" />);
      rerender(<CandlestickChart candles={SAMPLE_CANDLES} emptyLabel="No chart data" loadingLabel="Loading chart" />);
      await waitFor(() => expect(mockCreateChart).toHaveBeenCalledTimes(1));
    } finally {
      mockImportError = null;
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('renders emptyMessage when fewer than 2 candles exist and applies priceFormat + live theme updates', async () => {
    render(
      <CandlestickChart
        candles={[SAMPLE_CANDLES[0]!]}
        emptyLabel="No chart data"
        emptyMessage="Need at least 2 intervals"
        loadingLabel="Loading chart"
      />
    );
    expect(screen.getByText('Need at least 2 intervals')).toBeInTheDocument();
    expect(mockCreateChart).not.toHaveBeenCalled();

    const priceFormat = { type: 'price' as const, precision: 2, minMove: 0.01 };
    const { rerender } = render(
      <CandlestickChart
        candles={SAMPLE_CANDLES}
        priceFormat={priceFormat}
        emptyLabel="No chart data"
        loadingLabel="Loading chart"
      />
    );
    await waitFor(() => expect(mockCreateChart).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockSeriesApplyOptions).toHaveBeenCalledWith({ priceFormat }));

    document.documentElement.classList.add('dark');
    await waitFor(() => expect(mockApplyOptions).toHaveBeenCalled());
    document.documentElement.classList.remove('dark');
    rerender(
      <CandlestickChart
        candles={SAMPLE_CANDLES}
        priceFormat={{ type: 'custom', minMove: 0.01, formatter: (p: number) => `${Math.round(p * 100)}c` }}
        emptyLabel="No chart data"
        loadingLabel="Loading chart"
      />
    );
  });

  it('updates alert lines alongside entry and liquidation lines without resetting the viewport', async () => {
    const activeLines = () => {
      const removed = new Set(mockRemovePriceLine.mock.calls.map(([line]) => line));
      return mockCreatePriceLine.mock.results.map(call => call.value).filter(line => !removed.has(line));
    };
    const { rerender } = render(
      <CandlestickChart
        candles={SAMPLE_CANDLES}
        entryPx={95100}
        liquidationPx={88000}
        entryLabel="Entry"
        liquidationLabel="Liq"
        alertLines={[{ id: 'a1', price: 96000, label: 'Alert $96k' }]}
        emptyLabel="No chart data"
        loadingLabel="Loading chart"
      />
    );

    await waitFor(() =>
      expect(mockCreatePriceLine).toHaveBeenCalledWith(
        expect.objectContaining({
          price: 96000,
          lineStyle: 2,
          title: 'Alert $96k'
        })
      )
    );
    expect(activeLines().map(line => line.title)).toEqual(['Entry', 'Liq', 'Alert $96k']);
    const alertLine = activeLines().find(line => line.title === 'Alert $96k');
    expect(alertLine).toBeDefined();
    expect(mockSetData).toHaveBeenCalledTimes(1);
    expect(mockFitContent).toHaveBeenCalledTimes(1);

    rerender(
      <CandlestickChart
        candles={SAMPLE_CANDLES}
        entryPx={95100}
        liquidationPx={88000}
        entryLabel="Entry"
        liquidationLabel="Liq"
        alertLines={[]}
        emptyLabel="No chart data"
        loadingLabel="Loading chart"
      />
    );
    await waitFor(() => expect(activeLines().map(line => line.title)).toEqual(['Entry', 'Liq']));
    expect(mockRemovePriceLine.mock.calls.some(([line]) => line === alertLine)).toBe(true);
    expect(mockSetData).toHaveBeenCalledTimes(1);
    expect(mockFitContent).toHaveBeenCalledTimes(1);
  });
});
