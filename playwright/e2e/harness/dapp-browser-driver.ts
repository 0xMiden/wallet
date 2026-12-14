/**
 * Platform-agnostic driver for the dApp browser.
 *
 * The iOS and Android suites exercise the SAME product surface — the launcher,
 * the capsule, the peek tray, the switcher — through two different transports
 * (simulator + RWI CDP vs emulator + adb CDP). Writing the flow twice would
 * guarantee the two copies drift, and the platform-specific half would be the
 * half nobody re-reads. So the flow lives here once, against a narrow interface
 * that both page objects already satisfy.
 *
 * Everything here drives the product the way a user does: real taps on real
 * elements, resolved by `data-testid`. The one thing it reads out-of-band is
 * `window.__TEST_DAPP_BROWSER__` (a read-only observability hook), because the
 * dApp renders in a native webview that CDP cannot see — the wallet's own view
 * of "which session is foreground, and what rect did I ask for" is not
 * obtainable from the DOM at all.
 */

import { expect } from '@playwright/test';
import { mkdir, writeFile } from 'fs/promises';

import {
  fixtureDapp,
  FIXTURE_DAPPS,
  GENERATION_COLORS,
  GENERATION_MARKER_PX,
  type DappFixtureServer,
  type DappViewportReport
} from './dapp-fixture-server';
import type { BrowserMotion } from '../helpers/dapp-mobile-wallet';
import { describeStats, measureVerticalOffsetCss, sampleRegion, type Rect } from './dapp-visual';
import { resolveWalletNetwork } from './extension-network';
import devnetCatalog from '../../../src/lib/explore-config/snapshot/devnet.json';
import testnetCatalog from '../../../src/lib/explore-config/snapshot/testnet.json';

const BUNDLED_CATALOGS: Record<string, { sections: Array<{ kind: string; itemIds: string[] }> }> = {
  devnet: devnetCatalog,
  testnet: testnetCatalog
};

/**
 * How many curated grid rows an E2E build draws for the network the suite runs on: one per distinct app the bundled
 * catalog's list sections name, since such a build reads no other catalog and a featured section draws cards instead.
 */
export function bundledGridCardCount(): number {
  const network = resolveWalletNetwork(process.env.E2E_NETWORK);
  const catalog = BUNDLED_CATALOGS[network];
  if (!catalog) throw new Error(`no bundled Explore catalog for ${network}`);
  return new Set(catalog.sections.filter(section => section.kind === 'list').flatMap(section => section.itemIds)).size;
}

/** The slice of a mobile page object this driver needs. */
export interface DappDriverTarget {
  evalJs<T = unknown>(js: string): Promise<T>;
  click(selector: string): Promise<void>;
  waitFor(selector: string, opts?: { timeoutMs?: number }): Promise<void>;
  screenshot(opts: { path: string }): Promise<void>;
  navigateTo(hash: string): Promise<void>;
  delay(ms: number): Promise<void>;
}

/** Mirror of the provider's read-only E2E hook. */
export interface DappBrowserState {
  foregroundId: string | null;
  mode: 'active' | 'launcher';
  switcherOpen: boolean;
  slotRect: Rect | null;
  sessions: Array<{
    id: string;
    url: string;
    origin: string;
    status: 'loading' | 'active' | 'parked' | 'closing';
    isLoading: boolean;
    isCold: boolean;
    error: string | null;
  }>;
  /** The native morph in flight (#1817); null at rest, absent from a build without it. */
  motion?: BrowserMotion | null;
}

/** Fixture reports of a viewport-class event (`?morphlog=1`); a load or a visibility change is not one. */
const VIEWPORT_EVENT_REASONS: ReadonlyArray<DappViewportReport['reason']> = [
  'resize',
  'visual-viewport',
  'observer',
  'safe-area',
  'media'
];

