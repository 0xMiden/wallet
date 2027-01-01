import { durations, easings, releaseEffect, releaseEffectWhenDone, springKeyframes, springs } from 'lib/animation';

/**
 * Carries a flow's values from one screen to the next: the recipient moves up into the amount step's
 * header, the amount shrinks into the review's hero, and back again, while the rest of the screen fades.
 *
 * A screen marks a value with `data-carry="<name>"`; two screens that mark the same name share it. A
 * value whose text differs between them is not carried (it fades like the rest), except out of or into
 * a text field, which may hold the long form of what the other screen shows short. `data-carry-lead`
 * carries only the text before the first space (an amount), and its rest (the unit) fades beside it.
 *
 * A value can also be a picture (a token's logo, a transaction's icon): a marked element that holds an image or a
 * drawing and no text. It is carried while both screens show the same image, or mark the same `data-carry-value`.
 *
 * `data-carry-tint` marks a number, inside a carried amount, drawn in a colour of its own (an outgoing amount's red):
 * the copy's number changes from one side's colour to the other's on the way.
 *
 * What moves is a copy on a layer of its own; the real elements are hidden until it lands, so taps,
 * focus and screen readers only ever meet the real screen.
 */

interface CarriedValue {
  name: string;
  el: HTMLElement;
  /** Null for a text field: the other side's text is drawn there. The image's address for a picture, or '' for a drawing. */
  text: string | null;
  /** Optional canonical numeric value so grouped ("1,250") and ungrouped ("1250") amounts match. */
  value?: string;
  picture: boolean;
  /** A picture's snapshot dimensions so disconnected sources never collapse to 0x0. */
  width?: number;
  height?: number;
  tail: string;
  /** The text's left edge, centre and middle, in viewport px. */
  left: number;
  centerX: number;
  centerY: number;
  /** A picture's width. */
  fontSize: number;
  letterSpacing: number;
  fontFamily: string;
  fontWeight: string;
  color: string;
  /** The number's own colour, where it has one. */
  tint?: string;
}

export type CarrySnapshot = CarriedValue[];

const FADE_OUT_MS = 120;
const px = (value: string): number => parseFloat(value) || 0;

// The element that sets the text's style: a wrapper with one element in it leaves that to its child.
function styledElement(el: HTMLElement): Element {
  let styled: Element = el;
  while (styled.childNodes.length === 1 && styled.firstElementChild) styled = styled.firstElementChild;
  return styled;
}

function read(el: HTMLElement): CarriedValue | null {
  const style = getComputedStyle(styledElement(el));
  const name = el.dataset.carry;
  if (!name || style.visibility === 'hidden') return null;
  const fontSize = px(style.fontSize);
  const base = {
    name,
    el,
    picture: false,
    fontSize,
    letterSpacing: px(style.letterSpacing),
    fontFamily: style.fontFamily,
    fontWeight: style.fontWeight,
    color: style.color
  };
  if (el instanceof HTMLTextAreaElement) {
    if (!el.value) return null;
    const box = el.getBoundingClientRect();
    const left = box.left + px(style.paddingLeft);
    const line = px(style.lineHeight) || fontSize * 1.2;
    return { ...base, text: null, tail: '', left, centerX: left, centerY: box.top + px(style.paddingTop) + line / 2 };
  }
  const full = el.textContent ?? '';
  const image = full ? null : el.querySelector('img, svg');
  if (image) {
    const box = el.getBoundingClientRect();
    if (!box.width) return null;
    return {
      ...base,
      text: image instanceof HTMLImageElement ? image.src : '',
      value: el.dataset.carryValue,
      picture: true,
      width: el.offsetWidth || box.width,
      height: el.offsetHeight || box.height,
      tail: '',
      fontSize: box.width,
      left: box.left,
      centerX: box.left + box.width / 2,
      centerY: box.top + box.height / 2
    };
  }
  const tinted = el.querySelector('[data-carry-tint]');
  const range = document.createRange();
  range.selectNodeContents(el);
  let text = full;
  const node = el.firstChild;
  const leadMatch = el.dataset.carryLead !== undefined ? /^([\d.,\u00a0\u202f\s]*\d)\s+(.+)$/.exec(full) : null;
  const lead = leadMatch?.[1];
  const split = lead ? lead.length : -1;
  if (lead && split > 0 && node instanceof Text && node.length >= split) {
    text = lead;
    range.setStart(node, 0);
    range.setEnd(node, split);
  }
  const box = range.getBoundingClientRect();
  // Nothing drawn, or wrapped onto a second line: a one-line copy would not match it.
  if (!text || !box.width || box.height > fontSize * 2) return null;
  return {
    ...base,
    text,
    value: el.dataset.carryValue,
    tint: tinted ? getComputedStyle(tinted).color : undefined,
    tail: full.slice(text.length),
    left: box.left,
    centerX: box.left + box.width / 2,
    centerY: box.top + box.height / 2
  };
}

