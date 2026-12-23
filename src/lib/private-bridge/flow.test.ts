/**
 * The money flow on a real (fake-indexeddb) table: each point where the wallet, the service or the network can stop,
 * and what the user has after it. The service, the withdrawal files and Circle are stubs.
 */
import { signalTransactionCompleted } from 'lib/backup/adopt-signal';
import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { getPrivateBridgeConfig } from 'lib/remote-config/values';
import { readUsdcxWithdrawal } from 'lib/usdcx/withdrawal-status-api';

import { cancelAndTakeBack } from './cancel';
import { cancelRelease, getRelease, putRelease } from './client';
import { ReleaseApiError, ReleaseUnavailableError } from './errors';
import { ensureReleaseStored } from './pipeline';
import { type PrivateBridgeRecord, type PrivateBridgeStatus, serializePrivateBridgeRecord } from './record';
import {
  canTakeBack,
  laterPrivateBridge,
  privateBridgeOf,
  privateBridgeStateOf,
  RELEASE_STALLED_MS,
  takeBackRowsOf
} from './row';
import { CONFIG, RECORD } from './testing/fixtures';
import { _resetPrivateBridgeTrackingForTest, FIRST_CHECK_AFTER_MS, reconcilePrivateBridges } from './tracking';

jest.mock('./client', () => ({ putRelease: jest.fn(), getRelease: jest.fn(), cancelRelease: jest.fn() }));
jest.mock('lib/backup/adopt-signal', () => ({ signalTransactionCompleted: jest.fn() }));
jest.mock('lib/i18n/core', () => ({ ...jest.requireActual('lib/i18n/core'), getMessage: (key: string) => key }));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getEffectiveNetworkName: () => 'testnet'
}));
jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual('lib/remote-config/values'),
  getPrivateBridgeConfig: jest.fn()
}));
jest.mock('lib/usdcx/withdrawal-status-api', () => ({
  readUsdcxWithdrawal: jest.fn(),
  readCircleWithdrawalStatus: jest.fn()
}));
jest.mock('lib/miden/transaction/initiate', () => ({
  initiatePrivateTakeBackTransaction: async (bridge: ITransaction, record: PrivateBridgeRecord) => {
    const { transactions } = jest.requireActual<typeof import('lib/miden/repo')>('lib/miden/repo');
    const live = await transactions.where('noteId').equals(record.noteId).first();
    if (live && live.status < 3) return live.id;
    await transactions.put({
      id: `take-back-${await transactions.count()}`,
      type: 'consume',
      accountId: bridge.accountId,
      noteId: record.noteId,
      status: 0,
      initiatedAt: 1,
      displayIcon: 'RECEIVE'
    });
    const queued = await transactions.where('noteId').equals(record.noteId).last();
    return queued?.id;
  }
}));

const NOW = 1_790_000_000_000;
const HOUR = 3_600_000;
const RELEASE_AT = NOW + HOUR;

const record = (status: PrivateBridgeStatus, over: Partial<PrivateBridgeRecord> = {}): PrivateBridgeRecord => ({
  ...RECORD,
  status,
  body: {
    ...RECORD.body,
    releaseAt: RELEASE_AT,
    // The withdrawal attachment starts with the Circle domain.
    attachments: [RECORD.body.attachments[0]!, { ...RECORD.body.attachments[1]!, felts: ['6', '0', '0', '0'] }]
  },
  ...over
});

const bridge = (status: PrivateBridgeStatus, over: Partial<ITransaction> = {}): ITransaction => ({
  id: 'bridge',
  type: 'bridged-send',
  accountId: 'acc',
  amount: 5_011_000n,
  faucetId: 'usdcx',
  status: ITransactionStatus.Completed,
  initiatedAt: NOW / 1000,
  displayIcon: 'SEND',
  attemptId: 'attempt-1',
  extraInputs: {
    provider: 'private-usdcx',
    destinationAddress: RECORD.destinationAddress,
    destinationNetwork: RECORD.destinationChainId,
    claimStatus: 'not-applicable',
    privateBridge: serializePrivateBridgeRecord(record(status))
  },
  ...over
});

