/**
 * @jest-environment node
 */
import { decodeFunctionData, erc20Abi, parseAbi, type Address } from 'viem';

import type { IShieldBurner } from 'lib/miden/db/types';

import { SHIELD_CANONICAL_PERMIT2, SHIELD_CHAIN_METADATA } from './constants';
import {
  buildRevokeApprovalCalls,
  computeMaxFundableFromMiden,
  fundShieldBurner,
  normalizeRequestedFundBaseUnits,
  resolveTransitFundingSource
} from './funding';

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const SPENDER: Address = '0x2222222222222222222222222222222222222222';
const USDC = SHIELD_CHAIN_METADATA[8453]!.usdc;

function burner(overrides: Partial<IShieldBurner> = {}): IShieldBurner {
  return {
    origin: 'https://app.aave.com',
    accountPublicKey: 'miden-primary',
    siteIndex: 1,
    epoch: 0,
    retry: 0,
    address: BURNER,
    mode: 'sticky',
    chainId: 8453,
    dirtyApprovals: false,
    activeApprovals: [],
    createdAt: 1_800_000_000_000,
    lastActiveAt: 1_800_000_000_000,
    ...overrides
  };
}

describe('Burner Shield uncapped funding & guards', () => {
  it('floors available Miden balance ROUND_DOWN with zero artificial spend cap', () => {
    expect(computeMaxFundableFromMiden(12_349_999n, 6)).toEqual({ baseUnits: 12_340_000n, formatted: '12.34' });
    // High balance ($150,000) is uncapped.
    expect(computeMaxFundableFromMiden(150_000_000_000n, 6)).toEqual({
      baseUnits: 150_000_000_000n,
      formatted: '150000'
    });
    expect(normalizeRequestedFundBaseUnits('2500.50', 3_000_000_000n, 6)).toBe(2_500_500_000n);
    expect(() => normalizeRequestedFundBaseUnits('3000.01', 3_000_000_000n, 6)).toThrow(RangeError);
  });

  it('blocks funding into dirty-approval burners unless user picks Revoke & Fund or Rotate', async () => {
    const dirty = burner({
      dirtyApprovals: true,
      activeApprovals: [
        {
          chainId: 8453,
          tokenAddress: USDC,
          spender: SPENDER,
          amount: '1000000',
          isUnlimited: false,
          standard: 'erc20',
          updatedAt: 1_800_000_000_000
        },
        {
          chainId: 8453,
          tokenAddress: USDC,
          spender: SPENDER,
          amount: '5000000',
          isUnlimited: true,
          standard: 'permit2',
          updatedAt: 1_800_000_000_000
        },
        {
          chainId: 8453,
          tokenAddress: '0x7777777777777777777777777777777777777777',
          spender: SPENDER,
          amount: '1',
          isUnlimited: true,
          standard: 'nft-all',
          updatedAt: 1_800_000_000_000
        }
      ]
    });

    const burnMock = jest.fn(async () => 'tx-burn-1');
    const revokeMock = jest.fn(async () => undefined);
    const onApprovalsUpdatedMock = jest.fn(async () => undefined);
    const rotateMock = jest.fn(async () => burner({ epoch: 1, address: '0x9999999999999999999999999999999999999999' }));

    const baseDeps = {
      rotateBurner: rotateMock,
      revokeDirtyApprovals: revokeMock,
      onApprovalsUpdated: onApprovalsUpdatedMock,
      getTransitRingStatus: async () => ({ enabled: false, reason: 'seed_removed' as const, accounts: [] }),
      ensureTransitRing: async () => ({ enabled: false, reason: 'seed_removed' as const, accounts: [] }),
      runUsdcxBurn: burnMock
    };

    const blocked = await fundShieldBurner({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.aave.com',
      chainId: 8453,
      amountUsd: '50',
      availableMidenBaseUnits: 100_000_000n,
      faucetId: 'usdcx-faucet',
      burner: dirty,
      rail: 'xreserve',
      networkFeeBudget: { faucetId: 'nat', maxAmount: '100', scope: 'miden' } as any,
      deps: baseDeps
    });
    expect(blocked.status).toBe('blocked_dirty_approvals');
    expect(burnMock).not.toHaveBeenCalled();

    // Verify revoke call builder encodes ERC20, Permit2, and NFT revoke correctly.
    const revokes = buildRevokeApprovalCalls(dirty.activeApprovals, 8453);
    expect(revokes).toHaveLength(3);
    expect(decodeFunctionData({ abi: erc20Abi, data: revokes[0]!.data }).args[1]).toBe(0n);
    expect(revokes[1]!.to).toBe(SHIELD_CANONICAL_PERMIT2);
    expect(
      decodeFunctionData({
        abi: parseAbi(['function setApprovalForAll(address operator, bool approved)']),
        data: revokes[2]!.data
      }).args[1]
    ).toBe(false);

    // Revoke & Fund runs revokes first then submits burn with shieldFunding: true and NO dApp origin leaked.
    const revokedRes = await fundShieldBurner({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.aave.com',
      chainId: 8453,
      amountUsd: '50',
      availableMidenBaseUnits: 100_000_000n,
      faucetId: 'usdcx-faucet',
      burner: dirty,
      dirtyAction: 'revoke-and-fund',
      rail: 'xreserve',
      networkFeeBudget: { faucetId: 'nat', maxAmount: '100', scope: 'miden' } as any,
      deps: baseDeps
    });
    expect(revokedRes.status).toBe('submitted');
    expect(revokeMock).toHaveBeenCalledTimes(1);
    expect(burnMock).toHaveBeenCalledWith(
      expect.objectContaining({
        senderPublicKey: 'miden-primary',
        destinationAddress: BURNER,
        destinationChainId: 8453,
        amount: 50_000_000n,
        shieldFunding: true
      })
    );
    expect(JSON.stringify(burnMock.mock.calls[0], (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain(
      'aave.com'
    );

    // Rotate path switches target address to rotated epoch=1 burner.
    const rotatedRes = await fundShieldBurner({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.aave.com',
      chainId: 8453,
      amountUsd: '50',
      availableMidenBaseUnits: 100_000_000n,
      faucetId: 'usdcx-faucet',
      burner: dirty,
      dirtyAction: 'rotate',
      rail: 'xreserve',
      networkFeeBudget: { faucetId: 'nat', maxAmount: '100', scope: 'miden' } as any,
      deps: baseDeps
    });
    expect(rotatedRes.status === 'submitted' && rotatedRes.burner.address).toBe(
      '0x9999999999999999999999999999999999999999'
    );
  });

  it('routes through Transit Ring when enabled and falls back cleanly when gated', async () => {
    const enabled = await resolveTransitFundingSource({
      accountPublicKey: 'miden-primary',
      preferTransitRing: true,
      transitSlotIndex: 2,
      getTransitRingStatus: async () => ({
        enabled: true,
        accounts: [
          { transitIndex: 0, hdIndex: 10_000, accountId: 't0', createdAt: 1 },
          { transitIndex: 1, hdIndex: 10_001, accountId: 't1', createdAt: 1 },
          { transitIndex: 2, hdIndex: 10_002, accountId: 't2', createdAt: 1 },
          { transitIndex: 3, hdIndex: 10_003, accountId: 't3', createdAt: 1 }
        ]
      }),
      ensureTransitRing: async () => ({ enabled: true, accounts: [] })
    });
    expect(enabled).toEqual({ senderPublicKey: 't2', usedTransitRing: true, transitIndex: 2 });

    const fallback = await resolveTransitFundingSource({
      accountPublicKey: 'miden-primary',
      preferTransitRing: true,
      getTransitRingStatus: async () => ({ enabled: false, reason: 'mainnet_invite_only', accounts: [] }),
      ensureTransitRing: async () => ({ enabled: false, reason: 'mainnet_invite_only', accounts: [] })
    });
    expect(fallback).toEqual({
      senderPublicKey: 'miden-primary',
      usedTransitRing: false,
      fallbackReason: 'mainnet_invite_only'
    });

    await expect(
      resolveTransitFundingSource({
        accountPublicKey: 'miden-primary',
        preferTransitRing: true,
        transitSlotIndex: -1,
        getTransitRingStatus: async () => ({ enabled: false, accounts: [] }),
        ensureTransitRing: async () => ({ enabled: false, accounts: [] })
      })
    ).rejects.toThrow(RangeError);
  });

  it('passes shieldFunding: true and zero origin to 1Click funding rail', async () => {
    const oneClickInit = jest.fn(async () => 'tx-1click-1');
    const quoteSpy = jest.fn(async () => ({ quote: { depositAddress: '0xdep', amountOutFormatted: '25' } }) as any);
    const res = await fundShieldBurner({
      accountPublicKey: 'miden-primary',
      origin: 'https://polymarket.com',
      chainId: 137,
      amountUsd: '25',
      availableMidenBaseUnits: 100_000_000n,
      faucetId: 'usdcx-faucet',
      burner: burner({ chainId: 137 }),
      rail: 'one-click',
      nearIntentsConfig: {} as any,
      midenAsset: { assetId: 'miden-usdc', blockchain: 'miden', symbol: 'USDCx', decimals: 6 } as any,
      evmUsdcAsset: { assetId: 'polygon-usdc', blockchain: 'polygon', symbol: 'USDC', decimals: 6 } as any,
      deps: {
        rotateBurner: async () => burner({ epoch: 1 }),
        getTransitRingStatus: async () => ({ enabled: false, reason: 'seed_removed', accounts: [] }),
        ensureTransitRing: async () => ({ enabled: false, reason: 'seed_removed', accounts: [] }),
        accountAddress: 'mm1primary',
        requestOneClickQuote: quoteSpy,
        initiateOneClickDeposit: oneClickInit
      }
    });
    expect(res).toMatchObject({ status: 'submitted', txId: 'tx-1click-1', usedTransitRing: false });
    expect(quoteSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        originAsset: expect.objectContaining({ assetId: 'miden-usdc' }),
        destinationAsset: expect.objectContaining({ assetId: 'polygon-usdc' }),
        recipient: BURNER
      }),
      false
    );
    expect(Object.keys((quoteSpy.mock.calls as any[][])[0]![1]).sort()).toEqual([
      'amount',
      'deadline',
      'destinationAsset',
      'originAsset',
      'recipient',
      'refundTo',
      'slippageTolerance'
    ]);
    expect(oneClickInit).toHaveBeenCalledWith(expect.objectContaining({ shieldFunding: true }));
    expect(JSON.stringify(oneClickInit.mock.calls[0])).not.toContain('polymarket');
  });

  it('requires revokeDirtyApprovals handler, invokes onApprovalsUpdated, and falls back when transit slot balance is 0n', async () => {
    const dirty = burner({
      dirtyApprovals: true,
      activeApprovals: [
        {
          chainId: 8453,
          tokenAddress: USDC,
          spender: SPENDER,
          amount: '100',
          isUnlimited: true,
          standard: 'erc20',
          updatedAt: 1_800_000_000_000
        }
      ]
    });
    await expect(
      fundShieldBurner({
        accountPublicKey: 'miden-primary',
        origin: 'https://app.aave.com',
        chainId: 8453,
        amountUsd: '10',
        availableMidenBaseUnits: 50_000_000n,
        faucetId: 'usdcx-faucet',
        burner: dirty,
        dirtyAction: 'revoke-and-fund',
        rail: 'xreserve',
        networkFeeBudget: { faucetId: 'nat', maxAmount: '100', scope: 'miden' } as any,
        deps: {
          rotateBurner: async () => burner({ epoch: 1 }),
          getTransitRingStatus: async () => ({ enabled: false, reason: 'seed_removed', accounts: [] }),
          ensureTransitRing: async () => ({ enabled: false, reason: 'seed_removed', accounts: [] }),
          runUsdcxBurn: jest.fn(async () => 'tx-should-not-run')
        }
      })
    ).rejects.toThrow('Revoke handler is required before funding a dirty burner');

    const onApprovalsCleared = jest.fn(async () => undefined);
    const burnSpy = jest.fn(async () => 'tx-fallback-primary');
    const res = await fundShieldBurner({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.aave.com',
      chainId: 8453,
      amountUsd: '10',
      availableMidenBaseUnits: 50_000_000n,
      faucetId: 'usdcx-faucet',
      burner: dirty,
      dirtyAction: 'revoke-and-fund',
      rail: 'xreserve',
      preferTransitRing: true,
      networkFeeBudget: { faucetId: 'nat', maxAmount: '100', scope: 'miden' } as any,
      deps: {
        rotateBurner: async () => burner({ epoch: 1 }),
        revokeDirtyApprovals: async () => undefined,
        onApprovalsUpdated: onApprovalsCleared,
        getTransitRingStatus: async () => ({
          enabled: true,
          accounts: [{ transitIndex: 0, hdIndex: 10_000, accountId: 'transit-empty', createdAt: 1 }]
        }),
        ensureTransitRing: async () => ({ enabled: true, accounts: [] }),
        getTransitBalance: async () => 0n,
        runUsdcxBurn: burnSpy
      }
    });
    expect(onApprovalsCleared).toHaveBeenCalledWith(dirty, []);
    expect(burnSpy).toHaveBeenCalledWith(expect.objectContaining({ senderPublicKey: 'miden-primary' }));
    expect(res.status === 'submitted' && res.usedTransitRing).toBe(false);
  });

  it('validates amount and rail prerequisites before rotating, revoking, or transferring to transit', async () => {
    const rotateMock = jest.fn(async () => burner({ epoch: 1 }));
    const revokeMock = jest.fn(async () => undefined);
    const ensureMock = jest.fn(async () => ({ enabled: false, reason: 'seed_removed' as const, accounts: [] }));
    const transferMock = jest.fn(async () => 'tx-hop');
    const dirty = burner({
      dirtyApprovals: true,
      activeApprovals: [
        {
          chainId: 8453,
          tokenAddress: USDC,
          spender: SPENDER,
          amount: '100',
          isUnlimited: false,
          standard: 'erc20',
          updatedAt: 1_800_000_000_000
        }
      ]
    });

    await expect(
      fundShieldBurner({
        accountPublicKey: 'miden-primary',
        origin: 'https://app.aave.com',
        chainId: 8453,
        amountUsd: '10',
        availableMidenBaseUnits: 50_000_000n,
        faucetId: 'usdcx-faucet',
        burner: dirty,
        dirtyAction: 'rotate',
        rail: 'xreserve',
        preferTransitRing: true,
        deps: {
          rotateBurner: rotateMock,
          revokeDirtyApprovals: revokeMock,
          getTransitRingStatus: async () => ({
            enabled: true,
            accounts: [{ transitIndex: 0, hdIndex: 10_000, accountId: 't0', createdAt: 1 }]
          }),
          ensureTransitRing: ensureMock,
          transferToTransit: transferMock
        }
      })
    ).rejects.toThrow('xReserve funding requires networkFeeBudget');
    expect(rotateMock).not.toHaveBeenCalled();
    expect(revokeMock).not.toHaveBeenCalled();
    expect(ensureMock).not.toHaveBeenCalled();
    expect(transferMock).not.toHaveBeenCalled();

    const approvalsUpdatedPreMock = jest.fn(async () => undefined);
    await expect(
      fundShieldBurner({
        accountPublicKey: 'miden-primary',
        origin: 'https://app.aave.com',
        chainId: 8453,
        amountUsd: '60',
        availableMidenBaseUnits: 50_000_000n,
        faucetId: 'usdcx-faucet',
        burner: dirty,
        dirtyAction: 'revoke-and-fund',
        rail: 'one-click',
        preferTransitRing: true,
        deps: {
          rotateBurner: rotateMock,
          revokeDirtyApprovals: revokeMock,
          onApprovalsUpdated: approvalsUpdatedPreMock,
          getTransitRingStatus: async () => ({ enabled: true, accounts: [] }),
          ensureTransitRing: ensureMock,
          transferToTransit: transferMock
        }
      })
    ).rejects.toThrow(RangeError);
    await expect(
      fundShieldBurner({
        accountPublicKey: 'miden-primary',
        origin: 'https://app.aave.com',
        chainId: 8453,
        amountUsd: '10',
        availableMidenBaseUnits: 50_000_000n,
        faucetId: 'usdcx-faucet',
        burner: dirty,
        dirtyAction: 'revoke-and-fund',
        rail: 'one-click',
        preferTransitRing: true,
        deps: {
          rotateBurner: rotateMock,
          revokeDirtyApprovals: revokeMock,
          onApprovalsUpdated: approvalsUpdatedPreMock,
          getTransitRingStatus: async () => ({ enabled: true, accounts: [] }),
          ensureTransitRing: ensureMock,
          transferToTransit: transferMock
        }
      })
    ).rejects.toThrow('1Click funding requires nearIntentsConfig, midenAsset, and evmUsdcAsset');
    expect(rotateMock).not.toHaveBeenCalled();
    expect(revokeMock).not.toHaveBeenCalled();
    expect(approvalsUpdatedPreMock).not.toHaveBeenCalled();
    expect(ensureMock).not.toHaveBeenCalled();
    expect(transferMock).not.toHaveBeenCalled();
  });

  it('retains unrevoked cross-chain dirty approvals, falls back when transit checks are omitted, and binds 1Click transit address', async () => {
    const crossApprovalsUpdated = jest.fn(async () => undefined);
    const otherChainBurner = burner({
      dirtyApprovals: true,
      activeApprovals: [
        {
          chainId: 1,
          tokenAddress: SHIELD_CHAIN_METADATA[1]!.usdc,
          spender: SPENDER,
          amount: '500',
          isUnlimited: false,
          standard: 'erc20',
          updatedAt: 1_800_000_000_000
        }
      ]
    });
    const crossChainRes = await fundShieldBurner({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.aave.com',
      chainId: 8453,
      amountUsd: '10',
      availableMidenBaseUnits: 50_000_000n,
      faucetId: 'usdcx-faucet',
      burner: otherChainBurner,
      dirtyAction: 'revoke-and-fund',
      rail: 'xreserve',
      preferTransitRing: true,
      networkFeeBudget: { faucetId: 'nat', maxAmount: '100', scope: 'miden' } as any,
      deps: {
        rotateBurner: async () => burner({ epoch: 1 }),
        revokeDirtyApprovals: async () => undefined,
        onApprovalsUpdated: crossApprovalsUpdated,
        getTransitRingStatus: async () => ({
          enabled: true,
          accounts: [{ transitIndex: 0, hdIndex: 10_000, accountId: 'mm1transit0', createdAt: 1 }]
        }),
        ensureTransitRing: async () => ({ enabled: true, accounts: [] }),
        runUsdcxBurn: async () => 'tx-cross'
      }
    });
    expect(crossApprovalsUpdated).toHaveBeenCalledWith(otherChainBurner, otherChainBurner.activeApprovals);
    expect(crossChainRes.status === 'submitted' && crossChainRes.burner.dirtyApprovals).toBe(true);
    expect(crossChainRes.status === 'submitted' && crossChainRes.burner.activeApprovals).toHaveLength(1);
    expect(crossChainRes.status === 'submitted' && crossChainRes.usedTransitRing).toBe(false);
    expect(crossChainRes.status === 'submitted' && crossChainRes.senderPublicKey).toBe('miden-primary');

    const oneClickInit = jest.fn(async () => 'tx-1click-transit');
    await fundShieldBurner({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.aave.com',
      chainId: 8453,
      amountUsd: '10',
      availableMidenBaseUnits: 50_000_000n,
      faucetId: 'usdcx-faucet',
      burner: burner(),
      rail: 'one-click',
      preferTransitRing: true,
      nearIntentsConfig: {} as any,
      midenAsset: { assetId: 'miden-usdc', blockchain: 'miden', symbol: 'USDCx', decimals: 6 } as any,
      evmUsdcAsset: { assetId: 'base-usdc', blockchain: 'base', symbol: 'USDC', decimals: 6 } as any,
      deps: {
        rotateBurner: async () => burner({ epoch: 1 }),
        getTransitRingStatus: async () => ({
          enabled: true,
          accounts: [{ transitIndex: 0, hdIndex: 10_000, accountId: 'mm1transit0', createdAt: 1 }]
        }),
        ensureTransitRing: async () => ({ enabled: true, accounts: [] }),
        getTransitBalance: async () => 10_000_000n,
        accountAddress: 'mm1primary',
        requestOneClickQuote: async () => ({ quote: { depositAddress: '0xdep', amountOutFormatted: '10' } }) as any,
        initiateOneClickDeposit: oneClickInit
      }
    });
    expect(oneClickInit).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'mm1transit0',
        accountAddress: 'mm1transit0',
        request: expect.objectContaining({ refundTo: 'mm1transit0' })
      })
    );

    const onApprovalsUpdated = jest.fn(async () => undefined);
    const mixedRevoke = jest.fn(async () => undefined);
    const mixedBurner = burner({
      dirtyApprovals: true,
      activeApprovals: [
        {
          chainId: 8453,
          tokenAddress: USDC,
          spender: SPENDER,
          amount: '100',
          isUnlimited: false,
          standard: 'erc20',
          updatedAt: 1_800_000_000_000
        },
        {
          chainId: 1,
          tokenAddress: SHIELD_CHAIN_METADATA[1]!.usdc,
          spender: SPENDER,
          amount: '500',
          isUnlimited: false,
          standard: 'erc20',
          updatedAt: 1_800_000_000_000
        }
      ]
    });
    const mixedRes = await fundShieldBurner({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.aave.com',
      chainId: 8453,
      amountUsd: '10',
      availableMidenBaseUnits: 50_000_000n,
      faucetId: 'usdcx-faucet',
      burner: mixedBurner,
      dirtyAction: 'revoke-and-fund',
      rail: 'xreserve',
      networkFeeBudget: { faucetId: 'nat', maxAmount: '100', scope: 'miden' } as any,
      deps: {
        rotateBurner: async () => burner({ epoch: 1 }),
        revokeDirtyApprovals: mixedRevoke,
        onApprovalsUpdated,
        getTransitRingStatus: async () => ({ enabled: false, reason: 'seed_removed', accounts: [] }),
        ensureTransitRing: async () => ({ enabled: false, reason: 'seed_removed', accounts: [] }),
        runUsdcxBurn: async () => 'tx-mixed'
      }
    });
    expect(mixedRevoke).toHaveBeenCalledTimes(1);
    expect(mixedRevoke).toHaveBeenCalledWith(mixedBurner, [expect.objectContaining({ to: USDC })]);
    expect(onApprovalsUpdated).toHaveBeenCalledWith(mixedBurner, [mixedBurner.activeApprovals[1]]);
    expect(mixedRes.status === 'submitted' && mixedRes.burner.dirtyApprovals).toBe(true);
    expect(mixedRes.status === 'submitted' && mixedRes.burner.activeApprovals).toEqual([
      mixedBurner.activeApprovals[1]
    ]);

    const primaryOneClickInit = jest.fn(async () => 'tx-1click-primary');
    await fundShieldBurner({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.aave.com',
      chainId: 8453,
      amountUsd: '10',
      availableMidenBaseUnits: 50_000_000n,
      faucetId: 'usdcx-faucet',
      burner: burner(),
      rail: 'one-click',
      preferTransitRing: false,
      nearIntentsConfig: {} as any,
      midenAsset: { assetId: 'miden-usdc', blockchain: 'miden', symbol: 'USDCx', decimals: 6 } as any,
      evmUsdcAsset: { assetId: 'base-usdc', blockchain: 'base', symbol: 'USDC', decimals: 6 } as any,
      deps: {
        rotateBurner: async () => burner({ epoch: 1 }),
        getTransitRingStatus: async () => ({ enabled: false, reason: 'seed_removed', accounts: [] }),
        ensureTransitRing: async () => ({ enabled: false, reason: 'seed_removed', accounts: [] }),
        accountAddress: 'mm1primary',
        requestOneClickQuote: async () => ({ quote: { depositAddress: '0xdep', amountOutFormatted: '10' } }) as any,
        initiateOneClickDeposit: primaryOneClickInit
      }
    });
    expect(primaryOneClickInit).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'miden-primary',
        accountAddress: 'mm1primary',
        request: expect.objectContaining({ refundTo: 'mm1primary' })
      })
    );
  });

  it('rejects negative/non-integer transitSlotIndex, skips transit provisioning without getTransitBalance, rejects incomplete dep hooks, requires non-transit 1Click accountAddress, and serializes per-slot transit operations', async () => {
    // 1. Negative and non-integer transitSlotIndex reject with RangeError before side effects.
    const rotateSpy = jest.fn(async () => burner({ epoch: 1 }));
    const ringStatusSpy = jest.fn(async () => ({ enabled: true, accounts: [] }));
    const ensureRingSpy = jest.fn(async () => ({ enabled: true, accounts: [] }));
    for (const badSlot of [-1, 1.5, Number.NaN]) {
      await expect(
        fundShieldBurner({
          accountPublicKey: 'miden-primary',
          origin: 'https://app.aave.com',
          chainId: 8453,
          amountUsd: '10',
          availableMidenBaseUnits: 50_000_000n,
          faucetId: 'usdcx-faucet',
          burner: burner({ dirtyApprovals: true }),
          dirtyAction: 'rotate',
          rail: 'xreserve',
          preferTransitRing: true,
          transitSlotIndex: badSlot,
          networkFeeBudget: { faucetId: 'nat', maxAmount: '100', scope: 'miden' } as any,
          deps: {
            rotateBurner: rotateSpy,
            getTransitRingStatus: ringStatusSpy,
            ensureTransitRing: ensureRingSpy,
            getTransitBalance: async () => 50_000_000n,
            runUsdcxBurn: async () => 'tx-bad-slot'
          }
        })
      ).rejects.toThrow(RangeError);
    }
    expect(rotateSpy).not.toHaveBeenCalled();
    expect(ringStatusSpy).not.toHaveBeenCalled();
    expect(ensureRingSpy).not.toHaveBeenCalled();

    // 2. Omitting getTransitBalance skips transit provisioning completely; passing transferToTransit without getTransitBalance rejects.
    const statusSkippedSpy = jest.fn(async () => ({
      enabled: true,
      accounts: []
    }));
    const ensureSkippedSpy = jest.fn(async () => ({ enabled: true, accounts: [] }));
    const noBalanceRes = await fundShieldBurner({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.aave.com',
      chainId: 8453,
      amountUsd: '10',
      availableMidenBaseUnits: 50_000_000n,
      faucetId: 'usdcx-faucet',
      burner: burner(),
      rail: 'xreserve',
      preferTransitRing: true,
      networkFeeBudget: { faucetId: 'nat', maxAmount: '100', scope: 'miden' } as any,
      deps: {
        rotateBurner: rotateSpy,
        getTransitRingStatus: statusSkippedSpy,
        ensureTransitRing: ensureSkippedSpy,
        runUsdcxBurn: async () => 'tx-no-balance-dep'
      }
    });
    expect(noBalanceRes).toMatchObject({ usedTransitRing: false, senderPublicKey: 'miden-primary' });
    expect(statusSkippedSpy).not.toHaveBeenCalled();
    expect(ensureSkippedSpy).not.toHaveBeenCalled();

    await expect(
      fundShieldBurner({
        accountPublicKey: 'miden-primary',
        origin: 'https://app.aave.com',
        chainId: 8453,
        amountUsd: '10',
        availableMidenBaseUnits: 50_000_000n,
        faucetId: 'usdcx-faucet',
        burner: burner(),
        rail: 'xreserve',
        preferTransitRing: true,
        networkFeeBudget: { faucetId: 'nat', maxAmount: '100', scope: 'miden' } as any,
        deps: {
          rotateBurner: rotateSpy,
          getTransitRingStatus: statusSkippedSpy,
          ensureTransitRing: ensureSkippedSpy,
          transferToTransit: async () => 'tx-hop',
          runUsdcxBurn: async () => 'tx-should-not-run'
        }
      })
    ).rejects.toThrow(/getTransitBalance/);

    // 3. revokeDirtyApprovals without onApprovalsUpdated fails up front before invoking revokeDirtyApprovals.
    const revokeCalledSpy = jest.fn(async () => undefined);
    await expect(
      fundShieldBurner({
        accountPublicKey: 'miden-primary',
        origin: 'https://app.aave.com',
        chainId: 8453,
        amountUsd: '10',
        availableMidenBaseUnits: 50_000_000n,
        faucetId: 'usdcx-faucet',
        burner: burner({ dirtyApprovals: true }),
        dirtyAction: 'revoke-and-fund',
        rail: 'xreserve',
        networkFeeBudget: { faucetId: 'nat', maxAmount: '100', scope: 'miden' } as any,
        deps: {
          rotateBurner: rotateSpy,
          revokeDirtyApprovals: revokeCalledSpy,
          getTransitRingStatus: statusSkippedSpy,
          ensureTransitRing: ensureSkippedSpy,
          runUsdcxBurn: async () => 'tx-should-not-run'
        }
      })
    ).rejects.toThrow(/onApprovalsUpdated/);
    expect(revokeCalledSpy).not.toHaveBeenCalled();

    // 4. 1Click funding without accountAddress rejects both without transit and when transit falls back to primary.
    const oneClickQuoteSpy = jest.fn(async () => ({ quote: { depositAddress: '0xdep' } }) as any);
    await expect(
      fundShieldBurner({
        accountPublicKey: 'miden-primary',
        origin: 'https://app.aave.com',
        chainId: 137,
        amountUsd: '10',
        availableMidenBaseUnits: 50_000_000n,
        faucetId: 'usdcx-faucet',
        burner: burner({ chainId: 137 }),
        rail: 'one-click',
        preferTransitRing: false,
        nearIntentsConfig: {} as any,
        midenAsset: { assetId: 'miden-usdc', blockchain: 'miden', symbol: 'USDCx', decimals: 6 } as any,
        evmUsdcAsset: { assetId: 'polygon-usdc', blockchain: 'polygon', symbol: 'USDC', decimals: 6 } as any,
        deps: {
          rotateBurner: rotateSpy,
          getTransitRingStatus: statusSkippedSpy,
          ensureTransitRing: ensureSkippedSpy,
          requestOneClickQuote: oneClickQuoteSpy,
          initiateOneClickDeposit: async () => 'tx-1c'
        }
      })
    ).rejects.toThrow(/accountAddress/);
    await expect(
      fundShieldBurner({
        accountPublicKey: 'miden-primary',
        origin: 'https://app.aave.com',
        chainId: 137,
        amountUsd: '10',
        availableMidenBaseUnits: 50_000_000n,
        faucetId: 'usdcx-faucet',
        burner: burner({ chainId: 137 }),
        rail: 'one-click',
        preferTransitRing: true,
        nearIntentsConfig: {} as any,
        midenAsset: { assetId: 'miden-usdc', blockchain: 'miden', symbol: 'USDCx', decimals: 6 } as any,
        evmUsdcAsset: { assetId: 'polygon-usdc', blockchain: 'polygon', symbol: 'USDC', decimals: 6 } as any,
        deps: {
          rotateBurner: rotateSpy,
          getTransitRingStatus: async () => ({ enabled: false, reason: 'seed_removed', accounts: [] }),
          ensureTransitRing: ensureSkippedSpy,
          getTransitBalance: async () => 0n,
          requestOneClickQuote: oneClickQuoteSpy,
          initiateOneClickDeposit: async () => 'tx-1c'
        }
      })
    ).rejects.toThrow(/accountAddress/);
    expect(oneClickQuoteSpy).not.toHaveBeenCalled();

    // 5. Concurrent fundShieldBurner calls sharing Transit Ring slot 0 serialize getTransitBalance -> transferToTransit -> spend.
    const timeline: string[] = [];
    let releaseTransferA!: () => void;
    const transferAGate = new Promise<void>(resolve => {
      releaseTransferA = resolve;
    });
    let callIdx = 0;
    const transitRingData = {
      enabled: true,
      accounts: [
        { transitIndex: 0, hdIndex: 10_000, accountId: 'mm1transit0', createdAt: 1 },
        { transitIndex: 1, hdIndex: 10_001, accountId: 'mm1transit1', createdAt: 1 }
      ]
    };
    const pA = fundShieldBurner({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.aave.com',
      chainId: 8453,
      amountUsd: '10',
      availableMidenBaseUnits: 50_000_000n,
      faucetId: 'usdcx-faucet',
      burner: burner(),
      rail: 'xreserve',
      preferTransitRing: true,
      transitSlotIndex: 0,
      networkFeeBudget: { faucetId: 'nat', maxAmount: '100', scope: 'miden' } as any,
      deps: {
        rotateBurner: rotateSpy,
        getTransitRingStatus: async () => transitRingData,
        ensureTransitRing: async () => transitRingData,
        getTransitBalance: async () => {
          callIdx += 1;
          timeline.push(`A:balance:${callIdx}`);
          return 0n;
        },
        transferToTransit: async () => {
          timeline.push('A:transfer-start');
          await transferAGate;
          timeline.push('A:transfer-end');
          return 'hop-a';
        },
        runUsdcxBurn: async () => {
          timeline.push('A:burn');
          return 'tx-a';
        }
      }
    });

    await new Promise(resolve => setTimeout(resolve, 0));
    const pB = fundShieldBurner({
      accountPublicKey: 'miden-primary',
      origin: 'https://app.uniswap.org',
      chainId: 8453,
      amountUsd: '10',
      availableMidenBaseUnits: 50_000_000n,
      faucetId: 'usdcx-faucet',
      burner: burner({ origin: 'https://app.uniswap.org' }),
      rail: 'xreserve',
      preferTransitRing: true,
      transitSlotIndex: 0,
      networkFeeBudget: { faucetId: 'nat', maxAmount: '100', scope: 'miden' } as any,
      deps: {
        rotateBurner: rotateSpy,
        getTransitRingStatus: async () => transitRingData,
        ensureTransitRing: async () => transitRingData,
        getTransitBalance: async () => {
          timeline.push('B:balance');
          return 10_000_000n;
        },
        transferToTransit: async () => 'hop-b',
        runUsdcxBurn: async () => {
          timeline.push('B:burn');
          return 'tx-b';
        }
      }
    });

    await new Promise(resolve => setTimeout(resolve, 0));
    // B must wait behind A on slot 0 while A is blocked in transferToTransit.
    expect(timeline).toEqual(['A:balance:1', 'A:transfer-start']);
    releaseTransferA();
    const [resA, resB] = await Promise.all([pA, pB]);
    expect(resA).toMatchObject({ txId: 'tx-a', usedTransitRing: true });
    expect(resB).toMatchObject({ txId: 'tx-b', usedTransitRing: true });
    expect(timeline).toEqual(['A:balance:1', 'A:transfer-start', 'A:transfer-end', 'A:burn', 'B:balance', 'B:burn']);
  });

  it('rejects omitted 1Click accountAddress before mutating a dirty burner even when preferTransitRing and getTransitBalance are provided', async () => {
    const dirty = burner({
      chainId: 137,
      dirtyApprovals: true,
      activeApprovals: [
        {
          chainId: 137,
          tokenAddress: SHIELD_CHAIN_METADATA[137]!.usdc,
          spender: SPENDER,
          amount: '100',
          isUnlimited: false,
          standard: 'erc20',
          updatedAt: 1_800_000_000_000
        }
      ]
    });
    const rotateSpy = jest.fn(async () => burner({ chainId: 137, epoch: 1 }));
    const revokeSpy = jest.fn(async () => undefined);
    const approvalsUpdatedSpy = jest.fn(async () => undefined);
    const statusSpy = jest.fn(async () => ({ enabled: false, reason: 'mainnet_invite_only' as const, accounts: [] }));

    for (const dirtyAction of ['rotate', 'revoke-and-fund'] as const) {
      await expect(
        fundShieldBurner({
          accountPublicKey: 'miden-primary',
          origin: 'https://app.aave.com',
          chainId: 137,
          amountUsd: '10',
          availableMidenBaseUnits: 50_000_000n,
          faucetId: 'usdcx-faucet',
          burner: dirty,
          dirtyAction,
          rail: 'one-click',
          preferTransitRing: true,
          nearIntentsConfig: {} as any,
          midenAsset: { assetId: 'miden-usdc', blockchain: 'miden', symbol: 'USDCx', decimals: 6 } as any,
          evmUsdcAsset: { assetId: 'polygon-usdc', blockchain: 'polygon', symbol: 'USDC', decimals: 6 } as any,
          deps: {
            rotateBurner: rotateSpy,
            revokeDirtyApprovals: revokeSpy,
            onApprovalsUpdated: approvalsUpdatedSpy,
            getTransitRingStatus: statusSpy,
            ensureTransitRing: async () => ({ enabled: false, reason: 'mainnet_invite_only', accounts: [] }),
            getTransitBalance: async () => 0n,
            requestOneClickQuote: async () => ({ quote: { depositAddress: '0xdep', amountOutFormatted: '10' } }) as any,
            initiateOneClickDeposit: async () => 'tx-1c'
          }
        })
      ).rejects.toThrow(/accountAddress/);
    }
    expect(rotateSpy).not.toHaveBeenCalled();
    expect(revokeSpy).not.toHaveBeenCalled();
    expect(approvalsUpdatedSpy).not.toHaveBeenCalled();
    expect(statusSpy).not.toHaveBeenCalled();
  });
});
