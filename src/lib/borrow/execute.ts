/**
 * The step `execute`: one batch at Aave. It reads the chain right before it builds, signs only what the user reviewed,
 * and stores what the batch did.
 */
import { usdcxRemoteRecipientFor } from 'lib/usdcx/deposit-target';

import {
  type BorrowBatch,
  buildAddCalls,
  buildMoreCalls,
  buildOpenCalls,
  buildRepayCalls,
  buildSellCalls,
  buildTakeCalls,
  type LoanBurn,
  relayFeeAssetOf
} from './batches';
import { BorrowWaitError } from './failures';
import { assertUnchanged, postBatch } from './jobs';
import { CONFIRM_MS, type PositionNow, readLoan, readPosition } from './loan-read';
import { debtWithReserve, largestSaleWei, loanToValueBps } from './math';
import {
  BorrowRefusedError,
  BorrowStoppedError,
  finishOperation,
  goToStep,
  lookAgainIn,
  patchOperation,
  type Running
} from './operation';
import { priceBorrowBatch, quoteLoanBurn } from './quote';
import type { BorrowAmountsRecord, BorrowBurnRecord, BorrowLoanRecord, BorrowOperationRecord } from './record';
import { changeLoan } from './repo';
import { restPhaseOf } from './rest';
import type { BorrowLoanPhase, BorrowMarketState, LoanPosition } from './types';
import { loanAfterRead, saleBetween, withSale } from './watch';

/** The review allows 40% of the value. ETH can fall during the trip, but above this part the loan does not start. */
const MAX_START_LTV_BPS = 5000n;

/** The fee that the first version of a batch leaves, before the relay gives the real one: 0.02 USDC, or 0.00001 ETH. */
export const FIRST_FEE_UNITS = 20_000n;
export const FIRST_FEE_WEI = 10n ** 13n;

const smaller = (a: bigint, b: bigint) => (a < b ? a : b);
const larger = (a: bigint, b: bigint) => (a > b ? a : b);

/** A batch, and the loan after it. */
interface PlannedBatch {
  batch: BorrowBatch;
  collateralWei: bigint;
  debtUnits: bigint;
  burn?: LoanBurn;
}

type Plan = (feeUnits: bigint) => PlannedBatch | Promise<PlannedBatch>;

type Scene = Running & PositionNow & { state: BorrowMarketState };

/** The facts of a burn that its wallet row needs. */
export const burnRecordOf = ({ source, plan }: LoanBurn, accountId: string): BorrowBurnRecord => ({
  units: plan.intent.value.toString(),
  forwardFee: plan.quote.feeTotalAmount.toString(),
  sourceDomain: source.domain,
  remoteRecipient: usdcxRemoteRecipientFor(accountId).toLowerCase()
});

/** Refuses new debt when the pool cannot give it, or when ETH fell so far that the loan would start near a sale. */
function assertNewDebt({ state }: Scene, units: bigint, after: Pick<LoanPosition, 'collateralWei' | 'debtUnits'>) {
  if (!state.takesLoans || state.availableUsdc < units) throw new BorrowRefusedError('pool-closed');
  assertRoom(state, after);
}

function assertRoom(state: BorrowMarketState, after: Pick<LoanPosition, 'collateralWei' | 'debtUnits'>) {
  if (loanToValueBps(after, state) > smaller(MAX_START_LTV_BPS, state.maxLtvBps)) {
    throw new BorrowRefusedError('price-fell');
  }
}

function planOpen(scene: Scene): Plan {
  const { loan, op, market, position } = scene;
  const borrowUnits = BigInt(op.usdcUnits ?? 0);
  const supplyWei = position.idleEthWei;
  const after = { collateralWei: supplyWei, debtUnits: borrowUnits };
  assertNewDebt(scene, borrowUnits, after);
  const { accountId, address } = loan;
  return async feeUnits => {
    const burn = await quoteLoanBurn({ market, accountId, address, budget: borrowUnits - feeUnits });
    return { ...after, burn, batch: buildOpenCalls({ market, address, feeUnits, supplyWei, borrowUnits, burn }) };
  };
}

