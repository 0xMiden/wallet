/**
 * @jest-environment node
 */
import { encodeFunctionData, erc20Abi, type Address, type Hash, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { planRelaySignature } from 'lib/miden/relay-key/sign-rules';
import type { RelaySignRequest, RelaySignResult } from 'lib/shared/types';

import {
  RELAY_NONCE_KEY,
  STANDARD_NONCE_KEY,
  batchDigest,
  batchNonceOf,
  buildFeeCall,
  recoverBatchSigner,
  type BatchCall
} from './batch';
import type { RelayAccountQuery, RelayJobQuery } from './client';
import {
  RelayApiError,
  RelayExpiredError,
  RelayMismatchError,
  RelayNotSubmittedError,
  RelayRefusedError,
  RelayRevertedError,
  RelayStillPendingError,
  RelayUnavailableError,
  RelayUnknownOutcomeError,
  relayErrorAction,
  type RelayErrorCode
} from './errors';
import type { RelayReviewedFee } from './guards';
import { watchOpenRelayJobs } from './open-jobs';
import { parseRelayError } from './parse';
import {
  MAX_RELAY_BATCH_CALLS,
  RELAY_DEADLINE_SECONDS,
  RELAY_MIN_DEADLINE_SECONDS,
  RELAY_POLL_MS,
  RELAY_RESUME_GRACE_SECONDS,
  RELAY_WAIT_MS,
  createRelaySubmitter,
  type RelayJobRef,
  type RelaySubmitOptions,
  type RelaySubmitter,
  type RelaySubmitterOptions
} from './submit';
import {
  CHAIN,
  EXECUTOR,
  FEE_RECIPIENT,
  NATIVE,
  NATIVE_VALUE,
  QUOTE_PROOF,
  SALT,
  USDC,
  USDC_VALUE,
  upperHex
} from './testing';
import type { RelayAccount, RelayJob, RelayJobState, RelaySubmission } from './types';

// Any key works: the relay key is the key of the relay address, so the signatures recover to RELAY.
const relayKey = privateKeyToAccount('0x1772fe91fd5a0e606a5fed77763cffebdf7d0a44f86be481c60319286db10e6f');
const RELAY: Address = `0x${relayKey.address.slice(2).toLowerCase()}`;
const TARGET: Address = '0x528e26b25a34a4a5d0dbda1d57d318153d2ed582';
const OTHER_JOB: Hex = `0x${'0b'.repeat(32)}`;
const START_MS = 1_800_000_000_000;
const START_SECONDS = START_MS / 1000;
const DEADLINE = START_SECONDS + RELAY_DEADLINE_SECONDS;
const hashOf = (byte: string): Hash => `0x${byte.repeat(32)}`;
const USDC_FEE: RelayReviewedFee = { token: USDC, amount: 1000n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF };

function relayAccount(overrides: Partial<RelayAccount> = {}): RelayAccount {
  return {
    chainId: CHAIN.chainId,
    address: RELAY,
    mode: 'sponsor',
    executor: EXECUTOR,
    feeRecipient: null,
    needsAuthorization: false,
    authorizationNonce: 0,
    salt: SALT,
    sequence: 3n,
    feeTokens: [],
    allowedTargets: null,
    balances: [],
    relayerFunded: null,
    ...overrides
  };
}

/** A `deduct` account that takes a fee in the native coin and in USDC. */
function deductAccount(overrides: Partial<RelayAccount> = {}): RelayAccount {
  return relayAccount({ mode: 'deduct', feeRecipient: FEE_RECIPIENT, feeTokens: [NATIVE, USDC], ...overrides });
}

/** The digest of a submission, as the relay computes the job id. */
function digestOf(submission: RelaySubmission): Hex {
  const { chainId, evmAddress, batchNonce, salt, deadline, calls } = submission;
  return batchDigest(CHAIN.calibur, { chainId, evmAddress, executor: EXECUTOR, batchNonce, salt, deadline }, calls);
}

type JobAnswer = RelayJobState | RelayJob | Error;

interface Harness {
  submitter: RelaySubmitter;
  options: RelaySubmitterOptions;
  accounts: (RelayAccount | Error)[];
  posts: JobAnswer[];
  jobs: JobAnswer[];
  submissions: RelaySubmission[];
  signRequests: RelaySignRequest[];
  accountQueries: RelayAccountQuery[];
  jobQueries: RelayJobQuery[];
  sleeps: number[];
  /** Every service call, signature and hook in order. */
  events: string[];
  clock: { ms: number };
}

/** The next answer of a list: each answer once, the last one for every later call. */
function next<T>(answers: T[]): T {
  const answer = answers.length > 1 ? answers.shift() : answers[0];
  if (answer === undefined) throw new Error('no answer');
  return answer;
}

function jobOf(answer: JobAnswer, id: Hex, hash: Hash): RelayJob {
  if (answer instanceof Error) throw answer;
  return typeof answer === 'string' ? { id, state: answer, txHash: hash } : answer;
}

/**
 * A submitter over stub services. The stub relay answers each submission with a job whose id is its digest; the stub
 * backend signs under the real vault rule (`planRelaySignature`) with the relay key.
 */
function harness(extra: Partial<RelaySubmitterOptions> = {}): Harness {
  const clock = { ms: START_MS };
  const state: Omit<Harness, 'submitter' | 'options'> = {
    accounts: [relayAccount()],
    posts: ['succeeded'],
    jobs: [],
    submissions: [],
    signRequests: [],
    accountQueries: [],
    jobQueries: [],
    sleeps: [],
    events: [],
    clock
  };
  const options: RelaySubmitterOptions = {
    chain: CHAIN,
    address: RELAY,
    sign: async (request: RelaySignRequest): Promise<RelaySignResult> => {
      state.signRequests.push(request);
      state.events.push(`sign:${request.op}`);
      const plan = planRelaySignature(request, {
        relayAddress: RELAY,
        chain: CHAIN,
        nowSeconds: Math.floor(clock.ms / 1000)
      });
      const signature = await relayKey.sign({ hash: plan.digest });
      switch (plan.op) {
        case 'authorization': {
          const r: Hex = `0x${signature.slice(2, 66)}`;
          const s: Hex = `0x${signature.slice(66, 130)}`;
          return { op: 'authorization', authorization: { ...plan.authorization, r, s, yParity: 0 } };
        }
        case 'batch':
          return { op: 'batch', digest: plan.digest, signature };
      }
    },
    fetchAccount: async query => {
      state.accountQueries.push(query);
      state.events.push('account');
      const answer = next(state.accounts);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    postRelay: async submission => {
      state.submissions.push(submission);
      state.events.push('post');
      return jobOf(next(state.posts), digestOf(submission), hashOf('a1'));
    },
    fetchJob: async query => {
      state.jobQueries.push(query);
      state.events.push(`job:${query.id === OTHER_JOB ? 'other' : 'own'}`);
      return jobOf(next(state.jobs), query.id, hashOf('f1'));
    },
    now: () => clock.ms,
    sleep: async ms => {
      state.sleeps.push(ms);
      clock.ms += ms;
    },
    ...extra
  };
  // The stubs read `state`, so a test changes their answers through the returned object.
  return Object.assign(state, { options, submitter: createRelaySubmitter(options) });
}

/** Submit options whose hooks write to the event log; `onJob` also keeps each job. */
function hooks(h: Harness, extra: RelaySubmitOptions = {}): RelaySubmitOptions & { refs: RelayJobRef[] } {
  const refs: RelayJobRef[] = [];
  return {
    refs,
    beforeSign: async () => {
      h.events.push('beforeSign');
    },
    onJob: async job => {
      refs.push(job);
      h.events.push('onJob');
    },
    ...extra
  };
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a failure');
    },
    (error: unknown) => error
  );
}

const CALL: BatchCall = { to: TARGET, value: 0n, data: '0xcafe0001' };
const APPROVE: BatchCall = {
  to: USDC,
  value: 0n,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [TARGET, 5n] })
};

function submitted(h: Harness, index = 0): RelaySubmission {
  const submission = h.submissions[index];
  if (submission === undefined) throw new Error(`no submission ${index}`);
  return submission;
}

function refOf(h: Harness, index = 0): RelayJobRef {
  return { chainId: CHAIN.chainId, id: digestOf(submitted(h, index)), deadline: Number(submitted(h, index).deadline) };
}

describe('createRelaySubmitter', () => {
  it('refuses a relay address that is not an address', () => {
    expect(() => createRelaySubmitter({ ...harness().options, address: '0x12' })).toThrow(TypeError);
  });

  it('keeps the chain and the relay address in lower case', () => {
    const { submitter } = harness({ address: upperHex(RELAY) });
    expect(submitter.address).toBe(RELAY);
    expect(submitter.chainId).toBe(CHAIN.chainId);
  });
});

