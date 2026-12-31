import React, { type ReactNode } from 'react';

import { act, renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { Address } from 'viem';

import { PageActiveContext } from 'app/layouts/page-active';
import type { RelayChainConfig } from 'lib/remote-config/schema';

import type { RelayAccountQuery } from './client';
import { RelayMismatchError } from './errors';
import { CHAIN, EXECUTOR, FEE_RECIPIENT, NATIVE, RELAY_ADDRESS, SALT, USDC, upperHex } from './testing';
import type { RelayAccount } from './types';
import { useRelayAccount, useRelayRecoverySponsored, type RelayAccountTarget } from './use-relay-account';

const ACCOUNT: RelayAccount = {
  chainId: CHAIN.chainId,
  address: RELAY_ADDRESS,
  mode: 'sponsor',
  executor: EXECUTOR,
  feeRecipient: null,
  needsAuthorization: true,
  authorizationNonce: 0,
  salt: SALT,
  sequence: 0n,
  feeTokens: [],
  allowedTargets: null,
  balances: [{ token: USDC, balance: 5n }],
  relayerFunded: true
};

let mockRelayChain: RelayChainConfig | null = CHAIN;
jest.mock('lib/remote-config/use-feature-availability', () => ({ useBridgeConfigSnapshot: () => ({}) }));
jest.mock('lib/remote-config/values', () => ({
  selectRelayChain: (_snapshot: unknown, chainId: number) =>
    mockRelayChain?.chainId === chainId ? mockRelayChain : null
}));

const mockIsRelayAccountAddress = jest.fn((_address: string) => true);
jest.mock('./source', () => ({
  isRelayAccountAddress: (address: string) => mockIsRelayAccountAddress(address)
}));

const mockFetchRelayAccount = jest.fn(async (_query: RelayAccountQuery): Promise<RelayAccount> => ACCOUNT);
jest.mock('./client', () => ({
  fetchRelayAccount: (query: RelayAccountQuery) => mockFetchRelayAccount(query)
}));

function renderRelayAccount(target: RelayAccountTarget, active = true) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <PageActiveContext.Provider value={active}>{children}</PageActiveContext.Provider>
    </SWRConfig>
  );
  return renderHook(() => useRelayAccount(target), { wrapper });
}

beforeEach(() => {
  mockRelayChain = CHAIN;
  mockIsRelayAccountAddress.mockReset().mockReturnValue(true);
  mockFetchRelayAccount.mockReset().mockResolvedValue(ACCOUNT);
});

describe('useRelayAccount', () => {
  it('reads the account with its tokens while the page is on screen', async () => {
    const tokens: Address[] = [upperHex(USDC), NATIVE];
    const { result } = renderRelayAccount({ chainId: CHAIN.chainId, address: RELAY_ADDRESS, tokens });

    await waitFor(() => expect(result.current.account).toEqual(ACCOUNT));
    expect(mockFetchRelayAccount).toHaveBeenCalledWith({ chainId: CHAIN.chainId, address: RELAY_ADDRESS, tokens });
    expect(result.current.error).toBeUndefined();
  });

  it('reads again on refresh', async () => {
    const { result } = renderRelayAccount({ chainId: CHAIN.chainId, address: RELAY_ADDRESS });
    await waitFor(() => expect(result.current.account).toEqual(ACCOUNT));
    const later = { ...ACCOUNT, balances: [{ token: USDC, balance: 9n }] };
    mockFetchRelayAccount.mockResolvedValue(later);

    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.account).toEqual(later);
    expect(mockFetchRelayAccount).toHaveBeenCalledWith({ chainId: CHAIN.chainId, address: RELAY_ADDRESS, tokens: [] });
  });

  it('starts a new scope with no account, never with the answer of another scope of the address', async () => {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <PageActiveContext.Provider value>{children}</PageActiveContext.Provider>
      </SWRConfig>
    );
    const { result, rerender } = renderHook(
      ({ scope }: { scope: string }) => useRelayAccount({ chainId: CHAIN.chainId, address: RELAY_ADDRESS, scope }),
      { wrapper, initialProps: { scope: 'deposit-1' } }
    );
    await waitFor(() => expect(result.current.account).toEqual(ACCOUNT));

    // The bridge of the first deposit moved the funds. The second deposit must not see the old balance.
    const moved = { ...ACCOUNT, balances: [{ token: USDC, balance: 0n }] };
    let answer: (account: RelayAccount) => void = () => undefined;
    mockFetchRelayAccount.mockReturnValue(new Promise<RelayAccount>(resolve => (answer = resolve)));
    rerender({ scope: 'deposit-2' });
    expect(result.current.account).toBeUndefined();

    await act(async () => answer(moved));
    await waitFor(() => expect(result.current.account).toEqual(moved));
  });

  it('gives an account that fails the guards as an error, never as data', async () => {
    mockFetchRelayAccount.mockResolvedValue({ ...ACCOUNT, executor: FEE_RECIPIENT });
    const { result } = renderRelayAccount({ chainId: CHAIN.chainId, address: RELAY_ADDRESS });

    await waitFor(() => expect(result.current.error).toBeInstanceOf(RelayMismatchError));
    expect(result.current.account).toBeUndefined();
  });

  it.each<[string, RelayAccountTarget, boolean, RelayChainConfig | null]>([
    ['off screen', { chainId: CHAIN.chainId, address: RELAY_ADDRESS }, false, CHAIN],
    ['with no address', { chainId: CHAIN.chainId, address: undefined }, true, CHAIN],
    ['with no chain', { chainId: null, address: RELAY_ADDRESS }, true, CHAIN],
    ['while the relay does not serve the chain', { chainId: CHAIN.chainId, address: RELAY_ADDRESS }, true, null]
  ])('reads nothing %s', async (_name, target, active, chain) => {
    mockRelayChain = chain;
    const { result } = renderRelayAccount(target, active);

    await act(async () => {
      await Promise.resolve();
    });
    expect(mockFetchRelayAccount).not.toHaveBeenCalled();
    expect(result.current.account).toBeUndefined();
    expect(result.current.isLoading).toBe(false);
  });
});

