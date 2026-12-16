import { readTransactionIndexChunks, statusTypeIndexSpecs, typeIndexSpecs } from 'lib/miden/db/index-query';
import * as Repo from 'lib/miden/repo';
import { sameWalletAccountId } from 'lib/miden/sdk/helpers';
import { claimNoteIdsOf } from 'lib/miden/transaction/claim-made-elsewhere';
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
 * its note is assigned to the deposit, including during a retry.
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
 * The notes that can be the deposit's mint, each with the time of its first claim. A note counts when a non-Completed
 * consume of the deposit's account names it with the deposit's facts. A batch from before the per-note facts kept no
 * facts, so its notes do not count.
 */
function mintCandidates(
  deposit: ITransaction,
  candidateClaims: readonly ITransaction[],
  nativeAssetId: string
): Map<string, number> {
  const firstClaimAt = new Map<string, number>();
  for (const row of candidateClaims) {
    if (row.type !== 'consume' || row.status === ITransactionStatus.Completed || row.restoredFromBackup) continue;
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
  /** The account's non-Completed consume rows. Other rows are ignored. */
  candidateClaims: readonly ITransaction[];
  /** Every row that names one of the candidate notes (`noteId` or `noteIds`), whatever its status. */
  claimRows: readonly ITransaction[];
  nativeAssetId: string;
  nowSec?: number;
}

/**
 * The statuses of a claim whose note can still be the deposit's mint: failed, live, or waiting for the node's verdict.
 * Read through the `[status+type]` index, so the cost follows the open claims, not the age of the wallet.
 */
const CANDIDATE_CLAIM_STATUSES = [
  ITransactionStatus.Failed,
  ITransactionStatus.Queued,
  ITransactionStatus.GeneratingTransaction,
  ITransactionStatus.Unconfirmed
];

/** A note assigned to this deposit, with a failure only when no live claim covers it. */
export interface DepositMintClaim {
  noteId: string;
  failure?: FailedNoteClaim;
}

/**
 * The deposit's mint note, from the rows alone. The steps:
 *
 * 1. The candidate notes are the notes that a non-Completed claim names with the deposit's facts (`mintCandidates`);
 *    a note that a Completed claim covers is no longer a candidate, since that claim paired its deposit.
 * 2. The candidates go to the deposits that can take them, in the order of `takeUsdcxBridgeInInfo`, whether their
 *    claim failed or runs again. Each deposit gets one note, and each note one deposit, so a retry never moves another
 *    note onto this deposit. The note whose first claim is the oldest goes first. A note cannot go to a deposit made
 *    after its first claim.
 * 3. The deposit's note carries a failure only when `failedNoteClaimFrom` finds one: a live claim hides it.
 */
export function depositMintClaimFrom({
  deposit,
  deposits,
  candidateClaims,
  claimRows,
  nativeAssetId,
  nowSec = nowSeconds()
}: DepositClaimRows): DepositMintClaim | undefined {
  if (!canShowDepositClaimFailure(deposit) || deposit.amount === undefined) return undefined;
  const amount = deposit.amount;
  const candidates = mintCandidates(deposit, candidateClaims, nativeAssetId);
  if (candidates.size === 0) return undefined;

  const assigned = [...candidates]
    .filter(
      ([noteId]) =>
        !claimRows.some(
          row =>
            row.type === 'consume' &&
            row.status === ITransactionStatus.Completed &&
            !row.restoredFromBackup &&
            compareAccountIds(row.accountId, deposit.accountId) &&
            claimNoteIdsOf(row).includes(noteId)
        )
    )
    .map(([noteId, firstClaimAt]) => ({ noteId, firstClaimAt }))
    .sort((a, b) => a.firstClaimAt - b.firstClaimAt || a.noteId.localeCompare(b.noteId));
  if (assigned.length === 0) return undefined;

  const cutoffSec = Math.floor((Date.now() - BRIDGE_RECEIVE_MAX_AGE_MS) / 1000);
  const open = new Map<string, ITransaction>();
  for (const row of [deposit, ...deposits]) {
    if (takesMint(row, deposit.accountId, amount, cutoffSec)) open.set(row.id, row);
  }
  const ranked = [...open.values()].sort((a, b) => mintRank(a) - mintRank(b) || a.initiatedAt - b.initiatedAt);
  const taken = new Set<string>();
  for (const { noteId, firstClaimAt } of assigned) {
    const owner = ranked.find(row => !taken.has(row.id) && row.initiatedAt <= firstClaimAt);
    if (owner === undefined) continue;
    if (owner.id === deposit.id) {
      const failure = failedNoteClaimFrom(noteId, claimRows, deposit.accountId, nowSec);
      return { noteId, ...(failure === undefined ? {} : { failure }) };
    }
    taken.add(owner.id);
  }
  return undefined;
}

/**
 * Reads the rows that `depositMintClaimFrom` needs: the account's open and failed consume rows through the
 * `[status+type]` index, and then only the rows that name the candidate notes, so a deposit with no such claim costs
 * one index read per status. `nativeAssetId` is the chain's native asset; a caller in a Dexie `liveQuery` resolves it
 * before the query, so the query makes only Dexie reads.
 */
async function readDepositMintClaim(
  deposit: ITransaction,
  nativeAssetId: string,
  nowSec: number = nowSeconds()
): Promise<DepositMintClaim | undefined> {
  if (!canShowDepositClaimFailure(deposit)) return undefined;
  const candidateClaims = await readTransactionIndexChunks(
    Repo.transactions,
    statusTypeIndexSpecs(CANDIDATE_CLAIM_STATUSES.map(status => [status, 'consume'] as const)),
    row => !row.restoredFromBackup && compareAccountIds(row.accountId, deposit.accountId)
  );
  const noteIds = [...mintCandidates(deposit, candidateClaims, nativeAssetId).keys()];
  if (noteIds.length === 0) return undefined;
  const [deposits, byScalar, byBatch] = await Promise.all([
    readTransactionIndexChunks(Repo.transactions, typeIndexSpecs(['bridged-receive']), row =>
      compareAccountIds(row.accountId, deposit.accountId)
    ),
    Repo.transactions.where('noteId').anyOf(noteIds).toArray(),
    Repo.transactions.where('noteIds').anyOf(noteIds).toArray()
  ]);
  const claimRows = [...new Map([...byScalar, ...byBatch].map(row => [row.id, row])).values()];
  return depositMintClaimFrom({ deposit, deposits, candidateClaims, claimRows, nativeAssetId, nowSec });
}

export async function readDepositClaimFailure(
  deposit: ITransaction,
  nativeAssetId: string,
  nowSec: number = nowSeconds()
): Promise<FailedNoteClaim | undefined> {
  return (await readDepositMintClaim(deposit, nativeAssetId, nowSec))?.failure;
}

/** `readDepositClaimFailure` with the chain's native asset read first. For a caller outside a `liveQuery`. */
export async function getDepositClaimFailure(
  deposit: ITransaction,
  nowSec: number = nowSeconds()
): Promise<FailedNoteClaim | undefined> {
  if (!canShowDepositClaimFailure(deposit)) return undefined;
  return readDepositClaimFailure(deposit, await getNativeAssetId(), nowSec);
}

/** The mint note assigned to a deposit, even while its claim is live. */
export async function getDepositMintClaim(
  deposit: ITransaction,
  nowSec: number = nowSeconds()
): Promise<DepositMintClaim | undefined> {
  if (!canShowDepositClaimFailure(deposit)) return undefined;
  return readDepositMintClaim(deposit, await getNativeAssetId(), nowSec);
}
