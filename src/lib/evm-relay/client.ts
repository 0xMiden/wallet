/**
 * HTTP client of the deposit relay (`services/evm-relay`, API contract in its README).
 *
 * Every call has a timeout and a bounded body read, and checks the response shape before it returns it. The service
 * is untrusted input: a shape that does not match is an error, never a partial value. The guards in `guards.ts`
 * decide whether the wallet may act on a parsed answer. This module keeps no state.
 */
import { zeroAddress, type Address, type Hex } from 'viem';

import { initBridgeConfig } from 'lib/remote-config/runtime';
import { ResponseTooLargeError, readCappedText, withRequestTimeout, type JsonResponse } from 'lib/remote-json';

import { getRelayBaseUrl } from './base-url';
import { RELAY_NONCE_KEY, STANDARD_NONCE_KEY, type BatchCall } from './batch';
import { RelayUnavailableError, type RelayUnavailableReason } from './errors';
import {
  lowerAddress,
  lowerHash,
  parseRelayAccount,
  parseRelayError,
  parseRelayEstimate,
  parseRelayJob,
  parseRelayQuote,
  parseRelayService,
  parseRelaySimulation
} from './parse';
import type {
  RelayAccount,
  RelayAuthorization,
  RelayFeeEstimate,
  RelayJob,
  RelayQuote,
  RelayService,
  RelaySimulationResult,
  RelaySubmission
} from './types';

/** One request, its body read included, ends after this long. */
export const RELAY_TIMEOUT_MS = 10_000;
/** The longest response body this client reads. */
export const MAX_RELAY_RESPONSE_BYTES = 64 * 1024;

/** The part of a fetch response this client reads. */
export type RelayResponse = JsonResponse & { status: number; headers: { get(name: string): string | null } };

export interface RelayRequestInit {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  cache: 'no-store';
  credentials: 'omit';
  signal: AbortSignal;
}

export type RelayFetch = (url: string, init: RelayRequestInit) => Promise<RelayResponse>;

export interface RelayClientOptions {
  /** Tests pass a stub. The default is the global `fetch`. */
  fetch?: RelayFetch;
  /** Optional explicit relay base URL (e.g. Perps Close-Only bypass of `features.relayDeposit`). */
  baseUrl?: string;
  /** Optional caller abort signal (linked without `AbortSignal.any` for iOS < 17.4 compatibility). */
  signal?: AbortSignal;
}

const defaultFetch: RelayFetch = (url, init) => fetch(url, init);

interface RawResponse {
  status: number;
  body: unknown;
  retryAfter: string | null;
}

function readFailureReason(error: unknown, signal: AbortSignal): RelayUnavailableReason {
  if (signal.aborted) return 'timeout';
  if (error instanceof ResponseTooLargeError) return 'bad_response';
  return 'network';
}

async function send(path: string, method: 'GET' | 'POST', body: string | undefined, options: RelayClientOptions) {
  try {
    // A background path can run before startup hydrated the snapshot. This never waits for the network.
    await initBridgeConfig();
  } catch (error) {
    console.warn('[evm-relay] the bridge config could not hydrate', error);
  }
  const base = options.baseUrl ? options.baseUrl.replace(/\/+$/, '') : getRelayBaseUrl();
  if (base === null) throw new RelayUnavailableError('not_configured', 'relay: the service is not configured');
  const fetchFn = options.fetch ?? defaultFetch;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return withRequestTimeout(RELAY_TIMEOUT_MS, async (timeoutSignal): Promise<RawResponse> => {
    const callerSignal = options.signal;
    if (callerSignal?.aborted) {
      throw new RelayUnavailableError('timeout', `relay ${path}: the request failed (timeout)`, callerSignal.reason);
    }
    const requestController = new AbortController();
    const onCallerAbort = () => requestController.abort(callerSignal?.reason);
    const onTimeoutAbort = () => requestController.abort(timeoutSignal.reason);
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    if (timeoutSignal.aborted) {
      requestController.abort(timeoutSignal.reason);
    } else {
      timeoutSignal.addEventListener('abort', onTimeoutAbort, { once: true });
    }

    let text: string | null;
    let response: RelayResponse;
    try {
      try {
        response = await fetchFn(`${base}${path}`, {
          method,
          headers,
          body,
          cache: 'no-store',
          credentials: 'omit',
          signal: requestController.signal
        });
        if (Number(response.headers.get('content-length') ?? '0') > MAX_RELAY_RESPONSE_BYTES) {
          throw new ResponseTooLargeError();
        }
        text = await readCappedText(response, MAX_RELAY_RESPONSE_BYTES);
      } catch (error) {
        const reason = readFailureReason(error, requestController.signal);
        throw new RelayUnavailableError(reason, `relay ${path}: the request failed (${reason})`, error);
      }
      try {
        const parsed: unknown = text === null ? await response.json() : JSON.parse(text);
        return { status: response.status, body: parsed, retryAfter: response.headers.get('Retry-After') };
      } catch (error) {
        if (requestController.signal.aborted) {
          throw new RelayUnavailableError('timeout', `relay ${path}: the request failed (timeout)`, error);
        }
        throw new RelayUnavailableError('bad_response', `relay ${path}: the body is not JSON`, error);
      }
    } finally {
      requestController.abort();
      callerSignal?.removeEventListener('abort', onCallerAbort);
      timeoutSignal.removeEventListener('abort', onTimeoutAbort);
    }
  });
}

