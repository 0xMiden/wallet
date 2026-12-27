import type * as AssetsModule from 'lib/miden/front/assets';

import type * as StorageModule from './storage';
import type { AssetMetadata } from './types';

const METADATA_KEY = 'tokens_base_metadata';
const SCHEMA_KEY = 'tokens_base_metadata_schema';

// Each test loads a fresh module, because the module keeps the result of the check for the realm.
function loadStorageModule(): typeof StorageModule {
  let loaded: typeof StorageModule | undefined;
  jest.isolateModules(() => {
    loaded = jest.requireActual<typeof StorageModule>('./storage');
  });
  if (!loaded) throw new Error('storage module did not load');
  return loaded;
}

type MemoryItems = { metadata: Record<string, AssetMetadata> | null; schema: number | null };

function memoryStorage(metadata: Record<string, AssetMetadata> | null, schema: number | null = null) {
  const items: MemoryItems = { metadata, schema };
  const read = jest.fn(async (key: string): Promise<number | null> => {
    switch (key) {
      case SCHEMA_KEY:
        return items.schema;
      default:
        return null;
    }
  });
  const write = jest.fn(async (key: string, value: Record<string, AssetMetadata> | number) => {
    switch (key) {
      case METADATA_KEY:
        if (typeof value === 'object') items.metadata = value;
        break;
      case SCHEMA_KEY:
        if (typeof value === 'number') items.schema = value;
        break;
    }
  });
  const readMetadata = async () => (items.metadata ? { ...items.metadata } : null);
  const writeMetadata = async (next: Record<string, AssetMetadata>) => {
    items.metadata = next;
  };
  return { items, read, write, readMetadata, writeMetadata };
}

// A record of schema 1: the name is a copy of the symbol, plus fields nothing reads now.
const oldShapeRecord = {
  decimals: 6,
  symbol: 'TOK',
  name: 'TOK',
  shouldPreferSymbol: true,
  thumbnailUri: '/misc/token-logos/default.svg'
};

