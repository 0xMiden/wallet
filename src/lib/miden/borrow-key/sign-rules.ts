import { getTokenId } from '@epoch-protocol/epoch-intents-sdk/dist/helpers/chains.js';
import {
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  parseAbi,
  parseEther,
  toFunctionSelector,
  zeroAddress,
  type Abi,
  type Address,
  type Hex
} from 'viem';

import { AAVE_POOL_ABI, AAVE_VARIABLE_RATE, SWAP_ROUTER_ABI } from 'lib/borrow/abi';
import { SALE_POOL_FEE } from 'lib/borrow/batches';
import { BORROW_EXIT_MAX_FEE_MICRO_USD } from 'lib/borrow/math';
import { isRelayNonce, readFeeCall, type BatchCall, type RelayFee } from 'lib/evm-relay/batch';
import { planCaliburSignature, type CaliburSignPlan, type CaliburSignRefusal } from 'lib/evm-relay/calibur-sign-rules';
import { configuredFeeRecipient } from 'lib/evm-relay/guards';
import { MAX_RELAY_CALL_DATA_BYTES, MAX_RELAY_CALLS, MAX_RELAY_DEADLINE_SECONDS } from 'lib/miden/relay-key/sign-rules';
import { RELAY_L1_CHAIN_IDS, type BorrowMarketConfig, type RelayChainConfig } from 'lib/remote-config/schema';
import type { BorrowEpochClaim } from 'lib/shared/types';
import { isRecord } from 'lib/update/guards';
import type { UsdcxExecutorSource } from 'lib/usdcx/constant';
import { addressToBytes32, encodeExecutorHookData } from 'lib/usdcx/executor';
import { TOKEN_MESSENGER_WITH_FEES_ABI } from 'lib/usdcx/protocol';
import { midenAccountRefToXReserveRecipient } from 'lib/usdcx/recipient';

import { BORROW_EPOCH_TYPEHASH, borrowEpochClaimHash, midenAccountHexOf, type BorrowEpochTerms } from './epoch-claim';

/**
 * The rules of a loan key. It signs the EIP-7702 authorization to the pinned Calibur contract, and a relay batch in
 * which each call is allowed below. At the end of a batch, money is in one of four places: the loan address, the
 * loan's own position in the pool, the loan's own lock in The Compact, or on its way to the Miden account that owns
 * the loan. Only the relay fee goes to another party, and it has a limit.
 *
 * ETH comes out of the pool through the swap router, because the exact amount of a full withdrawal is not known before
 * the batch runs. Anybody can take WETH that stays at the router, so the rules allow it only as a closed sequence
 * (`checkRouterSequences`). Calibur runs the batch as one transaction that reverts as a whole: `batchDigest` always
 * signs `revertOnFailure`, and a request has no field for it.
 *
 * The request comes from a less trusted realm, so each field is read as untrusted JSON. All the addresses come from
 * `BorrowSignContext`, which the backend builds from its own config and from the account. This module has no I/O.
 *
 * Known limit: the vault cannot check a price. Each swap, unwrap and Epoch trip needs a minimum above 0, but a minimum
 * that is too low passes. A bad request can thus lose value to a trader or to an Epoch solver. The engine and the
 * review screen own the minimum.
 */

/** The stable reason of a refused request. */
export type BorrowSignRefusal =
  | CaliburSignRefusal
  /** The document lists no market on the chain. */
  | 'market'
  /** The contract is not one that a loan uses. */
  | 'target'
  /** The contract is known, but the function or its encoding is not allowed. */
  | 'function'
  /** The call has a value and must have none, or the other way round. */
  | 'value'
  | 'spender'
  | 'asset'
  /** The money goes to another address, or the debt is put on one. */
  | 'recipient'
  | 'amount'
  /** A fixed argument has another value: the rate mode, the referral code, the price limit or the pool fee. */
  | 'terms'
  /** WETH can stay at the router, or a call uses the router with no WETH of this batch in it. */
  | 'router-sequence'
  /** The Circle burn does not go to the configured executor. */
  | 'burn'
  /** The Epoch deposit is not the intent that pays this account, or its claim is missing. */
  | 'claim'
  /** The id is not the lock of native ETH for the configured allocator. */
  | 'lock'
  /** A recovery call is the only call of its batch. */
  | 'recovery-batch'
  /** The Epoch service did not give its settings. The user can try again later. */
  | 'epoch-unavailable'
  /** A batch must do something besides the payment of a fee. */
  | 'fee-only'
  | 'fee-token'
  | 'fee-recipient'
  | 'fee-cap';