describe('submit', () => {
  it('relays the calls in sponsor mode and gives the id and the final hash', async () => {
    const h = harness();
    h.posts = ['pending'];
    h.jobs = ['pending', 'succeeded'];

    const result = await h.submitter.submit([APPROVE, CALL]);

    const submission = submitted(h);
    expect(result).toEqual({ id: digestOf(submission), hash: hashOf('f1') });
    expect(h.sleeps).toEqual([RELAY_POLL_MS, RELAY_POLL_MS]);
    expect(submission.calls).toEqual([APPROVE, CALL]);
    expect(submission).toMatchObject({
      chainId: CHAIN.chainId,
      evmAddress: RELAY,
      batchNonce: batchNonceOf(3n),
      salt: SALT,
      deadline: BigInt(DEADLINE)
    });
    expect(submission.authorization).toBeUndefined();
    expect(h.accountQueries).toEqual([{ chainId: CHAIN.chainId, address: RELAY }]);
    expect(h.jobQueries).toEqual([
      { id: digestOf(submission), chainId: CHAIN.chainId },
      { id: digestOf(submission), chainId: CHAIN.chainId }
    ]);
    const envelope = { ...submission, executor: EXECUTOR };
    expect(await recoverBatchSigner(CHAIN.calibur, envelope, submission.calls, submission.signature)).toBe(
      relayKey.address
    );
  });

  it('gives the hash at once when the relay answers succeeded', async () => {
    const h = harness();
    expect(await h.submitter.submit([CALL])).toEqual({ id: digestOf(submitted(h)), hash: hashOf('a1') });
    expect(h.sleeps).toEqual([]);
  });

  it('reads, checks, signs, records the job and only then posts', async () => {
    const h = harness();
    h.accounts = [relayAccount({ needsAuthorization: true, authorizationNonce: 4 })];
    const options = hooks(h);
    await h.submitter.submit([CALL], options);
    expect(h.events).toEqual([
      'account',
      'beforeSign',
      'sign:authorization',
      'beforeSign',
      'sign:batch',
      'onJob',
      'post'
    ]);
    expect(options.refs).toEqual([refOf(h)]);
    expect(options.refs[0]?.deadline).toBe(DEADLINE);
  });

  it('checks the review again after the authorization, and signs no batch when it no longer holds', async () => {
    const h = harness();
    h.accounts = [relayAccount({ needsAuthorization: true, authorizationNonce: 4 })];
    const stop = new Error('the quote expired');
    let checks = 0;
    const beforeSign = async () => {
      checks += 1;
      if (checks === 2) throw stop;
    };
    expect(await failure(h.submitter.submit([CALL], { beforeSign }))).toBe(stop);
    expect(h.signRequests.map(request => request.op)).toEqual(['authorization']);
    expect(h.submissions).toHaveLength(0);
  });

  it('signs nothing when beforeSign throws', async () => {
    const h = harness();
    const stop = new Error('the quote expired');
    const error = await failure(h.submitter.submit([CALL], hooks(h, { beforeSign: () => Promise.reject(stop) })));
    expect(error).toBe(stop);
    expect(h.signRequests).toHaveLength(0);
    expect(h.submissions).toHaveLength(0);
  });

  describe('with a deadline of the caller', () => {
    it('signs, posts and records the earlier time', async () => {
      for (const left of [RELAY_MIN_DEADLINE_SECONDS, 600, RELAY_DEADLINE_SECONDS]) {
        const h = harness();
        const options = hooks(h, { deadline: START_SECONDS + left });
        await h.submitter.submit([CALL], options);
        expect(h.signRequests).toMatchObject([{ op: 'batch', deadline: START_SECONDS + left }]);
        expect(submitted(h).deadline).toBe(BigInt(START_SECONDS + left));
        // The job id is the digest of the envelope, so it also commits to this deadline.
        expect(options.refs).toEqual([refOf(h)]);
      }
    });

    it('keeps its own deadline when the one of the caller is later', async () => {
      const h = harness();
      const options = hooks(h, { deadline: DEADLINE + 1 });
      await h.submitter.submit([CALL], options);
      expect(submitted(h).deadline).toBe(BigInt(DEADLINE));
      expect(options.refs[0]?.deadline).toBe(DEADLINE);
    });

    it('refuses before the first signature when too little time is left', async () => {
      for (const left of [RELAY_MIN_DEADLINE_SECONDS - 1, 0, -60]) {
        const h = harness();
        h.accounts = [relayAccount({ needsAuthorization: true, authorizationNonce: 4 })];
        const error = await failure(h.submitter.submit([CALL], { deadline: START_SECONDS + left }));
        expect(error).toBeInstanceOf(RelayRefusedError);
        expect(error).toMatchObject({ reason: 'quote-expired' });
        expect(h.signRequests).toHaveLength(0);
        expect(h.submissions).toHaveLength(0);
      }
    });

    it('signs no batch when the time ends during the authorization', async () => {
      const h = harness();
      h.accounts = [relayAccount({ needsAuthorization: true, authorizationNonce: 4 })];
      let checks = 0;
      const beforeSign = async () => {
        checks += 1;
        if (checks === 2) h.clock.ms += 1000;
      };
      const deadline = START_SECONDS + RELAY_MIN_DEADLINE_SECONDS;
      const error = await failure(h.submitter.submit([CALL], { deadline, beforeSign }));
      expect(error).toMatchObject({ reason: 'quote-expired' });
      expect(h.signRequests.map(request => request.op)).toEqual(['authorization']);
      expect(h.submissions).toHaveLength(0);
    });

    it('keeps the deadline on a retry, and refuses a retry that is too late', async () => {
      const unfunded = new RelayApiError('relayer_unfunded', 503, 'The relayer has no gas');
      const h = harness();
      h.posts = [unfunded, 'succeeded'];
      await h.submitter.submit([CALL], { deadline: START_SECONDS + 600 });
      expect(h.submissions.map(submission => submission.deadline)).toEqual([
        BigInt(START_SECONDS + 600),
        BigInt(START_SECONDS + 600)
      ]);

      const late = harness();
      late.posts = [unfunded];
      const error = await failure(
        late.submitter.submit([CALL], { deadline: START_SECONDS + RELAY_MIN_DEADLINE_SECONDS })
      );
      expect(error).toMatchObject({ reason: 'quote-expired' });
      expect(late.submissions).toHaveLength(1);
    });

    it('reports a job that the relay does not know as not submitted after the earlier time', async () => {
      const h = harness();
      const options = hooks(h, { deadline: START_SECONDS + 100 });
      await h.submitter.submit([CALL], options);
      const [ref] = options.refs;
      if (ref === undefined) throw new Error('no job');
      h.jobs = [new RelayApiError('not_found', 404, 'No such job')];
      h.clock.ms = (START_SECONDS + 100 + RELAY_RESUME_GRACE_SECONDS) * 1000;
      expect((await h.submitter.check(ref)).state).toBe('unknown');
      h.clock.ms += 1000;
      expect((await h.submitter.check(ref)).state).toBe('not-submitted');
      expect(await failure(h.submitter.resume(ref))).toBeInstanceOf(RelayNotSubmittedError);
    });

    it('refuses a deadline that is not a whole number before any read', async () => {
      const h = harness();
      for (const deadline of [Number.NaN, Number.POSITIVE_INFINITY, START_SECONDS + 600.5]) {
        expect(await failure(h.submitter.submit([CALL], { deadline }))).toBeInstanceOf(TypeError);
      }
      expect(h.events).toEqual([]);
    });
  });

  it('posts nothing when onJob throws', async () => {
    const h = harness();
    const stop = new Error('the store is full');
    const error = await failure(h.submitter.submit([CALL], hooks(h, { onJob: () => Promise.reject(stop) })));
    expect(error).toBe(stop);
    expect(h.signRequests.map(request => request.op)).toEqual(['batch']);
    expect(h.submissions).toHaveLength(0);
  });

  it('normalizes the case of targets and calldata', async () => {
    const h = harness();
    await h.submitter.submit([{ to: upperHex(TARGET), value: 0n, data: upperHex(CALL.data) }]);
    expect(submitted(h).calls).toEqual([CALL]);
  });

  it.each<[string, BatchCall[]]>([
    ['no calls', []],
    ['the zero target', [{ ...CALL, to: NATIVE }]],
    ['the relay address as the target', [{ ...CALL, to: upperHex(RELAY) }]],
    ['a target that is not an address', [{ ...CALL, to: '0x12' }]],
    ['a negative value', [{ ...CALL, value: -1n }]],
    ['a value of 2^256', [{ ...CALL, value: 1n << 256n }]],
    ['calldata of half a byte', [{ ...CALL, data: '0x123' }]]
  ])('refuses %s with a TypeError and reads nothing', async (_name, calls) => {
    const h = harness();
    expect(await failure(h.submitter.submit(calls))).toBeInstanceOf(TypeError);
    expect(h.accountQueries).toHaveLength(0);
  });

  it('takes 8 calls in sponsor mode under relay-key limit', async () => {
    const h = harness();
    await h.submitter.submit(Array.from({ length: 8 }, () => CALL));
    expect(submitted(h).calls).toHaveLength(8);
  });

  it.each(['succeeds', 'fails'])(
    'runs one relay at a time: the next one reads and signs nothing until the first %s',
    async outcome => {
      let settleFirst: (job: RelayJob | Error) => void = () => undefined;
      const firstPost = new Promise<RelayJob | Error>(resolve => {
        settleFirst = resolve;
      });
      let posts = 0;
      const h: Harness = harness({
        postRelay: async submission => {
          h.submissions.push(submission);
          posts += 1;
          const answer = posts === 1 ? await firstPost : null;
          if (answer instanceof Error) throw answer;
          return answer ?? { id: digestOf(submission), state: 'succeeded', txHash: hashOf('a1') };
        }
      });
      const first = h.submitter.submit([CALL]).then(
        result => result,
        (error: unknown) => error
      );
      const second = h.submitter.submit([APPROVE]);
      while (h.submissions.length === 0) await new Promise(resolve => setTimeout(resolve, 0));
      for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setTimeout(resolve, 0));
      // The first relay is held at its POST: the second has not read the account or asked for a signature.
      expect(h.accountQueries).toHaveLength(1);
      expect(h.signRequests).toHaveLength(1);
      settleFirst(
        outcome === 'succeeds'
          ? { id: digestOf(submitted(h)), state: 'succeeded', txHash: hashOf('a1') }
          : new RelayApiError('fee_too_low', 400, 'low')
      );
      expect(await first).toMatchObject(
        outcome === 'succeeds' ? { id: digestOf(submitted(h)), hash: hashOf('a1') } : { code: 'fee_too_low' }
      );
      expect((await second).hash).toBe(hashOf('a1'));
      expect(h.accountQueries).toHaveLength(2);
      expect(h.submissions.map(submission => submission.calls)).toEqual([[CALL], [APPROVE]]);
    }
  );
});