describe('ensureTokensMetadataSchema', () => {
  it('clears an old-shape cache and writes the current schema version', async () => {
    const { ensureTokensMetadataSchema, TOKENS_METADATA_SCHEMA_VERSION } = loadStorageModule();
    const storage = memoryStorage({ 'faucet-1': oldShapeRecord });

    await ensureTokensMetadataSchema(storage.read, storage.write);

    expect(storage.read).toHaveBeenCalledWith(SCHEMA_KEY);
    expect(storage.items.metadata).toEqual({});
    expect(storage.items.schema).toBe(TOKENS_METADATA_SCHEMA_VERSION);
    expect(TOKENS_METADATA_SCHEMA_VERSION).toBe(2);
  });

  it('clears the cache only one time', async () => {
    const { ensureTokensMetadataSchema, updateTokensBaseMetadata } = loadStorageModule();
    const storage = memoryStorage({ 'faucet-1': oldShapeRecord });

    await ensureTokensMetadataSchema(storage.read, storage.write);
    const fresh = { decimals: 6, symbol: 'TOK', name: 'Token', description: 'A token' };
    await updateTokensBaseMetadata({ 'faucet-1': fresh }, storage.readMetadata, storage.writeMetadata);
    await ensureTokensMetadataSchema(storage.read, storage.write);
    await ensureTokensMetadataSchema(storage.read, storage.write);

    expect(storage.items.metadata).toEqual({ 'faucet-1': fresh });
    // One read of the marker and two writes (the clear and the marker), then nothing.
    expect(storage.read).toHaveBeenCalledTimes(1);
    expect(storage.write).toHaveBeenCalledTimes(2);
  });

  it('shares one check between concurrent callers', async () => {
    const { ensureTokensMetadataSchema } = loadStorageModule();
    const storage = memoryStorage({ 'faucet-1': oldShapeRecord });

    await Promise.all([
      ensureTokensMetadataSchema(storage.read, storage.write),
      ensureTokensMetadataSchema(storage.read, storage.write)
    ]);

    expect(storage.read).toHaveBeenCalledTimes(1);
    expect(storage.write).toHaveBeenCalledWith(METADATA_KEY, {});
    expect(storage.write).toHaveBeenCalledTimes(2);
  });

  it('leaves a current-schema cache alone', async () => {
    const { ensureTokensMetadataSchema, TOKENS_METADATA_SCHEMA_VERSION } = loadStorageModule();
    const current = { 'faucet-1': { decimals: 6, symbol: 'TOK', name: 'Token' } };
    const storage = memoryStorage(current, TOKENS_METADATA_SCHEMA_VERSION);

    await ensureTokensMetadataSchema(storage.read, storage.write);

    expect(storage.write).not.toHaveBeenCalled();
    expect(storage.items.metadata).toBe(current);
  });

  it('leaves a cache from a newer schema alone', async () => {
    const { ensureTokensMetadataSchema, TOKENS_METADATA_SCHEMA_VERSION } = loadStorageModule();
    const storage = memoryStorage({}, TOKENS_METADATA_SCHEMA_VERSION + 1);

    await ensureTokensMetadataSchema(storage.read, storage.write);

    expect(storage.write).not.toHaveBeenCalled();
  });

  it('clears the cache when the marker holds an older version', async () => {
    const { ensureTokensMetadataSchema, TOKENS_METADATA_SCHEMA_VERSION } = loadStorageModule();
    const storage = memoryStorage({ 'faucet-1': oldShapeRecord }, 1);

    await ensureTokensMetadataSchema(storage.read, storage.write);

    expect(storage.items.metadata).toEqual({});
    expect(storage.items.schema).toBe(TOKENS_METADATA_SCHEMA_VERSION);
  });

  it('tries again after a failed check', async () => {
    const { ensureTokensMetadataSchema, TOKENS_METADATA_SCHEMA_VERSION } = loadStorageModule();
    const storage = memoryStorage({ 'faucet-1': oldShapeRecord });
    storage.read.mockRejectedValueOnce(new Error('storage unavailable'));

    await expect(ensureTokensMetadataSchema(storage.read, storage.write)).rejects.toThrow('storage unavailable');
    expect(storage.items.metadata).toEqual({ 'faucet-1': oldShapeRecord });

    await ensureTokensMetadataSchema(storage.read, storage.write);

    expect(storage.items.metadata).toEqual({});
    expect(storage.items.schema).toBe(TOKENS_METADATA_SCHEMA_VERSION);
  });

  it('runs before a merge that was queued after it', async () => {
    const { ensureTokensMetadataSchema, updateTokensBaseMetadata } = loadStorageModule();
    const storage = memoryStorage({ 'faucet-1': oldShapeRecord });
    const fresh = { decimals: 8, symbol: 'NEW', name: 'New Token' };

    const check = ensureTokensMetadataSchema(storage.read, storage.write);
    const merge = updateTokensBaseMetadata({ 'faucet-2': fresh }, storage.readMetadata, storage.writeMetadata);
    await Promise.all([check, merge]);

    // The old record is gone. The merge read the cache after the clear.
    expect(storage.items.metadata).toEqual({ 'faucet-2': fresh });
  });

  it('skips queued metadata writes when shouldProceed turns false before or during readMetadata', async () => {
    const { updateTokensBaseMetadata } = loadStorageModule();
    const storage = memoryStorage({ 'faucet-1': oldShapeRecord });
    const fresh = { decimals: 8, symbol: 'NEW', name: 'New Token' };

    let releaseBlocker!: () => void;
    const blocker = updateTokensBaseMetadata(
      { 'faucet-0': fresh },
      () => new Promise(resolve => (releaseBlocker = () => resolve(null))),
      storage.writeMetadata
    );
    let proceedQueued = true;
    const readQueued = jest.fn(storage.readMetadata);
    const queued = updateTokensBaseMetadata(
      { 'faucet-2': fresh },
      readQueued,
      storage.writeMetadata,
      () => proceedQueued
    );
    proceedQueued = false;
    releaseBlocker();
    await Promise.all([blocker, queued]);
    expect(readQueued).not.toHaveBeenCalled();
    expect(storage.items.metadata).toEqual({ 'faucet-0': fresh });

    let proceedDuringRead = true;
    const writeAfterRead = jest.fn(storage.writeMetadata);
    await updateTokensBaseMetadata(
      { 'faucet-3': fresh },
      async () => {
        proceedDuringRead = false;
        return storage.items.metadata;
      },
      writeAfterRead,
      () => proceedDuringRead
    );
    expect(writeAfterRead).not.toHaveBeenCalled();
    expect(storage.items.metadata).toEqual({ 'faucet-0': fresh });
  });

  it('aborts ensureTokensMetadataSchema without caching when all waiters become false, and completes if another waiter is live', async () => {
    const { ensureTokensMetadataSchema, TOKENS_METADATA_SCHEMA_VERSION } = loadStorageModule();
    const storage = memoryStorage({ 'faucet-1': oldShapeRecord });
    let proceed = true;
    storage.read.mockImplementationOnce(async () => {
      proceed = false;
      return null;
    });

    await ensureTokensMetadataSchema(storage.read, storage.write, () => proceed);
    expect(storage.write).not.toHaveBeenCalled();
    expect(storage.items.metadata).toEqual({ 'faucet-1': oldShapeRecord });

    // A later live caller must still run and clear the old-shape cache.
    await ensureTokensMetadataSchema(storage.read, storage.write, () => true);
    expect(storage.items.metadata).toEqual({});
    expect(storage.items.schema).toBe(TOKENS_METADATA_SCHEMA_VERSION);

    // Concurrent live waiter keeps the shared check running even if the first waiter aborts.
    const sharedStorage = memoryStorage({ 'faucet-1': oldShapeRecord });
    let firstProceed = true;
    const sharedModule = loadStorageModule();
    let releaseRead!: () => void;
    sharedStorage.read.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseRead = () => resolve(null);
        })
    );
    const first = sharedModule.ensureTokensMetadataSchema(sharedStorage.read, sharedStorage.write, () => firstProceed);
    const second = sharedModule.ensureTokensMetadataSchema(sharedStorage.read, sharedStorage.write, () => true);
    firstProceed = false;
    releaseRead();
    await Promise.all([first, second]);
    expect(sharedStorage.items.metadata).toEqual({});
    expect(sharedStorage.items.schema).toBe(TOKENS_METADATA_SCHEMA_VERSION);
  });

  it('clears schemaCheck synchronously on abort so a same-microtask live caller runs a fresh check', async () => {
    const { ensureTokensMetadataSchema, TOKENS_METADATA_SCHEMA_VERSION } = loadStorageModule();
    const storage = memoryStorage({ 'faucet-1': oldShapeRecord });
    let resolveRead!: (value: number | null) => void;
    const readDeferred = new Promise<number | null>(resolve => {
      resolveRead = resolve;
    });
    storage.read.mockReturnValueOnce(readDeferred);
    let firstProceed = true;
    const first = ensureTokensMetadataSchema(storage.read, storage.write, () => firstProceed);
    firstProceed = false;
    let second!: Promise<void>;
    const joinedOnAbortTurn = readDeferred.then(() => {
      // Fires in the same microtask turn as p-queue resumes from the aborted read, before first's .then runs.
      second = ensureTokensMetadataSchema(storage.read, storage.write, () => true);
    });
    resolveRead(null);
    await joinedOnAbortTurn;
    await Promise.all([first, second]);
    expect(storage.items.metadata).toEqual({});
    expect(storage.items.schema).toBe(TOKENS_METADATA_SCHEMA_VERSION);
  });

  it('aborts ensureTokensMetadataSchema before read when guard turns false while queued', async () => {
    const { ensureTokensMetadataSchema, updateTokensBaseMetadata, TOKENS_METADATA_SCHEMA_VERSION } =
      loadStorageModule();
    const storage = memoryStorage({ 'faucet-1': oldShapeRecord });
    let releaseBlocker!: () => void;
    const blocker = updateTokensBaseMetadata(
      { 'faucet-0': { decimals: 6, symbol: 'B', name: 'Blocker' } },
      () => new Promise(resolve => (releaseBlocker = () => resolve(null))),
      storage.writeMetadata
    );
    let proceed = true;
    const readSpy = jest.fn(storage.read);
    const aborted = ensureTokensMetadataSchema(readSpy, storage.write, () => proceed);
    proceed = false;
    releaseBlocker();
    await Promise.all([blocker, aborted]);
    expect(readSpy).not.toHaveBeenCalled();

    // Subsequent live call must still clear the old-shape cache.
    await ensureTokensMetadataSchema(readSpy, storage.write, () => true);
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(storage.items.metadata).toEqual({});
    expect(storage.items.schema).toBe(TOKENS_METADATA_SCHEMA_VERSION);
  });
});

