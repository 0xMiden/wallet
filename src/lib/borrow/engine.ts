/**
 * Runs a loan from the first signature to the end.
 *
 * Rules that keep the money safe:
 * - The record is written before the money moves, and each relay job before its POST. After a restart the wallet follows
 *   what is stored, and then decides from the chain.
 * - One lock per loan, in all tabs, and at most one operation per loan.
 * - Money leaves Miden only in `openLoan` and `startLoanOperation`, one time per call. A restart never sends again.
 * - No batch pays more than the limits that the user reviewed.
 */
import { v4 as uuid } from 'uuid';

import { bridgeEpochSend } from 'lib/epoch/epoch-send';
import type { BridgeNoteDeps } from 'lib/epoch/miden-note';
import { ITransactionStatus } from 'lib/miden/db/types';
import { assessOutgoingSpendingLimitDetails } from 'lib/miden/spending-limits/queue';
import {
  type SpendingLimitAuthorization,
  SpendingLimitAuthorizationRequiredError
} from 'lib/miden/spending-limits/types';
import { initBridgeConfig } from 'lib/remote-config/runtime';
import { getBorrowRelayChain } from 'lib/remote-config/values';

import { deliverStep, returnStep, unlockStep } from './bring';
import { readEthLock } from './eth-return';
import { executeStep, storeResult } from './execute';
import { isQuoteOver } from './failures';
import { settleJob } from './jobs';
import { nextLoanAddress } from './loan-address';
import { readLoan, readPosition } from './loan-read';
import { loanToValueBps, maxNewLtvBps } from './math';
import {
  BorrowRefusedError,
  BorrowStoppedError,
  goToStep,
  lookAgainIn,
  patchOperation,
  recordFailure,
  type Running
} from './operation';
import {
  type LoanActionQuote,
  type LoanReturnQuote,
  type LoanTripOut,
  type OpenLoanQuote,
  relayFeeLimitMicroUsd
} from './quote';
import { type BorrowLateTrip, type BorrowLoanRecord, type BorrowOperationRecord, borrowLoanIdOf } from './record';
import { assertRelayTakesBorrow, BorrowUnavailableError } from './relay';
import {
  addLoan,
  BorrowAddressTakenError,
  changeLoan,
  getLoan,
  tryWithLoanLock,
  withLoanLock,
  withNewLoanLock
} from './repo';
import { restPhaseOf } from './rest';
import { borrowLink, rowOf, sendRowOf } from './rows';
import { intentNonceOf, neverLeft, readTrip } from './trips';
import type { BorrowLoanPhase, BorrowOperationKind, LoanPosition } from './types';
import { loanAfterRead } from './watch';

export { BorrowAddressTakenError, BorrowUnavailableError };

/** Another operation of the loan runs, so a new one cannot start now. */
export class BorrowBusyError extends Error {
  constructor() {
    super('borrow: another operation of this loan runs');
    this.name = 'BorrowBusyError';
  }
}

export interface LoanStarted {
  loanId: string;
  operationId: string;
}

export type LoanDeps = BridgeNoteDeps & {
  spendingLimitAuthorization?: SpendingLimitAuthorization;
  /** Runs one time, when the record is stored and before the money moves. */
  onStarted?: (ids: LoanStarted) => void;
};

// ── The steps before `execute` ───────────────────────────────────────────────────────────────────────────────────────

/** Epoch normally fills in a minute or two. The wallet asks Epoch itself only after this time. */
const ASK_FILL_MS = 60_000;
/** A fill that Epoch confirms can need some time to show on this node. */
const SHOW_FILL_MS = 5 * 60_000;
/** With no intent, Epoch never learned of the note. With one, its solver has a day. */
const NO_INTENT_MS = 30 * 60_000;
const INTENT_MS = 24 * 60 * 60_000;
const SLOW_AFTER_MS = 10 * 60_000;
const SLOW_LOOK_MS = 30_000;
/** An error that only needs a new quote starts again at once, this many times. */
const DIRECT_TRIES = 2;
/** The most steps of one call. A batch and its result need two. */
const MAX_STEPS = 24;

