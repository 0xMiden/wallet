// POST /v1/quote: the fee that a `deduct` batch must pay, before the wallet signs it. The route simulates the calls
// with a fee call at their end (quote-gas.ts) and prices the gas that they use (simulated-gas.ts) in the fee token
// (pricing.ts), with the margin of fee.ts.
// Sign the quote so the relay can honor the price when it receives the batch.
// POST /v1/estimate: the same fee, for display only, when the funds are not at the deposit address yet. It simulates
// the batch as the relayer and signs nothing.
import { RELAY_NONCE_KEY, batchNonceOf, buildFeeCall, type BatchCall } from '../../../../src/lib/evm-relay/batch';
import {
  ChainIntegrityError,
  OP_STACK_CHAIN_IDS,
  maxFeeOf,
  RpcUnavailableError,
  type QuoteCall,
  type QuoteState
} from '../chain';
import type { ChainConfig } from '../config';
import { liveChain, servedChain } from '../control';
import { ApiError, invalidRequest, notConfigured } from '../errors';
import { QUOTE_VALID_SECONDS, quotedFee } from '../fee';
import { signFeeQuote } from '../fee-quote-proof';
import { configInEffect } from '../gas-mode';
import { json, readJson } from '../http';
import { address, fail, optionalNonceKey, safeInteger, shape, type Hex } from '../parse';
import { feeIn, isFeeToken } from '../pricing';
import { calibrationFor, encodeDummySignedExecution, encodeSelfExecution, quoteGasOf } from '../quote-gas';
import { limitReadAddress } from '../rate-limit';
import { relayerAddress } from '../secrets';
import { ARBITRUM_CHAIN_IDS, chargedGasOf } from '../simulated-gas';
import type { EstimateResponse, QuoteResponse, RequestContext } from '../types';
import { checkAllowedCalls, parseCall, parsed } from './relay';

/** The most calls of a quote request: the relay route takes 16, and the fee call is the 16th. */
const MAX_QUOTE_CALLS = 15;
/**
 * The fee amount of the simulated fee call. A real fee is at least 1, so a batch that can pay the real fee can pay
 * this one. quote-gas.ts adds the calldata of the real amount (VARIABLE_CALLDATA_BYTES).
 */
const SIMULATED_FEE = 1n;

interface QuoteRequest {
  chainId: number;
  evmAddress: Hex;
  calls: BatchCall[];
  /** Lower case. The zero address is the native coin. */
  feeToken: Hex;
  /** True or false when the request says; null: the chain decides (true when the address does not delegate). */
  authorization: boolean | null;
  nonceKey: bigint;
}

function parseRequest(body: Record<string, unknown>): QuoteRequest {
  const fields = shape(body, 'body', ['chainId', 'evmAddress', 'calls', 'feeToken'], ['authorization', 'nonceKey']);
  const { calls, authorization } = fields;
  if (!Array.isArray(calls) || calls.length === 0 || calls.length > MAX_QUOTE_CALLS) {
    fail('calls', `must be an array of 1 to ${MAX_QUOTE_CALLS} calls, without the fee call`);
  }
  if (authorization !== undefined && typeof authorization !== 'boolean') fail('authorization', 'must be a boolean');
  return {
    chainId: safeInteger(fields.chainId, 'chainId', 1),
    evmAddress: address(fields.evmAddress, 'evmAddress'),
    calls: calls.map((call: unknown, index) => parseCall(call, `calls.${index}`)),
    feeToken: address(fields.feeToken, 'feeToken', true),
    authorization: authorization ?? null,
    nonceKey: optionalNonceKey(fields.nonceKey, 'nonceKey')
  };
}

async function readChain(context: RequestContext, chain: ChainConfig, call: QuoteCall): Promise<QuoteState> {
  try {
    return await context.reader.readQuote(chain, call);
  } catch (error) {
    if (error instanceof RpcUnavailableError) {
      const operation = call.simulateAs === undefined ? 'quote' : 'estimate';
      console.warn(`evm-relay: ${operation} RPC failed on chain ${chain.chainId}: ${error.message}`);
      throw new ApiError(502, 'rpc_unavailable', 'The chain RPC does not answer.');
    }
    if (error instanceof ChainIntegrityError) {
      // A fixed text only: no address, no chain value and no secret.
      console.error(`evm-relay: ${error.message}`);
      throw new ApiError(503, 'service_unavailable', 'The service is not available.');
    }
    throw error;
  }
}

/**
 * The account that runs the batch simulation. `address`: the deposit address itself (a quote). `relayer`: the
 * relayer, with the native coin and a simulated ERC-20 balance override when `findBalanceSlot` locates the token's
 * storage slot (an estimate). The deposit address can then be empty.
 */
type SimulationAccount = 'address' | 'relayer';

/** The fee of a batch before any signature: the terms that both routes answer. */
interface BatchFee {
  chain: ChainConfig;
  request: QuoteRequest;
  recipient: Hex;
  gas: bigint;
  fee: bigint;
  /** The Calibur relay sequence of the deposit address. */
  sequence: bigint;
  /** OP-Stack L1 data fee in wei (0n when none applies). */
  l1Fee: bigint;
}

/** The refusal of a relayer that cannot pay the gas, with its log line: a fixed text and the chain id only. */
function relayerUnfunded(chain: ChainConfig): ApiError {
  console.error(`evm-relay: the relayer account cannot pay the gas on chain ${chain.chainId}.`);
  return new ApiError(503, 'relayer_unfunded', 'The relayer cannot pay the gas now. Try again later.');
}

/**
 * Check the request, simulate the batch with a fee call at its end, and price its gas. The two routes share every
 * check and every term of the gas rule. Only the account of the batch self-call changes (`simulateAs`): the code read
 * (which decides the authorization), the sequence read and the address charge are always of `evmAddress`.
 */
