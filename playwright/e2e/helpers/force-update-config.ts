import { expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { type BridgeConfigDocument, FakeBridgeConfig } from './fake-bridge-config';
import type { TestStepRunner } from '../harness/test-step';
import type { ScreenshotCapable } from '../harness/types';

const PACKAGE_VERSION = (
  JSON.parse(readFileSync(resolve(__dirname, '../../../package.json'), 'utf8')) as { version: string }
).version;

export const FORCE_UPDATE_CURRENT_VERSION = PACKAGE_VERSION;

export const BRIDGE_CONFIG_STORAGE_KEYS = [
  'bridge_config_v1:testnet',
  'bridge_config_derived_v2:testnet',
  'bridge_config_floor_v1'
] as const;

export interface MobileForceUpdateTarget extends ScreenshotCapable {
  evalJs<T = unknown>(js: string): Promise<T>;
  locatorText(selector: string): Promise<string | null>;
  click(selector: string): Promise<void>;
  waitFor(selector: string, opts?: { timeoutMs?: number }): Promise<void>;
}

/**
 * Valid testnet remote-config document carrying `updates.hardBreakpoints`
 * for headless force-update E2E runs.
 */
export function forceUpdateDocument(version: number, hardBreakpoints: string[]): BridgeConfigDocument {
  return {
    network: 'testnet',
    version,
    'bridge-providers': { epoch: {}, agglayer: {}, usdcx: {} },
    supportedEvmChains: {},
    features: { earn: false, nearIntents: false },
    mainnetCountdown: { enabled: false },
    updates: { hardBreakpoints }
  };
}

/**
 * Remove persisted remote-config cache keys from Capacitor Preferences and
 * trigger a synchronous WebView reload using stash-and-poll (avoiding async
 * eval, which hangs on iOS RWI).
 */
export async function clearBridgeStorageAndReload(
  wallet: MobileForceUpdateTarget,
  options: { clearBridgeStorage: boolean }
): Promise<void> {
  if (options.clearBridgeStorage) {
    await wallet.evalJs(`
      window.__FORCE_UPDATE_STORAGE_CLEARED__ = false;
      var keys = ${JSON.stringify(BRIDGE_CONFIG_STORAGE_KEYS)};
      var prefs = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Preferences;
      if (prefs && typeof prefs.remove === 'function') {
        Promise.all(
          keys.map(function (key) {
            return prefs.remove({ key: key }).catch(function () {
              return null;
            });
          })
        ).finally(function () {
          window.__FORCE_UPDATE_STORAGE_CLEARED__ = true;
        });
      } else {
        window.__FORCE_UPDATE_STORAGE_CLEARED__ = true;
      }
      return null;
    `);

    const clearDeadline = Date.now() + 15_000;
    let cleared = false;
    while (Date.now() < clearDeadline) {
      cleared = await wallet
        .evalJs<boolean>('return window.__FORCE_UPDATE_STORAGE_CLEARED__ === true;')
        .catch(() => false);
      if (cleared) break;
      await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
    }
    if (!cleared) {
      throw new Error('Timed out clearing cached remote-config keys from Capacitor Preferences');
    }
  }

  await wallet.evalJs(
    'window.__FORCE_UPDATE_BEFORE_RELOAD__ = true; setTimeout(function () { location.reload(); }, 50); return null;'
  );

  const reloadDeadline = Date.now() + 30_000;
  while (Date.now() < reloadDeadline) {
    const reloaded = await wallet
      .evalJs<boolean>('return document.readyState === "complete" && window.__FORCE_UPDATE_BEFORE_RELOAD__ !== true;')
      .catch(() => false);
    if (reloaded) return;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 200));
  }
  throw new Error('Timed out waiting for mobile wallet WebView reload');
}

async function waitForMobileBridgeConfigVersion(
  wallet: MobileForceUpdateTarget,
  expectedVersion: number
): Promise<void> {
  const deadline = Date.now() + 30_000;
  let attempt = 0;
  while (Date.now() < deadline) {
    const token = ++attempt;
    await wallet.evalJs(`
      window.__FORCE_UPDATE_CONFIG_VERSION_OK__ = false;
      window.__FORCE_UPDATE_CONFIG_PROBE_DONE__ = 0;
      var prefs = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Preferences;
      if (!prefs || typeof prefs.get !== 'function') {
        window.__FORCE_UPDATE_CONFIG_PROBE_DONE__ = ${token};
        return null;
      }
      Promise.all([
        prefs.get({ key: 'bridge_config_v1:testnet' }),
        prefs.get({ key: 'bridge_config_derived_v2:testnet' })
      ])
        .then(function (results) {
          var cacheRaw = results[0] && results[0].value;
          var derivedRaw = results[1] && results[1].value;
          if (!cacheRaw || !derivedRaw) return;
          var cache = JSON.parse(cacheRaw);
          var derived = JSON.parse(derivedRaw);
          window.__FORCE_UPDATE_CONFIG_VERSION_OK__ =
            Boolean(cache && cache.body && cache.body.version === ${expectedVersion}) &&
            Boolean(derived && derived.version === ${expectedVersion});
        })
        .catch(function () {
          window.__FORCE_UPDATE_CONFIG_VERSION_OK__ = false;
        })
        .finally(function () {
          window.__FORCE_UPDATE_CONFIG_PROBE_DONE__ = ${token};
        });
      return null;
    `);
    const probeExpr = `return window.__FORCE_UPDATE_CONFIG_PROBE_DONE__ === ${token} ? (window.__FORCE_UPDATE_CONFIG_VERSION_OK__ === true ? "ok" : "retry") : "pending";`;
    const probeDeadline = Date.now() + 5_000;
    while (Date.now() < probeDeadline) {
      const status = await wallet.evalJs<'ok' | 'retry' | 'pending'>(probeExpr).catch(() => 'pending' as const);
      if (status === 'ok') return;
      if (status === 'retry') break;
      await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
    }
    await new Promise(resolveDelay => setTimeout(resolveDelay, 200));
  }
  throw new Error(`Timed out waiting for Capacitor Preferences to store bridge config v${expectedVersion}`);
}

