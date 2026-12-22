import { type BridgeConfigSnapshot, initBridgeConfig } from 'lib/remote-config/runtime';
import { getBackupBaseUrl } from 'lib/remote-config/values';
import type { BackupRefreshReason } from 'lib/shared/types';

import { syncAccounts } from './features/accounts';
import { syncBadges } from './features/badges';
import { syncContacts } from './features/contacts';
import { flushHistory, peerHistoryChunkCount, readHistory, recordFinalAccountCommitments } from './features/history';
import {
  BACKUP_RETRY_CAP_MS,
  BACKUP_RETRY_FLOOR_MS,
  BADGE_SYNC_JITTER_MAX_MS,
  BADGE_SYNC_JITTER_MIN_MS,
  GUARDIAN_REREAD_DELAYS_MS,
  captureBadgeSyncToken,
  deleteBackupProfile,
  onBackupLock,
  restoreHistoryFromBackup,
  runBackupRefresh
} from './refresh';
import {
  type BackupSession,
  BackupSessionClosedError,
  clearBackupSession,
  getBackupSession,
  isSessionLive
} from './session';
import { onBackupStorageCleared, readBackupState } from './state';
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
} from './testing/backup-harness';

jest.setTimeout(60_000);

jest.mock('lib/miden/back/store', () => {
  const harness = jest.requireActual<typeof import('./testing/backup-harness')>('./testing/backup-harness');
  return {
    store: { getState: () => harness.fakeStoreState() },
    isUnlocked: harness.isFakeUnlocked,
    accountsUpdated: jest.fn(),
    settingsUpdated: jest.fn()
  };
});
jest.mock('lib/platform/storage-adapter', () => {
  const harness = jest.requireActual<typeof import('./testing/backup-harness')>('./testing/backup-harness');
  return { getStorageProvider: () => harness.getActiveStorage() };
});
jest.mock('lib/remote-config/runtime', () => ({
  initBridgeConfig: jest.fn(async () => undefined),
  getBridgeConfigSnapshot: jest.fn()
}));
jest.mock('lib/remote-config/values', () => ({ getBackupBaseUrl: jest.fn(() => 'https://wallet-api.test') }));
jest.mock('./features/accounts', () => ({ syncAccounts: jest.fn() }));
jest.mock('./features/badges', () => ({ syncBadges: jest.fn() }));
jest.mock('./features/contacts', () => ({ syncContacts: jest.fn() }));
jest.mock('./features/history', () => ({
  flushHistory: jest.fn(),
  peerHistoryChunkCount: jest.fn(),
  readHistory: jest.fn(),
  recordFinalAccountCommitments: jest.fn(async () => undefined)
}));

const savedDefine = process.env.MIDEN_WALLET_API_URL;
let removeImportShim: () => void;
let server: FakeWalletApi;
let restoreFetch: () => void;
let vault: FakeVault;
let session: BackupSession;

const ALL_REASONS: BackupRefreshReason[] = [
  'unlock',
  'foreground',
  'address-book',
  'contacts-changed',
  'account-renamed',
  'activity-open',
  'guardian-adopt',
  'transaction-completed',
  'badges-open',
  'badges-changed'
];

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
  server = new FakeWalletApi();
  restoreFetch = installFakeFetch(server);
  vault = new FakeVault(PHRASE_A);
  setActiveVault(vault);
  setActiveStorage(new MemoryStorage());
  jest.mocked(syncAccounts).mockReset().mockResolvedValue(false);
  jest.mocked(syncBadges).mockReset().mockResolvedValue(false);
  jest.mocked(syncContacts).mockReset().mockResolvedValue(false);
  jest.mocked(readHistory).mockReset().mockResolvedValue(false);
  jest.mocked(flushHistory).mockReset().mockResolvedValue(0);
  jest.mocked(peerHistoryChunkCount).mockReset().mockResolvedValue(0);
  jest.mocked(recordFinalAccountCommitments).mockReset().mockResolvedValue(undefined);
  // The session opens with real timers; the schedule tests then take fake ones.
  const opened = await getBackupSession();
  if (!('session' in opened)) throw new Error(`No session: ${opened.unavailable}`);
  session = opened.session;
});

