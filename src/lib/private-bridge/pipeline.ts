import { getMessage } from 'lib/i18n/core';
import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { markErrorBeforeSubmit } from 'lib/miden/sdk/sdk-error-code';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';

import { putRelease } from './client';
import { canRetryRelease, PrivateBridgeError, ReleaseApiError } from './errors';
import type { PrivateBridgeRecord } from './record';
import type { ReleaseState } from './release';
import { privateBridgeOf, writePrivateBridgeChange } from './row';

/** The transaction loop waits for the PUT, so the number of tries is small and each wait is short. */
const PUT_RETRY_DELAYS_MS = [2_000, 6_000];
const LONGEST_RETRY_WAIT_MS = 15_000;

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** The text goes to the row, so it names no part of the record. */
class PrivateBridgeNotStartedError extends Error {
  constructor(cause: Error) {
    super(getMessage('privateBridgeNotStarted'), { cause });
    this.name = 'PrivateBridgeNotStartedError';
  }
}

async function putWithRetry(record: PrivateBridgeRecord): Promise<ReleaseState> {
  for (const delay of [...PUT_RETRY_DELAYS_MS, null]) {
    try {
      // The same ID and body each time: when the first answer was lost, the service gives the state that it has.
      return await putRelease(record.releaseId, record.body, { baseUrl: record.serviceUrl });
    } catch (error) {
      if (delay === null || !(error instanceof Error) || !canRetryRelease(error)) throw error;
      const asked = error instanceof ReleaseApiError ? (error.retryAfter ?? 0) * 1000 : 0;
      if (asked > LONGEST_RETRY_WAIT_MS) throw error;
      await wait(Math.max(delay, asked));
    }
  }
  throw new PrivateBridgeError('release_not_scheduled');
}

async function storeRelease(transaction: ITransaction, record: PrivateBridgeRecord | null): Promise<void> {
  if (record === null) throw new PrivateBridgeError('record_unreadable');
  if (record.network !== getEffectiveNetworkName()) throw new PrivateBridgeError('wrong_network');
  // A row can wait in the queue. After the release time, the release would follow the note at once and hide nothing.
  if (record.body.releaseAt <= Date.now()) throw new PrivateBridgeError('release_time_invalid');
  const state = await putWithRetry(record);
  if (state.status !== 'scheduled') throw new PrivateBridgeError('release_not_scheduled');
  await writePrivateBridgeChange(transaction.id, { status: 'scheduled' });
  const row = await Repo.transactions.where({ id: transaction.id }).first();
  if (row?.status !== ITransactionStatus.GeneratingTransaction || row.attemptId !== transaction.attemptId) {
    throw new PrivateBridgeError('send_cancelled');
  }
  transaction.extraInputs = row.extraInputs;
}

/**
 * For a private bridge row: gives the release to the service, and returns only when the service confirmed it. The
 * caller must not submit the private note before that. Each failure here is before the submit, so no money moved. A
 * release with no note on the network ends at the service by itself. It does nothing for each other row.
 */
export async function ensureReleaseStored(transaction: ITransaction): Promise<void> {
  const record = privateBridgeOf(transaction);
  if (record === undefined) return;
  try {
    await storeRelease(transaction, record);
  } catch (error) {
    const cause = error instanceof Error ? error : new Error('private bridge: the release was not stored');
    throw markErrorBeforeSubmit(new PrivateBridgeNotStartedError(cause));
  }
}
