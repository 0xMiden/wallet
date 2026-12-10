import React, { FC, useCallback, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { ReactComponent as GroupPreferencesIcon } from 'app/icons/settings/group-preferences.svg';
import { Icon, IconName } from 'app/icons/v2';
import { ListGroup } from 'components/ui/ListGroup';
import { ListRow } from 'components/ui/ListRow';
import { SegmentedControl, SegmentedControlItem } from 'components/ui/SegmentedControl';
import { SubPageLayout, SubPageSection } from 'components/ui/SubPageLayout';
import { BACKGROUND_LOCK_DELAYS, backgroundLockDelay, type BackgroundLockDelay } from 'lib/lock-up';
import { isDesktop, isMobile } from 'lib/platform';
import type { ThemeSetting } from 'lib/settings/constants';
import { setHideDustTokensSetting, useHideDustTokens } from 'lib/settings/dust';
import {
  getThemeSetting,
  isAutoConsumeEnabled,
  isDelegateProofEnabled,
  isHapticFeedbackEnabled,
  isTelemetryEnabled,
  setAutoConsumeSetting,
  setDelegateProofSetting,
  setHapticFeedbackSetting,
  setTelemetrySetting
} from 'lib/settings/helpers';
import { setTheme } from 'lib/settings/theme';
// Deep import to keep unrelated telemetry modules out of the settings chunk.
import { dropQueue } from 'lib/telemetry/sink';

import { GeneralSettingsSelectors } from './GeneralSettings.selectors';
import SettingToggle from './SettingToggle';

const GeneralSettings: FC = () => {
  const { t } = useTranslation();
  const mobile = isMobile();
  // The extension keeps its fixed page-closure lock; the apps lock on time spent in the background.
  const showAutoLock = mobile || isDesktop();

  const [themeSetting, setThemeSettingState] = useState<ThemeSetting>(() => getThemeSetting());
  const themeItems = useMemo<SegmentedControlItem<ThemeSetting>[]>(
    () => [
      { id: 'system', label: t('themeSystem'), 'data-testid': 'theme-system' },
      { id: 'light', label: t('themeLight'), 'data-testid': 'theme-light' },
      { id: 'dark', label: t('themeDark'), 'data-testid': 'theme-dark' }
    ],
    [t]
  );
  const handleThemeChange = useCallback((next: ThemeSetting) => {
    setThemeSettingState(next);
    setTheme(next);
  }, []);

  const hideDustEnabled = useHideDustTokens();
  const handleHideDustChange = useCallback((evt: React.ChangeEvent<HTMLInputElement>) => {
    setHideDustTokensSetting(evt.target.checked);
  }, []);
  const autoLockItems = useMemo<SegmentedControlItem<BackgroundLockDelay>[]>(
    () => BACKGROUND_LOCK_DELAYS.map(minutes => ({ id: minutes, label: t('autoLockMinutes', { minutes }) })),
    [t]
  );
  const autoLockDelay = backgroundLockDelay.useValue();

  const delegateEnabled = isDelegateProofEnabled();
  const delegateChangingRef = useRef(false);
  const handleDelegateChange = useCallback((evt: React.ChangeEvent<HTMLInputElement>) => {
    if (delegateChangingRef.current) return;
    delegateChangingRef.current = true;
    setDelegateProofSetting(evt.target.checked);
    delegateChangingRef.current = false;
  }, []);

  const consumeEnabled = isAutoConsumeEnabled();
  const consumeChangingRef = useRef(false);
  const handleAutoConsumeChange = useCallback((evt: React.ChangeEvent<HTMLInputElement>) => {
    if (consumeChangingRef.current) return;
    consumeChangingRef.current = true;
    setAutoConsumeSetting(evt.target.checked);
    consumeChangingRef.current = false;
  }, []);

  const [hapticEnabled, setHapticEnabled] = useState(() => isHapticFeedbackEnabled());
  const handleHapticChange = useCallback((evt: React.ChangeEvent<HTMLInputElement>) => {
    const newEnabled = evt.target.checked;
    setHapticFeedbackSetting(newEnabled);
    setHapticEnabled(newEnabled);
  }, []);

  const [telemetryEnabled, setTelemetryEnabled] = useState(() => isTelemetryEnabled());
  const handleTelemetryChange = useCallback(async (evt: React.ChangeEvent<HTMLInputElement>) => {
    const nextEnabled = evt.target.checked;

    // Stop usage sharing first. Both are needed and neither is sufficient: the queue
    // holds payloads already built, the mirror is what gates the next one.
    if (!nextEnabled) {
      dropQueue();
    }

    // Reflected at once so the switch never lags the tap, and the write awaited
    // rather than left floating so anything this handler does afterwards runs
    // against a gate that already agrees. It does NOT make withdrawal ordered
    // against the whole app: a flow ending elsewhere in the propagation window
    // is past this handler's reach. See `setTelemetrySetting`.
    setTelemetryEnabled(nextEnabled);
    await setTelemetrySetting(nextEnabled);
  }, []);

  return (
    <SubPageLayout data-testid="general-settings">
      <SubPageSection title={t('preferences')} icon={<GroupPreferencesIcon />} iconClassName="bg-tx-sent">
        <ListGroup surface="plain">
          <ListRow
            title={t('theme')}
            trailing={
              <SegmentedControl
                items={themeItems}
                value={themeSetting}
                onChange={handleThemeChange}
                size="sm"
                // A settings choice is a fill row (design-system): three equal segments, and a row
                // that never scrolls cannot ask an ancestor to scroll for it.
                layout="fill"
                aria-label={t('theme')}
                className="shrink-0"
              />
            }
            data-testid={GeneralSettingsSelectors.ThemeSelector}
          />
          {mobile && (
            <SettingToggle
              checked={hapticEnabled}
              onChange={handleHapticChange}
              name="hapticFeedbackEnabled"
              testID={GeneralSettingsSelectors.HapticFeedbackToggle}
              title={t('hapticFeedback')}
            />
          )}
        </ListGroup>
      </SubPageSection>

      {showAutoLock && (
        <SubPageSection
          title={t('autoLock')}
          icon={<Icon name={IconName.Lock} fill="currentColor" />}
          footnote={t('autoLockDescription')}
        >
          <SegmentedControl
            items={autoLockItems}
            value={autoLockDelay}
            onChange={backgroundLockDelay.set}
            size="sm"
            layout="fill"
            aria-label={t('autoLock')}
            data-testid={GeneralSettingsSelectors.AutoLockSelector}
          />
        </SubPageSection>
      )}

      <SubPageSection
        title={t('assets')}
        icon={<Icon name={IconName.Coins} fill="currentColor" />}
        footnote={t('hideDustTokensDescription')}
      >
        <ListGroup surface="plain">
          <SettingToggle
            checked={hideDustEnabled}
            onChange={handleHideDustChange}
            name="hideDustTokensEnabled"
            testID={GeneralSettingsSelectors.HideDustToggle}
            title={t('hideDustTokens')}
          />
        </ListGroup>
      </SubPageSection>

      <SubPageSection
        title={t('advanced')}
        icon={<Icon name={IconName.Hammer} fill="currentColor" />}
        footnote={t('delegateProofSettingsDescription')}
      >
        <ListGroup surface="plain">
          <SettingToggle
            checked={delegateEnabled}
            onChange={handleDelegateChange}
            name="delegateEnabled"
            testID={GeneralSettingsSelectors.DelegateToggle}
            title={t('delegateProofSettings')}
          />
        </ListGroup>
      </SubPageSection>

      <SubPageSection
        title={t('transfersSection')}
        icon={<Icon name={IconName.PendingNotes} fill="currentColor" />}
        footnote={t('autoConsumeSettingsDescription')}
      >
        <ListGroup surface="plain">
          <SettingToggle
            checked={consumeEnabled}
            onChange={handleAutoConsumeChange}
            name="autoConsumeEnabled"
            testID={GeneralSettingsSelectors.AutoConsumeToggle}
            title={t('autoConsumeSettings')}
          />
        </ListGroup>
      </SubPageSection>

      <SubPageSection footnote={t('helpImproveWalletDescription')}>
        <ListGroup surface="plain">
          <SettingToggle
            checked={telemetryEnabled}
            onChange={handleTelemetryChange}
            name="telemetryEnabled"
            testID={GeneralSettingsSelectors.TelemetryToggle}
            title={t('helpImproveWallet')}
          />
        </ListGroup>
      </SubPageSection>
    </SubPageLayout>
  );
};

export default GeneralSettings;
