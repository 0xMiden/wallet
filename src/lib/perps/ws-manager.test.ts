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

  it('triggers 5s stale-price circuit breaker when mids stop arriving', () => {
    const staleEvents: boolean[] = [];
    const mgr = buildPerpsWsManager({
      wsUrl: 'wss://hl.test/ws',
      WebSocketCtor: FakeSocket as unknown as new (url: string) => PerpsWebSocketLike,
      staleThresholdMs: 5_000,
      onStaleChange: stale => staleEvents.push(stale)
    });

    const unsub = mgr.subscribe({ type: 'allMids' }, jest.fn());
    FakeSocket.instances[0]!.emitOpen();
    FakeSocket.instances[0]!.emitMessage({ channel: 'allMids', data: { mids: { BTC: '95000' } } });
    expect(mgr.isFeedStale()).toBe(false);

    jest.advanceTimersByTime(6_000);
    expect(mgr.isFeedStale()).toBe(true);
    expect(staleEvents).toContain(true);

    FakeSocket.instances[0]!.emitMessage({ channel: 'allMids', data: { mids: { BTC: '95010' } } });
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

    // Never receives an initial mid frame -> becomes stale after threshold
    jest.advanceTimersByTime(6_000);
    expect(mgr.isFeedStale()).toBe(true);
    expect(staleEvents).toEqual([true]);

    // Fresh mid clears stale, then socket disconnects and stays closed past threshold
    FakeSocket.instances[0]!.emitMessage({ channel: 'allMids', data: { mids: { BTC: '95000' } } });
    expect(mgr.isFeedStale()).toBe(false);
    expect(staleEvents).toEqual([true, false]);

    FakeSocket.instances[0]!.close();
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
    expect(s0.sent).toEqual([{ method: 'subscribe', subscription: { type: 'allMids' } }]);

    // Socket error triggers close + reconnect timer
    s0.onerror?.(new Error('ws hiccup'));
    s0.close();
    jest.advanceTimersByTime(2_500);
    expect(FakeSocket.instances.length).toBeGreaterThanOrEqual(2);
    const s1 = FakeSocket.instances[1]!;
    s1.emitOpen();
    expect(s1.sent).toContainEqual({ method: 'subscribe', subscription: { type: 'allMids' } });

    // Pausing when already paused and resuming when not paused are safe no-ops
    mgr.pause();
    mgr.pause();
    mgr.resume();
    mgr.resume();
    unsubMain();
    mgr.reset();
  });
});
