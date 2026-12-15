import { expect } from '@playwright/test';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import { ACTIVE_WALLET_LAYER, selectWalletTab, type DappDriverTarget } from './dapp-browser-driver';
import type { StepRunner } from './dapp-browser-scenario';
import { SettingsSelectors } from '../../../src/app/pages/Settings.selectors';
import { GeneralSettingsSelectors } from '../../../src/app/templates/GeneralSettings.selectors';

const run = promisify(execFile);
const THEMES = ['light', 'dark'] as const;
const THEME_KEY = 'theme_setting';
const READ_THEME = `return localStorage.getItem(${JSON.stringify(THEME_KEY)}) || 'system';`;
const LAUNCHER = { route: '/browser', tab: 'Explore', scroller: '[data-testid="explore-launcher"]' } as const;
const PROFILE = { route: '/me', tab: 'Profile', scroller: '[data-testid="profile-scroll"]' } as const;
const MIN_SCROLL_TRAVEL = 48;

type Theme = (typeof THEMES)[number] | 'system';
type Device = { udid: string } | { serial: string };
type Surface = typeof LAUNCHER | typeof PROFILE;

interface Options {
  target: DappDriverTarget;
  device: Device;
  steps: StepRunner;
}

interface Frame {
  presentation: string;
  scrollTop: number;
  scrollRange: number;
  footerTop: number;
  footerHeight: number;
  pillHeight: number;
  pixelRatio: number;
  swipe: [x: number, low: number, high: number];
  tabs: { label: string; current: boolean; hittable: boolean; width: number; height: number }[];
}

async function readFrame(target: DappDriverTarget, surface: Surface): Promise<Frame | null> {
  return target.evalJs<Frame | null>(`
    const layer = document.querySelector(${JSON.stringify(`${ACTIVE_WALLET_LAYER}[data-page-layer="${surface.route}"]`)});
    const pane = layer?.querySelector('[data-tab-pane]:not([aria-hidden="true"]):not([inert])');
    const scroller = pane?.querySelector(${JSON.stringify(surface.scroller)});
    const footer = layer?.querySelector('[data-tabbar-footer="true"]');
    const wrapper = footer?.querySelector('[data-navbar-presentation]');
    const nav = wrapper?.querySelector('nav');
    if (!scroller || !footer || !wrapper || !nav || document.body.hasAttribute('data-hide-navbar')) return null;
    const selected = nav.querySelector('button[aria-current="page"]')?.getAttribute('aria-label')?.split(', ')[0];
    if (selected !== ${JSON.stringify(surface.tab)}) return null;
    const rect = scroller.getBoundingClientRect();
    const footerRect = footer.getBoundingClientRect();
    if (!rect.width || !rect.height || !footerRect.height) return null;
    const top = Math.max(0, rect.top);
    const bottom = Math.min(footerRect.top, rect.bottom);
    const swipe = [rect.left + rect.width / 2, top + (bottom - top) * 0.75, top + (bottom - top) * 0.25];
    if (!scroller.contains(document.elementFromPoint(swipe[0], swipe[1])) ||
        !scroller.contains(document.elementFromPoint(swipe[0], swipe[2]))) return null;
    const tabs = Array.from(nav.querySelectorAll('button'), button => {
      const bounds = button.getBoundingClientRect();
      const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
      return {
        label: button.getAttribute('aria-label') || '',
        current: button.getAttribute('aria-current') === 'page',
        hittable: !button.disabled && !button.closest('[inert]') && button.contains(hit),
        width: bounds.width,
        height: bounds.height
      };
    });
    return {
      presentation: wrapper.getAttribute('data-navbar-presentation'),
      scrollTop: scroller.scrollTop,
      scrollRange: scroller.scrollHeight - scroller.clientHeight,
      footerTop: footerRect.top,
      footerHeight: footerRect.height,
      pillHeight: nav.getBoundingClientRect().height,
      pixelRatio: window.devicePixelRatio,
      swipe,
      tabs
    };
  `);
}

