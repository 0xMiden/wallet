import * as fs from 'fs';
import * as path from 'path';

import { assertAptabaseContract, startAptabaseSink, type AptabaseSink, type SinkRequest } from './aptabase-sink';
import { APTABASE_APP_KEY, APTABASE_HOST, SINK_PORT } from './config';
import { HANDOFF_SELECTOR, PASSWORD, SEED_WORDS, importWalletToConsentPrompt } from './onboarding';
import { encodingVariantsOf } from '../../src/lib/telemetry/egress-guard';
import { ROUTE_DWELL_MS } from '../../src/lib/telemetry/use-route-dwell';
import { expect, test } from '../fixtures/extension';

/**
 * What the wallet actually sends to Aptabase when a user opts in to usage analytics.
 *
 * This exists because every other telemetry test is blind to the one thing that
 * matters most. The jest egress test asserts against a MOCKED transport with
 * synthetic fixtures, so it proves the serializer is well behaved and nothing
 * about the shipped service worker; and every e2e suite builds with no Aptabase
 * key, which makes usage analytics inert by construction and means none of them has
 * ever seen a single real request leave.
 *
 * Why this cannot live in an existing suite. The key and the host are baked in
 * at BUILD time by vite's `define`, so a suite that exercises egress needs a
 * differently-configured build and cannot share another job's artifact. And
 * `dismissTelemetryConsent` prevents usage analytics egress in other suites.
 * This suite accepts consent with Aptabase pointed at a local sink. Crash
 * reporting starts at launch independently of usage consent, so `SENTRY_DSN`
 * must be empty to keep crash reports from leaving the runner.
 *
 * Runs on pull requests that touch telemetry or this harness because it needs
 * its own extension build.
 */

test.describe.configure({ mode: 'serial' });

/** Quiet window for "nothing was sent". Generous: an absence is worth waiting on. */
const SILENCE_WINDOW_MS = 3_000;

let sink: AptabaseSink;

test.beforeAll(async () => {
  assertBuildIsTelemetryConfigured();
  // A fixed port, not an ephemeral one: the extension was built with this host
  // compiled into it, so the sink has to come up where the build already
  // expects. A collision is loud (`EADDRINUSE`) rather than a silent miss.
  sink = await startAptabaseSink(SINK_PORT);
});

/**
 * Prove the artifact under test was built with Aptabase pointed at the sink.
 *
 * Without this the first test is VACUOUS in the most dangerous way: "the wallet
 * sent no usage analytics before consent" is exactly what an unconfigured build
 * does, so a job that forgot the env would report the strongest guarantee in
 * this file as passing. Reading the key back out of the bundle also checks that
 * the build and this spec agree — they hold the constants separately, and a
 * mismatch would otherwise surface as a mysteriously silent wallet.
 *
 * Also asserts `SENTRY_DSN` did NOT get baked in. Crash reporting starts at
 * launch independently of usage consent; an empty DSN keeps crash reports from
 * leaving the runner, including before the usage prompt is shown.
 */
function assertBuildIsTelemetryConfigured(): void {
  const dist = process.env.EXTENSION_DIST ?? path.join(__dirname, '../../dist/chrome_unpacked');
  const haystack = readJsFiles(dist);
  if (haystack.length === 0) throw new Error(`No built extension JS found under ${dist}`);

  const joined = haystack.join('\n');
  if (!joined.includes(APTABASE_APP_KEY)) {
    throw new Error(
      `The extension at ${dist} was not built with APTABASE_APP_KEY=${APTABASE_APP_KEY}. ` +
        `Usage analytics are inert in this build, which would make the pre-consent silence assertion vacuous. ` +
        `Build with \`yarn build:chrome:telemetry\`.`
    );
  }
  if (!joined.includes(APTABASE_HOST)) {
    throw new Error(`The extension at ${dist} was not built with APTABASE_HOST=${APTABASE_HOST}.`);
  }
  // Any Sentry DSN is a live ingestion endpoint; matching the scheme rather than
  // a specific host so a non-sentry.io self-hosted relay cannot slip through.
  const dsn = /https:\/\/[0-9a-f]{16,}@[\w.-]+\/\d+/.exec(joined);
  if (dsn) {
    throw new Error(
      `The extension at ${dist} was built with a Sentry DSN (${dsn[0]}). Crash reporting starts at launch ` +
        `independently of usage consent, so this suite must only run against a build with SENTRY_DSN unset.`
    );
  }
}

