import React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { usePerpsStore } from 'lib/perps/store';
import { goBack, HistoryAction, navigate } from 'lib/woozie';

import { PerpsHistory } from '../PerpsHistory';

jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isExtension: () => false }));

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

const TRANSFER = {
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
};
const mockFetchTransfers = jest.fn();

jest.mock('lib/miden/repo', () => ({
  perpsTransfers: {
    where: () => ({
      equals: () => ({
        reverse: () => ({
          sortBy: mockFetchTransfers
        })
      })
    })
  }
}));

const FILL = {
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
};
const FUNDING = {
  time: 1_700_000_000_000,
  hash: '0xf1',
  delta: { type: 'funding', coin: 'ETH', usdc: '-0.12', szi: '0.5', fundingRate: '0.0001' }
};
const mockFetchFills = jest.fn();
const mockFetchFunding = jest.fn();
let mockAccountPublicKey: string | undefined;

jest.mock('../usePerpsRuntime', () => ({
  usePerpsRuntime: () => ({
    closeOnly: false,
    snapshot: { network: 'mainnet', status: 'ready', config: null, derived: null, lastFetch: null },
    perpsConfig: null,
    accountPublicKey: mockAccountPublicKey,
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
    mockAccountPublicKey = 'mid1acct';
    mockFetchTransfers.mockResolvedValue([TRANSFER]);
    mockFetchFills.mockResolvedValue([FILL]);
    mockFetchFunding.mockResolvedValue([FUNDING]);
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

  it('shows short fills and trigger orders, a funding credit, and distinct withdrawal statuses', async () => {
    mockFetchFills.mockResolvedValue([{ ...FILL, side: 'A' }]);
    mockFetchFunding.mockResolvedValue([{ ...FUNDING, delta: { ...FUNDING.delta, usdc: '0.12' } }]);
    mockFetchTransfers.mockResolvedValue([
      { ...TRANSFER, id: 'failed', direction: 'withdraw', status: 'failed' },
      { ...TRANSFER, id: 'refunded', direction: 'withdraw', status: 'refunded' },
      { ...TRANSFER, id: 'submitted', direction: 'withdraw', status: 'submitted' }
    ]);
    const snapshot = usePerpsStore.getState().burnerSnapshots[0]!;
    usePerpsStore.setState({
      activeBurnerIndex: 99,
      burnerSnapshots: {
        0: { ...snapshot, openOrders: [{ ...snapshot.openOrders[0]!, side: 'A', triggerPx: '205' }] }
      }
    });

    render(<PerpsHistory />);

    expect(await screen.findByText('perpsShort')).toBeInTheDocument();
    expect(mockFetchFills).toHaveBeenCalledWith(
      snapshot.address,
      expect.any(Number),
      undefined,
      expect.any(AbortSignal)
    );

    fireEvent.click(screen.getByText('perpsHistoryTabFunding'));
    expect(await screen.findByText('+$0.12')).toBeInTheDocument();

    fireEvent.click(screen.getByText('perpsHistoryTabOrders'));
    expect(screen.getByText('perpsShort')).toBeInTheDocument();
    expect(screen.getByText('1 · $205.00')).toBeInTheDocument();

    fireEvent.click(screen.getByText('perpsHistoryTabTransfers'));
    expect(await screen.findByText('failed')).toBeInTheDocument();
    expect(screen.getByText('cancelled')).toBeInTheDocument();
    expect(screen.getByText('pending')).toBeInTheDocument();
    expect(screen.getAllByText('perpsWithdraw')).toHaveLength(3);
  });

  it('shows empty history without requesting account or burner data when neither is available', () => {
    mockAccountPublicKey = undefined;
    usePerpsStore.setState({ burners: [], burnerSnapshots: {} });

    render(<PerpsHistory />);

    expect(screen.getByText('perpsHistoryEmpty')).toBeInTheDocument();
    for (const tab of ['Funding', 'Orders', 'Transfers']) {
      fireEvent.click(screen.getByText(`perpsHistoryTab${tab}`));
      expect(screen.getByText('perpsHistoryEmpty')).toBeInTheDocument();
    }
    expect(mockFetchFills).not.toHaveBeenCalled();
    expect(mockFetchFunding).not.toHaveBeenCalled();
    expect(mockFetchTransfers).not.toHaveBeenCalled();
  });

  it('keeps successful fills visible when the funding request fails', async () => {
    mockFetchFunding.mockRejectedValue(new Error('Funding history unavailable'));

    render(<PerpsHistory />);

    expect(await screen.findByText('BTC')).toBeInTheDocument();
    fireEvent.click(screen.getByText('perpsHistoryTabFunding'));
    expect(screen.getByText('perpsHistoryEmpty')).toBeInTheDocument();
  });

  it('floors transfer amountUsd down with an exact title tooltip on Transfers tab', async () => {
    mockFetchTransfers.mockResolvedValue([{ ...TRANSFER, amountUsd: '4.646032' }]);

    render(<PerpsHistory />);
    fireEvent.click(screen.getByText('perpsHistoryTabTransfers'));

    const transferAmount = await screen.findByText('$4.64');
    expect(transferAmount).toHaveAttribute('title', '$4.646032');
    expect(screen.queryByText('$4.65')).not.toBeInTheDocument();
  });
});
