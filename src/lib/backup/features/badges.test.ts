import { hasUnreadBadges, mergeBadgeAwards } from 'lib/badges/progress';
import {
  BADGE_SEEN_STORAGE_KEY,
  BADGE_STORAGE_KEY,
  readBadgeSyncPrivateRecord,
  type BadgeId,
  type BadgeSyncEnvelope
} from 'lib/badges/types';
import { b64ToU8 } from 'lib/shared/helpers';

import { installBackupSignalHandler } from '../adopt-signal';
import { DEFAULT_BLOB_CAP, decryptEntry, encryptEntry, plaintextDigest } from '../crypto';
import { hashedKeyOf } from '../entries';
import { BADGE_SYNC_JITTER_MAX_MS, captureBadgeSyncToken, onBackupLock, runBackupRefresh } from '../refresh';
import { BackupSessionClosedError, type BackupSession, getBackupSession } from '../session';
import { onBackupStorageCleared, readBackupState } from '../state';
import {
  BADGES_ENTRY_KEY,
  BADGE_PLAINTEXT_BUCKET_LARGE,
  BADGE_PLAINTEXT_BUCKET_SMALL,
  mergeBadgeSyncEnvelopes,
  padBadgeSyncPlaintext,
  parseBadgeSyncEnvelope,
  syncBadges
} from './badges';
import {
  FakeVault,
  FakeWalletApi,
  MemoryStorage,
  PHRASE_A,
  getActiveStorage,
  installCopyingImportKey,
  installFakeFetch,
  setActiveStorage,
  setActiveVault
} from '../testing/backup-harness';

jest.mock('lib/miden/back/store', () => {
  const harness = jest.requireActual<typeof import('../testing/backup-harness')>('../testing/backup-harness');
  return {
    store: { getState: () => harness.fakeStoreState() },
    isUnlocked: harness.isFakeUnlocked,
    accountsUpdated: jest.fn(),
    settingsUpdated: jest.fn()
  };
});
jest.mock('lib/platform/storage-adapter', () => {
  const harness = jest.requireActual<typeof import('../testing/backup-harness')>('../testing/backup-harness');
  return { getStorageProvider: () => harness.getActiveStorage() };
});
jest.mock('lib/miden/back/safe-storage', () => ({ isStored: jest.fn(async () => true) }));
jest.mock('lib/remote-config/runtime', () => ({
  initBridgeConfig: jest.fn(async () => undefined),
  getBridgeConfigSnapshot: jest.fn(() => ({
    network: 'mainnet',
    status: 'ready',
    config: null,
    derived: null,
    lastFetch: null
  }))
}));
jest.mock('lib/remote-config/values', () => ({
  getBackupBaseUrl: jest.fn(() => 'https://wallet-api.test'),
  isBurnerShieldEnabled: () => false
}));

const TX_A = 'a'.repeat(64);
const TX_B = 'b'.repeat(64);
const TX_C = 'c'.repeat(64);

const savedDefine = process.env.MIDEN_WALLET_API_URL;
let removeImportShim: () => void;
let server: FakeWalletApi;
let restoreFetch: () => void;
let vault: FakeVault;
let session: BackupSession;

beforeAll(() => {
  delete process.env.MIDEN_WALLET_API_URL;
  removeImportShim = installCopyingImportKey();
});

afterAll(() => {
  if (savedDefine !== undefined) process.env.MIDEN_WALLET_API_URL = savedDefine;
  removeImportShim();
});

beforeEach(async () => {
  onBackupLock();
  onBackupStorageCleared();
  server = new FakeWalletApi();
  restoreFetch = installFakeFetch(server);
  vault = new FakeVault(PHRASE_A);
  setActiveVault(vault);
  setActiveStorage(new MemoryStorage());
  const opened = await getBackupSession();
  if (!('session' in opened)) throw new Error(`No session: ${opened.unavailable}`);
  session = opened.session;
});

afterEach(() => {
  onBackupLock();
  restoreFetch();
});

async function uploadRemoteEnvelope(targetSession: BackupSession, envelope: BadgeSyncEnvelope): Promise<void> {
  const padded = padBadgeSyncPlaintext(JSON.stringify(envelope));
  const entry = await encryptEntry(targetSession.encKey, padded, targetSession.kdfParams);
  server.insertEntry(targetSession.publicKey, 'badges', hashedKeyOf(targetSession, BADGES_ENTRY_KEY), entry);
}

