import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { DEFAULT_REWARDS_PREFS, useRewardsStore } from 'lib/rewards/store';
import { REWARDS_TIERS } from 'lib/rewards/tiers';
import type { IRewardsReceipt, RewardsPersistedState, RewardsQuestProgress, SeasonArchive } from 'lib/rewards/types';
import { navigate } from 'lib/woozie';

import { ArcadeQuestStrip } from '../ArcadeQuestStrip';
import { RewardsHomeStrip } from '../RewardsHomeStrip';
import { RewardsRoot } from '../RewardsRoot';
import { drawSeasonShareCard } from '../SeasonShareCard';

const mockRefresh = jest.fn(async () => {});
const mockClaimQuest = jest.fn(async (_k: string) => true);

let mockNetworkId = 'mainnet';
let mockCommandMode = false;
let mockPrivacyHidden = false;
let mockPerpsMaxBps = 0;
let mockPredictionsMaxBps = 0;
let mockObsidianOmitsBuilder = false;
let mockRewardsEnabled = true;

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

jest.mock('lib/miden/front', () => ({
  useNetwork: () => ({ id: mockNetworkId, name: mockNetworkId === 'mainnet' ? 'Mainnet' : 'Testnet' })
}));

jest.mock('app/hooks/useBackWithFallback', () => ({
  useBackWithFallback: () => jest.fn()
}));

jest.mock('components/flow/FlowPresentation', () => ({
  useFlowPresentation: () => (mockCommandMode ? 'command' : 'compact'),
  useCommandWorkbenchSlots: () => null,
  useRegisterCommandFlowBack: jest.fn(),
  useRegisterCommandFlowTitle: jest.fn()
}));

jest.mock('../useRewardsPrivacyHidden', () => ({
  useRewardsPrivacyHidden: () => mockPrivacyHidden
}));

jest.mock('app/pages/MyBadges', () => ({
  BadgesGridContent: ({ showMainnetNotice }: { showMainnetNotice?: boolean }) => (
    <div data-testid="badges-grid-content" data-notice={String(Boolean(showMainnetNotice))} />
  )
}));

jest.mock('lib/rewards/engine', () => ({
  rewardsEngine: {
    refresh: () => mockRefresh(),
    claimQuest: (k: string) => mockClaimQuest(k)
  }
}));

jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => ({
    config: {
      features: { perps: true, predictions: true },
      perps: { maxBuilderFeeBps: mockPerpsMaxBps },
      predictions: { maxBuilderFeeBps: mockPredictionsMaxBps },
      rewards: { enabled: mockRewardsEnabled, obsidianOmitsBuilder: mockObsidianOmitsBuilder }
    }
  })
}));

jest.mock('lib/woozie', () => ({
  HistoryAction: { Replace: 'replace', Push: 'push' },
  navigate: jest.fn()
}));

jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticMedium: jest.fn(),
  hapticSelection: jest.fn(),
  hapticSuccess: jest.fn(),
  hapticError: jest.fn()
}));

const mockFsWriteFile = jest.fn(async (_opts?: unknown) => ({ uri: 'file:///cache/share.png' }));
const mockNativeShare = jest.fn(async (_opts?: unknown) => {});
jest.mock('@capacitor/filesystem', () => ({
  Directory: { Cache: 'CACHE' },
  Filesystem: { writeFile: (opts: unknown) => mockFsWriteFile(opts) }
}));
jest.mock('@capacitor/share', () => ({
  Share: { share: (opts: unknown) => mockNativeShare(opts) }
}));

let mockMobilePlatform = false;
jest.mock('lib/platform', () => ({
  isMobile: () => mockMobilePlatform,
  isDesktop: () => false
}));

jest.mock('lib/i18n/core', () => ({
  getNumberSymbols: () => ({ group: ',', decimal: '.' })
}));

jest.mock('app/icons/v2', () => ({
  Icon: () => null,
  IconName: new Proxy({}, { get: (_t, k) => String(k) })
}));

jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: React.PropsWithChildren<{ open?: boolean }>) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children, ...rest }: React.PropsWithChildren<Record<string, unknown>>) => (
    <div data-testid={rest['data-testid'] as string}>{children}</div>
  ),
  DrawerHeader: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  DrawerTitle: ({ children }: React.PropsWithChildren) => <h2>{children}</h2>,
  DrawerDescription: ({ children }: React.PropsWithChildren) => <p>{children}</p>,
  DrawerFooter: ({ children }: React.PropsWithChildren) => <footer>{children}</footer>
}));

