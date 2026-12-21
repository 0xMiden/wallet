import { Account, NoteFile } from '@miden-sdk/miden-sdk/lazy';

import { u8ToB64 } from 'lib/shared/helpers';
import type { WalletAccount } from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

import { ITransactionStatus, type ITransaction } from '../db/types';
import { readAccountChainStates } from '../guardian/recovery-verification';
import * as Repo from '../repo';
import type { SdkRecoveryStore } from '../sdk/store-name';
import { assessSpendingLimit } from '../spending-limits/policy';
import { orderFromSavedRequest } from '../transaction/pinned-replay-check';
import { judgeSubmitEvidence } from '../transaction/reconcile-judge';
import { NoteTypeEnum } from '../types';

const mockReportWalletStorageRecoveryFailed = jest.fn();
const mockReportWalletStorageUnavailable = jest.fn();
let mockRunsWasmInThisRealm = true;
const mockProxyGetAccount = jest.fn();
const mockProxyListRecoveryNoteFilesPage = jest.fn();
const mockProxyImportPublicAccountBytes = jest.fn();
const mockProxyRestoreVerifiedRecoveryStore = jest.fn();
const mockGuardianGetState = jest.fn();
const mockGuardianSetSigner = jest.fn();

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  Account: { deserialize: jest.fn() },
  getWasmOrThrow: async () => ({}),
  NoteFile: { deserialize: jest.fn() }
}));
jest.mock('@openzeppelin/guardian-client', () => ({
  GuardianHttpClient: function MockGuardianHttpClient() {
    return {
      setSigner: (...args: unknown[]) => mockGuardianSetSigner(...args),
      getState: (...args: unknown[]) => mockGuardianGetState(...args)
    };
  }
}));
jest.mock('lib/secure-hot-key/commitment', () => ({
  ...jest.requireActual('lib/secure-hot-key/commitment'),
  commitmentFromPublicKeyHex: async () => '0xcommitment'
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({ getEffectiveRpcUrl: () => 'https://node.invalid' }));
jest.mock('lib/telemetry/storage-recovery-diagnostics', () => ({
  reportWalletStorageRecoveryFailed: (...args: unknown[]) => mockReportWalletStorageRecoveryFailed(...args),
  reportWalletStorageUnavailable: (...args: unknown[]) => mockReportWalletStorageUnavailable(...args)
}));
jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: async (keys: string[]) => Object.fromEntries(keys.map(key => [key, mockStorage.get(key)]))
  })
}));
jest.mock('./miden-client-proxy', () => {
  return {
    runsWasmInThisRealm: () => mockRunsWasmInThisRealm,
    midenClientProxy: {
      getAccount: (...args: unknown[]) => mockProxyGetAccount(...args),
      listRecoveryNoteFilesPage: (...args: unknown[]) => mockProxyListRecoveryNoteFilesPage(...args),
      importPublicAccountBytes: (...args: unknown[]) => mockProxyImportPublicAccountBytes(...args),
      restoreVerifiedRecoveryStore: (...args: unknown[]) => mockProxyRestoreVerifiedRecoveryStore(...args)
    },
    reloadOffscreenEndpointOverrides: (...args: Parameters<typeof mockReloadOffscreenClient>) =>
      mockReloadOffscreenClient(...args)
  };
});
jest.mock('./store', () => ({
  withUnlocked: (run: (session: typeof mockSession) => Promise<unknown>) => run(mockSession),
  store: { getState: () => mockSession }
}));
jest.mock('../front/storage', () => ({
  inStorageTurn: (_key: string, run: () => Promise<unknown>) => run(),
  putToStorage: (key: string, value: unknown) => mockWriteStorage(key, value)
}));
jest.mock('../guardian/account', () => ({ resolveGuardianEndpoint: () => 'https://guardian.invalid' }));
jest.mock('../guardian/native-http', () => ({ registerGuardianOrigin: jest.fn() }));
jest.mock('../guardian/signer', () => ({ WalletSigner: jest.fn(() => ({})) }));
jest.mock('../guardian/recovery-verification', () => ({ readAccountChainStates: jest.fn() }));
jest.mock('../sdk/helpers', () => ({ canonicalWalletAccountId: (id: string) => id }));
jest.mock('../note-quarantine', () => ({
  getQuarantinedNoteIds: () => mockGetQuarantinedNoteIds(),
  getQuarantinedNoteCommitments: () => mockGetQuarantinedNoteCommitments()
}));
jest.mock('../repo', () => ({
  checkRecoveryStoreCompatibility: jest.fn(),
  deserializeRecoveryTransfers: jest.fn(),
  restoreRecoveryTransfers: jest.fn(),
  serializeRecoveryTransfer: jest.fn(),
  transactions: {
    get: (id: string) => mockGetTransaction(id),
    orderBy: () => ({ reverse: () => ({ limit: () => ({ toArray: async () => [] }) }) }),
    where: () => ({ aboveOrEqual: () => ({ filter: () => mockSpendingHistory }) })
  },
  spendingLimits: { toArray: async () => [] },
  readWalletStoreGeneration: jest.fn(),
  writeWalletStoreGeneration: jest.fn()
}));
const mockGetMidenClient = jest.fn(async () => ({ client: mockClient }));
const mockWithWasmClientLock = jest.fn((run: (hold: number) => Promise<unknown>) => run(1));
jest.mock('../sdk/miden-client', () => ({
  assertWasmHoldCurrent: jest.fn(),
  getMidenClient: () => mockGetMidenClient(),
  resetMidenClient: (...args: Parameters<typeof mockResetMidenClient>) => mockResetMidenClient(...args),
  withWasmClientLock: (run: (hold: number) => Promise<unknown>) => mockWithWasmClientLock(run)
}));
jest.mock('../transaction/reconcile-judge', () => ({ judgeSubmitEvidence: jest.fn() }));
jest.mock('../transaction/pinned-replay-check', () => ({
  ...jest.requireActual('../transaction/pinned-replay-check'),
  orderFromSavedRequest: jest.fn()
}));
jest.mock('../transaction/reconcile-reads', () => ({
  createNodeReads: async () => ({ blockCommitment: mockBlockCommitment, nullifierHeight: mockNullifierHeight }),
  observedCadenceMs: () => 5000
}));

