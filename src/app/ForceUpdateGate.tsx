import React, { FC, PropsWithChildren, useEffect, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/ui/Button';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import {
  hintChromeForceUpdate,
  isChromeForceUpdatePlatform,
  useForceUpdateAction
} from 'lib/update/force-update-action';
import {
  evaluateHardUpdateBreakpoint,
  getCurrentWalletVersion,
  type HardUpdateRequirement
} from 'lib/update/hard-breakpoint';
import { useUpdateActionState } from 'lib/update/use-update-action-state';

export const ForceUpdateGate: FC<PropsWithChildren> = ({ children }) => {
  const { t } = useTranslation();
  const snapshot = useBridgeConfigSnapshot();
  const hydrated = snapshot.hydrated !== false;

  const resolvedVersion = getCurrentWalletVersion();
  const liveRequirement = hydrated
    ? evaluateHardUpdateBreakpoint(resolvedVersion, snapshot.config?.updates?.hardBreakpoints)
    : null;
  const [settledGate, setSettledGate] = useState<HardUpdateRequirement | null | undefined>(() =>
    hydrated ? liveRequirement : undefined
  );

  const liveCurrentVersion = liveRequirement?.currentVersion ?? null;
  const liveRequiredVersion = liveRequirement?.requiredVersion ?? null;

  useEffect(() => {
    if (!hydrated) return;
    setSettledGate(
      liveCurrentVersion !== null && liveRequiredVersion !== null
        ? { currentVersion: liveCurrentVersion, requiredVersion: liveRequiredVersion }
        : null
    );
  }, [hydrated, liveCurrentVersion, liveRequiredVersion]);

  const requirement = hydrated ? liveRequirement : (settledGate ?? null);
  const blocked = requirement !== null;
  const resolvedAction = useForceUpdateAction(blocked);
  const shouldHintChrome = blocked && isChromeForceUpdatePlatform();

  const { isLoading, isFailure, buttonLabel, runAction } = useUpdateActionState({
    active: blocked && resolvedAction !== null,
    actionLabelKey: resolvedAction?.labelKey
  });

  useEffect(() => {
    if (shouldHintChrome) {
      void hintChromeForceUpdate();
    }
  }, [shouldHintChrome]);

  if (!hydrated && settledGate === undefined) return null;
  if (!requirement) return <>{children}</>;

  return (
    <main
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="force-update-title"
      data-testid="force-update-gate"
      data-required-version={requirement.requiredVersion}
      className="min-h-screen bg-page text-ink flex items-center justify-center px-6 py-12 font-inter antialiased"
    >
      <section className="w-full max-w-92.5 flex flex-col items-center text-center gap-4" aria-live="polite">
        <span className="flex size-12 items-center justify-center rounded-full bg-accent-primary/10 text-accent-primary">
          <Icon name={IconName.Download} size="md" fill="currentColor" />
        </span>
        <h1 id="force-update-title" className="text-xl font-semibold">
          {t('forceUpdateTitle')}
        </h1>
        <p className="text-sm text-muted leading-relaxed">
          {t(resolvedAction ? 'forceUpdateBody' : 'forceUpdateBodyManual', {
            currentVersion: requirement.currentVersion,
            requiredVersion: requirement.requiredVersion
          })}
        </p>
        {isFailure && <p className="text-xs font-medium text-status-negative">{t('updateNotificationActionFailed')}</p>}
        {resolvedAction && (
          <Button
            variant={ButtonVariant.Primary}
            data-testid="force-update-action"
            disabled={isLoading}
            isLoading={isLoading}
            aria-label={buttonLabel}
            onClick={() => void runAction(resolvedAction.run)}
          >
            {buttonLabel}
          </Button>
        )}
      </section>
    </main>
  );
};
