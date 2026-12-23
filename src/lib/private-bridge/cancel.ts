import { signalTransactionCompleted } from 'lib/backup/adopt-signal';
import { isLiveTransaction, type ITransaction } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { initiatePrivateTakeBackTransaction } from 'lib/miden/transaction/initiate';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { isDelegateProofEnabled } from 'lib/settings/helpers';

import { cancelRelease, getRelease } from './client';
import { PrivateBridgeError, ReleaseApiError } from './errors';
import type { PrivateBridgeRecord } from './record';
import {
  privateBridgeOf,
  privateBridgeStateOf,
  RELEASE_STALLED_MS,
  takeBackRowsOf,
  writePrivateBridgeChange
} from './row';

export type CancelOutcome =
  /** The take-back row is queued, or was there already. Wake the transaction loop. */
  | { kind: 'taking_back'; takeBackTxId: string }
  /** The release started first. The bridge continues, and the user gets the money on the EVM chain. */
  | { kind: 'release_won' }
  | { kind: 'already_taken_back' }
  /** The private note is not sent yet, or never left. Use the cancel of the transaction for a queued row. */
  | { kind: 'nothing_to_take_back' };

/**
 * Asks the service to cancel. It gives false only when the service says that the release started. In each other case
 * the take-back can go on: the network lets only one of the two transactions spend the note, so the money does not
 * depend on an answer of the service.
 */
async function releaseIsStopped(txId: string, record: PrivateBridgeRecord): Promise<boolean> {
  const options = { baseUrl: record.serviceUrl };
  try {
    await cancelRelease(record.releaseId, options);
    const row = await writePrivateBridgeChange(txId, { status: 'cancelled' });
    if (row && !row.restoredFromBackup) signalTransactionCompleted();
    return true;
  } catch (error) {
    if (!(error instanceof ReleaseApiError) || error.code !== 'not_cancellable') return true;
  }
  // The service answers a second cancel the same way, so read which one it is.
  const state = await getRelease(record.releaseId, options).catch(() => undefined);
  if (state === undefined) return false;
  await writePrivateBridgeChange(txId, { status: state.status, failure: state.failure });
  return state.status === 'cancelled' || state.status === 'failed';
}

/**
 * Cancels the release and queues the transaction that takes the money back. It is safe to call again: one note has one
 * take-back row at a time, and a completed one ends it.
 */
export async function cancelAndTakeBack(txId: string): Promise<CancelOutcome> {
  const row = await Repo.transactions.where({ id: txId }).first();
  const record = row && privateBridgeOf(row);
  if (!row || !record) throw new PrivateBridgeError('record_unreadable');
  if (record.network !== getEffectiveNetworkName()) throw new PrivateBridgeError('wrong_network');
  const state = privateBridgeStateOf(row, await takeBackRowsOf(record));
  switch (state?.kind) {
    case 'returning':
      return { kind: 'taking_back', takeBackTxId: state.takeBackTxId };
    case 'taken_back':
      return { kind: 'already_taken_back' };
    case 'released':
    case 'paid':
      return { kind: 'release_won' };
    case 'waiting':
    case 'releasing': {
      const stopped = await releaseIsStopped(txId, record);
      const stalled = Date.now() >= record.body.releaseAt + RELEASE_STALLED_MS;
      const now = await Repo.transactions.where({ id: txId }).first();
      const released = now !== undefined && privateBridgeOf(now)?.status === 'released';
      // A service that says "releasing" for hours has a defect. Then the network decides.
      if (released || (!stopped && !stalled)) return { kind: 'release_won' };
      return takeBack(row, record);
    }
    case 'needs_take_back':
      return takeBack(row, record);
    default:
      return { kind: 'nothing_to_take_back' };
  }
}

async function takeBack(row: ITransaction, record: PrivateBridgeRecord): Promise<CancelOutcome> {
  if (isLiveTransaction(row)) return { kind: 'nothing_to_take_back' };
  const takeBackTxId = await initiatePrivateTakeBackTransaction(row, record, isDelegateProofEnabled());
  return { kind: 'taking_back', takeBackTxId };
}
