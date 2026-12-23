import type { TFunction } from 'i18next';

import { getCurrentLocale } from 'lib/i18n';
import type { CrowdLevel } from 'lib/private-bridge/privacy';
import { crowdAt } from 'lib/private-bridge/privacy';
import type { PrivateBridgeCrowdPoint } from 'lib/remote-config/schema';

const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;

const locale = () => getCurrentLocale().replace('_', '-');
const dayStart = (at: number) => new Date(at).setHours(0, 0, 0, 0);
const timeText = (at: number) => new Intl.DateTimeFormat(locale(), { hour: 'numeric', minute: '2-digit' }).format(at);

/** "today", "tomorrow", then the weekday. A wait is at most three days, so a weekday is clear. */
function dayText(at: number, now: number): string {
  const days = Math.round((dayStart(at) - dayStart(now)) / DAY_MS);
  if (days < 2) return new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' }).format(days, 'day');
  return new Intl.DateTimeFormat(locale(), { weekday: 'long' }).format(at);
}

export const hoursText = (t: TFunction, hours: number): string =>
  hours === 1 ? t('privateBridgeOneHour') : t('privateBridgeHours', { hours });

/** The hours and the minutes of a time that is left, each with its unit. Without the hours in the last hour. */
export function timeParts(t: TFunction, ms: number): { value: number; unit: string }[] {
  const total = Math.max(0, Math.ceil(ms / 60_000));
  const minutes = { value: total % 60, unit: t('privateBridgeUnitMinutes') };
  const hours = Math.floor(total / 60);
  return hours > 0 ? [{ value: hours, unit: t('privateBridgeUnitHours') }, minutes] : [minutes];
}

/** "25 h 48 min". */
export const durationText = (t: TFunction, ms: number): string =>
  timeParts(t, ms)
    .map(({ value, unit }) => `${value} ${unit}`)
    .join(' ');

/** "tomorrow, about 17:36". */
export const arrivalText = (t: TFunction, at: number, now: number): string =>
  t('privateBridgeArrivalAbout', { day: dayText(at, now), time: timeText(at) });

/** "tomorrow, between 17:36 and 18:06". */
export function arrivalWindowText(t: TFunction, from: number, to: number, now: number): string {
  if (dayStart(from) === dayStart(to)) {
    return t('privateBridgeArrivalBetween', { day: dayText(from, now), from: timeText(from), to: timeText(to) });
  }
  const long = new Intl.DateTimeFormat(locale(), { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  return t('privateBridgeArrivalBetweenDays', { from: long.format(from), to: long.format(to) });
}

/** A crowd of one is only the user. */
export const crowdText = (t: TFunction, people: number): string =>
  people <= 1 ? t('privateBridgeJustYou') : t('privateBridgeUpToPeople', { people });

export const quietText = (t: TFunction, people: number): string =>
  people <= 1 ? t('privateBridgeQuietJustYou') : t('privateBridgeQuietPeople', { people });

export function levelText(t: TFunction, level: CrowdLevel): string {
  switch (level) {
    case 'low':
      return t('privateBridgeLevelLow');
    case 'good':
      return t('privateBridgeLevelGood');
    case 'strong':
      return t('privateBridgeLevelStrong');
  }
}

const MORE_HOURS = 6;
const ONE_DAY = 24;

/** One line that says what more waiting gives. It reads the crowd, not the hour, because the crowd can change. */
export function hintText(
  t: TFunction,
  crowd: readonly PrivateBridgeCrowdPoint[],
  hours: number,
  level: CrowdLevel
): string {
  const { typical, quiet } = crowdAt(crowd, hours);
  const people = crowdAt(crowd, hours + MORE_HOURS).typical - typical;
  const growth = people / Math.max(1, typical);
  if (level === 'low') return t('privateBridgeHintLow');
  if (level === 'good') return t('privateBridgeHintSmall', { hours: MORE_HOURS, people });
  if (quiet >= 100) return t('privateBridgeHintBig');
  if (Math.abs(hours - ONE_DAY) <= 4 && growth < 0.2) return t('privateBridgeHintSweet');
  if (growth >= 0.13) return t('privateBridgeHintGrowing', { hours: MORE_HOURS, people });
  if (people >= 2) return t('privateBridgeHintSlow', { hours: MORE_HOURS, people });
  return t('privateBridgeHintFlat');
}
