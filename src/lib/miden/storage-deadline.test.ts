import { withStorageDeadline } from './storage-deadline';

describe('withStorageDeadline', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
  });

  afterEach(() => {
    jest.useRealTimers();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  });

  it('resolves and cancels its timer when work finishes in time', async () => {
    const result = await withStorageDeadline(async () => 'ok', 'fast-read', 10_000);
    expect(result).toBe('ok');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('rejects and cancels its timer when work rejects in time', async () => {
    await expect(
      withStorageDeadline(
        async () => {
          throw new Error('boom');
        },
        'failing-read',
        10_000
      )
    ).rejects.toThrow('boom');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('rejects and cancels its timer when work throws synchronously', async () => {
    await expect(
      withStorageDeadline(
        () => {
          throw new Error('sync boom');
        },
        'sync-throw',
        10_000
      )
    ).rejects.toThrow('sync boom');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('measures running time rather than frozen background time on mobile', async () => {
    let mono = 1_000;
    const perfSpy = jest.spyOn(performance, 'now').mockImplementation(() => mono);
    try {
      jest.resetModules();
      const bg = await import('lib/mobile/background-time');
      const deadline = await import('./storage-deadline');
      bg.initBackgroundTimeTracking();

      let resolveWork!: (value: string) => void;
      let liveDuringWork = true;
      const pending = deadline.withStorageDeadline(
        isLive =>
          new Promise<string>(resolve => {
            resolveWork = value => {
              liveDuringWork = isLive();
              resolve(value);
            };
          }),
        'frozen-read',
        10_000
      );

      // Hide the app and simulate a 60 s WebView freeze where no pulses ran.
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
      mono += 60_000;
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      document.dispatchEvent(new Event('visibilitychange'));

      let settled: 'pending' | 'resolved' | 'rejected' = 'pending';
      pending.then(
        () => {
          settled = 'resolved';
        },
        () => {
          settled = 'rejected';
        }
      );

      // Resume fires overdue setTimeout(10_000); running time only advanced by one 5 s pulse.
      await jest.advanceTimersByTimeAsync(10_000);
      expect(settled).toBe('pending');

      mono += 5_000;
      await jest.advanceTimersByTimeAsync(5_000);
      expect(settled).toBe('rejected');
      await expect(pending).rejects.toMatchObject({ name: 'StorageTimeoutError' });
      resolveWork('late');
      await jest.advanceTimersByTimeAsync(0);
      expect(liveDuringWork).toBe(false);
    } finally {
      perfSpy.mockRestore();
    }
  });
});
