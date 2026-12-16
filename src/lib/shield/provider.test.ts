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
import type { IShieldBurner, IShieldRelayJob } from 'lib/miden/db/types';
import type { RelayChainConfig } from 'lib/remote-config/schema';

import { SHIELD_CANONICAL_PERMIT2, SHIELD_CHAIN_METADATA } from './constants';
import {
  ShieldProviderRpcError,
  buildJitEthUnwrapCalls,
  clampCallApproval,
  createShieldEip1193Provider,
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
    async getJob(jobId) {
      return jobs.get(jobId.toLowerCase());
    },
    async getJobByBatchId(batchId) {
      for (const job of jobs.values()) {
        if (job.batchId?.toLowerCase() === batchId.toLowerCase()) return job;
      }
      return undefined;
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
    const permit2Abi = parseAbi([
      'function approve(address token, address spender, uint160 amount, uint48 expiration)'
    ]);
    const p2Unlimited = encodeFunctionData({
      abi: permit2Abi,
      functionName: 'approve',
      args: [USDC, SPENDER, (1n << 160n) - 1n, 1_900_000_000]
    });
    const intents = extractApprovalIntents([{ to: SHIELD_CANONICAL_PERMIT2, value: 0n, data: p2Unlimited }]);
    expect(intents[0]).toMatchObject({ standard: 'permit2', isUnlimited: true, token: USDC, spender: SPENDER });

    const clamped = clampCallApproval([{ to: SHIELD_CANONICAL_PERMIT2, value: 0n, data: p2Unlimited }], 0, 5_000_000n);
    const decoded = decodeFunctionData({ abi: permit2Abi, data: clamped[0]!.data });
    expect(decoded.args[2]).toBe(5_000_000n);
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
});
