import type { HyperliquidNetwork } from 'lib/miden/perps-key/hyperliquid-digest';
import type { StorageProvider } from 'lib/platform/storage-adapter';
import { PREDICTIONS_DEFAULT_MAINNET_API_URL, PREDICTIONS_DEFAULT_MAINNET_WS_URL } from 'lib/predictions/config';
import type { PredictionsSignerPort } from 'lib/predictions/signing';
import { registerPredictionsWsResetHook } from 'lib/predictions/store';
import type { PredictionVenueId } from 'lib/predictions/types';
import type { PredictionVenueClient, PredictionWsConnection } from 'lib/predictions/venue';

import { buildHip4ExchangeClient } from './exchange-client';
import { buildHip4InfoClient } from './info-client';
import { buildHip4WsConnection, type PredictionsWebSocketLike } from './ws-manager';

export interface BuildHip4VenueOptions {
  apiUrl?: string;
  network?: HyperliquidNetwork;
  wsUrl?: string;
  signer: PredictionsSignerPort;
  fetchImpl?: typeof fetch;
  storage?: StorageProvider;
  WebSocketCtor?: new (url: string) => PredictionsWebSocketLike;
  onWsStatusChange?: (status: 'disconnected' | 'connecting' | 'connected') => void;
  onWsStaleChange?: (stale: boolean) => void;
}

function buildPassiveDisconnectedWsConnection(): PredictionWsConnection {
  const noopUnsub = () => {};
  return {
    subscribeOutcomeBook: () => noopUnsub,
    subscribeOutcomeCandles: () => noopUnsub,
    subscribeUserEvents: () => noopUnsub,
    subscribeOrderUpdates: () => noopUnsub,
    getStatus: () => 'disconnected',
    isFeedStale: () => false,
    reset: () => {}
  };
}

/**
 * Builds the Hyperliquid HIP-4 implementation of `PredictionVenueClient`.
 */
export function buildHyperliquidHip4VenueClient(opts: BuildHip4VenueOptions): PredictionVenueClient {
  const apiUrl = opts.apiUrl ?? PREDICTIONS_DEFAULT_MAINNET_API_URL;
  const wsUrl = opts.wsUrl ?? PREDICTIONS_DEFAULT_MAINNET_WS_URL;
  const info = buildHip4InfoClient({
    apiUrl,
    fetchImpl: opts.fetchImpl,
    storage: opts.storage
  });
  const exchange = buildHip4ExchangeClient({
    apiUrl,
    network: opts.network,
    signer: opts.signer,
    infoClient: info,
    fetchImpl: opts.fetchImpl,
    storage: opts.storage
  });
  let wsConn: PredictionWsConnection | null = null;
  let unsubWsReset: (() => void) | null = null;
  let disposed = false;

  return {
    venueId: 'hyperliquid-hip4',
    fetchMarkets: signal => info.fetchMarkets(signal),
    fetchMergedOrderBook: (outcomeId, signal) => info.fetchMergedOrderBook(outcomeId, undefined, signal),
    fetchOutcomeCandles: (outcomeId, side, interval, startTime, endTime, signal) =>
      info.fetchOutcomeCandles(outcomeId, side, interval, startTime, endTime, signal),
    fetchSpotClearinghouseState: (user, signal) => info.fetchSpotClearinghouseState(user, signal),
    fetchClearinghouseState: (user, signal) => info.fetchClearinghouseState(user, signal),
    fetchFrontendOpenOrders: (user, signal) => info.fetchFrontendOpenOrders(user, signal),
    fetchUserFillsByTime: (user, startTime, endTime, signal) =>
      info.fetchUserFillsByTime(user, startTime, endTime, signal),
    fetchUserNonFundingLedgerUpdates: (user, startTime, endTime, signal) =>
      info.fetchUserNonFundingLedgerUpdates(user, startTime, endTime, signal),
    fetchUserRole: (user, signal) => info.fetchUserRole(user, signal),
    fetchSettledOutcome: (outcomeId, signal, scalarBounds) => info.fetchSettledOutcome(outcomeId, signal, scalarBounds),
    fetchSettledOutcomesForHoldings: (outcomeIds, signal, scalarBoundsByOutcome) =>
      info.fetchSettledOutcomesForHoldings(outcomeIds, signal, scalarBoundsByOutcome),
    ensureAgentApproved: (accountPublicKey, burnerIndex, o) =>
      exchange.ensureAgentApproved(accountPublicKey, burnerIndex, o),
    placeOrder: input => exchange.placeOrder(input),
    cancelOrders: input => exchange.cancelOrders(input),
    usdClassTransfer: (network, accountPublicKey, burnerIndex, burnerAddress, amount, toPerp, signal) =>
      exchange.usdClassTransfer(network, accountPublicKey, burnerIndex, burnerAddress, amount, toPerp, signal),
    withdraw3: (network, accountPublicKey, burnerIndex, burnerAddress, amount, credential, signal) =>
      exchange.withdraw3(network, accountPublicKey, burnerIndex, burnerAddress, amount, credential, signal),
    spotSend: (network, accountPublicKey, burnerIndex, burnerAddress, destination, token, amount, credential, signal) =>
      exchange.spotSend(
        network,
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        destination,
        token,
        amount,
        credential,
        signal
      ),
    approveBuilderFee: (network, accountPublicKey, burnerIndex, burnerAddress, builder, feeBps, signal) =>
      exchange.approveBuilderFee(network, accountPublicKey, burnerIndex, burnerAddress, builder, feeBps, signal),
    reconcilePendingOrders: user =>
      exchange.reconcilePendingOrders?.(user) ?? Promise.resolve({ matched: [], remaining: 0 }),
    getWsConnection() {
      if (disposed) {
        return buildPassiveDisconnectedWsConnection();
      }
      if (!wsConn) {
        const created = buildHip4WsConnection({
          wsUrl,
          WebSocketCtor: opts.WebSocketCtor,
          onStatusChange: opts.onWsStatusChange,
          onStaleChange: opts.onWsStaleChange
        });
        wsConn = created;
        unsubWsReset = registerPredictionsWsResetHook(() => created.reset());
      }
      return wsConn;
    },
    dispose() {
      disposed = true;
      exchange.clearCache();
      unsubWsReset?.();
      unsubWsReset = null;
      wsConn?.reset();
      wsConn = null;
    }
  };
}

export function createPredictionVenueClient(
  venueId: PredictionVenueId,
  opts: BuildHip4VenueOptions
): PredictionVenueClient {
  if (venueId === 'hyperliquid-hip4') {
    return buildHyperliquidHip4VenueClient(opts);
  }
  throw new Error(`Prediction venue '${venueId}' is not yet enabled`);
}
