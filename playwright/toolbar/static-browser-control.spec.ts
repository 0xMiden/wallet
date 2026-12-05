import { chromium, expect, test } from '@playwright/test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const nativeMacAction = process.env.TOOLBAR_MACOS_ACTION;

for (const theme of ['light', 'dark'] as const) {
  test(`native sidebar opens a standalone static extension (${theme})`, async ({}, testInfo) => {
    const root = mkdtempSync(join(tmpdir(), 'static-toolbar-'));
    const extension = join(root, 'extension');
    mkdirSync(extension);
    cpSync(resolve('public/misc/icon-128.png'), join(extension, 'icon.png'));
    writeFileSync(
      join(extension, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        name: 'Bread',
        version: '1.0.0',
        icons: { 128: 'icon.png' },
        permissions: ['sidePanel'],
        action: { default_title: 'Bread', default_icon: 'icon.png' },
        background: { service_worker: 'worker.js' },
        side_panel: { default_path: 'panel.html' }
      })
    );
    writeFileSync(
      join(extension, 'worker.js'),
      'chrome.runtime.onInstalled.addListener(() => chrome.sidePanel.setPanelBehavior({openPanelOnActionClick:true}));'
    );
    writeFileSync(
      join(extension, 'panel.html'),
      '<!doctype html><html lang="en"><meta charset="utf-8"><title>Static panel</title>' +
        '<body style="margin:0;height:100vh;color:white;background:' +
        'repeating-linear-gradient(135deg,#19337e 0 24px,#486e43 24px 48px)">' +
        '<h1>Static sidebar content</h1></body></html>'
    );
    const profile = join(root, 'profile');
    const launch = () =>
      chromium.launchPersistentContext(profile, {
        headless: false,
        executablePath: nativeMacAction
          ? '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
          : undefined,
        colorScheme: theme,
        viewport: null,
        args: [
          `--disable-extensions-except=${extension}`,
          `--load-extension=${extension}`,
          '--window-size=1400,1000',
          ...(nativeMacAction ? [] : ['--force-renderer-accessibility'])
        ],
        ignoreDefaultArgs: [
          '--disable-extensions',
          '--disable-background-timer-throttling',
          '--disable-backgrounding-occluded-windows',
          '--disable-renderer-backgrounding'
        ]
      });
    let context = await launch();
    const persistDiagnostic = async (name: string, value: unknown) => {
      const path = testInfo.outputPath(`${theme}-${name}.json`);
      writeFileSync(path, JSON.stringify(value, null, 2));
      await testInfo.attach(name, { path, contentType: 'application/json' });
    };
    const activate = async () => {
      if (nativeMacAction) {
        let diagnostic = '';
        try {
          await expect.poll(() => {
            const lookup = spawnSync(nativeMacAction, [], { encoding: 'utf8', timeout: 6000 });
            diagnostic = lookup.stderr || lookup.error?.message || '';
            return lookup.status;
          }).toBe(0);
        } catch (error) {
          const path = testInfo.outputPath(`${theme}-macos-toolbar.png`);
          execFileSync('screencapture', ['-x', path]);
          execFileSync('sips', ['-Z', '1800', path]);
          await testInfo.attach('macos-toolbar', { path, contentType: 'image/png' });
          throw new Error(diagnostic || 'Native macOS toolbar lookup failed', { cause: error });
        }
        execFileSync(nativeMacAction, ['click'], { timeout: 6000 });
        return;
      }
      let coordinates: [number, number] | undefined;
      await expect.poll(() => {
        const result = spawnSync('/usr/bin/python3', [resolve('playwright/toolbar/native-bread-button.py')], {
          encoding: 'utf8',
          timeout: 6000
        });
        if (result.status !== 0) return false;
        coordinates = JSON.parse(result.stdout);
        return true;
      }, { message: 'native toolbar button is visible to accessibility' }).toBe(true);
      if (!coordinates) throw new Error('Native toolbar coordinates unavailable');
      const [x, y] = coordinates;
      execFileSync('xdotool', ['mousemove', String(x), String(y), 'click', '1']);
    };
    try {
      let worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
      const extensionId = new URL(worker.url()).host;
      await context.close();
      const preferencesPath = join(profile, 'Default', 'Preferences');
      const preferences = JSON.parse(readFileSync(preferencesPath, 'utf8'));
      preferences.extensions ??= {};
      preferences.extensions.pinned_extensions = [extensionId];
      writeFileSync(preferencesPath, JSON.stringify(preferences));
      context = await launch();
      await context.pages()[0].setContent('<body style="background:#e0e0e0"><h1>Control tab</h1></body>');
      worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
      await worker.evaluate(async () => {
        await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
        Reflect.set(globalThis, 'sidePanelShown', false);
        chrome.sidePanel.onOpened.addListener(() => Reflect.set(globalThis, 'sidePanelShown', true));
        chrome.sidePanel.onClosed.addListener(() => Reflect.set(globalThis, 'sidePanelShown', false));
      });
      const panelCount = () => worker.evaluate(() => (Reflect.get(globalThis, 'sidePanelShown') ? 1 : 0));
      await persistDiagnostic('browser', { version: context.browser()?.version(), userAgent: await context.pages()[0].evaluate(() => navigator.userAgent) });
      await activate();
      await expect.poll(panelCount).toBe(1);
      await new Promise(resolve => setTimeout(resolve, 500));
      await test.step('record the warm native sidebar close and reopen', async () => {
        const captureLeft = nativeMacAction ? 0 : 600;
        const deferredEncoding = !nativeMacAction && testInfo.repeatEachIndex === 1;
        const captureArgs = () => {
          if (nativeMacAction) return ['-f', 'avfoundation', '-framerate', '60', '-i', 'Capture screen 0:none'];
          const display = process.env.DISPLAY;
          if (!display) throw new Error('Native toolbar recording requires the isolated X11 display');
          const dimensions = execFileSync('xdotool', ['getdisplaygeometry'], { encoding: 'utf8' })
            .trim().split(/\s+/).join('x');
          return [
            '-f', 'x11grab', '-framerate', '60', '-video_size',
            captureLeft ? '840x1000' : dimensions, '-i',
            captureLeft ? `${display}+${captureLeft},0` : display
          ];
        };
        const videoPath = testInfo.outputPath(`${theme}-warm-native-sidebar.mp4`);
        const rawDirectory = deferredEncoding ? mkdtempSync('/dev/shm/sidebar-video-') : undefined;
        const rawVideo = rawDirectory ? join(rawDirectory, 'capture.nut') : undefined;
        const liveEncoding = [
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
          ...(rawVideo ? ['-fs', '2147483648', '-c:v', 'copy', '-f', 'nut', rawVideo] : liveEncoding)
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
          await worker.evaluate(async () => {
            const windowId = (await chrome.windows.getLastFocused()).id;
            if (windowId === undefined) throw new Error('Browser window unavailable');
            await chrome.sidePanel.close({ windowId });
          });
          await expect.poll(panelCount).toBe(0);
          await new Promise(resolve => setTimeout(resolve, 500));
          await activate();
          await expect.poll(panelCount).toBe(1);
        } finally {
          if (recorder.exitCode === null && recorder.signalCode === null) {
            await new Promise(resolve => setTimeout(resolve, 1000));
            recorder.stdin.end('q');
          }
          try {
            expect(await exited, errors || 'native recording finalized').toBe(0);
            if (rawVideo) {
              execFileSync('ffmpeg', [
                '-nostdin', '-v', 'error', '-threads', '1', '-i', rawVideo, ...liveEncoding
              ], { timeout: 30000 });
            }
          } finally {
            if (rawDirectory) rmSync(rawDirectory, { recursive: true, force: true });
          }
          await testInfo.attach('warm-native-sidebar', { path: videoPath, contentType: 'video/mp4' });
        }
        if (nativeMacAction) return; // The X11 frame geometry does not apply to the hosted macOS recordings.
        const compositor: { firstContentFrame: number; firstOpenFrame: number; blankFrames: number[] } = JSON.parse(
          execFileSync('/usr/bin/python3', [resolve('playwright/toolbar/native-sidebar-frames.py'), videoPath, String(captureLeft)], {
            encoding: 'utf8',
            timeout: 15000
          })
        );
        await persistDiagnostic('warm-native-compositor', compositor);
        expect.soft(
          compositor.firstContentFrame - compositor.firstOpenFrame,
          'the static control paints at the native seven-frame target'
        ).toBeLessThanOrEqual(7);
        expect(compositor.blankFrames.filter(frame => frame >= compositor.firstContentFrame)).toEqual([]);
      });
    } finally {
      await context.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