/** Where every carried value of a screen is drawn right now. */
export function snapshotCarried(root: HTMLElement): CarrySnapshot {
  return Array.from(root.querySelectorAll<HTMLElement>('[data-carry]')).flatMap(el => read(el) ?? []);
}

function copyOfText(drawn: CarriedValue, text: string, size: number): HTMLElement {
  const copy = document.createElement('span');
  copy.textContent = text;
  copy.style.cssText = 'position:absolute;left:0;top:0;white-space:pre;line-height:1;will-change:transform';
  copy.style.fontFamily = drawn.fontFamily;
  copy.style.fontWeight = drawn.fontWeight;
  copy.style.fontSize = `${size}px`;
  copy.style.letterSpacing = `${(drawn.letterSpacing * size) / drawn.fontSize}px`;
  copy.style.color = drawn.color;
  return copy;
}

/** Gives the copy's number (the text before the first space) an element of its own, to take its own colour. */
function splitNumber(copy: HTMLElement): HTMLElement {
  const [number = ''] = (copy.textContent ?? '').split(' ');
  const el = document.createElement('span');
  el.textContent = number;
  copy.replaceChildren(el, (copy.textContent ?? '').slice(number.length));
  return el;
}

function copyOfPicture(drawn: CarriedValue): HTMLElement {
  const copy = document.createElement('span');
  copy.style.cssText = 'position:absolute;left:0;top:0;display:flex;will-change:transform';
  const picture = drawn.el.cloneNode(true);
  copy.append(picture);
  if (picture instanceof HTMLElement) {
    picture.removeAttribute('data-carry');
    // Placed by the copy: the overlap it has in its own row would shift it.
    picture.style.margin = '0';
    // At the size it had at snapshot time: disconnected sources report 0x0 and parents' sizes leak file dimensions.
    picture.style.width = `${drawn.width ?? drawn.el.offsetWidth}px`;
    picture.style.height = `${drawn.height ?? drawn.el.offsetHeight}px`;
  }
  // Drawn in the frame it is added, or the logo blinks as it takes off.
  copy.querySelectorAll('img').forEach(image => (image.decoding = 'sync'));
  return copy;
}

function normalizeCarryValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.includes('.')) return trimmed;
  return trimmed.replace(/\.?0+$/, '');
}

/** Whether a value flies from one place to the other: the same name, and the same text unless a field holds it. */
function carries(start: CarriedValue, end: CarriedValue): boolean {
  if (start.name !== end.name) return false;
  if (start.text === null || end.text === null) return true;
  if (start.value !== undefined && end.value !== undefined) {
    return normalizeCarryValue(start.value) === normalizeCarryValue(end.value);
  }
  // Two drawings have no address to compare: only a shared value says they are the same.
  return start.text === end.text && !(start.picture && !start.text);
}

let landCurrent: (() => void) | undefined;

/** Ends the flight in progress, with every real element back in place. */
export function landCarried(): void {
  landCurrent?.();
}

