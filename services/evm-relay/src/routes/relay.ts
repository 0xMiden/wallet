// POST /v1/relay: check a signed relay batch, simulate it and hand it to the Sender of its chain. The checks run from
// the cheapest to the most expensive: the body, the chain, the envelope, the call rules, the signatures, the address
// rate limit, the stored relay, the deadline of a new relay, the signed fee quote in deduct mode and then the chain
// read, whose gas estimate must stay within the quote's gas allowance. A recovery batch in deduct mode has no quote and
// no fee: the chain read must show its lock (recovery.ts). The route takes the calls as the wallet sends them and never
// builds a call. It never logs the body, a signature or an RPC URL.
import { recoverAuthorizationAddress } from 'viem/utils';

import {
  RELAY_NONCE_KEY,
  batchDigest,
  encodeExecution,
  isSupportedBatchNonce,
  nonceKeyOf,
  readFeeCall,
  recoverBatchSigner,
  type BatchCall,
  type BatchEnvelope,
  type RelayFee
} from '../../../../src/lib/evm-relay/batch';
import { isAllowedCall } from '../call-rules';
import {
  ChainIntegrityError,
  RpcUnavailableError,
  maxFeeOf,
  type RelayAuthorization,
  type RelayCall,
  type RelayState
} from '../chain';
import type { ChainConfig, GasMode } from '../config';
import { liveChain, servedChain } from '../control';
import { ApiError, invalidRequest, notConfigured, unsupportedChain } from '../errors';
import { maxGasForQuote } from '../fee';
import { verifyFeeQuote } from '../fee-quote-proof';
import { configInEffect } from '../gas-mode';
import { json, readJson } from '../http';
import { ParseError, address, amount, fail, hexBytes, hexData, safeInteger, shape, type Hex } from '../parse';
import { isFeeToken } from '../pricing';
import { limitRelayAddress } from '../rate-limit';
import { checkRecoveryCall, recoveryNotSponsored, type RecoveryCheck } from '../recovery';
import { relayerAddress } from '../secrets';
import {
  ChainPausedError,
  setBounded,
  type RelayCharge,
  type RelayJob,
  type SenderClient,
  type SubmitJob,
  type SubmitOutcome
} from '../sender';
import type { RequestContext } from '../types';

/** A deadline must be more than 60 seconds after now, so the batch can still land. */
const DEADLINE_MIN_S = 60;
/** A deadline must be at most 24 hours after now, plus 5 minutes of clock slack. */
const DEADLINE_MAX_S = 24 * 60 * 60 + 5 * 60;
/** secp256k1n / 2. A node skips an authorization with a larger `s`, and then the simulation checks nothing. */
const HALF_CURVE_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
/** The most calls that one batch can have. */
export const MAX_CALLS = 16;
/** The low 64 bits of a Calibur nonce are the sequence of its key. */
const SEQUENCE_MASK = (1n << 64n) - 1n;

const SIM_FAILURE_WINDOW_MS = 60_000;
const SIM_COOLDOWN_RETRY_AFTER_S = 60;
const SIM_FAILURE_COOLDOWN_MS = SIM_COOLDOWN_RETRY_AFTER_S * 1000;
const SIM_FAILURE_MAP_MAX = 256;

interface SimFailureEntry {
  count: number;
  updatedAt: number;
  cooldownUntil: number;
}

const simFailures = new Map<string, SimFailureEntry>();

/** Reset per-burner consecutive simulation failure state (used in tests). */
export function resetRelaySimulationFailures(): void {
  simFailures.clear();
}

function simFailureKey(chainId: number, evmAddress: Hex): string {
  return `${chainId}:${evmAddress}`;
}

function checkSimFailureCooldown(key: string, now: number): void {
  const entry = simFailures.get(key);
  if (entry === undefined) return;
  if (now < entry.cooldownUntil) {
    const retryAfter = Math.max(1, Math.ceil((entry.cooldownUntil - now) / 1000));
    throw new ApiError(
      429,
      'rate_limited',
      'Repeated batch simulation failure. Try again later.',
      { retryAfter },
      { 'Retry-After': String(retryAfter) }
    );
  }
  if (now - entry.updatedAt >= SIM_FAILURE_WINDOW_MS) {
    simFailures.delete(key);
  }
}

