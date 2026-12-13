import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import {
  ClaimFeedbackHud,
  computeSafeBurstOrigin,
  QuestCardSheen,
  QuestCelebrationPortal,
  QuestClaimAction,
  TierUpBanner,
  type QuestCelebrationBurst,
  type TierUpCelebration
} from '../QuestCelebration';
import type { RewardsFeeVisibility } from '../tier-styles';

let mockReduceMotion: boolean | null = false;
jest.mock('framer-motion', () => {
  const actual = jest.requireActual('framer-motion');
  return {
    ...actual,
    useReducedMotion: () => mockReduceMotion
  };
});

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values
        ? `${key}(${Object.entries(values)
            .map(([k, v]) => `${k}=${v}`)
            .join(',')})`
        : key
  })
}));

jest.mock('app/icons/v2', () => ({
  Icon: () => null,
  IconName: new Proxy({}, { get: (_t, k) => String(k) })
}));

const ZERO_FEE_VISIBILITY: RewardsFeeVisibility = {
  perpsMaxBps: 0,
  predictionsMaxBps: 0,
  hasPerpsFeeDiscount: false,
  hasPredictionsFeeDiscount: false,
  hasAnyFeeDiscount: false,
  obsidianOmitsBuilder: false
};

const ACTIVE_FEE_VISIBILITY: RewardsFeeVisibility = {
  perpsMaxBps: 5,
  predictionsMaxBps: 0,
  hasPerpsFeeDiscount: true,
  hasPredictionsFeeDiscount: false,
  hasAnyFeeDiscount: true,
  obsidianOmitsBuilder: false
};

const SAMPLE_BURST: QuestCelebrationBurst = {
  id: 1,
  claimKey: 'season-1:pioneer-first-swap',
  questId: 'pioneer-first-swap',
  points: 100,
  origin: { x: 340, y: 200 },
  tierId: 'silver',
  upgradedTier: false
};

const SAMPLE_TIER_UP: TierUpCelebration = {
  id: 2,
  prevTierId: 'bronze',
  nextTierId: 'silver',
  pointsAwarded: 100,
  shieldsGained: 1,
  effectiveFeeTierUpgraded: true
};

