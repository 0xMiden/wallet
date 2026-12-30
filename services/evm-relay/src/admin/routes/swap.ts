// POST /admin/api/swap/quote, POST /admin/api/swap and GET /admin/api/swap/status: the rebalance. An operator sells a
// stable token of the relayer for the native coin of the same chain through Uniswap v3, so the relayer can pay gas
// again. The relay fees arrive in stable tokens and the gas leaves in the native coin; this route moves value back.
//
// The safety rules:
// - One direction only: a stable fee token of the chain (price symbol `usd`) to the native coin.
// - The native coin always goes to the relayer. No request field names a recipient, a router, a pool or calldata: the
//   Worker builds every call from the pinned deployment of src/admin/uniswap.ts.
// - The amount is at least the minimum of the chain (`minSwapUsd`) and at most the relayer's balance of the token.
// - The output must be within MAX_PRICE_DEVIATION_BPS of the Worker's own price of the native coin. With no price, the
//   Worker does not swap.
// - Every transaction goes through the Sender of the chain, which owns the relayer nonce.
import {
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  hexToString,
  keccak256,
  parseAbiParameters
} from 'viem';

import { symbolText, tokenAmountText } from '../../audit';
import {
  feeHistoryCall,
  maxFeeOf,
  PRIORITY_FEE,
  RpcUnavailableError,
  type RpcCall,
  type RpcOutcome
} from '../../chain';
import { USD_SYMBOL, type ChainConfig, type PriceSymbol } from '../../config';
import { ApiError, invalidRequest } from '../../errors';
import { MAX_TOKEN_DECIMALS, NATIVE_DECIMALS, type Decimal } from '../../fee';
import { json, readJson } from '../../http';
import { address, amount, hexBytes, safeInteger, shape, type Hex } from '../../parse';
import { PriceUnavailableError } from '../../prices';
import { chainOf } from '../../routes/account';
import { parsed } from '../../routes/relay';
import type { JobNote, RelayJob } from '../../sender';
import { nativeSymbol } from '../chain-info';
import {
  REBALANCE_DEADLINE_SECONDS,
  SWAP_QUOTE_SECONDS,
  minSwapUsd,
  type AdminContext,
  type AdminHandler,
  type RebalanceStep,
  type SwapQuoteResponse,
  type SwapResponse,
  type SwapStatusResponse
} from '../contract';
import { deviationBps, passesPriceCheck, priceFloor, quotedMinAmountOut, referenceOut } from '../swap-price';
import { appendAudit } from './audit';
import {
  callResult,
  decoded,
  estimateCall,
  ethCall,
  gasEstimate,
  nextBaseFee,
  priorityFee,
  quantity,
  rpcUnavailable
} from '../swap-rpc';
import {
  FEE_TIERS,
  approveCalldata,
  decodeQuote,
  quoteCalldata,
  swapCalldata,
  uniswapDeployment,
  type UniswapDeployment
} from '../uniswap';

/** The gas limit of a rebalance transaction is the estimate plus this percentage, as on the relay route. */
const GAS_MARGIN_PERCENT = 20n;
/** The text that starts the preimage of a rebalance job id, so it can never be the digest of a relay batch. */
const JOB_ID_TAG = 'evm-relay rebalance';
const JOB_ID_PARAMETERS = parseAbiParameters('string tag, uint256 chainId, address target, bytes data, uint256 nonce');
/** The symbol that the quote shows for a token whose `symbol()` does not decode. */
const UNKNOWN_SYMBOL = 'TOKEN';

/** The body of both POST routes. `minAmountOut` is null on the quote route. */
interface RebalanceRequest {
  chainId: number;
  token: Hex;
  amountIn: bigint;
  minAmountOut: bigint | null;
}

/** A chain and a token that a rebalance can use. */
interface RebalanceTarget {
  chain: ChainConfig;
  deployment: UniswapDeployment;
  token: Hex;
  /** The price symbol of the native coin, for example `ETHUSDT`. */
  priceSymbol: PriceSymbol;
}

