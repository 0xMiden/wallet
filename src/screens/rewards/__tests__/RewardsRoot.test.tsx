import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { hapticSuccess } from 'lib/mobile/haptics';
import { SEASON_1_START_MS, SEASON_DURATION_MS } from 'lib/rewards/seasons';
import { DEFAULT_REWARDS_PREFS, useRewardsStore } from 'lib/rewards/store';
import { REWARDS_TIERS } from 'lib/rewards/tiers';
import type {
  IRewardsReceipt,
  PendingRewardsActivity,
  RewardsPersistedState,
  RewardsQuestProgress,
  SeasonArchive
} from 'lib/rewards/types';
import { navigate } from 'lib/woozie';

import { ArcadeQuestStrip } from '../ArcadeQuestStrip';
import { RewardsHomeStrip } from '../RewardsHomeStrip';
import { RewardsRoot } from '../RewardsRoot';
import { drawSeasonShareCard } from '../SeasonShareCard';

const mockRefresh = jest.fn(async () => {});
const mockClaimQuest = jest.fn(async (_k: string) => true);
const mockQuestClaimGate = {
  accounts: ['acct-main'] as string[],
  entries: new Map<string, { token: number; accountIdentity: string }>(),
  listeners: new Set<() => void>(),
  nextToken: 0
};

function notifyMockQuestClaims(): void {
  for (const listener of [...mockQuestClaimGate.listeners]) listener();
}

function mockRewardsAccountIdentity(accounts: readonly string[]): string {
  return JSON.stringify([...accounts].sort());
}

let mockNetworkId = 'mainnet';
let mockCommandMode = false;
let mockPerpsMaxBps = 0;
let mockPredictionsMaxBps = 0;
let mockObsidianOmitsBuilder = false;
let mockRewardsEnabled = true;
let mockCustomOverride = false;
let mockRewardsBridgeReady: boolean | undefined;
let mockRewardsUiEnabled = false;

jest.mock('lib/feature-flags', () => ({
  ...jest.requireActual<typeof import('lib/feature-flags')>('lib/feature-flags'),
  isRewardsUiEnabled: () => mockRewardsUiEnabled
}));

