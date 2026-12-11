import { secp256k1 } from '@noble/curves/secp256k1';

import { isValidX25519PublicKeyB64Url } from './crypto';
import { HttpError } from './errors';
import type {
  DeviceCategoryPrefs,
  PlatformKind,
  PrivacyMode,
  QuietHoursConfig,
  RuleKind,
  RuleStatus,
  ValidatedRuleInput
} from './types';

export const MAX_RULES_PER_PROFILE = 50;
export const MAX_DEVICES_PER_PROFILE = 10;
export const MAX_BURNERS_PER_PROFILE = 5;
export const MAX_PARAMS_JSON_BYTES = 2048;
export const MAX_ONE_CLICK_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_MIDEN_NOTETAG_BITS = 14;

const PLATFORMS = new Set<PlatformKind>(['ios', 'android', 'extension', 'desktop']);
const PRIVACY_MODES = new Set<PrivacyMode>(['private', 'rich']);
const STATUSES = new Set<RuleStatus>(['active', 'paused', 'triggered', 'expired']);
const VALID_KINDS = new Set<RuleKind>([
  'spot_price_target',
  'spot_pct_move_24h',
  'perps_price_target',
  'perps_pct_move_24h',
  'perps_margin_health',
  'perps_fill',
  'prediction_odds_target',
  'prediction_fill',
  'prediction_settlement',
  'one_click_settlement',
  'miden_notetag_wakeup'
]);
const CATEGORIES = new Set(['prices', 'perps', 'predictions', 'wallet']);
const CATEGORY_PREF_KEYS = ['prices', 'perps', 'predictions', 'wallet'] as const;

const SYMBOL_RE = /^[A-Z0-9_-]{1,24}$/i;
const COIN_RE = /^[A-Z0-9-]{1,24}$/i;
const TOKEN_ID_RE = /^(?:MIDEN|0x[0-9a-fA-F]{30}|[A-Za-z0-9_-]{1,64})$/;
const NEAR_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const HISTORY_ID_RE = /^[A-Za-z0-9._:-]{1,96}$/;
const TOKEN_ROUTE_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const ROUTE_COIN_RE = /^[A-Za-z0-9_-]{1,32}$/;
const ROUTE_UINT_RE = /^(?:0|[1-9][0-9]{0,9})$/;
const ROUTE_STATIC_PATHS = new Set([
  '/me', '/receive', '/settings', '/settings/notifications', '/markets', '/markets/spot', '/markets/perps',
  '/markets/predictions', '/alerts', '/history', '/swap', '/perps', '/predictions'
]);
const ETH_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ACCOUNT_REF_RE = /^[0-9a-fA-F]{64}$/;
const DEPOSIT_ADDR_RE = /^[A-Za-z0-9_.:-]{6,128}$/;
const APNS_TOKEN_RE = /^[0-9a-f]{64,256}$/i;
const FCM_TOKEN_RE = /^[A-Za-z0-9_.:-]{16,512}$/;
const POSITIVE_UINT_MAX = 2_000_000_000;