function planMore(scene: Scene): Plan {
  const { loan, op, market, position } = scene;
  const borrowUnits = BigInt(op.usdcUnits ?? 0);
  const after = { collateralWei: position.collateralWei, debtUnits: position.debtUnits + borrowUnits };
  assertNewDebt(scene, borrowUnits, after);
  const { accountId, address } = loan;
  return async feeUnits => {
    const burn = await quoteLoanBurn({ market, accountId, address, budget: borrowUnits - feeUnits });
    return { ...after, burn, batch: buildMoreCalls({ market, address, feeUnits, borrowUnits, burn }) };
  };
}

/** Takes out all the ETH of a loan with no debt. */
function planTakeAll({ loan, market, position }: Scene): Plan {
  const { collateralWei, idleWethWei } = position;
  const take = { wei: collateralWei, all: true };
  return feeUnits => ({
    collateralWei: 0n,
    debtUnits: 0n,
    batch: buildTakeCalls({ market, address: loan.address, feeUnits, take, idleWethWei })
  });
}

function planTake(scene: Scene): Plan {
  const { loan, op, market, state, position } = scene;
  const wei = BigInt(op.ethWei ?? 0);
  const { collateralWei, debtUnits, idleWethWei } = position;
  // The yield makes the ETH grow after the review, so nearly all of it means all of it.
  if (debtUnits === 0n && wei * 1_000n >= collateralWei * 999n) return planTakeAll(scene);
  if (wei >= collateralWei) throw new BorrowStoppedError('the loan has less ETH now');
  const after = { collateralWei: collateralWei - wei, debtUnits };
  assertRoom(state, after);
  const take = { wei, all: false };
  return feeUnits => ({
    ...after,
    batch: buildTakeCalls({ market, address: loan.address, feeUnits, take, idleWethWei })
  });
}

function planSell({ loan, op, market, state, position }: Scene): Plan {
  const { address } = loan;
  const { collateralWei, debtUnits } = position;
  const closes = op.closes === true;
  const sellWei = BigInt(op.ethWei ?? 0);
  const minimumUsdcUnits = BigInt(op.minimumSaleUsdcUnits ?? 0);
  const paysAll = minimumUsdcUnits >= debtUnits;
  // A forced sale or interest changed the loan, so the reviewed sale does not fit it any more.
  if (sellWei >= collateralWei || paysAll !== closes) throw new BorrowStoppedError('the sale needs a new review');
  // Aave takes the ETH out before the debt falls, so one batch can sell only as much as the loan can miss.
  if (sellWei > largestSaleWei(position, state)) throw new BorrowRefusedError('sale-too-large');
  return feeUnits => ({
    collateralWei: closes ? 0n : collateralWei - sellWei,
    debtUnits: closes ? 0n : debtUnits - (minimumUsdcUnits - feeUnits),
    batch: buildSellCalls({ market, address, feeUnits, sellWei, minimumUsdcUnits, collateralWei, closes })
  });
}

function planRepay({ loan, op, market, state, position }: Scene): Plan {
  const { address } = loan;
  const { collateralWei, debtUnits, idleUsdcUnits, idleWethWei } = position;
  const closes = op.closes === true;
  if (closes) {
    if (idleUsdcUnits <= debtUnits) throw new BorrowRefusedError('too-little-arrived');
    const batch = { market, address, availableUnits: idleUsdcUnits, collateralWei, closes, idleWethWei };
    return feeUnits => ({ collateralWei: 0n, debtUnits: 0n, batch: buildRepayCalls({ ...batch, feeUnits }) });
  }
  // With no trip, the address had the USDC before, and the user reviewed only a part of it.
  const reviewed = op.minimumUsdcUnits === undefined ? BigInt(op.usdcUnits ?? 0) : idleUsdcUnits;
  // After a forced sale, the debt can be smaller than the money that arrived. Then only the debt is paid.
  const most = smaller(reviewed, debtWithReserve(debtUnits, state));
  return feeUnits => {
    const availableUnits = smaller(idleUsdcUnits, most + feeUnits);
    const paid = availableUnits - feeUnits;
    return {
      collateralWei,
      debtUnits: larger(0n, debtUnits - paid),
      batch: buildRepayCalls({ market, address, feeUnits, availableUnits, collateralWei, closes })
    };
  };
}

