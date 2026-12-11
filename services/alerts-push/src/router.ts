import { authenticateRequest, clientIpFromRequest, handleAuthLogin, handleAuthNonce } from './auth';
import { sha256Hex } from './crypto';
import { timingSafeEqualBytes } from './encoding';
import { errorResponse, HttpError, jsonResponse } from './errors';
import { dispatchEventToProfileDevices, evaluateActiveRules, type MarketEvalOverrides } from './evaluator';
import type { ApnsTransport } from './push/apns';
import type { FcmTransport } from './push/fcm';
import { enforceRateLimit } from './rate-limit';
import type { Env, InboxEventRecord } from './types';
import {
  MAX_BURNERS_PER_PROFILE,
  MAX_DEVICES_PER_PROFILE,
  MAX_RULES_PER_PROFILE,
  parseRuleRevision,
  readAlertsAccountScope,
  validateDeviceId,
  validateDevicePayload,
  validateRuleId,
  validateRuleInput
} from './validation';

const MAX_REQUEST_BODY_BYTES = 64 * 1024;
const MAX_SNOOZE_MS = 7 * 86_400_000;
const REGISTRATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INBOX_DEVICE_IS_REGISTERED = `EXISTS (
  SELECT 1 FROM profiles AS p
  JOIN devices AS d ON d.profile_id = p.profile_id AND d.profile_generation = p.generation
  WHERE p.profile_id = e.profile_id AND p.generation = ? AND d.device_id = ?
    AND (
      (e.target_device_id IS NULL AND e.target_registration_id IS NULL)
      OR (
        e.target_device_id = d.device_id AND e.target_registration_id = d.registration_id AND d.registration_id = ?
        AND d.account_ref = e.account_ref AND d.origin_network = e.origin_network
      )
    )
)`;
const encoder = new TextEncoder();

async function readJsonBody(req: Request): Promise<unknown> {
  const text = await req.text();
  if (encoder.encode(text).byteLength > MAX_REQUEST_BODY_BYTES) {
    throw new HttpError(413, 'payload_too_large', 'Request body exceeds 64 KiB limit');
  }
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json', 'Malformed JSON body');
  }
}

function safeDecodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'invalid_path_param', 'Malformed path parameter');
  }
}

function resolveCorsHeaders(req: Request, env: Env): Record<string, string> {
  const origin = req.headers.get('origin')?.trim();
  if (!origin) return {};
  const allowedList = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const allowLocalhost = env.ALERTS_ALLOW_LOCALHOST_CORS === 'true';
  const isLoopbackOrigin = allowLocalhost && /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(origin);
  if (!allowedList.includes(origin) && !isLoopbackOrigin) {
    return {};
  }
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type',
    vary: 'Origin'
  };
}

function attachCors(res: Response, cors: Record<string, string>): Response {
  if (Object.keys(cors).length === 0) return res;
  const next = new Response(res.body, res);
  for (const [k, v] of Object.entries(cors)) next.headers.set(k, v);
  return next;
}

function selectDeviceEnvelope(stored: string | null, deviceId: string | null): string | undefined {
  if (!stored) return undefined;
  if (stored.startsWith('{')) {
    try {
      const map = JSON.parse(stored) as Record<string, unknown>;
      if (deviceId) {
        // Strictly return ONLY the requested device's envelope (never leak another device's ciphertext)
        return typeof map[deviceId] === 'string' ? (map[deviceId] as string) : undefined;
      }
      return Object.values(map).find((v): v is string => typeof v === 'string');
    } catch {
      return undefined;
    }
  }
  return deviceId ? undefined : stored;
}

