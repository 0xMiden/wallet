import { isAddress, type Address } from 'viem';

import type { HyperliquidUserActionPayload } from 'lib/miden/perps-key/hyperliquid-digest';
import {
  PerpsSignRuleError,
  planPerpsBurnerEvmSignature,
  type PerpsBurnerEvmWithdrawTarget,
  type SignValidationResult
} from 'lib/miden/perps-key/sign-rules';

export {
  PerpsSignRuleError as PredictionsSignRuleError,
  planPerpsBurnerEvmSignature as planPredictionsBurnerEvmSignature,
  type PerpsBurnerEvmWithdrawTarget as PredictionsBurnerEvmWithdrawTarget,
  type SignValidationResult
};

const HIP4_ASSET_OFFSET = 100_000_000;
const MAX_ORDERS_PER_BATCH = 50;
const VALID_HIP4_TIFS = new Set(['Gtc', 'Ioc', 'Alo', 'FrontendMarket']);
const HIP4_PRICE_REGEX = /^0\.\d{0,4}[1-9]$/;
const HIP4_SIZE_REGEX = /^[1-9]\d*$/;
const CLOID_REGEX = /^0x[0-9a-f]{32}$/i;
const POSITIVE_DECIMAL_REGEX = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const SPOT_USDC_TOKEN_ID_REGEX = /^0x[0-9a-fA-F]{32}$/;
const PCT_FEE_RATE_REGEX = /^(0|[1-9]\d*)(?:\.(\d+))?%$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Returns true iff `asset` is a valid HIP-4 outcome asset ID (`100_000_000 + 10 * outcomeId + side`,
 * where `side` is `0` or `1`). Rejects perp asset IDs and spot asset IDs below `100_000_000`.
 */
export function isOutcomeAssetId(asset: unknown): asset is number {
  if (typeof asset !== 'number' || !Number.isSafeInteger(asset) || asset < HIP4_ASSET_OFFSET) {
    return false;
  }
  const encoding = asset - HIP4_ASSET_OFFSET;
  return encoding % 10 <= 1;
}

function isPositiveAmountString(value: unknown): value is string {
  if (typeof value !== 'string' || !POSITIVE_DECIMAL_REGEX.test(value)) return false;
  return Number(value) > 0 && Number.isFinite(Number(value));
}

/**
 * Parses a Hyperliquid percentage fee rate string (`"0.01%"`, `"0.005%"`) into exact
 * integer tenths of a basis point (`"0.001%" === 1`) without floating-point rounding.
 */
export function parseFeeRateTenthsOfBps(maxFeeRate: unknown): number | null {
  if (typeof maxFeeRate !== 'string') return null;
  const match = PCT_FEE_RATE_REGEX.exec(maxFeeRate);
  if (!match) return null;
  const intPart = match[1]!;
  const fracPart = match[2] ?? '';
  if (fracPart.length > 3) {
    // Reject finer than 0.001% (1 tenth of a bps) to block rounding bypasses.
    return null;
  }
  const paddedFrac = fracPart.padEnd(3, '0');
  const tenths = Number(intPart) * 1000 + Number(paddedFrac);
  return Number.isSafeInteger(tenths) && tenths >= 0 ? tenths : null;
}

function validateHip4LimitOrderType(t: unknown): boolean {
  if (!isPlainRecord(t)) return false;
  const keys = Object.keys(t);
  if (keys.length !== 1 || keys[0] !== 'limit') return false;
  const limit = t.limit;
  if (!isPlainRecord(limit)) return false;
  const limitKeys = Object.keys(limit);
  if (limitKeys.length !== 1 || limitKeys[0] !== 'tif') return false;
  return typeof limit.tif === 'string' && VALID_HIP4_TIFS.has(limit.tif);
}

/**
 * Zero-I/O validator for Hyperliquid L1 actions signed by a Predictions API agent key.
 * Strictly enforces HIP-4 outcome asset bounds, `(0, 1)` prices, integer share sizes, `r === false`,
 * `grouping === 'na'`, and Close-Only sell-only + builder-free invariants.
 */