function planAdd({ loan, op, market, position }: Scene): Plan {
  const { collateralWei, debtUnits, idleEthWei } = position;
  const availableWei = idleEthWei - BigInt(op.baseline?.idleEthWei ?? 0);
  return feeUnits => ({
    collateralWei: collateralWei + availableWei - feeUnits,
    debtUnits,
    batch: buildAddCalls({ market, address: loan.address, feeUnits, availableWei })
  });
}

function planOf(scene: Scene): Plan {
  const { op, position } = scene;
  // A forced sale paid the whole debt. An operation that closes the loan then only takes the ETH out.
  const ended = position.debtUnits === 0n && op.kind !== 'open' && op.kind !== 'take';
  if (ended && op.closes === true) return planTakeAll(scene);
  if (ended) throw new BorrowStoppedError('a forced sale paid the whole debt', 'ended');
  switch (op.kind) {
    case 'open':
      return planOpen(scene);
    case 'more':
      return planMore(scene);
    case 'take':
      return planTake(scene);
    case 'sell':
      return planSell(scene);
    case 'repay':
      return planRepay(scene);
    case 'add':
      return planAdd(scene);
    case 'return':
      throw new BorrowStoppedError('a return has no batch at Aave');
  }
}

const amountsOf = ({ collateralWei, debtUnits, idleEthWei, idleUsdcUnits }: LoanPosition): BorrowAmountsRecord => ({
  collateralWei: collateralWei.toString(),
  debtUnits: debtUnits.toString(),
  idleEthWei: idleEthWei.toString(),
  idleUsdcUnits: idleUsdcUnits.toString()
});

const phaseWithDebt = (debtUnits: bigint, other: BorrowLoanPhase): BorrowLoanPhase => (debtUnits > 0n ? 'open' : other);

/** True when the operation frees ETH, which then goes back to Miden. */
const freesEth = ({ kind, closes }: BorrowOperationRecord) => kind === 'take' || closes === true;

/** True when the read is at least half way from the position before the batch to the one after it. */
function showsResult({ before, expected }: BorrowOperationRecord, now: LoanPosition): boolean {
  if (before === undefined || expected === undefined) return true;
  const reached = (from: bigint, to: bigint, at: bigint) => {
    if (to === from) return true;
    return to > from ? (at - from) * 2n >= to - from : (from - at) * 2n >= from - to;
  };
  return (
    reached(BigInt(before.collateralWei), BigInt(expected.collateralWei), now.collateralWei) &&
    reached(BigInt(before.debtUnits), BigInt(expected.debtUnits), now.debtUnits)
  );
}

/** What the batch added to the history of the loan. */
function historyOf(loan: BorrowLoanRecord, { kind, usdcUnits, before, expected }: BorrowOperationRecord) {
  switch (kind) {
    case 'open':
    case 'more':
      return { borrowedUnits: (BigInt(loan.borrowedUnits) + BigInt(usdcUnits ?? 0)).toString() };
    case 'repay':
    case 'sell': {
      const paid = BigInt(before?.debtUnits ?? 0) - BigInt(expected?.debtUnits ?? before?.debtUnits ?? 0);
      return { repaidUnits: (BigInt(loan.repaidUnits) + paid).toString() };
    }
    default:
      return {};
  }
}

