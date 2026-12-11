/**
 * @jest-environment node
 */
import { zeroHash } from 'viem';

import {
  RelayApiError,
  RelayMismatchError,
  RelayRefusedError,
  RelayStillPendingError,
  RelayUnavailableError,
  RelayUnknownOutcomeError,
  type RelayErrorCode,
  type RelayUnavailableReason
} from './errors';
import {
  createRelayRetrySeries,
  passingRelayFailureOf,
  RELAY_RETRY_ATTEMPTS,
  RELAY_RETRY_MAX_RETRY_AFTER_MS,
  relayBackoffMs,
  relayRetryDelayMs,
  relayServiceErrorOf
} from './retry';

const JOB = { chainId: 8453, id: zeroHash, deadline: 0 };
const unfunded = new RelayApiError('relayer_unfunded', 503, 'The relayer cannot pay the gas now.');

describe('relayBackoffMs', () => {
  it('doubles from 5 s up to 60 s', () => {
    const delays = Array.from({ length: RELAY_RETRY_ATTEMPTS - 1 }, (_, index) => relayBackoffMs(index + 1));
    expect(delays).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000, 60_000, 60_000]);
    expect(delays.reduce((sum, delay) => sum + delay, 0)).toBe(375_000);
  });
});

describe('relayServiceErrorOf', () => {
  it('finds a relay service error in a cause chain, whether or not it can pass with time', () => {
    const refused = new RelayApiError('target_not_allowed', 400, 'no');
    expect(relayServiceErrorOf(refused)).toBe(refused);
    expect(relayServiceErrorOf(new Error('the quote failed', { cause: new Error('viem', { cause: unfunded }) }))).toBe(
      unfunded
    );
    const down = new RelayUnavailableError('not_configured', 'no base URL');
    expect(relayServiceErrorOf(new Error('the quote failed', { cause: down }))).toBe(down);
  });

  it('finds none in an error that is not of the relay service, and behind a job that can still execute', () => {
    expect(relayServiceErrorOf(new Error('the RPC read failed'))).toBeUndefined();
    expect(relayServiceErrorOf(undefined)).toBeUndefined();
    expect(relayServiceErrorOf(new RelayUnknownOutcomeError(JOB, unfunded))).toBeUndefined();
  });
});

