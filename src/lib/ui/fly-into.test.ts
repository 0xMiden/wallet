import { flyInto } from './fly-into';

jest.mock('lib/animation', () => ({ playSpring: () => null, springs: { standard: {} } }));

const parts = () => {
  const icon = document.createElement('span');
  const label = document.createElement('span');
  label.textContent = 'Send';
  document.body.append(icon, label);
  return { icon, label };
};

const layers = () => document.querySelectorAll('body > [aria-hidden="true"]');

describe('flyInto', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    document.body.innerHTML = '';
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('hides what it lifts, waits for the tab, and leaves the tab shown and nothing behind', () => {
    const source = parts();
    const tab = parts();
    const target = jest.fn().mockReturnValueOnce(null).mockReturnValue(tab);
    flyInto(source, target);
    expect(layers()).toHaveLength(1);
    expect(source.label.style.visibility).toBe('hidden');

    jest.advanceTimersByTime(100);
    expect(target).toHaveBeenCalledTimes(2);
    expect(tab.icon.style.filter).toBe('');
    expect(tab.label.style.filter).toBe('');
    expect(layers()).toHaveLength(0);
  });

  it('gives up when the page never draws the tab', () => {
    const target = jest.fn().mockReturnValue(null);
    flyInto(parts(), target);
    jest.advanceTimersByTime(1000);
    expect(target).toHaveBeenCalledTimes(12);
    expect(layers()).toHaveLength(0);
  });
});
