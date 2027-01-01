/**
 * The stored form of a loan, and the check of a loan record that comes from a wallet file. This module is a leaf: the
 * database module (`lib/miden/repo.ts`) imports it.
 */
import type { CompactRequest } from '@epoch-protocol/epoch-intents-sdk';
import { type Hash, isHash } from 'viem';

import { lowerAddress } from 'lib/evm-relay/parse';
import type { RelayJobRef } from 'lib/evm-relay/types';
import { isRecord } from 'lib/update/guards';

import type {
  BorrowLoan,
  BorrowLoanPhase,
  BorrowOperation,
  BorrowOperationKind,
  BorrowRefusal,
  BorrowStep
} from './types';

/** What the relay batch of `BorrowOperation.job` does. `sweep` burns USDC for Miden, `deposit` sends ETH to Epoch. */
export type BorrowJobKind = 'execute' | 'sweep' | 'deposit' | 'enable' | 'disable' | 'withdraw';

/** The collateral, the debt and the free money of a loan address, as decimal strings. */
export interface BorrowAmountsRecord {
  collateralWei: string;
  debtUnits: string;
  idleEthWei: string;
  idleUsdcUnits: string;
}

/** An operation with what the engine keeps for itself. The screens read only `BorrowOperation`. */
export interface BorrowOperationRecord extends BorrowOperation {
  /** The highest relay fee that the user reviewed for the batch of `execute`, in micro-dollars. */
  feeLimitMicroUsd?: string;
  /** The reviewed limit for all batches that bring money back together, and what these batches paid until now. */
  returnFeeLimitMicroUsd?: string;
  returnFeePaidMicroUsd?: string;
  /** The fee of `job`. It counts only when the batch ran. */
  jobFeeMicroUsd?: string;
  /** When the current step started, in ms. */
  stepAt?: number;
  /** What was at the address before the money left Miden. What is above it arrived for this operation. */
  baseline?: { idleEthWei: string; idleUsdcUnits: string };
  /** When the wallet signed `job`, in ms. The relay forgets a job some time after it. */
  jobAt?: number;
  jobKind?: BorrowJobKind;
  /** The address right before the batch of `execute` was signed. It tells later if that batch ran. */
  before?: BorrowAmountsRecord;
  /** When the wallet saw that the batch of `execute` ran, in ms. It goes away when its result is stored. */
  executedAt?: number;
  /** The position that the batch of `execute` leaves. Less than this is a forced sale in the same minutes. */
  expected?: { collateralWei: string; debtUnits: string };
  /** The ETH price at the signature (`BORROW_PRICE_DECIMALS`). */
  ethPrice?: string;
  /** The USDC that the batch burns for Miden, and the facts of that burn for the wallet row. */
  burn?: BorrowBurnRecord;
  /** The deposit of ETH for Epoch. It is stored before its batch is posted, and stays until Epoch answers. */
  deposit?: BorrowDepositRecord;
  /** The most ETH of one return, when Epoch does not take all of it at one time. */
  partLimitWei?: string;
  /** In how many parts the reviewed quote brings the ETH back, and how many deposits Epoch accepted until now. */
  returnParts?: number;
  partsSent?: number;
  /** ETH is on its way to the address from a batch of ours, so a read that does not show it is old. */
  ethComes?: boolean;
  /** Failures that a new batch can pass. `attempts` counts all failures. */
  tries?: number;
  /** What stays at the address, because it cannot pay for its own trip. */
  usdcStays?: string;
  ethStays?: string;
}

/** An ETH deposit at The Compact, with all that Epoch needs to start the trip after a restart. */
export interface BorrowDepositRecord {
  wei: string;
  nonce: string;
  /** Unix seconds. After it, Epoch cannot take the ETH any more. */
  expires: string;
  /** ETH that arrives on Miden, in base units of the faucet, and that faucet. */
  minimumUnits: string;
  faucetId: string;
  midenDecimals: number;
  allocatorUrl: string;
  request: CompactRequest;
  /** The mined batch. Absent while the batch can still fail. */
  hash?: Hash;
}

/** An ETH trip that Epoch accepted. Its ETH can still be in the lock, and it is not ours to take back. */
export interface BorrowReturnClaim {
  /** The `bridged-receive` row of the trip. */
  rowId: string;
  operationId: string;
  wei: string;
  /** Unix seconds. */
  expires: string;
  midenDecimals: number;
}

/** What the `bridged-receive` row of a USDC burn needs. It is stored with the relay job, before the POST. */
export interface BorrowBurnRecord {
  /** USDCx that arrives on Miden, in base units. */
  units: string;
  forwardFee: string;
  sourceDomain: number;
  remoteRecipient: string;
}

