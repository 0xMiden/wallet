/**
 * @jest-environment node
 */
import {
  COMPACT_ABI,
  createLockTag,
  EpochIntentSDK,
  getAllocatorId,
  getTokenId
} from '@epoch-protocol/epoch-intents-sdk';
import { executeWalletBatch } from '@epoch-protocol/epoch-intents-sdk/dist/batch.js';
import { resolveWalletBatchStrategy } from '@epoch-protocol/epoch-intents-sdk/dist/gasless/capability.js';
import { executeWalletCallsSequential } from '@epoch-protocol/epoch-intents-sdk/dist/services/shared.js';
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  isHex,
  type Address,
  type Hash,
  type Hex,
  type WalletClient
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';

import { batchDigest } from 'lib/evm-relay/batch';
import { relaySubmissionBody } from 'lib/evm-relay/client';
import { RelayApiError } from 'lib/evm-relay/errors';
import { createRelayProvider, createRelayWalletClient, type RelaySendHooks } from 'lib/evm-relay/provider';
import { RELAY_RETRY_ATTEMPTS } from 'lib/evm-relay/retry';
import { CHAIN, EXECUTOR, FEE_RECIPIENT, NATIVE, SALT } from 'lib/evm-relay/testing';
import type { RelayAccount, RelaySubmission } from 'lib/evm-relay/types';
import { planRelaySignature } from 'lib/miden/relay-key/sign-rules';
import type { RelaySignRequest, RelaySignResult } from 'lib/shared/types';
import { isRecord } from 'lib/update/guards';

import {
  cancelLockWithdrawal,
  finishLockWithdrawal,
  retryLockedDeposit,
  startLockWithdrawal
} from './bridge-in-recovery';

// The Epoch SDK's EVM-collateral deposit (`depositToCompact`) through the relay provider: the wallet-client calls it
// makes, and how the relay answers each. These tests drive the SDK's own functions over a relay wallet client.

const relayKey = privateKeyToAccount('0x1772fe91fd5a0e606a5fed77763cffebdf7d0a44f86be481c60319286db10e6f');
const RELAY: Address = `0x${relayKey.address.slice(2).toLowerCase()}`;
const SEPOLIA_RELAY = { ...CHAIN, key: 'sepolia', chainId: sepolia.id };
const TOKEN: Address = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
const COMPACT: Address = '0x00000000000000171ede64904551eedf3c6c9788';
const DEPOSIT_DATA: Hex = '0xcafe0001';
const START_MS = 1_800_000_000_000;

function relayAccount(): RelayAccount {
  return {
    chainId: sepolia.id,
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
    relayerFunded: true
  };
}

function receiptOf(hash: unknown): Record<string, unknown> {
  return {
    blockHash: `0x${'b0'.repeat(32)}`,
    blockNumber: '0x10',
    contractAddress: null,
    cumulativeGasUsed: '0x1',
    effectiveGasPrice: '0x1',
    from: EXECUTOR,
    gasUsed: '0x1',
    logs: [],
    logsBloom: `0x${'00'.repeat(256)}`,
    status: '0x1',
    to: RELAY,
    transactionHash: hash,
    transactionIndex: '0x0',
    type: '0x2'
  };
}

interface RelayWalletOptions {
  /** The relay refuses every batch that it gets with this error. */
  postError?: RelayApiError;
  /** The answer of `GET /v1/account`. */
  account?: RelayAccount;
  hooks?: RelaySendHooks;
}

