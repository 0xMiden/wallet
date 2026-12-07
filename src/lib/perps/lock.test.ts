import { __resetWebLocksSupportForTests, withPerpsMutex } from './lock';

describe('perps lock mutex', () => {
  beforeEach(() => {
    __resetWebLocksSupportForTests();
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      value: globalThis.navigator,
      configurable: true
    });
  });

  it('serializes concurrent operations under the same key even when navigator.locks throws SecurityError (iOS)', async () => {
    const originalNav = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        locks: {
          request: jest.fn(async () => {
            throw new DOMException('SecurityError: The operation is insecure.', 'SecurityError');
          })
        }
      },
      configurable: true
    });

    const events: string[] = [];
    const p1 = withPerpsMutex('burner-0', async () => {
      events.push('p1-start');
      await new Promise(r => setTimeout(r, 20));
      events.push('p1-end');
      return 1;
    });
    const p2 = withPerpsMutex('burner-0', async () => {
      events.push('p2-start');
      events.push('p2-end');
      return 2;
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1, r2]).toEqual([1, 2]);
    expect(events).toEqual(['p1-start', 'p1-end', 'p2-start', 'p2-end']);

    Object.defineProperty(globalThis, 'navigator', { value: originalNav, configurable: true });
  });

  it('enforces manual timeout without AbortSignal.any', async () => {
    await expect(
      withPerpsMutex(
        'slow',
        () => new Promise(resolve => setTimeout(resolve, 200)),
        25
      )
    ).rejects.toThrow(/timed out/i);
  });
});
