/**
 * The steps that bring money from the loan address back to Miden: `return`, `unlock` and `deliver`. ETH goes through
 * Epoch and USDC through Circle, each in a batch of its own. Every decision reads the chain first, so a restart between
 * two batches never sends the same money again.
 */
import { zeroAddress } from 'viem';

import { convertUnits } from 'lib/epoch/send-amount-search';
import type { IBridgedReceiveExtraInputs, IBridgedReceivePhase, ITransaction } from 'lib/miden/db/types';

import { buildReturnUsdcCalls, buildUnwrapCalls, type LoanBurn } from './batches';
import { BorrowWaitError } from './errors';
import {
  buildEthDeposit,
  depositOutputWei,
  epochHasDeposit,
  type EthDeposit,
  type EthLock,
  readEthLock,
  sampleDepositCalls,
  startEpochTrip
} from './eth-return';
import { burnRecordOf, FIRST_FEE_UNITS, FIRST_FEE_WEI } from './execute';
import { causesOf, isEpochAnswerNo } from './failures';
import { postBatch, postLockCall } from './jobs';
import { CONFIRM_MS, type PositionNow, readPosition } from './loan-read';
import { BorrowStoppedError, finishOperation, goToStep, lookAgainIn, patchOperation, type Running } from './operation';
import { BorrowQuoteError, isEpochRefusal, priceBorrowBatch, quoteLoanBurn } from './quote';
import type { BorrowLoanRecord, BorrowOperationRecord, BorrowReturnClaim } from './record';
import { freeWei, MIN_RETURN_UNITS, MIN_RETURN_WEI, restPhaseOf } from './rest';
import { addEthRow, rowOf } from './rows';
import { BORROW_ETH_DECIMALS, type BorrowDepositRecord } from './types';

/** The ETH of one operation never goes back in more parts than this. */
export const MAX_RETURN_PARTS = 40;
/** An amount that Epoch takes whenever its route works: 0.0001 ETH. */
const PROBE_WEI = 10n ** 14n;
/** A return that gives less than this part of its ETH waits for a better price. */
const WORST_OUTPUT_PERCENT = 95n;
/** How often the wallet looks at the chain while it waits for other people. */
const LOOK_MS = 15_000;
const UNLOCK_LOOK_MS = 60_000;

const ceilDiv = (value: bigint, divisor: bigint) => (value + divisor - 1n) / divisor;
const smaller = (a: bigint, b: bigint) => (a < b ? a : b);
const larger = (a: bigint, b: bigint) => (a > b ? a : b);

/** The amount cannot pay for its own trip. */
class TooSmallError extends Error {}

const isOpen = ({ expires }: BorrowReturnClaim) => Number(expires) * 1000 > Date.now();

/** What is left of the limit that the user reviewed for all the batches that bring ETH back. */
const returnLimitLeft = ({ returnFeeLimitMicroUsd, returnFeePaidMicroUsd }: BorrowOperationRecord): bigint =>
  larger(0n, BigInt(returnFeeLimitMicroUsd ?? 0) - BigInt(returnFeePaidMicroUsd ?? 0));

// ── return ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Gives the mined deposit to Epoch. When Epoch refuses it, the ETH is in the lock and the wallet takes it out. */
async function startTrip(running: Running, deposit: BorrowDepositRecord): Promise<void> {
  const { loan, op } = running;
  // Another page can have given this deposit to Epoch, and can have a newer one on the record by now.
  const assertMine = ({ operation: now }: BorrowLoanRecord) => {
    if (now?.deposit?.nonce !== deposit.nonce) throw new BorrowWaitError('another page continued this trip');
  };
  const unlock = async () => {
    await goToStep(running, 'unlock', { deposit: undefined }, stored => {
      assertMine(stored);
      return {};
    });
  };
  const accept = async () => {
    const rowId = await addEthRow(loan, op, deposit);
    const { wei, expires, midenDecimals } = deposit;
    const claim: BorrowReturnClaim = { rowId, operationId: op.id, wei, expires, midenDecimals };
    await patchOperation(running, { deposit: undefined, receiveEthTxId: rowId }, stored => {
      assertMine(stored);
      return { claims: [...(stored.claims ?? []).filter(known => known.rowId !== rowId), claim] };
    });
  };
  if (await epochHasDeposit(loan, deposit)) return accept();
  if (Number(deposit.expires) * 1000 <= Date.now()) return unlock();
  try {
    await startEpochTrip(loan, deposit, op.stepAt ?? 0);
  } catch (error) {
    if (!isEpochAnswerNo(error)) throw error;
    // Epoch can refuse a request that it took the first time, when its first answer got lost.
    if (await epochHasDeposit(loan, deposit)) return accept();
    return unlock();
  }
  return accept();
}

