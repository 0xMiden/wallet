import { type ITransaction, type ITransactionStage, ITransactionStatus } from 'lib/miden/db/types';
import { sameWalletAccountId } from 'lib/miden/sdk/helpers';
import { compareQueuedOrder, isQueuedRowEligible } from 'lib/miden/transaction/queue-admission-diagnostics';

/**
 * How long, in seconds, a completed transaction still counts as the one the Guardian is settling. The wallet completes
 * a row before its Guardian settles the delta, and a proposal in that time is refused (#312). The window counts back
 * from the time the waiting row was queued.
 */
export const SETTLING_WINDOW_SEC = 30;

/** The same window once the Guardian has refused the row: something is settling for certain, so look further back. */
export const REFUSED_SETTLING_WINDOW_SEC = 120;

/** The stages a Guardian row goes through before its Guardian has taken its proposal. */
const BEFORE_APPROVAL: ReadonlySet<ITransactionStage> = new Set(['syncing', 'sending', 'creating-proposal']);

/** Stages stamped once a Guardian proposal has been taken (or signed locally) and beyond. */
const POST_PROPOSAL_STAGES: readonly ITransactionStage[] = [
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
];

/** Whether any post-proposal stage has been stamped on the row. */
export const hasPostProposalStamp = (
  stageTimestamps: Partial<Record<ITransactionStage, number>> | undefined
): boolean => stageTimestamps !== undefined && POST_PROPOSAL_STAGES.some(stage => stageTimestamps[stage] !== undefined);

/** A Guardian row that waits its turn, with the transaction it waits for when the wallet knows it. */
export interface TransactionWait {
  ahead?: ITransaction;
}

/** The copy of a wait: the label of the first step and the line under the steps. */
export const waitCopyKeys = ({ ahead }: TransactionWait): { step: string; description: string } => {
  switch (ahead?.type) {
    case undefined:
      return { step: 'guardianBusyStep', description: 'guardianBusyDescription' };
    case 'consume':
      return { step: 'aheadClaimStep', description: 'aheadClaimDescription' };
    default:
      return { step: 'aheadStep', description: 'aheadDescription' };
  }
};

/** Whether the Guardian has not yet taken this row's proposal, so another transaction can still hold it up. */
export const isBeforeApproval = (row: Pick<ITransaction, 'status' | 'stage' | 'stageTimestamps'>): boolean =>
  row.status === ITransactionStatus.Queued ||
  (row.status === ITransactionStatus.GeneratingTransaction &&
    (row.stage === undefined ||
      (BEFORE_APPROVAL.has(row.stage) && (row.stage !== 'sending' || !hasPostProposalStamp(row.stageTimestamps)))));

/** Whether the row's last requeue came from its Guardian still settling an earlier delta. A pickup keeps the cause. */
const wasRefusedAsBusy = (row: ITransaction): boolean =>
  row.guardianBusy === true || row.lastDeferral === 'guardian_backpressure';

/**
 * The wait of a Guardian account's `row`, or undefined when nothing holds it up (#2509). `others` are rows of any
 * account; only those of the row's own account count, since the Guardian settles one delta at a time per account.
 *
 * The wait starts while the row is queued and ends when the Guardian takes its proposal. It does not end when the
 * transaction ahead completes in the wallet, because the Guardian can still be settling that one. Thus the first step
 * never goes from running back to waiting.
 */
export const transactionWaitOf = (
  row: ITransaction,
  others: readonly ITransaction[],
  nowSec: number,
  canFinalizeSignatureSwitch?: boolean
): TransactionWait | undefined => {
  if (!isBeforeApproval(row)) return undefined;
  // Waiting for Guardian history to record a claim consumed on another device is not a local transaction conflict.
  if (row.backpressureReason === 'claim_history_pending') return {};

  const refused = wasRefusedAsBusy(row);
  const selfCoolingDown =
    row.status === ITransactionStatus.Queued && row.nextEligibleAt !== undefined && row.nextEligibleAt > nowSec;
  if (selfCoolingDown && !refused) return undefined;

  const sameAccount = others.filter(
    other =>
      other.id !== row.id &&
      !other.restoredFromBackup &&
      !other.recovered &&
      sameWalletAccountId(other.accountId, row.accountId)
  );

  // While the row itself cools down, the queue skips it, so running or earlier queued rows are not what block it.
  if (row.status === ITransactionStatus.Queued && !selfCoolingDown) {
    const running = sameAccount.find(other => other.status === ITransactionStatus.GeneratingTransaction);
    if (running) return { ahead: running };
    // A row that backs off, waits for a recovery phrase, or cannot finalize here does not hold this one up.
    const [next] = sameAccount
      .filter(
        other => isQueuedRowEligible(other, nowSec, canFinalizeSignatureSwitch) && compareQueuedOrder(other, row) < 0
      )
      .sort(compareQueuedOrder);
    if (next) return { ahead: next };
  }

  // Requeued for another reason (an outage, a rate limit): do not blame a historical settled transaction.
  if (!refused && row.lastDeferral !== undefined) return undefined;

  const maxAge = refused ? REFUSED_SETTLING_WINDOW_SEC : SETTLING_WINDOW_SEC;
  const settlingSince = Math.max(row.initiatedAt - maxAge, nowSec - maxAge);
  // `processingStartedAt` is set only on a row the pipeline ran, so a receipt that was written complete is left out.
  const [settling] = sameAccount
    .filter(
      other =>
        other.status === ITransactionStatus.Completed &&
        other.processingStartedAt !== undefined &&
        (other.completedAt ?? 0) >= settlingSince
    )
    .sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0));
  if (settling) return { ahead: settling };
  return refused ? {} : undefined;
};

/**
 * Earliest future unix second at which `transactionWaitOf` can change purely from elapsed time
 * (a cooldown ending or a settling window expiring), or `undefined` when no timer is needed.
 */
export const nextTransactionWaitBoundarySec = (
  row: ITransaction,
  others: readonly ITransaction[],
  nowSec: number,
  canFinalizeSignatureSwitch?: boolean
): number | undefined => {
  if (!isBeforeApproval(row) || row.backpressureReason === 'claim_history_pending') return undefined;
  const refused = wasRefusedAsBusy(row);
  const checkSettling = refused || row.lastDeferral === undefined;

  let earliest: number | undefined;
  const consider = (sec: number | undefined) => {
    if (sec !== undefined && sec > nowSec && (earliest === undefined || sec < earliest)) {
      earliest = sec;
    }
  };

  if (row.status === ITransactionStatus.Queued) {
    consider(row.nextEligibleAt);
  }
  const maxAge = refused ? REFUSED_SETTLING_WINDOW_SEC : SETTLING_WINDOW_SEC;
  for (const other of others) {
    if (
      other.id === row.id ||
      other.restoredFromBackup ||
      other.recovered ||
      !sameWalletAccountId(other.accountId, row.accountId)
    ) {
      continue;
    }
    if (
      row.status === ITransactionStatus.Queued &&
      other.status === ITransactionStatus.Queued &&
      !other.awaitingRecoverySeed &&
      (canFinalizeSignatureSwitch !== false || other.type !== 'switch-signature-scheme') &&
      compareQueuedOrder(other, row) < 0
    ) {
      consider(other.nextEligibleAt);
    }
    if (
      checkSettling &&
      other.status === ITransactionStatus.Completed &&
      other.processingStartedAt !== undefined &&
      other.completedAt !== undefined
    ) {
      consider(other.completedAt + maxAge + 1);
    }
  }
  return earliest;
};
