import { PREDICTIONS_STALE_PRICE_MS, PREDICTIONS_WS_HEARTBEAT_MS } from 'lib/predictions/config';
import type { PredictionMergedOrderBook } from 'lib/predictions/types';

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
});