async function batchFee(context: RequestContext, simulateAs: SimulationAccount): Promise<BatchFee> {
  // The gas mode in effect, read once: the mode check and the fee recipient follow it.
  const config = await configInEffect(context);
  const relayer = relayerAddress(context.env);
  if (relayer === null) throw notConfigured();
  if (config.gasMode === 'sponsor') {
    throw new ApiError(400, 'fee_not_needed', 'The relayer pays the gas: a batch needs no fee.');
  }
  const body = await readJson(context.request);
  const request = parsed(() => parseRequest(body));
  // A paused chain answers as a chain that is not served. An operator's target list applies to `checkAllowedCalls`.
  const chain = await liveChain(context, servedChain(config, request.chainId));
  const recipient = chain.feeRecipient;
  // The config parse requires a fee recipient in deduct mode.
  if (recipient === null) throw notConfigured();
  if (request.evmAddress === relayer) throw invalidRequest('evmAddress must not be the relayer.');
  if (!isFeeToken(chain, request.feeToken)) {
    throw new ApiError(400, 'fee_token_not_accepted', 'The chain takes no fee in the token.');
  }
  checkAllowedCalls(chain, request.calls);
  await limitReadAddress(context, request.evmAddress);

  const calls = [...request.calls, buildFeeCall({ token: request.feeToken, recipient, amount: SIMULATED_FEE })];
  const data = encodeSelfExecution(calls);
  const calibration = await calibrationFor(chain, relayer);
  const call: QuoteCall = {
    evmAddress: request.evmAddress,
    relayer,
    data,
    ...(OP_STACK_CHAIN_IDS.has(chain.chainId) || ARBITRUM_CHAIN_IDS.has(chain.chainId)
      ? { l1FeeData: encodeDummySignedExecution(chain, relayer, request.evmAddress, calls, request.nonceKey) }
      : {}),
    feeToken: request.feeToken,
    authorization: request.authorization,
    calibration,
    ...(request.nonceKey !== RELAY_NONCE_KEY ? { nonceKey: request.nonceKey } : {})
  };
  if (simulateAs === 'relayer') call.simulateAs = relayer;
  const state = await readChain(context, chain, call);
  const maxFeePerGas = maxFeeOf(state);
  const l1Fee = state.l1Fee ?? 0n;
  if (state.batchEstimate === null) {
    // The estimate route runs the batch as the relayer, so a relayer with no funds reverts a batch that moves value:
    // the revert then says nothing about the calls. The signed calibration batch is empty, so its gas is a lower
    // bound of the gas of any batch. A relayer that cannot pay it is refused as unfunded, with the same code.
    if (state.relayerBalance < state.calibration.signed * maxFeePerGas + l1Fee) throw relayerUnfunded(chain);
    throw new ApiError(409, 'simulation_failed', 'The batch fails in simulation.');
  }
  const size = { calls: calls.length, dataBytes: (data.length - 2) / 2 };
  const gas = quoteGasOf({
    batchEstimate: state.batchEstimate,
    calibration: state.calibration,
    authorization: request.authorization ?? !state.delegated,
    ...size
  });
  // The relay route refuses a batch whose gas the relayer cannot pay. Refuse here with the same code, so the wallet
  // knows it before the user sends funds to the deposit address. The relay route keeps its own exact check.
  if (state.relayerBalance < gas * maxFeePerGas + l1Fee) throw relayerUnfunded(chain);
  // The answer keeps the estimated gas: the relay route checks its own estimate against it. Only the fee uses the
  // simulated gas.
  const exact = await feeIn(context.prices, chain, request.feeToken, {
    gas: chargedGasOf({ quoteGas: gas, simulated: state.simulated, ...size }),
    gasPrice: state.baseFee + state.priorityFee,
    tokenDecimals: state.feeTokenDecimals,
    ...(l1Fee > 0n ? { l1FeeWei: l1Fee } : {})
  });
  return { chain, request, recipient, gas, fee: quotedFee(exact), sequence: state.sequence, l1Fee };
}

export async function quote(context: RequestContext): Promise<Response> {
  const { chain, request, recipient, gas, fee, sequence, l1Fee } = await batchFee(context, 'address');
  const validUntil = Math.floor(Date.now() / 1000) + QUOTE_VALID_SECONDS;
  const signature = await signFeeQuote(context.env, {
    chainId: chain.chainId,
    evmAddress: request.evmAddress,
    batchNonce: batchNonceOf(sequence, request.nonceKey),
    token: request.feeToken,
    recipient,
    amount: fee,
    gas,
    validUntil,
    ...(l1Fee > 0n ? { l1Fee } : {})
  });
  const answer: QuoteResponse = {
    chainId: chain.chainId,
    token: request.feeToken,
    recipient,
    fee: fee.toString(),
    gas: gas.toString(),
    sequence: sequence.toString(),
    validUntil,
    ...(l1Fee > 0n ? { l1Fee: l1Fee.toString() } : {}),
    signature
  };
  return json(answer);
}

/**
 * POST /v1/estimate: the fee of a batch that the deposit address cannot pay yet. The wallet builds the calls with a
 * tiny amount, and the Worker simulates them as the relayer. The route only simulates: it signs nothing, writes to no
 * Sender, and its answer has no sequence and no expiry, so POST /v1/relay cannot take it.
 */
export async function estimate(context: RequestContext): Promise<Response> {
  const { chain, request, recipient, gas, fee } = await batchFee(context, 'relayer');
  const answer: EstimateResponse = {
    chainId: chain.chainId,
    token: request.feeToken,
    recipient,
    fee: fee.toString(),
    gas: gas.toString()
  };
  return json(answer);
}
