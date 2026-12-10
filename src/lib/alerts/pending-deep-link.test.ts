import { ALERTS_PENDING_DEEP_LINK_KEY } from './constants';
import {
  clearPendingAlertDeepLink,
  consumePendingAlertDeepLink,
  peekPendingAlertDeepLink,
  setPendingAlertDeepLink
} from './pending-deep-link';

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
    expect(saved?.route).toBe('/perps/position/BTC?action=add-margin');
    expect(peekPendingAlertDeepLink(now + 60_000)?.alertId).toBe('alrt_1');

    const consumed = await consumePendingAlertDeepLink(now + 60_000);
    expect(consumed?.route).toBe('/perps/position/BTC?action=add-margin');
    expect(peekPendingAlertDeepLink(now + 60_000)).toBeNull();
    expect(await consumePendingAlertDeepLink(now + 60_000)).toBeNull();
  });

  it('drops expired deep-links after 10 minutes and rejects unsafe routes', async () => {
    const now = 1_700_000_000_000;
    expect(await setPendingAlertDeepLink({ route: 'https://evil.test', createdAt: now })).toBeNull();
    expect(await setPendingAlertDeepLink({ route: '/send', createdAt: now })).toBeNull();

    await setPendingAlertDeepLink({
      route: '/markets/spot',
      createdAt: now
    });
    expect(peekPendingAlertDeepLink(now + 11 * 60 * 1000)).toBeNull();
    expect(await consumePendingAlertDeepLink(now + 11 * 60 * 1000)).toBeNull();
  });

  it('handles non-numeric createdAt and storage errors gracefully without losing in-memory fallback', async () => {
    jest.spyOn(storageMock, 'set').mockRejectedValueOnce(new Error('set denied'));
    const saved = await setPendingAlertDeepLink({ route: '/markets/perps', accountPublicKey: 'pk_1' });
    expect(saved?.route).toBe('/markets/perps');

    const now = 1_700_000_000_000;
    jest.spyOn(storageMock, 'get').mockResolvedValueOnce({
      [ALERTS_PENDING_DEEP_LINK_KEY]: { route: '/alerts', createdAt: 'not-a-number' }
    });
    const consumed = await consumePendingAlertDeepLink(now);
    expect(consumed?.createdAt).toBe(now);

    jest.spyOn(storageMock, 'remove').mockRejectedValueOnce(new Error('remove denied'));
    await expect(clearPendingAlertDeepLink()).resolves.toBeUndefined();
  });
});
