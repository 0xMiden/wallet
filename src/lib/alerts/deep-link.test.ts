import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

import { parseAlertDeepLink, sanitizeAlertRoute, withAlertRouteAction } from './deep-link';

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

    expect(withAlertRouteAction('/perps/position/BTC', 'add-margin', 'alrt_9')).toBe(
      '/perps/position/BTC?action=add-margin&alertId=alrt_9'
    );
    expect(withAlertRouteAction('https://evil.com', 'trade')).toBe('/');
    expect(sanitizeAlertRoute('/alerts?filter=unread&side=long')).toBe('/alerts');
    expect(sanitizeAlertRoute('/alerts?tab=inbox&tab=rules')).toBe('/alerts?tab=inbox');
    expect(sanitizeAlertRoute('/predictions/event/42?side=long')).toBe('/predictions/event/42');
    expect(sanitizeAlertRoute('/receive/near-intents/row.99')).toBe('/receive/near-intents/row.99');
  });

  it('aligns public/sw.js sanitizeSwAlertRoute with the closed allowlist', () => {
    const swSrc = readFileSync(resolve(__dirname, '../../../public/sw.js'), 'utf8');
    const prefix = swSrc.slice(0, swSrc.indexOf('// Load the Vite-built background bundle'));
    const ctx: {
      self: { addEventListener: jest.Mock };
      chrome: Record<string, unknown>;
      sanitizeSwAlertRoute?: (raw: unknown) => string;
    } = {
      self: { addEventListener: jest.fn() },
      chrome: {
        runtime: {
          id: 'wallet',
          getURL: (p: string) => `chrome-extension://wallet/${p}`,
          onInstalled: { addListener: jest.fn() },
          onConnect: { addListener: jest.fn() },
          onMessage: { addListener: jest.fn() }
        }
      }
    };
    runInNewContext(prefix, ctx);
    const swSanitize = ctx.sanitizeSwAlertRoute!;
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
    expect(swSanitize('/token-detail/MIDEN?action=trade&alertId=a1')).toBe('/token-detail/MIDEN?action=trade&alertId=a1');
    expect(swSanitize('/perps/position/ETH?action=close&redirect=https://evil.com')).toBe(
      '/perps/position/ETH?action=close'
    );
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
});
