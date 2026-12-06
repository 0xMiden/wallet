import { chromium, expect, test } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { acknowledgeNetworkNotice } from '../e2e/helpers/network-notice';
import { passImportConfirmation } from '../e2e/helpers/onboarding-confirmation';
import { dismissTelemetryConsent } from '../e2e/helpers/telemetry-consent';

const nativeMacAction = process.env.TOOLBAR_MACOS_ACTION;

for (const theme of ['light', 'dark'] as const) {
  test(`native toolbar click toggles sidebar after full-page onboarding (${theme})`, async ({}, testInfo) => {
    const root = mkdtempSync(join(tmpdir(), 'bread-toolbar-'));
    const extension = join(root, 'extension');
    cpSync(resolve('dist/chrome_unpacked'), extension, { recursive: true });
    const manifestPath = join(extension, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    expect(manifest.action.default_popup).toBeUndefined();
    const sidebarHtml = join(extension, 'sidepanel.html');
    const sidebarSource = readFileSync(sidebarHtml, 'utf8');
    expect(sidebarSource).toContain('<div id="root"');
    const cacheScript = '<script src="/sidebar-cache-start.js"></script>';
    expect(sidebarSource).toContain(cacheScript);
    expect(sidebarSource).toContain('<link rel="preload" href="/static/styles/main.css" as="style">');
    expect(sidebarSource).toMatch(/<link\b[^>]*rel="stylesheet"[^>]*href="\/static\/styles\/main\.css"/);
    expect(sidebarSource.indexOf(cacheScript)).toBeLessThan(sidebarSource.indexOf('<script src="/globals.js"'));
    const instrumentedSidebarSource = sidebarSource
      .replace('<html', '<html data-sidebar-startup-probe')
      .replace('</body>', '<script defer src="toolbar-probe.js"></script></body>');
    writeFileSync(sidebarHtml, instrumentedSidebarSource);
    cpSync(resolve('playwright/toolbar/toolbar-probe.js'), join(extension, 'toolbar-probe.js'));
    const profile = join(root, 'profile');
    const launch = () =>
      chromium.launchPersistentContext(profile, {
        headless: false,
        chromiumSandbox: true,
        executablePath: nativeMacAction
          ? '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
          : undefined,
        colorScheme: theme,
        viewport: null,
        args: [
          `--disable-extensions-except=${extension}`,
          `--load-extension=${extension}`,
          '--window-size=1400,1000',
          ...(nativeMacAction ? [] : ['--force-renderer-accessibility']),
          '--remote-debugging-port=0'
        ],
        ignoreDefaultArgs: [
          '--disable-extensions',
          '--disable-background-timer-throttling',
          '--disable-backgrounding-occluded-windows',
          '--disable-renderer-backgrounding'
        ]
      });
    let context = await launch();
    const captureDesktop = (path: string) => {
      if (nativeMacAction) {
        execFileSync('screencapture', ['-x', path]);
        execFileSync('sips', ['-Z', '1800', path]);
      } else {
        execFileSync('import', ['-window', 'root', path]);
        execFileSync('convert', [path, '-resize', '1800x1800>', path]);
      }
    };
    const capture = async (name: string) => {
      await new Promise(resolve =>
        setTimeout(resolve, name.includes('onboarding') || name.includes('closed') ? 250 : 7000)
      );
      const path = testInfo.outputPath(`${theme}-${name}.png`);
      captureDesktop(path);
      await testInfo.attach(name, { path, contentType: 'image/png' });
    };
    type SidebarState = {
      at: number;
      cachedHome: boolean;
      fullHome: boolean;
      viewport: number;
      layout: Record<string, number[]> | null;
      account: string | null;
      balance: string | null;
      hidden: boolean;
      rootFallback: boolean;
      routeFallback: boolean;
      rootEmpty: boolean;
      documentBackground: string;
      bodyBackground: string | null;
      unlock: boolean;
      wallet: boolean;
    };
    type SidebarTiming = {
      navigation?: { responseEnd: number; domContentLoadedEventEnd: number; loadEventEnd: number };
      paints: { name: string; startTime: number }[];
      marks: { name: string; startTime: number }[];
      resources: { type: string; startTime: number; responseEnd: number }[];
    };
    type SidebarSummary = {
      timeOrigin: number;
      current: SidebarState;
      frames: SidebarState[];
      timing: SidebarTiming;
      homeCss?: { css: string; stylesheet: string };
    };
    const updateFixtureSettings = () =>
      new Promise<void>((resolveUpdate, rejectUpdate) => {
        const port = chrome.runtime.connect({ name: 'INTERCOM' });
        const finish = (error?: Error) => {
          clearTimeout(timeout);
          port.disconnect();
          if (error) rejectUpdate(error);
          else resolveUpdate();
        };
        const timeout = window.setTimeout(() => finish(new Error('Wallet fixture update timed out')), 5000);
        port.onMessage.addListener(message => {
          if (message?.reqId !== 1) return;
          if (message.data?.type === 'UPDATE_SETTINGS_RESPONSE') finish();
          else finish(new Error('Wallet fixture update was refused'));
        });
        port.postMessage({
          type: 'INTERCOM_REQUEST',
          reqId: 1,
          data: { type: 'UPDATE_SETTINGS_REQUEST', settings: {} }
        });
      });

    const refreshMountedHome = async () => {
      const network = document.documentElement.dataset.network;
      if (!network) throw new Error('Sidebar network unavailable');
      const derivationKey = `bridge_config_derived_v2:${network}`;
      const stored: unknown = (await chrome.storage.local.get(derivationKey))[derivationKey];
      if (!stored || typeof stored !== 'object' || !('derivedAt' in stored) || typeof stored.derivedAt !== 'number') {
        throw new Error('Current bridge configuration derivation unavailable');
      }
      const derivation = { ...stored, derivedAt: Math.max(Date.now(), stored.derivedAt + 1) };
      const isHome = (message: unknown) =>
        Boolean(message && typeof message === 'object' && 'accountId' in message && 'visual' in message);

      await new Promise<void>((done, reject) => {
        const reader = chrome.runtime.connect({ name: 'sidebar-home-read' });
        let writing = false;
        let committed = false;
        let invalidated = false;
        const finish = (error?: unknown) => {
          clearTimeout(timeout);
          reader.disconnect();
          if (error) reject(error);
          else done();
        };
        const timeout = window.setTimeout(() => finish(new Error('Mounted Home was not invalidated')), 3000);
        reader.onMessage.addListener(message => {
          if (!writing && isHome(message)) {
            writing = true;
            void chrome.storage.local.set({ [derivationKey]: derivation }).then(() => {
              committed = true;
              if (invalidated) finish();
            }, finish);
          } else if (writing && message === null) {
            invalidated = true;
            if (committed) finish();
          }
        });
      });

      const deadline = performance.now() + 3000;
      while (performance.now() < deadline) {
        const refilled = await new Promise<boolean>(done => {
          const reader = chrome.runtime.connect({ name: 'sidebar-home-read' });
          const finish = (home: boolean) => {
            clearTimeout(timeout);
            reader.disconnect();
            done(home);
          };
          const timeout = window.setTimeout(() => finish(false), 200);
          reader.onMessage.addListener(message => {
            if (message === null || isHome(message)) finish(isHome(message));
          });
        });
        if (refilled) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error('The mounted sidebar did not republish Home after the configuration refresh');
    };

    const sidebarSnapshot = async ({
      captureCss = false,
      captureNativeTiming = false,
      beforeSnapshot
    }: { captureCss?: boolean; captureNativeTiming?: boolean; beforeSnapshot?: () => Promise<void> } = {}) => {
      const port = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets: unknown = await response.json();
      if (!Array.isArray(targets)) throw new Error('Chrome target inventory unavailable');
      const target = targets.find(item => typeof item?.url === 'string' && item.url.includes('/sidepanel.html'));
      if (!target) return { present: false };
      if (typeof target.webSocketDebuggerUrl !== 'string') throw new Error('Sidebar debugging endpoint unavailable');
      const summaryExpression = `window.__sidebarReopenProbe?.read(${captureCss}) ?? null`;
      const nativeTimingExpression = `({
        timeOrigin: performance.timeOrigin,
        navigation: performance.getEntriesByType('navigation')[0]?.toJSON(),
        paints: performance.getEntriesByType('paint').map(entry => entry.toJSON()),
        longFrames: (() => {
          const type = 'long-animation-frame';
          if (!PerformanceObserver.supportedEntryTypes.includes(type)) return [];
          const observer = new PerformanceObserver(() => {});
          observer.observe({ type, buffered: true });
          const entries = observer.takeRecords().map(entry => entry.toJSON());
          observer.disconnect();
          return entries;
        })(),
        marks: performance.getEntriesByType('mark')
          .filter(entry => entry.name.startsWith('sidebar-startup:'))
          .map(entry => ({ name: entry.name, startTime: entry.startTime })),
        resources: performance.getEntriesByType('resource').map(entry => ({
          path: new URL(entry.name).pathname,
          startTime: entry.startTime,
          responseEnd: entry.responseEnd
        }))
      })`;
      const snapshotExpression = `({
        summary: ${summaryExpression},
        nativeTiming: ${captureNativeTiming ? nativeTimingExpression : 'undefined'}
      })`;
      const snapshot = await new Promise<{ summary?: SidebarSummary | null; nativeTiming?: unknown }>((resolveSnapshot, reject) => {
        const connection = new WebSocket(target.webSocketDebuggerUrl);
        const close = () => {
          clearTimeout(timeout);
          connection.close();
        };
        const timeout = setTimeout(() => {
          close();
          reject(new Error('Sidebar snapshot timed out'));
        }, beforeSnapshot ? 7500 : 5000);
        connection.addEventListener('open', () =>
          connection.send(
            JSON.stringify({
              id: 1,
              method: 'Runtime.evaluate',
              params: {
                expression: beforeSnapshot
                  ? `(${beforeSnapshot.toString()})().then(() => ${snapshotExpression})`
                  : snapshotExpression,
                awaitPromise: Boolean(beforeSnapshot),
                returnByValue: true
              }
            })
          )
        );
        connection.addEventListener('message', event => {
          const message = JSON.parse(String(event.data));
          if (message.id !== 1) return;
          close();
          if (message.error || message.result?.exceptionDetails) {
            reject(new Error('Sidebar evaluation failed'));
            return;
          }
          resolveSnapshot(message.result?.result?.value ?? {});
        });
        connection.addEventListener('error', () => {
          close();
          reject(new Error('Sidebar debugging connection failed'));
        });
      });
      return {
        present: true,
        targetId: target.id,
        summary: snapshot.summary ?? undefined,
        nativeTiming: snapshot.nativeTiming
      };
    };
    const persistDiagnostic = async (name: string, value: unknown) => {
      const path = testInfo.outputPath(`${theme}-${name}.json`);
      writeFileSync(path, JSON.stringify(value, null, 2));
      await testInfo.attach(name, { path, contentType: 'application/json' });
    };
    const captureEarlyReopen = async (name: string) => {
      const samples = [];
      for (let frame = 0; frame < 8; frame++) {
        samples.push({ frame, snapshot: await sidebarSnapshot() });
        const path = testInfo.outputPath(`${theme}-${name}-frame-${frame}.png`);
        captureDesktop(path);
        await testInfo.attach(`${name}-frame-${frame}`, { path, contentType: 'image/png' });
      }
      await persistDiagnostic(`${name}-diagnostics`, samples);
    };
    const verifyWarmReopen = async (clickedAt: number, settled: SidebarState, name = 'warm') => {
      let frames: SidebarState[] = [];
      let timeOrigin: number | undefined;
      let timing: SidebarTiming | undefined;
      try {
        await expect
          .poll(
            async () => {
              const { summary } = await sidebarSnapshot();
              if (!summary) return false;
              timeOrigin = summary.timeOrigin;
              timing = summary.timing;
              frames = summary.frames.filter(frame => !frame.hidden && summary.timeOrigin + frame.at >= clickedAt);
              return (
                !summary.current.hidden &&
                summary.current.fullHome &&
                !summary.current.cachedHome &&
                frames.length >= 3 &&
                frames.slice(-3).every(frame => frame.fullHome && !frame.cachedHome)
              );
            },
            { message: 'warm reopen settles on the complete interactive Home layout' }
          )
          .toBe(true);
      } finally {
        const elapsed = (frame: SidebarState | undefined) =>
          timeOrigin !== undefined && frame ? timeOrigin + frame.at - clickedAt : null;
        await persistDiagnostic(`${name}-reopen-regression`, {
          timeOrigin,
          firstFrameMs: elapsed(frames[0]),
          firstAppFrameMs: elapsed(frames.find(frame => !frame.rootEmpty)),
          firstWalletFrameMs: elapsed(frames.find(frame => frame.wallet)),
          firstCachedFrameMs: elapsed(frames.find(frame => frame.cachedHome)),
          firstFullHomeFrameMs: elapsed(frames.find(frame => frame.fullHome)),
          firstLiveHomeFrameMs: elapsed(frames.find(frame => frame.fullHome && !frame.cachedHome)),
          timing,
          frames
        });
      }
      const firstAppFrame = frames.findIndex(frame => !frame.rootEmpty);
      expect(firstAppFrame, 'warm reopen records visible app content').toBeGreaterThanOrEqual(0);
      expect(
        frames.filter(frame => frame.rootFallback || frame.routeFallback),
        'warm reopen keeps wallet content visible without a loading spinner'
      ).toEqual([]);
      expect(
        frames.slice(firstAppFrame).filter(frame => !frame.wallet),
        'warm reopen keeps wallet content visible from the first rendered app frame'
      ).toEqual([]);
      expect.soft(frames[firstAppFrame], 'first Home frame includes the full layout, settled account and balance').toMatchObject({
        account: settled.account,
        balance: settled.balance,
        fullHome: true
      });
      const live = frames.find(frame => frame.fullHome && !frame.cachedHome);
      const cached = frames.find(frame => frame.cachedHome && frame.fullHome && frame.viewport === live?.viewport);
      expect.soft(cached?.layout, 'cached and live Home use the same full layout at equal viewport widths').toBeTruthy();
      if (cached?.layout && live?.layout) {
        expect.soft(Object.keys(cached.layout).sort()).toEqual(Object.keys(live.layout).sort());
        for (const [region, liveBounds] of Object.entries(live.layout)) {
          const cachedBounds = cached.layout[region];
          expect.soft(
            cachedBounds ? Math.max(...liveBounds.map((value, index) => Math.abs(value - cachedBounds[index]))) : Infinity,
            `${region} stays in place when live Home takes over`
          ).toBeLessThanOrEqual(1);
        }
      }
      const expectedBackground = theme === 'dark' ? 'rgb(25, 25, 25)' : 'rgb(255, 255, 255)';
      expect(frames[0]?.documentBackground, 'the first observed wallet document matches the selected theme').toBe(
        expectedBackground
      );
      const documentFrames = frames.filter(frame => frame.bodyBackground !== null);
      expect(
        [...new Set(documentFrames.map(frame => frame.bodyBackground))],
        'warm reopen paints the chosen theme throughout document startup'
      ).toEqual([expectedBackground]);
    };
    const activate = () => {
      if (nativeMacAction) {
        const clickedAt = Date.now();
        execFileSync(nativeMacAction, ['click'], { timeout: 10000 });
        return clickedAt;
      }
      const value: unknown = JSON.parse(
        execFileSync('/usr/bin/python3', [resolve('playwright/toolbar/native-bread-button.py')], {
          timeout: 15000
        }).toString()
      );
      if (!Array.isArray(value) || value.length !== 2 || !value.every(item => Number.isInteger(item)))
        throw new Error('Native toolbar bounds invalid');
      const clickedAt = Date.now();
      execFileSync('xdotool', ['mousemove', String(value[0]), String(value[1]), 'click', '1'], {
        timeout: 10000
      });
      return clickedAt;
    };
    try {
      let worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
      const observePanel = () =>
        worker.evaluate(() => {
          const state = { open: false, opened: 0, closed: 0, openedAt: 0 };
          Reflect.set(globalThis, '__toolbarPanelObservation', state);
          const events = [
            { name: 'onOpened', open: true },
            { name: 'onClosed', open: false }
          ];
          for (const { name, open } of events) {
            const event: unknown = Reflect.get(chrome.sidePanel, name);
            if (
              !event ||
              typeof event !== 'object' ||
              !('addListener' in event) ||
              typeof event.addListener !== 'function'
            )
              throw new Error('Native panel event unavailable');
            event.addListener(() => {
              state.open = open;
              if (open) {
                state.opened++;
                state.openedAt = Date.now();
              } else state.closed++;
            });
          }
        });
      const panelCount = () =>
        worker.evaluate(() => {
          const state: unknown = Reflect.get(globalThis, '__toolbarPanelObservation');
          return state && typeof state === 'object' && 'open' in state && state.open === true ? 1 : 0;
        });
      await observePanel();
      await expect
        .poll(() => context.pages().some(p => p.url().includes('/fullpage.html')), { timeout: 30000 })
        .toBe(true);
      let page = context.pages().find(p => p.url().includes('/fullpage.html'))!;
      await page.waitForSelector('[data-testid="onboarding-welcome"]', { timeout: 45000 });
      expect(context.pages().filter(p => p.url().includes('/fullpage.html'))).toHaveLength(1);
      await page.evaluate(value => {
        localStorage.setItem('theme_setting', value);
        localStorage.setItem('popup_mode', 'false');
      }, theme);
      await page.reload();
      await page.waitForSelector('[data-testid="onboarding-welcome"]');
      await page.bringToFront();
      await capture('fresh-install-fullpage-onboarding');
      const extensionId = new URL(worker.url()).host;
      await context.close();
      const preferencesPath = join(profile, 'Default', 'Preferences');
      const preferences = JSON.parse(readFileSync(preferencesPath, 'utf8'));
      preferences.extensions ??= {};
      preferences.extensions.pinned_extensions = [extensionId];
      writeFileSync(preferencesPath, JSON.stringify(preferences));
      context = await launch();
      worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
      await observePanel();
      activate();
      await expect
        .poll(() => context.pages().some(p => p.url().includes('/fullpage.html')), { timeout: 30000 })
        .toBe(true);
      page = context.pages().find(p => p.url().includes('/fullpage.html'))!;
      await page.waitForSelector('[data-testid="onboarding-welcome"]');
      await capture('fullpage-onboarding');
      activate();
      await expect
        .poll(() =>
          worker.evaluate(() => {
            const state: unknown = Reflect.get(globalThis, '__toolbarPanelObservation');
            return (
              state &&
              typeof state === 'object' &&
              'opened' in state &&
              'closed' in state &&
              typeof state.opened === 'number' &&
              typeof state.closed === 'number' &&
              state.opened > 0 &&
              state.closed > 0
            );
          })
        )
        .toBe(true);
      await expect.poll(panelCount).toBe(0);
      await expect(page.getByTestId('onboarding-welcome')).toBeVisible();
      await capture('interrupted-onboarding-returned-to-fullpage');
      await page.locator('#import-link').click();
      await acknowledgeNetworkNotice(page, 15000);
      await page.getByTestId('import-type-seed-phrase').click();
      const words =
        'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'.split(' ');
      for (const [index, word] of words.entries()) await page.locator(`#seed-phrase-input-${index}`).fill(word);
      await page.getByRole('button', { name: /continue/i }).click();
      await page.locator('input[placeholder="Enter password"]').fill('FixturePassword123!');
      await page.locator('input[placeholder="Enter password again"]').fill('FixturePassword123!');
      await page.getByRole('button', { name: /continue/i }).click();
      await page.getByText(/import public account/i).click();
      await page.getByTestId('reused-phrase-acknowledge').click();
      await page.getByRole('button', { name: /continue/i }).click();
      await passImportConfirmation(page, 45000);
      await dismissTelemetryConsent(page, { nextSurface: '[data-testid="finish-side-panel"]', timeoutMs: 45000 });
      await page
        .getByTestId('finish-side-panel')
        .getByRole('button', { name: /open wallet/i })
        .click();
      await expect.poll(panelCount).toBe(1);
      await capture('ready-sidebar');
      await persistDiagnostic('ready-sidebar-diagnostic', await sidebarSnapshot());
      activate();
      await expect.poll(panelCount).toBe(0);
      await capture('native-action-closed');
      await persistDiagnostic('closed-sidebar-diagnostic', await sidebarSnapshot());
      activate();
      await captureEarlyReopen('initial-reopen');
      await expect.poll(panelCount).toBe(1);
      await capture('native-action-reopened');
      const readySidebar = await sidebarSnapshot();
      await persistDiagnostic('settled-warm-sidebar', readySidebar);
      expect(readySidebar).toMatchObject({
        present: true,
        summary: { current: { hidden: false, rootFallback: false, rootEmpty: false, wallet: true } }
      });
      const settled = readySidebar.summary!.current;
      expect(settled.account, 'settled Home has the account address').toBeTruthy();
      expect(settled.balance, 'settled Home has a real balance').toMatch(/\d.*USD/);
      await persistDiagnostic(
        'fullpage-wallet-motion',
        await Promise.all(
          context.pages().filter(item => !item.isClosed() && item.url().includes('/fullpage.html')).map(item =>
            item.evaluate(() => ({
              visible: !document.hidden,
              decorativeAnimation: Boolean(document.querySelector('.command-ai-wave'))
            }))
          )
        )
      );
      await test.step('update the wallet before recording its warm reopen', async () => {
        expect((await sidebarSnapshot({ beforeSnapshot: updateFixtureSettings })).present).toBe(true);
      });
      const captureStartupMarks = process.env.TOOLBAR_NATIVE_TIMING_MARKS === 'true' && testInfo.repeatEachIndex !== 2;
      await test.step('open the packaged sidebar before starting capture', async () => {
        activate();
        await expect.poll(panelCount).toBe(0);
        writeFileSync(
          sidebarHtml,
          captureStartupMarks ? sidebarSource.replace('<html', '<html data-sidebar-startup-probe') : sidebarSource
        );
        activate();
        await expect.poll(panelCount).toBe(1);
        await expect.poll(sidebarSnapshot).toMatchObject({ present: true, summary: undefined });
        await expect
          .poll(() => sidebarSnapshot({
            beforeSnapshot: () => new Promise<void>(resolve => {
              const check = () => {
                const balance = document.querySelector('#root [data-testid="balance-card-currency"]');
                if (
                  balance?.checkVisibility() &&
                  performance.getEntriesByName('first-contentful-paint', 'paint').length
                ) {
                  resolve();
                } else {
                  requestAnimationFrame(check);
                }
              };
              check();
            })
          }), { message: 'live Home painted before the recorder starts' })
          .toMatchObject({ present: true, summary: undefined });
      });
      await test.step('record the warm native sidebar close and reopen', async () => {
        const captureArgs = () => {
          if (nativeMacAction) return ['-f', 'avfoundation', '-framerate', '60', '-i', 'Capture screen 0:none'];
          const display = process.env.DISPLAY;
          if (!display) throw new Error('Native toolbar recording requires the isolated X11 display');
          const dimensions = execFileSync('xdotool', ['getdisplaygeometry'], { encoding: 'utf8' })
            .trim().split(/\s+/).join('x');
          return ['-f', 'x11grab', '-framerate', '60', '-video_size', dimensions, '-i', display];
        };
        const videoPath = testInfo.outputPath(`${theme}-warm-native-sidebar.mp4`);
        const rawDirectory = nativeMacAction
          ? mkdtempSync(join(tmpdir(), 'sidebar-raw-'))
          : undefined;
        const rawVideo = rawDirectory ? join(rawDirectory, 'capture.nut') : undefined;
        const encodeVideo = [
          '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', '-pix_fmt', 'yuv420p',
          ...(nativeMacAction ? ['-fps_mode', 'passthrough'] : []),
          '-movflags', '+faststart', videoPath
        ];
        const recorder = spawn('ffmpeg', [
          '-loglevel',
          'error',
          '-progress',
          'pipe:1',
          '-stats_period',
          '0.1',
          ...captureArgs(),
          '-t',
          '30',
          ...(rawVideo ? ['-fs', '2147483648', '-c:v', 'copy', '-f', 'nut', rawVideo] : encodeVideo)
        ]);
        let progress = '';
        let errors = '';
        recorder.stdout.on('data', data => (progress += String(data)));
        recorder.stderr.on('data', data => (errors += String(data)));
        recorder.on('error', error => (errors += error.message));
        recorder.stdin.on('error', error => (errors += error.message));
        const exited = new Promise<number | null>(resolveExit => recorder.once('close', resolveExit));
        try {
          await expect.poll(() => /frame=[1-9]\d*/.test(progress), { message: 'native recording started' }).toBe(true);
          activate();
          await expect.poll(panelCount).toBe(0);
          await persistDiagnostic('warm-sidebar-closed', await sidebarSnapshot());
          await new Promise(resolve => setTimeout(resolve, 500));
          const trace =
            captureStartupMarks && testInfo.repeatEachIndex === 1
              ? (await context.browser()?.newBrowserCDPSession()) ?? (await context.newCDPSession(context.pages()[0]))
              : undefined;
          const events: unknown[] = [];
          if (trace) {
            trace.on('Tracing.dataCollected', event => {
              for (const item of event.value) events.push(item);
            });
            await trace.send('Tracing.start', {
              transferMode: 'ReportEvents',
              traceConfig: {
                recordMode: 'recordUntilFull',
                includedCategories: ['blink.user_timing', 'loading', 'devtools.timeline', 'renderer.scheduler', 'cc', 'viz']
              }
            });
          }
          const clickedAt = activate();
          await new Promise(resolve => setTimeout(resolve, 1200));
          if (trace) {
            const traceComplete = new Promise<void>(resolveTrace => trace.once('Tracing.tracingComplete', () => resolveTrace()));
            await trace.send('Tracing.end');
            await traceComplete;
            await trace.detach();
            expect(events.length, 'native trace captured events').toBeGreaterThan(0);
            await persistDiagnostic('recorded-reopen-chrome-trace', { clickedAt, events });
          }
          const { present, summary, nativeTiming } = await sidebarSnapshot({ captureNativeTiming: true });
          expect(present, 'the toolbar opened the packaged sidebar').toBe(true);
          expect(summary, 'the measured sidebar did not load the DOM probe').toBeUndefined();
          expect(nativeTiming, 'read native timings after the measured reopen').toBeDefined();
          const openedAt = await worker.evaluate(() => Reflect.get(globalThis, '__toolbarPanelObservation')?.openedAt);
          expect(openedAt, 'the native reopen records a new browser event').toBeGreaterThanOrEqual(clickedAt);
          await persistDiagnostic('warm-native-timing', { clickedAt, openedAt, captureStartupMarks, nativeTiming });
        } finally {
          if (recorder.exitCode === null && recorder.signalCode === null) {
            await new Promise(resolve => setTimeout(resolve, 1000));
            recorder.stdin.end('q');
          }
          try {
            expect(await exited, errors || 'native recording finalized').toBe(0);
            if (rawVideo) {
              execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', rawVideo, ...encodeVideo], { timeout: 30000 });
            }
          } finally {
            writeFileSync(sidebarHtml, instrumentedSidebarSource);
            if (rawDirectory) rmSync(rawDirectory, { recursive: true, force: true });
          }
          await testInfo.attach('warm-native-sidebar', { path: videoPath, contentType: 'video/mp4' });
        }
        const analyzer = nativeMacAction ? 'native-sidebar-macos-frames.py' : 'native-sidebar-frames.py';
        const compositor: {
          firstOpenFrame: number;
          firstContentFrame: number;
          blankFrames: number[];
          estimatedBlankMs?: number;
          firstDocumentBackground: { frame: number; x: number; y: number; rgb: [number, number, number] };
        } = JSON.parse(
          execFileSync('/usr/bin/python3', [resolve('playwright/toolbar', analyzer), videoPath], {
            encoding: 'utf8',
            timeout: 15000
          })
        );
        await persistDiagnostic('warm-native-compositor', compositor);
        const expectedChannel = theme === 'dark' ? 25 : 255;
        const background = compositor.firstDocumentBackground;
        expect.soft(
          Math.max(...background.rgb.map(channel => Math.abs(channel - expectedChannel))),
          `earliest identifiable wallet document uses the selected theme (frame ${background.frame})`
        ).toBeLessThanOrEqual(12);
        const macFrameLimit = 7;
        if (nativeMacAction) {
          expect.soft(compositor.estimatedBlankMs, 'macOS recording provides presentation timestamps').toBeDefined();
          expect.soft(compositor.estimatedBlankMs!, 'macOS blank time fits the theme budget at 60 Hz')
            .toBeLessThanOrEqual(Math.ceil(macFrameLimit * 100000 / 60) / 100);
        }
        expect.soft(
          compositor.firstContentFrame - compositor.firstOpenFrame,
          'native sidebar paints within the measured frame budget'
        ).toBeLessThanOrEqual(7);
        expect.soft(
          compositor.blankFrames.filter(frame => frame >= compositor.firstContentFrame),
          'native sidebar has no blank frames after its first wallet paint'
        ).toEqual([]);
      });
      await capture('settled-warm-reopen');
      await test.step('reopens cached Home after a configuration refresh while mounted', async () => {
        expect((await sidebarSnapshot({ beforeSnapshot: refreshMountedHome })).present).toBe(true);
        activate();
        await expect.poll(panelCount).toBe(0);
        const clickedAt = activate();
        await expect.poll(panelCount).toBe(1);
        await verifyWarmReopen(clickedAt, settled, 'after-config-refresh');
      });
      await test.step('keeps the cached wallet visible during delayed background state', async () => {
        activate();
        await expect.poll(panelCount).toBe(0);
        await worker.evaluate(() => chrome.sidePanel.setOptions({ path: 'sidepanel.html?toolbar-delayed-refresh' }));
        await test.step('save unchanged wallet settings while Home is closed', async () => {
          const file = 'toolbar-settings-driver.html';
          writeFileSync(join(extension, file), '<!doctype html><title>Wallet settings fixture</title>');
          const driver = await context.newPage();
          try {
            await driver.goto(new URL(file, worker.url()).href);
            await driver.evaluate(updateFixtureSettings);
          } finally {
            await driver.close();
          }
          await expect.poll(panelCount).toBe(0);
        });
        const clickedAt = activate();
        await expect.poll(panelCount).toBe(1);
        await verifyWarmReopen(clickedAt, settled, 'delayed-refresh');
        const { summary } = await sidebarSnapshot();
        const marks = summary?.timing.marks ?? [];
        const held = marks.find(mark => mark.name === 'sidebar-startup:toolbar-state-held');
        const forwarded = marks.find(mark => mark.name === 'sidebar-startup:toolbar-state-forwarded');
        const received = marks.find(mark => mark.name === 'sidebar-startup:toolbar-state-received');
        expect(held, 'a real background state request entered the delay fixture').toBeDefined();
        expect(forwarded, 'the fixture forwards the held state request').toBeDefined();
        expect(received, 'the response matches the forwarded state request').toBeDefined();
        expect(forwarded!.startTime - held!.startTime).toBeGreaterThanOrEqual(490);
        expect(received!.startTime).toBeGreaterThanOrEqual(forwarded!.startTime);
        expect(summary?.frames.some(frame =>
          frame.cachedHome && frame.fullHome && frame.at >= held!.startTime && frame.at < forwarded!.startTime
        ), 'complete cached Home is visible while background state is delayed').toBe(true);
        activate();
        await expect.poll(panelCount).toBe(0);
        await worker.evaluate(() => chrome.sidePanel.setOptions({ path: 'sidepanel.html' }));
        activate();
        await expect.poll(panelCount).toBe(1);
        await expect
          .poll(async () => {
            const { summary } = await sidebarSnapshot();
            return Boolean(summary?.current.fullHome && !summary.current.cachedHome);
          }, { message: 'the restored sidebar reaches live Home before testing its closure' })
          .toBe(true);
      });
      await test.step('expired native reopen never shows cached wallet data', async () => {
        const closureKey = 'last-page-closure-timestamp';
        const readClosure = () => worker.evaluate(async key => (await chrome.storage.local.get(key))[key], closureKey);
        const previousClosure = await readClosure();
        activate();
        await expect.poll(panelCount).toBe(0);
        const origin = worker.url().slice(0, worker.url().lastIndexOf('/') + 1);
        const normalPage = context.pages().find(item => !item.url().startsWith(origin)) ?? (await context.newPage());
        await normalPage.goto('about:blank');
        await normalPage.bringToFront();
        for (const extensionPage of context.pages().filter(item => item.url().startsWith(origin))) {
          await extensionPage.close();
        }
        await expect.poll(readClosure).not.toBe(previousClosure);
        await expect.poll(
          () =>
            worker.evaluate(
              async () => (await chrome.runtime.getContexts({ contextTypes: ['TAB', 'POPUP', 'SIDE_PANEL'] })).length
            )
        ).toBe(0);
        const expiredClosure = String(Date.now() - 60 * 60 * 1000);
        await worker.evaluate(({ key, value }) => chrome.storage.local.set({ [key]: value }), {
          key: closureKey,
          value: expiredClosure
        });
        expect(await readClosure()).toBe(expiredClosure);

        await worker.evaluate(() => chrome.sidePanel.setOptions({ path: 'sidepanel.html?toolbar-hold-lock' }));
        const clickedAt = activate();
        try {
          await expect.poll(panelCount).toBe(1);
          await expect.poll(async () => {
            const { summary } = await sidebarSnapshot();
            const held = summary?.timing.marks.find(mark => mark.name === 'sidebar-startup:toolbar-lock-held');
            return held !== undefined && summary?.frames.some(frame => !frame.hidden && frame.at >= held.startTime);
          }).toBe(true);
          const beforeUnlock = (await sidebarSnapshot()).summary!;
          expect(beforeUnlock.frames.filter(frame => frame.wallet || frame.cachedHome || frame.account || frame.balance)).toEqual([]);
          expect(await readClosure()).toBe(expiredClosure);

          await sidebarSnapshot({ beforeSnapshot: async () => {
            const probe: unknown = Reflect.get(window, '__sidebarReopenProbe');
            if (!probe || typeof probe !== 'object' || !('releaseLock' in probe) || typeof probe.releaseLock !== 'function') {
              throw new Error('Sidebar lock probe unavailable');
            }
            probe.releaseLock();
          } });
          await expect.poll(async () => (await sidebarSnapshot()).summary?.current.unlock).toBe(true);
        } finally {
          await persistDiagnostic('expired-reopen', {
            clickedAt,
            expiredClosure,
            currentClosure: await readClosure(),
            contexts: await worker.evaluate(async () =>
              (await chrome.runtime.getContexts({})).map(({ contextType }) => contextType)
            ),
            sidebar: await sidebarSnapshot()
          });
        }
        const locked = await sidebarSnapshot();
        const summary = locked.summary!;
        const opened = summary.frames.filter(frame => !frame.hidden && summary.timeOrigin + frame.at >= clickedAt);
        const held = summary.timing.marks.find(mark => mark.name === 'sidebar-startup:toolbar-lock-held');
        const forwarded = summary.timing.marks.find(mark => mark.name === 'sidebar-startup:toolbar-lock-forwarded');
        const acknowledged = summary.timing.marks.find(mark => mark.name === 'sidebar-startup:toolbar-lock-acknowledged');
        expect(held).toBeDefined();
        expect(forwarded?.startTime ?? -1).toBeGreaterThan(held!.startTime);
        expect(acknowledged?.startTime ?? -1).toBeGreaterThanOrEqual(forwarded!.startTime);
        expect(
          opened.some(frame => frame.unlock),
          'expired reopen shows Unlock in a visible native document frame'
        ).toBe(true);
        expect(opened.filter(frame => frame.wallet || frame.account || frame.balance)).toEqual([]);
        expect(summary.timing.marks.some(mark => mark.name === 'sidebar-startup:cached-home-inserted')).toBe(false);

        activate();
        await expect.poll(panelCount).toBe(0);
      });
      await worker.evaluate(async () => {
        await chrome.storage.local.set({ sidepanel_mode: false });
        await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
        await chrome.action.setPopup({ popup: 'popup.html' });
      });
      activate();
      await expect.poll(() => worker.evaluate(() => chrome.action.getPopup({}))).toBe('');
      if (nativeMacAction) execFileSync(nativeMacAction, ['dismiss-popup'], { timeout: 10000 });
      else execFileSync('xdotool', ['key', 'Escape'], { timeout: 10000 });
      await expect
        .poll(() =>
          worker.evaluate(
            async () => (await chrome.runtime.getContexts({})).filter(item => item.contextType === 'POPUP').length
          )
        )
        .toBe(0);
      activate();
      await expect.poll(panelCount).toBe(1);
      await capture('legacy-popup-recovered-on-later-action');
      await worker.evaluate(async () => {
        await chrome.storage.local.set({ sidepanel_mode: false });
        await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
        await chrome.action.setPopup({ popup: 'popup.html' });
      });
      await context.close();
      context = await launch();
      worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
      await observePanel();
      await expect.poll(() => worker.evaluate(() => chrome.action.getPopup({}))).toBe('');
      await expect
        .poll(() => worker.evaluate(() => chrome.sidePanel.getPanelBehavior()))
        .toEqual({ openPanelOnActionClick: true });
      const ordinary = context.pages()[0] ?? (await context.newPage());
      await ordinary.goto('about:blank');
      await ordinary.bringToFront();
      activate();
      await expect.poll(panelCount).toBe(1);
      await capture('old-popup-preference-recovered-after-restart');
      expect(context.pages().some(p => p.url().includes('/popup.html'))).toBe(false);
      activate();
      await expect.poll(panelCount).toBe(0);
      const id = new URL(worker.url()).host;
      for (const extensionPage of context.pages().filter(item => item.url().startsWith(`chrome-extension://${id}/`)))
        await extensionPage.close();
      const protocol = await context.newCDPSession(ordinary);
      await worker.evaluate(() => Reflect.set(globalThis, '__toolbarBeforeStop', true));
      let versionId = '';
      let runningStatus = '';
      let sawStopped = false;
      protocol.on('ServiceWorker.workerVersionUpdated', event => {
        for (const version of event.versions) {
          if (version.scriptURL === worker.url()) {
            if (!versionId && version.runningStatus === 'running') versionId = version.versionId;
            if (version.versionId === versionId) {
              runningStatus = version.runningStatus;
              if (runningStatus === 'stopped') sawStopped = true;
            }
          }
        }
      });
      await protocol.send('ServiceWorker.enable');
      await expect.poll(() => versionId).not.toBe('');
      sawStopped = false;
      await protocol.send('ServiceWorker.stopWorker', { versionId });
      await expect.poll(() => sawStopped).toBe(true);
      const control = await context.newPage();
      await control.goto(`chrome-extension://${id}/fullpage.html`);
      await expect.poll(() => runningStatus, { timeout: 30000 }).toBe('running');
      worker = context.serviceWorkers().find(item => new URL(item.url()).host === id)!;
      await expect
        .poll(() => worker.evaluate(() => Reflect.get(globalThis, '__toolbarBeforeStop')), { timeout: 30000 })
        .toBeUndefined();
      await observePanel();
      await expect.poll(() => worker.evaluate(() => chrome.action.getPopup({}))).toBe('');
      await expect
        .poll(() => worker.evaluate(() => chrome.sidePanel.getPanelBehavior()))
        .toEqual({ openPanelOnActionClick: true });
      await control.close();
      await ordinary.bringToFront();
      activate();
      await expect.poll(panelCount).toBe(1);
      await capture('native-action-after-worker-stop-and-wake');
    } catch (error) {
      await capture('failure-browser');
      throw error;
    } finally {
      await context.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