export function validatePredictionsL1Action(
  action: unknown,
  opts: {
    closeOnly: boolean;
    allowedBuilder?: Address;
    maxBuilderFeeBps?: number;
  }
): SignValidationResult {
  if (!isPlainRecord(action)) {
    return { ok: false, reason: 'Predictions L1 action must be an object' };
  }
  if ('vaultAddress' in action && action.vaultAddress !== undefined) {
    return { ok: false, reason: 'Predictions actions do not support vault addresses' };
  }
  const type = action.type;
  if (type === 'order') {
    if (action.grouping !== 'na') {
      return { ok: false, reason: 'Predictions orders require grouping="na"' };
    }
    if (!Array.isArray(action.orders) || action.orders.length === 0 || action.orders.length > MAX_ORDERS_PER_BATCH) {
      return { ok: false, reason: 'Predictions order batch must contain 1 to 50 orders' };
    }
    for (const order of action.orders) {
      if (!isPlainRecord(order)) {
        return { ok: false, reason: 'Invalid Predictions order entry' };
      }
      if (!isOutcomeAssetId(order.a)) {
        return { ok: false, reason: 'Order asset ID must be a valid HIP-4 outcome asset' };
      }
      if (typeof order.b !== 'boolean') {
        return { ok: false, reason: 'Order side flag must be boolean' };
      }
      if (order.r !== false) {
        return { ok: false, reason: 'Predictions outcome orders must set r=false' };
      }
      if (typeof order.p !== 'string' || !HIP4_PRICE_REGEX.test(order.p)) {
        return { ok: false, reason: 'Order price must lie strictly in (0, 1) with <= 5 decimals' };
      }
      if (typeof order.s !== 'string' || !HIP4_SIZE_REGEX.test(order.s)) {
        return { ok: false, reason: 'Order size must be a positive integer share count' };
      }
      if (!validateHip4LimitOrderType(order.t)) {
        return { ok: false, reason: 'Order type must be a single limit TIF entry' };
      }
      if (order.c !== undefined && (typeof order.c !== 'string' || !CLOID_REGEX.test(order.c))) {
        return { ok: false, reason: 'Invalid order cloid' };
      }
      if (opts.closeOnly && order.b !== false) {
        return { ok: false, reason: 'Close-Only mode only allows selling existing outcome shares' };
      }
    }

    if (action.builder !== undefined) {
      if (opts.closeOnly) {
        return { ok: false, reason: 'Builder fee is forbidden in Close-Only mode' };
      }
      const hasSellOrder = action.orders.some(o => isPlainRecord(o) && o.b === false);
      if (hasSellOrder) {
        return { ok: false, reason: 'Builder fee is forbidden on outcome sell orders' };
      }
      if (!isPlainRecord(action.builder) || typeof action.builder.b !== 'string' || !isAddress(action.builder.b)) {
        return { ok: false, reason: 'Invalid order builder specification' };
      }
      if (!opts.allowedBuilder || action.builder.b.toLowerCase() !== opts.allowedBuilder.toLowerCase()) {
        return { ok: false, reason: 'Builder address does not match approved configuration' };
      }
      const maxTenths = opts.maxBuilderFeeBps !== undefined ? Math.floor(opts.maxBuilderFeeBps * 10) : 0;
      if (
        typeof action.builder.f !== 'number' ||
        !Number.isSafeInteger(action.builder.f) ||
        action.builder.f < 0 ||
        action.builder.f > maxTenths
      ) {
        return { ok: false, reason: 'Order builder fee exceeds configured cap' };
      }
    }
    return { ok: true };
  }

  if (type === 'cancel') {
    if (!Array.isArray(action.cancels) || action.cancels.length === 0) {
      return { ok: false, reason: 'Cancel action requires at least one cancel entry' };
    }
    for (const c of action.cancels) {
      if (!isPlainRecord(c) || !isOutcomeAssetId(c.a) || !Number.isSafeInteger(c.o) || (c.o as number) < 0) {
        return { ok: false, reason: 'Cancel entry must target a valid HIP-4 outcome asset and oid' };
      }
    }
    return { ok: true };
  }

  if (type === 'cancelByCloid') {
    if (!Array.isArray(action.cancels) || action.cancels.length === 0) {
      return { ok: false, reason: 'CancelByCloid requires at least one cancel entry' };
    }
    for (const c of action.cancels) {
      if (
        !isPlainRecord(c) ||
        !isOutcomeAssetId(c.asset) ||
        typeof c.cloid !== 'string' ||
        !CLOID_REGEX.test(c.cloid)
      ) {
        return { ok: false, reason: 'CancelByCloid entry must target a valid HIP-4 outcome asset and cloid' };
      }
    }
    return { ok: true };
  }

  if (type === 'scheduleCancel') {
    if (action.time !== undefined && (!Number.isSafeInteger(action.time) || (action.time as number) <= 0)) {
      return { ok: false, reason: 'scheduleCancel time must be a positive integer' };
    }
    return { ok: true };
  }

  return { ok: false, reason: `Disallowed Predictions L1 action type: ${String(type)}` };
}

