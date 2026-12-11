import { pemToPkcs8Der, toBase64Url } from '../encoding';
import type { AlertSeverity, Env } from '../types';
import { assertRedactedPushBanner } from './redact';

export interface ApnsDispatchMessage {
  deviceToken: string;
  eventId: string;
  alertId: string;
  ruleId?: string;
  kind?: string;
  title: string;
  body: string;
  severity: AlertSeverity;
  route: string;
  primaryRoute: string;
  category: string;
  e2eeEnvelope: string;
}

export type ApnsTransport = (url: string, init: RequestInit) => Promise<Response>;

const encoder = new TextEncoder();
const APNS_JWT_TTL_SEC = 45 * 60;
const PUSH_FETCH_TIMEOUT_MS = 8_000;
let cachedApnsJwt: { cacheKey: string; jwt: string; expiresAtSec: number } | null = null;

function apnsCategory(category: string, kind?: string): string {
  if (kind === 'perps_fill' || kind === 'prediction_fill') {
    return 'ALERT_FILL';
  }
  switch (category) {
    case 'prices':
      return 'ALERT_PRICE';
    case 'perps':
      return kind === 'liquidation_caution' || kind === 'liquidation_urgent' ? 'ALERT_PERPS_MARGIN' : 'ALERT_PRICE';
    case 'predictions':
      return 'ALERT_PREDICTIONS';
    case 'fill':
      return 'ALERT_FILL';
    default:
      return 'ALERT_NOTE';
  }
}

export async function buildApnsJwt(
  keyId: string,
  teamId: string,
  privateKeyPem: string,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<string> {
  const cacheKey = `${keyId}:${teamId}:${privateKeyPem.slice(-32)}`;
  if (cachedApnsJwt && cachedApnsJwt.cacheKey === cacheKey && nowSec < cachedApnsJwt.expiresAtSec) {
    return cachedApnsJwt.jwt;
  }

  const headerB64 = toBase64Url(encoder.encode(JSON.stringify({ alg: 'ES256', kid: keyId })));
  const claimsB64 = toBase64Url(encoder.encode(JSON.stringify({ iss: teamId, iat: nowSec })));
  const signingInput = `${headerB64}.${claimsB64}`;
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8Der(privateKeyPem),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, encoder.encode(signingInput));
  const jwt = `${signingInput}.${toBase64Url(new Uint8Array(sig))}`;
  cachedApnsJwt = { cacheKey, jwt, expiresAtSec: nowSec + APNS_JWT_TTL_SEC };
  return jwt;
}

export async function sendApnsPush(
  env: Env,
  msg: ApnsDispatchMessage,
  transport: ApnsTransport = fetch,
  canSend?: () => Promise<boolean>
): Promise<{ delivered: boolean; status: number; deadToken: boolean }> {
  const safeBanner = assertRedactedPushBanner({ title: msg.title, body: msg.body });
  if (!env.APNS_KEY_ID || !env.APNS_TEAM_ID || !env.APNS_PRIVATE_KEY_PEM) {
    return { delivered: false, status: 0, deadToken: false };
  }

  const jwt = await buildApnsJwt(env.APNS_KEY_ID, env.APNS_TEAM_ID, env.APNS_PRIVATE_KEY_PEM);
  const host = env.APNS_USE_SANDBOX === 'true' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
  const isSilent = msg.severity === 'silent';

  const payload = isSilent
    ? {
        aps: { 'content-available': 1 },
        route: msg.route,
        eventId: msg.eventId,
        alertId: msg.alertId,
        ...(msg.ruleId ? { ruleId: msg.ruleId } : {}),
        category: msg.category,
        primaryRoute: msg.primaryRoute,
        e2eeEnvelope: msg.e2eeEnvelope
      }
    : {
        aps: {
          alert: { title: safeBanner.title, body: safeBanner.body },
          sound: 'default',
          'interruption-level': msg.severity === 'urgent' ? 'time-sensitive' : 'active',
          'mutable-content': 1,
          category: apnsCategory(msg.category, msg.kind)
        },
        route: msg.route,
        eventId: msg.eventId,
        alertId: msg.alertId,
        ...(msg.ruleId ? { ruleId: msg.ruleId } : {}),
        category: msg.category,
        primaryRoute: msg.primaryRoute,
        e2eeEnvelope: msg.e2eeEnvelope
      };

  if (canSend && !(await canSend())) return { delivered: false, status: 0, deadToken: false };
  const res = await transport(`${host}/3/device/${encodeURIComponent(msg.deviceToken)}`, {
    method: 'POST',
    headers: {
      authorization: `bearer ${jwt}`,
      'apns-topic': env.APNS_BUNDLE_ID ?? 'com.miden.bread',
      'apns-push-type': isSilent ? 'background' : 'alert',
      'apns-priority': isSilent ? '5' : '10',
      'content-type': 'application/json'
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS)
  });

  let errBody = '';
  if (!res.ok) {
    try {
      errBody = await res.text();
    } catch {
      errBody = '';
    }
  }
  const deadToken = res.status === 410 || (res.status === 400 && errBody.includes('BadDeviceToken'));
  return { delivered: res.ok, status: res.status, deadToken };
}
