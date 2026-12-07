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
});
