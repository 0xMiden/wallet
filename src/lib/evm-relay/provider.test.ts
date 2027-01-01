/**
 * @jest-environment node
 */
import { encodeFunctionData, erc20Abi, type Address, type EIP1193Provider, type Hash, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, mainnet } from 'viem/chains';

import { planRelaySignature } from 'lib/miden/relay-key/sign-rules';
import type { RelaySignRequest, RelaySignResult } from 'lib/shared/types';

import { batchDigest, batchNonceOf, buildFeeCall, type BatchCall } from './batch';
import {
  RelayApiError,
  RelayProviderRpcError,
  RelayRefusedError,
  RelayRevertedError,
  RelayUnavailableError,
  RelayUnknownOutcomeError
} from './errors';
import {
  createRelayProvider,
  createRelayWalletClient,
  type RelayProvider,
  type RelayProviderOptions
} from './provider';
import type { RelayJobRef } from './submit';
import { CHAIN, EXECUTOR, FEE_RECIPIENT, NATIVE, QUOTE_PROOF, SALT, USDC, USDC_VALUE, upperHex } from './testing';
import type { RelayAccount, RelayJob, RelayJobState, RelaySubmission } from './types';

// Any key works: the relay key is the key of the relay address, so the signatures recover to RELAY.
const relayKey = privateKeyToAccount('0x1772fe91fd5a0e606a5fed77763cffebdf7d0a44f86be481c60319286db10e6f');
const RELAY: Address = `0x${relayKey.address.slice(2).toLowerCase()}`;
const TARGET: Address = '0x528e26b25a34a4a5d0dbda1d57d318153d2ed582';
const START_MS = 1_800_000_000_000;
const hashOf = (byte: string): Hash => `0x${byte.repeat(32)}`;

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

function digestOf(submission: RelaySubmission): Hex {
  const { chainId, evmAddress, batchNonce, salt, deadline, calls } = submission;
  return batchDigest(CHAIN.calibur, { chainId, evmAddress, executor: EXECUTOR, batchNonce, salt, deadline }, calls);
}

type JobAnswer = RelayJobState | RelayJob | Error;

interface Harness {
  provider: RelayProvider;
  options: RelayProviderOptions;
  accounts: RelayAccount[];
  posts: JobAnswer[];
  jobs: JobAnswer[];
  submissions: RelaySubmission[];
  signRequests: RelaySignRequest[];
  accountQueries: number;
  readRpc: jest.Mock<Promise<unknown>, [string, unknown]>;
}

function next<T>(answers: T[]): T {
  const answer = answers.length > 1 ? answers.shift() : answers[0];
  if (answer === undefined) throw new Error('no answer');
  return answer;
}

function jobOf(answer: JobAnswer, id: Hex, hash: Hash): RelayJob {
  if (answer instanceof Error) throw answer;
  return typeof answer === 'string' ? { id, state: answer, txHash: hash } : answer;
}

/** A provider over stub services. The stub backend signs under the real vault rule with the relay key. */
function harness(extra: Partial<RelayProviderOptions> = {}): Harness {
  const clock = { ms: START_MS };
  const state: Omit<Harness, 'provider' | 'options'> = {
    accounts: [relayAccount()],
    posts: ['succeeded'],
    jobs: [],
    submissions: [],
    signRequests: [],
    accountQueries: 0,
    readRpc: jest.fn(async (_method: string, _params: unknown): Promise<unknown> => '0x1')
  };
  const options: RelayProviderOptions = {
    chain: CHAIN,
    address: RELAY,
    rpcUrl: 'https://rpc.example',
    sign: async (request: RelaySignRequest): Promise<RelaySignResult> => {
      state.signRequests.push(request);
      const plan = planRelaySignature(request, { relayAddress: RELAY, chain: CHAIN, nowSeconds: clock.ms / 1000 });
      const signature = await relayKey.sign({ hash: plan.digest });
      switch (plan.op) {
        case 'authorization':
          return {
            op: 'authorization',
            authorization: { ...plan.authorization, r: SALT, s: SALT, yParity: 0 }
          };
        case 'batch':
          return { op: 'batch', digest: plan.digest, signature };
      }
    },
    fetchAccount: async () => {
      state.accountQueries += 1;
      return next(state.accounts);
    },
    postRelay: async submission => {
      state.submissions.push(submission);
      return jobOf(next(state.posts), digestOf(submission), hashOf('a1'));
    },
    fetchJob: async query => jobOf(next(state.jobs), query.id, hashOf('f1')),
    readRpc: state.readRpc,
    now: () => clock.ms,
    sleep: async ms => {
      clock.ms += ms;
    },
    ...extra
  };
  return Object.assign(state, { options, provider: createRelayProvider(options) });
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a failure');
    },
    (error: unknown) => error
  );
}

/** The first error of the `cause` chain that is an instance of `type`, or undefined. */
function causeOf<T extends Error>(error: unknown, type: new (...args: never[]) => T): T | undefined {
  let current = error;
  while (current instanceof Error) {
    if (current instanceof type) return current;
    current = current.cause;
  }
  return undefined;
}

function sendTransaction(provider: RelayProvider, tx: Record<string, unknown>): Promise<Hash> {
  return provider.request<Hash>({ method: 'eth_sendTransaction', params: [{ from: RELAY, ...tx }] });
}

