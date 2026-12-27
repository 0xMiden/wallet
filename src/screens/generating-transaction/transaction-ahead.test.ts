import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';

import {
  REFUSED_SETTLING_WINDOW_SEC,
  SETTLING_WINDOW_SEC,
  isBeforeApproval,
  transactionWaitOf,
  waitCopyKeys
} from './transaction-ahead';

jest.mock('lib/miden/sdk/helpers', () => ({ sameWalletAccountId: (a: string, b: string) => a === b }));

const NOW = 1_000;

const row = (overrides: Partial<ITransaction> = {}): ITransaction => ({
  id: 'send',
  type: 'send',
  accountId: 'account-a',
  status: ITransactionStatus.Queued,
  initiatedAt: NOW,
  displayIcon: 'SEND',
  ...overrides
});

const claim = (overrides: Partial<ITransaction> = {}): ITransaction =>
  row({
    id: 'claim',
    type: 'consume',
    status: ITransactionStatus.GeneratingTransaction,
    initiatedAt: NOW - 5,
    processingStartedAt: NOW - 4,
    ...overrides
  });

const settled = (completedAt: number, overrides: Partial<ITransaction> = {}) =>
  claim({ status: ITransactionStatus.Completed, completedAt, ...overrides });

describe('transactionWaitOf', () => {
  it('waits behind the claim that runs on the same account', () => {
    expect(transactionWaitOf(row(), [claim()], NOW)?.ahead?.id).toBe('claim');
  });

  it('waits behind the first eligible row that was queued before it', () => {
    const others = [
      row({ id: 'second', initiatedAt: NOW - 1 }),
      row({ id: 'first', initiatedAt: NOW - 2 }),
      row({ id: 'backing-off', initiatedAt: NOW - 9, nextEligibleAt: NOW + 15 }),
      row({ id: 'needs-phrase', initiatedAt: NOW - 9, awaitingRecoverySeed: true }),
      row({ id: 'later', initiatedAt: NOW + 1 })
    ];
    expect(transactionWaitOf(row(), others, NOW)?.ahead?.id).toBe('first');
  });

  it.each([
    ['another account', claim({ accountId: 'account-b' })],
    ['a backup receipt', claim({ restoredFromBackup: true })],
    ['a recovered row', claim({ recovered: true })],
    ['the row itself', claim({ id: 'send' })],
    ['a failed row', claim({ status: ITransactionStatus.Failed, completedAt: NOW })],
    ['a receipt that the pipeline did not run', settled(NOW, { processingStartedAt: undefined })],
    ['a claim that settled long ago', settled(NOW - SETTLING_WINDOW_SEC - 1)]
  ])('does not wait for %s', (_name, other) => {
    expect(transactionWaitOf(row(), [other], NOW)).toBeUndefined();
  });

  // The sequence of #2509. The first step must not run at any point of it before the Guardian takes the proposal.
  it('stays in the wait from the claim to the accepted proposal, through a pickup, a refusal and a second pickup', () => {
    const { Queued, GeneratingTransaction } = ITransactionStatus;
    const refused = { lastDeferral: 'guardian_backpressure' as const };
    const sequence: [ITransaction, ITransaction][] = [
      [row(), claim()],
      [row(), settled(NOW + 3)],
      [row({ stage: 'syncing' }), settled(NOW + 3)],
      [row({ status: GeneratingTransaction, stage: 'sending' }), settled(NOW + 3)],
      [row({ status: GeneratingTransaction, stage: 'creating-proposal' }), settled(NOW + 3)],
      [row({ status: Queued, stage: 'creating-proposal', guardianBusy: true, ...refused }), settled(NOW + 3)],
      [row({ status: GeneratingTransaction, stage: 'creating-proposal', ...refused }), settled(NOW + 3)]
    ];
    expect(sequence.map(([send, other]) => transactionWaitOf(send, [other], NOW + 20)?.ahead?.id)).toEqual(
      sequence.map(() => 'claim')
    );

    const accepted = row({ status: GeneratingTransaction, stage: 'signing-proposal', ...refused });
    expect(transactionWaitOf(accepted, [settled(NOW + 3)], NOW + 20)).toBeUndefined();
  });

  it.each([
    'signing-proposal',
    'signing-locally',
    'executing',
    'proving',
    'submitting',
    'confirming',
    'registering-guardian',
    'delivering',
    'guardian-syncing',
    'guardian-synced',
    'complete'
  ] as const)('does not re-enter the wait when stage returns to sending after %s is stamped', stamped => {
    const postProposalSending = row({
      status: ITransactionStatus.GeneratingTransaction,
      stage: 'sending',
      stageTimestamps: { syncing: NOW + 1, [stamped]: NOW + 10 },
      lastDeferral: 'guardian_backpressure'
    });
    expect(isBeforeApproval(postProposalSending)).toBe(false);
    expect(transactionWaitOf(postProposalSending, [settled(NOW + 3)], NOW + 20)).toBeUndefined();
  });

  it('still waits on pickup sending when stageTimestamps only records syncing or is absent', () => {
    const absentStamps = row({ status: ITransactionStatus.GeneratingTransaction, stage: 'sending' });
    const pickupSending = row({
      status: ITransactionStatus.GeneratingTransaction,
      stage: 'sending',
      stageTimestamps: { syncing: NOW + 1 }
    });
    expect(isBeforeApproval(absentStamps)).toBe(true);
    expect(isBeforeApproval(pickupSending)).toBe(true);
    expect(transactionWaitOf(absentStamps, [settled(NOW + 3)], NOW + 5)?.ahead?.id).toBe('claim');
    expect(transactionWaitOf(pickupSending, [settled(NOW + 3)], NOW + 5)?.ahead?.id).toBe('claim');
  });

  it('names the newest settled transaction', () => {
    const others = [settled(NOW - 20, { id: 'older' }), settled(NOW - 2, { id: 'newer' })];
    expect(transactionWaitOf(row(), others, NOW)?.ahead?.id).toBe('newer');
  });

  it('looks further back once the Guardian has refused the row, and waits with no name when nothing is found', () => {
    const refused = row({ guardianBusy: true, lastDeferral: 'guardian_backpressure' });
    const inWindow = settled(NOW - SETTLING_WINDOW_SEC - 1);
    expect(transactionWaitOf(refused, [inWindow], NOW)?.ahead?.id).toBe('claim');
    expect(transactionWaitOf(refused, [settled(NOW - REFUSED_SETTLING_WINDOW_SEC - 1)], NOW)).toEqual({});
  });

  it('does not blame a settled transaction for a non-busy requeue, but shows live blockers once eligible', () => {
    const rateLimited = row({ lastDeferral: 'guardian_rate_limited', nextEligibleAt: NOW + 45 });
    const earlier = row({ id: 'earlier', initiatedAt: NOW - 2 });
    expect(transactionWaitOf(rateLimited, [settled(NOW)], NOW)).toBeUndefined();
    expect(transactionWaitOf(rateLimited, [settled(NOW)], NOW + 45)).toBeUndefined();
    expect(transactionWaitOf(rateLimited, [claim()], NOW)).toBeUndefined();
    expect(transactionWaitOf(rateLimited, [earlier], NOW)).toBeUndefined();
    expect(transactionWaitOf(rateLimited, [claim()], NOW + 45)?.ahead?.id).toBe('claim');
    expect(transactionWaitOf(rateLimited, [earlier], NOW + 45)?.ahead?.id).toBe('earlier');
  });

  it('does not blame a running or queued transaction while the tracked row is in its own cooldown', () => {
    const cooling = row({ nextEligibleAt: NOW + 45 });
    const earlier = row({ id: 'earlier', initiatedAt: NOW - 5 });
    expect(transactionWaitOf(cooling, [claim()], NOW)).toBeUndefined();
    expect(transactionWaitOf(cooling, [earlier], NOW)).toBeUndefined();
    expect(transactionWaitOf(cooling, [earlier], NOW + 45)?.ahead?.id).toBe('earlier');

    const refusedCooling = row({
      guardianBusy: true,
      lastDeferral: 'guardian_backpressure',
      nextEligibleAt: NOW + 10
    });
    expect(transactionWaitOf(refusedCooling, [claim()], NOW)).toEqual({});
    expect(transactionWaitOf(refusedCooling, [settled(NOW - 5)], NOW)?.ahead?.id).toBe('claim');
  });

  it('does not blame a local running, queued, or settled transaction during claim_history_pending', () => {
    const pendingHistory = row({
      type: 'consume',
      guardianBusy: true,
      lastDeferral: 'guardian_backpressure',
      backpressureReason: 'claim_history_pending'
    });
    const earlier = row({ id: 'earlier', initiatedAt: NOW - 5 });
    expect(transactionWaitOf(pendingHistory, [settled(NOW - 5)], NOW)).toEqual({});
    expect(transactionWaitOf(pendingHistory, [claim()], NOW)).toEqual({});
    expect(transactionWaitOf(pendingHistory, [earlier], NOW)).toEqual({});
  });

  it('skips an earlier switch-signature-scheme row when the active provider cannot finalize it', () => {
    const switchRow = row({
      id: 'switch',
      type: 'switch-signature-scheme',
      initiatedAt: NOW - 5
    });
    expect(transactionWaitOf(row(), [switchRow], NOW, false)).toBeUndefined();
    expect(transactionWaitOf(row(), [switchRow], NOW, true)?.ahead?.id).toBe('switch');
  });

  it('does not blame a settled transaction that is older than the window from nowSec', () => {
    const delayed = row({ initiatedAt: NOW - 500 });
    expect(transactionWaitOf(delayed, [settled(NOW - 500)], NOW)).toBeUndefined();
    const refusedDelayed = row({
      initiatedAt: NOW - 500,
      guardianBusy: true,
      lastDeferral: 'guardian_backpressure'
    });
    expect(transactionWaitOf(refusedDelayed, [settled(NOW - REFUSED_SETTLING_WINDOW_SEC - 1)], NOW)).toEqual({});
  });
});

it('blames a claim only for a claim, and nothing it cannot name', () => {
  expect(waitCopyKeys({ ahead: claim() }).step).toBe('aheadClaimStep');
  expect(waitCopyKeys({ ahead: row() }).step).toBe('aheadStep');
  expect(waitCopyKeys({}).step).toBe('guardianBusyStep');
});
