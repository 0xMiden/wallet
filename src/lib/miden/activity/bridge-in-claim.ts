import { readTransactionIndexChunks, statusTypeIndexSpecs, typeIndexSpecs } from 'lib/miden/db/index-query';
import * as Repo from 'lib/miden/repo';
import { sameWalletAccountId } from 'lib/miden/sdk/helpers';
import { failedNoteClaimFrom, type FailedNoteClaim } from 'lib/miden/transaction/failed-claims';
import { nowSeconds } from 'lib/miden/transaction/verdict-rules';
import { getNativeAssetId } from 'lib/miden-chain/native-asset';

import { adoptableNotesOf, BRIDGE_RECEIVE_MAX_AGE_MS, isAttestedTimeout } from './bridge-in';
import { isAttestedReady, withinDeliveryWindow } from './bridge-receive-window';
import { compareAccountIds } from './utils';
import { type IBridgedReceiveExtraInputs, type ITransaction, ITransactionStatus } from '../db/types';

/**
 * The failed claim of a USDCx deposit's minted note. The bridge completed and the note is on Miden, but the wallet
 * could not claim it, so the deposit shows the claim's error and a Retry in place of "Pending".
 *
 * The deposit row keeps no link to the note until a claim completes (`takeUsdcxBridgeInInfo`). Thus this module finds
 * the note by the same facts as that pairing rule: a note of the same account that the USDCx faucet (the chain's
 * native asset) sent, of that faucet, with the deposit's exact amount. A consume row keeps these facts for each note
 * in `consumedNotes`. Nothing is stored on the deposit row: the state is derived on each read.
 *
 * AggLayer deposits are not covered. Their pairing rule reads the bridge registry and the bridge operation of each row,
 * which a display read cannot do in the same way.
 */

/** Whether the deposit can show a failed claim: an attested USDCx deposit whose note did not reach the balance. */
export function canShowDepositClaimFailure(deposit: ITransaction): boolean {
  const inputs: IBridgedReceiveExtraInputs | undefined = deposit.extraInputs;
  if (deposit.type !== 'bridged-receive' || deposit.restoredFromBackup || deposit.amount === undefined) return false;
  if (inputs?.provider !== 'usdcx' || inputs.evmTxHash === undefined) return false;
  return inputs.phase === 'ready' || isAttestedTimeout(inputs);
}

/**
 * Whether a deposit can take a USDCx mint of `amount`. This is the filter of `takeUsdcxBridgeInInfo`: change the two
 * together. An attested `ready` row counts at any age (`isAttestedReady`), because the reconciler keeps it open while
 * its note has a failed claim.
 */
function takesMint(tx: ITransaction, accountId: string, amount: bigint, cutoffSec: number): boolean {
  if (tx.type !== 'bridged-receive' || tx.restoredFromBackup || !compareAccountIds(tx.accountId, accountId)) {
    return false;
  }
  const inputs: IBridgedReceiveExtraInputs | undefined = tx.extraInputs;
  if (inputs?.provider !== 'usdcx' || inputs.evmTxHash === undefined || tx.amount !== amount) return false;
  if (isAttestedTimeout(inputs) || isAttestedReady(inputs)) return true;
  return inputs.phase !== 'received' && inputs.phase !== 'failed' && withinDeliveryWindow(tx, inputs, cutoffSec);
}

/** The order of `takeUsdcxBridgeInInfo`: an attested deposit first, then one in delivery, then an attested timeout. */
function mintRank(tx: ITransaction): number {
  switch (tx.extraInputs?.phase) {
    case 'ready':
      return 0;
    case 'failed':
      return 2;
    default:
      return 1;
  }
}

/**
 * The notes that can be the deposit's mint, each with the time of its first failed claim. A note counts when a failed
 * consume of the deposit's account names it with the deposit's facts. A batch from before the per-note facts kept no
 * facts, so its notes do not count.
 */
function mintCandidates(
  deposit: ITransaction,
  failedClaims: readonly ITransaction[],
  nativeAssetId: string
): Map<string, number> {
  const firstClaimAt = new Map<string, number>();
  for (const row of failedClaims) {
    if (row.type !== 'consume' || row.status !== ITransactionStatus.Failed || row.restoredFromBackup) continue;
    if (!compareAccountIds(row.accountId, deposit.accountId)) continue;
    for (const note of adoptableNotesOf(row) ?? []) {
      if (note.amount === undefined || note.amount !== deposit.amount) continue;
      if (!note.senderAddress || !note.faucetId) continue;
      if (!sameWalletAccountId(note.senderAddress, nativeAssetId) || !sameWalletAccountId(note.faucetId, nativeAssetId))
        continue;
      const known = firstClaimAt.get(note.id);
      firstClaimAt.set(note.id, known === undefined ? row.initiatedAt : Math.min(known, row.initiatedAt));
    }
  }
  return firstClaimAt;
}

