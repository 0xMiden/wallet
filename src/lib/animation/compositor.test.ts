import { act, renderHook } from '@testing-library/react';

import * as animation from 'lib/animation';

import * as compositor from './compositor';
import { springKeyframeStops } from './spring-easing';
import { springs } from './springs';

const { cancelSpring, currentScale, playSpring, springKeyframes, useCompositorPress } = compositor;

interface Played {
  element: Element;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  cancel: jest.Mock;
  effect: unknown;
  dispatch: (type: 'finish' | 'cancel') => void;
  listeners: Map<string, Set<() => void>>;
}

const played: Played[] = [];

// jsdom has no DOMMatrixReadOnly; this reads the 2D part of a matrix() or a scale() the way an engine does.
class TestMatrix {
  a = 1;
  b = 0;
  e = 0;
  f = 0;
  constructor(transform: string) {
    const matrix = /matrix\(([^)]+)\)/.exec(transform);
    if (matrix?.[1]) {
      const [a = 1, b = 0, , , e = 0, f = 0] = matrix[1].split(',').map(Number);
      Object.assign(this, { a, b, e, f });
    }
    const scale = /scale\(([^)]+)\)/.exec(transform);
    if (scale?.[1]) this.a = Number(scale[1]);
  }
}

beforeEach(() => {
  played.length = 0;
  Object.defineProperty(globalThis, 'DOMMatrixReadOnly', { configurable: true, value: TestMatrix });
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true,
    value: function (this: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
      const listeners = new Map<string, Set<() => void>>();
      const dispatch = (type: 'finish' | 'cancel') => {
        for (const cb of [...(listeners.get(type) ?? [])]) cb();
      };
      const record: Played = {
        element: this,
        keyframes,
        options,
        cancel: jest.fn(),
        effect: { keyframes },
        dispatch,
        listeners
      };
      const animation = {
        cancel: record.cancel,
        finished: Promise.resolve(),
        get effect() {
          return record.effect;
        },
        set effect(next: unknown) {
          record.effect = next;
        },
        addEventListener(type: string, cb: () => void) {
          let set = listeners.get(type);
          if (!set) {
            set = new Set();
            listeners.set(type, set);
          }
          set.add(cb);
        },
        removeEventListener(type: string, cb: () => void) {
          listeners.get(type)?.delete(cb);
        }
      };
      played.push(record);
      return animation;
    }
  });
});

afterEach(() => {
  document.body.replaceChildren();
  Reflect.deleteProperty(Element.prototype, 'animate');
  Reflect.deleteProperty(globalThis, 'DOMMatrixReadOnly');
});

const translateX = (value: number): Keyframe => ({ transform: `translateX(${value}px)` });
const scale = (value: number): Keyframe => ({ transform: `scale(${value})` });

describe('springKeyframes', () => {
  it('runs from the start value at offset 0 to the end value at offset 1', () => {
    const sampled = springKeyframes(springs.tabSwitch, 80, 0, translateX, 'px')!;

    expect(sampled.keyframes[0]).toEqual({ transform: 'translateX(80px)', offset: 0 });
    expect(sampled.keyframes.at(-1)).toEqual({ transform: 'translateX(0px)', offset: 1 });
  });

  it('places each keyframe at its stop, on the spring the solver samples, overshoot included', () => {
    const sampled = springKeyframes(springs.tabSwitch, 80, 0, translateX, 'px')!;
    const stops = springKeyframeStops(springs.tabSwitch, { distance: 80 })!;

    expect(sampled.duration).toBe(stops.duration);
    expect(sampled.keyframes.map(k => k.offset)).toEqual(stops.stops.map(s => s.offset));
    // One visible overshoot past the target: some stop lands left of 0.
    expect(sampled.keyframes.some(k => String(k.transform).startsWith('translateX(-'))).toBe(true);
  });

  it('animates a scale, which moves less than the 0.5 a pixel move needs to be worth animating', () => {
    const sampled = springKeyframes(springs.snappy, 1, 0.92, scale, 'scale')!;

    expect(sampled).not.toBeNull();
    expect(sampled.duration).toBe(springKeyframeStops(springs.snappy, { distance: 8 })!.duration);
    expect(sampled.keyframes[0]).toEqual({ transform: 'scale(1)', offset: 0 });
    expect(sampled.keyframes.at(-1)).toEqual({ transform: 'scale(0.92)', offset: 1 });
  });

  it('is null when there is nothing to animate', () => {
    expect(springKeyframes(springs.tabSwitch, 12, 12, translateX, 'px')).toBeNull();
    expect(springKeyframes({ duration: 0.001 }, 80, 0, translateX, 'px')).toBeNull();
  });

  it('solves a pixel move under 5 in pixels', () => {
    const solved: (
      transition: Parameters<typeof springKeyframes>[0],
      from: Parameters<typeof springKeyframes>[1],
      to: Parameters<typeof springKeyframes>[2],
      frame: Parameters<typeof springKeyframes>[3],
      unit: 'px' | 'scale'
    ) => ReturnType<typeof springKeyframes> = springKeyframes;

    expect(solved(springs.standard, 2, 0, translateX, 'px')?.duration).toBe(
      springKeyframeStops(springs.standard, { distance: 2 })!.duration
    );
    expect(solved(springs.standard, 0.4, 0, translateX, 'px')).toBeNull();
  });
});