export class BorrowSignRuleError extends Error {
  constructor(readonly reason: BorrowSignRefusal) {
    super(`Borrow signature refused: ${reason}`);
    this.name = 'BorrowSignRuleError';
  }
}

/** Epoch on the chain of the request. */
export interface BorrowEpochContext {
  /** The Compact, which holds the deposits. */
  compact: Address;
  /** Null when the allocator did not answer now, so no deposit can be checked. */
  terms: BorrowEpochTerms | null;
  /** Each lock setting that the backend read from the allocator, now or earlier. Empty when it never read one. */
  lockTags: readonly Hex[];
}

/** What the backend knows. No field comes from the request. */
export interface BorrowSignContext {
  /** The address of the loan key that the vault derived. */
  loanAddress: Address;
  /** The stored public key of the Miden account that owns the loan. */
  accountPublicKey: string;
  chain: RelayChainConfig;
  /** The markets that the document lists on the chain, also while new loans are off. */
  markets: readonly BorrowMarketConfig[];
  /** Circle's route from the chain to Miden. Null when the chain has no executor route. */
  circle: UsdcxExecutorSource | null;
  /** Null when the batch has no call to The Compact. */
  epoch: BorrowEpochContext | null;
  /** Unix time in seconds. */
  nowSeconds: number;
}

// `withdraw` is not here: no batch of a loan uses it.
const WRAPPED_NATIVE_ABI = parseAbi([
  'function deposit() payable',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)'
]);

// `register` is not here: it is a claim with no deposit, and a loan has no use for it.
const COMPACT_ABI = parseAbi([
  'function depositNativeAndRegister(bytes12 lockTag, bytes32 claimHash, bytes32 typehash) payable returns (uint256 id)',
  'function enableForcedWithdrawal(uint256 id) returns (uint256 withdrawableAt)',
  'function disableForcedWithdrawal(uint256 id) returns (bool)',
  'function forcedWithdrawal(uint256 id, address recipient, uint256 amount) returns (bool)'
]);

const BORROW_SELECTOR = toFunctionSelector(
  'function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf)'
);

/**
 * The highest relay fee in the native coin. It is a fixed amount near `BORROW_EXIT_MAX_FEE_MICRO_USD` and needs no
 * price, so a failed price feed cannot stop a repayment.
 */
export const BORROW_EXIT_MAX_FEE_WEI: Readonly<Record<'l1' | 'l2', bigint>> = {
  l1: parseEther('0.03'),
  l2: parseEther('0.0006')
};

// A decimal with no sign and no leading zero, as `planCaliburSignature` reads one.
const DECIMAL_UINT = /^(0|[1-9][0-9]{0,77})$/;
const UINT256_LIMIT = 1n << 256n;

/** What an allowed call does to the rest of its batch. */
type CallEffect =
  | { kind: 'none' }
  /** WETH of the loan goes to the router. */
  | { kind: 'fill-router'; router: Address; by: 'withdraw' | 'transfer' }
  /** The call takes all the WETH out of the router, for the loan address. */
  | { kind: 'empty-router'; router: Address; by: 'swap' | 'unwrap' }
  /** A call that frees a lock of The Compact. The relay pays for it. */
  | { kind: 'recovery' };

const NO_EFFECT: CallEffect = { kind: 'none' };

