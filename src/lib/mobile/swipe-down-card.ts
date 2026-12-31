import { flushSync } from 'react-dom';

import { setHomeBeneath } from 'app/layouts/home-beneath';
import { handOffSwipeBack } from 'app/layouts/swipe-back-handoff';
import {
  pageCardDim,
  pageCardRadiusPx,
  pageCardShadow,
  releaseEffect,
  releaseEffectWhenDone,
  springKeyframeStops,
  springs
} from 'lib/animation';

import { coveredLayerOf } from './page-gesture';

/** While a page is a card over the one beneath: `main.css` shows the tab bar under it, and Home's top bar and band. */
const CARD_ATTRIBUTE = 'data-page-card';
const HOME_ATTRIBUTE = 'data-page-card-home';
/** Past the page's own height, so its shadow has left the screen too. */
const CLEARANCE_PX = 60;
/** How long a close may take to change the page before it counts as refused: a router Back lands on a later task. */
const CLOSE_WAIT_MS = 500;
/** The bar flags outlive the close until the page returned to has settled and holds them itself. */
const FLAGS_LINGER_MS = 300;

/** How close to its end a glide counts as over, in px: off screen, the spring's long tail would only delay the close. */
const REST_PX = { rest: 0.5, away: 12 };
/** A page let go by a finger that had stopped still leaves with a push, in px/s. */
const LEAVE_PX_PER_S = 500;

/** A page lifted off the one beneath it, for as long as a swipe down moves it. */
export interface LiftedPage {
  height: number;
  place: (y: number) => void;
  /** Glide to rest or off the bottom from where the finger left it, at the finger's speed (px/ms). */
  settle: (to: 'rest' | 'away', velocity: number, done: () => void) => void;
  /** Catch the page in a glide; returns where it was. */
  hold: () => number;
  /** Put everything back as it was: the page stays. */
  drop: () => void;
  /** Run the close with the page off screen, and bring the page back if it was refused. */
  close: (onClose: () => void, onDone?: () => void) => void;
}

let flagOwner = 0;
function raiseFlags(home: boolean): (linger: boolean) => void {
  const owner = ++flagOwner;
  document.body.toggleAttribute(CARD_ATTRIBUTE, true);
  document.body.toggleAttribute(HOME_ATTRIBUTE, home);
  const lower = () => {
    if (owner !== flagOwner) return;
    document.body.removeAttribute(CARD_ATTRIBUTE);
    document.body.removeAttribute(HOME_ATTRIBUTE);
  };
  return linger => {
    if (linger) setTimeout(lower, FLAGS_LINGER_MS);
    else lower();
  };
}

/** The dim over the status bar's strip, which the page beneath does not reach. */
function addStrip(): HTMLElement {
  const strip = document.createElement('div');
  strip.setAttribute('aria-hidden', 'true');
  strip.className = 'pointer-events-none fixed inset-x-0 top-0 bg-pure-black';
  strip.style.height = 'env(safe-area-inset-top)';
  document.body.append(strip);
  return strip;
}

/** Change inline styles and return the undo. */
function restyle(el: HTMLElement, styles: Record<string, string>): () => void {
  const before = Object.keys(styles).map(name => [name, el.style.getPropertyValue(name)] as const);
  for (const [name, value] of Object.entries(styles)) el.style.setProperty(name, value);
  return () => {
    for (const [name, value] of before) {
      if (value) el.style.setProperty(name, value);
      else el.style.removeProperty(name);
    }
  };
}

interface CardParts {
  card: HTMLElement;
  dim: HTMLElement | null;
  home: boolean;
  /** Undo what was done to the page beneath. */
  restore: () => void;
  left: () => boolean;
  beforeClose?: () => void;
  /** After a close that went through, where the card element itself stays mounted. */
  afterClose?: () => void;
}