const accountId = 'expected-account';
const accountBytes = Uint8Array.of(1, 2);
const noteBytes = Uint8Array.of(3, 4);
const noteDetailsBytes = Uint8Array.of(5, 6);
const failureEpoch = 'storage-failure';
const retained = {
  accounts: [{ id: accountId, state: u8ToB64(accountBytes) }],
  notes: [u8ToB64(noteBytes), u8ToB64(noteDetailsBytes)],
  transfers: {},
  limits: [],
  walletStoreGeneration: 'retained-store-generation'
};
const mockStorage = new Map<string, unknown>();
const mockWriteStorage = jest.fn<Promise<void>, [string, unknown]>();
const mockJournal = { read: jest.fn(), retain: jest.fn() };
const mockResetMidenClient = jest.fn<Promise<void>, [recoveryStore?: SdkRecoveryStore]>(async () => {});
const mockReloadOffscreenClient = jest.fn<Promise<boolean>, [recoveryStore?: SdkRecoveryStore]>(async () => true);
const mockGetQuarantinedNoteIds = jest.fn<Promise<Set<string>>, []>(async () => new Set());
const mockGetQuarantinedNoteCommitments = jest.fn<Promise<Set<string>>, []>(async () => new Set());
const mockGetTransaction = jest.fn<Promise<ITransaction | undefined>, [string]>();
const mockBlockCommitment = jest.fn<Promise<string>, [number]>();
const mockNullifierHeight = jest.fn<Promise<number | undefined>, [string, number, number]>();
const testAccount: WalletAccount = {
  publicKey: accountId,
  name: 'Saved account',
  type: WalletType.OnChain,
  isPublic: false,
  hdIndex: 0,
  authScheme: 'ecdsa'
};
const mockSession = { accounts: [testAccount], vault: { storageJournal: mockJournal } };
const mockClient = {
  accounts: { insert: jest.fn(), get: jest.fn(), import: jest.fn() },
  notes: { import: jest.fn(), list: jest.fn(), listPage: jest.fn() }
};

const noteRecord = { free: jest.fn() };
const accountKey = { toString: () => accountId };
const mockSpendingHistory = {
  limit: (count: number) => ({ toArray: async () => (await mockSpendingHistory.toArray()).slice(0, count) }),
  toArray: jest.fn<Promise<ITransaction[]>, []>()
};
const accountState = {
  id: () => accountKey,
  serialize: () => accountBytes,
  to_commitment: () => ({ toHex: () => '0xabc' }),
  free: jest.fn()
};
const noteFile = { noteType: () => 'NoteWithProof', noteId: () => 'file-note-id', free: jest.fn() };
const noteDetailsFile = { noteType: () => 'NoteDetails', noteId: () => undefined, free: jest.fn() };

let captureWalletAccounts: typeof import('./storage-recovery').captureWalletAccounts;
let rebuildWalletStorage: typeof import('./storage-recovery').rebuildWalletStorage;
let retainWalletNotes: typeof import('./storage-recovery').retainWalletNotes;
let storageHealth: typeof import('../storage-health');
let recoveryOps: typeof import('../sdk/storage-recovery-ops');

beforeAll(() => {
  // Jest's setup imports the real repo and storage health before this suite installs its storage mocks.
  jest.isolateModules(() => {
    ({ captureWalletAccounts, rebuildWalletStorage, retainWalletNotes } = require('./storage-recovery'));
    storageHealth = require('../storage-health');
    recoveryOps = require('../sdk/storage-recovery-ops');
  });
});

beforeEach(() => {
  jest.resetAllMocks();
  mockRunsWasmInThisRealm = true;
  mockSession.accounts = [testAccount];
  mockProxyGetAccount.mockImplementation(() => mockClient.accounts.get());
  mockProxyListRecoveryNoteFilesPage.mockImplementation(
    (query: Parameters<typeof recoveryOps.readRecoveryNoteFilesPage>[1], assertLive: () => void) =>
      recoveryOps.readRecoveryNoteFilesPage(mockClient as never, query, assertLive)
  );
  mockProxyImportPublicAccountBytes.mockImplementation((accountId: string, assertLive: () => void) =>
    recoveryOps.importPublicAccountStateB64(mockClient as never, accountId, assertLive)
  );
  mockProxyRestoreVerifiedRecoveryStore.mockImplementation(
    (input: Parameters<typeof recoveryOps.restoreVerifiedRecoveryStoreInClient>[1], assertLive: () => void) =>
      recoveryOps.restoreVerifiedRecoveryStoreInClient(mockClient as never, input, assertLive)
  );
  mockWithWasmClientLock.mockImplementation((run: (hold: number) => Promise<unknown>) => run(1));
  mockGetMidenClient.mockResolvedValue({ client: mockClient });
  mockStorage.set(storageHealth.WALLET_STORAGE_FAILURE_KEY, failureEpoch);
  mockGetQuarantinedNoteIds.mockResolvedValue(new Set());
  mockGetQuarantinedNoteCommitments.mockResolvedValue(new Set());
  mockWriteStorage.mockImplementation(async (key, value) => {
    mockStorage.set(key, value);
  });
  mockJournal.read.mockResolvedValue(retained);
  mockJournal.retain.mockImplementation(
    async (update: (data: typeof retained) => typeof retained, assertCurrent: () => void) => {
      assertCurrent();
      return update(retained);
    }
  );
  jest
    .mocked(readAccountChainStates)
    .mockResolvedValue(new Map([[accountId, { kind: 'deployed', commitment: '0xabc' }]]));
  jest.mocked(Account.deserialize).mockReturnValue(accountState as unknown as Account);
  jest
    .mocked(NoteFile.deserialize)
    .mockReturnValueOnce(noteFile as unknown as NoteFile)
    .mockReturnValueOnce(noteDetailsFile as unknown as NoteFile);
  jest.mocked(Repo.deserializeRecoveryTransfers).mockReturnValue([]);
  jest
    .mocked(Repo.restoreRecoveryTransfers)
    .mockImplementation(async transfers => ({ limits: retained.limits, transfers: [...transfers] }));
  mockClient.accounts.get.mockResolvedValue(accountState);
  mockClient.notes.import.mockResolvedValueOnce('file-note-id').mockResolvedValueOnce('note-details-commitment');
  mockClient.notes.list.mockResolvedValue([noteRecord]);
  mockClient.notes.listPage.mockResolvedValue([]);
});

