// The RPC endpoint of each chain: the cell of the chains card, the checks of the sheet, and its sentences. Pure.
//
// The rules (the contract is RpcView and POST /admin/api/rpc of src/admin/contract.ts):
// - The URL of an endpoint is a secret (it usually holds an API key). The Worker never sends it back; the page knows
//   only the host. No sentence of this file holds a URL that the operator typed.
// - The page checks the URL and the chain id before the request, with the rules that it can know. The Worker is the
//   authority: it calls `eth_chainId` on the endpoint, and its refusal shows as it is.
// - A chain whose `rpc` is null comes from a Worker that cannot change endpoints: no action, one muted line.
// - A reset removes the endpoint set here: the deploy endpoint applies again when there is one, else the Worker stops
//   serving the chain.
import type { Chain, RpcView } from '../../lib/api';
import { writeErrorText } from '../../lib/control-model';
import { ApiError, errorText, isSessionError } from '../../lib/errors';
import { relativeTime } from '../../lib/format';

/** The most characters of an endpoint URL. */
export const MAX_RPC_URL = 2048;

/** The line of a Worker that sends no `rpc` field. */
export const RPC_OLD_TEXT = 'This Worker cannot change RPC endpoints yet. Deploy a new version.';

/** What the operator must know before they trust an endpoint. */
export const RPC_TRUST_TEXT =
  'Use an endpoint that the team controls or trusts. The relayer reads fees, simulation results and receipts from it.';

/** What happens when the Worker serves a new chain. */
export const RPC_ADD_TEXT =
  'The Worker starts to serve this chain. A wallet uses it only when the wallet config lists the chain.';

/** Why the page does not show the URL again. */
export const RPC_SECRET_TEXT = 'The URL can hold an API key. The Worker keeps it and shows only its host.';

export const RPC_BUSY_LABEL = 'Checking the endpoint…';

const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

/** The problem of a URL that the operator typed, or null when the page can send it. */
export function checkRpcUrl(input: string): string | null {
  const value = input.trim();
  if (value === '') return 'Enter the URL of the endpoint.';
  if (value.length > MAX_RPC_URL) return `The URL is longer than ${MAX_RPC_URL} characters.`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'Enter a full URL that starts with https://.';
  }
  if (url.protocol !== 'https:') return 'The endpoint must use https.';
  if (url.username !== '' || url.password !== '') {
    return 'Remove the user name and the password from the URL. Put an API key in the path or the query.';
  }
  const host = url.hostname.toLowerCase();
  const ip = IPV4_RE.test(host) || host.startsWith('[');
  if (ip || host === 'localhost' || host.endsWith('.localhost') || !host.includes('.')) {
    return 'Use a public host name, not an IP address or localhost.';
  }
  return null;
}

/** The chain id that the operator typed, or the problem. `served`: the chain ids of the overview. */
export function checkChainId(
  input: string,
  served: readonly number[]
): { chainId: number | null; error: string | null } {
  const value = input.trim();
  if (value === '') return { chainId: null, error: 'Enter the chain ID.' };
  const chainId = Number(value);
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(chainId)) {
    return { chainId: null, error: 'The chain ID must be a positive whole number.' };
  }
  if (served.includes(chainId)) {
    return { chainId: null, error: `The relay serves chain ${chainId} already. Edit the endpoint on its row.` };
  }
  return { chainId, error: null };
}

/** The badge of the source of an endpoint. */
export function rpcSourceText(rpc: RpcView): string {
  return rpc.source === 'dashboard' ? 'Set here' : 'Deploy config';
}

/** Who set the endpoint here and when, or null when the deploy config gives it. */
export function rpcChangeText(rpc: RpcView, now: number): string | null {
  if (rpc.source !== 'dashboard') return null;
  if (rpc.change === null) return 'Set here';
  return `Set by ${rpc.change.by}, ${relativeTime(rpc.change.at, now)}`;
}

export type RpcCellView =
  | { kind: 'old'; text: string }
  | {
      kind: 'ok';
      host: string;
      /** The badge: `Set here` or `Deploy config`. */
      source: string;
      setHere: boolean;
      /** Who set the endpoint here and when, next to the badge: `ops@miden.team, 4 min ago`. */
      detail: string | null;
      editLabel: string;
    };