/** The phase after a trip that is proven dead: an opening with nothing at its address is over. */
const phaseAfterNoTrip = ({ kind }: BorrowOperationRecord): BorrowLoanPhase | undefined =>
  kind === 'open' ? 'closed' : undefined;

/** The operation ends, but its trip has no proof of its end. The wallet looks at the address until there is one. */
const keepLateTrip = (running: Running, rowId: string | undefined): Promise<BorrowLoanRecord> =>
  patchOperation(running, {}, ({ lateTrips = [] }) =>
    rowId === undefined || lateTrips.some(trip => trip.rowId === rowId) ? {} : { lateTrips: [...lateTrips, { rowId }] }
  );

/** Follows the Miden transaction that sends the money. It never sends again. */
async function sendStep(running: Running): Promise<void> {
  const { op } = running;
  const row = await sendRowOf(op);
  switch (row?.status) {
    case ITransactionStatus.Completed:
      await goToStep(running, 'arrive', { sendTxId: row?.id });
      return;
    case ITransactionStatus.Queued:
    case ITransactionStatus.GeneratingTransaction:
    case ITransactionStatus.Unconfirmed:
      if (op.sendTxId === undefined) await patchOperation(running, { sendTxId: row?.id });
      return;
    default:
      if (row === undefined || neverLeft(row)) {
        throw new BorrowStoppedError('the money did not leave Miden', phaseAfterNoTrip(op));
      }
      // The note can exist, and a solver can take it. Nobody waits for this trip any more.
      await goToStep(running, 'arrive', { sendTxId: row.id, late: true });
  }
}

interface Arrival {
  arrived: bigint;
  minimum: bigint;
}

/** What arrived at the address for this operation, and the least that the user accepted. */
function arrivalOf(
  { kind, baseline, minimumEthWei, minimumUsdcUnits }: BorrowOperationRecord,
  now: LoanPosition
): Arrival {
  switch (kind) {
    case 'repay':
      return {
        arrived: now.idleUsdcUnits - BigInt(baseline?.idleUsdcUnits ?? 0),
        minimum: BigInt(minimumUsdcUnits ?? 1)
      };
    default:
      return { arrived: now.idleEthWei - BigInt(baseline?.idleEthWei ?? 0), minimum: BigInt(minimumEthWei ?? 1) };
  }
}

/**
 * Waits until the money is at the loan address. Only a proof ends an opening with nothing at its address: after its time
 * the wallet looks on, and the user sees it. Any other operation ends then, because it must not block the loan, and its
 * trip stays in `lateTrips`.
 */
async function arriveStep(running: Running): Promise<void> {
  const { op } = running;
  const { position } = await readPosition(running.loan);
  const loan = await changeLoan(running.loan.id, stored => loanAfterRead(stored, position));
  const { arrived, minimum } = arrivalOf(op, position);
  const waited = Date.now() - (op.stepAt ?? op.updatedAt);
  const late = op.late === true || waited > INTENT_MS;
  if (arrived >= minimum) {
    // After so long the user can have other plans for this ETH, so no loan opens with no new tap.
    if (late && op.kind === 'open') {
      await patchOperation(running, { late: true });
      throw new BorrowRefusedError();
    }
    // This can be the money of an older trip, and then the money of this one still comes.
    if (loan.lateTrips !== undefined) await keepLateTrip(running, op.sendTxId);
    await goToStep(running, 'execute');
    return;
  }
  if (waited < ASK_FILL_MS && !late) return;
  const row = await sendRowOf(op);
  const trip = await readTrip(row, loan);
  const over = late || (waited > NO_INTENT_MS && intentNonceOf(row) === undefined);
  const keepTrip = async () => {
    if (trip !== 'dead') await keepLateTrip(running, row?.id ?? op.sendTxId);
  };
  switch (true) {
    case arrived > 0n && (waited > SHOW_FILL_MS || trip === 'dead'):
      await keepTrip();
      throw new BorrowRefusedError('too-little-arrived');
    case trip === 'dead':
      throw new BorrowStoppedError('the money cannot arrive at the address any more', phaseAfterNoTrip(op));
    case over && op.kind === 'open':
      await lookAgainIn(running, SLOW_LOOK_MS, { late: true });
      return;
    case over:
      await keepTrip();
      throw new BorrowStoppedError('the money did not arrive at the address in time');
    case waited > SLOW_AFTER_MS:
      await lookAgainIn(running, SLOW_LOOK_MS);
  }
}