it('resumes the same account only after reading back the retained files and persisting recovery', async () => {
  await expect(rebuildWalletStorage()).resolves.toEqual({
    expectedAccounts: 1,
    verifiedAccounts: 1,
    expectedNotes: 2,
    verifiedNotes: 2
  });

  expect(readAccountChainStates).toHaveBeenCalledWith([accountId]);
  expect(Account.deserialize).toHaveBeenCalledWith(accountBytes);
  expect(mockClient.accounts.insert).toHaveBeenCalledWith({ account: accountState, overwrite: true });
  expect(mockClient.accounts.get).toHaveBeenCalledWith(accountKey);
  expect(NoteFile.deserialize).toHaveBeenNthCalledWith(1, noteBytes);
  expect(NoteFile.deserialize).toHaveBeenNthCalledWith(2, noteDetailsBytes);
  expect(mockClient.notes.import).toHaveBeenNthCalledWith(1, noteFile);
  expect(mockClient.notes.import).toHaveBeenNthCalledWith(2, noteDetailsFile);
  expect(mockClient.notes.list).toHaveBeenNthCalledWith(1, { ids: ['file-note-id'] });
  expect(mockClient.notes.list).toHaveBeenNthCalledWith(2, { detailsCommitments: ['note-details-commitment'] });
  expect(Repo.restoreRecoveryTransfers).toHaveBeenCalledWith(
    [],
    retained.limits,
    expect.any(Function),
    expect.any(Function),
    {
      observed: undefined,
      verified: retained.walletStoreGeneration,
      spendingSince: expect.any(Number),
      verifiedTransfers: new Map()
    }
  );
  expect(Repo.writeWalletStoreGeneration).not.toHaveBeenCalled();
  expect(mockWriteStorage).toHaveBeenCalledWith(storageHealth.WALLET_STORAGE_FAILURE_KEY, null);
  for (const step of [
    mockClient.accounts.get,
    mockClient.notes.list,
    Repo.restoreRecoveryTransfers,
    mockJournal.retain
  ]) {
    expect(jest.mocked(step).mock.invocationCallOrder.at(-1)).toBeLessThan(
      mockWriteStorage.mock.invocationCallOrder[0]!
    );
  }
  await expect(storageHealth.getWalletStorageFailure()).resolves.toBeUndefined();
});

it('reopens erased SDK storage in both realms before replaying its private notes', async () => {
  let genesisAvailable = false;
  mockResetMidenClient.mockImplementationOnce(async () => {
    genesisAvailable = true;
  });
  mockClient.notes.import.mockReset().mockImplementation(async () => {
    if (!genesisAvailable) throw new Error('block with number 0 not found in data store');
    return 'note-details-commitment';
  });

  await expect(rebuildWalletStorage()).resolves.toMatchObject({ verifiedAccounts: 1, verifiedNotes: 2 });

  expect(mockResetMidenClient).toHaveBeenCalledWith({ rpcUrl: 'https://node.invalid', usesCedarStore: false });
  expect(mockReloadOffscreenClient).toHaveBeenCalledWith({ rpcUrl: 'https://node.invalid', usesCedarStore: false });
  expect(mockResetMidenClient.mock.invocationCallOrder[0]).toBeLessThan(
    mockClient.accounts.insert.mock.invocationCallOrder[0]!
  );
  expect(mockReloadOffscreenClient.mock.invocationCallOrder[0]).toBeLessThan(
    mockClient.accounts.insert.mock.invocationCallOrder[0]!
  );
  await expect(storageHealth.getWalletStorageFailure()).resolves.toBeUndefined();
});

it('rebuilds retained private notes without importing an old ID-only pointer', async () => {
  const pointerBytes = Uint8Array.of(7, 8);
  const pointer = { noteType: () => 'NoteId', noteId: () => 'missing-note-id', free: jest.fn() };
  mockJournal.read.mockResolvedValue({ ...retained, notes: [...retained.notes, u8ToB64(pointerBytes)] });
  jest.mocked(NoteFile.deserialize).mockReturnValueOnce(pointer as unknown as NoteFile);
  mockClient.notes.import.mockRejectedValueOnce(new Error('Note not found on chain'));

  await expect(rebuildWalletStorage()).resolves.toMatchObject({ expectedNotes: 2, verifiedNotes: 2 });
  expect(mockClient.notes.import).not.toHaveBeenCalledWith(pointer);
  await expect(storageHealth.getWalletStorageFailure()).resolves.toBeUndefined();
});

it('rebuilds after verifying a retained wallet whose IndexedDB generation changed', async () => {
  const acceptedLimit = { accountId, limit: '20', revision: 'accepted-limit', createdAt: 1, updatedAt: 1 };
  jest.mocked(Repo.restoreRecoveryTransfers).mockResolvedValue({ limits: [acceptedLimit], transfers: [] });
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue('different-active-generation');
  jest.mocked(Repo.writeWalletStoreGeneration).mockRejectedValue(new Error('Wallet storage generation changed'));

  await expect(rebuildWalletStorage()).resolves.toMatchObject({ verifiedAccounts: 1, verifiedNotes: 2 });
  expect(Repo.restoreRecoveryTransfers).toHaveBeenCalledWith(
    [],
    retained.limits,
    expect.any(Function),
    expect.any(Function),
    {
      observed: 'different-active-generation',
      verified: retained.walletStoreGeneration,
      spendingSince: expect.any(Number),
      verifiedTransfers: new Map()
    }
  );
  expect(Repo.writeWalletStoreGeneration).not.toHaveBeenCalled();
  expect((await mockJournal.retain.mock.results[0]!.value).limits).toEqual([acceptedLimit]);
  await expect(storageHealth.getWalletStorageFailure()).resolves.toBeUndefined();
});

it('performs compatibility checks before fetching or inserting any recovery state', async () => {
  jest
    .mocked(Repo.checkRecoveryStoreCompatibility)
    .mockRejectedValueOnce(new storageHealth.WalletStorageUnavailableError());

  await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
  expect(readAccountChainStates).not.toHaveBeenCalled();
  expect(mockClient.accounts.insert).not.toHaveBeenCalled();
  expect(Repo.restoreRecoveryTransfers).not.toHaveBeenCalled();
  await expect(storageHealth.getWalletStorageFailure()).resolves.toBe(failureEpoch);
});

it('leaves the failure in place if the recovery transaction refuses a changed generation', async () => {
  jest.mocked(Repo.restoreRecoveryTransfers).mockRejectedValueOnce(new storageHealth.WalletStorageUnavailableError());

  await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
  expect(mockJournal.retain).not.toHaveBeenCalled();
  await expect(storageHealth.getWalletStorageFailure()).resolves.toBe(failureEpoch);
});

