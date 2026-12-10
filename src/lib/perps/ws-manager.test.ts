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

  it('reconnects with backoff on close/error, ignores malformed JSON frames, and handles queued unsubscribes', () => {
    const staleEvents: boolean[] = [];
    const subHandler = jest.fn();
    const mgr = buildPerpsWsManager({
      wsUrl: 'wss://hl.test/ws',
      WebSocketCtor: FakeSocket as unknown as new (url: string) => PerpsWebSocketLike,
      staleThresholdMs: 5_000,
      reconnectBaseMs: 1_000,
      onStaleChange: stale => staleEvents.push(stale)
    });

    const unsubBeforeOpen = mgr.subscribe({ type: 'l2Book', coin: 'ETH' }, jest.fn());
    const unsubMain = mgr.subscribe({ type: 'allMids' }, subHandler);
    unsubBeforeOpen(); // unsubscribed while socket is still CONNECTING (readyState 0)

    const s0 = FakeSocket.instances[0]!;
    s0.onmessage?.({ data: 'not-valid-json{{{' });
    s0.onmessage?.({ data: JSON.stringify({ channel: 'pong' }) });
    s0.emitOpen();
    expect(mgr.getStatus()).toBe('connected');
    expect(s0.sent).toEqual([{ method: 'subscribe', subscription: { type: 'allMids' } }]);

    // onerror alone neither closes the socket nor triggers reconnect
    s0.onerror?.(new Error('ws hiccup'));
    jest.advanceTimersByTime(1_000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(mgr.getStatus()).toBe('connected');

    // First close schedules exponential backoff #1 at 1_000ms (still closed at 999ms)
    s0.close();
    expect(mgr.getStatus()).toBe('disconnected');
    jest.advanceTimersByTime(999);
    expect(FakeSocket.instances).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(mgr.getStatus()).toBe('connecting');

    // Second close while connecting pushes backoff #2 to 2_000ms (still disconnected at 1_999ms)
    const s1 = FakeSocket.instances[1]!;
    s1.close();
    expect(mgr.getStatus()).toBe('disconnected');
    jest.advanceTimersByTime(1_999);
    expect(FakeSocket.instances).toHaveLength(2);
    jest.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(3);
    const s2 = FakeSocket.instances[2]!;
    s2.emitOpen();
    expect(mgr.getStatus()).toBe('connected');
    expect(s2.sent).toContainEqual({ method: 'subscribe', subscription: { type: 'allMids' } });

    // Stale threshold flips true past 5s without allMids, closes silent s2, reconnects s3, then clears & delivers
    jest.advanceTimersByTime(5_500);
    expect(mgr.isFeedStale()).toBe(true);
    expect(staleEvents).toEqual([true]);
    expect(s2.readyState).toBe(3);
    jest.advanceTimersByTime(500);
    const s3 = FakeSocket.instances[FakeSocket.instances.length - 1]!;
    s3.emitOpen();
    s3.emitMessage({ channel: 'allMids', data: { mids: { BTC: '95123' } } });
    expect(subHandler).toHaveBeenCalledWith({ mids: { BTC: '95123' } });
    expect(mgr.isFeedStale()).toBe(false);
    expect(staleEvents).toEqual([true, false]);

    // Pausing twice and resuming twice are idempotent and do not spawn extra sockets
    const countBeforePause = FakeSocket.instances.length;
    mgr.pause();
    expect(mgr.getStatus()).toBe('disconnected');
    expect(mgr.isFeedStale()).toBe(false);
    mgr.pause();
    expect(mgr.getStatus()).toBe('disconnected');
    expect(FakeSocket.instances).toHaveLength(countBeforePause);

    mgr.resume();
    expect(mgr.getStatus()).toBe('connecting');
    expect(FakeSocket.instances).toHaveLength(countBeforePause + 1);
    mgr.resume();
    expect(mgr.getStatus()).toBe('connecting');
    expect(FakeSocket.instances).toHaveLength(countBeforePause + 1);
    FakeSocket.instances[FakeSocket.instances.length - 1]!.emitOpen();
    expect(mgr.getStatus()).toBe('connected');

    unsubMain();
    mgr.reset();
    expect(mgr.getStatus()).toBe('disconnected');
  });

  it('filters l2Book by coin and candle frames by coin and interval via ws-core defaults', () => {
    const mgr = buildPerpsWsManager({
      wsUrl: 'wss://hl.test/ws',
      WebSocketCtor: FakeSocket as unknown as new (url: string) => PerpsWebSocketLike,
      staleThresholdMs: 5_000
    });

    const btcBookHandler = jest.fn();
    const btc15mHandler = jest.fn();
    const unsubBook = mgr.subscribe({ type: 'l2Book', coin: 'BTC' }, btcBookHandler);
    const unsubCandle = mgr.subscribe({ type: 'candle', coin: 'BTC', interval: '15m' }, btc15mHandler);

    const sock = FakeSocket.instances[0]!;
    sock.emitOpen();

    sock.emitMessage({ channel: 'l2Book', data: { coin: 'ETH', levels: [[], []] } });
    sock.emitMessage({ channel: 'l2Book', data: { coin: 'BTC', levels: [[], []] } });
    expect(btcBookHandler).toHaveBeenCalledTimes(1);
    expect(btcBookHandler).toHaveBeenCalledWith({ coin: 'BTC', levels: [[], []] });

    sock.emitMessage({ channel: 'candle', data: { s: 'ETH', i: '15m', c: '3400' } });
    sock.emitMessage({ channel: 'candle', data: { s: 'BTC', i: '1h', c: '95000' } });
    sock.emitMessage({ channel: 'candle', data: { s: 'BTC', i: '15m', c: '95100' } });
    expect(btc15mHandler).toHaveBeenCalledTimes(1);
    expect(btc15mHandler).toHaveBeenCalledWith({ s: 'BTC', i: '15m', c: '95100' });

    unsubBook();
    unsubCandle();
    mgr.reset();
  });

  it('ignores resume() while unpaused in reconnect backoff and guards re-entrant status callbacks', () => {
    const staleEvents: boolean[] = [];
    const mgr = buildPerpsWsManager({
      wsUrl: 'wss://hl.test/ws',
      WebSocketCtor: FakeSocket as unknown as new (url: string) => PerpsWebSocketLike,
      staleThresholdMs: 5_000,
      reconnectBaseMs: 1_000,
      onStaleChange: stale => staleEvents.push(stale)
    });

    const unsub = mgr.subscribe({ type: 'allMids' }, jest.fn());
    FakeSocket.instances[0]!.emitOpen();

    // Advance past 3 closes so backoff #4 is 8_000ms (longer than 5_000ms staleThresholdMs).
    FakeSocket.instances[0]!.close();
    jest.advanceTimersByTime(1_000);
    FakeSocket.instances[1]!.close();
    jest.advanceTimersByTime(2_000);
    FakeSocket.instances[2]!.close();
    jest.advanceTimersByTime(4_000);
    FakeSocket.instances[3]!.close();
    expect(FakeSocket.instances).toHaveLength(4);
    expect(mgr.getStatus()).toBe('disconnected');

    // Advance 6_000ms (< 8_000ms backoff): feed becomes stale while unpaused and disconnected.
    jest.advanceTimersByTime(6_000);
    expect(mgr.isFeedStale()).toBe(true);

    // Calling resume() while never paused must NOT clear stale or bypass the remaining 2_000ms backoff.
    mgr.resume();
    expect(mgr.isFeedStale()).toBe(true);
    expect(FakeSocket.instances).toHaveLength(4);

    // Scheduled reconnect still fires at the original 8_000ms deadline.
    jest.advanceTimersByTime(2_000);
    expect(FakeSocket.instances).toHaveLength(5);

    // Calling subscribe() during an active reconnect backoff cancels the stale reconnectTimer before opening a new socket.
    FakeSocket.instances[4]!.close(); // schedules 16_000ms -> clamped 15_000ms backoff
    jest.advanceTimersByTime(500);
    const uDuringBackoff = mgr.subscribe({ type: 'l2Book', coin: 'BTC' }, jest.fn());
    expect(FakeSocket.instances).toHaveLength(6);
    jest.advanceTimersByTime(200);
    FakeSocket.instances[5]!.close(); // arms fresh 15_000ms backoff starting at t = 700ms
    // Advancing 14_300ms reaches t = 15_000ms (the cancelled old deadline), where no premature reconnect may fire.
    jest.advanceTimersByTime(14_300);
    expect(FakeSocket.instances).toHaveLength(6);
    jest.advanceTimersByTime(700);
    expect(FakeSocket.instances).toHaveLength(7);
    uDuringBackoff();
    unsub();
    mgr.reset();

    // Re-entrant subscribe inside onStatusChange('disconnected') must not arm a duplicate reconnectTimer.
    FakeSocket.instances = [];
    let disconnSubTriggered = false;
    let extraUnsub: (() => void) | undefined;
    const mgr2 = buildPerpsWsManager({
      wsUrl: 'wss://hl.test/ws',
      WebSocketCtor: FakeSocket as unknown as new (url: string) => PerpsWebSocketLike,
      staleThresholdMs: 5_000,
      reconnectBaseMs: 1_000,
      onStatusChange: status => {
        if (status === 'disconnected' && !disconnSubTriggered) {
          disconnSubTriggered = true;
          extraUnsub = mgr2.subscribe({ type: 'l2Book', coin: 'ETH' }, jest.fn());
        }
      }
    });
    const uMain2 = mgr2.subscribe({ type: 'allMids' }, jest.fn());
    FakeSocket.instances[0]!.emitOpen();
    FakeSocket.instances[0]!.close();
    expect(FakeSocket.instances).toHaveLength(2);
    jest.advanceTimersByTime(500);
    FakeSocket.instances[1]!.close();
    // 500ms after FakeSocket[1] closed (t = 1_000ms since FakeSocket[0] closed), no premature timer may fire.
    jest.advanceTimersByTime(500);
    expect(FakeSocket.instances).toHaveLength(2);
    // Remaining 500ms completes FakeSocket[1]'s 1_000ms backoff.
    jest.advanceTimersByTime(500);
    expect(FakeSocket.instances).toHaveLength(3);
    uMain2();
    extraUnsub?.();
    mgr2.reset();

    // Re-entrant pause()+resume() inside onStatusChange('connecting') where inner ctor throws must abort outer connectIfNeeded.
    let ctorThrows = false;
    let connectingHookDone = false;
    let ctorCalls = 0;
    class ThrowingOnceSocket extends FakeSocket {
      constructor(url: string) {
        ctorCalls += 1;
        if (ctorThrows) {
          throw new Error('inner ctor boom');
        }
        super(url);
      }
    }
    FakeSocket.instances = [];
    const mgr3 = buildPerpsWsManager({
      wsUrl: 'wss://hl.test/ws',
      WebSocketCtor: ThrowingOnceSocket as unknown as new (url: string) => PerpsWebSocketLike,
      staleThresholdMs: 5_000,
      reconnectBaseMs: 1_000,
      onStatusChange: status => {
        if (status === 'connecting' && !connectingHookDone) {
          connectingHookDone = true;
          mgr3.pause();
          ctorThrows = true;
          mgr3.resume();
        }
      }
    });
    const u3 = mgr3.subscribe({ type: 'allMids' }, jest.fn());
    // Exactly 1 ctor attempt (the inner resume() throwing); outer connectIfNeeded must NOT call ctor a second time!
    expect(ctorCalls).toBe(1);
    expect(FakeSocket.instances).toHaveLength(0);
    expect(mgr3.getStatus()).toBe('disconnected');
    ctorThrows = false;
    jest.advanceTimersByTime(1_000);
    expect(FakeSocket.instances).toHaveLength(1);
    u3();
    mgr3.reset();

    // Re-entrant pause() inside onStatusChange('connected') must not leave heartbeat or stale timers running.
    let connectedPaused = false;
    FakeSocket.instances = [];
    const mgr4 = buildPerpsWsManager({
      wsUrl: 'wss://hl.test/ws',
      WebSocketCtor: FakeSocket as unknown as new (url: string) => PerpsWebSocketLike,
      staleThresholdMs: 5_000,
      heartbeatMs: 1_000,
      onStatusChange: status => {
        if (status === 'connected' && !connectedPaused) {
          connectedPaused = true;
          mgr4.pause();
        }
      }
    });
    const u4 = mgr4.subscribe({ type: 'allMids' }, jest.fn());
    FakeSocket.instances[0]!.emitOpen();
    expect(mgr4.getStatus()).toBe('disconnected');
    expect(jest.getTimerCount()).toBe(0);
    u4();
    mgr4.reset();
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
