import { webcrypto } from 'node:crypto';

import { readSubmitGateRecordFailureReason } from 'lib/telemetry/offscreen-guardian-diagnostics';

import {
  DEFAULT_JOURNAL_MAX_BYTES,
  EXTENSION_JOURNAL_MAX_BYTES,
  recoverySnapshotByteLength,
  recoverySnapshotByteLengthUpperBound,
  StorageJournal
} from './storage-journal';
import { importVaultKey } from '../passworder';
import { markWalletStorageUnavailable, WalletStorageUnavailableError } from '../storage-health';

const mockValues: Record<string, unknown> = {};
const mockGet = jest.fn(async (keys: string[]) =>
  Object.fromEntries(keys.filter(key => key in mockValues).map(key => [key, mockValues[key]]))
);
const mockSet = jest.fn(async (entries: Record<string, unknown>) => Object.assign(mockValues, entries));
const mockInStorageTurn = jest.fn((_name: string, run: () => Promise<unknown>) => run());
const mockGetEffectiveNetworkName = jest.fn(() => mockNetwork);
const mockEncryptBytes = jest.fn((...args: Parameters<typeof import('../passworder').encryptBytes>) =>
  jest.requireActual<typeof import('../passworder')>('../passworder').encryptBytes(...args)
);
let mockNetwork = 'mainnet';
let mockIsExtension = false;

jest.mock('lib/platform', () => ({
  isExtension: () => mockIsExtension
}));
jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: (keys: string[]) => mockGet(keys),
    set: (entries: Record<string, unknown>) => mockSet(entries)
  })
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveNetworkName: () => mockGetEffectiveNetworkName()
}));
jest.mock('../front/storage', () => ({
  inStorageTurn: (name: string, run: () => Promise<unknown>) => mockInStorageTurn(name, run)
}));
jest.mock('../passworder', () => ({
  ...jest.requireActual('../passworder'),
  encryptBytes: (...args: Parameters<typeof import('../passworder').encryptBytes>) => mockEncryptBytes(...args)
}));
jest.mock('../storage-health', () => ({
  ...jest.requireActual('../storage-health'),
  markWalletStorageUnavailable: jest.fn(async () => {})
}));

const noop = () => {};
let journal: StorageJournal;
let cryptoDescriptor: PropertyDescriptor | undefined;

beforeAll(() => {
  cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
});

afterAll(() => {
  if (cryptoDescriptor) Object.defineProperty(globalThis, 'crypto', cryptoDescriptor);
});

beforeEach(async () => {
  for (const key of Object.keys(mockValues)) delete mockValues[key];
  mockNetwork = 'mainnet';
  mockIsExtension = false;
  jest.clearAllMocks();
  journal = new StorageJournal(await importVaultKey(new Uint8Array(32)));
});

it('retains account and note recovery data encrypted outside IndexedDB', async () => {
  await journal.retain(data => ({ ...data, notes: ['private-note-material'] }), noop);
  await journal.retain(data => ({ ...data, accounts: [{ id: 'wallet-id', state: 'account-state' }] }), noop);

  expect(await journal.read()).toMatchObject({
    accounts: [{ id: 'wallet-id', state: 'account-state' }],
    notes: ['private-note-material']
  });
  expect(JSON.stringify(mockValues)).not.toMatch(/private-note-material|account-state|wallet-id/);
});

it('refuses a failed save and preserves the last verified generation', async () => {
  await journal.retain(data => ({ ...data, notes: ['first'] }), noop);
  mockSet.mockImplementationOnce(async entries => {
    for (const key of Object.keys(entries)) mockValues[key] = { dt: 'truncated' };
    throw new DOMException('No space left', 'QuotaExceededError');
  });

  const writeErr = await journal.retain(data => ({ ...data, notes: ['second'] }), noop).catch((err: unknown) => err);
  expect(writeErr).toBeInstanceOf(Error);
  expect((writeErr as Error).message).toBe('No space left');
  expect(readSubmitGateRecordFailureReason(writeErr)).toBe('retain_storage_write');

  expect(await journal.read()).toMatchObject({ generation: 1, notes: ['first'] });
  expect(markWalletStorageUnavailable).toHaveBeenCalledTimes(1);
  expect(markWalletStorageUnavailable).toHaveBeenCalledWith('journal_write_failed', expect.any(Error));
});