function readJsFiles(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...readJsFiles(full));
    else if (entry.name.endsWith('.js')) out.push(fs.readFileSync(full, 'utf8'));
  }
  return out;
}

test.afterAll(async () => {
  await sink?.close();
});

test.describe('Usage analytics egress', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'Extension-only');

  test('sends no usage analytics before consent or after declining', async ({ extensionContext, extensionId }) => {
    const before = sink.requests.length;
    const page = await extensionContext.newPage();
    await page.goto(`chrome-extension://${extensionId}/fullpage.html`, { waitUntil: 'domcontentloaded' });

    // Everything up to and including the moment the prompt is on screen: app
    // boot, the `open` flow, a whole onboarding. Aptabase must stay silent while
    // usage consent is unset. Crash reports have a separate gate and this
    // build has no Sentry DSN.
    await importWalletToConsentPrompt(page);

    await sink.settle(SILENCE_WINDOW_MS);
    expect(describeRequests(sink.requests.slice(before))).toEqual([]);

    await page.locator('[data-testid="help-improve-wallet-decline"]').click();
    await expect(page.locator(HANDOFF_SELECTOR)).toBeVisible({ timeout: 30_000 });

    // A new `open` flow after declining must still send nothing to Aptabase.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#root > *', { timeout: 30_000 });
    await sink.settle(SILENCE_WINDOW_MS);
    expect(describeRequests(sink.requests.slice(before))).toEqual([]);
  });

  test('opts in, sends well-formed events, and leaks nothing from a real wallet', async ({
    extensionContext,
    extensionId
  }) => {
    const before = sink.requests.length;
    const page = await extensionContext.newPage();
    await page.goto(`chrome-extension://${extensionId}/fullpage.html`, { waitUntil: 'domcontentloaded' });

    await importWalletToConsentPrompt(page);
    await page.locator('[data-testid="help-improve-wallet-accept"]').click();
    await expect(page.locator(HANDOFF_SELECTOR)).toBeVisible({ timeout: 30_000 });

    await test.step('accepting does not retroactively send the onboarding it just finished', async () => {
      // The `import` flow ENDED before the prompt was shown, and the gate is
      // checked when an event is sent, so it was dropped rather than queued.
      // Worth pinning: it means opting in never backfills, and a reader
      // wondering why the obvious event is missing gets an answer here rather
      // than concluding telemetry is broken.
      await sink.settle(SILENCE_WINDOW_MS);
      expect(describeRequests(sink.requests.slice(before))).toEqual([]);
    });

    await test.step('a flow started after consent does reach the endpoint', async () => {
      // The point of the whole suite: proof that the SHIPPED service worker
      // POSTs, not merely that a mocked transport was called. A reload remounts
      // the app shell, which is one `open` flow — started and ended, so two
      // events, both entirely after consent.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#root > *', { timeout: 30_000 });
      await sink.waitForRequests(before + 2);
    });

    const received = () => sink.requests.slice(before);

    await test.step('every request satisfies the Aptabase contract', () => {
      for (const request of received()) assertAptabaseContract(request, APTABASE_APP_KEY);
    });

    await test.step('every envelope carries only allowlisted fields', () => {
      for (const request of received()) assertEnvelopeShape(request);
    });

    await test.step('no secret this wallet holds appears in any byte sent', async () => {
      // Stronger than the jest egress test, which scans synthetic fixtures.
      // These are the real values this profile is holding right now.
      const sentinels = [
        SEED_WORDS.join(' '),
        // Individually too: a leak that emits one word at a time is still a
        // leak, and a whole-phrase check would not see it.
        ...SEED_WORDS,
        PASSWORD
      ];
      // The seed and the password above are unconditional and are the values
      // that matter; the address is added when the UI will give it up. Kept
      // best-effort ON PURPOSE, so a change to the receive screen's markup
      // cannot fail a leak test over a selector — and it cannot quietly empty
      // the scan either, because the list is already non-empty without it.
      const address = await readAccountAddress(page, extensionId);
      if (address) sentinels.push(address);

      assertNoSentinels(received(), sentinels);
    });

    await test.step('a pane the user only passed through reports nothing', async () => {
      // The bug that made the first real build useless. TabLayout's home
      // carousel commits a route on every swipe release, so reaching Swap from
      // Overview crosses Send, Receive and Earn — and each crossing used to open
      // and close a flow. They were matched, plausible, sub-second, and
      // described nothing anybody did: a user who performed exactly one swap
      // reported an abandoned send and a completed receive-address share.
      //
      // Left as a duration filter on the reading side, correct numbers would
      // depend on remembering a caveat, so it is gated at the source instead.
      const beforeTransit = sink.requests.length;

      // Driven inside the page rather than with two `goto` calls: the window
      // has to be shorter than the dwell, and a round trip to the driver on a
      // loaded CI machine can spend the whole budget on its own. This keeps
      // what is being measured to the time the route actually reads `/send`.
      //
      // Through `pushState`, which is what the app's own `navigate` calls, and
      // which Woozie patches to announce itself. It has no `hashchange`
      // listener at all, so assigning `location.hash` only works via the
      // fragment change also firing `popstate` — which lands as a BACK
      // navigation and leans on a subtlety a reader would have to go and check.
      //
      // The pane is read back rather than assumed: "nothing was sent" would
      // pass just as well if the route never committed, which is the one way
      // this step could go quiet for the wrong reason.
      const visited = await page.evaluate(
        ms => {
          const go = (hash: string) => window.history.pushState(null, '', `${window.location.pathname}${hash}`);
          go('#/send');
          const reached = window.location.hash;
          return new Promise<string>(resolve => {
            setTimeout(() => {
              go('#/');
              resolve(reached);
            }, ms);
          });
        },
        Math.floor(ROUTE_DWELL_MS / 3)
      );

      expect(visited).toBe('#/send');
      await sink.settle(SILENCE_WINDOW_MS);
      // Only `send` events are ruled out. A visit that ended as the transit began (here Receive, from the step
      // before) is a real, qualified visit and arrives on schedule; the swiped-through pane must not report one.
      expect(
        describeRequests(sink.requests.slice(beforeTransit)).filter(line => /eventName\\?":\\?"send_/.test(line))
      ).toEqual([]);
    });

    await test.step('an abandoned multi-step flow reports the step it got to', async () => {
      // The funnel, end to end. Opening the send form and leaving it is an
      // abandoned `send`, and the whole reason `step` exists is that this event
      // has to say WHERE it was abandoned — without it, a user who bounced off
      // the first screen and one who reached the final review are the same row.
      const beforeSend = sink.requests.length;

      await page.goto(`chrome-extension://${extensionId}/fullpage.html#/send`, {
        waitUntil: 'domcontentloaded'
      });
      await page.waitForSelector('#root > *', { timeout: 30_000 });
      // Stay, unlike the transit above. This is the difference between a swipe
      // crossing the pane and a user who opened the send form.
      await page.waitForTimeout(ROUTE_DWELL_MS * 2);

      // Leaving the send form without a draft is what cancels the flow.
      await page.goto(`chrome-extension://${extensionId}/fullpage.html#/`, {
        waitUntil: 'domcontentloaded'
      });

      await page.goto(`chrome-extension://${extensionId}/fullpage.html#/settings`, {
        waitUntil: 'domcontentloaded'
      });
      await sink.settle(SILENCE_WINDOW_MS);

      // `body` is kept verbatim by the sink so the sentinel scan reads raw bytes;
      // parse it here rather than assuming a shape it does not have.
      const sendEnded = sink.requests
        .slice(beforeSend)
        .map(request => JSON.parse(request.body) as Record<string, unknown>)
        .filter(envelope => envelope.eventName === 'send_ended');

      expect(sendEnded).not.toEqual([]);
      // `select_recipient` is the first screen of the send flow. Asserting the
      // value, not merely the key's presence, so a `step` that shipped as
      // `undefined` or as a constant would fail here.
      for (const envelope of sendEnded) {
        expect((envelope.props as Record<string, unknown>).step).toBe('select_recipient');
      }
      const sendSteps = sink.requests
        .slice(beforeSend)
        .map(request => JSON.parse(request.body) as Record<string, unknown>)
        .filter(envelope => envelope.eventName === 'send_step');
      expect(sendSteps).not.toEqual([]);
      expect(sendSteps[0]?.props).toMatchObject({
        step: 'select_recipient',
        stepAction: 'leave',
        order: 1,
        complete: true
      });
    });

    await test.step('everything one run of the app did shares a session, and the flows inside it stay separate', async () => {
      // What a person reading the dashboard actually sees. Sending the per-flow
      // id as `sessionId` — the original design — made every session hold one
      // flow and last 0s, so a completed swap showed up as two unrelated rows
      // and the dashboard could not say a swap had happened at all.
      //
      // `received()` already IS this run: it starts at `before`, and the step
      // above proved nothing was sent between there and the reload. Every
      // navigation since has been hash-only, which Playwright treats as
      // same-document — so the module state holding the run id survived, and
      // inserting a real `page.reload()` anywhere above would break the
      // single-session assertion below in a way that looks like a product bug.
      const sinceReload = received().map(request => JSON.parse(request.body) as Record<string, unknown>);
      const propsOf = (envelope: Record<string, unknown>) => envelope.props as Record<string, unknown>;

      // One id across more than one KIND of flow — the assertion that fails if
      // anyone reverts `sessionId` to the flow id, since that could never group
      // an `open` with a `send`. Both are named rather than counted: a bare
      // "more than one kind" would be satisfied by any incidental extra flow
      // even after the two this step is about had stopped arriving.
      // Visits are left out: a document being replaced reports its last visit under its own run on pagehide,
      // so a visit may legitimately carry the run of the page that just went away.
      const sessions = new Set(
        sinceReload.filter(e => !String(e.eventName).endsWith('_visit')).map(envelope => String(envelope.sessionId))
      );
      const flowNames = [
        ...new Set(
          sinceReload
            .filter(e => !String(e.eventName).endsWith('_visit'))
            .map(envelope => String(envelope.eventName).replace(/_(started|ended|step)$/, ''))
        )
      ];
      expect(sessions.size).toBe(1);
      expect(flowNames).toEqual(expect.arrayContaining(['open', 'send']));

      // And inside that one session the flows are still individually legible,
      // because `flowId` pairs them. A single flow id spanning two flow names
      // would fuse unrelated journeys into one funnel entry.
      //
      // Flow events only. A settled operation has no `flowId` at all, so
      // including them would collapse every one of them under a single
      // `undefined` key and read as exactly the fusion this is checking for.
      const namesByFlowId = new Map<string, Set<string>>();
      for (const envelope of sinceReload.filter(e => !/_(settled|visit|discovery)$/.test(String(e.eventName)))) {
        const id = String(propsOf(envelope).flowId);
        const name = String(envelope.eventName).replace(/_(started|ended|step)$/, '');
        namesByFlowId.set(id, (namesByFlowId.get(id) ?? new Set()).add(name));
      }
      expect([...namesByFlowId].filter(([, names]) => names.size > 1)).toEqual([]);
      expect(namesByFlowId.size).toBeGreaterThan(1);
    });

    await test.step('any operation that did settle carries an outcome and no link back to a flow', async () => {
      // Not driven, and deliberately not. A settled operation is a transaction
      // reaching a terminal state, which needs a funded account and a live node;
      // forcing one here would mean either a fixture that transacts for real or
      // reaching into the bundle to call the reporter, and the second proves
      // nothing the unit tests do not already prove more directly.
      // `outcome-telemetry.integration.test.ts` covers the behaviour against the
      // real database, and `assertEnvelopeShape` above already holds every
      // settled event that DOES arrive — a connectivity outage during the run
      // will produce one — to the same contract as the flows.
      //
      // What is left worth asserting on a live wire is the shape, if any turned
      // up. Guarded rather than required, so this does not flake on a run where
      // the node stayed up — and annotated when nothing arrived, because a `for`
      // over an empty array is a green step that checked nothing, which is the
      // one thing worse than a red one.
      const settled = received()
        .map(request => JSON.parse(request.body) as Record<string, unknown>)
        .filter(envelope => String(envelope.eventName).endsWith('_settled'));

      test.info().annotations.push({
        type: 'settled-operations',
        description:
          settled.length === 0
            ? 'none arrived; this step asserted nothing (expected on a healthy run)'
            : `${settled.length} checked: ${[...new Set(settled.map(e => String(e.eventName)))].join(', ')}`
      });

      for (const envelope of settled) {
        const props = envelope.props as Record<string, unknown>;
        // An operation always knows how it turned out. It does not always know
        // how long it took, and that is by design rather than an omission: a row
        // reconciled when the user finally taps Retry has no honest interval, so
        // it sends none rather than a zero that would be averaged. Asserting a
        // number here would encode the opposite of the design and go red the
        // first time this spec reached a reconciliation.
        expect(['completed', 'errored']).toContain(props.result);
        expect(['number', 'undefined']).toContain(typeof props.durationMs);
        expect(props.flowId).toBeUndefined();
      }
    });

    await test.step('feature exposure, selections and visit sources reach the sink with closed labels', async () => {
      const sidePanel = await extensionContext.newPage();
      await sidePanel.setViewportSize({ width: 360, height: 640 });
      await sidePanel.bringToFront();
      await sidePanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/`, { waitUntil: 'domcontentloaded' });
      const send = sidePanel.locator('[data-home-actions="true"]').getByRole('tab', { name: 'Send', exact: true });
      const discovery = () =>
        received()
          .map(request => JSON.parse(request.body) as Record<string, unknown>)
          .filter(envelope => envelope.eventName === 'feature_discovery');

      await expect(send).toBeVisible();
      await expect.poll(discovery).toContainEqual(
        expect.objectContaining({
          props: expect.objectContaining({
            feature: 'send',
            entryPoint: 'home_actions',
            discoveryAction: 'exposed',
            surface: 'side_panel'
          })
        })
      );
      const beforeSelection = discovery().length;
      const beforeNavigation = sink.requests.length;
      await send.click();
      await expect(sidePanel).toHaveURL(/#\/send$/);
      await expect
        .poll(() => discovery().slice(beforeSelection))
        .toContainEqual(
          expect.objectContaining({
            props: expect.objectContaining({
              feature: 'send',
              entryPoint: 'home_actions',
              discoveryAction: 'selected',
              surface: 'side_panel'
            })
          })
        );

      const bottomHome = sidePanel.getByRole('navigation').getByRole('button', { name: 'Home', exact: true });
      await sidePanel.waitForTimeout(ROUTE_DWELL_MS * 2);
      await bottomHome.click();
      await expect(sidePanel).toHaveURL(/#\/$/);

      await sidePanel.waitForTimeout(ROUTE_DWELL_MS * 2);
      await sidePanel.evaluate(() => window.history.back());
      await expect(sidePanel).toHaveURL(/#\/send$/);

      await sidePanel.waitForTimeout(ROUTE_DWELL_MS * 2);
      await sidePanel.evaluate(() => window.history.pushState(null, '', '#/me'));
      await expect(sidePanel).toHaveURL(/#\/me$/);

      await sidePanel.waitForTimeout(ROUTE_DWELL_MS * 2);
      await bottomHome.click();
      await expect(sidePanel).toHaveURL(/#\/$/);

      const visitSources = () =>
        sink.requests
          .slice(beforeNavigation)
          .map(request => JSON.parse(request.body) as Record<string, unknown>)
          .filter(envelope => String(envelope.eventName).endsWith('_visit'))
          .map(envelope => envelope.props as Record<string, unknown>)
          .filter(props => props.surface === 'side_panel')
          .map(props => [props.screen, props.navSource]);

      await expect.poll(visitSources).toEqual(
        expect.arrayContaining([
          ['send', 'home_actions'],
          ['overview', 'bottom_nav'],
          ['send', 'back'],
          ['me', 'push']
        ])
      );

      await sidePanel.close();
      for (const request of received()) assertEnvelopeShape(request);
    });

    await test.step('withdrawing usage consent stops Aptabase egress', async () => {
      // Clicked through rather than deep-linked. `#/settings/general-settings`
      // renders the settings INDEX, not the tab — so a deep link looks like it
      // worked while leaving the toggle unmounted, and the test would fail on a
      // missing element rather than on anything about telemetry.
      await page.goto(`chrome-extension://${extensionId}/fullpage.html#/settings`, {
        waitUntil: 'domcontentloaded'
      });
      await page.locator('[data-testid="Settings/GeneralButton"]').click();

      const toggle = page.locator('[data-testid="General Settings/TelemetryToggle"]');
      await toggle.waitFor({ state: 'visible', timeout: 30_000 });
      await expect(toggle).toBeChecked();
      await toggle.uncheck();
      await expect(toggle).not.toBeChecked();

      // Drain the propagation window before marking, rather than asserting from
      // the click. A flow that was ALREADY OPEN when consent was withdrawn can
      // still report its cancellation: the event is built in the page when the
      // flow ends and gated in the background, which reads consent from a
      // mirrored write that is not ordered against an unrelated unmount. This
      // suite found that (a `send` flow, cancelled seconds later, arriving with
      // `result: cancelled`) and it is a real if narrow limitation — recorded in
      // `docs/telemetry-limitations.md`. What must hold, and is what is asserted
      // below, is that once withdrawal has landed Aptabase receives nothing further.
      await sink.settle(SILENCE_WINDOW_MS);
      const afterPropagation = sink.requests.length;

      // A full reload is one `open` flow, start to end — the same activity that
      // produced two events while consent was on. Silence here is the gate, and
      // could not be an accident of there being nothing to report.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#root > *', { timeout: 30_000 });
      await page.goto(`chrome-extension://${extensionId}/fullpage.html#/settings`, {
        waitUntil: 'domcontentloaded'
      });

      await sink.settle(SILENCE_WINDOW_MS);
      expect(describeRequests(sink.requests.slice(afterPropagation))).toEqual([]);
    });
  });
});

