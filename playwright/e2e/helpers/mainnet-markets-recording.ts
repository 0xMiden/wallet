import type { Page } from '@playwright/test';
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const viewport = { width: 400, height: 900 };
const fps = 24;
const motionWindowMs = 4_000;
const settleWindowMs = 1_500;
const clipNames = ['01-funded', '02-market', '03-order', '04-position', '05-closed', '06-withdrawal'] as const;
const sensitive = [
  'input[type="password"]',
  'form:has(input[type="password"])',
  '[aria-modal="true"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[data-testid$="-onboarding"]',
  '[data-testid*="seed-phrase"]',
  '[data-testid*="private-key"]',
  '[data-testid="unlock-password"]',
  '[data-testid="unlock-passcode"]',
  '[data-testid="passcode-entry"]',
  '[data-testid="perps-withdraw"]',
  '[data-testid="predictions-withdraw"]'
].join(',');
type Clip = (typeof clipNames)[number];
type Venue = 'perps' | 'predictions';

type PrivateRecording = {
  shot: (clip: Clip, view: string) => Promise<void>;
  motion: (clip: Clip, views: readonly [string, ...string[]], run: () => Promise<void>) => Promise<void>;
  finish: () => Promise<void>;
};

const off: PrivateRecording = {
  shot: async () => {},
  motion: (_clip, _views, run) => run(),
  finish: async () => {}
};