/** A relay wallet client on Sepolia over stub relay services, with a record of each request that viem sends. */
function relayWalletClient({ postError, account = relayAccount(), hooks }: RelayWalletOptions = {}): {
  client: WalletClient;
  submissions: RelaySubmission[];
  methods: string[];
  signRequests: RelaySignRequest[];
} {
  const clock = { ms: START_MS };
  const submissions: RelaySubmission[] = [];
  const methods: string[] = [];
  const signRequests: RelaySignRequest[] = [];
  const provider = createRelayProvider({
    ...hooks,
    chain: SEPOLIA_RELAY,
    address: RELAY,
    rpcUrl: 'https://rpc.example',
    sign: async (request: RelaySignRequest): Promise<RelaySignResult> => {
      signRequests.push(request);
      const plan = planRelaySignature(request, {
        relayAddress: RELAY,
        chain: SEPOLIA_RELAY,
        nowSeconds: clock.ms / 1000
      });
      const signature = await relayKey.sign({ hash: plan.digest });
      switch (plan.op) {
        case 'authorization':
          return { op: 'authorization', authorization: { ...plan.authorization, r: SALT, s: SALT, yParity: 0 } };
        case 'batch':
          return { op: 'batch', digest: plan.digest, signature };
      }
    },
    fetchAccount: async () => account,
    postRelay: async submission => {
      submissions.push(submission);
      if (postError !== undefined) throw postError;
      const hash: Hash = `0x${String(submissions.length).padStart(2, '0').repeat(32)}`;
      const { chainId, evmAddress, batchNonce, salt, deadline, calls } = submission;
      const id: Hex = batchDigest(
        SEPOLIA_RELAY.calibur,
        { chainId, evmAddress, executor: EXECUTOR, batchNonce, salt, deadline },
        calls
      );
      return { id, state: 'succeeded', txHash: hash };
    },
    fetchJob: async () => {
      throw new Error('no job read expected');
    },
    readRpc: async (method, params) => {
      switch (method) {
        case 'eth_blockNumber':
          return '0x10';
        case 'eth_getTransactionReceipt':
          return receiptOf(Array.isArray(params) ? params[0] : undefined);
        default:
          throw new Error(`unexpected read ${method}`);
      }
    },
    now: () => clock.ms,
    sleep: async ms => {
      clock.ms += ms;
    }
  });
  const recorded = {
    ...provider,
    request: <T = unknown>(args: { method: string; params?: unknown }): Promise<T> => {
      methods.push(args.method);
      return provider.request<T>(args);
    }
  };
  return { client: createRelayWalletClient(recorded, sepolia), submissions, methods, signRequests };
}

// The recovery entry points of the wallet run below over the real SDK and the relay provider. Only the wallet's own
// seams are replaced: the source lookup, the client and SDK getters (which give the relay wallet client), and storage.
let mockHeldRow: Record<string, unknown> | undefined;
jest.mock('lib/miden/repo', () => ({
  transactions: {
    get: async () => mockHeldRow,
    where: (key: string | { id: string }) => {
      const rows = () => (mockHeldRow === undefined ? [] : [mockHeldRow]);
      const query = {
        toArray: async () => rows(),
        modify: async (change: (row: Record<string, unknown>) => void) => rows().forEach(change)
      };
      return typeof key === 'string' ? { equals: () => query } : query;
    }
  }
}));
jest.mock('lib/miden/front/storage', () => ({
  fetchFromStorage: async () => null,
  putToStorage: async () => undefined
}));
jest.mock('lib/miden/activity/bridge-in', () => ({ registerPendingBridgeIn: async () => undefined }));
jest.mock('lib/walletconnect/receipt', () => ({ waitForEvmReceipt: async () => undefined }));
jest.mock('lib/remote-config/values', () => ({ getEpochAllocatorUrl: () => 'https://allocator.test' }));
jest.mock('lib/evm-relay/source', () => ({
  findRelaySource: (address: string) => ({ accountPublicKey: 'miden-account', address }),
  isRelayAccountAddress: () => true
}));
const mockBuildClient = jest.fn<WalletClient, [RelaySendHooks | undefined]>();
jest.mock('./client', () => ({
  getEvmSourceConnection: async (address: string, chainId: number) => ({
    address,
    chainId,
    isNative: false,
    isRelay: true
  }),
  getEvmConnection: async () => ({ isNative: false }),
  switchWebWalletChain: jest.fn(),
  epochChain: () => sepolia,
  buildEpochWalletClient: async (_address: string, opts?: { relayHooks?: RelaySendHooks }) =>
    mockBuildClient(opts?.relayHooks)
}));
jest.mock('./sdk', () => ({
  getEpochSdk: async (opts: { allocatorUrl: string; relayHooks?: RelaySendHooks }) =>
    new EpochIntentSDK({ apiBaseUrl: opts.allocatorUrl, walletClient: mockBuildClient(opts.relayHooks) })
}));
// It reads the store and the config runtime of the realm. The recovery needs only the token of a lock id.
jest.mock('./bridge-in-lock-scan', () => ({ compactLockToken: () => TOKEN }));

