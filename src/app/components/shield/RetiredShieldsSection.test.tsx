import React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Address } from 'viem';

import { useShieldTabState } from 'lib/miden/front/use-shield';
import { scanShieldRecoveryBatch } from 'lib/shield/recovery/scanner';

import { RetiredShieldsSection } from './RetiredShieldsSection';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key)
  })
}));

jest.mock('app/icons/v2', () => ({
  Icon: ({ name }: { name: string }) => <span>{name}</span>,
  IconName: { ShieldCheck: 'shield-check' }
}));

jest.mock('components/ui/CopyButton', () => ({
  CopyButton: () => <button type="button">copy</button>
}));

jest.mock('lib/miden/front/use-shield', () => {
  const actual = jest.requireActual('lib/miden/front/use-shield');
  return {
    ...actual,
    useShieldTabState: jest.fn()
  };
});

jest.mock('lib/shield/recovery/scanner', () => {
  const actual = jest.requireActual('lib/shield/recovery/scanner');
  return {
    ...actual,
    scanShieldRecoveryBatch: jest.fn()
  };
});

jest.mock('lib/shield/sweep', () => {
  const actual = jest.requireActual('lib/shield/sweep');
  return {
    ...actual,
    scanBurnerInventory: jest.fn(async ({ chainId, burnerAddress }: { chainId: number; burnerAddress: Address }) => ({
      chainId,
      burnerAddress,
      nativeWei: 0n,
      usdcBalance: 14_250_000n,
      liquidErc20s: [],
      nfts: [],
      lpPositions: []
    }))
  };
});

const ADDR: Address = '0x4444444444444444444444444444444444444444';