async function setTheme(target: DappDriverTarget, theme: Theme): Promise<void> {
  const settings = `${ACTIVE_WALLET_LAYER} [data-testid="general-settings"]`;
  if (!(await target.evalJs<boolean>(`return Boolean(document.querySelector(${JSON.stringify(settings)}));`))) {
    await selectWalletTab(target, PROFILE.tab);
    const entry = `${ACTIVE_WALLET_LAYER} [data-testid="${SettingsSelectors.GeneralButton}"]`;
    await target.waitFor(entry);
    await target.click(entry);
  }
  const option = `${settings} [data-testid="theme-${theme}"]`;
  const toggle = `${settings} [data-testid="${GeneralSettingsSelectors.ThemeSelector}-toggle"]`;
  if (!(await target.evalJs<boolean>(`return Boolean(document.querySelector(${JSON.stringify(option)}));`))) {
    await target.waitFor(toggle);
    await target.click(toggle);
  }
  await target.waitFor(option);
  await target.click(option);
  await expect.poll(() => target.evalJs<string>(READ_THEME)).toBe(theme);
  await expect
    .poll(() =>
      target.evalJs<boolean>(`
        const expected = ${JSON.stringify(theme)};
        const systemDark = matchMedia('(prefers-color-scheme: dark)').matches;
        const dark = expected === 'dark' || (expected === 'system' && systemDark);
        return document.documentElement.classList.contains('dark') === dark;
      `)
    )
    .toBe(true);
  await target.click(`${settings} [data-testid="page-back"]`);
}

async function swipe(device: Device, frame: Frame, direction: 'up' | 'down'): Promise<void> {
  const [x, low, high] = frame.swipe;
  expect(low - high, 'the native gesture must start and finish inside the wallet scroller').toBeGreaterThan(90);
  const scale = 'udid' in device ? 1 : frame.pixelRatio;
  const points = (direction === 'up' ? [x, low, x, high] : [x, high, x, low]).map(value =>
    String(Math.round(value * scale))
  );
  if ('udid' in device) {
    await run('idb', ['ui', 'swipe', '--udid', device.udid, ...points, '--duration', '0.45'], { timeout: 30_000 });
  } else {
    await run('adb', ['-s', device.serial, 'shell', 'input', 'swipe', ...points, '450'], { timeout: 30_000 });
  }
}

function expectUsableTabs(frame: Frame): void {
  expect(frame.tabs.length).toBeGreaterThanOrEqual(3);
  expect(frame.tabs.length).toBeLessThanOrEqual(5);
  expect(new Set(frame.tabs.map(tab => tab.label)).size).toBe(frame.tabs.length);
  expect(frame.tabs.filter(tab => tab.current)).toHaveLength(1);
  for (const tab of frame.tabs) {
    expect(tab.label).not.toBe('');
    expect(tab.hittable, `the ${tab.label} tab must receive a tap at its center`).toBe(true);
    expect(tab.width).toBeGreaterThanOrEqual(48);
    expect(tab.height).toBeGreaterThanOrEqual(48);
  }
}

async function settledFrame(
  target: DappDriverTarget,
  surface: Surface,
  presentation: 'expanded' | 'condensed'
): Promise<Frame> {
  let frame: Frame | null = null;
  await expect
    .poll(
      async () => {
        const previousTop = frame?.scrollTop;
        frame = await readFrame(target, surface);
        return (
          frame?.presentation === presentation &&
          frame.scrollTop === previousTop &&
          frame.tabs.length >= 3 &&
          frame.tabs.length <= 5 &&
          frame.tabs.every(tab => tab.hittable)
        );
      },
      { message: `wallet navbar should settle ${presentation} at ${surface.route}` }
    )
    .toBe(true)
    .catch((error: unknown) => {
      if (error instanceof Error) error.message += `\nLast navbar frame: ${JSON.stringify(frame)}`;
      throw error;
    });
  if (!frame) throw new Error(`wallet navbar is missing on ${surface.route}`);
  return frame;
}