export function sanitizeServerRoute(raw: unknown): string {
  if (typeof raw !== 'string') return '/alerts';
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    /[\u0000-\u001f\u007f\s]/.test(trimmed) ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('..') ||
    trimmed.includes('%') ||
    trimmed.includes('\\') ||
    trimmed.includes('#')
  ) {
    return '/alerts';
  }
  const qIndex = trimmed.indexOf('?');
  const path = qIndex === -1 ? trimmed : trimmed.slice(0, qIndex);
  const rawQuery = qIndex === -1 ? '' : trimmed.slice(qIndex + 1);
  const segs = path.split('/').filter(Boolean);
  if (path !== `/${segs.join('/')}`) return '/alerts';
  const route = segs.length === 3 && segs[0] === 'receive' && segs[1] === 'near-intents' && NEAR_ID_RE.test(segs[2]!)
    ? 'near-intent'
    : segs.length === 2 && segs[0] === 'history-details' && HISTORY_ID_RE.test(segs[1]!)
      ? 'history-detail'
      : segs.length === 2 && segs[0] === 'token-detail' && TOKEN_ROUTE_ID_RE.test(segs[1]!)
        ? 'token-detail'
        : segs.length === 3 && segs[0] === 'perps' && segs[1] === 'market' && ROUTE_COIN_RE.test(segs[2]!)
          ? 'perps-market'
          : segs.length === 3 && segs[0] === 'perps' && segs[1] === 'position' && ROUTE_COIN_RE.test(segs[2]!)
            ? 'perps-position'
            : segs.length === 3 && segs[0] === 'predictions' && segs[1] === 'event' && ROUTE_UINT_RE.test(segs[2]!)
              ? 'prediction-event'
              : segs.length === 3 && segs[0] === 'predictions' && segs[1] === 'position' && ROUTE_UINT_RE.test(segs[2]!)
                ? 'prediction-position'
                : ROUTE_STATIC_PATHS.has(path) ? path : null;
  if (!route) return '/alerts';

  const allowedValue = (key: string, value: string): boolean => {
    const alertId = /^[A-Za-z0-9_-]{1,80}$/;
    switch (route) {
      case '/alerts': return key === 'tab' ? /^(?:inbox|rules|settings)$/.test(value) : key === 'filter' && /^(?:all|urgent|prices|perps|predictions|wallet)$/.test(value);
      case '/history': return (key === 'filter' && value === 'pending') || (key === 'view' && value === 'list') || (key === 'alertId' && alertId.test(value));
      case 'token-detail': return (key === 'action' && value === 'trade') || (key === 'alertId' && alertId.test(value));
      case '/swap': return (key === 'to' && /^[A-Za-z0-9._-]{1,80}$/.test(value)) || (key === 'alertId' && alertId.test(value));
      case 'perps-market': return (key === 'action' && value === 'trade') || (key === 'side' && /^(?:long|short)$/.test(value)) || (key === 'alertId' && alertId.test(value));
      case 'perps-position': return (key === 'action' && /^(?:add-margin|close|tpsl)$/.test(value)) || (key === 'alertId' && alertId.test(value));
      case 'prediction-event': return (key === 'action' && value === 'trade') || (key === 'side' && /^(?:0|1)$/.test(value)) || (key === 'alertId' && alertId.test(value));
      case 'prediction-position': return key === 'alertId' && alertId.test(value);
      default: return false;
    }
  };
  const safeParams: string[] = [];
  const seen = new Set<string>();
  for (const pair of rawQuery.split('&')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const key = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    if (!seen.has(key) && allowedValue(key, value)) {
      seen.add(key);
      safeParams.push(`${key}=${value}`);
    }
  }
  return safeParams.length ? `${path}?${safeParams.join('&')}` : path;
}

export function validateSecp256k1PublicKeyHex(raw: unknown): string {
  if (typeof raw !== 'string') throw new HttpError(400, 'invalid_public_key', 'Public key is required');
  const normalized = raw.trim().toLowerCase();
  if (!/^(?:02|03)[0-9a-f]{64}$/.test(normalized)) {
    throw new HttpError(400, 'invalid_public_key', 'Expected 33-byte compressed secp256k1 public key hex');
  }
  try {
    secp256k1.ProjectivePoint.fromHex(normalized).assertValidity();
  } catch {
    throw new HttpError(400, 'invalid_public_key', 'Invalid secp256k1 point');
  }
  return normalized;
}

function validateQuietHours(raw: unknown): QuietHoursConfig | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'invalid_quiet_hours', 'quietHours must be an object');
  }
  const q = raw as Record<string, unknown>;
  const enabled = Boolean(q.enabled);
  const startMin = Number(q.startMin);
  const endMin = Number(q.endMin);
  if (
    !Number.isInteger(startMin) ||
    startMin < 0 ||
    startMin >= 1440 ||
    !Number.isInteger(endMin) ||
    endMin < 0 ||
    endMin >= 1440
  ) {
    throw new HttpError(400, 'invalid_quiet_hours', 'Quiet hours startMin/endMin must be integers in 0..1439');
  }
  const timezone = typeof q.timezone === 'string' && q.timezone.length <= 64 ? q.timezone : 'UTC';
  try {
    Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    throw new HttpError(400, 'invalid_timezone', 'Invalid IANA timezone');
  }
  return {
    enabled,
    startMin,
    endMin,
    allowUrgent: q.allowUrgent !== false,
    timezone
  };
}

/** Omitted or null keeps a stored opt-out. A present map records explicit booleans; a missing key stays enabled. */
function validateCategoryPrefs(raw: unknown): DeviceCategoryPrefs | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'invalid_categories', 'categories must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const prefs: DeviceCategoryPrefs = {};
  for (const key of CATEGORY_PREF_KEYS) {
    if (obj[key] === undefined) continue;
    if (typeof obj[key] !== 'boolean') {
      throw new HttpError(400, 'invalid_categories', 'Category preferences must be booleans');
    }
    prefs[key] = obj[key];
  }
  return prefs;
}

