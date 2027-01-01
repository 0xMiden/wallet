/** What the engine does after an error: try again later, try a few times, ask the user again, or stop. */
import { APIError } from '@epoch-protocol/epoch-intents-sdk';
import { BaseError, HttpRequestError, RpcRequestError, TimeoutError } from 'viem';

import {
  RelayApiError,
  RelayExpiredError,
  RelayMismatchError,
  RelayNotSubmittedError,
  RelayRefusedError,
  RelayRevertedError,
  RelayUnavailableError
} from 'lib/evm-relay/errors';
import { passingRelayFailureOf, relayBackoffMs, relayServiceErrorOf } from 'lib/evm-relay/retry';
import { BridgeConfigUnavailableError } from 'lib/remote-config/values';

import { BorrowQuoteError } from './quote';
import type { BorrowOperationRecord } from './record';

/** A chain read that gave no answer. The read is done again later. */
export class BorrowReadError extends Error {
  constructor(what: string) {
    super(`borrow: ${what} cannot be read now`);
    this.name = 'BorrowReadError';
  }
}

/** A condition that time changes, for example a price that is bad now. */
export class BorrowWaitError extends Error {
  constructor(message: string) {
    super(`borrow: ${message}`);
    this.name = 'BorrowWaitError';
  }
}

/**
 * - `wait`: it can pass with time. Try again with backoff, for as long as it takes.
 * - `few`: the batch changed nothing, and a new quote can pass. Try a few times, then stop.
 * - `fee`: the fee is above the reviewed limit. The user reviews again.
 * - `sale`: Aave does not let one batch sell so much ETH. The user reviews a smaller amount.
 * - `stop`: keep the record and do nothing more.
 */
export type BorrowFailure = 'wait' | 'few' | 'fee' | 'sale' | 'stop';

/** The tries of a `few` failure. */
export const FEW_TRIES = 3;

/** The fields of an operation that count failures, as they are after a success. */
export const BORROW_BACKOFF_RESET = {
  attempts: undefined,
  tries: undefined,
  retryAt: undefined,
  error: undefined
} satisfies Partial<BorrowOperationRecord>;

const MAX_CAUSE_LINKS = 16;
/** After this many failures, the wallet asks only every ten minutes. */
const MANY_FAILURES = 20;
const LONG_WAIT_MS = 10 * 60_000;

/** The error and its causes, the error first. */
export function causesOf(error: unknown): unknown[] {
  const links: unknown[] = [];
  let link: unknown = error;
  while (link !== null && typeof link === 'object' && !links.includes(link) && links.length < MAX_CAUSE_LINKS) {
    links.push(link);
    link = Reflect.get(link, 'cause');
  }
  return links;
}

const isPassingStatus = (status: number | undefined) => status === undefined || status === 429 || status >= 500;

/** True when Epoch itself said no. No answer, and an answer of a broken service, are not a refusal. */
export const isEpochAnswerNo = (error: unknown): boolean =>
  causesOf(error).some(link => link instanceof APIError && !isPassingStatus(link.status));

function relayFailure(error: RelayApiError | RelayUnavailableError): BorrowFailure {
  if (passingRelayFailureOf(error) !== undefined) return 'wait';
  if (error instanceof RelayUnavailableError) return 'wait';
  switch (error.code) {
    // The rules of the relay can come later than the wallet.
    case 'target_not_allowed':
    case 'unsupported_chain':
      return 'wait';
    case 'stale_request':
    case 'simulation_failed':
    case 'fee_too_low':
    case 'invalid_fee_quote':
      return 'few';
    default:
      return 'stop';
  }
}

/** True when a quote ended before the signature of its batch. Nothing was posted, so a new batch can start at once. */
export const isQuoteOver = (error: unknown): boolean =>
  causesOf(error).some(link => link instanceof RelayRefusedError && link.reason === 'quote-expired');

function refusedFailure({ reason }: RelayRefusedError): BorrowFailure {
  switch (reason) {
    case 'fee-not-accepted':
      return 'fee';
    case 'quote-expired':
    case 'target-not-allowed':
    case 'recovery-not-sponsored':
    case 'fee-price-unavailable':
    case 'no-fee':
      return 'wait';
    default:
      return 'stop';
  }
}

function linkFailure(link: unknown): BorrowFailure | undefined {
  switch (true) {
    case link instanceof BorrowReadError:
    case link instanceof BorrowWaitError:
    case link instanceof BridgeConfigUnavailableError:
    case link instanceof HttpRequestError:
    case link instanceof RpcRequestError:
    case link instanceof TimeoutError:
      return 'wait';
    case link instanceof RelayRefusedError:
      return refusedFailure(link);
    case link instanceof RelayRevertedError:
      return 'few';
    // Nothing was mined, and the deadline of the batch is over. A batch with a new quote can pass.
    case link instanceof RelayExpiredError:
    case link instanceof RelayNotSubmittedError:
      return 'wait';
    case link instanceof RelayMismatchError:
      return 'stop';
    case link instanceof APIError:
      return isPassingStatus(link.status) ? 'wait' : 'few';
    default:
      return undefined;
  }
}

/**
 * The vault signs only the calls that a loan needs. `epoch-unavailable` passes with time. Any other reason is a fault in
 * the batch, and the same batch would fail again.
 */
function vaultRefusal(error: unknown): BorrowFailure | undefined {
  const text = causesOf(error).find(link => link instanceof Error && link.message.includes('Borrow signature refused'));
  if (!(text instanceof Error)) return undefined;
  return text.message.includes('epoch-unavailable') ? 'wait' : 'stop';
}

/** Every code of a quote is here, so a new one is a type error. Undefined: the cause of the error decides. */
const QUOTE_FAILURES: Record<BorrowQuoteError['code'], BorrowFailure | undefined> = {
  'fee-too-high': 'fee',
  'above-sale-limit': 'sale',
  'above-fast-limit': 'stop',
  'below-minimum': 'stop',
  'no-route': undefined,
  unavailable: undefined
};

export function borrowFailureOf(error: unknown): BorrowFailure {
  const refused = vaultRefusal(error);
  if (refused !== undefined) return refused;
  const quote = error instanceof BorrowQuoteError ? QUOTE_FAILURES[error.code] : undefined;
  if (quote !== undefined) return quote;
  const service = relayServiceErrorOf(error);
  if (service !== undefined) return relayFailure(service);
  const known = causesOf(error)
    .map(linkFailure)
    .find(failure => failure !== undefined);
  if (known !== undefined) return known;
  switch (true) {
    // A quote with no known cause: a bridge service that failed in its own way.
    case error instanceof BorrowQuoteError:
    case error instanceof BaseError:
      return 'wait';
    // `fetch` gives a `TypeError` when the network fails. Any other one is a batch that cannot be built.
    case error instanceof TypeError:
      return /fetch|network|load failed/i.test(error.message) ? 'wait' : 'stop';
    default:
      return 'few';
  }
}

/** The wait before the next try after `failures` failures in a row. */
export const borrowBackoffMs = (failures: number): number =>
  failures > MANY_FAILURES ? LONG_WAIT_MS : relayBackoffMs(Math.max(1, failures));

/**
 * True when the error proves that the relay will not execute the batch: it refused the batch, or the batch ended with
 * no effect. Any other error leaves the job open, and the wallet reads it again.
 */
export const isBatchOver = (error: unknown): boolean =>
  error instanceof RelayApiError ||
  error instanceof RelayRefusedError ||
  error instanceof RelayRevertedError ||
  error instanceof RelayExpiredError ||
  error instanceof RelayNotSubmittedError;
