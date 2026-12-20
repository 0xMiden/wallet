import React, { useMemo } from 'react';

import { useTranslation } from 'react-i18next';

import { IconName } from 'app/icons/v2';
import { Card } from 'components/ui/Card';
import { EmptyState } from 'components/ui/EmptyState';
import { Pill } from 'components/ui/Pill';
import { ProgressMeter } from 'components/ui/ProgressMeter';
import { SectionHeader } from 'components/ui/SectionHeader';
import { questClaimKey } from 'lib/rewards/quests';
import { formatCountdownParts } from 'lib/rewards/seasons';
import type { QuestCategory, RewardsQuestProgress } from 'lib/rewards/types';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

import { QuestCardSheen, QuestClaimAction } from './QuestCelebration';
import { questActionCtaKey } from './tier-styles';

export interface RewardsQuestsTabProps {
  quests: readonly RewardsQuestProgress[];
  weekEndsInMs: number;
  claimingKeys: ReadonlySet<string>;
  recentlyClaimedKeys: ReadonlySet<string>;
  onClaimQuest: (claimKey: string, triggerEl?: HTMLElement | null) => void;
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
  claimingKeys,
  recentlyClaimedKeys,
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
    <div className="flex flex-col gap-5 overflow-x-clip" data-testid="rewards-quests-tab">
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
              const isClaiming = claimingKeys.has(cKey);
              const isCelebrating = recentlyClaimedKeys.has(cKey);
              const safeTarget = Math.max(1, quest.target);
              const safeCurrent = Math.min(safeTarget, Math.max(0, quest.current));
              return (
                <Card
                  key={cKey}
                  surface="outline"
                  padding="tile"
                  className={cn(
                    'relative flex flex-col gap-3 transition-colors',
                    isCelebrating && 'border-positive-ink/45'
                  )}
                  data-testid={`rewards-quest-card-${quest.id}`}
                >
                  <QuestCardSheen active={isCelebrating} />
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <h3 className="text-row-title text-ink">{t(quest.titleKey, quest.titleParams)}</h3>
                      <p className="mt-0.5 text-caption text-muted">
                        {t(quest.descriptionKey, quest.descriptionParams)}
                      </p>
                    </div>
                    <Pill
                      size="sm"
                      tone={quest.claimed ? 'positive' : 'selected'}
                      className="shrink-0 tabular-nums transition-colors"
                    >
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

                  <QuestClaimAction
                    questId={quest.id}
                    claimKey={cKey}
                    claimed={quest.claimed}
                    completed={quest.completed}
                    isClaiming={isClaiming}
                    justClaimed={isCelebrating}
                    actionTarget={quest.actionTarget}
                    actionRoute={quest.actionRoute}
                    actionCtaLabel={t(questActionCtaKey(quest.actionTarget))}
                    pillSize="md"
                    onClaim={onClaimQuest}
                    onNavigateAction={route => navigate(route)}
                  />
                </Card>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
};