afterEach(() => {
  onBackupLock();
  restoreFetch();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('runBackupRefresh dispatch', () => {
  it.each(ALL_REASONS)('reports disabled for %s without a base URL, and sends nothing', async reason => {
    jest.mocked(getBackupBaseUrl).mockReturnValueOnce(null);
    const mark = server.requests.length;
    await expect(runBackupRefresh(reason)).resolves.toBe('disabled');
    expect(server.requestsSince(mark)).toHaveLength(0);
    expect(syncAccounts).not.toHaveBeenCalled();
  });

  it.each<BackupRefreshReason>(['unlock', 'foreground'])(
    '%s reads the storage index, then every changed feature, then flushes the history',
    async reason => {
      const mark = server.requests.length;
      await expect(runBackupRefresh(reason)).resolves.toBe('unchanged');

      expect(server.requestsSince(mark).map(request => `${request.method} ${request.path}`)).toEqual([
        'GET /v1/storage'
      ]);
      expect(syncAccounts).toHaveBeenCalledWith(session, true);
      expect(syncContacts).toHaveBeenCalledWith(session, true);
      expect(readHistory).toHaveBeenCalledWith(session, true);
      expect(flushHistory).toHaveBeenCalledWith(session);
      // Every changed feature is applied, so the profile ETag moves and is saved.
      const etag = server.requestsSince(mark)[0]?.etag;
      expect(session.state.profileEtag).toBe(etag);
      expect(readBackupState(getActiveStorage().read('backup_state_v1'))?.profileEtag).toBe(etag);
    }
  );

  it('unlock after a 304 reads no feature, uploads the local changes and keeps the profile ETag', async () => {
    await runBackupRefresh('unlock');
    const etag = session.state.profileEtag;
    jest.mocked(syncAccounts).mockClear();
    jest.mocked(syncContacts).mockClear();
    jest.mocked(readHistory).mockClear();
    const mark = server.requests.length;

    await expect(runBackupRefresh('foreground')).resolves.toBe('unchanged');
    expect(server.requestsSince(mark).map(request => [request.path, request.ifNoneMatch, request.status])).toEqual([
      ['/v1/storage', etag, 304]
    ]);
    expect(syncAccounts).toHaveBeenCalledWith(session, false);
    expect(syncContacts).toHaveBeenCalledWith(session, false);
    expect(readHistory).not.toHaveBeenCalled();
    expect(flushHistory).toHaveBeenCalledTimes(2);
    expect(session.state.profileEtag).toBe(etag);
  });

  it('unlock reads only the feature whose ETag changed', async () => {
    server.insertEntry(session.publicKey, 'contacts', 'c'.repeat(64), { envelope: 1, kdfParams: 1, blob: 'AAAA' });
    const unchanged: ('accounts' | 'history')[] = ['accounts', 'history'];
    for (const feature of unchanged) {
      session.state.features[feature].etag = server.featureEtagOf(session.publicKey, feature);
    }
    jest.mocked(syncContacts).mockResolvedValue(true);

    await expect(runBackupRefresh('unlock')).resolves.toBe('updated');
    expect(syncAccounts).toHaveBeenCalledWith(session, false);
    expect(syncContacts).toHaveBeenCalledWith(session, true);
    expect(readHistory).not.toHaveBeenCalled();
  });

  it.each<BackupRefreshReason>(['address-book', 'contacts-changed'])(
    '%s reads and uploads the contacts only',
    async reason => {
      jest.mocked(syncContacts).mockResolvedValue(true);
      const mark = server.requests.length;
      await expect(runBackupRefresh(reason)).resolves.toBe('updated');
      expect(syncContacts).toHaveBeenCalledWith(session, true);
      expect(syncAccounts).not.toHaveBeenCalled();
      expect(readHistory).not.toHaveBeenCalled();
      expect(server.requestsSince(mark)).toHaveLength(0);
    }
  );

  it('account-renamed reads and uploads the accounts only', async () => {
    jest.mocked(syncAccounts).mockResolvedValue(true);
    const mark = server.requests.length;
    await expect(runBackupRefresh('account-renamed')).resolves.toBe('updated');
    expect(syncAccounts).toHaveBeenCalledWith(session, true);
    expect(syncContacts).not.toHaveBeenCalled();
    expect(readHistory).not.toHaveBeenCalled();
    expect(flushHistory).not.toHaveBeenCalled();
    expect(server.requestsSince(mark)).toHaveLength(0);
  });

  it('activity-open reads the history with since once, and schedules no re-read', async () => {
    jest.useFakeTimers();
    await expect(runBackupRefresh('activity-open')).resolves.toBe('unchanged');
    await jest.advanceTimersByTimeAsync(600_000);
    expect(readHistory).toHaveBeenCalledTimes(1);
    expect(readHistory).toHaveBeenCalledWith(session, true);
    expect(flushHistory).toHaveBeenCalledTimes(1);
  });

  it('transaction-completed flushes the history at once', async () => {
    jest.mocked(flushHistory).mockResolvedValueOnce(2).mockResolvedValueOnce(0);
    await expect(runBackupRefresh('transaction-completed')).resolves.toBe('updated');
    await expect(runBackupRefresh('transaction-completed')).resolves.toBe('unchanged');
    expect(readHistory).not.toHaveBeenCalled();
  });

  // The result bytes go 10 minutes after completion, also while the server cannot be reached.
  it('transaction-completed reads the final account commitments even when no session opens', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    clearBackupSession();
    server.failNext('POST', '/v1/auth/nonce', { status: 503, body: { error: 'service_unavailable', message: 'down' } });
    await expect(runBackupRefresh('transaction-completed')).resolves.toBe('failed');
    expect(recordFinalAccountCommitments).toHaveBeenCalledTimes(1);
    expect(flushHistory).not.toHaveBeenCalled();
  });

  it('reports locked for a session that closed under the refresh, and logs no failure', async () => {
    const info = jest.spyOn(console, 'info').mockImplementation(() => {});
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.mocked(syncContacts).mockRejectedValueOnce(new BackupSessionClosedError('locked'));
    await expect(runBackupRefresh('contacts-changed')).resolves.toBe('locked');
    expect(info).toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('reports failed and logs any other error', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.mocked(syncContacts).mockRejectedValueOnce(new Error('boom'));
    await expect(runBackupRefresh('address-book')).resolves.toBe('failed');
    expect(warn).toHaveBeenCalled();
  });

  it('gives the reason no session opened', async () => {
    clearBackupSession();
    setActiveVault(new FakeVault(null));
    await expect(runBackupRefresh('unlock')).resolves.toBe('no-sync-key');
    setActiveVault(null);
    await expect(runBackupRefresh('unlock')).resolves.toBe('locked');
  });
});

describe('Guardian adoption re-reads', () => {
  it('pins the delays at 10, 30 and 60 seconds', () => {
    expect(GUARDIAN_REREAD_DELAYS_MS).toEqual([10_000, 30_000, 60_000]);
  });

  it('reads again after 10, 30 and 60 s while each read finds nothing, then stops', async () => {
    jest.useFakeTimers();
    await expect(runBackupRefresh('guardian-adopt')).resolves.toBe('unchanged');
    expect(readHistory).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(9_999);
    expect(readHistory).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(readHistory).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(readHistory).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(readHistory).toHaveBeenCalledTimes(4);
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(readHistory).toHaveBeenCalledTimes(4);
  });

  it('stops once a re-read finds the peer history', async () => {
    jest.useFakeTimers();
    jest.mocked(readHistory).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await runBackupRefresh('guardian-adopt');
    await jest.advanceTimersByTimeAsync(10_000);
    expect(readHistory).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(readHistory).toHaveBeenCalledTimes(2);
  });

  it('schedules nothing when the first read finds the peer history', async () => {
    jest.useFakeTimers();
    jest.mocked(readHistory).mockResolvedValueOnce(true);
    await expect(runBackupRefresh('guardian-adopt')).resolves.toBe('updated');
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(readHistory).toHaveBeenCalledTimes(1);
  });

  // The re-read schedule stops; the backup retry takes over, so a peer's history still arrives after an outage.
  it('hands a re-read that fails to the backup retry', async () => {
    jest.useFakeTimers();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.mocked(readHistory).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('network'));
    await runBackupRefresh('guardian-adopt');
    await jest.advanceTimersByTimeAsync(10_000);
    expect(readHistory).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(30_000);
    // The retry is the unlock refresh: the storage index names a history ETag this device has not read.
    expect(syncAccounts).toHaveBeenCalledTimes(1);
    expect(readHistory).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(readHistory).toHaveBeenCalledTimes(3);
  });

  it('restarts the schedule on a new adoption and never stacks a second one', async () => {
    jest.useFakeTimers();
    await runBackupRefresh('guardian-adopt');
    await jest.advanceTimersByTimeAsync(5_000);
    await runBackupRefresh('guardian-adopt');
    expect(readHistory).toHaveBeenCalledTimes(2);

    // The first schedule's 10 s mark passes with no read: the new adoption replaced it.
    await jest.advanceTimersByTimeAsync(5_000);
    expect(readHistory).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(readHistory).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(readHistory).toHaveBeenCalledTimes(5);
  });

  it('schedules nothing for an older adoption whose read ends after a newer adoption', async () => {
    jest.useFakeTimers();
    let finishFirst: (changed: boolean) => void = () => {};
    jest.mocked(readHistory).mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          finishFirst = resolve;
        })
    );
    const older = runBackupRefresh('guardian-adopt');
    await jest.advanceTimersByTimeAsync(0);
    jest.mocked(readHistory).mockResolvedValueOnce(true);
    await expect(runBackupRefresh('guardian-adopt')).resolves.toBe('updated');
    finishFirst(false);
    await expect(older).resolves.toBe('unchanged');

    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(readHistory).toHaveBeenCalledTimes(2);
  });

  it('schedules nothing for a held read that ends after a lock', async () => {
    jest.useFakeTimers();
    let finish: (changed: boolean) => void = () => {};
    await runBackupRefresh('guardian-adopt');
    jest.mocked(readHistory).mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          finish = resolve;
        })
    );
    await jest.advanceTimersByTimeAsync(10_000);
    expect(readHistory).toHaveBeenCalledTimes(2);
    onBackupLock();
    finish(false);
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(readHistory).toHaveBeenCalledTimes(2);
  });

  it('stops the pending re-reads and drops the keys on lock', async () => {
    jest.useFakeTimers();
    await runBackupRefresh('guardian-adopt');
    onBackupLock();
    expect(isSessionLive(session)).toBe(false);
    expect(session.storageKey.every(byte => byte === 0)).toBe(true);
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(readHistory).toHaveBeenCalledTimes(1);
  });
});