it('does not misreport a change callback error as journal_write_failed', async () => {
  const callbackErr = new Error('dexie read failed');
  await expect(
    journal.retain(() => {
      throw callbackErr;
    }, noop)
  ).rejects.toBe(callbackErr);

  expect(readSubmitGateRecordFailureReason(callbackErr)).toBe('record_failed');
  expect(markWalletStorageUnavailable).not.toHaveBeenCalled();
});

it.each(['wallet lock', 'RPC change'])('keeps healthy storage on %s during head readback', async transition => {
  await journal.retain(data => ({ ...data, notes: ['first'] }), noop);
  const staleSession = new WalletStorageUnavailableError();
  let unlocked = true;
  mockSet.mockImplementationOnce(async entries => Object.assign(mockValues, entries));
  mockSet.mockImplementationOnce(async entries => {
    if (transition === 'wallet lock') unlocked = false;
    else mockNetwork = 'testnet';
    return Object.assign(mockValues, entries);
  });

  await expect(
    journal.retain(
      data => ({ ...data, notes: ['second'] }),
      () => {
        if (!unlocked || mockNetwork !== 'mainnet') throw staleSession;
      }
    )
  ).rejects.toBe(staleSession);

  mockNetwork = 'mainnet';
  expect(readSubmitGateRecordFailureReason(staleSession)).toBe('record_failed');
  await expect(journal.read()).resolves.toMatchObject({ generation: 2, notes: ['second'] });
  expect(markWalletStorageUnavailable).not.toHaveBeenCalled();
});

it('acknowledges 257 compact retained notes while the snapshot fits the byte budget', async () => {
  const notes = Array.from({ length: 257 }, (_, index) => `note-${index}`);

  await expect(journal.retain(data => ({ ...data, notes }), noop)).resolves.toBeUndefined();
  expect(await journal.read()).toMatchObject({ generation: 1, notes });
  expect(markWalletStorageUnavailable).not.toHaveBeenCalled();
});

it('does not acknowledge an oversized journal or evict the previous notes', async () => {
  await journal.retain(data => ({ ...data, notes: ['first'] }), noop);
  const notes = ['x'.repeat(2 * 1024 * 1024)];

  const capacityErr = await journal.retain(data => ({ ...data, notes }), noop).catch((err: unknown) => err);
  expect(capacityErr).toBeInstanceOf(WalletStorageUnavailableError);
  expect(readSubmitGateRecordFailureReason(capacityErr)).toBe('retain_journal_capacity');

  expect(await journal.read()).toMatchObject({ generation: 1, notes: ['first'] });
  expect(mockSet).toHaveBeenCalledTimes(3);
  expect(markWalletStorageUnavailable).not.toHaveBeenCalled();
});

it('reports journal_read_failed when reading the existing slot fails during retain', async () => {
  await journal.retain(data => ({ ...data, notes: ['first'] }), noop);
  mockValues['miden_recovery_v1_mainnet_slot1'] = { iv: 'corrupt', dt: 'corrupt' };

  const readErr = await journal.retain(data => ({ ...data, notes: ['second'] }), noop).catch((err: unknown) => err);
  expect((readErr as { name?: string }).name).toBe('OperationError');
  expect(readSubmitGateRecordFailureReason(readErr)).toBe('retain_journal_read');
  expect(markWalletStorageUnavailable).toHaveBeenCalledWith('journal_read_failed', readErr);
});

it('reports journal_write_failed on non-capacity validation errors from retain', async () => {
  const validateErr = await journal
    .retain(data => ({ ...data, notes: [123 as unknown as string] }), noop)
    .catch((err: unknown) => err);
  expect(validateErr).toBeInstanceOf(WalletStorageUnavailableError);
  expect(readSubmitGateRecordFailureReason(validateErr)).toBe('retain_journal_validate');
  expect(markWalletStorageUnavailable).toHaveBeenCalledWith('journal_write_failed', validateErr);
});

