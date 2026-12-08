import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { scanNextPerpsBurnerBatch, scanPerpsBurners } from 'lib/perps/recovery/scanner';
import { usePerpsStore } from 'lib/perps/store';

import { PerpsRecovery } from '../PerpsRecovery';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
jest.mock('lib/woozie', () => ({ goBack: jest.fn() }));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));

jest.mock('lib/perps/recovery/scanner', () => ({
  scanPerpsBurners: jest.fn(),
  scanNextPerpsBurnerBatch: jest.fn()
}));

const mockPerpsPreviewBurnerAddresses = jest.fn();
const mockPerpsRestoreBurners = jest.fn();
const mockPerpsListBurners = jest.fn();
const mockRefreshSnapshot = jest.fn().mockResolvedValue(undefined);
let mockAccountPublicKey = 'mid1acct';

jest.mock('lib/perps/signing', () => ({
  buildWalletPerpsSigner: () => ({
    perpsPreviewBurnerAddresses: mockPerpsPreviewBurnerAddresses,
    perpsRestoreBurners: mockPerpsRestoreBurners,
    perpsListBurners: mockPerpsListBurners
  })
}));

jest.mock('../usePerpsRuntime', () => ({
  usePerpsRuntime: () => ({
    closeOnly: false,
    snapshot: { network: 'mainnet', status: 'ready', config: null, derived: null, lastFetch: null },
    perpsConfig: null,
    accountPublicKey: mockAccountPublicKey,
    infoClient: {},
    exchangeClient: null,
    refreshSnapshot: mockRefreshSnapshot
  })
}));

describe('PerpsRecovery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAccountPublicKey = 'mid1acct';
    usePerpsStore.setState({ burners: [], hasRestoredBurners: false });
    mockPerpsPreviewBurnerAddresses.mockResolvedValue([
      { index: 0, address: '0x1111111111111111111111111111111111111111' }
    ]);
    mockPerpsListBurners.mockResolvedValue([
      { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 },
      { index: 2, address: '0x3333333333333333333333333333333333333333', alias: 'Trading 3', createdAt: 2 }
    ]);
    mockPerpsRestoreBurners.mockResolvedValue([
      { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 },
      { index: 2, address: '0x3333333333333333333333333333333333333333', alias: 'Trading 3', createdAt: 2 }
    ]);
    (scanPerpsBurners as jest.Mock).mockResolvedValue({
      discovered: [
        {
          index: 2,
          address: '0x3333333333333333333333333333333333333333',
          activatedOnHyperCore: true,
          accountValueUsd: '42.50',
          spotUsdcUsd: '0',
          hasOpenPositionsOrOrders: false
        }
      ],
      highestScannedIndex: 7,
      stoppedByGapLimit: true
    });
    (scanNextPerpsBurnerBatch as jest.Mock).mockResolvedValue({
      discovered: [],
      highestScannedIndex: 17,
      stoppedByGapLimit: false
    });
  });

  it('runs GAP_LIMIT=5 deterministic scan and supports Scan next 10 batch extension', async () => {
    render(<PerpsRecovery />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-recovery-run-scan'));
    });

    await waitFor(() => {
      expect(scanPerpsBurners).toHaveBeenCalled();
    });
    expect(screen.getByText('perpsRecoveryFoundCount:{"count":1}')).toBeInTheDocument();
    expect(screen.getByText('$42.50')).toBeInTheDocument();
    expect(mockPerpsListBurners).toHaveBeenCalledWith('mid1acct');
    expect(usePerpsStore.getState().hasRestoredBurners).toBe(true);
    expect(usePerpsStore.getState().burners.map(b => b.index)).toEqual([0, 2]);
    expect(mockRefreshSnapshot).toHaveBeenCalledWith(2);

    // Next batch discovers two more burners -> must persist flag, list/hydrate store, and refresh both indices.
    mockPerpsListBurners.mockResolvedValueOnce([
      { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 },
      { index: 2, address: '0x3333333333333333333333333333333333333333', alias: 'Trading 3', createdAt: 2 },
      { index: 9, address: '0x9999999999999999999999999999999999999999', alias: 'Trading 10', createdAt: 3 },
      { index: 12, address: '0xcccccccccccccccccccccccccccccccccccccccc', alias: 'Trading 13', createdAt: 4 }
    ]);
    (scanNextPerpsBurnerBatch as jest.Mock).mockResolvedValueOnce({
      discovered: [
        {
          index: 9,
          address: '0x9999999999999999999999999999999999999999',
          activatedOnHyperCore: true,
          accountValueUsd: '15.00',
          spotUsdcUsd: '0',
          hasOpenPositionsOrOrders: false
        },
        {
          index: 12,
          address: '0xcccccccccccccccccccccccccccccccccccccccc',
          activatedOnHyperCore: true,
          accountValueUsd: '5.00',
          spotUsdcUsd: '0',
          hasOpenPositionsOrOrders: false
        }
      ],
      highestScannedIndex: 17,
      stoppedByGapLimit: false
    });
    mockPerpsListBurners.mockClear();
    mockRefreshSnapshot.mockClear();

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-recovery-scan-next'));
    });

    await waitFor(() => {
      expect(scanNextPerpsBurnerBatch).toHaveBeenCalledWith(expect.objectContaining({ startIndex: 8, batchSize: 10 }));
      expect(mockRefreshSnapshot).toHaveBeenCalledWith(9);
      expect(mockRefreshSnapshot).toHaveBeenCalledWith(12);
    });
    expect(mockPerpsListBurners).toHaveBeenCalledWith('mid1acct');
    expect(usePerpsStore.getState().burners.map(b => b.index)).toEqual([0, 2, 9, 12]);
  });

  it('clears addressCacheRef and local recovery state when accountPublicKey switches', async () => {
    (scanPerpsBurners as jest.Mock).mockImplementation(async ({ deriveAddress }) => {
      await deriveAddress(0);
      return { discovered: [], highestScannedIndex: 4, stoppedByGapLimit: true };
    });

    const { rerender } = render(<PerpsRecovery />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-recovery-run-scan'));
    });
    expect(mockPerpsPreviewBurnerAddresses).toHaveBeenCalledTimes(1);
    expect(mockPerpsPreviewBurnerAddresses).toHaveBeenCalledWith('mid1acct', 0, 20);
    expect(screen.getByTestId('perps-recovery-scan-next')).toBeInTheDocument();

    mockAccountPublicKey = 'mid2acct';
    mockPerpsPreviewBurnerAddresses.mockResolvedValueOnce([
      { index: 0, address: '0x2222222222222222222222222222222222222222' }
    ]);
    rerender(<PerpsRecovery />);

    // Local previous scan state clears on account switch.
    expect(screen.queryByTestId('perps-recovery-scan-next')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-recovery-run-scan'));
    });
    expect(mockPerpsPreviewBurnerAddresses).toHaveBeenCalledTimes(2);
    expect(mockPerpsPreviewBurnerAddresses).toHaveBeenLastCalledWith('mid2acct', 0, 20);
  });
});
