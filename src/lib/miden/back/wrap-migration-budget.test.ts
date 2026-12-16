import {
  hasWrapMigrationBudget,
  refundWrapMigrationAttempt,
  spendWrapMigrationAttempt,
  WRAP_MIGRATION_ATTEMPT_LIMIT
} from './wrap-migration-budget';

const STORAGE_KEY = 'wrap_migration_budget_v1';

const mockStore = new Map<string, object>();
const mockGetPlain = jest.fn(async (key: string) => mockStore.get(key));
const mockSavePlain = jest.fn(async (key: string, value: object) => {
  mockStore.set(key, value);
});

jest.mock('lib/miden/back/safe-storage', () => ({
  getPlain: (key: string) => mockGetPlain(key),
  savePlain: (key: string, value: object) => mockSavePlain(key, value)
}));

const spendAll = async (kind: 'vaultKey' | 'hotKeys') => {
  for (let attempt = 0; attempt < WRAP_MIGRATION_ATTEMPT_LIMIT; attempt++) {
    expect(await spendWrapMigrationAttempt(kind)).toBe(true);
  }
};

describe('wrap migration budget', () => {
  const versionBefore = process.env.VERSION;

  beforeEach(() => {
    mockStore.clear();
    mockGetPlain.mockClear();
    mockSavePlain.mockClear();
    process.env.VERSION = '1.19.2';
  });

  afterAll(() => {
    process.env.VERSION = versionBefore;
  });

  it('gives exactly the limit of attempts to one app version', async () => {
    await spendAll('vaultKey');

    expect(await spendWrapMigrationAttempt('vaultKey')).toBe(false);
    expect(await hasWrapMigrationBudget('vaultKey')).toBe(false);
    expect(mockStore.get(STORAGE_KEY)).toEqual({
      version: '1.19.2',
      vaultKey: WRAP_MIGRATION_ATTEMPT_LIMIT,
      hotKeys: 0
    });
  });

  it('counts each kind on its own', async () => {
    await spendAll('hotKeys');

    expect(await hasWrapMigrationBudget('hotKeys')).toBe(false);
    expect(await hasWrapMigrationBudget('vaultKey')).toBe(true);
    expect(await spendWrapMigrationAttempt('vaultKey')).toBe(true);
  });

  it('starts a new budget for a new app version', async () => {
    await spendAll('vaultKey');
    await spendAll('hotKeys');

    process.env.VERSION = '1.19.3';

    expect(await hasWrapMigrationBudget('vaultKey')).toBe(true);
    expect(await spendWrapMigrationAttempt('hotKeys')).toBe(true);
    expect(mockStore.get(STORAGE_KEY)).toEqual({ version: '1.19.3', vaultKey: 0, hotKeys: 1 });
  });

  it('gives back an attempt that did not run, and never goes below zero', async () => {
    await spendAll('vaultKey');

    await refundWrapMigrationAttempt('vaultKey');
    expect(await hasWrapMigrationBudget('vaultKey')).toBe(true);

    mockStore.clear();
    mockSavePlain.mockClear();
    await refundWrapMigrationAttempt('vaultKey');
    expect(mockSavePlain).not.toHaveBeenCalled();
  });

  it('gives no attempt when the storage cannot record it', async () => {
    mockSavePlain.mockRejectedValueOnce(new Error('quota'));

    expect(await spendWrapMigrationAttempt('vaultKey')).toBe(false);
  });

  it('reports no budget when the storage cannot be read, and never rejects', async () => {
    mockGetPlain.mockRejectedValue(new Error('storage is down'));

    expect(await hasWrapMigrationBudget('hotKeys')).toBe(false);
    expect(await spendWrapMigrationAttempt('hotKeys')).toBe(false);
    await expect(refundWrapMigrationAttempt('hotKeys')).resolves.toBeUndefined();

    mockGetPlain.mockImplementation(async (key: string) => mockStore.get(key));
  });

  it('reads a stored count that is not a positive integer as zero', async () => {
    mockStore.set(STORAGE_KEY, { version: '1.19.2', vaultKey: -3, hotKeys: 'many' });

    expect(await hasWrapMigrationBudget('vaultKey')).toBe(true);
    expect(await spendWrapMigrationAttempt('hotKeys')).toBe(true);
    expect(mockStore.get(STORAGE_KEY)).toEqual({ version: '1.19.2', vaultKey: 0, hotKeys: 1 });
  });

  it('lets only one of two concurrent spends take the last attempt', async () => {
    for (let attempt = 0; attempt < WRAP_MIGRATION_ATTEMPT_LIMIT - 1; attempt++) {
      expect(await spendWrapMigrationAttempt('vaultKey')).toBe(true);
    }

    const results = await Promise.all([spendWrapMigrationAttempt('vaultKey'), spendWrapMigrationAttempt('vaultKey')]);

    expect(results).toEqual([true, false]);
    expect(mockStore.get(STORAGE_KEY)).toMatchObject({ vaultKey: WRAP_MIGRATION_ATTEMPT_LIMIT });
  });

  it('answers a read that starts during a spend with the count after that spend', async () => {
    for (let attempt = 0; attempt < WRAP_MIGRATION_ATTEMPT_LIMIT - 1; attempt++) {
      expect(await spendWrapMigrationAttempt('vaultKey')).toBe(true);
    }

    const results = await Promise.all([spendWrapMigrationAttempt('vaultKey'), hasWrapMigrationBudget('vaultKey')]);

    expect(results).toEqual([true, false]);
  });

  it('keeps both updates of a spend and a refund of different kinds that run together', async () => {
    expect(await spendWrapMigrationAttempt('vaultKey')).toBe(true);
    expect(await spendWrapMigrationAttempt('vaultKey')).toBe(true);

    await Promise.all([spendWrapMigrationAttempt('hotKeys'), refundWrapMigrationAttempt('vaultKey')]);

    expect(mockStore.get(STORAGE_KEY)).toMatchObject({ vaultKey: 1, hotKeys: 1 });
  });

  it('keeps answering after a storage failure in an earlier update', async () => {
    mockSavePlain.mockRejectedValueOnce(new Error('write failed'));

    const results = await Promise.all([spendWrapMigrationAttempt('hotKeys'), spendWrapMigrationAttempt('hotKeys')]);

    expect(results).toEqual([false, true]);
    expect(mockStore.get(STORAGE_KEY)).toMatchObject({ hotKeys: 1 });
  });
});
