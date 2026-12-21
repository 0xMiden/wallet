import { MidenMessageType } from 'lib/miden/types';
import { isDesktop, isMobile } from 'lib/platform';
import { WalletMessageType } from 'lib/shared/types';
import { snapshotCrashDiagnostics } from 'lib/telemetry/crash-diagnostics';

import { createIntercomClient, IntercomClient } from './client';
import { MessageType } from './types';

// Mock lib/platform for createIntercomClient tests
jest.mock('lib/platform', () => ({
  isMobile: jest.fn(() => false),
  isDesktop: jest.fn(() => false)
}));

const mockIsMobile = isMobile as jest.MockedFunction<typeof isMobile>;
const mockIsDesktop = isDesktop as jest.MockedFunction<typeof isDesktop>;

// Mock webextension-polyfill before importing
const mockAddListener = jest.fn();
const mockRemoveListener = jest.fn();
const mockPostMessage = jest.fn();
let disconnectCallback: (() => void) | null = null;

type FakePort = {
  listeners: Array<(msg: any) => void>;
  onMessage: { addListener: (cb: (msg: any) => void) => void; removeListener: (cb: (msg: any) => void) => void };
  onDisconnect: { addListener: (cb: () => void) => void; removeListener: (cb: () => void) => void };
  postMessage: typeof mockPostMessage;
};

// Every `runtime.connect()` returns a DISTINCT port with its OWN listener list —
// which is what a real reconnect gives you, and what makes the "subscription
// survives a reconnect" test meaningful (a listener bound to the dead port is
// genuinely unreachable from the new one). Registrations are still mirrored onto
// the shared `mockAddListener` / `mockRemoveListener` spies the other tests read.
const ports: FakePort[] = [];

const makePort = (): FakePort => {
  const listeners: Array<(msg: any) => void> = [];
  const disconnectListeners = new Set<() => void>();
  const port: FakePort = {
    listeners,
    onMessage: {
      addListener: (cb: (msg: any) => void) => {
        listeners.push(cb);
        mockAddListener(cb);
      },
      removeListener: (cb: (msg: any) => void) => {
        const idx = listeners.indexOf(cb);
        if (idx !== -1) listeners.splice(idx, 1);
        mockRemoveListener(cb);
      }
    },
    onDisconnect: {
      addListener: (cb: () => void) => {
        disconnectListeners.add(cb);
        disconnectCallback = () => {
          for (const listener of disconnectListeners) listener();
        };
      },
      removeListener: (cb: () => void) => {
        disconnectListeners.delete(cb);
      }
    },
    postMessage: mockPostMessage
  };
  ports.push(port);
  return port;
};

const mockRuntime = {
  connect: jest.fn(() => makePort())
};

/** The most recently registered `onMessage` listener (the one `request()` just added). */
const lastListener = (): ((msg: any) => void) => mockAddListener.mock.calls.at(-1)![0];

/** Deliver a message to every listener bound to the port at `index`. */
const deliverToPort = (index: number, msg: any) => {
  for (const listener of [...ports[index]!.listeners]) listener(msg);
};

jest.mock('webextension-polyfill', () => ({
  __esModule: true,
  default: {
    runtime: mockRuntime
  },
  runtime: mockRuntime
}));

// Helper to flush all pending promises with fake timers
const flushPromises = async () => {
  // Run pending timers and promises
  await Promise.resolve();
  jest.runAllTimers();
  await Promise.resolve();
};

