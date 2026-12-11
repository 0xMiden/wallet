import React, { FC, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, Card, Notice } from 'components/ui';
import { CheckboxConsent } from 'components/ui/Checkbox';
import { usePredictionsStore } from 'lib/predictions/store';
import { Drawer, DrawerContent, DrawerFooter, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';
import { cn } from 'lib/ui/util';

export interface PredictionsOnboardingProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  termsVersion: string;
  inline?: boolean;
  onAccepted?: () => void;
}

/**
 * Browse-first consent modal (or non-dismissible inline screen on Trade/Deposit deep-links)
 * presented on first Deposit or Buy attempt (bypassed in Close-Only Safe Mode).
 */
export const PredictionsOnboarding: FC<PredictionsOnboardingProps> = ({
  open,
  onOpenChange,
  termsVersion,
  inline = false,
  onAccepted
}) => {
  const { t } = useTranslation();
  const acceptTerms = usePredictionsStore(state => state.acceptTerms);
  const [accepted, setAccepted] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);

  const handleConfirm = () => {
    if (!accepted) return;
    acceptTerms(termsVersion);
    onOpenChange(false);
    onAccepted?.();
  };

  if (inline) {
    return (
      <div data-testid="predictions-onboarding" className="flex min-h-0 flex-1 flex-col gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="text-title-tab text-ink">{t('predictionsOnboardingTitle')}</h1>
          <p className="text-body-sm text-muted">{t('predictionsOnboardingSubtitle')}</p>
        </div>

        <div className="flex flex-col gap-3">
          <Card surface="fill" className="flex flex-col gap-2.5 p-3">
            <div className="flex items-start gap-2.5">
              <Icon
                name={IconName.ShieldCheck}
                size="sm"
                fill="currentColor"
                className="mt-0.5 shrink-0 text-accent-predictions"
              />
              <div className="min-w-0">
                <div className="text-row-title font-semibold text-ink">{t('predictionsOnboardingIsolatedTitle')}</div>
                <p className="mt-0.5 text-body-sm text-muted">{t('predictionsOnboardingIsolatedBody')}</p>
              </div>
            </div>

            <div className="flex items-start gap-2.5 border-t border-hairline pt-2.5">
              <Icon
                name={IconName.Coins}
                size="sm"
                fill="currentColor"
                className="mt-0.5 shrink-0 text-accent-predictions"
              />
              <div className="min-w-0">
                <div className="text-row-title font-semibold text-ink">{t('predictionsOnboardingSettlementTitle')}</div>
                <p className="mt-0.5 text-body-sm text-muted">{t('predictionsOnboardingSettlementBody')}</p>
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
        </div>

        <div className="mt-auto flex flex-col gap-3 pt-2">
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
            className={cn(!accepted && '!bg-fill-pressed !text-muted')}
            data-testid="predictions-onboarding-continue"
            onClick={handleConfirm}
          />
        </div>
      </div>
    );
  }

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="predictions-onboarding">
      <DrawerContent
        data-testid="predictions-onboarding"
        onOpenAutoFocus={event => {
          event.preventDefault();
          titleRef.current?.focus();
        }}
      >
        <DrawerHeader>
          <DrawerTitle className="flex items-center gap-2 text-ink">
            <span ref={titleRef} tabIndex={-1} className="inline-flex min-w-0 items-center gap-2 outline-none">
              <Icon name={IconName.Predictions} size="md" className="shrink-0 text-accent-predictions" />
              <span className="min-w-0">{t('predictionsOnboardingTitle')}</span>
            </span>
          </DrawerTitle>
        </DrawerHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-3">
          <div className="flex flex-col gap-3">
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
                  <div className="text-row-title font-semibold text-ink">
                    {t('predictionsOnboardingSettlementTitle')}
                  </div>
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
          </div>
        </div>

        <DrawerFooter className="shrink-0 flex-col gap-3 border-t border-hairline px-4 pt-3 pb-5">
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
            className={cn(!accepted && '!bg-fill-pressed !text-muted')}
            data-testid="predictions-onboarding-continue"
            onClick={handleConfirm}
          />
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
};
