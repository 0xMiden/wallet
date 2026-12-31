import { armHomeReveal, dropWalletOpening, offerWalletOpening, takeHomeReveal, takeWalletOpening } from './home-reveal';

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

describe('wallet opening', () => {
  const opening = () => ({ openInto: jest.fn(() => jest.fn()), leave: jest.fn() });

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    dropWalletOpening();
    jest.useRealTimers();
  });

  it('gives the lock screen its last picture to Home once, and never fades it after that', () => {
    const next = opening();
    offerWalletOpening(next);

    expect(takeWalletOpening()).toBe(next);
    expect(takeWalletOpening()).toBeNull();
    jest.advanceTimersByTime(5000);
    expect(next.leave).not.toHaveBeenCalled();
  });

  it('fades the picture away when the unlock leads to a page other than Home', () => {
    const next = opening();
    offerWalletOpening(next);
    jest.advanceTimersByTime(5000);

    expect(next.leave).toHaveBeenCalledTimes(1);
    expect(takeWalletOpening()).toBeNull();
  });

  it('keeps nothing when there is no picture to give', () => {
    offerWalletOpening(null);
    expect(takeWalletOpening()).toBeNull();
  });
});