function recordSimFailure(key: string, now: number): never {
  const prev = simFailures.get(key);
  const isExpired = (entry: SimFailureEntry): boolean =>
    now >= entry.cooldownUntil && now - entry.updatedAt >= SIM_FAILURE_WINDOW_MS;
  if (prev !== undefined && now - prev.updatedAt < SIM_FAILURE_WINDOW_MS && prev.count >= 1) {
    setBounded(
      simFailures,
      key,
      {
        count: prev.count + 1,
        updatedAt: now,
        cooldownUntil: now + SIM_FAILURE_COOLDOWN_MS
      },
      SIM_FAILURE_MAP_MAX,
      isExpired
    );
    throw new ApiError(
      429,
      'rate_limited',
      'Repeated batch simulation failure. Try again later.',
      { retryAfter: SIM_COOLDOWN_RETRY_AFTER_S },
      { 'Retry-After': String(SIM_COOLDOWN_RETRY_AFTER_S) }
    );
  }
  setBounded(simFailures, key, { count: 1, updatedAt: now, cooldownUntil: 0 }, SIM_FAILURE_MAP_MAX, isExpired);
  throw new ApiError(409, 'simulation_failed', 'The batch fails in simulation.');
}

interface RelayRequest {
  chainId: number;
  evmAddress: Hex;
  /** The calls of the batch, in the order that the wallet signed them. */
  calls: BatchCall[];
  /** The full Calibur nonce: `key << 64 | sequence`. */
  batchNonce: bigint;
  salt: Hex;
  /** Unix seconds. */
  deadline: number;
  signature: Hex;
  authorization: RelayAuthorization | null;
  quote: { gas: bigint; validUntil: number; signature: Hex; l1Fee?: bigint } | null;
  /** The id of the lock that the batch recovers (recovery.ts), or null when the request has no `recovery`. */
  recoveryLockId: bigint | null;
}

const badSignature = (message: string): ApiError => new ApiError(400, 'bad_signature', message);
const stale = (message: string): ApiError => new ApiError(409, 'stale_request', message);
const feeTooLow = (message: string): ApiError => new ApiError(400, 'fee_too_low', message);
const invalidQuote = (message: string): ApiError => new ApiError(400, 'invalid_fee_quote', message);

/** Run a parse. A ParseError is a malformed request. POST /v1/quote uses it too. */
export function parsed<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof ParseError) throw invalidRequest(error.message);
    throw error;
  }
}

function parseAuthorization(value: unknown): RelayAuthorization | null {
  if (value === undefined) return null;
  const fields = shape(value, 'authorization', ['address', 'chainId', 'nonce', 'r', 's', 'yParity']);
  const { yParity } = fields;
  if (yParity !== 0 && yParity !== 1) fail('authorization.yParity', 'must be 0 or 1');
  return {
    address: address(fields.address, 'authorization.address'),
    chainId: safeInteger(fields.chainId, 'authorization.chainId', 0),
    nonce: safeInteger(fields.nonce, 'authorization.nonce', 0),
    r: hexBytes(fields.r, 'authorization.r', 32),
    s: hexBytes(fields.s, 'authorization.s', 32),
    yParity
  };
}

/** One call of `calls`. POST /v1/quote uses it too. */
export function parseCall(value: unknown, path: string): BatchCall {
  const fields = shape(value, path, ['to', 'value', 'data']);
  return {
    to: address(fields.to, `${path}.to`),
    value: amount(fields.value, `${path}.value`),
    data: hexData(fields.data, `${path}.data`)
  };
}

