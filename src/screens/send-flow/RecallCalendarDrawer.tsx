import React, { useCallback, useEffect, useState } from 'react';

import clsx from 'clsx';
import { addDays, addHours, addMinutes, differenceInSeconds, format } from 'date-fns';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/ui/Button';
import { ListGroup } from 'components/ui/ListGroup';
import { ListRow } from 'components/ui/ListRow';
import { Pill } from 'components/ui/Pill';
import { ESTIMATED_MS_PER_BLOCK } from 'lib/miden/helpers';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { Calendar } from 'lib/ui/calendar';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

// Derived from the shared block-time estimate so the reclaim height computed
// here agrees with the recall countdown getNoteRecallableAtMs shows later.
export const SECONDS_PER_BLOCK = ESTIMATED_MS_PER_BLOCK / 1000;

/**
 * Blocks-until-recall (RELATIVE offset) for the given target date. The
 * SDK-interface layer (`sendTransaction`) converts this to an absolute
 * reclaim height by adding the current sync height — the single place that
 * addition happens. Never return an absolute height here: that double-adds
 * the chain height into the on-chain P2IDE reclaim input (#308).
 * A past/now target maps to 1 so the note stays recallable immediately
 * (0 would read as "no recall" downstream).
 */
export function dateTimeToRecallBlocks(targetDate: Date): number {
  const secondsUntilTarget = differenceInSeconds(targetDate, new Date());
  if (secondsUntilTarget <= 0) return 1;
  return Math.max(1, Math.floor(secondsUntilTarget / SECONDS_PER_BLOCK));
}

/**
 * The full expiration instant: the calendar date with the 'HH:mm' time-input
 * value applied. The drawer keeps date and time as separate pieces of state,
 * so every consumer (blocks computation, review-row label, past-time
 * validation) must combine them through this ONE helper — formatting the bare
 * date alone renders midnight, not the chosen time.
 */
export function combineDateAndTime(date: Date, time: string): Date {
  const [hours, minutes] = time.split(':').map(Number);
  const dateWithTime = new Date(date);
  dateWithTime.setHours(hours ?? 0, minutes ?? 0, 0, 0);
  return dateWithTime;
}

const RECALL_PRESETS = (t: (key: string) => string) => [
  { label: t('30mins'), fn: (d: Date) => addMinutes(d, 30) },
  { label: t('1hour'), fn: (d: Date) => addHours(d, 1) },
  { label: t('5hours'), fn: (d: Date) => addHours(d, 5) },
  { label: t('tomorrow'), fn: (d: Date) => addDays(d, 1) },
  { label: t('inAWeek'), fn: (d: Date) => addDays(d, 7) },
  { label: t('in2Weeks'), fn: (d: Date) => addDays(d, 14) }
];

export interface RecallCalendarDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  recallDate?: Date;
  recallTime: string;
  onRecallBlocksChange: (blocks: string) => void;
  onRecallDateChange: (date: Date | undefined) => void;
  onRecallTimeChange: (time: string) => void;
  onCalendarTargetChange: (date: Date, time: string) => void;
  /** Command's untouched Confirm must not replace an approved relative offset. */
  skipUnchangedConfirm?: boolean;
  /** Clear the reclaim height entirely — sends a plain P2ID note (no recall window). */
  onRecallNever: () => void;
  /** In Command the drawer opens as a dropdown under this control. */
  anchorRef?: React.RefObject<HTMLElement | null>;
}

/**
 * Calendar + preset picker for the send "Expiration Date" (reclaim height).
 * Converts the chosen date/time into a relative `recallBlocks` offset via
 * `onRecallBlocksChange` — no chain access needed. Extracted from the old
 * SendDetails screen so the Review page can reuse it.
 */
