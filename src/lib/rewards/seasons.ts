import type { RewardsRemoteSeasonOverride, SeasonDefinition } from './types';

/** Fixed 90-day quarterly season cadence anchored at Q4 2026 start (Oct 1, 2026 UTC). */
export const SEASON_1_START_MS = Date.UTC(2026, 9, 1, 0, 0, 0, 0);
export const SEASON_DURATION_MS = 90 * 24 * 60 * 60 * 1000;
export const FINAL_WEEK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const CARRYOVER_GRACE_MS = 14 * 24 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;

/** Returns UTC YYYY-MM-DD for a millisecond timestamp. */
export function toUtcDayKey(tsMs: number): string {
  const safe = Number.isFinite(tsMs) && tsMs >= 0 ? tsMs : 0;
  return new Date(safe).toISOString().slice(0, 10);
}

/**
 * Computes Monday 00:00:00.000 UTC of the ISO week containing `tsMs`, plus the ISO week key (`YYYY-Www`).
 */
export function getIsoWeekInfo(tsMs: number): {
  weekKey: string;
  weekStartMs: number;
  weekEndMs: number;
  isoDayOfWeek: number;
} {
  const safe = Number.isFinite(tsMs) && tsMs >= 0 ? tsMs : 0;
  const date = new Date(safe);
  const utcYear = date.getUTCFullYear();
  const utcMonth = date.getUTCMonth();
  const utcDay = date.getUTCDate();
  const midnightMs = Date.UTC(utcYear, utcMonth, utcDay, 0, 0, 0, 0);
  // JS getUTCDay(): Sun=0, Mon=1 .. Sat=6 -> ISO Mon=1 .. Sun=7
  const isoDayOfWeek = date.getUTCDay() || 7;
  const weekStartMs = midnightMs - (isoDayOfWeek - 1) * DAY_MS;
  const weekEndMs = weekStartMs + 7 * DAY_MS;

  // ISO week belongs to the year of its Thursday (weekStartMs + 3 days).
  const thursday = new Date(weekStartMs + 3 * DAY_MS);
  const isoYear = thursday.getUTCFullYear();
  const jan1Ms = Date.UTC(isoYear, 0, 1, 0, 0, 0, 0);
  const jan4Ms = Date.UTC(isoYear, 0, 4, 0, 0, 0, 0);
  const jan4IsoDay = new Date(jan4Ms).getUTCDay() || 7;
  const week1StartMs = jan4Ms - (jan4IsoDay - 1) * DAY_MS;
  const weekNum = Math.floor((weekStartMs - week1StartMs) / (7 * DAY_MS)) + 1;
  // Fall back safely if timestamp precedes Jan 1 edge (not possible with Thursday anchor).
  const safeWeekNum = Math.max(
    1,
    Number.isFinite(weekNum) ? weekNum : Math.ceil((weekStartMs - jan1Ms) / (7 * DAY_MS))
  );
  const weekKey = `${isoYear}-W${String(safeWeekNum).padStart(2, '0')}`;

  return { weekKey, weekStartMs, weekEndMs, isoDayOfWeek };
}

/** Returns difference in ISO weeks (`laterWeekKey - earlierWeekKey`), or 0 if invalid/equal. */
export function isoWeekDistance(earlierWeekKey: string, laterWeekKey: string): number {
  const earlierMs = parseIsoWeekStartMs(earlierWeekKey);
  const laterMs = parseIsoWeekStartMs(laterWeekKey);
  if (earlierMs === null || laterMs === null) return 0;
  return Math.round((laterMs - earlierMs) / (7 * DAY_MS));
}

export function parseIsoWeekStartMs(weekKey: string): number | null {
  const match = /^(\d{4})-W(\d{2})$/.exec(weekKey);
  if (!match) return null;
  const isoYear = Number(match[1]);
  const weekNum = Number(match[2]);
  if (!Number.isInteger(isoYear) || !Number.isInteger(weekNum) || weekNum < 1 || weekNum > 53) return null;
  const jan4Ms = Date.UTC(isoYear, 0, 4, 0, 0, 0, 0);
  const jan4IsoDay = new Date(jan4Ms).getUTCDay() || 7;
  const week1StartMs = jan4Ms - (jan4IsoDay - 1) * DAY_MS;
  return week1StartMs + (weekNum - 1) * 7 * DAY_MS;
}

/** Returns deterministic season definition containing `tsMs`. */
export function resolveActiveSeason(tsMs: number, remoteOverride?: RewardsRemoteSeasonOverride): SeasonDefinition {
  if (
    remoteOverride &&
    tsMs >= remoteOverride.startsAt &&
    tsMs < remoteOverride.endsAt &&
    remoteOverride.endsAt > remoteOverride.startsAt
  ) {
    const carryoverEndsAt = Math.min(remoteOverride.endsAt, remoteOverride.startsAt + CARRYOVER_GRACE_MS);
    return {
      id: remoteOverride.id,
      number: remoteOverride.number,
      startsAt: remoteOverride.startsAt,
      endsAt: remoteOverride.endsAt,
      isFinalWeek: remoteOverride.endsAt - tsMs <= FINAL_WEEK_WINDOW_MS,
      carryoverEndsAt,
      isInCarryoverGrace: remoteOverride.number > 1 && tsMs < carryoverEndsAt
    };
  }

  const offset = Math.max(0, tsMs - SEASON_1_START_MS);
  const index = Math.floor(offset / SEASON_DURATION_MS);
  const number = index + 1;
  const startsAt = SEASON_1_START_MS + index * SEASON_DURATION_MS;
  const endsAt = startsAt + SEASON_DURATION_MS;
  const carryoverEndsAt = Math.min(endsAt, startsAt + CARRYOVER_GRACE_MS);

  return {
    id: `season-${number}`,
    number,
    startsAt,
    endsAt,
    isFinalWeek: endsAt - tsMs <= FINAL_WEEK_WINDOW_MS && tsMs >= startsAt,
    carryoverEndsAt,
    isInCarryoverGrace: number > 1 && tsMs >= startsAt && tsMs < carryoverEndsAt
  };
}

/** Deterministically maps any event timestamp to its owning season id (never shifts across rollovers). */
export function seasonIdForTimestamp(tsMs: number, remoteOverride?: RewardsRemoteSeasonOverride): string {
  const season = resolveActiveSeason(tsMs, remoteOverride);
  return tsMs < season.startsAt ? 'pre-season-1' : season.id;
}

/** Formats remaining milliseconds cleanly (`14d 6h`, `23h 15m`, `12m 08s`). */
export function formatCountdownParts(remainingMs: number): {
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
  urgent: boolean;
} {
  const safeMs = Number.isFinite(remainingMs) && remainingMs > 0 ? remainingMs : 0;
  const clamped = Math.floor(safeMs / 1000);
  const days = Math.floor(clamped / 86_400);
  const hours = Math.floor((clamped % 86_400) / 3_600);
  const minutes = Math.floor((clamped % 3_600) / 60);
  const seconds = clamped % 60;
  return {
    days,
    hours,
    minutes,
    seconds,
    urgent: safeMs > 0 && safeMs <= FINAL_WEEK_WINDOW_MS
  };
}
