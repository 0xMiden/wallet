import { armHomeReveal, takeHomeReveal } from './home-reveal';

describe('home-reveal', () => {
  afterEach(() => {
    takeHomeReveal();
  });

  it('starts armed so the first open takes the reveal once and subsequent reads return false', () => {
    expect(takeHomeReveal()).toBe(true);
    expect(takeHomeReveal()).toBe(false);
    expect(takeHomeReveal()).toBe(false);
  });

  it('re-arms for exactly one take when armHomeReveal is called', () => {
    expect(takeHomeReveal()).toBe(false);

    armHomeReveal();
    expect(takeHomeReveal()).toBe(true);
    expect(takeHomeReveal()).toBe(false);
  });

  it('collapses repeated armHomeReveal calls into a single reveal', () => {
    takeHomeReveal();

    armHomeReveal();
    armHomeReveal();
    armHomeReveal();

    expect(takeHomeReveal()).toBe(true);
    expect(takeHomeReveal()).toBe(false);
  });
});