const put = async (row: ITransaction) => {
  await Repo.transactions.put(row);
  return row;
};
const stored = async (): Promise<ITransaction> => {
  const row = await Repo.transactions.get('bridge');
  if (!row) throw new Error('no row');
  return row;
};
const stateNow = async (now = Date.now()) => {
  const row = await stored();
  return privateBridgeStateOf(row, await takeBackRowsOf(RECORD), now);
};

beforeEach(async () => {
  jest.resetAllMocks();
  jest.useFakeTimers({ now: NOW, doNotFake: ['setImmediate', 'setTimeout', 'clearTimeout', 'queueMicrotask'] });
  jest.mocked(getPrivateBridgeConfig).mockReturnValue(CONFIG);
  jest.mocked(readUsdcxWithdrawal).mockResolvedValue(undefined);
  _resetPrivateBridgeTrackingForTest();
  await Repo.transactions.clear();
});
afterEach(() => jest.useRealTimers());

describe('before the send', () => {
  const running = (over: Partial<ITransaction> = {}) =>
    bridge('prepared', { status: ITransactionStatus.GeneratingTransaction, ...over });

  it('has the money when the wallet stops after the store or after the PUT', async () => {
    await put(bridge('prepared', { status: ITransactionStatus.Failed }));
    expect(await stateNow()).toEqual({ kind: 'not_sent' });
    await put(bridge('scheduled', { status: ITransactionStatus.Failed }));
    expect(await stateNow()).toEqual({ kind: 'not_sent' });
  });

  it('puts the same ID and body again after a lost answer', async () => {
    jest
      .mocked(putRelease)
      .mockRejectedValueOnce(new ReleaseUnavailableError('timeout'))
      .mockResolvedValueOnce({ status: 'scheduled', releaseAt: RELEASE_AT });
    await ensureReleaseStored(await put(running()));
    const calls = jest.mocked(putRelease).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(privateBridgeOf(await stored())?.status).toBe('scheduled');
  });

  it.each([
    ['a refusal', () => jest.mocked(putRelease).mockRejectedValue(new ReleaseApiError('conflict', 409)), {}],
    [
      'a release that is finished already',
      () => jest.mocked(putRelease).mockResolvedValue({ status: 'cancelled', releaseAt: RELEASE_AT }),
      {}
    ],
    ['a release time in the past', () => jest.setSystemTime(RELEASE_AT), {}],
    ['a record that does not read', () => undefined, { privateBridge: '{}' }]
  ])('fails with a text that names nothing of the record after %s', async (_name, arrange, extra) => {
    arrange();
    const row = running();
    await put({ ...row, extraInputs: { ...row.extraInputs, ...extra } });
    const failure = await ensureReleaseStored(await stored()).catch((error: Error) => error);
    expect(failure).toMatchObject({ message: 'privateBridgeNotStarted', errorBeforeSubmit: true });
  });

  it('does not go on for a row that the user cancelled during the PUT', async () => {
    const row = await put(running());
    jest.mocked(putRelease).mockImplementation(async () => {
      await Repo.transactions.update('bridge', { status: ITransactionStatus.Failed });
      return { status: 'scheduled', releaseAt: RELEASE_AT };
    });
    await expect(ensureReleaseStored(row)).rejects.toThrow('privateBridgeNotStarted');
  });

  it('does nothing for each other row', async () => {
    await ensureReleaseStored({ ...running(), extraInputs: { provider: 'usdcx' } });
    expect(putRelease).not.toHaveBeenCalled();
  });
});

describe('the state after the send', () => {
  it('keeps the take-back open while the result of the submit is not known', async () => {
    await put(bridge('scheduled', { status: ITransactionStatus.Failed, mayHaveSubmitted: true }));
    const state = await stateNow();
    expect(state).toEqual({ kind: 'waiting', releaseAt: RELEASE_AT, sendUnconfirmed: true });
    expect(state && canTakeBack(state)).toBe(true);
  });

  it('goes from waiting to releasing to stalled by the clock', async () => {
    await put(bridge('scheduled'));
    expect(await stateNow(NOW)).toMatchObject({ kind: 'waiting', sendUnconfirmed: false });
    expect(await stateNow(RELEASE_AT)).toMatchObject({ kind: 'releasing', stalled: false });
    const stalled = await stateNow(RELEASE_AT + RELEASE_STALLED_MS);
    expect(stalled).toMatchObject({ kind: 'releasing', stalled: true });
    expect(stalled && canTakeBack(stalled)).toBe(true);
  });

  it('keeps the later status of two copies', () => {
    const released = bridge('released');
    const scheduled = bridge('scheduled');
    expect(laterPrivateBridge(released, scheduled)).toBe(released.extraInputs);
    expect(laterPrivateBridge(scheduled, released)).toBe(released.extraInputs);
  });
});