/** The chain state of a rebalance, read in one JSON-RPC batch. */
interface RebalanceState {
  decimals: number;
  symbol: string;
  /** The relayer's balance of the token. */
  balance: bigint;
  /** The relayer's allowance of the token to the router. */
  allowance: bigint;
  relayerNonce: number;
  /** The relayer's native balance, in wei. */
  relayerBalance: bigint;
  baseFee: bigint;
  priorityFee: bigint;
  /** The quoted output of each fee tier, in FEE_TIERS order. Null when the tier has no pool or pays nothing. */
  quotes: (bigint | null)[];
}

/** The pool that pays the most. */
interface Route {
  fee: number;
  amountOut: bigint;
}

/** A quote that passed every check. */
interface CheckedQuote {
  state: RebalanceState;
  route: Route;
  reference: bigint;
}

const swapUnavailable = (message: string): ApiError => new ApiError(400, 'swap_unavailable', message);

function priceUnavailable(): ApiError {
  return new ApiError(
    503,
    'price_unavailable',
    'The price of the native coin is not available now. The Worker does not swap without a price check. Try again later.'
  );
}

function tokenUnreadable(): ApiError {
  // A fixed text only. A configured fee token that does not answer is a config error, not a failure of the operator.
  console.error('evm-relay: a stable fee token does not answer as an ERC-20.');
  return new ApiError(503, 'service_unavailable', 'The token does not answer as an ERC-20. Check the token config.');
}

function parseRequest(body: Record<string, unknown>, withMinimum: boolean): RebalanceRequest {
  const required = withMinimum ? ['chainId', 'token', 'amountIn', 'minAmountOut'] : ['chainId', 'token', 'amountIn'];
  const fields = shape(body, 'body', required);
  const amountIn = amount(fields.amountIn, 'amountIn');
  if (amountIn === 0n) throw invalidRequest('amountIn must be more than 0.');
  let minAmountOut: bigint | null = null;
  if (withMinimum) {
    minAmountOut = amount(fields.minAmountOut, 'minAmountOut');
    if (minAmountOut === 0n) throw invalidRequest('minAmountOut must be more than 0.');
  }
  return {
    chainId: safeInteger(fields.chainId, 'chainId', 1),
    token: address(fields.token, 'token'),
    amountIn,
    minAmountOut
  };
}

/**
 * The chain and the token of a rebalance. The chain must be served, its native coin must not be a USD coin, the Worker
 * must know its Uniswap deployment, and the token must be a stable fee token of the chain.
 */
function rebalanceTarget(context: AdminContext, request: RebalanceRequest): RebalanceTarget {
  const chain = context.config.chains.get(request.chainId);
  if (chain === undefined) throw new ApiError(400, 'unsupported_chain', 'The chain is not supported.');
  const priceSymbol = chain.nativePrice;
  if (priceSymbol === null) throw swapUnavailable('The Worker has no price of the native coin of this chain.');
  if (priceSymbol === USD_SYMBOL) {
    throw swapUnavailable('The native coin of this chain is a USD coin, so the chain has no rebalance.');
  }
  const deployment = uniswapDeployment(chain.chainId);
  if (deployment === null) throw swapUnavailable('The Worker knows no verified Uniswap deployment on this chain.');
  if (chain.feeTokens.get(request.token) !== USD_SYMBOL || request.token === deployment.wrappedNative) {
    throw invalidRequest('The token is not a stable fee token of this chain. A rebalance sells only a stable token.');
  }
  return { chain, deployment, token: request.token, priceSymbol };
}

/** One JSON-RPC batch on the chain. An RPC failure is `502 rpc_unavailable`. */
async function batch(context: AdminContext, chainId: number, calls: RpcCall[]): Promise<RpcOutcome[]> {
  try {
    return await context.rpc(chainId, calls);
  } catch (error) {
    if (error instanceof RpcUnavailableError) throw rpcUnavailable();
    throw error;
  }
}

