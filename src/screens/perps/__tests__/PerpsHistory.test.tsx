import React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { usePerpsStore } from 'lib/perps/store';
import { goBack, HistoryAction, navigate } from 'lib/woozie';

import { PerpsHistory } from '../PerpsHistory';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
jest.mock('lib/woozie', () => ({
  ...jest.requireActual<typeof import('lib/woozie')>('lib/woozie'),
  createLocationState: () => ({ href: '/', historyPosition: 0 }),
  goBack: jest.fn(),
  navigate: jest.fn()
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));

const mockTransfers = [
  {
    id: 'tr-1',
    accountId: 'mid1acct',
    burnerIndex: 0,
    burnerAddress: '0x1111111111111111111111111111111111111111',
    direction: 'deposit' as const,
    rail: 'near-intents' as const,
    status: 'completed' as const,
    amountUsd: '100',
    feeUsd: '0.5',
    expectedNetUsd: '98.5',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000
  }
];

jest.mock('lib/miden/repo', () => ({
  perpsTransfers: {
    where: () => ({
      equals: () => ({
        reverse: () => ({
          sortBy: async () => mockTransfers
        })
      })
    })
  }
}));

const mockFetchFills = jest.fn().mockResolvedValue([
  {
    coin: 'BTC',
    px: '95000',
    sz: '0.01',
    side: 'B',
    time: 1_700_000_000_000,
    startPosition: '0',
    dir: 'Open Long',
    closedPnl: '0',
    hash: '0xh1',
    oid: 1,
    crossed: true,
    fee: '0.33',
    tid: 1
  }
]);
const mockFetchFunding = jest.fn().mockResolvedValue([
  {
    time: 1_700_000_000_000,
    hash: '0xf1',
    delta: { type: 'funding', coin: 'ETH', usdc: '-0.12', szi: '0.5', fundingRate: '0.0001' }
  }
]);

jest.mock('../usePerpsRuntime', () => ({
  usePerpsRuntime: () => ({
    closeOnly: false,
    snapshot: { network: 'mainnet', status: 'ready', config: null, derived: null, lastFetch: null },
    perpsConfig: null,
    accountPublicKey: 'mid1acct',
    infoClient: {
      fetchUserFillsByTime: mockFetchFills,
      fetchUserFunding: mockFetchFunding
    },
    exchangeClient: null,
    refreshSnapshot: jest.fn()
  })
}));

describe('PerpsHistory', () => {
  beforeAll(() => {
    Element.prototype.scrollIntoView = jest.fn();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    usePerpsStore.setState({
      activeBurnerIndex: 0,
      burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
      burnerSnapshots: {
        0: {
          burnerIndex: 0,
          address: '0x1111111111111111111111111111111111111111',
          userRole: 'user',
          activated: true,
          accountValueUsd: '100',
          withdrawableUsd: '100',
          spotUsdcUsd: '0',
          clearinghouse: null,
          openOrders: [
            { coin: 'SOL', side: 'B', limitPx: '180', sz: '1', oid: 55, timestamp: 1_700_000_000_000, origSz: '1' }
          ],
          updatedAt: 1
        }
      }
    });
  });

  it('switches across Fills, Funding, Orders, and Transfers tabs', async () => {
    render(<PerpsHistory />);

    await waitFor(() => {
      expect(screen.getByText('BTC')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('perpsHistoryTabFunding'));
    expect(await screen.findByText('ETH')).toBeInTheDocument();

    fireEvent.click(screen.getByText('perpsHistoryTabOrders'));
    expect(screen.getByText('SOL')).toBeInTheDocument();

    fireEvent.click(screen.getByText('perpsHistoryTabTransfers'));
    expect(await screen.findByText('$100.00')).toBeInTheDocument();
  });

  it('falls back to /markets/perps on cold-open back', () => {
    render(<PerpsHistory />);
    fireEvent.click(screen.getByTestId('page-back'));
    expect(navigate).toHaveBeenCalledWith('/markets/perps', HistoryAction.Replace);
    expect(goBack).not.toHaveBeenCalled();
  });
});