describe('deduct mode', () => {
  it('pays exactly the reviewed fee last, to the configured fee recipient', async () => {
    const h = harness();
    h.accounts = [deductAccount()];
    await h.submitter.submit([CALL], {
      fee: { token: upperHex(USDC), amount: 1200n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF }
    });
    expect(submitted(h).calls).toEqual([CALL, buildFeeCall({ token: USDC, recipient: FEE_RECIPIENT, amount: 1200n })]);
  });

  it('pays a native fee with a plain transfer', async () => {
    const h = harness();
    h.accounts = [deductAccount({ feeTokens: [NATIVE] })];
    await h.submitter.submit([CALL], {
      fee: { token: NATIVE, amount: 100n, tokenValue: NATIVE_VALUE, quote: QUOTE_PROOF }
    });
    expect(submitted(h).calls[1]).toEqual({ to: FEE_RECIPIENT, value: 100n, data: '0x' });
  });

  it('refuses MAX_RELAY_BATCH_CALLS calls in deduct mode, since the fee call needs a place', async () => {
    const h = harness();
    h.accounts = [deductAccount()];
    const calls = Array.from({ length: MAX_RELAY_BATCH_CALLS }, () => CALL);
    const error = await failure(h.submitter.submit(calls, { fee: USDC_FEE }));
    expect(error).toMatchObject({ name: 'RelayRefusedError', reason: 'too-many-calls' });
    expect(h.signRequests).toHaveLength(0);
  });

  it.each<[string, RelayAccount, RelayReviewedFee | undefined, string]>([
    ['no reviewed fee', deductAccount(), undefined, 'no-reviewed-fee'],
    [
      'a fee token that the relay does not take',
      deductAccount({ feeTokens: [USDC] }),
      { token: NATIVE, amount: 1000n, tokenValue: NATIVE_VALUE, quote: QUOTE_PROOF },
      'no-fee'
    ],
    [
      'a reviewed fee above the fee limit',
      deductAccount(),
      { token: USDC, amount: 50_001n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF },
      'fee-not-accepted'
    ],
    [
      'a reviewed fee of 0',
      deductAccount(),
      { token: USDC, amount: 0n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF },
      'fee-not-accepted'
    ],
    [
      // 0.05 USD at 2,000 USD for each coin is 25,000 gwei.
      'a reviewed native fee above the fee limit',
      deductAccount(),
      { token: NATIVE, amount: 25_000_000_000_001n, tokenValue: NATIVE_VALUE, quote: QUOTE_PROOF },
      'fee-not-accepted'
    ]
  ])('refuses %s and signs nothing', async (_name, account, fee, reason) => {
    const h = harness();
    h.accounts = [account];
    const error = await failure(h.submitter.submit([CALL], { fee }));
    expect(error).toBeInstanceOf(RelayRefusedError);
    expect(error).toMatchObject({ reason });
    expect(h.signRequests).toHaveLength(0);
  });

  it('refuses a reviewed fee in sponsor mode', async () => {
    const h = harness();
    const error = await failure(h.submitter.submit([CALL], { fee: USDC_FEE }));
    expect(error).toMatchObject({ name: 'RelayRefusedError', reason: 'unexpected-fee' });
    expect(h.signRequests).toHaveLength(0);
  });

  it('refuses a reviewed fee token that is not an address before any read', async () => {
    const h = harness();
    expect(
      await failure(
        h.submitter.submit([CALL], { fee: { token: '0x12', amount: 1n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF } })
      )
    ).toBeInstanceOf(TypeError);
    expect(h.accountQueries).toHaveLength(0);
  });

  it('refuses an account that names another fee recipient', async () => {
    const h = harness();
    h.accounts = [deductAccount({ feeRecipient: TARGET })];
    expect(await failure(h.submitter.submit([CALL], { fee: USDC_FEE }))).toBeInstanceOf(RelayMismatchError);
    expect(h.signRequests).toHaveLength(0);
  });

  it('pays the fee to the executor on a chain without a configured fee recipient', async () => {
    const h = harness({ chain: { ...CHAIN, feeRecipient: undefined } });
    h.accounts = [deductAccount({ feeRecipient: EXECUTOR })];
    await h.submitter.submit([CALL], {
      fee: { token: USDC, amount: 1200n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF }
    });
    expect(submitted(h).calls).toEqual([CALL, buildFeeCall({ token: USDC, recipient: EXECUTOR, amount: 1200n })]);
  });

  it('refuses an account that names another recipient than the executor on such a chain', async () => {
    const h = harness({ chain: { ...CHAIN, feeRecipient: undefined } });
    h.accounts = [deductAccount()];
    expect(await failure(h.submitter.submit([CALL], { fee: USDC_FEE }))).toMatchObject({
      name: 'RelayMismatchError',
      message: 'relay: the fee recipient is not the configured fee recipient'
    });
    expect(h.signRequests).toHaveLength(0);
  });

  // A refusal of the fee or its quote is definite: the relay stored nothing, so the submitter reads no job.
  it.each<[RelayErrorCode, ReturnType<typeof relayErrorAction>]>([
    ['fee_too_low', 'review-again'],
    ['invalid_fee_quote', 'review-again'],
    ['fee_not_needed', 'review-again'],
    ['fee_token_not_accepted', 'stop']
  ])('passes on %s without reading the job', async (code, action) => {
    const h = harness();
    h.accounts = [deductAccount()];
    // Parsed from the wire body, so a code that the client does not know (unknown_error) would fail this case.
    const refusal = parseRelayError(400, { error: code, message: 'refused' }, null);
    h.posts = [refusal];
    const error = await failure(h.submitter.submit([CALL], { fee: USDC_FEE }));
    expect(error).toBe(refusal);
    expect(relayErrorAction(error)).toBe(action);
    expect(h.signRequests).toHaveLength(1);
    expect(h.submissions).toHaveLength(1);
    expect(h.jobQueries).toHaveLength(0);
    expect(submitted(h).calls[1]).toEqual(buildFeeCall({ token: USDC, recipient: FEE_RECIPIENT, amount: 1000n }));
  });

  it('refuses a quote that expired during review, before it signs', async () => {
    const h = harness();
    h.accounts = [deductAccount()];
    const fee = { ...USDC_FEE, quote: { ...QUOTE_PROOF, validUntil: START_SECONDS } };
    const error = await failure(h.submitter.submit([CALL], { fee }));
    expect(error).toMatchObject({ reason: 'quote-expired' });
    expect(h.signRequests).toHaveLength(0);
  });

  it.each<['stale_request' | 'simulation_failed']>([['stale_request'], ['simulation_failed']])(
    'asks for a new quote after %s changes the sequence',
    async code => {
      const h = harness();
      h.accounts = [deductAccount({ sequence: 3n }), deductAccount({ sequence: 4n })];
      h.posts = [new RelayApiError(code, 409, 'The batch cannot execute')];
      const error = await failure(h.submitter.submit([CALL], { fee: USDC_FEE }));
      expect(error).toMatchObject({ reason: 'quote-expired' });
      expect(relayErrorAction(error)).toBe('review-again');
      expect(h.signRequests).toHaveLength(1);
      expect(h.submissions).toHaveLength(1);
    }
  );

  it('reuses the reviewed fee after a busy job when the sequence still matches', async () => {
    const h = harness();
    h.accounts = [deductAccount()];
    h.posts = [new RelayApiError('busy', 409, 'busy', undefined, OTHER_JOB), 'succeeded'];
    h.jobs = ['succeeded'];
    expect((await h.submitter.submit([CALL], { fee: USDC_FEE })).hash).toBe(hashOf('a1'));
    expect(h.submissions).toHaveLength(2);
    expect(h.submissions.map(submission => submission.quote)).toEqual([QUOTE_PROOF, QUOTE_PROOF]);
    expect(h.submissions[1]?.calls).toEqual(h.submissions[0]?.calls);
  });

  it('defaults to the $0.50 cap for STANDARD_NONCE_KEY, preserves $0.05 for RELAY_NONCE_KEY, and honors maxFeeMicroUsd', async () => {
    // Burner Shield signs with STANDARD_NONCE_KEY (0n), which relay-key sign-rules rejects, so stub the signer directly.
    let shieldSignCalls = 0;
    const shieldSign = async (request: RelaySignRequest): Promise<RelaySignResult> => {
      shieldSignCalls += 1;
      if (request.op !== 'batch') throw new Error('unexpected sign op');
      const digest = batchDigest(
        CHAIN.calibur,
        {
          chainId: request.chainId,
          evmAddress: RELAY,
          executor: EXECUTOR,
          batchNonce: BigInt(request.batchNonce),
          salt: request.salt,
          deadline: BigInt(request.deadline)
        },
        request.calls.map(c => ({ to: c.to as Address, value: BigInt(c.value), data: c.data }))
      );
      return { op: 'batch', digest, signature: await relayKey.sign({ hash: digest }) };
    };

    const shieldOk = harness({ nonceKey: STANDARD_NONCE_KEY, sign: shieldSign });
    shieldOk.accounts = [deductAccount()];
    await shieldOk.submitter.submit([CALL], { fee: { ...USDC_FEE, amount: 500_000n } });
    expect(submitted(shieldOk).calls[1]).toEqual(
      buildFeeCall({ token: USDC, recipient: FEE_RECIPIENT, amount: 500_000n })
    );
    expect(shieldSignCalls).toBe(1);

    const shieldTooHigh = harness({ nonceKey: STANDARD_NONCE_KEY, sign: shieldSign });
    shieldTooHigh.accounts = [deductAccount()];
    expect(
      await failure(shieldTooHigh.submitter.submit([CALL], { fee: { ...USDC_FEE, amount: 500_001n } }))
    ).toMatchObject({ name: 'RelayRefusedError', reason: 'fee-not-accepted' });
    expect(shieldSignCalls).toBe(1);

    const bridgeTooHigh = harness({ nonceKey: RELAY_NONCE_KEY });
    bridgeTooHigh.accounts = [deductAccount()];
    expect(
      await failure(bridgeTooHigh.submitter.submit([CALL], { fee: { ...USDC_FEE, amount: 50_001n } }))
    ).toMatchObject({ name: 'RelayRefusedError', reason: 'fee-not-accepted' });
    expect(bridgeTooHigh.signRequests).toHaveLength(0);

    const raisedBridge = harness({ maxFeeMicroUsd: 200_000n });
    raisedBridge.accounts = [deductAccount()];
    await raisedBridge.submitter.submit([CALL], { fee: { ...USDC_FEE, amount: 200_000n } });
    expect(submitted(raisedBridge).calls[1]).toEqual(
      buildFeeCall({ token: USDC, recipient: FEE_RECIPIENT, amount: 200_000n })
    );

    const loweredShield = harness({ nonceKey: STANDARD_NONCE_KEY, maxFeeMicroUsd: 20_000n, sign: shieldSign });
    loweredShield.accounts = [deductAccount()];
    expect(
      await failure(loweredShield.submitter.submit([CALL], { fee: { ...USDC_FEE, amount: 20_001n } }))
    ).toMatchObject({ name: 'RelayRefusedError', reason: 'fee-not-accepted' });
    expect(shieldSignCalls).toBe(1);
  });
});

