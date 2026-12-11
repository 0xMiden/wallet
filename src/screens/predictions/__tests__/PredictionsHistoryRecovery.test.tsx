import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { scanPredictionsBurners } from 'lib/predictions/recovery/scanner';
import { buildWalletPredictionsSigner } from 'lib/predictions/signing';
import { usePredictionsStore } from 'lib/predictions/store';
import { HistoryAction, navigate } from 'lib/woozie';

import { seedPredictionsBalancePrivacy } from '../../../../test/fixtures/predictions-screen-storage';
import { PredictionsHistory } from '../PredictionsHistory';
import { PredictionsRecovery } from '../PredictionsRecovery';

jest.mock('webextension-polyfill', () =>
  jest.requireActual('../../../../test/fixtures/predictions-screen-storage').makePredictionsScreenBrowserMock()
);

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, vars?: Record<string, unknown>) => (vars?.count !== undefined ? `${k}:${String(vars.count)}` : k),
    i18n: { resolvedLanguage: 'fr' }
  })
}));
jest.mock('lib/woozie', () => ({
  ...jest.requireActual<typeof import('lib/woozie')>('lib/woozie'),
  createLocationState: () => ({ href: '/', historyPosition: 0 }),
  navigate: jest.fn(),
  goBack: jest.fn()
}));
jest.mock('components/flow/FlowPresentation', () => ({
  useFlowPresentation: () => 'mobile',
  useRegisterCommandFlowBack: jest.fn(),
  useRegisterCommandFlowTitle: jest.fn(),
  useCommandWorkbenchSlots: (footer: React.ReactNode) => footer
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));

const defaultTransfers = [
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
let mockTransferRows: Array<Record<string, unknown>> = defaultTransfers;
let mockTransfersShouldReject = false;
jest.mock('lib/miden/repo', () => ({
  predictionsTransfers: {
    where: () => ({
      equals: () => ({
        reverse: () => ({
          sortBy: async () => (mockTransfersShouldReject ? Promise.reject(new Error('db fail')) : mockTransferRows)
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
const mockRefreshSnapshot = jest.fn().mockResolvedValue(undefined);

let mockAccountPublicKey = 'mid1acct';
jest.mock('../usePredictionsRuntime', () => ({
  usePredictionsRuntime: () => ({
    accountPublicKey: mockAccountPublicKey,
    venueClient: mockVenueClient,
    canOpenPredictions: true,
    refreshSnapshot: mockRefreshSnapshot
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
  beforeEach(async () => {
    jest.clearAllMocks();
    await seedPredictionsBalancePrivacy();
    mockAccountPublicKey = 'mid1acct';
    mockTransferRows = defaultTransfers;
    mockTransfersShouldReject = false;
    mockVenueClient.fetchUserFillsByTime.mockResolvedValue(mockFills);
    act(() => {
      usePredictionsStore.setState({
        burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
        activeBurnerIndex: 0,
        hasRestoredBurners: false,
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

  it('renders outcome trade fills with localized date, clears stale transfers on account change/error, and shows awaiting-hypercore-sweep transfers in History', async () => {
    const dateSpy = jest.spyOn(Date.prototype, 'toLocaleDateString');
    try {
      const { rerender, unmount } = render(<PredictionsHistory />);

      await waitFor(() => expect(screen.getByText('ETH > $4k')).toBeInTheDocument());
      expect(dateSpy).toHaveBeenCalledWith('fr');

      fireEvent.click(screen.getByText('predictionsHistoryTabTransfers'));
      await waitFor(() => expect(screen.getByText('predictionsAwaitingSweep')).toBeInTheDocument());

      // Switching to empty account clears stale transfers immediately
      mockAccountPublicKey = '';
      rerender(<PredictionsHistory />);
      expect(screen.queryByText('predictionsAwaitingSweep')).not.toBeInTheDocument();
      expect(screen.getByText('predictionsHistoryEmpty')).toBeInTheDocument();

      // Reloads for acct, then clears stale transfers when new account transfer query rejects
      mockAccountPublicKey = 'mid1acct';
      rerender(<PredictionsHistory />);
      await waitFor(() => expect(screen.getByText('predictionsAwaitingSweep')).toBeInTheDocument());

      mockTransfersShouldReject = true;
      mockAccountPublicKey = 'mid1other';
      rerender(<PredictionsHistory />);
      await waitFor(() => expect(screen.queryByText('predictionsAwaitingSweep')).not.toBeInTheDocument());
      expect(screen.getByText('predictionsHistoryEmpty')).toBeInTheDocument();

      unmount();
    } finally {
      dateSpy.mockRestore();
    }
  });

  it('shows the current burner’s outcome sales and discards fills from the previous burner', async () => {
    const { burners } = usePredictionsStore.getState();
    act(() => {
      usePredictionsStore.setState({
        burners: [
          ...burners,
          { index: 1, address: '0x2222222222222222222222222222222222222222', alias: 'Alt', createdAt: 2 }
        ]
      });
    });
    let resolveOldFills!: (fills: typeof mockFills) => void;
    mockVenueClient.fetchUserFillsByTime
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveOldFills = resolve;
          })
      )
      .mockResolvedValueOnce([
        { ...mockFills[0]!, coin: '#1021', side: 'A', closedPnl: '2.5', tid: 43 },
        { ...mockFills[0]!, coin: 'BTC', side: 'B', tid: 44 }
      ]);

    render(<PredictionsHistory />);
    await waitFor(() => expect(mockVenueClient.fetchUserFillsByTime).toHaveBeenCalledTimes(1));
    act(() => usePredictionsStore.setState({ activeBurnerIndex: 1 }));
    await screen.findByText('#1021');
    expect(screen.getByText('predictionsSell predictionsNo')).toBeInTheDocument();
    expect(screen.getByText('+$2.50')).toBeInTheDocument();
    expect(screen.queryByText('BTC')).not.toBeInTheDocument();

    await act(async () => {
      resolveOldFills(mockFills);
    });
    expect(screen.queryByText('ETH > $4k')).not.toBeInTheDocument();
    expect(screen.getByText('#1021')).toBeInTheDocument();
  });

  it('distinguishes completed, failed and refunded funding in transfer history', async () => {
    const row = { ...defaultTransfers[0]!, substage: undefined };
    mockTransferRows = [
      { ...row, id: 'credited', amountUsd: '25', status: 'completed' },
      { ...row, id: 'failed', amountUsd: '30', status: 'failed', direction: 'withdraw', rail: 'near-intents' },
      { ...row, id: 'refunded', amountUsd: '35', status: 'refunded' }
    ];
    render(<PredictionsHistory />);

    fireEvent.click(screen.getByText('predictionsHistoryTabTransfers'));
    await screen.findByText('predictionsWithdraw $30.00');
    expect(screen.getByText('predictionsFundingRailNear')).toBeInTheDocument();
    expect(screen.getAllByText('predictionsFundingRailCctp')).toHaveLength(2);
    expect(screen.getByText('completed')).toBeInTheDocument();
    expect(screen.getByText('failed')).toBeInTheDocument();
    expect(screen.getByText('cancelled')).toBeInTheDocument();
  });

  it('scans predictions burners without racing onDiscovered persistence, disables Open while scanning, and lets user activate recovered burner', async () => {
    const mockRestoreBurners = jest.fn().mockResolvedValue(undefined);
    const mockListBurners = jest.fn().mockResolvedValue([
      { index: 0, address: '0x1111111111111111111111111111111111111111' },
      { index: 1, address: '0x2222222222222222222222222222222222222222' }
    ]);
    (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({
      predictionsPreviewBurnerAddresses: jest
        .fn()
        .mockResolvedValue([{ index: 1, address: '0x2222222222222222222222222222222222222222' }]),
      predictionsListBurners: mockListBurners,
      predictionsRestoreBurners: mockRestoreBurners
    });
    const detail1 = {
      index: 1,
      address: '0x2222222222222222222222222222222222222222',
      activatedOnHyperCore: true,
      spotUsdcUsd: '75',
      perpWithdrawableUsd: '0',
      outcomeSharesCount: 1,
      hasOpenOrdersOrPositions: true
    };
    let resolveScan!: (res: Record<string, unknown>) => void;
    (scanPredictionsBurners as jest.Mock).mockImplementationOnce(async opts => {
      await opts.deriveAddress(1);
      opts.onDiscovered(detail1);
      return new Promise(resolve => {
        resolveScan = resolve;
      });
    });

    render(<PredictionsRecovery />);
    fireEvent.click(screen.getByTestId('predictions-recovery-scan'));

    const card = await screen.findByTestId('predictions-recovered-burner-1');
    // onDiscovered must be UI-only (no unawaited restore/list calls while scan is in flight), and Open CTA disabled while scanning
    expect(mockRestoreBurners).not.toHaveBeenCalled();
    expect(screen.getByText('predictionsOpenBurnerCta').closest('button')).toBeDisabled();

    await act(async () => {
      resolveScan({
        discovered: [detail1],
        highestScannedIndex: 5,
        stoppedByGapLimit: true
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByText('predictionsOpenBurnerCta').closest('button')).toBeEnabled());
    expect(mockListBurners).toHaveBeenCalledTimes(1);
    expect(mockRefreshSnapshot).toHaveBeenCalledWith(1, expect.any(AbortSignal), { force: true });
    expect(card).toHaveTextContent('$75.00');
    expect(card).toHaveTextContent('available');
    expect(card).toHaveTextContent('predictionsSharesAvailableLabelOne');
    expect(card.textContent).not.toContain('Spot ');
    expect(card.textContent).not.toContain('Shares ');

    fireEvent.click(screen.getByText('predictionsOpenBurnerCta'));
    expect(usePredictionsStore.getState().activeBurnerIndex).toBe(1);
    expect(navigate).toHaveBeenCalledWith('/predictions');
  });

  it('hides recovered cash and shares while keeping the burner available', async () => {
    const detail = {
      index: 0,
      address: '0x1111111111111111111111111111111111111111' as const,
      activatedOnHyperCore: true,
      spotUsdcUsd: '75.987',
      perpWithdrawableUsd: '10',
      outcomeSharesCount: 7,
      hasOpenOrdersOrPositions: false
    };
    (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({
      predictionsListBurners: jest.fn().mockResolvedValue([{ index: 0, address: detail.address }]),
      predictionsRestoreBurners: jest.fn().mockResolvedValue(undefined)
    });
    jest.mocked(scanPredictionsBurners).mockResolvedValueOnce({
      discovered: [detail],
      highestScannedIndex: 5,
      stoppedByGapLimit: true
    });

    render(<PredictionsRecovery />);
    fireEvent.click(screen.getByTestId('predictions-recovery-scan'));
    const card = await screen.findByTestId('predictions-recovered-burner-0');
    const openBurner = screen.getByRole('button', { name: 'predictionsOpenBurnerCta' });
    await waitFor(() => expect(openBurner).toBeEnabled());
    expect(card).toHaveTextContent('$85.98');
    expect(card).toHaveTextContent('predictionsSharesAvailableLabel:7');
    expect(card.querySelector('[title="$85.987"]')).toBeInTheDocument();

    try {
      await act(() => seedPredictionsBalancePrivacy(true));
      expect(card).not.toHaveTextContent('$85.98');
      expect(card).not.toHaveTextContent('predictionsSharesAvailableLabel:7');
      expect(card.querySelector('[title="$85.987"]')).toBeNull();
      expect(card).toHaveTextContent('••••••');
      expect(openBurner).toBeEnabled();
    } finally {
      await act(() => seedPredictionsBalancePrivacy());
    }
  });

  it('handles empty fills/transfers, next-batch pagination with Perp balance & monotonic progress, active badge, Use button, and scan failure in Recovery', async () => {
    const { scanNextPredictionsBurnerBatch } = await import('lib/predictions/recovery/scanner');
    const mockNextBatch = scanNextPredictionsBurnerBatch as jest.Mock;
    mockVenueClient.fetchUserFillsByTime.mockResolvedValueOnce([]);
    mockTransferRows = [];
    const historyView = render(<PredictionsHistory />);
    await waitFor(() => expect(screen.getByText('predictionsHistoryEmpty')).toBeInTheDocument());
    fireEvent.click(screen.getByText('predictionsHistoryTabTransfers'));
    await waitFor(() => expect(screen.getByText('predictionsHistoryEmpty')).toBeInTheDocument());
    historyView.unmount();

    const mockPreview = jest
      .fn()
      .mockResolvedValue([{ index: 5, address: '0x5555555555555555555555555555555555555555' }]);
    (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({
      predictionsPreviewBurnerAddresses: mockPreview,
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
    const detail5 = {
      index: 5,
      address: '0x5555555555555555555555555555555555555555',
      activatedOnHyperCore: false,
      spotUsdcUsd: '0',
      perpWithdrawableUsd: '5',
      outcomeSharesCount: 0,
      hasOpenOrdersOrPositions: false
    };
    mockNextBatch.mockImplementationOnce(async opts => {
      await opts.deriveAddress(5);
      opts.onDiscovered(detail5);
      return {
        discovered: [detail5],
        highestScannedIndex: 9,
        stoppedByGapLimit: false
      };
    });

    const recoveryView = render(<PredictionsRecovery />);
    fireEvent.click(screen.getByTestId('predictions-recovery-scan'));
    const card0 = await screen.findByTestId('predictions-recovered-burner-0');
    expect(card0).toHaveTextContent('predictionsActiveAddressBadge');

    fireEvent.click(screen.getByTestId('predictions-recovery-scan-more'));
    const card5 = await screen.findByTestId('predictions-recovered-burner-5');
    expect(mockNextBatch).toHaveBeenCalledWith(expect.objectContaining({ startIndex: 5 }));
    expect(mockPreview).toHaveBeenCalledWith('mid1acct', 0, 20);
    expect(card5).toHaveTextContent('$5.00');
    expect(card5).toHaveTextContent('predictionsSharesAvailableLabel:0');
    expect(card5.textContent).not.toContain('Spot ');
    expect(card5.textContent).not.toContain('Shares ');

    // Re-running gap scan with smaller highestScannedIndex must not regress highestScanned
    (scanPredictionsBurners as jest.Mock).mockResolvedValueOnce({
      discovered: [],
      highestScannedIndex: 2,
      stoppedByGapLimit: true
    });
    fireEvent.click(screen.getByTestId('predictions-recovery-scan'));
    await waitFor(() => expect(scanPredictionsBurners).toHaveBeenCalledTimes(3));
    expect(screen.getByTestId('predictions-recovery-scan-more')).toBeInTheDocument();
    mockNextBatch.mockResolvedValueOnce({ discovered: [], highestScannedIndex: 12, stoppedByGapLimit: false });
    fireEvent.click(screen.getByTestId('predictions-recovery-scan-more'));
    await waitFor(() => expect(mockNextBatch).toHaveBeenLastCalledWith(expect.objectContaining({ startIndex: 10 })));
    recoveryView.unmount();
  });

  it('aborts active scan, clears scanning spinner, and rejects stale deriveAddress writes when account switches mid-scan', async () => {
    let resolvePreview1!: (rows: Array<{ index: number; address: string }>) => void;
    const mockPreview = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolvePreview1 = resolve;
          })
      )
      .mockResolvedValue([{ index: 1, address: '0x9999999999999999999999999999999999999999' }]);
    (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({
      predictionsPreviewBurnerAddresses: mockPreview,
      predictionsListBurners: jest.fn().mockResolvedValue([]),
      predictionsRestoreBurners: jest.fn().mockResolvedValue(undefined)
    });

    let staleDerivePromise!: Promise<string>;
    let firstSignal!: AbortSignal;
    let resolveScan1!: (res: Record<string, unknown>) => void;
    (scanPredictionsBurners as jest.Mock).mockImplementationOnce(opts => {
      firstSignal = opts.signal;
      staleDerivePromise = opts.deriveAddress(1);
      return new Promise(resolve => {
        resolveScan1 = resolve;
      });
    });

    const { rerender } = render(<PredictionsRecovery />);
    fireEvent.click(screen.getByTestId('predictions-recovery-scan'));
    await waitFor(() => expect(screen.getByTestId('predictions-recovery-scan')).toBeDisabled());

    // Account changes mid-scan: aborts signal, immediately clears scanning button disabled state
    mockAccountPublicKey = 'mid1other';
    rerender(<PredictionsRecovery />);
    expect(firstSignal.aborted).toBe(true);
    await waitFor(() => expect(screen.getByTestId('predictions-recovery-scan')).toBeEnabled());

    // Resolving stale deriveAddress preview rejects rather than caching for the new account
    resolvePreview1([{ index: 1, address: '0xSTALE00000000000000000000000000000000000' }]);
    await expect(staleDerivePromise).rejects.toThrow();

    // New account scan fetches fresh address instead of reading stale cache
    let newDerivedAddress = '';
    (scanPredictionsBurners as jest.Mock).mockImplementationOnce(async opts => {
      newDerivedAddress = await opts.deriveAddress(1);
      return { discovered: [], highestScannedIndex: 1, stoppedByGapLimit: true };
    });
    fireEvent.click(screen.getByTestId('predictions-recovery-scan'));
    await waitFor(() => expect(newDerivedAddress).toBe('0x9999999999999999999999999999999999999999'));
    expect(mockPreview).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveScan1({ discovered: [], highestScannedIndex: 1, stoppedByGapLimit: true });
      await Promise.resolve();
    });
  });

  it('keeps Open CTA disabled on mid-scan error after onDiscovered and across mismatched burner addresses, and aborts hydrateRecovered refreshSnapshot on account switch', async () => {
    const staleDifferentAddrBurner = {
      index: 1,
      address: '0xAAAA000000000000000000000000000000000000' as const,
      alias: 'Stale',
      createdAt: 1
    };
    act(() => {
      usePredictionsStore.setState({
        burners: [
          { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 },
          staleDifferentAddrBurner
        ]
      });
    });
    const detail1 = {
      index: 1,
      address: '0x2222222222222222222222222222222222222222' as const,
      activatedOnHyperCore: true,
      spotUsdcUsd: '50',
      perpWithdrawableUsd: '0',
      outcomeSharesCount: 0,
      hasOpenOrdersOrPositions: false
    };
    (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({
      predictionsPreviewBurnerAddresses: jest.fn().mockResolvedValue([{ index: 1, address: detail1.address }]),
      predictionsListBurners: jest.fn().mockResolvedValue([]),
      predictionsRestoreBurners: jest.fn().mockResolvedValue(undefined)
    });

    (scanPredictionsBurners as jest.Mock).mockImplementationOnce(async opts => {
      await opts.deriveAddress(1);
      opts.onDiscovered(detail1);
      throw new Error('mid-scan RPC drop');
    });

    const { rerender } = render(<PredictionsRecovery />);
    fireEvent.click(screen.getByTestId('predictions-recovery-scan'));

    await waitFor(() => expect(screen.getByText('predictionsRecoveryFailed')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('predictions-recovery-scan')).toBeEnabled());
    // Card from onDiscovered stays visible, yet Open CTA MUST remain disabled (neither persisted nor address-matched)
    expect(screen.getByTestId('predictions-recovered-burner-1')).toBeInTheDocument();
    expect(screen.getByText('predictionsOpenBurnerCta').closest('button')).toBeDisabled();

    // When scan succeeds and hydrateRecovered passes AbortSignal to refreshSnapshot, account switch aborts that signal
    let capturedSignal: AbortSignal | undefined;
    let resolveHydrateRefresh!: () => void;
    mockRefreshSnapshot.mockImplementationOnce(
      (_idx?: number, sig?: AbortSignal) =>
        new Promise<void>(resolve => {
          capturedSignal = sig;
          resolveHydrateRefresh = resolve;
        })
    );
    (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({
      predictionsPreviewBurnerAddresses: jest.fn().mockResolvedValue([{ index: 1, address: detail1.address }]),
      predictionsListBurners: jest.fn().mockResolvedValue([
        { index: 0, address: '0x1111111111111111111111111111111111111111' },
        { index: 1, address: detail1.address }
      ]),
      predictionsRestoreBurners: jest.fn().mockResolvedValue(undefined)
    });
    (scanPredictionsBurners as jest.Mock).mockResolvedValueOnce({
      discovered: [detail1],
      highestScannedIndex: 5,
      stoppedByGapLimit: true
    });

    fireEvent.click(screen.getByTestId('predictions-recovery-scan'));
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledWith(1, expect.any(AbortSignal), { force: true }));
    expect(capturedSignal?.aborted).toBe(false);

    mockAccountPublicKey = 'mid1other';
    rerender(<PredictionsRecovery />);
    expect(capturedSignal?.aborted).toBe(true);

    await act(async () => {
      resolveHydrateRefresh();
      await Promise.resolve();
    });
  });

  it('falls back to /markets/predictions on cold-open back for PredictionsHistory', () => {
    render(<PredictionsHistory />);
    fireEvent.click(screen.getByTestId('page-back'));
    expect(navigate).toHaveBeenCalledWith('/markets/predictions', HistoryAction.Replace);
  });
});
