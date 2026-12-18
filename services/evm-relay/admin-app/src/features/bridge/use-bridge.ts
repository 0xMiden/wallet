// The React hooks of the gas bridge flow. The flow itself is in bridge-controller.ts.
import { useSyncExternalStore } from 'react';

import { bridgeController } from './bridge-controller';
import type { BridgeSnapshot } from './bridge-controller';

/** The state of the one gas bridge flow of the page. */
export function useBridgeSnapshot(): BridgeSnapshot {
  return useSyncExternalStore(bridgeController.subscribe, bridgeController.getSnapshot);
}

/** The destination of the gas bridge that runs now, or null. A chain card shows "In progress" for it. */
export function useBridgeFlowTarget(): { toChainId: number } | null {
  const snapshot = useBridgeSnapshot();
  if (snapshot.flow.phase !== 'running' || snapshot.toChainId === null) return null;
  return { toChainId: snapshot.toChainId };
}