/** The Worker's USD price of the native coin. No price is `503 price_unavailable`: never a swap without the check. */
async function nativePrice(context: AdminContext, symbol: PriceSymbol): Promise<Decimal> {
  let prices: Map<string, Decimal>;
  try {
    prices = await context.prices.usdPrices([symbol]);
  } catch (error) {
    if (error instanceof PriceUnavailableError) throw priceUnavailable();
    throw error;
  }
  const price = prices.get(symbol);
  if (price === undefined) throw priceUnavailable();
  return price;
}

function decimalsOf(outcome: RpcOutcome | undefined): number {
  const result = callResult(outcome);
  if (result === 'revert') throw tokenUnreadable();
  let decimals: number;
  try {
    decimals = decodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', data: result });
  } catch {
    throw tokenUnreadable();
  }
  if (decimals > MAX_TOKEN_DECIMALS) throw tokenUnreadable();
  return decimals;
}

/** The token symbol for display. A `string` result, else a `bytes32` result, else UNKNOWN_SYMBOL. */
function symbolOf(outcome: RpcOutcome | undefined): string {
  const result = callResult(outcome);
  if (result === 'revert') return UNKNOWN_SYMBOL;
  try {
    return decodeFunctionResult({ abi: erc20Abi, functionName: 'symbol', data: result });
  } catch {
    // Some old tokens return bytes32.
  }
  if (result.length !== 66) return UNKNOWN_SYMBOL;
  const text = hexToString(result, { size: 32 }).replace(/\0+$/, '');
  return /^[\x20-\x7e]{1,32}$/.test(text) ? text : UNKNOWN_SYMBOL;
}

function tokenAmountOf(outcome: RpcOutcome | undefined, functionName: 'balanceOf' | 'allowance'): bigint {
  const result = callResult(outcome);
  if (result === 'revert') throw tokenUnreadable();
  return decoded(() => decodeFunctionResult({ abi: erc20Abi, functionName, data: result }));
}

/** The output of one fee tier, or null when the tier has no pool (the quoter reverts) or the pool pays nothing. */
function quoteOf(outcome: RpcOutcome | undefined): bigint | null {
  const result = callResult(outcome);
  if (result === 'revert') return null;
  const amountOut = decoded(() => decodeQuote(result));
  return amountOut > 0n ? amountOut : null;
}

/**
 * Read the token, the relayer account, the fees and a quote of every fee tier in one JSON-RPC batch, and the native
 * price at the same time.
 */
async function readRebalance(
  context: AdminContext,
  target: RebalanceTarget,
  amountIn: bigint
): Promise<{ state: RebalanceState; price: Decimal }> {
  const { chain, deployment, token } = target;
  const relayer = context.relayer;
  const calls: RpcCall[] = [
    ethCall(token, encodeFunctionData({ abi: erc20Abi, functionName: 'decimals' })),
    ethCall(token, encodeFunctionData({ abi: erc20Abi, functionName: 'symbol' })),
    ethCall(token, encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [relayer] })),
    ethCall(
      token,
      encodeFunctionData({ abi: erc20Abi, functionName: 'allowance', args: [relayer, deployment.router] })
    ),
    { method: 'eth_getTransactionCount', params: [relayer, 'pending'] },
    { method: 'eth_getBalance', params: [relayer, 'latest'] },
    feeHistoryCall(chain.chainId),
    PRIORITY_FEE,
    ...FEE_TIERS.map(fee => ethCall(deployment.quoter, quoteCalldata(deployment, token, amountIn, fee)))
  ];
  const [outcomes, price] = await Promise.all([
    batch(context, chain.chainId, calls),
    nativePrice(context, target.priceSymbol)
  ]);
  const nonce = quantity(outcomes[4]);
  if (nonce > BigInt(Number.MAX_SAFE_INTEGER)) throw rpcUnavailable();
  const state: RebalanceState = {
    decimals: decimalsOf(outcomes[0]),
    symbol: symbolOf(outcomes[1]),
    balance: tokenAmountOf(outcomes[2], 'balanceOf'),
    allowance: tokenAmountOf(outcomes[3], 'allowance'),
    relayerNonce: Number(nonce),
    relayerBalance: quantity(outcomes[5]),
    baseFee: nextBaseFee(outcomes[6]),
    priorityFee: priorityFee(chain.chainId, outcomes[6], outcomes[7]),
    quotes: FEE_TIERS.map((_fee, index) => quoteOf(outcomes[8 + index]))
  };
  return { state, price };
}