describe('a recovery claim', () => {
  const recovery = { lockId: 42n };
  const sponsoring = (overrides: Partial<RelayAccount> = {}) => deductAccount({ sponsorsRecovery: true, ...overrides });

  it('relays the one call with the claim, no fee call and no quote in deduct mode', async () => {
    const h = harness();
    h.accounts = [sponsoring()];
    const result = await h.submitter.submit([CALL], { recovery });
    const submission = submitted(h);
    expect(result).toEqual({ id: digestOf(submission), hash: hashOf('a1') });
    expect(submission.calls).toEqual([CALL]);
    expect(submission.recovery).toEqual(recovery);
    expect(submission).not.toHaveProperty('quote');
  });

  it.each<[string, RelayAccount]>([
    ['does not say it (an older service)', deductAccount()],
    ['says no', deductAccount({ sponsorsRecovery: false })]
  ])('refuses before any signature when the relay %s', async (_name, account) => {
    const h = harness();
    // The authorization is the first signature of an attempt: it is not asked for either.
    h.accounts = [{ ...account, needsAuthorization: true }];
    const error = await failure(h.submitter.submit([CALL], hooks(h, { recovery })));
    expect(error).toBeInstanceOf(RelayRefusedError);
    expect(error).toMatchObject({ reason: 'recovery-not-sponsored' });
    expect(relayErrorAction(error)).toBe('stop');
    expect(h.events).toEqual(['account']);
  });

  it('sends no claim in sponsor mode, where an older service refuses the field', async () => {
    const h = harness();
    await h.submitter.submit([CALL], { recovery });
    expect(submitted(h).calls).toEqual([CALL]);
    expect(submitted(h)).not.toHaveProperty('recovery');
  });

  it('judges the mode again on each attempt', async () => {
    const h = harness();
    h.accounts = [relayAccount(), sponsoring({ sequence: 4n }), relayAccount({ sequence: 5n })];
    h.posts = [
      new RelayApiError('stale_request', 409, 'stale'),
      new RelayApiError('stale_request', 409, 'stale'),
      'succeeded'
    ];
    await h.submitter.submit([CALL], { recovery });
    expect(h.submissions.map(submission => submission.recovery)).toEqual([undefined, recovery, undefined]);
    expect(h.submissions.map(submission => submission.calls)).toEqual([[CALL], [CALL], [CALL]]);
  });

  it('refuses a retry when the relay stops to sponsor a recovery, and signs nothing more', async () => {
    const h = harness();
    h.accounts = [sponsoring(), deductAccount({ sequence: 4n })];
    h.posts = [new RelayApiError('stale_request', 409, 'stale')];
    const error = await failure(h.submitter.submit([CALL], { recovery }));
    expect(error).toMatchObject({ reason: 'recovery-not-sponsored' });
    expect(h.signRequests).toHaveLength(1);
  });

  it.each<[string, BatchCall[], RelaySubmitOptions]>([
    ['two calls', [APPROVE, CALL], { recovery }],
    ['a fee', [CALL], { recovery, fee: USDC_FEE }],
    ['a fee renewal', [CALL], { recovery, renewFee: async () => USDC_FEE }],
    ['a negative lock id', [CALL], { recovery: { lockId: -1n } }],
    ['a lock id of 2^256', [CALL], { recovery: { lockId: 1n << 256n } }]
  ])('throws a TypeError before any read for a claim with %s', async (_name, calls, options) => {
    const h = harness();
    h.accounts = [sponsoring()];
    expect(await failure(h.submitter.submit(calls, options))).toBeInstanceOf(TypeError);
    expect(h.events).toEqual([]);
  });

  it('still refuses a batch with no claim and no reviewed fee, also when the relay sponsors recoveries', async () => {
    const h = harness();
    h.accounts = [sponsoring()];
    expect(await failure(h.submitter.submit([CALL]))).toMatchObject({ reason: 'no-reviewed-fee' });
    expect(h.signRequests).toHaveLength(0);
  });

  it('passes on recovery_not_sponsored with one POST and no job read', async () => {
    const h = harness();
    h.accounts = [sponsoring()];
    const refusal = parseRelayError(400, { error: 'recovery_not_sponsored', message: 'refused' }, null);
    h.posts = [refusal];
    expect(await failure(h.submitter.submit([CALL], { recovery }))).toBe(refusal);
    expect(h.submissions).toHaveLength(1);
    expect(h.jobQueries).toHaveLength(0);
  });

  it('passes on a reached limit of an hour at once', async () => {
    const h = harness();
    h.accounts = [sponsoring()];
    const refusal = parseRelayError(429, { error: 'rate_limited', message: 'limit', retryAfter: 3600 }, null);
    h.posts = [refusal];
    expect(await failure(h.submitter.submit([CALL], { recovery }))).toBe(refusal);
    expect(h.sleeps).toEqual([]);
  });
});

describe('allowed targets', () => {
  it('relays calls to allowed targets, the fee call excepted', async () => {
    const h = harness();
    h.accounts = [deductAccount({ allowedTargets: [TARGET] })];
    await h.submitter.submit([CALL], { fee: USDC_FEE });
    expect(submitted(h).calls).toHaveLength(2);
  });

  it('refuses a call to a target that the relayer does not allow', async () => {
    const h = harness();
    h.accounts = [relayAccount({ allowedTargets: [USDC] })];
    const error = await failure(h.submitter.submit([CALL]));
    expect(error).toMatchObject({ name: 'RelayRefusedError', reason: 'target-not-allowed' });
    expect(h.signRequests).toHaveLength(0);
  });
});

describe('the answers it does not trust', () => {
  it('refuses an account with another executor and signs nothing', async () => {
    const h = harness();
    h.accounts = [relayAccount({ executor: FEE_RECIPIENT })];
    expect(await failure(h.submitter.submit([CALL]))).toBeInstanceOf(RelayMismatchError);
    expect(h.signRequests).toHaveLength(0);
  });

  it('refuses a read of another job while it waits, and keeps its own job unknown', async () => {
    const h = harness();
    h.posts = ['pending'];
    h.jobs = [{ id: OTHER_JOB, state: 'succeeded', txHash: hashOf('f1') }];
    const error = await failure(h.submitter.submit([CALL]));
    expect(error).toBeInstanceOf(RelayUnknownOutcomeError);
    expect(error).toMatchObject({ job: refOf(h) });
    expect(error instanceof Error ? error.cause : undefined).toBeInstanceOf(RelayMismatchError);
  });

  it('refuses a batch signature over another digest and posts nothing', async () => {
    const h = harness();
    const submitter = createRelaySubmitter({
      ...h.options,
      sign: async (): Promise<RelaySignResult> => ({ op: 'batch', digest: OTHER_JOB, signature: hashOf('0c') })
    });
    expect(await failure(submitter.submit([CALL]))).toMatchObject({
      name: 'RelayMismatchError',
      message: 'relay: the backend signed another batch'
    });
    expect(h.submissions).toHaveLength(0);
  });

  it('refuses an authorization answer to a batch request', async () => {
    const h = harness();
    const submitter = createRelaySubmitter({
      ...h.options,
      sign: async (): Promise<RelaySignResult> => ({
        op: 'authorization',
        authorization: { address: CHAIN.calibur.address, chainId: 8453, nonce: 0, r: SALT, s: SALT, yParity: 0 }
      })
    });
    expect(await failure(submitter.submit([CALL]))).toBeInstanceOf(RelayMismatchError);
  });
});

describe('EIP-7702 authorization', () => {
  it('signs the authorization first when the address does not delegate yet, and sends it', async () => {
    const h = harness();
    h.accounts = [relayAccount({ needsAuthorization: true, authorizationNonce: 4 })];
    await h.submitter.submit([CALL]);
    expect(h.signRequests[0]).toEqual({ op: 'authorization', chainId: CHAIN.chainId, nonce: 4 });
    expect(submitted(h).authorization).toMatchObject({ address: CHAIN.calibur.address, chainId: 8453, nonce: 4 });
  });

  it.each<[string, RelaySignResult]>([
    ['a batch', { op: 'batch', digest: OTHER_JOB, signature: hashOf('0c') }],
    [
      'another delegate',
      { op: 'authorization', authorization: { address: TARGET, chainId: 8453, nonce: 4, r: SALT, s: SALT, yParity: 0 } }
    ],
    [
      'another chain',
      {
        op: 'authorization',
        authorization: { address: CHAIN.calibur.address, chainId: 1, nonce: 4, r: SALT, s: SALT, yParity: 0 }
      }
    ],
    [
      'another nonce',
      {
        op: 'authorization',
        authorization: { address: CHAIN.calibur.address, chainId: 8453, nonce: 5, r: SALT, s: SALT, yParity: 0 }
      }
    ]
  ])('refuses %s as the signed authorization', async (_name, answer) => {
    const h = harness();
    h.accounts = [relayAccount({ needsAuthorization: true, authorizationNonce: 4 })];
    const submitter = createRelaySubmitter({ ...h.options, sign: async () => answer });
    expect(await failure(submitter.submit([CALL]))).toMatchObject({
      name: 'RelayMismatchError',
      message: 'relay: the backend signed another authorization'
    });
    expect(h.submissions).toHaveLength(0);
  });
});