it('acknowledges an incoming ID-only pointer without turning it into mandatory recovery data', async () => {
  const pointer = {
    noteType: () => 'NoteId',
    noteId: () => 'missing-pointer',
    free: jest.fn()
  };
  jest
    .mocked(NoteFile.deserialize)
    .mockReset()
    .mockReturnValue(pointer as unknown as NoteFile);

  await expect(retainWalletNotes([u8ToB64(Uint8Array.of(7, 8))], 'https://node.invalid')).resolves.toBeUndefined();

  expect(pointer.free).toHaveBeenCalledTimes(1);
  expect(mockJournal.retain).not.toHaveBeenCalled();

  jest.mocked(NoteFile.deserialize).mockReturnValueOnce(pointer as unknown as NoteFile);
  jest.mocked(NoteFile.deserialize).mockReturnValueOnce(noteFile as unknown as NoteFile);
  const proof = u8ToB64(noteBytes);
  const save = mockJournal.retain.mockImplementation(async change => change({ ...retained, notes: [] }));
  await retainWalletNotes([u8ToB64(Uint8Array.of(7, 8)), proof], 'https://node.invalid');

  expect((await save.mock.results[0]!.value).notes).toEqual([proof]);
});

it('excludes quarantined simulation notes (including Word detailsCommitment handles) from account capture', async () => {
  const scratchCommitment = '0xscratch';
  const scratchWordFree = jest.fn();
  const keptWordFree = jest.fn();
  const scratchFileFree = jest.fn();
  const keptFileFree = jest.fn();
  const keptBytes = Uint8Array.of(9, 8, 7);
  mockGetQuarantinedNoteIds.mockResolvedValueOnce(new Set());
  mockGetQuarantinedNoteCommitments.mockResolvedValueOnce(new Set([scratchCommitment]));
  mockClient.notes.listPage.mockResolvedValueOnce([
    {
      detailsCommitment: () => ({ toHex: () => scratchCommitment, free: scratchWordFree }),
      id: () => undefined,
      isConsumed: () => false,
      recoveryNoteFile: () => ({ serialize: () => Uint8Array.of(1, 2), free: scratchFileFree }),
      free: jest.fn()
    },
    {
      detailsCommitment: () => ({ toHex: () => '0xkept', free: keptWordFree }),
      id: () => undefined,
      isConsumed: () => false,
      recoveryNoteFile: () => ({ serialize: () => keptBytes, free: keptFileFree }),
      free: jest.fn()
    }
  ]);
  jest
    .mocked(NoteFile.deserialize)
    .mockReset()
    .mockImplementation(() => ({ ...noteDetailsFile, detailsCommitment: () => '0xkept' }) as unknown as NoteFile);
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(retained.walletStoreGeneration);
  mockJournal.read.mockResolvedValue({ ...retained, notes: [] });
  mockSpendingHistory.toArray.mockResolvedValue([]);
  const save = mockJournal.retain.mockImplementation(async change => change({ ...retained, notes: [] }));

  await captureWalletAccounts(
    mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
    mockSession.accounts,
    () => {}
  );

  expect((await save.mock.results[0]!.value).notes).toEqual([u8ToB64(keptBytes)]);
  expect(scratchWordFree).toHaveBeenCalledTimes(1);
  expect(keptWordFree).toHaveBeenCalledTimes(1);
  expect(scratchFileFree).not.toHaveBeenCalled();
  expect(keptFileFree).toHaveBeenCalledTimes(1);
});

it('drops old pointers during capture and retains a full proof over the matching expected note', async () => {
  const proof = { ...noteFile, detailsCommitment: () => 'same-details' };
  const expected = { ...noteDetailsFile, detailsCommitment: proof.detailsCommitment };
  const pointer = { noteType: () => 'NoteId', noteId: () => 'missing-pointer', free: jest.fn() };
  const files = [proof, expected, pointer];
  const previous = { ...retained, notes: files.map((_, index) => u8ToB64(Uint8Array.of(index))) };
  jest
    .mocked(NoteFile.deserialize)
    .mockReset()
    .mockImplementation(bytes => files[bytes[0]!] as unknown as NoteFile);
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(retained.walletStoreGeneration);
  mockJournal.read.mockResolvedValue(previous);
  mockSpendingHistory.toArray.mockResolvedValue([]);
  const save = mockJournal.retain.mockImplementation(async change => change(previous));

  await captureWalletAccounts(
    mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
    mockSession.accounts,
    () => {}
  );

  expect((await save.mock.results[0]!.value).notes).toEqual([previous.notes[0]]);
});

function spentNotePage(first: number, count: number, free: () => void) {
  return Array.from({ length: count }, (_, index) => ({
    detailsCommitment: () => `0x${(first + index).toString(16).padStart(64, '0')}`,
    isConsumed: () => true,
    free
  }));
}

it('finishes capture after exactly 4096 spent notes and a final empty page', async () => {
  const free = jest.fn();
  const previous = { ...retained, notes: [] };
  mockJournal.read.mockResolvedValue(previous);
  mockSpendingHistory.toArray.mockResolvedValue([]);
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(retained.walletStoreGeneration);
  const save = mockJournal.retain.mockImplementation(async change => change(previous));
  mockClient.notes.listPage.mockImplementation(async ({ after, limit }: { after?: string; limit: number }) => {
    const first = after === undefined ? 0 : Number.parseInt(after.slice(2), 16) + 1;
    return spentNotePage(first, Math.min(4096 - first, limit), free);
  });

  await expect(
    captureWalletAccounts(
      mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
      mockSession.accounts,
      () => {}
    )
  ).resolves.toBeUndefined();

  expect(mockClient.notes.listPage).toHaveBeenCalledTimes(65);
  expect(free).toHaveBeenCalledTimes(4096);
  expect((await save.mock.results[0]!.value).notes).toEqual([]);
});

