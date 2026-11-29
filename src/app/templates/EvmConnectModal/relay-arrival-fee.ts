/**
 * The exact relay fees of a pending relay deposit in `deduct` gas mode, when its funds are at the deposit address.
 * The review keeps a reserve for the relay fees (`relay-fee-reserve.ts`), and the reserve is an upper limit. When the
 * route bridges the typed amount less the reserve, the part of the reserve that the real fees do not use stays at the
 * address. This module gets the exact fees, so the route bridges the typed amount less the exact fees, and nothing
 * stays at the address.
 *
 * The relay gives a signed quote for a batch. The quote binds the fee, the gas and the relay nonce of the address. It
 * does not bind the calls, and the fee does not change with the bridged amount. So the module asks for the quote of
 * the provisional calls (the typed amount less the reserve): the relay only simulates them. The module never relays
 * them. The screen then sends the calls of the final amount with the signed fee of that quote.
 *
 * The sequence of each route:
 * - Agglayer (ONE batch): read the allowance of the bridge (an ERC-20 only); build the approval (when the allowance is
 *   below the typed amount) and `bridgeAsset`; read the balance; get the quote of the batch.
 * - Epoch: the Epoch SDK sends the approval and the deposit as two transactions, and the deposit cannot be simulated
 *   without the allowance. So for an ERC-20 whose allowance of The Compact is below the typed amount, the module first
 *   relays the approval itself (`approve(0)` first when the allowance is not 0), and pays its quoted fee. Then it reads
 *   the balance and gets the quote of the deposit call alone. For the native coin it reads no allowance.
 * - Circle (`usdcx`): no exact fees. The deposit keeps the reserve of the review.
 *
 * The approval relay pays its fee before the deposit starts, and the screen that sent it can close in that time. So
 * the relay is stored on the pending deposit record (`PendingRelayApproval`) before its POST. A later pricing of the
 * same deposit follows the stored relay to its end and takes its fee as paid. It sends no second approval. A stored
 * relay that did not execute (reverted, expired, never submitted) is removed from the record, and the pricing then
 * continues as for a new deposit.
 *
 * Every fee of the deposit must fit in the reserve of the review. A fee above it is a `RelayFeeRefusedError`
 * (`above-reserve`): the user then never receives less than the review showed.
 *
 * Security rule: the Compact address of the lock settings comes from a remote service (the allocator). The wallet
 * approves The Compact only when that address is the Compact address that the wallet itself knows for the chain
 * (letter case is ignored). Else the module throws `CompactAddressMismatchError` before it reads or sends anything.
 */
import type { Address } from 'viem';

import { midenAddrToEvmAddr } from 'lib/agglayer';
import type { CompactLockConfig } from 'lib/epoch/bridge-in-lock-scan';
import type { BatchCall } from 'lib/evm-relay/batch';
import {
  RelayExpiredError,
  RelayNotSubmittedError,
  RelayRevertedError,
  RelayStillPendingError,
  RelayUnknownOutcomeError
} from 'lib/evm-relay/errors';
import type { RelayReviewedFee } from 'lib/evm-relay/guards';
import { lowerAddress } from 'lib/evm-relay/parse';
import type { PendingRelayApproval, PendingRelayDeposit } from 'lib/evm-relay/pending-deposit';
import { quoteRelayFee, type RelayCheckedQuote, relayQuoteFee } from 'lib/evm-relay/quote';
import type { RelaySource } from 'lib/evm-relay/source';
import type { RelayGasMode, RelayJobRef } from 'lib/evm-relay/types';
import type { AgglayerRecoveryConfig } from 'lib/remote-config/schema';

import type { RelayRoute } from './relay-deposit-record';
import { agglayerBridgeCalls, compactDepositCalls, erc20ApproveCall } from './relay-fee-estimate';
import {
  recordedFeeReserveOf,
  type RelayArrivalFees,
  relayCountOf,
  RelayFeeRefusedError,
  relayFeeRefusalOf,
  type RelayFeeTexts
} from './relay-fee-reserve';

const NATIVE_TOKEN_ADDRESS = '0x0000000000000000000000000000000000000000';

