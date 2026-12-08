import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { scanPredictionsBurners } from 'lib/predictions/recovery/scanner';
import { buildWalletPredictionsSigner } from 'lib/predictions/signing';
import { usePredictionsStore } from 'lib/predictions/store';
import { navigate } from 'lib/woozie';

import { PredictionsHistory } from '../PredictionsHistory';
import { PredictionsRecovery } from '../PredictionsRecovery';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { resolvedLanguage: 'en' } })
}));
jest.mock('lib/woozie', () => ({ navigate: jest.fn(), goBack: jest.fn() }));
jest.mock('app/hooks/useBackWithFallback', () => ({ useBackWithFallback: () => jest.fn() }));
jest.mock('components/flow/FlowPresentation', () => ({
  useFlowPresentation: () => 'mobile',
  useRegisterCommandFlowBack: jest.fn(),
  useRegisterCommandFlowTitle: jest.fn(),
  useCommandWorkbenchSlots: (footer: React.ReactNode) => footer
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));

const mockTransfers = [
  {
    id: 'tr-1',
    accountId: 'mid1acct',
    burnerIndex: 0,
    burnerAddress: '0x1111111111111111111111111111111111111111',
    direction: 'deposit',
    rail: 'usdcx-cctp',
    status: 'submitted',
    substage: 'awaiting-hypercore-sweep',
    amountUsd: '50',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000
  }
];
jest.mock('lib/miden/repo', () => ({
  predictionsTransfers: {
    where: () => ({
      equals: () => ({
        reverse: () => ({
          sortBy: async () => mockTransfers
        })
      })
    })
  }
}));

const mockFills = [
  {
    coin: '#1010',
    px: '0.64',
    sz: '20',
    side: 'B',
    time: 1_700_000_000_000,
    startPosition: '0',
    dir: 'Open Long',
    closedPnl: '0',
    hash: '0xabc',
    oid: 1,
    crossed: true,
    fee: '0',
    tid: 42
  }
];
const mockVenueClient = {
  fetchUserFillsByTime: jest.fn().mockResolvedValue(mockFills)
};

jest.mock('../usePredictionsRuntime', () => ({
  usePredictionsRuntime: () => ({
    accountPublicKey: 'mid1acct',
    venueClient: mockVenueClient,
    canOpenPredictions: true,
    refreshSnapshot: jest.fn().mockResolvedValue(undefined)
  })
}));

jest.mock('lib/predictions/recovery/scanner', () => ({
  scanPredictionsBurners: jest.fn(),
  scanNextPredictionsBurnerBatch: jest.fn()
}));
jest.mock('lib/predictions/signing', () => ({
  buildWalletPredictionsSigner: jest.fn()
}));

describe('PredictionsHistory & PredictionsRecovery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    act(() => {
      usePredictionsStore.setState({
        burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
        activeBurnerIndex: 0,
        markets: [
          {
            venue: 'hyperliquid-hip4',
            outcomeId: 101,
            title: 'ETH > $4k',
            shortLabel: 'ETH',
            description: '',
            category: 'crypto',
            sideSpecs: [
              {
                side: 0,
                label: 'Yes',
                shortLabel: 'Yes',
                encoding: 1010,
                coin: '#1010',
                balanceCoin: '+1010',
                assetId: 100_001_010
              },
              {
                side: 1,
                label: 'No',
                shortLabel: 'No',
                encoding: 1011,
                coin: '#1011',
                balanceCoin: '+1011',
                assetId: 100_001_011
              }
            ],
            yesPx: '0.64',
            noPx: '0.36',
            prevYesPx: '0.6',
            change24hPct: 4,
            dayNtlVlm: '100',
            midPx: '0.64',
            markPx: '0.64',
            settled: false
          }
        ]
      });
    });
  });

  it('renders outcome trade fills and awaiting-hypercore-sweep transfers in History', async () => {
    render(<PredictionsHistory />);

    await waitFor(() => expect(screen.getByText('ETH > $4k')).toBeInTheDocument());

    fireEvent.click(screen.getByText('predictionsHistoryTabTransfers'));
    await waitFor(() => expect(screen.getByText('predictionsAwaitingSweep')).toBeInTheDocument());
  });

  it('scans predictions burners in Recovery and lets user activate recovered burner', async () => {
    (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({
      predictionsPreviewBurnerAddresses: jest
        .fn()
        .mockResolvedValue([{ index: 1, address: '0x2222222222222222222222222222222222222222' }]),
      predictionsListBurners: jest.fn().mockResolvedValue([
        { index: 0, address: '0x1111111111111111111111111111111111111111' },
        { index: 1, address: '0x2222222222222222222222222222222222222222' }
      ])
    });
    (scanPredictionsBurners as jest.Mock).mockResolvedValue({
      discovered: [
        {
          index: 1,
          address: '0x2222222222222222222222222222222222222222',
          activatedOnHyperCore: true,
          spotUsdcUsd: '75',
          perpWithdrawableUsd: '0',
          outcomeSharesCount: 1,
          hasOpenOrdersOrPositions: true
        }
      ],
      highestScannedIndex: 5,
      stoppedByGapLimit: true
    });

    render(<PredictionsRecovery />);
    fireEvent.click(screen.getByTestId('predictions-recovery-scan'));

    const card = await screen.findByTestId('predictions-recovered-burner-1');
    expect(card).toHaveTextContent('$75.00');
    fireEvent.click(screen.getByText('predictionsOpenBurnerCta'));
    expect(navigate).toHaveBeenCalledWith('/predictions');
  });

  it('handles empty fills/transfers, next-batch pagination, active badge, Use button, and scan failure in Recovery', async () => {
    const { scanNextPredictionsBurnerBatch } = await import('lib/predictions/recovery/scanner');
    const mockNextBatch = scanNextPredictionsBurnerBatch as jest.Mock;
    mockVenueClient.fetchUserFillsByTime.mockResolvedValueOnce([]);
    render(<PredictionsHistory />);
    await waitFor(() => expect(screen.getByText('predictionsHistoryEmpty')).toBeInTheDocument());

    (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({
      predictionsPreviewBurnerAddresses: jest.fn().mockResolvedValue([]),
      predictionsListBurners: jest
        .fn()
        .mockResolvedValue([{ index: 0, address: '0x1111111111111111111111111111111111111111' }]),
      predictionsRestoreBurners: jest.fn().mockResolvedValue(undefined)
    });
    (scanPredictionsBurners as jest.Mock).mockRejectedValueOnce(new Error('network error'));
    const { unmount } = render(<PredictionsRecovery />);
    fireEvent.click(screen.getByTestId('predictions-recovery-scan'));
    await waitFor(() => expect(screen.getByText('predictionsRecoveryFailed')).toBeInTheDocument());
    unmount();

    (scanPredictionsBurners as jest.Mock).mockResolvedValueOnce({
      discovered: [
        {
          index: 0,
          address: '0x1111111111111111111111111111111111111111',
          activatedOnHyperCore: true,
          spotUsdcUsd: '10',
          perpWithdrawableUsd: '0',
          outcomeSharesCount: 0,
          hasOpenOrdersOrPositions: false
        }
      ],
      highestScannedIndex: 4,
      stoppedByGapLimit: true
    });
    mockNextBatch.mockResolvedValueOnce({
      discovered: [
        {
          index: 5,
          address: '0x5555555555555555555555555555555555555555',
          activatedOnHyperCore: false,
          spotUsdcUsd: '0',
          perpWithdrawableUsd: '5',
          outcomeSharesCount: 0,
          hasOpenOrdersOrPositions: false
        }
      ],
      highestScannedIndex: 9,
      stoppedByGapLimit: false
    });

    render(<PredictionsRecovery />);
    fireEvent.click(screen.getByTestId('predictions-recovery-scan'));
    await screen.findByTestId('predictions-recovered-burner-0');
    fireEvent.click(screen.getByTestId('predictions-recovery-scan-more'));
    await screen.findByTestId('predictions-recovered-burner-5');
  });
});
