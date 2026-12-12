import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { expect, test } from '@playwright/test';

import { CdpBridge, type CdpSession } from '../ios/helpers/cdp-bridge';
import { createNotificationAlertGate, warmUpIdb } from '../ios/helpers/system-alerts';

const BUNDLE_ID = 'com.miden.bread';
const TITLE = 'Bread';
const BODY = 'Open Bread to view your test alert.';
const execFileAsync = promisify(execFile);

async function phase<T>(name: string, timeoutMs: number, run: () => Promise<T>): Promise<T> {
  process.stdout.write(`[live-apns] ${name}\n`);
  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    return await Promise.race([run(), deadline]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Unknown error';
    throw new Error(`${name}: ${detail.replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gim, '[id]')}`);
  } finally {
    clearTimeout(timer);
  }
}

const simctl = (args: string[], timeout: number, env = process.env) =>
  execFileAsync('xcrun', ['simctl', ...args], { timeout, env });

function relayOrigin(): string {
  const url = new URL(process.env.E2E_APNS_SANDBOX_RELAY_URL ?? '');
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('APNs sandbox relay must be an HTTPS origin');
  }
  return url.origin;
}

async function relayRequest(
  origin: string,
  path: string,
  method: string,
  body?: object,
  accessToken?: string
): Promise<Record<string, unknown>> {
  const response = await fetch(origin + path, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  if (!response.ok) throw new Error(`Sandbox relay ${method} ${path} returned HTTP ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

async function hasDeliveredEvent(session: CdpSession, eventId: string): Promise<boolean> {
  return (
    (await session.eval<boolean>(`
    return window.liveApnsReceipt === ${JSON.stringify(eventId)};
  `)) === true
  );
}

test('iOS receives the real APNs sandbox notification from the relay', async () => {
  const udid = process.env.E2E_APNS_SIMULATOR_UDID;
  if (!udid || !/^[0-9a-f-]{36}$/i.test(udid)) throw new Error('Dedicated simulator UDID is required');
  const origin = relayOrigin();
  const appPath = resolve('ios/App/build/Build/Products/Debug-iphonesimulator/App.app');
  let session: CdpSession | undefined;
  let installed = false;

  try {
    await phase('Wait for the iPhone simulator', 90_000, () => simctl(['bootstatus', udid, '-b'], 85_000));
    await phase('Clear the simulator Wallet install', 30_000, () => simctl(['uninstall', udid, BUNDLE_ID], 25_000));
    await phase('Install Wallet', 60_000, () => simctl(['install', udid, appPath], 55_000));
    installed = true;
    await phase('Launch Wallet', 35_000, () =>
      simctl(['launch', udid, BUNDLE_ID], 30_000, { ...process.env, SIMCTL_CHILD_BREAD_LIVE_APNS_SANDBOX: '1' })
    );
    const cdp = await phase('Connect to the Wallet WebView', 90_000, () =>
      CdpBridge.connect({ udid, bundleId: BUNDLE_ID })
    );
    session = cdp;
    await phase('Warm the notification prompt driver', 25_000, () => warmUpIdb(udid, { attempts: 1 }));
    await phase('Grant iOS notification permission', 55_000, async () => {
      const gate = createNotificationAlertGate(udid, { onLog: () => undefined });
      const stopObserving = cdp.onConsoleLog(entry => gate.observeConsole(entry.text));
      try {
        await cdp.eval(`
          window.Capacitor.nativePromise('LocalNotifications', 'requestPermissions', {})
            .then(result => { window.liveApnsPermission = result.display; })
            .catch(() => { window.liveApnsPermission = 'error'; });
          return true;
        `);
        expect((await gate.settlePrompt(40_000)).answered, 'iOS notification permission prompt was answered').toBe(
          true
        );
        await expect.poll(() => cdp.eval('return window.liveApnsPermission;')).toBe('granted');
      } finally {
        stopObserving();
      }
    });
    const pushToken = await phase('Register for an Apple sandbox device token', 50_000, async () => {
      await cdp.eval(`
        window.Capacitor.nativePromise('PushAlerts', 'registerForPush', {}).then(result => {
          if (result.supported === true && typeof result.token === 'string' && /^[0-9a-f]{64,256}$/i.test(result.token)) {
            window.liveApnsToken = result.token;
            window.liveApnsRegistration = 'registered';
          } else {
            window.liveApnsRegistration = result.reason === 'Timed out waiting for APNs token' ? 'timeout' : 'unsupported';
          }
        }).catch(() => { window.liveApnsRegistration = 'error'; });
        return true;
      `);
      await expect
        .poll(() => cdp.eval('return window.liveApnsRegistration ?? "pending";'), {
          timeout: 30_000,
          message: 'Wallet gets an Apple sandbox device token'
        })
        .toBe('registered');
      return cdp.eval<string>(`
        const token = window.liveApnsToken;
        delete window.liveApnsToken;
        return token;
      `);
    });

    process.stdout.write('[live-apns] Authenticate to the isolated relay\n');
    // Relay identity is ephemeral. A funded chain account and wallet import are unnecessary.
    const key = secp256k1.utils.randomPrivateKey();
    const publicKey = bytesToHex(secp256k1.getPublicKey(key, true));
    const { nonce } = await relayRequest(origin, '/v1/auth/nonce', 'POST', { publicKey });
    if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) throw new Error('Invalid relay nonce');
    const message = `miden-alerts:login:${nonce}:${publicKey}`;
    const signature = bytesToHex(
      secp256k1.sign(sha256(utf8ToBytes(message)), key, { prehash: false, lowS: true }).toCompactRawBytes()
    );
    const { accessToken } = await relayRequest(origin, '/v1/auth/login', 'POST', { publicKey, message, signature });
    if (typeof accessToken !== 'string' || !accessToken) throw new Error('Relay did not return a test session');

    try {
      const deviceId = randomUUID();
      const accountRef = bytesToHex(sha256(utf8ToBytes(publicKey)));
      const e2eePublicKey = generateKeyPairSync('x25519')
        .publicKey.export({ format: 'der', type: 'spki' })
        .subarray(-32)
        .toString('base64url');
      for (const network of ['testnet', 'mainnet'] as const) {
        process.stdout.write(`[live-apns] Register and send the ${network} relay event\n`);
        const registration = await relayRequest(
          origin,
          '/v1/devices',
          'PUT',
          {
            deviceId,
            accountRef,
            network,
            platform: 'ios',
            privacyMode: 'private',
            e2eePublicKey,
            pushToken
          },
          accessToken
        );
        expect(registration.network).toBe(network);
        const { registrationId } = registration;
        if (typeof registrationId !== 'string' || !registrationId)
          throw new Error('Relay did not confirm registration');
        const { sent, delivered, eventId } = await relayRequest(
          origin,
          '/v1/profile/test-push',
          'POST',
          {
            deviceId,
            registrationId,
            accountRef,
            network
          },
          accessToken
        );
        expect(sent).toBe(true);
        expect(delivered, `Apple accepted exactly one ${network} sandbox push`).toBe(1);
        if (typeof eventId !== 'string' || !eventId) throw new Error('Relay did not return an event ID');
        const probe = `
          window.Capacitor.nativePromise('LocalNotifications', 'getDeliveredNotifications', {})
            .then(({ notifications }) => {
              const found = notifications.some(notification =>
                notification.extra?.eventId === ${JSON.stringify(eventId)} &&
                notification.title === ${JSON.stringify(TITLE)} && notification.body === ${JSON.stringify(BODY)}
              );
              if (found) window.liveApnsReceipt = ${JSON.stringify(eventId)};
            });
          return true;
        `;
        await phase(`Read the real ${network} notification from iOS Notification Center`, 95_000, async () => {
          await expect
            .poll(
              async () => {
                await cdp.eval(probe);
                return hasDeliveredEvent(cdp, eventId);
              },
              { timeout: 90_000, message: `iOS Notification Center contains the exact ${network} relay event` }
            )
            .toBe(true);
        });
      }
    } finally {
      const result = await relayRequest(origin, '/v1/profile', 'DELETE', undefined, accessToken);
      expect(result.deleted, 'The isolated relay profile was deleted').toBe(true);
    }
  } finally {
    try {
      await session?.close();
    } finally {
      if (installed)
        await phase('Remove the simulator Wallet install', 25_000, () =>
          simctl(['uninstall', udid, BUNDLE_ID], 20_000)
        );
    }
  }
});
