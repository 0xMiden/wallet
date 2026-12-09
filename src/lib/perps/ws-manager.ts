import { PERPS_STALE_PRICE_MS, PERPS_WS_HEARTBEAT_MS } from './config';
import type { CandleInterval } from './types';

export type PerpsWsSubscription =
  | { type: 'allMids' }
  | { type: 'l2Book'; coin: string; nSigFigs?: number }
  | { type: 'candle'; coin: string; interval: CandleInterval }
  | { type: 'webData2'; user: string }
  | { type: 'userEvents'; user: string }
  | { type: 'orderUpdates'; user: string };

export interface PerpsWebSocketLike {
  readyState: number;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: ((err: unknown) => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  send: (data: string) => void;
  close: () => void;
}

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
  const staleThresholdMs = opts.staleThresholdMs ?? PERPS_STALE_PRICE_MS;
  const heartbeatMs = opts.heartbeatMs ?? PERPS_WS_HEARTBEAT_MS;
  const reconnectBaseMs = opts.reconnectBaseMs ?? 750;
  const WsCtor =
    opts.WebSocketCtor ??
    (typeof WebSocket !== 'undefined' ? (WebSocket as unknown as new (url: string) => PerpsWebSocketLike) : null);

  interface Entry {
    sub: PerpsWsSubscription;
    handlers: Set<(data: unknown) => void>;
  }

  const entries = new Map<string, Entry>();
  let socket: PerpsWebSocketLike | null = null;
  let paused = false;
  let runningNow = false;
  let reconnectAttempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let staleTimer: ReturnType<typeof setInterval> | null = null;
  let lastMidUpdateAt: number | null = null;
  let lastAliveAt: number | null = null;
  let hasPriceOnCurrentSocket = false;
  let subscribedAt: number | null = null;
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

  const hasPriceSubscription = () => {
    for (const entry of entries.values()) {
      const t = entry.sub.type;
      if (t === 'allMids' || t === 'l2Book' || t === 'candle') return true;
    }
    return false;
  };

  const computeStale = (now = Date.now()) => {
    if (paused || !hasPriceSubscription()) return false;
    const freshnessAt = lastAliveAt ?? lastMidUpdateAt;
    let baseline = freshnessAt ?? subscribedAt;
    if (freshnessAt !== null && subscribedAt !== null) {
      baseline = Math.max(freshnessAt, subscribedAt);
    }
    return baseline !== null && now - baseline > staleThresholdMs;
  };

  const clearConnectionTimers = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const stopStaleTimer = () => {
    if (staleTimer !== null) {
      clearInterval(staleTimer);
      staleTimer = null;
    }
  };

  const clearTimers = () => {
    clearConnectionTimers();
    stopStaleTimer();
  };

  const checkStale = () => {
    const isStale = computeStale();
    setStale(isStale);
    if (isStale && !paused && socket && socket.readyState === 1 && entries.size > 0) {
      // Zombie socket stays open without price traffic: close it and schedule a fresh connection.
      closeSocketOnly();
      if (hasPriceSubscription()) {
        ensureStaleTimer();
      }
      scheduleReconnect();
    }
  };

