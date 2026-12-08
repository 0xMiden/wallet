import React, { FC, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, Card, Notice } from 'components/ui';
import { CheckboxConsent } from 'components/ui/Checkbox';
import { usePredictionsStore } from 'lib/predictions/store';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

export interface PredictionsOnboardingProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  termsVersion: string;
  onAccepted?: () => void;
}

/**
 * Browse-first consent modal presented on a user's first Deposit or Buy attempt
 * (explicitly bypassed in Close-Only Safe Mode so exits are never blocked).
 */
export const PredictionsOnboarding: FC<PredictionsOnboardingProps> = ({
  open,
  onOpenChange,
  termsVersion,
  onAccepted
}) => {
  const { t } = useTranslation();
  const acceptTerms = usePredictionsStore(state => state.acceptTerms);
  const [accepted, setAccepted] = useState(false);

  const handleConfirm = () => {
    if (!accepted) return;
    acceptTerms(termsVersion);
    onOpenChange(false);
    onAccepted?.();
  };

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="predictions-onboarding">
      <DrawerContent data-testid="predictions-onboarding">
        <DrawerHeader>
          <div className="flex items-center gap-2 text-accent-predictions">
            <Icon name={IconName.Predictions} size="md" />
            <DrawerTitle>{t('predictionsOnboardingTitle')}</DrawerTitle>
          </div>
        </DrawerHeader>
        <div className="flex max-h-[75vh] flex-col gap-3 overflow-y-auto px-4 pb-6">
          <p className="text-body-sm text-muted">{t('predictionsOnboardingSubtitle')}</p>

          <Card surface="fill" padding="none" className="flex flex-col gap-3 p-3.5">
            <div className="flex items-start gap-3">
              <Icon
                name={IconName.ShieldCheck}
                size="sm"
                fill="currentColor"
                className="mt-0.5 shrink-0 text-accent-predictions"
              />
              <div className="min-w-0">
                <div className="text-row-title font-semibold text-ink">{t('predictionsOnboardingIsolatedTitle')}</div>
                <p className="mt-0.5 text-caption text-muted">{t('predictionsOnboardingIsolatedBody')}</p>
              </div>
            </div>
            <div className="flex items-start gap-3 border-t border-hairline pt-3">
              <Icon name={IconName.Coins} size="sm" className="mt-0.5 shrink-0 text-accent-predictions-ink" />
              <div className="min-w-0">
                <div className="text-row-title font-semibold text-ink">{t('predictionsOnboardingSettlementTitle')}</div>
                <p className="mt-0.5 text-caption text-muted">{t('predictionsOnboardingSettlementBody')}</p>
              </div>
            </div>
          </Card>

          <Notice
            tone="warning"
            icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}
            title={t('predictionsOnboardingRiskTitle')}
            className="py-2.5"
          >
            {t('predictionsOnboardingRiskBody')}
          </Notice>

          <CheckboxConsent
            checked={accepted}
            onCheckedChange={setAccepted}
            data-testid="predictions-onboarding-consent"
          >
            {t('predictionsOnboardingAcceptLabel')}
          </CheckboxConsent>

          <Button
            accent="predictions"
            title={t('predictionsOnboardingContinue')}
            disabled={!accepted}
            data-testid="predictions-onboarding-continue"
            onClick={handleConfirm}
          />
        </div>
      </DrawerContent>
    </Drawer>
  );
};