/**
 * The wallet's own address as the UI shows it, or `null` if it is not on offer.
 *
 * Returns the address only when it looks like one. A short or empty string
 * added to the sentinel list would match everything and turn the leak scan into
 * noise, or match nothing and quietly weaken it.
 */
async function readAccountAddress(page: import('@playwright/test').Page, extensionId: string): Promise<string | null> {
  try {
    await page.goto(`chrome-extension://${extensionId}/fullpage.html#/receive`, { waitUntil: 'domcontentloaded' });
    const text = await page
      .getByTestId('receive-page')
      .locator('[data-testid="account-address"], code')
      .first()
      .innerText({ timeout: 10_000 });
    const trimmed = text.trim();
    return trimmed.length >= 8 ? trimmed : null;
  } catch {
    return null;
  }
}

/** Renderable form of what arrived, so a failure names the payload. */
function describeRequests(requests: readonly SinkRequest[]): string[] {
  return requests.map(request => `${request.method} ${request.path} ${request.body}`);
}

/**
 * The envelope may contain these keys and no others.
 *
 * An allowlist rather than a denylist of known-bad fields: the failure mode
 * being guarded against is a NEW field appearing, which no denylist can
 * anticipate. Mirrors `buildEnvelope` in `src/lib/telemetry/aptabase.ts`.
 */