describe('RetiredShieldsSection', () => {
  const actions = {
    listBurners: jest.fn(),
    previewAddresses: jest.fn(),
    retireBurner: jest.fn(),
    rotateBurner: jest.fn(),
    submitInternalBatch: jest.fn().mockResolvedValue({
      jobId: '0x1111111111111111111111111111111111111111111111111111111111111111',
      txHash: '0x2222222222222222222222222222222222222222222222222222222222222222'
    })
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-1',
      actions
    });
  });

  it('lists active/retired burners and runs deterministic 10 x 3 recovery scan', async () => {
    actions.listBurners.mockResolvedValue([
      {
        origin: 'https://app.uniswap.org',
        accountPublicKey: 'pk-1',
        siteIndex: 0,
        epoch: 1,
        retry: 0,
        address: ADDR,
        mode: 'sticky',
        chainId: 8453,
        dirtyApprovals: false,
        activeApprovals: [],
        createdAt: 1_000,
        lastActiveAt: 1_000,
        retiredAt: 2_000
      }
    ]);
    (scanShieldRecoveryBatch as jest.Mock).mockResolvedValue({
      scannedCount: 30,
      nextSiteIndex: 10,
      discovered: [
        {
          siteIndex: 2,
          epoch: 0,
          address: ADDR,
          nativeWei: 0n,
          usdcBalance: 14_250_000n,
          hasPastActivity: true
        }
      ]
    });

    render(<RetiredShieldsSection />);

    await waitFor(() => expect(screen.getAllByTestId('shield-burner-card')).toHaveLength(1));

    fireEvent.change(screen.getByTestId('shield-recovery-chain-select'), { target: { value: '42161' } });
    fireEvent.click(screen.getByTestId('shield-recovery-scan-btn'));
    await waitFor(() => expect(screen.getByTestId('shield-recovery-results')).toHaveTextContent('"scanned":30'));
    expect(scanShieldRecoveryBatch).toHaveBeenCalledWith(expect.objectContaining({ chainId: 42161 }));
    expect(screen.getByText('$14.25 USDC')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('shield-recovery-sweep-2-0'));
    expect(screen.getByTestId('shield-burn-sweep-modal')).toBeInTheDocument();
    // Matched burner on Base (8453) must still sweep on scanned chain Arbitrum (42161).
    await waitFor(() => expect(screen.getByTestId('shield-burn-sweep-modal')).toHaveTextContent('Arbitrum One'));

    // Pagination: Scan Next 10 advances startSiteIndex and deduplicates hits.
    (scanShieldRecoveryBatch as jest.Mock).mockResolvedValueOnce({
      scannedCount: 30,
      nextSiteIndex: 20,
      discovered: [
        {
          siteIndex: 2,
          epoch: 0,
          address: ADDR,
          nativeWei: 0n,
          usdcBalance: 14_250_000n,
          hasPastActivity: true
        },
        {
          siteIndex: 11,
          epoch: 0,
          address: '0x2222222222222222222222222222222222222222',
          nativeWei: 0n,
          usdcBalance: 5_000_000n,
          hasPastActivity: false
        }
      ]
    });
    fireEvent.click(screen.getByTestId('shield-recovery-scan-more-btn'));
    await waitFor(() =>
      expect(scanShieldRecoveryBatch).toHaveBeenLastCalledWith(expect.objectContaining({ startSiteIndex: 10 }))
    );
    await waitFor(() => expect(screen.getByTestId('shield-recovery-hit-11-0')).toBeInTheDocument());
    expect(screen.getAllByTestId('shield-recovery-hit-2-0')).toHaveLength(1);
    expect(screen.getByTestId('shield-recovery-results')).toHaveTextContent('"scanned":60');

    // Fail-closed: RPC rejection shows shield-recovery-error instead of faking 30 scanned slots.
    fireEvent.change(screen.getByTestId('shield-recovery-chain-select'), { target: { value: '8453' } });
    expect(screen.queryByTestId('shield-recovery-results')).not.toBeInTheDocument();
    (scanShieldRecoveryBatch as jest.Mock).mockRejectedValueOnce(new Error('Scan RPC timeout'));
    fireEvent.click(screen.getByTestId('shield-recovery-scan-btn'));
    await waitFor(() => expect(screen.getByTestId('shield-recovery-error')).toHaveTextContent('Scan RPC timeout'));
    expect(screen.queryByTestId('shield-recovery-results')).not.toBeInTheDocument();
  });

  it('uses sweepOnly for cross-chain matched recovery hits so active burners on another chain are not retired or rotated', async () => {
    actions.listBurners.mockResolvedValue([
      {
        origin: 'https://app.uniswap.org',
        accountPublicKey: 'pk-1',
        siteIndex: 0,
        epoch: 0,
        retry: 0,
        address: ADDR,
        mode: 'sticky',
        chainId: 8453,
        dirtyApprovals: false,
        activeApprovals: [],
        createdAt: 1_000,
        lastActiveAt: 1_000
      }
    ]);
    (scanShieldRecoveryBatch as jest.Mock).mockResolvedValue({
      scannedCount: 30,
      nextSiteIndex: 10,
      discovered: [
        {
          siteIndex: 0,
          epoch: 0,
          address: ADDR,
          nativeWei: 0n,
          usdcBalance: 14_250_000n,
          hasPastActivity: true
        }
      ]
    });

    render(<RetiredShieldsSection />);
    await waitFor(() => expect(screen.getAllByTestId('shield-burner-card')).toHaveLength(1));

    fireEvent.change(screen.getByTestId('shield-recovery-chain-select'), { target: { value: '42161' } });
    fireEvent.click(screen.getByTestId('shield-recovery-scan-btn'));
    await waitFor(() => expect(screen.getByTestId('shield-recovery-hit-0-0')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('shield-recovery-sweep-0-0'));
    const modal = screen.getByTestId('shield-burn-sweep-modal');
    expect(modal).toBeInTheDocument();
    await waitFor(() => expect(modal).toHaveTextContent('Arbitrum One'));
    expect(screen.queryByTestId('shield-sweep-rotate-btn')).toBeNull();
  });

  it('resets recovery state on accountPublicKey change and ignores stale in-flight scan/load promises', async () => {
    let resolveOldList: (v: unknown[]) => void = () => {};
    let resolveOldScan: (v: unknown) => void = () => {};
    actions.listBurners
      .mockReturnValueOnce(
        new Promise(res => {
          resolveOldList = res;
        })
      )
      .mockResolvedValueOnce([]);
    (scanShieldRecoveryBatch as jest.Mock).mockReturnValueOnce(
      new Promise(res => {
        resolveOldScan = res;
      })
    );

    const { rerender } = render(<RetiredShieldsSection />);
    fireEvent.click(screen.getByTestId('shield-recovery-scan-btn'));

    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-2',
      actions
    });
    rerender(<RetiredShieldsSection />);

    resolveOldList([
      {
        origin: 'https://stale.example',
        accountPublicKey: 'pk-1',
        siteIndex: 0,
        epoch: 0,
        retry: 0,
        address: ADDR,
        mode: 'sticky',
        chainId: 8453,
        dirtyApprovals: false,
        activeApprovals: [],
        createdAt: 1_000,
        lastActiveAt: 1_000
      }
    ]);
    resolveOldScan({
      scannedCount: 30,
      nextSiteIndex: 10,
      discovered: [
        {
          siteIndex: 0,
          epoch: 0,
          address: ADDR,
          nativeWei: 0n,
          usdcBalance: 1_000_000n,
          hasPastActivity: true
        }
      ]
    });

    await waitFor(() => expect(screen.getByTestId('retired-shields-empty')).toBeInTheDocument());
    expect(screen.queryByTestId('shield-burner-card')).toBeNull();
    expect(screen.queryByTestId('shield-recovery-results')).toBeNull();
    expect(screen.queryByTestId('shield-recovery-hit-0-0')).toBeNull();
  });
});