async function swipeAndSettle(
  target: DappDriverTarget,
  device: Device,
  surface: Surface,
  fromFrame: Frame,
  direction: 'up' | 'down',
  presentation: 'expanded' | 'condensed'
): Promise<Frame> {
  await swipe(device, fromFrame, direction);
  if ('udid' in device) {
    // An initial iOS HID swipe can leave scrollTop unchanged; re-read once before retrying.
    await target.delay(500);
    const after = await readFrame(target, surface);
    if (after && after.scrollTop === fromFrame.scrollTop) {
      await swipe(device, fromFrame, direction);
    }
  }
  return settledFrame(target, surface, presentation);
}

export async function runNavbarPresentationScenario({ target, device, steps }: Options): Promise<void> {
  await steps.step('wallet_navbar_tracks_native_scroll', async () => {
    const originalRoute = await target.evalJs<string>(`return window.location.hash.slice(1) || '/';`);
    const initialTheme = await target.evalJs<string>(READ_THEME);
    const originalTheme = initialTheme === 'light' || initialTheme === 'dark' ? initialTheme : 'system';
    let completed = false;

    try {
      await selectWalletTab(target, LAUNCHER.tab);
      await target.waitFor(`${ACTIVE_WALLET_LAYER} ${LAUNCHER.scroller} [data-testid="dapp-grid-card"]`);
      // The bundled catalog can fit on a tall device. Use the real Profile list when it does.
      const launcher = await settledFrame(target, LAUNCHER, 'expanded');
      const surface = launcher.scrollRange >= MIN_SCROLL_TRAVEL ? LAUNCHER : PROFILE;

      for (const theme of THEMES) {
        await setTheme(target, theme);
        await selectWalletTab(target, surface.tab);
        let expanded = await settledFrame(target, surface, 'expanded');
        expect(expanded.scrollRange, `${surface.route} needs enough real content to scroll`).toBeGreaterThanOrEqual(
          MIN_SCROLL_TRAVEL
        );
        if (expanded.scrollTop > 8) {
          await swipe(device, expanded, 'down');
          expanded = await settledFrame(target, surface, 'expanded');
        }
        expect(expanded.scrollTop, `${surface.route} should start the gesture near the top`).toBeLessThanOrEqual(8);
        expectUsableTabs(expanded);
        const name = `navbar-${surface.route.slice(1)}-${theme}`;
        await target.screenshot({ path: path.join(steps.outputDir, 'screens', `${name}-expanded.png`) });

        const condensed = await swipeAndSettle(target, device, surface, expanded, 'up', 'condensed');
        expect(condensed.scrollTop).toBeGreaterThan(expanded.scrollTop);
        expect(condensed.footerTop).toBeCloseTo(expanded.footerTop, 1);
        expect(condensed.footerHeight).toBeCloseTo(expanded.footerHeight, 1);
        expect(condensed.pillHeight).toBeLessThan(expanded.pillHeight);
        expect(condensed.tabs.map(tab => [tab.label, tab.current])).toEqual(
          expanded.tabs.map(tab => [tab.label, tab.current])
        );
        expectUsableTabs(condensed);
        await target.screenshot({ path: path.join(steps.outputDir, 'screens', `${name}-condensed.png`) });

        expect((await swipeAndSettle(target, device, surface, condensed, 'down', 'expanded')).scrollTop).toBeLessThan(
          condensed.scrollTop
        );
      }
      completed = true;
    } catch (error) {
      await target
        .screenshot({ path: path.join(steps.outputDir, 'screens', 'navbar-failure.png') })
        .catch(() => undefined);
      throw error;
    } finally {
      const cleanupErrors: unknown[] = [];
      try {
        if ((await target.evalJs<string>(READ_THEME)) !== initialTheme) await setTheme(target, originalTheme);
      } catch (error) {
        cleanupErrors.push(error);
      }
      try {
        await target.navigateTo(originalRoute);
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (completed && cleanupErrors.length > 0) {
        throw cleanupErrors.length === 1
          ? cleanupErrors[0]
          : new AggregateError(cleanupErrors, 'Navbar cleanup failed');
      }
    }
  });
}
