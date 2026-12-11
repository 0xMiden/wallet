import React, { FC, useEffect, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { SegmentedControl, SubPageLayout } from 'components/ui';
import { buildAlertScopeKey, selectUnreadAlertCount, useAlertsStore } from 'lib/alerts/store';
import type { AlertCategory } from 'lib/alerts/types';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { useWalletStore } from 'lib/store';
import { useLocation } from 'lib/woozie';

import { AlertsInboxTab, type InboxCategoryFilter } from './AlertsInboxTab';
import { AlertsRulesTab } from './AlertsRulesTab';
import { AlertsSettingsTab } from './AlertsSettingsTab';

type AlertsTabId = 'inbox' | 'rules' | 'settings';

function parseTabParam(search: string | undefined): AlertsTabId {
  if (!search) return 'inbox';
  const raw = new URLSearchParams(search).get('tab');
  if (raw === 'rules' || raw === 'settings') return raw;
  return 'inbox';
}

function parseFilterParam(search: string | undefined): InboxCategoryFilter {
  if (!search) return 'all';
  const raw = new URLSearchParams(search).get('filter') as AlertCategory | null;
  if (raw === 'prices' || raw === 'perps' || raw === 'predictions' || raw === 'wallet') return raw;
  return 'all';
}

export const AlertsHub: FC = () => {
  const { t } = useTranslation();
  const handleBack = useBackWithFallback('/');
  const { search } = useLocation();
  const network = getEffectiveNetworkName();
  const accountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? null);
  const scope = buildAlertScopeKey(accountPublicKey, network);

  const unreadCount = useAlertsStore(s => selectUnreadAlertCount(s, scope));
  const rulesCount = useAlertsStore(s => (s.rulesByScope[scope] ?? []).length);

  const [activeTab, setActiveTab] = useState<AlertsTabId>(() => parseTabParam(search));
  useEffect(() => {
    setActiveTab(parseTabParam(search));
  }, [search]);
  const initialFilter = useMemo(() => parseFilterParam(search), [search]);

  const tabItems = useMemo(
    () => [
      {
        id: 'inbox' as const,
        label: unreadCount > 0 ? `${t('alertsTabInbox')} (${unreadCount})` : t('alertsTabInbox')
      },
      {
        id: 'rules' as const,
        label: rulesCount > 0 ? `${t('alertsTabRules')} (${rulesCount})` : t('alertsTabRules')
      },
      {
        id: 'settings' as const,
        label: t('alertsTabSettings')
      }
    ],
    [rulesCount, t, unreadCount]
  );

  return (
    <SubPageLayout
      data-testid="alerts-hub"
      title={t('alertsTitle')}
      commandTitle={t('alertsTitle')}
      onBack={handleBack}
    >
      <SegmentedControl
        items={tabItems}
        value={activeTab}
        onChange={setActiveTab}
        layout="fill"
        size="sm"
        aria-label={t('alertsTabsAria')}
      />

      {activeTab === 'inbox' && (
        <AlertsInboxTab initialFilter={initialFilter} onOpenRules={() => setActiveTab('rules')} />
      )}
      {activeTab === 'rules' && <AlertsRulesTab />}
      {activeTab === 'settings' && <AlertsSettingsTab />}
    </SubPageLayout>
  );
};
