import type { PendingRelayDeposit } from 'lib/evm-relay/pending-deposit';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { selectRelayChain } from 'lib/remote-config/values';
import { getBridgeNetworkByChainId } from 'screens/send-flow/bridge-networks';

/** The route of the deposit screen. */
export const DEPOSIT_SCREEN_PATH = '/bridge/deposit';

/** The route parameter that names the pending deposit the deposit screen opens on. */
export const PENDING_DEPOSIT_PARAM = 'pending';

/** The route parameter that requests a fresh deposit flow even when `/bridge/deposit` is retained under a slide page. */
export const NEW_DEPOSIT_PARAM = 'new';

/** The deposit screen, opened on the pending deposit `id`. */
export function pendingDepositPath(id: string): string {
  return `${DEPOSIT_SCREEN_PATH}?${PENDING_DEPOSIT_PARAM}=${encodeURIComponent(id)}`;
}

/** The deposit screen, explicitly requesting a fresh deposit form. */
export function newDepositPath(): string {
  return `${DEPOSIT_SCREEN_PATH}?${NEW_DEPOSIT_PARAM}=1`;
}

/** The route parameter of a retry of a failed deposit. The other parameters are the fields of the form to open on. */
export const RETRY_DEPOSIT_PARAM = 'retry';

/** The deposit screen, opened on a new form with `fields` (`encodeRelayDepositForm`). */
export function retryDepositPath(fields: Record<string, string>): string {
  const params = new URLSearchParams({ ...fields, [RETRY_DEPOSIT_PARAM]: '1' });
  return `${DEPOSIT_SCREEN_PATH}?${params.toString()}`;
}

/** The form fields that `retryDepositPath` wrote, or undefined when `search` is not a retry. */
export function retryDepositFieldsOf(search: string): Record<string, string> | undefined {
  const params = new URLSearchParams(search);
  return params.has(RETRY_DEPOSIT_PARAM) ? Object.fromEntries(params) : undefined;
}

/** The route prefix of the deposit page of a NEAR Intents tracking row (`/receive/near-intents/:rowId`). */
export const NEAR_INTENTS_DEPOSIT_PATH = '/receive/near-intents';

/** The deposit page of the NEAR Intents tracking row `rowId`: its address, its progress and its outcome. */
export function nearIntentsDepositPath(rowId: string): string {
  return `${NEAR_INTENTS_DEPOSIT_PATH}/${encodeURIComponent(rowId)}`;
}

/** True when `pathname` is the deposit screen. */
export function isDepositScreenPath(pathname: string): boolean {
  return pathname === DEPOSIT_SCREEN_PATH || pathname.startsWith(`${DEPOSIT_SCREEN_PATH}/`);
}

/**
 * The pending deposits on a chain that the relay serves now, in their order. A deposit on another chain is not
 * shown and not read: the relay is off, or it does not serve that chain any more.
 */
export function servedPendingDeposits(
  deposits: readonly PendingRelayDeposit[],
  snapshot: BridgeConfigSnapshot
): PendingRelayDeposit[] {
  return deposits.filter(deposit => selectRelayChain(snapshot, deposit.chainId) !== null);
}

/** The name of the source network of a deposit, as the user reads it. The chain id when the wallet has no name. */
export function depositNetworkName(chainId: number): string {
  return getBridgeNetworkByChainId(chainId)?.name ?? String(chainId);
}
