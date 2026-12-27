import { breadWaitTimeline, playBreadWait } from './bread-wait';
import { durations } from './durations';

const EXPECTED_LAYERS = ['body', 'shadow', 'eyes', 'steam-1', 'steam-2', 'steam-3'] as const;
const layers: [string, Keyframe[]][] = Object.entries(breadWaitTimeline);

it('defines all expected bread wait layers', () => {
  expect(layers.map(([layer]) => layer)).toEqual(EXPECTED_LAYERS);
});

it.each(layers)('%s moves only what the compositor can move, and ends where it starts', (_layer, keyframes) => {
  const animated = new Set(keyframes.flatMap(frame => Object.keys(frame)));
  animated.delete('offset');
  animated.delete('easing');
  expect([...animated].filter(property => property !== 'transform' && property !== 'opacity')).toEqual([]);

  const offsets = keyframes.map(frame => Number(frame.offset));
  expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
  expect(offsets[0]).toBe(0);
  expect(offsets[offsets.length - 1]).toBe(1);

  // A seam shows only on a visible layer: the steam goes back to its start while it is transparent.
  const first = keyframes[0];
  const last = keyframes[keyframes.length - 1];
  const hidden = first?.opacity === 0 && last?.opacity === 0;
  expect(hidden || first?.transform === last?.transform).toBe(true);
  expect(hidden || first?.opacity === last?.opacity).toBe(true);
});

it('plays every layer it finds in an endless loop, and cancels them all', () => {
  const root = document.createElement('div');
  const cancel = jest.fn();
  const animations: { cancel: jest.Mock; startTime: number | null }[] = [];
  const animate = jest.fn(() => {
    const animation = { cancel, startTime: null as number | null };
    animations.push(animation);
    return animation;
  });
  layers.forEach(([layer]) => {
    const el = document.createElement('div');
    el.dataset.breadLayer = layer;
    Object.defineProperty(el, 'animate', { value: animate });
    root.append(el);
  });

  const timelineDescriptor = Object.getOwnPropertyDescriptor(document, 'timeline');
  Object.defineProperty(document, 'timeline', {
    configurable: true,
    value: { currentTime: 1234 }
  });
  try {
    const stop = playBreadWait(root);
    expect(animate).toHaveBeenCalledTimes(EXPECTED_LAYERS.length);
    expect(animate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ duration: durations.breadWait * 1000, iterations: Infinity })
    );
    expect(animations.map(animation => animation.startTime)).toEqual(EXPECTED_LAYERS.map(() => 1234));
    expect(cancel).not.toHaveBeenCalled();
    stop();
    expect(cancel).toHaveBeenCalledTimes(EXPECTED_LAYERS.length);
  } finally {
    if (timelineDescriptor) {
      Object.defineProperty(document, 'timeline', timelineDescriptor);
    } else {
      Reflect.deleteProperty(document, 'timeline');
    }
  }
});

it('leaves the bread at rest where the Web Animations API is missing', () => {
  const root = document.createElement('div');
  root.innerHTML = '<div data-bread-layer="body"></div>';
  expect(() => playBreadWait(root)()).not.toThrow();
});