/** The `calls` list: 1 to MAX_CALLS calls, in the order of the request. */
export function parseCalls(value: unknown): BatchCall[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CALLS) {
    fail('calls', `must be an array of 1 to ${MAX_CALLS} calls`);
  }
  return value.map((call: unknown, index) => parseCall(call, `calls.${index}`));
}

function parseRequest(body: Record<string, unknown>): RelayRequest {
  const required = ['chainId', 'evmAddress', 'calls', 'batchNonce', 'salt', 'deadline', 'signature'];
  const fields = shape(body, 'body', required, ['authorization', 'quote', 'recovery']);
  let recoveryLockId: bigint | null = null;
  if (fields.recovery !== undefined) {
    recoveryLockId = amount(shape(fields.recovery, 'recovery', ['lockId']).lockId, 'recovery.lockId');
  }
  let quote: RelayRequest['quote'] = null;
  if (fields.quote !== undefined) {
    const proof = shape(fields.quote, 'quote', ['gas', 'validUntil', 'signature'], ['l1Fee']);
    const gas = amount(proof.gas, 'quote.gas');
    if (gas <= 0n || gas >= 1n << 64n) fail('quote.gas', 'must be a positive uint64');
    const l1Fee = proof.l1Fee !== undefined ? amount(proof.l1Fee, 'quote.l1Fee') : undefined;
    quote = {
      gas,
      validUntil: safeInteger(proof.validUntil, 'quote.validUntil', 1),
      signature: hexBytes(proof.signature, 'quote.signature', 65),
      ...(l1Fee !== undefined ? { l1Fee } : {})
    };
  }
  return {
    chainId: safeInteger(fields.chainId, 'chainId', 1),
    evmAddress: address(fields.evmAddress, 'evmAddress'),
    calls: parseCalls(fields.calls),
    batchNonce: amount(fields.batchNonce, 'batchNonce'),
    salt: hexBytes(fields.salt, 'salt', 32),
    deadline: safeInteger(fields.deadline, 'deadline', 1),
    signature: hexBytes(fields.signature, 'signature', 65),
    authorization: parseAuthorization(fields.authorization),
    quote,
    recoveryLockId
  };
}

function checkEnvelope(request: RelayRequest, relayer: Hex): void {
  if (request.evmAddress === relayer) throw invalidRequest('evmAddress must not be the relayer.');
  if (!isSupportedBatchNonce(request.batchNonce))
    throw invalidRequest('batchNonce does not have a supported nonce key.');
}

/** The deadline window judges a new relay only: the Sender answers a stored relay whatever its deadline. */
function checkDeadline(request: RelayRequest): void {
  const now = Math.floor(Date.now() / 1000);
  if (request.deadline <= now + DEADLINE_MIN_S || request.deadline > now + DEADLINE_MAX_S) {
    throw stale('The deadline is too near or too far. Sign again.');
  }
}

/**
 * Check the form of the fee call: a fee call to the chain's fee recipient in a fee token of the chain. Return the fee
 * with its token in lower case. The quote must cover this exact amount.
 */
function checkFeeCall(chain: ChainConfig, call: BatchCall): RelayFee {
  const fee = readFeeCall(call);
  if (fee === null) throw feeTooLow('The last call of the batch must pay the fee.');
  if (fee.recipient.toLowerCase() !== chain.feeRecipient) throw feeTooLow('The fee must go to the fee recipient.');
  const token: Hex = `0x${fee.token.slice(2).toLowerCase()}`;
  if (!isFeeToken(chain, token)) {
    throw new ApiError(400, 'fee_token_not_accepted', 'The chain takes no fee in the token.');
  }
  return { ...fee, token };
}

interface FeeChecked {
  /** The calls that the target rule and the call rule check. */
  checked: BatchCall[];
  /** The fee of a `deduct` batch, or null when the relayer pays. */
  fee: RelayFee | null;
  /** The recovery that the chain must show, for a `deduct` batch with no fee. */
  recovery: RecoveryCheck | null;
}

