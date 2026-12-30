/**
 * The app opening: load screen to passcode, passcode to Home, with something carried over each time.
 *
 * - `playPasscodeEntrance`: the load screen's art shrinks into its place over the title and the keys rise in.
 * - `joinDots`: the six dots become one, which breathes while the vault opens.
 * - `startWalletOpening`: a copy of the passcode screen outlives it, its keys leave, and the dot opens into the
 *   balance card.
 *
 * All of it is Web Animations on `transform` and `opacity`: the vault opening and Home's first mount hold the main
 * thread, and anything stepped from JavaScript would stall there. That is why the card is not drawn as one box:
 * scaling one would squash its corners, and an animated `clip-path` does not run on the compositor.
 */
import type { Transition } from 'framer-motion';

import { currentScale, releaseEffect, releaseEffectWhenDone, springKeyframes } from './compositor';
import { durations } from './durations';
import { easings } from './easings';
import { playHomeReveal } from './home-reveal';
import { springs } from './springs';

const JOIN = { scale: 1.7, breath: 1.18, breathMs: 1000 } as const;

const ENTRANCE = { textDelayMs: 280, keysDelayMs: 330, rowMs: 50, rise: 24 } as const;

/** From the moment the dot starts to open, in ms. */
const OPEN = { chromeDelayMs: 160, piecesDelayMs: 200, cardDelayMs: 430, cardMs: 140 } as const;

/** How long the keys get to leave before the dot opens, and how long it then waits for the balance, in ms. */
const HOLD = { keysMs: 80, balanceMs: 160 } as const;

const softOut = `cubic-bezier(${easings.easeOutCubic.join(', ')})`;

const mix = (from: number, to: number, progress: number) => from + (to - from) * progress;

const activeAnimations = new WeakMap<Element, Animation>();

function trackAnimation(animation: Animation, el?: Element): Animation {
  if (el) {
    const previous = activeAnimations.get(el);
    if (previous) {
      previous.cancel();
      releaseEffect(previous);
    }
    activeAnimations.set(el, animation);
  }
  return releaseEffectWhenDone(animation);
}

/** `frame` along a spring from 0 to 1, solved to half a pixel over `distance`. */
function play(el: HTMLElement, spring: Transition, distance: number, frame: (progress: number) => Keyframe): Animation {
  const sampled = springKeyframes(
    spring,
    0,
    Math.max(distance, 1),
    value => frame(value / Math.max(distance, 1)),
    'px'
  );
  return trackAnimation(
    el.animate(sampled?.keyframes ?? [frame(1)], {
      duration: sampled?.duration ?? 0,
      easing: 'linear',
      fill: 'both'
    }),
    el
  );
}

const all = (scope: ParentNode, selector: string) => Array.from(scope.querySelectorAll<HTMLElement>(selector));

/** Rows of the keypad, top to bottom, by where the keys are drawn. */
function rowOf(keys: readonly HTMLElement[]): number[] {
  const tops = keys.map(
    key => key.offsetTop + (key.offsetParent instanceof HTMLElement ? key.offsetParent.offsetTop : 0)
  );
  const rows = [...new Set(tops)].sort((a, b) => a - b);
  return tops.map(top => rows.indexOf(top));
}

/**
 * The load screen becomes the passcode screen. `cover` is the load screen, drawn over `passcode`, and is removed at
 * the end. False, with nothing played, when the passcode screen has no room for the art.
 */
export function playPasscodeEntrance(passcode: HTMLElement, cover: HTMLElement, art: HTMLElement): boolean {
  const place = passcode.querySelector<HTMLElement>('[data-passcode-art]');
  const from = art.getBoundingClientRect();
  const to = place?.getBoundingClientRect();
  if (!place || !to || to.width === 0 || from.width === 0) return false;

  // Drawn from the large picture throughout, so it is sharp at both ends.
  place.style.visibility = 'hidden';
  Object.assign(art.style, {
    position: 'fixed',
    zIndex: '10002',
    left: `${from.left}px`,
    top: `${from.top}px`,
    width: `${from.width}px`,
    transform: 'none',
    transformOrigin: '0 0'
  });
  trackAnimation(
    cover.animate([{ backgroundColor: getComputedStyle(cover).backgroundColor }, { backgroundColor: 'transparent' }], {
      duration: durations.fast * 1000,
      fill: 'forwards'
    })
  );
  const travel = play(art, springs.loadArt, from.width, progress => ({
    transform: `translate(${(to.left - from.left) * progress}px, ${(to.top - from.top) * progress}px) scale(${mix(1, to.width / from.width, progress)})`
  }));
  travel.onfinish = () => {
    place.style.visibility = '';
    cover.remove();
  };

  const rise = (el: HTMLElement, delay: number) =>
    trackAnimation(
      el.animate(
        [
          { opacity: 0, transform: `translateY(${ENTRANCE.rise}px)` },
          { opacity: 1, transform: 'translateY(0)' }
        ],
        { duration: durations.slow * 1000, delay, easing: softOut, fill: 'backwards' }
      )
    );
  all(passcode, '[data-passcode-text], [data-passcode-dots]').forEach((el, index) =>
    rise(el, ENTRANCE.textDelayMs + index * ENTRANCE.rowMs)
  );
  const keys = all(passcode, '[data-passcode-key]');
  const rows = rowOf(keys);
  keys.forEach((key, index) => rise(key, ENTRANCE.keysDelayMs + (rows[index] ?? 0) * ENTRANCE.rowMs));
  return true;
}