/**
 * Epoch refused `wei`. It gives the same answer when its whole route is off, so a tiny amount tells the two apart. When
 * the amount was too large, the next try has half of it.
 */
async function sendLess(running: Running, lock: EthLock, wei: bigint): Promise<void> {
  const half = ceilDiv(wei, 2n);
  if (half < MIN_RETURN_WEI) throw new BorrowWaitError('Epoch takes no ETH now');
  try {
    await buildEthDeposit(running.loan, lock, PROBE_WEI);
  } catch (error) {
    throw causesOf(error).some(isEpochRefusal) ? new BorrowWaitError('the route of Epoch is off now') : error;
  }
  await patchOperation(running, { partLimitWei: half.toString(), retryAt: undefined });
}

/** Sends free ETH back, all of it or one part. The fee comes out of that ETH. */
async function depositEth(running: Running, { market, position }: PositionNow, lock: EthLock): Promise<void> {
  const { loan, op } = running;
  const { address } = loan;
  const { idleWethWei } = position;
  const total = freeWei(position);
  const partLimitWei = op.partLimitWei ?? ceilDiv(total, BigInt(op.returnParts ?? 1)).toString();
  const unwrap = idleWethWei > 0n ? buildUnwrapCalls({ market, address, wethWei: idleWethWei }) : [];
  const built: { asked: bigint; sampled: boolean; deposit?: EthDeposit } = { asked: 0n, sampled: false };
  const callsOf = async (wei: bigint) => {
    // The first version is only for the price. The second one holds the real intent.
    if (!built.sampled) {
      built.sampled = true;
      return sampleDepositCalls(lock, wei);
    }
    const deposit = await buildEthDeposit(loan, lock, wei);
    if (depositOutputWei(deposit.record) * 100n < wei * WORST_OUTPUT_PERCENT) {
      throw new BorrowWaitError('the price of Epoch is too low now');
    }
    built.deposit = deposit;
    return deposit.calls;
  };
  const price = () =>
    priceBorrowBatch({
      kind: 'return',
      market,
      address,
      limitMicroUsd: returnLimitLeft(op),
      provisionalFeeUnits: FIRST_FEE_WEI,
      build: async feeUnits => {
        const wei = smaller(total - feeUnits, BigInt(partLimitWei));
        if (wei < PROBE_WEI) throw new TooSmallError();
        built.asked = wei;
        const calls = [...unwrap, ...(await callsOf(wei))];
        return { calls, fee: { address: zeroAddress, decimals: BORROW_ETH_DECIMALS, units: feeUnits } };
      }
    });
  const priced = await price().catch(async (error: unknown) => {
    const causes = causesOf(error);
    switch (true) {
      case causes.some(cause => cause instanceof TooSmallError):
        await patchOperation(running, { ethStays: total.toString() });
        return undefined;
      case causes.some(isEpochRefusal):
        await sendLess(running, lock, built.asked);
        return undefined;
      default:
        throw error;
    }
  });
  const { deposit } = built;
  if (priced === undefined || deposit === undefined) return;
  const { nonce, expires, minimumUnits } = deposit.record;
  const epochClaim = { nonce, expires, minTokenOut: minimumUnits };
  await postBatch(running, 'deposit', priced, { deposit: deposit.record, partLimitWei }, { epochClaim });
}

