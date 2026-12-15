import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { usePerpsStore } from 'lib/perps/store';
import type { PerpsBurnerAccountSnapshot } from 'lib/perps/types';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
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
  beforeEach(() => {
    jest.clearAllMocks();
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

  it('groups signed PnL', () => {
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
  });

  afterEach(() => {
    delete window.sidebarWarmStrips;
  });

  it('keeps Perps visible from warm sidebar snapshot through load+hydrateBurners without flicker and clears once settled', () => {
    const prevWallet = useWalletStore.getState();
    act(() => {
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'acct-warm-perps' } as never
      });
      window.sidebarWarmStrips = {
        accountId: 'acct-warm-perps',
        networkName: 'testnet',
        strips: { perps: { totalExposureUsd: 4.65, positionCount: 0, totalUnrealizedPnl: 0 } }
      };
      usePerpsStore.setState({
        loaded: false,
        exposureChecking: true,
        hasAnyExposure: false,
        totalExposureUsd: 0,
        burnerSnapshots: {}
      });
    });

    try {
      const { rerender, unmount } = render(<PerpsHomeStrip reveal />);
      expect(screen.getByTestId('perps-home-strip')).toHaveTextContent('$4.65');

      // Intermediate state after hydrateBurners() before refreshPerpsBurnerSnapshots() resolves: must NOT hide.
      act(() => {
        usePerpsStore.setState({
          loaded: true,
          exposureChecking: true,
          hasAnyExposure: false,
          totalExposureUsd: 0,
          burnerSnapshots: {}
        });
      });
      rerender(<PerpsHomeStrip reveal />);
      expect(screen.getByTestId('perps-home-strip')).toHaveTextContent('$4.65');

      // Intermediate state with active transfers while loaded=false, or partial burner snapshots during checking:
      // must keep warm strip visible instead of dropping it prematurely.
      act(() => {
        usePerpsStore.setState({
          loaded: false,
          exposureChecking: true,
          hasActiveTransfers: true,
          hasAnyExposure: true,
          totalExposureUsd: 0,
          burnerSnapshots: {}
        });
      });
      rerender(<PerpsHomeStrip reveal />);
      expect(screen.getByTestId('perps-home-strip')).toHaveTextContent('$4.65');

      act(() => {
        usePerpsStore.setState({
          loaded: true,
          exposureChecking: true,
          burners: [{ index: 0, address: SNAP.address } as never, { index: 1, address: '0x22' } as never],
          hasAnyExposure: true,
          totalExposureUsd: 540.25,
          burnerSnapshots: { 0: SNAP }
        });
      });
      rerender(<PerpsHomeStrip reveal />);
      expect(screen.getByTestId('perps-home-strip')).toHaveTextContent('$4.65');

      // Live settle clears warm strip cleanly.
      act(() => {
        usePerpsStore.setState({
          loaded: true,
          exposureChecking: false,
          hasActiveTransfers: false,
          burners: [{ index: 0, address: SNAP.address } as never],
          hasAnyExposure: true,
          totalExposureUsd: 540.25,
          burnerSnapshots: { 0: SNAP }
        });
      });
      rerender(<PerpsHomeStrip reveal />);
      expect(screen.getByTestId('perps-home-strip')).toHaveTextContent('$540.25');
      expect(window.sidebarWarmStrips).toBeUndefined();

      // Re-seed warm snapshot and test scope mismatch clearing.
      act(() => {
        window.sidebarWarmStrips = {
          accountId: 'acct-warm-perps',
          networkName: 'testnet',
          strips: { perps: { totalExposureUsd: 4.65, positionCount: 0, totalUnrealizedPnl: 0 } }
        };
        usePerpsStore.setState({
          loaded: false,
          exposureChecking: true,
          hasAnyExposure: false,
          totalExposureUsd: 0,
          burnerSnapshots: {}
        });
        useWalletStore.setState({ currentAccount: { publicKey: 'acct-other' } as never });
      });
      rerender(<PerpsHomeStrip reveal />);
      expect(screen.queryByTestId('perps-home-strip')).not.toBeInTheDocument();
      expect(window.sidebarWarmStrips).toBeUndefined();
      unmount();
    } finally {
      act(() => {
        useWalletStore.setState({ status: prevWallet.status, currentAccount: prevWallet.currentAccount });
      });
    }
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

  it('floors total exposure USD down so $4.646032 displays as $4.64 rather than $4.65', () => {
    usePerpsStore.setState({
      loaded: true,
      hasAnyExposure: true,
      totalExposureUsd: 4.646032,
      burnerSnapshots: { 0: { ...SNAP, accountValueUsd: '4.646032', withdrawableUsd: '4.646032' } }
    });

    render(<PerpsHomeStrip />);
    const strip = screen.getByTestId('perps-home-strip');
    expect(strip).toHaveTextContent('$4.64');
    expect(strip).not.toHaveTextContent('$4.65');
  });
});