/**
 * Looks at the address of a loan whose trips have no proof of their end, and forgets each trip that has one now. Money
 * that came puts a closed loan back in sight. A trip that Epoch delivered stays for some time, until each node shows it.
 */
export const followLateTrips = (loanId: string): Promise<void> =>
  tryWithLoanLock(loanId, async () => {
    const loan = await getLoan(loanId);
    if (loan?.lateTrips === undefined) return;
    await initBridgeConfig();
    const { position } = await readPosition(loan);
    const now = Date.now();
    const kept: BorrowLateTrip[] = [];
    for (const trip of loan.lateTrips) {
      const state = trip.filledAt === undefined ? await readTrip(await rowOf(trip.rowId), loan) : 'filled';
      const filledAt = state === 'filled' ? (trip.filledAt ?? now) : undefined;
      const isOver = state === 'dead' || (filledAt !== undefined && now - filledAt > SHOW_FILL_MS);
      if (!isOver) kept.push(filledAt === undefined ? trip : { ...trip, filledAt });
    }
    await changeLoan(loanId, stored => ({
      ...loanAfterRead(stored, position),
      lateTrips: kept.length > 0 ? kept : undefined
    }));
  });

// ── Advance ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** One piece of work. A stored batch always comes first, also for an operation that stopped. */
async function runStep(running: Running): Promise<void> {
  const { op } = running;
  if (op.job !== undefined) {
    await settleJob(running);
    return;
  }
  if (op.executedAt !== undefined) {
    await storeResult(running);
    return;
  }
  if (op.status !== 'running') return;
  switch (op.step) {
    case 'send':
      return sendStep(running);
    case 'arrive':
      return arriveStep(running);
    case 'execute':
      return executeStep(running);
    case 'return':
      return returnStep(running);
    case 'unlock':
      return unlockStep(running);
    case 'deliver':
      return deliverStep(running);
  }
}

/** True when the operation has work now: it runs, or its old batch has no known outcome. */
export function needsAdvance({ operation: op }: BorrowLoanRecord): boolean {
  if (op === undefined) return false;
  return op.status === 'running' || op.job !== undefined || op.executedAt !== undefined;
}

const isDue = ({ retryAt }: BorrowOperationRecord) => (retryAt ?? 0) <= Date.now();

/** Runs steps until the operation waits for something or ends. The caller has the lock of the loan. */
async function advance(loanId: string): Promise<void> {
  let restarts = 0;
  for (let steps = 0; steps < MAX_STEPS; steps += 1) {
    const loan = await getLoan(loanId);
    const op = loan?.operation;
    if (loan === undefined || op === undefined || !needsAdvance(loan) || !isDue(op)) return;
    try {
      await initBridgeConfig();
      await runStep({ loan, op });
    } catch (error) {
      if (isQuoteOver(error) && restarts < DIRECT_TRIES) {
        restarts += 1;
        continue;
      }
      console.warn('[borrow] A step failed', op.step, error);
      await recordFailure(loanId, op.id, error);
      return;
    }
    // A step that wrote nothing waits for something outside.
    if (JSON.stringify(await getLoan(loanId)) === JSON.stringify(loan)) return;
  }
}

/** Continues the operation of a loan. It does nothing when another tab works on the loan. */
export const advanceLoan = (loanId: string): Promise<void> => tryWithLoanLock(loanId, () => advance(loanId));

/** Starts the work on a stored operation, and does not wait for it. The record tells how it goes. */
function advanceBehind(loanId: string): void {
  advanceLoan(loanId).catch(error => console.warn('[borrow] The loan cannot continue now', error));
}

// ── Start ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Refuses a spend above the limit of the user before any record exists. The queue checks it again. */
async function assertSpendingLimit(
  accountId: string,
  { faucetId, midenUnits }: LoanTripOut,
  { spendingLimitAuthorization }: LoanDeps
): Promise<void> {
  if (spendingLimitAuthorization !== undefined) return;
  const details = await assessOutgoingSpendingLimitDetails({ accountId, spends: [{ faucetId, amount: midenUnits }] });
  if (details?.assessment.breach !== undefined) {
    throw new SpendingLimitAuthorizationRequiredError(details.assessment);
  }
}

