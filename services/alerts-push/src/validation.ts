import { secp256k1 } from '@noble/curves/secp256k1';

import { isValidX25519PublicKeyB64Url } from './crypto';
import { HttpError } from './errors';
import type { PlatformKind, PrivacyMode, QuietHoursConfig, RuleKind, RuleStatus, ValidatedRuleInput } from './types';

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

const SYMBOL_RE = /^[A-Z0-9_-]{1,24}$/i;
const COIN_RE = /^[A-Z0-9-]{1,24}$/i;
const TOKEN_ID_RE = /^(?:MIDEN|0x[0-9a-fA-F]{30}|[A-Za-z0-9_-]{1,64})$/;
const NEAR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ETH_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const DEPOSIT_ADDR_RE = /^[A-Za-z0-9_.:-]{6,128}$/;
const APNS_TOKEN_RE = /^[0-9a-f]{64,256}$/i;
const FCM_TOKEN_RE = /^[A-Za-z0-9_.:-]{16,512}$/;
const POSITIVE_UINT_MAX = 2_000_000_000;

export function sanitizeServerRoute(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('..') ||
    trimmed.includes('%') ||
    trimmed.includes('\\') ||
    trimmed.includes('#')
  ) {
    return '/';
  }
  const qIndex = trimmed.indexOf('?');
  const path = qIndex === -1 ? trimmed : trimmed.slice(0, qIndex);
  const segs = path.split('/').filter(Boolean);
  if (
    path === '/receive' ||
    path === '/settings/notifications' ||
    path === '/markets/spot' ||
    path === '/markets/perps' ||
    path === '/markets/predictions' ||
    path === '/alerts' ||
    path === '/history' ||
    path === '/perps' ||
    path === '/predictions'
  ) {
    return trimmed;
  }
  if (segs.length === 2 && segs[0] === 'token-detail' && TOKEN_ID_RE.test(segs[1]!)) return trimmed;
  if (segs.length === 3 && segs[0] === 'perps' && (segs[1] === 'market' || segs[1] === 'position') && COIN_RE.test(segs[2]!)) {
    return trimmed;
  }
  if (segs.length === 3 && segs[0] === 'predictions' && (segs[1] === 'event' || segs[1] === 'position') && /^\d{1,10}$/.test(segs[2]!)) {
    return trimmed;
  }
  if (segs.length === 3 && segs[0] === 'receive' && segs[1] === 'near-intents' && NEAR_ID_RE.test(segs[2]!)) {
    return trimmed;
  }
  if (segs.length === 2 && segs[0] === 'history-details' && NEAR_ID_RE.test(segs[1]!)) {
    return trimmed;
  }
  return '/';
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

export function validateDevicePayload(raw: unknown): {
  deviceId: string;
  platform: PlatformKind;
  locale: string;
  privacyMode: PrivacyMode;
  e2eePublicKey: string;
  pushToken: string | null;
  quietHours: QuietHoursConfig | null;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'invalid_body', 'Invalid device payload');
  }
  const obj = raw as Record<string, unknown>;
  const deviceId = typeof obj.deviceId === 'string' ? obj.deviceId.trim() : '';
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(deviceId)) {
    throw new HttpError(400, 'invalid_device_id', 'Invalid deviceId format');
  }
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
    quietHours: validateQuietHours(obj.quietHours)
  };
}

function assertPositiveFiniteString(raw: unknown, field: string): void {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new HttpError(400, 'invalid_params', `${field} must be a positive finite number`);
  }
}

export function validateRuleInput(raw: unknown, nowMs = Date.now()): ValidatedRuleInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'invalid_rule', 'Invalid rule object');
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    throw new HttpError(400, 'invalid_rule_id', 'Invalid rule id');
  }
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
      if (typeof p.symbol !== 'string' || !SYMBOL_RE.test(p.symbol)) {
        throw new HttpError(400, 'invalid_params', 'Invalid spot symbol');
      }
      if (p.tokenId !== undefined && (typeof p.tokenId !== 'string' || !TOKEN_ID_RE.test(p.tokenId))) {
        throw new HttpError(400, 'invalid_params', 'Invalid spot tokenId');
      }
      if (p.direction !== 'above' && p.direction !== 'below') {
        throw new HttpError(400, 'invalid_params', 'Invalid price direction');
      }
      assertPositiveFiniteString(p.targetPrice, 'targetPrice');
      break;
    }
    case 'spot_pct_move_24h': {
      if (typeof p.symbol !== 'string' || !SYMBOL_RE.test(p.symbol)) {
        throw new HttpError(400, 'invalid_params', 'Invalid spot symbol');
      }
      if (p.tokenId !== undefined && (typeof p.tokenId !== 'string' || !TOKEN_ID_RE.test(p.tokenId))) {
        throw new HttpError(400, 'invalid_params', 'Invalid spot tokenId');
      }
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
  const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : nowMs;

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
    updatedAt
  };
}