it('refuses a backwards note page cursor before writing recovery data', async () => {
  const free = jest.fn();
  mockJournal.read.mockResolvedValue({ ...retained, notes: [] });
  mockSpendingHistory.toArray.mockResolvedValue([]);
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(retained.walletStoreGeneration);
  mockClient.notes.listPage
    .mockResolvedValueOnce(spentNotePage(64, 64, free))
    .mockResolvedValueOnce(spentNotePage(0, 64, free));

  await expect(
    captureWalletAccounts(
      mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
      mockSession.accounts,
      () => {}
    )
  ).rejects.toThrow(storageHealth.WalletStorageUnavailableError);

  expect(mockClient.notes.listPage).toHaveBeenCalledTimes(2);
  expect(free).toHaveBeenCalledTimes(128);
  expect(Repo.writeWalletStoreGeneration).not.toHaveBeenCalled();
  expect(mockJournal.retain).not.toHaveBeenCalled();
});

it('retains compact recent spending records beyond the old cap with the same spend total', async () => {
  const now = Math.floor(Date.now() / 1000);
  const spending = Array.from(
    { length: 258 },
    (_, index): ITransaction => ({
      id: `spend-${index}`,
      type: 'send',
      accountId,
      initiatedAt: now - index,
      status: ITransactionStatus.Completed,
      displayIcon: 'SEND',
      spentUsd: BigInt(index + 1)
    })
  );
  mockSpendingHistory.toArray.mockResolvedValue(spending);
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(retained.walletStoreGeneration);
  const recoveryCodec = jest.requireActual<typeof Repo>('../repo');
  jest.mocked(Repo.serializeRecoveryTransfer).mockImplementation(recoveryCodec.serializeRecoveryTransfer);
  const save = mockJournal.retain.mockImplementation(async change => change({ ...retained, notes: [] }));

  await expect(
    captureWalletAccounts(
      mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
      mockSession.accounts,
      () => {}
    )
  ).resolves.toBeUndefined();

  const saved = await save.mock.results[0]!.value;
  const recovered = recoveryCodec.deserializeRecoveryTransfers(saved.transfers, id => id === accountId);
  const cap = { accountId, limit: 1n, revision: '1', createdAt: now, updatedAt: now };
  const proposal = { accountId, usdAmount: 1n, now };
  expect(recovered).toHaveLength(spending.length);
  expect(assessSpendingLimit(cap, recovered, proposal).breach?.spent).toBe(
    assessSpendingLimit(cap, spending, proposal).breach?.spent
  );
});

it('stays paused if the note import leaves no readable record', async () => {
  mockClient.notes.list.mockResolvedValueOnce([]);

  await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);

  expect(mockClient.notes.import).toHaveBeenCalledWith(noteFile);
  expect(Repo.restoreRecoveryTransfers).not.toHaveBeenCalled();
  await expect(storageHealth.getWalletStorageFailure()).resolves.toBe(failureEpoch);
});

it('stays paused if the account read from the rebuilt store has a different commitment', async () => {
  mockClient.accounts.get.mockResolvedValue({ ...accountState, to_commitment: () => ({ toHex: () => '0xdef' }) });

  await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);

  expect(mockClient.accounts.insert).toHaveBeenCalled();
  expect(Repo.restoreRecoveryTransfers).not.toHaveBeenCalled();
  await expect(storageHealth.getWalletStorageFailure()).resolves.toBe(failureEpoch);
});

it('keeps a potentially submitted transfer paused until the node can determine its outcome', async () => {
  const transfer: ITransaction = {
    id: 'transfer',
    type: 'send',
    accountId,
    displayIcon: 'SEND',
    initiatedAt: 1,
    status: ITransactionStatus.Unconfirmed,
    mayHaveSubmitted: true
  };
  jest.mocked(Repo.deserializeRecoveryTransfers).mockReturnValue([transfer]);
  jest.mocked(judgeSubmitEvidence).mockResolvedValue({
    rowId: transfer.id,
    judgedEntries: [],
    entries: [],
    allDead: false,
    landingHeld: false
  });

  await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);

  expect(judgeSubmitEvidence).toHaveBeenCalledWith(transfer, expect.objectContaining({ accountRows: [transfer] }));
  expect(mockClient.accounts.insert).not.toHaveBeenCalled();
  expect(Repo.restoreRecoveryTransfers).not.toHaveBeenCalled();
  await expect(storageHealth.getWalletStorageFailure()).resolves.toBe(failureEpoch);
});

it('carries only freshly verified transfer outcomes into the live store before clearing recovery', async () => {
  const transfer: ITransaction = {
    id: 'verified-transfer',
    type: 'send',
    accountId,
    displayIcon: 'SEND',
    initiatedAt: 1,
    status: ITransactionStatus.Unconfirmed,
    mayHaveSubmitted: true,
    attemptId: 'active-attempt'
  };
  const oldHistory = { ...transfer, id: 'old-history', status: ITransactionStatus.Completed };
  jest.mocked(Repo.deserializeRecoveryTransfers).mockReturnValue([transfer, oldHistory]);
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(retained.walletStoreGeneration);
  const landed = { attemptId: transfer.attemptId!, proof: { kind: 'note', noteId: 'note-proof', block: 1 } } as const;
  jest.mocked(judgeSubmitEvidence).mockResolvedValue({
    rowId: transfer.id,
    judgedEntries: [],
    entries: [],
    landed,
    allDead: false,
    landingHeld: false
  });
  jest.mocked(Repo.restoreRecoveryTransfers).mockImplementationOnce(async transfers => {
    expect(await storageHealth.getWalletStorageFailure()).toBe(failureEpoch);
    return { limits: retained.limits, transfers: [...transfers] };
  });

  await rebuildWalletStorage();

  expect(Repo.restoreRecoveryTransfers).toHaveBeenCalledWith(
    [expect.objectContaining({ ...transfer, status: ITransactionStatus.Completed }), oldHistory],
    retained.limits,
    expect.any(Function),
    expect.any(Function),
    expect.objectContaining({
      observed: retained.walletStoreGeneration,
      verified: retained.walletStoreGeneration,
      verifiedTransfers: new Map([[transfer.id, landed]])
    })
  );
  await expect(storageHealth.getWalletStorageFailure()).resolves.toBeUndefined();
});