it('tags retain_journal_lock when acquiring the storage turn fails', async () => {
  const lockErr = new Error('lock rejected');
  mockInStorageTurn.mockRejectedValueOnce(lockErr);

  await expect(journal.retain(data => ({ ...data, notes: ['first'] }), noop)).rejects.toBe(lockErr);
  expect(readSubmitGateRecordFailureReason(lockErr)).toBe('retain_journal_lock');
  expect(markWalletStorageUnavailable).toHaveBeenCalledWith('journal_read_failed', lockErr);
});

it('tags retain_journal_read when getEffectiveNetworkName throws before assertSession', async () => {
  const initialNetworkErr = new Error('network unavailable');
  mockGetEffectiveNetworkName.mockImplementationOnce(() => {
    throw initialNetworkErr;
  });
  await expect(journal.retain(data => ({ ...data, notes: ['first'] }), noop)).rejects.toBe(initialNetworkErr);
  expect(readSubmitGateRecordFailureReason(initialNetworkErr)).toBe('retain_journal_read');
  expect(markWalletStorageUnavailable).toHaveBeenCalledWith('journal_read_failed', initialNetworkErr);
});

it('tags retain_network_changed when effective network changes during retain without marking storage unavailable', async () => {
  const changedErr = await journal
    .retain(data => {
      mockNetwork = 'testnet';
      return { ...data, notes: ['first'] };
    }, noop)
    .catch((err: unknown) => err);

  expect(changedErr).toBeInstanceOf(WalletStorageUnavailableError);
  expect(readSubmitGateRecordFailureReason(changedErr)).toBe('retain_network_changed');
  expect(markWalletStorageUnavailable).not.toHaveBeenCalled();
});

it('tags retain_network_changed without marking storage unavailable on write-phase network change', async () => {
  mockSet.mockImplementationOnce(async entries => {
    mockNetwork = 'testnet';
    return Object.assign(mockValues, entries);
  });

  const writePhaseErr = await journal
    .retain(data => ({ ...data, notes: ['first'] }), noop)
    .catch((err: unknown) => err);

  expect(writePhaseErr).toBeInstanceOf(WalletStorageUnavailableError);
  expect(readSubmitGateRecordFailureReason(writePhaseErr)).toBe('retain_network_changed');
  expect(markWalletStorageUnavailable).not.toHaveBeenCalled();
});

it('tags retain_journal_encrypt when encryption throws', async () => {
  const encryptErr = new Error('subtle encrypt failed');
  mockEncryptBytes.mockRejectedValueOnce(encryptErr);
  await expect(journal.retain(data => ({ ...data, notes: ['first'] }), noop)).rejects.toBe(encryptErr);
  expect(readSubmitGateRecordFailureReason(encryptErr)).toBe('retain_journal_encrypt');
  expect(markWalletStorageUnavailable).toHaveBeenCalledWith('journal_write_failed', encryptErr);
});

it('tags retain_storage_write when readback storage.get throws', async () => {
  const getErr = new Error('storage get failed');
  mockGet.mockImplementationOnce(async (keys: string[]) =>
    Object.fromEntries(keys.filter(key => key in mockValues).map(key => [key, mockValues[key]]))
  );
  mockGet.mockImplementationOnce(async (keys: string[]) =>
    Object.fromEntries(keys.filter(key => key in mockValues).map(key => [key, mockValues[key]]))
  );
  mockGet.mockRejectedValueOnce(getErr);

  await expect(journal.retain(data => ({ ...data, notes: ['first'] }), noop)).rejects.toBe(getErr);
  expect(readSubmitGateRecordFailureReason(getErr)).toBe('retain_storage_write');
  expect(markWalletStorageUnavailable).toHaveBeenCalledWith('journal_write_failed', getErr);
});

