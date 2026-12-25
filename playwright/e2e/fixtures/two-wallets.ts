/* eslint-disable no-empty-pattern -- Playwright PARSES the fixture function's source to
   resolve its fixture dependencies, and rejects anything but a destructuring pattern in the
   first argument: `async (_, use)` fails at runtime with "First argument must use the object
   destructuring pattern". `async ({}, use)` is the required idiom, not a style choice. */
import { chromium, test as base, type BrowserContext, type Page, type Worker } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { browserLaunchOptions } from './browser-launch-options';
import { canonicalizeProfilePath, prepareWalletPair, settleUnusedWallets } from './prepare-wallet-pair';
import { getEnvironmentConfig } from '../config/environments';
import { testArtifactDirName } from '../harness/artifact-path';
import { attachConsoleCapture } from '../harness/browser-capture';
import { CLIRunner } from '../harness/cli-runner';
import { assertExtensionNetworkMatches } from '../harness/extension-network';
import { buildFailureReport, saveFailureReport } from '../harness/failure-report';
import { installFetchFaultControls, isFetchFaultTarget, toFetchWire } from '../harness/fetch-faults';
import {
  createGuardianCommitmentLedger,
  waitForGuardianLedgerSettled,
  type GuardianCommitmentLedger,
  type GuardianExecutionCounts
} from '../harness/guardian-commitments';
import { type GuardianFaultPolicy, type GuardianOrigins } from '../harness/guardian-fault';
import { NativeFileCaptureSession } from '../harness/native-file-session.mjs';
import {
  SW_FETCH_LOG_PREFIX,
  attachNetworkCapture,
  attachPageWorkersCapture,
  attachServiceWorkerFetchCapture,
  createReownRpcCounter
} from '../harness/network-capture';
import {
  installNetworkFaults,
  LOCAL_NETWORK_ORIGINS,
  type NetworkFaultPolicy,
  type NetworkFaultTarget,
  type NetworkOrigins
} from '../harness/network-faults';
import { dumpProveTelemetry } from '../harness/prove-telemetry-probe';
import { reloadUnpackedExtension } from '../harness/reload-unpacked-extension';
import {
  BLANK_FRAME_WAIT_MS,
  SCREEN_CHANGE_BINDING,
  captureBestEffort,
  isScreenCaptureSuspended,
  suspendScreenCapture,
  trackScreenCapture
} from '../harness/screen-capture';
import { captureWalletSnapshot } from '../harness/state-snapshot';
import { TestStepRunner } from '../harness/test-step';
import { TimelineRecorder } from '../harness/timeline-recorder';
import type {
  DebugSession,
  EnvironmentConfig,
  SerializedWalletState,
  SnapshotCaps,
  WalletLabel,
  WalletSnapshot
} from '../harness/types';
import { MidenCli, resolveCliPath } from '../helpers/miden-cli';
import { ChromeWalletPage, type ChromeWalletPageApi } from '../helpers/wallet-page';

// ── Types ───────────────────────────────────────────────────────────────────

/**
 * Test-only controls layered onto the wallet page object so specs can arm/
 * clear infra faults (guardian HTTP via harness/guardian-fault.ts; the whole
 * infra surface via harness/network-faults.ts) without reaching into the
 * BrowserContext directly. Both route through the single combined handler
 * installed by `installNetworkFaults`.
 */
export interface GuardianFaultTestApi {
  readonly ownsProfile: boolean;
  armGuardianFault(policy: GuardianFaultPolicy): void;
  /**
   * Arm one or more whole-infra faults (node/prover/transport/positions/…).
   * Pass an array to fault several dependencies at once. node/prover/transport
   * are applied at the fetch layer (async — they're gRPC-web inside the SW /
   * SDK worker), so this returns a promise; await it before driving the action.
   * See harness/network-faults.ts for targets and modes.
   */
  armNetworkFault(policyOrPolicies: NetworkFaultPolicy | NetworkFaultPolicy[]): Promise<void>;
  /**
   * How many requests the currently-armed guardian fault has faulted - only
   * those matching its target, path and, when set, method. Lets a spec prove
   * the fault actually reached a matching request (0 hits means it never did,
   * not that the op behaved as hoped). See `NetworkFaultControls.guardianFaultHits`.
   */
  guardianFaultHits(): number;
  /** When each of those hits arrived. See `NetworkFaultControls.guardianFaultHitTimes`. */
  guardianFaultHitTimes(): number[];
  /**
   * How many requests the currently-armed NETWORK faults have injected into,
   * across both seams (context.route and the in-realm fetch wrapper). Arming is
   * best effort, so a spec that asserts an ABSENCE under a fault should assert a
   * non-zero count first — otherwise a fault that never landed reads as a pass.
   * The false-green guard for `armNetworkFault`, mirroring `guardianFaultHits`.
   */
  networkFaultHits(): Promise<number>;
  /**
   * How many requests this wallet's browser context sent to `target`'s origin
   * since launch, faulted or not, as `context.route` saw them (route-seam targets
   * only: guardians, wallet API and the other HTTP services). Not reset by
   * `clearFaults`, so read it before and after an action. See
   * `NetworkFaultControls.requestCount`.
   */
  networkRequestCount(target: NetworkFaultTarget): number;
  clearFaults(): Promise<void>;
  /**
   * Start recording this wallet's guardian pushes and state reads, for
   * `waitForGuardianSettled`. Call it before the wallet's first guardian
   * transaction; it survives a relaunch.
   */
  trackGuardianCommitments(): void;
  /**
   * Resolve once nothing is left settling on this wallet's guardian: the
   * transaction queue has drained and the guardian's canonical state has caught
   * up with the last delta the wallet pushed. A spec that hands the account to
   * another wallet waits on this, since the guardian refuses a new proposal
   * (a recovered wallet's hot-key rotation among them) while a candidate is
   * pending.
   */
  waitForGuardianSettled(timeoutMs?: number): Promise<void>;
  /**
   * Wire-level counts of `POST /delta` pushes and delegated executions observed
   * since `trackGuardianCommitments()` was called.
   */
  guardianExecutionCounts(): GuardianExecutionCounts;
}

export type GuardianAwareWalletPage = ChromeWalletPageApi & GuardianFaultTestApi;

/**
 * Per-test drop box for the wallet state captured on failure. Each wallet
 * fixture fills its own slot during ITS teardown -- i.e. while its page is
 * still alive -- and the `failureReport` fixture (which tears down last)
 * reads whatever landed here. Wallets a spec never instantiated simply leave
 * their slot undefined.
 */
export type FailureSnapshots = {
  walletA?: WalletSnapshot;
  walletB?: WalletSnapshot;
  /** Filled only by the multi-device fixture's third wallet (`fixtures/multi-device.ts`). */
  walletC?: WalletSnapshot;
};

type ProfileDebugSession = DebugSession & {
  ownedProfiles: { A: boolean; B: boolean };
};

