import { act, renderHook, waitFor } from '@testing-library/react';
import { mutate } from 'swr';

import { deferred, SharedEarnLocks } from 'lib/epoch/testing/earn-locks';
import { storageCleared } from 'lib/storage-cleared';

import {
  currentStorageSequence,
  fetchFromStorage,
  inStorageTurn,
  inVerdictTurn,
  preloadStorage,
  putToStorage,
  onStorageChanged,
  useNonSuspendingStorage,
  usePassiveStorage,
  useStorage
} from './storage';

// Mock platform detection - default to extension context
const mockIsExtension = jest.fn(() => true);
jest.mock('lib/platform', () => ({
  isMobile: () => false,
  isExtension: () => mockIsExtension()
}));

const mockStorage = {
  local: {
    get: jest.fn(),
    set: jest.fn()
  },
  onChanged: {
    addListener: jest.fn(),
    removeListener: jest.fn()
  }
};

const mockPolyfillModule = () => ({ __esModule: true, default: { storage: mockStorage }, storage: mockStorage });

// Mock webextension-polyfill with default export for dynamic imports. An inline arrow, not mockPolyfillModule
// itself, because @swc/jest hoists jest.mock above every const.
jest.mock('webextension-polyfill', () => mockPolyfillModule());

// Mock storage adapter to use the mock storage
jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => mockStorage.local
}));

const actualUseRetryableSWR = jest.requireActual<typeof import('lib/swr')>('lib/swr').useRetryableSWR;
const mockUseRetryableSWR = jest.fn();
jest.mock('lib/swr', () => ({
  useRetryableSWR: (...args: any[]) => mockUseRetryableSWR(...args)
}));

// Helper to flush promises
const flushPromises = () => new Promise(resolve => setTimeout(resolve, 0));

