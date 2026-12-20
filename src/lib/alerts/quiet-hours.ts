import type { AlertQuietHours } from './types';

export function isValidIanaTimezone(timezone: string): boolean {
  if (!timezone || timezone.length > 64) return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

export function localMinutesInTimezone(nowMs: number, timezone: string): number {
  const safeTz = isValidIanaTimezone(timezone) ? timezone : 'UTC';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: safeTz,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit'
  }).formatToParts(new Date(nowMs));
  const rawHour = Number(parts.find(part => part.type === 'hour')?.value ?? '0');
  const rawMin = Number(parts.find(part => part.type === 'minute')?.value ?? '0');
  const hour = Number.isFinite(rawHour) ? ((rawHour % 24) + 24) % 24 : 0;
  const minute = Number.isFinite(rawMin) ? ((rawMin % 60) + 60) % 60 : 0;
  return hour * 60 + minute;
}

/**
 * Returns true when `nowMs` falls inside configured quiet hours (supporting overnight windows like 22:00 -> 08:00).
 * Callers handle urgent liquidation overrides (`allowUrgent`) separately.
 */
export function isWithinQuietHours(quietHours: AlertQuietHours, nowMs = Date.now()): boolean {
  if (!quietHours.enabled) return false;
  if (quietHours.startMin === quietHours.endMin) return true;
  const current = localMinutesInTimezone(nowMs, quietHours.timezone);
  if (quietHours.startMin < quietHours.endMin) {
    return current >= quietHours.startMin && current < quietHours.endMin;
  }
  return current >= quietHours.startMin || current < quietHours.endMin;
}