describe('IntercomClient', () => {
  let client: IntercomClient;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    disconnectCallback = null;
    ports.length = 0;
    client = new IntercomClient();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('creates client and connects to port', async () => {
    // Wait for async initialization
    await flushPromises();
    expect(mockRuntime.connect).toHaveBeenCalledWith({ name: 'INTERCOM' });
  });

  it('sends request and resolves on response', async () => {
    // Wait for port initialization
    await flushPromises();

    const requestPromise = client.request({ action: 'test' });

    // Wait for the listener to be added
    await flushPromises();

    // Get the message listener (`buildPort` already added the broadcast
    // dispatcher, so the request's own listener is the most recent one).
    const messageListener = lastListener();

    // Simulate response
    messageListener({
      type: MessageType.Res,
      reqId: 0,
      data: { result: 'success' }
    });

    const result = await requestPromise;
    expect(result).toEqual({ result: 'success' });
    expect(mockPostMessage).toHaveBeenCalledWith({
      type: MessageType.Req,
      data: { action: 'test' },
      reqId: 0
    });
  });

  it('sends request and rejects on error', async () => {
    // Wait for port initialization
    await flushPromises();

    const requestPromise = client.request({ action: 'test' });

    // Wait for the listener to be added
    await flushPromises();

    // Get the message listener (`buildPort` already added the broadcast
    // dispatcher, so the request's own listener is the most recent one).
    const messageListener = lastListener();

    // Simulate error response
    messageListener({
      type: MessageType.Err,
      reqId: 0,
      data: 'Something went wrong'
    });

    await expect(requestPromise).rejects.toMatchObject({
      message: 'Something went wrong'
    });
  });

  it('abort via AbortSignal rejects and removes the port listener', async () => {
    await flushPromises();

    const controller = new AbortController();
    const requestPromise = client.request({ action: 'x' }, { signal: controller.signal });
    await flushPromises();

    // 1 = the port's broadcast dispatcher, 2 = this request's own listener.
    expect(mockAddListener).toHaveBeenCalledTimes(2);
    const listener = lastListener();

    controller.abort();

    await expect(requestPromise).rejects.toThrow('Aborted');
    expect(mockRemoveListener).toHaveBeenCalledWith(listener);
  });

  it('rejects immediately if the signal is already aborted', async () => {
    await flushPromises();
    const listenersAfterConnect = mockAddListener.mock.calls.length;
    const controller = new AbortController();
    controller.abort();
    await expect(client.request({ action: 'x' }, { signal: controller.signal })).rejects.toThrow('Aborted');
    expect(mockPostMessage).not.toHaveBeenCalled();
    expect(mockAddListener).toHaveBeenCalledTimes(listenersAfterConnect);
  });

  it('rejects a signal aborted before the port is ready without sending', async () => {
    const fresh = new IntercomClient();
    const controller = new AbortController();
    controller.abort();
    const caught = fresh.request({ action: 'x' }, { signal: controller.signal }).then(
      () => {
        throw new Error('request resolved');
      },
      (error: unknown) => error
    );
    await flushPromises();
    await expect(caught).resolves.toMatchObject({ message: 'Aborted' });
    expect(mockPostMessage).not.toHaveBeenCalled();
    expect(ports.every(port => port.listeners.length === 1)).toBe(true);
    expect(mockAddListener).toHaveBeenCalledTimes(ports.length);
  });

  it('abort after port replacement does not throw (cleanup swallows dead-port removeListener)', async () => {
    await flushPromises();
    const controller = new AbortController();
    const requestPromise = client.request({ action: 'x' }, { signal: controller.signal });
    await flushPromises();

    // Simulate the port being torn down after request started — e.g. SW evicted it.
    mockRemoveListener.mockImplementationOnce(() => {
      throw new Error('port disconnected');
    });

    expect(() => controller.abort()).not.toThrow();
    await expect(requestPromise).rejects.toThrow('Aborted');
  });

  it('ignores messages with different reqId', async () => {
    // Wait for port initialization
    await flushPromises();

    const requestPromise = client.request({ action: 'test' });

    // Wait for the listener to be added
    await flushPromises();

    // Get the message listener (`buildPort` already added the broadcast
    // dispatcher, so the request's own listener is the most recent one).
    const messageListener = lastListener();

    // Simulate response with different reqId - should be ignored
    messageListener({
      type: MessageType.Res,
      reqId: 999,
      data: { result: 'wrong' }
    });

    // Now send the correct response
    messageListener({
      type: MessageType.Res,
      reqId: 0,
      data: { result: 'correct' }
    });

    const result = await requestPromise;
    expect(result).toEqual({ result: 'correct' });
  });

  it('annotates concurrent failed requests with their own authoritative type only', async () => {
    await flushPromises();
    const first = client.request({ type: WalletMessageType.UnlockRequest, password: 'secret' });
    const second = client.request({ type: WalletMessageType.GetStateRequest, payload: 'secret' });
    const firstError = first.catch(error => error);
    const secondError = second.catch(error => error);
    await flushPromises();
    deliverToPort(0, { type: MessageType.Err, reqId: 1, data: { message: 'second failure' } });
    deliverToPort(0, { type: MessageType.Err, reqId: 0, data: { message: 'first failure' } });
    expect(snapshotCrashDiagnostics(await firstError)).toEqual({
      operation: 'intercom_request',
      requestType: WalletMessageType.UnlockRequest,
      portReconnected: false
    });
    expect(snapshotCrashDiagnostics(await secondError)).toEqual({
      operation: 'intercom_request',
      requestType: WalletMessageType.GetStateRequest,
      portReconnected: false
    });
    expect(mockPostMessage.mock.calls.map(call => Object.keys(call[0]).sort())).toEqual([
      ['data', 'reqId', 'type'],
      ['data', 'reqId', 'type']
    ]);
  });

  it("names the background's confirmation state, and whether the port was rebuilt, on a Not Found", async () => {
    await flushPromises();
    const payloadRequest = { type: MidenMessageType.DAppGetPayloadRequest, id: ['V1StGXR8_Z5jdHi6B-myT'] };
    const notFound = (code: string) => ['Not Found', undefined, 'Error', undefined, { code }];

    const beforeRebuild = client.request(payloadRequest).catch(error => error);
    await flushPromises();
    deliverToPort(0, { type: MessageType.Err, reqId: 0, data: notFound('confirmation_expired') });
    const expired = await beforeRebuild;
    expect(expired.message).toBe('Not Found');
    expect(snapshotCrashDiagnostics(expired)).toEqual({
      operation: 'intercom_request',
      requestType: MidenMessageType.DAppGetPayloadRequest,
      confirmationHandler: 'expired',
      pageNavigation: 'unknown',
      portReconnected: false
    });

    disconnectCallback!();
    jest.advanceTimersByTime(1000);
    await flushPromises();
    expect(ports).toHaveLength(2);

    const afterRebuild = client.request(payloadRequest).catch(error => error);
    await flushPromises();
    deliverToPort(1, { type: MessageType.Err, reqId: 1, data: notFound('confirmation_unknown') });
    expect(snapshotCrashDiagnostics(await afterRebuild)).toEqual({
      operation: 'intercom_request',
      requestType: MidenMessageType.DAppGetPayloadRequest,
      confirmationHandler: 'unknown',
      pageNavigation: 'unknown',
      portReconnected: true
    });
  });

  it("adds the background's labels and how this page was loaded to an approval's Not Found", async () => {
    await flushPromises();
    const payloadRequest = { type: MidenMessageType.DAppGetPayloadRequest, id: ['V1StGXR8_Z5jdHi6B-myT'] };
    Object.defineProperty(performance, 'getEntriesByType', {
      configurable: true,
      value: (type: string) => (type === 'navigation' ? [{ type: 'reload' }] : [])
    });
    try {
      const failed = client.request(payloadRequest).catch(error => error);
      await flushPromises();
      deliverToPort(0, {
        type: MessageType.Err,
        reqId: 0,
        data: [
          'Not Found',
          undefined,
          'Error',
          undefined,
          { code: 'confirmation_unknown:array_with_string:empty:under_10s' }
        ]
      });
      expect(snapshotCrashDiagnostics(await failed)).toEqual({
        operation: 'intercom_request',
        requestType: MidenMessageType.DAppGetPayloadRequest,
        confirmationHandler: 'unknown',
        confirmationRequestShape: 'array_with_string',
        confirmationRegistry: 'empty',
        backgroundAge: 'under_10s',
        pageNavigation: 'reload',
        portReconnected: false
      });
    } finally {
      Reflect.deleteProperty(performance, 'getEntriesByType');
    }
  });

  it('increments reqId for each request', async () => {
    // Wait for port initialization
    await flushPromises();

    // First request
    const promise1 = client.request({ action: 'first' });
    await flushPromises();
    const messageListener1 = lastListener();
    messageListener1({ type: MessageType.Res, reqId: 0, data: {} });
    await promise1;

    // Second request
    const promise2 = client.request({ action: 'second' });
    await flushPromises();
    const messageListener2 = lastListener();
    messageListener2({ type: MessageType.Res, reqId: 1, data: {} });
    await promise2;

    expect(mockPostMessage).toHaveBeenNthCalledWith(1, expect.objectContaining({ reqId: 0 }));
    expect(mockPostMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({ reqId: 1 }));
  });

  it('subscribes to notifications and calls callback', async () => {
    // Wait for port initialization
    await flushPromises();

    const callback = jest.fn();
    client.subscribe(callback);

    await flushPromises();

    deliverToPort(0, { type: MessageType.Sub, data: { event: 'update' } });

    expect(callback).toHaveBeenCalledWith({ event: 'update' });
  });

  it('unsubscribes when calling returned function', async () => {
    // Wait for port initialization
    await flushPromises();

    const callback = jest.fn();
    const unsubscribe = client.subscribe(callback);
    await flushPromises();

    unsubscribe();
    deliverToPort(0, { type: MessageType.Sub, data: { event: 'update' } });

    expect(callback).not.toHaveBeenCalled();
  });

  it('keeps notifying the other subscribers when one of them throws', async () => {
    await flushPromises();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const bad = jest.fn(() => {
      throw new Error('boom');
    });
    const good = jest.fn();
    client.subscribe(bad);
    client.subscribe(good);
    await flushPromises();

    deliverToPort(0, { type: MessageType.Sub, data: { event: 'update' } });

    expect(bad).toHaveBeenCalled();
    expect(good).toHaveBeenCalledWith({ event: 'update' });
    errorSpy.mockRestore();
  });

  it('subscribe ignores non-Sub messages', async () => {
    // Wait for port initialization
    await flushPromises();

    const callback = jest.fn();
    client.subscribe(callback);

    await flushPromises();

    deliverToPort(0, { type: MessageType.Req, data: { event: 'update' } });

    expect(callback).not.toHaveBeenCalled();
  });

  it('reconnects after disconnect', async () => {
    // Wait for port initialization
    await flushPromises();

    // Trigger disconnect
    if (disconnectCallback) {
      disconnectCallback();
    }

    // Advance timers by 1 second and flush
    jest.advanceTimersByTime(1000);
    await flushPromises();

    // Should have reconnected
    expect(mockRuntime.connect).toHaveBeenCalledTimes(2);
  });

  it('rejects a pending lock on disconnect and accepts the next lock on the replacement port', async () => {
    await flushPromises();
    const payload = { type: WalletMessageType.LockRequest };
    const options = { signal: new AbortController().signal, rejectOnDisconnect: true };
    const settled = jest.fn();
    void client.request(payload, options).then(
      () => settled('resolved'),
      (error: Error) => settled(error.message)
    );
    await flushPromises();
    expect(mockPostMessage).toHaveBeenCalledWith({ type: MessageType.Req, data: payload, reqId: 0 });

    disconnectCallback!();
    await jest.advanceTimersByTimeAsync(1000);
    expect(mockRuntime.connect).toHaveBeenCalledTimes(2);
    expect(settled).toHaveBeenCalledWith('Extension connection closed');
    expect(ports[0]!.listeners).toHaveLength(1);
    expect(mockPostMessage).toHaveBeenCalledTimes(1);

    const retry = client.request(payload, options);
    await flushPromises();
    const response = { type: WalletMessageType.LockResponse };
    deliverToPort(1, { type: MessageType.Res, reqId: 1, data: response });
    await expect(retry).resolves.toEqual(response);
    expect(ports[1]!.listeners).toHaveLength(1);
  });

  it('still delivers broadcasts to an existing subscriber after a port reconnect', async () => {
    // The MV3 service worker is evicted/restarted (or `runtime.reload()` fires on
    // an update): the port dies and `onDisconnect` builds a brand-new one. A
    // listener bound to the DEAD port is unreachable from the new port, and
    // nothing re-registers it — while `request()` keeps working because it
    // re-reads `this.port`, so the page looks healthy while every backend
    // broadcast (lock/StateUpdated, SyncCompleted, NoteClaimStarted) is dropped.
    await flushPromises();

    const callback = jest.fn();
    client.subscribe(callback);
    await flushPromises();

    disconnectCallback!();
    jest.advanceTimersByTime(1000);
    await flushPromises();

    expect(ports).toHaveLength(2);
    // Deliver ONLY on the new port — the old one is gone in reality.
    deliverToPort(1, { type: MessageType.Sub, data: { event: 'after-reconnect' } });

    expect(callback).toHaveBeenCalledWith({ event: 'after-reconnect' });
  });

  it('delivers to a subscriber registered BEFORE the first port exists', async () => {
    // `subscribe()` no longer waits on `portReady`; the instance-level set is the
    // registry, and every port built later inherits the dispatcher.
    const freshClient = new IntercomClient();
    const callback = jest.fn();
    freshClient.subscribe(callback);
    await flushPromises();

    deliverToPort(ports.length - 1, { type: MessageType.Sub, data: { event: 'early' } });

    expect(callback).toHaveBeenCalledWith({ event: 'early' });
  });
});

