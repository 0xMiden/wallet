export interface WebSocketLike {
  readyState: number;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: ((err: unknown) => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  send: (data: string) => void;
  close: () => void;
}

export interface HyperliquidWsCore<TSub extends { type: string }> {
  subscribe: (subscription: TSub, handler: (data: unknown) => void) => () => void;
  pause: () => void;
  resume: () => void;
  reset: () => void;
  isFeedStale: (now?: number) => boolean;
  getLastMidUpdateAt: () => number | null;
  getStatus: () => 'disconnected' | 'connecting' | 'connected';
}

export interface BuildHyperliquidWsCoreOptions<TSub extends { type: string }> {
  wsUrl: string;
  WebSocketCtor?: new (url: string) => WebSocketLike;
  staleThresholdMs: number;
  heartbeatMs: number;
  reconnectBaseMs?: number;
  now?: () => number;
  refreshStaleOnPong?: 'never' | 'after-price-frame';
  getSubscriptionKey: (sub: TSub) => string;
  isPriceSubscription?: (sub: TSub) => boolean;
  isPriceChannel: (channel: string) => boolean;
  matchesMessage?: (sub: TSub, channel: string, data: unknown) => boolean;
  onStatusChange?: (status: 'disconnected' | 'connecting' | 'connected') => void;
  onStaleChange?: (stale: boolean) => void;
}

function defaultMatchesMessage(sub: { type: string }, data: unknown): boolean {
  if (sub.type !== 'l2Book' && sub.type !== 'candle') return true;
  if (typeof data !== 'object' || data === null) return true;
  const expectedCoin = 'coin' in sub && typeof sub.coin === 'string' ? sub.coin : undefined;
  const dataCoin =
    'coin' in data && typeof data.coin === 'string'
      ? data.coin
      : 's' in data && typeof data.s === 'string'
        ? data.s
        : undefined;
  if (expectedCoin && dataCoin && dataCoin !== expectedCoin) return false;
  if (sub.type === 'candle') {
    const expectedInterval = 'interval' in sub && typeof sub.interval === 'string' ? sub.interval : undefined;
    const dataInterval = 'i' in data && typeof data.i === 'string' ? data.i : undefined;
    if (expectedInterval && dataInterval && dataInterval !== expectedInterval) return false;
  }
  return true;
}

/**
 * Shared ref-counted Hyperliquid WebSocket transport with stale-price supervision,
 * heartbeat pings, exponential backoff reconnects, and socket-identity guards.
 */
export function buildHyperliquidWsCore<TSub extends { type: string }>(
  opts: BuildHyperliquidWsCoreOptions<TSub>
): HyperliquidWsCore<TSub> {
  const reconnectBaseMs = opts.reconnectBaseMs ?? 750;
  const getNow = opts.now ?? (() => Date.now());
  const pongMode = opts.refreshStaleOnPong ?? 'never';
  const WsCtor =
    opts.WebSocketCtor ??
    (typeof WebSocket !== 'undefined' ? (WebSocket as unknown as new (url: string) => WebSocketLike) : null);

  interface Entry {
    sub: TSub;
    handlers: Set<(data: unknown) => void>;
  }

  const entries = new Map<string, Entry>();
  let socket: WebSocketLike | null = null;
  let paused = false;
  let runningNow = false;
  let reconnectAttempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let staleTimer: ReturnType<typeof setInterval> | null = null;
  let lastMidUpdateAt: number | null = null;
  let lastAliveAt: number | null = null;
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

  const hasPriceSubscription = () => {
    for (const entry of entries.values()) {
      const isPrice = opts.isPriceSubscription
        ? opts.isPriceSubscription(entry.sub)
        : opts.isPriceChannel(entry.sub.type);
      if (isPrice) return true;
    }
    return false;
  };

  const computeStale = (nowMs = getNow()) => {
    if (paused || !hasPriceSubscription()) return false;
    const freshnessAt = lastAliveAt ?? lastMidUpdateAt;
    let baseline = freshnessAt ?? subscribedAt;
    if (freshnessAt !== null && subscribedAt !== null) {
      baseline = Math.max(freshnessAt, subscribedAt);
    }
    return baseline !== null && nowMs - baseline > opts.staleThresholdMs;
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
      // Zombie socket stays open without price/pong traffic: close it and schedule a fresh connection.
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
      }, opts.heartbeatMs);
      (heartbeatTimer as { unref?: () => void }).unref?.();
    }
    ensureStaleTimer();
  };

  const scheduleReconnect = () => {
    if (paused || entries.size === 0 || runningNow || socket || reconnectTimer !== null) return;
    const delay = Math.min(reconnectBaseMs * 2 ** reconnectAttempts, 15_000);
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectIfNeeded();
    }, delay);
  };

  const connectIfNeeded = () => {
    if (paused || entries.size === 0 || runningNow || socket || !WsCtor) return;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    runningNow = true;
    setStatus('connecting');
    if (!runningNow || paused || entries.size === 0 || socket || reconnectTimer !== null) {
      if (!socket) {
        runningNow = false;
        setStatus('disconnected');
      }
      return;
    }
    try {
      const ws = new WsCtor(opts.wsUrl);
      socket = ws;
      ws.onopen = () => {
        if (socket !== ws) return;
        runningNow = false;
        reconnectAttempts = 0;
        hasPriceFrameOnConnection = false;
        setStatus('connected');
        if (socket !== ws || paused || entries.size === 0) return;
        startTimers();
        for (const entry of entries.values()) {
          sendFrame({ method: 'subscribe', subscription: entry.sub });
        }
      };
      ws.onmessage = ev => {
        if (socket !== ws) return;
        try {
          const parsed = JSON.parse(ev.data) as { channel?: string; data?: unknown };
          if (!parsed?.channel) return;
          if (parsed.channel === 'pong') {
            if (pongMode === 'after-price-frame' && hasPriceFrameOnConnection) {
              lastAliveAt = getNow();
              setStale(false);
            }
            return;
          }
          if (opts.isPriceChannel(parsed.channel)) {
            const now = getNow();
            hasPriceFrameOnConnection = true;
            lastMidUpdateAt = now;
            lastAliveAt = now;
            setStale(false);
          }
          for (const entry of entries.values()) {
            const sub = entry.sub;
            if (sub.type !== parsed.channel) continue;
            const matches = opts.matchesMessage
              ? opts.matchesMessage(sub, parsed.channel, parsed.data)
              : defaultMatchesMessage(sub, parsed.data);
            if (!matches) continue;
            for (const handler of entry.handlers) {
              handler(parsed.data);
            }
          }
        } catch {
          // Ignore malformed JSON frames
        }
      };
      ws.onerror = () => {
        if (socket !== ws) return;
      };
      ws.onclose = () => {
        if (socket !== ws) return;
        runningNow = false;
        hasPriceFrameOnConnection = false;
        if (socket === ws) socket = null;
        clearConnectionTimers();
        setStatus('disconnected');
        if (!paused && entries.size > 0) scheduleReconnect();
      };
    } catch {
      runningNow = false;
      hasPriceFrameOnConnection = false;
      socket = null;
      setStatus('disconnected');
      scheduleReconnect();
    }
  };

  const closeSocketOnly = () => {
    clearTimers();
    hasPriceFrameOnConnection = false;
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
      const key = opts.getSubscriptionKey(subscription);
      let entry = entries.get(key);
      const isNew = !entry;
      if (!entry) {
        entry = { sub: subscription, handlers: new Set() };
        entries.set(key, entry);
      }
      entry.handlers.add(handler);
      if (hasPriceSubscription()) {
        if (subscribedAt === null) subscribedAt = getNow();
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
          subscribedAt = null;
          lastMidUpdateAt = null;
          lastAliveAt = null;
          hasPriceFrameOnConnection = false;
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
      if (!paused) return;
      paused = false;
      if (hasPriceSubscription()) {
        subscribedAt = getNow();
        ensureStaleTimer();
      }
      connectIfNeeded();
    },

    reset() {
      paused = false;
      entries.clear();
      subscribedAt = null;
      lastMidUpdateAt = null;
      lastAliveAt = null;
      hasPriceFrameOnConnection = false;
      setStale(false);
      closeSocketOnly();
    },

    isFeedStale(nowMs = getNow()) {
      return computeStale(nowMs);
    },

    getLastMidUpdateAt() {
      return lastMidUpdateAt;
    },

    getStatus() {
      return status;
    }
  };
}