async function readStoredEnvelope(targetSession: BackupSession): Promise<BadgeSyncEnvelope | null> {
  const stored = server.storedEntryOf(targetSession.publicKey, 'badges', hashedKeyOf(targetSession, BADGES_ENTRY_KEY));
  if (!stored) return null;
  const plaintext = await decryptEntry(targetSession.encKey, stored, DEFAULT_BLOB_CAP);
  return parseBadgeSyncEnvelope(plaintext);
}

describe('padding and envelope codecs', () => {
  it('pads payloads deterministically to 2048 or 3840 bytes and rejects > 3840 bytes', () => {
    const small = padBadgeSyncPlaintext(JSON.stringify({ v: 1, earned: ['first-send'] }));
    expect(Buffer.byteLength(small, 'utf8')).toBe(BADGE_PLAINTEXT_BUCKET_SMALL);
    expect(small).toBe(padBadgeSyncPlaintext(JSON.stringify({ v: 1, earned: ['first-send'] })));

    const medium = padBadgeSyncPlaintext('{"k":"' + 'x'.repeat(2200) + '"}');
    expect(Buffer.byteLength(medium, 'utf8')).toBe(BADGE_PLAINTEXT_BUCKET_LARGE);

    expect(() => padBadgeSyncPlaintext('x'.repeat(BADGE_PLAINTEXT_BUCKET_LARGE + 1))).toThrow(/exceeds 3840 bytes/);
  });

  it('rejects hostile or malformed payloads cleanly and preserves unknown credentials', () => {
    expect(parseBadgeSyncEnvelope('not-json')).toBeNull();
    expect(parseBadgeSyncEnvelope('{"v":2,"earned":[]}')).toBeNull();
    expect(parseBadgeSyncEnvelope('{"v":1,"earned":"bad"}')).toBeNull();
    expect(parseBadgeSyncEnvelope('{"v":1,"earned":[],"seen":"bad"}')).toBeNull();

    const parsed = parseBadgeSyncEnvelope(
      '{"v":1,"earned":["first-send","bogus"],"seen":["first-send","first-swap"],"witnesses":{"first-send":{"transactionIds":["0x' +
        TX_A +
        '"]}},"credentials":{"__proto__":{"pwn":true},"zkV1":{"token":"sealed"}}}'
    );
    expect(parsed).toEqual({
      v: 1,
      earned: ['first-send'],
      seen: ['first-send'],
      witnesses: { 'first-send': { transactionIds: [TX_A] } },
      credentials: { zkV1: { token: 'sealed' } }
    });
    expect(({} as Record<string, unknown>).pwn).toBeUndefined();
  });

  it('merges offline divergent envelopes without losing badges, witnesses, or viewed state', () => {
    const a: BadgeSyncEnvelope = {
      v: 1,
      earned: ['first-send'],
      seen: [],
      witnesses: { 'first-send': { transactionIds: [TX_A], verifiedAt: 200 } },
      credentials: { aCred: 1 }
    };
    const b: BadgeSyncEnvelope = {
      v: 1,
      earned: ['first-swap'],
      seen: ['first-swap'],
      witnesses: {
        'first-send': { transactionIds: [TX_B], verifiedAt: 100 },
        'first-swap': {
          transactionIds: [TX_C],
          swap: { orderId: '7', offeredFaucetId: 'coin-a', requestedFaucetId: 'coin-b' }
        }
      },
      credentials: { bCred: 2 }
    };
    const merged = mergeBadgeSyncEnvelopes(a, b);
    expect(merged).toEqual({
      v: 1,
      earned: ['first-send', 'first-swap'],
      seen: ['first-swap'],
      witnesses: {
        'first-send': { transactionIds: [TX_A, TX_B], verifiedAt: 100 },
        'first-swap': {
          transactionIds: [TX_C],
          swap: { orderId: '7', offeredFaucetId: 'coin-a', requestedFaucetId: 'coin-b' }
        }
      },
      credentials: { aCred: 1, bCred: 2 }
    });
  });

  it('seeds legacy null seen progress into seen when merged with an initialized seen baseline', () => {
    const legacy: BadgeSyncEnvelope = {
      v: 1,
      earned: ['first-send'],
      seen: null,
      witnesses: {},
      credentials: {}
    };
    const initializedEmpty: BadgeSyncEnvelope = {
      v: 1,
      earned: ['first-swap'],
      seen: [],
      witnesses: {},
      credentials: {}
    };
    const thirdLegacy: BadgeSyncEnvelope = {
      v: 1,
      earned: ['first-deposit'],
      seen: null,
      witnesses: {},
      credentials: {}
    };

    const ab = mergeBadgeSyncEnvelopes(legacy, initializedEmpty);
    const ba = mergeBadgeSyncEnvelopes(initializedEmpty, legacy);
    expect(ab).toEqual(ba);
    expect(ab.earned).toEqual(['first-send', 'first-swap']);
    expect(ab.seen).toEqual(['first-send']);
    expect(hasUnreadBadges(ab.earned, ab.seen)).toBe(true);

    // 3-way associativity across legacy and initialized envelopes.
    expect(mergeBadgeSyncEnvelopes(ab, thirdLegacy)).toEqual(
      mergeBadgeSyncEnvelopes(legacy, mergeBadgeSyncEnvelopes(initializedEmpty, thirdLegacy))
    );
  });
});