const CALL: BatchCall = { to: TARGET, value: 0n, data: '0xcafe0001' };
const APPROVE_CALL: BatchCall = {
  to: USDC,
  value: 0n,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [TARGET, 5n] })
};
const DEDUCT = relayAccount({ mode: 'deduct', feeRecipient: FEE_RECIPIENT, feeTokens: [NATIVE, USDC] });

function submitted(h: Harness, index = 0): RelaySubmission {
  const submission = h.submissions[index];
  if (submission === undefined) throw new Error(`no submission ${index}`);
  return submission;
}

describe('createRelayProvider', () => {
  it('refuses a relay address that is not an address', () => {
    expect(() => createRelayProvider({ ...harness().options, address: '0x12' })).toThrow(TypeError);
  });

  it('fits the EIP-1193 provider type of viem and of the bridge flows', () => {
    const { provider } = harness({ address: upperHex(RELAY) });
    const eip1193: Pick<EIP1193Provider, 'request'> = provider;
    expect(typeof eip1193.request).toBe('function');
    expect(provider.chainId).toBe(CHAIN.chainId);
    expect(provider.address).toBe(RELAY);
    expect(provider.submitter.address).toBe(RELAY);
  });
});

describe('request: account and chain methods', () => {
  it.each(['eth_accounts', 'eth_requestAccounts'])('answers %s with the relay address', async method => {
    expect(await harness().provider.request({ method })).toEqual([RELAY]);
  });

  it('answers eth_chainId with the hex chain id', async () => {
    expect(await harness().provider.request({ method: 'eth_chainId' })).toBe('0x2105');
  });

  it('accepts a switch to its own chain', async () => {
    const { provider } = harness();
    expect(await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x2105' }] })).toBe(
      null
    );
  });

  it('refuses a switch to another chain with 4200', async () => {
    const error = await failure(
      harness().provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x1' }] })
    );
    expect(error).toBeInstanceOf(RelayProviderRpcError);
    expect(error).toMatchObject({ code: 4200 });
  });

  it.each([undefined, [], ['0x2105'], [{ chainId: 'base' }]])('refuses the switch parameters %p', async params => {
    const error = await failure(harness().provider.request({ method: 'wallet_switchEthereumChain', params }));
    expect(error).toMatchObject({ code: -32602 });
  });

  it.each([
    'personal_sign',
    'eth_sign',
    'eth_signTypedData',
    'eth_signTypedData_v4',
    'eth_signTransaction',
    'eth_sendRawTransaction',
    'wallet_showCallsStatus',
    'wallet_sendTransaction',
    'eth_newFilter'
  ])('refuses %s with 4200 and signs nothing', async method => {
    const h = harness();
    const error = await failure(h.provider.request({ method, params: [] }));
    expect(error).toBeInstanceOf(RelayProviderRpcError);
    expect(error).toMatchObject({ code: 4200 });
    expect(h.signRequests).toHaveLength(0);
  });
});

describe('request: read methods', () => {
  it.each(['eth_call', 'eth_getBalance', 'eth_getTransactionReceipt', 'eth_blockNumber', 'eth_estimateGas'])(
    'sends %s on to the chain RPC',
    async method => {
      const h = harness();
      const params = [{ to: TARGET }, 'latest'];
      expect(await h.provider.request({ method, params })).toBe('0x1');
      expect(h.readRpc).toHaveBeenCalledWith(method, params);
    }
  );

  it('sends empty parameters when the caller gives none', async () => {
    const h = harness();
    await h.provider.request({ method: 'eth_blockNumber' });
    expect(h.readRpc).toHaveBeenCalledWith('eth_blockNumber', []);
  });

  it('passes on the error of a read as it is', async () => {
    const h = harness();
    const revert = new RelayProviderRpcError(3, 'execution reverted', '0x08c379a0');
    h.readRpc.mockRejectedValueOnce(revert);
    expect(await failure(h.provider.request({ method: 'eth_call', params: [] }))).toBe(revert);
  });
});

