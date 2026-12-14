import { readRewards } from 'lib/remote-config/schema';
import { selectRewardsConfig } from 'lib/remote-config/values';

describe('rewards/remote-config', () => {
  it('parses valid rewards config and returns undefined (fail-safe) on malformed inputs', () => {
    expect(readRewards(undefined)).toBeUndefined();
    expect(readRewards('invalid')).toBeUndefined();
    expect(readRewards({ enabled: 'yes' })).toBeUndefined();
    expect(
      readRewards({
        enabled: true,
        season: { id: 's1', number: 0, startsAt: 10, endsAt: 20 } // invalid season number < 1
      })
    ).toBeUndefined();
    expect(
      readRewards({
        enabled: true,
        season: { id: 's1', number: 1, startsAt: 20, endsAt: 10 } // endsAt <= startsAt
      })
    ).toBeUndefined();
    expect(readRewards({ enabled: true, obsidianOmitsBuilder: 'nope' })).toBeUndefined();

    const parsed = readRewards({
      enabled: true,
      season: { id: 'season-2', number: 2, startsAt: 1000, endsAt: 2000 },
      obsidianOmitsBuilder: true
    });
    expect(parsed).toEqual({
      enabled: true,
      season: { id: 'season-2', number: 2, startsAt: 1000, endsAt: 2000 },
      obsidianOmitsBuilder: true
    });
  });

  it.each([
    { season: 'invalid' },
    { season: { id: 's1', number: 1, startsAt: 20, endsAt: 10 } },
    { obsidianOmitsBuilder: 'invalid' }
  ])('preserves an explicit disable with malformed optional fields %j', fields => {
    expect(readRewards({ enabled: false, ...fields })).toEqual({ enabled: false });
  });

  it('selectRewardsConfig safely reads BridgeConfigSnapshot', () => {
    expect(selectRewardsConfig(null)).toBeNull();
    expect(selectRewardsConfig({ config: { rewards: { enabled: true } } } as any)).toEqual({ enabled: true });
  });
});
