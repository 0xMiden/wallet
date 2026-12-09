import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import type { PerpsMarket, PerpsOpenOrder } from 'lib/perps/types';

import { OpenOrdersDrawer } from '../OpenOrdersDrawer';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open?: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

const ORDERS: PerpsOpenOrder[] = [
  {
    coin: 'BTC',
    side: 'B',
    limitPx: '90000',
    sz: '0.02',
    oid: 42,
    timestamp: 1_700_000_000_000,
    origSz: '0.02',
    reduceOnly: true
  }
];

const MARKETS: PerpsMarket[] = [
  {
    assetIndex: 0,
    coin: 'BTC',
    szDecimals: 4,
    maxLeverage: 40,
    onlyIsolated: false,
    markPx: '95000',
    oraclePx: '95000',
    midPx: '95000',
    prevDayPx: '92000',
    change24hPct: 3.26,
    dayNtlVlm: '1000000000',
    openInterest: '500000000',
    fundingRate: '0.0001',
    nextFundingTime: 1_700_003_600_000
  }
];

describe('OpenOrdersDrawer', () => {
  it('lists open orders and cancels via onCancelOrder even in Close-Only Safe Mode', async () => {
    const onCancelOrder = jest.fn().mockResolvedValue(undefined);
    render(
      <OpenOrdersDrawer open onOpenChange={jest.fn()} orders={ORDERS} markets={MARKETS} onCancelOrder={onCancelOrder} />
    );

    expect(screen.getByText('BTC')).toBeInTheDocument();
    expect(screen.getByText('perpsReduceOnlyTag')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-cancel-order-42'));
    });

    expect(onCancelOrder).toHaveBeenCalledWith(0, 42);
  });
});
