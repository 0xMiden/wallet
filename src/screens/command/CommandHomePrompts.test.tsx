import React from 'react';

import { render, screen } from '@testing-library/react';

import { CommandHomePrompts } from './CommandHomePrompts';

let mockRawNotes: Array<{ id: string; peerSwapPayback?: boolean; receivedAt?: number }> = [{ id: 'unfiltered-note' }];
const mockManualNotes = [{ id: 'manual-note' }];
const mockBalances = [{ tokenId: 'known-token' }];
const mockPrices = { knownToken: { price: 5 } };
const mockFailedClaimNoteIds: ReadonlySet<string> = new Set(['failed-note']);
const mockExcludeAutoManagedNotes = jest.fn(
  (_notes: unknown, _fee: string, _enabled: boolean, _floor: number, _failed: ReadonlySet<string>, _nowSec?: number) =>
    mockManualNotes
);
let mockCached = false;
let mockNowSec = 1_800_000_000;

jest.mock('app/hooks/useNativeFeeFaucetId', () => ({ __esModule: true, default: () => 'native-fee-token' }));
jest.mock('app/hooks/useVerificationBaseFee', () => ({ useClaimFloorBaseFee: () => 5 }));
jest.mock('app/templates/HomePrompts', () => ({
  __esModule: true,
  default: ({
    account,
    balances,
    balancesLoading,
    claimableNotes,
    fundingNotes,
    tokenPrices,
    requireReadableHiddenNotes
  }: {
    account: { publicKey: string };
    balances: unknown[];
    balancesLoading: boolean;
    claimableNotes: Array<{ id: string }>;
    fundingNotes?: Array<{ id: string }>;
    tokenPrices: unknown;
    requireReadableHiddenNotes: boolean;
  }) => (
    <div
      data-testid="home-prompts-inputs"
      data-address={account.publicKey}
      data-balances={balances === mockBalances ? 'current' : 'wrong'}
      data-loading={String(balancesLoading)}
      data-attention={claimableNotes === mockManualNotes ? 'filtered' : 'wrong'}
      data-funding={fundingNotes === undefined ? 'unloaded' : fundingNotes === mockRawNotes ? 'unfiltered' : 'wrong'}
      data-funding-ids={fundingNotes === undefined ? 'unloaded' : fundingNotes.map(note => note.id).join(',')}
      data-prices={tokenPrices === mockPrices ? 'current' : 'wrong'}
      data-require-readable-hidden-notes={String(requireReadableHiddenNotes)}
    />
  )
}));
jest.mock('lib/miden/front', () => ({
  useAccount: () => ({ publicKey: 'current-account' }),
  useAllTokensBaseMetadata: () => [],
  useAllBalances: () => ({ data: mockBalances, isLoading: false })
}));
jest.mock('lib/miden/front/claimable-notes', () => ({
  useClaimableNotes: () => ({ data: mockRawNotes, isFallback: mockCached })
}));
jest.mock('lib/miden/front/auto-managed-notes', () => ({
  excludeAutoManagedNotes: (...args: [unknown, string, boolean, number, ReadonlySet<string>, number | undefined]) =>
    mockExcludeAutoManagedNotes(...args),
  useFailedClaimNoteIds: () => mockFailedClaimNoteIds,
  usePeerSwapPaybackNowSec: () => mockNowSec
}));
jest.mock('lib/settings/helpers', () => ({ isAutoConsumeEnabled: () => true }));
jest.mock('lib/store', () => ({
  useWalletStore: (pick: (state: { tokenPrices: typeof mockPrices }) => unknown) => pick({ tokenPrices: mockPrices })
}));

afterEach(() => {
  mockRawNotes = [{ id: 'unfiltered-note' }];
  mockCached = false;
  mockNowSec = 1_800_000_000;
  mockExcludeAutoManagedNotes.mockClear();
});

it('hands the existing notice controller current account, balances, prices and distinct filtered/unfiltered note lists', () => {
  const view = render(<CommandHomePrompts />);
  const prompts = screen.getByTestId('home-prompts-inputs');
  expect(prompts).toHaveAttribute('data-address', 'current-account');
  expect(prompts).toHaveAttribute('data-balances', 'current');
  expect(prompts).toHaveAttribute('data-loading', 'false');
  expect(prompts).toHaveAttribute('data-attention', 'filtered');
  expect(prompts).toHaveAttribute('data-funding', 'unfiltered');
  expect(prompts).toHaveAttribute('data-prices', 'current');
  expect(prompts).toHaveAttribute('data-require-readable-hidden-notes', 'true');
  expect(mockExcludeAutoManagedNotes).toHaveBeenCalledWith(
    mockRawNotes,
    'native-fee-token',
    true,
    5,
    mockFailedClaimNoteIds,
    1_800_000_000
  );
  mockCached = true;
  view.rerender(<CommandHomePrompts />);
  expect(prompts).toHaveAttribute('data-funding', 'unloaded');
});

it('passes unfiltered live claimableNotes as fundingNotes even while a peer swap payback is held', () => {
  mockNowSec = 1_800_000_000;
  mockRawNotes = [{ id: 'peer-held', peerSwapPayback: true, receivedAt: mockNowSec - 590 }, { id: 'faucet-mint' }];
  const view = render(<CommandHomePrompts />);
  expect(screen.getByTestId('home-prompts-inputs')).toHaveAttribute('data-funding', 'unfiltered');
  expect(screen.getByTestId('home-prompts-inputs')).toHaveAttribute('data-funding-ids', 'peer-held,faucet-mint');

  mockNowSec = 1_800_000_010;
  view.rerender(<CommandHomePrompts />);
  expect(screen.getByTestId('home-prompts-inputs')).toHaveAttribute('data-funding', 'unfiltered');
  expect(screen.getByTestId('home-prompts-inputs')).toHaveAttribute('data-funding-ids', 'peer-held,faucet-mint');
});