describe('the retry after a failed refresh', () => {
  const accountSyncs = () => jest.mocked(syncAccounts).mock.calls.length;

  /** A contacts refresh that fails on the network. */
  async function failContactsRefresh(): Promise<void> {
    jest.mocked(syncContacts).mockRejectedValueOnce(new Error('network'));
    await expect(runBackupRefresh('contacts-changed')).resolves.toBe('failed');
  }

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('pins the floor at 30 seconds and the cap at 30 minutes', () => {
    expect(BACKUP_RETRY_FLOOR_MS).toBe(30_000);
    expect(BACKUP_RETRY_CAP_MS).toBe(1_800_000);
  });

  it('runs one unlock refresh after the floor, and stops once it goes through', async () => {
    jest.useFakeTimers();
    await failContactsRefresh();
    expect(syncAccounts).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(29_999);
    expect(syncAccounts).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(syncAccounts).toHaveBeenCalledWith(session, true);
    expect(syncContacts).toHaveBeenCalledTimes(2);
    expect(flushHistory).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(accountSyncs()).toBe(1);
  });

  it('doubles the wait after each failed retry, up to the cap', async () => {
    jest.useFakeTimers();
    jest.mocked(syncAccounts).mockRejectedValue(new Error('network'));
    await expect(runBackupRefresh('unlock')).resolves.toBe('failed');
    for (const wait of [30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000]) {
      const before = accountSyncs();
      await jest.advanceTimersByTimeAsync(wait - 1);
      expect(accountSyncs()).toBe(before);
      await jest.advanceTimersByTimeAsync(1);
      expect(accountSyncs()).toBe(before + 1);
    }
  });

  it('starts again from the floor after a refresh goes through', async () => {
    jest.useFakeTimers();
    jest.mocked(syncAccounts).mockRejectedValueOnce(new Error('network')).mockRejectedValueOnce(new Error('network'));
    await runBackupRefresh('unlock');
    await jest.advanceTimersByTimeAsync(30_000);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(accountSyncs()).toBe(3);
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(accountSyncs()).toBe(3);

    await failContactsRefresh();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(accountSyncs()).toBe(4);
  });

  it('waits at least the Retry-After of a 429', async () => {
    jest.useFakeTimers();
    server.failNext('GET', '/v1/storage', {
      status: 429,
      body: { error: 'rate_limited', message: 'slow down' },
      headers: { 'Retry-After': '90' }
    });
    await expect(runBackupRefresh('unlock')).resolves.toBe('failed');
    const mark = server.requests.length;

    await jest.advanceTimersByTimeAsync(89_999);
    expect(server.requestsSince(mark)).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(server.requestsSince(mark).map(request => `${request.method} ${request.path}`)).toEqual(['GET /v1/storage']);
  });

  it('waits at least the Retry-After of a 429 to a login', async () => {
    jest.useFakeTimers();
    clearBackupSession();
    server.failNext('POST', '/v1/auth/nonce', {
      status: 429,
      body: { error: 'rate_limited', message: 'slow down' },
      headers: { 'Retry-After': '120' }
    });
    await expect(runBackupRefresh('contacts-changed')).resolves.toBe('failed');
    const mark = server.requests.length;

    await jest.advanceTimersByTimeAsync(119_999);
    expect(server.requestsSince(mark)).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(server.requestsSince(mark)[0]?.path).toBe('/v1/auth/nonce');
  });

  it('moves a pending retry later for a Retry-After that asks for more', async () => {
    jest.useFakeTimers();
    await failContactsRefresh();
    server.failNext('GET', '/v1/storage', {
      status: 429,
      body: { error: 'rate_limited', message: 'slow down' },
      headers: { 'Retry-After': '120' }
    });
    await expect(runBackupRefresh('foreground')).resolves.toBe('failed');
    await jest.advanceTimersByTimeAsync(119_999);
    expect(accountSyncs()).toBe(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(accountSyncs()).toBe(1);
  });

  it('runs one retry at a time: an event that fails during a retry starts no second one', async () => {
    jest.useFakeTimers();
    await failContactsRefresh();
    let finish: () => void = () => {};
    jest.mocked(syncAccounts).mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          finish = () => resolve(false);
        })
    );
    await jest.advanceTimersByTimeAsync(30_000);
    expect(accountSyncs()).toBe(1);

    await failContactsRefresh();
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(accountSyncs()).toBe(1);

    finish();
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(accountSyncs()).toBe(1);
  });

  it('drops the retry on lock', async () => {
    jest.useFakeTimers();
    await failContactsRefresh();
    onBackupLock();
    const mark = server.requests.length;
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(server.requestsSince(mark)).toHaveLength(0);
    expect(syncAccounts).not.toHaveBeenCalled();
  });

  it('drops the retry on a storage wipe', async () => {
    jest.useFakeTimers();
    await failContactsRefresh();
    onBackupStorageCleared();
    const mark = server.requests.length;
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(server.requestsSince(mark)).toHaveLength(0);
    expect(syncAccounts).not.toHaveBeenCalled();
  });

  it('drops the retry when the profile is deleted', async () => {
    jest.useFakeTimers();
    await failContactsRefresh();
    await expect(deleteBackupProfile()).resolves.toBe('updated');
    const mark = server.requests.length;
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(server.requestsSince(mark)).toHaveLength(0);
    expect(syncAccounts).not.toHaveBeenCalled();
  });

  it('schedules nothing for an outcome that is not a failure', async () => {
    jest.useFakeTimers();
    jest.mocked(syncContacts).mockRejectedValueOnce(new BackupSessionClosedError('locked'));
    jest.spyOn(console, 'info').mockImplementation(() => {});
    await expect(runBackupRefresh('contacts-changed')).resolves.toBe('locked');
    await runBackupRefresh('address-book');
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(syncAccounts).not.toHaveBeenCalled();
  });
});