export function validateDeviceId(raw: unknown): string {
  const deviceId = typeof raw === 'string' ? raw.trim() : '';
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(deviceId)) {
    throw new HttpError(400, 'invalid_device_id', 'Invalid deviceId format');
  }
  return deviceId;
}

export function validateDevicePayload(raw: unknown): {
  deviceId: string;
  platform: PlatformKind;
  locale: string;
  privacyMode: PrivacyMode;
  e2eePublicKey: string;
  pushToken: string | null;
  quietHours: QuietHoursConfig | null;
  categories: DeviceCategoryPrefs | null;
  scope: AlertsAccountScope | undefined;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'invalid_body', 'Invalid device payload');
  }
  const obj = raw as Record<string, unknown>;
  const deviceId = validateDeviceId(obj.deviceId);
  if (typeof obj.platform !== 'string' || !PLATFORMS.has(obj.platform as PlatformKind)) {
    throw new HttpError(400, 'invalid_platform', 'Unsupported device platform');
  }
  const platform = obj.platform as PlatformKind;
  const privacyMode: PrivacyMode =
    typeof obj.privacyMode === 'string' && PRIVACY_MODES.has(obj.privacyMode as PrivacyMode)
      ? (obj.privacyMode as PrivacyMode)
      : 'private';
  const locale = typeof obj.locale === 'string' && /^[a-zA-Z0-9_-]{2,16}$/.test(obj.locale) ? obj.locale : 'en';
  const e2eePublicKey = typeof obj.e2eePublicKey === 'string' ? obj.e2eePublicKey.trim() : '';
  if (!isValidX25519PublicKeyB64Url(e2eePublicKey)) {
    throw new HttpError(400, 'invalid_e2ee_key', 'Invalid or small-order X25519 device key');
  }

  let pushToken: string | null = null;
  if (typeof obj.pushToken === 'string' && obj.pushToken.trim().length > 0) {
    const t = obj.pushToken.trim();
    if (platform === 'ios' && !APNS_TOKEN_RE.test(t)) {
      throw new HttpError(400, 'invalid_push_token', 'APNs token must be 64-256 hex characters');
    }
    if (platform === 'android' && !FCM_TOKEN_RE.test(t)) {
      throw new HttpError(400, 'invalid_push_token', 'Invalid FCM registration token format');
    }
    if ((platform === 'extension' || platform === 'desktop') && t.length > 512) {
      throw new HttpError(400, 'invalid_push_token', 'Push token too long');
    }
    pushToken = t;
  }

  return {
    deviceId,
    platform,
    locale,
    privacyMode,
    e2eePublicKey,
    pushToken,
    quietHours: validateQuietHours(obj.quietHours),
    categories: validateCategoryPrefs(obj.categories),
    scope: readAlertsAccountScope(obj.accountRef, obj.network)
  };
}

function assertPositiveFiniteString(raw: unknown, field: string): void {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new HttpError(400, 'invalid_params', `${field} must be a positive finite number`);
  }
}

function readAccountRef(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !ACCOUNT_REF_RE.test(raw)) {
    throw new HttpError(400, 'invalid_account_ref', 'accountRef must be a sha256 hex digest');
  }
  return raw.toLowerCase();
}

export interface AlertsAccountScope {
  accountRef: string;
  network: 'mainnet' | 'testnet' | 'localnet';
}

export function readAlertsAccountScope(account: unknown, network: unknown): AlertsAccountScope | undefined {
  if (account === undefined && network === undefined) return undefined;
  const accountRef = readAccountRef(account);
  if (!accountRef) throw new HttpError(400, 'invalid_account_ref', 'accountRef is required for a scoped device');
  if (network !== 'mainnet' && network !== 'testnet' && network !== 'localnet') {
    throw new HttpError(400, 'invalid_alert_scope_network', 'Invalid Alerts account scope network');
  }
  return { accountRef, network };
}

export function validateRuleId(raw: unknown): string {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    throw new HttpError(400, 'invalid_rule_id', 'Invalid rule id');
  }
  return id;
}

function validateSpotQuoteParams(params: Record<string, unknown>): void {
  if (typeof params.symbol !== 'string' || !SYMBOL_RE.test(params.symbol)) {
    throw new HttpError(400, 'invalid_params', 'Invalid spot symbol');
  }
  const { tokenId, quoteState } = params;
  if (tokenId !== undefined && (typeof tokenId !== 'string' || !TOKEN_ID_RE.test(tokenId))) {
    throw new HttpError(400, 'invalid_params', 'Invalid spot tokenId');
  }
  if (
    quoteState !== undefined &&
    (!tokenId || tokenId === 'MIDEN' || (quoteState !== 'unknown' && quoteState !== 'unlisted'))
  ) {
    throw new HttpError(400, 'invalid_params', 'Invalid spot quote state');
  }
}