jest.mock('lib/miden-chain/effective-endpoints', () => {
  const actual = jest.requireActual('lib/miden-chain/effective-endpoints');
  return {
    ...actual,
    getActiveOverride: () =>
      mockCustomOverride
        ? {
            rpcUrl: 'https://custom.example',
            proverUrl: '',
            noteTransportUrl: '',
            faucetUrl: '',
            faucetApiUrl: '',
            explorerUrl: '',
            guardianUrl: '',
            allowNoGuardian: false,
            networkName: 'mainnet',
            presetName: 'custom'
          }
        : null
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

jest.mock('app/pages/MyBadges', () => ({
  BadgesGridContent: ({ showMainnetNotice }: { showMainnetNotice?: boolean }) => (
    <div data-testid="badges-grid-content" data-notice={String(Boolean(showMainnetNotice))} />
  )
}));

jest.mock('lib/rewards/engine', () => ({
  readRewardsAccountIdentity: () => mockRewardsAccountIdentity(mockQuestClaimGate.accounts),
  isDispatchedQuestClaimReserved: (accountIdentity: string, questKey: string) =>
    mockQuestClaimGate.entries.has(`${accountIdentity}\n${questKey}`),
  subscribeDispatchedQuestClaims: (listener: () => void) => {
    mockQuestClaimGate.listeners.add(listener);
    return () => {
      mockQuestClaimGate.listeners.delete(listener);
    };
  },
  rewardsEngine: {
    refresh: () => mockRefresh(),
    claimQuest: (questKey: string) => {
      const accountIdentity = mockRewardsAccountIdentity(mockQuestClaimGate.accounts);
      const mapKey = `${accountIdentity}\n${questKey}`;
      if (mockQuestClaimGate.entries.has(mapKey)) return Promise.resolve(false);
      const token = ++mockQuestClaimGate.nextToken;
      mockQuestClaimGate.entries.set(mapKey, { token, accountIdentity });
      notifyMockQuestClaims();
      const release = () => {
        const current = mockQuestClaimGate.entries.get(mapKey);
        if (current && current.token === token) {
          mockQuestClaimGate.entries.delete(mapKey);
          notifyMockQuestClaims();
        }
      };
      try {
        return Promise.resolve(mockClaimQuest(questKey)).finally(release);
      } catch (err) {
        release();
        return Promise.reject(err);
      }
    }
  }
}));

jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => ({
    ...(mockRewardsBridgeReady !== undefined
      ? { hydrated: mockRewardsBridgeReady, status: mockRewardsBridgeReady ? 'ready' : 'loading' }
      : {}),
    ...(mockRewardsBridgeReady !== false
      ? {
          config: {
            features: { perps: true, predictions: true },
            perps: { maxBuilderFeeBps: mockPerpsMaxBps },
            predictions: { maxBuilderFeeBps: mockPredictionsMaxBps },
            rewards: { enabled: mockRewardsEnabled, obsidianOmitsBuilder: mockObsidianOmitsBuilder }
          }
        }
      : {})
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
let mockDesktopPlatform = false;
let mockReduceMotion = false;
jest.mock('lib/platform', () => ({
  isMobile: () => mockMobilePlatform,
  isDesktop: () => mockDesktopPlatform
}));
jest.mock('framer-motion', () => {
  const actual = jest.requireActual('framer-motion');
  return {
    ...actual,
    useReducedMotion: () => mockReduceMotion
  };
});

jest.mock('lib/i18n/core', () => ({
  getNumberSymbols: () => ({ group: ',', decimal: '.' })
}));

jest.mock('app/icons/v2', () => ({
  Icon: () => null,
  IconName: new Proxy({}, { get: (_t, k) => String(k) })
}));

jest.mock('lib/ui/drawer', () => ({
  Drawer: ({
    open,
    onOpenChange,
    children
  }: React.PropsWithChildren<{ open?: boolean; onOpenChange?: (open: boolean) => void }>) =>
    open ? (
      <div>
        <button type="button" data-testid="mock-drawer-close" onClick={() => onOpenChange?.(false)} />
        {children}
      </div>
    ) : null,
  DrawerContent: ({ children, ...rest }: React.PropsWithChildren<Record<string, unknown>>) => (
    <div data-testid={rest['data-testid'] as string}>{children}</div>
  ),
  DrawerHeader: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  DrawerTitle: ({ children }: React.PropsWithChildren) => <h2>{children}</h2>,
  DrawerDescription: ({ children }: React.PropsWithChildren) => <p>{children}</p>,
  DrawerFooter: ({ children }: React.PropsWithChildren) => <footer>{children}</footer>
}));

const SEASON_1_FIXTURE_NOW_MS = Date.UTC(2026, 9, 15, 12, 0, 0);

function makeState(overrides: Partial<RewardsPersistedState> = {}): RewardsPersistedState {
  const now = SEASON_1_FIXTURE_NOW_MS;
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
      multiplierBps: 13_000,
      atRisk: false,
      weekEndsInMs: 2 * 86_400_000
    },
    claimedQuestKeys: {},
    shieldGrantedKeys: {},
    notifiedKeys: {},
    seasonEarnPeakUsd: 0,
    estimatedFeesSavedUsd: 4.25,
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
    statusReason: idx === 1 ? 'wash-penalty' : 'credited'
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
      periodKey: 'season-1:2026-W42',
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

function claimableQuests(): RewardsQuestProgress[] {
  return makeQuests().map(quest =>
    quest.id === 'wk-send-1' ? { ...quest, completed: true, claimed: false, current: 1 } : quest
  );
}

function seedStore(
  opts: {
    hydrated?: boolean;
    state?: RewardsPersistedState | null;
    receipts?: IRewardsReceipt[];
    quests?: RewardsQuestProgress[];
    pending?: PendingRewardsActivity[];
    archives?: SeasonArchive[];
    lastSeenRecapSeasonId?: string;
  } = {}
) {
  useRewardsStore.setState({
    isHydrated: opts.hydrated ?? true,
    state: opts.state === undefined ? makeState() : opts.state,
    receipts: opts.receipts ?? makeReceipts(),
    quests: opts.quests ?? makeQuests(),
    pending: opts.pending ?? [
      { id: 'p-1', vertical: 'bridge-in', startedAt: Date.now(), titleKey: 'rewardsPendingBridgeIn' }
    ],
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
  jest.useFakeTimers({
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'requestIdleCallback',
      'cancelIdleCallback',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout'
    ],
    now: SEASON_1_FIXTURE_NOW_MS
  });
  mockNetworkId = 'mainnet';
  mockCommandMode = false;
  mockMobilePlatform = false;
  mockPerpsMaxBps = 0;
  mockPredictionsMaxBps = 0;
  mockObsidianOmitsBuilder = false;
  mockRewardsEnabled = true;
  mockCustomOverride = false;
  mockRewardsUiEnabled = false;
  mockQuestClaimGate.accounts = ['acct-main'];
  mockQuestClaimGate.entries.clear();
  mockQuestClaimGate.listeners.clear();
  Element.prototype.scrollIntoView = jest.fn();
  jest.clearAllMocks();
  mockClaimQuest.mockImplementation(async () => true);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('RewardsRoot & satellite components', () => {
  it('shows the effective scoring multiplier for a six-week Obsidian streak', () => {
    const state = makeState({ tierId: 'obsidian', totalPoints: 250_000 });
    seedStore({ state: { ...state, streak: { ...state.streak, currentWeeks: 6, multiplierBps: 17_000 } } });

    render(<RewardsRoot />);

    expect(screen.getByTestId('rewards-multiplier-stat')).toHaveTextContent('1.70x');
  });

  it('advances the season countdown and clears previous-season metrics without a new ledger', () => {
    const seasonEnd = SEASON_1_START_MS + SEASON_DURATION_MS;
    const trustedAt = seasonEnd - 3_600_000;
    jest.useFakeTimers({ now: trustedAt - 3_600_000 });
    try {
      seedStore({ state: makeState({ highWaterNowMs: trustedAt, tierId: 'obsidian', totalPoints: 250_000 }) });
      render(<RewardsRoot />);
      expect(screen.getByTestId('rewards-season-countdown')).toHaveTextContent(
        'rewardsCountdownHoursMins(hours=1,minutes=0)'
      );
      expect(screen.getByTestId('rewards-hero-tier-pill')).toHaveTextContent('Obsidian');

      act(() => {
        jest.advanceTimersByTime(seasonEnd - Date.now());
      });
      expect(screen.getByTestId('rewards-season-countdown')).toHaveTextContent('rewardsSeasonNumber(number=2)');
      expect(screen.getByTestId('rewards-hero-tier-pill')).toHaveTextContent('Starter');
      expect(screen.getByTestId('rewards-total-points')).toHaveTextContent(/^0$/);
    } finally {
      jest.useRealTimers();
    }
  });

  it('clears the previous-season quest badge and claim buttons at rollover', () => {
    const seasonEnd = SEASON_1_START_MS + SEASON_DURATION_MS;
    jest.useFakeTimers({ now: seasonEnd - 1 });
    try {
      seedStore({ quests: claimableQuests() });
      render(<RewardsRoot initialTab="quests" />);

      expect(screen.getByTestId('segmented-control-badge')).toBeInTheDocument();
      expect(screen.getByTestId('rewards-claim-quest-wk-send-1')).toBeInTheDocument();

      act(() => {
        jest.advanceTimersByTime(1);
      });

      expect(screen.queryByTestId('segmented-control-badge')).toBeNull();
      expect(screen.queryByTestId('rewards-claim-quest-wk-send-1')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('clears the previous-season tier, carryover and points at rollover', () => {
    const seasonEnd = SEASON_1_START_MS + SEASON_DURATION_MS;
    jest.useFakeTimers({ now: seasonEnd - 1 });
    try {
      seedStore();
      render(<RewardsRoot initialTab="tiers" />);

      expect(screen.getByTestId('rewards-current-tier-pill')).toHaveTextContent('Silver');
      expect(screen.getByTestId('rewards-carryover-pill')).toBeInTheDocument();
      expect(screen.getByTestId('rewards-tiers-tab')).toHaveTextContent('rewardsTierTotalPts(pts=2,750)');

      act(() => {
        jest.advanceTimersByTime(1);
      });

      expect(screen.getByTestId('rewards-current-tier-pill')).toHaveTextContent('Starter');
      expect(screen.queryByTestId('rewards-carryover-pill')).toBeNull();
      expect(screen.getByTestId('rewards-tiers-tab')).toHaveTextContent('rewardsTierTotalPts(pts=0)');
    } finally {
      jest.useRealTimers();
    }
  });

  it('drops previous-season claim clicks before the rollover timer fires', async () => {
    const seasonEnd = SEASON_1_START_MS + SEASON_DURATION_MS;
    jest.useFakeTimers({ now: seasonEnd - 1 });
    try {
      seedStore({ quests: claimableQuests() });
      render(<RewardsRoot initialTab="quests" />);

      const claimButton = screen.getByTestId('rewards-claim-quest-wk-send-1');
      jest.setSystemTime(seasonEnd);
      await act(async () => {
        fireEvent.click(claimButton);
      });

      expect(mockClaimQuest).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('clears metrics from a previous window with the same season ID', () => {
    jest.useFakeTimers({ now: SEASON_1_START_MS + 1000 });
    try {
      seedStore({
        state: makeState({
          seasonEndsAt: SEASON_1_START_MS + SEASON_DURATION_MS - 1000,
          tierId: 'obsidian',
          totalPoints: 250_000
        })
      });
      render(<RewardsRoot />);

      expect(screen.getByTestId('rewards-season-countdown')).toHaveTextContent('rewardsSeasonNumber(number=1)');
      expect(screen.getByTestId('rewards-hero-tier-pill')).toHaveTextContent('Starter');
      expect(screen.getByTestId('rewards-total-points')).toHaveTextContent(/^0$/);
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows loading skeleton while unhydrated and hydrates on mount', () => {
    const hydrateSpy = jest.fn(async () => {});
    seedStore({ hydrated: false, state: null, receipts: [], quests: [] });
    useRewardsStore.setState({ hydrate: hydrateSpy });

    render(<RewardsRoot />);
    expect(screen.getByTestId('rewards-loading-skeleton')).toBeInTheDocument();
    expect(hydrateSpy).toHaveBeenCalledTimes(1);
  });

  it('shows the Mainnet notice without hydrating Rewards on a cold Testnet mount', () => {
    mockNetworkId = 'testnet';
    const hydrate = jest.fn(async () => {});
    seedStore({ hydrated: false });
    useRewardsStore.setState({ hydrate });

    render(<RewardsRoot />);

    expect(hydrate).not.toHaveBeenCalled();
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(screen.queryByTestId('rewards-loading-skeleton')).not.toBeInTheDocument();
    expect(screen.getByTestId('rewards-mainnet-notice')).toBeInTheDocument();
  });

  it('stays completely silent on trading fee discounts, bps, and Est. Fees Saved when maxBuilderFeeBps === 0', () => {
    seedStore();
    render(<RewardsRoot />);

    expect(screen.queryByTestId('rewards-fees-saved-card')).toBeNull();
    expect(screen.getByTestId('rewards-total-points')).toHaveTextContent('2,750');
    expect(screen.getByTestId('rewards-multiplier-stat')).toHaveTextContent('1.30x');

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

  it('claims quests, navigates deep links, toggles notifications, inspects receipts', async () => {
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
    expect(screen.getByTestId('rewards-receipt-credited')).toHaveTextContent('50');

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

  it('shows the non-mainnet notice and handles ShareCard actions', async () => {
    mockNetworkId = 'testnet';
    mockPerpsMaxBps = 5;
    mockPredictionsMaxBps = 3;
    seedStore();
    render(<RewardsRoot />);

    expect(screen.getByTestId('rewards-mainnet-notice')).toBeInTheDocument();
    expect(screen.getByTestId('rewards-total-points')).toHaveTextContent(/^0$/);

    fireEvent.click(screen.getByTestId('rewards-share-trigger'));
    expect(screen.getByTestId('rewards-share-drawer')).toBeInTheDocument();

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

    // Off-mainnet Tiers hides base and discounted fee pills even when venue caps are positive
    fireEvent.click(screen.getByTestId('rewards-tab-tiers'));
    const starterText = screen.getByTestId('rewards-tier-card-starter').textContent ?? '';
    expect(starterText).not.toContain('rewardsTierPerpsBase');
    expect(starterText).not.toContain('rewardsTierPredictionsBase');
    const bronzeText = screen.getByTestId('rewards-tier-card-bronze').textContent ?? '';
    expect(bronzeText).not.toContain('rewardsTierPerpsDiscount');
    expect(bronzeText).not.toContain('rewardsTierPredictionsDiscount');
  });

  it('auto-opens the newest unseen SeasonRecapDrawer and persists dismissal', () => {
    const setPrefsSpy = jest.fn(async () => {});
    mockPerpsMaxBps = 5;
    const olderArchive: SeasonArchive = {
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
    };
    seedStore({
      state: makeState({ seasonId: 'season-2', highWaterNowMs: 3 }),
      lastSeenRecapSeasonId: olderArchive.seasonId,
      archives: [
        olderArchive,
        {
          ...olderArchive,
          seasonId: 'season-1',
          seasonNumber: 1,
          startsAt: 3,
          endsAt: 4,
          archivedAt: 5,
          estimatedFeesSavedUsd: 8.25
        },
        { ...olderArchive, seasonId: 'season-2', seasonNumber: 2, archivedAt: 7, estimatedFeesSavedUsd: 99 },
        { ...olderArchive, seasonId: 'season-3', seasonNumber: 3, endsAt: Date.UTC(2026, 9, 16) }
      ]
    });
    useRewardsStore.setState({ setPrefs: setPrefsSpy });

    render(<RewardsRoot />);
    expect(screen.getByTestId('rewards-recap-drawer')).toBeInTheDocument();
    expect(screen.getByTestId('rewards-recap-fees-saved')).toHaveTextContent('$8.25');
    fireEvent.click(screen.getByTestId('rewards-recap-dismiss-btn'));
    expect(setPrefsSpy).toHaveBeenCalledWith({ lastSeenRecapSeasonId: 'season-1' });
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

  it('hides RewardsHomeStrip, sidebar pending marker, and ArcadeQuestStrip by default when Rewards UI flag is disabled', () => {
    seedStore();
    const cachedHome = document.createElement('main');
    cachedHome.dataset.sidebarCachedHome = '';
    document.body.appendChild(cachedHome);
    try {
      const { container, rerender } = render(
        <>
          <RewardsHomeStrip reveal />
          <ArcadeQuestStrip />
        </>
      );
      expect(screen.queryByTestId('rewards-home-strip')).toBeNull();
      expect(screen.queryByTestId('arcade-quest-strip')).toBeNull();
      expect(container.querySelector('[data-sidebar-home-card-pending="rewards"]')).toBeNull();

      mockRewardsBridgeReady = false;
      act(() => {
        useRewardsStore.setState({ isHydrated: false });
      });
      rerender(
        <>
          <RewardsHomeStrip reveal />
          <ArcadeQuestStrip />
        </>
      );
      expect(screen.queryByTestId('rewards-home-strip')).toBeNull();
      expect(screen.queryByTestId('arcade-quest-strip')).toBeNull();
      expect(container.querySelector('[data-sidebar-home-card-pending="rewards"]')).toBeNull();
    } finally {
      cachedHome.remove();
      mockRewardsBridgeReady = undefined;
    }
  });

  it('renders RewardsHomeStrip and ArcadeQuestStrip only when appropriate and navigates on click', () => {
    mockRewardsUiEnabled = true;
    try {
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

      // Hidden when rewards are disabled even if an unclaimed Arcade quest exists
      mockRewardsEnabled = false;
      rerender(
        <>
          <RewardsHomeStrip reveal />
          <ArcadeQuestStrip />
        </>
      );
      expect(screen.queryByTestId('rewards-home-strip')).toBeNull();
      expect(screen.queryByTestId('arcade-quest-strip')).toBeNull();

      mockRewardsEnabled = true;
      mockNetworkId = 'testnet';
      rerender(
        <>
          <RewardsHomeStrip reveal />
          <ArcadeQuestStrip />
        </>
      );
      expect(screen.queryByTestId('rewards-home-strip')).toBeNull();
      expect(screen.queryByTestId('arcade-quest-strip')).toBeNull();

      mockNetworkId = 'mainnet';
      mockCustomOverride = true;
      rerender(
        <>
          <RewardsHomeStrip reveal />
          <ArcadeQuestStrip />
        </>
      );
      expect(screen.queryByTestId('rewards-home-strip')).toBeNull();
      expect(screen.queryByTestId('arcade-quest-strip')).toBeNull();

      mockCustomOverride = false;
      rerender(
        <>
          <RewardsHomeStrip reveal />
          <ArcadeQuestStrip />
        </>
      );
      expect(screen.getByTestId('rewards-home-strip')).toBeInTheDocument();
      expect(screen.getByTestId('arcade-quest-strip')).toBeInTheDocument();

      // Separately hidden when rewards are enabled but every Arcade quest is already claimed
      mockRewardsEnabled = true;
      seedStore({
        quests: makeQuests().map(q => ({ ...q, claimed: true }))
      });
      rerender(
        <>
          <RewardsHomeStrip reveal />
          <ArcadeQuestStrip />
        </>
      );
      expect(screen.queryByTestId('arcade-quest-strip')).toBeNull();
    } finally {
      mockRewardsUiEnabled = false;
    }
  });

  it('marks pending during cached Home until Rewards store and bridge config settle independently', () => {
    mockRewardsUiEnabled = true;
    seedStore();
    const cachedHome = document.createElement('main');
    cachedHome.dataset.sidebarCachedHome = '';
    document.body.appendChild(cachedHome);
    mockRewardsBridgeReady = false;
    act(() => {
      useRewardsStore.setState({ isHydrated: true });
    });
    try {
      const { container, rerender } = render(<RewardsHomeStrip />);
      expect(container.querySelector('[data-sidebar-home-card-pending="rewards"]')).not.toBeNull();

      mockRewardsBridgeReady = true;
      mockRewardsEnabled = true;
      act(() => {
        useRewardsStore.setState({ isHydrated: false });
      });
      rerender(<RewardsHomeStrip />);
      expect(container.querySelector('[data-sidebar-home-card-pending="rewards"]')).not.toBeNull();
      expect(screen.queryByTestId('rewards-home-strip')).toBeNull();

      act(() => {
        useRewardsStore.setState({ isHydrated: true });
      });
      rerender(<RewardsHomeStrip />);
      expect(container.querySelector('[data-sidebar-home-card-pending="rewards"]')).toBeNull();
      expect(screen.getByTestId('rewards-home-strip')).toBeInTheDocument();

      mockRewardsEnabled = false;
      act(() => {
        useRewardsStore.setState({ isHydrated: false });
      });
      rerender(<RewardsHomeStrip />);
      expect(container.querySelector('[data-sidebar-home-card-pending="rewards"]')).toBeNull();
      expect(screen.queryByTestId('rewards-home-strip')).toBeNull();
    } finally {
      mockRewardsUiEnabled = false;
      cachedHome.remove();
      mockRewardsBridgeReady = undefined;
      mockRewardsEnabled = true;
    }
  });

  it('dispatches a queued quest claim once when its button is clicked twice', async () => {
    seedStore({
      quests: makeQuests().map(quest =>
        quest.id === 'wk-send-1' ? { ...quest, completed: true, claimed: false, current: 1 } : quest
      )
    });
    let resolveFirst!: (ok: boolean) => void;
    mockClaimQuest.mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          resolveFirst = resolve;
        })
    );

    render(<RewardsRoot />);
    fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));
    const queuedClaim = screen.getByTestId('rewards-claim-quest-wk-send-1');
    fireEvent.click(queuedClaim);
    fireEvent.click(queuedClaim);

    await act(async () => {
      resolveFirst(true);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockClaimQuest.mock.calls.filter(([key]) => key === 'season-1:2026-W42:wk-send-1')).toHaveLength(1);
    expect(screen.queryByText('rewardsQuestClaimFailed')).not.toBeInTheDocument();
  });

  it('detaches a queued claim when eligibility changes and lets a fresh claim run first', async () => {
    seedStore({ quests: claimableQuests() });
    let resolveA!: (ok: boolean) => void;
    let resolveC!: (ok: boolean) => void;
    mockClaimQuest.mockImplementation((key: string) => {
      if (key === 'season-1:pioneer-first-swap') {
        return new Promise<boolean>(resolve => {
          resolveA = resolve;
        });
      }
      if (key === 'season-1:eco-arcade') {
        return new Promise<boolean>(resolve => {
          resolveC = resolve;
        });
      }
      return Promise.resolve(true);
    });

    const { rerender } = render(<RewardsRoot />);
    fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));
    const queuedClaim = screen.getByTestId('rewards-claim-quest-wk-send-1');
    fireEvent.click(queuedClaim);
    fireEvent.click(queuedClaim);

    mockRewardsEnabled = false;
    rerender(<RewardsRoot />);
    mockRewardsEnabled = true;
    rerender(<RewardsRoot />);
    fireEvent.click(screen.getByTestId('rewards-claim-quest-eco-arcade'));

    expect(mockClaimQuest.mock.calls.map(([key]) => key)).toEqual([
      'season-1:pioneer-first-swap',
      'season-1:eco-arcade'
    ]);

    await act(async () => {
      resolveA(true);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockClaimQuest.mock.calls.map(([key]) => key)).toEqual([
      'season-1:pioneer-first-swap',
      'season-1:eco-arcade'
    ]);
    expect(screen.queryByText('rewardsQuestClaimFailed')).not.toBeInTheDocument();
    expect(screen.getByTestId('rewards-claim-quest-eco-arcade')).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(screen.getByTestId('rewards-claim-quest-eco-arcade'));
    expect(mockClaimQuest.mock.calls.filter(([key]) => key === 'season-1:eco-arcade')).toHaveLength(1);

    await act(async () => {
      resolveC(true);
    });
  });

  it('does not start a second write while a dispatched claim is still reserved', async () => {
    seedStore({ quests: claimableQuests() });
    let resolveB!: (ok: boolean) => void;
    mockClaimQuest.mockImplementation((key: string) => {
      if (key === 'season-1:2026-W42:wk-send-1') {
        return new Promise<boolean>(resolve => {
          resolveB = resolve;
        });
      }
      return Promise.resolve(true);
    });

    const { rerender } = render(<RewardsRoot />);
    fireEvent.click(screen.getByTestId('rewards-claim-quest-wk-send-1'));
    expect(mockClaimQuest).toHaveBeenCalledTimes(1);

    mockRewardsEnabled = false;
    rerender(<RewardsRoot />);
    mockRewardsEnabled = true;
    rerender(<RewardsRoot />);
    fireEvent.click(screen.getByTestId('rewards-claim-quest-wk-send-1'));

    expect(mockClaimQuest).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('rewardsQuestClaimFailed')).not.toBeInTheDocument();

    await act(async () => {
      resolveB(true);
    });
    expect(mockClaimQuest).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch a queued claim after Rewards unmounts', async () => {
    seedStore({ quests: claimableQuests() });
    let resolveA!: (ok: boolean) => void;
    mockClaimQuest.mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          resolveA = resolve;
        })
    );

    const { unmount } = render(<RewardsRoot />);
    fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));
    fireEvent.click(screen.getByTestId('rewards-claim-quest-wk-send-1'));
    expect(mockClaimQuest.mock.calls.map(([key]) => key)).toEqual(['season-1:pioneer-first-swap']);

    unmount();
    await act(async () => {
      resolveA(true);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockClaimQuest.mock.calls.map(([key]) => key)).toEqual(['season-1:pioneer-first-swap']);
  });

  it('keeps the burst origin captured when the claim was queued', async () => {
    seedStore({ quests: claimableQuests() });
    let resolveA!: (ok: boolean) => void;
    mockClaimQuest.mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          resolveA = resolve;
        })
    );
    render(<RewardsRoot />);
    fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));

    const clickRect = {
      x: 40,
      y: 80,
      left: 40,
      top: 80,
      right: 140,
      bottom: 120,
      width: 100,
      height: 40,
      toJSON() {
        return {};
      }
    } as DOMRect;
    const rectSpy = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(clickRect);
    try {
      fireEvent.click(screen.getByTestId('rewards-claim-quest-wk-send-1'));
      rectSpy.mockReturnValue({
        ...clickRect,
        x: 300,
        y: 400,
        left: 300,
        top: 400,
        right: 310,
        bottom: 410,
        width: 10,
        height: 10
      });
      await act(async () => {
        resolveA(true);
        await Promise.resolve();
        await Promise.resolve();
      });
      const burst = screen.getByTestId('rewards-quest-burst-wk-send-1');
      expect(burst).toHaveAttribute('data-origin-x', '90');
      expect(burst).toHaveAttribute('data-origin-y', '100');
    } finally {
      rectSpy.mockRestore();
    }
  });

  it('clears an active burst on tab changes without dropping a queued claim or replaying it', async () => {
    seedStore({ quests: claimableQuests() });
    const resolvers: Array<(ok: boolean) => void> = [];
    mockClaimQuest.mockImplementation(
      () =>
        new Promise<boolean>(resolve => {
          resolvers.push(resolve);
        })
    );

    const first = render(<RewardsRoot />);
    fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));
    await act(async () => {
      resolvers[0]!(true);
    });
    expect(screen.getByTestId('rewards-celebration-portal')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('rewards-claim-quest-wk-send-1'));
    fireEvent.click(screen.getByTestId('rewards-tab-quests'));
    expect(screen.queryByTestId('rewards-celebration-portal')).not.toBeInTheDocument();

    await act(async () => {
      resolvers[1]!(true);
    });
    expect(mockClaimQuest.mock.calls.map(([key]) => key)).toEqual([
      'season-1:pioneer-first-swap',
      'season-1:2026-W42:wk-send-1'
    ]);
    expect(screen.queryByTestId('rewards-celebration-portal')).not.toBeInTheDocument();
    expect(screen.queryByTestId('rewards-quest-burst-wk-send-1')).not.toBeInTheDocument();
    expect(screen.getByText('rewardsQuestClaimSuccess')).toBeInTheDocument();
    first.unmount();

    resolvers.length = 0;
    mockClaimQuest.mockClear();
    const second = render(<RewardsRoot initialTab="overview" />);
    fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));
    await act(async () => {
      resolvers[0]!(true);
    });
    expect(screen.getByTestId('rewards-celebration-portal')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('rewards-claim-quest-eco-arcade'));
    second.rerender(<RewardsRoot initialTab="quests" />);
    expect(screen.queryByTestId('rewards-celebration-portal')).not.toBeInTheDocument();

    await act(async () => {
      resolvers[1]!(true);
    });
    expect(mockClaimQuest).toHaveBeenCalledWith('season-1:eco-arcade');
    expect(screen.queryByTestId('rewards-celebration-portal')).not.toBeInTheDocument();
    expect(screen.queryByTestId('rewards-quest-burst-eco-arcade')).not.toBeInTheDocument();
    expect(screen.getByText('rewardsQuestClaimSuccess')).toBeInTheDocument();
  });

  it('keeps an in-flight claim reserved across remount and still claims a different quest or account', async () => {
    seedStore();
    let resolveHeld!: (ok: boolean) => void;
    mockClaimQuest.mockImplementation((key: string) => {
      if (key === 'season-1:pioneer-first-swap' && mockQuestClaimGate.accounts[0] === 'acct-main') {
        return new Promise<boolean>(resolve => {
          resolveHeld = resolve;
        });
      }
      return Promise.resolve(true);
    });

    const first = render(<RewardsRoot />);
    fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));
    expect(mockClaimQuest).toHaveBeenCalledTimes(1);
    first.unmount();

    const second = render(<RewardsRoot />);
    fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));
    expect(mockClaimQuest).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('rewardsQuestClaimFailed')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('rewards-claim-quest-eco-arcade'));
    expect(mockClaimQuest).toHaveBeenCalledWith('season-1:eco-arcade');
    await act(async () => {
      await Promise.resolve();
    });
    const heldPioneer = `${mockRewardsAccountIdentity(['acct-main'])}\nseason-1:pioneer-first-swap`;
    expect(mockQuestClaimGate.entries.has(heldPioneer)).toBe(true);

    mockQuestClaimGate.accounts = ['acct-other'];
    second.rerender(<RewardsRoot />);
    fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));
    expect(mockClaimQuest.mock.calls.filter(([key]) => key === 'season-1:pioneer-first-swap')).toHaveLength(2);
    expect(screen.queryByText('rewardsQuestClaimFailed')).not.toBeInTheDocument();

    await act(async () => {
      resolveHeld(true);
    });
  });

  it.each(['Testnet', 'disabled Rewards'])('does not hydrate Rewards during %s', scenario => {
    mockNetworkId = scenario === 'Testnet' ? 'testnet' : 'mainnet';
    mockRewardsEnabled = scenario !== 'disabled Rewards';
    seedStore({ hydrated: false });
    const hydrate = jest.spyOn(useRewardsStore.getState(), 'hydrate').mockResolvedValue(undefined);
    try {
      render(<RewardsRoot />);
      expect(hydrate).not.toHaveBeenCalled();
      expect(mockRefresh).not.toHaveBeenCalled();
      expect(screen.getByTestId('rewards-mainnet-notice')).toBeInTheDocument();
    } finally {
      hydrate.mockRestore();
    }
  });

  it('serializes concurrent quest claims so overlapping claims do not double-count one tier-up or shield grant', async () => {
    seedStore({
      state: makeState({
        totalPoints: 2425,
        tierId: 'bronze',
        feeTierId: 'bronze',
        carryoverTierId: null,
        streak: {
          currentWeeks: 1,
          longestWeeks: 1,
          lastActiveWeek: '2026-W50',
          shieldsHeld: 1,
          shieldsGrantedTiers: ['bronze'],
          activeDaysThisWeek: ['2026-12-08'],
          multiplierBps: 10_000,
          atRisk: false,
          weekEndsInMs: 86_400_000
        }
      }),
      quests: makeQuests().map(q => (q.id === 'wk-send-1' ? { ...q, completed: true, claimed: false, current: 1 } : q))
    });

    let resolveFirst!: (ok: boolean) => void;
    let resolveSecond!: (ok: boolean) => void;
    mockClaimQuest
      .mockImplementationOnce(
        () =>
          new Promise<boolean>(resolve => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<boolean>(resolve => {
            resolveSecond = resolve;
          })
      );

    render(<RewardsRoot />);

    fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));
    fireEvent.click(screen.getByTestId('rewards-claim-quest-wk-send-1'));

    expect(mockClaimQuest).toHaveBeenCalledTimes(1);

    await act(async () => {
      useRewardsStore.setState(prev => ({
        ...prev,
        state: prev.state
          ? {
              ...prev.state,
              totalPoints: 2525,
              tierId: 'silver',
              feeTierId: 'silver',
              streak: { ...prev.state.streak, shieldsHeld: 2, shieldsGrantedTiers: ['bronze', 'silver'] }
            }
          : null,
        quests: prev.quests.map(q => (q.id === 'pioneer-first-swap' ? { ...q, claimed: true } : q))
      }));
      resolveFirst(true);
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => expect(mockClaimQuest).toHaveBeenCalledTimes(2));

    await act(async () => {
      useRewardsStore.setState(prev => ({
        ...prev,
        state: prev.state ? { ...prev.state, totalPoints: 2575 } : null,
        quests: prev.quests.map(q => (q.id === 'wk-send-1' ? { ...q, claimed: true } : q))
      }));
      resolveSecond(true);
      await Promise.resolve();
      await Promise.resolve();
    });

    const banner = screen.getByTestId('rewards-tier-up-banner');
    expect(banner).toHaveTextContent('rewardsTierUpShieldOne');
    expect(banner.textContent).not.toContain('rewardsTierUpShieldPlural');
  });

  it('celebrates quest claim with hold-in-place, portal burst, tier-up banner (0 bps silent), and clean unmount timers', async () => {
    jest.useFakeTimers({ now: SEASON_1_FIXTURE_NOW_MS });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = jest.spyOn(globalThis, 'clearTimeout');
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

      // Capture long-lived Rewards timers still pending at t=1500ms (delta/feedback/tier-up-dismiss)
      const pendingRewardsTimerHandles = setTimeoutSpy.mock.calls
        .map((call, idx) => ({ delay: Number(call[1] ?? 0), id: setTimeoutSpy.mock.results[idx]?.value }))
        .filter(entry => entry.delay >= 2400 && entry.id !== undefined)
        .map(entry => entry.id);
      expect(pendingRewardsTimerHandles.length).toBeGreaterThanOrEqual(2);

      // Unmount with pending Rewards timers -> handles are cancelled cleanly, separate from console.error
      clearTimeoutSpy.mockClear();
      unmount();
      for (const timerHandle of pendingRewardsTimerHandles) {
        expect(clearTimeoutSpy).toHaveBeenCalledWith(timerHandle);
      }
      act(() => {
        jest.runOnlyPendingTimers();
      });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
      clearTimeoutSpy.mockRestore();
      setTimeoutSpy.mockRestore();
      errorSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('exports Rewards stats without wallet, USD, or fee data', async () => {
    const privateAddress = '0xabcdef0123456789abcdef0123456789abcdef01';
    const privateUsd = '9876.54';
    const privateFee = '4321.09';
    const fillText = jest.fn();
    const ctx = {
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
      fillText,
      fillStyle: '',
      strokeStyle: '',
      globalAlpha: 1,
      lineWidth: 1,
      font: '',
      textAlign: 'left'
    } as unknown as CanvasRenderingContext2D;
    const getContextSpy = jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);

    seedStore({
      state: makeState({
        totalPoints: 123456,
        estimatedFeesSavedUsd: Number(privateFee),
        seasonEarnPeakUsd: Number(privateUsd),
        accountId: privateAddress
      } as any)
    });
    const writeText = jest.fn<Promise<void>, [string]>(async () => {});
    const previousClipboard = navigator.clipboard;
    Object.assign(navigator, { clipboard: { writeText } });

    try {
      render(<RewardsRoot />);
      fireEvent.click(screen.getByTestId('rewards-share-trigger'));
      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-share-copy-btn'));
      });

      expect(writeText).toHaveBeenCalledTimes(1);
      const visibleSummary = writeText.mock.calls[0]?.[0] ?? '';
      const visibleCanvasText = fillText.mock.calls.map(([text]) => String(text)).join(' ');
      expect(visibleSummary).toContain('points=123,456');
      expect(visibleCanvasText).toContain('123,456');
      for (const sensitiveValue of [privateAddress, privateUsd, privateFee]) {
        expect(visibleSummary).not.toContain(sensitiveValue);
        expect(visibleCanvasText).not.toContain(sensitiveValue);
      }
    } finally {
      Object.assign(navigator, { clipboard: previousClipboard });
      getContextSpy.mockRestore();
    }
  });

  it('exercises claim failure, non-tier-up claim, receipt expand, pending list, empty quests, recap dismiss, and home/arcade strips', async () => {
    jest.useFakeTimers({ now: SEASON_1_FIXTURE_NOW_MS });
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = jest.fn(
      () => null
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    const setPrefsSpy = jest.fn(async () => {});
    const origState = makeState({
      totalPoints: 2000,
      tierId: 'bronze',
      feeTierId: 'bronze',
      carryoverTierId: null,
      streak: {
        currentWeeks: 1,
        longestWeeks: 1,
        lastActiveWeek: '2026-W42',
        shieldsHeld: 0,
        shieldsGrantedTiers: [],
        activeDaysThisWeek: ['2026-10-12'],
        multiplierBps: 10_000,
        atRisk: true,
        weekEndsInMs: 2 * 3600_000
      }
    });

    const tenReceipts: IRewardsReceipt[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `r-${idx}`,
      seasonId: 'season-1',
      accountId: '0xabc',
      vertical: 'swap',
      settledAt: Date.UTC(2026, 9, 15, 11, 0, 0) - idx * 86_400_000 * 2,
      utcDay: `2026-10-0${idx + 1}`,
      utcWeek: '2026-W42',
      notionalUsd: 50,
      rawPoints: 50,
      creditedPoints: idx === 7 ? 0 : 50,
      penaltyFactor: 1,
      statusReason: idx === 7 ? 'below-floor' : 'credited'
    }));

    seedStore({
      state: origState,
      receipts: tenReceipts,
      pending: [{ id: 'p-1', vertical: 'swap', startedAt: 1, titleKey: 'rewardsPendingSwap' }],
      archives: [
        {
          seasonId: 'season-0',
          seasonNumber: 0,
          startsAt: 1,
          endsAt: 2,
          totalPoints: 900,
          volumePoints: 700,
          questPoints: 200,
          bonusPoints: 0,
          peakTierId: 'bronze',
          longestStreakWeeks: 2,
          estimatedFeesSavedUsd: 0,
          archivedAt: 2
        }
      ]
    });
    act(() => {
      useRewardsStore.setState({ setPrefs: setPrefsSpy });
    });

    mockRewardsUiEnabled = true;
    try {
      const { rerender } = render(<RewardsRoot />);

      // Recap drawer open & dismiss
      expect(screen.getByTestId('rewards-recap-drawer')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('rewards-recap-dismiss-btn'));
      expect(setPrefsSpy).toHaveBeenCalledWith({ lastSeenRecapSeasonId: 'season-0' });

      // Streak at-risk & pending activity visible; Show all / Show less receipts
      expect(screen.getByTestId('rewards-pending-section')).toBeInTheDocument();
      expect(screen.getByText('rewardsStreakAtRiskPill')).toBeInTheDocument();
      expect(screen.getByTestId('rewards-toggle-receipts')).toHaveTextContent('rewardsShowAll');
      fireEvent.click(screen.getByTestId('rewards-toggle-receipts'));
      expect(screen.getByTestId('rewards-toggle-receipts')).toHaveTextContent('rewardsShowLess');

      // Claim failure returning false shows negative notice
      mockClaimQuest.mockResolvedValueOnce(false);
      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));
      });
      expect(screen.getByTestId('rewards-claim-feedback')).toHaveTextContent('rewardsQuestClaimFailed');

      // Claim throwing error shows negative notice
      mockClaimQuest.mockRejectedValueOnce(new Error('storage busy'));
      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));
      });
      expect(screen.getByTestId('rewards-claim-feedback')).toHaveTextContent('rewardsQuestClaimFailed');

      // Non-upgrading claim shows positive HUD feedback and auto-clears
      mockClaimQuest.mockResolvedValueOnce(true);
      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));
      });
      expect(screen.getByTestId('rewards-claim-feedback')).toHaveTextContent('rewardsQuestClaimSuccess');

      // Quests tab: navigate action + empty quests state
      fireEvent.click(screen.getByTestId('rewards-tab-quests'));
      fireEvent.click(screen.getByTestId('rewards-go-quest-wk-send-1'));
      expect(navigate).toHaveBeenCalledWith('/send');

      act(() => {
        useRewardsStore.setState({ quests: [] });
      });
      expect(screen.getByTestId('rewards-quests-empty')).toBeInTheDocument();

      // Home strip singular claimable & default branches + ArcadeQuestStrip hint branch
      act(() => {
        seedStore({
          state: makeState({ streak: { ...makeState().streak, currentWeeks: 0 } }),
          quests: [makeQuests()[0]!]
        });
      });
      rerender(
        <>
          <RewardsHomeStrip />
          <ArcadeQuestStrip />
        </>
      );
      expect(screen.getByTestId('rewards-home-strip')).toHaveTextContent('rewardsHomeStripClaimableOne');

      act(() => {
        seedStore({
          state: makeState({ streak: { ...makeState().streak, currentWeeks: 0 } }),
          quests: [{ ...makeQuests()[2]!, completed: false, claimed: false }]
        });
      });
      expect(screen.getByTestId('rewards-home-strip')).toHaveTextContent('rewardsHomeStripDefault');
      expect(screen.getByTestId('arcade-quest-strip')).toHaveTextContent('rewardsArcadeQuestHint');
    } finally {
      mockRewardsUiEnabled = false;
      HTMLCanvasElement.prototype.getContext = origGetContext;
      jest.useRealTimers();
    }
  });

  it('closes all remaining handlers, drawers, overview states, obsidian cap, reduced motion, and strips', async () => {
    const realSetTimeout = globalThis.setTimeout;
    jest.useFakeTimers({ now: SEASON_1_FIXTURE_NOW_MS });
    mockPerpsMaxBps = 5;
    mockPredictionsMaxBps = 5;
    mockDesktopPlatform = true;
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = jest.fn(
      () => null
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    mockRewardsUiEnabled = true;
    try {
      // 1. State=null fallback + bogus initialTab + desktop container + seen recap skipped
      seedStore({
        state: null,
        receipts: [],
        quests: [
          {
            ...makeQuests()[0]!,
            id: 'wk-custom-target',
            category: 'weekly',
            actionTarget: 'swap',
            completed: true,
            claimed: false
          }
        ],
        archives: [
          {
            seasonId: 'season-0',
            seasonNumber: 0,
            startsAt: 1,
            endsAt: 2,
            totalPoints: 100,
            volumePoints: 100,
            questPoints: 0,
            bonusPoints: 0,
            peakTierId: 'bronze',
            longestStreakWeeks: 1,
            estimatedFeesSavedUsd: 0,
            archivedAt: 3
          }
        ],
        lastSeenRecapSeasonId: 'season-0'
      });

      const { rerender, unmount } = render(<RewardsRoot initialTab="bogus" />);
      expect(screen.queryByTestId('rewards-recap-drawer')).toBeNull();
      expect(screen.getByTestId('rewards-overview-tab')).toBeInTheDocument();

      // View all quests handler -> switches to quests tab and claims quest directly from Quests tab
      fireEvent.click(screen.getByTestId('rewards-view-all-quests'));
      expect(screen.getByTestId('rewards-quests-tab')).toBeInTheDocument();
      mockClaimQuest.mockResolvedValueOnce(true);
      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-claim-quest-wk-custom-target'));
      });

      // Switch back to overview, test unseen recap onOpenChange(false) + Obsidian max tier + wash/miden-name receipt drawer
      act(() => {
        seedStore({
          state: makeState({
            tierId: 'obsidian',
            feeTierId: 'obsidian',
            totalPoints: 250_000,
            estimatedFeesSavedUsd: 25,
            highWaterNowMs: SEASON_1_START_MS + SEASON_DURATION_MS - 3_600_000,
            streak: {
              currentWeeks: 6,
              longestWeeks: 6,
              lastActiveWeek: '2026-W42',
              shieldsHeld: 3,
              shieldsGrantedTiers: ['bronze', 'silver', 'gold', 'platinum', 'diamond'],
              activeDaysThisWeek: ['2026-10-15'],
              multiplierBps: 12_000,
              atRisk: false,
              weekEndsInMs: 3_600_000
            }
          }),
          receipts: [
            {
              id: 'wash-1',
              seasonId: 'season-1',
              accountId: 'acc1',
              vertical: 'swap',
              settledAt: SEASON_1_START_MS + 1000,
              utcDay: '2026-10-01',
              utcWeek: '2026-W40',
              notionalUsd: 0,
              rawPoints: 40,
              creditedPoints: 48,
              penaltyFactor: 0.25,
              statusReason: 'wash-penalty'
            },
            {
              id: 'mname-1',
              seasonId: 'season-1',
              accountId: 'acc1',
              vertical: 'miden-name',
              settledAt: SEASON_1_START_MS + 2000,
              utcDay: '2026-10-01',
              utcWeek: '2026-W40',
              notionalUsd: 0,
              rawPoints: 50,
              creditedPoints: 50,
              statusReason: 'credited'
            }
          ],
          quests: [
            { ...makeQuests()[0]!, id: 'q-upgrade-1', points: 250_000, completed: true, claimed: false },
            { ...makeQuests()[0]!, id: 'q-upgrade-2', points: 250_000, completed: true, claimed: false }
          ],
          archives: [
            {
              seasonId: 'season-0',
              seasonNumber: 0,
              startsAt: 1,
              endsAt: 2,
              totalPoints: 100,
              volumePoints: 100,
              questPoints: 0,
              bonusPoints: 0,
              peakTierId: 'bronze',
              longestStreakWeeks: 1,
              estimatedFeesSavedUsd: 0,
              archivedAt: 3
            }
          ]
        });
      });

      fireEvent.click(screen.getByTestId('rewards-tab-overview'));
      expect(screen.getByText('rewardsMaxTierReached')).toBeInTheDocument();
      expect(screen.getByText('rewardsShieldProtectionActivePlural(count=3)')).toBeInTheDocument();
      expect(screen.getByTestId('rewards-recap-drawer')).toBeInTheDocument();

      // Close SeasonRecapDrawer via onOpenChange(false)
      const recapCloseButtons = screen.getAllByTestId('mock-drawer-close');
      fireEvent.click(recapCloseButtons[recapCloseButtons.length - 1]!);

      // Open and close the wash-penalty and Miden Name receipts.
      fireEvent.click(screen.getByTestId('rewards-receipt-row-wash-1'));
      expect(screen.getByTestId('rewards-receipt-drawer')).toBeInTheDocument();
      expect(screen.getByTestId('rewards-receipt-drawer')).toHaveTextContent('rewardsReasonWashPenalty');
      fireEvent.click(screen.getAllByTestId('mock-drawer-close')[0]!);
      expect(screen.queryByTestId('rewards-receipt-drawer')).toBeNull();

      rerender(<RewardsRoot initialTab="overview" />);
      expect(screen.getByTestId('rewards-fees-saved-card')).toHaveTextContent('$25.00');
      fireEvent.click(screen.getByTestId('rewards-receipt-row-mname-1'));
      expect(screen.getByTestId('rewards-receipt-credited')).toHaveTextContent('50');
      fireEvent.click(screen.getAllByTestId('mock-drawer-close')[0]!);

      // Tier-up banner accumulation, ceiling-reset stage animation, hover pause, dismiss, and reduced-motion branch
      act(() => {
        seedStore({
          state: makeState({
            tierId: 'bronze',
            feeTierId: 'bronze',
            totalPoints: 600,
            streak: { ...makeState().streak, shieldsHeld: 0 }
          }),
          quests: [
            { ...makeQuests()[0]!, id: 'q-up-a', points: 2500, completed: true, claimed: false },
            { ...makeQuests()[0]!, id: 'q-up-b', points: 2500, completed: true, claimed: false }
          ]
        });
      });
      mockClaimQuest.mockImplementationOnce(async () => {
        act(() => {
          seedStore({
            state: makeState({
              tierId: 'silver',
              feeTierId: 'silver',
              totalPoints: 3100,
              streak: { ...makeState().streak, shieldsHeld: 1 }
            }),
            quests: [
              { ...makeQuests()[0]!, id: 'q-up-a', points: 2500, completed: true, claimed: true },
              { ...makeQuests()[0]!, id: 'q-up-b', points: 2500, completed: true, claimed: false }
            ]
          });
        });
        return true;
      });
      mockClaimQuest.mockImplementationOnce(async () => {
        act(() => {
          seedStore({
            state: makeState({
              tierId: 'gold',
              feeTierId: 'gold',
              totalPoints: 5600,
              streak: { ...makeState().streak, shieldsHeld: 2 }
            }),
            quests: [
              { ...makeQuests()[0]!, id: 'q-up-a', points: 2500, completed: true, claimed: true },
              { ...makeQuests()[0]!, id: 'q-up-b', points: 2500, completed: true, claimed: true }
            ]
          });
        });
        return true;
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-claim-quest-q-up-a'));
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-claim-quest-q-up-b'));
      });
      act(() => {
        jest.advanceTimersByTime(290);
      });
      act(() => {
        jest.advanceTimersByTime(60);
      });
      const banners = screen.getAllByTestId('rewards-tier-up-banner');
      const banner = banners.find(el => el.getAttribute('data-tier') === 'gold')!;
      expect(banner).toBeDefined();
      expect(banner).toHaveTextContent('rewardsTierUpTitle(tier=Gold)');
      expect(banner).toHaveTextContent('rewardsTierUpShieldPlural(count=2)');

      const flushBannerExit = async (checkGone: () => boolean) => {
        for (let i = 0; i < 40; i += 1) {
          if (checkGone()) return;
          await act(async () => {
            jest.advanceTimersByTime(30);
            await new Promise(resolve => realSetTimeout(resolve, 20));
          });
        }
      };

      // Hover pauses 4800ms auto-dismissal; mouseLeave resumes it
      fireEvent.mouseEnter(banner);
      act(() => {
        jest.advanceTimersByTime(5000);
      });
      await flushBannerExit(() => screen.queryAllByTestId('rewards-tier-up-banner').length === 1);
      const hoveredBanner = screen.getByTestId('rewards-tier-up-banner');
      expect(hoveredBanner).toHaveAttribute('data-tier', 'gold');

      fireEvent.mouseLeave(hoveredBanner);
      act(() => {
        jest.advanceTimersByTime(4700);
      });
      expect(screen.getByTestId('rewards-tier-up-banner')).toHaveAttribute('data-tier', 'gold');
      act(() => {
        jest.advanceTimersByTime(200);
      });
      await flushBannerExit(() => screen.queryByTestId('rewards-tier-up-banner') === null);
      expect(screen.queryByTestId('rewards-tier-up-banner')).toBeNull();

      // Dismiss removes an active tier-up banner immediately (settled after exit transition)
      act(() => {
        seedStore({
          state: makeState({
            tierId: 'gold',
            feeTierId: 'gold',
            totalPoints: 5600,
            streak: { ...makeState().streak, shieldsHeld: 2 }
          }),
          quests: [
            { ...makeQuests()[0]!, id: 'q-up-c', points: 30_000, completed: true, claimed: false },
            { ...makeQuests()[0]!, id: 'q-reduced', points: 100, completed: true, claimed: false }
          ]
        });
      });
      fireEvent.click(screen.getByTestId('rewards-tab-quests'));
      mockClaimQuest.mockImplementationOnce(async () => {
        act(() => {
          seedStore({
            state: makeState({
              tierId: 'obsidian',
              feeTierId: 'obsidian',
              totalPoints: 35_600,
              streak: { ...makeState().streak, shieldsHeld: 3 }
            }),
            quests: [
              { ...makeQuests()[0]!, id: 'q-up-c', points: 30_000, completed: true, claimed: true },
              { ...makeQuests()[0]!, id: 'q-reduced', points: 100, completed: true, claimed: false }
            ]
          });
        });
        return true;
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-claim-quest-q-up-c'));
      });
      expect(screen.getByTestId('rewards-tier-up-banner')).toHaveAttribute('data-tier', 'obsidian');
      fireEvent.click(screen.getByTestId('rewards-tier-up-dismiss'));
      await flushBannerExit(() => screen.queryByTestId('rewards-tier-up-banner') === null);
      expect(screen.queryByTestId('rewards-tier-up-banner')).toBeNull();

      // Reduced motion omits burst portal & sheen while preserving claim feedback HUD
      mockReduceMotion = true;
      rerender(<RewardsRoot initialTab="quests" />);
      expect(screen.getByTestId('rewards-quests-tab')).toBeInTheDocument();
      mockClaimQuest.mockImplementationOnce(async () => {
        act(() => {
          seedStore({
            state: makeState({
              tierId: 'obsidian',
              feeTierId: 'obsidian',
              totalPoints: 35_700,
              streak: { ...makeState().streak, shieldsHeld: 3 }
            }),
            quests: [
              { ...makeQuests()[0]!, id: 'q-up-c', points: 30_000, completed: true, claimed: true },
              { ...makeQuests()[0]!, id: 'q-reduced', points: 100, completed: true, claimed: true }
            ]
          });
        });
        return true;
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-claim-quest-q-reduced'));
      });
      expect(screen.queryByTestId('rewards-celebration-portal')).toBeNull();
      expect(screen.getByTestId('rewards-quests-tab').querySelector('[data-celebrating="true"]')).toBeNull();
      expect(screen.getByTestId('rewards-claim-feedback')).toHaveTextContent('rewardsQuestClaimSuccess');

      // HomeStrip null state, plural claimable, streak-active & ArcadeQuestStrip unhydrated branches
      act(() => {
        seedStore({ state: null, quests: [] });
      });
      rerender(<RewardsHomeStrip />);
      expect(screen.getByTestId('rewards-home-strip')).toHaveTextContent('rewardsHomeStripDefault');

      act(() => {
        seedStore({ hydrated: false });
      });
      rerender(<ArcadeQuestStrip />);
      expect(screen.queryByTestId('arcade-quest-strip')).toBeNull();

      act(() => {
        seedStore({
          state: makeState({ streak: { ...makeState().streak, currentWeeks: 3 } }),
          quests: [
            { ...makeQuests()[0]!, id: 'c1', completed: true, claimed: false },
            { ...makeQuests()[0]!, id: 'c2', completed: true, claimed: false }
          ]
        });
      });
      rerender(<RewardsHomeStrip />);
      expect(screen.getByTestId('rewards-home-strip')).toHaveTextContent('rewardsHomeStripClaimablePlural');

      act(() => {
        seedStore({
          state: makeState({ streak: { ...makeState().streak, currentWeeks: 4 } }),
          quests: [{ ...makeQuests()[0]!, completed: false, claimed: false }]
        });
      });
      rerender(<RewardsHomeStrip />);
      expect(screen.getByTestId('rewards-home-strip')).toHaveTextContent('rewardsHomeStripStreak(weeks=4)');

      unmount();
    } finally {
      mockRewardsUiEnabled = false;
      mockReduceMotion = false;
      mockDesktopPlatform = false;
      mockPerpsMaxBps = 0;
      mockPredictionsMaxBps = 0;
      HTMLCanvasElement.prototype.getContext = origGetContext;
      jest.useRealTimers();
    }
  });

  it.each(['Testnet', 'custom override', 'disabled Rewards'])(
    'hides persisted Mainnet rewards on a cold %s mount and resumes hydration when eligibility returns',
    scenario => {
      mockNetworkId = scenario === 'Testnet' ? 'testnet' : 'mainnet';
      mockCustomOverride = scenario === 'custom override';
      mockRewardsEnabled = scenario !== 'disabled Rewards';
      mockPerpsMaxBps = 5;
      const hydrate = jest.fn(async () => undefined);
      seedStore({
        hydrated: false,
        archives: [
          {
            seasonId: 'season-distinct',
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
      useRewardsStore.setState({ hydrate });

      const fillText = jest.fn();
      const ctx = {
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
        fillText,
        fillStyle: '',
        strokeStyle: '',
        globalAlpha: 1,
        lineWidth: 1,
        font: '',
        textAlign: 'left'
      };
      const getContextSpy = jest
        .spyOn(HTMLCanvasElement.prototype, 'getContext')
        .mockReturnValue(ctx as unknown as CanvasRenderingContext2D);

      try {
        const { rerender } = render(<RewardsRoot />);

        expect(hydrate).not.toHaveBeenCalled();
        expect(mockRefresh).not.toHaveBeenCalled();
        expect(screen.queryByTestId('rewards-loading-skeleton')).not.toBeInTheDocument();
        expect(screen.queryByTestId('rewards-recap-drawer')).not.toBeInTheDocument();
        expect(screen.queryByText('2,750')).not.toBeInTheDocument();
        expect(screen.queryByText('Silver')).not.toBeInTheDocument();
        expect(screen.queryByTestId('rewards-receipt-row-rcpt-0')).not.toBeInTheDocument();
        expect(screen.queryByTestId('rewards-claim-quest-pioneer-first-swap')).not.toBeInTheDocument();
        expect(screen.queryByText('rewardsPendingBridgeIn')).not.toBeInTheDocument();
        expect(screen.getByTestId('rewards-mainnet-notice')).toBeInTheDocument();
        expect(screen.getByTestId('rewards-tab-tiers')).toBeInTheDocument();
        expect(screen.getByTestId('rewards-tab-badges')).toBeInTheDocument();

        fireEvent.click(screen.getByTestId('rewards-tab-tiers'));
        expect(screen.getByTestId('rewards-current-tier-pill')).toHaveTextContent('Starter');
        expect(screen.getByTestId('rewards-tiers-tab').textContent).not.toContain('2,750');
        fireEvent.click(screen.getByTestId('rewards-tab-badges'));
        expect(screen.getByTestId('badges-grid-content')).toBeInTheDocument();

        fireEvent.click(screen.getByTestId('rewards-share-trigger'));
        const painted = fillText.mock.calls.map(call => String(call[0]));
        expect(painted).toContain('Starter');
        expect(painted).not.toContain('Silver');
        expect(painted).not.toContain('2,750');
        fireEvent.click(screen.getByTestId('mock-drawer-close'));
        expect(screen.queryByTestId('rewards-share-drawer')).not.toBeInTheDocument();

        fireEvent.click(screen.getByTestId('rewards-rules-trigger'));
        expect(screen.getByTestId('rewards-rules-drawer')).toBeInTheDocument();
        expect(screen.queryByTestId('rewards-rules-fee-section')).not.toBeInTheDocument();
        fireEvent.click(screen.getByTestId('mock-drawer-close'));
        expect(screen.queryByTestId('rewards-rules-drawer')).not.toBeInTheDocument();

        act(() => {
          useRewardsStore.setState({ isHydrated: true });
        });
        act(() => {
          useRewardsStore.setState({ isHydrated: false });
        });
        expect(hydrate).not.toHaveBeenCalled();
        expect(mockRefresh).not.toHaveBeenCalled();

        mockNetworkId = 'mainnet';
        mockCustomOverride = false;
        mockRewardsEnabled = true;
        rerender(<RewardsRoot />);
        expect(hydrate).toHaveBeenCalledTimes(1);
        expect(mockRefresh).not.toHaveBeenCalled();
        expect(screen.getByTestId('rewards-loading-skeleton')).toBeInTheDocument();
        expect(screen.queryByTestId('rewards-share-drawer')).not.toBeInTheDocument();
        expect(screen.queryByTestId('rewards-rules-drawer')).not.toBeInTheDocument();
        expect(screen.queryByTestId('rewards-recap-drawer')).not.toBeInTheDocument();

        act(() => {
          useRewardsStore.setState({ isHydrated: true });
        });
        expect(mockRefresh).toHaveBeenCalledTimes(1);
        expect(screen.queryByTestId('rewards-share-drawer')).not.toBeInTheDocument();
        expect(screen.queryByTestId('rewards-rules-drawer')).not.toBeInTheDocument();
      } finally {
        getContextSpy.mockRestore();
      }
    }
  );

  it.each(['Testnet', 'custom override', 'disabled Rewards'])(
    'clears rewards drawers, timers, and the queued claim when eligibility is lost via %s',
    async scenario => {
      const realSetTimeout = globalThis.setTimeout;
      jest.useFakeTimers({ now: SEASON_1_FIXTURE_NOW_MS });
      const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
      const clearTimeoutSpy = jest.spyOn(globalThis, 'clearTimeout');
      seedStore({
        state: makeState({
          totalPoints: 2425,
          tierId: 'bronze',
          feeTierId: 'bronze',
          carryoverTierId: null
        }),
        quests: claimableQuests()
      });
      let resolveA!: (ok: boolean) => void;
      let resolveB!: (ok: boolean) => void;
      mockClaimQuest.mockImplementation((key: string) => {
        if (key === 'season-1:pioneer-first-swap') {
          return new Promise<boolean>(resolve => {
            resolveA = resolve;
          });
        }
        if (key === 'season-1:2026-W42:wk-send-1') {
          return new Promise<boolean>(resolve => {
            resolveB = resolve;
          });
        }
        return Promise.resolve(true);
      });

      try {
        const { rerender } = render(<RewardsRoot />);
        fireEvent.click(screen.getByTestId('rewards-receipt-row-rcpt-0'));
        fireEvent.click(screen.getByTestId('rewards-claim-quest-pioneer-first-swap'));
        fireEvent.click(screen.getByTestId('rewards-claim-quest-wk-send-1'));
        fireEvent.click(screen.getByTestId('rewards-claim-quest-eco-arcade'));
        expect(mockClaimQuest.mock.calls.map(([key]) => key)).toEqual(['season-1:pioneer-first-swap']);
        expect(screen.getByTestId('rewards-receipt-drawer')).toBeInTheDocument();

        await act(async () => {
          useRewardsStore.setState(prev => ({
            ...prev,
            state: prev.state ? { ...prev.state, totalPoints: 2525, tierId: 'silver', feeTierId: 'silver' } : null,
            quests: prev.quests.map(quest => (quest.id === 'pioneer-first-swap' ? { ...quest, claimed: true } : quest))
          }));
          resolveA(true);
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(screen.getByTestId('rewards-tier-up-banner')).toBeInTheDocument();
        expect(mockClaimQuest.mock.calls.map(([key]) => key)).toEqual([
          'season-1:pioneer-first-swap',
          'season-1:2026-W42:wk-send-1'
        ]);
        expect(hapticSuccess).not.toHaveBeenCalled();
        const hapticTimer = setTimeoutSpy.mock.calls
          .map((call, index) => ({ delay: Number(call[1] ?? 0), id: setTimeoutSpy.mock.results[index]?.value }))
          .find(entry => entry.delay === 120);
        expect(hapticTimer?.id).toBeDefined();

        if (scenario === 'Testnet') mockNetworkId = 'testnet';
        if (scenario === 'custom override') mockCustomOverride = true;
        if (scenario === 'disabled Rewards') mockRewardsEnabled = false;
        await act(async () => {
          rerender(<RewardsRoot />);
        });
        for (
          let frame = 0;
          frame < 40 &&
          (screen.queryByTestId('rewards-tier-up-banner') || screen.queryByTestId('rewards-celebration-portal'));
          frame += 1
        ) {
          await act(async () => {
            jest.advanceTimersByTime(30);
            await new Promise(resolve => realSetTimeout(resolve, 20));
          });
        }

        expect(clearTimeoutSpy).toHaveBeenCalledWith(hapticTimer?.id);
        expect(screen.queryByTestId('rewards-receipt-drawer')).not.toBeInTheDocument();
        expect(screen.queryByTestId('rewards-tier-up-banner')).not.toBeInTheDocument();
        expect(screen.queryByTestId('rewards-claim-feedback')).not.toBeInTheDocument();
        expect(screen.queryByTestId('rewards-celebration-portal')).not.toBeInTheDocument();

        await act(async () => {
          jest.advanceTimersByTime(200);
          await Promise.resolve();
        });
        expect(hapticSuccess).not.toHaveBeenCalled();
        expect(mockClaimQuest.mock.calls.map(([key]) => key)).toEqual([
          'season-1:pioneer-first-swap',
          'season-1:2026-W42:wk-send-1'
        ]);

        mockNetworkId = 'mainnet';
        mockCustomOverride = false;
        mockRewardsEnabled = true;
        await act(async () => {
          rerender(<RewardsRoot />);
        });
        fireEvent.click(screen.getByTestId('rewards-claim-quest-eco-arcade'));
        expect(mockClaimQuest.mock.calls.map(([key]) => key)).toEqual([
          'season-1:pioneer-first-swap',
          'season-1:2026-W42:wk-send-1',
          'season-1:eco-arcade'
        ]);
        expect(screen.queryByText('rewardsQuestClaimFailed')).not.toBeInTheDocument();
        expect(screen.queryByTestId('rewards-receipt-drawer')).not.toBeInTheDocument();

        await act(async () => {
          resolveB(true);
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(mockClaimQuest.mock.calls.filter(([key]) => key === 'season-1:eco-arcade')).toHaveLength(1);
        expect(screen.queryByText('rewardsQuestClaimFailed')).not.toBeInTheDocument();
      } finally {
        setTimeoutSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
        jest.useRealTimers();
      }
    }
  );
});