/** A trip out of Miden whose operation ended, with no proof that its money never arrives. */
export interface BorrowLateTrip {
  /** The `bridged-send` row of the trip. */
  rowId: string;
  /** When the wallet first read that Epoch delivered it, in ms. */
  filledAt?: number;
}

export interface BorrowLoanRecord extends BorrowLoan {
  operation?: BorrowOperationRecord;
  /** The wallet looks at the address while one of these is open, also when the loan is closed. */
  lateTrips?: BorrowLateTrip[];
  /** The ETH trips that Epoch accepted and that did not arrive yet. */
  claims?: BorrowReturnClaim[];
}

/** The error of an operation that was running when its wallet file was made. */
export const RESTORED_OPERATION_ERROR = 'The operation was running when the wallet file was made.';

export const borrowLoanIdOf = (accountId: string, loanIndex: number): string => `${accountId}:${loanIndex}`;

const UNITS = /^(0|[1-9]\d{0,77})$/;
const MAX_TEXT = 512;

const unitsOf = (value: unknown): string | undefined =>
  typeof value === 'string' && UNITS.test(value) ? value : undefined;
const timeOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_TEXT ? value : undefined;

function phaseOf(value: unknown): BorrowLoanPhase | undefined {
  switch (value) {
    case 'opening':
    case 'refused':
    case 'open':
    case 'ended':
    case 'closing':
    case 'closed':
      return value;
    default:
      return undefined;
  }
}

function kindOf(value: unknown): BorrowOperationKind | undefined {
  switch (value) {
    case 'open':
    case 'more':
    case 'take':
    case 'sell':
    case 'repay':
    case 'add':
    case 'return':
      return value;
    default:
      return undefined;
  }
}

function stepOf(value: unknown): BorrowStep | undefined {
  switch (value) {
    case 'send':
    case 'arrive':
    case 'execute':
    case 'return':
    case 'unlock':
    case 'deliver':
      return value;
    default:
      return undefined;
  }
}

function jobKindOf(value: unknown): BorrowJobKind | undefined {
  switch (value) {
    case 'execute':
    case 'sweep':
    case 'deposit':
    case 'enable':
    case 'disable':
    case 'withdraw':
      return value;
    default:
      return undefined;
  }
}

function amountsOf(value: unknown): BorrowAmountsRecord | undefined {
  if (!isRecord(value)) return undefined;
  const collateralWei = unitsOf(value.collateralWei);
  const debtUnits = unitsOf(value.debtUnits);
  const idleEthWei = unitsOf(value.idleEthWei);
  const idleUsdcUnits = unitsOf(value.idleUsdcUnits);
  if (collateralWei === undefined || debtUnits === undefined) return undefined;
  if (idleEthWei === undefined || idleUsdcUnits === undefined) return undefined;
  return { collateralWei, debtUnits, idleEthWei, idleUsdcUnits };
}

function burnOf(value: unknown): BorrowBurnRecord | undefined {
  if (!isRecord(value)) return undefined;
  const units = unitsOf(value.units);
  const forwardFee = unitsOf(value.forwardFee);
  const sourceDomain = timeOf(value.sourceDomain);
  const { remoteRecipient } = value;
  if (units === undefined || forwardFee === undefined || sourceDomain === undefined) return undefined;
  if (typeof remoteRecipient !== 'string' || !isHash(remoteRecipient)) return undefined;
  return { units, forwardFee, sourceDomain, remoteRecipient };
}

function refusalOf(value: unknown): BorrowRefusal | undefined {
  switch (value) {
    case 'price-fell':
    case 'pool-closed':
    case 'too-little-arrived':
    case 'sale-too-large':
    case 'fee-too-high':
      return value;
    default:
      return undefined;
  }
}

function lateTripsOf(value: unknown): BorrowLateTrip[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const trips = value.flatMap(trip => {
    const rowId = isRecord(trip) ? textOf(trip.rowId) : undefined;
    return rowId === undefined ? [] : [{ rowId }];
  });
  return trips.length > 0 ? trips : undefined;
}

function jobOf(value: unknown): RelayJobRef | undefined {
  if (!isRecord(value)) return undefined;
  const { id } = value;
  const chainId = timeOf(value.chainId);
  const deadline = timeOf(value.deadline);
  if (typeof id !== 'string' || !isHash(id) || chainId === undefined || deadline === undefined) return undefined;
  return { id, chainId, deadline };
}