/** What the pricing reads and sends. The screen gives the real ones; tests give fakes. */
export interface RelayArrivalEffects {
  /** The balance of the source token at the relay address, in base units. */
  readBalance(): Promise<bigint>;
  /** The allowance that the relay address gives to `spender` for the source token. Not called for the native coin. */
  readAllowance(spender: Address): Promise<bigint>;
  /**
   * Relays the calls as ONE batch that pays this reviewed fee. It calls `onJob` with the relay job after the batch is
   * signed and before the POST, and resolves when the batch is mined. It rejects with the relay error of a batch that
   * was not sent or did not succeed.
   */
  relay(calls: BatchCall[], fee: RelayReviewedFee, onJob: (job: RelayJobRef) => Promise<void>): Promise<void>;
  /**
   * Follows a relay job that an earlier pricing stored, to its end. It resolves when the job succeeded, and rejects
   * with the relay error of a job that did not.
   */
  resumeApproval(job: RelayJobRef): Promise<void>;
  /** Stores the approval relay on the pending deposit record, or removes it (null). */
  saveApproval(approval: PendingRelayApproval | null): Promise<void>;
  /** Tests replace the quote. */
  quote?: typeof quoteRelayFee;
}

export interface RelayArrivalFeeInput {
  deposit: Pick<PendingRelayDeposit, 'id' | 'amountBaseUnits' | 'feeReserveBaseUnits' | 'approval'>;
  route: RelayRoute;
  source: RelaySource;
  chainId: number;
  /** The source token (the zero address is the native coin) and its decimals. It pays the fee. */
  token: { address: string | undefined; decimals: number };
  /** The Miden account that receives the deposit. */
  midenAccountId: string;
  /** The Agglayer route of the chain, or undefined when it has none. */
  agglayer: AgglayerRecoveryConfig | undefined;
  /** The lock settings of the Epoch allocator on the chain, or undefined while they are not known. */
  epochLock: CompactLockConfig | undefined;
  /** The Compact address that the wallet itself knows for the chain, or undefined when it knows none. */
  knownCompact: string | undefined;
  texts: RelayFeeTexts;
  effects: RelayArrivalEffects;
}

/** The answer of the pricing of one pending deposit: its exact fees, or null when it keeps the reserve of the review. */
export interface RelayArrivalPricing {
  depositId: string;
  fees: RelayArrivalFees | null;
}

/** The Compact address of the lock settings is not the Compact address that the wallet knows for the chain. */
export class CompactAddressMismatchError extends Error {
  constructor(message?: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CompactAddressMismatchError';
  }
}

/** The values of one pricing that every step reads. */
interface ArrivalContext {
  input: RelayArrivalFeeInput;
  /** The source token in lower case. */
  address: Address;
  native: boolean;
  /** The typed amount in base units. */
  typed: bigint;
  /** The reserve of the review: every relay fee of the deposit must fit in it. */
  reserve: bigint;
  /** The typed amount less the reserve: the amount of the calls of the quote. */
  provisional: bigint;
}

function aboveReserve(texts: RelayFeeTexts): RelayFeeRefusedError {
  return new RelayFeeRefusedError('above-reserve', texts['above-reserve']);
}

/** The result of `build`, or null when it throws (a config value or the Miden account id does not parse). */
function builtOrNull<T>(build: () => T): T | null {
  try {
    return build();
  } catch {
    return null;
  }
}

/** The checked quote of `calls`. A fee refusal of the relay becomes a `RelayFeeRefusedError` with the user text. */
async function checkedQuoteOf(context: ArrivalContext, calls: readonly BatchCall[]): Promise<RelayCheckedQuote> {
  const { input, address } = context;
  const quote = input.effects.quote ?? quoteRelayFee;
  try {
    return await quote(input.source, input.chainId, calls, { address, decimals: input.token.decimals });
  } catch (err) {
    const refusal = relayFeeRefusalOf(err);
    if (refusal === undefined) throw err;
    throw new RelayFeeRefusedError(refusal, input.texts[refusal], { cause: err });
  }
}

