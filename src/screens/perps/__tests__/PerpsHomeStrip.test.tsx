import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { HIDE_BALANCES_STORAGE_KEY } from 'lib/markets/hooks';
import { preloadStorage, putToStorage } from 'lib/miden/front/storage';
import { usePerpsStore } from 'lib/perps/store';
import type { PerpsBurnerAccountSnapshot } from 'lib/perps/types';
import { navigate } from 'lib/woozie';

import { PerpsHomeStrip } from '../PerpsHomeStrip';

jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isExtension: () => false }));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => `${key}:${JSON.stringify(vars ?? {})}` })
}));
jest.mock('lib/woozie', () => ({ navigate: jest.fn() }));

const SNAP: PerpsBurnerAccountSnapshot = {
  burnerIndex: 0,
  address: '0x1111111111111111111111111111111111111111',
  userRole: 'user',
  activated: true,
  accountValueUsd: '540.25',
  withdrawableUsd: '300.00',
  spotUsdcUsd: '0',
  clearinghouse: {
    marginSummary: { accountValue: '540.25', totalNtlPos: '1000', totalRawUsd: '500', totalMarginUsed: '240.25' },
    crossMarginSummary: { accountValue: '540.25', totalNtlPos: '1000', totalRawUsd: '500', totalMarginUsed: '240.25' },
    crossMaintenanceMarginUsed: '25',
    withdrawable: '300',
    assetPositions: [
      {
        type: 'oneWay',
        position: {
          coin: 'BTC',
          szi: '0.01',
          leverage: { type: 'cross', value: 10 },
          entryPx: '95000',
          positionValue: '980',
          unrealizedPnl: '30.5',
          returnOnEquity: '0.3',
          liquidationPx: '70000',
          marginUsed: '98',
          maxLeverage: 40
        }
      }
    ],
    time: 1_700_000_000_000
  },
  openOrders: [],
  updatedAt: 1_700_000_000_000
};

describe('PerpsHomeStrip', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    await putToStorage(HIDE_BALANCES_STORAGE_KEY, false);
    await preloadStorage([HIDE_BALANCES_STORAGE_KEY]);
    usePerpsStore.setState({ loaded: false, hasAnyExposure: false, totalExposureUsd: 0, burnerSnapshots: {} });
  });

  it('renders nothing before store has loaded so $0.00 never flashes', () => {
    const { container } = render(<PerpsHomeStrip />);
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when loaded with $0 exposure', () => {
    usePerpsStore.setState({ loaded: true, hasAnyExposure: false, totalExposureUsd: 0, burnerSnapshots: {} });
    const { container } = render(<PerpsHomeStrip />);
    expect(container.firstChild).toBeNull();
  });

  it('renders total equity, unrealized PnL, and position count when exposed and navigates to /perps', () => {
    usePerpsStore.setState({
      loaded: true,
      hasAnyExposure: true,
      totalExposureUsd: 540.25,
      burnerSnapshots: { 0: SNAP }
    });

    render(<PerpsHomeStrip reveal />);
    const btn = screen.getByTestId('perps-home-strip');
    expect(btn).toHaveTextContent('$540.25');
    expect(btn).toHaveTextContent('+$30.50');
    expect(btn).toHaveTextContent('perpsPositionsCount:{"count":1}');

    fireEvent.click(btn);
    expect(navigate).toHaveBeenCalledWith('/perps');
  });

  it('groups signed PnL while visible and removes amounts and sign styling while hidden', async () => {
    const clearinghouse = SNAP.clearinghouse!;
    const row = clearinghouse.assetPositions[0]!;
    usePerpsStore.setState({
      loaded: true,
      hasAnyExposure: true,
      totalExposureUsd: 1540.25,
      burnerSnapshots: {
        0: {
          ...SNAP,
          clearinghouse: {
            ...clearinghouse,
            assetPositions: [{ ...row, position: { ...row.position, unrealizedPnl: '1030.5' } }]
          }
        }
      }
    });

    render(<PerpsHomeStrip />);
    const strip = screen.getByTestId('perps-home-strip');
    expect(strip).toHaveTextContent('$1,540.25');
    expect(strip).toHaveTextContent('+$1,030.50');

    await act(() => putToStorage(HIDE_BALANCES_STORAGE_KEY, true));

    expect(strip).not.toHaveTextContent('$1,540.25');
    expect(strip).not.toHaveTextContent('+$1,030.50');
    expect(strip.querySelector('[title], .text-positive-tint-ink, .text-negative-tint-ink')).toBeNull();
  });

  it.each([
    ['0', '+$0.00'],
    ['0.001', '+$0.00'],
    ['-0.001', '-$0.00']
  ])('preserves two decimals for small displayed PnL %s', (pnl, expected) => {
    const clearinghouse = SNAP.clearinghouse!;
    const row = clearinghouse.assetPositions[0]!;
    usePerpsStore.setState({
      loaded: true,
      hasAnyExposure: true,
      burnerSnapshots: {
        0: {
          ...SNAP,
          clearinghouse: {
            ...clearinghouse,
            assetPositions: [{ ...row, position: { ...row.position, unrealizedPnl: pnl } }]
          }
        }
      }
    });

    render(<PerpsHomeStrip />);
    expect(screen.getByTestId('perps-home-strip')).toHaveTextContent(expected);
  });
});
