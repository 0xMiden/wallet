import React, { FC, PropsWithChildren, useCallback, useEffect, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/ui/Button';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import {
  type ForceUpdateAction,
  hintChromeForceUpdate,
  resolveForceUpdateAction
} from 'lib/update/force-update-action';
import { evaluateHardUpdateBreakpoint, getCurrentWalletVersion } from 'lib/update/hard-breakpoint';

export interface ForceUpdateGateProps extends PropsWithChildren {
  currentVersion?: string;
  action?: ForceUpdateAction | null;
}

type ActionState = 'idle' | 'loading' | 'failure';

export const ForceUpdateGate: FC<ForceUpdateGateProps> = ({ children, currentVersion, action }) => {
  const { t } = useTranslation();
  const snapshot = useBridgeConfigSnapshot();
  const [actionState, setActionState] = useState<ActionState>('idle');

  const resolvedVersion = currentVersion ?? getCurrentWalletVersion();
  const requirement = evaluateHardUpdateBreakpoint(resolvedVersion, snapshot.config?.updates?.hardBreakpoints);
  const resolvedAction = action === undefined ? resolveForceUpdateAction() : action;
  const shouldHintChrome = requirement !== null && resolvedAction?.platform === 'chrome';

  useUserVisibleError(requirement && actionState === 'failure' ? 'updateNotificationActionFailed' : null, 'inline');

  useEffect(() => {
    if (shouldHintChrome) {
      void hintChromeForceUpdate();
    }
  }, [shouldHintChrome]);

  useEffect(() => {
    if (!requirement) {
      setActionState('idle');
    }
  }, [requirement]);

  const runAction = useCallback(async (target: ForceUpdateAction) => {
    setActionState('loading');
    try {
      await target.run();
      setActionState('idle');
    } catch {
      setActionState('failure');
    }
  }, []);

  if (!requirement) return <>{children}</>;

  const actionLabel = resolvedAction ? (actionState === 'failure' ? t('retry') : t(resolvedAction.labelKey)) : '';
  const buttonLabel = actionState === 'loading' ? t('updateNotificationActionInProgress') : actionLabel;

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
        {actionState === 'failure' && (
          <p className="text-xs font-medium text-status-negative">{t('updateNotificationActionFailed')}</p>
        )}
        {resolvedAction && (
          <Button
            variant={ButtonVariant.Primary}
            data-testid="force-update-action"
            disabled={actionState === 'loading'}
            isLoading={actionState === 'loading'}
            aria-label={buttonLabel}
            onClick={() => void runAction(resolvedAction)}
          >
            {buttonLabel}
          </Button>
        )}
      </section>
    </main>
  );
};