describe('the Epoch SDK deposit path through the relay provider', () => {
  const approve = {
    to: TOKEN,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [COMPACT, 5n] }),
    value: 0n
  };
  const deposit = { to: COMPACT, data: DEPOSIT_DATA, value: 0n };

  it.each<[string, Hex]>([
    // The relay address delegates to Calibur, which is not an Epoch implementation.
    ['an address that delegates to Calibur', `0xef0100${CHAIN.calibur.address.slice(2)}`],
    // Before its first relay the address has no code: only the capability answer says that it can batch.
    ['an address with no delegation yet', '0x']
  ])('picks the atomic strategy for %s: the relay reports atomic batches', async (_name, code) => {
    const { client, methods } = relayWalletClient();
    const publicClient = createPublicClient({ chain: sepolia, transport: custom({ request: async () => code }) });

    await expect(
      resolveWalletBatchStrategy({ walletClient: client, chainId: sepolia.id, user: RELAY, publicClient })
    ).resolves.toEqual({ mode: 'atomic' });
    expect(methods).toEqual(['wallet_getCapabilities']);
  });

  it('relays approve and the Compact deposit as ONE batch through the wallet batch of the SDK', async () => {
    const { client, submissions, methods } = relayWalletClient();

    const receipts = await executeWalletBatch({
      walletClient: client,
      chainId: sepolia.id,
      account: RELAY,
      calls: [approve, deposit],
      forceAtomic: true
    });

    // One relay POST holds the two calls, in order. The SDK takes the mined hash from the one receipt of the batch.
    expect(submissions.map(submission => submission.calls)).toEqual([[approve, deposit]]);
    expect(receipts.map(receipt => receipt.transactionHash)).toEqual([`0x${'01'.repeat(32)}`]);
    expect(methods.filter(method => method.startsWith('wallet_'))).toEqual([
      'wallet_sendCalls',
      'wallet_getCallsStatus'
    ]);
  });

  // After a failed wallet batch, the SDK sends the same calls again one by one (`depositToCompact`). The end of a
  // failed batch is not always known, so the relay provider refuses those sends.
  it('gives the SDK the gas balance error when it tries a single send after a failed batch', async () => {
    const postError = new RelayApiError('relayer_unfunded', 503, 'The relayer cannot pay the gas now.');
    const { client, submissions } = relayWalletClient({ postError });
    const account = client.account;
    if (account === undefined) throw new Error('the relay wallet client has no account');
    const batch = { walletClient: client, chainId: sepolia.id, account: RELAY, calls: [approve, deposit] };
    await expect(executeWalletBatch({ ...batch, forceAtomic: true })).rejects.toThrow();

    await expect(
      executeWalletCallsSequential(
        { apiBaseUrl: 'https://allocator.test', walletClient: client },
        [approve, deposit],
        account
      )
    ).rejects.toThrow(postError.message);
    // Only the tries of the refused batch (the backoff series of the submitter) reached the relay.
    expect(submissions).toHaveLength(RELAY_RETRY_ATTEMPTS);
    expect(submissions.every(submission => submission.calls.length === 2)).toBe(true);
  });

  // The single sends of a flow that never asked for a batch: each call is its own relay.
  it('relays approve and the Compact deposit as one batch each, in order, and gives the last mined hash', async () => {
    const { client, submissions, methods } = relayWalletClient();
    const account = client.account;
    if (account === undefined) throw new Error('the relay wallet client has no account');

    const hash = await executeWalletCallsSequential(
      { apiBaseUrl: 'https://allocator.test', walletClient: client },
      [approve, deposit],
      account
    );

    expect(submissions.map(submission => submission.calls)).toEqual([[approve], [deposit]]);
    expect(hash).toBe(`0x${'02'.repeat(32)}`);
    // Each call: viem checks the chain, sends one transaction (one relay POST), and reads the mined receipt.
    expect(methods).toEqual([
      'eth_chainId',
      'eth_sendTransaction',
      'eth_getTransactionReceipt',
      'eth_chainId',
      'eth_sendTransaction',
      'eth_getTransactionReceipt'
    ]);
  });
});