/** The RPC endpoint cell of a chain row. */
export function rpcCellView(chain: Chain, now: number): RpcCellView {
  const rpc = chain.rpc;
  if (rpc === null) return { kind: 'old', text: RPC_OLD_TEXT };
  const setHere = rpc.source === 'dashboard';
  return {
    kind: 'ok',
    host: rpc.host,
    source: rpcSourceText(rpc),
    setHere,
    detail: setHere && rpc.change !== null ? `${rpc.change.by}, ${relativeTime(rpc.change.at, now)}` : null,
    editLabel: `Edit the RPC endpoint of ${chain.name}`
  };
}

/** True when the Worker can change endpoints: a chain has an `rpc` field, or no chain tells (no chain served). */
export function rpcSupported(chains: readonly Chain[]): boolean {
  return chains.length === 0 || chains.some(chain => chain.rpc !== null);
}

/** What a reset of the endpoint set here does: go back to the deploy endpoint, or stop serving the chain. */
export interface RpcRemoveView {
  kind: 'reset' | 'remove';
  label: string;
  title: string;
  points: string[];
  confirmLabel: string;
}

/** The reset action of the sheet. Null when the endpoint comes from the deploy config (nothing to reset). */
export function rpcRemoveView(rpc: RpcView | null, chainName: string): RpcRemoveView | null {
  if (rpc === null || rpc.source !== 'dashboard') return null;
  if (rpc.hasDeploy) {
    return {
      kind: 'reset',
      label: 'Reset to deploy endpoint',
      title: `Reset the endpoint of ${chainName}`,
      points: [
        'The Worker removes the endpoint set here.',
        `Relays, quotes and balances of ${chainName} use the endpoint of the deploy config again.`
      ],
      confirmLabel: 'Reset'
    };
  }
  return {
    kind: 'remove',
    label: 'Remove chain',
    title: `Remove ${chainName}`,
    points: [
      `The Worker stops serving ${chainName}. Deposits on it are not possible until an endpoint is set again.`,
      'The deploy config has no endpoint for this chain.'
    ],
    confirmLabel: `Remove ${chainName}`
  };
}

/** The sentence under the URL field: what a save does. */
export function rpcWhatText(chainId: number | null): string {
  const chain = chainId === null ? 'the chain' : `chain ${chainId}`;
  return `The Worker checks that the endpoint answers for ${chain}. Relays, quotes and balances of this chain then use it.`;
}

/** The title of the sheet. */
export function rpcSheetTitle(chainName: string | null): string {
  return chainName === null ? 'Add a chain' : `RPC endpoint of ${chainName}`;
}

/**
 * The text of a failed endpoint write. The Worker message of a refusal shows as it is: it says what is wrong with the
 * endpoint (a bad URL, a chain mismatch, a config refusal). An answer that never came can have changed the endpoint.
 */
export function rpcErrorText(error: unknown): string {
  if (!(error instanceof ApiError) || isSessionError(error)) return errorText(error);
  if (error.kind === 'network' || error.kind === 'shape') return writeErrorText(error);
  if (error.status === 404) return RPC_OLD_TEXT;
  switch (error.code) {
    case 'invalid_request':
      return error.detail === '' ? 'The Worker refused the endpoint.' : error.detail;
    case 'rpc_unavailable':
      return 'The endpoint did not answer. Check the URL and try again.';
    case 'busy':
      return 'The chain has pending relays. Wait until they end, then try again.';
    default:
      return errorText(error);
  }
}

/**
 * Remove every copy of a secret from a text before the page shows it. The Worker never sends the URL back; this is a
 * second guard, so a changed Worker cannot put the URL on the screen.
 */
export function redactSecret(text: string, secret: string): string {
  const value = secret.trim();
  if (value.length < 8) return text;
  return text.split(value).join('the endpoint');
}

/** What a write did, for the toast. */
export type RpcOutcome = 'set' | 'added' | 'reset' | 'removed';

/** The outcome of a write that succeeded, from the request and the answer. */
export function rpcOutcome(adding: boolean, url: string | null, answer: RpcView | null): RpcOutcome {
  if (url !== null) return adding ? 'added' : 'set';
  return answer === null ? 'removed' : 'reset';
}

/** The toast of a write that succeeded. */
export function rpcDoneText(outcome: RpcOutcome, chainName: string, chainId: number, rpc: RpcView | null): string {
  switch (outcome) {
    case 'added':
      return `The relay serves chain ${chainId} now.`;
    case 'set':
      return rpc === null ? `The endpoint of ${chainName} is saved.` : `The endpoint of ${chainName} is ${rpc.host}.`;
    case 'reset':
      return `${chainName} uses its deploy endpoint again.`;
    default:
      return `The relay no longer serves ${chainName}.`;
  }
}
