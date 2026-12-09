import { REWARDS_TIER_BY_ID } from './tiers';
import type { RewardsTierId, VenueFeeTierSummary } from './types';

export interface EffectiveBuilderFeeOptions {
  obsidianOmitsBuilder?: boolean;
}

/**
 * Computes exact integer HyperCore builder fee in tenths of a basis point (`1 bps = 10 tenths`).
 * Bounded strictly within Vault sign-rules: `0 <= effectiveTenths <= Math.floor(maxBuilderFeeBps * 10)`.
 * When `maxTenths === 0` (or `effectiveTenths === 0`), `builderEnabled` is false so callers omit `builder`
 * completely rather than submitting `f: 0`.
 */
export function computeEffectiveBuilderFee(
  venue: 'perps' | 'predictions',
  tierId: RewardsTierId,
  maxBuilderFeeBps: number,
  options: EffectiveBuilderFeeOptions = {}
): VenueFeeTierSummary {
  const maxTenths =
    typeof maxBuilderFeeBps === 'number' && Number.isFinite(maxBuilderFeeBps) && maxBuilderFeeBps > 0
      ? Math.floor(maxBuilderFeeBps * 10)
      : 0;
  const tier = REWARDS_TIER_BY_ID[tierId];
  const discountBps = tier.id === 'obsidian' && options.obsidianOmitsBuilder === true ? 10_000 : tier.discountBps;
  const effectiveTenths = maxTenths === 0 ? 0 : Math.max(0, Math.floor((maxTenths * (10_000 - discountBps)) / 10_000));
  const savedTenths = Math.max(0, maxTenths - effectiveTenths);
  const discountActive = maxTenths > 0 && savedTenths > 0;

  return {
    venue,
    maxBuilderFeeBps: maxTenths / 10,
    maxTenths,
    effectiveTenths,
    savedTenths,
    effectiveFeeBps: effectiveTenths / 10,
    discountBps,
    discountActive,
    builderEnabled: effectiveTenths > 0
  };
}

/** Formats tenths-of-bps cleanly without float artifacts (e.g. 50 -> "5.0", 25 -> "2.5", 0 -> "0"). */
export function formatTenthsAsBps(tenths: number): string {
  const safe = Number.isFinite(tenths) && tenths > 0 ? Math.trunc(tenths) : 0;
  if (safe === 0) return '0';
  const whole = Math.floor(safe / 10);
  const frac = safe % 10;
  return `${whole}.${frac}`;
}