describe('createIntercomClient', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsMobile.mockReturnValue(false);
    mockIsDesktop.mockReturnValue(false);
    // Clean up any Tauri globals
    delete (window as any).__TAURI__;
    delete (window as any).__TAURI_INTERNALS__;
  });

  it('returns IntercomClient when in extension context', () => {
    mockIsMobile.mockReturnValue(false);
    mockIsDesktop.mockReturnValue(false);

    const client = createIntercomClient();

    expect(client).toBeInstanceOf(IntercomClient);
  });

  it('returns MobileIntercomClientWrapper when on mobile', () => {
    mockIsMobile.mockReturnValue(true);

    const client = createIntercomClient();

    // Should not be an IntercomClient
    expect(client).not.toBeInstanceOf(IntercomClient);
    // But should have the interface methods
    expect(typeof client.request).toBe('function');
    expect(typeof client.subscribe).toBe('function');
  });

  it('returns DesktopIntercomClientWrapper when on desktop', () => {
    mockIsMobile.mockReturnValue(false);
    mockIsDesktop.mockReturnValue(true);

    const client = createIntercomClient();

    // Should not be an IntercomClient
    expect(client).not.toBeInstanceOf(IntercomClient);
    // But should have the interface methods
    expect(typeof client.request).toBe('function');
    expect(typeof client.subscribe).toBe('function');
  });

  it('returns DesktopIntercomClientWrapper when Tauri globals are present', () => {
    mockIsMobile.mockReturnValue(false);
    mockIsDesktop.mockReturnValue(false);
    (window as any).__TAURI__ = {};

    const client = createIntercomClient();

    // Should not be an IntercomClient
    expect(client).not.toBeInstanceOf(IntercomClient);
    // But should have the interface methods
    expect(typeof client.request).toBe('function');
    expect(typeof client.subscribe).toBe('function');

    // Cleanup
    delete (window as any).__TAURI__;
  });

  it('returns DesktopIntercomClientWrapper when TAURI_INTERNALS__ global is present', () => {
    mockIsMobile.mockReturnValue(false);
    mockIsDesktop.mockReturnValue(false);
    (window as any).__TAURI_INTERNALS__ = {};

    const client = createIntercomClient();

    // Should not be an IntercomClient
    expect(client).not.toBeInstanceOf(IntercomClient);
    // But should have the interface methods
    expect(typeof client.request).toBe('function');
    expect(typeof client.subscribe).toBe('function');

    // Cleanup
    delete (window as any).__TAURI_INTERNALS__;
  });
});

