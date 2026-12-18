// The client of NEAR Intents 1Click (https://1click.chaindefuser.com, a public API with no key) for the gas bridge
// (routes/bridge.ts). It asks for a quote (dry or real) and reads the status of a deposit address.
//
// The rules:
// - The native asset of each chain is pinned here. The Worker never reads the 1Click token list at run time.
// - Each request has a time limit of NEAR_TIMEOUT_MS and does not follow a redirect: a 3xx answer is a failure. The
//   client reads at most NEAR_MAX_BODY_BYTES of an answer.
// - Each answer is checked strictly: an amount is a decimal digit string, an address is 20 bytes of hex, a time parses.
// - A failure is a NearError with a fixed code and a fixed text. No error and no log line holds the text of a 1Click
//   message, a URL or an address of an answer.
import { isRecord } from '../http';
import type { Hex } from '../parse';

export const NEAR_BASE_URL = 'https://1click.chaindefuser.com';
/** The time limit of one 1Click request, in milliseconds. */
export const NEAR_TIMEOUT_MS = 10_000;
/** The most bytes of a 1Click answer that the client reads. A quote is about 2 KiB. */
export const NEAR_MAX_BODY_BYTES = 64 * 1024;

/** The fetch of the 1Click requests. The tests give a fake. */
export type NearFetch = (url: string, init: RequestInit) => Promise<Response>;

export const defaultNearFetch: NearFetch = (url, init) => fetch(url, init);

/** The native coin of a chain, as 1Click names it. */
export interface NearNative {
  /** The 1Click asset id. */
  assetId: string;
  symbol: string;
  decimals: number;
}

/**
 * The native coin of each chain that a gas bridge can use, checked against the live 1Click token list. Arc (5042) has
 * no entry: 1Click does not list it, and its native coin is USDC.
 */
const NEAR_NATIVE: ReadonlyMap<number, NearNative> = new Map([
  [1, { assetId: 'nep141:eth.omft.near', symbol: 'ETH', decimals: 18 }],
  [10, { assetId: 'nep245:v2_1.omni.hot.tg:10_11111111111111111111', symbol: 'ETH', decimals: 18 }],
  [137, { assetId: 'nep141:pol.omdep.near', symbol: 'POL', decimals: 18 }],
  [4663, { assetId: 'nep141:hood.omft.near', symbol: 'ETH', decimals: 18 }],
  [8453, { assetId: 'nep141:base.omft.near', symbol: 'ETH', decimals: 18 }],
  [42161, { assetId: 'nep141:arb.omft.near', symbol: 'ETH', decimals: 18 }]
]);

/** The pinned native coin of the chain, or null when a gas bridge cannot use the chain. */
export function nearNative(chainId: number): NearNative | null {
  return NEAR_NATIVE.get(chainId) ?? null;
}

/**
 * Why a 1Click request failed.
 * - `unavailable`: no answer, a time-out, a redirect, a body that is too large, a 5xx or a 429.
 * - `invalid_response`: an answer that does not have the expected shape.
 * - `no_liquidity`: 1Click has no liquidity for the quote.
 * - `amount_too_low`: 1Click refuses the amount as too low.
 * - `pair_unavailable`: 1Click does not quote the pair now.
 * - `refused`: another refusal of the request (a 4xx).
 * - `not_found`: 1Click knows no deposit with this address (a status read only).
 */
export type NearErrorCode =
  | 'unavailable'
  | 'invalid_response'
  | 'no_liquidity'
  | 'amount_too_low'
  | 'pair_unavailable'
  | 'refused'
  | 'not_found';

const NEAR_ERROR_TEXT: Readonly<Record<NearErrorCode, string>> = {
  unavailable: 'NEAR Intents did not answer.',
  invalid_response: 'NEAR Intents gave an answer that the Worker cannot read.',
  no_liquidity: 'NEAR Intents has no liquidity for this bridge now.',
  amount_too_low: 'NEAR Intents refuses an amount this low.',
  pair_unavailable: 'NEAR Intents does not quote this pair now.',
  refused: 'NEAR Intents refused the request.',
  not_found: 'NEAR Intents knows no deposit with this address.'
};

/** A failed 1Click request. The message is a fixed text of its code. */
export class NearError extends Error {
  readonly code: NearErrorCode;

  constructor(code: NearErrorCode) {
    super(NEAR_ERROR_TEXT[code]);
    this.name = 'NearError';
    this.code = code;
  }
}

/** A quote request. The client adds the fixed fields: EXACT_INPUT, and the ORIGIN_CHAIN and DESTINATION_CHAIN types. */
export interface NearQuoteRequest {
  /** True: a quote with no deposit address. False: a real quote, with a deposit address. */
  dry: boolean;
  originAsset: string;
  destinationAsset: string;
  /** In base units of the origin asset. */
  amount: bigint;
  /** The address that gets the output on the destination chain. */
  recipient: Hex;
  /** The address that gets a refund on the origin chain. */
  refundTo: Hex;
  /** The slippage tolerance, in basis points. */
  slippageBps: number;
  /** The funding deadline that the request asks for, in milliseconds. */
  deadlineMs: number;
}

