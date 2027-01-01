import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

import * as deepLinkModule from './deep-link';
import { bindMarginAlertRoute, parseAlertDeepLink, sanitizeAlertRoute } from './deep-link';

function loadServiceWorker(startup = Promise.resolve()) {
  const source = readFileSync(resolve(__dirname, '../../../public/sw.js'), 'utf8');
  const prefix = source.slice(0, source.indexOf('// Load the Vite-built background bundle'));
  const ctx = {
    self: {
      addEventListener: jest.fn(),
      __midenPlatformStartupReady: startup,
      __midenEnsurePlatformStartup: jest.fn().mockResolvedValue(undefined),
      clients: { matchAll: jest.fn().mockResolvedValue([]), openWindow: jest.fn().mockResolvedValue(null) }
    },
    chrome: {
      runtime: {
        id: 'wallet',
        getURL: (path: string) => `chrome-extension://wallet/${path}`,
        onInstalled: { addListener: jest.fn() },
        onConnect: { addListener: jest.fn() },
        onMessage: { addListener: jest.fn() }
      }
    },
    sanitizeSwAlertRoute: undefined as ((raw: unknown) => string) | undefined
  };
  runInNewContext(prefix, ctx);
  return ctx;
}

function holdStartup() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const ready = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { ready, resolve, reject };
}

function expectNoWindowWork(
  clients: ReturnType<typeof loadServiceWorker>['self']['clients'],
  ...existingWindowActions: jest.Mock[]
): void {
  expect(clients.matchAll).not.toHaveBeenCalled();
  expect(clients.openWindow).not.toHaveBeenCalled();
  for (const action of existingWindowActions) expect(action).not.toHaveBeenCalled();
}

