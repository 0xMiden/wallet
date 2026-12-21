import { initBridgeConfig } from 'lib/remote-config/runtime';
import { getBackupBaseUrl } from 'lib/remote-config/values';

import {
  MAX_BATCH_ENTRIES,
  MAX_RETRY_AFTER_MS,
  WalletApiError,
  checkWalletApiEnabled,
  deleteProfile,
  getEntry,
  getFeature,
  getStorageIndex,
  getWalletApiBaseUrl,
  isUnauthorizedError,
  isWalletApiEnabled,
  login,
  parseRetryAfterMs,
  putEntries,
  putEntry,
  putProfileSalt,
  requestNonce,
  retryAfterOf
} from './api-client';

jest.mock('lib/remote-config/runtime', () => ({ initBridgeConfig: jest.fn() }));
jest.mock('lib/remote-config/values', () => ({ getBackupBaseUrl: jest.fn() }));

const DOCUMENT_URL = 'https://wallet-api.example.workers.dev';
const savedDefine = process.env.MIDEN_WALLET_API_URL;

beforeEach(() => {
  delete process.env.MIDEN_WALLET_API_URL;
  jest.mocked(getBackupBaseUrl).mockReset().mockReturnValue(null);
  jest.mocked(initBridgeConfig).mockReset();
});

afterAll(() => {
  if (savedDefine === undefined) delete process.env.MIDEN_WALLET_API_URL;
  else process.env.MIDEN_WALLET_API_URL = savedDefine;
});

describe('getWalletApiBaseUrl', () => {
  it.each([
    ['http://localhost:8787', 'http://localhost:8787'],
    ['http://127.0.0.1:8787/', 'http://127.0.0.1:8787'],
    ['  http://localhost:8787//  ', 'http://localhost:8787']
  ])('lets a loopback define %j go before the document', (define, expected) => {
    process.env.MIDEN_WALLET_API_URL = define;
    jest.mocked(getBackupBaseUrl).mockReturnValue(DOCUMENT_URL);
    expect(getWalletApiBaseUrl()).toBe(expected);
    expect(getBackupBaseUrl).not.toHaveBeenCalled();
  });

  it.each([
    ['an https define', 'https://wallet-api.other.workers.dev'],
    ['an http define on another host', 'http://wallet-api.example.com'],
    ['an empty define', ''],
    ['a define that is not a URL', 'localhost:8787']
  ])("ignores %s and takes the document's URL", (_name, define) => {
    process.env.MIDEN_WALLET_API_URL = define;
    jest.mocked(getBackupBaseUrl).mockReturnValue(DOCUMENT_URL);
    expect(getWalletApiBaseUrl()).toBe(DOCUMENT_URL);
  });

  it("takes the document's URL with no define", () => {
    jest.mocked(getBackupBaseUrl).mockReturnValue(DOCUMENT_URL);
    expect(getWalletApiBaseUrl()).toBe(DOCUMENT_URL);
  });

  it('gives null with neither a loopback define nor a document URL', () => {
    process.env.MIDEN_WALLET_API_URL = 'https://wallet-api.other.workers.dev';
    expect(getWalletApiBaseUrl()).toBeNull();
  });
});

describe('isWalletApiEnabled', () => {
  it('is true exactly when a base URL exists', () => {
    expect(isWalletApiEnabled()).toBe(false);
    jest.mocked(getBackupBaseUrl).mockReturnValue(DOCUMENT_URL);
    expect(isWalletApiEnabled()).toBe(true);
    jest.mocked(getBackupBaseUrl).mockReturnValue(null);
    process.env.MIDEN_WALLET_API_URL = 'http://localhost:8787';
    expect(isWalletApiEnabled()).toBe(true);
  });
});

describe('parseRetryAfterMs', () => {
  it('reads delta seconds and an HTTP date, and holds a long wait to the ceiling', () => {
    expect(parseRetryAfterMs('60', 0)).toBe(60_000);
    expect(parseRetryAfterMs(' 0 ', 0)).toBe(0);
    expect(parseRetryAfterMs(new Date(90_000).toUTCString(), 0)).toBe(90_000);
    expect(parseRetryAfterMs(new Date(0).toUTCString(), 90_000)).toBe(0);
    expect(parseRetryAfterMs('99999999', 0)).toBe(MAX_RETRY_AFTER_MS);
  });

  it.each([null, '', 'soon', '-5', '1.5'])('gives null for %j', value => {
    expect(parseRetryAfterMs(value, 0)).toBeNull();
  });
});

