import { fromBase64Url, toBase64Url } from '../encoding';
import type { AlertSeverity, Env } from '../types';
import { assertRedactedPushBanner } from './redact';

export interface FcmDispatchMessage {
  fcmToken: string;
  eventId: string;
  title: string;
  body: string;
  severity: AlertSeverity;
  route: string;
  category: string;
  channelId: string;
  e2eeEnvelope: string;
}

export type FcmTransport = (url: string, init: RequestInit) => Promise<Response>;

const encoder = new TextEncoder();
let cachedOAuthToken: { cacheKey: string; token: string; expiresAtSec: number } | null = null;

interface GoogleServiceAccount {
  client_email: string;
  private_key: string;
  project_id?: string;
}

function pemToPkcs8Der(pem: string): ArrayBuffer {
  const b64 = pem
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, '')
    .replace(/-----END [A-Z0-9 ]+-----/g, '')
    .replace(/[\s=]+/g, '');
  const bytes = fromBase64Url(b64.replace(/\+/g, '-').replace(/\//g, '_'));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function fetchGoogleAccessToken(sa: GoogleServiceAccount, transport: FcmTransport): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const cacheKey = `${sa.client_email}:${sa.project_id ?? ''}`;
  if (cachedOAuthToken && cachedOAuthToken.cacheKey === cacheKey && nowSec < cachedOAuthToken.expiresAtSec) {
    return cachedOAuthToken.token;
  }

  const headerB64 = toBase64Url(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claimB64 = toBase64Url(
    encoder.encode(
      JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: 'https://oauth2.googleapis.com/token',
        iat: nowSec,
        exp: nowSec + 3600
      })
    )
  );
  const signingInput = `${headerB64}.${claimB64}`;
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8Der(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(signingInput));
  const assertion = `${signingInput}.${toBase64Url(new Uint8Array(sig))}`;

  const tokenRes = await transport('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${encodeURIComponent(assertion)}`
  });
  if (!tokenRes.ok) throw new Error(`Google OAuth token exchange failed: ${tokenRes.status}`);
  const tokenJson = (await tokenRes.json()) as { access_token?: string; expires_in?: number };
  if (!tokenJson.access_token) throw new Error('Missing access_token from Google OAuth');
  const ttlSec = Math.max(60, (tokenJson.expires_in ?? 3600) - 300);
  cachedOAuthToken = { cacheKey, token: tokenJson.access_token, expiresAtSec: nowSec + ttlSec };
  return tokenJson.access_token;
}

export async function sendFcmPush(
  env: Env,
  msg: FcmDispatchMessage,
  transport: FcmTransport = fetch
): Promise<{ delivered: boolean; status: number; deadToken: boolean }> {
  const safeBanner = assertRedactedPushBanner({ title: msg.title, body: msg.body });
  if (!env.FCM_SERVICE_ACCOUNT_JSON) {
    return { delivered: false, status: 0, deadToken: false };
  }
  const sa = JSON.parse(env.FCM_SERVICE_ACCOUNT_JSON) as GoogleServiceAccount;
  const projectId = env.FCM_PROJECT_ID || sa.project_id;
  if (!projectId || !sa.client_email || !sa.private_key) {
    return { delivered: false, status: 0, deadToken: false };
  }

  const accessToken = await fetchGoogleAccessToken(sa, transport);
  const isSilent = msg.severity === 'silent';

  const messagePayload: Record<string, unknown> = {
    token: msg.fcmToken,
    android: {
      priority: msg.severity === 'urgent' ? 'HIGH' : 'NORMAL',
      ...(isSilent
        ? {}
        : {
            notification: {
              channel_id: msg.channelId,
              title: safeBanner.title,
              body: safeBanner.body,
              visibility: 'PRIVATE'
            }
          })
    },
    data: {
      eventId: msg.eventId,
      ...(isSilent ? {} : { title: safeBanner.title, body: safeBanner.body }),
      route: msg.route,
      category: msg.category,
      severity: msg.severity,
      channelId: msg.channelId,
      e2eeEnvelope: msg.e2eeEnvelope
    }
  };

  const res = await transport(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify({ message: messagePayload })
  });

  let errBody = '';
  if (!res.ok) {
    try {
      errBody = await res.text();
    } catch {
      errBody = '';
    }
  }
  const deadToken = res.status === 404 || (res.status === 400 && errBody.includes('UNREGISTERED'));
  return { delivered: res.ok, status: res.status, deadToken };
}
