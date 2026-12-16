import BigNumber from 'bignumber.js';
import { encodeFunctionData, erc20Abi, type Address, type Hex } from 'viem';

import type { BatchCall } from 'lib/evm-relay/batch';
import type { IShieldBurner, IUsdcxNetworkFeeBudget, ShieldApprovalRecord } from 'lib/miden/db/types';
import { requestOneClickQuote } from 'lib/one-click/client';
import { initiateOneClickMidenDeposit } from 'lib/one-click/tracking';
import type { NearIntentsConfig, OneClickAsset } from 'lib/one-click/types';
import type { ShieldTransitRingStatus } from 'lib/shared/types';
import { initiateUsdcxBurn } from 'lib/usdcx/burn';

import { ERC721_APPROVAL_ALL_ABI, PERMIT2_APPROVE_ABI, SHIELD_CANONICAL_PERMIT2 } from './constants';

export interface MaxFundableResult {
  baseUnits: bigint;
  formatted: string;
}

/**
 * Floors available Miden balance using ROUND_DOWN so Shield UI never overstates fundable funds.
 * Intentionally uncapped: any amount up to the user's available balance can be funded.
 */
export function computeMaxFundableFromMiden(availableBaseUnits: bigint, decimals = 6): MaxFundableResult {
  if (availableBaseUnits <= 0n) {
    return { baseUnits: 0n, formatted: '0' };
  }
  const scale = new BigNumber(10).pow(decimals);
  const human = new BigNumber(availableBaseUnits.toString()).div(scale).integerValue(BigNumber.ROUND_DOWN);
  const flooredHuman = new BigNumber(availableBaseUnits.toString()).div(scale);
  // Keep 2 decimal places floored (e.g. 12.349 -> "12.34") without ever rounding up past availableBaseUnits.
  const twoDp = flooredHuman.decimalPlaces(2, BigNumber.ROUND_DOWN);
  const exactFromTwoDp = twoDp.times(scale).integerValue(BigNumber.ROUND_DOWN);
  return {
    baseUnits: BigInt(exactFromTwoDp.toFixed(0)),
    formatted: twoDp.gt(0) ? twoDp.toFixed() : human.toFixed()
  };
}

export function normalizeRequestedFundBaseUnits(
  requestedUsd: string,
  availableBaseUnits: bigint,
  decimals = 6
): bigint {
  const parsed = new BigNumber(requestedUsd.trim());
  if (!parsed.isFinite() || parsed.lte(0)) {
    throw new RangeError('Funding amount must be greater than zero');
  }
  const scale = new BigNumber(10).pow(decimals);
  const baseUnits = BigInt(parsed.times(scale).integerValue(BigNumber.ROUND_DOWN).toFixed(0));
  if (baseUnits <= 0n) {
    throw new RangeError('Funding amount is below minimum unit precision');
  }
  if (baseUnits > availableBaseUnits) {
    throw new RangeError('Funding amount exceeds available Miden balance');
  }
  return baseUnits;
}

export type DirtyApprovalFundingAction = 'prompt' | 'revoke-and-fund' | 'rotate';

export interface DirtyApprovalGuardResult {
  blocked: boolean;
  activeApprovals: ShieldApprovalRecord[];
}

export function evaluateFundingDirtyGuard(
  burner: Pick<IShieldBurner, 'dirtyApprovals' | 'activeApprovals'>,
  action: DirtyApprovalFundingAction = 'prompt'
): DirtyApprovalGuardResult {
  if (burner.dirtyApprovals && action === 'prompt') {
    return { blocked: true, activeApprovals: burner.activeApprovals };
  }
  return { blocked: false, activeApprovals: burner.activeApprovals };
}

