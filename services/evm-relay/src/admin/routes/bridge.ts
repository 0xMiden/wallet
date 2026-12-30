// POST /admin/api/bridge/quote, POST /admin/api/bridge and GET /admin/api/bridge/status: the gas bridge. An operator
// moves the relayer's ETH on Ethereum (BRIDGE_SOURCE_CHAIN_ID) to the native coin of the relayer on another served chain
// through NEAR Intents 1Click (near.ts), so the relayer can pay gas there. The Worker asks 1Click for a quote whose
// recipient and refund address are the relayer; 1Click gives a deposit address on Ethereum; the relayer sends a plain
// native transfer to that address through the Sender of Ethereum; 1Click delivers the destination coin to the relayer.
//
// This is the one dashboard action that sends funds to an address that the Worker does not control. The safety rules:
// - The source is always ETH on Ethereum. The destination is a served chain whose native coin near.ts pins and that has
//   a price symbol. No request field names an address, an asset or calldata: the relayer is always the recipient and
//   the refund address, and the Worker sends to the deposit address of a quote that it checked itself.
// - One bridge moves at most MAX_BRIDGE_USD at the Worker's price of ETH, and at most the relayer's balance less the gas.
// - The lowest output of the quote must be within MAX_PRICE_DEVIATION_BPS of the output at the Worker's own prices of
//   the two coins. With no price, the Worker does not bridge.
// - The deposit quote must echo the request: the assets, the amount, the relayer as recipient and refund address, and
//   the three types. It must have no deposit memo and a funding deadline at least MIN_FUNDING_SECONDS after now.
// - The transfer goes through the Sender of Ethereum, which owns the relayer nonce, with a deadline of
//   TRANSFER_DEADLINE_SECONDS: the Sender cancels it after that, well before the funding deadline of the quote.
import { encodeAbiParameters, keccak256, numberToHex, parseAbiParameters } from 'viem';

import { tokenAmountText } from '../../audit';
import {
  feeHistoryCall,
  maxFeeOf,
  PRIORITY_FEE,
  RpcUnavailableError,
  type RpcCall,
  type RpcOutcome
} from '../../chain';
import { USD_SYMBOL, type ChainConfig, type PriceSymbol } from '../../config';
import { ApiError, invalidRequest, unsupportedChain } from '../../errors';
import type { Decimal } from '../../fee';
import { json, readJson } from '../../http';
import { address, amount, safeInteger, shape, type Hex } from '../../parse';
import { PriceUnavailableError } from '../../prices';
import { parsed } from '../../routes/relay';
import type { BridgeDetail, JobNote, RelayJob } from '../../sender';
import { chainName } from '../chain-info';
import {
  BRIDGE_DEADLINE_SECONDS,
  BRIDGE_QUOTE_DRIFT_BPS,
  BRIDGE_SLIPPAGE_BPS,
  BRIDGE_SOURCE_CHAIN_ID,
  MAX_BRIDGE_USD,
  SWAP_QUOTE_SECONDS,
  type AdminContext,
  type AdminHandler,
  type BridgeQuoteResponse,
  type BridgeResponse,
  type BridgeState,
  type BridgeStatusResponse
} from '../contract';
import { nearNative, nearQuote, nearStatus, NearError, type NearNative, type NearQuote } from '../near';
import { deviationBps, passesPriceCheck } from '../swap-price';
import { gasEstimate, nextBaseFee, priorityFee, quantity, rpcUnavailable } from '../swap-rpc';
import { appendAudit } from './audit';

/** The gas limit of the transfer is the estimate plus this percentage, as on the relay route. */
const GAS_MARGIN_PERCENT = 20n;
/** The gas of a plain native transfer, for the balance check before the Worker has an estimate. */
const TRANSFER_GAS = 21_000n;
/** The Sender cancels the transfer when it is not mined this many seconds after the submit. */
const TRANSFER_DEADLINE_SECONDS = 600;
/** A deposit quote must let the relayer fund it for at least this many seconds. */
const MIN_FUNDING_SECONDS = 900;
/** The text that starts the preimage of a bridge job id, so it can never be the digest of a relay batch. */
const JOB_ID_TAG = 'evm-relay gas bridge';
const JOB_ID_PARAMETERS = parseAbiParameters(
  'string tag, uint256 fromChainId, uint256 toChainId, uint256 amountIn, uint256 nonce'
);
const ZERO_ADDRESS: Hex = `0x${'0'.repeat(40)}`;

