import React, { FC, useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant, Card, EmptyState, Pill, type PillTone, TextAction, Toggle } from 'components/ui';
import { isRemoteAlertsEligible, sharedAlertsApiClient } from 'lib/alerts/api-client';
import { PERPS_CAUTION_DISTANCE_PCT, PERPS_URGENT_DISTANCE_PCT } from 'lib/alerts/constants';
import { spotRuleQuote } from 'lib/alerts/spot-quotes';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import type { AlertRule, AlertRuleStatus } from 'lib/alerts/types';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { lookupPerpsMid } from 'lib/perps/margin';
import { usePerpsStore } from 'lib/perps/store';
import { usePredictionsStore } from 'lib/predictions/store';
import { detectPerpsPlatform } from 'lib/remote-config/availability';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';

import { formatAlertRuleTitle } from './alert-formatting';
import { AlertAssetPickerDrawer } from './AlertAssetPickerDrawer';
import { QuickAlertDrawer, type QuickAlertTarget } from './QuickAlertDrawer';
import { toggleAlertRuleStatus } from './rule-remote-actions';
import { useVenueVisibility } from './venue-visibility';

function getRuleStatusTone(status: AlertRuleStatus, isSnoozed: boolean): PillTone {
  if (isSnoozed) return 'warning';
  if (status === 'active') return 'positive';
  if (status === 'triggered') return 'neutral';
  return 'inactive';
}

function buildEditTargetForRule(
  rule: AlertRule,
  yesFallbackLabel: string,
  noFallbackLabel: string
): QuickAlertTarget | null {
  switch (rule.kind) {
    case 'spot_price_target':
    case 'spot_pct_move_24h': {
      const price = spotRuleQuote(useWalletStore.getState().tokenPrices, rule.params)?.price;
      return {
        kind: 'spot',
        symbol: rule.params.symbol,
        tokenId: rule.params.tokenId,
        currentPrice: price
      };
    }
    case 'perps_price_target':
    case 'perps_pct_move_24h': {
      const { markets, mids } = usePerpsStore.getState();
      const coin = rule.params.coin;
      const market = markets.find(item => item.coin.toUpperCase() === coin.toUpperCase());
      const basis = rule.kind === 'perps_price_target' ? rule.params.priceBasis : 'mid';
      const price =
        basis === 'mark' || basis === 'oracle'
          ? market?.[basis === 'mark' ? 'markPx' : 'oraclePx']
          : (lookupPerpsMid(mids, market?.coin, coin) ?? (basis === undefined ? market?.markPx : undefined));
      const parsed = Number(price);
      return {
        kind: 'perps',
        coin: rule.params.coin,
        currentPrice: Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
      };
    }
    case 'prediction_odds_target': {
      const market = usePredictionsStore.getState().markets.find(m => m.outcomeId === rule.params.outcomeId);
      const sidePx = market ? Number(rule.params.side === 0 ? market.yesPx : market.noPx) : NaN;
      return {
        kind: 'prediction',
        outcomeId: rule.params.outcomeId,
        eventId: rule.params.eventId,
        title: rule.params.title || market?.title || `#${rule.params.outcomeId}`,
        side: rule.params.side,
        sideLabel:
          market?.sideSpecs[rule.params.side]?.shortLabel ??
          (rule.params.side === 0 ? yesFallbackLabel : noFallbackLabel),
        currentProbability: Number.isFinite(sidePx) ? sidePx : undefined
      };
    }
    default:
      return null;
  }
}

