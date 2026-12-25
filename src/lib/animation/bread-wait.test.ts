import { breadWaitTimeline, playBreadWait } from './bread-wait';

const layers: [string, Keyframe[]][] = Object.entries(breadWaitTimeline);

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
});

it('plays every layer it finds in an endless loop, and cancels them all', () => {
  const root = document.createElement('div');
  const cancel = jest.fn();
  const animate = jest.fn(() => ({ cancel, startTime: null }));
  layers.slice(1).forEach(([layer]) => {
    const el = document.createElement('div');
    el.dataset.breadLayer = layer;
    Object.defineProperty(el, 'animate', { value: animate });
    root.append(el);
  });

  const stop = playBreadWait(root);
  expect(animate).toHaveBeenCalledTimes(layers.length - 1);
  expect(animate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ iterations: Infinity }));
  expect(cancel).not.toHaveBeenCalled();
  stop();
  expect(cancel).toHaveBeenCalledTimes(layers.length - 1);
});

it('leaves the bread at rest where the Web Animations API is missing', () => {
  const root = document.createElement('div');
  root.innerHTML = '<div data-bread-layer="body"></div>';
  expect(() => playBreadWait(root)()).not.toThrow();
});
