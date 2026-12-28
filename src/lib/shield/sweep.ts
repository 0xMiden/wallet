import { encodeFunctionData, erc20Abi, isAddress, parseAbi, type Address, type Hex } from 'viem';

import { getRelayBaseUrl } from 'lib/evm-relay/base-url';
import { STANDARD_NONCE_KEY, type BatchCall } from 'lib/evm-relay/batch';
import { fetchRelayAccount, fetchRelayQuote } from 'lib/evm-relay/client';
import {
  SHIELD_MAX_FEE_MICRO_USD,
  assertRelayAccountMatches,
  assertRelayQuoteMatches,
  assertRelayTakesFeeToken
} from 'lib/evm-relay/guards';
import type { IShieldBurner, IShieldRelayJob } from 'lib/miden/db/types';
import { requestOneClickQuote } from 'lib/one-click/client';
import { getNearIntentsConfig } from 'lib/one-click/config';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { getRelayChain } from 'lib/remote-config/values';
import { getUsdcxRemoteDomain, getUsdcxSourceChain } from 'lib/usdcx/constant';
import { usdcxRemoteRecipientFor } from 'lib/usdcx/deposit-target';
import { USDCX_DEPOSIT_HOOK_DATA, USDCX_DEPOSIT_MAX_FEE, XRESERVE_ABI } from 'lib/usdcx/protocol';

import { resolveOneClickUsdcPair, resolveShieldUsdcAddress, shieldChainById } from './constants';
import { readMulticallNativeAndTokens } from './multicall';

const WETH_DEPOSIT_ABI = parseAbi(['function deposit() payable']);

/** Canonical Uniswap v3 NonfungiblePositionManager contracts checked inside Multicall3 for LP NFTs. */
export const SHIELD_UNISWAP_V3_POSITION_MANAGERS: Readonly<Record<number, Address>> = {
  1: '0xc36442b4a4522e871399cd717abdd847ab11fe88',
  10: '0xc36442b4a4522e871399cd717abdd847ab11fe88',
  137: '0xc36442b4a4522e871399cd717abdd847ab11fe88',
  8453: '0x03a520b32c04bf3beef7beb72e919cf822ed34f1',
  42161: '0xc36442b4a4522e871399cd717abdd847ab11fe88'
};

export interface ShieldErc20Holding {
  tokenAddress: Address;
  symbol: string;
  balance: bigint;
  decimals?: number;
  isWrappedNative?: boolean;
}

export interface ShieldNftHolding {
  contractAddress: Address;
  tokenId: string;
  standard: 'erc721' | 'erc1155';
  name?: string;
}

export interface ShieldLpHolding {
  contractAddress: Address;
  description: string;
}

export interface ShieldBurnerInventory {
  chainId: number;
  burnerAddress: Address;
  nativeWei: bigint;
  usdcBalance: bigint;
  liquidErc20s: ShieldErc20Holding[];
  nfts: ShieldNftHolding[];
  lpPositions: ShieldLpHolding[];
}

export interface SweepSafetyGateResult {
  canProceed: boolean;
  blockedReason?: 'illiquid_assets_present';
  nfts: ShieldNftHolding[];
  lpPositions: ShieldLpHolding[];
}

/**
 * Queries native balance, USDC balance, wrapped native balance, and extra ERC-20 holdings in one Multicall3 eth_call.
 */