/** The request that 1Click echoes in a quote answer (`quoteRequest`). Addresses are as 1Click gives them. */
export interface NearEchoedRequest {
  dry: boolean;
  swapType: string;
  slippageTolerance: number;
  originAsset: string;
  destinationAsset: string;
  amount: bigint;
  depositType: string;
  refundTo: string;
  refundType: string;
  recipient: string;
  recipientType: string;
}

/** A quote answer that passed the shape checks. */
export interface NearQuote {
  request: NearEchoedRequest;
  amountIn: bigint;
  amountOut: bigint;
  minAmountOut: bigint;
  /** The time that 1Click expects for the delivery, in seconds. */
  timeEstimateSeconds: number;
  /** The deposit address, lower case. Null in a dry quote. */
  depositAddress: Hex | null;
  /** True when the answer has a deposit memo. */
  hasDepositMemo: boolean;
  /** The funding deadline of the quote, in milliseconds. Null when the answer has none (a dry quote). */
  deadlineMs: number | null;
}

/** A status answer that passed the shape checks. */
export interface NearStatus {
  /** The status text of 1Click, for example `PENDING_DEPOSIT`. The caller maps it. */
  status: string;
  /** The deposit address of the quote in the answer, lower case, or null when the answer has none. */
  depositAddress: Hex | null;
  /** The delivered amount, in base units of the destination asset, or null when the answer has none. */
  amountOut: bigint | null;
  /** The hash of the last delivery on the destination chain, or null when the answer has none. */
  destinationTxHash: Hex | null;
}

const AMOUNT = /^[0-9]{1,78}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
/** An ISO 8601 time in UTC, as 1Click gives it, for example `2026-12-18T18:13:33.000Z`. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

function invalid(): NearError {
  return new NearError('invalid_response');
}

function amountOf(value: unknown): bigint {
  if (typeof value !== 'string' || !AMOUNT.test(value)) throw invalid();
  return BigInt(value);
}

function textOf(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) throw invalid();
  return value;
}

function booleanOf(value: unknown): boolean {
  if (typeof value !== 'boolean') throw invalid();
  return value;
}

function countOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalid();
  return value;
}

/** A 20-byte hex address, in lower case. */
function addressOf(value: unknown): Hex {
  if (typeof value !== 'string' || !ADDRESS.test(value)) throw invalid();
  return `0x${value.slice(2).toLowerCase()}`;
}

/** A time in milliseconds. */
function timeOf(value: unknown): number {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) throw invalid();
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw invalid();
  return ms;
}

/** The value, or null when the field is absent or null. */
function optional<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === undefined || value === null ? null : read(value);
}

/** The time as 1Click takes it: ISO 8601 in UTC with milliseconds. */
export function isoTime(ms: number): string {
  return new Date(ms).toISOString();
}

/** The body of an answer, at most NEAR_MAX_BODY_BYTES. A longer body is `unavailable`. */
async function cappedText(response: Response): Promise<string> {
  const declared = Number(response.headers.get('Content-Length') ?? '0');
  if (Number.isFinite(declared) && declared > NEAR_MAX_BODY_BYTES) throw new NearError('unavailable');
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > NEAR_MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new NearError('unavailable');
    }
    text += decoder.decode(part.value, { stream: true });
  }
  return text + decoder.decode();
}

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The code of a 4xx answer. The client reads the 1Click `message` only to select a fixed code, and never passes the
 * text on.
 */
function refusalOf(status: number, body: unknown): NearErrorCode {
  if (status === 404) return 'not_found';
  if (status === 429) return 'unavailable';
  const message = isRecord(body) && typeof body.message === 'string' ? body.message : '';
  switch (true) {
    case /no liquidity/i.test(message):
      return 'no_liquidity';
    case /amount/i.test(message) && /too low|too small|at least|minimum/i.test(message):
      return 'amount_too_low';
    case /not available|not supported|unsupported/i.test(message):
      return 'pair_unavailable';
    default:
      return 'refused';
  }
}

/** Send one request and return its JSON answer. Every failure is a NearError. */
async function request(fetcher: NearFetch, path: string, init: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(`${NEAR_BASE_URL}${path}`, {
      ...init,
      // The Workers runtime refuses `redirect: 'error'`. With `manual`, a redirect is a 3xx answer, which fails below.
      redirect: 'manual',
      signal: AbortSignal.timeout(NEAR_TIMEOUT_MS)
    });
  } catch {
    throw new NearError('unavailable');
  }
  let text: string;
  try {
    text = await cappedText(response);
  } catch (error) {
    if (error instanceof NearError) throw error;
    throw new NearError('unavailable');
  }
  const body = jsonOf(text);
  switch (true) {
    case response.status >= 200 && response.status < 300:
      if (body === null) throw invalid();
      return body;
    case response.status >= 400 && response.status < 500:
      throw new NearError(refusalOf(response.status, body));
    default:
      // A 3xx (a redirect that the client does not follow), a 5xx, or another status.
      throw new NearError('unavailable');
  }
}

