// GET /admin/api/transactions?chainId=<id>&limit=<n>&before=<cursor>: one page of the transaction history of one
// chain's Sender. The route reads the Sender storage only and makes no RPC call.
import { invalidRequest } from '../../errors';
import { json } from '../../http';
import { chainOf } from '../../routes/account';
import { HISTORY_PAGE_MAX, type HistoryQuery } from '../../sender';
import type { AdminContext, AdminHandler, TransactionsResponse } from '../contract';

/** The page size when the query has no `limit`. */
export const DEFAULT_HISTORY_LIMIT = 25;

const QUERY_KEYS: ReadonlySet<string> = new Set(['chainId', 'limit', 'before']);
const LIMIT = /^[1-9][0-9]{0,2}$/;
const CURSOR = /^(0|[1-9][0-9]{0,15})$/;

/** The one value of a query key, or null when the query does not have it. A repeated key is refused. */
function valueOf(params: URLSearchParams, key: string): string | null {
  const values = params.getAll(key);
  if (values.length > 1) throw invalidRequest(`${key} must be given once.`);
  return values[0] ?? null;
}

function limitOf(value: string | null): number {
  if (value === null) return DEFAULT_HISTORY_LIMIT;
  const limit = Number(value);
  if (!LIMIT.test(value) || limit > HISTORY_PAGE_MAX) {
    throw invalidRequest(`limit must be an integer from 1 to ${HISTORY_PAGE_MAX}.`);
  }
  return limit;
}

function beforeOf(value: string | null): number | null {
  if (value === null) return null;
  const before = Number(value);
  if (!CURSOR.test(value) || !Number.isSafeInteger(before)) {
    throw invalidRequest('before must be a non-negative integer.');
  }
  return before;
}

/** The chain and the history query. Every key is checked before the Sender is asked. */
function queryOf(context: AdminContext): { chainId: number; query: HistoryQuery } {
  const params = context.url.searchParams;
  for (const key of params.keys()) {
    if (!QUERY_KEYS.has(key)) throw invalidRequest('The query has a key that is not chainId, limit or before.');
  }
  const chain = chainOf(context.config, valueOf(params, 'chainId'));
  return {
    chainId: chain.chainId,
    query: { limit: limitOf(valueOf(params, 'limit')), before: beforeOf(valueOf(params, 'before')) }
  };
}

export const transactions: AdminHandler = async context => {
  const { chainId, query } = queryOf(context);
  const page = await context.senders(chainId).history(query);
  const body: TransactionsResponse = { chainId, ...page };
  return json(body);
};