describe('checkWalletApiEnabled', () => {
  it('hydrates the bridge config before it reads the base URL', async () => {
    jest.mocked(initBridgeConfig).mockImplementation(async () => {
      jest.mocked(getBackupBaseUrl).mockReturnValue(DOCUMENT_URL);
      return { network: 'testnet', status: 'ready', config: null, derived: null, lastFetch: null };
    });
    await expect(checkWalletApiEnabled()).resolves.toBe(true);
    expect(initBridgeConfig).toHaveBeenCalledTimes(1);
  });

  it('reads the snapshot as it is when the hydration fails, and never throws', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.mocked(initBridgeConfig).mockRejectedValue(new Error('storage down'));
    await expect(checkWalletApiEnabled()).resolves.toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('wallet-api helpers and HTTP endpoints', () => {
  const HEX_64 = 'a'.repeat(64);
  const HEX_64_B = 'b'.repeat(64);
  const SALT = '0'.repeat(32);
  const SALT_B = '1'.repeat(32);
  const VALID_ENTRY = { envelope: 1, kdfParams: 1, blob: 'cipher' };
  const VALID_ACK = { hashedKey: HEX_64, revision: 1, updatedAt: 100 };
  const VALID_STORED = { ...VALID_ACK, entry: VALID_ENTRY };

  const origFetch = global.fetch;

  function mockResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
    const headerMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    return {
      status,
      headers: { get: (name: string) => headerMap.get(name.toLowerCase()) ?? null },
      text: async () => text
    } as unknown as Response;
  }

  beforeEach(() => {
    jest.mocked(getBackupBaseUrl).mockReturnValue(DOCUMENT_URL);
    global.fetch = jest.fn();
  });

  afterEach(() => {
    global.fetch = origFetch;
  });

  it('handles malformed URL defines and invalid GMT Retry-After headers', () => {
    process.env.MIDEN_WALLET_API_URL = 'http://[::1';
    expect(getWalletApiBaseUrl()).toBe(DOCUMENT_URL);
    expect(parseRetryAfterMs('not a date GMT', 0)).toBeNull();

    const err = new WalletApiError(401, 'unauthorized', 'nope', 5000);
    expect(retryAfterOf(err)).toBe(5000);
    expect(retryAfterOf(new Error('other'))).toBeNull();
    expect(isUnauthorizedError(err)).toBe(true);
    expect(isUnauthorizedError(new WalletApiError(500, 'service_unavailable', 'down'))).toBe(false);
    expect(isUnauthorizedError(new Error('other'))).toBe(false);
  });

  it('throws WalletApiError when unconfigured or when response body is not JSON', async () => {
    jest.mocked(getBackupBaseUrl).mockReturnValue(null);
    await expect(requestNonce('pk')).rejects.toMatchObject({ status: 0, code: null });

    jest.mocked(getBackupBaseUrl).mockReturnValue(DOCUMENT_URL);
    jest.mocked(global.fetch).mockResolvedValueOnce(mockResponse(503, 'not-json', { 'Retry-After': '10' }));
    await expect(requestNonce('pk')).rejects.toMatchObject({
      status: 503,
      code: null,
      retryAfterMs: 10_000
    });
  });

  it('covers requestNonce happy path, HTTP errors, and malformed shapes', async () => {
    jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(mockResponse(200, { nonce: HEX_64, expiresAt: 123 }))
      .mockResolvedValueOnce(mockResponse(429, undefined, { 'Retry-After': '5' }))
      .mockResolvedValueOnce(mockResponse(500, { error: 'bogus_code', message: 42 }))
      .mockResolvedValueOnce(mockResponse(200, 'bad'))
      .mockResolvedValueOnce(mockResponse(200, { nonce: 'short', expiresAt: 123 }));

    await expect(requestNonce('pk')).resolves.toEqual({ nonce: HEX_64, expiresAt: 123 });
    await expect(requestNonce('pk')).rejects.toMatchObject({ status: 429, code: null, retryAfterMs: 5000 });
    await expect(requestNonce('pk')).rejects.toMatchObject({ status: 500, code: null });
    await expect(requestNonce('pk')).rejects.toMatchObject({ status: 200, code: null });
    await expect(requestNonce('pk')).rejects.toMatchObject({ status: 200, code: null });
  });

  it('covers login happy path, errors, and malformed shapes', async () => {
    jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(mockResponse(200, { accessToken: 't', expiresIn: 60, profileId: 'p', salt: null }))
      .mockResolvedValueOnce(mockResponse(200, { accessToken: 't', expiresIn: 60, profileId: 'p', salt: SALT }))
      .mockResolvedValueOnce(mockResponse(401, { error: 'signature_invalid', message: 'bad sig' }))
      .mockResolvedValueOnce(mockResponse(200, null))
      .mockResolvedValueOnce(mockResponse(200, { accessToken: '', expiresIn: 60, profileId: 'p', salt: null }))
      .mockResolvedValueOnce(mockResponse(200, { accessToken: 't', expiresIn: 60, profileId: 'p', salt: 'bad' }));

    await expect(login('pk', 'msg', 'sig')).resolves.toEqual({
      accessToken: 't',
      expiresIn: 60,
      profileId: 'p',
      salt: null
    });
    await expect(login('pk', 'msg', 'sig')).resolves.toMatchObject({ salt: SALT });
    await expect(login('pk', 'msg', 'sig')).rejects.toMatchObject({ status: 401, code: 'signature_invalid' });
    await expect(login('pk', 'msg', 'sig')).rejects.toBeInstanceOf(WalletApiError);
    await expect(login('pk', 'msg', 'sig')).rejects.toBeInstanceOf(WalletApiError);
    await expect(login('pk', 'msg', 'sig')).rejects.toBeInstanceOf(WalletApiError);
  });

  it('covers putProfileSalt 200, 409, and error shapes', async () => {
    jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(mockResponse(200, { salt: SALT }))
      .mockResolvedValueOnce(mockResponse(409, { error: 'salt_already_set', salt: SALT_B }))
      .mockResolvedValueOnce(mockResponse(409, 'bad'))
      .mockResolvedValueOnce(mockResponse(409, { error: 'bad_request', message: 'conflict' }))
      .mockResolvedValueOnce(mockResponse(200, { salt: 'invalid' }))
      .mockResolvedValueOnce(mockResponse(500, { error: 'service_unavailable', message: 'boom' }));

    await expect(putProfileSalt('tok', SALT)).resolves.toBe(SALT);
    await expect(putProfileSalt('tok', SALT)).resolves.toBe(SALT_B);
    await expect(putProfileSalt('tok', SALT)).rejects.toMatchObject({ status: 409 });
    await expect(putProfileSalt('tok', SALT)).rejects.toMatchObject({ status: 409, code: 'bad_request' });
    await expect(putProfileSalt('tok', SALT)).rejects.toMatchObject({ status: 200 });
    await expect(putProfileSalt('tok', SALT)).rejects.toMatchObject({ status: 500, code: 'service_unavailable' });
  });

  it('covers getStorageIndex 304, 200, errors, and malformed shapes', async () => {
    jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(mockResponse(304, undefined))
      .mockResolvedValueOnce(mockResponse(200, { etag: 'e0', features: { accounts: { etag: 'e1' } } }))
      .mockResolvedValueOnce(mockResponse(500, { error: 'service_unavailable' }))
      .mockResolvedValueOnce(mockResponse(200, { etag: '', features: {} }))
      .mockResolvedValueOnce(mockResponse(200, { etag: 'e0', features: { accounts: { etag: '' } } }));

    await expect(getStorageIndex('tok', 'prev')).resolves.toBeNull();
    expect(jest.mocked(global.fetch).mock.calls[0]?.[1]?.headers).toMatchObject({ 'If-None-Match': '"prev"' });
    await expect(getStorageIndex('tok', null)).resolves.toEqual({
      etag: 'e0',
      features: { accounts: { etag: 'e1' } }
    });
    await expect(getStorageIndex('tok', null)).rejects.toMatchObject({ status: 500 });
    await expect(getStorageIndex('tok', null)).rejects.toMatchObject({ status: 200 });
    await expect(getStorageIndex('tok', null)).rejects.toMatchObject({ status: 200 });
  });

  it('covers getFeature paging, 304, errors, and malformed entries', async () => {
    jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(mockResponse(304, undefined))
      .mockResolvedValueOnce(mockResponse(200, { etag: 'fe', entries: [VALID_STORED], next: HEX_64_B }))
      .mockResolvedValueOnce(mockResponse(404, { error: 'not_found' }))
      .mockResolvedValueOnce(mockResponse(200, { etag: 'fe', entries: 'not-array', next: null }))
      .mockResolvedValueOnce(mockResponse(200, { etag: 'fe', entries: [], next: 'bad-next' }))
      .mockResolvedValueOnce(mockResponse(200, { etag: 'fe', entries: [null], next: null }))
      .mockResolvedValueOnce(mockResponse(200, { etag: 'fe', entries: [{ ...VALID_ACK, entry: null }], next: null }))
      .mockResolvedValueOnce(
        mockResponse(200, { etag: 'fe', entries: [{ ...VALID_ACK, entry: { envelope: 1, kdfParams: 1 } }], next: null })
      )
      .mockResolvedValueOnce(
        mockResponse(200, { etag: 'fe', entries: [{ ...VALID_ACK, revision: 0, entry: VALID_ENTRY }], next: null })
      )
      .mockResolvedValueOnce(mockResponse(200, { etag: 'fe', entries: ['not-obj'], next: null }));

    await expect(getFeature('tok', 'accounts', 'e', 10, HEX_64)).resolves.toBeNull();
    expect(String(jest.mocked(global.fetch).mock.calls[0]?.[0])).toContain(`?since=10&after=${HEX_64}`);
    await expect(getFeature('tok', 'accounts', null, null)).resolves.toEqual({
      etag: 'fe',
      entries: [VALID_STORED],
      next: HEX_64_B
    });
    await expect(getFeature('tok', 'accounts', null, null)).rejects.toMatchObject({ status: 404 });
    for (let i = 0; i < 7; i += 1) {
      await expect(getFeature('tok', 'accounts', null, null)).rejects.toMatchObject({ status: 200 });
    }
  });

  it('covers getEntry, putEntry, putEntries, and deleteProfile', async () => {
    await expect(putEntries('tok', 'accounts', [])).rejects.toMatchObject({ status: 0, code: 'bad_request' });
    const tooMany = Array.from({ length: MAX_BATCH_ENTRIES + 1 }, () => ({
      hashedKey: HEX_64,
      entry: VALID_ENTRY
    }));
    await expect(putEntries('tok', 'accounts', tooMany)).rejects.toMatchObject({ status: 0, code: 'bad_request' });

    jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(mockResponse(404, { error: 'not_found' }))
      .mockResolvedValueOnce(mockResponse(200, VALID_STORED))
      .mockResolvedValueOnce(mockResponse(500, { error: 'service_unavailable' }))
      .mockResolvedValueOnce(mockResponse(200, {}))
      .mockResolvedValueOnce(mockResponse(200, VALID_ACK))
      .mockResolvedValueOnce(mockResponse(400, { error: 'bad_request' }))
      .mockResolvedValueOnce(mockResponse(200, { ...VALID_ACK, hashedKey: HEX_64_B }))
      .mockResolvedValueOnce(mockResponse(200, { entries: [VALID_ACK] }))
      .mockResolvedValueOnce(mockResponse(500, { error: 'service_unavailable' }))
      .mockResolvedValueOnce(mockResponse(200, { entries: 'bad' }))
      .mockResolvedValueOnce(mockResponse(200, { entries: [{ bad: true }] }))
      .mockResolvedValueOnce(mockResponse(204, undefined))
      .mockResolvedValueOnce(mockResponse(200, {}))
      .mockResolvedValueOnce(mockResponse(500, { error: 'service_unavailable' }));

    await expect(getEntry('tok', 'accounts', HEX_64)).resolves.toBeNull();
    await expect(getEntry('tok', 'accounts', HEX_64)).resolves.toEqual(VALID_STORED);
    await expect(getEntry('tok', 'accounts', HEX_64)).rejects.toMatchObject({ status: 500 });
    await expect(getEntry('tok', 'accounts', HEX_64)).rejects.toMatchObject({ status: 200 });

    await expect(putEntry('tok', 'accounts', HEX_64, VALID_ENTRY)).resolves.toEqual(VALID_ACK);
    await expect(putEntry('tok', 'accounts', HEX_64, VALID_ENTRY)).rejects.toMatchObject({ status: 400 });
    await expect(putEntry('tok', 'accounts', HEX_64, VALID_ENTRY)).rejects.toMatchObject({ status: 200 });

    await expect(putEntries('tok', 'accounts', [{ hashedKey: HEX_64, entry: VALID_ENTRY }])).resolves.toEqual([
      VALID_ACK
    ]);
    await expect(putEntries('tok', 'accounts', [{ hashedKey: HEX_64, entry: VALID_ENTRY }])).rejects.toMatchObject({
      status: 500
    });
    await expect(putEntries('tok', 'accounts', [{ hashedKey: HEX_64, entry: VALID_ENTRY }])).rejects.toMatchObject({
      status: 200
    });
    await expect(putEntries('tok', 'accounts', [{ hashedKey: HEX_64, entry: VALID_ENTRY }])).rejects.toMatchObject({
      status: 200
    });

    await expect(deleteProfile('tok')).resolves.toBeUndefined();
    await expect(deleteProfile('tok')).resolves.toBeUndefined();
    await expect(deleteProfile('tok')).rejects.toMatchObject({ status: 500 });
  });
});