type TwoWalletFixtures = {
  configuredWallets: Partial<Record<'A' | 'B', Awaited<ReturnType<typeof launchWalletInstance>>>>;
  injectFeeFaucet: boolean;
  walletA: GuardianAwareWalletPage;
  walletB: GuardianAwareWalletPage;
  midenCli: MidenCli;
  timeline: TimelineRecorder;
  steps: TestStepRunner;
  envConfig: EnvironmentConfig;
  failureSnapshots: FailureSnapshots;
  failureReport: void;
};

// ── Constants ───────────────────────────────────────────────────────────────

// Budget for `waitForGuardianSettled`'s queue drain and then its canonicalization
// wait. The guardian promotes a candidate within seconds once the chain has it, so
// two minutes runs out only on a discarded candidate or a stalled guardian.
const GUARDIAN_SETTLE_TIMEOUT_MS = 120_000;

// The guardian operator origins fault injection keys on, for the active
// E2E_NETWORK: local containers on localhost, the real operators on
// devnet/testnet. Read at install time so faults match whichever guardians
// the wallet actually talks to on this network.
const guardianOrigins = (): GuardianOrigins => {
  const cfg = getEnvironmentConfig();
  return { a: cfg.guardianUrl, b: cfg.guardianUrlB };
};

// Origin (protocol//host:port) of a URL, or undefined if unparseable.
const toOrigin = (u?: string): string | undefined => {
  if (!u) return undefined;
  try {
    return new URL(u).origin;
  } catch {
    return undefined;
  }
};

// Whole-infra fault origins for the resilience suite. Node/prover/transport/
// guardian come from the active environment (so localhost matches the harness's
// own endpoints); positions/allocator/anvil/agglayer/binance/faucet keep the
// localnet defaults (they're localhost-only). The network policy set is only
// consulted when a spec calls armNetworkFault (resilience specs on localhost),
// so this is inert for the guardian/blockchain suites that share this fixture.
const networkOrigins = (): NetworkOrigins => {
  const cfg = getEnvironmentConfig();
  return {
    ...LOCAL_NETWORK_ORIGINS,
    node: toOrigin(cfg.rpcUrl) ?? LOCAL_NETWORK_ORIGINS.node,
    prover: toOrigin(cfg.provingUrl) ?? LOCAL_NETWORK_ORIGINS.prover,
    transport: toOrigin(cfg.transportUrl) ?? LOCAL_NETWORK_ORIGINS.transport,
    guardianA: toOrigin(cfg.guardianUrl) ?? LOCAL_NETWORK_ORIGINS.guardianA,
    guardianB: toOrigin(cfg.guardianUrlB) ?? LOCAL_NETWORK_ORIGINS.guardianB,
    walletApi: toOrigin(process.env.E2E_WALLET_API_URL) ?? LOCAL_NETWORK_ORIGINS.walletApi
  };
};

const ROOT_DIR = path.resolve(__dirname, '../../..');
const DEFAULT_EXTENSION_PATH = path.join(ROOT_DIR, 'dist', 'chrome_unpacked');
export const AGENTIC_TIMEOUT_MS = parseInt(process.env.E2E_AGENTIC_TIMEOUT ?? '600000', 10);

// ── Helpers ─────────────────────────────────────────────────────────────────

