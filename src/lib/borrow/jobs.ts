/**
 * The relay batches of a loan. The job of a batch is on the record before the batch is posted, and it stays there until
 * its outcome is known. While a job is there, the wallet signs nothing for this loan.
 */
import type { Hash } from 'viem';

import { relayQuoteFee } from 'lib/evm-relay/quote';
import { RELAY_FINAL_JOB_RETENTION_SECONDS } from 'lib/evm-relay/submit';
import type { RelayJobRef } from 'lib/evm-relay/types';
import type { BorrowEpochClaim } from 'lib/shared/types';

import { BorrowWaitError } from './errors';
import { type EthLock, type LockCall, lockCallOf } from './eth-return';
import { isBatchOver } from './failures';
import { readPosition } from './loan-read';
import { JOB_OVER, type LoanChange, patchOperation, type Running } from './operation';
import type { PricedBatch } from './quote';
import type { BorrowJobKind, BorrowLoanRecord, BorrowOperationRecord } from './record';
import { checkLoanJob, type LoanBatch, sendLoanBatch } from './relay';
import { changeLoan } from './repo';
import { addUsdcRow } from './rows';
import type { LoanPosition } from './types';

/** The relay forgets a final job after a day. After this time, "not found" does not prove that the batch never ran. */
const KNOWN_JOB_MS = (RELAY_FINAL_JOB_RETENTION_SECONDS - 60 * 60) * 1000;

/** What a batch leaves on the record when it can never run. */
function undoOf(kind: BorrowJobKind | undefined): Partial<BorrowOperationRecord> {
  switch (kind) {
    case 'execute':
    case 'sweep':
      return { ...JOB_OVER, burn: undefined };
    case 'deposit':
      return { ...JOB_OVER, deposit: undefined };
    default:
      return JOB_OVER;
  }
}

/**
 * A page that the browser put aside loses its lock, and its code can go on later. So before a batch is posted, the
 * record must still be the one that the batch was built for, or two pages could sign for one decision. `mine` is the job
 * that this submit wrote before: the relay refused it, and the same submit signs again.
 */
export function assertUnchanged(
  { operation: now }: BorrowLoanRecord,
  op: BorrowOperationRecord,
  mine?: RelayJobRef
): void {
  const same =
    now?.status === 'running' &&
    now.job?.id === mine?.id &&
    now.executedAt === undefined &&
    now.step === op.step &&
    now.partsSent === op.partsSent &&
    now.deposit?.hash === op.deposit?.hash &&
    now.receiveUsdcTxId === op.receiveUsdcTxId;
  if (!same) throw new BorrowWaitError('another page continued this operation');
}

/** Writes what came out of `job`. It writes nothing when the record follows another job by now. */
const patchJob = (
  { loan: { id }, op }: Running,
  job: RelayJobRef | undefined,
  change: Partial<BorrowOperationRecord>,
  changeOfLoan: LoanChange = () => ({})
): Promise<BorrowLoanRecord> =>
  changeLoan(id, loan => {
    const { operation: now } = loan;
    if (now?.id !== op.id || job === undefined || now.job?.id !== job.id) return loan;
    return { ...loan, ...changeOfLoan(loan), operation: { ...now, ...change, updatedAt: Date.now() } };
  });

async function post(
  running: Running,
  kind: BorrowJobKind,
  batch: Omit<LoanBatch, 'onJob'>,
  change: Partial<BorrowOperationRecord>
): Promise<void> {
  const posted: { job?: RelayJobRef } = {};
  try {
    await sendLoanBatch(running.loan, {
      ...batch,
      onJob: async job => {
        await patchOperation(running, { ...change, job, jobAt: Date.now(), jobKind: kind }, stored => {
          assertUnchanged(stored, running.op, posted.job);
          return {};
        });
        posted.job = job;
      }
    });
  } catch (error) {
    if (isBatchOver(error)) await patchJob(running, posted.job, undoOf(kind));
    throw error;
  }
}

interface BatchLimits {
  /** What the vault builds the Epoch intent of a deposit from. */
  epochClaim?: BorrowEpochClaim;
  /** Unix seconds: the end of the Circle quote in the batch. A batch after it would revert. */
  deadline?: number;
}

/** Signs and posts a batch that pays the relay. `change` goes on the record together with the job. */
export const postBatch = (
  running: Running,
  kind: BorrowJobKind,
  { batch, quote, feeMicroUsd, limitMicroUsd }: PricedBatch,
  change: Partial<BorrowOperationRecord>,
  limits: BatchLimits = {}
): Promise<void> =>
  post(
    running,
    kind,
    { calls: batch.calls, fee: relayQuoteFee(quote), maxFeeMicroUsd: limitMicroUsd, ...limits },
    { ...change, jobFeeMicroUsd: feeMicroUsd.toString() }
  );

/** Signs and posts one call that frees the lock. The relay pays for it. */
export const postLockCall = (running: Running, kind: LockCall, lock: EthLock): Promise<void> =>
  post(
    running,
    kind,
    { calls: [lockCallOf(kind, lock, running.loan.address)], lockId: lock.id },
    { lockedWei: lock.balance.toString() }
  );