/** The fee tier with the highest output. Equal outputs keep the lower fee. Null when no tier has a pool. */
function bestRoute(quotes: readonly (bigint | null)[]): Route | null {
  let best: Route | null = null;
  quotes.forEach((amountOut, index) => {
    const fee = FEE_TIERS[index];
    if (amountOut === null || fee === undefined) return;
    if (best === null || amountOut > best.amountOut) best = { fee, amountOut };
  });
  return best;
}

/**
 * Check the amount, the balance, the route and the price. The checks are the same for a quote and for each
 * transaction of a rebalance, so the Worker never approves a token for a swap that it would refuse.
 */
async function checkedQuote(context: AdminContext, target: RebalanceTarget, amountIn: bigint): Promise<CheckedQuote> {
  const { state, price } = await readRebalance(context, target, amountIn);
  const minimumUsd = minSwapUsd(target.chain.chainId);
  if (amountIn < minimumUsd * 10n ** BigInt(state.decimals)) {
    throw new ApiError(400, 'amount_too_low', `A rebalance here sells at least ${minimumUsd} USD of the token.`);
  }
  if (amountIn > state.balance) {
    throw new ApiError(409, 'insufficient_balance', 'The relayer holds less of the token than this amount.');
  }
  const route = bestRoute(state.quotes);
  if (route === null) {
    throw new ApiError(409, 'no_route', 'No Uniswap v3 pool on this chain sells the token for the native coin.');
  }
  const reference = referenceOut(amountIn, state.decimals, price);
  if (!passesPriceCheck(route.amountOut, reference)) {
    throw new ApiError(
      409,
      'price_check_failed',
      'The pool pays too little for the token at the Worker price of the native coin. Try again later or sell less.'
    );
  }
  return { state, route, reference };
}

/**
 * The next transaction of a rebalance. `reset` sets a non-zero allowance to 0 first, because some tokens (USDT on
 * Ethereum) refuse a change from one non-zero allowance to another.
 */
function nextStep(allowance: bigint, amountIn: bigint): RebalanceStep {
  switch (true) {
    case allowance >= amountIn:
      return 'swap';
    case allowance === 0n:
      return 'approve';
    default:
      return 'reset';
  }
}

function stepsFrom(step: RebalanceStep): RebalanceStep[] {
  switch (step) {
    case 'reset':
      return ['reset', 'approve', 'swap'];
    case 'approve':
      return ['approve', 'swap'];
    case 'swap':
      return ['swap'];
  }
}

function unixSeconds(context: AdminContext): number {
  return Math.floor(context.now() / 1000);
}

function respond<T extends object>(body: T): Response {
  return json(body);
}

export const swapQuote: AdminHandler = async context => {
  const body = await readJson(context.request);
  const request = parsed(() => parseRequest(body, false));
  const target = rebalanceTarget(context, request);
  const { state, route, reference } = await checkedQuote(context, target, request.amountIn);
  const minAmountOut = quotedMinAmountOut(route.amountOut, reference);
  const step = nextStep(state.allowance, request.amountIn);
  const now = unixSeconds(context);

  // The swap can be estimated only when the allowance covers it: else it reverts on the transfer of the token.
  let gas: SwapQuoteResponse['gas'] = null;
  if (step === 'swap') {
    const data = swapCalldata(target.deployment, {
      token: target.token,
      fee: route.fee,
      amountIn: request.amountIn,
      minAmountOut,
      relayer: context.relayer,
      deadline: BigInt(now + REBALANCE_DEADLINE_SECONDS)
    });
    const [outcome] = await batch(context, target.chain.chainId, [
      estimateCall(context.relayer, target.deployment.router, data)
    ]);
    const units = gasEstimate(outcome);
    if (units !== null) {
      gas = { units: units.toString(), feeWei: (units * (state.baseFee + state.priorityFee)).toString() };
    }
  }

  return respond<SwapQuoteResponse>({
    chainId: target.chain.chainId,
    token: target.token,
    tokenSymbol: state.symbol,
    tokenDecimals: state.decimals,
    nativeSymbol: nativeSymbol(target.chain.chainId),
    amountIn: request.amountIn.toString(),
    amountOut: route.amountOut.toString(),
    minAmountOut: minAmountOut.toString(),
    poolFee: route.fee,
    referenceOut: reference.toString(),
    deviationBps: deviationBps(route.amountOut, reference),
    gas,
    steps: stepsFrom(step),
    validUntil: now + SWAP_QUOTE_SECONDS
  });
};