it.each([
  ['current attempt', 'swap-attempt', true],
  ['earlier attempt', 'newer-attempt', true],
  ['earlier attempt with another note', 'newer-attempt', false]
] as const)(
  'decodes the verified swap request for %s before the final chain identity check',
  async (_, attemptId, sameNote) => {
    const savedOrder = { orderId: '42', orderNoteId: `0x${'c'.repeat(64)}` };
    const noteId = sameNote ? savedOrder.orderNoteId : `0x${'d'.repeat(64)}`;
    const evidence = {
      attemptId: 'swap-attempt',
      capturedAt: 1,
      source: 'stage' as const,
      refBlock: 4,
      refBlockCommitment: 'chain-id',
      outputNoteIds: [noteId]
    };
    const swap: ITransaction = {
      id: 'verified-swap',
      type: 'swap',
      accountId,
      displayIcon: 'SWAP',
      initiatedAt: 1,
      status: ITransactionStatus.Unconfirmed,
      mayHaveSubmitted: true,
      attemptId,
      requestBytes: Uint8Array.of(7, 7),
      extraInputs: { requestedFaucetId: 'requested-faucet', requestedAmount: 5n },
      submitEvidence: [evidence]
    };
    const landed = { attemptId: evidence.attemptId, proof: { kind: 'note', noteId, block: 1 } } as const;
    jest.mocked(Repo.deserializeRecoveryTransfers).mockReturnValue([swap]);
    jest.mocked(orderFromSavedRequest).mockResolvedValue(savedOrder);
    jest.mocked(judgeSubmitEvidence).mockResolvedValue({
      rowId: swap.id,
      judgedEntries: [evidence],
      entries: [],
      landed,
      allDead: false,
      landingHeld: false
    });
    mockBlockCommitment.mockResolvedValueOnce(evidence.refBlockCommitment);

    await rebuildWalletStorage();

    expect(orderFromSavedRequest).toHaveBeenCalledWith(swap.requestBytes, { includePrivate: false });
    expect(jest.mocked(orderFromSavedRequest).mock.invocationCallOrder[0]).toBeLessThan(
      mockBlockCommitment.mock.invocationCallOrder[0]!
    );
    expect(Repo.restoreRecoveryTransfers).toHaveBeenCalledWith(
      [expect.objectContaining({ status: ITransactionStatus.Completed })],
      retained.limits,
      expect.any(Function),
      expect.any(Function),
      expect.objectContaining({
        verifiedTransfers: new Map([[swap.id, sameNote ? { ...landed, savedOrder } : landed]])
      })
    );
  }
);

it('passes includePrivate when verifying a landed private swap order on rebuild', async () => {
  const noteId = '0xorder-private';
  const evidence = {
    attemptId: 'private-swap-attempt',
    refBlock: 1,
    refBlockCommitment: '0xblock',
    capturedAt: 1,
    source: 'stage' as const
  };
  const swap: ITransaction = {
    id: 'private-swap-tx',
    attemptId: evidence.attemptId,
    type: 'swap',
    noteType: NoteTypeEnum.Private,
    accountId,
    displayIcon: 'DEFAULT',
    initiatedAt: Math.floor(Date.now() / 1000),
    status: ITransactionStatus.Unconfirmed,
    mayHaveSubmitted: true,
    requestBytes: Uint8Array.of(9, 9),
    extraInputs: { requestedFaucetId: 'requested-faucet', requestedAmount: 5n },
    submitEvidence: [evidence]
  };
  const landed = { attemptId: evidence.attemptId, proof: { kind: 'note', noteId, block: 1 } } as const;
  jest.mocked(Repo.deserializeRecoveryTransfers).mockReturnValue([swap]);
  jest.mocked(orderFromSavedRequest).mockResolvedValue(undefined);
  jest.mocked(judgeSubmitEvidence).mockResolvedValue({
    rowId: swap.id,
    judgedEntries: [evidence],
    entries: [],
    landed,
    allDead: false,
    landingHeld: false
  });
  mockBlockCommitment.mockResolvedValueOnce(evidence.refBlockCommitment);

  await rebuildWalletStorage();

  expect(orderFromSavedRequest).toHaveBeenCalledWith(swap.requestBytes, { includePrivate: true });
});

it('drops savedOrder for an earlier attempt landed without note ids or a note proof', async () => {
  const evidence = {
    attemptId: 'earlier-attempt',
    refBlock: 1,
    refBlockCommitment: '0xblock',
    capturedAt: 1,
    source: 'stage' as const
  };
  const swap: ITransaction = {
    id: 'earlier-commitment-swap',
    attemptId: 'current-attempt',
    type: 'swap',
    accountId,
    displayIcon: 'DEFAULT',
    initiatedAt: Math.floor(Date.now() / 1000),
    status: ITransactionStatus.Unconfirmed,
    mayHaveSubmitted: true,
    requestBytes: Uint8Array.of(9, 9),
    extraInputs: { requestedFaucetId: 'requested-faucet', requestedAmount: 5n },
    submitEvidence: [evidence]
  };
  const landed = {
    attemptId: evidence.attemptId,
    proof: { kind: 'commitment', commitment: '0xcommit', block: 1 }
  } as const;
  jest.mocked(Repo.deserializeRecoveryTransfers).mockReturnValue([swap]);
  jest.mocked(orderFromSavedRequest).mockResolvedValue({
    orderId: 'order-id',
    orderNoteId: '0xorder'
  });
  jest.mocked(judgeSubmitEvidence).mockResolvedValue({
    rowId: swap.id,
    judgedEntries: [evidence],
    entries: [],
    landed,
    allDead: false,
    landingHeld: false
  });
  mockBlockCommitment.mockResolvedValueOnce(evidence.refBlockCommitment);

  await rebuildWalletStorage();

  expect(Repo.restoreRecoveryTransfers).toHaveBeenCalledWith(
    [expect.objectContaining({ status: ITransactionStatus.Completed })],
    retained.limits,
    expect.any(Function),
    expect.any(Function),
    expect.objectContaining({
      verifiedTransfers: new Map([[swap.id, landed]])
    })
  );
});