describe('the final states', () => {
  it('rejects a reverted job with its id and hash', async () => {
    const h = harness();
    h.posts = ['pending'];
    h.jobs = ['reverted'];
    const error = await failure(h.submitter.submit([CALL]));
    expect(error).toBeInstanceOf(RelayRevertedError);
    expect(error).toMatchObject({ id: digestOf(submitted(h)), txHash: hashOf('f1') });
  });

  it('rejects a job that the relay answers reverted at once', async () => {
    const h = harness();
    h.posts = ['reverted'];
    expect(await failure(h.submitter.submit([CALL]))).toMatchObject({
      name: 'RelayRevertedError',
      txHash: hashOf('a1')
    });
  });

  it('rejects an expired job with its id and the cancel hash', async () => {
    const h = harness();
    h.posts = ['pending'];
    h.jobs = ['expired'];
    const error = await failure(h.submitter.submit([CALL]));
    expect(error).toBeInstanceOf(RelayExpiredError);
    expect(error).toMatchObject({ id: digestOf(submitted(h)), txHash: hashOf('f1') });
  });

  it('stops after 10 minutes with the job and the last hash, and signs nothing more', async () => {
    const h = harness();
    h.posts = ['pending'];
    h.jobs = ['pending'];
    const error = await failure(h.submitter.submit([CALL]));
    expect(error).toBeInstanceOf(RelayStillPendingError);
    expect(error).toMatchObject({ job: refOf(h), id: digestOf(submitted(h)), txHash: hashOf('f1') });
    expect(h.jobQueries).toHaveLength(RELAY_WAIT_MS / RELAY_POLL_MS);
    expect(h.clock.ms - START_MS).toBe(RELAY_WAIT_MS);
    expect(h.signRequests).toHaveLength(1);
  });

  it('keeps the wait through passing read failures and honours a retryAfter', async () => {
    const h = harness();
    h.posts = ['pending'];
    h.jobs = [
      new RelayUnavailableError('network', 'down'),
      new RelayApiError('rate_limited', 429, 'slow', 20),
      new RelayApiError('service_unavailable', 503, 'later', 1),
      'succeeded'
    ];
    expect((await h.submitter.submit([CALL])).hash).toBe(hashOf('f1'));
    expect(h.sleeps).toEqual([RELAY_POLL_MS, RELAY_POLL_MS, 20_000, RELAY_POLL_MS]);
  });

  it('ends the wait on a read failure that is not passing, with the job still unknown', async () => {
    const h = harness();
    h.posts = ['pending'];
    const refused = new RelayApiError('bad_signature', 400, 'no');
    h.jobs = [refused];
    const error = await failure(h.submitter.submit([CALL]));
    expect(error).toBeInstanceOf(RelayUnknownOutcomeError);
    expect(error).toMatchObject({ job: refOf(h), cause: refused });
  });

  it('ends the wait at the limit when a retryAfter is longer than the time left', async () => {
    const h = harness();
    h.posts = ['pending'];
    h.jobs = [new RelayApiError('rate_limited', 429, 'slow', 3600), 'pending'];
    const error = await failure(h.submitter.submit([CALL]));
    expect(error).toBeInstanceOf(RelayStillPendingError);
    expect(h.clock.ms - START_MS).toBe(RELAY_WAIT_MS);
    expect(h.signRequests).toHaveLength(1);
  });

  it('gives the job back as not known when the relay forgets it during the wait', async () => {
    const h = harness();
    h.posts = ['pending'];
    const gone = new RelayApiError('not_found', 404, 'gone');
    h.jobs = [gone];
    const error = await failure(h.submitter.submit([CALL]));
    expect(error).toBeInstanceOf(RelayUnknownOutcomeError);
    expect(error).toMatchObject({ job: refOf(h), cause: gone });
  });
});

/** The waits of a whole backoff series: 5 s doubling to 60 s, 9 retries after the first try. */
const BACKOFF_MS = [5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000, 60_000, 60_000];

describe('a POST whose outcome is not known', () => {
  /** Failures that can pass with time: the submitter POSTs the same batch again. */
  const passingUnknown: [string, Error][] = [
    ['a network failure', new RelayUnavailableError('network', 'down')],
    ['a timeout', new RelayUnavailableError('timeout', 'slow')],
    ['an answer that does not parse', new RelayUnavailableError('bad_response', 'garbage')],
    ['internal_error', new RelayApiError('internal_error', 500, 'boom')],
    ['service_unavailable', new RelayApiError('service_unavailable', 503, 'broken')],
    ['rpc_unavailable', new RelayApiError('rpc_unavailable', 502, 'rpc')]
  ];
  const otherUnknown: [string, Error][] = [
    ['a code this build does not know', new RelayApiError('unknown_error', 400, 'new')],
    ['an error of another kind', new Error('plain')]
  ];
  const unknown = [...passingUnknown, ...otherUnknown];

  it.each(unknown)('reads the job after %s and follows it when the relay has it', async (_name, error) => {
    const h = harness();
    h.posts = [error];
    h.jobs = ['pending', 'succeeded'];
    const options = hooks(h);
    const result = await h.submitter.submit([CALL], options);
    expect(result).toEqual({ id: digestOf(submitted(h)), hash: hashOf('f1') });
    expect(h.events).toEqual(['account', 'beforeSign', 'sign:batch', 'onJob', 'post', 'job:own', 'job:own']);
    expect(h.submissions).toHaveLength(1);
  });

  it.each(otherUnknown)('signs nothing more after %s when the relay does not have the job', async (_name, error) => {
    const h = harness();
    h.posts = [error];
    h.jobs = [new RelayApiError('not_found', 404, 'no')];
    const result = await failure(h.submitter.submit([CALL]));
    expect(result).toBeInstanceOf(RelayUnknownOutcomeError);
    expect(result).toMatchObject({ job: refOf(h), id: digestOf(submitted(h)), cause: error });
    expect(h.signRequests).toHaveLength(1);
    expect(h.submissions).toHaveLength(1);
  });

  it.each(passingUnknown)(
    'posts the same signed batch again after %s with the backoff, and signs nothing more',
    async (_name, error) => {
      const h = harness();
      h.posts = [error];
      h.jobs = [new RelayApiError('not_found', 404, 'no')];
      const options = hooks(h);
      const result = await failure(h.submitter.submit([CALL], options));
      expect(result).toBeInstanceOf(RelayUnknownOutcomeError);
      expect(result).toMatchObject({ job: refOf(h), id: digestOf(submitted(h)), cause: error });
      expect(h.signRequests).toHaveLength(1);
      expect(options.refs).toHaveLength(1);
      expect(h.submissions).toHaveLength(10);
      expect(h.submissions.every(submission => submission === submitted(h))).toBe(true);
      expect(h.sleeps).toEqual(BACKOFF_MS);
    }
  );

  it('follows the job when a later POST of the same batch gets an answer', async () => {
    const h = harness();
    const down = new RelayUnavailableError('network', 'down');
    h.posts = [down, down, 'succeeded'];
    h.jobs = [new RelayApiError('not_found', 404, 'no')];
    expect(await h.submitter.submit([CALL])).toEqual({ id: digestOf(submitted(h)), hash: hashOf('a1') });
    expect(h.signRequests).toHaveLength(1);
    expect(h.submissions).toEqual([submitted(h), submitted(h), submitted(h)]);
    expect(h.sleeps).toEqual([5_000, 10_000]);
  });

  it('signs nothing more when a later POST of the same batch is refused: that proves nothing', async () => {
    const h = harness();
    h.posts = [new RelayUnavailableError('timeout', 'slow'), new RelayApiError('stale_request', 409, 'deadline')];
    h.jobs = [new RelayApiError('not_found', 404, 'no')];
    expect(await failure(h.submitter.submit([CALL]))).toBeInstanceOf(RelayUnknownOutcomeError);
    expect(h.signRequests).toHaveLength(1);
    expect(h.submissions).toHaveLength(2);
  });

  it('gives the job back as not known when the read fails too', async () => {
    const h = harness();
    h.posts = [new RelayUnavailableError('timeout', 'slow')];
    h.jobs = [new RelayUnavailableError('network', 'down')];
    expect(await failure(h.submitter.submit([CALL]))).toBeInstanceOf(RelayUnknownOutcomeError);
    expect(h.signRequests).toHaveLength(1);
    expect(h.submissions).toHaveLength(10);
  });

  it('reads its own job when the answer names another job', async () => {
    const h = harness();
    h.posts = [{ id: OTHER_JOB, state: 'succeeded', txHash: hashOf('a1') }];
    h.jobs = ['succeeded'];
    expect(await h.submitter.submit([CALL])).toEqual({ id: digestOf(submitted(h)), hash: hashOf('f1') });
    expect(h.jobQueries).toEqual([{ id: digestOf(submitted(h)), chainId: CHAIN.chainId }]);
  });

  it('passes on a missing base URL at once: no request was sent', async () => {
    const h = harness();
    const missing = new RelayUnavailableError('not_configured', 'off');
    h.posts = [missing];
    expect(await failure(h.submitter.submit([CALL]))).toBe(missing);
    expect(h.jobQueries).toHaveLength(0);
  });

  it.each([
    new RelayApiError('invalid_request', 400, 'bad'),
    new RelayApiError('fee_too_low', 400, 'low'),
    new RelayApiError('target_not_allowed', 400, 'no'),
    new RelayApiError('bad_signature', 400, 'no'),
    new RelayApiError('origin_not_allowed', 403, 'no')
  ])('passes on the refusal %p without a read or a retry', async error => {
    const h = harness();
    h.posts = [error];
    expect(await failure(h.submitter.submit([CALL]))).toBe(error);
    expect(h.submissions).toHaveLength(1);
    expect(h.jobQueries).toHaveLength(0);
  });
});