export async function scanBurnerInventory(params: {
  chainId: number;
  burnerAddress: Address;
  extraTokenAddresses?: Array<{ address: Address; symbol: string; decimals?: number }>;
  ethCall: (to: Address, data: Hex) => Promise<Hex>;
  detectIlliquidAssets?: (
    chainId: number,
    burnerAddress: Address
  ) => Promise<{ nfts: ShieldNftHolding[]; lpPositions: ShieldLpHolding[] }>;
}): Promise<ShieldBurnerInventory> {
  const chainMeta = shieldChainById(params.chainId);
  if (!chainMeta) throw new Error(`Unsupported Shield chain ${params.chainId}`);

  const usdcAddress = (resolveShieldUsdcAddress(params.chainId) ?? chainMeta.usdc).toLowerCase() as Address;
  const seenAddresses = new Set<string>();
  const tokenSpecs: Array<{
    address: Address;
    symbol: string;
    isUsdc?: boolean;
    isWrapped?: boolean;
    decimals?: number;
  }> = [];
  const addTokenSpec = (spec: {
    address: Address;
    symbol: string;
    isUsdc?: boolean;
    isWrapped?: boolean;
    decimals?: number;
  }): void => {
    const lower = spec.address.toLowerCase() as Address;
    if (seenAddresses.has(lower)) return;
    seenAddresses.add(lower);
    tokenSpecs.push({ ...spec, address: lower });
  };
  addTokenSpec({ address: usdcAddress, symbol: 'USDC', isUsdc: true });
  addTokenSpec({ address: chainMeta.wrappedNative, symbol: chainMeta.wrappedSymbol, isWrapped: true });
  for (const t of params.extraTokenAddresses ?? []) {
    addTokenSpec({
      address: t.address,
      symbol: t.symbol,
      ...(t.decimals !== undefined ? { decimals: t.decimals } : {})
    });
  }

  const npmAddr = !params.detectIlliquidAssets ? SHIELD_UNISWAP_V3_POSITION_MANAGERS[params.chainId] : undefined;
  const queryAddresses = npmAddr ? [...tokenSpecs.map(s => s.address), npmAddr] : tokenSpecs.map(s => s.address);

  const results = await readMulticallNativeAndTokens(params.ethCall, [
    { account: params.burnerAddress, tokens: queryAddresses }
  ]);
  const mc = results[0];
  if (!mc || mc.tokenBalances.length !== queryAddresses.length) {
    throw new Error('Multicall3 returned incomplete burner inventory');
  }
  const nativeWei = mc.nativeWei;

  let usdcBalance = 0n;
  const liquidErc20s: ShieldErc20Holding[] = [];
  tokenSpecs.forEach((spec, idx) => {
    const balance = mc.tokenBalances[idx];
    if (balance === undefined) {
      throw new Error(`Missing Multicall3 balance for token ${spec.address}`);
    }
    if (spec.isUsdc) {
      usdcBalance = balance;
    } else if (balance > 0n) {
      liquidErc20s.push({
        tokenAddress: spec.address,
        symbol: spec.symbol,
        balance,
        ...(spec.decimals !== undefined ? { decimals: spec.decimals } : {}),
        ...(spec.isWrapped !== undefined ? { isWrappedNative: spec.isWrapped } : {})
      });
    }
  });

  let illiquid: { nfts: ShieldNftHolding[]; lpPositions: ShieldLpHolding[] };
  if (params.detectIlliquidAssets) {
    illiquid = await params.detectIlliquidAssets(params.chainId, params.burnerAddress);
  } else {
    const lpPositions: ShieldLpHolding[] = [];
    const nfts: ShieldNftHolding[] = [];
    if (npmAddr) {
      const lpCount = mc.tokenBalances[tokenSpecs.length];
      if (lpCount === undefined) {
        throw new Error(`Missing Multicall3 LP position count for ${npmAddr}`);
      }
      if (lpCount > 0n) {
        lpPositions.push({
          contractAddress: npmAddr,
          description: `Uniswap v3 LP (${lpCount.toString()})`
        });
      }
    }
    illiquid = { nfts, lpPositions };
  }

  return {
    chainId: params.chainId,
    burnerAddress: params.burnerAddress,
    nativeWei,
    usdcBalance,
    liquidErc20s,
    nfts: illiquid.nfts,
    lpPositions: illiquid.lpPositions
  };
}

/**
 * Builds the default EVM -> Miden USDC return bridge call sequence for Burn & Sweep
 * via configured 1Click or Circle xReserve bridge routes. Never returns empty calls for positive amounts.
 */