describe('alerts closed allowlist deep-link sanitizer', () => {
  it('permits valid Spot, Perps, Predictions, History, Receive, Settings, and Alerts routes with safe query params', () => {
    expect(sanitizeAlertRoute('/me')).toBe('/me');
    expect(sanitizeAlertRoute('/receive')).toBe('/receive');
    expect(sanitizeAlertRoute('/settings/notifications')).toBe('/settings/notifications');
    expect(sanitizeAlertRoute('/markets/spot')).toBe('/markets/spot');
    expect(sanitizeAlertRoute('/markets/perps')).toBe('/markets/perps');
    expect(sanitizeAlertRoute('/markets/predictions')).toBe('/markets/predictions');
    expect(sanitizeAlertRoute('/alerts?tab=rules&filter=urgent')).toBe('/alerts?tab=rules&filter=urgent');
    expect(sanitizeAlertRoute('/history?filter=pending&view=list&alertId=a_1')).toBe(
      '/history?filter=pending&view=list&alertId=a_1'
    );
    expect(sanitizeAlertRoute('/history-details/tx_123')).toBe('/history-details/tx_123');
    expect(sanitizeAlertRoute('/history-details/tx:abc.1')).toBe('/history-details/tx:abc.1');
    expect(sanitizeAlertRoute('/receive/near-intents/row_99')).toBe('/receive/near-intents/row_99');
    expect(sanitizeAlertRoute('/token-detail/MIDEN?action=trade&alertId=alrt_1')).toBe(
      '/token-detail/MIDEN?action=trade&alertId=alrt_1'
    );
    expect(sanitizeAlertRoute('/token-detail/0x0123456789abcdef0123456789abcd')).toBe(
      '/token-detail/0x0123456789abcdef0123456789abcd'
    );
    expect(sanitizeAlertRoute('/swap')).toBe('/swap');
    expect(sanitizeAlertRoute('/swap?to=MIDEN&alertId=r2')).toBe('/swap?to=MIDEN&alertId=r2');
    expect(sanitizeAlertRoute('/perps/market/BTC')).toBe('/perps/market/BTC');
    expect(sanitizeAlertRoute('/perps/market/BTC?action=trade&side=short&alertId=r3')).toBe(
      '/perps/market/BTC?action=trade&side=short&alertId=r3'
    );
    expect(sanitizeAlertRoute('/perps/market/kPEPE?action=trade&side=long&alertId=r3')).toBe(
      '/perps/market/kPEPE?action=trade&side=long&alertId=r3'
    );
    expect(sanitizeAlertRoute('/perps/position/ETH?action=add-margin&alertId=r4')).toBe(
      '/perps/position/ETH?action=add-margin&alertId=r4'
    );
    expect(sanitizeAlertRoute('/perps/position/ETH?action=tpsl')).toBe('/perps/position/ETH?action=tpsl');
    expect(sanitizeAlertRoute('/predictions/event/42?action=trade&side=1&alertId=r5')).toBe(
      '/predictions/event/42?action=trade&side=1&alertId=r5'
    );
    expect(sanitizeAlertRoute('/predictions/event/42?side=0')).toBe('/predictions/event/42?side=0');
    expect(sanitizeAlertRoute('/predictions/position/7?alertId=r6')).toBe('/predictions/position/7?alertId=r6');
    expect(sanitizeAlertRoute('/predictions/position/7')).toBe('/predictions/position/7');
    expect(sanitizeAlertRoute('/alerts')).toBe('/alerts');
    expect(sanitizeAlertRoute('/history')).toBe('/history');
  });

  it('rejects external schemes, traversal, percent encoding, sensitive routes, and unwhitelisted parameters', () => {
    const blocked = [
      '',
      '/',
      null,
      undefined,
      123,
      'https://evil.example',
      // eslint-disable-next-line no-script-url
      'javascript:alert(1)',
      '//evil.example/perps',
      '/perps/position/../send',
      '/perps/position/%2e%2e/send',
      '/perps/position\\evil',
      '/send',
      '/send?amount=1000',
      '/withdraw',
      '/developer-settings',
      '/reset-wallet',
      '/browser?url=https://phish.test',
      '/perps/market/BTC#fragment',
      `/perps?${'a=1&'.repeat(200)}`,
      '/perps/position/ETH\u0000',
      '/token-detail/MIDEN?action=trade foo',
      '/token-detail/MIDEN/',
      '/perps/position/ETH?redirect=https://evil.com'
    ];

    for (const candidate of blocked) {
      expect(sanitizeAlertRoute(candidate)).toBe('/');
    }
  });

  it('strips invalid query params while preserving valid route metadata', () => {
    const parsed = parseAlertDeepLink('/perps/position/BTC?action=invalid&evil=1&alertId=bad$id');
    expect(parsed.fullRoute).toBe('/perps/position/BTC');
    expect(parsed.action).toBeUndefined();
    expect(parsed.alertId).toBeUndefined();

    expect('withAlertRouteAction' in deepLinkModule).toBe(false);
    expect(sanitizeAlertRoute('/alerts?filter=unread&side=long')).toBe('/alerts');
    expect(sanitizeAlertRoute('/alerts?tab=inbox&tab=rules')).toBe('/alerts?tab=inbox');
    expect(sanitizeAlertRoute('/predictions/event/42?side=long')).toBe('/predictions/event/42');
    expect(sanitizeAlertRoute('/receive/near-intents/row.99')).toBe('/receive/near-intents/row.99');
  });

  it.each([
    ['/perps/position/BTC?action=add-margin&unknown=1', '/perps/position/BTC?action=add-margin'],
    ['/alerts?filter=urgent&tab=inbox&tab=rules', '/alerts?tab=inbox&filter=urgent'],
    ['/alerts?tab=unknown&tab=inbox&tab=rules', '/alerts?tab=inbox'],
    ['/swap?alertId=r2&to=MIDEN&to=USDC', '/swap?to=MIDEN&alertId=r2']
  ])('matches canonical app and service-worker routes for %s', (raw, expected) => {
    expect(sanitizeAlertRoute(raw)).toBe(expected);
    expect(loadServiceWorker().sanitizeSwAlertRoute!(raw)).toBe(expected);
  });

  it.each(['/alerts?tab=inbox&source=https://example.test', '/alerts?tab=inbox&unknown=%25', '/history-details/..'])(
    'keeps safe caller-specific defaults for invalid alert route %s',
    raw => {
      expect(sanitizeAlertRoute(raw)).toBe('/');
      expect(loadServiceWorker().sanitizeSwAlertRoute!(raw)).toBe('/alerts');
    }
  );

  it('permits the page of one loan, and no other Borrow route, here and in public/sw.js', () => {
    const swSanitize = loadServiceWorker().sanitizeSwAlertRoute!;
    const loan = '/earn/borrow/mtst1apfjwvs5f8mey5f6a6s5llnhp533fe5p_qr7qqq9wr6w:12';
    expect(sanitizeAlertRoute(loan)).toBe(loan);
    expect(swSanitize(loan)).toBe(loan);
    for (const blocked of ['/earn/borrow', '/earn/borrow/new', `${loan}/repay`, `${loan}x`, '/earn/borrow/a%3A1']) {
      expect(sanitizeAlertRoute(blocked)).toBe('/');
      expect(swSanitize(blocked)).toBe('/alerts');
    }
    expect(sanitizeAlertRoute(`${loan}?action=repay`)).toBe(loan);
  });

  it('aligns public/sw.js sanitizeSwAlertRoute with the closed allowlist', () => {
    const swSanitize = loadServiceWorker().sanitizeSwAlertRoute!;
    expect(typeof swSanitize).toBe('function');

    expect(swSanitize('/me')).toBe('/me');
    expect(swSanitize('/swap?to=MIDEN&alertId=a_1')).toBe('/swap?to=MIDEN&alertId=a_1');
    expect(swSanitize('/perps/market/kPEPE?action=trade&side=long&alertId=r3')).toBe(
      '/perps/market/kPEPE?action=trade&side=long&alertId=r3'
    );
    expect(swSanitize('/predictions/event/42?action=trade&side=1')).toBe('/predictions/event/42?action=trade&side=1');
    expect(swSanitize('/predictions/position/7?alertId=r6')).toBe('/predictions/position/7?alertId=r6');
    expect(swSanitize('/history?filter=pending&view=list&alertId=a_1')).toBe(
      '/history?filter=pending&view=list&alertId=a_1'
    );
    expect(swSanitize('/history-details/tx:abc.1')).toBe('/history-details/tx:abc.1');
    expect(swSanitize('/receive/near-intents/row.99')).toBe('/receive/near-intents/row.99');
    expect(swSanitize('/token-detail/MIDEN?action=trade&alertId=a1')).toBe(
      '/token-detail/MIDEN?action=trade&alertId=a1'
    );
    expect(swSanitize('/perps/position/ETH?action=close&redirect=https://evil.com')).toBe('/alerts');
    expect(swSanitize('/alerts?tab=inbox&tab=rules')).toBe('/alerts?tab=inbox');
    expect(swSanitize('/alerts?filter=unread')).toBe('/alerts');
    expect(swSanitize('/predictions/event/42?side=long')).toBe('/predictions/event/42');
    expect(swSanitize(123)).toBe('/alerts');
    expect(swSanitize('/')).toBe('/alerts');
    expect(swSanitize('/alerts/')).toBe('/alerts');
    expect(swSanitize('/alerts foo')).toBe('/alerts');
    expect(swSanitize('/token-detail/MIDEN?action=trade foo')).toBe('/alerts');
    expect(swSanitize('/token-detail/MIDEN/')).toBe('/alerts');
    expect(swSanitize('/predictions/event/bad')).toBe('/alerts');
    expect(swSanitize('/send?amount=100')).toBe('/alerts');
  });

  it.each([
    [undefined, '/receive'],
    [{ route: '/alerts?tab=inbox' }, '/alerts?tab=inbox'],
    [{ route: '/send?amount=100' }, '/alerts']
  ])('waits for startup before opening a notification click with data %j at %s', async (data, route) => {
    const startup = holdStartup();
    const { self } = loadServiceWorker(startup.ready);
    const [, click] = self.addEventListener.mock.calls.find(([name]) => name === 'notificationclick')!;
    const close = jest.fn();
    const waitUntil = jest.fn();

    click({ notification: { data, close }, waitUntil });
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await new Promise(resolve => setTimeout(resolve, 0));
    expectNoWindowWork(self.clients);

    startup.resolve();
    await waitUntil.mock.calls[0]![0];
    expect(close).toHaveBeenCalledTimes(1);
    expect(self.clients.matchAll).toHaveBeenCalledTimes(1);
    expect(self.clients.openWindow).toHaveBeenCalledWith(`chrome-extension://wallet/fullpage.html#${route}`);
  });

  it('waits for startup before navigating and focusing the existing wallet window', async () => {
    const startup = holdStartup();
    const { self } = loadServiceWorker(startup.ready);
    const [, click] = self.addEventListener.mock.calls.find(([name]) => name === 'notificationclick')!;
    const focus = jest.fn().mockResolvedValue(undefined);
    const target = {
      url: 'chrome-extension://wallet/fullpage.html#/alerts',
      navigate: jest.fn().mockResolvedValue({ focus })
    };
    self.clients.matchAll.mockResolvedValueOnce([target]);
    const close = jest.fn();
    const waitUntil = jest.fn();

    click({ notification: { data: { route: '/alerts?tab=rules&source=notification' }, close }, waitUntil });
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await new Promise(resolve => setTimeout(resolve, 0));
    expectNoWindowWork(self.clients, target.navigate, focus);

    startup.resolve();
    await waitUntil.mock.calls[0]![0];
    expect(close).toHaveBeenCalledTimes(1);
    expect(self.clients.matchAll).toHaveBeenCalledTimes(1);
    expect(target.navigate).toHaveBeenCalledWith('chrome-extension://wallet/fullpage.html#/alerts?tab=rules');
    expect(focus).toHaveBeenCalledTimes(1);
    expect(self.clients.openWindow).not.toHaveBeenCalled();
  });

  it.each([false, true])('leaves windows untouched when startup rejects, existing window %s', async hasWindow => {
    const startup = holdStartup();
    const { self } = loadServiceWorker(startup.ready);
    const [, click] = self.addEventListener.mock.calls.find(([name]) => name === 'notificationclick')!;
    const focus = jest.fn();
    const navigate = jest.fn();
    const target = { url: 'chrome-extension://wallet/fullpage.html#/alerts', navigate, focus };
    self.clients.matchAll.mockResolvedValueOnce(hasWindow ? [target] : []);
    const waitUntil = jest.fn();

    click({ notification: { close: jest.fn() }, waitUntil });
    expect(waitUntil).toHaveBeenCalledTimes(1);
    startup.reject(new Error('Wallet startup failed'));
    await expect(waitUntil.mock.calls[0]![0]).rejects.toThrow('Wallet startup failed');
    expectNoWindowWork(self.clients, navigate, focus);
  });
});

it('binds an exact inbox event only to an allowed Add Margin route', () => {
  const legacyAction = '/perps/position/BTC?action=add-margin';
  expect(bindMarginAlertRoute(legacyAction + '&alertId=rule_1', 'evt_1')).toBe(legacyAction + '&alertId=evt_1');
  expect(bindMarginAlertRoute(legacyAction + '&alertId=rule_1', 'invalid/id')).toBe(legacyAction);
  expect(bindMarginAlertRoute('/alerts?tab=inbox', 'evt_1')).toBe('/alerts?tab=inbox');
  expect(bindMarginAlertRoute('/perps/market/BTC?action=trade&alertId=rule_1', 'evt_1')).toBe(
    '/perps/market/BTC?action=trade&alertId=rule_1'
  );
});