describe('retries', () => {
  const stale = new RelayApiError('stale_request', 409, 'stale');
  const reverts = new RelayApiError('simulation_failed', 409, 'reverts');
  const busy = new RelayApiError('busy', 409, 'busy', undefined, OTHER_JOB);

  it('reads, checks the review, signs and records a new job after stale_request, at most 2 times', async () => {
    const h = harness();
    h.accounts = [relayAccount({ sequence: 3n }), relayAccount({ sequence: 4n }), relayAccount({ sequence: 5n })];
    h.posts = [stale, stale, 'succeeded'];
    const options = hooks(h);
    expect((await h.submitter.submit([CALL], options)).hash).toBe(hashOf('a1'));
    const attempt = ['account', 'beforeSign', 'sign:batch', 'onJob', 'post'];
    expect(h.events).toEqual([...attempt, ...attempt, ...attempt]);
    expect(h.submissions.map(submission => submission.batchNonce)).toEqual([
      batchNonceOf(3n),
      batchNonceOf(4n),
      batchNonceOf(5n)
    ]);
    expect(options.refs.map(ref => ref.id)).toEqual([0, 1, 2].map(index => digestOf(submitted(h, index))));
  });

  it('gives up after the third stale_request', async () => {
    const h = harness();
    h.posts = [stale];
    expect(await failure(h.submitter.submit([CALL]))).toBe(stale);
    expect(h.submissions).toHaveLength(3);
  });

  it('signs nothing more when the review no longer holds on a retry', async () => {
    const h = harness();
    h.posts = [stale];
    let reviews = 0;
    const outdated = new Error('the quote changed');
    const beforeSign = async () => {
      reviews += 1;
      if (reviews > 1) throw outdated;
    };
    expect(await failure(h.submitter.submit([CALL], { beforeSign }))).toBe(outdated);
    expect(h.signRequests).toHaveLength(1);
    expect(h.submissions).toHaveLength(1);
  });

  it('signs again after simulation_failed when a fresh read shows a new sequence', async () => {
    const h = harness();
    h.accounts = [relayAccount({ sequence: 3n }), relayAccount({ sequence: 4n })];
    h.posts = [reverts, 'succeeded'];
    expect((await h.submitter.submit([CALL], hooks(h))).hash).toBe(hashOf('a1'));
    const attempt = ['beforeSign', 'sign:batch', 'onJob', 'post'];
    expect(h.events).toEqual(['account', ...attempt, 'account', ...attempt]);
    expect(h.submissions.map(submission => submission.batchNonce)).toEqual([batchNonceOf(3n), batchNonceOf(4n)]);
  });

  it('passes on simulation_failed when the sequence is the same', async () => {
    const h = harness();
    h.posts = [reverts];
    expect(await failure(h.submitter.submit([CALL]))).toBe(reverts);
    expect(h.accountQueries).toHaveLength(2);
    expect(h.submissions).toHaveLength(1);
  });

  it('passes on simulation_failed when the fresh read fails', async () => {
    const h = harness();
    h.accounts = [relayAccount(), new RelayUnavailableError('network', 'down')];
    h.posts = [reverts];
    expect(await failure(h.submitter.submit([CALL]))).toBe(reverts);
    expect(h.submissions).toHaveLength(1);
  });

  it('counts simulation_failed retries with the stale_request retries', async () => {
    const h = harness();
    h.accounts = [relayAccount({ sequence: 3n }), relayAccount({ sequence: 4n }), relayAccount({ sequence: 5n })];
    h.posts = [stale, stale, reverts];
    expect(await failure(h.submitter.submit([CALL]))).toBe(reverts);
    expect(h.submissions).toHaveLength(3);
    expect(h.accountQueries).toHaveLength(3);
  });

  it('waits for the open job of busy, then reads, checks the review and signs again once', async () => {
    const h = harness();
    h.posts = [busy, 'succeeded'];
    h.jobs = ['pending', 'succeeded'];
    const options = hooks(h);
    expect((await h.submitter.submit([CALL], options)).hash).toBe(hashOf('a1'));
    const attempt = ['beforeSign', 'sign:batch', 'onJob', 'post'];
    expect(h.events).toEqual(['account', ...attempt, 'job:other', 'job:other', 'account', ...attempt]);
    expect(h.jobQueries).toEqual([
      { id: OTHER_JOB, chainId: CHAIN.chainId },
      { id: OTHER_JOB, chainId: CHAIN.chainId }
    ]);
    expect(options.refs).toHaveLength(2);
  });

  it.each<[string, JobAnswer]>([
    ['reverted', { id: OTHER_JOB, state: 'reverted', txHash: hashOf('f1') }],
    ['expired', { id: OTHER_JOB, state: 'expired', txHash: hashOf('f1') }],
    ['gone', new RelayApiError('not_found', 404, 'gone')]
  ])('starts again when the open job is %s', async (_name, answer) => {
    const h = harness();
    h.posts = [busy, 'succeeded'];
    h.jobs = [answer];
    expect((await h.submitter.submit([CALL])).hash).toBe(hashOf('a1'));
    expect(h.submissions).toHaveLength(2);
  });

  it('passes on busy when the open job is still pending after the wait limit', async () => {
    const h = harness();
    h.posts = [busy];
    h.jobs = ['pending'];
    expect(await failure(h.submitter.submit([CALL]))).toBe(busy);
    expect(h.submissions).toHaveLength(1);
    expect(h.clock.ms - START_MS).toBe(RELAY_WAIT_MS);
  });

  it.each<[string, RelayApiError]>([
    ['a refusal code', new RelayApiError('bad_signature', 400, 'no')],
    ['stale_request', new RelayApiError('stale_request', 409, 'stale')]
  ])('passes on busy and signs no new batch when a read of the open job fails with %s', async (_name, answer) => {
    const h = harness();
    h.posts = [busy];
    h.jobs = [answer];
    expect(await failure(h.submitter.submit([CALL]))).toBe(busy);
    expect(h.submissions).toHaveLength(1);
    expect(h.signRequests).toHaveLength(1);
  });

  it('tries again with the backoff after a second busy, and then passes it on', async () => {
    const h = harness();
    h.posts = [busy];
    h.jobs = ['succeeded'];
    expect(await failure(h.submitter.submit([CALL]))).toBe(busy);
    // The wait for the open job is not a try of the series: 1 POST before it, then the 10 tries of the series.
    expect(h.submissions).toHaveLength(11);
    expect(h.sleeps.slice(-BACKOFF_MS.length)).toEqual(BACKOFF_MS);
  });

  it('tries again with the backoff after a busy without the id of the open job', async () => {
    const h = harness();
    const anonymous = new RelayApiError('busy', 409, 'busy');
    h.posts = [anonymous];
    expect(await failure(h.submitter.submit([CALL]))).toBe(anonymous);
    expect(h.submissions).toHaveLength(10);
    expect(h.jobQueries).toHaveLength(0);
  });

  it('does not sign again for a stale_request code from a job read', async () => {
    const h = harness();
    h.posts = ['pending'];
    h.jobs = [stale];
    const error = await failure(h.submitter.submit([CALL]));
    // The job is stored, so its outcome is not known: the caller must resume it, never start a new review.
    expect(error).toBeInstanceOf(RelayUnknownOutcomeError);
    expect(error).toMatchObject({ job: refOf(h), cause: stale });
    expect(relayErrorAction(error)).toBe('wait');
    expect(h.signRequests).toHaveLength(1);
  });
});

