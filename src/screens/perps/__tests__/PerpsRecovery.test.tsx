import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { scanNextPerpsBurnerBatch, scanPerpsBurners } from 'lib/perps/recovery/scanner';
import { usePerpsStore } from 'lib/perps/store';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { goBack, HistoryAction, navigate } from 'lib/woozie';

import { PerpsRecovery } from '../PerpsRecovery';

jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isExtension: () => false }));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
let mockHistoryPosition = 1;
jest.mock('lib/woozie', () => ({
  ...jest.requireActual<typeof import('lib/woozie')>('lib/woozie'),
  createLocationState: () => ({ href: '/perps/recovery', historyPosition: mockHistoryPosition }),
  goBack: jest.fn(),
  navigate: jest.fn()
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));

jest.mock('lib/miden/back/safe-storage', () => {
  const actual = jest.requireActual<typeof import('lib/miden/back/safe-storage')>('lib/miden/back/safe-storage');
  return {
    ...actual,
    isStored: async (key: string) => key === 'vault_check' || actual.isStored(key),
    readVaultMarkerFingerprint: jest.fn().mockResolvedValue('synthetic-recovery-vault-fingerprint')
  };
});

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
    mockHistoryPosition = 1;
    mockAccountPublicKey = 'mid1acct';
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'mid1acct' } as never });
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

  it('shows the recovered account value and allows another scan', async () => {
    render(<PerpsRecovery />);
    fireEvent.click(screen.getByTestId('perps-recovery-run-scan'));
    expect(await screen.findByText('$42.50')).toBeVisible();

    expect(screen.getByText('perpsRecoveryFoundCount:{"count":1}')).toBeVisible();
    expect(screen.getByTestId('perps-recovery-scan-next')).toBeEnabled();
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

  it('aborts in-flight scan and ignores stale store/UI updates across account switches and unmount', async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveOldScan!: (value: unknown) => void;
    (scanPerpsBurners as jest.Mock).mockImplementationOnce(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise(resolve => {
          capturedSignal = signal;
          resolveOldScan = resolve;
        })
    );

    const { rerender, unmount } = render(<PerpsRecovery />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-recovery-run-scan'));
    });
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);
    expect(screen.getByTestId('perps-recovery-run-scan')).toBeDisabled();

    // Switching accountPublicKey aborts the old scan and immediately enables scanning on the new account.
    mockAccountPublicKey = 'mid2acct';
    rerender(<PerpsRecovery />);
    expect(capturedSignal?.aborted).toBe(true);
    expect(screen.getByTestId('perps-recovery-run-scan')).not.toBeDisabled();

    await act(async () => {
      resolveOldScan({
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
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(usePerpsStore.getState().hasRestoredBurners).toBe(false);
    expect(usePerpsStore.getState().burners).toEqual([]);
    expect(mockPerpsListBurners).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(screen.queryByText('$42.50')).not.toBeInTheDocument();

    // Starting scanNextBatch on mid2acct and unmounting before resolve aborts and discards late writes.
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-recovery-run-scan'));
    });
    expect(screen.getByTestId('perps-recovery-scan-next')).toBeInTheDocument();
    usePerpsStore.setState({ burners: [], hasRestoredBurners: false });
    mockPerpsListBurners.mockClear();
    mockRefreshSnapshot.mockClear();

    let nextSignal: AbortSignal | undefined;
    let resolveNext!: (value: unknown) => void;
    (scanNextPerpsBurnerBatch as jest.Mock).mockImplementationOnce(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise(resolve => {
          nextSignal = signal;
          resolveNext = resolve;
        })
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-recovery-scan-next'));
    });
    unmount();
    expect(nextSignal?.aborted).toBe(true);

    await act(async () => {
      resolveNext({
        discovered: [
          {
            index: 9,
            address: '0x9999999999999999999999999999999999999999',
            activatedOnHyperCore: true,
            accountValueUsd: '15.00',
            spotUsdcUsd: '0',
            hasOpenPositionsOrOrders: false
          }
        ],
        highestScannedIndex: 17,
        stoppedByGapLimit: false
      });
      await Promise.resolve();
    });

    expect(usePerpsStore.getState().hasRestoredBurners).toBe(false);
    expect(mockPerpsListBurners).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
  });

  it('ignores stale perpsListBurners and perpsPreviewBurnerAddresses results after accountPublicKey changes', async () => {
    let resolveListBurners!: (value: unknown) => void;
    mockPerpsListBurners.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveListBurners = resolve;
        })
    );

    const { rerender } = render(<PerpsRecovery />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-recovery-run-scan'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockPerpsListBurners).toHaveBeenCalledWith('mid1acct');
    mockAccountPublicKey = 'mid2acct';
    rerender(<PerpsRecovery />);

    await act(async () => {
      resolveListBurners([
        { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 },
        { index: 2, address: '0x3333333333333333333333333333333333333333', alias: 'Trading 3', createdAt: 2 }
      ]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(usePerpsStore.getState().burners).toEqual([]);
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();

    // Account switch while perpsPreviewBurnerAddresses is in flight must not populate addressCacheRef or allow post-switch deriveAddress calls.
    let resolvePreview!: (value: Array<{ index: number; address: string }>) => void;
    mockPerpsPreviewBurnerAddresses.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePreview = resolve;
        })
    );
    let capturedDerive!: (index: number) => Promise<string>;
    (scanPerpsBurners as jest.Mock).mockImplementationOnce(async ({ deriveAddress }) => {
      capturedDerive = deriveAddress;
      await expect(deriveAddress(0)).rejects.toThrow();
      return { discovered: [], highestScannedIndex: -1, stoppedByGapLimit: false };
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-recovery-run-scan'));
      await Promise.resolve();
    });

    mockAccountPublicKey = 'mid3acct';
    rerender(<PerpsRecovery />);

    const previewCallsAfterSwitch = mockPerpsPreviewBurnerAddresses.mock.calls.length;
    await expect(capturedDerive(1)).rejects.toThrow(/cancelled/i);
    expect(mockPerpsPreviewBurnerAddresses).toHaveBeenCalledTimes(previewCallsAfterSwitch);

    await act(async () => {
      resolvePreview([{ index: 0, address: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }]);
      await Promise.resolve();
    });

    mockPerpsPreviewBurnerAddresses.mockResolvedValueOnce([
      { index: 0, address: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }
    ]);
    let derivedForMid3: string | undefined;
    (scanPerpsBurners as jest.Mock).mockImplementationOnce(async ({ deriveAddress }) => {
      derivedForMid3 = await deriveAddress(0);
      return { discovered: [], highestScannedIndex: 0, stoppedByGapLimit: false };
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-recovery-run-scan'));
    });

    expect(capturedDerive).toBeDefined();
    expect(derivedForMid3).toBe('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

    // Late rejection from old scan must neither clear a newer active scan's scanning spinner nor set perpsRecoveryFailed.
    let rejectOldScan!: (err: Error) => void;
    (scanPerpsBurners as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectOldScan = reject;
        })
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-recovery-run-scan'));
    });
    mockAccountPublicKey = 'mid4acct';
    rerender(<PerpsRecovery />);

    let resolveNewScan!: (value: unknown) => void;
    (scanPerpsBurners as jest.Mock).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveNewScan = resolve;
        })
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-recovery-run-scan'));
    });
    expect(screen.getByTestId('perps-recovery-run-scan')).toBeDisabled();

    await act(async () => {
      rejectOldScan(new Error('stale scan error'));
      await Promise.resolve();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('perps-recovery-run-scan')).toBeDisabled();

    await act(async () => {
      resolveNewScan({ discovered: [], highestScannedIndex: 4, stoppedByGapLimit: true });
      await Promise.resolve();
    });
    expect(screen.getByTestId('perps-recovery-run-scan')).not.toBeDisabled();

    // Active scan failure on current account still surfaces perpsRecoveryFailed and re-enables scan button.
    (scanPerpsBurners as jest.Mock).mockRejectedValueOnce(new Error('active scan error'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-recovery-run-scan'));
    });
    expect(screen.getByRole('alert')).toHaveTextContent('perpsRecoveryFailed');
    expect(screen.getByTestId('perps-recovery-run-scan')).not.toBeDisabled();
  });

  it('falls back to /settings/advanced on cold-open back and uses goBack when history exists', () => {
    mockHistoryPosition = 0;
    const coldView = render(<PerpsRecovery />);
    fireEvent.click(screen.getByTestId('page-back'));
    expect(navigate).toHaveBeenCalledWith('/settings/advanced', HistoryAction.Replace);
    expect(goBack).not.toHaveBeenCalled();
    coldView.unmount();

    jest.clearAllMocks();
    mockHistoryPosition = 2;
    render(<PerpsRecovery />);
    fireEvent.click(screen.getByTestId('page-back'));
    expect(goBack).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('floors discovered burner accountValueUsd down with an exact title tooltip', async () => {
    (scanPerpsBurners as jest.Mock).mockResolvedValueOnce({
      discovered: [
        {
          index: 2,
          address: '0x3333333333333333333333333333333333333333',
          activatedOnHyperCore: true,
          accountValueUsd: '4.646032',
          spotUsdcUsd: '0',
          hasOpenPositionsOrOrders: false
        }
      ],
      highestScannedIndex: 5,
      stoppedByGapLimit: true
    });

    render(<PerpsRecovery />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-recovery-run-scan'));
    });

    const recoveredAmount = await screen.findByText('$4.64');
    expect(recoveredAmount).toHaveAttribute('title', '$4.646032');
    expect(screen.queryByText('$4.65')).not.toBeInTheDocument();
  });
});