// Resolve the unpacked extension to load, refusing anything that isn't a build
// for THIS run's network. `MIDEN_NETWORK` is baked in at build time, so a
// leftover dist/ from an earlier build happily drives, say, a testnet wallet
// against the localhost harness -- the CLI mints on one chain, the wallet syncs
// another, and the suite reports product-shaped failures (or worse, passes
// while testing nothing). See harness/extension-network.ts for the signal.
export function getExtensionPath(): string {
  const extensionPath = process.env.EXTENSION_DIST ?? DEFAULT_EXTENSION_PATH;
  const manifestPath = path.join(extensionPath, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Extension not found at ${extensionPath}. Run "yarn test:e2e:blockchain:build" first.`);
  }
  assertExtensionNetworkMatches(extensionPath, getEnvironmentConfig().name);
  return extensionPath;
}

function getRunOutputDir(testId: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(ROOT_DIR, 'test-results', `run-${timestamp}`, 'tests', testId);
}

/**
 * Build platform-neutral SnapshotCaps for a Chrome extension wallet.
 * Closes over the Page + BrowserContext + extensionId so test-step.ts can
 * stay runtime-agnostic.
 */
export function buildChromeSnapshotCaps(page: Page, context: BrowserContext, extensionId: string): SnapshotCaps {
  return {
    platform: 'chrome',
    runtimeVersion: context.browser()?.version() ?? '',
    extensionId,
    readStore: () =>
      page.evaluate((): SerializedWalletState | null => {
        const store = (window as { __TEST_STORE__?: { getState(): SerializedWalletState } }).__TEST_STORE__;
        if (!store) return null;
        const s = store.getState();
        return {
          status: s.status,
          accounts: s.accounts?.map(a => ({ publicKey: a.publicKey, name: a.name })),
          currentAccount: s.currentAccount
            ? { publicKey: s.currentAccount.publicKey, name: s.currentAccount.name }
            : null,
          balances: s.balances
        };
      }),
    hasIntercom: () => page.evaluate(() => Boolean((window as { __TEST_INTERCOM__?: unknown }).__TEST_INTERCOM__)),
    serviceWorkerStatus: async () => {
      const workers = context.serviceWorkers();
      const extensionWorker = workers.find(w => new URL(w.url()).host === extensionId);
      return extensionWorker ? 'active' : 'inactive';
    },
    currentUrl: async () => page.url()
  };
}

/**
 * Bind the app's reactive screen-change signal (`window.__e2eScreenChanged`,
 * emitted when `MIDEN_E2E_TEST=true`) to a best-effort screenshot capture.
 * Must be re-installed whenever the page's JS realm is torn down and rebuilt
 * -- a fresh `Page` (relaunch()) or a reload that drops the exposed binding
 * -- since `exposeFunction` is scoped to the current page instance.
 */
export async function installScreenCapture(page: Page, label: string, outputDir: string): Promise<void> {
  if (process.env.E2E_NETWORK === 'mainnet') return;
  const screensDir = path.join(outputDir, 'screens');
  const handler = async (key: string, seq: number) => {
    // Bail before issuing any Playwright call once a caller has begun tearing
    // this page down: an outstanding call when the browser dies fails in
    // Playwright's own bookkeeping and is charged to the running test. See
    // `suspendScreenCapture`, which also waits out whatever is already running.
    if (page.isClosed() || isScreenCaptureSuspended(page)) return;
    // The `.catch()` below is what makes the tracked promise safe to await
    // without it ever rejecting; the `try` merely lets a blank frame be skipped
    // without becoming an error. A diagnostic must never be able to fail the
    // test it is documenting.
    const work = (async () => {
      // A screen-change can fire right after a page (re)load, before React has
      // painted -- capturing then yields a blank white viewport. Wait briefly for
      // the page to have rendered visible text, and skip the frame if it never
      // does, so the filmstrip never contains blank frames.
      try {
        // This wait is the only call here whose reply names a handle, so its
        // timeout is what lets `suspendScreenCapture`'s drain be bounded --
        // hence the shared constant rather than a literal.
        await page.waitForFunction(() => !!document.body && document.body.innerText.trim().length > 0, undefined, {
          timeout: BLANK_FRAME_WAIT_MS,
          polling: 100
        });
      } catch {
        return;
      }
      if (page.isClosed()) return;
      await captureBestEffort(async p => void (await page.screenshot({ path: p })), screensDir, seq, key, label);
    })().catch(() => {});
    trackScreenCapture(page, work);
    await work;
  };
  try {
    await page.exposeFunction(SCREEN_CHANGE_BINDING, handler);
  } catch {
    // Already exposed on this page instance (e.g. the binding survived a
    // soft reload) -- nothing to do.
  }
}

// Chromium launch args, shared by the initial wallet launch and reopen()'s
// crash-recovery relaunch so the two can never drift.

// Poll for the extension's service worker to register (extension loading under
// Playwright is flaky). Shared by the initial launch and the relaunch.
async function waitForExtensionServiceWorker(context: BrowserContext) {
  let serviceWorker = context.serviceWorkers()[0];
  if (!serviceWorker) {
    const SW_TIMEOUT = 60_000;
    const start = Date.now();
    while (Date.now() - start < SW_TIMEOUT) {
      serviceWorker = context.serviceWorkers()[0];
      if (serviceWorker) break;
      await new Promise(r => setTimeout(r, 500));
    }
    if (!serviceWorker) {
      serviceWorker = await context.waitForEvent('serviceworker', { timeout: 30_000 });
    }
  }
  return serviceWorker;
}

async function installBadgeEarnedHandler(page: Page): Promise<void> {
  const sheet = page.getByTestId('badge-earned-sheet');
  await page.addLocatorHandler(sheet, async () => {
    const done = page.getByTestId('badge-earned-done');
    if ((await done.count().catch(() => 0)) > 0) {
      await done
        .first()
        .click({ timeout: 5_000 })
        .catch(() => {});
    }
    await sheet.waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => {});
  });
}

// Relaunch a wallet's persistent context on the SAME userDataDir after its
// Chromium process DIED mid-test (an intermittent browser crash -- not OOM,
// confirmed via CI dmesg/free -- that the guardian recovery specs hit at
// reopen()). Reusing the profile dir means the on-disk state (IndexedDB:
// accounts + pending tx rows) survives, so the wallet resumes from persisted
// state -- exactly the "browser crashed, user reopens the app, wallet resumes"
// recovery those specs assert on.
//
// Deliberately lighter than launchWalletInstance: it re-installs guardian fault
// injection (so armGuardianFault()/clearFaults() keep targeting the live
// context), resumes Reown counts, and opens the extension page. The other
// console/network observers and fresh-onboarding wait are skipped. Reopen()
// waits for the unlock/explore surface of the already-onboarded profile.
async function relaunchContext(
  userDataDir: string,
  extensionPath: string,
  attachReownCounts: (context: BrowserContext) => void
) {
  // A hard browser crash can leave Chromium's profile singleton lock behind,
  // which makes a relaunch on the same dir fail with "profile appears to be in
  // use". Clear the stale locks first.
  for (const lock of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try {
      fs.rmSync(path.join(userDataDir, lock), { force: true });
    } catch {}
  }
  const context = await chromium.launchPersistentContext(userDataDir, {
    ...browserLaunchOptions(extensionPath),
    ...(process.env.E2E_RECORD_VIDEO_DIR
      ? { recordVideo: { dir: process.env.E2E_RECORD_VIDEO_DIR, size: { width: 1280, height: 720 } } }
      : {})
  });
  attachReownCounts(context);
  const serviceWorker = await waitForExtensionServiceWorker(context);
  const extensionId = new URL(serviceWorker.url()).host;
  const fullpageUrl = `chrome-extension://${extensionId}/fullpage.html`;
  let page = context.pages().find(p => p.url().includes(extensionId));
  if (!page) {
    page = await context.newPage();
    await page.goto(fullpageUrl, { waitUntil: 'domcontentloaded' });
  }
  for (const p of context.pages()) {
    if (p !== page) await p.close().catch(() => {});
  }
  const faults = installNetworkFaults(context, { network: networkOrigins(), guardian: guardianOrigins() });
  return { context, page, faults };
}

export async function launchWalletInstance(
  label: WalletLabel,
  extensionPath: string,
  timeline: TimelineRecorder,
  outputDir: string,
  feeFaucetId?: string
) {
  const suppliedProfile = process.env[`E2E_WALLET_${label}_PROFILE`];
  const ownsProfile = suppliedProfile === undefined;
  const userDataDir = suppliedProfile ?? fs.mkdtempSync(path.join(os.tmpdir(), `miden-wallet-${label}-`));
  const attachReownCounts = createReownRpcCounter(path.join(outputDir, `reown-rpc-counts-${label}.json`));

  // `let` (not `const`): reopen()'s relaunch swaps these in place after a
  // browser crash so teardown closes the LIVE context and the fault methods
  // target it.
  let capture: NativeFileCaptureSession | undefined;
  let launchedContext: BrowserContext | undefined;
  let activePage: Page | undefined;
  try {
    capture =
      process.env.STRESS_NATIVE_FILE_TRACE === '1'
        ? await NativeFileCaptureSession.prepare(path.join(outputDir, 'browser-latency', label), label)
        : undefined;
    const launch = browserLaunchOptions(extensionPath);
    let context = await chromium.launchPersistentContext(userDataDir, {
      ...launch,
      ...(capture ? { args: [...(launch.args ?? []), ...capture.args], env: capture.env } : {}),
      ...(process.env.E2E_RECORD_VIDEO_DIR
        ? { recordVideo: { dir: process.env.E2E_RECORD_VIDEO_DIR, size: { width: 1280, height: 720 } } }
        : {})
    });
    launchedContext = context;
    attachReownCounts(context);

    let serviceWorker = await waitForExtensionServiceWorker(context);
    if (suppliedProfile !== undefined) {
      serviceWorker = await reloadUnpackedExtension(context, serviceWorker, extensionPath);
    }
    const extensionId = new URL(serviceWorker.url()).host;

    if (feeFaucetId) {
      const deadline = Date.now() + 30_000;
      let ready = false;
      while (Date.now() < deadline) {
        ready = await serviceWorker
          .evaluate(() => typeof (self as { __TEST_SET_FEE_FAUCET__?: unknown }).__TEST_SET_FEE_FAUCET__ === 'function')
          .catch(() => false);
        if (ready) break;
        await new Promise(r => setTimeout(r, 200));
      }
      if (!ready) {
        throw new Error(`__TEST_SET_FEE_FAUCET__ was not installed on wallet ${label} within 30s`);
      }
      await serviceWorker.evaluate(async id => {
        const setFee = (self as { __TEST_SET_FEE_FAUCET__?: (id: string) => Promise<void> }).__TEST_SET_FEE_FAUCET__;
        if (!setFee) throw new Error('__TEST_SET_FEE_FAUCET__ is not installed');
        await setFee(id);
      }, feeFaucetId);
    }

    // Attach observability
    attachConsoleCapture(context, label, timeline);

    // Capture service worker console (crucial for diagnosing WASM init).
    // Fetch-wrapper sentinel lines are demuxed by attachServiceWorkerFetchCapture
    // into the network_request category, so skip them here to avoid duplication.
    serviceWorker.on('console', (msg: any) => {
      const text = msg.text();
      if (text.startsWith(SW_FETCH_LOG_PREFIX)) return;
      if (process.env.SW_DEBUG && /SyncManager|connectivity|onnectivity|syncState/.test(text)) {
        // eslint-disable-next-line no-console
        console.log(`[SW-DBG ${label}] ${text}`);
      }
      timeline.emit({
        category: 'browser_console',
        severity: msg.type() === 'error' ? 'error' : msg.type() === 'warning' ? 'warn' : 'info',
        wallet: label,
        message: `[${label}-SW] ${msg.type()}: ${text}`,
        data: { source: 'service_worker', type: msg.type(), text }
      });
    });

    // Install unhandled error/rejection capture + check SW internals
    try {
      await serviceWorker.evaluate(() => {
        /* eslint-disable no-restricted-globals -- service-worker scope: `self` is the global, `window` is undefined here */
        (self as any).__e2e_errors = [];
        self.addEventListener('error', (e: any) => {
          (self as any).__e2e_errors.push('error: ' + (e.message || String(e)));
        });
        self.addEventListener('unhandledrejection', (e: any) => {
          (self as any).__e2e_errors.push(
            'rejection: ' + String(e.reason?.stack || e.reason?.message || e.reason || 'unknown')
          );
        });
        /* eslint-enable no-restricted-globals */
      });
    } catch {}

    // Instrument SW fetch for network_request capture (prover + SDK RPCs
    // originate here and are invisible to page- or context-level events).
    await attachServiceWorkerFetchCapture(serviceWorker, label, timeline);

    // MV3 suspends and resumes the SW unpredictably. The injected fetch
    // wrapper survives within a single SW lifetime but is lost on restart;
    // re-install on every new SW target for this context.
    context.on('serviceworker', async newWorker => {
      // Whole body guarded. This is an ASYNC listener, so anything that throws in
      // here becomes an unhandled rejection that Playwright charges to whichever
      // test is running — and the throw is easy to provoke: MV3 announces a new SW
      // and can destroy it immediately (or the spec killed the browser outright),
      // at which point attaching to it raises "Object with guid handle@… was not
      // bound in the connection". Instrumentation must never be the thing that
      // fails a run; losing capture on a worker that no longer exists costs
      // nothing.
      try {
        if (new URL(newWorker.url()).host !== extensionId) return;
        newWorker.on('console', (msg: any) => {
          const text = msg.text();
          if (text.startsWith(SW_FETCH_LOG_PREFIX)) return;
          timeline.emit({
            category: 'browser_console',
            severity: msg.type() === 'error' ? 'error' : msg.type() === 'warning' ? 'warn' : 'info',
            wallet: label,
            message: `[${label}-SW] ${msg.type()}: ${text}`,
            data: { source: 'service_worker', type: msg.type(), text }
          });
        });
        await attachServiceWorkerFetchCapture(newWorker, label, timeline);
      } catch (err) {
        timeline.emit({
          category: 'test_lifecycle',
          severity: 'warn',
          wallet: label,
          message: `[SW-NET] re-attach to restarted SW failed: ${err instanceof Error ? err.message : String(err)}`
        });
      }
    });

    // After a delay, probe the SW for errors and state
    const probeDelay = 15_000;
    setTimeout(async () => {
      try {
        const probe = await serviceWorker.evaluate(() => ({
          // eslint-disable-next-line no-restricted-globals -- service-worker scope, see above
          errors: (self as any).__e2e_errors?.slice(0, 10) || [],
          // eslint-disable-next-line no-restricted-globals -- service-worker scope, see above
          hasBackground: typeof (self as any).__background_started !== 'undefined'
        }));
        if (probe.errors.length > 0) {
          timeline.emit({
            category: 'error',
            severity: 'error',
            wallet: label,
            message: `[${label}-SW] Unhandled errors after ${probeDelay}ms: ${probe.errors.join(' | ')}`
          });
        }
      } catch {}
    }, probeDelay);

    const fullpageUrl = `chrome-extension://${extensionId}/fullpage.html`;

    // The onInstalled handler in sw.js auto-opens fullpage.html on fresh install.
    // Wait for it and reuse that page, or create our own if it doesn't appear.
    await new Promise(r => setTimeout(r, 3_000));

    // Typed `Page` (not `Page | undefined`): the return exposes this via a getter
    // (relaunch swaps it), and a getter body can't carry the control-flow
    // narrowing an inline `return` would, so the variable itself must be `Page`.
    const existingPage = context.pages().find(p => p.url().includes(extensionId));
    let page: Page = existingPage ?? (await context.newPage());
    activePage = page;
    await installBadgeEarnedHandler(page);

    // Close any other pages (about:blank, etc.)
    for (const p of context.pages()) {
      if (p !== page) await p.close().catch(() => {});
    }

    attachNetworkCapture(context, label, timeline);
    // SDK spawns a web worker (web-client-methods-worker.js) that runs the WASM
    // prove/sync/submit RPCs; its fetches are invisible to page- and SW-scoped
    // capture. Instrument every current + future worker this page spawns.
    attachPageWorkersCapture(page, label, timeline);

    const earlyErrors: string[] = [];
    page.on('console', msg => {
      if (msg.type() === 'error') earlyErrors.push(msg.text());
    });

    if (!existingPage) {
      await page.goto(fullpageUrl, { waitUntil: 'domcontentloaded' });
    }

    await capture?.start(page, serviceWorker);

    // The service worker loads a ~14MB WASM binary on first run. Until it finishes,
    // the frontend's useIntercomSync fetch times out and the app stays on the
    // loading screen. We reload to give the frontend a fresh retry window.
    const MAX_LOAD_ATTEMPTS = 3;
    const ATTEMPT_TIMEOUT = 90_000;

    for (let attempt = 1; attempt <= MAX_LOAD_ATTEMPTS; attempt++) {
      timeline.emit({
        category: 'test_lifecycle',
        severity: 'info',
        wallet: label,
        message: `Waiting for wallet ${label} to initialize (attempt ${attempt}/${MAX_LOAD_ATTEMPTS})...`
      });

      try {
        // Wait for onboarding, the ready FullPage Command shell, unlock, or telemetry consent.
        await page
          .locator('[data-testid="onboarding-welcome"]')
          .or(page.locator('[data-testid="command-shell"]'))
          .or(page.locator('[data-testid="unlock-password"]'))
          .or(page.locator('[data-testid="onboarding-help-improve-wallet"]'))
          .first()
          .waitFor({ timeout: ATTEMPT_TIMEOUT });

        if (feeFaucetId) {
          await page.evaluate(async id => {
            const setFee = (window as { __TEST_SET_FEE_FAUCET__?: (id: string) => Promise<void> })
              .__TEST_SET_FEE_FAUCET__;
            if (!setFee) throw new Error('__TEST_SET_FEE_FAUCET__ is not installed');
            await setFee(id);
          }, feeFaucetId);
        }

        timeline.emit({
          category: 'test_lifecycle',
          severity: 'info',
          wallet: label,
          message: `Wallet ${label} initialized on attempt ${attempt}`
        });
        break;
      } catch {
        // Probe SW for unhandled errors before giving up or retrying
        try {
          const probe = await serviceWorker.evaluate(() => ({
            // eslint-disable-next-line no-restricted-globals -- service-worker scope, see above
            errors: ((self as any).__e2e_errors || []).slice(0, 10)
          }));
          if (probe.errors.length > 0) {
            timeline.emit({
              category: 'error',
              severity: 'error',
              wallet: label,
              message: `[${label}-SW] Errors captured: ${probe.errors.join(' | ')}`
            });
          }
        } catch {}

        if (attempt === MAX_LOAD_ATTEMPTS) {
          throw new Error(
            `Wallet ${label} failed to initialize after ${MAX_LOAD_ATTEMPTS} attempts ` +
              `(${(MAX_LOAD_ATTEMPTS * ATTEMPT_TIMEOUT) / 1000}s total). ` +
              `The service worker WASM init may be hanging. ` +
              `Console errors: ${earlyErrors.join('; ') || 'none'}`
          );
        }
        timeline.emit({
          category: 'test_lifecycle',
          severity: 'warn',
          wallet: label,
          message: `Wallet ${label} still loading on attempt ${attempt}, reloading...`,
          data: { earlyErrors: [...earlyErrors] }
        });
        earlyErrors.length = 0;
        // Wait before reload to give the service worker more time to finish WASM init
        await new Promise(resolve => setTimeout(resolve, 3_000));
        await page.reload({ waitUntil: 'load' });
        // A reload can drop the exposed __e2eScreenChanged binding; re-install it.
        await installScreenCapture(page, label, outputDir);
        // Wait for React to at least mount something before checking again
        await page.waitForSelector('#root > *', { timeout: 15_000 }).catch(() => {});
      }
    }

    timeline.emit({
      category: 'test_lifecycle',
      severity: 'info',
      wallet: label,
      message: `Wallet ${label} launched (extension: ${extensionId})`,
      data: { extensionId, userDataDir }
    });

    // Guardian fault-injection: intercepts guardian HTTP calls (made from the
    // extension's service worker) by target/path, applying whatever
    // GuardianFaultPolicy the spec arms via the wallet page object below.
    // `let`: relaunch swaps in the new context's faults so armGuardianFault()/
    // clearFaults() (captured by reference below) keep targeting the live context.
    let faults = installNetworkFaults(context, { network: networkOrigins(), guardian: guardianOrigins() });
    // Outlives `faults`: a relaunch re-attaches it to the new context's handler.
    let guardianLedger: GuardianCommitmentLedger | undefined;

    // Fetch-layer faults for node/prover/transport (gRPC-web inside the SW / SDK
    // worker — context.route can't reach it). Live SW via the context thunk so it
    // follows a relaunch; the worker hook re-applies to the SDK's lazily-spawned
    // worker. See harness/fetch-faults.ts.
    const fetchFaults = installFetchFaultControls(
      () => context.serviceWorkers()[0],
      page,
      () => context
    );

    let captureFinalization: Promise<void> | undefined;
    let captureError: Error | undefined;
    // Passed to ChromeWalletPage.reopen(): when the browser PROCESS has died (not
    // just the page), relaunch a fresh context on this same userDataDir and swap
    // it in, so the wallet resumes from its on-disk profile. Reassigning the
    // captured context/page/faults keeps teardown and the fault methods pointed at
    // the live context.
    const relaunch = async (): Promise<Page> => {
      timeline.emit({
        category: 'test_lifecycle',
        severity: 'warn',
        wallet: label,
        message: `Wallet ${label} browser process died mid-test; relaunching from on-disk profile to resume`,
        data: { userDataDir }
      });
      if (capture) {
        const activeCapture = capture;
        activeCapture.interrupt('Browser process crashed and relaunched mid-test');
        captureFinalization ??= activeCapture
          .finish(false)
          .then(complete => {
            if (!complete) {
              captureError = new Error(
                `Wallet ${label} native trace is incomplete. See browser-latency/${label}/summary.json.`
              );
            }
          })
          .catch(error => {
            captureError = error instanceof Error ? error : new Error(String(error));
          });
        await captureFinalization;
      }
      const next = await relaunchContext(userDataDir, extensionPath, attachReownCounts);
      context = next.context;
      launchedContext = next.context;
      page = next.page;
      faults = next.faults;
      if (guardianLedger) faults.trackGuardianCommitments(guardianLedger);
      // Fresh Page instance -- re-install the badge overlay handler and screen-change capture binding.
      await installBadgeEarnedHandler(next.page);
      await installScreenCapture(page, label, outputDir);
      return page;
    };

    const walletPage: GuardianAwareWalletPage = Object.assign(
      new ChromeWalletPage(page, extensionId, userDataDir, relaunch),
      {
        ownsProfile,
        armGuardianFault: (policy: GuardianFaultPolicy) => faults.armGuardian(policy),
        guardianFaultHits: () => faults.guardianFaultHits(),
        guardianFaultHitTimes: () => faults.guardianFaultHitTimes(),
        networkFaultHits: async () => faults.networkFaultHits() + (await fetchFaults.hits()),
        networkRequestCount: (target: NetworkFaultTarget) => faults.requestCount(target),
        armNetworkFault: async (policyOrPolicies: NetworkFaultPolicy | NetworkFaultPolicy[]) => {
          const list = Array.isArray(policyOrPolicies) ? policyOrPolicies : [policyOrPolicies];
          // context.route serves guardian + HTTP services; the fetch layer serves
          // node/prover/transport gRPC-web.
          faults.armNetwork(list.filter(p => !isFetchFaultTarget(p.target)));
          await fetchFaults.arm(toFetchWire(list, networkOrigins()));
        },
        clearFaults: async () => {
          faults.clear();
          await fetchFaults.clear();
        },
        trackGuardianCommitments: () => {
          guardianLedger ??= createGuardianCommitmentLedger();
          faults.trackGuardianCommitments(guardianLedger);
        },
        waitForGuardianSettled: async (timeoutMs: number = GUARDIAN_SETTLE_TIMEOUT_MS) => {
          if (!guardianLedger) {
            throw new Error('waitForGuardianSettled: call trackGuardianCommitments() before the wallet transacts');
          }
          await walletPage.waitForQueueDrained(timeoutMs);
          const waitedMs = await waitForGuardianLedgerSettled(guardianLedger, { timeoutMs });
          timeline.emit({
            category: 'test_lifecycle',
            severity: 'info',
            wallet: label,
            message: `Wallet ${label}: guardian canonicalized its last pushed delta ${waitedMs}ms after the queue drained`
          });
        },
        guardianExecutionCounts: () => {
          if (!guardianLedger) {
            throw new Error('guardianExecutionCounts: call trackGuardianCommitments() before the wallet transacts');
          }
          return guardianLedger.executionCounts();
        }
      }
    );

    const abortNativeCapture = (): Promise<void> => {
      if (!capture) return Promise.resolve();
      const activeCapture = capture;
      captureFinalization ??= activeCapture
        .finish(false, 'Unused pre-launched wallet closed before test execution')
        .then(() => undefined)
        .catch(error => {
          timeline.emit({
            category: 'test_lifecycle',
            severity: 'warn',
            wallet: label,
            message: `Wallet ${label} native capture abort failed: ${error instanceof Error ? error.message : String(error)}`
          });
        });
      return captureFinalization;
    };
    const findOrWakeServiceWorker = async (targetPage: Page): Promise<Worker | undefined> => {
      const live = context.serviceWorkers().find(item => new URL(item.url()).host === extensionId);
      if (live || targetPage.isClosed()) return live;
      let wakeTimer: NodeJS.Timeout | undefined;
      const waitPromise = context
        .waitForEvent('serviceworker', {
          predicate: item => new URL(item.url()).host === extensionId,
          timeout: 5_000
        })
        .catch(() => undefined);
      void targetPage
        .evaluate(() => {
          const runtime = (
            globalThis as { chrome?: { runtime?: { sendMessage?: (msg: unknown) => Promise<unknown> } } }
          ).chrome?.runtime;
          void runtime?.sendMessage?.({ type: 'ping' })?.catch(() => undefined);
        })
        .catch(() => undefined);
      const deadlinePromise = new Promise<undefined>(resolve => {
        wakeTimer = setTimeout(() => resolve(undefined), 5_000);
        wakeTimer.unref();
      });
      try {
        return (
          (await Promise.race([waitPromise, deadlinePromise])) ??
          context.serviceWorkers().find(item => new URL(item.url()).host === extensionId)
        );
      } finally {
        if (wakeTimer) clearTimeout(wakeTimer);
      }
    };
    const finishNativeCapture = async (): Promise<void> => {
      if (!capture) return;
      if (captureFinalization) {
        await captureFinalization;
        if (captureError) throw captureError;
        return;
      }
      const activeCapture = capture;
      captureFinalization = (async () => {
        let finalized = false;
        let closeReason: string | undefined;
        try {
          if (!activeCapture.interrupted) {
            const targetPage = walletPage.page;
            if (targetPage.isClosed()) {
              closeReason = 'Wallet page closed before capture teardown';
            } else {
              const worker = await findOrWakeServiceWorker(targetPage);
              if (worker) {
                await activeCapture.end(targetPage, worker);
                finalized = true;
              } else {
                closeReason = 'Extension service worker remained unavailable at teardown';
              }
            }
          }
        } finally {
          if (!(await activeCapture.finish(finalized, closeReason))) {
            captureError = new Error(
              `Wallet ${label} native trace is incomplete. See browser-latency/${label}/summary.json.`
            );
            throw captureError;
          }
        }
      })();
      await captureFinalization;
      if (captureError) throw captureError;
    };

    // context/page via getters: relaunch reassigns them, and teardown
    // (instance.context.close()) must close the LIVE context, not the dead one.
    return {
      walletPage,
      get context() {
        return context;
      },
      extensionId,
      userDataDir,
      ownsProfile,
      abortNativeCapture,
      finishNativeCapture,
      get page() {
        return page;
      }
    };
  } catch (error) {
    if (capture) {
      await capture.finish(false, 'Wallet launch failed before initialization completed').catch(cleanupError => {
        timeline.emit({
          category: 'test_lifecycle',
          severity: 'warn',
          wallet: label,
          message: `Wallet ${label} native capture cleanup failed after launch error: ${
            cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
          }`
        });
      });
    }
    if (launchedContext) {
      if (activePage) await closeContextQuietly(launchedContext, activePage);
      else await launchedContext.close().catch(() => {});
    }
    if (ownsProfile && process.env.E2E_RETAIN_PROFILE !== 'true') {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    }
    throw error;
  }
}

/**
 * Snapshot one wallet's live state for the failure report. Called from that
 * wallet's own teardown, BEFORE its context is closed (page.evaluate is what
 * reads the store). Purely diagnostic: any failure here yields `undefined`
 * rather than breaking teardown.
 */
export async function captureFailureSnapshot(
  steps: TestStepRunner,
  timeline: TimelineRecorder,
  label: WalletLabel
): Promise<WalletSnapshot | undefined> {
  const caps = steps.walletCaps[label];
  if (!caps) return undefined;
  return captureWalletSnapshot(caps, label, timeline.currentStep, 'failure').catch(() => undefined);
}

/**
 * Close a wallet's browser context in teardown, tolerating one that is already
 * gone.
 *
 * A spec that deliberately kills the browser (`killBrowser()`, the
 * deterministic stand-in for the Chromium crash CI produces) leaves this
 * pointing at a dead context whenever the relaunch that follows doesn't
 * complete. An unguarded `close()` then throws "browserContext.close: Target
 * page, context or browser has been closed" FROM TEARDOWN, and Playwright
 * reports that as the test's failure — burying the real error under a teardown
 * artefact and failing tests whose body passed. That is how
 * `guardian-recovery-stress`'s browser-crash spec failed on main (run
 * 32365630519, and the same signature on a sibling test at 32321128598).
 *
 * Every other close in this harness already swallows this — `killBrowser`, and
 * the page closes in `launchWalletInstance` — so these were the outliers.
 * Teardown must not be able to invent a failure.
 */
export async function closeContextQuietly(context: BrowserContext, page: Page): Promise<void> {
  // Swallowing the close error is not enough on its own: this destroys the
  // context out from under the screen-capture binding, and an outstanding
  // capture call then fails in Playwright's own bookkeeping, out of band, where
  // no `catch` here can reach it. Take capture down first. The page is the
  // wallet's CURRENT one, which `reopen()` may have replaced since launch.
  await suspendScreenCapture(page);
  await context.close().catch(() => {});
}

function writeDebugSession(
  testName: string,
  reportPath: string,
  instanceA: { extensionId: string; userDataDir: string; ownsProfile: boolean },
  instanceB: { extensionId: string; userDataDir: string; ownsProfile: boolean },
  midenCliWorkDir: string
): void {
  const session: ProfileDebugSession = {
    createdAt: new Date().toISOString(),
    testName,
    reportPath,
    ownedProfiles: { A: instanceA.ownsProfile, B: instanceB.ownsProfile },
    wallets: {
      A: {
        extensionId: instanceA.extensionId,
        fullpageUrl: `chrome-extension://${instanceA.extensionId}/fullpage.html`,
        cdpUrl: '', // CDP URL not easily available from Playwright persistent context
        userDataDir: instanceA.userDataDir
      },
      B: {
        extensionId: instanceB.extensionId,
        fullpageUrl: `chrome-extension://${instanceB.extensionId}/fullpage.html`,
        cdpUrl: '',
        userDataDir: instanceB.userDataDir
      }
    },
    midenCliWorkDir,
    expiresAt: new Date(Date.now() + AGENTIC_TIMEOUT_MS).toISOString(),
    helpers: {
      reloadAndReopen: 'page.evaluate(() => chrome.runtime.reload())',
      rebuildCmd: 'yarn test:e2e:blockchain:build'
    }
  };

  const sessionPath = path.join(ROOT_DIR, 'test-results', 'debug-session.json');
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
  fs.writeFileSync(sessionPath, JSON.stringify(session, null, 2));
}

/**
 * Kill any stale debug sessions from previous crashed runs.
 */
function cleanupStaleSessions(): void {
  const sessionPath = path.join(ROOT_DIR, 'test-results', 'debug-session.json');
  if (!fs.existsSync(sessionPath)) return;

  try {
    const session: Partial<ProfileDebugSession> = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
    if (!session.expiresAt || !session.wallets) return;
    if (new Date(session.expiresAt) < new Date()) {
      // Session expired -- clean up
      fs.unlinkSync(sessionPath);
      // Try to clean up user data dirs
      for (const label of ['A', 'B'] as const) {
        // Older sessions do not prove the harness owns their profiles.
        if (session.ownedProfiles?.[label] !== true) continue;
        const wallet = session.wallets[label];
        try {
          fs.rmSync(wallet.userDataDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // corrupt session file, remove it
    try {
      fs.unlinkSync(sessionPath);
    } catch {
      // ignore
    }
  }
}

// ── Fixture ─────────────────────────────────────────────────────────────────

export const test = base.extend<TwoWalletFixtures>({
  injectFeeFaucet: [true, { option: true }],
  envConfig: async ({}, use) => {
    const config = getEnvironmentConfig();
    await use(config);
  },

  timeline: async ({}, use, testInfo) => {
    const outputDir = getRunOutputDir(testArtifactDirName(testInfo.titlePath));
    const timeline = new TimelineRecorder(outputDir);

    timeline.emit({
      category: 'test_lifecycle',
      severity: 'info',
      message: `Test started: ${testInfo.title}`,
      data: { testFile: testInfo.file, testTitle: testInfo.title }
    });

    await use(timeline);

    timeline.emit({
      category: 'test_lifecycle',
      severity: testInfo.status === 'passed' ? 'info' : 'error',
      message: `Test ${testInfo.status}: ${testInfo.title}`,
      data: { status: testInfo.status, duration: testInfo.duration }
    });

    await timeline.close();
  },

  steps: async ({ timeline }, use) => {
    const outputDir = timeline.getOutputDir();
    const runner = new TestStepRunner(timeline, outputDir);
    await use(runner);
    runner.saveCheckpoints();
  },

  failureSnapshots: async ({}, use) => {
    await use({});
  },

  // `auto`, so EVERY spec gets a report.json -- including the ones that only
  // ever touch walletA (or no wallet at all). Playwright sets automatic
  // fixtures up before the test's own fixtures, so this one tears down AFTER
  // walletA/walletB: by the time it runs, both have already deposited their
  // state into `failureSnapshots` while their pages were still alive. It is
  // also the only writer of report.json, so two-wallet specs can't double-emit.
  failureReport: [
    async ({ failureSnapshots, timeline, steps }, use, testInfo) => {
      await use();

      if (testInfo.status === 'passed' || testInfo.status === 'skipped' || !testInfo.error) return;

      try {
        const err = new Error(testInfo.error.message ?? 'Unknown error');
        err.stack = testInfo.error.stack ?? '';

        const report = buildFailureReport({
          testName: testInfo.title,
          testFile: testInfo.file ?? '',
          error: err,
          timeline,
          steps,
          stateAtFailure: {
            walletA: failureSnapshots.walletA,
            walletB: failureSnapshots.walletB,
            walletC: failureSnapshots.walletC
          },
          testTimeoutMs: testInfo.timeout
        });

        saveFailureReport(report, timeline.getOutputDir());
      } catch {
        // Don't let report generation fail the test teardown
      }
    },
    { auto: true }
  ],

  midenCli: async ({ envConfig, timeline }, use) => {
    cleanupStaleSessions();

    const binaryPath = resolveCliPath();
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miden-cli-'));
    const cliRunner = new CLIRunner(timeline);

    const cli = new MidenCli({ binaryPath, workDir, env: envConfig, cliRunner });

    timeline.emit({
      category: 'test_lifecycle',
      severity: 'info',
      message: `MidenCli initialized (workDir: ${workDir}, binary: ${binaryPath})`,
      data: { workDir, binaryPath, network: envConfig.name }
    });

    await use(cli);

    if (process.env.E2E_AGENTIC !== 'true') {
      await cli.cleanup();
    }
  },

  configuredWallets: async ({ timeline, steps, midenCli, injectFeeFaucet }, use) => {
    const profileA = process.env.E2E_WALLET_A_PROFILE;
    const profileB = process.env.E2E_WALLET_B_PROFILE;
    if (!profileA || !profileB) {
      await use({});
      return;
    }
    if (canonicalizeProfilePath(profileA) === canonicalizeProfilePath(profileB)) {
      throw new Error('Wallet A and Wallet B require separate persistent profiles');
    }
    const extensionPath = getExtensionPath();
    const feeFaucetId = injectFeeFaucet ? await midenCli.ensureNativeFaucetId() : undefined;
    const closeUnused = async (wallet: Awaited<ReturnType<typeof launchWalletInstance>>) => {
      try {
        await wallet.abortNativeCapture();
      } finally {
        await closeContextQuietly(wallet.context, wallet.walletPage.page);
      }
    };
    const prepared = await prepareWalletPair(
      label => launchWalletInstance(label, extensionPath, timeline, steps.outputDir, feeFaucetId),
      closeUnused
    );
    const unused: TwoWalletFixtures['configuredWallets'] = prepared;
    try {
      await use(unused);
    } finally {
      await settleUnusedWallets(Object.values(unused), closeUnused, error => {
        timeline.emit({
          category: 'test_lifecycle',
          severity: 'warn',
          message: `Unused pre-launched wallet cleanup failed: ${error instanceof Error ? error.message : String(error)}`
        });
      });
    }
  },

  walletA: async (
    { configuredWallets, timeline, steps, failureSnapshots, midenCli, injectFeeFaucet },
    use,
    testInfo
  ) => {
    const extensionPath = getExtensionPath();
    const feeFaucetId = injectFeeFaucet ? await midenCli.ensureNativeFaucetId() : undefined;
    const fromConfigured = configuredWallets.A;
    const instance =
      fromConfigured ?? (await launchWalletInstance('A', extensionPath, timeline, steps.outputDir, feeFaucetId));
    try {
      steps.registerSnapshotCaps('A', buildChromeSnapshotCaps(instance.page, instance.context, instance.extensionId));
      await installScreenCapture(instance.page, 'A', steps.outputDir);
    } catch (error) {
      if (!fromConfigured) {
        await instance.abortNativeCapture();
        await closeContextQuietly(instance.context, instance.walletPage.page);
        if (instance.ownsProfile && process.env.E2E_RETAIN_PROFILE !== 'true') {
          try {
            fs.rmSync(instance.userDataDir, { recursive: true, force: true });
          } catch {}
        }
      }
      throw error;
    }
    delete configuredWallets.A;

    await use(instance.walletPage);

    const isAgentic = process.env.E2E_AGENTIC === 'true';
    const failed = testInfo.status !== 'passed';
    const nativeCaptureError = await instance.finishNativeCapture().then(
      () => undefined,
      error => error
    );
    if (nativeCaptureError && failed) {
      timeline.emit({
        category: 'test_lifecycle',
        severity: 'warn',
        wallet: 'A',
        message: `Wallet A native capture failed on failed test: ${
          nativeCaptureError instanceof Error ? nativeCaptureError.message : String(nativeCaptureError)
        }`
      });
    }

    // Snapshot for the failure report while the page is still open; the
    // `failureReport` fixture writes it out after this teardown returns.
    if (failed) {
      failureSnapshots.walletA = await captureFailureSnapshot(steps, timeline, 'A');
      // Must run while the context is still open: the trail lives in
      // chrome.storage.local and is read through the service worker. On a write
      // that never returned this is the only record of where it stopped (#718).
      await dumpProveTelemetry(instance.walletPage.page, 'wallet A at failure');
    }

    if (isAgentic && failed) {
      // Don't close -- browser stays open for agent inspection
      const timer = setTimeout(async () => {
        await closeContextQuietly(instance.context, instance.walletPage.page);
      }, AGENTIC_TIMEOUT_MS);
      timer.unref();
    } else if (failed) {
      // Keep the on-disk profile (IndexedDB/LevelDB) so the SDK state can be
      // recovered offline if the in-page forensic dump was incomplete (e.g. the
      // page died mid-dump under memory pressure). Only the context is closed.
      await closeContextQuietly(instance.context, instance.walletPage.page);
      timeline.emit({
        category: 'test_lifecycle',
        severity: 'warn',
        wallet: 'A',
        message: `Retained wallet A profile for offline recovery: ${instance.userDataDir}`,
        data: { userDataDir: instance.userDataDir }
      });
    } else {
      await closeContextQuietly(instance.context, instance.walletPage.page);
      if (!nativeCaptureError && instance.ownsProfile && process.env.E2E_RETAIN_PROFILE !== 'true') {
        fs.rmSync(instance.userDataDir, { recursive: true, force: true });
      }
    }
    if (nativeCaptureError && !failed) throw nativeCaptureError;
  },

  walletB: async (
    { configuredWallets, timeline, steps, walletA, midenCli, failureSnapshots, injectFeeFaucet },
    use,
    testInfo
  ) => {
    const extensionPath = getExtensionPath();
    const feeFaucetId = injectFeeFaucet ? await midenCli.ensureNativeFaucetId() : undefined;
    const fromConfigured = configuredWallets.B;
    const instance =
      fromConfigured ?? (await launchWalletInstance('B', extensionPath, timeline, steps.outputDir, feeFaucetId));
    try {
      steps.registerSnapshotCaps('B', buildChromeSnapshotCaps(instance.page, instance.context, instance.extensionId));
      await installScreenCapture(instance.page, 'B', steps.outputDir);
    } catch (error) {
      if (!fromConfigured) {
        await instance.abortNativeCapture();
        await closeContextQuietly(instance.context, instance.walletPage.page);
        if (instance.ownsProfile && process.env.E2E_RETAIN_PROFILE !== 'true') {
          try {
            fs.rmSync(instance.userDataDir, { recursive: true, force: true });
          } catch {}
        }
      }
      throw error;
    }
    delete configuredWallets.B;

    await use(instance.walletPage);

    const isAgentic = process.env.E2E_AGENTIC === 'true';
    const failed = testInfo.status !== 'passed';
    const nativeCaptureError = await instance.finishNativeCapture().then(
      () => undefined,
      error => error
    );
    if (nativeCaptureError && failed) {
      timeline.emit({
        category: 'test_lifecycle',
        severity: 'warn',
        wallet: 'B',
        message: `Wallet B native capture failed on failed test: ${
          nativeCaptureError instanceof Error ? nativeCaptureError.message : String(nativeCaptureError)
        }`
      });
    }

    // Snapshot for the failure report BEFORE closing the context (so
    // page.evaluate still works); the `failureReport` fixture assembles and
    // writes report.json once both wallet teardowns have run.
    if (failed) {
      failureSnapshots.walletB = await captureFailureSnapshot(steps, timeline, 'B');
    }

    // Now handle context cleanup
    if (isAgentic && failed) {
      // Write debug session with both wallet details
      writeDebugSession(
        testInfo.title,
        path.join(timeline.getOutputDir(), 'report.json'),
        {
          extensionId: walletA.extensionId,
          userDataDir: walletA.userDataDir,
          ownsProfile: walletA.ownsProfile
        },
        {
          extensionId: instance.extensionId,
          userDataDir: instance.userDataDir,
          ownsProfile: instance.ownsProfile
        },
        midenCli.getWorkDir()
      );

      // Schedule auto-cleanup with process exit safety net
      const cleanupTimer = setTimeout(async () => {
        await closeContextQuietly(instance.context, instance.walletPage.page);
      }, AGENTIC_TIMEOUT_MS);
      cleanupTimer.unref(); // Don't keep process alive just for this timer
    } else if (failed) {
      // Keep the on-disk profile (IndexedDB/LevelDB) for offline SDK-state
      // recovery when the in-page forensic dump may be incomplete.
      await closeContextQuietly(instance.context, instance.walletPage.page);
      timeline.emit({
        category: 'test_lifecycle',
        severity: 'warn',
        wallet: 'B',
        message: `Retained wallet B profile for offline recovery: ${instance.userDataDir}`,
        data: { userDataDir: instance.userDataDir }
      });
    } else {
      await closeContextQuietly(instance.context, instance.walletPage.page);
      if (!nativeCaptureError && instance.ownsProfile && process.env.E2E_RETAIN_PROFILE !== 'true') {
        fs.rmSync(instance.userDataDir, { recursive: true, force: true });
      }
    }
    if (nativeCaptureError && !failed) throw nativeCaptureError;
  }
});

export const expect = test.expect;
