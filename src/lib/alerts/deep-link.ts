/**
 * Closed allowlist sanitizer for all internal local & push notification deep-links.
 * Blocks external schemes, path traversal, open redirects, sensitive flows (`/send`, withdrawals,
 * developer/reset routes, browser webviews), and unwhitelisted query parameters.
 */

export type AlertDeepLinkAction = 'add-margin' | 'close' | 'tpsl' | 'trade';

export interface ParsedAlertDeepLink {
  pathname: string;
  search: string;
  fullRoute: string;
  action?: AlertDeepLinkAction;
  side?: 'long' | 'short' | '0' | '1';
  alertId?: string;
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const ALERT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TOKEN_ID_RE = /^(?:MIDEN|0x[0-9a-fA-F]{30}|[A-Za-z0-9_-]{1,64})$/;
const COIN_RE = /^[A-Z0-9-]{1,24}$/;
const UINT_RE = /^(?:0|[1-9][0-9]{0,9})$/;
const NEAR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FILTER_RE = /^(?:all|urgent|prices|perps|predictions|wallet)$/;
const HUB_TAB_RE = /^(?:inbox|rules|settings)$/;

function appendAlertId(params: URLSearchParams, out: URLSearchParams): void {
  const alertId = params.get('alertId');
  if (alertId && ALERT_ID_RE.test(alertId)) {
    out.set('alertId', alertId);
  }
}

function buildResult(
  pathname: string,
  out: URLSearchParams,
  extras?: Partial<ParsedAlertDeepLink>
): ParsedAlertDeepLink {
  const qs = out.toString();
  const search = qs ? `?${qs}` : '';
  return {
    pathname,
    search,
    fullRoute: `${pathname}${search}`,
    ...extras
  };
}

/**
 * Parses and sanitizes an alert deep-link route against the closed allowlist.
 * Never throws; returns `/` for any invalid or blocked route.
 */
export function parseAlertDeepLink(raw: unknown): ParsedAlertDeepLink {
  const fallback: ParsedAlertDeepLink = { pathname: '/', search: '', fullRoute: '/' };
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512 || CONTROL_CHARS.test(trimmed)) return fallback;
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\') || trimmed.includes('#')) {
    return fallback;
  }

  const qIndex = trimmed.indexOf('?');
  const rawPath = qIndex === -1 ? trimmed : trimmed.slice(0, qIndex);
  const rawQuery = qIndex === -1 ? '' : trimmed.slice(qIndex + 1);
  if (rawPath.includes('..') || rawPath.includes('%') || rawQuery.includes('://')) return fallback;

  let params: URLSearchParams;
  try {
    params = new URLSearchParams(rawQuery);
  } catch {
    return fallback;
  }

  const out = new URLSearchParams();
  const segments = rawPath.split('/').filter(Boolean);

  if (rawPath === '/') return fallback;
  if (rawPath === '/me' || rawPath === '/receive' || rawPath === '/settings' || rawPath === '/settings/notifications') {
    return buildResult(rawPath, out);
  }
  if (
    rawPath === '/markets' ||
    rawPath === '/markets/spot' ||
    rawPath === '/markets/perps' ||
    rawPath === '/markets/predictions'
  ) {
    return buildResult(rawPath, out);
  }
  if (rawPath === '/perps' || rawPath === '/predictions') {
    return buildResult(rawPath, out);
  }
  if (rawPath === '/alerts') {
    const tab = params.get('tab');
    const filter = params.get('filter');
    if (tab && HUB_TAB_RE.test(tab)) out.set('tab', tab);
    if (filter && FILTER_RE.test(filter)) out.set('filter', filter);
    return buildResult('/alerts', out);
  }
  if (rawPath === '/history') {
    if (params.get('filter') === 'pending') out.set('filter', 'pending');
    if (params.get('view') === 'list') out.set('view', 'list');
    appendAlertId(params, out);
    return buildResult('/history', out);
  }
  if (segments.length === 2 && segments[0] === 'history-details' && NEAR_ID_RE.test(segments[1]!)) {
    return buildResult(`/history-details/${segments[1]!}`, out);
  }
  if (
    segments.length === 3 &&
    segments[0] === 'receive' &&
    segments[1] === 'near-intents' &&
    NEAR_ID_RE.test(segments[2]!)
  ) {
    return buildResult(`/receive/near-intents/${segments[2]!}`, out);
  }
  if (segments.length === 2 && segments[0] === 'token-detail' && TOKEN_ID_RE.test(segments[1]!)) {
    const action = params.get('action') === 'trade' ? 'trade' : undefined;
    if (action) out.set('action', action);
    appendAlertId(params, out);
    return buildResult(`/token-detail/${segments[1]!}`, out, { action, alertId: out.get('alertId') ?? undefined });
  }
  if (rawPath === '/swap') {
    const to = params.get('to');
    if (to && TOKEN_ID_RE.test(to)) out.set('to', to);
    appendAlertId(params, out);
    return buildResult('/swap', out, { alertId: out.get('alertId') ?? undefined });
  }
  if (segments.length === 3 && segments[0] === 'perps' && segments[1] === 'market' && COIN_RE.test(segments[2]!)) {
    const action = params.get('action') === 'trade' ? 'trade' : undefined;
    const rawSide = params.get('side');
    const side = rawSide === 'long' || rawSide === 'short' ? rawSide : undefined;
    if (action) out.set('action', action);
    if (side) out.set('side', side);
    appendAlertId(params, out);
    return buildResult(`/perps/market/${segments[2]!}`, out, {
      action,
      side,
      alertId: out.get('alertId') ?? undefined
    });
  }
  if (segments.length === 3 && segments[0] === 'perps' && segments[1] === 'position' && COIN_RE.test(segments[2]!)) {
    const rawAction = params.get('action');
    const action = rawAction === 'add-margin' || rawAction === 'close' || rawAction === 'tpsl' ? rawAction : undefined;
    if (action) out.set('action', action);
    appendAlertId(params, out);
    return buildResult(`/perps/position/${segments[2]!}`, out, {
      action,
      alertId: out.get('alertId') ?? undefined
    });
  }
  if (segments.length === 3 && segments[0] === 'predictions' && segments[1] === 'event' && UINT_RE.test(segments[2]!)) {
    const action = params.get('action') === 'trade' ? 'trade' : undefined;
    const rawSide = params.get('side');
    const side = rawSide === '0' || rawSide === '1' ? rawSide : undefined;
    if (action) out.set('action', action);
    if (side) out.set('side', side);
    appendAlertId(params, out);
    return buildResult(`/predictions/event/${segments[2]!}`, out, {
      action,
      side,
      alertId: out.get('alertId') ?? undefined
    });
  }
  if (
    segments.length === 3 &&
    segments[0] === 'predictions' &&
    segments[1] === 'position' &&
    UINT_RE.test(segments[2]!)
  ) {
    appendAlertId(params, out);
    return buildResult(`/predictions/position/${segments[2]!}`, out, {
      alertId: out.get('alertId') ?? undefined
    });
  }

  return fallback;
}

/** Returns only the sanitized internal route+query, defaulting to `'/'` for anything disallowed. */
export function sanitizeAlertRoute(raw: unknown): string {
  return parseAlertDeepLink(raw).fullRoute;
}

/** Ensures non-root fallback routes can safely open even if query strings are appended later. */
export function withAlertRouteAction(baseRoute: string, action: AlertDeepLinkAction, alertId?: string): string {
  const parsed = parseAlertDeepLink(baseRoute);
  const next = new URLSearchParams(parsed.search);
  next.set('action', action);
  if (alertId && ALERT_ID_RE.test(alertId)) next.set('alertId', alertId);
  return sanitizeAlertRoute(`${parsed.pathname}?${next.toString()}`);
}