export const RecallCalendarDrawer: React.FC<RecallCalendarDrawerProps> = ({
  open,
  onOpenChange,
  recallDate,
  recallTime,
  onRecallBlocksChange,
  onRecallDateChange,
  onRecallTimeChange,
  onCalendarTargetChange,
  skipUnchangedConfirm = false,
  onRecallNever,
  anchorRef
}) => {
  const { t } = useTranslation();
  const [calendarMonth, setCalendarMonth] = useState<Date>(() => {
    const anchor = recallDate ?? new Date();
    return new Date(anchor.getFullYear(), anchor.getMonth(), 1);
  });
  // Re-anchor the visible month to the selected date each time the drawer
  // opens: the mount-time initializer can run before the parent seeds the
  // default 7-day date, and near month-end that default lives in the NEXT
  // month — opening on the current month would hide the selected day.
  useEffect(() => {
    if (!open || !recallDate) return;
    setCalendarMonth(new Date(recallDate.getFullYear(), recallDate.getMonth(), 1));
  }, [open, recallDate]);

  // Time ticks while the drawer is open so a selection that WAS in the future
  // when typed goes red the moment the clock passes it (15s granularity is
  // plenty for an expiration picker).
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!open) return;
    setNow(new Date());
    const interval = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(interval);
  }, [open]);

  // The native time input happily accepts a time earlier than now for today's
  // date — that selection is invalid (the note would be recallable instantly),
  // so it renders red and blocks both Confirm and dismissal until fixed.
  const selectionInPast = !!recallDate && combineDateAndTime(recallDate, recallTime) <= now;
  useUserVisibleError(open && selectionInPast ? 'recallTimeInPast' : null, 'inline');

  const applyDateTimeSelection = useCallback(
    (date: Date, time: string, explicitSelection = false) => {
      const dateWithTime = combineDateAndTime(date, time);
      if (dateWithTime <= new Date()) return;
      if (skipUnchangedConfirm && !explicitSelection) {
        onOpenChange(false);
        return;
      }
      onRecallDateChange(date);
      onRecallTimeChange(time);
      onRecallBlocksChange(String(dateTimeToRecallBlocks(dateWithTime)));
      onCalendarTargetChange(date, time);
      onOpenChange(false);
    },
    [
      onRecallBlocksChange,
      onOpenChange,
      onRecallDateChange,
      onRecallTimeChange,
      onCalendarTargetChange,
      skipUnchangedConfirm
    ]
  );

  return (
    <Drawer
      open={open}
      anchorRef={anchorRef}
      onOpenChange={next => {
        // A past-time selection must be corrected before the drawer can close
        // (swipe-down / backdrop included) — otherwise the stale valid
        // recallBlocks silently disagrees with the red time shown.
        if (!next && selectionInPast) return;
        onOpenChange(next);
      }}
    >
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('expirationDate')}</DrawerTitle>
        </DrawerHeader>
        <div className="no-scrollbar flex max-h-[70vh] flex-col gap-5 overflow-y-auto px-4 pb-4">
          <Calendar
            mode="single"
            selected={recallDate}
            onSelect={date => {
              if (date) {
                if (
                  skipUnchangedConfirm &&
                  recallDate &&
                  combineDateAndTime(date, recallTime).getTime() ===
                    combineDateAndTime(recallDate, recallTime).getTime()
                )
                  return;
                onRecallDateChange(date);
                // Keep recallBlocks in lockstep with the date so the review row's
                // label/note can never disagree with what is actually sent — even
                // if the drawer is dismissed without pressing Confirm.
                onRecallBlocksChange(String(dateTimeToRecallBlocks(combineDateAndTime(date, recallTime))));
                onCalendarTargetChange(date, recallTime);
                setCalendarMonth(new Date(date.getFullYear(), date.getMonth(), 1));
              }
            }}
            month={calendarMonth}
            onMonthChange={setCalendarMonth}
            disabled={{ before: new Date() }}
            className="self-center p-0 [--cell-size:--spacing(8)]"
          />

          {/* The time sits in the same one-row `fill` group every setting uses, rather than under a
              rule of its own. */}
          <section>
            <ListGroup>
              <ListRow
                icon={<Icon name={IconName.Calendar} size="xs" fill="currentColor" />}
                title={t('time')}
                trailing={
                  <input
                    type="time"
                    aria-label={t('time')}
                    data-testid="recall-time-input"
                    value={recallTime}
                    onChange={e => {
                      if (skipUnchangedConfirm && e.target.value === recallTime) return;
                      onRecallTimeChange(e.target.value);
                      // Keep recallBlocks in lockstep with the time too (see onSelect).
                      if (recallDate) {
                        onRecallBlocksChange(
                          String(dateTimeToRecallBlocks(combineDateAndTime(recallDate, e.target.value)))
                        );
                        onCalendarTargetChange(recallDate, e.target.value);
                      }
                    }}
                    className={clsx(
                      'rounded-full bg-page px-3 py-1.5 text-value outline-none',
                      'focus-visible:ring-2 focus-visible:ring-accent-primary',
                      '[&::-webkit-calendar-picker-indicator]:cursor-pointer',
                      selectionInPast ? 'text-negative-ink' : 'text-ink'
                    )}
                  />
                }
              />
            </ListGroup>
            {selectionInPast && <p className="px-1 pt-2 text-caption text-negative-ink">{t('recallTimeInPast')}</p>}
          </section>

          {/* Presets, as the app's quiet chips rather than six outlined boxes. */}
          <div className="flex flex-wrap gap-2">
            {RECALL_PRESETS(t).map((preset, i) => (
              <Pill
                key={i}
                onClick={() => {
                  const date = preset.fn(new Date());
                  applyDateTimeSelection(date, format(date, 'HH:mm'), true);
                }}
              >
                {preset.label}
              </Pill>
            ))}
          </div>

          <div className="flex flex-col items-center gap-2.5">
            {recallDate && (
              <Button
                title={t('confirm')}
                accent="send"
                disabled={selectionInPast}
                className="max-w-none"
                onClick={() => applyDateTimeSelection(recallDate, recallTime)}
              />
            )}
            {/* No expiration — clears the reclaim height so the send goes out as a
                plain P2ID note (recipient keeps it; the sender has no recall window). */}
            <Button
              title={t('never')}
              variant={ButtonVariant.Secondary}
              className="max-w-none"
              onClick={() => {
                onRecallNever();
                onOpenChange(false);
              }}
            />
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  );
};