describe('useRelayRecoverySponsored', () => {
  const renderSponsored = (sponsor: string | null, chainId: number) => {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <PageActiveContext.Provider value>{children}</PageActiveContext.Provider>
      </SWRConfig>
    );
    return renderHook(() => useRelayRecoverySponsored(sponsor, chainId), { wrapper });
  };

  it.each<[string, RelayAccount, boolean]>([
    ['sponsor mode', ACCOUNT, true],
    ['sponsor mode with sponsorsRecovery false', { ...ACCOUNT, sponsorsRecovery: false }, false],
    [
      'sponsor mode without sponsorsRecovery and Compact allowed',
      { ...ACCOUNT, allowedTargets: ['0x00000000000000171ede64904551eeDF3C6C9788'] },
      true
    ],
    [
      'sponsor mode without sponsorsRecovery and Compact excluded',
      { ...ACCOUNT, allowedTargets: [FEE_RECIPIENT] },
      false
    ],
    [
      'deduct mode with sponsorsRecovery true',
      { ...ACCOUNT, mode: 'deduct', feeRecipient: FEE_RECIPIENT, sponsorsRecovery: true },
      true
    ],
    [
      'deduct mode with sponsorsRecovery false',
      { ...ACCOUNT, mode: 'deduct', feeRecipient: FEE_RECIPIENT, sponsorsRecovery: false },
      false
    ],
    ['deduct mode without sponsorsRecovery', { ...ACCOUNT, mode: 'deduct', feeRecipient: FEE_RECIPIENT }, false]
  ])('returns %s -> %s', async (_name, account, expected) => {
    mockFetchRelayAccount.mockResolvedValue(account);
    const { result } = renderSponsored(RELAY_ADDRESS, CHAIN.chainId);
    await waitFor(() => expect(mockFetchRelayAccount).toHaveBeenCalled());
    await waitFor(() => expect(result.current).toBe(expected));
  });

  it('is false and skips fetching for non-relay sponsors or unserved chains', async () => {
    mockIsRelayAccountAddress.mockReturnValue(false);
    const a = renderSponsored(RELAY_ADDRESS, CHAIN.chainId);
    await act(async () => {
      await Promise.resolve();
    });
    expect(a.result.current).toBe(false);
    expect(mockFetchRelayAccount).not.toHaveBeenCalled();

    mockIsRelayAccountAddress.mockReturnValue(true);
    mockRelayChain = null;
    const b = renderSponsored(RELAY_ADDRESS, CHAIN.chainId);
    await act(async () => {
      await Promise.resolve();
    });
    expect(b.result.current).toBe(false);
    expect(mockFetchRelayAccount).not.toHaveBeenCalled();
  });

  it('stays false on fetch failure', async () => {
    mockFetchRelayAccount.mockRejectedValue(new Error('network'));
    const { result } = renderSponsored(RELAY_ADDRESS, CHAIN.chainId);
    await waitFor(() => expect(mockFetchRelayAccount).toHaveBeenCalled());
    expect(result.current).toBe(false);
  });

  it('does not poll every 10 seconds for the static sponsorship check', async () => {
    jest.useFakeTimers();
    try {
      const { result } = renderSponsored(RELAY_ADDRESS, CHAIN.chainId);
      await waitFor(() => expect(result.current).toBe(true));
      expect(mockFetchRelayAccount).toHaveBeenCalledTimes(1);

      await act(async () => {
        jest.advanceTimersByTime(20_000);
      });
      expect(mockFetchRelayAccount).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