describe('storage utilities', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsExtension.mockReturnValue(true);
    mockUseRetryableSWR.mockReturnValue({ data: undefined, mutate: jest.fn() });
  });

  it('keeps balances hidden until a post-attachment read confirms privacy', async () => {
    const key = 'unobserved-privacy-key';
    let canAttach = false;
    let attached = false;
    let storedPreference = false;
    let holdObservedReads = false;
    let observedReads = 0;
    const heldReads: Array<() => void> = [];
    const warned = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockUseRetryableSWR.mockImplementation(actualUseRetryableSWR);
    mockStorage.local.set.mockResolvedValue(undefined);
    mockStorage.onChanged.addListener.mockImplementation(() => {
      if (!canAttach) throw new Error('listener unavailable');
      attached = true;
    });
    mockStorage.local.get.mockImplementation(async ([storageKey]: string[]) => {
      if (storageKey !== key) return {};
      if (!attached) return { [key]: storedPreference };
      observedReads += 1;
      if (!holdObservedReads) return { [key]: storedPreference };
      return new Promise(resolve => {
        heldReads.push(() => resolve({ [key]: storedPreference }));
      });
    });
    jest.useFakeTimers();
    try {
      await preloadStorage([key]);
      const { result, unmount } = renderHook(() => ({
        strict: useNonSuspendingStorage(key, false, true),
        raw: useStorage<boolean>(key, false)[0]
      }));
      try {
        expect(result.current.strict).toBe(true);
        expect(result.current.raw).toBe(false);

        await act(async () => {
          await putToStorage(key, false);
        });
        expect(result.current.strict).toBe(true);
        expect(result.current.raw).toBe(false);

        await act(() => jest.advanceTimersByTimeAsync(50));
        expect(attached).toBe(false);
        expect(observedReads).toBe(0);
        expect(result.current.strict).toBe(true);
        expect(result.current.raw).toBe(false);

        storedPreference = true;
        canAttach = true;
        holdObservedReads = true;
        await act(() => jest.advanceTimersByTimeAsync(30_000));
        expect(attached).toBe(true);
        expect(observedReads).toBeGreaterThan(0);
        expect(result.current.strict).toBe(true);
        expect(result.current.raw).toBe(false);

        holdObservedReads = false;
        await act(async () => {
          heldReads.splice(0).forEach(release => release());
          await jest.advanceTimersByTimeAsync(0);
        });
        expect(result.current.strict).toBe(true);
        expect(result.current.raw).toBe(true);

        storedPreference = false;
        await act(() => preloadStorage([key]));
        expect(result.current.strict).toBe(false);
        expect(result.current.raw).toBe(false);
      } finally {
        heldReads.splice(0).forEach(release => release());
        unmount();
      }
    } finally {
      jest.useRealTimers();
      mockStorage.onChanged.addListener.mockReset();
      mockStorage.local.get.mockReset();
      warned.mockRestore();
    }
  });

  describe('fetchFromStorage', () => {
    it('returns value when key exists', async () => {
      mockStorage.local.get.mockResolvedValue({
        'my-key': 'my-value'
      });

      const result = await fetchFromStorage('my-key');

      expect(mockStorage.local.get).toHaveBeenCalledWith(['my-key']);
      expect(result).toBe('my-value');
    });

    it('returns null when key does not exist', async () => {
      mockStorage.local.get.mockResolvedValue({});

      const result = await fetchFromStorage('missing-key');

      expect(result).toBeNull();
    });

    it('handles complex objects', async () => {
      const complexValue = { nested: { data: [1, 2, 3] } };
      mockStorage.local.get.mockResolvedValue({
        'complex-key': complexValue
      });

      const result = await fetchFromStorage('complex-key');

      expect(result).toEqual(complexValue);
    });
  });

  describe('putToStorage', () => {
    it('stores value with key', async () => {
      mockStorage.local.set.mockResolvedValue(undefined);

      await putToStorage('my-key', 'my-value');

      expect(mockStorage.local.set).toHaveBeenCalledWith({ 'my-key': 'my-value' });
    });

    it('stores complex objects', async () => {
      mockStorage.local.set.mockResolvedValue(undefined);
      const complexValue = { nested: { data: [1, 2, 3] } };

      await putToStorage('complex-key', complexValue);

      expect(mockStorage.local.set).toHaveBeenCalledWith({ 'complex-key': complexValue });
    });

    it('tracks a newer issue sequence when the same value is written again', async () => {
      mockStorage.local.set.mockResolvedValue(undefined);

      await putToStorage('repeat-key', true);
      const first = currentStorageSequence('repeat-key');
      await putToStorage('repeat-key', true);

      expect(currentStorageSequence('repeat-key')).toBeGreaterThan(first);
    });
  });

  describe('useStorage', () => {
    it('returns fallback data and stores direct updates', async () => {
      mockStorage.local.set.mockResolvedValue(undefined);
      mockUseRetryableSWR.mockReturnValue({ data: undefined, mutate: jest.fn() });

      const onCommit = jest.fn();
      const { result } = renderHook(() => useStorage('settings-key', 'fallback-value', onCommit));

      expect(result.current[0]).toBe('fallback-value');

      await act(async () => {
        await expect(result.current[1]('next-value')).resolves.toBeUndefined();
      });

      expect(mockStorage.local.set).toHaveBeenCalledWith({ 'settings-key': 'next-value' });
      expect(onCommit).toHaveBeenCalledWith({ sequence: expect.any(Number), value: 'next-value' });
    });

    it('builds a functional update on the cached value, not the rendered one', async () => {
      mockStorage.local.set.mockResolvedValue(undefined);
      await mutate('functional-key', 'cached', { revalidate: false });
      mockUseRetryableSWR.mockReturnValue({ data: 'rendered', mutate: jest.fn() });

      const { result } = renderHook(() => useStorage<string>('functional-key'));
      await act(async () => {
        await result.current[1](prev => `${prev}-updated`);
      });

      expect(mockStorage.local.set).toHaveBeenCalledWith({ 'functional-key': 'cached-updated' });
    });

    it('builds a functional update on the fallback when the key holds nothing', async () => {
      mockStorage.local.set.mockResolvedValue(undefined);
      await mutate('functional-empty-key', null, { revalidate: false });
      mockUseRetryableSWR.mockReturnValue({ data: null, mutate: jest.fn() });

      const { result } = renderHook(() => useStorage<string>('functional-empty-key', 'fallback'));
      await act(async () => {
        await result.current[1](prev => `${prev}-updated`);
      });

      expect(mockStorage.local.set).toHaveBeenCalledWith({ 'functional-empty-key': 'fallback-updated' });
    });

    it('chains awaited functional updates on the value each one wrote', async () => {
      mockStorage.local.set.mockResolvedValue(undefined);
      mockStorage.local.get.mockResolvedValue({ 'chained-key': 'base' });
      await preloadStorage(['chained-key']);
      mockUseRetryableSWR.mockReturnValue({ data: 'base', mutate: jest.fn() });

      const { result } = renderHook(() => useStorage<string>('chained-key'));
      await act(async () => {
        await result.current[1](prev => `${prev}-1`);
        await result.current[1](prev => `${prev}-2`);
      });

      expect(mockStorage.local.set).toHaveBeenLastCalledWith({ 'chained-key': 'base-1-2' });
    });

    it('builds a functional update on a value written through putToStorage, not the one read before it', async () => {
      mockStorage.local.set.mockResolvedValue(undefined);
      mockStorage.local.get.mockResolvedValue({ 'direct-then-update-key': 'read' });
      await preloadStorage(['direct-then-update-key']);
      await putToStorage('direct-then-update-key', 'direct');
      mockUseRetryableSWR.mockReturnValue({ data: 'read', mutate: jest.fn() });

      const { result } = renderHook(() => useStorage<string>('direct-then-update-key'));
      await act(async () => {
        await result.current[1](prev => `${prev}-updated`);
      });

      expect(mockStorage.local.set).toHaveBeenLastCalledWith({ 'direct-then-update-key': 'direct-updated' });
    });

    it('keeps the setter identity when the value changes', () => {
      mockUseRetryableSWR.mockReturnValue({ data: 'first', mutate: jest.fn() });
      const { result, rerender } = renderHook(() => useStorage<string>('stable-setter-key', 'fallback'));
      const setter = result.current[1];

      mockUseRetryableSWR.mockReturnValue({ data: 'second', mutate: jest.fn() });
      rerender();

      expect(result.current[0]).toBe('second');
      expect(result.current[1]).toBe(setter);
    });
  });

  describe('usePassiveStorage', () => {
    it('returns initial storage data and persists local state changes', async () => {
      mockStorage.local.set.mockResolvedValue(undefined);
      mockUseRetryableSWR.mockReturnValue({ data: 'initial-value', mutate: jest.fn() });

      const { result } = renderHook(() => usePassiveStorage<string>('passive-key'));

      expect(result.current[0]).toBe('initial-value');

      act(() => {
        result.current[1]('changed-value');
      });

      await waitFor(() => {
        expect(mockStorage.local.set).toHaveBeenCalledWith({ 'passive-key': 'changed-value' });
      });
    });

    it('uses the fallback when storage has no value', () => {
      mockUseRetryableSWR.mockReturnValue({ data: undefined, mutate: jest.fn() });

      const { result } = renderHook(() => usePassiveStorage('missing-key', 'fallback-value'));

      expect(result.current[0]).toBe('fallback-value');
    });
  });

  describe('onStorageChanged', () => {
    it('registers a listener', async () => {
      const callback = jest.fn();

      onStorageChanged('my-key', callback);

      // Wait for the dynamic import to complete
      await flushPromises();

      expect(mockStorage.onChanged.addListener).toHaveBeenCalled();
    });

    it('returns cleanup function', async () => {
      const callback = jest.fn();
      let registeredHandler!: (
        changes: Record<string, { newValue?: unknown; oldValue?: unknown }>,
        areaName: string
      ) => void;
      mockStorage.onChanged.addListener.mockImplementation(handler => {
        registeredHandler = handler;
      });

      const cleanup = onStorageChanged('my-key', callback);

      // The cleanup function is returned synchronously
      // (though the actual listener removal is async)
      expect(typeof cleanup).toBe('function');

      await flushPromises();
      cleanup();

      expect(mockStorage.onChanged.removeListener).toHaveBeenCalledWith(registeredHandler);
    });

    it('calls callback when key changes in local storage', async () => {
      const callback = jest.fn();
      let registeredHandler: any;

      mockStorage.onChanged.addListener.mockImplementation(handler => {
        registeredHandler = handler;
      });

      onStorageChanged('my-key', callback);

      // Wait for the dynamic import to complete
      await flushPromises();

      // Simulate storage change
      registeredHandler({ 'my-key': { newValue: 'new-value' } }, 'local');

      expect(callback).toHaveBeenCalledWith('new-value');
    });

    it('does not call callback for different key', async () => {
      const callback = jest.fn();
      let registeredHandler: any;

      mockStorage.onChanged.addListener.mockImplementation(handler => {
        registeredHandler = handler;
      });

      onStorageChanged('my-key', callback);

      // Wait for the dynamic import to complete
      await flushPromises();

      // Simulate storage change for different key
      registeredHandler({ 'other-key': { newValue: 'new-value' } }, 'local');

      expect(callback).not.toHaveBeenCalled();
    });

    it('does not call callback for non-local storage area', async () => {
      const callback = jest.fn();
      let registeredHandler: any;

      mockStorage.onChanged.addListener.mockImplementation(handler => {
        registeredHandler = handler;
      });

      onStorageChanged('my-key', callback);

      // Wait for the dynamic import to complete
      await flushPromises();

      // Simulate storage change in sync area
      registeredHandler({ 'my-key': { newValue: 'new-value' } }, 'sync');

      expect(callback).not.toHaveBeenCalled();
    });

    it('does not register the extension listener on mobile/desktop', () => {
      mockIsExtension.mockReturnValue(false);
      const callback = jest.fn();

      const cleanup = onStorageChanged('my-key', callback);

      expect(typeof cleanup).toBe('function');
      expect(mockStorage.onChanged.addListener).not.toHaveBeenCalled();
    });

    it('re-reads its key and calls back with the value once this document wipes the platform store', async () => {
      mockIsExtension.mockReturnValue(false);
      const callback = jest.fn();
      mockStorage.local.get.mockResolvedValue({ 'my-key': 'restored-value' });

      onStorageChanged('my-key', callback);
      storageCleared();
      await flushPromises();

      expect(callback).toHaveBeenCalledWith('restored-value');
    });

    it('calls back with undefined, not null, when the re-read finds nothing', async () => {
      mockIsExtension.mockReturnValue(false);
      const callback = jest.fn();
      mockStorage.local.get.mockResolvedValue({});

      onStorageChanged('my-key', callback);
      storageCleared();
      await flushPromises();

      expect(callback).toHaveBeenCalledWith(undefined);
    });

    it('stops calling back once its cleanup unsubscribes', async () => {
      mockIsExtension.mockReturnValue(false);
      const callback = jest.fn();
      mockStorage.local.get.mockResolvedValue({ 'my-key': 'restored-value' });

      const cleanup = onStorageChanged('my-key', callback);
      cleanup();
      storageCleared();
      await flushPromises();

      expect(callback).not.toHaveBeenCalled();
    });

    it('calls back nothing when the re-read fails', async () => {
      mockIsExtension.mockReturnValue(false);
      const callback = jest.fn();
      mockStorage.local.get.mockRejectedValue(new Error('boom'));

      onStorageChanged('my-key', callback);
      storageCleared();
      await flushPromises();

      expect(callback).not.toHaveBeenCalled();
    });

    it('drops a clear re-read that resolves absent or false after a newer write', async () => {
      mockIsExtension.mockReturnValue(false);
      const callback = jest.fn();
      mockStorage.local.set.mockResolvedValue(undefined);
      let resolveGet: ((value: unknown) => void) | undefined;
      mockStorage.local.get.mockImplementation(
        () =>
          new Promise(resolve => {
            resolveGet = resolve;
          })
      );

      try {
        onStorageChanged('clear-seq-key', callback);
        storageCleared();
        await putToStorage('clear-seq-key', true);
        const first = currentStorageSequence('clear-seq-key');
        resolveGet?.({});
        await flushPromises();
        expect(callback).not.toHaveBeenCalled();

        storageCleared();
        await putToStorage('clear-seq-key', true);
        resolveGet?.({ 'clear-seq-key': false });
        await flushPromises();

        expect(currentStorageSequence('clear-seq-key')).toBeGreaterThan(first);
        expect(callback).not.toHaveBeenCalled();
      } finally {
        mockStorage.local.get.mockReset();
      }
    });

    it('reports a failed listener attachment without rejecting, then a later attachment can succeed', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      mockStorage.onChanged.addListener.mockImplementationOnce(() => {
        throw new Error('no storage events');
      });
      try {
        const failed = onStorageChanged('attach-key', jest.fn());
        await expect(failed.attached).resolves.toBe(false);

        let registered: (changes: Record<string, { newValue?: unknown }>, areaName: string) => void = () => {};
        mockStorage.onChanged.addListener.mockImplementation(handler => {
          registered = handler;
        });
        const callback = jest.fn();
        const succeeded = onStorageChanged('attach-key', callback);
        await expect(succeeded.attached).resolves.toBe(true);

        registered({ 'attach-key': { newValue: 'hidden' } }, 'local');
        expect(callback).toHaveBeenCalledWith('hidden');
        expect(warn).toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('resolves attached to false when cleanup precedes extension listener attachment', async () => {
      const stop = onStorageChanged('my-key', jest.fn());
      stop();

      await expect(stop.attached).resolves.toBe(false);
      expect(mockStorage.onChanged.addListener).not.toHaveBeenCalled();
    });
  });

  describe('inStorageTurn', () => {
    afterEach(() => {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
    });

    it('takes the Web Lock of its name where Web Locks exist, and resolves with what the operation resolves with', async () => {
      const locks = new SharedEarnLocks();
      Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });

      await expect(inStorageTurn('turn:my-key', async () => 'done')).resolves.toBe('done');

      expect(locks.requests).toEqual(['turn:my-key']);
    });

    describe('without Web Locks (iOS before 15.4)', () => {
      beforeEach(() => {
        Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
      });

      it('runs turns of one name one at a time, in the order they were asked for', async () => {
        const order: string[] = [];
        const held = deferred<void>();
        const first = inStorageTurn('turn:my-key', async () => {
          order.push('first:start');
          await held.promise;
          order.push('first:end');
        });
        const second = inStorageTurn('turn:my-key', async () => {
          order.push('second');
        });
        await flushPromises();
        expect(order).toEqual(['first:start']);

        held.resolve();
        await Promise.all([first, second]);
        expect(order).toEqual(['first:start', 'first:end', 'second']);
      });

      it('starts the next turn after one whose operation failed', async () => {
        const failed = inStorageTurn('turn:my-key', async () => {
          throw new Error('quota');
        });
        const next = inStorageTurn('turn:my-key', async () => 'ran');

        await expect(failed).rejects.toThrow('quota');
        await expect(next).resolves.toBe('ran');
      });

      it('never holds a turn of one name behind a turn of another', async () => {
        // One account's funding-marker turn must not delay another account's.
        const held = deferred<void>();
        const accountA = inStorageTurn('faucet-funding-marker:accountA', () => held.promise);
        let ranB = false;
        const accountB = inStorageTurn('faucet-funding-marker:accountB', async () => {
          ranB = true;
        });
        try {
          await flushPromises();
          expect(ranB).toBe(true);
        } finally {
          held.resolve();
          await Promise.all([accountA, accountB]);
        }
      });
    });
  });

  describe('inVerdictTurn (#1081)', () => {
    /** A LockManager with what the verdict lock uses: exclusive names, ifAvailable and an abort signal. */
    class FakeLocks {
      held = new Set<string>();
      queue = new Map<string, Array<() => void>>();
      requests: Array<{ name: string; ifAvailable?: boolean; signal?: AbortSignal }> = [];
      async request<T>(
        name: string,
        options: { ifAvailable?: boolean; signal?: AbortSignal },
        callback: (lock: object | null) => T
      ): Promise<Awaited<T>> {
        this.requests.push({ name, ...options });
        if (options.ifAvailable && this.held.has(name)) return await callback(null);
        if (this.held.has(name)) {
          await new Promise<void>((resolve, reject) => {
            const waiters = this.queue.get(name) ?? [];
            waiters.push(resolve);
            this.queue.set(name, waiters);
            options.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          });
        }
        this.held.add(name);
        try {
          return await callback({});
        } finally {
          this.held.delete(name);
          this.queue.get(name)?.shift()?.();
        }
      }
    }

    afterEach(() => {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
      jest.useRealTimers();
    });

    it('takes the row`s own lock name, and ifAvailable skips a row whose lock is held', async () => {
      const locks = new FakeLocks();
      Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
      const held = deferred<void>();
      const first = inVerdictTurn('row-1', () => held.promise, { waitMs: 10_000 });
      await flushPromises();
      await expect(inVerdictTurn('row-1', async () => 'ran', { ifAvailable: true })).resolves.toEqual({ ran: false });
      held.resolve();
      await expect(first).resolves.toEqual({ ran: true, value: undefined });
      expect(locks.requests[0]?.name).toBe('miden-tx-verdict:row-1');
    });

    it('a waiter that gives up after waitMs never runs later', async () => {
      jest.useFakeTimers();
      const locks = new FakeLocks();
      Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
      const held = deferred<void>();
      void inVerdictTurn('row-1', () => held.promise, { waitMs: 10_000 });
      let ran = false;
      const waiter = inVerdictTurn(
        'row-1',
        async () => {
          ran = true;
        },
        { waitMs: 10_000 }
      );
      await jest.advanceTimersByTimeAsync(10_001);
      await expect(waiter).resolves.toEqual({ ran: false });
      held.resolve();
      await jest.advanceTimersByTimeAsync(10);
      expect(ran).toBe(false);
    });

    it('with Web Locks, a turn whose operation throws rejects with its error and frees the lock', async () => {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: new FakeLocks() });
      await expect(
        inVerdictTurn(
          'row-1',
          async () => {
            throw new Error('boom');
          },
          { waitMs: 10_000 }
        )
      ).rejects.toThrow('boom');
      await expect(inVerdictTurn('row-1', async () => 'free', { ifAvailable: true })).resolves.toEqual({
        ran: true,
        value: 'free'
      });
    });

    describe('without Web Locks', () => {
      beforeEach(() => {
        Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
      });

      it('serializes a pass and a Retry on one row, and lets other rows through', async () => {
        const order: string[] = [];
        const held = deferred<void>();
        const pass = inVerdictTurn(
          'row-1',
          async () => {
            order.push('pass:start');
            await held.promise;
            order.push('pass:end');
          },
          { waitMs: 10_000 }
        );
        const retry = inVerdictTurn(
          'row-1',
          async () => {
            order.push('retry');
          },
          { waitMs: 10_000 }
        );
        const other = inVerdictTurn(
          'row-2',
          async () => {
            order.push('other');
          },
          { waitMs: 10_000 }
        );
        try {
          await flushPromises();
          expect(order).toEqual(['pass:start', 'other']);
        } finally {
          held.resolve();
        }
        await Promise.all([pass, retry, other]);
        expect(order).toEqual(['pass:start', 'other', 'pass:end', 'retry']);
      });

      it('ifAvailable reports a held row', async () => {
        const held = deferred<void>();
        const holder = inVerdictTurn('row-1', () => held.promise, { waitMs: 10_000 });
        try {
          await flushPromises();
          await expect(inVerdictTurn('row-1', async () => 'x', { ifAvailable: true })).resolves.toEqual({ ran: false });
        } finally {
          held.resolve();
          await holder;
        }
      });

      it('a waiter past 10 s gives up and never runs later', async () => {
        jest.useFakeTimers();
        const held = deferred<void>();
        const holder = inVerdictTurn('row-1', () => held.promise, { waitMs: 10_000 });
        let ran = false;
        const waiter = inVerdictTurn(
          'row-1',
          async () => {
            ran = true;
          },
          { waitMs: 10_000 }
        );
        try {
          await jest.advanceTimersByTimeAsync(10_001);
          await expect(waiter).resolves.toEqual({ ran: false });
        } finally {
          held.resolve();
          await holder;
        }
        await jest.advanceTimersByTimeAsync(10);
        expect(ran).toBe(false);
      });

      it('a waiter that gave up passes its place on: the next one runs as soon as the holder ends', async () => {
        jest.useFakeTimers();
        const held = deferred<void>();
        const holder = inVerdictTurn('row-3', () => held.promise, { waitMs: 10_000 });
        const waiter = inVerdictTurn('row-3', async () => 'second', { waitMs: 10_000 });
        await jest.advanceTimersByTimeAsync(10_001);
        await expect(waiter).resolves.toEqual({ ran: false });
        let thirdRan = false;
        const third = inVerdictTurn(
          'row-3',
          async () => {
            thirdRan = true;
            return 'third';
          },
          { waitMs: 10_000 }
        );
        held.resolve();
        await jest.advanceTimersByTimeAsync(10);
        expect(thirdRan).toBe(true);
        await expect(Promise.all([holder, third])).resolves.toEqual([
          { ran: true, value: undefined },
          { ran: true, value: 'third' }
        ]);
      });

      it('a turn whose operation throws rejects with its error and frees the row', async () => {
        const failed = inVerdictTurn(
          'row-4',
          async () => {
            throw new Error('boom');
          },
          { waitMs: 1_000 }
        );
        const next = inVerdictTurn('row-4', async () => 'next', { waitMs: 1_000 });
        await expect(failed).rejects.toThrow('boom');
        await expect(next).resolves.toEqual({ ran: true, value: 'next' });
        await flushPromises();
        await expect(inVerdictTurn('row-4', async () => 'free', { ifAvailable: true })).resolves.toEqual({
          ran: true,
          value: 'free'
        });
      });
    });
  });

  describe('the page change listener (#1177)', () => {
    it('attaches before the page issues its first read', async () => {
      mockStorage.local.get.mockResolvedValue({ k: 'v' });

      await jest.isolateModulesAsync(async () => {
        const { preloadStorage: preloadFresh } = await import('./storage');
        await preloadFresh(['k']);
      });

      const [attachedAt] = mockStorage.onChanged.addListener.mock.invocationCallOrder;
      const [readAt] = mockStorage.local.get.mock.invocationCallOrder;
      expect(attachedAt).toBeLessThan(readAt!);
    });

    it('resets an attach whose addListener throws, so a later read attaches and settles changes', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      mockStorage.local.get.mockResolvedValue({ k: 'v' });
      mockStorage.onChanged.addListener.mockImplementationOnce(() => {
        throw new Error('no storage events');
      });
      try {
        await jest.isolateModulesAsync(async () => {
          const { preloadStorage: preloadFresh } = await import('./storage');
          const { SWRConfig } = await import('swr');

          await expect(preloadFresh(['k'])).resolves.toBeUndefined();
          await expect(preloadFresh(['k'])).resolves.toBeUndefined();
          expect(mockStorage.onChanged.addListener).toHaveBeenCalledTimes(2);
          expect(warn).toHaveBeenCalledTimes(1);

          const [, [listener]] = mockStorage.onChanged.addListener.mock.calls;
          listener({ k: { newValue: 'changed' } }, 'local');
          expect(SWRConfig.defaultValue.cache.get('k')?.data).toBe('changed');
        });
      } finally {
        warn.mockRestore();
      }
    });

    it('resolves with nothing to reread and touches neither the read nor the listener', async () => {
      await jest.isolateModulesAsync(async () => {
        const { rereadStorageCache: rereadFresh } = await import('./storage');
        await expect(rereadFresh()).resolves.toBeUndefined();
      });

      expect(mockStorage.local.get).not.toHaveBeenCalled();
      expect(mockStorage.onChanged.addListener).not.toHaveBeenCalled();
    });

    it('logs a failed attach, lets the read through, and attaches on the next read', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      mockStorage.local.get.mockResolvedValue({ k: 'v' });
      let imports = 0;
      // A mock the registry already holds would be reused, so the failing one needs a fresh registry.
      jest.resetModules();
      jest.doMock('webextension-polyfill', () => {
        imports += 1;
        if (imports === 1) throw new Error('chunk failed to load');
        return mockPolyfillModule();
      });
      try {
        const { preloadStorage: preloadFresh } = await import('./storage');
        const { SWRConfig } = await import('swr');

        await expect(preloadFresh(['k'])).resolves.toBeUndefined();
        expect(SWRConfig.defaultValue.cache.get('k')?.data).toBe('v');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(mockStorage.onChanged.addListener).not.toHaveBeenCalled();

        await preloadFresh(['k']);
        expect(mockStorage.onChanged.addListener).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
        jest.doMock('webextension-polyfill', mockPolyfillModule);
        jest.resetModules();
      }
    });
  });

  describe('re-reads registered for a wipe', () => {
    it('resolves only once every registered re-read has', async () => {
      await jest.isolateModulesAsync(async () => {
        const { registerStorageReread, rereadStorageCache: rereadFresh } = await import('./storage');
        const held = deferred<void>();
        registerStorageReread(() => held.promise);

        let settled = false;
        const reread = rereadFresh().then(() => {
          settled = true;
        });
        await flushPromises();
        expect(settled).toBe(false);

        held.resolve();
        await reread;
        expect(settled).toBe(true);
      });
    });

    it('resolves when a registered re-read rejects, and logs it', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await jest.isolateModulesAsync(async () => {
          const { registerStorageReread, rereadStorageCache: rereadFresh } = await import('./storage');
          const failure = new Error('store unreadable');
          registerStorageReread(() => Promise.reject(failure));

          await expect(rereadFresh()).resolves.toBeUndefined();
          expect(warn).toHaveBeenCalledWith(expect.any(String), failure);
        });
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('useNonSuspendingStorage unresolved fallback', () => {
    it('returns unresolvedFallback while data is undefined or errored and fallback once null settles', () => {
      mockIsExtension.mockReturnValue(false);
      mockUseRetryableSWR.mockReturnValue({ data: undefined, error: undefined, mutate: jest.fn() });
      const pending = renderHook(() => useNonSuspendingStorage('command_hide_balances', false, true));
      expect(pending.result.current).toBe(true);

      mockUseRetryableSWR.mockReturnValue({ data: undefined, error: new Error('read failed'), mutate: jest.fn() });
      const errored = renderHook(() => useNonSuspendingStorage('command_hide_balances', false, true));
      expect(errored.result.current).toBe(true);

      mockUseRetryableSWR.mockReturnValue({ data: null, error: undefined, mutate: jest.fn() });
      const absent = renderHook(() => useNonSuspendingStorage('command_hide_balances', false, true));
      expect(absent.result.current).toBe(false);
    });

    it('redacts after a failed SWR refresh until a direct read confirms the stored preference', async () => {
      const key = 'privacy-swr-refresh-key';
      mockUseRetryableSWR.mockImplementation(actualUseRetryableSWR);
      mockStorage.local.get.mockResolvedValue({ [key]: false });
      const { result } = renderHook(() => useNonSuspendingStorage(key, false, true));
      await waitFor(() => expect(result.current).toBe(false));

      mockStorage.local.get.mockRejectedValueOnce(new Error('read failed'));
      await act(() => mutate(key));
      expect(mockStorage.local.get).toHaveBeenCalledTimes(2);
      expect(result.current).toBe(true);

      await act(() => preloadStorage([key]));
      expect(result.current).toBe(false);
    });

    it('redacts after a failed direct refresh until a newer read confirms the stored preference', async () => {
      const key = 'privacy-direct-refresh-key';
      mockUseRetryableSWR.mockImplementation(actualUseRetryableSWR);
      mockStorage.local.get.mockResolvedValue({ [key]: false });
      const { result } = renderHook(() => useNonSuspendingStorage(key, false, true));
      await waitFor(() => expect(result.current).toBe(false));

      const pending = deferred<Record<string, boolean>>();
      mockStorage.local.get.mockReturnValueOnce(pending.promise);
      const olderRead = preloadStorage([key]);
      try {
        mockStorage.local.get.mockRejectedValueOnce(new Error('direct read failed'));
        await act(async () => {
          await expect(preloadStorage([key])).rejects.toThrow('direct read failed');
        });
        expect(result.current).toBe(true);

        const later = renderHook(() => useNonSuspendingStorage(key, false, true));
        expect(later.result.current).toBe(true);

        await act(async () => {
          pending.resolve({ [key]: false });
          await olderRead;
        });
        expect(result.current).toBe(true);

        await act(() => preloadStorage([key]));
        expect(result.current).toBe(false);
      } finally {
        pending.resolve({ [key]: false });
        await olderRead;
      }
    });

    it('retries a transient privacy preference read and displays the confirmed setting', async () => {
      const key = 'privacy-retry-key';
      mockUseRetryableSWR.mockImplementation(actualUseRetryableSWR);
      mockStorage.local.get
        .mockRejectedValueOnce(new Error('storage unavailable'))
        .mockResolvedValueOnce({ [key]: false });
      jest.useFakeTimers();
      try {
        const { result } = renderHook(() => useNonSuspendingStorage(key, false, true));
        await act(() => jest.advanceTimersByTimeAsync(0));
        expect(result.current).toBe(true);
        expect(mockStorage.local.get).toHaveBeenCalledTimes(1);

        await act(() => jest.advanceTimersByTimeAsync(30_000));
        expect(result.current).toBe(false);
        expect(mockStorage.local.get).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