it('tags retain_readback_mismatch on slot or head verification mismatch', async () => {
  mockGet.mockImplementationOnce(async (keys: string[]) =>
    Object.fromEntries(keys.filter(key => key in mockValues).map(key => [key, mockValues[key]]))
  );
  mockGet.mockImplementationOnce(async (keys: string[]) =>
    Object.fromEntries(keys.filter(key => key in mockValues).map(key => [key, mockValues[key]]))
  );
  mockGet.mockResolvedValueOnce({ miden_recovery_v1_mainnet_slot1: { dt: 'wrong', iv: 'wrong' } });
  const slotErr = await journal.retain(data => ({ ...data, notes: ['first'] }), noop).catch((err: unknown) => err);
  expect(slotErr).toBeInstanceOf(WalletStorageUnavailableError);
  expect(readSubmitGateRecordFailureReason(slotErr)).toBe('retain_readback_mismatch');
  expect(markWalletStorageUnavailable).toHaveBeenCalledWith('journal_write_failed', slotErr);

  jest.clearAllMocks();
  for (const key of Object.keys(mockValues)) delete mockValues[key];
  mockGet.mockImplementationOnce(async (keys: string[]) =>
    Object.fromEntries(keys.filter(key => key in mockValues).map(key => [key, mockValues[key]]))
  );
  mockGet.mockImplementationOnce(async (keys: string[]) =>
    Object.fromEntries(keys.filter(key => key in mockValues).map(key => [key, mockValues[key]]))
  );
  mockGet.mockImplementationOnce(async (keys: string[]) =>
    Object.fromEntries(keys.filter(key => key in mockValues).map(key => [key, mockValues[key]]))
  );
  mockGet.mockResolvedValueOnce({ miden_recovery_v1_mainnet_head: 99 });
  const headErr = await journal.retain(data => ({ ...data, notes: ['first'] }), noop).catch((err: unknown) => err);
  expect(headErr).toBeInstanceOf(WalletStorageUnavailableError);
  expect(readSubmitGateRecordFailureReason(headErr)).toBe('retain_readback_mismatch');
  expect(markWalletStorageUnavailable).toHaveBeenCalledWith('journal_write_failed', headErr);
});