/** Joins the entered dots into one that breathes. Returns what parts them again; null where nothing can play. */
export function joinDots(passcode: HTMLElement): (() => void) | null {
  const row = passcode.querySelector<HTMLElement>('[data-passcode-dots]');
  if (!row || typeof row.animate !== 'function') return null;
  const middle = row.offsetWidth / 2;
  const dots = Array.from(row.children).filter((dot): dot is HTMLElement => dot instanceof HTMLElement);
  const frames = dots.map(dot => {
    const travel = middle - (dot.offsetLeft - row.offsetLeft + dot.offsetWidth / 2);
    return (progress: number): Keyframe => ({
      transform: `translateX(${travel * progress}px) scale(${mix(1, JOIN.scale, progress)})`
    });
  });
  const joining = dots.map((dot, index) => play(dot, springs.morphExpand, middle, frames[index] ?? (() => ({}))));
  const breath = trackAnimation(
    row.animate([{ transform: 'scale(1)' }, { transform: `scale(${JOIN.breath})` }, { transform: 'scale(1)' }], {
      duration: JOIN.breathMs,
      delay: durations.slow * 1000,
      iterations: Infinity,
      easing: 'ease-in-out'
    }),
    row
  );
  return () => {
    activeAnimations.delete(row);
    breath.cancel();
    joining.forEach((animation, index) => {
      const dot = dots[index];
      if (dot) activeAnimations.delete(dot);
      animation.cancel();
    });
    dots.forEach((dot, index) =>
      play(dot, springs.morphCollapse, middle, progress => frames[index]?.(1 - progress) ?? {})
    );
  };
}

export interface WalletOpening {
  /** Opens the dot into the first of Home's `pieces`, the balance card's, with the rest rising after it. */
  openInto: (pieces: readonly HTMLElement[]) => () => void;
  /** Fades out: the unlock led to a page other than Home. */
  leave: () => void;
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
}