describe('playSpring', () => {
  it('plays the keyframes linearly between stops, filling nothing', () => {
    const el = document.createElement('div');

    const animation = playSpring(el, springs.tabSwitch, 80, 0, translateX, 'px');

    expect(animation).not.toBeNull();
    expect(played).toHaveLength(1);
    expect(played[0]!.element).toBe(el);
    expect(played[0]!.options).toEqual({
      duration: springKeyframeStops(springs.tabSwitch, { distance: 80 })!.duration,
      easing: 'linear',
      fill: 'none'
    });
  });

  it('plays a pixel move under 5 in pixels', () => {
    const el = document.createElement('div');
    const playedSpring: (
      element: Parameters<typeof playSpring>[0],
      transition: Parameters<typeof playSpring>[1],
      from: Parameters<typeof playSpring>[2],
      to: Parameters<typeof playSpring>[3],
      frame: Parameters<typeof playSpring>[4],
      unit: 'px' | 'scale'
    ) => ReturnType<typeof playSpring> = playSpring;

    playedSpring(el, springs.standard, 2, 0, translateX, 'px');

    expect(played[0]!.options.duration).toBe(springKeyframeStops(springs.standard, { distance: 2 })!.duration);
  });

  it('cancels the animation it last started on the element', () => {
    const el = document.createElement('div');

    playSpring(el, springs.tabSwitch, 80, 0, translateX, 'px');
    playSpring(el, springs.tabSwitch, 40, 0, translateX, 'px');

    expect(played).toHaveLength(2);
    expect(played[0]!.cancel).toHaveBeenCalledTimes(1);
    expect(played[1]!.cancel).not.toHaveBeenCalled();
  });

  it('leaves the element at the end value, so it rests there once the animation ends', () => {
    const el = document.createElement('div');

    playSpring(el, springs.snappy, 1, 0.92, scale, 'scale');

    expect(el.style.transform).toBe('scale(0.92)');
  });

  it('with nothing to animate: cancels the last animation, sets the end value and plays nothing', () => {
    const el = document.createElement('div');
    playSpring(el, springs.tabSwitch, 80, 0, translateX, 'px');

    expect(playSpring(el, springs.tabSwitch, 0, 0, translateX, 'px')).toBeNull();

    expect(played).toHaveLength(1);
    expect(played[0]!.cancel).toHaveBeenCalledTimes(1);
    expect(el.style.transform).toBe('translateX(0px)');
  });

  it('cancelSpring stops what playSpring last started on the element', () => {
    const el = document.createElement('div');
    playSpring(el, springs.tabSwitch, 80, 0, translateX, 'px');

    cancelSpring(el);

    expect(played[0]!.cancel).toHaveBeenCalledTimes(1);
    expect(played[0]!.effect).toBeNull();
  });

  it('releases the keyframe effect when an animation finishes and removes both listeners', () => {
    const el = document.createElement('div');
    playSpring(el, springs.tabSwitch, 80, 0, translateX, 'px');

    expect(played[0]!.effect).not.toBeNull();
    played[0]!.dispatch('finish');

    expect(played[0]!.effect).toBeNull();
    expect(played[0]!.listeners.get('finish')?.size ?? 0).toBe(0);
    expect(played[0]!.listeners.get('cancel')?.size ?? 0).toBe(0);

    cancelSpring(el);
    expect(played[0]!.cancel).not.toHaveBeenCalled();
  });

  it('releases the keyframe effect when a caller cancels the returned animation directly', () => {
    const el = document.createElement('div');
    const animation = playSpring(el, springs.tabSwitch, 80, 0, translateX, 'px');

    animation?.cancel();
    played[0]!.dispatch('cancel');

    expect(played[0]!.effect).toBeNull();
    expect(played[0]!.listeners.get('finish')?.size ?? 0).toBe(0);
    expect(played[0]!.listeners.get('cancel')?.size ?? 0).toBe(0);

    cancelSpring(el);
    expect(played[0]!.cancel).toHaveBeenCalledTimes(1);
  });

  it('releases the keyframe effect in cancelSpring when the animation lacks EventTarget methods', () => {
    const cancel = jest.fn();
    const record: { effect: unknown } = { effect: { keyframes: [] } };
    Object.defineProperty(Element.prototype, 'animate', {
      configurable: true,
      value: () => ({
        cancel,
        finished: Promise.resolve(),
        get effect() {
          return record.effect;
        },
        set effect(next: unknown) {
          record.effect = next;
        }
      })
    });
    const el = document.createElement('div');
    playSpring(el, springs.tabSwitch, 80, 0, translateX, 'px');

    cancelSpring(el);

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(record.effect).toBeNull();
  });

  it('skips listener registration when removeEventListener is absent', () => {
    const cancel = jest.fn();
    const addEventListener = jest.fn();
    const record: { effect: unknown } = { effect: { keyframes: [] } };
    Object.defineProperty(Element.prototype, 'animate', {
      configurable: true,
      value: () => ({
        cancel,
        finished: Promise.resolve(),
        addEventListener,
        get effect() {
          return record.effect;
        },
        set effect(next: unknown) {
          record.effect = next;
        }
      })
    });
    const el = document.createElement('div');
    playSpring(el, springs.tabSwitch, 80, 0, translateX, 'px');

    expect(addEventListener).not.toHaveBeenCalled();

    cancelSpring(el);

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(record.effect).toBeNull();
  });

  it('keeps the replacement animation tracked when a superseded animation cancels later', () => {
    const el = document.createElement('div');
    const anim1 = playSpring(el, springs.tabSwitch, 80, 0, translateX, 'px');
    anim1?.cancel();

    playSpring(el, springs.tabSwitch, 40, 0, translateX, 'px');
    played[0]!.dispatch('cancel');

    cancelSpring(el);
    expect(played[1]!.cancel).toHaveBeenCalledTimes(1);
  });

  it('ignores TypeError when animation.effect is read-only during cancel and finish', () => {
    const created: Array<{
      cancel: jest.Mock;
      dispatch: (type: 'finish' | 'cancel') => void;
      listeners: Map<string, Set<() => void>>;
    }> = [];
    Object.defineProperty(Element.prototype, 'animate', {
      configurable: true,
      value: () => {
        const listeners = new Map<string, Set<() => void>>();
        const dispatch = (type: 'finish' | 'cancel') => {
          for (const cb of [...(listeners.get(type) ?? [])]) cb();
        };
        const cancel = jest.fn();
        created.push({ cancel, dispatch, listeners });
        return {
          cancel,
          finished: Promise.resolve(),
          get effect() {
            return { keyframes: [] };
          },
          addEventListener(type: string, cb: () => void) {
            let set = listeners.get(type);
            if (!set) {
              set = new Set();
              listeners.set(type, set);
            }
            set.add(cb);
          },
          removeEventListener(type: string, cb: () => void) {
            listeners.get(type)?.delete(cb);
          }
        };
      }
    });

    const el = document.createElement('div');
    playSpring(el, springs.tabSwitch, 80, 0, translateX, 'px');
    expect(() => cancelSpring(el)).not.toThrow();
    expect(created[0]!.cancel).toHaveBeenCalledTimes(1);

    playSpring(el, springs.tabSwitch, 40, 0, translateX, 'px');
    expect(() => created[1]!.dispatch('finish')).not.toThrow();
    expect(created[1]!.listeners.get('finish')?.size ?? 0).toBe(0);
    expect(created[1]!.listeners.get('cancel')?.size ?? 0).toBe(0);

    cancelSpring(el);
    expect(created[1]!.cancel).not.toHaveBeenCalled();
  });
});

