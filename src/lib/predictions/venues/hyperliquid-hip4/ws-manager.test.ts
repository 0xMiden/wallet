import { PREDICTIONS_STALE_PRICE_MS, PREDICTIONS_WS_HEARTBEAT_MS } from 'lib/predictions/config';
import type { CandleBar, PredictionMergedOrderBook } from 'lib/predictions/types';

import { buildHip4WsConnection, type PredictionsWebSocketLike } from './ws-manager';

class FakeWebSocket implements PredictionsWebSocketLike {
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((err: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  sent: string[] = [];

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  emitMessage(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

describe('HIP-4 WebSocket manager', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('enforces heartbeat < stale timeout and ignores pong before first price frame on connection', () => {
    expect(PREDICTIONS_WS_HEARTBEAT_MS).toBe(10_000);
    expect(PREDICTIONS_STALE_PRICE_MS).toBe(15_000);
    expect(PREDICTIONS_WS_HEARTBEAT_MS).toBeLessThan(PREDICTIONS_STALE_PRICE_MS);

    let fakeNow = 1_000_000;
    let lastWs: FakeWebSocket | null = null;
    const staleEvents: boolean[] = [];

    const conn = buildHip4WsConnection({
      wsUrl: 'wss://api.example/ws',
      now: () => fakeNow,
      onStaleChange: s => staleEvents.push(s),
      WebSocketCtor: class extends FakeWebSocket {
        constructor(_url: string) {
          super();
          // eslint-disable-next-line @typescript-eslint/no-this-alias
          lastWs = this;
        }
      }
    });

    const books: PredictionMergedOrderBook[] = [];
    const unsub = conn.subscribeOutcomeBook(5, b => books.push(b));
    expect(lastWs).not.toBeNull();
    lastWs!.emitOpen();

    // Only subscribes to YES coin #50 (never #51).
    expect(JSON.parse(lastWs!.sent[0]!)).toEqual({
      method: 'subscribe',
      subscription: { type: 'l2Book', coin: '#50' }
    });

    // Advance 10s -> ping sent, server returns pong BEFORE any l2Book price frame -> MUST NOT refresh liveness.
    fakeNow += 10_000;
    jest.advanceTimersByTime(10_000);
    expect(lastWs!.sent.some(raw => JSON.parse(raw).method === 'ping')).toBe(true);
    lastWs!.emitMessage({ channel: 'pong', data: null });

    fakeNow += 6_000; // Total 16s > 15s stale threshold with zero price frames
    expect(conn.isFeedStale(fakeNow)).toBe(true);

    // Arrival of a real l2Book price frame restores liveness and delivers merged YES + NO book.
    lastWs!.emitMessage({
      channel: 'l2Book',
      data: {
        coin: '#50',
        time: fakeNow,
        levels: [[{ px: '0.6', sz: '10', n: 1 }], [{ px: '0.65', sz: '8', n: 1 }]]
      }
    });
    expect(conn.isFeedStale(fakeNow)).toBe(false);
    expect(books).toHaveLength(1);
    expect(books[0]!.noBids).toEqual([{ px: '0.35', sz: '8', n: 1 }]);
    expect(books[0]!.noAsks).toEqual([{ px: '0.4', sz: '10', n: 1 }]);

    // Now a subsequent pong DOES extend liveness because >= 1 price frame arrived on this connection!
    fakeNow += 12_000;
    lastWs!.emitMessage({ channel: 'pong', data: null });
    fakeNow += 4_000;
    expect(conn.isFeedStale(fakeNow)).toBe(false);

    unsub();
    conn.reset();
  });

  it('routes candles (inverting side 1), userEvents, orderUpdates, ignores stale closed-socket frames, and handles ctor throw backoff', () => {
    let createdCount = 0;
    const sockets: FakeWebSocket[] = [];
    let throwFirst = true;
    const statusHistory: string[] = [];

    const conn = buildHip4WsConnection({
      wsUrl: 'wss://api.example/ws',
      reconnectBaseMs: 100,
      onStatusChange: s => statusHistory.push(s),
      WebSocketCtor: class extends FakeWebSocket {
        constructor(_url: string) {
          super();
          createdCount += 1;
          if (throwFirst) {
            throwFirst = false;
            throw new Error('ctor boom');
          }
          sockets.push(this);
        }
      }
    });

    const candles: CandleBar[] = [];
    const side0Candles: CandleBar[] = [];
    const userEvents: unknown[] = [];
    const orderUpdates: unknown[] = [];
    const u1 = conn.subscribeOutcomeCandles(5, 1, '1h', c => candles.push(c));
    expect(createdCount).toBe(1);
    expect(conn.getStatus()).toBe('disconnected');

    // Backoff timer retries connection
    jest.advanceTimersByTime(150);
    expect(sockets).toHaveLength(1);
    const sock1 = sockets[0]!;
    sock1.emitOpen();
    expect(conn.getStatus()).toBe('connected');

    // Subscribe secondary channels while open
    const u0 = conn.subscribeOutcomeCandles(5, 0, '1h', c => side0Candles.push(c));
    const u2 = conn.subscribeUserEvents('0xABC', ev => userEvents.push(ev));
    const u3 = conn.subscribeOrderUpdates('0xABC', up => orderUpdates.push(up));
    expect(sock1.sent.length).toBeGreaterThanOrEqual(3);

    // Malformed JSON and unmatched coin frames are ignored gracefully
    sock1.onmessage?.({ data: '{broken' });
    sock1.emitMessage({ channel: 'candle', data: { coin: '#999', i: '1h', o: '0.4', c: '0.5', h: '0.6', l: '0.3' } });
    sock1.emitMessage({ channel: 'candle', data: { coin: '#50', i: '4h', o: '0.4', c: '0.5', h: '0.6', l: '0.3' } });
    sock1.emitMessage({
      channel: 'candle',
      data: { coin: '#50', i: '1h', t: 100, T: 160, s: '#50', o: '0.4', c: '0.5', h: '0.6', l: '0.3', v: '10', n: 2 }
    });
    sock1.emitMessage({
      channel: 'candle',
      data: { coin: '#50', i: '1h', t: 160, T: 220, s: '#50', o: '0', c: '1', h: '1', l: '0', v: '1', n: 1 }
    });
    sock1.emitMessage({ channel: 'userEvents', data: { fills: [] } });
    sock1.emitMessage({ channel: 'orderUpdates', data: [] });

    expect(candles).toHaveLength(2);
    expect(candles[0]).toMatchObject({
      t: 100,
      T: 160,
      s: '#50',
      i: '1h',
      o: '0.6',
      c: '0.5',
      h: '0.7',
      l: '0.4',
      v: '10',
      n: 2
    });
    expect(candles[1]).toMatchObject({ o: '0.9999', c: '0.0001', h: '0.9999', l: '0.0001' });
    expect(side0Candles).toHaveLength(2);
    expect(side0Candles[0]).toMatchObject({
      t: 100,
      T: 160,
      s: '#50',
      i: '1h',
      o: '0.4',
      c: '0.5',
      h: '0.6',
      l: '0.3',
      v: '10',
      n: 2
    });
    expect(userEvents).toHaveLength(1);
    expect(orderUpdates).toHaveLength(1);

    // Unexpected close triggers reconnect backoff; reset clears everything cleanly
    sock1.close();
    expect(conn.getStatus()).toBe('disconnected');
    u0();
    u1();
    u2();
    u3();
    conn.reset();
    // Late event on old socket after unsubscribe/reset is a no-op
    sock1.emitMessage({ channel: 'userEvents', data: { ignored: true } });
    expect(userEvents).toHaveLength(1);
    expect(statusHistory).toContain('connecting');
  });
});