it('reports all 8 mapped recovery steps through onFailureStep and skips change or assertCurrent throws', async () => {
  const onFailureStep = jest.fn();

  // 1. journal_lock
  const lockErr = new Error('lock failed');
  mockInStorageTurn.mockRejectedValueOnce(lockErr);
  await expect(journal.retain(data => ({ ...data, notes: ['n'] }), noop, onFailureStep)).rejects.toBe(lockErr);
  expect(onFailureStep).toHaveBeenLastCalledWith('journal_lock');

  // 2. journal_read
  const readErr = new Error('read failed');
  mockGetEffectiveNetworkName.mockImplementationOnce(() => {
    throw readErr;
  });
  await expect(journal.retain(data => ({ ...data, notes: ['n'] }), noop, onFailureStep)).rejects.toBe(readErr);
  expect(onFailureStep).toHaveBeenLastCalledWith('journal_read');

  // 3. network_changed
  await expect(
    journal.retain(
      data => {
        mockNetwork = 'testnet';
        return { ...data, notes: ['n'] };
      },
      noop,
      onFailureStep
    )
  ).rejects.toBeInstanceOf(WalletStorageUnavailableError);
  expect(onFailureStep).toHaveBeenLastCalledWith('network_changed');
  mockNetwork = 'mainnet';

  // 4. journal_capacity
  await expect(
    journal.retain(data => ({ ...data, notes: ['x'.repeat(2 * 1024 * 1024)] }), noop, onFailureStep)
  ).rejects.toBeInstanceOf(WalletStorageUnavailableError);
  expect(onFailureStep).toHaveBeenLastCalledWith('journal_capacity');

  // 5. journal_validate
  await expect(
    journal.retain(data => ({ ...data, notes: [123 as unknown as string] }), noop, onFailureStep)
  ).rejects.toBeInstanceOf(WalletStorageUnavailableError);
  expect(onFailureStep).toHaveBeenLastCalledWith('journal_validate');

  // 6. journal_encrypt
  const encryptErr = new Error('encrypt failed');
  mockEncryptBytes.mockRejectedValueOnce(encryptErr);
  await expect(journal.retain(data => ({ ...data, notes: ['n'] }), noop, onFailureStep)).rejects.toBe(encryptErr);
  expect(onFailureStep).toHaveBeenLastCalledWith('journal_encrypt');

  // 7. storage_write
  const writeErr = new Error('write failed');
  mockSet.mockRejectedValueOnce(writeErr);
  await expect(journal.retain(data => ({ ...data, notes: ['n'] }), noop, onFailureStep)).rejects.toBe(writeErr);
  expect(onFailureStep).toHaveBeenLastCalledWith('storage_write');

  // 8. readback_mismatch (slot and head)
  mockGet.mockImplementationOnce(async (keys: string[]) =>
    Object.fromEntries(keys.filter(key => key in mockValues).map(key => [key, mockValues[key]]))
  );
  mockGet.mockImplementationOnce(async (keys: string[]) =>
    Object.fromEntries(keys.filter(key => key in mockValues).map(key => [key, mockValues[key]]))
  );
  mockGet.mockResolvedValueOnce({ miden_recovery_v1_mainnet_slot1: { dt: 'bad', iv: 'bad' } });
  await expect(journal.retain(data => ({ ...data, notes: ['n'] }), noop, onFailureStep)).rejects.toBeInstanceOf(
    WalletStorageUnavailableError
  );
  expect(onFailureStep).toHaveBeenLastCalledWith('readback_mismatch');

  for (const key of Object.keys(mockValues)) delete mockValues[key];
  mockGet.mockImplementationOnce(async (keys: string[]) =>
    Object.fromEntries(keys.filter(key => key in mockValues).map(key => [key, mockValues[key]]))
  );
  mockGet.mockImplementationOnce(async (keys: string[]) =>
    Object.fromEntries(keys.filter(key => key in mockValues).map(key => [key, mockValues[key]]))
  );
  mockGet.mockImplementationOnce(async (keys: string[]) =>
    Object.fromEntries(keys.filter(key => key in mockValues).map(key => [key, mockValues[key]]))
  );
  mockGet.mockResolvedValueOnce({ miden_recovery_v1_mainnet_head: 42 });
  await expect(journal.retain(data => ({ ...data, notes: ['n'] }), noop, onFailureStep)).rejects.toBeInstanceOf(
    WalletStorageUnavailableError
  );
  expect(onFailureStep).toHaveBeenLastCalledWith('readback_mismatch');
  expect(onFailureStep).toHaveBeenCalledTimes(9);

  // change and assertCurrent throws must not invoke onFailureStep
  onFailureStep.mockClear();
  const callbackErr = new Error('change failed');
  await expect(
    journal.retain(
      () => {
        throw callbackErr;
      },
      noop,
      onFailureStep
    )
  ).rejects.toBe(callbackErr);
  const currentErr = new Error('session changed');
  await expect(
    journal.retain(
      data => ({ ...data, notes: ['n'] }),
      () => {
        throw currentErr;
      },
      onFailureStep
    )
  ).rejects.toBe(currentErr);
  expect(onFailureStep).not.toHaveBeenCalled();
});

it('does not let a throwing onFailureStep mask the original error or skip markWalletStorageUnavailable', async () => {
  const writeErr = new Error('storage write failed');
  mockSet.mockRejectedValueOnce(writeErr);
  const throwingCallback = jest.fn(() => {
    throw new Error('callback boom');
  });

  await expect(journal.retain(data => ({ ...data, notes: ['first'] }), noop, throwingCallback)).rejects.toBe(writeErr);
  expect(throwingCallback).toHaveBeenCalledWith('storage_write');
  expect(markWalletStorageUnavailable).toHaveBeenCalledWith('journal_write_failed', writeErr);
});