/** The transaction of one step: the contract that it calls, its calldata, and the calldata that names it in the id. */
interface StepTransaction {
  target: Hex;
  data: Hex;
  /**
   * The calldata without its deadline. The swap multicall holds a deadline of now plus REBALANCE_DEADLINE_SECONDS, so
   * two clicks a second apart give two calldatas. The id uses the calldata with the deadline 0, so the same click
   * again gives the same id.
   */
  idData: Hex;
}

function stepTransaction(
  context: AdminContext,
  target: RebalanceTarget,
  step: RebalanceStep,
  swap: { fee: number; amountIn: bigint; minAmountOut: bigint; deadline: number }
): StepTransaction {
  const { deployment, token } = target;
  switch (step) {
    case 'reset': {
      const data = approveCalldata(deployment.router, 0n);
      return { target: token, data, idData: data };
    }
    case 'approve': {
      // The exact amount, never an unlimited allowance: the swap uses all of it.
      const data = approveCalldata(deployment.router, swap.amountIn);
      return { target: token, data, idData: data };
    }
    case 'swap': {
      const call = {
        token,
        fee: swap.fee,
        amountIn: swap.amountIn,
        minAmountOut: swap.minAmountOut,
        relayer: context.relayer
      };
      return {
        target: deployment.router,
        data: swapCalldata(deployment, { ...call, deadline: BigInt(swap.deadline) }),
        idData: swapCalldata(deployment, { ...call, deadline: 0n })
      };
    }
  }
}

/**
 * The id of a rebalance transaction: keccak256 over a fixed tag, the chain id, the target, the calldata without its
 * deadline and the relayer's pending nonce that the route read. The same click again reads the same nonce until the
 * node sees the first transaction, so it gets the same id and the Sender answers the stored job. A later rebalance
 * reads a higher nonce, so it gets a new id.
 */
function jobId(chainId: number, transaction: StepTransaction, nonce: number): Hex {
  return keccak256(
    encodeAbiParameters(JOB_ID_PARAMETERS, [
      JOB_ID_TAG,
      BigInt(chainId),
      transaction.target,
      transaction.idData,
      BigInt(nonce)
    ])
  );
}

function swapAnswer(chainId: number, step: RebalanceStep, job: RelayJob, logged = true): Response {
  return respond<SwapResponse>({ chainId, step, job: { id: job.id, state: job.state, txHash: job.txHash }, logged });
}

/**
 * Write the `rebalance_started` entry: once per rebalance, when the Sender accepts its `swap` transaction (the
 * transaction that sells the token; a `reset` or an `approve` only changes an allowance). The text holds the amount,
 * the token symbol and the native symbol only.
 */
function logRebalance(
  context: AdminContext,
  target: RebalanceTarget,
  state: RebalanceState,
  amountIn: bigint,
  min: bigint
) {
  const native = nativeSymbol(target.chain.chainId);
  return appendAudit(context, {
    chainId: target.chain.chainId,
    action: 'rebalance_started',
    before: null,
    after: `${tokenAmountText(amountIn, state.decimals)} ${symbolText(state.symbol)} to ${native}`,
    details: [`Minimum output ${tokenAmountText(min, NATIVE_DECIMALS)} ${native}`]
  });
}

