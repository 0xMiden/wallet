/**
 * @jest-environment node
 */
import { generateKeyPairSync } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';

import { decryptAlertPayloadEnvelope, fromBase64Url } from '../../../src/lib/alerts/crypto';
import { dispatchEventToProfileDevices, evaluateActiveRules, resolveCronMarketData } from '../src/evaluator';
import worker from '../src/index';
import { assertRedactedPushBanner } from '../src/push/redact';
import { routeRequest } from '../src/router';
import type { Env, RuleRecord } from '../src/types';
import { sanitizeServerRoute } from '../src/validation';
import { SqliteD1Database } from './fake-d1';

const VALID_APNS_TOKEN_A = 'a'.repeat(64);
const VALID_APNS_TOKEN_B = 'b'.repeat(64);
const VALID_APNS_TOKEN_DEAD = 'dead'.repeat(16);
const VALID_FCM_TOKEN = 'fcm_registration_token_sample_1234567890';

function makeIdentity(seedByte: number) {
  const priv = new Uint8Array(32).fill(seedByte);
  const pub = bytesToHex(secp256k1.getPublicKey(priv, true));
  const sign = (msg: string) =>
    bytesToHex(secp256k1.sign(sha256(utf8ToBytes(msg)), priv, { prehash: false, lowS: true }).toCompactRawBytes());
  return { priv, pub, sign };
}

function makeDeviceE2eeKeyPair() {
  const kp = generateKeyPairSync('x25519');
  const rawPub = kp.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const rawPriv = kp.privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32);
  const toB64Url = (buf: Uint8Array) =>
    Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return {
    publicKeyB64Url: toB64Url(rawPub),
    privateKeyBytes: new Uint8Array(rawPriv)
  };
}

