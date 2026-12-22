import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';

import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { WalletMessageType } from 'lib/shared/types';
import { getIntercom } from 'lib/store';

import { encryptAlertPayloadEnvelope } from './__tests__/e2ee-test-helper';
import {
  AlertsApiClient,
  AlertsApiError,
  AlertsVaultSigner,
  accountRefForPublicKey,
  createIntercomAlertsVaultSigner,
  decryptRemoteAlertPayload,
  getOrCreateAlertsDeviceId,
  isActiveAlertsDevice,
  isLoopbackHttpUrl,
  isRemoteAlertsEligible,
  isValidAlertsServiceUrl,
  readRemoteInboxPages,
  resolveAlertsApiUrl,
  scopeWatchRuleIdForDevice,
  scopeWatchRulesForDevice
} from './api-client';
import { ALERTS_DEVICE_ID_KEY, ALERTS_STORE_STORAGE_KEY, createDefaultAlertPreferences } from './constants';
import {
  alertsE2eePublicKeyFromSecret,
  decryptAlertPayloadEnvelope,
  fromBase64Url,
  generateAlertsE2eeSecretKey
} from './crypto';
import { MAX_ALERTS_DEVICE_RETIREMENTS, useAlertsStore } from './store';
import type { AlertRule } from './types';

jest.mock('lib/store', () => ({
  getIntercom: jest.fn()
}));

const mockStorage = new Map<string, unknown>();
let mockBeforeDeviceIdRead: (() => Promise<void>) | undefined;

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: async (keys: string[]) => {
      if (mockBeforeDeviceIdRead) await mockBeforeDeviceIdRead();
      return Object.fromEntries(keys.map(k => [k, mockStorage.get(k)]));
    },
    set: async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) mockStorage.set(k, v);
    },
    remove: async (keys: string[]) => {
      for (const k of keys) mockStorage.delete(k);
    }
  })
}));

function makeSnapshot(alertsPush: boolean, serviceUrl = 'https://alerts.bread.example'): BridgeConfigSnapshot {
  return {
    status: 'ready',
    network: 'mainnet',
    lastFetch: { at: 1000, ok: true },
    derived: null,
    config: {
      features: { alertsPush },
      alerts: {
        serviceUrl,
        platforms: { ios: true, android: true, extension: true, desktop: true }
      }
    } as any
  };
}