/**
 * Shared mobile force-update verification sequence run on both headless Android
 * emulator and headless iOS simulator WebViews.
 */
export async function verifyMobileForceUpdateFlow(
  bridgeServer: FakeBridgeConfig,
  walletA: MobileForceUpdateTarget,
  steps: TestStepRunner,
  options: { platform: 'android' | 'ios'; actionLabel: string }
): Promise<void> {
  bridgeServer.setDocument(forceUpdateDocument(9999, ['99.0.0']));
  await clearBridgeStorageAndReload(walletA, { clearBridgeStorage: true });

  await steps.step(
    `force_update_gate_blocks_${options.platform}`,
    async () => {
      await walletA.waitFor('[data-testid="force-update-gate"]', { timeoutMs: 30_000 });
      expect(await walletA.locatorText('[data-testid="force-update-gate"]')).toContain('Update required');
      expect(
        await walletA.evalJs<string | null>(
          'return document.querySelector("[data-testid=force-update-gate]")?.getAttribute("data-required-version") ?? null;'
        )
      ).toBe('99.0.0');
      expect(await walletA.locatorText('[data-testid="force-update-action"]')).toContain(options.actionLabel);
      expect(
        await walletA.evalJs<number>('return document.querySelectorAll("[data-testid=onboarding-welcome]").length;')
      ).toBe(0);
      expect(
        await walletA.evalJs<number>(
          'return document.querySelectorAll("[data-testid=update-notification-card]").length;'
        )
      ).toBe(0);
      expect(
        await walletA.evalJs<number>(
          'return document.querySelectorAll("[data-testid=update-notification-dismiss]").length;'
        )
      ).toBe(0);
    },
    { screenshotWallets: [{ target: walletA, label: 'A' }] }
  );

  // Confirm v9999 is persisted, then remove the remote document so only cached Preferences can block startup.
  await waitForMobileBridgeConfigVersion(walletA, 9999);
  bridgeServer.removeDocument('testnet');

  const injected = {
    platform: options.platform,
    currentVersion: FORCE_UPDATE_CURRENT_VERSION,
    availableVersion: '99.0.0',
    summary: 'Critical security fix.',
    urgency: 'critical'
  } as const;
  await walletA.evalJs(`
    sessionStorage.setItem('__miden_e2e_update__', ${JSON.stringify(JSON.stringify(injected))});
    return null;
  `);
  await clearBridgeStorageAndReload(walletA, { clearBridgeStorage: false });

  await walletA.waitFor('[data-testid="force-update-gate"]', { timeoutMs: 30_000 });
  expect(
    await walletA.evalJs<number>('return document.querySelectorAll("[data-testid=update-notification-card]").length;')
  ).toBe(0);
  await walletA.evalJs(`
    window.__FORCE_UPDATE_ACTIONS__ = [];
    window.addEventListener('miden:e2e-update-action', function (event) {
      window.__FORCE_UPDATE_ACTIONS__.push(event.detail);
    });
    return null;
  `);
  await walletA.click('[data-testid="force-update-action"]');

  await expect
    .poll(
      () =>
        walletA.evalJs<Array<{ platform: string; forced?: boolean }>>('return window.__FORCE_UPDATE_ACTIONS__ || [];'),
      { timeout: 15_000 }
    )
    .toEqual([{ platform: options.platform, forced: true }]);

  await walletA.evalJs(`
    sessionStorage.removeItem('__miden_e2e_update__');
    delete window.__MIDEN_E2E_UPDATE__;
    return null;
  `);
  bridgeServer.setDocument(forceUpdateDocument(10000, [FORCE_UPDATE_CURRENT_VERSION]));
  await clearBridgeStorageAndReload(walletA, { clearBridgeStorage: true });
  await waitForMobileBridgeConfigVersion(walletA, 10000);

  await walletA.waitFor('[data-testid="onboarding-welcome"]', { timeoutMs: 30_000 });
  expect(
    await walletA.evalJs<number>('return document.querySelectorAll("[data-testid=force-update-gate]").length;')
  ).toBe(0);
}
