import { generateKeyPairSync } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

export interface MarketEvalOverrides {
  spotPrices?: Record<string, { price: number; pct24h?: number }>;
  perpsMids?: Record<string, number>;
  perpsPct24h?: Record<string, number>;
  perpsMidsByNetwork?: Record<string, Record<string, number>>;
  perpsPricesByNetwork?: Record<string, Record<string, { mid?: number; mark?: number; oracle?: number }>>;
  perpsPct24hByNetwork?: Record<string, Record<string, number>>;
  perpsCanonicalCoinsByNetwork?: Record<string, Record<string, string>>;
  perpsPositions?: Record<string, Array<{ coin: string; distancePct: number }>>;
  perpsPositionsByNetwork?: Record<string, Record<string, Array<{ coin: string; distancePct: number }>>>;
  perpsFills?: Record<string, Array<{ coin: string; tid: number }>>;
  perpsFillsByNetwork?: Record<string, Record<string, Array<{ coin: string; tid: number }>>>;
  predictionOdds?: Record<number, number>;
  predictionOddsByNetwork?: Record<string, Record<number, number>>;
  predictionFills?: Record<string, Array<{ outcomeId: number; tid: number }>>;
  predictionFillsByNetwork?: Record<string, Record<string, Array<{ outcomeId: number; tid: number }>>>;
  settledOutcomes?: number[];
  settledOutcomesByNetwork?: Record<string, number[]>;
  oneClickStatuses?: Record<string, 'PENDING_DEPOSIT' | 'PROCESSING' | 'SUCCESS' | 'REFUNDED' | 'FAILED'>;
  matchedNoteTagPrefixes?: number[];
}

export type PrivacyMode = 'private' | 'rich';

type HttpTransport = (url: string, init: RequestInit) => Promise<Response>;

interface SqliteStatementLike {
  bind: (...values: unknown[]) => SqliteStatementLike;
  first: <T = unknown>(colName?: string) => Promise<T | null>;
  all: <T = Record<string, unknown>>() => Promise<{ results?: T[] }>;
  run: () => Promise<unknown>;
}

interface SqliteD1DatabaseLike {
  prepare: (query: string) => SqliteStatementLike;
}

interface WorkerEnvLike {
  DB: SqliteD1DatabaseLike;
  JWT_SECRET?: string;
  ALERTS_ALLOW_LOCALHOST_CORS?: string;
  ALERTS_ALLOW_INTERNAL_EVAL?: string;
  INTERNAL_EVAL_TOKEN?: string;
  APNS_USE_SANDBOX?: string;
  APNS_BUNDLE_ID?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_PRIVATE_KEY_PEM?: string;
  FCM_PROJECT_ID?: string;
  FCM_SERVICE_ACCOUNT_JSON?: string;
  ALLOWED_ORIGINS?: string;
}

