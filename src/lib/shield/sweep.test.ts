/**
 * @jest-environment node
 */
import { decodeFunctionData, encodeFunctionResult, erc20Abi, parseAbi, type Address, type Hex } from 'viem';
import { base } from 'viem/chains';

import { RelayApiError, RelayMismatchError, RelayRefusedError } from 'lib/evm-relay/errors';
import { SHIELD_MAX_FEE_MICRO_USD } from 'lib/evm-relay/guards';
import type { IShieldBurner } from 'lib/miden/db/types';
import type { RelayChainConfig } from 'lib/remote-config/schema';

import { SHIELD_CANONICAL_MULTICALL3, SHIELD_CHAIN_METADATA, resolveOneClickUsdcPair } from './constants';
import {
  SHIELD_UNISWAP_V3_POSITION_MANAGERS,
  buildDefaultReturnToMidenCalls,
  estimateShieldSweepDeductFeeUsdc,
  executeBurnAndSweep,
  scanBurnerInventory
} from './sweep';

const mockGetBridgeConfigSnapshot = jest.fn(() =>
  jest.requireActual<typeof import('lib/remote-config/runtime')>('lib/remote-config/runtime').getBridgeConfigSnapshot()
);
jest.mock('lib/remote-config/runtime', () => ({
  ...jest.requireActual('lib/remote-config/runtime'),
  getBridgeConfigSnapshot: () => mockGetBridgeConfigSnapshot()
}));

const mockResolveOneClickUsdcPair = jest.fn((...args: unknown[]) =>
  (jest.requireActual<typeof import('./constants')>('./constants').resolveOneClickUsdcPair as any)(...args)
);
jest.mock('./constants', () => ({
  ...jest.requireActual('./constants'),
  resolveOneClickUsdcPair: (...args: unknown[]) => mockResolveOneClickUsdcPair(...args)
}));

const mockRequestOneClickQuote = jest.fn((...args: unknown[]) =>
  (jest.requireActual<typeof import('lib/one-click/client')>('lib/one-click/client').requestOneClickQuote as any)(
    ...args
  )
);
jest.mock('lib/one-click/client', () => ({
  ...jest.requireActual('lib/one-click/client'),
  requestOneClickQuote: (...args: unknown[]) => mockRequestOneClickQuote(...args)
}));

const mockGetUsdcxSourceChain = jest.fn((...args: unknown[]) =>
  (jest.requireActual<typeof import('lib/usdcx/constant')>('lib/usdcx/constant').getUsdcxSourceChain as any)(...args)
);
jest.mock('lib/usdcx/constant', () => ({
  ...jest.requireActual('lib/usdcx/constant'),
  getUsdcxSourceChain: (...args: unknown[]) => mockGetUsdcxSourceChain(...args)
}));

const mockUsdcxRemoteRecipientFor = jest.fn((...args: unknown[]) =>
  (
    jest.requireActual<typeof import('lib/usdcx/deposit-target')>('lib/usdcx/deposit-target')
      .usdcxRemoteRecipientFor as any
  )(...args)
);
jest.mock('lib/usdcx/deposit-target', () => ({
  ...jest.requireActual('lib/usdcx/deposit-target'),
  usdcxRemoteRecipientFor: (...args: unknown[]) => mockUsdcxRemoteRecipientFor(...args)
}));

const mockQuoteExecutorBurn = jest.fn((...args: unknown[]) =>
  (jest.requireActual<typeof import('lib/usdcx/executor')>('lib/usdcx/executor').quoteExecutorBurn as any)(...args)
);
const mockQuoteExecutorBurnForBudget = jest.fn((...args: unknown[]) =>
  (jest.requireActual<typeof import('lib/usdcx/executor')>('lib/usdcx/executor').quoteExecutorBurnForBudget as any)(
    ...args
  )
);
const mockBuildExecutorArgs = jest.fn((...args: unknown[]) =>
  (
    jest.requireActual<typeof import('lib/usdcx/executor')>('lib/usdcx/executor')
      .buildDepositForBurnWithHookAndFeesArgs as any
  )(...args)
);
jest.mock('lib/usdcx/executor', () => ({
  ...jest.requireActual('lib/usdcx/executor'),
  quoteExecutorBurn: (...args: unknown[]) => mockQuoteExecutorBurn(...args),
  quoteExecutorBurnForBudget: (...args: unknown[]) => mockQuoteExecutorBurnForBudget(...args),
  buildDepositForBurnWithHookAndFeesArgs: (...args: unknown[]) => mockBuildExecutorArgs(...args)
}));

const mockFetchCctpBurnQuote = jest.fn((...args: unknown[]) =>
  (jest.requireActual<typeof import('lib/usdcx/cctp')>('lib/usdcx/cctp').fetchCctpBurnQuote as any)(...args)
);
jest.mock('lib/usdcx/cctp', () => ({
  ...jest.requireActual('lib/usdcx/cctp'),
  fetchCctpBurnQuote: (...args: unknown[]) => mockFetchCctpBurnQuote(...args)
}));

const mockGetRelayBaseUrl = jest.fn(() =>
  jest.requireActual<typeof import('lib/evm-relay/base-url')>('lib/evm-relay/base-url').getRelayBaseUrl()
);
jest.mock('lib/evm-relay/base-url', () => ({
  ...jest.requireActual('lib/evm-relay/base-url'),
  getRelayBaseUrl: () => mockGetRelayBaseUrl()
}));

const mockGetRelayChain = jest.fn((...args: unknown[]) =>
  (jest.requireActual<typeof import('lib/remote-config/values')>('lib/remote-config/values').getRelayChain as any)(
    ...args
  )
);
jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual('lib/remote-config/values'),
  getRelayChain: (...args: unknown[]) => mockGetRelayChain(...args)
}));

const mockFetchRelayAccount = jest.fn((...args: unknown[]) =>
  (jest.requireActual<typeof import('lib/evm-relay/client')>('lib/evm-relay/client').fetchRelayAccount as any)(...args)
);
const mockFetchRelayQuote = jest.fn((...args: unknown[]) =>
  (jest.requireActual<typeof import('lib/evm-relay/client')>('lib/evm-relay/client').fetchRelayQuote as any)(...args)
);
jest.mock('lib/evm-relay/client', () => ({
  ...jest.requireActual('lib/evm-relay/client'),
  fetchRelayAccount: (...args: unknown[]) => mockFetchRelayAccount(...args),
  fetchRelayQuote: (...args: unknown[]) => mockFetchRelayQuote(...args)
}));

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const WETH = SHIELD_CHAIN_METADATA[8453]!.wrappedNative;
const MULTICALL3_ABI = parseAbi([
  'function getEthBalance(address addr) view returns (uint256 balance)',
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])'
]);

function makeBurner(): IShieldBurner {
  return {
    origin: 'https://app.uniswap.org',
    accountPublicKey: 'miden-primary',
    siteIndex: 0,
    epoch: 0,
    retry: 0,
    address: BURNER,
    mode: 'sticky',
    chainId: 8453,
    dirtyApprovals: false,
    activeApprovals: [],
    createdAt: 1_800_000_000_000,
    lastActiveAt: 1_800_000_000_000
  };
}

