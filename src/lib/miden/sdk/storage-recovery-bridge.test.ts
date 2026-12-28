import { SW_TARGET } from 'lib/miden/back/offscreen-codec';

import {
  OFFSCREEN_STORAGE_FAILURE,
  parseSdkStorageFailureDetails,
  reportSdkStorageFailure
} from './storage-recovery-bridge';
import { markWalletStorageUnavailable } from '../storage-health';

jest.mock('../storage-health', () => ({
  markWalletStorageUnavailable: jest.fn(async () => undefined)
}));

describe('storage-recovery-bridge', () => {
  const originalSendMessage = chrome.runtime.sendMessage;

  beforeEach(() => {
    window.history.pushState({}, '', '/offscreen.html');
  });

  afterEach(() => {
    jest.clearAllMocks();
    window.history.pushState({}, '', '/');
    Object.defineProperty(chrome.runtime, 'sendMessage', { configurable: true, value: originalSendMessage });
  });

  it('extracts only closed kind and phase fields and never forwards errorName or raw text', () => {
    const rawAccount = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
    const rawDigest = '0x' + 'ef'.repeat(32);
    expect(
      parseSdkStorageFailureDetails({
        kind: 'quota',
        phase: 'commit',
        errorName: `QuotaExceededError ${rawAccount} ${rawDigest} 999999 /Users/bob/db`
      })
    ).toEqual({ kind: 'quota', phase: 'commit' });
    expect(
      parseSdkStorageFailureDetails({
        kind: `injected-${rawAccount}`,
        phase: `injected-${rawDigest}`,
        errorName: 'UnknownError'
      })
    ).toEqual({});
    expect(parseSdkStorageFailureDetails(null)).toEqual({});
    expect(parseSdkStorageFailureDetails('raw error text')).toEqual({});
  });

  it('forwards validated kind and phase over OFFSCREEN_STORAGE_FAILURE without errorName', async () => {
    const sendMessage = jest.fn<Promise<boolean>, [unknown]>(async () => true);
    Object.defineProperty(chrome.runtime, 'sendMessage', { configurable: true, value: sendMessage });

    await reportSdkStorageFailure({
      kind: 'io',
      phase: 'write',
      errorName: 'SecretErrorName mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe'
    });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const payload = sendMessage.mock.calls[0]?.[0];
    expect(payload).toEqual({
      target: SW_TARGET,
      type: OFFSCREEN_STORAGE_FAILURE,
      kind: 'io',
      phase: 'write'
    });
    expect(JSON.stringify(payload)).not.toContain('errorName');
    expect(JSON.stringify(payload)).not.toContain('SecretErrorName');
    expect(markWalletStorageUnavailable).not.toHaveBeenCalled();
  });

  it('falls back to markWalletStorageUnavailable with sdk_on_failure site and validated details', async () => {
    const sendMessage = jest.fn(async () => false);
    Object.defineProperty(chrome.runtime, 'sendMessage', { configurable: true, value: sendMessage });

    await reportSdkStorageFailure({
      kind: 'invalid_kind',
      phase: 'read',
      errorName: 'InvalidStateError 0xdeadbeef'
    });

    expect(markWalletStorageUnavailable).toHaveBeenCalledWith('sdk_indexeddb_failure', undefined, {
      site: 'sdk_on_failure',
      phase: 'read'
    });
  });

  it('falls back to markWalletStorageUnavailable when sendMessage throws or outside offscreen', async () => {
    const sendMessage = jest.fn(async () => {
      throw new Error('receiving end does not exist');
    });
    Object.defineProperty(chrome.runtime, 'sendMessage', { configurable: true, value: sendMessage });

    await reportSdkStorageFailure({ kind: 'unavailable', phase: 'open' });
    expect(markWalletStorageUnavailable).toHaveBeenLastCalledWith('sdk_indexeddb_failure', undefined, {
      site: 'sdk_on_failure',
      kind: 'unavailable',
      phase: 'open'
    });

    window.history.pushState({}, '', '/popup.html');
    await reportSdkStorageFailure({ kind: 'quota', phase: 'commit' });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(markWalletStorageUnavailable).toHaveBeenLastCalledWith('sdk_indexeddb_failure', undefined, {
      site: 'sdk_on_failure',
      kind: 'quota',
      phase: 'commit'
    });
  });

  it('survives throwing kind or phase getters and still marks storage unavailable', async () => {
    const partialThrow = {};
    Object.defineProperty(partialThrow, 'kind', {
      get() {
        throw new Error('kind getter boom');
      }
    });
    Object.defineProperty(partialThrow, 'phase', { value: 'commit' });
    expect(parseSdkStorageFailureDetails(partialThrow)).toEqual({ phase: 'commit' });

    const allThrow = {};
    Object.defineProperty(allThrow, 'kind', {
      get() {
        throw new Error('kind boom');
      }
    });
    Object.defineProperty(allThrow, 'phase', {
      get() {
        throw new Error('phase boom');
      }
    });
    window.history.pushState({}, '', '/popup.html');
    await expect(reportSdkStorageFailure(allThrow)).resolves.toBeUndefined();
    expect(markWalletStorageUnavailable).toHaveBeenLastCalledWith('sdk_indexeddb_failure', undefined, {
      site: 'sdk_on_failure'
    });
  });
});
