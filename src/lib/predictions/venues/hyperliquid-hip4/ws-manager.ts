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

export interface PredictionsWebSocketLike {
  readyState: number;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: ((err: unknown) => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  send: (data: string) => void;
  close: () => void;
}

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
 * HIP-4 WebSocket connection manager with:
 * - Single `l2Book` subscription per outcome (`#<yesEnc>`) inverted locally to NO levels
 * - Heartbeat (`10s`) strictly shorter than stale timeout (`15s`)
 * - Liveness-guarded `pong` handling (`pong` counts toward liveness ONLY AFTER >= 1 price/book frame on the current connection)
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
  const staleThresholdMs = opts.staleThresholdMs ?? PREDICTIONS_STALE_PRICE_MS;
  const heartbeatMs = opts.heartbeatMs ?? PREDICTIONS_WS_HEARTBEAT_MS;
  const reconnectBaseMs = opts.reconnectBaseMs ?? 750;
  const getNow = opts.now ?? (() => Date.now());
  const WsCtor =
    opts.WebSocketCtor ??
    (typeof WebSocket !== 'undefined' ? (WebSocket as unknown as new (url: string) => PredictionsWebSocketLike) : null);

  interface Entry {
    sub: RawWsSub;
    handlers: Set<(data: unknown) => void>;
  }

  const entries = new Map<string, Entry>();
  let socket: PredictionsWebSocketLike | null = null;
  let runningNow = false;
  let reconnectAttempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let staleTimer: ReturnType<typeof setInterval> | null = null;
  let lastPriceUpdateAt: number | null = null;
  let subscribedAt: number | null = null;
  let hasPriceFrameOnConnection = false;
  let stale = false;
  let status: 'disconnected' | 'connecting' | 'connected' = 'disconnected';

  const setStatus = (next: 'disconnected' | 'connecting' | 'connected') => {
    if (status === next) return;
    status = next;
    opts.onStatusChange?.(next);
  };

  const setStale = (next: boolean) => {
    if (stale === next) return;
    stale = next;
    opts.onStaleChange?.(next);
  };

  const hasPriceSub = () => {
    for (const entry of entries.values()) {
      if (entry.sub.type === 'l2Book' || entry.sub.type === 'candle') return true;
    }
    return false;
  };

  const computeStale = (nowMs = getNow()) => {
    if (!hasPriceSub()) return false;
    const baseline =
      lastPriceUpdateAt === null
        ? subscribedAt
        : subscribedAt === null
          ? lastPriceUpdateAt
          : Math.max(lastPriceUpdateAt, subscribedAt);
    return baseline !== null && nowMs - baseline > staleThresholdMs;
  };