export async function routeRequest(
  req: Request,
  env: Env,
  deps?: {
    nowMs?: () => number;
    transports?: { apns?: ApnsTransport; fcm?: FcmTransport };
  }
): Promise<Response> {
  const cors = resolveCorsHeaders(req, env);
  const reply = (body: unknown, status = 200) => attachCors(jsonResponse(body, status), cors);
  try {
    const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method.toUpperCase();
    const clientIp = clientIpFromRequest(req);

    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'cache-control': 'no-store',
          ...cors
        }
      });
    }

    if (method === 'GET' && path === '/healthz') {
      return reply({ ok: true, service: 'alerts-push', revision: env.REVISION ?? 'dev' });
    }

    const contentLengthHeader = req.headers.get('content-length');
    if (contentLengthHeader !== null && Number(contentLengthHeader) > MAX_REQUEST_BODY_BYTES) {
      throw new HttpError(413, 'payload_too_large', 'Request body exceeds 64 KiB limit');
    }

    if (method === 'POST' && path === '/v1/auth/nonce') {
      return reply(await handleAuthNonce(env.DB, await readJsonBody(req), nowMs, clientIp));
    }

    if (method === 'POST' && path === '/v1/auth/login') {
      return reply(await handleAuthLogin(env.DB, env, await readJsonBody(req), nowMs, clientIp));
    }

    if (method === 'POST' && path === '/_internal/evaluate') {
      if (env.ALERTS_ALLOW_INTERNAL_EVAL !== 'true' || !env.INTERNAL_EVAL_TOKEN) {
        throw new HttpError(404, 'not_found', 'Not found');
      }
      const providedBytes = encoder.encode(req.headers.get('x-internal-eval-token') ?? '');
      const expectedBytes = encoder.encode(env.INTERNAL_EVAL_TOKEN);
      if (!timingSafeEqualBytes(providedBytes, expectedBytes)) {
        throw new HttpError(403, 'forbidden', 'Invalid internal eval token');
      }
      const overrides = (await readJsonBody(req)) as MarketEvalOverrides;
      const stats = await evaluateActiveRules(env.DB, env, overrides, nowMs, deps?.transports);
      return reply({ ok: true, ...stats });
    }

    // All /v1/* routes below require authenticated profile + valid generation
    const auth = await authenticateRequest(env.DB, env, req, nowMs);
    await enforceRateLimit(env.DB, `api:${auth.profileId}`, 120, 60, nowMs);

    if (method === 'DELETE' && path === '/v1/profile') {
      // Every delete inside the batch is generation-gated so a stale JWT racing with delete+recreate
      // cannot wipe child rows of a newer profile generation!
      const batchRes = await env.DB.batch([
        env.DB.prepare(
          'DELETE FROM devices WHERE profile_id = ? AND EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)'
        ).bind(auth.profileId, auth.profileId, auth.generation),
        env.DB.prepare(
          'DELETE FROM rules WHERE profile_id = ? AND EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)'
        ).bind(auth.profileId, auth.profileId, auth.generation),
        env.DB.prepare(
          'DELETE FROM inbox_event_acks WHERE profile_id = ? AND EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)'
        ).bind(auth.profileId, auth.profileId, auth.generation),
        env.DB.prepare(
          'DELETE FROM inbox_events WHERE profile_id = ? AND EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)'
        ).bind(auth.profileId, auth.profileId, auth.generation),
        env.DB.prepare(
          'DELETE FROM deliveries WHERE profile_id = ? AND EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)'
        ).bind(auth.profileId, auth.profileId, auth.generation),
        env.DB.prepare(
          'DELETE FROM rule_delete_revisions WHERE profile_id = ? AND EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)'
        ).bind(auth.profileId, auth.profileId, auth.generation),
        env.DB.prepare(
          'DELETE FROM rule_snapshot_revisions WHERE profile_id = ? AND EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)'
        ).bind(auth.profileId, auth.profileId, auth.generation),
        env.DB.prepare('DELETE FROM profiles WHERE profile_id = ? AND generation = ?').bind(
          auth.profileId,
          auth.generation
        )
      ]);
      const profileDeleted = (batchRes[batchRes.length - 1]?.meta?.changes ?? 0) > 0;
      if (!profileDeleted) {
        throw new HttpError(401, 'stale_generation', 'Session invalidated by profile deletion');
      }
      return reply({ deleted: true });
    }

    if (method === 'PUT' && path === '/v1/devices') {
      const dev = validateDevicePayload(await readJsonBody(req));
      const tokenHash = dev.pushToken ? await sha256Hex(`${dev.platform}:${dev.pushToken}`) : null;
      const statements = [
        env.DB.prepare(
          `INSERT INTO batch_assert (code) SELECT 'device_limit_reached'
           WHERE EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)
             AND (SELECT COUNT(*) FROM devices WHERE profile_id = ? AND device_id != ?) >= ?`
        ).bind(auth.profileId, auth.generation, auth.profileId, dev.deviceId, MAX_DEVICES_PER_PROFILE)
      ];
      if (tokenHash) {
        const reassignedToken = `push_token_hash = ? AND profile_id != ?
          AND EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)`;
        const retiringDevices = `SELECT profile_id, device_id FROM devices WHERE ${reassignedToken}
          AND EXISTS (
            SELECT 1 FROM profiles AS previous
            WHERE previous.profile_id = devices.profile_id AND previous.generation = devices.profile_generation
          )`;
        const binding = [tokenHash, auth.profileId, auth.profileId, auth.generation];
        statements.push(
          env.DB.prepare(
            `DELETE FROM rules WHERE (profile_id, owner_device_id) IN (${retiringDevices})`
          ).bind(...binding),
          env.DB.prepare(
            `DELETE FROM inbox_event_acks WHERE (profile_id, device_id) IN (${retiringDevices})`
          ).bind(...binding),
          env.DB.prepare(`DELETE FROM devices WHERE ${reassignedToken}`).bind(...binding)
        );
      }

      const categoryPrefsJson = dev.categories ? JSON.stringify(dev.categories) : null;
      statements.push(
        env.DB.prepare(
          `INSERT INTO devices (profile_id, device_id, profile_generation, platform, locale, privacy_mode, e2ee_public_key, push_token, push_token_hash, quiet_hours_json, category_prefs_json, registration_id, account_ref, origin_network, created_at, updated_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)
           ON CONFLICT(profile_id, device_id) DO UPDATE SET
             profile_generation = excluded.profile_generation,
             platform = excluded.platform,
             locale = excluded.locale,
             privacy_mode = excluded.privacy_mode,
             e2ee_public_key = excluded.e2ee_public_key,
             push_token = excluded.push_token,
             push_token_hash = excluded.push_token_hash,
             quiet_hours_json = excluded.quiet_hours_json,
             category_prefs_json = CASE WHEN excluded.category_prefs_json IS NULL
               THEN devices.category_prefs_json ELSE excluded.category_prefs_json END,
             registration_id = CASE WHEN devices.profile_generation = excluded.profile_generation
               THEN COALESCE(devices.registration_id, excluded.registration_id) ELSE excluded.registration_id END,
             account_ref = excluded.account_ref,
             origin_network = excluded.origin_network,
             updated_at = excluded.updated_at
           RETURNING registration_id, account_ref, origin_network`
        ).bind(
          auth.profileId,
          dev.deviceId,
          auth.generation,
          dev.platform,
          dev.locale,
          dev.privacyMode,
          dev.e2eePublicKey,
          dev.pushToken,
          tokenHash,
          dev.quietHours ? JSON.stringify(dev.quietHours) : null,
          categoryPrefsJson,
          crypto.randomUUID(),
          dev.scope?.accountRef ?? null,
          dev.scope?.network ?? null,
          nowMs,
          nowMs,
          auth.profileId,
          auth.generation
        )
      );

      try {
        const result = await env.DB.batch<{
          registration_id: string;
          account_ref: string | null;
          origin_network: string | null;
        }>(statements);
        const registration = result[result.length - 1]?.results?.[0];
        if (!registration?.registration_id) {
          throw new HttpError(401, 'stale_generation', 'Session invalidated by profile deletion');
        }
        return reply({
          ok: true,
          deviceId: dev.deviceId,
          registrationId: registration.registration_id,
          ...(registration.account_ref && registration.origin_network
            ? { accountRef: registration.account_ref, network: registration.origin_network }
            : {})
        });
      } catch (err) {
        if (err instanceof Error && err.message.includes('device_limit_reached')) {
          throw new HttpError(400, 'device_limit_reached', 'Maximum devices per profile exceeded');
        }
        throw err;
      }
    }

    if (method === 'DELETE' && path.startsWith('/v1/devices/')) {
      const deviceId = safeDecodeParam(path.slice('/v1/devices/'.length));
      await env.DB.batch([
        env.DB.prepare(
          'DELETE FROM devices WHERE profile_id = ? AND device_id = ? AND EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)'
        ).bind(auth.profileId, deviceId, auth.profileId, auth.generation),
        env.DB.prepare(
          'DELETE FROM inbox_event_acks WHERE profile_id = ? AND device_id = ? AND EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)'
        ).bind(auth.profileId, deviceId, auth.profileId, auth.generation),
        env.DB.prepare(
          'DELETE FROM rules WHERE profile_id = ? AND owner_device_id = ? AND EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)'
        ).bind(auth.profileId, deviceId, auth.profileId, auth.generation),
        env.DB.prepare(
          'DELETE FROM rules WHERE profile_id = ? AND NOT EXISTS (SELECT 1 FROM devices WHERE profile_id = ?) AND EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)'
        ).bind(auth.profileId, auth.profileId, auth.profileId, auth.generation)
      ]);
      return reply({ deleted: true });
    }

    if (method === 'PUT' && path === '/v1/rules/sync') {
      const raw = (await readJsonBody(req)) as {
        deviceId?: unknown;
        rules?: unknown;
        snapshotRevision?: unknown;
        registrationId?: unknown;
        watchSnapshotComplete?: unknown;
        incompleteWatchCategories?: unknown;
      };
      if (!Array.isArray(raw?.rules)) {
        throw new HttpError(400, 'invalid_rules', 'rules array is required');
      }
      const deviceId = typeof raw.deviceId === 'string' ? raw.deviceId.trim() || null : null;
      const snapshotRevision = parseRuleRevision(raw.snapshotRevision);
      if (snapshotRevision !== null && !deviceId) {
        throw new HttpError(400, 'invalid_device_id', 'Versioned rule snapshots require a registered device');
      }
      const registrationId = raw.registrationId;
      if (
        registrationId !== undefined &&
        (snapshotRevision === null || typeof registrationId !== 'string' || !REGISTRATION_ID_RE.test(registrationId))
      ) {
        throw new HttpError(400, 'invalid_registration_id', 'Invalid registration ID for a rule snapshot');
      }
      if (
        snapshotRevision !== null &&
        raw.watchSnapshotComplete !== undefined &&
        typeof raw.watchSnapshotComplete !== 'boolean'
      ) {
        throw new HttpError(400, 'invalid_watch_snapshot_complete', 'watchSnapshotComplete must be a boolean');
      }
      const incompleteWatchCategories = raw.incompleteWatchCategories;
      if (
        incompleteWatchCategories !== undefined &&
        (snapshotRevision === null ||
          !Array.isArray(incompleteWatchCategories) ||
          incompleteWatchCategories.length > 2 ||
          incompleteWatchCategories.some(category => category !== 'perps' && category !== 'predictions'))
      ) {
        throw new HttpError(400, 'invalid_watch_categories', 'Invalid incomplete Watch categories');
      }
      if (raw.rules.length > MAX_RULES_PER_PROFILE) {
        throw new HttpError(400, 'rule_limit_exceeded', `Max ${MAX_RULES_PER_PROFILE} rules allowed per profile`);
      }

      const validated = raw.rules.map(r => validateRuleInput(r, nowMs));
      const uniqueBurners = new Set<string>();
      for (const r of validated) {
        const burner = typeof r.params.burnerAddress === 'string' ? r.params.burnerAddress.toLowerCase() : null;
        if (burner) uniqueBurners.add(burner);
      }
      if (uniqueBurners.size > MAX_BURNERS_PER_PROFILE) {
        throw new HttpError(400, 'burner_limit_exceeded', `Max ${MAX_BURNERS_PER_PROFILE} watched burners per profile`);
      }

      const incomingIds = [...new Set(validated.map(r => r.id))];
      const idPlaceholders = incomingIds.map(() => '?').join(', ');
      const protectedWatchCategories =
        incompleteWatchCategories ??
        (snapshotRevision !== null && raw.watchSnapshotComplete === false ? ['perps', 'predictions'] : []);
      const watchOmissionGuard = protectedWatchCategories.length
        ? `AND (substr(rule_id, 1, 6) <> 'watch_' OR category NOT IN (${protectedWatchCategories.map(() => '?').join(', ')}))`
        : '';
      const profileGuardSql = 'EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)';
      const deviceGuardSql =
        'EXISTS (SELECT 1 FROM devices WHERE profile_id = ? AND device_id = ? AND profile_generation = ?)';
      const sameSpotDefinitionParamsSql = (previous: string, incoming: string) => `NOT EXISTS (
        SELECT key, type, value FROM json_each(${previous}) WHERE key NOT IN ('symbol', 'quoteState')
        EXCEPT SELECT key, type, value FROM json_each(${incoming}) WHERE key NOT IN ('symbol', 'quoteState')
      ) AND NOT EXISTS (
        SELECT key, type, value FROM json_each(${incoming}) WHERE key NOT IN ('symbol', 'quoteState')
        EXCEPT SELECT key, type, value FROM json_each(${previous}) WHERE key NOT IN ('symbol', 'quoteState')
      )`;
      const armChangedSql = '(excluded.arm_rev IS NOT NULL AND excluded.arm_rev IS NOT rules.arm_rev)';
      const statements: D1PreparedStatement[] = [];

      if (deviceId) {
        // The stale check and watermark must share the transaction with omission deletes.
        statements.push(
          env.DB.prepare(
            `INSERT INTO batch_assert (code)
             SELECT err_code FROM (
               SELECT CASE
                 WHEN NOT ${profileGuardSql} THEN 'stale_generation'
                 WHEN NOT ${deviceGuardSql} THEN 'invalid_device_id'
                 WHEN EXISTS (
                   SELECT 1 FROM devices WHERE profile_id = ? AND device_id = ? AND profile_generation = ?
                     AND ? IS NOT NULL AND registration_id IS NOT ?
                 ) THEN 'stale_registration'
                 WHEN EXISTS (
                   SELECT 1 FROM rule_snapshot_revisions
                   WHERE profile_id = ? AND profile_generation = ? AND device_id = ?
                     AND snapshot_rev >= COALESCE(?, 0)
                 ) THEN 'stale_rule_snapshot'
               END AS err_code
             ) WHERE err_code IS NOT NULL`
          ).bind(
            auth.profileId,
            auth.generation,
            auth.profileId,
            deviceId,
            auth.generation,
            auth.profileId,
            deviceId,
            auth.generation,
            registrationId ?? null,
            registrationId ?? null,
            auth.profileId,
            auth.generation,
            deviceId,
            snapshotRevision
          )
        );
        if (snapshotRevision !== null) {
          statements.push(
            env.DB.prepare(
              `INSERT INTO rule_snapshot_revisions (profile_id, profile_generation, device_id, snapshot_rev)
               SELECT ?, ?, ?, ? WHERE ${profileGuardSql} AND ${deviceGuardSql}
               ON CONFLICT(profile_id, profile_generation, device_id) DO UPDATE SET snapshot_rev = excluded.snapshot_rev`
            ).bind(
              auth.profileId,
              auth.generation,
              deviceId,
              snapshotRevision,
              auth.profileId,
              auth.generation,
              auth.profileId,
              deviceId,
              auth.generation
            )
          );
        }
        if (incomingIds.length > 0) {
          statements.push(
            env.DB.prepare(
              `UPDATE rules SET owner_device_id = ?
               WHERE profile_id = ? AND owner_device_id IS NULL AND rule_id IN (${idPlaceholders})
                 AND ${profileGuardSql} AND ${deviceGuardSql}`
            ).bind(
              deviceId,
              auth.profileId,
              ...incomingIds,
              auth.profileId,
              auth.generation,
              auth.profileId,
              deviceId,
              auth.generation
            )
          );
        }
        statements.push(
          env.DB.prepare(
            `DELETE FROM rules
             WHERE profile_id = ? AND (owner_device_id = ? OR owner_device_id IS NULL)
               ${incomingIds.length > 0 ? `AND rule_id NOT IN (${idPlaceholders})` : ''}
               ${watchOmissionGuard}
               AND ${profileGuardSql} AND ${deviceGuardSql}`
          ).bind(
            auth.profileId,
            deviceId,
            ...incomingIds,
            ...protectedWatchCategories,
            auth.profileId,
            auth.generation,
            auth.profileId,
            deviceId,
            auth.generation
          )
        );
      } else {
        statements.push(
          env.DB.prepare(
            `DELETE FROM rules
             WHERE profile_id = ? AND owner_device_id IS NULL
               ${incomingIds.length > 0 ? `AND rule_id NOT IN (${idPlaceholders})` : ''}
               AND ${profileGuardSql}`
          ).bind(auth.profileId, ...incomingIds, auth.profileId, auth.generation)
        );
      }

      for (const r of validated) {
        const nextParamsJson = JSON.stringify(r.params);
        const versionedWatch = snapshotRevision !== null && r.id.startsWith('watch_');
        const clientRevision = versionedWatch ? snapshotRevision : (r.clientRevision ?? null);
        const ownsSpotSnapshot =
          deviceId &&
          registrationId &&
          snapshotRevision !== null &&
          !versionedWatch &&
          (r.kind === 'spot_price_target' || r.kind === 'spot_pct_move_24h') &&
          typeof r.params.tokenId === 'string' &&
          r.params.tokenId !== 'MIDEN';
        const sameRuleSql = `rules.kind = excluded.kind AND rules.network = excluded.network AND (
          rules.params_json = excluded.params_json${ownsSpotSnapshot
            ? ` OR (
              rules.category = excluded.category
              AND rules.arm_rev IS excluded.arm_rev
              AND rules.cooldown_sec = excluded.cooldown_sec
              AND rules.expires_at IS excluded.expires_at
              AND (excluded.account_ref IS NULL OR rules.account_ref IS excluded.account_ref)
              AND ${sameSpotDefinitionParamsSql('rules.params_json', 'excluded.params_json')}
            )`
            : ''}
        )`;
        const keepSpotQuote = ownsSpotSnapshot && r.params.quoteState === 'unknown';
        // An owned faucet keeps its last accepted quote during a registry outage.
        const paramsSql = keepSpotQuote
          ? `COALESCE((
               SELECT json_patch(?, json_object(
                 'symbol', json_extract(current.params_json, '$.symbol'),
                 'quoteState', json_extract(current.params_json, '$.quoteState')
               ))
               FROM rules AS current
               WHERE current.profile_id = ? AND current.rule_id = ? AND current.owner_device_id = ?
                 AND current.kind = ? AND current.category = ? AND current.network = ?
                 AND json_extract(current.params_json, '$.tokenId') = ?
             ), ?)`
          : '?';
        const paramsBindings = keepSpotQuote
          ? [nextParamsJson, auth.profileId, r.id, deviceId, r.kind, r.category, r.network, r.params.tokenId, nextParamsJson]
          : [nextParamsJson];
        statements.push(
          env.DB.prepare(
            `INSERT INTO rules (profile_id, rule_id, kind, category, network, owner_device_id, status, params_json, cooldown_sec, expires_at, snoozed_until, armed, created_at, updated_at, client_updated_at, client_rev, synced_client_rev, arm_rev, account_ref)
             SELECT ?, ?, ?, ?, ?, ?, ?, ${paramsSql}, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?
             WHERE ${profileGuardSql}${deviceId ? ` AND ${deviceGuardSql}` : ''}
               AND NOT EXISTS (
                 SELECT 1 FROM rule_delete_revisions WHERE profile_id = ? AND profile_generation = ? AND rule_id = ?
                   AND client_rev >= COALESCE(?, 0)
               )
             ON CONFLICT(profile_id, rule_id) DO UPDATE SET
               kind = excluded.kind,
               network = excluded.network,
               account_ref = COALESCE(excluded.account_ref, rules.account_ref),
               category = excluded.category,
               owner_device_id = excluded.owner_device_id,
               status = CASE
                 WHEN excluded.status <> 'active' OR ${armChangedSql} THEN excluded.status
                 WHEN rules.status = 'triggered' AND ${sameRuleSql} THEN rules.status
                 WHEN excluded.client_rev IS NULL AND rules.snoozed_until > ? AND ${sameRuleSql} THEN rules.status
                 ELSE excluded.status
               END,
               params_json = excluded.params_json,
               cooldown_sec = excluded.cooldown_sec,
               expires_at = excluded.expires_at,
               snoozed_until = CASE
                 WHEN excluded.client_rev = rules.client_rev AND ${sameRuleSql} AND NOT ${armChangedSql}
                   THEN rules.snoozed_until
                 WHEN (excluded.client_rev IS NULL OR substr(excluded.rule_id, 1, 6) = 'watch_')
                   AND rules.snoozed_until > ? AND ${sameRuleSql} AND NOT ${armChangedSql}
                   THEN rules.snoozed_until
                 ELSE excluded.snoozed_until
               END,
               armed = CASE
                 WHEN ${armChangedSql} OR NOT (${sameRuleSql}) THEN 1
                 ELSE rules.armed
               END,
               last_fired_at = CASE
                 WHEN ${armChangedSql} OR NOT (${sameRuleSql}) THEN NULL
                 ELSE rules.last_fired_at
               END,
               updated_at = excluded.updated_at,
               client_updated_at = excluded.client_updated_at,
               client_rev = excluded.client_rev,
               synced_client_rev = excluded.synced_client_rev,
               arm_rev = COALESCE(excluded.arm_rev, rules.arm_rev)
             WHERE rules.owner_device_id IS excluded.owner_device_id
               AND (excluded.arm_rev IS NULL OR rules.arm_rev IS NULL OR excluded.arm_rev >= rules.arm_rev
                 OR substr(excluded.rule_id, 1, 6) = 'watch_')
               AND (
               ? = 1
               OR (excluded.client_rev IS NOT NULL AND (rules.client_rev IS NULL OR excluded.client_rev > rules.client_rev))
               OR (excluded.client_rev = rules.client_rev AND (rules.synced_client_rev IS NULL OR excluded.client_rev > rules.synced_client_rev))
               OR (rules.client_rev IS NULL AND excluded.client_rev IS NULL AND excluded.client_updated_at > COALESCE(rules.client_updated_at, rules.updated_at))
             )`
          ).bind(
            auth.profileId,
            r.id,
            r.kind,
            r.category,
            r.network,
            deviceId,
            r.status,
            ...paramsBindings,
            r.cooldownSec,
            r.expiresAt ?? null,
            r.snoozedUntilMs ?? null,
            nowMs,
            nowMs,
            r.updatedAt,
            clientRevision,
            clientRevision,
            r.armRevision ?? null,
            r.accountRef ?? null,
            auth.profileId,
            auth.generation,
            ...(deviceId ? [auth.profileId, deviceId, auth.generation] : []),
            auth.profileId,
            auth.generation,
            r.id,
            clientRevision,
            nowMs,
            nowMs,
            versionedWatch ? 1 : 0
          )
        );
        if (ownsSpotSnapshot && !keepSpotQuote) {
          // A quote refresh keeps the saved rule and its runtime state.
          statements.push(
            env.DB.prepare(
              `UPDATE rules SET params_json = ?, updated_at = MAX(updated_at, ?)
               WHERE profile_id = ? AND rule_id = ? AND owner_device_id = ?
                 AND kind = ? AND category = ? AND network = ?
                 AND client_rev IS ? AND synced_client_rev IS ? AND arm_rev IS ?
                 AND cooldown_sec = ? AND expires_at IS ? AND (? IS NULL OR account_ref IS ?)
                 AND json_extract(params_json, '$.tokenId') = ?
                 AND (json_extract(params_json, '$.symbol') IS NOT ?
                   OR json_extract(params_json, '$.quoteState') IS NOT ?)
                 AND ${sameSpotDefinitionParamsSql('params_json', '?')}
                 AND ${profileGuardSql} AND ${deviceGuardSql}`
            ).bind(
              nextParamsJson,
              nowMs,
              auth.profileId,
              r.id,
              deviceId,
              r.kind,
              r.category,
              r.network,
              clientRevision,
              clientRevision,
              r.armRevision ?? null,
              r.cooldownSec,
              r.expiresAt ?? null,
              r.accountRef ?? null,
              r.accountRef ?? null,
              r.params.tokenId,
              r.params.symbol,
              r.params.quoteState ?? null,
              nextParamsJson,
              nextParamsJson,
              auth.profileId,
              auth.generation,
              auth.profileId,
              deviceId,
              auth.generation
            )
          );
        }
        if (r.accountRef && !versionedWatch) {
          // Bind a legacy definition without replaying its armed state or cooldown.
          statements.push(
            env.DB.prepare(
              `UPDATE rules SET account_ref = ?
               WHERE profile_id = ? AND rule_id = ? AND owner_device_id IS ? AND account_ref IS NULL
                 AND kind = ? AND category = ? AND network = ? AND params_json = ${paramsSql}
                 AND client_rev IS ? AND arm_rev IS ? AND COALESCE(client_updated_at, updated_at) = ?
                 AND ${profileGuardSql}${deviceId ? ` AND ${deviceGuardSql}` : ''}`
            ).bind(
              r.accountRef,
              auth.profileId,
              r.id,
              deviceId,
              r.kind,
              r.category,
              r.network,
              ...paramsBindings,
              clientRevision,
              r.armRevision ?? null,
              r.updatedAt,
              auth.profileId,
              auth.generation,
              ...(deviceId ? [auth.profileId, deviceId, auth.generation] : [])
            )
          );
        }
        if (
          r.clientRevision !== undefined &&
          r.armRevision !== undefined &&
          (r.status === 'triggered' || r.status === 'expired')
        ) {
          // A local firing changes runtime status without claiming a newer definition revision.
          statements.push(
            env.DB.prepare(
              `UPDATE rules SET status = ?, armed = 0
               WHERE profile_id = ? AND rule_id = ? AND owner_device_id IS ? AND status = 'active'
                 AND client_rev = ? AND synced_client_rev = ? AND arm_rev = ?
                 AND params_json = ${paramsSql} AND kind = ? AND network = ?
                 AND ${profileGuardSql}${deviceId ? ` AND ${deviceGuardSql}` : ''}`
            ).bind(
              r.status,
              auth.profileId,
              r.id,
              deviceId,
              r.clientRevision,
              r.clientRevision,
              r.armRevision,
              ...paramsBindings,
              r.kind,
              r.network,
              auth.profileId,
              auth.generation,
              ...(deviceId ? [auth.profileId, deviceId, auth.generation] : [])
            )
          );
        }
        if (r.clientRevision === undefined && r.status === 'active' && typeof r.reactivatedAt === 'number') {
          statements.push(
            env.DB.prepare(
              `UPDATE rules
               SET status = 'active',
                   armed = 1,
                   last_fired_at = NULL,
                   snoozed_until = NULL,
                   reactivated_at = ?,
                   updated_at = MAX(updated_at, ?)
               WHERE profile_id = ?
                 AND rule_id = ?
                 AND owner_device_id IS ?
                 AND client_rev IS NULL
                 AND ? > COALESCE(reactivated_at, 0)
                 AND ${profileGuardSql}${deviceId ? ` AND ${deviceGuardSql}` : ''}`
            ).bind(
              r.reactivatedAt,
              r.updatedAt,
              auth.profileId,
              r.id,
              deviceId,
              r.reactivatedAt,
              auth.profileId,
              auth.generation,
              ...(deviceId ? [auth.profileId, deviceId, auth.generation] : [])
            )
          );
        }
      }

      statements.push(
        env.DB.prepare(
          `INSERT INTO batch_assert (code)
           SELECT err_code FROM (
             SELECT CASE
               WHEN NOT ${profileGuardSql}
                 THEN 'stale_generation'
               WHEN ? IS NOT NULL AND NOT ${deviceGuardSql}
                 THEN 'invalid_device_id'
               WHEN (SELECT COUNT(*) FROM rules WHERE profile_id = ?) > ?
                 THEN 'rule_limit_exceeded'
               WHEN (
                 SELECT COUNT(DISTINCT CASE
                   WHEN json_valid(params_json) = 1 AND json_type(params_json, '$.burnerAddress') = 'text'
                     THEN NULLIF(LOWER(TRIM(json_extract(params_json, '$.burnerAddress'))), '')
                 END)
                 FROM rules WHERE profile_id = ?
               ) > ?
                 THEN 'burner_limit_exceeded'
             END AS err_code
           )
           WHERE err_code IS NOT NULL`
        ).bind(
          auth.profileId,
          auth.generation,
          deviceId,
          auth.profileId,
          deviceId,
          auth.generation,
          auth.profileId,
          MAX_RULES_PER_PROFILE,
          auth.profileId,
          MAX_BURNERS_PER_PROFILE
        )
      );

      try {
        await env.DB.batch(statements);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('stale_registration')) {
          return reply({ ok: true, count: 0, skipped: 'stale_registration' });
        }
        if (msg.includes('stale_rule_snapshot')) {
          return reply({ ok: true, count: 0 });
        }
        if (msg.includes('stale_generation')) {
          throw new HttpError(401, 'stale_generation', 'Session invalidated by profile deletion');
        }
        if (msg.includes('invalid_device_id')) {
          throw new HttpError(400, 'invalid_device_id', 'deviceId is not registered to this profile');
        }
        if (msg.includes('rule_limit_exceeded')) {
          throw new HttpError(400, 'rule_limit_exceeded', `Max ${MAX_RULES_PER_PROFILE} rules allowed per profile`);
        }
        if (msg.includes('burner_limit_exceeded')) {
          throw new HttpError(
            400,
            'burner_limit_exceeded',
            `Max ${MAX_BURNERS_PER_PROFILE} watched burners per profile`
          );
        }
        throw err;
      }
      return reply({ ok: true, count: validated.length });
    }

    if (method === 'DELETE' && path.startsWith('/v1/rules/')) {
      const ruleId = validateRuleId(safeDecodeParam(path.slice('/v1/rules/'.length)));
      const body = (await readJsonBody(req)) as { clientRevision?: unknown };
      const clientRevision = parseRuleRevision(body?.clientRevision);
      const profileGuardSql = 'EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)';
      const removeRule = env.DB.prepare(
        `DELETE FROM rules WHERE profile_id = ? AND rule_id = ?
           AND (client_rev IS NULL OR client_rev < ?) AND ${profileGuardSql}`
      ).bind(auth.profileId, ruleId, clientRevision, auth.profileId, auth.generation);
      if (clientRevision === null) {
        await removeRule.run();
      } else {
        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO rule_delete_revisions (profile_id, profile_generation, rule_id, client_rev)
             SELECT ?, ?, ?, ? WHERE ${profileGuardSql}
               AND NOT EXISTS (SELECT 1 FROM rules WHERE profile_id = ? AND rule_id = ? AND client_rev >= ?)
             ON CONFLICT(profile_id, profile_generation, rule_id) DO UPDATE SET
               client_rev = MAX(rule_delete_revisions.client_rev, excluded.client_rev)`
          ).bind(
            auth.profileId,
            auth.generation,
            ruleId,
            clientRevision,
            auth.profileId,
            auth.generation,
            auth.profileId,
            ruleId,
            clientRevision
          ),
          removeRule
        ]);
      }
      return reply({ deleted: true });
    }

    if (method === 'POST' && path.startsWith('/v1/rules/') && path.endsWith('/pause')) {
      const ruleId = validateRuleId(safeDecodeParam(path.slice('/v1/rules/'.length, -'/pause'.length)));
      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new HttpError(400, 'invalid_body', 'Invalid rule pause payload');
      }
      const deviceId = validateDeviceId('deviceId' in body ? body.deviceId : undefined);
      const registrationId = 'registrationId' in body ? body.registrationId : undefined;
      if (typeof registrationId !== 'string' || !REGISTRATION_ID_RE.test(registrationId)) {
        throw new HttpError(400, 'invalid_registration_id', 'Invalid registration ID for a rule pause');
      }
      const clientRevision = parseRuleRevision('clientRevision' in body ? body.clientRevision : undefined);
      if (clientRevision === null) {
        throw new HttpError(400, 'invalid_rule_revision', 'Alert rule revision is required for a rule pause');
      }

      const update = await env.DB.prepare(
        `UPDATE rules SET status = 'paused', updated_at = MAX(updated_at, ?), client_rev = ?
         WHERE profile_id = ? AND rule_id = ? AND owner_device_id = ? AND client_rev < ?
           AND EXISTS (
             SELECT 1 FROM profiles AS p
             JOIN devices AS d ON d.profile_id = p.profile_id AND d.profile_generation = p.generation
             WHERE p.profile_id = rules.profile_id AND p.generation = ?
               AND d.device_id = rules.owner_device_id AND d.registration_id = ?
           )`
      )
        .bind(nowMs, clientRevision, auth.profileId, ruleId, deviceId, clientRevision, auth.generation, registrationId)
        .run();
      return reply({ applied: (update.meta?.changes ?? 0) > 0 });
    }

    if (method === 'POST' && path.startsWith('/v1/rules/') && path.endsWith('/snooze')) {
      const ruleId = safeDecodeParam(path.slice('/v1/rules/'.length, -'/snooze'.length));
      const body = (await readJsonBody(req)) as {
        durationMs?: unknown;
        snoozedUntil?: unknown;
        clientRevision?: unknown;
        expectedArmRevision?: unknown;
        expectedClientRevision?: unknown;
      };
      const clientRevision = parseRuleRevision(body?.clientRevision);
      const expectedArmRevision = parseRuleRevision(body?.expectedArmRevision);
      const expectedClientRevision = parseRuleRevision(body?.expectedClientRevision);
      const deadline = body?.snoozedUntil;
      if (
        deadline !== undefined &&
        (typeof deadline !== 'number' || !Number.isSafeInteger(deadline) || deadline <= nowMs || deadline > nowMs + MAX_SNOOZE_MS)
      ) {
        throw new HttpError(400, 'invalid_snooze_deadline', 'Snooze deadline must be a future timestamp within seven days');
      }
      const requestedDuration =
        typeof body?.durationMs === 'number' && Number.isFinite(body.durationMs) ? body.durationMs : null;
      const durationMs =
        requestedDuration === null ? 24 * 60 * 60 * 1000 : Math.max(0, Math.min(MAX_SNOOZE_MS, requestedDuration));
      const snoozedUntil = deadline ?? (durationMs === 0 ? null : nowMs + Math.max(60_000, durationMs));
      const update = await env.DB.prepare(
        `UPDATE rules SET snoozed_until = ?, updated_at = ?, client_rev = COALESCE(?, client_rev)
         WHERE profile_id = ? AND rule_id = ?
           AND (? IS NULL OR (arm_rev = ? AND status <> 'paused'))
           AND (? IS NULL OR client_rev = ?)
           AND (client_rev IS NULL OR ? > client_rev OR (? IS NULL AND ? IS NOT NULL))
           AND EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)`
      )
        .bind(
          snoozedUntil,
          nowMs,
          clientRevision,
          auth.profileId,
          ruleId,
          expectedArmRevision,
          expectedArmRevision,
          expectedClientRevision,
          expectedClientRevision,
          clientRevision,
          clientRevision,
          expectedArmRevision,
          auth.profileId,
          auth.generation
        )
        .run();
      return reply({ ok: true, snoozedUntilMs: snoozedUntil, applied: (update.meta?.changes ?? 0) > 0 });
    }

    if (method === 'POST' && path.startsWith('/v1/rules/') && path.endsWith('/reactivate')) {
      const ruleId = safeDecodeParam(path.slice('/v1/rules/'.length, -'/reactivate'.length));
      const body = (await readJsonBody(req)) as {
        reactivatedAt?: unknown;
        clientRevision?: unknown;
        armRevision?: unknown;
        expectedSyncedClientRevision?: unknown;
      };
      const clientRevision = parseRuleRevision(body?.clientRevision);
      const armRevision = parseRuleRevision(body?.armRevision);
      // A new arm must not be installed over a definition the caller has not synced.
      const expectedSyncedClientRevision = parseRuleRevision(body?.expectedSyncedClientRevision);
      const clientReactivatedAt =
        typeof body?.reactivatedAt === 'number' && Number.isFinite(body.reactivatedAt) && body.reactivatedAt > 0
          ? body.reactivatedAt
          : null;
      await env.DB.prepare(
        `UPDATE rules
         SET status = 'active',
             armed = 1,
             last_fired_at = NULL,
             snoozed_until = NULL,
             reactivated_at = COALESCE(MAX(COALESCE(reactivated_at, 0), ?), reactivated_at),
             updated_at = ?,
             client_rev = COALESCE(?, client_rev),
             arm_rev = COALESCE(?, arm_rev)
         WHERE profile_id = ?
           AND rule_id = ?
           AND (client_rev IS NULL OR ? > client_rev)
           AND (? IS NULL OR synced_client_rev = ?)
           ${clientRevision === null && clientReactivatedAt !== null ? 'AND ? > COALESCE(reactivated_at, 0)' : ''}
           AND EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)`
      )
        .bind(
          clientReactivatedAt,
          nowMs,
          clientRevision,
          armRevision,
          auth.profileId,
          ruleId,
          clientRevision,
          expectedSyncedClientRevision,
          expectedSyncedClientRevision,
          ...(clientRevision === null && clientReactivatedAt !== null ? [clientReactivatedAt] : []),
          auth.profileId,
          auth.generation
        )
        .run();
      return reply({ ok: true, status: 'active' });
    }

    if (method === 'GET' && path === '/v1/inbox') {
      const sinceRaw = Number(url.searchParams.get('since') ?? '0');
      const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0;
      const deviceId = url.searchParams.get('deviceId')?.trim() || null;
      const registrationId = url.searchParams.get('registrationId');
      if (!deviceId) {
        throw new HttpError(400, 'invalid_device_id', 'deviceId is required');
      }
      const rawBeforeCreatedAt = url.searchParams.get('beforeCreatedAt');
      const beforeEventId = url.searchParams.get('beforeEventId');
      const beforeCreatedAt = Number(rawBeforeCreatedAt);
      const hasCursor = rawBeforeCreatedAt !== null || beforeEventId !== null;
      if (
        hasCursor &&
        (!/^\d{1,16}$/.test(rawBeforeCreatedAt ?? '') ||
          !Number.isSafeInteger(beforeCreatedAt) ||
          beforeCreatedAt <= 0 ||
          !/^[a-z0-9_-]{1,128}$/i.test(beforeEventId ?? ''))
      ) {
        throw new HttpError(400, 'invalid_inbox_cursor', 'Provide a valid beforeCreatedAt and beforeEventId pair');
      }
      const rows = await env.DB.prepare(
        `SELECT e.* FROM inbox_events AS e
         WHERE e.profile_id = ? AND e.created_at > ? AND e.acked_at IS NULL
           AND (e.expires_at IS NULL OR e.expires_at > ?)
           AND ${INBOX_DEVICE_IS_REGISTERED}
           AND NOT EXISTS (SELECT 1 FROM inbox_event_acks AS a
                           WHERE a.profile_id = e.profile_id AND a.event_id = e.event_id AND a.device_id = ?)
           ${hasCursor ? 'AND (e.created_at, e.event_id) < (?, ?)' : ''}
         ORDER BY e.created_at DESC, e.event_id DESC LIMIT 100`
      )
        .bind(
          auth.profileId,
          since,
          nowMs,
          auth.generation,
          deviceId,
          registrationId,
          deviceId,
          ...(hasCursor ? [beforeCreatedAt, beforeEventId] : [])
        )
        .all<InboxEventRecord>();

      return reply({
        profileId: auth.profileId,
        items: (rows.results ?? []).map(row => {
          const e2eeEnvelope = selectDeviceEnvelope(row.e2ee_envelope, deviceId);
          return {
            id: row.event_id,
            ...(row.rule_id ? { ruleId: row.rule_id } : {}),
            ...(typeof row.rule_arm_rev === 'number' ? { ruleArmRev: row.rule_arm_rev } : {}),
            kind: row.kind,
            category: row.category,
            severity: row.severity,
            redactedTitle: row.redacted_title,
            redactedBody: row.redacted_body,
            route: row.route,
            ...(e2eeEnvelope ? { e2eeEnvelope } : {}),
            ...(typeof row.origin_network === 'string' && row.origin_network
              ? { originNetwork: row.origin_network }
              : {}),
            ...(typeof row.account_ref === 'string' && row.account_ref ? { accountRef: row.account_ref } : {}),
            createdAt: row.created_at
          };
        })
      });
    }

    if (method === 'POST' && path === '/v1/inbox/ack') {
      const body = (await readJsonBody(req)) as { ids?: unknown; deviceId?: unknown; registrationId?: unknown };
      const deviceId = typeof body?.deviceId === 'string' ? body.deviceId.trim() : '';
      const registrationId = typeof body?.registrationId === 'string' ? body.registrationId : null;
      if (!deviceId) {
        throw new HttpError(400, 'invalid_device_id', 'deviceId is required');
      }
      const ids = Array.isArray(body?.ids) ? body.ids.filter((id): id is string => typeof id === 'string') : [];
      if (ids.length > 0) {
        const stmts = ids
          .slice(0, 100)
          .map(id =>
            env.DB.prepare(
              `INSERT INTO inbox_event_acks (profile_id, event_id, device_id, acked_at)
               SELECT e.profile_id, e.event_id, ?, ? FROM inbox_events AS e
               WHERE e.profile_id = ? AND e.event_id = ? AND ${INBOX_DEVICE_IS_REGISTERED}
               ON CONFLICT (profile_id, event_id, device_id) DO NOTHING`
            ).bind(deviceId, nowMs, auth.profileId, id, auth.generation, deviceId, registrationId)
          );
        await env.DB.batch(stmts);
      }
      return reply({ ok: true });
    }

    if (method === 'POST' && path === '/v1/profile/test-push') {
      await enforceRateLimit(env.DB, `testpush:${auth.profileId}`, 5, 60, nowMs);
      const body = (await readJsonBody(req)) as {
        deviceId?: unknown;
        registrationId?: unknown;
        accountRef?: unknown;
        network?: unknown;
      };
      const targetDeviceId =
        typeof body?.deviceId === 'string' && body.deviceId.trim() ? body.deviceId.trim() : undefined;
      const scope = readAlertsAccountScope(body?.accountRef, body?.network);
      const registrationId = body?.registrationId;
      if (
        (scope || registrationId !== undefined) &&
        (!scope || typeof registrationId !== 'string' || !REGISTRATION_ID_RE.test(registrationId))
      ) {
        throw new HttpError(400, 'invalid_test_push_scope', 'A scoped test push requires an account and registration');
      }
      const testPushScope =
        scope && typeof registrationId === 'string'
          ? { ...scope, deviceId: validateDeviceId(targetDeviceId), registrationId }
          : undefined;
      const out = await dispatchEventToProfileDevices(
        env.DB,
        env,
        {
          profileId: auth.profileId,
          kind: 'test_push',
          category: 'wallet',
          severity: 'normal',
          redactedTitle: 'Bread',
          redactedBody: 'Open Bread to view your test alert.',
          detailedTitle: 'Test alert',
          detailedBody: 'This is a test alert.',
          route: '/settings/notifications',
          ...(testPushScope ? { testPushScope } : {})
        },
        nowMs,
        deps?.transports,
        targetDeviceId,
        auth.generation
      );
      if (testPushScope && !out.eventId) {
        throw new HttpError(409, 'stale_registration', 'Test push scope no longer matches the device registration');
      }
      return reply({ sent: true, eventId: out.eventId, delivered: out.deliveredDevices });
    }

    throw new HttpError(404, 'not_found', 'Not found');
  } catch (err) {
    return attachCors(errorResponse(err), cors);
  }
}