export const swap: AdminHandler = async context => {
  const body = await readJson(context.request);
  const request = parsed(() => parseRequest(body, true));
  const minAmountOut = request.minAmountOut;
  if (minAmountOut === null) throw invalidRequest('minAmountOut is missing.');
  const target = rebalanceTarget(context, request);
  const { chainId } = target.chain;
  const { state, route, reference } = await checkedQuote(context, target, request.amountIn);
  if (minAmountOut < priceFloor(reference)) {
    throw new ApiError(
      409,
      'price_check_failed',
      'minAmountOut is below the lowest output that the Worker accepts at its price of the native coin. Read a new quote.'
    );
  }
  if (route.amountOut < minAmountOut) {
    throw new ApiError(409, 'quote_changed', 'The pool now pays less than minAmountOut. Read a new quote.');
  }

  const step = nextStep(state.allowance, request.amountIn);
  const deadline = unixSeconds(context) + REBALANCE_DEADLINE_SECONDS;
  const transaction = stepTransaction(context, target, step, {
    fee: route.fee,
    amountIn: request.amountIn,
    minAmountOut,
    deadline
  });
  const id = jobId(chainId, transaction, state.relayerNonce);
  const sender = context.senders(chainId);
  const known = await sender.get(id);
  if (known !== null) return swapAnswer(chainId, step, known);

  const [outcome] = await batch(context, chainId, [
    estimateCall(context.relayer, transaction.target, transaction.data)
  ]);
  const estimate = gasEstimate(outcome);
  if (estimate === null) {
    throw new ApiError(409, 'simulation_failed', `The ${step} transaction fails in simulation. Read a new quote.`);
  }
  const gas = estimate + (estimate * GAS_MARGIN_PERCENT) / 100n;
  const maxFeePerGas = maxFeeOf(state);
  if (state.relayerBalance < gas * maxFeePerGas) {
    // A fixed text and the chain id only.
    console.error(`evm-relay: the relayer account cannot pay the gas of a rebalance on chain ${chainId}.`);
    throw new ApiError(503, 'relayer_unfunded', 'The relayer cannot pay the gas of this transaction now.');
  }

  const note: JobNote = {
    kind: step === 'swap' ? 'swap' : 'approve',
    operator: context.operator.email,
    detail: {
      token: target.token,
      amountIn: request.amountIn.toString(),
      minAmountOut: step === 'swap' ? minAmountOut.toString() : null
    }
  };
  const outcomeOfSubmit = await sender.submit({
    id,
    chainId,
    evmAddress: transaction.target,
    data: transaction.data,
    gas,
    maxFeePerGas,
    maxPriorityFeePerGas: state.priorityFee,
    authorization: null,
    deadline,
    chainNonce: state.relayerNonce,
    sponsoredRecovery: false,
    note
  });
  switch (outcomeOfSubmit.status) {
    case 'job': {
      // The Sender holds the transaction, and the settings instance holds the log: the entry comes after the submit.
      const logged =
        step === 'swap' ? await logRebalance(context, target, state, request.amountIn, minAmountOut) : true;
      return swapAnswer(chainId, step, outcomeOfSubmit.job, logged);
    }
    case 'busy':
      throw new ApiError(
        409,
        'busy',
        'Another transaction of the relayer on this contract is pending. Wait until it is mined.',
        { id: outcomeOfSubmit.id }
      );
    case 'recovery_limited':
      // The Sender counts recoveries only, and an operator transaction is never one.
      throw new Error('The Sender refused an operator transaction with a recovery limit.');
  }
};

export const swapStatus: AdminHandler = async context => {
  const chain = chainOf(context.config, context.url.searchParams.get('chainId'));
  const id = parsed(() => hexBytes(context.url.searchParams.get('id'), 'id', 32));
  const job = await context.senders(chain.chainId).get(id);
  if (job === null) throw new ApiError(404, 'not_found', 'The Sender of this chain has no transaction with this id.');
  return respond<SwapStatusResponse>({
    chainId: chain.chainId,
    job: { id: job.id, state: job.state, txHash: job.txHash }
  });
};
