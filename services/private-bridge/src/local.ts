// The variables for `wrangler dev`. A deployed Worker has none of them, and a wrong one cannot make it less safe.
import { FUNDING_DEADLINE_MS } from './state';

const LOOPBACK: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost']);

/**
 * The URL of the remote prover. The prover gets the private note, so LOCAL_PROVER_URL can only select a loopback
 * address. The local runtime needs it, because the prover refuses HTTP/1.1.
 */
export function proverUrlOf(local: string | undefined, remote: string): string {
  if (local === undefined || !URL.canParse(local)) return remote;
  const { protocol, hostname, origin } = new URL(local);
  return protocol === 'http:' && LOOPBACK.has(hostname) ? origin : remote;
}

/** The funding deadline. LOCAL_FUNDING_DEADLINE_MS can only make it shorter, so a check does not wait an hour. */
export function fundingDeadlineOf(local: string | undefined): number {
  const value = Number(local);
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, FUNDING_DEADLINE_MS) : FUNDING_DEADLINE_MS;
}