// ── Mobile / desktop wrapper coverage ──────────────────────────────

describe('MobileIntercomClientWrapper', () => {
  const mockMobileAdapter = {
    request: jest.fn(),
    subscribe: jest.fn()
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsMobile.mockReturnValue(true);
    mockIsDesktop.mockReturnValue(false);
    jest.doMock('./mobile-adapter', () => ({
      getMobileIntercomAdapter: () => mockMobileAdapter
    }));
  });

  afterEach(() => {
    jest.dontMock('./mobile-adapter');
  });

  it('request delegates to the mobile adapter', async () => {
    mockMobileAdapter.request.mockResolvedValueOnce({ ok: true });
    const client = createIntercomClient();
    const result = await client.request({ payload: 'p' });
    expect(mockMobileAdapter.request).toHaveBeenCalledWith({ payload: 'p' }, undefined);
    expect(result).toEqual({ ok: true });
  });

  it('keeps the native request failure identity and safe request type', async () => {
    const failure = new Error('native request failed');
    mockMobileAdapter.request.mockRejectedValueOnce(failure);
    const client = createIntercomClient();
    await expect(client.request({ type: WalletMessageType.UnlockRequest, password: 'secret' })).rejects.toBe(failure);
    expect(snapshotCrashDiagnostics(failure)).toEqual({
      operation: 'intercom_request',
      requestType: WalletMessageType.UnlockRequest
    });
  });

  it('ignores a hostile diagnostic type getter while preserving the native failure', async () => {
    const failure = new Error('native request failed');
    mockMobileAdapter.request.mockRejectedValueOnce(failure);
    const payload = {
      get type() {
        throw new Error('hostile type accessor');
      }
    };
    const client = createIntercomClient();
    await expect(client.request(payload)).rejects.toBe(failure);
    expect(snapshotCrashDiagnostics(failure)).toEqual({ operation: 'intercom_request' });
  });

  it('subscribe wires the callback through after the adapter resolves', async () => {
    const innerUnsub = jest.fn();
    mockMobileAdapter.subscribe.mockReturnValue(innerUnsub);
    const client = createIntercomClient();
    const cb = jest.fn();
    const unsub = client.subscribe(cb);
    // Wait for the adapter promise to resolve
    await new Promise(r => setTimeout(r, 0));
    expect(mockMobileAdapter.subscribe).toHaveBeenCalledWith(cb);
    unsub();
    expect(innerUnsub).toHaveBeenCalled();
  });

  it('unsubscribe is a no-op if called before adapter resolves', () => {
    const client = createIntercomClient();
    const unsub = client.subscribe(jest.fn());
    expect(() => unsub()).not.toThrow();
  });
});

