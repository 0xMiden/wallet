import React from 'react';

import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';

import type { RelayJobRef } from 'lib/evm-relay/types';
import type { ITransaction } from 'lib/miden/db/types';
import type { AssetMetadata } from 'lib/miden/metadata/types';
import type { FailedNoteClaim } from 'lib/miden/transaction/failed-claims';

import {
  canRelayAgain,
  hasOpenRelayJob,
  RelayDepositProgress,
  relayDepositProgressOf,
  useOpenRelayJob
} from './RelayDepositProgress';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
const mockUseUserVisibleError = jest.fn();
jest.mock('lib/telemetry/use-user-visible-error', () => ({
  useUserVisibleError: (...args: unknown[]) => mockUseUserVisibleError(...args)
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));
const mockNavigate = jest.fn();
jest.mock('lib/woozie', () => ({ navigate: (...args: unknown[]) => mockNavigate(...args) }));
const mockAssetsMetadata: Record<string, AssetMetadata> = {
  'eth-faucet': { symbol: 'ETH', name: 'Ether', decimals: 6 }
};
jest.mock('lib/store', () => ({
  useWalletStore: (select: (state: { assetsMetadata: Record<string, AssetMetadata> }) => unknown) =>
    select({ assetsMetadata: mockAssetsMetadata })
}));
jest.mock('app/hooks/useMidenFaucetId', () => ({ __esModule: true, default: () => null }));

const JOB: RelayJobRef = { chainId: 1, id: `0x${'ab'.repeat(32)}`, deadline: 1 };

let mockNext: ((row: ITransaction | undefined) => void) | undefined;
let mockError: ((error: unknown) => void) | undefined;
const mockUnsubscribe = jest.fn();
jest.mock('lib/dexie-live-query', () => ({
  subscribeToLiveQuery: (
    _query: unknown,
    observer: { next: (row: ITransaction | undefined) => void; error: (error: unknown) => void }
  ) => {
    mockNext = observer.next;
    mockError = observer.error;
    return mockUnsubscribe;
  }
}));

// The failed claim of the deposit note: none unless a case sets one; undefined is a read that has not landed.
let mockClaimFailure: FailedNoteClaim | null | undefined = null;
jest.mock('./useDepositClaimFailure', () => ({
  useDepositClaimFailure: () => mockClaimFailure
}));
jest.mock('./DepositClaimFailure', () => ({
  DepositClaimFailure: ({ failure, symbol }: { failure: FailedNoteClaim; symbol: string }) => (
    <div data-testid="deposit-claim-failure" data-claim-id={failure.claimId}>
      {symbol}
    </div>
  )
}));

/** A row as the read gives it: only `extraInputs` matters here. */
const rowWith = (extraInputs: Record<string, unknown>): ITransaction => {
  const row: ITransaction = Object.create(null);
  return Object.assign(row, { id: 'tx', extraInputs });
};

describe('relayDepositProgressOf', () => {
  it.each([
    [undefined, { kind: 'processing', step: 0 }],
    ['submitting', { kind: 'processing', step: 1 }],
    ['delivering', { kind: 'processing', step: 1 }],
    ['ready', { kind: 'processing', step: 2 }],
    ['received', { kind: 'success' }],
    ['failed', { kind: 'failed' }]
  ] satisfies [Parameters<typeof relayDepositProgressOf>[0], ReturnType<typeof relayDepositProgressOf>][])(
    'reads %s',
    (phase, expected) => {
      expect(relayDepositProgressOf(phase)).toEqual(expected);
    }
  );
});

describe('hasOpenRelayJob', () => {
  it('is true only for a relay job in a phase that is not final', () => {
    expect(hasOpenRelayJob({ phase: 'submitting', relayJob: JOB })).toBe(true);
    expect(hasOpenRelayJob({ phase: 'delivering', relayJob: JOB })).toBe(true);
    expect(hasOpenRelayJob({ phase: 'failed', relayJob: JOB })).toBe(false);
    expect(hasOpenRelayJob({ phase: 'received', relayJob: JOB })).toBe(false);
    expect(hasOpenRelayJob({ phase: 'submitting' })).toBe(false);
  });
});

describe('canRelayAgain', () => {
  it('is true only for a failed row that recorded no deposit transaction', () => {
    expect(canRelayAgain({ phase: 'failed' })).toBe(true);
    expect(canRelayAgain({ phase: 'failed', evmTxHash: `0x${'cd'.repeat(32)}` })).toBe(false);
    expect(canRelayAgain({ phase: 'submitting' })).toBe(false);
    expect(canRelayAgain({ phase: 'received' })).toBe(false);
    expect(canRelayAgain(undefined)).toBe(false);
  });

  it('is false for a failed row whose funds left the relay address without a deposit hash', () => {
    // Epoch took the deposit into The Compact and refused the allocation: the row fails with the lock and no hash.
    const epochLockedDeposit = {
      sponsorAddress: `0x${'ab'.repeat(20)}`,
      chainId: 42161,
      lockId: '7',
      tokenAddress: `0x${'00'.repeat(20)}`,
      isNative: true,
      amount: '1000',
      taskTypeString: 'task',
      intentData: {},
      lockedAt: 1_700_000_000
    };
    expect(canRelayAgain({ phase: 'failed', epochLockedDeposit })).toBe(false);
    // An allocated deposit has its intent nonce: the funds are with Epoch.
    expect(canRelayAgain({ phase: 'failed', intentNonce: '12' })).toBe(false);
  });
});

describe('useOpenRelayJob', () => {
  beforeEach(() => {
    mockNext = undefined;
    mockError = undefined;
    jest.clearAllMocks();
  });

  it('reads nothing without a row id', () => {
    const { result } = renderHook(() => useOpenRelayJob(null));
    expect(result.current).toBe(false);
    expect(mockNext).toBeUndefined();
  });

  it('follows the row, and keeps the last answer when a read fails', () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { result, unmount } = renderHook(() => useOpenRelayJob('tx'));
    act(() => mockNext?.(rowWith({ phase: 'submitting', relayJob: JOB })));
    expect(result.current).toBe(true);
    act(() => mockError?.(new Error('read failed')));
    expect(result.current).toBe(true);
    act(() => mockNext?.(rowWith({ phase: 'failed', relayJob: JOB })));
    expect(result.current).toBe(false);
    act(() => mockNext?.(undefined));
    expect(result.current).toBe(false);
    unmount();
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe('RelayDepositProgress', () => {
  afterEach(() => {
    mockClaimFailure = null;
  });

  const renderProgress = (actions: { onDepositAgain?: () => void; onRelayAgain?: () => void } = {}) =>
    render(
      <RelayDepositProgress
        txId="tx"
        sent={{ value: { amount: 150n, decimals: 2 }, symbol: 'USDC', rounding: 'exact' }}
        received={{ value: { amount: '1.5' }, symbol: 'USDCx', rounding: 'down' }}
        networkName="Base"
        routeName="USDCx"
        slow={false}
        onDone={jest.fn()}
        onDepositAgain={actions.onDepositAgain ?? jest.fn()}
        onRelayAgain={actions.onRelayAgain}
      />
    );

  describe('of a failed deposit', () => {
    const SPONSOR = '0x00000000000000000000000000000000000000AA';
    const lock = {
      sponsorAddress: SPONSOR,
      chainId: 8453,
      lockId: '42',
      tokenAddress: '0x0000000000000000000000000000000000000002',
      isNative: false,
      amount: '1000000',
      taskTypeString: 'task',
      intentData: { amount: '1' },
      lockedAt: 1
    };
    const ROW_ERROR = 'Your funds are still at your deposit address.';

    it('opens the recovery of its lock, and does not show the message of the row', () => {
      renderProgress({ onRelayAgain: jest.fn() });
      act(() => mockNext?.(rowWith({ phase: 'failed', error: ROW_ERROR, epochLockedDeposit: lock })));

      expect(screen.getByTestId('deposit-processing-failed')).toHaveTextContent(/^depositFlowRelayLocked$/);
      expect(screen.queryByTestId('deposit-processing-relay-again')).not.toBeInTheDocument();
      const recover = screen.getByTestId('deposit-processing-failure-action');
      expect(recover).toHaveTextContent('depositFlowRecoverDeposit');
      fireEvent.click(recover);
      expect(mockNavigate).toHaveBeenCalledWith(`/settings/recover-funds/8453/42?address=${SPONSOR}`);
    });

    it('offers a new deposit after its lock was withdrawn without showing a failure', () => {
      const onDepositAgain = jest.fn();
      mockUseUserVisibleError.mockClear();
      renderProgress({ onDepositAgain });
      act(() =>
        mockNext?.(rowWith({ phase: 'failed', error: ROW_ERROR, epochLockedDeposit: { ...lock, withdrawnAt: 5 } }))
      );

      expect(screen.queryByTestId('deposit-processing-failed')).not.toBeInTheDocument();
      expect(screen.queryByText('bridgeDepositFailed')).not.toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.getByTestId('deposit-processing-withdrawn')).toHaveTextContent('epochDepositRelayWithdrawnBody');
      expect(screen.getByTestId('deposit-processing-withdrawn')).toHaveAttribute('role', 'status');
      for (const [errorId] of mockUseUserVisibleError.mock.calls) {
        expect(errorId).toBeNull();
      }
      const again = screen.getByTestId('deposit-processing-failure-action');
      expect(again).toHaveTextContent('depositFlowDepositAgain');
      fireEvent.click(again);
      expect(onDepositAgain).toHaveBeenCalledTimes(1);
    });

    it('keeps the message of the row and "Relay again" with no locked deposit', () => {
      const onRelayAgain = jest.fn();
      renderProgress({ onRelayAgain });
      act(() => mockNext?.(rowWith({ phase: 'failed', error: ROW_ERROR })));

      expect(screen.getByTestId('deposit-processing-failed')).toHaveTextContent(ROW_ERROR);
      expect(screen.queryByTestId('deposit-processing-failure-action')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('deposit-processing-relay-again'));
      expect(onRelayAgain).toHaveBeenCalledTimes(1);
    });

    it('offers no recovery of a lock that the wallet read empty', () => {
      renderProgress();
      act(() =>
        mockNext?.(rowWith({ phase: 'failed', error: 'refused', epochLockedDeposit: { ...lock, emptiedAt: 5 } }))
      );

      expect(screen.getByTestId('deposit-processing-failed')).toHaveTextContent('refused');
      expect(screen.queryByTestId('deposit-processing-failure-action')).not.toBeInTheDocument();
    });
  });

  it('shows the failed claim of the deposit note in place of the steps', () => {
    mockClaimFailure = {
      noteId: 'note-1',
      claimId: 'claim-1',
      failedAt: 1_700_000_000,
      failureCount: 1,
      nextAttemptAt: 1_700_000_900
    };
    renderProgress();
    act(() => mockNext?.(rowWith({ phase: 'ready' })));

    expect(screen.getByTestId('deposit-claim-failure')).toHaveAttribute('data-claim-id', 'claim-1');
    expect(screen.getByTestId('deposit-claim-failure')).toHaveTextContent('USDCx');
    expect(screen.getByTestId('deposit-badge')).toBeInTheDocument();
    expect(screen.queryByTestId('deposit-processing-steps')).not.toBeInTheDocument();
  });

  it('keeps the steps unchanged while no claim failed', () => {
    renderProgress();
    act(() => mockNext?.(rowWith({ phase: 'ready' })));

    expect(screen.queryByTestId('deposit-claim-failure')).not.toBeInTheDocument();
    expect(screen.getByTestId('deposit-processing-step-2')).toHaveAttribute('data-state', 'now');
  });

  it('shows a timed-out deposit as attested, not failed, while its claim read has not landed', () => {
    mockClaimFailure = undefined;
    renderProgress();
    act(() => mockNext?.(rowWith({ phase: 'failed', readyAt: 10, error: 'Bridge delivery timed out.' })));

    expect(screen.queryByTestId('deposit-processing-failed')).not.toBeInTheDocument();
    expect(screen.getByTestId('deposit-processing-step-2')).toHaveAttribute('data-state', 'now');
  });

  it('shows the credited amount and exact difference on the settled deposit receipt', () => {
    render(
      <RelayDepositProgress
        txId="tx"
        sent={{ value: { amount: 150n, decimals: 2 }, symbol: 'ETH', rounding: 'exact' }}
        received={{ value: { amount: '1.49' }, symbol: 'ETH', rounding: 'down' }}
        networkName="Base"
        routeName="Agglayer"
        slow={false}
        onDone={jest.fn()}
        onDepositAgain={jest.fn()}
      />
    );

    expect(screen.getByTestId('deposit-badge-received')).toHaveTextContent('1.49 ETH');

    act(() => mockNext?.(rowWith({ phase: 'delivering', outputAmount: '1.496' })));
    expect(screen.getByTestId('deposit-badge-received')).toHaveTextContent('1.496 ETH');

    act(() =>
      mockNext?.({
        ...rowWith({ phase: 'received', outputAmount: '1.496' }),
        amount: 1_497_000n,
        faucetId: 'eth-faucet'
      })
    );

    expect(screen.getByTestId('deposit-success-received')).toHaveTextContent('1.497 ETH');
    expect(screen.getByTestId('deposit-success-fee')).toHaveTextContent('0.003 ETH');
    expect(screen.getByTestId('deposit-success-fee')).toHaveTextContent('depositFlowFundedMinusReceived');

    act(() =>
      mockNext?.({
        ...rowWith({ phase: 'received', outputAmount: '1.496' }),
        amount: 1_497_000n,
        faucetId: 'unknown-faucet'
      })
    );
    expect(screen.getByTestId('deposit-success-received')).toHaveTextContent(/^received\s*ETH$/);
    expect(screen.queryByTestId('deposit-success-fee')).not.toBeInTheDocument();
  });
});
