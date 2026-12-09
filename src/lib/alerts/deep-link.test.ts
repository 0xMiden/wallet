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
    expect(sanitizeAlertRoute('/receive/near-intents/row_99')).toBe('/receive/near-intents/row_99');
    expect(sanitizeAlertRoute('/token-detail/MIDEN?action=trade&alertId=alrt_1')).toBe(
      '/token-detail/MIDEN?action=trade&alertId=alrt_1'
    );
    expect(sanitizeAlertRoute('/token-detail/0x0123456789abcdef0123456789abcd?action=trade')).toBe(
      '/token-detail/0x0123456789abcdef0123456789abcd?action=trade'
    );
    expect(sanitizeAlertRoute('/swap?to=MIDEN&alertId=r2')).toBe('/swap?to=MIDEN&alertId=r2');
    expect(sanitizeAlertRoute('/perps/market/BTC?action=trade&side=long&alertId=r3')).toBe(
      '/perps/market/BTC?action=trade&side=long&alertId=r3'
    );
    expect(sanitizeAlertRoute('/perps/position/ETH?action=add-margin&alertId=r4')).toBe(
      '/perps/position/ETH?action=add-margin&alertId=r4'
    );
    expect(sanitizeAlertRoute('/predictions/event/42?action=trade&side=1&alertId=r5')).toBe(
      '/predictions/event/42?action=trade&side=1&alertId=r5'
    );
    expect(sanitizeAlertRoute('/predictions/position/7?alertId=r6')).toBe('/predictions/position/7?alertId=r6');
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
  });
});
