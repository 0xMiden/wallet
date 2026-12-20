import { homeReveal, playHomeReveal } from './home-reveal';

describe('playHomeReveal', () => {
  it('animates each piece in order with staggered delays and cancels all running animations on cleanup', () => {
    const cancelA = jest.fn();
    const cancelB = jest.fn();
    const animateA = jest.fn(() => ({ cancel: cancelA }) as unknown as Animation);
    const animateB = jest.fn(() => ({ cancel: cancelB }) as unknown as Animation);
    const pieceA = document.createElement('div');
    const pieceB = document.createElement('div');
    const pieceWithoutAnimate = document.createElement('div');
    pieceA.animate = animateA;
    pieceB.animate = animateB;
    Reflect.deleteProperty(pieceWithoutAnimate as unknown as Record<string, unknown>, 'animate');

    const cancel = playHomeReveal([pieceA, pieceWithoutAnimate, pieceB]);

    const expectedKeyframes = [
      { opacity: 0, transform: `translateY(${homeReveal.offset}px)` },
      { opacity: 1, transform: 'translateY(0)' }
    ];
    expect(animateA).toHaveBeenCalledWith(expectedKeyframes, {
      duration: homeReveal.durationMs,
      delay: 0,
      easing: homeReveal.easing,
      fill: 'backwards'
    });
    expect(animateB).toHaveBeenCalledWith(expectedKeyframes, {
      duration: homeReveal.durationMs,
      delay: homeReveal.staggerMs,
      easing: homeReveal.easing,
      fill: 'backwards'
    });

    cancel();
    expect(cancelA).toHaveBeenCalledTimes(1);
    expect(cancelB).toHaveBeenCalledTimes(1);
  });
});