/** The body of both POST routes. `minAmountOut` is null on the quote route. */
interface BridgeBody {
  fromChainId: number;
  toChainId: number;
  amountIn: bigint;
  minAmountOut: bigint | null;
}

/** One side of a bridge: a served chain, its pinned 1Click asset and the price symbol of its native coin. */
interface BridgeSide {
  chain: ChainConfig;
  native: NearNative;
  priceSymbol: PriceSymbol;
}

interface BridgeTarget {
  from: BridgeSide;
  to: BridgeSide;
}

/** The relayer state on the source chain, read in one JSON-RPC batch. */
interface SourceState {
  relayerNonce: number;
  /** The relayer's native balance, in wei. */
  relayerBalance: bigint;
  baseFee: bigint;
  priorityFee: bigint;
}

const bridgeUnavailable = (message: string): ApiError => new ApiError(400, 'bridge_unavailable', message);

function priceUnavailable(): ApiError {
  return new ApiError(
    503,
    'price_unavailable',
    'The price of a native coin is not available now. The Worker does not bridge without a price check. Try again later.'
  );
}

/** A refused or failed deposit quote. A fixed text only. */
function quoteInvalid(): ApiError {
  return new ApiError(
    502,
    'quote_invalid',
    'NEAR Intents gave a quote that the Worker does not accept. Nothing was sent. Read a new quote.'
  );
}

/** The API error of a failed 1Click request. Fixed texts only: never the text of 1Click, a URL or an address. */
function nearFailure(error: NearError): ApiError {
  switch (error.code) {
    case 'no_liquidity':
      return new ApiError(409, 'no_liquidity', 'NEAR Intents has no liquidity for this bridge now. Try again later.');
    case 'amount_too_low':
      return new ApiError(400, 'amount_too_low', 'NEAR Intents refuses an amount this low. Bridge more.');
    case 'pair_unavailable':
      return new ApiError(409, 'no_route', 'NEAR Intents does not quote this pair now. Try again later.');
    case 'invalid_response':
      return quoteInvalid();
    case 'unavailable':
    case 'refused':
    case 'not_found':
      return new ApiError(502, 'near_unavailable', 'NEAR Intents did not give a quote. Try again later.');
  }
}

function parseRequest(body: Record<string, unknown>, withMinimum: boolean): BridgeBody {
  const required = withMinimum
    ? ['fromChainId', 'toChainId', 'amountIn', 'minAmountOut']
    : ['fromChainId', 'toChainId', 'amountIn'];
  const fields = shape(body, 'body', required);
  const amountIn = amount(fields.amountIn, 'amountIn');
  if (amountIn === 0n) throw invalidRequest('amountIn must be more than 0.');
  let minAmountOut: bigint | null = null;
  if (withMinimum) {
    minAmountOut = amount(fields.minAmountOut, 'minAmountOut');
    if (minAmountOut === 0n) throw invalidRequest('minAmountOut must be more than 0.');
  }
  return {
    fromChainId: safeInteger(fields.fromChainId, 'fromChainId', 1),
    toChainId: safeInteger(fields.toChainId, 'toChainId', 1),
    amountIn,
    minAmountOut
  };
}

/**
 * One side of a bridge. A chain that is not served is `unsupported_chain`; a chain with no bridge asset or price is
 * `bridge_unavailable`.
 */
function sideOf(context: AdminContext, chainId: number, role: 'source' | 'destination'): BridgeSide {
  const chain = context.config.chains.get(chainId);
  if (chain === undefined) throw unsupportedChain();
  const native = nearNative(chainId);
  if (native === null) throw bridgeUnavailable(`NEAR Intents does not list the native coin of the ${role} chain.`);
  const priceSymbol = chain.nativePrice;
  if (priceSymbol === null || priceSymbol === USD_SYMBOL) {
    throw bridgeUnavailable(`The Worker has no price of the native coin of the ${role} chain.`);
  }
  return { chain, native, priceSymbol };
}

/**
 * The two chains of a bridge. The source must be Ethereum (BRIDGE_SOURCE_CHAIN_ID), served by the Worker; the
 * destination another served chain. Both need a pinned 1Click asset and a price symbol that is not USD.
 */
