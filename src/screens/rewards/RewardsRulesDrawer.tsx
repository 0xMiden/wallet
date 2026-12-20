import React from 'react';

import { useTranslation } from 'react-i18next';

import { Card } from 'components/ui/Card';
import { ListRow } from 'components/ui/ListRow';
import { Toggle } from 'components/ui/Toggle';
import { formatTenthsAsBps } from 'lib/rewards/fee-tier';
import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

import type { RewardsFeeVisibility } from './tier-styles';

export interface RewardsRulesDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  notificationsEnabled: boolean;
  onToggleNotifications: (enabled: boolean) => void;
  feeVisibility: RewardsFeeVisibility;
  eligible: boolean;
}

export const RewardsRulesDrawer: React.FC<RewardsRulesDrawerProps> = ({
  open,
  onOpenChange,
  notificationsEnabled,
  onToggleNotifications,
  feeVisibility,
  eligible
}) => {
  const { t } = useTranslation();

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="rewards-rules">
      <DrawerContent data-testid="rewards-rules-drawer">
        <DrawerHeader>
          <DrawerTitle>{t('rewardsRulesTitle')}</DrawerTitle>
        </DrawerHeader>
        <DrawerDescription>{t('rewardsRulesSubtitle')}</DrawerDescription>
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-6">
          <Card surface="fill" padding="tile" className="flex flex-col gap-1">
            <h4 className="text-row-title text-ink">{t('rewardsRulesVerifiedTitle')}</h4>
            <p className="text-body-sm text-muted">{t('rewardsRulesVerifiedBody')}</p>
          </Card>

          <Card surface="fill" padding="tile" className="flex flex-col gap-1">
            <h4 className="text-row-title text-ink">{t('rewardsRulesStreaksTitle')}</h4>
            <p className="text-body-sm text-muted">{t('rewardsRulesStreaksBody')}</p>
          </Card>

          <Card surface="fill" padding="tile" className="flex flex-col gap-1">
            <h4 className="text-row-title text-ink">{t('rewardsRulesSafeguardsTitle')}</h4>
            <p className="text-body-sm text-muted">{t('rewardsRulesSafeguardsBody')}</p>
          </Card>

          {eligible && feeVisibility.hasAnyFeeDiscount && (
            <Card
              surface="fill"
              padding="tile"
              className="flex flex-col gap-1.5"
              data-testid="rewards-rules-fee-section"
            >
              <h4 className="text-row-title text-ink">{t('rewardsRulesFeeTitle')}</h4>
              {feeVisibility.hasPerpsFeeDiscount && (
                <p className="text-body-sm text-muted">
                  {t('rewardsRulesFeePerpsLine', {
                    bps: formatTenthsAsBps(Math.floor(feeVisibility.perpsMaxBps * 10))
                  })}
                </p>
              )}
              {feeVisibility.hasPredictionsFeeDiscount && (
                <p className="text-body-sm text-muted">
                  {t('rewardsRulesFeePredictionsLine', {
                    bps: formatTenthsAsBps(Math.floor(feeVisibility.predictionsMaxBps * 10))
                  })}
                </p>
              )}
            </Card>
          )}

          <Card surface="outline" padding="none">
            <ListRow
              title={t('rewardsNotifToggleTitle')}
              subtitle={t('rewardsNotifToggleSubtitle')}
              trailing={
                <Toggle
                  id="rewards-notifications-toggle"
                  checked={notificationsEnabled}
                  onCheckedChange={onToggleNotifications}
                  aria-label={t('rewardsNotifToggleTitle')}
                  data-testid="rewards-notifications-toggle"
                />
              }
            />
          </Card>

          <Card surface="fill" padding="tile" className="flex flex-col gap-1">
            <h4 className="text-row-title text-ink">{t('rewardsRulesDisclaimerTitle')}</h4>
            <p className="text-caption text-muted">{t('rewardsRulesDisclaimerBody')}</p>
          </Card>
        </div>
      </DrawerContent>
    </Drawer>
  );
};
