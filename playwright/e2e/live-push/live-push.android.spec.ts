import { randomUUID } from 'node:crypto';

import { expect, test } from '@playwright/test';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';

import { AndroidWalletPage } from '../android/helpers/android-wallet-page';
import { CdpBridge } from '../android/helpers/cdp-bridge';
import { EmulatorControl } from '../android/helpers/emulator-control';

import { dismissTelemetryConsent } from '../helpers/telemetry-consent';
import {
  checkLivePushRelay,
  hasNewRelayNotification,
  livePushDeleteAcknowledged
} from '../../../scripts/ci/e2e-live-push.mjs';
import { AUTO_CONSUME_STORAGE_KEY } from '../../../src/lib/settings/constants';

const PACKAGE = 'com.miden.wallet';
const settings = '[data-testid="alerts-settings-tab"]';
const remoteToggle = '[data-testid="alerts-remote-optin-toggle"]';
const delivery = `
  const done = arguments[0];
  window.Capacitor.nativePromise('LocalNotifications', 'getDeliveredNotifications', {})
    .then(({ notifications }) => done(notifications?.map(({ id, title, body }) => ({ id, title, body }))))
    .catch(() => done(null));
`;

interface AndroidNotification {
  id: number;
  title: string;
  body: string;
}

test('receives a real FCM test notification in the Android notification center', async () => {
  const network = process.env.E2E_NETWORK;
  const endpoint: string = await checkLivePushRelay(network);
  const serial = process.env.ANDROID_SERIAL;
  if (!serial || !/^emulator-\d+$/.test(serial)) throw new Error('Expected a dedicated Google APIs Android emulator');

  const emulator = new EmulatorControl();
  const hostPort = 9784;
  await emulator.grantNotifications(serial, PACKAGE);
  await emulator.launch(serial, PACKAGE);
  try {
    const cdp = await CdpBridge.connect({ serial, packageName: PACKAGE, hostPort });
    try {
      const wallet = new AndroidWalletPage({ cdp, emulator, serial, packageName: PACKAGE });
      const mainnet = network === 'mainnet';
      const mnemonic = mainnet ? process.env.E2E_MAINNET_PLAIN_SEED?.trim() : generateMnemonic(wordlist);
      if (!mnemonic) throw new Error('E2E_MAINNET_PLAIN_SEED is required for the mainnet push test');
      await wallet.waitFor('[data-testid="onboarding-welcome"]', { timeoutMs: 45_000 });
      expect(await wallet.evalJs('return document.documentElement.dataset.network;')).toBe(network);
      expect(await wallet.evalJs('return window.__TEST_NO_TRANSACTIONS__;')).toBe(true);
      const disableAutoConsume = () =>
        cdp.evalAsync<boolean>(`
          const done = arguments[0];
          const key = ${JSON.stringify(AUTO_CONSUME_STORAGE_KEY)};
          localStorage.setItem(key, 'false');
          window.Capacitor.nativePromise('Preferences', 'set', { key, value: 'false' })
            .then(() => window.Capacitor.nativePromise('Preferences', 'get', { key }))
            .then(({ value }) => done(value === 'false' && localStorage.getItem(key) === 'false'), () => done(false));
        `);
      if (mainnet) expect(await disableAutoConsume()).toBe(true);
      // Seed the fixture on the build's network without running the onboarding mainnet migration.
      // The production Wallet registration still checks that the mainnet fixture is already admitted.
      const ready = await cdp.evalAsync<boolean>(
        `const done = arguments[0];
           window.__TEST_STORE__.getState()
             .registerWallet(${JSON.stringify(mainnet ? 'on-chain' : 'off-chain')},
                             ${JSON.stringify(randomUUID())}, ${JSON.stringify(mnemonic)}, ${mainnet})
             .then(() => done(true), () => done(false));`,
        { timeoutMs: 120_000 }
      );
      if (!ready) throw new Error(`The ${network} E2E wallet could not be prepared`);
      // Import clears the platform preferences mirror.
      if (mainnet) expect(await disableAutoConsume()).toBe(true);
      await wallet.navigateHome();
      await dismissTelemetryConsent(wallet, { nextSurface: '[data-testid="explore-page"]', timeoutMs: 60_000 });
      await wallet.navigateTo('/settings/notifications');
      await wallet.waitFor(settings, { timeoutMs: 30_000 });
      expect(await wallet.evalJs('return document.documentElement.dataset.network;')).toBe(network);
      await expect.poll(() => wallet.locatorText('[data-testid="alerts-os-permission-pill"]')).toBe('Allowed');

      // Observe the real requests without substituting a transport or returning a synthetic response.
      await wallet.evalJs(`
        const endpoint = ${JSON.stringify(endpoint)};
        const network = ${JSON.stringify(network)};
        const deleteAcknowledged = ${livePushDeleteAcknowledged.toString()};
        const originalFetch = window.fetch;
        const proof = { registrationId: '', deviceId: '', accepted: false, unregistered: false };
        window.livePushProof = proof;
        window.fetch = async function(input, options) {
          const response = await originalFetch.call(this, input, options);
          if (!response.ok || response.url !== input) return response;
          if (proof.deviceId && input === endpoint + '/v1/devices/' + encodeURIComponent(proof.deviceId) &&
              options?.method === 'DELETE') {
            void response.clone().json().then(reply => {
              if (deleteAcknowledged(reply)) proof.unregistered = true;
            }).catch(() => {});
            return response;
          }
          if (typeof options?.body !== 'string') return response;
          const registration = input === endpoint + '/v1/devices' && options.method === 'PUT';
          const testPush = input === endpoint + '/v1/profile/test-push' && options.method === 'POST';
          if (!registration && !testPush) return response;
          void response.clone().json().then(reply => {
            const request = JSON.parse(options.body);
            if (request.network !== network) return;
            if (registration && request.platform === 'android' && request.pushToken && request.deviceId &&
                reply.network === network && reply.registrationId) {
              proof.deviceId = request.deviceId;
              proof.registrationId = reply.registrationId;
            }
            if (testPush && request.deviceId === proof.deviceId && request.registrationId === proof.registrationId &&
                reply.sent === true &&
                reply.delivered === 1 && typeof reply.eventId === 'string' && reply.eventId.length > 0) {
              proof.accepted = true;
            }
          }).catch(() => {});
          return response;
        };
        return null;
      `);

      const master = '[data-testid="alerts-master-toggle"]';
      if (
        !(await wallet.evalJs(`return document.querySelector('${master}')?.getAttribute('aria-checked') === 'true';`))
      ) {
        await wallet.click(master);
      }
      await wallet.waitFor(`${remoteToggle}:not([disabled])`, { timeoutMs: 30_000 });
      await wallet.click(remoteToggle);
      try {
        await expect
          .poll(() => wallet.evalJs('return Boolean(window.livePushProof.registrationId);'), {
            timeout: 60_000,
            message: 'The published relay must register a real Android FCM token on this network'
          })
          .toBe(true);

        const getNotifications = async () => {
          const delivered = await cdp.evalAsync<AndroidNotification[] | null>(delivery);
          if (!Array.isArray(delivered)) throw new Error('Android did not return delivered notifications');
          return delivered;
        };
        const before = await getNotifications();
        expect(hasNewRelayNotification([], before), 'Fresh emulator must start with no relay test notification').toBe(
          false
        );
        await wallet.click('[data-testid="alerts-send-test-btn"]');
        await expect
          .poll(() => wallet.evalJs('return window.livePushProof.accepted;'), {
            timeout: 30_000,
            message: 'The scoped relay request must report exactly one FCM acceptance'
          })
          .toBe(true);
        await wallet.waitFor('[data-testid="alerts-test-push-accepted"]');

        await expect
          .poll(async () => hasNewRelayNotification(before, await getNotifications()), {
            timeout: 120_000,
            message: 'The Android notification manager must expose a new notification with the relay-only banner'
          })
          .toBe(true);
      } finally {
        const registered = await wallet.evalJs('return Boolean(window.livePushProof.registrationId);');
        await wallet.click(remoteToggle);
        await expect
          .poll(() => !registered || wallet.evalJs('return window.livePushProof.unregistered;'), {
            timeout: 20_000,
            message: 'The dedicated FCM token must be unregistered from the relay after the test'
          })
          .toBe(true);
      }
    } finally {
      await cdp.close();
    }
  } finally {
    await emulator.removeForward(serial, hostPort);
  }
});
