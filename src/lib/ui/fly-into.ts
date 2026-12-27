import { playSpring, springs } from 'lib/animation';
import { HOST_MODAL_LAYER } from 'lib/ui/host-modal';

/** The two parts that travel: a tab's icon and its name. */
export interface FlightParts {
  icon: HTMLElement;
  label: HTMLElement;
}

/** Frames to wait for the new page to lay its tab out before the flight gives up and fades. */
const TARGET_WAIT_FRAMES = 12;
/** The copy fades over the real tab once both are drawn in the same place. */
const LAND_FADE_MS = 90;
/** The name takes the tab's weight and colour on the way. */
const RESTYLE_MS = 240;

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where layout puts `el`. A tab bar slides its tabs with transforms, which a client rect would include. */
function restingBox(el: HTMLElement): Box {
  let x = 0;
  let y = 0;
  let node: HTMLElement | null = el;
  while (node) {
    x += node.offsetLeft - (node === el ? 0 : node.scrollLeft);
    y += node.offsetTop - (node === el ? 0 : node.scrollTop);
    const parent: Element | null = node.offsetParent;
    if (parent instanceof HTMLElement) {
      x += parent.clientLeft;
      y += parent.clientTop;
    }
    node = parent instanceof HTMLElement ? parent : null;
  }
  return { x: x - window.scrollX, y: y - window.scrollY, width: el.offsetWidth, height: el.offsetHeight };
}

const fontSize = (el: HTMLElement) => parseFloat(getComputedStyle(el).fontSize);

function lift(el: HTMLElement, layer: HTMLElement): { copy: HTMLElement; drawn: Node; box: Box; fontSize: number } {
  const { left: x, top: y, width, height } = el.getBoundingClientRect();
  const copy = document.createElement('div');
  Object.assign(copy.style, {
    position: 'absolute',
    left: `${x}px`,
    top: `${y}px`,
    width: `${width}px`,
    height: `${height}px`,
    transformOrigin: '0 0',
    willChange: 'transform'
  });
  const drawn = el.cloneNode(true);
  copy.append(drawn);
  layer.append(copy);
  return { copy, drawn, box: { x, y, width, height }, fontSize: fontSize(el) };
}

function fadeOut(layer: HTMLElement) {
  if (typeof layer.animate !== 'function') {
    layer.remove();
    return;
  }
  const fade = layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration: LAND_FADE_MS, fill: 'forwards' });
  fade.onfinish = () => layer.remove();
  fade.oncancel = () => layer.remove();
}

/**
 * Carries an icon and its name from where they are drawn into the tab they open, so a person sees where the tap took
 * them. `target` is read each frame until the page has drawn that tab. The tab's own icon and name stay hidden until
 * the copies land, so nothing is on screen twice; with no tab to land in, the copies fade where they are.
 */
export function flyInto(source: FlightParts, target: () => FlightParts | null): void {
  const layer = document.createElement('div');
  layer.setAttribute('aria-hidden', 'true');
  layer.className = `pointer-events-none fixed inset-0 ${HOST_MODAL_LAYER}`;
  const parts = [lift(source.icon, layer), lift(source.label, layer)];
  document.body.append(layer);
  source.icon.style.visibility = 'hidden';
  source.label.style.visibility = 'hidden';

  let waited = 0;
  const start = () => {
    const found = target();
    if (!found) {
      waited += 1;
      if (waited < TARGET_WAIT_FRAMES) requestAnimationFrame(start);
      else fadeOut(layer);
      return;
    }
    const hidden = [found.icon, found.label];
    const land = () => {
      hidden.forEach(el => el.style.removeProperty('filter'));
      fadeOut(layer);
    };
    let flying = parts.length;
    const landed = () => {
      flying -= 1;
      if (flying === 0) land();
    };
    hidden.forEach((el, index) => {
      const part = parts[index];
      if (!part) return;
      const { copy, drawn, box } = part;
      const to = restingBox(el);
      // Text is matched by its type size, since the two line heights differ, and then centred on the tab's line.
      const size = index === 0 ? to.height / box.height : fontSize(el) / part.fontSize;
      const scale = Number.isFinite(size) && size > 0 ? size : 1;
      const dx = to.x - box.x;
      const dy = to.y + (to.height - box.height * scale) / 2 - box.y;
      const distance = Math.max(1, Math.hypot(dx, dy));
      // The tab bar's own motion writes these elements' opacity and visibility, so the filter hides them.
      el.style.filter = 'opacity(0)';
      if (el === found.label && drawn instanceof HTMLElement) {
        const { fontWeight, color, letterSpacing } = getComputedStyle(el);
        drawn.style.transition = ['font-weight', 'color', 'letter-spacing']
          .map(name => `${name} ${RESTYLE_MS}ms`)
          .join();
        drawn.style.letterSpacing = `${(parseFloat(letterSpacing) || 0) / scale}px`;
        drawn.style.fontWeight = fontWeight;
        drawn.style.color = color;
      }
      const flight = playSpring(
        copy,
        springs.standard,
        distance,
        0,
        left => {
          const done = 1 - left / distance;
          return { transform: `translate(${dx * done}px, ${dy * done}px) scale(${1 + (scale - 1) * done})` };
        },
        'px'
      );
      if (flight) {
        flight.onfinish = landed;
        flight.oncancel = landed;
      } else landed();
    });
  };
  requestAnimationFrame(start);
}