/**
 * Apply the fee rule of the gas mode. In `deduct` mode the last call is the fee call: after its check, the target rule
 * and the call rule do not apply to it. A recovery batch (recovery.ts) has no fee call, and the two rules apply to its
 * one call. In `sponsor` mode the relayer pays for each batch, so `recovery` in the request has no effect.
 */
function feeCheckedCalls(gasMode: GasMode, chain: ChainConfig, request: RelayRequest): FeeChecked {
  const { calls, evmAddress, batchNonce, quote, recoveryLockId } = request;
  switch (gasMode) {
    case 'sponsor':
      return { checked: calls, fee: null, recovery: null };
    case 'deduct': {
      if (recoveryLockId !== null) {
        const batch = { evmAddress, batchNonce, calls, hasQuote: quote !== null };
        return { checked: calls, fee: null, recovery: checkRecoveryCall(chain, batch, recoveryLockId) };
      }
      const feeCall = calls[calls.length - 1];
      if (calls.length < 2 || feeCall === undefined) {
        throw invalidRequest('A deduct batch needs a call before the fee call.');
      }
      return { checked: calls.slice(0, -1), fee: checkFeeCall(chain, feeCall), recovery: null };
    }
  }
}

interface QuoteAllowance {
  maxGas: bigint;
  l1Fee: bigint;
}

/** Check that the Worker quoted this fee for this account and batch nonce. */
async function checkQuote(relayer: Hex, request: RelayRequest, fee: RelayFee | null): Promise<QuoteAllowance | null> {
  const { quote, chainId, evmAddress, batchNonce } = request;
  if (fee === null) {
    if (quote !== null) throw new ApiError(400, 'fee_not_needed', 'The relayer now sponsors the gas.');
    return null;
  }
  if (quote === null || quote.validUntil <= Math.floor(Date.now() / 1000)) {
    throw invalidQuote('A valid relay fee quote is required. Review the fee again.');
  }
  const { gas, validUntil, signature, l1Fee } = quote;
  const matches = await verifyFeeQuote(
    relayer,
    {
      chainId,
      evmAddress,
      batchNonce,
      ...fee,
      gas,
      validUntil,
      ...(l1Fee !== undefined && l1Fee > 0n ? { l1Fee } : {})
    },
    signature
  );
  if (!matches) throw invalidQuote('The quote does not match the signed batch fee. Review the fee again.');
  return { maxGas: maxGasForQuote(gas), l1Fee: l1Fee ?? 0n };
}

/**
 * The target rule and the call rule of the chain. When the chain has `allowedTargets`, every call must go to one of
 * them. When it has `allowedCalls`, every call must match one of its rules. A chain with an empty rule list refuses
 * every batch (fail closed). POST /v1/quote uses it too.
 */
export function checkAllowedCalls(chain: ChainConfig, calls: readonly BatchCall[]): void {
  const { allowedTargets, allowedCalls } = chain;
  if (allowedCalls !== null && allowedCalls.length === 0) {
    throw new ApiError(400, 'target_not_allowed', 'The chain has no allowed call.');
  }
  if (allowedTargets !== null && calls.some(call => !allowedTargets.includes(`0x${call.to.slice(2).toLowerCase()}`))) {
    throw new ApiError(400, 'target_not_allowed', 'A call goes to an address that the chain does not allow.');
  }
  if (allowedCalls !== null && calls.some(call => !isAllowedCall(allowedCalls, call))) {
    throw new ApiError(400, 'target_not_allowed', 'A call is not an allowed call of the chain.');
  }
}

async function checkSignature(chain: ChainConfig, envelope: BatchEnvelope, calls: BatchCall[], signature: Hex) {
  let signer: string;
  try {
    signer = await recoverBatchSigner(chain.calibur, envelope, calls, signature);
  } catch {
    throw badSignature('The signature does not verify.');
  }
  if (signer.toLowerCase() !== envelope.evmAddress) throw badSignature('The batch is not signed by evmAddress.');
}