/**
 * The common end of each route. `paidByRelay` is the fee that this pricing paid already (the Epoch approval relay).
 * The address can hold the funds of another pending deposit too, so the balance alone does not show what this deposit
 * paid: the paid part is the larger of `paidByRelay` and the shortfall of the balance below the typed amount.
 */
async function exactFeesOf(
  context: ArrivalContext,
  calls: readonly BatchCall[],
  paidByRelay: bigint
): Promise<RelayArrivalFees> {
  const { input, typed, reserve } = context;
  const balance = await input.effects.readBalance();
  const shortfall = balance < typed ? typed - balance : 0n;
  const paid = paidByRelay > shortfall ? paidByRelay : shortfall;
  if (paid >= reserve) throw aboveReserve(input.texts);
  const quote = await checkedQuoteOf(context, calls);
  if (paid + quote.fee > reserve) throw aboveReserve(input.texts);
  return { depositId: input.deposit.id, route: input.route, paidUnits: paid, fee: relayQuoteFee(quote) };
}

/**
 * Agglayer: ONE batch. The approval threshold is the typed amount, not the provisional amount: the final amount is
 * between the two, and the screen uses the same threshold at the send.
 */
async function priceAgglayer(
  context: ArrivalContext,
  agglayer: AgglayerRecoveryConfig
): Promise<RelayArrivalFees | null> {
  const { input, address, native, typed, provisional } = context;
  const destination = builtOrNull(() => midenAddrToEvmAddr(input.midenAccountId));
  if (destination === null) return null;
  const approve = !native && (await input.effects.readAllowance(agglayer.contractAddress)) < typed;
  const built = builtOrNull(() =>
    agglayerBridgeCalls(
      {
        bridge: agglayer.contractAddress,
        rollupId: agglayer.rollupId,
        destination,
        token: address,
        amount: provisional,
        native
      },
      approve
    )
  );
  if (built === null) return null;
  const { approveCall, depositCall } = built;
  const calls = approveCall === null ? [depositCall] : [approveCall, depositCall];
  return exactFeesOf(context, calls, 0n);
}

/** True for the error of a relay job that did not execute: the batch reverted, expired, or was never submitted. */
function notExecuted(err: unknown): boolean {
  return err instanceof RelayRevertedError || err instanceof RelayExpiredError || err instanceof RelayNotSubmittedError;
}

/** True for the error of a relay job whose end is not known yet: it can still execute. */
function outcomeOpen(err: unknown): boolean {
  return err instanceof RelayUnknownOutcomeError || err instanceof RelayStillPendingError;
}

/**
 * The fee of the approval relay that an earlier pricing of this deposit stored, when that relay executed. 0 when the
 * record has none, and when the stored relay did not execute: it is then removed from the record. A relay whose end
 * is not known rejects with its relay error, and the record keeps it for the next pricing.
 */
async function storedApprovalFee(context: ArrivalContext): Promise<bigint> {
  const { deposit, effects } = context.input;
  const { approval } = deposit;
  if (approval === undefined) return 0n;
  try {
    await effects.resumeApproval(approval.job);
  } catch (err) {
    if (!notExecuted(err)) throw err;
    await effects.saveApproval(null);
    return 0n;
  }
  return BigInt(approval.feeBaseUnits);
}

/**
 * Relays the approval calls with the fee of `quote`, and stores the relay on the record before its POST. When the
 * relay fails and its end is known, the stored relay is removed: its fee was not paid.
 */
async function relayApproval(context: ArrivalContext, calls: BatchCall[], quote: RelayCheckedQuote): Promise<void> {
  const { effects } = context.input;
  const fee = relayQuoteFee(quote);
  try {
    await effects.relay(calls, fee, job => effects.saveApproval({ feeBaseUnits: fee.amount.toString(), job }));
  } catch (err) {
    if (!outcomeOpen(err)) await effects.saveApproval(null);
    throw err;
  }
}

/**
 * Epoch: the approval of The Compact, when it is necessary, goes as its own relay before the deposit. Its fee must
 * fit in the reserve of one relay. The quote of the deposit is then for the deposit call alone. An approval relay that
 * an earlier pricing stored is followed in the place of a new one.
 */
