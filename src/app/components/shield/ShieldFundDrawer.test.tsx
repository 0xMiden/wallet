import React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { IShieldBurner } from 'lib/miden/db/types';

import { ShieldFundDrawer } from './ShieldFundDrawer';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key)
  })
}));

jest.mock('lib/store', () => ({
  useWalletStore: jest.fn(() => [])
}));

function makeBurner(overrides: Partial<IShieldBurner> = {}): IShieldBurner {
  return {
    origin: 'https://app.uniswap.org',
    accountPublicKey: 'pk-1',
    siteIndex: 0,
    epoch: 0,
    retry: 0,
    address: '0x1111111111111111111111111111111111111111',
    mode: 'sticky',
    chainId: 8453,
    dirtyApprovals: false,
    activeApprovals: [],
    createdAt: 1_000,
    lastActiveAt: 1_000,
    ...overrides
  };
}

describe('ShieldFundDrawer', () => {
  const actions: any = {
    rotateBurner: jest.fn(),
    getTransitRingStatus: jest.fn(),
    ensureTransitRing: jest.fn(),
    submitInternalBatch: jest.fn().mockResolvedValue({ jobId: '0xjob', txHash: '0xhash' })
  };

  it('floors uncapped available balance ROUND_DOWN and submits funding cleanly', async () => {
    const onFundSubmitOverride = jest.fn().mockResolvedValue({ status: 'submitted', txId: 'tx-fund-1' });
    const onSuccess = jest.fn();

    render(
      <ShieldFundDrawer
        accountPublicKey="pk-1"
        burner={makeBurner()}
        chainId={8453}
        actions={actions}
        availableMidenBaseUnitsOverride={123_459_999n}
        onFundSubmitOverride={onFundSubmitOverride}
        onSuccess={onSuccess}
        onClose={jest.fn()}
      />
    );

    const maxBtn = screen.getByTestId('shield-fund-max-btn');
    expect(maxBtn.textContent).toContain('123.45');
    fireEvent.click(maxBtn);

    const input = screen.getByTestId('shield-fund-amount-input') as HTMLInputElement;
    expect(input.value).toBe('123.45');

    expect(screen.getByText('shieldFundGaslessNote')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('shield-fund-submit-btn'));
    await waitFor(() =>
      expect(onFundSubmitOverride).toHaveBeenCalledWith({
        amountUsd: '123.45',
        dirtyAction: 'prompt'
      })
    );
    expect(onSuccess).toHaveBeenCalledWith({ txId: 'tx-fund-1', rotatedBurner: undefined });
  });

  it('blocks direct funding on dirtyApprovals until user rotates or revokes & funds', async () => {
    const onFundSubmitOverride = jest.fn().mockResolvedValue({ status: 'submitted', txId: 'tx-clean-1' });

    render(
      <ShieldFundDrawer
        accountPublicKey="pk-1"
        burner={makeBurner({
          dirtyApprovals: true,
          activeApprovals: [
            {
              chainId: 8453,
              tokenAddress: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
              spender: '0x2222222222222222222222222222222222222222',
              amount: '100',
              isUnlimited: true,
              standard: 'erc20',
              updatedAt: 1_000
            }
          ]
        })}
        chainId={8453}
        actions={actions}
        availableMidenBaseUnitsOverride={50_000_000n}
        onFundSubmitOverride={onFundSubmitOverride}
        onClose={jest.fn()}
      />
    );

    expect(screen.getByTestId('shield-dirty-approvals-warning')).toBeInTheDocument();
    expect(screen.queryByTestId('shield-fund-submit-btn')).toBeNull();

    fireEvent.click(screen.getByTestId('shield-dirty-revoke-btn'));
    await waitFor(() =>
      expect(onFundSubmitOverride).toHaveBeenCalledWith({
        amountUsd: '50',
        dirtyAction: 'revoke-and-fund'
      })
    );
  });

  it('disables Fund Burner when Miden available balance is $0.00', () => {
    render(
      <ShieldFundDrawer
        accountPublicKey="pk-1"
        burner={makeBurner()}
        chainId={8453}
        actions={actions}
        availableMidenBaseUnitsOverride={0n}
        onClose={jest.fn()}
      />
    );
    expect(screen.getByTestId('shield-fund-insufficient')).toBeInTheDocument();
    expect(screen.getByTestId('shield-fund-submit-btn')).toBeDisabled();
  });
});
