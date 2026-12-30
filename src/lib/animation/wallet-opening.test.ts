import { joinDots, playPasscodeEntrance, startWalletOpening } from './wallet-opening';

interface Played {
  el: Element;
  keyframes: Keyframe[];
  animation: { cancel: jest.Mock; onfinish: (() => void) | null };
}

let played: Played[];
const animateDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'animate');

const boxOf = (el: Element) => {
  if (el.matches('[data-passcode-art]')) return new DOMRect(140, 90, 114, 120);
  if (el.matches('[data-card]')) return new DOMRect(16, 130, 370, 176);
  if (el.matches('[data-passcode-dots]')) return new DOMRect(119, 320, 164, 14);
  const dot = el.parentElement?.matches('[data-passcode-dots]') ? [...el.parentElement.children].indexOf(el) : -1;
  if (dot >= 0) return new DOMRect(119 + dot * 30, 320, 14, 14);
  return new DOMRect(0, 0, 402, 874);
};

beforeEach(() => {
  jest.useFakeTimers();
  played = [];
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true,
    value(this: Element, keyframes: Keyframe[]) {
      const animation = { cancel: jest.fn(), onfinish: null };
      played.push({ el: this, keyframes, animation });
      return animation;
    }
  });
  jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return boxOf(this);
  });
  jest.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return boxOf(this).width;
  });
  document.body.innerHTML = `
    <div id="cover"><img id="art" /></div>
    <div id="passcode">
      <img data-passcode-art="" />
      <h1 data-passcode-text="">Enter your passcode</h1>
      <div data-passcode-dots="">${'<span></span>'.repeat(6)}</div>
      <button id="one" data-testid="numpad-1" data-passcode-key="">1</button>
    </div>
    <div id="home"><div><div data-card="" aria-busy="true"></div></div><div id="tiles"></div></div>`;
});

afterEach(() => {
  if (animateDescriptor) Object.defineProperty(Element.prototype, 'animate', animateDescriptor);
  else Reflect.deleteProperty(Element.prototype, 'animate');
  jest.restoreAllMocks();
  jest.useRealTimers();
  document.body.innerHTML = '';
});

const get = (selector: string): HTMLElement => {
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`missing ${selector}`);
  return el;
};
const playedOn = (el: Element) => played.filter(p => p.el === el);
const stage = () => document.querySelector('body > [inert]');

describe('playPasscodeEntrance', () => {
  it('moves the art to its place, then shows the one there and removes the load screen', () => {
    expect(playPasscodeEntrance(get('#passcode'), get('#cover'), get('#art'))).toBe(true);
    const place = get('[data-passcode-art]');
    const [travel] = playedOn(get('#art'));
    expect(place.style.visibility).toBe('hidden');
    expect(travel?.keyframes.at(-1)?.transform).toMatch(/^translate\(140px, 90px\) scale\(0\.2835\d*\)$/);

    travel?.animation.onfinish?.();
    expect(place.style.visibility).toBe('');
    expect(document.querySelector('#cover')).toBeNull();
  });

  it('plays nothing when the art has no room on the passcode screen', () => {
    get('[data-passcode-art]').remove();
    expect(playPasscodeEntrance(get('#passcode'), get('#cover'), get('#art'))).toBe(false);
    expect(played).toHaveLength(0);
  });
});

describe('joinDots', () => {
  it('joins the six dots and parts them again after a wrong passcode', () => {
    const part = joinDots(get('#passcode'));
    const joined = played.slice();
    expect(joined).toHaveLength(7);

    part?.();
    joined.forEach(p => expect(p.animation.cancel).toHaveBeenCalledTimes(1));
    expect(played.at(-1)?.keyframes.at(-1)?.transform).toContain('scale(1)');
  });

  it('does nothing where Web Animations are missing', () => {
    Reflect.deleteProperty(Element.prototype, 'animate');
    expect(joinDots(get('#passcode'))).toBeNull();
    expect(startWalletOpening(get('#passcode'))).toBeNull();
    expect(stage()).toBeNull();
  });
});

describe('startWalletOpening', () => {
  it('keeps a picture of the screen that nothing can reach or find by id', () => {
    startWalletOpening(get('#passcode'));
    expect(stage()).toHaveAttribute('aria-hidden', 'true');
    expect(stage()?.querySelector('[id], [data-testid]')).toBeNull();
    expect(stage()).toHaveTextContent('Enter your passcode');
  });

  it('opens into the card once its balance is in, at the card’s own place, and clears up after', () => {
    const opening = startWalletOpening(get('#passcode'));
    opening?.openInto([get('#home > div'), get('#tiles')]);
    jest.advanceTimersByTime(120);
    expect(playedOn(get('#tiles'))).toHaveLength(0);

    get('[data-card]').removeAttribute('aria-busy');
    // The dots are still joining (none were joined on screen here), so the opening also waits for them.
    jest.advanceTimersByTime(900);
    expect(playedOn(get('#tiles'))).toHaveLength(1);
    const parts = played.filter(p => p.el.parentElement?.parentElement === stage() && p.keyframes.length > 2);
    expect(parts).toHaveLength(12);
    parts.forEach(p => expect(p.keyframes.at(-1)?.transform).toBe('translate(0px, 0px) scale(1, 1)'));

    played.forEach(p => p.animation.onfinish?.());
    expect(stage()).toBeNull();
  });

  it('does not wait for a balance that never loads', () => {
    startWalletOpening(get('#passcode'))?.openInto([get('#home > div'), get('#tiles')]);
    jest.advanceTimersByTime(1500);
    expect(playedOn(get('#tiles'))).toHaveLength(1);
  });

  it('removes everything when Home goes away before the dot opens', () => {
    const stop = startWalletOpening(get('#passcode'))?.openInto([get('#home > div'), get('#tiles')]);
    stop?.();
    jest.advanceTimersByTime(1500);
    expect(stage()).toBeNull();
    expect(playedOn(get('#tiles'))).toHaveLength(0);
  });

  it('fades out when it leads nowhere', () => {
    startWalletOpening(get('#passcode'))?.leave();
    played.at(-1)?.animation.onfinish?.();
    expect(stage()).toBeNull();
  });

  it('layers traveling art above the load screen and cancels prior dot animations', () => {
    expect(playPasscodeEntrance(get('#passcode'), get('#cover'), get('#art'))).toBe(true);
    expect(get('#art').style.zIndex).toBe('10002');

    joinDots(get('#passcode'));
    const firstBatch = played.filter(p => p.el.parentElement?.matches('[data-passcode-dots]'));
    joinDots(get('#passcode'));
    firstBatch.forEach(p => expect(p.animation.cancel).toHaveBeenCalled());
  });
});
