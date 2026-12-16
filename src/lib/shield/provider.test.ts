/**
 * @jest-environment node
 */
import {
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { STANDARD_NONCE_KEY, batchDigest, batchNonceOf, type BatchCall } from 'lib/evm-relay/batch';
import { RelayApiError, RelayMismatchError, RelayRefusedError, RelayUnavailableError } from 'lib/evm-relay/errors';
import {
  RELAY_DEADLINE_SECONDS,
  RELAY_FEE_RENEW_MARGIN_SECONDS,
  RELAY_RESUME_GRACE_SECONDS
} from 'lib/evm-relay/submit';
import type { IShieldBurner, IShieldRelayJob } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { ShieldSignRuleError } from 'lib/miden/shield-key/sign-rules';
import type { RelayChainConfig } from 'lib/remote-config/schema';

import {
  ERC721_APPROVAL_ALL_ABI,
  PERMIT2_APPROVE_ABI,
  SHIELD_CANONICAL_PERMIT2,
  SHIELD_CHAIN_METADATA
} from './constants';
import {
  ShieldProviderRpcError,
  buildJitEthUnwrapCalls,
  clampCallApproval,
  createShieldEip1193Provider,
  dexieShieldRelayStore,
  extractApprovalIntents,
  type ShieldConfirmContext,
  type ShieldConfirmDecision,
  type ShieldProviderDeps,
  type ShieldRelayStore
} from './provider';

const BURNER_ACCT = privateKeyToAccount('0x2222222222222222222222222222222222222222222222222222222222222222');
const BURNER_ADDR = BURNER_ACCT.address.toLowerCase() as Address;
const EXECUTOR: Address = '0x00000000000000000000000000000000000000e1';
const FEE_RECIPIENT: Address = '0x00000000000000000000000000000000000000fe';
const TARGET: Address = '0x528e26b25a34a4a5d0dbda1d57d318153d2ed582';
const SPENDER: Address = '0x3333333333333333333333333333333333333333';
const CALIBUR_PIN_ADDRESS: Address = '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00';
const USDC = SHIELD_CHAIN_METADATA[8453]!.usdc;
const WETH = SHIELD_CHAIN_METADATA[8453]!.wrappedNative;
const SALT: Hex = `0x${'00'.repeat(12)}${CALIBUR_PIN_ADDRESS.slice(2)}`;
const NOW_MS = 1_800_000_000_000;

const CHAIN_CFG: RelayChainConfig = {
  key: 'base',
  chainId: 8453,
  executor: EXECUTOR,
  calibur: {
    address: CALIBUR_PIN_ADDRESS,
    runtimeHash: `0x${'ab'.repeat(32)}`,
    domainName: 'Calibur',
    domainVersion: '1.0.0'
  },
  maxFeeMicroUsd: 50_000,
  feeRecipient: FEE_RECIPIENT
};

function makeBurner(overrides: Partial<IShieldBurner> = {}): IShieldBurner {
  return {
    origin: 'https://app.uniswap.org',
    accountPublicKey: 'miden-acct-1',
    siteIndex: 0,
    epoch: 0,
    retry: 0,
    address: BURNER_ADDR,
    mode: 'sticky',
    chainId: 8453,
    dirtyApprovals: false,
    activeApprovals: [],
    createdAt: NOW_MS,
    lastActiveAt: NOW_MS,
    ...overrides
  };
}

function memoryStore(): ShieldRelayStore & { jobs: Map<string, IShieldRelayJob> } {
  const jobs = new Map<string, IShieldRelayJob>();
  return {
    jobs,
    async putJob(job) {
      jobs.set(job.jobId.toLowerCase(), job);
    },
    async getJob(jobId, origin) {
      const job = jobs.get(jobId.toLowerCase());
      if (!job) return undefined;
      if (origin !== undefined && job.origin.toLowerCase() !== origin.toLowerCase()) return undefined;
      return job;
    },
    async getJobByBatchId(batchId, origin) {
      for (const job of jobs.values()) {
        if (job.batchId?.toLowerCase() !== batchId.toLowerCase()) continue;
        if (origin !== undefined && job.origin.toLowerCase() !== origin.toLowerCase()) continue;
        return job;
      }
      return undefined;
    },
    async deleteJob(jobId, origin) {
      const existing = jobs.get(jobId.toLowerCase());
      if (!existing) return;
      if (origin !== undefined && existing.origin.toLowerCase() !== origin.toLowerCase()) return;
      jobs.delete(jobId.toLowerCase());
    }
  };
}

function harness(overrides: Partial<ShieldProviderDeps> = {}) {
  let burner = makeBurner();
  const store = memoryStore();
  const sleeps: number[] = [];
  const confirms: ShieldConfirmContext[] = [];
  const submittedBatches: { batchNonce: bigint; calls: BatchCall[] }[] = [];
  let jobPolls = 0;

  const deps: ShieldProviderDeps = {
    origin: 'https://app.uniswap.org',
    accountPublicKey: 'miden-acct-1',
    now: () => NOW_MS,
    sleep: async ms => {
      sleeps.push(ms);
    },
    relayStore: store,
    getRelayChainConfig: () => CHAIN_CFG,
    getBurner: async () => burner,
    getOrCreateBurner: async (_pk, _origin, chainId, mode) => {
      burner = { ...burner, chainId, ...(mode ? { mode } : {}) };
      return burner;
    },
    updateBurner: async (_pk, _origin, patch) => {
      burner = { ...burner, ...patch };
      return burner;
    },
    confirmAction: async (ctx): Promise<ShieldConfirmDecision> => {
      confirms.push(ctx);
      return { approved: true };
    },
    readRpc: async (_chainId, method) => {
      if (method === 'eth_blockNumber') return '0x100';
      if (method === 'eth_getBalance') return '0x0';
      return '0x';
    },
    fetchRelayAccount: async q => {
      expect(q.nonceKey).toBe(STANDARD_NONCE_KEY);
      return {
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: 'deduct',
        executor: EXECUTOR,
        feeRecipient: FEE_RECIPIENT,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: 2n,
        feeTokens: [USDC],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      };
    },
    fetchRelayQuote: async q => {
      expect(q.nonceKey).toBe(STANDARD_NONCE_KEY);
      return {
        chainId: q.chainId,
        token: USDC,
        recipient: FEE_RECIPIENT,
        fee: 150_000n, // $0.15 - above legacy $0.05 deposit cap, well within $0.50 Shield cap!
        gas: 180_000n,
        sequence: 2n,
        validUntil: Math.floor(NOW_MS / 1000) + 120,
        l1Fee: 5_000n,
        signature: `0x${'ab'.repeat(65)}`
      };
    },
    simulateBatch: async () => ({
      ok: true,
      gasEstimate: 170_000n,
      limitedSimulation: false,
      assetChanges: [{ token: USDC, amount: 1_000_000n, direction: 'out', tokenType: 'erc20' }],
      approvalChanges: []
    }),
    signEvmOp: async (_pk, _origin, chainId, req: any) => {
      const calls = req.calls.map((c: any) => ({ to: c.to, value: BigInt(c.value), data: c.data }));
      const digest = batchDigest(
        CHAIN_CFG.calibur,
        {
          chainId,
          evmAddress: BURNER_ADDR,
          executor: EXECUTOR,
          batchNonce: BigInt(req.batchNonce),
          salt: req.salt,
          deadline: BigInt(req.deadline)
        },
        calls
      );
      return { op: 'batch', digest, signature: `0x${'cd'.repeat(65)}` };
    },
    submitRelay: async sub => {
      submittedBatches.push({ batchNonce: sub.batchNonce, calls: sub.calls });
      const id = batchDigest(
        CHAIN_CFG.calibur,
        {
          chainId: sub.chainId,
          evmAddress: sub.evmAddress,
          executor: EXECUTOR,
          batchNonce: sub.batchNonce,
          salt: sub.salt,
          deadline: sub.deadline
        },
        sub.calls
      );
      return { id, state: 'pending', txHash: `0x${'aa'.repeat(32)}` };
    },
    fetchRelayJob: async q => {
      jobPolls += 1;
      return {
        id: q.id,
        state: jobPolls >= 2 ? 'succeeded' : 'pending',
        txHash: (jobPolls >= 2 ? `0x${'bb'.repeat(32)}` : `0x${'aa'.repeat(32)}`) as Hex
      };
    },
    signPersonalMessage: async (_pk, _origin, _msg) => ({
      signature: `0x${'ee'.repeat(65)}`,
      erc1271Signature: `0x${'ee'.repeat(65)}`,
      address: BURNER_ADDR
    }),
    signTypedData: async (_pk, _origin, _chainId, _data) => ({
      signature: `0x${'ff'.repeat(65)}`,
      erc1271Signature: `0x${'ff'.repeat(65)}`,
      address: BURNER_ADDR
    }),
    ...overrides
  };

  return {
    provider: createShieldEip1193Provider(deps),
    store,
    sleeps,
    confirms,
    submittedBatches,
    getBurner: () => burner
  };
}

describe('Shield EIP-1193 + EIP-5792 Provider', () => {
  it('connects instantaneously at $0/0ms without confirmation prompt and handles chain switch + read pass-through', async () => {
    const { provider, confirms } = harness();
    const events: string[] = [];
    provider.on('connect', () => events.push('connect'));
    provider.on('accountsChanged', () => events.push('accountsChanged'));
    provider.on('chainChanged', cid => events.push(`chainChanged:${String(cid)}`));

    const accts = await provider.request<Address[]>({ method: 'eth_requestAccounts' });
    expect(accts).toEqual([BURNER_ADDR]);
    expect(confirms).toHaveLength(0);
    expect(await provider.request({ method: 'eth_blockNumber' })).toBe('0x100');

    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0xa4b1' }] });
    expect(await provider.request({ method: 'eth_chainId' })).toBe('0xa4b1');
    expect(events).toEqual(['connect', 'accountsChanged', 'chainChanged:0xa4b1']);

    const caps = await provider.request<Record<string, any>>({ method: 'wallet_getCapabilities' });
    expect(caps['0x2105']).toEqual({ atomic: { status: 'supported' }, paymasterService: { supported: true } });
  });

  it('returns txHash non-blocking upon relayer acceptance, polls with exponential backoff, and deduplicates replacement hashes', async () => {
    const { provider, store, sleeps, submittedBatches } = harness();
    await provider.request({ method: 'eth_requestAccounts' });

    const txHash = await provider.request<Hex>({
      method: 'eth_sendTransaction',
      params: [{ to: TARGET, value: '0x0', data: '0xcafe0001' }]
    });
    expect(txHash).toBe(`0x${'aa'.repeat(32)}`);
    expect(submittedBatches[0]?.batchNonce).toBe(batchNonceOf(2n, STANDARD_NONCE_KEY));
    // Fee call appended LAST in deduct mode.
    expect(submittedBatches[0]?.calls.at(-1)?.to).toBe(USDC);

    const job = [...store.jobs.values()][0]!;
    expect(job.status).toBe('pending');
    const settled = await provider.waitForJobForTests(job.jobId);
    expect(settled?.status).toBe('succeeded');
    expect(await provider.waitForJob(job.jobId)).toEqual(settled);
    expect(settled?.finalTxHash).toBe(`0x${'bb'.repeat(32)}`);
    expect(settled?.sentHashes).toEqual([`0x${'aa'.repeat(32)}`, `0x${'bb'.repeat(32)}`]);
    expect(sleeps).toEqual([1_500, 2_000]);
  });

  it('supports EIP-5792 wallet_sendCalls + wallet_getCallsStatus lifecycle and 1-tap unlimited approval clamp', async () => {
    const unlimitedApprove = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [SPENDER, (1n << 256n) - 1n]
    });
    const h = harness({
      confirmAction: async ctx => {
        expect(ctx.detectedApprovals?.[0]?.isUnlimited).toBe(true);
        const clamped = clampCallApproval(ctx.calls!, 0, 25_000_000n);
        return { approved: true, clampedCalls: clamped };
      }
    });

    await h.provider.request({ method: 'eth_requestAccounts' });
    const sendRes = await h.provider.request<{ id: Hex }>({
      method: 'wallet_sendCalls',
      params: [
        {
          version: '2.0.0',
          chainId: '0x2105',
          calls: [
            { to: USDC, value: '0x0', data: unlimitedApprove },
            { to: TARGET, value: '0x0', data: '0xdeadbeef' }
          ]
        }
      ]
    });

    const submittedApprove = decodeFunctionData({ abi: erc20Abi, data: h.submittedBatches[0]!.calls[0]!.data });
    expect(submittedApprove.args[1]).toBe(25_000_000n);
    expect(h.getBurner().dirtyApprovals).toBe(true);
    expect(h.getBurner().activeApprovals[0]?.isUnlimited).toBe(false);

    const job = [...h.store.jobs.values()][0]!;
    await h.provider.waitForJobForTests(job.jobId);

    const status = await h.provider.request<any>({
      method: 'wallet_getCallsStatus',
      params: [sendRes.id]
    });
    expect(status).toEqual({
      version: '2.0.0',
      id: sendRes.id,
      chainId: '0x2105',
      atomic: true,
      status: 200,
      receipts: [{ status: '0x1', transactionHash: `0x${'bb'.repeat(32)}` }]
    });
  });

  it('clamps Permit2 approvals cleanly and extracts NFT setApprovalForAll intents', () => {
    const p2Unlimited = encodeFunctionData({
      abi: PERMIT2_APPROVE_ABI,
      functionName: 'approve',
      args: [USDC, SPENDER, (1n << 160n) - 1n, 1_900_000_000]
    });
    const intents = extractApprovalIntents([{ to: SHIELD_CANONICAL_PERMIT2, value: 0n, data: p2Unlimited }]);
    expect(intents[0]).toMatchObject({ standard: 'permit2', isUnlimited: true, token: USDC, spender: SPENDER });

    const clamped = clampCallApproval([{ to: SHIELD_CANONICAL_PERMIT2, value: 0n, data: p2Unlimited }], 0, 5_000_000n);
    const decoded = decodeFunctionData({ abi: PERMIT2_APPROVE_ABI, data: clamped[0]!.data });
    expect(decoded.args[2]).toBe(5_000_000n);

    const nftContract: Address = '0x8888888888888888888888888888888888888888';
    const nftApproveAllTrue = encodeFunctionData({
      abi: ERC721_APPROVAL_ALL_ABI,
      functionName: 'setApprovalForAll',
      args: [SPENDER, true]
    });
    const nftApproveAllFalse = encodeFunctionData({
      abi: ERC721_APPROVAL_ALL_ABI,
      functionName: 'setApprovalForAll',
      args: [SPENDER, false]
    });
    const nftIntents = extractApprovalIntents([
      { to: nftContract, value: 0n, data: nftApproveAllTrue },
      { to: nftContract, value: 0n, data: nftApproveAllFalse }
    ]);
    expect(nftIntents).toHaveLength(2);
    expect(nftIntents[0]).toMatchObject({
      standard: 'nft-all',
      token: nftContract,
      spender: SPENDER,
      amount: 1n,
      isUnlimited: true
    });
    expect(nftIntents[1]).toMatchObject({
      standard: 'nft-all',
      token: nftContract,
      spender: SPENDER,
      amount: 0n,
      isUnlimited: false
    });
    expect(() => clampCallApproval([{ to: nftContract, value: 0n, data: nftApproveAllTrue }], 0, 5_000_000n)).toThrow(
      'Only ERC-20 and Permit2 approvals can be clamped to an exact token amount'
    );
  });

  it('prepends atomic JIT USDC -> WETH -> ETH unwrap inside Calibur batch when native balance is short', async () => {
    const jitPlan = await buildJitEthUnwrapCalls({
      chainId: 8453,
      burnerAddress: BURNER_ADDR,
      burnerNativeWei: 1_000n,
      calls: [{ to: TARGET, value: 5_000n, data: '0x' }],
      quoteJitUsdcToWeth: async ({ shortfallWei }) => {
        expect(shortfallWei).toBe(4_000n);
        return [{ to: USDC, value: 0n, data: '0xabcdef' }];
      }
    });
    expect(jitPlan.nativeShortfallWei).toBe(4_000n);
    expect(jitPlan.prependedCalls).toHaveLength(2);
    expect(jitPlan.prependedCalls[1]?.to).toBe(WETH);
    const decodedWithdraw = decodeFunctionData({
      abi: parseAbi(['function withdraw(uint256 wad)']),
      data: jitPlan.prependedCalls[1]!.data
    });
    expect(decodedWithdraw.args[0]).toBe(4_000n);
  });

  it('blocks unsupported legacy eth_sign (4200) and zeroAddress contract creation (-32602)', async () => {
    const { provider } = harness();
    await expect(provider.request({ method: 'eth_sign', params: [BURNER_ADDR, '0x12'] })).rejects.toMatchObject({
      code: 4200
    });
    await expect(
      provider.request({ method: 'eth_sendTransaction', params: [{ to: zeroAddress, data: '0x1234' }] })
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('requires connection (4100) before signing or submitting transactions', async () => {
    const { provider } = harness();
    await expect(provider.request({ method: 'personal_sign', params: ['Sign me', BURNER_ADDR] })).rejects.toMatchObject(
      { code: 4100 }
    );
    await expect(
      provider.request({
        method: 'eth_signTypedData_v4',
        params: [BURNER_ADDR, JSON.stringify({ domain: {}, types: {}, message: {} })]
      })
    ).rejects.toMatchObject({ code: 4100 });
    await expect(
      provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toMatchObject({ code: 4100 });
  });

  it('detects Permit2 typed-data signatures, passes detectedApprovals, and marks dirtyApprovals on sign', async () => {
    let confirmSeen: ShieldConfirmContext | undefined;
    const h = harness({
      confirmAction: async ctx => {
        confirmSeen = ctx;
        return { approved: true };
      }
    });
    await h.provider.request({ method: 'eth_requestAccounts' });
    const permit2TypedData = {
      domain: { name: 'Permit2', chainId: 8453, verifyingContract: SHIELD_CANONICAL_PERMIT2 },
      primaryType: 'PermitSingle',
      types: { PermitSingle: [{ name: 'details', type: 'PermitDetails' }] },
      message: {
        spender: SPENDER,
        details: {
          token: USDC,
          amount: ((1n << 160n) - 1n).toString(),
          expiration: '1900000000',
          nonce: '0'
        }
      }
    };
    const sig = await h.provider.request<Hex>({
      method: 'eth_signTypedData_v4',
      params: [BURNER_ADDR, JSON.stringify(permit2TypedData)]
    });
    expect(sig).toMatch(/^0x/);
    expect(confirmSeen?.detectedApprovals?.[0]).toMatchObject({
      standard: 'permit2',
      token: USDC,
      spender: SPENDER,
      isUnlimited: true
    });
    expect(h.getBurner().dirtyApprovals).toBe(true);
    expect(h.getBurner().activeApprovals.some(a => a.standard === 'permit2')).toBe(true);

    const badJsonCall = h.provider.request({
      method: 'eth_signTypedData_v4',
      params: [BURNER_ADDR, '{bad-json']
    });
    await expect(badJsonCall).rejects.toBeInstanceOf(ShieldProviderRpcError);
    await expect(badJsonCall).rejects.toMatchObject({ code: -32602 });
  });

  it('marks limitedSimulation cleanly when simulation rejects and enforces non-USDC price availability + rollback on job failure', async () => {
    const simulatedStates: ShieldConfirmContext[] = [];
    const approveData = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [SPENDER, 10_000_000n]
    });

    const h = harness({
      simulateBatch: async () => {
        throw new Error('sim node down');
      },
      fetchRelayJob: async q => ({ id: q.id, state: 'reverted', txHash: `0x${'cc'.repeat(32)}` as Hex }),
      confirmAction: async ctx => {
        simulatedStates.push(ctx);
        return { approved: true };
      }
    });
    await h.provider.request({ method: 'eth_requestAccounts' });
    await h.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, value: '0x0', data: approveData }]
    });
    expect(simulatedStates[0]?.simulation).toMatchObject({ ok: false, gasEstimate: null, limitedSimulation: true });
    expect(h.getBurner().dirtyApprovals).toBe(true);

    const job = [...h.store.jobs.values()][0]!;
    await h.provider.waitForJobForTests(job.jobId);
    expect(h.getBurner().dirtyApprovals).toBe(false);
    expect(h.getBurner().activeApprovals).toEqual([]);

    // Non-USDC fee token without price feed rejects cleanly instead of assuming $1.
    const unpriced = harness({
      fetchRelayAccount: async q => ({
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: 'deduct',
        executor: EXECUTOR,
        feeRecipient: FEE_RECIPIENT,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: 2n,
        feeTokens: [WETH],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      }),
      fetchRelayQuote: async q => ({
        chainId: q.chainId,
        token: WETH,
        recipient: FEE_RECIPIENT,
        fee: 1000n,
        gas: 100000n,
        sequence: 2n,
        validUntil: Math.floor(NOW_MS / 1000) + 120,
        l1Fee: 0n,
        signature: `0x${'ab'.repeat(65)}`
      })
    });
    await unpriced.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      unpriced.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toThrow('Fee token price unavailable');
  });

  it('prefers post-clamp finite approval over pre-clamp simulated unlimited while retaining indirect approvals', async () => {
    const unlimitedApprove = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [SPENDER, (1n << 256n) - 1n]
    });
    const h = harness({
      simulateBatch: async () => ({
        ok: true,
        gasEstimate: 50_000n,
        limitedSimulation: false,
        assetChanges: [],
        approvalChanges: [
          { token: USDC, spender: SPENDER, amount: (1n << 256n) - 1n, unlimited: true, standard: 'erc20' },
          { token: WETH, spender: SPENDER, amount: 5_000n, unlimited: false, standard: 'erc20' }
        ]
      }),
      confirmAction: async ctx => ({
        approved: true,
        clampedCalls: clampCallApproval(ctx.calls!, 0, 10_000_000n)
      })
    });

    await h.provider.request({ method: 'eth_requestAccounts' });
    await h.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, value: '0x0', data: unlimitedApprove }]
    });

    const usdcRec = h.getBurner().activeApprovals.find(a => a.tokenAddress.toLowerCase() === USDC.toLowerCase());
    const wethRec = h.getBurner().activeApprovals.find(a => a.tokenAddress.toLowerCase() === WETH.toLowerCase());
    expect(usdcRec).toMatchObject({ amount: '10000000', isUnlimited: false });
    expect(wethRec).toMatchObject({ amount: '5000', isUnlimited: false });
  });

  it('rethrows over-cap RelayRefusedError before opening confirmation sheet and reads decimals for non-USDC fee tokens', async () => {
    let confirmCalls = 0;
    const overCap = harness({
      confirmAction: async () => {
        confirmCalls += 1;
        return { approved: true };
      },
      fetchRelayQuote: async q => ({
        chainId: q.chainId,
        token: USDC,
        recipient: FEE_RECIPIENT,
        fee: 600_000n, // $0.60 > $0.50 Shield cap
        gas: 180_000n,
        sequence: 2n,
        validUntil: Math.floor(NOW_MS / 1000) + 120,
        l1Fee: 0n,
        signature: `0x${'ab'.repeat(65)}`
      })
    });
    await overCap.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      overCap.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toThrow();
    expect(confirmCalls).toBe(0);

    // 18-decimal non-USDC fee token (DAI) should resolve decimals() = 18 so $0.10 fee passes instead of overflowing at 6 decimals.
    const DAI: Address = '0x50c5725949a6f0c72e6c4a641f24049a917db0cb';
    const daiHarness = harness({
      fetchRelayAccount: async q => ({
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: 'deduct',
        executor: EXECUTOR,
        feeRecipient: FEE_RECIPIENT,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: 2n,
        feeTokens: [DAI],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      }),
      getFeeTokenPriceMicroUsd: async () => 1_000_000n,
      readRpc: async (_cid, method, params: any) => {
        if (method === 'eth_call' && String(params?.[0]?.to).toLowerCase() === DAI) {
          return encodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', result: 18 });
        }
        return '0x0';
      },
      fetchRelayQuote: async q => ({
        chainId: q.chainId,
        token: DAI,
        recipient: FEE_RECIPIENT,
        fee: 100_000_000_000_000_000n, // 0.10 DAI ($0.10 <= $0.50)
        gas: 180_000n,
        sequence: 2n,
        validUntil: Math.floor(NOW_MS / 1000) + 120,
        l1Fee: 0n,
        signature: `0x${'ab'.repeat(65)}`
      })
    });
    await daiHarness.provider.request({ method: 'eth_requestAccounts' });
    const txHash = await daiHarness.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: TARGET, data: '0x1234' }]
    });
    expect(typeof txHash).toBe('string');
  });

  it('preserves active oneshot mode and chainId across repeated eth_requestAccounts reconnects', async () => {
    const activeOneshot = makeBurner({ mode: 'oneshot', chainId: 42161 });
    let capturedModeArg: string | undefined;
    const h = harness({
      getBurner: async () => activeOneshot,
      getOrCreateBurner: async (_pk, _origin, _chainId, mode) => {
        capturedModeArg = mode;
        return activeOneshot;
      }
    });

    const accounts = await h.provider.request<string[]>({ method: 'eth_requestAccounts' });
    expect(accounts).toEqual([activeOneshot.address]);
    expect(capturedModeArg).toBe('sticky');
    expect(h.provider.getConnectedBurner()?.mode).toBe('oneshot');
    expect(h.provider.getConnectedBurner()?.chainId).toBe(42161);
    expect(await h.provider.request<string>({ method: 'eth_chainId' })).toBe('0xa4b1');
  });

  it('serializes concurrent batches, aborts on chain switch or revoke across confirmAction, and refreshes expired or stale preReviewed quotes', async () => {
    let seq = 2n;
    const seenNonces: bigint[] = [];
    const h = harness({
      fetchRelayAccount: async q => ({
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: 'deduct',
        executor: EXECUTOR,
        feeRecipient: FEE_RECIPIENT,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: seq,
        feeTokens: [USDC],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      }),
      fetchRelayQuote: async q => ({
        chainId: q.chainId,
        token: USDC,
        recipient: FEE_RECIPIENT,
        fee: 150_000n,
        gas: 180_000n,
        sequence: seq,
        validUntil: Math.floor(NOW_MS / 1000) + 120,
        l1Fee: 0n,
        signature: `0x${'ab'.repeat(65)}`
      }),
      submitRelay: async sub => {
        seenNonces.push(sub.batchNonce);
        seq += 1n;
        const id = batchDigest(
          CHAIN_CFG.calibur,
          {
            chainId: sub.chainId,
            evmAddress: sub.evmAddress,
            executor: EXECUTOR,
            batchNonce: sub.batchNonce,
            salt: sub.salt,
            deadline: sub.deadline
          },
          sub.calls
        );
        return { id, state: 'pending', txHash: `0x${'aa'.repeat(32)}` };
      }
    });
    await h.provider.request({ method: 'eth_requestAccounts' });

    const [tx1, tx2, tx3] = await Promise.all([
      h.provider.request<Hex>({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1111' }] }),
      h.provider.request<Hex>({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x2222' }] }),
      h.provider.submitInternalBatch([{ to: TARGET, value: 0n, data: '0x3333' }])
    ]);
    expect(tx1).toBeTruthy();
    expect(tx2).toBeTruthy();
    expect(tx3.txHash).toBeTruthy();
    expect(seenNonces).toEqual([
      batchNonceOf(2n, STANDARD_NONCE_KEY),
      batchNonceOf(3n, STANDARD_NONCE_KEY),
      batchNonceOf(4n, STANDARD_NONCE_KEY)
    ]);

    // Chain switch while confirmAction is pending must reject instead of signing against stale chain.
    let releaseConfirm!: () => void;
    const confirmStarted = new Promise<void>(resolve => {
      releaseConfirm = resolve;
    });
    let resolveDecision!: (d: ShieldConfirmDecision) => void;
    const switchSignSpy = jest.fn();
    const switchHarness = harness({
      confirmAction: async () => {
        releaseConfirm();
        return new Promise<ShieldConfirmDecision>(resolve => {
          resolveDecision = resolve;
        });
      },
      signEvmOp: async (...args) => {
        switchSignSpy(...args);
        throw new Error('signEvmOp must not be called after mid-confirm chain switch');
      }
    });
    await switchHarness.provider.request({ method: 'eth_requestAccounts' });
    const pendingTx = switchHarness.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: TARGET, data: '0x1234' }]
    });
    await confirmStarted;
    await switchHarness.provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0xa4b1' }] });
    resolveDecision({ approved: true });
    await expect(pendingTx).rejects.toMatchObject({ code: 4902 });
    expect(switchSignSpy).not.toHaveBeenCalled();

    // wallet_revokePermissions during confirmAction must not deadlock and must reject tx/personal_sign/typed_data with 4100.
    for (const method of ['eth_sendTransaction', 'personal_sign', 'eth_signTypedData_v4'] as const) {
      let releaseRevokeConfirm!: () => void;
      const revokeConfirmStarted = new Promise<void>(resolve => {
        releaseRevokeConfirm = resolve;
      });
      let resolveRevokeDecision!: (d: ShieldConfirmDecision) => void;
      const signerSpy = jest.fn();
      const revokeHarness = harness({
        confirmAction: async () => {
          releaseRevokeConfirm();
          return new Promise<ShieldConfirmDecision>(resolve => {
            resolveRevokeDecision = resolve;
          });
        },
        signEvmOp: async () => {
          signerSpy();
          throw new Error('signEvmOp must not be called after revoke');
        },
        signPersonalMessage: async () => {
          signerSpy();
          throw new Error('signPersonalMessage must not be called after revoke');
        },
        signTypedData: async () => {
          signerSpy();
          throw new Error('signTypedData must not be called after revoke');
        }
      });
      await revokeHarness.provider.request({ method: 'eth_requestAccounts' });
      const reqParams =
        method === 'eth_sendTransaction'
          ? [{ to: TARGET, data: '0x1234' }]
          : method === 'personal_sign'
            ? ['Sign me', BURNER_ADDR]
            : [
                BURNER_ADDR,
                JSON.stringify({
                  domain: { name: 'App', version: '1', chainId: 8453 },
                  types: { Mail: [{ name: 'contents', type: 'string' }] },
                  primaryType: 'Mail',
                  message: { contents: 'hello' }
                })
              ];
      const pendingOp = revokeHarness.provider.request({ method, params: reqParams });
      await revokeConfirmStarted;
      await revokeHarness.provider.request({ method: 'wallet_revokePermissions' });
      resolveRevokeDecision({ approved: true });
      await expect(pendingOp).rejects.toMatchObject({ code: 4100 });
      expect(signerSpy).not.toHaveBeenCalled();
    }

    // Burner rotation (epoch bump) during confirmAction must reject with 4100.
    let releaseRotateConfirm!: () => void;
    const rotateConfirmStarted = new Promise<void>(resolve => {
      releaseRotateConfirm = resolve;
    });
    let resolveRotateDecision!: (d: ShieldConfirmDecision) => void;
    const rotateSignSpy = jest.fn();
    const rotateHarness = harness({
      confirmAction: async () => {
        releaseRotateConfirm();
        return new Promise<ShieldConfirmDecision>(resolve => {
          resolveRotateDecision = resolve;
        });
      },
      signEvmOp: async () => {
        rotateSignSpy();
        throw new Error('signEvmOp must not be called after rotation');
      }
    });
    await rotateHarness.provider.request({ method: 'eth_requestAccounts' });
    const pendingRotatedTx = rotateHarness.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: TARGET, data: '0x1234' }]
    });
    await rotateConfirmStarted;
    rotateHarness.provider.hydrateConnectedBurner(makeBurner({ epoch: 1 }));
    resolveRotateDecision({ approved: true });
    await expect(pendingRotatedTx).rejects.toMatchObject({ code: 4100 });
    expect(rotateSignSpy).not.toHaveBeenCalled();

    // Delayed confirm past quote.validUntil - RELAY_FEE_RENEW_MARGIN_SECONDS refreshes quote cleanly.
    let nowMs = NOW_MS;
    let quoteCalls = 0;
    const expiryHarness = harness({
      now: () => nowMs,
      fetchRelayQuote: async q => {
        quoteCalls += 1;
        return {
          chainId: q.chainId,
          token: USDC,
          recipient: FEE_RECIPIENT,
          fee: 150_000n,
          gas: 180_000n,
          sequence: 2n,
          validUntil: Math.floor(nowMs / 1000) + 120,
          l1Fee: 0n,
          signature: `0x${'ab'.repeat(65)}`
        };
      },
      confirmAction: async () => {
        nowMs += (120 - RELAY_FEE_RENEW_MARGIN_SECONDS + 5) * 1000;
        return { approved: true };
      }
    });
    await expiryHarness.provider.request({ method: 'eth_requestAccounts' });
    await expiryHarness.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: TARGET, data: '0x1234' }]
    });
    expect(quoteCalls).toBe(2);

    // Sequence change across confirmAction invalidates preReviewed and refreshes quote for the new sequence.
    let changingSeq = 2n;
    let seqQuoteCalls = 0;
    const seqHarness = harness({
      fetchRelayAccount: async q => ({
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: 'deduct',
        executor: EXECUTOR,
        feeRecipient: FEE_RECIPIENT,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: changingSeq,
        feeTokens: [USDC],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      }),
      fetchRelayQuote: async q => {
        seqQuoteCalls += 1;
        return {
          chainId: q.chainId,
          token: USDC,
          recipient: FEE_RECIPIENT,
          fee: 150_000n,
          gas: 180_000n,
          sequence: changingSeq,
          validUntil: Math.floor(NOW_MS / 1000) + 120,
          l1Fee: 0n,
          signature: `0x${'ab'.repeat(65)}`
        };
      },
      confirmAction: async () => {
        changingSeq = 3n;
        return { approved: true };
      }
    });
    await seqHarness.provider.request({ method: 'eth_requestAccounts' });
    await seqHarness.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: TARGET, data: '0x1234' }]
    });
    expect(seqQuoteCalls).toBe(2);
    expect(seqHarness.submittedBatches[0]?.batchNonce).toBe(batchNonceOf(3n, STANDARD_NONCE_KEY));

    // Concurrent submitInternalBatch and wallet_sendCalls serialize through opQueue.
    let internalSeq = 2n;
    const mixedNonces: bigint[] = [];
    const mixedHarness = harness({
      fetchRelayAccount: async q => ({
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: 'deduct',
        executor: EXECUTOR,
        feeRecipient: FEE_RECIPIENT,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: internalSeq,
        feeTokens: [USDC],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      }),
      fetchRelayQuote: async q => ({
        chainId: q.chainId,
        token: USDC,
        recipient: FEE_RECIPIENT,
        fee: 150_000n,
        gas: 180_000n,
        sequence: internalSeq,
        validUntil: Math.floor(NOW_MS / 1000) + 120,
        l1Fee: 0n,
        signature: `0x${'ab'.repeat(65)}`
      }),
      submitRelay: async sub => {
        mixedNonces.push(sub.batchNonce);
        internalSeq += 1n;
        const id = batchDigest(
          CHAIN_CFG.calibur,
          {
            chainId: sub.chainId,
            evmAddress: sub.evmAddress,
            executor: EXECUTOR,
            batchNonce: sub.batchNonce,
            salt: sub.salt,
            deadline: sub.deadline
          },
          sub.calls
        );
        return { id, state: 'pending', txHash: `0x${'aa'.repeat(32)}` };
      }
    });
    await mixedHarness.provider.request({ method: 'eth_requestAccounts' });
    await Promise.all([
      mixedHarness.provider.request({
        method: 'wallet_sendCalls',
        params: [{ calls: [{ to: TARGET, data: '0x1111' }] }]
      }),
      mixedHarness.provider.submitInternalBatch([{ to: TARGET, value: 0n, data: '0x2222' }])
    ]);
    expect(mixedNonces).toEqual([batchNonceOf(2n, STANDARD_NONCE_KEY), batchNonceOf(3n, STANDARD_NONCE_KEY)]);
  });

  it('gates batch call counts by account.mode rather than chain.feeRecipient and rejects missing fee tokens before confirmAction', async () => {
    const chainNoFeeRecipient: RelayChainConfig = {
      ...CHAIN_CFG,
      feeRecipient: undefined
    };
    const calls16 = Array.from({ length: 16 }, (_, idx) => ({
      to: TARGET,
      value: '0x0',
      data: `0xdead${idx.toString(16).padStart(4, '0')}`
    }));

    let confirmCount = 0;
    const deduct16 = harness({
      getRelayChainConfig: () => chainNoFeeRecipient,
      confirmAction: async () => {
        confirmCount += 1;
        return { approved: true };
      },
      fetchRelayAccount: async q => ({
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: 'deduct',
        executor: EXECUTOR,
        feeRecipient: EXECUTOR,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: 2n,
        feeTokens: [USDC],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      }),
      fetchRelayQuote: async q => ({
        chainId: q.chainId,
        token: USDC,
        recipient: EXECUTOR,
        fee: 150_000n,
        gas: 180_000n,
        sequence: 2n,
        validUntil: Math.floor(NOW_MS / 1000) + 120,
        l1Fee: 0n,
        signature: `0x${'ab'.repeat(65)}`
      })
    });
    await deduct16.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      deduct16.provider.request({ method: 'wallet_sendCalls', params: [{ calls: calls16 }] })
    ).rejects.toMatchObject({ code: -32602 });
    expect(confirmCount).toBe(0);

    // Sponsored mode accepts 16 user calls even when chain.feeRecipient is configured.
    const sponsor16 = harness({
      fetchRelayAccount: async q => ({
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: 'sponsor',
        executor: EXECUTOR,
        feeRecipient: null,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: 2n,
        feeTokens: [],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      })
    });
    await sponsor16.provider.request({ method: 'eth_requestAccounts' });
    const sponsorRes = await sponsor16.provider.request<{ id: Hex }>({
      method: 'wallet_sendCalls',
      params: [{ calls: calls16 }]
    });
    expect(sponsorRes.id).toBeTruthy();

    // Missing fee token must fail before opening confirmAction instead of being swallowed; simulation_failed opens Fund-First UI.
    let missingConfirmCalls = 0;
    const noFeeToken = harness({
      getRelayChainConfig: () => ({ ...CHAIN_CFG, chainId: 999999 }),
      confirmAction: async () => {
        missingConfirmCalls += 1;
        return { approved: true };
      },
      fetchRelayAccount: async q => ({
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: 'deduct',
        executor: EXECUTOR,
        feeRecipient: FEE_RECIPIENT,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: 2n,
        feeTokens: [],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      })
    });
    noFeeToken.provider.hydrateConnectedBurner(makeBurner({ chainId: 999999 }));
    await expect(
      noFeeToken.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toThrow('No Shield fee token configured');
    expect(missingConfirmCalls).toBe(0);

    let simConfirmCalls = 0;
    const unfundedSim = harness({
      confirmAction: async ctx => {
        simConfirmCalls += 1;
        expect(ctx.feeEstimateUsd).toBeUndefined();
        return { approved: false };
      },
      fetchRelayQuote: async () => {
        throw new RelayApiError('simulation_failed', 400, 'insufficient funds');
      }
    });
    await unfundedSim.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      unfundedSim.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toMatchObject({ code: 4001 });
    expect(simConfirmCalls).toBe(1);

    // Other RelayApiError codes propagate before confirmAction instead of falling back to Fund-First UI.
    let otherApiConfirmCalls = 0;
    const otherApiErr = harness({
      confirmAction: async () => {
        otherApiConfirmCalls += 1;
        return { approved: true };
      },
      fetchRelayQuote: async () => {
        throw new RelayApiError('fee_too_low', 400, 'fee below minimum');
      }
    });
    await otherApiErr.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      otherApiErr.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toBeInstanceOf(RelayApiError);
    expect(otherApiConfirmCalls).toBe(0);

    // Post-clamp call overflow (> 15 in deduct) and empty clamp (0 calls) reject with -32602.
    const clampOverflowSignSpy = jest.fn();
    const clampOverflow = harness({
      confirmAction: async () => ({
        approved: true,
        clampedCalls: calls16.map(c => ({ to: c.to, value: 0n, data: c.data as Hex }))
      }),
      signEvmOp: async () => {
        clampOverflowSignSpy();
        throw new Error('must not sign overflowed clamp');
      }
    });
    await clampOverflow.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      clampOverflow.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toMatchObject({ code: -32602 });
    const clampEmpty = harness({
      confirmAction: async () => ({ approved: true, clampedCalls: [] })
    });
    await clampEmpty.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      clampEmpty.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toMatchObject({ code: -32602 });
    expect(clampOverflowSignSpy).not.toHaveBeenCalled();

    // deductFeeRecipient falls back to chain.executor when chain.feeRecipient is omitted and rejects mismatched account.feeRecipient.
    const executorFeeHarness = harness({
      getRelayChainConfig: () => chainNoFeeRecipient,
      fetchRelayAccount: async q => ({
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: 'deduct',
        executor: EXECUTOR,
        feeRecipient: EXECUTOR,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: 2n,
        feeTokens: [USDC],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      }),
      fetchRelayQuote: async q => ({
        chainId: q.chainId,
        token: USDC,
        recipient: EXECUTOR,
        fee: 150_000n,
        gas: 180_000n,
        sequence: 2n,
        validUntil: Math.floor(NOW_MS / 1000) + 120,
        l1Fee: 0n,
        signature: `0x${'ab'.repeat(65)}`
      })
    });
    await executorFeeHarness.provider.request({ method: 'eth_requestAccounts' });
    await executorFeeHarness.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: TARGET, data: '0x1234' }]
    });
    const feeCallDecoded = decodeFunctionData({
      abi: erc20Abi,
      data: executorFeeHarness.submittedBatches[0]!.calls.at(-1)!.data
    });
    expect(String(feeCallDecoded.args[0]).toLowerCase()).toBe(EXECUTOR.toLowerCase());

    const mismatchedFeeRecipient = harness({
      fetchRelayAccount: async q => ({
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: 'deduct',
        executor: EXECUTOR,
        feeRecipient: SPENDER,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: 2n,
        feeTokens: [USDC],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      })
    });
    await mismatchedFeeRecipient.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      mismatchedFeeRecipient.provider.request({
        method: 'eth_sendTransaction',
        params: [{ to: TARGET, data: '0x1234' }]
      })
    ).rejects.toBeInstanceOf(RelayMismatchError);
  });

  it('tracks ERC-20 vs Permit2 separately, rolls back revoked/updated approvals and immediate reverts, syncs wallet_getCallsStatus, and isolates revoked/rotated burners', async () => {
    const erc20Approve10 = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 10_000_000n] });
    const erc20Revoke = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 0n] });
    const permit2Abi = parseAbi([
      'function approve(address token, address spender, uint160 amount, uint48 expiration)'
    ]);
    const permit2Approve = encodeFunctionData({
      abi: permit2Abi,
      functionName: 'approve',
      args: [USDC, SPENDER, 5_000_000n, 1_900_000_000]
    });

    // Reverting revoke(0n) restores previous ERC-20 approval and dirtyApprovals = true; ERC-20 + Permit2 coexist without colliding.
    let jobPollState: 'pending' | 'reverted' | 'succeeded' = 'pending';
    const initialApproval = {
      chainId: 8453,
      tokenAddress: USDC.toLowerCase() as Address,
      spender: SPENDER.toLowerCase() as Address,
      amount: '10000000',
      isUnlimited: false,
      standard: 'erc20' as const,
      updatedAt: NOW_MS
    };
    let seeded = makeBurner({ dirtyApprovals: true, activeApprovals: [initialApproval] });
    const hRevoke = harness({
      getBurner: async () => seeded,
      getOrCreateBurner: async () => seeded,
      updateBurner: async (_pk, _orig, patch) => {
        seeded = { ...seeded, ...patch };
        return seeded;
      },
      fetchRelayJob: async q => ({
        id: q.id,
        state: jobPollState,
        txHash: `0x${'dd'.repeat(32)}` as Hex
      })
    });
    await hRevoke.provider.request({ method: 'eth_requestAccounts' });
    await hRevoke.provider.request({
      method: 'wallet_sendCalls',
      params: [
        {
          calls: [
            { to: USDC, data: erc20Revoke },
            { to: SHIELD_CANONICAL_PERMIT2, data: permit2Approve }
          ]
        }
      ]
    });
    expect(seeded.activeApprovals.some(a => a.standard === 'permit2')).toBe(true);
    expect(hRevoke.provider.getConnectedBurner()?.activeApprovals.some(a => a.standard === 'permit2')).toBe(true);
    jobPollState = 'reverted';
    const job0 = [...hRevoke.store.jobs.values()][0]!;
    await hRevoke.provider.waitForJobForTests(job0.jobId);
    expect(seeded.dirtyApprovals).toBe(true);
    expect(seeded.activeApprovals).toEqual([expect.objectContaining({ standard: 'erc20', amount: '10000000' })]);

    // Reverting an allowance update restores the prior allowance amount instead of deleting it.
    let updateBurnerState = makeBurner({ dirtyApprovals: true, activeApprovals: [initialApproval] });
    let updatePollState: 'pending' | 'reverted' = 'pending';
    const erc20Approve20 = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 20_000_000n] });
    const hUpdate = harness({
      getBurner: async () => updateBurnerState,
      getOrCreateBurner: async () => updateBurnerState,
      updateBurner: async (_pk, _orig, patch) => {
        updateBurnerState = { ...updateBurnerState, ...patch };
        return updateBurnerState;
      },
      fetchRelayJob: async q => ({
        id: q.id,
        state: updatePollState,
        txHash: `0x${'dd'.repeat(32)}` as Hex
      })
    });
    await hUpdate.provider.request({ method: 'eth_requestAccounts' });
    await hUpdate.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: erc20Approve20 }]
    });
    expect(updateBurnerState.activeApprovals[0]?.amount).toBe('20000000');
    updatePollState = 'reverted';
    const updateJob = [...hUpdate.store.jobs.values()][0]!;
    await hUpdate.provider.waitForJobForTests(updateJob.jobId);
    expect(updateBurnerState.dirtyApprovals).toBe(true);
    expect(updateBurnerState.activeApprovals).toEqual([
      expect.objectContaining({ standard: 'erc20', amount: '10000000' })
    ]);

    // Post-clamp drop/revoke overrides pre-clamp simulation approval diffs while retaining indirect simulation approvals.
    const hDropClamp = harness({
      simulateBatch: async () => ({
        ok: true,
        gasEstimate: 50_000n,
        limitedSimulation: false,
        assetChanges: [],
        approvalChanges: [
          {
            token: USDC.toUpperCase() as Address,
            spender: SPENDER.toUpperCase() as Address,
            amount: 10_000_000n,
            unlimited: false,
            standard: 'erc20'
          },
          {
            token: WETH.toUpperCase() as Address,
            spender: SPENDER.toUpperCase() as Address,
            amount: 7_000n,
            unlimited: false,
            standard: 'erc20'
          }
        ]
      }),
      confirmAction: async () => ({
        approved: true,
        clampedCalls: [{ to: TARGET, value: 0n, data: '0xdeadbeef' }]
      })
    });
    await hDropClamp.provider.request({ method: 'eth_requestAccounts' });
    await hDropClamp.provider.request({
      method: 'wallet_sendCalls',
      params: [
        {
          calls: [
            { to: USDC, data: erc20Approve10 },
            { to: TARGET, data: '0xdeadbeef' }
          ]
        }
      ]
    });
    expect(hDropClamp.getBurner().activeApprovals).toEqual([
      expect.objectContaining({ tokenAddress: WETH.toLowerCase(), amount: '7000' })
    ]);

    // Immediate reverted submitRelay does not keep new approvals stuck dirty.
    const immReverted = harness({
      submitRelay: async sub => ({
        id: batchDigest(
          CHAIN_CFG.calibur,
          {
            chainId: sub.chainId,
            evmAddress: sub.evmAddress,
            executor: EXECUTOR,
            batchNonce: sub.batchNonce,
            salt: sub.salt,
            deadline: sub.deadline
          },
          sub.calls
        ),
        state: 'reverted',
        txHash: `0x${'ee'.repeat(32)}`
      })
    });
    await immReverted.provider.request({ method: 'eth_requestAccounts' });
    await immReverted.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: erc20Approve10 }]
    });
    expect(immReverted.getBurner().dirtyApprovals).toBe(false);
    expect(immReverted.getBurner().activeApprovals).toEqual([]);

    // wallet_getCallsStatus fires onJobUpdated / onJobSettled and rolls back without crashing when txHash is empty/undefined.
    const onUpdated = jest.fn();
    const onSettled = jest.fn();
    const hydrated = harness({
      onJobUpdated: onUpdated,
      onJobSettled: onSettled,
      fetchRelayJob: async q => ({ id: q.id, state: 'reverted', txHash: undefined as unknown as Hex })
    });
    const pendingBurner = makeBurner({ dirtyApprovals: true, activeApprovals: [initialApproval] });
    hydrated.provider.hydrateConnectedBurner(pendingBurner);
    const hydratedJobId = `0x${'44'.repeat(32)}` as Hex;
    const hydratedBatchId = `0x${'55'.repeat(32)}` as Hex;
    await hydrated.store.putJob({
      jobId: hydratedJobId,
      batchId: hydratedBatchId,
      chainId: 8453,
      burnerAddress: BURNER_ADDR,
      origin: 'https://app.uniswap.org',
      sentHashes: [`0x${'12'.repeat(32)}`],
      deadline: Math.floor(NOW_MS / 1000) + 600,
      status: 'pending',
      updatedAt: NOW_MS
    });
    const callsStatus = await hydrated.provider.request<{ status: number }>({
      method: 'wallet_getCallsStatus',
      params: [hydratedBatchId]
    });
    expect(callsStatus.status).toBe(500);
    expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({ status: 'reverted' }));

    // wallet_getCallsStatus checks Set membership across sentHashes and fires onJobUpdated + onJobSettled on succeeded.
    const onSucceededUpdated = jest.fn();
    const onSucceededSettled = jest.fn();
    const hashA = `0x${'12'.repeat(32)}` as Hex;
    const hashB = `0x${'34'.repeat(32)}` as Hex;
    let callsPollState: 'pending' | 'succeeded' = 'pending';
    let callsPollHash: Hex | undefined = hashB;
    const hStatusSet = harness({
      onJobUpdated: onSucceededUpdated,
      onJobSettled: onSucceededSettled,
      fetchRelayJob: async q => ({ id: q.id, state: callsPollState, txHash: callsPollHash as Hex })
    });
    hStatusSet.provider.hydrateConnectedBurner(makeBurner());
    const setJobId = `0x${'66'.repeat(32)}` as Hex;
    const setBatchId = `0x${'77'.repeat(32)}` as Hex;
    await hStatusSet.store.putJob({
      jobId: setJobId,
      batchId: setBatchId,
      chainId: 8453,
      burnerAddress: BURNER_ADDR,
      origin: 'https://app.uniswap.org',
      sentHashes: [hashA, hashB],
      deadline: Math.floor(NOW_MS / 1000) + 600,
      status: 'pending',
      updatedAt: NOW_MS
    });
    await hStatusSet.provider.request({ method: 'wallet_getCallsStatus', params: [setBatchId] });
    expect(onSucceededUpdated).not.toHaveBeenCalled();

    callsPollState = 'succeeded';
    callsPollHash = undefined;
    const settledStatus = await hStatusSet.provider.request<{ status: number }>({
      method: 'wallet_getCallsStatus',
      params: [setBatchId]
    });
    expect(settledStatus.status).toBe(200);
    expect(onSucceededUpdated).toHaveBeenCalledWith(expect.objectContaining({ status: 'succeeded' }));
    expect(onSucceededSettled).toHaveBeenCalledWith(
      expect.objectContaining({ address: BURNER_ADDR }),
      expect.objectContaining({ status: 'succeeded' })
    );

    // Reverted background poller after wallet_revokePermissions must NOT resurrect connectedBurner.
    const revokeH = harness({
      fetchRelayJob: async q => ({ id: q.id, state: 'reverted', txHash: `0x${'cc'.repeat(32)}` as Hex })
    });
    await revokeH.provider.request({ method: 'eth_requestAccounts' });
    await revokeH.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: erc20Approve10 }]
    });
    await revokeH.provider.request({ method: 'wallet_revokePermissions' });
    const revJob = [...revokeH.store.jobs.values()][0]!;
    await revokeH.provider.waitForJobForTests(revJob.jobId);
    expect(await revokeH.provider.request({ method: 'eth_accounts' })).toEqual([]);
    expect(revokeH.getBurner().dirtyApprovals).toBe(false);
    expect(revokeH.getBurner().activeApprovals).toEqual([]);

    // wallet_revokePermissions during async eth_signTypedData_v4 signing must NOT resurrect connectedBurner.
    let resolveSignTyped!: (val: { signature: Hex; erc1271Signature: Hex; address: Address }) => void;
    const hRevokeTyped = harness({
      signTypedData: () =>
        new Promise(resolve => {
          resolveSignTyped = resolve;
        })
    });
    await hRevokeTyped.provider.request({ method: 'eth_requestAccounts' });
    const permit2TypedData = {
      domain: { name: 'Permit2', chainId: 8453, verifyingContract: SHIELD_CANONICAL_PERMIT2 },
      primaryType: 'PermitSingle',
      types: { PermitSingle: [{ name: 'details', type: 'PermitDetails' }] },
      message: {
        spender: SPENDER,
        details: {
          token: USDC,
          amount: '1000000',
          expiration: '1900000000',
          nonce: '0'
        }
      }
    };
    const typedPromise = hRevokeTyped.provider.request<Hex>({
      method: 'eth_signTypedData_v4',
      params: [BURNER_ADDR, JSON.stringify(permit2TypedData)]
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    await hRevokeTyped.provider.request({ method: 'wallet_revokePermissions' });
    resolveSignTyped({
      signature: `0x${'ff'.repeat(65)}`,
      erc1271Signature: `0x${'ff'.repeat(65)}`,
      address: BURNER_ADDR
    });
    await typedPromise;
    expect(await hRevokeTyped.provider.request({ method: 'eth_accounts' })).toEqual([]);
  });

  it('preserves later and same-key approvals when an earlier job reverts after revoke or concurrent updates', async () => {
    const approveUsdc10 = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 10_000_000n] });
    const approveUsdc20 = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 20_000_000n] });
    const approveUsdc30 = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 30_000_000n] });
    const approveUsdc0 = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 0n] });
    const approveWeth5k = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 5_000n] });

    // 1. Revoke after J1 (USDC) and J2 (WETH) then J1 reverts -> preserves WETH and keeps disconnected.
    const jobStates1 = new Map<string, 'pending' | 'succeeded' | 'reverted'>();
    let seq1 = 2n;
    const hRevokePreserve = harness({
      fetchRelayAccount: async q => ({
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: 'deduct',
        executor: EXECUTOR,
        feeRecipient: FEE_RECIPIENT,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: seq1,
        feeTokens: [USDC],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      }),
      fetchRelayQuote: async q => ({
        chainId: q.chainId,
        token: USDC,
        recipient: FEE_RECIPIENT,
        fee: 150_000n,
        gas: 180_000n,
        sequence: seq1,
        validUntil: Math.floor(NOW_MS / 1000) + 120,
        l1Fee: 0n,
        signature: `0x${'ab'.repeat(65)}`
      }),
      submitRelay: async sub => {
        const id = batchDigest(
          CHAIN_CFG.calibur,
          {
            chainId: sub.chainId,
            evmAddress: sub.evmAddress,
            executor: EXECUTOR,
            batchNonce: sub.batchNonce,
            salt: sub.salt,
            deadline: sub.deadline
          },
          sub.calls
        );
        seq1 += 1n;
        jobStates1.set(id.toLowerCase(), 'pending');
        return { id, state: 'pending', txHash: `0x${'aa'.repeat(32)}` };
      },
      fetchRelayJob: async q => ({
        id: q.id,
        state: jobStates1.get(q.id.toLowerCase()) ?? 'pending',
        txHash: `0x${'bb'.repeat(32)}` as Hex
      })
    });
    await hRevokePreserve.provider.request({ method: 'eth_requestAccounts' });
    await hRevokePreserve.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: approveUsdc10 }]
    });
    const j1Id = [...hRevokePreserve.store.jobs.keys()][0]! as Hex;
    await hRevokePreserve.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: WETH, data: approveWeth5k }]
    });
    const j2Id = [...hRevokePreserve.store.jobs.keys()][1]! as Hex;
    expect(hRevokePreserve.getBurner().activeApprovals).toHaveLength(2);

    await hRevokePreserve.provider.request({ method: 'wallet_revokePermissions' });
    jobStates1.set(j2Id, 'succeeded');
    await hRevokePreserve.provider.waitForJobForTests(j2Id);
    jobStates1.set(j1Id, 'reverted');
    await hRevokePreserve.provider.waitForJobForTests(j1Id);

    expect(await hRevokePreserve.provider.request({ method: 'eth_accounts' })).toEqual([]);
    expect(hRevokePreserve.getBurner().dirtyApprovals).toBe(true);
    expect(hRevokePreserve.getBurner().activeApprovals).toEqual([
      expect.objectContaining({ tokenAddress: WETH.toLowerCase(), amount: '5000' })
    ]);

    // 2. Revoke + external burner rotation before J1 reverts -> must never overwrite rotated burner using stale hint.
    let currentExternalBurner = makeBurner({ epoch: 0 });
    const updateCallsOnRotated: unknown[] = [];
    const hRotatedRevoke = harness({
      getBurner: async () => currentExternalBurner,
      getOrCreateBurner: async () => currentExternalBurner,
      updateBurner: async (_pk, _orig, patch) => {
        if (currentExternalBurner.epoch !== 0) {
          updateCallsOnRotated.push(patch);
          throw new Error('epoch mismatch');
        }
        currentExternalBurner = { ...currentExternalBurner, ...patch };
        return currentExternalBurner;
      },
      fetchRelayJob: async q => ({ id: q.id, state: 'reverted', txHash: `0x${'cc'.repeat(32)}` as Hex })
    });
    await hRotatedRevoke.provider.request({ method: 'eth_requestAccounts' });
    await hRotatedRevoke.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: approveUsdc10 }]
    });
    await hRotatedRevoke.provider.request({ method: 'wallet_revokePermissions' });
    currentExternalBurner = makeBurner({
      epoch: 1,
      address: '0x9999999999999999999999999999999999999999' as Address,
      activeApprovals: [
        {
          chainId: 8453,
          tokenAddress: WETH.toLowerCase() as Address,
          spender: SPENDER.toLowerCase() as Address,
          amount: '777',
          isUnlimited: false,
          standard: 'erc20',
          updatedAt: NOW_MS
        }
      ],
      dirtyApprovals: true
    });
    const rotJob = [...hRotatedRevoke.store.jobs.values()][0]!;
    await hRotatedRevoke.provider.waitForJobForTests(rotJob.jobId);
    expect(currentExternalBurner.activeApprovals).toHaveLength(1);
    expect(currentExternalBurner.activeApprovals[0]?.amount).toBe('777');
    expect(updateCallsOnRotated.every(p => !('activeApprovals' in (p as Record<string, unknown>)))).toBe(true);

    // 3. Same-key J1 (added 10M) then J2 (updated 20M), J1 reverts -> preserves 20M instead of deleting.
    const sameKeyStates = new Map<string, 'pending' | 'succeeded' | 'reverted'>();
    let seqSame = 2n;
    const makeSameKeyHarness = (initialApprovals: IShieldBurner['activeApprovals'] = []) => {
      sameKeyStates.clear();
      seqSame = 2n;
      let b = makeBurner({ dirtyApprovals: initialApprovals.length > 0, activeApprovals: initialApprovals });
      const h = harness({
        getBurner: async () => b,
        getOrCreateBurner: async () => b,
        updateBurner: async (_pk, _orig, patch) => {
          b = { ...b, ...patch };
          return b;
        },
        fetchRelayAccount: async q => ({
          chainId: q.chainId,
          address: BURNER_ADDR,
          mode: 'deduct',
          executor: EXECUTOR,
          feeRecipient: FEE_RECIPIENT,
          needsAuthorization: false,
          authorizationNonce: 0,
          salt: SALT,
          sequence: seqSame,
          feeTokens: [USDC],
          allowedTargets: null,
          balances: [],
          relayerFunded: true
        }),
        fetchRelayQuote: async q => ({
          chainId: q.chainId,
          token: USDC,
          recipient: FEE_RECIPIENT,
          fee: 150_000n,
          gas: 180_000n,
          sequence: seqSame,
          validUntil: Math.floor(NOW_MS / 1000) + 120,
          l1Fee: 0n,
          signature: `0x${'ab'.repeat(65)}`
        }),
        submitRelay: async sub => {
          const id = batchDigest(
            CHAIN_CFG.calibur,
            {
              chainId: sub.chainId,
              evmAddress: sub.evmAddress,
              executor: EXECUTOR,
              batchNonce: sub.batchNonce,
              salt: sub.salt,
              deadline: sub.deadline
            },
            sub.calls
          );
          seqSame += 1n;
          sameKeyStates.set(id.toLowerCase(), 'pending');
          return { id, state: 'pending', txHash: `0x${'aa'.repeat(32)}` };
        },
        fetchRelayJob: async q => ({
          id: q.id,
          state: sameKeyStates.get(q.id.toLowerCase()) ?? 'pending',
          txHash: `0x${'bb'.repeat(32)}` as Hex
        })
      });
      return { ...h, getState: () => b };
    };

    const hAddedOverwrite = makeSameKeyHarness([]);
    await hAddedOverwrite.provider.request({ method: 'eth_requestAccounts' });
    await hAddedOverwrite.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: approveUsdc10 }]
    });
    await hAddedOverwrite.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: approveUsdc20 }]
    });
    const [addedJ1, addedJ2] = [...hAddedOverwrite.store.jobs.keys()] as [Hex, Hex];
    sameKeyStates.set(addedJ2, 'succeeded');
    await hAddedOverwrite.provider.waitForJobForTests(addedJ2);
    sameKeyStates.set(addedJ1, 'reverted');
    await hAddedOverwrite.provider.waitForJobForTests(addedJ1);
    expect(hAddedOverwrite.getState().dirtyApprovals).toBe(true);
    expect(hAddedOverwrite.getState().activeApprovals).toEqual([
      expect.objectContaining({ tokenAddress: USDC.toLowerCase(), amount: '20000000' })
    ]);

    // 4. Same-key with prior 10M: J1 updates to 20M, J2 updates to 30M, J1 reverts -> preserves 30M instead of restoring 10M.
    const prior10 = {
      chainId: 8453,
      tokenAddress: USDC.toLowerCase() as Address,
      spender: SPENDER.toLowerCase() as Address,
      amount: '10000000',
      isUnlimited: false,
      standard: 'erc20' as const,
      updatedAt: NOW_MS
    };
    const hPriorOverwrite = makeSameKeyHarness([prior10]);
    await hPriorOverwrite.provider.request({ method: 'eth_requestAccounts' });
    await hPriorOverwrite.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: approveUsdc20 }]
    });
    await hPriorOverwrite.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: approveUsdc30 }]
    });
    const [priorJ1, priorJ2] = [...hPriorOverwrite.store.jobs.keys()] as [Hex, Hex];
    sameKeyStates.set(priorJ2, 'succeeded');
    await hPriorOverwrite.provider.waitForJobForTests(priorJ2);
    sameKeyStates.set(priorJ1, 'reverted');
    await hPriorOverwrite.provider.waitForJobForTests(priorJ1);
    expect(hPriorOverwrite.getState().dirtyApprovals).toBe(true);
    expect(hPriorOverwrite.getState().activeApprovals).toEqual([
      expect.objectContaining({ tokenAddress: USDC.toLowerCase(), amount: '30000000' })
    ]);

    // 5. Same-key identical amount (10M then 10M at same NOW_MS): J1 reverts while J2 succeeded -> preserves 10M.
    const hSameAmt = makeSameKeyHarness([]);
    await hSameAmt.provider.request({ method: 'eth_requestAccounts' });
    await hSameAmt.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: approveUsdc10 }]
    });
    await hSameAmt.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: approveUsdc10 }]
    });
    const [sameAmtJ1, sameAmtJ2] = [...hSameAmt.store.jobs.keys()] as [Hex, Hex];
    sameKeyStates.set(sameAmtJ2, 'succeeded');
    await hSameAmt.provider.waitForJobForTests(sameAmtJ2);
    sameKeyStates.set(sameAmtJ1, 'reverted');
    await hSameAmt.provider.waitForJobForTests(sameAmtJ1);
    expect(hSameAmt.getState().dirtyApprovals).toBe(true);
    expect(hSameAmt.getState().activeApprovals).toEqual([
      expect.objectContaining({ tokenAddress: USDC.toLowerCase(), amount: '10000000' })
    ]);

    // 6. Same-key with prior 10M: J1 revokes (0), J2 re-approves (20M), J1 reverts -> preserves 20M.
    const hRevokeThenReapprove = makeSameKeyHarness([prior10]);
    await hRevokeThenReapprove.provider.request({ method: 'eth_requestAccounts' });
    await hRevokeThenReapprove.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: approveUsdc0 }]
    });
    await hRevokeThenReapprove.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: approveUsdc20 }]
    });
    const [revJ1, revJ2] = [...hRevokeThenReapprove.store.jobs.keys()] as [Hex, Hex];
    sameKeyStates.set(revJ2, 'succeeded');
    await hRevokeThenReapprove.provider.waitForJobForTests(revJ2);
    sameKeyStates.set(revJ1, 'reverted');
    await hRevokeThenReapprove.provider.waitForJobForTests(revJ1);
    expect(hRevokeThenReapprove.getState().activeApprovals).toEqual([
      expect.objectContaining({ tokenAddress: USDC.toLowerCase(), amount: '20000000' })
    ]);

    // 7. Concurrent J1 (10M) and J2 (20M) both revert out of order (J1 first, then J2) -> cleanly restores empty.
    const hBothRevert = makeSameKeyHarness([]);
    await hBothRevert.provider.request({ method: 'eth_requestAccounts' });
    await hBothRevert.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: approveUsdc10 }]
    });
    await hBothRevert.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: approveUsdc20 }]
    });
    const [bothJ1, bothJ2] = [...hBothRevert.store.jobs.keys()] as [Hex, Hex];
    sameKeyStates.set(bothJ1, 'reverted');
    await hBothRevert.provider.waitForJobForTests(bothJ1);
    expect(hBothRevert.getState().activeApprovals).toEqual([
      expect.objectContaining({ tokenAddress: USDC.toLowerCase(), amount: '20000000' })
    ]);
    sameKeyStates.set(bothJ2, 'reverted');
    await hBothRevert.provider.waitForJobForTests(bothJ2);
    expect(hBothRevert.getState().dirtyApprovals).toBe(false);
    expect(hBothRevert.getState().activeApprovals).toEqual([]);

    // 8. Concurrent J1 revert + wallet_revokePermissions during eth_signTypedData_v4 does not resurrect J1 approval.
    let resolveTypedSign!: (val: { signature: Hex; erc1271Signature: Hex; address: Address }) => void;
    let releasePoll!: () => void;
    const pollGate = new Promise<void>(resolve => {
      releasePoll = resolve;
    });
    let concurrentState: 'pending' | 'reverted' = 'pending';
    const hConcurrentTyped = harness({
      fetchRelayJob: async q => {
        await pollGate;
        return {
          id: q.id,
          state: concurrentState,
          txHash: `0x${'cc'.repeat(32)}` as Hex
        };
      },
      signTypedData: () =>
        new Promise(resolve => {
          resolveTypedSign = resolve;
        })
    });
    await hConcurrentTyped.provider.request({ method: 'eth_requestAccounts' });
    await hConcurrentTyped.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: approveUsdc10 }]
    });
    const concurrentJob = [...hConcurrentTyped.store.jobs.values()][0]!;
    const permit2Weth = {
      domain: { name: 'Permit2', chainId: 8453, verifyingContract: SHIELD_CANONICAL_PERMIT2 },
      primaryType: 'PermitSingle',
      types: { PermitSingle: [{ name: 'details', type: 'PermitDetails' }] },
      message: {
        spender: SPENDER,
        details: {
          token: WETH,
          amount: '5000',
          expiration: '1900000000',
          nonce: '0'
        }
      }
    };
    const pendingTyped = hConcurrentTyped.provider.request<Hex>({
      method: 'eth_signTypedData_v4',
      params: [BURNER_ADDR, JSON.stringify(permit2Weth)]
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    concurrentState = 'reverted';
    releasePoll();
    await hConcurrentTyped.provider.waitForJobForTests(concurrentJob.jobId);
    await hConcurrentTyped.provider.request({ method: 'wallet_revokePermissions' });
    resolveTypedSign({
      signature: `0x${'ff'.repeat(65)}`,
      erc1271Signature: `0x${'ff'.repeat(65)}`,
      address: BURNER_ADDR
    });
    await pendingTyped;
    expect(await hConcurrentTyped.provider.request({ method: 'eth_accounts' })).toEqual([]);
    expect(hConcurrentTyped.getBurner().activeApprovals).toEqual([
      expect.objectContaining({ standard: 'permit2', tokenAddress: WETH.toLowerCase(), amount: '5000' })
    ]);

    // 9. When getBurner is supplied and reports retired/rotated after revoke, rollback never calls updateBurner.
    let storedRetiredBurner = makeBurner({ epoch: 0 });
    const updateAfterRetireSpy = jest.fn(async (_pk: string, _orig: string, patch: any) => {
      storedRetiredBurner = { ...storedRetiredBurner, ...patch };
      return storedRetiredBurner;
    });
    const hRetiredWithGetter = harness({
      getBurner: async () => storedRetiredBurner,
      getOrCreateBurner: async () => storedRetiredBurner,
      updateBurner: updateAfterRetireSpy,
      fetchRelayJob: async q => ({ id: q.id, state: 'reverted', txHash: `0x${'cc'.repeat(32)}` as Hex })
    });
    await hRetiredWithGetter.provider.request({ method: 'eth_requestAccounts' });
    await hRetiredWithGetter.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: approveUsdc10 }]
    });
    updateAfterRetireSpy.mockClear();
    await hRetiredWithGetter.provider.request({ method: 'wallet_revokePermissions' });
    storedRetiredBurner = { ...storedRetiredBurner, retiredAt: NOW_MS + 5_000 };
    const retJob = [...hRetiredWithGetter.store.jobs.values()][0]!;
    await hRetiredWithGetter.provider.waitForJobForTests(retJob.jobId);
    expect(updateAfterRetireSpy).not.toHaveBeenCalled();
  });

  it('serializes concurrent poller and wallet_getCallsStatus per job, preserves sentHashes, prevents status regression, and settles once', async () => {
    const hashA = `0x${'11'.repeat(32)}` as Hex;
    const hashB = `0x${'22'.repeat(32)}` as Hex;
    const hashC = `0x${'33'.repeat(32)}` as Hex;

    // 1. Concurrent wallet_getCallsStatus + poller must not duplicate onJobSettled/onJobUpdated or regress terminal status.
    const onUpdated1 = jest.fn();
    const onSettled1 = jest.fn();
    let resolveFirstFetch!: (val: { id: Hex; state: 'pending' | 'succeeded'; txHash: Hex }) => void;
    let resolveSecondFetch!: (val: { id: Hex; state: 'pending' | 'succeeded'; txHash: Hex }) => void;
    let releasePollerSleep!: () => void;
    let fetchCount = 0;
    const rawStore = memoryStore();
    const delayedStore: ShieldRelayStore & { jobs: Map<string, IShieldRelayJob> } = {
      jobs: rawStore.jobs,
      getJob: rawStore.getJob,
      getJobByBatchId: rawStore.getJobByBatchId,
      async putJob(job) {
        await new Promise(resolve => setTimeout(resolve, 10));
        await rawStore.putJob(job);
      }
    };
    const hRace = harness({
      relayStore: delayedStore,
      onJobUpdated: onUpdated1,
      onJobSettled: onSettled1,
      sleep: async () =>
        new Promise<void>(resolve => {
          releasePollerSleep = resolve;
        }),
      fetchRelayJob: () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return new Promise(resolve => {
            resolveFirstFetch = resolve;
          });
        }
        return new Promise(resolve => {
          resolveSecondFetch = resolve;
        });
      }
    });
    await hRace.provider.request({ method: 'eth_requestAccounts' });
    const sendCallsRes = await hRace.provider.request<{ id: Hex }>({
      method: 'wallet_sendCalls',
      params: [{ calls: [{ to: TARGET, data: '0x1234' }] }]
    });
    const raceJob = [...delayedStore.jobs.values()][0]!;

    // Start wallet_getCallsStatus (call 1) and wake up background poller (call 2) concurrently.
    const statusPromise = hRace.provider.request<{ status: number }>({
      method: 'wallet_getCallsStatus',
      params: [sendCallsRes.id]
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    releasePollerSleep();
    await new Promise(resolve => setTimeout(resolve, 0));

    // If serialized, only the first fetch is in flight until it completes; if unserialized, both are in flight.
    expect(fetchCount).toBe(1);
    resolveFirstFetch({ id: raceJob.jobId, state: 'succeeded', txHash: hashB });
    await statusPromise;

    // Wake poller if it yielded again; it should observe terminal status without polling or double-settling.
    releasePollerSleep?.();
    await hRace.provider.waitForJobForTests(raceJob.jobId);
    expect(resolveSecondFetch).toBeUndefined();
    expect((await delayedStore.getJob(raceJob.jobId))?.status).toBe('succeeded');
    expect(onSettled1).toHaveBeenCalledTimes(1);
    expect(onUpdated1.mock.calls.filter(([j]) => j.status === 'succeeded')).toHaveLength(1);

    // 2. Two concurrent wallet_getCallsStatus calls on a pending job settle at most once and never regress on delayed pending response.
    const onUpdated2 = jest.fn();
    const onSettled2 = jest.fn();
    let statusFetchCall = 0;
    let resolveStatus1!: (val: { id: Hex; state: 'pending' | 'succeeded'; txHash: Hex }) => void;
    let resolveStatus2!: (val: { id: Hex; state: 'pending' | 'succeeded'; txHash: Hex }) => void;
    const hConcurrentStatus = harness({
      relayStore: delayedStore,
      onJobUpdated: onUpdated2,
      onJobSettled: onSettled2,
      fetchRelayJob: () => {
        statusFetchCall += 1;
        if (statusFetchCall === 1) {
          return new Promise(resolve => {
            resolveStatus1 = resolve;
          });
        }
        return new Promise(resolve => {
          resolveStatus2 = resolve;
        });
      }
    });
    const manualJobId = `0x${'78'.repeat(32)}` as Hex;
    const manualBatchId = `0x${'79'.repeat(32)}` as Hex;
    hConcurrentStatus.provider.hydrateConnectedBurner(makeBurner());
    await delayedStore.putJob({
      jobId: manualJobId,
      batchId: manualBatchId,
      chainId: 8453,
      burnerAddress: BURNER_ADDR,
      origin: 'https://app.uniswap.org',
      sentHashes: [hashA],
      deadline: Math.floor(NOW_MS / 1000) + 600,
      status: 'pending',
      updatedAt: NOW_MS
    });
    const reqA = hConcurrentStatus.provider.request<{ status: number }>({
      method: 'wallet_getCallsStatus',
      params: [manualBatchId]
    });
    const reqB = hConcurrentStatus.provider.request<{ status: number }>({
      method: 'wallet_getCallsStatus',
      params: [manualBatchId]
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    resolveStatus1({ id: manualJobId, state: 'succeeded', txHash: hashB });
    await new Promise(resolve => setTimeout(resolve, 0));
    resolveStatus2?.({ id: manualJobId, state: 'pending', txHash: hashC });
    const [resA, resB] = await Promise.all([reqA, reqB]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect((await delayedStore.getJob(manualJobId))?.status).toBe('succeeded');
    expect(onSettled2).toHaveBeenCalledTimes(1);
    expect(onUpdated2).toHaveBeenCalledTimes(1);

    // 3. Background poller merges sentHashes against latestAfterPoll.sentHashes (never drops hashes added while awaiting).
    let releaseHashSleep!: () => void;
    let hashPollIdx = 0;
    const hHashMerge = harness({
      submitRelay: async sub => {
        const id = batchDigest(
          CHAIN_CFG.calibur,
          {
            chainId: sub.chainId,
            evmAddress: sub.evmAddress,
            executor: EXECUTOR,
            batchNonce: sub.batchNonce,
            salt: sub.salt,
            deadline: sub.deadline
          },
          sub.calls
        );
        return { id, state: 'pending', txHash: hashA };
      },
      sleep: async () =>
        new Promise<void>(resolve => {
          releaseHashSleep = resolve;
        }),
      fetchRelayJob: async q => {
        hashPollIdx += 1;
        if (hashPollIdx === 1) {
          return { id: q.id, state: 'pending', txHash: hashB };
        }
        return { id: q.id, state: 'succeeded', txHash: hashC };
      }
    });
    await hHashMerge.provider.request({ method: 'eth_requestAccounts' });
    const mergeCalls = await hHashMerge.provider.request<{ id: Hex }>({
      method: 'wallet_sendCalls',
      params: [{ calls: [{ to: TARGET, data: '0x1234' }] }]
    });
    const mergeJob = [...hHashMerge.store.jobs.values()][0]!;
    // Before background poller wakes from sleep, wallet_getCallsStatus observes pending hashB.
    await hHashMerge.provider.request({ method: 'wallet_getCallsStatus', params: [mergeCalls.id] });
    expect((await hHashMerge.store.getJob(mergeJob.jobId))?.sentHashes).toEqual([hashA, hashB]);

    // Now wake poller for its poll -> gets succeeded + hashC; must preserve hashB in sentHashes.
    releaseHashSleep();
    const finalMerged = await hHashMerge.provider.waitForJobForTests(mergeJob.jobId);
    expect(finalMerged?.status).toBe('succeeded');
    expect(finalMerged?.sentHashes).toEqual([hashA, hashB, hashC]);

    // 4. wallet_getCallsStatus resolves burnerHint consistently even after wallet_revokePermissions when getBurner is supplied.
    const onSettledRevokedStatus = jest.fn();
    let storedBurnerForStatus = makeBurner({
      dirtyApprovals: true,
      activeApprovals: [
        {
          chainId: 8453,
          tokenAddress: WETH.toLowerCase() as Address,
          spender: SPENDER.toLowerCase() as Address,
          amount: '999',
          isUnlimited: false,
          standard: 'erc20',
          updatedAt: NOW_MS
        }
      ]
    });
    const hStatusHint = harness({
      getBurner: async () => storedBurnerForStatus,
      getOrCreateBurner: async () => storedBurnerForStatus,
      sleep: async () => new Promise<void>(() => {}),
      onJobSettled: onSettledRevokedStatus,
      fetchRelayJob: async q => ({ id: q.id, state: 'succeeded', txHash: hashB })
    });
    await hStatusHint.provider.request({ method: 'eth_requestAccounts' });
    const statusHintSend = await hStatusHint.provider.request<{ id: Hex }>({
      method: 'wallet_sendCalls',
      params: [{ calls: [{ to: TARGET, data: '0x1234' }] }]
    });
    storedBurnerForStatus = {
      ...storedBurnerForStatus,
      activeApprovals: [
        ...storedBurnerForStatus.activeApprovals,
        {
          chainId: 8453,
          tokenAddress: USDC.toLowerCase() as Address,
          spender: SPENDER.toLowerCase() as Address,
          amount: '42',
          isUnlimited: false,
          standard: 'erc20',
          updatedAt: NOW_MS
        }
      ]
    };
    await hStatusHint.provider.request({ method: 'wallet_revokePermissions' });
    const statusHintRes = await hStatusHint.provider.request<{ status: number }>({
      method: 'wallet_getCallsStatus',
      params: [statusHintSend.id]
    });
    expect(statusHintRes.status).toBe(200);
    expect(onSettledRevokedStatus).toHaveBeenCalledTimes(1);
    expect(onSettledRevokedStatus.mock.calls[0]?.[0]?.activeApprovals).toHaveLength(2);

    // 5. External terminal store write mid-poll rejects non-terminal regression even when remote responds pending with a new hash.
    const extStore = memoryStore();
    const putSpy = jest.spyOn(extStore, 'putJob');
    const extJobId = `0x${'81'.repeat(32)}` as Hex;
    const extBatchId = `0x${'82'.repeat(32)}` as Hex;
    let resolveExtFetch!: (val: { id: Hex; state: 'pending'; txHash: Hex }) => void;
    const hNoRegress = harness({
      relayStore: extStore,
      fetchRelayJob: () =>
        new Promise(resolve => {
          resolveExtFetch = resolve;
        })
    });
    hNoRegress.provider.hydrateConnectedBurner(makeBurner());
    await extStore.putJob({
      jobId: extJobId,
      batchId: extBatchId,
      chainId: 8453,
      burnerAddress: BURNER_ADDR,
      origin: 'https://app.uniswap.org',
      sentHashes: [hashA],
      deadline: Math.floor(NOW_MS / 1000) + 600,
      status: 'pending',
      updatedAt: NOW_MS
    });
    putSpy.mockClear();
    const noRegressReq = hNoRegress.provider.request<{ status: number }>({
      method: 'wallet_getCallsStatus',
      params: [extBatchId]
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    await extStore.putJob({
      jobId: extJobId,
      batchId: extBatchId,
      chainId: 8453,
      burnerAddress: BURNER_ADDR,
      origin: 'https://app.uniswap.org',
      sentHashes: [hashA, hashB],
      finalTxHash: hashB,
      deadline: Math.floor(NOW_MS / 1000) + 600,
      status: 'succeeded',
      updatedAt: NOW_MS + 10
    });
    putSpy.mockClear();
    resolveExtFetch({ id: extJobId, state: 'pending', txHash: hashC });
    const noRegressRes = await noRegressReq;
    expect(noRegressRes.status).toBe(200);
    expect(putSpy).not.toHaveBeenCalled();
    expect((await extStore.getJob(extJobId))?.status).toBe('succeeded');
    expect((await extStore.getJob(extJobId))?.finalTxHash).toBe(hashB);
  });

  it('guards wallet_switchEthereumChain against updateBurner errors/races, gates wallet_getCapabilities, rejects empty feeTokens on Shield chains, and falls back to jobId for eth_sendTransaction', async () => {
    // 1a. wallet_switchEthereumChain leaves currentChainId clean and does not emit chainChanged if updateBurner throws.
    const chainEvents1: string[] = [];
    const hSwitchErr = harness({
      updateBurner: async () => {
        throw new Error('vault write failed');
      }
    });
    hSwitchErr.provider.on('chainChanged', cid => chainEvents1.push(String(cid)));
    await hSwitchErr.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hSwitchErr.provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0xa4b1' }] })
    ).rejects.toThrow('vault write failed');
    expect(hSwitchErr.provider.getChainId()).toBe(8453);
    expect(await hSwitchErr.provider.request({ method: 'eth_chainId' })).toBe('0x2105');
    expect(chainEvents1).toEqual([]);

    // 1b. wallet_switchEthereumChain does not overwrite hydrateConnectedBurner state or emit stale chainChanged.
    let resolveSwitchUpdate!: (b: IShieldBurner) => void;
    const chainEvents2: string[] = [];
    const hSwitchRace = harness({
      updateBurner: () =>
        new Promise<IShieldBurner>(resolve => {
          resolveSwitchUpdate = resolve;
        })
    });
    hSwitchRace.provider.on('chainChanged', cid => chainEvents2.push(String(cid)));
    await hSwitchRace.provider.request({ method: 'eth_requestAccounts' });
    const switchPromise = hSwitchRace.provider.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: '0xa4b1' }]
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    hSwitchRace.provider.hydrateConnectedBurner(makeBurner({ epoch: 1, chainId: 10 }));
    resolveSwitchUpdate(makeBurner({ epoch: 0, chainId: 42161 }));
    await switchPromise;
    expect(hSwitchRace.provider.getChainId()).toBe(10);
    expect(hSwitchRace.provider.getConnectedBurner()?.epoch).toBe(1);
    expect(chainEvents2).toEqual([]);

    // 2. wallet_getCapabilities filters chains using getChainCfg.
    const hCaps = harness({
      getRelayChainConfig: cid => (cid === 8453 || cid === 42161 ? { ...CHAIN_CFG, chainId: cid } : null)
    });
    const caps = await hCaps.provider.request<Record<string, unknown>>({ method: 'wallet_getCapabilities' });
    expect(Object.keys(caps).sort()).toEqual(['0x2105', '0xa4b1']);

    // 3. prepareAccountAndFee rejects empty feeTokens even on Base (8453) instead of falling back to usdcAddr.
    const hEmptyFeeTokens = harness({
      fetchRelayAccount: async q => ({
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: 'deduct',
        executor: EXECUTOR,
        feeRecipient: FEE_RECIPIENT,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: 2n,
        feeTokens: [],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      })
    });
    await hEmptyFeeTokens.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hEmptyFeeTokens.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toThrow('No Shield fee token configured');

    // 4. eth_sendTransaction falls back to job.jobId when pending submission has no txHash yet.
    const hNoTxHash = harness({
      submitRelay: async sub => {
        const id = batchDigest(
          CHAIN_CFG.calibur,
          {
            chainId: sub.chainId,
            evmAddress: sub.evmAddress,
            executor: EXECUTOR,
            batchNonce: sub.batchNonce,
            salt: sub.salt,
            deadline: sub.deadline
          },
          sub.calls
        );
        return { id, state: 'pending', txHash: undefined as unknown as Hex };
      }
    });
    await hNoTxHash.provider.request({ method: 'eth_requestAccounts' });
    const returnedHash = await hNoTxHash.provider.request<Hex>({
      method: 'eth_sendTransaction',
      params: [{ to: TARGET, data: '0x1234' }]
    });
    const storedPendingJob = [...hNoTxHash.store.jobs.values()][0]!;
    expect(returnedHash).toBe(storedPendingJob.jobId);
  });

  it('passes expectedEpoch and expectedAddress to signPersonalMessage/signTypedData and avoids mutating updateBurner on readFreshestBurner', async () => {
    let localBurner = makeBurner({ epoch: 0, address: BURNER_ADDR });
    const signPersonalSpy = jest.fn(async () => ({
      signature: `0x${'ee'.repeat(65)}` as Hex,
      erc1271Signature: `0x${'ee'.repeat(65)}` as Hex,
      address: BURNER_ADDR
    }));
    const signTypedSpy = jest.fn(async () => ({
      signature: `0x${'ff'.repeat(65)}` as Hex,
      erc1271Signature: `0x${'ff'.repeat(65)}` as Hex,
      address: BURNER_ADDR
    }));
    const getBurnerSpy = jest.fn(async () => localBurner);
    const updateBurnerSpy = jest.fn(
      async (_pk: string, _orig: string, patch: Parameters<ShieldProviderDeps['updateBurner']>[2]) => {
        localBurner = { ...localBurner, ...patch };
        return localBurner;
      }
    );
    let jobPollState: 'pending' | 'reverted' = 'pending';
    const erc20Approve = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 10_000_000n] });
    const h = harness({
      getBurner: getBurnerSpy,
      getOrCreateBurner: async () => localBurner,
      updateBurner: updateBurnerSpy,
      signPersonalMessage: signPersonalSpy,
      signTypedData: signTypedSpy,
      fetchRelayJob: async q => ({
        id: q.id,
        state: jobPollState,
        txHash: `0x${'dd'.repeat(32)}` as Hex
      })
    });
    await h.provider.request({ method: 'eth_requestAccounts' });
    await h.provider.request({ method: 'personal_sign', params: ['hello', BURNER_ADDR] });
    expect(signPersonalSpy).toHaveBeenCalledWith('miden-acct-1', 'https://app.uniswap.org', 'hello', {
      expectedEpoch: 0,
      expectedAddress: BURNER_ADDR
    });

    await h.provider.request({
      method: 'eth_signTypedData_v4',
      params: [
        BURNER_ADDR,
        JSON.stringify({
          domain: {
            name: 'Permit2',
            version: '1',
            chainId: 8453,
            verifyingContract: SHIELD_CANONICAL_PERMIT2
          },
          types: {
            PermitSingle: [
              { name: 'details', type: 'PermitDetails' },
              { name: 'spender', type: 'address' },
              { name: 'sigDeadline', type: 'uint256' }
            ],
            PermitDetails: [
              { name: 'token', type: 'address' },
              { name: 'amount', type: 'uint160' },
              { name: 'expiration', type: 'uint48' },
              { name: 'nonce', type: 'uint48' }
            ]
          },
          primaryType: 'PermitSingle',
          message: {
            details: { token: USDC, amount: '5000000', expiration: '1900000000', nonce: '0' },
            spender: SPENDER,
            sigDeadline: '1900000000'
          }
        })
      ]
    });
    expect(signTypedSpy).toHaveBeenCalledWith(
      'miden-acct-1',
      'https://app.uniswap.org',
      8453,
      expect.objectContaining({ primaryType: 'PermitSingle' }),
      { expectedEpoch: 0, expectedAddress: BURNER_ADDR }
    );

    // Trigger rollbackJobApprovals and verify updateBurner returning a stale epoch does not clobber connectedBurner.
    const updatesBeforeRollback = updateBurnerSpy.mock.calls.length;
    await h.provider.request({ method: 'eth_sendTransaction', params: [{ to: USDC, data: erc20Approve }] });
    updateBurnerSpy.mockResolvedValueOnce(makeBurner({ epoch: 1 }));
    jobPollState = 'reverted';
    const job0 = [...h.store.jobs.values()][0]!;
    await h.provider.waitForJobForTests(job0.jobId);
    expect(getBurnerSpy).toHaveBeenCalled();
    expect(updateBurnerSpy.mock.calls.length).toBeGreaterThan(updatesBeforeRollback);
    expect(h.provider.getConnectedBurner()?.epoch).toBe(0);
  });

  it('isolates relay jobs by origin across wallet_getCallsStatus, waitForJob, dexieShieldRelayStore, and duplicate wallet_sendCalls batchIds', async () => {
    const rawJobs = new Map<string, IShieldRelayJob>();
    const naiveStore: ShieldRelayStore = {
      async putJob(job) {
        rawJobs.set(job.jobId.toLowerCase(), job);
      },
      async getJob(jobId) {
        return rawJobs.get(jobId.toLowerCase());
      },
      async getJobByBatchId(batchId) {
        for (const job of rawJobs.values()) {
          if (job.batchId?.toLowerCase() === batchId.toLowerCase()) return job;
        }
        return undefined;
      }
    };
    const jobA: IShieldRelayJob = {
      jobId: `0x${'11'.repeat(32)}`,
      batchId: `0x${'22'.repeat(32)}`,
      chainId: 8453,
      burnerAddress: BURNER_ADDR,
      origin: 'https://app.uniswap.org',
      sentHashes: [`0x${'33'.repeat(32)}`],
      finalTxHash: `0x${'33'.repeat(32)}`,
      deadline: Math.floor(NOW_MS / 1000) + 600,
      status: 'succeeded',
      updatedAt: NOW_MS
    };
    await naiveStore.putJob(jobA);

    // Other origin cannot read jobA via wallet_getCallsStatus or waitForJob even with an un-scoped store.
    const hEvilNaive = harness({ origin: 'https://evil.example', relayStore: naiveStore });
    await expect(
      hEvilNaive.provider.request({ method: 'wallet_getCallsStatus', params: [jobA.batchId] })
    ).rejects.toMatchObject({ code: -32602 });
    await expect(hEvilNaive.provider.waitForJob(jobA.jobId)).resolves.toBeUndefined();

    // Cross-origin shared memoryStore allows origin B to submit the same custom batchId without colliding with origin A,
    // while same-origin duplicate first.id is rejected cleanly before confirmAction.
    const sharedStore = memoryStore();
    await sharedStore.putJob(jobA);
    const hEvilShared = harness({ origin: 'https://evil.example', relayStore: sharedStore });
    await hEvilShared.provider.request({ method: 'eth_requestAccounts' });
    const crossOriginSend = await hEvilShared.provider.request<{ id: Hex }>({
      method: 'wallet_sendCalls',
      params: [{ id: jobA.batchId, calls: [{ to: TARGET, data: '0x1234' }] }]
    });
    expect(crossOriginSend.id).toBe(jobA.batchId);

    let confirmCount = 0;
    const hSameOriginDup = harness({
      origin: 'https://app.uniswap.org',
      relayStore: sharedStore,
      confirmAction: async () => {
        confirmCount += 1;
        return { approved: true };
      }
    });
    await hSameOriginDup.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hSameOriginDup.provider.request({
        method: 'wallet_sendCalls',
        params: [{ id: jobA.batchId, calls: [{ to: TARGET, data: '0x1234' }] }]
      })
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      hSameOriginDup.provider.request({
        method: 'wallet_sendCalls',
        params: [{ id: jobA.jobId, calls: [{ to: TARGET, data: '0x1234' }] }]
      })
    ).rejects.toMatchObject({ code: -32602 });
    expect(confirmCount).toBe(0);

    // dexieShieldRelayStore scopes getJob, getJobByBatchId, and deleteJob by case-insensitive origin.
    const rowsById = new Map<string, IShieldRelayJob>([[jobA.jobId.toLowerCase(), jobA]]);
    const getSpy = jest
      .spyOn(Repo.shieldRelayJobs, 'get')
      .mockImplementation((async (id: string) =>
        rowsById.get(id.toLowerCase())) as unknown as typeof Repo.shieldRelayJobs.get);
    const whereSpy = jest.spyOn(Repo.shieldRelayJobs, 'where').mockImplementation((() => ({
      equals: (val: string) => {
        const matched = [...rowsById.values()].filter(r => r.batchId?.toLowerCase() === val.toLowerCase());
        return {
          first: async () => matched[0],
          filter: (fn: (row: IShieldRelayJob) => boolean) => ({ first: async () => matched.find(fn) }),
          toArray: async () => matched
        };
      }
    })) as unknown as typeof Repo.shieldRelayJobs.where);
    const deleteSpy = jest.spyOn(Repo.shieldRelayJobs, 'delete').mockImplementation((async (id: string) => {
      rowsById.delete(id.toLowerCase());
    }) as unknown as typeof Repo.shieldRelayJobs.delete);
    try {
      await expect(dexieShieldRelayStore.getJob(jobA.jobId, 'https://evil.example')).resolves.toBeUndefined();
      await expect(dexieShieldRelayStore.getJob(jobA.jobId, 'HTTPS://APP.UNISWAP.ORG')).resolves.toEqual(jobA);
      await expect(
        dexieShieldRelayStore.getJobByBatchId(jobA.batchId!, 'https://evil.example')
      ).resolves.toBeUndefined();
      await expect(dexieShieldRelayStore.getJobByBatchId(jobA.batchId!, 'HTTPS://APP.UNISWAP.ORG')).resolves.toEqual(
        jobA
      );
      await dexieShieldRelayStore.deleteJob?.(jobA.jobId, 'https://evil.example');
      expect(rowsById.has(jobA.jobId.toLowerCase())).toBe(true);
      await dexieShieldRelayStore.deleteJob?.(jobA.jobId, 'HTTPS://APP.UNISWAP.ORG');
      expect(rowsById.has(jobA.jobId.toLowerCase())).toBe(false);
    } finally {
      getSpy.mockRestore();
      whereSpy.mockRestore();
      deleteSpy.mockRestore();
    }
  });

  it('polls past 120 checks over deadline + RELAY_RESUME_GRACE_SECONDS, caps frozen clocks, and expires 404 jobs in wallet_getCallsStatus', async () => {
    // 1. Advancing clock past 10m (120 polls) to deadline + RELAY_RESUME_GRACE_SECONDS expires 404 jobs and rolls back approvals.
    let simNow = NOW_MS;
    let pollCounter = 0;
    const erc20Approve = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 10_000_000n] });
    const hHorizon = harness({
      now: () => simNow,
      sleep: async ms => {
        simNow += ms;
      },
      fetchRelayJob: async () => {
        pollCounter += 1;
        throw new RelayApiError('not_found', 404, 'job not found');
      }
    });
    await hHorizon.provider.request({ method: 'eth_requestAccounts' });
    await hHorizon.provider.request({ method: 'eth_sendTransaction', params: [{ to: USDC, data: erc20Approve }] });
    const horizonJob = [...hHorizon.store.jobs.values()][0]!;
    const settled = await hHorizon.provider.waitForJobForTests(horizonJob.jobId);
    expect(pollCounter).toBeGreaterThan(120);
    expect(settled?.status).toBe('expired');
    expect(hHorizon.getBurner().activeApprovals).toEqual([]);

    // 2. Frozen clock still terminates within maxChecks (420) instead of looping forever.
    const hFrozen = harness({
      now: () => NOW_MS,
      fetchRelayJob: async q => ({ id: q.id, state: 'pending', txHash: `0x${'aa'.repeat(32)}` as Hex })
    });
    await hFrozen.provider.request({ method: 'eth_requestAccounts' });
    await hFrozen.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] });
    const frozenJob = [...hFrozen.store.jobs.values()][0]!;
    await hFrozen.provider.waitForJobForTests(frozenJob.jobId);
    expect(hFrozen.sleeps.length).toBe(420);

    // 2b. Stops after one post-grace poll once now() exceeds deadline + RELAY_RESUME_GRACE_SECONDS even if relay returns pending.
    let graceClockMs = NOW_MS;
    let gracePolls = 0;
    const hGracePending = harness({
      now: () => graceClockMs,
      sleep: async ms => {
        graceClockMs += Math.max(ms, (RELAY_DEADLINE_SECONDS + RELAY_RESUME_GRACE_SECONDS + 10) * 1000);
      },
      fetchRelayJob: async q => {
        gracePolls += 1;
        return { id: q.id, state: 'pending', txHash: `0x${'aa'.repeat(32)}` as Hex };
      }
    });
    await hGracePending.provider.request({ method: 'eth_requestAccounts' });
    await hGracePending.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] });
    const gracePendingJob = [...hGracePending.store.jobs.values()][0]!;
    await hGracePending.provider.waitForJobForTests(gracePendingJob.jobId);
    expect(gracePolls).toBe(1);

    // 3. wallet_getCallsStatus passes allowNotFoundExpiry so direct queries past grace expire 404 jobs cleanly.
    let statusClockMs = NOW_MS;
    const pastGraceBatchId = `0x${'44'.repeat(32)}` as Hex;
    const pastGraceJobId = `0x${'55'.repeat(32)}`.toLowerCase() as Hex;
    let localBurner = makeBurner({
      dirtyApprovals: true,
      activeApprovals: [
        {
          chainId: 8453,
          tokenAddress: USDC,
          spender: SPENDER,
          amount: '1000',
          isUnlimited: false,
          standard: 'erc20',
          updatedAt: NOW_MS
        }
      ]
    });
    const hStatusExpiry = harness({
      now: () => statusClockMs,
      getBurner: async () => localBurner,
      getOrCreateBurner: async () => localBurner,
      updateBurner: async (_pk, _orig, patch) => {
        localBurner = { ...localBurner, ...patch };
        return localBurner;
      },
      fetchRelayJob: async () => {
        throw new RelayApiError('not_found', 404, 'missing');
      }
    });
    hStatusExpiry.provider.hydrateConnectedBurner(localBurner);
    await hStatusExpiry.store.putJob({
      jobId: pastGraceJobId,
      batchId: pastGraceBatchId,
      chainId: 8453,
      burnerAddress: BURNER_ADDR,
      origin: 'https://app.uniswap.org',
      sentHashes: [],
      deadline: Math.floor(NOW_MS / 1000) + RELAY_DEADLINE_SECONDS,
      status: 'pending',
      updatedAt: NOW_MS
    });
    statusClockMs = NOW_MS + (RELAY_DEADLINE_SECONDS + RELAY_RESUME_GRACE_SECONDS + 5) * 1000;
    const statusRes = await hStatusExpiry.provider.request<{ status: number }>({
      method: 'wallet_getCallsStatus',
      params: [pastGraceBatchId]
    });
    expect(statusRes.status).toBe(500);
    expect((await hStatusExpiry.store.getJob(pastGraceJobId))?.status).toBe('expired');
  });

  it('persists pending job before submitRelay, deletes on RelayRefusedError/RelayApiError, reconciles RelayUnavailableError, and preserves tracking on ambiguous 4900', async () => {
    const erc20Approve = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 10_000_000n] });

    // A. Pre-POST job exists inside submitRelay and is deleted when RelayRefusedError / RelayApiError rejects.
    let jobSeenInSubmit: IShieldRelayJob | undefined;
    let hRefusedStore!: ReturnType<typeof memoryStore>;
    const hRefused = harness({
      submitRelay: async sub => {
        const expectedId = batchDigest(
          CHAIN_CFG.calibur,
          {
            chainId: sub.chainId,
            evmAddress: sub.evmAddress,
            executor: EXECUTOR,
            batchNonce: sub.batchNonce,
            salt: sub.salt,
            deadline: sub.deadline
          },
          sub.calls
        ).toLowerCase() as Hex;
        jobSeenInSubmit = await hRefusedStore.getJob(expectedId, 'https://app.uniswap.org');
        throw new RelayRefusedError('target-not-allowed');
      }
    });
    hRefusedStore = hRefused.store;
    await hRefused.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hRefused.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toMatchObject({ code: 4900 });
    expect(jobSeenInSubmit?.status).toBe('pending');
    expect(hRefused.store.jobs.size).toBe(0);

    let jobSeenInApiErr: IShieldRelayJob | undefined;
    let hApiErrStore!: ReturnType<typeof memoryStore>;
    const hApiErr = harness({
      submitRelay: async sub => {
        const expectedId = batchDigest(
          CHAIN_CFG.calibur,
          {
            chainId: sub.chainId,
            evmAddress: sub.evmAddress,
            executor: EXECUTOR,
            batchNonce: sub.batchNonce,
            salt: sub.salt,
            deadline: sub.deadline
          },
          sub.calls
        ).toLowerCase() as Hex;
        jobSeenInApiErr = await hApiErrStore.getJob(expectedId, 'https://app.uniswap.org');
        throw new RelayApiError('simulation_failed', 400, 'simulation failed');
      }
    });
    hApiErrStore = hApiErr.store;
    await hApiErr.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hApiErr.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toMatchObject({ code: 4900 });
    expect(jobSeenInApiErr?.status).toBe('pending');
    expect(hApiErr.store.jobs.size).toBe(0);

    // B. RelayUnavailableError reconciled by doFetchJob recovers seamlessly.
    const txHashRecovered = `0x${'cc'.repeat(32)}` as Hex;
    const hReconciled = harness({
      submitRelay: async () => {
        throw new RelayUnavailableError('timeout', 'upstream timeout');
      },
      fetchRelayJob: async q => ({
        id: q.id,
        state: 'pending',
        txHash: txHashRecovered
      })
    });
    await hReconciled.provider.request({ method: 'eth_requestAccounts' });
    const recoveredHash = await hReconciled.provider.request<Hex>({
      method: 'eth_sendTransaction',
      params: [{ to: TARGET, data: '0x1234' }]
    });
    expect(recoveredHash).toBe(txHashRecovered);
    expect(hReconciled.store.jobs.size).toBe(1);

    // C. Ambiguous RelayUnavailableError when fetchRelayJob also fails throws 4900 while keeping pending job, approvals, and poller rollback.
    let ambiguousPolls = 0;
    let wakePoller!: () => void;
    const hAmbiguous = harness({
      sleep: () =>
        new Promise<void>(resolve => {
          wakePoller = resolve;
        }),
      submitRelay: async () => {
        throw new RelayUnavailableError('network', 'gateway 502');
      },
      fetchRelayJob: async q => {
        ambiguousPolls += 1;
        if (ambiguousPolls === 1) {
          throw new RelayUnavailableError('network', 'status check failed');
        }
        return { id: q.id, state: 'reverted', txHash: `0x${'dd'.repeat(32)}` as Hex };
      }
    });
    await hAmbiguous.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hAmbiguous.provider.request({ method: 'eth_sendTransaction', params: [{ to: USDC, data: erc20Approve }] })
    ).rejects.toMatchObject({ code: 4900 });
    expect(hAmbiguous.store.jobs.size).toBe(1);
    expect(hAmbiguous.getBurner().dirtyApprovals).toBe(true);
    const ambiguousJob = [...hAmbiguous.store.jobs.values()][0]!;
    expect(ambiguousJob.status).toBe('pending');
    wakePoller();
    await hAmbiguous.provider.waitForJobForTests(ambiguousJob.jobId);
    expect((await hAmbiguous.store.getJob(ambiguousJob.jobId))?.status).toBe('reverted');
    expect(hAmbiguous.getBurner().activeApprovals).toEqual([]);
  });

  it('rejects eth_getBalance errors and non-hex responses with 4900 instead of assuming 0n balance', async () => {
    const jitSpy = jest.fn(async () => []);
    const confirmSpy = jest.fn(async () => ({ approved: true }));
    const hRpcErr = harness({
      quoteJitUsdcToWeth: jitSpy,
      confirmAction: confirmSpy,
      readRpc: async (_chainId, method) => {
        if (method === 'eth_getBalance') throw new Error('RPC timeout');
        return '0x100';
      }
    });
    await hRpcErr.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hRpcErr.provider.request({
        method: 'eth_sendTransaction',
        params: [{ to: TARGET, value: '0x1', data: '0x' }]
      })
    ).rejects.toMatchObject({ code: 4900 });
    expect(jitSpy).not.toHaveBeenCalled();
    expect(confirmSpy).not.toHaveBeenCalled();

    const hBadHex = harness({
      quoteJitUsdcToWeth: jitSpy,
      readRpc: async (_chainId, method) => {
        if (method === 'eth_getBalance') return 'not-a-hex-quantity';
        return '0x100';
      }
    });
    await hBadHex.provider.request({ method: 'eth_requestAccounts' });
    await expect(hBadHex.provider.submitInternalBatch([{ to: TARGET, value: 1n, data: '0x' }])).rejects.toMatchObject({
      code: 4900
    });

    const hNumBal = harness({
      quoteJitUsdcToWeth: jitSpy,
      readRpc: async (_chainId, method) => {
        if (method === 'eth_getBalance') return 12345;
        return '0x100';
      }
    });
    await hNumBal.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hNumBal.provider.request({
        method: 'eth_sendTransaction',
        params: [{ to: TARGET, value: '0x1', data: '0x' }]
      })
    ).rejects.toMatchObject({ code: 4900 });
    expect(jitSpy).not.toHaveBeenCalled();

    const hFunded = harness({
      quoteJitUsdcToWeth: jitSpy,
      readRpc: async (_chainId, method) => {
        if (method === 'eth_getBalance') return '0x10';
        return '0x100';
      }
    });
    await hFunded.provider.request({ method: 'eth_requestAccounts' });
    await hFunded.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: TARGET, value: '0x5', data: '0x' }]
    });
    expect(jitSpy).not.toHaveBeenCalled();
    expect(hFunded.submittedBatches).toHaveLength(1);
  });

  it('invalidates preReviewed on fee token removal and re-confirms once on sponsor->deduct flip or fee increase', async () => {
    // 1. Removed fee token forces prepareAccountAndFee even when sequence, mode, and validUntil match.
    let acctTokens: Address[] = [USDC, WETH];
    const quotedTokens: Address[] = [];
    const hTokenRemoved = harness({
      getFeeTokenPriceMicroUsd: async () => 2_000_000_000n,
      readRpc: async (_chainId, method) => {
        if (method === 'eth_call') {
          return encodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', result: 18 });
        }
        return '0x100';
      },
      fetchRelayAccount: async q => ({
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: 'deduct',
        executor: EXECUTOR,
        feeRecipient: FEE_RECIPIENT,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: 2n,
        feeTokens: acctTokens,
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      }),
      fetchRelayQuote: async q => {
        quotedTokens.push(q.feeToken);
        const tokenAddr = q.feeToken.toLowerCase();
        const feeUnits = tokenAddr === USDC.toLowerCase() ? 150_000n : 75_000_000_000_000n;
        return {
          chainId: q.chainId,
          token: q.feeToken,
          recipient: FEE_RECIPIENT,
          fee: feeUnits,
          gas: 180_000n,
          sequence: 2n,
          validUntil: Math.floor(NOW_MS / 1000) + 120,
          l1Fee: 0n,
          signature: `0x${'ab'.repeat(65)}`
        };
      },
      confirmAction: async () => {
        acctTokens = [WETH];
        return { approved: true };
      }
    });
    await hTokenRemoved.provider.request({ method: 'eth_requestAccounts' });
    await hTokenRemoved.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] });
    expect(quotedTokens).toEqual([USDC, WETH]);
    expect(hTokenRemoved.submittedBatches[0]!.calls.at(-1)!.to.toLowerCase()).toBe(WETH.toLowerCase());

    // 2. sponsor -> deduct flip across confirmAction re-prompts once and rejects with 4001 if declined.
    let flipMode: 'sponsor' | 'deduct' = 'sponsor';
    let flipConfirms = 0;
    const hFlipDecline = harness({
      fetchRelayAccount: async q => ({
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: flipMode,
        executor: EXECUTOR,
        feeRecipient: flipMode === 'deduct' ? FEE_RECIPIENT : null,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: 2n,
        feeTokens: flipMode === 'deduct' ? [USDC] : [],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      }),
      confirmAction: async () => {
        flipConfirms += 1;
        if (flipConfirms === 1) {
          flipMode = 'deduct';
          return { approved: true };
        }
        return { approved: false };
      }
    });
    await hFlipDecline.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hFlipDecline.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toMatchObject({ code: 4001 });
    expect(flipConfirms).toBe(2);
    expect(hFlipDecline.submittedBatches).toHaveLength(0);

    // 3. sponsor -> deduct flip approved on re-confirm submits cleanly with deduct fee call.
    let approveMode: 'sponsor' | 'deduct' = 'sponsor';
    let approveFlipConfirms = 0;
    const seenQuotes: (bigint | undefined)[] = [];
    const hFlipApprove = harness({
      fetchRelayAccount: async q => ({
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: approveMode,
        executor: EXECUTOR,
        feeRecipient: approveMode === 'deduct' ? FEE_RECIPIENT : null,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: 2n,
        feeTokens: approveMode === 'deduct' ? [USDC] : [],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      }),
      confirmAction: async ctx => {
        approveFlipConfirms += 1;
        seenQuotes.push(ctx.feeQuoteMicroUsd);
        if (approveFlipConfirms === 1) {
          approveMode = 'deduct';
        }
        return { approved: true };
      }
    });
    await hFlipApprove.provider.request({ method: 'eth_requestAccounts' });
    await hFlipApprove.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] });
    expect(approveFlipConfirms).toBe(2);
    expect(seenQuotes).toEqual([0n, 150_000n]);
    expect(hFlipApprove.submittedBatches).toHaveLength(1);

    // 4. Fee increase during confirm 1 triggers re-confirm; another increase during re-confirm refresh rejects with 4900.
    let spikeNow = NOW_MS;
    let feeStep = 0;
    let spikeConfirms = 0;
    const hDoubleSpike = harness({
      now: () => spikeNow,
      fetchRelayQuote: async q => {
        feeStep += 1;
        const fee = feeStep === 1 ? 150_000n : feeStep === 2 ? 250_000n : 350_000n;
        return {
          chainId: q.chainId,
          token: USDC,
          recipient: FEE_RECIPIENT,
          fee,
          gas: 180_000n,
          sequence: 2n,
          validUntil: Math.floor(spikeNow / 1000) + 120,
          l1Fee: 0n,
          signature: `0x${'ab'.repeat(65)}`
        };
      },
      confirmAction: async () => {
        spikeConfirms += 1;
        spikeNow += (120 - RELAY_FEE_RENEW_MARGIN_SECONDS + 5) * 1000;
        return { approved: true };
      }
    });
    await hDoubleSpike.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hDoubleSpike.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toMatchObject({ code: 4900 });
    expect(spikeConfirms).toBe(2);
    expect(hDoubleSpike.submittedBatches).toHaveLength(0);

    // 5. clampedCalls returned by re-confirmation triggers fresh quote and updates approval tracking cleanly.
    const unlimitedApprove = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [SPENDER, (1n << 256n) - 1n]
    });
    let clampNow = NOW_MS;
    let clampConfirmTick = 0;
    const hClampReconfirmTimed = harness({
      now: () => clampNow,
      fetchRelayQuote: async q => {
        clampConfirmTick += 1;
        const fee = clampConfirmTick === 1 ? 150_000n : clampConfirmTick === 2 ? 250_000n : 240_000n;
        return {
          chainId: q.chainId,
          token: USDC,
          recipient: FEE_RECIPIENT,
          fee,
          gas: 180_000n,
          sequence: 2n,
          validUntil: Math.floor(clampNow / 1000) + 120,
          l1Fee: 0n,
          signature: `0x${'ab'.repeat(65)}`
        };
      },
      confirmAction: async ctx => {
        if (ctx.feeQuoteMicroUsd === 150_000n) {
          clampNow += (120 - RELAY_FEE_RENEW_MARGIN_SECONDS + 5) * 1000;
          return { approved: true };
        }
        return {
          approved: true,
          clampedCalls: clampCallApproval(ctx.calls ?? [], 0, 5_000_000n)
        };
      }
    });
    await hClampReconfirmTimed.provider.request({ method: 'eth_requestAccounts' });
    await hClampReconfirmTimed.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: unlimitedApprove }]
    });
    expect(clampConfirmTick).toBe(3);
    expect(hClampReconfirmTimed.getBurner().activeApprovals[0]?.amount).toBe('5000000');
  });

  it('preserves active Permit2 approvals on off-chain 0n permits and rejects negative Permit2 amounts with -32602', async () => {
    let permitBurner = makeBurner({
      dirtyApprovals: true,
      activeApprovals: [
        {
          chainId: 8453,
          tokenAddress: USDC,
          spender: SPENDER,
          amount: '5000000',
          isUnlimited: false,
          standard: 'permit2',
          updatedAt: NOW_MS
        }
      ]
    });
    const updateBurnerZeroSpy = jest.fn(
      async (_pk: string, _orig: string, patch: Parameters<ShieldProviderDeps['updateBurner']>[2]) => {
        permitBurner = { ...permitBurner, ...patch };
        return permitBurner;
      }
    );
    const hZero = harness({
      getBurner: async () => permitBurner,
      getOrCreateBurner: async () => permitBurner,
      updateBurner: updateBurnerZeroSpy
    });
    await hZero.provider.request({ method: 'eth_requestAccounts' });
    await hZero.provider.request({
      method: 'eth_signTypedData_v4',
      params: [
        BURNER_ADDR,
        JSON.stringify({
          domain: { name: 'Permit2', chainId: 8453, verifyingContract: SHIELD_CANONICAL_PERMIT2 },
          primaryType: 'PermitSingle',
          types: { PermitSingle: [{ name: 'details', type: 'PermitDetails' }] },
          message: {
            spender: SPENDER,
            details: { token: USDC, amount: '0', expiration: '1900000000', nonce: '1' }
          }
        })
      ]
    });
    expect(permitBurner.dirtyApprovals).toBe(true);
    expect(permitBurner.activeApprovals).toHaveLength(1);
    expect(permitBurner.activeApprovals[0]?.amount).toBe('5000000');
    expect(updateBurnerZeroSpy).not.toHaveBeenCalled();

    const confirmNegSpy = jest.fn(async () => ({ approved: true }));
    const hNeg = harness({ confirmAction: confirmNegSpy });
    await hNeg.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hNeg.provider.request({
        method: 'eth_signTypedData_v4',
        params: [
          BURNER_ADDR,
          JSON.stringify({
            domain: { name: 'Permit2', chainId: 8453, verifyingContract: SHIELD_CANONICAL_PERMIT2 },
            primaryType: 'PermitSingle',
            types: { PermitSingle: [{ name: 'details', type: 'PermitDetails' }] },
            message: {
              spender: SPENDER,
              details: { token: USDC, amount: '-1', expiration: '1900000000', nonce: '1' }
            }
          })
        ]
      })
    ).rejects.toMatchObject({ code: -32602 });
    expect(confirmNegSpy).not.toHaveBeenCalled();
  });

  it('supports tx.input calldata, rejects conflicting data/input (-32602), mismatched from (4100), and malformed personal_sign signers (4100)', async () => {
    const confirmSpy = jest.fn(async () => ({ approved: true }));
    const h = harness({ confirmAction: confirmSpy });
    await h.provider.request({ method: 'eth_requestAccounts' });

    // Accepts input calldata cleanly, and case-insensitively matching data + input.
    await h.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, input: '0x1234' }] });
    expect(h.submittedBatches[0]?.calls[0]?.data).toBe('0x1234');
    await h.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: TARGET, data: '0xABCD', input: '0xabcd' }]
    });
    expect(h.submittedBatches[1]?.calls[0]?.data).toBe('0xabcd');

    // Conflicting data and input -> -32602.
    confirmSpy.mockClear();
    await expect(
      h.provider.request({
        method: 'eth_sendTransaction',
        params: [{ to: TARGET, data: '0x1234', input: '0x5678' }]
      })
    ).rejects.toMatchObject({ code: -32602 });

    // Mismatched or invalid from -> 4100 across eth_sendTransaction and wallet_sendCalls.
    await expect(
      h.provider.request({ method: 'eth_sendTransaction', params: [{ from: SPENDER, to: TARGET, data: '0x1234' }] })
    ).rejects.toMatchObject({ code: 4100 });
    await expect(
      h.provider.request({
        method: 'eth_sendTransaction',
        params: [{ from: 'not-an-addr', to: TARGET, data: '0x1234' }]
      })
    ).rejects.toMatchObject({ code: 4100 });
    await expect(
      h.provider.request({
        method: 'wallet_sendCalls',
        params: [{ from: SPENDER, calls: [{ to: TARGET, data: '0x1234' }] }]
      })
    ).rejects.toMatchObject({ code: 4100 });
    await expect(
      h.provider.request({
        method: 'wallet_sendCalls',
        params: [{ calls: [{ from: SPENDER, to: TARGET, data: '0x1234' }] }]
      })
    ).rejects.toMatchObject({ code: 4100 });

    // Malformed or mismatched personal_sign params[1] -> 4100; omitted params[1] works.
    await expect(
      h.provider.request({ method: 'personal_sign', params: ['hello', 'not-an-address'] })
    ).rejects.toMatchObject({ code: 4100 });
    await expect(h.provider.request({ method: 'personal_sign', params: ['hello', SPENDER] })).rejects.toMatchObject({
      code: 4100
    });
    expect(confirmSpy).not.toHaveBeenCalled();

    const sigOmittedSigner = await h.provider.request<Hex>({ method: 'personal_sign', params: ['hello'] });
    expect(sigOmittedSigner).toMatch(/^0x/);
  });

  it('validates personal_sign, typedData, and batch sign rules before confirmAction and maps ShieldSignRuleError to -32602', async () => {
    const preConfirmSpy = jest.fn(async () => ({ approved: true }));
    const h = harness({ confirmAction: preConfirmSpy });
    await h.provider.request({ method: 'eth_requestAccounts' });

    // Forbidden 0x05 EIP-7702 personal_sign and mismatched SIWE fail before confirmAction with -32602.
    await expect(
      h.provider.request({ method: 'personal_sign', params: ['0x05abcdef', BURNER_ADDR] })
    ).rejects.toMatchObject({ code: -32602 });
    const badSiwe = [
      'evil.example wants you to sign in with your Ethereum account:',
      BURNER_ADDR,
      '',
      'URI: https://evil.example',
      'Version: 1',
      'Chain ID: 8453',
      'Nonce: abcdef12',
      'Issued At: 2026-01-01T00:00:00.000Z'
    ].join('\n');
    await expect(h.provider.request({ method: 'personal_sign', params: [badSiwe, BURNER_ADDR] })).rejects.toMatchObject(
      {
        code: -32602
      }
    );

    // Calibur SignedBatchedCall and chainId mismatch fail before confirmAction with -32602.
    await expect(
      h.provider.request({
        method: 'eth_signTypedData_v4',
        params: [
          BURNER_ADDR,
          JSON.stringify({
            domain: { name: 'Calibur', version: '1.0.0', chainId: 8453 },
            types: { SignedBatchedCall: [{ name: 'nonce', type: 'uint256' }] },
            primaryType: 'SignedBatchedCall',
            message: { nonce: '0' }
          })
        ]
      })
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      h.provider.request({
        method: 'eth_signTypedData_v4',
        params: [
          BURNER_ADDR,
          JSON.stringify({
            domain: { name: 'App', version: '1', chainId: 1 },
            types: { Mail: [{ name: 'contents', type: 'string' }] },
            primaryType: 'Mail',
            message: { contents: 'wrong chain' }
          })
        ]
      })
    ).rejects.toMatchObject({ code: -32602 });

    // Forbidden self-call in batch fails before confirmAction with -32602.
    await expect(
      h.provider.request({
        method: 'eth_sendTransaction',
        params: [{ to: BURNER_ADDR, data: '0x1234' }]
      })
    ).rejects.toMatchObject({ code: -32602 });
    expect(preConfirmSpy).not.toHaveBeenCalled();

    // ShieldSignRuleError thrown from deps.signPersonalMessage / signTypedData / signEvmOp maps to -32602.
    const hErrMap = harness({
      signPersonalMessage: async () => {
        throw new ShieldSignRuleError('personal-message', 'vault denied');
      },
      signTypedData: async () => {
        throw new ShieldSignRuleError('typed-data', 'vault denied typed');
      },
      signEvmOp: async () => {
        throw new ShieldSignRuleError('batch', 'vault denied batch');
      }
    });
    await hErrMap.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hErrMap.provider.request({ method: 'personal_sign', params: ['hello', BURNER_ADDR] })
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      hErrMap.provider.request({
        method: 'eth_signTypedData_v4',
        params: [
          BURNER_ADDR,
          JSON.stringify({
            domain: { name: 'App', version: '1', chainId: 8453 },
            types: { Mail: [{ name: 'contents', type: 'string' }] },
            primaryType: 'Mail',
            message: { contents: 'hi' }
          })
        ]
      })
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      hErrMap.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toMatchObject({ code: -32602 });

    const hAuthErrMap = harness({
      fetchRelayAccount: async q => ({
        chainId: q.chainId,
        address: BURNER_ADDR,
        mode: 'deduct',
        executor: EXECUTOR,
        feeRecipient: FEE_RECIPIENT,
        needsAuthorization: true,
        authorizationNonce: 0,
        salt: SALT,
        sequence: 2n,
        feeTokens: [USDC],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      }),
      signEvmOp: async () => {
        throw new ShieldSignRuleError('authorization', 'auth denied');
      }
    });
    await hAuthErrMap.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hAuthErrMap.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toMatchObject({ code: -32602 });
  });
});