async function checkAuthorization(chain: ChainConfig, authorization: RelayAuthorization, evmAddress: Hex) {
  const pinned =
    authorization.address === chain.calibur.address &&
    authorization.chainId === chain.chainId &&
    BigInt(authorization.s) <= HALF_CURVE_ORDER;
  if (!pinned) throw badSignature('The authorization is not for the pinned Calibur on this chain.');
  let authority: string;
  try {
    authority = await recoverAuthorizationAddress({ authorization });
  } catch {
    throw badSignature('The authorization does not verify.');
  }
  if (authority.toLowerCase() !== evmAddress) throw badSignature('The authorization is not signed by evmAddress.');
}

async function readChain(context: RequestContext, chain: ChainConfig, call: RelayCall): Promise<RelayState> {
  try {
    return await context.reader.readRelay(chain, call);
  } catch (error) {
    if (error instanceof RpcUnavailableError) {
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
 * The authorization to send: none when the address already delegates to the pinned Calibur. The route reads the
 * delegation once. If the key of the address clears or replaces it before inclusion, the transaction is a plain call
 * and its receipt still reads as success; the Sender's `succeeded` proves the transaction, not the batch.
 */
function authorizationToSend(state: RelayState, supplied: RelayAuthorization | null): RelayAuthorization | null {
  if (state.delegated) return null;
  if (supplied === null) throw stale('The address does not delegate to Calibur. Sign an authorization.');
  if (supplied.nonce !== state.authorizationNonce) throw stale('The authorization nonce is out of date. Sign again.');
  return supplied;
}

/**
 * The batch must use the sequence that Calibur expects now. A lower sequence was used by an earlier batch, and a
 * higher one is not reached yet. The simulation of such a batch reverts, so this check runs before the estimate is
 * judged: the wallet then reads the account again and signs again.
 */
function checkSequence(state: RelayState, batchNonce: bigint): void {
  if ((batchNonce & SEQUENCE_MASK) !== state.sequence) {
    throw stale('The batch nonce is not the current Calibur sequence. Read the account and sign again.');
  }
}

/**
 * The charge of a `deduct` batch for the dashboard: the checked fee, the gas of the signed quote, and the route's own
 * estimate (before the 20 % margin) at the fees that the route read, plus the L1 data fee of an OP Stack chain, which
 * the cost of the mined transaction includes too. Null in `sponsor` mode, which has no fee.
 */
function chargeOf(
  fee: RelayFee | null,
  quote: RelayRequest['quote'],
  state: RelayState,
  gasEstimate: bigint
): RelayCharge | null {
  if (fee === null || quote === null) return null;
  return {
    token: fee.token,
    amount: fee.amount.toString(),
    quotedGas: quote.gas.toString(),
    estimatedGas: gasEstimate.toString(),
    estimatedCostWei: (gasEstimate * (state.baseFee + state.priorityFee) + (state.l1Fee ?? 0n)).toString()
  };
}

/**
 * Hand the job to the Sender. The Sender refuses a new relay on a paused chain itself, because the control of this
 * isolate can be up to CONTROL_CACHE_MS old: the route then answers as for a chain that is not served.
 */
async function submitRelay(sender: SenderClient, job: SubmitJob): Promise<SubmitOutcome> {
  try {
    return await sender.submit(job);
  } catch (error) {
    if (error instanceof ChainPausedError) throw unsupportedChain();
    throw error;
  }
}

/** The body of both relay routes. */
export function answer(job: RelayJob): Response {
  return json({ id: job.id, state: job.state, txHash: job.txHash });
}

export async function relay(context: RequestContext): Promise<Response> {
  const body = await readJson(context.request);
  const request = parsed(() => parseRequest(body));
  // The gas mode in effect, read once: the fee rule and the fee recipient follow it. A batch signed for the other mode
  // is refused by the fee rule (`feeCheckedCalls`, `checkQuote`), so the wallet reads the account and quotes again.
  const config = await configInEffect(context);
  const relayer = relayerAddress(context.env);
  if (relayer === null) throw notConfigured();

  // A paused chain answers as a chain that is not served. An operator's target list applies to `checkAllowedCalls`.
  const chain = await liveChain(context, servedChain(config, request.chainId));
  checkEnvelope(request, relayer);
  const { checked, fee, recovery } = feeCheckedCalls(config.gasMode, chain, request);
  checkAllowedCalls(chain, checked);

  // The batch has the calls exactly as the request sends them, in the same order.
  const { calls, evmAddress, signature } = request;
  const envelope: BatchEnvelope = {
    chainId: chain.chainId,
    evmAddress,
    executor: relayer,
    batchNonce: request.batchNonce,
    salt: request.salt,
    deadline: BigInt(request.deadline)
  };
  await checkSignature(chain, envelope, calls, signature);
  const digest = batchDigest(chain.calibur, envelope, calls);
  const id: Hex = `0x${digest.slice(2).toLowerCase()}`;
  if (request.authorization !== null) await checkAuthorization(chain, request.authorization, evmAddress);

  await limitRelayAddress(context, evmAddress);
  const sender = context.senders(chain.chainId);
  const known = await sender.get(id);
  if (known !== null) return answer(known);
  checkDeadline(request);

  const quoted = await checkQuote(relayer, request, fee);
  const failureKey = simFailureKey(chain.chainId, evmAddress);
  checkSimFailureCooldown(failureKey, Date.now());
  const data = encodeExecution(envelope, calls, signature);
  const nonceKey = nonceKeyOf(request.batchNonce);
  const relayCall: RelayCall = {
    evmAddress,
    relayer,
    data,
    authorization: request.authorization,
    ...(nonceKey !== RELAY_NONCE_KEY ? { nonceKey } : {}),
    ...(recovery !== null ? { recovery } : {})
  };
  const state = await readChain(context, chain, relayCall);
  const authorization = authorizationToSend(state, request.authorization);
  checkSequence(state, request.batchNonce);
  if (recovery !== null && state.recoveryShown !== true) {
    throw recoveryNotSponsored('The chain does not show the lock of the address.');
  }
  if (state.gasEstimate === null) recordSimFailure(failureKey, Date.now());
  simFailures.delete(failureKey);
  if (quoted !== null && state.gasEstimate > quoted.maxGas) {
    throw invalidQuote('The batch needs more gas than the quote covers. Review the fee again.');
  }
  const l1Fee = state.l1Fee ?? 0n;
  if (quoted !== null && l1Fee > maxGasForQuote(quoted.l1Fee)) {
    throw invalidQuote('The batch L1 fee exceeds what the quote covers. Review the fee again.');
  }
  const gas = state.gasEstimate + state.gasEstimate / 5n;
  const maxFeePerGas = maxFeeOf(state);
  if (state.relayerBalance < gas * maxFeePerGas + l1Fee) {
    // A fixed text and the chain id only.
    console.error(`evm-relay: the relayer account cannot pay the gas on chain ${chain.chainId}.`);
    throw new ApiError(503, 'relayer_unfunded', 'The relayer cannot pay the gas now. Try again later.');
  }

  const charge = chargeOf(fee, request.quote, state, state.gasEstimate);
  const outcome = await submitRelay(sender, {
    id,
    chainId: chain.chainId,
    evmAddress,
    data,
    gas,
    maxFeePerGas,
    maxPriorityFeePerGas: state.priorityFee,
    authorization,
    deadline: request.deadline,
    chainNonce: state.relayerNonce,
    sponsoredRecovery: recovery !== null,
    ...(charge === null ? {} : { charge })
  });
  switch (outcome.status) {
    case 'job':
      return answer(outcome.job);
    case 'busy':
      throw new ApiError(409, 'busy', 'Another relay of the address is open.', { id: outcome.id });
    case 'recovery_limited': {
      const { retryAfter } = outcome;
      throw new ApiError(
        429,
        'rate_limited',
        'Too many recovery relays in 24 hours. Try again later.',
        { retryAfter },
        { 'Retry-After': String(retryAfter) }
      );
    }
  }
}
