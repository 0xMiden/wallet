import { useEffect } from 'react';

/**
 * Refreshes the target burner snapshot whenever a Perps sub-screen mounts
 * or its target burner index changes under the shared `PerpsRuntimeProvider`.
 */
export function useRefreshBurnerSnapshot(
  burnerIndex: number | undefined,
  refreshSnapshot: (burnerIndex?: number) => Promise<void>
): void {
  useEffect(() => {
    if (burnerIndex === undefined) return;
    void refreshSnapshot(burnerIndex);
  }, [burnerIndex, refreshSnapshot]);
}