describe('the backoff after a passing refusal', () => {
  const unfunded = new RelayApiError('relayer_unfunded', 503, 'The relayer cannot pay the gas now.');

  it('reads, checks the review, signs and records a new job after relayer_unfunded, with the backoff', async () => {
    const h = harness();
    h.posts = [unfunded, unfunded, 'succeeded'];
    const options = hooks(h);
    expect((await h.submitter.submit([CALL], options)).hash).toBe(hashOf('a1'));
    const attempt = ['account', 'beforeSign', 'sign:batch', 'onJob', 'post'];
    expect(h.events).toEqual([...attempt, ...attempt, ...attempt]);
    expect(h.sleeps).toEqual([5_000, 10_000]);
    expect(h.jobQueries).toHaveLength(0);
    expect(new Set(options.refs.map(ref => ref.id)).size).toBe(3);
  });

  it('passes on relayer_unfunded after 10 tries and about 6 minutes', async () => {
    const h = harness();
    h.posts = [unfunded];
    expect(await failure(h.submitter.submit([CALL]))).toBe(unfunded);
    expect(h.submissions).toHaveLength(10);
    expect(h.signRequests).toHaveLength(10);
    expect(h.sleeps).toEqual(BACKOFF_MS);
    expect(h.clock.ms - START_MS).toBe(375_000);
  });

  it('never tries again sooner than the retryAfter of the relay', async () => {
    const h = harness();
    h.posts = [new RelayApiError('rate_limited', 429, 'slow', 20), 'succeeded'];
    expect((await h.submitter.submit([CALL])).hash).toBe(hashOf('a1'));
    expect(h.sleeps).toEqual([20_000]);
  });

  it('passes on at once a retryAfter longer than 5 minutes', async () => {
    const h = harness();
    const slow = new RelayApiError('rate_limited', 429, 'slow', 600);
    h.posts = [slow];
    expect(await failure(h.submitter.submit([CALL]))).toBe(slow);
    expect(h.submissions).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
  });

  it('stops when the review no longer holds on a retry, and signs nothing more', async () => {
    const h = harness();
    h.posts = [unfunded];
    let reviews = 0;
    const outdated = new Error('the funds left the address');
    const beforeSign = async () => {
      reviews += 1;
      if (reviews > 1) throw outdated;
    };
    expect(await failure(h.submitter.submit([CALL], { beforeSign }))).toBe(outdated);
    expect(h.signRequests).toHaveLength(1);
  });

  it('reads the account again after a passing failure of the read', async () => {
    const h = harness();
    h.accounts = [new RelayUnavailableError('network', 'down'), relayAccount()];
    expect((await h.submitter.submit([CALL])).hash).toBe(hashOf('a1'));
    expect(h.accountQueries).toHaveLength(2);
    expect(h.sleeps).toEqual([5_000]);
  });

  it('passes on at once an account read that cannot pass with time', async () => {
    const h = harness();
    const refused = new RelayApiError('origin_not_allowed', 403, 'no');
    h.accounts = [refused];
    expect(await failure(h.submitter.submit([CALL]))).toBe(refused);
    expect(h.accountQueries).toHaveLength(1);
    expect(h.signRequests).toHaveLength(0);
  });

  it('shares one series between the account reads and the POSTs', async () => {
    const h = harness();
    const down = new RelayUnavailableError('network', 'down');
    h.accounts = [down, down, relayAccount()];
    h.posts = [unfunded];
    expect(await failure(h.submitter.submit([CALL]))).toBe(unfunded);
    expect(h.sleeps).toEqual(BACKOFF_MS);
    expect(h.submissions).toHaveLength(8);
  });

  describe('deduct mode', () => {
    const SOON = { ...USDC_FEE, quote: { ...QUOTE_PROOF, validUntil: START_SECONDS + 32 } };
    const RENEWED: RelayReviewedFee = {
      ...USDC_FEE,
      amount: 900n,
      quote: { ...QUOTE_PROOF, validUntil: START_SECONDS + 300 }
    };

    it('signs the renewed fee when the quote of the reviewed fee ends before the retry', async () => {
      const h = harness();
      h.accounts = [deductAccount()];
      h.posts = [unfunded, 'succeeded'];
      const renewFee = jest.fn(async () => RENEWED);
      expect((await h.submitter.submit([CALL], { fee: SOON, renewFee })).hash).toBe(hashOf('a1'));
      expect(renewFee).toHaveBeenCalledTimes(1);
      expect(submitted(h, 0).calls[1]).toEqual(buildFeeCall({ token: USDC, recipient: FEE_RECIPIENT, amount: 1000n }));
      expect(submitted(h, 1).calls[1]).toEqual(buildFeeCall({ token: USDC, recipient: FEE_RECIPIENT, amount: 900n }));
      expect(submitted(h, 1).quote).toEqual(RENEWED.quote);
    });

    it('keeps the reviewed fee while its quote holds', async () => {
      const h = harness();
      h.accounts = [deductAccount()];
      h.posts = [unfunded, 'succeeded'];
      const renewFee = jest.fn(async () => RENEWED);
      await h.submitter.submit([CALL], { fee: USDC_FEE, renewFee });
      expect(renewFee).not.toHaveBeenCalled();
      expect(h.submissions.map(submission => submission.quote)).toEqual([QUOTE_PROOF, QUOTE_PROOF]);
    });

    it('refuses an ended quote without renewFee before it signs again', async () => {
      const h = harness();
      h.accounts = [deductAccount()];
      h.posts = [unfunded];
      const fee = { ...USDC_FEE, quote: { ...QUOTE_PROOF, validUntil: START_SECONDS + 3 } };
      expect(await failure(h.submitter.submit([CALL], { fee }))).toMatchObject({ reason: 'quote-expired' });
      expect(h.signRequests).toHaveLength(1);
    });

    it('signs nothing more when the renewal fails', async () => {
      const h = harness();
      h.accounts = [deductAccount()];
      h.posts = [unfunded];
      const above = new Error('the new fee is above the reserve');
      const renewFee = jest.fn(async (): Promise<RelayReviewedFee> => {
        throw above;
      });
      expect(await failure(h.submitter.submit([CALL], { fee: SOON, renewFee }))).toBe(above);
      expect(h.signRequests).toHaveLength(1);
    });

    it('renews a fee whose quote ended while the first account read waited', async () => {
      const h = harness();
      h.accounts = [new RelayUnavailableError('network', 'down'), deductAccount()];
      const ended = { ...USDC_FEE, quote: { ...QUOTE_PROOF, validUntil: START_SECONDS + 3 } };
      const renewFee = jest.fn(async () => RENEWED);
      expect((await h.submitter.submit([CALL], { fee: ended, renewFee })).hash).toBe(hashOf('a1'));
      expect(h.sleeps).toEqual([5_000]);
      expect(renewFee).toHaveBeenCalledTimes(1);
      expect(h.signRequests).toHaveLength(1);
      expect(submitted(h, 0).calls[1]).toEqual(buildFeeCall({ token: USDC, recipient: FEE_RECIPIENT, amount: 900n }));
      expect(submitted(h, 0).quote).toEqual(RENEWED.quote);
    });

    it('keeps a fee that still holds after the first account read waited', async () => {
      const h = harness();
      h.accounts = [new RelayUnavailableError('network', 'down'), deductAccount()];
      const renewFee = jest.fn(async () => RENEWED);
      await h.submitter.submit([CALL], { fee: USDC_FEE, renewFee });
      expect(renewFee).not.toHaveBeenCalled();
      expect(submitted(h, 0).quote).toEqual(QUOTE_PROOF);
    });

    it('asks for no new fee before a first attempt that no wait precedes', async () => {
      const h = harness();
      h.accounts = [deductAccount()];
      const ended = { ...USDC_FEE, quote: { ...QUOTE_PROOF, validUntil: START_SECONDS - 1 } };
      const renewFee = jest.fn(async () => RENEWED);
      expect(await failure(h.submitter.submit([CALL], { fee: ended, renewFee }))).toMatchObject({
        reason: 'quote-expired'
      });
      expect(renewFee).not.toHaveBeenCalled();
      expect(h.signRequests).toHaveLength(0);
    });

    it('waits in the series and asks again when the renewal fails with a passing failure', async () => {
      const h = harness();
      h.accounts = [deductAccount()];
      h.posts = [unfunded, 'succeeded'];
      const renewFee = jest.fn(async () => RENEWED).mockRejectedValueOnce(unfunded);
      expect((await h.submitter.submit([CALL], { fee: SOON, renewFee })).hash).toBe(hashOf('a1'));
      expect(renewFee).toHaveBeenCalledTimes(2);
      expect(h.sleeps).toEqual([5_000, 10_000]);
      expect(h.signRequests).toHaveLength(2);
      expect(submitted(h, 1).quote).toEqual(RENEWED.quote);
    });

    it('reads the account again after a wait for the renewal, and signs for the sequence it shows', async () => {
      const h = harness();
      // Another batch of the address lands while the renewal waits: the third read shows the next sequence.
      h.accounts = [deductAccount({ sequence: 3n }), deductAccount({ sequence: 3n }), deductAccount({ sequence: 4n })];
      h.posts = [unfunded, 'succeeded'];
      const next: RelayReviewedFee = { ...RENEWED, quote: { ...RENEWED.quote, sequence: 4n } };
      const renewFee = jest.fn(async () => next).mockRejectedValueOnce(unfunded);
      expect((await h.submitter.submit([CALL], { fee: SOON, renewFee })).hash).toBe(hashOf('a1'));
      expect(h.accountQueries).toHaveLength(3);
      expect(renewFee).toHaveBeenCalledTimes(2);
      expect(h.sleeps).toEqual([5_000, 10_000]);
      expect(submitted(h, 1).quote).toEqual(next.quote);
    });

    it('keeps a fee that holds for the account it reads after a wait for the renewal', async () => {
      const h = harness();
      // The reviewed quote is for sequence 4. The first read waited and shows 3; the read after the renewal wait shows 4.
      h.accounts = [
        new RelayUnavailableError('network', 'down'),
        deductAccount({ sequence: 3n }),
        deductAccount({ sequence: 4n })
      ];
      const reviewed = { ...USDC_FEE, quote: { ...QUOTE_PROOF, sequence: 4n } };
      const renewFee = jest.fn(async (): Promise<RelayReviewedFee> => {
        throw unfunded;
      });
      expect((await h.submitter.submit([CALL], { fee: reviewed, renewFee })).hash).toBe(hashOf('a1'));
      expect(renewFee).toHaveBeenCalledTimes(1);
      expect(h.accountQueries).toHaveLength(3);
      expect(submitted(h, 0).quote).toEqual(reviewed.quote);
    });

    it('ends with the failure of the renewal when the series ends, and signs nothing more', async () => {
      const h = harness();
      h.accounts = [deductAccount()];
      h.posts = [unfunded];
      const renewFee = jest.fn(async (): Promise<RelayReviewedFee> => {
        throw unfunded;
      });
      expect(await failure(h.submitter.submit([CALL], { fee: SOON, renewFee }))).toBe(unfunded);
      expect(h.sleeps).toEqual(BACKOFF_MS);
      expect(renewFee).toHaveBeenCalledTimes(9);
      expect(h.signRequests).toHaveLength(1);
    });
  });
});