const baselineOf = ({ idleEthWei, idleUsdcUnits }: LoanPosition) => ({
  idleEthWei: idleEthWei.toString(),
  idleUsdcUnits: idleUsdcUnits.toString()
});

function newOperation(
  kind: BorrowOperationKind,
  fields: Omit<BorrowOperationRecord, 'id' | 'kind' | 'status' | 'createdAt' | 'updatedAt'>
): BorrowOperationRecord {
  const now = Date.now();
  return { id: uuid(), kind, status: 'running', createdAt: now, updatedAt: now, stepAt: now, ...fields };
}

/** The reviewed limits. They are stored before the money moves, and nothing raises them later. */
const limitsOf = ({
  feeLimitMicroUsd,
  returnFeeLimitMicroUsd,
  returnParts
}: Pick<LoanActionQuote, 'feeLimitMicroUsd' | 'returnFeeLimitMicroUsd' | 'returnParts'>) => ({
  feeLimitMicroUsd: feeLimitMicroUsd.toString(),
  returnFeeLimitMicroUsd: returnFeeLimitMicroUsd?.toString(),
  returnParts
});

/** What the user reviewed for the trip out of Miden. */
const tripOf = (send: LoanTripOut | undefined): Partial<BorrowOperationRecord> => {
  switch (send?.token) {
    case 'ETH':
      return { minimumEthWei: send.minimum.toString() };
    case 'USDC':
      return { minimumUsdcUnits: send.minimum.toString() };
    default:
      return {};
  }
};

function tell({ onStarted }: LoanDeps, ids: LoanStarted): void {
  try {
    onStarted?.(ids);
  } catch (error) {
    console.warn('[borrow] The start callback failed', error);
  }
}

/**
 * Sends the money of a stored operation out of Miden. It runs one time, under the lock of the loan, right after the
 * record is stored. Gives the id of the wallet row.
 */
async function sendOut(
  { loan, op }: Running,
  { faucetId, midenUnits, minimum }: LoanTripOut,
  { signTransaction, guardianProvider, spendingLimitAuthorization }: LoanDeps
): Promise<string> {
  try {
    const { txId } = await bridgeEpochSend({
      amount: midenUnits,
      minimumOutputBaseUnits: minimum,
      faucetId,
      destinationAddress: loan.address,
      senderPublicKey: loan.accountId,
      destinationChainId: loan.chainId,
      deps: { signTransaction, guardianProvider },
      spendingLimitAuthorization,
      borrow: borrowLink(loan.id, op)
    });
    const rowId = txId ?? (await sendRowOf(op))?.id;
    if (rowId === undefined) throw new Error('borrow: the send has no row');
    return rowId;
  } catch (error) {
    // With no row, or one that never left, the money is on Miden and the operation ends here. With any other row the
    // money can leave, so the operation stays and follows it.
    const row = await sendRowOf(op);
    if (row === undefined || neverLeft(row)) {
      const text = error instanceof Error ? error.message : String(error);
      await recordFailure(loan.id, op.id, new BorrowStoppedError(text, phaseAfterNoTrip(op)));
    }
    throw error;
  }
}

/** Opens a loan: stores it, then sends the ETH. The rest runs in the background (`advanceLoan`). */
export async function openLoan(
  { quote, accountId }: { quote: OpenLoanQuote; accountId: string },
  deps: LoanDeps
): Promise<{ loanId: string; txId: string }> {
  if (quote.accountId !== accountId) throw new TypeError('borrow: the quote belongs to another account');
  await initBridgeConfig();
  const { market, send, borrowUnits } = quote;
  await assertSpendingLimit(accountId, send, deps);
  await assertRelayTakesBorrow(market, quote.address);
  const now = Date.now();
  const op = newOperation('open', {
    step: 'send',
    ethWei: send.units.toString(),
    usdcUnits: borrowUnits.toString(),
    baseline: { idleEthWei: '0', idleUsdcUnits: '0' },
    ...tripOf(send),
    ...limitsOf(quote)
  });
  const { loanId, sent } = await withNewLoanLock(accountId, async () => {
    const { loanIndex, address } = await nextLoanAddress(accountId);
    if (address.toLowerCase() !== quote.address.toLowerCase()) throw new BorrowAddressTakenError();
    const loan: BorrowLoanRecord = {
      id: borrowLoanIdOf(accountId, loanIndex),
      accountId,
      loanIndex,
      address,
      marketId: market.id,
      chainId: market.chainId,
      phase: 'opening',
      createdAt: now,
      updatedAt: now,
      borrowedUnits: '0',
      repaidUnits: '0',
      operation: op
    };
    return storeAndSend(loan, op, send, deps);
  });
  const txId = await sent;
  advanceBehind(loanId);
  return { loanId, txId };
}

