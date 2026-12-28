import { act, renderHook, waitFor } from '@testing-library/react';

import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import type { FailedNoteClaim } from 'lib/miden/transaction/failed-claims';

import { useDepositClaimFailure } from './useDepositClaimFailure';

type Observer = { next: (value: FailedNoteClaim | null) => void; error: (error: unknown) => void };
const mockObservers: Observer[] = [];
const mockQueries: Array<() => Promise<FailedNoteClaim | null>> = [];
const mockUnsubscribe = jest.fn();
jest.mock('lib/dexie-live-query', () => ({
  subscribeToLiveQuery: (query: () => Promise<FailedNoteClaim | null>, observer: Observer) => {
    mockQueries.push(query);
    mockObservers.push(observer);
    return mockUnsubscribe;
  }
}));
const mockRead = jest.fn();
jest.mock('lib/miden/activity/bridge-in-claim', () => ({
  canShowDepositClaimFailure: (row: ITransaction) => row.extraInputs?.phase === 'ready',
  readDepositClaimFailure: (...args: unknown[]) => mockRead(...args)
}));
const mockGetNativeAssetId = jest.fn();
jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetId: () => mockGetNativeAssetId()
}));

const depositIn = (phase: 'ready' | 'received'): ITransaction => ({
  id: 'deposit-1',
  type: 'bridged-receive',
  accountId: 'account',
  status: ITransactionStatus.Completed,
  displayIcon: 'RECEIVE',
  initiatedAt: 1,
  extraInputs: { provider: 'usdcx', phase, sourceAddress: '0x', sourceAmount: '1', sourceSymbol: 'USDC' }
});

const FAILURE: FailedNoteClaim = {
  noteId: 'note-1',
  claimId: 'claim-1',
  failedAt: 1,
  failureCount: 1,
  nextAttemptAt: 901
};

beforeEach(() => {
  mockObservers.length = 0;
  mockQueries.length = 0;
  jest.clearAllMocks();
  mockGetNativeAssetId.mockResolvedValue('native-faucet');
});

describe('useDepositClaimFailure', () => {
  it('reads null at once and reads nothing for a deposit that cannot show a failed claim', () => {
    const { result } = renderHook(() => useDepositClaimFailure(depositIn('received')));

    expect(result.current).toBeNull();
    expect(mockGetNativeAssetId).not.toHaveBeenCalled();
  });

  it('is undefined until the first read lands, then follows each push', async () => {
    const deposit = depositIn('ready');
    const { result } = renderHook(() => useDepositClaimFailure(deposit));
    expect(result.current).toBeUndefined();

    await waitFor(() => expect(mockObservers).toHaveLength(1));
    mockRead.mockResolvedValue(FAILURE);
    await expect(mockQueries[0]!()).resolves.toEqual(FAILURE);
    expect(mockRead).toHaveBeenCalledWith(deposit, 'native-faucet');

    act(() => mockObservers[0]!.next(FAILURE));
    expect(result.current).toEqual(FAILURE);
    act(() => mockObservers[0]!.next(null));
    expect(result.current).toBeNull();
  });

  it('reads as no failure when the native asset cannot be read, so no screen waits on it', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockGetNativeAssetId.mockRejectedValue(new Error('no native asset'));
    const { result } = renderHook(() => useDepositClaimFailure(depositIn('ready')));

    await waitFor(() => expect(result.current).toBeNull());
    warn.mockRestore();
  });

  it('drops the failure of a previous phase and unsubscribes', async () => {
    const { result, rerender, unmount } = renderHook(({ row }) => useDepositClaimFailure(row), {
      initialProps: { row: depositIn('ready') }
    });
    await waitFor(() => expect(mockObservers).toHaveLength(1));
    act(() => mockObservers[0]!.next(FAILURE));
    expect(result.current).toEqual(FAILURE);

    rerender({ row: depositIn('received') });
    expect(result.current).toBeNull();
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
    unmount();
  });
});