describe('eth_sendTransaction', () => {
  it('relays one call through the submitter and gives the final hash', async () => {
    const h = harness();
    h.posts = ['pending'];
    h.jobs = ['succeeded'];
    const hash = await sendTransaction(h.provider, { to: TARGET, value: '0x10', data: '0xcafe0001', gas: '0x5208' });
    expect(hash).toBe(hashOf('f1'));
    expect(h.submissions).toHaveLength(1);
    expect(submitted(h).calls).toEqual([{ to: TARGET, value: 16n, data: '0xcafe0001' }]);
  });

  it('relays a transaction without data or value', async () => {
    const h = harness();
    expect(await sendTransaction(h.provider, { to: TARGET })).toBe(hashOf('a1'));
    expect(submitted(h).calls).toEqual([{ to: TARGET, value: 0n, data: '0x' }]);
  });

  it.each([
    ['input', { input: '0xCAFE0001' }],
    ['data and input that agree', { data: '0xcafe0001', input: '0xCAFE0001' }],
    ['a sender in upper case', { from: upperHex(RELAY), data: '0xcafe0001' }],
    ['a hex chain id', { chainId: '0x2105', data: '0xcafe0001' }],
    ['a number chain id', { chainId: 8453, data: '0xcafe0001' }],
    ['a target in upper case', { to: upperHex(TARGET), data: '0xcafe0001' }],
    [
      'gas fields, which it ignores',
      { data: '0xcafe0001', gas: '0x1', gasPrice: '0x1', maxFeePerGas: '0x2', nonce: '0x7', accessList: [] }
    ]
  ])('reads %s', async (_name, tx) => {
    const h = harness();
    await sendTransaction(h.provider, { to: TARGET, ...tx });
    expect(submitted(h).calls).toEqual([CALL]);
  });

  it.each([
    ['no parameters', undefined],
    ['a parameter that is not an object', ['0x01']],
    ['an empty list', []]
  ])('refuses %s with -32602', async (_name, params) => {
    const h = harness();
    const error = await failure(h.provider.request({ method: 'eth_sendTransaction', params }));
    expect(error).toMatchObject({ code: -32602 });
    expect(h.accountQueries).toBe(0);
  });

  it.each([
    ['a missing sender', { from: undefined }],
    ['another sender', { from: TARGET }]
  ])('refuses %s with 4100', async (_name, tx) => {
    const h = harness();
    const error = await failure(sendTransaction(h.provider, { to: TARGET, ...tx }));
    expect(error).toMatchObject({ code: 4100 });
    expect(h.signRequests).toHaveLength(0);
  });

  it.each([
    ['another chain', { chainId: '0x1' }],
    ['a chain id that is not a quantity', { chainId: 'base' }],
    ['a contract creation', { to: undefined }],
    ['a target that is not an address', { to: '0x1234' }],
    ['the zero target', { to: NATIVE }],
    ['the relay address as the target', { to: RELAY }],
    ['data and input that differ', { data: '0x01', input: '0x02' }],
    ['data that is not hex bytes', { data: '0x123' }],
    ['data that is not a string', { data: 5 }],
    ['a value that is not a quantity', { value: 16 }],
    ['a decimal value', { value: '16' }],
    ['a value of 2^256', { value: `0x1${'0'.repeat(64)}` }],
    ['an authorization list', { authorizationList: [] }],
    ['blobs', { blobs: ['0x01'] }],
    ['blob hashes', { blobVersionedHashes: [hashOf('01')] }],
    ['a blob fee', { maxFeePerBlobGas: '0x1' }]
  ])('refuses %s with -32602 and signs nothing', async (_name, tx) => {
    const h = harness();
    const error = await failure(sendTransaction(h.provider, { to: TARGET, ...tx }));
    expect(error).toBeInstanceOf(RelayProviderRpcError);
    expect(error).toMatchObject({ code: -32602 });
    expect(h.signRequests).toHaveLength(0);
    expect(h.submissions).toHaveLength(0);
  });
});

describe('sendCalls', () => {
  const APPROVE: BatchCall = {
    to: USDC,
    value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [TARGET, 5n] })
  };

  it('relays approve and the bridge call in one batch', async () => {
    const h = harness();
    expect(await h.provider.sendCalls([APPROVE, CALL])).toBe(hashOf('a1'));
    expect(h.submissions).toHaveLength(1);
    expect(submitted(h).calls).toEqual([APPROVE, CALL]);
  });

  it.each<[string, (provider: RelayProvider) => Promise<unknown>, BatchCall[]]>([
    ['a single send', provider => sendTransaction(provider, { to: TARGET }), [{ to: TARGET, value: 0n, data: '0x' }]],
    [
      'a batch',
      provider =>
        provider.request({
          method: 'wallet_sendCalls',
          params: [{ from: RELAY, calls: [{ to: TARGET, value: '0x0', data: '0xcafe0001' }] }]
        }),
      [CALL]
    ]
  ])('checks the calls of %s before the fee quote and the submit', async (_name, send, calls) => {
    const events: string[] = [];
    const checkCalls = jest.fn((_calls: BatchCall[]) => {
      events.push('checkCalls');
    });
    const h: Harness = harness({
      checkCalls,
      feeFor: async () => {
        events.push('feeFor');
        return { token: USDC, amount: 700n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF };
      },
      postRelay: async submission => {
        events.push('submit');
        return { id: digestOf(submission), state: 'succeeded', txHash: hashOf('a1') };
      }
    });
    h.accounts = [DEDUCT];

    await send(h.provider);

    expect(checkCalls.mock.calls).toEqual([[calls]]);
    expect(events).toEqual(['checkCalls', 'feeFor', 'submit']);
  });

  it('passes a checkCalls refusal on without quoting, signing or submitting', async () => {
    const refusal = new RelayRefusedError('target-not-allowed');
    const feeFor = jest.fn(async () => ({ token: USDC, amount: 700n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF }));
    const h = harness({
      checkCalls: () => {
        throw refusal;
      },
      feeFor
    });
    h.accounts = [DEDUCT];

    expect(await failure(h.provider.sendCalls([CALL]))).toBe(refusal);
    expect(feeFor).not.toHaveBeenCalled();
    expect(h.accountQueries).toBe(0);
    expect(h.signRequests).toHaveLength(0);
    expect(h.submissions).toHaveLength(0);
  });

  it.each<[string, BatchCall[]]>([
    ['no calls', []],
    ['the zero target', [{ ...CALL, to: NATIVE }]],
    ['the relay address as the target', [{ ...CALL, to: upperHex(RELAY) }]],
    ['a value of 2^256', [{ ...CALL, value: 1n << 256n }]]
  ])('refuses %s with -32602', async (_name, calls) => {
    const h = harness();
    expect(await failure(h.provider.sendCalls(calls))).toMatchObject({ code: -32602 });
    expect(h.accountQueries).toBe(0);
  });

  // Calibur runs the batch with `revertOnFailure`: a failed inner call reverts the whole transaction, whose receipt the
  // relay reads, so the job is `reverted` and `sendCalls` rejects with the mined hash instead of giving it.
  it('rejects a reverted batch with RelayRevertedError, which carries the mined hash', async () => {
    const h = harness();
    h.posts = ['reverted'];
    const error = await failure(h.provider.sendCalls([APPROVE, CALL]));
    expect(error).toBeInstanceOf(RelayRevertedError);
    expect(error).toMatchObject({ txHash: hashOf('a1') });
  });

  it('passes on a relay error as it is', async () => {
    const h = harness();
    const low = new RelayApiError('fee_too_low', 400, 'low');
    h.posts = [low];
    expect(await failure(h.provider.sendCalls([CALL]))).toBe(low);
  });
});