export interface DepositClaimRows {
  /** The deposit to judge. */
  deposit: ITransaction;
  /** The account's `bridged-receive` rows. Other rows are ignored. */
  deposits: readonly ITransaction[];
  /** The account's Failed consume rows. Other rows are ignored. */
  failedClaims: readonly ITransaction[];
  /** Every row that names one of the candidate notes (`noteId` or `noteIds`), whatever its status. */
  claimRows: readonly ITransaction[];
  nativeAssetId: string;
  nowSec?: number;
}

/**
 * The deposit's failed claim, from the rows alone. The steps:
 *
 * 1. The candidate notes are the notes that failed claims name with the deposit's facts (`mintCandidates`).
 * 2. Each candidate is judged with `failedNoteClaimFrom`, so a note that a live or completed claim covers has no
 *    failure.
 * 3. The failed notes go to the deposits that can take them, in the order of `takeUsdcxBridgeInInfo`. Each deposit
 *    gets one note, and each note one deposit, so two deposits of one amount never show the same failure. The note
 *    whose first claim is the oldest goes first. A note cannot go to a deposit made after its first claim.
 */
export function depositClaimFailureFrom({
  deposit,
  deposits,
  failedClaims,
  claimRows,
  nativeAssetId,
  nowSec = nowSeconds()
}: DepositClaimRows): FailedNoteClaim | undefined {
  if (!canShowDepositClaimFailure(deposit) || deposit.amount === undefined) return undefined;
  const amount = deposit.amount;
  const candidates = mintCandidates(deposit, failedClaims, nativeAssetId);
  if (candidates.size === 0) return undefined;

  const failures = [...candidates]
    .flatMap(([noteId, firstClaimAt]) => {
      const failure = failedNoteClaimFrom(noteId, claimRows, deposit.accountId, nowSec);
      return failure === undefined ? [] : [{ failure, firstClaimAt }];
    })
    .sort((a, b) => a.firstClaimAt - b.firstClaimAt || a.failure.noteId.localeCompare(b.failure.noteId));
  if (failures.length === 0) return undefined;

  const cutoffSec = Math.floor((Date.now() - BRIDGE_RECEIVE_MAX_AGE_MS) / 1000);
  const open = new Map<string, ITransaction>();
  for (const row of [deposit, ...deposits]) {
    if (takesMint(row, deposit.accountId, amount, cutoffSec)) open.set(row.id, row);
  }
  const ranked = [...open.values()].sort((a, b) => mintRank(a) - mintRank(b) || a.initiatedAt - b.initiatedAt);
  const taken = new Set<string>();
  for (const { failure, firstClaimAt } of failures) {
    const owner = ranked.find(row => !taken.has(row.id) && row.initiatedAt <= firstClaimAt);
    if (owner === undefined) continue;
    if (owner.id === deposit.id) return failure;
    taken.add(owner.id);
  }
  return undefined;
}

/**
 * Reads the rows that `depositClaimFailureFrom` needs and returns the deposit's failed claim. It reads the account's
 * Failed consume rows through the `[status+type]` index, and then only the rows that name the candidate notes, so a
 * deposit with no failed claim costs one index read. `nativeAssetId` is the chain's native asset; a caller in a Dexie
 * `liveQuery` resolves it before the query, so the query makes only Dexie reads.
 */
export async function readDepositClaimFailure(
  deposit: ITransaction,
  nativeAssetId: string,
  nowSec: number = nowSeconds()
): Promise<FailedNoteClaim | undefined> {
  if (!canShowDepositClaimFailure(deposit)) return undefined;
  const failedClaims = await readTransactionIndexChunks(
    Repo.transactions,
    statusTypeIndexSpecs([[ITransactionStatus.Failed, 'consume']]),
    row => !row.restoredFromBackup && compareAccountIds(row.accountId, deposit.accountId)
  );
  const noteIds = [...mintCandidates(deposit, failedClaims, nativeAssetId).keys()];
  if (noteIds.length === 0) return undefined;
  const [deposits, byScalar, byBatch] = await Promise.all([
    readTransactionIndexChunks(Repo.transactions, typeIndexSpecs(['bridged-receive']), row =>
      compareAccountIds(row.accountId, deposit.accountId)
    ),
    Repo.transactions.where('noteId').anyOf(noteIds).toArray(),
    Repo.transactions.where('noteIds').anyOf(noteIds).toArray()
  ]);
  const claimRows = [...new Map([...byScalar, ...byBatch].map(row => [row.id, row])).values()];
  return depositClaimFailureFrom({ deposit, deposits, failedClaims, claimRows, nativeAssetId, nowSec });
}

/** `readDepositClaimFailure` with the chain's native asset read first. For a caller outside a `liveQuery`. */
export async function getDepositClaimFailure(
  deposit: ITransaction,
  nowSec: number = nowSeconds()
): Promise<FailedNoteClaim | undefined> {
  if (!canShowDepositClaimFailure(deposit)) return undefined;
  return readDepositClaimFailure(deposit, await getNativeAssetId(), nowSec);
}