function makeState(overrides: Partial<RewardsPersistedState> = {}): RewardsPersistedState {
  const now = Date.UTC(2026, 9, 15, 12, 0, 0);
  return {
    version: 1,
    seasonId: 'season-1',
    highWaterNowMs: now,
    totalPoints: 2750,
    receiptPoints: 2450,
    questPoints: 300,
    tierId: 'silver',
    feeTierId: 'silver',
    carryoverTierId: 'gold',
    streak: {
      currentWeeks: 3,
      longestWeeks: 3,
      lastActiveWeek: '2026-W42',
      shieldsHeld: 2,
      shieldsGrantedTiers: ['bronze', 'silver'],
      activeDaysThisWeek: ['2026-10-12', '2026-10-14'],
      multiplierBps: 11_000,
      atRisk: false,
      weekEndsInMs: 2 * 86_400_000
    },
    claimedQuestKeys: {},
    shieldGrantedKeys: {},
    notifiedKeys: {},
    seasonEarnPeakUsd: 0,
    estimatedFeesSavedUsd: 4.25,
    dailyUsage: {},
    legacyCreditGranted: false,
    legacyBadgesCredited: [],
    pendingCount: 0,
    updatedAt: now,
    ...overrides
  };
}

function makeReceipts(count = 2): IRewardsReceipt[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `rcpt-${idx}`,
    seasonId: 'season-1',
    accountId: '0xabc',
    vertical: idx % 2 === 0 ? 'swap' : 'send',
    settledAt: Date.UTC(2026, 9, 15, 11, 0, 0) - idx * 86_400_000,
    utcDay: `2026-10-${15 - idx}`,
    utcWeek: '2026-W42',
    notionalUsd: 50,
    rawPoints: 50,
    creditedPoints: idx === 1 ? 25 : 50,
    penaltyFactor: idx === 1 ? 0.5 : 1,
    statusReason: idx === 1 ? 'wash-penalty' : 'credited',
    meta: idx === 0 ? { txId: '0xdeadbeef123456' } : undefined
  }));
}

function makeQuests(): RewardsQuestProgress[] {
  return [
    {
      id: 'pioneer-first-swap',
      category: 'pioneer',
      periodKey: 'season-1',
      titleKey: 'rewardsQuestPioneerSwapTitle',
      descriptionKey: 'rewardsQuestPioneerSwapDesc',
      points: 100,
      current: 1,
      target: 1,
      completed: true,
      claimed: false,
      actionTarget: 'swap',
      actionRoute: '/swap'
    },
    {
      id: 'wk-send-1',
      category: 'weekly',
      periodKey: '2026-W42',
      titleKey: 'rewardsQuestWkSend1Title',
      descriptionKey: 'rewardsQuestWkSend1Desc',
      points: 50,
      current: 0,
      target: 1,
      completed: false,
      claimed: false,
      actionTarget: 'send',
      actionRoute: '/send'
    },
    {
      id: 'eco-arcade',
      category: 'ecosystem',
      periodKey: 'season-1',
      titleKey: 'rewardsQuestEcosystemArcadeTitle',
      descriptionKey: 'rewardsQuestEcosystemArcadeDesc',
      points: 50,
      current: 1,
      target: 1,
      completed: true,
      claimed: false,
      actionTarget: 'arcade',
      actionRoute: '/arcade'
    },
    {
      id: 'seasonal-streak',
      category: 'seasonal',
      periodKey: 'season-1',
      titleKey: 'rewardsQuestSeasonalStreakTitle',
      descriptionKey: 'rewardsQuestSeasonalStreakDesc',
      points: 300,
      current: 4,
      target: 4,
      completed: true,
      claimed: true,
      actionTarget: 'rewards',
      actionRoute: '/rewards'
    }
  ];
}