export function validateRuleInput(raw: unknown, nowMs = Date.now()): ValidatedRuleInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'invalid_rule', 'Invalid rule object');
  }
  const obj = raw as Record<string, unknown>;
  const id = validateRuleId(obj.id);
  const kind = obj.kind as RuleKind;
  if (typeof kind !== 'string' || !VALID_KINDS.has(kind)) {
    throw new HttpError(400, 'invalid_rule_kind', 'Unsupported alert rule kind');
  }
  const category = obj.category as ValidatedRuleInput['category'];
  if (typeof category !== 'string' || !CATEGORIES.has(category)) {
    throw new HttpError(400, 'invalid_category', 'Invalid alert category');
  }
  const network = typeof obj.network === 'string' && /^(?:mainnet|testnet|localnet)$/.test(obj.network) ? obj.network : 'mainnet';
  const status: RuleStatus =
    typeof obj.status === 'string' && STATUSES.has(obj.status as RuleStatus) ? (obj.status as RuleStatus) : 'active';
  const params = obj.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new HttpError(400, 'invalid_params', 'Rule params must be an object');
  }
  const p = params as Record<string, unknown>;
  if (new TextEncoder().encode(JSON.stringify(p)).byteLength > MAX_PARAMS_JSON_BYTES) {
    throw new HttpError(400, 'params_too_large', 'Rule params exceed size cap');
  }

  switch (kind) {
    case 'spot_price_target': {
      validateSpotQuoteParams(p);
      if (p.direction !== 'above' && p.direction !== 'below') {
        throw new HttpError(400, 'invalid_params', 'Invalid price direction');
      }
      assertPositiveFiniteString(p.targetPrice, 'targetPrice');
      break;
    }
    case 'spot_pct_move_24h': {
      validateSpotQuoteParams(p);
      const pct = Number(p.thresholdPct);
      if (!Number.isFinite(pct) || pct <= 0 || pct > 1000) {
        throw new HttpError(400, 'invalid_params', 'thresholdPct must be in (0, 1000]');
      }
      break;
    }
    case 'perps_price_target': {
      if (typeof p.coin !== 'string' || !COIN_RE.test(p.coin)) {
        throw new HttpError(400, 'invalid_params', 'Invalid perp coin');
      }
      if (p.direction !== 'above' && p.direction !== 'below') {
        throw new HttpError(400, 'invalid_params', 'Invalid price direction');
      }
      if (p.priceBasis !== undefined && p.priceBasis !== 'mid' && p.priceBasis !== 'mark' && p.priceBasis !== 'oracle') {
        throw new HttpError(400, 'invalid_params', 'Invalid perp price basis');
      }
      assertPositiveFiniteString(p.targetPrice, 'targetPrice');
      break;
    }
    case 'perps_pct_move_24h': {
      if (typeof p.coin !== 'string' || !COIN_RE.test(p.coin)) {
        throw new HttpError(400, 'invalid_params', 'Invalid perp coin');
      }
      const pct = Number(p.thresholdPct);
      if (!Number.isFinite(pct) || pct <= 0 || pct > 1000) {
        throw new HttpError(400, 'invalid_params', 'thresholdPct must be in (0, 1000]');
      }
      break;
    }
    case 'perps_margin_health': {
      if (typeof p.burnerAddress !== 'string' || !ETH_ADDRESS_RE.test(p.burnerAddress)) {
        throw new HttpError(400, 'invalid_params', 'Invalid burnerAddress');
      }
      const caution = Number(p.cautionDistancePct ?? 15);
      const urgent = Number(p.urgentDistancePct ?? 8);
      if (!Number.isFinite(caution) || caution < 1 || caution > 50 || !Number.isFinite(urgent) || urgent < 0.5 || urgent > caution) {
        throw new HttpError(400, 'invalid_params', 'Invalid margin distance thresholds');
      }
      break;
    }
    case 'perps_fill':
    case 'prediction_fill': {
      if (typeof p.burnerAddress !== 'string' || !ETH_ADDRESS_RE.test(p.burnerAddress)) {
        throw new HttpError(400, 'invalid_params', 'Invalid burnerAddress');
      }
      break;
    }
    case 'prediction_odds_target': {
      const outcomeId = Number(p.outcomeId);
      if (!Number.isInteger(outcomeId) || outcomeId < 0 || outcomeId > POSITIVE_UINT_MAX) {
        throw new HttpError(400, 'invalid_params', 'Invalid prediction outcomeId');
      }
      if (p.eventId !== undefined && (!Number.isInteger(Number(p.eventId)) || Number(p.eventId) < 0 || Number(p.eventId) > POSITIVE_UINT_MAX)) {
        throw new HttpError(400, 'invalid_params', 'Invalid prediction eventId');
      }
      if (p.side !== 0 && p.side !== 1) {
        throw new HttpError(400, 'invalid_params', 'Prediction side must be 0 or 1');
      }
      const targetProb = Number(p.targetProbability);
      if (!Number.isFinite(targetProb) || targetProb <= 0 || targetProb >= 100) {
        throw new HttpError(400, 'invalid_probability', 'targetProbability must be between 0 and 100');
      }
      break;
    }
    case 'prediction_settlement': {
      if (p.outcomeIds !== undefined) {
        if (!Array.isArray(p.outcomeIds) || p.outcomeIds.length > 50) {
          throw new HttpError(400, 'invalid_params', 'outcomeIds exceeds bound');
        }
        for (const oid of p.outcomeIds) {
          if (!Number.isInteger(oid) || oid < 0 || oid > POSITIVE_UINT_MAX) {
            throw new HttpError(400, 'invalid_params', 'Invalid outcomeId inside outcomeIds');
          }
        }
      }
      break;
    }
    case 'one_click_settlement': {
      if (typeof obj.expiresAt !== 'number' || !Number.isFinite(obj.expiresAt)) {
        throw new HttpError(400, 'missing_expires_at', 'one_click_settlement requires explicit expiresAt <= 24h');
      }
      if (obj.expiresAt - nowMs > MAX_ONE_CLICK_TTL_MS) {
        throw new HttpError(400, 'ttl_exceeded', 'one_click_settlement expiresAt cannot exceed 24 hours');
      }
      if (typeof p.depositAddress !== 'string' || !DEPOSIT_ADDR_RE.test(p.depositAddress.trim())) {
        throw new HttpError(400, 'invalid_deposit_address', 'Invalid one_click_settlement depositAddress');
      }
      if (p.rowId !== undefined && (typeof p.rowId !== 'string' || !NEAR_ID_RE.test(p.rowId))) {
        throw new HttpError(400, 'invalid_params', 'Invalid rowId');
      }
      break;
    }
    case 'miden_notetag_wakeup': {
      const bitLength = Number(p.bitLength);
      const prefix = Number(p.prefix);
      if (!Number.isInteger(bitLength) || bitLength < 1 || bitLength > MAX_MIDEN_NOTETAG_BITS) {
        throw new HttpError(
          400,
          'invalid_notetag_bits',
          `miden_notetag_wakeup bitLength must stay between 1 and ${MAX_MIDEN_NOTETAG_BITS} for k-anonymity`
        );
      }
      if (!Number.isInteger(prefix) || prefix < 0 || prefix >= 1 << bitLength) {
        throw new HttpError(400, 'invalid_notetag_prefix', 'miden_notetag_wakeup prefix out of bitLength range');
      }
      break;
    }
  }

  const cooldownSec =
    typeof obj.cooldownSec === 'number' && Number.isFinite(obj.cooldownSec)
      ? Math.max(0, Math.min(86400, Math.floor(obj.cooldownSec)))
      : 300;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0 ? obj.updatedAt : nowMs;
  const clientRevision = parseRuleRevision(obj.clientRevision);
  const armRevision = parseRuleRevision(obj.armRevision);
  const accountRef = readAccountRef(obj.accountRef);

  return {
    id,
    kind,
    category,
    network,
    status,
    params: p,
    cooldownSec,
    ...(typeof obj.expiresAt === 'number' && Number.isFinite(obj.expiresAt) ? { expiresAt: obj.expiresAt } : {}),
    ...(typeof obj.snoozedUntilMs === 'number' && Number.isFinite(obj.snoozedUntilMs)
      ? { snoozedUntilMs: obj.snoozedUntilMs }
      : {}),
    ...(typeof obj.reactivatedAt === 'number' && Number.isFinite(obj.reactivatedAt) && obj.reactivatedAt > 0
      ? { reactivatedAt: obj.reactivatedAt }
      : {}),
    ...(clientRevision === null ? {} : { clientRevision }),
    ...(armRevision === null ? {} : { armRevision }),
    ...(accountRef === undefined ? {} : { accountRef }),
    updatedAt
  };
}

export function parseRuleRevision(value: unknown): number | null {
  if (value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new HttpError(400, 'invalid_rule_revision', 'Alert rule revision must be a positive integer');
  }
  return value;
}
