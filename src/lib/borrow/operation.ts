/**
 * The state of a running operation: how it moves to the next step, how it waits, and how it ends. Each function writes
 * the record and nothing else.
 */
import { BORROW_BACKOFF_RESET, borrowBackoffMs, borrowFailureOf, FEW_TRIES } from './failures';
import type { BorrowLoanRecord, BorrowOperationRecord } from './record';
import { changeLoan, changeOperation } from './repo';
import type { BorrowLoanPhase, BorrowRefusal, BorrowStep } from './types';

/** A loan with an operation that runs. */
export interface Running {
  loan: BorrowLoanRecord;
  op: BorrowOperationRecord;
}

/**
 * The operation stops, and the user decides what comes next. The money stays where the last step left it. There is no
 * `refusal` when the money only came too late (`BorrowOperation.late`).
 */
export class BorrowRefusedError extends Error {
  constructor(readonly refusal?: BorrowRefusal) {
    super(`borrow: the operation stopped: ${refusal ?? 'the money came late'}`);
    this.name = 'BorrowRefusedError';
  }
}

/** The operation cannot continue. `phase` is the phase of the loan after it, when the stop changes it. */
export class BorrowStoppedError extends Error {
  constructor(
    message: string,
    readonly phase?: BorrowLoanPhase
  ) {
    super(`borrow: ${message}`);
    this.name = 'BorrowStoppedError';
  }
}

export type LoanChange = (loan: BorrowLoanRecord) => Partial<BorrowLoanRecord>;

/** Writes a part of the operation, and of the loan. */
export const patchOperation = (
  { loan, op }: Running,
  change: Partial<BorrowOperationRecord>,
  changeOfLoan?: LoanChange
): Promise<BorrowLoanRecord> => changeOperation(loan.id, op.id, change, changeOfLoan);

/** Moves to a step. The failures of the last step are forgotten. */
export const goToStep = (
  running: Running,
  step: BorrowStep,
  change: Partial<BorrowOperationRecord> = {},
  changeOfLoan?: LoanChange
): Promise<BorrowLoanRecord> =>
  patchOperation(running, { ...BORROW_BACKOFF_RESET, step, stepAt: Date.now(), ...change }, changeOfLoan);

export const finishOperation = (
  running: Running,
  change: Partial<BorrowOperationRecord>,
  changeOfLoan: LoanChange
): Promise<BorrowLoanRecord> =>
  patchOperation(running, { ...BORROW_BACKOFF_RESET, status: 'done', ...change }, changeOfLoan);

/** Looks at this step again after `ms`. It is no failure, so the backoff does not grow. */
export const lookAgainIn = (
  running: Running,
  ms: number,
  change: Partial<BorrowOperationRecord> = {}
): Promise<BorrowLoanRecord> =>
  patchOperation(running, { ...BORROW_BACKOFF_RESET, ...change, retryAt: Date.now() + ms });

/** The job ended, and nothing of it can execute any more. */
export const JOB_OVER: Partial<BorrowOperationRecord> = {
  job: undefined,
  jobAt: undefined,
  jobKind: undefined,
  jobFeeMicroUsd: undefined
};

/** The phase after a stop. An open loan stays open: the stop changed nothing at Aave. */
function phaseAfterStop({ phase, openedAt }: BorrowLoanRecord): BorrowLoanPhase {
  switch (phase) {
    case 'opening':
      return 'refused';
    case 'closing':
      return openedAt === undefined ? 'refused' : 'ended';
    default:
      return phase;
  }
}

const textOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

/** True while money of this operation can still move with no new signature, so the operation must not end. */
const isInFlight = ({ job, deposit, executedAt }: BorrowOperationRecord) =>
  job !== undefined || deposit?.hash !== undefined || executedAt !== undefined;

/**
 * Writes a failure to the record. A passing one waits with backoff. Any other one ends the operation, but never while
 * money of it is in flight: then the wallet keeps to look at it.
 */
export async function recordFailure(loanId: string, operationId: string, error: unknown): Promise<void> {
  const now = Date.now();
  await changeLoan(loanId, loan => {
    const { operation: op } = loan;
    if (op?.id !== operationId) return loan;
    const text = textOf(error);
    const wait = (change: Partial<BorrowOperationRecord> = {}): BorrowLoanRecord => {
      const attempts = (op.attempts ?? 0) + 1;
      const retryAt = now + borrowBackoffMs(attempts);
      return { ...loan, operation: { ...op, attempts, retryAt, error: text, updatedAt: now, ...change } };
    };
    // A stopped operation keeps its own reason. Only its old batch is still read.
    if (op.status !== 'running') return isInFlight(op) ? wait({ error: op.error }) : loan;
    const stop = (change: Partial<BorrowOperationRecord>, phase = phaseAfterStop(loan)): BorrowLoanRecord => {
      const operation = { ...op, ...BORROW_BACKOFF_RESET, error: text, updatedAt: now, ...change };
      const closedAt = phase === 'closed' ? (loan.closedAt ?? now) : loan.closedAt;
      return { ...loan, phase, closedAt, operation };
    };
    if (isInFlight(op)) return wait();
    if (error instanceof BorrowRefusedError) return stop({ status: 'refused', refusal: error.refusal });
    if (error instanceof BorrowStoppedError) return stop({ status: 'failed' }, error.phase);
    const tries = (op.tries ?? 0) + 1;
    switch (borrowFailureOf(error)) {
      case 'wait':
        return wait();
      case 'few':
        return tries < FEW_TRIES ? wait({ tries }) : stop({ status: 'failed' });
      case 'fee':
        return stop({ status: 'refused', refusal: 'fee-too-high' });
      case 'sale':
        return stop({ status: 'refused', refusal: 'sale-too-large' });
      case 'stop':
        return stop({ status: 'failed' });
    }
  });
}
