/**
 * The backup signals that the wallet's own machinery raises (architecture doc
 * 7.3): a Guardian sync adopted a newer state, a transaction row reached
 * Completed. Both can happen in a realm other than the backend's. The Guardian
 * sync tick runs in the frontend (`useSyncTrigger`, the extension popup
 * included) and in the backend (the transaction loop); the transaction loop
 * runs in the backend realms. The backup keys live only in the backend realm.
 * So:
 * - A backend realm installs a handler at start (`Actions.init`), and a
 *   signal calls it directly.
 * - A realm with no handler (the extension popup) forwards the signal to the
 *   backend as a `BackupRefreshRequest`.
 *
 * The base URL comes from the network's wallet-config document, and a signal
 * can be raised before this realm hydrated its bridge config. So the check
 * here is only a cheap early exit: it drops a signal only when this realm's
 * snapshot has settled and gives no base URL. While the snapshot still loads,
 * the signal goes on, and the refresh it reaches (`runBackupRefresh`) waits
 * for the backend's hydration and makes the real check.
 *
 * This module is a leaf on purpose: it imports no vault, store or session, so
 * the Guardian and transaction modules can import it in every realm.
 */
import { hasAnyBadgeWitness, type BadgeId, type BadgeWitness } from 'lib/badges/types';
import type { IIntercomClient } from 'lib/intercom/client';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import {
  type BackupRefreshOutcome,
  type BackupRefreshReason,
  type BackupRefreshRequest,
  type BackupRefreshResponse,
  WalletMessageType
} from 'lib/shared/types';

import { isWalletApiEnabled } from './api-client';

/** The reasons the wallet's own machinery raises; the others come from the UI. */
export type BackupSignalReason = Extract<
  BackupRefreshReason,
  'guardian-adopt' | 'transaction-completed' | 'badges-changed'
>;

type SignalHandler = (
  reason: BackupSignalReason,
  badgeWitnesses?: Partial<Record<BadgeId, BadgeWitness>>
) => Promise<BackupRefreshOutcome | undefined> | BackupRefreshOutcome | undefined;

type TransactionCompletedListener = () => void;

let handler: SignalHandler | null = null;
const transactionCompletedListeners = new Set<TransactionCompletedListener>();

/** Subscribe to local transaction completions in this realm (e.g. balance refresh, #2518). */
export function onTransactionCompleted(listener: TransactionCompletedListener): () => void {
  transactionCompletedListeners.add(listener);
  return () => {
    transactionCompletedListeners.delete(listener);
  };
}

/** Install the backend realm's handler, or remove it with null. */
export function installBackupSignalHandler(next: SignalHandler | null): void {
  handler = next;
}

/** False only when this realm's bridge config has settled and gives no base URL. */
function mayBeEnabled(): boolean {
  return isWalletApiEnabled() || getBridgeConfigSnapshot().status === 'loading';
}

/** Hand `reason` to the handler, or forward it to the backend. Never throws, never waits. */
function signal(
  reason: BackupSignalReason,
  label: string,
  badgeWitnesses?: Partial<Record<BadgeId, BadgeWitness>>
): Promise<BackupRefreshOutcome | null> {
  try {
    const hasWitnesses = hasAnyBadgeWitness(badgeWitnesses);
    if (!mayBeEnabled() && !hasWitnesses) return Promise.resolve(null);
    if (handler !== null) {
      const result = hasWitnesses ? handler(reason, badgeWitnesses) : handler(reason);
      return Promise.resolve(result).then(
        (outcome: BackupRefreshOutcome | undefined) => outcome ?? null,
        error => {
          console.warn(`[backup] the ${label} signal failed`, error);
          return null;
        }
      );
    }
    const request: BackupRefreshRequest = hasWitnesses
      ? { type: WalletMessageType.BackupRefreshRequest, reason, badgeWitnesses }
      : { type: WalletMessageType.BackupRefreshRequest, reason };
    return getForwarder()
      .then(client => client.request(request))
      .then(
        (response: BackupRefreshResponse | null | undefined) =>
          response?.type === WalletMessageType.BackupRefreshResponse ? response.outcome : null,
        error => {
          console.warn(`[backup] the ${label} signal was not delivered`, error);
          return null;
        }
      );
  } catch (error) {
    console.warn(`[backup] the ${label} signal failed`, error);
    return Promise.resolve(null);
  }
}

let forwarder: Promise<IIntercomClient> | null = null;

/** A lazy intercom client of this realm, loaded only where no handler is installed. */
function getForwarder(): Promise<IIntercomClient> {
  if (forwarder === null) {
    forwarder = import('lib/intercom/client').then(module => module.createIntercomClient());
  }
  return forwarder;
}

/**
 * The Guardian sync replaced this device's copy of an account with a newer
 * state, which in normal use means another device made a transaction. Asks for
 * a history read. Never throws, never waits, and does nothing when the backup
 * is off.
 */
export function signalGuardianStateAdopted(): void {
  signal('guardian-adopt', 'Guardian adoption');
}

/**
 * A transaction row of this device reached Completed. Asks for a history flush
 * at once, with no quiet period. Never throws, never waits, and does nothing
 * when the backup is off.
 */
export function signalTransactionCompleted(): void {
  for (const listener of transactionCompletedListeners) {
    try {
      listener();
    } catch (error) {
      console.warn('[backup] transaction completion listener failed', error);
    }
  }
  signal('transaction-completed', 'transaction completion');
}

/**
 * Mainnet badge awards, viewed flags, or verified witnesses changed on this
 * device. Saves witnesses into Vault even when wallet-api is off, and schedules a
 * jittered upload when wallet-api is enabled. Never throws or waits.
 */
export function signalBadgesChanged(
  witnesses?: Partial<Record<BadgeId, BadgeWitness>>
): Promise<BackupRefreshOutcome | null> {
  return signal('badges-changed', 'badge change', witnesses);
}