function refuse(reason: BorrowSignRefusal): never {
  throw new BorrowSignRuleError(reason);
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Runs a decoder. Calldata that does not decode is not a function of the list. */
function readCall<T>(decode: () => T): T {
  try {
    return decode();
  } catch {
    return refuse('function');
  }
}

/** Only the one encoding that viem gives is signed, so no byte of the calldata stays unchecked. */
function assertCanonical(
  call: BatchCall,
  abi: Abi,
  { functionName, args }: { functionName: string; args?: readonly unknown[] }
): void {
  if (encodeFunctionData({ abi, functionName, args }) !== call.data) refuse('function');
}

function assertNoValue(call: BatchCall): void {
  if (call.value !== 0n) refuse('value');
}

function checkWrappedNativeCall(call: BatchCall, markets: readonly BorrowMarketConfig[]): CallEffect {
  const decoded = readCall(() => decodeFunctionData({ abi: WRAPPED_NATIVE_ABI, data: call.data }));
  assertCanonical(call, WRAPPED_NATIVE_ABI, decoded);
  switch (decoded.functionName) {
    case 'deposit':
      if (call.value === 0n) refuse('value');
      return NO_EFFECT;
    case 'approve': {
      assertNoValue(call);
      const [spender] = decoded.args;
      if (!markets.some(market => same(market.pool, spender))) refuse('spender');
      return NO_EFFECT;
    }
    case 'transfer': {
      assertNoValue(call);
      const [to] = decoded.args;
      if (!markets.some(market => same(market.swapRouter, to))) refuse('recipient');
      return { kind: 'fill-router', router: to, by: 'transfer' };
    }
  }
}

function checkLoanTokenCall(
  call: BatchCall,
  markets: readonly BorrowMarketConfig[],
  circle: UsdcxExecutorSource | null
): CallEffect {
  assertNoValue(call);
  const decoded = readCall(() => decodeFunctionData({ abi: erc20Abi, data: call.data }));
  // A `transfer` is refused here. The relay fee is the only transfer, and `checkFee` reads it.
  if (decoded.functionName !== 'approve') return refuse('function');
  assertCanonical(call, erc20Abi, decoded);
  const [spender] = decoded.args;
  const isCircle = circle !== null && same(circle.tokenMessengerWithFees, spender);
  if (!isCircle && !markets.some(market => same(market.pool, spender))) refuse('spender');
  return NO_EFFECT;
}

function checkPoolCall(call: BatchCall, markets: readonly BorrowMarketConfig[], loanAddress: Address): CallEffect {
  assertNoValue(call);
  const decoded = readCall(() => decodeFunctionData({ abi: AAVE_POOL_ABI, data: call.data }));
  assertCanonical(call, AAVE_POOL_ABI, decoded);
  const ofCollateral = (asset: Address) => markets.filter(market => same(market.collateral.contractAddress, asset));
  const ofLoanToken = (asset: Address) => markets.filter(market => same(market.loan.contractAddress, asset));
  switch (decoded.functionName) {
    case 'supply': {
      const [asset, , onBehalfOf, referralCode] = decoded.args;
      if (ofCollateral(asset).length === 0) refuse('asset');
      if (!same(onBehalfOf, loanAddress)) refuse('recipient');
      if (referralCode !== 0) refuse('terms');
      return NO_EFFECT;
    }
    case 'borrow': {
      const [asset, , rateMode, referralCode, onBehalfOf] = decoded.args;
      if (ofLoanToken(asset).length === 0) refuse('asset');
      if (!same(onBehalfOf, loanAddress)) refuse('recipient');
      if (rateMode !== AAVE_VARIABLE_RATE || referralCode !== 0) refuse('terms');
      return NO_EFFECT;
    }
    case 'repay': {
      const [asset, , rateMode, onBehalfOf] = decoded.args;
      if (ofLoanToken(asset).length === 0) refuse('asset');
      if (!same(onBehalfOf, loanAddress)) refuse('recipient');
      if (rateMode !== AAVE_VARIABLE_RATE) refuse('terms');
      return NO_EFFECT;
    }
    case 'withdraw': {
      const [asset, , to] = decoded.args;
      const withCollateral = ofCollateral(asset);
      if (withCollateral.length === 0) refuse('asset');
      if (same(to, loanAddress)) return NO_EFFECT;
      if (!withCollateral.some(market => same(market.swapRouter, to))) refuse('recipient');
      return { kind: 'fill-router', router: to, by: 'withdraw' };
    }
    default:
      return refuse('function');
  }
}

/** The router gets only the two calls that empty it. `checkRouterSequences` checks that it holds WETH of this batch. */
function checkRouterCall(call: BatchCall, markets: readonly BorrowMarketConfig[], loanAddress: Address): CallEffect {
  assertNoValue(call);
  const decoded = readCall(() => decodeFunctionData({ abi: SWAP_ROUTER_ABI, data: call.data }));
  assertCanonical(call, SWAP_ROUTER_ABI, decoded);
  switch (decoded.functionName) {
    case 'exactInputSingle': {
      const [swap] = decoded.args;
      const sellsCollateral = markets.some(
        market =>
          same(market.collateral.contractAddress, swap.tokenIn) && same(market.loan.contractAddress, swap.tokenOut)
      );
      if (!sellsCollateral) refuse('asset');
      if (!same(swap.recipient, loanAddress)) refuse('recipient');
      // A price limit can stop the swap early and leave WETH at the router.
      if (swap.fee !== SALE_POOL_FEE || swap.sqrtPriceLimitX96 !== 0n) refuse('terms');
      // An input of 0 tells the router to sell all the WETH that it holds.
      if (swap.amountIn !== 0n || swap.amountOutMinimum === 0n) refuse('amount');
      return { kind: 'empty-router', router: call.to, by: 'swap' };
    }
    case 'unwrapWETH9': {
      const [minimum, recipient] = decoded.args;
      if (!same(recipient, loanAddress)) refuse('recipient');
      if (minimum === 0n) refuse('amount');
      return { kind: 'empty-router', router: call.to, by: 'unwrap' };
    }
  }
}

function checkCircleBurn(call: BatchCall, circle: UsdcxExecutorSource, ctx: BorrowSignContext): CallEffect {
  assertNoValue(call);
  const decoded = readCall(() => decodeFunctionData({ abi: TOKEN_MESSENGER_WITH_FEES_ABI, data: call.data }));
  assertCanonical(call, TOKEN_MESSENGER_WITH_FEES_ABI, decoded);
  const [amount, domain, mintRecipient, burnToken, destinationCaller, hookData, claim] = decoded.args;
  const { target } = circle;
  const executor = addressToBytes32(target.executor);
  const isLoanToken = ctx.markets.some(market => same(market.loan.contractAddress, burnToken));
  if (!isLoanToken || !same(burnToken, circle.usdc)) refuse('asset');
  if (amount === 0n) refuse('amount');
  if (domain !== target.domain || !same(mintRecipient, executor) || !same(destinationCaller, executor)) refuse('burn');
  if (!same(claim.refundAddress, ctx.loanAddress)) refuse('recipient');
  // The hook data names the Miden account that gets the USDCx, and the address that the executor records.
  const midenRecipient = midenAccountRefToXReserveRecipient(ctx.accountPublicKey);
  if (!same(hookData, encodeExecutorHookData(target, midenRecipient, ctx.loanAddress))) refuse('recipient');
  return NO_EFFECT;
}

/** The claim of the request when each field is a decimal uint256, it is not expired and its minimum is above 0. */
function readEpochClaim(value: unknown, nowSeconds: number): BorrowEpochClaim {
  if (!isRecord(value)) return refuse('claim');
  const uint = (field: unknown): string =>
    typeof field === 'string' && DECIMAL_UINT.test(field) && BigInt(field) < UINT256_LIMIT ? field : refuse('claim');
  const claim = { nonce: uint(value.nonce), expires: uint(value.expires), minTokenOut: uint(value.minTokenOut) };
  if (BigInt(claim.expires) <= BigInt(nowSeconds) || BigInt(claim.minTokenOut) === 0n) refuse('claim');
  return claim;
}

/** Refuses an id that is not the native ETH lock of a setting that the backend itself read from the allocator. */
function assertNativeLock(id: bigint, lockTags: readonly Hex[]): void {
  if (lockTags.length === 0) refuse('epoch-unavailable');
  if (!lockTags.some(lockTag => getTokenId(BigInt(lockTag), BigInt(zeroAddress)) === id)) refuse('lock');
}

function checkCompactCall(
  call: BatchCall,
  { terms, lockTags }: BorrowEpochContext,
  epochClaim: unknown,
  ctx: BorrowSignContext
): CallEffect {
  const decoded = readCall(() => decodeFunctionData({ abi: COMPACT_ABI, data: call.data }));
  assertCanonical(call, COMPACT_ABI, decoded);
  switch (decoded.functionName) {
    case 'depositNativeAndRegister': {
      if (call.value === 0n) refuse('value');
      const claim = readEpochClaim(epochClaim, ctx.nowSeconds);
      if (terms === null) return refuse('epoch-unavailable');
      const [lockTag, claimHash, typehash] = decoded.args;
      const expected = borrowEpochClaimHash({
        terms,
        claim,
        sponsor: ctx.loanAddress,
        amount: call.value,
        midenAccountHex: midenAccountHexOf(ctx.accountPublicKey)
      });
      if (!same(lockTag, terms.lockTag) || !same(typehash, BORROW_EPOCH_TYPEHASH) || !same(claimHash, expected)) {
        refuse('claim');
      }
      return NO_EFFECT;
    }
    case 'enableForcedWithdrawal':
    case 'disableForcedWithdrawal': {
      assertNoValue(call);
      const [id] = decoded.args;
      assertNativeLock(id, lockTags);
      return { kind: 'recovery' };
    }
    case 'forcedWithdrawal': {
      assertNoValue(call);
      const [id, recipient, amount] = decoded.args;
      assertNativeLock(id, lockTags);
      if (!same(recipient, ctx.loanAddress)) refuse('recipient');
      if (amount === 0n) refuse('amount');
      return { kind: 'recovery' };
    }
  }
}

type LoanCallTarget = 'wrapped-native' | 'loan-token' | 'pool' | 'router' | 'circle' | 'compact';

function targetOf(to: Address, { markets, circle, epoch }: BorrowSignContext): LoanCallTarget {
  const known: ReadonlyArray<readonly [LoanCallTarget, readonly string[]]> = [
    ['wrapped-native', markets.map(market => market.collateral.contractAddress)],
    ['loan-token', markets.map(market => market.loan.contractAddress)],
    ['pool', markets.map(market => market.pool)],
    ['router', markets.map(market => market.swapRouter)],
    ['circle', circle === null ? [] : [circle.tokenMessengerWithFees]],
    ['compact', epoch === null ? [] : [epoch.compact]]
  ];
  return known.find(([, addresses]) => addresses.some(address => same(address, to)))?.[0] ?? refuse('target');
}

function checkLoanCall(call: BatchCall, epochClaim: unknown, ctx: BorrowSignContext): CallEffect {
  const { markets, circle, epoch, loanAddress } = ctx;
  switch (targetOf(call.to, ctx)) {
    case 'wrapped-native': {
      const ofTarget = markets.filter(market => same(market.collateral.contractAddress, call.to));
      return checkWrappedNativeCall(call, ofTarget);
    }
    case 'loan-token': {
      const ofTarget = markets.filter(market => same(market.loan.contractAddress, call.to));
      return checkLoanTokenCall(call, ofTarget, circle);
    }
    case 'pool': {
      const ofTarget = markets.filter(market => same(market.pool, call.to));
      return checkPoolCall(call, ofTarget, loanAddress);
    }
    case 'router': {
      const ofTarget = markets.filter(market => same(market.swapRouter, call.to));
      return checkRouterCall(call, ofTarget, loanAddress);
    }
    case 'circle':
      return circle === null ? refuse('target') : checkCircleBurn(call, circle, ctx);
    case 'compact':
      return epoch === null ? refuse('target') : checkCompactCall(call, epoch, epochClaim, ctx);
  }
}

/** The ways in which the sequences of one batch can close. Two are only for a sale that ends the loan. */
const ROUTER_SEQUENCES: ReadonlySet<string> = new Set(['', 'swap', 'unwrap', 'swap,unwrap']);

/**
 * WETH is safe at the router only inside one transaction. So each sequence opens with WETH that goes to the router and
 * closes with the call that empties the same router. Between them, only a WETH transfer to that router can come. No
 * batch ends with an open sequence, and no call uses the router outside one.
 */
function checkRouterSequences(effects: readonly CallEffect[]): void {
  let open: Address | null = null;
  const closedBy: string[] = [];
  for (const effect of effects) {
    switch (effect.kind) {
      case 'fill-router':
        if (open !== null && (effect.by !== 'transfer' || !same(open, effect.router))) refuse('router-sequence');
        open = effect.router;
        break;
      case 'empty-router':
        if (open === null || !same(open, effect.router)) refuse('router-sequence');
        open = null;
        closedBy.push(effect.by);
        break;
      default:
        if (open !== null) refuse('router-sequence');
    }
  }
  if (open !== null || !ROUTER_SEQUENCES.has(closedBy.join())) refuse('router-sequence');
}

/**
 * The highest fee of a batch, in base units of the fee token. A batch that borrows keeps the limit of the document,
 * which is in USD. So it pays in USDC only: the vault has no price of the native coin.
 */
function maxFeeUnits(fee: RelayFee, borrows: boolean, { chain, markets }: BorrowSignContext): bigint {
  const tier = RELAY_L1_CHAIN_IDS.has(chain.chainId) ? 'l1' : 'l2';
  if (same(fee.token, zeroAddress)) return borrows ? refuse('fee-token') : BORROW_EXIT_MAX_FEE_WEI[tier];
  if (!markets.some(market => same(market.loan.contractAddress, fee.token))) refuse('fee-token');
  // USDC has 6 decimals, so its base unit is one micro-dollar.
  return borrows ? BigInt(chain.maxFeeMicroUsd) : BORROW_EXIT_MAX_FEE_MICRO_USD[tier];
}

function checkFee(call: BatchCall, fee: RelayFee, borrows: boolean, ctx: BorrowSignContext): void {
  const maxFee = maxFeeUnits(fee, borrows, ctx);
  if (!same(fee.recipient, configuredFeeRecipient(ctx.chain))) refuse('fee-recipient');
  if (fee.amount === 0n || fee.amount > maxFee) refuse('fee-cap');
  if (call.data !== '0x') {
    assertCanonical(call, erc20Abi, { functionName: 'transfer', args: [fee.recipient, fee.amount] });
  }
}

/** The fee that the last call of a batch pays. A WETH transfer to the router has the same shape, but it is no fee. */
function feeOf(call: BatchCall | undefined, { markets }: BorrowSignContext): RelayFee | null {
  const fee = call === undefined ? null : readFeeCall(call);
  const isCollateral = fee !== null && markets.some(market => same(market.collateral.contractAddress, fee.token));
  return isCollateral ? null : fee;
}

/** Checks the whole batch. The fee is allowed only in the last place, so it is read there and nowhere else. */
function checkBatch(calls: readonly BatchCall[], epochClaim: unknown, ctx: BorrowSignContext): void {
  const last = calls.at(-1);
  const fee = feeOf(last, ctx);
  const work = fee === null ? calls : calls.slice(0, -1);
  if (work.length === 0) refuse('fee-only');
  const effects = work.map(call => checkLoanCall(call, epochClaim, ctx));
  if (effects.some(effect => effect.kind === 'recovery') && calls.length !== 1) refuse('recovery-batch');
  checkRouterSequences(effects);
  if (last === undefined || fee === null) return;
  const borrows = work.some(call => call.data.startsWith(BORROW_SELECTOR));
  checkFee(last, fee, borrows, ctx);
}

/**
 * The digest that the loan key signs for `request`. Throws `BorrowSignRuleError` when a rule refuses the request.
 * `epochClaim` is untrusted too: it only helps to build the intent that the deposit call must match.
 */
export function planBorrowSignature(request: unknown, epochClaim: unknown, ctx: BorrowSignContext): CaliburSignPlan {
  if (ctx.markets.length === 0) refuse('market');
  const calls: BatchCall[] = [];
  const plan = planCaliburSignature(
    request,
    { evmAddress: ctx.loanAddress, chain: ctx.chain, nowSeconds: ctx.nowSeconds },
    {
      maxCalls: MAX_RELAY_CALLS,
      maxCallDataBytes: MAX_RELAY_CALL_DATA_BYTES,
      maxDeadlineSeconds: MAX_RELAY_DEADLINE_SECONDS,
      allowBigIntUint256: false,
      isAllowedBatchNonce: isRelayNonce,
      validateCall: call => {
        calls.push(call);
      },
      refuse
    }
  );
  switch (plan.op) {
    case 'authorization':
      return plan;
    case 'batch':
      checkBatch(calls, epochClaim, ctx);
      return plan;
  }
}