describe('currentScale', () => {
  it('reads the scale of the computed transform', () => {
    const el = document.createElement('div');
    el.style.transform = 'matrix(0.92, 0, 0, 0.92, 0, 0)';

    expect(currentScale(el)).toBeCloseTo(0.92);
  });

  it('reads no transform as the identity', () => {
    const el = document.createElement('div');
    el.style.transform = 'none';

    expect(currentScale(el)).toBe(1);
  });
});

describe('published surface', () => {
  it('does not publish currentTranslate or sampleSpring', () => {
    expect(compositor).not.toHaveProperty('currentTranslate');
    expect(animation).not.toHaveProperty('sampleSpring');

    type Animation = typeof import('lib/animation');
    type Leftover = Extract<
      | 'sampleSpring'
      | 'currentTranslate'
      | 'SpringSamples'
      | 'SpringKeyframeStop'
      | 'SpringKeyframeStops'
      | 'CompositorSpring',
      keyof Animation
    >;
    const unpublished: [Leftover] extends [never] ? true : Leftover = true;
    expect(unpublished).toBe(true);

    const present = <T>(_value?: T): true => true;
    // @ts-expect-error SpringSamples is not a barrel export
    type SpringSamplesProbe = import('lib/animation').SpringSamples;
    // @ts-expect-error SpringKeyframeStop is not a barrel export
    type SpringKeyframeStopProbe = import('lib/animation').SpringKeyframeStop;
    // @ts-expect-error SpringKeyframeStops is not a barrel export
    type SpringKeyframeStopsProbe = import('lib/animation').SpringKeyframeStops;
    // @ts-expect-error CompositorSpring is not a barrel export
    type CompositorSpringProbe = import('lib/animation').CompositorSpring;
    expect(
      present<SpringSamplesProbe>() &&
        present<SpringKeyframeStopProbe>() &&
        present<SpringKeyframeStopsProbe>() &&
        present<CompositorSpringProbe>()
    ).toBe(true);
  });
});

