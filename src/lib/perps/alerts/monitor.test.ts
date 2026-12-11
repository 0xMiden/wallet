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

  it('resolves alert copy through custom translate callback and falls back to redacted defaults', () => {
    const notify = jest.fn();
    const translations: Record<string, string> = {
      perpsAlertUrgentTitle: 'Alerta urgente',
      perpsAlertCautionTitle: 'Advertencia de margen',
      perpsAlertMarginBody: 'Abre Miden Wallet para revisar el margen.',
      perpsAlertFillTitle: 'Orden ejecutada',
      perpsAlertFillBody: 'Abre Miden Wallet para ver actividad.'
    };
    const translatedMonitor = buildPerpsAlertMonitor({
      notify,
      translate: (key: string) => translations[key] ?? ''
    });

    translatedMonitor.evaluateClearinghouse(makeClearinghouse('88'), { BTC: '100' });
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'liquidation-caution',
        title: 'Advertencia de margen',
        body: 'Abre Miden Wallet para revisar el margen.'
      })
    );

    translatedMonitor.evaluateClearinghouse(makeClearinghouse('95'), { BTC: '100' });
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'liquidation-urgent',
        title: 'Alerta urgente',
        body: 'Abre Miden Wallet para revisar el margen.'
      })
    );

    translatedMonitor.evaluateFills([
      {
        coin: 'ETH',
        px: '3000',
        sz: '0.1',
        side: 'B',
        time: 1000,
        startPosition: '0',
        dir: 'Open Long',
        closedPnl: '0',
        hash: '0xdef',
        oid: 2,
        crossed: true,
        fee: '0.1',
        tid: 7
      }
    ]);
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'fill',
        title: 'Orden ejecutada',
        body: 'Abre Miden Wallet para ver actividad.'
      })
    );

    // Raw key or empty return falls back to default redacted copy without numbers or addresses.
    const fallbackMonitor = buildPerpsAlertMonitor({
      notify,
      translate: (key: string) => key
    });
    fallbackMonitor.evaluateClearinghouse(makeClearinghouse('88'), { BTC: '100' });
    const fallbackAlert = notify.mock.calls[notify.mock.calls.length - 1]![0];
    expect(fallbackAlert.title).toBe('Position health warning');
    expect(fallbackAlert.body).toBe('Open Bread to review margin health.');
  });

  it('waits for a live liquidation quote before notifying', () => {
    const notify = jest.fn();
    const monitor = buildPerpsAlertMonitor({ notify });
    const state = makeClearinghouse('96');

    monitor.evaluateClearinghouse(state, {});
    expect(notify).not.toHaveBeenCalled();

    monitor.evaluateClearinghouse(state, { BTC: '100' });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'liquidation-urgent' }));
  });

  it('keeps the liquidation cooldown when the live quote is missing', () => {
    const notify = jest.fn();
    const monitor = buildPerpsAlertMonitor({ notify, getNow: () => 1_000 });
    const state = makeClearinghouse('96', '120');

    monitor.evaluateClearinghouse(state, { BTC: '100' });
    monitor.evaluateClearinghouse(state, {});
    monitor.evaluateClearinghouse(state, { BTC: '100' });

    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('isolates liquidation cooldowns per burnerScope and caps seenFillIds FIFO', () => {
    let now = 2_000_000;
    const notify = jest.fn();
    const monitor = buildPerpsAlertMonitor({
      notify,
      getNow: () => now
    });
    // Burner A triggers BTC caution; Burner B must still trigger its own BTC caution without suppression.
    monitor.evaluateClearinghouse(makeClearinghouse('88'), { BTC: '100' }, '0xaaa');
    expect(notify).toHaveBeenCalledTimes(1);
    monitor.evaluateClearinghouse(makeClearinghouse('88'), { BTC: '100' }, '0xbbb');
    expect(notify).toHaveBeenCalledTimes(2);

    // Safe BTC on Burner B must NOT clear Burner A's cooldown; within cooldown Burner A stays suppressed.
    monitor.evaluateClearinghouse(makeClearinghouse('55'), { BTC: '100' }, '0xbbb');
    now += 60_000;
    monitor.evaluateClearinghouse(makeClearinghouse('88'), { BTC: '100' }, '0xaaa');
    expect(notify).toHaveBeenCalledTimes(2);

    // Safe BTC on Burner A clears only Burner A's cooldown, so re-entering caution notifies for A.
    monitor.evaluateClearinghouse(makeClearinghouse('55'), { BTC: '100' }, '0xaaa');
    monitor.evaluateClearinghouse(makeClearinghouse('88'), { BTC: '100' }, '0xaaa');
    expect(notify).toHaveBeenCalledTimes(3);

    // FIFO seenFillIds eviction: feeding > cap fills evicts the oldest tid while keeping the newest tid seen.
    notify.mockClear();
    const batchSize = 2_001;
    const batch: PerpsUserFill[] = Array.from({ length: batchSize }, (_, i) => ({
      coin: 'BTC',
      px: '95000',
      sz: '0.01',
      side: 'B',
      time: now + i,
      startPosition: '0',
      dir: 'Open Long',
      closedPnl: '0',
      hash: `0x${i.toString(16)}`,
      oid: i + 1,
      crossed: true,
      fee: '0.1',
      tid: i + 1
    }));
    monitor.evaluateFills(batch);
    expect(notify).toHaveBeenCalledTimes(batchSize);

    // Newest tid (2001) is still retained (deduplicated), whereas oldest tid (1) was evicted FIFO and re-notifies.
    monitor.evaluateFills([batch[batchSize - 1]!]);
    expect(notify).toHaveBeenCalledTimes(batchSize);
    monitor.evaluateFills([batch[0]!]);
    expect(notify).toHaveBeenCalledTimes(batchSize + 1);
  });

  it('assigns distinct deterministic notification IDs for BTC and ETH positions so alerts never overwrite each other', () => {
    const notify = jest.fn();
    const monitor = buildPerpsAlertMonitor({ notify });
    const twoAssetState: ClearinghouseState = {
      ...makeClearinghouse('88'),
      assetPositions: [
        makeClearinghouse('88').assetPositions[0]!,
        {
          type: 'oneWay',
          position: {
            ...makeClearinghouse('88').assetPositions[0]!.position,
            coin: 'ETH'
          }
        }
      ]
    };
    const quotes = { BTC: '100', ETH: '100' };
    monitor.evaluateClearinghouse(twoAssetState, quotes);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[0]![0].idOffset).not.toBe(notify.mock.calls[1]![0].idOffset);

    const reversedNotify = jest.fn();
    buildPerpsAlertMonitor({ notify: reversedNotify }).evaluateClearinghouse(
      { ...twoAssetState, assetPositions: [...twoAssetState.assetPositions].reverse() },
      quotes
    );
    expect(reversedNotify.mock.calls.map(([alert]) => [alert.route, alert.idOffset])).toEqual(
      notify.mock.calls.map(([alert]) => [alert.route, alert.idOffset]).reverse()
    );
  });

  it('resolves mixed-case mids keys case-insensitively during clearinghouse checks', () => {
    const notify = jest.fn();
    const monitor = buildPerpsAlertMonitor({ notify });
    const kpepeState: ClearinghouseState = {
      ...makeClearinghouse('0.0095', '0.02', '100'),
      assetPositions: [
        {
          type: 'oneWay',
          position: {
            ...makeClearinghouse('0.0095', '0.02', '100').assetPositions[0]!.position,
            coin: 'KPEPE'
          }
        }
      ]
    };
    monitor.evaluateClearinghouse(kpepeState, { kPEPE: '0.01' });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0].kind).toBe('liquidation-urgent');
  });
});