it('drops neverCommittedAt and restoredFromBackup transfers during capture and confirms beyond 8 consumed notes', async () => {
  const codec = jest.requireActual<typeof Repo>('../repo');
  jest.mocked(Repo.serializeRecoveryTransfer).mockImplementation(codec.serializeRecoveryTransfer);
  jest.mocked(Repo.deserializeRecoveryTransfers).mockImplementation(codec.deserializeRecoveryTransfers);
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(retained.walletStoreGeneration);
  const now = Math.floor(Date.now() / 1000);
  const live: ITransaction = {
    id: 'live-unresolved',
    type: 'send',
    accountId,
    displayIcon: 'DEFAULT',
    initiatedAt: now,
    status: ITransactionStatus.Unconfirmed,
    mayHaveSubmitted: true
  };
  const neverCommitted: ITransaction = {
    ...live,
    id: 'never-committed',
    status: ITransactionStatus.Failed,
    neverCommittedAt: now
  };
  const backup: ITransaction = {
    ...live,
    id: 'backup-row',
    restoredFromBackup: true
  };
  const priorNoteNames = Array.from({ length: 10 }, (_, index) => `note-${index}`);
  const priorNoteBytes = priorNoteNames.map(name => u8ToB64(new TextEncoder().encode(name)));
  const free = jest.fn();
  const previous = {
    ...retained,
    notes: priorNoteBytes,
    transfers: {
      [live.id]: codec.serializeRecoveryTransfer(live),
      [neverCommitted.id]: codec.serializeRecoveryTransfer(neverCommitted),
      [backup.id]: codec.serializeRecoveryTransfer(backup)
    }
  };
  mockJournal.read.mockResolvedValue(previous);
  mockSpendingHistory.toArray.mockResolvedValue([]);
  const save = mockJournal.retain.mockImplementation(async change => change(previous));
  jest
    .mocked(NoteFile.deserialize)
    .mockReset()
    .mockImplementation((bytes: Uint8Array) => {
      const text = new TextDecoder().decode(bytes);
      return {
        noteType: () => 'NoteWithProof',
        detailsCommitment: () => `commit-${text}`,
        noteId: () => undefined,
        free
      } as unknown as NoteFile;
    });
  mockClient.notes.listPage.mockResolvedValueOnce(
    priorNoteNames.map((name, index) => ({
      detailsCommitment: () => ({ toHex: () => `commit-${name}`, free }),
      isConsumed: () => true,
      nullifier: () => `null-${index}`,
      free
    }))
  );
  mockNullifierHeight.mockResolvedValue(42);

  await captureWalletAccounts(
    mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
    mockSession.accounts,
    () => {}
  );

  const saved = await save.mock.results[0]!.value;
  expect(Object.keys(saved.transfers)).toEqual([live.id]);
  expect(mockNullifierHeight).toHaveBeenCalledTimes(10);
  expect(saved.notes).toEqual([]);
});

it('stays paused if the verified rebuild cannot be written to the recovery journal', async () => {
  mockJournal.retain.mockRejectedValue(new DOMException('No space left', 'QuotaExceededError'));

  await expect(rebuildWalletStorage()).rejects.toThrow('No space left');

  expect(mockClient.accounts.get).toHaveBeenCalledWith(accountKey);
  expect(Repo.restoreRecoveryTransfers).toHaveBeenCalledWith(
    [],
    retained.limits,
    expect.any(Function),
    expect.any(Function),
    {
      observed: undefined,
      verified: retained.walletStoreGeneration,
      spendingSince: expect.any(Number),
      verifiedTransfers: new Map()
    }
  );
  expect(Repo.writeWalletStoreGeneration).not.toHaveBeenCalled();
  await expect(storageHealth.getWalletStorageFailure()).resolves.toBe(failureEpoch);
});