function answer<T>(response: RawResponse, parse: (body: unknown) => T): T {
  if (response.status !== 200) throw parseRelayError(response.status, response.body, response.retryAfter);
  return parse(response.body);
}

// The checks of the caller's input throw a TypeError: a bad argument is a defect, never a service failure.
function assertChainId(chainId: number) {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new TypeError('relay: the chain id is not valid');
}

/**
 * `GET /v1/chains`: the gas mode, the executor and the chains that the relay serves. It reads no address. An older
 * service with no such route answers `404 not_found`, which is a `RelayApiError` like every other refusal: the caller
 * treats it as a service that cannot be reached.
 */
export async function fetchRelayService(options: RelayClientOptions = {}): Promise<RelayService> {
  return answer(await send('/v1/chains', 'GET', undefined, options), parseRelayService);
}

/** The most tokens that one `GET /v1/account` can ask balances for. */
export const MAX_RELAY_BALANCE_TOKENS = 16;

/** What `GET /v1/account` reads. `tokens` asks for balances; the zero address is the native coin. */
export interface RelayAccountQuery {
  chainId: number;
  address: Address;
  tokens?: readonly Address[];
  /** Optional Calibur nonce key (`0n` for Burner Shield). Defaults to `RELAY_NONCE_KEY`. */
  nonceKey?: bigint;
}

function validateNonceKey(nonceKey: bigint): void {
  if (nonceKey !== STANDARD_NONCE_KEY && nonceKey !== RELAY_NONCE_KEY) {
    throw new TypeError('relay: nonceKey must be 0n or RELAY_NONCE_KEY');
  }
}

/** The distinct tokens of a query in lower case, in their first order. Throws a `TypeError` for a bad token. */
function queryTokens(tokens: readonly Address[]): Address[] {
  const distinct: Address[] = [];
  for (const token of tokens) {
    const lower = lowerAddress(token);
    if (lower === null) throw new TypeError('relay: a token address is not valid');
    if (!distinct.includes(lower)) distinct.push(lower);
  }
  if (distinct.length > MAX_RELAY_BALANCE_TOKENS) throw new TypeError('relay: the read asks for too many tokens');
  return distinct;
}

/**
 * `GET /v1/account`: the state of a relay address on one chain. With `tokens`, the answer has the balance of each
 * distinct token, in the order of the query; the client refuses an answer with other balances.
 */
export async function fetchRelayAccount(
  query: RelayAccountQuery,
  options: RelayClientOptions = {}
): Promise<RelayAccount> {
  assertChainId(query.chainId);
  const lower = lowerAddress(query.address);
  if (lower === null) throw new TypeError('relay: the address is not valid');
  const tokens = queryTokens(query.tokens ?? []);
  const params = new URLSearchParams({ chainId: String(query.chainId), address: lower });
  if (tokens.length > 0) params.set('tokens', tokens.join(','));
  if (query.nonceKey !== undefined) {
    validateNonceKey(query.nonceKey);
    params.set('nonceKey', query.nonceKey.toString());
  }
  return answer(await send(`/v1/account?${params.toString()}`, 'GET', undefined, options), body =>
    parseRelayAccount(body, tokens)
  );
}

/** One call of the JSON body of `POST /v1/relay`. */
export interface RelayCallBody {
  to: Address;
  value: string;
  data: Hex;
}

/** The JSON body of `POST /v1/relay`. */
export interface RelaySubmissionBody {
  chainId: number;
  evmAddress: Address;
  calls: RelayCallBody[];
  batchNonce: string;
  salt: Hex;
  deadline: number;
  signature: Hex;
  authorization?: RelayAuthorization;
  quote?: { gas: string; validUntil: number; l1Fee?: string; signature: Hex };
  /** The lock id as a decimal string. */
  recovery?: { lockId: string };
}

