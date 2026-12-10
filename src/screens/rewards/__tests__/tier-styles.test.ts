import { renderHook } from '@testing-library/react';

import { IconName } from 'app/icons/v2';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import {
  formatPointsMultiplier,
  formatRewardsPoints,
  formatTierBonusAddon,
  PRIVACY_MASK,
  questActionCtaKey,
  receiptReasonKey,
  TIER_VISUAL_STYLES,
  useRewardsFeeVisibility,
  verticalIconName,
  verticalTitleKey
} from 'screens/rewards/tier-styles';

jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => getBridgeConfigSnapshot()
}));

jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: jest.fn(() => ({
    config: {
      perps: { maxBuilderFeeBps: 5 },
      predictions: { maxBuilderFeeBps: 10 },
      rewards: { obsidianOmitsBuilder: true }
    }
  }))
}));

describe('screens/rewards/tier-styles', () => {
  it('formats points, multipliers, and add-ons defensively', () => {
    expect(formatRewardsPoints(1234.6, false)).toBe((1235).toLocaleString());
    expect(formatRewardsPoints(-50, false)).toBe('0');
    expect(formatRewardsPoints(Number.NaN, false)).toBe('0');
    expect(formatRewardsPoints(999, true)).toBe(PRIVACY_MASK);

    expect(formatPointsMultiplier(2000, 11500)).toBe('1.35x');
    expect(formatPointsMultiplier(Number.NaN, Number.NaN)).toBe('1.00x');
    expect(formatTierBonusAddon(2500)).toBe('+0.25x');
    expect(formatTierBonusAddon(Number.NaN)).toBe('+0.00x');
    expect(TIER_VISUAL_STYLES.obsidian.accentVar).toBe('var(--tier-obsidian-accent)');
  });

  it('maps every vertical, status reason, and quest action CTA cleanly', () => {
    const verticals = [
      'perps',
      'predictions',
      'pred-win',
      'swap',
      'earn-deposit',
      'earn-hold',
      'bridge-in',
      'bridge-out',
      'send',
      'miden-name',
      'arcade-gc',
      'legacy-badge'
    ] as const;
    for (const v of verticals) {
      expect(verticalTitleKey(v)).toMatch(/^rewardsVertical/);
      expect(Object.values(IconName)).toContain(verticalIconName(v));
    }

    const reasons = [
      'daily-cap',
      'weekly-cap',
      'wash-penalty',
      'below-floor',
      'net-flow-zero',
      'bridge-out-zero',
      'duplicate-outcome',
      'roi-below-threshold',
      'unpriced-fail-closed',
      'credited',
      undefined
    ] as const;
    for (const r of reasons) {
      expect(receiptReasonKey(r)).toMatch(/^rewardsReason/);
    }

    const targets = ['swap', 'perps', 'predictions', 'earn', 'bridge', 'send', 'miden-name', 'arcade'] as const;
    for (const target of targets) {
      expect(questActionCtaKey(target)).toMatch(/^rewardsQuestCta/);
    }
    expect(questActionCtaKey('any' as any)).toMatch(/^rewardsQuestCta/);
  });

  it('derives fee visibility flags across valid and degenerate remote configs', () => {
    const { result, rerender } = renderHook(() => useRewardsFeeVisibility());
    expect(result.current).toEqual({
      perpsMaxBps: 5,
      predictionsMaxBps: 10,
      hasPerpsFeeDiscount: true,
      hasPredictionsFeeDiscount: true,
      hasAnyFeeDiscount: true,
      obsidianOmitsBuilder: true
    });

    jest.mocked(getBridgeConfigSnapshot).mockReturnValueOnce({
      config: {
        perps: { maxBuilderFeeBps: -2 },
        predictions: { maxBuilderFeeBps: Number.NaN as any },
        rewards: { obsidianOmitsBuilder: false }
      }
    } as any);
    rerender();
    expect(result.current).toEqual({
      perpsMaxBps: 0,
      predictionsMaxBps: 0,
      hasPerpsFeeDiscount: false,
      hasPredictionsFeeDiscount: false,
      hasAnyFeeDiscount: false,
      obsidianOmitsBuilder: false
    });
  });
});