describe('resume', () => {
  const JOB: RelayJobRef = { chainId: CHAIN.chainId, id: OTHER_JOB, deadline: START_SECONDS - 60 };
  const notFound = new RelayApiError('not_found', 404, 'no');

  it('gives the final hash of a job that succeeded', async () => {
    const h = harness();
    h.jobs = ['succeeded'];
    expect(await h.submitter.resume({ ...JOB, id: upperHex(OTHER_JOB) })).toEqual({
      id: OTHER_JOB,
      hash: hashOf('f1')
    });
    expect(h.jobQueries).toEqual([{ id: OTHER_JOB, chainId: CHAIN.chainId }]);
    expect(h.signRequests).toHaveLength(0);
  });

  it('follows a pending job to its final state', async () => {
    const h = harness();
    h.jobs = ['pending', 'pending', 'succeeded'];
    expect((await h.submitter.resume(JOB)).hash).toBe(hashOf('f1'));
    expect(h.sleeps).toEqual([RELAY_POLL_MS, RELAY_POLL_MS]);
  });

  it.each<[RelayJobState, string]>([
    ['reverted', 'RelayRevertedError'],
    ['expired', 'RelayExpiredError']
  ])('rejects a %s job', async (state, name) => {
    const h = harness();
    h.jobs = [state];
    expect(await failure(h.submitter.resume(JOB))).toMatchObject({ name, id: OTHER_JOB, txHash: hashOf('f1') });
  });

  it('rejects a job that is still pending after the wait limit with the job', async () => {
    const h = harness();
    h.jobs = ['pending'];
    expect(await failure(h.submitter.resume(JOB))).toMatchObject({ name: 'RelayStillPendingError', job: JOB });
  });

  it('ends the wait at the limit when a retryAfter is longer than the time left', async () => {
    const h = harness();
    h.jobs = ['pending', new RelayApiError('rate_limited', 429, 'slow', 3600), 'pending'];
    expect(await failure(h.submitter.resume(JOB))).toMatchObject({ name: 'RelayStillPendingError', job: JOB });
    expect(h.clock.ms - START_MS).toBe(RELAY_WAIT_MS);
  });

  it('keeps a found job unknown when a later read answers a refusal code', async () => {
    const h = harness();
    const stale = new RelayApiError('stale_request', 409, 'stale');
    h.jobs = ['pending', stale];
    const error = await failure(h.submitter.resume(JOB));
    expect(error).toBeInstanceOf(RelayUnknownOutcomeError);
    expect(error).toMatchObject({ job: JOB, cause: stale });
  });

  it.each([
    ['before the deadline', START_SECONDS + 600],
    ['in the grace time after the deadline', START_SECONDS - 60],
    ['at the end of the grace time', START_SECONDS - RELAY_RESUME_GRACE_SECONDS]
  ])('keeps an unknown job unknown %s', async (_name, deadline) => {
    const h = harness();
    h.jobs = [notFound];
    const error = await failure(h.submitter.resume({ ...JOB, deadline }));
    expect(error).toBeInstanceOf(RelayUnknownOutcomeError);
    expect(error).toMatchObject({ job: { ...JOB, deadline }, cause: notFound });
  });

  it('reports an unknown job as not submitted after the grace time', async () => {
    const h = harness();
    h.jobs = [notFound];
    const deadline = START_SECONDS - RELAY_RESUME_GRACE_SECONDS - 1;
    const error = await failure(h.submitter.resume({ ...JOB, deadline }));
    expect(error).toBeInstanceOf(RelayNotSubmittedError);
    expect(error).toMatchObject({ job: { ...JOB, deadline }, id: OTHER_JOB });
  });

  it.each<[string, JobAnswer]>([
    ['a failed read', new RelayUnavailableError('network', 'down')],
    ['an answer for another job', { id: hashOf('0c'), state: 'succeeded', txHash: hashOf('f1') }]
  ])('keeps the job unknown after %s, also long after the deadline', async (_name, answer) => {
    const h = harness();
    h.jobs = [answer];
    const error = await failure(h.submitter.resume({ ...JOB, deadline: 0 }));
    expect(error).toBeInstanceOf(RelayUnknownOutcomeError);
  });

  it.each<[string, RelayJobRef]>([
    ['another chain', { ...JOB, chainId: 1 }],
    ['an id that is not a hash', { ...JOB, id: '0x12' }],
    ['a deadline that is not an integer', { ...JOB, deadline: 1.5 }],
    ['a negative deadline', { ...JOB, deadline: -1 }]
  ])('refuses a job with %s and reads nothing', async (_name, job) => {
    const h = harness();
    expect(await failure(h.submitter.resume(job))).toBeInstanceOf(TypeError);
    expect(h.jobQueries).toHaveLength(0);
  });

  it('follows the job that a submit recorded before its answer was lost', async () => {
    const h = harness();
    h.posts = [new RelayUnavailableError('timeout', 'slow')];
    h.jobs = [notFound];
    const options = hooks(h);
    expect(await failure(h.submitter.submit([CALL], options))).toBeInstanceOf(RelayUnknownOutcomeError);
    const [recorded] = options.refs;
    if (recorded === undefined) throw new Error('no job recorded');
    h.jobs = ['succeeded'];
    expect(await h.submitter.resume(recorded)).toEqual({ id: recorded.id, hash: hashOf('f1') });
    expect(recorded).toEqual({ chainId: CHAIN.chainId, id: digestOf(submitted(h)), deadline: DEADLINE });
  });
});

describe('check', () => {
  const JOB: RelayJobRef = { chainId: CHAIN.chainId, id: OTHER_JOB, deadline: START_SECONDS - 60 };
  const notFound = new RelayApiError('not_found', 404, 'no');

  it.each<RelayJobState>(['succeeded', 'reverted', 'expired', 'pending'])(
    'gives a %s job with its hash after one read, with no wait and no signature',
    async state => {
      const h = harness();
      h.jobs = [state];
      expect(await h.submitter.check({ ...JOB, id: upperHex(OTHER_JOB) })).toEqual({ state, hash: hashOf('f1') });
      expect(h.jobQueries).toEqual([{ id: OTHER_JOB, chainId: CHAIN.chainId }]);
      expect(h.sleeps).toHaveLength(0);
      expect(h.signRequests).toHaveLength(0);
    }
  );

  it.each([
    ['before the deadline', START_SECONDS + 600],
    ['at the end of the grace time', START_SECONDS - RELAY_RESUME_GRACE_SECONDS]
  ])('keeps a job that the relay does not know unknown %s', async (_name, deadline) => {
    const h = harness();
    h.jobs = [notFound];
    expect(await h.submitter.check({ ...JOB, deadline })).toEqual({ state: 'unknown', cause: notFound });
  });

  it('reports a job that the relay does not know as not submitted one second after the grace time', async () => {
    const h = harness();
    h.jobs = [notFound];
    const deadline = START_SECONDS - RELAY_RESUME_GRACE_SECONDS - 1;
    expect(await h.submitter.check({ ...JOB, deadline })).toEqual({ state: 'not-submitted' });
  });

  it.each<[string, JobAnswer]>([
    ['a failed read', new RelayUnavailableError('network', 'down')],
    ['an answer for another job id', { id: hashOf('0c'), state: 'succeeded', txHash: hashOf('f1') }]
  ])('keeps the job unknown after %s, also long after the deadline', async (_name, answer) => {
    const h = harness();
    h.jobs = [answer];
    const checked = await h.submitter.check({ ...JOB, deadline: 0 });
    expect(checked.state).toBe('unknown');
  });

  it('gives the guard error of an answer for another job as the cause', async () => {
    const h = harness();
    h.jobs = [{ id: hashOf('0c'), state: 'succeeded', txHash: hashOf('f1') }];
    expect(await h.submitter.check(JOB)).toEqual({ state: 'unknown', cause: expect.any(RelayMismatchError) });
  });

  it.each<[string, RelayJobRef]>([
    ['another chain', { ...JOB, chainId: 1 }],
    ['an id that is not a hash', { ...JOB, id: '0x12' }],
    ['a deadline that is not an integer', { ...JOB, deadline: 1.5 }]
  ])('refuses a job with %s and reads nothing', async (_name, job) => {
    const h = harness();
    expect(await failure(h.submitter.check(job))).toBeInstanceOf(TypeError);
    expect(h.jobQueries).toHaveLength(0);
  });
});

describe('the open jobs of a submit', () => {
  it('reports a job whose outcome is not known to a watch of its chain and address only', async () => {
    const h = harness();
    h.posts = [new RelayUnavailableError('timeout', 'slow')];
    h.jobs = [new RelayApiError('not_found', 404, 'no')];
    const own = watchOpenRelayJobs(CHAIN.chainId, upperHex(RELAY));
    const otherChain = watchOpenRelayJobs(1, RELAY);
    const otherAddress = watchOpenRelayJobs(CHAIN.chainId, TARGET);
    expect(await failure(h.submitter.submit([CALL]))).toBeInstanceOf(RelayUnknownOutcomeError);
    expect(own.jobs()).toEqual([refOf(h)]);
    expect(otherChain.jobs()).toEqual([]);
    expect(otherAddress.jobs()).toEqual([]);
    [own, otherChain, otherAddress].forEach(watch => watch.stop());
  });

  it('reports a job that is still pending after the wait limit', async () => {
    const h = harness();
    h.posts = ['pending'];
    h.jobs = ['pending'];
    const watch = watchOpenRelayJobs(CHAIN.chainId, RELAY);
    expect(await failure(h.submitter.submit([CALL]))).toBeInstanceOf(RelayStillPendingError);
    expect(watch.jobs()).toEqual([refOf(h)]);
    watch.stop();
  });

  it('reports no final job and no refusal, and nothing after the watch stops', async () => {
    const h = harness();
    h.posts = ['reverted'];
    const watch = watchOpenRelayJobs(CHAIN.chainId, RELAY);
    expect(await failure(h.submitter.submit([CALL]))).toBeInstanceOf(RelayRevertedError);
    h.posts = [new RelayApiError('bad_signature', 400, 'no')];
    expect(await failure(h.submitter.submit([CALL]))).toMatchObject({ code: 'bad_signature' });
    expect(watch.jobs()).toEqual([]);
    watch.stop();
    h.posts = [new RelayUnavailableError('timeout', 'slow')];
    h.jobs = [new RelayApiError('not_found', 404, 'no')];
    expect(await failure(h.submitter.submit([CALL]))).toBeInstanceOf(RelayUnknownOutcomeError);
    expect(watch.jobs()).toEqual([]);
  });

  it('refuses a watch of an address that is not valid', () => {
    expect(() => watchOpenRelayJobs(CHAIN.chainId, '0x12')).toThrow(TypeError);
  });
});