export async function createPrivateMarketsRecording(
  page: Page,
  extensionId: string,
  venue: Venue,
  env: NodeJS.ProcessEnv = process.env
): Promise<PrivateRecording> {
  const directory = env.MARKETS_PRIVATE_RECORDING_DIR;
  if (env.E2E_NETWORK !== 'mainnet' || !directory || !isAbsolute(directory)) return off;

  const sidebar = `chrome-extension://${extensionId}/sidepanel.html`;
  const onSidebar = () => !page.isClosed() && page.url().split('#', 1)[0] === sidebar;
  try {
    const entry = await lstat(directory);
    if (!entry.isDirectory() || (entry.mode & 0o777) !== 0o700 || entry.uid !== process.getuid?.() || !onSidebar()) {
      return off;
    }
    await page.setViewportSize(viewport);
  } catch {
    return off;
  }

  const frames = new Map<Clip, Buffer[]>();
  const orderButton = venue === 'perps' ? 'perps-order-swipe' : 'predictions-order-submit';
  let incomplete = false;
  let recordedOrderSubmission = false;
  const safe = async (views: readonly string[], requireSettled = false) => {
    if (!onSidebar()) return 'blocked';
    let timeout: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        page.evaluate(
          async ({ approvedViews, width, height, sensitive, submissionSpinner, requireSettled }) => {
            const visible = (element: Element) => {
              const box = element.getBoundingClientRect();
              return (
                box.width > 0 &&
                box.height > 0 &&
                box.right > 0 &&
                box.bottom > 0 &&
                box.left < innerWidth &&
                box.top < innerHeight &&
                getComputedStyle(element).visibility === 'visible'
              );
            };
            if (
              document.visibilityState !== 'visible' ||
              !document.hasFocus() ||
              document.documentElement.dataset.network !== 'mainnet' ||
              innerWidth !== width ||
              innerHeight !== height ||
              Array.from(document.querySelectorAll(sensitive)).some(visible)
            )
              return 'blocked';
            const ready = approvedViews.some(view =>
              Array.from(document.querySelectorAll(`[data-testid="${view}"]`)).some(visible)
            );
            if (!ready) return 'transition';
            if (requireSettled) {
              const withinViewport = approvedViews.some(view =>
                Array.from(document.querySelectorAll(`[data-testid="${view}"]`)).some(element => {
                  if (!visible(element)) return false;
                  const box = element.getBoundingClientRect();
                  return box.left >= -1 && box.right <= width + 1;
                })
              );
              if (!withinViewport) return 'transition';
              const animations = typeof document.getAnimations === 'function' ? document.getAnimations() : [];
              const infiniteTargets = new Set<Element>();
              for (const animation of animations) {
                const infinite = animation.effect?.getComputedTiming?.().iterations === Infinity;
                const target = (animation.effect as KeyframeEffect | null)?.target;
                if (infinite && target instanceof Element) {
                  infiniteTargets.add(target);
                } else if (!infinite && animation.playState === 'running') {
                  return 'transition';
                }
              }
              const snapshot = () => {
                const items: Array<{ el: Element; left: number; top: number; w: number; h: number; t: string }> = [];
                const seen = new Set<Element>();
                const push = (element: Element) => {
                  if (
                    seen.has(element) ||
                    infiniteTargets.has(element) ||
                    element.closest('[data-testid="flow-spinner"]')
                  ) {
                    return;
                  }
                  seen.add(element);
                  const rect = element.getBoundingClientRect();
                  items.push({
                    el: element,
                    left: rect.left,
                    top: rect.top,
                    w: rect.width,
                    h: rect.height,
                    t: getComputedStyle(element).transform
                  });
                };
                for (const view of approvedViews) {
                  document.querySelectorAll(`[data-testid="${view}"]`).forEach(push);
                }
                document.querySelectorAll('*').forEach(element => {
                  if (!seen.has(element) && getComputedStyle(element).transform !== 'none') push(element);
                });
                return items;
              };
              const firstSnap = snapshot();
              await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
              const secondSnap = snapshot();
              if (
                firstSnap.length !== secondSnap.length ||
                firstSnap.some((prev, idx) => {
                  const next = secondSnap[idx];
                  return (
                    !next ||
                    prev.el !== next.el ||
                    prev.t !== next.t ||
                    Math.abs(prev.left - next.left) > 0.5 ||
                    Math.abs(prev.top - next.top) > 0.5 ||
                    Math.abs(prev.w - next.w) > 0.5 ||
                    Math.abs(prev.h - next.h) > 0.5
                  );
                })
              ) {
                return 'transition';
              }
            }
            return Array.from(document.querySelectorAll(submissionSpinner)).some(visible) ? 'submitting' : 'safe';
          },
          {
            approvedViews: views,
            ...viewport,
            sensitive,
            submissionSpinner: `[data-testid="${orderButton}"][aria-busy="true"], [data-testid="${orderButton}"] [data-testid="flow-spinner"]`,
            requireSettled
          }
        ),
        new Promise<'blocked'>(done => {
          timeout = setTimeout(() => done('blocked'), requireSettled ? 600 : 250);
        })
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  };

  const waitSettled = async (views: readonly string[], onTransition?: () => Promise<unknown>, intervalMs = 50) => {
    const deadline = Date.now() + settleWindowMs;
    while (!incomplete && Date.now() < deadline) {
      const state = await safe(views, true);
      if (state === 'blocked') {
        incomplete = true;
        return;
      }
      if (state === 'safe' || state === 'submitting') return;
      if (onTransition) await onTransition();
      if (!incomplete) await new Promise(done => setTimeout(done, intervalMs));
    }
  };

  const add = async (clip: Clip, views: readonly string[]) => {
    if (incomplete) return undefined;
    try {
      const before = await safe(views);
      if (before === 'blocked') incomplete = true;
      if (before === 'transition' || incomplete) return undefined;
      // During capture the rule also applies to auth UI inserted after the first DOM check.
      const frame = await page.screenshot({
        type: 'jpeg',
        quality: 85,
        scale: 'css',
        timeout: 500,
        style: `${sensitive} { display: none !important; }`
      });
      const after = await safe(views);
      if (after === 'blocked') incomplete = true;
      if (after === 'transition' || incomplete) return undefined;
      const clipFrames = frames.get(clip) ?? [];
      clipFrames.push(frame);
      frames.set(clip, clipFrames);
      return { frame, submitting: before === 'submitting' && after === 'submitting' };
    } catch {
      incomplete = true;
      return undefined;
    }
  };

  return {
    async shot(clip, view) {
      await waitSettled([view]);
      if (!(await add(clip, [view]))) incomplete = true;
    },
    async motion(clip, views, run) {
      await waitSettled([views[0]]);
      const first = await add(clip, [views[0]]);
      if (!first) {
        incomplete = true;
        return run();
      }
      let done = false;
      const deadline = Date.now() + motionWindowMs;
      let sampling: Promise<void> | undefined;
      try {
        const action = run();
        const settled = action.then(
          () => {},
          () => {}
        );
        sampling = (async () => {
          while (!done && !incomplete && Date.now() < deadline) {
            const sample = await add(clip, views);
            if (!done && clip === '04-position' && sample?.submitting && !sample.frame.equals(first.frame)) {
              recordedOrderSubmission = true;
            }
            await Promise.race([settled, new Promise(done => setTimeout(done, 1000 / fps))]);
          }
        })();
        await action;
      } catch (error) {
        incomplete = true;
        throw error;
      } finally {
        done = true;
        await sampling;
      }
      await waitSettled([views.at(-1)!], () => add(clip, views), 1000 / fps);
      if (!(await add(clip, [views.at(-1)!]))) incomplete = true;
    },
    async finish() {
      if (incomplete || !recordedOrderSubmission || !clipNames.every(name => frames.get(name)?.length)) return;
      let staging: string | undefined;
      try {
        staging = await mkdtemp(join(directory, `.${venue}-`));
        for (const name of clipNames) {
          const clip = join(staging, name);
          await mkdir(clip, { mode: 0o700 });
          const images = frames.get(name)!;
          for (const [index, frame] of images.entries()) {
            await writeFile(join(clip, `${String(index).padStart(5, '0')}.jpg`), frame, { mode: 0o600 });
          }
        }
        const clips = clipNames.map(name => ({ name, frames: frames.get(name)!.length }));
        await writeFile(
          join(staging, 'complete.json'),
          JSON.stringify({ version: 1, venue, fps, ...viewport, clips }),
          {
            mode: 0o600
          }
        );
        await rename(staging, join(directory, venue));
      } catch {
        if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
      } finally {
        frames.clear();
      }
    }
  };
}
