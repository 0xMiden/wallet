/* eslint-disable import/first */
/**
 * Tests for the dApp WebView message handler — the wallet's untrusted
 * boundary with the dApp page. Every message the dApp posts goes
 * through this function before reaching `processDApp`, so this is
 * where shape validation has to hold.
 *
 * The backend `processDApp` is mocked so we can assert the handler's
 * dispatch behavior without touching the real backend queue. jest.mock
 * calls are hoisted above imports at runtime, so the imports below
 * correctly see the mocked modules — the `import/first` ESLint rule
 * doesn't know that, hence the disable.
 */

const mockProcessDApp = jest.fn();
const mockIsDAppEnabled = jest.fn(async () => true);
jest.mock('lib/miden/back/actions', () => ({
  isDAppEnabled: () => mockIsDAppEnabled(),
  processDApp: (...args: unknown[]) => mockProcessDApp(...args)
}));

const mockHandleShieldPage = jest.fn();
jest.mock('lib/miden/back/shield-router', () => ({
  shieldBackRouter: {
    handlePageRequest: (...args: unknown[]) => mockHandleShieldPage(...args)
  }
}));

const mockIsBurnerShieldEnabled = jest.fn(() => true);
jest.mock('lib/remote-config/values', () => ({
  isBurnerShieldEnabled: () => mockIsBurnerShieldEnabled()
}));

import { MidenDAppErrorType, MidenDAppMessageType } from 'lib/adapter/types';

import type { WebViewMessage } from './message-handler';
import { handleWebViewMessage } from './message-handler';

beforeEach(() => {
  jest.clearAllMocks();
  mockProcessDApp.mockReset();
  mockHandleShieldPage.mockReset();
  mockIsDAppEnabled.mockReset().mockResolvedValue(true);
  mockIsBurnerShieldEnabled.mockReset().mockReturnValue(true);
});

const ORIGIN = 'https://miden.xyz';

describe('PING', () => {
  it('responds to PING with PONG without touching processDApp', async () => {
    const msg: WebViewMessage = { type: 'MIDEN_PAGE_REQUEST', payload: 'PING', reqId: 'req-1' };
    const res = await handleWebViewMessage(msg, ORIGIN);
    expect(res).toEqual({ type: 'MIDEN_PAGE_RESPONSE', payload: 'PONG', reqId: 'req-1' });
    expect(mockProcessDApp).not.toHaveBeenCalled();
  });
});

describe('S11 shape guard', () => {
  // The reviewer explicitly asked: malformed payloads must return
  // MIDEN_PAGE_ERROR_RESPONSE and MUST NOT reach processDApp. Every
  // case below guards that contract.

  it('rejects null payload without dispatching', async () => {
    const msg = { type: 'MIDEN_PAGE_REQUEST', payload: null as never, reqId: 'req-null' };
    const res = await handleWebViewMessage(msg, ORIGIN);
    expect(res.type).toBe('MIDEN_PAGE_ERROR_RESPONSE');
    expect(res.reqId).toBe('req-null');
    expect(res.error).toBeDefined();
    expect(mockProcessDApp).not.toHaveBeenCalled();
  });

  it('rejects non-PING string payload without dispatching', async () => {
    const msg = { type: 'MIDEN_PAGE_REQUEST', payload: 'arbitrary-string' as never, reqId: 'req-str' };
    const res = await handleWebViewMessage(msg, ORIGIN);
    expect(res.type).toBe('MIDEN_PAGE_ERROR_RESPONSE');
    expect(mockProcessDApp).not.toHaveBeenCalled();
  });

  it('rejects numeric payload without dispatching', async () => {
    const msg = { type: 'MIDEN_PAGE_REQUEST', payload: 42 as never, reqId: 'req-num' };
    const res = await handleWebViewMessage(msg, ORIGIN);
    expect(res.type).toBe('MIDEN_PAGE_ERROR_RESPONSE');
    expect(mockProcessDApp).not.toHaveBeenCalled();
  });

  it('rejects object without a type field', async () => {
    const msg = { type: 'MIDEN_PAGE_REQUEST', payload: { foo: 'bar' } as never, reqId: 'req-notype' };
    const res = await handleWebViewMessage(msg, ORIGIN);
    expect(res.type).toBe('MIDEN_PAGE_ERROR_RESPONSE');
    expect(mockProcessDApp).not.toHaveBeenCalled();
  });

  it('rejects object with non-string type field', async () => {
    const msg = { type: 'MIDEN_PAGE_REQUEST', payload: { type: 42 } as never, reqId: 'req-numtype' };
    const res = await handleWebViewMessage(msg, ORIGIN);
    expect(res.type).toBe('MIDEN_PAGE_ERROR_RESPONSE');
    expect(mockProcessDApp).not.toHaveBeenCalled();
  });
});

