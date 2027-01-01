/**
 * How a trip out of Miden ended. "The time is over" is no answer: a slow solver can still deliver. A trip is dead only
 * with a proof, and the wallet looks at the address of its loan until then.
 */
import { pollEpochIntentFill } from 'lib/epoch/epoch-send';
import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { updateBridgeClaimStatus } from 'lib/miden/transaction/complete';

import type { BorrowLoan } from './types';

/**
 * - `dead`: the money never left, or the user took it back, or Epoch says that the trip failed. None can arrive.
 * - `filled`: Epoch says that the money is at the address. A node can show it some time later.
 * - `open`: no proof yet.
 */
export type TripState = 'dead' | 'filled' | 'open';

/**
 * True when the send failed and its note cannot exist. A failed row that reached its submit can have a note, which a
 * solver can take and which the user can take back.
 */
export function neverLeft(row: ITransaction): boolean {
  if (row.status !== ITransactionStatus.Failed) return false;
  if (row.neverCommittedAt !== undefined) return true;
  const reached =
    row.mayHaveSubmitted === true || row.extraInputs?.submitClaimed === true || (row.outputNoteIds?.length ?? 0) > 0;
  return !reached;
}

/** True when this wallet consumed the note of the trip itself ("Reclaim funds" in Activity). */
async function isTakenBack({ accountId, outputNoteIds, extraInputs }: ITransaction): Promise<boolean> {
  const noteId = outputNoteIds?.[0] ?? extraInputs?.reclaimNoteId;
  if (typeof noteId !== 'string') return false;
  const isReclaim = (claim: ITransaction) =>
    claim.type === 'consume' &&
    claim.accountId === accountId &&
    claim.status === ITransactionStatus.Completed &&
    !claim.restoredFromBackup;
  const [byId, byIds] = await Promise.all([
    Repo.transactions.where('noteId').equals(noteId).filter(isReclaim).count(),
    Repo.transactions.where('noteIds').equals(noteId).filter(isReclaim).count()
  ]);
  return byId + byIds > 0;
}

/** The id that Epoch knows the trip by. Undefined when the wallet closed before it was stored. */
export const intentNonceOf = (row: ITransaction | undefined): string | undefined =>
  row?.type === 'bridged-send' ? row.extraInputs?.intentNonce : undefined;

/** Reads how the trip of `row` ended. What Epoch answers also goes to the row, so Activity offers the way back. */
export async function readTrip(
  row: ITransaction | undefined,
  { address, chainId }: Pick<BorrowLoan, 'address' | 'chainId'>
): Promise<TripState> {
  if (row === undefined) return 'open';
  if (neverLeft(row) || (await isTakenBack(row))) return 'dead';
  const intentNonce = intentNonceOf(row);
  // A restored row names its own Epoch service, and nobody checked that name.
  if (intentNonce === undefined || row.restoredFromBackup) return 'open';
  const fill = await pollEpochIntentFill({
    destinationAddress: address,
    intentNonce,
    destinationChainId: chainId,
    allocatorUrl: row.extraInputs?.epochAllocatorUrl
  });
  if (fill === null || fill.status === 'pending') return 'open';
  const { status: epochStatus, fillTxHash, fillChainId } = fill;
  await updateBridgeClaimStatus(row.id, 'not-applicable', { epochStatus, fillTxHash, fillChainId });
  return epochStatus === 'failed' ? 'dead' : 'filled';
}