export const AlertsRulesTab: FC = () => {
  const { t } = useTranslation();
  const network = getEffectiveNetworkName();
  const accountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? null);
  const scope = buildAlertScopeKey(accountPublicKey, network);
  const remoteConfig = useBridgeConfigSnapshot();
  const perpsHasExposure = usePerpsStore(s => s.hasAnyExposure);
  const predictionsHasExposure = usePredictionsStore(s => s.hasAnyExposure);
  const { showPerps } = useVenueVisibility(perpsHasExposure, predictionsHasExposure);

  const rulesByScope = useAlertsStore(s => s.rulesByScope);
  const preferences = useAlertsStore(s => s.preferences);
  const setPreferences = useAlertsStore(s => s.setPreferences);
  const snoozeRule = useAlertsStore(s => s.snoozeRule);
  const unsnoozeRule = useAlertsStore(s => s.unsnoozeRule);
  const deleteRule = useAlertsStore(s => s.deleteRule);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [selectedTarget, setSelectedTarget] = useState<QuickAlertTarget | null>(null);
  const [editingRule, setEditingRule] = useState<AlertRule | null>(null);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (openTimerRef.current) clearTimeout(openTimerRef.current);
    };
  }, []);

  const rules = rulesByScope[scope] ?? [];
  const nowMs = Date.now();

  const handleDeleteRule = (rule: AlertRule) => {
    const clientRevision = deleteRule(scope, rule.id);
    if (
      clientRevision !== undefined &&
      isRemoteAlertsEligible({
        remoteConfig,
        preferences,
        platform: detectPerpsPlatform()
      })
    ) {
      void sharedAlertsApiClient
        .deleteRule(
          { remoteConfig, preferences, resolveCurrentPreferences: () => useAlertsStore.getState().preferences },
          rule.remoteRuleId ?? rule.id,
          clientRevision
        )
        .catch(() => false);
    }
  };

  const handleSnoozeToggle = (rule: AlertRule, currentlySnoozed: boolean) => {
    if (currentlySnoozed) {
      unsnoozeRule(scope, rule.id);
    } else {
      snoozeRule(scope, rule.id);
    }
    if (
      isRemoteAlertsEligible({
        remoteConfig,
        preferences,
        platform: detectPerpsPlatform()
      })
    ) {
      const updatedRule = useAlertsStore.getState().rulesByScope[scope]?.find(item => item.id === rule.id);
      void sharedAlertsApiClient
        .snoozeRule(
          { remoteConfig, preferences, resolveCurrentPreferences: () => useAlertsStore.getState().preferences },
          rule.remoteRuleId ?? rule.id,
          currentlySnoozed ? 0 : 24 * 60 * 60 * 1000,
          updatedRule?.clientRevision
        )
        .catch(() => false);
    }
  };

  const openQuickDrawerDeferred = (target: QuickAlertTarget) => {
    if (openTimerRef.current) clearTimeout(openTimerRef.current);
    setEditingRule(null);
    setSelectedTarget(target);
    openTimerRef.current = setTimeout(() => {
      setDrawerOpen(true);
    }, 50);
  };

  const handleSelectTarget = (target: QuickAlertTarget) => {
    openQuickDrawerDeferred(target);
  };

  return (
    <div className="flex flex-col gap-3" data-testid="alerts-rules-tab">
      <div className="flex items-center justify-between gap-2">
        <div className="text-caption text-muted tabular-nums">
          {t('alertsRulesActiveSummary', {
            active: rules.filter(r => r.status === 'active').length,
            total: rules.length
          })}
        </div>
        <Button
          variant={ButtonVariant.Primary}
          size="sm"
          iconLeft={IconName.Add}
          title={t('alertsAddRuleCta')}
          data-testid="alerts-add-rule-btn"
          onClick={() => setPickerOpen(true)}
        />
      </div>

      {showPerps && perpsHasExposure && (
        <Card
          surface="fill"
          padding="none"
          data-testid="alerts-perps-guardrails-card"
          className="flex items-center justify-between gap-3 p-3.5 border border-hairline"
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <Pill size="xs" tone="neutral">
                {t('alertsCategoryPerps')}
              </Pill>
            </div>
            <div className="mt-1 text-body-sm font-semibold text-ink">
              {t('alertsMarginGuardrailTitle', {
                caution: PERPS_CAUTION_DISTANCE_PCT,
                urgent: PERPS_URGENT_DISTANCE_PCT
              })}
            </div>
          </div>
          <Toggle
            checked={preferences.categories.perps}
            onCheckedChange={checked => setPreferences({ categories: { perps: checked } })}
            aria-label={t('alertsCategoryPerps')}
            data-testid="alerts-guardrail-perps-toggle"
          />
        </Card>
      )}

      {rules.length === 0 ? (
        <EmptyState
          icon={IconName.BellRing}
          title={t('alertsRulesEmptyTitle')}
          description={t('alertsRulesEmptyDesc')}
          data-testid="alerts-rules-empty"
          secondaryAction={{
            label: t('alertsAddRuleCta'),
            onClick: () => setPickerOpen(true),
            'data-testid': 'alerts-rules-empty-add-btn'
          }}
        />
      ) : (
        <div className="flex flex-col gap-2">
          {rules.map(rule => {
            const isSnoozed = typeof rule.snoozedUntilMs === 'number' && rule.snoozedUntilMs > nowMs;
            const statusTone = getRuleStatusTone(rule.status, isSnoozed);
            const statusLabel = isSnoozed
              ? t('alertsStatusSnoozed')
              : rule.status === 'active'
                ? t('alertsStatusActive')
                : rule.status === 'paused'
                  ? t('alertsStatusPaused')
                  : rule.status === 'triggered'
                    ? t('alertsStatusTriggered')
                    : t('alertsStatusExpired');
            const editTarget = buildEditTargetForRule(rule, t('predictionsYes'), t('predictionsNo'));

            return (
              <Card
                key={rule.id}
                surface="fill"
                padding="none"
                data-testid={`alert-rule-row-${rule.id}`}
                className="flex flex-col gap-2.5 p-3.5 border border-hairline"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-row-title font-semibold text-ink">{formatAlertRuleTitle(rule, t)}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <Pill size="xs" tone={statusTone}>
                        {statusLabel}
                      </Pill>
                      {rule.remoteRuleId && (
                        <Pill size="xs" tone="neutral">
                          {t('alertsRemoteBadge')}
                        </Pill>
                      )}
                    </div>
                  </div>
                  <Toggle
                    checked={rule.status === 'active'}
                    onCheckedChange={() => toggleAlertRuleStatus(scope, rule, { remoteConfig, preferences })}
                    aria-label={t('alertsToggleRuleAria')}
                    data-testid={`alert-rule-toggle-${rule.id}`}
                  />
                </div>

                <div className="flex items-center justify-between gap-2 pt-1 border-t border-hairline/60">
                  <div className="flex items-center gap-3">
                    <TextAction
                      data-testid={`alert-rule-snooze-${rule.id}`}
                      onClick={() => handleSnoozeToggle(rule, isSnoozed)}
                    >
                      {isSnoozed ? t('alertsUnsnooze') : t('alertsSnooze24h')}
                    </TextAction>
                    {editTarget && (
                      <TextAction
                        data-testid={`alert-rule-edit-${rule.id}`}
                        onClick={() => {
                          setEditingRule(rule);
                          setSelectedTarget(editTarget);
                          setDrawerOpen(true);
                        }}
                      >
                        {t('alertsEditRule')}
                      </TextAction>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => handleDeleteRule(rule)}
                    aria-label={t('alertsDeleteRuleAria')}
                    data-testid={`alert-rule-delete-${rule.id}`}
                    className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-full px-2.5 text-caption font-medium text-negative-ink hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
                  >
                    <Icon name={IconName.Bin} size="xs" />
                    <span>{t('alertsDelete')}</span>
                  </button>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      <AlertAssetPickerDrawer open={pickerOpen} onOpenChange={setPickerOpen} onSelectTarget={handleSelectTarget} />

      {selectedTarget && (
        <QuickAlertDrawer
          open={drawerOpen}
          onOpenChange={next => {
            setDrawerOpen(next);
            if (!next) setEditingRule(null);
          }}
          target={selectedTarget}
          editingRule={editingRule}
        />
      )}
    </div>
  );
};