const WORKER_ROOT = path.resolve(__dirname, '../../../services/alerts-push');
// Dynamically require worker modules at runtime so Cloudflare Workers D1 ambient types
// stay scoped to services/alerts-push/tsconfig.json instead of leaking into root tsc.
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { evaluateActiveRules } = require(path.join(WORKER_ROOT, 'src/evaluator')) as {
  evaluateActiveRules: (
    db: SqliteD1DatabaseLike,
    env: WorkerEnvLike,
    overrides?: MarketEvalOverrides,
    nowMs?: number,
    transports?: { apns?: HttpTransport; fcm?: HttpTransport }
  ) => Promise<{ evaluated: number; triggered: number; hardDeleted: number }>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { routeRequest } = require(path.join(WORKER_ROOT, 'src/router')) as {
  routeRequest: (
    req: Request,
    env: WorkerEnvLike,
    deps?: { transports?: { apns?: HttpTransport; fcm?: HttpTransport } }
  ) => Promise<Response>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { SqliteD1Database } = require(path.join(WORKER_ROOT, 'test/fake-d1')) as {
  SqliteD1Database: new () => SqliteD1DatabaseLike;
};

export interface CapturedPushWire {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
}

export interface RecordedWorkerRequest {
  method: string;
  path: string;
  origin?: string;
  deviceId?: string;
}

export interface FakeQuietHoursConfig {
  enabled: boolean;
  startMin: number;
  endMin: number;
  allowUrgent?: boolean;
  timezone?: string;
}

export interface FakeAlertsPushServer {
  port: number;
  url: string;
  d1: SqliteD1DatabaseLike;
  getRequests: () => RecordedWorkerRequest[];
  clearRequests: () => void;
  getCapturedApns: () => CapturedPushWire[];
  getCapturedFcm: () => CapturedPushWire[];
  clearCapturedPushes: () => void;
  getProfileCount: () => Promise<number>;
  getDeviceCount: () => Promise<number>;
  getSyncedRuleCount: () => Promise<number>;
  getSyncedRules: () => Promise<Array<{ rule_id: string; kind: string; status: string; snoozed_until: number | null }>>;
  seedMobileDevicesForActiveProfile: (privacyMode: PrivacyMode) => Promise<void>;
  setQuietHoursForMobileDevices: (profileId: string, quietHours: FakeQuietHoursConfig) => Promise<void>;
  evaluateNow: (
    overrides: MarketEvalOverrides,
    nowMs?: number
  ) => Promise<{ evaluated: number; triggered: number; hardDeleted: number }>;
  stop: () => Promise<void>;
}

function readRawBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function createEphemeralX25519PublicKeyB64Url(): string {
  const kp = generateKeyPairSync('x25519');
  const rawPub = kp.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  return Buffer.from(rawPub).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Generates common wire-encoding variants of a secret string to verify zero-leakage
 * across APNs/FCM push payloads when Privacy = Private.
 */
export function encodingVariantsOf(secret: string): string[] {
  const raw = secret.trim();
  const variants = new Set<string>();
  if (!raw) return [];
  const lower = raw.toLowerCase();
  const upper = raw.toUpperCase();
  for (const candidate of [raw, lower, upper]) {
    variants.add(candidate);
    const b64 = Buffer.from(candidate, 'utf8').toString('base64');
    variants.add(b64);
    variants.add(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
    variants.add(Buffer.from(candidate, 'utf8').toString('hex'));
    variants.add(encodeURIComponent(candidate));
  }
  return Array.from(variants).filter(v => v.length >= 4);
}

async function startSinkServer(
  handler: (capture: CapturedPushWire, res: http.ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const rawBuf = await readRawBody(req);
    const capture: CapturedPushWire = {
      method: req.method ?? 'POST',
      url: req.url ?? '/',
      headers: req.headers,
      rawBody: rawBuf.toString('utf8')
    };
    handler(capture, res);
  });
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(err => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      })
  };
}

/**
 * Starts a local HTTP server wrapping the real `services/alerts-push` worker router,
 * backed by in-memory D1 (`SqliteD1Database`) and real loopback HTTP APNs/FCM sinks.
 */
export async function startFakeAlertsPushServer(): Promise<FakeAlertsPushServer> {
  const d1 = new SqliteD1Database();
  const requests: RecordedWorkerRequest[] = [];
  const apnsCaptures: CapturedPushWire[] = [];
  const fcmCaptures: CapturedPushWire[] = [];

  const apnsSink = await startSinkServer((capture, res) => {
    apnsCaptures.push(capture);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });

  const fcmSink = await startSinkServer((capture, res) => {
    if (capture.url === '/oauth2/token') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'loopback_fcm_oauth_token', expires_in: 3600 }));
      return;
    }
    fcmCaptures.push(capture);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ name: 'projects/bread-alerts-e2e/messages/1' }));
  });

  const apnsPem = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  const fcmPem = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();

  const baseEnv: WorkerEnvLike = {
    DB: d1,
    JWT_SECRET: 'e2e_alerts_jwt_secret_minimum_32_bytes_012345',
    ALERTS_ALLOW_LOCALHOST_CORS: 'true',
    ALERTS_ALLOW_INTERNAL_EVAL: 'true',
    INTERNAL_EVAL_TOKEN: 'e2e_internal_eval_token',
    APNS_USE_SANDBOX: 'true',
    APNS_BUNDLE_ID: 'com.miden.bread',
    APNS_KEY_ID: 'E2EKEY1234',
    APNS_TEAM_ID: 'E2ETEAM567',
    APNS_PRIVATE_KEY_PEM: apnsPem,
    FCM_PROJECT_ID: 'bread-alerts-e2e',
    FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
      client_email: 'alerts-e2e@bread-alerts-e2e.iam.gserviceaccount.com',
      private_key: fcmPem,
      project_id: 'bread-alerts-e2e'
    })
  };

  const apnsTransport: HttpTransport = (targetUrl, init) => {
    const targetPath = new URL(targetUrl).pathname;
    return fetch(`${apnsSink.url}${targetPath}`, init);
  };

  const fcmTransport: HttpTransport = (targetUrl, init) => {
    const { origin, pathname } = new URL(targetUrl);
    if (origin === 'https://oauth2.googleapis.com' && pathname === '/token') {
      return fetch(`${fcmSink.url}/oauth2/token`, init);
    }
    return fetch(`${fcmSink.url}${pathname}`, init);
  };

  let serverPort = 0;

  const server = http.createServer(async (req, res) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const reqUrl = `http://127.0.0.1:${serverPort}${req.url ?? '/'}`;
    const parsedUrl = new URL(reqUrl);
    const bodyBuf = await readRawBody(req);
    const headers = new Headers();
    for (const [key, val] of Object.entries(req.headers)) {
      if (typeof val === 'string') headers.set(key, val);
      else if (Array.isArray(val)) headers.set(key, val.join(', '));
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const init: RequestInit = {
      method,
      headers,
      ...(method === 'GET' || method === 'HEAD' ? {} : { body: new Uint8Array(bodyBuf) })
    };
    const webReq = new Request(reqUrl, init);
    const recorded: RecordedWorkerRequest = { method, path: parsedUrl.pathname, origin };
    if (method === 'PUT' && parsedUrl.pathname === '/v1/devices') {
      const registration = await webReq
        .clone()
        .json()
        .catch(() => null);
      if (typeof registration?.deviceId === 'string') recorded.deviceId = registration.deviceId;
    }
    requests.push(recorded);

    const allowedOrigins = origin?.startsWith('chrome-extension://') ? origin : undefined;
    const reqEnv: WorkerEnvLike = allowedOrigins ? { ...baseEnv, ALLOWED_ORIGINS: allowedOrigins } : baseEnv;
    const webRes = await routeRequest(webReq, reqEnv, { transports: { apns: apnsTransport, fcm: fcmTransport } });

    const outHeaders: Record<string, string> = {};
    webRes.headers.forEach((value, key) => {
      outHeaders[key] = value;
    });
    const outBuf = Buffer.from(await webRes.arrayBuffer());
    res.writeHead(webRes.status, outHeaders);
    res.end(outBuf);
  });

  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  serverPort = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${serverPort}`;

  return {
    port: serverPort,
    url: baseUrl,
    d1,
    getRequests: () => [...requests],
    clearRequests: () => {
      requests.length = 0;
    },
    getCapturedApns: () => [...apnsCaptures],
    getCapturedFcm: () => [...fcmCaptures],
    clearCapturedPushes: () => {
      apnsCaptures.length = 0;
      fcmCaptures.length = 0;
    },
    async getProfileCount() {
      const row = await d1.prepare('SELECT COUNT(*) AS cnt FROM profiles').first<{ cnt: number }>();
      return Number(row?.cnt ?? 0);
    },
    async getDeviceCount() {
      const row = await d1.prepare('SELECT COUNT(*) AS cnt FROM devices').first<{ cnt: number }>();
      return Number(row?.cnt ?? 0);
    },
    async getSyncedRuleCount() {
      const row = await d1.prepare('SELECT COUNT(*) AS cnt FROM rules').first<{ cnt: number }>();
      return Number(row?.cnt ?? 0);
    },
    async getSyncedRules() {
      const res = await d1
        .prepare('SELECT rule_id, kind, status, snoozed_until FROM rules ORDER BY created_at ASC')
        .all<{ rule_id: string; kind: string; status: string; snoozed_until: number | null }>();
      return res.results ?? [];
    },
    async seedMobileDevicesForActiveProfile(privacyMode: PrivacyMode) {
      const profile = await d1
        .prepare('SELECT profile_id, generation FROM profiles ORDER BY created_at DESC LIMIT 1')
        .first<{ profile_id: string; generation: number }>();
      if (!profile) {
        throw new Error('No registered profile found in D1 to attach mobile push devices');
      }
      const now = Date.now();
      const apnsToken = 'a'.repeat(64);
      const fcmToken = 'fcm_e2e_registration_token_sample_9876543210';
      await d1
        .prepare(
          `INSERT OR REPLACE INTO devices
           (profile_id, device_id, profile_generation, platform, locale, privacy_mode, e2ee_public_key, push_token, push_token_hash, quiet_hours_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
        )
        .bind(
          profile.profile_id,
          'e2e_ios_device',
          profile.generation,
          'ios',
          'en',
          privacyMode,
          createEphemeralX25519PublicKeyB64Url(),
          apnsToken,
          `apns:${apnsToken.slice(0, 12)}`,
          now,
          now
        )
        .run();
      await d1
        .prepare(
          `INSERT OR REPLACE INTO devices
           (profile_id, device_id, profile_generation, platform, locale, privacy_mode, e2ee_public_key, push_token, push_token_hash, quiet_hours_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
        )
        .bind(
          profile.profile_id,
          'e2e_android_device',
          profile.generation,
          'android',
          'en',
          privacyMode,
          createEphemeralX25519PublicKeyB64Url(),
          fcmToken,
          `fcm:${fcmToken.slice(0, 12)}`,
          now,
          now
        )
        .run();
    },
    async setQuietHoursForMobileDevices(profileId, quietHours) {
      await d1
        .prepare(
          "UPDATE devices SET quiet_hours_json = ?, updated_at = ? WHERE profile_id = ? AND device_id IN ('e2e_ios_device', 'e2e_android_device')"
        )
        .bind(JSON.stringify(quietHours), Date.now(), profileId)
        .run();
    },
    async evaluateNow(overrides: MarketEvalOverrides, nowMs = Date.now()) {
      return evaluateActiveRules(baseEnv.DB, baseEnv, overrides, nowMs, {
        apns: apnsTransport,
        fcm: fcmTransport
      });
    },
    async stop() {
      await Promise.all([
        new Promise<void>((resolve, reject) => {
          server.close(err => (err ? reject(err) : resolve()));
          server.closeAllConnections();
        }),
        apnsSink.close(),
        fcmSink.close()
      ]);
    }
  };
}
