import { assertSepoliaBurnCurrent, bridgeOperationOf, isSepoliaBurn } from 'lib/bridge/operation';
import { isUnlocked, store } from 'lib/miden/back/store';
import type { ITransaction } from 'lib/miden/db/types';

/** Synchronous, including inside the signing hold. Consult the processor's live vault session, never UI state. */
export function assertQueuedSepoliaCurrent(row: ITransaction): void {
  assertSepoliaBurnCurrent(row);
  const state = store.getState();
  if (!isUnlocked(state) || !state.unlockId || state.unlockId !== bridgeOperationOf(row)?.sepoliaBurn?.unlockId) {
    throw new Error('Circle withdrawal requires a new review');
  }
}

export function sepoliaApproval(row: ITransaction) {
  if (!isSepoliaBurn(row)) return;
  assertQueuedSepoliaCurrent(row);
  const operation = bridgeOperationOf(row);
  const binding = operation?.sepoliaBurn;
  const validity = operation?.review.quote?.validity;
  if (!binding || validity?.kind !== 'time') throw new Error('Circle live review unavailable');
  const expiresAt = Math.min(binding.expiresAt, validity.expiresAt);
  return { expiresAt, assertCurrent: () => assertQueuedSepoliaCurrent(row) };
}
