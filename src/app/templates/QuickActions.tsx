import React, { FC, lazy, Suspense, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { IconName } from 'app/icons/v2';
import { isFeatureBlocked } from 'components/FeatureUnavailable';
import { FloatingActionMenu, type FloatingAction } from 'components/ui/FloatingActionMenu';
import { resolveCommandAiEndpoint } from 'lib/command-ai/client';
import { isSwapEnabled } from 'lib/feature-flags';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { isBridgeInOfferedOnNetwork, useBridgeInAvailability } from 'lib/usdcx/use-bridge-in-availability';
import { navigate } from 'lib/woozie';

// The helper brings the request logic with it, so it loads on the first tap.
const FinancialHelper = lazy(() => import('screens/command/FinancialHelper'));

/** A Home tab once it is the selected one: what its action's icon and name fly into. */
const homeTab = (id: string) => () => {
  const tab = document.querySelector(`[data-home-actions] [data-segment="${id}"][aria-selected="true"]`);
  const icon = tab?.querySelector<HTMLElement>('[data-slot="icon"]');
  const label = tab?.querySelector<HTMLElement>('[data-slot="label"]');
  return icon && label ? { icon, label } : null;
};

/**
 * The bottom bar's Bread button, on every tab: Send, Receive, Swap, Deposit and Withdraw. Swap and Deposit follow
 * the rules they have on Home: Swap is feature-gated, Deposit is hidden where the network has no bridge-in route
 * and greyed while that route is unavailable. The icons take Home's action colours.
 * On builds that have the helper's service a tap opens the helper, and a hold opens these.
 */
export const QuickActions: FC<{ condensed?: boolean; className?: string }> = ({ condensed, className }) => {
  const { t } = useTranslation();
  const [helper, setHelper] = useState<{ button: HTMLElement; open: boolean } | null>(null);
  const [helperShown, setHelperShown] = useState(false);
  const hasDocument = useBridgeConfigSnapshot().config !== null;
  const bridgeIn = useBridgeInAvailability({
    hold: availability => isBridgeInOfferedOnNetwork(hasDocument, availability)
  });

  const actions: FloatingAction[] = [
    {
      id: 'send',
      label: t('send'),
      icon: IconName.Send,
      tone: 'text-action-send',
      onSelect: () => navigate('/send'),
      landsIn: homeTab('send')
    },
    {
      id: 'receive',
      label: t('receive'),
      icon: IconName.Receive,
      tone: 'text-action-receive',
      onSelect: () => navigate('/receive'),
      landsIn: homeTab('receive')
    }
  ];
  if (isSwapEnabled()) {
    actions.push({
      id: 'swap',
      label: t('swap'),
      icon: IconName.Convert,
      tone: 'text-action-swap',
      onSelect: () => navigate('/swap'),
      landsIn: homeTab('swap')
    });
  }
  if (isBridgeInOfferedOnNetwork(hasDocument, bridgeIn)) {
    actions.push({
      id: 'deposit',
      label: t('homeDeposit'),
      icon: IconName.BridgeIn,
      tone: 'text-action-receive',
      disabled: isFeatureBlocked(bridgeIn),
      onSelect: () => navigate('/bridge/deposit')
    });
  }
  actions.push({
    id: 'withdraw',
    label: t('withdraw'),
    icon: IconName.BridgeOut,
    tone: 'text-action-send',
    onSelect: () => navigate('/send')
  });

  return (
    <>
      <FloatingActionMenu
        actions={actions}
        label={t('quickActions')}
        closeLabel={t('close')}
        condensed={condensed}
        className={className}
        tap={
          resolveCommandAiEndpoint()
            ? { label: t('helperName'), onTap: button => setHelper({ button, open: true }) }
            : undefined
        }
        holdHint={t('quickActionsHoldHint')}
        away={helperShown}
      />
      {helper && (
        <Suspense fallback={null}>
          <FinancialHelper
            open={helper.open}
            onOpenChange={open => setHelper(now => now && { ...now, open })}
            button={helper.button}
            onShown={setHelperShown}
          />
        </Suspense>
      )}
    </>
  );
};