export interface DappDriverOpts {
  target: DappDriverTarget;
  server: DappFixtureServer;
  /** Directory for screenshots this driver captures. */
  artifactDir: string;
  /** Prefix so iOS and Android artefacts don't collide. */
  label: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 250;
export const ACTIVE_WALLET_LAYER = '[data-page-layer]:not([aria-hidden="true"]):not([inert])';
const ACTIVE_EXPLORE = `${ACTIVE_WALLET_LAYER}[data-page-layer="/browser"] [data-tab-pane="explore"]:not([aria-hidden="true"])`;

export async function selectWalletTab(target: DappDriverTarget, label: 'Explore' | 'Profile'): Promise<void> {
  const selector = `${ACTIVE_WALLET_LAYER} [data-tabbar-footer="true"] nav button:is([aria-label="${label}"], [aria-label^="${label}, "])`;
  const deadline = Date.now() + DEFAULT_TIMEOUT_MS;
  let clicked = false;
  let state: string;
  do {
    state = await target.evalJs<string>(`
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled || el.closest('[hidden], [inert], [aria-hidden="true"]')) return 'unavailable';
      const { left, top, width, height } = el.getBoundingClientRect();
      if (!width || !height || !el.contains(document.elementFromPoint(left + width / 2, top + height / 2))) {
        return 'covered';
      }
      if (el.getAttribute('aria-current') === 'page') return 'selected';
      if (${clicked}) return 'unselected';
      el.click();
      return 'clicked';
    `);
    if (state === 'selected') return;
    clicked ||= state === 'clicked';
    await target.delay(POLL_INTERVAL_MS);
  } while (Date.now() < deadline);
  throw new Error(`[dapp-driver] timed out waiting for the visible ${label} tab to be selected. Last state: ${state}`);
}
const EXPLORE_SEARCH_TOGGLE = '[data-testid="explore-search-toggle"]';
const EXPLORE_URL_INPUT = '[data-testid="dapp-hero-search"]';
const DAPP_CAPSULE = '[data-testid="dapp-capsule"]';
/** How long a screenshot assertion keeps re-capturing for the frame to settle before it fails. */
const VISUAL_SETTLE_MS = 5_000;

export class DappBrowserDriver {
  private readonly target: DappDriverTarget;
  private readonly server: DappFixtureServer;
  private readonly artifactDir: string;
  private readonly label: string;
  private shotSeq = 0;

  constructor(opts: DappDriverOpts) {
    this.target = opts.target;
    this.server = opts.server;
    this.artifactDir = opts.artifactDir;
    this.label = opts.label;
  }

  // ── State ────────────────────────────────────────────────────────────────

  /** The provider's current view of the dApp browser. */
  async state(): Promise<DappBrowserState> {
    const raw = await this.target.evalJs<DappBrowserState | null>(
      `return window.__TEST_DAPP_BROWSER__ ? JSON.parse(JSON.stringify(window.__TEST_DAPP_BROWSER__)) : null;`
    );
    if (!raw) {
      throw new Error(
        '[dapp-driver] window.__TEST_DAPP_BROWSER__ is missing. The build under test must set ' +
          'MIDEN_E2E_TEST=true, and the wallet must be past onboarding so DappBrowserProvider is mounted.'
      );
    }
    return raw;
  }

  /** The wallet webview's CSS viewport — the basis for screenshot scaling. */
  async cssViewport(): Promise<{ width: number; height: number }> {
    return this.target.evalJs<{ width: number; height: number }>(
      `return { width: window.innerWidth, height: window.innerHeight };`
    );
  }

  /**
   * Poll until `predicate` holds, then return the value that satisfied it.
   * Failure names what was actually observed — a bare timeout tells you
   * nothing about which of the ten things in flight went wrong.
   */
  private async pollUntil<T>(
    description: string,
    read: () => Promise<T>,
    predicate: (value: T) => boolean,
    timeoutMs = DEFAULT_TIMEOUT_MS
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    let last: T | undefined;
    let lastError: unknown;
    for (;;) {
      try {
        last = await read();
        if (predicate(last)) return last;
        lastError = undefined;
      } catch (e) {
        lastError = e;
      }
      if (Date.now() >= deadline) {
        const seen = lastError ? `last error: ${String(lastError)}` : `last value: ${JSON.stringify(last)}`;
        throw new Error(`[dapp-driver] timed out after ${timeoutMs}ms waiting for ${description}. ${seen}`);
      }
      await this.target.delay(POLL_INTERVAL_MS);
    }
  }