describe('EIP-5792', () => {
  const OWN_CHAIN = `0x${CHAIN.chainId.toString(16)}`;
  /** A call as `wallet_sendCalls` carries it: hex quantities, and no sender. */
  const wire = (call: BatchCall) => ({ to: call.to, data: call.data, value: `0x${call.value.toString(16)}` });
  const sendBatch = (provider: RelayProvider, calls: BatchCall[], request: Record<string, unknown> = {}) =>
    provider.request<{ id: Hash }>({
      method: 'wallet_sendCalls',
      params: [
        { version: '2.0.0', from: RELAY, chainId: OWN_CHAIN, atomicRequired: true, calls: calls.map(wire), ...request }
      ]
    });
  const RECEIPT = {
    status: '0x1',
    blockHash: hashOf('b1'),
    blockNumber: '0x10',
    gasUsed: '0x5208',
    transactionHash: hashOf('a1'),
    logs: []
  };

  describe('wallet_getCapabilities', () => {
    it.each<[string, unknown]>([
      ['no parameters', undefined],
      ['the relay address', [RELAY]],
      ['the relay address in another letter case, and its chain', [upperHex(RELAY), [OWN_CHAIN]]],
      ['a list that holds its chain', [RELAY, ['0x1', OWN_CHAIN]]]
    ])('reports atomic batches on its own chain for %s', async (_name, params) => {
      expect(await harness().provider.request({ method: 'wallet_getCapabilities', params })).toEqual({
        [OWN_CHAIN]: { atomic: { status: 'supported' } }
      });
    });

    it('reports nothing for other chains only', async () => {
      const params = [RELAY, ['0x1']];
      expect(await harness().provider.request({ method: 'wallet_getCapabilities', params })).toEqual({});
    });

    it('refuses another account with 4100', async () => {
      const error = await failure(harness().provider.request({ method: 'wallet_getCapabilities', params: [TARGET] }));
      expect(error).toMatchObject({ code: 4100 });
    });
  });

  describe('wallet_sendCalls', () => {
    it('relays the calls as ONE batch and gives the mined hash as the id', async () => {
      const h = harness();

      expect(await sendBatch(h.provider, [APPROVE_CALL, CALL])).toEqual({ id: hashOf('a1') });
      expect(h.submissions).toHaveLength(1);
      expect(submitted(h).calls).toEqual([APPROVE_CALL, CALL]);
    });

    it('takes a request with no sender, no chain id and a string of optional capabilities', async () => {
      const h = harness();
      const request = { from: undefined, chainId: undefined, capabilities: { paymasterService: { optional: true } } };

      expect(await sendBatch(h.provider, [CALL], request)).toEqual({ id: hashOf('a1') });
    });

    it('pays ONE reviewed fee for the batch in deduct mode', async () => {
      const fee = { token: USDC, amount: 7n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF };
      const feeFor = jest.fn(async () => fee);
      const h = harness({ feeFor });
      h.accounts = [DEDUCT];

      await sendBatch(h.provider, [APPROVE_CALL, CALL]);

      expect(feeFor).toHaveBeenCalledTimes(1);
      expect(feeFor).toHaveBeenCalledWith([APPROVE_CALL, CALL]);
      expect(submitted(h).calls).toEqual([
        APPROVE_CALL,
        CALL,
        buildFeeCall({ token: USDC, recipient: FEE_RECIPIENT, amount: 7n })
      ]);
    });

    it.each<[string, Record<string, unknown>, number]>([
      ['another sender', { from: TARGET }, 4100],
      ['another chain', { chainId: '0x1' }, -32602],
      ['no calls', { calls: [] }, -32602],
      ['calls that are not a list', { calls: 'calls' }, -32602],
      ['a call that is not an object', { calls: ['call'] }, -32602],
      ['a call with no target', { calls: [{ data: '0x' }] }, -32602],
      ['a capability that is not optional', { capabilities: { paymasterService: { url: 'https://p.example' } } }, 4200]
    ])('refuses %s, and signs and remembers nothing', async (_name, request, code) => {
      const h = harness();

      expect(await failure(sendBatch(h.provider, [CALL], request))).toMatchObject({ code });
      expect(h.signRequests).toHaveLength(0);
      // The refused request took no call, so the same call still goes out alone.
      expect(await sendTransaction(h.provider, wire(CALL))).toBe(hashOf('a1'));
    });

    it('refuses a request that is not an object with -32602', async () => {
      const error = await failure(harness().provider.request({ method: 'wallet_sendCalls', params: [] }));
      expect(error).toMatchObject({ code: -32602 });
    });

    it('passes on a relay error as it is', async () => {
      const h = harness();
      const refused = new RelayApiError('simulation_failed', 409, 'the batch reverts');
      h.posts = [refused];

      expect(await failure(sendBatch(h.provider, [APPROVE_CALL, CALL]))).toBe(refused);
    });
  });

  // The Epoch SDK sends the calls of a failed `wallet_sendCalls` again, one by one. The end of the batch is not always
  // known, so each of those sends could run a call two times.
  describe('a call of a batch, sent again alone', () => {
    it('is refused with 4100 after a batch succeeds', async () => {
      const h = harness();
      await sendBatch(h.provider, [APPROVE_CALL, CALL]);
      expect(await failure(sendTransaction(h.provider, wire(APPROVE_CALL)))).toMatchObject({ code: 4100 });
      expect(h.submissions).toHaveLength(1);
    });

    it.each<[string, JobAnswer]>([
      ['was refused', new RelayApiError('relayer_unfunded', 503, 'The relayer cannot pay the gas now.')],
      ['reverted', 'reverted']
    ])('gives the original error after a batch %s, and signs nothing for the single send', async (_name, post) => {
      const h = harness();
      h.posts = [post];
      const batchError = await failure(sendBatch(h.provider, [APPROVE_CALL, CALL]));
      const signed = h.signRequests.length;

      for (const call of [APPROVE_CALL, CALL]) {
        expect(await failure(sendTransaction(h.provider, wire(call)))).toBe(batchError);
      }
      expect(h.signRequests).toHaveLength(signed);
    });

    it('is refused after a batch whose end is not known', async () => {
      const h = harness();
      h.posts = [new Error('the answer was lost')];
      h.jobs = [new Error('the read failed')];
      const batchError = await failure(sendBatch(h.provider, [APPROVE_CALL, CALL]));
      expect(batchError).toBeInstanceOf(RelayUnknownOutcomeError);

      expect(await failure(sendTransaction(h.provider, wire(APPROVE_CALL)))).toBe(batchError);
      expect(h.submissions).toHaveLength(1);
    });

    it('matches the call in any letter case of its target', async () => {
      const h = harness();
      await sendBatch(h.provider, [CALL]);

      const error = await failure(sendTransaction(h.provider, { ...wire(CALL), to: upperHex(CALL.to) }));
      expect(error).toMatchObject({ code: 4100 });
    });

    it('does not stop another call, and does not stop the same call on another provider', async () => {
      const h = harness();
      await sendBatch(h.provider, [APPROVE_CALL, CALL]);

      const other: BatchCall = { ...CALL, data: '0xcafe0002' };
      expect(await sendTransaction(h.provider, wire(other))).toBe(hashOf('a1'));
      expect(await sendTransaction(harness().provider, wire(CALL))).toBe(hashOf('a1'));
    });
  });

  // A batch whose end is not known can still execute: the same calls, relayed again, could run two times.
  describe('a batch, sent again', () => {
    it('is refused with the first error after a batch whose end is not known, and signs nothing', async () => {
      const h = harness();
      h.posts = [new Error('the answer was lost')];
      h.jobs = [new Error('the read failed')];
      const batchError = await failure(sendBatch(h.provider, [APPROVE_CALL, CALL]));
      expect(batchError).toBeInstanceOf(RelayUnknownOutcomeError);
      const signed = h.signRequests.length;

      expect(await failure(sendBatch(h.provider, [APPROVE_CALL, CALL]))).toBe(batchError);
      // One call of that batch in another batch is refused too.
      expect(await failure(sendBatch(h.provider, [CALL]))).toBe(batchError);
      expect(h.submissions).toHaveLength(1);
      expect(h.signRequests).toHaveLength(signed);
    });

    it('is refused when it was queued behind a batch whose end is then not known', async () => {
      let lose: () => void = () => undefined;
      const lost = new Promise<never>((_resolve, reject) => {
        lose = () => reject(new Error('the answer was lost'));
      });
      const posted: RelaySubmission[] = [];
      const h = harness({
        postRelay: async submission => {
          posted.push(submission);
          return lost;
        }
      });
      h.jobs = [new Error('the read failed')];

      // The second and the third request arrive while the first batch is in flight: its end is not known yet.
      const first = failure(sendBatch(h.provider, [APPROVE_CALL, CALL]));
      const second = failure(sendBatch(h.provider, [APPROVE_CALL, CALL]));
      const third = failure(sendBatch(h.provider, [CALL]));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(posted).toHaveLength(1);
      const signed = h.signRequests.length;
      lose();

      const batchError = await first;
      expect(batchError).toBeInstanceOf(RelayUnknownOutcomeError);
      expect(await second).toBe(batchError);
      expect(await third).toBe(batchError);
      expect(posted).toHaveLength(1);
      expect(h.signRequests).toHaveLength(signed);
    });

    // A refusal that cannot pass with time: the submitter does not try it again itself, so the second batch is the
    // user's own new try.
    it('is relayed again after a batch that the relay refused with no job', async () => {
      const h = harness();
      h.posts = [new RelayApiError('target_not_allowed', 403, 'The target is not allowed.'), 'succeeded'];
      await failure(sendBatch(h.provider, [APPROVE_CALL, CALL]));

      expect(await sendBatch(h.provider, [APPROVE_CALL, CALL])).toEqual({ id: hashOf('a1') });
      expect(h.submissions).toHaveLength(2);
    });

    it('is relayed again after a batch that succeeded', async () => {
      const h = harness();
      await sendBatch(h.provider, [APPROVE_CALL, CALL]);

      expect(await sendBatch(h.provider, [APPROVE_CALL, CALL])).toEqual({ id: hashOf('a1') });
      expect(h.submissions).toHaveLength(2);
    });
  });

  describe('wallet_getCallsStatus', () => {
    it('gives the one receipt of a batch that this provider sent', async () => {
      const h = harness();
      const { id } = await sendBatch(h.provider, [APPROVE_CALL, CALL]);
      h.readRpc.mockResolvedValueOnce(RECEIPT);

      expect(await h.provider.request({ method: 'wallet_getCallsStatus', params: [upperHex(id)] })).toEqual({
        version: '2.0.0',
        id: upperHex(id),
        chainId: OWN_CHAIN,
        atomic: true,
        status: 200,
        receipts: [RECEIPT]
      });
      expect(h.readRpc).toHaveBeenLastCalledWith('eth_getTransactionReceipt', [upperHex(id)]);
    });

    it('reports a reverted receipt as 500, and a missing receipt as pending', async () => {
      const h = harness();
      const { id } = await sendBatch(h.provider, [CALL]);

      h.readRpc.mockResolvedValueOnce({ ...RECEIPT, status: '0x0' });
      expect(await h.provider.request({ method: 'wallet_getCallsStatus', params: [id] })).toMatchObject({
        status: 500
      });
      h.readRpc.mockResolvedValueOnce(null);
      expect(await h.provider.request({ method: 'wallet_getCallsStatus', params: [id] })).toMatchObject({
        status: 100,
        receipts: []
      });
    });

    it.each<[string, unknown]>([
      ['no id', []],
      ['an id that is not text', [7]],
      ['the hash of another transaction', [hashOf('c3')]]
    ])('refuses %s with -32602 and reads nothing', async (_name, params) => {
      const h = harness();
      await sendBatch(h.provider, [CALL]);
      h.readRpc.mockClear();

      expect(await failure(h.provider.request({ method: 'wallet_getCallsStatus', params }))).toMatchObject({
        code: -32602
      });
      expect(h.readRpc).not.toHaveBeenCalled();
    });
  });

  it('lets viem send a batch and read its status through the wallet client', async () => {
    const h = harness();
    const client = createRelayWalletClient(h.provider, base);
    h.readRpc.mockResolvedValue(RECEIPT);

    const { id } = await client.sendCalls({
      calls: [wire(APPROVE_CALL), wire(CALL)].map(call => ({ ...call, value: 0n }))
    });
    const status = await client.getCallsStatus({ id });

    expect(submitted(h).calls).toEqual([APPROVE_CALL, CALL]);
    expect(status.status).toBe('success');
    expect(status.receipts?.[0]?.transactionHash).toBe(hashOf('a1'));
  });
});

