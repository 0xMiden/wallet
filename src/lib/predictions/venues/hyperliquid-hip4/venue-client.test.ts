import type { PredictionsSignerPort } from 'lib/predictions/signing';
import { usePredictionsStore } from 'lib/predictions/store';

import { buildHyperliquidHip4VenueClient, createPredictionVenueClient } from './venue-client';

describe('HIP-4 venue client factory', () => {
  it('creates hyperliquid-hip4 venue and resets WS automatically when Predictions store locks', () => {
    const signer = {} as PredictionsSignerPort;
    const client = createPredictionVenueClient('hyperliquid-hip4', { signer });
    expect(client.venueId).toBe('hyperliquid-hip4');

    const ws = client.getWsConnection();
    const resetSpy = jest.spyOn(ws, 'reset');
    usePredictionsStore.getState().resetOnLock();
    expect(resetSpy).toHaveBeenCalledTimes(1);

    expect(() => createPredictionVenueClient('polymarket', { signer })).toThrow(/polymarket/i);
    expect(buildHyperliquidHip4VenueClient({ signer }).venueId).toBe('hyperliquid-hip4');
  });

  it('returns passive disconnected no-op connection when getWsConnection is called after dispose()', () => {
    const signer = {} as PredictionsSignerPort;
    const ctorSpy = jest.fn();
    const client = createPredictionVenueClient('hyperliquid-hip4', {
      signer,
      WebSocketCtor: class {
        constructor(url: string) {
          ctorSpy(url);
        }
        send() {}
        close() {}
      } as never
    });

    client.dispose?.();
    const afterDisposeWs = client.getWsConnection();
    const unsub = afterDisposeWs.subscribeOutcomeBook(5, () => {});
    unsub();
    afterDisposeWs.subscribeOutcomeCandles(5, 1, '1h', () => {})();
    afterDisposeWs.subscribeUserEvents('0x1111111111111111111111111111111111111111', () => {})();
    afterDisposeWs.subscribeOrderUpdates('0x1111111111111111111111111111111111111111', () => {})();
    expect(afterDisposeWs.getStatus()).toBe('disconnected');
    expect(afterDisposeWs.isFeedStale()).toBe(false);
    expect(ctorSpy).not.toHaveBeenCalled();

    const resetSpy = jest.spyOn(afterDisposeWs, 'reset');
    usePredictionsStore.getState().resetOnLock();
    expect(resetSpy).not.toHaveBeenCalled();
    afterDisposeWs.reset();
    expect(afterDisposeWs.getStatus()).toBe('disconnected');
  });
});
