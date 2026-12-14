import { pemToPkcs8Der, toBase64Url } from '../encoding';
import type { AlertSeverity, Env } from '../types';
import { assertRedactedPushBanner } from './redact';

export interface FcmDispatchMessage {
  fcmToken: string;
  eventId: string;
  alertId: string;
  ruleId?: string;
  title: string;
  body: string;
  severity: AlertSeverity;
  route: string;
  primaryRoute: string;
  category: string;
  channelId: string;
  e2eeEnvelope: string;
}

export type FcmTransport = (url: string, init: RequestInit) => Promise<Response>;

export interface FcmCredentialFlight {
  pending?: Promise<string>;
}

const encoder = new TextEncoder();
const PUSH_FETCH_TIMEOUT_MS = 8_000;
const FIREBASE_MESSAGING_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TRANSIENT_CREDENTIAL_STATUSES = [408, 500, 502, 503, 504];
let cachedOAuthToken: { cacheKey: string; token: string; expiresAtSec: number } | null = null;

interface GoogleServiceAccount {
  client_email: string;
  private_key: string;
  project_id?: string;
}

class FcmCredentialResponseError extends Error {
  constructor(
    description: string,
    readonly status: number
  ) {
    super(`${description}: ${status}`);
  }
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
        scope: FIREBASE_MESSAGING_SCOPE,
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
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${encodeURIComponent(assertion)}`,
    signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS)
  });
  if (!tokenRes.ok) throw new FcmCredentialResponseError('Google OAuth token exchange failed', tokenRes.status);
  const tokenJson = (await tokenRes.json()) as { access_token?: string; expires_in?: number };
  if (!tokenJson.access_token) throw new Error('Missing access_token from Google OAuth');
  const ttlSec = Math.max(60, (tokenJson.expires_in ?? 3600) - 300);
  cachedOAuthToken = { cacheKey, token: tokenJson.access_token, expiresAtSec: nowSec + ttlSec };
  return tokenJson.access_token;
}

async function fetchFederatedAccessToken(
  sts: NonNullable<Env['FCM_STS']>,
  audience: string,
  trustChain: string,
  serviceAccount: string,
  transport: FcmTransport
): Promise<string> {
  const cacheKey = JSON.stringify([audience, trustChain, serviceAccount]);
  const nowSec = Math.floor(Date.now() / 1000);
  if (cachedOAuthToken && cachedOAuthToken.cacheKey === cacheKey && nowSec < cachedOAuthToken.expiresAtSec) {
    return cachedOAuthToken.token;
  }

  const federated = await sts.fetch('https://sts.mtls.googleapis.com/v1/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // The deployed Workers runtime requires a compatibility flag for redirect: 'error'.
    redirect: 'manual',
    body: JSON.stringify({
      audience,
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      subject_token_type: 'urn:ietf:params:oauth:token-type:mtls',
      subject_token: trustChain
    }),
    signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS)
  });
  if (!federated.ok) {
    throw new FcmCredentialResponseError('Google workload identity exchange failed', federated.status);
  }
  const { access_token: federatedToken } = await federated.json<{ access_token?: string }>();
  if (typeof federatedToken !== 'string' || !federatedToken) throw new Error('Missing Google workload identity token');

  const credential = await transport(
    `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(serviceAccount)}:generateAccessToken`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${federatedToken}`, 'content-type': 'application/json' },
      redirect: 'manual',
      body: JSON.stringify({ scope: [FIREBASE_MESSAGING_SCOPE] }),
      signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS)
    }
  );
  if (!credential.ok) throw new FcmCredentialResponseError('Google FCM credential request failed', credential.status);
  const { accessToken, expireTime } = await credential.json<{ accessToken?: string; expireTime?: string }>();
  const expiry = Date.parse(expireTime ?? '');
  if (typeof accessToken !== 'string' || !accessToken || !Number.isFinite(expiry) || expiry <= Date.now()) {
    throw new Error('Missing or expired Google FCM credential');
  }
  cachedOAuthToken = { cacheKey, token: accessToken, expiresAtSec: Math.floor(expiry / 1000) - 300 };
  return accessToken;
}

export async function sendFcmPush(
  env: Env,
  msg: FcmDispatchMessage,
  transport: FcmTransport = fetch,
  canSend?: () => Promise<boolean>,
  flight?: FcmCredentialFlight
): Promise<{ delivered: boolean; status: number; deadToken: boolean }> {
  const safeBanner = assertRedactedPushBanner({ title: msg.title, body: msg.body });
  const {
    FCM_STS: sts,
    FCM_WIF_AUDIENCE: audience,
    FCM_WIF_TRUST_CHAIN: trustChain,
    FCM_WIF_SERVICE_ACCOUNT: serviceAccount
  } = env;
  let projectId = env.FCM_PROJECT_ID;
  let fetchAccessToken: () => Promise<string>;
  if (sts || audience || trustChain || serviceAccount) {
    if (!projectId || !sts || !audience || !trustChain || !serviceAccount) {
      return { delivered: false, status: 0, deadToken: false };
    }
    fetchAccessToken = () => fetchFederatedAccessToken(sts, audience, trustChain, serviceAccount, transport);
  } else {
    if (!env.FCM_SERVICE_ACCOUNT_JSON) return { delivered: false, status: 0, deadToken: false };
    const sa = JSON.parse(env.FCM_SERVICE_ACCOUNT_JSON) as GoogleServiceAccount;
    projectId = projectId || sa.project_id;
    if (!projectId || !sa.client_email || !sa.private_key) return { delivered: false, status: 0, deadToken: false };
    fetchAccessToken = () => fetchGoogleAccessToken(sa, transport);
  }
  let accessToken: string;
  if (flight) {
    flight.pending ??= fetchAccessToken()
      .catch((error: unknown) => {
        const transient =
          (error instanceof FcmCredentialResponseError && TRANSIENT_CREDENTIAL_STATUSES.includes(error.status)) ||
          (error instanceof DOMException && error.name === 'TimeoutError');
        if (!transient) throw error;
        return fetchAccessToken();
      })
      .finally(() => {
        delete flight.pending;
      });
    accessToken = await flight.pending;
  } else {
    accessToken = await fetchAccessToken();
  }
  const isSilent = msg.severity === 'silent';

  const messagePayload: Record<string, unknown> = {
    token: msg.fcmToken,
    android: {
      priority: msg.severity === 'urgent' ? 'HIGH' : 'NORMAL'
    },
    data: {
      eventId: msg.eventId,
      alertId: msg.alertId,
      ...(msg.ruleId ? { ruleId: msg.ruleId } : {}),
      ...(isSilent ? {} : { title: safeBanner.title, body: safeBanner.body }),
      route: msg.route,
      primaryRoute: msg.primaryRoute,
      category: msg.category,
      severity: msg.severity,
      channelId: msg.channelId,
      e2eeEnvelope: msg.e2eeEnvelope
    }
  };

  if (canSend && !(await canSend())) return { delivered: false, status: 0, deadToken: false };
  const res = await transport(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify({ message: messagePayload }),
    signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS)
  });

  let deadToken = false;
  if (res.status === 404) {
    try {
      const body = await res.json<{ error?: { details?: unknown } }>();
      const details = body?.error?.details;
      deadToken =
        Array.isArray(details) &&
        details.some(
          detail =>
            detail?.['@type'] === 'type.googleapis.com/google.firebase.fcm.v1.FcmError' &&
            detail?.errorCode === 'UNREGISTERED'
        );
    } catch {
      // An unreadable response cannot confirm that a registration was removed.
    }
  }
  return { delivered: res.ok, status: res.status, deadToken };
}
