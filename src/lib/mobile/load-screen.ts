/**
 * The load screen (`#miden-splash` in mobile.html): the launch picture, drawn by the page where iOS draws its own.
 *
 * It stays over the app until the app has a screen to show, so a cold start never passes through a spinner or an
 * empty page. Anything that only says "loading" carries `data-app-loading`; the first commit without one takes the
 * load screen down. The passcode screen claims it first, and its art moves to its place there.
 */
import { playPasscodeEntrance, releaseEffectWhenDone } from 'lib/animation';
import { durations } from 'lib/animation/durations';

export const LOAD_SCREEN_ART = '/misc/brand/load-screen.webp';

/** Past this the load screen gives way to the app's own spinner, in ms: a still picture would read as frozen. */
const LIMIT_MS = 4000;

let claimed = false;
let dismissing = false;

const element = () => document.getElementById('miden-splash');

const reducesMotion = () =>
  typeof window.matchMedia !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Takes the native launch picture away without a fade: the page draws the same one beneath it. */
async function uncover(): Promise<void> {
  // Loaded here: the passcode screen is shared with the extension, which has no use for the plugin.
  await import('@capacitor/splash-screen')
    .then(({ SplashScreen }) => SplashScreen.hide({ fadeOutDuration: 0 }))
    .catch(() => undefined);
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

async function fadeAway(screen: HTMLElement, ownedByClaim = false): Promise<void> {
  if (dismissing) return;
  dismissing = true;
  screen.style.pointerEvents = 'none';
  await uncover();
  if (claimed && !ownedByClaim) return;
  if (typeof screen.animate !== 'function') {
    screen.remove();
    return;
  }
  const fade = releaseEffectWhenDone(
    screen.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: durations.fast * 1000,
      easing: 'ease-out',
      fill: 'forwards'
    })
  );
  fade.onfinish = () => screen.remove();
}

/** Watches `root` and takes the load screen down once something other than a loading state is in it. */
export function watchLoadScreen(root: HTMLElement): void {
  const screen = element();
  if (!screen) return;
  let overdue = false;
  const check = () => {
    if (!claimed) {
      if (!root.hasChildNodes()) return;
      const loading = root.querySelector('[data-app-loading]');
      // The unlock check can hold a Face ID prompt open for as long as the user takes.
      if (loading && (!overdue || loading.getAttribute('data-app-loading') === 'unlock')) return;
      void fadeAway(screen);
    }
    observer.disconnect();
    clearTimeout(timer);
  };
  const observer = new MutationObserver(check);
  const timer = setTimeout(() => {
    overdue = true;
    check();
  }, LIMIT_MS);
  observer.observe(root, { childList: true, subtree: true });
  check();
}

/** Hands the load screen, if it is still up, to the passcode screen. */
export function claimLoadScreen(passcode: HTMLElement): void {
  const screen = element();
  if (!screen || claimed || dismissing) return;
  claimed = true;
  const art = screen.querySelector('img');
  if (!art || reducesMotion() || typeof screen.animate !== 'function') {
    void fadeAway(screen, true);
    return;
  }
  screen.style.pointerEvents = 'none';
  void uncover().then(() => {
    if (!playPasscodeEntrance(passcode, screen, art)) void fadeAway(screen, true);
  });
}