/**
 * Stores a new loan and sends its ETH, both under the lock of the loan, so no other tab sees a loan with no send. It
 * resolves when the loan is stored: the lock for new loans is then free for another tab, and `sent` goes on.
 */
function storeAndSend(
  loan: BorrowLoanRecord,
  op: BorrowOperationRecord,
  send: LoanTripOut,
  deps: LoanDeps
): Promise<{ loanId: string; sent: Promise<string> }> {
  return new Promise((resolve, reject) => {
    const sent: Promise<string> = withLoanLock(loan.id, async () => {
      await addLoan(loan);
      resolve({ loanId: loan.id, sent });
      tell(deps, { loanId: loan.id, operationId: op.id });
      return sendOut({ loan, op }, send, deps);
    });
    // It rejects the outer promise only when the loan was not stored. After that, the caller waits for `sent`.
    sent.catch(reject);
  });
}

// ── Change a loan ────────────────────────────────────────────────────────────────────────────────────────────────────

/** Reads the outcome of an old batch, so that a new operation never starts while it can still execute. */
async function settleOldBatch(loanId: string): Promise<void> {
  for (let tries = 0; tries < 3; tries += 1) {
    const loan = await getLoan(loanId);
    const op = loan?.operation;
    if (loan === undefined || op === undefined || (op.job === undefined && op.executedAt === undefined)) return;
    try {
      await runStep({ loan, op });
    } catch (error) {
      await recordFailure(loanId, op.id, error);
    }
  }
  const left = (await getLoan(loanId))?.operation;
  if (left?.job !== undefined || left?.executedAt !== undefined) throw new BorrowBusyError();
}

/**
 * Throws when the last operation must go on. An `open` or a `more` that only waits for its USDC on Miden does not need
 * the address any more. `bringBack` can also take the place of an operation that waits to sign its batch.
 */
function assertFree({ operation: op }: BorrowLoanRecord, returns: boolean): void {
  if (op === undefined || op.status !== 'running') return;
  if (op.step === 'deliver' && (op.kind === 'open' || op.kind === 'more')) return;
  if (returns && op.step === 'execute') return;
  throw new BorrowBusyError();
}

/** Starts a change of a loan. An operation with a trip out sends its money before this resolves. */
export async function startLoanOperation(
  loanId: string,
  quote: LoanActionQuote,
  deps: LoanDeps
): Promise<{ loanId: string; operationId: string; txId?: string }> {
  const { market, accountId, address, kind, amount, closes, send, sale } = quote;
  const known = await getLoan(loanId);
  const fits =
    known !== undefined &&
    known.accountId === accountId &&
    known.marketId === market.id &&
    known.address.toLowerCase() === address.toLowerCase();
  if (!fits) throw new TypeError('borrow: the quote belongs to another loan');
  await initBridgeConfig();
  if (send !== undefined) await assertSpendingLimit(accountId, send, deps);
  await assertRelayTakesBorrow(market, address);
  const started = await withLoanLock(loanId, async () => {
    await settleOldBatch(loanId);
    assertFree((await getLoan(loanId)) ?? known, false);
    const { position } = await readPosition(known);
    const inUsdc = kind === 'repay' || kind === 'more';
    const op = newOperation(kind, {
      step: send === undefined ? 'execute' : 'send',
      ethWei: inUsdc ? undefined : amount.toString(),
      usdcUnits: inUsdc ? amount.toString() : undefined,
      minimumSaleUsdcUnits: sale?.minimumUsdcUnits.toString(),
      closes: closes ? true : undefined,
      baseline: baselineOf(position),
      ...tripOf(send),
      ...limitsOf(quote)
    });
    const loan = await changeLoan(loanId, stored => ({ ...loanAfterRead(stored, position), operation: op }));
    const ids = { loanId, operationId: op.id };
    tell(deps, ids);
    return send === undefined ? ids : { ...ids, txId: await sendOut({ loan, op }, send, deps) };
  });
  advanceBehind(loanId);
  return started;
}