/** Sends the free USDC back through Circle. The fee comes out of that USDC. */
async function sweepUsdc(running: Running, { market, position }: PositionNow): Promise<void> {
  const { loan, op } = running;
  const { accountId, address } = loan;
  const availableUnits = position.idleUsdcUnits;
  const built: { burn?: LoanBurn } = {};
  const own = op.kind === 'return';
  try {
    const priced = await priceBorrowBatch({
      kind: 'return',
      market,
      address,
      limitMicroUsd: own ? BigInt(op.feeLimitMicroUsd ?? 0) : returnLimitLeft(op),
      provisionalFeeUnits: FIRST_FEE_UNITS,
      build: async feeUnits => {
        const burn = await quoteLoanBurn({ market, accountId, address, budget: availableUnits - feeUnits });
        built.burn = burn;
        return buildReturnUsdcCalls({ market, address, feeUnits, availableUnits, burn });
      }
    });
    const { burn } = built;
    if (burn === undefined) return;
    await postBatch(running, 'sweep', priced, { burn: burnRecordOf(burn, accountId) }, { deadline: burn.expiresAt });
  } catch (error) {
    // The rest of a closed loan is small, and its trip is not in the review of the user. So it can stay, and
    // `bringBack` takes it with a review of its own.
    const stays = error instanceof BorrowQuoteError && error.code === 'fee-too-high' && !own;
    if (!stays) throw error;
    await patchOperation(running, { usdcStays: availableUnits.toString() });
  }
}

/** Sends back what is at the address, one batch for each call. */
export async function returnStep(running: Running): Promise<void> {
  const { loan, op } = running;
  if (op.deposit?.hash !== undefined) return startTrip(running, op.deposit);
  const [now, lock] = await Promise.all([readPosition(loan), readEthLock(loan.chainId, loan.address)]);
  const { position } = now;
  const travels = (loan.claims ?? []).some(isOpen);
  const hasEth = freeWei(position) >= MIN_RETURN_WEI && op.ethStays === undefined;
  const isNew = Date.now() - (op.stepAt ?? 0) < CONFIRM_MS;
  const hasUsdc =
    position.idleUsdcUnits >= MIN_RETURN_UNITS && op.receiveUsdcTxId === undefined && op.usdcStays === undefined;
  switch (true) {
    // The last batch brought ETH to the address, and this node does not show it yet.
    case op.ethComes === true && !hasEth && op.ethStays === undefined && isNew:
      await lookAgainIn(running, 3_000);
      return;
    // ETH is in the lock and Epoch has no claim on it.
    case lock.balance > 0n && !travels:
      await goToStep(running, 'unlock');
      return;
    // One balance per address: the next part waits until the last one left the lock.
    case hasEth && lock.balance > 0n:
      await lookAgainIn(running, LOOK_MS);
      return;
    // A deposit that was mined can need some seconds to show in the lock, and the ETH then still shows at the address.
    case hasEth && travels && isNew:
      await lookAgainIn(running, LOOK_MS);
      return;
    case hasEth && (op.partsSent ?? 0) >= MAX_RETURN_PARTS:
      throw new BorrowStoppedError('the ETH does not go back in so few parts');
    // Epoch takes no deposit while a forced withdrawal is on.
    case hasEth && lock.withdrawal.status !== 'Disabled':
      return postLockCall(running, 'disable', lock);
    case hasEth:
      return depositEth(running, now, lock);
    case hasUsdc:
      return sweepUsdc(running, now);
    default:
      await goToStep(running, 'deliver');
  }
}

// ── unlock ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Takes the whole lock back to the loan address, then goes back to `return`. */
export async function unlockStep(running: Running): Promise<void> {
  const { loan, op } = running;
  const lock = await readEthLock(loan.chainId, loan.address);
  const { status, withdrawableAt } = lock.withdrawal;
  const lockedWei = lock.balance.toString();
  if (lock.balance === 0n) {
    if (status !== 'Disabled') return postLockCall(running, 'disable', lock);
    await goToStep(running, 'return', { lockedWei: undefined });
    return;
  }
  if ((loan.claims ?? []).some(isOpen)) {
    // Epoch can still take this ETH, so the wallet does not touch it before the claim ends.
    await lookAgainIn(running, UNLOCK_LOOK_MS, { lockedWei });
    return;
  }
  if (status === 'Disabled') return postLockCall(running, 'enable', lock);
  const unlockAt = withdrawableAt === undefined ? op.unlockAt : withdrawableAt * 1000;
  const wait = (unlockAt ?? 0) - Date.now();
  if (status === 'Enabled' || wait <= 0) return postLockCall(running, 'withdraw', lock);
  await lookAgainIn(running, Math.min(wait, UNLOCK_LOOK_MS), { lockedWei, unlockAt });
}