function makeCard({ card, dim, home, restore, left, beforeClose, afterClose }: CardParts): LiftedPage {
  const height = card.offsetHeight;
  const undoCard = restyle(card, {
    transform: 'translateY(0px)',
    overflow: 'clip',
    'box-shadow': pageCardShadow,
    'border-top-left-radius': '0px',
    'border-top-right-radius': '0px'
  });
  const strip = addStrip();
  const lowerFlags = raiseFlags(home);
  let at = 0;
  let animations: Animation[] = [];
  let watchRaf: number | null = null;
  let closed = false;
  let dropped = false;

  const dimAt = (y: number) => String(pageCardDim * (height > 0 ? Math.max(0, 1 - y / height) : 0));
  // At rest the status bar is the page's own colour, so its shade comes and goes over the bar's height of travel.
  const stripHeight = strip.offsetHeight || 1;
  const stripAt = (y: number) => String(Number(dimAt(y)) * Math.min(1, y / stripHeight));
  const shades = [...(dim ? [{ el: dim, opacityAt: dimAt }] : []), { el: strip, opacityAt: stripAt }];
  const place = (y: number) => {
    at = y;
    card.style.transform = `translateY(${y}px)`;
    // Square at rest, where the corners meet the status bar.
    const radius = `${Math.min(pageCardRadiusPx, y)}px`;
    card.style.setProperty('border-top-left-radius', radius);
    card.style.setProperty('border-top-right-radius', radius);
    for (const { el, opacityAt } of shades) el.style.opacity = opacityAt(y);
  };
  const stop = () => {
    const running = animations;
    animations = [];
    running.forEach(animation => {
      animation.cancel();
      releaseEffect(animation);
    });
  };
  const settle: LiftedPage['settle'] = (to, velocity, done) => {
    const from = at;
    const end = to === 'away' ? height + CLEARANCE_PX : 0;
    stop();
    const spring =
      typeof card.animate === 'function'
        ? springKeyframeStops(springs.pageCard, {
            distance: from - end,
            velocity: to === 'away' ? Math.max(velocity * 1000, LEAVE_PX_PER_S) : velocity * 1000,
            restDelta: REST_PX[to]
          })
        : null;
    if (!spring) {
      place(end);
      done();
      return;
    }
    // A quick flick up would carry the page past the top.
    const stops = spring.stops.map(({ offset, progress }) => ({
      offset,
      y: Math.max(0, from + (end - from) * progress)
    }));
    const { duration } = spring;
    const running = [
      releaseEffectWhenDone(
        card.animate(
          stops.map(({ offset, y }) => ({ offset, transform: `translateY(${y}px)` })),
          { duration }
        )
      ),
      ...shades.map(({ el, opacityAt }) =>
        releaseEffectWhenDone(
          el.animate(
            stops.map(({ offset, y }) => ({ offset, opacity: opacityAt(y) })),
            { duration }
          )
        )
      )
    ];
    // The corners square off as the page meets the status bar. Apart from the travel, which it would keep off the
    // compositor.
    if (to === 'rest') {
      running.push(
        releaseEffectWhenDone(
          card.animate(
            stops.map(({ offset, y }) => ({
              offset,
              borderTopLeftRadius: `${Math.min(pageCardRadiusPx, y)}px`,
              borderTopRightRadius: `${Math.min(pageCardRadiusPx, y)}px`
            })),
            { duration }
          )
        )
      );
    }
    animations = running;
    place(end);
    Promise.all(running.map(animation => animation.finished)).then(
      () => {
        if (animations !== running) return;
        animations = [];
        done();
      },
      () => undefined
    );
  };
  const drop = () => {
    if (dropped || closed) return;
    dropped = true;
    if (watchRaf !== null) {
      cancelAnimationFrame(watchRaf);
      watchRaf = null;
    }
    stop();
    undoCard();
    restore();
    strip.remove();
    lowerFlags(false);
  };

  place(0);
  return {
    height,
    place,
    settle,
    hold: () => {
      const { transform } = getComputedStyle(card);
      const y = transform && transform !== 'none' ? new DOMMatrixReadOnly(transform).m42 : at;
      stop();
      place(Math.max(0, y));
      return at;
    },
    drop,
    close: (onClose, onDone) => {
      beforeClose?.();
      onClose();
      const deadline = performance.now() + CLOSE_WAIT_MS;
      const watch = () => {
        watchRaf = null;
        if (dropped) return;
        if (left()) {
          closed = true;
          strip.remove();
          lowerFlags(true);
          setHomeBeneath(false);
          if (afterClose) {
            undoCard();
            afterClose();
          }
          onDone?.();
        } else if (performance.now() < deadline) watchRaf = requestAnimationFrame(watch);
        else
          settle('rest', 0, () => {
            drop();
            onDone?.();
          });
      };
      watch();
    }
  };
}

/** Lift a pushed page off the page it covers. Null when it covers none, or not the Home a close would land on. */
export function liftPage(page: HTMLElement, returnsHome: boolean): LiftedPage | null {
  const covered = coveredLayerOf(page);
  if (!covered || (returnsHome && !covered.querySelector('[data-tab-layout]'))) return null;
  if (returnsHome) flushSync(() => setHomeBeneath(true));
  const dim = covered.lastElementChild instanceof HTMLElement ? covered.lastElementChild : null;
  const undoCovered = restyle(covered, { transform: 'translateX(0px)' });
  const undoDim = dim ? restyle(dim, { opacity: '0' }) : null;
  const topBar = covered.querySelector<HTMLElement>('[data-tab-pane]:not([aria-hidden]) [data-home-actions]');
  return makeCard({
    card: page,
    dim,
    home: returnsHome || (topBar?.offsetHeight ?? 0) > 0,
    restore: () => {
      undoCovered();
      undoDim?.();
      if (returnsHome) setHomeBeneath(false);
    },
    left: () => !page.isConnected || page.hasAttribute('aria-hidden'),
    // Both pages are already where the return ends, so `MobilePageLayers` must not slide them there again.
    beforeClose: () => {
      const { width } = page.getBoundingClientRect();
      handOffSwipeBack({ leavingX: width, leavingEndX: width, coveredX: 0, dim: 0, duration: 0 });
    }
  });
}

/** Lift a Home page (Send, Swap) that has a step open off Overview, which is drawn under it in the same layer. */
export function liftStep(homePage: HTMLElement): LiftedPage | null {
  const layer = homePage.closest<HTMLElement>('[data-page-layer]');
  const dim = layer?.lastElementChild;
  if (!(dim instanceof HTMLElement)) return null;
  const before = homePage.getBoundingClientRect();
  document.body.toggleAttribute(HOME_ATTRIBUTE, true);
  flushSync(() => setHomeBeneath(true));
  // Home's top bar is back above the Home pages, which moves their box down: hold this one where it was.
  const undoPage = restyle(homePage, {
    'z-index': '70',
    top: `${before.top - homePage.getBoundingClientRect().top}px`,
    height: `${before.height}px`,
    bottom: 'auto'
  });
  // Over the tab bar (z-60), under the card.
  const undoDim = restyle(dim, { 'z-index': '65', opacity: '0' });
  const restore = () => {
    undoPage();
    undoDim();
    setHomeBeneath(false);
  };
  return makeCard({
    card: homePage,
    dim,
    home: true,
    restore,
    left: () => !homePage.isConnected || homePage.hasAttribute('inert'),
    afterClose: restore
  });
}