const ENVELOPE_KEYS = ['timestamp', 'sessionId', 'eventName', 'systemProps', 'props'];
const SYSTEM_PROPS_KEYS = ['isDebug', 'osName', 'appVersion', 'sdkVersion'];
const PROPS_KEYS = [
  'flowId',
  'result',
  'errorKind',
  'durationMs',
  'step',
  'stepAction',
  'screen',
  'navSource',
  'surface',
  'order',
  'complete',
  'feature',
  'entryPoint',
  'discoveryAction',
  'network'
];
const VISIT_SCREENS = [
  'overview',
  'send',
  'receive',
  'funding',
  'swap',
  'earn',
  'markets',
  'perps',
  'predictions',
  'explore',
  'activity',
  'me',
  'tx_status',
  'other'
];

function assertEnvelopeShape(request: SinkRequest): void {
  const envelope = JSON.parse(request.body) as Record<string, unknown>;

  expect(Object.keys(envelope).sort()).toEqual([...ENVELOPE_KEYS].sort());
  expect(Object.keys(envelope.systemProps as object).sort()).toEqual([...SYSTEM_PROPS_KEYS].sort());
  for (const key of Object.keys(envelope.props as object)) {
    expect(PROPS_KEYS).toContain(key);
  }

  // Every part comes from a closed literal union in `types.ts`, so anything
  // outside this shape means a free-form string reached the event name.
  expect(String(envelope.eventName)).toMatch(/^(?:[a-z_]+_(?:started|ended|settled|visit|step)|feature_discovery)$/);
  // The session id is an ephemeral per-run nanoid. Asserting its shape is what
  // keeps a persistent or device-derived identifier from being introduced
  // without a test noticing: anything derived from a device would not be 21
  // characters of nanoid.
  expect(String(envelope.sessionId)).toMatch(/^[A-Za-z0-9_-]{21}$/);

  // A flow carries a second nanoid pairing its two halves. A settled operation
  // has none, deliberately — pairing one to the flow that started it would mean
  // writing a telemetry id onto the durable transaction row. So the absence is
  // as much the assertion as the presence, and this fails if anyone adds that
  // link.
  //
  // Reduced to a word and compared against a word, rather than branching to a
  // different assertion: an `if` here would mean the settled contract is only
  // ever checked on a run where an operation happened to settle, and would go
  // quiet rather than red the day one stops being emitted at all.
  const flowId = (envelope.props as Record<string, unknown>).flowId;
  const shape =
    flowId === undefined ? 'absent' : /^[A-Za-z0-9_-]{21}$/.test(String(flowId)) ? 'nanoid' : `neither: ${flowId}`;

  const pairless = /_(settled|visit|discovery)$/.test(String(envelope.eventName));
  expect(shape).toBe(pairless ? 'absent' : 'nanoid');
  // Unconditional by construction: a non-visit event is checked against stand-ins, so the visit contract goes
  // quiet for no event kind.
  const isVisit = String(envelope.eventName).endsWith('_visit');
  const isDiscovery = envelope.eventName === 'feature_discovery';
  const visitProps = envelope.props as Record<string, unknown>;
  expect(VISIT_SCREENS).toContain(isVisit ? visitProps.screen : VISIT_SCREENS[0]);
  expect(isVisit ? visitProps.screen : 'x').toBe(isVisit ? String(envelope.eventName).replace(/_visit$/, '') : 'x');
  expect(['initial', 'push', 'back', 'replace', 'resume', 'bottom_nav', 'home_actions']).toContain(
    isVisit ? visitProps.navSource : 'initial'
  );
  expect(['popup', 'side_panel', 'full_page', 'app']).toContain(isVisit || isDiscovery ? visitProps.surface : 'popup');
  if (isDiscovery) assertFeatureDiscoveryProps(visitProps);
  if (String(envelope.eventName).endsWith('_step')) assertTaskStepProps(String(envelope.eventName), visitProps);
  // Holds either way: an absent flow id stringifies to something no 21-character
  // session id can equal, so this needs no branch of its own.
  expect(String(envelope.sessionId)).not.toBe(String(flowId));
}

