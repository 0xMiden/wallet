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
});