it('raises the journal byte budget to 4 MiB on extension while keeping 1.5 MiB elsewhere', async () => {
  expect(DEFAULT_JOURNAL_MAX_BYTES).toBe(1536 * 1024);
  expect(EXTENSION_JOURNAL_MAX_BYTES).toBe(4 * 1024 * 1024);

  const twoMiBNotes = ['x'.repeat(2 * 1024 * 1024)];
  const defaultErr = await journal.retain(data => ({ ...data, notes: twoMiBNotes }), noop).catch((e: unknown) => e);
  expect(defaultErr).toBeInstanceOf(WalletStorageUnavailableError);
  expect(readSubmitGateRecordFailureReason(defaultErr)).toBe('retain_journal_capacity');
  expect(markWalletStorageUnavailable).not.toHaveBeenCalled();

  mockIsExtension = true;
  await expect(journal.retain(data => ({ ...data, notes: twoMiBNotes }), noop)).resolves.toBeUndefined();
  expect(await journal.read()).toMatchObject({ generation: 1, notes: twoMiBNotes });
  expect(markWalletStorageUnavailable).not.toHaveBeenCalled();

  const onFailureStep = jest.fn();
  const overFourMiBNotes = ['y'.repeat(EXTENSION_JOURNAL_MAX_BYTES + 1024)];
  const extErr = await journal
    .retain(data => ({ ...data, notes: overFourMiBNotes }), noop, onFailureStep)
    .catch((e: unknown) => e);
  expect(extErr).toBeInstanceOf(WalletStorageUnavailableError);
  expect(readSubmitGateRecordFailureReason(extErr)).toBe('retain_journal_capacity');
  expect(onFailureStep).toHaveBeenCalledWith('journal_capacity');
  expect(await journal.read()).toMatchObject({ generation: 1, notes: twoMiBNotes });
  expect(markWalletStorageUnavailable).not.toHaveBeenCalled();
});

it('reads only head and the active slot when generation >= 1, while checking slots when head is missing', async () => {
  const headKey = 'miden_recovery_v1_mainnet_head';
  const slot0Key = 'miden_recovery_v1_mainnet_slot0';
  const slot1Key = 'miden_recovery_v1_mainnet_slot1';

  await journal.retain(data => ({ ...data, notes: ['first'] }), noop);
  mockGet.mockClear();
  await expect(journal.read()).resolves.toMatchObject({ generation: 1, notes: ['first'] });
  expect(mockGet).toHaveBeenNthCalledWith(1, [headKey]);
  expect(mockGet).toHaveBeenNthCalledWith(2, [slot1Key]);
  expect(mockGet).not.toHaveBeenCalledWith([headKey, slot0Key, slot1Key]);

  mockGet.mockClear();
  await journal.retain(data => ({ ...data, notes: ['second'] }), noop);
  expect(mockGet).toHaveBeenNthCalledWith(1, [headKey]);
  expect(mockGet).toHaveBeenNthCalledWith(2, [slot1Key]);
  expect(mockGet).not.toHaveBeenCalledWith([headKey, slot0Key, slot1Key]);

  mockGet.mockClear();
  await expect(journal.read()).resolves.toMatchObject({ generation: 2, notes: ['second'] });
  expect(mockGet).toHaveBeenNthCalledWith(1, [headKey]);
  expect(mockGet).toHaveBeenNthCalledWith(2, [slot0Key]);
  expect(mockGet).not.toHaveBeenCalledWith([headKey, slot0Key, slot1Key]);

  // Head missing with orphaned slot data must still check slots and reject.
  delete mockValues[headKey];
  mockGet.mockClear();
  await expect(journal.read()).rejects.toThrow(WalletStorageUnavailableError);
  expect(mockGet).toHaveBeenNthCalledWith(1, [headKey]);
  expect(mockGet).toHaveBeenNthCalledWith(2, [slot0Key, slot1Key]);
});