function echoedRequestOf(value: unknown): NearEchoedRequest {
  if (!isRecord(value)) throw invalid();
  return {
    dry: booleanOf(value.dry),
    swapType: textOf(value.swapType),
    slippageTolerance: countOf(value.slippageTolerance),
    originAsset: textOf(value.originAsset),
    destinationAsset: textOf(value.destinationAsset),
    amount: amountOf(value.amount),
    depositType: textOf(value.depositType),
    refundTo: textOf(value.refundTo),
    refundType: textOf(value.refundType),
    recipient: textOf(value.recipient),
    recipientType: textOf(value.recipientType)
  };
}

/** Check the shape of a quote answer. */
export function parseQuote(body: unknown): NearQuote {
  if (!isRecord(body) || !isRecord(body.quote)) throw invalid();
  const { quote } = body;
  // The time of the answer must parse, also when the Worker does not use it.
  timeOf(body.timestamp);
  const request = echoedRequestOf(body.quoteRequest);
  if (isRecord(body.quoteRequest)) timeOf(body.quoteRequest.deadline);
  const memo = quote.depositMemo;
  if (memo !== undefined && memo !== null && typeof memo !== 'string') throw invalid();
  return {
    request,
    amountIn: amountOf(quote.amountIn),
    amountOut: amountOf(quote.amountOut),
    minAmountOut: amountOf(quote.minAmountOut),
    timeEstimateSeconds: countOf(quote.timeEstimate),
    depositAddress: optional(quote.depositAddress, addressOf),
    hasDepositMemo: typeof memo === 'string' && memo.length > 0,
    deadlineMs: optional(quote.deadline, timeOf)
  };
}

/** Ask 1Click for a quote. A dry quote has no deposit address and commits to nothing. */
export async function nearQuote(fetcher: NearFetch, quote: NearQuoteRequest): Promise<NearQuote> {
  const body = {
    dry: quote.dry,
    swapType: 'EXACT_INPUT',
    slippageTolerance: quote.slippageBps,
    originAsset: quote.originAsset,
    depositType: 'ORIGIN_CHAIN',
    destinationAsset: quote.destinationAsset,
    amount: quote.amount.toString(),
    refundTo: quote.refundTo,
    refundType: 'ORIGIN_CHAIN',
    recipient: quote.recipient,
    recipientType: 'DESTINATION_CHAIN',
    deadline: isoTime(quote.deadlineMs)
  };
  const answer = await request(fetcher, '/v0/quote', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body)
  });
  return parseQuote(answer);
}

/** The hash of the last delivery of the answer on the destination chain, or null. */
function destinationHashOf(value: unknown): Hex | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) throw invalid();
  const last: unknown = value[value.length - 1];
  if (last === undefined) return null;
  if (!isRecord(last) || typeof last.hash !== 'string') throw invalid();
  // A hash of another form (not an EVM transaction) gives no link.
  return TX_HASH.test(last.hash) ? `0x${last.hash.slice(2).toLowerCase()}` : null;
}

/** Check the shape of a status answer. */
export function parseStatus(body: unknown): NearStatus {
  if (!isRecord(body)) throw invalid();
  const status = textOf(body.status);
  const details = body.swapDetails;
  if (details !== undefined && details !== null && !isRecord(details)) throw invalid();
  const quoteResponse = body.quoteResponse;
  const quote = isRecord(quoteResponse) && isRecord(quoteResponse.quote) ? quoteResponse.quote : null;
  // An amount of another form than base units gives no amount, not a failure: the state is still readable.
  const amountOut = isRecord(details) ? details.amountOut : undefined;
  return {
    status,
    depositAddress: quote === null ? null : optional(quote.depositAddress, addressOf),
    amountOut: typeof amountOut === 'string' && AMOUNT.test(amountOut) ? BigInt(amountOut) : null,
    destinationTxHash: isRecord(details) ? destinationHashOf(details.destinationChainTxHashes) : null
  };
}

/** Read the status of a deposit address at 1Click. */
export async function nearStatus(fetcher: NearFetch, depositAddress: Hex): Promise<NearStatus> {
  const query = new URLSearchParams({ depositAddress });
  const answer = await request(fetcher, `/v0/status?${query.toString()}`, {
    method: 'GET',
    headers: { Accept: 'application/json' }
  });
  return parseStatus(answer);
}
