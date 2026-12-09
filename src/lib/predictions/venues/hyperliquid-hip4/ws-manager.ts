import { buildHyperliquidWsCore, type WebSocketLike } from 'lib/perps/ws-core';
import { PREDICTIONS_STALE_PRICE_MS, PREDICTIONS_WS_HEARTBEAT_MS } from 'lib/predictions/config';
import { invertYesBookToNoLevels } from 'lib/predictions/math';
import type {
  CandleBar,
  CandleInterval,
  L2BookSnapshot,
  PredictionMergedOrderBook,
  PredictionSideIndex
} from 'lib/predictions/types';
import type { PredictionWsConnection } from 'lib/predictions/venue';

import { encodeOutcome, outcomeCoin, parseOutcomeCoin } from './encoding';
import { invertCandlesForSide1 } from './info-client';

export type PredictionsWebSocketLike = WebSocketLike;

type RawWsSub =
  | { type: 'l2Book'; coin: string; nSigFigs?: number }
  | { type: 'candle'; coin: string; interval: CandleInterval }
  | { type: 'userEvents'; user: string }
  | { type: 'orderUpdates'; user: string };

function subKey(sub: RawWsSub): string {
  switch (sub.type) {
    case 'l2Book':
      return `l2Book:${sub.coin}`;
    case 'candle':
      return `candle:${sub.coin}:${sub.interval}`;
    case 'userEvents':
    case 'orderUpdates':
      return `${sub.type}:${sub.user.toLowerCase()}`;
  }
}

/**
 * HIP-4 WebSocket connection manager delegating transport supervision to `buildHyperliquidWsCore`:
 * - Single `l2Book` subscription per outcome (`#<yesEnc>`) inverted locally to NO levels
 * - Heartbeat (`10s`) strictly shorter than stale timeout (`15s`)
 * - Liveness-guarded `pong` handling after at least 1 price frame on the current connection
 */
export function buildHip4WsConnection(opts: {
  wsUrl: string;
  WebSocketCtor?: new (url: string) => PredictionsWebSocketLike;
  staleThresholdMs?: number;
  heartbeatMs?: number;
  reconnectBaseMs?: number;
  now?: () => number;
  onStatusChange?: (status: 'disconnected' | 'connecting' | 'connected') => void;
  onStaleChange?: (stale: boolean) => void;
}): PredictionWsConnection {
  const getNow = opts.now ?? (() => Date.now());
  const core = buildHyperliquidWsCore<RawWsSub>({
    wsUrl: opts.wsUrl,
    WebSocketCtor: opts.WebSocketCtor,
    staleThresholdMs: opts.staleThresholdMs ?? PREDICTIONS_STALE_PRICE_MS,
    heartbeatMs: opts.heartbeatMs ?? PREDICTIONS_WS_HEARTBEAT_MS,
    reconnectBaseMs: opts.reconnectBaseMs,
    now: getNow,
    refreshStaleOnPong: 'after-price-frame',
    getSubscriptionKey: subKey,
    isPriceSubscription: sub => sub.type === 'l2Book' || sub.type === 'candle',
    isPriceChannel: channel => channel === 'l2Book' || channel === 'candle',
    matchesMessage: (sub, _channel, data) => {
      if (sub.type !== 'l2Book' && sub.type !== 'candle') return true;
      const rec = data as { coin?: string; s?: string; i?: string } | undefined;
      const coin = rec?.coin ?? rec?.s;
      if (coin && coin !== sub.coin) return false;
      if (sub.type === 'candle' && rec?.i && rec.i !== sub.interval) return false;
      return true;
    },
    onStatusChange: opts.onStatusChange,
    onStaleChange: opts.onStaleChange
  });

  return {
    subscribeOutcomeBook(outcomeId, onBook) {
      const yesCoin = outcomeCoin(encodeOutcome(outcomeId, 0));
      return core.subscribe({ type: 'l2Book', coin: yesCoin }, raw => {
        const snap = raw as L2BookSnapshot;
        const parsed = parseOutcomeCoin(snap?.coin ?? yesCoin);
        const resolvedId = parsed?.outcomeId ?? outcomeId;
        const yesBids = snap?.levels?.[0] ?? [];
        const yesAsks = snap?.levels?.[1] ?? [];
        const { noBids, noAsks } = invertYesBookToNoLevels(yesBids, yesAsks);
        const merged: PredictionMergedOrderBook = {
          outcomeId: resolvedId,
          yesCoin,
          time: snap?.time ?? getNow(),
          yesBids,
          yesAsks,
          noBids,
          noAsks
        };
        onBook(merged);
      });
    },

    subscribeOutcomeCandles(outcomeId, side: PredictionSideIndex, interval, onCandle) {
      const yesCoin = outcomeCoin(encodeOutcome(outcomeId, 0));
      return core.subscribe({ type: 'candle', coin: yesCoin, interval }, raw => {
        const bar = raw as CandleBar;
        if (!bar) return;
        onCandle(side === 1 ? invertCandlesForSide1([bar])[0]! : bar);
      });
    },

    subscribeUserEvents(user, onEvent) {
      return core.subscribe({ type: 'userEvents', user: user.toLowerCase() }, onEvent);
    },

    subscribeOrderUpdates(user, onUpdates) {
      return core.subscribe({ type: 'orderUpdates', user: user.toLowerCase() }, onUpdates);
    },

    getStatus: core.getStatus,
    isFeedStale: core.isFeedStale,
    reset: core.reset
  };
}
