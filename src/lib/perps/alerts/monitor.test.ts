import type { ClearinghouseState, PerpsUserFill } from 'lib/perps/types';

import { buildPerpsAlertMonitor } from './monitor';

function makeClearinghouse(liqPx: string, entryPx = '100', szi = '1'): ClearinghouseState {
  return {
    marginSummary: { accountValue: '100', totalNtlPos: '100', totalRawUsd: '100', totalMarginUsed: '10' },
    crossMarginSummary: { accountValue: '100', totalNtlPos: '100', totalRawUsd: '100', totalMarginUsed: '10' },
    crossMaintenanceMarginUsed: '5',
    withdrawable: '90',
    assetPositions: [
      {
        type: 'oneWay',
        position: {
          coin: 'BTC',
          szi,
          leverage: { type: 'cross', value: 10 },
          entryPx,
          positionValue: '100',
          unrealizedPnl: '0',
          returnOnEquity: '0',
          liquidationPx: liqPx,
          marginUsed: '10',
          maxLeverage: 50
        }
      }
    ],
    time: 1
  };
}

describe('perps privacy-preserving alert monitor', () => {
  it('emits redacted liquidation warnings (<15% caution, <8% urgent) and fill notifications with cooldown deduplication', () => {
    let now = 1_000_000;
    const notify = jest.fn();
    const monitor = buildPerpsAlertMonitor({
      notify,
      getNow: () => now
    });

    // Safe position (45% distance) -> no alert
    monitor.evaluateClearinghouse(makeClearinghouse('55'), { BTC: '100' });
    expect(notify).not.toHaveBeenCalled();

    // Caution (<15% distance: mark=100, liq=88 => 12%)
    monitor.evaluateClearinghouse(makeClearinghouse('88'), { BTC: '100' });
    expect(notify).toHaveBeenCalledTimes(1);
    const alert1 = notify.mock.calls[0]![0];
    expect(alert1.route).toBe('/perps/position/BTC');
    // Strictly redacted lockscreen copy: NO dollar amounts, NO numbers, NO addresses!
    expect(`${alert1.title} ${alert1.body}`).not.toMatch(/[\d$]|0x/i);

    // Same tier within 15m cooldown -> deduplicated
    now += 60_000;
    monitor.evaluateClearinghouse(makeClearinghouse('88'), { BTC: '100' });
    expect(notify).toHaveBeenCalledTimes(1);

    // Escalates to Urgent (<8% distance: liq=95 => 5%) -> notifies immediately
    monitor.evaluateClearinghouse(makeClearinghouse('95'), { BTC: '100' });
    expect(notify).toHaveBeenCalledTimes(2);
    expect(`${notify.mock.calls[1]![0].title} ${notify.mock.calls[1]![0].body}`).not.toMatch(/[\d$]|0x/i);

    // Order fills also produce redacted alerts deduplicated by tid
    const fill: PerpsUserFill = {
      coin: 'BTC',
      px: '95000',
      sz: '0.01',
      side: 'B',
      time: now,
      startPosition: '0',
      dir: 'Open Long',
      closedPnl: '0',
      hash: '0xabc',
      oid: 1,
      crossed: true,
      fee: '0.5',
      tid: 42
    };
    monitor.evaluateFills([fill]);
    monitor.evaluateFills([fill]);
    expect(notify).toHaveBeenCalledTimes(3);
    expect(`${notify.mock.calls[2]![0].title} ${notify.mock.calls[2]![0].body}`).not.toMatch(/[\d$]|0x/i);

    monitor.reset();
    monitor.evaluateFills([fill]);
    expect(notify).toHaveBeenCalledTimes(4);
  });
});
