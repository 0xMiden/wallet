import React, { useEffect, useState } from 'react';

import { animate, useMotionValue, useMotionValueEvent, useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/Button';
import { FlowLayout } from 'components/flow/FlowLayout';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { PageHeader } from 'components/PageHeader';
import { IconButton } from 'components/ui/IconButton';
import { Pill } from 'components/ui/Pill';
import { durations, easings } from 'lib/animation';
import { hapticLight, hapticSelection } from 'lib/mobile/haptics';
import { crowdAt, type CrowdLevel, crowdLevel } from 'lib/private-bridge/privacy';
import type { PrivateBridgeCrowdPoint } from 'lib/remote-config/schema';
import { cn } from 'lib/ui/util';

import { BreadRack } from './BreadRack';
import { MIN_HOURS, toHours } from './crowd-line';
import { CrowdSheet } from './InfoSheets';
import { Loaf } from './Loaf';
import { isMarkedHour, WaitChart } from './WaitChart';
import { arrivalText, crowdText, hintText, hoursText, HOUR_MS, levelText, quietText } from './words';

export interface PrivateBridgeWaitStepProps {
  crowd: readonly PrivateBridgeCrowdPoint[];
  /** The selected wait in whole hours, 1 to 72. */
  hours: number;
  onHoursChange: (hours: number) => void;
  /** The time now, in ms. It gives the arrival under the wait. */
  now: number;
  /** The handle moves from the first hour to `hours` when the page opens. For the first visit only. */
  intro?: boolean;
  onBack: () => void;
  /** Opens the story again. */
  onHowItWorks: () => void;
  onContinue: () => void;
}

/** The user chooses how long the money waits, and sees how many people wait with it. */
export const PrivateBridgeWaitStep: React.FC<PrivateBridgeWaitStepProps> = ({
  crowd,
  hours,
  onHoursChange,
  now,
  intro = false,
  onBack,
  onHowItWorks,
  onContinue
}) => {
  const { t } = useTranslation();
  const reduce = useReducedMotion();
  const command = useFlowPresentation() === 'command';
  const [sheetOpen, setSheetOpen] = useState(false);
  const opens = intro && !reduce;
  const position = useMotionValue(opens ? MIN_HOURS : hours);
  // The numbers follow the handle. The selected wait is always `hours`, also while the handle still moves.
  const [shown, setShown] = useState(opens ? MIN_HOURS : hours);
  const rack = useMotionValue(crowdAt(crowd, shown));
  useMotionValueEvent(position, 'change', at => {
    const next = toHours(at);
    if (next === shown) return;
    setShown(next);
    rack.set(crowdAt(crowd, next));
  });

  useEffect(() => {
    if (!opens) return undefined;
    const sweep = animate(position, hours, {
      duration: durations.page * 5,
      ease: easings.easeInOut,
      delay: durations.normal
    });
    return () => sweep.stop();
    // The first visit starts one sweep. A later change of the hours comes from the handle itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const level = (at: number) => crowdLevel(crowdAt(crowd, at).typical);
  const select = (next: number) => {
    if (level(next) !== level(hours) || isMarkedHour(next)) hapticSelection();
    onHoursChange(next);
  };

  const { typical, quiet } = crowdAt(crowd, shown);
  const selected = crowdAt(crowd, hours);
  const valueText = [
    hoursText(t, hours),
    t('privateBridgeArrives', { arrival: arrivalText(t, now + hours * HOUR_MS, now) }),
    t('privateBridgeLevelIs', { level: levelText(t, level(hours)) }),
    crowdText(t, selected.typical),
    quietText(t, selected.quiet)
  ].join('. ');

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-app-bg">
      {!command && (
        <div className="shrink-0 px-4">
          <PageHeader
            title={t('privateBridgeChooseWait')}
            onBack={onBack}
            focusTitleOnMount
            backTestId="flow-back"
            actions={
              <IconButton
                icon={IconName.Information}
                appearance="filled"
                label={t('privateBridgeHowItWorks')}
                onClick={onHowItWorks}
                data-testid="private-bridge-how"
              />
            }
          />
        </div>
      )}
      <FlowLayout
        title={t('privateBridgeChooseWait')}
        onBack={onBack}
        hideHeader
        footer={
          <Button
            title={t('continue')}
            variant={ButtonVariant.Primary}
            accent="send"
            onClick={onContinue}
            className="w-full max-w-none"
            data-testid="private-bridge-wait-continue"
          />
        }
      >
        <BreadRack crowd={rack} tag={t('you')} signed>
          <LevelPill level={level(shown)} />
        </BreadRack>

        <div className="mt-2 grid w-full grid-cols-2 gap-3.5 [@media(min-height:700px)]:mt-3">
          <div className="min-w-0">
            <span className="block text-caption text-muted">{t('privateBridgeWait')}</span>
            <span className={bigClass} data-testid="private-bridge-wait-hours">
              {hoursText(t, shown)}
            </span>
            <span className="block text-caption text-ink first-letter:uppercase">
              {arrivalText(t, now + shown * HOUR_MS, now)}
            </span>
          </div>
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={() => {
              hapticLight();
              setSheetOpen(true);
            }}
            data-testid="private-bridge-about-crowd"
            className="-mx-1.5 -my-1 min-w-0 rounded-lg px-1.5 py-1 text-left outline-none active:bg-fill focus-visible:ring-2 focus-visible:ring-accent-primary"
          >
            <span className="flex items-center gap-1 text-caption text-muted">
              {t('privateBridgeYourCrowd')}
              <Icon name={IconName.Information} size="xs" fill="currentColor" className="text-accent-tint-ink" />
            </span>
            <span className={cn(bigClass, 'flex items-baseline gap-1.5')} data-testid="private-bridge-wait-crowd">
              <Loaf tone="pale" className="h-[18px] w-[23px]" />
              {typical > 1 ? (
                <>
                  <span className="text-title-section">{t('privateBridgeUpTo')}</span>
                  {typical}
                </>
              ) : (
                <span className="text-title-section">{t('privateBridgeJustYou')}</span>
              )}
            </span>
            <span className="flex items-center gap-1.5 text-caption text-ink">
              <Loaf className="h-3 w-[15px]" />
              {quietText(t, quiet)}
            </span>
          </button>
        </div>

        <WaitChart
          crowd={crowd}
          position={position}
          hours={hours}
          shownHours={shown}
          level={level(shown)}
          valueText={valueText}
          onHoursChange={select}
        />
        <p className="mt-1 flex min-h-10 items-center justify-center text-center text-body-sm text-balance text-ink [@media(min-height:700px)]:mt-2">
          {hintText(t, crowd, shown, level(shown))}
        </p>
      </FlowLayout>
      <CrowdSheet open={sheetOpen} onOpenChange={setSheetOpen} crowd={crowd} />
    </div>
  );
};

const bigClass =
  'block truncate text-hero-value leading-8 text-ink tabular-nums [@media(max-height:699px)]:text-hero-name';

const LEVEL_LOOK: Record<CrowdLevel, { tone: 'warning' | 'plain' | 'positive'; bars: number; className?: string }> = {
  low: { tone: 'warning', bars: 1 },
  good: { tone: 'plain', bars: 2, className: 'bg-accent-send-tint text-accent-send-ink' },
  strong: { tone: 'positive', bars: 3 }
};

/** The privacy level in the corner of the rack. The bars say the same as the word, so colour is never alone. */
const LevelPill: React.FC<{ level: CrowdLevel }> = ({ level }) => {
  const { t } = useTranslation();
  const { tone, bars, className } = LEVEL_LOOK[level];
  return (
    <span className="absolute top-2.5 right-2.5" data-testid="private-bridge-level" data-level={level}>
      <Pill
        size="sm"
        tone={tone}
        className={className}
        icon={
          <svg viewBox="0 0 14 12" className="fill-current">
            {[5, 8.5, 12].map((height, index) => (
              <rect
                key={height}
                x={index * 5}
                y={12 - height}
                width={3.5}
                height={height}
                rx={1.5}
                opacity={index < bars ? 1 : 0.28}
              />
            ))}
          </svg>
        }
      >
        {levelText(t, level)}
      </Pill>
    </span>
  );
};
