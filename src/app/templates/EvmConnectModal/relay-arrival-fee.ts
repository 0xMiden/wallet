/**
 * The exact relay fee of a pending relay deposit in `deduct` gas mode, when its funds are at the deposit address.
 * The review keeps a reserve for the relay fee (`relay-fee-reserve.ts`), and the reserve is an upper limit. When the
 * route bridges the typed amount less the reserve, the part of the reserve that the real fee does not use stays at the
 * address. This module gets the exact fee, so the route bridges the typed amount less the exact fee, and nothing
 * stays at the address.
 *
 * The relay gives a signed quote for a batch. The quote binds the fee, the gas and the relay nonce of the address. It
 * does not bind the calls, and the fee does not change with the bridged amount. So the module asks for the quote of
 * the provisional calls (the typed amount less the reserve): the relay only simulates them. The module reads and
 * quotes; it never relays a call. The screen then sends the calls of the final amount with the signed fee of that
 * quote.
 *
 * Each route sends ONE batch, and the quote is for the calls of that batch:
 * - Agglayer: the approval of the bridge (an ERC-20 whose allowance is below the typed amount) and `bridgeAsset`.
 * - Epoch: the calls that the Epoch SDK sends as one EIP-5792 batch through the relay provider: the approval of The
 *   Compact (an ERC-20 whose allowance is below the typed amount) and the deposit. When the allowance is not 0, the
 *   quote also has an `approve(0)` first: the SDK sends one for some tokens, and the quote must not be too low.
 * - Circle (`usdcx`): the approval and deposit or burn. A forwarded burn needs a Circle quote for its final amount.
 *
 * The fee of the deposit must fit in the reserve of the review. A fee above it is a `RelayFeeRefusedError`
 * (`above-reserve`): the user then never receives less than the review showed.
 *
 * Security rule: the Compact address of the lock settings comes from a remote service (the allocator), and the Epoch
 * SDK approves that address. The deposit goes on only when that address is the Compact address that the wallet itself
 * knows for the chain (letter case is ignored). Else the module throws `CompactAddressMismatchError` before it reads
 * anything, and the deposit does not start.
 */
import { type Address, formatUnits } from 'viem';

import { midenAddrToEvmAddr } from 'lib/agglayer';
import type { CompactLockConfig } from 'lib/epoch/bridge-in-lock-scan';
import type { BatchCall } from 'lib/evm-relay/batch';
import { lowerAddress } from 'lib/evm-relay/parse';
import type { PendingRelayDeposit } from 'lib/evm-relay/pending-deposit';
import { quoteRelayFee, type RelayCheckedQuote, relayQuoteFee } from 'lib/evm-relay/quote';
import type { RelaySource } from 'lib/evm-relay/source';
import type { RelayGasMode } from 'lib/evm-relay/types';
import type { AgglayerRecoveryConfig } from 'lib/remote-config/schema';
import { CIRCLE_USDC_DECIMALS, type UsdcxSourceChain } from 'lib/usdcx/constant';
import { buildDepositToRemoteArgs } from 'lib/usdcx/deposit';
import { usdcxRemoteRecipientFor } from 'lib/usdcx/deposit-target';
import { buildDepositForBurnWithHookAndFeesArgs, quoteExecutorBurnForBudget } from 'lib/usdcx/executor';

import type { RelayRoute } from './relay-deposit-record';
import {
  agglayerBridgeCalls,
  compactDepositCalls,
  erc20ApproveCall,
  executorDepositCalls,
  xReserveDepositCalls
} from './relay-fee-estimate';
import {
  arrivalFeeUnits,
  recordedFeeReserveOf,
  type RelayArrivalFees,
  RelayFeeRefusedError,
  relayFeeRefusalOf,
  type RelayFeeTexts
} from './relay-fee-reserve';

const NATIVE_TOKEN_ADDRESS = '0x0000000000000000000000000000000000000000';

/** What the pricing reads. The screen gives the real reads; tests give fakes. */
export interface RelayArrivalEffects {
  /** The balance of the source token at the relay address, in base units. */
  readBalance(): Promise<bigint>;
  /** The allowance that the relay address gives to `spender` for the source token. Not called for the native coin. */
  readAllowance(spender: Address): Promise<bigint>;
  /** Tests replace the quote. */
  quote?: typeof quoteRelayFee;
  planExecutorBurn?: typeof quoteExecutorBurnForBudget;
}

export interface RelayArrivalFeeInput {
  deposit: Pick<PendingRelayDeposit, 'id' | 'amountBaseUnits' | 'feeReserveBaseUnits'>;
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
  usdcxSource?: UsdcxSourceChain;
  texts: RelayFeeTexts;
  effects: RelayArrivalEffects;
}

