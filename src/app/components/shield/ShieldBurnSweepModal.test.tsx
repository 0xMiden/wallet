import React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Address } from 'viem';

import type { ShieldBurnerInventory } from 'lib/shield/sweep';

import { ShieldBurnSweepModal } from './ShieldBurnSweepModal';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

const mockBuildDefaultReturnToMidenCalls = jest.fn();
jest.mock('lib/shield/sweep', () => ({
  ...jest.requireActual('lib/shield/sweep'),
  buildDefaultReturnToMidenCalls: (...args: unknown[]) => mockBuildDefaultReturnToMidenCalls(...args)
}));

const BURNER_ADDR: Address = '0x1111111111111111111111111111111111111111';

describe('ShieldBurnSweepModal', () => {
  const burner: any = {
    origin: 'https://app.uniswap.org',
    accountPublicKey: 'pk-1',
    siteIndex: 0,
    epoch: 0,
    retry: 0,
    address: BURNER_ADDR,
    mode: 'sticky',
    chainId: 8453,
    dirtyApprovals: false,
    activeApprovals: [],
    createdAt: 1_000,
    lastActiveAt: 1_000
  };
  const actions: any = {
    retireBurner: jest.fn(),
    rotateBurner: jest.fn(),
    submitInternalBatch: jest.fn().mockResolvedValue({
      jobId: '0x1111111111111111111111111111111111111111111111111111111111111111',
      txHash: '0x2222222222222222222222222222222222222222222222222222222222222222'
    })
  };

  it('blocks Burn & Retire when NFT or LP assets exist until user explicitly checks archive override', async () => {
    const inventoryWithNft: ShieldBurnerInventory = {
      chainId: 8453,
      burnerAddress: BURNER_ADDR,
      nativeWei: 0n,
      usdcBalance: 15_000_000n,
      liquidErc20s: [],
      nfts: [{ contractAddress: '0x3333333333333333333333333333333333333333', tokenId: '7', standard: 'erc721' }],
      lpPositions: []
    };
    const onExecuteOverride = jest.fn().mockResolvedValue({ status: 'completed', sweptUsdcAmount: 15_000_000n });

    render(
      <ShieldBurnSweepModal
        accountPublicKey="pk-1"
        burner={burner}
        chainId={8453}
        actions={actions}
        inventoryOverride={inventoryWithNft}
        onExecuteOverride={onExecuteOverride}
        onClose={jest.fn()}
      />
    );

    expect(screen.getByTestId('shield-sweep-illiquid-gate')).toBeInTheDocument();
    expect(screen.getByTestId('shield-sweep-retire-btn')).toBeDisabled();
    expect(screen.getByTestId('shield-sweep-rotate-btn')).toBeDisabled();

    fireEvent.click(screen.getByTestId('shield-sweep-illiquid-override'));
    expect(screen.getByTestId('shield-sweep-retire-btn')).not.toBeDisabled();

    fireEvent.click(screen.getByTestId('shield-sweep-retire-btn'));
    await waitFor(() =>
      expect(onExecuteOverride).toHaveBeenCalledWith({ action: 'retire', acknowledgeIlliquid: true })
    );
  });

  it('fails closed when inventory scan rejects and disables sweep actions until Retry succeeds', async () => {
    const origFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: jest.Mock }).fetch = jest.fn().mockRejectedValue(new Error('rpc offline'));
    try {
      render(
        <ShieldBurnSweepModal
          accountPublicKey="pk-1"
          burner={burner}
          chainId={8453}
          actions={actions}
          onClose={jest.fn()}
        />
      );
      await waitFor(() => expect(screen.getByTestId('shield-sweep-scan-error')).toBeInTheDocument());
      expect(screen.getByTestId('shield-sweep-retry-btn')).toBeInTheDocument();
      expect(screen.getByTestId('shield-sweep-rotate-btn')).toBeDisabled();
      expect(screen.getByTestId('shield-sweep-retire-btn')).toBeDisabled();
    } finally {
      (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    }
  });

  it('requires archive override for unswapped ERC-20s even when NFT/LP counts are zero', async () => {
    const inventoryWithErc20: ShieldBurnerInventory = {
      chainId: 8453,
      burnerAddress: BURNER_ADDR,
      nativeWei: 0n,
      usdcBalance: 10_000_000n,
      liquidErc20s: [
        {
          tokenAddress: '0x4200000000000000000000000000000000000006',
          symbol: 'WETH',
          balance: 1_000_000_000_000_000n,
          isWrappedNative: true
        }
      ],
      nfts: [],
      lpPositions: []
    };
    const onExecuteOverride = jest.fn().mockResolvedValue({ status: 'completed', sweptUsdcAmount: 10_000_000n });

    render(
      <ShieldBurnSweepModal
        accountPublicKey="pk-1"
        burner={burner}
        chainId={8453}
        actions={actions}
        inventoryOverride={inventoryWithErc20}
        onExecuteOverride={onExecuteOverride}
        onClose={jest.fn()}
      />
    );

    expect(screen.getByTestId('shield-sweep-illiquid-gate')).toBeInTheDocument();
    expect(screen.getByTestId('shield-sweep-retire-btn')).toBeDisabled();

    fireEvent.click(screen.getByTestId('shield-sweep-illiquid-override'));
    expect(screen.getByTestId('shield-sweep-retire-btn')).not.toBeDisabled();

    fireEvent.click(screen.getByTestId('shield-sweep-retire-btn'));
    await waitFor(() =>
      expect(onExecuteOverride).toHaveBeenCalledWith({ action: 'retire', acknowledgeIlliquid: true })
    );
  });

  it('targets deterministic slot and hides Sweep & Rotate without calling retire/rotate on retired/recovered burners', async () => {
    const recoveredBurner = {
      ...burner,
      origin: 'recovered://site-2',
      siteIndex: 2,
      epoch: 1
    };
    const emptyInv: ShieldBurnerInventory = {
      chainId: 8453,
      burnerAddress: BURNER_ADDR,
      nativeWei: 0n,
      usdcBalance: 0n,
      liquidErc20s: [],
      nfts: [],
      lpPositions: []
    };

    render(
      <ShieldBurnSweepModal
        accountPublicKey="pk-1"
        burner={recoveredBurner}
        chainId={8453}
        actions={actions}
        inventoryOverride={emptyInv}
        onClose={jest.fn()}
      />
    );

    expect(screen.queryByTestId('shield-sweep-rotate-btn')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('shield-sweep-retire-btn'));
    await waitFor(() => expect(actions.retireBurner).not.toHaveBeenCalled());
    expect(actions.rotateBurner).not.toHaveBeenCalled();

    const retiredWithUsdc = {
      ...burner,
      origin: 'https://app.uniswap.org',
      siteIndex: 2,
      epoch: 1,
      retiredAt: 12345
    };
    mockBuildDefaultReturnToMidenCalls.mockResolvedValueOnce([
      { to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', value: 0n, data: '0xdeadbeef' }
    ]);
    render(
      <ShieldBurnSweepModal
        accountPublicKey="pk-1"
        burner={retiredWithUsdc}
        chainId={8453}
        actions={actions}
        inventoryOverride={{ ...emptyInv, usdcBalance: 10_000_000n }}
        onClose={jest.fn()}
      />
    );
    const btns = screen.getAllByTestId('shield-sweep-retire-btn');
    fireEvent.click(btns.at(-1)!);
    await waitFor(() =>
      expect(actions.submitInternalBatch).toHaveBeenCalledWith('https://app.uniswap.org', 8453, expect.any(Array), {
        siteIndex: 2,
        epoch: 1
      })
    );
    expect(actions.retireBurner).not.toHaveBeenCalled();
  });

  it('requires archive override when nativeWei > 0n and no swap quoter is configured', async () => {
    const inventoryWithNative: ShieldBurnerInventory = {
      chainId: 8453,
      burnerAddress: BURNER_ADDR,
      nativeWei: 1_000_000_000_000_000n,
      usdcBalance: 0n,
      liquidErc20s: [],
      nfts: [],
      lpPositions: []
    };
    const onExecuteOverride = jest.fn().mockResolvedValue({ status: 'completed', sweptUsdcAmount: 0n });

    render(
      <ShieldBurnSweepModal
        accountPublicKey="pk-1"
        burner={burner}
        chainId={8453}
        actions={actions}
        inventoryOverride={inventoryWithNative}
        onExecuteOverride={onExecuteOverride}
        onClose={jest.fn()}
      />
    );

    expect(screen.getByTestId('shield-sweep-illiquid-gate')).toBeInTheDocument();
    expect(screen.getByTestId('shield-sweep-retire-btn')).toBeDisabled();
    expect(screen.getByTestId('shield-sweep-rotate-btn')).toBeDisabled();

    fireEvent.click(screen.getByTestId('shield-sweep-illiquid-override'));
    expect(screen.getByTestId('shield-sweep-retire-btn')).not.toBeDisabled();
    expect(screen.getByTestId('shield-sweep-rotate-btn')).not.toBeDisabled();

    fireEvent.click(screen.getByTestId('shield-sweep-retire-btn'));
    await waitFor(() =>
      expect(onExecuteOverride).toHaveBeenCalledWith({ action: 'retire', acknowledgeIlliquid: true })
    );
  });

  it('keeps modal open and skips onCompleted when sweep returns pending_settlement', async () => {
    const inventoryWithUsdc: ShieldBurnerInventory = {
      chainId: 8453,
      burnerAddress: BURNER_ADDR,
      nativeWei: 0n,
      usdcBalance: 15_000_000n,
      liquidErc20s: [],
      nfts: [],
      lpPositions: []
    };
    const onCompleted = jest.fn();
    mockBuildDefaultReturnToMidenCalls.mockResolvedValueOnce([
      { to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', value: 0n, data: '0xdeadbeef' }
    ]);

    render(
      <ShieldBurnSweepModal
        accountPublicKey="pk-1"
        burner={burner}
        chainId={8453}
        actions={actions}
        inventoryOverride={inventoryWithUsdc}
        onCompleted={onCompleted}
        onClose={jest.fn()}
      />
    );

    actions.submitInternalBatch.mockClear();
    fireEvent.click(screen.getByTestId('shield-sweep-retire-btn'));
    await waitFor(() => expect(screen.getByTestId('shield-sweep-pending')).toBeInTheDocument());
    expect(screen.getByTestId('shield-sweep-retire-btn')).toBeDisabled();
    expect(screen.getByTestId('shield-sweep-rotate-btn')).toBeDisabled();
    fireEvent.click(screen.getByTestId('shield-sweep-retire-btn'));
    expect(actions.submitInternalBatch).toHaveBeenCalledTimes(1);
    expect(onCompleted).not.toHaveBeenCalled();
    expect(actions.retireBurner).not.toHaveBeenCalled();
    expect(actions.rotateBurner).not.toHaveBeenCalled();
  });

  it('hides rotate and skips retireBurner/rotateBurner when sweepOnly is true', async () => {
    const emptyInv: ShieldBurnerInventory = {
      chainId: 42161,
      burnerAddress: BURNER_ADDR,
      nativeWei: 0n,
      usdcBalance: 0n,
      liquidErc20s: [],
      nfts: [],
      lpPositions: []
    };
    const onCompleted = jest.fn();
    actions.retireBurner.mockClear();
    actions.rotateBurner.mockClear();

    render(
      <ShieldBurnSweepModal
        accountPublicKey="pk-1"
        burner={burner}
        chainId={42161}
        actions={actions}
        inventoryOverride={emptyInv}
        sweepOnly
        onCompleted={onCompleted}
        onClose={jest.fn()}
      />
    );

    expect(screen.queryByTestId('shield-sweep-rotate-btn')).toBeNull();
    fireEvent.click(screen.getByTestId('shield-sweep-retire-btn'));
    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
    expect(actions.retireBurner).not.toHaveBeenCalled();
    expect(actions.rotateBurner).not.toHaveBeenCalled();
  });

  it('displays raw base units when an ERC-20 holding has undefined decimals', () => {
    const inv: ShieldBurnerInventory = {
      chainId: 8453,
      burnerAddress: BURNER_ADDR,
      nativeWei: 0n,
      usdcBalance: 0n,
      liquidErc20s: [
        {
          tokenAddress: '0x5555555555555555555555555555555555555555',
          symbol: 'MYST',
          balance: 12345n,
          isWrappedNative: false
        }
      ],
      nfts: [],
      lpPositions: []
    };

    render(
      <ShieldBurnSweepModal
        accountPublicKey="pk-1"
        burner={burner}
        chainId={8453}
        actions={actions}
        inventoryOverride={inv}
        onClose={jest.fn()}
      />
    );

    expect(screen.getByTestId('shield-burn-sweep-modal')).toHaveTextContent('12345 units');
  });
});
