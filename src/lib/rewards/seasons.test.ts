import {
  CARRYOVER_GRACE_MS,
  DAY_MS,
  FINAL_WEEK_WINDOW_MS,
  formatCountdownParts,
  getIsoWeekInfo,
  isoWeekDistance,
  parseIsoWeekStartMs,
  resolveActiveSeason,
  SEASON_1_START_MS,
  SEASON_DURATION_MS,
  seasonIdForTimestamp,
  toUtcDayKey
} from './seasons';

describe('rewards/seasons', () => {
  it('anchors Season 1 at 2026-10-01T00:00:00Z with 90-day quarterly duration', () => {
    expect(SEASON_1_START_MS).toBe(Date.UTC(2026, 9, 1, 0, 0, 0, 0));
    const s1 = resolveActiveSeason(SEASON_1_START_MS);
    expect(s1.id).toBe('season-1');
    expect(s1.number).toBe(1);
    expect(s1.endsAt - s1.startsAt).toBe(SEASON_DURATION_MS);
    expect(s1.isFinalWeek).toBe(false);
    expect(s1.isInCarryoverGrace).toBe(false);
  });

  it('detects final-week banner threshold and Season 2 carryover grace window', () => {
    const s1End = SEASON_1_START_MS + SEASON_DURATION_MS;
    expect(resolveActiveSeason(s1End - FINAL_WEEK_WINDOW_MS).isFinalWeek).toBe(true);
    expect(resolveActiveSeason(s1End - FINAL_WEEK_WINDOW_MS - 1).isFinalWeek).toBe(false);

    const s2GraceStart = resolveActiveSeason(s1End);
    expect(s2GraceStart.id).toBe('season-2');
    expect(s2GraceStart.isInCarryoverGrace).toBe(true);
    expect(resolveActiveSeason(s1End + CARRYOVER_GRACE_MS).isInCarryoverGrace).toBe(false);
  });

  it('supports remote season overrides when valid and ignores invalid bounds', () => {
    const override = {
      id: 'season-custom-9',
      number: 9,
      startsAt: Date.UTC(2027, 0, 1),
      endsAt: Date.UTC(2027, 2, 1)
    };
    const active = resolveActiveSeason(Date.UTC(2027, 0, 5), override);
    expect(active.id).toBe('season-custom-9');
    expect(active.number).toBe(9);
    expect(active.isInCarryoverGrace).toBe(true);
    expect(seasonIdForTimestamp(Date.UTC(2027, 0, 5), override)).toBe('season-custom-9');

    expect(seasonIdForTimestamp(SEASON_1_START_MS - 1_000)).toBe('pre-season-1');
    // Fallback when timestamp is outside override range
    expect(resolveActiveSeason(SEASON_1_START_MS, override).id).toBe('season-1');
  });

  it('assigns early activity to a valid remote season before the default start', () => {
    const startsAt = SEASON_1_START_MS - 2_000;
    const endsAt = SEASON_1_START_MS - 1_000;
    const override = { id: 'early-season', number: 1, startsAt, endsAt };

    expect(seasonIdForTimestamp(startsAt - 1, override)).toBe('pre-season-1');
    expect(seasonIdForTimestamp(startsAt, override)).toBe('early-season');
    expect(seasonIdForTimestamp(endsAt - 1, override)).toBe('early-season');
    expect(seasonIdForTimestamp(endsAt, override)).toBe('pre-season-1');
    expect(seasonIdForTimestamp(startsAt, { ...override, endsAt: startsAt })).toBe('pre-season-1');
  });

  it('computes UTC day keys, ISO weeks across year boundary, and exact week distances', () => {
    expect(toUtcDayKey(Date.UTC(2026, 9, 1, 23, 59, 59))).toBe('2026-10-01');
    expect(toUtcDayKey(-1)).toBe('1970-01-01');

    // Dec 31, 2026 is Thursday -> ISO week 2026-W53
    const dec31 = getIsoWeekInfo(Date.UTC(2026, 11, 31, 12, 0));
    expect(dec31.weekKey).toBe('2026-W53');
    const jan4 = getIsoWeekInfo(Date.UTC(2027, 0, 4, 12, 0));
    expect(jan4.weekKey).toBe('2027-W01');
    expect(isoWeekDistance(dec31.weekKey, jan4.weekKey)).toBe(1);
    expect(isoWeekDistance('2026-W51', dec31.weekKey)).toBe(2);
    expect(isoWeekDistance('invalid', '2027-W01')).toBe(0);
    expect(parseIsoWeekStartMs('bad')).toBeNull();
    expect(parseIsoWeekStartMs('2026-W55')).toBeNull();
  });

  it('formats countdown parts safely including negative/non-finite inputs', () => {
    expect(formatCountdownParts(2 * DAY_MS + 3 * 3_600_000 + 4 * 60_000 + 5_000)).toEqual({
      days: 2,
      hours: 3,
      minutes: 4,
      seconds: 5,
      urgent: true
    });
    expect(formatCountdownParts(10 * DAY_MS)).toEqual({
      days: 10,
      hours: 0,
      minutes: 0,
      seconds: 0,
      urgent: false
    });
    expect(formatCountdownParts(-500)).toEqual({ days: 0, hours: 0, minutes: 0, seconds: 0, urgent: false });
    expect(formatCountdownParts(Number.NaN)).toEqual({ days: 0, hours: 0, minutes: 0, seconds: 0, urgent: false });
  });
});
