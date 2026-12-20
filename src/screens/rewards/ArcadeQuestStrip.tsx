import React from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { CardButton } from 'components/ui/Card';
import { Pill } from 'components/ui/Pill';
import { isRewardsUiEnabled } from 'lib/feature-flags';
import { useNetwork } from 'lib/miden/front';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/constants';
import { getActiveOverride, hasCustomEndpointOverride } from 'lib/miden-chain/effective-endpoints';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectRewardsConfig } from 'lib/remote-config/values';
import { useRewardsStore } from 'lib/rewards/store';
import { navigate } from 'lib/woozie';

/**
 * Contextual Arcade quest banner shown inside `ArcadeLanding` strictly when an un-claimed
 * Arcade quest exists. Returns `null` otherwise so `ArcadeLanding`'s resting hierarchy stays intact.
 */
export const ArcadeQuestStrip: React.FC = () => {
  const { t } = useTranslation();
  const network = useNetwork();
  const isHydrated = useRewardsStore(s => s.isHydrated);
  const quests = useRewardsStore(s => s.quests);
  const bridgeSnapshot = useBridgeConfigSnapshot({ load: false });
  const rewardsConfig = selectRewardsConfig(bridgeSnapshot);
  const rewardsEligible =
    isRewardsUiEnabled() &&
    network.id === MIDEN_NETWORK_NAME.MAINNET &&
    !hasCustomEndpointOverride(getActiveOverride()) &&
    rewardsConfig?.enabled !== false;

  if (!isHydrated || !rewardsEligible) return null;

  const arcadeQuest = quests.find(q => !q.claimed && (q.actionTarget === 'arcade' || q.id.includes('arcade')));
  if (!arcadeQuest) return null;

  return (
    <CardButton
      surface="outline"
      padding="row"
      onClick={() => navigate('/rewards/quests')}
      className="flex w-full items-center justify-between gap-3"
      data-testid="arcade-quest-strip"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent-tint text-accent-tint-ink">
          <Icon name={IconName.ProfileBadge} size="sm" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="truncate text-row-title text-ink">{t(arcadeQuest.titleKey, arcadeQuest.titleParams)}</p>
          <p className="truncate text-caption text-muted">
            {arcadeQuest.completed ? t('rewardsArcadeQuestReady') : t('rewardsArcadeQuestHint')}
          </p>
        </div>
      </div>
      <Pill size="sm" tone={arcadeQuest.completed ? 'positive' : 'selected'} className="shrink-0 tabular-nums">
        {arcadeQuest.completed ? t('rewardsClaim') : t('rewardsQuestRewardPts', { pts: arcadeQuest.points })}
      </Pill>
    </CardButton>
  );
};
