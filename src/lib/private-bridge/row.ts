/**
 * The private bridge-out as a transaction row: how to read and write the record of a `bridged-send` row, and the state
 * that the screens show. The state comes from three facts: the row (did the private note leave the account?), the
 * record (what did the service say?) and the take-back rows (did the money come back?).
 */
import {
  type IBridgedSendExtraInputs,
  isLiveTransaction,
  type ITransaction,
  ITransactionStatus
} from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { isOutcomeUnconfirmed } from 'lib/miden/transaction/constants';
import { isUsdcxPayoutConfirmed, isUsdcxPayoutDelayed, isUsdcxPayoutFailed } from 'lib/usdcx/destination-status';

import {
  parsePrivateBridgeRecord,
  type PrivateBridgeRecord,
  type PrivateBridgeStatus,
  serializePrivateBridgeRecord
} from './record';
import type { ReleaseFailure } from './release';

/** After this time with no result, the wallet no longer waits for the service and offers the take-back again. */
export const RELEASE_STALLED_MS = 2 * 60 * 60 * 1000;

type BridgeRow = Pick<ITransaction, 'type' | 'extraInputs'>;

export function isPrivateBridgeRow(row: BridgeRow): boolean {
  const extra: IBridgedSendExtraInputs | undefined = row.type === 'bridged-send' ? row.extraInputs : undefined;
  return extra?.provider === 'private-usdcx';
}

/** The record of a private bridge row. Undefined for each other row. Null when this build cannot read the record. */
export function privateBridgeOf(row: BridgeRow): PrivateBridgeRecord | null | undefined {
  if (!isPrivateBridgeRow(row)) return undefined;
  const extra: IBridgedSendExtraInputs = row.extraInputs;
  return extra.privateBridge === undefined ? null : parsePrivateBridgeRecord(extra.privateBridge);
}

/** A status with a higher rank replaces a lower one. Two devices and two realms can write, and a late write must lose. */
const STATUS_RANK: Record<PrivateBridgeStatus, number> = {
  prepared: 0,
  scheduled: 1,
  releasing: 2,
  failed: 3,
  cancelled: 3,
  released: 4,
  taken_back: 4
};

export interface PrivateBridgeChange {
  status: PrivateBridgeStatus;
  failure?: ReleaseFailure;
}

/** The new `extraInputs` for `change`, or undefined when the record has this status or a later one. */
export function withPrivateBridgeChange(
  row: BridgeRow,
  { status, failure }: PrivateBridgeChange
): IBridgedSendExtraInputs | undefined {
  const record = privateBridgeOf(row);
  if (!record || STATUS_RANK[status] <= STATUS_RANK[record.status]) return undefined;
  const { failure: _old, ...rest } = record;
  const next: PrivateBridgeRecord = { ...rest, status, ...(failure === undefined ? {} : { failure }) };
  const extra: IBridgedSendExtraInputs = row.extraInputs;
  return {
    ...extra,
    privateBridge: serializePrivateBridgeRecord(next),
    // The burn exists only now. The USDCx pollers and screens read it from this field.
    ...(status === 'released'
      ? {
          usdcxBurn: {
            noteId: record.burnNoteId,
            // The first felt of the withdrawal attachment is the Circle domain (`encodeBurnWithdrawal`).
            destinationDomain: Number(record.body.attachments[1]?.felts[0] ?? 0),
            phase: 'pending',
            sourceNetwork: record.network
          }
        }
      : {})
  };
}

/** Writes `change` on the row. Gives the row after the write, or undefined when nothing changed. */
export async function writePrivateBridgeChange(
  txId: string,
  change: PrivateBridgeChange
): Promise<ITransaction | undefined> {
  let written: ITransaction | undefined;
  await Repo.transactions.where({ id: txId }).modify(row => {
    const extraInputs = withPrivateBridgeChange(row, change);
    if (extraInputs === undefined) return false;
    row.extraInputs = extraInputs;
    written = row;
    return undefined;
  });
  return written;
}

/** The later of two copies of one restored row. A copy from a device that was offline must not undo a newer status. */
export function laterPrivateBridge(stored: BridgeRow, incoming: BridgeRow): IBridgedSendExtraInputs | undefined {
  const before = privateBridgeOf(stored);
  const after = privateBridgeOf(incoming);
  const storedWins = before && (!after || STATUS_RANK[before.status] >= STATUS_RANK[after.status]);
  return storedWins ? stored.extraInputs : incoming.extraInputs;
}

/** The claims of the private note: the take-back rows of this device, of the backup, and of the Guardian history. */
export async function takeBackRowsOf(record: Pick<PrivateBridgeRecord, 'noteId'>): Promise<ITransaction[]> {
  const [single, batch] = await Promise.all([
    Repo.transactions.where('noteId').equals(record.noteId).toArray(),
    Repo.transactions.where('noteIds').equals(record.noteId).toArray()
  ]);
  const rows = new Map([...single, ...batch].map(row => [row.id, row]));
  return [...rows.values()].filter(row => row.type === 'consume');
}