describe('syncBadges', () => {
  it('produces constant 2076-byte wire blobs for 1 badge and 6 badges with witnesses', async () => {
    await getActiveStorage().set({
      [BADGE_STORAGE_KEY]: ['first-send'],
      [BADGE_SEEN_STORAGE_KEY]: []
    });
    await vault.mergeBadgeSyncPrivateRecord({
      witnesses: { 'first-send': { transactionIds: [TX_A], verifiedAt: 1000 } }
    });
    await expect(syncBadges(session, true)).resolves.toBe(true);

    const key = hashedKeyOf(session, BADGES_ENTRY_KEY);
    const firstStored = server.storedEntryOf(session.publicKey, 'badges', key);
    expect(b64ToU8(firstStored!.blob).byteLength).toBe(12 + BADGE_PLAINTEXT_BUCKET_SMALL + 16);

    const allSix: BadgeId[] = [
      'first-deposit',
      'first-receive',
      'first-send',
      'first-swap',
      'recovery-checked',
      'miniapp-explorer'
    ];
    await getActiveStorage().set({
      [BADGE_STORAGE_KEY]: allSix,
      [BADGE_SEEN_STORAGE_KEY]: allSix
    });
    await vault.mergeBadgeSyncPrivateRecord({
      witnesses: {
        'first-deposit': { transactionIds: [TX_A], bridgeProvider: 'epoch', verifiedAt: 100 },
        'first-send': { transactionIds: [TX_B], verifiedAt: 200 },
        'first-swap': {
          transactionIds: [TX_C],
          swap: { orderId: '99', offeredFaucetId: 'a', requestedFaucetId: 'b' },
          verifiedAt: 300
        }
      },
      credentials: { zk: { v: 1 } }
    });
    await expect(syncBadges(session, true)).resolves.toBe(true);

    const secondStored = server.storedEntryOf(session.publicKey, 'badges', key);
    expect(b64ToU8(secondStored!.blob).byteLength).toBe(12 + BADGE_PLAINTEXT_BUCKET_SMALL + 16);
    expect(await readStoredEnvelope(session)).toEqual({
      v: 1,
      earned: allSix,
      seen: allSix,
      witnesses: expect.objectContaining({ 'first-deposit': expect.any(Object), 'first-swap': expect.any(Object) }),
      credentials: { zk: { v: 1 } }
    });
    // Subsequent unchanged read performs zero PUT requests.
    const mark = server.requests.length;
    await expect(syncBadges(session, false)).resolves.toBe(false);
    expect(server.requestsSince(mark)).toHaveLength(0);
  });

  it('restores viewed, unviewed, and legacy null seen states accurately', async () => {
    await uploadRemoteEnvelope(session, {
      v: 1,
      earned: ['first-send'],
      seen: [],
      witnesses: { 'first-send': { transactionIds: [TX_A], verifiedAt: 1 } },
      credentials: {}
    });
    await expect(syncBadges(session, true)).resolves.toBe(true);
    expect(getActiveStorage().read(BADGE_SEEN_STORAGE_KEY)).toEqual([]);
    expect(getActiveStorage().read(BADGE_STORAGE_KEY)).toEqual(['first-send']);
    expect(
      hasUnreadBadges(getActiveStorage().read(BADGE_STORAGE_KEY), getActiveStorage().read(BADGE_SEEN_STORAGE_KEY))
    ).toBe(true);
    expect(readBadgeSyncPrivateRecord(await vault.fetchBadgeSyncPrivateRecord()).witnesses['first-send']).toEqual({
      transactionIds: [TX_A],
      verifiedAt: 1
    });

    // Simulate viewed update from another device.
    await uploadRemoteEnvelope(session, {
      v: 1,
      earned: ['first-send'],
      seen: ['first-send'],
      witnesses: { 'first-send': { transactionIds: [TX_A], verifiedAt: 1 } },
      credentials: {}
    });
    await expect(syncBadges(session, true)).resolves.toBe(true);
    expect(getActiveStorage().read(BADGE_SEEN_STORAGE_KEY)).toEqual(['first-send']);
    expect(
      hasUnreadBadges(getActiveStorage().read(BADGE_STORAGE_KEY), getActiveStorage().read(BADGE_SEEN_STORAGE_KEY))
    ).toBe(false);

    // Fresh device restoring legacy (seen: null) keeps seen unset and unread false.
    onBackupLock();
    onBackupStorageCleared();
    const freshVault = new FakeVault(PHRASE_A);
    const freshStorage = new MemoryStorage();
    setActiveVault(freshVault);
    setActiveStorage(freshStorage);
    server = new FakeWalletApi();
    restoreFetch();
    restoreFetch = installFakeFetch(server);
    const reopened = await getBackupSession();
    if (!('session' in reopened)) throw new Error('No session');
    await uploadRemoteEnvelope(reopened.session, {
      v: 1,
      earned: ['first-deposit'],
      seen: null,
      witnesses: {},
      credentials: {}
    });
    await expect(syncBadges(reopened.session, true)).resolves.toBe(true);
    expect(freshStorage.has(BADGE_SEEN_STORAGE_KEY)).toBe(false);
    expect(freshStorage.read(BADGE_STORAGE_KEY)).toEqual(['first-deposit']);
    expect(hasUnreadBadges(freshStorage.read(BADGE_STORAGE_KEY), freshStorage.read(BADGE_SEEN_STORAGE_KEY))).toBe(
      false
    );
  });

  it('catches up and merges remote updates before uploading when called with read=false', async () => {
    const key = hashedKeyOf(session, BADGES_ENTRY_KEY);
    // Initial sync records revision 1.
    await getActiveStorage().set({ [BADGE_STORAGE_KEY]: ['first-send'], [BADGE_SEEN_STORAGE_KEY]: [] });
    await syncBadges(session, true);
    const firstDigest = session.state.features.badges.entries[key]?.digest;
    expect(firstDigest).toBeDefined();

    // Peer device writes first-swap on server while this device hasn't refreshed storage index.
    await uploadRemoteEnvelope(session, {
      v: 1,
      earned: ['first-send', 'first-swap'],
      seen: [],
      witnesses: { 'first-swap': { transactionIds: [TX_B] } },
      credentials: { remoteCred: true }
    });
    // Local device independently earns first-deposit offline.
    await getActiveStorage().set({
      [BADGE_STORAGE_KEY]: ['first-deposit', 'first-send'],
      [BADGE_SEEN_STORAGE_KEY]: []
    });

    await expect(syncBadges(session, false)).resolves.toBe(true);
    expect(getActiveStorage().read(BADGE_STORAGE_KEY)).toEqual(['first-deposit', 'first-send', 'first-swap']);
    expect(await readStoredEnvelope(session)).toMatchObject({
      earned: ['first-deposit', 'first-send', 'first-swap'],
      witnesses: { 'first-swap': { transactionIds: [TX_B] } },
      credentials: { remoteCred: true }
    });
    expect(plaintextDigest(padBadgeSyncPlaintext(JSON.stringify((await readStoredEnvelope(session))!)))).not.toBe(
      firstDigest
    );
  });

  it('skips upload on empty wallet and falls back cleanly on unknown_feature (404)', async () => {
    await expect(syncBadges(session, true)).resolves.toBe(false);
    const mark = server.requests.length;
    await expect(syncBadges(session, false)).resolves.toBe(false);
    expect(server.requestsSince(mark)).toHaveLength(0);

    server.omitBadgesFeature = true;
    await getActiveStorage().set({ [BADGE_STORAGE_KEY]: ['first-send'], [BADGE_SEEN_STORAGE_KEY]: [] });
    await expect(syncBadges(session, true)).resolves.toBe(false);
    await expect(syncBadges(session, false)).resolves.toBe(false);
  });

  it('aborts cleanly without writing when locked or wiped during network read', async () => {
    await uploadRemoteEnvelope(session, {
      v: 1,
      earned: ['first-send'],
      seen: [],
      witnesses: {},
      credentials: {}
    });
    server.onRequest = request => {
      if (request.path === '/v1/storage/badges') setActiveVault(null);
    };
    await expect(syncBadges(session, true)).rejects.toThrow(BackupSessionClosedError);
    server.onRequest = null;
    expect(getActiveStorage().has(BADGE_STORAGE_KEY)).toBe(false);
    expect(vault.badgeSyncPrivate).toBeNull();
  });

  it('performs zero PUTs on empty wallet with read=true and handles 404 on catchUp and uploadEntries', async () => {
    const emptyMark = server.requests.length;
    await expect(syncBadges(session, true)).resolves.toBe(false);
    expect(server.requestsSince(emptyMark).map(r => `${r.method} ${r.path}`)).toEqual(['GET /v1/storage/badges']);

    // Establish an etag so a subsequent read=false triggers catchUp when local changes.
    await getActiveStorage().set({ [BADGE_STORAGE_KEY]: ['first-send'], [BADGE_SEEN_STORAGE_KEY]: [] });
    await expect(syncBadges(session, true)).resolves.toBe(true);
    expect(session.state.features.badges.etag).not.toBeNull();

    // catchUp 404 unknown_feature (etag !== null && read === false).
    server.omitBadgesFeature = true;
    await getActiveStorage().set({
      [BADGE_STORAGE_KEY]: ['first-deposit', 'first-send'],
      [BADGE_SEEN_STORAGE_KEY]: []
    });
    await expect(syncBadges(session, false)).resolves.toBe(false);

    // uploadEntries 404 unknown_feature after GET succeeded.
    server.omitBadgesFeature = false;
    server.failNext('PUT', '/v1/storage/badges', {
      status: 404,
      body: { error: 'unknown_feature', message: 'unknown_feature' }
    });
    await expect(syncBadges(session, true)).resolves.toBe(false);
  });

  it('preserves higher-version v > 1 and unreadable remote entries without overwriting them', async () => {
    const key = hashedKeyOf(session, BADGES_ENTRY_KEY);
    const futurePlaintext = padBadgeSyncPlaintext(JSON.stringify({ v: 2, earned: ['first-send'], extra: 'future' }));
    const futureEntry = await encryptEntry(session.encKey, futurePlaintext, session.kdfParams);
    server.insertEntry(session.publicKey, 'badges', key, futureEntry);

    // Empty v:1 device must not clobber v:2.
    const mark1 = server.requests.length;
    await expect(syncBadges(session, true)).resolves.toBe(false);
    expect(server.requestsSince(mark1).filter(r => r.method === 'PUT')).toHaveLength(0);
    expect(server.storedEntryOf(session.publicKey, 'badges', key)).toEqual(futureEntry);

    // Subsequent read=true (304) and read=false with local badges still must not overwrite v:2.
    await getActiveStorage().set({ [BADGE_STORAGE_KEY]: ['first-swap'], [BADGE_SEEN_STORAGE_KEY]: [] });
    const mark2 = server.requests.length;
    await expect(syncBadges(session, true)).resolves.toBe(false);
    await expect(syncBadges(session, false)).resolves.toBe(false);
    expect(server.requestsSince(mark2).filter(r => r.method === 'PUT')).toHaveLength(0);
    expect(server.storedEntryOf(session.publicKey, 'badges', key)).toEqual(futureEntry);

    // Corrupt/unreadable entry must not be overwritten by an empty OR non-empty v:1 device.
    onBackupLock();
    onBackupStorageCleared();
    const freshVault = new FakeVault(PHRASE_A);
    setActiveVault(freshVault);
    setActiveStorage(new MemoryStorage());
    server = new FakeWalletApi();
    restoreFetch();
    restoreFetch = installFakeFetch(server);
    const reopened = await getBackupSession();
    if (!('session' in reopened)) throw new Error('No session');
    const freshKey = hashedKeyOf(reopened.session, BADGES_ENTRY_KEY);
    const corruptEntry = await encryptEntry(
      reopened.session.encKey,
      'not-valid-json'.padEnd(2048, ' '),
      reopened.session.kdfParams
    );
    server.insertEntry(reopened.session.publicKey, 'badges', freshKey, corruptEntry);
    const markEmptyCorrupt = server.requests.length;
    await expect(syncBadges(reopened.session, true)).resolves.toBe(false);
    expect(server.requestsSince(markEmptyCorrupt).filter(r => r.method === 'PUT')).toHaveLength(0);
    expect(server.storedEntryOf(reopened.session.publicKey, 'badges', freshKey)).toEqual(corruptEntry);

    // Non-empty local badges + witness across 304 read=true, read=false, and a fresh session initial read=true.
    await getActiveStorage().set({ [BADGE_STORAGE_KEY]: ['first-swap'], [BADGE_SEEN_STORAGE_KEY]: [] });
    await reopened.session.vault.mergeBadgeSyncPrivateRecord({
      witnesses: { 'first-swap': { transactionIds: [TX_B], verifiedAt: 200 } }
    });
    const markLocalCorrupt = server.requests.length;
    await expect(syncBadges(reopened.session, true)).resolves.toBe(false);
    await expect(syncBadges(reopened.session, false)).resolves.toBe(false);
    expect(server.requestsSince(markLocalCorrupt).filter(r => r.method === 'PUT')).toHaveLength(0);
    expect(server.storedEntryOf(reopened.session.publicKey, 'badges', freshKey)).toEqual(corruptEntry);
    expect(reopened.session.state.features.badges.higherVersionDigest).toBeDefined();

    // Fresh session (etag === null) with existing local badges also must not clobber unreadable remote data.
    onBackupLock();
    onBackupStorageCleared();
    setActiveVault(freshVault);
    const nonEmptyStorage = new MemoryStorage();
    await nonEmptyStorage.set({ [BADGE_STORAGE_KEY]: ['first-swap'], [BADGE_SEEN_STORAGE_KEY]: [] });
    setActiveStorage(nonEmptyStorage);
    const reopenedNonEmpty = await getBackupSession();
    if (!('session' in reopenedNonEmpty)) throw new Error('No session');
    const markFreshNonEmpty = server.requests.length;
    await expect(syncBadges(reopenedNonEmpty.session, true)).resolves.toBe(false);
    await expect(syncBadges(reopenedNonEmpty.session, false)).resolves.toBe(false);
    expect(server.requestsSince(markFreshNonEmpty).filter(r => r.method === 'PUT')).toHaveLength(0);
    expect(server.storedEntryOf(reopenedNonEmpty.session.publicKey, 'badges', freshKey)).toEqual(corruptEntry);

    // Once a valid v:1 remote entry replaces the unreadable one, normal merge and upload resume.
    await uploadRemoteEnvelope(reopenedNonEmpty.session, {
      v: 1,
      earned: ['first-deposit'],
      seen: ['first-deposit'],
      witnesses: {},
      credentials: {}
    });
    await expect(syncBadges(reopenedNonEmpty.session, true)).resolves.toBe(true);
    expect(reopenedNonEmpty.session.state.features.badges.higherVersionDigest).toBeUndefined();
    expect(await readStoredEnvelope(reopenedNonEmpty.session)).toMatchObject({
      earned: ['first-deposit', 'first-swap'],
      witnesses: { 'first-swap': { transactionIds: [TX_B], verifiedAt: 200 } }
    });
  });

  it('skips upload with a warning when merged plaintext exceeds 3840 bytes', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const txIds = Array.from({ length: 16 }, (_, i) => i.toString(16).padStart(64, '0'));
      await getActiveStorage().set({
        [BADGE_STORAGE_KEY]: ['first-deposit', 'first-send', 'first-swap'],
        [BADGE_SEEN_STORAGE_KEY]: []
      });
      await vault.mergeBadgeSyncPrivateRecord({
        witnesses: {
          'first-deposit': { transactionIds: txIds, bridgeProvider: 'usdcx', verifiedAt: 100 },
          'first-send': { transactionIds: txIds, verifiedAt: 200 },
          'first-swap': {
            transactionIds: txIds,
            swap: { orderId: 'order-1', offeredFaucetId: 'faucet-a', requestedFaucetId: 'faucet-b' },
            verifiedAt: 300
          }
        },
        credentials: { largeCred: 'x'.repeat(1800) }
      });

      const mark = server.requests.length;
      await expect(syncBadges(session, true)).resolves.toBe(false);
      expect(server.requestsSince(mark).filter(r => r.method === 'PUT')).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('exceeds size cap'), expect.any(Error));
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps legacy seen=null awards marked seen when merging with a device that has seen=[]', async () => {
    await getActiveStorage().set({ [BADGE_STORAGE_KEY]: ['first-send'] });
    await uploadRemoteEnvelope(session, {
      v: 1,
      earned: ['first-deposit'],
      seen: [],
      witnesses: {},
      credentials: {}
    });

    await expect(syncBadges(session, true)).resolves.toBe(true);
    expect(getActiveStorage().read(BADGE_STORAGE_KEY)).toEqual(['first-deposit', 'first-send']);
    expect(getActiveStorage().read(BADGE_SEEN_STORAGE_KEY)).toEqual(['first-send']);
    expect(
      hasUnreadBadges(getActiveStorage().read(BADGE_STORAGE_KEY), getActiveStorage().read(BADGE_SEEN_STORAGE_KEY))
    ).toBe(true);
  });

  it('does not advance ETag or entry revision if initial applyAndMergeLocal fails', async () => {
    await uploadRemoteEnvelope(session, {
      v: 1,
      earned: ['first-deposit'],
      seen: [],
      witnesses: { 'first-deposit': { transactionIds: [TX_A], verifiedAt: 100 } },
      credentials: { zk: 1 }
    });
    const key = hashedKeyOf(session, BADGES_ENTRY_KEY);
    const mergeSpy = jest
      .spyOn(session.vault, 'mergeBadgeSyncPrivateRecord')
      .mockRejectedValueOnce(new Error('vault write failed'));

    await expect(syncBadges(session, true)).rejects.toThrow('vault write failed');
    mergeSpy.mockRestore();

    expect(session.state.features.badges.etag).toBeNull();
    expect(session.state.features.badges.entries[key]).toBeUndefined();
    const persisted = readBackupState(getActiveStorage().read('backup_state_v1'));
    expect(persisted?.features.badges.etag ?? null).toBeNull();

    await expect(syncBadges(session, true)).resolves.toBe(true);
    expect(getActiveStorage().read(BADGE_STORAGE_KEY)).toEqual(['first-deposit']);
    const privateRecord = readBadgeSyncPrivateRecord(await vault.fetchBadgeSyncPrivateRecord());
    expect(privateRecord.witnesses['first-deposit']?.transactionIds).toEqual([TX_A]);
    expect(privateRecord.credentials).toEqual({ zk: 1 });
  });

  it('does not advance ETag or overwrite peer entry if catch-up applyAndMergeLocal fails', async () => {
    const key = hashedKeyOf(session, BADGES_ENTRY_KEY);
    await getActiveStorage().set({ [BADGE_STORAGE_KEY]: ['first-send'], [BADGE_SEEN_STORAGE_KEY]: [] });
    await expect(syncBadges(session, true)).resolves.toBe(true);
    const initialEtag = session.state.features.badges.etag;
    const initialRevision = session.state.features.badges.entries[key]?.revision;
    expect(initialEtag).not.toBeNull();

    await uploadRemoteEnvelope(session, {
      v: 1,
      earned: ['first-send', 'first-swap'],
      seen: [],
      witnesses: { 'first-swap': { transactionIds: [TX_B], verifiedAt: 200 } },
      credentials: { remoteCred: true }
    });
    await getActiveStorage().set({
      [BADGE_STORAGE_KEY]: ['first-deposit', 'first-send'],
      [BADGE_SEEN_STORAGE_KEY]: []
    });

    const originalMerge = session.vault.mergeBadgeSyncPrivateRecord.bind(session.vault);
    const mergeSpy = jest
      .spyOn(session.vault, 'mergeBadgeSyncPrivateRecord')
      .mockImplementationOnce(input => originalMerge(input))
      .mockRejectedValueOnce(new Error('catch-up vault failure'));

    const mark = server.requests.length;
    await expect(syncBadges(session, false)).rejects.toThrow('catch-up vault failure');
    mergeSpy.mockRestore();

    expect(server.requestsSince(mark).filter(r => r.method === 'PUT')).toHaveLength(0);
    expect(session.state.features.badges.etag).toBe(initialEtag);
    expect(session.state.features.badges.entries[key]?.revision).toBe(initialRevision);
    const persisted = readBackupState(getActiveStorage().read('backup_state_v1'));
    expect(persisted?.features.badges.etag).toBe(initialEtag);

    await expect(syncBadges(session, true)).resolves.toBe(true);
    expect(getActiveStorage().read(BADGE_STORAGE_KEY)).toEqual(['first-deposit', 'first-send', 'first-swap']);
    expect(await readStoredEnvelope(session)).toMatchObject({
      earned: ['first-deposit', 'first-send', 'first-swap'],
      witnesses: { 'first-swap': { transactionIds: [TX_B], verifiedAt: 200 } },
      credentials: { remoteCred: true }
    });
  });

  it('omits uncommitted Vault witnesses whose badge is absent from BADGE_STORAGE_KEY until the award commits', async () => {
    await session.vault.mergeBadgeSyncPrivateRecord({
      witnesses: { 'first-send': { transactionIds: [TX_A], verifiedAt: 100 } }
    });

    const markEmpty = server.requests.length;
    await expect(syncBadges(session, true)).resolves.toBe(false);
    await expect(syncBadges(session, false)).resolves.toBe(false);
    expect(server.requestsSince(markEmpty).filter(r => r.method === 'PUT')).toHaveLength(0);

    // Another earned badge still syncs without leaking the uncommitted 'first-send' witness.
    await getActiveStorage().set({ [BADGE_STORAGE_KEY]: ['first-deposit'] });
    await expect(syncBadges(session, true)).resolves.toBe(true);
    expect(await readStoredEnvelope(session)).toMatchObject({
      earned: ['first-deposit'],
      witnesses: {}
    });

    // Once 'first-send' commits locally, the witness uploads cleanly alongside it.
    await getActiveStorage().set({ [BADGE_STORAGE_KEY]: ['first-deposit', 'first-send'] });
    await expect(syncBadges(session, true)).resolves.toBe(true);
    expect(await readStoredEnvelope(session)).toMatchObject({
      earned: ['first-deposit', 'first-send'],
      witnesses: { 'first-send': { transactionIds: [TX_A], verifiedAt: 100 } }
    });
  });

  it('still uploads local witness when badges-open commits remote.earned before mergeBadgeAwards enters its turn', async () => {
    jest.useFakeTimers();
    const witness = { 'first-send': { transactionIds: [TX_A], verifiedAt: 100 } };
    const peerSession = session;
    await uploadRemoteEnvelope(peerSession, {
      v: 1,
      earned: ['first-send'],
      seen: ['first-send'],
      witnesses: {},
      credentials: {}
    });

    let releaseFirstSignal: () => void = () => {};
    let firstSignalEntered = false;
    const firstSignalPaused = new Promise<void>(resolve => {
      releaseFirstSignal = resolve;
    });
    const waitFirstSignal = new Promise<void>(resolve => {
      installBackupSignalHandler(async (reason, badgeWitnesses) => {
        const token = captureBadgeSyncToken();
        if (badgeWitnesses) {
          await vault.mergeBadgeSyncPrivateRecord({ witnesses: badgeWitnesses });
        }
        const outcome = await runBackupRefresh(reason, token);
        if (!firstSignalEntered) {
          firstSignalEntered = true;
          resolve();
          await firstSignalPaused;
        }
        return outcome;
      });
    });

    try {
      const mergePromise = mergeBadgeAwards(['first-send'], () => true, witness);
      await waitFirstSignal;

      // Concurrent badges-open clears the pre-commit timer, omits the un-earned local witness,
      // and writes remote.earned ('first-send') into BADGE_STORAGE_KEY before mergeBadgeAwards's turn.
      await expect(runBackupRefresh('badges-open')).resolves.toBe('updated');
      expect(getActiveStorage().read(BADGE_STORAGE_KEY)).toEqual(['first-send']);
      expect((await readStoredEnvelope(session))?.witnesses).toEqual({});

      releaseFirstSignal();
      await expect(mergePromise).resolves.toBe(true);
      expect(jest.getTimerCount()).toBe(1);

      await jest.advanceTimersByTimeAsync(BADGE_SYNC_JITTER_MAX_MS);
      expect(await readStoredEnvelope(session)).toMatchObject({
        earned: ['first-send'],
        witnesses: witness
      });
    } finally {
      installBackupSignalHandler(null);
      jest.useRealTimers();
    }
  });
});
