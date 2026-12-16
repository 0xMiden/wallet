/**
 * @jest-environment node
 */
import { decodeFunctionData, encodeFunctionResult, erc20Abi, parseAbi, type Address, type Hex } from 'viem';
import { base } from 'viem/chains';

import type { IShieldBurner } from 'lib/miden/db/types';

import { SHIELD_CANONICAL_MULTICALL3, SHIELD_CHAIN_METADATA, resolveOneClickUsdcPair } from './constants';
import {
  SHIELD_UNISWAP_V3_POSITION_MANAGERS,
  buildDefaultReturnToMidenCalls,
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
  quoteExecutorBurnForBudget: (...args: unknown[]) => mockQuoteExecutorBurnForBudget(...args),
  buildDepositForBurnWithHookAndFeesArgs: (...args: unknown[]) => mockBuildExecutorArgs(...args)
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
          expect(totalUsdcAmount).toBe(11_500_000n);
          return [{ to: SHIELD_CHAIN_METADATA[8453]!.usdc, value: 0n, data: '0xbb' }];
        },
        submitSweepBatch: submitSpy,
        retireBurner: async () => retired,
        rotateBurner: async () => rotated
      }
    });

    expect(outcome).toEqual({
      status: 'completed',
      sweptUsdcAmount: 11_500_000n,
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
          retireBurner,
          rotateBurner: async () => makeBurner()
        }
      })
    ).rejects.toThrow('too low to cover the relay sweep fee');
  });
});