/** A call as the relay contract sends it: the value as a decimal string. */
export function relayCallBody(call: BatchCall): RelayCallBody {
  return { to: call.to, value: call.value.toString(), data: call.data };
}

/**
 * The body of `POST /v1/relay`: the calls exactly as signed, values, the batch nonce and the lock id of a recovery
 * claim as decimal strings, the deadline as a JSON number. Throws when the deadline is not a safe integer.
 */
export function relaySubmissionBody(request: RelaySubmission): RelaySubmissionBody {
  const deadline = Number(request.deadline);
  if (!Number.isSafeInteger(deadline) || deadline < 0) throw new TypeError('relay: the deadline is not valid');
  const body: RelaySubmissionBody = {
    chainId: request.chainId,
    evmAddress: request.evmAddress,
    calls: request.calls.map(relayCallBody),
    batchNonce: request.batchNonce.toString(),
    salt: request.salt,
    deadline,
    signature: request.signature
  };
  if (request.authorization !== undefined) body.authorization = { ...request.authorization };
  if (request.quote !== undefined) {
    const { gas, validUntil, l1Fee, signature } = request.quote;
    body.quote = {
      gas: gas.toString(),
      validUntil,
      ...(l1Fee !== undefined && l1Fee > 0n ? { l1Fee: l1Fee.toString() } : {}),
      signature
    };
  }
  if (request.recovery !== undefined) body.recovery = { lockId: request.recovery.lockId.toString() };
  return body;
}

/**
 * `POST /v1/relay`: submits a signed batch. The service answers the same request with the same job, so a caller can
 * send it again after a timeout. The caller checks the job with `assertRelayJobMatches`.
 */
export async function submitRelay(request: RelaySubmission, options: RelayClientOptions = {}): Promise<RelayJob> {
  assertChainId(request.chainId);
  const body = JSON.stringify(relaySubmissionBody(request));
  return answer(await send('/v1/relay', 'POST', body, options), parseRelayJob);
}

/**
 * The most calls of one quote: the batch limit of the relay (16) less the fee call, which the relay adds itself when
 * it simulates the batch.
 */
export const MAX_RELAY_QUOTE_CALLS = 15;
export const MAX_RELAY_SIMULATE_CALLS = 16;

const EVEN_HEX = /^0x(?:[0-9a-fA-F]{2})*$/;
const UINT256_LIMIT = 1n << 256n;

/** What `POST /v1/quote` asks: the fee of a batch of `calls` paid in `feeToken` (the zero address is the native coin). */
export interface RelayQuoteQuery {
  chainId: number;
  evmAddress: Address;
  /** 1 to 15 calls, without the fee call. */
  calls: readonly BatchCall[];
  feeToken: Address;
  /** Whether the batch carries the EIP-7702 authorization. Without it, the relay reads the chain. */
  authorization?: boolean;
  /** Optional Calibur nonce key (`0n` for Burner Shield). Defaults to `RELAY_NONCE_KEY`. */
  nonceKey?: bigint;
}

/** The JSON body of `POST /v1/quote`. */
export interface RelayQuoteBody {
  chainId: number;
  evmAddress: Address;
  calls: RelayCallBody[];
  feeToken: Address;
  authorization?: boolean;
  nonceKey?: string;
}

export interface RelaySimulateQuery {
  chainId: number;
  evmAddress: Address;
  calls: readonly BatchCall[];
}

/**
 * One call of a quote in lower case, as the vault takes it: a target that is not the zero address and not the relay
 * address itself, a uint256 value and whole bytes of calldata. Throws a `TypeError` for another call.
 */
function quoteCallBody(call: BatchCall, evmAddress: Address): RelayCallBody {
  const to = lowerAddress(call.to);
  if (to === null || to === zeroAddress || to === evmAddress) throw new TypeError('relay: a call target is not valid');
  if (call.value < 0n || call.value >= UINT256_LIMIT) throw new TypeError('relay: a call value is not valid');
  if (!EVEN_HEX.test(call.data)) throw new TypeError('relay: the calldata is not hex bytes');
  return { to, value: call.value.toString(), data: `0x${call.data.slice(2).toLowerCase()}` };
}

/**
 * The body of `POST /v1/quote`: addresses and calldata in lower case, call values as decimal strings. Throws a
 * `TypeError` for a bad chain id, address, fee token or call, and for no call or more than 7 calls.
 */
