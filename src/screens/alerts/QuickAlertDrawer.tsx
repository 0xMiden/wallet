import React, { FC, useEffect, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { normalizeDecimalInput } from 'components/AmountInput';
import {
  Button,
  ButtonVariant,
  Card,
  Notice,
  Pill,
  SegmentedControl,
  TextAction,
  TextField,
  Toggle
} from 'components/ui';
import { isRemoteAlertsEligible, sharedAlertsApiClient } from 'lib/alerts/api-client';
import { type AddAlertRuleInput, buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import type { AlertRule, AlertRuleKind } from 'lib/alerts/types';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { detectPerpsPlatform } from 'lib/remote-config/availability';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

import { formatAlertRuleTitle, formatRulePriceDisplay } from './alert-formatting';
import {
  type AlertPermissionStatus,
  getAlertNotificationPermission,
  requestAlertNotificationPermission
} from './platform-permissions';
import { toggleAlertRuleStatus } from './rule-remote-actions';

export type QuickAlertTarget =
  | {
      kind: 'spot';
      symbol: string;
      tokenId?: string;
      currentPrice?: number;
      displayName?: string;
    }
  | {
      kind: 'perps';
      coin: string;
      currentPrice?: number;
    }
  | {
      kind: 'prediction';
      outcomeId: number;
      eventId?: number;
      title: string;
      side: 0 | 1;
      sideLabel: string;
      currentProbability?: number;
    };

export interface QuickAlertDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: QuickAlertTarget;
  editingRule?: AlertRule | null;
}

function matchesTargetRule(rule: AlertRule, target: QuickAlertTarget, predictionSide: 0 | 1): boolean {
  if (target.kind === 'spot') {
    if (rule.kind === 'spot_price_target' || rule.kind === 'spot_pct_move_24h') {
      if (target.tokenId && rule.params.tokenId) {
        return rule.params.tokenId === target.tokenId;
      }
      return rule.params.symbol.toUpperCase() === target.symbol.toUpperCase();
    }
    return false;
  }
  if (target.kind === 'perps') {
    return (
      (rule.kind === 'perps_price_target' || rule.kind === 'perps_pct_move_24h') &&
      rule.params.coin.toUpperCase() === target.coin.toUpperCase()
    );
  }
  return (
    rule.kind === 'prediction_odds_target' &&
    rule.params.outcomeId === target.outcomeId &&
    rule.params.side === predictionSide
  );
}

function defaultPriceInput(currentPrice: number | undefined, pctOffset: number): string {
  if (!currentPrice || !Number.isFinite(currentPrice) || currentPrice <= 0) return '';
  const next = currentPrice * (1 + pctOffset / 100);
  if (next >= 1000) return next.toFixed(2);
  if (next >= 1) return Number(next.toPrecision(5)).toString();
  return Number(next.toPrecision(4)).toString();
}

/**
 * Rewrites single-separator comma input to dot-decimal form on change so the displayed value matches
 * what `parseDecimalInput` parses (matching `AmountInput` and `DepositAmountView`). Mixed `.` and
 * `,` strings stay untouched so validation rejects them.
 */
function normalizeDisplayDecimalInput(value: string): string {
  return value.includes('.') && value.includes(',') ? value : normalizeDecimalInput(value);
}

/**
 * A typed threshold as a number. A decimal keypad on a comma-decimal locale types `,` for the
 * point. Mixed `.` and `,` are rejected rather than dropping commas; a bare `1,000` remains
 * ambiguous without locale detection (same limitation as `AmountInput`).
 */
function parseDecimalInput(value: string): number {
  if (value.includes('.') && value.includes(',')) return Number.NaN;
  return Number(normalizeDecimalInput(value));
}

const DOLLAR_PREFIX = '$';
const PERCENT_SUFFIX = '%';

function clampPctPoints(value: number): number {
  return Math.min(99, Math.max(1, Math.round(value)));
}

export const QuickAlertDrawer: FC<QuickAlertDrawerProps> = ({ open, onOpenChange, target, editingRule }) => {
  const { t } = useTranslation();
  const network = getEffectiveNetworkName();
  const accountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? null);
  const scope = buildAlertScopeKey(accountPublicKey, network);
  const remoteConfig = useBridgeConfigSnapshot();

  const rulesByScope = useAlertsStore(s => s.rulesByScope);
  const preferences = useAlertsStore(s => s.preferences);
  const addRule = useAlertsStore(s => s.addRule);
  const updateRule = useAlertsStore(s => s.updateRule);
  const setRearmed = useAlertsStore(s => s.setRearmed);
  const snoozeRule = useAlertsStore(s => s.snoozeRule);
  const deleteRule = useAlertsStore(s => s.deleteRule);

  const [hasOpened, setHasOpened] = useState(open);
  useEffect(() => {
    if (open && !hasOpened) setHasOpened(true);
  }, [hasOpened, open]);

  const [predictionSide, setPredictionSide] = useState<0 | 1>(target.kind === 'prediction' ? target.side : 0);
  const [ruleMode, setRuleMode] = useState<'target' | 'pct'>('target');
  const [direction, setDirection] = useState<'above' | 'below'>('above');
  const [pctDirection, setPctDirection] = useState<'either' | 'up' | 'down'>('either');
  const [targetInput, setTargetInput] = useState('');
  const [pctInput, setPctInput] = useState('5');
  const [repeat, setRepeat] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [permissionStatus, setPermissionStatus] = useState<AlertPermissionStatus>('prompt');
  const [showPermissionPrimer, setShowPermissionPrimer] = useState(false);

  const effectivePredictionProb = useMemo(() => {
    if (target.kind !== 'prediction' || typeof target.currentProbability !== 'number') return undefined;
    if (!Number.isFinite(target.currentProbability)) return undefined;
    return predictionSide === target.side
      ? target.currentProbability
      : Math.max(0.01, Math.min(0.99, 1 - target.currentProbability));
  }, [predictionSide, target]);

  const activeSideLabel =
    target.kind === 'prediction'
      ? predictionSide === target.side
        ? target.sideLabel
        : predictionSide === 0
          ? t('predictionsYes')
          : t('predictionsNo')
      : '';

  const existingRules = useMemo(
    () => (rulesByScope[scope] ?? []).filter(r => matchesTargetRule(r, target, predictionSide)),
    [predictionSide, rulesByScope, scope, target]
  );

  const targetKey =
    target.kind === 'spot'
      ? `spot:${target.tokenId ?? target.symbol}`
      : target.kind === 'perps'
        ? `perps:${target.coin}`
        : `pred:${target.outcomeId}:${target.side}`;

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    setShowPermissionPrimer(false);

    if (editingRule) {
      if (editingRule.kind === 'spot_price_target' || editingRule.kind === 'perps_price_target') {
        setPredictionSide(0);
        setRuleMode('target');
        setDirection(editingRule.params.direction);
        setPctDirection('either');
        setTargetInput(editingRule.params.targetPrice);
        setPctInput('5');
        setRepeat(Boolean(editingRule.params.repeat));
      } else if (editingRule.kind === 'spot_pct_move_24h' || editingRule.kind === 'perps_pct_move_24h') {
        setPredictionSide(0);
        setRuleMode('pct');
        setDirection('above');
        setPctDirection(editingRule.params.direction);
        setPctInput(String(editingRule.params.thresholdPct));
        setTargetInput('');
        setRepeat(false);
      } else if (editingRule.kind === 'prediction_odds_target') {
        setPredictionSide(editingRule.params.side);
        setRuleMode('target');
        setDirection(editingRule.params.direction);
        setPctDirection('either');
        const rawProb = Number(editingRule.params.targetProbability);
        const percent = rawProb <= 1 ? rawProb * 100 : rawProb;
        const pctVal = Number.isFinite(percent) ? Math.min(99, Math.max(1, percent)) : 60;
        setTargetInput(String(Number(pctVal.toFixed(2))));
        setPctInput('5');
        setRepeat(Boolean(editingRule.params.repeat));
      }
    } else {
      const initSide: 0 | 1 = target.kind === 'prediction' ? target.side : 0;
      setPredictionSide(initSide);
      setRuleMode('target');
      setDirection('above');
      setPctDirection('either');
      setRepeat(false);

      if (target.kind === 'prediction') {
        const basePct =
          typeof target.currentProbability === 'number' && Number.isFinite(target.currentProbability)
            ? clampPctPoints(target.currentProbability * 100 + 5)
            : 60;
        setTargetInput(String(basePct));
      } else {
        setTargetInput(defaultPriceInput(target.currentPrice, 5));
      }
      setPctInput('5');
    }

    let mounted = true;
    void getAlertNotificationPermission().then(status => {
      if (mounted) setPermissionStatus(status);
    });
    return () => {
      mounted = false;
    };
    // Re-seed form fields whenever opened, target changes, or edited rule changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, targetKey, editingRule?.id]);

  const title =
    target.kind === 'spot'
      ? t('alertsQuickTitlePrice', { asset: target.symbol.toUpperCase() })
      : target.kind === 'perps'
        ? t('alertsQuickTitlePrice', { asset: `${target.coin.trim()}-USD` })
        : t('alertsQuickTitleOdds', { side: activeSideLabel });

  const handlePredictionSideChange = (nextSide: '0' | '1') => {
    if (target.kind !== 'prediction') return;
    const numSide: 0 | 1 = nextSide === '1' ? 1 : 0;
    setPredictionSide(numSide);
    setErrorMsg(null);
    if (typeof target.currentProbability === 'number' && Number.isFinite(target.currentProbability)) {
      const prob = numSide === target.side ? target.currentProbability : 1 - target.currentProbability;
      setTargetInput(String(clampPctPoints(prob * 100 + (direction === 'above' ? 5 : -5))));
    }
  };

  const handlePricePreset = (pctOffset: number) => {
    setErrorMsg(null);
    setDirection(pctOffset >= 0 ? 'above' : 'below');
    if (target.kind === 'prediction') {
      const cur =
        typeof effectivePredictionProb === 'number' && Number.isFinite(effectivePredictionProb)
          ? effectivePredictionProb * 100
          : 50;
      setTargetInput(String(clampPctPoints(cur + pctOffset)));
      return;
    }
    setTargetInput(defaultPriceInput(target.currentPrice, pctOffset));
  };

  const handleTargetInputChange = (val: string) => {
    const next = normalizeDisplayDecimalInput(val);
    setErrorMsg(null);
    setTargetInput(next);
    const num = parseDecimalInput(next);
    if (!Number.isFinite(num) || num <= 0) return;
    if (target.kind === 'prediction') {
      if (typeof effectivePredictionProb === 'number' && Number.isFinite(effectivePredictionProb)) {
        setDirection(num / 100 >= effectivePredictionProb ? 'above' : 'below');
      }
    } else if (
      typeof target.currentPrice === 'number' &&
      Number.isFinite(target.currentPrice) &&
      target.currentPrice > 0
    ) {
      setDirection(num >= target.currentPrice ? 'above' : 'below');
    }
  };

  const handleSnoozeRule = (rule: AlertRule) => {
    snoozeRule(scope, rule.id);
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
          24 * 60 * 60 * 1000,
          updatedRule?.clientRevision
        )
        .catch(() => false);
    }
  };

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

  const commitRule = <K extends AlertRuleKind>(input: AddAlertRuleInput<K>) => {
    if (editingRule) {
      updateRule(scope, editingRule.id, {
        kind: input.kind,
        category: input.category,
        params: input.params,
        cooldownSec: input.cooldownSec ?? 0,
        status: 'active',
        snoozedUntilMs: undefined,
        updatedAt: Date.now()
      } as Partial<AlertRule>);
      setRearmed(editingRule.id, true);
      return;
    }
    addRule(input);
  };

  const handleSave = () => {
    setErrorMsg(null);

    if (target.kind !== 'prediction' && ruleMode === 'pct') {
      const pct = parseDecimalInput(pctInput);
      if (!Number.isFinite(pct) || pct < 0.5 || pct > 500) {
        setErrorMsg(t('alertsValidationInvalidPct'));
        return;
      }

      if (target.kind === 'spot') {
        commitRule({
          kind: 'spot_pct_move_24h',
          category: 'prices',
          network,
          accountPublicKey: accountPublicKey ?? undefined,
          cooldownSec: 1800,
          params: {
            symbol: target.symbol.toUpperCase(),
            tokenId: target.tokenId,
            thresholdPct: pct,
            direction: pctDirection
          }
        });
      } else {
        commitRule({
          kind: 'perps_pct_move_24h',
          category: 'perps',
          network,
          accountPublicKey: accountPublicKey ?? undefined,
          cooldownSec: 1800,
          params: {
            coin: target.coin.trim(),
            thresholdPct: pct,
            direction: pctDirection
          }
        });
      }
    } else if (target.kind === 'prediction') {
      const pctNum = parseDecimalInput(targetInput);
      if (!Number.isFinite(pctNum) || pctNum < 1 || pctNum > 99) {
        setErrorMsg(t('alertsValidationInvalidOdds'));
        return;
      }
      commitRule({
        kind: 'prediction_odds_target',
        category: 'predictions',
        network,
        accountPublicKey: accountPublicKey ?? undefined,
        cooldownSec: repeat ? 300 : 0,
        params: {
          venue: 'hyperliquid-hip4',
          outcomeId: target.outcomeId,
          eventId: target.eventId,
          title: target.title,
          side: predictionSide,
          direction,
          targetProbability: (pctNum / 100).toFixed(4),
          repeat
        }
      });
    } else {
      const targetPriceNum = parseDecimalInput(targetInput);
      if (!Number.isFinite(targetPriceNum) || targetPriceNum <= 0) {
        setErrorMsg(t('alertsValidationInvalidPrice'));
        return;
      }
      if (target.kind === 'spot') {
        commitRule({
          kind: 'spot_price_target',
          category: 'prices',
          network,
          accountPublicKey: accountPublicKey ?? undefined,
          cooldownSec: repeat ? 300 : 0,
          params: {
            symbol: target.symbol.toUpperCase(),
            tokenId: target.tokenId,
            direction,
            targetPrice: targetPriceNum.toString(),
            repeat
          }
        });
      } else {
        const priceBasis = editingRule?.kind === 'perps_price_target' ? editingRule.params.priceBasis : 'mark';
        commitRule({
          kind: 'perps_price_target',
          category: 'perps',
          network,
          accountPublicKey: accountPublicKey ?? undefined,
          cooldownSec: repeat ? 300 : 0,
          params: {
            coin: target.coin.trim(),
            direction,
            targetPrice: targetPriceNum.toString(),
            ...(priceBasis === undefined ? {} : { priceBasis }),
            repeat
          }
        });
      }
    }

    if (permissionStatus === 'prompt') {
      setShowPermissionPrimer(true);
      return;
    }

    onOpenChange(false);
  };

  const handleEnableOsPush = async () => {
    const next = await requestAlertNotificationPermission(remoteConfig);
    setPermissionStatus(next);
    setShowPermissionPrimer(false);
    onOpenChange(false);
  };

  const modeItems = useMemo(
    () => [
      { id: 'target' as const, label: t('alertsModePriceTarget') },
      { id: 'pct' as const, label: t('alertsModePctMove') }
    ],
    [t]
  );

  const directionItems = useMemo(
    () => [
      { id: 'above' as const, label: t('alertsDirectionAbove') },
      { id: 'below' as const, label: t('alertsDirectionBelow') }
    ],
    [t]
  );

  const pctDirectionItems = useMemo(
    () => [
      { id: 'either' as const, label: t('alertsPctDirectionEither') },
      { id: 'up' as const, label: t('alertsPctDirectionUp') },
      { id: 'down' as const, label: t('alertsPctDirectionDown') }
    ],
    [t]
  );

  const sideItems = useMemo(
    () => [
      { id: '0' as const, label: t('predictionsYes') },
      { id: '1' as const, label: t('predictionsNo') }
    ],
    [t]
  );

  const presetValues = target.kind === 'prediction' ? [-15, -5, 5, 15] : [-10, -5, 5, 10];

  const liveDeltaHint = useMemo(() => {
    const num = parseDecimalInput(targetInput);
    if (!Number.isFinite(num) || num <= 0) return undefined;
    if (target.kind === 'prediction' && typeof effectivePredictionProb === 'number') {
      const diffPts = Math.round(num - effectivePredictionProb * 100);
      const signed = diffPts >= 0 ? `+${diffPts}` : `${diffPts}`;
      return t('alertsDeltaPtsHint', { pts: signed });
    }
    if (target.kind !== 'prediction' && typeof target.currentPrice === 'number' && target.currentPrice > 0) {
      const diffPct = ((num - target.currentPrice) / target.currentPrice) * 100;
      const signed = `${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(1)}%`;
      return t('alertsDeltaPctHint', { pct: signed });
    }
    return undefined;
  }, [effectivePredictionProb, t, target, targetInput]);

  if (!open && !hasOpened) return null;

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="quick-alert">
      <DrawerContent data-testid="quick-alert-drawer">
        <DrawerHeader>
          <DrawerTitle>{title}</DrawerTitle>
        </DrawerHeader>

        <div className="flex flex-col gap-4 px-4 pb-6 max-h-[75vh] overflow-y-auto">
          {showPermissionPrimer ? (
            <div className="flex flex-col gap-3" data-testid="quick-alert-permission-primer">
              <Notice tone="positive" role="status" title={t('alertsRuleSavedTitle')}>
                {t('alertsPermissionPrimerBody')}
              </Notice>
              <Button
                variant={ButtonVariant.Primary}
                size="lg"
                title={t('alertsEnableOsNotifications')}
                data-testid="quick-alert-enable-os-btn"
                onClick={handleEnableOsPush}
              />
              <Button
                variant={ButtonVariant.Secondary}
                size="lg"
                title={t('alertsDone')}
                data-testid="quick-alert-skip-os-btn"
                onClick={() => onOpenChange(false)}
              />
            </div>
          ) : (
            <>
              {permissionStatus === 'denied' && (
                <Notice
                  tone="caution"
                  role="alert"
                  errorId="alertsPermissionDeniedTitle"
                  data-testid="quick-alert-denied-notice"
                  title={t('alertsPermissionDeniedTitle')}
                >
                  {t('alertsPermissionDeniedInlineBody')}
                </Notice>
              )}

              {target.kind === 'prediction' && (
                <SegmentedControl
                  items={sideItems}
                  value={predictionSide === 1 ? '1' : '0'}
                  onChange={handlePredictionSideChange}
                  size="sm"
                  layout="fill"
                  aria-label={t('alertsPredictionSideAria')}
                />
              )}

              {target.kind !== 'prediction' && typeof target.currentPrice === 'number' && target.currentPrice > 0 && (
                <div className="flex items-center justify-between text-caption text-muted">
                  <span>{t('alertsCurrentPriceLabel')}</span>
                  <span className="font-semibold text-ink tabular-nums">
                    {`$${formatRulePriceDisplay(target.currentPrice)}`}
                  </span>
                </div>
              )}

              {target.kind === 'prediction' &&
                typeof effectivePredictionProb === 'number' &&
                Number.isFinite(effectivePredictionProb) && (
                  <div className="flex items-center justify-between text-caption text-muted">
                    <span>{t('alertsCurrentOddsLabel', { side: activeSideLabel })}</span>
                    <span className="font-semibold text-ink tabular-nums">
                      {`${Math.round(effectivePredictionProb * 100)}%`}
                    </span>
                  </div>
                )}

              {target.kind !== 'prediction' && (
                <SegmentedControl
                  items={modeItems}
                  value={ruleMode}
                  onChange={v => {
                    setErrorMsg(null);
                    setRuleMode(v);
                  }}
                  size="sm"
                  layout="fill"
                  aria-label={t('alertsRuleTypeAria')}
                />
              )}

              {ruleMode === 'target' ? (
                <>
                  <SegmentedControl
                    items={directionItems}
                    value={direction}
                    onChange={v => {
                      setErrorMsg(null);
                      setDirection(v);
                    }}
                    size="sm"
                    layout="fill"
                    aria-label={t('alertsDirectionAria')}
                  />

                  <TextField
                    label={
                      target.kind === 'prediction' ? t('alertsTargetProbabilityLabel') : t('alertsTargetPriceLabel')
                    }
                    placeholder={
                      target.kind === 'prediction'
                        ? t('alertsTargetProbabilityPlaceholder')
                        : t('alertsTargetPricePlaceholder')
                    }
                    leading={target.kind !== 'prediction' ? <span aria-hidden="true">{DOLLAR_PREFIX}</span> : undefined}
                    trailing={
                      target.kind === 'prediction' ? (
                        <span aria-hidden="true" className="text-caption text-muted">
                          {PERCENT_SUFFIX}
                        </span>
                      ) : undefined
                    }
                    hint={!errorMsg ? liveDeltaHint : undefined}
                    inputMode="decimal"
                    value={targetInput}
                    onChange={e => handleTargetInputChange(e.target.value)}
                    error={errorMsg ?? undefined}
                    errorId={
                      target.kind === 'prediction' ? 'alertsValidationInvalidOdds' : 'alertsValidationInvalidPrice'
                    }
                    data-testid="quick-alert-target-input"
                  />

                  {(target.kind === 'prediction' ||
                    (typeof target.currentPrice === 'number' && target.currentPrice > 0)) && (
                    <div className="flex flex-wrap gap-1.5" data-testid="quick-alert-presets">
                      {presetValues.map(offset => {
                        const expectedValue =
                          target.kind === 'prediction'
                            ? String(
                                clampPctPoints(
                                  (typeof effectivePredictionProb === 'number' ? effectivePredictionProb : 0.5) * 100 +
                                    offset
                                )
                              )
                            : defaultPriceInput(target.currentPrice, offset);
                        const isSelected = Boolean(expectedValue && targetInput === expectedValue);
                        const label =
                          target.kind === 'prediction'
                            ? offset > 0
                              ? t('alertsPresetPlusPts', { pts: offset })
                              : t('alertsPresetMinusPts', { pts: Math.abs(offset) })
                            : offset > 0
                              ? `+${offset}%`
                              : `${offset}%`;
                        return (
                          <Pill
                            key={offset}
                            size="md"
                            selected={isSelected}
                            tone={isSelected ? 'selected' : 'neutral'}
                            onClick={() => handlePricePreset(offset)}
                            data-testid={`quick-alert-preset-${offset}`}
                          >
                            {label}
                          </Pill>
                        );
                      })}
                    </div>
                  )}

                  <div className="flex items-center justify-between rounded-2xl bg-fill px-3.5 py-3">
                    <div className="min-w-0 pr-3">
                      <div className="text-body-sm font-semibold text-ink">{t('alertsRepeatLabel')}</div>
                      <div className="text-caption text-muted">{t('alertsRepeatHint')}</div>
                    </div>
                    <Toggle
                      checked={repeat}
                      onCheckedChange={setRepeat}
                      aria-label={t('alertsRepeatLabel')}
                      data-testid="quick-alert-repeat-toggle"
                    />
                  </div>
                </>
              ) : (
                <>
                  <SegmentedControl
                    items={pctDirectionItems}
                    value={pctDirection}
                    onChange={setPctDirection}
                    size="sm"
                    layout="fill"
                    aria-label={t('alertsDirectionAria')}
                  />

                  <TextField
                    label={t('alertsPctThresholdLabel')}
                    placeholder={t('alertsPctThresholdPlaceholder')}
                    trailing={
                      <span aria-hidden="true" className="text-caption text-muted">
                        {PERCENT_SUFFIX}
                      </span>
                    }
                    inputMode="decimal"
                    value={pctInput}
                    onChange={e => {
                      setErrorMsg(null);
                      setPctInput(normalizeDisplayDecimalInput(e.target.value));
                    }}
                    error={errorMsg ?? undefined}
                    errorId="alertsValidationInvalidPct"
                    data-testid="quick-alert-pct-input"
                  />

                  <div className="flex flex-wrap gap-1.5">
                    {['5', '10', '15'].map(preset => {
                      const isSelected = pctInput === preset;
                      return (
                        <Pill
                          key={preset}
                          size="md"
                          selected={isSelected}
                          tone={isSelected ? 'selected' : 'neutral'}
                          onClick={() => {
                            setErrorMsg(null);
                            setPctInput(preset);
                          }}
                          data-testid={`quick-alert-pct-preset-${preset}`}
                        >
                          {`${preset}%`}
                        </Pill>
                      );
                    })}
                  </div>
                </>
              )}

              <Button
                variant={ButtonVariant.Primary}
                size="lg"
                title={editingRule ? t('alertsSaveChangesCta') : t('alertsCreateCta')}
                data-testid="quick-alert-save-btn"
                onClick={handleSave}
              />

              {existingRules.length > 0 && (
                <div className="flex flex-col gap-2 pt-2 border-t border-hairline" data-testid="quick-alert-existing">
                  <div className="text-caption font-semibold text-muted">{t('alertsExistingForTarget')}</div>
                  {existingRules.map(rule => {
                    const isActive = rule.status === 'active';
                    return (
                      <Card
                        key={rule.id}
                        surface="fill"
                        padding="none"
                        className="flex items-center justify-between gap-2 p-3"
                        data-testid={`quick-alert-rule-${rule.id}`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-body-sm font-semibold text-ink">
                            {formatAlertRuleTitle(rule, t)}
                          </div>
                          <div className="text-badge text-muted">
                            {rule.status === 'active'
                              ? t('alertsStatusActive')
                              : rule.status === 'paused'
                                ? t('alertsStatusPaused')
                                : rule.status === 'triggered'
                                  ? t('alertsStatusTriggered')
                                  : t('alertsStatusExpired')}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <TextAction onClick={() => handleSnoozeRule(rule)}>{t('alertsSnooze24h')}</TextAction>
                          <Toggle
                            checked={isActive}
                            onCheckedChange={() => toggleAlertRuleStatus(scope, rule, { remoteConfig, preferences })}
                            aria-label={t('alertsToggleRuleAria')}
                          />
                          <button
                            type="button"
                            onClick={() => handleDeleteRule(rule)}
                            aria-label={t('alertsDeleteRuleAria')}
                            data-testid={`quick-alert-delete-${rule.id}`}
                            className="flex size-11 items-center justify-center rounded-full text-muted hover:bg-fill-pressed hover:text-negative-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
                          >
                            <Icon name={IconName.Bin} size="xs" />
                          </button>
                        </div>
                      </Card>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  );
};
