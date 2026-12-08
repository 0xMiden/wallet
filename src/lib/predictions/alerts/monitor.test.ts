import type { PerpsUserFill, PredictionAlertPayload } from 'lib/predictions/types';

import { buildPredictionsAlertMonitor } from './monitor';

describe('Predictions lockscreen-redacted alert monitor', () => {
  it('emits redacted fill and settlement notifications without PII, amounts, or market names, and deduplicates IDs', () => {
    const emitted: PredictionAlertPayload[] = [];
    const monitor = buildPredictionsAlertMonitor({
      notify: payload => emitted.push(payload),
      translate: k => k
    });

    const fill: PerpsUserFill = {
      coin: '#50',
      px: '0.625',
      sz: '150',
      side: 'B',
      time: 1000,
      startPosition: '0',
      dir: 'Buy',
      closedPnl: '0',
      hash: '0x00',
      oid: 10,
      crossed: true,
      fee: '0.1',
      feeToken: 'USDC',
      tid: 901
    };

    // Ignore non-HIP4 fills (e.g. BTC perp) and deduplicate repeated tid.
    monitor.evaluateFills([{ ...fill, coin: 'BTC', tid: 900 }, fill, fill]);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ kind: 'fill', route: '/predictions/event/5' });
    expect(emitted[0]!.body).not.toContain('150');
    expect(emitted[0]!.body).not.toContain('0.625');

    monitor.evaluateSettlements(
      {
        5: { outcomeId: 5, settledPxBySide: ['1', '0'], settleFractionSide0: 1, winningSide: 0 }
      },
      [5, 5]
    );
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({ kind: 'settled', route: '/predictions/event/5' });

    monitor.reset();
    monitor.evaluateFills([fill]);
    expect(emitted).toHaveLength(3);
  });
});
