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
    const rotateMock = jest.fn(async () => burner({ epoch: 1, address: '0x9999999999999999999999999999999999999999' }));

    const baseDeps = {
      rotateBurner: rotateMock,
      revokeDirtyApprovals: revokeMock,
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
        requestOneClickQuote: quoteSpy,
        initiateOneClickDeposit: oneClickInit
      }
    });
    expect(res).toMatchObject({ status: 'submitted', usedTransitRing: false });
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

  it('requires revokeDirtyApprovals handler, invokes clearDirtyApprovals, and falls back when transit slot balance is 0n', async () => {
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

    const clearDirty = jest.fn(async () => undefined);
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
        clearDirtyApprovals: clearDirty,
        getTransitRingStatus: async () => ({
          enabled: true,
          accounts: [{ transitIndex: 0, hdIndex: 10_000, accountId: 'transit-empty', createdAt: 1 }]
        }),
        ensureTransitRing: async () => ({ enabled: true, accounts: [] }),
        getTransitBalance: async () => 0n,
        runUsdcxBurn: burnSpy
      }
    });
    expect(clearDirty).toHaveBeenCalledTimes(1);
    expect(burnSpy).toHaveBeenCalledWith(expect.objectContaining({ senderPublicKey: 'miden-primary' }));
    expect(res.status === 'submitted' && res.usedTransitRing).toBe(false);
  });
});
