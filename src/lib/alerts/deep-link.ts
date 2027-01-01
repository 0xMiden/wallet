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
const ALERT_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const TOKEN_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const COIN_RE = /^[A-Za-z0-9_-]{1,32}$/;
const UINT_RE = /^(?:0|[1-9][0-9]{0,9})$/;
const NEAR_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const HISTORY_ID_RE = /^[A-Za-z0-9._:-]{1,96}$/;
const LOAN_ID_RE = /^[A-Za-z0-9._-]{1,90}:[0-9]{1,5}$/;
const FILTER_RE = /^(?:all|urgent|prices|perps|predictions|wallet)$/;
const HUB_TAB_RE = /^(?:inbox|rules|settings)$/;

type QueryPair = { key: string; value: string };

function firstValidValue(pairs: QueryPair[], key: string, validate: (value: string) => boolean): string | undefined {
  return pairs.find(pair => pair.key === key && validate(pair.value))?.value;
}

function appendAlertId(pairs: QueryPair[], out: URLSearchParams): void {
  const alertId = firstValidValue(pairs, 'alertId', value => ALERT_ID_RE.test(value));
  if (alertId) {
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
  if (trimmed.length === 0 || trimmed.length > 512 || /[\s]/.test(trimmed) || CONTROL_CHARS.test(trimmed))
    return fallback;
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\') || trimmed.includes('#')) {
    return fallback;
  }

  const qIndex = trimmed.indexOf('?');
  const rawPath = qIndex === -1 ? trimmed : trimmed.slice(0, qIndex);
  const rawQuery = qIndex === -1 ? '' : trimmed.slice(qIndex + 1);
  if (rawPath.includes('..') || trimmed.includes('%') || rawQuery.includes('://')) return fallback;

  const queryPairs = rawQuery.split('&').flatMap((pair): QueryPair[] => {
    const eq = pair.indexOf('=');
    return eq > 0 ? [{ key: pair.slice(0, eq), value: pair.slice(eq + 1) }] : [];
  });

  const out = new URLSearchParams();
  const segments = rawPath.split('/').filter(Boolean);
  if (rawPath !== `/${segments.join('/')}`) return fallback;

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
    const tab = firstValidValue(queryPairs, 'tab', value => HUB_TAB_RE.test(value));
    const filter = firstValidValue(queryPairs, 'filter', value => FILTER_RE.test(value));
    if (tab) out.set('tab', tab);
    if (filter) out.set('filter', filter);
    return buildResult('/alerts', out);
  }
  if (rawPath === '/history') {
    if (firstValidValue(queryPairs, 'filter', value => value === 'pending')) out.set('filter', 'pending');
    if (firstValidValue(queryPairs, 'view', value => value === 'list')) out.set('view', 'list');
    appendAlertId(queryPairs, out);
    return buildResult('/history', out);
  }
  if (segments.length === 2 && segments[0] === 'history-details' && HISTORY_ID_RE.test(segments[1]!)) {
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
  if (segments.length === 3 && segments[0] === 'earn' && segments[1] === 'borrow' && LOAN_ID_RE.test(segments[2]!)) {
    return buildResult(`/earn/borrow/${segments[2]!}`, out);
  }
  if (segments.length === 2 && segments[0] === 'token-detail' && TOKEN_ID_RE.test(segments[1]!)) {
    const action = firstValidValue(queryPairs, 'action', value => value === 'trade') as 'trade' | undefined;
    if (action) out.set('action', action);
    appendAlertId(queryPairs, out);
    return buildResult(`/token-detail/${segments[1]!}`, out, { action, alertId: out.get('alertId') ?? undefined });
  }
  if (rawPath === '/swap') {
    const to = firstValidValue(queryPairs, 'to', value => /^[A-Za-z0-9._-]{1,80}$/.test(value));
    if (to) out.set('to', to);
    appendAlertId(queryPairs, out);
    return buildResult('/swap', out, { alertId: out.get('alertId') ?? undefined });
  }
  if (segments.length === 3 && segments[0] === 'perps' && segments[1] === 'market' && COIN_RE.test(segments[2]!)) {
    const action = firstValidValue(queryPairs, 'action', value => value === 'trade') as 'trade' | undefined;
    const rawSide = firstValidValue(queryPairs, 'side', value => value === 'long' || value === 'short');
    const side = rawSide === 'long' || rawSide === 'short' ? rawSide : undefined;
    if (action) out.set('action', action);
    if (side) out.set('side', side);
    appendAlertId(queryPairs, out);
    return buildResult(`/perps/market/${segments[2]!}`, out, {
      action,
      side,
      alertId: out.get('alertId') ?? undefined
    });
  }
  if (segments.length === 3 && segments[0] === 'perps' && segments[1] === 'position' && COIN_RE.test(segments[2]!)) {
    const action = firstValidValue(
      queryPairs,
      'action',
      value => value === 'add-margin' || value === 'close' || value === 'tpsl'
    ) as 'add-margin' | 'close' | 'tpsl' | undefined;
    if (action) out.set('action', action);
    appendAlertId(queryPairs, out);
    return buildResult(`/perps/position/${segments[2]!}`, out, {
      action,
      alertId: out.get('alertId') ?? undefined
    });
  }
  if (segments.length === 3 && segments[0] === 'predictions' && segments[1] === 'event' && UINT_RE.test(segments[2]!)) {
    const action = firstValidValue(queryPairs, 'action', value => value === 'trade') as 'trade' | undefined;
    const rawSide = firstValidValue(queryPairs, 'side', value => value === '0' || value === '1');
    const side = rawSide === '0' || rawSide === '1' ? rawSide : undefined;
    if (action) out.set('action', action);
    if (side) out.set('side', side);
    appendAlertId(queryPairs, out);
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
    appendAlertId(queryPairs, out);
    return buildResult(`/predictions/position/${segments[2]!}`, out, {
      alertId: out.get('alertId') ?? undefined
    });
  }

  return fallback;
}

export function bindMarginAlertRoute(raw: unknown, alertId: string | undefined): string {
  const route = parseAlertDeepLink(raw);
  if (route.action !== 'add-margin' || alertId === undefined) return route.fullRoute;
  const query = new URLSearchParams(route.search);
  query.delete('alertId');
  if (ALERT_ID_RE.test(alertId)) query.set('alertId', alertId);
  return buildResult(route.pathname, query).fullRoute;
}

/** Returns only the sanitized internal route+query, defaulting to `'/'` for anything disallowed. */
export function sanitizeAlertRoute(raw: unknown): string {
  return parseAlertDeepLink(raw).fullRoute;
}
