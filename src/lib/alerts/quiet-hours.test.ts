import { detectLocalTimezone } from './constants';
import { isValidIanaTimezone, isWithinQuietHours, localMinutesInTimezone } from './quiet-hours';

describe('alerts quiet hours evaluation', () => {
  it('evaluates overnight quiet hours accurately in the configured IANA timezone', () => {
    const quiet = {
      enabled: true,
      startMin: 22 * 60,
      endMin: 8 * 60,
      allowUrgent: true,
      timezone: 'America/New_York'
    };

    // 2026-01-15T04:30:00Z => 23:30 EST (inside 22:00 -> 08:00)
    const nightUtc = Date.UTC(2026, 0, 15, 4, 30, 0);
    expect(localMinutesInTimezone(nightUtc, 'America/New_York')).toBe(23 * 60 + 30);
    expect(isWithinQuietHours(quiet, nightUtc)).toBe(true);

    // 2026-01-15T15:00:00Z => 10:00 EST (outside 22:00 -> 08:00)
    const dayUtc = Date.UTC(2026, 0, 15, 15, 0, 0);
    expect(localMinutesInTimezone(dayUtc, 'America/New_York')).toBe(10 * 60);
    expect(isWithinQuietHours(quiet, dayUtc)).toBe(false);

    // 2026-07-15T03:00:00Z => 23:00 EDT (DST handled cleanly)
    const summerNightUtc = Date.UTC(2026, 6, 15, 3, 0, 0);
    expect(localMinutesInTimezone(summerNightUtc, 'America/New_York')).toBe(23 * 60);
    expect(isWithinQuietHours(quiet, summerNightUtc)).toBe(true);
  });

  it('uses the local timezone instead of UTC when Intl supplies a valid zone', () => {
    const options = new Intl.DateTimeFormat().resolvedOptions();
    const resolvedOptions = jest.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions');
    try {
      resolvedOptions.mockReturnValueOnce({ ...options, timeZone: 'Pacific/Auckland' });
      expect(detectLocalTimezone()).toBe('Pacific/Auckland');
    } finally {
      resolvedOptions.mockRestore();
    }
  });

  it('handles same-day windows, full-day quiet mode, disabled mode, and invalid timezones safely', () => {
    expect(
      isWithinQuietHours({ enabled: false, startMin: 0, endMin: 1200, allowUrgent: true, timezone: 'UTC' }, 0)
    ).toBe(false);
    expect(
      isWithinQuietHours(
        { enabled: true, startMin: 100, endMin: 100, allowUrgent: true, timezone: 'UTC' },
        Date.UTC(2026, 0, 1, 12, 0)
      )
    ).toBe(true);
    expect(
      isWithinQuietHours(
        { enabled: true, startMin: 600, endMin: 720, allowUrgent: true, timezone: 'UTC' },
        Date.UTC(2026, 0, 1, 10, 30)
      )
    ).toBe(true);

    expect(isValidIanaTimezone('')).toBe(false);
    expect(isValidIanaTimezone('Invalid/Mars_Time')).toBe(false);
    expect(isValidIanaTimezone('UTC')).toBe(true);
    expect(localMinutesInTimezone(Date.UTC(2026, 0, 1, 5, 15), 'Invalid/Zone')).toBe(5 * 60 + 15);
    expect(localMinutesInTimezone(Date.UTC(2026, 0, 1, 0, 5), 'UTC')).toBe(5);

    const spy = jest.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    spy.mockReturnValueOnce([]).mockReturnValueOnce([
      { type: 'hour', value: 'bad' },
      { type: 'minute', value: 'bad' }
    ]);
    expect(localMinutesInTimezone(0, 'UTC')).toBe(0);
    expect(localMinutesInTimezone(0, 'UTC')).toBe(0);
    spy.mockRestore();
  });
});