/** Flies the values `from` had into the places `to` gives them. `ghost` is the leaving screen, fading out. */
export function flyCarried(from: CarrySnapshot, to: HTMLElement, ghost?: HTMLElement): void {
  landCarried();
  if (typeof to.animate !== 'function') {
    ghost?.remove();
    return;
  }
  const layer = document.createElement('div');
  layer.setAttribute('aria-hidden', 'true');
  layer.dataset.carryLayer = '';
  layer.style.cssText = 'position:fixed;inset:0;z-index:70;overflow:hidden;pointer-events:none';
  const hidden: HTMLElement[] = [];
  const animations: Animation[] = [];
  const play = (el: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) => {
    animations.push(releaseEffectWhenDone(el.animate(keyframes, { fill: 'both', ...options })));
  };

  if (ghost) {
    // Under the copies, or the values stay covered until the picture has faded.
    ghost.style.zIndex = '0';
    layer.append(ghost);
    play(ghost, [{ opacity: 1 }, { opacity: 0 }], { duration: FADE_OUT_MS, easing: 'ease-out' });
  }

  for (const end of snapshotCarried(to)) {
    const start = from.find(value => value.name === end.name);
    // The side that shows the value as text says how it is drawn; a field only gives its place.
    const drawn = end.text === null ? start : end;
    if (!start || !drawn || drawn.text === null) continue;
    if (!carries(start, end)) continue;

    // Drawn at the larger of its two sizes and only ever scaled down, so it stays sharp.
    const size = Math.max(start.fontSize, end.fontSize);
    const copy = drawn.picture
      ? copyOfPicture(start.fontSize > end.fontSize ? start : end)
      : copyOfText(drawn, drawn.text, size);
    const tinted = !drawn.picture && (start.tint || end.tint) ? splitNumber(copy) : null;
    layer.append(copy);
    if (!layer.isConnected) document.body.append(layer);

    const box = copy.getBoundingClientRect();
    const byLeft = start.text === null || end.text === null;
    copy.style.transformOrigin = byLeft ? '0 50%' : '50% 50%';
    const place = (value: CarriedValue) => ({
      x: byLeft ? value.left : value.centerX - box.width / 2,
      y: value.centerY - box.height / 2,
      scale: value.fontSize / size
    });
    const a = place(start);
    const b = place(end);
    const mix = (p: number, x: number, y: number) => x + (y - x) * p;
    const flight = springKeyframes(
      springs.standard,
      0,
      1,
      p => ({
        transform: `translate(${mix(p, a.x, b.x)}px, ${mix(p, a.y, b.y)}px) scale(${mix(p, a.scale, b.scale)})`
      }),
      'scale'
    );
    if (!flight) {
      copy.remove();
      continue;
    }
    play(copy, flight.keyframes, { duration: flight.duration, easing: 'linear' });

    if (tinted) {
      const colors = [{ color: start.tint ?? start.color }, { color: end.tint ?? end.color }];
      play(tinted, colors, { duration: durations.normal * 1000, easing: 'ease-out' });
    }

    const tail = end.tail || start.tail;
    if (tail) {
      const rest = document.createElement('span');
      rest.textContent = tail;
      rest.style.cssText = 'position:absolute;left:100%;top:0;white-space:pre';
      copy.append(rest);
      const shown = end.tail ? [0, 0, 1] : [1, 0, 0];
      play(
        rest,
        shown.map((opacity, i) => ({ opacity, offset: i / 2 })),
        { duration: flight.duration }
      );
    }
    if (end.text === null) {
      // Into a field: its full text comes up as the short one arrives over the same first letters.
      play(end.el, [{ opacity: 0 }, { opacity: 0, offset: 0.4 }, { opacity: 1 }], { duration: flight.duration });
      play(copy, [{ opacity: 1 }, { opacity: 1, offset: 0.4 }, { opacity: 0 }], { duration: flight.duration });
    } else {
      hidden.push(end.el);
    }
    if (start.el.isConnected && start.text !== null) hidden.push(start.el);
  }
  if (ghost && !layer.isConnected) document.body.append(layer);

  // By opacity, not visibility: WebKit does not redraw a clipped (`truncate`) element whose visibility comes
  // back, so the value stayed blank after the copy landed.
  for (const el of hidden) el.style.opacity = '0';
  for (const el of to.querySelectorAll<HTMLElement>('[data-carry-grow]')) {
    play(
      el,
      [
        { opacity: 0, transform: 'scale(0.6)' },
        { opacity: 1, transform: 'scale(1)' }
      ],
      {
        duration: durations.normal * 1000,
        delay: 60,
        easing: `cubic-bezier(${easings.easeOutCubic.join(',')})`
      }
    );
  }

  let landed = false;
  const land = () => {
    if (landed) return;
    landed = true;
    if (landCurrent === land) landCurrent = undefined;
    for (const el of hidden) el.style.opacity = '';
    for (const animation of animations) {
      animation.cancel();
      releaseEffect(animation);
    }
    layer.remove();
  };
  landCurrent = land;
  void Promise.all(animations.map(animation => animation.finished)).then(land, land);
}

/**
 * A picture of a leaving screen, drawn exactly over it. It stands in from the moment the screen starts to
 * leave, since the bars around a flow come and go with its steps and would move the real one first.
 */
export function ghostOf(root: HTMLElement): HTMLElement | null {
  const box = root.getBoundingClientRect();
  const copy = root.cloneNode(true);
  if (!(copy instanceof HTMLElement) || !box.width) return null;
  const fields = root.querySelectorAll('textarea');
  copy.querySelectorAll('textarea').forEach((field, i) => (field.value = fields[i]?.value ?? ''));
  const scrolled = root.querySelector('[data-home-pane-body]')?.scrollTop ?? 0;
  const body = copy.querySelector<HTMLElement>('[data-home-pane-body]');
  if (body && scrolled) body.style.transform = `translateY(${-scrolled}px)`;
  for (const el of copy.querySelectorAll<HTMLElement>('[id], [data-testid]')) {
    el.removeAttribute('id');
    el.removeAttribute('data-testid');
  }
  copy.toggleAttribute('inert', true);
  copy.setAttribute('aria-hidden', 'true');
  copy.style.cssText += `;position:fixed;z-index:70;pointer-events:none;left:${box.left}px;top:${box.top}px;width:${box.width}px;height:${box.height}px`;
  return copy;
}

/** Leaves out of the picture what the next screen carries on: the values in flight and the footer's button. */
export function hideCarriedIn(ghost: HTMLElement, from: CarrySnapshot, to: CarrySnapshot): void {
  const flying = from.filter(start => to.some(end => carries(start, end)));
  ghost.querySelectorAll<HTMLElement>('[data-flow-footer]').forEach(el => (el.style.visibility = 'hidden'));
  ghost.querySelectorAll<HTMLElement>('[data-carry]').forEach(el => {
    // A field keeps its long text, fading, under the short copy that leaves it.
    if (!(el instanceof HTMLTextAreaElement) && flying.some(value => value.name === el.dataset.carry)) {
      el.style.visibility = 'hidden';
    }
  });
}
