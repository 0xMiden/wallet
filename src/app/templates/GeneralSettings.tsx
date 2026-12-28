import React, { FC, useCallback, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { InfoHint } from 'components/ui/InfoHint';
import { ListGroup } from 'components/ui/ListGroup';
import { SectionHeader } from 'components/ui/SectionHeader';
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
import SettingChoice from './SettingChoice';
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
  const handleHideDustChange = useCallback((checked: boolean) => {
    setHideDustTokensSetting(checked);
  }, []);
  const autoLockItems = useMemo<SegmentedControlItem<BackgroundLockDelay>[]>(
    () => BACKGROUND_LOCK_DELAYS.map(minutes => ({ id: minutes, label: t('autoLockMinutes', { minutes }) })),
    [t]
  );
  const autoLockDelay = backgroundLockDelay.useValue();

  // Held in state so the controlled switch re-renders on a tap: the read itself is a plain getter.
  const [delegateEnabled, setDelegateEnabled] = useState(() => isDelegateProofEnabled());
  const delegateChangingRef = useRef(false);
  const handleDelegateChange = useCallback((checked: boolean) => {
    if (delegateChangingRef.current) return;
    delegateChangingRef.current = true;
    setDelegateProofSetting(checked);
    setDelegateEnabled(checked);
    delegateChangingRef.current = false;
  }, []);

  const [consumeEnabled, setConsumeEnabled] = useState(() => isAutoConsumeEnabled());
  const consumeChangingRef = useRef(false);
  const handleAutoConsumeChange = useCallback((checked: boolean) => {
    if (consumeChangingRef.current) return;
    consumeChangingRef.current = true;
    setAutoConsumeSetting(checked);
    setConsumeEnabled(checked);
    consumeChangingRef.current = false;
  }, []);

  const [hapticEnabled, setHapticEnabled] = useState(() => isHapticFeedbackEnabled());
  const handleHapticChange = useCallback((newEnabled: boolean) => {
    setHapticFeedbackSetting(newEnabled);
    setHapticEnabled(newEnabled);
  }, []);

  const [telemetryEnabled, setTelemetryEnabled] = useState(() => isTelemetryEnabled());
  const handleTelemetryChange = useCallback(async (nextEnabled: boolean) => {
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

  const [openChoice, setOpenChoice] = useState<'theme' | 'autoLock' | null>(null);
  const choiceOpenChange = (choice: 'theme' | 'autoLock') => (open: boolean) => setOpenChoice(open ? choice : null);
  const info = (title: string, text: string) => (
    <InfoHint label={t('moreInfoAbout', { label: title })}>{text}</InfoHint>
  );
  const themeLabel = themeItems.find(item => item.id === themeSetting)?.label;
  const autoLockLabel = autoLockItems.find(item => item.id === autoLockDelay)?.label;

  return (
    <SubPageLayout data-testid="general-settings">
      {/* The first row's own 12px top padding stands in for the gap under the header rule, so its
          title sits where other pages' first line does instead of 12px lower. */}
      <ListGroup surface="plain" className="-mt-3">
        <SettingChoice
          title={t('theme')}
          value={themeLabel}
          open={openChoice === 'theme'}
          onOpenChange={choiceOpenChange('theme')}
          testID={GeneralSettingsSelectors.ThemeSelector}
        >
          <SegmentedControl
            items={themeItems}
            value={themeSetting}
            onChange={next => {
              handleThemeChange(next);
              setOpenChoice(null);
            }}
            size="sm"
            // A settings choice is a fill row (design-system): three equal segments, and a row
            // that never scrolls cannot ask an ancestor to scroll for it.
            layout="fill"
            aria-label={t('theme')}
          />
        </SettingChoice>
        {mobile && (
          <SettingToggle
            checked={hapticEnabled}
            onChange={handleHapticChange}
            name="hapticFeedbackEnabled"
            testID={GeneralSettingsSelectors.HapticFeedbackToggle}
            title={t('hapticFeedback')}
          />
        )}
        {showAutoLock && (
          <SettingChoice
            title={t('autoLock')}
            value={autoLockLabel}
            info={info(t('autoLock'), t('autoLockDescription'))}
            open={openChoice === 'autoLock'}
            onOpenChange={choiceOpenChange('autoLock')}
          >
            <SegmentedControl
              items={autoLockItems}
              value={autoLockDelay}
              onChange={next => {
                backgroundLockDelay.set(next);
                setOpenChoice(null);
              }}
              size="sm"
              layout="fill"
              aria-label={t('autoLock')}
              data-testid={GeneralSettingsSelectors.AutoLockSelector}
            />
          </SettingChoice>
        )}
      </ListGroup>

      <SubPageSection>
        <SectionHeader className="px-0">{t('assetsAndTransfers')}</SectionHeader>
        <ListGroup surface="plain">
          <SettingToggle
            checked={hideDustEnabled}
            onChange={handleHideDustChange}
            name="hideDustTokensEnabled"
            testID={GeneralSettingsSelectors.HideDustToggle}
            title={t('hideDustTokens')}
            info={info(t('hideDustTokens'), t('hideDustTokensDescription'))}
          />
          <SettingToggle
            checked={consumeEnabled}
            onChange={handleAutoConsumeChange}
            name="autoConsumeEnabled"
            testID={GeneralSettingsSelectors.AutoConsumeToggle}
            title={t('autoConsumeSettings')}
            info={info(t('autoConsumeSettings'), t('autoConsumeSettingsDescription'))}
          />
        </ListGroup>
      </SubPageSection>

      <SubPageSection>
        <SectionHeader className="px-0">{t('advanced')}</SectionHeader>
        <ListGroup surface="plain">
          <SettingToggle
            checked={delegateEnabled}
            onChange={handleDelegateChange}
            name="delegateEnabled"
            testID={GeneralSettingsSelectors.DelegateToggle}
            title={t('delegateProofSettings')}
            info={info(t('delegateProofSettings'), t('delegateProofSettingsDescription'))}
          />
          <SettingToggle
            checked={telemetryEnabled}
            onChange={handleTelemetryChange}
            name="telemetryEnabled"
            testID={GeneralSettingsSelectors.TelemetryToggle}
            title={t('helpImproveWallet')}
            info={info(t('helpImproveWallet'), t('helpImproveWalletDescription'))}
          />
        </ListGroup>
      </SubPageSection>
    </SubPageLayout>
  );
};

export default GeneralSettings;
