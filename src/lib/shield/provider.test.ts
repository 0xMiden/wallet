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
import { PublicError } from 'lib/miden/back/public-error';
import type { IShieldBurner, IShieldRelayJob } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { ShieldSignRuleError } from 'lib/miden/shield-key/sign-rules';
import type { RelayChainConfig } from 'lib/remote-config/schema';

import {
  ERC721_APPROVAL_ALL_ABI,
  PERMIT2_APPROVE_ABI,
  SHIELD_CANONICAL_PERMIT2,
  SHIELD_CHAIN_METADATA,
  shieldChainById
} from './constants';
import {
  ShieldProviderRpcError,
  buildJitEthUnwrapCalls,
  clampCallApproval,
  createShieldEip1193Provider,
  dexieShieldRelayStore,
  extractApprovalIntents,
  extractPermit2TypedDataApprovals,
  normalizeTxParamsToBatchCall,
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

function harness(overrides: Partial<ShieldProviderDeps> = {}, initialBurner: Partial<IShieldBurner> = {}) {
  let burner = makeBurner(initialBurner);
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
    getRelayChainConfig: chainId => {
      const meta = shieldChainById(chainId);
      if (!meta) return null;
      return {
        ...CHAIN_CFG,
        key: meta.oneClickChain,
        chainId: meta.chainId
      };
    },
    getBurner: async () => burner,
    getOrCreateBurner: async (_pk, _origin, chainId, mode) => {
      burner = { ...burner, chainId, ...(mode ? { mode } : {}) };
      return burner;
    },
    updateBurner: async (_pk, _origin, patch) => {
      if (burner.retiredAt !== undefined) {
        throw new Error('Shield burner is retired');
      }
      if (patch.expectedEpoch !== undefined && burner.epoch !== patch.expectedEpoch) {
        throw new Error('Shield burner epoch mismatch');
      }
      if (patch.expectedAddress !== undefined && burner.address.toLowerCase() !== patch.expectedAddress.toLowerCase()) {
        throw new Error('Shield burner address mismatch');
      }
      const { expectedEpoch: _expectedEpoch, expectedAddress: _expectedAddress, ...rest } = patch;
      burner = { ...burner, ...rest };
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
      const chainUsdc = SHIELD_CHAIN_METADATA[q.chainId]?.usdc ?? USDC;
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
        feeTokens: [chainUsdc],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      };
    },
    fetchRelayQuote: async q => {
      expect(q.nonceKey).toBe(STANDARD_NONCE_KEY);
      const chainUsdc = SHIELD_CHAIN_METADATA[q.chainId]?.usdc ?? USDC;
      return {
        chainId: q.chainId,
        token: chainUsdc,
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
    deps,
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

  it('serializes concurrent eth_sendTransaction and submitInternalBatch calls via opQueue', async () => {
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
  });

  it('aborts tx on mid-confirm wallet_switchEthereumChain without calling signEvmOp', async () => {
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
  });

  it('aborts tx, personal_sign, and eth_signTypedData_v4 with 4100 on mid-confirm wallet_revokePermissions', async () => {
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
  });

  it('aborts tx with 4100 when burner rotates (epoch bump) during confirmAction', async () => {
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
  });

  it('refreshes expiring quote cleanly when delayed confirm passes RELAY_FEE_RENEW_MARGIN_SECONDS', async () => {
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
  });

  it('invalidates preReviewed and refreshes quote when account sequence changes across confirmAction', async () => {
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
  });

  it('serializes concurrent wallet_sendCalls and submitInternalBatch calls via opQueue', async () => {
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

  function makeCalls16() {
    return Array.from({ length: 16 }, (_, idx) => ({
      to: TARGET,
      value: '0x0',
      data: `0xdead${idx.toString(16).padStart(4, '0')}`
    }));
  }

  it('gates 16-call batches by account.mode rather than chain.feeRecipient', async () => {
    const chainNoFeeRecipient: RelayChainConfig = {
      ...CHAIN_CFG,
      feeRecipient: undefined
    };
    const calls16 = makeCalls16();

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
  });

  it('rejects missing feeTokens before confirmAction and opens Fund-First UI on simulation_failed', async () => {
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
  });

  it('propagates non-simulation RelayApiError codes before confirmAction', async () => {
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
  });

  it('rejects post-clamp call overflow (> 15 in deduct) and empty clampedCalls with -32602', async () => {
    const calls16 = makeCalls16();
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
  });

  it('uses chain.executor fallback for deductFeeRecipient and rejects mismatched account.feeRecipient', async () => {
    const chainNoFeeRecipient: RelayChainConfig = {
      ...CHAIN_CFG,
      feeRecipient: undefined
    };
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

  function makeUsdcErc20Approval(amount = '10000000') {
    return {
      chainId: 8453,
      tokenAddress: USDC.toLowerCase() as Address,
      spender: SPENDER.toLowerCase() as Address,
      amount,
      isUnlimited: false,
      standard: 'erc20' as const,
      updatedAt: NOW_MS
    };
  }

  it('rolls back reverted ERC-20 revoke and tracks ERC-20 vs Permit2 separately', async () => {
    const erc20Revoke = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 0n] });
    const permit2Approve = encodeFunctionData({
      abi: PERMIT2_APPROVE_ABI,
      functionName: 'approve',
      args: [USDC, SPENDER, 5_000_000n, 1_900_000_000]
    });

    let jobPollState: 'pending' | 'reverted' | 'succeeded' = 'pending';
    let seeded = makeBurner({ dirtyApprovals: true, activeApprovals: [makeUsdcErc20Approval('10000000')] });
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
  });

  it('restores prior allowance amount when an allowance update reverts', async () => {
    let updateBurnerState = makeBurner({ dirtyApprovals: true, activeApprovals: [makeUsdcErc20Approval('10000000')] });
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
  });

  it('overrides pre-clamp approval diffs when clampedCalls drops approve while retaining indirect simulation approvals', async () => {
    const erc20Approve10 = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 10_000_000n] });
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
  });

  it('does not keep approvals dirty when submitRelay returns reverted immediately', async () => {
    const erc20Approve10 = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 10_000_000n] });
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
  });

  it('fires onJobUpdated and rolls back on wallet_getCallsStatus when txHash is missing', async () => {
    const onUpdated = jest.fn();
    const onSettled = jest.fn();
    const hydrated = harness({
      onJobUpdated: onUpdated,
      onJobSettled: onSettled,
      fetchRelayJob: async q => ({ id: q.id, state: 'reverted', txHash: undefined as unknown as Hex })
    });
    const pendingBurner = makeBurner({ dirtyApprovals: true, activeApprovals: [makeUsdcErc20Approval('10000000')] });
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
  });

  it('checks Set membership across sentHashes and fires onJobUpdated and onJobSettled on succeeded', async () => {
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
  });

  it('does not resurrect connectedBurner when background poller reverts after wallet_revokePermissions', async () => {
    const erc20Approve10 = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 10_000_000n] });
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
  });

  it('does not resurrect connectedBurner when wallet_revokePermissions runs during async eth_signTypedData_v4', async () => {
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

  function encodeUsdcApprove(amount: bigint) {
    return encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, amount] });
  }

  function makeSameKeyApprovalHarness(initialApprovals: IShieldBurner['activeApprovals'] = []) {
    const sameKeyStates = new Map<string, 'pending' | 'succeeded' | 'reverted'>();
    let seqSame = 2n;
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
    return { ...h, sameKeyStates, getState: () => b };
  }

  it('preserves later succeeded approval and stays disconnected when earlier job reverts after revoke', async () => {
    const approveUsdc10 = encodeUsdcApprove(10_000_000n);
    const approveWeth5k = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 5_000n] });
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
  });

  it('never overwrites externally rotated burner using stale rollback hint after revoke', async () => {
    const approveUsdc10 = encodeUsdcApprove(10_000_000n);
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
  });

  it('preserves later 20M approval instead of deleting when earlier added 10M job reverts', async () => {
    const hAddedOverwrite = makeSameKeyApprovalHarness([]);
    await hAddedOverwrite.provider.request({ method: 'eth_requestAccounts' });
    await hAddedOverwrite.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: encodeUsdcApprove(10_000_000n) }]
    });
    await hAddedOverwrite.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: encodeUsdcApprove(20_000_000n) }]
    });
    const [addedJ1, addedJ2] = [...hAddedOverwrite.store.jobs.keys()] as [Hex, Hex];
    hAddedOverwrite.sameKeyStates.set(addedJ2, 'succeeded');
    await hAddedOverwrite.provider.waitForJobForTests(addedJ2);
    hAddedOverwrite.sameKeyStates.set(addedJ1, 'reverted');
    await hAddedOverwrite.provider.waitForJobForTests(addedJ1);
    expect(hAddedOverwrite.getState().dirtyApprovals).toBe(true);
    expect(hAddedOverwrite.getState().activeApprovals).toEqual([
      expect.objectContaining({ tokenAddress: USDC.toLowerCase(), amount: '20000000' })
    ]);
  });

  it('preserves later 30M approval instead of restoring prior 10M when earlier 20M job reverts', async () => {
    const hPriorOverwrite = makeSameKeyApprovalHarness([makeUsdcErc20Approval('10000000')]);
    await hPriorOverwrite.provider.request({ method: 'eth_requestAccounts' });
    await hPriorOverwrite.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: encodeUsdcApprove(20_000_000n) }]
    });
    await hPriorOverwrite.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: encodeUsdcApprove(30_000_000n) }]
    });
    const [priorJ1, priorJ2] = [...hPriorOverwrite.store.jobs.keys()] as [Hex, Hex];
    hPriorOverwrite.sameKeyStates.set(priorJ2, 'succeeded');
    await hPriorOverwrite.provider.waitForJobForTests(priorJ2);
    hPriorOverwrite.sameKeyStates.set(priorJ1, 'reverted');
    await hPriorOverwrite.provider.waitForJobForTests(priorJ1);
    expect(hPriorOverwrite.getState().dirtyApprovals).toBe(true);
    expect(hPriorOverwrite.getState().activeApprovals).toEqual([
      expect.objectContaining({ tokenAddress: USDC.toLowerCase(), amount: '30000000' })
    ]);
  });

  it('preserves identical-amount 10M approval at same NOW_MS when earlier job reverts while J2 succeeded', async () => {
    const approveUsdc10 = encodeUsdcApprove(10_000_000n);
    const hSameAmt = makeSameKeyApprovalHarness([]);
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
    hSameAmt.sameKeyStates.set(sameAmtJ2, 'succeeded');
    await hSameAmt.provider.waitForJobForTests(sameAmtJ2);
    hSameAmt.sameKeyStates.set(sameAmtJ1, 'reverted');
    await hSameAmt.provider.waitForJobForTests(sameAmtJ1);
    expect(hSameAmt.getState().dirtyApprovals).toBe(true);
    expect(hSameAmt.getState().activeApprovals).toEqual([
      expect.objectContaining({ tokenAddress: USDC.toLowerCase(), amount: '10000000' })
    ]);
  });

  it('preserves later 20M re-approval when earlier revoke(0) job reverts', async () => {
    const hRevokeThenReapprove = makeSameKeyApprovalHarness([makeUsdcErc20Approval('10000000')]);
    await hRevokeThenReapprove.provider.request({ method: 'eth_requestAccounts' });
    await hRevokeThenReapprove.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: encodeUsdcApprove(0n) }]
    });
    await hRevokeThenReapprove.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: encodeUsdcApprove(20_000_000n) }]
    });
    const [revJ1, revJ2] = [...hRevokeThenReapprove.store.jobs.keys()] as [Hex, Hex];
    hRevokeThenReapprove.sameKeyStates.set(revJ2, 'succeeded');
    await hRevokeThenReapprove.provider.waitForJobForTests(revJ2);
    hRevokeThenReapprove.sameKeyStates.set(revJ1, 'reverted');
    await hRevokeThenReapprove.provider.waitForJobForTests(revJ1);
    expect(hRevokeThenReapprove.getState().activeApprovals).toEqual([
      expect.objectContaining({ tokenAddress: USDC.toLowerCase(), amount: '20000000' })
    ]);
  });

  it('restores empty approvals cleanly when concurrent 10M and 20M jobs both revert out of order', async () => {
    const hBothRevert = makeSameKeyApprovalHarness([]);
    await hBothRevert.provider.request({ method: 'eth_requestAccounts' });
    await hBothRevert.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: encodeUsdcApprove(10_000_000n) }]
    });
    await hBothRevert.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: USDC, data: encodeUsdcApprove(20_000_000n) }]
    });
    const [bothJ1, bothJ2] = [...hBothRevert.store.jobs.keys()] as [Hex, Hex];
    hBothRevert.sameKeyStates.set(bothJ1, 'reverted');
    await hBothRevert.provider.waitForJobForTests(bothJ1);
    expect(hBothRevert.getState().activeApprovals).toEqual([
      expect.objectContaining({ tokenAddress: USDC.toLowerCase(), amount: '20000000' })
    ]);
    hBothRevert.sameKeyStates.set(bothJ2, 'reverted');
    await hBothRevert.provider.waitForJobForTests(bothJ2);
    expect(hBothRevert.getState().dirtyApprovals).toBe(false);
    expect(hBothRevert.getState().activeApprovals).toEqual([]);
  });

  it('does not resurrect reverted J1 approval on wallet_revokePermissions during concurrent eth_signTypedData_v4', async () => {
    const approveUsdc10 = encodeUsdcApprove(10_000_000n);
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
  });

  it('never calls updateBurner during rollback when getBurner reports burner retired after revoke', async () => {
    const approveUsdc10 = encodeUsdcApprove(10_000_000n);
    let storedRetiredBurner = makeBurner({ epoch: 0 });
    const updateAfterRetireSpy = jest.fn(async (_pk: string, _orig: string, patch: Partial<IShieldBurner>) => {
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

  function makeDelayedRelayStore(): ShieldRelayStore & { jobs: Map<string, IShieldRelayJob> } {
    const rawStore = memoryStore();
    return {
      jobs: rawStore.jobs,
      getJob: rawStore.getJob,
      getJobByBatchId: rawStore.getJobByBatchId,
      deleteJob: rawStore.deleteJob,
      async putJob(job) {
        await new Promise(resolve => setTimeout(resolve, 10));
        await rawStore.putJob(job);
      }
    };
  }

  it('serializes concurrent wallet_getCallsStatus and poller per job without double settling', async () => {
    const hashB = `0x${'22'.repeat(32)}` as Hex;
    const onUpdated1 = jest.fn();
    const onSettled1 = jest.fn();
    let resolveFirstFetch!: (val: { id: Hex; state: 'pending' | 'succeeded'; txHash: Hex }) => void;
    let resolveSecondFetch!: (val: { id: Hex; state: 'pending' | 'succeeded'; txHash: Hex }) => void;
    let releasePollerSleep!: () => void;
    let fetchCount = 0;
    const delayedStore = makeDelayedRelayStore();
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

    const statusPromise = hRace.provider.request<{ status: number }>({
      method: 'wallet_getCallsStatus',
      params: [sendCallsRes.id]
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    releasePollerSleep();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(fetchCount).toBe(1);
    resolveFirstFetch({ id: raceJob.jobId, state: 'succeeded', txHash: hashB });
    await statusPromise;

    releasePollerSleep?.();
    await hRace.provider.waitForJobForTests(raceJob.jobId);
    expect(resolveSecondFetch).toBeUndefined();
    expect((await delayedStore.getJob(raceJob.jobId))?.status).toBe('succeeded');
    expect(onSettled1).toHaveBeenCalledTimes(1);
    expect(onUpdated1.mock.calls.filter(([j]) => j.status === 'succeeded')).toHaveLength(1);
  });

  it('settles two concurrent wallet_getCallsStatus calls once without regressing on delayed pending response', async () => {
    const hashA = `0x${'11'.repeat(32)}` as Hex;
    const hashB = `0x${'22'.repeat(32)}` as Hex;
    const hashC = `0x${'33'.repeat(32)}` as Hex;
    const onUpdated2 = jest.fn();
    const onSettled2 = jest.fn();
    let statusFetchCall = 0;
    let resolveStatus1!: (val: { id: Hex; state: 'pending' | 'succeeded'; txHash: Hex }) => void;
    let resolveStatus2!: (val: { id: Hex; state: 'pending' | 'succeeded'; txHash: Hex }) => void;
    const delayedStore = makeDelayedRelayStore();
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
  });

  it('merges sentHashes in background poller against latestAfterPoll without dropping concurrent hashes', async () => {
    const hashA = `0x${'11'.repeat(32)}` as Hex;
    const hashB = `0x${'22'.repeat(32)}` as Hex;
    const hashC = `0x${'33'.repeat(32)}` as Hex;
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
    await hHashMerge.provider.request({ method: 'wallet_getCallsStatus', params: [mergeCalls.id] });
    expect((await hHashMerge.store.getJob(mergeJob.jobId))?.sentHashes).toEqual([hashA, hashB]);

    releaseHashSleep();
    const finalMerged = await hHashMerge.provider.waitForJobForTests(mergeJob.jobId);
    expect(finalMerged?.status).toBe('succeeded');
    expect(finalMerged?.sentHashes).toEqual([hashA, hashB, hashC]);
  });

  it('resolves burnerHint consistently on wallet_getCallsStatus after revoke when getBurner is supplied', async () => {
    const hashB = `0x${'22'.repeat(32)}` as Hex;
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
  });

  it('rejects non-terminal regression when external store settles job mid-poll', async () => {
    const hashA = `0x${'11'.repeat(32)}` as Hex;
    const hashB = `0x${'22'.repeat(32)}` as Hex;
    const hashC = `0x${'33'.repeat(32)}` as Hex;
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

  it('leaves chainId clean and skips chainChanged when updateBurner throws on wallet_switchEthereumChain', async () => {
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
  });

  it('ignores stale wallet_switchEthereumChain resolution after hydrateConnectedBurner', async () => {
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
  });

  it('filters wallet_getCapabilities chains using getRelayChainConfig', async () => {
    const hCaps = harness({
      getRelayChainConfig: cid => (cid === 8453 || cid === 42161 ? { ...CHAIN_CFG, chainId: cid } : null)
    });
    const caps = await hCaps.provider.request<Record<string, unknown>>({ method: 'wallet_getCapabilities' });
    expect(Object.keys(caps).sort()).toEqual(['0x2105', '0xa4b1']);
  });

  it('rejects empty feeTokens on Base instead of falling back to usdcAddr', async () => {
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
  });

  it('falls back to job.jobId when eth_sendTransaction pending submission omits txHash', async () => {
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

    // Vault PublicError / serialized Error preserving shield-sign[<code>]: prefix also maps to -32602; other PublicErrors propagate unmapped.
    const hVaultErrMap = harness({
      signPersonalMessage: async () => {
        throw new PublicError('shield-sign[personal-message]: vault denied');
      },
      signTypedData: async () => {
        throw new Error('shield-sign[typed-data]: vault denied typed');
      },
      signEvmOp: async () => {
        throw new PublicError('shield-sign[batch]: vault denied batch');
      }
    });
    await hVaultErrMap.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hVaultErrMap.provider.request({ method: 'personal_sign', params: ['hello', BURNER_ADDR] })
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      hVaultErrMap.provider.request({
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
      hVaultErrMap.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toMatchObject({ code: -32602 });

    const hOtherPublicErr = harness({
      signPersonalMessage: async () => {
        throw new PublicError('Vault is locked');
      }
    });
    await hOtherPublicErr.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hOtherPublicErr.provider.request({ method: 'personal_sign', params: ['hello', BURNER_ADDR] })
    ).rejects.toThrow('Vault is locked');
  });

  it('matches harness getRelayChainConfig by chainId and enforces updateBurner epoch/address guards without leaking patch metadata', async () => {
    const h = harness();
    expect(h.deps.getRelayChainConfig?.(999999)).toBeNull();
    await h.provider.request({ method: 'eth_requestAccounts' });
    await h.provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0xa4b1' }] });
    expect('expectedEpoch' in h.getBurner()).toBe(false);
    expect('expectedAddress' in h.getBurner()).toBe(false);

    const txHash = await h.provider.request<Hex>({
      method: 'eth_sendTransaction',
      params: [{ to: TARGET, data: '0x1234' }]
    });
    expect(txHash).toMatch(/^0x/);
    expect([...h.store.jobs.values()][0]?.chainId).toBe(42161);

    await expect(
      h.deps.updateBurner('miden-acct-1', 'https://app.uniswap.org', { chainId: 10, expectedEpoch: 99 })
    ).rejects.toThrow(/epoch mismatch/);
    await expect(
      h.deps.updateBurner('miden-acct-1', 'https://app.uniswap.org', { chainId: 10, expectedAddress: SPENDER })
    ).rejects.toThrow(/address mismatch/);
    const hRetired = harness({}, { retiredAt: NOW_MS + 1000 });
    await expect(
      hRetired.deps.updateBurner('miden-acct-1', 'https://app.uniswap.org', { chainId: 10 })
    ).rejects.toThrow(/retired/);
  });

  it('re-confirms live deduct fee after simulation_failed Fund-First approval and skips re-confirm in sponsor mode', async () => {
    // 1. Pre-confirm simulation_failed followed by funded deduct quote prompts confirmAction a second time and submits on approval.
    let quoteCall = 0;
    const seenFees: (bigint | undefined)[] = [];
    const hApproved = harness({
      fetchRelayQuote: async q => {
        quoteCall += 1;
        if (quoteCall === 1) {
          throw new RelayApiError('simulation_failed', 400, 'insufficient funds');
        }
        return {
          chainId: q.chainId,
          token: USDC,
          recipient: FEE_RECIPIENT,
          fee: 150_000n,
          gas: 180_000n,
          sequence: 2n,
          validUntil: Math.floor(NOW_MS / 1000) + 120,
          l1Fee: 0n,
          signature: `0x${'ab'.repeat(65)}`
        };
      },
      confirmAction: async ctx => {
        seenFees.push(ctx.feeQuoteMicroUsd);
        return { approved: true };
      }
    });
    await hApproved.provider.request({ method: 'eth_requestAccounts' });
    const txHash = await hApproved.provider.request<Hex>({
      method: 'eth_sendTransaction',
      params: [{ to: TARGET, data: '0x1234' }]
    });
    expect(txHash).toMatch(/^0x/);
    expect(seenFees).toEqual([undefined, 150_000n]);

    // 2. Rejecting the second confirmAction rejects with 4001 before calling signEvmOp.
    let declineQuoteCall = 0;
    let declineConfirmCount = 0;
    const declineSignSpy = jest.fn();
    const hDeclined = harness({
      fetchRelayQuote: async q => {
        declineQuoteCall += 1;
        if (declineQuoteCall === 1) {
          throw new RelayApiError('simulation_failed', 400, 'insufficient funds');
        }
        return {
          chainId: q.chainId,
          token: USDC,
          recipient: FEE_RECIPIENT,
          fee: 200_000n,
          gas: 180_000n,
          sequence: 2n,
          validUntil: Math.floor(NOW_MS / 1000) + 120,
          l1Fee: 0n,
          signature: `0x${'ab'.repeat(65)}`
        };
      },
      confirmAction: async () => {
        declineConfirmCount += 1;
        return { approved: declineConfirmCount === 1 };
      },
      signEvmOp: async () => {
        declineSignSpy();
        throw new Error('must not sign after rejecting post-Fund-First fee');
      }
    });
    await hDeclined.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hDeclined.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toMatchObject({ code: 4001 });
    expect(declineConfirmCount).toBe(2);
    expect(declineSignSpy).not.toHaveBeenCalled();

    // 3. Sponsor mode after simulation_failed does not prompt a redundant second confirmation.
    let sponsorAcctCall = 0;
    let sponsorConfirmCount = 0;
    const hSponsor = harness({
      fetchRelayAccount: async q => {
        sponsorAcctCall += 1;
        return {
          chainId: q.chainId,
          address: BURNER_ADDR,
          mode: sponsorAcctCall === 1 ? 'deduct' : 'sponsor',
          executor: EXECUTOR,
          feeRecipient: sponsorAcctCall === 1 ? FEE_RECIPIENT : null,
          needsAuthorization: false,
          authorizationNonce: 0,
          salt: SALT,
          sequence: 2n,
          feeTokens: sponsorAcctCall === 1 ? [USDC] : [],
          allowedTargets: null,
          balances: [],
          relayerFunded: true
        };
      },
      fetchRelayQuote: async () => {
        throw new RelayApiError('simulation_failed', 400, 'insufficient funds');
      },
      confirmAction: async () => {
        sponsorConfirmCount += 1;
        return { approved: true };
      }
    });
    await hSponsor.provider.request({ method: 'eth_requestAccounts' });
    await hSponsor.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] });
    expect(sponsorConfirmCount).toBe(1);
  });

  it('preserves terminal reverted status and keeps approvals clean when wallet_getCallsStatus settles before doSubmit returns', async () => {
    const erc20Approve10 = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 10_000_000n] });
    const callerBatchId = `0x${'c1'.repeat(32)}` as Hex;
    const revertedTxHash = `0x${'d1'.repeat(32)}` as Hex;
    const pendingSubmitHash = `0x${'e1'.repeat(32)}` as Hex;
    let releaseSubmit!: () => void;
    const submitGate = new Promise<void>(resolve => {
      releaseSubmit = resolve;
    });
    let releaseEntered!: () => void;
    const submitEntered = new Promise<void>(resolve => {
      releaseEntered = resolve;
    });

    const hRaceRevert = harness({
      submitRelay: async sub => {
        releaseEntered();
        await submitGate;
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
        return { id, state: 'pending', txHash: pendingSubmitHash };
      },
      fetchRelayJob: async q => ({ id: q.id, state: 'reverted', txHash: revertedTxHash })
    });
    await hRaceRevert.provider.request({ method: 'eth_requestAccounts' });
    const sendPromise = hRaceRevert.provider.request<{ id: Hex }>({
      method: 'wallet_sendCalls',
      params: [{ id: callerBatchId, calls: [{ to: USDC, data: erc20Approve10 }] }]
    });
    await submitEntered;

    const statusRes = await hRaceRevert.provider.request<{ status: number }>({
      method: 'wallet_getCallsStatus',
      params: [callerBatchId]
    });
    expect(statusRes.status).toBe(500);
    releaseSubmit();
    await sendPromise;

    const stored = [...hRaceRevert.store.jobs.values()][0]!;
    expect(stored.status).toBe('reverted');
    expect(stored.finalTxHash).toBe(revertedTxHash);
    expect(stored.sentHashes).toContain(revertedTxHash);
    expect(stored.sentHashes).toContain(pendingSubmitHash);
    expect(summarizeBurnerApprovals(hRaceRevert.getBurner())).toEqual({ dirtyApprovals: false, approvals: 0 });
  });

  it('preserves terminal reverted status on ambiguous RelayUnavailableError and merges approvals without regressing concurrent succeeded', async () => {
    const erc20Approve10 = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 10_000_000n] });
    const batchRevert = `0x${'c2'.repeat(32)}` as Hex;
    const revertedTx = `0x${'d2'.repeat(32)}` as Hex;
    let releaseUnavail!: () => void;
    const unavailGate = new Promise<void>(resolve => {
      releaseUnavail = resolve;
    });
    let signalUnavailEntered!: () => void;
    const unavailEntered = new Promise<void>(resolve => {
      signalUnavailEntered = resolve;
    });
    let fetchAttempt = 0;

    const hUnavailRace = harness({
      submitRelay: async () => {
        signalUnavailEntered();
        await unavailGate;
        throw new RelayUnavailableError('timeout', 'request timed out');
      },
      fetchRelayJob: async q => {
        fetchAttempt += 1;
        if (fetchAttempt === 1) {
          return { id: q.id, state: 'reverted', txHash: revertedTx };
        }
        throw new RelayApiError('not_found', 404, 'missing');
      }
    });
    await hUnavailRace.provider.request({ method: 'eth_requestAccounts' });
    const unavailPromise = hUnavailRace.provider.request({
      method: 'wallet_sendCalls',
      params: [{ id: batchRevert, calls: [{ to: USDC, data: erc20Approve10 }] }]
    });
    await unavailEntered;
    await hUnavailRace.provider.request({ method: 'wallet_getCallsStatus', params: [batchRevert] });
    releaseUnavail();
    await expect(unavailPromise).rejects.toMatchObject({ code: 4900 });
    expect([...hUnavailRace.store.jobs.values()][0]?.status).toBe('reverted');
    expect(summarizeBurnerApprovals(hUnavailRace.getBurner())).toEqual({ dirtyApprovals: false, approvals: 0 });

    // Concurrent succeeded before pending submit completes: preserves succeeded + merges approval cleanly.
    const batchSucc = `0x${'c3'.repeat(32)}` as Hex;
    const succTx = `0x${'d3'.repeat(32)}` as Hex;
    let releaseSucc!: () => void;
    const succGate = new Promise<void>(resolve => {
      releaseSucc = resolve;
    });
    let signalSuccEntered!: () => void;
    const succEntered = new Promise<void>(resolve => {
      signalSuccEntered = resolve;
    });
    let succFetchCount = 0;
    const hSuccRace = harness({
      submitRelay: async sub => {
        signalSuccEntered();
        await succGate;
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
        return { id, state: 'pending', txHash: `0x${'e3'.repeat(32)}` };
      },
      fetchRelayJob: async q => {
        succFetchCount += 1;
        return { id: q.id, state: 'succeeded', txHash: succTx };
      }
    });
    await hSuccRace.provider.request({ method: 'eth_requestAccounts' });
    const succPromise = hSuccRace.provider.request({
      method: 'wallet_sendCalls',
      params: [{ id: batchSucc, calls: [{ to: USDC, data: erc20Approve10 }] }]
    });
    await succEntered;
    await hSuccRace.provider.request({ method: 'wallet_getCallsStatus', params: [batchSucc] });
    releaseSucc();
    await succPromise;
    const succJob = [...hSuccRace.store.jobs.values()][0]!;
    await hSuccRace.provider.waitForJobForTests(succJob.jobId);
    expect(succFetchCount).toBe(1);
    expect(succJob.status).toBe('succeeded');
    expect(succJob.finalTxHash).toBe(succTx);
    expect(hSuccRace.getBurner().activeApprovals).toHaveLength(1);

    // Concurrent succeeded must not be deleted by late RelayRefusedError cleanup.
    const batchRefused = `0x${'c4'.repeat(32)}` as Hex;
    let releaseRefused!: () => void;
    const refusedGate = new Promise<void>(resolve => {
      releaseRefused = resolve;
    });
    let signalRefusedEntered!: () => void;
    const refusedEntered = new Promise<void>(resolve => {
      signalRefusedEntered = resolve;
    });
    const hRefusedRace = harness({
      submitRelay: async () => {
        signalRefusedEntered();
        await refusedGate;
        throw new RelayRefusedError('target-not-allowed');
      },
      fetchRelayJob: async q => ({ id: q.id, state: 'succeeded', txHash: succTx })
    });
    await hRefusedRace.provider.request({ method: 'eth_requestAccounts' });
    const refusedPromise = hRefusedRace.provider.request({
      method: 'wallet_sendCalls',
      params: [{ id: batchRefused, calls: [{ to: TARGET, data: '0x1234' }] }]
    });
    await refusedEntered;
    await hRefusedRace.provider.request({ method: 'wallet_getCallsStatus', params: [batchRefused] });
    releaseRefused();
    await expect(refusedPromise).rejects.toMatchObject({ code: 4900 });
    expect([...hRefusedRace.store.jobs.values()][0]?.status).toBe('succeeded');
  });

  it('cleans up pre-persisted pending job on unexpected doSubmit error and RelayMismatchError', async () => {
    const hUnexpected = harness({
      submitRelay: async () => {
        throw new Error('unexpected serializer failure');
      }
    });
    await hUnexpected.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hUnexpected.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toThrow('unexpected serializer failure');
    expect(hUnexpected.store.jobs.size).toBe(0);

    const hMismatch = harness({
      submitRelay: async () => ({
        id: `0x${'99'.repeat(32)}` as Hex,
        state: 'pending',
        txHash: `0x${'aa'.repeat(32)}` as Hex
      })
    });
    await hMismatch.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hMismatch.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toBeInstanceOf(RelayMismatchError);
    expect(hMismatch.store.jobs.size).toBe(0);
  });

  it('defers terminal settlement callbacks and commits approvals when polling races in-flight doSubmit', async () => {
    const erc20Approve10 = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 10_000_000n] });
    const txHash = `0x${'e4'.repeat(32)}` as Hex;

    async function runConcurrentSubmitRace(opts: {
      batchId: Hex;
      polledState: 'succeeded' | 'reverted';
      submitAction: NonNullable<ShieldProviderDeps['submitRelay']>;
    }) {
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      let signalEntered!: () => void;
      const entered = new Promise<void>(resolve => {
        signalEntered = resolve;
      });
      const updatedStatuses: string[] = [];
      const settledSnapshots: Array<{ dirtyApprovals: boolean; approvals: number; status: string }> = [];
      const h = harness({
        onJobUpdated: job => {
          updatedStatuses.push(job.status);
        },
        onJobSettled: (burner, job) => {
          settledSnapshots.push({ ...summarizeBurnerApprovals(burner), status: job.status });
        },
        submitRelay: async sub => {
          signalEntered();
          await gate;
          return opts.submitAction(sub);
        },
        fetchRelayJob: async q => ({ id: q.id, state: opts.polledState, txHash })
      });
      await h.provider.request({ method: 'eth_requestAccounts' });
      const sendPromise = h.provider.request({
        method: 'wallet_sendCalls',
        params: [{ id: opts.batchId, calls: [{ to: USDC, data: erc20Approve10 }] }]
      });
      await entered;
      const statusWhileInFlight = (await h.provider.request({
        method: 'wallet_getCallsStatus',
        params: [opts.batchId]
      })) as { status: number };
      const settledWhileInFlight = [...settledSnapshots];
      const updatedWhileInFlight = [...updatedStatuses];
      release();
      return {
        h,
        sendPromise,
        statusWhileInFlight,
        settledWhileInFlight,
        updatedWhileInFlight,
        updatedStatuses,
        settledSnapshots
      };
    }

    // 1. Concurrent succeeded during in-flight pending submit defers onJobSettled until finalApprovals commit.
    const pendingSucc = await runConcurrentSubmitRace({
      batchId: `0x${'d1'.repeat(32)}` as Hex,
      polledState: 'succeeded',
      submitAction: async sub => {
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
        return { id, state: 'pending', txHash: `0x${'e5'.repeat(32)}` };
      }
    });
    expect(pendingSucc.statusWhileInFlight.status).toBe(200);
    expect(pendingSucc.settledWhileInFlight).toEqual([]);
    expect(pendingSucc.updatedWhileInFlight).not.toContain('succeeded');
    await pendingSucc.sendPromise;
    await pendingSucc.h.provider.waitForJobForTests([...pendingSucc.h.store.jobs.values()][0]!.jobId);
    expect(pendingSucc.updatedStatuses).toContain('succeeded');
    expect(pendingSucc.settledSnapshots).toEqual([{ dirtyApprovals: true, approvals: 1, status: 'succeeded' }]);

    // 2a. Concurrent succeeded followed by RelayRefusedError preserves job, commits approvals, and settles once.
    const refusedSucc = await runConcurrentSubmitRace({
      batchId: `0x${'d2'.repeat(32)}` as Hex,
      polledState: 'succeeded',
      submitAction: async () => {
        throw new RelayRefusedError('target-not-allowed');
      }
    });
    expect(refusedSucc.statusWhileInFlight.status).toBe(200);
    expect(refusedSucc.settledWhileInFlight).toEqual([]);
    await expect(refusedSucc.sendPromise).rejects.toMatchObject({ code: 4900 });
    expect([...refusedSucc.h.store.jobs.values()][0]?.status).toBe('succeeded');
    expect(summarizeBurnerApprovals(refusedSucc.h.getBurner())).toEqual({ dirtyApprovals: true, approvals: 1 });
    expect(refusedSucc.updatedStatuses).toContain('succeeded');
    expect(refusedSucc.settledSnapshots).toEqual([{ dirtyApprovals: true, approvals: 1, status: 'succeeded' }]);

    // 2b. Concurrent succeeded followed by unexpected error preserves job, commits approvals, and settles once.
    const unexpectedSucc = await runConcurrentSubmitRace({
      batchId: `0x${'d3'.repeat(32)}` as Hex,
      polledState: 'succeeded',
      submitAction: async () => {
        throw new Error('transport dropped');
      }
    });
    expect(unexpectedSucc.statusWhileInFlight.status).toBe(200);
    expect(unexpectedSucc.settledWhileInFlight).toEqual([]);
    await expect(unexpectedSucc.sendPromise).rejects.toThrow('transport dropped');
    expect([...unexpectedSucc.h.store.jobs.values()][0]?.status).toBe('succeeded');
    expect(summarizeBurnerApprovals(unexpectedSucc.h.getBurner())).toEqual({ dirtyApprovals: true, approvals: 1 });
    expect(unexpectedSucc.updatedStatuses).toContain('succeeded');
    expect(unexpectedSucc.settledSnapshots).toEqual([{ dirtyApprovals: true, approvals: 1, status: 'succeeded' }]);

    // 3. Concurrent reverted followed by RelayRefusedError preserves reverted, omits approvals, and omits onJobSettled.
    const refusedReverted = await runConcurrentSubmitRace({
      batchId: `0x${'d4'.repeat(32)}` as Hex,
      polledState: 'reverted',
      submitAction: async () => {
        throw new RelayRefusedError('target-not-allowed');
      }
    });
    expect(refusedReverted.statusWhileInFlight.status).toBe(500);
    expect(refusedReverted.settledWhileInFlight).toEqual([]);
    expect(refusedReverted.updatedWhileInFlight).not.toContain('reverted');
    await expect(refusedReverted.sendPromise).rejects.toMatchObject({ code: 4900 });
    expect([...refusedReverted.h.store.jobs.values()][0]?.status).toBe('reverted');
    expect(summarizeBurnerApprovals(refusedReverted.h.getBurner())).toEqual({ dirtyApprovals: false, approvals: 0 });
    expect(refusedReverted.updatedStatuses).toContain('reverted');
    expect(refusedReverted.settledSnapshots).toEqual([]);
  });

  it('passes expectedEpoch and expectedAddress to signEvmOp for authorization and batch requests', async () => {
    let enforceExpected = false;
    let currentEpoch = 0;
    const hex32a: `0x${string}` = `0x${'11'.repeat(32)}`;
    const hex32b: `0x${string}` = `0x${'22'.repeat(32)}`;
    const hexSig65: `0x${string}` = `0x${'cd'.repeat(65)}`;
    const signEvmOpSpy = jest.fn(
      async (
        _pk: string,
        _origin: string,
        chainId: number,
        req: unknown,
        expected?: { expectedEpoch?: number; expectedAddress?: Address }
      ) => {
        if (enforceExpected && expected?.expectedEpoch !== currentEpoch) {
          throw new PublicError('Shield burner epoch mismatch');
        }
        if (typeof req !== 'object' || req === null || !('op' in req)) {
          throw new Error('Unexpected relay sign request');
        }
        if (req.op === 'authorization') {
          const nonce = 'nonce' in req && typeof req.nonce === 'number' ? req.nonce : 0;
          return {
            op: 'authorization' as const,
            authorization: {
              address: CHAIN_CFG.calibur.address,
              chainId,
              nonce,
              r: hex32a,
              s: hex32b,
              yParity: 0 as const
            }
          };
        }
        const batchNonceRaw = 'batchNonce' in req && typeof req.batchNonce === 'string' ? req.batchNonce : '0';
        const saltRaw =
          'salt' in req && typeof req.salt === 'string' && req.salt.startsWith('0x')
            ? (`0x${req.salt.slice(2)}` as const)
            : SALT;
        const deadlineRaw = 'deadline' in req && typeof req.deadline === 'number' ? req.deadline : 0;
        const callsRaw =
          'calls' in req && Array.isArray(req.calls)
            ? req.calls.map(c => ({
                to: typeof c.to === 'string' && c.to.startsWith('0x') ? (`0x${c.to.slice(2)}` as const) : TARGET,
                value: BigInt(typeof c.value === 'string' ? c.value : '0'),
                data:
                  typeof c.data === 'string' && c.data.startsWith('0x')
                    ? (`0x${c.data.slice(2)}` as const)
                    : ('0x' as const)
              }))
            : [];
        const digest = batchDigest(
          CHAIN_CFG.calibur,
          {
            chainId,
            evmAddress: BURNER_ADDR,
            executor: EXECUTOR,
            batchNonce: BigInt(batchNonceRaw),
            salt: saltRaw,
            deadline: BigInt(deadlineRaw)
          },
          callsRaw
        );
        return { op: 'batch' as const, digest, signature: hexSig65 };
      }
    );

    const h = harness({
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
      signEvmOp: signEvmOpSpy
    });
    await h.provider.request({ method: 'eth_requestAccounts' });
    await h.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] });
    expect(signEvmOpSpy).toHaveBeenCalledTimes(2);
    expect(signEvmOpSpy).toHaveBeenNthCalledWith(
      1,
      'miden-acct-1',
      'https://app.uniswap.org',
      8453,
      expect.objectContaining({ op: 'authorization' }),
      { expectedEpoch: 0, expectedAddress: BURNER_ADDR }
    );
    expect(signEvmOpSpy).toHaveBeenNthCalledWith(
      2,
      'miden-acct-1',
      'https://app.uniswap.org',
      8453,
      expect.objectContaining({ op: 'batch' }),
      { expectedEpoch: 0, expectedAddress: BURNER_ADDR }
    );

    // Concurrent rotation before authReq aborts inside signEvmOp before batch signing runs.
    signEvmOpSpy.mockClear();
    enforceExpected = true;
    currentEpoch = 1;
    await expect(
      h.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toThrow('Shield burner epoch mismatch');
    expect(signEvmOpSpy).toHaveBeenCalledTimes(1);
    expect(signEvmOpSpy.mock.calls[0]?.[4]).toEqual({ expectedEpoch: 0, expectedAddress: BURNER_ADDR });
  });

  it('rejects same-second digest collisions without overwriting preserved jobs and returns effectiveRecord hashes', async () => {
    const erc20Approve10 = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 10_000_000n] });
    const batchId1 = `0x${'f1'.repeat(32)}` as Hex;
    const batchId2 = `0x${'f2'.repeat(32)}` as Hex;

    // 1. Same-second retry after RelayUnavailableError + failed doFetchJob preserves Attempt 1 jobId/batchId/rollback.
    let attempt = 0;
    let releasePoller!: () => void;
    const pollerGate = new Promise<void>(resolve => {
      releasePoller = resolve;
    });
    let pollState: 'pending' | 'reverted' = 'pending';
    let submitCountOnAttempt2 = 0;
    const hRetry = harness({
      sleep: async () => pollerGate,
      submitRelay: async () => {
        attempt += 1;
        if (attempt === 1) {
          throw new RelayUnavailableError('timeout', 'upstream timeout');
        }
        submitCountOnAttempt2 += 1;
        throw new RelayRefusedError('target-not-allowed');
      },
      fetchRelayJob: async q => {
        if (pollState === 'pending') {
          throw new RelayApiError('not_found', 404, 'not indexed yet');
        }
        return { id: q.id, state: 'reverted', txHash: `0x${'f3'.repeat(32)}` };
      }
    });
    await hRetry.provider.request({ method: 'eth_requestAccounts' });
    await expect(
      hRetry.provider.request({
        method: 'wallet_sendCalls',
        params: [{ id: batchId1, calls: [{ to: USDC, data: erc20Approve10 }] }]
      })
    ).rejects.toMatchObject({ code: 4900 });
    expect(hRetry.store.jobs.size).toBe(1);
    const preserved = [...hRetry.store.jobs.values()][0]!;
    expect(preserved.batchId).toBe(batchId1);
    expect(summarizeBurnerApprovals(hRetry.getBurner())).toEqual({ dirtyApprovals: true, approvals: 1 });

    await expect(
      hRetry.provider.request({
        method: 'wallet_sendCalls',
        params: [{ id: batchId2, calls: [{ to: USDC, data: erc20Approve10 }] }]
      })
    ).rejects.toMatchObject({ code: 4900 });
    expect(submitCountOnAttempt2).toBe(0);
    expect(hRetry.store.jobs.get(preserved.jobId)?.batchId).toBe(batchId1);
    pollState = 'reverted';
    releasePoller();
    await hRetry.provider.waitForJobForTests(preserved.jobId);
    expect(summarizeBurnerApprovals(hRetry.getBurner())).toEqual({ dirtyApprovals: false, approvals: 0 });
  });

  it('returns effectiveRecord finalTxHash from eth_sendTransaction and submitInternalBatch on concurrent settlement', async () => {
    const settledTx = `0x${'f4'.repeat(32)}` as Hex;
    async function runConcurrentSettlementReturnRace(mode: 'eth_sendTransaction' | 'submitInternalBatch') {
      let releaseSubmit!: () => void;
      const submitGate = new Promise<void>(resolve => {
        releaseSubmit = resolve;
      });
      let signalEntered!: () => void;
      const entered = new Promise<void>(resolve => {
        signalEntered = resolve;
      });
      const hRace = harness({
        submitRelay: async sub => {
          signalEntered();
          await submitGate;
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
          return { id, state: 'pending', txHash: `0x${'ee'.repeat(32)}` };
        },
        fetchRelayJob: async q => ({ id: q.id, state: 'succeeded', txHash: settledTx })
      });
      await hRace.provider.request({ method: 'eth_requestAccounts' });
      const reqPromise =
        mode === 'eth_sendTransaction'
          ? hRace.provider.request<Hex>({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
          : hRace.provider.submitInternalBatch([{ to: TARGET, value: 0n, data: '0x1234' }]);
      await entered;
      const trackedJob = [...hRace.store.jobs.values()][0]!;
      await hRace.provider.request({ method: 'wallet_getCallsStatus', params: [trackedJob.jobId] });
      releaseSubmit();
      return reqPromise;
    }

    const txHashRes = await runConcurrentSettlementReturnRace('eth_sendTransaction');
    expect(txHashRes).toBe(settledTx);
    const internalRes = await runConcurrentSettlementReturnRace('submitInternalBatch');
    expect(internalRes).toMatchObject({ txHash: settledTx });
  });

  it('refreshes account sequence and re-checks fee spike after reDecision when calls and quote deadline remain unchanged', async () => {
    let accountSeq = 2n;
    let quoteCall = 0;
    let confirmCall = 0;
    let postReconfirmFee = 150_000n;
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
        sequence: accountSeq,
        feeTokens: [USDC],
        allowedTargets: null,
        balances: [],
        relayerFunded: true
      }),
      fetchRelayQuote: async () => {
        quoteCall += 1;
        const fee = quoteCall === 1 ? 100_000n : quoteCall === 2 ? 150_000n : postReconfirmFee;
        const validUntil = quoteCall === 1 ? Math.floor(NOW_MS / 1000) + 1 : Math.floor(NOW_MS / 1000) + 120;
        return {
          chainId: 8453,
          token: USDC,
          recipient: FEE_RECIPIENT,
          fee,
          gas: 180_000n,
          sequence: accountSeq,
          validUntil,
          l1Fee: 5_000n,
          signature: `0x${'ab'.repeat(65)}`
        };
      },
      confirmAction: async () => {
        confirmCall += 1;
        if (confirmCall === 2) {
          accountSeq = 3n;
        }
        return { approved: true };
      }
    });
    await h.provider.request({ method: 'eth_requestAccounts' });
    await h.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] });
    expect(confirmCall).toBe(2);
    expect(h.submittedBatches[0]?.batchNonce).toBe(batchNonceOf(3n, STANDARD_NONCE_KEY));

    // Also verify post-reconfirm fee spike triggered by account refresh throws 4900.
    accountSeq = 4n;
    quoteCall = 0;
    confirmCall = 0;
    postReconfirmFee = 200_000n;
    await expect(
      h.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
    ).rejects.toMatchObject({ code: 4900 });
  });

  it('exits startBackgroundPoller immediately when pending job is deleted from relayStore', async () => {
    let sleepCount = 0;
    let releaseFirstSleep!: () => void;
    const firstSleepGate = new Promise<void>(resolve => {
      releaseFirstSleep = resolve;
    });
    const hDeleted = harness({
      sleep: async () => {
        sleepCount += 1;
        if (sleepCount === 1) {
          await firstSleepGate;
        }
      }
    });
    await hDeleted.provider.request({ method: 'eth_requestAccounts' });
    await hDeleted.provider.request<Hex>({
      method: 'eth_sendTransaction',
      params: [{ to: TARGET, data: '0x1234' }]
    });
    const trackedJobId = [...hDeleted.store.jobs.values()][0]!.jobId;
    hDeleted.store.jobs.delete(trackedJobId);
    releaseFirstSleep();
    await expect(hDeleted.provider.waitForJobForTests(trackedJobId)).resolves.toBeUndefined();
    expect(sleepCount).toBe(1);
  });

  it('normalizes mixed-case jobId and batchId in dexieShieldRelayStore.putJob for case-sensitive queries', async () => {
    const mixedJobId = `0x${'AbCd'.repeat(16)}` as Hex;
    const mixedBatchId = `0x${'Ef01'.repeat(16)}` as Hex;
    const rowsById = new Map<string, IShieldRelayJob>();
    const putSpy = jest.spyOn(Repo.shieldRelayJobs, 'put').mockImplementation((async (row: IShieldRelayJob) => {
      rowsById.set(row.jobId, row);
      return row.jobId;
    }) as unknown as typeof Repo.shieldRelayJobs.put);
    const getSpy = jest
      .spyOn(Repo.shieldRelayJobs, 'get')
      .mockImplementation((async (id: string) => rowsById.get(id)) as unknown as typeof Repo.shieldRelayJobs.get);
    const whereSpy = jest.spyOn(Repo.shieldRelayJobs, 'where').mockImplementation((() => ({
      equals: (val: string) => {
        const matched = [...rowsById.values()].filter(r => r.batchId === val);
        return {
          first: async () => matched[0],
          filter: (fn: (row: IShieldRelayJob) => boolean) => ({ first: async () => matched.find(fn) }),
          toArray: async () => matched
        };
      }
    })) as unknown as typeof Repo.shieldRelayJobs.where);
    const deleteSpy = jest.spyOn(Repo.shieldRelayJobs, 'delete').mockImplementation((async (id: string) => {
      rowsById.delete(id);
    }) as unknown as typeof Repo.shieldRelayJobs.delete);

    try {
      await dexieShieldRelayStore.putJob({
        jobId: mixedJobId,
        batchId: mixedBatchId,
        chainId: 8453,
        burnerAddress: BURNER_ADDR,
        origin: 'https://app.uniswap.org',
        sentHashes: [],
        deadline: Math.floor(NOW_MS / 1000) + 600,
        status: 'pending',
        updatedAt: NOW_MS
      });
      await expect(dexieShieldRelayStore.getJob(mixedJobId, 'https://app.uniswap.org')).resolves.toMatchObject({
        jobId: mixedJobId.toLowerCase(),
        batchId: mixedBatchId.toLowerCase()
      });
      await expect(
        dexieShieldRelayStore.getJobByBatchId(mixedBatchId, 'https://app.uniswap.org')
      ).resolves.toMatchObject({
        jobId: mixedJobId.toLowerCase()
      });
      await dexieShieldRelayStore.deleteJob?.(mixedJobId, 'https://app.uniswap.org');
      expect(rowsById.size).toBe(0);
    } finally {
      putSpy.mockRestore();
      getSpy.mockRestore();
      whereSpy.mockRestore();
      deleteSpy.mockRestore();
    }
  });

  it('revoke clears connectedBurner synchronously and aborts in-flight confirmed ops', async () => {
    let confirmStarted!: () => void;
    const started = new Promise<void>(resolve => {
      confirmStarted = resolve;
    });
    let resolveConfirm!: (decision: ShieldConfirmDecision) => void;
    const signSpy = jest.fn();
    const h = harness({
      confirmAction: async () => {
        confirmStarted();
        return new Promise<ShieldConfirmDecision>(resolve => {
          resolveConfirm = resolve;
        });
      },
      signPersonalMessage: async (...args) => {
        signSpy(...args);
        return { signature: `0x${'11'.repeat(65)}`, erc1271Signature: `0x${'11'.repeat(65)}`, address: BURNER_ADDR };
      }
    });
    const events: unknown[] = [];
    h.provider.on('accountsChanged', accts => events.push(accts));

    await h.provider.request({ method: 'eth_requestAccounts' });
    expect(h.provider.getConnectedBurner()?.address).toBe(BURNER_ADDR);

    const pendingSign = h.provider.request({ method: 'personal_sign', params: ['hello', BURNER_ADDR] });
    await started;
    h.provider.revoke();
    expect(h.provider.getConnectedBurner()).toBeNull();
    expect(events.at(-1)).toEqual([]);

    resolveConfirm({ approved: true });
    await expect(pendingSign).rejects.toMatchObject({ code: 4100 });
    expect(signSpy).not.toHaveBeenCalled();
  });

  it('aborts executeAtomicBatch with 4100 when revoke fires during authorization or batch signing', async () => {
    // 1. Revoke while authorization signature is in flight.
    let authStarted!: () => void;
    const authStartedP = new Promise<void>(resolve => {
      authStarted = resolve;
    });
    let resolveAuth!: (v: any) => void;
    const submitSpyAuth = jest.fn();
    const batchSignSpy = jest.fn();
    const hAuth = harness({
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
      signEvmOp: async (_pk, _orig, _cid, req: any) => {
        if (req.op === 'authorization') {
          authStarted();
          return new Promise(resolve => {
            resolveAuth = resolve;
          });
        }
        batchSignSpy(req);
        throw new Error('batch sign must not run after revoke');
      },
      submitRelay: async sub => {
        submitSpyAuth(sub);
        throw new Error('submitRelay must not run after revoke');
      }
    });
    await hAuth.provider.request({ method: 'eth_requestAccounts' });
    const pendingAuthTx = hAuth.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: TARGET, data: '0x1234' }]
    });
    await authStartedP;
    hAuth.provider.revoke();
    resolveAuth({
      op: 'authorization',
      authorization: {
        chainId: 8453,
        address: CALIBUR_PIN_ADDRESS,
        nonce: 0,
        yParity: 0,
        r: `0x${'01'.repeat(32)}`,
        s: `0x${'02'.repeat(32)}`
      }
    });
    await expect(pendingAuthTx).rejects.toMatchObject({ code: 4100 });
    expect(batchSignSpy).not.toHaveBeenCalled();
    expect(submitSpyAuth).not.toHaveBeenCalled();

    // 2. Revoke while batch signature is in flight.
    let signStarted!: () => void;
    const signStartedP = new Promise<void>(resolve => {
      signStarted = resolve;
    });
    let resolveSign!: (v: any) => void;
    const submitSpySign = jest.fn();
    const hSign = harness({
      signEvmOp: async () => {
        signStarted();
        return new Promise(resolve => {
          resolveSign = resolve;
        });
      },
      submitRelay: async sub => {
        submitSpySign(sub);
        throw new Error('submitRelay must not run after revoke');
      }
    });
    await hSign.provider.request({ method: 'eth_requestAccounts' });
    const pendingSignTx = hSign.provider.request({
      method: 'eth_sendTransaction',
      params: [{ to: TARGET, data: '0x1234' }]
    });
    await signStartedP;
    hSign.provider.revoke();
    resolveSign({ op: 'batch', digest: `0x${'00'.repeat(32)}`, signature: `0x${'cd'.repeat(65)}` });
    await expect(pendingSignTx).rejects.toMatchObject({ code: 4100 });
    expect(submitSpySign).not.toHaveBeenCalled();
  });

  describe('additional provider validation, fee token, Permit2, and job lifecycle branches', () => {
    it('covers dexieShieldRelayStore.getJobByBatchId without origin, normalizeTxParamsToBatchCall, Permit2 typed data, malformed approvals, clampCallApproval, and buildJitEthUnwrapCalls guards', async () => {
      await Repo.shieldRelayJobs.clear();
      const batchId = `0x${'12'.repeat(32)}` as Hex;
      const jobId = `0x${'34'.repeat(32)}` as Hex;
      await dexieShieldRelayStore.putJob({
        jobId,
        batchId,
        chainId: 8453,
        burnerAddress: BURNER_ADDR,
        origin: 'https://app.uniswap.org',
        sentHashes: [],
        deadline: Math.floor(NOW_MS / 1000) + 120,
        status: 'pending',
        updatedAt: NOW_MS
      });
      expect((await dexieShieldRelayStore.getJobByBatchId(batchId))?.jobId).toBe(jobId);
      await Repo.shieldRelayJobs.clear();

      // normalizeTxParamsToBatchCall validation & input/bigint/number quantity variants.
      expect(normalizeTxParamsToBatchCall({ to: TARGET, value: 5n, input: '0xabcd' })).toEqual({
        to: TARGET,
        value: 5n,
        data: '0xabcd'
      });
      expect(normalizeTxParamsToBatchCall({ to: TARGET, value: 42 })).toEqual({
        to: TARGET,
        value: 42n,
        data: '0x'
      });
      expect(() => normalizeTxParamsToBatchCall({ to: 'bad' })).toThrow(ShieldProviderRpcError);
      expect(() => normalizeTxParamsToBatchCall({ to: TARGET, value: -1n })).toThrow(ShieldProviderRpcError);
      expect(() => normalizeTxParamsToBatchCall({ to: TARGET, value: 1.5 })).toThrow(ShieldProviderRpcError);
      expect(() => normalizeTxParamsToBatchCall({ to: TARGET, value: 'not-hex' })).toThrow(ShieldProviderRpcError);
      expect(() => normalizeTxParamsToBatchCall({ to: TARGET, data: '0xabc' })).toThrow(ShieldProviderRpcError);

      // extractPermit2TypedDataApprovals edge cases.
      expect(extractPermit2TypedDataApprovals(null)).toEqual([]);
      expect(
        extractPermit2TypedDataApprovals({
          primaryType: 'PermitSingle',
          message: { spender: SPENDER, details: { token: 'bad', amount: '10' } }
        })
      ).toEqual([]);
      expect(
        extractPermit2TypedDataApprovals({
          primaryType: 'PermitSingle',
          message: { spender: SPENDER, details: { token: USDC, amount: 'not-a-number' } }
        })
      ).toEqual([]);
      expect(
        extractPermit2TypedDataApprovals({
          primaryType: 'PermitSingle',
          message: { spender: SPENDER, details: { token: USDC } }
        })
      ).toEqual([
        expect.objectContaining({ standard: 'permit2', token: USDC.toLowerCase(), amount: 0n, isUnlimited: false })
      ]);
      expect(
        extractPermit2TypedDataApprovals({
          primaryType: 'PermitBatch',
          message: {
            spender: SPENDER,
            details: [
              { token: USDC, amount: '100', expiration: 1_900_000_000 },
              { token: 'invalid', amount: '10' }
            ]
          }
        })
      ).toHaveLength(1);
      expect(
        extractPermit2TypedDataApprovals({
          primaryType: 'OtherType',
          message: { spender: SPENDER }
        })
      ).toEqual([]);

      // extractApprovalIntents ignores malformed calldata matching known selectors.
      expect(extractApprovalIntents([{ to: USDC, value: 0n, data: '0x095ea7b3dead' }])).toEqual([]);

      // clampCallApproval guards and Permit2 uint160 cap.
      const permit2Call: BatchCall = {
        to: SHIELD_CANONICAL_PERMIT2,
        value: 0n,
        data: encodeFunctionData({
          abi: PERMIT2_APPROVE_ABI,
          functionName: 'approve',
          args: [USDC, SPENDER, (1n << 160n) - 1n, 1_900_000_000]
        })
      };
      expect(() => clampCallApproval([permit2Call], 0, -1n)).toThrow(RangeError);
      expect(() => clampCallApproval([permit2Call], 5, 10n)).toThrow(RangeError);
      const clampedPermit2 = clampCallApproval([permit2Call], 0, 1n << 170n);
      const decodedPermit2 = decodeFunctionData({ abi: PERMIT2_APPROVE_ABI, data: clampedPermit2[0]!.data });
      expect(decodedPermit2.args[2]).toBe((1n << 160n) - 1n);

      // buildJitEthUnwrapCalls rejects when chain is unsupported or quote callback missing.
      await expect(
        buildJitEthUnwrapCalls({
          chainId: 999_999,
          burnerAddress: BURNER_ADDR,
          burnerNativeWei: 0n,
          calls: [{ to: TARGET, value: 1n, data: '0x' }]
        })
      ).rejects.toMatchObject({ code: 4902 });
    });

    it('handles basic EIP-1193 RPC methods, listener isolation, chain change on connect, and invalid params', async () => {
      const events: Array<{ event: string; args: unknown[] }> = [];
      let activeChain = 8453;
      const h = harness({
        getOrCreateBurner: async (_pk, _orig, _cid, mode) =>
          makeBurner({ chainId: activeChain, mode: mode ?? 'sticky' }),
        updateBurner: async (_pk, _orig, patch) => makeBurner({ ...patch, chainId: patch.chainId ?? activeChain })
      });

      const throwingListener = () => {
        throw new Error('dapp listener bug');
      };
      h.provider.on('connect', throwingListener);
      h.provider.on('chainChanged', (...args) => events.push({ event: 'chainChanged', args }));
      h.provider.on('accountsChanged', (...args) => events.push({ event: 'accountsChanged', args }));

      expect(await h.provider.request({ method: 'net_version' })).toBe('8453');
      expect(await h.provider.request({ method: 'wallet_getPermissions' })).toEqual([]);
      expect(await h.provider.request({ method: 'wallet_showCallsStatus' })).toBeNull();

      // wallet_requestPermissions connects and grants eth_accounts.
      const perms = await h.provider.request<Array<{ parentCapability: string }>>({
        method: 'wallet_requestPermissions'
      });
      expect(perms[0]?.parentCapability).toBe('eth_accounts');
      expect(await h.provider.request({ method: 'wallet_getPermissions' })).toEqual([
        { parentCapability: 'eth_accounts' }
      ]);

      // Connecting again with same address but different burner chainId emits chainChanged.
      activeChain = 42161;
      await h.provider.request({ method: 'eth_requestAccounts' });
      expect(events.some(e => e.event === 'chainChanged' && e.args[0] === '0xa4b1')).toBe(true);

      // Invalid parameter validation across RPC methods.
      await expect(h.provider.request({ method: 'wallet_switchEthereumChain' })).rejects.toMatchObject({
        code: -32602
      });
      await expect(
        h.provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x999999' }] })
      ).rejects.toMatchObject({ code: 4902 });
      await expect(h.provider.request({ method: 'eth_sendTransaction' })).rejects.toMatchObject({ code: -32602 });
      await expect(h.provider.request({ method: 'wallet_sendCalls' })).rejects.toMatchObject({ code: -32602 });
      await expect(
        h.provider.request({
          method: 'wallet_sendCalls',
          params: [{ chainId: '0x1', calls: [{ to: TARGET, data: '0x' }] }]
        })
      ).rejects.toMatchObject({ code: 4902 });
      await expect(h.provider.request({ method: 'wallet_getCallsStatus' })).rejects.toMatchObject({ code: -32602 });
      await expect(h.provider.request({ method: 'personal_sign' })).rejects.toMatchObject({ code: -32602 });
      await expect(h.provider.request({ method: 'eth_signTypedData_v4', params: [BURNER_ADDR] })).rejects.toMatchObject(
        { code: -32602 }
      );
      await expect(
        h.provider.request({
          method: 'eth_signTypedData_v4',
          params: ['0x9999999999999999999999999999999999999999', {}]
        })
      ).rejects.toMatchObject({ code: 4100 });
      await expect(
        h.provider.request({ method: 'eth_signTypedData_v4', params: [BURNER_ADDR, '{not-json'] })
      ).rejects.toMatchObject({ code: -32602 });

      h.provider.removeListener('connect', throwingListener);
    });

    it('handles object typed data, user rejection, Permit2 approval merge skipping on rotated/missing burner, and duplicate approvals', async () => {
      const typedData = {
        types: {
          EIP712Domain: [
            { name: 'name', type: 'string' },
            { name: 'chainId', type: 'uint256' },
            { name: 'verifyingContract', type: 'address' }
          ],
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
        domain: { name: 'Permit2', chainId: 8453, verifyingContract: SHIELD_CANONICAL_PERMIT2 },
        message: {
          details: { token: USDC, amount: '5000000', expiration: 1_900_000_000, nonce: 0 },
          spender: SPENDER,
          sigDeadline: 1_900_000_000
        }
      };

      // User rejection on typed data throws 4001.
      const hReject = harness({ confirmAction: async () => ({ approved: false }) });
      await hReject.provider.request({ method: 'eth_requestAccounts' });
      await expect(
        hReject.provider.request({ method: 'eth_signTypedData_v4', params: [BURNER_ADDR, typedData] })
      ).rejects.toMatchObject({ code: 4001 });

      // Approved typed data with object payload when readFreshestBurner returns null skips update cleanly.
      const updateSpy = jest.fn(async () => makeBurner());
      const hMissing = harness({
        getBurner: async () => undefined,
        updateBurner: updateSpy
      });
      await hMissing.provider.request({ method: 'eth_requestAccounts' });
      await expect(
        hMissing.provider.request({ method: 'eth_signTypedData_v4', params: [BURNER_ADDR, typedData] })
      ).resolves.toMatch(/^0x/);
      expect(updateSpy).not.toHaveBeenCalled();

      // Burner rotates during signTypedData -> skips approval merge cleanly.
      const updateRotatedSpy = jest.fn(async () => makeBurner({ epoch: 1 }));
      let hRot!: ReturnType<typeof harness>;
      hRot = harness({
        signTypedData: async () => {
          hRot.provider.hydrateConnectedBurner(makeBurner({ epoch: 1 }));
          return { signature: `0x${'ef'.repeat(65)}`, erc1271Signature: `0x${'ef'.repeat(65)}`, address: BURNER_ADDR };
        },
        updateBurner: updateRotatedSpy
      });
      await hRot.provider.request({ method: 'eth_requestAccounts' });
      await expect(
        hRot.provider.request({ method: 'eth_signTypedData_v4', params: [BURNER_ADDR, typedData] })
      ).resolves.toMatch(/^0x/);
      expect(updateRotatedSpy).not.toHaveBeenCalled();
    });

    it('covers custom fee token decimals (zeroAddress, invalid, throwing), zero micro-USD fee label, and unconfigured chain / empty batch / non-Error getBalance', async () => {
      // Unconfigured chain throws 4902 and empty internal batch throws -32602.
      const hNoCfg = harness({ getRelayChainConfig: () => null });
      await hNoCfg.provider.request({ method: 'eth_requestAccounts' });
      await expect(hNoCfg.provider.submitInternalBatch([{ to: TARGET, value: 0n, data: '0x' }])).rejects.toMatchObject({
        code: 4902
      });

      const hEmpty = harness();
      await hEmpty.provider.request({ method: 'eth_requestAccounts' });
      await expect(hEmpty.provider.submitInternalBatch([])).rejects.toMatchObject({ code: -32602 });

      // Non-Error throw from eth_getBalance maps cleanly to 4900.
      const hBalErr = harness({
        readRpc: async (_cid, method) => {
          if (method === 'eth_getBalance') return Promise.reject('rpc down');
          return '0x';
        }
      });
      await hBalErr.provider.request({ method: 'eth_requestAccounts' });
      await expect(
        hBalErr.provider.submitInternalBatch([{ to: TARGET, value: 10n, data: '0x' }])
      ).rejects.toMatchObject({ code: 4900 });

      // zeroAddress fee token uses 18 decimals and formats tiny fee as $0.00.
      const hZeroFee = harness({
        pollScheduleMs: [1],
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
          feeTokens: [zeroAddress],
          allowedTargets: null,
          balances: [],
          relayerFunded: true
        }),
        getFeeTokenPriceMicroUsd: async () => 1n,
        fetchRelayQuote: async q => ({
          chainId: q.chainId,
          token: zeroAddress,
          recipient: FEE_RECIPIENT,
          fee: 1n,
          gas: 100_000n,
          sequence: 2n,
          validUntil: Math.floor(NOW_MS / 1000) + 120,
          signature: `0x${'ab'.repeat(65)}`
        })
      });
      await hZeroFee.provider.request({ method: 'eth_requestAccounts' });
      await hZeroFee.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] });
      expect(hZeroFee.confirms[0]?.feeEstimateUsd).toBe('$0.00');

      // Custom ERC-20 fee token returning out-of-range decimals (> 36) or throwing fails with 4900.
      const customToken = '0x4444444444444444444444444444444444444444' as Address;
      for (const mode of ['range', 'throw'] as const) {
        const hBadDec = harness({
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
            feeTokens: [customToken],
            allowedTargets: null,
            balances: [],
            relayerFunded: true
          }),
          getFeeTokenPriceMicroUsd: async () => 1_000_000n,
          fetchRelayQuote: async q => ({
            chainId: q.chainId,
            token: customToken,
            recipient: FEE_RECIPIENT,
            fee: 100n,
            gas: 100_000n,
            sequence: 2n,
            validUntil: Math.floor(NOW_MS / 1000) + 120,
            signature: `0x${'ab'.repeat(65)}`
          }),
          readRpc: async (_cid, method) => {
            if (method === 'eth_call') {
              if (mode === 'throw') throw new Error('decimals reverted');
              return encodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', result: 37 });
            }
            return '0x0';
          }
        });
        await hBadDec.provider.request({ method: 'eth_requestAccounts' });
        await expect(
          hBadDec.provider.submitInternalBatch([{ to: TARGET, value: 0n, data: '0x1234' }])
        ).rejects.toMatchObject({ code: 4900, message: 'Fee token decimals unavailable' });
      }
    });

    it('covers reconfirm fee hike, clampedCalls bounds, auth op mismatch, duplicate approval merge, and job rollback/settlement fallbacks', async () => {
      // Fee increasing again on re-confirmation pass (forced re-quote via expiring validUntil) throws 4900.
      let quoteCount = 0;
      const hFeeHike = harness({
        fetchRelayQuote: async q => {
          quoteCount += 1;
          return {
            chainId: q.chainId,
            token: USDC,
            recipient: FEE_RECIPIENT,
            fee: BigInt(quoteCount * 100_000),
            gas: 180_000n,
            sequence: 2n,
            validUntil: Math.floor(NOW_MS / 1000) + 10,
            signature: `0x${'ab'.repeat(65)}`
          };
        }
      });
      await hFeeHike.provider.request({ method: 'eth_requestAccounts' });
      await expect(
        hFeeHike.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
      ).rejects.toMatchObject({ code: 4900, message: 'Transaction fee increased after re-confirmation' });

      // buildJitEthUnwrapCalls with supported chain and no quote callback reports ETH unavailable.
      await expect(
        buildJitEthUnwrapCalls({
          chainId: 8453,
          burnerAddress: BURNER_ADDR,
          burnerNativeWei: 0n,
          calls: [{ to: TARGET, value: 10n, data: '0x' }]
        })
      ).rejects.toMatchObject({ code: 4902, message: expect.stringContaining('ETH') });

      // prepareAccountAndFee rejects deduct batch above MAX_RELAY_QUOTE_CALLS.
      const hTooMany = harness();
      await hTooMany.provider.request({ method: 'eth_requestAccounts' });
      await expect(
        hTooMany.provider.submitInternalBatch(Array.from({ length: 16 }, () => ({ to: TARGET, value: 0n, data: '0x' })))
      ).rejects.toMatchObject({ code: -32602 });

      // Empty clampedCalls on reconfirm throws -32602.
      let confirmIdx = 0;
      let quoteIdx2 = 0;
      const hClampEmpty = harness({
        fetchRelayQuote: async q => {
          quoteIdx2 += 1;
          return {
            chainId: q.chainId,
            token: USDC,
            recipient: FEE_RECIPIENT,
            fee: BigInt(quoteIdx2 === 1 ? 100_000 : 150_000),
            gas: 180_000n,
            sequence: 2n,
            validUntil: Math.floor(NOW_MS / 1000) + 10,
            signature: `0x${'ab'.repeat(65)}`
          };
        },
        confirmAction: async () => {
          confirmIdx += 1;
          return confirmIdx === 2 ? { approved: true, clampedCalls: [] } : { approved: true };
        }
      });
      await hClampEmpty.provider.request({ method: 'eth_requestAccounts' });
      await expect(
        hClampEmpty.provider.request({ method: 'eth_sendTransaction', params: [{ to: TARGET, data: '0x1234' }] })
      ).rejects.toMatchObject({ code: -32602 });

      // Unexpected authorization sign result throws -32603.
      const hBadAuth = harness({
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
        signEvmOp: async () => ({ op: 'batch', digest: `0x${'00'.repeat(32)}`, signature: `0x${'cd'.repeat(65)}` })
      });
      await hBadAuth.provider.request({ method: 'eth_requestAccounts' });
      await expect(
        hBadAuth.provider.submitInternalBatch([{ to: TARGET, value: 0n, data: '0x1234' }])
      ).rejects.toMatchObject({ code: -32603, message: 'Unexpected authorization sign result' });

      // Duplicate ERC-20 approve calls in same batch exercise mergeApprovalRecords existingEntry path,
      // and pending job update / fallback to jobId as txHash / onJobSettled fallback when getBurner throws.
      const approveData = encodeFunctionData({
        abi: erc20Abi,
        functionName: 'approve',
        args: [SPENDER, 100n]
      });
      const updatedStatuses: string[] = [];
      const settledBurners: string[] = [];
      let getBurnerCalls = 0;
      const hDup = harness({
        pollScheduleMs: [1],
        getBurner: async () => {
          getBurnerCalls += 1;
          if (getBurnerCalls >= 2) throw new Error('lookup failed');
          return makeBurner({
            activeApprovals: [
              {
                chainId: 8453,
                tokenAddress: USDC.toLowerCase() as Address,
                spender: SPENDER.toLowerCase() as Address,
                amount: '50',
                isUnlimited: false,
                updatedAt: NOW_MS - 10
              }
            ]
          });
        },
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
        },
        fetchRelayJob: async q => ({ id: q.id, state: 'succeeded', txHash: undefined as unknown as Hex }),
        onJobUpdated: job => updatedStatuses.push(job.status),
        onJobSettled: burner => {
          settledBurners.push(burner.address);
        }
      });
      await hDup.provider.request({ method: 'eth_requestAccounts' });
      const res = await hDup.provider.submitInternalBatch([
        { to: USDC, value: 0n, data: approveData },
        { to: USDC, value: 0n, data: approveData }
      ]);
      expect(res.txHash).toBe(res.jobId);
      const finalJob = await hDup.provider.waitForJob(res.jobId);
      expect(finalJob?.status).toBe('succeeded');
      expect(updatedStatuses).toContain('succeeded');
      expect(settledBurners).toEqual([BURNER_ADDR]);

      // wallet_getCallsStatus triggers pollAndUpdateJob when job is pending.
      const batchId = `0x${'56'.repeat(32)}` as Hex;
      const hPoll = harness({
        pollScheduleMs: [5],
        fetchRelayJob: async q => ({ id: q.id, state: 'pending', txHash: `0x${'78'.repeat(32)}` as Hex })
      });
      await hPoll.provider.request({ method: 'eth_requestAccounts' });
      const sent = await hPoll.provider.request<{ id: Hex }>({
        method: 'wallet_sendCalls',
        params: [{ id: batchId, calls: [{ to: TARGET, data: '0x1234' }] }]
      });
      const status = await hPoll.provider.request<{ status: number }>({
        method: 'wallet_getCallsStatus',
        params: [sent.id]
      });
      expect(status.status).toBe(100);

      // Reverted job rollback handles legacy approval records with undefined standard and tolerates getBurner throwing.
      const hLegacyRollback = harness({
        pollScheduleMs: [1],
        getBurner: async () =>
          makeBurner({
            activeApprovals: [
              {
                chainId: 8453,
                tokenAddress: USDC.toLowerCase() as Address,
                spender: SPENDER.toLowerCase() as Address,
                amount: '100',
                isUnlimited: false,
                updatedAt: NOW_MS
              }
            ]
          }),
        fetchRelayJob: async q => ({ id: q.id, state: 'reverted', txHash: `0x${'99'.repeat(32)}` as Hex })
      });
      await hLegacyRollback.provider.request({ method: 'eth_requestAccounts' });
      const revRes = await hLegacyRollback.provider.submitInternalBatch([{ to: USDC, value: 0n, data: approveData }]);
      const revJob = await hLegacyRollback.provider.waitForJob(revRes.jobId);
      expect(revJob?.status).toBe('reverted');

      // Non-pending job on submitInternalBatch skips background poller and settles immediately.
      const hImmediate = harness({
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
          return { id, state: 'succeeded', txHash: `0x${'cc'.repeat(32)}` as Hex };
        },
        updateBurner: async () => {
          throw new Error('stale epoch');
        }
      });
      await hImmediate.provider.request({ method: 'eth_requestAccounts' });
      const immRes = await hImmediate.provider.submitInternalBatch([{ to: USDC, value: 0n, data: approveData }]);
      expect(immRes.txHash).toBe(`0x${'cc'.repeat(32)}`);

      // readFreshestBurner returns null on mismatched connected burner or throwing getBurner.
      let getCalls = 0;
      const hMismatch = harness({
        getBurner: async () => {
          getCalls += 1;
          if (getCalls === 2) throw new Error('boom');
          return makeBurner({ epoch: 99 });
        }
      });
      await hMismatch.provider.request({ method: 'eth_requestAccounts' });
      await hMismatch.provider.submitInternalBatch([{ to: USDC, value: 0n, data: approveData }]);
    });
  });
});

function summarizeBurnerApprovals(burner: IShieldBurner) {
  return { dirtyApprovals: burner.dirtyApprovals, approvals: burner.activeApprovals.length };
}