export async function buildDefaultReturnToMidenCalls(params: {
  chainId: number;
  burnerAddress: Address;
  totalUsdcAmount: bigint;
  destinationMidenAddress: string;
  dry?: boolean;
}): Promise<BatchCall[]> {
  if (params.totalUsdcAmount <= 0n) return [];
  const chainMeta = shieldChainById(params.chainId);
  if (!chainMeta) throw new Error(`Unsupported Shield chain ${params.chainId}`);

  const snapshot = getBridgeConfigSnapshot();
  const nearCfg = getNearIntentsConfig(snapshot);
  const pair = resolveOneClickUsdcPair(nearCfg, params.chainId);
  if (nearCfg && pair) {
    let depositAddress: string | undefined;
    if (params.dry) {
      // Dry probes construct representative transfer calldata without issuing a live 1Click quote.
      depositAddress = params.burnerAddress;
    } else {
      const deadline = new Date(Date.now() + 10 * 60_000).toISOString();
      const quoteRes = await requestOneClickQuote(
        nearCfg,
        {
          originAsset: pair.evmUsdcAsset,
          destinationAsset: pair.midenAsset,
          amount: params.totalUsdcAmount.toString(),
          refundTo: params.burnerAddress,
          recipient: params.destinationMidenAddress,
          deadline,
          slippageTolerance: 100
        },
        false
      );
      depositAddress = quoteRes.quote?.depositAddress;
    }
    if (!depositAddress || !isAddress(depositAddress) || /^0x0{40}$/i.test(depositAddress)) {
      throw new Error('1Click return quote did not return a valid deposit address');
    }
    const usdcContractRaw = pair.evmUsdcAsset.contractAddress;
    if (usdcContractRaw && !isAddress(usdcContractRaw)) {
      throw new Error('1Click return asset has an invalid EVM contract address');
    }
    const transferUsdc = usdcContractRaw
      ? (usdcContractRaw.toLowerCase() as Address)
      : (resolveShieldUsdcAddress(params.chainId) ?? chainMeta.usdc);
    return [
      {
        to: transferUsdc,
        value: 0n,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'transfer',
          args: [depositAddress.toLowerCase() as Address, params.totalUsdcAmount]
        }).toLowerCase() as Hex
      }
    ];
  }

  let source: ReturnType<typeof getUsdcxSourceChain> | null = null;
  try {
    source = getUsdcxSourceChain(params.chainId);
  } catch {
    source = null;
  }

  if (source?.route === 'xreserve') {
    const midenDomain = getUsdcxRemoteDomain() ?? source.midenDomain;
    if (typeof midenDomain !== 'number') {
      throw new Error('Miden xReserve destination domain is not configured');
    }
    const remoteRecipient = usdcxRemoteRecipientFor(params.destinationMidenAddress);
    return [
      {
        to: source.usdc,
        value: 0n,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'approve',
          args: [source.xReserve, params.totalUsdcAmount]
        }).toLowerCase() as Hex
      },
      {
        to: source.xReserve,
        value: 0n,
        data: encodeFunctionData({
          abi: XRESERVE_ABI,
          functionName: 'depositToRemote',
          args: [
            params.totalUsdcAmount,
            midenDomain,
            remoteRecipient,
            source.usdc,
            USDCX_DEPOSIT_MAX_FEE,
            USDCX_DEPOSIT_HOOK_DATA
          ]
        }).toLowerCase() as Hex
      }
    ];
  } else if (source?.route === 'cctp-executor') {
    const [
      {
        buildDepositForBurnWithHookAndFeesArgs,
        buildExecutorBurnIntent,
        quoteExecutorBurn,
        quoteExecutorBurnForBudget
      },
      { TOKEN_MESSENGER_WITH_FEES_ABI }
    ] = await Promise.all([import('lib/usdcx/executor'), import('lib/usdcx/protocol')]);
    const remoteRecipient = usdcxRemoteRecipientFor(params.destinationMidenAddress);
    let plan: Awaited<ReturnType<typeof quoteExecutorBurnForBudget>>;
    if (params.dry) {
      // Dry probes use one minimal Circle quote so small-balance deduct sweeps never fail on budget <= feeTotalAmount.
      const dryIntent = buildExecutorBurnIntent('0.000001', source, remoteRecipient, params.burnerAddress);
      const dryQuote = await quoteExecutorBurn(source, dryIntent);
      plan = { intent: dryIntent, quote: dryQuote };
    } else {
      plan = await quoteExecutorBurnForBudget(params.totalUsdcAmount, source, remoteRecipient, params.burnerAddress);
    }
    const approveAmount = plan.intent.value + plan.quote.feeTotalAmount;
    const burnArgs = buildDepositForBurnWithHookAndFeesArgs(source, plan.intent, plan.quote, params.burnerAddress);
    return [
      {
        to: source.usdc,
        value: 0n,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'approve',
          args: [source.tokenMessengerWithFees, approveAmount]
        }).toLowerCase() as Hex
      },
      {
        to: source.tokenMessengerWithFees,
        value: 0n,
        data: encodeFunctionData({
          abi: TOKEN_MESSENGER_WITH_FEES_ABI,
          functionName: 'depositForBurnWithHookAndFees',
          args: burnArgs
        }).toLowerCase() as Hex
      }
    ];
  }

  throw new Error(
    `No return-to-Miden bridge rail is configured for ${chainMeta.shortName}. Transfer USDC manually before retiring.`
  );
}

