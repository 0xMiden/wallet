import { PERPS_STALE_PRICE_MS, PERPS_WS_HEARTBEAT_MS } from './config';
import type { CandleInterval } from './types';
import { buildHyperliquidWsCore, type WebSocketLike } from './ws-core';

export type PerpsWsSubscription =
  | { type: 'allMids' }
  | { type: 'l2Book'; coin: string; nSigFigs?: number }
  | { type: 'candle'; coin: string; interval: CandleInterval }
  | { type: 'webData2'; user: string }
  | { type: 'userEvents'; user: string }
  | { type: 'orderUpdates'; user: string };

export type PerpsWebSocketLike = WebSocketLike;

export interface PerpsWsManager {
  subscribe: (subscription: PerpsWsSubscription, handler: (data: unknown) => void) => () => void;
  pause: () => void;
  resume: () => void;
  reset: () => void;
  isFeedStale: (now?: number) => boolean;
  getLastMidUpdateAt: () => number | null;
  getStatus: () => 'disconnected' | 'connecting' | 'connected';
}

function canonicalSubscriptionKey(sub: PerpsWsSubscription): string {
  switch (sub.type) {
    case 'allMids':
      return 'allMids';
    case 'l2Book':
      return `l2Book:${sub.coin}:${sub.nSigFigs ?? ''}`;
    case 'candle':
      return `candle:${sub.coin}:${sub.interval}`;
    case 'webData2':
    case 'userEvents':
    case 'orderUpdates':
      return `${sub.type}:${sub.user.toLowerCase()}`;
  }
}

export function buildPerpsWsManager(opts: {
  wsUrl: string;
  WebSocketCtor?: new (url: string) => PerpsWebSocketLike;
  staleThresholdMs?: number;
  heartbeatMs?: number;
  reconnectBaseMs?: number;
  onStatusChange?: (status: 'disconnected' | 'connecting' | 'connected') => void;
  onStaleChange?: (stale: boolean) => void;
}): PerpsWsManager {
  return buildHyperliquidWsCore<PerpsWsSubscription>({
    wsUrl: opts.wsUrl,
    WebSocketCtor: opts.WebSocketCtor,
    staleThresholdMs: opts.staleThresholdMs ?? PERPS_STALE_PRICE_MS,
    heartbeatMs: opts.heartbeatMs ?? PERPS_WS_HEARTBEAT_MS,
    reconnectBaseMs: opts.reconnectBaseMs,
    refreshStaleOnPong: 'after-price-frame',
    getSubscriptionKey: canonicalSubscriptionKey,
    isPriceChannel: channel => channel === 'allMids' || channel === 'l2Book' || channel === 'candle',
    onStatusChange: opts.onStatusChange,
    onStaleChange: opts.onStaleChange
  });
}
