import { useCallback, useEffect, useReducer } from 'react';

import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectRewardsConfig } from 'lib/remote-config/values';
import { formatCountdownParts, resolveActiveSeason } from 'lib/rewards/seasons';
import type { RewardsPersistedState, RewardsRemoteSeasonOverride } from 'lib/rewards/types';

function projectSeason(state: RewardsPersistedState | null, override?: RewardsRemoteSeasonOverride) {
  const nowMs = Math.max(Date.now(), state?.highWaterNowMs ?? 0);
  const season = resolveActiveSeason(nowMs, override);
  const currentState =
    state?.seasonId === season.id &&
    (state.seasonNumber ?? season.number) === season.number &&
    (state.seasonStartsAt ?? season.startsAt) === season.startsAt &&
    (state.seasonEndsAt ?? season.endsAt) === season.endsAt
      ? state
      : null;
  return { nowMs, season, currentState, countdown: formatCountdownParts(season.endsAt - nowMs) };
}

export function useRewardsSeason(state: RewardsPersistedState | null, enabled = true) {
  const bridgeSnapshot = useBridgeConfigSnapshot({ load: false });
  const override = selectRewardsConfig(bridgeSnapshot)?.season;
  const [revision, refresh] = useReducer(value => value + 1, 0);
  const readCurrent = useCallback(() => projectSeason(state, override), [state, override]);
  const projection = readCurrent();
  const { nowMs, season } = projection;
  const boundary =
    override && override.startsAt > nowMs && override.endsAt > override.startsAt
      ? Math.min(season.endsAt, override.startsAt)
      : season.endsAt;

  useEffect(() => {
    if (!enabled) return;
    // The season can outlast the largest delay supported by browser timers.
    const id = setTimeout(refresh, Math.min(2_147_483_647, Math.max(0, boundary - Date.now())));
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearTimeout(id);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [boundary, enabled, revision]);

  return { projection, readCurrent };
}