/**
 * Hard safety gate before retiring or rotating a Shield burner: blocks destructive retirement if non-zero
 * NFTs or LP positions remain unless user has explicitly acknowledged moving the burner to Retired Shields.
 */
export function evaluateSweepSafetyGate(
  inventory: Pick<ShieldBurnerInventory, 'nfts' | 'lpPositions'>,
  options?: { explicitlyAcknowledgeArchiveWithIlliquidAssets?: boolean }
): SweepSafetyGateResult {
  const hasIlliquid = inventory.nfts.length > 0 || inventory.lpPositions.length > 0;
  if (hasIlliquid && !options?.explicitlyAcknowledgeArchiveWithIlliquidAssets) {
    return {
      canProceed: false,
      blockedReason: 'illiquid_assets_present',
      nfts: inventory.nfts,
      lpPositions: inventory.lpPositions
    };
  }
  return {
    canProceed: true,
    nfts: inventory.nfts,
    lpPositions: inventory.lpPositions
  };
}

export interface ExecuteBurnAndSweepParams {
  accountPublicKey: string;
  origin: string;
  burner: IShieldBurner;
  destinationMidenAddress: string;
  inventory: ShieldBurnerInventory;
  action: 'retire' | 'rotate';
  explicitlyAcknowledgeArchiveWithIlliquidAssets?: boolean;
  deps: {
    quoteSwapToUsdc?: (params: {
      chainId: number;
      burnerAddress: Address;
      tokenIn: Address;
      amountIn: bigint;
    }) => Promise<{ calls: BatchCall[]; estimatedUsdcOut: bigint; minUsdcOut?: bigint }>;
    buildReturnToMidenCalls?: (params: {
      chainId: number;
      burnerAddress: Address;
      totalUsdcAmount: bigint;
      destinationMidenAddress: string;
      dry?: boolean;
    }) => Promise<BatchCall[]>;
    estimateDeductFeeUsdc?: (params: {
      chainId: number;
      burnerAddress: Address;
      swapCalls: BatchCall[];
      availableUsdc: bigint;
      buildSampleBridgeCalls: (sampleUsdcAmount: bigint) => Promise<BatchCall[]>;
    }) => Promise<bigint>;
    submitSweepBatch: (calls: BatchCall[]) => Promise<{ jobId: Hex; txHash: Hex }>;
    waitForSweepJob?: (jobId: Hex) => Promise<
      | {
          status: IShieldRelayJob['status'];
          txHash?: Hex;
          finalTxHash?: Hex;
          sentHashes?: Hex[];
        }
      | undefined
    >;
    retireBurner: (accountPublicKey: string, origin: string) => Promise<IShieldBurner>;
    rotateBurner: (accountPublicKey: string, origin: string, chainId: number) => Promise<IShieldBurner>;
  };
}

/**
 * Probes whether a relay chain runs in `deduct` mode and quotes the USDC relay fee + 10% headroom
 * so a full-balance sweep leaves enough USDC in the burner to pay the relayer fee call.
 */