describe('the submit options', () => {
  it('uses a provider fee for one send at its quoted sequence', async () => {
    const events: string[] = [];
    const refs: RelayJobRef[] = [];
    const h = harness({
      beforeSign: async () => {
        events.push('beforeSign');
      },
      onJob: async job => {
        refs.push(job);
        events.push('onJob');
      },
      fee: { token: USDC, amount: 1000n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF }
    });
    h.accounts = [DEDUCT, { ...DEDUCT, sequence: 4n }];
    await sendTransaction(h.provider, { to: TARGET, data: '0xcafe0001' });
    const secondSend = await failure(h.provider.sendCalls([CALL]));
    expect(secondSend).toBeInstanceOf(RelayRefusedError);
    expect(secondSend).toMatchObject({ reason: 'quote-expired' });
    expect(events).toEqual(['beforeSign', 'onJob', 'beforeSign']);
    expect(refs.map(ref => ref.id)).toEqual(h.submissions.map(digestOf));
    expect(h.signRequests).toHaveLength(1);
    expect(h.submissions).toHaveLength(1);
    expect(submitted(h).calls).toEqual([CALL, buildFeeCall({ token: USDC, recipient: FEE_RECIPIENT, amount: 1000n })]);
  });

  it('queues each feeFor with its send, so the next quote sees the prior relay state', async () => {
    const events: string[] = [];
    const asked: BatchCall[][] = [];
    const fees = [700n, 900n];
    let releaseFirstRelay: (() => void) | undefined;
    const firstRelayGate = new Promise<void>(resolve => {
      releaseFirstRelay = resolve;
    });
    let firstRelayStarted: (() => void) | undefined;
    const firstRelayStartedGate = new Promise<void>(resolve => {
      firstRelayStarted = resolve;
    });
    let relayCount = 0;
    const h = harness({
      beforeSign: async () => {
        events.push('beforeSign');
      },
      postRelay: async submission => {
        h.submissions.push(submission);
        relayCount += 1;
        events.push(`relay-${relayCount}-started`);
        if (relayCount === 1) {
          firstRelayStarted?.();
          await firstRelayGate;
        }
        events.push(`relay-${relayCount}-finished`);
        return { id: digestOf(submission), state: 'succeeded', txHash: hashOf('a1') };
      },
      feeFor: async calls => {
        asked.push(calls);
        events.push('feeFor');
        const amount = fees[asked.length - 1];
        if (amount === undefined) throw new Error('no fee');
        // A real feeFor quotes the sequence of the account now: 3 for the first send, 4 once the first relay landed.
        const sequence = QUOTE_PROOF.sequence + BigInt(asked.length - 1);
        return { token: USDC, amount, tokenValue: USDC_VALUE, quote: { ...QUOTE_PROOF, sequence } };
      }
    });
    h.accounts = [DEDUCT, { ...DEDUCT, sequence: 4n }];
    // The first send is an eth_sendTransaction and the second a sendCalls: both go through the one queue.
    const first = sendTransaction(h.provider, { to: USDC, data: APPROVE_CALL.data });
    await firstRelayStartedGate;
    const second = h.provider.sendCalls([CALL]);
    expect(asked).toEqual([[APPROVE_CALL]]);
    releaseFirstRelay?.();
    expect(await Promise.all([first, second])).toEqual([hashOf('a1'), hashOf('a1')]);
    expect(asked).toEqual([[APPROVE_CALL], [CALL]]);
    expect(events).toEqual([
      'feeFor',
      'beforeSign',
      'relay-1-started',
      'relay-1-finished',
      'feeFor',
      'beforeSign',
      'relay-2-started',
      'relay-2-finished'
    ]);
    expect(h.submissions.map(submission => submission.batchNonce)).toEqual([batchNonceOf(3n), batchNonceOf(4n)]);
    expect(h.submissions.map(submission => submission.calls)).toEqual([
      [APPROVE_CALL, buildFeeCall({ token: USDC, recipient: FEE_RECIPIENT, amount: 700n })],
      [CALL, buildFeeCall({ token: USDC, recipient: FEE_RECIPIENT, amount: 900n })]
    ]);
  });

  it('renews the fee of a send through feeFor, with the refused fee, before a retry with a new signature', async () => {
    const ending = { ...QUOTE_PROOF, validUntil: START_MS / 1000 + 32 };
    const first = { token: USDC, amount: 700n, tokenValue: USDC_VALUE, quote: ending };
    const renewed = { token: USDC, amount: 900n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF };
    const asked: unknown[][] = [];
    const h = harness({
      feeFor: async (...args) => {
        asked.push(args);
        return asked.length === 1 ? first : renewed;
      }
    });
    h.accounts = [DEDUCT];
    h.posts = [new RelayApiError('relayer_unfunded', 503, 'The relayer cannot pay the gas now.'), 'succeeded'];
    await h.provider.sendCalls([CALL]);
    expect(asked).toEqual([[[CALL]], [[CALL], first]]);
    expect(h.submissions.map(submission => submission.calls[1])).toEqual([
      buildFeeCall({ token: USDC, recipient: FEE_RECIPIENT, amount: 700n }),
      buildFeeCall({ token: USDC, recipient: FEE_RECIPIENT, amount: 900n })
    ]);
  });

  it('signs nothing when feeFor throws, and passes its error on', async () => {
    const stop = new Error('the fee is above the review limit');
    const h = harness({ feeFor: () => Promise.reject(stop) });
    h.accounts = [DEDUCT];
    expect(await failure(h.provider.sendCalls([CALL]))).toBe(stop);
    expect(h.accountQueries).toBe(0);
    expect(h.signRequests).toHaveLength(0);
  });

  it('runs the next queued send after a send whose feeFor throws', async () => {
    const stop = new Error('the fee is above the review limit');
    const asked: BatchCall[][] = [];
    const h = harness({
      feeFor: async calls => {
        asked.push(calls);
        if (asked.length === 1) throw stop;
        return { token: USDC, amount: 900n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF };
      }
    });
    h.accounts = [DEDUCT];
    const first = h.provider.sendCalls([APPROVE_CALL]);
    const second = h.provider.sendCalls([CALL]);
    expect(await failure(first)).toBe(stop);
    expect(await second).toBe(hashOf('a1'));
    expect(asked).toEqual([[APPROVE_CALL], [CALL]]);
    expect(h.accountQueries).toBe(1);
    expect(h.signRequests).toHaveLength(1);
    expect(h.submissions.map(submission => submission.calls)).toEqual([
      [CALL, buildFeeCall({ token: USDC, recipient: FEE_RECIPIENT, amount: 900n })]
    ]);
  });

  it('turns a TypeError of feeFor (a call that the quote cannot take) into -32602', async () => {
    const h = harness({ feeFor: () => Promise.reject(new TypeError('relay: a quote takes 1 to 7 calls')) });
    expect(await failure(h.provider.sendCalls([CALL]))).toMatchObject({ code: -32602 });
    expect(h.signRequests).toHaveLength(0);
  });

  it('refuses a fee and feeFor together', () => {
    const feeFor = async () => ({ token: USDC, amount: 1n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF });
    expect(() =>
      harness({ fee: { token: USDC, amount: 1n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF }, feeFor })
    ).toThrow(TypeError);
  });

  describe('a recovery claim', () => {
    const recovery = { lockId: 42n };
    const fee = { token: USDC, amount: 1n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF };

    it('goes with each send, with no fee call', async () => {
      const h = harness({ recovery });
      h.accounts = [
        { ...DEDUCT, sponsorsRecovery: true },
        { ...DEDUCT, sponsorsRecovery: true, sequence: 4n }
      ];
      await sendTransaction(h.provider, { to: TARGET, data: '0xcafe0001' });
      await sendTransaction(h.provider, { to: TARGET, data: '0xcafe0002' });
      expect(h.submissions.map(submission => submission.recovery)).toEqual([recovery, recovery]);
      expect(h.submissions.map(submission => submission.calls)).toEqual([[CALL], [{ ...CALL, data: '0xcafe0002' }]]);
    });

    it.each<[string, Partial<RelayProviderOptions>]>([
      ['a fee', { fee }],
      ['feeFor', { feeFor: async () => fee }]
    ])('is refused together with %s', (_name, extra) => {
      expect(() => harness({ recovery, ...extra })).toThrow(TypeError);
    });

    it('refuses a batch of two calls with -32602 before any read', async () => {
      const h = harness({ recovery });
      expect(await failure(h.provider.sendCalls([APPROVE_CALL, CALL]))).toMatchObject({ code: -32602 });
      expect(h.accountQueries).toBe(0);
    });
  });

  it('gives the typed error of a failed send to onSendError before the caller gets it, and nothing on a success', async () => {
    const events: unknown[] = [];
    const refusal = new RelayApiError('fee_too_low', 400, 'no');
    const h = harness({
      onSendError: error => {
        events.push(error);
      }
    });
    h.posts = [refusal, 'succeeded'];
    const client = createRelayWalletClient(h.provider, base);
    await client.sendTransaction({ account: RELAY, chain: base, to: TARGET }).catch(() => events.push('caller'));
    await client.sendTransaction({ account: RELAY, chain: base, to: TARGET });
    expect(events).toEqual([refusal, 'caller']);
    expect(events[0]).toBe(refusal);
  });

  it('gives the job to onJob before an answer is lost, and the submitter resumes it', async () => {
    const refs: RelayJobRef[] = [];
    const h = harness({
      onJob: async job => {
        refs.push(job);
      }
    });
    h.posts = [new RelayUnavailableError('timeout', 'slow')];
    h.jobs = [new RelayApiError('not_found', 404, 'no')];
    expect(await failure(h.provider.sendCalls([CALL]))).toBeInstanceOf(RelayUnknownOutcomeError);
    const [job] = refs;
    if (job === undefined) throw new Error('no job recorded');
    h.jobs = ['succeeded'];
    expect(await h.provider.submitter.resume(job)).toEqual({ id: job.id, hash: hashOf('f1') });
  });
});