describe('useCompositorPress', () => {
  const setup = (enabled = true) => {
    // Connected, as a pressed control is: jsdom keeps a detached element's computed style stale.
    const el = document.body.appendChild(document.createElement('button'));
    const ref = { current: el };
    const { result, unmount } = renderHook(() =>
      useCompositorPress(ref, { scale: 0.92, transition: springs.snappy, enabled })
    );
    return { el, handlers: result.current, unmount };
  };

  it('dips on pointer down and comes back on pointer up, from wherever the dip got to', () => {
    const { el, handlers } = setup();

    act(() => handlers.onPointerDown());
    expect(played).toHaveLength(1);
    expect(played[0]!.keyframes[0]).toMatchObject({ transform: 'scale(1)' });
    expect(played[0]!.keyframes.at(-1)).toMatchObject({ transform: 'scale(0.92)' });

    act(() => handlers.onPointerUp());
    expect(played).toHaveLength(2);
    expect(played[0]!.cancel).toHaveBeenCalledTimes(1);
    expect(played[1]!.element).toBe(el);
    expect(played[1]!.keyframes[0]).toMatchObject({ transform: 'scale(0.92)' });
    expect(played[1]!.keyframes.at(-1)).toMatchObject({ transform: 'scale(1)' });
  });

  it('comes back on pointer cancel and on pointer leave too, once per press', () => {
    const { handlers } = setup();

    act(() => handlers.onPointerDown());
    act(() => handlers.onPointerCancel());
    expect(played).toHaveLength(2);

    act(() => handlers.onPointerDown());
    act(() => handlers.onPointerLeave());
    // A touch fires pointerleave after pointerup: the release already ran and does not restart.
    act(() => handlers.onPointerUp());
    expect(played).toHaveLength(4);
  });

  // framer's press gesture: only the primary touch or pen, or a mouse's main button, presses.
  it('ignores a right click and a second touch', () => {
    const { handlers } = setup();

    act(() => handlers.onPointerDown({ pointerType: 'mouse', button: 2, isPrimary: true }));
    act(() => handlers.onPointerDown({ pointerType: 'touch', button: 0, isPrimary: false }));
    expect(played).toHaveLength(0);

    act(() => handlers.onPointerDown({ pointerType: 'mouse', button: 0, isPrimary: true }));
    expect(played).toHaveLength(1);
  });

  it('does nothing when disabled', () => {
    const { handlers } = setup(false);

    act(() => {
      handlers.onPointerDown();
      handlers.onPointerUp();
    });

    expect(played).toHaveLength(0);
  });

  it('cancels a running dip on unmount', () => {
    const { handlers, unmount } = setup();
    act(() => handlers.onPointerDown());

    unmount();

    expect(played[0]!.cancel).toHaveBeenCalledTimes(1);
  });
});