  const clearTimers = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (staleTimer !== null) {
      clearInterval(staleTimer);
      staleTimer = null;
    }
  };

  const sendFrame = (payload: unknown) => {
    if (socket && socket.readyState === 1) {
      socket.send(JSON.stringify(payload));
    }
  };

  const startTimers = () => {
    if (heartbeatTimer === null) {
      heartbeatTimer = setInterval(() => {
        sendFrame({ method: 'ping' });
      }, heartbeatMs);
      (heartbeatTimer as { unref?: () => void }).unref?.();
    }
    if (staleTimer === null) {
      staleTimer = setInterval(() => {
        setStale(computeStale());
      }, 1_000);
      (staleTimer as { unref?: () => void }).unref?.();
    }
  };

  const scheduleReconnect = () => {
    if (entries.size === 0 || reconnectTimer !== null) return;
    const delay = Math.min(reconnectBaseMs * 2 ** reconnectAttempts, 15_000);
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectIfNeeded();
    }, delay);
  };

  const connectIfNeeded = () => {
    if (entries.size === 0 || runningNow || socket || !WsCtor) return;
    runningNow = true;
    setStatus('connecting');
    try {
      const ws = new WsCtor(opts.wsUrl);
      socket = ws;
      ws.onopen = () => {
        runningNow = false;
        reconnectAttempts = 0;
        hasPriceFrameOnConnection = false;
        setStatus('connected');
        startTimers();
        for (const entry of entries.values()) {
          sendFrame({ method: 'subscribe', subscription: entry.sub });
        }
      };
      ws.onmessage = ev => {
        try {
          const parsed = JSON.parse(ev.data) as { channel?: string; data?: unknown };
          if (!parsed?.channel) return;
          if (parsed.channel === 'pong') {
            // Only treat pong as proof of live prices AFTER at least 1 price frame arrived on this connection.
            if (hasPriceFrameOnConnection) {
              lastPriceUpdateAt = getNow();
              setStale(false);
            }
            return;
          }
          if (parsed.channel === 'l2Book' || parsed.channel === 'candle') {
            hasPriceFrameOnConnection = true;
            lastPriceUpdateAt = getNow();
            setStale(false);
          }
          for (const entry of entries.values()) {
            if (entry.sub.type !== parsed.channel) continue;
            if (entry.sub.type === 'l2Book' || entry.sub.type === 'candle') {
              const rec = parsed.data as { coin?: string; s?: string; i?: string } | undefined;
              const coin = rec?.coin ?? rec?.s;
              if (coin && coin !== entry.sub.coin) continue;
              if (entry.sub.type === 'candle' && rec?.i && rec.i !== entry.sub.interval) continue;
            }
            for (const handler of entry.handlers) {
              handler(parsed.data);
            }
          }
        } catch {
          // Ignore malformed JSON frames
        }
      };
      ws.onerror = () => {};
      ws.onclose = () => {
        runningNow = false;
        hasPriceFrameOnConnection = false;
        if (socket === ws) socket = null;
        if (heartbeatTimer !== null) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        setStatus('disconnected');
        if (entries.size > 0) scheduleReconnect();
      };
    } catch {
      runningNow = false;
      hasPriceFrameOnConnection = false;
      socket = null;
      setStatus('disconnected');
      scheduleReconnect();
    }
  };

  const subscribeRaw = (sub: RawWsSub, handler: (data: unknown) => void) => {
    const key = subKey(sub);
    let entry = entries.get(key);
    const isNew = !entry;
    if (!entry) {
      entry = { sub, handlers: new Set() };
      entries.set(key, entry);
    }
    entry.handlers.add(handler);
    if (hasPriceSub()) {
      if (subscribedAt === null) subscribedAt = getNow();
      if (staleTimer === null) {
        staleTimer = setInterval(() => setStale(computeStale()), 1_000);
        (staleTimer as { unref?: () => void }).unref?.();
      }
    }
    if (isNew && socket?.readyState === 1) {
      sendFrame({ method: 'subscribe', subscription: sub });
    }
    connectIfNeeded();
    return () => {
      const cur = entries.get(key);
      if (!cur) return;
      cur.handlers.delete(handler);
      if (cur.handlers.size === 0) {
        entries.delete(key);
        if (socket?.readyState === 1) {
          sendFrame({ method: 'unsubscribe', subscription: sub });
        }
        if (!hasPriceSub()) {
          lastPriceUpdateAt = null;
          subscribedAt = null;
          hasPriceFrameOnConnection = false;
          setStale(false);
          if (staleTimer !== null) {
            clearInterval(staleTimer);
            staleTimer = null;
          }
        }
        if (entries.size === 0) {
          clearTimers();
          if (socket) {
            socket.close();
            socket = null;
          }
          setStatus('disconnected');
        }
      }
    };
  };

  return {
    subscribeOutcomeBook(outcomeId, onBook) {
      const yesCoin = outcomeCoin(encodeOutcome(outcomeId, 0));
      return subscribeRaw({ type: 'l2Book', coin: yesCoin }, raw => {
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
      return subscribeRaw({ type: 'candle', coin: yesCoin, interval }, raw => {
        const bar = raw as CandleBar;
        if (!bar) return;
        onCandle(side === 1 ? invertCandlesForSide1([bar])[0]! : bar);
      });
    },

    subscribeUserEvents(user, onEvent) {
      return subscribeRaw({ type: 'userEvents', user: user.toLowerCase() }, onEvent);
    },

    subscribeOrderUpdates(user, onUpdates) {
      return subscribeRaw({ type: 'orderUpdates', user: user.toLowerCase() }, onUpdates);
    },

    getStatus() {
      return status;
    },

    isFeedStale(nowMs) {
      return computeStale(nowMs);
    },

    reset() {
      entries.clear();
      clearTimers();
      hasPriceFrameOnConnection = false;
      lastPriceUpdateAt = null;
      subscribedAt = null;
      stale = false;
      runningNow = false;
      if (socket) {
        const s = socket;
        socket = null;
        s.onopen = null;
        s.onclose = null;
        s.onerror = null;
        s.onmessage = null;
        try {
          s.close();
        } catch {
          // Ignore close failures
        }
      }
      setStatus('disconnected');
    }
  };
}