describe('the reconciler', () => {
  const DUE = RELEASE_AT + FIRST_CHECK_AFTER_MS;

  it('makes no request during the wait', async () => {
    await put(bridge('scheduled'));
    await reconcilePrivateBridges(NOW);
    await reconcilePrivateBridges(RELEASE_AT);
    expect(getRelease).not.toHaveBeenCalled();
    expect(readUsdcxWithdrawal).not.toHaveBeenCalled();
  });

  it('follows a release to the payout, also when the switch is off', async () => {
    jest.mocked(getPrivateBridgeConfig).mockReturnValue(null);
    jest.mocked(getRelease).mockResolvedValue({ status: 'released', releaseAt: RELEASE_AT });
    await put(bridge('scheduled'));
    await reconcilePrivateBridges(DUE);
    expect(getRelease).toHaveBeenCalledWith(RECORD.releaseId, { baseUrl: RECORD.serviceUrl });
    expect((await stored()).extraInputs.usdcxBurn).toEqual({
      noteId: RECORD.burnNoteId,
      destinationDomain: 6,
      phase: 'pending',
      sourceNetwork: 'testnet'
    });
    jest.mocked(readUsdcxWithdrawal).mockResolvedValue({ id: null, revision: 1 });
    await reconcilePrivateBridges(DUE + 60_000);
    expect((await stored()).extraInputs.usdcxBurn.phase).toBe('confirmed');
    expect(await stateNow(DUE + 60_000)).toEqual({ kind: 'released', payout: 'pending' });
    expect(getRelease).toHaveBeenCalledTimes(1);
  });

  it('completes a row with a lost submit answer when the service released its note', async () => {
    jest.mocked(getRelease).mockResolvedValue({ status: 'released', releaseAt: RELEASE_AT });
    await put(bridge('scheduled', { status: ITransactionStatus.Failed, mayHaveSubmitted: true, error: 'lost' }));
    await reconcilePrivateBridges(DUE);
    expect((await stored()).status).toBe(ITransactionStatus.Completed);
  });

  it('finds the burn in the public files when the service forgot the release', async () => {
    jest.mocked(getRelease).mockRejectedValue(new ReleaseApiError('not_found', 404));
    jest.mocked(readUsdcxWithdrawal).mockResolvedValue({ id: null, revision: 1 });
    await put(bridge('scheduled'));
    await reconcilePrivateBridges(DUE);
    expect(privateBridgeOf(await stored())?.status).toBe('released');
  });

  it('waits between two reads', async () => {
    jest.mocked(getRelease).mockResolvedValue({ status: 'releasing', releaseAt: RELEASE_AT });
    await put(bridge('scheduled'));
    await reconcilePrivateBridges(DUE);
    await reconcilePrivateBridges(DUE + 8_000);
    expect(getRelease).toHaveBeenCalledTimes(1);
    await reconcilePrivateBridges(DUE + 16_000);
    expect(getRelease).toHaveBeenCalledTimes(2);
  });

  it('asks the service of a restored row only when the document names it', async () => {
    jest.mocked(getRelease).mockResolvedValue({ status: 'released', releaseAt: RELEASE_AT });
    jest.mocked(getPrivateBridgeConfig).mockReturnValue({ ...CONFIG, baseUrl: 'https://other.example.org' });
    await put(bridge('scheduled', { restoredFromBackup: true }));
    await reconcilePrivateBridges(DUE);
    expect(getRelease).not.toHaveBeenCalled();
    _resetPrivateBridgeTrackingForTest();
    jest.mocked(getPrivateBridgeConfig).mockReturnValue(CONFIG);
    await reconcilePrivateBridges(DUE);
    expect(privateBridgeOf(await stored())?.status).toBe('released');
    expect(signalTransactionCompleted).not.toHaveBeenCalled();
  });

  it('records a completed take-back, and then asks nobody', async () => {
    await put(bridge('cancelled'));
    await put({ ...bridge('cancelled'), id: 'claim', type: 'consume', noteId: RECORD.noteId, extraInputs: undefined });
    await reconcilePrivateBridges(NOW);
    expect(privateBridgeOf(await stored())?.status).toBe('taken_back');
    await reconcilePrivateBridges(DUE);
    expect(getRelease).not.toHaveBeenCalled();
  });

  it('logs no part of the record when a read fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.mocked(getRelease).mockRejectedValue(new Error('x'));
    jest.mocked(readUsdcxWithdrawal).mockRejectedValue(new Error(`no file for ${RECORD.burnNoteId}`));
    await put(bridge('scheduled'));
    await reconcilePrivateBridges(DUE);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(RECORD.burnNoteId);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('cancel and take back', () => {
  it('cancels first, and gives the same take-back row for a second call', async () => {
    jest.mocked(cancelRelease).mockResolvedValue();
    await put(bridge('scheduled'));
    const first = await cancelAndTakeBack('bridge');
    expect(first).toMatchObject({ kind: 'taking_back' });
    expect(await cancelAndTakeBack('bridge')).toEqual(first);
    expect(cancelRelease).toHaveBeenCalledTimes(1);
    expect(await stateNow()).toMatchObject({ kind: 'returning' });
  });

  it.each([
    ['does not answer', new ReleaseUnavailableError('network')],
    ['forgot the release', new ReleaseApiError('not_found', 404)],
    ['has a defect', new ReleaseApiError('internal_error', 500)]
  ])('takes back when the service %s', async (_name, error) => {
    jest.mocked(cancelRelease).mockRejectedValue(error);
    await put(bridge('scheduled'));
    expect(await cancelAndTakeBack('bridge')).toMatchObject({ kind: 'taking_back' });
  });

  it('goes on as a release when the release started first', async () => {
    jest.mocked(cancelRelease).mockRejectedValue(new ReleaseApiError('not_cancellable', 409));
    jest.mocked(getRelease).mockResolvedValue({ status: 'released', releaseAt: RELEASE_AT });
    await put(bridge('scheduled'));
    expect(await cancelAndTakeBack('bridge')).toEqual({ kind: 'release_won' });
    expect(await stateNow()).toEqual({ kind: 'released', payout: 'pending' });
    expect(await takeBackRowsOf(RECORD)).toEqual([]);
  });

  it('takes back when another device cancelled', async () => {
    jest.mocked(cancelRelease).mockRejectedValue(new ReleaseApiError('not_cancellable', 409));
    jest.mocked(getRelease).mockResolvedValue({ status: 'cancelled', releaseAt: RELEASE_AT });
    await put(bridge('scheduled', { restoredFromBackup: true }));
    expect(await cancelAndTakeBack('bridge')).toMatchObject({ kind: 'taking_back' });
  });

  it('offers the take-back again after a failed one, with no second cancel', async () => {
    await put(bridge('cancelled'));
    await put({
      ...bridge('cancelled'),
      id: 'claim',
      type: 'consume',
      noteId: RECORD.noteId,
      status: ITransactionStatus.Failed,
      extraInputs: undefined
    });
    expect(await stateNow()).toEqual({ kind: 'needs_take_back', reason: 'cancelled', failedTakeBackTxId: 'claim' });
    expect(await cancelAndTakeBack('bridge')).toMatchObject({ kind: 'taking_back' });
    expect(cancelRelease).not.toHaveBeenCalled();
  });

  it('has nothing to take back while the send runs', async () => {
    await put(bridge('scheduled', { status: ITransactionStatus.GeneratingTransaction }));
    expect(await cancelAndTakeBack('bridge')).toEqual({ kind: 'nothing_to_take_back' });
    expect(cancelRelease).not.toHaveBeenCalled();
  });
});