export function relayQuoteBody(query: RelayQuoteQuery): RelayQuoteBody {
  assertChainId(query.chainId);
  const evmAddress = lowerAddress(query.evmAddress);
  if (evmAddress === null) throw new TypeError('relay: the address is not valid');
  const feeToken = lowerAddress(query.feeToken);
  if (feeToken === null) throw new TypeError('relay: the fee token is not valid');
  if (query.calls.length === 0 || query.calls.length > MAX_RELAY_QUOTE_CALLS) {
    throw new TypeError(`relay: a quote takes 1 to ${MAX_RELAY_QUOTE_CALLS} calls`);
  }
  const body: RelayQuoteBody = {
    chainId: query.chainId,
    evmAddress,
    calls: query.calls.map(call => quoteCallBody(call, evmAddress)),
    feeToken
  };
  if (query.authorization !== undefined) body.authorization = query.authorization;
  if (query.nonceKey !== undefined) {
    validateNonceKey(query.nonceKey);
    body.nonceKey = query.nonceKey.toString();
  }
  return body;
}

/** `POST /v1/simulate`: simulate a Calibur batch via `debug_traceCall` (with `eth_call` fallback). */
export async function simulateRelayBatch(
  query: RelaySimulateQuery,
  options: RelayClientOptions = {}
): Promise<RelaySimulationResult> {
  assertChainId(query.chainId);
  const evmAddress = lowerAddress(query.evmAddress);
  if (evmAddress === null) throw new TypeError('relay: the address is not valid');
  if (query.calls.length === 0 || query.calls.length > MAX_RELAY_SIMULATE_CALLS) {
    throw new TypeError(`relay: simulate takes 1 to ${MAX_RELAY_SIMULATE_CALLS} calls`);
  }
  const body = JSON.stringify({
    chainId: query.chainId,
    evmAddress,
    calls: query.calls.map(call => quoteCallBody(call, evmAddress))
  });
  return answer(await send('/v1/simulate', 'POST', body, options), parseRelaySimulation);
}

/**
 * `POST /v1/quote`: the fee that the relay asks now for a batch of the calls paid in the fee token. The relay
 * simulates the calls, signs the quote and does not store it. The caller checks the answer with
 * `assertRelayQuoteMatches` (or uses `quoteRelayFee`, which does). In `sponsor` mode the relay answers
 * `400 fee_not_needed`.
 */
export async function fetchRelayQuote(query: RelayQuoteQuery, options: RelayClientOptions = {}): Promise<RelayQuote> {
  const body = JSON.stringify(relayQuoteBody(query));
  return answer(await send('/v1/quote', 'POST', body, options), parseRelayQuote);
}

/**
 * `POST /v1/estimate`: the fee of a batch of the calls paid in the fee token, before the funds are at the deposit
 * address. The query and its checks are the ones of `fetchRelayQuote`. The relay simulates the calls as the relayer
 * (overriding the fee token's balance slot when detected) and signs nothing, so the answer has no sequence, no expiry
 * and no signature, and the relay never takes it in place of a quote. For tokens with no detectable balance storage
 * slot, the relayer's real balance must still cover the sample amount, else the relay answers `simulation_failed`.
 * The caller checks the answer with `assertRelayEstimateMatches` (or uses `estimateRelayFee`, which does). In
 * `sponsor` mode the relay answers `400 fee_not_needed`.
 */
export async function fetchRelayEstimate(
  query: RelayQuoteQuery,
  options: RelayClientOptions = {}
): Promise<RelayFeeEstimate> {
  const body = JSON.stringify(relayQuoteBody(query));
  return answer(await send('/v1/estimate', 'POST', body, options), parseRelayEstimate);
}

/** What `GET /v1/relay/{id}` reads. `chainId` is optional. */
export interface RelayJobQuery {
  id: Hex;
  chainId?: number;
}

/** `GET /v1/relay/{id}`: the state of a job. An unknown id is a `not_found` `RelayApiError`. */
export async function fetchRelayJob(query: RelayJobQuery, options: RelayClientOptions = {}): Promise<RelayJob> {
  const lower = lowerHash(query.id);
  if (lower === null) throw new TypeError('relay: the relay id is not valid');
  let path = `/v1/relay/${lower}`;
  if (query.chainId !== undefined) {
    assertChainId(query.chainId);
    path = `${path}?${new URLSearchParams({ chainId: String(query.chainId) }).toString()}`;
  }
  return answer(await send(path, 'GET', undefined, options), parseRelayJob);
}
