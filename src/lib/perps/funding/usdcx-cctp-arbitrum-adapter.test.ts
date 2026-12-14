import { padHex, decodeFunctionData, encodeFunctionData, erc20Abi, parseUnits, type Address, type Hex } from 'viem';

import { RelayApiError } from 'lib/evm-relay/errors';
import { ITransactionStatus, type IPerpsTransfer } from 'lib/miden/db/types';
import { planPerpsBurnerEvmSignature } from 'lib/miden/perps-key/sign-rules';
import { PerpsError } from 'lib/perps/errors';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { withPerpsMutex } from 'lib/perps/lock';
import { formatPerpsDecimal } from 'lib/perps/precision';
import type { PerpsSignerPort } from 'lib/perps/signing';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { RelayConfig } from 'lib/remote-config/schema';
import { midenAccountRefToXReserveRecipient } from 'lib/usdcx/recipient';

import {
  buildCctpArbitrumAdapterCore,
  CCTP_CLOSE_ONLY_REFUND_NOTE,
  normalizeValidatedCctpConfig,
  type CctpPollResultBase
} from './cctp-arbitrum-core';
import {
  buildUsdcxCctpArbitrumAdapter,
  HYPERLIQUID_TESTNET_ARBITRUM_SEPOLIA_USDC2,
  quoteXReserveDepositExit
} from './usdcx-cctp-arbitrum-adapter';

const mockFetchRelayJob = jest.fn();
jest.mock('lib/evm-relay/client', () => {
  const actual = jest.requireActual('lib/evm-relay/client');
  return {
    ...actual,
    fetchRelayJob: (...args: unknown[]) => mockFetchRelayJob(...args)
  };
});

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  ...jest.requireActual('@miden-sdk/miden-sdk/lazy'),
  AccountId: {
    fromHex: () => {
      throw new Error('WASM not initialized');
    }
  },
  Address: {
    fromBech32: () => {
      throw new Error('WASM not initialized');
    }
  }
}));

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const MIDEN_ACC = 'mm1azx6jytj04d48yt09s3pcqxqjy2e9g5p_qr7qqq9wr6w';
const FAUCET_ID = 'mm1usdcxfaucet';
const ARB_USDC: Address = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const TESTNET_SEPOLIA_WRONG_USDC: Address = '0x75faf114eafb1bdbe2f0316df893fd58ce46aa4d';
const TOKEN_MESSENGER: Address = '0x28b5a0e9c621a5badaa536219b3a228c8168cf6d';
const FORWARDER: Address = '0x38b5a0e9c621a5badaa536219b3a228c8168cf6d';
const BRIDGE2: Address = '0x2df1c51e09aecf9cacb7bc98cb1742757f163df7';
const EXECUTOR: Address = '0x4444444444444444444444444444444444444444';
const HANDLER: Address = '0x5555555555555555555555555555555555555555';
const CALIBUR: Address = '0x6666666666666666666666666666666666666666';

const RELAY_CFG: RelayConfig = {
  baseUrl: 'https://relay.example.com',
  executor: EXECUTOR,
  calibur: {
    address: CALIBUR,
    runtimeHash: `0x${'ab'.repeat(32)}`,
    domainName: 'Calibur',
    domainVersion: '1'
  },
  maxFee: { l1: 500_000, l2: 50_000 },
  feeRecipient: EXECUTOR
};

