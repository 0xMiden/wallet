// The stored sender of the alerts, as the Worker uses it: open the sealed refresh token with the Google client secret,
// and remove a sender whose permission Google refused. A stored sender that does not open (for example after a change
// of the client secret) is the same as no sender: the Worker cannot use it.
import { open } from './seal';
import { RELAY_OPERATOR, type AlertStoreClient, type StoredSender } from './store';
import type { AdminGoogleAuth } from '../config';

/** The dashboard page of the Worker, on the origin of the redirect URI of the `google` provider (ADMIN_ORIGIN). */
export function dashboardUrlOf(auth: AdminGoogleAuth): string {
  return new URL('/admin/', auth.redirectUri).href;
}

/** The line of the change log entry when the Worker removes the sender. */
export const REFUSED_DETAIL = 'Google refused the permission.';

/** A stored sender with its refresh token in the clear. Keep it in memory only. */
export interface OpenSender {
  email: string;
  at: number;
  sealedToken: string;
  refreshToken: string;
}

/** The sender with its refresh token, or null when there is no sender or its token does not open with the secret. */
export async function openSender(stored: StoredSender | null, clientSecret: string): Promise<OpenSender | null> {
  if (stored === null) return null;
  const refreshToken = await open(clientSecret, stored.sealedToken);
  if (refreshToken === null) return null;
  return { email: stored.email, at: stored.at, sealedToken: stored.sealedToken, refreshToken };
}

/**
 * Remove the sender after Google refused its permission (`revoked` or `unauthorized`), with a change log entry by
 * RELAY_OPERATOR. Only the sender of `sealedToken` is removed: a sender that an operator connected again in the
 * meantime stays. It never throws; a failure is one fixed log line.
 */
export async function removeRefusedSender(alerts: AlertStoreClient, sealedToken: string): Promise<void> {
  try {
    await alerts.disconnectSender({ by: RELAY_OPERATOR, details: [REFUSED_DETAIL], onlyToken: sealedToken });
    console.warn('evm-relay: Google refused the permission of the alert sender; the sender is removed.');
  } catch {
    console.error('evm-relay: the alert sender could not be removed after Google refused its permission.');
  }
}