/** Builds atomic ERC-20 `approve(spender, 0)`, Permit2 `approve(..., 0, 0)`, and NFT `setApprovalForAll(spender, false)` revoke calls. */
export function buildRevokeApprovalCalls(approvals: readonly ShieldApprovalRecord[], chainId?: number): BatchCall[] {
  const scoped = chainId === undefined ? approvals : approvals.filter(a => a.chainId === chainId);
  return scoped.map(rec => {
    if (rec.standard === 'permit2') {
      return {
        to: SHIELD_CANONICAL_PERMIT2,
        value: 0n,
        data: encodeFunctionData({
          abi: PERMIT2_APPROVE_ABI,
          functionName: 'approve',
          args: [rec.tokenAddress, rec.spender, 0n, 0]
        }).toLowerCase() as Hex
      };
    }
    return {
      to: rec.tokenAddress.toLowerCase() as Address,
      value: 0n,
      data: (rec.standard === 'nft-all'
        ? encodeFunctionData({
            abi: ERC721_APPROVAL_ALL_ABI,
            functionName: 'setApprovalForAll',
            args: [rec.spender, false]
          })
        : encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [rec.spender, 0n] })
      ).toLowerCase() as Hex
    };
  });
}

export interface TransitResolution {
  senderPublicKey: string;
  usedTransitRing: boolean;
  transitIndex?: number;
  fallbackReason?: ShieldTransitRingStatus['reason'];
}

const transitFundingQueues = new Map<string, Promise<unknown>>();

/** Validates that an optional Transit Ring slot index is a non-negative safe integer. */
function assertValidTransitSlotIndex(transitSlotIndex?: number): void {
  if (transitSlotIndex !== undefined && (!Number.isSafeInteger(transitSlotIndex) || transitSlotIndex < 0)) {
    throw new RangeError('transitSlotIndex must be a non-negative safe integer');
  }
}