/** The batch ran. Waits until the chain read shows it, and stores the new position and what comes next. */
export async function storeResult(running: Running): Promise<BorrowLoanRecord> {
  const { op } = running;
  const { position } = await readPosition(running.loan);
  const { executedAt = 0, expected, kind } = op;
  if (Date.now() - executedAt < CONFIRM_MS && !showsResult(op, position)) return lookAgainIn(running, 3_000);
  const { collateralWei, debtUnits, readAt } = position;
  const sale =
    expected === undefined
      ? undefined
      : saleBetween({ collateralWei: BigInt(expected.collateralWei), debtUnits: BigInt(expected.debtUnits) }, position);
  const changeWith = (phase: BorrowLoanPhase) => (loan: BorrowLoanRecord) => {
    // Another page stored this result after the read above, and a batch counts one time.
    if (loan.operation?.executedAt !== op.executedAt) throw new BorrowWaitError('another page stored the result');
    return {
      ...historyOf(loan, op),
      phase,
      lastKnown: { collateralWei: collateralWei.toString(), debtUnits: debtUnits.toString(), at: readAt },
      sale: sale === undefined ? loan.sale : withSale(loan, sale, readAt),
      ...(kind === 'open' ? { openedAt: executedAt, openPrice: op.ethPrice } : {})
    };
  };
  const over = { executedAt: undefined };
  switch (true) {
    // The operation stopped before its result was known, for example in a wallet file. The user decides the rest.
    case op.status !== 'running':
      return patchOperation(running, over, changeWith(restPhaseOf({ openedAt: executedAt }, position)));
    case kind === 'open' || kind === 'more':
      return goToStep(running, 'deliver', over, changeWith(phaseWithDebt(debtUnits, 'ended')));
    case freesEth(op):
      return goToStep(running, 'return', { ...over, ethComes: true }, changeWith(phaseWithDebt(debtUnits, 'closing')));
    default:
      return finishOperation(running, over, changeWith(phaseWithDebt(debtUnits, 'ended')));
  }
}

/** Builds, signs and posts the batch of an operation. */
export async function executeStep(running: Running): Promise<void> {
  const now = await readLoan(running.loan);
  const { market, state, position } = now;
  // The comparison that finds a sale comes first: the batch must fit the loan as it is now.
  const loan = await changeLoan(running.loan.id, stored => loanAfterRead(stored, position));
  const { op } = running;
  const scene: Scene = { loan, op, ...now };
  if (op.closes === true && position.debtUnits === 0n && position.collateralWei === 0n) {
    await goToStep(running, 'return', {}, () => ({ phase: 'closing' }));
    return;
  }
  if (op.kind === 'open' && position.debtUnits > 0n) {
    // The loan is there, so its batch ran. A second one would borrow two times.
    await patchOperation(running, { executedAt: Date.now() }, stored => {
      assertUnchanged(stored, op);
      return {};
    });
    return;
  }
  const plan = planOf(scene);
  const closes = op.closes === true;
  const feeInEth = relayFeeAssetOf(op.kind, closes, market).address !== market.loan.contractAddress;
  // The last version that `build` made is the one that is signed.
  const built: { last?: PlannedBatch } = {};
  const priced = await priceBorrowBatch({
    kind: op.kind,
    market,
    address: loan.address,
    limitMicroUsd: BigInt(op.feeLimitMicroUsd ?? 0),
    provisionalFeeUnits: feeInEth ? FIRST_FEE_WEI : FIRST_FEE_UNITS,
    build: async feeUnits => {
      const planned = await plan(feeUnits);
      built.last = planned;
      return planned.batch;
    }
  });
  const { last: after } = built;
  if (after === undefined) throw new Error('borrow: the batch was not built');
  const change = {
    before: amountsOf(position),
    expected: { collateralWei: after.collateralWei.toString(), debtUnits: after.debtUnits.toString() },
    ethPrice: state.ethPrice.toString(),
    burn: after.burn === undefined ? undefined : burnRecordOf(after.burn, loan.accountId)
  };
  const limits = after.burn === undefined ? {} : { deadline: after.burn.expiresAt };
  await postBatch({ loan, op }, 'execute', priced, change, limits);
}