const fellByHalf = (before: string, now: bigint, part: bigint) => BigInt(before) - now >= part / 2n && part > 0n;

/**
 * Tells from the chain if the batch of `execute` ran, after the relay forgot its job. A forced sale also lowers the ETH
 * and the debt, so a batch that used money at the address is known by that money.
 */
function ranByChain({ kind, before, expected }: BorrowOperationRecord, now: LoanPosition): boolean {
  if (before === undefined || expected === undefined) return false;
  const debtChange = BigInt(expected.debtUnits) - BigInt(before.debtUnits);
  const ethChange = BigInt(expected.collateralWei) - BigInt(before.collateralWei);
  switch (kind) {
    case 'open':
      return now.debtUnits > 0n;
    case 'more':
      return now.debtUnits - BigInt(before.debtUnits) >= debtChange / 2n;
    case 'repay':
      return fellByHalf(before.idleUsdcUnits, now.idleUsdcUnits, -debtChange);
    case 'add':
      return fellByHalf(before.idleEthWei, now.idleEthWei, ethChange);
    case 'take':
      return now.idleEthWei - BigInt(before.idleEthWei) >= -ethChange / 2n;
    case 'sell':
      return fellByHalf(before.collateralWei, now.collateralWei, -ethChange);
    case 'return':
      return false;
  }
}

const sum = (units: string | undefined, more: string | undefined) =>
  (BigInt(units ?? 0) + BigInt(more ?? 0)).toString();

/** Stores what a batch did. `hash` is unknown when the relay forgot the job. */
async function jobRan(running: Running, hash: Hash | undefined): Promise<BorrowLoanRecord> {
  const { loan, op } = running;
  const { burn, deposit, jobFeeMicroUsd, returnFeePaidMicroUsd } = op;
  // With no hash, no row can follow the burn. The USDCx then arrives as a transfer to the account.
  const receiveUsdcTxId =
    burn !== undefined && hash !== undefined ? await addUsdcRow(loan, op, burn, hash) : op.receiveUsdcTxId;
  const paid = { returnFeePaidMicroUsd: sum(returnFeePaidMicroUsd, jobFeeMicroUsd) };
  const now = Date.now();
  switch (op.jobKind) {
    case 'sweep':
      // The USDC batch of a `return` has a limit of its own.
      return patchJob(running, op.job, {
        ...JOB_OVER,
        ...(op.kind === 'return' ? {} : paid),
        burn: undefined,
        receiveUsdcTxId
      });
    case 'deposit': {
      // With no hash, the deposit was never given to Epoch. Its ETH is in the lock, and `unlock` takes it back.
      const mined = deposit !== undefined && hash !== undefined ? { ...deposit, hash } : undefined;
      const change = { ...paid, deposit: mined, partsSent: (op.partsSent ?? 0) + 1, ethComes: undefined, stepAt: now };
      return patchJob(running, op.job, { ...JOB_OVER, ...change });
    }
    case 'withdraw':
      return patchJob(running, op.job, { ...JOB_OVER, ethComes: true, stepAt: now }, ({ claims = [] }) => ({
        claims: claims.filter(({ expires }) => Number(expires) * 1000 > now)
      }));
    case 'enable':
    case 'disable':
      return patchJob(running, op.job, JOB_OVER);
    default:
      return patchJob(running, op.job, {
        ...JOB_OVER,
        burn: undefined,
        receiveUsdcTxId,
        executeHash: hash,
        executedAt: now
      });
  }
}

/** The relay does not know the job any more, and the batch can never run again. So the chain tells what it did. */
async function settleForgotten(running: Running): Promise<BorrowLoanRecord> {
  const { loan, op } = running;
  const executes = op.jobKind === undefined || op.jobKind === 'execute';
  if (!executes) return jobRan(running, undefined);
  const { position } = await readPosition(loan);
  return ranByChain(op, position) ? jobRan(running, undefined) : patchJob(running, op.job, undoOf('execute'));
}

/** Reads the job of the record one time. It throws while the outcome is open, and when the batch changed nothing. */
export async function settleJob(running: Running): Promise<BorrowLoanRecord> {
  const { loan, op } = running;
  if (op.job === undefined) return loan;
  const check = await checkLoanJob(loan, op.job);
  switch (check.state) {
    case 'succeeded':
      return jobRan(running, check.hash);
    case 'pending':
      throw new BorrowWaitError('the relay batch is not mined yet');
    case 'unknown':
      throw new BorrowWaitError('the relay does not tell the state of the batch');
    case 'not-submitted':
      if (Date.now() - (op.jobAt ?? 0) >= KNOWN_JOB_MS) return settleForgotten(running);
      break;
    case 'expired':
      break;
    case 'reverted':
      await patchJob(running, op.job, undoOf(op.jobKind));
      throw new Error('borrow: the relay batch reverted');
  }
  // The batch was never mined and its deadline is over, so a new one can have a new quote.
  await patchJob(running, op.job, undoOf(op.jobKind));
  throw new BorrowWaitError(`the relay batch was not mined (${check.state})`);
}
