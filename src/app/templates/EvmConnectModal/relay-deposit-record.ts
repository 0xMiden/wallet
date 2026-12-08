/**
 * The form state that a pending relay deposit keeps (`PendingRelayDeposit.form`), so the deposit screen can open
 * again on that deposit, and the start turn that lets one page only start the bridge of a pending deposit.
 */
import {
  type PendingRelayDeposit,
  parsePendingRelayDeposit,
  parsePendingRelayDeposits,
  pendingRelayDepositsKey,
  removePendingRelayDeposit
} from 'lib/evm-relay/pending-deposit';
import { fetchFromStorage, inStorageTurn } from 'lib/miden/front/storage';
import * as Repo from 'lib/miden/repo';

import type { DepositToken } from './deposit-token';

/**
 * A route that a relay source can take: Agglayer, Epoch or Circle xReserve (`usdcx`). The pending record keeps the
 * route as an id that the relay library does not read; `decodeRoute` checks that a stored id is one of these.
 */
export type RelayRoute = 'agglayer' | 'epoch' | 'usdcx';

/** The deposit screen's form for one pending deposit. */
export interface RelayDepositForm {
  token: DepositToken;
  chainId: number;
  route: RelayRoute;
  /** The typed amount, decimal text. */
  amount: string;
}

const AMOUNT_TEXT = /^[0-9]+(\.[0-9]+)?$/;
const EPOCH_KEY = /^[A-Za-z0-9_-]{1,32}$/;
const CONTRACT = /^0x[0-9a-f]{40}$/;

function encodeToken(token: DepositToken): { tokenKind: string; tokenId: string } {
  if (typeof token === 'string') return { tokenKind: token, tokenId: '' };
  switch (token.kind) {
    case 'epoch':
      return { tokenKind: 'epoch', tokenId: token.key };
    case 'erc20':
      return { tokenKind: 'erc20', tokenId: token.contractAddress };
  }
}

function decodeToken(kind: string | undefined, id: string | undefined): DepositToken | null {
  switch (kind) {
    case 'ETH':
    case 'USDC':
    case 'CIRCLE_USDC':
      return kind;
    case 'epoch':
      return id !== undefined && EPOCH_KEY.test(id) ? { kind: 'epoch', key: id } : null;
    case 'erc20': {
      if (id === undefined || !CONTRACT.test(id)) return null;
      const contractAddress: `0x${string}` = `0x${id.slice(2)}`;
      return { kind: 'erc20', contractAddress };
    }
    default:
      return null;
  }
}

function decodeRoute(route: string | undefined): RelayRoute | null {
  switch (route) {
    case 'agglayer':
    case 'epoch':
    case 'usdcx':
      return route;
    default:
      return null;
  }
}

/** The route of a pending deposit, or null when there is no deposit or its route id is not one the screen knows. */
export function relayRouteOf(deposit: Pick<PendingRelayDeposit, 'route'> | null): RelayRoute | null {
  return deposit === null ? null : decodeRoute(deposit.route);
}

/** The fields of a pending deposit that the screen saves, with the route of the screen. */
export type RelayDepositFields = Omit<PendingRelayDeposit, 'route'> & { route: RelayRoute };

/**
 * The pending deposit record of `fields`, as the strict parser of the record reads it, or null when the record cannot
 * hold it (a route that the parser does not take, or a field that does not parse).
 */
export function pendingRelayDepositOf(fields: RelayDepositFields): PendingRelayDeposit | null {
  return parsePendingRelayDeposit(fields, fields.accountPublicKey);
}

/** The form as the strings that `PendingRelayDeposit.form` keeps. */
export function encodeRelayDepositForm(form: RelayDepositForm): Record<string, string> {
  return { ...encodeToken(form.token), chainId: String(form.chainId), route: form.route, amount: form.amount };
}

/** The form that `encodeRelayDepositForm` wrote, or null when `form` is missing or does not read back exactly. */
export function decodeRelayDepositForm(form: Record<string, string> | undefined): RelayDepositForm | null {
  if (form === undefined) return null;
  const token = decodeToken(form.tokenKind, form.tokenId);
  const route = decodeRoute(form.route);
  const chainId = Number(form.chainId);
  const amount = form.amount;
  if (token === null || route === null || amount === undefined || !AMOUNT_TEXT.test(amount)) return null;
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return null;
  return { token, chainId, route, amount };
}

/**
 * What a start of a pending deposit did: it made the tracking row (`started`), it made none (`not-started`), or the
 * deposit was not there (`gone`: another page started it, or the user removed it).
 */
export type PendingDepositStart = 'started' | 'not-started' | 'gone';

export async function trackedRelayDepositId(deposit: PendingRelayDeposit): Promise<string | undefined> {
  const row = await Repo.transactions.get(deposit.id);
  if (row === undefined) return undefined;
  if (row.type !== 'bridged-receive' || row.accountId !== deposit.accountPublicKey) {
    throw new Error('Pending relay deposit does not match its tracking row');
  }
  return row.id;
}

/**
 * Runs `start` for the pending deposit `id` of an account as one named storage turn, under the Web Lock of that name,
 * which every extension surface shares: two pages cannot both start one deposit. `start` creates the tracking row and
 * says whether it did. The record stays stored while `start` runs and is removed only when the row exists, so a page
 * that ends before the row exists leaves the record for the next open. A `start` that throws leaves the record too,
 * and its error goes to the caller.
 *
 * The turn has a name of its own: `removePendingRelayDeposit` takes the turn of the list, and Web Locks do not nest.
 * A removal that fails after the row exists is logged only: the row is the deposit now, and the record is at most a
 * stale entry that the user can remove.
 */
export async function startPendingRelayDeposit(
  accountPublicKey: string,
  id: string,
  start: (deposit: PendingRelayDeposit) => Promise<boolean>
): Promise<PendingDepositStart> {
  const key = pendingRelayDepositsKey(accountPublicKey);
  return inStorageTurn(`${key}:start:${id}`, async () => {
    const deposits = parsePendingRelayDeposits(await fetchFromStorage(key), accountPublicKey);
    const pending = deposits.find(deposit => deposit.id === id);
    if (pending === undefined) return 'gone';
    if (!(await start(pending))) return 'not-started';
    try {
      await removePendingRelayDeposit(accountPublicKey, id);
    } catch (err) {
      console.error('[relay-deposit-record] the started deposit could not be removed from the pending list', err);
    }
    return 'started';
  });
}