describe('restoreHistoryFromBackup', () => {
  it('is true only when a peer chunk was applied', async () => {
    jest.mocked(peerHistoryChunkCount).mockResolvedValueOnce(1);
    await expect(restoreHistoryFromBackup()).resolves.toBe(true);
    expect(readHistory).toHaveBeenCalledWith(session, true);

    jest.mocked(peerHistoryChunkCount).mockResolvedValueOnce(0);
    await expect(restoreHistoryFromBackup()).resolves.toBe(false);
  });

  it('is false while the backup is off or no session opens', async () => {
    jest.mocked(getBackupBaseUrl).mockReturnValueOnce(null);
    await expect(restoreHistoryFromBackup()).resolves.toBe(false);
    setActiveVault(null);
    await expect(restoreHistoryFromBackup()).resolves.toBe(false);
    expect(readHistory).not.toHaveBeenCalled();
  });

  it('never throws: a failed read is logged and gives false', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.mocked(readHistory).mockRejectedValueOnce(new Error('network'));
    await expect(restoreHistoryFromBackup()).resolves.toBe(false);
    expect(warn).toHaveBeenCalled();

    warn.mockClear();
    jest.mocked(readHistory).mockRejectedValueOnce(new BackupSessionClosedError('locked'));
    await expect(restoreHistoryFromBackup()).resolves.toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('an unlock refresh that a profile delete overtook', () => {
  it('writes no state after the delete closed its session', async () => {
    const before = readBackupState(getActiveStorage().read('backup_state_v1'))?.profileEtag ?? null;
    // The delete lands while the contacts sync runs: it closes the session and queues the state removal.
    jest.mocked(syncContacts).mockImplementationOnce(async () => {
      clearBackupSession();
      return false;
    });
    const outcome = await runBackupRefresh('unlock');
    expect(readBackupState(getActiveStorage().read('backup_state_v1'))?.profileEtag ?? null).toBe(before);
    expect(outcome).toBe('locked');
  });
});

describe('deleteBackupProfile', () => {
  it('deletes the server profile, closes the session and removes the local records', async () => {
    session.merge.contactsBase = '[]';
    await runBackupRefresh('unlock');
    expect(getActiveStorage().has('backup_state_v1')).toBe(true);
    jest.useFakeTimers();
    await runBackupRefresh('guardian-adopt');
    const reads = jest.mocked(readHistory).mock.calls.length;

    await expect(deleteBackupProfile()).resolves.toBe('updated');
    expect(server.profileOf(session.publicKey)).toBeUndefined();
    expect(isSessionLive(session)).toBe(false);
    expect(getActiveStorage().has('backup_state_v1')).toBe(false);
    expect(JSON.parse(vault.mergeRecords ?? '{}').contactsBase).toBeNull();
    // The pending Guardian re-reads stop with the profile.
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(readHistory).toHaveBeenCalledTimes(reads);
  });

  it('keeps the state of a session that opened while the delete saved its merge records', async () => {
    await runBackupRefresh('unlock');
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const save = vault.saveBackupMergeRecords.bind(vault);
    const saves = jest.spyOn(vault, 'saveBackupMergeRecords').mockImplementationOnce(async records => {
      await gate;
      return save(records);
    });
    const deleting = deleteBackupProfile();
    while (saves.mock.calls.length === 0) await new Promise(resolve => setTimeout(resolve, 0));

    // A refresh opens the replacement session for the same wallet and stores its state.
    const replacement = await getBackupSession();
    if (!('session' in replacement)) throw new Error('The replacement session should open');
    release();
    await expect(deleting).resolves.toBe('updated');
    expect(getActiveStorage().has('backup_state_v1')).toBe(true);
  });

  it('leaves the records of a wallet made during the delete alone', async () => {
    await runBackupRefresh('unlock');
    const newWallet = { v: 1, publicKey: 'new-wallet' };
    server.onRequest = request => {
      if (request.method !== 'DELETE') return;
      // The storage is wiped and a new wallet writes its own records while the delete is on the wire.
      onBackupStorageCleared();
      void getActiveStorage().set({ backup_state_v1: newWallet });
    };
    await expect(deleteBackupProfile()).resolves.toBe('locked');
    server.onRequest = null;
    expect(getActiveStorage().read('backup_state_v1')).toEqual(newWallet);
  });

  it('reports disabled, locked and failed', async () => {
    jest.mocked(getBackupBaseUrl).mockReturnValueOnce(null);
    await expect(deleteBackupProfile()).resolves.toBe('disabled');

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    server.failNext('DELETE', '/v1/profile', { status: 503, body: { error: 'service_unavailable', message: 'down' } });
    await expect(deleteBackupProfile()).resolves.toBe('failed');
    expect(warn).toHaveBeenCalled();
    expect(server.profileOf(session.publicKey)).toBeDefined();

    // The token is refused and the wallet locks before the login again.
    server.failNext('DELETE', '/v1/profile', { status: 401, body: { error: 'unauthorized', message: 'expired' } });
    server.onRequest = request => {
      if (request.method === 'DELETE') setActiveVault(null);
    };
    await expect(deleteBackupProfile()).resolves.toBe('locked');
    server.onRequest = null;

    await expect(deleteBackupProfile()).resolves.toBe('locked');
  });
});

describe('badge sync scheduling and compatibility', () => {
  it('runs badges-open immediately with read=true', async () => {
    jest.mocked(syncBadges).mockResolvedValueOnce(true);
    await expect(runBackupRefresh('badges-open')).resolves.toBe('updated');
    expect(syncBadges).toHaveBeenCalledWith(expect.any(Object), true);
  });

  it('coalesces badges-changed onto one 15-45s jitter timer and cancels on lock, wipe, and delete', async () => {
    jest.useFakeTimers();
    await expect(runBackupRefresh('badges-changed')).resolves.toBe('unchanged');
    await expect(runBackupRefresh('badges-changed')).resolves.toBe('unchanged');
    expect(syncBadges).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(BADGE_SYNC_JITTER_MIN_MS - 1);
    expect(syncBadges).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(BADGE_SYNC_JITTER_MAX_MS - BADGE_SYNC_JITTER_MIN_MS + 1);
    expect(syncBadges).toHaveBeenCalledTimes(1);
    expect(syncBadges).toHaveBeenCalledWith(expect.any(Object), true);

    // Cancelled on lock
    jest.mocked(syncBadges).mockClear();
    await runBackupRefresh('badges-changed');
    onBackupLock();
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(BADGE_SYNC_JITTER_MAX_MS);
    expect(syncBadges).not.toHaveBeenCalled();

    // Cancelled on storage wipe without explicit lock
    setActiveVault(vault);
    await runBackupRefresh('badges-changed');
    onBackupStorageCleared();
    await jest.advanceTimersByTimeAsync(BADGE_SYNC_JITTER_MAX_MS);
    expect(syncBadges).not.toHaveBeenCalled();

    // Cancelled on deleteBackupProfile
    onBackupStorageCleared();
    vault = new FakeVault(PHRASE_A);
    setActiveVault(vault);
    setActiveStorage(new MemoryStorage());
    await runBackupRefresh('badges-changed');
    await expect(deleteBackupProfile()).resolves.toBe('updated');
    await jest.advanceTimersByTimeAsync(BADGE_SYNC_JITTER_MAX_MS);
    expect(syncBadges).not.toHaveBeenCalled();
  });

  it('skips badges during unlock refresh when the server omits features.badges', async () => {
    server.omitBadgesFeature = true;
    await expect(runBackupRefresh('unlock')).resolves.toBe('unchanged');
    expect(syncAccounts).toHaveBeenCalledTimes(1);
    expect(syncContacts).toHaveBeenCalledTimes(1);
    expect(syncBadges).not.toHaveBeenCalled();
  });

  it('cancels a pending badges-changed timer on unlock and badges-open', async () => {
    jest.useFakeTimers();
    await runBackupRefresh('badges-changed');
    await runBackupRefresh('badges-open');
    expect(syncBadges).toHaveBeenCalledTimes(1);

    jest.mocked(syncBadges).mockClear();
    await jest.advanceTimersByTimeAsync(BADGE_SYNC_JITTER_MAX_MS);
    expect(syncBadges).not.toHaveBeenCalled();

    await runBackupRefresh('badges-changed');
    await runBackupRefresh('unlock');
    expect(syncBadges).toHaveBeenCalledTimes(1);

    jest.mocked(syncBadges).mockClear();
    await jest.advanceTimersByTimeAsync(BADGE_SYNC_JITTER_MAX_MS);
    expect(syncBadges).not.toHaveBeenCalled();
  });

  it('does not allow an in-flight badges-changed to re-arm the sync timer after deleteBackupProfile', async () => {
    jest.useFakeTimers();
    const snapshot: BridgeConfigSnapshot = {
      network: 'testnet',
      status: 'ready',
      config: null,
      derived: null,
      lastFetch: null
    };
    let releaseConfigCheck: () => void = () => {};
    const configPending = new Promise<BridgeConfigSnapshot>(resolve => {
      releaseConfigCheck = () => resolve(snapshot);
    });
    jest.mocked(initBridgeConfig).mockImplementationOnce(() => configPending);

    const inFlight = runBackupRefresh('badges-changed');
    await expect(deleteBackupProfile()).resolves.toBe('updated');
    releaseConfigCheck();
    await expect(inFlight).resolves.toBe('unchanged');

    // A caller that captured a pre-await token before deleteBackupProfile also does not re-arm the timer.
    const staleToken = captureBadgeSyncToken();
    await expect(deleteBackupProfile()).resolves.toBe('updated');
    await expect(runBackupRefresh('badges-changed', staleToken)).resolves.toBe('unchanged');

    await jest.advanceTimersByTimeAsync(BADGE_SYNC_JITTER_MAX_MS);
    expect(syncBadges).not.toHaveBeenCalled();
  });

  it('replaces a stale-epoch badge sync timer when badges-changed runs after onBackupStorageCleared', async () => {
    jest.useFakeTimers();
    await runBackupRefresh('badges-changed');
    onBackupStorageCleared();
    setActiveVault(new FakeVault(PHRASE_A));
    setActiveStorage(new MemoryStorage());

    await runBackupRefresh('badges-changed');
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(BADGE_SYNC_JITTER_MAX_MS);
    expect(jest.getTimerCount()).toBe(0);
    expect(syncBadges).toHaveBeenCalledTimes(1);
    expect(syncBadges).toHaveBeenCalledWith(expect.any(Object), true);
  });

  it('keeps pre-captured BadgeSyncToken valid across concurrent badges-open and unlock refreshes while lock invalidates it', async () => {
    jest.useFakeTimers();

    const beforeBadgesOpen = captureBadgeSyncToken();
    await runBackupRefresh('badges-open');
    expect(syncBadges).toHaveBeenCalledTimes(1);
    jest.mocked(syncBadges).mockClear();

    await expect(runBackupRefresh('badges-changed', beforeBadgesOpen)).resolves.toBe('unchanged');
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(BADGE_SYNC_JITTER_MAX_MS);
    expect(syncBadges).toHaveBeenCalledTimes(1);
    expect(syncBadges).toHaveBeenCalledWith(expect.any(Object), true);

    jest.mocked(syncBadges).mockClear();
    const beforeUnlock = captureBadgeSyncToken();
    await runBackupRefresh('unlock');
    expect(syncBadges).toHaveBeenCalledTimes(1);
    jest.mocked(syncBadges).mockClear();

    await expect(runBackupRefresh('badges-changed', beforeUnlock)).resolves.toBe('unchanged');
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(BADGE_SYNC_JITTER_MAX_MS);
    expect(syncBadges).toHaveBeenCalledTimes(1);
    expect(syncBadges).toHaveBeenCalledWith(expect.any(Object), true);

    jest.mocked(syncBadges).mockClear();
    const beforeLock = captureBadgeSyncToken();
    onBackupLock();
    await expect(runBackupRefresh('badges-changed', beforeLock)).resolves.toBe('unchanged');
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(BADGE_SYNC_JITTER_MAX_MS);
    expect(syncBadges).not.toHaveBeenCalled();
  });
});