describe('Burner Shield Sweep & Safety Gate', () => {
  it('scans native ETH, USDC, and liquid ERC-20s via Multicall3 in a single eth_call', async () => {
    const encoded = encodeFunctionResult({
      abi: MULTICALL3_ABI,
      functionName: 'aggregate3',
      result: [
        {
          success: true,
          returnData: encodeFunctionResult({
            abi: MULTICALL3_ABI,
            functionName: 'getEthBalance',
            result: 500_000_000_000_000n
          })
        },
        {
          success: true,
          returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 4_200_000n })
        },
        {
          success: true,
          returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 1_000n })
        },
        { success: true, returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 2n }) }
      ]
    });

    const ethCall = jest.fn(async (to: Address, _data: Hex) => {
      expect(to).toBe(SHIELD_CANONICAL_MULTICALL3);
      return encoded;
    });

    const inv = await scanBurnerInventory({ chainId: 8453, burnerAddress: BURNER, ethCall });
    expect(ethCall).toHaveBeenCalledTimes(1);
    expect(inv.nativeWei).toBe(500_000_000_000_000n);
    expect(inv.usdcBalance).toBe(4_200_000n);
    expect(inv.liquidErc20s).toEqual([{ tokenAddress: WETH, symbol: 'WETH', balance: 1_000n, isWrappedNative: true }]);
    expect(inv.lpPositions).toEqual([
      {
        contractAddress: SHIELD_UNISWAP_V3_POSITION_MANAGERS[8453]!,
        description: 'Uniswap v3 LP (2)'
      }
    ]);
  });

  it('hard-blocks Burn & Sweep while NFTs or LP positions remain unless archived explicitly', async () => {
    const retireSpy = jest.fn(async () => makeBurner());
    const submitSpy = jest.fn(async () => ({
      jobId: `0x${'11'.repeat(32)}` as Hex,
      txHash: `0x${'22'.repeat(32)}` as Hex
    }));

    const blocked = await executeBurnAndSweep({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.uniswap.org',
      burner: makeBurner(),
      destinationMidenAddress: 'miden1dest',
      action: 'retire',
      inventory: {
        chainId: 8453,
        burnerAddress: BURNER,
        nativeWei: 0n,
        usdcBalance: 10_000_000n,
        liquidErc20s: [],
        nfts: [{ contractAddress: '0x7777777777777777777777777777777777777777', tokenId: '99', standard: 'erc721' }],
        lpPositions: []
      },
      deps: {
        buildReturnToMidenCalls: async () => [{ to: BURNER, value: 0n, data: '0xdeadbeef' }],
        submitSweepBatch: submitSpy,
        retireBurner: retireSpy,
        rotateBurner: async () => makeBurner()
      }
    });

    expect(blocked.status).toBe('blocked_illiquid_assets');
    expect(submitSpy).not.toHaveBeenCalled();
    expect(retireSpy).not.toHaveBeenCalled();
  });

  it('swaps liquid ERC-20s to USDC, submits atomic return batch, and retires or rotates cleanly', async () => {
    const retired = { ...makeBurner(), retiredAt: 1_800_000_005_000 };
    const rotated = { ...makeBurner(), epoch: 1, address: '0x9999999999999999999999999999999999999999' as Address };
    const submitSpy = jest.fn(async () => ({
      jobId: `0x${'11'.repeat(32)}` as Hex,
      txHash: `0x${'22'.repeat(32)}` as Hex
    }));

    const outcome = await executeBurnAndSweep({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.uniswap.org',
      burner: makeBurner(),
      destinationMidenAddress: 'miden1dest',
      action: 'rotate',
      inventory: {
        chainId: 8453,
        burnerAddress: BURNER,
        nativeWei: 0n,
        usdcBalance: 10_000_000n,
        liquidErc20s: [{ tokenAddress: WETH, symbol: 'WETH', balance: 500n, isWrappedNative: true }],
        nfts: [],
        lpPositions: []
      },
      deps: {
        quoteSwapToUsdc: async () => ({
          calls: [{ to: WETH, value: 0n, data: '0xaa' }],
          estimatedUsdcOut: 1_500_000n
        }),
        buildReturnToMidenCalls: async ({ totalUsdcAmount }) => {
          expect(totalUsdcAmount).toBe(11_485_000n);
          return [{ to: SHIELD_CHAIN_METADATA[8453]!.usdc, value: 0n, data: '0xbb' }];
        },
        submitSweepBatch: submitSpy,
        waitForSweepJob: async () => ({ status: 'succeeded' }),
        retireBurner: async () => retired,
        rotateBurner: async () => rotated
      }
    });

    expect(outcome).toEqual({
      status: 'completed',
      sweptUsdcAmount: 11_485_000n,
      sweepJobId: `0x${'11'.repeat(32)}`,
      sweepTxHash: `0x${'22'.repeat(32)}`,
      resultingBurner: rotated
    });
    expect(submitSpy).toHaveBeenCalledWith([
      { to: WETH, value: 0n, data: '0xaa' },
      { to: SHIELD_CHAIN_METADATA[8453]!.usdc, value: 0n, data: '0xbb' }
    ]);
  });

  it('refuses retiring with unswapped non-USDC tokens when no swap quote is provided unless archive override is confirmed', async () => {
    const submitSpy = jest.fn();
    await expect(
      executeBurnAndSweep({
        accountPublicKey: 'miden-primary',
        origin: 'https://app.uniswap.org',
        burner: makeBurner(),
        destinationMidenAddress: 'miden1dest',
        action: 'retire',
        inventory: {
          chainId: 8453,
          burnerAddress: BURNER,
          nativeWei: 0n,
          usdcBalance: 10_000_000n,
          liquidErc20s: [{ tokenAddress: WETH, symbol: 'WETH', balance: 1_000n, isWrappedNative: true }],
          nfts: [],
          lpPositions: []
        },
        deps: {
          buildReturnToMidenCalls: async () => [{ to: SHIELD_CHAIN_METADATA[8453]!.usdc, value: 0n, data: '0xbb' }],
          submitSweepBatch: submitSpy,
          retireBurner: async () => makeBurner(),
          rotateBurner: async () => makeBurner()
        }
      })
    ).rejects.toThrow(/Swap WETH to USDC before sweeping/);
    expect(submitSpy).not.toHaveBeenCalled();

    const retiredBurner = { ...makeBurner(), retiredAt: 1_800_000_010_000 };
    const retireSpy = jest.fn(async () => retiredBurner);
    const archivedOutcome = await executeBurnAndSweep({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.uniswap.org',
      burner: makeBurner(),
      destinationMidenAddress: 'miden1dest',
      action: 'retire',
      explicitlyAcknowledgeArchiveWithIlliquidAssets: true,
      inventory: {
        chainId: 8453,
        burnerAddress: BURNER,
        nativeWei: 50_000n,
        usdcBalance: 10_000_000n,
        liquidErc20s: [{ tokenAddress: WETH, symbol: 'WETH', balance: 1_000n, isWrappedNative: true }],
        nfts: [{ contractAddress: '0x7777777777777777777777777777777777777777', tokenId: '99', standard: 'erc721' }],
        lpPositions: []
      },
      deps: {
        buildReturnToMidenCalls: async ({ totalUsdcAmount }) => [
          {
            to: SHIELD_CHAIN_METADATA[8453]!.usdc,
            value: 0n,
            data: `0x${totalUsdcAmount.toString(16).padStart(8, '0')}` as Hex
          }
        ],
        submitSweepBatch: async () => ({
          jobId: `0x${'ab'.repeat(32)}` as Hex,
          txHash: `0x${'cd'.repeat(32)}` as Hex
        }),
        waitForSweepJob: async () => ({ status: 'succeeded' }),
        retireBurner: retireSpy,
        rotateBurner: async () => makeBurner()
      }
    });
    expect(archivedOutcome.status).toBe('completed');
    expect(archivedOutcome).toMatchObject({
      status: 'completed',
      sweptUsdcAmount: 10_000_000n,
      resultingBurner: retiredBurner
    });
    expect(retireSpy).toHaveBeenCalledTimes(1);
  });

  it('passes dry=false to requestOneClickQuote on 1Click return-to-Miden sweeps', async () => {
    const depAddr: Address = '0x9999999999999999999999999999999999999999';
    mockGetBridgeConfigSnapshot.mockReturnValueOnce({
      status: 'ready',
      network: 'mainnet',
      config: {
        network: 'mainnet',
        features: { nearIntents: true },
        nearIntents: {
          apiUrl: 'https://1click.example',
          midenAssets: [{ id: 'usdcx', assetId: 'miden:usdcx', decimals: 6, faucetId: 'usdcx-faucet' }],
          chains: [
            {
              id: 'pol',
              name: 'Polygon',
              addressKind: 'evm',
              tokens: [
                {
                  assetId: 'pol:usdc',
                  symbol: 'USDC',
                  decimals: 6,
                  contractAddress: SHIELD_CHAIN_METADATA[137]!.usdc,
                  miden: ['usdcx']
                }
              ]
            }
          ]
        }
      }
    } as any);
    mockRequestOneClickQuote.mockResolvedValueOnce({ quote: { depositAddress: depAddr } } as any);

    const calls = await buildDefaultReturnToMidenCalls({
      chainId: 137,
      burnerAddress: BURNER,
      totalUsdcAmount: 5_000_000n,
      destinationMidenAddress: 'miden1dest'
    });
    expect(mockRequestOneClickQuote).toHaveBeenCalledWith(
      expect.objectContaining({ apiUrl: 'https://1click.example' }),
      expect.objectContaining({
        originAsset: expect.objectContaining({ assetId: 'pol:usdc' }),
        destinationAsset: expect.objectContaining({ assetId: 'miden:usdcx' }),
        amount: '5000000',
        refundTo: BURNER,
        recipient: 'miden1dest',
        slippageTolerance: 100
      }),
      false
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.to).toBe(SHIELD_CHAIN_METADATA[137]!.usdc);
    const decoded = decodeFunctionData({ abi: erc20Abi, data: calls[0]!.data });
    expect(decoded).toMatchObject({ functionName: 'transfer', args: [depAddr, 5_000_000n] });
  });

  it('skips 1Click when features.nearIntents is false or geo-restricted', async () => {
    const xReserveAddr: Address = '0x5555555555555555555555555555555555555555';
    mockRequestOneClickQuote.mockClear();
    const baseSnapshot = {
      status: 'ready',
      network: 'mainnet',
      config: {
        network: 'mainnet',
        features: { nearIntents: false },
        'bridge-providers': { usdcx: { midenDomain: 26 } },
        nearIntents: {
          apiUrl: 'https://1click.example',
          midenAssets: [{ id: 'usdcx', assetId: 'miden:usdcx', decimals: 6, faucetId: 'usdcx-faucet' }],
          chains: [
            {
              id: 'pol',
              name: 'Polygon',
              addressKind: 'evm',
              tokens: [
                {
                  assetId: 'pol:usdc',
                  symbol: 'USDC',
                  decimals: 6,
                  contractAddress: SHIELD_CHAIN_METADATA[137]!.usdc,
                  miden: ['usdcx']
                }
              ]
            }
          ]
        }
      }
    };
    mockGetBridgeConfigSnapshot.mockReturnValue(baseSnapshot as any);
    mockGetUsdcxSourceChain.mockReturnValue({
      route: 'xreserve',
      chainId: 137,
      usdc: SHIELD_CHAIN_METADATA[137]!.usdc,
      xReserve: xReserveAddr,
      midenDomain: 26
    });
    mockUsdcxRemoteRecipientFor.mockReturnValue(`0x${'12'.repeat(32)}` as Hex);

    try {
      const disabledCalls = await buildDefaultReturnToMidenCalls({
        chainId: 137,
        burnerAddress: BURNER,
        totalUsdcAmount: 5_000_000n,
        destinationMidenAddress: 'miden1dest'
      });
      expect(mockRequestOneClickQuote).not.toHaveBeenCalled();
      expect(disabledCalls).toHaveLength(2);
      expect(disabledCalls[1]!.to).toBe(xReserveAddr);

      mockGetBridgeConfigSnapshot.mockReturnValue({
        ...baseSnapshot,
        geo: {
          state: 'ready',
          network: 'mainnet',
          version: 1,
          allowed: { wallet: true, earn: true, swap: false, perps: false, predictions: false }
        },
        config: { ...baseSnapshot.config, features: { nearIntents: true } }
      } as any);
      const geoBlockedCalls = await buildDefaultReturnToMidenCalls({
        chainId: 137,
        burnerAddress: BURNER,
        totalUsdcAmount: 5_000_000n,
        destinationMidenAddress: 'miden1dest'
      });
      expect(mockRequestOneClickQuote).not.toHaveBeenCalled();
      expect(geoBlockedCalls).toHaveLength(2);
      expect(geoBlockedCalls[1]!.to).toBe(xReserveAddr);
    } finally {
      mockGetBridgeConfigSnapshot.mockImplementation(() =>
        jest
          .requireActual<typeof import('lib/remote-config/runtime')>('lib/remote-config/runtime')
          .getBridgeConfigSnapshot()
      );
      mockGetUsdcxSourceChain.mockImplementation((...args: unknown[]) =>
        (jest.requireActual<typeof import('lib/usdcx/constant')>('lib/usdcx/constant').getUsdcxSourceChain as any)(
          ...args
        )
      );
      mockQuoteExecutorBurnForBudget.mockImplementation((...args: unknown[]) =>
        (
          jest.requireActual<typeof import('lib/usdcx/executor')>('lib/usdcx/executor')
            .quoteExecutorBurnForBudget as any
        )(...args)
      );
      mockBuildExecutorArgs.mockImplementation((...args: unknown[]) =>
        (
          jest.requireActual<typeof import('lib/usdcx/executor')>('lib/usdcx/executor')
            .buildDepositForBurnWithHookAndFeesArgs as any
        )(...args)
      );
    }
  });

  it('prefers exact USDC contract match in resolveOneClickUsdcPair and remote USDC override in scanBurnerInventory', async () => {
    const overrideUsdc: Address = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    mockGetBridgeConfigSnapshot.mockReturnValue({
      status: 'ready',
      network: 'mainnet',
      config: {
        network: 'mainnet',
        features: { nearIntents: true },
        nearIntents: {
          apiUrl: 'https://1click.example',
          midenAssets: [{ id: 'usdcx', assetId: 'miden:usdcx', decimals: 6, faucetId: 'usdcx-faucet' }],
          chains: [
            {
              id: 'pol',
              name: 'Polygon',
              addressKind: 'evm',
              tokens: [
                {
                  assetId: 'pol:usdc-bridged',
                  symbol: 'USDC',
                  decimals: 6,
                  contractAddress: '0x2791bca1f2de4661ed88a30c99a7a9449aa84174',
                  miden: ['usdcx']
                },
                {
                  assetId: 'pol:usdc',
                  symbol: 'USDC',
                  decimals: 6,
                  contractAddress: SHIELD_CHAIN_METADATA[137]!.usdc,
                  miden: ['usdcx']
                }
              ]
            },
            {
              id: 'base',
              name: 'Base',
              addressKind: 'evm',
              tokens: [
                {
                  assetId: 'base:usdc-canonical',
                  symbol: 'USDC',
                  decimals: 6,
                  contractAddress: SHIELD_CHAIN_METADATA[8453]!.usdc,
                  miden: ['usdcx']
                },
                {
                  assetId: 'base:usdc-override',
                  symbol: 'USDC',
                  decimals: 6,
                  contractAddress: overrideUsdc,
                  miden: ['usdcx']
                }
              ]
            }
          ]
        },
        supportedEvmChains: {
          base: {
            chainId: 8453,
            bridges: { usdcx: { tokens: { USDC: { contractAddress: overrideUsdc } } } }
          }
        }
      }
    } as any);

    try {
      const pair = resolveOneClickUsdcPair(mockGetBridgeConfigSnapshot().config?.nearIntents, 137);
      expect(pair?.evmUsdcAsset.assetId).toBe('pol:usdc');
      const overridePair = resolveOneClickUsdcPair(mockGetBridgeConfigSnapshot().config?.nearIntents, 8453);
      expect(overridePair?.evmUsdcAsset.assetId).toBe('base:usdc-override');

      mockRequestOneClickQuote.mockResolvedValueOnce({
        quote: { depositAddress: '0x9999999999999999999999999999999999999999' }
      } as any);
      const returnCalls = await buildDefaultReturnToMidenCalls({
        chainId: 8453,
        burnerAddress: BURNER,
        totalUsdcAmount: 5_000_000n,
        destinationMidenAddress: 'miden1dest'
      });
      expect(returnCalls[0]!.to).toBe(overrideUsdc);

      let scannedTargets: Address[] = [];
      const encoded = encodeFunctionResult({
        abi: MULTICALL3_ABI,
        functionName: 'aggregate3',
        result: [
          {
            success: true,
            returnData: encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: 'getEthBalance', result: 0n })
          },
          {
            success: true,
            returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 99n })
          },
          { success: true, returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 0n }) },
          { success: true, returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 0n }) }
        ]
      });
      const inv = await scanBurnerInventory({
        chainId: 8453,
        burnerAddress: BURNER,
        ethCall: async (_to, data) => {
          const dec = decodeFunctionData({ abi: MULTICALL3_ABI, data });
          scannedTargets = Array.isArray(dec.args[0]) ? dec.args[0].map(c => c.target.toLowerCase() as Address) : [];
          return encoded;
        }
      });
      expect(scannedTargets).toContain(overrideUsdc);
      expect(inv.usdcBalance).toBe(99n);
    } finally {
      mockGetBridgeConfigSnapshot.mockImplementation(() =>
        jest
          .requireActual<typeof import('lib/remote-config/runtime')>('lib/remote-config/runtime')
          .getBridgeConfigSnapshot()
      );
    }
  });

  it('builds cctp-executor approve + depositForBurnWithHookAndFees calls on Base and propagates quote failures', async () => {
    const tokenMessengerWithFees: Address = '0x6666666666666666666666666666666666666666';
    const executorSource = {
      route: 'cctp-executor',
      chain: base,
      usdc: SHIELD_CHAIN_METADATA[8453]!.usdc,
      tokenMessengerWithFees
    } as any;
    const plan = {
      intent: {
        value: 9_500_000n,
        destinationCaller: `0x${'00'.repeat(12)}3333333333333333333333333333333333333333` as Hex,
        hookData: '0xabcd' as Hex
      },
      quote: {
        feeTotalAmount: 500_000n,
        signedQuote: '0xbeef' as Hex
      }
    };
    const { UsdcxForwardQuoteUnavailableError } =
      jest.requireActual<typeof import('lib/usdcx/executor')>('lib/usdcx/executor');

    mockGetBridgeConfigSnapshot.mockReturnValue({ config: {} } as any);
    mockGetUsdcxSourceChain.mockReturnValue(executorSource);
    mockUsdcxRemoteRecipientFor.mockReturnValue(`0x${'12'.repeat(32)}` as Hex);
    mockQuoteExecutorBurnForBudget.mockResolvedValueOnce(plan as any);
    mockBuildExecutorArgs.mockReturnValueOnce([
      9_500_000n,
      26,
      plan.intent.destinationCaller,
      SHIELD_CHAIN_METADATA[8453]!.usdc,
      plan.intent.destinationCaller,
      '0xabcd',
      { signedQuote: '0xbeef', refundAddress: BURNER }
    ] as any);

    try {
      const calls = await buildDefaultReturnToMidenCalls({
        chainId: 8453,
        burnerAddress: BURNER,
        totalUsdcAmount: 10_000_000n,
        destinationMidenAddress: 'miden1dest'
      });
      expect(calls).toHaveLength(2);
      const approveDec = decodeFunctionData({ abi: erc20Abi, data: calls[0]!.data });
      expect(approveDec).toMatchObject({
        functionName: 'approve',
        args: [tokenMessengerWithFees, 10_000_000n]
      });
      expect(calls[1]!.to).toBe(tokenMessengerWithFees);
      expect(calls[1]!.value).toBe(0n);

      mockQuoteExecutorBurnForBudget.mockRejectedValueOnce(new UsdcxForwardQuoteUnavailableError('quote timed out'));
      await expect(
        buildDefaultReturnToMidenCalls({
          chainId: 8453,
          burnerAddress: BURNER,
          totalUsdcAmount: 10_000_000n,
          destinationMidenAddress: 'miden1dest'
        })
      ).rejects.toThrow('quote timed out');
    } finally {
      mockGetBridgeConfigSnapshot.mockImplementation(() =>
        jest
          .requireActual<typeof import('lib/remote-config/runtime')>('lib/remote-config/runtime')
          .getBridgeConfigSnapshot()
      );
      mockGetUsdcxSourceChain.mockImplementation((...args: unknown[]) =>
        (jest.requireActual<typeof import('lib/usdcx/constant')>('lib/usdcx/constant').getUsdcxSourceChain as any)(
          ...args
        )
      );
      mockQuoteExecutorBurnForBudget.mockImplementation((...args: unknown[]) =>
        (
          jest.requireActual<typeof import('lib/usdcx/executor')>('lib/usdcx/executor')
            .quoteExecutorBurnForBudget as any
        )(...args)
      );
      mockBuildExecutorArgs.mockImplementation((...args: unknown[]) =>
        (
          jest.requireActual<typeof import('lib/usdcx/executor')>('lib/usdcx/executor')
            .buildDepositForBurnWithHookAndFeesArgs as any
        )(...args)
      );
    }
  });

  it('subtracts deduct-mode relay fee reserve before building full-balance sweep calls and rejects dust below fee', async () => {
    const buildCalls = jest.fn(async ({ totalUsdcAmount }: { totalUsdcAmount: bigint }) => [
      {
        to: SHIELD_CHAIN_METADATA[8453]!.usdc,
        value: 0n,
        data: `0x${totalUsdcAmount.toString(16).padStart(8, '0')}` as Hex
      }
    ]);
    const submitBatch = jest.fn(async () => ({
      jobId: `0x${'11'.repeat(32)}` as Hex,
      txHash: `0x${'22'.repeat(32)}` as Hex
    }));
    const retireBurner = jest.fn(async () => makeBurner());

    const outcome = await executeBurnAndSweep({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.uniswap.org',
      burner: makeBurner(),
      destinationMidenAddress: 'miden1dest',
      action: 'retire',
      inventory: {
        chainId: 8453,
        burnerAddress: BURNER,
        nativeWei: 0n,
        usdcBalance: 10_000_000n,
        liquidErc20s: [],
        nfts: [],
        lpPositions: []
      },
      deps: {
        estimateDeductFeeUsdc: async () => 250_000n,
        buildReturnToMidenCalls: buildCalls,
        submitSweepBatch: submitBatch,
        waitForSweepJob: async () => ({ status: 'succeeded' }),
        retireBurner,
        rotateBurner: async () => makeBurner()
      }
    });

    expect(outcome).toMatchObject({ status: 'completed', sweptUsdcAmount: 9_750_000n });
    expect(buildCalls).toHaveBeenCalledWith(expect.objectContaining({ totalUsdcAmount: 9_750_000n }));
    expect(submitBatch).toHaveBeenCalledTimes(1);

    await expect(
      executeBurnAndSweep({
        accountPublicKey: 'miden-primary',
        origin: 'https://app.uniswap.org',
        burner: makeBurner(),
        destinationMidenAddress: 'miden1dest',
        action: 'retire',
        inventory: {
          chainId: 8453,
          burnerAddress: BURNER,
          nativeWei: 0n,
          usdcBalance: 100_000n,
          liquidErc20s: [],
          nfts: [],
          lpPositions: []
        },
        deps: {
          estimateDeductFeeUsdc: async () => 250_000n,
          buildReturnToMidenCalls: buildCalls,
          submitSweepBatch: submitBatch,
          waitForSweepJob: async () => ({ status: 'succeeded' }),
          retireBurner,
          rotateBurner: async () => makeBurner()
        }
      })
    ).rejects.toThrow('too low to cover the relay sweep fee');
  });

  it('deduplicates extraTokenAddresses against USDC, wrappedNative, and duplicate entries in scanBurnerInventory', async () => {
    const usdcAddr = SHIELD_CHAIN_METADATA[8453]!.usdc;
    const customToken: Address = '0xcccccccccccccccccccccccccccccccccccccccc';
    let scannedTargets: Address[] = [];
    const encoded = encodeFunctionResult({
      abi: MULTICALL3_ABI,
      functionName: 'aggregate3',
      result: [
        {
          success: true,
          returnData: encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: 'getEthBalance', result: 0n })
        },
        {
          success: true,
          returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 1_000n })
        },
        {
          success: true,
          returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 2_000n })
        },
        {
          success: true,
          returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 3_000n })
        },
        { success: true, returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 0n }) }
      ]
    });

    const inv = await scanBurnerInventory({
      chainId: 8453,
      burnerAddress: BURNER,
      extraTokenAddresses: [
        { address: usdcAddr.toUpperCase() as Address, symbol: 'USDC' },
        { address: WETH.toUpperCase() as Address, symbol: 'WETH' },
        { address: customToken.toUpperCase() as Address, symbol: 'CUSTOM' },
        { address: customToken, symbol: 'CUSTOM' }
      ],
      ethCall: async (_to, data) => {
        const dec = decodeFunctionData({ abi: MULTICALL3_ABI, data });
        scannedTargets = Array.isArray(dec.args[0]) ? dec.args[0].map(c => c.target.toLowerCase() as Address) : [];
        return encoded;
      }
    });

    expect(scannedTargets).toEqual([
      SHIELD_CANONICAL_MULTICALL3,
      usdcAddr,
      WETH,
      customToken,
      SHIELD_UNISWAP_V3_POSITION_MANAGERS[8453]!
    ]);
    expect(inv.usdcBalance).toBe(1_000n);
    expect(inv.liquidErc20s).toHaveLength(2);
    expect(inv.liquidErc20s.map(t => t.tokenAddress)).toEqual([WETH, customToken]);
  });

  it('rejects non-USDC feeTokens, validates relay account/quote, and avoids live dry=false 1Click quotes during deduct fee estimation', async () => {
    const EXECUTOR: Address = '0x4444444444444444444444444444444444444444';
    const FEE_RECIPIENT: Address = '0x5555555555555555555555555555555555555555';
    const baseRelayChain: RelayChainConfig = {
      key: 'base',
      chainId: 8453,
      executor: EXECUTOR,
      calibur: {
        address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
        runtimeHash: `0x${'ab'.repeat(32)}`,
        domainName: 'Calibur',
        domainVersion: '1.0.0'
      },
      maxFeeMicroUsd: 50_000,
      feeRecipient: FEE_RECIPIENT
    };
    const validAccount = {
      chainId: 8453,
      address: BURNER,
      mode: 'deduct' as const,
      executor: EXECUTOR,
      feeRecipient: FEE_RECIPIENT,
      needsAuthorization: false,
      authorizationNonce: 0,
      salt: `0x${'00'.repeat(32)}` as Hex,
      sequence: 1n,
      feeTokens: [SHIELD_CHAIN_METADATA[8453]!.usdc],
      allowedTargets: null,
      balances: [],
      relayerFunded: null
    };
    const validQuote = {
      chainId: 8453,
      token: SHIELD_CHAIN_METADATA[8453]!.usdc,
      recipient: FEE_RECIPIENT,
      fee: 100_000n,
      gas: 100_000n,
      sequence: 1n,
      validUntil: Math.floor(Date.now() / 1000) + 120,
      signature: `0x${'11'.repeat(65)}` as Hex
    };

    const sampleCall = { to: SHIELD_CHAIN_METADATA[8453]!.usdc, value: 0n, data: '0xbb' as Hex };

    mockGetRelayBaseUrl.mockReturnValue('https://relay.example');
    mockGetRelayChain.mockReturnValue(baseRelayChain);

    try {
      // 0. Direct deduct fee calculation adds 10% headroom and returns 0n in sponsor mode.
      mockFetchRelayAccount.mockResolvedValueOnce(validAccount);
      mockFetchRelayQuote.mockResolvedValueOnce(validQuote);
      await expect(
        estimateShieldSweepDeductFeeUsdc({
          chainId: 8453,
          burnerAddress: BURNER,
          swapCalls: [],
          availableUsdc: 10_000_000n,
          buildSampleBridgeCalls: async () => [sampleCall]
        })
      ).resolves.toBe(110_000n);

      mockFetchRelayAccount.mockResolvedValueOnce({
        ...validAccount,
        mode: 'sponsor',
        feeRecipient: null,
        feeTokens: []
      });
      await expect(
        estimateShieldSweepDeductFeeUsdc({
          chainId: 8453,
          burnerAddress: BURNER,
          swapCalls: [],
          availableUsdc: 10_000_000n,
          buildSampleBridgeCalls: async () => [sampleCall]
        })
      ).resolves.toBe(0n);

      // 1. Rejects when USDC is missing from feeTokens instead of picking WETH wei.
      mockFetchRelayAccount.mockResolvedValueOnce({ ...validAccount, feeTokens: [WETH] });
      await expect(
        estimateShieldSweepDeductFeeUsdc({
          chainId: 8453,
          burnerAddress: BURNER,
          swapCalls: [],
          availableUsdc: 10_000_000n,
          buildSampleBridgeCalls: async () => [sampleCall]
        })
      ).rejects.toThrow(RelayRefusedError);

      // 2. Enforces assertRelayAccountMatches on wrong executor.
      mockFetchRelayAccount.mockResolvedValueOnce({ ...validAccount, executor: BURNER });
      await expect(
        estimateShieldSweepDeductFeeUsdc({
          chainId: 8453,
          burnerAddress: BURNER,
          swapCalls: [],
          availableUsdc: 10_000_000n,
          buildSampleBridgeCalls: async () => [sampleCall]
        })
      ).rejects.toThrow(RelayMismatchError);

      // 3. Enforces assertRelayQuoteMatches with SHIELD_MAX_FEE_MICRO_USD ($0.50 = 500_000n).
      mockFetchRelayAccount.mockResolvedValueOnce(validAccount);
      mockFetchRelayQuote.mockResolvedValueOnce({ ...validQuote, fee: 600_000n });
      await expect(
        estimateShieldSweepDeductFeeUsdc({
          chainId: 8453,
          burnerAddress: BURNER,
          swapCalls: [],
          availableUsdc: 10_000_000n,
          buildSampleBridgeCalls: async () => [sampleCall]
        })
      ).rejects.toThrow(RelayRefusedError);

      // 4. Live 1Click sweep uses dry=true sample calls during fee probe and issues only one dry=false quote.
      mockRequestOneClickQuote.mockClear();
      mockGetBridgeConfigSnapshot.mockReturnValue({
        status: 'ready',
        network: 'mainnet',
        config: {
          network: 'mainnet',
          features: { nearIntents: true },
          nearIntents: {
            apiUrl: 'https://1click.example',
            midenAssets: [{ id: 'usdcx', assetId: 'miden:usdcx', decimals: 6, faucetId: 'usdcx-faucet' }],
            chains: [
              {
                id: 'base',
                name: 'Base',
                addressKind: 'evm',
                tokens: [
                  {
                    assetId: 'base:usdc',
                    symbol: 'USDC',
                    decimals: 6,
                    contractAddress: SHIELD_CHAIN_METADATA[8453]!.usdc,
                    miden: ['usdcx']
                  }
                ]
              }
            ]
          }
        }
      } as any);
      mockRequestOneClickQuote.mockResolvedValueOnce({
        quote: { depositAddress: '0x9999999999999999999999999999999999999999' }
      } as any);
      mockFetchRelayAccount.mockResolvedValueOnce(validAccount);
      mockFetchRelayQuote.mockResolvedValueOnce(validQuote);

      const oneClickOutcome = await executeBurnAndSweep({
        accountPublicKey: 'miden-primary',
        origin: 'https://app.uniswap.org',
        burner: makeBurner(),
        destinationMidenAddress: 'miden1dest',
        action: 'retire',
        inventory: {
          chainId: 8453,
          burnerAddress: BURNER,
          nativeWei: 0n,
          usdcBalance: 10_000_000n,
          liquidErc20s: [],
          nfts: [],
          lpPositions: []
        },
        deps: {
          estimateDeductFeeUsdc: estimateShieldSweepDeductFeeUsdc,
          buildReturnToMidenCalls: buildDefaultReturnToMidenCalls,
          submitSweepBatch: async () => ({
            jobId: `0x${'ab'.repeat(32)}` as Hex,
            txHash: `0x${'cd'.repeat(32)}` as Hex
          }),
          waitForSweepJob: async () => ({ status: 'succeeded' }),
          retireBurner: async () => makeBurner(),
          rotateBurner: async () => makeBurner()
        }
      });

      expect(oneClickOutcome.status).toBe('completed');
      expect(mockRequestOneClickQuote).toHaveBeenCalledTimes(1);
      expect(mockRequestOneClickQuote).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ amount: '9890000' }),
        false
      );

      // 5. dry=true cctp-executor uses one minimal quoteExecutorBurn so relay quote simulation sees non-zero signedQuote/hookData without budget loop.
      mockGetBridgeConfigSnapshot.mockReturnValue({ config: {} } as any);
      mockQuoteExecutorBurn.mockClear();
      mockQuoteExecutorBurnForBudget.mockClear();
      mockBuildExecutorArgs.mockClear();
      mockGetUsdcxSourceChain.mockReturnValueOnce({
        route: 'cctp-executor',
        chain: base,
        domain: 6,
        usdc: SHIELD_CHAIN_METADATA[8453]!.usdc,
        tokenMessengerWithFees: '0x6666666666666666666666666666666666666666',
        irisApi: 'https://iris-api.circle.com',
        target: {
          domain: 26,
          midenDomain: 4,
          executor: '0x3333333333333333333333333333333333333333' as Address,
          handler: '0x4444444444444444444444444444444444444445' as Address,
          xReserve: '0x7777777777777777777777777777777777777778' as Address,
          usdc: '0x8888888888888888888888888888888888888889' as Address
        }
      } as any);
      mockUsdcxRemoteRecipientFor.mockReturnValueOnce(`0x${'12'.repeat(32)}` as Hex);
      mockQuoteExecutorBurn.mockResolvedValueOnce({
        feeTotalAmount: 500_000n,
        signedQuote: '0xbeef' as Hex
      } as any);
      mockBuildExecutorArgs.mockReturnValueOnce([
        1n,
        26,
        `0x${'12'.repeat(32)}`,
        SHIELD_CHAIN_METADATA[8453]!.usdc,
        `0x${'00'.repeat(12)}3333333333333333333333333333333333333333`,
        '0xabcd',
        { signedQuote: '0xbeef', refundAddress: BURNER }
      ] as any);
      const dryExecutorCalls = await buildDefaultReturnToMidenCalls({
        chainId: 8453,
        burnerAddress: BURNER,
        totalUsdcAmount: 9_500_000n,
        destinationMidenAddress: 'miden1dest',
        dry: true
      });
      expect(dryExecutorCalls).toHaveLength(2);
      expect(mockQuoteExecutorBurn).toHaveBeenCalledTimes(1);
      expect(mockQuoteExecutorBurnForBudget).not.toHaveBeenCalled();
    } finally {
      mockGetBridgeConfigSnapshot.mockImplementation(() =>
        jest
          .requireActual<typeof import('lib/remote-config/runtime')>('lib/remote-config/runtime')
          .getBridgeConfigSnapshot()
      );
      mockGetUsdcxSourceChain.mockImplementation((...args: unknown[]) =>
        (jest.requireActual<typeof import('lib/usdcx/constant')>('lib/usdcx/constant').getUsdcxSourceChain as any)(
          ...args
        )
      );
      mockGetRelayBaseUrl.mockImplementation(() =>
        jest.requireActual<typeof import('lib/evm-relay/base-url')>('lib/evm-relay/base-url').getRelayBaseUrl()
      );
      mockGetRelayChain.mockImplementation((...args: unknown[]) =>
        (
          jest.requireActual<typeof import('lib/remote-config/values')>('lib/remote-config/values').getRelayChain as any
        )(...args)
      );
      mockFetchRelayAccount.mockImplementation((...args: unknown[]) =>
        (jest.requireActual<typeof import('lib/evm-relay/client')>('lib/evm-relay/client').fetchRelayAccount as any)(
          ...args
        )
      );
      mockFetchRelayQuote.mockImplementation((...args: unknown[]) =>
        (jest.requireActual<typeof import('lib/evm-relay/client')>('lib/evm-relay/client').fetchRelayQuote as any)(
          ...args
        )
      );
    }
  });

  it('wraps positive nativeWei into wrappedNative, honors explicit minUsdcOut, refuses stranded native balance without swap/override, and awaits job settlement before retiring', async () => {
    const retired = { ...makeBurner(), retiredAt: 1_800_000_005_000 };
    const retireSpy = jest.fn(async () => retired);
    const rotateSpy = jest.fn(async () => makeBurner());
    const submitSpy = jest.fn(async () => ({
      jobId: `0x${'11'.repeat(32)}` as Hex,
      txHash: `0x${'22'.repeat(32)}` as Hex
    }));

    // 1. Positive nativeWei without quoteSwapToUsdc refuses unless archive override is confirmed.
    await expect(
      executeBurnAndSweep({
        accountPublicKey: 'miden-primary',
        origin: 'https://app.uniswap.org',
        burner: makeBurner(),
        destinationMidenAddress: 'miden1dest',
        action: 'retire',
        inventory: {
          chainId: 8453,
          burnerAddress: BURNER,
          nativeWei: 5_000_000_000_000_000n,
          usdcBalance: 1_000_000n,
          liquidErc20s: [],
          nfts: [],
          lpPositions: []
        },
        deps: {
          buildReturnToMidenCalls: async () => [{ to: SHIELD_CHAIN_METADATA[8453]!.usdc, value: 0n, data: '0xbb' }],
          submitSweepBatch: submitSpy,
          waitForSweepJob: async () => ({ status: 'succeeded' }),
          retireBurner: retireSpy,
          rotateBurner: rotateSpy
        }
      })
    ).rejects.toThrow(/Swap ETH to USDC before sweeping/);
    expect(submitSpy).not.toHaveBeenCalled();
    expect(retireSpy).not.toHaveBeenCalled();

    // 2. Positive nativeWei with quoteSwapToUsdc wraps via WETH.deposit() and uses explicit minUsdcOut.
    const quotedInputs: Array<{ tokenIn: Address; amountIn: bigint }> = [];
    const wrappedOutcome = await executeBurnAndSweep({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.uniswap.org',
      burner: makeBurner(),
      destinationMidenAddress: 'miden1dest',
      action: 'retire',
      inventory: {
        chainId: 8453,
        burnerAddress: BURNER,
        nativeWei: 2_000_000_000_000_000n,
        usdcBalance: 1_000_000n,
        liquidErc20s: [],
        nfts: [],
        lpPositions: []
      },
      deps: {
        quoteSwapToUsdc: async ({ tokenIn, amountIn }) => {
          quotedInputs.push({ tokenIn, amountIn });
          return {
            calls: [{ to: WETH, value: 0n, data: '0xaa' }],
            estimatedUsdcOut: 5_000_000n,
            minUsdcOut: 4_800_000n
          };
        },
        buildReturnToMidenCalls: async ({ totalUsdcAmount }) => {
          expect(totalUsdcAmount).toBe(5_800_000n);
          return [{ to: SHIELD_CHAIN_METADATA[8453]!.usdc, value: 0n, data: '0xbb' }];
        },
        submitSweepBatch: submitSpy,
        waitForSweepJob: async () => ({ status: 'succeeded', txHash: `0x${'33'.repeat(32)}` as Hex }),
        retireBurner: retireSpy,
        rotateBurner: rotateSpy
      }
    });
    expect(quotedInputs).toEqual([{ tokenIn: WETH, amountIn: 2_000_000_000_000_000n }]);
    expect(submitSpy).toHaveBeenCalledWith([
      { to: WETH, value: 2_000_000_000_000_000n, data: '0xd0e30db0' },
      { to: WETH, value: 0n, data: '0xaa' },
      { to: SHIELD_CHAIN_METADATA[8453]!.usdc, value: 0n, data: '0xbb' }
    ]);
    expect(wrappedOutcome).toEqual({
      status: 'completed',
      sweptUsdcAmount: 5_800_000n,
      sweepJobId: `0x${'11'.repeat(32)}`,
      sweepTxHash: `0x${'33'.repeat(32)}`,
      resultingBurner: retired
    });
    expect(retireSpy).toHaveBeenCalledTimes(1);

    // 3. Pending sweep job returns pending_settlement without calling retireBurner or rotateBurner.
    retireSpy.mockClear();
    rotateSpy.mockClear();
    const pendingOutcome = await executeBurnAndSweep({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.uniswap.org',
      burner: makeBurner(),
      destinationMidenAddress: 'miden1dest',
      action: 'rotate',
      inventory: {
        chainId: 8453,
        burnerAddress: BURNER,
        nativeWei: 0n,
        usdcBalance: 2_000_000n,
        liquidErc20s: [],
        nfts: [],
        lpPositions: []
      },
      deps: {
        buildReturnToMidenCalls: async () => [{ to: SHIELD_CHAIN_METADATA[8453]!.usdc, value: 0n, data: '0xbb' }],
        submitSweepBatch: submitSpy,
        waitForSweepJob: async () => ({ status: 'pending' }),
        retireBurner: retireSpy,
        rotateBurner: rotateSpy
      }
    });
    expect(pendingOutcome).toMatchObject({
      status: 'pending_settlement',
      sweptUsdcAmount: 2_000_000n,
      resultingBurner: makeBurner()
    });
    expect(retireSpy).not.toHaveBeenCalled();
    expect(rotateSpy).not.toHaveBeenCalled();

    // 3b. Omitted waitForSweepJob also refuses premature retirement/rotation.
    const unconfirmedOutcome = await executeBurnAndSweep({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.uniswap.org',
      burner: makeBurner(),
      destinationMidenAddress: 'miden1dest',
      action: 'retire',
      inventory: {
        chainId: 8453,
        burnerAddress: BURNER,
        nativeWei: 0n,
        usdcBalance: 2_000_000n,
        liquidErc20s: [],
        nfts: [],
        lpPositions: []
      },
      deps: {
        buildReturnToMidenCalls: async () => [{ to: SHIELD_CHAIN_METADATA[8453]!.usdc, value: 0n, data: '0xbb' }],
        submitSweepBatch: submitSpy,
        retireBurner: retireSpy,
        rotateBurner: rotateSpy
      }
    });
    expect(unconfirmedOutcome.status).toBe('pending_settlement');
    expect(retireSpy).not.toHaveBeenCalled();

    // 4. Reverted sweep job throws without calling retireBurner or rotateBurner.
    await expect(
      executeBurnAndSweep({
        accountPublicKey: 'miden-primary',
        origin: 'https://app.uniswap.org',
        burner: makeBurner(),
        destinationMidenAddress: 'miden1dest',
        action: 'retire',
        inventory: {
          chainId: 8453,
          burnerAddress: BURNER,
          nativeWei: 0n,
          usdcBalance: 2_000_000n,
          liquidErc20s: [],
          nfts: [],
          lpPositions: []
        },
        deps: {
          buildReturnToMidenCalls: async () => [{ to: SHIELD_CHAIN_METADATA[8453]!.usdc, value: 0n, data: '0xbb' }],
          submitSweepBatch: submitSpy,
          waitForSweepJob: async () => ({ status: 'reverted' }),
          retireBurner: retireSpy,
          rotateBurner: rotateSpy
        }
      })
    ).rejects.toThrow(/sweep batch reverted/i);
    expect(retireSpy).not.toHaveBeenCalled();
    expect(rotateSpy).not.toHaveBeenCalled();
  });

  it('fails closed in scanBurnerInventory on failed Multicall3 subcalls and transfers pair.evmUsdcAsset.contractAddress for 1Click', async () => {
    const failedLpScan = encodeFunctionResult({
      abi: MULTICALL3_ABI,
      functionName: 'aggregate3',
      result: [
        {
          success: true,
          returnData: encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: 'getEthBalance', result: 0n })
        },
        { success: true, returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 0n }) },
        { success: true, returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 0n }) },
        { success: false, returnData: '0x' }
      ]
    });

    await expect(
      scanBurnerInventory({
        chainId: 8453,
        burnerAddress: BURNER,
        ethCall: async () => failedLpScan
      })
    ).rejects.toThrow();

    // Rejects bridged-only 1Click USDC entry whose contractAddress disagrees with expectedUsdc.
    mockGetBridgeConfigSnapshot.mockReturnValueOnce({
      status: 'ready',
      network: 'mainnet',
      config: {
        network: 'mainnet',
        features: { nearIntents: true },
        nearIntents: {
          serviceUrl: 'https://1click.example',
          midenAssets: [{ id: 'usdcx', assetId: 'miden:usdcx', decimals: 6, faucetId: 'usdcx-faucet' }],
          chains: [
            {
              id: 'pol',
              name: 'Polygon',
              addressKind: 'evm',
              tokens: [
                {
                  assetId: 'pol:usdc-bridged',
                  symbol: 'USDC',
                  decimals: 6,
                  contractAddress: '0x2791bca1f2de4661ed88a30c99a7a9449aa84174',
                  miden: ['usdcx']
                }
              ]
            }
          ]
        }
      }
    } as any);
    mockGetUsdcxSourceChain.mockReturnValueOnce(null);
    await expect(
      buildDefaultReturnToMidenCalls({
        chainId: 137,
        burnerAddress: BURNER,
        totalUsdcAmount: 5_000_000n,
        destinationMidenAddress: 'miden1dest'
      })
    ).rejects.toThrow(/No return-to-Miden bridge rail is configured/);

    // Transfers pair.evmUsdcAsset.contractAddress directly when resolveOneClickUsdcPair returns a matched asset.
    const pairContract: Address = '0xcccccccccccccccccccccccccccccccccccccccc';
    mockResolveOneClickUsdcPair.mockReturnValueOnce({
      midenAsset: {
        assetId: 'miden:usdcx',
        blockchain: 'miden',
        symbol: 'USDCx',
        decimals: 6,
        faucetId: 'usdcx-faucet'
      },
      evmUsdcAsset: {
        assetId: 'base:usdc-custom',
        blockchain: 'base',
        symbol: 'USDC',
        decimals: 6,
        contractAddress: pairContract,
        chainId: 8453
      }
    });
    mockGetBridgeConfigSnapshot.mockReturnValueOnce({
      status: 'ready',
      network: 'mainnet',
      config: {
        network: 'mainnet',
        features: { nearIntents: true },
        nearIntents: {
          serviceUrl: 'https://1click.example',
          midenAssets: [{ id: 'usdcx', assetId: 'miden:usdcx', decimals: 6, faucetId: 'usdcx-faucet' }],
          chains: []
        }
      }
    } as any);
    mockRequestOneClickQuote.mockResolvedValueOnce({
      quote: { depositAddress: '0x9999999999999999999999999999999999999999' }
    } as any);
    const pairCalls = await buildDefaultReturnToMidenCalls({
      chainId: 8453,
      burnerAddress: BURNER,
      totalUsdcAmount: 5_000_000n,
      destinationMidenAddress: 'miden1dest'
    });
    expect(pairCalls[0]!.to).toBe(pairContract);
  });

  it('defaults estimateDeductFeeUsdc and buildReturnToMidenCalls on executeBurnAndSweep, reserves SHIELD_MAX_FEE_MICRO_USD in small-balance probes, and passes simulation-valid cctp-executor calls', async () => {
    // 1. sampleUsdc reserves SHIELD_MAX_FEE_MICRO_USD when availableUsdc is in (500_000n, 1_000_000n] and probes 1n below.
    const baseRelayChain: RelayChainConfig = {
      key: 'base',
      chainId: 8453,
      executor: '0x4444444444444444444444444444444444444444',
      calibur: {
        address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
        runtimeHash: `0x${'22'.repeat(32)}`,
        domainName: 'Calibur',
        domainVersion: '1.0.0'
      },
      maxFeeMicroUsd: 500_000,
      feeRecipient: '0x5555555555555555555555555555555555555555'
    };
    const validAccount = {
      chainId: 8453,
      address: BURNER,
      mode: 'deduct' as const,
      executor: baseRelayChain.executor,
      feeRecipient: baseRelayChain.feeRecipient!,
      needsAuthorization: false,
      authorizationNonce: 0,
      salt: `0x${'00'.repeat(32)}` as Hex,
      sequence: 1n,
      feeTokens: [SHIELD_CHAIN_METADATA[8453]!.usdc],
      allowedTargets: null,
      balances: [],
      relayerFunded: null
    };
    const validQuote = {
      chainId: 8453,
      token: SHIELD_CHAIN_METADATA[8453]!.usdc,
      recipient: baseRelayChain.feeRecipient!,
      fee: 100_000n,
      gas: 100_000n,
      sequence: 1n,
      validUntil: Math.floor(Date.now() / 1000) + 120,
      signature: `0x${'11'.repeat(65)}` as Hex
    };
    const seenSamples: bigint[] = [];
    mockGetRelayBaseUrl.mockReturnValue('https://relay.example');
    mockGetRelayChain.mockReturnValue(baseRelayChain);
    try {
      mockFetchRelayAccount.mockResolvedValueOnce(validAccount);
      mockFetchRelayQuote.mockResolvedValueOnce(validQuote);
      await estimateShieldSweepDeductFeeUsdc({
        chainId: 8453,
        burnerAddress: BURNER,
        swapCalls: [],
        availableUsdc: 750_000n,
        buildSampleBridgeCalls: async sample => {
          seenSamples.push(sample);
          return [{ to: SHIELD_CHAIN_METADATA[8453]!.usdc, value: 0n, data: '0xbb' }];
        }
      });
      mockFetchRelayAccount.mockResolvedValueOnce(validAccount);
      mockFetchRelayQuote.mockResolvedValueOnce(validQuote);
      await estimateShieldSweepDeductFeeUsdc({
        chainId: 8453,
        burnerAddress: BURNER,
        swapCalls: [],
        availableUsdc: SHIELD_MAX_FEE_MICRO_USD,
        buildSampleBridgeCalls: async sample => {
          seenSamples.push(sample);
          return [{ to: SHIELD_CHAIN_METADATA[8453]!.usdc, value: 0n, data: '0xbb' }];
        }
      });
      expect(seenSamples).toEqual([750_000n - SHIELD_MAX_FEE_MICRO_USD, 1n]);

      // 2. executeBurnAndSweep omitting estimateDeductFeeUsdc & buildReturnToMidenCalls probes real cctp-executor quote and fails if zeroed signedQuote were used.
      const zeroHookOrQuote = `0x${'00'.repeat(160)}`;
      mockGetBridgeConfigSnapshot.mockReturnValue({ config: {} } as any);
      mockGetUsdcxSourceChain.mockReturnValue({
        route: 'cctp-executor',
        chain: base,
        domain: 6,
        usdc: SHIELD_CHAIN_METADATA[8453]!.usdc,
        tokenMessengerWithFees: '0x6666666666666666666666666666666666666666',
        irisApi: 'https://iris-api.circle.com',
        target: {
          domain: 26,
          midenDomain: 4,
          executor: '0x3333333333333333333333333333333333333333' as Address,
          handler: '0x4444444444444444444444444444444444444445' as Address,
          xReserve: '0x7777777777777777777777777777777777777778' as Address,
          usdc: '0x8888888888888888888888888888888888888889' as Address
        }
      } as any);
      mockUsdcxRemoteRecipientFor.mockReturnValue(`0x${'12'.repeat(32)}` as Hex);
      mockQuoteExecutorBurn.mockResolvedValueOnce({
        feeTotalAmount: 100_000n,
        signedQuote: `0x${'ef'.repeat(160)}` as Hex
      } as any);
      mockQuoteExecutorBurnForBudget.mockResolvedValueOnce({
        intent: {
          value: 9_790_000n,
          destinationCaller: `0x${'00'.repeat(12)}3333333333333333333333333333333333333333` as Hex,
          hookData: '0xabcd' as Hex
        },
        quote: {
          feeTotalAmount: 100_000n,
          signedQuote: `0x${'ef'.repeat(160)}` as Hex
        }
      } as any);
      mockBuildExecutorArgs.mockReturnValue([
        9_000_000n,
        26,
        `0x${'12'.repeat(32)}`,
        SHIELD_CHAIN_METADATA[8453]!.usdc,
        `0x${'00'.repeat(12)}3333333333333333333333333333333333333333`,
        '0xabcd',
        { signedQuote: `0x${'ef'.repeat(160)}`, refundAddress: BURNER }
      ] as any);
      mockFetchRelayAccount.mockResolvedValueOnce(validAccount);
      mockFetchRelayQuote.mockImplementationOnce(async q => {
        const calls = typeof q === 'object' && q !== null && 'calls' in q && Array.isArray(q.calls) ? q.calls : [];
        if (
          calls.some(
            c =>
              typeof c === 'object' &&
              c !== null &&
              'data' in c &&
              typeof c.data === 'string' &&
              c.data.toLowerCase().includes(zeroHookOrQuote.slice(2))
          )
        ) {
          throw new RelayApiError('simulation_failed', 400, 'zeroed signedQuote reverted');
        }
        return validQuote;
      });
      const defaultDepsRes = await executeBurnAndSweep({
        accountPublicKey: 'miden-primary',
        origin: 'https://app.uniswap.org',
        burner: makeBurner(),
        destinationMidenAddress: 'miden1dest',
        action: 'retire',
        inventory: {
          chainId: 8453,
          burnerAddress: BURNER,
          nativeWei: 0n,
          usdcBalance: 10_000_000n,
          liquidErc20s: [],
          nfts: [],
          lpPositions: []
        },
        deps: {
          submitSweepBatch: async () => ({
            jobId: `0x${'aa'.repeat(32)}` as Hex,
            txHash: `0x${'bb'.repeat(32)}` as Hex
          }),
          waitForSweepJob: async () => ({ status: 'succeeded' }),
          retireBurner: async () => makeBurner(),
          rotateBurner: async () => makeBurner()
        }
      });
      expect(defaultDepsRes).toMatchObject({
        status: 'completed',
        sweptUsdcAmount: 9_890_000n
      });
    } finally {
      mockGetRelayBaseUrl.mockImplementation(() =>
        jest.requireActual<typeof import('lib/evm-relay/base-url')>('lib/evm-relay/base-url').getRelayBaseUrl()
      );
      mockGetRelayChain.mockImplementation((...args: unknown[]) =>
        (
          jest.requireActual<typeof import('lib/remote-config/values')>('lib/remote-config/values').getRelayChain as any
        )(...args)
      );
      mockFetchRelayAccount.mockImplementation((...args: unknown[]) =>
        (jest.requireActual<typeof import('lib/evm-relay/client')>('lib/evm-relay/client').fetchRelayAccount as any)(
          ...args
        )
      );
      mockFetchRelayQuote.mockImplementation((...args: unknown[]) =>
        (jest.requireActual<typeof import('lib/evm-relay/client')>('lib/evm-relay/client').fetchRelayQuote as any)(
          ...args
        )
      );
      mockGetBridgeConfigSnapshot.mockImplementation(() =>
        jest
          .requireActual<typeof import('lib/remote-config/runtime')>('lib/remote-config/runtime')
          .getBridgeConfigSnapshot()
      );
      mockGetUsdcxSourceChain.mockImplementation((...args: unknown[]) =>
        (jest.requireActual<typeof import('lib/usdcx/constant')>('lib/usdcx/constant').getUsdcxSourceChain as any)(
          ...args
        )
      );
      mockQuoteExecutorBurnForBudget.mockImplementation((...args: unknown[]) =>
        (
          jest.requireActual<typeof import('lib/usdcx/executor')>('lib/usdcx/executor')
            .quoteExecutorBurnForBudget as any
        )(...args)
      );
      mockBuildExecutorArgs.mockImplementation((...args: unknown[]) =>
        (
          jest.requireActual<typeof import('lib/usdcx/executor')>('lib/usdcx/executor')
            .buildDepositForBurnWithHookAndFeesArgs as any
        )(...args)
      );
    }
  });

  it('rejects 0n effective swap output unless explicitly archived without pushing unsubmitted swap calls, and preserves optional extraToken decimals', async () => {
    const retireSpy = jest.fn(async () => makeBurner());
    const submitSpy = jest.fn(async () => ({
      jobId: `0x${'11'.repeat(32)}` as Hex,
      txHash: `0x${'22'.repeat(32)}` as Hex
    }));

    // 1. Native ETH swap yielding minUsdcOut === 0n rejects instead of silently retiring.
    await expect(
      executeBurnAndSweep({
        accountPublicKey: 'miden-primary',
        origin: 'https://app.uniswap.org',
        burner: makeBurner(),
        destinationMidenAddress: 'miden1dest',
        action: 'retire',
        inventory: {
          chainId: 8453,
          burnerAddress: BURNER,
          nativeWei: 1_000n,
          usdcBalance: 0n,
          liquidErc20s: [],
          nfts: [],
          lpPositions: []
        },
        deps: {
          quoteSwapToUsdc: async () => ({
            calls: [{ to: WETH, value: 0n, data: '0xdead' }],
            estimatedUsdcOut: 500n,
            minUsdcOut: 0n
          }),
          buildReturnToMidenCalls: async () => [],
          submitSweepBatch: submitSpy,
          retireBurner: retireSpy,
          rotateBurner: async () => makeBurner()
        }
      })
    ).rejects.toThrow();
    expect(retireSpy).not.toHaveBeenCalled();

    // 2. Liquid ERC-20 swap yielding effectiveOut <= 0n (estimatedUsdcOut: 1n -> (1n * 99n) / 100n === 0n) rejects.
    const dustToken: Address = '0x9999999999999999999999999999999999999999';
    await expect(
      executeBurnAndSweep({
        accountPublicKey: 'miden-primary',
        origin: 'https://app.uniswap.org',
        burner: makeBurner(),
        destinationMidenAddress: 'miden1dest',
        action: 'retire',
        inventory: {
          chainId: 8453,
          burnerAddress: BURNER,
          nativeWei: 0n,
          usdcBalance: 0n,
          liquidErc20s: [{ tokenAddress: dustToken, symbol: 'DUST', balance: 50n }],
          nfts: [],
          lpPositions: []
        },
        deps: {
          quoteSwapToUsdc: async () => ({
            calls: [{ to: dustToken, value: 0n, data: '0xfeed' }],
            estimatedUsdcOut: 1n
          }),
          buildReturnToMidenCalls: async () => [],
          submitSweepBatch: submitSpy,
          retireBurner: retireSpy,
          rotateBurner: async () => makeBurner()
        }
      })
    ).rejects.toThrow();
    expect(retireSpy).not.toHaveBeenCalled();

    // 3. explicitlyAcknowledgeArchiveWithIlliquidAssets skips zero-out wrap/swap calls cleanly and only bridges positive USDC.
    const bridgeCall = { to: SHIELD_CHAIN_METADATA[8453]!.usdc, value: 0n, data: '0xb001' as Hex };
    const archivedOutcome = await executeBurnAndSweep({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.uniswap.org',
      burner: makeBurner(),
      destinationMidenAddress: 'miden1dest',
      action: 'retire',
      explicitlyAcknowledgeArchiveWithIlliquidAssets: true,
      inventory: {
        chainId: 8453,
        burnerAddress: BURNER,
        nativeWei: 1_000n,
        usdcBalance: 2_000_000n,
        liquidErc20s: [{ tokenAddress: dustToken, symbol: 'DUST', balance: 50n }],
        nfts: [],
        lpPositions: []
      },
      deps: {
        quoteSwapToUsdc: async () => ({
          calls: [{ to: WETH, value: 0n, data: '0xdead' }],
          estimatedUsdcOut: 0n,
          minUsdcOut: 0n
        }),
        buildReturnToMidenCalls: async () => [bridgeCall],
        submitSweepBatch: submitSpy,
        waitForSweepJob: async () => ({ status: 'succeeded' }),
        retireBurner: retireSpy,
        rotateBurner: async () => makeBurner()
      }
    });
    expect(archivedOutcome.status).toBe('completed');
    expect(submitSpy).toHaveBeenCalledWith([bridgeCall]);
    expect(retireSpy).toHaveBeenCalledTimes(1);

    // 4. scanBurnerInventory propagates extraTokenAddresses decimals only when explicitly provided.
    const token6: Address = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const token8: Address = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const tokenUnknown: Address = '0xcccccccccccccccccccccccccccccccccccccccc';
    const encoded = encodeFunctionResult({
      abi: MULTICALL3_ABI,
      functionName: 'aggregate3',
      result: [
        {
          success: true,
          returnData: encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: 'getEthBalance', result: 0n })
        },
        { success: true, returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 0n }) },
        { success: true, returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 0n }) },
        {
          success: true,
          returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 1_000_000n })
        },
        {
          success: true,
          returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 100_000_000n })
        },
        { success: true, returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 42n }) },
        { success: true, returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 0n }) }
      ]
    });
    const inv = await scanBurnerInventory({
      chainId: 8453,
      burnerAddress: BURNER,
      extraTokenAddresses: [
        { address: token6, symbol: 'EURC', decimals: 6 },
        { address: token8, symbol: 'WBTC', decimals: 8 },
        { address: tokenUnknown, symbol: 'UNK' }
      ],
      ethCall: async () => encoded
    });
    expect(inv.liquidErc20s).toEqual([
      { tokenAddress: token6, symbol: 'EURC', balance: 1_000_000n, decimals: 6 },
      { tokenAddress: token8, symbol: 'WBTC', balance: 100_000_000n, decimals: 8 },
      { tokenAddress: tokenUnknown, symbol: 'UNK', balance: 42n }
    ]);
  });

  it('probes cctp-executor deduct fee with minimal quoteExecutorBurn on small balances and rejects post-deduct shortfall cleanly', async () => {
    const baseRelayChain: RelayChainConfig = {
      key: 'base',
      chainId: 8453,
      executor: '0x4444444444444444444444444444444444444444',
      calibur: {
        address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
        runtimeHash: `0x${'22'.repeat(32)}`,
        domainName: 'Calibur',
        domainVersion: '1.0.0'
      },
      maxFeeMicroUsd: 500_000,
      feeRecipient: '0x5555555555555555555555555555555555555555'
    };
    const validAccount = {
      chainId: 8453,
      address: BURNER,
      mode: 'deduct' as const,
      executor: baseRelayChain.executor,
      feeRecipient: baseRelayChain.feeRecipient!,
      needsAuthorization: false,
      authorizationNonce: 0,
      salt: `0x${'00'.repeat(32)}` as Hex,
      sequence: 1n,
      feeTokens: [SHIELD_CHAIN_METADATA[8453]!.usdc],
      allowedTargets: null,
      balances: [],
      relayerFunded: null
    };
    const relayQuote = {
      chainId: 8453,
      token: SHIELD_CHAIN_METADATA[8453]!.usdc,
      recipient: baseRelayChain.feeRecipient!,
      fee: 50_000n,
      gas: 100_000n,
      sequence: 1n,
      validUntil: Math.floor(Date.now() / 1000) + 120,
      signature: `0x${'11'.repeat(65)}` as Hex
    };
    const executorSource = {
      route: 'cctp-executor' as const,
      chain: base,
      domain: 6,
      usdc: SHIELD_CHAIN_METADATA[8453]!.usdc,
      tokenMessengerWithFees: '0x6666666666666666666666666666666666666666' as Address,
      irisApi: 'https://iris-api.circle.com',
      target: {
        domain: 26,
        midenDomain: 4,
        executor: '0x3333333333333333333333333333333333333333' as Address,
        handler: '0x4444444444444444444444444444444444444445' as Address,
        xReserve: '0x7777777777777777777777777777777777777778' as Address,
        usdc: '0x8888888888888888888888888888888888888889' as Address
      }
    };

    mockGetRelayBaseUrl.mockReturnValue('https://relay.example');
    mockGetRelayChain.mockReturnValue(baseRelayChain);
    mockGetBridgeConfigSnapshot.mockReturnValue({ config: {} } as any);
    mockResolveOneClickUsdcPair.mockReturnValue(null);
    mockGetUsdcxSourceChain.mockReturnValue(executorSource as any);
    mockUsdcxRemoteRecipientFor.mockReturnValue(`0x${'12'.repeat(32)}` as Hex);
    mockFetchCctpBurnQuote.mockResolvedValue({
      feeTotalAmount: 150_000n,
      signedQuote: `0x${'cd'.repeat(160)}` as Hex
    });
    mockQuoteExecutorBurn.mockClear();
    mockQuoteExecutorBurnForBudget.mockClear();

    const makeDefaultSweepParams = (usdcBalance: bigint) => ({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.uniswap.org',
      burner: makeBurner(),
      destinationMidenAddress: 'miden1dest',
      action: 'retire' as const,
      inventory: {
        chainId: 8453,
        burnerAddress: BURNER,
        nativeWei: 0n,
        usdcBalance,
        liquidErc20s: [],
        nfts: [],
        lpPositions: []
      },
      deps: {
        submitSweepBatch: async () => ({
          jobId: `0x${'aa'.repeat(32)}` as Hex,
          txHash: `0x${'bb'.repeat(32)}` as Hex
        }),
        waitForSweepJob: async () => ({ status: 'succeeded' as const }),
        retireBurner: async () => makeBurner(),
        rotateBurner: async () => makeBurner()
      }
    });

    try {
      // 1. Small balance <= SHIELD_MAX_FEE_MICRO_USD (400_000n -> sampleUsdc = 1n < 150_000n Circle fee) succeeds cleanly.
      mockFetchRelayAccount.mockResolvedValueOnce(validAccount);
      mockFetchRelayQuote.mockResolvedValueOnce(relayQuote);
      const smallOutcome = await executeBurnAndSweep(makeDefaultSweepParams(400_000n));
      expect(smallOutcome).toMatchObject({ status: 'completed', sweptUsdcAmount: 345_000n });
      expect(mockQuoteExecutorBurn).toHaveBeenCalledTimes(1);
      expect(mockQuoteExecutorBurn).toHaveBeenCalledWith(executorSource, expect.objectContaining({ value: 1n }));

      // 2. Balance just above SHIELD_MAX_FEE_MICRO_USD (600_000n -> sampleUsdc = 100_000n <= 150_000n Circle fee) succeeds cleanly.
      mockQuoteExecutorBurn.mockClear();
      mockFetchRelayAccount.mockResolvedValueOnce(validAccount);
      mockFetchRelayQuote.mockResolvedValueOnce(relayQuote);
      const midOutcome = await executeBurnAndSweep(makeDefaultSweepParams(600_000n));
      expect(midOutcome).toMatchObject({ status: 'completed', sweptUsdcAmount: 545_000n });
      expect(mockQuoteExecutorBurn).toHaveBeenCalledTimes(1);

      // 3. Post-deduct shortfall (180_000n - 55_000n = 125_000n <= 150_000n Circle fee) surfaces explicit balance error with cause.
      mockFetchRelayAccount.mockResolvedValueOnce(validAccount);
      mockFetchRelayQuote.mockResolvedValueOnce(relayQuote);
      let capturedError: unknown;
      try {
        await executeBurnAndSweep(makeDefaultSweepParams(180_000n));
      } catch (e) {
        capturedError = e;
      }
      expect(capturedError).toBeInstanceOf(Error);
      expect((capturedError as Error).message).toMatch(/Burner USDC balance is too low/);
      expect((capturedError as Error & { cause?: unknown }).cause).toBeInstanceOf(
        jest.requireActual<typeof import('lib/usdcx/executor')>('lib/usdcx/executor').UsdcxForwardQuoteUnavailableError
      );
    } finally {
      mockGetRelayBaseUrl.mockImplementation(() =>
        jest.requireActual<typeof import('lib/evm-relay/base-url')>('lib/evm-relay/base-url').getRelayBaseUrl()
      );
      mockGetRelayChain.mockImplementation((...args: unknown[]) =>
        (
          jest.requireActual<typeof import('lib/remote-config/values')>('lib/remote-config/values').getRelayChain as any
        )(...args)
      );
      mockFetchRelayAccount.mockImplementation((...args: unknown[]) =>
        (jest.requireActual<typeof import('lib/evm-relay/client')>('lib/evm-relay/client').fetchRelayAccount as any)(
          ...args
        )
      );
      mockFetchRelayQuote.mockImplementation((...args: unknown[]) =>
        (jest.requireActual<typeof import('lib/evm-relay/client')>('lib/evm-relay/client').fetchRelayQuote as any)(
          ...args
        )
      );
      mockGetBridgeConfigSnapshot.mockImplementation(() =>
        jest
          .requireActual<typeof import('lib/remote-config/runtime')>('lib/remote-config/runtime')
          .getBridgeConfigSnapshot()
      );
      mockResolveOneClickUsdcPair.mockImplementation((...args: unknown[]) =>
        (jest.requireActual<typeof import('./constants')>('./constants').resolveOneClickUsdcPair as any)(...args)
      );
      mockGetUsdcxSourceChain.mockImplementation((...args: unknown[]) =>
        (jest.requireActual<typeof import('lib/usdcx/constant')>('lib/usdcx/constant').getUsdcxSourceChain as any)(
          ...args
        )
      );
      mockUsdcxRemoteRecipientFor.mockImplementation((...args: unknown[]) =>
        (
          jest.requireActual<typeof import('lib/usdcx/deposit-target')>('lib/usdcx/deposit-target')
            .usdcxRemoteRecipientFor as any
        )(...args)
      );
      mockFetchCctpBurnQuote.mockImplementation((...args: unknown[]) =>
        (jest.requireActual<typeof import('lib/usdcx/cctp')>('lib/usdcx/cctp').fetchCctpBurnQuote as any)(...args)
      );
    }
  });
});
