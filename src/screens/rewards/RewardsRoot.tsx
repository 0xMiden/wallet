import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Icon, IconName } from 'app/icons/v2';
import { BadgesGridContent } from 'app/pages/MyBadges';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { Card } from 'components/ui/Card';
import { IconButton } from 'components/ui/IconButton';
import { InfoHintTrigger } from 'components/ui/InfoHint';
import { Notice } from 'components/ui/Notice';
import { SegmentedControl, type SegmentedControlItem } from 'components/ui/SegmentedControl';
import { Skeleton } from 'components/ui/Skeleton';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { useNetwork } from 'lib/miden/front';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/constants';
import { getActiveOverride, hasCustomEndpointOverride } from 'lib/miden-chain/effective-endpoints';
import { hapticError, hapticMedium, hapticSuccess } from 'lib/mobile/haptics';
import { isDesktop } from 'lib/platform';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectRewardsConfig } from 'lib/remote-config/values';
import {
  isDispatchedQuestClaimReserved,
  readRewardsAccountIdentity,
  rewardsEngine,
  subscribeDispatchedQuestClaims
} from 'lib/rewards/engine';
import { questClaimKey } from 'lib/rewards/quests';
import { selectEffectiveFeeTierId, useRewardsStore } from 'lib/rewards/store';
import { formatRewardsTierLabel, REWARDS_TIER_BY_ID } from 'lib/rewards/tiers';
import type {
  IRewardsReceipt,
  PendingRewardsActivity,
  RewardsQuestProgress,
  RewardsTab,
  SeasonArchive
} from 'lib/rewards/types';
import { HistoryAction, navigate } from 'lib/woozie';

import { PointsReceiptDrawer } from './PointsReceiptDrawer';
import {
  ClaimFeedbackHud,
  computeSafeBurstOrigin,
  QuestCelebrationPortal,
  TierUpBanner,
  type QuestCelebrationBurst,
  type TierUpCelebration
} from './QuestCelebration';
import { RewardsOverviewTab } from './RewardsOverviewTab';
import { RewardsQuestsTab } from './RewardsQuestsTab';
import { RewardsRulesDrawer } from './RewardsRulesDrawer';
import { RewardsTiersTab } from './RewardsTiersTab';
import { SeasonRecapDrawer } from './SeasonRecapDrawer';
import { SeasonShareDrawer } from './SeasonShareCard';
import { formatRewardsPoints, useRewardsFeeVisibility } from './tier-styles';
import { useRewardsPrivacyHidden } from './useRewardsPrivacyHidden';
import { useRewardsSeason } from './useRewardsSeason';

const VALID_TABS = new Set<RewardsTab>(['overview', 'quests', 'tiers', 'badges']);
const MAX_CONCURRENT_BURSTS = 3;
const BURST_DURATION_MS = 1350;
const OVERVIEW_HOLD_MS = 1150;
const QUESTS_SHEEN_MS = 750;
const HERO_SHEEN_MS = 750;
const DELTA_PILL_MS = 2400;
const FEEDBACK_HUD_MS = 2600;
const TIER_UP_AUTO_DISMISS_MS = 4800;
const EMPTY_RECEIPTS: readonly IRewardsReceipt[] = [];
const EMPTY_QUESTS: readonly RewardsQuestProgress[] = [];
const EMPTY_PENDING: readonly PendingRewardsActivity[] = [];
const EMPTY_ARCHIVES: readonly SeasonArchive[] = [];

function normalizeTab(tab?: string): RewardsTab {
  return tab && VALID_TABS.has(tab as RewardsTab) ? (tab as RewardsTab) : 'overview';
}

interface QueuedQuestClaim {
  token: number;
  claimKey: string;
  origin: { x: number; y: number };
  eligibilityGeneration: number;
  tabSession: number;
  dispatched: boolean;
}

export interface RewardsRootProps {
  initialTab?: string;
}

