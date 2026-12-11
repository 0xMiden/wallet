import { waitFor } from '@testing-library/react';

import { SharedEarnLocks, deferred } from 'lib/epoch/testing/earn-locks';

import { ALERTS_PENDING_DEEP_LINK_KEY } from './constants';
import * as pendingDeepLinkModule from './pending-deep-link';
import { clearPendingAlertDeepLink, consumePendingAlertDeepLink, setPendingAlertDeepLink } from './pending-deep-link';

const memoryStore = new Map<string, unknown>();

const storageMock = {
  get: async (keys: string[]) => Object.fromEntries(keys.map(k => [k, memoryStore.get(k)])),
  set: async (items: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(items)) memoryStore.set(k, v);
  },
  remove: async (keys: string[]) => {
    for (const k of keys) memoryStore.delete(k);
  }
};

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => storageMock
}));

type PendingLinkModule = typeof import('./pending-deep-link');

async function withSiblingRealm(run: (sibling: PendingLinkModule) => Promise<void>) {
  const previousLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
  Object.defineProperty(navigator, 'locks', { configurable: true, value: new SharedEarnLocks() });
  try {
    await jest.isolateModulesAsync(async () => {
      const sibling = jest.requireActual<PendingLinkModule>('./pending-deep-link');
      await run(sibling);
    });
  } finally {
    if (previousLocks) Object.defineProperty(navigator, 'locks', previousLocks);
    else Reflect.deleteProperty(navigator, 'locks');
  }
}

async function duringPendingRemoval(
  now: number,
  run: (
    sibling: PendingLinkModule,
    first: ReturnType<typeof consumePendingAlertDeepLink>,
    release: () => void
  ) => Promise<void>
) {
  await withSiblingRealm(async sibling => {
    const removal = deferred<void>();
    const remove = storageMock.remove;
    const removeSpy = jest.spyOn(storageMock, 'remove').mockImplementationOnce(async keys => {
      await removal.promise;
      await remove(keys);
    });
    const first = consumePendingAlertDeepLink(now);
    try {
      await waitFor(() => expect(removeSpy).toHaveBeenCalledWith([ALERTS_PENDING_DEEP_LINK_KEY]), { timeout: 1000 });
      await run(sibling, first, removal.resolve);
    } finally {
      removal.resolve();
      removeSpy.mockRestore();
    }
  });
}