/** The answer of the pricing of one pending deposit: its exact fees, or null when it keeps the reserve of the review. */
export interface RelayArrivalPricing {
  depositId: string;
  fees: RelayArrivalFees | null;
  /** When the pricing answered, in Unix milliseconds of this device (`arrivalPricingStale` reads the age). */
  pricedAt: number;
}

/**
 * The age from which the exact fees of a pricing are priced again before the start. The relay signs a fee quote for
 * 120 s (`QUOTE_VALID_SECONDS` of the relay service), so at this age half of that life is left for the start: the
 * claim, the row, the Epoch intent and the send. Later, the send would ask for a new quote and refuse a fee one unit
 * higher, after the pending record is gone. The age is measured on this device, from the answer of the pricing, and
 * not by the `validUntil` of the quote: a device clock that runs ahead must not make every quote read as out of date.
 */
export const ARRIVAL_PRICING_MAX_AGE_MS = 60_000;
/** The most times that one pending deposit is priced again for its age: a start that is always slow goes on. */
export const ARRIVAL_PRICING_MAX_REPRICES = 2;
/** The time before the pricing is tried again after a read or a transport that failed. */
export const ARRIVAL_PRICING_RETRY_MS = 1_000;
/** The tries of one pricing. After the last one the address step shows the failure. */
export const ARRIVAL_PRICING_MAX_ATTEMPTS = 3;

/** The Compact address of the lock settings is not the Compact address that the wallet knows for the chain. */
export class CompactAddressMismatchError extends Error {
  constructor(message?: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CompactAddressMismatchError';
  }
}

/**
 * True for a pricing error that another try cannot change: the fee does not fit in the reserve of the review or the
 * relay refuses it (`RelayFeeRefusedError`), the allocator names another Compact address
 * (`CompactAddressMismatchError`), or the address holds less than the deposit (`DepositFundsShortError`). Every other
 * error (a read, the transport) is tried again.
 */
export function isFinalPricingError(err: unknown): boolean {
  return (
    err instanceof RelayFeeRefusedError ||
    err instanceof CompactAddressMismatchError ||
    err instanceof DepositFundsShortError
  );
}

/**
 * True when the relay deducts its fee and the record has no reserve: it was reviewed while the relay sponsored the
 * gas. Every fee of its send would be refused against a reserve of 0, after the row exists. The start refuses before
 * the claim, and the user reviews the deposit again.
 */
export function reserveMissingForDeduct(
  gasMode: RelayGasMode,
  deposit: Pick<PendingRelayDeposit, 'feeReserveBaseUnits'>
): boolean {
  return gasMode === 'deduct' && recordedFeeReserveOf(deposit) <= 0n;
}

/**
 * True when the exact fees of `pricing` are `ARRIVAL_PRICING_MAX_AGE_MS` old or more at `nowMs`. A pricing with no
 * fees keeps the reserve of the review and has no signed fee to go out of date.
 */
export function arrivalPricingStale(pricing: RelayArrivalPricing | null, nowMs: number): boolean {
  return pricing !== null && pricing.fees !== null && nowMs - pricing.pricedAt >= ARRIVAL_PRICING_MAX_AGE_MS;
}

/** The values of one pricing that every step reads. */
interface ArrivalContext {
  input: RelayArrivalFeeInput;
  /** The source token in lower case. */
  address: Address;
  native: boolean;
  /** The typed amount in base units. */
  typed: bigint;
  /** The reserve of the review: the relay fee of the deposit must fit in it. */
  reserve: bigint;
  /** The typed amount less the reserve: the amount of the calls of the quote. */
  provisional: bigint;
}

/**
 * The deposit address holds too little for the deposit: what is gone from the typed amount takes all of the reserve.
 * This is not a fee refusal. Funds left the address after the arrival read, for example in the bridge of an earlier
 * deposit, which uses the same address.
 */
export class DepositFundsShortError extends Error {
  /** The balance of the token at the address, in base units. */
  readonly balance: bigint;