export async function estimateShieldSweepDeductFeeUsdc(params: {
  chainId: number;
  burnerAddress: Address;
  swapCalls: BatchCall[];
  availableUsdc: bigint;
  buildSampleBridgeCalls: (sampleUsdcAmount: bigint) => Promise<BatchCall[]>;
}): Promise<bigint> {
  const chainMeta = shieldChainById(params.chainId);
  if (!chainMeta || params.availableUsdc <= 0n) return 0n;
  const relayChain = getRelayChain(params.chainId);
  if (!getRelayBaseUrl() || !relayChain) return 0n;

  const account = await fetchRelayAccount({
    chainId: params.chainId,
    address: params.burnerAddress,
    nonceKey: STANDARD_NONCE_KEY
  });
  assertRelayAccountMatches(account, relayChain, params.burnerAddress);
  if (account.mode !== 'deduct') return 0n;

  const usdcAddress = resolveShieldUsdcAddress(params.chainId) ?? chainMeta.usdc;
  assertRelayTakesFeeToken(account, usdcAddress);

  const sampleUsdc =
    params.availableUsdc > SHIELD_MAX_FEE_MICRO_USD ? params.availableUsdc - SHIELD_MAX_FEE_MICRO_USD : 1n;
  const sampleBridgeCalls = await params.buildSampleBridgeCalls(sampleUsdc);
  const quote = await fetchRelayQuote({
    chainId: params.chainId,
    evmAddress: params.burnerAddress,
    calls: [...params.swapCalls, ...sampleBridgeCalls],
    feeToken: usdcAddress,
    nonceKey: STANDARD_NONCE_KEY
  });
  const nowSec = Math.floor(Date.now() / 1000);
  assertRelayQuoteMatches(
    quote,
    relayChain,
    usdcAddress,
    { decimals: 6, priceMicroUsd: 1_000_000n },
    nowSec,
    SHIELD_MAX_FEE_MICRO_USD
  );
  return quote.fee + (quote.fee + 9n) / 10n;
}

export type BurnAndSweepOutcome =
  | {
      status: 'blocked_illiquid_assets';
      nfts: ShieldNftHolding[];
      lpPositions: ShieldLpHolding[];
    }
  | {
      status: 'pending_settlement';
      sweptUsdcAmount: bigint;
      sweepTxHash?: Hex;
      sweepJobId?: Hex;
      resultingBurner: IShieldBurner;
    }
  | {
      status: 'completed';
      sweptUsdcAmount: bigint;
      sweepTxHash?: Hex;
      sweepJobId?: Hex;
      resultingBurner: IShieldBurner;
    };