  const ensureStaleTimer = () => {
    if (staleTimer === null) {
      staleTimer = setInterval(checkStale, 1_000);
      (staleTimer as { unref?: () => void }).unref?.();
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
    ensureStaleTimer();
  };

  const scheduleReconnect = () => {
    if (paused || entries.size === 0 || reconnectTimer !== null) return;
    const delay = Math.min(reconnectBaseMs * 2 ** reconnectAttempts, 15_000);
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectIfNeeded();
    }, delay);
  };

  const connectIfNeeded = () => {
    if (paused || entries.size === 0 || runningNow || socket || !WsCtor) return;
    runningNow = true;
    setStatus('connecting');
    try {
      const ws = new WsCtor(opts.wsUrl);
      socket = ws;
      ws.onopen = () => {
        hasPriceOnCurrentSocket = false;
        runningNow = false;
        reconnectAttempts = 0;
        setStatus('connected');
        startTimers();
        for (const entry of entries.values()) {
          sendFrame({ method: 'subscribe', subscription: entry.sub });
        }
      };
      ws.onmessage = ev => {
        try {
          const parsed = JSON.parse(ev.data) as { channel?: string; data?: unknown };
          if (!parsed || !parsed.channel) return;
          if (parsed.channel === 'pong') {
            if (hasPriceOnCurrentSocket) {
              lastAliveAt = Date.now();
              setStale(false);
            }
            return;
          }
          if (parsed.channel === 'allMids' || parsed.channel === 'l2Book' || parsed.channel === 'candle') {
            const now = Date.now();
            hasPriceOnCurrentSocket = true;
            lastMidUpdateAt = now;
            lastAliveAt = now;
            setStale(false);
          }
          for (const entry of entries.values()) {
            const sub = entry.sub;
            if (sub.type !== parsed.channel) continue;
            if (sub.type === 'l2Book' || sub.type === 'candle') {
              const dataRec = parsed.data as { coin?: string; s?: string; i?: string } | undefined;
              const coin = dataRec?.coin ?? dataRec?.s;
              if (coin && coin !== sub.coin) continue;
              if (sub.type === 'candle' && dataRec?.i && dataRec.i !== sub.interval) continue;
            }
            for (const handler of entry.handlers) {
              handler(parsed.data);
            }
          }
        } catch {
          // Ignore non-JSON frames
        }
      };
      ws.onerror = () => {
        // Closed handler performs reconnect
      };
      ws.onclose = () => {
        hasPriceOnCurrentSocket = false;
        runningNow = false;
        if (socket === ws) socket = null;
        clearConnectionTimers();
        setStatus('disconnected');
        if (!paused && entries.size > 0) {
          scheduleReconnect();
        }
      };
    } catch {
      runningNow = false;
      socket = null;
      setStatus('disconnected');
      scheduleReconnect();
    }
  };

  const closeSocketOnly = () => {
    hasPriceOnCurrentSocket = false;
    clearTimers();
    const s = socket;
    socket = null;
    runningNow = false;
    if (s) {
      s.onopen = null;
      s.onmessage = null;
      s.onerror = null;
      s.onclose = null;
      try {
        s.close();
      } catch {
        // Ignore close failures
      }
    }
    setStatus('disconnected');
  };

  return {
    subscribe(subscription, handler) {
      const key = canonicalSubscriptionKey(subscription);
      let entry = entries.get(key);
      const isNew = !entry;
      if (!entry) {
        entry = { sub: subscription, handlers: new Set() };
        entries.set(key, entry);
      }
      entry.handlers.add(handler);
      if (hasPriceSubscription()) {
        if (subscribedAt === null) subscribedAt = Date.now();
        if (!paused) ensureStaleTimer();
      }
      if (isNew && socket?.readyState === 1 && !paused) {
        sendFrame({ method: 'subscribe', subscription });
      }
      connectIfNeeded();

      return () => {
        const cur = entries.get(key);
        if (!cur) return;
        cur.handlers.delete(handler);
        if (cur.handlers.size === 0) {
          entries.delete(key);
          if (socket?.readyState === 1) {
            sendFrame({ method: 'unsubscribe', subscription: cur.sub });
          }
        }
        if (!hasPriceSubscription()) {
          hasPriceOnCurrentSocket = false;
          subscribedAt = null;
          lastMidUpdateAt = null;
          lastAliveAt = null;
          setStale(false);
          stopStaleTimer();
        }
        if (entries.size === 0) {
          closeSocketOnly();
        }
      };
    },

    pause() {
      paused = true;
      setStale(false);
      closeSocketOnly();
    },

    resume() {
      if (!paused && socket) return;
      paused = false;
      if (hasPriceSubscription()) {
        subscribedAt = Date.now();
        ensureStaleTimer();
      }
      connectIfNeeded();
    },

    reset() {
      paused = false;
      entries.clear();
      hasPriceOnCurrentSocket = false;
      subscribedAt = null;
      lastMidUpdateAt = null;
      lastAliveAt = null;
      setStale(false);
      closeSocketOnly();
    },

    isFeedStale(now = Date.now()) {
      return computeStale(now);
    },

    getLastMidUpdateAt() {
      return lastMidUpdateAt;
    },

    getStatus() {
      return status;
    }
  };
}
