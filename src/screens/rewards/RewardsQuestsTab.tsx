import React, { useMemo } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/ui/Button';
import { Card } from 'components/ui/Card';
import { EmptyState } from 'components/ui/EmptyState';
import { Pill } from 'components/ui/Pill';
import { ProgressMeter } from 'components/ui/ProgressMeter';
import { SectionHeader } from 'components/ui/SectionHeader';
import { questClaimKey } from 'lib/rewards/quests';
import { formatCountdownParts } from 'lib/rewards/seasons';
import type { QuestCategory, RewardsQuestProgress } from 'lib/rewards/types';
import { navigate } from 'lib/woozie';

import { questActionCtaKey } from './tier-styles';

export interface RewardsQuestsTabProps {
  quests: readonly RewardsQuestProgress[];
  weekEndsInMs: number;
  claimingKey: string | null;
  onClaimQuest: (claimKey: string) => void;
}

const CATEGORY_ORDER: readonly QuestCategory[] = ['pioneer', 'weekly', 'seasonal', 'ecosystem'];

function categoryHeadingKey(category: QuestCategory): string {
  switch (category) {
    case 'pioneer':
      return 'rewardsQuestCategoryPioneer';
    case 'weekly':
      return 'rewardsQuestCategoryWeekly';
    case 'seasonal':
      return 'rewardsQuestCategorySeasonal';
    case 'ecosystem':
      return 'rewardsQuestCategoryEcosystem';
  }
}

export const RewardsQuestsTab: React.FC<RewardsQuestsTabProps> = ({
  quests,
  weekEndsInMs,
  claimingKey,
  onClaimQuest
}) => {
  const { t } = useTranslation();

  const grouped = useMemo(() => {
    const map = new Map<QuestCategory, RewardsQuestProgress[]>();
    for (const cat of CATEGORY_ORDER) map.set(cat, []);
    for (const quest of quests) {
      const bucket = map.get(quest.category) ?? [];
      bucket.push(quest);
      map.set(quest.category, bucket);
    }
    return CATEGORY_ORDER.map(cat => ({ category: cat, items: map.get(cat) ?? [] })).filter(g => g.items.length > 0);
  }, [quests]);

  const weekReset = formatCountdownParts(weekEndsInMs);
  const weekResetText =
    weekReset.days > 0
      ? t('rewardsCountdownDaysHours', { days: weekReset.days, hours: weekReset.hours })
      : t('rewardsCountdownHoursMins', { hours: weekReset.hours, minutes: weekReset.minutes });

  if (grouped.length === 0) {
    return (
      <Card surface="outline" padding="tile" data-testid="rewards-quests-empty">
        <EmptyState
          icon={IconName.Bolt}
          title={t('rewardsEmptyQuestsTitle')}
          description={t('rewardsEmptyQuestsDesc')}
        />
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-5" data-testid="rewards-quests-tab">
      {grouped.map(({ category, items }) => (
        <section key={category} data-testid={`rewards-quests-group-${category}`}>
          <SectionHeader
            size="md"
            className="px-1"
            action={
              category === 'weekly' && weekEndsInMs > 0 ? (
                <Pill size="sm" tone="neutral">
                  {t('rewardsWeekResetIn', { time: weekResetText })}
                </Pill>
              ) : undefined
            }
          >
            {t(categoryHeadingKey(category))}
          </SectionHeader>
          <div className="flex flex-col gap-2.5">
            {items.map(quest => {
              const cKey = questClaimKey(quest);
              const isClaiming = claimingKey === cKey;
              const safeTarget = Math.max(1, quest.target);
              const safeCurrent = Math.min(safeTarget, Math.max(0, quest.current));
              return (
                <Card
                  key={cKey}
                  surface="outline"
                  padding="tile"
                  className="flex flex-col gap-3"
                  data-testid={`rewards-quest-card-${quest.id}`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <h3 className="text-row-title text-ink">{t(quest.titleKey, quest.titleParams)}</h3>
                      <p className="mt-0.5 text-caption text-muted">
                        {t(quest.descriptionKey, quest.descriptionParams)}
                      </p>
                    </div>
                    <Pill size="sm" tone={quest.claimed ? 'positive' : 'selected'} className="shrink-0 tabular-nums">
                      {t('rewardsQuestRewardPts', { pts: quest.points })}
                    </Pill>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between text-caption text-muted tabular-nums">
                      <span>{t('rewardsQuestProgressLabel')}</span>
                      <span>{t('rewardsQuestProgressFraction', { current: safeCurrent, target: safeTarget })}</span>
                    </div>
                    <ProgressMeter
                      value={safeCurrent}
                      max={safeTarget}
                      aria-label={t(quest.titleKey, quest.titleParams)}
                    />
                  </div>

                  <div className="flex items-center justify-end gap-2">
                    {quest.claimed ? (
                      <Pill
                        size="md"
                        tone="positive"
                        icon={
                          <Icon
                            name={IconName.Checkmark}
                            size="xs"
                            fill="currentColor"
                            className="[&_path]:fill-current"
                          />
                        }
                        data-testid={`rewards-quest-claimed-${quest.id}`}
                      >
                        {t('rewardsQuestClaimed')}
                      </Pill>
                    ) : quest.completed ? (
                      <Button
                        size="sm"
                        isLoading={isClaiming}
                        onClick={() => onClaimQuest(cKey)}
                        data-testid={`rewards-claim-quest-${quest.id}`}
                      >
                        {t('rewardsClaim')}
                      </Button>
                    ) : quest.actionTarget !== 'rewards' ? (
                      <Button
                        size="sm"
                        variant={ButtonVariant.Secondary}
                        onClick={() => navigate(quest.actionRoute)}
                        data-testid={`rewards-go-quest-${quest.id}`}
                      >
                        {t(questActionCtaKey(quest.actionTarget))}
                      </Button>
                    ) : null}
                  </div>
                </Card>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
};