  async waitForState(
    description: string,
    predicate: (s: DappBrowserState) => boolean,
    timeoutMs = DEFAULT_TIMEOUT_MS
  ): Promise<DappBrowserState> {
    return this.pollUntil(description, () => this.state(), predicate, timeoutMs);
  }

  /** Wait until no native morph is in flight, so the next step sees a page at rest. */
  async waitForMotionIdle(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<DappBrowserState> {
    return this.waitForState('the dApp morph to come to rest', s => !s.motion, timeoutMs);
  }

  /** The viewport-class events `dappId` reported after its report `seq`: a morph must cause none. */
  viewportEventsSince(dappId: string, seq: number): DappViewportReport[] {
    return this.server.reports(dappId).filter(r => r.seq > seq && VIEWPORT_EVENT_REASONS.includes(r.reason));
  }

  /** The session the wallet currently has foregrounded, if any. */
  async foregroundSession(): Promise<DappBrowserState['sessions'][number] | null> {
    const s = await this.state();
    if (!s.foregroundId) return null;
    return s.sessions.find(x => x.id === s.foregroundId) ?? null;
  }

  // ── Navigation / opening ─────────────────────────────────────────────────

  private async evaluateExploreControl(selector: string, action = ''): Promise<boolean> {
    return this.target.evalJs<boolean>(`
      const controls = document.querySelectorAll(${JSON.stringify(`${ACTIVE_EXPLORE} :is(${selector})`)});
      const el = Array.from(controls).find(control => {
        if (control.closest('[inert], [hidden], [aria-hidden="true"]') || control.disabled) return false;
        const { left, top, width, height } = control.getBoundingClientRect();
        const hit = document.elementFromPoint(left + width / 2, top + height / 2);
        return width > 0 && height > 0 && control.contains(hit);
      });
      if (!el) return false;
      ${action}
      return true;
    `);
  }

  private async waitForExploreControl(selector: string, description: string): Promise<void> {
    await this.pollUntil(description, () => this.evaluateExploreControl(selector), Boolean);
  }

  private async actOnExploreControl(selector: string, action: string): Promise<void> {
    if (!(await this.evaluateExploreControl(selector, action))) {
      throw new Error(`[dapp-driver] the active Explore pane no longer owns a usable ${selector}`);
    }
  }

  /** Go to the browser tab and wait for the launcher to be interactive. */
  async gotoBrowserTab(): Promise<void> {
    await selectWalletTab(this.target, 'Explore');
    await this.waitForExploreControl(`${EXPLORE_SEARCH_TOGGLE}, ${DAPP_CAPSULE}`, 'a usable active Explore tab');
  }

  /**
   * Leave the browser tab for Home.
   *
   * This is a meaningful transition, not just navigation: `DappActive` unmounts,
   * which clears the slot rect, which is what triggers the provider's auto-park
   * of the foreground session. The peek tray is portalled above the whole shell,
   * so the parked dApps must remain represented here.
   */
  async navigateAwayToHome(): Promise<void> {
    await this.target.navigateTo('/');
    await this.pollUntil(
      'the browser surface to unmount after navigating Home',
      async () => this.target.evalJs<number>(`return document.querySelectorAll('[data-testid="dapp-active"]').length;`),
      n => n === 0
    );
  }

  /**
   * Open a dApp by typing its URL into Explore's header search and pressing
   * Enter — the real "custom URL" path a user takes for a dApp that isn't in
   * the curated catalog. The field only exists once the header's search
   * button has opened it, so tap that first when it is closed.
   */
  async openViaUrlBar(dappId: string): Promise<void> {
    const url = this.server.urlFor(dappId);
    await this.waitForExploreControl(EXPLORE_SEARCH_TOGGLE, 'the active Explore search toggle to be usable');
    await this.actOnExploreControl(
      EXPLORE_SEARCH_TOGGLE,
      `if (el.getAttribute('aria-pressed') !== 'true') el.click();`
    );
    await this.waitForExploreControl(EXPLORE_URL_INPUT, 'the active Explore URL field to be usable');
    // React controls the input, so setting `.value` directly is invisible to it;
    // go through the native setter + an input event, the same way the other
    // suites fill controlled fields.
    await this.actOnExploreControl(
      EXPLORE_URL_INPUT,
      `const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;` +
        `setter.call(el, ${JSON.stringify(url)});` +
        `el.dispatchEvent(new Event('input', { bubbles: true }));`
    );
    // The go/return key is what submits — SearchInput only listens for Enter.
    await this.actOnExploreControl(
      EXPLORE_URL_INPUT,
      `el.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true
      }));`
    );
    await this.waitForForeground(dappId);
  }

  /** Open a dApp by tapping its row in Recents. */
  async openViaRecents(dappId: string): Promise<void> {
    const url = this.server.urlFor(dappId);
    const selector = `[data-testid="recent-dapp-row"][data-dapp-url="${url}"]`;
    await this.target.waitFor(selector, { timeoutMs: DEFAULT_TIMEOUT_MS });
    await this.target.click(selector);
    await this.waitForForeground(dappId);
  }

  /**
   * The data-dapp-url of every row the curated lists render (empty for a row without one).
   *
   * The curated list rows and the Recents rows are the same `AppRow` under
   * different test ids (`dapp-grid-card`, `recent-dapp-row`), so counting one
   * never counts the other. Counting `recent-dapp-row` here would report 0 on a
   * fresh wallet (no recents yet) and silently look like "the grid is broken".
   */
  async gridCardUrls(): Promise<string[]> {
    return this.target.evalJs<string[]>(
      `return Array.prototype.map.call(document.querySelectorAll('[data-testid="dapp-grid-card"]'), function (el) {` +
        `  return el.getAttribute('data-dapp-url') || '';` +
        `});`
    );
  }

  /**
   * The curated grid's card URLs once at least `min` cards render. The grid draws the bundled
   * catalog's rows only once the network's floor has been read, so the wait covers that read as
   * well as a network switch replacing those rows while the step reads them.
   */
  async waitForGridCards(min: number): Promise<string[]> {
    return this.pollUntil(
      `at least ${min} curated grid cards`,
      () => this.gridCardUrls(),
      urls => urls.length >= min
    );
  }

  /**
   * Wait until `dappId` is the foreground session AND has finished loading.
   *
   * Waiting on `status === 'active' && !isLoading` rather than a fixed sleep is
   * what makes this suite honest on a cold CI emulator: the assertion that
   * follows can then attribute a blank screen to the product, not to the test
   * having looked too early.
   */
  async waitForForeground(dappId: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<void> {
    const url = this.server.urlFor(dappId);
    await this.waitForState(
      `dApp '${dappId}' to be the loaded foreground session with a slot to render into`,
      s => {
        const fg = s.sessions.find(x => x.id === s.foregroundId);
        // `slotRect` is part of the condition, not an afterthought: the provider
        // only calls setRect/setVisible once a slot has been reported, so a
        // session that is 'active' with a null slot is foreground in state and
        // invisible on screen. Restoring from another tab goes through exactly
        // that window — restore() flips the status immediately and only then
        // navigates to /browser so DappActive can mount and measure.
        return !!fg && fg.url === url && fg.status === 'active' && !fg.isLoading && s.slotRect !== null;
      },
      timeoutMs
    );
    // The provider flips `isLoading` on `browserPageLoaded`; the page's own
    // first report is the independent confirmation that it actually executed.
    await this.pollUntil(
      `dApp '${dappId}' to report its first layout`,
      async () => this.server.lastReport(dappId),
      r => !!r,
      timeoutMs
    );
  }

  // ── Capsule actions ──────────────────────────────────────────────────────

  /** Minimize (park) the foreground dApp via the capsule's minimize button. */
  async minimize(): Promise<void> {
    const before = await this.state();
    expect(before.foregroundId, 'minimize() requires a foreground dApp').not.toBeNull();
    await this.target.waitFor('[data-testid="dapp-capsule-minimize"]', { timeoutMs: DEFAULT_TIMEOUT_MS });
    await this.target.click('[data-testid="dapp-capsule-minimize"]');
    await this.waitForState(
      'the foreground dApp to become parked',
      s => s.foregroundId === null && s.sessions.some(x => x.id === before.foregroundId && x.status === 'parked')
    );
    await this.waitForMotionIdle();
  }

  /** Close the foreground dApp via the capsule's close button. */
  async closeForeground(): Promise<void> {
    const before = await this.state();
    expect(before.foregroundId, 'closeForeground() requires a foreground dApp').not.toBeNull();
    await this.target.click('[data-testid="dapp-capsule-close"]');
    await this.waitForState(
      'the closed session to leave the session list',
      s => !s.sessions.some(x => x.id === before.foregroundId)
    );
  }

  // ── Peek tray (minimized tiles) ──────────────────────────────────────────

  /** The minimized cards currently rendered, with their on-screen rects. */
  async peekCards(): Promise<Array<{ id: string; url: string; rect: Rect }>> {
    return this.target.evalJs(
      `return Array.prototype.map.call(document.querySelectorAll('[data-testid="dapp-peek-card"]'), function (el) {` +
        `  var r = el.getBoundingClientRect();` +
        `  return {` +
        `    id: el.getAttribute('data-dapp-id'),` +
        `    url: el.getAttribute('data-dapp-url'),` +
        `    rect: { x: r.left, y: r.top, width: r.width, height: r.height }` +
        `  };` +
        `});`
    );
  }

  /** Restore (maximize) a parked dApp by tapping its peek card. */
  async restoreViaPeekCard(dappId: string): Promise<void> {
    const url = this.server.urlFor(dappId);
    const selector = `[data-testid="dapp-peek-card"][data-dapp-url="${url}"]`;
    await this.target.waitFor(selector, { timeoutMs: DEFAULT_TIMEOUT_MS });
    await this.target.click(selector);
    await this.waitForForeground(dappId);
    await this.waitForMotionIdle();
  }

  // ── Switcher ─────────────────────────────────────────────────────────────

  async openSwitcher(): Promise<void> {
    await this.target.click('[data-testid="dapp-capsule-switcher"]');
    await this.waitForState('the switcher to open', s => s.switcherOpen);
  }

  async switcherCardUrls(): Promise<string[]> {
    return this.target.evalJs<string[]>(
      `return Array.prototype.map.call(document.querySelectorAll('[data-testid="dapp-switcher-card"]'), function (el) {` +
        `  return el.getAttribute('data-dapp-url');` +
        `});`
    );
  }

  // ── Visual + layout assertions ───────────────────────────────────────────

  /** Capture a screenshot into the artifact dir and return its path. */
  async capture(name: string): Promise<string> {
    this.shotSeq += 1;
    const seq = String(this.shotSeq).padStart(2, '0');
    const path = `${this.artifactDir}/dapp-${this.label}-${seq}-${name.replace(/[^a-zA-Z0-9_-]+/g, '-')}.png`;
    await this.target.screenshot({ path });
    return path;
  }

  /**
   * Run a screenshot check until it holds or the settle budget is spent, and return its last attempt.
   *
   * A state change reaches the screen a beat after the state itself: a peek tile paints its snapshot, a webview
   * brought back from home presents again, and a fixture page paints a generation before its report reaches the
   * server. One screenshot taken at once can land in that beat, so a check re-captures within a short budget. The
   * budget stays short, so a frame that never arrives, or arrives seconds late, still fails, and retries keep their
   * screenshots (suffixed `-settle<n>`), so a slow settle stays visible in the artifacts.
   */
  private async settleVisual<T extends { ok: boolean }>(attempt: (tag: string) => Promise<T>): Promise<T> {
    const deadline = Date.now() + VISUAL_SETTLE_MS;
    for (let n = 1; ; n += 1) {
      const result = await attempt(n === 1 ? '' : `-settle${n}`);
      if (result.ok || Date.now() >= deadline) return result;
      await this.target.delay(POLL_INTERVAL_MS);
    }
  }

  /**
   * Assert the dApp slot is actually showing `dappId`'s page.
   *
   * Checks two independent things, because they fail differently:
   *  - the region is dominated by that dApp's colour  → right session, painted
   *  - the region is not a blank rectangle            → something rendered at all
   *
   * A stale/absent webview reads as blank; a wrong foreground reads as the
   * other dApp's colour; wallet chrome drawn over the slot drops the match
   * fraction. All three are failures a DOM assertion cannot see.
   */
  async expectDappPainted(dappId: string, label: string): Promise<void> {
    const dapp = fixtureDapp(dappId);
    const { stats, shot } = await this.settleVisual(async tag => {
      const state = await this.state();
      expect(state.slotRect, `[${label}] the wallet should have a slot rect while a dApp is foreground`).not.toBeNull();
      const slot = state.slotRect!;
      const viewport = await this.cssViewport();
      const frame = await this.capture(`${label}${tag}`);
      const sample = await sampleRegion(frame, slot, viewport, dapp.rgb);
      return { stats: sample, shot: frame, ok: sample.blankFraction < 0.5 && sample.matchFraction > 0.7 };
    });

    expect(
      stats.blankFraction,
      `[${label}] the dApp slot is a blank rectangle — nothing painted. ${describeStats(stats)} (${shot})`
    ).toBeLessThan(0.5);
    expect(
      stats.matchFraction,
      `[${label}] the dApp slot should be showing ${dapp.name} (rgb ${dapp.rgb.join(',')}). ` +
        `${describeStats(stats)} (${shot})`
    ).toBeGreaterThan(0.7);
  }

  /**
   * Assert the dApp's OWN layout matches the rect the wallet gave it.
   *
   * This is the re-render oracle. Resizing a native webview moves the frame;
   * it does not guarantee the web content inside re-lays-out. When it doesn't,
   * the frame is right and the content is stale — a screenshot of a solid
   * colour looks identical either way, but the page's `innerWidth`/
   * `innerHeight` still describe the OLD size. Comparing the page's own
   * numbers against the slot is what makes that failure visible.
   *
   * The tolerance absorbs the legitimate difference between the slot rect and
   * the page viewport: the plugin rounds to integer pixels, and the injected
   * wallet CSS adds bottom padding for the navbar.
   */
  async expectRelayoutMatchesSlot(dappId: string, label: string, tolerancePx = 24): Promise<void> {
    const state = await this.state();
    expect(state.slotRect, `[${label}] expected a slot rect`).not.toBeNull();
    const slot = state.slotRect!;

    const report = await this.pollUntil(
      `[${label}] dApp '${dappId}' to report a layout matching the ${slot.width}x${slot.height} slot`,
      async () => this.server.lastReport(dappId),
      r => !!r && Math.abs(r.width - slot.width) <= tolerancePx && Math.abs(r.height - slot.height) <= tolerancePx,
      15_000
    ).catch(async error => {
      const selectedReport = this.server.lastReport(dappId);
      let observedStateTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const diagnostic = {
          capturedAt: Date.now(),
          dappId,
          label,
          pollingError: String(error),
          selectedReport: selectedReport ?? null,
          reports: Object.fromEntries(FIXTURE_DAPPS.map(({ id }) => [id, this.server.reports(id)])),
          expectedState: state,
          observedState: await Promise.race([
            this.state().catch(error => ({ error: String(error) })),
            new Promise<{ error: string }>(resolve => {
              observedStateTimer = setTimeout(() => resolve({ error: 'observed state timed out after 1000ms' }), 1000);
            })
          ]).finally(() => clearTimeout(observedStateTimer))
        };
        await mkdir(this.artifactDir, { recursive: true });
        await writeFile(
          `${this.artifactDir}/dapp-${this.label}-${label.replace(/[^a-zA-Z0-9_-]+/g, '-')}-reports.json`,
          JSON.stringify(diagnostic, null, 2)
        );
      } catch {
        // Diagnostics must not replace the geometry failure.
      }
      return selectedReport;
    });

    expect(report, `[${label}] dApp '${dappId}' never reported its layout`).toBeTruthy();
    expect(
      Math.abs(report!.width - slot.width),
      `[${label}] ${dappId} rendered at width ${report!.width} but the wallet sized its webview to ` +
        `${slot.width}. The native frame was resized without the page re-laying out.`
    ).toBeLessThanOrEqual(tolerancePx);
    expect(
      Math.abs(report!.height - slot.height),
      `[${label}] ${dappId} rendered at height ${report!.height} but the wallet sized its webview to ` +
        `${slot.height}. The native frame was resized without the page re-laying out.`
    ).toBeLessThanOrEqual(tolerancePx);
  }

  /**
   * Assert the pixels on screen are a CURRENT frame of the dApp, not a stale one.
   *
   * The size oracle (`expectRelayoutMatchesSlot`) proves the page re-laid-out;
   * it does not prove the webview PRESENTED that new layout. Those come apart
   * exactly in the "maximize shows the old frame" failure: the page resizes and
   * reports the new size, while the compositor keeps showing what it drew
   * before. Because the fixture pages are a flat colour, that stale frame is
   * pixel-identical to a correct one — which is why the page paints a
   * generation square whose colour advances on every report. The expected
   * colour is derived from the report count the server has actually received,
   * so this compares two independent facts: what the page says it has drawn,
   * and what the screen is showing.
   *
   * The marker is only 96 CSS px tall, which makes this the one assertion in
   * the suite that is sensitive to the wallet-CSS → screenshot translation (see
   * `sampleRegion`). On Android the device screenshot includes the system
   * status bar above the WebView, so sampling at the wallet's untranslated slot
   * origin straddles the marker's top edge and reads a blend of marker and
   * wallet chrome — ~49% match against a 0.6 threshold, i.e. a "STALE frame"
   * failure on a perfectly correct product (seen on main, run 32324361381).
   * So measure the translation from the dApp's own painted top edge first. That
   * keeps the comparison honest: the geometry is located via the dApp's BODY
   * colour, and the generation colour is what gets asserted.
   */
  async expectFreshFrame(dappId: string, label: string): Promise<void> {
    const dapp = fixtureDapp(dappId);
    expect(
      this.server.lastReport(dappId),
      `[${label}] ${dappId} has never reported, so no generation is expected yet`
    ).toBeTruthy();
    const { stats, shot, report, expected } = await this.settleVisual(async tag => {
      const state = await this.state();
      expect(state.slotRect, `[${label}] expected a slot rect`).not.toBeNull();
      const slot = state.slotRect!;
      const viewport = await this.cssViewport();
      const frame = await this.capture(`${label}-generation${tag}`);
      // Read the report after the capture: the page paints a generation before its report reaches the server, so a
      // screen that is ahead of the server is retried until the report lands, while a stale screen never matches.
      const latest = this.server.lastReport(dappId);
      const colour = GENERATION_COLORS[(latest!.seq - 1) % GENERATION_COLORS.length]!;

      const offsetY = await measureVerticalOffsetCss(frame, slot, viewport, dapp.rgb);
      const marker = {
        x: slot.x,
        y: slot.y,
        width: GENERATION_MARKER_PX,
        height: GENERATION_MARKER_PX
      };
      const sample = await sampleRegion(frame, marker, viewport, colour, {
        tolerance: 70,
        insetPx: 12,
        offsetCss: { y: offsetY }
      });
      return { stats: sample, shot: frame, report: latest, expected: colour, ok: sample.matchFraction > 0.6 };
    });

    expect(
      stats.matchFraction,
      `[${label}] the dApp is showing a STALE frame. ${dappId} has reported ${report!.seq} layout(s), so its ` +
        `generation marker should be rgb(${expected.join(',')}), but the screen shows ${describeStats(stats)}. ` +
        `The webview was resized/re-shown without presenting the re-rendered content (${shot}).`
    ).toBeGreaterThan(0.6);
  }

  /**
   * Assert a region of the screen isn't blank — used for the peek tray, where
   * the "correct" pixels are a snapshot of a dApp rather than a known colour.
   * A tray of empty white cards is the failure this catches.
   */
  async expectRegionNotBlank(rect: Rect, label: string): Promise<void> {
    const { stats, shot } = await this.settleVisual(async tag => {
      const viewport = await this.cssViewport();
      const frame = await this.capture(`${label}${tag}`);
      const sample = await sampleRegion(frame, rect, viewport);
      return { stats: sample, shot: frame, ok: sample.blankFraction < 0.75 };
    });
    expect(stats.blankFraction, `[${label}] region is blank. ${describeStats(stats)} (${shot})`).toBeLessThan(0.75);
  }
}