export type PrivateBridgeState =
  /** The wallet makes and sends the private note. Cancel is not possible yet. */
  | { kind: 'sending' }
  /** Nothing left the account. The money did not move. */
  | { kind: 'not_sent' }
  /** The private note waits. `sendUnconfirmed`: the wallet does not know yet that the network has the note. */
  | { kind: 'waiting'; releaseAt: number; sendUnconfirmed: boolean }
  /** The release time is past. `stalled`: there is no result for two hours. */
  | { kind: 'releasing'; releaseAt: number; stalled: boolean }
  /** The burn is made. Circle did not pay yet. */
  | { kind: 'released'; payout: 'pending' | 'delayed' | 'failed' }
  | { kind: 'paid'; transactionHash?: `0x${string}` }
  /** The take-back transaction runs. */
  | { kind: 'returning'; takeBackTxId: string }
  | { kind: 'taken_back'; takeBackTxId?: string }
  /** No release occurs, and the money is still in the private note. The user must take it back. */
  | { kind: 'needs_take_back'; reason: 'cancelled' | ReleaseFailure; failedTakeBackTxId?: string }
  /** This build cannot read the record. The row keeps it. */
  | { kind: 'unreadable' };

type StateRow = Pick<
  ITransaction,
  | 'type'
  | 'status'
  | 'extraInputs'
  | 'error'
  | 'rawError'
  | 'mayHaveSubmitted'
  | 'processingStartedAt'
  | 'neverCommittedAt'
  | 'submitEvidence'
  | 'restoredFromBackup'
  | 'rotationFunding'
  | 'restoredOutcomeUnconfirmed'
>;

/** True when the network can have the private note. A failed row with no doubt about its submit has no note. */
function noteCanExist(row: StateRow): boolean {
  if (row.status === ITransactionStatus.Completed) return true;
  if (row.neverCommittedAt !== undefined) return false;
  return row.restoredOutcomeUnconfirmed === true || isOutcomeUnconfirmed(row);
}

/** The state of a private bridge row, or undefined for each other row. */
export function privateBridgeStateOf(
  row: StateRow,
  takeBacks: readonly Pick<ITransaction, 'id' | 'status'>[],
  now = Date.now()
): PrivateBridgeState | undefined {
  const record = privateBridgeOf(row);
  if (record === undefined) return undefined;
  if (record === null) return { kind: 'unreadable' };
  const taken = takeBacks.find(claim => claim.status === ITransactionStatus.Completed);
  if (taken) return { kind: 'taken_back', takeBackTxId: taken.id };
  // The status is a fact of the network. It counts also while the wallet does not know how its own submit ended.
  if (record.status === 'released') return payoutStateOf(row, now);
  if (record.status === 'taken_back') return { kind: 'taken_back' };
  if (isLiveTransaction(row)) return { kind: 'sending' };
  if (!noteCanExist(row)) return { kind: 'not_sent' };
  const running = takeBacks.find(claim => isLiveTransaction(claim) || claim.status === ITransactionStatus.Unconfirmed);
  if (running) return { kind: 'returning', takeBackTxId: running.id };
  const { releaseAt } = record.body;
  switch (record.status) {
    case 'cancelled':
    case 'failed': {
      const reason = record.failure ?? 'cancelled';
      // Only the sender and the passthrough can spend the note, and the passthrough did not.
      if (reason === 'note_spent') return { kind: 'taken_back' };
      const failedTakeBackTxId = takeBacks.at(-1)?.id;
      return { kind: 'needs_take_back', reason, ...(failedTakeBackTxId === undefined ? {} : { failedTakeBackTxId }) };
    }
    case 'prepared':
    case 'scheduled':
    case 'releasing':
      return record.status === 'releasing' || now >= releaseAt
        ? { kind: 'releasing', releaseAt, stalled: now >= releaseAt + RELEASE_STALLED_MS }
        : { kind: 'waiting', releaseAt, sendUnconfirmed: row.status !== ITransactionStatus.Completed };
  }
}

function payoutStateOf(row: StateRow, now: number): PrivateBridgeState {
  const extra: IBridgedSendExtraInputs = row.extraInputs;
  const burn = extra.usdcxBurn;
  if (isUsdcxPayoutFailed(burn)) return { kind: 'released', payout: 'failed' };
  if (isUsdcxPayoutConfirmed(burn)) {
    const transactionHash = burn?.payout?.transactionHash;
    return { kind: 'paid', ...(transactionHash === undefined ? {} : { transactionHash }) };
  }
  return { kind: 'released', payout: isUsdcxPayoutDelayed(burn, undefined, now) ? 'delayed' : 'pending' };
}

/** True while `cancelAndTakeBack` can do something for the user. */
export function canTakeBack(state: PrivateBridgeState): boolean {
  switch (state.kind) {
    case 'waiting':
    case 'needs_take_back':
      return true;
    case 'releasing':
      return state.stalled;
    default:
      return false;
  }
}

/** True when nothing more occurs with the money of this row. */
export function isPrivateBridgeSettled(state: PrivateBridgeState): boolean {
  switch (state.kind) {
    case 'paid':
    case 'taken_back':
    case 'not_sent':
      return true;
    case 'released':
      return state.payout === 'failed';
    default:
      return false;
  }
}