function bridgeTarget(context: AdminContext, request: BridgeBody): BridgeTarget {
  if (request.fromChainId !== BRIDGE_SOURCE_CHAIN_ID) throw unsupportedChain();
  if (request.toChainId === request.fromChainId) throw invalidRequest('toChainId must not be fromChainId.');
  return {
    from: sideOf(context, request.fromChainId, 'source'),
    to: sideOf(context, request.toChainId, 'destination')
  };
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

/** The Worker's USD prices of the two coins, in one request. No price is `503`: never a bridge without the check. */
async function bridgePrices(context: AdminContext, target: BridgeTarget): Promise<{ from: Decimal; to: Decimal }> {
  const symbols = [...new Set([target.from.priceSymbol, target.to.priceSymbol])];
  let prices: Map<string, Decimal>;
  try {
    prices = await context.prices.usdPrices(symbols);
  } catch (error) {
    if (error instanceof PriceUnavailableError) throw priceUnavailable();
    throw error;
  }
  const from = prices.get(target.from.priceSymbol);
  const to = prices.get(target.to.priceSymbol);
  if (from === undefined || to === undefined) throw priceUnavailable();
  return { from, to };
}

/** `eth_estimateGas` of a plain native transfer from the relayer. */
function transferEstimate(from: Hex, to: Hex, value: bigint): RpcCall {
  return { method: 'eth_estimateGas', params: [{ from, to, value: numberToHex(value), data: '0x' }] };
}

/** The relayer nonce, its balance and the fees of the source chain, from the first four outcomes of a batch. */
function sourceStateOf(outcomes: readonly RpcOutcome[]): SourceState {
  const nonce = quantity(outcomes[0]);
  if (nonce > BigInt(Number.MAX_SAFE_INTEGER)) throw rpcUnavailable();
  return {
    relayerNonce: Number(nonce),
    relayerBalance: quantity(outcomes[1]),
    baseFee: nextBaseFee(outcomes[2]),
    priorityFee: priorityFee(BRIDGE_SOURCE_CHAIN_ID, outcomes[2], outcomes[3])
  };
}

function sourceCalls(relayer: Hex): RpcCall[] {
  return [
    { method: 'eth_getTransactionCount', params: [relayer, 'pending'] },
    { method: 'eth_getBalance', params: [relayer, 'latest'] },
    feeHistoryCall(BRIDGE_SOURCE_CHAIN_ID),
    PRIORITY_FEE
  ];
}

/**
 * The output that the Worker's own prices give for `amountIn`, in base units of the destination coin, rounded down:
 *
 *   referenceOut = amountIn × fromUnits × 10^(toScale + toDecimals) ÷ (10^(fromScale + fromDecimals) × toUnits)
 *
 * Integers only. Both native coins have 18 decimals today, so the decimals cancel.
 */
export function bridgeReferenceOut(
  amountIn: bigint,
  from: { price: Decimal; decimals: number },
  to: { price: Decimal; decimals: number }
): bigint {
  const numerator = amountIn * from.price.units * 10n ** BigInt(to.price.scale + to.decimals);
  const denominator = 10n ** BigInt(from.price.scale + from.decimals) * to.price.units;
  return numerator / denominator;
}

/** True when `amountIn` of the source coin is worth more than MAX_BRIDGE_USD at its price. */
function aboveLimit(amountIn: bigint, decimals: number, price: Decimal): boolean {
  return amountIn * price.units > MAX_BRIDGE_USD * 10n ** BigInt(decimals + price.scale);
}

/** Refuse an amount above MAX_BRIDGE_USD, and an amount that the relayer cannot send with the gas of the transfer. */
function checkAmount(target: BridgeTarget, state: SourceState, price: Decimal, amountIn: bigint, gas: bigint): void {
  if (aboveLimit(amountIn, target.from.native.decimals, price)) {
    throw new ApiError(400, 'amount_too_high', `A gas bridge moves at most ${MAX_BRIDGE_USD} USD.`);
  }
  if (state.relayerBalance < amountIn + gas * maxFeeOf(state)) {
    throw new ApiError(
      409,
      'insufficient_balance',
      'The relayer holds less of the native coin than this amount and the gas of the transfer.'
    );
  }
}

/** The price check: the lowest output of the quote must be within MAX_PRICE_DEVIATION_BPS of the reference. */
function checkPrice(minAmountOut: bigint, reference: bigint): void {
  if (!passesPriceCheck(minAmountOut, reference)) {
    throw new ApiError(
      409,
      'price_check_failed',
      'NEAR Intents gives too little for this amount at the Worker prices of the two coins. Try again later or bridge more.'
    );
  }
}

/** True when the request that 1Click echoes is the request that the Worker sent. Addresses compare in lower case. */
function echoMatches(quote: NearQuote, context: AdminContext, target: BridgeTarget, amountIn: bigint, dry: boolean) {
  const echoed = quote.request;
  return (
    echoed.dry === dry &&
    echoed.swapType === 'EXACT_INPUT' &&
    echoed.originAsset === target.from.native.assetId &&
    echoed.destinationAsset === target.to.native.assetId &&
    echoed.amount === amountIn &&
    echoed.recipient.toLowerCase() === context.relayer &&
    echoed.refundTo.toLowerCase() === context.relayer &&
    echoed.depositType === 'ORIGIN_CHAIN' &&
    echoed.refundType === 'ORIGIN_CHAIN' &&
    echoed.recipientType === 'DESTINATION_CHAIN' &&
    quote.amountIn === amountIn
  );
}

/** Ask 1Click for a quote with the relayer as recipient and refund address. */
async function quoteOf(context: AdminContext, target: BridgeTarget, amountIn: bigint, dry: boolean) {
  let quote: NearQuote;
  try {
    quote = await nearQuote(context.nearFetch, {
      dry,
      originAsset: target.from.native.assetId,
      destinationAsset: target.to.native.assetId,
      amount: amountIn,
      recipient: context.relayer,
      refundTo: context.relayer,
      slippageBps: BRIDGE_SLIPPAGE_BPS,
      deadlineMs: context.now() + BRIDGE_DEADLINE_SECONDS * 1000
    });
  } catch (error) {
    if (error instanceof NearError) {
      // A fixed text and the code only.
      console.warn(`evm-relay: a NEAR Intents quote failed: ${error.code}.`);
      throw nearFailure(error);
    }
    throw error;
  }
  if (!echoMatches(quote, context, target, amountIn, dry)) throw quoteInvalid();
  return quote;
}

/** The reference output at the Worker's prices. */
function referenceOf(target: BridgeTarget, prices: { from: Decimal; to: Decimal }, amountIn: bigint): bigint {
  return bridgeReferenceOut(
    amountIn,
    { price: prices.from, decimals: target.from.native.decimals },
    { price: prices.to, decimals: target.to.native.decimals }
  );
}

function unixSeconds(context: AdminContext): number {
  return Math.floor(context.now() / 1000);
}

function respond<T extends object>(body: T): Response {
  return json(body);
}

export const bridgeQuote: AdminHandler = async context => {
  const body = await readJson(context.request);
  const request = parsed(() => parseRequest(body, false));
  const target = bridgeTarget(context, request);
  const { relayer } = context;
  const chainId = target.from.chain.chainId;
  const [outcomes, prices] = await Promise.all([
    // The estimate is a transfer of the amount from the relayer to itself: the deposit address is not known yet.
    batch(context, chainId, [...sourceCalls(relayer), transferEstimate(relayer, relayer, request.amountIn)]),
    bridgePrices(context, target)
  ]);
  const state = sourceStateOf(outcomes);
  // An estimate that fails (also for a balance that is too low) gives no gas, not an error.
  const units = estimateOrNull(outcomes[4]);
  checkAmount(target, state, prices.from, request.amountIn, units ?? TRANSFER_GAS);
  const quote = await quoteOf(context, target, request.amountIn, true);
  const reference = referenceOf(target, prices, request.amountIn);
  checkPrice(quote.minAmountOut, reference);
  return respond<BridgeQuoteResponse>({
    fromChainId: chainId,
    toChainId: target.to.chain.chainId,
    fromSymbol: target.from.native.symbol,
    toSymbol: target.to.native.symbol,
    amountIn: request.amountIn.toString(),
    amountOut: quote.amountOut.toString(),
    minAmountOut: quote.minAmountOut.toString(),
    referenceOut: reference.toString(),
    deviationBps: deviationBps(quote.amountOut, reference),
    timeEstimateSeconds: quote.timeEstimateSeconds,
    gas:
      units === null
        ? null
        : { units: units.toString(), feeWei: (units * (state.baseFee + state.priorityFee)).toString() },
    validUntil: unixSeconds(context) + SWAP_QUOTE_SECONDS
  });
};

/** A gas estimate, or null for any failure of the call. */
function estimateOrNull(outcome: RpcOutcome | undefined): bigint | null {
  if (outcome === undefined || 'error' in outcome) return null;
  try {
    return gasEstimate(outcome);
  } catch {
    return null;
  }
}

/**
 * The id of a bridge transfer: keccak256 over a fixed tag, the two chain ids, the amount and the relayer's pending
 * nonce that the route read. The same click again reads the same nonce until the node sees the first transfer, so it
 * gets the same id, and the route refuses it before it asks 1Click for a deposit address.
 */
function jobId(request: BridgeBody, nonce: number): Hex {
  return keccak256(
    encodeAbiParameters(JOB_ID_PARAMETERS, [
      JOB_ID_TAG,
      BigInt(request.fromChainId),
      BigInt(request.toChainId),
      request.amountIn,
      BigInt(nonce)
    ])
  );
}

function inProgress(id: Hex): ApiError {
  return new ApiError(
    409,
    'bridge_in_progress',
    'A gas bridge of this amount to this chain is pending. Wait until it is mined.',
    { id }
  );
}

/**
 * Refuse a second bridge while one is pending: a stored job with the id, or a pending bridge row of the Sender with the
 * same destination and amount (the node can see the first transfer before it is mined, and then the id changes).
 */
async function checkNotPending(context: AdminContext, request: BridgeBody, id: Hex): Promise<void> {
  const sender = context.senders(request.fromChainId);
  const known = await sender.get(id);
  if (known !== null) throw inProgress(id);
  const { pending } = await sender.history({ limit: 1, before: null });
  const same = pending.find(
    row =>
      row.kind === 'bridge' &&
      row.detail !== null &&
      'toChainId' in row.detail &&
      row.detail.toChainId === request.toChainId &&
      row.detail.amountIn === request.amountIn.toString()
  );
  if (same !== undefined) throw inProgress(same.id);
}

/** Check the deposit quote: a deposit address that is not zero and not the relayer, no memo, a funding deadline. */
function depositAddressOf(context: AdminContext, quote: NearQuote): Hex {
  const deposit = quote.depositAddress;
  const deadline = quote.deadlineMs;
  if (deposit === null || deadline === null) throw quoteInvalid();
  const refused =
    deposit === ZERO_ADDRESS ||
    deposit === context.relayer ||
    quote.hasDepositMemo ||
    deadline < context.now() + MIN_FUNDING_SECONDS * 1000;
  if (refused) throw quoteInvalid();
  // near.ts checked the 20 bytes of hex and gives the address in lower case.
  return deposit;
}

/**
 * Write the `gas_bridge_started` entry, when the Sender accepts the transfer. The text holds the amount, the symbols,
 * the chain names, the minimum output and the deposit address only.
 */
function logBridge(context: AdminContext, target: BridgeTarget, detail: BridgeDetail, amountIn: bigint) {
  const { from, to } = target;
  return appendAudit(context, {
    chainId: from.chain.chainId,
    action: 'gas_bridge_started',
    before: null,
    after:
      `${tokenAmountText(amountIn, from.native.decimals)} ${from.native.symbol} on ${chainName(from.chain.chainId)} ` +
      `to ${to.native.symbol} on ${chainName(to.chain.chainId)}`,
    details: [
      `Minimum output ${tokenAmountText(BigInt(detail.minAmountOut), to.native.decimals)} ${to.native.symbol}`,
      `Deposit address ${detail.depositAddress}`
    ]
  });
}

function bridgeAnswer(body: Omit<BridgeResponse, 'job'>, job: RelayJob): Response {
  return respond<BridgeResponse>({ ...body, job: { id: job.id, state: job.state, txHash: job.txHash } });
}

export const bridge: AdminHandler = async context => {
  const body = await readJson(context.request);
  const request = parsed(() => parseRequest(body, true));
  const requestedMinimum = request.minAmountOut;
  if (requestedMinimum === null) throw invalidRequest('minAmountOut is missing.');
  const target = bridgeTarget(context, request);
  const chainId = target.from.chain.chainId;
  const [outcomes, prices] = await Promise.all([
    batch(context, chainId, sourceCalls(context.relayer)),
    bridgePrices(context, target)
  ]);
  const state = sourceStateOf(outcomes);
  checkAmount(target, state, prices.from, request.amountIn, TRANSFER_GAS);
  const id = jobId(request, state.relayerNonce);
  await checkNotPending(context, request, id);

  // From here 1Click gives a deposit address. Nothing is sent until every check below passes.
  const quote = await quoteOf(context, target, request.amountIn, false);
  const depositAddress = depositAddressOf(context, quote);
  // The deposit quote is a new quote: it can give a little less than the quote that the operator saw.
  if (quote.minAmountOut * 10_000n < requestedMinimum * (10_000n - BRIDGE_QUOTE_DRIFT_BPS)) {
    throw new ApiError(409, 'quote_changed', 'NEAR Intents now gives less than minAmountOut. Read a new quote.');
  }
  checkPrice(quote.minAmountOut, referenceOf(target, prices, request.amountIn));

  const [estimateOutcome] = await batch(context, chainId, [
    transferEstimate(context.relayer, depositAddress, request.amountIn)
  ]);
  const estimate = gasEstimate(estimateOutcome);
  if (estimate === null) {
    throw new ApiError(409, 'simulation_failed', 'The transfer to the deposit address fails in simulation.');
  }
  const gas = estimate + (estimate * GAS_MARGIN_PERCENT) / 100n;
  checkAmount(target, state, prices.from, request.amountIn, gas);

  const detail: BridgeDetail = {
    toChainId: target.to.chain.chainId,
    amountIn: request.amountIn.toString(),
    minAmountOut: quote.minAmountOut.toString(),
    depositAddress
  };
  const note: JobNote = { kind: 'bridge', operator: context.operator.email, detail };
  const outcome = await context.senders(chainId).submit({
    id,
    chainId,
    evmAddress: depositAddress,
    data: '0x',
    value: request.amountIn,
    gas,
    maxFeePerGas: maxFeeOf(state),
    maxPriorityFeePerGas: state.priorityFee,
    authorization: null,
    deadline: unixSeconds(context) + TRANSFER_DEADLINE_SECONDS,
    chainNonce: state.relayerNonce,
    sponsoredRecovery: false,
    note
  });
  switch (outcome.status) {
    case 'job': {
      // The Sender holds the transfer, and the settings instance holds the log: the entry comes after the submit.
      const logged = await logBridge(context, target, detail, request.amountIn);
      return bridgeAnswer(
        {
          fromChainId: chainId,
          toChainId: target.to.chain.chainId,
          depositAddress,
          minAmountOut: detail.minAmountOut,
          logged
        },
        outcome.job
      );
    }
    case 'busy':
      throw new ApiError(409, 'busy', 'A transfer of the relayer to this deposit address is pending.', {
        id: outcome.id
      });
    case 'recovery_limited':
      // The Sender counts recoveries only, and an operator transaction is never one.
      throw new Error('The Sender refused an operator transaction with a recovery limit.');
  }
};

/** The bridge state of a 1Click status. An unknown status is `unknown`, never an error. */
function stateOf(status: string): BridgeState {
  switch (status) {
    case 'PENDING_DEPOSIT':
      return 'waiting';
    case 'KNOWN_DEPOSIT_TX':
    case 'PROCESSING':
    case 'INCOMPLETE_DEPOSIT':
      return 'processing';
    case 'SUCCESS':
      return 'delivered';
    case 'REFUNDED':
      return 'refunded';
    case 'FAILED':
      return 'failed';
    default:
      return 'unknown';
  }
}

const QUERY_KEYS: ReadonlySet<string> = new Set(['depositAddress']);

export const bridgeStatus: AdminHandler = async context => {
  const params = context.url.searchParams;
  for (const key of params.keys()) {
    if (!QUERY_KEYS.has(key)) throw invalidRequest('The query has a key that is not depositAddress.');
  }
  const values = params.getAll('depositAddress');
  if (values.length !== 1) throw invalidRequest('depositAddress must be given once.');
  const depositAddress = parsed(() => address(values[0], 'depositAddress'));
  const unknown: BridgeStatusResponse = { depositAddress, state: 'unknown', amountOut: null, destinationTxHash: null };
  try {
    const status = await nearStatus(context.nearFetch, depositAddress);
    // An answer for another deposit address says nothing about this one.
    if (status.depositAddress !== null && status.depositAddress !== depositAddress) return respond(unknown);
    return respond<BridgeStatusResponse>({
      depositAddress,
      state: stateOf(status.status),
      amountOut: status.amountOut === null ? null : status.amountOut.toString(),
      destinationTxHash: status.destinationTxHash
    });
  } catch (error) {
    if (!(error instanceof NearError)) throw error;
    // A fixed text and the code only. A failed read is `unknown`: the page reads the status again later.
    console.warn(`evm-relay: a NEAR Intents status read failed: ${error.code}.`);
    return respond(unknown);
  }
};