function makeSnapshot(
  opts: { isTestnet?: boolean; arbUsdc?: Address; relayDeposit?: boolean } = {}
): BridgeConfigSnapshot {
  const isTestnet = opts.isTestnet ?? false;
  const arbChainId = isTestnet ? 421614 : 42161;
  return {
    status: 'ready',
    network: isTestnet ? 'testnet' : 'mainnet',
    derived: null,
    lastFetch: null,
    geo: {
      state: 'ready',
      network: isTestnet ? 'testnet' : 'mainnet',
      version: 1,
      allowed: { wallet: true, earn: true, swap: true, perps: true, predictions: false }
    },
    config: {
      network: isTestnet ? 'testnet' : 'mainnet',
      version: 1,
      'bridge-providers': {
        epoch: {},
        agglayer: {},
        usdcx: { midenDomain: 100, irisUrl: 'https://iris-api.circle.com' }
      },
      supportedEvmChains: {
        ethereum: {
          chainId: isTestnet ? 11155111 : 1,
          bridges: {
            usdcx: {
              domain: 0,
              tokens: { USDC: { contractAddress: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' } },
              deposit: { route: 'xreserve', xReserve: EXECUTOR },
              executor: { address: EXECUTOR, handler: HANDLER },
              depositEnabled: true,
              withdrawEnabled: true
            }
          }
        },
        arbitrum: {
          chainId: arbChainId,
          bridges: {
            usdcx: {
              domain: 3,
              tokens: { USDC: { contractAddress: opts.arbUsdc ?? ARB_USDC } },
              deposit: {
                route: 'executor',
                executorChain: 'ethereum',
                tokenMessengerWithFees: TOKEN_MESSENGER
              },
              depositEnabled: true,
              withdrawEnabled: true
            }
          }
        }
      },
      features: {
        earn: true,
        nearIntents: false,
        swap: true,
        relayDeposit: opts.relayDeposit ?? true,
        perps: true
      },
      relay: RELAY_CFG,
      perps: {
        apiUrl: 'https://api.hyperliquid.xyz',
        wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
        isTestnet,
        platforms: { ios: true, android: true, extension: true, desktop: true },
        maxBuilderFeeBps: 0,
        maxLeverage: 50,
        termsVersion: '2026-12-01',
        funding: {
          cctp: {
            chainId: arbChainId,
            usdc: opts.arbUsdc ?? ARB_USDC,
            tokenMessengerWithFees: TOKEN_MESSENGER,
            cctpForwarder: FORWARDER,
            bridge2: BRIDGE2,
            hyperEvmDomain: 999,
            relay: RELAY_CFG
          }
        }
      }
    } as unknown as BridgeConfigSnapshot['config']
  };
}

describe('usdcx-cctp-arbitrum-adapter', () => {
  it.each([
    {
      name: 'missing bridge configuration',
      snapshot: { ...makeSnapshot(), config: null },
      error: 'Perps Arbitrum CCTP funding is unavailable'
    },
    {
      name: 'unconfigured token address',
      snapshot: makeSnapshot({ arbUsdc: '0x0000000000000000000000000000000000000000' }),
      error: 'Perps Arbitrum CCTP USDC address is unconfigured'
    }
  ])('rejects $name before estimating the Miden burn fee', async ({ snapshot, error }) => {
    const estimateBurnFee = jest.fn();
    const adapter = buildUsdcxCctpArbitrumAdapter({
      exchangeClient: {} as PerpsExchangeClient,
      signer: {} as PerpsSignerPort,
      estimateBurnFee,
      getUsdcxFaucetId: () => FAUCET_ID
    });

    await expect(
      adapter.quoteDeposit({
        snapshot,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: false,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow(error);
    expect(estimateBurnFee).not.toHaveBeenCalled();
  });

  it('fails closed on Arbitrum Sepolia when legacy Circle testnet USDC is configured instead of USDC2', async () => {
    const adapter = buildUsdcxCctpArbitrumAdapter({
      exchangeClient: {} as PerpsExchangeClient,
      signer: {} as PerpsSignerPort,
      estimateBurnFee: jest.fn(),
      initiateBurn: jest.fn(),
      getUsdcxFaucetId: () => FAUCET_ID
    });
    const badTestnet = makeSnapshot({ isTestnet: true, arbUsdc: TESTNET_SEPOLIA_WRONG_USDC });
    await expect(
      adapter.quoteDeposit({
        snapshot: badTestnet,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: false,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow(/USDC2/i);
  });

  it('quotes using estimateUsdcxBurnFeeReserve, submits Miden burn, and relays Arbitrum deposits & Close-Only exits even when features.relayDeposit=false', async () => {
    const saved: IPerpsTransfer[] = [];
    const estimateBurnFee = jest.fn(async () => ({
      outcome: 'measured' as const,
      reserve: 150_000n,
      faucetId: FAUCET_ID,
      scope: 'mainnet'
    }));
    const initiateBurn = jest.fn(async () => 'miden-burn-tx-1');
    const signedBatches: unknown[] = [];
    const perpsSignBurnerEvmOp = jest.fn(async (_acc, _idx, req) => {
      if (req.op === 'batch') signedBatches.push(req);
      return req.op === 'authorization'
        ? {
            op: 'authorization' as const,
            authorization: {
              address: CALIBUR,
              chainId: 42161,
              nonce: 0,
              r: `0x${'11'.repeat(32)}` as Hex,
              s: `0x${'22'.repeat(32)}` as Hex,
              yParity: 0 as const
            }
          }
        : {
            op: 'batch' as const,
            digest: `0x${'33'.repeat(32)}` as Hex,
            signature: `0x${'44'.repeat(65)}` as Hex
          };
    });
    const submitRelayFn = jest.fn(async () => ({
      id: `0x${'33'.repeat(32)}` as Hex,
      state: 'succeeded' as const,
      txHash: `0x${'99'.repeat(32)}` as Hex
    }));
    const withdraw3 = jest.fn(async () => ({ status: 'ok' }));

    const adapter = buildUsdcxCctpArbitrumAdapter({
      exchangeClient: { withdraw3 } as unknown as PerpsExchangeClient,
      signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
      estimateBurnFee,
      initiateBurn,
      getUsdcxFaucetId: () => FAUCET_ID,
      fetchCctpQuote: jest.fn(async () => ({
        signedQuote: '0x1234' as Hex,
        feeTotalAmount: 20_000n
      })),
      fetchRelayAccount: jest.fn(async () => ({
        chainId: 42161,
        address: BURNER,
        mode: 'deduct' as const,
        executor: EXECUTOR,
        feeRecipient: EXECUTOR,
        needsAuthorization: true,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
        sequence: 0n,
        feeTokens: [ARB_USDC],
        allowedTargets: null,
        relayerFunded: null,
        balances: [{ token: ARB_USDC, balance: parseUnits('50', 6) }]
      })),
      fetchRelayQuote: jest.fn(async () => ({
        chainId: 42161,
        token: ARB_USDC,
        recipient: EXECUTOR,
        fee: 25_000n,
        gas: 120_000n,
        sequence: 0n,
        validUntil: Math.floor(Date.now() / 1000) + 600,
        signature: '0x55' as Hex
      })),
      submitRelayFn,
      transferStore: {
        add: async r => {
          saved.push(r);
        },
        update: async () => {}
      }
    });

    const snap = makeSnapshot({ relayDeposit: false });
    const q = await adapter.quoteDeposit({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: false,
      amountUsd: '50',
      slippageBps: 50
    });
    expect(estimateBurnFee).toHaveBeenCalledWith(MIDEN_ACC, 42161);
    expect(q.feeUsd).toBe('0.025'); // relay quote fee in USDC
    expect(q.activationFeeUsd).toBe('1');
    expect(q.estimatedNetUsd).toBe('48.975');

    const dep = await adapter.executeDeposit({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: false,
      amountUsd: '50',
      slippageBps: 50
    });
    expect(dep.transfer.midenTxId).toBe('miden-burn-tx-1');
    expect(saved[0]!.rail).toBe('usdcx-cctp');

    // Poll picks up Arbitrum USDC and relays 3-call CCTP forward to HyperCore
    const polledDep = await adapter.pollTransferStatus(dep.transfer, snap);
    expect(polledDep.status).toBe('completed');
    expect(perpsSignBurnerEvmOp).toHaveBeenCalledTimes(2); // auth + batch
    expect(submitRelayFn).toHaveBeenCalledTimes(1);

    // Total ERC-20 outflow (approve(burnAmount + feeTotalAmount) + fee transfer) must fit within balance.
    const firstBatch = signedBatches[0] as { calls: Array<{ to: Address; data: Hex }> };
    const [, approvedAmount] = decodeFunctionData({ abi: erc20Abi, data: firstBatch.calls[0]!.data }).args as [
      Address,
      bigint
    ];
    const [, feeTransferAmount] = decodeFunctionData({ abi: erc20Abi, data: firstBatch.calls[2]!.data }).args as [
      Address,
      bigint
    ];
    expect(approvedAmount + feeTransferAmount).toBeLessThanOrEqual(parseUnits('50', 6));

    // Withdrawal < $2 rejected; >= $2 proceeds even under relayDeposit=false (Close-Only safe)
    await expect(
      adapter.executeWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '1.5',
        slippageBps: 50
      })
    ).rejects.toThrow(/2/);

    const wd = await adapter.executeWithdraw({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '10',
      slippageBps: 50
    });
    expect(withdraw3).toHaveBeenCalledWith(
      'mainnet',
      MIDEN_ACC,
      0,
      BURNER,
      BURNER,
      '10',
      undefined,
      expect.any(AbortSignal)
    );
    const polledWd = await adapter.pollTransferStatus(wd.transfer, snap);
    expect(polledWd.status).toBe('completed');
    expect(submitRelayFn).toHaveBeenCalledTimes(2);

    // Cross-verify BOTH batches pass real Vault sign-rules (Zero mock leniency!).
    const cctpCfg = snap.config!.perps!.funding!.cctp!;
    expect(signedBatches).toHaveLength(2);
    expect(
      planPerpsBurnerEvmSignature(signedBatches[0], {
        burnerAddress: BURNER,
        cctpConfig: cctpCfg,
        relayConfig: RELAY_CFG,
        nowSeconds: Math.floor(Date.now() / 1000),
        closeOnly: false
      }).op
    ).toBe('batch');
    expect(
      planPerpsBurnerEvmSignature(signedBatches[1], {
        burnerAddress: BURNER,
        cctpConfig: cctpCfg,
        relayConfig: RELAY_CFG,
        nowSeconds: Math.floor(Date.now() / 1000),
        closeOnly: true,
        withdrawTarget: {
          executorDomain: 0,
          midenDomain: 100,
          executor: EXECUTOR,
          handler: HANDLER,
          xReserve: EXECUTOR,
          usdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
          expectedMidenRecipient: '0x000000000000000000000000000000008da911727d5b53916f2c221c00c09100' as Hex
        }
      }).op
    ).toBe('batch');

    expect(
      encodeFunctionData({
        abi: erc20Abi,
        functionName: 'approve',
        args: [TOKEN_MESSENGER, 1n]
      })
    ).toBeDefined();
  });

  it('clamps sponsor-mode burnAmount for feeTotalAmount, persists/polls settling externalId via fetchRelayJob, guards restored rows, and serializes per-burner relays', async () => {
    const snap = makeSnapshot();
    const jobId = `0x${'ab'.repeat(32)}` as Hex;
    const txHash = `0x${'cd'.repeat(32)}` as Hex;
    const batchRequests: Array<{ calls: Array<{ to: Address; data: Hex }> }> = [];
    const quoteCallsSeen: number[] = [];
    let releaseFirstSubmit!: () => void;
    let firstRelayDone = false;
    const submitEvents: string[] = [];

    const perpsSignBurnerEvmOp = jest.fn(async (_acc, _idx, req) => {
      if (req.op === 'batch') batchRequests.push(req);
      return {
        op: 'batch' as const,
        digest: `0x${'33'.repeat(32)}` as Hex,
        signature: `0x${'44'.repeat(65)}` as Hex
      };
    });
    const submitRelayFn = jest.fn(async () => {
      if (!firstRelayDone) {
        firstRelayDone = true;
        submitEvents.push('relay-1-start');
        await new Promise<void>(r => {
          releaseFirstSubmit = r;
        });
        submitEvents.push('relay-1-end');
        return { id: jobId, state: 'pending' as const, txHash };
      }
      submitEvents.push('relay-2');
      return { id: `0x${'ef'.repeat(32)}` as Hex, state: 'succeeded' as const, txHash };
    });
    mockFetchRelayJob
      .mockReset()
      .mockResolvedValueOnce({ id: jobId, state: 'pending', txHash })
      .mockResolvedValueOnce({ id: jobId, state: 'succeeded', txHash })
      .mockResolvedValueOnce({ id: jobId, state: 'reverted', txHash });

    let relayMode: 'sponsor' | 'deduct' = 'sponsor';
    const adapter = buildUsdcxCctpArbitrumAdapter({
      exchangeClient: {} as PerpsExchangeClient,
      signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
      estimateBurnFee: jest.fn(),
      initiateBurn: jest.fn(),
      getUsdcxFaucetId: () => FAUCET_ID,
      fetchCctpQuote: jest.fn(async () => ({
        signedQuote: '0x1234' as Hex,
        feeTotalAmount: 20_000n
      })),
      fetchRelayAccount: jest.fn(async () => ({
        chainId: 42161,
        address: BURNER,
        mode: relayMode,
        executor: EXECUTOR,
        feeRecipient: relayMode === 'deduct' ? EXECUTOR : null,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
        sequence: 0n,
        feeTokens: relayMode === 'deduct' ? [ARB_USDC] : [],
        allowedTargets: null,
        relayerFunded: null,
        balances: [{ token: ARB_USDC, balance: parseUnits('50', 6) }]
      })),
      fetchRelayQuote: jest.fn(async (_chain, _addr, _tok, calls) => {
        quoteCallsSeen.push(calls.length);
        return {
          chainId: 42161,
          token: ARB_USDC,
          recipient: EXECUTOR,
          fee: 25_000n,
          gas: 120_000n,
          sequence: 0n,
          validUntil: Math.floor(Date.now() / 1000) + 600,
          signature: '0x55' as Hex
        };
      }),
      submitRelayFn,
      transferStore: { add: async () => {}, update: async () => {} }
    });

    const baseRow: IPerpsTransfer = {
      id: 'cctp-1',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'usdcx-cctp',
      status: 'submitted',
      amountUsd: '50',
      createdAt: 1,
      updatedAt: 1
    };

    // Concurrent relays on same burner serialize on perps-relay:<burner>, and pending postRelay returns externalId.
    const r1 = adapter.pollTransferStatus(baseRow, snap);
    await new Promise(r => setTimeout(r, 25));
    const r2 = adapter.pollTransferStatus({ ...baseRow, id: 'cctp-2' }, snap);
    await new Promise(r => setTimeout(r, 25));
    expect(submitEvents).toEqual(['relay-1-start']);
    releaseFirstSubmit();
    const [res1] = await Promise.all([r1, r2]);
    expect(submitEvents).toEqual(['relay-1-start', 'relay-1-end', 'relay-2']);

    // Sponsor mode clamped approve(burnAmount + feeTotalAmount) <= 50_000_000n.
    const [, sponsorApproved] = decodeFunctionData({
      abi: erc20Abi,
      data: batchRequests[0]!.calls[0]!.data
    }).args as [Address, bigint];
    expect(sponsorApproved).toBeLessThanOrEqual(parseUnits('50', 6));

    expect(res1).toMatchObject({ status: 'settling', externalId: jobId, txHash });

    // In deduct mode, fetchRelayQuote must re-quote after clamping so quoted calls match signed calls.
    relayMode = 'deduct';
    await adapter.pollTransferStatus({ ...baseRow, id: 'cctp-deduct' }, snap);
    expect(quoteCallsSeen.length).toBeGreaterThanOrEqual(2);

    // Settling row with externalId polls fetchRelayJob read-only without signing or submitting.
    const signsBeforeSettling = perpsSignBurnerEvmOp.mock.calls.length;
    const postsBeforeSettling = submitRelayFn.mock.calls.length;
    await expect(
      adapter.pollTransferStatus({ ...baseRow, status: 'settling', externalId: jobId }, snap)
    ).resolves.toMatchObject({ status: 'settling', externalId: jobId, txHash });
    await expect(
      adapter.pollTransferStatus({ ...baseRow, status: 'settling', externalId: jobId }, snap)
    ).resolves.toMatchObject({ status: 'completed', txHash });
    expect(mockFetchRelayJob).toHaveBeenCalledTimes(2);
    expect(perpsSignBurnerEvmOp).toHaveBeenCalledTimes(signsBeforeSettling);
    expect(submitRelayFn).toHaveBeenCalledTimes(postsBeforeSettling);

    // Restored rows stay strictly read-only: poll fetchRelayJob only when externalId exists, never sign or postRelay.
    await expect(adapter.pollTransferStatus({ ...baseRow, status: 'restored' }, snap)).resolves.toEqual({
      status: 'restored'
    });
    await expect(
      adapter.pollTransferStatus({ ...baseRow, status: 'submitted', restoredFromBackup: true, externalId: jobId }, snap)
    ).resolves.toMatchObject({ status: 'failed', txHash });
    expect(mockFetchRelayJob).toHaveBeenCalledTimes(3);
    expect(perpsSignBurnerEvmOp).toHaveBeenCalledTimes(signsBeforeSettling);
    expect(submitRelayFn).toHaveBeenCalledTimes(postsBeforeSettling);
  });

  it('re-quotes deduct mode with clamped calls, aborts below 1 USDC after clamping, and supports injected fetchRelayJobFn for restored states', async () => {
    const snap = makeSnapshot();
    const jobId = `0x${'ab'.repeat(32)}` as Hex;
    const txHash = `0x${'cd'.repeat(32)}` as Hex;
    const quotedCallBatches: Array<Array<{ to: Address; value: string; data: Hex }>> = [];
    const signedCallBatches: Array<Array<{ to: Address; value: string; data: Hex }>> = [];
    let balance = parseUnits('50', 6);
    let relayMode: 'deduct' | 'sponsor' = 'deduct';

    const perpsSignBurnerEvmOp = jest.fn(async (_acc, _idx, req) => {
      if (req.op === 'batch') signedCallBatches.push(req.calls);
      return {
        op: 'batch' as const,
        digest: `0x${'33'.repeat(32)}` as Hex,
        signature: `0x${'44'.repeat(65)}` as Hex
      };
    });
    const submitRelayFn = jest.fn(async () => ({ id: jobId, state: 'succeeded' as const, txHash }));
    const fetchRelayJobFn = jest
      .fn()
      .mockResolvedValueOnce({ id: jobId, state: 'pending', txHash })
      .mockResolvedValueOnce({ id: jobId, state: 'expired', txHash })
      .mockResolvedValueOnce({ id: jobId, state: 'succeeded', txHash });

    const adapter = buildUsdcxCctpArbitrumAdapter({
      exchangeClient: {} as PerpsExchangeClient,
      signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
      estimateBurnFee: jest.fn(),
      initiateBurn: jest.fn(),
      getUsdcxFaucetId: () => FAUCET_ID,
      fetchCctpQuote: jest.fn(async () => ({
        signedQuote: '0x1234' as Hex,
        feeTotalAmount: 20_000n
      })),
      fetchRelayAccount: jest.fn(async () => ({
        chainId: 42161,
        address: BURNER,
        mode: relayMode,
        executor: EXECUTOR,
        feeRecipient: relayMode === 'deduct' ? EXECUTOR : null,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
        sequence: 0n,
        feeTokens: relayMode === 'deduct' ? [ARB_USDC] : [],
        allowedTargets: null,
        relayerFunded: null,
        balances: [{ token: ARB_USDC, balance }]
      })),
      fetchRelayQuote: jest.fn(async (_chain, _addr, _tok, calls) => {
        quotedCallBatches.push(calls.map(c => ({ to: c.to, value: c.value.toString(), data: c.data })));
        return {
          chainId: 42161,
          token: ARB_USDC,
          recipient: EXECUTOR,
          fee: 25_000n,
          gas: 120_000n,
          sequence: 0n,
          validUntil: Math.floor(Date.now() / 1000) + 600,
          signature: '0x55' as Hex
        };
      }),
      submitRelayFn,
      fetchRelayJobFn,
      transferStore: { add: async () => {}, update: async () => {} }
    });

    const baseRow: IPerpsTransfer = {
      id: 'cctp-edge',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'usdcx-cctp',
      status: 'submitted',
      amountUsd: '50',
      createdAt: 1,
      updatedAt: 1
    };

    // Deduct mode re-quotes with the clamped calls that match the signed batch.
    await adapter.pollTransferStatus(baseRow, snap);
    expect(quotedCallBatches).toHaveLength(2);
    expect(quotedCallBatches[1]).toEqual(signedCallBatches[0]!.slice(0, 2));

    // If clamping pushes burnAmount below 1 USDC after arrival in deduct or sponsor mode, fail terminally.
    balance = 1_030_000n;
    await expect(adapter.pollTransferStatus({ ...baseRow, amountUsd: '1.03' }, snap)).resolves.toEqual({
      status: 'failed',
      errorMessage: expect.any(String)
    });
    relayMode = 'sponsor';
    balance = 1_010_000n;
    await expect(adapter.pollTransferStatus({ ...baseRow, amountUsd: '1.01' }, snap)).resolves.toEqual({
      status: 'failed',
      errorMessage: expect.any(String)
    });
    expect(perpsSignBurnerEvmOp).toHaveBeenCalledTimes(1);
    expect(submitRelayFn).toHaveBeenCalledTimes(1);

    // Restored rows ignore invalid externalId and map pending/expired/succeeded via fetchRelayJobFn.
    await expect(
      adapter.pollTransferStatus({ ...baseRow, status: 'restored', externalId: 'not-a-job-id' }, snap)
    ).resolves.toEqual({ status: 'restored' });
    expect(fetchRelayJobFn).not.toHaveBeenCalled();

    await expect(
      adapter.pollTransferStatus({ ...baseRow, status: 'restored', externalId: jobId }, snap)
    ).resolves.toEqual({ status: 'restored', externalId: jobId, txHash });
    await expect(
      adapter.pollTransferStatus({ ...baseRow, status: 'restored', externalId: jobId }, snap)
    ).resolves.toEqual({ status: 'failed', externalId: jobId, txHash });
    await expect(
      adapter.pollTransferStatus({ ...baseRow, status: 'submitted', restoredFromBackup: true, externalId: jobId }, snap)
    ).resolves.toEqual({ status: 'completed', externalId: jobId, txHash });
    expect(fetchRelayJobFn).toHaveBeenCalledTimes(3);
  });

  it('enforces fee-aware minimums, per-burner CCTP exclusivity, expectedNetUsd withdraw cap, and minArrivalUnits waiting', async () => {
    const snap = makeSnapshot();
    const rows: IPerpsTransfer[] = [];
    let balance = parseUnits('50', 6);
    let relayMode: 'sponsor' | 'deduct' = 'sponsor';
    const signedCalls: Array<Array<{ to: Address; value: string; data: Hex }>> = [];
    const perpsSignBurnerEvmOp = jest.fn(async (_acc, _idx, req) => {
      if (req.op === 'batch') signedCalls.push(req.calls);
      return {
        op: 'batch' as const,
        digest: `0x${'33'.repeat(32)}` as Hex,
        signature: `0x${'44'.repeat(65)}` as Hex
      };
    });
    const submitRelayFn = jest.fn(async () => ({
      id: `0x${'ab'.repeat(32)}` as Hex,
      state: 'succeeded' as const,
      txHash: `0x${'cd'.repeat(32)}` as Hex
    }));
    const initiateBurn = jest.fn(async () => 'miden-tx-new');
    const withdraw3 = jest.fn(async () => ({ status: 'ok' }));
    const fetchCctpQuote = jest.fn(async () => ({
      signedQuote: '0x1234' as Hex,
      feeTotalAmount: 20_000n
    }));
    const fetchRelayQuote = jest.fn(async () => ({
      chainId: 42161,
      token: ARB_USDC,
      recipient: EXECUTOR,
      fee: 25_000n,
      gas: 120_000n,
      sequence: 0n,
      validUntil: Math.floor(Date.now() / 1000) + 600,
      signature: '0x55' as Hex
    }));

    const adapter = buildUsdcxCctpArbitrumAdapter({
      exchangeClient: { withdraw3 } as unknown as PerpsExchangeClient,
      signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
      estimateBurnFee: jest.fn(async () => ({
        outcome: 'measured' as const,
        reserve: 0n,
        faucetId: FAUCET_ID,
        scope: 'mainnet'
      })),
      initiateBurn,
      getUsdcxFaucetId: () => FAUCET_ID,
      fetchCctpQuote,
      fetchRelayAccount: jest.fn(async () => ({
        chainId: 42161,
        address: BURNER,
        mode: relayMode,
        executor: EXECUTOR,
        feeRecipient: relayMode === 'deduct' ? EXECUTOR : null,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
        sequence: 0n,
        feeTokens: relayMode === 'deduct' ? [ARB_USDC] : [],
        allowedTargets: null,
        relayerFunded: null,
        balances: [{ token: ARB_USDC, balance }]
      })),
      fetchRelayQuote,
      submitRelayFn,
      transferStore: {
        add: async r => {
          rows.push(r);
        },
        update: async (id, patch) => {
          const idx = rows.findIndex(r => r.id === id);
          if (idx >= 0) rows[idx] = { ...rows[idx]!, ...patch };
        },
        listNonTerminalByBurner: async (accountId, burnerAddress) =>
          rows.filter(
            r =>
              r.accountId === accountId &&
              r.burnerAddress.toLowerCase() === burnerAddress.toLowerCase() &&
              r.rail === 'usdcx-cctp' &&
              r.status !== 'completed' &&
              r.status !== 'failed' &&
              r.status !== 'restored'
          )
      }
    });

    // Fee-aware minimums: $1.5 deposit and $2 withdraw must both be rejected; $2 deposit and $2.5 withdraw succeed.
    await expect(
      adapter.quoteDeposit({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '1.5',
        slippageBps: 50
      })
    ).rejects.toThrow(/2/);
    await expect(
      adapter.executeDeposit({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '1',
        slippageBps: 50
      })
    ).rejects.toThrow(/2/);
    await expect(
      adapter.quoteDeposit({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '2',
        slippageBps: 50
      })
    ).resolves.toMatchObject({ inputAmountUsd: '2' });

    await expect(
      adapter.quoteWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '2',
        slippageBps: 50
      })
    ).rejects.toThrow(/2\.5/);
    await expect(
      adapter.executeWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '2',
        slippageBps: 50
      })
    ).rejects.toThrow(/2\.5/);
    await expect(
      adapter.quoteWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '2.5',
        slippageBps: 50
      })
    ).resolves.toMatchObject({ inputAmountUsd: '2.5' });
    expect(adapter.getMinWithdrawUsd?.(snap)).toBe(2.5);

    // Per-burner active CCTP exclusivity blocks overlapping executeDeposit / executeWithdraw.
    const dep = await adapter.executeDeposit({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: true,
      amountUsd: '50',
      slippageBps: 50
    });
    expect(initiateBurn).toHaveBeenCalledTimes(1);

    await expect(
      adapter.executeDeposit({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '10',
        slippageBps: 50
      })
    ).rejects.toThrow(/pending|active|in progress|wait/i);
    await expect(
      adapter.executeWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '10',
        slippageBps: 50
      })
    ).rejects.toThrow(/pending|active|in progress|wait/i);
    expect(initiateBurn).toHaveBeenCalledTimes(1);
    expect(withdraw3).not.toHaveBeenCalled();

    // Waiting on minArrivalUnits: $1.50 residual balance must NOT sweep a $50 deposit prematurely.
    balance = 1_500_000n;
    await expect(adapter.pollTransferStatus(dep.transfer, snap)).resolves.toEqual({ status: 'submitted' });
    expect(perpsSignBurnerEvmOp).not.toHaveBeenCalled();
    expect(submitRelayFn).not.toHaveBeenCalled();

    // Multi-row cross-sweep guard: an earlier or settling sibling row blocks relaying another row.
    balance = parseUnits('50', 6);
    const settlingDeposit: IPerpsTransfer = {
      id: 'dep-settling',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'usdcx-cctp',
      status: 'settling',
      amountUsd: '5',
      createdAt: dep.transfer.createdAt + 100,
      updatedAt: dep.transfer.createdAt + 100
    };
    rows.push(settlingDeposit);
    await expect(adapter.pollTransferStatus(dep.transfer, snap)).resolves.toEqual({ status: 'submitted' });
    expect(perpsSignBurnerEvmOp).not.toHaveBeenCalled();
    rows.pop();

    // Same-timestamp, same-direction tiebreaker: lexicographically smaller id runs first; later id waits.
    const sameTsEarlier: IPerpsTransfer = { ...dep.transfer, id: 'aaa-same-ts' };
    rows.push(sameTsEarlier);
    await expect(adapter.pollTransferStatus(dep.transfer, snap)).resolves.toEqual({ status: 'submitted' });
    expect(perpsSignBurnerEvmOp).not.toHaveBeenCalled();
    rows.pop();

    const earlierWithdraw: IPerpsTransfer = {
      id: 'wd-earlier',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'withdraw',
      rail: 'usdcx-cctp',
      status: 'submitted',
      amountUsd: '10',
      expectedNetUsd: '9',
      createdAt: dep.transfer.createdAt - 10,
      updatedAt: dep.transfer.createdAt - 10
    };
    rows.push(earlierWithdraw);
    await expect(adapter.pollTransferStatus(dep.transfer, snap)).resolves.toEqual({ status: 'submitted' });
    expect(perpsSignBurnerEvmOp).not.toHaveBeenCalled();

    // Remove the deposit so only the withdrawal remains.
    rows.splice(0, 1);

    // Withdrawal waits while Arbitrum balance is still below expectedNetUsd (9 USDC), then caps sweep to 9 USDC once arrived.
    balance = parseUnits('5', 6);
    await expect(adapter.pollTransferStatus(earlierWithdraw, snap)).resolves.toEqual({ status: 'submitted' });
    expect(perpsSignBurnerEvmOp).not.toHaveBeenCalled();

    balance = parseUnits('50', 6);
    const polledWd = await adapter.pollTransferStatus(earlierWithdraw, snap);
    expect(polledWd.status).toBe('completed');
    const [, approvedCap] = decodeFunctionData({
      abi: erc20Abi,
      data: signedCalls[0]![0]!.data
    }).args as [Address, bigint];
    expect(approvedCap).toBeLessThanOrEqual(parseUnits('9', 6));

    // Legacy withdrawal without expectedNetUsd falls back to amountUsd - $1 fee; if < $1 post-fee, fails terminally.
    const legacySmallWd: IPerpsTransfer = {
      ...earlierWithdraw,
      id: 'wd-legacy-small',
      amountUsd: '1.5',
      expectedNetUsd: undefined
    };
    rows.splice(0, 1, legacySmallWd);
    await expect(adapter.pollTransferStatus(legacySmallWd, snap)).resolves.toEqual({
      status: 'failed',
      errorMessage: expect.any(String)
    });

    // Deduct mode: fails terminally when totalFee >= availableUnits or when fee increases exceed availableUnits across clamps.
    relayMode = 'deduct';
    balance = 1_500_000n;
    const smallWd: IPerpsTransfer = {
      ...earlierWithdraw,
      id: 'wd-deduct-totalfee',
      amountUsd: '2.5',
      expectedNetUsd: '1.5'
    };
    rows.splice(0, 1, smallWd);
    fetchCctpQuote.mockResolvedValueOnce({ signedQuote: '0x1234' as Hex, feeTotalAmount: 900_000n });
    fetchRelayQuote.mockResolvedValueOnce({
      chainId: 42161,
      token: ARB_USDC,
      recipient: EXECUTOR,
      fee: 700_000n,
      gas: 120_000n,
      sequence: 0n,
      validUntil: Math.floor(Date.now() / 1000) + 600,
      signature: '0x55' as Hex
    });
    await expect(adapter.pollTransferStatus(smallWd, snap)).resolves.toEqual({
      status: 'failed',
      errorMessage: expect.any(String)
    });

    balance = 2_000_000n;
    const clampSpikeWd: IPerpsTransfer = { ...smallWd, id: 'wd-deduct-spike', amountUsd: '3', expectedNetUsd: '2' };
    rows.splice(0, 1, clampSpikeWd);
    fetchRelayQuote
      .mockResolvedValueOnce({
        chainId: 42161,
        token: ARB_USDC,
        recipient: EXECUTOR,
        fee: 100_000n,
        gas: 120_000n,
        sequence: 0n,
        validUntil: Math.floor(Date.now() / 1000) + 600,
        signature: '0x55' as Hex
      })
      .mockResolvedValueOnce({
        chainId: 42161,
        token: ARB_USDC,
        recipient: EXECUTOR,
        fee: 150_000n,
        gas: 120_000n,
        sequence: 0n,
        validUntil: Math.floor(Date.now() / 1000) + 600,
        signature: '0x55' as Hex
      })
      .mockResolvedValueOnce({
        chainId: 42161,
        token: ARB_USDC,
        recipient: EXECUTOR,
        fee: 250_000n,
        gas: 120_000n,
        sequence: 0n,
        validUntil: Math.floor(Date.now() / 1000) + 600,
        signature: '0x55' as Hex
      });
    await expect(adapter.pollTransferStatus(clampSpikeWd, snap)).resolves.toEqual({
      status: 'failed',
      errorMessage: expect.any(String)
    });

    // Sponsor mode: fails terminally when CCTP fee rises during re-quote so burnAmount + feeTotalAmount exceeds availableUnits.
    relayMode = 'sponsor';
    fetchCctpQuote
      .mockResolvedValueOnce({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n })
      .mockResolvedValueOnce({ signedQuote: '0x1234' as Hex, feeTotalAmount: 40_000n });
    await expect(adapter.pollTransferStatus(clampSpikeWd, snap)).resolves.toEqual({
      status: 'failed',
      errorMessage: expect.any(String)
    });
  });

  it('persists pending row before initiateBurn and withdraw3 dispatch, leaving ambiguous errors pending and definite errors failed', async () => {
    const snap = makeSnapshot();
    const rows: IPerpsTransfer[] = [];
    let statusDuringBurn: string | undefined;
    let statusDuringWithdraw3: string | undefined;

    const initiateBurn = jest.fn(async () => {
      statusDuringBurn = rows[rows.length - 1]?.status;
      return 'miden-burn-pend-1';
    });
    const withdraw3 = jest.fn(async () => {
      statusDuringWithdraw3 = rows[rows.length - 1]?.status;
      return { status: 'ok' };
    });

    const updateStore = jest.fn(async (id: string, patch: Partial<IPerpsTransfer>) => {
      const idx = rows.findIndex(r => r.id === id);
      if (idx >= 0) rows[idx] = { ...rows[idx]!, ...patch };
    });

    const adapter = buildUsdcxCctpArbitrumAdapter({
      estimateBurnFee: jest.fn(async () => ({
        outcome: 'measured' as const,
        faucetId: FAUCET_ID,
        reserve: 1000n,
        scope: 'public' as const
      })),
      initiateBurn,
      getUsdcxFaucetId: () => FAUCET_ID,
      signer: {} as PerpsSignerPort,
      exchangeClient: { withdraw3 } as unknown as PerpsExchangeClient,
      transferStore: {
        add: async r => {
          rows.push({ ...r });
        },
        update: updateStore,
        listNonTerminalByBurner: async (accountId, burnerAddress) =>
          rows.filter(
            r =>
              r.accountId === accountId &&
              r.burnerAddress.toLowerCase() === burnerAddress.toLowerCase() &&
              r.rail === 'usdcx-cctp' &&
              r.status !== 'completed' &&
              r.status !== 'failed' &&
              r.status !== 'restored'
          )
      }
    });

    // Deposit definite failure marks pre-persisted pending row failed (allowing subsequent retry).
    initiateBurn.mockRejectedValueOnce(new Error('Burn rejected'));
    await expect(
      adapter.executeDeposit({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '50',
        slippageBps: 50
      })
    ).rejects.toThrow('Burn rejected');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('failed');

    await adapter.executeDeposit({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: true,
      amountUsd: '50',
      slippageBps: 50
    });
    expect(statusDuringBurn).toBe('pending');
    expect(rows[1]!.status).toBe('submitted');
    rows[1]!.status = 'completed';

    // Withdraw ambiguous NETWORK timeout leaves pending row intact for Hop 2 reconciliation.
    withdraw3.mockRejectedValueOnce(new PerpsError('NETWORK', 'perpsErrorNetwork', 'timeout', true));
    await expect(
      adapter.executeWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '10',
        slippageBps: 50
      })
    ).rejects.toThrow('timeout');
    expect(rows[2]!.status).toBe('pending');
    rows[2]!.status = 'failed';

    // Definite withdraw failure marks pre-persisted pending row failed.
    withdraw3.mockImplementationOnce(async () => {
      statusDuringWithdraw3 = rows[rows.length - 1]?.status;
      throw new Error('Auth canceled');
    });
    await expect(
      adapter.executeWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '10',
        slippageBps: 50
      })
    ).rejects.toThrow('Auth canceled');
    expect(statusDuringWithdraw3).toBe('pending');
    expect(rows[3]!.status).toBe('failed');

    // Successful withdraw transitions pre-persisted pending row to submitted.
    await adapter.executeWithdraw({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '10',
      slippageBps: 50
    });
    expect(rows[4]!.status).toBe('submitted');
    rows[4]!.status = 'completed';

    // Post-dispatch store.update failure leaves the pre-persisted pending row intact.
    updateStore.mockRejectedValueOnce(new Error('IndexedDB update failed'));
    await expect(
      adapter.executeDeposit({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '50',
        slippageBps: 50
      })
    ).rejects.toThrow('IndexedDB update failed');
    expect(rows[5]!.status).toBe('pending');
  });

  it('halts abandoned relay signing and POST /v1/relay after withPerpsMutex timeout', async () => {
    jest.useFakeTimers();
    try {
      const snap = makeSnapshot();
      let releaseAccount!: () => void;
      const accountSignals: Array<AbortSignal | undefined> = [];
      const fetchRelayAccount = jest.fn((_chain, _addr, _tokens, _relay, signal?: AbortSignal) => {
        accountSignals.push(signal);
        return new Promise(resolve => {
          releaseAccount = () =>
            resolve({
              address: BURNER,
              mode: 'sponsor',
              executor: EXECUTOR,
              feeRecipient: null,
              needsAuthorization: false,
              authorizationNonce: 0,
              salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
              sequence: 0n,
              feeTokens: [],
              allowedTargets: null,
              relayerFunded: null,
              balances: [{ token: ARB_USDC, balance: parseUnits('50', 6) }]
            });
        });
      });
      const perpsSignBurnerEvmOp = jest.fn(async () => ({
        op: 'batch' as const,
        signature: `0x${'77'.repeat(65)}` as Hex
      }));
      const submitRelayFn = jest.fn(async () => ({
        id: `0x${'88'.repeat(32)}` as Hex,
        state: 'pending' as const
      }));

      const adapter = buildUsdcxCctpArbitrumAdapter({
        signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
        exchangeClient: {} as PerpsExchangeClient,
        fetchCctpQuote: jest.fn(async () => ({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n })),
        fetchRelayAccount: fetchRelayAccount as never,
        submitRelayFn: submitRelayFn as never,
        transferStore: { add: async () => {}, update: async () => {}, listNonTerminalByBurner: async () => [] }
      });

      const pollRow: IPerpsTransfer = {
        id: 'dep-timeout-abort',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'usdcx-cctp',
        status: 'submitted',
        amountUsd: '50',
        createdAt: 1,
        updatedAt: 1
      };

      const pollPromise = adapter.pollTransferStatus(pollRow, snap);
      let pollRejectedAt20s = false;
      void pollPromise.catch(() => {
        pollRejectedAt20s = true;
      });
      await jest.advanceTimersByTimeAsync(20_000);
      expect(pollRejectedAt20s).toBe(false);
      expect(accountSignals[0]?.aborted).toBe(false);
      await Promise.all([expect(pollPromise).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(40_050)]);
      expect(accountSignals[0]?.aborted).toBe(true);
      releaseAccount();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(perpsSignBurnerEvmOp).not.toHaveBeenCalled();
      expect(submitRelayFn).not.toHaveBeenCalled();

      // Deduct-mode quote stall + authorization/batch signing stall also abort before signing or /v1/relay.
      let releaseQuote!: () => void;
      const quoteSignals: Array<AbortSignal | undefined> = [];
      const deductAdapter = buildUsdcxCctpArbitrumAdapter({
        signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
        exchangeClient: {} as PerpsExchangeClient,
        fetchCctpQuote: jest.fn(async () => ({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n })),
        fetchRelayAccount: jest.fn(async () => ({
          address: BURNER,
          mode: 'deduct' as const,
          executor: EXECUTOR,
          feeRecipient: EXECUTOR,
          needsAuthorization: true,
          authorizationNonce: 0,
          salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
          sequence: 0n,
          feeTokens: [ARB_USDC],
          allowedTargets: null,
          relayerFunded: null,
          balances: [{ token: ARB_USDC, balance: parseUnits('60', 6) }]
        })) as never,
        fetchRelayQuote: jest.fn((_c, _a, _f, _calls, _r, signal?: AbortSignal) => {
          quoteSignals.push(signal);
          return new Promise(resolve => {
            releaseQuote = () =>
              resolve({
                chainId: 42161,
                token: ARB_USDC,
                recipient: EXECUTOR,
                fee: 25_000n,
                gas: 100_000n,
                sequence: 0n,
                validUntil: Math.floor(Date.now() / 1000) + 600,
                signature: '0x55' as Hex
              });
          });
        }) as never,
        submitRelayFn: submitRelayFn as never,
        transferStore: { add: async () => {}, update: async () => {}, listNonTerminalByBurner: async () => [] }
      });

      const deductPoll = deductAdapter.pollTransferStatus(pollRow, snap);
      await Promise.all([expect(deductPoll).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(60_050)]);
      expect(quoteSignals[0]?.aborted).toBe(true);
      releaseQuote();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(perpsSignBurnerEvmOp).not.toHaveBeenCalled();
      expect(submitRelayFn).not.toHaveBeenCalled();

      // Deduct clamp retry (attempt 2 readRelayQuote) also forwards and observes timeout AbortSignal.
      let releaseClampQuote!: () => void;
      const clampSignals: Array<AbortSignal | undefined> = [];
      let clampCalls = 0;
      const clampAdapter = buildUsdcxCctpArbitrumAdapter({
        signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
        exchangeClient: {} as PerpsExchangeClient,
        fetchCctpQuote: jest.fn(async () => ({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n })),
        fetchRelayAccount: jest.fn(async () => ({
          address: BURNER,
          mode: 'deduct' as const,
          executor: EXECUTOR,
          feeRecipient: EXECUTOR,
          needsAuthorization: false,
          authorizationNonce: 0,
          salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
          sequence: 0n,
          feeTokens: [ARB_USDC],
          allowedTargets: null,
          relayerFunded: null,
          balances: [{ token: ARB_USDC, balance: parseUnits('50', 6) }]
        })) as never,
        fetchRelayQuote: jest.fn((_c, _a, _f, _calls, _r, signal?: AbortSignal) => {
          clampCalls += 1;
          clampSignals.push(signal);
          if (clampCalls === 1) {
            return Promise.resolve({
              chainId: 42161,
              token: ARB_USDC,
              recipient: EXECUTOR,
              fee: 25_000n,
              gas: 100_000n,
              sequence: 0n,
              validUntil: Math.floor(Date.now() / 1000) + 600,
              signature: '0x55' as Hex
            });
          }
          return new Promise(resolve => {
            releaseClampQuote = () =>
              resolve({
                chainId: 42161,
                token: ARB_USDC,
                recipient: EXECUTOR,
                fee: 25_000n,
                gas: 100_000n,
                sequence: 0n,
                validUntil: Math.floor(Date.now() / 1000) + 600,
                signature: '0x55' as Hex
              });
          });
        }) as never,
        submitRelayFn: submitRelayFn as never,
        transferStore: { add: async () => {}, update: async () => {}, listNonTerminalByBurner: async () => [] }
      });
      const clampPoll = clampAdapter.pollTransferStatus(pollRow, snap);
      await Promise.all([expect(clampPoll).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(60_050)]);
      expect(clampSignals).toHaveLength(2);
      expect(clampSignals[1]?.aborted).toBe(true);
      releaseClampQuote();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(perpsSignBurnerEvmOp).not.toHaveBeenCalled();

      // Batch-signing stall in relayArbitrumBatch passes signal to postRelay and aborts before submitRelayFn.
      let releaseBatchSign!: () => void;
      const slowBatchSigner = jest.fn(
        () =>
          new Promise<{ op: 'batch'; signature: Hex }>(resolve => {
            releaseBatchSign = () => resolve({ op: 'batch', signature: `0x${'77'.repeat(65)}` as Hex });
          })
      );
      const relayBatchSignalSpy = jest.fn(async (_sub, _relay, signal?: AbortSignal) => {
        if (signal?.aborted) throw new Error('aborted');
        return { id: `0x${'88'.repeat(32)}` as Hex, state: 'pending' as const };
      });
      const postSignalAdapter = buildUsdcxCctpArbitrumAdapter({
        signer: { perpsSignBurnerEvmOp: slowBatchSigner } as unknown as PerpsSignerPort,
        exchangeClient: {} as PerpsExchangeClient,
        fetchCctpQuote: jest.fn(async () => ({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n })),
        fetchRelayAccount: jest.fn(async () => ({
          address: BURNER,
          mode: 'sponsor' as const,
          executor: EXECUTOR,
          feeRecipient: null,
          needsAuthorization: false,
          authorizationNonce: 0,
          salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
          sequence: 0n,
          feeTokens: [],
          allowedTargets: null,
          relayerFunded: null,
          balances: [{ token: ARB_USDC, balance: parseUnits('50', 6) }]
        })) as never,
        submitRelayFn: relayBatchSignalSpy as never,
        transferStore: { add: async () => {}, update: async () => {}, listNonTerminalByBurner: async () => [] }
      });
      const batchAbortPoll = postSignalAdapter.pollTransferStatus(pollRow, snap);
      await Promise.all([expect(batchAbortPoll).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(60_050)]);
      releaseBatchSign();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(relayBatchSignalSpy).not.toHaveBeenCalled();

      // executeDeposit stalling during estimateBurnFee aborts before saving pending row or initiateBurn;
      // stalling during transferStore.add marks pending row failed and aborts before initiateBurn.
      // executeWithdraw stalling during transferStore.add marks pending row failed and never calls withdraw3.
      let releaseBurnFee!: () => void;
      let releaseStoreAdd!: () => void;
      const savedRows: IPerpsTransfer[] = [];
      const initiateBurn = jest.fn(async () => 'tx-should-not-run');
      const withdraw3 = jest.fn(async () => ({ status: 'ok' }));
      const execAdapter = buildUsdcxCctpArbitrumAdapter({
        estimateBurnFee: jest.fn(
          () =>
            new Promise<{ outcome: 'measured'; faucetId: string; reserve: bigint; scope: 'public' }>(resolve => {
              releaseBurnFee = () =>
                resolve({ outcome: 'measured', faucetId: FAUCET_ID, reserve: 1000n, scope: 'public' });
            })
        ),
        initiateBurn,
        getUsdcxFaucetId: () => FAUCET_ID,
        signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
        exchangeClient: { withdraw3 } as unknown as PerpsExchangeClient,
        transferStore: {
          add: async row => {
            savedRows.push({ ...row });
          },
          update: async (id, patch) => {
            const idx = savedRows.findIndex(r => r.id === id);
            if (idx >= 0) savedRows[idx] = { ...savedRows[idx]!, ...patch };
          },
          listNonTerminalByBurner: async () => []
        }
      });

      const slowDep = execAdapter.executeDeposit({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '50',
        slippageBps: 50
      });
      await Promise.all([expect(slowDep).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
      releaseBurnFee();
      await jest.advanceTimersByTimeAsync(10);
      expect(savedRows).toHaveLength(0);
      expect(initiateBurn).not.toHaveBeenCalled();

      const fastFeeAdapter = buildUsdcxCctpArbitrumAdapter({
        estimateBurnFee: jest.fn(async () => ({
          outcome: 'measured' as const,
          faucetId: FAUCET_ID,
          reserve: 1000n,
          scope: 'public' as const
        })),
        initiateBurn,
        getUsdcxFaucetId: () => FAUCET_ID,
        signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
        exchangeClient: { withdraw3 } as unknown as PerpsExchangeClient,
        transferStore: {
          add: async row => {
            savedRows.push({ ...row });
            await new Promise<void>(resolve => {
              releaseStoreAdd = resolve;
            });
          },
          update: async (id, patch) => {
            const idx = savedRows.findIndex(r => r.id === id);
            if (idx >= 0) savedRows[idx] = { ...savedRows[idx]!, ...patch };
          },
          listNonTerminalByBurner: async () => []
        }
      });
      const slowDepAdd = fastFeeAdapter.executeDeposit({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '50',
        slippageBps: 50
      });
      await Promise.all([expect(slowDepAdd).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
      releaseStoreAdd();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(initiateBurn).not.toHaveBeenCalled();
      expect(savedRows[0]!.status).toBe('failed');

      // Forwarding signal into initiateBurn aborts mid-flight burns at 15s, marks pending row failed, and releases the lock.
      let capturedBurnSignal: AbortSignal | undefined;
      const hangRows: IPerpsTransfer[] = [];
      const hangBurnAdapter = buildUsdcxCctpArbitrumAdapter({
        estimateBurnFee: jest.fn(async () => ({
          outcome: 'measured' as const,
          faucetId: FAUCET_ID,
          reserve: 1000n,
          scope: 'public' as const
        })),
        initiateBurn: jest.fn(
          input =>
            new Promise<string>((_resolve, reject) => {
              capturedBurnSignal = (input as { signal?: AbortSignal }).signal;
              capturedBurnSignal?.addEventListener('abort', () => reject(new Error('burn aborted')), { once: true });
            })
        ),
        getUsdcxFaucetId: () => FAUCET_ID,
        signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
        exchangeClient: { withdraw3 } as unknown as PerpsExchangeClient,
        transferStore: {
          add: async row => {
            hangRows.push({ ...row });
          },
          update: async (id, patch) => {
            const idx = hangRows.findIndex(r => r.id === id);
            if (idx >= 0) hangRows[idx] = { ...hangRows[idx]!, ...patch };
          },
          listNonTerminalByBurner: async () =>
            hangRows.filter(r => r.status !== 'completed' && r.status !== 'failed' && r.status !== 'refunded')
        }
      });
      const slowBurnDep = hangBurnAdapter.executeDeposit({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '50',
        slippageBps: 50
      });
      await Promise.all([expect(slowBurnDep).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(capturedBurnSignal).toBeDefined();
      expect(capturedBurnSignal?.aborted).toBe(true);
      expect(hangRows[0]!.status).toBe('failed');

      // A hung estimateBurnFee on one executeDeposit must also release perps-relay:<burner> immediately on timeout.
      const danglingFeeAdapter = buildUsdcxCctpArbitrumAdapter({
        estimateBurnFee: jest.fn(() => new Promise<never>(() => undefined)),
        initiateBurn: jest.fn(async () => 'tx-after-timeout'),
        getUsdcxFaucetId: () => FAUCET_ID,
        signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
        exchangeClient: { withdraw3 } as unknown as PerpsExchangeClient,
        transferStore: {
          add: async () => undefined,
          update: async () => undefined,
          listNonTerminalByBurner: async () => []
        }
      });
      const danglingDep = danglingFeeAdapter.executeDeposit({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '50',
        slippageBps: 50
      });
      await Promise.all([expect(danglingDep).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
      for (let i = 0; i < 4; i += 1) {
        await Promise.resolve();
      }
      // Lock was released immediately on abort rather than hanging until the 15s wait expires on a subsequent operation.
      const quickLock = withPerpsMutex(`perps-relay:${BURNER.toLowerCase()}`, async () => 'lock-free', 100);
      await expect(quickLock).resolves.toBe('lock-free');

      const slowWd = fastFeeAdapter.executeWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '10',
        slippageBps: 50,
        credential: 'pw'
      });
      await Promise.all([expect(slowWd).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
      releaseStoreAdd();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(withdraw3).not.toHaveBeenCalled();
      expect(savedRows[1]!.status).toBe('failed');

      // Interactive credential === undefined withdrawal gets 90s lock budget (survives 20s delay, aborts at 90s).
      let releaseBioWd!: () => void;
      const bioWithdraw3 = jest.fn(
        () =>
          new Promise(resolve => {
            releaseBioWd = () => resolve({ status: 'ok' });
          })
      );
      const bioRows: IPerpsTransfer[] = [];
      const bioAdapter = buildUsdcxCctpArbitrumAdapter({
        getUsdcxFaucetId: () => FAUCET_ID,
        signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
        exchangeClient: { withdraw3: bioWithdraw3 } as unknown as PerpsExchangeClient,
        transferStore: {
          add: async row => {
            bioRows.push({ ...row });
          },
          update: async (id, patch) => {
            const idx = bioRows.findIndex(r => r.id === id);
            if (idx >= 0) bioRows[idx] = { ...bioRows[idx]!, ...patch };
          },
          listNonTerminalByBurner: async () => []
        }
      });
      const bioWd = bioAdapter.executeWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '10',
        slippageBps: 50
      });
      let bioFailed = false;
      void bioWd.catch(() => {
        bioFailed = true;
      });
      await jest.advanceTimersByTimeAsync(20_000);
      expect(bioFailed).toBe(false);
      releaseBioWd();
      await expect(bioWd).resolves.toMatchObject({ transfer: { status: 'submitted' } });

      // Pre-dispatch abort inside withdraw3 throws non-ambiguous UNKNOWN PerpsError -> marks pre-persisted row failed cleanly.
      const failWithdraw3 = jest.fn(async () => {
        throw new PerpsError('UNKNOWN', 'perpsErrorUnknown', 'Mutex aborted before POST', false);
      });
      const preAbortRows: IPerpsTransfer[] = [];
      const preAbortAdapter = buildUsdcxCctpArbitrumAdapter({
        getUsdcxFaucetId: () => FAUCET_ID,
        signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
        exchangeClient: { withdraw3: failWithdraw3 } as unknown as PerpsExchangeClient,
        transferStore: {
          add: async row => {
            preAbortRows.push({ ...row });
          },
          update: async (id, patch) => {
            const idx = preAbortRows.findIndex(r => r.id === id);
            if (idx >= 0) preAbortRows[idx] = { ...preAbortRows[idx]!, ...patch };
          },
          listNonTerminalByBurner: async () => []
        }
      });
      await expect(
        preAbortAdapter.executeWithdraw({
          snapshot: snap,
          accountPublicKey: MIDEN_ACC,
          burnerIndex: 0,
          burnerAddress: BURNER,
          amountUsd: '10',
          slippageBps: 50,
          credential: 'pw'
        })
      ).rejects.toThrow('Mutex aborted before POST');
      expect(preAbortRows[0]!.status).toBe('failed');

      // pollTransferStatus propagates outer AbortSignal into read-only relay polling (default fetchRelayJob, settling, restored) and relayArbitrumBatch.
      const relaySignals: Array<AbortSignal | undefined> = [];
      mockFetchRelayJob.mockImplementationOnce(async (_q, opts?: { baseUrl: string; signal?: AbortSignal }) => {
        relaySignals.push(opts?.signal);
        outerRestoredAbort.abort('restored poll stopped');
        return { id: `0x${'66'.repeat(32)}` as Hex, state: 'pending' as const };
      });
      const defaultJobAdapter = buildUsdcxCctpArbitrumAdapter({
        signer: { perpsSignBurnerEvmOp: jest.fn() } as unknown as PerpsSignerPort,
        exchangeClient: {} as PerpsExchangeClient,
        transferStore: { add: async () => {}, update: async () => {}, listNonTerminalByBurner: async () => [] }
      });
      const outerRestoredAbort = new AbortController();
      await expect(
        defaultJobAdapter.pollTransferStatus(
          {
            ...pollRow,
            status: 'restored',
            restoredFromBackup: true,
            externalId: `0x${'66'.repeat(32)}` as Hex
          },
          snap,
          { signal: outerRestoredAbort.signal }
        )
      ).rejects.toThrow('restored poll stopped');
      expect(relaySignals[0]).toBe(outerRestoredAbort.signal);

      const fetchRelayJobFn = jest.fn(async (_q, _r, sig?: AbortSignal) => {
        relaySignals.push(sig);
        outerJobAbort.abort('relay poll stopped');
        return { id: `0x${'55'.repeat(32)}` as Hex, state: 'succeeded' as const };
      });
      const outerAccountSignals: Array<AbortSignal | undefined> = [];
      const outerRelayAccount = jest.fn(async (_c, _a, _t, _r, sig?: AbortSignal) => {
        outerAccountSignals.push(sig);
        outerBatchAbort.abort('batch stopped during balance check');
        return {
          address: BURNER,
          mode: 'sponsor' as const,
          executor: EXECUTOR,
          feeRecipient: null,
          needsAuthorization: false,
          authorizationNonce: 0,
          salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
          sequence: 0n,
          feeTokens: [],
          allowedTargets: null,
          relayerFunded: null,
          balances: [{ token: ARB_USDC, balance: parseUnits('50', 6) }]
        };
      });
      const outerSignBatch = jest.fn();
      const outerSubmitRelay = jest.fn();
      const pollSignalAdapter = buildUsdcxCctpArbitrumAdapter({
        signer: { perpsSignBurnerEvmOp: outerSignBatch } as unknown as PerpsSignerPort,
        exchangeClient: {} as PerpsExchangeClient,
        fetchCctpQuote: jest.fn(async () => ({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n })),
        fetchRelayJobFn: fetchRelayJobFn as never,
        fetchRelayAccount: outerRelayAccount as never,
        submitRelayFn: outerSubmitRelay as never,
        transferStore: { add: async () => {}, update: async () => {}, listNonTerminalByBurner: async () => [] }
      });

      const outerJobAbort = new AbortController();
      await expect(
        pollSignalAdapter.pollTransferStatus(
          {
            ...pollRow,
            status: 'settling',
            externalId: `0x${'55'.repeat(32)}` as Hex
          },
          snap,
          { signal: outerJobAbort.signal }
        )
      ).rejects.toThrow('relay poll stopped');
      expect(relaySignals[1]).toBe(outerJobAbort.signal);

      const outerBatchAbort = new AbortController();
      await expect(
        pollSignalAdapter.pollTransferStatus(pollRow, snap, { signal: outerBatchAbort.signal })
      ).rejects.toThrow('batch stopped during balance check');
      expect(outerAccountSignals[0]?.aborted).toBe(true);
      expect(outerSignBatch).not.toHaveBeenCalled();
      expect(outerSubmitRelay).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('refunds landed Arbitrum USDC to Miden under closeOnly:true on non-restored CCTP deposits and transitions terminally', async () => {
    const recipientHex = '0x000000000000000000000000000000008da911727d5b53916f2c221c00c09100' as Hex;
    const closeOnlySnapshotGeo = {
      state: 'ready' as const,
      network: 'mainnet' as const,
      version: 1,
      allowed: { wallet: true, earn: true, swap: true, perps: false, predictions: false }
    };
    const closeOnlySnap = makeSnapshot({ relayDeposit: false });
    closeOnlySnap.geo = closeOnlySnapshotGeo;

    const signedBatches: unknown[] = [];
    const perpsSignBurnerEvmOp = jest.fn(async (_acc: string, _idx: number, req: unknown) => {
      if ((req as { op?: string }).op === 'batch') {
        signedBatches.push(req);
        return { op: 'batch' as const, signature: `0x${'77'.repeat(65)}` as Hex };
      }
      return {
        op: 'authorization' as const,
        authorization: {
          chainId: 42161,
          address: CALIBUR,
          nonce: 0,
          r: `0x${'11'.repeat(32)}`,
          s: `0x${'22'.repeat(32)}`,
          yParity: 0
        }
      };
    });

    let relayState: 'succeeded' | 'pending' = 'succeeded';
    const submitRelayFn = jest.fn(async () => ({
      id: `0x${'99'.repeat(32)}` as Hex,
      state: relayState
    }));
    const fetchRelayJobFn = jest.fn(async (q: { id: Hex }) => ({
      id: q.id,
      state: 'succeeded' as const,
      txHash: `0x${'aa'.repeat(32)}` as Hex
    }));
    const fetchCctpQuote = jest.fn(async () => ({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n }));

    const fetchRelayAccount = jest
      .fn()
      .mockResolvedValueOnce({
        address: BURNER,
        mode: 'sponsor',
        executor: EXECUTOR,
        feeRecipient: null,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
        sequence: 0n,
        feeTokens: [],
        allowedTargets: null,
        relayerFunded: null,
        // 49.95 USDC landed on Arbitrum (within 50bps tolerance of $50 deposit).
        balances: [{ token: ARB_USDC, balance: parseUnits('49.95', 6) }]
      })
      .mockResolvedValue({
        address: BURNER,
        mode: 'sponsor',
        executor: EXECUTOR,
        feeRecipient: null,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
        sequence: 0n,
        feeTokens: [],
        allowedTargets: null,
        relayerFunded: null,
        // 50.02 USDC on Arbitrum exceeds requested $50 deposit so availableUnits preserves fee headroom without clamping.
        balances: [{ token: ARB_USDC, balance: parseUnits('50.02', 6) }]
      });

    const adapter = buildUsdcxCctpArbitrumAdapter({
      signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
      exchangeClient: {} as PerpsExchangeClient,
      fetchCctpQuote: fetchCctpQuote as never,
      fetchRelayAccount: fetchRelayAccount as never,
      submitRelayFn: submitRelayFn as never,
      fetchRelayJobFn: fetchRelayJobFn as never,
      transferStore: { add: async () => {}, update: async () => {}, listNonTerminalByBurner: async () => [] }
    });

    const submittedDeposit: IPerpsTransfer = {
      id: 'cctp-closeonly-refund',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'usdcx-cctp',
      status: 'submitted',
      amountUsd: '50',
      feeUsd: '0.025',
      expectedNetUsd: '48.975',
      createdAt: 1,
      updatedAt: 1
    };

    // 1. Immediate succeeded refund checks deposit arrival bounds without deducting activation/withdraw3 fees.
    const pollRefund = await adapter.pollTransferStatus(submittedDeposit, closeOnlySnap, { closeOnly: true });
    expect(pollRefund.status).toBe('refunded');
    expect(fetchCctpQuote).toHaveBeenCalledWith(expect.objectContaining({ amount: parseUnits('49.95', 6) - 20_000n }));
    expect(signedBatches).toHaveLength(1);
    const cctpCfg = closeOnlySnap.config!.perps!.funding!.cctp!;
    expect(
      planPerpsBurnerEvmSignature(signedBatches[0], {
        burnerAddress: BURNER,
        cctpConfig: cctpCfg,
        relayConfig: RELAY_CFG,
        nowSeconds: Math.floor(Date.now() / 1000),
        closeOnly: true,
        withdrawTarget: {
          executorDomain: 0,
          midenDomain: 100,
          executor: EXECUTOR,
          handler: HANDLER,
          xReserve: EXECUTOR,
          usdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
          expectedMidenRecipient: recipientHex
        }
      }).op
    ).toBe('batch');

    // 2. Pending refund transitions settling -> refunded on follow-up read-only poll, uses full balance headroom (50 USDC un-clamped), while pre-existing settling still completes.
    relayState = 'pending';
    fetchCctpQuote.mockClear();
    const settlingRefund = await adapter.pollTransferStatus(submittedDeposit, closeOnlySnap, { closeOnly: true });
    expect(settlingRefund.status).toBe('settling');
    expect(settlingRefund.externalId).toBe(`0x${'99'.repeat(32)}`);
    expect(settlingRefund.errorMessage).toBe('Returning Arbitrum USDC to Miden (Close-Only mode)');
    expect(fetchCctpQuote).toHaveBeenCalledTimes(1);
    expect(fetchCctpQuote).toHaveBeenCalledWith(expect.objectContaining({ amount: parseUnits('50', 6) }));

    const completedRefund = await adapter.pollTransferStatus(
      {
        ...submittedDeposit,
        status: 'settling',
        externalId: settlingRefund.externalId,
        errorMessage: settlingRefund.errorMessage
      },
      closeOnlySnap,
      { closeOnly: true }
    );
    expect(completedRefund.status).toBe('refunded');

    // Flipping closeOnly back to false while settling must still settle as 'refunded', never misclassifying a refund as 'completed'.
    const completedRefundAfterFlip = await adapter.pollTransferStatus(
      {
        ...submittedDeposit,
        status: 'settling',
        externalId: settlingRefund.externalId,
        errorMessage: settlingRefund.errorMessage
      },
      makeSnapshot({ relayDeposit: true }),
      { closeOnly: false }
    );
    expect(completedRefundAfterFlip.status).toBe('refunded');

    const preExistingSettling = await adapter.pollTransferStatus(
      {
        ...submittedDeposit,
        id: 'pre-existing-settling',
        status: 'settling',
        externalId: `0x${'44'.repeat(32)}` as Hex
      },
      closeOnlySnap,
      { closeOnly: true }
    );
    expect(preExistingSettling.status).toBe('completed');

    // 3. Restored deposit stays read-only under closeOnly:true.
    const restoredCountBefore = submitRelayFn.mock.calls.length;
    const restoredPoll = await adapter.pollTransferStatus(
      {
        ...submittedDeposit,
        id: 'restored-deposit',
        status: 'restored',
        restoredFromBackup: true
      },
      closeOnlySnap,
      { closeOnly: true }
    );
    expect(restoredPoll.status).toBe('restored');
    expect(submitRelayFn).toHaveBeenCalledTimes(restoredCountBefore);

    // 4. Missing executor config (empty supportedEvmChains or missing arbitrum.bridges) fails closed with deterministic failed status.
    const noExecSnap = makeSnapshot({ relayDeposit: false });
    noExecSnap.geo = closeOnlySnapshotGeo;
    delete (noExecSnap.config as { supportedEvmChains?: Record<string, unknown> }).supportedEvmChains;
    const missingExecRes = await adapter.pollTransferStatus(submittedDeposit, noExecSnap, { closeOnly: true });
    expect(missingExecRes.status).toBe('failed');
    expect(missingExecRes.errorMessage).toBe('Missing Arbitrum xReserve executor config for withdrawal');

    const partialArbSnap = makeSnapshot({ relayDeposit: false });
    partialArbSnap.geo = closeOnlySnapshotGeo;
    (partialArbSnap.config as { supportedEvmChains: Record<string, unknown> }).supportedEvmChains.arbitrum = {
      chainId: 42161
    };
    const missingArbBridgesRes = await adapter.pollTransferStatus(submittedDeposit, partialArbSnap, {
      closeOnly: true
    });
    expect(missingArbBridgesRes.status).toBe('failed');
    expect(missingArbBridgesRes.errorMessage).toBe('Missing Arbitrum xReserve executor config for withdrawal');
  });

  it('marks RATE_LIMITED withdraw3 failed immediately and reconciles or expires unconfirmed pending withdrawals via ledger/TTL', async () => {
    const snap = makeSnapshot();
    const rows: IPerpsTransfer[] = [];
    let nowMs = 1_700_000_000_000;
    const withdraw3 = jest.fn();
    const fetchRelayAccount = jest.fn(async () => ({
      address: BURNER,
      mode: 'sponsor' as const,
      executor: EXECUTOR,
      feeRecipient: null,
      needsAuthorization: false,
      authorizationNonce: 0,
      salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
      sequence: 0n,
      feeTokens: [],
      allowedTargets: null,
      relayerFunded: null,
      balances: []
    }));
    const fetchUserNonFundingLedgerUpdates = jest.fn();

    const adapter = buildUsdcxCctpArbitrumAdapter({
      signer: {} as PerpsSignerPort,
      exchangeClient: { withdraw3 } as unknown as PerpsExchangeClient,
      infoClient: { fetchUserNonFundingLedgerUpdates } as unknown as PerpsInfoClient,
      fetchRelayAccount: fetchRelayAccount as never,
      getNow: () => nowMs,
      transferStore: {
        add: async r => {
          rows.push({ ...r });
        },
        update: async (id, patch) => {
          const idx = rows.findIndex(r => r.id === id);
          if (idx >= 0) rows[idx] = { ...rows[idx]!, ...patch };
        },
        listNonTerminalByBurner: async (accountId, burnerAddress) =>
          rows.filter(
            r =>
              r.accountId === accountId &&
              r.burnerAddress.toLowerCase() === burnerAddress.toLowerCase() &&
              r.rail === 'usdcx-cctp' &&
              r.status !== 'completed' &&
              r.status !== 'failed' &&
              r.status !== 'refunded' &&
              r.status !== 'restored'
          )
      }
    });

    // 1. HTTP 429 RATE_LIMITED marks row failed immediately and does NOT brick subsequent withdrawals.
    withdraw3.mockRejectedValueOnce(new PerpsError('RATE_LIMITED', 'perpsErrorRateLimited', 'HTTP 429', true));
    await expect(
      adapter.executeWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '10',
        slippageBps: 50
      })
    ).rejects.toThrow('HTTP 429');
    expect(rows[0]!.status).toBe('failed');

    withdraw3.mockResolvedValueOnce({ status: 'ok' });
    const unblocked = await adapter.executeWithdraw({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '10',
      slippageBps: 50
    });
    expect(unblocked.transfer.status).toBe('submitted');
    rows[1]!.status = 'completed';

    // 2. Post-fetch NETWORK leaves pending; matching ledger promotes to submitted; absent ledger fails after 120s.
    nowMs = 1_700_000_000_000;
    withdraw3.mockRejectedValueOnce(new PerpsError('NETWORK', 'perpsErrorNetwork', 'socket timeout', true));
    await expect(
      adapter.executeWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '10',
        slippageBps: 50
      })
    ).rejects.toThrow('socket timeout');
    expect(rows[2]!.status).toBe('pending');

    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([
      { time: nowMs, hash: '0xhl', delta: { type: 'withdraw', usdc: '10.0', fee: '1' } }
    ]);
    await expect(adapter.pollTransferStatus(rows[2]!, snap)).resolves.toMatchObject({ status: 'submitted' });

    nowMs = rows[2]!.createdAt + 119_000;
    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([]);
    await expect(adapter.pollTransferStatus(rows[2]!, snap)).resolves.toEqual({ status: 'pending' });

    const abort = new DOMException('ledger request was cancelled', 'AbortError');
    fetchUserNonFundingLedgerUpdates.mockRejectedValueOnce(abort);
    await expect(adapter.pollTransferStatus(rows[2]!, snap)).rejects.toBe(abort);

    nowMs = rows[2]!.createdAt + 125_000;
    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([]);
    await expect(adapter.pollTransferStatus(rows[2]!, snap)).resolves.toMatchObject({
      status: 'failed',
      errorMessage: 'Withdrawal was not confirmed on Hyperliquid'
    });

    // 3. Without infoClient (or when ledger lookup errors), unconfirmed pending withdrawal & deposit expire cleanly at 600s.
    fetchUserNonFundingLedgerUpdates.mockRejectedValueOnce(new Error('ledger unreachable'));
    nowMs = rows[2]!.createdAt + 605_000;
    await expect(adapter.pollTransferStatus(rows[2]!, snap)).resolves.toMatchObject({
      status: 'failed',
      errorMessage: 'Pending withdrawal timed out without Arbitrum settlement'
    });

    const adapterWithoutInfo = buildUsdcxCctpArbitrumAdapter({
      signer: {} as PerpsSignerPort,
      exchangeClient: { withdraw3 } as unknown as PerpsExchangeClient,
      fetchRelayAccount: fetchRelayAccount as never,
      getNow: () => nowMs
    });
    await expect(adapterWithoutInfo.pollTransferStatus(rows[2]!, snap)).resolves.toMatchObject({
      status: 'failed',
      errorMessage: 'Pending withdrawal timed out without Arbitrum settlement'
    });
    await expect(
      adapterWithoutInfo.pollTransferStatus({ ...rows[2]!, direction: 'deposit', midenTxId: undefined }, snap)
    ).resolves.toMatchObject({
      status: 'failed',
      errorMessage: 'Pending deposit timed out without Miden burn submission'
    });
  });

  it('quotes xReserve bridge fee in pure TS, scales minArrivalUnits above 0.30 USDC fees, and settles/expires stalled submitted deposits (C-57)', async () => {
    let nowMs = 1_700_000_000_000;
    let balance = parseUnits('999', 6);
    const snap = makeSnapshot();
    const xReserveSnap: BridgeConfigSnapshot = {
      ...snap,
      config: {
        ...snap.config!,
        'bridge-providers': {
          ...snap.config!['bridge-providers'],
          usdcx: {
            ...snap.config!['bridge-providers'].usdcx,
            attestationUrl: 'https://iris-api.circle.com'
          }
        }
      }
    };

    const submitRelayFn = jest.fn(async () => ({
      id: `0x${'c1'.repeat(32)}` as Hex,
      state: 'succeeded' as const,
      txHash: `0x${'d1'.repeat(32)}` as Hex
    }));
    const perpsSignBurnerEvmOp = jest.fn(async () => ({
      op: 'batch' as const,
      digest: `0x${'e1'.repeat(32)}` as Hex,
      signature: `0x${'44'.repeat(65)}` as Hex
    }));

    const rows: IPerpsTransfer[] = [];
    const quoteXReserveExit = jest.fn(async () => ({ feeUsd: '1', receivedUsd: '999' }));
    const adapter = buildUsdcxCctpArbitrumAdapter({
      exchangeClient: {} as PerpsExchangeClient,
      signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
      estimateBurnFee: jest.fn(async () => ({
        outcome: 'measured' as const,
        reserve: 0n,
        faucetId: FAUCET_ID,
        scope: 'mainnet'
      })),
      initiateBurn: jest.fn(async () => 'miden-tx-1000'),
      getUsdcxFaucetId: () => FAUCET_ID,
      quoteXReserveExit,
      fetchCctpQuote: jest.fn(async () => ({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n })),
      fetchRelayAccount: jest.fn(async () => ({
        chainId: 42161,
        address: BURNER,
        mode: 'sponsor' as const,
        executor: EXECUTOR,
        feeRecipient: null,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
        sequence: 0n,
        feeTokens: [],
        allowedTargets: null,
        relayerFunded: null,
        balances: [{ token: ARB_USDC, balance }]
      })),
      submitRelayFn: submitRelayFn as never,
      getNow: () => nowMs,
      transferStore: {
        add: async r => {
          rows.push({ ...r });
        },
        update: async (id, patch) => {
          const idx = rows.findIndex(r => r.id === id);
          if (idx >= 0) rows[idx] = { ...rows[idx]!, ...patch };
        },
        listNonTerminalByBurner: async () => []
      }
    });

    // 1. quoteDeposit & executeDeposit incorporate Circle xReserve fee into feeUsd and expectedNetUsd.
    const q = await adapter.quoteDeposit({
      snapshot: xReserveSnap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: true,
      amountUsd: '1000',
      slippageBps: 50
    });
    expect(quoteXReserveExit).toHaveBeenCalledTimes(1);
    expect(q.feeUsd).toBe('1.025');
    expect(q.estimatedNetUsd).toBe('998.975');

    const dep = await adapter.executeDeposit({
      snapshot: xReserveSnap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: true,
      amountUsd: '1000',
      slippageBps: 50
    });
    expect(dep.transfer.feeUsd).toBe('1.025');
    expect(dep.transfer.expectedNetUsd).toBe('998.975');

    // 2. Both quoted and legacy unquoted 1000 USDC deposits sweep cleanly when 999 USDC lands on Arbitrum.
    const quotedPoll = await adapter.pollTransferStatus(dep.transfer, snap);
    expect(quotedPoll.status).toBe('completed');
    const unquotedLegacyRow: IPerpsTransfer = {
      ...dep.transfer,
      id: 'dep-1000-unquoted',
      feeUsd: '0.025',
      expectedNetUsd: '999.975'
    };
    const unquotedPoll = await adapter.pollTransferStatus(unquotedLegacyRow, snap);
    expect(unquotedPoll.status).toBe('completed');
    const closeOnlyRefundPoll = await adapter.pollTransferStatus(unquotedLegacyRow, xReserveSnap, { closeOnly: true });
    expect(closeOnlyRefundPoll.status).toBe('refunded');

    // 3. Partial arrival (>= 1 USDC yet below dynamic 2% minArrivalUnits) sweeps after 10m grace rather than stranding forever;
    //    unarrived < 1 USDC submitted deposit fails cleanly after 1h TTL.
    balance = parseUnits('950', 6);
    await expect(adapter.pollTransferStatus(unquotedLegacyRow, snap)).resolves.toEqual({ status: 'submitted' });
    nowMs = unquotedLegacyRow.updatedAt + 605_000;
    await expect(adapter.pollTransferStatus(unquotedLegacyRow, snap)).resolves.toMatchObject({ status: 'completed' });

    balance = 0n;
    nowMs = unquotedLegacyRow.createdAt + 3_605_000;
    await expect(adapter.pollTransferStatus(unquotedLegacyRow, snap)).resolves.toEqual({
      status: 'failed',
      errorMessage: 'Submitted deposit timed out without Arbitrum settlement'
    });

    // 4. quoteXReserveDepositExit resolves Bech32m accounts purely in TS without SDK WASM;
    //    < $5 quote failures fail closed while >= $5 quote unavailability falls back cleanly.
    const origFetch = globalThis.fetch;
    try {
      const faucetHex = '0x179f749ee2329e317d96fe3ed5aaf9';
      const burnIntent = {
        maxFee: '1000000',
        spec: {
          version: 1,
          sourceDomain: 0,
          destinationDomain: 3,
          destinationRecipient: padHex(BURNER, { size: 32 }).toLowerCase(),
          destinationToken: padHex(ARB_USDC, { size: 32 }).toLowerCase(),
          value: '999000000',
          hookData: {
            remoteDomain: 100,
            remoteDepositor: midenAccountRefToXReserveRecipient(MIDEN_ACC).toLowerCase(),
            remoteToken: midenAccountRefToXReserveRecipient(faucetHex).toLowerCase(),
            forwardingContractAddress: `0x${'00'.repeat(32)}`,
            forwardingCalldata: '0x'
          }
        }
      };
      let batches = [{ burnIntents: [burnIntent] }];
      globalThis.fetch = jest.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({ batches })
      })) as unknown as typeof fetch;

      const quoteParams = {
        amountUnits: 1_000_000_000n,
        faucetId: faucetHex,
        midenAccount: MIDEN_ACC,
        burnerAddress: BURNER,
        destinationChainId: 42161,
        destinationUsdc: ARB_USDC,
        snapshot: xReserveSnap
      };
      await expect(
        quoteXReserveDepositExit({ ...quoteParams, snapshot: { ...xReserveSnap, config: null } })
      ).resolves.toBeNull();
      expect(globalThis.fetch).not.toHaveBeenCalled();

      const { supportedEvmChains, ...xReserveConfig } = xReserveSnap.config!;
      await expect(
        quoteXReserveDepositExit({
          ...quoteParams,
          snapshot: {
            ...xReserveSnap,
            config: { ...xReserveConfig, supportedEvmChains: { ethereum: supportedEvmChains!.ethereum! } }
          }
        })
      ).resolves.toEqual({ feeUsd: '1', receivedUsd: '999' });
      await expect(quoteXReserveDepositExit(quoteParams)).resolves.toEqual({ feeUsd: '1', receivedUsd: '999' });

      batches = [];
      await expect(quoteXReserveDepositExit(quoteParams)).rejects.toThrow('Circle withdrawal quote terms changed');
      batches = [{ burnIntents: [] }];
      await expect(quoteXReserveDepositExit(quoteParams)).rejects.toThrow('Circle withdrawal quote terms changed');
      batches = [{ burnIntents: [{ ...burnIntent, spec: { ...burnIntent.spec, value: '998000000' } }] }];
      await expect(quoteXReserveDepositExit(quoteParams)).rejects.toThrow('Circle withdrawal quote terms changed');
    } finally {
      globalThis.fetch = origFetch;
    }

    quoteXReserveExit.mockRejectedValueOnce(new Error('circle unavailable'));
    await expect(
      adapter.quoteDeposit({
        snapshot: xReserveSnap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '3',
        slippageBps: 50
      })
    ).rejects.toThrow('circle unavailable');
    quoteXReserveExit.mockRejectedValueOnce(new Error('circle unavailable'));
    await expect(
      adapter.quoteDeposit({
        snapshot: xReserveSnap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '100',
        slippageBps: 50
      })
    ).resolves.toMatchObject({ feeUsd: '0.025', estimatedNetUsd: '99.975' });
  });

  it('persists pre-dispatch externalId before postRelay so dropped/timed-out relay submissions recover even at 0n balance (C-58)', async () => {
    const snap = makeSnapshot();
    const digest = `0x${'f2'.repeat(32)}` as Hex;
    const txHash = `0x${'c2'.repeat(32)}` as Hex;
    let balance: bigint | undefined = parseUnits('50', 6);
    const rows: IPerpsTransfer[] = [
      {
        id: 'dep-predispatch-1',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'usdcx-cctp',
        status: 'submitted',
        amountUsd: '50',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000
      }
    ];
    const storeUpdate = jest.fn(async (id: string, patch: Partial<IPerpsTransfer>) => {
      const idx = rows.findIndex(r => r.id === id);
      if (idx >= 0) rows[idx] = { ...rows[idx]!, ...patch };
    });
    const perpsSignBurnerEvmOp = jest.fn(async () => ({
      op: 'batch' as const,
      digest,
      signature: `0x${'44'.repeat(65)}` as Hex
    }));
    const submitRelayFn = jest.fn(
      async (): Promise<{ id: Hex; state: 'pending' | 'succeeded' | 'reverted' | 'expired'; txHash?: Hex }> => {
        // Simulate relay accepting and spending Arbitrum USDC before HTTP response drops.
        balance = 0n;
        throw new Error('socket hangup after /v1/relay broadcast');
      }
    );
    const fetchRelayJobFn = jest.fn(
      async (): Promise<{ id: Hex; state: 'pending' | 'succeeded' | 'reverted' | 'expired'; txHash?: Hex }> => ({
        id: digest,
        state: 'succeeded',
        txHash
      })
    );

    const adapter = buildUsdcxCctpArbitrumAdapter({
      exchangeClient: {} as PerpsExchangeClient,
      signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
      fetchCctpQuote: jest.fn(async () => ({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n })),
      fetchRelayAccount: jest.fn(async () => ({
        chainId: 42161,
        address: BURNER,
        mode: 'sponsor' as const,
        executor: EXECUTOR,
        feeRecipient: null,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
        sequence: 0n,
        feeTokens: [],
        allowedTargets: null,
        relayerFunded: null,
        balances: balance === undefined ? [] : [{ token: ARB_USDC, balance }]
      })),
      submitRelayFn: submitRelayFn as never,
      fetchRelayJobFn: fetchRelayJobFn as never,
      getNow: () => 1_700_000_000_500,
      transferStore: {
        add: async () => {},
        update: storeUpdate,
        listNonTerminalByBurner: async () => []
      }
    });

    await expect(adapter.pollTransferStatus(rows[0]!, snap)).rejects.toThrow('socket hangup');
    expect(storeUpdate).toHaveBeenCalledWith('dep-predispatch-1', expect.objectContaining({ externalId: digest }));
    expect(rows[0]!.externalId).toBe(digest);
    expect(balance).toBe(0n);

    // Next poll uses pre-persisted externalId directly and resolves completed despite 0n Arbitrum balance.
    const signsBeforeRecovery = perpsSignBurnerEvmOp.mock.calls.length;
    await expect(adapter.pollTransferStatus(rows[0]!, snap)).resolves.toEqual({
      status: 'completed',
      externalId: digest,
      txHash
    });
    expect(perpsSignBurnerEvmOp).toHaveBeenCalledTimes(signsBeforeRecovery);

    const relayUnavailable = new RelayApiError('service_unavailable', 503, 'Relay is temporarily unavailable');
    fetchRelayJobFn.mockRejectedValueOnce(relayUnavailable);
    await expect(adapter.pollTransferStatus(rows[0]!, snap)).rejects.toBe(relayUnavailable);
    expect(perpsSignBurnerEvmOp).toHaveBeenCalledTimes(signsBeforeRecovery);

    // Close-Only refund pre-dispatch failure preserves CLOSE_ONLY_REFUND_NOTE and recovers as 'refunded'.
    balance = parseUnits('50', 6);
    const refundRow: IPerpsTransfer = {
      id: 'dep-predispatch-refund',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'usdcx-cctp',
      status: 'submitted',
      amountUsd: '50',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000
    };
    rows.push(refundRow);
    await expect(adapter.pollTransferStatus(rows[1]!, snap, { closeOnly: true })).rejects.toThrow('socket hangup');
    fetchRelayJobFn.mockResolvedValueOnce({ id: digest, state: 'pending', txHash });
    await expect(adapter.pollTransferStatus(rows[1]!, snap, { closeOnly: false })).resolves.toEqual({
      status: 'settling',
      externalId: digest,
      txHash,
      errorMessage: 'Returning Arbitrum USDC to Miden (Close-Only mode)'
    });
    await expect(adapter.pollTransferStatus(rows[1]!, snap, { closeOnly: false })).resolves.toEqual({
      status: 'refunded',
      externalId: digest,
      txHash
    });

    // 404 not_found when relay never recorded pre-dispatch job falls through to relayArbitrumBatch cleanly.
    balance = parseUnits('50', 6);
    fetchRelayJobFn.mockRejectedValueOnce(new RelayApiError('not_found', 404, 'missing'));
    submitRelayFn.mockResolvedValueOnce({ id: digest, state: 'succeeded', txHash });
    const rowNotStored: IPerpsTransfer = {
      ...refundRow,
      id: 'dep-404-fallback',
      externalId: digest,
      errorMessage: undefined
    };
    await expect(adapter.pollTransferStatus(rowNotStored, snap)).resolves.toEqual({
      status: 'completed',
      externalId: digest,
      txHash
    });

    // Expired/reverted pre-dispatch job fails if burner funds were spent, or re-submits if balance remains.
    balance = undefined;
    fetchRelayJobFn.mockResolvedValueOnce({ id: digest, state: 'expired', txHash });
    await expect(adapter.pollTransferStatus(rowNotStored, snap)).resolves.toEqual({
      status: 'failed',
      externalId: digest,
      txHash
    });
    balance = parseUnits('50', 6);
    fetchRelayJobFn.mockResolvedValueOnce({ id: digest, state: 'expired', txHash });
    submitRelayFn.mockResolvedValueOnce({ id: digest, state: 'succeeded', txHash });
    await expect(adapter.pollTransferStatus(rowNotStored, snap)).resolves.toEqual({
      status: 'completed',
      externalId: digest,
      txHash
    });
  });

  it('quotes live Hop-2 CCTP + relay fees in quoteWithdraw and rejects executeWithdraw before withdraw3 when fees breach MIN_CCTP_BURN_UNITS (C-59)', async () => {
    const snap = makeSnapshot();
    const rows: IPerpsTransfer[] = [];
    const withdraw3 = jest.fn(async () => ({ status: 'ok' }));
    let relayMode: 'sponsor' | 'deduct' = 'deduct';
    const fetchCctpQuote = jest.fn(async () => ({
      signedQuote: '0x1234' as Hex,
      feeTotalAmount: 400_000n // $0.40
    }));
    const fetchRelayQuote = jest.fn(async () => ({
      chainId: 42161,
      token: ARB_USDC,
      recipient: EXECUTOR,
      fee: 200_000n, // $0.20 (total Hop-2 = $0.60 > $0.50 headroom on $2.50 withdrawal)
      gas: 120_000n,
      sequence: 0n,
      validUntil: Math.floor(Date.now() / 1000) + 600,
      signature: '0x55' as Hex
    }));

    const adapter = buildUsdcxCctpArbitrumAdapter({
      exchangeClient: { withdraw3 } as unknown as PerpsExchangeClient,
      signer: {} as PerpsSignerPort,
      fetchCctpQuote,
      fetchRelayAccount: jest.fn(async () => ({
        chainId: 42161,
        address: BURNER,
        mode: relayMode,
        executor: EXECUTOR,
        feeRecipient: relayMode === 'deduct' ? EXECUTOR : null,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
        sequence: 0n,
        feeTokens: relayMode === 'deduct' ? [ARB_USDC] : [],
        allowedTargets: null,
        relayerFunded: null,
        balances: [{ token: ARB_USDC, balance: 0n }]
      })),
      fetchRelayQuote,
      transferStore: {
        add: async r => {
          rows.push({ ...r });
        },
        update: async () => {},
        listNonTerminalByBurner: async () => []
      }
    });

    // 1. $2.50 withdraw ($1.50 HyperCore net): live Hop-2 fee = $0.60 -> total fee $1.60, estimatedNetUsd $0.90;
    //    executeWithdraw must fail closed BEFORE adding pending row or invoking withdraw3.
    const liveQuote = await adapter.quoteWithdraw({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '2.5',
      slippageBps: 50
    });
    expect(liveQuote.feeUsd).toBe('1.6');
    expect(liveQuote.estimatedNetUsd).toBe('0.9');

    await expect(
      adapter.executeWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '2.5',
        slippageBps: 50
      })
    ).rejects.toThrow(/1 USDC|minimum/i);
    expect(withdraw3).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);

    // 2. Switching to sponsor relay (relayFee = 0) leaves $1.50 - $0.40 = $1.10 >= $1.00 -> succeeds and records feeUsd='1.4'.
    relayMode = 'sponsor';
    const sponsoredWd = await adapter.executeWithdraw({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '2.5',
      slippageBps: 50
    });
    expect(sponsoredWd.transfer.feeUsd).toBe('1.4');
    expect(sponsoredWd.transfer.expectedNetUsd).toBe('1.5');
    expect(withdraw3).toHaveBeenCalledTimes(1);

    // 3. Unreachable live Hop-2 quote on small (< $5 net) withdrawal fails closed cleanly,
    //    while >= $5 net falls back conservatively to 0.025 (and still rejects explicit fee breach).
    fetchCctpQuote.mockRejectedValueOnce(new Error('iris unavailable'));
    await expect(
      adapter.quoteWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '2.5',
        slippageBps: 50
      })
    ).rejects.toThrow('iris unavailable');
    fetchCctpQuote.mockRejectedValueOnce(new Error('iris unavailable'));
    await expect(
      adapter.executeWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '2.5',
        slippageBps: 50
      })
    ).rejects.toThrow('iris unavailable');
    expect(withdraw3).toHaveBeenCalledTimes(1);

    fetchCctpQuote.mockResolvedValueOnce({ signedQuote: '0x1234' as Hex, feeTotalAmount: 8_500_000n });
    await expect(
      adapter.executeWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '10',
        slippageBps: 50
      })
    ).rejects.toThrow(/1 USDC|minimum/i);
    expect(withdraw3).toHaveBeenCalledTimes(1);

    fetchCctpQuote.mockRejectedValueOnce(new Error('iris unavailable'));
    await expect(
      adapter.quoteWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '10',
        slippageBps: 50
      })
    ).resolves.toMatchObject({ feeUsd: '1.025', estimatedNetUsd: '8.975' });

    // 4. Extracted buildWithdrawHop2Calls threads AbortSignal through fetchCctp during relayArbitrumBatch.
    let releaseCctpAbort!: () => void;
    fetchCctpQuote.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseCctpAbort = () => resolve({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n });
        })
    );
    const abortCtrl = new AbortController();
    let balanceOverride: bigint | null = null;
    const prevAdapter = adapter;
    const abortAdapter = buildUsdcxCctpArbitrumAdapter({
      exchangeClient: { withdraw3 } as unknown as PerpsExchangeClient,
      signer: {} as PerpsSignerPort,
      fetchCctpQuote,
      fetchRelayAccount: jest.fn(async () => ({
        chainId: 42161,
        address: BURNER,
        mode: 'sponsor' as const,
        executor: EXECUTOR,
        feeRecipient: null,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
        sequence: 0n,
        feeTokens: [],
        allowedTargets: null,
        relayerFunded: null,
        balances: [{ token: ARB_USDC, balance: balanceOverride ?? parseUnits('10', 6) }]
      }))
    });
    void prevAdapter;
    balanceOverride = parseUnits('10', 6);
    const stalledRelayPoll = abortAdapter.pollTransferStatus(
      {
        id: 'wd-cctp-abort',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'withdraw',
        rail: 'usdcx-cctp',
        status: 'submitted',
        amountUsd: '10',
        expectedNetUsd: '9',
        createdAt: 1,
        updatedAt: 1
      },
      snap,
      { signal: abortCtrl.signal }
    );
    await new Promise(resolve => setTimeout(resolve, 10));
    abortCtrl.abort(new Error('outer cancel'));
    await expect(stalledRelayPoll).rejects.toThrow();
    releaseCctpAbort?.();
  });

  it('aborts stalled deposit fetchCctp, signBurnerOp, and listNonTerminalByBurner awaits inside withPerpsMutex without wedging perps-relay', async () => {
    const snap = makeSnapshot();
    let releaseDepositCctp!: () => void;
    let releaseSignBurner!: () => void;
    let releaseListNonTerminal!: () => void;
    let blockList = false;

    const adapter = buildUsdcxCctpArbitrumAdapter({
      exchangeClient: {
        withdraw3: jest.fn(async () => undefined)
      } as unknown as PerpsExchangeClient,
      signer: {
        perpsSignBurnerEvmOp: jest.fn(
          () =>
            new Promise(resolve => {
              releaseSignBurner = () => resolve({ op: 'batch', signature: `0x${'77'.repeat(65)}` as Hex });
            })
        )
      } as unknown as PerpsSignerPort,
      estimateBurnFee: jest.fn(async () => ({
        outcome: 'measured' as const,
        reserve: 0n,
        faucetId: FAUCET_ID,
        scope: 'mainnet'
      })),
      initiateBurn: jest.fn(async () => 'miden-tx-unused'),
      getUsdcxFaucetId: () => FAUCET_ID,
      fetchCctpQuote: jest.fn(
        () =>
          new Promise(resolve => {
            releaseDepositCctp = () => resolve({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n });
          })
      ),
      fetchRelayAccount: jest.fn(async () => ({
        chainId: 42161,
        address: BURNER,
        mode: 'sponsor' as const,
        executor: EXECUTOR,
        feeRecipient: null,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
        sequence: 0n,
        feeTokens: [],
        allowedTargets: null,
        relayerFunded: null,
        balances: [{ token: ARB_USDC, balance: parseUnits('50', 6) }]
      })),
      transferStore: {
        add: jest.fn(async () => undefined),
        update: jest.fn(async () => undefined),
        listNonTerminalByBurner: jest.fn(() =>
          blockList
            ? new Promise<IPerpsTransfer[]>(resolve => {
                releaseListNonTerminal = () => resolve([]);
              })
            : Promise.resolve([])
        )
      }
    });

    const depositRow: IPerpsTransfer = {
      id: 'dep-cctp-abort',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'usdcx-cctp',
      status: 'submitted',
      amountUsd: '50',
      createdAt: 1,
      updatedAt: 1
    };

    try {
      // 1. Stalled fetchCctp inside deposit burnBaseCalls rejects immediately on AbortSignal and frees perps-relay mutex.
      const abortCctp = new AbortController();
      const stalledDepositPoll = adapter.pollTransferStatus(depositRow, snap, { signal: abortCctp.signal });
      await new Promise(resolve => setTimeout(resolve, 10));
      abortCctp.abort(new Error('cancel deposit cctp'));
      await expect(withPerpsMutex(`perps-relay:${BURNER.toLowerCase()}`, async () => 'mutex-free-1', 50)).resolves.toBe(
        'mutex-free-1'
      );
      await expect(stalledDepositPoll).rejects.toThrow(/abort|cancel/i);
      releaseDepositCctp?.();

      // 1b. Pre-aborted signal entering deposit burnBaseCalls never invokes fetchCctpQuote.
      const fetchCctpPreAbort = jest.fn(async () => ({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n }));
      const abortBeforeCctp = new AbortController();
      const preAbortAdapter = buildUsdcxCctpArbitrumAdapter({
        exchangeClient: {} as PerpsExchangeClient,
        signer: {} as PerpsSignerPort,
        fetchCctpQuote: fetchCctpPreAbort,
        fetchRelayAccount: jest.fn(async () => {
          abortBeforeCctp.abort(new Error('abort right before burnBaseCalls'));
          return {
            chainId: 42161,
            address: BURNER,
            mode: 'sponsor' as const,
            executor: EXECUTOR,
            feeRecipient: null,
            needsAuthorization: false,
            authorizationNonce: 0,
            salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
            sequence: 0n,
            feeTokens: [],
            allowedTargets: null,
            relayerFunded: null,
            balances: [{ token: ARB_USDC, balance: parseUnits('50', 6) }]
          };
        }),
        transferStore: {
          add: async () => undefined,
          update: async () => undefined,
          listNonTerminalByBurner: async () => []
        }
      });
      await expect(
        preAbortAdapter.pollTransferStatus(depositRow, snap, { signal: abortBeforeCctp.signal })
      ).rejects.toThrow(/abort right before burnBaseCalls/i);
      expect(fetchCctpPreAbort).not.toHaveBeenCalled();

      // 2. Stalled perpsSignBurnerEvmOp inside signBurnerOp rejects immediately on AbortSignal and frees perps-relay mutex.
      const abortSign = new AbortController();
      const immediateCctpAdapter = buildUsdcxCctpArbitrumAdapter({
        exchangeClient: {} as PerpsExchangeClient,
        signer: {
          perpsSignBurnerEvmOp: jest.fn(
            () =>
              new Promise(resolve => {
                releaseSignBurner = () => resolve({ op: 'batch', signature: `0x${'77'.repeat(65)}` as Hex });
              })
          )
        } as unknown as PerpsSignerPort,
        fetchCctpQuote: jest.fn(async () => ({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n })),
        fetchRelayAccount: jest.fn(async () => ({
          chainId: 42161,
          address: BURNER,
          mode: 'sponsor' as const,
          executor: EXECUTOR,
          feeRecipient: null,
          needsAuthorization: false,
          authorizationNonce: 0,
          salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
          sequence: 0n,
          feeTokens: [],
          allowedTargets: null,
          relayerFunded: null,
          balances: [{ token: ARB_USDC, balance: parseUnits('50', 6) }]
        })),
        transferStore: {
          add: async () => undefined,
          update: async () => undefined,
          listNonTerminalByBurner: async () => []
        }
      });
      const stalledSignPoll = immediateCctpAdapter.pollTransferStatus(depositRow, snap, { signal: abortSign.signal });
      await new Promise(resolve => setTimeout(resolve, 10));
      abortSign.abort(new Error('cancel burner sign'));
      await expect(withPerpsMutex(`perps-relay:${BURNER.toLowerCase()}`, async () => 'mutex-free-2', 50)).resolves.toBe(
        'mutex-free-2'
      );
      await expect(stalledSignPoll).rejects.toThrow(/abort|cancel/i);
      releaseSignBurner?.();

      // 3. Stalled listNonTerminalByBurner inside relayArbitrumBatch, executeDeposit, and executeWithdraw releases mutex on abort/timeout.
      blockList = true;
      const abortList = new AbortController();
      const stalledListPoll = adapter.pollTransferStatus(depositRow, snap, { signal: abortList.signal });
      await new Promise(resolve => setTimeout(resolve, 10));
      abortList.abort(new Error('cancel list poll'));
      await expect(withPerpsMutex(`perps-relay:${BURNER.toLowerCase()}`, async () => 'mutex-free-3', 50)).resolves.toBe(
        'mutex-free-3'
      );
      await expect(stalledListPoll).rejects.toThrow(/abort|cancel/i);
      releaseListNonTerminal?.();

      jest.useFakeTimers();
      try {
        const execDeposit = adapter.executeDeposit({
          snapshot: snap,
          accountPublicKey: MIDEN_ACC,
          burnerIndex: 0,
          burnerAddress: BURNER,
          burnerActivated: true,
          amountUsd: '50',
          slippageBps: 50
        });
        await Promise.all([expect(execDeposit).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
        const depLockProbe = withPerpsMutex(`perps-relay:${BURNER.toLowerCase()}`, async () => 'free-after-dep', 50);
        await expect(Promise.all([depLockProbe, jest.advanceTimersByTimeAsync(50)]).then(([v]) => v)).resolves.toBe(
          'free-after-dep'
        );
        releaseListNonTerminal?.();

        const execWithdraw = adapter.executeWithdraw({
          snapshot: snap,
          accountPublicKey: MIDEN_ACC,
          burnerIndex: 0,
          burnerAddress: BURNER,
          amountUsd: '50',
          slippageBps: 50,
          credential: 'pw'
        });
        await Promise.all([expect(execWithdraw).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
        const wdLockProbe = withPerpsMutex(`perps-relay:${BURNER.toLowerCase()}`, async () => 'free-after-wd', 50);
        await expect(Promise.all([wdLockProbe, jest.advanceTimersByTimeAsync(50)]).then(([v]) => v)).resolves.toBe(
          'free-after-wd'
        );
        releaseListNonTerminal?.();
      } finally {
        jest.useRealTimers();
      }
    } finally {
      releaseDepositCctp?.();
      releaseSignBurner?.();
      releaseListNonTerminal?.();
    }
  });

  it('recovers non-restored settling rows on expired/reverted/404 relay jobs when Arbitrum USDC remains and preserves Close-Only refund direction (C-62)', async () => {
    const snap = makeSnapshot();
    const expiredJobId = `0x${'a1'.repeat(32)}` as Hex;
    const retriedJobId = `0x${'b2'.repeat(32)}` as Hex;
    const txHashOld = `0x${'c3'.repeat(32)}` as Hex;
    const txHashNew = `0x${'d4'.repeat(32)}` as Hex;
    let balance = parseUnits('50', 6);
    const signedBatches: unknown[] = [];
    const fetchRelayJobFn = jest.fn();
    const perpsSignBurnerEvmOp = jest.fn(async (_acc, _idx, req) => {
      if (req.op === 'batch') signedBatches.push(req);
      return { op: 'batch' as const, digest: retriedJobId, signature: `0x${'55'.repeat(65)}` as Hex };
    });
    const submitRelayFn = jest.fn(async () => ({
      id: retriedJobId,
      state: 'succeeded' as const,
      txHash: txHashNew
    }));
    const rows: IPerpsTransfer[] = [];

    const adapter = buildUsdcxCctpArbitrumAdapter({
      exchangeClient: {} as PerpsExchangeClient,
      signer: { perpsSignBurnerEvmOp } as unknown as PerpsSignerPort,
      fetchCctpQuote: jest.fn(async () => ({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n })),
      fetchRelayAccount: jest.fn(async () => ({
        chainId: 42161,
        address: BURNER,
        mode: 'sponsor' as const,
        executor: EXECUTOR,
        feeRecipient: null,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
        sequence: 0n,
        feeTokens: [],
        allowedTargets: null,
        relayerFunded: null,
        balances: [{ token: ARB_USDC, balance }]
      })) as never,
      submitRelayFn: submitRelayFn as never,
      fetchRelayJobFn: fetchRelayJobFn as never,
      transferStore: {
        add: async r => {
          rows.push({ ...r });
        },
        update: async (id, patch) => {
          const idx = rows.findIndex(r => r.id === id);
          if (idx >= 0) rows[idx] = { ...rows[idx]!, ...patch };
        },
        listNonTerminalByBurner: async () => []
      }
    });

    const settlingDeposit: IPerpsTransfer = {
      id: 'dep-settling-expired',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'usdcx-cctp',
      status: 'settling',
      amountUsd: '50',
      externalId: expiredJobId,
      createdAt: 1,
      updatedAt: 1
    };
    rows.push({ ...settlingDeposit });

    // 1. Expired job on non-restored settling deposit with burner balance >= 1 USDC re-relays instead of failing terminally.
    fetchRelayJobFn.mockResolvedValueOnce({ id: expiredJobId, state: 'expired', txHash: txHashOld });
    const recoveredExpired = await adapter.pollTransferStatus(settlingDeposit, snap);
    expect(recoveredExpired).toMatchObject({ status: 'completed', externalId: retriedJobId, txHash: txHashNew });
    expect(submitRelayFn).toHaveBeenCalledTimes(1);

    // 2. 404 RelayApiError not_found on non-restored settling deposit with burner balance >= 1 USDC also falls through to re-relay.
    fetchRelayJobFn.mockRejectedValueOnce(new RelayApiError('not_found', 404, 'Relay job not found'));
    const recoveredNotFound = await adapter.pollTransferStatus(settlingDeposit, snap);
    expect(recoveredNotFound).toMatchObject({ status: 'completed', externalId: retriedJobId, txHash: txHashNew });
    expect(submitRelayFn).toHaveBeenCalledTimes(2);

    // 3. Interrupted Close-Only refund settling job ('reverted') re-relays as Close-Only withdrawal refund (even if closeOnly flipped false).
    const refundSettling: IPerpsTransfer = {
      ...settlingDeposit,
      id: 'dep-settling-refund-reverted',
      errorMessage: 'Returning Arbitrum USDC to Miden (Close-Only mode)'
    };
    rows.push({ ...refundSettling });
    fetchRelayJobFn.mockResolvedValueOnce({ id: expiredJobId, state: 'reverted', txHash: txHashOld });
    const recoveredRefund = await adapter.pollTransferStatus(refundSettling, snap, { closeOnly: false });
    expect(recoveredRefund).toMatchObject({ status: 'refunded', externalId: retriedJobId, txHash: txHashNew });
    expect(submitRelayFn).toHaveBeenCalledTimes(3);
    expect(
      planPerpsBurnerEvmSignature(signedBatches[2], {
        burnerAddress: BURNER,
        cctpConfig: snap.config!.perps!.funding!.cctp!,
        relayConfig: RELAY_CFG,
        nowSeconds: Math.floor(Date.now() / 1000),
        closeOnly: true,
        withdrawTarget: {
          executorDomain: 0,
          midenDomain: 100,
          executor: EXECUTOR,
          handler: HANDLER,
          xReserve: EXECUTOR,
          usdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
          expectedMidenRecipient: midenAccountRefToXReserveRecipient(MIDEN_ACC)
        }
      }).op
    ).toBe('batch');

    // 4. Negative guard: reverted settling job with 0n balance stays terminal 'failed' without re-signing or submitting.
    balance = 0n;
    fetchRelayJobFn.mockResolvedValueOnce({ id: expiredJobId, state: 'reverted', txHash: txHashOld });
    const settledFailed = await adapter.pollTransferStatus(settlingDeposit, snap);
    expect(settledFailed).toMatchObject({ status: 'failed', externalId: expiredJobId, txHash: txHashOld });
    expect(submitRelayFn).toHaveBeenCalledTimes(3);
  });

  it('rejects >= $6 withdrawals when xReserve executor config is missing and preserves Circle quote fees if relay quote fails (C-64 / F-69)', async () => {
    const snap = makeSnapshot();
    const missingExecSnap: BridgeConfigSnapshot = {
      ...snap,
      config: {
        ...snap.config!,
        supportedEvmChains: { arbitrum: snap.config!.supportedEvmChains!.arbitrum! }
      }
    };
    const rows: IPerpsTransfer[] = [];
    const withdraw3 = jest.fn(async () => ({ status: 'ok' }));
    const fetchCctpQuote = jest.fn(async () => ({
      signedQuote: '0x1234' as Hex,
      feeTotalAmount: 8_500_000n
    }));
    const fetchRelayQuote = jest.fn(async () => {
      throw new Error('relay quote unavailable');
    });

    const adapter = buildUsdcxCctpArbitrumAdapter({
      exchangeClient: { withdraw3 } as unknown as PerpsExchangeClient,
      signer: {} as PerpsSignerPort,
      fetchCctpQuote,
      fetchRelayAccount: jest.fn(async () => ({
        chainId: 42161,
        address: BURNER,
        mode: 'deduct' as const,
        executor: EXECUTOR,
        feeRecipient: EXECUTOR,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
        sequence: 0n,
        feeTokens: [ARB_USDC],
        allowedTargets: null,
        relayerFunded: null,
        balances: [{ token: ARB_USDC, balance: 0n }]
      })),
      fetchRelayQuote,
      transferStore: {
        add: async r => {
          rows.push({ ...r });
        },
        update: async () => {},
        listNonTerminalByBurner: async () => []
      }
    });

    // 1. Missing xReserve executor config fails availability, quoteWithdraw, and executeWithdraw even for >= $6,
    //    while complete config keeps withdrawal availability enabled.
    const testnet = makeSnapshot({ isTestnet: true, arbUsdc: HYPERLIQUID_TESTNET_ARBITRUM_SEPOLIA_USDC2 });
    expect(adapter.isAvailable(testnet, 'withdraw')).toBe(true);
    expect(adapter.isAvailable(snap, 'withdraw')).toBe(true);
    expect(adapter.isAvailable(missingExecSnap, 'withdraw')).toBe(false);
    await expect(
      adapter.quoteWithdraw({
        snapshot: missingExecSnap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow(/Missing Arbitrum xReserve executor config/i);
    await expect(
      adapter.executeWithdraw({
        snapshot: missingExecSnap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow(/Missing Arbitrum xReserve executor config/i);
    expect(fetchCctpQuote).not.toHaveBeenCalled();
    expect(withdraw3).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);

    // 2. Invalid Miden recipient on >= $6 also rejects deterministically before any external quote or withdraw3.
    await expect(
      adapter.executeWithdraw({
        snapshot: snap,
        accountPublicKey: 'not-a-valid-miden-account',
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow();
    expect(fetchCctpQuote).not.toHaveBeenCalled();
    expect(withdraw3).not.toHaveBeenCalled();

    // 3. When Circle quote resolves 8_500_000n and relay quote fails transiently on $10, Circle fee is preserved.
    const partialQuote = await adapter.quoteWithdraw({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '10',
      slippageBps: 50
    });
    expect(partialQuote.feeUsd).toBe('9.525');
    expect(partialQuote.estimatedNetUsd).toBe('0.475');

    await expect(
      adapter.executeWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '10',
        slippageBps: 50
      })
    ).rejects.toThrow(/1 USDC|minimum/i);
    expect(withdraw3).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });

  it('wakes Miden transaction processor only after deposit is marked submitted and swallows wake failures', async () => {
    const snap = makeSnapshot();
    const events: string[] = [];
    const wakeTransactionProcessor = jest.fn(async () => {
      events.push('wakeTransactionProcessor');
    });
    const initiateBurn = jest.fn(async () => {
      events.push('initiateBurn');
      return 'miden-burn-wake-1';
    });
    const rows: IPerpsTransfer[] = [];

    const adapter = buildUsdcxCctpArbitrumAdapter({
      exchangeClient: {} as PerpsExchangeClient,
      signer: {} as PerpsSignerPort,
      estimateBurnFee: jest.fn(async () => ({
        outcome: 'measured' as const,
        reserve: 0n,
        faucetId: FAUCET_ID,
        scope: 'mainnet'
      })),
      initiateBurn,
      getUsdcxFaucetId: () => FAUCET_ID,
      fetchCctpQuote: jest.fn(async () => ({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n })),
      wakeTransactionProcessor,
      transferStore: {
        add: async r => {
          events.push(`add:${r.status}`);
          rows.push({ ...r });
        },
        update: async (id, patch) => {
          events.push(`update:${patch.status ?? 'patch'}:${patch.midenTxId ?? ''}`);
          const idx = rows.findIndex(r => r.id === id);
          if (idx >= 0) rows[idx] = { ...rows[idx]!, ...patch };
        },
        listNonTerminalByBurner: async () => []
      }
    });

    const ok = await adapter.executeDeposit({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: true,
      amountUsd: '25',
      slippageBps: 50
    });
    expect(ok.transfer.status).toBe('submitted');
    expect(events).toEqual([
      'add:pending',
      'initiateBurn',
      'update:submitted:miden-burn-wake-1',
      'wakeTransactionProcessor'
    ]);

    wakeTransactionProcessor.mockClear();
    initiateBurn.mockRejectedValueOnce(new Error('burn queue failed'));
    await expect(
      adapter.executeDeposit({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow('burn queue failed');
    expect(wakeTransactionProcessor).not.toHaveBeenCalled();

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      wakeTransactionProcessor.mockRejectedValueOnce(new Error('wake failed'));
      const res = await adapter.executeDeposit({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '25',
        slippageBps: 50
      });
      expect(res.transfer.status).toBe('submitted');
      expect(res.transfer.midenTxId).toBe('miden-burn-wake-1');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('forwards relayMutexTimeoutMs in executeDeposit so long burner contention avoids 15s timeout', async () => {
    jest.useFakeTimers();
    try {
      const snap = makeSnapshot();
      const rows: IPerpsTransfer[] = [];
      const core = buildCctpArbitrumAdapterCore<IPerpsTransfer, CctpPollResultBase>({
        label: 'Predictions',
        minDepositUsd: 2,
        minWithdrawUsd: 2.5,
        activationFeeUsd: 1,
        withdraw3FeeUsd: 1,
        relayMutexPrefix: 'predictions-relay',
        depositIdPrefix: 'predictions-cctp-dep',
        relayMutexTimeoutMs: 90_000,
        assertValidConfig: s =>
          normalizeValidatedCctpConfig({
            label: 'Predictions',
            isTestnet: Boolean(s.config?.perps?.isTestnet),
            cctp: s.config?.perps?.funding?.cctp,
            relay: s.config?.relay
          }),
        isDepositAvailable: () => true,
        formatDecimal: formatPerpsDecimal,
        signBurnerOp: jest.fn(),
        estimateBurnFee: jest.fn(async () => ({
          outcome: 'measured' as const,
          reserve: 100_000n,
          faucetId: FAUCET_ID,
          scope: 'mainnet'
        })),
        initiateBurn: jest.fn(async () => 'miden-burn-contended-tx'),
        getUsdcxFaucetId: () => FAUCET_ID,
        transferStore: {
          add: async r => {
            rows.push({ ...r });
          },
          update: async (id, patch) => {
            const idx = rows.findIndex(r => r.id === id);
            if (idx >= 0) rows[idx] = { ...rows[idx]!, ...patch };
          },
          listNonTerminalByBurner: async () => []
        },
        markFailedBestEffort: async () => {},
        executeWithdrawCustom: async () => {
          throw new Error('unused');
        }
      });

      const lockKey = `predictions-relay:${BURNER.toLowerCase()}`;
      const holder = withPerpsMutex(
        lockKey,
        () =>
          new Promise<void>(resolve => {
            setTimeout(resolve, 20_000);
          }),
        30_000
      );

      let depositOutcome: { ok: true; status: string; midenTxId?: string } | { ok: false; message: string } | null =
        null;
      const depositPromise = core
        .executeDeposit({
          snapshot: snap,
          accountPublicKey: MIDEN_ACC,
          burnerIndex: 0,
          burnerAddress: BURNER,
          burnerActivated: false,
          amountUsd: '25'
        })
        .then(
          res => {
            depositOutcome = { ok: true, status: res.transfer.status, midenTxId: res.transfer.midenTxId };
          },
          err => {
            depositOutcome = { ok: false, message: err instanceof Error ? err.message : String(err) };
          }
        );

      await jest.advanceTimersByTimeAsync(20_000);
      await Promise.all([holder, depositPromise]);

      expect(depositOutcome).toEqual({
        ok: true,
        status: 'submitted',
        midenTxId: 'miden-burn-contended-tx'
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe('submitted');
    } finally {
      jest.useRealTimers();
    }
  });

  it('emits clearSubstage: true only on terminal poll outcomes when emitClearSubstage is enabled', async () => {
    const baseSnap = makeSnapshot({ relayDeposit: true });
    const baseRow: IPerpsTransfer = {
      id: 'cctp-substage-row',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'usdcx-cctp',
      status: 'submitted',
      amountUsd: '50',
      feeUsd: '0.025',
      expectedNetUsd: '48.975',
      createdAt: 1_000,
      updatedAt: 1_000
    };

    let relayBalance = 0n;
    let relaySubmitState: 'succeeded' | 'pending' | 'reverted' = 'succeeded';
    let jobState: 'succeeded' | 'pending' | 'reverted' = 'succeeded';
    let useCustomSuccess = false;
    let nowMs = 1_000;

    const buildCore = (emitClearSubstage?: boolean) =>
      buildCctpArbitrumAdapterCore<IPerpsTransfer, CctpPollResultBase>({
        label: 'Predictions',
        minDepositUsd: 2,
        minWithdrawUsd: 2.5,
        activationFeeUsd: 1,
        withdraw3FeeUsd: 1,
        relayMutexPrefix: 'predictions-relay',
        depositIdPrefix: 'predictions-cctp-dep',
        emitClearSubstage,
        assertValidConfig: s =>
          normalizeValidatedCctpConfig({
            label: 'Predictions',
            isTestnet: Boolean(s.config?.perps?.isTestnet),
            cctp: s.config?.perps?.funding?.cctp,
            relay: s.config?.relay
          }),
        isDepositAvailable: () => true,
        formatDecimal: formatPerpsDecimal,
        signBurnerOp: jest.fn(async (_acc, _idx, req) =>
          req.op === 'authorization'
            ? {
                op: 'authorization' as const,
                authorization: {
                  chainId: 42161,
                  address: CALIBUR,
                  nonce: 0,
                  r: `0x${'11'.repeat(32)}` as Hex,
                  s: `0x${'22'.repeat(32)}` as Hex,
                  yParity: 0
                }
              }
            : { op: 'batch' as const, signature: `0x${'77'.repeat(65)}` as Hex }
        ),
        fetchCctpQuote: jest.fn(async () => ({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n })),
        fetchRelayAccount: jest.fn(async () => ({
          chainId: 42161,
          address: BURNER,
          mode: 'sponsor' as const,
          executor: EXECUTOR,
          feeRecipient: null,
          needsAuthorization: false,
          authorizationNonce: 0,
          salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
          sequence: 0n,
          feeTokens: [],
          allowedTargets: null,
          relayerFunded: null,
          balances: [{ token: ARB_USDC, balance: relayBalance }]
        })),
        submitRelayFn: jest.fn(async () => ({
          id: `0x${'88'.repeat(32)}` as Hex,
          state: relaySubmitState,
          txHash: `0x${'aa'.repeat(32)}` as Hex
        })),
        fetchRelayJobFn: jest.fn(async q => ({
          id: q.id,
          state: jobState,
          txHash: `0x${'bb'.repeat(32)}` as Hex
        })),
        transferStore: {
          add: async () => {},
          update: async () => {},
          listNonTerminalByBurner: async () => []
        },
        markFailedBestEffort: async () => {},
        executeWithdrawCustom: async () => {
          throw new Error('unused');
        },
        getRemoteRecipientHex: () => `0x${'00'.repeat(16)}${'12'.repeat(16)}` as Hex,
        getNow: () => nowMs,
        onRelayJobSucceeded: () => (useCustomSuccess ? { status: 'settling', substage: 'predictions_sweep' } : null)
      });

    const core = buildCore(true);

    // 1. Non-terminal pending & settling returns do NOT set clearSubstage
    relayBalance = 0n;
    const stillPending = await core.pollTransferStatus({ ...baseRow, status: 'pending', midenTxId: 'm1' }, baseSnap);
    expect(stillPending).toEqual({ status: 'pending' });

    relayBalance = parseUnits('50.02', 6);
    relaySubmitState = 'pending';
    const settlingRelay = await core.pollTransferStatus(baseRow, baseSnap);
    expect(settlingRelay.status).toBe('settling');
    expect(settlingRelay.clearSubstage).toBeUndefined();

    jobState = 'pending';
    const settlingReadOnly = await core.pollTransferStatus(
      { ...baseRow, status: 'settling', externalId: `0x${'88'.repeat(32)}` as Hex },
      baseSnap
    );
    expect(settlingReadOnly.status).toBe('settling');
    expect(settlingReadOnly.clearSubstage).toBeUndefined();

    // 2. Custom non-terminal onRelayJobSucceeded result does NOT get clearSubstage injected
    useCustomSuccess = true;
    relaySubmitState = 'succeeded';
    const customBatchRes = await core.pollTransferStatus(baseRow, baseSnap);
    expect(customBatchRes).toEqual({ status: 'settling', substage: 'predictions_sweep' });
    useCustomSuccess = false;

    // 3. Terminal outcomes from relayArbitrumBatchUnlocked emit clearSubstage: true
    const completedBatch = await core.pollTransferStatus(baseRow, baseSnap);
    expect(completedBatch.status).toBe('completed');
    expect(completedBatch.clearSubstage).toBe(true);

    const closeOnlySnap = makeSnapshot({ relayDeposit: false });
    const refundedBatch = await core.pollTransferStatus(baseRow, closeOnlySnap, { closeOnly: true });
    expect(refundedBatch.status).toBe('refunded');
    expect(refundedBatch.clearSubstage).toBe(true);

    relaySubmitState = 'reverted';
    const failedSubmitBatch = await core.pollTransferStatus(baseRow, baseSnap);
    expect(failedSubmitBatch.status).toBe('failed');
    expect(failedSubmitBatch.clearSubstage).toBe(true);

    const noExecSnap = makeSnapshot({ relayDeposit: false });
    delete (noExecSnap.config as { supportedEvmChains?: Record<string, unknown> }).supportedEvmChains;
    const missingExecBatch = await core.pollTransferStatus(baseRow, noExecSnap, { closeOnly: true });
    expect(missingExecBatch.status).toBe('failed');
    expect(missingExecBatch.clearSubstage).toBe(true);

    relayBalance = 0n;
    nowMs = baseRow.createdAt + 605_000;
    const expiredPendingBatch = await core.pollTransferStatus({ ...baseRow, status: 'pending' }, baseSnap);
    expect(expiredPendingBatch.status).toBe('failed');
    expect(expiredPendingBatch.clearSubstage).toBe(true);

    // 4. Read-only terminal outcomes preserve existing clearSubstage: true behavior
    jobState = 'succeeded';
    const readOnlyRefund = await core.pollTransferStatus(
      {
        ...baseRow,
        status: 'settling',
        externalId: `0x${'88'.repeat(32)}` as Hex,
        errorMessage: CCTP_CLOSE_ONLY_REFUND_NOTE
      },
      baseSnap
    );
    expect(readOnlyRefund.status).toBe('refunded');
    expect(readOnlyRefund.clearSubstage).toBe(true);

    // Active HyperCore substages are preserved on failed/refunded read-only polls and cleared on completed
    jobState = 'reverted';
    const readOnlyFailWithHyperCore = await core.pollTransferStatus(
      {
        ...baseRow,
        status: 'restored',
        restoredFromBackup: true,
        substage: 'awaiting-hypercore-credit',
        externalId: `0x${'88'.repeat(32)}` as Hex
      },
      baseSnap
    );
    expect(readOnlyFailWithHyperCore.status).toBe('failed');
    expect(readOnlyFailWithHyperCore.clearSubstage).toBeUndefined();

    jobState = 'succeeded';
    const readOnlyRefundWithHyperCore = await core.pollTransferStatus(
      {
        ...baseRow,
        status: 'restored',
        restoredFromBackup: true,
        substage: 'awaiting-hypercore-credit',
        externalId: `0x${'88'.repeat(32)}` as Hex,
        errorMessage: CCTP_CLOSE_ONLY_REFUND_NOTE
      },
      baseSnap
    );
    expect(readOnlyRefundWithHyperCore.status).toBe('refunded');
    expect(readOnlyRefundWithHyperCore.clearSubstage).toBeUndefined();

    const readOnlyCompleteWithHyperCore = await core.pollTransferStatus(
      {
        ...baseRow,
        status: 'restored',
        restoredFromBackup: true,
        substage: 'awaiting-hypercore-credit',
        externalId: `0x${'88'.repeat(32)}` as Hex
      },
      baseSnap
    );
    expect(readOnlyCompleteWithHyperCore.status).toBe('completed');
    expect(readOnlyCompleteWithHyperCore.clearSubstage).toBe(true);

    // 5. Omitting emitClearSubstage keeps clearSubstage unset
    const disabledCore = buildCore(false);
    relayBalance = parseUnits('50.02', 6);
    relaySubmitState = 'succeeded';
    const disabledCompleted = await disabledCore.pollTransferStatus(baseRow, baseSnap);
    expect(disabledCompleted.status).toBe('completed');
    expect(disabledCompleted.clearSubstage).toBeUndefined();
  });

  it('transitions succeeded deposit relay to awaiting-hypercore-credit, ignores pre-deposit and spotTransfer entries, completes on Perp deposit, and times out after 30m', async () => {
    let nowMs = 1_000_000;
    const jobId = `0x${'99'.repeat(32)}` as Hex;
    mockFetchRelayJob.mockResolvedValue({ id: jobId, state: 'succeeded', txHash: `0x${'aa'.repeat(32)}` });
    const updates = jest.fn<Promise<Array<{ time: number; hash: string; delta: Record<string, unknown> }>>, []>(
      async () => []
    );
    const infoClient = {
      fetchSpotClearinghouseState: jest.fn(async () => ({ balances: [], time: nowMs })),
      fetchUserNonFundingLedgerUpdates: updates
    } as unknown as PerpsInfoClient;

    const adapter = buildUsdcxCctpArbitrumAdapter({
      exchangeClient: {} as unknown as PerpsExchangeClient,
      infoClient,
      signer: {} as PerpsSignerPort,
      transferStore: {
        listNonTerminalByBurner: jest.fn(async () => []),
        add: jest.fn(),
        update: jest.fn()
      },
      getNow: () => nowMs
    });

    const snap = makeSnapshot({ isTestnet: false, relayDeposit: false });
    const row: IPerpsTransfer = {
      id: 'perps-cctp-dep-1',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'usdcx-cctp',
      status: 'settling',
      externalId: jobId,
      amountUsd: '50',
      createdAt: nowMs - 30_000,
      updatedAt: nowMs - 5_000
    };

    const afterRelay = await adapter.pollTransferStatus(row, snap);
    expect(afterRelay).toEqual({
      status: 'settling',
      substage: 'awaiting-hypercore-credit',
      sweepPendingSince: nowMs,
      externalId: jobId,
      txHash: `0x${'aa'.repeat(32)}`
    });

    const creditingRow: IPerpsTransfer = {
      ...row,
      substage: 'awaiting-hypercore-credit',
      sweepPendingSince: nowMs
    };
    const minWindow = creditingRow.createdAt;

    // Pre-deposit, missing-delta, spotTransfer-only, dust, and sub-expected entries do not complete crediting
    updates.mockResolvedValueOnce([
      { time: minWindow - 1, hash: '0xold', delta: { type: 'deposit', usdc: '50' } },
      { time: nowMs + 50, hash: '0xnodelta' } as never,
      { time: nowMs + 100, hash: '0xspot', delta: { type: 'spotTransfer', token: 'USDC', amount: '50' } },
      { time: nowMs + 200, hash: '0xdust', delta: { type: 'deposit', usdc: '0.001' } },
      { time: nowMs + 250, hash: '0xsmall', delta: { type: 'cDeposit', usdc: '1' } }
    ]);
    const stillCrediting = await adapter.pollTransferStatus(creditingRow, snap);
    expect(updates).toHaveBeenCalledWith(BURNER.toLowerCase(), minWindow, undefined, undefined);
    expect(stillCrediting).toEqual({
      status: 'settling',
      substage: 'awaiting-hypercore-credit',
      sweepPendingSince: nowMs
    });

    // Delayed observation (>60s after HyperCore deposit) still detects credit anchored at createdAt
    const delayedRow: IPerpsTransfer = {
      ...row,
      createdAt: nowMs - 180_000,
      substage: 'awaiting-hypercore-credit',
      sweepPendingSince: nowMs
    };
    updates.mockResolvedValueOnce([
      { time: nowMs - 120_000, hash: '0xdep-early', delta: { type: 'deposit', usdc: '49.9' } }
    ]);
    await expect(adapter.pollTransferStatus(delayedRow, snap)).resolves.toEqual({
      status: 'completed',
      clearSubstage: true
    });

    // Real Perp deposit above dust completes and clears substage
    updates.mockResolvedValueOnce([{ time: nowMs + 500, hash: '0xdep', delta: { type: 'deposit', usdc: '49.9' } }]);
    const completed = await adapter.pollTransferStatus(creditingRow, snap);
    expect(completed).toEqual({ status: 'completed', clearSubstage: true });

    // Legacy row without parseable expected/amount falls back to dust threshold
    updates.mockResolvedValueOnce([{ time: nowMs + 600, hash: '0xcdep', delta: { type: 'cDeposit', usdc: '0.5' } }]);
    await expect(adapter.pollTransferStatus({ ...creditingRow, amountUsd: '' }, snap)).resolves.toEqual({
      status: 'completed',
      clearSubstage: true
    });

    // 30m timeout fails while preserving HyperCore substage for UI attribution
    nowMs += 30 * 60_000;
    updates.mockResolvedValueOnce([]);
    const timedOut = await adapter.pollTransferStatus(creditingRow, snap);
    expect(timedOut).toEqual({
      status: 'failed',
      substage: 'awaiting-hypercore-credit',
      errorMessage: 'HyperCore credit timed out after 30 minutes'
    });
  });

  it('heals stale failed-Miden submitted deposit rows under burner mutex before executeDeposit or executeWithdraw while still blocking live transfers', async () => {
    const staleFailedRow: IPerpsTransfer = {
      id: 'perps-stale-failed-miden',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'usdcx-cctp',
      status: 'submitted',
      amountUsd: '20',
      midenTxId: 'miden-tx-failed',
      substage: 'awaiting-hypercore-credit',
      sweepPendingSince: 1_000,
      createdAt: 1_000,
      updatedAt: 1_000
    };
    const update = jest.fn(async () => undefined);
    const add = jest.fn(async () => undefined);
    let currentRows: IPerpsTransfer[] = [staleFailedRow];
    const listNonTerminalByBurner = jest.fn(async () => currentRows);
    const getTransactionStatus = jest.fn(async (id: string) =>
      id === 'miden-tx-failed' ? ITransactionStatus.Failed : ITransactionStatus.Queued
    );

    const adapter = buildUsdcxCctpArbitrumAdapter({
      exchangeClient: { withdraw3: jest.fn(async () => ({ status: 'ok' })) } as unknown as PerpsExchangeClient,
      signer: {} as PerpsSignerPort,
      estimateBurnFee: jest.fn(async () => ({
        outcome: 'measured' as const,
        reserve: 150_000n,
        faucetId: FAUCET_ID,
        scope: 'mainnet'
      })),
      initiateBurn: jest.fn(async () => 'miden-new-burn-1'),
      getUsdcxFaucetId: () => FAUCET_ID,
      fetchCctpQuote: jest.fn(async () => ({ signedQuote: '0x1234' as Hex, feeTotalAmount: 20_000n })),
      fetchRelayQuote: jest.fn(async () => ({
        chainId: 42161,
        token: ARB_USDC,
        recipient: EXECUTOR,
        fee: 25_000n,
        gas: 120_000n,
        sequence: 0n,
        validUntil: 1_900_000_000,
        signature: '0x55' as Hex
      })),
      getNow: () => 5_000_000,
      transferStore: { add, update, listNonTerminalByBurner, getTransactionStatus }
    });

    const dep = await adapter.executeDeposit({
      snapshot: makeSnapshot(),
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: true,
      amountUsd: '25',
      slippageBps: 50
    });
    expect(dep.transfer.midenTxId).toBe('miden-new-burn-1');
    expect(update).toHaveBeenCalledWith('perps-stale-failed-miden', {
      status: 'failed',
      errorMessage: 'Miden funding transaction failed',
      substage: undefined,
      sweepPendingSince: undefined,
      updatedAt: 5_000_000
    });

    // Rows that already have txHash, are restored, or whose Miden tx is still queued remain blocking.
    for (const liveRow of [
      { ...staleFailedRow, id: 'live-queued', midenTxId: 'miden-tx-queued' },
      { ...staleFailedRow, id: 'has-txhash', txHash: '0xabc' },
      { ...staleFailedRow, id: 'restored-flag', restoredFromBackup: true }
    ]) {
      update.mockClear();
      currentRows = [liveRow];
      await expect(
        adapter.executeDeposit({
          snapshot: makeSnapshot(),
          accountPublicKey: MIDEN_ACC,
          burnerIndex: 0,
          burnerAddress: BURNER,
          burnerActivated: true,
          amountUsd: '25',
          slippageBps: 50
        })
      ).rejects.toThrow(/Another Arbitrum CCTP transfer is already active/);
      expect(update).not.toHaveBeenCalled();
    }

    // executeWithdraw also heals a stale failed-Miden deposit row before checking exclusivity.
    currentRows = [staleFailedRow];
    await expect(
      adapter.executeWithdraw({
        snapshot: {
          ...makeSnapshot(),
          config: { ...makeSnapshot().config!, supportedEvmChains: {} }
        } as BridgeConfigSnapshot,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '10',
        slippageBps: 50
      })
    ).rejects.toThrow(/executor|Missing Arbitrum xReserve/i);
    expect(update).toHaveBeenCalledWith('perps-stale-failed-miden', {
      status: 'failed',
      errorMessage: 'Miden funding transaction failed',
      substage: undefined,
      sweepPendingSince: undefined,
      updatedAt: 5_000_000
    });
  });
});