it('encodes snapshots once on retain, skips encoding on no-op retain, and checks maxBytes without JSON.stringify or JSON.parse on oversized reads', async () => {
  await journal.retain(data => ({ ...data, notes: ['only-note'] }), noop);
  const stringifySpy = jest.spyOn(JSON, 'stringify');
  const parseSpy = jest.spyOn(JSON, 'parse');
  try {
    // No-op retain must not stringify the full snapshot or call encryptBytes.
    mockEncryptBytes.mockClear();
    await journal.retain(data => ({ ...data }), noop);
    expect(stringifySpy.mock.calls.filter(([arg]) => arg && typeof arg === 'object' && 'version' in arg)).toHaveLength(
      0
    );
    expect(mockEncryptBytes).not.toHaveBeenCalled();

    // Over-budget retain must reject with retain_journal_capacity without calling encryptBytes.
    mockEncryptBytes.mockClear();
    const overBudgetErr = await journal
      .retain(data => ({ ...data, notes: ['x'.repeat(DEFAULT_JOURNAL_MAX_BYTES + 1024)] }), noop)
      .catch((err: unknown) => err);
    expect(overBudgetErr).toBeInstanceOf(WalletStorageUnavailableError);
    expect(readSubmitGateRecordFailureReason(overBudgetErr)).toBe('retain_journal_capacity');
    expect(mockEncryptBytes).not.toHaveBeenCalled();

    // Changed retain must stringify the full snapshot exactly once and encrypt those bytes once.
    stringifySpy.mockClear();
    mockEncryptBytes.mockClear();
    await journal.retain(data => ({ ...data, notes: ['changed-note'] }), noop);
    expect(stringifySpy.mock.calls.filter(([arg]) => arg && typeof arg === 'object' && 'version' in arg)).toHaveLength(
      1
    );
    expect(mockEncryptBytes).toHaveBeenCalledTimes(1);

    // Read must enforce maxBytes from decrypted bytes without calling JSON.stringify on the snapshot.
    stringifySpy.mockClear();
    await expect(journal.read()).resolves.toMatchObject({ generation: 2, notes: ['changed-note'] });
    expect(stringifySpy.mock.calls.filter(([arg]) => arg && typeof arg === 'object' && 'version' in arg)).toHaveLength(
      0
    );

    // Oversized decrypted payload must be rejected before JSON.parse runs.
    const actualPassworder = jest.requireActual<typeof import('../passworder')>('../passworder');
    const oversizedBytes = new TextEncoder().encode(
      JSON.stringify({
        version: 1,
        generation: 2,
        network: 'mainnet',
        accounts: [],
        notes: ['z'.repeat(DEFAULT_JOURNAL_MAX_BYTES + 1024)],
        transfers: {},
        limits: []
      })
    );
    const key = await importVaultKey(new Uint8Array(32).fill(7));
    mockValues.miden_recovery_v1_mainnet_head = 2;
    mockValues.miden_recovery_v1_mainnet_slot0 = await actualPassworder.encryptBytes(oversizedBytes, key);
    const bigJournal = new StorageJournal(key);
    parseSpy.mockClear();
    await expect(bigJournal.read()).rejects.toThrow(WalletStorageUnavailableError);
    expect(parseSpy).not.toHaveBeenCalled();
  } finally {
    stringifySpy.mockRestore();
    parseSpy.mockRestore();
  }
});

it('recoverySnapshotByteLengthUpperBound stays >= recoverySnapshotByteLength without full-snapshot JSON.stringify', () => {
  const sample = {
    accounts: [{ id: 'acc-1', state: 'AA=="\\\n\u0000' }],
    notes: ['note-"quoted"-\\-emoji-\u{1f600}', 'plain-note'],
    transfers: {
      'tx-"1"': JSON.stringify({ msg: 'line1\nline2\t"quote"\\\u0007\u{1f680}' })
    },
    limits: [],
    walletStoreGeneration: 'gen-"1"'
  };
  const stringifySpy = jest.spyOn(JSON, 'stringify');
  try {
    const upper = recoverySnapshotByteLengthUpperBound(sample, 'mainnet');
    expect(stringifySpy).not.toHaveBeenCalled();
    expect(upper).toBeGreaterThanOrEqual(recoverySnapshotByteLength(sample, 'mainnet'));
  } finally {
    stringifySpy.mockRestore();
  }
});
