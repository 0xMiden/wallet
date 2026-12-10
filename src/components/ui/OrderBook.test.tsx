import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { hapticSelection } from 'lib/mobile/haptics';
import type { L2BookSnapshot } from 'lib/perps/types';

import { OrderBook } from './OrderBook';

jest.mock('lib/mobile/haptics', () => ({ hapticSelection: jest.fn() }));

const BOOK: L2BookSnapshot = {
  coin: 'BTC',
  time: 1_700_000_000_000,
  levels: [
    [
      { px: '95100', sz: '1.2500', n: 3 },
      { px: '95050', sz: '2.5000', n: 5 }
    ],
    [
      { px: '95120', sz: '0.8000', n: 2 },
      { px: '95150', sz: '1.6000', n: 4 }
    ]
  ]
};

describe('OrderBook', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders emptyLabel when book snapshot is null or empty', () => {
    render(
      <OrderBook
        book={null}
        szDecimals={4}
        priceLabel="Price"
        sizeLabel="Size"
        spreadLabel="Spread"
        emptyLabel="Book unavailable"
      />
    );

    expect(screen.getByText('Book unavailable')).toBeInTheDocument();
  });

  it('renders bids, asks, spread, and invokes onSelectPrice on row tap', () => {
    const onSelectPrice = jest.fn();
    render(
      <OrderBook
        book={BOOK}
        szDecimals={4}
        priceLabel="Price"
        sizeLabel="Size (BTC)"
        spreadLabel="Spread"
        emptyLabel="Book unavailable"
        onSelectPrice={onSelectPrice}
      />
    );

    expect(screen.getByText('Price')).toBeInTheDocument();
    expect(screen.getByText('Size (BTC)')).toBeInTheDocument();
    expect(screen.getByText('95120')).toBeInTheDocument();
    expect(screen.getByText('95100')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /95120/ }));
    expect(hapticSelection).toHaveBeenCalledTimes(1);
    expect(onSelectPrice).toHaveBeenCalledWith('95120');
  });

  it('names price and size in read-only order book rows', () => {
    render(
      <OrderBook
        book={BOOK}
        szDecimals={4}
        priceLabel="Limit price"
        sizeLabel="Size (BTC)"
        spreadLabel="Spread"
        emptyLabel="Book unavailable"
      />
    );

    expect(screen.getByRole('group', { name: 'Limit price 95120, Size (BTC) 0.8' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /95120/ })).not.toBeInTheDocument();
  });

  it('rounds float-noise level sizes cleanly without 3.59999 artifacts', () => {
    const noisyBook: L2BookSnapshot = {
      coin: 'BTC',
      time: 1_700_000_000_000,
      levels: [[{ px: '94950', sz: '1.7999999999999998', n: 1 }], [{ px: '95050', sz: '3.5999999999999996', n: 2 }]]
    };

    render(
      <OrderBook
        book={noisyBook}
        szDecimals={5}
        priceLabel="Price"
        sizeLabel="Size"
        spreadLabel="Spread"
        emptyLabel="Empty"
      />
    );

    expect(screen.getByText('3.6')).toBeInTheDocument();
    expect(screen.getByText('1.8')).toBeInTheDocument();
    expect(screen.queryByText('3.59999')).not.toBeInTheDocument();
  });

  it('preserves full decimal precision for sub-cent bid-ask spreads instead of truncating to 0.00', () => {
    const tightBook: L2BookSnapshot = {
      coin: 'TOKEN',
      time: 1_700_000_000_000,
      levels: [[{ px: '0.15000', sz: '100', n: 1 }], [{ px: '0.15002', sz: '100', n: 1 }]]
    };

    render(
      <OrderBook
        book={tightBook}
        szDecimals={0}
        priceLabel="Price"
        sizeLabel="Size"
        spreadLabel="Spread"
        emptyLabel="Empty"
      />
    );

    expect(screen.getByText('0.00002 (0.013%)')).toBeInTheDocument();
    expect(screen.queryByText(/^0\.00 \(/)).not.toBeInTheDocument();
  });
});