/**
 * Zero-I/O validator for Hyperliquid user-signed actions under a Predictions burner key.
 * Enforces self-withdraw destination matching, fail-closed Spot USDC token ID matching,
 * and exact integer tenths-of-bps builder fee verification.
 */
export function validatePredictionsUserAction(
  action: HyperliquidUserActionPayload,
  opts: {
    closeOnly: boolean;
    burnerAddress: Address;
    spotUsdcTokenId?: string;
    allowedBuilder?: Address;
    maxBuilderFeeBps: number;
  }
): SignValidationResult {
  if (!isPlainRecord(action)) {
    return { ok: false, reason: 'Predictions user action must be an object' };
  }

  switch (action.type) {
    case 'usdClassTransfer': {
      if (typeof action.toPerp !== 'boolean') {
        return { ok: false, reason: 'usdClassTransfer requires boolean toPerp' };
      }
      if (!isPositiveAmountString(action.amount)) {
        return { ok: false, reason: 'usdClassTransfer requires positive amount' };
      }
      return { ok: true };
    }

    case 'withdraw3': {
      if (typeof action.destination !== 'string' || !isAddress(action.destination)) {
        return { ok: false, reason: 'withdraw3 requires a valid destination address' };
      }
      if (action.destination.toLowerCase() !== opts.burnerAddress.toLowerCase()) {
        return { ok: false, reason: 'withdraw3 destination must match Predictions burner address' };
      }
      if (!isPositiveAmountString(action.amount)) {
        return { ok: false, reason: 'withdraw3 requires positive amount' };
      }
      return { ok: true };
    }

    case 'spotSend': {
      if (!opts.spotUsdcTokenId || !SPOT_USDC_TOKEN_ID_REGEX.test(opts.spotUsdcTokenId)) {
        return { ok: false, reason: 'Spot USDC token ID is not configured for spotSend' };
      }
      const expectedToken = `USDC:${opts.spotUsdcTokenId.toLowerCase()}`;
      if (action.token !== expectedToken) {
        return { ok: false, reason: 'spotSend token does not match configured Spot USDC token ID' };
      }
      if (typeof action.destination !== 'string' || !isAddress(action.destination)) {
        return { ok: false, reason: 'spotSend requires a valid destination address' };
      }
      if (!isPositiveAmountString(action.amount)) {
        return { ok: false, reason: 'spotSend requires positive amount' };
      }
      return { ok: true };
    }

    case 'approveBuilderFee': {
      if (opts.closeOnly) {
        return { ok: false, reason: 'approveBuilderFee is disabled in Close-Only mode' };
      }
      if (!opts.allowedBuilder || !isAddress(opts.allowedBuilder)) {
        return { ok: false, reason: 'Predictions builder address is not configured' };
      }
      if (typeof action.builder !== 'string' || action.builder.toLowerCase() !== opts.allowedBuilder.toLowerCase()) {
        return { ok: false, reason: 'approveBuilderFee builder does not match configured builder' };
      }
      const feeTenthsBps = parseFeeRateTenthsOfBps(action.maxFeeRate);
      if (feeTenthsBps === null) {
        return { ok: false, reason: 'Invalid approveBuilderFee maxFeeRate format' };
      }
      const maxAllowedTenthsBps = Math.floor(opts.maxBuilderFeeBps * 10);
      if (feeTenthsBps > maxAllowedTenthsBps) {
        return { ok: false, reason: 'approveBuilderFee maxFeeRate exceeds configured cap' };
      }
      return { ok: true };
    }

    case 'approveAgent':
      return { ok: false, reason: 'approveAgent cannot be submitted via signPredictionsUserAction' };

    default:
      return {
        ok: false,
        reason: `Unsupported Predictions user action type: ${String((action as { type?: unknown }).type)}`
      };
  }
}
