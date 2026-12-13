/**
 * dApp browser — iOS.
 *
 * The flow lives in `harness/dapp-browser-scenario.ts` and is shared verbatim
 * with the Android spec; this file only supplies the iOS transport (simulator
 * page object) and the host address the simulator uses to reach the fixture
 * server. Keeping the spec this thin is deliberate — the moment the two
 * platforms have their own copies of the journey, one of them stops being
 * maintained.
 *
 * The iOS Simulator shares the host's network stack, so `127.0.0.1` on the
 * device is this machine.
 */

import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { promisify } from 'node:util';

import { getEligibilityFixtureOrigin, resetEligibilityFixtureOrigin } from '../../helpers/feature-eligibility';
import { DappBrowserDriver } from '../../harness/dapp-browser-driver';
import { runDappBrowserJourney } from '../../harness/dapp-browser-scenario';
import { startDappFixtureServer, type DappFixtureServer } from '../../harness/dapp-fixture-server';
import { runNavbarPresentationScenario } from '../../harness/navbar-presentation-scenario';
import type { AxElement } from '../helpers/system-alerts';
import { expect, test } from '../fixtures/two-simulators';

const run = promisify(execFile);
const NAVBAR_LABELS = ['Home', 'Markets', 'Explore', 'Profile'];
const CONSENT_LABELS = ['Help improve Wallet', 'Share usage data', 'Not now'];
const TRACE_UNLOCK_ROUTE = `
  const events = [];
  window.__E2E_BROWSER_UNLOCK_ROUTES__ = events;
  for (const kind of ['pushstate', 'replacestate', 'hashchange']) {
    window.addEventListener(kind, event => {
      if (events.length >= 12) return;
      const route = location.hash.slice(1).split('?')[0] || '/';
      events.push({
        kind,
        route: route === '/' || route === '/browser' ? route : 'other',
        bottomNav: event.detail === 'bottom_nav',
        at: Date.now()
      });
    });
  }
  return null;
`;

async function observeNativeNavbar(udid: string, stage: string, name: string): Promise<void> {
  const startedAt = new Date().toISOString();
  try {
    const { stdout } = await run('idb', ['ui', 'describe-all', '--udid', udid], {
      timeout: 5_000,
      maxBuffer: 8 * 1024 * 1024
    });
    const nodes = JSON.parse(stdout) as (AxElement & { traits?: string[] })[];
    const marks = nodes.flatMap(node => {
      const label = node.AXLabel ?? '';
      const tab = NAVBAR_LABELS.find(candidate => label === candidate || label.startsWith(`${candidate}, `));
      const marker = CONSENT_LABELS.find(candidate => label === candidate) ?? tab;
      if (!marker && node.type !== 'WebView') return [];
      const { x, y, width, height } = node.frame ?? {};
      return [
        {
          marker: marker ?? 'WebView',
          selected: node.traits?.includes('Selected') === true,
          frame: { x, y, width, height }
        }
      ];
    });
    console.log(
      '[navbar native observation]',
      JSON.stringify({
        name,
        stage,
        startedAt,
        finishedAt: new Date().toISOString(),
        marks
      })
    );
  } catch {
    console.log(
      '[navbar native observation]',
      JSON.stringify({
        name,
        stage,
        startedAt,
        finishedAt: new Date().toISOString(),
        unavailable: true
      })
    );
  }
}

test.describe('dApp Browser (iOS)', () => {
  test.describe.configure({ mode: 'serial' });

  let server: DappFixtureServer;

  test.beforeAll(async () => {
    server = await startDappFixtureServer({ deviceHost: '127.0.0.1' });
  });

  test.afterAll(async () => {
    await server?.stop();
  });

  test.beforeEach(async ({ walletA, steps }) => {
    // A wallet has to exist before the browser tab is reachable — the peek tray
    // is gated on the unlocked wallet shell.
    await steps.step('create_wallet', async () => {
      await walletA.createNewWallet();
    });
  });

  test('open, minimize, maximize, switch and close dApps', async ({ walletA, steps }, testInfo) => {
    await resetEligibilityFixtureOrigin();
    await walletA.lockWallet();
    await expect.poll(async () => (await getEligibilityFixtureOrigin()).observed, { timeout: 10_000 }).toBe(true);
    const eligibilityOrigin = await getEligibilityFixtureOrigin();
    expect(eligibilityOrigin).toEqual({ observed: true, origin: 'capacitor://localhost' });
    await testInfo.attach('eligibility-origin', {
      body: JSON.stringify(eligibilityOrigin),
      contentType: 'application/json'
    });
    await walletA.evalJs(TRACE_UNLOCK_ROUTE);
    await walletA.unlockWallet();

    const driver = new DappBrowserDriver({
      target: walletA,
      server,
      artifactDir: path.join(steps.outputDir, 'screens'),
      label: 'ios'
    });

    const beforeExplore = observeNativeNavbar(walletA.udid, 'before-open', 'Explore');
    try {
      await runDappBrowserJourney({ driver, server, steps });
    } finally {
      await beforeExplore;
      await observeNativeNavbar(walletA.udid, 'after-journey', 'Explore');
      try {
        const routes = await walletA.evalJs('return window.__E2E_BROWSER_UNLOCK_ROUTES__ ?? [];');
        console.log('[browser unlock route observation]', JSON.stringify(routes));
      } catch {
        console.log('[browser unlock route observation] Unavailable');
      }
    }
  });

  test('wallet navbar follows native scroll gestures', async ({ walletA, steps }) => {
    await runNavbarPresentationScenario({
      target: walletA,
      device: { udid: walletA.udid },
      steps,
      observeSwipe: async (stage, name) => {
        await observeNativeNavbar(walletA.udid, stage, name);
        if (stage === 'failed') {
          try {
            await walletA.screenshot({ path: path.join(steps.outputDir, 'screens', `${name}-native-miss.png`) });
          } catch {
            console.log('[navbar native observation] Failure screenshot unavailable');
          }
        }
      }
    });
  });
});
