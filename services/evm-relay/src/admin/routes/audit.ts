// GET /admin/api/audit?limit=<1..100>&cursor=<opaque>: one page of the change log, newest first. The settings instance
// keeps the log (src/audit.ts). The route reads it only.
//
// `appendAudit` is the writer of the routes whose change is in another Durable Object instance than the log (a chain
// control, a rebalance): it appends the entry after the change succeeded. When the append fails, the change stays
// applied, the route still answers `200` with `logged: false`, and the Worker writes one fixed log line with no value.
import type { AuditInput, AuditQuery, AuditRecordPage } from '../../audit';
import { ApiError, invalidRequest } from '../../errors';
import { json } from '../../http';
import { knownChainName } from '../chain-info';
import {
  AUDIT_PAGE_DEFAULT,
  AUDIT_PAGE_MAX,
  type AdminContext,
  type AdminHandler,
  type AuditResponse
} from '../contract';

const QUERY_KEYS: ReadonlySet<string> = new Set(['limit', 'cursor']);
const LIMIT = /^[1-9][0-9]{0,2}$/;
const CURSOR = /^[1-9][0-9]{0,15}$/;

/**
 * Append the entry of a change that another instance holds. True when the log has it. A failure is one fixed log line
 * and false: never an error of the route, because the change is applied already.
 */
export async function appendAudit(context: AdminContext, entry: Omit<AuditInput, 'by'>): Promise<boolean> {
  try {
    await context.settings.appendAudit({ ...entry, by: context.operator.email });
    return true;
  } catch {
    // A fixed text only.
    console.error('evm-relay: a change log entry could not be written.');
    return false;
  }
}

/** The one value of a query key, or null when the query does not have it. A repeated key is refused. */
function valueOf(params: URLSearchParams, key: string): string | null {
  const values = params.getAll(key);
  if (values.length > 1) throw invalidRequest(`${key} must be given once.`);
  return values[0] ?? null;
}

function limitOf(value: string | null): number {
  if (value === null) return AUDIT_PAGE_DEFAULT;
  const limit = Number(value);
  if (!LIMIT.test(value) || limit > AUDIT_PAGE_MAX) {
    throw invalidRequest(`limit must be an integer from 1 to ${AUDIT_PAGE_MAX}.`);
  }
  return limit;
}

/** The cursor is the `nextCursor` of an earlier page. Its form is not part of the contract. */
function cursorOf(value: string | null): number | null {
  if (value === null) return null;
  const before = Number(value);
  if (!CURSOR.test(value) || !Number.isSafeInteger(before)) throw invalidRequest('cursor is not a valid cursor.');
  return before;
}

function queryOf(context: AdminContext): AuditQuery {
  const params = context.url.searchParams;
  for (const key of params.keys()) {
    if (!QUERY_KEYS.has(key)) throw invalidRequest('The query has a key that is not limit or cursor.');
  }
  return { limit: limitOf(valueOf(params, 'limit')), before: cursorOf(valueOf(params, 'cursor')) };
}

export const audit: AdminHandler = async context => {
  const query = queryOf(context);
  let page: AuditRecordPage;
  try {
    page = await context.settings.auditPage(query);
  } catch {
    // A fixed text only.
    console.error('evm-relay: the change log could not be read.');
    throw new ApiError(503, 'service_unavailable', 'The service is not available.');
  }
  const body: AuditResponse = {
    entries: page.entries.map(entry => ({
      ...entry,
      chainName: entry.chainId === null ? null : knownChainName(entry.chainId)
    })),
    nextCursor: page.nextBefore === null ? null : String(page.nextBefore)
  };
  return json(body);
};