describe('a queue job whose storage reply does not come in time (#2518)', () => {
  const fresh = { decimals: 8, symbol: 'NEW', name: 'New Token' };

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('releases the queue, and its late reply does not write over a later job', async () => {
    const { updateTokensBaseMetadata, METADATA_QUEUE_JOB_TIMEOUT_MS } = loadStorageModule();
    const storage = memoryStorage({});
    let replyLate!: () => void;
    const slow = updateTokensBaseMetadata(
      { 'faucet-1': fresh },
      () => new Promise(resolve => (replyLate = () => resolve({}))),
      storage.writeMetadata
    ).catch((error: unknown) => error);
    const later = updateTokensBaseMetadata({ 'faucet-2': fresh }, storage.readMetadata, storage.writeMetadata);

    await jest.advanceTimersByTimeAsync(METADATA_QUEUE_JOB_TIMEOUT_MS);
    expect(await slow).toMatchObject({ name: 'StorageTimeoutError' });
    await later;
    replyLate();
    await jest.advanceTimersByTimeAsync(0);

    expect(storage.items.metadata).toEqual({ 'faucet-2': fresh });
  });

  it('runs the schema check again, and the late check does not clear the new cache', async () => {
    const { ensureTokensMetadataSchema, updateTokensBaseMetadata, METADATA_QUEUE_JOB_TIMEOUT_MS } = loadStorageModule();
    const storage = memoryStorage({ 'faucet-1': oldShapeRecord });
    let replyLate!: () => void;
    storage.read.mockImplementationOnce(() => new Promise(resolve => (replyLate = () => resolve(null))));
    const slow = ensureTokensMetadataSchema(storage.read, storage.write).catch((error: unknown) => error);

    await jest.advanceTimersByTimeAsync(METADATA_QUEUE_JOB_TIMEOUT_MS);
    expect(await slow).toMatchObject({ name: 'StorageTimeoutError' });
    await ensureTokensMetadataSchema(storage.read, storage.write);
    await updateTokensBaseMetadata({ 'faucet-2': fresh }, storage.readMetadata, storage.writeMetadata);
    replyLate();
    await jest.advanceTimersByTimeAsync(0);

    expect(storage.items.metadata).toEqual({ 'faucet-2': fresh });
  });

  it('does not write the schema marker when waiter guards turn false during the clear write', async () => {
    const { ensureTokensMetadataSchema, TOKENS_METADATA_SCHEMA_VERSION } = loadStorageModule();
    const storage = memoryStorage({ 'faucet-1': oldShapeRecord });
    let releaseClear!: () => void;
    let proceed = true;
    storage.write.mockImplementationOnce(async (key, value) => {
      if (key === METADATA_KEY && typeof value === 'object') storage.items.metadata = value;
      await new Promise<void>(resolve => (releaseClear = resolve));
    });

    const aborted = ensureTokensMetadataSchema(storage.read, storage.write, () => proceed);
    await jest.advanceTimersByTimeAsync(0);
    proceed = false;
    releaseClear();
    await aborted;

    expect(storage.write).not.toHaveBeenCalledWith(SCHEMA_KEY, TOKENS_METADATA_SCHEMA_VERSION);
    await ensureTokensMetadataSchema(storage.read, storage.write, () => true);
    expect(storage.items.metadata).toEqual({});
    expect(storage.items.schema).toBe(TOKENS_METADATA_SCHEMA_VERSION);
  });

  it('does not write the schema marker when the clear write settles after timeout', async () => {
    const { ensureTokensMetadataSchema, METADATA_QUEUE_JOB_TIMEOUT_MS, TOKENS_METADATA_SCHEMA_VERSION } =
      loadStorageModule();
    const storage = memoryStorage({ 'faucet-1': oldShapeRecord });
    let releaseClear!: () => void;
    storage.write.mockImplementationOnce(async (key, value) => {
      if (key === METADATA_KEY && typeof value === 'object') storage.items.metadata = value;
      await new Promise<void>(resolve => (releaseClear = resolve));
    });

    const slow = ensureTokensMetadataSchema(storage.read, storage.write).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(METADATA_QUEUE_JOB_TIMEOUT_MS);
    expect(await slow).toMatchObject({ name: 'StorageTimeoutError' });
    releaseClear();
    await jest.advanceTimersByTimeAsync(0);

    expect(storage.write).not.toHaveBeenCalledWith(SCHEMA_KEY, TOKENS_METADATA_SCHEMA_VERSION);
    expect(storage.items.schema).toBeNull();
    await ensureTokensMetadataSchema(storage.read, storage.write);
    expect(storage.items.metadata).toEqual({});
    expect(storage.items.schema).toBe(TOKENS_METADATA_SCHEMA_VERSION);
  });
});

describe('the cache key', () => {
  it('is the constant front/assets exports, so the schema check clears the key its readers read', async () => {
    // A stand-in value for this module's constant. An importer with its own literal keeps the real value.
    const standIn = 'tokens_base_metadata_stand_in';
    let exported: string | undefined;
    let cleared: string | undefined;
    jest.isolateModules(() => {
      jest.doMock('./storage', () => ({
        ...jest.requireActual<typeof StorageModule>('./storage'),
        TOKENS_BASE_METADATA_STORAGE_KEY: standIn
      }));
      exported = jest.requireActual<typeof AssetsModule>('lib/miden/front/assets').ALL_TOKENS_BASE_METADATA_STORAGE_KEY;
    });
    const storage = memoryStorage({ 'faucet-1': oldShapeRecord });
    const { ensureTokensMetadataSchema, TOKENS_BASE_METADATA_STORAGE_KEY } = loadStorageModule();
    await ensureTokensMetadataSchema(storage.read, async (key, value) => {
      if (typeof value === 'object') cleared = key;
      await storage.write(key, value);
    });

    expect(exported).toBe(standIn);
    expect(cleared).toBe(TOKENS_BASE_METADATA_STORAGE_KEY);
  });
});