function seedStore(
  opts: {
    hydrated?: boolean;
    state?: RewardsPersistedState | null;
    receipts?: IRewardsReceipt[];
    quests?: RewardsQuestProgress[];
    archives?: SeasonArchive[];
    lastSeenRecapSeasonId?: string;
  } = {}
) {
  useRewardsStore.setState({
    isHydrated: opts.hydrated ?? true,
    state: opts.state === undefined ? makeState() : opts.state,
    receipts: opts.receipts ?? makeReceipts(),
    quests: opts.quests ?? makeQuests(),
    pending: [{ id: 'p-1', vertical: 'bridge-in', startedAt: Date.now(), titleKey: 'rewardsPendingBridgeIn' }],
    archives: opts.archives ?? [],
    prefs: { ...DEFAULT_REWARDS_PREFS, lastSeenRecapSeasonId: opts.lastSeenRecapSeasonId },
    eligibility: {
      isMainnet: mockNetworkId === 'mainnet',
      hasCustomOverride: false,
      swapAvailable: true,
      nearIntentsAvailable: true,
      earnAvailable: true,
      midenNameAvailable: true,
      arcadeGcAvailable: true,
      perpsTradeAvailable: true,
      perpsCloseOnly: false,
      predictionsTradeAvailable: true,
      predictionsCloseOnly: false,
      hasEvmKey: true,
      canBridgeIn: true,
      canSendExternal: true
    },
    lastError: null
  });
}

beforeEach(() => {
  mockNetworkId = 'mainnet';
  mockCommandMode = false;
  mockPrivacyHidden = false;
  mockMobilePlatform = false;
  mockPerpsMaxBps = 0;
  mockPredictionsMaxBps = 0;
  mockObsidianOmitsBuilder = false;
  mockRewardsEnabled = true;
  Element.prototype.scrollIntoView = jest.fn();
  jest.clearAllMocks();
});

