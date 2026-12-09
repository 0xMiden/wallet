import { buildPerpsWsManager, type PerpsWebSocketLike } from './ws-manager';

class FakeSocket implements PerpsWebSocketLike {
  static instances: FakeSocket[] = [];
  readyState = 0; // CONNECTING
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((err: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  sent: unknown[] = [];

  constructor(_url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  emitOpen() {
    this.readyState = 1;
    this.onopen?.();
  }
  emitMessage(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

describe('perps ws-manager', () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('routes candle and order-book messages to the requested market and interval', () => {
    const manager = buildPerpsWsManager({ wsUrl: 'wss://hl.test/ws', WebSocketCtor: FakeSocket });
    const candle = jest.fn();
    const book = jest.fn();
    const candleSubscription = { type: 'candle', coin: 'BTC', interval: '1m' } as const;
    const bookSubscription = { type: 'l2Book', coin: 'ETH', nSigFigs: 4 } as const;
    const removeCandle = manager.subscribe(candleSubscription, candle);
    const socket = FakeSocket.instances[0]!;
    socket.emitOpen();
    const removeBook = manager.subscribe(bookSubscription, book);

    expect(socket.sent).toEqual([
      { method: 'subscribe', subscription: candleSubscription },
      { method: 'subscribe', subscription: bookSubscription }
    ]);
    socket.emitMessage({ channel: 'candle', data: { s: 'ETH', i: '1m' } });
    socket.emitMessage({ channel: 'candle', data: { s: 'BTC', i: '5m' } });
    socket.emitMessage({ channel: 'l2Book', data: { coin: 'BTC' } });
    expect(candle).not.toHaveBeenCalled();
    expect(book).not.toHaveBeenCalled();

    const btcCandle = { s: 'BTC', i: '1m' };
    const ethBook = { coin: 'ETH', levels: [[], []] };
    socket.emitMessage({ channel: 'candle', data: btcCandle });
    socket.emitMessage({ channel: 'l2Book', data: ethBook });
    expect(candle).toHaveBeenCalledWith(btcCandle);
    expect(book).toHaveBeenCalledWith(ethBook);

    removeCandle();
    removeBook();
    removeBook();
    expect(manager.getStatus()).toBe('disconnected');
  });

  it('deduplicates account subscriptions when the address casing differs', () => {
    const manager = buildPerpsWsManager({ wsUrl: 'wss://hl.test/ws', WebSocketCtor: FakeSocket });
    const first = jest.fn();
    const second = jest.fn();
    const subscription = { type: 'orderUpdates', user: '0xAB' } as const;
    const removeFirst = manager.subscribe(subscription, first);
    const removeSecond = manager.subscribe({ ...subscription, user: '0xab' }, second);
    const socket = FakeSocket.instances[0]!;
    socket.emitOpen();

    expect(socket.sent).toEqual([{ method: 'subscribe', subscription }]);
    socket.emitMessage(null);
    socket.emitMessage({});
    socket.onmessage?.({ data: 'not JSON' });
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    const update = [{ status: 'filled' }];
    socket.emitMessage({ channel: 'orderUpdates', data: update });
    expect(first).toHaveBeenCalledWith(update);
    expect(second).toHaveBeenCalledWith(update);
    expect(manager.isFeedStale()).toBe(false);

    removeFirst();
    removeSecond();
    expect(socket.sent).toContainEqual({ method: 'unsubscribe', subscription });
  });

  it('retains a paused subscription and only reconnects once when resumed', () => {
    const manager = buildPerpsWsManager({
      wsUrl: 'wss://hl.test/ws',
      WebSocketCtor: FakeSocket,
      heartbeatMs: 1_000
    });
    const handler = jest.fn();
    const subscription = { type: 'l2Book', coin: 'BTC' } as const;
    manager.pause();
    const unsubscribe = manager.subscribe(subscription, handler);
    expect(FakeSocket.instances).toHaveLength(0);
    expect(manager.isFeedStale()).toBe(false);

    manager.resume();
    const socket = FakeSocket.instances[0]!;
    socket.emitOpen();
    manager.resume();
    jest.advanceTimersByTime(1_000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(socket.sent).toEqual([{ method: 'subscribe', subscription }, { method: 'ping' }]);

    jest.spyOn(socket, 'close').mockImplementationOnce(() => {
      throw new Error('Socket already closed');
    });
    manager.reset();
    unsubscribe();
    jest.advanceTimersByTime(2_000);
    expect(manager.getStatus()).toBe('disconnected');
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('retries when the socket cannot be constructed and stops retrying after unsubscribe', () => {
    let attempts = 0;
    class IntermittentSocket extends FakeSocket {
      constructor(url: string) {
        if (++attempts === 1) throw new Error('Socket unavailable');
        super(url);
      }
    }
    const status = jest.fn();
    const manager = buildPerpsWsManager({
      wsUrl: 'wss://hl.test/ws',
      WebSocketCtor: IntermittentSocket,
      reconnectBaseMs: 250,
      onStatusChange: status
    });
    const unsubscribe = manager.subscribe({ type: 'allMids' }, jest.fn());

    expect(manager.getStatus()).toBe('disconnected');
    jest.advanceTimersByTime(250);
    const socket = FakeSocket.instances[0]!;
    socket.emitOpen();
    expect(status.mock.calls).toEqual([['connecting'], ['disconnected'], ['connecting'], ['connected']]);
    socket.close();
    unsubscribe();
    jest.advanceTimersByTime(1_000);
    expect(attempts).toBe(2);
    expect(manager.getStatus()).toBe('disconnected');
  });

  it('multiplexes ref-counted subscriptions, deduplicates frames, and pauses/resumes cleanly', () => {
    const mgr = buildPerpsWsManager({
      wsUrl: 'wss://hl.test/ws',
      WebSocketCtor: FakeSocket as unknown as new (url: string) => PerpsWebSocketLike,
      staleThresholdMs: 5_000
    });

    const h1 = jest.fn();
    const h2 = jest.fn();
    const u1 = mgr.subscribe({ type: 'allMids' }, h1);
    const u2 = mgr.subscribe({ type: 'allMids' }, h2);

    expect(FakeSocket.instances).toHaveLength(1);
    const sock = FakeSocket.instances[0]!;
    sock.emitOpen();

    expect(sock.sent).toEqual([{ method: 'subscribe', subscription: { type: 'allMids' } }]);

    sock.emitMessage({ channel: 'allMids', data: { mids: { BTC: '95000' } } });
    expect(h1).toHaveBeenCalledWith({ mids: { BTC: '95000' } });
    expect(h2).toHaveBeenCalledWith({ mids: { BTC: '95000' } });

    u1();
    expect(sock.sent).toHaveLength(1); // still one subscriber
    mgr.pause();
    expect(sock.readyState).toBe(3);

    mgr.resume();
    expect(FakeSocket.instances).toHaveLength(2);
    FakeSocket.instances[1]!.emitOpen();
    expect(FakeSocket.instances[1]!.sent).toEqual([{ method: 'subscribe', subscription: { type: 'allMids' } }]);

    u2();
    expect(FakeSocket.instances[1]!.sent).toContainEqual({ method: 'unsubscribe', subscription: { type: 'allMids' } });
    mgr.reset();
  });

  it('triggers stale-price circuit breaker when mids stop arriving and recovers on reconnect', () => {
    const staleEvents: boolean[] = [];
    const mgr = buildPerpsWsManager({
      wsUrl: 'wss://hl.test/ws',
      WebSocketCtor: FakeSocket as unknown as new (url: string) => PerpsWebSocketLike,
      staleThresholdMs: 5_000,
      reconnectBaseMs: 250,
      onStaleChange: stale => staleEvents.push(stale)
    });

    const unsub = mgr.subscribe({ type: 'allMids' }, jest.fn());
    FakeSocket.instances[0]!.emitOpen();
    FakeSocket.instances[0]!.emitMessage({ channel: 'allMids', data: { mids: { BTC: '95000' } } });
    expect(mgr.isFeedStale()).toBe(false);

    jest.advanceTimersByTime(6_500);
    expect(mgr.isFeedStale()).toBe(true);
    expect(staleEvents).toContain(true);
    expect(FakeSocket.instances[0]!.readyState).toBe(3);
    expect(FakeSocket.instances.length).toBeGreaterThanOrEqual(2);

    const replacement = FakeSocket.instances[FakeSocket.instances.length - 1]!;
    replacement.emitOpen();
    replacement.emitMessage({ channel: 'allMids', data: { mids: { BTC: '95010' } } });
    expect(mgr.isFeedStale()).toBe(false);
    expect(staleEvents[staleEvents.length - 1]).toBe(false);

    unsub();
    mgr.reset();
  });

  it('keeps stale-price detection active while disconnected and when no mid ever arrives', () => {
    const staleEvents: boolean[] = [];
    const mgr = buildPerpsWsManager({
      wsUrl: 'wss://hl.test/ws',
      WebSocketCtor: FakeSocket as unknown as new (url: string) => PerpsWebSocketLike,
      staleThresholdMs: 5_000,
      reconnectBaseMs: 60_000,
      onStaleChange: stale => staleEvents.push(stale)
    });

    const unsub = mgr.subscribe({ type: 'allMids' }, jest.fn());
    FakeSocket.instances[0]!.emitOpen();

    // Never receives an initial mid frame -> becomes stale after threshold and closes zombie socket
    jest.advanceTimersByTime(6_000);
    expect(mgr.isFeedStale()).toBe(true);
    expect(FakeSocket.instances[0]!.readyState).toBe(3);
    expect(staleEvents).toEqual([true]);

    // Reconnect opens replacement socket -> fresh mid clears stale, then socket disconnects and stays closed past threshold
    jest.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toHaveLength(2);
    FakeSocket.instances[1]!.emitOpen();
    FakeSocket.instances[1]!.emitMessage({ channel: 'allMids', data: { mids: { BTC: '95000' } } });
    expect(mgr.isFeedStale()).toBe(false);
    expect(staleEvents).toEqual([true, false]);

    FakeSocket.instances[1]!.close();
    jest.advanceTimersByTime(6_000);
    expect(mgr.isFeedStale()).toBe(true);
    expect(staleEvents).toEqual([true, false, true]);

    // Pause clears active stale flag and stops stale polling; resume starts a fresh baseline
    mgr.pause();
    expect(staleEvents).toEqual([true, false, true, false]);
    const afterPauseCount = staleEvents.length;
    jest.advanceTimersByTime(10_000);
    expect(mgr.isFeedStale()).toBe(false);
    expect(staleEvents).toHaveLength(afterPauseCount);

    mgr.resume();
    expect(mgr.isFeedStale()).toBe(false);
    jest.advanceTimersByTime(6_000);
    expect(mgr.isFeedStale()).toBe(true);

    // Unsubscribing the last price stream resets stale state & timer, and re-subscribing starts fresh
    unsub();
    expect(staleEvents[staleEvents.length - 1]).toBe(false);
    expect(mgr.getLastMidUpdateAt()).toBeNull();
    const unsub2 = mgr.subscribe({ type: 'allMids' }, jest.fn());
    expect(mgr.isFeedStale()).toBe(false);
    unsub2();

    // Non-price subscriptions do not mark the price feed stale even past threshold.
    const unsubEvents = mgr.subscribe(
      { type: 'userEvents', user: '0x1111111111111111111111111111111111111111' },
      jest.fn()
    );
    jest.advanceTimersByTime(6_000);
    expect(mgr.isFeedStale()).toBe(false);
    unsubEvents();

    // reset() clears subscribedAt and staleTimer cleanly across fresh subscribe
    const unsubReset = mgr.subscribe({ type: 'allMids' }, jest.fn());
    jest.advanceTimersByTime(6_000);
    expect(mgr.isFeedStale()).toBe(true);
    mgr.reset();
    const unsubAfterReset = mgr.subscribe({ type: 'allMids' }, jest.fn());
    expect(mgr.isFeedStale()).toBe(false);
    unsubReset();
    unsubAfterReset();
    mgr.reset();
  });

  it('keeps feed healthy on heartbeat pong frames once mids arrive, while still tripping if no mid ever arrived', () => {
    const staleEvents: boolean[] = [];
    const mgr = buildPerpsWsManager({
      wsUrl: 'wss://hl.test/ws',
      WebSocketCtor: FakeSocket as unknown as new (url: string) => PerpsWebSocketLike,
      staleThresholdMs: 30_000,
      heartbeatMs: 15_000,
      reconnectBaseMs: 250,
      onStaleChange: stale => staleEvents.push(stale)
    });

    const unsub = mgr.subscribe({ type: 'allMids' }, jest.fn());
    const sock = FakeSocket.instances[0]!;
    sock.emitOpen();

    // Pong frames alone before any price frame do not mark the feed fresh.
    jest.advanceTimersByTime(15_000);
    sock.emitMessage({ channel: 'pong' });
    jest.advanceTimersByTime(16_500);
    expect(mgr.isFeedStale()).toBe(true);
    expect(sock.readyState).toBe(3);
    expect(staleEvents).toEqual([true]);

    // Replacement socket connects and receives an initial mid -> quiet 15s pongs keep the feed fresh.
    const sock2 = FakeSocket.instances[1]!;
    sock2.emitOpen();
    sock2.emitMessage({ channel: 'allMids', data: { mids: { ETH: '1530' } } });
    expect(mgr.isFeedStale()).toBe(false);
    expect(staleEvents).toEqual([true, false]);

    for (let i = 0; i < 4; i += 1) {
      jest.advanceTimersByTime(15_000);
      expect(sock2.sent.some(msg => (msg as { method?: string }).method === 'ping')).toBe(true);
      sock2.emitMessage({ channel: 'pong' });
      expect(mgr.isFeedStale()).toBe(false);
    }
    expect(staleEvents).toEqual([true, false]);

    // Stopping both mids and pongs trips stale after staleThresholdMs.
    jest.advanceTimersByTime(31_000);
    expect(mgr.isFeedStale()).toBe(true);
    expect(staleEvents).toEqual([true, false, true]);

    unsub();
    mgr.reset();
  });

  it('does not let pong frames on a newly reconnected socket keep prior mids fresh before a new price arrives', () => {
    const staleEvents: boolean[] = [];
    const mgr = buildPerpsWsManager({
      wsUrl: 'wss://hl.test/ws',
      WebSocketCtor: FakeSocket as unknown as new (url: string) => PerpsWebSocketLike,
      staleThresholdMs: 30_000,
      heartbeatMs: 15_000,
      reconnectBaseMs: 250,
      onStaleChange: stale => staleEvents.push(stale)
    });

    const unsub = mgr.subscribe({ type: 'allMids' }, jest.fn());
    const sock1 = FakeSocket.instances[0]!;
    sock1.emitOpen();
    sock1.emitMessage({ channel: 'allMids', data: { mids: { BTC: '95000' } } });
    expect(mgr.isFeedStale()).toBe(false);

    // Socket 1 disconnects; reconnect creates Socket 2, which sends pong without any fresh price frame.
    sock1.close();
    jest.advanceTimersByTime(300);
    expect(FakeSocket.instances).toHaveLength(2);
    const sock2 = FakeSocket.instances[1]!;
    sock2.emitOpen();

    jest.advanceTimersByTime(15_000);
    sock2.emitMessage({ channel: 'pong' });
    jest.advanceTimersByTime(17_000);

    // 32s elapsed since sock1's allMids; sock2's pong must not have refreshed lastAliveAt.
    expect(mgr.isFeedStale()).toBe(true);
    expect(staleEvents).toEqual([true]);
    expect(sock2.readyState).toBe(3);

    unsub();
    mgr.reset();
  });

  it('closes silent half-open sockets at staleThresholdMs, preserves stale tracking, and recovers on new socket mids', () => {
    const mgr = buildPerpsWsManager({
      wsUrl: 'wss://hl.test/ws',
      WebSocketCtor: FakeSocket as unknown as new (url: string) => PerpsWebSocketLike,
      staleThresholdMs: 5_000,
      reconnectBaseMs: 5_000
    });

    const unsub = mgr.subscribe({ type: 'allMids' }, jest.fn());
    const sock1 = FakeSocket.instances[0]!;
    sock1.emitOpen();
    sock1.emitMessage({ channel: 'allMids', data: { mids: { ETH: '1600' } } });
    expect(mgr.isFeedStale()).toBe(false);

    // Half-open socket goes completely silent for >5s -> closed, reconnect scheduled for 5s later.
    jest.advanceTimersByTime(6_000);
    expect(mgr.isFeedStale()).toBe(true);
    expect(sock1.readyState).toBe(3);
    expect(FakeSocket.instances).toHaveLength(1);

    // While waiting for reconnect, stale timer stays armed and keeps stale=true.
    jest.advanceTimersByTime(4_000);
    expect(mgr.isFeedStale()).toBe(true);
    expect(FakeSocket.instances).toHaveLength(1);

    // Reconnect fires -> new socket delivers allMids -> stale clears.
    jest.advanceTimersByTime(1_000);
    expect(FakeSocket.instances).toHaveLength(2);
    const sock2 = FakeSocket.instances[1]!;
    sock2.emitOpen();
    sock2.emitMessage({ channel: 'allMids', data: { mids: { ETH: '1601' } } });
    expect(mgr.isFeedStale()).toBe(false);

    unsub();
    mgr.reset();
  });
});