function makeEs256Pem(): string {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

function makeRsaPem(): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

describe('alerts-push Cloudflare Worker & D1 security/privacy invariants', () => {
  let d1: SqliteD1Database;
  let nowMs: number;
  let env: Env;
  const apnsCalls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  const fcmCalls: Array<{ url: string; body: string | null }> = [];

  const transports = {
    apns: async (url: string, init: RequestInit) => {
      apnsCalls.push({
        url,
        headers: (init.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init.body))
      });
      if (url.includes(VALID_APNS_TOKEN_DEAD)) {
        return new Response(JSON.stringify({ reason: 'BadDeviceToken' }), { status: 400 });
      }
      return new Response('{}', { status: 200 });
    },
    fcm: async (url: string, init: RequestInit) => {
      fcmCalls.push({ url, body: typeof init.body === 'string' ? init.body : null });
      if (url.includes('oauth2.googleapis.com')) {
        return new Response(JSON.stringify({ access_token: 'goog_tok_1', expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ name: 'projects/miden/messages/1' }), { status: 200 });
    }
  };

  beforeEach(() => {
    d1 = new SqliteD1Database();
    nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
    apnsCalls.length = 0;
    fcmCalls.length = 0;
    env = {
      DB: d1,
      JWT_SECRET: 'test-jwt-secret-must-be-long-and-random-1234',
      ALERTS_ALLOW_INTERNAL_EVAL: 'true',
      ALERTS_ALLOW_LOCALHOST_CORS: 'true',
      ALLOWED_ORIGINS: 'https://wallet.bread.example',
      INTERNAL_EVAL_TOKEN: 'eval_secret_123',
      APNS_KEY_ID: 'KEY123',
      APNS_TEAM_ID: 'TEAM123',
      APNS_BUNDLE_ID: 'com.miden.bread',
      APNS_PRIVATE_KEY_PEM: makeEs256Pem(),
      FCM_PROJECT_ID: 'miden-wallet',
      FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
        client_email: 'alerts@miden.iam.gserviceaccount.com',
        private_key: makeRsaPem()
      })
    };
  });

  afterEach(() => {
    d1.close();
  });

  async function req(
    method: string,
    path: string,
    body?: unknown,
    token?: string,
    headers?: Record<string, string>
  ) {
    const r = await routeRequest(
      new Request(`https://alerts.test${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          'cf-connecting-ip': '198.51.100.1',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(headers ?? {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      }),
      env,
      { nowMs: () => nowMs, transports }
    );
    return { status: r.status, headers: r.headers, json: (await r.json()) as Record<string, any> };
  }

  async function loginAs(identity: ReturnType<typeof makeIdentity>) {
    const nonceRes = await req('POST', '/v1/auth/nonce', { publicKey: identity.pub });
    expect(nonceRes.status).toBe(200);
    const msg = `miden-alerts:login:${nonceRes.json.nonce}:${identity.pub}`;
    const loginRes = await req('POST', '/v1/auth/login', {
      publicKey: identity.pub,
      message: msg,
      signature: identity.sign(msg)
    });
    expect(loginRes.status).toBe(200);
    return loginRes.json as { accessToken: string; expiresIn: number; profileId: string };
  }

  async function registerWorkerFixtureDevice(
    accessToken: string,
    deviceId: string,
    options: {
      platform?: 'ios' | 'android';
      pushToken?: string;
      e2eePublicKey?: string;
      quietHours?: { enabled: boolean; startMin: number; endMin: number; timezone: string };
      categories?: { prices: boolean; perps: boolean; predictions: boolean; wallet: boolean };
    } = {}
  ): Promise<string> {
    const { platform = 'ios', e2eePublicKey = makeDeviceE2eeKeyPair().publicKeyB64Url, ...deviceOptions } = options;
    const registration = await req(
      'PUT',
      '/v1/devices',
      {
        deviceId,
        platform,
        privacyMode: 'private',
        e2eePublicKey,
        ...deviceOptions
      },
      accessToken
    );
    expect(registration.status).toBe(200);
    const registrationId: unknown = registration.json.registrationId;
    if (typeof registrationId !== 'string') throw new Error('Fixture device was not registered');
    return registrationId;
  }

  function pauseFixtureRule(id: string, symbol: string, targetPrice: string, nowMs: number) {
    return {
      id,
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      status: 'active',
      params: { symbol, direction: 'above', targetPrice },
      clientRevision: 5,
      armRevision: 3,
      cooldownSec: 120,
      updatedAt: nowMs
    };
  }

  function seedFixtureInboxEvent(
    profileId: string,
    eventId: string,
    createdAt: number,
    expiresAt: number | null = null
  ) {
    d1.db
      .prepare(
        `INSERT INTO inbox_events (event_id, profile_id, kind, category, severity, redacted_title, redacted_body, route, created_at, expires_at)
         VALUES (?, ?, 'price_target', 'prices', 'normal', 'Price alert', 'Open Wallet', '/alerts', ?, ?)`
      )
      .run(eventId, profileId, createdAt, expiresAt);
  }

  it('retires the previous device rules and Inbox receipts when the same provider token moves profiles', async () => {
    const previous = await loginAs(makeIdentity(107));
    const next = await loginAs(makeIdentity(108));
    const deviceId = 'fixture_shared_install';
    const siblingId = 'fixture_retained_sibling';
    const push = { platform: 'android', pushToken: VALID_FCM_TOKEN } as const;
    const previousReg = await registerWorkerFixtureDevice(previous.accessToken, deviceId, push);
    const siblingReg = await registerWorkerFixtureDevice(previous.accessToken, siblingId);
    const nextReg = await registerWorkerFixtureDevice(next.accessToken, deviceId);
    const sync = (accessToken: string, id: string, registrationId: string, rule: ReturnType<typeof pauseFixtureRule>) =>
      req('PUT', '/v1/rules/sync', { deviceId: id, registrationId, snapshotRevision: 1, rules: [rule] }, accessToken);
    expect(
      (await sync(previous.accessToken, deviceId, previousReg, pauseFixtureRule('fixture_retired', 'BTC', '100', nowMs)))
        .status
    ).toBe(200);
    expect(
      (await sync(previous.accessToken, siblingId, siblingReg, pauseFixtureRule('fixture_sibling', 'ETH', '100', nowMs)))
        .status
    ).toBe(200);
    expect(
      (await sync(next.accessToken, deviceId, nextReg, pauseFixtureRule('fixture_new_owner', 'BTC', '200', nowMs)))
        .status
    ).toBe(200);

    seedFixtureInboxEvent(previous.profileId, 'fixture_previous_event', nowMs - 1);
    seedFixtureInboxEvent(next.profileId, 'fixture_next_event', nowMs - 1);
    const ack = (accessToken: string, deviceId: string, registrationId: string, eventId: string) =>
      req('POST', '/v1/inbox/ack', { deviceId, registrationId, ids: [eventId] }, accessToken);
    expect((await ack(previous.accessToken, deviceId, previousReg, 'fixture_previous_event')).status).toBe(200);
    expect((await ack(previous.accessToken, siblingId, siblingReg, 'fixture_previous_event')).status).toBe(200);
    expect((await ack(next.accessToken, deviceId, nextReg, 'fixture_next_event')).status).toBe(200);
    expect(d1.db.prepare('SELECT COUNT(*) AS count FROM inbox_event_acks').get()).toEqual({ count: 3 });

    expect(await registerWorkerFixtureDevice(next.accessToken, deviceId, push)).toBe(nextReg);
    const devices = (profileId: string) =>
      d1.db.prepare('SELECT device_id FROM devices WHERE profile_id = ?').all(profileId);
    expect(devices(previous.profileId)).toEqual([{ device_id: siblingId }]);
    expect(devices(next.profileId)).toEqual([{ device_id: deviceId }]);

    const evaluation = await evaluateActiveRules(
      d1,
      env,
      { spotPrices: { BTC: { price: 150 }, ETH: { price: 150 } } },
      nowMs,
      transports
    );
    const rules = (profileId: string) =>
      d1.db.prepare('SELECT rule_id FROM rules WHERE profile_id = ? ORDER BY rule_id').all(profileId);
    const receipts = (profileId: string) =>
      d1.db.prepare('SELECT device_id FROM inbox_event_acks WHERE profile_id = ? ORDER BY device_id').all(profileId);
    expect({
      previousRules: rules(previous.profileId),
      previousReceipts: receipts(previous.profileId),
      triggered: evaluation.triggered
    }).toEqual({
      previousRules: [{ rule_id: 'fixture_sibling' }],
      previousReceipts: [{ device_id: siblingId }],
      triggered: 1
    });
    expect(rules(next.profileId)).toEqual([{ rule_id: 'fixture_new_owner' }]);
    expect(receipts(next.profileId)).toEqual([{ device_id: deviceId }]);
    expect(
      d1.db.prepare('SELECT rule_id FROM inbox_events WHERE profile_id = ? AND rule_id IS NOT NULL').all(previous.profileId)
    ).toEqual([{ rule_id: 'fixture_sibling' }]);
  });

  it('retains delivery dedup for the same held settlement after a week', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(109));
    await registerWorkerFixtureDevice(accessToken, 'fixture_long_settlement');
    const rule = {
      id: 'fixture_held_settlement',
      kind: 'prediction_settlement',
      category: 'predictions',
      network: 'mainnet',
      updatedAt: nowMs,
      params: { burnerAddress: '0x1111111111111111111111111111111111111111', outcomeIds: [42] }
    };
    const fillRule = {
      ...rule,
      id: 'fixture_prediction_fill',
      kind: 'prediction_fill',
      params: { burnerAddress: rule.params.burnerAddress }
    };
    expect((await req('PUT', '/v1/rules/sync', { rules: [rule, fillRule] }, accessToken)).status).toBe(200);
    const settled = { settledOutcomes: [42] };
    const first = {
      ...settled,
      predictionFills: { [rule.params.burnerAddress]: [{ outcomeId: 42, tid: 1 }] }
    };
    expect((await evaluateActiveRules(d1, env, first, nowMs, transports)).triggered).toBe(2);
    const weekMs = 7 * 24 * 60 * 60 * 1000;
    const settlementExpiry = nowMs + 365 * 24 * 60 * 60 * 1000;
    const receipts = () =>
      d1.db.prepare('SELECT rule_id, expires_at FROM deliveries WHERE profile_id = ? ORDER BY rule_id').all(profileId);
    expect(receipts()).toEqual([
      { rule_id: rule.id, expires_at: settlementExpiry },
      { rule_id: fillRule.id, expires_at: nowMs + weekMs }
    ]);

    nowMs += weekMs + 1;
    await evaluateActiveRules(d1, env, { settledOutcomes: [] }, nowMs, transports);
    expect(receipts()).toEqual([{ rule_id: rule.id, expires_at: settlementExpiry }]);
    expect((await evaluateActiveRules(d1, env, settled, nowMs, transports)).triggered).toBe(0);
    expect(d1.db.prepare('SELECT rule_id FROM inbox_events WHERE profile_id = ? ORDER BY rule_id').all(profileId)).toEqual([
      { rule_id: rule.id },
      { rule_id: fillRule.id }
    ]);
  });

  it.each(['fresh page', 'cursor page'] as const)(
    'keeps expired Inbox events out of a %s before the retention sweep',
    async page => {
      const { accessToken, profileId } = await loginAs(makeIdentity(110));
      const deviceId = 'fixture_retention_inbox';
      const registrationId = await registerWorkerFixtureDevice(accessToken, deviceId);
      seedFixtureInboxEvent(profileId, 'fixture_fresh_expired', nowMs - 1, nowMs);
      seedFixtureInboxEvent(profileId, 'fixture_valid', nowMs - 2, nowMs + 1);
      seedFixtureInboxEvent(profileId, 'fixture_older_expired', nowMs - 3, nowMs - 1);
      seedFixtureInboxEvent(profileId, 'fixture_legacy', nowMs - 4);
      const query = new URLSearchParams({ deviceId, registrationId });
      if (page === 'cursor page') {
        query.set('beforeCreatedAt', String(nowMs - 2));
        query.set('beforeEventId', 'fixture_valid');
      }

      const inbox = await req('GET', `/v1/inbox?${query}`, undefined, accessToken);
      expect(inbox.status).toBe(200);
      expect(inbox.json.items.map((item: { id: string }) => item.id)).toEqual(
        page === 'fresh page' ? ['fixture_valid', 'fixture_legacy'] : ['fixture_legacy']
      );
    }
  );

  it.each(['spot_price_target', 'spot_pct_move_24h'] as const)(
    'keeps ticker-only %s alerts in the Inbox and routes an explicit faucet to Trade',
    async kind => {
      const { accessToken, profileId } = await loginAs(makeIdentity(97));
      const deviceId = 'fixture_spot_route_device';
      const dev = makeDeviceE2eeKeyPair();
      await registerWorkerFixtureDevice(accessToken, deviceId, { e2eePublicKey: dev.publicKeyB64Url });
      const faucetId = 'mtst1azhcg3xy5lqfzy2xv6km5fw96qqklx5k';
      const params =
        kind === 'spot_price_target'
          ? { symbol: 'BTC', direction: 'above', targetPrice: '100' }
          : { symbol: 'BTC', direction: 'up', thresholdPct: 5 };
      const rule = { kind, category: 'prices', network: 'mainnet', updatedAt: nowMs };
      const sync = await req(
        'PUT',
        '/v1/rules/sync',
        {
          rules: [
            { ...rule, id: 'spot_ticker_only', params },
            { ...rule, id: 'spot_with_faucet', params: { ...params, tokenId: faucetId } }
          ]
        },
        accessToken
      );
      expect(sync.status).toBe(200);
      const result = await evaluateActiveRules(
        d1,
        env,
        { spotPrices: { BTC: { price: 150, pct24h: 10 } } },
        nowMs,
        transports
      );
      expect(result.triggered).toBe(2);

      const inbox = await req('GET', '/v1/inbox?deviceId=' + deviceId, undefined, accessToken);
      expect(inbox.status).toBe(200);
      expect(inbox.json.items).toHaveLength(2);
      const details = Object.fromEntries(
        inbox.json.items.map((item: { id: string; ruleId: string; e2eeEnvelope: string }) => [
          item.ruleId,
          decryptAlertPayloadEnvelope(item.e2eeEnvelope, dev.privateKeyBytes, { profileId, deviceId, eventId: item.id })
        ])
      );
      const route = `/token-detail/${faucetId}?action=trade&alertId=spot_with_faucet`;
      expect(details.spot_with_faucet).toMatchObject({ route, primaryAction: { id: 'trade', route } });
      expect(details.spot_ticker_only).toMatchObject({ route: '/alerts?tab=inbox' });
      expect(details.spot_ticker_only).not.toHaveProperty('primaryAction');
    }
  );

  it('refreshes only the current owned Spot quote at the same rule revision', async () => {
    const { accessToken } = await loginAs(makeIdentity(98));
    const deviceId = 'fixture_spot_sync_device';
    const registrationId = await registerWorkerFixtureDevice(accessToken, deviceId);
    const id = 'fixture_spot_canonical_quote';
    const params = {
      symbol: 'BTC',
      tokenId: 'mtst1azhcg3xy5lqfzy2xv6km5fw96qqklx5k',
      direction: 'above',
      targetPrice: '100'
    };
    const rule = {
      ...pauseFixtureRule(id, params.symbol, params.targetPrice, nowMs),
      params,
      snoozedUntilMs: nowMs + 600_000
    };
    const sync = (snapshotRevision: number, ruleParams: typeof params) =>
      req(
        'PUT',
        '/v1/rules/sync',
        { deviceId, registrationId, snapshotRevision, rules: [{ ...rule, params: ruleParams }] },
        accessToken
      );
    expect((await sync(10, params)).status).toBe(200);
    d1.db.prepare('UPDATE rules SET armed = 0, last_fired_at = ? WHERE rule_id = ?').run(nowMs - 1, id);
    const read = () =>
      d1.db.prepare(
        'SELECT params_json, armed, last_fired_at, snoozed_until, client_rev, arm_rev, status FROM rules WHERE rule_id = ?'
      ).get(id);
    const original = read();
    expect(original).toMatchObject({
      params_json: JSON.stringify(params),
      armed: 0,
      last_fired_at: nowMs - 1,
      snoozed_until: rule.snoozedUntilMs,
      client_rev: rule.clientRevision,
      arm_rev: rule.armRevision,
      status: 'active'
    });

    expect((await sync(10, { ...params, symbol: 'ETH' })).json.count).toBe(0);
    expect(read()).toEqual(original);
    expect((await sync(11, { ...params, symbol: 'ETH', targetPrice: '99' })).status).toBe(200);
    expect(read()).toEqual(original);
    expect(
      (await sync(12, { ...params, symbol: 'ETH', tokenId: 'mtst1ar3nfx83zanxz5ftttzdakrwcuw5fcz0' })).status
    ).toBe(200);
    expect(read()).toEqual(original);

    expect((await sync(13, { ...params, symbol: 'ETH' })).status).toBe(200);
    expect(read()).toEqual({ ...original, params_json: JSON.stringify({ ...params, symbol: 'ETH' }) });
    expect((await sync(12, { ...params, symbol: 'BTC' })).json.count).toBe(0);
    expect(read()).toMatchObject({ params_json: JSON.stringify({ ...params, symbol: 'ETH' }) });

    nowMs = rule.snoozedUntilMs + 1;
    d1.db.prepare('UPDATE rules SET armed = 1 WHERE rule_id = ?').run(id);
    const fire = (btc: number, eth: number) =>
      evaluateActiveRules(d1, env, { spotPrices: { BTC: { price: btc }, ETH: { price: eth } } }, nowMs, transports);
    expect((await fire(200, 50)).triggered).toBe(0);
    expect((await fire(50, 200)).triggered).toBe(1);
  });

  it.each(['spot_price_target', 'spot_pct_move_24h'] as const)(
    'keeps %s quiet after a confirmed mapping removal while preserving the same rule',
    async kind => {
      const { accessToken } = await loginAs(makeIdentity(99));
      const deviceId = 'fixture_unlisted_spot_quote';
      const registrationId = await registerWorkerFixtureDevice(accessToken, deviceId);
      const id = 'fixture_unlisted_quote';
      const target =
        kind === 'spot_price_target'
          ? { direction: 'above', targetPrice: '100' }
          : { direction: 'up', thresholdPct: 5 };
      const params = { tokenId: 'mtst1azhcg3xy5lqfzy2xv6km5fw96qqklx5k', symbol: 'BTC', ...target };
      const rule = { ...pauseFixtureRule(id, 'BTC', '100', nowMs), kind };
      const sync = (
        snapshotRevision: number,
        quote: { symbol: string; quoteState?: string },
        clientRevision = rule.clientRevision
      ) =>
        req(
          'PUT',
          '/v1/rules/sync',
          {
            deviceId,
            registrationId,
            snapshotRevision,
            rules: [{ ...rule, clientRevision, params: { ...params, ...quote } }]
          },
          accessToken
        );
      const read = () =>
        d1.db
          .prepare('SELECT params_json, status, armed, client_rev, arm_rev, last_fired_at, snoozed_until FROM rules WHERE rule_id = ?')
          .get(id);
      const fire = (btc: number, eth: number) =>
        evaluateActiveRules(
          d1,
          env,
          { spotPrices: { BTC: { price: btc, pct24h: btc >= 100 ? 15 : 0 }, ETH: { price: eth, pct24h: eth >= 100 ? 15 : 0 } } },
          nowMs,
          transports
        );

      expect((await sync(20, { symbol: 'BTC' })).status).toBe(200);
      const initial = read();
      expect(initial).toMatchObject({
        params_json: JSON.stringify(params),
        status: 'active',
        armed: 1,
        client_rev: 5,
        arm_rev: 3
      });
      expect((await sync(21, { symbol: 'ETH', quoteState: 'unknown' })).status).toBe(200);
      expect(read()).toEqual(initial);

      expect((await sync(22, { symbol: 'BTC', quoteState: 'unlisted' })).status).toBe(200);
      expect((await fire(150, 50)).triggered).toBe(0);
      expect(read()).toEqual({ ...initial, params_json: JSON.stringify({ ...params, quoteState: 'unlisted' }) });
      expect((await sync(23, { symbol: 'BTC', quoteState: 'unknown' })).status).toBe(200);
      expect(read()).toMatchObject({ params_json: JSON.stringify({ ...params, quoteState: 'unlisted' }) });
      expect((await sync(24, { symbol: 'ETH' })).status).toBe(200);
      const remapped = { ...initial, params_json: JSON.stringify({ ...params, symbol: 'ETH' }) };
      expect(read()).toEqual(remapped);
      expect((await sync(25, { symbol: 'BTC', quoteState: 'unknown' }, 6)).status).toBe(200);
      expect(read()).toEqual({ ...remapped, client_rev: 6 });
      expect((await fire(150, 50)).triggered).toBe(0);
      expect((await fire(50, 150)).triggered).toBe(1);
    }
  );

  it.each([
    { label: 'confirmed unlisted quote', status: 'triggered', quote: { symbol: 'BTC', quoteState: 'unlisted' } },
    { label: 'replacement quote symbol', status: 'active', quote: { symbol: 'ETH' } }
  ] as const)('preserves Spot runtime state across a newer local Snooze with a $label', async ({ status, quote }) => {
    const { accessToken } = await loginAs(makeIdentity(101));
    const deviceId = 'fixture_spot_snooze_quote';
    const registrationId = await registerWorkerFixtureDevice(accessToken, deviceId);
    const id = 'fixture_snooze_quote';
    const params = {
      symbol: 'BTC',
      tokenId: 'mtst1azhcg3xy5lqfzy2xv6km5fw96qqklx5k',
      direction: 'above',
      targetPrice: '100'
    };
    const rule = { ...pauseFixtureRule(id, 'BTC', '100', nowMs), params };
    const sync = (snapshotRevision: number, saved: typeof rule & { snoozedUntilMs?: number }) =>
      req('PUT', '/v1/rules/sync', { deviceId, registrationId, snapshotRevision, rules: [saved] }, accessToken);
    expect((await sync(30, rule)).status).toBe(200);
    const firedAt = nowMs - 10_000;
    d1.db.prepare('UPDATE rules SET status = ?, armed = 0, last_fired_at = ? WHERE rule_id = ?').run(status, firedAt, id);

    const snoozedUntilMs = nowMs + 60_000;
    const snooze = { ...rule, clientRevision: 6, params: { ...params, ...quote }, snoozedUntilMs };
    expect((await sync(31, snooze)).status).toBe(200);
    const current = () =>
      d1.db
        .prepare('SELECT status, params_json, armed, last_fired_at, snoozed_until, client_rev, arm_rev FROM rules WHERE rule_id = ?')
        .get(id);
    expect(current()).toEqual({
      status,
      params_json: JSON.stringify(snooze.params),
      armed: 0,
      last_fired_at: firedAt,
      snoozed_until: snoozedUntilMs,
      client_rev: 6,
      arm_rev: rule.armRevision
    });

    const changedTarget = {
      ...snooze,
      clientRevision: 7,
      params: { ...snooze.params, symbol: 'SOL', targetPrice: '105' }
    };
    expect((await sync(32, changedTarget)).status).toBe(200);
    expect(current()).toMatchObject({
      status: 'active',
      armed: 1,
      last_fired_at: null,
      client_rev: 7,
      arm_rev: rule.armRevision
    });

    d1.db.prepare('UPDATE rules SET armed = 0, last_fired_at = ? WHERE rule_id = ?').run(firedAt, id);
    const rearmed = { ...changedTarget, clientRevision: 8, armRevision: 8, params: { ...changedTarget.params, symbol: 'ETH' } };
    expect((await sync(33, rearmed)).status).toBe(200);
    expect(current()).toMatchObject({ status: 'active', armed: 1, last_fired_at: null, client_rev: 8, arm_rev: 8 });
  });

  it('pauses only the owned rule at the profile cap without replacing its snapshot', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(95));
    const ownerId = 'fixture_pause_owner';
    const siblingId = 'fixture_pause_sibling';
    const ownerRegistration = await registerWorkerFixtureDevice(accessToken, ownerId);
    const siblingRegistration = await registerWorkerFixtureDevice(accessToken, siblingId);
    const target = pauseFixtureRule('pause_target', 'BTC', '100', nowMs);
    const ownerRules = [
      target,
      ...Array.from({ length: 48 }, (_, i) => pauseFixtureRule(`pause_keep_${i}`, 'BTC', '1000', nowMs))
    ];
    const sync = (deviceId: string, registrationId: string, snapshotRevision: number, rules: unknown[]) =>
      req('PUT', '/v1/rules/sync', { deviceId, registrationId, snapshotRevision, rules }, accessToken);
    expect((await sync(ownerId, ownerRegistration, 1, ownerRules)).status).toBe(200);
    expect(
      (await sync(siblingId, siblingRegistration, 1, [pauseFixtureRule('sibling_alert', 'ETH', '100', nowMs)])).status
    ).toBe(200);

    const ruleRows = d1.db.prepare('SELECT * FROM rules WHERE profile_id = ? ORDER BY rule_id');
    const before = ruleRows.all(profileId);
    expect(before).toHaveLength(50);
    nowMs += 1_000;
    const pause = (clientRevision: number) =>
      req(
        'POST',
        '/v1/rules/pause_target/pause',
        { deviceId: ownerId, registrationId: ownerRegistration, clientRevision },
        accessToken
      );
    const result = await pause(6);
    expect(result.status).toBe(200);
    expect(result.json).toEqual({ applied: true });
    const after = before.map(row =>
      row.rule_id === target.id ? { ...row, status: 'paused', client_rev: 6, updated_at: nowMs } : row
    );
    expect(ruleRows.all(profileId)).toEqual(after);

    for (const revision of [6, 5]) {
      const repeated = await pause(revision);
      expect(repeated.status).toBe(200);
      expect(repeated.json).toEqual({ applied: false });
    }
    expect(ruleRows.all(profileId)).toEqual(after);
    expect((await sync(ownerId, ownerRegistration, 2, ownerRules)).status).toBe(200);
    expect(
      d1.db.prepare("SELECT status, client_rev, synced_client_rev, arm_rev FROM rules WHERE rule_id = 'pause_target'")
        .get()
    ).toEqual({ status: 'paused', client_rev: 6, synced_client_rev: 5, arm_rev: 3 });

    const evaluated = await evaluateActiveRules(
      d1,
      env,
      { spotPrices: { BTC: { price: 110 }, ETH: { price: 110 } } },
      nowMs + 1_000,
      transports
    );
    expect(evaluated.triggered).toBe(1);
    expect(d1.db.prepare('SELECT rule_id FROM inbox_events WHERE profile_id = ?').all(profileId)).toEqual([
      { rule_id: 'sibling_alert' }
    ]);
  });

  it('requires the exact current device registration and a versioned rule for pause', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(96));
    const ownerId = 'fixture_pause_bound';
    const siblingId = 'fixture_pause_other';
    const registrationId = await registerWorkerFixtureDevice(accessToken, ownerId);
    const siblingRegistration = await registerWorkerFixtureDevice(accessToken, siblingId);
    const target = pauseFixtureRule('bound_alert', 'BTC', '100', nowMs);
    const legacy = { ...pauseFixtureRule('legacy_alert', 'ETH', '100', nowMs), clientRevision: undefined };
    const sync = await req(
      'PUT',
      '/v1/rules/sync',
      { deviceId: ownerId, registrationId, snapshotRevision: 1, rules: [target, legacy] },
      accessToken
    );
    expect(sync.status).toBe(200);

    const pause = (id: string, body: unknown) => req('POST', `/v1/rules/${id}/pause`, body, accessToken);
    const declined: Array<[ruleId: string, body: { deviceId: string; registrationId: string; clientRevision: number }]> = [
      [target.id, { deviceId: siblingId, registrationId: siblingRegistration, clientRevision: 6 }],
      [target.id, { deviceId: ownerId, registrationId: siblingRegistration, clientRevision: 6 }],
      [legacy.id, { deviceId: ownerId, registrationId, clientRevision: 6 }],
      ['missing_alert', { deviceId: ownerId, registrationId, clientRevision: 6 }]
    ];
    for (const [id, body] of declined) {
      const result = await pause(id, body);
      expect(result.status).toBe(200);
      expect(result.json).toEqual({ applied: false });
    }
    for (const body of [
      { registrationId, clientRevision: 6 },
      { deviceId: ownerId, clientRevision: 6 },
      { deviceId: ownerId, registrationId },
      { deviceId: ownerId, registrationId, clientRevision: 1.5 }
    ]) {
      expect((await pause(target.id, body)).status).toBe(400);
    }

    expect(d1.db.prepare('SELECT rule_id, status, client_rev FROM rules WHERE profile_id = ? ORDER BY rule_id')
      .all(profileId)).toEqual([
      { rule_id: 'bound_alert', status: 'active', client_rev: 5 },
      { rule_id: 'legacy_alert', status: 'active', client_rev: null }
    ]);
  });

  it('R5 worker continues inbox discovery behind a full unstageable page', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(70));
    const deviceId = 'fixture_r5_inbox';
    await registerWorkerFixtureDevice(accessToken, deviceId);
    const knownAccountRef = 'a'.repeat(64);
    const unknownAccountRef = 'b'.repeat(64);
    const insert = d1.db.prepare(
      "INSERT INTO inbox_events (event_id, profile_id, kind, category, severity, redacted_title, redacted_body, route, created_at, origin_network, account_ref) VALUES (?, ?, 'price_target', 'prices', 'normal', 'Price alert', 'Open Wallet', '/alerts', ?, 'mainnet', ?)"
    );
    const blockedIds = Array.from({ length: 100 }, (_, i) => `blocked_${String(i).padStart(2, '0')}`);
    for (const [i, id] of blockedIds.entries()) {
      insert.run(id, profileId, nowMs + i, unknownAccountRef);
    }
    insert.run('available_a', profileId, nowMs, knownAccountRef);
    insert.run('available_b', profileId, nowMs, knownAccountRef);

    const fetchInbox = (before?: { id: string; createdAt: number }) => {
      const params = new URLSearchParams({ deviceId });
      if (before) {
        params.set('beforeCreatedAt', String(before.createdAt));
        params.set('beforeEventId', before.id);
      }
      return req('GET', `/v1/inbox?${params}`, undefined, accessToken);
    };

    const first = await fetchInbox();
    expect(first.status).toBe(200);
    expect(first.json.items.map((item: { id: string }) => item.id)).toEqual([...blockedIds].reverse());
    const boundary = first.json.items.at(-1);

    insert.run('fresh_event', profileId, nowMs + 100, knownAccountRef);
    const fresh = await fetchInbox();
    expect(fresh.status).toBe(200);
    expect(fresh.json.items[0].id).toBe('fresh_event');

    const older = await fetchInbox(boundary);
    expect(older.status).toBe(200);
    expect(older.json.items[0]?.id).toBe('available_b');
    expect(older.json.items.map((item: { id: string }) => item.id)).toEqual(['available_b', 'available_a']);
    expect(older.json.items.map((item: { accountRef: string }) => item.accountRef)).toEqual([
      knownAccountRef,
      knownAccountRef
    ]);

    const ackBody = { deviceId, ids: ['available_b', 'available_a'] };
    expect((await req('POST', '/v1/inbox/ack', ackBody, accessToken)).status).toBe(200);
    expect(
      d1.db
        .prepare('SELECT event_id, device_id FROM inbox_event_acks WHERE profile_id = ? ORDER BY event_id')
        .all(profileId)
    ).toEqual([
      { event_id: 'available_a', device_id: deviceId },
      { event_id: 'available_b', device_id: deviceId }
    ]);
    expect((await fetchInbox(boundary)).json.items).toEqual([]);
  });

  it.each(['first page', 'cursor page', 'ACK'] as const)(
    'binds Inbox %s to the registered device in the current profile generation',
    async operation => {
      const { accessToken, profileId } = await loginAs(makeIdentity(72));
      const retiredDeviceId = 'fixture_inbox_retired';
      const deviceId = 'fixture_inbox_sibling';
      await registerWorkerFixtureDevice(accessToken, retiredDeviceId);
      await registerWorkerFixtureDevice(accessToken, deviceId);
      const push = await req('POST', '/v1/profile/test-push', { deviceId }, accessToken);
      expect(push.status).toBe(200);
      const eventId = push.json.eventId;
      expect((await req('DELETE', `/v1/devices/${retiredDeviceId}`, undefined, accessToken)).status).toBe(200);
      const profile = d1.db.prepare('SELECT generation FROM profiles WHERE profile_id = ?').get(profileId);
      const generation = profile?.generation;
      expect(typeof generation).toBe('number');

      const prepare = d1.prepare.bind(d1);
      const inboxQueries: Array<{ sql: string; bindings: unknown[] }> = [];
      const prepareSpy = jest.spyOn(d1, 'prepare').mockImplementation(sql => {
        const statement = prepare(sql);
        if (/^\s*(?:SELECT e\.\* FROM inbox_events|INSERT INTO inbox_event_acks)\b/.test(sql)) {
          const bind = statement.bind.bind(statement);
          jest.spyOn(statement, 'bind').mockImplementation((...bindings: unknown[]) => {
            inboxQueries.push({ sql, bindings });
            return bind(...bindings);
          });
        }
        return statement;
      });
      try {
        if (operation === 'ACK') {
          const ack = await req('POST', '/v1/inbox/ack', { deviceId, ids: [eventId] }, accessToken);
          expect(ack.status).toBe(200);
          expect(ack.json).toEqual({ ok: true });
          expect(d1.db.prepare('SELECT event_id, device_id FROM inbox_event_acks').all()).toEqual([
            { event_id: eventId, device_id: deviceId }
          ]);
        } else {
          const params = new URLSearchParams({ deviceId });
          if (operation === 'cursor page') {
            params.set('beforeCreatedAt', String(nowMs + 1));
            params.set('beforeEventId', 'fixture_cursor');
          }
          const inbox = await req('GET', `/v1/inbox?${params}`, undefined, accessToken);
          expect(inbox.status).toBe(200);
          expect(inbox.json.items).toEqual([
            expect.objectContaining({ id: eventId, e2eeEnvelope: expect.any(String) })
          ]);
        }
      } finally {
        prepareSpy.mockRestore();
      }
      expect(inboxQueries).toHaveLength(1);
      const { sql, bindings } = inboxQueries[0]!;
      expect(sql).toMatch(/\bprofiles\b[\s\S]*\bgeneration\s*=\s*\?/i);
      expect(sql).toMatch(/\b(?:FROM|JOIN)\s+devices\b/i);
      expect(sql).toMatch(/\bprofile_generation\s*=\s*\w+\.generation\b/i);
      expect(sql).toMatch(/\bdevice_id\s*=\s*\?/i);
      expect(bindings).toEqual(expect.arrayContaining([deviceId, generation]));
    }
  );

  it('R5 worker rejects incomplete or out-of-range inbox cursors', async () => {
    const { accessToken } = await loginAs(makeIdentity(71));
    const deviceId = 'fixture_r5_cursor';
    await registerWorkerFixtureDevice(accessToken, deviceId);
    for (const cursor of [
      'beforeCreatedAt=1',
      'beforeEventId=evt_fixture',
      'beforeCreatedAt=1.5&beforeEventId=evt_fixture',
      'beforeCreatedAt=9007199254740992&beforeEventId=evt_fixture',
      'beforeCreatedAt=1&beforeEventId=',
      `beforeCreatedAt=1&beforeEventId=${'a'.repeat(129)}`
    ]) {
      const result = await req('GET', `/v1/inbox?deviceId=${deviceId}&${cursor}`, undefined, accessToken);
      expect(result.status).toBe(400);
      expect(result.json.error).toBe('invalid_inbox_cursor');
    }
  });

  it('keeps the exact alert origin when the originating rules are edited or deleted', async () => {
    const alertIdentity = makeIdentity(45);
    const { accessToken, profileId } = await loginAs(alertIdentity);
    const deviceId = 'fixture_f45_ios';
    await registerWorkerFixtureDevice(accessToken, deviceId, { pushToken: VALID_APNS_TOKEN_A });
    await registerWorkerFixtureDevice(accessToken, 'fixture_f45_android', {
      platform: 'android', pushToken: VALID_FCM_TOKEN
    });
    const changedScope = '1'.repeat(64);
    const deletedScope = '2'.repeat(64);
    const editedScope = '3'.repeat(64);
    const common = {
      kind: 'spot_price_target',
      category: 'prices',
      params: { symbol: 'BTC', direction: 'above', targetPrice: '90000' },
      status: 'active',
      updatedAt: nowMs,
      clientRevision: 11,
      armRevision: 11
    };
    const changedRule = {
      ...common, id: 'f45_edited', network: 'testnet', accountRef: changedScope
    };
    const deletedRule = {
      ...common, id: 'f45_deleted', network: 'mainnet', accountRef: deletedScope
    };
    const sync = (rules: unknown[]) => req('PUT', '/v1/rules/sync', { deviceId, rules }, accessToken);
    expect((await sync([{ ...changedRule, accountRef: undefined }, deletedRule])).status).toBe(200);
    const previousFire = nowMs - 360_000;
    d1.db
      .prepare('UPDATE rules SET last_fired_at = ? WHERE profile_id = ? AND rule_id = ?')
      .run(previousFire, profileId, changedRule.id);
    expect((await sync([changedRule, deletedRule])).status).toBe(200);
    expect(
      d1.db
        .prepare('SELECT account_ref, armed, last_fired_at FROM rules WHERE profile_id = ? AND rule_id = ?')
        .get(profileId, changedRule.id)
    ).toEqual({ account_ref: changedScope, armed: 1, last_fired_at: previousFire });
    const fired = await evaluateActiveRules(
      d1, env, { spotPrices: { BTC: { price: 95_000 } } }, nowMs + 1_000, transports
    );
    expect(fired.triggered).toBe(2);
    const sentViaApns = apnsCalls.map(call => call.body as { eventId: string; ruleId: string });
    const sentViaFcm = fcmCalls.filter(call => call.url.includes('messages:send')).map(call =>
      (JSON.parse(call.body ?? '{}') as { message: { data: { eventId: string; ruleId: string } } }).message.data
    );
    for (const sent of [sentViaApns, sentViaFcm]) {
      expect(sent.map(message => message.ruleId).sort()).toEqual(['f45_deleted', 'f45_edited']);
      expect(JSON.stringify(sent)).not.toContain(changedScope);
      expect(JSON.stringify(sent)).not.toContain(deletedScope);
      expect(JSON.stringify(sent)).not.toContain(alertIdentity.pub);
      expect(sent.every(message => !Object.hasOwn(message, 'accountPublicKey'))).toBe(true);
    }

    nowMs += 2_000;
    expect((await sync([
      { ...changedRule, network: 'mainnet', accountRef: editedScope, clientRevision: 12, armRevision: 12, updatedAt: nowMs },
      deletedRule
    ])).status).toBe(200);
    const removed = await req('DELETE', '/v1/rules/f45_deleted', { clientRevision: 12 }, accessToken);
    expect(removed.status).toBe(200);
    expect(d1.db.prepare(
      'SELECT rule_id, network, arm_rev, account_ref FROM rules WHERE profile_id = ? ORDER BY rule_id'
    ).all(profileId)).toEqual([
      { rule_id: 'f45_edited', network: 'mainnet', arm_rev: 12, account_ref: editedScope }
    ]);

    const inbox = await req('GET', `/v1/inbox?deviceId=${deviceId}`, undefined, accessToken);
    expect(inbox.status).toBe(200);
    expect(inbox.json.profileId).toBe(profileId);
    expect(inbox.json.items).toHaveLength(2);
    expect(inbox.json.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: sentViaApns.find(message => message.ruleId === 'f45_edited')!.eventId,
        ruleId: 'f45_edited',
        ruleArmRev: 11,
        originNetwork: 'testnet',
        accountRef: changedScope
      }),
      expect.objectContaining({
        id: sentViaApns.find(message => message.ruleId === 'f45_deleted')!.eventId,
        ruleId: 'f45_deleted',
        ruleArmRev: 11,
        originNetwork: 'mainnet',
        accountRef: deletedScope
      })
    ]));
    expect(JSON.stringify(inbox.json)).not.toContain(alertIdentity.pub);
    expect(inbox.json.items.every((item: unknown) => item !== null && typeof item === 'object' &&
      !Object.hasOwn(item, 'accountPublicKey'))).toBe(true);
  });

  it.each([
    { side: 0, yesProbability: 0 },
    { side: 1, yesProbability: 100 }
  ])('fires a below target and rearms a repeating above target at 0% for side $side', async ({ side, yesProbability }) => {
    const { accessToken, profileId } = await loginAs(makeIdentity(37));
    const deviceId = 'fixture_f37_device';
    await registerWorkerFixtureDevice(accessToken, deviceId);

    const common = {
      kind: 'prediction_odds_target',
      category: 'predictions',
      network: 'mainnet',
      status: 'active',
      updatedAt: nowMs
    };
    const sync = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId,
        rules: [
          {
            ...common,
            id: 'f37_fire',
            params: { outcomeId: 101, side, direction: 'below', targetProbability: '20' }
          },
          {
            ...common,
            id: 'f37_rearm',
            params: { outcomeId: 101, side, direction: 'above', targetProbability: '20', repeat: true }
          }
        ]
      },
      accessToken
    );
    expect(sync.status).toBe(200);
    expect(
      d1.db.prepare("UPDATE rules SET armed = 0 WHERE profile_id = ? AND rule_id = 'f37_rearm'").run(profileId).changes
    ).toBe(1);

    const result = await evaluateActiveRules(d1, env, { predictionOdds: { 101: yesProbability } }, nowMs, transports);
    expect(result).toMatchObject({ evaluated: 2, triggered: 1, failed: 0 });
    expect(
      d1.db.prepare('SELECT rule_id, status, armed FROM rules WHERE profile_id = ? ORDER BY rule_id').all(profileId)
    ).toEqual([
      { rule_id: 'f37_fire', status: 'triggered', armed: 0 },
      { rule_id: 'f37_rearm', status: 'active', armed: 1 }
    ]);
    expect(d1.db.prepare('SELECT rule_id FROM inbox_events WHERE profile_id = ?').all(profileId)).toEqual([
      { rule_id: 'f37_fire' }
    ]);

    const laterYesProbability = side === 0 ? 25 : 75;
    const repeat = await evaluateActiveRules(
      d1,
      env,
      { predictionOdds: { 101: laterYesProbability } },
      nowMs + 1_000,
      transports
    );
    expect(repeat).toMatchObject({ evaluated: 1, triggered: 1, failed: 0 });
    expect(
      d1.db.prepare('SELECT rule_id FROM inbox_events WHERE profile_id = ? ORDER BY rule_id').all(profileId)
    ).toEqual([{ rule_id: 'f37_fire' }, { rule_id: 'f37_rearm' }]);
  });

  it('keeps numeric prediction endpoints without coercing missing provider odds to zero', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(37));
    const deviceId = 'fixture_f37_quotes';
    await registerWorkerFixtureDevice(accessToken, deviceId);
    const sync = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId,
        rules: [{
          id: 'f37_provider',
          kind: 'prediction_odds_target',
          category: 'predictions',
          network: 'mainnet',
          params: { outcomeId: 41, side: 0, direction: 'below', targetProbability: '20' },
          updatedAt: nowMs
        }]
      },
      accessToken
    );
    expect(sync.status).toBe(200);
    const rules = d1.db.prepare('SELECT * FROM rules WHERE profile_id = ?').all(profileId) as unknown as RuleRecord[];
    expect(rules).toHaveLength(1);

    const provider = jest.fn<typeof fetch>(async (_input, init) => {
      const { type } = JSON.parse(String(init?.body)) as { type: string };
      if (type === 'outcomeMeta') {
        return Response.json({
          outcomes: [
            { outcome: 41, yesPx: '0' },
            { outcome: 42, yesPx: 1 },
            { outcome: 43, yesPx: null },
            { outcome: 44, yesPx: ' ' },
            { outcome: 45, yesPx: false },
            { outcome: 46 },
            { outcome: 47 },
            { outcome: 48 }
          ]
        });
      }
      if (type === 'spotMetaAndAssetCtxs') {
        return Response.json([{}, [
          { coin: '#460', midPx: null, markPx: null },
          { coin: '#470', midPx: '', markPx: null },
          { coin: '#480', midPx: null, markPx: '0' }
        ]]);
      }
      throw new Error('Unexpected prediction provider request');
    });

    const result = await resolveCronMarketData(rules, provider);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(result.predictionOddsByNetwork?.mainnet).toEqual({ 41: 0, 42: 100, 48: 0 });
  });

  it('C-14 loads HIP-4 odds from USDC quotes only and resolves indexed and named pairs', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(73));
    const deviceId = 'fixture_prediction_usdc';
    await registerWorkerFixtureDevice(accessToken, deviceId);
    const sync = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId,
        rules: [
          {
            id: 'prediction_usdc',
            kind: 'prediction_odds_target',
            category: 'predictions',
            network: 'mainnet',
            params: { outcomeId: 41, side: 0, direction: 'above', targetProbability: '62.5' },
            updatedAt: nowMs
          }
        ]
      },
      accessToken
    );
    expect(sync.status).toBe(200);
    const { results: rules } = await d1
      .prepare('SELECT * FROM rules WHERE profile_id = ?')
      .bind(profileId)
      .all<RuleRecord>();
    expect(rules).toHaveLength(1);

    const provider = jest.fn<typeof fetch>(async (_input, init) => {
      const { type }: { type: string } = JSON.parse(String(init?.body));
      if (type === 'outcomeMeta') {
        return Response.json({ outcomes: [41, 42, 43, 44, 45, 46, 47].map(outcome => ({ outcome })) });
      }
      if (type === 'spotMetaAndAssetCtxs') {
        return Response.json([
          {
            tokens: [
              { index: 0, name: 'USDC' },
              { index: 1, name: 'EURC' },
              { index: 2, name: '+420' },
              { index: 3, name: '+430' },
              { index: 4, name: '+440' },
              { index: 5, name: '+450' },
              { index: 6, name: '+470' }
            ],
            universe: [
              { index: 1, tokens: [2, 0], name: '@42' },
              { index: 2, tokens: [3, 1], name: '#430/EURC' },
              { index: 3, tokens: [4, 0], name: '#440/USDC' },
              { index: 4, tokens: [4, 1], name: '#440/EURC' },
              { index: 5, tokens: [5, 0], name: '@45' },
              { index: 8, tokens: [6, 0], name: '#470/USDC' },
              { index: 9, tokens: [6, 1], name: '#470/EURC' }
            ]
          },
          [
            { coin: '#410/USDC', midPx: '0.75' },
            { midPx: '0.5' },
            { midPx: '0.875' },
            { coin: '#440/USDC', midPx: '0.625' },
            { coin: '#440', midPx: '0.875' },
            { coin: '@45', midPx: '0' },
            { coin: '#460', midPx: '1' },
            { coin: '#430', midPx: '0.875' },
            {},
            { coin: '#470', midPx: '0.9' }
          ]
        ]);
      }
      throw new Error('Unexpected prediction provider request');
    });

    const result = await resolveCronMarketData(rules, provider);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(result.predictionOddsByNetwork?.mainnet).toEqual({ 41: 75, 42: 50, 44: 62.5, 45: 0, 46: 100 });
  });

  it.each(['outcome flag', 'settled question'])(
    'R5 worker keeps settled odds armed and delivers settlement via %s',
    async settlementSource => {
      const { accessToken, profileId } = await loginAs(makeIdentity(80));
      const deviceId = 'fixture_r5_settled';
      await registerWorkerFixtureDevice(accessToken, deviceId, { pushToken: VALID_APNS_TOKEN_A });
      const common = { category: 'predictions', network: 'mainnet', status: 'active', updatedAt: nowMs };
      const sync = await req(
        'PUT',
        '/v1/rules/sync',
        {
          deviceId,
          rules: [
            {
              ...common,
              id: 'settled_odds',
              kind: 'prediction_odds_target',
              params: { outcomeId: 41, side: 0, direction: 'above', targetProbability: '0.60' }
            },
            {
              ...common,
              id: 'settlement_notice',
              kind: 'prediction_settlement',
              params: { outcomeIds: [41] }
            }
          ]
        },
        accessToken
      );
      expect(sync.status).toBe(200);

      const provider = jest.fn<typeof fetch>(async (_input, init) => {
        const { type } = JSON.parse(String(init?.body)) as { type: string };
        if (type === 'outcomeMeta') {
          return Response.json({
            outcomes: [{ outcome: 41, settled: settlementSource === 'outcome flag' }],
            questions: settlementSource === 'settled question' ? [{ settledNamedOutcomes: [41] }] : []
          });
        }
        if (type === 'spotMetaAndAssetCtxs') return Response.json([{}, [{ coin: '#410', midPx: '0.65' }]]);
        throw new Error('Unexpected prediction provider request');
      });

      const result = await evaluateActiveRules(d1, env, undefined, nowMs, transports, provider);
      expect(provider).toHaveBeenCalledTimes(2);
      expect(result.failed).toBe(0);
      expect(apnsCalls.map(call => call.body.ruleId)).toContain('settlement_notice');
      expect(
        d1.db
          .prepare("SELECT status, armed, last_fired_at FROM rules WHERE profile_id = ? AND rule_id = 'settled_odds'")
          .get(profileId)
      ).toEqual({ status: 'active', armed: 1, last_fired_at: null });
      expect(apnsCalls.map(call => call.body.ruleId)).toEqual(['settlement_notice']);
      expect(d1.db.prepare('SELECT rule_id FROM inbox_events WHERE profile_id = ?').all(profileId)).toEqual([
        { rule_id: 'settlement_notice' }
      ]);
    }
  );

  it('evaluates perp thresholds with the selected price basis and legacy mark fallback', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(75));
    const deviceId = 'fixture_perp_price_basis';
    await registerWorkerFixtureDevice(accessToken, deviceId);
    const rule = (
      id: string,
      coin: string,
      direction: 'above' | 'below',
      targetPrice: string,
      priceBasis?: 'mark' | 'mid' | 'oracle',
      network = 'mainnet'
    ) => ({
      id,
      kind: 'perps_price_target',
      category: 'perps',
      network,
      status: 'active',
      params: { coin, direction, targetPrice, ...(priceBasis ? { priceBasis } : {}) },
      updatedAt: nowMs
    });
    const sync = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId,
        rules: [
          rule('legacy_mid', 'ETH', 'below', '100'),
          rule('explicit_mid', 'ETH', 'below', '100', 'mid'),
          rule('explicit_mark', 'ETH', 'above', '100', 'mark'),
          rule('explicit_oracle', 'ETH', 'above', '120', 'oracle'),
          rule('legacy_fallback', 'BTC', 'above', '100'),
          rule('missing_mid', 'BTC', 'above', '100', 'mid'),
          rule('missing_oracle', 'BTC', 'above', '100', 'oracle'),
          rule('testnet_oracle', 'ETH', 'above', '120', 'oracle', 'testnet')
        ]
      },
      accessToken
    );
    expect(sync.status).toBe(200);

    const provider = jest.fn<typeof fetch>(async (input, init) => {
      const { type }: { type: string } = JSON.parse(String(init?.body));
      if (type !== 'metaAndAssetCtxs') throw new Error('Unexpected perp provider request');
      if (new URL(String(input)).hostname.includes('testnet')) {
        return Response.json([
          { universe: [{ name: 'ETH' }] },
          [{ midPx: '110', markPx: '125', oraclePx: '80' }]
        ]);
      }
      return Response.json([
        { universe: [{ name: 'ETH' }, { name: 'BTC' }] },
        [{ midPx: '90', markPx: '110', oraclePx: '125' }, { midPx: null, markPx: '110' }]
      ]);
    });
    await evaluateActiveRules(d1, env, undefined, nowMs, transports, provider);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(
      d1.db.prepare('SELECT rule_id FROM inbox_events WHERE profile_id = ? ORDER BY rule_id').all(profileId)
    ).toEqual([
      { rule_id: 'explicit_mark' },
      { rule_id: 'explicit_mid' },
      { rule_id: 'explicit_oracle' },
      { rule_id: 'legacy_fallback' },
      { rule_id: 'legacy_mid' }
    ]);
    expect(
      d1.db
        .prepare(
          "SELECT rule_id, armed FROM rules WHERE profile_id = ? AND rule_id IN ('missing_mid', 'missing_oracle', 'testnet_oracle') ORDER BY rule_id"
        )
        .all(profileId)
    ).toEqual([
      { rule_id: 'missing_mid', armed: 1 },
      { rule_id: 'missing_oracle', armed: 1 },
      { rule_id: 'testnet_oracle', armed: 1 }
    ]);
  });

  it('rejects an invalid explicit perp price basis', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(76));
    const deviceId = 'fixture_invalid_price_basis';
    await registerWorkerFixtureDevice(accessToken, deviceId);
    const result = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId,
        rules: [
          {
            id: 'invalid_price_basis',
            kind: 'perps_price_target',
            category: 'perps',
            network: 'mainnet',
            params: { coin: 'ETH', direction: 'above', targetPrice: '100', priceBasis: 'last' },
            updatedAt: nowMs
          }
        ]
      },
      accessToken
    );
    expect(result.status).toBe(400);
    expect(result.json.error).toBe('invalid_params');
    expect(d1.db.prepare('SELECT rule_id FROM rules WHERE profile_id = ?').all(profileId)).toEqual([]);
  });

  it('keeps zero spot and perp prices invalid for threshold alerts', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(37));
    const deviceId = 'fixture_f37_prices';
    await registerWorkerFixtureDevice(accessToken, deviceId);
    const sync = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId,
        rules: [
          {
            id: 'f37_spot',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            params: { symbol: 'BTC', direction: 'below', targetPrice: '100' },
            updatedAt: nowMs
          },
          {
            id: 'f37_perp',
            kind: 'perps_price_target',
            category: 'perps',
            network: 'mainnet',
            params: { coin: 'ETH', direction: 'below', targetPrice: '100' },
            updatedAt: nowMs
          }
        ]
      },
      accessToken
    );
    expect(sync.status).toBe(200);

    const result = await evaluateActiveRules(
      d1, env, { spotPrices: { BTC: { price: 0 } }, perpsMids: { ETH: 0 } }, nowMs, transports
    );
    expect(result).toMatchObject({ evaluated: 2, triggered: 0, failed: 0 });
    expect(
      d1.db.prepare('SELECT rule_id, status, armed FROM rules WHERE profile_id = ? ORDER BY rule_id').all(profileId)
    ).toEqual([
      { rule_id: 'f37_perp', status: 'active', armed: 1 },
      { rule_id: 'f37_spot', status: 'active', armed: 1 }
    ]);
    expect(d1.db.prepare('SELECT rule_id FROM inbox_events WHERE profile_id = ?').all(profileId)).toEqual([]);
  });

  async function runScheduledWorkerFixture(scheduledEnv = env): Promise<void> {
    const waitUntil = jest.fn<ExecutionContext['waitUntil']>();
    await worker.scheduled({} as ScheduledController, scheduledEnv, { waitUntil } as unknown as ExecutionContext);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await waitUntil.mock.calls[0]![0];
  }

  it('C-13 leaves liquidation deliveries and cooldowns unchanged until a live mark is available', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(39));
    const deviceId = 'fixture_live_margin';
    const burner = '0x' + '1'.repeat(40);
    await registerWorkerFixtureDevice(accessToken, deviceId);
    const rule = {
      id: 'live_margin',
      kind: 'perps_margin_health',
      category: 'perps',
      network: 'mainnet',
      params: { burnerAddress: burner, urgentDistancePct: 8, cautionDistancePct: 15 },
      cooldownSec: 900,
      updatedAt: nowMs
    };
    expect((await req('PUT', '/v1/rules/sync', { deviceId, rules: [rule] }, accessToken)).status).toBe(200);

    let markPx: string | undefined;
    let entryPx = '100';
    const provider: typeof fetch = async (_input, init) => {
      const { type }: { type: string } = JSON.parse(String(init?.body));
      if (type === 'metaAndAssetCtxs') {
        return Response.json([{ universe: [{ name: 'BTC' }] }, [{ midPx: '100', markPx }]]);
      }
      if (type === 'clearinghouseState') {
        return Response.json({
          assetPositions: [{ position: { coin: 'BTC', szi: '1', entryPx, liquidationPx: '96' } }]
        });
      }
      throw new Error('Unexpected fixture lookup');
    };
    const tick = (offset: number) => evaluateActiveRules(d1, env, undefined, nowMs + offset, transports, provider);
    const cooldowns = () => d1.db.prepare('SELECT delivered_at FROM deliveries WHERE profile_id = ?').all(profileId);

    expect((await tick(0)).triggered).toBe(0);
    expect(cooldowns()).toEqual([]);
    markPx = '100';
    expect((await tick(1000)).triggered).toBe(1);
    expect(cooldowns()).toEqual([{ delivered_at: nowMs + 1000 }]);
    entryPx = '120';
    markPx = undefined;
    expect((await tick(2000)).triggered).toBe(0);
    expect(cooldowns()).toEqual([{ delivered_at: nowMs + 1000 }]);
    markPx = '120';
    expect((await tick(3000)).triggered).toBe(0);
    expect(cooldowns()).toEqual([]);
  });

  it('C-17 counts a malformed successful market response while a healthy lookup delivers', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(40));
    const deviceId = 'fixture_provider_json';
    await registerWorkerFixtureDevice(accessToken, deviceId);
    const rules = [
      {
        id: 'malformed_perps',
        kind: 'perps_price_target',
        category: 'perps',
        network: 'mainnet',
        params: { coin: 'BTC', direction: 'above', targetPrice: '100' },
        updatedAt: nowMs
      },
      {
        id: 'healthy_spot',
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        params: { symbol: 'ETH', direction: 'above', targetPrice: '2000' },
        updatedAt: nowMs
      }
    ];
    expect((await req('PUT', '/v1/rules/sync', { deviceId, rules }, accessToken)).status).toBe(200);
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const host = new URL(String(input)).hostname;
      if (host.endsWith('hyperliquid.xyz')) {
        const response = new Response('{', { status: 200 });
        jest.spyOn(response, 'json').mockRejectedValueOnce(new SyntaxError('Invalid fixture JSON'));
        return response;
      }
      if (host === 'data-api.binance.vision') return Response.json([{ symbol: 'ETHUSDT', lastPrice: '3000' }]);
      throw new Error('Unexpected fixture lookup');
    });
    const info = jest.spyOn(console, 'info').mockImplementation(() => {});
    try {
      await runScheduledWorkerFixture();
      expect(d1.db.prepare('SELECT rule_id FROM inbox_events WHERE profile_id = ?').all(profileId)).toEqual([
        { rule_id: 'healthy_spot' }
      ]);
      expect(info).toHaveBeenCalledWith('alerts-push scheduled evaluation', expect.objectContaining({
        providerFailures: 1,
        budgetDeferrals: 0
      }));
    } finally {
      info.mockRestore();
      fetch.mockRestore();
    }
  });

  it.each([
    { label: 'empty 404', body: '', cleared: false },
    { label: 'generic 404', body: JSON.stringify({ error: { status: 'NOT_FOUND' } }), cleared: false },
    {
      label: 'typed unregistered 404',
      body: JSON.stringify({
        error: {
          status: 'NOT_FOUND',
          details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }]
        }
      }),
      cleared: true
    }
  ])('C-16 handles the FCM token after $label', async ({ body, cleared }) => {
    const { accessToken, profileId } = await loginAs(makeIdentity(41));
    const deviceId = 'fixture_fcm_registration';
    await registerWorkerFixtureDevice(accessToken, deviceId, { platform: 'android', pushToken: VALID_FCM_TOKEN });
    const rule = {
      id: 'fcm_registration_alert',
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      params: { symbol: 'BTC', direction: 'above', targetPrice: '100' },
      updatedAt: nowMs
    };
    expect((await req('PUT', '/v1/rules/sync', { deviceId, rules: [rule] }, accessToken)).status).toBe(200);
    const getToken = () =>
      d1.db.prepare('SELECT push_token, push_token_hash FROM devices WHERE profile_id = ? AND device_id = ?')
        .get(profileId, deviceId);
    const before = getToken();
    expect(before).toMatchObject({ push_token: VALID_FCM_TOKEN, push_token_hash: expect.any(String) });
    const transport = jest.fn(async (url: string, init: RequestInit) =>
      url.includes('oauth2.googleapis.com') ? transports.fcm(url, init) : new Response(body, { status: 404 })
    );

    const evaluation = await evaluateActiveRules(d1, env, { spotPrices: { BTC: { price: 110 } } }, nowMs, {
      ...transports,
      fcm: transport
    });
    expect(transport).toHaveBeenCalledWith(expect.stringContaining('/messages:send'), expect.anything());
    expect(evaluation).toMatchObject({ triggered: 1, deliveryFailures: 1 });
    expect(getToken()).toEqual(cleared ? { push_token: null, push_token_hash: null } : before);
  });

  it.each([
    { scenario: 'healthy', binanceUnavailable: false, krakenStatus: 0, providerFailures: 0 },
    { scenario: 'Binance 500 and Kraken 429', binanceUnavailable: true, krakenStatus: 429, providerFailures: 1 },
    { scenario: 'Kraken 429 alone', binanceUnavailable: false, krakenStatus: 429, providerFailures: 1 },
    { scenario: 'Kraken API rate limit alone', binanceUnavailable: false, krakenStatus: 200, providerFailures: 1 }
  ])('reports scheduled market outcomes for $scenario', async ({ binanceUnavailable, krakenStatus, providerFailures }) => {
    const { accessToken, profileId } = await loginAs(makeIdentity(38));
    const deviceId = 'fixture_f38_device';
    await registerWorkerFixtureDevice(accessToken, deviceId);
    const sync = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId,
        rules: [{
          id: 'f38_spot',
          kind: 'spot_price_target',
          category: 'prices',
          network: 'mainnet',
          params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
          updatedAt: nowMs
        }]
      },
      accessToken
    );
    expect(sync.status).toBe(200);

    const providerError = 'EAPI:Rate limit exceeded';
    const hosts: string[] = [];
    const marketFetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const host = new URL(String(input)).hostname;
      hosts.push(host);
      if (host === 'data-api.binance.vision') {
        if (binanceUnavailable) return new Response('redact-fixture-provider-body', { status: 500 });
        return Response.json(krakenStatus === 0 ? [{ symbol: 'BTCUSDT', lastPrice: '95000' }] : []);
      }
      if (host === 'api.kraken.com') {
        return krakenStatus === 200
          ? Response.json({ error: [providerError] })
          : new Response('redact-fixture-rate-limit-body', { status: krakenStatus });
      }
      throw new Error('Unexpected scheduled provider request');
    });
    const info = jest.spyOn(console, 'info').mockImplementation(() => {});
    try {
      await runScheduledWorkerFixture();
      expect(hosts).toEqual(krakenStatus === 0 ? ['data-api.binance.vision'] : [
        'data-api.binance.vision', 'api.kraken.com'
      ]);
      expect(d1.db.prepare('SELECT status, armed, last_fired_at FROM rules WHERE profile_id = ?').get(profileId))
        .toEqual({ status: 'active', armed: 1, last_fired_at: null });
      expect(d1.db.prepare('SELECT event_id FROM inbox_events WHERE profile_id = ?').all(profileId)).toEqual([]);
      expect(info.mock.calls).toEqual([
        ['alerts-push scheduled evaluation', {
          ruleFailures: 0,
          deliveryFailures: 0,
          quietHoursSuppressed: 0,
          providerFailures,
          budgetDeferrals: 0
        }]
      ]);
    } finally {
      info.mockRestore();
      marketFetch.mockRestore();
    }
  });

  it.each([
    { scenario: 'HTTP 503', status: 503, defers: false, providerFailures: 1 },
    { scenario: 'rejected fetch', status: null, defers: false, providerFailures: 1 },
    { scenario: 'HTTP 500 before a budget deferral', status: 500, defers: true, providerFailures: 1 },
    { scenario: 'unknown asset pair', status: 400, defers: false, providerFailures: 0 }
  ])(
    'R5 worker counts provider failure and deferral independently for $scenario',
    async ({ status, defers, providerFailures }) => {
      const { accessToken, profileId } = await loginAs(makeIdentity(82));
      const deviceId = 'fixture_r5_provider';
      await registerWorkerFixtureDevice(accessToken, deviceId);
      const sync = await req(
        'PUT',
        '/v1/rules/sync',
        {
          deviceId,
          rules: [{
            id: 'r5_provider_rule',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
            updatedAt: nowMs
          }]
        },
        accessToken
      );
      expect(sync.status).toBe(200);
      const cursor = d1.db.prepare("SELECT cursor_rule_id FROM cron_progress WHERE job_name = 'evaluator'");
      if (defers) {
        d1.db
          .prepare("INSERT INTO cron_progress (job_name, cursor_profile_id, cursor_rule_id, updated_at) VALUES ('evaluator', ?, 'r5_before', ?)")
          .run(profileId, nowMs);
      }

      let elapsedMs = 0;
      const wallClock = jest.spyOn(Date, 'now').mockImplementation(() => nowMs + elapsedMs);
      const hosts: string[] = [];
      const provider = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
        const { hostname } = new URL(String(input));
        hosts.push(hostname);
        if (hostname === 'data-api.binance.vision') {
          if (defers) elapsedMs = 26_000;
          if (status === null) throw new Error('Fixture transport rejection');
          return new Response('Fixture provider reply', { status });
        }
        if (hostname === 'api.kraken.com') {
          return Response.json({ error: ['EQuery:Unknown asset pair'] });
        }
        throw new Error('Unexpected scheduled provider request');
      });
      const info = jest.spyOn(console, 'info').mockImplementation(() => {});
      try {
        await runScheduledWorkerFixture();
        expect(hosts).toEqual(
          defers ? ['data-api.binance.vision'] : ['data-api.binance.vision', 'api.kraken.com']
        );
        if (defers) expect(cursor.get()).toEqual({ cursor_rule_id: 'r5_before' });
        expect(d1.db.prepare('SELECT event_id FROM inbox_events WHERE profile_id = ?').all(profileId)).toEqual([]);
        expect(info.mock.calls).toEqual([
          ['alerts-push scheduled evaluation', {
            ruleFailures: 0,
            deliveryFailures: 0,
            quietHoursSuppressed: 0,
            providerFailures,
            budgetDeferrals: defers ? 1 : 0
          }]
        ]);
      } finally {
        info.mockRestore();
        provider.mockRestore();
        wallClock.mockRestore();
      }
    }
  );

  it('emits distinct counts from one real scheduled delivery', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(39));
    const deviceId = 'fixture_f39_429';
    const failingDevices = [
      { device: deviceId, token: VALID_APNS_TOKEN_A, status: 429 },
      { device: 'fixture_f39_500', token: VALID_APNS_TOKEN_B, status: 500 }
    ];
    for (const { device, token } of failingDevices) {
      await registerWorkerFixtureDevice(accessToken, device, { pushToken: token });
    }
    for (const suffix of ['c', 'd', 'e']) {
      await registerWorkerFixtureDevice(accessToken, `fixture_f39_quiet_${suffix}`, {
        pushToken: suffix.repeat(64),
        quietHours: { enabled: true, startMin: 0, endMin: 0, timezone: 'UTC' }
      });
    }
    const common = {
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      params: { symbol: 'BTC', direction: 'above', targetPrice: '90000' },
      updatedAt: nowMs
    };
    const sync = await req(
      'PUT',
      '/v1/rules/sync',
      { deviceId, rules: [{ ...common, id: 'f39_broken_rule' }, { ...common, id: 'f39_triggered_rule' }] },
      accessToken
    );
    expect(sync.status).toBe(200);
    const brokenRule = d1.db.prepare("UPDATE rules SET params_json = ? WHERE profile_id = ? AND rule_id = 'f39_broken_rule'")
      .run('{fixture_private_invalid_json', profileId);
    expect(brokenRule.changes).toBe(1);

    const attemptedStatuses: number[] = [];
    const fetchFixture = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = new URL(String(input));
      if (url.hostname === 'data-api.binance.vision') {
        return Response.json([{ symbol: 'BTCUSDT', lastPrice: '95000' }]);
      }
      const device = failingDevices.find(({ token }) => url.pathname === `/3/device/${token}`);
      if (device && url.hostname === 'api.push.apple.com') {
        attemptedStatuses.push(device.status);
        return new Response('fixture_private_push_error', { status: device.status });
      }
      throw new Error('Unexpected scheduled provider request');
    });
    const info = jest.spyOn(console, 'info').mockImplementation(() => {});
    try {
      await runScheduledWorkerFixture();
      expect(attemptedStatuses.sort()).toEqual([429, 500]);
      expect(d1.db.prepare('SELECT rule_id FROM inbox_events WHERE profile_id = ?').all(profileId)).toEqual([
        { rule_id: 'f39_triggered_rule' }
      ]);
      expect(
        d1.db.prepare(
          'SELECT rule_id, status, armed FROM rules WHERE profile_id = ? ORDER BY rule_id'
        ).all(profileId)
      ).toEqual([
        { rule_id: 'f39_broken_rule', status: 'active', armed: 1 },
        { rule_id: 'f39_triggered_rule', status: 'triggered', armed: 0 }
      ]);
      expect(info.mock.calls).toEqual([
        ['alerts-push scheduled evaluation', {
          ruleFailures: 1,
          deliveryFailures: 2,
          quietHoursSuppressed: 3,
          providerFailures: 0,
          budgetDeferrals: 0
        }]
      ]);
    } finally {
      info.mockRestore();
      fetchFixture.mockRestore();
    }
  });

  it('does not count a Kraken unknown-asset-pair response as a provider failure', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(40));
    const deviceId = 'fixture_f38_business';
    await registerWorkerFixtureDevice(accessToken, deviceId);
    const sync = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId,
        rules: [
          {
            id: 'f38_unknown_btc',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
            updatedAt: nowMs
          },
          {
            id: 'f38_unknown_eth',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            params: { symbol: 'ETH', direction: 'above', targetPrice: '100000' },
            updatedAt: nowMs
          }
        ]
      },
      accessToken
    );
    expect(sync.status).toBe(200);

    const hosts: string[] = [];
    const marketFetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = new URL(String(input));
      hosts.push(url.hostname);
      if (url.hostname === 'data-api.binance.vision') {
        return Response.json({ code: -1121, msg: 'Invalid symbol.' }, { status: 400 });
      }
      if (url.hostname === 'api.kraken.com') {
        return Response.json({ error: ['EQuery:Unknown asset pair'] });
      }
      throw new Error('Unexpected scheduled provider request');
    });
    const info = jest.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const cursorBefore = d1.db.prepare("SELECT * FROM cron_progress WHERE job_name = 'evaluator'").get();
      await runScheduledWorkerFixture();
      expect(hosts.filter(host => host === 'data-api.binance.vision').length).toBeGreaterThan(0);
      expect(hosts.filter(host => host === 'api.kraken.com').length).toBeGreaterThan(0);
      expect(d1.db.prepare("SELECT * FROM cron_progress WHERE job_name = 'evaluator'").get()).toEqual(cursorBefore);
      expect(d1.db.prepare('SELECT status, armed FROM rules WHERE profile_id = ? ORDER BY rule_id').all(profileId))
        .toEqual([
          { status: 'active', armed: 1 },
          { status: 'active', armed: 1 }
        ]);
      expect(info.mock.calls).toEqual([
        ['alerts-push scheduled evaluation', {
          ruleFailures: 0,
          deliveryFailures: 0,
          quietHoursSuppressed: 0,
          providerFailures: 0,
          budgetDeferrals: 0
        }]
      ]);
    } finally {
      info.mockRestore();
      marketFetch.mockRestore();
    }
  });

  it('counts a market budget deferral without moving the cron cursor', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(41));
    const deviceId = 'fixture_f38_budget';
    await registerWorkerFixtureDevice(accessToken, deviceId);
    const sync = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId,
        rules: [{
          id: 'f38_budget_btc',
          kind: 'spot_price_target',
          category: 'prices',
          network: 'mainnet',
          params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
          updatedAt: nowMs
        }]
      },
      accessToken
    );
    expect(sync.status).toBe(200);
    d1.db
      .prepare("INSERT INTO cron_progress (job_name, cursor_profile_id, cursor_rule_id, updated_at) VALUES ('evaluator', ?, 'f38_budget_before', ?)")
      .run(profileId, nowMs);

    const startedAt = Date.now();
    let clockCalls = 0;
    const wallClock = jest.spyOn(Date, 'now').mockImplementation(() => {
      clockCalls += 1;
      return clockCalls < 5 ? startedAt : startedAt + 60_000;
    });
    const marketFetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('budget deferral must not call a provider');
    });
    const info = jest.spyOn(console, 'info').mockImplementation(() => {});
    try {
      await runScheduledWorkerFixture();
      expect(marketFetch).not.toHaveBeenCalled();
      expect(d1.db.prepare("SELECT cursor_rule_id FROM cron_progress WHERE job_name = 'evaluator'").get()).toEqual({
        cursor_rule_id: 'f38_budget_before'
      });
      expect(d1.db.prepare('SELECT status, armed, last_fired_at FROM rules WHERE profile_id = ?').get(profileId))
        .toEqual({ status: 'active', armed: 1, last_fired_at: null });
      expect(info.mock.calls).toEqual([
        ['alerts-push scheduled evaluation', {
          ruleFailures: 0,
          deliveryFailures: 0,
          quietHoursSuppressed: 0,
          providerFailures: 0,
          budgetDeferrals: 1
        }]
      ]);
    } finally {
      info.mockRestore();
      marketFetch.mockRestore();
      wallClock.mockRestore();
    }
  });

  it.each([false, true])(
    'honors a category revocation immediately before committing a one-shot (other device eligible: %s)',
    async otherEligible => {
      const { accessToken, profileId } = await loginAs(makeIdentity(52));
      const deviceId = 'fixture_f51_race_ios';
      const categories = { prices: true, perps: true, predictions: true, wallet: true };
      const key = makeDeviceE2eeKeyPair().publicKeyB64Url;
      const updateIos = (prices: boolean) =>
        registerWorkerFixtureDevice(accessToken, deviceId, {
          pushToken: VALID_APNS_TOKEN_A,
          e2eePublicKey: key,
          categories: { ...categories, prices }
        });
      await updateIos(true);
      await registerWorkerFixtureDevice(accessToken, 'fixture_f51_race_android', {
        platform: 'android',
        pushToken: VALID_FCM_TOKEN,
        categories: { ...categories, prices: otherEligible }
      });

      const ruleId = 'f51_category_race';
      const synced = await req('PUT', '/v1/rules/sync', {
        deviceId,
        rules: [{
          id: ruleId,
          kind: 'spot_price_target',
          category: 'prices',
          network: 'mainnet',
          params: { symbol: 'BTC', direction: 'above', targetPrice: '90000' },
          updatedAt: nowMs,
          clientRevision: 23,
          armRevision: 17
        }]
      }, accessToken);
      expect(synced.status).toBe(200);

      const batch = d1.batch.bind(d1);
      let revokedInsideFence = false;
      const race = jest.spyOn(d1, 'batch').mockImplementation(async statements => {
        if (!revokedInsideFence) {
          revokedInsideFence = true;
          await updateIos(false);
        }
        return batch(statements);
      });
      try {
        const result = await evaluateActiveRules(
          d1, env, { spotPrices: { BTC: { price: 95_000 } } }, nowMs, transports
        );
        expect({
          revokedInsideFence,
          triggered: result.triggered,
          apns: apnsCalls.map(call => call.body.ruleId),
          fcm: fcmCalls.filter(call => call.url.includes('messages:send')).length,
          rule: d1.db.prepare(
            'SELECT status, armed, last_fired_at, client_rev, arm_rev FROM rules WHERE profile_id = ? AND rule_id = ?'
          ).get(profileId, ruleId),
          inbox: d1.db.prepare('SELECT rule_id FROM inbox_events WHERE profile_id = ?').all(profileId)
        }).toEqual({
          revokedInsideFence: true,
          triggered: Number(otherEligible),
          apns: [],
          fcm: Number(otherEligible),
          rule: {
            status: otherEligible ? 'triggered' : 'active',
            armed: otherEligible ? 0 : 1,
            last_fired_at: otherEligible ? nowMs : null,
            client_rev: 23,
            arm_rev: 17
          },
          inbox: otherEligible ? [{ rule_id: ruleId }] : []
        });
      } finally {
        race.mockRestore();
      }
    }
  );
  it.each([
    { scenario: 'a new legacy device', explicitlyDisabled: false, expectedEvents: 1 },
    { scenario: 'renewing a device with prices disabled', explicitlyDisabled: true, expectedEvents: 0 }
  ])('supports category omission when $scenario registers', async ({ explicitlyDisabled, expectedEvents }) => {
    const { accessToken, profileId } = await loginAs(makeIdentity(51));
    const deviceId = 'fixture_f51_legacy_renewal';
    const e2eePublicKey = makeDeviceE2eeKeyPair().publicKeyB64Url;
    const device = { pushToken: VALID_APNS_TOKEN_A, e2eePublicKey };
    if (explicitlyDisabled) {
      await registerWorkerFixtureDevice(accessToken, deviceId, {
        ...device,
        categories: { prices: false, perps: true, predictions: true, wallet: true }
      });
    }
    await registerWorkerFixtureDevice(accessToken, deviceId, device);

    const ruleId = 'fixture_f51_renewal_price';
    const synced = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId,
        rules: [{
          id: ruleId,
          kind: 'spot_price_target',
          category: 'prices',
          network: 'mainnet',
          params: { symbol: 'BTC', direction: 'above', targetPrice: '90000' },
          updatedAt: nowMs
        }]
      },
      accessToken
    );
    expect(synced.status).toBe(200);
    const result = await evaluateActiveRules(
      d1, env, { spotPrices: { BTC: { price: 95_000 } } }, nowMs + 1_000, transports
    );
    expect(result.triggered).toBe(expectedEvents);
    expect(apnsCalls).toHaveLength(expectedEvents);
    expect(d1.db.prepare('SELECT rule_id FROM inbox_events WHERE profile_id = ?').all(profileId)).toEqual(
      explicitlyDisabled ? [] : [{ rule_id: ruleId }]
    );
    expect(d1.db.prepare('SELECT status, armed FROM rules WHERE profile_id = ? AND rule_id = ?').get(profileId, ruleId))
      .toEqual(explicitlyDisabled ? { status: 'active', armed: 1 } : { status: 'triggered', armed: 0 });
  });

  it('refuses login when the profile upsert returns no row', async () => {
    const existingIdentity = makeIdentity(4);
    const inserted = await loginAs(existingIdentity);
    nowMs += 1000;
    const updated = await loginAs(existingIdentity);
    expect(updated.profileId).toBe(inserted.profileId);
    expect(updated.accessToken).toEqual(expect.any(String));

    const identity = makeIdentity(3);
    const nonce = await req('POST', '/v1/auth/nonce', { publicKey: identity.pub });
    expect(nonce.status).toBe(200);
    const message = `miden-alerts:login:${nonce.json.nonce}:${identity.pub}`;
    d1.db.exec('CREATE TRIGGER ignore_profile_insert BEFORE INSERT ON profiles BEGIN SELECT RAISE(IGNORE); END');

    const login = await req('POST', '/v1/auth/login', {
      publicKey: identity.pub,
      message,
      signature: identity.sign(message)
    });

    expect(login.status).toBe(500);
    expect(login.json).not.toHaveProperty('accessToken');
  });

  it('emits one aggregate diagnostic for a scheduled evaluation', async () => {
    const info = jest.spyOn(console, 'info').mockImplementation(() => {});
    const waitUntil = jest.fn<ExecutionContext['waitUntil']>();
    try {
      await worker.scheduled({} as ScheduledController, env, { waitUntil } as unknown as ExecutionContext);
      expect(waitUntil).toHaveBeenCalledTimes(1);
      await waitUntil.mock.calls[0]![0];
      expect(info.mock.calls).toEqual([
        ['alerts-push scheduled evaluation', {
          ruleFailures: 0,
          deliveryFailures: 0,
          quietHoursSuppressed: 0,
          providerFailures: 0,
          budgetDeferrals: 0
        }]
      ]);
    } finally {
      info.mockRestore();
    }
  });

  it('enforces generation-gated profile deletes, CORS on all mutations, body caps, small-order X25519 rejection, and IP rate limits', async () => {
    const health = await req('GET', '/healthz');
    expect(health.status).toBe(200);

    const idA = makeIdentity(3);
    const login1 = await loginAs(idA);
    const devA = makeDeviceE2eeKeyPair();

    // Small-order Curve25519 key (0x01, 0, ...) must be rejected at registration
    const lowOrderKey = Buffer.from([1, ...new Array(31).fill(0)])
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    expect(
      (
        await req(
          'PUT',
          '/v1/devices',
          {
            deviceId: 'dev_bad_key_1',
            platform: 'ios',
            privacyMode: 'private',
            e2eePublicKey: lowOrderKey,
            pushToken: VALID_APNS_TOKEN_A
          },
          login1.accessToken
        )
      ).status
    ).toBe(400);

    // CORS headers present on every authenticated mutation route when Origin matches
    const originHeader = { origin: 'https://wallet.bread.example' };
    const putDev = await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_cors_1',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: devA.publicKeyB64Url,
        pushToken: VALID_APNS_TOKEN_A
      },
      login1.accessToken,
      originHeader
    );
    expect(putDev.status).toBe(200);
    expect(putDev.headers.get('access-control-allow-origin')).toBe('https://wallet.bread.example');

    const syncRules = await req(
      'PUT',
      '/v1/rules/sync',
      {
        rules: [
          {
            id: 'r_cors_1',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
            updatedAt: nowMs
          }
        ]
      },
      login1.accessToken,
      originHeader
    );
    expect(syncRules.status).toBe(200);
    expect(syncRules.headers.get('access-control-allow-origin')).toBe('https://wallet.bread.example');

    const snooze = await req(
      'POST',
      '/v1/rules/r_cors_1/snooze',
      { durationMs: 600_000 },
      login1.accessToken,
      originHeader
    );
    expect(snooze.status).toBe(200);
    expect(snooze.headers.get('access-control-allow-origin')).toBe('https://wallet.bread.example');

    const delRule = await req('DELETE', '/v1/rules/r_cors_1', undefined, login1.accessToken, originHeader);
    expect(delRule.status).toBe(200);
    expect(delRule.headers.get('access-control-allow-origin')).toBe('https://wallet.bread.example');

    const delDev = await req('DELETE', '/v1/devices/dev_cors_1', undefined, login1.accessToken, originHeader);
    expect(delDev.status).toBe(200);
    expect(delDev.headers.get('access-control-allow-origin')).toBe('https://wallet.bread.example');

    // Oversized body > 64 KiB rejected with 413
    const hugeBody = JSON.stringify({ junk: 'x'.repeat(70 * 1024) });
    const hugeRes = await routeRequest(
      new Request('https://alerts.test/v1/rules/sync', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(hugeBody)),
          authorization: `Bearer ${login1.accessToken}`
        },
        body: hugeBody
      }),
      env,
      { nowMs: () => nowMs }
    );
    expect(hugeRes.status).toBe(413);

    // DELETE /v1/profile -> re-login -> stale token CANNOT delete newly created profile!
    const delProf = await req('DELETE', '/v1/profile', undefined, login1.accessToken, originHeader);
    expect(delProf.status).toBe(200);
    expect(delProf.headers.get('access-control-allow-origin')).toBe('https://wallet.bread.example');

    const login2 = await loginAs(idA);
    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_new_gen',
        platform: 'desktop',
        privacyMode: 'private',
        e2eePublicKey: devA.publicKeyB64Url
      },
      login2.accessToken
    );

    const staleDeleteAttempt = await req('DELETE', '/v1/profile', undefined, login1.accessToken);
    expect(staleDeleteAttempt.status).toBe(401);
    expect(staleDeleteAttempt.json.error).toBe('stale_generation');
    const tamperedSigToken = `${login2.accessToken.slice(0, -4)}AAAA`;
    expect((await req('GET', '/v1/inbox?deviceId=dev_new_gen', undefined, tamperedSigToken)).status).toBe(401);
    const shortSigToken = `${login2.accessToken.split('.').slice(0, 2).join('.')}.abcd`;
    expect((await req('GET', '/v1/inbox?deviceId=dev_new_gen', undefined, shortSigToken)).status).toBe(401);
    expect((await req('GET', '/v1/inbox?deviceId=dev_new_gen', undefined, 'not-a-jwt')).status).toBe(401);
    const survivingDevices = d1.db
      .prepare('SELECT COUNT(*) AS cnt FROM devices WHERE profile_id = ?')
      .get(login2.profileId) as { cnt: number };
    expect(survivingDevices.cnt).toBe(1);
    expect(fromBase64Url(devA.publicKeyB64Url)).toHaveLength(32);

    // IP rate limit enforcement on /v1/auth/nonce (threshold = 60/min per IP, below per-pubkey 30/min cap)
    const rateLimitIp = { 'cf-connecting-ip': '203.0.113.77' };
    const limitIdentities = [201, 202, 203].map(s => makeIdentity(s));
    for (let i = 0; i < 60; i++) {
      const res = await req(
        'POST',
        '/v1/auth/nonce',
        { publicKey: limitIdentities[i % limitIdentities.length]!.pub },
        undefined,
        rateLimitIp
      );
      expect(res.status).toBe(200);
    }
    const blockedIp = await req(
      'POST',
      '/v1/auth/nonce',
      { publicKey: makeIdentity(204).pub },
      undefined,
      rateLimitIp
    );
    expect(blockedIp.status).toBe(429);
    expect(blockedIp.json.error).toBe('rate_limited');
  });

  it('enforces platform-salted push token scrubbing, server params validation, quiet hours, dead-token pruning, silent NoteTag wakeup, and E2EE round-trip', async () => {
    const idA = makeIdentity(11);
    const idB = makeIdentity(22);
    const authA = await loginAs(idA);
    const authB = await loginAs(idB);

    const devA = makeDeviceE2eeKeyPair();
    const devB = makeDeviceE2eeKeyPair();

    // Register shared FCM token on Profile A, then switch to Profile B -> scrubbed from Profile A
    expect(
      (
        await req(
          'PUT',
          '/v1/devices',
          {
            deviceId: 'device_a_1',
            platform: 'android',
            privacyMode: 'private',
            e2eePublicKey: devA.publicKeyB64Url,
            pushToken: VALID_FCM_TOKEN
          },
          authA.accessToken
        )
      ).status
    ).toBe(200);

    expect(
      (
        await req(
          'PUT',
          '/v1/devices',
          {
            deviceId: 'device_b_android',
            platform: 'android',
            privacyMode: 'private',
            e2eePublicKey: devB.publicKeyB64Url,
            pushToken: VALID_FCM_TOKEN
          },
          authB.accessToken
        )
      ).status
    ).toBe(200);
    expect((d1.db.prepare('SELECT COUNT(*) AS cnt FROM devices WHERE profile_id = ?').get(authA.profileId) as any).cnt).toBe(
      0
    );

    // Reject path traversal inside rule tokenId / excessive burner addresses
    expect(
      (
        await req(
          'PUT',
          '/v1/rules/sync',
          {
            rules: [
              {
                id: 'bad_spot',
                kind: 'spot_price_target',
                category: 'prices',
                network: 'mainnet',
                status: 'active',
                params: { symbol: 'BTC', tokenId: '../../browser?x=1', direction: 'above', targetPrice: '100' },
                updatedAt: nowMs
              }
            ]
          },
          authB.accessToken
        )
      ).status
    ).toBe(400);

    // Sync valid margin health + 1Click + silent NoteTag + repeating perp target
    expect(
      (
        await req(
          'PUT',
          '/v1/rules/sync',
          {
            rules: [
              {
                id: 'r_margin',
                kind: 'perps_margin_health',
                category: 'perps',
                network: 'mainnet',
                status: 'active',
                params: { burnerAddress: '0x1111111111111111111111111111111111111111' },
                cooldownSec: 900,
                updatedAt: nowMs
              },
              {
                id: 'r_oc_1',
                kind: 'one_click_settlement',
                category: 'wallet',
                network: 'mainnet',
                status: 'active',
                params: { depositAddress: 'dep_ok_123456', rowId: 'row_9' },
                expiresAt: nowMs + 3_600_000,
                updatedAt: nowMs
              },
              {
                id: 'r_tag_1',
                kind: 'miden_notetag_wakeup',
                category: 'wallet',
                network: 'mainnet',
                status: 'active',
                params: { prefix: 42, bitLength: 12 },
                cooldownSec: 60,
                updatedAt: nowMs
              },
              {
                id: 'r_perp_repeat',
                kind: 'perps_price_target',
                category: 'perps',
                network: 'mainnet',
                status: 'active',
                params: { coin: 'BTC', direction: 'above', targetPrice: '100000', repeat: true },
                cooldownSec: 60,
                updatedAt: nowMs
              }
            ]
          },
          authB.accessToken
        )
      ).status
    ).toBe(200);

    // Also add healthy + dead APNs devices on Profile B to verify 400 BadDeviceToken nulls push_token
    expect(
      (
        await req(
          'PUT',
          '/v1/devices',
          {
            deviceId: 'device_b_ios_ok',
            platform: 'ios',
            privacyMode: 'private',
            e2eePublicKey: devB.publicKeyB64Url,
            pushToken: VALID_APNS_TOKEN_B
          },
          authB.accessToken
        )
      ).status
    ).toBe(200);
    expect(
      (
        await req(
          'PUT',
          '/v1/devices',
          {
            deviceId: 'device_b_ios_dead',
            platform: 'ios',
            privacyMode: 'private',
            e2eePublicKey: devB.publicKeyB64Url,
            pushToken: VALID_APNS_TOKEN_DEAD
          },
          authB.accessToken
        )
      ).status
    ).toBe(200);

    const evalRes = await req(
      'POST',
      '/_internal/evaluate',
      {
        perpsPositions: { '0x1111111111111111111111111111111111111111': [{ coin: 'BTC', distancePct: 5.5 }] },
        perpsMids: { BTC: 100500 },
        oneClickStatuses: { dep_ok_123456: 'SUCCESS' },
        matchedNoteTagPrefixes: [42]
      },
      undefined,
      { 'x-internal-eval-token': 'eval_secret_123' }
    );
    expect(evalRes.status).toBe(200);
    expect(evalRes.json.triggered).toBe(4);
    expect(evalRes.json.hardDeleted).toBe(1);

    // Dead APNs token nulled cleanly
    const deadDev = d1.db
      .prepare('SELECT push_token FROM devices WHERE device_id = ?')
      .get('device_b_ios_dead') as { push_token: string | null };
    expect(deadDev.push_token).toBeNull();

    // Silent AND non-silent FCM pushes MUST be data-only (no android.notification) so onMessageReceived owns rendering
    const silentApnsCall = apnsCalls.find(c => c.body.aps?.['content-available'] === 1);
    expect(silentApnsCall).toBeDefined();
    expect(silentApnsCall!.headers['apns-priority']).toBe('5');
    expect(silentApnsCall!.body.alertId).toBe(silentApnsCall!.body.eventId);

    const fcmMessages = fcmCalls.filter(c => c.url.includes('messages:send')).map(c => JSON.parse(c.body!));
    const silentMsg = fcmMessages.find(m => m.message.data.severity === 'silent');
    expect(silentMsg.message.android.notification).toBeUndefined();
    const visibleFcmMsgs = fcmMessages.filter(m => m.message.data.severity !== 'silent');
    expect(visibleFcmMsgs.length).toBeGreaterThan(0);
    for (const msg of visibleFcmMsgs) {
      expect(msg.message.android.notification).toBeUndefined();
    }

    // Repeating perps target re-arms on 0.5% pullback (99,400)
    await evaluateActiveRules(d1, env, { perpsMids: { BTC: 99_400 } }, nowMs + 120_000, transports);
    const rearmedRow = d1.db.prepare('SELECT armed FROM rules WHERE rule_id = ?').get('r_perp_repeat') as {
      armed: number;
    };
    expect(rearmedRow.armed).toBe(1);

    // Re-syncing unchanged rule params must preserve armed=0/last_fired_at; changing target resets armed=1!
    await evaluateActiveRules(d1, env, { perpsMids: { BTC: 100_800 } }, nowMs + 200_000, transports);
    const disarmedAfterFire = d1.db
      .prepare('SELECT armed, last_fired_at FROM rules WHERE rule_id = ?')
      .get('r_perp_repeat') as { armed: number; last_fired_at: number | null };
    expect(disarmedAfterFire.armed).toBe(0);
    expect(disarmedAfterFire.last_fired_at).toBe(nowMs + 200_000);

    await req(
      'PUT',
      '/v1/rules/sync',
      {
        rules: [
          {
            id: 'r_perp_repeat',
            kind: 'perps_price_target',
            category: 'perps',
            network: 'mainnet',
            status: 'active',
            params: { coin: 'BTC', direction: 'above', targetPrice: '100000', repeat: true },
            cooldownSec: 60,
            updatedAt: nowMs + 205_000
          }
        ]
      },
      authB.accessToken
    );
    const preserved = d1.db
      .prepare('SELECT armed, last_fired_at FROM rules WHERE rule_id = ?')
      .get('r_perp_repeat') as { armed: number; last_fired_at: number | null };
    expect(preserved.armed).toBe(0);
    expect(preserved.last_fired_at).toBe(nowMs + 200_000);

    await req(
      'PUT',
      '/v1/rules/sync',
      {
        rules: [
          {
            id: 'r_perp_repeat',
            kind: 'perps_price_target',
            category: 'perps',
            network: 'mainnet',
            status: 'active',
            params: { coin: 'BTC', direction: 'above', targetPrice: '105000', repeat: true },
            cooldownSec: 60,
            updatedAt: nowMs + 210_000
          }
        ]
      },
      authB.accessToken
    );
    const resetOnChange = d1.db
      .prepare('SELECT armed, last_fired_at FROM rules WHERE rule_id = ?')
      .get('r_perp_repeat') as { armed: number; last_fired_at: number | null };
    expect(resetOnChange.armed).toBe(1);
    expect(resetOnChange.last_fired_at).toBeNull();

    // Decrypt 1Click settlement inbox item -> route MUST be /receive/near-intents/row_9
    const inboxRes = await req('GET', `/v1/inbox?deviceId=device_b_android`, undefined, authB.accessToken);
    const ocItem = inboxRes.json.items.find((i: any) => i.kind === 'bridge_status');
    const dec = decryptAlertPayloadEnvelope(ocItem.e2eeEnvelope, devB.privateKeyBytes, {
      profileId: authB.profileId,
      deviceId: 'device_b_android',
      eventId: ocItem.id
    });
    expect(dec.route).toBe('/receive/near-intents/row_9');
  });

  it('counts one durable rule failure and still triggers its sibling', async () => {
    const auth = await loginAs(makeIdentity(76));
    const dev = makeDeviceE2eeKeyPair();
    const deviceId = 'rule_failure_device';
    expect(
      (
        await req(
          'PUT',
          '/v1/devices',
          { deviceId, platform: 'ios', privacyMode: 'private', e2eePublicKey: dev.publicKeyB64Url },
          auth.accessToken
        )
      ).status
    ).toBe(200);
    expect(
      (
        await req(
          'PUT',
          '/v1/rules/sync',
          {
            deviceId,
            rules: ['rule_failing', 'rule_healthy'].map(id => ({
              id,
              kind: 'spot_price_target',
              category: 'prices',
              network: 'mainnet',
              status: 'active',
              params: { symbol: 'BTC', direction: 'above', targetPrice: '90000' },
              updatedAt: nowMs
            }))
          },
          auth.accessToken
        )
      ).status
    ).toBe(200);
    d1.db.exec(
      "CREATE TRIGGER reject_one_inbox_event BEFORE INSERT ON inbox_events WHEN NEW.rule_id = 'rule_failing' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END"
    );

    const result = await evaluateActiveRules(d1, env, { spotPrices: { BTC: { price: 95_000 } } }, nowMs, transports);

    expect(result).toMatchObject({ evaluated: 2, triggered: 1, failed: 1 });
    expect(d1.db.prepare('SELECT rule_id FROM inbox_events').all()).toEqual([{ rule_id: 'rule_healthy' }]);
  });

  it('counts provider rejection and a transport exception as committed triggers', async () => {
    const auth = await loginAs(makeIdentity(78));
    const dev = makeDeviceE2eeKeyPair();
    const deviceId = 'failed_push_device';
    const throwingDeviceId = 'throwing_push_device';
    for (const { id, pushToken } of [
      { id: deviceId, pushToken: VALID_APNS_TOKEN_DEAD },
      { id: throwingDeviceId, pushToken: VALID_APNS_TOKEN_A }
    ]) {
      expect(
        (
          await req(
            'PUT',
            '/v1/devices',
            { deviceId: id, platform: 'ios', privacyMode: 'private', e2eePublicKey: dev.publicKeyB64Url, pushToken },
            auth.accessToken
          )
        ).status
      ).toBe(200);
    }
    expect(
      (
        await req(
          'PUT',
          '/v1/rules/sync',
          {
            deviceId,
            rules: [
              {
                id: 'rule_failed_push',
                kind: 'spot_price_target',
                category: 'prices',
                network: 'mainnet',
                status: 'active',
                params: { symbol: 'BTC', direction: 'above', targetPrice: '90000' },
                updatedAt: nowMs
              }
            ]
          },
          auth.accessToken
        )
      ).status
    ).toBe(200);

    const rejectingTransports = {
      apns: (url: string, init: RequestInit) => {
        if (url.includes(VALID_APNS_TOKEN_A)) throw new Error('fixture transport failure');
        return transports.apns(url, init);
      }
    };
    const result = await evaluateActiveRules(
      d1,
      env,
      { spotPrices: { BTC: { price: 95_000 } } },
      nowMs,
      rejectingTransports
    );

    expect(result).toMatchObject({
      evaluated: 1,
      triggered: 1,
      failed: 0,
      deliveryFailures: 2,
      quietHoursSuppressed: 0
    });

    const testPush = await req('POST', '/v1/profile/test-push', { deviceId: throwingDeviceId }, auth.accessToken);
    expect(testPush.status).toBe(200);
    expect(testPush.json).toEqual({ sent: true, eventId: expect.any(String), delivered: 1 });
  });

  it('C-19 keeps a scoped test push available only for its exact registered Inbox', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(81));
    const owner = makeDeviceE2eeKeyPair();
    const accountRef = 'a'.repeat(64);
    const network = 'testnet';
    const ownerId = 'fixture_scoped_test';
    const siblingId = 'fixture_scoped_sibling';
    const register = async (deviceId: string, e2eePublicKey: string) => {
      const result = await req(
        'PUT', '/v1/devices', { deviceId, platform: 'desktop', e2eePublicKey, accountRef, network }, accessToken
      );
      expect(result.status).toBe(200);
      expect(result.json).toEqual({ ok: true, deviceId, registrationId: expect.any(String), accountRef, network });
      return String(result.json.registrationId);
    };
    const registrationId = await register(ownerId, owner.publicKeyB64Url);
    const siblingRegistrationId = await register(siblingId, makeDeviceE2eeKeyPair().publicKeyB64Url);
    const scoped = { deviceId: ownerId, registrationId, accountRef, network };
    const push = (scope: typeof scoped) => req('POST', '/v1/profile/test-push', scope, accessToken);
    const inbox = (deviceId: string, registrationId?: string, before = false) => {
      const params = new URLSearchParams({ deviceId });
      if (registrationId) params.set('registrationId', registrationId);
      if (before) {
        params.set('beforeCreatedAt', String(nowMs + 1));
        params.set('beforeEventId', 'fixture_scoped_cursor');
      }
      return req('GET', `/v1/inbox?${params}`, undefined, accessToken);
    };

    const sent = await push(scoped);
    expect(sent.status).toBe(200);
    expect(sent.json).toMatchObject({ sent: true, delivered: 0, eventId: expect.any(String) });
    const eventId = sent.json.eventId;
    const ownerPage = await inbox(ownerId, registrationId);
    expect(ownerPage.status).toBe(200);
    expect(ownerPage.json.items).toEqual([
      expect.objectContaining({ id: eventId, kind: 'test_push', accountRef, originNetwork: network, e2eeEnvelope: expect.any(String) })
    ]);
    expect(decryptAlertPayloadEnvelope(ownerPage.json.items[0].e2eeEnvelope, owner.privateKeyBytes, {
      profileId, deviceId: ownerId, eventId
    })).toMatchObject({ detailedTitle: 'Test alert', accountRef, originNetwork: network });
    expect((await inbox(ownerId, registrationId, true)).json.items).toEqual(ownerPage.json.items);
    expect((await inbox(ownerId)).json.items).toEqual([]);
    expect((await inbox(siblingId, siblingRegistrationId)).json.items).toEqual([]);
    expect((await inbox(siblingId, siblingRegistrationId, true)).json.items).toEqual([]);

    expect((await req('POST', '/v1/inbox/ack', { deviceId: ownerId, ids: [eventId] }, accessToken)).status).toBe(200);
    expect((await inbox(ownerId, registrationId)).json.items).toEqual(ownerPage.json.items);
    for (let retry = 0; retry < 2; retry += 1) {
      const ack = await req('POST', '/v1/inbox/ack', { deviceId: ownerId, registrationId, ids: [eventId] }, accessToken);
      expect(ack.json).toEqual({ ok: true });
    }
    expect((await inbox(ownerId, registrationId)).json.items).toEqual([]);
    expect(d1.db.prepare('SELECT event_id, device_id FROM inbox_event_acks').all()).toEqual([
      { event_id: eventId, device_id: ownerId }
    ]);

    expect((await push({ ...scoped, accountRef: 'b'.repeat(64) })).status).toBe(409);
    expect((await push({ ...scoped, network: 'mainnet' })).status).toBe(409);
    expect((await push({ ...scoped, registrationId: siblingRegistrationId })).status).toBe(409);
    const next = await push(scoped);
    expect(next.status).toBe(200);
    expect((await inbox(ownerId, registrationId)).json.items).toEqual([expect.objectContaining({ id: next.json.eventId })]);
    const legacyRefresh = await req(
      'PUT', '/v1/devices', { deviceId: ownerId, platform: 'desktop', e2eePublicKey: owner.publicKeyB64Url }, accessToken
    );
    expect(legacyRefresh.json).toEqual({ ok: true, deviceId: ownerId, registrationId });
    expect((await inbox(ownerId, registrationId)).json.items).toEqual([]);
    expect(await register(ownerId, owner.publicKeyB64Url)).toBe(registrationId);
    expect((await inbox(ownerId, registrationId)).json.items).toEqual([expect.objectContaining({ id: next.json.eventId })]);
    expect((await req('DELETE', `/v1/devices/${ownerId}`, undefined, accessToken)).status).toBe(200);
    const replacement = await register(ownerId, makeDeviceE2eeKeyPair().publicKeyB64Url);
    expect(replacement).not.toBe(registrationId);
    expect((await inbox(ownerId, replacement)).json.items).toEqual([]);

    d1.db.prepare(
      `INSERT INTO inbox_events (event_id, profile_id, kind, category, severity, redacted_title, redacted_body, route, created_at)
       VALUES ('fixture_unscoped_alert', ?, 'price_target', 'prices', 'normal', 'Price alert', 'Open Wallet', '/alerts', ?)`
    ).run(profileId, nowMs);
    for (const [device, registration] of [[ownerId, replacement], [siblingId, siblingRegistrationId]] as const) {
      const { json } = await inbox(device, registration);
      expect(json.items).toEqual([expect.objectContaining({ id: 'fixture_unscoped_alert' })]);
      expect(json.items[0]).not.toHaveProperty('accountRef');
      expect(json.items[0]).not.toHaveProperty('originNetwork');
    }
  });

  it('keeps test push inbox copy neutral when no provider accepts the alert', async () => {
    const auth = await loginAs(makeIdentity(79));
    const dev = makeDeviceE2eeKeyPair();
    const deviceId = 'test_push_desktop';
    const registration = await req(
      'PUT',
      '/v1/devices',
      { deviceId, platform: 'desktop', privacyMode: 'private', e2eePublicKey: dev.publicKeyB64Url },
      auth.accessToken
    );
    expect(registration.status).toBe(200);

    const push = await req('POST', '/v1/profile/test-push', { deviceId }, auth.accessToken);
    expect(push.status).toBe(200);
    expect(push.json).toEqual({ sent: true, eventId: expect.any(String), delivered: 0 });
    const inbox = await req('GET', '/v1/inbox?deviceId=' + deviceId, undefined, auth.accessToken);
    expect(inbox.status).toBe(200);
    expect(inbox.json.items).toHaveLength(1);
    const [item] = inbox.json.items;
    expect(item).toMatchObject({
      id: push.json.eventId,
      kind: 'test_push',
      redactedTitle: 'Bread',
      redactedBody: 'Open Bread to view your test alert.'
    });
    expect(item).not.toHaveProperty('accountRef');
    expect(item).not.toHaveProperty('originNetwork');
    expect(
      decryptAlertPayloadEnvelope(item.e2eeEnvelope, dev.privateKeyBytes, {
        profileId: auth.profileId,
        deviceId,
        eventId: item.id
      })
    ).toMatchObject({ detailedTitle: 'Test alert', detailedBody: 'This is a test alert.' });
  });

  it('honors server quiet hours (normal suppressed, urgent allowed), cron overlap lease, and Kraken Spot fallback', async () => {
    const id = makeIdentity(77);
    const auth = await loginAs(id);
    const dev = makeDeviceE2eeKeyPair();

    // Enable quiet hours covering current hour (12:00 UTC inside 11:00..13:00 UTC)
    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'qh_ios_dev_1',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: dev.publicKeyB64Url,
        pushToken: VALID_APNS_TOKEN_B,
        quietHours: { enabled: true, startMin: 11 * 60, endMin: 13 * 60, allowUrgent: true, timezone: 'UTC' }
      },
      auth.accessToken
    );

    await req(
      'PUT',
      '/v1/rules/sync',
      {
        rules: [
          {
            id: 'r_spot_qh',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '90000', repeat: true },
            updatedAt: nowMs
          },
          {
            id: 'r_margin_qh',
            kind: 'perps_margin_health',
            category: 'perps',
            network: 'mainnet',
            status: 'active',
            params: { burnerAddress: '0x2222222222222222222222222222222222222222' },
            updatedAt: nowMs
          }
        ]
      },
      auth.accessToken
    );

    const quietEval = await evaluateActiveRules(
      d1,
      env,
      {
        spotPrices: { BTC: { price: 95_000 } },
        perpsPositions: { '0x2222222222222222222222222222222222222222': [{ coin: 'ETH', distancePct: 4.1 }] }
      },
      nowMs,
      transports
    );

    // Normal spot alert suppressed by quiet hours, Urgent liquidation STILL pushes!
    expect(apnsCalls).toHaveLength(1);
    expect(apnsCalls[0]!.body.aps.alert.title).toBe('Urgent position alert');
    expect(apnsCalls[0]!.headers['apns-topic']).toBe('com.miden.bread');

    // Inbox STILL recorded BOTH!
    const inbox = await req('GET', '/v1/inbox?deviceId=qh_ios_dev_1', undefined, auth.accessToken);
    expect(inbox.json.items).toHaveLength(2);

    expect(quietEval).toMatchObject({ triggered: 2, failed: 0, deliveryFailures: 0, quietHoursSuppressed: 1 });

    // Kraken fallback when Binance returns 451
    const krakenFetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('binance.vision')) return new Response('blocked', { status: 451 });
      if (u.includes('api.kraken.com')) {
        return new Response(JSON.stringify({ result: { XXBTZUSD: { c: ['91500', '1'], o: '90000' } } }), {
          status: 200
        });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    const { results: activeRows } = await d1.prepare("SELECT * FROM rules WHERE status = 'active'").all<any>();
    const marketData = await resolveCronMarketData(activeRows, krakenFetch, env, nowMs);
    expect(marketData.spotPrices?.BTC?.price).toBe(91500);

    // Outbound banner guard blocks localnet prefix & numeric amounts
    expect(() => assertRedactedPushBanner({ title: 'Alert', body: 'mlcl1qxyz01234567890' })).toThrow();
    expect(() => assertRedactedPushBanner({ title: 'Alert', body: '95000 USD' })).toThrow();

    // Non-override cron overlap lease: unexpired lock skips evaluation; expired lock acquires and cleans up
    d1.db
      .prepare(
        "INSERT OR REPLACE INTO cron_locks (lock_name, locked_until, lease_token) VALUES ('evaluator', ?, 'held_by_other')"
      )
      .run(nowMs + 30_000);
    const blockedEval = await evaluateActiveRules(d1, env, undefined, nowMs + 10_000, transports, krakenFetch);
    expect(blockedEval).toEqual({
      evaluated: 0,
      triggered: 0,
      hardDeleted: 0,
      failed: 0,
      deliveryFailures: 0,
      quietHoursSuppressed: 0,
      providerFailures: 0,
      budgetDeferrals: 0,
      skippedLock: true
    });
    const afterExpiryEval = await evaluateActiveRules(d1, env, undefined, nowMs + 40_000, transports, krakenFetch);
    expect(afterExpiryEval.skippedLock).toBeUndefined();
    expect(d1.db.prepare("SELECT * FROM cron_locks WHERE lock_name = 'evaluator'").get()).toBeUndefined();
  });

  it('redacts specific routes on APNs/FCM wire in Private mode and evaluates fractional prediction odds targets accurately', async () => {
    const id = makeIdentity(88);
    const auth = await loginAs(id);
    const devIos = makeDeviceE2eeKeyPair();
    const devAnd = makeDeviceE2eeKeyPair();

    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'priv_ios_1',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: devIos.publicKeyB64Url,
        pushToken: VALID_APNS_TOKEN_A
      },
      auth.accessToken
    );
    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'priv_and_1',
        platform: 'android',
        privacyMode: 'private',
        e2eePublicKey: devAnd.publicKeyB64Url,
        pushToken: VALID_FCM_TOKEN
      },
      auth.accessToken
    );

    await req(
      'PUT',
      '/v1/rules/sync',
      {
        rules: [
          {
            id: 'r_pred_frac',
            kind: 'prediction_odds_target',
            category: 'predictions',
            network: 'mainnet',
            status: 'active',
            params: {
              venue: 'hyperliquid-hip4',
              outcomeId: 101,
              eventId: 101,
              side: 0,
              direction: 'above',
              targetProbability: '0.8000'
            },
            updatedAt: nowMs
          }
        ]
      },
      auth.accessToken
    );

    // 62% must NOT trigger a 0.8000 (80%) rule
    const firstEval = await evaluateActiveRules(d1, env, { predictionOdds: { 101: 62 } }, nowMs, transports);
    expect(firstEval.triggered).toBe(0);
    expect(apnsCalls).toHaveLength(0);
    expect(fcmCalls.filter(c => c.url.includes('messages:send'))).toHaveLength(0);

    // 82% MUST trigger, and Private APNs/FCM wire must strip specific route outside E2EE envelope
    const secondEval = await evaluateActiveRules(d1, env, { predictionOdds: { 101: 82 } }, nowMs + 1000, transports);
    expect(secondEval.triggered).toBe(1);
    expect(apnsCalls).toHaveLength(1);
    expect(apnsCalls[0]!.body.route).toBe('/alerts');
    expect(apnsCalls[0]!.body.aps.category).toBe('ALERT_PREDICTIONS');
    expect(apnsCalls[0]!.headers['apns-priority']).toBe('10');
    expect(apnsCalls[0]!.body.alertId).toBe(apnsCalls[0]!.body.eventId);
    expect(apnsCalls[0]!.body.ruleId).toBe('r_pred_frac');
    expect(apnsCalls[0]!.body.category).toBe('predictions');
    expect(apnsCalls[0]!.body.primaryRoute).toBe('/alerts');
    expect(JSON.stringify(apnsCalls[0]!.body)).not.toContain('/predictions/event/101');

    const fcmSent = fcmCalls.filter(c => c.url.includes('messages:send')).map(c => JSON.parse(c.body!));
    expect(fcmSent).toHaveLength(1);
    expect(fcmSent[0].message.data.route).toBe('/alerts');
    expect(fcmSent[0].message.data.alertId).toBe(fcmSent[0].message.data.eventId);
    expect(fcmSent[0].message.data.ruleId).toBe('r_pred_frac');
    expect(fcmSent[0].message.data.category).toBe('predictions');
    expect(fcmSent[0].message.data.primaryRoute).toBe('/alerts');
    expect(fcmCalls.find(c => c.url.includes('messages:send'))!.body).not.toContain('/predictions/event/101');

    const inbox = await req('GET', '/v1/inbox?deviceId=priv_ios_1', undefined, auth.accessToken);
    expect(inbox.json.items).toHaveLength(1);
    const decrypted = decryptAlertPayloadEnvelope(inbox.json.items[0].e2eeEnvelope, devIos.privateKeyBytes, {
      profileId: auth.profileId,
      deviceId: 'priv_ios_1',
      eventId: inbox.json.items[0].id
    });
    expect(decrypted?.route).toBe('/predictions/event/101?action=trade&side=0&alertId=r_pred_frac');

    // Device A acks the event; Device B on the same profile must STILL receive and decrypt its own envelope
    const missingGetDev = await req('GET', '/v1/inbox', undefined, auth.accessToken);
    expect(missingGetDev.status).toBe(400);
    const missingAckDev = await req('POST', '/v1/inbox/ack', { ids: [inbox.json.items[0].id] }, auth.accessToken);
    expect(missingAckDev.status).toBe(400);

    const ackA = await req(
      'POST',
      '/v1/inbox/ack',
      { ids: [inbox.json.items[0].id], deviceId: 'priv_ios_1' },
      auth.accessToken
    );
    expect(ackA.status).toBe(200);
    const inboxAfterAckA = await req('GET', '/v1/inbox?deviceId=priv_ios_1', undefined, auth.accessToken);
    expect(inboxAfterAckA.json.items).toHaveLength(0);
    const inboxB = await req('GET', '/v1/inbox?deviceId=priv_and_1', undefined, auth.accessToken);
    expect(inboxB.json.items).toHaveLength(1);
    const decB = decryptAlertPayloadEnvelope(inboxB.json.items[0].e2eeEnvelope, devAnd.privateKeyBytes, {
      profileId: auth.profileId,
      deviceId: 'priv_and_1',
      eventId: inboxB.json.items[0].id
    });
    expect(decB?.route).toBe('/predictions/event/101?action=trade&side=0&alertId=r_pred_frac');

    // Rich public market alert forwards specific primaryRoute; perps_fill maps to ALERT_FILL with redacted route
    const devRich = makeDeviceE2eeKeyPair();
    const richToken = 'c'.repeat(64);
    const burnerAddress = '0x3333333333333333333333333333333333333333';
    expect(
      (
        await req(
          'PUT',
          '/v1/devices',
          {
            deviceId: 'rich_ios_fill',
            platform: 'ios',
            privacyMode: 'rich',
            e2eePublicKey: devRich.publicKeyB64Url,
            pushToken: richToken
          },
          auth.accessToken
        )
      ).status
    ).toBe(200);
    expect(
      (
        await req(
          'PUT',
          '/v1/rules/sync',
          {
            rules: [
              {
                id: 'r_rich_fill',
                kind: 'perps_fill',
                category: 'perps',
                network: 'mainnet',
                status: 'active',
                params: { burnerAddress },
                updatedAt: nowMs + 2000
              },
              {
                id: 'r_rich_pub',
                kind: 'perps_price_target',
                category: 'perps',
                network: 'mainnet',
                status: 'active',
                params: { coin: 'ETH', direction: 'above', targetPrice: '3000' },
                updatedAt: nowMs + 2000
              },
              {
                id: 'r_rich_move',
                kind: 'perps_pct_move_24h',
                category: 'perps',
                network: 'mainnet',
                status: 'active',
                params: { coin: 'ETH', direction: 'up', thresholdPct: 5 },
                updatedAt: nowMs + 2000
              },
              {
                id: 'r_rich_margin',
                kind: 'perps_margin_health',
                category: 'perps',
                network: 'mainnet',
                status: 'active',
                params: { burnerAddress },
                updatedAt: nowMs + 2000
              }
            ]
          },
          auth.accessToken
        )
      ).status
    ).toBe(200);
    apnsCalls.length = 0;
    await evaluateActiveRules(
      d1,
      env,
      {
        perpsFills: { [burnerAddress]: [{ coin: 'ETH', tid: 77 }] },
        perpsMids: { ETH: 3500 },
        perpsPct24h: { ETH: 10 },
        perpsPositions: { [burnerAddress]: [{ coin: 'ETH', distancePct: 5 }] }
      },
      nowMs + 3000,
      transports
    );
    const richFillApns = apnsCalls.find(c => c.url.includes(richToken) && c.body.ruleId === 'r_rich_fill');
    expect(richFillApns?.body.aps.category).toBe('ALERT_FILL');
    expect(richFillApns?.headers['apns-priority']).toBe('10');
    expect(richFillApns?.body.primaryRoute).toBe('/alerts');

    const richPubApns = apnsCalls.find(c => c.url.includes(richToken) && c.body.ruleId === 'r_rich_pub');
    const richMoveApns = apnsCalls.find(c => c.url.includes(richToken) && c.body.ruleId === 'r_rich_move');
    const richMarginApns = apnsCalls.find(c => c.url.includes(richToken) && c.body.ruleId === 'r_rich_margin');
    expect(richPubApns?.body.primaryRoute).toContain('/perps/market/ETH');
    expect(richMoveApns?.body.primaryRoute).toContain('/perps/market/ETH');
    expect(richMarginApns?.body.primaryRoute).toBe('/alerts');
    expect([richPubApns, richMoveApns, richMarginApns].map(call => call?.body.aps.category)).toEqual([
      'ALERT_PRICE',
      'ALERT_PRICE',
      'ALERT_PERPS_MARGIN'
    ]);

    // Expiry retention cleanup sweeps inbox_event_acks alongside expired inbox_events (> 30 days)
    const expiredEval = await evaluateActiveRules(d1, env, {}, nowMs + 31 * 86_400_000, transports);
    expect(expiredEval).toBeDefined();
    expect(
      (d1.db.prepare('SELECT COUNT(*) AS cnt FROM inbox_event_acks WHERE event_id = ?').get(inbox.json.items[0].id) as any)
        .cnt
    ).toBe(0);
  });

  it('deletes live device acknowledgements when their profile is deleted', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(74));
    const deviceId = 'fixture_delete_inbox';
    await registerWorkerFixtureDevice(accessToken, deviceId);

    const push = await req('POST', '/v1/profile/test-push', { deviceId }, accessToken);
    expect(push.status).toBe(200);
    const inbox = await req('GET', `/v1/inbox?deviceId=${deviceId}`, undefined, accessToken);
    expect(inbox.status).toBe(200);
    expect(inbox.json.items).toMatchObject([{ id: push.json.eventId }]);
    const eventId = inbox.json.items[0].id;
    expect((await req('POST', '/v1/inbox/ack', { ids: [eventId], deviceId }, accessToken)).status).toBe(200);

    const acknowledgements = d1.db.prepare('SELECT event_id, device_id FROM inbox_event_acks WHERE profile_id = ?');
    expect(acknowledgements.all(profileId)).toEqual([{ event_id: eventId, device_id: deviceId }]);
    expect((await req('DELETE', '/v1/profile', undefined, accessToken)).status).toBe(200);
    expect(acknowledgements.all(profileId)).toEqual([]);
  });

  it('clears snooze at durationMs=0, preserves triggered/snoozed on sync, retains sibling device rules, and purges orphan rules when last device deletes', async () => {
    const id = makeIdentity(91);
    const auth = await loginAs(id);
    const dev1 = makeDeviceE2eeKeyPair();
    const dev2 = makeDeviceE2eeKeyPair();

    await req(
      'PUT',
      '/v1/devices',
      { deviceId: 'rules_dev_1', platform: 'ios', privacyMode: 'private', e2eePublicKey: dev1.publicKeyB64Url },
      auth.accessToken
    );
    await req(
      'PUT',
      '/v1/devices',
      { deviceId: 'rules_dev_2', platform: 'android', privacyMode: 'private', e2eePublicKey: dev2.publicKeyB64Url },
      auth.accessToken
    );

    await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'rules_dev_1',
        rules: [
          {
            id: 'r_one_shot',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
            updatedAt: nowMs
          }
        ]
      },
      auth.accessToken
    );
    await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'rules_dev_2',
        rules: [
          {
            id: 'r_dev2_keep',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'ETH', direction: 'above', targetPrice: '5000' },
            updatedAt: nowMs
          }
        ]
      },
      auth.accessToken
    );

    // Sibling device's rule stays in D1 after device 1 syncs without it
    expect((d1.db.prepare('SELECT COUNT(*) AS cnt FROM rules WHERE profile_id = ?').get(auth.profileId) as any).cnt).toBe(
      2
    );

    // Snooze then explicit unsnooze (durationMs=0) MUST clear snoozed_until to NULL
    const snoozeSet = await req('POST', '/v1/rules/r_dev2_keep/snooze', { durationMs: 600_000 }, auth.accessToken);
    expect(snoozeSet.status).toBe(200);
    expect(snoozeSet.json.snoozedUntilMs).toBeGreaterThan(nowMs);

    // Re-sync while snoozed preserves active server snooze; durationMs=0 clears it
    await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'rules_dev_2',
        rules: [
          {
            id: 'r_dev2_keep',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'ETH', direction: 'above', targetPrice: '5000' },
            updatedAt: nowMs + 1000
          }
        ]
      },
      auth.accessToken
    );
    const preservedSnooze = d1.db
      .prepare('SELECT snoozed_until FROM rules WHERE rule_id = ?')
      .get('r_dev2_keep') as { snoozed_until: number | null };
    expect(preservedSnooze.snoozed_until).toBe(snoozeSet.json.snoozedUntilMs);

    const snoozeClear = await req('POST', '/v1/rules/r_dev2_keep/snooze', { durationMs: 0 }, auth.accessToken);
    expect(snoozeClear.status).toBe(200);
    expect(snoozeClear.json.snoozedUntilMs).toBeNull();

    // Firing one-shot marks triggered; unchanged re-sync preserves status='triggered'
    await evaluateActiveRules(d1, env, { spotPrices: { BTC: { price: 105_000 } } }, nowMs + 2000, transports);
    await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'rules_dev_1',
        rules: [
          {
            id: 'r_one_shot',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
            updatedAt: nowMs + 3000
          }
        ]
      },
      auth.accessToken
    );
    const oneShotRow = d1.db.prepare('SELECT status FROM rules WHERE rule_id = ?').get('r_one_shot') as {
      status: string;
    };
    expect(oneShotRow.status).toBe('triggered');

    // Deleting dev1 keeps dev2's rule; deleting final dev2 purges remaining rules so cron skips profile
    await req('DELETE', '/v1/devices/rules_dev_1', undefined, auth.accessToken);
    expect((d1.db.prepare('SELECT COUNT(*) AS cnt FROM rules WHERE profile_id = ?').get(auth.profileId) as any).cnt).toBe(
      1
    );
    await req('DELETE', '/v1/devices/rules_dev_2', undefined, auth.accessToken);
    expect((d1.db.prepare('SELECT COUNT(*) AS cnt FROM rules WHERE profile_id = ?').get(auth.profileId) as any).cnt).toBe(
      0
    );

    // Direct DB orphan rule on a device-less profile is skipped by evaluateActiveRules
    d1.db
      .prepare(
        "INSERT INTO rules (profile_id, rule_id, kind, category, network, status, params_json, cooldown_sec, armed, created_at, updated_at) VALUES (?, 'r_orphan', 'spot_price_target', 'prices', 'mainnet', 'active', '{\"symbol\":\"BTC\",\"direction\":\"above\",\"targetPrice\":\"100\"}', 60, 1, ?, ?)"
      )
      .run(auth.profileId, nowMs, nowMs);
    const orphanEval = await evaluateActiveRules(d1, env, { spotPrices: { BTC: { price: 105_000 } } }, nowMs + 4000, transports);
    expect(orphanEval.triggered).toBe(0);
    expect(orphanEval.evaluated).toBe(0);
  });

  it('paginates active rules past 500 and keeps newer cron lease intact when a slow prior run exits', async () => {
    const id = makeIdentity(92);
    const auth = await loginAs(id);
    const dev = makeDeviceE2eeKeyPair();
    await req(
      'PUT',
      '/v1/devices',
      { deviceId: 'batch_dev_1', platform: 'ios', privacyMode: 'private', e2eePublicKey: dev.publicKeyB64Url },
      auth.accessToken
    );

    // Seed 505 active rules directly across batch boundaries; the 505th rule (alphabetically last) must evaluate
    for (let i = 0; i < 505; i++) {
      const rid = `rule_${String(i).padStart(4, '0')}`;
      const params =
        i === 504
          ? '{"symbol":"BTC","direction":"above","targetPrice":"100"}'
          : '{"symbol":"BTC","direction":"above","targetPrice":"9999999"}';
      d1.db
        .prepare(
          "INSERT INTO rules (profile_id, rule_id, kind, category, network, status, params_json, cooldown_sec, armed, created_at, updated_at) VALUES (?, ?, 'spot_price_target', 'prices', 'mainnet', 'active', ?, 60, 1, ?, ?)"
        )
        .run(auth.profileId, rid, params, nowMs, nowMs);
    }

    const batchEval = await evaluateActiveRules(
      d1,
      env,
      { spotPrices: { BTC: { price: 50_000 } } },
      nowMs + 5000,
      transports
    );
    expect(batchEval.evaluated).toBe(505);
    expect(batchEval.triggered).toBe(1);

    // Slow run A acquires lease at T0; lease expires at T0+60s so run B acquires a new lease;
    // when run A finishes inside run B's window, run C MUST still see skippedLock=true.
    let releaseSlowA!: () => void;
    let releaseSlowB!: () => void;
    const gateA = new Promise<void>(resolve => {
      releaseSlowA = resolve;
    });
    const gateB = new Promise<void>(resolve => {
      releaseSlowB = resolve;
    });
    let runAEntered = false;
    let runBEntered = false;
    const slowFetchA = (async () => {
      runAEntered = true;
      await gateA;
      return new Response('{}', { status: 500 });
    }) as typeof fetch;
    const slowFetchB = (async () => {
      runBEntered = true;
      await gateB;
      return new Response('{}', { status: 500 });
    }) as typeof fetch;

    d1.db
      .prepare("UPDATE rules SET params_json = '{\"symbol\":\"BTC\",\"direction\":\"above\",\"targetPrice\":\"9999999\"}' WHERE rule_id = 'rule_0504'")
      .run();
    const pRunA = evaluateActiveRules(d1, env, undefined, nowMs + 10_000, transports, slowFetchA);
    await new Promise(r => setTimeout(r, 20));
    expect(runAEntered).toBe(true);
    const pRunB = evaluateActiveRules(d1, env, undefined, nowMs + 70_000, transports, slowFetchB);
    await new Promise(r => setTimeout(r, 20));
    expect(runBEntered).toBe(true);

    releaseSlowA();
    await pRunA;

    const runC = await evaluateActiveRules(d1, env, undefined, nowMs + 71_000, transports, slowFetchB);
    expect(runC.skippedLock).toBe(true);

    releaseSlowB();
    await pRunB;

    // Also verify APNs & FCM transports receive an AbortSignal timeout & bounded multi-device dispatch completes cleanly
    const seenSignals: boolean[] = [];
    const checkedTransports = {
      apns: async (url: string, init: RequestInit) => {
        seenSignals.push(init.signal instanceof AbortSignal);
        return transports.apns!(url, init);
      },
      fcm: async (url: string, init: RequestInit) => {
        seenSignals.push(init.signal instanceof AbortSignal);
        return transports.fcm!(url, init);
      }
    };
    await req(
      'PUT',
      '/v1/devices',
      { deviceId: 'batch_dev_fcm', platform: 'android', privacyMode: 'private', e2eePublicKey: dev.publicKeyB64Url, pushToken: VALID_FCM_TOKEN },
      auth.accessToken
    );
    await req(
      'PUT',
      '/v1/devices',
      { deviceId: 'batch_dev_apns', platform: 'ios', privacyMode: 'private', e2eePublicKey: dev.publicKeyB64Url, pushToken: VALID_APNS_TOKEN_A },
      auth.accessToken
    );
    d1.db
      .prepare(
        "UPDATE rules SET status = 'active', armed = 1, last_fired_at = NULL, params_json = '{\"symbol\":\"BTC\",\"direction\":\"above\",\"targetPrice\":\"100\"}' WHERE rule_id = 'rule_0504'"
      )
      .run();
    await evaluateActiveRules(d1, env, { spotPrices: { BTC: { price: 50_000 } } }, nowMs + 80_000, checkedTransports);
    expect(seenSignals.length).toBeGreaterThanOrEqual(2);
    expect(seenSignals.every(Boolean)).toBe(true);
  });

  it('C-15 expires or skips rules without waiting on their market lookups', async () => {
    const { accessToken, profileId } = await loginAs(makeIdentity(42));
    await registerWorkerFixtureDevice(accessToken, 'fixture_expiry_checkpoint');
    const insert = d1.db.prepare(
      `INSERT INTO rules (profile_id, rule_id, kind, category, network, status, params_json, expires_at,
                          snoozed_until, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`
    );
    insert.run(profileId, 'a_warmup', 'perps_price_target', 'perps', 'mainnet',
      JSON.stringify({ coin: 'ETH', direction: 'above', targetPrice: '3000', priceBasis: 'mark' }),
      null, null, nowMs, nowMs);
    insert.run(profileId, 'b_expired_deposit', 'one_click_settlement', 'wallet', 'mainnet',
      JSON.stringify({ depositAddress: 'fixture_expired_deposit' }), nowMs - 1, null, nowMs, nowMs);
    insert.run(profileId, 'c_expired_spot', 'spot_price_target', 'prices', 'mainnet',
      JSON.stringify({ symbol: 'BTC', direction: 'above', targetPrice: '100' }),
      nowMs - 1, null, nowMs, nowMs);
    insert.run(profileId, 'd_snoozed_fills', 'perps_fill', 'perps', 'mainnet',
      JSON.stringify({ burnerAddress: '0x' + '2'.repeat(40) }), null, nowMs + 60_000, nowMs, nowMs);
    insert.run(profileId, 'e_healthy', 'perps_price_target', 'perps', 'testnet',
      JSON.stringify({ coin: 'BTC', direction: 'above', targetPrice: '100', priceBasis: 'mark' }),
      null, null, nowMs, nowMs);

    let wallNow = nowMs;
    const calls: string[] = [];
    const abort = new AbortController();
    const nativeTimeout = AbortSignal.timeout;
    const wallClock = jest.spyOn(Date, 'now').mockImplementation(() => wallNow);
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementation(ms =>
      ms === 5000 ? abort.signal : nativeTimeout(ms)
    );
    const provider: typeof fetch = async (input, init) => {
      const host = new URL(String(input)).hostname;
      if (host === 'oneclick.invalid') {
        calls.push('expired deposit');
        wallNow += 5000;
        abort.abort(new DOMException('Fixture clipped deadline', 'AbortError'));
        throw init?.signal?.reason;
      }
      const { type }: { type?: string } = JSON.parse(String(init?.body ?? '{}'));
      if (type === 'metaAndAssetCtxs' && host === 'api.hyperliquid.xyz') {
        calls.push('warmup');
        wallNow += 20_000;
        return Response.json([{ universe: [{ name: 'ETH' }] }, [{ markPx: '2000' }]]);
      }
      if (type === 'metaAndAssetCtxs' && host === 'api.hyperliquid-testnet.xyz') {
        calls.push('eligible');
        return Response.json([{ universe: [{ name: 'BTC' }] }, [{ markPx: '110' }]]);
      }
      calls.push(type ?? host);
      throw new Error('Unexpected fixture lookup');
    };
    try {
      const result = await evaluateActiveRules(
        d1, { ...env, ONE_CLICK_API_URL: 'https://oneclick.invalid' }, undefined, nowMs, transports, provider
      );
      expect(result).toMatchObject({ hardDeleted: 1, triggered: 1, budgetDeferrals: 0 });
      expect(calls).toEqual(['warmup', 'eligible']);
      expect(d1.db.prepare('SELECT rule_id, status, snoozed_until FROM rules WHERE profile_id = ? ORDER BY rule_id')
        .all(profileId)).toEqual([
          { rule_id: 'a_warmup', status: 'active', snoozed_until: null },
          { rule_id: 'c_expired_spot', status: 'expired', snoozed_until: null },
          { rule_id: 'd_snoozed_fills', status: 'active', snoozed_until: nowMs + 60_000 },
          { rule_id: 'e_healthy', status: 'triggered', snoozed_until: null }
        ]);
    } finally {
      timeout.mockRestore();
      wallClock.mockRestore();
    }
  });

  it('retains the cursor before the first rule on a page deferred by the market budget', async () => {
    const auth = await loginAs(makeIdentity(92));
    const { publicKeyB64Url } = makeDeviceE2eeKeyPair();
    const registration = await req(
      'PUT',
      '/v1/devices',
      { deviceId: 'budget_device', platform: 'ios', privacyMode: 'private', e2eePublicKey: publicKeyB64Url },
      auth.accessToken
    );
    expect(registration.status).toBe(200);

    const insertRule = d1.db.prepare(
      `INSERT INTO rules (profile_id, rule_id, kind, category, network, status, params_json, created_at, updated_at)
       VALUES (?, ?, 'spot_price_target', 'prices', 'mainnet', 'active', ?, ?, ?)`
    );
    for (let index = 1; index <= 500; index += 1) {
      insertRule.run(
        auth.profileId,
        `rule_${String(index).padStart(4, '0')}`,
        JSON.stringify({ symbol: 'BTC', direction: 'above', targetPrice: '9999999' }),
        nowMs,
        nowMs
      );
    }
    insertRule.run(
      auth.profileId,
      'rule_0501',
      JSON.stringify({ symbol: 'ETH', direction: 'above', targetPrice: '2000' }),
      nowMs,
      nowMs
    );

    let wallNow = nowMs;
    const wallClock = jest.spyOn(Date, 'now').mockImplementation(() => wallNow);
    const queries: Array<string | null> = [];
    const fetchPage: typeof fetch = async input => {
      const symbols = new URL(String(input)).searchParams.get('symbols');
      queries.push(symbols);
      if (symbols === '["BTCUSDT"]') {
        wallNow += 26_000;
        return Response.json([{ symbol: 'BTCUSDT', lastPrice: '90000' }]);
      }
      if (symbols === '["ETHUSDT"]') {
        return Response.json([{ symbol: 'ETHUSDT', lastPrice: '3000' }]);
      }
      return new Response(null, { status: 500 });
    };

    try {
      const first = await evaluateActiveRules(d1, env, undefined, nowMs, transports, fetchPage);
      expect(first.triggered).toBe(0);
      expect(queries).toEqual(['["BTCUSDT"]']);
      const checkpoint = d1.db.prepare("SELECT cursor_rule_id FROM cron_progress WHERE job_name = 'evaluator'").get();
      wallNow += 60_000;
      const next = await evaluateActiveRules(d1, env, undefined, nowMs + 60_000, transports, fetchPage);

      expect(checkpoint).toEqual({ cursor_rule_id: 'rule_0500' });
      expect(next.triggered).toBe(1);
      expect(queries).toEqual(['["BTCUSDT"]', '["ETHUSDT"]']);
      expect(d1.db.prepare('SELECT rule_id FROM inbox_events').all()).toEqual([{ rule_id: 'rule_0501' }]);
    } finally {
      wallClock.mockRestore();
    }
  });

  it.each(['Binance', 'Kraken'])('resumes symbols deferred by the %s per-symbol fallback deadline', async provider => {
    const auth = await loginAs(makeIdentity(92));
    const deviceId = 'fallback_budget_device';
    const registration = await req(
      'PUT',
      '/v1/devices',
      { deviceId, platform: 'ios', privacyMode: 'private', e2eePublicKey: makeDeviceE2eeKeyPair().publicKeyB64Url },
      auth.accessToken
    );
    expect(registration.status).toBe(200);
    const rules = ['BTC', 'ETH'].map((symbol, index) => ({
      id: `fallback_budget_${index}`,
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      params: { symbol, direction: 'above', targetPrice: index === 0 ? '9999999' : '2000' },
      updatedAt: nowMs
    }));
    expect((await req('PUT', '/v1/rules/sync', { deviceId, rules }, auth.accessToken)).status).toBe(200);

    let wallNow = nowMs;
    const wallClock = jest.spyOn(Date, 'now').mockImplementation(() => wallNow);
    const singles: string[] = [];
    const fetchWithSlowFallback: typeof fetch = async input => {
      const url = new URL(String(input));
      if (url.hostname.endsWith('binance.vision')) {
        if (provider === 'Kraken') return new Response(null, { status: 451 });
        const symbol = url.searchParams.get('symbol');
        if (!symbol) return Response.json({ code: -1121, msg: 'Invalid symbol.' }, { status: 400 });
        singles.push(symbol);
        wallNow += 13_000;
        return Response.json({ symbol, lastPrice: '90000' });
      }
      if (provider === 'Binance') return Response.json({ result: {} });
      const pair = url.searchParams.get('pair');
      if (!pair || pair.includes(',')) return Response.json({ error: ['EQuery:Unknown asset pair'] });
      singles.push(pair);
      wallNow += 13_000;
      return Response.json({ result: { [pair]: { c: ['90000', '1'] } } });
    };

    try {
      const first = await evaluateActiveRules(d1, env, undefined, nowMs, transports, fetchWithSlowFallback);
      expect(singles).toEqual(provider === 'Binance' ? ['BTCUSDT'] : ['XBTUSD']);
      expect(first.triggered).toBe(0);
      const checkpoint = d1.db.prepare("SELECT cursor_rule_id FROM cron_progress WHERE job_name = 'evaluator'").get();
      wallNow += 60_000;
      const next = await evaluateActiveRules(d1, env, undefined, nowMs + 60_000, transports, async () =>
        Response.json([{ symbol: 'ETHUSDT', lastPrice: '3000' }])
      );

      expect(checkpoint).toEqual({ cursor_rule_id: 'fallback_budget_0' });
      expect(next.evaluated).toBe(1);
      expect(next.triggered).toBe(1);
      expect(d1.db.prepare('SELECT rule_id FROM inbox_events').all()).toEqual([{ rule_id: 'fallback_budget_1' }]);
    } finally {
      wallClock.mockRestore();
    }
  });

  it('resumes an in-flight lookup aborted by a clipped market deadline', async () => {
    const auth = await loginAs(makeIdentity(92));
    const deviceId = 'clipped_budget_device';
    const registration = await req(
      'PUT',
      '/v1/devices',
      { deviceId, platform: 'ios', privacyMode: 'private', e2eePublicKey: makeDeviceE2eeKeyPair().publicKeyB64Url },
      auth.accessToken
    );
    expect(registration.status).toBe(200);
    const rules = [
      {
        id: 'clipped_budget_0',
        kind: 'perps_price_target',
        category: 'perps',
        network: 'mainnet',
        params: { coin: 'ETH', direction: 'above', targetPrice: '9000' },
        updatedAt: nowMs
      },
      {
        id: 'clipped_budget_1',
        kind: 'one_click_settlement',
        category: 'wallet',
        network: 'mainnet',
        params: { depositAddress: 'near_clipped_budget' },
        expiresAt: nowMs + 120_000,
        updatedAt: nowMs
      }
    ];
    expect((await req('PUT', '/v1/rules/sync', { deviceId, rules }, auth.accessToken)).status).toBe(200);
    d1.db.prepare(
      `INSERT INTO rules (profile_id, rule_id, kind, category, network, status, params_json, expires_at, created_at, updated_at)
       VALUES (?, 'clipped_budget_0_expired', 'one_click_settlement', 'wallet', 'mainnet', 'active', ?, ?, ?, ?)`
    ).run(auth.profileId, JSON.stringify({ depositAddress: 'near_clipped_budget' }), nowMs - 1, nowMs, nowMs);

    const withEndpoint = { ...env, ONE_CLICK_API_URL: 'https://oneclick.invalid' };
    let wallNow = nowMs;
    let timedOutSignal: AbortSignal | null | undefined;
    const abort = new AbortController();
    const nativeTimeout = AbortSignal.timeout;
    const wallClock = jest.spyOn(Date, 'now').mockImplementation(() => wallNow);
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementation(ms =>
      ms === 5000 ? abort.signal : nativeTimeout(ms)
    );
    const fetchWithClippedLookup: typeof fetch = async (input, init) => {
      if (new URL(String(input)).hostname.endsWith('hyperliquid.xyz')) {
        wallNow += 20_000;
        return Response.json([{ universe: [{ name: 'ETH' }] }, [{ markPx: '2000' }]]);
      }
      timedOutSignal = init?.signal;
      wallNow += 5000;
      abort.abort(new DOMException('Market request timed out', 'TimeoutError'));
      timedOutSignal?.throwIfAborted();
      return Response.json({ status: 'SUCCESS' });
    };

    try {
      const first = await evaluateActiveRules(d1, withEndpoint, undefined, nowMs, transports, fetchWithClippedLookup);
      expect(timedOutSignal).toBe(abort.signal);
      expect(abort.signal.aborted).toBe(true);
      expect(first).toMatchObject({ triggered: 0, hardDeleted: 1, budgetDeferrals: 1 });
      const checkpoint = d1.db.prepare("SELECT cursor_rule_id FROM cron_progress WHERE job_name = 'evaluator'").get();
      wallNow += 60_000;
      const next = await evaluateActiveRules(d1, withEndpoint, undefined, nowMs + 60_000, transports, async () =>
        Response.json({ status: 'SUCCESS' })
      );

      expect(checkpoint).toEqual({ cursor_rule_id: 'clipped_budget_0_expired' });
      expect(next.evaluated).toBe(1);
      expect(next.triggered).toBe(1);
      expect(d1.db.prepare('SELECT rule_id FROM inbox_events').all()).toEqual([{ rule_id: 'clipped_budget_1' }]);
    } finally {
      timeout.mockRestore();
      wallClock.mockRestore();
    }
  });

  it.each(['privacy downgrade', 'token rotation'])(
    'honors a device %s made after committing an inbox event',
    async change => {
      const auth = await loginAs(makeIdentity(92));
      const { publicKeyB64Url } = makeDeviceE2eeKeyPair();
      const registration = {
        deviceId: 'changed_registration',
        platform: 'ios',
        privacyMode: 'rich',
        e2eePublicKey: publicKeyB64Url,
        pushToken: VALID_APNS_TOKEN_A
      };
      expect((await req('PUT', '/v1/devices', registration, auth.accessToken)).status).toBe(200);
      const rule = {
        id: 'registration_price_rule',
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        params: { symbol: 'BTC', direction: 'above', targetPrice: '100' },
        updatedAt: nowMs
      };
      expect((await req('PUT', '/v1/rules/sync', { rules: [rule] }, auth.accessToken)).status).toBe(200);

      let registrationStatus: number | undefined;
      const dispatchDb: D1Database = {
        prepare: d1.prepare.bind(d1),
        dump: d1.dump.bind(d1),
        exec: d1.exec.bind(d1),
        withSession: d1.withSession.bind(d1),
        batch: async <T = unknown>(statements: D1PreparedStatement[]) => {
          const result = await d1.batch<T>(statements);
          const changed = await req(
            'PUT',
            '/v1/devices',
            change === 'privacy downgrade'
              ? { ...registration, privacyMode: 'private' }
              : { ...registration, pushToken: VALID_APNS_TOKEN_B },
            auth.accessToken
          );
          registrationStatus = changed.status;
          return result;
        }
      };
      const priceFetch: typeof fetch = async () => Response.json([{ symbol: 'BTCUSDT', lastPrice: '200' }]);
      const result = await evaluateActiveRules(dispatchDb, env, undefined, nowMs, transports, priceFetch);

      expect(result.triggered).toBe(1);
      expect(registrationStatus).toBe(200);
      expect(d1.db.prepare('SELECT rule_id FROM inbox_events').all()).toEqual([{ rule_id: rule.id }]);
      if (change === 'privacy downgrade') {
        expect(apnsCalls.map(call => call.body.aps.alert.title)).not.toContain('BTC price alert');
        expect(apnsCalls.map(call => call.body.route).filter(route => route !== '/alerts')).toEqual([]);
      } else {
        expect(apnsCalls.filter(call => call.url.endsWith(VALID_APNS_TOKEN_A))).toEqual([]);
      }
    }
  );

  it('keeps an APNs token replaced while the provider rejects the old token', async () => {
    const auth = await loginAs(makeIdentity(92));
    const { publicKeyB64Url } = makeDeviceE2eeKeyPair();
    const registration = {
      deviceId: 'rotated_registration',
      platform: 'ios',
      privacyMode: 'private',
      e2eePublicKey: publicKeyB64Url,
      pushToken: VALID_APNS_TOKEN_DEAD
    };
    expect((await req('PUT', '/v1/devices', registration, auth.accessToken)).status).toBe(200);

    let registrationStatus: number | undefined;
    const dispatch = await dispatchEventToProfileDevices(
      d1,
      env,
      {
        profileId: auth.profileId,
        kind: 'price_target',
        category: 'prices',
        severity: 'normal',
        redactedTitle: 'Bread Alert',
        redactedBody: 'A price alert you set just triggered.',
        detailedTitle: 'Price alert',
        detailedBody: 'The configured price target was reached.',
        route: '/alerts'
      },
      nowMs,
      {
        apns: async (url, init) => {
          const changed = await req(
            'PUT',
            '/v1/devices',
            { ...registration, pushToken: VALID_APNS_TOKEN_B },
            auth.accessToken
          );
          registrationStatus = changed.status;
          return transports.apns(url, init);
        }
      }
    );

    expect(dispatch.deliveredDevices).toBe(0);
    expect(apnsCalls.map(call => call.url)).toEqual([expect.stringMatching(new RegExp(`${VALID_APNS_TOKEN_DEAD}$`))]);
    expect(registrationStatus).toBe(200);
    expect(d1.db.prepare('SELECT push_token FROM devices WHERE device_id = ?').get(registration.deviceId)).toEqual({
      push_token: VALID_APNS_TOKEN_B
    });
  });

  it('does not fire a stale cooldown snapshot after an overlapping internal evaluation', async () => {
    const auth = await loginAs(makeIdentity(92));
    const { publicKeyB64Url } = makeDeviceE2eeKeyPair();
    const registration = await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'cooldown_device',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: publicKeyB64Url,
        pushToken: VALID_APNS_TOKEN_A
      },
      auth.accessToken
    );
    expect(registration.status).toBe(200);
    const rule = {
      id: 'overlapping_cooldown_rule',
      kind: 'spot_pct_move_24h',
      category: 'prices',
      network: 'mainnet',
      params: { symbol: 'BTC', direction: 'up', thresholdPct: 5 },
      cooldownSec: 60,
      updatedAt: nowMs
    };
    expect((await req('PUT', '/v1/rules/sync', { rules: [rule] }, auth.accessToken)).status).toBe(200);

    const cronTime = nowMs;
    let override: Awaited<ReturnType<typeof req>> | undefined;
    const priceFetch: typeof fetch = async () => {
      nowMs = cronTime + 1000;
      override = await req(
        'POST',
        '/_internal/evaluate',
        { spotPrices: { BTC: { price: 90_000, pct24h: 10 } } },
        undefined,
        { 'x-internal-eval-token': 'eval_secret_123' }
      );
      return Response.json([{ symbol: 'BTCUSDT', lastPrice: '90000', priceChangePercent: '10' }]);
    };
    const cron = await evaluateActiveRules(d1, env, undefined, cronTime, transports, priceFetch);

    expect(override?.status).toBe(200);
    expect(override?.json.triggered).toBe(1);
    expect(cron.triggered).toBe(0);
    expect(d1.db.prepare('SELECT rule_id FROM inbox_events').all()).toEqual([{ rule_id: rule.id }]);
    expect(apnsCalls).toHaveLength(1);
    expect(d1.db.prepare('SELECT last_fired_at FROM rules WHERE rule_id = ?').get(rule.id)).toEqual({
      last_fired_at: cronTime + 1000
    });
  });

  it('resolves HIP-4 outcomeMeta+spotMetaAndAssetCtxs, isolates mainnet/testnet data without fallback, and dedups fills per network+burner', async () => {
    const idMain = makeIdentity(93);
    const idTest = makeIdentity(94);
    const authMain = await loginAs(idMain);
    const authTest = await loginAs(idTest);
    const devMain = makeDeviceE2eeKeyPair();
    const devTest = makeDeviceE2eeKeyPair();
    const sharedBurner = '0x4444444444444444444444444444444444444444';

    await req(
      'PUT',
      '/v1/devices',
      { deviceId: 'mkt_main_1', platform: 'ios', privacyMode: 'private', e2eePublicKey: devMain.publicKeyB64Url },
      authMain.accessToken
    );
    await req(
      'PUT',
      '/v1/devices',
      { deviceId: 'mkt_test_1', platform: 'ios', privacyMode: 'private', e2eePublicKey: devTest.publicKeyB64Url },
      authTest.accessToken
    );

    await req(
      'PUT',
      '/v1/rules/sync',
      {
        rules: [
          {
            id: 'm_odds_42',
            kind: 'prediction_odds_target',
            category: 'predictions',
            network: 'mainnet',
            status: 'active',
            params: { venue: 'hyperliquid-hip4', outcomeId: 42, eventId: 42, side: 0, direction: 'above', targetProbability: '0.80' },
            updatedAt: nowMs
          },
          {
            id: 'm_settle_77',
            kind: 'prediction_settlement',
            category: 'predictions',
            network: 'mainnet',
            status: 'active',
            params: { burnerAddress: sharedBurner, outcomeIds: [77] },
            updatedAt: nowMs
          },
          {
            id: 'm_perp_fill',
            kind: 'perps_fill',
            category: 'perps',
            network: 'mainnet',
            status: 'active',
            params: { burnerAddress: sharedBurner },
            updatedAt: nowMs
          },
          {
            id: 'm_pred_fill',
            kind: 'prediction_fill',
            category: 'predictions',
            network: 'mainnet',
            status: 'active',
            params: { burnerAddress: sharedBurner },
            updatedAt: nowMs
          },
          {
            id: 'm_margin_main',
            kind: 'perps_margin_health',
            category: 'perps',
            network: 'mainnet',
            status: 'active',
            params: { burnerAddress: sharedBurner, cautionDistancePct: 15, urgentDistancePct: 8 },
            updatedAt: nowMs
          }
        ]
      },
      authMain.accessToken
    );

    await req(
      'PUT',
      '/v1/rules/sync',
      {
        rules: [
          {
            id: 't_perp_btc_no_fallback',
            kind: 'perps_price_target',
            category: 'perps',
            network: 'testnet',
            status: 'active',
            params: { coin: 'BTC', direction: 'above', targetPrice: '100000' },
            updatedAt: nowMs
          },
          {
            id: 't_margin_safe',
            kind: 'perps_margin_health',
            category: 'perps',
            network: 'testnet',
            status: 'active',
            params: { burnerAddress: sharedBurner, cautionDistancePct: 15, urgentDistancePct: 8 },
            updatedAt: nowMs
          },
          {
            id: 't_odds_42_no_fallback',
            kind: 'prediction_odds_target',
            category: 'predictions',
            network: 'testnet',
            status: 'active',
            params: { venue: 'hyperliquid-hip4', outcomeId: 42, eventId: 42, side: 0, direction: 'above', targetProbability: '0.80' },
            updatedAt: nowMs
          },
          {
            id: 't_settle_77_no_fallback',
            kind: 'prediction_settlement',
            category: 'predictions',
            network: 'testnet',
            status: 'active',
            params: { burnerAddress: sharedBurner, outcomeIds: [77] },
            updatedAt: nowMs
          },
          {
            id: 't_perp_fill_dedup',
            kind: 'perps_fill',
            category: 'perps',
            network: 'testnet',
            status: 'active',
            params: { burnerAddress: sharedBurner },
            updatedAt: nowMs
          },
          {
            id: 't_pred_fill_dedup',
            kind: 'prediction_fill',
            category: 'predictions',
            network: 'testnet',
            status: 'active',
            params: { burnerAddress: sharedBurner },
            updatedAt: nowMs
          }
        ]
      },
      authTest.accessToken
    );

    let mainnetFillCalls = 0;
    let testnetFillCalls = 0;
    const mockMarketFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const isTestnet = url.includes('hyperliquid-testnet');
      if (url.includes('/info')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
        if (body.type === 'allMids') {
          return new Response(JSON.stringify(isTestnet ? {} : { BTC: '125000' }), { status: 200 });
        }
        if (body.type === 'metaAndAssetCtxs') {
          return new Response(JSON.stringify([{ universe: [{ name: 'BTC' }] }, [{ markPx: isTestnet ? '50000' : '125000', prevDayPx: '100000' }]]), {
            status: 200
          });
        }
        if (body.type === 'outcomeMeta') {
          return new Response(
            JSON.stringify({
              outcomes: [{ outcome: 42 }, { outcome: 77 }],
              questions: isTestnet ? [] : [{ settledNamedOutcomes: [77] }]
            }),
            { status: 200 }
          );
        }
        if (body.type === 'spotMetaAndAssetCtxs') {
          return new Response(
            JSON.stringify([
              {
                tokens: [
                  { name: '#420', index: 0 },
                  { name: 'USDC', index: 1 }
                ],
                universe: [{ name: '#420/USDC', tokens: [0, 1], index: 0 }]
              },
              [{ coin: '#420', midPx: isTestnet ? '0.25' : '0.84', markPx: '0.84' }]
            ]),
            { status: 200 }
          );
        }
        if (body.type === 'clearinghouseState') {
          return new Response(
            JSON.stringify(
              isTestnet
                ? {
                    crossMarginSummary: { accountValue: '1000', totalMarginUsed: '50' },
                    assetPositions: [{ position: { coin: 'ETH', szi: '1', entryPx: '1000', liquidationPx: '100' } }]
                  }
                : {
                    crossMarginSummary: { accountValue: '100', totalMarginUsed: '95' },
                    assetPositions: [{ position: { coin: 'BTC', szi: '1', entryPx: '125000', liquidationPx: '120000' } }]
                  }
            ),
            { status: 200 }
          );
        }
        if (body.type === 'userFillsByTime') {
          if (isTestnet) testnetFillCalls += 1;
          else mainnetFillCalls += 1;
          return new Response(
            JSON.stringify([
              { coin: 'ETH', tid: 1001 },
              { coin: '#420', tid: 1002 }
            ]),
            { status: 200 }
          );
        }
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const evalRes = await evaluateActiveRules(d1, env, undefined, nowMs + 90_000, transports, mockMarketFetch);
    expect(evalRes.triggered).toBeGreaterThanOrEqual(4);

    // Mainnet odds (42), settlement (77), margin health, and fills fired; testnet BTC price did NOT fall back to mainnet 125000
    const mainInbox = await req('GET', '/v1/inbox?deviceId=mkt_main_1', undefined, authMain.accessToken);
    const mainRuleIds = new Set((mainInbox.json.items as any[]).map(i => i.ruleId));
    expect(mainRuleIds.has('m_odds_42')).toBe(true);
    expect(mainRuleIds.has('m_settle_77')).toBe(true);
    expect(mainRuleIds.has('m_margin_main')).toBe(true);
    expect(mainRuleIds.has('m_perp_fill')).toBe(true);
    expect(mainRuleIds.has('m_pred_fill')).toBe(true);

    const testInbox = await req('GET', '/v1/inbox?deviceId=mkt_test_1', undefined, authTest.accessToken);
    const testRuleIds = new Set((testInbox.json.items as any[]).map(i => i.ruleId));
    expect(testInbox.json.items).toHaveLength(2);
    expect(testRuleIds.has('t_perp_fill_dedup')).toBe(true);
    expect(testRuleIds.has('t_pred_fill_dedup')).toBe(true);
    expect(testRuleIds.has('t_perp_btc_no_fallback')).toBe(false);
    expect(testRuleIds.has('t_odds_42_no_fallback')).toBe(false);
    expect(testRuleIds.has('t_settle_77_no_fallback')).toBe(false);
    expect(mainnetFillCalls).toBe(1);
    expect(testnetFillCalls).toBe(1);
  });

  it('polls configured MIDEN_NOTE_TAG_API_URL in cron resolver without overrides to trigger silent NoteTag wakeups', async () => {
    const id = makeIdentity(95);
    const auth = await loginAs(id);
    const dev = makeDeviceE2eeKeyPair();

    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'nt_dev_ios',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: dev.publicKeyB64Url,
        pushToken: VALID_APNS_TOKEN_A
      },
      auth.accessToken
    );

    await req(
      'PUT',
      '/v1/rules/sync',
      {
        rules: [
          {
            id: 'watch_nt_cfg_1',
            kind: 'miden_notetag_wakeup',
            category: 'wallet',
            network: 'mainnet',
            status: 'active',
            params: { prefix: 314, bitLength: 14 },
            cooldownSec: 60,
            updatedAt: nowMs
          }
        ]
      },
      auth.accessToken
    );

    apnsCalls.length = 0;
    const ntEnv = { ...env, MIDEN_NOTE_TAG_API_URL: 'https://notetag-indexer.test' } as typeof env & {
      MIDEN_NOTE_TAG_API_URL?: string;
    };
    const ntFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://notetag-indexer.test/v1/matched-notetags')) {
        return new Response(JSON.stringify({ matchedPrefixes: [314] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const evalRes = await evaluateActiveRules(d1, ntEnv, undefined, nowMs + 100_000, transports, ntFetch);
    expect(evalRes.triggered).toBe(1);
    const silentPush = apnsCalls.find(c => c.body.ruleId === 'watch_nt_cfg_1');
    expect(silentPush?.body.aps?.['content-available']).toBe(1);
    expect(silentPush?.headers['apns-priority']).toBe('5');
  });

  it('sanitizes server routes against the closed allowlist, stripping disallowed query params and rejecting whitespace', () => {
    expect(sanitizeServerRoute(123)).toBe('/alerts');
    expect(sanitizeServerRoute('/me')).toBe('/me');
    expect(sanitizeServerRoute('/settings')).toBe('/settings');
    expect(sanitizeServerRoute('/markets')).toBe('/markets');
    expect(sanitizeServerRoute('/swap?to=MIDEN&alertId=a_1')).toBe('/swap?to=MIDEN&alertId=a_1');
    expect(sanitizeServerRoute('/receive/near-intents/row.99')).toBe('/receive/near-intents/row.99');
    expect(sanitizeServerRoute('/history-details/tx:abc.1')).toBe('/history-details/tx:abc.1');
    expect(sanitizeServerRoute('/history?filter=pending&view=list&alertId=a_1')).toBe(
      '/history?filter=pending&view=list&alertId=a_1'
    );
    expect(sanitizeServerRoute('/token-detail/MIDEN?action=trade&alertId=a_1')).toBe(
      '/token-detail/MIDEN?action=trade&alertId=a_1'
    );
    expect(sanitizeServerRoute('/perps/market/kPEPE?action=trade&side=long&alertId=r3')).toBe(
      '/perps/market/kPEPE?action=trade&side=long&alertId=r3'
    );
    expect(sanitizeServerRoute('/alerts?tab=inbox&tab=rules&redirect=https://evil.example')).toBe('/alerts?tab=inbox');
    expect(sanitizeServerRoute('/alerts?filter=unread')).toBe('/alerts');
    expect(sanitizeServerRoute('/perps/position/ETH?action=close&evil=1')).toBe('/perps/position/ETH?action=close');
    expect(sanitizeServerRoute('/predictions/event/42?action=trade&side=1')).toBe(
      '/predictions/event/42?action=trade&side=1'
    );
    expect(sanitizeServerRoute('/predictions/event/42?side=long')).toBe('/predictions/event/42');
    expect(sanitizeServerRoute('/predictions/position/7?alertId=r6')).toBe('/predictions/position/7?alertId=r6');
    expect(sanitizeServerRoute('/alerts foo')).toBe('/alerts');
    expect(sanitizeServerRoute('/token-detail/MIDEN?action=trade foo')).toBe('/alerts');
    expect(sanitizeServerRoute('/token-detail/MIDEN/')).toBe('/alerts');
    expect(sanitizeServerRoute('/')).toBe('/alerts');
    expect(sanitizeServerRoute('/predictions/event/notanumber')).toBe('/alerts');
    expect(sanitizeServerRoute('/send?amount=100')).toBe('/alerts');
  });

  it('isolates rules per deviceId, updates watch_prs/watch_nt even when updatedAt <= 0, and cleans up only unregistered device rules', async () => {
    const id = makeIdentity(101);
    const auth = await loginAs(id);
    const devAKeys = makeDeviceE2eeKeyPair();
    const devBKeys = makeDeviceE2eeKeyPair();

    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_multi_a',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: devAKeys.publicKeyB64Url,
        pushToken: VALID_APNS_TOKEN_A
      },
      auth.accessToken
    );
    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_multi_b',
        platform: 'android',
        privacyMode: 'private',
        e2eePublicKey: devBKeys.publicKeyB64Url,
        pushToken: VALID_FCM_TOKEN
      },
      auth.accessToken
    );

    // Sync Device A with user rule + watch rules (including legacy updatedAt: 0 fallback)
    const syncA1 = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_multi_a',
        rules: [
          {
            id: 'r_dev_a_1',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
            updatedAt: nowMs
          },
          {
            id: 'watch_prs_mainnet_devA',
            kind: 'prediction_settlement',
            category: 'predictions',
            network: 'mainnet',
            status: 'active',
            params: {
              venue: 'hyperliquid-hip4',
              burnerAddress: '0x1111111111111111111111111111111111111111',
              outcomeIds: [101]
            },
            cooldownSec: 60,
            updatedAt: 0
          },
          {
            id: 'watch_nt_mainnet_devA',
            kind: 'miden_notetag_wakeup',
            category: 'wallet',
            network: 'mainnet',
            status: 'active',
            params: { prefix: 12, bitLength: 14 },
            cooldownSec: 60,
            updatedAt: 0
          }
        ]
      },
      auth.accessToken
    );
    expect(syncA1.status).toBe(200);

    // Sync Device B -> must NOT wipe Device A's rules
    const syncB = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_multi_b',
        rules: [
          {
            id: 'r_dev_b_1',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'ETH', direction: 'above', targetPrice: '5000' },
            updatedAt: nowMs
          },
          {
            id: 'watch_prs_mainnet_devB',
            kind: 'prediction_settlement',
            category: 'predictions',
            network: 'mainnet',
            status: 'active',
            params: {
              venue: 'hyperliquid-hip4',
              burnerAddress: '0x1111111111111111111111111111111111111111',
              outcomeIds: [101]
            },
            cooldownSec: 60,
            updatedAt: 0
          }
        ]
      },
      auth.accessToken
    );
    expect(syncB.status).toBe(200);

    // Advance clock and update Device A watch_prs outcomeIds and watch_nt prefix (even with updatedAt: 0!)
    nowMs += 1000;
    const syncA2 = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_multi_a',
        rules: [
          {
            id: 'r_dev_a_1',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
            updatedAt: nowMs
          },
          {
            id: 'watch_prs_mainnet_devA',
            kind: 'prediction_settlement',
            category: 'predictions',
            network: 'mainnet',
            status: 'active',
            params: {
              venue: 'hyperliquid-hip4',
              burnerAddress: '0x1111111111111111111111111111111111111111',
              outcomeIds: [101, 205]
            },
            cooldownSec: 60,
            updatedAt: 0
          },
          {
            id: 'watch_nt_mainnet_devA',
            kind: 'miden_notetag_wakeup',
            category: 'wallet',
            network: 'mainnet',
            status: 'active',
            params: { prefix: 88, bitLength: 14 },
            cooldownSec: 60,
            updatedAt: 0
          }
        ]
      },
      auth.accessToken
    );
    expect(syncA2.status).toBe(200);

    const prsRow = d1.db
      .prepare('SELECT params_json, updated_at FROM rules WHERE profile_id = ? AND rule_id = ?')
      .get(auth.profileId, 'watch_prs_mainnet_devA') as { params_json: string; updated_at: number };
    expect(JSON.parse(prsRow.params_json).outcomeIds).toEqual([101, 205]);
    expect(prsRow.updated_at).toBe(nowMs);

    const ntRow = d1.db
      .prepare('SELECT params_json FROM rules WHERE profile_id = ? AND rule_id = ?')
      .get(auth.profileId, 'watch_nt_mainnet_devA') as { params_json: string };
    expect(JSON.parse(ntRow.params_json).prefix).toBe(88);

    // Unregister Device A -> deletes ONLY Device A rules while preserving Device B rules
    const delA = await req('DELETE', '/v1/devices/dev_multi_a', undefined, auth.accessToken);
    expect(delA.status).toBe(200);
    const remaining = d1.db
      .prepare('SELECT rule_id FROM rules WHERE profile_id = ? ORDER BY rule_id')
      .all(auth.profileId) as Array<{ rule_id: string }>;
    expect(remaining.map(r => r.rule_id)).toEqual(['r_dev_b_1', 'watch_prs_mainnet_devB']);
  });

  it('isolates unlisted spot symbols so one tenant cannot poison Binance/Kraken batches for BTC/ETH rules', async () => {
    const idA = makeIdentity(102);
    const idB = makeIdentity(103);
    const authA = await loginAs(idA);
    const authB = await loginAs(idB);
    const devA = makeDeviceE2eeKeyPair();
    const devB = makeDeviceE2eeKeyPair();

    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_spot_iso_a',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: devA.publicKeyB64Url,
        pushToken: VALID_APNS_TOKEN_A
      },
      authA.accessToken
    );
    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_spot_iso_b',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: devB.publicKeyB64Url
      },
      authB.accessToken
    );
    await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_spot_iso_a',
        rules: [
          {
            id: 'r_spot_iso_btc',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '90000' },
            updatedAt: nowMs
          }
        ]
      },
      authA.accessToken
    );
    await req(
      'PUT',
      '/v1/rules/sync',
      {
        rules: [
          {
            id: 'r_spot_iso_miden',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'MIDEN', direction: 'above', targetPrice: '2' },
            updatedAt: nowMs
          }
        ]
      },
      authB.accessToken
    );

    let binancePerSymbolBtcCalls = 0;
    const poisonedFetch = (async (input: RequestInfo | URL) => {
      const url = decodeURIComponent(String(input));
      if (url.includes('binance.vision')) {
        if (url.includes('MIDENUSDT') || url.includes('INVALIDSYMUSDT')) {
          return new Response(JSON.stringify({ code: -1121, msg: 'Invalid symbol.' }), { status: 400 });
        }
        if (url.includes('BTCUSDT')) {
          binancePerSymbolBtcCalls += 1;
          return new Response(
            JSON.stringify({ symbol: 'BTCUSDT', lastPrice: '92000', priceChangePercent: '3.2' }),
            { status: 200 }
          );
        }
        return new Response('[]', { status: 200 });
      }
      if (url.includes('api.kraken.com')) {
        // Kraken must NOT rescue BTC here — only Binance per-symbol isolation can trigger r_spot_iso_btc.
        return new Response('service unavailable', { status: 503 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    apnsCalls.length = 0;
    const res1 = await evaluateActiveRules(d1, env, undefined, nowMs + 60_000, transports, poisonedFetch);
    expect(binancePerSymbolBtcCalls).toBe(1);
    expect(res1.triggered).toBe(1);
    expect(apnsCalls.some(c => c.body.ruleId === 'r_spot_iso_btc')).toBe(true);

    // Also verify Kraken per-symbol isolation when Binance returns 451 and Kraken batch returns error: [...]
    await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_spot_iso_a',
        rules: [
          {
            id: 'r_spot_iso_eth',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'ETH', direction: 'above', targetPrice: '3000' },
            updatedAt: nowMs + 70_000
          }
        ]
      },
      authA.accessToken
    );
    await req(
      'PUT',
      '/v1/rules/sync',
      {
        rules: [
          {
            id: 'r_spot_iso_bad',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'INVALIDSYM', direction: 'above', targetPrice: '1' },
            updatedAt: nowMs + 70_000
          }
        ]
      },
      authB.accessToken
    );
    let binance451Calls = 0;
    const krakenPoisonedFetch = (async (input: RequestInfo | URL) => {
      const url = decodeURIComponent(String(input));
      if (url.includes('binance.vision')) {
        binance451Calls += 1;
        return new Response('blocked', { status: 451 });
      }
      if (url.includes('api.kraken.com')) {
        if (url.includes('INVALIDSYMUSD') || url.includes('MIDENUSD')) {
          return new Response(JSON.stringify({ error: ['EQuery:Unknown asset pair'] }), { status: 200 });
        }
        if (url.includes('ETHUSD')) {
          return new Response(
            JSON.stringify({ error: [], result: { XETHZUSD: { c: ['3500', '1'], o: '3200' } } }),
            { status: 200 }
          );
        }
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    apnsCalls.length = 0;
    const res2 = await evaluateActiveRules(d1, env, undefined, nowMs + 120_000, transports, krakenPoisonedFetch);
    expect(binance451Calls).toBe(1);
    expect(res2.triggered).toBe(1);
    expect(apnsCalls.some(c => c.body.ruleId === 'r_spot_iso_eth')).toBe(true);
  });

  it('enforces cross-device rule/burner quotas, generation-guards device delete & dispatch, and reactivates triggered rules', async () => {
    const id = makeIdentity(104);
    const auth1 = await loginAs(id);
    const devA = makeDeviceE2eeKeyPair();
    const devB = makeDeviceE2eeKeyPair();

    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_quota_a',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: devA.publicKeyB64Url,
        pushToken: VALID_APNS_TOKEN_A
      },
      auth1.accessToken
    );
    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_quota_b',
        platform: 'android',
        privacyMode: 'private',
        e2eePublicKey: devB.publicKeyB64Url,
        pushToken: VALID_FCM_TOKEN
      },
      auth1.accessToken
    );

    const makeSpotRule = (idx: number) => ({
      id: `r_q_${idx}`,
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      status: 'active',
      params: { symbol: 'BTC', direction: 'above', targetPrice: String(90000 + idx) },
      updatedAt: nowMs
    });
    const makeFillRule = (idx: number, burnerHex: string) => ({
      id: `r_b_${idx}`,
      kind: 'perps_fill',
      category: 'perps',
      network: 'mainnet',
      status: 'active',
      params: { burnerAddress: burnerHex },
      updatedAt: nowMs
    });

    // Device A syncs 40 rules (including 3 distinct burners)
    const devARules = [
      makeFillRule(1, '0x1111111111111111111111111111111111111111'),
      makeFillRule(2, '0x2222222222222222222222222222222222222222'),
      makeFillRule(3, '0x3333333333333333333333333333333333333333'),
      ...Array.from({ length: 37 }, (_, i) => makeSpotRule(i))
    ];
    expect((await req('PUT', '/v1/rules/sync', { deviceId: 'dev_quota_a', rules: devARules }, auth1.accessToken)).status).toBe(
      200
    );

    // Device B trying 15 rules exceeds 50 across profile -> 400 rule_limit_exceeded
    const devBTooMany = Array.from({ length: 15 }, (_, i) => makeSpotRule(100 + i));
    const overRules = await req('PUT', '/v1/rules/sync', { deviceId: 'dev_quota_b', rules: devBTooMany }, auth1.accessToken);
    expect(overRules.status).toBe(400);
    expect(overRules.json.error).toBe('rule_limit_exceeded');

    // Device B trying 3 additional distinct burners (3 + 3 = 6 > 5) -> 400 burner_limit_exceeded
    const overBurners = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_quota_b',
        rules: [
          makeFillRule(10, '0x4444444444444444444444444444444444444444'),
          makeFillRule(11, '0x5555555555555555555555555555555555555555'),
          makeFillRule(12, '0x6666666666666666666666666666666666666666')
        ]
      },
      auth1.accessToken
    );
    expect(overBurners.status).toBe(400);
    expect(overBurners.json.error).toBe('burner_limit_exceeded');

    // Device B with 10 rules (40 + 10 = 50) & 2 new burners + 1 overlapping (5 total) -> 200 OK
    const withinQuota = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_quota_b',
        rules: [
          makeFillRule(10, '0x1111111111111111111111111111111111111111'),
          makeFillRule(11, '0x4444444444444444444444444444444444444444'),
          makeFillRule(12, '0x5555555555555555555555555555555555555555'),
          ...Array.from({ length: 7 }, (_, i) => makeSpotRule(200 + i))
        ]
      },
      auth1.accessToken
    );
    expect(withinQuota.status).toBe(200);

    // One-shot rule trigger -> reactivate via POST /v1/rules/:ruleId/reactivate
    await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_quota_b',
        rules: [
          {
            id: 'r_oneshot_reactivate',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '90000' },
            cooldownSec: 60,
            updatedAt: nowMs + 100
          }
        ]
      },
      auth1.accessToken
    );
    apnsCalls.length = 0;
    await evaluateActiveRules(d1, env, { spotPrices: { BTC: { price: 95_000 } } }, nowMs + 1000, transports);
    expect(apnsCalls.some(c => c.body.ruleId === 'r_oneshot_reactivate')).toBe(true);
    const triggeredRow = d1.db
      .prepare('SELECT status, armed, last_fired_at FROM rules WHERE profile_id = ? AND rule_id = ?')
      .get(auth1.profileId, 'r_oneshot_reactivate') as { status: string; armed: number; last_fired_at: number | null };
    expect(triggeredRow.status).toBe('triggered');
    expect(triggeredRow.armed).toBe(0);

    // Explicit reactivate endpoint restores status='active', armed=1, last_fired_at=NULL
    const reactRes = await req('POST', '/v1/rules/r_oneshot_reactivate/reactivate', {}, auth1.accessToken);
    expect(reactRes.status).toBe(200);
    const reactRow = d1.db
      .prepare('SELECT status, armed, last_fired_at FROM rules WHERE profile_id = ? AND rule_id = ?')
      .get(auth1.profileId, 'r_oneshot_reactivate') as { status: string; armed: number; last_fired_at: number | null };
    expect(reactRow.status).toBe('active');
    expect(reactRow.armed).toBe(1);
    expect(reactRow.last_fired_at).toBeNull();

    // Delete profile + recreate -> stale auth1 rejected at auth (401), AND a request whose auth
    // already succeeded before profile delete+recreation MUST NOT touch generation-2 rows in batch!
    await req('DELETE', '/v1/profile', undefined, auth1.accessToken);
    const auth2 = await loginAs(id);
    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_quota_a',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: devA.publicKeyB64Url,
        pushToken: VALID_APNS_TOKEN_A
      },
      auth2.accessToken
    );
    await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_quota_a',
        rules: [
          {
            id: 'r_new_gen_survives',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
            updatedAt: nowMs + 5000
          }
        ]
      },
      auth2.accessToken
    );
    const staleAuthRes = await req('DELETE', '/v1/devices/dev_quota_a', undefined, auth1.accessToken);
    expect(staleAuthRes.status).toBe(401);

    // Pause an authenticated generation-2 DELETE /v1/devices/dev_quota_a right before batch() runs,
    // recreate generation-3 (both with dev_quota_a and separately on a no-device profile), then resume.
    let raceInjected = false;
    let auth3Token = '';
    const racyDeleteDb: D1Database = {
      prepare: (sql: string) => d1.prepare(sql),
      dump: () => d1.dump(),
      exec: (q: string) => d1.exec(q),
      withSession: () => d1.withSession(),
      batch: async <T = unknown>(stmts: D1PreparedStatement[]) => {
        if (!raceInjected && stmts.length === 4) {
          raceInjected = true;
          await req('DELETE', '/v1/profile', undefined, auth2.accessToken);
          const auth3 = await loginAs(id);
          auth3Token = auth3.accessToken;
          await req(
            'PUT',
            '/v1/devices',
            {
              deviceId: 'dev_quota_a',
              platform: 'ios',
              privacyMode: 'private',
              e2eePublicKey: devA.publicKeyB64Url,
              pushToken: VALID_APNS_TOKEN_A
            },
            auth3.accessToken
          );
          await req(
            'PUT',
            '/v1/rules/sync',
            {
              deviceId: 'dev_quota_a',
              rules: [
                {
                  id: 'r_gen3_owned_survives',
                  kind: 'spot_price_target',
                  category: 'prices',
                  network: 'mainnet',
                  status: 'active',
                  params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
                  updatedAt: nowMs + 6000
                }
              ]
            },
            auth3.accessToken
          );
        }
        return d1.batch<T>(stmts);
      }
    };
    const racyDeleteRes = await routeRequest(
      new Request('https://alerts.test/v1/devices/dev_quota_a', {
        method: 'DELETE',
        headers: {
          'content-type': 'application/json',
          'cf-connecting-ip': '198.51.100.1',
          authorization: `Bearer ${auth2.accessToken}`
        }
      }),
      { ...env, DB: racyDeleteDb },
      { nowMs: () => nowMs, transports }
    );
    expect(racyDeleteRes.status).toBe(200);
    const gen3OwnedRule = d1.db
      .prepare('SELECT rule_id FROM rules WHERE profile_id = ? AND rule_id = ?')
      .get(auth2.profileId, 'r_gen3_owned_survives') as { rule_id: string } | undefined;
    expect(gen3OwnedRule?.rule_id).toBe('r_gen3_owned_survives');

    // Also exercise the final no-device orphan cleanup predicate across profile recreate race
    const idNoDev = makeIdentity(114);
    const noDev1 = await loginAs(idNoDev);
    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_orphan_race',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: devA.publicKeyB64Url
      },
      noDev1.accessToken
    );
    let noDevRaceInjected = false;
    const noDevRacyDb: D1Database = {
      prepare: (sql: string) => d1.prepare(sql),
      dump: () => d1.dump(),
      exec: (q: string) => d1.exec(q),
      withSession: () => d1.withSession(),
      batch: async <T = unknown>(stmts: D1PreparedStatement[]) => {
        if (!noDevRaceInjected && stmts.length === 4) {
          noDevRaceInjected = true;
          await req('DELETE', '/v1/profile', undefined, noDev1.accessToken);
          const noDev2 = await loginAs(idNoDev);
          await req(
            'PUT',
            '/v1/rules/sync',
            {
              rules: [
                {
                  id: 'r_gen2_nodev_survives',
                  kind: 'spot_price_target',
                  category: 'prices',
                  network: 'mainnet',
                  status: 'active',
                  params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
                  updatedAt: nowMs + 7000
                }
              ]
            },
            noDev2.accessToken
          );
        }
        return d1.batch<T>(stmts);
      }
    };
    await routeRequest(
      new Request('https://alerts.test/v1/devices/dev_orphan_race', {
        method: 'DELETE',
        headers: {
          'content-type': 'application/json',
          'cf-connecting-ip': '198.51.100.1',
          authorization: `Bearer ${noDev1.accessToken}`
        }
      }),
      { ...env, DB: noDevRacyDb },
      { nowMs: () => nowMs, transports }
    );
    const noDevSurviving = d1.db
      .prepare('SELECT rule_id FROM rules WHERE profile_id = ? AND rule_id = ?')
      .get(noDev1.profileId, 'r_gen2_nodev_survives') as { rule_id: string } | undefined;
    expect(noDevSurviving?.rule_id).toBe('r_gen2_nodev_survives');
    expect(auth3Token).toBeTruthy();

    const staleDispatch = await dispatchEventToProfileDevices(
      d1,
      env,
      {
        profileId: auth2.profileId,
        kind: 'price_target',
        category: 'prices',
        severity: 'normal',
        redactedTitle: 'Bread',
        redactedBody: 'Alert',
        detailedTitle: 'Stale',
        detailedBody: 'Should drop',
        route: '/alerts'
      },
      nowMs + 6000,
      transports,
      undefined,
      1
    );
    expect(staleDispatch).toEqual({ eventId: '', deliveredDevices: 0 });
    // Mid-dispatch generation race: entry check sees generation 3, transport mutates profile to generation 4,
    // and SQL inbox_events generation guard must drop the insert and return empty eventId.
    const auth3Snapshot = d1.db
      .prepare('SELECT generation FROM profiles WHERE profile_id = ?')
      .get(auth2.profileId) as { generation: number };
    const midDispatchRes = await dispatchEventToProfileDevices(
      d1,
      env,
      {
        profileId: auth2.profileId,
        kind: 'price_target',
        category: 'prices',
        severity: 'normal',
        redactedTitle: 'Bread',
        redactedBody: 'Alert',
        detailedTitle: 'MidRace',
        detailedBody: 'Must drop inbox insert',
        route: '/alerts'
      },
      nowMs + 7000,
      {
        apns: async (url, init) => {
          await req('DELETE', '/v1/profile', undefined, auth3Token);
          await loginAs(id);
          return transports.apns!(url, init);
        },
        fcm: transports.fcm
      },
      undefined,
      auth3Snapshot.generation
    );
    expect(midDispatchRes).toEqual({ eventId: '', deliveredDevices: 0 });
    const inboxCount = d1.db
      .prepare('SELECT COUNT(*) AS cnt FROM inbox_events WHERE profile_id = ?')
      .get(auth2.profileId) as { cnt: number };
    expect(inboxCount.cnt).toBe(0);
  });

  it('preserves canonical mixed-case Hyperliquid coins (kPEPE) across cron market lookup, rules, and deep links', async () => {
    const id = makeIdentity(105);
    const auth = await loginAs(id);
    const dev = makeDeviceE2eeKeyPair();

    const devAndroid = makeDeviceE2eeKeyPair();
    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_kpepe_1',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: dev.publicKeyB64Url,
        pushToken: VALID_APNS_TOKEN_A
      },
      auth.accessToken
    );
    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_kpepe_and',
        platform: 'android',
        privacyMode: 'private',
        e2eePublicKey: devAndroid.publicKeyB64Url,
        pushToken: VALID_FCM_TOKEN
      },
      auth.accessToken
    );

    await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_kpepe_1',
        rules: [
          {
            id: 'r_kpepe_px',
            kind: 'perps_price_target',
            category: 'perps',
            network: 'mainnet',
            status: 'active',
            params: { coin: 'kPEPE', direction: 'above', targetPrice: '0.02', priceBasis: 'mark' },
            updatedAt: nowMs
          },
          {
            id: 'r_kpepe_margin',
            kind: 'perps_margin_health',
            category: 'perps',
            network: 'mainnet',
            status: 'active',
            params: { burnerAddress: '0x1111111111111111111111111111111111111111' },
            updatedAt: nowMs
          },
          {
            id: 'r_kpepe_fill',
            kind: 'perps_fill',
            category: 'perps',
            network: 'mainnet',
            status: 'active',
            params: { burnerAddress: '0x1111111111111111111111111111111111111111' },
            updatedAt: nowMs
          }
        ]
      },
      auth.accessToken
    );

    const hlFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
      if (body.type === 'metaAndAssetCtxs') {
        return new Response(
          JSON.stringify([{ universe: [{ name: 'kPEPE' }] }, [{ markPx: '0.025', prevDayPx: '0.02' }]]),
          { status: 200 }
        );
      }
      if (body.type === 'clearinghouseState') {
        return new Response(
          JSON.stringify({
            assetPositions: [{ position: { coin: 'kPEPE', szi: '1000', entryPx: '0.021', liquidationPx: '0.024' } }]
          }),
          { status: 200 }
        );
      }
      if (body.type === 'userFillsByTime') {
        return new Response(JSON.stringify([{ coin: 'kPEPE', tid: 777 }]), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    apnsCalls.length = 0;
    const evalRes = await evaluateActiveRules(d1, env, undefined, nowMs + 60_000, transports, hlFetch);
    expect(evalRes.triggered).toBe(3);

    const inbox = await req('GET', '/v1/inbox?deviceId=dev_kpepe_1', undefined, auth.accessToken);
    const items = inbox.json.items as Array<{
      ruleId?: string;
      route: string;
      e2eeEnvelope?: string;
      id: string;
    }>;
    expect(items).toHaveLength(3);
    const routes = new Map(items.map(item => [item.ruleId, item.route]));
    expect(routes.get('r_kpepe_px')).toBe('/perps/market/kPEPE?action=trade&alertId=r_kpepe_px');
    expect(routes.get('r_kpepe_margin')).toBe('/perps/position/kPEPE?action=add-margin');
    expect(routes.get('r_kpepe_fill')).toBe('/perps/market/kPEPE');

    const marginBurner = '0x1111111111111111111111111111111111111111';
    const marginItem = items.find(item => item.ruleId === 'r_kpepe_margin');
    expect(marginItem?.route).not.toContain(marginBurner);
    const marginDetail = decryptAlertPayloadEnvelope(marginItem!.e2eeEnvelope!, dev.privateKeyBytes, {
      profileId: auth.profileId,
      deviceId: 'dev_kpepe_1',
      eventId: marginItem!.id
    });
    expect(marginDetail.burnerAddress).toBe(marginBurner);
    expect(marginDetail.route).toBe('/perps/position/kPEPE?action=add-margin');
    expect(`${marginDetail.route} ${marginDetail.detailedTitle} ${marginDetail.detailedBody}`).not.toContain(marginBurner);

    const marginApns = apnsCalls.find(call => call.body.ruleId === 'r_kpepe_margin');
    expect(marginApns).toBeDefined();
    expect(JSON.stringify(marginApns!.body)).not.toContain(marginBurner);
    const marginFcm = fcmCalls
      .filter(call => call.url.includes('messages:send'))
      .map(call => JSON.parse(call.body!) as { message: { data: Record<string, string> } })
      .find(message => message.message.data.ruleId === 'r_kpepe_margin');
    expect(marginFcm).toBeDefined();
    expect(JSON.stringify(marginFcm!.message.data)).not.toContain(marginBurner);
  });

  it('migrates legacy ownerless rules atomically on first device sync and rejects concurrent or stale-timestamp quota/device races', async () => {
    const id = makeIdentity(115);
    const auth = await loginAs(id);
    const devA = makeDeviceE2eeKeyPair();
    const devB = makeDeviceE2eeKeyPair();

    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_mig_a',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: devA.publicKeyB64Url
      },
      auth.accessToken
    );
    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_mig_b',
        platform: 'android',
        privacyMode: 'private',
        e2eePublicKey: devB.publicKeyB64Url
      },
      auth.accessToken
    );

    // Seed sibling device B rule that must remain completely untouched
    const syncBRes = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_mig_b',
        rules: [
          {
            id: 'r_sibling_b',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'ETH', direction: 'above', targetPrice: '4000' },
            updatedAt: nowMs
          }
        ]
      },
      auth.accessToken
    );
    expect(syncBRes.status).toBe(200);

    // Seed 26 legacy ownerless rules (25 ordinary + 1 unscoped watch) without deviceId
    const legacyRules = [
      {
        id: 'r_leg_same_ts',
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        status: 'active',
        params: { symbol: 'BTC', direction: 'above', targetPrice: '85000' },
        updatedAt: nowMs
      },
      {
        id: 'r_leg_update',
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        status: 'active',
        params: { symbol: 'SOL', direction: 'above', targetPrice: '150' },
        updatedAt: nowMs
      },
      {
        id: 'r_leg_delete',
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        status: 'active',
        params: { symbol: 'AVAX', direction: 'above', targetPrice: '40' },
        updatedAt: nowMs
      },
      ...Array.from({ length: 22 }, (_, i) => ({
        id: `r_leg_pad_${i}`,
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        status: 'active',
        params: { symbol: 'BTC', direction: 'above', targetPrice: String(90000 + i) },
        updatedAt: nowMs
      })),
      {
        id: 'watch_prs_mainnet',
        kind: 'prediction_settlement',
        category: 'predictions',
        network: 'mainnet',
        status: 'active',
        params: { burnerAddress: '0x1111111111111111111111111111111111111111', outcomeIds: [1] },
        updatedAt: nowMs
      }
    ];
    const legRes = await req('PUT', '/v1/rules/sync', { rules: legacyRules }, auth.accessToken);
    expect(legRes.status).toBe(200);

    // Mark r_leg_same_ts triggered remotely before device-scoped upgrade
    d1.db
      .prepare("UPDATE rules SET status = 'triggered', armed = 0, snoozed_until = ? WHERE profile_id = ? AND rule_id = 'r_leg_same_ts'")
      .run(nowMs + 60_000, auth.profileId);

    // First device-scoped sync: 24 retained ordinary + 24 new = 49 + 1 sibling = 50 rules at quota boundary!
    // Must not double-count legacy rows, must adopt r_leg_same_ts at same updatedAt, update r_leg_update,
    // and delete r_leg_delete + legacy watch_prs_mainnet!
    const scopedUpgradeRes = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_mig_a',
        rules: [
          {
            id: 'r_leg_same_ts',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '85000' },
            updatedAt: nowMs
          },
          {
            id: 'r_leg_update',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'SOL', direction: 'above', targetPrice: '210' },
            updatedAt: nowMs + 100
          },
          ...Array.from({ length: 22 }, (_, i) => ({
            id: `r_leg_pad_${i}`,
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'BTC', direction: 'above', targetPrice: String(90000 + i) },
            updatedAt: nowMs
          })),
          ...Array.from({ length: 24 }, (_, i) => ({
            id: `r_extra_a_${i}`,
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'BTC', direction: 'above', targetPrice: String(95000 + i) },
            updatedAt: nowMs + 100
          })),
          {
            id: 'watch_prs_mainnet_d1234567890',
            kind: 'prediction_settlement',
            category: 'predictions',
            network: 'mainnet',
            status: 'active',
            params: { burnerAddress: '0x1111111111111111111111111111111111111111', outcomeIds: [1] },
            updatedAt: nowMs + 100
          }
        ]
      },
      auth.accessToken
    );
    expect(scopedUpgradeRes.status).toBe(200);

    const rowsAfterMig = d1.db
      .prepare('SELECT rule_id, owner_device_id, status, armed, params_json FROM rules WHERE profile_id = ?')
      .all(auth.profileId) as Array<{
      rule_id: string;
      owner_device_id: string | null;
      status: string;
      armed: number;
      params_json: string;
    }>;
    const byId = new Map(rowsAfterMig.map(r => [r.rule_id, r]));
    expect(byId.size).toBe(50);
    expect(byId.get('r_leg_same_ts')?.owner_device_id).toBe('dev_mig_a');
    expect(byId.get('r_leg_same_ts')?.status).toBe('triggered');
    expect(byId.get('r_leg_same_ts')?.armed).toBe(0);
    expect(JSON.parse(byId.get('r_leg_update')!.params_json).targetPrice).toBe('210');
    expect(byId.get('r_leg_update')?.owner_device_id).toBe('dev_mig_a');
    expect(byId.has('r_leg_delete')).toBe(false);
    expect(byId.has('watch_prs_mainnet')).toBe(false);
    expect(byId.get('watch_prs_mainnet_d1234567890')?.owner_device_id).toBe('dev_mig_a');
    expect(byId.get('r_sibling_b')?.owner_device_id).toBe('dev_mig_b');

    // Valid 5-to-5 burner replacement across retained rule IDs (must succeed at cap!)
    const burners = [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222',
      '0x3333333333333333333333333333333333333333',
      '0x4444444444444444444444444444444444444444',
      '0x5555555555555555555555555555555555555555',
      '0x6666666666666666666666666666666666666666'
    ];
    const seed5Burners = burners.slice(0, 5).map((b, i) => ({
      id: `r_burn_${i}`,
      kind: 'perps_fill',
      category: 'perps',
      network: 'mainnet',
      status: 'active',
      params: { burnerAddress: b },
      updatedAt: nowMs + 1000
    }));
    const b5Res = await req('PUT', '/v1/rules/sync', { deviceId: 'dev_mig_a', rules: seed5Burners }, auth.accessToken);
    expect(b5Res.status).toBe(200);

    // Move first rule off burner[0] to burner[5] while retaining remaining 4 rules -> final distinct count is 5
    const replace5To5 = [
      { ...seed5Burners[0]!, params: { burnerAddress: burners[5]! }, updatedAt: nowMs + 2000 },
      ...seed5Burners.slice(1)
    ];
    const r5Res = await req('PUT', '/v1/rules/sync', { deviceId: 'dev_mig_a', rules: replace5To5 }, auth.accessToken);
    expect(r5Res.status).toBe(200);

    // Stale-timestamp ON CONFLICT no-op retains old burner[5] alongside incoming new burner[0] -> 6 burners -> must roll back!
    const staleBurnerRes = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_mig_a',
        rules: [
          { ...replace5To5[0]!, params: { burnerAddress: burners[0]! }, updatedAt: nowMs + 1500 }, // stale < nowMs + 2000!
          ...replace5To5.slice(1),
          {
            id: 'r_burn_6_stale_overflow',
            kind: 'perps_fill',
            category: 'perps',
            network: 'mainnet',
            status: 'active',
            params: { burnerAddress: burners[0]! },
            updatedAt: nowMs + 3000
          }
        ]
      },
      auth.accessToken
    );
    expect(staleBurnerRes.status).toBe(400);
    expect(staleBurnerRes.json.error).toBe('burner_limit_exceeded');
    const ruleCountAfterRollback = d1.db
      .prepare('SELECT COUNT(*) AS cnt FROM rules WHERE profile_id = ?')
      .get(auth.profileId) as { cnt: number };
    expect(ruleCountAfterRollback.cnt).toBe(6); // r_sibling_b + 5 burner rules

    // Concurrent sync quota race & concurrent DELETE /v1/devices/:id race (injected before batch)
    let ruleRaceFired = false;
    const racyRuleSyncDb: D1Database = {
      prepare: (sql: string) => d1.prepare(sql),
      dump: () => d1.dump(),
      exec: (q: string) => d1.exec(q),
      withSession: () => d1.withSession(),
      batch: async <T = unknown>(stmts: D1PreparedStatement[]) => {
        if (!ruleRaceFired && stmts.length > 5) {
          ruleRaceFired = true;
          const bRules = Array.from({ length: 26 }, (_, i) => ({
            id: `r_race_b_${i}`,
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'ETH', direction: 'above', targetPrice: String(3000 + i) },
            updatedAt: nowMs + 4000
          }));
          const bRes = await req('PUT', '/v1/rules/sync', { deviceId: 'dev_mig_b', rules: bRules }, auth.accessToken);
          expect(bRes.status).toBe(200);
        }
        return d1.batch<T>(stmts);
      }
    };
    const aRules25 = Array.from({ length: 25 }, (_, i) => ({
      id: `r_race_a_${i}`,
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      status: 'active',
      params: { symbol: 'BTC', direction: 'above', targetPrice: String(80000 + i) },
      updatedAt: nowMs + 4000
    }));
    const raceOverflow = await routeRequest(
      new Request('https://alerts.test/v1/rules/sync', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'cf-connecting-ip': '198.51.100.1',
          authorization: `Bearer ${auth.accessToken}`
        },
        body: JSON.stringify({ deviceId: 'dev_mig_a', rules: aRules25 })
      }),
      { ...env, DB: racyRuleSyncDb },
      { nowMs: () => nowMs, transports }
    );
    expect(raceOverflow.status).toBe(400);
    expect(((await raceOverflow.json()) as { error: string }).error).toBe('rule_limit_exceeded');
    const aRaceRows = d1.db
      .prepare("SELECT COUNT(*) AS cnt FROM rules WHERE profile_id = ? AND rule_id LIKE 'r_race_a_%'")
      .get(auth.profileId) as { cnt: number };
    expect(aRaceRows.cnt).toBe(0);

    // Concurrent DELETE /v1/devices/dev_mig_a right before sync batch executes -> must fail invalid_device_id with 0 orphaned rules
    // Also verify zero racy pre-batch SELECT device_id/otherBucketRows queries run outside batch() and malformed JSON doesn't break burner count.
    d1.db
      .prepare(
        "INSERT INTO rules (profile_id, rule_id, kind, category, network, owner_device_id, status, params_json, cooldown_sec, armed, created_at, updated_at) VALUES (?, 'r_malformed_json', 'spot_price_target', 'prices', 'mainnet', 'dev_mig_b', 'active', '{not-json', 300, 1, ?, ?)"
      )
      .run(auth.profileId, nowMs, nowMs);
    const preparedSyncQueries: string[] = [];
    let delBeforeSyncFired = false;
    const deleteRaceDb: D1Database = {
      prepare: (sql: string) => {
        preparedSyncQueries.push(sql);
        return d1.prepare(sql);
      },
      dump: () => d1.dump(),
      exec: (q: string) => d1.exec(q),
      withSession: () => d1.withSession(),
      batch: async <T = unknown>(stmts: D1PreparedStatement[]) => {
        if (!delBeforeSyncFired) {
          delBeforeSyncFired = true;
          const delRes = await req('DELETE', '/v1/devices/dev_mig_a', undefined, auth.accessToken);
          expect(delRes.status).toBe(200);
        }
        return d1.batch<T>(stmts);
      }
    };
    const orphanSyncRes = await routeRequest(
      new Request('https://alerts.test/v1/rules/sync', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'cf-connecting-ip': '198.51.100.1',
          authorization: `Bearer ${auth.accessToken}`
        },
        body: JSON.stringify({
          deviceId: 'dev_mig_a',
          rules: [
            {
              id: 'r_should_not_orphan',
              kind: 'spot_price_target',
              category: 'prices',
              network: 'mainnet',
              status: 'active',
              params: { symbol: 'BTC', direction: 'above', targetPrice: '99000' },
              updatedAt: nowMs + 5000
            }
          ]
        })
      }),
      { ...env, DB: deleteRaceDb },
      { nowMs: () => nowMs, transports }
    );
    expect(orphanSyncRes.status).toBe(400);
    expect(((await orphanSyncRes.json()) as { error: string }).error).toBe('invalid_device_id');
    expect(preparedSyncQueries.some(q => q.includes('SELECT device_id FROM devices'))).toBe(false);
    const orphanCount = d1.db
      .prepare("SELECT COUNT(*) AS cnt FROM rules WHERE profile_id = ? AND owner_device_id = 'dev_mig_a'")
      .get(auth.profileId) as { cnt: number };
    expect(orphanCount.cnt).toBe(0);
  });

  it('isolates in-flight cron evaluation from recreated profile generations, gates provider errors, and bounds/resumes across lease expiry', async () => {
    const id = makeIdentity(116);
    const auth1 = await loginAs(id);
    const dev = makeDeviceE2eeKeyPair();
    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_cron_race',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: dev.publicKeyB64Url,
        pushToken: VALID_APNS_TOKEN_A
      },
      auth1.accessToken
    );
    await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_cron_race',
        rules: [
          {
            id: 'r_cron_race_fire',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            status: 'active',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '80000' },
            updatedAt: nowMs
          },
          {
            id: 'r_cron_race_fill',
            kind: 'perps_fill',
            category: 'perps',
            network: 'mainnet',
            status: 'active',
            params: { burnerAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
            updatedAt: nowMs
          }
        ]
      },
      auth1.accessToken
    );

    // Pause during resolveCronMarketData -> delete profile & recreate with identical device_id & rule_ids -> resume
    let recreatedDuringFetch = false;
    const cronRaceFetch = (async (input: RequestInfo | URL) => {
      const url = decodeURIComponent(String(input));
      if (!recreatedDuringFetch) {
        recreatedDuringFetch = true;
        await req('DELETE', '/v1/profile', undefined, auth1.accessToken);
        const auth2 = await loginAs(id);
        await req(
          'PUT',
          '/v1/devices',
          {
            deviceId: 'dev_cron_race',
            platform: 'ios',
            privacyMode: 'private',
            e2eePublicKey: dev.publicKeyB64Url,
            pushToken: VALID_APNS_TOKEN_A
          },
          auth2.accessToken
        );
        await req(
          'PUT',
          '/v1/rules/sync',
          {
            deviceId: 'dev_cron_race',
            rules: [
              {
                id: 'r_cron_race_fire',
                kind: 'spot_price_target',
                category: 'prices',
                network: 'mainnet',
                status: 'active',
                params: { symbol: 'BTC', direction: 'above', targetPrice: '80000' },
                updatedAt: nowMs + 1000
              },
              {
                id: 'r_cron_race_fill',
                kind: 'perps_fill',
                category: 'perps',
                network: 'mainnet',
                status: 'active',
                params: { burnerAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
                updatedAt: nowMs + 1000
              }
            ]
          },
          auth2.accessToken
        );
      }
      if (url.includes('binance.vision')) {
        return new Response(
          JSON.stringify([{ symbol: 'BTCUSDT', lastPrice: '95000', priceChangePercent: '2.0' }]),
          { status: 200 }
        );
      }
      if (url.includes('hyperliquid')) {
        return new Response(JSON.stringify([{ coin: 'ETH', tid: 901 }]), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    apnsCalls.length = 0;
    const raceEval = await evaluateActiveRules(d1, env, undefined, nowMs + 10_000, transports, cronRaceFetch);
    expect(raceEval.triggered).toBe(0);
    expect(apnsCalls).toHaveLength(0);
    const inboxRows = d1.db.prepare('SELECT COUNT(*) AS cnt FROM inbox_events WHERE profile_id = ?').get(auth1.profileId) as {
      cnt: number;
    };
    expect(inboxRows.cnt).toBe(0);
    const deliveryRows = d1.db.prepare('SELECT COUNT(*) AS cnt FROM deliveries WHERE profile_id = ?').get(auth1.profileId) as {
      cnt: number;
    };
    expect(deliveryRows.cnt).toBe(0);
    const gen2Rule = d1.db
      .prepare("SELECT status, armed, last_fired_at FROM rules WHERE profile_id = ? AND rule_id = 'r_cron_race_fire'")
      .get(auth1.profileId) as { status: string; armed: number; last_fired_at: number | null };
    expect(gen2Rule).toEqual({ status: 'active', armed: 1, last_fired_at: null });

    // Provider-wide failure gating: Binance 500 + Kraken EAPI:Rate limit exceeded must NOT fan out per symbol
    let providerCalls = 0;
    const providerWideFailFetch = (async (input: RequestInfo | URL) => {
      providerCalls += 1;
      const url = String(input);
      if (url.includes('binance.vision')) return new Response('err', { status: 500 });
      if (url.includes('api.kraken.com')) {
        return new Response(JSON.stringify({ error: ['EAPI:Rate limit exceeded'] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const multiSymRules: any[] = [
      {
        profile_id: auth1.profileId,
        rule_id: 's1',
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        owner_device_id: null,
        status: 'active',
        params_json: '{"symbol":"BTC"}',
        cooldown_sec: 60,
        expires_at: null,
        snoozed_until: null,
        armed: 1,
        last_fired_at: null,
        created_at: nowMs,
        updated_at: nowMs
      },
      {
        profile_id: auth1.profileId,
        rule_id: 's2',
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        owner_device_id: null,
        status: 'active',
        params_json: '{"symbol":"ETH"}',
        cooldown_sec: 60,
        expires_at: null,
        snoozed_until: null,
        armed: 1,
        last_fired_at: null,
        created_at: nowMs,
        updated_at: nowMs
      },
      {
        profile_id: auth1.profileId,
        rule_id: 's3',
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        owner_device_id: null,
        status: 'active',
        params_json: '{"symbol":"SOL"}',
        cooldown_sec: 60,
        expires_at: null,
        snoozed_until: null,
        armed: 1,
        last_fired_at: null,
        created_at: nowMs,
        updated_at: nowMs
      }
    ];
    await resolveCronMarketData(multiSymRules, providerWideFailFetch, env, nowMs);
    expect(providerCalls).toBe(2); // Exactly 1 Binance batch + 1 Kraken batch, zero per-symbol fan-out

    // Lease fence + resumable cursor: slow multi-symbol spot fallback halts when lease superseded, saves progress,
    // and next tick resumes to evaluate later rules rather than repeating/starving at prefix
    const idCursor = makeIdentity(117);
    const authCursor = await loginAs(idCursor);
    const devCurRes = await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_cursor_1',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: dev.publicKeyB64Url,
        pushToken: VALID_APNS_TOKEN_B
      },
      authCursor.accessToken
    );
    expect(devCurRes.status).toBe(200);
    // Clean prior profile so only authCursor rules exist, then simulate 505 rules across 2 pages where page 1 hits lease loss
    d1.db.prepare('DELETE FROM rules WHERE profile_id != ?').run(authCursor.profileId);
    for (let i = 0; i < 502; i++) {
      d1.db
        .prepare(
          "INSERT INTO rules (profile_id, rule_id, kind, category, network, status, params_json, cooldown_sec, armed, created_at, updated_at) VALUES (?, ?, 'spot_price_target', 'prices', 'mainnet', 'active', ?, 60, 1, ?, ?)"
        )
        .run(
          authCursor.profileId,
          `r_cur_${String(i).padStart(4, '0')}`,
          i === 501
            ? '{"symbol":"BTC","direction":"above","targetPrice":"50000"}'
            : '{"symbol":"BTC","direction":"above","targetPrice":"9999999"}',
          nowMs,
          nowMs
        );
    }
    let pageCalls = 0;
    const fencingFetch = (async () => {
      pageCalls += 1;
      if (pageCalls === 2) {
        // Supersede cron lease right as page 2 market I/O runs
        d1.db
          .prepare("UPDATE cron_locks SET lease_token = 'other_worker', locked_until = ? WHERE lock_name = 'evaluator'")
          .run(nowMs + 120_000);
      }
      return new Response(
        JSON.stringify([{ symbol: 'BTCUSDT', lastPrice: '90000', priceChangePercent: '1.0' }]),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    // Seed an expired inbox_events row to prove retention sweeps are also skipped when lease is lost
    d1.db
      .prepare(
        "INSERT INTO inbox_events (event_id, profile_id, kind, category, severity, redacted_title, redacted_body, route, created_at, expires_at) VALUES ('evt_fenced_sweep', ?, 'price_target', 'prices', 'normal', 'Bread', 'Body', '/alerts', ?, ?)"
      )
      .run(authCursor.profileId, nowMs, nowMs + 10_000);
    apnsCalls.length = 0;
    const fencedRun = await evaluateActiveRules(d1, env, undefined, nowMs + 20_000, transports, fencingFetch);
    // Page 2 saw invalid lease after fetch -> did not fire r_cur_0501, skipped sweeps, and saved progress after page 1
    expect(fencedRun.triggered).toBe(0);
    expect(apnsCalls).toHaveLength(0);
    expect(d1.db.prepare("SELECT event_id FROM inbox_events WHERE event_id = 'evt_fenced_sweep'").get()).toEqual({
      event_id: 'evt_fenced_sweep'
    });
    const progressRow = d1.db.prepare("SELECT cursor_rule_id FROM cron_progress WHERE job_name = 'evaluator'").get() as
      | { cursor_rule_id: string | null }
      | undefined;
    expect(progressRow?.cursor_rule_id).toBe('r_cur_0499');

    // Expire held lock -> next tick starts right from saved cursor, triggers r_cur_0501 in 1 page, sweeps expired row, and clears cursor!
    const resumedRun = await evaluateActiveRules(
      d1,
      env,
      undefined,
      nowMs + 130_000,
      transports,
      (async () =>
        new Response(
          JSON.stringify([{ symbol: 'BTCUSDT', lastPrice: '90000', priceChangePercent: '1.0' }]),
          { status: 200 }
        )) as unknown as typeof fetch
    );
    expect(resumedRun.evaluated).toBe(2); // r_cur_0500 & r_cur_0501 only!
    expect(resumedRun.triggered).toBe(1);
    expect(d1.db.prepare("SELECT * FROM inbox_events WHERE event_id = 'evt_fenced_sweep'").get()).toBeUndefined();
    expect(d1.db.prepare("SELECT * FROM cron_progress WHERE job_name = 'evaluator'").get()).toBeUndefined();

    // Also cover all remaining rule kinds, expiry, rearm, and margin delivery recovery across generation recreation!
    await req('DELETE', '/v1/profile', undefined, auth1.accessToken);
    const authAll1 = await loginAs(id);
    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_cron_race',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: dev.publicKeyB64Url,
        pushToken: VALID_APNS_TOKEN_A
      },
      authAll1.accessToken
    );
    const seedAllKinds = (profileId: string, t: number) => {
      const insertRule = (
        idStr: string,
        kind: string,
        category: string,
        paramsObj: Record<string, unknown>,
        opts: { armed?: number; expiresAt?: number | null } = {}
      ) => {
        d1.db
          .prepare(
            "INSERT OR REPLACE INTO rules (profile_id, rule_id, kind, category, network, owner_device_id, status, params_json, cooldown_sec, expires_at, armed, created_at, updated_at) VALUES (?, ?, ?, ?, 'mainnet', 'dev_cron_race', 'active', ?, 60, ?, ?, ?, ?)"
          )
          .run(profileId, idStr, kind, category, JSON.stringify(paramsObj), opts.expiresAt ?? null, opts.armed ?? 1, t, t);
      };
      insertRule('ak_exp_oc', 'one_click_settlement', 'wallet', { depositAddress: 'near_exp_1' }, { expiresAt: t - 1 });
      insertRule('ak_exp_sp', 'spot_price_target', 'prices', { symbol: 'BTC', direction: 'above', targetPrice: '80000' }, { expiresAt: t - 1 });
      insertRule('ak_oc', 'one_click_settlement', 'wallet', { depositAddress: 'near_ok_1' });
      insertRule('ak_nt', 'miden_notetag_wakeup', 'wallet', { prefix: 7 });
      insertRule('ak_sp_rearm', 'spot_price_target', 'prices', { symbol: 'BTC', direction: 'above', targetPrice: '200000', repeat: true }, { armed: 0 });
      insertRule('ak_sp_fire', 'spot_price_target', 'prices', { symbol: 'BTC', direction: 'above', targetPrice: '80000' });
      insertRule('ak_sp_pct', 'spot_pct_move_24h', 'prices', { symbol: 'BTC', direction: 'up', thresholdPct: '5' });
      insertRule('ak_pp_fire', 'perps_price_target', 'perps', { coin: 'ETH', direction: 'above', targetPrice: '2000' });
      insertRule('ak_pp_rearm', 'perps_price_target', 'perps', { coin: 'ETH', direction: 'above', targetPrice: '9000', repeat: true }, { armed: 0 });
      insertRule('ak_pp_pct', 'perps_pct_move_24h', 'perps', { coin: 'ETH', direction: 'up', thresholdPct: '5' });
      insertRule('ak_pm_urg', 'perps_margin_health', 'perps', { burnerAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
      insertRule('ak_pm_rec', 'perps_margin_health', 'perps', { burnerAddress: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
      insertRule('ak_po_fire', 'prediction_odds_target', 'predictions', { outcomeId: 41, side: 0, direction: 'above', targetProbability: '50' });
      insertRule('ak_po_rearm', 'prediction_odds_target', 'predictions', { outcomeId: 41, side: 0, direction: 'above', targetProbability: '95', repeat: true }, { armed: 0 });
      insertRule('ak_perp_fill', 'perps_fill', 'perps', { burnerAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
      insertRule('ak_pf', 'prediction_fill', 'predictions', { burnerAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
      insertRule('ak_ps', 'prediction_settlement', 'predictions', { outcomeIds: [42] });
    };
    const recoveredMarginKey = `${authAll1.profileId}:mainnet:margin:0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:SOL`;
    const seedRuleState = (t: number) => {
      seedAllKinds(authAll1.profileId, t);
      d1.db
        .prepare(
          "INSERT OR REPLACE INTO deliveries (delivery_key, profile_id, rule_id, severity, delivered_at, expires_at) VALUES (?, ?, 'ak_pm_rec', 'caution', ?, ?)"
        )
        .run(recoveredMarginKey, authAll1.profileId, nowMs, nowMs + 100_000);
    };
    seedRuleState(nowMs + 100);

    const envAllKinds: Env = {
      ...env,
      ONE_CLICK_API_URL: 'https://oneclick.invalid',
      MIDEN_NOTE_TAG_API_URL: 'https://miden.invalid'
    };
    const allKindsEndpointFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'oneclick.invalid') {
        const terminal = url.searchParams.get('depositAddress') === 'near_ok_1';
        return Response.json({ status: terminal ? 'SUCCESS' : 'PROCESSING' });
      }
      if (url.hostname === 'miden.invalid') {
        return new Response(JSON.stringify({ matchedPrefixes: [7] }), { status: 200 });
      }
      if (url.hostname.endsWith('binance.vision')) {
        return new Response(JSON.stringify([{ symbol: 'BTCUSDT', lastPrice: '95000', priceChangePercent: '10.0' }]), { status: 200 });
      }
      if (url.hostname.includes('hyperliquid')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string; user?: string };
        if (body.type === 'spotMetaAndAssetCtxs') {
          return new Response(JSON.stringify([{ tokens: [{ index: 1, name: '+410' }, { index: 0, name: 'USDC' }], universe: [{ tokens: [1, 0], index: 0 }] }, [{ midPx: '0.65' }]]), { status: 200 });
        }
        if (body.type === 'outcomeMeta') {
          return new Response(
            JSON.stringify({
              outcomes: [
                { outcome: 41, name: 'Test', description: 'Outcome', sideSpecs: [{ name: 'Yes' }, { name: 'No' }] },
                { outcome: 42 }
              ],
              questions: [{ settledNamedOutcomes: [42] }]
            }),
            { status: 200 }
          );
        }
        if (body.type === 'metaAndAssetCtxs') {
          return Response.json([
            { universe: [{ name: 'ETH' }, { name: 'SOL' }] },
            [{ markPx: '3000', prevDayPx: '2500' }, { markPx: '100' }]
          ]);
        }
        if (body.type === 'clearinghouseState') {
          if (body.user?.startsWith('0xaaaa')) {
            return new Response(JSON.stringify({ assetPositions: [{ position: { coin: 'ETH', szi: '1', entryPx: '3000', liquidationPx: '2950' } }] }), { status: 200 });
          }
          return new Response(JSON.stringify({ assetPositions: [{ position: { coin: 'SOL', szi: '1', entryPx: '100', liquidationPx: '50' } }] }), { status: 200 });
        }
        if (body.type === 'userFillsByTime') {
          return new Response(JSON.stringify([{ coin: '#410', tid: 808 }, { coin: 'ETH', tid: 809 }]), { status: 200 });
        }
        if (body.type === 'userRole') {
          return new Response(JSON.stringify({ role: 'user' }), { status: 200 });
        }
      }
      return new Response('{}', { status: 200 });
    };

    const inboxRuleIds = () =>
      d1.db
        .prepare('SELECT rule_id FROM inbox_events WHERE profile_id = ? ORDER BY rule_id')
        .all(authAll1.profileId)
        .map(row => row.rule_id);
    const ruleState = (ruleId: string) =>
      d1.db.prepare('SELECT status, armed FROM rules WHERE profile_id = ? AND rule_id = ?').get(authAll1.profileId, ruleId);

    apnsCalls.length = 0;
    const positiveControl = await evaluateActiveRules(d1, envAllKinds, undefined, nowMs + 10_000, transports, allKindsEndpointFetch);
    const firingRules = [
      'ak_nt', 'ak_oc', 'ak_perp_fill', 'ak_pf', 'ak_pm_urg', 'ak_po_fire',
      'ak_pp_fire', 'ak_pp_pct', 'ak_ps', 'ak_sp_fire', 'ak_sp_pct'
    ];
    expect(inboxRuleIds()).toEqual(firingRules);
    expect(positiveControl.triggered).toBe(firingRules.length);
    expect(positiveControl.hardDeleted).toBe(2);
    expect(ruleState('ak_exp_oc')).toBeUndefined();
    expect(ruleState('ak_oc')).toBeUndefined();
    expect(ruleState('ak_exp_sp')).toMatchObject({ status: 'expired' });
    for (const ruleId of ['ak_sp_rearm', 'ak_pp_rearm', 'ak_po_rearm']) {
      expect(ruleState(ruleId)).toMatchObject({ armed: 1 });
    }
    expect(d1.db.prepare('SELECT 1 FROM deliveries WHERE delivery_key = ?').get(recoveredMarginKey)).toBeUndefined();

    d1.db.prepare('DELETE FROM inbox_events WHERE profile_id = ?').run(authAll1.profileId);
    d1.db.prepare('DELETE FROM deliveries WHERE profile_id = ?').run(authAll1.profileId);
    seedRuleState(nowMs + 100);

    let recreation: Promise<void> | undefined;
    const recreateProfile = async () => {
      await req('DELETE', '/v1/profile', undefined, authAll1.accessToken);
      const authAll2 = await loginAs(id);
      await req(
        'PUT',
        '/v1/devices',
        {
          deviceId: 'dev_cron_race',
          platform: 'ios',
          privacyMode: 'private',
          e2eePublicKey: dev.publicKeyB64Url,
          pushToken: VALID_APNS_TOKEN_A
        },
        authAll2.accessToken
      );
      seedRuleState(nowMs + 200);
    };
    const allKindsRaceFetch: typeof fetch = async (input, init) => {
      recreation ??= recreateProfile();
      await recreation;
      return allKindsEndpointFetch(input, init);
    };
    apnsCalls.length = 0;
    const allKindsRes = await evaluateActiveRules(d1, envAllKinds, undefined, nowMs + 15_000, transports, allKindsRaceFetch);
    expect(recreation).toBeDefined();
    expect(inboxRuleIds()).toEqual([]);
    expect(ruleState('ak_oc')).toMatchObject({ status: 'active', armed: 1 });
    expect(allKindsRes.triggered).toBe(0);
    expect(allKindsRes.hardDeleted).toBe(0);
    expect(apnsCalls).toHaveLength(0);
    expect(
      d1.db.prepare("SELECT status FROM rules WHERE profile_id = ? AND rule_id = 'ak_exp_sp'").get(authAll1.profileId)
    ).toEqual({ status: 'active' });
    expect(
      d1.db.prepare("SELECT rule_id FROM rules WHERE profile_id = ? AND rule_id = 'ak_exp_oc'").get(authAll1.profileId)
    ).toEqual({ rule_id: 'ak_exp_oc' });
    expect(
      d1.db.prepare("SELECT armed FROM rules WHERE profile_id = ? AND rule_id = 'ak_sp_rearm'").get(authAll1.profileId)
    ).toEqual({ armed: 0 });
    expect(
      d1.db.prepare("SELECT armed FROM rules WHERE profile_id = ? AND rule_id = 'ak_pp_rearm'").get(authAll1.profileId)
    ).toEqual({ armed: 0 });
    expect(
      d1.db.prepare("SELECT armed FROM rules WHERE profile_id = ? AND rule_id = 'ak_po_rearm'").get(authAll1.profileId)
    ).toEqual({ armed: 0 });
    expect(
      d1.db
        .prepare("SELECT severity FROM deliveries WHERE delivery_key = ?")
        .get(`${authAll1.profileId}:mainnet:margin:0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:SOL`)
    ).toEqual({ severity: 'caution' });

    // Shared fallback budget stops per-symbol fan-out for BOTH Binance and Kraken using default SPOT_FALLBACK_BUDGET_MS + empty-cursor wrap-around + mid-page soft-deadline save
    let fallbackStarted = false;
    const baseWall = Date.now();
    const dateNowSpy = jest.spyOn(Date, 'now').mockImplementation(() => baseWall + (fallbackStarted ? 20_000 : 0));
    try {
      const budgetRules: any[] = ['BTC', 'ETH', 'SOL', 'DOGE', 'AVAX', 'LINK', 'ADA', 'XRP', 'DOT', 'ATOM'].map(
        (symbol, idx) => ({
          profile_id: auth1.profileId,
          rule_id: `r_bud_${idx}`,
          kind: 'spot_price_target',
          category: 'prices',
          network: 'mainnet',
          owner_device_id: null,
          status: 'active',
          params_json: JSON.stringify({ symbol }),
          cooldown_sec: 60,
          expires_at: null,
          snoozed_until: null,
          armed: 1,
          last_fired_at: null,
          created_at: nowMs,
          updated_at: nowMs
        })
      );
      for (const provider of ['binance', 'kraken']) {
        fallbackStarted = false;
        const requests: Array<{ single: boolean; signal: RequestInit['signal'] }> = [];
        const budgetFetch: typeof fetch = async (input, init) => {
          const url = new URL(String(input));
          const isBinance = url.hostname.endsWith('binance.vision');
          if (isBinance && provider === 'kraken') return new Response('blocked', { status: 451 });
          const single = isBinance ? url.searchParams.has('symbol') : !url.searchParams.get('pair')?.includes(',');
          requests.push({ single, signal: init?.signal });
          fallbackStarted ||= single;
          return isBinance
            ? Response.json({ code: -1121, msg: 'Invalid symbol.' }, { status: 400 })
            : Response.json({ error: ['EQuery:Unknown asset pair'] });
        };
        await resolveCronMarketData(budgetRules, budgetFetch, env, nowMs);
        expect(requests.some(request => !request.single)).toBe(true);
        const singles = requests.filter(request => request.single);
        expect(singles.length).toBeGreaterThan(0);
        expect(singles.length).toBeLessThan(budgetRules.length);
        for (const { signal } of singles) {
          expect(signal).toBeInstanceOf(AbortSignal);
        }
      }
    } finally {
      dateNowSpy.mockRestore();
    }

    // Saved cursor past end of current rules wraps around cleanly to start, and CRON_SOFT_BUDGET_MS stops mid-page & saves progress
    d1.db
      .prepare("INSERT OR REPLACE INTO cron_progress VALUES ('evaluator', 'zzz_missing', 'zzz_999', ?)")
      .run(nowMs);
    const wrapRun = await evaluateActiveRules(
      d1,
      env,
      undefined,
      nowMs + 160_000,
      transports,
      (async () => new Response('[]', { status: 200 })) as unknown as typeof fetch
    );
    expect(wrapRun.evaluated).toBeGreaterThan(0);
    expect(d1.db.prepare("SELECT * FROM cron_progress WHERE job_name = 'evaluator'").get()).toBeUndefined();

    let softOffset = 0;
    const softBase = Date.now();
    const softSpy = jest.spyOn(Date, 'now').mockImplementation(() => softBase + softOffset);
    try {
      d1.db.prepare('DELETE FROM rules WHERE profile_id != ?').run(authCursor.profileId);
      d1.db
        .prepare("UPDATE rules SET status = 'active', armed = 1, last_fired_at = NULL, params_json = '{\"symbol\":\"BTC\",\"direction\":\"above\",\"targetPrice\":\"50000\"}' WHERE profile_id = ? AND rule_id = 'r_cur_0000'")
        .run(authCursor.profileId);
      const softRes = await evaluateActiveRules(
        d1,
        env,
        undefined,
        nowMs + 220_000,
        {
          apns: async (url, init) => {
            softOffset = 50_000;
            return transports.apns!(url, init);
          },
          fcm: transports.fcm
        },
        (async () =>
          new Response(JSON.stringify([{ symbol: 'BTCUSDT', lastPrice: '90000', priceChangePercent: '1.0' }]), {
            status: 200
          })) as unknown as typeof fetch
      );
      expect(softRes.evaluated).toBe(500);
      expect(softRes.triggered).toBe(1);
      const softProg = d1.db.prepare("SELECT cursor_rule_id FROM cron_progress WHERE job_name = 'evaluator'").get() as
        | { cursor_rule_id: string }
        | undefined;
      expect(softProg?.cursor_rule_id).toBe('r_cur_0000');
    } finally {
      softSpy.mockRestore();
    }
  });

  it('converges offline one-shot reactivation across PUT /v1/rules/sync with clock skew and rejects stale reactivation replays', async () => {
    const id = makeIdentity(118);
    const auth = await loginAs(id);
    const devA = makeDeviceE2eeKeyPair();
    const devB = makeDeviceE2eeKeyPair();
    const clientBase = 10_000;
    const serverFireMs = 5_000_000;

    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_c03_a',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: devA.publicKeyB64Url,
        pushToken: 'c'.repeat(64)
      },
      auth.accessToken
    );
    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_c03_b',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: devB.publicKeyB64Url,
        pushToken: 'd'.repeat(64)
      },
      auth.accessToken
    );

    const rulePayload = {
      id: 'r_c03_one',
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      status: 'active',
      params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
      cooldownSec: 60,
      updatedAt: clientBase
    };
    const initSync = await req('PUT', '/v1/rules/sync', { deviceId: 'dev_c03_a', rules: [rulePayload] }, auth.accessToken);
    expect(initSync.status).toBe(200);

    // 1. Worker fires one-shot rule with worker clock far ahead of client clock
    apnsCalls.length = 0;
    await evaluateActiveRules(d1, env, { spotPrices: { BTC: { price: 110_000 } } }, serverFireMs, transports);
    expect(apnsCalls.some(c => c.body.ruleId === 'r_c03_one')).toBe(true);
    let row = d1.db
      .prepare(
        'SELECT status, armed, last_fired_at, snoozed_until, reactivated_at, updated_at, owner_device_id FROM rules WHERE profile_id = ? AND rule_id = ?'
      )
      .get(auth.profileId, 'r_c03_one') as Pick<
      RuleRecord,
      'status' | 'armed' | 'last_fired_at' | 'snoozed_until' | 'reactivated_at' | 'updated_at' | 'owner_device_id'
    >;
    expect(row.status).toBe('triggered');
    expect(row.armed).toBe(0);
    expect(row.last_fired_at).toBe(serverFireMs);

    // 2. Routine sync without reactivatedAt keeps rule triggered & disarmed even when updatedAt exceeds serverFireMs
    await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_c03_a',
        rules: [{ ...rulePayload, updatedAt: serverFireMs + 100 }]
      },
      auth.accessToken
    );
    row = d1.db
      .prepare(
        'SELECT status, armed, last_fired_at, snoozed_until, reactivated_at, updated_at, owner_device_id FROM rules WHERE profile_id = ? AND rule_id = ?'
      )
      .get(auth.profileId, 'r_c03_one') as typeof row;
    expect(row.status).toBe('triggered');
    expect(row.armed).toBe(0);

    // 3. Offline POST /reactivate failure -> subsequent PUT /v1/rules/sync carrying reactivatedAt converges even when updatedAt < serverFireMs
    const clientReactivatedAt = clientBase + 500;
    const convergeSync = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_c03_a',
        rules: [
          {
            ...rulePayload,
            status: 'active',
            updatedAt: clientReactivatedAt,
            reactivatedAt: clientReactivatedAt
          }
        ]
      },
      auth.accessToken
    );
    expect(convergeSync.status).toBe(200);
    row = d1.db
      .prepare(
        'SELECT status, armed, last_fired_at, snoozed_until, reactivated_at, updated_at, owner_device_id FROM rules WHERE profile_id = ? AND rule_id = ?'
      )
      .get(auth.profileId, 'r_c03_one') as typeof row;
    expect(row.status).toBe('active');
    expect(row.armed).toBe(1);
    expect(row.last_fired_at).toBeNull();
    expect(row.snoozed_until).toBeNull();
    expect(row.reactivated_at).toBe(clientReactivatedAt);
    expect(row.updated_at).toBeGreaterThanOrEqual(serverFireMs);

    // 4. Second fire re-triggers the rule; replaying the SAME reactivatedAt via sync or POST /reactivate stays triggered
    apnsCalls.length = 0;
    await evaluateActiveRules(d1, env, { spotPrices: { BTC: { price: 112_000 } } }, serverFireMs + 500_000, transports);
    expect(apnsCalls.some(c => c.body.ruleId === 'r_c03_one')).toBe(true);

    await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_c03_a',
        rules: [
          {
            ...rulePayload,
            status: 'active',
            updatedAt: serverFireMs + 600_000,
            reactivatedAt: clientReactivatedAt
          }
        ]
      },
      auth.accessToken
    );
    await req('POST', '/v1/rules/r_c03_one/reactivate', { reactivatedAt: clientReactivatedAt }, auth.accessToken);
    row = d1.db
      .prepare('SELECT status, armed, last_fired_at, updated_at, owner_device_id FROM rules WHERE profile_id = ? AND rule_id = ?')
      .get(auth.profileId, 'r_c03_one') as typeof row;
    expect(row.status).toBe('triggered');
    expect(row.armed).toBe(0);

    // 5. Different device cannot reactivate dev_c03_a's owned rule
    await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_c03_b',
        rules: [
          {
            ...rulePayload,
            status: 'active',
            updatedAt: serverFireMs + 900_000,
            reactivatedAt: clientReactivatedAt + 10_000
          }
        ]
      },
      auth.accessToken
    );
    row = d1.db
      .prepare('SELECT status, armed, last_fired_at, updated_at, owner_device_id FROM rules WHERE profile_id = ? AND rule_id = ?')
      .get(auth.profileId, 'r_c03_one') as typeof row;
    expect(row.status).toBe('triggered');
    expect(row.armed).toBe(0);
    expect(row.owner_device_id).toBe('dev_c03_a');

    // 6. Newer client reactivatedAt via POST /v1/rules/:id/reactivate re-arms cleanly
    const freshReact = await req(
      'POST',
      '/v1/rules/r_c03_one/reactivate',
      { reactivatedAt: clientReactivatedAt + 1 },
      auth.accessToken
    );
    expect(freshReact.status).toBe(200);
    row = d1.db
      .prepare('SELECT status, armed, last_fired_at, updated_at, owner_device_id FROM rules WHERE profile_id = ? AND rule_id = ?')
      .get(auth.profileId, 'r_c03_one') as typeof row;
    expect(row.status).toBe('active');
    expect(row.armed).toBe(1);
    expect(row.last_fired_at).toBeNull();
  });

  it.each(['relative', 'absolute'] as const)('C-02 snoozes the current Watch arm using the %s deadline', async mode => {
    const identity = makeIdentity(219);
    const auth = await loginAs(identity);
    const deviceId = 'dev_c02_watch';
    await registerWorkerFixtureDevice(auth.accessToken, deviceId);
    const ruleId = 'watch_pf_server_only_snooze_d1';
    const synced = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId,
        rules: [
          {
            id: ruleId,
            kind: 'perps_fill',
            category: 'perps',
            network: 'mainnet',
            status: 'active',
            params: { burnerAddress: '0x1111111111111111111111111111111111111111' },
            clientRevision: 4,
            armRevision: 9,
            updatedAt: nowMs - 1000
          }
        ]
      },
      auth.accessToken
    );
    expect(synced.status).toBe(200);
    const stored = () =>
      d1.db
        .prepare('SELECT snoozed_until, arm_rev FROM rules WHERE profile_id = ? AND rule_id = ?')
        .get(auth.profileId, ruleId) as { snoozed_until: number | null; arm_rev: number };
    const durationMs = 22 * 60 * 60 * 1000;
    const deadline = nowMs + durationMs;
    const deadlineInput = mode === 'absolute' ? { durationMs, snoozedUntil: deadline } : { durationMs };
    if (mode === 'absolute') nowMs += 30 * 60 * 1000;
    const accessToken = mode === 'absolute' ? (await loginAs(identity)).accessToken : auth.accessToken;

    const wrong = await req(
      'POST',
      `/v1/rules/${ruleId}/snooze`,
      { ...deadlineInput, expectedArmRevision: 8 },
      accessToken
    );
    expect(wrong.status).toBe(200);
    expect(wrong.json.applied).toBe(false);
    expect(stored()).toMatchObject({ snoozed_until: null, arm_rev: 9 });

    const applied = await req(
      'POST',
      `/v1/rules/${ruleId}/snooze`,
      { ...deadlineInput, expectedArmRevision: 9 },
      accessToken
    );
    expect(applied.status).toBe(200);
    expect(applied.json).toMatchObject({ applied: true, snoozedUntilMs: deadline });
    expect(stored()).toMatchObject({ snoozed_until: deadline, arm_rev: 9 });

    const later = await req(
      'POST',
      `/v1/rules/${ruleId}/snooze`,
      { ...deadlineInput, expectedArmRevision: 8 },
      accessToken
    );
    expect(later.status).toBe(200);
    expect(later.json.applied).toBe(false);
    expect(stored()).toMatchObject({ snoozed_until: deadline, arm_rev: 9 });

    if (mode === 'absolute') {
      for (const invalid of [null, nowMs - 1, nowMs, nowMs + 7 * 86_400_000 + 1, nowMs + 0.5, String(deadline)]) {
        const result = await req(
          'POST',
          `/v1/rules/${ruleId}/snooze`,
          { durationMs, snoozedUntil: invalid, expectedArmRevision: 9 },
          accessToken
        );
        expect(result.status).toBe(400);
        expect(result.json.error).toBe('invalid_snooze_deadline');
      }
      expect(stored()).toMatchObject({ snoozed_until: deadline, arm_rev: 9 });
      const near = await req(
        'POST',
        `/v1/rules/${ruleId}/snooze`,
        { durationMs, snoozedUntil: nowMs + 1, expectedArmRevision: 9 },
        accessToken
      );
      expect(near.json).toMatchObject({ applied: true, snoozedUntilMs: nowMs + 1 });
      expect(stored()).toMatchObject({ snoozed_until: nowMs + 1, arm_rev: 9 });
    }
  });

  describe('C-11: versioned alert rule mutations', () => {
    const deviceId = 'dev_c11_target';
    const ruleId = 'r_c11_target';
    const rulePath = `/v1/rules/${ruleId}`;

    async function setupRule(status = 'active', clientRevision = 1, armRevision = 1) {
      const auth = await loginAs(makeIdentity(120));
      const device = await req(
        'PUT',
        '/v1/devices',
        { deviceId, platform: 'ios', privacyMode: 'private', e2eePublicKey: makeDeviceE2eeKeyPair().publicKeyB64Url },
        auth.accessToken
      );
      expect(device.status).toBe(200);
      const rule = {
        id: ruleId,
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        status,
        params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
        updatedAt: nowMs - 1000,
        clientRevision,
        armRevision
      };
      const sendRule = (next: typeof rule) =>
        req('PUT', '/v1/rules/sync', { deviceId, rules: [next] }, auth.accessToken);
      expect((await sendRule(rule)).status).toBe(200);
      const storedRule = () =>
        d1.db
          .prepare('SELECT status, snoozed_until FROM rules WHERE profile_id = ? AND rule_id = ?')
          .get(auth.profileId, ruleId);
      expect(storedRule()).toMatchObject({ status, snoozed_until: null });
      return { auth, rule, sendRule, storedRule };
    }

    it('honors a newer explicit pause while the rule is snoozed despite client clock skew', async () => {
      const { auth, rule, sendRule, storedRule } = await setupRule();
      const snooze = await req(
        'POST',
        `${rulePath}/snooze`,
        { durationMs: 60_000, clientRevision: 2 },
        auth.accessToken
      );
      expect(snooze.status).toBe(200);
      expect(storedRule()).toMatchObject({ status: 'active', snoozed_until: nowMs + 60_000 });

      const pause = await sendRule({ ...rule, status: 'paused', updatedAt: nowMs - 500, clientRevision: 3 });
      expect(pause.status).toBe(200);
      expect(storedRule()).toMatchObject({ status: 'paused' });
      const afterSnooze = await evaluateActiveRules(
        d1,
        env,
        { spotPrices: { BTC: { price: 110_000 } } },
        nowMs + 61_000,
        transports
      );
      expect(afterSnooze.triggered).toBe(0);
    });

    it.each([
      { action: 'reactivate', body: { reactivatedAt: 20_000, armRevision: 2 } },
      { action: 'snooze', body: { durationMs: 60_000 } }
    ])('ignores delayed $action after a newer rule revision has paused the rule', async ({ action, body }) => {
      const { auth, storedRule } = await setupRule('paused', 3, 2);
      await req('POST', `${rulePath}/${action}`, { ...body, clientRevision: 2 }, auth.accessToken);
      expect(storedRule()).toMatchObject({ status: 'paused', snoozed_until: null });
    });

    it('applies a full rule snapshot after a partial mutation at the same revision', async () => {
      const { auth, rule, sendRule, storedRule } = await setupRule();
      const snooze = await req(
        'POST',
        `${rulePath}/snooze`,
        { durationMs: 60_000, clientRevision: 3 },
        auth.accessToken
      );
      expect(snooze.status).toBe(200);
      expect(storedRule()).toMatchObject({ status: 'active', snoozed_until: nowMs + 60_000 });

      const paused = { ...rule, status: 'paused', clientRevision: 3 };
      expect((await sendRule(paused)).status).toBe(200);
      expect(storedRule()).toMatchObject({ status: 'paused' });
      expect((await sendRule({ ...paused, status: 'active' })).status).toBe(200);
      expect(storedRule()).toMatchObject({ status: 'paused' });
    });

    it('snoozes a remote-only rule for the current inbox arm and rejects an older arm', async () => {
      const { auth, storedRule } = await setupRule('active', 4, 3);
      const snoozeFromInbox = (expectedArmRevision: number) =>
        req('POST', `${rulePath}/snooze`, { durationMs: 60_000, expectedArmRevision }, auth.accessToken);

      await snoozeFromInbox(2);
      expect(storedRule()).toMatchObject({ snoozed_until: null });
      expect((await snoozeFromInbox(3)).status).toBe(200);
      expect(storedRule()).toMatchObject({ snoozed_until: nowMs + 60_000 });
    });

    it('preserves newer sync membership when an older snapshot arrives', async () => {
      const { auth, rule } = await setupRule();
      const previous = { ...rule, id: 'r_previous' };
      const added = { ...rule, id: 'r_added', clientRevision: 3, armRevision: 3 };
      const sync = (snapshotRevision: number, rules: (typeof rule)[]) =>
        req('PUT', '/v1/rules/sync', { deviceId, snapshotRevision, rules }, auth.accessToken);

      expect((await sync(2, [rule, previous])).status).toBe(200);
      expect((await sync(3, [rule, added])).status).toBe(200);
      expect((await sync(2, [rule, previous])).status).toBe(200);

      const rows = d1.db
        .prepare('SELECT rule_id FROM rules WHERE profile_id = ? ORDER BY rule_id')
        .all(auth.profileId);
      expect(rows).toEqual([{ rule_id: added.id }, { rule_id: rule.id }]);
    });

    it('keeps a newer versioned rule after a stale direct deletion', async () => {
      const { auth, storedRule } = await setupRule('active', 3, 3);
      const result = await req('DELETE', rulePath, { clientRevision: 2 }, auth.accessToken);

      expect(result.status).toBe(200);
      expect(storedRule()).toMatchObject({ status: 'active' });
    });

    it('snoozes the matching inbox arm with a newer client revision', async () => {
      const { auth, storedRule } = await setupRule('active', 4, 3);
      const snooze = (clientRevision: number, expectedArmRevision: number) =>
        req('POST', `${rulePath}/snooze`, { durationMs: 60_000, clientRevision, expectedArmRevision }, auth.accessToken);

      await snooze(5, 2);
      expect(storedRule()).toMatchObject({ snoozed_until: null });
      await snooze(3, 3);
      expect(storedRule()).toMatchObject({ snoozed_until: null });
      expect((await snooze(5, 3)).status).toBe(200);
      expect(storedRule()).toMatchObject({ snoozed_until: nowMs + 60_000 });
    });

    it('keeps a remote inbox snooze when the matching reactivation snapshot arrives', async () => {
      const { auth, rule, sendRule, storedRule } = await setupRule('triggered');
      const reactivated = { ...rule, status: 'active', clientRevision: 2, armRevision: 2 };

      expect(
        (await req(
          'POST', `${rulePath}/reactivate`, { reactivatedAt: nowMs, clientRevision: 2, armRevision: 2 }, auth.accessToken
        )).status
      ).toBe(200);
      expect(
        (await req(
          'POST', `${rulePath}/snooze`, { durationMs: 60_000, expectedArmRevision: 2 }, auth.accessToken
        )).status
      ).toBe(200);
      expect(storedRule()).toMatchObject({ snoozed_until: nowMs + 60_000 });

      expect((await sendRule(reactivated)).status).toBe(200);
      expect(storedRule()).toMatchObject({ snoozed_until: nowMs + 60_000 });
    });

    it('keeps an explicit snooze bundled with a newer threshold arm', async () => {
      const { rule, sendRule, storedRule } = await setupRule();
      const newerRule = {
        ...rule,
        params: { ...rule.params, targetPrice: '120000' },
        clientRevision: 3,
        armRevision: 2,
        snoozedUntilMs: nowMs + 60_000
      };
      expect((await sendRule(newerRule)).status).toBe(200);
      expect(storedRule()).toMatchObject({ status: 'active', snoozed_until: nowMs + 60_000 });
    });

    it('keeps a Worker inbox snooze on an unchanged versioned watch after refresh', async () => {
      const { auth } = await setupRule();
      const watchId = 'watch_margin_c11';
      const watchRule = {
        id: watchId,
        kind: 'perps_margin_health',
        category: 'perps',
        network: 'mainnet',
        status: 'active',
        params: { burnerAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
        armRevision: 1234
      };
      const syncWatch = (clientRevision: number) =>
        req('PUT', '/v1/rules/sync', { deviceId, rules: [{ ...watchRule, clientRevision }] }, auth.accessToken);
      expect((await syncWatch(2)).status).toBe(200);
      expect(
        (await req(
          'POST', `/v1/rules/${watchId}/snooze`, { durationMs: 60_000, expectedArmRevision: 1234 }, auth.accessToken
        )).status
      ).toBe(200);
      expect((await syncWatch(3)).status).toBe(200);
      const storedRule = d1.db
        .prepare('SELECT snoozed_until FROM rules WHERE profile_id = ? AND rule_id = ?')
        .get(auth.profileId, watchId);
      expect(storedRule).toEqual({ snoozed_until: nowMs + 60_000 });
    });

    it('keeps a newer unsnooze when an inbox request observed an older client revision', async () => {
      const { auth, storedRule } = await setupRule('active', 4, 3);
      const path = `${rulePath}/snooze`;
      expect((await req('POST', path, { durationMs: 60_000, clientRevision: 5 }, auth.accessToken)).status).toBe(200);
      expect(storedRule()).toMatchObject({ snoozed_until: nowMs + 60_000 });
      expect((await req('POST', path, { durationMs: 0, clientRevision: 6 }, auth.accessToken)).status).toBe(200);
      expect(storedRule()).toMatchObject({ snoozed_until: null });

      const snoozeFromInbox = (expectedClientRevision: number, clientRevision?: number) =>
        req(
          'POST',
          path,
          { durationMs: 60_000, expectedArmRevision: 3, expectedClientRevision, clientRevision },
          auth.accessToken
        );
      const staleInbox = await snoozeFromInbox(5);
      expect(staleInbox.status).toBe(200);
      expect(storedRule()).toMatchObject({ snoozed_until: null });
      expect(staleInbox.json).toMatchObject({ applied: false });

      const staleWrite = await snoozeFromInbox(5, 7);
      expect(staleWrite.status).toBe(200);
      expect(staleWrite.json).toMatchObject({ applied: false });
      expect(storedRule()).toMatchObject({ snoozed_until: null });

      const current = await snoozeFromInbox(6, 7);
      expect(current.status).toBe(200);
      expect(current.json).toMatchObject({ applied: true });
      expect(storedRule()).toMatchObject({ snoozed_until: nowMs + 60_000 });
    });

    it('accepts the current arm firing without replacing the synced rule definition', async () => {
      const { auth, rule } = await setupRule('active', 4, 3);
      expect(
        (await req('POST', `${rulePath}/snooze`, { durationMs: 60_000, expectedArmRevision: 3 }, auth.accessToken))
          .status
      ).toBe(200);
      const readRule = () =>
        d1.db
          .prepare(
            `SELECT status, owner_device_id, params_json, cooldown_sec, snoozed_until, client_rev, synced_client_rev, arm_rev
             FROM rules WHERE profile_id = ? AND rule_id = ?`
          )
          .get(auth.profileId, ruleId);
      const before = readRule();
      expect(before).toMatchObject({ status: 'active', snoozed_until: nowMs + 60_000 });

      const fired = { ...rule, status: 'triggered', cooldownSec: 15 };
      expect(
        (await req('PUT', '/v1/rules/sync', { deviceId, snapshotRevision: 2, rules: [fired] }, auth.accessToken)).status
      ).toBe(200);
      expect(readRule()).toEqual({ ...before, status: 'triggered' });
    });

    it('keeps the snapshot watermark when the same device registers again', async () => {
      const { auth, rule } = await setupRule();
      const sync = (snapshotRevision: number, id: string) =>
        req('PUT', '/v1/rules/sync', { deviceId, snapshotRevision, rules: [{ ...rule, id }] }, auth.accessToken);
      const readRuleIds = () => d1.db.prepare('SELECT rule_id FROM rules WHERE profile_id = ?').all(auth.profileId);
      expect((await sync(5, 'r_recent')).status).toBe(200);
      expect(readRuleIds()).toEqual([{ rule_id: 'r_recent' }]);

      expect((await req('DELETE', `/v1/devices/${deviceId}`, undefined, auth.accessToken)).status).toBe(200);
      expect(readRuleIds()).toEqual([]);
      const registration = {
        deviceId,
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: makeDeviceE2eeKeyPair().publicKeyB64Url
      };
      expect((await req('PUT', '/v1/devices', registration, auth.accessToken)).status).toBe(200);

      expect((await sync(4, 'r_stale')).status).toBe(200);
      expect(readRuleIds()).toEqual([]);
      expect((await sync(6, 'r_current')).status).toBe(200);
      expect(readRuleIds()).toEqual([{ rule_id: 'r_current' }]);
    });

    it('rejects a missing registration before checking its retained snapshot watermark', async () => {
      const { auth, rule } = await setupRule();
      const sync = (snapshotRevision: number) =>
        req('PUT', '/v1/rules/sync', { deviceId, snapshotRevision, rules: [rule] }, auth.accessToken);
      expect((await sync(5)).status).toBe(200);
      expect((await req('DELETE', `/v1/devices/${deviceId}`, undefined, auth.accessToken)).status).toBe(200);

      const expired = await sync(4);
      expect(expired.status).toBe(400);
      expect(expired.json).toMatchObject({ error: 'invalid_device_id' });
      expect(d1.db.prepare('SELECT rule_id FROM rules WHERE profile_id = ?').all(auth.profileId)).toEqual([]);
    });

    it('keeps watches omitted from a snapshot whose burner membership is still loading', async () => {
      const { auth, rule } = await setupRule();
      const omitted = { ...rule, id: 'r_omitted' };
      const watch = {
        id: 'watch_margin_followup',
        kind: 'perps_margin_health',
        category: 'perps',
        network: 'mainnet',
        status: 'active',
        params: { burnerAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
        clientRevision: 1,
        armRevision: 20
      };
      const complete = await req(
        'PUT', '/v1/rules/sync',
        { deviceId, snapshotRevision: 2, watchSnapshotComplete: true, rules: [rule, omitted, watch] },
        auth.accessToken
      );
      expect(complete.status).toBe(200);
      const partial = await req(
        'PUT', '/v1/rules/sync',
        { deviceId, snapshotRevision: 3, watchSnapshotComplete: false, rules: [rule] },
        auth.accessToken
      );
      expect(partial.status).toBe(200);
      const rows = d1.db.prepare('SELECT rule_id FROM rules WHERE profile_id = ? ORDER BY rule_id').all(auth.profileId);
      expect(rows).toEqual([{ rule_id: rule.id }, { rule_id: watch.id }]);
    });

    it('removes disabled Perps watches while an incomplete Predictions snapshot preserves its watches', async () => {
      const { auth, rule } = await setupRule();
      const perps = {
        id: 'watch_perps_revoked',
        kind: 'perps_fill',
        category: 'perps',
        network: 'mainnet',
        status: 'active',
        params: { burnerAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
        clientRevision: 1,
        armRevision: 20
      };
      const predictions = {
        ...perps,
        id: 'watch_predictions_incomplete',
        kind: 'prediction_fill',
        category: 'predictions',
        params: { venue: 'hyperliquid-hip4', burnerAddress: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }
      };
      const readIds = () =>
        d1.db.prepare('SELECT rule_id FROM rules WHERE profile_id = ? ORDER BY rule_id').all(auth.profileId);

      const complete = await req(
        'PUT',
        '/v1/rules/sync',
        { deviceId, snapshotRevision: 2, rules: [rule, perps, predictions] },
        auth.accessToken
      );
      expect(complete.status).toBe(200);
      expect(readIds()).toEqual([{ rule_id: rule.id }, { rule_id: perps.id }, { rule_id: predictions.id }]);

      const partial = await req(
        'PUT',
        '/v1/rules/sync',
        {
          deviceId,
          snapshotRevision: 3,
          watchSnapshotComplete: false,
          incompleteWatchCategories: ['predictions'],
          rules: [rule]
        },
        auth.accessToken
      );
      expect(partial.status).toBe(200);
      expect(readIds()).toEqual([{ rule_id: rule.id }, { rule_id: predictions.id }]);
    });

    it('accepts the newer Watch snapshot when its rule revision is lower', async () => {
      const { auth, rule } = await setupRule();
      const watch = {
        id: 'watch_snapshot_order',
        kind: 'perps_margin_health',
        category: 'perps',
        network: 'mainnet',
        status: 'active',
        params: {
          burnerAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          cautionDistancePct: 15,
          urgentDistancePct: 8
        },
        clientRevision: 60,
        armRevision: 20
      };
      const sync = (snapshotRevision: number, candidate: typeof watch) =>
        req('PUT', '/v1/rules/sync', { deviceId, snapshotRevision, rules: [rule, candidate] }, auth.accessToken);
      const storedWatch = () =>
        d1.db
          .prepare('SELECT params_json, arm_rev FROM rules WHERE profile_id = ? AND rule_id = ?')
          .get(auth.profileId, watch.id);

      expect((await sync(6, watch)).status).toBe(200);
      expect(storedWatch()).toEqual({ params_json: JSON.stringify(watch.params), arm_rev: 20 });

      const newer = {
        ...watch,
        params: { ...watch.params, cautionDistancePct: 10 },
        clientRevision: 40,
        armRevision: 10
      };
      expect((await sync(7, newer)).status).toBe(200);
      expect(storedWatch()).toEqual({ params_json: JSON.stringify(newer.params), arm_rev: 10 });
    });

    it('returns the fired arm revision with the inbox event', async () => {
      const { auth } = await setupRule('active', 4, 3);
      const evaluation = await evaluateActiveRules(
        d1,
        env,
        { spotPrices: { BTC: { price: 110_000 } } },
        nowMs + 1000,
        transports
      );
      expect(evaluation.triggered).toBe(1);
      const inbox = await req('GET', `/v1/inbox?deviceId=${deviceId}`, undefined, auth.accessToken);
      expect(inbox.status).toBe(200);
      expect(inbox.json.items).toEqual([expect.objectContaining({ ruleId, ruleArmRev: 3 })]);
    });
  });

  it('C-08: isolates perps_margin_health delivery keys by network and matches Kraken USD pairs strictly', async () => {
    const id = makeIdentity(120);
    const auth = await loginAs(id);
    const dev = makeDeviceE2eeKeyPair();
    const t0 = nowMs;
    const burner = '0xcccccccccccccccccccccccccccccccccccccccc';

    const devPut = await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_c08_ios',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: dev.publicKeyB64Url,
        pushToken: VALID_APNS_TOKEN_A
      },
      auth.accessToken
    );
    expect(devPut.status).toBe(200);
    const syncPut = await req(
      'PUT',
      '/v1/rules/sync',
      {
        deviceId: 'dev_c08_ios',
        rules: [
          {
            id: 'r_c08_main',
            kind: 'perps_margin_health',
            category: 'perps',
            network: 'mainnet',
            status: 'active',
            params: { burnerAddress: burner, cautionDistancePct: 15, urgentDistancePct: 8 },
            cooldownSec: 600,
            updatedAt: t0
          },
          {
            id: 'r_c08_test',
            kind: 'perps_margin_health',
            category: 'perps',
            network: 'testnet',
            status: 'active',
            params: { burnerAddress: burner, cautionDistancePct: 15, urgentDistancePct: 8 },
            cooldownSec: 600,
            updatedAt: t0
          }
        ]
      },
      auth.accessToken
    );
    expect(syncPut.status).toBe(200);
    expect(d1.db.prepare('SELECT COUNT(*) AS n FROM rules WHERE profile_id = ?').get(auth.profileId)).toEqual({ n: 2 });

    // Tick 1: mainnet urgent + testnet healthy -> testnet healthy must NOT suppress mainnet or wipe its cooldown later
    apnsCalls.length = 0;
    const run1 = await evaluateActiveRules(
      d1,
      env,
      {
        perpsPositionsByNetwork: {
          mainnet: { [burner]: [{ coin: 'BTC', distancePct: 3 }] },
          testnet: { [burner]: [{ coin: 'BTC', distancePct: 40 }] }
        }
      },
      t0,
      transports
    );
    expect(run1.triggered).toBe(1);
    expect(apnsCalls).toHaveLength(1);
    const mainKey = `${auth.profileId}:mainnet:margin:${burner}:BTC`;
    expect(d1.db.prepare('SELECT severity FROM deliveries WHERE delivery_key = ?').get(mainKey)).toEqual({
      severity: 'urgent'
    });

    // Tick 2 within cooldown: testnet urgent fires independently; mainnet stays suppressed by its own cooldown
    apnsCalls.length = 0;
    const run2 = await evaluateActiveRules(
      d1,
      env,
      {
        perpsPositionsByNetwork: {
          mainnet: { [burner]: [{ coin: 'BTC', distancePct: 3 }] },
          testnet: { [burner]: [{ coin: 'BTC', distancePct: 4 }] }
        }
      },
      t0 + 60_000,
      transports
    );
    expect(run2.triggered).toBe(1);
    expect(apnsCalls).toHaveLength(1);
    expect(apnsCalls[0]!.body.ruleId).toBe('r_c08_test');

    // Exact Kraken multi-symbol USD pair matching (rejects EUR->EURCUSD and short-symbol S->XXBTZUSD substring collisions)
    let seenKrakenUrl = '';
    const krakenBatchFetch = (async (input: RequestInfo | URL) => {
      const url = decodeURIComponent(String(input));
      if (url.includes('binance.vision')) return new Response('blocked', { status: 451 });
      if (url.includes('api.kraken.com')) {
        seenKrakenUrl = url;
        return new Response(
          JSON.stringify({
            error: [],
            result: {
              EURCUSD: { c: ['999.99', '1'], o: '999.0' },
              ZEURZUSD: { c: ['1.09', '1'], o: '1.08' },
              USDTZUSD: { c: ['1.001', '1'], o: '1.000' },
              XXBTZUSD: { c: ['95000', '1'], o: '90000' },
              XDGUSD: { c: ['0.32', '1'], o: '0.30' }
            }
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const spotRules: RuleRecord[] = ['EUR', 'S', 'DOGE', 'BTC', 'USDT'].map((symbol, idx) => ({
      profile_id: auth.profileId,
      rule_id: `r_krk_${idx}`,
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      owner_device_id: null,
      status: 'active',
      params_json: JSON.stringify({ symbol }),
      cooldown_sec: 60,
      expires_at: null,
      snoozed_until: null,
      armed: 1,
      last_fired_at: null,
      reactivated_at: null,
      created_at: t0,
      updated_at: t0
    }));
    const market = await resolveCronMarketData(spotRules, krakenBatchFetch, env, t0);
    expect(seenKrakenUrl).toContain('XDGUSD');
    expect(seenKrakenUrl).toContain('XBTUSD');
    expect(market.spotPrices?.EUR?.price).toBeCloseTo(1.09);
    expect(market.spotPrices?.USDT?.price).toBeCloseTo(1.001);
    expect(market.spotPrices?.S).toBeUndefined();
    expect(market.spotPrices?.DOGE?.price).toBeCloseTo(0.32);
    expect(market.spotPrices?.BTC?.price).toBeCloseTo(95_000);

    // Kraken per-symbol fallback also normalizes aliases (DOGE -> XDGUSD) without substring fallback
    const fallbackUrls: string[] = [];
    const krakenFallbackAliasFetch = (async (input: RequestInfo | URL) => {
      const url = decodeURIComponent(String(input));
      if (url.includes('binance.vision')) return new Response('blocked', { status: 451 });
      if (url.includes('api.kraken.com')) {
        fallbackUrls.push(url);
        if (url.includes(',')) {
          return new Response(JSON.stringify({ error: ['EQuery:Unknown asset pair'] }), { status: 200 });
        }
        if (url.includes('pair=XDGUSD')) {
          return new Response(JSON.stringify({ error: [], result: { XDGUSD: { c: ['0.34', '1'], o: '0.30' } } }), {
            status: 200
          });
        }
        return new Response(JSON.stringify({ error: ['EQuery:Unknown asset pair'] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    const fallbackMarket = await resolveCronMarketData(spotRules.slice(1, 3), krakenFallbackAliasFetch, env, t0);
    expect(fallbackUrls.some(u => u.endsWith('pair=XDGUSD'))).toBe(true);
    expect(fallbackMarket.spotPrices?.DOGE?.price).toBeCloseTo(0.34);
    expect(fallbackMarket.spotPrices?.S).toBeUndefined();
  });

  it('C-09: commits cron dispatch atomically under lease/rule guards before pushing and resumes slow market pages without starvation', async () => {
    const id = makeIdentity(121);
    const auth = await loginAs(id);
    const devIos = makeDeviceE2eeKeyPair();
    const devAnd = makeDeviceE2eeKeyPair();
    const t0 = nowMs;

    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_c09_ios',
        platform: 'ios',
        privacyMode: 'private',
        e2eePublicKey: devIos.publicKeyB64Url,
        pushToken: VALID_APNS_TOKEN_A
      },
      auth.accessToken
    );
    await req(
      'PUT',
      '/v1/devices',
      {
        deviceId: 'dev_c09_zzz_and',
        platform: 'android',
        privacyMode: 'private',
        e2eePublicKey: devAnd.publicKeyB64Url,
        pushToken: VALID_FCM_TOKEN
      },
      auth.accessToken
    );

    const insertDirectRule = (ruleId: string, kind: string, category: string, paramsObj: Record<string, unknown>, cooldown = 60) => {
      d1.db
        .prepare(
          "INSERT INTO rules (profile_id, rule_id, kind, category, network, owner_device_id, status, params_json, cooldown_sec, expires_at, armed, created_at, updated_at) VALUES (?, ?, ?, ?, 'mainnet', 'dev_c09_ios', 'active', ?, ?, NULL, 1, ?, ?)"
        )
        .run(auth.profileId, ruleId, kind, category, JSON.stringify(paramsObj), cooldown, t0, t0);
    };

    // 1. Lease takeover while APNs/FCM push is in flight (threshold, terminal 1Click, cooldown, and margin dedup)
    const branches: Array<{
      ruleId: string;
      kind: string;
      category: string;
      network?: string;
      params: Record<string, unknown>;
    }> = [
      {
        ruleId: 'r_c09_thr',
        kind: 'spot_price_target',
        category: 'prices',
        params: { symbol: 'BTC', direction: 'above', targetPrice: '80000' }
      },
      {
        ruleId: 'r_c09_oc',
        kind: 'one_click_settlement',
        category: 'wallet',
        params: { depositAddress: 'near_c09_ok' }
      },
      {
        ruleId: 'r_c09_cd',
        kind: 'spot_pct_move_24h',
        category: 'prices',
        params: { symbol: 'BTC', direction: 'up', thresholdPct: '5' }
      },
      {
        ruleId: 'r_c09_mar',
        kind: 'perps_margin_health',
        category: 'perps',
        params: { burnerAddress: '0xdddddddddddddddddddddddddddddddddddddddd', cautionDistancePct: 15, urgentDistancePct: 8 }
      },
      {
        ruleId: 'r_c09_nt',
        kind: 'miden_notetag_wakeup',
        category: 'wallet',
        params: { prefix: 7, bitLength: 14 }
      },
      {
        ruleId: 'r_c09_pp',
        kind: 'perps_price_target',
        category: 'perps',
        params: { coin: 'ETH', direction: 'above', targetPrice: '1500' }
      },
      {
        ruleId: 'r_c09_ppct',
        kind: 'perps_pct_move_24h',
        category: 'perps',
        params: { coin: 'ETH', direction: 'up', thresholdPct: '5' }
      },
      {
        ruleId: 'r_c09_pfill',
        kind: 'perps_fill',
        category: 'perps',
        params: { burnerAddress: '0xdddddddddddddddddddddddddddddddddddddddd' }
      },
      {
        ruleId: 'r_c09_po',
        kind: 'prediction_odds_target',
        category: 'predictions',
        params: { outcomeId: 78, side: 0, direction: 'above', targetProbability: '50' }
      },
      {
        ruleId: 'r_c09_pf',
        kind: 'prediction_fill',
        category: 'predictions',
        params: { burnerAddress: '0xdddddddddddddddddddddddddddddddddddddddd' }
      },
      {
        ruleId: 'r_c09_ps',
        kind: 'prediction_settlement',
        category: 'predictions',
        params: { outcomeIds: [77] }
      }
    ];

    const emptyFetch = (async () => new Response('[]', { status: 200 })) as unknown as typeof fetch;
    for (let idx = 0; idx < branches.length; idx += 1) {
      const b = branches[idx]!;
      d1.db.prepare('DELETE FROM rules WHERE profile_id = ?').run(auth.profileId);
      d1.db.prepare('DELETE FROM inbox_events WHERE profile_id = ?').run(auth.profileId);
      d1.db.prepare('DELETE FROM deliveries WHERE profile_id = ?').run(auth.profileId);
      d1.db.prepare("DELETE FROM cron_locks WHERE lock_name = 'evaluator'").run();
      insertDirectRule(b.ruleId, b.kind, b.category, b.params, 600);

      // Re-add Android device last after 8 iOS devices fill PUSH_DISPATCH_CONCURRENCY so Android waits in queue
      const extraIosCount = idx === 0 ? 7 : 0;
      if (idx === 0) {
        d1.db
          .prepare("DELETE FROM devices WHERE profile_id = ? AND device_id = 'dev_c09_zzz_and'")
          .run(auth.profileId);
      }
      for (let e = 0; e < extraIosCount; e += 1) {
        const extraDev = makeDeviceE2eeKeyPair();
        const extraPut = await req(
          'PUT',
          '/v1/devices',
          {
            deviceId: `dev_c09_q_${e}`,
            platform: 'ios',
            privacyMode: 'private',
            e2eePublicKey: extraDev.publicKeyB64Url,
            pushToken: `${e}`.repeat(64)
          },
          auth.accessToken
        );
        expect(extraPut.status).toBe(200);
      }
      const andPut = await req(
        'PUT',
        '/v1/devices',
        {
          deviceId: 'dev_c09_zzz_and',
          platform: 'android',
          privacyMode: 'private',
          e2eePublicKey: devAnd.publicKeyB64Url,
          pushToken: VALID_FCM_TOKEN
        },
        auth.accessToken
      );
      expect(andPut.status).toBe(200);

      apnsCalls.length = 0;
      fcmCalls.length = 0;
      let tookOver = false;
      let successorTriggered = -1;
      let releaseFirstApns!: () => void;
      const firstApnsGate = new Promise<void>(resolve => {
        releaseFirstApns = resolve;
      });
      const racingTransports = {
        apns: async (url: string, init: RequestInit) => {
          if (!tookOver) {
            tookOver = true;
            // Supersede cron lease & run successor tick (while also unregistering queued Android device on idx === 0!)
            d1.db.prepare("DELETE FROM cron_locks WHERE lock_name = 'evaluator'").run();
            if (idx === 0) {
              await req('DELETE', '/v1/devices/dev_c09_zzz_and', undefined, auth.accessToken);
            }
            const envAllProviders: Env = {
              ...env,
              ONE_CLICK_API_URL: 'https://oneclick.invalid',
              MIDEN_NOTE_TAG_API_URL: 'https://miden.invalid'
            };
            const branchMockFetch = (async (input: RequestInfo | URL, fetchInit?: RequestInit) => {
              const u = decodeURIComponent(String(input));
              if (u.includes('binance.vision')) {
                return new Response(JSON.stringify([{ symbol: 'BTCUSDT', lastPrice: '90000', priceChangePercent: '8.0' }]), { status: 200 });
              }
              if (u.includes('oneclick')) {
                return new Response(JSON.stringify({ status: 'SUCCESS' }), { status: 200 });
              }
              if (u.includes('miden.invalid')) {
                return new Response(JSON.stringify({ matchedPrefixes: [7] }), { status: 200 });
              }
              if (u.includes('hyperliquid')) {
                const reqBody = JSON.parse(String(fetchInit?.body ?? '{}')) as { type?: string };
                if (reqBody.type === 'clearinghouseState') {
                  return new Response(JSON.stringify({ assetPositions: [{ position: { coin: 'ETH', szi: '1', entryPx: '2000', liquidationPx: '1960' } }] }), { status: 200 });
                }
                if (reqBody.type === 'userFillsByTime') {
                  return new Response(
                    JSON.stringify([
                      { coin: 'ETH', tid: 901 },
                      { coin: '#770', tid: 902 }
                    ]),
                    { status: 200 }
                  );
                }
                if (reqBody.type === 'outcomeMeta') {
                  return new Response(
                    JSON.stringify({
                      outcomes: [{ outcome: 77, settled: true }, { outcome: 78, yesPx: '0.75' }],
                      questions: [{ settledNamedOutcomes: [77] }]
                    }),
                    { status: 200 }
                  );
                }
                if (reqBody.type === 'spotMetaAndAssetCtxs') {
                  return new Response(JSON.stringify([{ tokens: [], universe: [] }, []]), { status: 200 });
                }
                return new Response(JSON.stringify([{ universe: [{ name: 'ETH' }] }, [{ markPx: '2000', prevDayPx: '1800' }]]), { status: 200 });
              }
              return new Response('{}', { status: 200 });
            }) as unknown as typeof fetch;
            const successor = await evaluateActiveRules(
              d1,
              envAllProviders,
              undefined,
              t0 + 60_000,
              transports,
              branchMockFetch
            );
            successorTriggered = successor.triggered;
            releaseFirstApns();
          } else if (idx === 0) {
            await firstApnsGate;
          }
          return transports.apns!(url, init);
        },
        fcm: transports.fcm
      };

      const worker1Fetch = (async (input: RequestInfo | URL, fetchInit?: RequestInit) => {
        const u = decodeURIComponent(String(input));
        if (u.includes('binance.vision')) {
          return new Response(JSON.stringify([{ symbol: 'BTCUSDT', lastPrice: '90000', priceChangePercent: '8.0' }]), { status: 200 });
        }
        if (u.includes('oneclick')) {
          return new Response(JSON.stringify({ status: 'SUCCESS' }), { status: 200 });
        }
        if (u.includes('miden.invalid')) {
          return new Response(JSON.stringify({ matchedPrefixes: [7] }), { status: 200 });
        }
        if (u.includes('hyperliquid')) {
          const reqBody = JSON.parse(String(fetchInit?.body ?? '{}')) as { type?: string };
          if (reqBody.type === 'clearinghouseState') {
            return new Response(JSON.stringify({ assetPositions: [{ position: { coin: 'ETH', szi: '1', entryPx: '2000', liquidationPx: '1960' } }] }), { status: 200 });
          }
          if (reqBody.type === 'userFillsByTime') {
            return new Response(
              JSON.stringify([
                { coin: 'ETH', tid: 901 },
                { coin: '#770', tid: 902 }
              ]),
              { status: 200 }
            );
          }
          if (reqBody.type === 'outcomeMeta') {
            return new Response(
              JSON.stringify({
                outcomes: [{ outcome: 77, settled: true }, { outcome: 78, yesPx: '0.75' }],
                questions: [{ settledNamedOutcomes: [77] }]
              }),
              { status: 200 }
            );
          }
          if (reqBody.type === 'spotMetaAndAssetCtxs') {
            return new Response(JSON.stringify([{ tokens: [], universe: [] }, []]), { status: 200 });
          }
          return new Response(JSON.stringify([{ universe: [{ name: 'ETH' }] }, [{ markPx: '2000', prevDayPx: '1800' }]]), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch;

      await evaluateActiveRules(
        d1,
        { ...env, ONE_CLICK_API_URL: 'https://oneclick.invalid', MIDEN_NOTE_TAG_API_URL: 'https://miden.invalid' },
        undefined,
        t0 + 10_000,
        racingTransports,
        worker1Fetch
      );
      const inboxRows = d1.db.prepare('SELECT event_id FROM inbox_events WHERE profile_id = ?').all(auth.profileId);
      expect(successorTriggered).toBe(0);
      expect(inboxRows).toHaveLength(1);
      if (idx === 0) {
        // Android device unregistered while queued behind iOS sends -> 0 stale FCM sends, and 8 total APNs pushes (worker1 only)
        expect(apnsCalls).toHaveLength(8);
        expect(fcmCalls.filter(c => !c.url.includes('oauth2.googleapis.com'))).toHaveLength(0);
        for (let e = 0; e < extraIosCount; e += 1) {
          d1.db.prepare('DELETE FROM devices WHERE profile_id = ? AND device_id = ?').run(auth.profileId, `dev_c09_q_${e}`);
        }
      } else {
        expect(apnsCalls).toHaveLength(1);
      }
    }

    // 1b. Lease loss right before atomic commit aborts batch cleanly with ZERO inbox_events, ZERO rule updates, ZERO pushes
    d1.db.prepare('DELETE FROM rules WHERE profile_id = ?').run(auth.profileId);
    d1.db.prepare('DELETE FROM inbox_events WHERE profile_id = ?').run(auth.profileId);
    d1.db.prepare("DELETE FROM cron_locks WHERE lock_name = 'evaluator'").run();
    insertDirectRule('r_c09_precommit_lease', 'spot_price_target', 'prices', { symbol: 'BTC', direction: 'above', targetPrice: '80000' });
    apnsCalls.length = 0;
    const origBatch = d1.batch.bind(d1);
    let corruptedOnce = false;
    const preCommitRaceDb: D1Database = {
      prepare: d1.prepare.bind(d1),
      dump: d1.dump.bind(d1),
      exec: d1.exec.bind(d1),
      withSession: d1.withSession.bind(d1),
      batch: async <T = unknown>(stmts: D1PreparedStatement[]) => {
        if (!corruptedOnce) {
          corruptedOnce = true;
          d1.db.prepare("UPDATE cron_locks SET lease_token = 'stolen_pre_batch', locked_until = ? WHERE lock_name = 'evaluator'").run(t0 + 200_000);
        }
        return origBatch<T>(stmts);
      }
    };
    const abortedRun = await evaluateActiveRules(
      preCommitRaceDb,
      env,
      undefined,
      t0 + 70_000,
      transports,
      (async () => new Response(JSON.stringify([{ symbol: 'BTCUSDT', lastPrice: '90000', priceChangePercent: '1.0' }]), { status: 200 })) as unknown as typeof fetch
    );
    expect(abortedRun.triggered).toBe(0);
    expect(apnsCalls).toHaveLength(0);
    expect(d1.db.prepare('SELECT event_id FROM inbox_events WHERE profile_id = ?').all(auth.profileId)).toHaveLength(0);
    expect(
      d1.db.prepare("SELECT status, armed FROM rules WHERE profile_id = ? AND rule_id = 'r_c09_precommit_lease'").get(auth.profileId)
    ).toEqual({ status: 'active', armed: 1 });

    // 2. Concurrent same-ID params edit during slow market I/O must prevent stale evaluation from firing edited rule
    d1.db.prepare('DELETE FROM rules WHERE profile_id = ?').run(auth.profileId);
    d1.db.prepare('DELETE FROM inbox_events WHERE profile_id = ?').run(auth.profileId);
    d1.db.prepare("DELETE FROM cron_locks WHERE lock_name = 'evaluator'").run();
    insertDirectRule('r_c09_edit_race', 'spot_price_target', 'prices', { symbol: 'BTC', direction: 'above', targetPrice: '80000' });
    apnsCalls.length = 0;
    const editRaceFetch = (async () => {
      await req(
        'PUT',
        '/v1/rules/sync',
        {
          deviceId: 'dev_c09_ios',
          rules: [
            {
              id: 'r_c09_edit_race',
              kind: 'spot_price_target',
              category: 'prices',
              network: 'mainnet',
              status: 'active',
              params: { symbol: 'BTC', direction: 'above', targetPrice: '150000' },
              cooldownSec: 60,
              updatedAt: t0 + 500
            }
          ]
        },
        auth.accessToken
      );
      return new Response(JSON.stringify([{ symbol: 'BTCUSDT', lastPrice: '90000', priceChangePercent: '1.0' }]), { status: 200 });
    }) as unknown as typeof fetch;
    const editRaceRes = await evaluateActiveRules(d1, env, undefined, t0 + 80_000, transports, editRaceFetch);
    expect(editRaceRes.triggered).toBe(0);
    expect(apnsCalls).toHaveLength(0);
    expect(
      d1.db.prepare("SELECT status, armed FROM rules WHERE profile_id = ? AND rule_id = 'r_c09_edit_race'").get(auth.profileId)
    ).toEqual({ status: 'active', armed: 1 });

    // 3. Slow market-data page prioritizes earlier rules (leading prediction before trailing slow burners) and resumes across ticks without skipping unresolved rules or starving trailing rules
    d1.db.prepare('DELETE FROM rules WHERE profile_id = ?').run(auth.profileId);
    d1.db.prepare('DELETE FROM inbox_events WHERE profile_id = ?').run(auth.profileId);
    d1.db.prepare("DELETE FROM cron_progress WHERE job_name = 'evaluator'").run();
    d1.db.prepare("DELETE FROM cron_locks WHERE lock_name = 'evaluator'").run();

    insertDirectRule('r_c09_00_pred', 'prediction_odds_target', 'predictions', { outcomeId: 77, side: 0, direction: 'above', targetProbability: '50' });
    for (let i = 1; i <= 8; i += 1) {
      const burnerAddr = `0x${String(i).repeat(40)}`;
      insertDirectRule(`r_c09_${String(i).padStart(2, '0')}_mar`, 'perps_margin_health', 'perps', {
        burnerAddress: burnerAddr,
        cautionDistancePct: 15,
        urgentDistancePct: 8
      });
    }
    insertDirectRule('r_c09_95_fill', 'perps_fill', 'perps', { burnerAddress: `0x${'9'.repeat(40)}` });
    insertDirectRule('r_c09_96_oc', 'one_click_settlement', 'wallet', { depositAddress: 'near_c09_slow' });
    insertDirectRule('r_c09_97_nt', 'miden_notetag_wakeup', 'wallet', { prefix: 9, bitLength: 14 });
    d1.db
      .prepare(
        "INSERT INTO rules (profile_id, rule_id, kind, category, network, owner_device_id, status, params_json, cooldown_sec, expires_at, armed, created_at, updated_at) VALUES (?, 'r_c09_98_test_pp', 'perps_price_target', 'perps', 'testnet', 'dev_c09_ios', 'active', '{\"coin\":\"ETH\",\"direction\":\"above\",\"targetPrice\":\"1500\"}', 60, NULL, 1, ?, ?)"
      )
      .run(auth.profileId, t0, t0);
    insertDirectRule('r_c09_99_spot', 'spot_price_target', 'prices', { symbol: 'ETH', direction: 'above', targetPrice: '2000' });

    let fakeWallMs = Date.now();
    const wallSpy = jest.spyOn(Date, 'now').mockImplementation(() => fakeWallMs);
    const seenBurnersAllTicks: string[] = [];
    try {
      const envSlow: Env = {
        ...env,
        ONE_CLICK_API_URL: 'https://oneclick.invalid',
        MIDEN_NOTE_TAG_API_URL: 'https://miden.invalid'
      };
      const slowPageFetch = (async (input: RequestInfo | URL, fetchInit?: RequestInit) => {
        const u = decodeURIComponent(String(input));
        if (u.includes('binance.vision')) {
          return new Response(JSON.stringify([{ symbol: 'ETHUSDT', lastPrice: '3000', priceChangePercent: '2.0' }]), { status: 200 });
        }
        if (u.includes('oneclick')) {
          return new Response(JSON.stringify({ status: 'SUCCESS' }), { status: 200 });
        }
        if (u.includes('miden.invalid')) {
          return new Response(JSON.stringify({ matchedPrefixes: [9] }), { status: 200 });
        }
        if (u.includes('hyperliquid')) {
          const reqBody = JSON.parse(String(fetchInit?.body ?? '{}')) as { type?: string; user?: string };
          if (reqBody.type === 'outcomeMeta') {
            return new Response(JSON.stringify({ outcomes: [{ outcome: 77, yesPx: '0.75' }], questions: [] }), { status: 200 });
          }
          if (reqBody.type === 'spotMetaAndAssetCtxs') {
            return new Response(JSON.stringify([{ tokens: [], universe: [] }, []]), { status: 200 });
          }
          if (reqBody.type === 'metaAndAssetCtxs') {
            return new Response(JSON.stringify([{ universe: [{ name: 'ETH' }] }, [{ markPx: '2500', prevDayPx: '2400' }]]), { status: 200 });
          }
          if (reqBody.type === 'userFillsByTime') {
            return new Response(JSON.stringify([{ coin: 'ETH', tid: 995 }]), { status: 200 });
          }
          if (reqBody.type === 'clearinghouseState' && reqBody.user) {
            seenBurnersAllTicks.push(reqBody.user);
            fakeWallMs += 8_000;
            const isTargetBurner = reqBody.user === `0x${'7'.repeat(40)}`;
            return new Response(
              JSON.stringify({
                assetPositions: [{ position: { coin: 'ETH', szi: '1', entryPx: '2500', liquidationPx: isTargetBurner ? '2450' : '1000' } }]
              }),
              { status: 200 }
            );
          }
        }
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch;

      apnsCalls.length = 0;
      const tick1 = await evaluateActiveRules(d1, envSlow, undefined, t0 + 100_000, transports, slowPageFetch);
      // Prioritized rule 0 (r_c09_00_pred) MUST fire on tick 1 instead of being starved behind slow burners, and progress advances!
      expect(tick1.triggered).toBeGreaterThanOrEqual(1);
      expect(apnsCalls.some(c => c.body.ruleId === 'r_c09_00_pred')).toBe(true);
      // Trailing fill, 1Click, NoteTag, testnet perps, and ETH spot must NOT be skipped in tick 1 (waiting cleanly behind cursor)
      expect(apnsCalls.some(c => c.body.ruleId === 'r_c09_95_fill')).toBe(false);
      expect(apnsCalls.some(c => c.body.ruleId === 'r_c09_96_oc')).toBe(false);
      expect(apnsCalls.some(c => c.body.ruleId === 'r_c09_97_nt')).toBe(false);
      expect(apnsCalls.some(c => c.body.ruleId === 'r_c09_98_test_pp')).toBe(false);
      expect(apnsCalls.some(c => c.body.ruleId === 'r_c09_99_spot')).toBe(false);

      for (let step = 0; step < 6; step += 1) {
        if (!d1.db.prepare("SELECT 1 FROM cron_progress WHERE job_name = 'evaluator'").get()) break;
        await evaluateActiveRules(d1, envSlow, undefined, t0 + 110_000 + step * 10_000, transports, slowPageFetch);
      }
      expect(d1.db.prepare("SELECT * FROM cron_progress WHERE job_name = 'evaluator'").get()).toBeUndefined();
      // Every burner including #7 and trailing fill/1Click/NoteTag/testnet perps/ETH spot rules MUST execute & fire without getting skipped!
      expect(seenBurnersAllTicks).toContain(`0x${'7'.repeat(40)}`);
      expect(apnsCalls.some(c => c.body.ruleId === 'r_c09_07_mar')).toBe(true);
      expect(apnsCalls.some(c => c.body.ruleId === 'r_c09_95_fill')).toBe(true);
      expect(apnsCalls.some(c => c.body.ruleId === 'r_c09_96_oc')).toBe(true);
      expect(apnsCalls.some(c => c.body.ruleId === 'r_c09_97_nt')).toBe(true);
      expect(apnsCalls.some(c => c.body.ruleId === 'r_c09_98_test_pp')).toBe(true);
      expect(apnsCalls.some(c => c.body.ruleId === 'r_c09_99_spot')).toBe(true);

      // Leading slow burner leaves <8s budget for trailing prediction outcomeMeta -> remainingBudgetMs clamps AbortSignal.timeout below 8_000ms
      d1.db.prepare('DELETE FROM rules WHERE profile_id = ?').run(auth.profileId);
      d1.db.prepare("DELETE FROM cron_progress WHERE job_name = 'evaluator'").run();
      d1.db.prepare("DELETE FROM cron_locks WHERE lock_name = 'evaluator'").run();
      insertDirectRule('r_c09_z0_mar', 'perps_margin_health', 'perps', {
        burnerAddress: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        cautionDistancePct: 15,
        urgentDistancePct: 8
      });
      insertDirectRule('r_c09_z1_pred', 'prediction_odds_target', 'predictions', {
        outcomeId: 88,
        side: 0,
        direction: 'above',
        targetProbability: '50'
      });
      let latestTimeout: number | undefined;
      let outcomeTimeout: number | undefined;
      const origTimeout = AbortSignal.timeout;
      const timeoutSpy = jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        latestTimeout = ms;
        return origTimeout(ms);
      });
      try {
        await evaluateActiveRules(
          d1,
          env,
          undefined,
          t0 + 200_000,
          transports,
          (async (input: RequestInfo | URL, fetchInit?: RequestInit) => {
            if (String(input).includes('hyperliquid')) {
              const reqBody = JSON.parse(String(fetchInit?.body ?? '{}')) as { type?: string };
              if (reqBody.type === 'clearinghouseState') {
                fakeWallMs += 20_000;
                return new Response(JSON.stringify({ assetPositions: [] }), { status: 200 });
              }
              if (reqBody.type === 'outcomeMeta') {
                outcomeTimeout = latestTimeout;
                return new Response(JSON.stringify({ outcomes: [{ outcome: 88, yesPx: '0.2' }], questions: [] }), { status: 200 });
              }
              if (reqBody.type === 'spotMetaAndAssetCtxs') {
                return new Response(JSON.stringify([{ tokens: [], universe: [] }, []]), { status: 200 });
              }
              return new Response(JSON.stringify([{ universe: [] }, []]), { status: 200 });
            }
            return new Response('{}', { status: 200 });
          }) as unknown as typeof fetch
        );
        expect(outcomeTimeout).toBe(5_000);
      } finally {
        timeoutSpy.mockRestore();
      }
    } finally {
      wallSpy.mockRestore();
      void emptyFetch;
    }
  });
});