describe('DesktopIntercomClientWrapper', () => {
  const mockDesktopAdapter = {
    request: jest.fn(),
    subscribe: jest.fn()
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsMobile.mockReturnValue(false);
    mockIsDesktop.mockReturnValue(true);
    jest.doMock('./desktop-adapter', () => ({
      getDesktopIntercomAdapter: () => mockDesktopAdapter
    }));
  });

  afterEach(() => {
    jest.dontMock('./desktop-adapter');
  });

  it('request delegates to the desktop adapter', async () => {
    mockDesktopAdapter.request.mockResolvedValueOnce({ from: 'desktop' });
    const client = createIntercomClient();
    const result = await client.request({ x: 1 });
    expect(mockDesktopAdapter.request).toHaveBeenCalledWith({ x: 1 }, undefined);
    expect(result).toEqual({ from: 'desktop' });
  });

  it('keeps the native request failure identity and safe request type', async () => {
    const failure = new Error('native request failed');
    mockDesktopAdapter.request.mockRejectedValueOnce(failure);
    const client = createIntercomClient();
    await expect(client.request({ type: WalletMessageType.UnlockRequest, password: 'secret' })).rejects.toBe(failure);
    expect(snapshotCrashDiagnostics(failure)).toEqual({
      operation: 'intercom_request',
      requestType: WalletMessageType.UnlockRequest
    });
  });

  it('ignores a hostile diagnostic type getter while preserving the native failure', async () => {
    const failure = new Error('native request failed');
    mockDesktopAdapter.request.mockRejectedValueOnce(failure);
    const payload = {
      get type() {
        throw new Error('hostile type accessor');
      }
    };
    const client = createIntercomClient();
    await expect(client.request(payload)).rejects.toBe(failure);
    expect(snapshotCrashDiagnostics(failure)).toEqual({ operation: 'intercom_request' });
  });

  it('subscribe wires the callback through after the adapter resolves', async () => {
    const innerUnsub = jest.fn();
    mockDesktopAdapter.subscribe.mockReturnValue(innerUnsub);
    const client = createIntercomClient();
    const cb = jest.fn();
    const unsub = client.subscribe(cb);
    await new Promise(r => setTimeout(r, 0));
    expect(mockDesktopAdapter.subscribe).toHaveBeenCalledWith(cb);
    unsub();
    expect(innerUnsub).toHaveBeenCalled();
  });
});

