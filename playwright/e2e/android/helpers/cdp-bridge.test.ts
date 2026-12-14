/**
 * @jest-environment node
 */
import { EventEmitter } from 'node:events';

import type WebSocket from 'ws';

import { CdpSession } from './cdp-bridge';

class MockWebSocket extends EventEmitter {
  sent: string[] = [];
  send = jest.fn((payload: string) => {
    this.sent.push(payload);
  });
  close = jest.fn(() => {
    this.emit('close');
  });
}

describe('CdpSession close handling', () => {
  it('rejects in-flight eval and subsequent eval after WebSocket closes', async () => {
    const ws = new MockWebSocket();
    const session = new CdpSession(ws as unknown as WebSocket, 9222, 'emulator-5554');

    const pending = session.eval('return 1');
    ws.emit('close');

    await expect(pending).rejects.toThrow(/WebSocket closed/);
    await expect(session.eval('return 1')).rejects.toThrow(/WebSocket is closed/);
  });

  it('does not trigger an unhandled rejection when closed while Runtime.enable is pending', async () => {
    const ws = new MockWebSocket();
    const session = new CdpSession(ws as unknown as WebSocket, 9222, 'emulator-5554');
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      session.onConsoleLog(() => undefined);
      ws.emit('close');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