  constructor(balance: bigint) {
    super('relay: the deposit address holds less than the deposit');
    this.name = 'DepositFundsShortError';
    this.balance = balance;
  }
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
 * The common end of each route: the balance read, and the quote of the calls of the ONE batch of the deposit. An
 * address that holds less than the typed amount gave a part of it away already (a fee of an earlier try of this
 * deposit): that part counts as paid, so the route bridges only what the address holds less the fee.
 */
async function exactFeesOf(context: ArrivalContext, calls: readonly BatchCall[]): Promise<RelayArrivalFees> {
  const { input, typed, reserve } = context;
  const balance = await input.effects.readBalance();
  const paid = balance < typed ? typed - balance : 0n;
  if (paid >= reserve) throw new DepositFundsShortError(balance);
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
  return exactFeesOf(context, calls);
}

/**
 * The calls of the Epoch batch as the quote takes them. The Epoch SDK builds the real calls: the approval of the
 * deposit amount when the allowance is below it, then the deposit. The deposit amount is below the typed amount, so
 * an allowance of the typed amount or more needs no approval for sure. Below it, the quote has the approval, and an
 * `approve(0)` in front when the allowance is not 0. A quote with one call more than the batch is a little too high,
 * which is the safe side: the relay refuses a batch that needs more gas than its quote.
 */
function epochQuoteCalls(
  calls: readonly BatchCall[],
  address: Address,
  compact: Address,
  allowance: bigint
): BatchCall[] {
  if (allowance === 0n) return [...calls];
  return [erc20ApproveCall(address, { spender: compact, value: 0n }), ...calls];
}

/**
 * Epoch: ONE batch, which the Epoch SDK sends through the relay provider (`wallet_sendCalls`): the approval of The
 * Compact, when it is necessary, and the deposit.
 */
async function priceEpoch(
  context: ArrivalContext,
  lock: CompactLockConfig,
  knownCompact: string
): Promise<RelayArrivalFees | null> {
  const { input, address, native, typed, provisional } = context;
  if (lock.compact.toLowerCase() !== knownCompact.toLowerCase()) {
    throw new CompactAddressMismatchError(
      `relay: the Compact address ${lock.compact} of the allocator is not the known Compact address ${knownCompact}`
    );
  }
  // For an ERC-20 the calls are the approval and the deposit. For the native coin there is the deposit only.
  const calls = builtOrNull(() => compactDepositCalls(lock, address, provisional));
  const depositCall = calls?.at(-1);
  if (calls === null || depositCall === undefined) return null;
  if (native) return exactFeesOf(context, [depositCall]);
  const allowance = await input.effects.readAllowance(lock.compact);
  if (allowance >= typed) return exactFeesOf(context, [depositCall]);
  return exactFeesOf(context, epochQuoteCalls(calls, address, lock.compact, allowance));
}

/** Quote the relay for a provisional burn, then use the exact relay fee to size the final Circle burn. */
async function priceCircle(context: ArrivalContext, source: UsdcxSourceChain): Promise<RelayArrivalFees> {
  const { input, provisional, typed } = context;
  const depositor = input.source.address;
  const recipient = usdcxRemoteRecipientFor(input.midenAccountId);
  switch (source.route) {
    case 'xreserve': {
      const amount = formatUnits(provisional, CIRCLE_USDC_DECIMALS);
      const args = buildDepositToRemoteArgs(amount, recipient, source.chain.id, source);
      const allowance = await input.effects.readAllowance(source.xReserve);
      const approval = allowance < typed ? { spender: source.xReserve, value: provisional } : null;
      return exactFeesOf(context, xReserveDepositCalls(source.usdc, source.xReserve, args, approval));
    }
    case 'cctp-executor': {
      const planBurn = input.effects.planExecutorBurn ?? quoteExecutorBurnForBudget;
      const provisionalBurn = await planBurn(provisional, source, recipient, depositor);
      const args = buildDepositForBurnWithHookAndFeesArgs(
        source,
        provisionalBurn.intent,
        provisionalBurn.quote,
        depositor
      );
      const allowance = await input.effects.readAllowance(source.tokenMessengerWithFees);
      const provisionalSpend = provisionalBurn.intent.value + provisionalBurn.quote.feeTotalAmount;
      const approval = allowance < typed ? { spender: source.tokenMessengerWithFees, value: provisionalSpend } : null;
      const fees = await exactFeesOf(context, executorDepositCalls(source, args, approval));
      const budget = typed - arrivalFeeUnits(fees);
      const circleBurn =
        budget === provisional
          ? provisionalBurn
          : await planBurn(budget, source, recipient, depositor, undefined, provisionalBurn.quote.feeTotalAmount);
      return { ...fees, circleBurn };
    }
  }
}

/**
 * The exact relay fee of a pending deposit whose funds are at the deposit address. Null when the deposit keeps the
 * reserve of the review: the token is not known, the reserve is 0 or takes all of the typed amount, the route config
 * or the lock settings are not known, or the calls cannot be built.
 *
 * It throws `CompactAddressMismatchError` (see the security rule above), `DepositFundsShortError` for an address that
 * holds too little for the deposit, `RelayFeeRefusedError` for a fee that does not fit in the reserve or that the
 * relay refuses, and every other error of the reads and the quote as it is.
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
      return input.usdcxSource === undefined ? null : priceCircle(context, input.usdcxSource);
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
