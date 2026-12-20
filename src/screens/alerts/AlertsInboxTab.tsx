import React, { FC, useEffect, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { IconName } from 'app/icons/v2';
import { AlertSheet, Button, ButtonVariant, EmptyState, Notice, Pill, TextAction } from 'components/ui';
import {
  AlertsApiError,
  isRemoteAlertsEligible,
  resolveAlertsApiUrl,
  sharedAlertsApiClient
} from 'lib/alerts/api-client';
import { ALERT_DEFAULT_SNOOZE_MS } from 'lib/alerts/constants';
import { buildAlertScopeKey, findInboxSnoozeRule, useAlertsStore } from 'lib/alerts/store';
import type { AlertCategory, AlertInboxItem } from 'lib/alerts/types';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { detectPerpsPlatform } from 'lib/remote-config/availability';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import { AccountMismatchBanner } from './AccountMismatchBanner';
import { AlertInboxCard } from './AlertInboxCard';
import { useVenueVisibility } from './venue-visibility';

export type InboxCategoryFilter = 'all' | AlertCategory;

export interface AlertsInboxTabProps {
  initialFilter?: InboxCategoryFilter;
  onOpenRules: () => void;
}

function isRetryableRelayFailure(error: unknown): boolean {
  if (error instanceof AlertsApiError) {
    return error.code === 'network_error' || error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return error instanceof TypeError || (error instanceof Error && error.message === 'Alerts HTTP timeout');
}

export const AlertsInboxTab: FC<AlertsInboxTabProps> = ({ initialFilter = 'all', onOpenRules }) => {
  const { t } = useTranslation();
  const network = getEffectiveNetworkName();
  const accountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? null);
  const scope = buildAlertScopeKey(accountPublicKey, network);
  const { showPerps, showPredictions } = useVenueVisibility();

  const [filter, setFilter] = useState<InboxCategoryFilter>(initialFilter);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);

  useEffect(() => {
    setFilter(initialFilter);
  }, [initialFilter]);

  const inboxByScope = useAlertsStore(s => s.inboxByScope);
  const preferences = useAlertsStore(s => s.preferences);
  const markInboxRead = useAlertsStore(s => s.markInboxRead);
  const markAllInboxRead = useAlertsStore(s => s.markAllInboxRead);
  const clearInbox = useAlertsStore(s => s.clearInbox);
  const setFocusMute = useAlertsStore(s => s.setFocusMute);

  const items = useMemo(() => inboxByScope[scope] ?? [], [inboxByScope, scope]);
  const filteredItems = useMemo(() => {
    const base = filter === 'all' ? items : items.filter(item => item.category === filter);
    return [...base].sort((a, b) => b.createdAt - a.createdAt);
  }, [filter, items]);

  const unreadCount = useMemo(() => items.filter(item => typeof item.readAt !== 'number').length, [items]);

  const isFocusMuted = typeof preferences.focusMuteUntilMs === 'number' && preferences.focusMuteUntilMs > Date.now();

  const handleSnoozeRule = async (item: AlertInboxItem) => {
    if (!item.ruleId) return;
    const store = useAlertsStore.getState();
    const matchedRule = store.rulesByScope[scope]?.find(
      rule => rule.id === item.ruleId || rule.remoteRuleId === item.ruleId
    );
    const currentRule = findInboxSnoozeRule(scope, item);
    if (matchedRule && !currentRule) return;

    const isCurrentWalletScope = () => {
      const { currentAccount, status } = useWalletStore.getState();
      return (
        status === WalletStatus.Ready &&
        Boolean(currentAccount?.publicKey) &&
        buildAlertScopeKey(currentAccount?.publicKey, getEffectiveNetworkName()) === scope
      );
    };
    const platform = detectPerpsPlatform();
    const remoteConfig = getBridgeConfigSnapshot();
    const resolveCurrentPreferences = () => useAlertsStore.getState().preferences;
    const context = {
      remoteConfig,
      preferences: store.preferences,
      platform,
      resolveCurrentPreferences,
      isCurrentWalletScope
    };
    if (!isRemoteAlertsEligible(context)) {
      if (currentRule) store.snoozeInboxRule(scope, item);
      return;
    }

    const clickedAt = Date.now();
    const endpoint = resolveAlertsApiUrl(remoteConfig, platform);
    const outcome = await sharedAlertsApiClient
      .snoozeRuleOutcome(
        context,
        currentRule?.remoteRuleId ?? item.ruleId,
        ALERT_DEFAULT_SNOOZE_MS,
        undefined,
        item.ruleArmRev ?? currentRule?.armRevision,
        currentRule?.clientRevision
      )
      .catch((error: unknown) => (isRetryableRelayFailure(error) ? 'offline' : 'cancelled'));
    if (outcome !== 'applied' && outcome !== 'offline') return;
    const latestRule = findInboxSnoozeRule(scope, item);
    const liveConfig = getBridgeConfigSnapshot();
    if (
      !currentRule ||
      latestRule?.id !== currentRule.id ||
      latestRule.clientRevision !== currentRule.clientRevision ||
      latestRule.armRevision !== currentRule.armRevision ||
      !isCurrentWalletScope() ||
      resolveAlertsApiUrl(liveConfig, platform) !== endpoint ||
      !isRemoteAlertsEligible({ remoteConfig: liveConfig, platform, preferences: resolveCurrentPreferences() })
    ) {
      return;
    }

    const remaining =
      outcome === 'applied' ? ALERT_DEFAULT_SNOOZE_MS : clickedAt + ALERT_DEFAULT_SNOOZE_MS - Date.now();
    if (remaining > 0) store.snoozeInboxRule(scope, item, remaining, { remoteApplied: outcome === 'applied' });
  };

  const filterChips = useMemo(() => {
    const base: Array<{ id: InboxCategoryFilter; label: string }> = [
      { id: 'all', label: t('alertsFilterAll') },
      { id: 'prices', label: t('alertsCategoryPrices') }
    ];
    if (showPerps) base.push({ id: 'perps', label: t('alertsCategoryPerps') });
    if (showPredictions) base.push({ id: 'predictions', label: t('alertsCategoryPredictions') });
    base.push({ id: 'wallet', label: t('alertsCategoryWallet') });
    return base;
  }, [showPerps, showPredictions, t]);

  const isFilteredEmpty = items.length > 0 && filteredItems.length === 0;

  return (
    <div className="flex flex-col gap-3" data-testid="alerts-inbox-tab">
      <AccountMismatchBanner />

      {isFocusMuted && (
        <Notice tone="caution" data-testid="alerts-focus-mute-banner" title={t('alertsFocusMutedBannerTitle')}>
          <div className="flex items-center justify-between gap-2">
            <span>{t('alertsFocusMutedBannerBody')}</span>
            <Button
              variant={ButtonVariant.Secondary}
              size="sm"
              title={t('alertsResumeAlerts')}
              onClick={() => setFocusMute(null)}
            />
          </div>
        </Notice>
      )}

      <div className="flex flex-wrap items-center gap-1.5" data-testid="alerts-inbox-filters">
        {filterChips.map(chip => {
          const isSelected = filter === chip.id;
          return (
            <Pill
              key={chip.id}
              size="md"
              selected={isSelected}
              tone={isSelected ? 'selected' : 'neutral'}
              onClick={() => setFilter(chip.id)}
              data-testid={`alerts-filter-${chip.id}`}
            >
              {chip.label}
            </Pill>
          );
        })}
      </div>

      {items.length > 0 && (
        <div className="flex items-center justify-between gap-2 px-0.5">
          <div className="text-caption text-muted tabular-nums">
            {unreadCount > 0 ? t('alertsInboxUnreadCount', { count: unreadCount }) : t('alertsInboxAllRead')}
          </div>
          <div className="flex items-center gap-3">
            {unreadCount > 0 && (
              <TextAction data-testid="alerts-mark-all-read-btn" onClick={() => markAllInboxRead(scope)}>
                {t('alertsMarkAllRead')}
              </TextAction>
            )}
            <TextAction data-testid="alerts-clear-inbox-btn" onClick={() => setConfirmClearOpen(true)}>
              {t('alertsClearInbox')}
            </TextAction>
          </div>
        </div>
      )}

      {isFilteredEmpty ? (
        <EmptyState
          icon={IconName.Bell}
          title={t('alertsInboxFilteredEmptyTitle')}
          description={t('alertsInboxFilteredEmptyDesc')}
          data-testid="alerts-inbox-filtered-empty"
          secondaryAction={{
            label: t('alertsShowAllFilter'),
            onClick: () => setFilter('all'),
            'data-testid': 'alerts-show-all-filter-btn'
          }}
        />
      ) : filteredItems.length === 0 ? (
        <EmptyState
          icon={IconName.Bell}
          title={t('alertsInboxEmptyTitle')}
          description={t('alertsInboxEmptyDesc')}
          data-testid="alerts-inbox-empty"
          secondaryAction={{
            label: t('alertsCreateRuleCta'),
            onClick: onOpenRules,
            'data-testid': 'alerts-empty-create-btn'
          }}
        />
      ) : (
        <div className="flex flex-col gap-2.5">
          {filteredItems.map(item => (
            <AlertInboxCard
              key={item.id}
              item={item}
              onMarkRead={id => markInboxRead(scope, id)}
              onSnoozeRule={() => void handleSnoozeRule(item)}
            />
          ))}
        </div>
      )}

      <AlertSheet
        open={confirmClearOpen}
        title={t('alertsClearConfirmTitle')}
        actionLabel={t('alertsClearConfirmCta')}
        actionVariant={ButtonVariant.Destructive}
        cancelLabel={t('alertsCancel')}
        actionTestId="alerts-confirm-clear-btn"
        cancelTestId="alerts-cancel-clear-btn"
        screenKey="alerts-clear-confirm"
        onAction={() => {
          clearInbox(scope);
          setConfirmClearOpen(false);
        }}
        onCancel={() => setConfirmClearOpen(false)}
      >
        {t('alertsClearConfirmBody')}
      </AlertSheet>
    </div>
  );
};
