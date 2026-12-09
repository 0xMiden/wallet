import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';

import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import {
  AlertsApiClient,
  AlertsApiError,
  isLoopbackHttpUrl,
  isRemoteAlertsEligible,
  isValidAlertsServiceUrl,
  resolveAlertsApiUrl
} from './api-client';
import { createDefaultAlertPreferences } from './constants';
import {
  alertsE2eePublicKeyFromSecret,
  decryptAlertPayloadEnvelope,
  encryptAlertPayloadEnvelope,
  fromBase64Url,
  generateAlertsE2eeSecretKey
} from './crypto';
import { useAlertsStore } from './store';

const mockStorage = new Map<string, unknown>();

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: async (keys: string[]) => Object.fromEntries(keys.map(k => [k, mockStorage.get(k)])),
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
});
