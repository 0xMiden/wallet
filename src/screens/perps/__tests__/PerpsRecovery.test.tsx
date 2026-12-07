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

jest.mock('lib/perps/signing', () => ({
  buildWalletPerpsSigner: () => ({
    perpsPreviewBurnerAddresses: mockPerpsPreviewBurnerAddresses,
    perpsRestoreBurners: mockPerpsRestoreBurners
  })
}));

jest.mock('../usePerpsRuntime', () => ({
  usePerpsRuntime: () => ({
    closeOnly: false,
    snapshot: { network: 'mainnet', status: 'ready', config: null, derived: null, lastFetch: null },
    perpsConfig: null,
    accountPublicKey: 'mid1acct',
    infoClient: {},
    exchangeClient: null,
    refreshSnapshot: jest.fn().mockResolvedValue(undefined)
  })
}));

describe('PerpsRecovery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    usePerpsStore.setState({ burners: [] });
    mockPerpsPreviewBurnerAddresses.mockResolvedValue([
      { index: 0, address: '0x1111111111111111111111111111111111111111' }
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

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-recovery-scan-next'));
    });

    await waitFor(() => {
      expect(scanNextPerpsBurnerBatch).toHaveBeenCalledWith(expect.objectContaining({ startIndex: 8, batchSize: 10 }));
    });
  });
});