describe('createRelayWalletClient', () => {
  /** The provider with a record of each method that viem sends through the transport. */
  function recorded(provider: RelayProvider): { provider: RelayProvider; methods: string[] } {
    const methods: string[] = [];
    return {
      methods,
      provider: {
        ...provider,
        request: args => {
          methods.push(args.method);
          return provider.request(args);
        }
      }
    };
  }

  it('refuses a chain that is not the chain of the provider', () => {
    expect(() => createRelayWalletClient(harness().provider, mainnet)).toThrow(TypeError);
  });

  it('turns sendTransaction into exactly one relay POST with the same call', async () => {
    const h = harness();
    const spy = recorded(h.provider);
    const client = createRelayWalletClient(spy.provider, base);
    const hash = await client.sendTransaction({
      account: RELAY,
      chain: base,
      to: TARGET,
      value: 7n,
      data: '0xcafe0001'
    });
    expect(hash).toBe(hashOf('a1'));
    expect(h.submissions).toHaveLength(1);
    expect(submitted(h).calls).toEqual([{ to: TARGET, value: 7n, data: '0xcafe0001' }]);
    expect(spy.methods).toEqual(['eth_chainId', 'eth_sendTransaction']);
  });

  it('turns writeContract into exactly one relay POST with the encoded call', async () => {
    const h = harness();
    const spy = recorded(h.provider);
    const client = createRelayWalletClient(spy.provider, base);
    await client.writeContract({
      account: RELAY,
      chain: base,
      address: USDC,
      abi: erc20Abi,
      functionName: 'approve',
      args: [TARGET, 5n]
    });
    expect(h.submissions).toHaveLength(1);
    expect(submitted(h).calls).toEqual([
      { to: USDC, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [TARGET, 5n] }) }
    ]);
    expect(spy.methods).toEqual(['eth_chainId', 'eth_sendTransaction']);
  });

  it('keeps a refusal reachable through the cause chain of the viem error', async () => {
    const h = harness();
    h.accounts = [relayAccount({ allowedTargets: [USDC] })];
    const client = createRelayWalletClient(h.provider, base);
    const error = await failure(client.sendTransaction({ account: RELAY, chain: base, to: TARGET }));
    expect(causeOf(error, RelayRefusedError)).toMatchObject({ reason: 'target-not-allowed' });
    expect(h.signRequests).toHaveLength(0);
  });

  it('keeps an unknown outcome and its job reachable through the cause chain', async () => {
    const h = harness();
    h.posts = [new RelayUnavailableError('network', 'down')];
    h.jobs = [new RelayApiError('not_found', 404, 'no')];
    const client = createRelayWalletClient(h.provider, base);
    const error = await failure(client.sendTransaction({ account: RELAY, chain: base, to: TARGET }));
    expect(causeOf(error, RelayUnknownOutcomeError)?.job.id).toBe(digestOf(submitted(h)));
  });
});
