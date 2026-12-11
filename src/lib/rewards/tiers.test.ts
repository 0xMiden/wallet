import { computeEffectiveBuilderFee, formatTenthsAsBps } from './fee-tier';
import {
  higherTier,
  nextTierFor,
  REWARDS_TIER_BY_ID,
  REWARDS_TIERS,
  resolveCarryoverTier,
  resolveEffectiveFeeTier,
  tierForPoints
} from './tiers';

describe('rewards/tiers and fee-tier', () => {
  it('resolves tier thresholds, next tier, higherTier, and 14d carryover step-down', () => {
    expect(REWARDS_TIERS.map(t => t.id)).toEqual(['starter', 'bronze', 'silver', 'gold', 'obsidian']);
    expect(tierForPoints(-10).id).toBe('starter');
    expect(tierForPoints(Number.NaN).id).toBe('starter');
    expect(tierForPoints(499).id).toBe('starter');
    expect(tierForPoints(500).id).toBe('bronze');
    expect(tierForPoints(2_500).id).toBe('silver');
    expect(tierForPoints(10_000).id).toBe('gold');
    expect(tierForPoints(35_000).id).toBe('obsidian');

    expect(nextTierFor('starter')?.id).toBe('bronze');
    expect(nextTierFor('obsidian')).toBeNull();
    expect(higherTier('silver', 'gold')).toBe('gold');
    expect(higherTier('obsidian', 'bronze')).toBe('obsidian');

    expect(resolveCarryoverTier('starter', true)).toBeNull();
    expect(resolveCarryoverTier('gold', false)).toBeNull();
    expect(resolveCarryoverTier('gold', true)).toBe('silver');
    expect(resolveCarryoverTier('bronze', true)).toBe('starter');
    expect(resolveEffectiveFeeTier('starter', 'silver')).toBe('silver');
    expect(resolveEffectiveFeeTier('gold', 'silver')).toBe('gold');
    expect(REWARDS_TIER_BY_ID.obsidian.discountBps).toBe(8000);
  });

  it('computes exact integer tenths-of-bps across maxBuilderFeeBps in [0..100] with fail-safe 0 bps', () => {
    // 0 bps omits builder completely (never emits f: 0)
    const zero = computeEffectiveBuilderFee('perps', 'gold', 0);
    expect(zero.effectiveTenths).toBe(0);
    expect(zero.builderEnabled).toBe(false);
    expect(zero.discountActive).toBe(false);

    // Non-finite or negative maxBps fails safely to disabled builder
    expect(computeEffectiveBuilderFee('predictions', 'bronze', -5).builderEnabled).toBe(false);
    expect(computeEffectiveBuilderFee('predictions', 'bronze', Number.NaN).builderEnabled).toBe(false);

    // Starter = 0% discount -> full 5.0 bps (50 tenths)
    const starter = computeEffectiveBuilderFee('perps', 'starter', 5);
    expect(starter).toMatchObject({
      maxTenths: 50,
      effectiveTenths: 50,
      savedTenths: 0,
      effectiveFeeBps: 5,
      discountActive: false,
      builderEnabled: true
    });

    // Bronze = 20% off 5 bps -> 4.0 bps (40 tenths)
    expect(computeEffectiveBuilderFee('perps', 'bronze', 5).effectiveTenths).toBe(40);
    // Silver = 40% off 5 bps -> 3.0 bps (30 tenths)
    expect(computeEffectiveBuilderFee('perps', 'silver', 5).effectiveTenths).toBe(30);
    // Gold = 60% off 5 bps -> 2.0 bps (20 tenths)
    expect(computeEffectiveBuilderFee('perps', 'gold', 5).effectiveTenths).toBe(20);
    // Obsidian = 80% off 5 bps -> 1.0 bps (10 tenths), or 0 / builderEnabled=false when obsidianOmitsBuilder is set
    const obsDefault = computeEffectiveBuilderFee('predictions', 'obsidian', 5);
    expect(obsDefault.effectiveTenths).toBe(10);
    expect(obsDefault.builderEnabled).toBe(true);

    const obsOmit = computeEffectiveBuilderFee('predictions', 'obsidian', 5, { obsidianOmitsBuilder: true });
    expect(obsOmit.effectiveTenths).toBe(0);
    expect(obsOmit.savedTenths).toBe(50);
    expect(obsOmit.discountActive).toBe(true);
    expect(obsOmit.builderEnabled).toBe(false);

    // Exhaustive bound assertion for 0..100 integer bps across all tiers
    for (const tier of REWARDS_TIERS) {
      for (let maxBps = 0; maxBps <= 100; maxBps += 10) {
        const res = computeEffectiveBuilderFee('perps', tier.id, maxBps);
        expect(Number.isSafeInteger(res.effectiveTenths)).toBe(true);
        expect(res.effectiveTenths).toBeGreaterThanOrEqual(0);
        expect(res.effectiveTenths).toBeLessThanOrEqual(maxBps * 10);
      }
    }

    expect(formatTenthsAsBps(0)).toBe('0');
    expect(formatTenthsAsBps(-4)).toBe('0');
    expect(formatTenthsAsBps(25)).toBe('2.5');
    expect(formatTenthsAsBps(50)).toBe('5.0');
  });
});
