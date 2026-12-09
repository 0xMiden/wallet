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

    render(<QuestCelebrationPortal bursts={[SAMPLE_BURST]} privacyHidden={false} />);

    expect(screen.getByTestId('rewards-celebration-portal')).toBeInTheDocument();
    expect(screen.getByTestId('rewards-quest-burst-pioneer-first-swap')).toBeInTheDocument();
    expect(screen.getByTestId('rewards-float-pts-pioneer-first-swap')).toHaveTextContent(
      'rewardsReceiptPlusPts(pts=100)'
    );
  });

  it('redacts floating +pts under privacyHidden and unmounts portal completely under reduced motion', () => {
    const { rerender } = render(<QuestCelebrationPortal bursts={[SAMPLE_BURST]} privacyHidden />);
    expect(screen.getByTestId('rewards-float-pts-pioneer-first-swap')).toHaveTextContent('rewardsQuestClaimed');
    expect(screen.getByTestId('rewards-float-pts-pioneer-first-swap').textContent).not.toMatch(/\d/);

    mockReduceMotion = true;
    rerender(<QuestCelebrationPortal bursts={[SAMPLE_BURST]} privacyHidden={false} />);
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

    fireEvent.click(screen.getByTestId('rewards-tier-up-share'));
    expect(onShare).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('rewards-tier-up-dismiss'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('handles QuestClaimAction transitions and ClaimFeedbackHud privacy masking', () => {
    const onClaim = jest.fn();
    const onNavigate = jest.fn();
    render(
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
        <ClaimFeedbackHud visible showLedgerCounter totalPoints={2525} sessionDeltaPoints={100} privacyHidden />
      </>
    );

    act(() => {
      fireEvent.click(screen.getByTestId('rewards-claim-quest-q1'));
    });
    expect(onClaim).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('rewards-hud-total-points')).toHaveTextContent('••••');
    expect(screen.getByTestId('rewards-claim-feedback').textContent).not.toContain('100');
  });
});