describe('QuestCelebration primitives', () => {
  beforeEach(() => {
    mockReduceMotion = false;
  });

  it('computes safe fallback origin for empty DOMRect and renders burst + floating +pts in portal', () => {
    expect(computeSafeBurstOrigin(null).x).toBeGreaterThan(0);

    render(<QuestCelebrationPortal bursts={[SAMPLE_BURST]} />);

    expect(screen.getByTestId('rewards-celebration-portal')).toBeInTheDocument();
    expect(screen.getByTestId('rewards-quest-burst-pioneer-first-swap')).toBeInTheDocument();
    expect(screen.getByTestId('rewards-float-pts-pioneer-first-swap')).toHaveTextContent(
      'rewardsReceiptPlusPts(pts=100)'
    );
  });

  it('unmounts the active portal under reduced motion', () => {
    const { rerender } = render(<QuestCelebrationPortal bursts={[SAMPLE_BURST]} />);
    expect(screen.getByTestId('rewards-celebration-portal')).toBeInTheDocument();

    mockReduceMotion = true;
    rerender(<QuestCelebrationPortal bursts={[SAMPLE_BURST]} />);
    expect(screen.queryByTestId('rewards-celebration-portal')).toBeNull();
  });

  it('renders QuestCardSheen only when active and not reduced-motion', () => {
    const { container, rerender } = render(<QuestCardSheen active tierAccentVar="var(--tier-silver-accent)" />);
    expect(container.querySelector('[data-celebrating="true"]')).toBeInTheDocument();

    mockReduceMotion = true;
    rerender(<QuestCardSheen active tierAccentVar="var(--tier-silver-accent)" />);
    expect(container.querySelector('[data-celebrating="true"]')).toBeNull();
  });

  it('keeps TierUpBanner strictly silent about fees at 0 bps and surfaces fee discount only when active on mainnet', () => {
    const onShare = jest.fn();
    const onDismiss = jest.fn();

    const { rerender } = render(
      <TierUpBanner
        tierUp={SAMPLE_TIER_UP}
        isMainnet
        feeVisibility={ZERO_FEE_VISIBILITY}
        onShare={onShare}
        onDismiss={onDismiss}
      />
    );

    const banner = screen.getByTestId('rewards-tier-up-banner');
    expect(banner).toHaveAttribute('data-tier', 'silver');
    expect(banner).toHaveTextContent('rewardsTierUpMultiplier(addon=+0.10x)');
    expect(banner).toHaveTextContent('rewardsTierUpShieldOne');
    expect(screen.queryByTestId('rewards-tier-up-fee-perk')).toBeNull();

    // Respect shield cap: if shieldsGained === 0, do not claim a shield grant
    rerender(
      <TierUpBanner
        tierUp={{ ...SAMPLE_TIER_UP, shieldsGained: 0, effectiveFeeTierUpgraded: true }}
        isMainnet
        feeVisibility={ACTIVE_FEE_VISIBILITY}
        onShare={onShare}
        onDismiss={onDismiss}
      />
    );
    expect(screen.queryByText('rewardsTierUpShieldOne')).toBeNull();
    expect(screen.getByTestId('rewards-tier-up-fee-perk')).toHaveTextContent('rewardsTierUpFeeDiscount(pct=40)');

    // Obsidian with obsidianOmitsBuilder displays 100% fee waiver when active fees exist
    rerender(
      <TierUpBanner
        tierUp={{ ...SAMPLE_TIER_UP, prevTierId: 'gold', nextTierId: 'obsidian', effectiveFeeTierUpgraded: true }}
        isMainnet
        feeVisibility={{ ...ACTIVE_FEE_VISIBILITY, obsidianOmitsBuilder: true }}
        onShare={onShare}
        onDismiss={onDismiss}
      />
    );
    expect(screen.getByTestId('rewards-tier-up-fee-perk')).toHaveTextContent('rewardsTierUpFeeDiscount(pct=100)');

    fireEvent.click(screen.getByTestId('rewards-tier-up-share'));
    expect(onShare).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('rewards-tier-up-dismiss'));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // Plural shields & hover pause callbacks
    const onHoverChange = jest.fn();
    rerender(
      <TierUpBanner
        tierUp={{ ...SAMPLE_TIER_UP, shieldsGained: 2 }}
        isMainnet
        feeVisibility={ZERO_FEE_VISIBILITY}
        onShare={onShare}
        onDismiss={onDismiss}
        onHoverChange={onHoverChange}
      />
    );
    const updatedBanner = screen.getByTestId('rewards-tier-up-banner');
    expect(updatedBanner).toHaveTextContent('rewardsTierUpShieldPlural(count=2)');
    fireEvent.mouseEnter(updatedBanner);
    fireEvent.mouseLeave(updatedBanner);
    expect(onHoverChange).toHaveBeenNthCalledWith(1, true);
    expect(onHoverChange).toHaveBeenNthCalledWith(2, false);
  });

  it('computes burst origin from bounding rects, adapts to narrow viewports, and respects reduced motion on QuestClaimAction', () => {
    const fakeEl = {
      getBoundingClientRect: () => ({ left: 40, top: 80, width: 100, height: 40 })
    } as unknown as HTMLElement;
    expect(computeSafeBurstOrigin(fakeEl)).toEqual({ x: 90, y: 100 });

    const origInnerWidth = window.innerWidth;
    const origInnerHeight = window.innerHeight;
    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 700 });
      const midOrigin = computeSafeBurstOrigin(null);
      expect(midOrigin.x).toBeCloseTo(180);
      expect(midOrigin.y).toBeCloseTo(245);

      const { rerender } = render(<QuestCelebrationPortal bursts={[SAMPLE_BURST]} />);
      expect(screen.getByTestId('rewards-celebration-portal')).toBeInTheDocument();

      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 0 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 0 });
      expect(computeSafeBurstOrigin(null)).toEqual({ x: 195, y: 295.4 });
      rerender(<QuestCelebrationPortal bursts={[{ ...SAMPLE_BURST, upgradedTier: true }]} />);
      expect(screen.getByTestId('rewards-celebration-portal')).toHaveTextContent('rewardsReceiptPlusPts(pts=100)');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: origInnerHeight });
    }

    mockReduceMotion = true;
    const onClaim = jest.fn();
    const onNavigate = jest.fn();
    const { rerender } = render(
      <QuestClaimAction
        questId="q-rm"
        claimKey="season-1:q-rm"
        claimed
        completed
        isClaiming={false}
        justClaimed
        actionTarget="rewards"
        actionRoute="/rewards"
        actionCtaLabel="Open"
        onClaim={onClaim}
        onNavigateAction={onNavigate}
      />
    );
    expect(screen.getByTestId('rewards-quest-claimed-q-rm')).toBeInTheDocument();

    rerender(
      <QuestClaimAction
        questId="q-rm"
        claimKey="season-1:q-rm"
        claimed={false}
        completed
        isClaiming={false}
        justClaimed={false}
        actionTarget="rewards"
        actionRoute="/rewards"
        actionCtaLabel="Open"
        onClaim={onClaim}
        onNavigateAction={onNavigate}
      />
    );
    expect(screen.getByTestId('rewards-claim-quest-q-rm')).toBeInTheDocument();

    rerender(
      <QuestClaimAction
        questId="q-rm"
        claimKey="season-1:q-rm"
        claimed={false}
        completed={false}
        isClaiming={false}
        justClaimed={false}
        actionTarget="rewards"
        actionRoute="/rewards"
        actionCtaLabel="Open"
        onClaim={onClaim}
        onNavigateAction={onNavigate}
      />
    );
    expect(screen.queryByTestId('rewards-go-quest-q-rm')).toBeNull();
  });

  it('handles QuestClaimAction transitions and shows the claim total and delta', () => {
    const onClaim = jest.fn();
    const onNavigate = jest.fn();
    const { rerender } = render(
      <>
        <QuestClaimAction
          questId="q1"
          claimKey="season-1:q1"
          claimed={false}
          completed
          isClaiming={false}
          justClaimed={false}
          actionTarget="swap"
          actionRoute="/swap"
          actionCtaLabel="Swap"
          onClaim={onClaim}
          onNavigateAction={onNavigate}
        />
        <ClaimFeedbackHud visible showLedgerCounter totalPoints={2525} sessionDeltaPoints={100} />
      </>
    );

    act(() => {
      fireEvent.click(screen.getByTestId('rewards-claim-quest-q1'));
    });
    expect(onClaim).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('rewards-hud-total-points')).toHaveTextContent('2,525');
    expect(screen.getByTestId('rewards-claim-feedback')).toHaveTextContent('rewardsReceiptPlusPts(pts=100)');

    rerender(<ClaimFeedbackHud visible showLedgerCounter totalPoints={null} sessionDeltaPoints={0} />);
    expect(screen.getByTestId('rewards-claim-feedback')).toBeInTheDocument();
    expect(screen.queryByTestId('rewards-hud-total-points')).not.toBeInTheDocument();
  });
});