// ── deliver ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function phaseOf(row: ITransaction | undefined): IBridgedReceivePhase | undefined {
  const inputs: IBridgedReceiveExtraInputs | undefined = row?.type === 'bridged-receive' ? row.extraInputs : undefined;
  return inputs?.phase;
}

/** Counts the ETH that arrived on Miden, one time for each trip: a counted trip leaves the record in the same write. */
async function countArrived(running: Running): Promise<BorrowReturnClaim[]> {
  const claims = running.loan.claims ?? [];
  const trips = await Promise.all(claims.map(async claim => ({ claim, row: await rowOf(claim.rowId) })));
  const isDone = ({ claim, row }: (typeof trips)[number]) => {
    const phase = phaseOf(row);
    return phase === 'received' || (phase !== 'ready' && !isOpen(claim));
  };
  const done = trips.filter(isDone);
  if (done.length === 0) return claims;
  const weiOf = ({ claim, row }: (typeof trips)[number]) =>
    phaseOf(row) === 'received'
      ? convertUnits(row?.amount ?? 0n, claim.midenDecimals, BORROW_ETH_DECIMALS, 'down')
      : 0n;
  const arrived = new Map(done.map(trip => [trip.claim.rowId, weiOf(trip)]));
  const stored = await patchOperation(running, {}, ({ claims: open = [], returnedWei }) => {
    // Only a trip that is still on the record counts: another page can have counted it after the read above.
    const wei = open.reduce((sum, { rowId }) => sum + (arrived.get(rowId) ?? 0n), 0n);
    return {
      claims: open.filter(({ rowId }) => !arrived.has(rowId)),
      returnedWei: wei === 0n ? returnedWei : (BigInt(returnedWei ?? 0) + wei).toString()
    };
  });
  return stored.claims ?? [];
}

async function isUsdcOnItsWay({ receiveUsdcTxId }: BorrowOperationRecord): Promise<boolean> {
  if (receiveUsdcTxId === undefined) return false;
  switch (phaseOf(await rowOf(receiveUsdcTxId))) {
    case 'submitting':
    case 'delivering':
    case 'ready':
      return true;
    default:
      return false;
  }
}

/** Waits until all trips are on Miden. It reads only the local database until then. */
export async function deliverStep(running: Running): Promise<void> {
  const { loan, op } = running;
  const claims = await countArrived(running);
  if (claims.length > 0 || (await isUsdcOnItsWay(op))) return;
  if (op.kind === 'open' || op.kind === 'more') {
    await finishOperation(running, {}, () => ({}));
    return;
  }
  const [{ position }, lock] = await Promise.all([readPosition(loan), readEthLock(loan.chainId, loan.address)]);
  const ethWaits = freeWei(position) >= MIN_RETURN_WEI;
  const usdcWaits = position.idleUsdcUnits >= MIN_RETURN_UNITS;
  const canSendUsdc = op.receiveUsdcTxId === undefined && op.usdcStays === undefined;
  if (lock.balance > 0n || (ethWaits && op.ethStays === undefined) || (usdcWaits && canSendUsdc)) {
    await goToStep(running, 'return');
    return;
  }
  // What cannot pay for its own trip stays, and the record says so. Money that is worth a trip keeps the loan in sight.
  const phase = restPhaseOf(loan, position);
  await finishOperation(running, {}, stored => ({
    phase,
    closedAt: phase === 'closed' ? (stored.closedAt ?? Date.now()) : stored.closedAt
  }));
}