export const RewardsRoot: React.FC<RewardsRootProps> = ({ initialTab }) => {
  const { t } = useTranslation();
  const back = useBackWithFallback('/me');
  const flowPresentation = useFlowPresentation();
  const isCommand = flowPresentation === 'command';
  const network = useNetwork();
  const bridgeSnapshot = useBridgeConfigSnapshot({ load: false });
  const rewardsConfig = selectRewardsConfig(bridgeSnapshot);
  const isMainnet =
    network.id === MIDEN_NETWORK_NAME.MAINNET &&
    !hasCustomEndpointOverride(getActiveOverride()) &&
    rewardsConfig?.enabled !== false;
  const privacyHidden = useRewardsPrivacyHidden();
  const feeVisibility = useRewardsFeeVisibility();

  const isHydrated = useRewardsStore(s => s.isHydrated);
  const state = useRewardsStore(s => s.state);
  const receipts = useRewardsStore(s => s.receipts);
  const quests = useRewardsStore(s => s.quests);
  const pending = useRewardsStore(s => s.pending);
  const archives = useRewardsStore(s => s.archives);
  const prefs = useRewardsStore(s => s.prefs);
  const effectiveFeeTierId = useRewardsStore(selectEffectiveFeeTierId);
  const rewardsDataVisible = isMainnet && isHydrated;
  const visibleState = rewardsDataVisible ? state : null;
  const {
    projection: { currentState },
    readCurrent
  } = useRewardsSeason(visibleState, rewardsDataVisible);
  const seasonDataVisible = rewardsDataVisible && visibleState === currentState;
  const projectedReceipts = seasonDataVisible ? receipts : EMPTY_RECEIPTS;
  const projectedQuests = seasonDataVisible ? quests : EMPTY_QUESTS;
  const projectedPending = rewardsDataVisible ? pending : EMPTY_PENDING;
  const projectedArchives = rewardsDataVisible ? archives : EMPTY_ARCHIVES;
  const projectedFeeTierId = seasonDataVisible ? effectiveFeeTierId : 'starter';
  const setPrefs = useRewardsStore(s => s.setPrefs);
  const setNotificationsEnabled = useRewardsStore(s => s.setNotificationsEnabled);

  const reduceMotion = useReducedMotion();

  const [tab, setTab] = useState<RewardsTab>(() => normalizeTab(initialTab));
  const [claimingKeys, setClaimingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [, setDispatchedClaimVersion] = useState(0);
  const [claimFeedback, setClaimFeedback] = useState<{ tone: 'positive' | 'negative'; text: string } | null>(null);
  const [bursts, setBursts] = useState<QuestCelebrationBurst[]>([]);
  const [recentlyClaimedKeys, setRecentlyClaimedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [heroCelebrating, setHeroCelebrating] = useState(false);
  const [sessionDeltaPoints, setSessionDeltaPoints] = useState(0);
  const [activeTierUp, setActiveTierUp] = useState<TierUpCelebration | null>(null);
  const [tierUpHovered, setTierUpHovered] = useState(false);
  const [lastClaimAnnouncement, setLastClaimAnnouncement] = useState<{
    pointsAwarded: number;
    tierLabel: string;
    upgradedTier: boolean;
  } | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [selectedReceipt, setSelectedReceipt] = useState<IRewardsReceipt | null>(null);
  const [dismissedRecapId, setDismissedRecapId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const claimQueueRef = useRef<Promise<void> | null>(null);
  const tabRef = useRef(tab);
  const tabSessionRef = useRef(0);
  const eligibilityGenerationRef = useRef(0);
  const rewardsEligibleRef = useRef(isMainnet);
  const localClaimTokenRef = useRef(0);
  const localClaimOwnersRef = useRef<Map<string, number>>(new Map());
  const queuedClaimsRef = useRef<Map<number, QueuedQuestClaim>>(new Map());
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const liveAnnouncement = lastClaimAnnouncement
    ? privacyHidden
      ? lastClaimAnnouncement.upgradedTier
        ? t('rewardsTierUpAnnouncementMasked', { tier: lastClaimAnnouncement.tierLabel })
        : t('rewardsQuestClaimSuccess')
      : lastClaimAnnouncement.upgradedTier
        ? t('rewardsTierUpAnnouncement', {
            pts: formatRewardsPoints(lastClaimAnnouncement.pointsAwarded),
            tier: lastClaimAnnouncement.tierLabel
          })
        : t('rewardsQuestClaimAnnouncement', { pts: formatRewardsPoints(lastClaimAnnouncement.pointsAwarded) })
    : '';

  const clearTimer = useCallback((key: string) => {
    const existing = timersRef.current.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      timersRef.current.delete(key);
    }
  }, []);

  const scheduleTimer = useCallback(
    (key: string, fn: () => void, ms: number) => {
      clearTimer(key);
      const generation = eligibilityGenerationRef.current;
      const id = setTimeout(() => {
        timersRef.current.delete(key);
        if (!mountedRef.current || eligibilityGenerationRef.current !== generation) return;
        fn();
      }, ms);
      timersRef.current.set(key, id);
    },
    [clearTimer]
  );

  const releaseLocalClaim = useCallback((claimKey: string, token: number) => {
    if (localClaimOwnersRef.current.get(claimKey) !== token) return;
    localClaimOwnersRef.current.delete(claimKey);
    queuedClaimsRef.current.delete(token);
    if (!mountedRef.current) return;
    setClaimingKeys(prev => {
      if (!prev.has(claimKey)) return prev;
      const next = new Set(prev);
      next.delete(claimKey);
      return next;
    });
  }, []);

  const abandonUndispatchedClaims = useCallback(() => {
    const pending = [...queuedClaimsRef.current.entries()];
    const released: string[] = [];
    for (const [token, entry] of pending) {
      if (entry.dispatched) continue;
      if (localClaimOwnersRef.current.get(entry.claimKey) !== token) continue;
      localClaimOwnersRef.current.delete(entry.claimKey);
      queuedClaimsRef.current.delete(token);
      released.push(entry.claimKey);
    }
    if (released.length === 0 || !mountedRef.current) return;
    setClaimingKeys(prev => {
      let changed = false;
      const next = new Set(prev);
      for (const claimKey of released) {
        if (next.delete(claimKey)) changed = true;
      }
      return changed ? next : prev;
    });
  }, []);

  const claimCanCommit = useCallback((entry: QueuedQuestClaim) => {
    return (
      mountedRef.current &&
      rewardsEligibleRef.current &&
      eligibilityGenerationRef.current === entry.eligibilityGeneration &&
      localClaimOwnersRef.current.get(entry.claimKey) === entry.token
    );
  }, []);

  const clearBurstTimers = useCallback(() => {
    for (const key of [...timersRef.current.keys()]) {
      if (key.startsWith('burst:')) clearTimer(key);
    }
  }, [clearTimer]);

  const syncRewardsTab = useCallback(
    (nextTab: RewardsTab) => {
      if (tabRef.current === nextTab) return;
      tabRef.current = nextTab;
      tabSessionRef.current += 1;
      // Clear viewport-anchored bursts so particles never orphan across unrelated tab layouts.
      clearBurstTimers();
      setBursts([]);
      setTab(nextTab);
    },
    [clearBurstTimers]
  );

  useEffect(() => {
    mountedRef.current = true;
    const timers = timersRef.current;
    return () => {
      mountedRef.current = false;
      claimQueueRef.current = null;
      abandonUndispatchedClaims();
      for (const id of timers.values()) clearTimeout(id);
      timers.clear();
    };
  }, [abandonUndispatchedClaims]);

  useEffect(() => {
    if (rewardsEligibleRef.current === isMainnet) return;
    const lostEligibility = rewardsEligibleRef.current && !isMainnet;
    rewardsEligibleRef.current = isMainnet;
    eligibilityGenerationRef.current += 1;
    claimQueueRef.current = null;
    abandonUndispatchedClaims();
    if (!lostEligibility) return;
    for (const id of timersRef.current.values()) clearTimeout(id);
    timersRef.current.clear();
    setClaimFeedback(null);
    setBursts([]);
    setRecentlyClaimedKeys(new Set());
    setHeroCelebrating(false);
    setSessionDeltaPoints(0);
    setActiveTierUp(null);
    setTierUpHovered(false);
    setLastClaimAnnouncement(null);
    setRulesOpen(false);
    setShareOpen(false);
    setSelectedReceipt(null);
  }, [isMainnet, abandonUndispatchedClaims]);

  useEffect(() => {
    syncRewardsTab(normalizeTab(initialTab));
  }, [initialTab, syncRewardsTab]);

  useEffect(
    () =>
      subscribeDispatchedQuestClaims(() => {
        setDispatchedClaimVersion(version => version + 1);
      }),
    []
  );

  useEffect(() => {
    if (!isMainnet) return;
    if (!isHydrated) {
      void useRewardsStore.getState().hydrate();
      return;
    }
    void rewardsEngine.refresh();
  }, [isHydrated, isMainnet]);

  useEffect(() => {
    if (!activeTierUp || tierUpHovered) {
      clearTimer('tier-up-dismiss');
      return;
    }
    scheduleTimer('tier-up-dismiss', () => setActiveTierUp(null), TIER_UP_AUTO_DISMISS_MS);
  }, [activeTierUp, tierUpHovered, scheduleTimer, clearTimer]);

  const activeSeasonId = visibleState?.seasonId;
  const recapNowMs = visibleState && Math.max(visibleState.updatedAt, visibleState.highWaterNowMs);
  const unseenArchive = useMemo(() => {
    if (activeTierUp) return null;
    const latest = projectedArchives.reduce<SeasonArchive | undefined>((newest, archive) => {
      if (archive.seasonId === activeSeasonId || (recapNowMs !== null && archive.endsAt > recapNowMs)) {
        return newest;
      }
      return !newest ||
        archive.endsAt > newest.endsAt ||
        (archive.endsAt === newest.endsAt && archive.archivedAt > newest.archivedAt)
        ? archive
        : newest;
    }, undefined);
    if (!latest) return null;
    if (prefs.lastSeenRecapSeasonId === latest.seasonId) return null;
    if (dismissedRecapId === latest.seasonId) return null;
    return latest;
  }, [activeTierUp, activeSeasonId, recapNowMs, projectedArchives, prefs.lastSeenRecapSeasonId, dismissedRecapId]);

  const handleTabChange = useCallback(
    (nextTab: RewardsTab) => {
      syncRewardsTab(nextTab);
      navigate(nextTab === 'overview' ? '/rewards' : `/rewards/${nextTab}`, HistoryAction.Replace);
    },
    [syncRewardsTab]
  );

  const runClaimQuest = useCallback(
    async (entry: QueuedQuestClaim) => {
      const { claimKey, origin, token } = entry;
      const stillCurrent = () => claimCanCommit(entry) && readCurrent().currentState === visibleState;
      try {
        if (!stillCurrent()) return;
        entry.dispatched = true;
        setClaimFeedback(null);

        const before = useRewardsStore.getState();
        const prevTierId = before.state?.tierId ?? 'starter';
        const prevEffectiveFeeTierId = selectEffectiveFeeTierId(before);
        const prevShieldsHeld = before.state?.streak.shieldsHeld ?? 0;
        const prevTotalPoints = before.state?.totalPoints ?? 0;
        const matchedQuest =
          before.quests.find(q => questClaimKey(q) === claimKey) ?? quests.find(q => questClaimKey(q) === claimKey);

        const ok = await rewardsEngine.claimQuest(claimKey);
        if (!stillCurrent()) return;

        if (!ok) {
          void hapticError();
          setClaimFeedback({ tone: 'negative', text: t('rewardsQuestClaimFailed') });
          return;
        }

        const after = useRewardsStore.getState();
        const nextTierId = after.state?.tierId ?? prevTierId;
        const nextEffectiveFeeTierId = selectEffectiveFeeTierId(after);
        const nextShieldsHeld = after.state?.streak.shieldsHeld ?? prevShieldsHeld;
        const nextTotalPoints = after.state?.totalPoints ?? prevTotalPoints;

        const pointsAwarded = matchedQuest?.points ?? Math.max(0, nextTotalPoints - prevTotalPoints);
        const upgradedTier = isMainnet && REWARDS_TIER_BY_ID[nextTierId].order > REWARDS_TIER_BY_ID[prevTierId].order;
        const shieldsGained = Math.max(0, nextShieldsHeld - prevShieldsHeld);
        const effectiveFeeTierUpgraded =
          REWARDS_TIER_BY_ID[nextEffectiveFeeTierId].order > REWARDS_TIER_BY_ID[prevEffectiveFeeTierId].order;

        if (upgradedTier && !reduceMotion) {
          void hapticMedium();
          scheduleTimer('tier-haptic', () => void hapticSuccess(), 120);
        } else {
          void hapticSuccess();
        }

        setRecentlyClaimedKeys(prev => {
          const next = new Set(prev);
          next.add(claimKey);
          return next;
        });
        scheduleTimer(
          'hold-clear',
          () => setRecentlyClaimedKeys(new Set()),
          tabRef.current === 'overview' ? OVERVIEW_HOLD_MS : QUESTS_SHEEN_MS
        );

        if (pointsAwarded > 0) {
          setSessionDeltaPoints(prev => prev + pointsAwarded);
          scheduleTimer('delta-clear', () => setSessionDeltaPoints(0), DELTA_PILL_MS);
        }

        setHeroCelebrating(true);
        scheduleTimer('hero-sheen', () => setHeroCelebrating(false), HERO_SHEEN_MS);

        if (!reduceMotion && tabSessionRef.current === entry.tabSession) {
          const burstId = ++seqRef.current;
          const burst: QuestCelebrationBurst = {
            id: burstId,
            claimKey,
            questId: matchedQuest?.id ?? claimKey,
            points: pointsAwarded,
            origin,
            tierId: nextTierId,
            upgradedTier
          };
          setBursts(prev => {
            const next = [...prev, burst];
            while (next.length > MAX_CONCURRENT_BURSTS) {
              const evicted = next.shift();
              if (evicted) clearTimer(`burst:${evicted.id}`);
            }
            return next;
          });
          scheduleTimer(
            `burst:${burstId}`,
            () => setBursts(prev => prev.filter(item => item.id !== burstId)),
            BURST_DURATION_MS
          );
        }

        if (upgradedTier) {
          const tierUpId = ++seqRef.current;
          setActiveTierUp(prev => ({
            id: tierUpId,
            prevTierId: prev?.prevTierId ?? prevTierId,
            nextTierId,
            pointsAwarded: (prev?.pointsAwarded ?? 0) + pointsAwarded,
            shieldsGained: (prev?.shieldsGained ?? 0) + shieldsGained,
            effectiveFeeTierUpgraded: Boolean(prev?.effectiveFeeTierUpgraded || effectiveFeeTierUpgraded)
          }));
          setClaimFeedback(null);
          clearTimer('feedback-clear');
        } else {
          setClaimFeedback({ tone: 'positive', text: t('rewardsQuestClaimSuccess') });
          scheduleTimer('feedback-clear', () => setClaimFeedback(null), FEEDBACK_HUD_MS);
        }

        const tierLabel = formatRewardsTierLabel(nextTierId, t);
        setLastClaimAnnouncement({ pointsAwarded, tierLabel, upgradedTier });
      } catch {
        if (!stillCurrent()) return;
        void hapticError();
        setClaimFeedback({ tone: 'negative', text: t('rewardsQuestClaimFailed') });
      } finally {
        releaseLocalClaim(claimKey, token);
      }
    },
    [
      claimCanCommit,
      clearTimer,
      isMainnet,
      quests,
      readCurrent,
      reduceMotion,
      releaseLocalClaim,
      scheduleTimer,
      t,
      visibleState
    ]
  );

  const handleClaimQuest = useCallback(
    (claimKey: string, triggerEl?: HTMLElement | null) => {
      const accountIdentity = readRewardsAccountIdentity();
      if (isDispatchedQuestClaimReserved(accountIdentity, claimKey)) return;
      if (localClaimOwnersRef.current.has(claimKey)) return;
      if (!rewardsEligibleRef.current) return;

      const token = ++localClaimTokenRef.current;
      const entry: QueuedQuestClaim = {
        token,
        claimKey,
        origin: computeSafeBurstOrigin(triggerEl ?? null),
        eligibilityGeneration: eligibilityGenerationRef.current,
        tabSession: tabSessionRef.current,
        dispatched: false
      };
      localClaimOwnersRef.current.set(claimKey, token);
      queuedClaimsRef.current.set(token, entry);
      setClaimingKeys(prev => {
        if (prev.has(claimKey)) return prev;
        const next = new Set(prev);
        next.add(claimKey);
        return next;
      });

      const previousTail = claimQueueRef.current;
      const settled = (async () => {
        if (previousTail) {
          try {
            await previousTail;
          } catch {
            // A rejected earlier claim must not keep this generation's tail stuck.
          }
        }
        const current = queuedClaimsRef.current.get(token);
        if (!current || localClaimOwnersRef.current.get(claimKey) !== token) return;
        if (!claimCanCommit(current)) {
          releaseLocalClaim(claimKey, token);
          return;
        }
        await runClaimQuest(current);
      })().then(
        () => undefined,
        () => undefined
      );
      claimQueueRef.current = settled;
      void settled.then(() => {
        if (claimQueueRef.current === settled) claimQueueRef.current = null;
      });
    },
    [claimCanCommit, releaseLocalClaim, runClaimQuest]
  );

  const handleDismissRecap = useCallback(() => {
    if (!unseenArchive) return;
    setDismissedRecapId(unseenArchive.seasonId);
    void setPrefs({ lastSeenRecapSeasonId: unseenArchive.seasonId });
  }, [unseenArchive, setPrefs]);

  const accountIdentity = readRewardsAccountIdentity();
  const visibleClaimingKeys = new Set(claimingKeys);
  for (const quest of projectedQuests) {
    const claimKey = questClaimKey(quest);
    if (isDispatchedQuestClaimReserved(accountIdentity, claimKey)) {
      visibleClaimingKeys.add(claimKey);
    }
  }

  const claimableCount = projectedQuests.filter(q => q.completed && !q.claimed).length;

  const tabItems = useMemo<SegmentedControlItem<RewardsTab>[]>(
    () => [
      { id: 'overview', label: t('rewardsTabOverview'), 'data-testid': 'rewards-tab-overview' },
      {
        id: 'quests',
        label: t('rewardsTabQuests'),
        badge: claimableCount > 0 ? String(claimableCount) : undefined,
        'data-testid': 'rewards-tab-quests'
      },
      { id: 'tiers', label: t('rewardsTabTiers'), 'data-testid': 'rewards-tab-tiers' },
      { id: 'badges', label: t('rewardsTabBadges'), 'data-testid': 'rewards-tab-badges' }
    ],
    [t, claimableCount]
  );

  const actionButtons = (
    <div className="flex shrink-0 items-center gap-2">
      <InfoHintTrigger
        label={t('rewardsRulesTitle')}
        onClick={() => setRulesOpen(true)}
        data-testid="rewards-rules-trigger"
      />
      <IconButton
        icon={IconName.Share}
        label={t('rewardsShareTitle')}
        onClick={() => setShareOpen(true)}
        data-testid="rewards-share-trigger"
      />
    </div>
  );

  return (
    <SubPageLayout
      title={t('rewardsTitle')}
      commandTitle={t('rewardsTitle')}
      onBack={back}
      headerActions={!isCommand ? actionButtons : undefined}
      bodyClassName={isDesktop() && !isCommand ? 'mx-auto w-full max-w-[600px]' : undefined}
      focusTitleOnMount
      data-testid="rewards-page"
    >
      {!isMainnet && (
        <Notice
          variant="inline"
          icon={<Icon name={IconName.Lock} className="[&_path]:fill-current" />}
          data-testid="rewards-mainnet-notice"
        >
          <span className="text-caption-heading">{t('rewardsMainnetNotice')}</span>
        </Notice>
      )}

      <div
        className="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="rewards-celebration-live"
      >
        {liveAnnouncement}
      </div>

      {claimFeedback?.tone === 'negative' && (
        <Notice
          variant="inline"
          tone="negative"
          role="alert"
          errorId="rewardsQuestClaimFailed"
          data-testid="rewards-claim-feedback"
        >
          {claimFeedback.text}
        </Notice>
      )}

      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <SegmentedControl
            items={tabItems}
            value={tab}
            onChange={handleTabChange}
            layout="fill"
            className="flex justify-between gap-1 sm:grid sm:grid-flow-col sm:auto-cols-fr sm:gap-2 [&_[role=radio]]:shrink-0 [&_[role=radio]]:px-2 sm:[&_[role=radio]]:px-4 [&_[data-slot=badge]]:ml-0.5 sm:[&_[data-slot=badge]]:ml-1.5"
            aria-label={t('rewardsTabsAria')}
            data-testid="rewards-tabs"
          />
        </div>
        {isCommand && actionButtons}
      </div>

      <TierUpBanner
        tierUp={seasonDataVisible ? activeTierUp : null}
        isMainnet={isMainnet}
        feeVisibility={feeVisibility}
        onShare={() => setShareOpen(true)}
        onDismiss={() => {
          setTierUpHovered(false);
          setActiveTierUp(null);
        }}
        onHoverChange={setTierUpHovered}
      />

      {isMainnet && !isHydrated ? (
        <div className="flex flex-col gap-3" data-testid="rewards-loading-skeleton">
          <Card surface="outline" padding="tile" className="flex flex-col gap-3">
            <Skeleton className="h-6 w-32 rounded-full" />
            <Skeleton className="h-10 w-40 rounded-lg" />
            <Skeleton className="h-2 w-full rounded-full" />
          </Card>
          <Card surface="outline" padding="tile" className="flex flex-col gap-2">
            <Skeleton className="h-5 w-48 rounded-lg" />
            <Skeleton className="h-4 w-full rounded-lg" />
          </Card>
        </div>
      ) : (
        <>
          {tab === 'overview' && (
            <RewardsOverviewTab
              state={visibleState}
              effectiveFeeTierId={projectedFeeTierId}
              receipts={projectedReceipts}
              quests={projectedQuests}
              pending={projectedPending}
              privacyHidden={privacyHidden}
              isMainnet={isMainnet}
              claimingKeys={visibleClaimingKeys}
              recentlyClaimedKeys={recentlyClaimedKeys}
              heroCelebrating={heroCelebrating}
              sessionDeltaPoints={sessionDeltaPoints}
              activeTierUp={activeTierUp}
              feeVisibility={feeVisibility}
              onClaimQuest={(claimKey, el) => void handleClaimQuest(claimKey, el)}
              onOpenQuestsTab={() => handleTabChange('quests')}
              onSelectReceipt={setSelectedReceipt}
            />
          )}
          {tab === 'quests' && (
            <RewardsQuestsTab
              quests={projectedQuests}
              weekEndsInMs={currentState?.streak.weekEndsInMs ?? 0}
              claimingKeys={visibleClaimingKeys}
              recentlyClaimedKeys={recentlyClaimedKeys}
              onClaimQuest={(claimKey, el) => void handleClaimQuest(claimKey, el)}
            />
          )}
          {tab === 'tiers' && (
            <RewardsTiersTab
              currentTierId={currentState?.tierId ?? 'starter'}
              effectiveFeeTierId={projectedFeeTierId}
              carryoverTierId={currentState?.carryoverTierId ?? null}
              totalPoints={currentState?.totalPoints ?? 0}
              privacyHidden={privacyHidden}
              isMainnet={isMainnet}
              feeVisibility={feeVisibility}
            />
          )}
          {tab === 'badges' && <BadgesGridContent showMainnetNotice={false} />}
        </>
      )}

      <ClaimFeedbackHud
        visible={seasonDataVisible && claimFeedback?.tone === 'positive' && !activeTierUp}
        showLedgerCounter={tab === 'quests'}
        totalPoints={currentState?.totalPoints ?? null}
        sessionDeltaPoints={sessionDeltaPoints}
        privacyHidden={privacyHidden}
      />

      <QuestCelebrationPortal bursts={bursts} privacyHidden={privacyHidden} />

      <RewardsRulesDrawer
        open={rulesOpen}
        onOpenChange={setRulesOpen}
        notificationsEnabled={prefs.notificationsEnabled}
        onToggleNotifications={enabled => void setNotificationsEnabled(enabled)}
        feeVisibility={feeVisibility}
        eligible={isMainnet}
      />

      <SeasonShareDrawer
        open={shareOpen}
        onOpenChange={setShareOpen}
        state={visibleState}
        privacyHidden={privacyHidden}
      />

      <PointsReceiptDrawer
        receipt={selectedReceipt}
        onClose={() => setSelectedReceipt(null)}
        privacyHidden={privacyHidden}
      />

      <SeasonRecapDrawer
        archive={unseenArchive}
        open={Boolean(unseenArchive)}
        onDismiss={handleDismissRecap}
        privacyHidden={privacyHidden}
        isMainnet={isMainnet}
        feeVisibility={feeVisibility}
      />
    </SubPageLayout>
  );
};
