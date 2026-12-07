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
});