/**
 * The operation of an imported loan. A file must never make the wallet move money with no new tap of the user, so an
 * operation that was running ends here as `failed`. Its relay job stays: a new operation first reads how that job
 * ended, so two batches never run for one decision.
 */
function importedOperation(value: unknown): BorrowOperationRecord | undefined {
  if (!isRecord(value)) return undefined;
  const id = textOf(value.id);
  const kind = kindOf(value.kind);
  const step = stepOf(value.step);
  const createdAt = timeOf(value.createdAt);
  if (id === undefined || kind === undefined || step === undefined || createdAt === undefined) return undefined;
  const base = { id, kind, step, createdAt, updatedAt: timeOf(value.updatedAt) ?? createdAt };
  const { executeHash } = value;
  const kept: Partial<BorrowOperationRecord> = {
    ethWei: unitsOf(value.ethWei),
    usdcUnits: unitsOf(value.usdcUnits),
    closes: value.closes === true ? true : undefined,
    sendTxId: textOf(value.sendTxId),
    receiveUsdcTxId: textOf(value.receiveUsdcTxId),
    receiveEthTxId: textOf(value.receiveEthTxId),
    executeHash: typeof executeHash === 'string' && isHash(executeHash) ? executeHash : undefined,
    job: jobOf(value.job),
    jobAt: timeOf(value.jobAt),
    jobKind: jobKindOf(value.jobKind),
    before: amountsOf(value.before),
    burn: burnOf(value.burn)
  };
  switch (value.status) {
    case 'done':
      return { ...base, ...kept, status: 'done' };
    case 'refused':
      return { ...base, ...kept, status: 'refused', refusal: refusalOf(value.refusal) };
    case 'failed':
      return { ...base, ...kept, status: 'failed', error: textOf(value.error) };
    default:
      return { ...base, ...kept, status: 'failed', error: RESTORED_OPERATION_ERROR };
  }
}

function importedLoan(value: unknown): BorrowLoanRecord | undefined {
  if (!isRecord(value)) return undefined;
  const accountId = textOf(value.accountId);
  const loanIndex = timeOf(value.loanIndex);
  const address = lowerAddress(value.address);
  const marketId = textOf(value.marketId);
  const chainId = timeOf(value.chainId);
  const phase = phaseOf(value.phase);
  const createdAt = timeOf(value.createdAt);
  if (
    accountId === undefined ||
    loanIndex === undefined ||
    address === null ||
    marketId === undefined ||
    chainId === undefined ||
    phase === undefined ||
    createdAt === undefined
  ) {
    return undefined;
  }
  const known = isRecord(value.lastKnown) ? value.lastKnown : {};
  const collateralWei = unitsOf(known.collateralWei);
  const debtUnits = unitsOf(known.debtUnits);
  const sale = isRecord(value.sale) ? value.sale : {};
  const saleEth = unitsOf(sale.ethWei);
  const salePaid = unitsOf(sale.paidUnits);
  const operation = importedOperation(value.operation);
  const stopped = operation?.error === RESTORED_OPERATION_ERROR;
  return {
    id: borrowLoanIdOf(accountId, loanIndex),
    accountId,
    loanIndex,
    address,
    marketId,
    chainId,
    // The opening stopped, and its ETH can be at the address: the user takes it from there.
    phase: stopped && phase === 'opening' ? 'refused' : phase,
    createdAt,
    updatedAt: timeOf(value.updatedAt) ?? createdAt,
    openedAt: timeOf(value.openedAt),
    closedAt: timeOf(value.closedAt),
    borrowedUnits: unitsOf(value.borrowedUnits) ?? '0',
    repaidUnits: unitsOf(value.repaidUnits) ?? '0',
    openPrice: unitsOf(value.openPrice),
    returnedWei: unitsOf(value.returnedWei),
    lastKnown:
      collateralWei !== undefined && debtUnits !== undefined
        ? { collateralWei, debtUnits, at: timeOf(known.at) ?? createdAt }
        : undefined,
    sale:
      saleEth !== undefined && salePaid !== undefined
        ? { ethWei: saleEth, paidUnits: salePaid, at: timeOf(sale.at) ?? createdAt, seen: sale.seen === true }
        : undefined,
    operation,
    lateTrips: lateTripsOf(value.lateTrips),
    recovered: value.recovered === true ? true : undefined
  };
}

/** The loans of a wallet file, checked field by field. Null when the file has no loan table. */
export function importedBorrowLoans(rows: unknown): BorrowLoanRecord[] | null {
  if (!Array.isArray(rows)) return null;
  return rows.flatMap(row => importedLoan(row) ?? []);
}