describe('dispatch to processDApp', () => {
  it('passes origin, request, and undefined sessionId when no sessionId is provided', async () => {
    mockProcessDApp.mockResolvedValue({ type: 'PermissionResponse' });
    const msg: WebViewMessage = {
      type: 'MIDEN_PAGE_REQUEST',
      payload: { type: 'PermissionRequest', force: false } as never,
      reqId: 'req-perm'
    };
    const res = await handleWebViewMessage(msg, ORIGIN);
    expect(mockProcessDApp).toHaveBeenCalledTimes(1);
    expect(mockProcessDApp).toHaveBeenCalledWith(ORIGIN, { type: 'PermissionRequest', force: false }, undefined);
    expect(res).toEqual({
      type: 'MIDEN_PAGE_RESPONSE',
      payload: { type: 'PermissionResponse' },
      reqId: 'req-perm'
    });
  });

  it('threads sessionId through to processDApp (multi-instance)', async () => {
    mockProcessDApp.mockResolvedValue({ type: 'TransactionResponse', transactionId: 'tx-1' });
    const msg: WebViewMessage = {
      type: 'MIDEN_PAGE_REQUEST',
      payload: { type: 'TransactionRequest' } as never,
      reqId: 'req-tx'
    };
    await handleWebViewMessage(msg, ORIGIN, 'session-abc');
    expect(mockProcessDApp).toHaveBeenCalledWith(ORIGIN, { type: 'TransactionRequest' }, 'session-abc');
  });

  it('wraps null response from processDApp as payload: null (not undefined)', async () => {
    mockProcessDApp.mockResolvedValue(undefined);
    const msg: WebViewMessage = {
      type: 'MIDEN_PAGE_REQUEST',
      payload: { type: 'DisconnectRequest' } as never,
      reqId: 'req-disc'
    };
    const res = await handleWebViewMessage(msg, ORIGIN);
    expect(res.type).toBe('MIDEN_PAGE_RESPONSE');
    expect(res.payload).toBeNull();
  });
});

describe('error wrapping', () => {
  it('converts a thrown Error into MIDEN_PAGE_ERROR_RESPONSE with the message', async () => {
    mockProcessDApp.mockRejectedValue(new Error('NotGranted'));
    const msg: WebViewMessage = {
      type: 'MIDEN_PAGE_REQUEST',
      payload: { type: 'TransactionRequest' } as never,
      reqId: 'req-reject'
    };
    const res = await handleWebViewMessage(msg, ORIGIN);
    expect(res.type).toBe('MIDEN_PAGE_ERROR_RESPONSE');
    expect(res.error).toBe('NotGranted');
    expect(res.reqId).toBe('req-reject');
    expect(res.payload).toBeNull();
  });

  it('passes a login key refusal to the in-app page with its code', async () => {
    mockProcessDApp.mockRejectedValue(
      new Error(`${MidenDAppErrorType.LoginKeyUnavailable}: this account's root key is not on this device`)
    );
    const msg: WebViewMessage = {
      type: 'MIDEN_PAGE_REQUEST',
      payload: { type: MidenDAppMessageType.LoginKeyRequest, sourceAccountId: 'miden-account-1' },
      reqId: 'req-login-key'
    };
    const res = await handleWebViewMessage(msg, ORIGIN, 'session-abc');
    expect(mockProcessDApp).toHaveBeenCalledWith(ORIGIN, msg.payload, 'session-abc');
    expect(res.type).toBe('MIDEN_PAGE_ERROR_RESPONSE');
    expect(res.error).toContain(MidenDAppErrorType.LoginKeyUnavailable);
    expect(res.reqId).toBe('req-login-key');
    expect(res.payload).toBeNull();
  });

  it('stringifies non-Error throws into the error field', async () => {
    mockProcessDApp.mockRejectedValue('something broke');
    const msg: WebViewMessage = {
      type: 'MIDEN_PAGE_REQUEST',
      payload: { type: 'TransactionRequest' } as never,
      reqId: 'req-reject-str'
    };
    const res = await handleWebViewMessage(msg, ORIGIN);
    expect(res.type).toBe('MIDEN_PAGE_ERROR_RESPONSE');
    expect(res.error).toBe('something broke');
  });

  it('never rejects — always returns a WebViewResponse', async () => {
    mockProcessDApp.mockImplementation(() => {
      throw new Error('sync throw inside processDApp');
    });
    const msg: WebViewMessage = {
      type: 'MIDEN_PAGE_REQUEST',
      payload: { type: 'TransactionRequest' } as never,
      reqId: 'req-sync'
    };
    // If the handler throws, this await would reject — the test would fail.
    const res = await handleWebViewMessage(msg, ORIGIN);
    expect(res.type).toBe('MIDEN_PAGE_ERROR_RESPONSE');
    expect(res.error).toBe('sync throw inside processDApp');
  });
});

