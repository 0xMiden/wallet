// The React hooks of the rebalance flow. The flow itself is in rebalance-controller.ts.
import { useSyncExternalStore } from 'react';

import { rebalanceController } from './rebalance-controller';
import type { RebalanceSnapshot, RebalanceTarget } from './rebalance-controller';

/** The state of the one rebalance flow of the page. */
export function useRebalanceSnapshot(): RebalanceSnapshot {
  return useSyncExternalStore(rebalanceController.subscribe, rebalanceController.getSnapshot);
}

/**
 * The chain and the token of the rebalance that runs now, or null. A chain card can use it to show "In progress" on
 * the Rebalance action of that token.
 */
export function useRebalanceFlowTarget(): RebalanceTarget | null {
  const snapshot = useRebalanceSnapshot();
  return snapshot.flow.phase === 'running' ? snapshot.target : null;
}