export async function executeBurnAndSweep(params: ExecuteBurnAndSweepParams): Promise<BurnAndSweepOutcome> {
  const gate = evaluateSweepSafetyGate(params.inventory, {
    explicitlyAcknowledgeArchiveWithIlliquidAssets: params.explicitlyAcknowledgeArchiveWithIlliquidAssets
  });
  if (!gate.canProceed) {
    return {
      status: 'blocked_illiquid_assets',
      nfts: gate.nfts,
      lpPositions: gate.lpPositions
    };
  }

  const chainMeta = shieldChainById(params.inventory.chainId);
  if (!chainMeta) throw new Error(`Unsupported Shield chain ${params.inventory.chainId}`);

  const estimateDeductFeeUsdc = params.deps.estimateDeductFeeUsdc ?? estimateShieldSweepDeductFeeUsdc;
  const buildReturnToMidenCalls = params.deps.buildReturnToMidenCalls ?? buildDefaultReturnToMidenCalls;

  const batchCalls: BatchCall[] = [];
  let totalUsdcToSweep = params.inventory.usdcBalance;

  if (params.inventory.nativeWei > 0n) {
    if (!params.deps.quoteSwapToUsdc) {
      if (!params.explicitlyAcknowledgeArchiveWithIlliquidAssets) {
        throw new Error(`Swap ${chainMeta.nativeSymbol} to USDC before sweeping, or confirm the archive override.`);
      }
    } else {
      const nativeSwap = await params.deps.quoteSwapToUsdc({
        chainId: params.inventory.chainId,
        burnerAddress: params.burner.address,
        tokenIn: chainMeta.wrappedNative,
        amountIn: params.inventory.nativeWei
      });
      const effectiveOut = nativeSwap.minUsdcOut ?? (nativeSwap.estimatedUsdcOut * 99n) / 100n;
      if (effectiveOut <= 0n) {
        if (!params.explicitlyAcknowledgeArchiveWithIlliquidAssets) {
          throw new Error(
            `Swap ${chainMeta.nativeSymbol} to USDC returned zero output; confirm the archive override to skip.`
          );
        }
      } else {
        const wrapData = encodeFunctionData({
          abi: WETH_DEPOSIT_ABI,
          functionName: 'deposit'
        }).toLowerCase() as Hex;
        batchCalls.push({
          to: chainMeta.wrappedNative,
          value: params.inventory.nativeWei,
          data: wrapData
        });
        batchCalls.push(...nativeSwap.calls);
        totalUsdcToSweep += effectiveOut;
      }
    }
  }

  for (const token of params.inventory.liquidErc20s) {
    if (token.balance <= 0n) continue;
    if (!params.deps.quoteSwapToUsdc) {
      if (params.explicitlyAcknowledgeArchiveWithIlliquidAssets) continue;
      throw new Error(`Swap ${token.symbol} to USDC before sweeping, or confirm the archive override.`);
    }
    const swap = await params.deps.quoteSwapToUsdc({
      chainId: params.inventory.chainId,
      burnerAddress: params.burner.address,
      tokenIn: token.tokenAddress,
      amountIn: token.balance
    });
    const effectiveOut = swap.minUsdcOut ?? (swap.estimatedUsdcOut * 99n) / 100n;
    if (effectiveOut <= 0n) {
      if (params.explicitlyAcknowledgeArchiveWithIlliquidAssets) continue;
      throw new Error(`Swap ${token.symbol} to USDC returned zero output; confirm the archive override to skip.`);
    }
    batchCalls.push(...swap.calls);
    totalUsdcToSweep += effectiveOut;
  }

  let sweepJobId: Hex | undefined;
  let sweepTxHash: Hex | undefined;
  let sweptUsdcAmount = totalUsdcToSweep;
  if (totalUsdcToSweep > 0n) {
    const feeReserve = await estimateDeductFeeUsdc({
      chainId: params.inventory.chainId,
      burnerAddress: params.burner.address,
      swapCalls: [...batchCalls],
      availableUsdc: totalUsdcToSweep,
      buildSampleBridgeCalls: sampleUsdcAmount =>
        buildReturnToMidenCalls({
          chainId: params.inventory.chainId,
          burnerAddress: params.burner.address,
          totalUsdcAmount: sampleUsdcAmount,
          destinationMidenAddress: params.destinationMidenAddress,
          dry: true
        })
    });
    if (feeReserve > 0n) {
      if (feeReserve >= totalUsdcToSweep) {
        throw new Error('Burner USDC balance is too low to cover the relay sweep fee');
      }
      sweptUsdcAmount = totalUsdcToSweep - feeReserve;
    }
    let bridgeCalls: BatchCall[];
    try {
      bridgeCalls = await buildReturnToMidenCalls({
        chainId: params.inventory.chainId,
        burnerAddress: params.burner.address,
        totalUsdcAmount: sweptUsdcAmount,
        destinationMidenAddress: params.destinationMidenAddress
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'UsdcxForwardQuoteUnavailableError') {
        throw new Error('Burner USDC balance is too low to cover the relay and bridge sweep fees', { cause: err });
      }
      throw err;
    }
    batchCalls.push(...bridgeCalls);
    if (batchCalls.length > 0) {
      const submitted = await params.deps.submitSweepBatch(batchCalls);
      sweepJobId = submitted.jobId;
      sweepTxHash = submitted.txHash;
      const settled = params.deps.waitForSweepJob ? await params.deps.waitForSweepJob(sweepJobId) : undefined;
      sweepTxHash = settled?.finalTxHash ?? settled?.txHash ?? settled?.sentHashes?.at(-1) ?? sweepTxHash;
      if (!settled || settled.status === 'pending') {
        return {
          status: 'pending_settlement',
          sweptUsdcAmount,
          sweepJobId,
          sweepTxHash,
          resultingBurner: params.burner
        };
      }
      if (settled.status === 'reverted' || settled.status === 'expired') {
        throw new Error(`Shield sweep batch ${settled.status} (job ${sweepJobId})`);
      }
    }
  }

  const resultingBurner =
    params.action === 'rotate'
      ? await params.deps.rotateBurner(params.accountPublicKey, params.origin, params.burner.chainId)
      : await params.deps.retireBurner(params.accountPublicKey, params.origin);

  return {
    status: 'completed',
    sweptUsdcAmount,
    sweepJobId,
    sweepTxHash,
    resultingBurner
  };
}