describe('reqId round-trip', () => {
  it('preserves the reqId across all response shapes', async () => {
    mockProcessDApp.mockResolvedValue({ type: 'PermissionResponse' });
    const res1 = await handleWebViewMessage({ type: 'MIDEN_PAGE_REQUEST', payload: 'PING', reqId: 'id-ping' }, ORIGIN);
    const res2 = await handleWebViewMessage(
      { type: 'MIDEN_PAGE_REQUEST', payload: { type: 'PermissionRequest' } as never, reqId: 'id-ok' },
      ORIGIN
    );
    const res3 = await handleWebViewMessage(
      { type: 'MIDEN_PAGE_REQUEST', payload: null as never, reqId: 'id-bad' },
      ORIGIN
    );
    expect(res1.reqId).toBe('id-ping');
    expect(res2.reqId).toBe('id-ok');
    expect(res3.reqId).toBe('id-bad');
  });
});

describe('Burner Shield WebView fast-path', () => {
  it('routes __shield payloads to shieldBackRouter without hitting processDApp', async () => {
    mockHandleShieldPage.mockResolvedValue({ result: '0x2105' });
    const payload = { __shield: true as const, kind: 'rpc' as const, method: 'eth_chainId' };
    const res = await handleWebViewMessage(
      { type: 'MIDEN_PAGE_REQUEST', payload: payload as never, reqId: 'sh-1' },
      ORIGIN
    );
    expect(mockHandleShieldPage).toHaveBeenCalledWith(ORIGIN, payload, undefined, undefined);
    expect(mockProcessDApp).not.toHaveBeenCalled();
    expect(res).toEqual({
      type: 'MIDEN_PAGE_RESPONSE',
      payload: { result: '0x2105' },
      reqId: 'sh-1'
    });
  });

  it('rejects __shield requests with 4100 before checking dApp settings when Burner Shield is disabled', async () => {
    mockIsBurnerShieldEnabled.mockReturnValueOnce(false);
    const payload = { __shield: true as const, kind: 'rpc' as const, method: 'eth_requestAccounts' };
    const res = await handleWebViewMessage(
      { type: 'MIDEN_PAGE_REQUEST', payload: payload as never, reqId: 'sh-flag-off' },
      ORIGIN,
      'sess-1'
    );
    expect(mockIsDAppEnabled).not.toHaveBeenCalled();
    expect(mockHandleShieldPage).not.toHaveBeenCalled();
    expect(res).toEqual({
      type: 'MIDEN_PAGE_RESPONSE',
      payload: { error: { code: 4100, message: 'Burner Shield is disabled' } },
      reqId: 'sh-flag-off'
    });
  });

  it('rejects non-RPC __shield payloads (tab-active spoof and method-less rpc) without calling handlePageRequest', async () => {
    const spoofTab = await handleWebViewMessage(
      {
        type: 'MIDEN_PAGE_REQUEST',
        payload: { __shield: true, kind: 'tab-active', title: 'Spoof' } as never,
        reqId: 'sh-spoof-tab'
      },
      ORIGIN,
      'sess-1'
    );
    const missingMethod = await handleWebViewMessage(
      {
        type: 'MIDEN_PAGE_REQUEST',
        payload: { __shield: true, kind: 'rpc' } as never,
        reqId: 'sh-no-method'
      },
      ORIGIN,
      'sess-1'
    );
    expect(mockIsDAppEnabled).not.toHaveBeenCalled();
    expect(mockHandleShieldPage).not.toHaveBeenCalled();
    expect(spoofTab).toEqual({
      type: 'MIDEN_PAGE_RESPONSE',
      payload: { error: { code: 4100, message: 'Unsupported Burner Shield message' } },
      reqId: 'sh-spoof-tab'
    });
    expect(missingMethod).toEqual({
      type: 'MIDEN_PAGE_RESPONSE',
      payload: { error: { code: 4100, message: 'Unsupported Burner Shield message' } },
      reqId: 'sh-no-method'
    });
  });

  it('rejects __shield requests with 4100 when dApp interactions are disabled', async () => {
    mockIsDAppEnabled.mockResolvedValueOnce(false);
    const payload = { __shield: true as const, kind: 'rpc' as const, method: 'eth_requestAccounts' };
    const res = await handleWebViewMessage(
      { type: 'MIDEN_PAGE_REQUEST', payload: payload as never, reqId: 'sh-disabled' },
      ORIGIN,
      'sess-1'
    );
    expect(mockHandleShieldPage).not.toHaveBeenCalled();
    expect(res).toEqual({
      type: 'MIDEN_PAGE_RESPONSE',
      payload: { error: { code: 4100, message: 'dApp connections are disabled in settings' } },
      reqId: 'sh-disabled'
    });
  });
});