/** A rounded box between two sizes whose corners stay round: four discs and two bars, each only moved and scaled. */
function roundedBox(from: Box, to: Box, paint: (part: HTMLElement) => void) {
  const group = document.createElement('div');
  const parts: { el: HTMLElement; frame: (progress: number) => Keyframe }[] = [];
  const add = (
    size: (box: Box) => { width: number; height: number },
    centre: (box: Box) => { x: number; y: number },
    disc: boolean
  ) => {
    const el = document.createElement('div');
    const [start, end] = [size(from), size(to)];
    const [origin, rest] = [centre(from), centre(to)];
    Object.assign(el.style, {
      position: 'absolute',
      left: `${rest.x - end.width / 2}px`,
      top: `${rest.y - end.height / 2}px`,
      width: `${end.width}px`,
      height: `${end.height}px`,
      borderRadius: disc ? '50%' : '0'
    });
    paint(el);
    group.append(el);
    parts.push({
      el,
      frame: progress => ({
        transform: `translate(${mix(origin.x - rest.x, 0, progress)}px, ${mix(origin.y - rest.y, 0, progress)}px) scale(${mix(start.width / end.width, 1, progress)}, ${mix(start.height / end.height, 1, progress)})`
      })
    });
  };
  const middle = (box: Box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
  add(box => ({ width: box.width, height: box.height - 2 * box.radius }), middle, false);
  add(box => ({ width: box.width - 2 * box.radius, height: box.height }), middle, false);
  for (const right of [false, true]) {
    for (const bottom of [false, true]) {
      add(
        box => ({ width: 2 * box.radius, height: 2 * box.radius }),
        box => ({
          x: right ? box.x + box.width - box.radius : box.x + box.radius,
          y: bottom ? box.y + box.height - box.radius : box.y + box.radius
        }),
        true
      );
    }
  }
  return { group, parts };
}

/**
 * Called as the passcode screen is about to go: keeps a picture of it on screen and sends its keys away. Null
 * where nothing can play.
 */
export function startWalletOpening(passcode: HTMLElement): WalletOpening | null {
  const row = passcode.querySelector<HTMLElement>('[data-passcode-dots]');
  if (!row || typeof row.animate !== 'function') return null;
  const at = passcode.getBoundingClientRect();
  const rowAt = row.getBoundingClientRect();
  const centre = { x: rowAt.left + rowAt.width / 2, y: rowAt.top + rowAt.height / 2 };
  const breath = currentScale(row);
  const dotsAt = Array.from(row.children).map(dot => dot.getBoundingClientRect());
  const size = (row.firstElementChild instanceof HTMLElement ? row.firstElementChild.offsetWidth : 0) * JOIN.scale;
  const radius = (size * breath) / 2;
  const title = passcode.querySelector('[data-passcode-text]');
  const ink = getComputedStyle(title ?? row).color;

  const stage = document.createElement('div');
  stage.setAttribute('aria-hidden', 'true');
  stage.setAttribute('inert', '');
  Object.assign(stage.style, { position: 'fixed', inset: '0', zIndex: '9000', overflow: 'hidden' });

  const copyNode = passcode.cloneNode(true);
  if (!(copyNode instanceof HTMLElement)) return null;
  const copy = copyNode;
  const liveParts = all(passcode, '[data-passcode-text], [data-passcode-key]');
  all(copy, '[data-passcode-text], [data-passcode-key]').forEach((el, index) => {
    const source = liveParts[index];
    if (!source) return;
    const style = getComputedStyle(source);
    if (style.opacity) el.style.opacity = style.opacity;
    if (style.transform && style.transform !== 'none') el.style.transform = style.transform;
  });
  [copy, ...all(copy, '[id], [data-testid]')].forEach(el => {
    el.removeAttribute('id');
    el.removeAttribute('data-testid');
  });
  const page = document.createElement('div');
  Object.assign(page.style, {
    position: 'absolute',
    inset: '0',
    backgroundColor: getComputedStyle(passcode).backgroundColor
  });
  Object.assign(copy.style, {
    position: 'absolute',
    left: `${at.left}px`,
    top: `${at.top}px`,
    width: `${at.width}px`,
    height: `${at.height}px`
  });
  all(copy, '[data-passcode-dots]').forEach(el => (el.style.visibility = 'hidden'));
  page.append(copy);
  stage.append(page);

  // The dots carry on from wherever they are drawn; after a passcode they are one already, and after Face ID not yet.
  let ready = 0;
  const joinedFrom = performance.now();
  const dots = dotsAt.map(dotAt => {
    const dot = document.createElement('div');
    const x = dotAt.left + dotAt.width / 2;
    Object.assign(dot.style, {
      position: 'absolute',
      left: `${centre.x - radius}px`,
      top: `${centre.y - radius}px`,
      width: `${radius * 2}px`,
      height: `${radius * 2}px`,
      borderRadius: '50%',
      backgroundColor: ink
    });
    stage.append(dot);
    if (Math.abs(x - centre.x) > 1) {
      const joining = play(dot, springs.morphExpand, Math.abs(x - centre.x), progress => ({
        transform: `translateX(${(x - centre.x) * (1 - progress)}px) scale(${mix(dotAt.width / (radius * 2), 1, progress)})`
      }));
      ready = Math.max(ready, Number(joining.effect?.getComputedTiming().endTime ?? 0));
    }
    return dot;
  });
  document.body.append(stage);

  const sendKeysAway = () => {
    all(copy, '[data-passcode-text]').forEach(el =>
      trackAnimation(
        el.animate([{ opacity: el.style.opacity || '1' }, { opacity: 0 }], {
          duration: durations.fast * 1000,
          easing: softOut,
          fill: 'both'
        }),
        el
      )
    );
    all(copy, '[data-passcode-key]').forEach(el => {
      const fromTransform = el.style.transform || 'translateY(0) scale(1)';
      trackAnimation(
        el.animate(
          [
            { opacity: el.style.opacity || getComputedStyle(el).opacity || '1', transform: fromTransform },
            { opacity: 0, transform: 'translateY(10px) scale(0.92)' }
          ],
          { duration: durations.fast * 1000, easing: softOut, fill: 'both' }
        ),
        el
      );
    });
  };

  const leave = () => {
    const exit = trackAnimation(
      stage.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: durations.fast * 1000,
        easing: 'ease-out',
        fill: 'forwards'
      })
    );
    exit.onfinish = () => stage.remove();
  };

  const openInto = (pieces: readonly HTMLElement[]) => {
    const [first, ...rest] = pieces;
    const card = first?.firstElementChild;
    if (!first || !card || card.getBoundingClientRect().width === 0) {
      leave();
      return playHomeReveal(pieces);
    }
    const stops: (() => void)[] = [];
    let frame = 0;
    // The card grows a little as the balance loads: waiting a moment for it opens the dot at the card's last size.
    const begin = () => {
      sendKeysAway();
      const began = performance.now();
      const hold = Math.max(ready - (began - joinedFrom), HOLD.keysMs);
      const tick = () => {
        const waited = performance.now() - began;
        const loading = card.getAttribute('aria-busy') === 'true';
        if (waited >= hold && (!loading || waited >= hold + HOLD.balanceMs)) stops.push(open(first, card, rest));
        else frame = requestAnimationFrame(tick);
      };
      tick();
    };
    // Home's first paint takes longer than a frame. Started before it, the opening would lose its first part, so
    // the passcode's picture covers Home until that paint is done.
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(begin);
    });
    return () => {
      cancelAnimationFrame(frame);
      stops.forEach(stop => stop());
      stage.remove();
    };
  };

  const open = (first: HTMLElement, card: Element, rest: readonly HTMLElement[]) => {
    const cardAt = card.getBoundingClientRect();
    const look = getComputedStyle(card);
    const to: Box = {
      x: cardAt.left,
      y: cardAt.top,
      width: cardAt.width,
      height: cardAt.height,
      radius: parseFloat(look.borderTopLeftRadius) || radius
    };
    const from: Box = {
      x: centre.x - radius,
      y: centre.y - radius,
      width: radius * 2,
      height: radius * 2,
      radius
    };
    const running: Animation[] = [];
    const fade = (el: HTMLElement, duration: number, delay: number, on = false) => {
      const animation = trackAnimation(
        el.animate([{ opacity: on ? 0 : 1 }, { opacity: on ? 1 : 0 }], {
          duration,
          delay,
          easing: 'ease-out',
          fill: on ? 'backwards' : 'both'
        })
      );
      running.push(animation);
      return animation;
    };

    // The card's colour can be see-through (dark theme): over the page colour, overlapping parts match.
    const boxes = [
      roundedBox(from, to, part => {
        part.style.backgroundColor = page.style.backgroundColor;
        part.style.backgroundImage = `linear-gradient(${look.backgroundColor}, ${look.backgroundColor})`;
      }),
      roundedBox(from, to, part => {
        part.style.backgroundColor = ink;
      })
    ];
    dots.forEach(dot => dot.remove());
    boxes.forEach(({ group, parts }) => {
      stage.append(group);
      parts.forEach(({ el, frame }) => running.push(play(el, springs.walletOpen, to.width, frame)));
    });
    const [colour, dark] = boxes;
    if (dark) fade(dark.group, durations.normal * 1000, 40);
    fade(page, durations.fast * 1000, 0);
    if (colour) {
      fade(colour.group, OPEN.cardMs, OPEN.cardDelayMs + OPEN.cardMs / 2).onfinish = () => stage.remove();
    }
    fade(first, OPEN.cardMs, OPEN.cardDelayMs, true);
    const cancelRest = playHomeReveal(rest, OPEN.piecesDelayMs);
    const chrome = (selector: string, offset: string) => {
      const el = document.querySelector<HTMLElement>(selector);
      if (!el) return;
      running.push(
        trackAnimation(
          el.animate(
            [
              { opacity: 0, transform: `translateY(${offset})` },
              { opacity: 1, transform: 'translateY(0)' }
            ],
            {
              duration: durations.slow * 1000,
              delay: OPEN.chromeDelayMs,
              easing: softOut,
              fill: 'backwards'
            }
          )
        )
      );
    };
    chrome('[data-home-actions]', '-14px');
    chrome('[data-tabbar-footer]', '60px');

    return () => {
      running.forEach(animation => {
        animation.cancel();
        releaseEffect(animation);
      });
      cancelRest();
    };
  };

  return { openInto, leave };
}