describe('rebuildWalletStorage when no prior journal exists', () => {
  const emptyJournal = { accounts: [], notes: [], transfers: {}, limits: [] };

  beforeEach(() => {
    mockJournal.read.mockResolvedValue(undefined);
    mockJournal.retain.mockImplementation(
      async (update: (data: typeof emptyJournal) => typeof emptyJournal, assertCurrent: () => void) => {
        assertCurrent();
        return update(emptyJournal);
      }
    );
  });

  it('preserves live verified accounts and private notes without fetching from chain or Guardian', async () => {
    const liveNoteBytes = Uint8Array.of(9, 10);
    const liveNoteFile = { serialize: () => liveNoteBytes, free: jest.fn() };
    const liveNoteRecord = {
      detailsCommitment: () => '0xnote1',
      id: () => 'note-id-1',
      isConsumed: () => false,
      recoveryNoteFile: () => liveNoteFile,
      free: jest.fn()
    };
    mockClient.notes.listPage.mockResolvedValueOnce([liveNoteRecord]);
    jest
      .mocked(NoteFile.deserialize)
      .mockReset()
      .mockReturnValue({
        noteType: () => 'NoteWithProof',
        detailsCommitment: () => '0xnote1',
        free: jest.fn()
      } as unknown as NoteFile);
    mockSpendingHistory.toArray.mockResolvedValue([]);
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(undefined);

    await expect(rebuildWalletStorage()).resolves.toEqual({
      verifiedAccounts: 1,
      expectedAccounts: 1,
      verifiedNotes: 1,
      expectedNotes: 1
    });

    expect(mockResetMidenClient).toHaveBeenCalledWith({ rpcUrl: 'https://node.invalid', usesCedarStore: false });
    expect(mockReloadOffscreenClient).toHaveBeenCalledWith({ rpcUrl: 'https://node.invalid', usesCedarStore: false });
    expect(Repo.checkRecoveryStoreCompatibility).not.toHaveBeenCalled();
    expect(Repo.writeWalletStoreGeneration).toHaveBeenCalledWith(expect.any(String));
    const saved = await mockJournal.retain.mock.results[0]!.value;
    expect(saved.accounts).toEqual([{ id: accountId, state: u8ToB64(accountBytes) }]);
    expect(saved.notes).toEqual([u8ToB64(liveNoteBytes)]);
    expect(saved.walletStoreGeneration).toEqual(expect.any(String));
    expect(mockClient.accounts.import).not.toHaveBeenCalled();
    expect(mockGuardianGetState).not.toHaveBeenCalled();
    await expect(storageHealth.getWalletStorageFailure()).resolves.toBeUndefined();
    expect(mockReportWalletStorageRecoveryFailed).not.toHaveBeenCalled();
  });

  it('fetches, verifies, restores, and journals a public account when the live store is empty', async () => {
    mockSession.accounts = [{ ...testAccount, isPublic: true }];
    mockClient.accounts.get.mockResolvedValueOnce(null).mockResolvedValueOnce(accountState);
    mockClient.accounts.import.mockResolvedValueOnce(accountState);
    mockSpendingHistory.toArray.mockResolvedValue([]);
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(undefined);

    await expect(rebuildWalletStorage()).resolves.toEqual({
      verifiedAccounts: 1,
      expectedAccounts: 1,
      verifiedNotes: 0,
      expectedNotes: 0
    });

    expect(mockClient.accounts.import).toHaveBeenCalledWith(accountId);
    expect(mockClient.accounts.insert).toHaveBeenCalledWith({ account: accountState, overwrite: true });
    expect(Repo.writeWalletStoreGeneration).toHaveBeenCalledWith(expect.any(String));
    const saved = await mockJournal.retain.mock.results[0]!.value;
    expect(saved.accounts).toEqual([{ id: accountId, state: u8ToB64(accountBytes) }]);
    await expect(storageHealth.getWalletStorageFailure()).resolves.toBeUndefined();
  });

  it('fetches, verifies, restores, and journals a Guardian account when the live store is empty', async () => {
    mockSession.accounts = [{ ...testAccount, type: WalletType.Guardian, coldPublicKey: 'aa'.repeat(32) }];
    mockClient.accounts.get.mockResolvedValueOnce(null).mockResolvedValueOnce(accountState);
    mockGuardianGetState.mockResolvedValueOnce({ stateJson: { data: u8ToB64(accountBytes) } });
    mockSpendingHistory.toArray.mockResolvedValue([]);
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(undefined);

    await expect(rebuildWalletStorage()).resolves.toEqual({
      verifiedAccounts: 1,
      expectedAccounts: 1,
      verifiedNotes: 0,
      expectedNotes: 0
    });

    expect(mockGuardianGetState).toHaveBeenCalledWith(accountId);
    expect(mockClient.accounts.insert).toHaveBeenCalledWith({ account: accountState, overwrite: true });
    await expect(storageHealth.getWalletStorageFailure()).resolves.toBeUndefined();
  });

  it('fails closed for a private non-Guardian account when no journal exists and the live store is empty', async () => {
    mockClient.accounts.get.mockResolvedValue(null);
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(undefined);

    await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
    expect(mockClient.accounts.insert).not.toHaveBeenCalled();
    expect(Repo.writeWalletStoreGeneration).not.toHaveBeenCalled();
    expect(mockJournal.retain).not.toHaveBeenCalled();
    await expect(storageHealth.getWalletStorageFailure()).resolves.toBe(failureEpoch);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_fetch', false);
  });

  it('fails closed when the live store is empty and chain state is absent', async () => {
    mockSession.accounts = [{ ...testAccount, isPublic: true }];
    mockClient.accounts.get.mockResolvedValue(null);
    mockClient.accounts.import.mockResolvedValueOnce({ ...accountState, isNew: () => true });
    jest.mocked(readAccountChainStates).mockResolvedValue(new Map([[accountId, { kind: 'absent' }]]));

    await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
    expect(mockClient.accounts.insert).not.toHaveBeenCalled();
    await expect(storageHealth.getWalletStorageFailure()).resolves.toBe(failureEpoch);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_verify', false);
  });

  it('fails closed if walletStoreGeneration changes before committing the initial journal', async () => {
    mockClient.notes.listPage.mockResolvedValueOnce([]);
    jest
      .mocked(Repo.readWalletStoreGeneration)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce('concurrent-generation');

    await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
    expect(mockJournal.retain).not.toHaveBeenCalled();
    await expect(storageHealth.getWalletStorageFailure()).resolves.toBe(failureEpoch);
  });

  it('fails closed when the wallet has no accounts', async () => {
    mockSession.accounts = [];

    await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
    await expect(storageHealth.getWalletStorageFailure()).resolves.toBe(failureEpoch);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_verify', false);
  });

  it('checks Dexie generation compatibility when observedGeneration exists without a journal', async () => {
    mockClient.notes.listPage.mockResolvedValueOnce([]);
    mockSpendingHistory.toArray.mockResolvedValue([]);
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue('existing-gen');

    await expect(rebuildWalletStorage()).resolves.toEqual({
      verifiedAccounts: 1,
      expectedAccounts: 1,
      verifiedNotes: 0,
      expectedNotes: 0
    });

    expect(Repo.checkRecoveryStoreCompatibility).toHaveBeenCalledWith(
      [],
      [],
      expect.any(Function),
      expect.any(Function),
      expect.objectContaining({ observed: 'existing-gen', verified: 'existing-gen' })
    );
  });
});

it('never calls getMidenClient or withWasmClientLock directly when offscreen client mode is enabled', async () => {
  mockRunsWasmInThisRealm = false;
  mockJournal.read.mockResolvedValueOnce({ ...retained, notes: [] }).mockResolvedValueOnce(retained);
  mockSpendingHistory.toArray.mockResolvedValue([]);
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(retained.walletStoreGeneration);
  mockProxyListRecoveryNoteFilesPage.mockImplementationOnce(async () => ({
    files: [],
    consumed: [],
    nextCursor: null
  }));
  mockProxyRestoreVerifiedRecoveryStore.mockImplementationOnce(async () => ({ verifiedAccounts: 1, verifiedNotes: 2 }));

  await captureWalletAccounts(
    mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
    mockSession.accounts,
    () => {}
  );
  await expect(rebuildWalletStorage()).resolves.toEqual({
    verifiedAccounts: 1,
    expectedAccounts: 1,
    verifiedNotes: 2,
    expectedNotes: 2
  });

  expect(mockGetMidenClient).not.toHaveBeenCalled();
  expect(mockWithWasmClientLock).not.toHaveBeenCalled();
  expect(mockProxyListRecoveryNoteFilesPage).toHaveBeenCalledTimes(1);
  expect(mockProxyRestoreVerifiedRecoveryStore).toHaveBeenCalledTimes(1);
});

it('reports the failing stage with hasRetainedJournal true when a retained rebuild fails', async () => {
  mockJournal.retain.mockRejectedValueOnce(new Error('disk full'));

  await expect(rebuildWalletStorage()).rejects.toThrow('disk full');
  expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('journal_write', true);
});

it('reports generation_mismatch and account_missing_in_store during capture', async () => {
  const flushAsync = () => new Promise(resolve => setTimeout(resolve, 0));
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce('other-generation');
  await captureWalletAccounts(
    mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
    mockSession.accounts,
    () => {}
  );
  await flushAsync();
  expect(mockReportWalletStorageUnavailable).toHaveBeenCalledWith('generation_mismatch');

  mockReportWalletStorageUnavailable.mockClear();
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce(retained.walletStoreGeneration);
  mockProxyGetAccount.mockResolvedValueOnce(null);
  await captureWalletAccounts(
    mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
    mockSession.accounts,
    () => {}
  );
  await flushAsync();
  expect(mockReportWalletStorageUnavailable).toHaveBeenCalledWith('account_missing_in_store');
});