async function priceEpoch(
  context: ArrivalContext,
  lock: CompactLockConfig,
  knownCompact: string
): Promise<RelayArrivalFees | null> {
  const { input, address, native, typed, reserve, provisional } = context;
  if (lock.compact.toLowerCase() !== knownCompact.toLowerCase()) {
    throw new CompactAddressMismatchError(
      `relay: the Compact address ${lock.compact} of the allocator is not the known Compact address ${knownCompact}`
    );
  }
  const depositCall = builtOrNull(() => compactDepositCalls(lock, address, provisional).at(-1));
  if (depositCall === null || depositCall === undefined) return null;
  if (native) return exactFeesOf(context, [depositCall], 0n);
  const storedFee = await storedApprovalFee(context);
  if (storedFee > 0n) return exactFeesOf(context, [depositCall], storedFee);
  const allowance = await input.effects.readAllowance(lock.compact);
  if (allowance >= typed) return exactFeesOf(context, [depositCall], 0n);
  const approval = erc20ApproveCall(address, { spender: lock.compact, value: typed });
  // Some tokens refuse a change of an allowance that is not 0: set it to 0 first.
  const approvalCalls =
    allowance > 0n ? [erc20ApproveCall(address, { spender: lock.compact, value: 0n }), approval] : [approval];
  const quote = await checkedQuoteOf(context, approvalCalls);
  if (quote.fee * BigInt(relayCountOf(input.route, address)) > reserve) throw aboveReserve(input.texts);
  await relayApproval(context, approvalCalls, quote);
  return exactFeesOf(context, [depositCall], quote.fee);
}

/**
 * The exact relay fees of a pending deposit whose funds are at the deposit address. Null when the deposit keeps the
 * reserve of the review: the token is not known, the reserve is 0 or takes all of the typed amount, the route is
 * Circle, the route config or the lock settings are not known, or the calls cannot be built.
 *
 * It throws `CompactAddressMismatchError` (see the security rule above), `RelayFeeRefusedError` for a fee that does
 * not fit in the reserve or that the relay refuses, and every other error of the effects and the quote as it is.
 */
export async function priceRelayArrival(input: RelayArrivalFeeInput): Promise<RelayArrivalFees | null> {
  const typed = BigInt(input.deposit.amountBaseUnits);
  const reserve = recordedFeeReserveOf(input.deposit);
  const address = lowerAddress(input.token.address);
  if (address === null || reserve === 0n || reserve >= typed) return null;
  const context: ArrivalContext = {
    input,
    address,
    native: address === NATIVE_TOKEN_ADDRESS,
    typed,
    reserve,
    provisional: typed - reserve
  };
  switch (input.route) {
    case 'usdcx':
      // Circle has no exact price here: the deposit keeps the reserve of the review.
      return null;
    case 'agglayer':
      return input.agglayer === undefined ? null : priceAgglayer(context, input.agglayer);
    case 'epoch':
      if (input.epochLock === undefined || input.knownCompact === undefined) return null;
      return priceEpoch(context, input.epochLock, input.knownCompact);
  }
}

/** True when the deposit must get its exact fees before it starts. */
export function arrivalPricingDue(
  gasMode: RelayGasMode,
  deposit: Pick<PendingRelayDeposit, 'id' | 'feeReserveBaseUnits'>,
  pricing: RelayArrivalPricing | null
): boolean {
  if (gasMode !== 'deduct' || recordedFeeReserveOf(deposit) <= 0n) return false;
  return pricing === null || pricing.depositId !== deposit.id;
}

/** The exact fees of `deposit` when `pricing` is the pricing of that deposit and it has fees. Else null. */
export function pricedFeesOf(
  deposit: Pick<PendingRelayDeposit, 'id'> | null,
  pricing: RelayArrivalPricing | null
): RelayArrivalFees | null {
  if (deposit === null || pricing === null || pricing.depositId !== deposit.id) return null;
  return pricing.fees;
}

/** The allowance below which a deposit of `amount` sends an approval: `amount` plus the relay fees taken out of the typed amount. */
export function approvalThresholdOf(amount: bigint, reserve: bigint | null): bigint {
  return amount + (reserve ?? 0n);
}