describe('pending post-unlock alert deep-link store', () => {
  beforeEach(async () => {
    memoryStore.clear();
    await clearPendingAlertDeepLink();
  });

  it('persists, peeks, and atomically consumes a valid pending route within its 10m TTL', async () => {
    const now = 1_700_000_000_000;
    const saved = await setPendingAlertDeepLink({
      route: '/perps/position/BTC?action=add-margin',
      accountPublicKey: 'pk_1',
      alertId: 'alrt_1',
      createdAt: now
    });
    expect(saved?.route).toBe('/perps/position/BTC?action=add-margin&alertId=alrt_1');
    expect('peekPendingAlertDeepLink' in pendingDeepLinkModule).toBe(false);

    const consumed = await consumePendingAlertDeepLink(now + 60_000);
    expect(consumed?.route).toBe('/perps/position/BTC?action=add-margin&alertId=alrt_1');
    expect(await consumePendingAlertDeepLink(now + 60_000)).toBeNull();
  });

  it('claims a durable pending link only once across two realms', async () => {
    const now = 1_700_000_000_000;
    const entry = { route: '/perps/position/BTC?action=add-margin', alertId: 'alrt_once', createdAt: now };
    memoryStore.set(ALERTS_PENDING_DEEP_LINK_KEY, entry);

    await duringPendingRemoval(now, async (sibling, first, release) => {
      const second = sibling.consumePendingAlertDeepLink(now);
      release();

      expect(await Promise.all([first, second])).toEqual([
        { ...entry, route: '/perps/position/BTC?action=add-margin&alertId=alrt_once' },
        null
      ]);
    });
  });

  it('keeps a newer sibling write pending while claiming the older link', async () => {
    const now = 1_700_000_000_000;
    const older = { route: '/markets/spot', alertId: 'alrt_older', createdAt: now };
    const newer = { route: '/markets/perps', alertId: 'alrt_newer', createdAt: now + 1 };
    memoryStore.set(ALERTS_PENDING_DEEP_LINK_KEY, older);

    await duringPendingRemoval(now, async (sibling, first, release) => {
      const write = sibling.setPendingAlertDeepLink(newer);
      release();

      const [claimed, saved] = await Promise.all([first, write]);
      expect(claimed).toEqual(older);
      expect(saved).toEqual(newer);
      expect(memoryStore.get(ALERTS_PENDING_DEEP_LINK_KEY)).toEqual(newer);
      expect(await consumePendingAlertDeepLink(now + 1)).toEqual(newer);
    });
  });

  it('drops expired deep-links after 10 minutes and rejects unsafe routes', async () => {
    const now = 1_700_000_000_000;
    expect(await setPendingAlertDeepLink({ route: 'https://evil.test', createdAt: now })).toBeNull();
    expect(await setPendingAlertDeepLink({ route: '/send', createdAt: now })).toBeNull();

    await setPendingAlertDeepLink({
      route: '/markets/spot',
      createdAt: now
    });
    expect(await consumePendingAlertDeepLink(now + 11 * 60 * 1000)).toBeNull();
  });

  it('returns a stored link instead of the unsaved fallback', async () => {
    const write = jest.spyOn(storageMock, 'set').mockRejectedValueOnce(new Error('set denied'));
    const now = 1_700_000_000_000;
    const unsaved = { route: '/markets/perps', accountPublicKey: 'pk_1', alertId: 'alrt_mem', createdAt: now };
    const stored = { route: '/markets/spot', alertId: 'alrt_stored', createdAt: now };
    try {
      expect(await setPendingAlertDeepLink(unsaved)).toEqual(unsaved);
      memoryStore.set(ALERTS_PENDING_DEEP_LINK_KEY, stored);
      expect(await consumePendingAlertDeepLink(now)).toEqual(stored);
      expect(memoryStore.has(ALERTS_PENDING_DEEP_LINK_KEY)).toBe(false);
      expect(await consumePendingAlertDeepLink(now)).toBeNull();
    } finally {
      write.mockRestore();
    }
  });

  it('returns no persisted claim when removing the stored link fails', async () => {
    const now = 1_700_000_000_000;
    const entry = { route: '/markets/spot', alertId: 'alrt_keep', createdAt: now };
    memoryStore.set(ALERTS_PENDING_DEEP_LINK_KEY, entry);
    const remove = jest.spyOn(storageMock, 'remove').mockRejectedValueOnce(new Error('remove denied'));
    try {
      expect(await consumePendingAlertDeepLink(now)).toBeNull();
      expect(memoryStore.get(ALERTS_PENDING_DEEP_LINK_KEY)).toEqual(entry);
    } finally {
      remove.mockRestore();
    }
  });

  it('recovers the unsaved link once when the storage read fails', async () => {
    const write = jest.spyOn(storageMock, 'set').mockRejectedValueOnce(new Error('set denied'));
    const now = 1_700_000_000_000;
    const entry = { route: '/markets/perps', accountPublicKey: 'pk_1', alertId: 'alrt_read', createdAt: now };
    try {
      expect(await setPendingAlertDeepLink(entry)).toEqual(entry);
      const read = jest.spyOn(storageMock, 'get').mockRejectedValueOnce(new Error('get denied'));
      try {
        expect(await consumePendingAlertDeepLink(now)).toEqual(entry);
        expect(await consumePendingAlertDeepLink(now)).toBeNull();
      } finally {
        read.mockRestore();
      }
    } finally {
      write.mockRestore();
    }
  });

  it('claims the original unsaved link once when storage rejects its write', async () => {
    const write = jest.spyOn(storageMock, 'set').mockRejectedValueOnce(new Error('set denied'));
    const now = 1_700_000_000_000;
    const entry = { route: '/markets/perps', accountPublicKey: 'pk_1', alertId: 'alrt_fallback', createdAt: now };
    try {
      expect(await setPendingAlertDeepLink(entry)).toEqual(entry);
      expect(memoryStore.has(ALERTS_PENDING_DEEP_LINK_KEY)).toBe(false);
      expect(await consumePendingAlertDeepLink(now)).toEqual(entry);
      expect(await consumePendingAlertDeepLink(now)).toBeNull();
    } finally {
      write.mockRestore();
    }
  });

  it('normalizes a persisted timestamp and handles a denied clear', async () => {
    const now = 1_700_000_000_000;
    memoryStore.set(ALERTS_PENDING_DEEP_LINK_KEY, { route: '/alerts', createdAt: 'not-a-number' });
    expect(await consumePendingAlertDeepLink(now)).toEqual({ route: '/alerts', createdAt: now });

    const remove = jest.spyOn(storageMock, 'remove').mockRejectedValueOnce(new Error('remove denied'));
    try {
      await expect(clearPendingAlertDeepLink()).resolves.toBeUndefined();
    } finally {
      remove.mockRestore();
    }
  });
});
