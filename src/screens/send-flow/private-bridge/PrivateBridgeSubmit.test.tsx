import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { PrivateBridgeError } from 'lib/private-bridge/errors';

import { PrivateBridgeSubmit } from './PrivateBridgeSubmit';

const mockCosts = jest.fn();
const mockInitiate = jest.fn();
const mockConfirm = jest.fn();
const mockAssess = jest.fn();
const mockNavigate = jest.fn();
const mockWake = jest.fn();
let mockBalance = 100;

jest.mock('lib/private-bridge/initiate', () => ({
  readPrivateBridgeCosts: (amount: bigint) => mockCosts(amount),
  initiatePrivateBridge: (args: object) => mockInitiate(args),
  releaseTimeFor: (hours: number, now: number) => now + hours * 3_600_000
}));
jest.mock('lib/biometric', () => ({ confirmSensitiveAction: () => mockConfirm() }));
jest.mock('lib/miden/back/protector-probe', () => ({ probeHardwareProtector: jest.fn() }));
jest.mock('lib/miden/activity', () => ({ requestSWTransactionProcessing: () => mockWake() }));
jest.mock('lib/miden/front', () => ({
  useAccount: () => ({ publicKey: 'account' }),
  useAllTokensBaseMetadata: () => ({}),
  useAllBalances: () => ({ data: [{ tokenId: 'usdcx', balance: mockBalance }] })
}));
jest.mock('lib/store', () => {
  const state = {
    assessSpendingLimit: (...args: unknown[]) => mockAssess(...args),
    readSpendingLimit: jest.fn(),
    setLastCompletedTxHash: jest.fn(),
    assetsMetadata: {}
  };
  return {
    useWalletStore: Object.assign((select: (value: typeof state) => unknown) => select(state), {
      getState: () => state
    })
  };
});
jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: () => true,
  isMobile: () => false
}));
jest.mock('lib/usdcx/use-burn-minimum', () => ({ useBurnMinimum: () => 1_000_000n }));
jest.mock('lib/woozie', () => ({
  ...jest.requireActual('lib/woozie'),
  navigate: (...args: unknown[]) => mockNavigate(...args)
}));
jest.mock('app/env', () => ({ useAppEnv: () => ({ fullPage: false }) }));
jest.mock('app/hooks/useNetworkFeeEstimate', () => ({
  useNetworkFeeEstimateDetails: () => ({ amount: 200n, decimals: 6, faucetId: 'usdcx', symbol: 'USDCx' })
}));
jest.mock('components/NetworkModeBanner', () => ({ NetworkModeBanner: () => null }));
jest.mock('components/TokenLogo', () => ({ TokenLogo: () => null }));
jest.mock('components/SpendingLimitChallenge', () => ({
  SpendingLimitChallenge: ({ onResult }: { onResult: (value: object) => void }) => (
    <button data-testid="challenge" onClick={() => onResult({ accountId: 'account' })} />
  )
}));
jest.mock('../UsdcxPayoutRows', () => ({ UsdcxPayoutRows: () => null }));
jest.mock('./PrivateBridgeReview', () => ({
  CancelNote: () => <p data-testid="cancel-note" />,
  PrivateBridgeReviewRows: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  RoundAmountNotice: ({ onUse }: { onUse: (amount: bigint) => void }) => (
    <button data-testid="round" onClick={() => onUse(50_000_000n)} />
  )
}));

const costsOf = (amount: bigint) => ({
  amount,
  passthroughFee: 10_000n,
  sponsorship: 1_190n,
  total: amount + 11_190n
});

const show = async (initialAmount = '60') => {
  render(
    <PrivateBridgeSubmit
      destination={{
        recipient: '0x1111111111111111111111111111111111111111',
        tokenId: 'usdcx',
        networkId: 'base-sepolia',
        networkName: 'Base Sepolia',
        chainId: 84532
      }}
      initialAmount={initialAmount}
      crowd={[{ hours: 24, typical: 60, quiet: 20 }]}
      hours={24}
      now={1_000}
      onBack={jest.fn()}
    />
  );
  await act(async () => {});
};
const submit = () => screen.getByTestId('private-bridge-submit');

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  mockBalance = 100;
  mockCosts.mockImplementation(async (amount: bigint) => costsOf(amount));
  mockInitiate.mockResolvedValue('tx-1');
  mockConfirm.mockResolvedValue(true);
  mockAssess.mockResolvedValue(undefined);
});

it('queues what the review shows, wakes the worker and opens the transaction', async () => {
  await show();
  await act(async () => {
    fireEvent.click(submit());
    fireEvent.click(submit());
  });
  expect(mockAssess).toHaveBeenCalledWith('account', [{ faucetId: 'usdcx', amount: 60_011_190n }]);
  expect(mockInitiate).toHaveBeenCalledTimes(1);
  expect(mockInitiate.mock.calls[0]?.[0]).toMatchObject({
    amount: 60_000_000n,
    destinationChainId: 84532,
    hours: 24,
    reviewed: costsOf(60_000_000n)
  });
  expect(mockWake).toHaveBeenCalledTimes(1);
  expect(mockNavigate).toHaveBeenCalledWith('/generating-transaction/tx-1', expect.anything());
});

it('reads the costs again for a rounder amount and sends that amount', async () => {
  await show();
  await act(async () => {
    fireEvent.click(screen.getByTestId('round'));
  });
  await act(async () => {
    fireEvent.click(submit());
  });
  expect(mockInitiate.mock.calls[0]?.[0]).toMatchObject({ amount: 50_000_000n, reviewed: costsOf(50_000_000n) });
});

it('refuses an amount whose fees are more than the balance', async () => {
  mockBalance = 60.0113;
  await show();
  expect(submit().hasAttribute('disabled')).toBe(true);
  expect(screen.getByTestId('review-error')).toBeTruthy();
});

it('sends nothing when the user does not confirm', async () => {
  mockConfirm.mockResolvedValue(false);
  await show();
  await act(async () => {
    fireEvent.click(submit());
  });
  expect(mockInitiate).not.toHaveBeenCalled();
  expect(submit().hasAttribute('disabled')).toBe(false);
});

it('shows a changed cost, reads it again and lets the user try again', async () => {
  mockInitiate.mockRejectedValueOnce(new PrivateBridgeError('cost_changed'));
  await show();
  await act(async () => {
    fireEvent.click(submit());
  });
  expect(screen.getByTestId('review-error').textContent).toContain('privateBridgeCostChanged');
  expect(mockCosts).toHaveBeenCalledTimes(2);
  await act(async () => {
    fireEvent.click(submit());
  });
  expect(mockInitiate).toHaveBeenCalledTimes(2);
});

it('asks for the password above the spending limit, then sends with its answer', async () => {
  mockAssess.mockResolvedValue({ accountId: 'account', breach: {} });
  await show();
  await act(async () => {
    fireEvent.click(submit());
  });
  expect(mockInitiate).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(screen.getByTestId('challenge'));
  });
  await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
  expect(mockInitiate.mock.calls[0]?.[0]).toMatchObject({ spendingLimitAuthorization: { accountId: 'account' } });
});

it('keeps the action off until the costs are read', async () => {
  mockCosts.mockRejectedValueOnce(new Error('offline'));
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  await show();
  expect(submit().hasAttribute('disabled')).toBe(true);
  await act(async () => {
    fireEvent.click(screen.getByTestId('private-bridge-costs-retry'));
  });
  expect(submit().hasAttribute('disabled')).toBe(false);
});
