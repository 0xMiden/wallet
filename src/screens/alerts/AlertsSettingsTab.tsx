import React, { FC, useEffect, useMemo, useRef, useState } from 'react';

import classNames from 'clsx';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant, Card, Notice, Pill, SectionHeader, SubPageLayout, Toggle } from 'components/ui';
import { isRemoteAlertsEligible, resolveAlertsApiUrl, sharedAlertsApiClient } from 'lib/alerts/api-client';
import { dispatchAlertEvent } from 'lib/alerts/dispatcher';
import { useAlertsStore } from 'lib/alerts/store';
import type { AlertCategory, AlertPrivacyMode } from 'lib/alerts/types';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { usePerpsStore } from 'lib/perps/store';
import { usePredictionsStore } from 'lib/predictions/store';
import { detectPerpsPlatform } from 'lib/remote-config/availability';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import {
  type AlertPermissionStatus,
  getAlertNotificationPermission,
  requestAlertNotificationPermission
} from './platform-permissions';
import { useVenueVisibility } from './venue-visibility';

function minutesToTimeInput(mins: number): string {
  const safe = Math.max(0, Math.min(1439, Math.round(mins)));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function timeInputToMinutes(val: string, fallback: number): number {
  const match = /^(\d{2}):(\d{2})$/.exec(val);
  if (!match) return fallback;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (!Number.isFinite(h) || !Number.isFinite(m) || h > 23 || m > 59) return fallback;
  return h * 60 + m;
}

const FOCUS_MUTE_PRESETS: Array<{ id: string; ms: number | null; labelKey: string }> = [
  { id: 'off', ms: null, labelKey: 'alertsFocusOff' },
  { id: '1h', ms: 60 * 60 * 1000, labelKey: 'alertsFocus1h' },
  { id: '4h', ms: 4 * 60 * 60 * 1000, labelKey: 'alertsFocus4h' },
  { id: '8h', ms: 8 * 60 * 60 * 1000, labelKey: 'alertsFocus8h' },
  { id: '24h', ms: 24 * 60 * 60 * 1000, labelKey: 'alertsFocus24h' }
];

const PRIVACY_OPTIONS: ReadonlyArray<{
  id: AlertPrivacyMode;
  titleKey: string;
  descKey: string;
  icon: IconName;
}> = [
  {
    id: 'private',
    titleKey: 'alertsPrivacyPrivateTitle',
    descKey: 'alertsPrivacyPrivateDesc',
    icon: IconName.LockFilled
  },
  {
    id: 'rich',
    titleKey: 'alertsPrivacyRichTitle',
    descKey: 'alertsPrivacyRichDesc',
    icon: IconName.BellRing
  }
];

const CATEGORY_OPTIONS: ReadonlyArray<{ id: AlertCategory; labelKey: string }> = [
  { id: 'prices', labelKey: 'alertsCategoryPrices' },
  { id: 'perps', labelKey: 'alertsCategoryPerps' },
  { id: 'predictions', labelKey: 'alertsCategoryPredictions' },
  { id: 'wallet', labelKey: 'alertsCategoryWallet' }
];

function resolveActiveFocusPresetId(focusMuteUntilMs: number | null, nowMs: number): string {
  if (typeof focusMuteUntilMs !== 'number' || focusMuteUntilMs <= nowMs) return 'off';
  const remainingMs = focusMuteUntilMs - nowMs;
  for (const preset of FOCUS_MUTE_PRESETS) {
    if (preset.ms !== null && remainingMs <= preset.ms + 60_000) {
      return preset.id;
    }
  }
  return '24h';
}

export const AlertsSettingsTab: FC = () => {
  const { t } = useTranslation();
  const network = getEffectiveNetworkName();
  const accountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? null);
  const remoteConfig = useBridgeConfigSnapshot();
  const platform = detectPerpsPlatform();
  const perpsHasExposure = usePerpsStore(s => s.hasAnyExposure);
  const predictionsHasExposure = usePredictionsStore(s => s.hasAnyExposure);
  const { showPerps, showPredictions } = useVenueVisibility(perpsHasExposure, predictionsHasExposure);

  const preferences = useAlertsStore(s => s.preferences);
  const setPreferences = useAlertsStore(s => s.setPreferences);
  const setFocusMute = useAlertsStore(s => s.setFocusMute);

  const [permissionStatus, setPermissionStatus] = useState<AlertPermissionStatus>('prompt');
  const [testFeedback, setTestFeedback] = useState<'none' | 'sent' | 'suppressed'>('none');
  const [testPushFeedback, setTestPushFeedback] = useState<'accepted' | 'failed' | null>(null);
  const privacyRefs = useRef<Record<AlertPrivacyMode, HTMLButtonElement | null>>({
    private: null,
    rich: null
  });

  const remoteServiceUrl = resolveAlertsApiUrl(remoteConfig, platform);
  const remoteAvailable = remoteServiceUrl !== null;

  useEffect(() => {
    let mounted = true;
    void getAlertNotificationPermission().then(status => {
      if (mounted) setPermissionStatus(status);
    });
    return () => {
      mounted = false;
    };
  }, []);

  const visibleCategories = useMemo(
    () =>
      CATEGORY_OPTIONS.filter(cat => {
        if (cat.id === 'perps') return showPerps;
        if (cat.id === 'predictions') return showPredictions;
        return true;
      }),
    [showPerps, showPredictions]
  );

  const handleRequestPermission = async () => {
    const next = await requestAlertNotificationPermission(remoteConfig);
    setPermissionStatus(next);
  };

  const handleCategoryToggle = (cat: AlertCategory, checked: boolean) => {
    setPreferences({ categories: { [cat]: checked } });
  };

  const handlePrivacySelect = (mode: AlertPrivacyMode) => {
    setPreferences({ privacyMode: mode });
  };

  const handlePrivacyKeyDown = (event: React.KeyboardEvent, index: number) => {
    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'ArrowLeft'
    ) {
      return;
    }
    event.preventDefault();
    const delta = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
    const nextIndex = (index + delta + PRIVACY_OPTIONS.length) % PRIVACY_OPTIONS.length;
    const nextMode = PRIVACY_OPTIONS[nextIndex]!.id;
    handlePrivacySelect(nextMode);
    privacyRefs.current[nextMode]?.focus();
  };

  const handleSendTest = async () => {
    setTestFeedback('none');
    setTestPushFeedback(null);
    const isRich = preferences.privacyMode === 'rich';
    const firstEnabledCategory = visibleCategories.find(c => preferences.categories[c.id])?.id ?? 'wallet';

    const result = await dispatchAlertEvent({
      entityKey: `test:${accountPublicKey ?? 'anon'}`,
      dedupKey: `test:${Date.now()}`,
      kind: 'test_push',
      category: firstEnabledCategory,
      severity: 'normal',
      accountPublicKey: accountPublicKey ?? undefined,
      network,
      redactedTitle: t('alertsTestRedactedTitle'),
      redactedBody: t('alertsTestRedactedBody'),
      detailedTitle: isRich ? t('alertsPreviewRichTitle') : t('alertsTestDetailedTitle'),
      detailedBody: isRich ? t('alertsPreviewRichBody') : t('alertsTestDetailedBody'),
      route: '/alerts',
      bypassCooldown: true,
      isPublicMarketAlert: isRich
    });

    setTestFeedback(result.status === 'dispatched' || result.status === 'inbox_only_quiet' ? 'sent' : 'suppressed');

    if (
      accountPublicKey &&
      isRemoteAlertsEligible({
        remoteConfig,
        preferences,
        platform
      })
    ) {
      const relay = await sharedAlertsApiClient
        .sendTestPush(
          {
            remoteConfig,
            preferences,
            platform,
            resolveCurrentPreferences: () => useAlertsStore.getState().preferences,
            isCurrentWalletScope: () => {
              const wallet = useWalletStore.getState();
              return (
                wallet.status === WalletStatus.Ready &&
                wallet.currentAccount?.publicKey === accountPublicKey &&
                getEffectiveNetworkName() === network
              );
            }
          },
          { accountPublicKey, network }
        )
        .catch(() => null);
      setTestPushFeedback(relay?.sent && relay.delivered > 0 ? 'accepted' : 'failed');
    }
  };

  const permissionTone =
    permissionStatus === 'granted' ? 'positive' : permissionStatus === 'denied' ? 'negative' : 'warning';
  const permissionLabel =
    permissionStatus === 'granted'
      ? t('alertsPermGranted')
      : permissionStatus === 'denied'
        ? t('alertsPermDenied')
        : permissionStatus === 'prompt'
          ? t('alertsPermPrompt')
          : t('alertsPermUnsupported');

  const activeFocusPresetId = resolveActiveFocusPresetId(preferences.focusMuteUntilMs, Date.now());

  return (
    <div className="flex flex-col gap-5" data-testid="alerts-settings-tab">
      {/* Master Toggle & OS Permission */}
      <Card surface="fill" padding="tile" className="flex flex-col gap-3 border border-hairline">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-row-title font-semibold text-ink">{t('alertsMasterToggleTitle')}</div>
            <div className="text-caption text-muted">{t('alertsMasterToggleDesc')}</div>
          </div>
          <Toggle
            checked={preferences.enabled}
            onCheckedChange={checked => setPreferences({ enabled: checked })}
            aria-label={t('alertsMasterToggleTitle')}
            data-testid="alerts-master-toggle"
          />
        </div>

        <div className="flex items-center justify-between gap-2 pt-2 border-t border-hairline">
          <div className="flex items-center gap-2">
            <span className="text-body-sm text-muted">{t('alertsOsPermissionLabel')}</span>
            <Pill size="xs" tone={permissionTone} data-testid="alerts-os-permission-pill">
              {permissionLabel}
            </Pill>
          </div>
          {permissionStatus === 'prompt' && (
            <Button
              variant={ButtonVariant.Secondary}
              size="sm"
              title={t('alertsEnableOsNotifications')}
              data-testid="alerts-request-os-permission-btn"
              onClick={handleRequestPermission}
            />
          )}
        </div>

        {permissionStatus === 'denied' && (
          <Notice
            tone="caution"
            role="alert"
            errorId="alertsPermissionDeniedTitle"
            title={t('alertsPermissionDeniedTitle')}
          >
            {t('alertsPermissionDeniedSettingsBody')}
          </Notice>
        )}
      </Card>

      {/* Two-Mode Lockscreen Privacy + Live Preview */}
      <section className="flex flex-col gap-2">
        <div className="flex flex-col gap-0.5">
          <SectionHeader>{t('alertsPrivacySectionTitle')}</SectionHeader>
          <p className="text-caption text-muted">{t('alertsPrivacySectionSubtitle')}</p>
        </div>

        <div
          role="radiogroup"
          aria-label={t('alertsPrivacySectionTitle')}
          className="grid grid-cols-1 gap-2"
          data-testid="alerts-privacy-radiogroup"
        >
          {PRIVACY_OPTIONS.map((option, index) => {
            const selected = preferences.privacyMode === option.id;
            return (
              <button
                key={option.id}
                ref={el => {
                  privacyRefs.current[option.id] = el;
                }}
                type="button"
                role="radio"
                tabIndex={selected ? 0 : -1}
                aria-checked={selected}
                data-testid={`alerts-privacy-mode-${option.id}`}
                onClick={() => handlePrivacySelect(option.id)}
                onKeyDown={event => handlePrivacyKeyDown(event, index)}
                className={classNames(
                  'flex items-start gap-3 rounded-2xl border p-3.5 text-left transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40',
                  selected ? 'border-accent-primary bg-accent-tint' : 'border-hairline bg-fill hover:bg-fill-pressed'
                )}
              >
                <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-page text-ink">
                  <Icon name={option.icon} size="xs" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-row-title font-semibold text-ink">{t(option.titleKey)}</div>
                  <div className="text-caption text-muted">{t(option.descKey)}</div>
                </div>
              </button>
            );
          })}
        </div>

        {/* Live Lockscreen Preview Card */}
        <Card
          surface="fill"
          padding="none"
          data-testid="alerts-lockscreen-preview"
          className="flex flex-col gap-1.5 rounded-2xl border border-hairline p-3.5"
        >
          <div className="flex items-center justify-between gap-2 text-badge text-muted">
            <span className="inline-flex items-center gap-1 font-semibold uppercase tracking-wide">
              <Icon name={IconName.ShieldCheck} size="xs" />
              <span>{t('alertsPreviewLockscreenBadge')}</span>
            </span>
            <span>{t('alertsPreviewTimestampNow')}</span>
          </div>
          <div className="text-row-title font-semibold text-ink" data-testid="alerts-preview-title">
            {preferences.privacyMode === 'private' ? t('alertsPreviewRedactedTitle') : t('alertsPreviewRichTitle')}
          </div>
          <div className="text-body-sm text-muted" data-testid="alerts-preview-body">
            {preferences.privacyMode === 'private' ? t('alertsPreviewRedactedBody') : t('alertsPreviewRichBody')}
          </div>
        </Card>
      </section>

      {/* Remote E2EE Push (Zero-Egress Opt-In) */}
      <section className="flex flex-col gap-2">
        <div className="flex flex-col gap-0.5">
          <SectionHeader>{t('alertsRemotePushSectionTitle')}</SectionHeader>
          <p className="text-caption text-muted">{t('alertsRemotePushSectionSubtitle')}</p>
        </div>
        <Card surface="fill" padding="tile" className="flex flex-col gap-3 border border-hairline">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-row-title font-semibold text-ink">{t('alertsRemotePushToggleTitle')}</div>
              <div className="text-caption text-muted">
                {remoteAvailable ? t('alertsRemotePushToggleDesc') : t('alertsRemotePushUnavailableDesc')}
              </div>
            </div>
            <Toggle
              checked={preferences.remotePushOptIn}
              disabled={!preferences.enabled || !remoteAvailable}
              onCheckedChange={checked => setPreferences({ remotePushOptIn: checked })}
              aria-label={t('alertsRemotePushToggleTitle')}
              data-testid="alerts-remote-optin-toggle"
            />
          </div>

          {preferences.remotePushOptIn && remoteAvailable && (
            <>
              {(showPerps || showPredictions) && (
                <div className="flex items-center justify-between gap-3 pt-2 border-t border-hairline">
                  <div className="min-w-0">
                    <div className="text-body-sm font-semibold text-ink">{t('alertsBurnerWatchTitle')}</div>
                    <div className="text-caption text-muted">{t('alertsBurnerWatchDesc')}</div>
                  </div>
                  <Toggle
                    checked={preferences.burnerWatchOptIn}
                    onCheckedChange={checked => setPreferences({ burnerWatchOptIn: checked })}
                    aria-label={t('alertsBurnerWatchTitle')}
                    data-testid="alerts-burner-watch-toggle"
                  />
                </div>
              )}

              <div className="flex items-center justify-between gap-3 pt-2 border-t border-hairline">
                <div className="min-w-0">
                  <div className="text-body-sm font-semibold text-ink">{t('alertsNoteTagWakeupTitle')}</div>
                  <div className="text-caption text-muted">{t('alertsNoteTagWakeupDesc')}</div>
                </div>
                <Toggle
                  checked={preferences.noteTagWakeupOptIn}
                  onCheckedChange={checked => setPreferences({ noteTagWakeupOptIn: checked })}
                  aria-label={t('alertsNoteTagWakeupTitle')}
                  data-testid="alerts-notetag-wakeup-toggle"
                />
              </div>
            </>
          )}
        </Card>
      </section>

      {/* Categories */}
      <section className="flex flex-col gap-2">
        <SectionHeader>{t('alertsCategoriesSectionTitle')}</SectionHeader>
        <Card
          surface="fill"
          padding="tile"
          aria-disabled={!preferences.enabled || undefined}
          className={classNames(
            'flex flex-col gap-3 border border-hairline transition-opacity',
            !preferences.enabled && 'opacity-50'
          )}
        >
          {!preferences.enabled && (
            <div className="text-caption text-muted" data-testid="alerts-categories-master-off-hint">
              {t('alertsCategoriesPausedByMaster')}
            </div>
          )}
          {visibleCategories.map((cat, index) => (
            <div
              key={cat.id}
              className={classNames(
                'flex items-center justify-between gap-3',
                index > 0 && 'pt-2 border-t border-hairline'
              )}
            >
              <span className="text-row-title font-medium text-ink">{t(cat.labelKey)}</span>
              <Toggle
                checked={preferences.categories[cat.id]}
                disabled={!preferences.enabled}
                onCheckedChange={checked => handleCategoryToggle(cat.id, checked)}
                aria-label={t(cat.labelKey)}
                data-testid={`alerts-category-toggle-${cat.id}`}
              />
            </div>
          ))}
        </Card>
      </section>

      {/* Quiet Hours & Focus Mute */}
      <section className="flex flex-col gap-2">
        <div className="flex flex-col gap-0.5">
          <SectionHeader>{t('alertsQuietHoursSectionTitle')}</SectionHeader>
          <p className="text-caption text-muted">{preferences.quietHours.timezone}</p>
        </div>
        <Card surface="fill" padding="tile" className="flex flex-col gap-3 border border-hairline">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-row-title font-semibold text-ink">{t('alertsQuietHoursToggleTitle')}</div>
              <div className="text-caption text-muted">{t('alertsQuietHoursToggleDesc')}</div>
            </div>
            <Toggle
              checked={preferences.quietHours.enabled}
              onCheckedChange={checked => setPreferences({ quietHours: { enabled: checked } })}
              aria-label={t('alertsQuietHoursToggleTitle')}
              data-testid="alerts-quiet-hours-toggle"
            />
          </div>

          {preferences.quietHours.enabled && (
            <>
              <div className="grid grid-cols-2 gap-2 pt-2 border-t border-hairline">
                <label className="flex flex-col gap-1 text-caption text-muted">
                  <span>{t('alertsQuietStartLabel')}</span>
                  <input
                    type="time"
                    value={minutesToTimeInput(preferences.quietHours.startMin)}
                    onChange={e =>
                      setPreferences({
                        quietHours: { startMin: timeInputToMinutes(e.target.value, preferences.quietHours.startMin) }
                      })
                    }
                    className="rounded-xl border border-hairline bg-page px-2.5 py-2 text-body text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
                    data-testid="alerts-quiet-start-input"
                  />
                </label>
                <label className="flex flex-col gap-1 text-caption text-muted">
                  <span>{t('alertsQuietEndLabel')}</span>
                  <input
                    type="time"
                    value={minutesToTimeInput(preferences.quietHours.endMin)}
                    onChange={e =>
                      setPreferences({
                        quietHours: { endMin: timeInputToMinutes(e.target.value, preferences.quietHours.endMin) }
                      })
                    }
                    className="rounded-xl border border-hairline bg-page px-2.5 py-2 text-body text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
                    data-testid="alerts-quiet-end-input"
                  />
                </label>
              </div>

              <div className="flex items-center justify-between gap-3 pt-2 border-t border-hairline">
                <div className="min-w-0">
                  <div className="text-body-sm font-semibold text-ink">{t('alertsQuietAllowUrgentTitle')}</div>
                  <div className="text-caption text-muted">{t('alertsQuietAllowUrgentDesc')}</div>
                </div>
                <Toggle
                  checked={preferences.quietHours.allowUrgent}
                  onCheckedChange={checked => setPreferences({ quietHours: { allowUrgent: checked } })}
                  aria-label={t('alertsQuietAllowUrgentTitle')}
                  data-testid="alerts-quiet-allow-urgent-toggle"
                />
              </div>
            </>
          )}

          <div className="flex flex-col gap-2 pt-2 border-t border-hairline">
            <div className="text-body-sm font-semibold text-ink">{t('alertsFocusMuteLabel')}</div>
            <div className="flex flex-wrap gap-1.5">
              {FOCUS_MUTE_PRESETS.map(preset => {
                const selected = preset.id === activeFocusPresetId;
                return (
                  <Pill
                    key={preset.id}
                    size="md"
                    selected={selected}
                    tone={selected ? 'selected' : 'neutral'}
                    onClick={() => setFocusMute(preset.ms)}
                    data-testid={`alerts-focus-${preset.id}`}
                  >
                    {t(preset.labelKey)}
                  </Pill>
                );
              })}
            </div>
          </div>
        </Card>
      </section>

      {/* Send Test Notification */}
      <section className="flex flex-col gap-2">
        <Button
          variant={ButtonVariant.Secondary}
          size="lg"
          title={t('alertsSendTestCta')}
          data-testid="alerts-send-test-btn"
          onClick={handleSendTest}
        />
        {testFeedback === 'sent' && (
          <Notice tone="positive" role="status" data-testid="alerts-test-feedback-sent">
            {t('alertsTestFeedbackSent')}
          </Notice>
        )}
        {testFeedback === 'suppressed' && (
          <Notice tone="caution" role="status" data-testid="alerts-test-feedback-suppressed">
            {t('alertsTestFeedbackSuppressed')}
          </Notice>
        )}
        {testPushFeedback === 'accepted' && (
          <Notice tone="positive" role="status" data-testid="alerts-test-push-accepted">
            {t('alertsTestPushAccepted')}
          </Notice>
        )}
        {testPushFeedback === 'failed' && (
          <Notice tone="caution" role="status" data-testid="alerts-test-push-failed">
            {t('alertsTestPushFailed')}
          </Notice>
        )}
      </section>
    </div>
  );
};

export const AlertsSettingsSubPage: FC = () => {
  const { t } = useTranslation();
  return (
    <SubPageLayout commandTitle={t('alertsSettingsTitle')} data-testid="alerts-settings-subpage">
      <AlertsSettingsTab />
    </SubPageLayout>
  );
};