/** Opens a loan with the ETH that waits at the address, after the first try was refused. The user chose a new amount. */
export async function retryRefusedLoan(loanId: string, usdcUnits: bigint): Promise<void> {
  await initBridgeConfig();
  await withLoanLock(loanId, async () => {
    await settleOldBatch(loanId);
    const known = await getLoan(loanId);
    if (known?.phase !== 'refused') throw new TypeError('borrow: this loan does not wait for a new amount');
    assertFree(known, false);
    const chain = getBorrowRelayChain(known.chainId);
    if (chain === null) throw new BorrowUnavailableError('borrow: the relay does not serve this chain');
    const { state, position } = await readLoan(known);
    const after = { collateralWei: position.idleEthWei, debtUnits: usdcUnits };
    if (usdcUnits <= 0n || loanToValueBps(after, state) > maxNewLtvBps(state))
      throw new BorrowRefusedError('price-fell');
    const op = newOperation('open', {
      step: 'execute',
      ethWei: position.idleEthWei.toString(),
      usdcUnits: usdcUnits.toString(),
      // There is no quote here, so the limit is the one of the document, which every review keeps to.
      feeLimitMicroUsd: relayFeeLimitMicroUsd('open', chain).toString()
    });
    await changeLoan(loanId, loan => ({ ...loan, phase: 'opening', operation: op }));
  });
  advanceBehind(loanId);
}

/**
 * Brings the free money of a loan address back to Miden: the ETH and the USDC at the address, and the ETH in The
 * Compact. It takes nothing out of Aave. What the review leaves at the address stays there.
 */
export async function bringBack(loanId: string, quote: LoanReturnQuote): Promise<void> {
  const { receiveEth, receiveUsdc, staysWei, staysUsdcUnits } = quote;
  await initBridgeConfig();
  await withLoanLock(loanId, async () => {
    await settleOldBatch(loanId);
    const op = newOperation('return', {
      step: 'return',
      ethWei: receiveEth?.expected.toString(),
      usdcUnits: receiveUsdc?.expected.toString(),
      ethStays: receiveEth === undefined ? staysWei.toString() : undefined,
      usdcStays: receiveUsdc === undefined ? staysUsdcUnits.toString() : undefined,
      ...limitsOf(quote)
    });
    await changeLoan(loanId, loan => {
      assertFree(loan, true);
      return { ...loan, phase: loan.phase === 'open' ? 'open' : 'closing', operation: op };
    });
  });
  advanceBehind(loanId);
}

/** The user saw the forced sale. A loan that it ended is closed when nothing worth a trip is left at its address. */
export async function markBorrowSaleSeen(loanId: string): Promise<void> {
  const seen = await changeLoan(loanId, loan =>
    loan.sale === undefined || loan.sale.seen ? loan : { ...loan, sale: { ...loan.sale, seen: true } }
  );
  if (seen.phase !== 'ended') return;
  await tryWithLoanLock(loanId, async () => {
    const loan = await getLoan(loanId);
    if (loan?.phase !== 'ended' || needsAdvance(loan)) return;
    try {
      await initBridgeConfig();
      const [{ position }, lock] = await Promise.all([readPosition(loan), readEthLock(loan.chainId, loan.address)]);
      if (lock.balance > 0n || restPhaseOf(loan, position) !== 'closed') return;
      await changeLoan(loanId, stored => ({ ...stored, phase: 'closed', closedAt: Date.now() }));
    } catch (error) {
      // The loan stays in sight, and the next look at it can close it.
      console.warn('[borrow] The address of an ended loan cannot be read now', error);
    }
  });
}
