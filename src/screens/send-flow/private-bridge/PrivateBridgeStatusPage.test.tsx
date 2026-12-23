import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import type { PrivateBridgeState } from 'lib/private-bridge/row';
import type { PrivateBridgeView } from 'lib/private-bridge/use-private-bridges';

import { PrivateBridgeHome, PrivateBridgeStatusPage } from './PrivateBridgeStatusPage';

const NOW = 1_800_000_000_000;
let mockViews: PrivateBridgeView[] = [];
const mockCancel = jest.fn();
const mockWake = jest.fn();
const mockNavigate = jest.fn();

jest.mock('lib/private-bridge/use-private-bridges', () => ({
  usePrivateBridge: () => mockViews[0] ?? null,
  useOpenPrivateBridges: () => mockViews
}));
jest.mock('lib/private-bridge/cancel', () => ({ cancelAndTakeBack: (id: string) => mockCancel(id) }));
jest.mock('lib/miden/activity', () => ({ requestSWTransactionProcessing: () => mockWake() }));
jest.mock('lib/miden/transaction', () => ({ startBackgroundTransactionProcessing: jest.fn() }));
jest.mock('lib/miden/front/guardian-sync', () => ({ zustandProvider: {} }));
jest.mock('lib/miden/front', () => ({
  useMidenContext: () => ({ signTransaction: jest.fn() }),
  useAllAccounts: () => [{ publicKey: 'account', name: 'Savings' }]
}));
jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isExtension: () => true }));
jest.mock('app/hooks/useNowSec', () => ({ useNowSec: () => 1_800_000_000 }));
jest.mock('lib/remote-config/use-feature-availability', () => ({ useBridgeConfigSnapshot: () => ({ config: null }) }));
jest.mock('lib/walletconnect/config', () => ({
  ...jest.requireActual('lib/walletconnect/config'),
  getChain: () => ({ name: 'Base Sepolia' })
}));
jest.mock('lib/woozie', () => ({
  navigate: (path: string) => mockNavigate(path),
  Redirect: ({ to }: { to: string }) => <p data-testid="redirect">{to}</p>
}));
interface PartProps {
  onCancel?: () => void;
  onTakeBack?: () => void;
  takingBack?: boolean;
  notice?: React.ReactNode;
  accountName?: string;
  releaseAt?: number;
  now?: number;
}
jest.mock('./PrivateBridgeStatus', () => {
  const part =
    (name: string) =>
    ({ onCancel, onTakeBack, takingBack, notice, accountName, releaseAt, now }: PartProps) => (
      <div
        data-testid={name}
        data-busy={String(Boolean(takingBack))}
        data-sending={String((now ?? 0) >= (releaseAt ?? 0))}
      >
        {(onCancel ?? onTakeBack) && <button data-testid="take-back" onClick={onCancel ?? onTakeBack} />}
        {notice}
        {accountName}
      </div>
    );
  return {
    PrivateBridgeWaiting: part('waiting'),
    PrivateBridgeFailed: part('failed'),
    PrivateBridgeArrived: part('arrived'),
    PrivateBridgeReturned: part('returned')
  };
});

const viewOf = (state: PrivateBridgeState, more: Partial<PrivateBridgeView> = {}): PrivateBridgeView => ({
  txId: 'tx-1',
  accountId: 'account',
  state,
  canTakeBack: false,
  amount: 2_000_000n,
  total: 2_011_190n,
  destinationAddress: '0x1111111111111111111111111111111111111111',
  destinationChainId: 84532,
  createdAt: NOW - 3_600_000,
  releaseAt: NOW + 3_600_000,
  ...more
});
const waiting: PrivateBridgeState = { kind: 'waiting', releaseAt: NOW + 3_600_000, sendUnconfirmed: false };
const show = (state: PrivateBridgeState, more?: Partial<PrivateBridgeView>) => {
  mockViews = [viewOf(state, more)];
  render(<PrivateBridgeStatusPage txId="tx-1" />);
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

it.each<[string, PrivateBridgeState]>([
  ['waiting', waiting],
  ['waiting', { kind: 'releasing', releaseAt: NOW, stalled: false }],
  ['failed', { kind: 'releasing', releaseAt: NOW, stalled: true }],
  ['waiting', { kind: 'released', payout: 'pending' }],
  ['arrived', { kind: 'paid' }],
  ['failed', { kind: 'returning', takeBackTxId: 'tx-2' }],
  ['returned', { kind: 'taken_back' }],
  ['failed', { kind: 'needs_take_back', reason: 'cancelled' }]
])('shows %s for the state %o', (part, state) => {
  show(state);
  expect(screen.getByTestId(part)).toBeTruthy();
});

it.each<[string, PrivateBridgeState]>([
  ['/generating-transaction/tx-1', { kind: 'sending' }],
  ['/generating-transaction/tx-1', { kind: 'not_sent' }],
  ['/history-details/tx-1', { kind: 'released', payout: 'delayed' }],
  ['/history-details/tx-1', { kind: 'released', payout: 'failed' }]
])('opens %s for the state %o', (path, state) => {
  show(state);
  expect(screen.getByTestId('redirect').textContent).toBe(path);
});

it('opens the Activity page for a record that it cannot read', () => {
  show({ kind: 'unreadable' }, { amount: undefined, releaseAt: undefined });
  expect(screen.getByTestId('redirect').textContent).toBe('/history-details/tx-1');
});

it('gives no cancel after the release', () => {
  show({ kind: 'released', payout: 'pending' });
  expect(screen.queryByTestId('take-back')).toBeNull();
  expect(screen.getByTestId('waiting').dataset.sending).toBe('true');
});

it('wakes the worker after a cancel', async () => {
  mockCancel.mockResolvedValue({ kind: 'taking_back', takeBackTxId: 'tx-2' });
  show(waiting);
  await act(async () => {
    fireEvent.click(screen.getByTestId('take-back'));
  });
  expect(mockCancel).toHaveBeenCalledWith('tx-1');
  expect(mockWake).toHaveBeenCalledTimes(1);
});

it('says why a cancel did nothing', async () => {
  show(waiting);
  mockCancel.mockResolvedValueOnce({ kind: 'release_won' });
  await act(async () => {
    fireEvent.click(screen.getByTestId('take-back'));
  });
  expect(screen.getByText('privateBridgeReleaseWon')).toBeTruthy();
  mockCancel.mockRejectedValueOnce(new Error('offline'));
  await act(async () => {
    fireEvent.click(screen.getByTestId('take-back'));
  });
  expect(screen.getByText('privateBridgeTakeBackFailed')).toBeTruthy();
  expect(mockWake).not.toHaveBeenCalled();
});

it('puts the bridge that needs the user on Home, before a newer one', () => {
  mockViews = [
    viewOf(waiting, { txId: 'newer' }),
    viewOf({ kind: 'needs_take_back', reason: 'cancelled' }, { txId: 'older' })
  ];
  render(<PrivateBridgeHome accountId="account" />);
  const row = screen.getByTestId('private-bridge-home-row');
  expect(row.dataset.state).toBe('failed');
  fireEvent.click(row);
  expect(mockNavigate).toHaveBeenCalledWith('/private-bridge/older');
});

it('shows nothing on Home without an open bridge', () => {
  mockViews = [];
  const { container } = render(<PrivateBridgeHome accountId="account" />);
  expect(container.innerHTML).toBe('');
});