/**
 * Regression cover for the console-spam fix.
 *
 * The old `buildPort` reconnected on a flat 1s timer forever and never read
 * `runtime.lastError` in `onDisconnect`. In a page whose receiving end was gone
 * (service worker down, or the context orphaned by an extension reload) that
 * produced one "Unchecked runtime.lastError: Could not establish connection"
 * per second, for the life of the page, in every tab via the content script.
 */
describe('IntercomClient reconnect hygiene', () => {
  let lastErrorReads: number;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    disconnectCallback = null;
    lastErrorReads = 0;
    // `lastError` as a getter so the test can prove the code READ it — reading
    // is what marks it handled and stops Chrome logging "Unchecked".
    Object.defineProperty(mockRuntime, 'lastError', {
      configurable: true,
      get() {
        lastErrorReads++;
        return undefined;
      }
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    delete (mockRuntime as unknown as Record<string, unknown>).lastError;
  });

  const settle = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  it('reads runtime.lastError when the port disconnects', async () => {
    new IntercomClient();
    await settle();
    expect(disconnectCallback).not.toBeNull();

    disconnectCallback!();

    expect(lastErrorReads).toBeGreaterThan(0);
  });

  it('backs off instead of retrying every second forever', async () => {
    new IntercomClient();
    await settle();
    const connectsAfterInit = mockRuntime.connect.mock.calls.length;

    // First failure: retried at the base delay.
    disconnectCallback!();
    jest.advanceTimersByTime(1_000);
    await settle();
    expect(mockRuntime.connect.mock.calls.length).toBe(connectsAfterInit + 1);

    // Second failure: 1s is no longer enough — the delay has doubled.
    disconnectCallback!();
    jest.advanceTimersByTime(1_000);
    await settle();
    expect(mockRuntime.connect.mock.calls.length).toBe(connectsAfterInit + 1);

    jest.advanceTimersByTime(1_000);
    await settle();
    expect(mockRuntime.connect.mock.calls.length).toBe(connectsAfterInit + 2);
  });

  it('stops reconnecting for good once the extension context is invalidated', async () => {
    new IntercomClient();
    await settle();
    const connectsAfterInit = mockRuntime.connect.mock.calls.length;

    Object.defineProperty(mockRuntime, 'lastError', {
      configurable: true,
      get() {
        lastErrorReads++;
        return { message: 'Extension context invalidated.' };
      }
    });

    disconnectCallback!();
    // Far longer than any backoff step: an orphaned context can never recover,
    // so the loop must be over rather than merely slower.
    jest.advanceTimersByTime(120_000);
    await settle();

    expect(mockRuntime.connect.mock.calls.length).toBe(connectsAfterInit);
  });

  it('resets the backoff after a port stays connected', async () => {
    new IntercomClient();
    await settle();

    // Two failures in a row push the delay out to 2s.
    disconnectCallback!();
    jest.advanceTimersByTime(1_000);
    await settle();
    disconnectCallback!();
    jest.advanceTimersByTime(2_000);
    await settle();
    const connectsAfterTwoFailures = mockRuntime.connect.mock.calls.length;

    // This port survives the healthy window, so the next outage starts over
    // at the base delay rather than inheriting the earlier backoff.
    jest.advanceTimersByTime(10_000);
    await settle();

    disconnectCallback!();
    jest.advanceTimersByTime(1_000);
    await settle();
    expect(mockRuntime.connect.mock.calls.length).toBe(connectsAfterTwoFailures + 1);
  });
});