function assertTaskStepProps(eventName: string, props: Record<string, unknown>): void {
  const stepsByEvent = {
    send_step: ['select_recipient', 'select_amount', 'select_route', 'review', 'submitting'],
    fund_step: ['connect_wallet', 'select_amount', 'select_route', 'review', 'submitting', 'status']
  };
  expect(Object.keys(stepsByEvent)).toContain(eventName);
  expect(Object.keys(props).sort()).toEqual([
    'complete',
    'durationMs',
    'flowId',
    'network',
    'order',
    'step',
    'stepAction'
  ]);
  expect(stepsByEvent[eventName as keyof typeof stepsByEvent]).toContain(props.step);
  expect(['continue', 'back', 'close', 'submit', 'retry', 'repeat', 'leave']).toContain(props.stepAction);
  expect(typeof props.order).toBe('number');
  expect(Number.isFinite(props.order) && (props.order as number) >= 1).toBe(true);
  expect(typeof props.durationMs).toBe('number');
  expect(Number.isFinite(props.durationMs) && (props.durationMs as number) >= 0).toBe(true);
  expect(typeof props.complete).toBe('boolean');
}

function assertFeatureDiscoveryProps(visitProps: Record<string, unknown>): void {
  const featuresByEntry = {
    bottom_nav: ['overview', 'markets', 'perps', 'predictions', 'explore', 'me'],
    home_actions: ['overview', 'send', 'receive', 'earn', 'swap', 'activity'],
    receive_tile: ['funding']
  };
  expect(Object.keys(visitProps).sort()).toEqual(['discoveryAction', 'entryPoint', 'feature', 'network', 'surface']);
  expect(Object.keys(featuresByEntry)).toContain(visitProps.entryPoint);
  expect(featuresByEntry[visitProps.entryPoint as keyof typeof featuresByEntry]).toContain(visitProps.feature);
  expect(['exposed', 'selected']).toContain(visitProps.discoveryAction);
}

function assertNoSentinels(requests: readonly SinkRequest[], sentinels: readonly string[]): void {
  const haystacks = requests.flatMap(request => [
    request.body,
    request.path,
    ...Object.values(request.headers).map(value => (Array.isArray(value) ? value.join(',') : String(value ?? '')))
  ]);

  const leaks: string[] = [];
  for (const sentinel of sentinels) {
    for (const variant of encodingVariantsOf(sentinel)) {
      const hit = haystacks.find(haystack => haystack.includes(variant));
      if (hit !== undefined) {
        leaks.push(`${JSON.stringify(sentinel)} (as ${JSON.stringify(variant)}) appears in: ${hit}`);
      }
    }
  }
  expect(leaks).toEqual([]);
}
