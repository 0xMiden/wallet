import type { Address, Hex } from 'viem';

import { hashPerpsL1Action } from 'lib/miden/perps-key/hyperliquid-digest';
import { validatePerpsL1Action, validatePerpsUserAction } from 'lib/miden/perps-key/sign-rules';

import {
  buildApproveBuilderFeeAction,
  buildCancelAction,
  buildCancelByCloidAction,
  buildOrderAction,
  buildOrderWire,
  buildSpotSendAction,
  buildUpdateIsolatedMarginAction,
  buildUpdateLeverageAction,
  buildUsdClassTransferAction,
  buildWithdraw3Action,
  generatePerpsCloid,
  isValidPerpsCloid
} from './canonicalize';

const BUILDER: Address = '0x1111111111111111111111111111111111111111';
const DEST: Address = '0x2222222222222222222222222222222222222222';

describe('perps canonicalize', () => {
  it('generates deterministic 16-byte lowercase cloids', () => {
    const cloid = generatePerpsCloid(new Uint8Array(16).fill(0xab));
    expect(cloid).toBe(`0x${'ab'.repeat(16)}`);
    expect(isValidPerpsCloid(cloid)).toBe(true);
    expect(isValidPerpsCloid('0x1234')).toBe(false);
  });

  it('builds L1 order actions compatible with validatePerpsL1Action and deterministic MsgPack key order', () => {
    const cloid: Hex = `0x${'01'.repeat(16)}`;
    const main = buildOrderWire({
      asset: 0,
      isBuy: true,
      price: '95000',
      size: '0.01',
      reduceOnly: false,
      orderType: { limit: { tif: 'Gtc' } },
      cloid
    });
    expect(Object.keys(main)).toEqual(['a', 'b', 'p', 's', 'r', 't', 'c']);

    const action = buildOrderAction({
      orders: [main],
      grouping: 'na',
      builder: { address: BUILDER, feeBps: 5 }
    });
    expect(Object.keys(action)).toEqual(['type', 'orders', 'grouping', 'builder']);
    expect(action.builder).toEqual({ b: BUILDER.toLowerCase(), f: 50 }); // 5 bps = 50 tenths-of-bps
    expect(validatePerpsL1Action(action, { closeOnly: false, allowedBuilder: BUILDER, maxBuilderFeeBps: 5 })).toEqual({
      ok: true
    });
    expect(validatePerpsL1Action(action, { closeOnly: false }).ok).toBe(false);
    expect(validatePerpsL1Action(action, { closeOnly: false, allowedBuilder: BUILDER, maxBuilderFeeBps: 4 }).ok).toBe(
      false
    );
    expect(hashPerpsL1Action('mainnet', action, 1).digest).toMatch(/^0x[0-9a-f]{64}$/);

    // Reduce-only orders MUST strip builder so Close-Only unwinds never stall on builder fee consent.
    const closeWire = buildOrderWire({
      asset: 0,
      isBuy: false,
      price: '94000',
      size: '0.01',
      reduceOnly: true,
      orderType: { limit: { tif: 'Ioc' } }
    });
    const closeAction = buildOrderAction({
      orders: [closeWire],
      grouping: 'na',
      builder: { address: BUILDER, feeBps: 5 }
    });
    expect(closeAction.builder).toBeUndefined();
    expect(validatePerpsL1Action(closeAction, { closeOnly: true })).toEqual({ ok: true });
  });

  it('builds valid cancel, leverage, isolated margin, and EIP-712 user actions', () => {
    const cloid: Hex = `0x${'02'.repeat(16)}`;
    expect(validatePerpsL1Action(buildCancelAction([{ asset: 0, oid: 42 }]), { closeOnly: true })).toEqual({
      ok: true
    });
    expect(validatePerpsL1Action(buildCancelByCloidAction([{ asset: 0, cloid }]), { closeOnly: true })).toEqual({
      ok: true
    });
    expect(validatePerpsL1Action(buildUpdateLeverageAction(0, true, 10), { closeOnly: false })).toEqual({ ok: true });
    expect(validatePerpsL1Action(buildUpdateIsolatedMarginAction(0, true, 5_000_000), { closeOnly: true })).toEqual({
      ok: true
    });

    expect(
      validatePerpsUserAction(buildUsdClassTransferAction('mainnet', '25', true, 1), {
        network: 'mainnet',
        closeOnly: false,
        maxBuilderFeeBps: 0
      })
    ).toEqual({ ok: true });
    expect(
      validatePerpsUserAction(buildWithdraw3Action('mainnet', DEST, '10', 2), {
        network: 'mainnet',
        closeOnly: true,
        maxBuilderFeeBps: 0
      })
    ).toEqual({ ok: true });
    expect(
      validatePerpsUserAction(
        buildSpotSendAction('mainnet', DEST, 'USDC:0x6d1e7cde53ba9467b783cb7c530ce054', '10', 3),
        {
          network: 'mainnet',
          closeOnly: true,
          maxBuilderFeeBps: 0
        }
      )
    ).toEqual({ ok: true });
    expect(
      validatePerpsUserAction(buildApproveBuilderFeeAction('mainnet', BUILDER, 5, 4), {
        network: 'mainnet',
        closeOnly: false,
        allowedBuilder: BUILDER,
        maxBuilderFeeBps: 5
      })
    ).toEqual({ ok: true });

    const testnetTransfer = buildUsdClassTransferAction('testnet', '25', true, 1);
    const testnetWithdraw = buildWithdraw3Action('testnet', DEST, '10', 2);
    const testnetSpotSend = buildSpotSendAction('testnet', DEST, 'USDC:0x6d1e7cde53ba9467b783cb7c530ce054', '10', 3);
    const testnetApprove = buildApproveBuilderFeeAction('testnet', BUILDER, 5, 4);

    expect(
      validatePerpsUserAction(testnetTransfer, { network: 'testnet', closeOnly: false, maxBuilderFeeBps: 0 })
    ).toEqual({
      ok: true
    });
    expect(
      validatePerpsUserAction(testnetWithdraw, { network: 'testnet', closeOnly: true, maxBuilderFeeBps: 0 })
    ).toEqual({
      ok: true
    });
    expect(
      validatePerpsUserAction(testnetSpotSend, { network: 'testnet', closeOnly: true, maxBuilderFeeBps: 0 })
    ).toEqual({
      ok: true
    });
    expect(
      validatePerpsUserAction(testnetApprove, {
        network: 'testnet',
        closeOnly: false,
        allowedBuilder: BUILDER,
        maxBuilderFeeBps: 5
      })
    ).toEqual({ ok: true });

    expect(
      validatePerpsUserAction(testnetTransfer, { network: 'mainnet', closeOnly: false, maxBuilderFeeBps: 0 }).ok
    ).toBe(false);
    expect(
      validatePerpsUserAction(testnetWithdraw, { network: 'mainnet', closeOnly: true, maxBuilderFeeBps: 0 }).ok
    ).toBe(false);
    expect(
      validatePerpsUserAction(testnetSpotSend, { network: 'mainnet', closeOnly: true, maxBuilderFeeBps: 0 }).ok
    ).toBe(false);
    expect(
      validatePerpsUserAction(testnetApprove, {
        network: 'mainnet',
        closeOnly: false,
        allowedBuilder: BUILDER,
        maxBuilderFeeBps: 5
      }).ok
    ).toBe(false);
  });
});
