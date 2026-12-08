import { encodeFunctionData, erc20Abi, parseUnits, type Address, type Hex } from 'viem';

import type { IPerpsTransfer } from 'lib/miden/db/types';
import { planPerpsBurnerEvmSignature } from 'lib/miden/perps-key/sign-rules';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsSignerPort } from 'lib/perps/signing';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { RelayConfig } from 'lib/remote-config/schema';

import { buildUsdcxCctpArbitrumAdapter } from './usdcx-cctp-arbitrum-adapter';

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const MIDEN_ACC = 'mm1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqz8z9c';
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
      allowed: { wallet: true, earn: true, swap: true, perps: true }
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
      },
      getRemoteRecipientHex: () => `0x${'00'.repeat(16)}00112233445566778899aabbccddee00` as Hex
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
    expect(withdraw3).toHaveBeenCalledWith('mainnet', MIDEN_ACC, 0, BURNER, BURNER, '10', undefined);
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
          expectedMidenRecipient: `0x${'00'.repeat(16)}00112233445566778899aabbccddee00` as Hex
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
});