describe('RewardsRoot & satellite components', () => {
  it('shows loading skeleton while unhydrated and hydrates on mount', () => {
    const hydrateSpy = jest.fn(async () => {});
    seedStore({ hydrated: false, state: null, receipts: [], quests: [] });
    useRewardsStore.setState({ hydrate: hydrateSpy });

    render(<RewardsRoot />);
    expect(screen.getByTestId('rewards-loading-skeleton')).toBeInTheDocument();
    expect(hydrateSpy).toHaveBeenCalledTimes(1);
  });

  it('stays completely silent on trading fee discounts, bps, and Est. Fees Saved when maxBuilderFeeBps === 0', () => {
    seedStore();
    render(<RewardsRoot />);

    expect(screen.queryByTestId('rewards-fees-saved-card')).toBeNull();
    expect(screen.getByTestId('rewards-total-points')).toHaveTextContent('2,750');
    expect(screen.getByTestId('rewards-multiplier-stat')).toHaveTextContent('1.20x');

    // Switch to Tiers tab
    fireEvent.click(screen.getByTestId('rewards-tab-tiers'));
    expect(screen.getByTestId('rewards-tiers-tab')).toBeInTheDocument();
    for (const tier of REWARDS_TIERS) {
      const card = screen.getByTestId(`rewards-tier-card-${tier.id}`);
      expect(card.textContent).not.toContain('rewardsTierPerpsDiscount');
      expect(card.textContent).not.toContain('rewardsTierPerpsBase');
      expect(card.textContent).not.toContain('rewardsTierPredictionsDiscount');
      expect(card.textContent).not.toContain('rewardsTierPredictionsBase');
    }

    // Open Rules drawer: builder fee section must not appear
    fireEvent.click(screen.getByTestId('rewards-rules-trigger'));
    expect(screen.getByTestId('rewards-rules-drawer')).toBeInTheDocument();
    expect(screen.queryByTestId('rewards-rules-fee-section')).toBeNull();
  });

  it('surfaces fee savings and venue tier caps strictly when maxBuilderFeeBps > 0', () => {
    mockPerpsMaxBps = 5;
    mockPredictionsMaxBps = 3;
    mockObsidianOmitsBuilder = true;
    seedStore();
    render(<RewardsRoot />);

    expect(screen.getByTestId('rewards-fees-saved-card')).toHaveTextContent('$4.25');

    fireEvent.click(screen.getByTestId('rewards-tab-tiers'));
    const starterCard = screen.getByTestId('rewards-tier-card-starter');
    expect(starterCard.textContent).toContain('rewardsTierPerpsBase(bps=5.0)');
    expect(starterCard.textContent).toContain('rewardsTierPredictionsBase(bps=3.0)');
    const bronzeCard = screen.getByTestId('rewards-tier-card-bronze');
    expect(bronzeCard.textContent).toContain('rewardsTierPerpsDiscount(pct=20,bps=4.0)');
    expect(bronzeCard.textContent).toContain('rewardsTierPredictionsDiscount(pct=20,bps=2.4)');

    fireEvent.click(screen.getByTestId('rewards-rules-trigger'));
    const feeSection = screen.getByTestId('rewards-rules-fee-section');
    expect(feeSection).toHaveTextContent('rewardsRulesFeePerpsLine(bps=5.0)');
    expect(feeSection).toHaveTextContent('rewardsRulesFeePredictionsLine(bps=3.0)');
  });

  it('claims quests, navigates deep links, toggles notifications, inspects receipts, and masks privacy', async () => {
    seedStore({ receipts: makeReceipts(8) });
    mockCommandMode = true;
    render(<RewardsRoot />);

    // Claim preview quest & verify confirmation banner
    await act(async () => {
      fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));
    });
    expect(mockClaimQuest).toHaveBeenCalledWith('season-1:pioneer-first-swap');
    expect(screen.getByTestId('rewards-claim-feedback')).toHaveTextContent('rewardsQuestClaimSuccess');

    // Deep-link quest
    fireEvent.click(screen.getByTestId('rewards-go-quest-wk-send-1'));
    expect(navigate).toHaveBeenCalledWith('/send');

    // Inspect receipt drawer
    fireEvent.click(screen.getByTestId('rewards-receipt-row-rcpt-0'));
    expect(screen.getByTestId('rewards-receipt-drawer')).toBeInTheDocument();
    expect(screen.getByTestId('rewards-receipt-txid')).toHaveTextContent('0xdeadbeef123456');

    // Quests tab & Badges tab
    fireEvent.click(screen.getByTestId('rewards-tab-quests'));
    expect(screen.getByTestId('rewards-quests-tab')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('rewards-tab-badges'));
    expect(screen.getByTestId('badges-grid-content')).toHaveAttribute('data-notice', 'false');

    // Toggle notifications inside Rules drawer
    const setNotifSpy = jest.fn(async () => {});
    act(() => {
      useRewardsStore.setState({ setNotificationsEnabled: setNotifSpy });
    });
    fireEvent.click(screen.getByTestId('rewards-rules-trigger'));
    fireEvent.click(screen.getByTestId('rewards-notifications-toggle'));
    expect(setNotifSpy).toHaveBeenCalledWith(false);
  });

  it('shows non-mainnet notice and respects privacy masking on hero & ShareCard Canvas2D', async () => {
    mockNetworkId = 'testnet';
    mockPrivacyHidden = true;
    seedStore();
    render(<RewardsRoot />);

    expect(screen.getByTestId('rewards-mainnet-notice')).toBeInTheDocument();
    expect(screen.getByTestId('rewards-total-points')).toHaveTextContent('••••');

    fireEvent.click(screen.getByTestId('rewards-share-trigger'));
    expect(screen.getByTestId('rewards-share-drawer')).toBeInTheDocument();
    expect(screen.getByTestId('rewards-share-privacy-notice')).toBeInTheDocument();

    // Missing clipboard on non-supporting environment surfaces negative notice (no fake success)
    Object.assign(navigator, { clipboard: undefined });
    await act(async () => {
      fireEvent.click(screen.getByTestId('rewards-share-copy-btn'));
    });
    expect(screen.getByTestId('rewards-share-status')).toHaveTextContent('rewardsShareActionFailed');

    // Mobile Save PNG invokes Capacitor Filesystem + Share
    mockMobilePlatform = true;
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = jest.fn(() => 'data:image/png;base64,QUJD');
    try {
      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-share-download-btn'));
      });
      expect(mockFsWriteFile).toHaveBeenCalled();
      expect(mockNativeShare).toHaveBeenCalled();
      expect(screen.getByTestId('rewards-share-status')).toHaveTextContent('rewardsShareDownloaded');
    } finally {
      HTMLCanvasElement.prototype.toDataURL = origToDataURL;
    }

    // Off-mainnet Tiers hides fee-discount pills cleanly
    fireEvent.click(screen.getByTestId('rewards-tab-tiers'));
    expect(screen.getByTestId('rewards-tier-card-bronze').textContent).not.toContain('rewardsTierPerpsDiscount');
  });

  it('auto-opens unseen SeasonRecapDrawer and persists dismissal', () => {
    const setPrefsSpy = jest.fn(async () => {});
    mockPerpsMaxBps = 5;
    seedStore({
      archives: [
        {
          seasonId: 'season-0',
          seasonNumber: 0,
          startsAt: 1,
          endsAt: 2,
          totalPoints: 1200,
          volumePoints: 1000,
          questPoints: 200,
          bonusPoints: 0,
          peakTierId: 'bronze',
          longestStreakWeeks: 2,
          estimatedFeesSavedUsd: 1.5,
          archivedAt: 3
        }
      ]
    });
    useRewardsStore.setState({ setPrefs: setPrefsSpy });

    render(<RewardsRoot />);
    expect(screen.getByTestId('rewards-recap-drawer')).toBeInTheDocument();
    expect(screen.getByTestId('rewards-recap-fees-saved')).toHaveTextContent('$1.50');
    fireEvent.click(screen.getByTestId('rewards-recap-dismiss-btn'));
    expect(setPrefsSpy).toHaveBeenCalledWith({ lastSeenRecapSeasonId: 'season-0' });
  });

  it('drawSeasonShareCard renders strictly safe fields without wallet addresses, USD, or fees', () => {
    const fillTextCalls: string[] = [];
    const fakeCtx = {
      createLinearGradient: () => ({ addColorStop: jest.fn() }),
      fillRect: jest.fn(),
      save: jest.fn(),
      restore: jest.fn(),
      beginPath: jest.fn(),
      arc: jest.fn(),
      stroke: jest.fn(),
      roundRect: jest.fn(),
      rect: jest.fn(),
      fill: jest.fn(),
      measureText: () => ({ width: 80 }),
      fillText: (text: string) => fillTextCalls.push(text),
      set fillStyle(_v: unknown) {},
      set strokeStyle(_v: unknown) {},
      set globalAlpha(_v: unknown) {},
      set lineWidth(_v: unknown) {},
      set font(_v: unknown) {},
      set textAlign(_v: unknown) {}
    };
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: () => fakeCtx
    } as unknown as HTMLCanvasElement;

    drawSeasonShareCard(fakeCanvas, {
      brandLabel: 'Bread Wallet',
      seasonLabel: 'Season 1 · 75d remaining',
      tierLabel: 'Silver',
      tierId: 'silver',
      pointsLabel: 'Season points',
      pointsValue: '2,750',
      streakLabel: 'Weekly streak',
      streakValue: '3w',
      multiplierLabel: 'Points multiplier',
      multiplierValue: '1.20x',
      footerLabel: 'Bread Wallet · On-device verified activity'
    });

    const rendered = fillTextCalls.join(' | ');
    expect(rendered).toContain('Bread Wallet');
    expect(rendered).toContain('2,750');
    expect(rendered).not.toMatch(/0x[a-f0-9]{6,}/i);
    expect(rendered).not.toContain('$');
    expect(rendered).not.toContain('bps');
  });

  it('renders RewardsHomeStrip and ArcadeQuestStrip only when appropriate and navigates on click', () => {
    seedStore();
    const { rerender } = render(
      <>
        <RewardsHomeStrip reveal />
        <ArcadeQuestStrip />
      </>
    );

    const homeStrip = screen.getByTestId('rewards-home-strip');
    fireEvent.click(homeStrip);
    expect(navigate).toHaveBeenCalledWith('/rewards');

    const arcadeStrip = screen.getByTestId('arcade-quest-strip');
    fireEvent.click(arcadeStrip);
    expect(navigate).toHaveBeenCalledWith('/rewards/quests');

    // Empty when Arcade quest is already claimed or rewards disabled
    mockRewardsEnabled = false;
    seedStore({
      quests: makeQuests().map(q => ({ ...q, claimed: true }))
    });
    rerender(
      <>
        <RewardsHomeStrip reveal />
        <ArcadeQuestStrip />
      </>
    );
    expect(screen.queryByTestId('rewards-home-strip')).toBeNull();
    expect(screen.queryByTestId('arcade-quest-strip')).toBeNull();
  });

  it('celebrates quest claim with hold-in-place, portal burst, tier-up banner (0 bps silent), privacy redaction, and clean unmount timers', async () => {
    jest.useFakeTimers();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = jest.fn(
      () => null
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    try {
      const quests = makeQuests();
      seedStore({
        state: makeState({
          totalPoints: 2425,
          tierId: 'bronze',
          feeTierId: 'bronze',
          carryoverTierId: null,
          streak: {
            currentWeeks: 1,
            longestWeeks: 1,
            lastActiveWeek: '2026-W42',
            shieldsHeld: 2,
            shieldsGrantedTiers: ['bronze'],
            activeDaysThisWeek: ['2026-10-15'],
            multiplierBps: 10_500,
            atRisk: false,
            weekEndsInMs: 86_400_000
          }
        }),
        quests
      });

      mockClaimQuest.mockImplementationOnce(async () => {
        useRewardsStore.setState(prev => ({
          ...prev,
          state: prev.state
            ? {
                ...prev.state,
                totalPoints: 2525,
                tierId: 'silver',
                feeTierId: 'silver',
                streak: { ...prev.state.streak, shieldsHeld: 2 }
              }
            : null,
          quests: prev.quests.map(q => (q.id === 'pioneer-first-swap' ? { ...q, claimed: true } : q))
        }));
        return true;
      });

      const { unmount } = render(<RewardsRoot />);
      // Never open TierUpBanner on cold mount / hydration
      expect(screen.queryByTestId('rewards-tier-up-banner')).toBeNull();

      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));
      });

      // Claimed card stays mounted on Overview during grace window instead of vanishing immediately
      expect(screen.getByTestId('rewards-quest-claimed-pioneer-first-swap')).toBeInTheDocument();
      expect(screen.getByTestId('rewards-celebration-portal')).toBeInTheDocument();
      expect(screen.getByTestId('rewards-float-pts-pioneer-first-swap')).toHaveTextContent(
        'rewardsReceiptPlusPts(pts=100)'
      );
      expect(screen.getByTestId('rewards-total-points')).toHaveTextContent('2,525');

      // Tier-Up Banner opens strictly without fee copy when maxBuilderFeeBps === 0 and omits shield at 2/2 cap
      const banner = screen.getByTestId('rewards-tier-up-banner');
      expect(banner).toHaveAttribute('data-tier', 'silver');
      expect(banner.textContent).not.toContain('rewardsTierUpFeeDiscount');
      expect(banner.textContent).not.toContain('rewardsTierUpShield');
      expect(screen.getByTestId('rewards-celebration-live')).toHaveTextContent(
        'rewardsTierUpAnnouncement(pts=100,tier=Silver)'
      );

      // Clicking Share opens SeasonShareDrawer cleanly
      fireEvent.click(screen.getByTestId('rewards-tier-up-share'));
      expect(screen.getByTestId('rewards-share-drawer')).toBeInTheDocument();

      // Advance hold timer -> celebration sheen & portal unmount cleanly
      act(() => {
        jest.advanceTimersByTime(1500);
      });
      const heroSheen = screen.getByTestId('rewards-season-hero').querySelector('[data-celebrating="true"]');
      expect(heroSheen).toBeNull();
      expect(screen.queryByTestId('rewards-celebration-portal')).toBeNull();

      // Unmount with active tier-up auto-dismiss timer -> zero console.error / act warnings
      unmount();
      act(() => {
        jest.runOnlyPendingTimers();
      });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
      errorSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('keeps privacy masking intact across live announcement & Share under privacyHidden', async () => {
    mockPrivacyHidden = true;
    seedStore({
      state: makeState({ totalPoints: 2425, tierId: 'bronze', feeTierId: 'bronze', carryoverTierId: null })
    });
    mockClaimQuest.mockImplementationOnce(async () => {
      useRewardsStore.setState(prev => ({
        ...prev,
        state: prev.state ? { ...prev.state, totalPoints: 2525, tierId: 'silver', feeTierId: 'silver' } : null,
        quests: prev.quests.map(q => (q.id === 'pioneer-first-swap' ? { ...q, claimed: true } : q))
      }));
      return true;
    });

    render(<RewardsRoot />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));
    });

    expect(screen.getByTestId('rewards-total-points')).toHaveTextContent('••••');
    expect(screen.getByTestId('rewards-float-pts-pioneer-first-swap')).toHaveTextContent('rewardsQuestClaimed');
    expect(screen.getByTestId('rewards-celebration-live')).toHaveTextContent(
      'rewardsTierUpAnnouncementMasked(tier=Silver)'
    );
    expect(screen.getByTestId('rewards-celebration-live').textContent).not.toContain('100');
  });
});
