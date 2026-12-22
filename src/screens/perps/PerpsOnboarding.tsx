import React, { FC, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, Card, Notice } from 'components/ui';
import { CheckboxConsent } from 'components/ui/Checkbox';
import { usePerpsStore } from 'lib/perps/store';
import { cn } from 'lib/ui/util';

export interface PerpsOnboardingProps {
  termsVersion: string;
  maxLeverage: number;
  hideTitle?: boolean;
  onAccepted?: () => void;
}

/**
 * First-run Perpetuals onboarding explaining high-leverage risks, shielded Miden funding into
 * unlinkable trading addresses, and the one-time $1.00 USDC HyperCore activation fee.
 */
export const PerpsOnboarding: FC<PerpsOnboardingProps> = ({
  termsVersion,
  maxLeverage,
  hideTitle = false,
  onAccepted
}) => {
  const { t } = useTranslation();
  const acceptTerms = usePerpsStore(state => state.acceptTerms);
  const [accepted, setAccepted] = useState(false);

  return (
    <div
      data-testid="perps-onboarding"
      className={cn('flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-4 pt-2', hideTitle ? 'pb-6' : 'pb-24')}
    >
      <div className="flex flex-col gap-1">
        {!hideTitle && (
          <div className="flex items-center gap-2 text-accent-perps">
            <Icon name={IconName.Perps} size="md" />
            <h1 className="text-title-tab text-ink">{t('perpsOnboardingTitle')}</h1>
          </div>
        )}
        <p className="text-body-sm text-muted">{t('perpsOnboardingSubtitle', { maxLeverage })}</p>
      </div>

      <Card surface="fill" padding="none" className="flex flex-col gap-2 p-3">
        <div className="flex items-start gap-3">
          <Icon
            name={IconName.ShieldCheck}
            size="sm"
            fill="currentColor"
            className="mt-0.5 shrink-0 text-accent-perps"
          />
          <div className="min-w-0">
            <div className="text-row-title text-ink">{t('perpsOnboardingShieldedTitle')}</div>
            <p className="mt-0.5 text-caption text-muted">{t('perpsOnboardingShieldedBody')}</p>
          </div>
        </div>
        <div className="flex items-start gap-3 border-t border-hairline pt-3">
          <Icon name={IconName.Coins} size="sm" className="mt-0.5 shrink-0 text-pending-ink" />
          <div className="min-w-0">
            <div className="text-row-title text-ink">{t('perpsOnboardingActivationTitle')}</div>
            <p className="mt-0.5 text-caption text-muted">{t('perpsOnboardingActivationBody')}</p>
          </div>
        </div>
      </Card>

      <Notice
        tone="warning"
        icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}
        title={t('perpsOnboardingRiskTitle')}
        className="py-2.5"
      >
        {t('perpsOnboardingRiskBody')}
      </Notice>

      <CheckboxConsent checked={accepted} onCheckedChange={setAccepted} data-testid="perps-onboarding-consent">
        {t('perpsOnboardingAcceptLabel')}
      </CheckboxConsent>

      <Button
        accent="perps"
        title={t('perpsOnboardingContinue')}
        disabled={!accepted}
        data-testid="perps-onboarding-continue"
        onClick={() => {
          acceptTerms(termsVersion);
          onAccepted?.();
        }}
      />
    </div>
  );
};