describe('the recovery of a relay sponsor through the Epoch SDK, in deduct mode', () => {
  const ALLOCATOR: Address = '0x1111111111111111111111111111111111111111';
  const LOCK_ID = getTokenId(createLockTag(3n, 1n, getAllocatorId(ALLOCATOR)), BigInt(TOKEN));
  const REF = { sponsorAddress: RELAY, chainId: sepolia.id, lockId: LOCK_ID.toString() };
  const HEALTH = {
    status: 'healthy',
    allocatorAddresses: { [sepolia.id]: ALLOCATOR },
    arbiterAddresses: { [sepolia.id]: ALLOCATOR },
    compactAddresses: { [sepolia.id]: COMPACT },
    compactLockResetPeriod: 3,
    compactLockScope: 1,
    compactExpirySeconds: 3600,
    compactExpiryBufferSeconds: 60,
    midenRecallBufferBlocks: 1,
    midenVirtualChainId: 999999999,
    midenTestnetVirtualChainId: 999999999,
    midenMainnetVirtualChainId: 999999998
  };
  const DISABLED = 0;
  const ENABLED = 2;
  const originalFetch = globalThis.fetch;
  /** The forced withdrawal status that the chain reports. */
  let status = DISABLED;
  /** The answer of the allocator to the new allocation. */
  let allocation: Record<string, unknown> = { success: true };
  let relay: ReturnType<typeof relayWalletClient>[] = [];

  /** A read of The Compact: the status of the forced withdrawal, or the balance of the lock. */
  function compactRead(data: unknown): Hex {
    if (!isHex(data)) throw new Error('a read has calldata');
    const { functionName } = decodeFunctionData({ abi: COMPACT_ABI, data });
    switch (functionName) {
      case 'getForcedWithdrawalStatus':
        return encodeAbiParameters([{ type: 'uint8' }, { type: 'uint256' }], [status, 990n]);
      case 'balanceOf':
        return encodeAbiParameters([{ type: 'uint256' }], [5n]);
      default:
        throw new Error(`unexpected read ${functionName}`);
    }
  }

  function rpcResult(method: string, params: unknown[]): unknown {
    switch (method) {
      case 'eth_call': {
        const [call] = params;
        return compactRead(typeof call === 'object' && call !== null ? Reflect.get(call, 'data') : undefined);
      }
      case 'eth_blockNumber':
        return '0x10';
      case 'eth_getTransactionReceipt':
        return receiptOf(params[0]);
      default:
        throw new Error(`unexpected RPC ${method}`);
    }
  }

  /** The allocator service and the chain RPC, which the SDK reads with `fetch`. */
  async function stubFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = input instanceof Request ? input.url : String(input);
    switch (true) {
      case url === 'https://allocator.test/health':
        return Response.json(HEALTH);
      case url.startsWith('https://allocator.test/suggested-nonce/'):
        return Response.json({ nonce: '0x4d' });
      case url === 'https://allocator.test/compact':
        return Response.json(allocation);
      default: {
        const request: unknown = JSON.parse(input instanceof Request ? await input.text() : String(init?.body));
        if (!isRecord(request)) throw new Error('an RPC request is an object');
        const params: unknown[] = Array.isArray(request.params) ? request.params : [];
        return Response.json({ jsonrpc: '2.0', id: request.id, result: rpcResult(String(request.method), params) });
      }
    }
  }

  const deductAccount = (sponsorsRecovery?: boolean): RelayAccount => ({
    ...relayAccount(),
    mode: 'deduct',
    feeRecipient: FEE_RECIPIENT,
    feeTokens: [NATIVE],
    relayerFunded: null,
    ...(sponsorsRecovery === undefined ? {} : { sponsorsRecovery })
  });

  /** Gives each recovery a relay wallet client over `options`, with the hooks that the recovery asks for. */
  function useRelay(options: Omit<RelayWalletOptions, 'hooks'>): void {
    mockBuildClient.mockImplementation(hooks => {
      const built = relayWalletClient({ ...options, hooks });
      relay.push(built);
      return built.client;
    });
  }

  /** The function and the JSON body of each `POST /v1/relay`, in order. */
  const posts = () =>
    relay
      .flatMap(built => built.submissions)
      .map(submission => {
        const [call] = submission.calls;
        if (call === undefined) throw new Error('a batch has a call');
        return {
          name: decodeFunctionData({ abi: COMPACT_ABI, data: call.data }).functionName,
          to: call.to,
          body: relaySubmissionBody(submission)
        };
      });
  const signed = () => relay.flatMap(built => built.signRequests);

  function holdLockedRow(): void {
    mockHeldRow = {
      id: 'row-1',
      type: 'bridged-receive',
      extraInputs: {
        provider: 'epoch',
        phase: 'failed',
        sourceAddress: RELAY,
        sourceAmount: '5',
        sourceSymbol: 'USDC',
        epochLockedDeposit: {
          ...REF,
          tokenAddress: TOKEN,
          isNative: false,
          amount: '5',
          taskTypeString: 'address tokenIn,uint256 tokenInAmount',
          intentData: { tokenIn: TOKEN, tokenInAmount: '0' },
          lockedAt: 1
        }
      }
    };
  }

  beforeEach(() => {
    status = DISABLED;
    allocation = { success: true };
    relay = [];
    mockHeldRow = undefined;
    Object.defineProperty(globalThis, 'fetch', { value: stubFetch, writable: true, configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(globalThis, 'fetch', { value: originalFetch, writable: true, configurable: true });
  });

  it.each<[string, number, () => Promise<unknown>, string[]]>([
    ['initateDepositWithdrawal', DISABLED, () => startLockWithdrawal(REF), ['enableForcedWithdrawal']],
    ['withdrawToken', ENABLED, () => finishLockWithdrawal(REF), ['forcedWithdrawal']],
    ['disableForcedWithdrawal', ENABLED, () => cancelLockWithdrawal(REF), ['disableForcedWithdrawal']],
    [
      'the two sends of a retry',
      ENABLED,
      async () => {
        holdLockedRow();
        await retryLockedDeposit('row-1');
      },
      ['disableForcedWithdrawal', 'register']
    ]
  ])('posts %s with the claim, one call and no fee', async (_name, chainStatus, run, names) => {
    status = chainStatus;
    useRelay({ account: deductAccount(true) });

    await run();

    expect(posts().map(post => post.name)).toEqual(names);
    for (const { to, body } of posts()) {
      expect(to).toBe(COMPACT);
      expect(body.calls).toHaveLength(1);
      expect(body.recovery).toEqual({ lockId: LOCK_ID.toString() });
      expect(body).not.toHaveProperty('quote');
    }
  });

  it('sends no claim when the relay sponsors every batch', async () => {
    useRelay({});
    await startLockWithdrawal(REF);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]?.body).not.toHaveProperty('recovery');
  });

  it('refuses before any signature on an older service, with the typed error that the SDK drops', async () => {
    useRelay({ account: deductAccount() });
    await expect(startLockWithdrawal(REF)).rejects.toMatchObject({
      name: 'LockedDepositError',
      reason: 'relayNotSponsored',
      cause: { name: 'RelayRefusedError', reason: 'recovery-not-sponsored' }
    });
    expect(signed()).toHaveLength(0);
    expect(posts()).toHaveLength(0);
  });

  it('keeps the refusal of the service through the SDK and through viem', async () => {
    const limit = new RelayApiError('rate_limited', 429, 'The limit is reached.', 3600);
    useRelay({ account: deductAccount(true), postError: limit });
    // The SDK sends the withdrawal; the wallet itself sends the register of a retry.
    await expect(startLockWithdrawal(REF)).rejects.toMatchObject({ reason: 'relayLimited', cause: limit });
    holdLockedRow();
    await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'relayLimited', cause: limit });
  });

  it('passes on an allocator refusal after the relay sends as it is', async () => {
    useRelay({ account: deductAccount(true) });
    allocation = { success: false, error: 'Nonce has already been used' };
    holdLockedRow();
    await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({
      name: 'APIError',
      message: 'Nonce has already been used'
    });
    expect(posts().map(post => post.name)).toEqual(['register']);
  });
});