describe('alerts API client & triple-gate zero egress', () => {
  beforeEach(() => {
    mockStorage.clear();
    useAlertsStore.getState().reset();
  });

  it('enforces the triple gate, HTTPS-only production remote-config, and loopback-only env override', () => {
    const enabledPrefs = { ...createDefaultAlertPreferences(), enabled: true, remotePushOptIn: true };
    const offPrefs = { ...createDefaultAlertPreferences(), enabled: true, remotePushOptIn: false };

    expect(isRemoteAlertsEligible({ remoteConfig: makeSnapshot(true), preferences: offPrefs, platform: 'ios' })).toBe(
      false
    );
    expect(
      isRemoteAlertsEligible({ remoteConfig: makeSnapshot(false), preferences: enabledPrefs, platform: 'ios' })
    ).toBe(false);
    // Remote kill switch overrides even loopback env URL
    expect(resolveAlertsApiUrl(makeSnapshot(false), 'extension', 'http://127.0.0.1:8788')).toBeNull();
    // Arbitrary non-loopback env URL is rejected
    expect(resolveAlertsApiUrl(makeSnapshot(true), 'extension', 'https://attacker.example')).toBeNull();
    // Production remoteConfig rejects insecure http://localhost without envOverride
    expect(resolveAlertsApiUrl(makeSnapshot(true, 'http://localhost:8788'), 'extension', '')).toBeNull();

    // Explicit E2E build flags (MIDEN_E2E_TEST=true + MIDEN_REMOTE_CONFIG_URL) permit loopback remote-config URLs
    const prevE2e = process.env.MIDEN_E2E_TEST;
    const prevRemote = process.env.MIDEN_REMOTE_CONFIG_URL;
    try {
      process.env.MIDEN_E2E_TEST = 'true';
      process.env.MIDEN_REMOTE_CONFIG_URL = 'http://127.0.0.1:8551';
      expect(resolveAlertsApiUrl(makeSnapshot(true, 'http://127.0.0.1:8788'), 'extension', '')).toBe(
        'http://127.0.0.1:8788'
      );
      process.env.MIDEN_E2E_TEST = 'false';
      expect(resolveAlertsApiUrl(makeSnapshot(true, 'http://127.0.0.1:8788'), 'extension', '')).toBeNull();
    } finally {
      if (prevE2e === undefined) delete process.env.MIDEN_E2E_TEST;
      else process.env.MIDEN_E2E_TEST = prevE2e;
      if (prevRemote === undefined) delete process.env.MIDEN_REMOTE_CONFIG_URL;
      else process.env.MIDEN_REMOTE_CONFIG_URL = prevRemote;
    }

    expect(isValidAlertsServiceUrl('https://alerts.bread.example?x=1', false)).toBe(false);
    expect(isValidAlertsServiceUrl('https://alerts.bread.example#frag', false)).toBe(false);
    expect(resolveAlertsApiUrl(makeSnapshot(true), 'extension', 'http://127.0.0.1:8788')).toBe('http://127.0.0.1:8788');
    expect(isLoopbackHttpUrl('http://localhost:8788')).toBe(true);
    expect(isLoopbackHttpUrl('http://example.com')).toBe(false);
  });

  it('uses Vault E2EE keys (zero plaintext private key in storage), guards lock races, and avoids retrying non-idempotent POSTs', async () => {
    const priv = new Uint8Array(32).fill(9);
    const pub = bytesToHex(secp256k1.getPublicKey(priv, true));
    const e2eePriv = generateAlertsE2eeSecretKey();
    const e2eePubB64Url = alertsE2eePublicKeyFromSecret(e2eePriv);
    const fetchMock = jest.fn();

    const signer = {
      getPublicKey: async () => pub,
      signLogin: async (msg: string) =>
        bytesToHex(secp256k1.sign(sha256(utf8ToBytes(msg)), priv, { prehash: false }).toCompactRawBytes()),
      getE2eePublicKey: async () => e2eePubB64Url,
      decryptEnvelope: async (env: string, ctx: { profileId: string; deviceId: string; eventId: string }) =>
        decryptAlertPayloadEnvelope(env, e2eePriv, ctx)
    };

    const client = new AlertsApiClient({
      signer,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepMs: async () => {}
    });

    const prefsOff = createDefaultAlertPreferences();
    expect(
      await client.registerDevice(
        { remoteConfig: makeSnapshot(true), preferences: prefsOff, platform: 'ios' },
        { privacyMode: 'private' }
      )
    ).toEqual({ registered: false, skipped: 'disabled' });
    expect(fetchMock).not.toHaveBeenCalled();

    const prefsOn = { ...prefsOff, remotePushOptIn: true };
    const ctx = {
      remoteConfig: makeSnapshot(true),
      preferences: prefsOn,
      platform: 'ios' as const,
      envOverride: 'http://127.0.0.1:8788'
    };

    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'n_1' }) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ accessToken: 'jwt_1', expiresIn: 3600, profileId: 'prof_1' })
      })
      // PUT /v1/devices is idempotent -> retries 503 then succeeds
      .mockResolvedValueOnce({ ok: false, status: 503, text: async () => JSON.stringify({ error: 'busy' }) })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) });

    const reg = await client.registerDevice(ctx, {
      platform: 'ios',
      pushToken: 'a'.repeat(64),
      privacyMode: 'private',
      quietHours: prefsOn.quietHours,
      accountPublicKey: 'pk_a'
    });
    expect(reg.registered).toBe(true);
    expect(useAlertsStore.getState().remoteSyncState.lastSyncedPrivacyMode).toBe('private');
    // Zero plaintext E2EE private keys persisted in platform storage!
    expect(mockStorage.has('wallet_alerts_e2ee_keypair:v1')).toBe(false);

    // Non-idempotent POST /v1/profile/test-push must NOT retry on 503
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503, text: async () => JSON.stringify({ error: 'busy' }) });
    await expect(client.sendTestPush(ctx, reg.deviceId)).rejects.toThrow(AlertsApiError);
    expect(fetchMock).toHaveBeenCalledTimes(5);

    // Vault-backed E2EE decryption check
    const env = encryptAlertPayloadEnvelope(
      { detailedTitle: 'Margin urgent', detailedBody: 'Act now', route: '/perps/position/BTC?action=add-margin' },
      fromBase64Url(e2eePubB64Url),
      { profileId: 'prof_1', deviceId: reg.deviceId!, eventId: 'evt_rem_1' }
    );
    expect(
      await client.decryptInboxEnvelope(env, {
        profileId: 'prof_1',
        deviceId: reg.deviceId!,
        eventId: 'evt_rem_1'
      })
    ).toEqual({
      detailedTitle: 'Margin urgent',
      detailedBody: 'Act now',
      route: '/perps/position/BTC?action=add-margin'
    });

    // ClearSession during in-flight login aborts adopting token
    client.clearSession();
    fetchMock.mockImplementationOnce(async () => {
      client.clearSession();
      return { ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'n_2' }) };
    });
    await expect(client.ensureAuthenticated('http://127.0.0.1:8788')).rejects.toThrow();

    // Best-effort profile delete
    client.clearSession();
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'n_3' }) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ accessToken: 'jwt_2', expiresIn: 3600, profileId: 'prof_1' })
      })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ deleted: true }) });
    await expect(
      client.deleteRemoteProfileBestEffort(ctx.remoteConfig, {
        platform: 'ios',
        envOverride: ctx.envOverride,
        timeoutMs: 0
      })
    ).resolves.toBe(true);
    expect(useAlertsStore.getState().remoteSyncState.profileRegistered).toBe(false);
  });

  it('covers URL validation, REST endpoints, 401 refresh, nonce retry, intercom signer, and deviceId locking', async () => {
    expect(isLoopbackHttpUrl('not-a-url')).toBe(false);
    expect(isLoopbackHttpUrl('http://user:pass@localhost:8788')).toBe(false);
    expect(isValidAlertsServiceUrl('not-a-url', true)).toBe(false);
    expect(resolveAlertsApiUrl(makeSnapshot(true, ''), 'extension', '')).toBeNull();
    expect(resolveAlertsApiUrl(makeSnapshot(true), 'extension', '')).toBe('https://alerts.bread.example');

    // Intercom vault signer adapter
    const mockReq = jest
      .fn()
      .mockResolvedValueOnce({ type: WalletMessageType.GetAlertsPublicKeyResponse, publicKey: 'pk_hex' })
      .mockResolvedValueOnce({ type: WalletMessageType.SignAlertsLoginResponse, signatureHex: 'sig_hex' })
      .mockResolvedValueOnce({ type: WalletMessageType.GetAlertsE2eePublicKeyResponse, publicKeyB64Url: 'e2ee_pub' })
      .mockResolvedValueOnce({ type: WalletMessageType.DecryptAlertEnvelopeResponse, payload: { a: 1 } })
      .mockResolvedValueOnce({ type: 'UNEXPECTED' });
    (getIntercom as jest.Mock).mockReturnValue({ request: mockReq });

    const intercomSigner = createIntercomAlertsVaultSigner();
    expect(await intercomSigner.getPublicKey()).toBe('pk_hex');
    expect(await intercomSigner.signLogin('msg')).toBe('sig_hex');
    expect(await intercomSigner.getE2eePublicKey()).toBe('e2ee_pub');
    expect(await intercomSigner.decryptEnvelope('env', { profileId: 'p', deviceId: 'd', eventId: 'e' })).toEqual({
      a: 1
    });
    expect(await intercomSigner.getPublicKey()).toBeNull();

    // Device ID generation with navigator.locks + storage fallback
    const origNav = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { locks: { request: async (_k: string, fn: () => Promise<void>) => fn() } }
    });
    const [d1, d2] = await Promise.all([getOrCreateAlertsDeviceId(), getOrCreateAlertsDeviceId()]);
    expect(d1).toBe(d2);
    expect(await getOrCreateAlertsDeviceId()).toBe(d1);
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });

    const fetchMock = jest.fn();
    let clock = 1_000_000;
    const priv = new Uint8Array(32).fill(5);
    const pub = bytesToHex(secp256k1.getPublicKey(priv, true));
    const e2eePriv = generateAlertsE2eeSecretKey();
    const signer = {
      getPublicKey: async () => pub,
      signLogin: async (msg: string) =>
        bytesToHex(secp256k1.sign(sha256(utf8ToBytes(msg)), priv, { prehash: false }).toCompactRawBytes()),
      getE2eePublicKey: async () => alertsE2eePublicKeyFromSecret(e2eePriv),
      decryptEnvelope: async () => {
        throw new Error('decrypt boom');
      }
    };
    const client = new AlertsApiClient({
      signer,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepMs: async () => {},
      nowMs: () => clock
    });

    // Disabled / missing endpoint early-returns across methods
    const disabledCtx = {
      remoteConfig: makeSnapshot(false),
      preferences: createDefaultAlertPreferences(),
      platform: 'ios' as const
    };
    expect(await client.syncRules(disabledCtx, [])).toEqual({ synced: 0, skipped: 'disabled' });
    expect(await client.deleteRule(disabledCtx, 'r1')).toBe(false);
    expect(await client.snoozeRule(disabledCtx, 'r1', 1000)).toBe(false);
    expect(await client.fetchInbox(disabledCtx)).toEqual({ items: [] });
    expect(await client.ackInbox(disabledCtx, [])).toBe(true);
    expect(await client.ackInbox(disabledCtx, ['a1'])).toBe(false);
    expect(await client.sendTestPush(disabledCtx)).toEqual({ sent: false, delivered: 0 });
    expect(await client.unregisterDevice(makeSnapshot(false), d1, 'ios')).toBe(false);
    expect(await client.deleteRemoteProfileBestEffort(makeSnapshot(true))).toBe(false);

    // Nonce retry on first attempt + GET/PUT/POST/DELETE coverage + 401 refresh
    const enabledCtx = {
      remoteConfig: makeSnapshot(true),
      preferences: { ...createDefaultAlertPreferences(), remotePushOptIn: true },
      platform: 'ios' as const,
      envOverride: 'http://127.0.0.1:8788'
    };

    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'n1' }) })
      .mockResolvedValueOnce({ ok: false, status: 400, text: async () => JSON.stringify({ error: 'nonce_invalid' }) })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'n2' }) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ accessToken: 't1', expiresIn: 600, profileId: 'p1' })
      })
      // PUT /v1/rules/sync
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' })
      // DELETE /v1/rules/r1 -> 401 triggers force re-auth
      .mockResolvedValueOnce({ ok: false, status: 401, text: async () => '{}' })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'n3' }) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ accessToken: 't2', expiresIn: 600, profileId: 'p1' })
      })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' })
      // snoozeRule, fetchInbox, ackInbox, unregisterDevice
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ items: [{ id: 'ev1' }], profileId: 'p1' })
      })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{"deleted":true}' });

    const syncRes = await client.syncRules(enabledCtx, [
      {
        id: 'r1',
        kind: 'spot_price_target',
        category: 'prices',
        network: 'testnet',
        status: 'active',
        params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
        cooldownSec: 60,
        expiresAt: 99999999,
        snoozedUntilMs: 8888,
        triggerCount: 0,
        createdAt: 1,
        updatedAt: 2
      },
      {
        id: 'r_local_only',
        kind: 'perps_fill',
        category: 'perps',
        network: 'testnet',
        status: 'active',
        params: { burnerAddress: '0x0' },
        cooldownSec: 60,
        triggerCount: 0,
        createdAt: 1,
        updatedAt: 2
      }
    ]);
    expect(syncRes).toEqual({ synced: 1 });
    expect(client.getProfileId()).toBe('p1');
    expect(await client.deleteRule(enabledCtx, 'r1')).toBe(true);
    expect(await client.snoozeRule(enabledCtx, 'r1', 3600_000)).toBe(true);
    expect(await client.fetchInbox(enabledCtx, 1234.5)).toEqual({ items: [{ id: 'ev1' }], profileId: 'p1' });
    expect(await client.ackInbox(enabledCtx, ['ev1'])).toBe(true);
    const inboxGetCall = fetchMock.mock.calls.find(([input]) => String(input).includes('/v1/inbox?'));
    expect(String(inboxGetCall?.[0])).toContain(`deviceId=${encodeURIComponent(d1)}`);
    const inboxAckCall = fetchMock.mock.calls.find(([input]) => String(input).endsWith('/v1/inbox/ack'));
    expect(JSON.parse(String(inboxAckCall?.[1]?.body))).toEqual({ ids: ['ev1'], deviceId: d1 });
    useAlertsStore.getState().setRemoteSyncState({ registeredEndpoint: enabledCtx.envOverride });
    expect(await client.unregisterDevice(enabledCtx.remoteConfig, d1, 'ios', enabledCtx.envOverride)).toBe(true);
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' });
    expect(await client.reactivateRule(enabledCtx, 'r1')).toBe(true);
    expect(await client.reactivateRule(disabledCtx, 'r1')).toBe(false);
    expect(await client.decryptInboxEnvelope('bad', { profileId: 'p', deviceId: 'd', eventId: 'e' })).toBeNull();

    // Verify burnerWatchOptIn and noteTagWakeupOptIn gate burner/notetag rule kinds in syncRules
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' });
    const gatedRules = [
      {
        id: 'r_spot_g',
        kind: 'spot_price_target' as const,
        category: 'prices' as const,
        network: 'testnet',
        status: 'active' as const,
        params: { symbol: 'BTC', direction: 'above' as const, targetPrice: '100000' },
        cooldownSec: 60,
        triggerCount: 0,
        createdAt: 1,
        updatedAt: 2
      },
      {
        id: 'r_burner_g',
        kind: 'perps_fill' as const,
        category: 'perps' as const,
        network: 'testnet',
        status: 'active' as const,
        params: { burnerAddress: '0x0000000000000000000000000000000000000001' },
        cooldownSec: 60,
        triggerCount: 0,
        createdAt: 1,
        updatedAt: 2
      },
      {
        id: 'r_notetag_g',
        kind: 'miden_notetag_wakeup' as const,
        category: 'wallet' as const,
        network: 'testnet',
        status: 'active' as const,
        params: { prefix: 42, bitLength: 14 },
        cooldownSec: 60,
        triggerCount: 0,
        createdAt: 1,
        updatedAt: 2
      }
    ];
    expect(await client.syncRules(enabledCtx, gatedRules)).toEqual({ synced: 1 });
    expect(
      await client.syncRules(
        {
          ...enabledCtx,
          preferences: { ...enabledCtx.preferences, burnerWatchOptIn: true, noteTagWakeupOptIn: true }
        },
        gatedRules
      )
    ).toEqual({ synced: 3 });

    // Token expiry triggers refresh on next authed call; also test fetchInbox without since + network failure
    clock += 700_000;
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'n_exp' }) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ accessToken: 't3', expiresIn: 600, profileId: 'p1' })
      })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({}) })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ sent: true, delivered: 1 }) });
    expect(await client.fetchInbox(enabledCtx)).toEqual({ items: [] });
    expect(await client.sendTestPush(enabledCtx)).toEqual({ sent: true, delivered: 1 });

    // Network rejection retries idempotent GET up to 3 times and throws network_error / Error
    fetchMock.mockRejectedValue('raw string failure');
    await expect(client.fetchInbox(enabledCtx)).rejects.toThrow(AlertsApiError);

    // Aborted signal aborts request immediately without retry
    const ac = new AbortController();
    ac.abort(new Error('cancelled'));
    await expect(client.ensureAuthenticated('http://127.0.0.1:8788', true, ac.signal)).rejects.toBeDefined();

    // Locked signer returns skipped: locked on registerDevice and null decrypt via top-level helper
    expect(await decryptRemoteAlertPayload('bad', { profileId: 'p', deviceId: 'd', eventId: 'e' })).toBeNull();
    const lockedClient = new AlertsApiClient({
      signer: {
        getPublicKey: async () => pub,
        signLogin: async () => null,
        getE2eePublicKey: async () => null,
        decryptEnvelope: async () => null
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepMs: async () => {}
    });
    expect(await lockedClient.registerDevice(enabledCtx, { privacyMode: 'private' })).toEqual({
      registered: false,
      skipped: 'locked'
    });
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'n_fail' }) });
    await expect(lockedClient.ensureAuthenticated('http://127.0.0.1:8788')).rejects.toThrow('Unable to sign');

    // Missing publicKey, persistent nonce_invalid failure, concurrent ensureAuthenticated dedup, and non-JSON 500 error
    const noKeyClient = new AlertsApiClient({
      signer: { ...signer, getPublicKey: async () => null },
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepMs: async () => {}
    });
    await expect(noKeyClient.ensureAuthenticated('http://127.0.0.1:8788')).rejects.toThrow(
      'Alerts identity key is locked'
    );

    const freshClient = new AlertsApiClient({
      signer,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepMs: async () => {}
    });
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'n_a' }) })
      .mockResolvedValueOnce({ ok: false, status: 400, text: async () => JSON.stringify({ error: 'nonce_invalid' }) })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'n_b' }) })
      .mockResolvedValueOnce({ ok: false, status: 400, text: async () => JSON.stringify({ error: 'nonce_invalid' }) });
    await expect(freshClient.ensureAuthenticated('http://127.0.0.1:8788')).rejects.toThrow(AlertsApiError);

    // Non-JSON text + 500 -> fallback http_500 code & registerDevice with apnsToken & no quietHours
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'n_c' }) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ accessToken: 'jwt_c', expiresIn: 600, profileId: 'p_c' })
      });
    const [tA, tB] = await Promise.all([
      freshClient.ensureAuthenticated('http://127.0.0.1:8788'),
      freshClient.ensureAuthenticated('http://127.0.0.1:8788')
    ]);
    expect(tA).toBe('jwt_c');
    expect(tB).toBe('jwt_c');

    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => 'not-json-body' });
    expect(
      (await freshClient.registerDevice(enabledCtx, { privacyMode: 'rich', apnsToken: 'apns_1' })).registered
    ).toBe(true);

    // 500 non-JSON retries 3 times then throws http_500
    fetchMock.mockResolvedValue({ ok: false, status: 500, text: async () => 'upstream crash' });
    await expect(freshClient.fetchInbox(enabledCtx)).rejects.toMatchObject({ status: 500, code: 'http_500' });
    expect(
      await freshClient.deleteRemoteProfileBestEffort(enabledCtx.remoteConfig, {
        platform: 'ios',
        envOverride: enabledCtx.envOverride,
        timeoutMs: 25
      })
    ).toBe(false);

    // getOrCreateAlertsDeviceId without navigator.locks & without randomUUID
    const origNav2 = globalThis.navigator;
    const origUUID = globalThis.crypto.randomUUID;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: undefined });
    Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: undefined });
    mockStorage.clear();
    expect(await getOrCreateAlertsDeviceId()).toMatch(/^dev_/);
    Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: origUUID });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav2 });

    // Exercise default platform omitted branches & storage read/write error fallback + intercom nulls
    mockReq.mockResolvedValue({ type: 'WRONG' });
    expect(await intercomSigner.signLogin('m')).toBeNull();
    expect(await intercomSigner.getE2eePublicKey()).toBeNull();
    expect(await intercomSigner.decryptEnvelope('e', { profileId: 'p', deviceId: 'd', eventId: 'e' })).toBeNull();

    const noPlatformDisabled = {
      remoteConfig: makeSnapshot(false),
      preferences: createDefaultAlertPreferences(),
      envOverride: 'http://127.0.0.1:8788'
    };
    expect((await freshClient.registerDevice(noPlatformDisabled, { privacyMode: 'private' })).registered).toBe(false);
    expect(await freshClient.syncRules(noPlatformDisabled, [])).toEqual({ synced: 0, skipped: 'disabled' });
    expect(await freshClient.deleteRule(noPlatformDisabled, 'r1')).toBe(false);
    expect(await freshClient.snoozeRule(noPlatformDisabled, 'r1', 100)).toBe(false);
    expect(await freshClient.reactivateRule(noPlatformDisabled, 'r1')).toBe(false);
    expect(
      await freshClient.reactivateRule(
        {
          remoteConfig: makeSnapshot(true, ''),
          preferences: { ...createDefaultAlertPreferences(), remotePushOptIn: true },
          envOverride: ''
        },
        'r1'
      )
    ).toBe(false);
    expect(await freshClient.fetchInbox(noPlatformDisabled)).toEqual({ items: [] });
    expect(await freshClient.ackInbox(noPlatformDisabled, ['x'])).toBe(false);
    expect(await freshClient.sendTestPush(noPlatformDisabled)).toEqual({ sent: false, delivered: 0 });
    expect(await freshClient.unregisterDevice(makeSnapshot(false), 'dev_1')).toBe(false);
    expect(await freshClient.deleteRemoteProfileBestEffort(makeSnapshot(false))).toBe(false);

    // fcmToken + omit quietHours + deleteRemoteProfileBestEffort timeout=undefined & storage.remove fail
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'nf1' }) });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ accessToken: 'tf1', expiresIn: 600, profileId: 'pf1' })
    });
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' });
    freshClient.clearSession();
    expect(
      (
        await freshClient.registerDevice(
          {
            remoteConfig: makeSnapshot(true),
            preferences: { ...createDefaultAlertPreferences(), remotePushOptIn: true },
            envOverride: 'http://127.0.0.1:8788'
          },
          { privacyMode: 'private', fcmToken: 'fcm_tok_1' }
        )
      ).registered
    ).toBe(true);
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{"deleted":true}' });
    expect(
      await freshClient.deleteRemoteProfileBestEffort(makeSnapshot(true), { envOverride: 'http://127.0.0.1:8788' })
    ).toBe(true);
  });

  it('includes deviceId, namespaces synthetic watch IDs per device, and stamps monotonic positive updatedAt in syncRules', async () => {
    const priv = new Uint8Array(32).fill(7);
    const pub = bytesToHex(secp256k1.getPublicKey(priv, true));
    const fetchMock = jest.fn();
    let fixedClock = 5_000_000;
    const signer = {
      getPublicKey: async () => pub,
      signLogin: async (msg: string) =>
        bytesToHex(secp256k1.sign(sha256(utf8ToBytes(msg)), priv, { prehash: false }).toCompactRawBytes()),
      getE2eePublicKey: async () => 'e2ee_pub',
      decryptEnvelope: async () => null
    };
    const client = new AlertsApiClient({
      signer,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepMs: async () => {},
      nowMs: () => fixedClock
    });
    const ctx = {
      remoteConfig: makeSnapshot(true),
      preferences: {
        ...createDefaultAlertPreferences(),
        remotePushOptIn: true,
        burnerWatchOptIn: true,
        noteTagWakeupOptIn: true
      },
      platform: 'ios' as const,
      envOverride: 'http://127.0.0.1:8788'
    };

    mockStorage.set('wallet_alerts_device_id:v1', 'dev_alpha_1111');
    const deviceA = await getOrCreateAlertsDeviceId();
    expect(deviceA).toBe('dev_alpha_1111');

    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'n_m1' }) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ accessToken: 'jwt_m1', expiresIn: 600, profileId: 'prof_m' })
      })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' });

    const watchRule = {
      id: 'watch_prs_mainnet_0123456789abcdef0123',
      kind: 'prediction_settlement' as const,
      category: 'predictions' as const,
      network: 'mainnet',
      status: 'active' as const,
      params: {
        venue: 'hyperliquid-hip4' as const,
        burnerAddress: '0x1111111111111111111111111111111111111111',
        outcomeIds: [101]
      },
      cooldownSec: 60,
      triggerCount: 0,
      createdAt: 0,
      updatedAt: 0
    };
    await client.syncRules(ctx, [watchRule]);
    const body1 = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as {
      deviceId?: string;
      rules: Array<{ id: string; updatedAt: number; clientRevision: number; armRevision: number }>;
    };
    expect(body1.deviceId).toBe('dev_alpha_1111');
    expect(body1.rules[0]!.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(body1.rules[0]!.id.startsWith('watch_prs_')).toBe(true);
    expect(body1.rules[0]!.updatedAt).toBeGreaterThan(0);
    expect(body1.rules[0]!.armRevision).toBeGreaterThan(0);

    // Same millisecond clock -> second sync of synthetic rule still advances updatedAt monotonically
    await client.syncRules(ctx, [
      {
        ...watchRule,
        params: { ...watchRule.params, outcomeIds: [101, 205] }
      }
    ]);
    const body2 = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as {
      deviceId?: string;
      rules: Array<{
        id: string;
        updatedAt: number;
        clientRevision: number;
        armRevision: number;
        params: { outcomeIds?: number[] };
      }>;
    };
    expect(body2.deviceId).toBe('dev_alpha_1111');
    expect(body2.rules[0]!.updatedAt).toBeGreaterThan(body1.rules[0]!.updatedAt);
    expect(body2.rules[0]!.clientRevision).toBe(body1.rules[0]!.clientRevision + 1);
    expect(body2.rules[0]!.armRevision).not.toBe(body1.rules[0]!.armRevision);
    expect(body2.rules[0]!.params.outcomeIds).toEqual([101, 205]);

    const restartedClient = new AlertsApiClient({
      signer,
      fetchImpl: fetchMock as unknown as typeof fetch,
      nowMs: () => fixedClock - 60_000
    });
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'n_m2' }) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ accessToken: 'jwt_m2', expiresIn: 600, profileId: 'prof_m' })
      })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' });
    await restartedClient.syncRules(ctx, [watchRule]);
    const restartedBody = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as typeof body2;
    expect(restartedBody.rules[0]!.id).toBe(body2.rules[0]!.id);
    expect(restartedBody.rules[0]!.armRevision).toBe(body1.rules[0]!.armRevision);
    expect(restartedBody.rules[0]!.updatedAt).toBeLessThan(body2.rules[0]!.updatedAt);
    expect(restartedBody.rules[0]!.clientRevision).toBe(body2.rules[0]!.clientRevision + 1);

    // Second device gets distinct watch rule ID
    mockStorage.set('wallet_alerts_device_id:v1', 'dev_beta_2222');
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' });
    await client.syncRules(ctx, [watchRule]);
    const bodyBeta = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as {
      deviceId?: string;
      rules: Array<{ id: string }>;
    };
    expect(bodyBeta.deviceId).toBe('dev_beta_2222');
    expect(bodyBeta.rules[0]!.id).not.toBe(body1.rules[0]!.id);
    expect(bodyBeta.rules[0]!.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);

    // Long (>64 when suffixed) synthetic watch rule IDs compact deterministically without prefix/device collisions
    const longBase = `watch_prs_mainnet_${'f'.repeat(40)}`;
    const longRuleA = { ...watchRule, id: `${longBase}_tailA` };
    const longRuleB = { ...watchRule, id: `${longBase}_tailB` };
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' });
    await client.syncRules(ctx, [longRuleA, longRuleB]);
    const bodyLongBeta = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as {
      rules: Array<{ id: string }>;
    };
    const idLongABeta = bodyLongBeta.rules[0]!.id;
    const idLongBBeta = bodyLongBeta.rules[1]!.id;
    expect(idLongABeta).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(idLongBBeta).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(idLongABeta.startsWith('watch_prs_')).toBe(true);
    expect(idLongABeta).not.toBe(longRuleA.id);
    expect(idLongABeta).not.toBe(idLongBBeta);

    await client.syncRules(ctx, [longRuleA]);
    const idLongABetaRepeat = (
      JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as { rules: Array<{ id: string }> }
    ).rules[0]!.id;
    expect(idLongABetaRepeat).toBe(idLongABeta);

    mockStorage.set('wallet_alerts_device_id:v1', 'dev_alpha_1111');
    await client.syncRules(ctx, [longRuleA]);
    const idLongAAlpha = (
      JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as { rules: Array<{ id: string }> }
    ).rules[0]!.id;
    expect(idLongAAlpha).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(idLongAAlpha).not.toBe(idLongABeta);
  });

  it('forwards reactivatedAt in syncRules and reactivateRule requests when present', async () => {
    const priv = new Uint8Array(32).fill(8);
    const pub = bytesToHex(secp256k1.getPublicKey(priv, true));
    const fetchMock = jest.fn();
    const client = new AlertsApiClient({
      signer: {
        getPublicKey: async () => pub,
        signLogin: async (msg: string) =>
          bytesToHex(secp256k1.sign(sha256(utf8ToBytes(msg)), priv, { prehash: false }).toCompactRawBytes()),
        getE2eePublicKey: async () => 'e2ee_pub',
        decryptEnvelope: async () => null
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepMs: async () => {},
      nowMs: () => 6_000_000
    });
    const ctx = {
      remoteConfig: makeSnapshot(true),
      preferences: { ...createDefaultAlertPreferences(), remotePushOptIn: true },
      platform: 'ios' as const,
      envOverride: 'http://127.0.0.1:8788'
    };

    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'n_r1' }) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ accessToken: 'jwt_r1', expiresIn: 600, profileId: 'prof_r' })
      })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' });

    await client.syncRules(ctx, [
      {
        id: 'r_react_sync',
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        status: 'active',
        params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
        cooldownSec: 60,
        reactivatedAt: 4242,
        triggerCount: 1,
        createdAt: 100,
        updatedAt: 4242
      }
    ]);
    const syncBody = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as {
      rules: Array<{ id: string; reactivatedAt?: number }>;
    };
    expect(syncBody.rules[0]!.reactivatedAt).toBe(4242);

    await client.reactivateRule(ctx, 'r_react_sync', 4243);
    const reactBody = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as { reactivatedAt?: number };
    expect(reactBody).toEqual({ reactivatedAt: 4243 });
  });

  it('sends one cached account ref for a shared wallet key and keeps the raw key local', async () => {
    const priv = new Uint8Array(32).fill(11);
    const pub = bytesToHex(secp256k1.getPublicKey(priv, true));
    const signLogin = jest.fn(async (msg: string) =>
      bytesToHex(secp256k1.sign(sha256(utf8ToBytes(msg)), priv, { prehash: false }).toCompactRawBytes())
    );
    const fetchMock = jest.fn();
    const client = new AlertsApiClient({
      signer: {
        getPublicKey: async () => pub,
        signLogin,
        getE2eePublicKey: async () => 'e2ee_pub',
        decryptEnvelope: async () => null
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepMs: async () => {},
      nowMs: () => 7_000_000
    });
    const ctx = {
      remoteConfig: makeSnapshot(true),
      preferences: { ...createDefaultAlertPreferences(), remotePushOptIn: true },
      platform: 'ios' as const,
      envOverride: 'http://127.0.0.1:8788'
    };
    const accountPublicKey = 'pk_shared_origin';
    const rule = {
      id: 'r_origin_a',
      kind: 'spot_price_target' as const,
      category: 'prices' as const,
      network: 'testnet',
      accountPublicKey,
      status: 'active' as const,
      params: { symbol: 'BTC', direction: 'above' as const, targetPrice: '100000' },
      cooldownSec: 60,
      triggerCount: 0,
      createdAt: 1,
      updatedAt: 2
    };
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'n_ref' }) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ accessToken: 'jwt_ref', expiresIn: 600, profileId: 'prof_ref' })
      })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' });
    await client.syncRules(ctx, [rule, { ...rule, id: 'r_origin_b', network: 'mainnet' }]);
    const body = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as {
      rules: Array<{ id: string; accountRef?: string; accountPublicKey?: string; network: string }>;
    };
    const accountRef = accountRefForPublicKey(accountPublicKey);
    expect(signLogin).toHaveBeenCalledTimes(1);
    expect(body.rules.map(item => item.accountRef)).toEqual([accountRef, accountRef]);
    expect(body.rules.every(item => item.accountPublicKey === undefined)).toBe(true);
    expect(JSON.stringify(body)).not.toContain(accountPublicKey);
    expect(accountRef).toHaveLength(64);
  });

  it('serializes registerDevice/syncRules/unregisterDevice and cleans up if opted out mid-registration', async () => {
    const priv = new Uint8Array(32).fill(9);
    const pub = bytesToHex(secp256k1.getPublicKey(priv, true));
    let releasePut!: () => void;
    const putInFlightPromise = new Promise<void>(resolve => {
      releasePut = resolve;
    });
    let putStartedResolve!: () => void;
    const putStarted = new Promise<void>(resolve => {
      putStartedResolve = resolve;
    });

    const calledEndpoints: string[] = [];
    let holdPut2 = false;
    let releasePut2!: () => void;
    const put2InFlightPromise = new Promise<void>(resolve => {
      releasePut2 = resolve;
    });
    let put2Started!: () => void;
    const put2StartedPromise = new Promise<void>(resolve => {
      put2Started = resolve;
    });

    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calledEndpoints.push(`${method} ${new URL(url).pathname}`);
      if (url.endsWith('/v1/auth/nonce')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'n_ser_1' }) };
      }
      if (url.endsWith('/v1/auth/login')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ accessToken: 'jwt_ser_1', expiresIn: 600, profileId: 'prof_ser' })
        };
      }
      if (url.endsWith('/v1/devices') && method === 'PUT') {
        if (holdPut2) {
          put2Started();
          await put2InFlightPromise;
        } else {
          putStartedResolve();
          await putInFlightPromise;
        }
        return { ok: true, status: 200, text: async () => '{}' };
      }
      if (method === 'DELETE') return { ok: true, status: 200, text: async () => '{"deleted":true}' };
      return { ok: true, status: 200, text: async () => '{}' };
    });

    const client = new AlertsApiClient({
      signer: {
        getPublicKey: async () => pub,
        signLogin: async (msg: string) =>
          bytesToHex(secp256k1.sign(sha256(utf8ToBytes(msg)), priv, { prehash: false }).toCompactRawBytes()),
        getE2eePublicKey: async () => 'e2ee_pub',
        decryptEnvelope: async () => null
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepMs: async () => {},
      nowMs: () => 7_000_000
    });

    mockStorage.set('wallet_alerts_device_id:v1', 'dev_ser_1');
    useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true });
    const liveCtx = {
      remoteConfig: makeSnapshot(true),
      preferences: useAlertsStore.getState().preferences,
      platform: 'ios' as const,
      envOverride: 'http://127.0.0.1:8788',
      resolveCurrentPreferences: () => useAlertsStore.getState().preferences
    };

    const regPromise = client.registerDevice(liveCtx, {
      platform: 'ios',
      privacyMode: 'private',
      pushToken: 'e'.repeat(64)
    });
    await putStarted;

    // While PUT /v1/devices is in flight, syncRules queues behind it AND user opts out
    const syncQueued = client.syncRules(liveCtx, []);
    useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
    expect(calledEndpoints).not.toContain('PUT /v1/rules/sync');

    releasePut();
    const regResult = await regPromise;
    const syncResult = await syncQueued;

    expect(regResult).toEqual({ registered: false, skipped: 'disabled' });
    expect(syncResult).toEqual({ synced: 0, skipped: 'disabled' });
    expect(calledEndpoints).toEqual([
      'POST /v1/auth/nonce',
      'POST /v1/auth/login',
      'PUT /v1/devices',
      'DELETE /v1/devices/dev_ser_1'
    ]);
    expect(useAlertsStore.getState().remoteSyncState.profileRegistered).toBe(false);

    // Concurrent unregisterDevice MUST wait behind an in-flight PUT /v1/devices rather than deleting first
    calledEndpoints.length = 0;
    holdPut2 = true;
    useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true });
    const reg2Promise = client.registerDevice(liveCtx, {
      platform: 'ios',
      privacyMode: 'private',
      pushToken: 'f'.repeat(64)
    });
    await put2StartedPromise;
    const unregQueued = client.unregisterDevice(liveCtx.remoteConfig, 'dev_ser_1', 'ios', liveCtx.envOverride);
    await Promise.resolve();
    await Promise.resolve();
    expect(calledEndpoints).not.toContain('DELETE /v1/devices/dev_ser_1');
    releasePut2();
    expect(await reg2Promise).toEqual({ registered: true, deviceId: 'dev_ser_1' });
    expect(await unregQueued).toBe(true);
    expect(calledEndpoints).toEqual([
      'POST /v1/auth/nonce',
      'POST /v1/auth/login',
      'PUT /v1/devices',
      'DELETE /v1/devices/dev_ser_1'
    ]);

    // Queued registerDevice re-checks resolveCurrentPreferences before sending PUT /v1/devices,
    // and queued syncRules filters burner/notetag rules against live activePrefs
    calledEndpoints.length = 0;
    let releasePut3!: () => void;
    const put3Promise = new Promise<void>(resolve => {
      releasePut3 = resolve;
    });
    let put3Started!: () => void;
    const put3StartedPromise = new Promise<void>(resolve => {
      put3Started = resolve;
    });
    let syncedPayloadRules: unknown[] = [];
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calledEndpoints.push(`${method} ${new URL(url).pathname}`);
      if (url.endsWith('/v1/devices') && method === 'PUT') {
        put3Started();
        await put3Promise;
        return { ok: true, status: 200, text: async () => '{}' };
      }
      if (url.endsWith('/v1/rules/sync') && method === 'PUT') {
        syncedPayloadRules = (JSON.parse(String(init?.body)) as { rules: unknown[] }).rules;
        return { ok: true, status: 200, text: async () => '{}' };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });

    useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true, burnerWatchOptIn: true });
    const reg3Promise = client.registerDevice(liveCtx, {
      platform: 'ios',
      privacyMode: 'private',
      pushToken: '1'.repeat(64)
    });
    await put3StartedPromise;
    const burnerRule = {
      id: 'watch_pf_live_pref',
      kind: 'perps_fill' as const,
      category: 'perps' as const,
      network: 'mainnet',
      status: 'active' as const,
      params: { burnerAddress: '0x1111111111111111111111111111111111111111' },
      cooldownSec: 60,
      triggerCount: 0,
      createdAt: 1,
      updatedAt: 1
    };
    const staleSyncCtx = {
      ...liveCtx,
      preferences: { ...liveCtx.preferences, enabled: true, remotePushOptIn: true, burnerWatchOptIn: true }
    };
    const syncFilteredQueued = client.syncRules(staleSyncCtx, [burnerRule]);
    useAlertsStore.getState().setPreferences({ burnerWatchOptIn: false });
    releasePut3();
    expect(await reg3Promise).toEqual({ registered: true, deviceId: 'dev_ser_1' });
    expect(await syncFilteredQueued).toEqual({ synced: 0 });
    expect(syncedPayloadRules).toEqual([]);

    // Queued registerDevice behind an active DELETE skips PUT /v1/devices when opted out before its turn
    calledEndpoints.length = 0;
    let releaseDel!: () => void;
    const delPromise = new Promise<void>(resolve => {
      releaseDel = resolve;
    });
    let delStarted!: () => void;
    const delStartedPromise = new Promise<void>(resolve => {
      delStarted = resolve;
    });
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calledEndpoints.push(`${method} ${new URL(url).pathname}`);
      if (method === 'DELETE') {
        delStarted();
        await delPromise;
        return { ok: true, status: 200, text: async () => '{"deleted":true}' };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });
    const delInFlight = client.unregisterDevice(liveCtx.remoteConfig, 'dev_ser_1', 'ios', liveCtx.envOverride);
    await delStartedPromise;
    const queuedRegBeforeDisable = client.registerDevice(staleSyncCtx, {
      platform: 'ios',
      privacyMode: 'private',
      pushToken: '2'.repeat(64)
    });
    useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
    releaseDel();
    expect(await delInFlight).toBe(true);
    expect(await queuedRegBeforeDisable).toEqual({ registered: false, skipped: 'disabled' });
    expect(calledEndpoints).toEqual(['DELETE /v1/devices/dev_ser_1']);
  });

  describe('endpoint-scoped sessions', () => {
    const endpointA = 'https://alerts-a.example';
    const endpointB = 'https://alerts-b.example';
    const context = (endpoint: string) => ({
      remoteConfig: makeSnapshot(true, endpoint),
      preferences: { ...createDefaultAlertPreferences(), enabled: true, remotePushOptIn: true },
      platform: 'ios' as const,
      envOverride: ''
    });

    function setup(beforeLogin?: (endpoint: string) => Promise<void>) {
      const inboxRequests: { endpoint: string; authorization: string | null }[] = [];
      const logins: string[] = [];
      const json = (payload: unknown) =>
        ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify(payload)
        }) as Response;
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const endpoint = url.origin;
        const suffix = endpoint === endpointA ? 'a' : 'b';
        if (url.pathname === '/v1/auth/nonce') return json({ nonce: 'nonce-' + suffix });
        if (url.pathname === '/v1/auth/login') {
          logins.push(endpoint);
          await beforeLogin?.(endpoint);
          return json({ accessToken: 'token-' + suffix, expiresIn: 600, profileId: 'p-' + suffix });
        }
        inboxRequests.push({ endpoint, authorization: new Headers(init?.headers).get('authorization') });
        if (init?.method === 'DELETE') return json({ deleted: true });
        return json({ items: [{ id: 'event-' + suffix }] });
      };
      const client = new AlertsApiClient({
        signer: {
          getPublicKey: async () => 'fixture-public-key',
          signLogin: async () => 'fixture-signature',
          getE2eePublicKey: async () => 'fixture-e2ee-key',
          decryptEnvelope: async () => null
        },
        fetchImpl
      });

      return { client, inboxRequests, logins };
    }

    it('logs in separately for a new endpoint and keeps each inbox profile with its endpoint', async () => {
      const { client, inboxRequests, logins } = setup();

      const inboxA = await client.fetchInbox(context(endpointA));
      const inboxB = await client.fetchInbox(context(endpointB));

      expect(inboxRequests).toEqual([
        { endpoint: endpointA, authorization: 'Bearer token-a' },
        { endpoint: endpointB, authorization: 'Bearer token-b' }
      ]);
      expect(logins).toEqual([endpointA, endpointB]);
      expect(inboxA.profileId).toBe('p-a');
      expect(inboxB.profileId).toBe('p-b');
    });

    it('rejects a superseded login and keeps the replacement endpoint session', async () => {
      let markOldLoginStarted!: () => void;
      const oldLoginStarted = new Promise<void>(resolve => {
        markOldLoginStarted = resolve;
      });
      let releaseOldLogin!: () => void;
      const oldLoginGate = new Promise<void>(resolve => {
        releaseOldLogin = resolve;
      });
      const { client, inboxRequests, logins } = setup(async endpoint => {
        if (endpoint === endpointA) {
          markOldLoginStarted();
          await oldLoginGate;
        }
      });

      const oldLogin = client.ensureAuthenticated(endpointA);
      await oldLoginStarted;
      const newLogin = client.ensureAuthenticated(endpointB);
      releaseOldLogin();
      const results = await Promise.allSettled([oldLogin, newLogin]);
      const inbox = await client.fetchInbox(context(endpointB));

      expect(inboxRequests).toEqual([{ endpoint: endpointB, authorization: 'Bearer token-b' }]);
      expect(logins).toEqual([endpointA, endpointB]);
      expect(results).toMatchObject([{ status: 'rejected' }, { status: 'fulfilled', value: 'token-b' }]);
      expect(inbox.profileId).toBe('p-b');
    });

    const oldContext = () => context(endpointA);
    function holdDeviceIdLookup() {
      let markDeviceLookupStarted!: () => void;
      const deviceLookupStarted = new Promise<void>(resolve => {
        markDeviceLookupStarted = resolve;
      });
      let releaseDeviceLookup!: () => void;
      const deviceLookupGate = new Promise<void>(resolve => {
        releaseDeviceLookup = resolve;
      });
      mockBeforeDeviceIdRead = () => {
        markDeviceLookupStarted();
        return deviceLookupGate;
      };
      return { deviceLookupStarted, releaseDeviceLookup };
    }

    const lifecycleOperations = [
      [
        'device registration',
        (client: AlertsApiClient) => client.registerDevice(oldContext(), { privacyMode: 'private' })
      ],
      ['rule sync', (client: AlertsApiClient) => client.syncRules(oldContext(), [])]
    ] as const;

    it.each([
      ['inbox', (client: AlertsApiClient) => client.fetchInbox(oldContext())],
      ['inbox acknowledgement', (client: AlertsApiClient) => client.ackInbox(oldContext(), ['event-a'])],
      ['test push', (client: AlertsApiClient) => client.sendTestPush(oldContext())],
      ...lifecycleOperations
    ] as const)('cancels a stale %s after its device ID lookup', async (_action, startOperation) => {
      const { client, inboxRequests, logins } = setup();
      const { deviceLookupStarted, releaseDeviceLookup } = holdDeviceIdLookup();
      try {
        const staleRequest = startOperation(client);
        await deviceLookupStarted;
        await expect(client.ensureAuthenticated(endpointB)).resolves.toBe('token-b');
        releaseDeviceLookup();
        await staleRequest;

        expect(logins).toEqual([endpointB]);
        expect(inboxRequests).toEqual([]);
      } finally {
        releaseDeviceLookup();
        mockBeforeDeviceIdRead = undefined;
      }
    });

    it.each(lifecycleOperations)('cancels stale queued %s before authentication', async (_action, startOperation) => {
      const { client, inboxRequests, logins } = setup();
      const { deviceLookupStarted, releaseDeviceLookup } = holdDeviceIdLookup();
      try {
        const blocker = client.registerDevice(oldContext(), { privacyMode: 'private' });
        await deviceLookupStarted;
        const queuedRequest = startOperation(client);
        await expect(client.ensureAuthenticated(endpointB)).resolves.toBe('token-b');
        releaseDeviceLookup();
        await Promise.all([blocker, queuedRequest]);

        expect(logins).toEqual([endpointB]);
        expect(inboxRequests).toEqual([]);
      } finally {
        releaseDeviceLookup();
        mockBeforeDeviceIdRead = undefined;
      }
    });

    it('unregisters at the stored endpoint without replacing the active session', async () => {
      const { client, inboxRequests, logins } = setup();
      await expect(client.ensureAuthenticated(endpointB)).resolves.toBe('token-b');
      await expect(client.unregisterDevice(oldContext().remoteConfig, 'device-a', 'ios', '')).resolves.toBe(true);
      const inbox = await client.fetchInbox(context(endpointB));

      expect(inboxRequests).toEqual([
        { endpoint: endpointA, authorization: 'Bearer token-a' },
        { endpoint: endpointB, authorization: 'Bearer token-b' }
      ]);
      expect(logins).toEqual([endpointB, endpointA]);
      expect(inbox.profileId).toBe('p-b');
    });
  });

  describe('endpoint-owned registration', () => {
    const endpointA = 'https://alerts-a.example';
    const endpointB = 'https://alerts-b.example';
    const preferences = { ...createDefaultAlertPreferences(), enabled: true, remotePushOptIn: true };

    function context(endpoint: string) {
      return {
        remoteConfig: makeSnapshot(true, endpoint),
        preferences,
        platform: 'ios' as const,
        envOverride: '',
        resolveCurrentPreferences: () => useAlertsStore.getState().preferences
      };
    }

    it('requires a relay-confirmed scope and binds the test post, Inbox read, and acknowledgement', async () => {
      const target = { accountPublicKey: 'pk_scoped_test', network: 'mainnet' };
      const accountRef = accountRefForPublicKey(target.accountPublicKey);
      const deviceId = 'dev_scoped_test';
      const registrationId = 'reg_scoped_test';
      mockStorage.set(ALERTS_DEVICE_ID_KEY, deviceId);
      useAlertsStore.getState().setPreferences(preferences);
      let echoScope = false;
      const calls: Array<{ url: URL; body?: unknown; redirect?: RequestRedirect }> = [];
      const client = new AlertsApiClient({
        signer: {
          getPublicKey: async () => 'fixture-public-key',
          signLogin: async () => 'fixture-signature',
          getE2eePublicKey: async () => 'fixture-e2ee-key',
          decryptEnvelope: async () => null
        },
        fetchImpl: async (input, init) => {
          const url = new URL(String(input));
          calls.push({
            url,
            body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
            redirect: init?.redirect
          });
          const replies: Record<string, unknown> = {
            '/v1/auth/nonce': { nonce: 'fixture-nonce' },
            '/v1/auth/login': { accessToken: 'fixture-token', expiresIn: 600, profileId: 'fixture-profile' },
            '/v1/devices': { registrationId, ...(echoScope ? { accountRef, network: target.network } : {}) },
            '/v1/profile/test-push': { sent: true, delivered: 0 },
            '/v1/inbox': { items: [] }
          };
          return { ok: true, status: 200, text: async () => JSON.stringify(replies[url.pathname] ?? {}) } as Response;
        }
      });
      const live = context(endpointA);
      const registration = { ...target, privacyMode: 'private' as const };
      await expect(client.registerDevice(live, registration)).resolves.toMatchObject({ registered: true });
      await expect(client.sendTestPush(live, target)).resolves.toEqual({ sent: false, delivered: 0 });
      expect(calls.some(({ url }) => url.pathname === '/v1/profile/test-push')).toBe(false);

      echoScope = true;
      await expect(client.registerDevice(live, registration)).resolves.toMatchObject({ registered: true });
      expect(calls.filter(({ url }) => url.pathname === '/v1/devices').at(-1)?.body).toMatchObject({
        deviceId,
        accountRef,
        network: target.network
      });
      await expect(client.sendTestPush(live, { ...target, network: 'testnet' })).resolves.toEqual({
        sent: false,
        delivered: 0
      });
      await expect(client.sendTestPush(live, target)).resolves.toEqual({ sent: true, delivered: 0 });
      expect(calls.filter(({ url }) => url.pathname === '/v1/profile/test-push').map(({ body }) => body)).toEqual([
        { deviceId, registrationId, accountRef, network: target.network }
      ]);
      await client.fetchInbox(live);
      expect(calls.find(({ url }) => url.pathname === '/v1/inbox')?.url.searchParams.get('registrationId')).toBe(
        registrationId
      );
      await expect(client.ackInbox(live, ['fixture-test-event'])).resolves.toBe(true);
      expect(calls.find(({ url }) => url.pathname === '/v1/inbox/ack')?.body).toEqual({
        deviceId,
        registrationId,
        ids: ['fixture-test-event']
      });
      expect(calls.every(({ redirect }) => redirect === undefined)).toBe(true);
    });

    function setup({
      profileDeleteStatus = 200,
      beforeLoginResponse,
      beforeFirstPutResponse,
      endpointAvailable = () => true,
      waitForDelete,
      acknowledgeCleanup = () => true
    }: {
      profileDeleteStatus?: number;
      beforeLoginResponse?: () => void;
      beforeFirstPutResponse?: () => void;
      endpointAvailable?: (endpoint: string) => boolean;
      waitForDelete?: (endpoint: string, signal?: AbortSignal | null) => Promise<void>;
      acknowledgeCleanup?: () => boolean;
    } = {}) {
      const requests: string[] = [];
      const deletes: Array<{ endpoint: string; path: string; authorization: string | null }> = [];
      const cleanupRedirectModes: Array<RequestRedirect | undefined> = [];
      const deviceIds: string[] = [];
      let releaseFirstPut: (() => void) | undefined;
      const firstPut = new Promise<void>(resolve => {
        releaseFirstPut = resolve;
      });
      let markFirstPut!: (persisted: unknown) => void;
      const firstPutStarted = new Promise<unknown>(resolve => {
        markFirstPut = resolve;
      });
      let puts = 0;
      const json = (payload: unknown, status = 200) =>
        ({ ok: status === 200, status, text: async () => JSON.stringify(payload) }) as Response;
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        requests.push(`${method} ${url.origin}${url.pathname}`);
        if (!endpointAvailable(url.origin)) return json({}, 503);
        if (url.pathname === '/v1/auth/nonce') return json({ nonce: 'nonce' });
        if (url.pathname === '/v1/auth/login') {
          beforeLoginResponse?.();
          return json({ accessToken: `token-${url.hostname}`, expiresIn: 600, profileId: 'profile' });
        }
        if (url.pathname === '/v1/devices' && method === 'PUT') {
          const body = JSON.parse(String(init?.body)) as { deviceId?: string };
          if (body.deviceId) deviceIds.push(body.deviceId);
          puts += 1;
          const registrationId = url.origin === endpointA ? 'reg-a' : 'reg-b';
          if (puts === 1 && releaseFirstPut) {
            markFirstPut(mockStorage.get(ALERTS_STORE_STORAGE_KEY));
            await firstPut;
            beforeFirstPutResponse?.();
          }
          return json({ registrationId });
        }
        if (method === 'DELETE') {
          cleanupRedirectModes.push(init?.redirect);
          deletes.push({
            endpoint: url.origin,
            path: url.pathname,
            authorization: new Headers(init?.headers).get('authorization')
          });
          await waitForDelete?.(url.origin, init?.signal);
          const status = url.pathname === '/v1/profile' ? profileDeleteStatus : 200;
          return json(acknowledgeCleanup() ? { deleted: true } : {}, status);
        }
        return json({});
      };
      const client = new AlertsApiClient({
        signer: {
          getPublicKey: async () => 'fixture-public-key',
          signLogin: async () => 'fixture-signature',
          getE2eePublicKey: async () => 'fixture-e2ee-key',
          decryptEnvelope: async () => null
        },
        fetchImpl,
        sleepMs: async () => {},
        nowMs: () => 5_000
      });
      useAlertsStore.getState().setPreferences(preferences);
      return {
        client,
        requests,
        deletes,
        cleanupRedirectModes,
        deviceIds,
        firstPutStarted,
        releaseFirstPut: () => releaseFirstPut?.()
      };
    }

    it.each([false, true])(
      'keeps a deferred registration on its original endpoint (replacement queued: %s)',
      async queued => {
        mockStorage.set(ALERTS_DEVICE_ID_KEY, 'dev_a_bound');
        const { client, requests, deviceIds, firstPutStarted, releaseFirstPut } = setup();
        let live = makeSnapshot(true, endpointA);
        const registrationA = client.registerDevice(
          {
            ...context(endpointA),
            ...(queued ? {} : { resolveCurrentRemoteConfig: () => live })
          },
          { privacyMode: 'private', accountPublicKey: 'pk_a' }
        );
        const registerB = () =>
          client.registerDevice(context(endpointB), { privacyMode: 'private', accountPublicKey: 'pk_b' });
        await firstPutStarted;
        live = makeSnapshot(true, endpointB);
        const registrationB = queued ? registerB() : undefined;
        releaseFirstPut();
        expect((await registrationA).registered).toBe(false);

        expect(useAlertsStore.getState().remoteSyncState.registeredEndpoint).not.toBe(endpointB);
        expect(useAlertsStore.getState().remoteSyncState.registrationId).not.toBe('reg-b');

        await (registrationB ?? registerB());
        const stored = useAlertsStore.getState().remoteSyncState;
        expect(stored).toMatchObject({
          profileRegistered: true,
          registeredEndpoint: endpointB,
          registrationId: 'reg-b',
          registeredAccountPublicKey: 'pk_b'
        });
        expect(stored.deviceId).not.toBe('dev_a_bound');
        expect(deviceIds[0]).toBe('dev_a_bound');
        expect(deviceIds[1]).not.toBe('dev_a_bound');
        const deletes = requests.filter(request => request.startsWith('DELETE '));
        expect(deletes).toEqual([`DELETE ${endpointA}/v1/devices/dev_a_bound`]);
      }
    );

    it('commits the first registration at B while A is still stored', async () => {
      mockStorage.set(ALERTS_DEVICE_ID_KEY, 'dev_a_stored');
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: endpointA,
        deviceId: 'dev_a_stored',
        registrationId: 'reg_a_stored',
        registeredAccountPublicKey: 'pk_a'
      });
      const { client, requests, deviceIds, releaseFirstPut } = setup();
      releaseFirstPut();
      const registration = await client.registerDevice(context(endpointB), {
        privacyMode: 'private',
        accountPublicKey: 'pk_b'
      });

      expect(registration.registered).toBe(true);
      expect(registration.deviceId).not.toBe('dev_a_stored');
      expect(deviceIds).toEqual([registration.deviceId]);
      expect(useAlertsStore.getState().remoteSyncState).toMatchObject({
        registeredEndpoint: endpointB,
        deviceId: registration.deviceId,
        registrationId: 'reg-b'
      });
      expect(requests.filter(request => request.startsWith('DELETE ') && request.includes(endpointB))).toEqual([]);
    });

    it('deletes a recorded registration only at its original endpoint when the current config is disabled', async () => {
      const { client, requests, releaseFirstPut } = setup();
      releaseFirstPut();
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: endpointA,
        deviceId: 'dev_a',
        registrationId: 'reg_a'
      });

      await expect(client.unregisterDevice(makeSnapshot(false, endpointB), 'dev_a', 'ios', '')).resolves.toBe(true);
      expect(requests.filter(request => request.startsWith('DELETE '))).toEqual([
        `DELETE ${endpointA}/v1/devices/dev_a`
      ]);
    });

    it('does not delete an unbound legacy registration at the new endpoint', async () => {
      const { client, requests, releaseFirstPut } = setup();
      releaseFirstPut();
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        deviceId: 'dev_legacy',
        registrationId: 'reg_legacy'
      });

      await expect(client.unregisterDevice(makeSnapshot(true, endpointB), 'dev_legacy', 'ios', '')).resolves.toBe(
        false
      );
      expect(requests).toEqual([]);
    });

    it('does not let an older same-origin cleanup delete the replacement registration', async () => {
      mockStorage.set(ALERTS_DEVICE_ID_KEY, 'dev_same');
      const { client, requests, deviceIds, firstPutStarted, releaseFirstPut } = setup();
      const first = client.registerDevice(context(endpointA), { privacyMode: 'private', accountPublicKey: 'pk_a' });
      await firstPutStarted;
      const cleanup = client.unregisterDevice(makeSnapshot(true, endpointA), 'dev_same', 'ios', '');
      const second = client.registerDevice(context(endpointA), { privacyMode: 'private', accountPublicKey: 'pk_a' });
      releaseFirstPut();
      await first;
      await expect(cleanup).resolves.toBe(false);
      const replacement = await second;
      expect(replacement.registered).toBe(true);
      expect(replacement.deviceId).not.toBe('dev_same');

      expect(useAlertsStore.getState().remoteSyncState).toMatchObject({
        profileRegistered: true,
        registeredEndpoint: endpointA,
        deviceId: replacement.deviceId,
        registrationId: 'reg-a'
      });
      expect(deviceIds).toEqual(['dev_same', replacement.deviceId]);
      expect(requests.filter(request => request.startsWith('DELETE '))).toEqual([]);
    });

    it.each([true, false])(
      'deletes the recorded profile at its original host (live config enabled: %s)',
      async enabled => {
        const { client, requests, releaseFirstPut } = setup();
        releaseFirstPut();
        mockStorage.set(ALERTS_DEVICE_ID_KEY, 'dev_profile_a');
        await expect(
          client.registerDevice(context(endpointA), { privacyMode: 'private', accountPublicKey: 'pk_a' })
        ).resolves.toMatchObject({ registered: true });
        requests.length = 0;

        const deleted = await client.deleteRemoteProfileBestEffort(makeSnapshot(enabled, endpointB), {
          platform: 'ios',
          timeoutMs: 0
        });

        expect(requests.filter(request => request.startsWith('DELETE '))).toEqual([`DELETE ${endpointA}/v1/profile`]);
        expect(deleted).toBe(true);
        expect(useAlertsStore.getState().remoteSyncState.registeredEndpoint).toBeUndefined();
        expect(mockStorage.has(ALERTS_DEVICE_ID_KEY)).toBe(false);
      }
    );

    it('deletes the active profile and recorded retired device when its Alerts endpoint comes back before reset', async () => {
      let oldEndpointAvailable = true;
      const { client, deletes, releaseFirstPut } = setup({
        endpointAvailable: endpoint => endpoint !== endpointA || oldEndpointAvailable
      });
      releaseFirstPut();
      const registration = { privacyMode: 'private' as const, accountPublicKey: 'pk_a' };
      await expect(client.registerDevice(context(endpointA), registration)).resolves.toMatchObject({
        registered: true
      });
      oldEndpointAvailable = false;
      await expect(client.registerDevice(context(endpointB), registration)).resolves.toMatchObject({
        registered: true
      });
      const retired = useAlertsStore.getState().remoteSyncState.retiredDevices?.[0];
      expect(retired).toMatchObject({ endpoint: endpointA, registrationId: 'reg-a' });
      await expect(
        client.unregisterDevice(
          makeSnapshot(false, endpointB),
          retired!.deviceId,
          'ios',
          '',
          undefined,
          endpointA,
          retired
        )
      ).rejects.toThrow();
      oldEndpointAvailable = true;

      await expect(client.deleteRemoteProfileBestEffort(makeSnapshot(false, endpointB))).resolves.toBe(true);

      expect(deletes).toHaveLength(2);
      expect(deletes).toEqual(
        expect.arrayContaining([
          {
            endpoint: endpointA,
            path: `/v1/devices/${retired!.deviceId}`,
            authorization: 'Bearer token-alerts-a.example'
          },
          { endpoint: endpointB, path: '/v1/profile', authorization: 'Bearer token-alerts-b.example' }
        ])
      );
      expect(useAlertsStore.getState().remoteSyncState.retiredDevices ?? []).toEqual([]);
    });

    it('deletes a retired-only Alerts device without using the current config or another vault binding', async () => {
      const { client, deletes } = setup();
      const retired = {
        id: 'retired-a',
        endpoint: endpointA,
        deviceId: 'dev_a',
        vaultPublicKey: 'fixture-public-key',
        registrationId: 'reg-a'
      };
      const foreign = { id: 'foreign-b', endpoint: endpointB, deviceId: 'dev_b', vaultPublicKey: 'other-wallet' };
      useAlertsStore.getState().setRemoteSyncState({ retiredDevices: [retired, foreign] });

      await client.deleteRemoteProfileBestEffort(makeSnapshot(true, endpointB));

      expect(deletes).toEqual([
        { endpoint: endpointA, path: '/v1/devices/dev_a', authorization: 'Bearer token-alerts-a.example' }
      ]);
      expect(useAlertsStore.getState().remoteSyncState.retiredDevices).toEqual([foreign]);
    });

    it.each(['active profile', 'retired device'])(
      'keeps the %s binding until cleanup is acknowledged',
      async target => {
        let acknowledged = false;
        const { client, cleanupRedirectModes, releaseFirstPut } = setup({ acknowledgeCleanup: () => acknowledged });
        releaseFirstPut();
        if (target === 'active profile') {
          await client.registerDevice(context(endpointA), { privacyMode: 'private', accountPublicKey: 'pk_a' });
        } else {
          useAlertsStore.getState().setRemoteSyncState({
            retiredDevices: [
              { id: 'retired-a', endpoint: endpointA, deviceId: 'dev_a', vaultPublicKey: 'fixture-public-key' }
            ]
          });
        }
        const { retiredDevices, registeredNetwork, registeredScopeConfirmed, ...before } =
          useAlertsStore.getState().remoteSyncState;

        await expect(client.deleteRemoteProfileBestEffort(makeSnapshot(true, endpointA))).resolves.toBe(false);
        const current = useAlertsStore.getState().remoteSyncState;
        expect(current).toMatchObject(before);
        expect(current.registeredNetwork).toBe(registeredNetwork);
        expect(Boolean(current.registeredScopeConfirmed)).toBe(Boolean(registeredScopeConfirmed));
        expect(current.retiredDevices ?? []).toEqual(retiredDevices ?? []);

        acknowledged = true;
        await expect(client.deleteRemoteProfileBestEffort(makeSnapshot(true, endpointA))).resolves.toBe(true);
        expect(cleanupRedirectModes).toEqual(['error', 'error']);
        expect(useAlertsStore.getState().remoteSyncState.registeredEndpoint).toBeUndefined();
        expect(useAlertsStore.getState().remoteSyncState.retiredDevices ?? []).toEqual([]);
      }
    );

    it('cleans up the active Alerts profile before a stalled retired endpoint uses the one reset deadline', async () => {
      const { client, deletes, releaseFirstPut } = setup({
        waitForDelete: (endpoint, signal) =>
          endpoint !== endpointA
            ? Promise.resolve()
            : new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }))
      });
      releaseFirstPut();
      const registration = { privacyMode: 'private' as const, accountPublicKey: 'pk_a' };
      await client.registerDevice(context(endpointA), registration);
      await client.registerDevice(context(endpointB), registration);
      jest.useFakeTimers();
      try {
        const deletion = client.deleteRemoteProfileBestEffort(makeSnapshot(false, endpointB), { timeoutMs: 800 });
        await jest.advanceTimersByTimeAsync(0);
        expect(useAlertsStore.getState().remoteSyncState.profileRegistered).toBe(false);
        expect(deletes.map(request => request.endpoint).sort()).toEqual([endpointA, endpointB]);
        await jest.advanceTimersByTimeAsync(800);
        await deletion;
        expect(useAlertsStore.getState().remoteSyncState.retiredDevices).toEqual([
          expect.objectContaining({ endpoint: endpointA })
        ]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps the recorded profile when deletion at its original host fails', async () => {
      const { client, requests, releaseFirstPut } = setup({ profileDeleteStatus: 403 });
      releaseFirstPut();
      mockStorage.set(ALERTS_DEVICE_ID_KEY, 'dev_profile_a');
      await expect(
        client.registerDevice(context(endpointA), { privacyMode: 'private', accountPublicKey: 'pk_a' })
      ).resolves.toMatchObject({ registered: true });
      requests.length = 0;

      const deleted = await client.deleteRemoteProfileBestEffort(makeSnapshot(true, endpointB), {
        platform: 'ios',
        timeoutMs: 0
      });

      expect(requests.filter(request => request.startsWith('DELETE '))).toEqual([`DELETE ${endpointA}/v1/profile`]);
      expect(deleted).toBe(false);
      expect(useAlertsStore.getState().remoteSyncState).toMatchObject({
        profileRegistered: true,
        registeredEndpoint: endpointA,
        deviceId: 'dev_profile_a'
      });
      expect(mockStorage.get(ALERTS_DEVICE_ID_KEY)).toBe('dev_profile_a');
    });

    it('does not delete an unbound legacy profile when resetting the wallet', async () => {
      const { client, requests } = setup();
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        deviceId: 'dev_legacy',
        registrationId: 'reg_legacy',
        registeredAccountPublicKey: 'pk_a'
      });

      const deleted = await client.deleteRemoteProfileBestEffort(makeSnapshot(true, endpointB), {
        platform: 'ios',
        timeoutMs: 0
      });

      expect(requests).toEqual([]);
      expect(deleted).toBe(false);
      expect(useAlertsStore.getState().remoteSyncState.profileRegistered).toBe(true);
    });

    it('uses the live alerts host when the caller captured an older host', async () => {
      const { client, requests, releaseFirstPut } = setup();
      releaseFirstPut();

      const result = await client.registerDevice(
        { ...context(endpointA), resolveCurrentRemoteConfig: () => makeSnapshot(true, endpointB) },
        { privacyMode: 'private', pushToken: 'a'.repeat(64) }
      );

      expect(requests).toEqual([
        `POST ${endpointB}/v1/auth/nonce`,
        `POST ${endpointB}/v1/auth/login`,
        `PUT ${endpointB}/v1/devices`
      ]);
      expect(result.registered).toBe(true);
    });

    function containsDeviceBinding(value: unknown, endpoint: string, deviceId: string): boolean {
      if (!value || typeof value !== 'object') return false;
      const fields: unknown[] = Object.values(value);
      return (
        (fields.includes(endpoint) && fields.includes(deviceId)) ||
        fields.some(field => containsDeviceBinding(field, endpoint, deviceId))
      );
    }

    it('persists the first device binding before PUT and retains it when the response is lost', async () => {
      const deviceId = 'dev_uncertain';
      mockStorage.set(ALERTS_DEVICE_ID_KEY, deviceId);
      let live = makeSnapshot(true, endpointA);
      const { client, requests, firstPutStarted, releaseFirstPut } = setup({
        beforeFirstPutResponse: () => {
          throw new Error('response lost');
        }
      });
      const registration = client
        .registerDevice(
          { ...context(endpointA), resolveCurrentRemoteConfig: () => live },
          { privacyMode: 'private', pushToken: 'a'.repeat(64), accountPublicKey: 'pk_a' }
        )
        .catch(() => ({ registered: false }));
      const durableAtSend = await firstPutStarted;
      live = makeSnapshot(false, endpointB);
      releaseFirstPut();
      expect((await registration).registered).toBe(false);

      expect(requests.filter(request => request.startsWith('PUT '))).toEqual([`PUT ${endpointA}/v1/devices`]);
      expect(containsDeviceBinding(durableAtSend, endpointA, deviceId)).toBe(true);
      expect(containsDeviceBinding(mockStorage.get(ALERTS_STORE_STORAGE_KEY), endpointA, deviceId)).toBe(true);
      expect(useAlertsStore.getState().remoteSyncState.profileRegistered).toBe(false);
    });

    it('leaves no cleanup candidate when the endpoint is disabled before the first device PUT', async () => {
      const deviceId = 'dev_never_sent';
      mockStorage.set(ALERTS_DEVICE_ID_KEY, deviceId);
      let live = makeSnapshot(true, endpointA);
      const { client, requests, releaseFirstPut } = setup({
        beforeLoginResponse: () => {
          live = makeSnapshot(false, endpointB);
        }
      });
      releaseFirstPut();

      await expect(
        client.registerDevice(
          { ...context(endpointA), resolveCurrentRemoteConfig: () => live },
          { privacyMode: 'private', pushToken: 'a'.repeat(64), accountPublicKey: 'pk_a' }
        )
      ).resolves.toMatchObject({ registered: false });

      expect(requests).toEqual([`POST ${endpointA}/v1/auth/nonce`, `POST ${endpointA}/v1/auth/login`]);
      expect(containsDeviceBinding(mockStorage.get(ALERTS_STORE_STORAGE_KEY), endpointA, deviceId)).toBe(false);
    });
  });

  describe('live consent during remote requests', () => {
    const deviceId = 'dev_consent_1';

    function setup({
      signer: signerOverrides,
      response,
      sleepMs
    }: {
      signer?: Partial<AlertsVaultSigner>;
      response?: (path: string) => number | void;
      sleepMs?: () => Promise<void>;
    } = {}) {
      mockStorage.set(ALERTS_DEVICE_ID_KEY, deviceId);
      useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true, burnerWatchOptIn: true });
      const context = {
        remoteConfig: makeSnapshot(true),
        preferences: useAlertsStore.getState().preferences,
        platform: 'ios' as const,
        envOverride: 'http://127.0.0.1:8788',
        resolveCurrentPreferences: () => useAlertsStore.getState().preferences
      };
      const fetchMock = jest.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        const status = response?.(path) ?? 200;
        const payload =
          path === '/v1/auth/nonce'
            ? { nonce: 'n_consent' }
            : path === '/v1/auth/login'
              ? { accessToken: 'jwt_consent', expiresIn: 600, profileId: 'prof_consent' }
              : {};
        return { ok: status === 200, status, text: async () => JSON.stringify(payload) };
      });
      const client = new AlertsApiClient({
        signer: {
          getPublicKey: async () => 'pub_consent',
          signLogin: async () => 'sig_consent',
          getE2eePublicKey: async () => 'e2ee_consent',
          decryptEnvelope: async () => null,
          ...signerOverrides
        },
        fetchImpl: fetchMock as unknown as typeof fetch,
        sleepMs: sleepMs ?? (async () => {})
      });
      return { client, context, fetchMock };
    }

    it('retains the device ID when compensating deletion after opt-out fails', async () => {
      const { client, context, fetchMock } = setup({
        response: path => {
          if (path === '/v1/devices') useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
          if (path === '/v1/devices/' + deviceId) return 503;
          return 200;
        }
      });

      await expect(
        client.registerDevice(context, { privacyMode: 'private', pushToken: 'a'.repeat(64) })
      ).resolves.toEqual({
        registered: false,
        skipped: 'disabled'
      });
      expect(fetchMock).toHaveBeenCalledWith(
        context.envOverride + '/v1/devices/' + deviceId,
        expect.objectContaining({ method: 'DELETE' })
      );
      expect(useAlertsStore.getState().remoteSyncState).toMatchObject({
        deviceId,
        pendingUnregisterDeviceId: deviceId
      });
    });

    it.each([
      { boundary: 'device ID lookup', permittedPaths: [] },
      { boundary: 'E2EE key lookup', permittedPaths: [] },
      { boundary: 'public key lookup', permittedPaths: [] },
      { boundary: 'nonce request', permittedPaths: ['/v1/auth/nonce'] },
      { boundary: 'login signing', permittedPaths: ['/v1/auth/nonce'] },
      { boundary: 'login request', permittedPaths: ['/v1/auth/nonce', '/v1/auth/login'] }
    ])('stops outbound requests if remote push is revoked during $boundary', async ({ boundary, permittedPaths }) => {
      const revoke = jest.fn(() => useAlertsStore.getState().setPreferences({ remotePushOptIn: false }));
      const readStorage = mockStorage.get.bind(mockStorage);
      const { client, context, fetchMock } = setup({
        signer: {
          getE2eePublicKey: async () => {
            if (boundary === 'E2EE key lookup') revoke();
            return 'e2ee_consent';
          },
          getPublicKey: async () => {
            if (boundary === 'public key lookup') revoke();
            return 'pub_consent';
          },
          signLogin: async () => {
            if (boundary === 'login signing') revoke();
            return 'sig_consent';
          }
        },
        response: path => {
          if (
            (boundary === 'nonce request' && path === '/v1/auth/nonce') ||
            (boundary === 'login request' && path === '/v1/auth/login')
          ) {
            revoke();
          }
        }
      });
      const storageRead = jest.spyOn(mockStorage, 'get').mockImplementation(key => {
        if (key === ALERTS_DEVICE_ID_KEY && boundary === 'device ID lookup') revoke();
        return readStorage(key);
      });

      try {
        await client.registerDevice(context, { privacyMode: 'private', pushToken: 'a'.repeat(64) }).catch(() => {});
        expect(revoke).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(permittedPaths);
      } finally {
        storageRead.mockRestore();
      }
    });

    it('does not resend a device token if remote push is revoked during retry backoff', async () => {
      const backoff = jest.fn(async () => {
        useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
      });
      const { client, context, fetchMock } = setup({
        response: path => (path === '/v1/devices' ? 503 : 200),
        sleepMs: backoff
      });

      await client.registerDevice(context, { privacyMode: 'private', pushToken: 'a'.repeat(64) }).catch(() => {});
      expect(backoff).toHaveBeenCalled();
      expect(fetchMock.mock.calls.filter(([url]) => new URL(String(url)).pathname === '/v1/devices')).toHaveLength(1);
    });

    type ConsentRequest = Pick<ReturnType<typeof setup>, 'client' | 'context'>;

    const remoteActions = [
      { action: 'delete rule', send: ({ client, context }: ConsentRequest) => client.deleteRule(context, 'rule') },
      {
        action: 'snooze rule',
        send: ({ client, context }: ConsentRequest) => client.snoozeRule(context, 'rule', 60_000)
      },
      {
        action: 'reactivate rule',
        send: ({ client, context }: ConsentRequest) => client.reactivateRule(context, 'rule')
      },
      { action: 'fetch inbox', send: ({ client, context }: ConsentRequest) => client.fetchInbox(context) },
      { action: 'ack inbox', send: ({ client, context }: ConsentRequest) => client.ackInbox(context, ['event']) }
    ];

    it.each(remoteActions)('stops $action when consent changes during login signing', async ({ send }) => {
      const request = setup({
        signer: {
          signLogin: async () => {
            useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
            return 'sig_consent';
          }
        }
      });

      await send(request);
      expect(request.fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/v1/auth/nonce']);
    });

    it('sends current lockscreen privacy, quiet hours, and categories if they change during authentication', async () => {
      const quietHours = { enabled: true, startMin: 1320, endMin: 420, allowUrgent: true, timezone: 'UTC' };
      const categories = { ...useAlertsStore.getState().preferences.categories, prices: false };
      const { client, context, fetchMock } = setup({
        signer: {
          signLogin: async () => {
            useAlertsStore.getState().setPreferences({ privacyMode: 'private', quietHours, categories });
            return 'sig_consent';
          }
        }
      });

      useAlertsStore.getState().setPreferences({ privacyMode: 'rich' });
      await client.registerDevice(context, { privacyMode: 'rich', quietHours: context.preferences.quietHours });

      const request = fetchMock.mock.calls.find(([url]) => new URL(String(url)).pathname === '/v1/devices');
      expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({ privacyMode: 'private', quietHours, categories });
      expect(useAlertsStore.getState().remoteSyncState).toMatchObject({
        lastSyncedPrivacyMode: 'private',
        lastSyncedQuietHoursJson: JSON.stringify(quietHours),
        lastSyncedCategoriesJson: JSON.stringify(categories)
      });
    });

    it.each(['login signing', 'retry backoff'])(
      'recomputes synced watch rules after opt-out during %s',
      async boundary => {
        const disableWatch = () => useAlertsStore.getState().setPreferences({ burnerWatchOptIn: false });
        let syncRequests = 0;
        const { client, context, fetchMock } = setup({
          signer: {
            signLogin: async () => {
              if (boundary === 'login signing') disableWatch();
              return 'sig_consent';
            }
          },
          response: path =>
            path === '/v1/rules/sync' && ++syncRequests === 1 && boundary === 'retry backoff' ? 503 : 200,
          sleepMs: async () => disableWatch()
        });
        const common = {
          network: 'mainnet',
          status: 'active' as const,
          cooldownSec: 60,
          triggerCount: 0,
          createdAt: 1,
          updatedAt: 1
        };
        const rules: AlertRule[] = [
          {
            ...common,
            id: 'watch_pf_consent',
            kind: 'perps_fill',
            category: 'perps',
            params: { burnerAddress: '0x1111111111111111111111111111111111111111' }
          },
          {
            ...common,
            id: 'price_consent',
            kind: 'spot_price_target',
            category: 'prices',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '90000' }
          }
        ];

        await client.syncRules(context, rules);

        const requests = fetchMock.mock.calls.filter(([url]) => new URL(String(url)).pathname === '/v1/rules/sync');
        expect(JSON.parse(String(requests.at(-1)?.[1]?.body)).rules).toEqual([
          expect.objectContaining({ id: 'price_consent' })
        ]);
      }
    );
  });

  describe('edge cases, concurrency guards, and revision helpers', () => {
    const endpoint = 'https://alerts.edge.example';
    const otherEndpoint = 'https://alerts.other.example';
    const prefs = () => ({ ...createDefaultAlertPreferences(), enabled: true, remotePushOptIn: true });
    const ctx = (url = endpoint) => ({
      remoteConfig: makeSnapshot(true, url),
      preferences: prefs(),
      platform: 'ios' as const
    });
    const makeRes = (payload: unknown, status = 200) =>
      ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) }) as Response;
    const makeSigner = (overrides: Partial<AlertsVaultSigner> = {}): AlertsVaultSigner => ({
      getPublicKey: async () => 'pk-1',
      signLogin: async () => 'sig-1',
      getE2eePublicKey: async () => 'e2ee-1',
      decryptEnvelope: async () => null,
      ...overrides
    });

    it('handles inbox pagination edge cases, wallet scope checks, device scoping, and active-device checks', async () => {
      const fullItems = Array.from({ length: 100 }, (_, i) => ({
        id: `evt_${i}`,
        kind: 'price_target' as const,
        category: 'prices' as const,
        severity: 'normal' as const,
        redactedTitle: 't',
        redactedBody: 'b',
        createdAt: 1000 - i
      }));
      const invalidTailItems = fullItems.map((item, i) => (i === 99 ? { ...item, createdAt: undefined } : item));
      const ingested: string[] = [];

      // Full page with missing createdAt yields undefined continuation.
      await expect(
        readRemoteInboxPages(
          async () => ({ items: invalidTailItems, profileId: 'prof-1' }),
          undefined,
          () => true,
          async page => {
            ingested.push(page.profileId ?? 'none');
          }
        )
      ).resolves.toBeUndefined();

      // When older page profile changes, keep fresh continuation.
      const cont = { profileId: 'prof-1', before: { beforeCreatedAt: 901, beforeEventId: 'evt_99' } };
      await expect(
        readRemoteInboxPages(
          async before =>
            before ? { items: fullItems.slice(0, 2), profileId: 'prof-2' } : { items: fullItems, profileId: 'prof-1' },
          cont,
          () => true,
          async () => {}
        )
      ).resolves.toEqual({ profileId: 'prof-1', before: { beforeCreatedAt: 901, beforeEventId: 'evt_99' } });

      // When caller becomes stale after fetching older page, stop and return undefined.
      let checks = 0;
      await expect(
        readRemoteInboxPages(
          async () => ({ items: fullItems, profileId: 'prof-1' }),
          cont,
          () => {
            checks += 1;
            return checks < 3;
          },
          async () => {}
        )
      ).resolves.toBeUndefined();

      // isActiveAlertsDevice checks vault key match when recorded.
      const state = {
        ...useAlertsStore.getState().remoteSyncState,
        profileRegistered: true,
        registeredEndpoint: endpoint,
        deviceId: 'dev_12345678',
        registeredVaultPublicKey: 'pk-owner'
      };
      expect(
        isActiveAlertsDevice(state, { id: 'r1', endpoint, deviceId: 'dev_12345678', vaultPublicKey: 'pk-other' })
      ).toBe(false);
      expect(
        isActiveAlertsDevice(state, { id: 'r1', endpoint, deviceId: 'dev_12345678', vaultPublicKey: 'pk-owner' })
      ).toBe(true);

      // scopeWatchRuleIdForDevice is idempotent and blank deviceId leaves rules untouched.
      const watchRule: AlertRule = {
        id: 'watch_perps_1',
        kind: 'perps_fill',
        category: 'perps',
        network: 'mainnet',
        status: 'active',
        params: { burnerAddress: '0x1' },
        cooldownSec: 60,
        triggerCount: 0,
        createdAt: 1,
        updatedAt: 1
      };
      const scopedOnce = scopeWatchRuleIdForDevice(watchRule.id, 'dev_abc12345');
      expect(scopeWatchRuleIdForDevice(scopedOnce, 'dev_abc12345')).toBe(scopedOnce);
      expect(scopeWatchRulesForDevice([watchRule], '   ')).toEqual([watchRule]);
      expect(scopeWatchRulesForDevice([watchRule], 'dev_abc12345')[0]?.id).toBe(scopedOnce);
    });

    it('falls back gracefully when device-id storage read/write throws and handles reserveWatchRevision locks', async () => {
      const storageMod = require('lib/platform/storage-adapter') as {
        getStorageProvider: () => { get: jest.Mock; set: jest.Mock; remove: jest.Mock };
      };
      const spy = jest.spyOn(storageMod, 'getStorageProvider').mockReturnValue({
        get: jest.fn().mockRejectedValue(new Error('storage read failed')),
        set: jest.fn().mockRejectedValue(new Error('storage write failed')),
        remove: jest.fn().mockResolvedValue(undefined)
      });
      try {
        const id = await getOrCreateAlertsDeviceId();
        expect(id).toMatch(/^dev_/);
      } finally {
        spy.mockRestore();
      }

      // navigator.locks returning undefined for the watch revision lock throws in reserveWatchRevision.
      const prevLocks = (navigator as { locks?: unknown }).locks;
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: {
          request: jest.fn(async (name: string, cb: () => Promise<unknown>) =>
            name.startsWith('wallet_alerts_watch_rev') ? undefined : cb()
          )
        }
      });
      const client = new AlertsApiClient({
        signer: makeSigner(),
        fetchImpl: async () => makeRes({}),
        sleepMs: async () => {}
      });
      try {
        const rule: AlertRule = {
          id: 'watch_lock_fail',
          kind: 'perps_fill',
          category: 'perps',
          network: 'mainnet',
          status: 'active',
          params: { burnerAddress: '0x1' },
          cooldownSec: 60,
          triggerCount: 0,
          createdAt: 1,
          updatedAt: 1
        };
        await expect(
          client.syncRules({ ...ctx(), preferences: { ...prefs(), burnerWatchOptIn: true } }, [rule])
        ).rejects.toThrow('Could not reserve the Watch rule revision');
      } finally {
        Object.defineProperty(navigator, 'locks', { configurable: true, value: prevLocks });
      }
    });

    it('handles auth expectedPublicKey mismatches, double nonce_invalid, aborted 401 retry, default sleep, and error fallbacks', async () => {
      // Wallet scope check returns false before sending.
      const clientScope = new AlertsApiClient({ signer: makeSigner(), fetchImpl: async () => makeRes({}) });
      await expect(clientScope.deleteRule({ ...ctx(), isCurrentWalletScope: () => false }, 'r1')).resolves.toBe(false);

      // expectedPublicKey mismatch on fresh auth and when joining in-flight auth.
      let releasePk!: (v: string | null) => void;
      const clientAuthMismatch = new AlertsApiClient({
        signer: makeSigner({
          getPublicKey: () =>
            new Promise<string | null>(resolve => {
              releasePk = resolve;
            })
        }),
        fetchImpl: async input => {
          const path = new URL(String(input)).pathname;
          if (path === '/v1/auth/nonce') return makeRes({ nonce: 'n1' });
          if (path === '/v1/auth/login') return makeRes({ accessToken: 'tok', expiresIn: 600, profileId: 'p1' });
          return makeRes({});
        }
      });
      const firstAuth = clientAuthMismatch.ensureAuthenticated(endpoint, false, undefined, undefined, 'pk-actual');
      const secondAuth = clientAuthMismatch.ensureAuthenticated(endpoint, false, undefined, undefined, 'pk-other');
      releasePk('pk-actual');
      await expect(firstAuth).resolves.toBe('tok');
      await expect(secondAuth).rejects.toMatchObject({ code: 'alerts_request_cancelled' });

      const clientFreshMismatch = new AlertsApiClient({
        signer: makeSigner({ getPublicKey: async () => 'pk-actual' }),
        fetchImpl: async () => makeRes({})
      });
      await expect(
        clientFreshMismatch.ensureAuthenticated(endpoint, true, undefined, undefined, 'pk-expected')
      ).rejects.toMatchObject({ code: 'alerts_request_cancelled' });

      // Double nonce_invalid exhausts attempts and throws auth_failed.
      const clientNonceFail = new AlertsApiClient({
        signer: makeSigner(),
        fetchImpl: async input => {
          const path = new URL(String(input)).pathname;
          if (path === '/v1/auth/nonce') return makeRes({ nonce: 'n1' });
          if (path === '/v1/auth/login') return makeRes({ error: 'nonce_invalid' }, 401);
          return makeRes({});
        }
      });
      await expect(clientNonceFail.ensureAuthenticated(endpoint)).rejects.toMatchObject({ code: 'nonce_invalid' });

      // Non-Error throw in fetchImpl maps to network_error after retries with default sleep.
      jest.useFakeTimers();
      try {
        let attempts = 0;
        const clientNetErr = new AlertsApiClient({
          signer: makeSigner(),
          fetchImpl: async input => {
            const path = new URL(String(input)).pathname;
            if (path === '/v1/auth/nonce') {
              attempts += 1;
              return Promise.reject('boom');
            }
            return makeRes({});
          }
        });
        const p = clientNetErr.ensureAuthenticated(endpoint).catch(e => e);
        await jest.runAllTimersAsync();
        const err = await p;
        expect(err).toBeInstanceOf(AlertsApiError);
        expect(err).toMatchObject({ status: 0, code: 'network_error' });
        expect(attempts).toBe(3);
      } finally {
        jest.useRealTimers();
      }

      // 401 with aborted external signal does not refresh token.
      const ctrl = new AbortController();
      let loginCalls = 0;
      const clientAborted401 = new AlertsApiClient({
        signer: makeSigner(),
        fetchImpl: async input => {
          const path = new URL(String(input)).pathname;
          if (path === '/v1/auth/nonce') return makeRes({ nonce: 'n1' });
          if (path === '/v1/auth/login') {
            loginCalls += 1;
            return makeRes({ accessToken: 'tok', expiresIn: 600, profileId: 'p1' });
          }
          ctrl.abort(new Error('cancelled'));
          return makeRes({}, 401);
        }
      });
      await expect(clientAborted401.ensureAuthenticated(endpoint, false, undefined, undefined)).resolves.toBe('tok');
      await expect(
        (clientAborted401 as any).requestAuthed(endpoint, 'GET', '/v1/inbox', undefined, ctrl.signal)
      ).rejects.toMatchObject({ status: 401, code: 'http_401' });
      expect(loginCalls).toBe(1);
    });

    it('covers registerDevice guard branches, account scope mismatch, vault lock, canStart false, retirement cap, and opt-out cleanup', async () => {
      // Mismatched current account marks registration skipped/disabled.
      const clientAcctMismatch = new AlertsApiClient({
        signer: makeSigner(),
        fetchImpl: async () => makeRes({}),
        getCurrentAccountPublicKey: () => 'pk-other'
      });
      await expect(
        clientAcctMismatch.registerDevice(ctx(), { privacyMode: 'private', accountPublicKey: 'pk-req' })
      ).resolves.toEqual({ registered: false, skipped: 'disabled' });

      // Vault public key null after e2ee key returns skipped: locked.
      const clientLocked = new AlertsApiClient({
        signer: makeSigner({ getPublicKey: async () => null }),
        fetchImpl: async () => makeRes({})
      });
      await expect(clientLocked.registerDevice(ctx(), { privacyMode: 'private' })).resolves.toEqual({
        registered: false,
        skipped: 'locked'
      });

      // canStart returning false cancels before PUT and forgets candidate.
      const clientCanStart = new AlertsApiClient({
        signer: makeSigner(),
        fetchImpl: async input => {
          const path = new URL(String(input)).pathname;
          if (path === '/v1/auth/nonce') return makeRes({ nonce: 'n1' });
          if (path === '/v1/auth/login') return makeRes({ accessToken: 'tok', expiresIn: 600, profileId: 'p1' });
          throw new Error('PUT should not fire');
        }
      });
      await expect(
        clientCanStart.registerDevice(ctx(), { privacyMode: 'private', canStart: () => false })
      ).resolves.toEqual({ registered: false, skipped: 'disabled' });

      // Exceeding MAX_ALERTS_DEVICE_RETIREMENTS aborts registration cleanly.
      const fullRetired = Array.from({ length: MAX_ALERTS_DEVICE_RETIREMENTS }, (_, i) => ({
        id: `ret_${i}`,
        endpoint: `https://old-${i}.example`,
        deviceId: `dev_old_${i}`,
        vaultPublicKey: 'pk-1'
      }));
      useAlertsStore.getState().setRemoteSyncState({ retiredDevices: fullRetired });
      const clientCap = new AlertsApiClient({
        signer: makeSigner(),
        fetchImpl: async input => {
          const path = new URL(String(input)).pathname;
          if (path === '/v1/auth/nonce') return makeRes({ nonce: 'n1' });
          if (path === '/v1/auth/login') return makeRes({ accessToken: 'tok', expiresIn: 600, profileId: 'p1' });
          return makeRes({});
        }
      });
      await expect(clientCap.registerDevice(ctx(), { privacyMode: 'private' })).resolves.toEqual({
        registered: false,
        skipped: 'disabled'
      });

      // Rethrows non-cancelled error when still eligible.
      mockStorage.clear();
      useAlertsStore.getState().reset();
      useAlertsStore.getState().setPreferences(prefs());
      const clientErr = new AlertsApiClient({
        signer: makeSigner(),
        sleepMs: async () => {},
        fetchImpl: async input => {
          const path = new URL(String(input)).pathname;
          if (path === '/v1/auth/nonce') return makeRes({ nonce: 'n1' });
          if (path === '/v1/auth/login') return makeRes({ accessToken: 'tok', expiresIn: 600, profileId: 'p1' });
          return makeRes({ error: 'server_err', message: 'boom' }, 500);
        }
      });
      await expect(clientErr.registerDevice(ctx(), { privacyMode: 'private' })).rejects.toMatchObject({
        status: 500,
        code: 'server_err'
      });

      // Already-active same (endpoint, deviceId, vaultPublicKey) clears pendingUnregisterDeviceId and reuses registration.
      mockStorage.set(ALERTS_DEVICE_ID_KEY, 'dev_reuse_1');
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: endpoint,
        deviceId: 'dev_reuse_1',
        registeredVaultPublicKey: 'pk-1',
        pendingUnregisterDeviceId: 'dev_reuse_1'
      });
      const clientReuse = new AlertsApiClient({
        signer: makeSigner(),
        fetchImpl: async input => {
          const path = new URL(String(input)).pathname;
          if (path === '/v1/auth/nonce') return makeRes({ nonce: 'n1' });
          if (path === '/v1/auth/login') return makeRes({ accessToken: 'tok', expiresIn: 600, profileId: 'p1' });
          return makeRes({ registrationId: 'reg-reuse' });
        }
      });
      await expect(clientReuse.registerDevice(ctx(), { privacyMode: 'private' })).resolves.toEqual({
        registered: true,
        deviceId: 'dev_reuse_1'
      });
      expect(useAlertsStore.getState().remoteSyncState.pendingUnregisterDeviceId).toBeUndefined();

      // Opt-out cleanup skips deleting when owner is bound to a different endpoint.
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: otherEndpoint,
        deviceId: 'dev_other_1',
        registeredVaultPublicKey: 'pk-1'
      });
      let livePrefs = prefs();
      const clientOptOut = new AlertsApiClient({
        signer: makeSigner(),
        resolveCurrentPreferences: () => livePrefs,
        fetchImpl: async input => {
          const path = new URL(String(input)).pathname;
          if (path === '/v1/auth/nonce') return makeRes({ nonce: 'n1' });
          if (path === '/v1/auth/login') return makeRes({ accessToken: 'tok', expiresIn: 600, profileId: 'p1' });
          livePrefs = { ...livePrefs, remotePushOptIn: false };
          return makeRes({ registrationId: 'reg-opt' });
        }
      });
      await expect(clientOptOut.registerDevice(ctx(), { privacyMode: 'private' })).resolves.toEqual({
        registered: false,
        skipped: 'disabled'
      });

      // Superseded after hydrate returns skipped: superseded without PUT.
      useAlertsStore.getState().reset();
      useAlertsStore.getState().setPreferences(prefs());
      const clientSuperseded = new AlertsApiClient({
        signer: makeSigner(),
        fetchImpl: async input => {
          const path = new URL(String(input)).pathname;
          if (path === '/v1/auth/nonce') return makeRes({ nonce: 'n1' });
          if (path === '/v1/auth/login') return makeRes({ accessToken: 'tok', expiresIn: 600, profileId: 'p1' });
          throw new Error('should not PUT');
        }
      });
      const reg1 = clientSuperseded.registerDevice(ctx(), { privacyMode: 'private' });
      const reg2 = clientSuperseded.registerDevice(ctx(), {
        privacyMode: 'private',
        canStart: () => false
      });
      await expect(reg1).resolves.toEqual({ registered: false, skipped: 'superseded' });
      await expect(reg2).resolves.toEqual({ registered: false, skipped: 'disabled' });
    });

    it('covers syncRules stale_registration, changed watch preferences, superseded store state, rule action params, and cleanup aborts', async () => {
      const rule: AlertRule = {
        id: 'price_r1',
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        status: 'active',
        params: { symbol: 'BTC', direction: 'above', targetPrice: '100' },
        cooldownSec: 60,
        triggerCount: 0,
        createdAt: 1,
        updatedAt: 1
      };
      useAlertsStore.getState().setPreferences(prefs());
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: endpoint,
        deviceId: 'dev_sync_1',
        registrationId: 'reg_sync_1',
        registeredVaultPublicKey: 'pk-1'
      });

      // snapshotRevision cancels when burnerWatchOptIn changed from live preferences.
      const clientWatchDrift = new AlertsApiClient({
        signer: makeSigner(),
        resolveCurrentPreferences: () => ({ ...prefs(), burnerWatchOptIn: true }),
        fetchImpl: async () => makeRes({})
      });
      await expect(
        clientWatchDrift.syncRules(
          {
            ...ctx(),
            preferences: { ...prefs(), burnerWatchOptIn: false },
            snapshotRevision: 2,
            registrationId: 'reg_sync_1'
          },
          [rule]
        )
      ).resolves.toEqual({ synced: 0, skipped: 'disabled' });

      // stale_registration clears store binding and returns skipped: stale_registration.
      const clientStale = new AlertsApiClient({
        signer: makeSigner(),
        fetchImpl: async input => {
          const path = new URL(String(input)).pathname;
          if (path === '/v1/auth/nonce') return makeRes({ nonce: 'n1' });
          if (path === '/v1/auth/login') return makeRes({ accessToken: 'tok', expiresIn: 600, profileId: 'p1' });
          return makeRes({ skipped: 'stale_registration' });
        }
      });
      await expect(
        clientStale.syncRules({ ...ctx(), snapshotRevision: 3, registrationId: 'reg_sync_1' }, [rule])
      ).resolves.toEqual({ synced: 0, skipped: 'disabled' });
      expect(useAlertsStore.getState().remoteSyncState.profileRegistered).toBe(false);

      // syncRules rethrows non-invalid_device_id errors and detects superseded registeredEndpoint.
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: endpoint,
        deviceId: 'dev_sync_err',
        registrationId: 'reg_sync_err',
        registeredVaultPublicKey: 'pk-1'
      });
      const clientSyncErr = new AlertsApiClient({
        signer: makeSigner(),
        sleepMs: async () => {},
        fetchImpl: async input => {
          const path = new URL(String(input)).pathname;
          if (path === '/v1/auth/nonce') return makeRes({ nonce: 'n1' });
          if (path === '/v1/auth/login') return makeRes({ accessToken: 'tok', expiresIn: 600, profileId: 'p1' });
          return makeRes({ error: 'server_down' }, 500);
        }
      });
      await expect(clientSyncErr.syncRules(ctx(), [rule])).rejects.toMatchObject({
        status: 500,
        code: 'server_down',
        message: 'Alerts API HTTP 500'
      });

      // deviceIdFor rethrows storage failures when looking for a replacement device id.
      const storeModForId = await import('./store');
      await storeModForId.updateDurableAlertsRemoteSyncState(() => ({
        profileRegistered: true,
        registeredEndpoint: otherEndpoint,
        deviceId: 'dev_collide_1',
        registeredVaultPublicKey: 'pk-1'
      }));
      mockStorage.set(ALERTS_DEVICE_ID_KEY, 'dev_collide_1');
      const storageMod = require('lib/platform/storage-adapter') as {
        getStorageProvider: () => { get: jest.Mock; set: jest.Mock; remove: jest.Mock };
      };
      let devCalls = 0;
      const storeSpy = jest.spyOn(storageMod, 'getStorageProvider').mockReturnValue({
        get: jest.fn(async (keys: string[]) => {
          if (keys.includes(ALERTS_DEVICE_ID_KEY)) {
            devCalls += 1;
            if (devCalls >= 2) {
              throw new Error('replacement read failed');
            }
          }
          return Object.fromEntries(keys.map(k => [k, mockStorage.get(k)]));
        }),
        set: jest.fn(async () => undefined),
        remove: jest.fn(async () => undefined)
      });
      try {
        const clientIdFail = new AlertsApiClient({ signer: makeSigner(), fetchImpl: async () => makeRes({}) });
        await expect(clientIdFail.registerDevice(ctx(), { privacyMode: 'private' })).rejects.toThrow(
          'replacement read failed'
        );
      } finally {
        storeSpy.mockRestore();
      }
      mockStorage.clear();

      // Re-registering while an identical retirement entry already exists does not duplicate it.
      useAlertsStore.getState().reset();
      useAlertsStore.getState().setPreferences(prefs());
      mockStorage.set(ALERTS_DEVICE_ID_KEY, 'dev_new_dup');
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: otherEndpoint,
        deviceId: 'dev_old_dup',
        registeredVaultPublicKey: 'pk-1',
        retiredDevices: [
          { id: 'ret_existing', endpoint: otherEndpoint, deviceId: 'dev_old_dup', vaultPublicKey: 'pk-1' }
        ]
      });
      const clientDupRet = new AlertsApiClient({
        signer: makeSigner(),
        fetchImpl: async input => {
          const path = new URL(String(input)).pathname;
          if (path === '/v1/auth/nonce') return makeRes({ nonce: 'n1' });
          if (path === '/v1/auth/login') return makeRes({ accessToken: 'tok', expiresIn: 600, profileId: 'p1' });
          return makeRes({ registrationId: 'reg-dup' });
        }
      });
      await expect(clientDupRet.registerDevice(ctx(), { privacyMode: 'private' })).resolves.toMatchObject({
        registered: true
      });
      expect(
        useAlertsStore.getState().remoteSyncState.retiredDevices?.filter(r => r.deviceId === 'dev_old_dup')
      ).toHaveLength(1);

      // Superseded endpoint/deviceId after syncRules returns skipped: superseded.
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: endpoint,
        deviceId: 'dev_sync_2',
        registrationId: 'reg_sync_2',
        registeredVaultPublicKey: 'pk-1'
      });
      const clientSyncSup = new AlertsApiClient({
        signer: makeSigner(),
        fetchImpl: async input => {
          const path = new URL(String(input)).pathname;
          if (path === '/v1/auth/nonce') return makeRes({ nonce: 'n1' });
          if (path === '/v1/auth/login') return makeRes({ accessToken: 'tok', expiresIn: 600, profileId: 'p1' });
          useAlertsStore.getState().setRemoteSyncState({ deviceId: 'dev_replaced' });
          return makeRes({});
        }
      });
      await expect(clientSyncSup.syncRules(ctx(), [rule])).resolves.toEqual({ synced: 0, skipped: 'disabled' });

      // Rule action optional payload fields (deleteRule, snoozeRuleOutcome, reactivateRule) & sendTestPush missing binding.
      const bodies: Array<{ path: string; body: unknown }> = [];
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: endpoint,
        deviceId: 'dev_act_1',
        registrationId: 'reg_act_1',
        registeredVaultPublicKey: 'pk-1'
      });
      const clientActions = new AlertsApiClient({
        signer: makeSigner(),
        fetchImpl: async (input, init) => {
          const path = new URL(String(input)).pathname;
          if (path === '/v1/auth/nonce') return makeRes({ nonce: 'n1' });
          if (path === '/v1/auth/login') return makeRes({ accessToken: 'tok', expiresIn: 600, profileId: 'p1' });
          bodies.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
          return makeRes({ applied: true });
        }
      });
      await expect(clientActions.deleteRule(ctx(), 'r1', 7)).resolves.toBe(true);
      await expect(clientActions.snoozeRuleOutcome(ctx(), 'r1', 60_000, 8, 9, 7, 999_000)).resolves.toBe('applied');
      await expect(
        clientActions.reactivateRule(ctx(), 'r1', 5000, { clientRevision: 10, armRevision: 11 }, 9)
      ).resolves.toBe(true);
      expect(bodies).toEqual([
        { path: '/v1/rules/r1', body: { clientRevision: 7 } },
        {
          path: '/v1/rules/r1/snooze',
          body: {
            durationMs: 60_000,
            snoozedUntil: 999_000,
            clientRevision: 8,
            expectedArmRevision: 9,
            expectedClientRevision: 7
          }
        },
        {
          path: '/v1/rules/r1/reactivate',
          body: { reactivatedAt: 5000, clientRevision: 10, armRevision: 11, expectedSyncedClientRevision: 9 }
        }
      ]);

      // sendTestPush targeted without registrationId returns cancelled fallback.
      useAlertsStore.getState().setRemoteSyncState({ registrationId: undefined });
      await expect(
        clientActions.sendTestPush(ctx(), { accountPublicKey: 'pk-a', network: 'mainnet' })
      ).resolves.toEqual({ sent: false, delivered: 0 });

      // unregisterDevice with invalid URL or wrong vault key returns false.
      await expect(
        clientActions.unregisterDevice(null, 'dev_x', 'ios', '', undefined, 'http://not-loopback.example')
      ).resolves.toBe(false);
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: endpoint,
        deviceId: 'dev_wrong_vault',
        registeredVaultPublicKey: 'pk-other'
      });
      await expect(clientActions.unregisterDevice(ctx().remoteConfig, 'dev_wrong_vault', 'ios')).resolves.toBe(false);

      // deleteRetiredDevice returns false when record is no longer retired.
      await expect(
        clientActions.unregisterDevice(null, 'dev_gone', 'ios', '', undefined, undefined, {
          id: 'missing',
          endpoint,
          deviceId: 'dev_gone',
          vaultPublicKey: 'pk-1'
        })
      ).resolves.toBe(false);

      // deleteRemoteProfileBestEffort returns false when signer returns null and when active vault key mismatches.
      const clientNoVault = new AlertsApiClient({
        signer: makeSigner({ getPublicKey: async () => null }),
        fetchImpl: async () => makeRes({})
      });
      await expect(clientNoVault.deleteRemoteProfileBestEffort(makeSnapshot(true, endpoint))).resolves.toBe(false);

      // deleteActiveProfile returns false when vault key changed before DELETE and keeps unrelated retired entries on success.
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: endpoint,
        deviceId: 'dev_del_1',
        registrationId: 'reg_del_1',
        registeredVaultPublicKey: 'pk-1',
        retiredDevices: [
          { id: 'ret_same', endpoint, deviceId: 'dev_old', vaultPublicKey: 'pk-1' },
          { id: 'ret_other_ep', endpoint: otherEndpoint, deviceId: 'dev_old2', vaultPublicKey: 'pk-other' }
        ]
      });
      const clientDelMismatch = new AlertsApiClient({
        signer: makeSigner({ getPublicKey: async () => 'pk-1' }),
        fetchImpl: async input => {
          const path = new URL(String(input)).pathname;
          if (path === '/v1/auth/nonce') return makeRes({ nonce: 'n1' });
          if (path === '/v1/auth/login') return makeRes({ accessToken: 'tok', expiresIn: 600, profileId: 'p1' });
          return makeRes({ deleted: true });
        }
      });
      await expect(
        clientDelMismatch.deleteRemoteProfileBestEffort(makeSnapshot(true, endpoint), { timeoutMs: 0 })
      ).resolves.toBe(true);
      expect(useAlertsStore.getState().remoteSyncState.retiredDevices).toEqual([
        { id: 'ret_other_ep', endpoint: otherEndpoint, deviceId: 'dev_old2', vaultPublicKey: 'pk-other' }
      ]);
      // Run again with abort-check returning false when getPublicKey flips mid-deleteActiveProfile.
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: endpoint,
        deviceId: 'dev_del_2',
        registrationId: 'reg_del_2',
        registeredVaultPublicKey: 'pk-1'
      });
      let pkCalls = 0;
      const clientPkFlip = new AlertsApiClient({
        signer: makeSigner({
          getPublicKey: async () => {
            pkCalls += 1;
            return pkCalls === 1 ? 'pk-1' : 'pk-other';
          }
        }),
        fetchImpl: async () => makeRes({})
      });
      await expect(
        clientPkFlip.deleteRemoteProfileBestEffort(makeSnapshot(true, endpoint), { timeoutMs: 0 })
      ).resolves.toBe(false);
    });
  });
});