/** Serializes transit balance checks, top-up hops, and spends per (accountPublicKey, transitIndex) slot. */
function enqueueTransitFundingOp<T>(queueKey: string, task: () => Promise<T>): Promise<T> {
  const prev = transitFundingQueues.get(queueKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  transitFundingQueues.set(queueKey, tail);
  void tail.finally(() => {
    if (transitFundingQueues.get(queueKey) === tail) {
      transitFundingQueues.delete(queueKey);
    }
  });
  return next;
}

export async function resolveTransitFundingSource(params: {
  accountPublicKey: string;
  preferTransitRing?: boolean;
  transitSlotIndex?: number;
  getTransitRingStatus: (accountPublicKey: string) => Promise<ShieldTransitRingStatus>;
  ensureTransitRing: (accountPublicKey: string) => Promise<ShieldTransitRingStatus>;
}): Promise<TransitResolution> {
  assertValidTransitSlotIndex(params.transitSlotIndex);
  if (!params.preferTransitRing) {
    return { senderPublicKey: params.accountPublicKey, usedTransitRing: false };
  }
  let status = await params.getTransitRingStatus(params.accountPublicKey);
  if (status.enabled && status.accounts.length === 0) {
    status = await params.ensureTransitRing(params.accountPublicKey);
  }
  if (!status.enabled || status.accounts.length === 0) {
    return {
      senderPublicKey: params.accountPublicKey,
      usedTransitRing: false,
      fallbackReason: status.reason
    };
  }
  const slot = (params.transitSlotIndex ?? 0) % status.accounts.length;
  const chosen = status.accounts[slot];
  if (!chosen) {
    return { senderPublicKey: params.accountPublicKey, usedTransitRing: false };
  }
  return {
    senderPublicKey: chosen.accountId,
    usedTransitRing: true,
    transitIndex: chosen.transitIndex
  };
}

export interface FundShieldBurnerParams {
  accountPublicKey: string;
  origin: string;
  chainId: number;
  amountUsd: string;
  availableMidenBaseUnits: bigint;
  faucetId: string;
  burner: IShieldBurner;
  dirtyAction?: DirtyApprovalFundingAction;
  rail: 'xreserve' | 'one-click';
  networkFeeBudget?: IUsdcxNetworkFeeBudget;
  nearIntentsConfig?: NearIntentsConfig;
  midenAsset?: OneClickAsset;
  evmUsdcAsset?: OneClickAsset;
  preferTransitRing?: boolean;
  transitSlotIndex?: number;
  deps: {
    rotateBurner: (accountPublicKey: string, origin: string, chainId: number) => Promise<IShieldBurner>;
    revokeDirtyApprovals?: (burner: IShieldBurner, calls: BatchCall[]) => Promise<void>;
    onApprovalsUpdated?: (burner: IShieldBurner, remainingApprovals: ShieldApprovalRecord[]) => Promise<void>;
    getTransitRingStatus: (accountPublicKey: string) => Promise<ShieldTransitRingStatus>;
    ensureTransitRing: (accountPublicKey: string) => Promise<ShieldTransitRingStatus>;
    getTransitBalance?: (transitAccountId: string, faucetId: string) => Promise<bigint>;
    transferToTransit?: (params: {
      fromAccountPublicKey: string;
      toTransitAccountId: string;
      faucetId: string;
      amount: bigint;
    }) => Promise<string>;
    runUsdcxBurn?: typeof initiateUsdcxBurn;
    requestOneClickQuote?: typeof requestOneClickQuote;
    initiateOneClickDeposit?: typeof initiateOneClickMidenDeposit;
    networkName?: string;
    accountAddress?: string;
  };
}

export type FundShieldBurnerOutcome =
  | {
      status: 'blocked_dirty_approvals';
      activeApprovals: ShieldApprovalRecord[];
    }
  | {
      status: 'submitted';
      txId: string;
      burner: IShieldBurner;
      amountBaseUnits: bigint;
      usedTransitRing: boolean;
      senderPublicKey: string;
    };

export async function fundShieldBurner(params: FundShieldBurnerParams): Promise<FundShieldBurnerOutcome> {
  assertValidTransitSlotIndex(params.transitSlotIndex);

  const { burner, dirtyAction = 'prompt' } = params;
  const guard = evaluateFundingDirtyGuard(burner, dirtyAction);
  if (guard.blocked) {
    return { status: 'blocked_dirty_approvals', activeApprovals: guard.activeApprovals };
  }

  const amountBaseUnits = normalizeRequestedFundBaseUnits(params.amountUsd, params.availableMidenBaseUnits, 6);
  let railConfig:
    | { rail: 'xreserve'; networkFeeBudget: IUsdcxNetworkFeeBudget }
    | {
        rail: 'one-click';
        config: NearIntentsConfig;
        midenAsset: OneClickAsset;
        evmUsdcAsset: OneClickAsset;
      };
  if (params.rail === 'xreserve') {
    if (!params.networkFeeBudget) {
      throw new Error('xReserve funding requires networkFeeBudget');
    }
    railConfig = { rail: 'xreserve', networkFeeBudget: params.networkFeeBudget };
  } else {
    if (!params.nearIntentsConfig || !params.midenAsset || !params.evmUsdcAsset) {
      throw new Error('1Click funding requires nearIntentsConfig, midenAsset, and evmUsdcAsset');
    }
    railConfig = {
      rail: 'one-click',
      config: params.nearIntentsConfig,
      midenAsset: params.midenAsset,
      evmUsdcAsset: params.evmUsdcAsset
    };
  }

  if (params.deps.revokeDirtyApprovals && !params.deps.onApprovalsUpdated) {
    throw new Error('onApprovalsUpdated handler is required when revokeDirtyApprovals is supplied');
  }
  if (params.deps.transferToTransit && !params.deps.getTransitBalance) {
    throw new Error('getTransitBalance handler is required when transferToTransit is supplied');
  }
  if (
    railConfig.rail === 'one-click' &&
    (!params.preferTransitRing || !params.deps.getTransitBalance) &&
    !params.deps.accountAddress
  ) {
    throw new Error('1Click funding requires accountAddress when not using Transit Ring');
  }

  let targetBurner = burner;
  if (burner.dirtyApprovals && dirtyAction === 'rotate') {
    targetBurner = await params.deps.rotateBurner(params.accountPublicKey, params.origin, params.chainId);
  } else if (burner.dirtyApprovals && dirtyAction === 'revoke-and-fund') {
    const revokeCalls = buildRevokeApprovalCalls(burner.activeApprovals, params.chainId);
    if (revokeCalls.length > 0) {
      if (!params.deps.revokeDirtyApprovals) {
        throw new Error('Revoke handler is required before funding a dirty burner');
      }
      await params.deps.revokeDirtyApprovals(targetBurner, revokeCalls);
    }
    const remainingApprovals = burner.activeApprovals.filter(a => a.chainId !== params.chainId);
    await params.deps.onApprovalsUpdated?.(targetBurner, remainingApprovals);
    targetBurner = {
      ...targetBurner,
      dirtyApprovals: remainingApprovals.length > 0,
      activeApprovals: remainingApprovals
    };
  }

  const submitFundingSpend = async (activeTransit: TransitResolution): Promise<string> => {
    if (railConfig.rail === 'xreserve') {
      const burnFn = params.deps.runUsdcxBurn ?? initiateUsdcxBurn;
      return burnFn({
        senderPublicKey: activeTransit.senderPublicKey,
        faucetId: params.faucetId,
        amount: amountBaseUnits,
        destinationAddress: targetBurner.address,
        destinationChainId: params.chainId,
        networkFeeBudget: railConfig.networkFeeBudget,
        shieldFunding: true
      });
    }

    const boundAccountAddress = activeTransit.usedTransitRing
      ? activeTransit.senderPublicKey
      : params.deps.accountAddress;
    if (!boundAccountAddress) {
      throw new Error('1Click funding requires accountAddress when not using Transit Ring');
    }
    const quoteFn = params.deps.requestOneClickQuote ?? requestOneClickQuote;
    const initFn = params.deps.initiateOneClickDeposit ?? initiateOneClickMidenDeposit;
    const deadlineIso = new Date(Date.now() + 10 * 60_000).toISOString();
    const request = {
      amount: amountBaseUnits.toString(),
      originAsset: railConfig.midenAsset,
      destinationAsset: railConfig.evmUsdcAsset,
      refundTo: boundAccountAddress,
      recipient: targetBurner.address,
      deadline: deadlineIso,
      slippageTolerance: 100
    };
    const quote = await quoteFn(railConfig.config, request, false);
    return initFn({
      request,
      quote,
      config: railConfig.config,
      network: params.deps.networkName ?? 'mainnet',
      accountId: activeTransit.senderPublicKey,
      accountAddress: boundAccountAddress,
      originAsset: railConfig.midenAsset,
      destinationAsset: railConfig.evmUsdcAsset,
      faucetId: params.faucetId,
      shieldFunding: true
    });
  };

  const getTransitBalance = params.deps.getTransitBalance;
  let txId: string;
  let transit: TransitResolution;

  if (!params.preferTransitRing || !getTransitBalance) {
    transit = { senderPublicKey: params.accountPublicKey, usedTransitRing: false };
    txId = await submitFundingSpend(transit);
  } else {
    const resolved = await resolveTransitFundingSource({
      accountPublicKey: params.accountPublicKey,
      preferTransitRing: params.preferTransitRing,
      transitSlotIndex: params.transitSlotIndex,
      getTransitRingStatus: params.deps.getTransitRingStatus,
      ensureTransitRing: params.deps.ensureTransitRing
    });

    if (!resolved.usedTransitRing) {
      transit = resolved;
      txId = await submitFundingSpend(transit);
    } else {
      const queueKey = `${params.accountPublicKey}:${resolved.transitIndex ?? 0}`;
      const outcome = await enqueueTransitFundingOp(queueKey, async () => {
        let activeTransit = resolved;
        const existing = await getTransitBalance(activeTransit.senderPublicKey, params.faucetId);
        if (existing < amountBaseUnits) {
          if (params.deps.transferToTransit) {
            await params.deps.transferToTransit({
              fromAccountPublicKey: params.accountPublicKey,
              toTransitAccountId: activeTransit.senderPublicKey,
              faucetId: params.faucetId,
              amount: amountBaseUnits - existing
            });
          } else {
            // Transit account is unfunded and no auto-hop builder is wired; fall back cleanly to primary account.
            activeTransit = { senderPublicKey: params.accountPublicKey, usedTransitRing: false };
          }
        }
        const spendTxId = await submitFundingSpend(activeTransit);
        return { txId: spendTxId, transit: activeTransit };
      });
      txId = outcome.txId;
      transit = outcome.transit;
    }
  }

  return {
    status: 'submitted',
    txId,
    burner: targetBurner,
    amountBaseUnits,
    usedTransitRing: transit.usedTransitRing,
    senderPublicKey: transit.senderPublicKey
  };
}
