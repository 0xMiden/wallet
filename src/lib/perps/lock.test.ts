import { __resetWebLocksSupportForTests, throwIfAborted, withLinkedSignal, withPerpsMutex } from './lock';

function installMockWebLocks() {
  const activeLocks = new Set<string>();
  const waitQueues = new Map<string, Array<() => void>>();
  const originalNav = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      locks: {
        request: (name: string, options: { signal?: AbortSignal }, cb: () => Promise<unknown>) =>
          new Promise((resolve, reject) => {
            const tryRun = () => {
              if (options.signal?.aborted) {
                reject(options.signal.reason ?? new DOMException('Aborted', 'AbortError'));
                return;
              }
              activeLocks.add(name);
              Promise.resolve()
                .then(cb)
                .then(
                  val => {
                    activeLocks.delete(name);
                    waitQueues.get(name)?.shift()?.();
                    resolve(val);
                  },
                  err => {
                    activeLocks.delete(name);
                    waitQueues.get(name)?.shift()?.();
                    reject(err);
                  }
                );
            };
            if (!activeLocks.has(name)) {
              tryRun();
            } else {
              const q = waitQueues.get(name) ?? [];
              const entry = () => {
                options.signal?.removeEventListener('abort', onAbort);
                tryRun();
              };
              const onAbort = () => {
                const idx = q.indexOf(entry);
                if (idx >= 0) q.splice(idx, 1);
                reject(options.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
              };
              options.signal?.addEventListener('abort', onAbort, { once: true });
              q.push(entry);
              waitQueues.set(name, q);
            }
          })
      }
    },
    configurable: true
  });
  return () => {
    Object.defineProperty(globalThis, 'navigator', { value: originalNav, configurable: true });
  };
}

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
    await expect(withPerpsMutex('slow', () => new Promise(resolve => setTimeout(resolve, 200)), 25)).rejects.toThrow(
      /timed out/i
    );
  });

  it('prevents concurrent execution when local queue holder times out and times out queued waiters', async () => {
    const events: string[] = [];
    let releaseHolder!: () => void;
    const holderDone = new Promise<void>(resolve => {
      releaseHolder = resolve;
    });

    const p1 = withPerpsMutex(
      'overlap-key',
      async () => {
        events.push('p1-start');
        await holderDone;
        events.push('p1-end');
        return 1;
      },
      25
    );
    const p2 = withPerpsMutex(
      'overlap-key',
      async () => {
        events.push('p2-start');
        events.push('p2-end');
        return 2;
      },
      200
    );

    await expect(p1).rejects.toThrow(/timed out/i);
    // p2 MUST NOT have entered yet while p1's fn is still running!
    await new Promise(r => setTimeout(r, 30));
    expect(events).toEqual(['p1-start']);

    releaseHolder();
    await expect(p2).resolves.toBe(2);
    expect(events).toEqual(['p1-start', 'p1-end', 'p2-start', 'p2-end']);

    // Queued waiter waiting behind an active holder times out without executing its fn()
    let releaseSecond!: () => void;
    const secondDone = new Promise<void>(resolve => {
      releaseSecond = resolve;
    });
    const holder = withPerpsMutex('wait-timeout', () => secondDone, 500);
    const skippedFn = jest.fn(async () => 'never');
    const queued = withPerpsMutex('wait-timeout', skippedFn, 20);
    await expect(queued).rejects.toThrow(/timed out/i);
    releaseSecond();
    await holder;
    expect(skippedFn).not.toHaveBeenCalled();
  });

  it('rejects active callback timeout under navigator.locks while holding lock until fn settles', async () => {
    const restore = installMockWebLocks();

    try {
      const events: string[] = [];
      let finishSlow!: () => void;
      const slow = withPerpsMutex(
        'web-lock-key',
        async () => {
          events.push('slow-start');
          await new Promise<void>(r => {
            finishSlow = r;
          });
          events.push('slow-end');
          return 'slow';
        },
        25
      );
      const next = withPerpsMutex(
        'web-lock-key',
        async () => {
          events.push('next-start');
          return 'next';
        },
        200
      );

      await expect(slow).rejects.toThrow(/timed out/i);
      await new Promise(r => setTimeout(r, 25));
      expect(events).toEqual(['slow-start']);

      finishSlow();
      await expect(next).resolves.toBe('next');
      expect(events).toEqual(['slow-start', 'slow-end', 'next-start']);
    } finally {
      restore();
    }
  });

  it('aborts queued waiter under navigator.locks before entry without invoking fn', async () => {
    const restore = installMockWebLocks();

    try {
      let releaseHolder!: () => void;
      const holderDone = new Promise<void>(resolve => {
        releaseHolder = resolve;
      });
      const holder = withPerpsMutex('web-lock-queue', () => holderDone, 500);
      const skippedFn = jest.fn(async () => 'never');
      const queued = withPerpsMutex('web-lock-queue', skippedFn, 20);

      await expect(queued).rejects.toThrow(/timed out/i);
      expect(skippedFn).not.toHaveBeenCalled();

      const after = withPerpsMutex('web-lock-queue', async () => 'after', 200);
      releaseHolder();
      await expect(holder).resolves.toBeUndefined();
      await expect(after).resolves.toBe('after');
      expect(skippedFn).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('enforces single combined deadline across queue wait and fn execution in local queue', async () => {
    let releaseHolder!: () => void;
    const holderDone = new Promise<void>(resolve => {
      releaseHolder = resolve;
    });
    const holder = withPerpsMutex('combined-deadline', () => holderDone, 500);
    // Wait ~25ms behind holder, then run fn for ~25ms -> exceeds 35ms total deadline
    const waiter = withPerpsMutex(
      'combined-deadline',
      async () => {
        await new Promise(r => setTimeout(r, 25));
        return 'late';
      },
      35
    );

    await new Promise(r => setTimeout(r, 20));
    releaseHolder();
    await holder;
    await expect(waiter).rejects.toThrow(/timed out/i);
  });

  it('does not trigger unhandled rejection when timed-out fn later rejects in local queue or navigator.locks', async () => {
    let failLocal!: (err: Error) => void;
    const localTimedOut = withPerpsMutex(
      'reject-after-timeout-local',
      () =>
        new Promise((_, reject) => {
          failLocal = reject;
        }),
      20
    );
    await expect(localTimedOut).rejects.toThrow(/timed out/i);
    failLocal(new Error('late local failure'));
    await expect(withPerpsMutex('reject-after-timeout-local', async () => 'ok', 200)).resolves.toBe('ok');

    const restore = installMockWebLocks();
    try {
      let failWebLock!: (err: Error) => void;
      const webLockTimedOut = withPerpsMutex(
        'reject-after-timeout-weblock',
        () =>
          new Promise((_, reject) => {
            failWebLock = reject;
          }),
        20
      );
      await expect(webLockTimedOut).rejects.toThrow(/timed out/i);
      failWebLock(new Error('late weblock failure'));
      await expect(withPerpsMutex('reject-after-timeout-weblock', async () => 'ok', 200)).resolves.toBe('ok');
    } finally {
      restore();
    }
  });

  it('propagates non-timeout fn rejection under navigator.locks and skips late callback if signal was ignored', async () => {
    const restore = installMockWebLocks();
    try {
      await expect(
        withPerpsMutex('weblock-fn-error', async () => {
          throw new Error('boom');
        })
      ).rejects.toThrow('boom');
      await expect(withPerpsMutex('weblock-fn-error', async () => 'recovered')).resolves.toBe('recovered');
    } finally {
      restore();
    }

    const originalNav = globalThis.navigator;
    const lateFn = jest.fn(async () => 'late');
    let callbackDone!: Promise<unknown>;
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        locks: {
          request: (_name: string, _options: unknown, cb: () => Promise<unknown>) => {
            callbackDone = new Promise(resolve => {
              setTimeout(() => {
                resolve(cb().catch(e => e));
              }, 30);
            });
            return callbackDone;
          }
        }
      },
      configurable: true
    });
    try {
      await expect(withPerpsMutex('late-grant-ignore', lateFn, 10)).rejects.toThrow(/timed out/i);
      await callbackDone;
      expect(lateFn).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(globalThis, 'navigator', { value: originalNav, configurable: true });
    }
  });

  it('aborts callback AbortSignal immediately on timeout in both local queue and navigator.locks while preserving mutual exclusion until settlement', async () => {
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

    try {
      let localSignal: AbortSignal | undefined;
      let releaseLocal!: () => void;
      const localGate = new Promise<void>(resolve => {
        releaseLocal = resolve;
      });
      const events: string[] = [];

      const firstLocal = withPerpsMutex(
        'abort-local',
        async signal => {
          localSignal = signal;
          events.push('local-1-start');
          await localGate;
          events.push('local-1-end');
          return 'late';
        },
        20
      );
      const secondLocal = withPerpsMutex('abort-local', async () => {
        events.push('local-2-start');
        return 'next';
      });

      await expect(firstLocal).rejects.toThrow(/timed out/i);
      expect(localSignal?.aborted).toBe(true);
      expect(events).toEqual(['local-1-start']);
      releaseLocal();
      await expect(secondLocal).resolves.toBe('next');
      expect(events).toEqual(['local-1-start', 'local-1-end', 'local-2-start']);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { value: originalNav, configurable: true });
    }

    __resetWebLocksSupportForTests();
    const restore = installMockWebLocks();
    try {
      let webSignal: AbortSignal | undefined;
      let releaseWeb!: () => void;
      const webGate = new Promise<void>(resolve => {
        releaseWeb = resolve;
      });
      const events: string[] = [];

      const firstWeb = withPerpsMutex(
        'abort-weblock',
        async signal => {
          webSignal = signal;
          events.push('web-1-start');
          await webGate;
          events.push('web-1-end');
          return 'late';
        },
        20
      );
      const secondWeb = withPerpsMutex('abort-weblock', async () => {
        events.push('web-2-start');
        return 'next';
      });

      await expect(firstWeb).rejects.toThrow(/timed out/i);
      expect(webSignal?.aborted).toBe(true);
      expect(events).toEqual(['web-1-start']);
      releaseWeb();
      await expect(secondWeb).resolves.toBe('next');
      expect(events).toEqual(['web-1-start', 'web-1-end', 'web-2-start']);
    } finally {
      restore();
    }
  });

  it('throwIfAborted respects custom error factories and defaults to AbortError when aborted', () => {
    expect(() => throwIfAborted(undefined)).not.toThrow();

    const active = new AbortController();
    expect(() => throwIfAborted(active.signal)).not.toThrow();

    active.abort('caller stopped');
    expect(() => throwIfAborted(active.signal)).toThrow(/caller stopped/);
    let caught: unknown;
    try {
      throwIfAborted(active.signal);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe('AbortError');

    const customController = new AbortController();
    customController.abort(new Error('outer timeout'));
    expect(() => throwIfAborted(customController.signal, msg => new TypeError(`CUSTOM:${msg}`))).toThrow(
      'CUSTOM:outer timeout'
    );
  });

  it('withLinkedSignal forwards outer and inner aborts cleanly without mutating sibling signals and cleans up listeners', async () => {
    const innerOnly = new AbortController();
    let passedSignal: AbortSignal | undefined;
    await withLinkedSignal(undefined, innerOnly.signal, async sig => {
      passedSignal = sig;
    });
    expect(passedSignal).toBe(innerOnly.signal);

    const outer = new AbortController();
    const inner = new AbortController();
    const addSpy = jest.spyOn(outer.signal, 'addEventListener');
    const removeSpy = jest.spyOn(outer.signal, 'removeEventListener');

    let linkedInside: AbortSignal | undefined;
    await withLinkedSignal(outer.signal, inner.signal, async sig => {
      linkedInside = sig;
      expect(sig.aborted).toBe(false);
    });
    expect(linkedInside?.aborted).toBe(false);
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledTimes(1);

    // Outer abort aborts linked signal without aborting inner signal.
    const inner2 = new AbortController();
    let seenByFn: AbortSignal | undefined;
    await withLinkedSignal(outer.signal, inner2.signal, async sig => {
      seenByFn = sig;
      outer.abort(new Error('outer cancel'));
    });
    expect(seenByFn?.aborted).toBe(true);
    expect((seenByFn?.reason as Error)?.message).toBe('outer cancel');
    expect(inner2.signal.aborted).toBe(false);

    // Inner abort aborts linked signal without aborting outer signal.
    const outer2 = new AbortController();
    let seenInnerFn: AbortSignal | undefined;
    await withLinkedSignal(outer2.signal, inner2.signal, async sig => {
      seenInnerFn = sig;
      inner2.abort(new Error('inner lock timeout'));
    });
    expect(seenInnerFn?.aborted).toBe(true);
    expect((seenInnerFn?.reason as Error)?.message).toBe('inner lock timeout');
    expect(outer2.signal.aborted).toBe(false);
  });
});