describe('passingRelayFailureOf', () => {
  it.each<[RelayErrorCode, number]>([
    ['relayer_unfunded', 503],
    ['busy', 409],
    ['rate_limited', 429],
    ['rpc_unavailable', 502],
    ['service_unavailable', 503],
    ['price_unavailable', 503],
    ['internal_error', 500],
    ['unknown_error', 429],
    ['unknown_error', 504]
  ])('takes %s (%d) as a failure that can pass with time', (code, status) => {
    const error = new RelayApiError(code, status, 'later');
    expect(passingRelayFailureOf(error)).toBe(error);
  });

  it.each<[RelayErrorCode, number]>([
    ['bad_signature', 400],
    ['target_not_allowed', 400],
    ['unsupported_chain', 400],
    ['invalid_request', 400],
    ['origin_not_allowed', 403],
    ['fee_too_low', 400],
    ['invalid_fee_quote', 400],
    ['fee_token_not_accepted', 400],
    ['fee_not_needed', 400],
    ['stale_request', 409],
    ['simulation_failed', 409],
    ['not_found', 404],
    ['method_not_allowed', 405],
    ['payload_too_large', 413],
    ['not_implemented', 501],
    ['unknown_error', 400]
  ])('takes %s (%d) as a failure that cannot pass with time', (code, status) => {
    expect(passingRelayFailureOf(new RelayApiError(code, status, 'no'))).toBeUndefined();
  });

  const lostAnswers: RelayUnavailableReason[] = ['network', 'timeout', 'bad_response'];
  it.each(lostAnswers)('takes an answer that is lost (%s) as passing', reason => {
    const error = new RelayUnavailableError(reason, 'down');
    expect(passingRelayFailureOf(error)).toBe(error);
  });

  it('does not take a missing base URL as passing', () => {
    expect(passingRelayFailureOf(new RelayUnavailableError('not_configured', 'off'))).toBeUndefined();
  });

  it.each([
    ['a refusal of the wallet', new RelayRefusedError('quote-expired')],
    ['an answer that the wallet does not trust', new RelayMismatchError('another job')],
    ['an error of another kind', new Error('plain')],
    ['a value that is not an error', 'relayer_unfunded']
  ])('does not take %s as passing', (_name, error) => {
    expect(passingRelayFailureOf(error)).toBeUndefined();
  });

  it('finds the relay error in the cause chain of a wrapper', () => {
    const wrapped = new Error('An unknown RPC error occurred.', { cause: new Error('relay', { cause: unfunded }) });
    expect(passingRelayFailureOf(wrapped)).toBe(unfunded);
  });

  it.each([
    ['RelayUnknownOutcomeError', new RelayUnknownOutcomeError(JOB, unfunded)],
    ['RelayStillPendingError', Object.assign(new RelayStillPendingError(JOB, zeroHash), { cause: unfunded })]
  ])('stops at a job that can still execute (%s): its cause tells nothing about a new try', (_name, open) => {
    expect(passingRelayFailureOf(open)).toBeUndefined();
    expect(passingRelayFailureOf(new Error('wrapper', { cause: open }))).toBeUndefined();
  });

  it('stops at a cause chain that loops', () => {
    const first = new Error('first');
    const second = new Error('second', { cause: first });
    Object.assign(first, { cause: second });
    expect(passingRelayFailureOf(first)).toBeUndefined();
  });
});

describe('relayRetryDelayMs', () => {
  it('gives the backoff for each retry of the series and null after the last try', () => {
    for (let retry = 1; retry < RELAY_RETRY_ATTEMPTS; retry += 1) {
      expect(relayRetryDelayMs(retry, unfunded)).toBe(relayBackoffMs(retry));
    }
    expect(relayRetryDelayMs(RELAY_RETRY_ATTEMPTS, unfunded)).toBeNull();
  });

  it.each([0, -1, 1.5, Number.NaN])('gives null for retry %p', retry => {
    expect(relayRetryDelayMs(retry, unfunded)).toBeNull();
  });

  it('gives null for a failure that cannot pass with time', () => {
    expect(relayRetryDelayMs(1, new RelayApiError('bad_signature', 400, 'no'))).toBeNull();
  });

  it('never waits less than the retryAfter of the relay', () => {
    expect(relayRetryDelayMs(1, new RelayApiError('rate_limited', 429, 'slow', 20))).toBe(20_000);
    expect(relayRetryDelayMs(6, new RelayApiError('rate_limited', 429, 'slow', 20))).toBe(60_000);
  });

  it('ends the series when the relay asks for a wait longer than the limit', () => {
    const limitSeconds = RELAY_RETRY_MAX_RETRY_AFTER_MS / 1000;
    expect(relayRetryDelayMs(1, new RelayApiError('rate_limited', 429, 'slow', limitSeconds))).toBe(300_000);
    expect(relayRetryDelayMs(1, new RelayApiError('rate_limited', 429, 'slow', limitSeconds + 1))).toBeNull();
  });
});

describe('createRelayRetrySeries', () => {
  it('gives 9 waits for a series of 10 tries, then null', () => {
    const series = createRelayRetrySeries();
    const delays = Array.from({ length: RELAY_RETRY_ATTEMPTS }, () => series.next(unfunded));
    expect(delays).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000, 60_000, 60_000, null]);
  });

  it('does not count a failure that cannot pass with time as a try', () => {
    const series = createRelayRetrySeries();
    expect(series.next(new Error('plain'))).toBeNull();
    expect(series.next(unfunded)).toBe(5_000);
  });
});
