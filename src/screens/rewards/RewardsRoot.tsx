import React, { useCallback, useEffect, useMemo, useState } from 'react';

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
import { hapticError, hapticSuccess } from 'lib/mobile/haptics';
import { isDesktop } from 'lib/platform';
import { rewardsEngine } from 'lib/rewards/engine';
import { selectEffectiveFeeTierId, useRewardsStore } from 'lib/rewards/store';
import type { IRewardsReceipt, RewardsTab } from 'lib/rewards/types';
import { HistoryAction, navigate } from 'lib/woozie';

import { PointsReceiptDrawer } from './PointsReceiptDrawer';
import { RewardsOverviewTab } from './RewardsOverviewTab';
import { RewardsQuestsTab } from './RewardsQuestsTab';
import { RewardsRulesDrawer } from './RewardsRulesDrawer';
import { RewardsTiersTab } from './RewardsTiersTab';
import { SeasonRecapDrawer } from './SeasonRecapDrawer';
import { SeasonShareDrawer } from './SeasonShareCard';
import { useRewardsFeeVisibility } from './tier-styles';
import { useRewardsPrivacyHidden } from './useRewardsPrivacyHidden';

const VALID_TABS = new Set<RewardsTab>(['overview', 'quests', 'tiers', 'badges']);

function normalizeTab(tab?: string): RewardsTab {
  return tab && VALID_TABS.has(tab as RewardsTab) ? (tab as RewardsTab) : 'overview';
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
  const isMainnet = network.id === MIDEN_NETWORK_NAME.MAINNET;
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
  const setPrefs = useRewardsStore(s => s.setPrefs);
  const setNotificationsEnabled = useRewardsStore(s => s.setNotificationsEnabled);

  const [tab, setTab] = useState<RewardsTab>(() => normalizeTab(initialTab));
  const [claimingKey, setClaimingKey] = useState<string | null>(null);
  const [claimFeedback, setClaimFeedback] = useState<{ tone: 'positive' | 'negative'; text: string } | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [selectedReceipt, setSelectedReceipt] = useState<IRewardsReceipt | null>(null);
  const [dismissedRecapId, setDismissedRecapId] = useState<string | null>(null);

  useEffect(() => {
    setTab(normalizeTab(initialTab));
  }, [initialTab]);

  useEffect(() => {
    if (!isHydrated) {
      void useRewardsStore.getState().hydrate();
      return;
    }
    void rewardsEngine.refresh();
  }, [isHydrated]);

  const unseenArchive = useMemo(() => {
    const latest = archives[0];
    if (!latest) return null;
    if (prefs.lastSeenRecapSeasonId === latest.seasonId) return null;
    if (dismissedRecapId === latest.seasonId) return null;
    return latest;
  }, [archives, prefs.lastSeenRecapSeasonId, dismissedRecapId]);

  const handleTabChange = useCallback((nextTab: RewardsTab) => {
    setTab(nextTab);
    navigate(nextTab === 'overview' ? '/rewards' : `/rewards/${nextTab}`, HistoryAction.Replace);
  }, []);

  const handleClaimQuest = useCallback(
    async (claimKey: string) => {
      setClaimingKey(claimKey);
      setClaimFeedback(null);
      try {
        const ok = await rewardsEngine.claimQuest(claimKey);
        if (ok) {
          void hapticSuccess();
          setClaimFeedback({ tone: 'positive', text: t('rewardsQuestClaimSuccess') });
        } else {
          void hapticError();
          setClaimFeedback({ tone: 'negative', text: t('rewardsQuestClaimFailed') });
        }
      } catch {
        void hapticError();
        setClaimFeedback({ tone: 'negative', text: t('rewardsQuestClaimFailed') });
      } finally {
        setClaimingKey(prev => (prev === claimKey ? null : prev));
      }
    },
    [t]
  );

  const handleDismissRecap = useCallback(() => {
    if (!unseenArchive) return;
    setDismissedRecapId(unseenArchive.seasonId);
    void setPrefs({ lastSeenRecapSeasonId: unseenArchive.seasonId });
  }, [unseenArchive, setPrefs]);

  const claimableCount = quests.filter(q => q.completed && !q.claimed).length;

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

      {claimFeedback && (
        <Notice variant="inline" tone={claimFeedback.tone} role="status" data-testid="rewards-claim-feedback">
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
            className="flex justify-between gap-1 sm:grid sm:grid-flow-col sm:auto-cols-fr sm:gap-2 [&_[role=radio]]:shrink-0 [&_[role=radio]]:px-2.5 sm:[&_[role=radio]]:px-4"
            aria-label={t('rewardsTabsAria')}
            data-testid="rewards-tabs"
          />
        </div>
        {isCommand && actionButtons}
      </div>

      {!isHydrated ? (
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
              state={state}
              effectiveFeeTierId={effectiveFeeTierId}
              receipts={receipts}
              quests={quests}
              pending={pending}
              privacyHidden={privacyHidden}
              isMainnet={isMainnet}
              claimingKey={claimingKey}
              feeVisibility={feeVisibility}
              onClaimQuest={claimKey => void handleClaimQuest(claimKey)}
              onOpenQuestsTab={() => handleTabChange('quests')}
              onSelectReceipt={setSelectedReceipt}
            />
          )}
          {tab === 'quests' && (
            <RewardsQuestsTab
              quests={quests}
              weekEndsInMs={state?.streak.weekEndsInMs ?? 0}
              claimingKey={claimingKey}
              onClaimQuest={claimKey => void handleClaimQuest(claimKey)}
            />
          )}
          {tab === 'tiers' && (
            <RewardsTiersTab
              currentTierId={state?.tierId ?? 'starter'}
              effectiveFeeTierId={effectiveFeeTierId}
              carryoverTierId={state?.carryoverTierId ?? null}
              totalPoints={state?.totalPoints ?? 0}
              privacyHidden={privacyHidden}
              isMainnet={isMainnet}
              feeVisibility={feeVisibility}
            />
          )}
          {tab === 'badges' && <BadgesGridContent showMainnetNotice={false} />}
        </>
      )}

      <RewardsRulesDrawer
        open={rulesOpen}
        onOpenChange={setRulesOpen}
        notificationsEnabled={prefs.notificationsEnabled}
        onToggleNotifications={enabled => void setNotificationsEnabled(enabled)}
        feeVisibility={feeVisibility}
      />

      <SeasonShareDrawer open={shareOpen} onOpenChange={setShareOpen} state={state} privacyHidden={privacyHidden} />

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
