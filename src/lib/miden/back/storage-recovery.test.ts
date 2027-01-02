import { Account, NoteFile } from '@miden-sdk/miden-sdk/lazy';

import { u8ToB64 } from 'lib/shared/helpers';
import type { WalletAccount } from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

import type { RecoveryData } from './storage-journal';
import { ITransactionStatus, type ITransaction } from '../db/types';
import { readAccountChainStates } from '../guardian/recovery-verification';
import { WalletSigner } from '../guardian/signer';
import * as Repo from '../repo';
import type { SdkRecoveryStore } from '../sdk/store-name';
import { assessSpendingLimit } from '../spending-limits/policy';
import { TRANSACTION_ENGINE_RECOVERED_ERROR } from '../transaction/constants';
import { relayNoteIdsOf, relayRecipientOf } from '../transaction/helper';
import { RETRY_WINDOW_SECONDS } from '../transaction/note-delivery-window';
import { orderFromSavedRequest } from '../transaction/pinned-replay-check';
import { judgeSubmitEvidence } from '../transaction/reconcile-judge';
import { readsAsNotConfirmed } from '../transaction/submission-feedback';
import { NoteTypeEnum } from '../types';

const mockReportWalletStorageRecoveryFailed = jest.fn();
const mockReportWalletStorageUnavailable = jest.fn();
const mockGetWasmOrThrow = jest.fn(async () => ({}));
const mockGetAccountDetails = jest.fn();
const mockRpcClientFree = jest.fn();
let mockRunsWasmInThisRealm = true;
let mockNetworkName = 'mainnet';
let mockRpcUrl = 'https://node.invalid';
const mockProxyGetAccount = jest.fn();
const mockProxyListRecoveryNoteFilesPage = jest.fn();
const mockProxyImportPublicAccountBytes = jest.fn();
const mockProxyRestoreVerifiedRecoveryStore = jest.fn();
const mockGuardianGetState = jest.fn();
const mockGuardianSetSigner = jest.fn();
const mockCanonicalWalletAccountId = jest.fn((id: string) => id);

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  Account: { deserialize: jest.fn() },
  Endpoint: function MockEndpoint(url: string) {
    return { url };
  },
  getWasmOrThrow: () => mockGetWasmOrThrow(),
  NoteFile: { deserialize: jest.fn() },
  RpcClient: function MockRpcClient() {
    return {
      getAccountDetails: (...args: unknown[]) => mockGetAccountDetails(...args),
      free: () => mockRpcClientFree()
    };
  }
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
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveNetworkName: () => mockNetworkName,
  getEffectiveRpcUrl: () => mockRpcUrl
}));
jest.mock('lib/telemetry/storage-recovery-diagnostics', () => ({
  reportWalletStorageRecoveryFailed: (...args: unknown[]) => mockReportWalletStorageRecoveryFailed(...args),
  reportWalletStorageUnavailable: (...args: unknown[]) => mockReportWalletStorageUnavailable(...args)
}));
let mockIsExtension = false;
jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: () => mockIsExtension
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
let mockWithUnlockedError: unknown;
jest.mock('./store', () => ({
  withUnlocked: (run: (session: typeof mockSession) => Promise<unknown>) =>
    mockWithUnlockedError !== undefined ? Promise.reject(mockWithUnlockedError) : run(mockSession),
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
jest.mock('../sdk/helpers', () => ({
  canonicalWalletAccountId: (id: string) => mockCanonicalWalletAccountId(id),
  walletAccountIdToSdk: (id: string) => id
}));
jest.mock('../note-quarantine', () => ({
  getQuarantinedNoteIds: () => mockGetQuarantinedNoteIds(),
  getQuarantinedNoteCommitments: () => mockGetQuarantinedNoteCommitments()
}));
jest.mock('../repo', () => {
  const actual = jest.requireActual<typeof Repo>('../repo');
  return {
    checkRecoveryStoreCompatibility: jest.fn(),
    deserializeRecoveryTransfers: jest.fn(),
    hasActiveDelegatedDelivery: actual.hasActiveDelegatedDelivery,
    hasActiveNoteDelivery: actual.hasActiveNoteDelivery,
    hasDifferentRecoveryIdentity: actual.hasDifferentRecoveryIdentity,
    isUnresolvedRecoveryCrossing: actual.isUnresolvedRecoveryCrossing,
    needsRetainedRequestBytes: actual.needsRetainedRequestBytes,
    restoreRecoveryTransfers: jest.fn(),
    serializeRecoveryTransfer: jest.fn(),
    transactions: {
      get: (id: string) => mockGetTransaction(id),
      bulkGet: (ids: string[]) => mockBulkGetTransactions(ids),
      orderBy: () => ({ reverse: () => ({ limit: () => ({ toArray: async () => [] }) }) }),
      where: () => ({ aboveOrEqual: () => ({ filter: () => mockSpendingHistory }) })
    },
    spendingLimits: { toArray: () => mockListSpendingLimits() },
    readWalletStoreGeneration: jest.fn(),
    writeWalletStoreGeneration: jest.fn()
  };
});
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
const mockBulkGetTransactions = jest.fn<Promise<Array<ITransaction | undefined>>, [string[]]>();
const mockListSpendingLimits = jest.fn<Promise<unknown[]>, []>(async () => []);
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
const mockFetchSeedPhraseStatus = jest.fn<Promise<string>, []>(async () => 'stored');
const mockSignWord = jest.fn<Promise<string>, [string, string]>(async () => '0xsig');
const mockSession = {
  accounts: [testAccount],
  vault: {
    storageJournal: mockJournal,
    fetchSeedPhraseStatus: (...args: []) => mockFetchSeedPhraseStatus(...args),
    signWord: (pubkey: string, word: string) => mockSignWord(pubkey, word)
  }
};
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
let fitRecoveryDataToBudget: typeof import('./storage-recovery').fitRecoveryDataToBudget;
let rebuildWalletStorage: typeof import('./storage-recovery').rebuildWalletStorage;
let retainSpendingLimits: typeof import('./storage-recovery').retainSpendingLimits;
let retainWalletNotes: typeof import('./storage-recovery').retainWalletNotes;
let retainWalletTransfer: typeof import('./storage-recovery').retainWalletTransfer;
let readSubmitGateRecordFailureReason: typeof import('lib/telemetry/offscreen-guardian-diagnostics').readSubmitGateRecordFailureReason;
let storageHealth: typeof import('../storage-health');
let recoveryOps: typeof import('../sdk/storage-recovery-ops');

beforeAll(() => {
  // Jest's setup imports the real repo and storage health before this suite installs its storage mocks.
  jest.isolateModules(() => {
    ({
      captureWalletAccounts,
      fitRecoveryDataToBudget,
      rebuildWalletStorage,
      retainSpendingLimits,
      retainWalletNotes,
      retainWalletTransfer
    } = require('./storage-recovery'));
    ({ readSubmitGateRecordFailureReason } = require('lib/telemetry/offscreen-guardian-diagnostics'));
    storageHealth = require('../storage-health');
    recoveryOps = require('../sdk/storage-recovery-ops');
  });
});

beforeEach(() => {
  jest.resetAllMocks();
  mockCanonicalWalletAccountId.mockImplementation((id: string) => id);
  mockGetWasmOrThrow.mockResolvedValue({});
  mockRunsWasmInThisRealm = true;
  mockNetworkName = 'mainnet';
  mockRpcUrl = 'https://node.invalid';
  mockIsExtension = false;
  mockFetchSeedPhraseStatus.mockResolvedValue('stored');
  mockSignWord.mockResolvedValue('0xsig');
  jest.mocked(WalletSigner).mockImplementation(() => ({}) as WalletSigner);
  mockSession.accounts = [testAccount];
  mockProxyGetAccount.mockImplementation((id?: string) => mockClient.accounts.get(id));
  mockProxyListRecoveryNoteFilesPage.mockImplementation(
    (query: Parameters<typeof recoveryOps.readRecoveryNoteFilesPage>[1], assertLive: () => void) =>
      recoveryOps.readRecoveryNoteFilesPage(mockClient as never, query, assertLive)
  );
  mockProxyImportPublicAccountBytes.mockImplementation((id: string, assertLive: () => void) =>
    recoveryOps.fetchPublicAccountStateB64('https://node.invalid', id, assertLive)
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
  mockListSpendingLimits.mockResolvedValue([]);
  mockBulkGetTransactions.mockImplementation(ids => Promise.all(ids.map(id => mockGetTransaction(id))));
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

  jest
    .mocked(NoteFile.deserialize)
    .mockReturnValueOnce(pointer as unknown as NoteFile)
    .mockReturnValue(noteFile as unknown as NoteFile);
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
    const fetchedFree = jest.fn();
    mockSession.accounts = [{ ...testAccount, isPublic: true }];
    mockClient.accounts.get.mockResolvedValueOnce(null).mockResolvedValueOnce(accountState);
    mockGetAccountDetails.mockResolvedValueOnce({
      isPublic: () => true,
      account: () => accountState,
      free: fetchedFree
    });
    mockSpendingHistory.toArray.mockResolvedValue([]);
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(undefined);

    await expect(rebuildWalletStorage()).resolves.toEqual({
      verifiedAccounts: 1,
      expectedAccounts: 1,
      verifiedNotes: 0,
      expectedNotes: 0
    });

    expect(mockGetAccountDetails).toHaveBeenCalledWith(accountId);
    expect(mockClient.accounts.import).not.toHaveBeenCalled();
    expect(mockProxyImportPublicAccountBytes).toHaveBeenCalledWith(accountId, expect.any(Function));
    expect(mockWithWasmClientLock).toHaveBeenCalledTimes(2);
    expect(mockRpcClientFree).toHaveBeenCalledTimes(1);
    expect(fetchedFree).toHaveBeenCalledTimes(1);
    expect(mockClient.accounts.insert).toHaveBeenCalledWith({ account: accountState, overwrite: true });
    expect(mockGetWasmOrThrow.mock.invocationCallOrder[0]!).toBeLessThan(
      jest.mocked(Account.deserialize).mock.invocationCallOrder[0]!
    );
    expect(Repo.writeWalletStoreGeneration).toHaveBeenCalledWith(expect.any(String));
    const saved = await mockJournal.retain.mock.results[0]!.value;
    expect(saved.accounts).toEqual([{ id: accountId, state: u8ToB64(accountBytes) }]);
    await expect(storageHealth.getWalletStorageFailure()).resolves.toBeUndefined();
  });

  it('fails closed when the fetched public account details are private or missing', async () => {
    mockSession.accounts = [{ ...testAccount, isPublic: true }];
    mockClient.accounts.get.mockResolvedValue(null);
    mockGetAccountDetails.mockResolvedValueOnce({
      isPublic: () => false,
      account: () => undefined,
      free: jest.fn()
    });
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(undefined);

    await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
    expect(mockClient.accounts.import).not.toHaveBeenCalled();
    expect(mockClient.accounts.insert).not.toHaveBeenCalled();
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith(
      'account_fetch',
      false,
      'public_account_unavailable'
    );
  });

  it('preserves a live verified private account and notes while fetching only a missing public sibling', async () => {
    const privateId = 'private-account';
    const publicId = 'public-account';
    const privateBytes = Uint8Array.of(11, 12);
    const publicBytes = Uint8Array.of(13, 14);
    const liveNoteBytes = Uint8Array.of(15, 16);
    const privateState = {
      id: () => ({ toString: () => privateId }),
      serialize: () => privateBytes,
      to_commitment: () => ({ toHex: () => '0xpriv' }),
      free: jest.fn()
    };
    const publicState = {
      id: () => ({ toString: () => publicId }),
      serialize: () => publicBytes,
      to_commitment: () => ({ toHex: () => '0xpub' }),
      free: jest.fn()
    };
    mockSession.accounts = [
      { ...testAccount, publicKey: privateId, isPublic: false },
      { ...testAccount, publicKey: publicId, isPublic: true, hdIndex: 1 }
    ];
    jest.mocked(readAccountChainStates).mockResolvedValue(
      new Map([
        [privateId, { kind: 'deployed', commitment: '0xpriv' }],
        [publicId, { kind: 'deployed', commitment: '0xpub' }]
      ])
    );
    mockClient.accounts.get.mockImplementation(async (id: unknown) => {
      if (id === privateId) return privateState;
      if (id === publicId) return null;
      return publicState;
    });
    mockGetAccountDetails.mockResolvedValueOnce({
      isPublic: () => true,
      account: () => publicState,
      free: jest.fn()
    });
    jest
      .mocked(Account.deserialize)
      .mockReset()
      .mockReturnValue(publicState as unknown as Account);
    mockClient.notes.listPage.mockResolvedValueOnce([
      {
        detailsCommitment: () => '0xnote-priv',
        id: () => 'note-priv',
        isConsumed: () => false,
        recoveryNoteFile: () => ({ serialize: () => liveNoteBytes, free: jest.fn() }),
        free: jest.fn()
      }
    ]);
    jest
      .mocked(NoteFile.deserialize)
      .mockReset()
      .mockReturnValue({
        noteType: () => 'NoteWithProof',
        detailsCommitment: () => '0xnote-priv',
        free: jest.fn()
      } as unknown as NoteFile);
    mockSpendingHistory.toArray.mockResolvedValue([]);
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(undefined);

    await expect(rebuildWalletStorage()).resolves.toEqual({
      verifiedAccounts: 2,
      expectedAccounts: 2,
      verifiedNotes: 1,
      expectedNotes: 1
    });

    expect(mockGetAccountDetails).toHaveBeenCalledTimes(1);
    expect(mockGetAccountDetails).toHaveBeenCalledWith(publicId);
    expect(mockClient.accounts.insert).toHaveBeenCalledTimes(1);
    expect(mockClient.accounts.insert).toHaveBeenCalledWith({ account: publicState, overwrite: true });
    const saved = await mockJournal.retain.mock.results[0]!.value;
    expect(saved.accounts).toEqual([
      { id: privateId, state: u8ToB64(privateBytes) },
      { id: publicId, state: u8ToB64(publicBytes) }
    ]);
    expect(saved.notes).toEqual([u8ToB64(liveNoteBytes)]);
  });

  it('preserves a live undeployed Guardian account while refreshing a stale deployed sibling', async () => {
    const undeployedId = 'guardian-undeployed';
    const deployedId = 'guardian-deployed';
    const undeployedBytes = Uint8Array.of(21, 22);
    const refreshedBytes = Uint8Array.of(23, 24);
    const liveNoteBytes = Uint8Array.of(25, 26);
    const undeployedState = {
      id: () => ({ toString: () => undeployedId }),
      serialize: () => undeployedBytes,
      isNew: () => true,
      free: jest.fn()
    };
    const staleState = {
      id: () => ({ toString: () => deployedId }),
      to_commitment: () => ({ toHex: () => '0xstale' }),
      free: jest.fn()
    };
    const refreshedState = {
      id: () => ({ toString: () => deployedId }),
      serialize: () => refreshedBytes,
      to_commitment: () => ({ toHex: () => '0xfresh' }),
      free: jest.fn()
    };
    mockSession.accounts = [
      { ...testAccount, publicKey: undeployedId, type: WalletType.Guardian, coldPublicKey: 'aa'.repeat(32) },
      { ...testAccount, publicKey: deployedId, type: WalletType.Guardian, coldPublicKey: 'bb'.repeat(32), hdIndex: 1 }
    ];
    jest.mocked(readAccountChainStates).mockResolvedValue(
      new Map([
        [undeployedId, { kind: 'absent' }],
        [deployedId, { kind: 'deployed', commitment: '0xfresh' }]
      ])
    );
    mockClient.accounts.get.mockImplementation(async (id: unknown) => {
      if (id === undeployedId) return undeployedState;
      if (id === deployedId) return staleState;
      return refreshedState;
    });
    mockGuardianGetState.mockResolvedValueOnce({ stateJson: { data: u8ToB64(refreshedBytes) } });
    jest
      .mocked(Account.deserialize)
      .mockReset()
      .mockReturnValue(refreshedState as unknown as Account);
    mockClient.notes.listPage.mockResolvedValueOnce([
      {
        detailsCommitment: () => '0xnote-g',
        id: () => 'note-g',
        isConsumed: () => false,
        recoveryNoteFile: () => ({ serialize: () => liveNoteBytes, free: jest.fn() }),
        free: jest.fn()
      }
    ]);
    jest
      .mocked(NoteFile.deserialize)
      .mockReset()
      .mockReturnValue({
        noteType: () => 'NoteWithProof',
        detailsCommitment: () => '0xnote-g',
        free: jest.fn()
      } as unknown as NoteFile);
    mockSpendingHistory.toArray.mockResolvedValue([]);
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(undefined);

    await expect(rebuildWalletStorage()).resolves.toEqual({
      verifiedAccounts: 2,
      expectedAccounts: 2,
      verifiedNotes: 1,
      expectedNotes: 1
    });

    expect(mockGuardianGetState).toHaveBeenCalledTimes(1);
    expect(mockGuardianGetState).toHaveBeenCalledWith(deployedId);
    expect(mockClient.accounts.insert).toHaveBeenCalledTimes(1);
    expect(mockClient.accounts.insert).toHaveBeenCalledWith({ account: refreshedState, overwrite: true });
    const saved = await mockJournal.retain.mock.results[0]!.value;
    expect(saved.accounts).toEqual([
      { id: undeployedId, state: u8ToB64(undeployedBytes) },
      { id: deployedId, state: u8ToB64(refreshedBytes) }
    ]);
    expect(saved.notes).toEqual([u8ToB64(liveNoteBytes)]);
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
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_fetch', false, 'no_guardian_key');
  });

  it('fails closed when the live store is empty and chain state is absent', async () => {
    mockSession.accounts = [{ ...testAccount, isPublic: true }];
    mockClient.accounts.get.mockResolvedValue(null);
    mockGetAccountDetails.mockResolvedValueOnce({
      isPublic: () => true,
      account: () => ({ ...accountState, isNew: () => true }),
      free: jest.fn()
    });
    jest.mocked(readAccountChainStates).mockResolvedValue(new Map([[accountId, { kind: 'absent' }]]));

    await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
    expect(mockClient.accounts.insert).not.toHaveBeenCalled();
    await expect(storageHealth.getWalletStorageFailure()).resolves.toBe(failureEpoch);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_verify', false, 'account_absent');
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
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_verify', false, 'storage_error');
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

it('rebuilds without a prior journal in offscreen mode without calling getMidenClient or withWasmClientLock', async () => {
  mockRunsWasmInThisRealm = false;
  const liveId = 'live-account';
  const publicId = 'public-account';
  const liveBytes = Uint8Array.of(31, 32);
  const publicBytes = Uint8Array.of(33, 34);
  const liveState = {
    id: () => ({ toString: () => liveId }),
    serialize: () => liveBytes,
    to_commitment: () => ({ toHex: () => '0xlive' }),
    free: jest.fn()
  };
  const publicState = {
    id: () => ({ toString: () => publicId }),
    serialize: () => publicBytes,
    to_commitment: () => ({ toHex: () => '0xpub' }),
    free: jest.fn()
  };
  mockSession.accounts = [
    { ...testAccount, publicKey: liveId, isPublic: false },
    { ...testAccount, publicKey: publicId, isPublic: true, hdIndex: 1 }
  ];
  mockJournal.read.mockResolvedValueOnce(undefined);
  mockJournal.retain.mockImplementationOnce(
    async (update: (data: typeof retained) => typeof retained, assertCurrent: () => void) => {
      assertCurrent();
      return update({ accounts: [], notes: [], transfers: {}, limits: [], walletStoreGeneration: undefined } as never);
    }
  );
  jest.mocked(readAccountChainStates).mockResolvedValueOnce(
    new Map([
      [liveId, { kind: 'deployed', commitment: '0xlive' }],
      [publicId, { kind: 'deployed', commitment: '0xpub' }]
    ])
  );
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(undefined);
  mockProxyGetAccount.mockImplementation(async (id: string) => (id === liveId ? liveState : null));
  mockProxyListRecoveryNoteFilesPage.mockImplementationOnce(async () => ({
    files: [],
    consumed: [],
    nextCursor: null
  }));
  mockProxyImportPublicAccountBytes.mockResolvedValueOnce(u8ToB64(publicBytes));
  jest
    .mocked(Account.deserialize)
    .mockReset()
    .mockReturnValue(publicState as unknown as Account);
  mockProxyRestoreVerifiedRecoveryStore.mockImplementationOnce(async () => ({ verifiedAccounts: 1, verifiedNotes: 0 }));
  mockSpendingHistory.toArray.mockResolvedValue([]);

  await expect(rebuildWalletStorage()).resolves.toEqual({
    verifiedAccounts: 2,
    expectedAccounts: 2,
    verifiedNotes: 0,
    expectedNotes: 0
  });
  expect(mockGetMidenClient).not.toHaveBeenCalled();
  expect(mockWithWasmClientLock).not.toHaveBeenCalled();
  expect(mockProxyGetAccount).toHaveBeenCalledTimes(2);
  expect(mockProxyListRecoveryNoteFilesPage).toHaveBeenCalledTimes(1);
  expect(mockProxyImportPublicAccountBytes).toHaveBeenCalledWith(publicId, expect.any(Function));
  expect(mockProxyRestoreVerifiedRecoveryStore).toHaveBeenCalledTimes(1);
});

it('normalizes 0x-prefixed and mixed-case commitments for consumed retained notes and quarantine filtering', async () => {
  const free = jest.fn();
  const page = await recoveryOps.readRecoveryNoteFilesPage(
    {
      notes: {
        listPage: async () => [
          {
            detailsCommitment: () => ({ toHex: () => '0xAbCd1234', free }),
            id: () => '0xNoteA',
            isConsumed: () => true,
            nullifier: () => '0xnull1',
            free
          },
          {
            detailsCommitment: () => ({ toHex: () => '0xDeAdBeEf', free }),
            id: () => '0xQuArId',
            isConsumed: () => false,
            recoveryNoteFile: () => {
              throw new Error('quarantined note should be skipped');
            },
            free
          },
          {
            detailsCommitment: () => ({ toHex: () => 'CaFe0001', free }),
            id: () => '0xOtherId',
            isConsumed: () => false,
            recoveryNoteFile: () => {
              throw new Error('quarantined commitment should be skipped');
            },
            free
          }
        ]
      }
    } as never,
    {
      after: null,
      retainedIdentities: ['abcd1234'],
      quarantinedIds: ['qUaRiD'],
      quarantinedCommitments: ['0xcafe0001']
    },
    () => {}
  );
  expect(page).toEqual({
    files: [],
    consumed: [['abcd1234', '0xnull1']],
    nextCursor: null
  });
});

it('frees inserted Account handles and intermediate verify handles in restoreVerifiedRecoveryStoreInClient', async () => {
  const insertedFree = jest.fn();
  const insertedState = { free: insertedFree };
  const desiredIdFree = jest.fn();
  const desiredId = { toString: () => accountId, free: desiredIdFree };
  const actualCommitFree = jest.fn();
  const desiredCommitFree = jest.fn();
  const actualFree = jest.fn();
  const desiredFree = jest.fn();
  const actualState = {
    to_commitment: () => ({ toHex: () => '0xabc', free: actualCommitFree }),
    free: actualFree
  };
  const desiredState = {
    id: () => desiredId,
    to_commitment: () => ({ toHex: () => '0xabc', free: desiredCommitFree }),
    free: desiredFree
  };
  const noteIdFree = jest.fn();
  const noteFileWithHandle = {
    noteType: () => 'NoteWithProof',
    noteId: () => ({ toString: () => 'n-1', free: noteIdFree }),
    free: jest.fn()
  };

  jest
    .mocked(Account.deserialize)
    .mockReset()
    .mockReturnValueOnce(insertedState as unknown as Account)
    .mockReturnValueOnce(desiredState as unknown as Account);
  jest
    .mocked(NoteFile.deserialize)
    .mockReset()
    .mockReturnValueOnce(noteFileWithHandle as unknown as NoteFile);
  mockClient.accounts.insert.mockResolvedValueOnce(undefined);
  mockClient.accounts.get.mockResolvedValueOnce(actualState);
  mockClient.notes.import.mockReset().mockResolvedValueOnce('imported-1');
  mockClient.notes.list.mockResolvedValueOnce([{ free: jest.fn() }]);

  await expect(
    recoveryOps.restoreVerifiedRecoveryStoreInClient(
      mockClient as never,
      { accountStatesB64: [u8ToB64(accountBytes)], noteFilesB64: [u8ToB64(noteBytes)] },
      () => {}
    )
  ).resolves.toEqual({ verifiedAccounts: 1, verifiedNotes: 1 });

  expect(insertedFree).toHaveBeenCalledTimes(1);
  expect(noteIdFree).toHaveBeenCalledTimes(1);
  expect(desiredIdFree).toHaveBeenCalledTimes(1);
  expect(actualCommitFree).toHaveBeenCalledTimes(1);
  expect(desiredCommitFree).toHaveBeenCalledTimes(1);
  expect(actualFree).toHaveBeenCalledTimes(1);
  expect(desiredFree).toHaveBeenCalledTimes(1);
});

it('skips state.free on WASM trap in captureWalletAccounts and attributes getWasmOrThrow failures outside chain_read', async () => {
  const trap = new WebAssembly.RuntimeError('serialize trap');
  const badFree = jest.fn(() => {
    throw new Error('secondary free error');
  });
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce(retained.walletStoreGeneration);
  mockProxyGetAccount.mockResolvedValueOnce({
    serialize: () => {
      throw trap;
    },
    free: badFree
  });
  await expect(
    captureWalletAccounts(
      mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
      mockSession.accounts,
      () => {}
    )
  ).rejects.toBe(trap);
  expect(badFree).not.toHaveBeenCalled();

  const wasmInitError = new Error('wasm init failed');
  mockGetWasmOrThrow.mockRejectedValueOnce(wasmInitError);
  await expect(rebuildWalletStorage()).rejects.toBe(wasmInitError);
  expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_verify', true, 'unknown');
  expect(Repo.checkRecoveryStoreCompatibility).not.toHaveBeenCalled();
  expect(mockResetMidenClient).not.toHaveBeenCalled();
  expect(mockReloadOffscreenClient).not.toHaveBeenCalled();
  expect(readAccountChainStates).not.toHaveBeenCalled();
});

it('reports live_store_check with hasRetainedJournal false when getWasmOrThrow rejects without a journal', async () => {
  const wasmInitError = new Error('wasm init failed without journal');
  mockJournal.read.mockResolvedValueOnce(undefined);
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce('existing-gen');
  mockGetWasmOrThrow.mockRejectedValueOnce(wasmInitError);

  await expect(rebuildWalletStorage()).rejects.toBe(wasmInitError);
  expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('live_store_check', false, 'unknown');
  expect(Repo.checkRecoveryStoreCompatibility).not.toHaveBeenCalled();
  expect(mockResetMidenClient).not.toHaveBeenCalled();
  expect(mockReloadOffscreenClient).not.toHaveBeenCalled();
  expect(readAccountChainStates).not.toHaveBeenCalled();
});

it('omits a retained note that reports already been consumed while keeping other import errors fatal', async () => {
  jest
    .mocked(NoteFile.deserialize)
    .mockReset()
    .mockReturnValueOnce({ noteType: () => 'NoteWithProof', noteId: () => 'n-spent', free: jest.fn() } as never)
    .mockReturnValueOnce({ noteType: () => 'NoteWithProof', noteId: () => 'n-live', free: jest.fn() } as never);
  mockClient.notes.import
    .mockReset()
    .mockRejectedValueOnce(new Error('note has already been consumed'))
    .mockResolvedValueOnce('live-imported');
  mockClient.notes.list.mockResolvedValueOnce([{ free: jest.fn() }]);

  await expect(
    recoveryOps.restoreVerifiedRecoveryStoreInClient(
      mockClient as never,
      { accountStatesB64: [u8ToB64(accountBytes)], noteFilesB64: [u8ToB64(noteBytes), u8ToB64(noteDetailsBytes)] },
      () => {}
    )
  ).resolves.toEqual({ verifiedAccounts: 1, verifiedNotes: 1 });

  jest
    .mocked(NoteFile.deserialize)
    .mockReset()
    .mockReturnValueOnce({ noteType: () => 'NoteWithProof', noteId: () => 'n-fail', free: jest.fn() } as never);
  const fatalError = new Error('constraint violation: already exists');
  mockClient.notes.import.mockReset().mockRejectedValueOnce(fatalError);
  await expect(
    recoveryOps.restoreVerifiedRecoveryStoreInClient(
      mockClient as never,
      { accountStatesB64: [], noteFilesB64: [u8ToB64(noteBytes)] },
      () => {}
    )
  ).rejects.toBe(fatalError);
});

it('does not report recovery failure when the wallet is locked before entering withUnlocked', async () => {
  const lockedErr = Object.assign(new Error('Wallet is locked'), { reason: 'locked' });
  mockWithUnlockedError = lockedErr;
  try {
    await expect(rebuildWalletStorage()).rejects.toBe(lockedErr);
    expect(mockReportWalletStorageRecoveryFailed).not.toHaveBeenCalled();
  } finally {
    mockWithUnlockedError = undefined;
  }
});

it('reports the failing stage with hasRetainedJournal true when a retained rebuild fails', async () => {
  mockJournal.retain.mockRejectedValueOnce(new Error('disk full'));

  await expect(rebuildWalletStorage()).rejects.toThrow('disk full');
  expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('journal_write', true, 'unknown', 'unknown');
});

it('calls getWasmOrThrow before Account.deserialize on retained rebuild', async () => {
  await expect(rebuildWalletStorage()).resolves.toEqual({
    expectedAccounts: 1,
    verifiedAccounts: 1,
    expectedNotes: 2,
    verifiedNotes: 2
  });

  expect(mockGetWasmOrThrow.mock.invocationCallOrder[0]!).toBeLessThan(
    jest.mocked(Account.deserialize).mock.invocationCallOrder[0]!
  );
});

it('does not report recovery failure when cancelled by missing failure or vault lock', async () => {
  mockStorage.delete(storageHealth.WALLET_STORAGE_FAILURE_KEY);
  await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
  expect(mockReportWalletStorageRecoveryFailed).not.toHaveBeenCalled();

  mockStorage.set(storageHealth.WALLET_STORAGE_FAILURE_KEY, failureEpoch);
  const originalVault = mockSession.vault;
  mockJournal.read.mockImplementationOnce(async () => {
    mockSession.vault = { ...originalVault };
    return retained;
  });
  try {
    await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
    expect(mockReportWalletStorageRecoveryFailed).not.toHaveBeenCalled();
  } finally {
    mockSession.vault = originalVault;
  }
});

it('preserves primary WASM traps and frees remaining note records when earlier free throws', async () => {
  const secondFree = jest.fn();
  const trap = new WebAssembly.RuntimeError('unreachable');
  mockClient.notes.listPage.mockResolvedValueOnce([
    {
      detailsCommitment: () => '0xnote1',
      id: () => 'note-1',
      isConsumed: () => false,
      recoveryNoteFile: () => {
        throw trap;
      },
      free: jest.fn(() => {
        throw new Error('secondary free error');
      })
    },
    {
      detailsCommitment: () => '0xnote2',
      id: () => 'note-2',
      isConsumed: () => false,
      recoveryNoteFile: () => undefined,
      free: secondFree
    }
  ]);

  await expect(
    recoveryOps.readRecoveryNoteFilesPage(
      mockClient as never,
      {
        after: null,
        retainedIdentities: [],
        quarantinedIds: [],
        quarantinedCommitments: []
      },
      () => {}
    )
  ).rejects.toBe(trap);
  expect(secondFree).not.toHaveBeenCalled();

  const cleanupError = new Error('first free failed');
  const thirdFree = jest.fn();
  mockClient.notes.listPage.mockResolvedValueOnce([
    {
      detailsCommitment: () => '0xnote1',
      id: () => 'note-1',
      isConsumed: () => false,
      recoveryNoteFile: () => undefined,
      free: jest.fn(() => {
        throw cleanupError;
      })
    },
    {
      detailsCommitment: () => '0xnote2',
      id: () => 'note-2',
      isConsumed: () => false,
      recoveryNoteFile: () => undefined,
      free: thirdFree
    }
  ]);

  await expect(
    recoveryOps.readRecoveryNoteFilesPage(
      mockClient as never,
      {
        after: null,
        retainedIdentities: [],
        quarantinedIds: [],
        quarantinedCommitments: []
      },
      () => {}
    )
  ).rejects.toBe(cleanupError);
  expect(thirdFree).toHaveBeenCalledTimes(1);

  const cleanupTrap = new WebAssembly.RuntimeError('cleanup unreachable');
  const skippedAfterTrap = jest.fn();
  mockClient.notes.listPage.mockResolvedValueOnce([
    {
      detailsCommitment: () => '0xnote1',
      id: () => 'note-1',
      isConsumed: () => false,
      recoveryNoteFile: () => undefined,
      free: jest.fn(() => {
        throw cleanupTrap;
      })
    },
    {
      detailsCommitment: () => '0xnote2',
      id: () => 'note-2',
      isConsumed: () => false,
      recoveryNoteFile: () => undefined,
      free: skippedAfterTrap
    }
  ]);

  await expect(
    recoveryOps.readRecoveryNoteFilesPage(
      mockClient as never,
      {
        after: null,
        retainedIdentities: [],
        quarantinedIds: [],
        quarantinedCommitments: []
      },
      () => {}
    )
  ).rejects.toBe(cleanupTrap);
  expect(skippedAfterTrap).not.toHaveBeenCalled();

  const nonTrapPrimary = new Error('primary non-trap');
  const skippedAfterTrapWithPrimary = jest.fn();
  mockClient.notes.listPage.mockResolvedValueOnce([
    {
      detailsCommitment: () => '0xnote1',
      id: () => 'note-1',
      isConsumed: () => false,
      recoveryNoteFile: () => {
        throw nonTrapPrimary;
      },
      free: jest.fn(() => {
        throw cleanupTrap;
      })
    },
    {
      detailsCommitment: () => '0xnote2',
      id: () => 'note-2',
      isConsumed: () => false,
      recoveryNoteFile: () => undefined,
      free: skippedAfterTrapWithPrimary
    }
  ]);

  await expect(
    recoveryOps.readRecoveryNoteFilesPage(
      mockClient as never,
      {
        after: null,
        retainedIdentities: [],
        quarantinedIds: [],
        quarantinedCommitments: []
      },
      () => {}
    )
  ).rejects.toBe(cleanupTrap);
  expect(skippedAfterTrapWithPrimary).not.toHaveBeenCalled();
});

it('observes SDK QuotaExceededError during capture and marks generation_mismatch during retain', async () => {
  const flushAsync = () => new Promise(resolve => setTimeout(resolve, 0));
  const quotaError = new DOMException('Quota exceeded', 'QuotaExceededError');
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce(retained.walletStoreGeneration);
  mockProxyGetAccount.mockRejectedValueOnce(quotaError);

  await expect(
    captureWalletAccounts(
      mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
      mockSession.accounts,
      () => {}
    )
  ).rejects.toBe(quotaError);
  await flushAsync();
  expect(mockReportWalletStorageUnavailable).toHaveBeenCalledWith('sdk_indexeddb_failure', {
    site: 'recovery_capture',
    kind: 'quota'
  });
  const failureAfterObserve = await storageHealth.getWalletStorageFailure();
  mockReportWalletStorageUnavailable.mockClear();
  await storageHealth.markWalletStorageUnavailable('journal_write_failed', quotaError);
  await flushAsync();
  expect(mockReportWalletStorageUnavailable).not.toHaveBeenCalled();
  await expect(storageHealth.getWalletStorageFailure()).resolves.toBe(failureAfterObserve);

  storageHealth.observeWalletStorageError(new Error('wrapped cause', { cause: quotaError }), 'unknown');
  storageHealth.observeWalletStorageError({ inner: quotaError }, 'unknown');
  await flushAsync();
  expect(mockReportWalletStorageUnavailable).not.toHaveBeenCalled();
  await expect(storageHealth.getWalletStorageFailure()).resolves.toBe(failureAfterObserve);

  mockReportWalletStorageUnavailable.mockClear();
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce(retained.walletStoreGeneration);
  mockJournal.read.mockResolvedValueOnce({ ...retained, walletStoreGeneration: retained.walletStoreGeneration });
  mockJournal.retain.mockImplementationOnce(
    async (update: (data: typeof retained) => typeof retained, assertCurrent: () => void) => {
      assertCurrent();
      return update({ ...retained, walletStoreGeneration: 'concurrent-other-generation' });
    }
  );
  await expect(
    captureWalletAccounts(
      mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
      mockSession.accounts,
      () => {}
    )
  ).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
  await flushAsync();
  expect(mockReportWalletStorageUnavailable).toHaveBeenCalledWith('generation_mismatch', {
    site: 'retain_generation_check',
    generationMismatchKind: 'journal_changed_during_retain'
  });
});

it('reports journal_changed_during_retain when rebuildWalletStorage without a journal hits a retain generation conflict', async () => {
  const flushAsync = () => new Promise(resolve => setTimeout(resolve, 0));
  mockReportWalletStorageUnavailable.mockClear();
  mockReportWalletStorageRecoveryFailed.mockClear();
  const liveId = testAccount.publicKey;
  const liveState = {
    id: () => ({ toString: () => liveId }),
    to_commitment: () => ({ toHex: () => '0xlive' }),
    isNew: () => false,
    serialize: () => accountBytes,
    free: jest.fn()
  };
  mockJournal.read.mockResolvedValueOnce(undefined);
  mockJournal.retain.mockImplementationOnce(
    async (update: (data: typeof retained) => typeof retained, assertCurrent: () => void) => {
      assertCurrent();
      return update({ ...retained, walletStoreGeneration: 'concurrent-other-generation' });
    }
  );
  jest
    .mocked(readAccountChainStates)
    .mockResolvedValueOnce(new Map([[liveId, { kind: 'deployed', commitment: '0xlive' }]]));
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(undefined);
  mockProxyGetAccount.mockResolvedValueOnce(liveState);
  mockProxyListRecoveryNoteFilesPage.mockImplementationOnce(async () => ({
    files: [],
    consumed: [],
    nextCursor: null
  }));
  await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
  await flushAsync();
  expect(mockReportWalletStorageUnavailable).toHaveBeenCalledWith('generation_mismatch', {
    site: 'retain_generation_check',
    generationMismatchKind: 'journal_changed_during_retain'
  });
  expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith(
    'journal_write',
    false,
    'storage_error',
    'generation_mismatch'
  );
});

it('reports journal_write sub-steps across no-journal and retained rebuild failures', async () => {
  type JournalSnapshot = Omit<typeof retained, 'walletStoreGeneration'> & { walletStoreGeneration?: string };
  const liveId = testAccount.publicKey;
  const setupNoJournal = (
    retainImpl: (
      update: (data: JournalSnapshot) => Promise<JournalSnapshot>,
      assertCurrent: () => void,
      onFailureStep?: (next: string) => void
    ) => Promise<unknown> = async (update, assertCurrent) => {
      assertCurrent();
      return update({ ...retained, notes: [], transfers: {}, limits: [], walletStoreGeneration: undefined });
    }
  ) => {
    mockReportWalletStorageRecoveryFailed.mockClear();
    mockReportWalletStorageUnavailable.mockClear();
    mockJournal.read.mockResolvedValueOnce(undefined);
    jest
      .mocked(readAccountChainStates)
      .mockResolvedValueOnce(new Map([[liveId, { kind: 'deployed', commitment: '0xlive' }]]));
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(undefined);
    mockProxyGetAccount.mockResolvedValueOnce({
      id: () => ({ toString: () => liveId }),
      to_commitment: () => ({ toHex: () => '0xlive' }),
      isNew: () => false,
      serialize: () => accountBytes,
      free: jest.fn()
    });
    mockListSpendingLimits.mockResolvedValue([]);
    mockBulkGetTransactions.mockImplementation(ids => Promise.all(ids.map(id => mockGetTransaction(id))));
    mockSpendingHistory.toArray.mockResolvedValue([]);
    mockProxyListRecoveryNoteFilesPage.mockImplementationOnce(async () => ({
      files: [],
      consumed: [],
      nextCursor: null
    }));
    mockJournal.retain.mockImplementationOnce(retainImpl);
  };

  // dexie_read
  setupNoJournal();
  mockListSpendingLimits.mockRejectedValueOnce(new Error('dexie limits read failed'));
  await expect(rebuildWalletStorage()).rejects.toThrow('dexie limits read failed');
  expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('journal_write', false, 'unknown', 'dexie_read');

  // serialize (serializeRecoveryTransfer failure on captured transfer row)
  setupNoJournal(async (update, assertCurrent) => {
    assertCurrent();
    return update({
      ...retained,
      notes: [],
      transfers: {},
      limits: [],
      walletStoreGeneration: undefined
    });
  });
  mockSpendingHistory.toArray.mockResolvedValueOnce([{ id: 'bad-tx', accountId } as ITransaction]);
  jest.mocked(Repo.serializeRecoveryTransfer).mockImplementationOnce(() => {
    throw new Error('no-journal serialize failed');
  });
  await expect(rebuildWalletStorage()).rejects.toThrow('no-journal serialize failed');
  expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('journal_write', false, 'unknown', 'serialize');

  // note_parse
  setupNoJournal(async (update, assertCurrent) => {
    assertCurrent();
    return update({
      ...retained,
      notes: [u8ToB64(noteBytes)],
      transfers: {},
      limits: [],
      walletStoreGeneration: undefined
    });
  });
  jest
    .mocked(NoteFile.deserialize)
    .mockReset()
    .mockImplementationOnce(() => {
      throw new Error('bad note bytes');
    });
  await expect(rebuildWalletStorage()).rejects.toThrow('bad note bytes');
  expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('journal_write', false, 'unknown', 'note_parse');

  // reset to unknown after mergeRecoveredNotes succeeds and before retain throws
  setupNoJournal(async (update, assertCurrent) => {
    assertCurrent();
    await update({ ...retained, notes: [], transfers: {}, limits: [], walletStoreGeneration: undefined });
    throw new Error('unmapped post-change failure');
  });
  await expect(rebuildWalletStorage()).rejects.toThrow('unmapped post-change failure');
  expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('journal_write', false, 'unknown', 'unknown');

  // retain-reported steps forwarded via onFailureStep
  for (const step of ['journal_capacity', 'journal_encrypt', 'storage_write', 'readback_mismatch'] as const) {
    setupNoJournal(async (_update, assertCurrent, onFailureStep) => {
      assertCurrent();
      onFailureStep?.(step);
      throw new Error(`retain ${step}`);
    });
    await expect(rebuildWalletStorage()).rejects.toThrow(`retain ${step}`);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('journal_write', false, 'unknown', step);
  }

  // non-journal_write stage omits 4th argument
  mockReportWalletStorageRecoveryFailed.mockClear();
  mockJournal.read.mockRejectedValueOnce(new Error('journal read exploded'));
  await expect(rebuildWalletStorage()).rejects.toThrow('journal read exploded');
  expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('journal_read', false, 'unknown');
  expect(mockReportWalletStorageRecoveryFailed.mock.calls[0]).toHaveLength(3);
});

it('reports serialize and post-change unknown on retained rebuild journal_write failures', async () => {
  mockReportWalletStorageRecoveryFailed.mockClear();
  jest.mocked(Repo.restoreRecoveryTransfers).mockResolvedValueOnce({
    limits: retained.limits,
    transfers: [{ id: 'tx-ser-retained' } as ITransaction]
  });
  jest.mocked(Repo.serializeRecoveryTransfer).mockImplementationOnce(() => {
    throw new Error('retained serialize failed');
  });
  await expect(rebuildWalletStorage()).rejects.toThrow('retained serialize failed');
  expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('journal_write', true, 'unknown', 'serialize');
});

it('resets journalStep to unknown after retained change callback returns before retain throws', async () => {
  mockReportWalletStorageRecoveryFailed.mockClear();
  jest.mocked(Repo.restoreRecoveryTransfers).mockResolvedValueOnce({
    limits: retained.limits,
    transfers: [{ id: 'tx-ser-ok' } as ITransaction]
  });
  jest.mocked(Repo.serializeRecoveryTransfer).mockReturnValueOnce('{"id":"tx-ser-ok"}');
  mockJournal.retain.mockImplementationOnce(
    async (update: (data: typeof retained) => typeof retained, assertCurrent: () => void) => {
      assertCurrent();
      update(retained);
      throw new Error('retained post-change failure');
    }
  );
  await expect(rebuildWalletStorage()).rejects.toThrow('retained post-change failure');
  expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('journal_write', true, 'unknown', 'unknown');
});

it('reports generation_mismatch and account_missing_in_store during capture', async () => {
  const flushAsync = () => new Promise(resolve => setTimeout(resolve, 0));
  mockReportWalletStorageUnavailable.mockClear();
  const rawAccount = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
  const rawDigest = '0x' + 'aa'.repeat(32);
  const ioError = new DOMException(
    `backing store I/O error for ${rawAccount} ${rawDigest} amount 42000 /tmp/wallet.db`,
    'UnknownError'
  );
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce(retained.walletStoreGeneration);
  mockProxyGetAccount.mockRejectedValueOnce(ioError);
  await expect(
    captureWalletAccounts(
      mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
      mockSession.accounts,
      () => {}
    )
  ).rejects.toBe(ioError);
  await flushAsync();
  expect(mockReportWalletStorageUnavailable).toHaveBeenCalledWith('sdk_indexeddb_failure', {
    site: 'recovery_capture',
    kind: 'io'
  });
  const reportedText = JSON.stringify(mockReportWalletStorageUnavailable.mock.calls);
  expect(reportedText).not.toContain(rawAccount);
  expect(reportedText).not.toContain(rawDigest);
  expect(reportedText).not.toContain('42000');
  expect(reportedText).not.toContain('/tmp/wallet.db');

  mockReportWalletStorageUnavailable.mockClear();
  const rawGeneration = 'other-generation-mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce(rawGeneration);
  await captureWalletAccounts(
    mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
    mockSession.accounts,
    () => {}
  );
  await flushAsync();
  expect(mockReportWalletStorageUnavailable).toHaveBeenCalledWith('generation_mismatch', {
    site: 'capture_generation_check',
    generationMismatchKind: 'stored_diverged'
  });
  expect(JSON.stringify(mockReportWalletStorageUnavailable.mock.calls)).not.toContain(rawGeneration);

  mockReportWalletStorageUnavailable.mockClear();
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce(undefined);
  await captureWalletAccounts(
    mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
    mockSession.accounts,
    () => {}
  );
  await flushAsync();
  expect(mockReportWalletStorageUnavailable).toHaveBeenCalledWith('generation_mismatch', {
    site: 'capture_generation_check',
    generationMismatchKind: 'stored_missing'
  });

  mockReportWalletStorageUnavailable.mockClear();
  jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce('');
  await captureWalletAccounts(
    mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
    mockSession.accounts,
    () => {}
  );
  await flushAsync();
  expect(mockReportWalletStorageUnavailable).toHaveBeenCalledWith('generation_mismatch', {
    site: 'capture_generation_check',
    generationMismatchKind: 'stored_missing'
  });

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

describe('fetchPublicAccountStateB64 RpcClient lifetime', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('defers rpc.free until a timed-out getAccountDetails resolves and frees the late result', async () => {
    const lateFree = jest.fn();
    let resolveLate!: (value: { isPublic: () => boolean; account: () => undefined; free: () => void }) => void;
    mockGetAccountDetails.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveLate = resolve;
        })
    );

    const outcome = recoveryOps
      .fetchPublicAccountStateB64('https://node.invalid', accountId, () => {})
      .catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(15_000);
    const err = await outcome;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('RpcTimeoutError');
    expect(mockRpcClientFree).not.toHaveBeenCalled();

    resolveLate({ isPublic: () => true, account: () => undefined, free: lateFree });
    await Promise.resolve();
    await Promise.resolve();
    expect(lateFree).toHaveBeenCalledTimes(1);
    expect(mockRpcClientFree).toHaveBeenCalledTimes(1);
  });

  it('defers rpc.free on timeout until late non-trap rejection and skips free on late WASM trap', async () => {
    let rejectLate!: (error: unknown) => void;
    mockGetAccountDetails.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectLate = reject;
        })
    );
    const nonTrapOutcome = recoveryOps
      .fetchPublicAccountStateB64('https://node.invalid', accountId, () => {})
      .catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(15_000);
    await nonTrapOutcome;
    expect(mockRpcClientFree).not.toHaveBeenCalled();

    rejectLate(new Error('network reset'));
    await Promise.resolve();
    await Promise.resolve();
    expect(mockRpcClientFree).toHaveBeenCalledTimes(1);

    mockRpcClientFree.mockClear();
    let rejectTrap!: (error: unknown) => void;
    mockGetAccountDetails.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectTrap = reject;
        })
    );
    const trapOutcome = recoveryOps
      .fetchPublicAccountStateB64('https://node.invalid', accountId, () => {})
      .catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(15_000);
    await trapOutcome;
    rejectTrap(new WebAssembly.RuntimeError('unreachable'));
    await Promise.resolve();
    await Promise.resolve();
    expect(mockRpcClientFree).not.toHaveBeenCalled();
  });

  it('frees rpc synchronously when getAccountDetails throws before returning a promise', async () => {
    const syncError = new Error('bad account id');
    mockGetAccountDetails.mockImplementationOnce(() => {
      throw syncError;
    });
    await expect(recoveryOps.fetchPublicAccountStateB64('https://node.invalid', accountId, () => {})).rejects.toBe(
      syncError
    );
    expect(mockRpcClientFree).toHaveBeenCalledTimes(1);
  });
});

describe('cold MV3 service-worker WASM initialization during rebuildWalletStorage', () => {
  const coldBech32 = 'mtst1coldswaccount';
  const coldPublicKey = `${coldBech32}_qr7qqq9wr6w`;
  const coldHex = `0x${'ab'.repeat(15)}`;
  const coldState = {
    id: () => ({ toString: () => coldHex }),
    serialize: () => accountBytes,
    to_commitment: () => ({ toHex: () => '0xabc' }),
    free: jest.fn()
  };

  function installColdWasmCanonicalizer() {
    let wasmReady = false;
    mockGetWasmOrThrow.mockImplementation(async () => {
      wasmReady = true;
      return {};
    });
    mockCanonicalWalletAccountId.mockImplementation((id: string) => {
      const base = id.split('_')[0] ?? id;
      if (!wasmReady) return base;
      return base === coldBech32 || base === coldHex ? coldHex : base;
    });
    jest
      .mocked(readAccountChainStates)
      .mockImplementation(async ids => new Map(ids.map(id => [id, { kind: 'deployed', commitment: '0xabc' }])));
    jest.mocked(Account.deserialize).mockReturnValue(coldState as unknown as Account);
    mockSpendingHistory.toArray.mockResolvedValue([]);
  }

  it('recovers a public account without a journal when WASM starts cold', async () => {
    installColdWasmCanonicalizer();
    mockSession.accounts = [{ ...testAccount, publicKey: coldPublicKey, isPublic: true }];
    mockJournal.read.mockResolvedValue(undefined);
    mockJournal.retain.mockImplementation(
      async (update: (data: typeof retained) => typeof retained, assertCurrent: () => void) => {
        assertCurrent();
        return update({ accounts: [], notes: [], transfers: {}, limits: [] } as never);
      }
    );
    mockClient.accounts.get.mockResolvedValueOnce(null).mockResolvedValueOnce(coldState);
    mockGetAccountDetails.mockResolvedValueOnce({
      isPublic: () => true,
      account: () => coldState,
      free: jest.fn()
    });
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(undefined);

    await expect(rebuildWalletStorage()).resolves.toEqual({
      verifiedAccounts: 1,
      expectedAccounts: 1,
      verifiedNotes: 0,
      expectedNotes: 0
    });

    expect(mockGetWasmOrThrow.mock.invocationCallOrder[0]!).toBeLessThan(
      mockCanonicalWalletAccountId.mock.invocationCallOrder[0]!
    );
    expect(readAccountChainStates).toHaveBeenCalledWith([coldHex]);
    expect(mockProxyImportPublicAccountBytes).toHaveBeenCalledWith(coldHex, expect.any(Function));
    expect(mockReportWalletStorageRecoveryFailed).not.toHaveBeenCalled();
    const saved = await mockJournal.retain.mock.results[0]!.value;
    expect(saved.accounts).toEqual([{ id: coldHex, state: u8ToB64(accountBytes) }]);
  });

  it('keeps a live verified account without a journal when WASM starts cold', async () => {
    installColdWasmCanonicalizer();
    mockSession.accounts = [{ ...testAccount, publicKey: coldPublicKey, isPublic: false }];
    mockJournal.read.mockResolvedValue(undefined);
    mockJournal.retain.mockImplementation(
      async (update: (data: typeof retained) => typeof retained, assertCurrent: () => void) => {
        assertCurrent();
        return update({ accounts: [], notes: [], transfers: {}, limits: [] } as never);
      }
    );
    mockClient.accounts.get.mockResolvedValueOnce(coldState);
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(undefined);

    await expect(rebuildWalletStorage()).resolves.toEqual({
      verifiedAccounts: 1,
      expectedAccounts: 1,
      verifiedNotes: 0,
      expectedNotes: 0
    });

    expect(readAccountChainStates).toHaveBeenCalledWith([coldHex]);
    expect(mockProxyImportPublicAccountBytes).not.toHaveBeenCalled();
    expect(mockGuardianGetState).not.toHaveBeenCalled();
    expect(mockReportWalletStorageRecoveryFailed).not.toHaveBeenCalled();
  });

  it('matches retained accounts and keeps canRestore consistent when WASM starts cold', async () => {
    installColdWasmCanonicalizer();
    const coldRetained = {
      ...retained,
      accounts: [{ id: coldHex, state: u8ToB64(accountBytes) }]
    };
    mockSession.accounts = [{ ...testAccount, publicKey: coldPublicKey, isPublic: false }];
    mockJournal.read.mockResolvedValue(coldRetained);
    mockJournal.retain.mockImplementation(
      async (update: (data: typeof coldRetained) => typeof coldRetained, assertCurrent: () => void) => {
        assertCurrent();
        return update(coldRetained);
      }
    );
    mockClient.accounts.get.mockResolvedValue(coldState);
    let canRestoreDuringDeserialize: ((id: string) => boolean) | undefined;
    let canRestoreDuringCompatibility: ((id: string) => boolean) | undefined;
    let canRestoreDuringRestore: ((id: string) => boolean) | undefined;
    jest.mocked(Repo.deserializeRecoveryTransfers).mockImplementation((_transfers, canRestore) => {
      canRestoreDuringDeserialize = canRestore;
      expect(canRestore(coldPublicKey)).toBe(true);
      expect(canRestore(coldHex)).toBe(true);
      return [];
    });
    jest.mocked(Repo.checkRecoveryStoreCompatibility).mockImplementation(async (_transfers, _limits, canRestore) => {
      canRestoreDuringCompatibility = canRestore;
    });
    jest.mocked(Repo.restoreRecoveryTransfers).mockImplementation(async (transfers, _limits, canRestore) => {
      canRestoreDuringRestore = canRestore;
      return { limits: coldRetained.limits, transfers: [...transfers] };
    });

    await expect(rebuildWalletStorage()).resolves.toEqual({
      verifiedAccounts: 1,
      expectedAccounts: 1,
      verifiedNotes: 2,
      expectedNotes: 2
    });

    expect(readAccountChainStates).toHaveBeenCalledWith([coldHex]);
    expect(canRestoreDuringDeserialize?.(coldPublicKey)).toBe(true);
    expect(canRestoreDuringDeserialize?.(coldHex)).toBe(true);
    expect(canRestoreDuringCompatibility?.(coldPublicKey)).toBe(true);
    expect(canRestoreDuringCompatibility?.(coldHex)).toBe(true);
    expect(canRestoreDuringRestore?.(coldPublicKey)).toBe(true);
    expect(canRestoreDuringRestore?.(coldHex)).toBe(true);
    expect(mockProxyImportPublicAccountBytes).not.toHaveBeenCalled();
    expect(mockGuardianGetState).not.toHaveBeenCalled();
    expect(mockReportWalletStorageRecoveryFailed).not.toHaveBeenCalled();
  });

  it('recovers a public account without a journal in offscreen mode when WASM starts cold', async () => {
    installColdWasmCanonicalizer();
    mockRunsWasmInThisRealm = false;
    mockSession.accounts = [{ ...testAccount, publicKey: coldPublicKey, isPublic: true }];
    mockJournal.read.mockResolvedValue(undefined);
    mockJournal.retain.mockImplementation(
      async (update: (data: typeof retained) => typeof retained, assertCurrent: () => void) => {
        assertCurrent();
        return update({ accounts: [], notes: [], transfers: {}, limits: [] } as never);
      }
    );
    mockProxyGetAccount.mockResolvedValueOnce(null);
    mockProxyListRecoveryNoteFilesPage.mockImplementationOnce(async () => ({
      files: [],
      consumed: [],
      nextCursor: null
    }));
    mockProxyImportPublicAccountBytes.mockResolvedValueOnce(u8ToB64(accountBytes));
    mockProxyRestoreVerifiedRecoveryStore.mockImplementationOnce(async () => ({
      verifiedAccounts: 1,
      verifiedNotes: 0
    }));
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(undefined);

    await expect(rebuildWalletStorage()).resolves.toEqual({
      verifiedAccounts: 1,
      expectedAccounts: 1,
      verifiedNotes: 0,
      expectedNotes: 0
    });

    expect(mockGetWasmOrThrow.mock.invocationCallOrder[0]!).toBeLessThan(
      mockCanonicalWalletAccountId.mock.invocationCallOrder[0]!
    );
    expect(readAccountChainStates).toHaveBeenCalledWith([coldHex]);
    expect(mockProxyImportPublicAccountBytes).toHaveBeenCalledWith(coldHex, expect.any(Function));
    expect(mockGetMidenClient).not.toHaveBeenCalled();
    expect(mockWithWasmClientLock).not.toHaveBeenCalled();
    expect(mockReportWalletStorageRecoveryFailed).not.toHaveBeenCalled();
    const saved = await mockJournal.retain.mock.results[0]!.value;
    expect(saved.accounts).toEqual([{ id: coldHex, state: u8ToB64(accountBytes) }]);
  });

  it('keeps a live verified account without a journal in offscreen mode when WASM starts cold', async () => {
    installColdWasmCanonicalizer();
    mockRunsWasmInThisRealm = false;
    mockSession.accounts = [{ ...testAccount, publicKey: coldPublicKey, isPublic: false }];
    mockJournal.read.mockResolvedValue(undefined);
    mockJournal.retain.mockImplementation(
      async (update: (data: typeof retained) => typeof retained, assertCurrent: () => void) => {
        assertCurrent();
        return update({ accounts: [], notes: [], transfers: {}, limits: [] } as never);
      }
    );
    mockProxyGetAccount.mockResolvedValueOnce(coldState);
    mockProxyListRecoveryNoteFilesPage.mockImplementationOnce(async () => ({
      files: [],
      consumed: [],
      nextCursor: null
    }));
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(undefined);

    await expect(rebuildWalletStorage()).resolves.toEqual({
      verifiedAccounts: 1,
      expectedAccounts: 1,
      verifiedNotes: 0,
      expectedNotes: 0
    });

    expect(mockGetWasmOrThrow.mock.invocationCallOrder[0]!).toBeLessThan(
      mockCanonicalWalletAccountId.mock.invocationCallOrder[0]!
    );
    expect(readAccountChainStates).toHaveBeenCalledWith([coldHex]);
    expect(mockProxyImportPublicAccountBytes).not.toHaveBeenCalled();
    expect(mockGuardianGetState).not.toHaveBeenCalled();
    expect(mockGetMidenClient).not.toHaveBeenCalled();
    expect(mockWithWasmClientLock).not.toHaveBeenCalled();
    expect(mockReportWalletStorageRecoveryFailed).not.toHaveBeenCalled();
  });

  it('matches retained accounts and keeps canRestore consistent in offscreen mode when WASM starts cold', async () => {
    installColdWasmCanonicalizer();
    mockRunsWasmInThisRealm = false;
    const coldRetained = {
      ...retained,
      accounts: [{ id: coldHex, state: u8ToB64(accountBytes) }]
    };
    mockSession.accounts = [{ ...testAccount, publicKey: coldPublicKey, isPublic: false }];
    mockJournal.read.mockResolvedValue(coldRetained);
    mockJournal.retain.mockImplementation(
      async (update: (data: typeof coldRetained) => typeof coldRetained, assertCurrent: () => void) => {
        assertCurrent();
        return update(coldRetained);
      }
    );
    mockProxyRestoreVerifiedRecoveryStore.mockImplementationOnce(async () => ({
      verifiedAccounts: 1,
      verifiedNotes: 2
    }));
    let canRestoreDuringDeserialize: ((id: string) => boolean) | undefined;
    let canRestoreDuringCompatibility: ((id: string) => boolean) | undefined;
    let canRestoreDuringRestore: ((id: string) => boolean) | undefined;
    jest.mocked(Repo.deserializeRecoveryTransfers).mockImplementation((_transfers, canRestore) => {
      canRestoreDuringDeserialize = canRestore;
      expect(canRestore(coldPublicKey)).toBe(true);
      expect(canRestore(coldHex)).toBe(true);
      return [];
    });
    jest.mocked(Repo.checkRecoveryStoreCompatibility).mockImplementation(async (_transfers, _limits, canRestore) => {
      canRestoreDuringCompatibility = canRestore;
    });
    jest.mocked(Repo.restoreRecoveryTransfers).mockImplementation(async (transfers, _limits, canRestore) => {
      canRestoreDuringRestore = canRestore;
      return { limits: coldRetained.limits, transfers: [...transfers] };
    });

    await expect(rebuildWalletStorage()).resolves.toEqual({
      verifiedAccounts: 1,
      expectedAccounts: 1,
      verifiedNotes: 2,
      expectedNotes: 2
    });

    expect(mockGetWasmOrThrow.mock.invocationCallOrder[0]!).toBeLessThan(
      mockCanonicalWalletAccountId.mock.invocationCallOrder[0]!
    );
    expect(readAccountChainStates).toHaveBeenCalledWith([coldHex]);
    expect(canRestoreDuringDeserialize?.(coldPublicKey)).toBe(true);
    expect(canRestoreDuringDeserialize?.(coldHex)).toBe(true);
    expect(canRestoreDuringCompatibility?.(coldPublicKey)).toBe(true);
    expect(canRestoreDuringCompatibility?.(coldHex)).toBe(true);
    expect(canRestoreDuringRestore?.(coldPublicKey)).toBe(true);
    expect(canRestoreDuringRestore?.(coldHex)).toBe(true);
    expect(mockProxyImportPublicAccountBytes).not.toHaveBeenCalled();
    expect(mockGuardianGetState).not.toHaveBeenCalled();
    expect(mockGetMidenClient).not.toHaveBeenCalled();
    expect(mockWithWasmClientLock).not.toHaveBeenCalled();
    expect(mockReportWalletStorageRecoveryFailed).not.toHaveBeenCalled();
  });
});

describe('Guardian signing key fallback and recovery cause diagnostics', () => {
  const coldKey = 'aa'.repeat(33);
  const hotKey = 'bb'.repeat(33);
  const guardianAccount: WalletAccount = {
    ...testAccount,
    type: WalletType.Guardian,
    coldPublicKey: coldKey,
    hotPublicKey: hotKey
  };

  function setupSignerCapture() {
    const signers: Array<{ key: string; signWordFn: (pubkey: string, word: string) => Promise<string> }> = [];
    jest.mocked(WalletSigner).mockImplementation((key, _commitment, signWordFn) => {
      signers.push({ key, signWordFn });
      return { publicKey: key } as WalletSigner;
    });
    return signers;
  }

  beforeEach(() => {
    mockJournal.read.mockResolvedValue(undefined);
    mockJournal.retain.mockImplementation(
      async (update: (data: typeof retained) => typeof retained, assertCurrent: () => void) => {
        assertCurrent();
        return update({ accounts: [], notes: [], transfers: {}, limits: [] } as never);
      }
    );
    mockSession.accounts = [guardianAccount];
    mockClient.accounts.get.mockResolvedValueOnce(null).mockResolvedValueOnce(accountState);
    mockClient.notes.listPage.mockResolvedValueOnce([]);
    mockSpendingHistory.toArray.mockResolvedValue([]);
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue(undefined);
  });

  it('uses only hotPublicKey when seed phrase is removed even if coldPublicKey remains on the account', async () => {
    const signers = setupSignerCapture();
    mockFetchSeedPhraseStatus.mockResolvedValueOnce('removed');
    mockGuardianGetState.mockImplementationOnce(async () => {
      await signers.at(-1)!.signWordFn(signers.at(-1)!.key, '0xword');
      return { stateJson: { data: u8ToB64(accountBytes) } };
    });

    await expect(rebuildWalletStorage()).resolves.toMatchObject({ verifiedAccounts: 1, expectedAccounts: 1 });
    expect(signers.map(entry => entry.key)).toEqual([hotKey]);
    expect(mockSignWord).toHaveBeenCalledTimes(1);
    expect(mockSignWord).toHaveBeenCalledWith(hotKey, '0xword');
  });

  it.each(['removing', 'none', 'unavailable'])(
    'fails closed with no_guardian_key when seed status is %s and only coldPublicKey is set',
    async status => {
      mockSession.accounts = [{ ...guardianAccount, hotPublicKey: undefined }];
      mockFetchSeedPhraseStatus.mockResolvedValueOnce(status);

      await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
      expect(mockGuardianGetState).not.toHaveBeenCalled();
      expect(mockSignWord).not.toHaveBeenCalled();
      expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_fetch', false, 'no_guardian_key');
    }
  );

  it('tries coldPublicKey first when seed is stored and falls back to hotPublicKey on signing or 401/403 errors', async () => {
    const signers = setupSignerCapture();
    mockSignWord.mockRejectedValueOnce(new Error('recovery seed required')).mockResolvedValueOnce('0xhotsig');
    mockGuardianGetState
      .mockImplementationOnce(async () => {
        await signers.at(-1)!.signWordFn(signers.at(-1)!.key, '0xword');
        return { stateJson: { data: u8ToB64(accountBytes) } };
      })
      .mockImplementationOnce(async () => {
        await signers.at(-1)!.signWordFn(signers.at(-1)!.key, '0xword');
        return { stateJson: { data: u8ToB64(accountBytes) } };
      });

    await expect(rebuildWalletStorage()).resolves.toMatchObject({ verifiedAccounts: 1 });
    expect(signers.map(entry => entry.key)).toEqual([coldKey, hotKey]);
    expect(mockSignWord).toHaveBeenNthCalledWith(1, coldKey, '0xword');
    expect(mockSignWord).toHaveBeenNthCalledWith(2, hotKey, '0xword');

    signers.length = 0;
    mockStorage.set(storageHealth.WALLET_STORAGE_FAILURE_KEY, failureEpoch);
    mockClient.accounts.get.mockReset().mockResolvedValueOnce(null).mockResolvedValueOnce(accountState);
    mockClient.notes.listPage.mockReset().mockResolvedValueOnce([]);
    const unauthorized = Object.assign(new Error('Unauthorized'), { name: 'GuardianHttpError', status: 401 });
    mockGuardianGetState
      .mockRejectedValueOnce(unauthorized)
      .mockResolvedValueOnce({ stateJson: { data: u8ToB64(accountBytes) } });

    await expect(rebuildWalletStorage()).resolves.toMatchObject({ verifiedAccounts: 1 });
    expect(signers.map(entry => entry.key)).toEqual([coldKey, hotKey]);

    signers.length = 0;
    mockStorage.set(storageHealth.WALLET_STORAGE_FAILURE_KEY, failureEpoch);
    mockClient.accounts.get.mockReset().mockResolvedValueOnce(null).mockResolvedValueOnce(accountState);
    mockClient.notes.listPage.mockReset().mockResolvedValueOnce([]);
    const denied = Object.assign(new Error('Forbidden'), { name: 'GuardianHttpError', status: 403 });
    mockGuardianGetState
      .mockRejectedValueOnce(denied)
      .mockResolvedValueOnce({ stateJson: { data: u8ToB64(accountBytes) } });

    await expect(rebuildWalletStorage()).resolves.toMatchObject({ verifiedAccounts: 1 });
    expect(signers.map(entry => entry.key)).toEqual([coldKey, hotKey]);
  });

  it('deduplicates cold and hot keys ignoring 0x prefix and case', async () => {
    const signers = setupSignerCapture();
    mockSession.accounts = [{ ...guardianAccount, coldPublicKey: `0x${coldKey.toUpperCase()}`, hotPublicKey: coldKey }];
    const denied = Object.assign(new Error('Unauthorized'), { name: 'GuardianHttpError', status: 401 });
    mockGuardianGetState.mockRejectedValueOnce(denied);

    await expect(rebuildWalletStorage()).rejects.toBe(denied);
    expect(signers.map(entry => entry.key)).toEqual([coldKey]);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_fetch', false, 'guardian_denied');
  });

  it('does not fall back or report when vault locks during coldPublicKey fetch', async () => {
    const signers = setupSignerCapture();
    const originalVault = mockSession.vault;
    const denied = Object.assign(new Error('Unauthorized'), { name: 'GuardianHttpError', status: 401 });
    mockGuardianGetState.mockImplementationOnce(async () => {
      mockSession.vault = { ...originalVault };
      throw denied;
    });
    try {
      await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
      expect(signers).toHaveLength(1);
      expect(mockReportWalletStorageRecoveryFailed).not.toHaveBeenCalled();
    } finally {
      mockSession.vault = originalVault;
    }

    signers.length = 0;
    mockStorage.set(storageHealth.WALLET_STORAGE_FAILURE_KEY, failureEpoch);
    mockClient.accounts.get.mockReset().mockResolvedValueOnce(null);
    mockClient.notes.listPage.mockReset().mockResolvedValueOnce([]);
    mockSignWord.mockImplementationOnce(async () => {
      mockSession.vault = { ...originalVault };
      throw new Error('recovery seed required');
    });
    mockGuardianGetState.mockImplementationOnce(async () => {
      await signers.at(-1)!.signWordFn(signers.at(-1)!.key, '0xword');
      return { stateJson: { data: u8ToB64(accountBytes) } };
    });
    try {
      await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
      expect(signers).toHaveLength(1);
      expect(mockReportWalletStorageRecoveryFailed).not.toHaveBeenCalled();
    } finally {
      mockSession.vault = originalVault;
    }
  });

  it('skips vault.fetchSeedPhraseStatus when coldPublicKey is absent', async () => {
    const signers = setupSignerCapture();
    mockSession.accounts = [{ ...guardianAccount, coldPublicKey: undefined }];
    mockFetchSeedPhraseStatus.mockRejectedValueOnce(new Error('should not read seed status'));
    mockGuardianGetState.mockResolvedValueOnce({ stateJson: { data: u8ToB64(accountBytes) } });

    await expect(rebuildWalletStorage()).resolves.toMatchObject({ verifiedAccounts: 1 });
    expect(mockFetchSeedPhraseStatus).not.toHaveBeenCalled();
    expect(signers.map(entry => entry.key)).toEqual([hotKey]);

    mockReportWalletStorageRecoveryFailed.mockClear();
    mockStorage.set(storageHealth.WALLET_STORAGE_FAILURE_KEY, failureEpoch);
    mockSession.accounts = [{ ...testAccount, isPublic: false }];
    mockClient.accounts.get.mockReset().mockResolvedValueOnce(null);
    mockClient.notes.listPage.mockReset().mockResolvedValueOnce([]);
    mockFetchSeedPhraseStatus.mockClear().mockRejectedValueOnce(new Error('should not read seed status'));

    await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
    expect(mockFetchSeedPhraseStatus).not.toHaveBeenCalled();
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_fetch', false, 'no_guardian_key');
  });

  it('preserves Guardian 401/403 from coldPublicKey when fallback hotPublicKey fails locally', async () => {
    const signers = setupSignerCapture();
    const denied = Object.assign(new Error('Forbidden'), { name: 'GuardianHttpError', status: 403 });
    mockSignWord.mockRejectedValueOnce(new Error('hot key unavailable'));
    mockGuardianGetState.mockRejectedValueOnce(denied).mockImplementationOnce(async () => {
      await signers.at(-1)!.signWordFn(signers.at(-1)!.key, '0xword');
      return { stateJson: { data: u8ToB64(accountBytes) } };
    });

    await expect(rebuildWalletStorage()).rejects.toBe(denied);
    expect(signers.map(entry => entry.key)).toEqual([coldKey, hotKey]);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_fetch', false, 'guardian_denied');
  });

  it('does not fall back on WASM trap, timeout, 404, 429, 500, or network errors', async () => {
    const cases: Array<[unknown, string]> = [
      [new WebAssembly.RuntimeError('trap'), 'wasm_error'],
      [Object.assign(new Error('timed out'), { name: 'GuardianRequestTimeoutError' }), 'guardian_timeout'],
      [Object.assign(new Error('not found'), { name: 'GuardianHttpError', status: 404 }), 'guardian_not_found'],
      [Object.assign(new Error('rate limited'), { name: 'GuardianHttpError', status: 429 }), 'guardian_rate_limited'],
      [Object.assign(new Error('server error'), { name: 'GuardianHttpError', status: 500 }), 'guardian_http'],
      [new TypeError('Failed to fetch'), 'guardian_network']
    ];
    for (const [err, expectedCause] of cases) {
      mockReportWalletStorageRecoveryFailed.mockClear();
      mockStorage.set(storageHealth.WALLET_STORAGE_FAILURE_KEY, failureEpoch);
      const signers = setupSignerCapture();
      mockClient.accounts.get.mockReset().mockResolvedValueOnce(null);
      mockClient.notes.listPage.mockReset().mockResolvedValueOnce([]);
      mockGuardianGetState.mockRejectedValueOnce(err);

      await expect(rebuildWalletStorage()).rejects.toBe(err);
      expect(signers).toHaveLength(1);
      expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_fetch', false, expectedCause);
    }
  });

  it('short-circuits absent floor before calling Guardian and reports account_absent', async () => {
    jest.mocked(readAccountChainStates).mockResolvedValueOnce(new Map([[accountId, { kind: 'absent' }]]));

    await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
    expect(mockGuardianGetState).not.toHaveBeenCalled();
    expect(mockSignWord).not.toHaveBeenCalled();
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_verify', false, 'account_absent');
  });

  it('classifies public RPC timeout, RPC error, and account_verify chain_mismatch', async () => {
    mockSession.accounts = [{ ...testAccount, isPublic: true }];

    const timeoutErr = Object.assign(new Error('RPC timed out'), { name: 'RpcTimeoutError' });
    mockProxyImportPublicAccountBytes.mockRejectedValueOnce(timeoutErr);
    await expect(rebuildWalletStorage()).rejects.toBe(timeoutErr);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_fetch', false, 'rpc_timeout');

    mockReportWalletStorageRecoveryFailed.mockClear();
    mockStorage.set(storageHealth.WALLET_STORAGE_FAILURE_KEY, failureEpoch);
    const rpcErr = new Error('connection refused');
    mockClient.accounts.get.mockReset().mockResolvedValueOnce(null);
    mockClient.notes.listPage.mockReset().mockResolvedValueOnce([]);
    mockProxyImportPublicAccountBytes.mockRejectedValueOnce(rpcErr);
    await expect(rebuildWalletStorage()).rejects.toBe(rpcErr);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_fetch', false, 'rpc_error');

    mockReportWalletStorageRecoveryFailed.mockClear();
    mockStorage.set(storageHealth.WALLET_STORAGE_FAILURE_KEY, failureEpoch);
    mockClient.accounts.get.mockReset().mockResolvedValueOnce(null);
    mockClient.notes.listPage.mockReset().mockResolvedValueOnce([]);
    mockProxyImportPublicAccountBytes.mockResolvedValueOnce(u8ToB64(accountBytes));
    jest.mocked(Account.deserialize).mockReturnValueOnce({
      ...accountState,
      to_commitment: () => ({ toHex: () => '0xwrong' })
    } as unknown as Account);
    await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_verify', false, 'chain_mismatch');
  });

  it('classifies vault.fetchSeedPhraseStatus failure as storage_error without calling Guardian', async () => {
    mockFetchSeedPhraseStatus.mockRejectedValueOnce(new Error('decrypt failed'));
    await expect(rebuildWalletStorage()).rejects.toThrow('decrypt failed');
    expect(mockGuardianGetState).not.toHaveBeenCalled();
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_fetch', false, 'storage_error');
  });

  it('does not misclassify unknown chain floor, inconclusive transfer verdict, ref-block errors, or non-storage signing errors as storage_error', async () => {
    jest.mocked(readAccountChainStates).mockResolvedValueOnce(new Map([[accountId, { kind: 'unknown' }]]));
    await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_verify', false, 'rpc_error');

    mockReportWalletStorageRecoveryFailed.mockClear();
    mockStorage.set(storageHealth.WALLET_STORAGE_FAILURE_KEY, failureEpoch);
    jest.mocked(readAccountChainStates).mockResolvedValueOnce(new Map());
    await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_verify', false, 'rpc_error');

    const pendingTransfer: ITransaction = {
      id: 'pending-tx',
      type: 'send',
      accountId,
      displayIcon: 'SEND',
      initiatedAt: 1,
      status: ITransactionStatus.Unconfirmed,
      mayHaveSubmitted: true,
      attemptId: 'a1'
    };
    mockReportWalletStorageRecoveryFailed.mockClear();
    mockStorage.set(storageHealth.WALLET_STORAGE_FAILURE_KEY, failureEpoch);
    mockSession.accounts = [testAccount];
    mockJournal.read.mockResolvedValueOnce(retained);
    jest.mocked(Repo.deserializeRecoveryTransfers).mockReturnValueOnce([pendingTransfer]);
    jest.mocked(judgeSubmitEvidence).mockResolvedValueOnce({
      rowId: pendingTransfer.id,
      judgedEntries: [],
      entries: [],
      allDead: false,
      landingHeld: false
    });
    await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('transfer_verify', true, 'unknown');

    const refEntry = {
      attemptId: 'a1',
      capturedAt: 1,
      source: 'stage' as const,
      refBlock: 10,
      refBlockCommitment: '0xexpected'
    };
    mockReportWalletStorageRecoveryFailed.mockClear();
    mockStorage.set(storageHealth.WALLET_STORAGE_FAILURE_KEY, failureEpoch);
    mockJournal.read.mockResolvedValueOnce(retained);
    jest.mocked(Repo.deserializeRecoveryTransfers).mockReturnValueOnce([pendingTransfer]);
    jest.mocked(judgeSubmitEvidence).mockResolvedValueOnce({
      rowId: pendingTransfer.id,
      judgedEntries: [refEntry],
      entries: [],
      allDead: true,
      landingHeld: false
    });
    mockBlockCommitment.mockResolvedValueOnce(undefined as unknown as string);
    await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('transfer_verify', true, 'rpc_error');

    mockReportWalletStorageRecoveryFailed.mockClear();
    mockStorage.set(storageHealth.WALLET_STORAGE_FAILURE_KEY, failureEpoch);
    mockJournal.read.mockResolvedValueOnce(retained);
    jest.mocked(Repo.deserializeRecoveryTransfers).mockReturnValueOnce([pendingTransfer]);
    jest.mocked(judgeSubmitEvidence).mockResolvedValueOnce({
      rowId: pendingTransfer.id,
      judgedEntries: [refEntry],
      entries: [],
      allDead: true,
      landingHeld: false
    });
    mockBlockCommitment.mockResolvedValueOnce('0xmismatched');
    await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('transfer_verify', true, 'chain_mismatch');

    const signers = setupSignerCapture();
    mockReportWalletStorageRecoveryFailed.mockClear();
    mockStorage.set(storageHealth.WALLET_STORAGE_FAILURE_KEY, failureEpoch);
    mockSession.accounts = [{ ...guardianAccount, coldPublicKey: undefined }];
    mockJournal.read.mockResolvedValueOnce(undefined);
    mockClient.accounts.get.mockReset().mockResolvedValueOnce(null);
    mockClient.notes.listPage.mockReset().mockResolvedValueOnce([]);
    const nonStorageSignErr = new Error('biometric cancelled');
    mockSignWord.mockRejectedValueOnce(nonStorageSignErr);
    mockGuardianGetState.mockImplementationOnce(async () => {
      await signers.at(-1)!.signWordFn(signers.at(-1)!.key, '0xword');
      return { stateJson: { data: u8ToB64(accountBytes) } };
    });
    await expect(rebuildWalletStorage()).rejects.toBe(nonStorageSignErr);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_fetch', false, 'unknown');

    mockReportWalletStorageRecoveryFailed.mockClear();
    mockStorage.set(storageHealth.WALLET_STORAGE_FAILURE_KEY, failureEpoch);
    mockJournal.read.mockResolvedValueOnce(undefined);
    mockClient.accounts.get.mockReset().mockResolvedValueOnce(null);
    mockClient.notes.listPage.mockReset().mockResolvedValueOnce([]);
    mockSignWord.mockRejectedValueOnce(new storageHealth.WalletStorageUnavailableError());
    mockGuardianGetState.mockImplementationOnce(async () => {
      await signers.at(-1)!.signWordFn(signers.at(-1)!.key, '0xword');
      return { stateJson: { data: u8ToB64(accountBytes) } };
    });
    await expect(rebuildWalletStorage()).rejects.toThrow(storageHealth.WalletStorageUnavailableError);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_fetch', false, 'storage_error');
  });

  it('handles throwing name getters and non-finite GuardianHttpError status without crashing classification', async () => {
    const hostileNameError = new Error('hostile');
    Object.defineProperty(hostileNameError, 'name', {
      get() {
        throw new Error('name getter boom');
      }
    });
    mockSession.accounts = [{ ...guardianAccount, coldPublicKey: undefined }];
    mockGuardianGetState.mockRejectedValueOnce(hostileNameError);
    await expect(rebuildWalletStorage()).rejects.toBe(hostileNameError);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_fetch', false, 'guardian_network');

    mockReportWalletStorageRecoveryFailed.mockClear();
    mockStorage.set(storageHealth.WALLET_STORAGE_FAILURE_KEY, failureEpoch);
    mockClient.accounts.get.mockReset().mockResolvedValueOnce(null);
    mockClient.notes.listPage.mockReset().mockResolvedValueOnce([]);
    const nanStatus = Object.assign(new Error('bad status'), { name: 'GuardianHttpError', status: Number.NaN });
    mockGuardianGetState.mockRejectedValueOnce(nanStatus);
    await expect(rebuildWalletStorage()).rejects.toBe(nanStatus);
    expect(mockReportWalletStorageRecoveryFailed).toHaveBeenCalledWith('account_fetch', false, 'guardian_network');
  });
});

describe('retainWalletTransfer submit-gate failure tags', () => {
  it('tags withUnlocked throws as wallet_locked and rethrows the original error', async () => {
    const lockedErr = Object.assign(new Error('Wallet is locked'), { reason: 'locked' });
    mockWithUnlockedError = lockedErr;
    try {
      await expect(retainWalletTransfer('tx-locked')).rejects.toBe(lockedErr);
      expect(readSubmitGateRecordFailureReason(lockedErr)).toBe('wallet_locked');
    } finally {
      mockWithUnlockedError = undefined;
    }

    const notInitedErr = new Error('Not initialized');
    mockWithUnlockedError = notInitedErr;
    try {
      await expect(retainWalletTransfer('tx-not-inited')).rejects.toBe(notInitedErr);
      expect(readSubmitGateRecordFailureReason(notInitedErr)).toBe('record_failed');
    } finally {
      mockWithUnlockedError = undefined;
    }
  });

  it('tags mid-retain wallet lock as wallet_locked and replaced vault as storage_unavailable', async () => {
    const origVault = mockSession.vault;
    mockJournal.retain.mockImplementationOnce(async (_update: unknown, assertCurrent: () => void) => {
      (mockSession as { vault: typeof origVault | null }).vault = null;
      assertCurrent();
    });
    try {
      const lockedMidRetainErr = await retainWalletTransfer('tx-mid-lock').catch((e: unknown) => e);
      expect(lockedMidRetainErr).toBeInstanceOf(storageHealth.WalletStorageUnavailableError);
      expect(readSubmitGateRecordFailureReason(lockedMidRetainErr)).toBe('wallet_locked');
    } finally {
      mockSession.vault = origVault;
    }
  });

  it('tags missing or unmarked rows as retain_row_unmarked', async () => {
    mockGetTransaction.mockResolvedValueOnce(undefined);
    mockJournal.retain.mockImplementationOnce(async (update: (data: unknown) => Promise<unknown>) =>
      update({ accounts: [], notes: [], transfers: {}, limits: [] })
    );
    const missingErr = await retainWalletTransfer('tx-missing').catch((e: unknown) => e);
    expect(missingErr).toBeInstanceOf(storageHealth.WalletStorageUnavailableError);
    expect(readSubmitGateRecordFailureReason(missingErr)).toBe('retain_row_unmarked');

    mockGetTransaction.mockResolvedValueOnce({ id: 'tx-unmarked', mayHaveSubmitted: false } as ITransaction);
    mockJournal.retain.mockImplementationOnce(async (update: (data: unknown) => Promise<unknown>) =>
      update({ accounts: [], notes: [], transfers: {}, limits: [] })
    );
    const unmarkedErr = await retainWalletTransfer('tx-unmarked').catch((e: unknown) => e);
    expect(unmarkedErr).toBeInstanceOf(storageHealth.WalletStorageUnavailableError);
    expect(readSubmitGateRecordFailureReason(unmarkedErr)).toBe('retain_row_unmarked');
  });

  it('tags assertCurrent throws as storage_unavailable and preserves inner tags when wrapped', async () => {
    const origVault = mockSession.vault;
    mockJournal.retain.mockImplementationOnce(async (_update: unknown, assertCurrent: () => void) => {
      mockSession.vault = { ...origVault };
      assertCurrent();
    });
    try {
      const staleErr = await retainWalletTransfer('tx-stale').catch((e: unknown) => e);
      expect(staleErr).toBeInstanceOf(storageHealth.WalletStorageUnavailableError);
      expect(readSubmitGateRecordFailureReason(staleErr)).toBe('storage_unavailable');
    } finally {
      mockSession.vault = origVault;
    }

    mockGetTransaction.mockResolvedValueOnce(undefined);
    mockJournal.retain.mockImplementationOnce(async (update: (data: unknown) => Promise<unknown>) => {
      try {
        await update({ accounts: [], notes: [], transfers: {}, limits: [] });
      } catch (inner) {
        throw new Error('journal wrapper', { cause: inner });
      }
    });
    const wrappedErr = await retainWalletTransfer('tx-wrapped').catch((e: unknown) => e);
    expect(wrappedErr).toBeInstanceOf(Error);
    expect((wrappedErr as Error).message).toBe('journal wrapper');
    expect(readSubmitGateRecordFailureReason(wrappedErr)).toBe('retain_row_unmarked');
  });

  it('tags Dexie read throws as retain_dexie_read and rethrows the original error', async () => {
    const txReadErr = new Error('transactions get failed');
    mockGetTransaction.mockRejectedValueOnce(txReadErr);
    mockJournal.retain.mockImplementationOnce(async (update: (data: unknown) => Promise<unknown>) =>
      update({ accounts: [], notes: [], transfers: {}, limits: [] })
    );
    await expect(retainWalletTransfer('tx-dexie-tx')).rejects.toBe(txReadErr);
    expect(readSubmitGateRecordFailureReason(txReadErr)).toBe('retain_dexie_read');

    const limitsErr = new Error('spending limits toArray failed');
    mockGetTransaction.mockResolvedValueOnce({ id: 'tx-dexie-lim', mayHaveSubmitted: true } as ITransaction);
    mockListSpendingLimits.mockRejectedValueOnce(limitsErr);
    mockJournal.retain.mockImplementationOnce(async (update: (data: unknown) => Promise<unknown>) =>
      update({ accounts: [], notes: [], transfers: {}, limits: [] })
    );
    await expect(retainWalletTransfer('tx-dexie-lim')).rejects.toBe(limitsErr);
    expect(readSubmitGateRecordFailureReason(limitsErr)).toBe('retain_dexie_read');
  });

  it('tags serializeRecoveryTransfer throws as retain_serialize and rethrows the original error', async () => {
    const serializeErr = new TypeError('cannot serialize value');
    mockGetTransaction.mockResolvedValueOnce({ id: 'tx-ser', mayHaveSubmitted: true } as ITransaction);
    jest.mocked(Repo.serializeRecoveryTransfer).mockImplementationOnce(() => {
      throw serializeErr;
    });
    mockJournal.retain.mockImplementationOnce(async (update: (data: unknown) => Promise<unknown>) =>
      update({ accounts: [], notes: [], transfers: {}, limits: [] })
    );
    await expect(retainWalletTransfer('tx-ser')).rejects.toBe(serializeErr);
    expect(readSubmitGateRecordFailureReason(serializeErr)).toBe('retain_serialize');
  });

  it('tags other retain throws as retain_failed and rethrows the original error', async () => {
    const retainErr = new Error('quota exceeded');
    mockJournal.retain.mockRejectedValueOnce(retainErr);
    await expect(retainWalletTransfer('tx-retain-err')).rejects.toBe(retainErr);
    expect(readSubmitGateRecordFailureReason(retainErr)).toBe('retain_failed');
  });

  it('orders assertCurrent tags: wallet_locked, replaced vault, retain_network_changed, then RPC drift', async () => {
    const origVault = mockSession.vault;

    mockJournal.retain.mockImplementationOnce(async (_update: unknown, assertCurrent: () => void) => {
      mockNetworkName = 'testnet';
      mockRpcUrl = 'https://testnet.node.invalid';
      assertCurrent();
    });
    try {
      const networkSwitchErr = await retainWalletTransfer('tx-network-switch').catch((e: unknown) => e);
      expect(networkSwitchErr).toBeInstanceOf(storageHealth.WalletStorageUnavailableError);
      expect(readSubmitGateRecordFailureReason(networkSwitchErr)).toBe('retain_network_changed');
    } finally {
      mockNetworkName = 'mainnet';
      mockRpcUrl = 'https://node.invalid';
    }

    mockJournal.retain.mockImplementationOnce(async (_update: unknown, assertCurrent: () => void) => {
      mockRpcUrl = 'https://other.node.invalid';
      assertCurrent();
    });
    try {
      const rpcDriftErr = await retainWalletTransfer('tx-rpc-drift').catch((e: unknown) => e);
      expect(rpcDriftErr).toBeInstanceOf(storageHealth.WalletStorageUnavailableError);
      expect(readSubmitGateRecordFailureReason(rpcDriftErr)).toBe('storage_unavailable');
    } finally {
      mockRpcUrl = 'https://node.invalid';
    }

    mockJournal.retain.mockImplementationOnce(async (_update: unknown, assertCurrent: () => void) => {
      (mockSession as { vault: typeof origVault | null }).vault = null;
      mockNetworkName = 'testnet';
      mockRpcUrl = 'https://testnet.node.invalid';
      assertCurrent();
    });
    try {
      const lockedAndSwitchedErr = await retainWalletTransfer('tx-lock-and-switch').catch((e: unknown) => e);
      expect(lockedAndSwitchedErr).toBeInstanceOf(storageHealth.WalletStorageUnavailableError);
      expect(readSubmitGateRecordFailureReason(lockedAndSwitchedErr)).toBe('wallet_locked');
    } finally {
      mockSession.vault = origVault;
      mockNetworkName = 'mainnet';
      mockRpcUrl = 'https://node.invalid';
    }

    mockJournal.retain.mockImplementationOnce(async (_update: unknown, assertCurrent: () => void) => {
      mockSession.vault = { ...origVault };
      mockNetworkName = 'testnet';
      mockRpcUrl = 'https://testnet.node.invalid';
      assertCurrent();
    });
    try {
      const replacedAndSwitchedErr = await retainWalletTransfer('tx-replace-and-switch').catch((e: unknown) => e);
      expect(replacedAndSwitchedErr).toBeInstanceOf(storageHealth.WalletStorageUnavailableError);
      expect(readSubmitGateRecordFailureReason(replacedAndSwitchedErr)).toBe('storage_unavailable');
    } finally {
      mockSession.vault = origVault;
      mockNetworkName = 'mainnet';
      mockRpcUrl = 'https://node.invalid';
    }
  });
});

describe('storage recovery capacity fitting', () => {
  const codec = jest.requireActual<typeof Repo>('../repo');
  const maxBytes = 1536 * 1024;
  const legacySerialize = (row: ITransaction) =>
    JSON.stringify(
      Object.fromEntries(
        Object.entries(row).map(([k, v]) => {
          if (typeof v === 'bigint') return [k, { $bigint: v.toString() }];
          if (v instanceof Uint8Array) return [k, Array.from(v)];
          return [k, v];
        })
      )
    );
  const byteSize = (data: RecoveryData) =>
    new TextEncoder().encode(
      JSON.stringify({ ...data, version: 1, network: 'mainnet', generation: Number.MAX_SAFE_INTEGER })
    ).byteLength;

  const installRealCodec = () => {
    jest.mocked(Repo.serializeRecoveryTransfer).mockImplementation(codec.serializeRecoveryTransfer);
    jest.mocked(Repo.deserializeRecoveryTransfers).mockImplementation(codec.deserializeRecoveryTransfers);
  };

  it('self-heals a legacy bloated journal in place during retainWalletTransfer', async () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const bloatedBlob = new Uint8Array(220_000).fill(123);
    const legacyTransfers: Record<string, string> = {};
    for (let i = 0; i < 3; i++) {
      legacyTransfers[`legacy-${i}`] = legacySerialize({
        id: `legacy-${i}`,
        type: 'send',
        accountId,
        status: ITransactionStatus.Completed,
        initiatedAt: now - 1000 + i,
        completedAt: now - 900 + i,
        displayIcon: 'SEND',
        requestBytes: bloatedBlob,
        delegatedNoteFileBytes: bloatedBlob,
        delegatedOutputNotes: ['n'.repeat(20_000)]
      });
    }
    const previous = { ...retained, transfers: legacyTransfers };
    expect(byteSize(previous)).toBeGreaterThan(maxBytes);

    const newRow: ITransaction = {
      id: 'tx-new-crossing',
      type: 'send',
      accountId,
      status: ITransactionStatus.Unconfirmed,
      initiatedAt: now,
      displayIcon: 'SEND',
      mayHaveSubmitted: true
    };
    mockGetTransaction.mockResolvedValueOnce(newRow);
    let saved: RecoveryData | undefined;
    mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
      saved = await update(previous);
    });

    await retainWalletTransfer(newRow.id);
    expect(saved).toBeDefined();
    expect(byteSize(saved!)).toBeLessThanOrEqual(maxBytes);
    expect(Object.keys(saved!.transfers)).toEqual(['legacy-0', 'legacy-1', 'legacy-2', newRow.id]);
    for (let i = 0; i < 3; i++) {
      const parsed = JSON.parse(saved!.transfers[`legacy-${i}`]!);
      expect(parsed.requestBytes).toBeUndefined();
      expect(parsed.delegatedNoteFileBytes).toBeUndefined();
      expect(parsed.delegatedOutputNotes).toBeUndefined();
    }
  });

  it('evicts oldest droppable completed history while protecting required, unresolved, non-terminal, active spend, and swap order notes', async () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const pad = (size: number) => 'p'.repeat(size);
    const transfers: Record<string, string> = {
      'drop-oldest-send': codec.serializeRecoveryTransfer({
        id: 'drop-oldest-send',
        type: 'send',
        accountId,
        status: ITransactionStatus.Completed,
        initiatedAt: now - 1_800,
        displayIcon: 'SEND',
        displayMessage: pad(300_000)
      }),
      'drop-newer-send': codec.serializeRecoveryTransfer({
        id: 'drop-newer-send',
        type: 'send',
        accountId,
        status: ITransactionStatus.Completed,
        initiatedAt: now - 900,
        displayIcon: 'SEND',
        displayMessage: pad(650_000)
      }),
      'keep-swap-order-note': codec.serializeRecoveryTransfer({
        id: 'keep-swap-order-note',
        type: 'swap',
        accountId,
        status: ITransactionStatus.Completed,
        initiatedAt: now - 5_000,
        displayIcon: 'SWAP',
        extraInputs: { orderNoteBytes: new Uint8Array([1, 2, 3, 4]) },
        displayMessage: pad(400_000)
      }),
      'keep-unresolved': codec.serializeRecoveryTransfer({
        id: 'keep-unresolved',
        type: 'send',
        accountId,
        status: ITransactionStatus.Failed,
        initiatedAt: now - 3_700,
        displayIcon: 'SEND',
        mayHaveSubmitted: true
      }),
      'keep-queued': codec.serializeRecoveryTransfer({
        id: 'keep-queued',
        type: 'send',
        accountId,
        status: ITransactionStatus.Queued,
        initiatedAt: now - 4_000,
        displayIcon: 'SEND'
      }),
      'keep-generating': codec.serializeRecoveryTransfer({
        id: 'keep-generating',
        type: 'send',
        accountId,
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: now - 3_900,
        displayIcon: 'SEND'
      }),
      'keep-unconfirmed': codec.serializeRecoveryTransfer({
        id: 'keep-unconfirmed',
        type: 'send',
        accountId,
        status: ITransactionStatus.Unconfirmed,
        initiatedAt: now - 3_800,
        displayIcon: 'SEND'
      }),
      'keep-active-spend': codec.serializeRecoveryTransfer({
        id: 'keep-active-spend',
        type: 'send',
        accountId,
        status: ITransactionStatus.Completed,
        initiatedAt: now - 3_600,
        displayIcon: 'SEND',
        spentUsd: 50_000_000n,
        displayMessage: pad(650_000)
      })
    };
    const previous = { ...retained, transfers };
    const dropOldestBytes = new TextEncoder().encode(transfers['drop-oldest-send']!).byteLength;
    expect(byteSize(previous) - maxBytes).toBeGreaterThan(dropOldestBytes);

    const newRow: ITransaction = {
      id: 'tx-required',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 4_100,
      displayIcon: 'SEND',
      mayHaveSubmitted: true
    };
    mockGetTransaction.mockResolvedValueOnce(newRow);
    let saved: RecoveryData | undefined;
    mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
      saved = await update(previous);
    });

    await retainWalletTransfer(newRow.id);
    expect(saved).toBeDefined();
    expect(byteSize(saved!)).toBeLessThanOrEqual(maxBytes);
    expect(saved!.transfers['drop-oldest-send']).toBeUndefined();
    expect(saved!.transfers['drop-newer-send']).toBeUndefined();
    expect(saved!.transfers['keep-swap-order-note']).toBeDefined();
    expect(saved!.transfers['keep-unresolved']).toBeDefined();
    expect(saved!.transfers['keep-queued']).toBeDefined();
    expect(saved!.transfers['keep-generating']).toBeDefined();
    expect(saved!.transfers['keep-unconfirmed']).toBeDefined();
    expect(saved!.transfers['keep-active-spend']).toBeDefined();
    expect(saved!.transfers['tx-required']).toBeDefined();
  });

  it('slow-path refreshes stale resolved crossings from Dexie and fails closed on missing or mismatched identity', async () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const staleCompleted: ITransaction = {
      id: 'stale-completed',
      type: 'send',
      accountId,
      status: ITransactionStatus.Unconfirmed,
      initiatedAt: now - 200_000,
      amount: 100n,
      spentUsd: 10_000_000n,
      displayIcon: 'SEND',
      mayHaveSubmitted: true,
      displayMessage: 'm'.repeat(650_000)
    };
    const staleNeverCommitted: ITransaction = {
      id: 'stale-never',
      type: 'send',
      accountId,
      status: ITransactionStatus.Unconfirmed,
      initiatedAt: now - 190_000,
      amount: 200n,
      displayIcon: 'SEND',
      mayHaveSubmitted: true,
      displayMessage: 'n'.repeat(650_000)
    };
    const staleMissing: ITransaction = {
      id: 'stale-missing',
      type: 'send',
      accountId,
      status: ITransactionStatus.Unconfirmed,
      initiatedAt: now - 250_000,
      displayIcon: 'SEND',
      mayHaveSubmitted: true,
      displayMessage: 'q'.repeat(400_000)
    };
    const staleMismatch: ITransaction = {
      id: 'stale-mismatch',
      type: 'send',
      accountId,
      status: ITransactionStatus.Unconfirmed,
      initiatedAt: now - 240_000,
      amount: 300n,
      displayIcon: 'SEND',
      mayHaveSubmitted: true,
      displayMessage: 'r'.repeat(400_000)
    };
    const previous = {
      ...retained,
      transfers: {
        [staleCompleted.id]: codec.serializeRecoveryTransfer(staleCompleted),
        [staleNeverCommitted.id]: codec.serializeRecoveryTransfer(staleNeverCommitted),
        [staleMissing.id]: codec.serializeRecoveryTransfer(staleMissing),
        [staleMismatch.id]: codec.serializeRecoveryTransfer(staleMismatch)
      }
    };
    expect(byteSize(previous)).toBeGreaterThan(maxBytes);

    const newRow: ITransaction = {
      id: 'tx-fresh',
      type: 'send',
      accountId,
      status: ITransactionStatus.Unconfirmed,
      initiatedAt: now,
      displayIcon: 'SEND',
      mayHaveSubmitted: true
    };
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce(retained.walletStoreGeneration);
    mockGetTransaction.mockImplementation(async (id: string) => {
      if (id === newRow.id) return newRow;
      if (id === staleCompleted.id) {
        return { ...staleCompleted, status: ITransactionStatus.Completed, completedAt: now - 190_000 };
      }
      if (id === staleNeverCommitted.id) {
        return {
          ...staleNeverCommitted,
          status: ITransactionStatus.Failed,
          neverCommittedAt: now - 190_000
        };
      }
      if (id === staleMissing.id) return undefined;
      if (id === staleMismatch.id) {
        return { ...staleMismatch, amount: 999n, status: ITransactionStatus.Completed };
      }
      return undefined;
    });

    let saved: RecoveryData | undefined;
    mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
      saved = await update(previous);
    });

    await retainWalletTransfer(newRow.id);
    expect(mockBulkGetTransactions).toHaveBeenCalledWith([
      staleCompleted.id,
      staleNeverCommitted.id,
      staleMissing.id,
      staleMismatch.id
    ]);
    expect(saved).toBeDefined();
    expect(byteSize(saved!)).toBeLessThanOrEqual(maxBytes);
    expect(saved!.transfers[staleCompleted.id]).toBeUndefined();
    const refreshedNever = JSON.parse(saved!.transfers[staleNeverCommitted.id]!);
    expect(refreshedNever.status).toBe(ITransactionStatus.Failed);
    expect(refreshedNever.neverCommittedAt).toBe(now - 190_000);
    expect(JSON.parse(saved!.transfers[staleMissing.id]!).status).toBe(ITransactionStatus.Unconfirmed);
    expect(JSON.parse(saved!.transfers[staleMismatch.id]!).status).toBe(ITransactionStatus.Unconfirmed);
    expect(saved!.transfers[newRow.id]).toBeDefined();
  });

  it('compacts bloated protected 24h spending rows while preserving exact assessSpendingLimit totals and gcPurchase', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const sendSpend: ITransaction = {
      id: 'spend-send',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 120,
      completedAt: now - 100,
      amount: 50n,
      spentUsd: 25_000_000n,
      displayIcon: 'SEND',
      displayMessage: 's'.repeat(maxBytes + 1024)
    };
    const consumeSpend: ITransaction = {
      id: 'spend-consume',
      type: 'consume',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 60,
      completedAt: now - 50,
      spentUsd: 15_000_000n,
      displayIcon: 'RECEIVE',
      displayMessage: 'c'.repeat(maxBytes + 1024),
      extraInputs: {
        gcPurchase: { orderId: 'ord-1' }
      }
    };
    const input = {
      ...retained,
      transfers: {
        [sendSpend.id]: codec.serializeRecoveryTransfer(sendSpend),
        [consumeSpend.id]: codec.serializeRecoveryTransfer(consumeSpend)
      }
    };
    expect(byteSize(input)).toBeGreaterThan(maxBytes);

    const fitted = fitRecoveryDataToBudget(input, 'mainnet', {
      spentSince: now - 86_400
    });
    expect(byteSize(fitted)).toBeLessThanOrEqual(maxBytes);
    const decoded = codec.deserializeRecoveryTransfers(fitted.transfers, id => id === accountId);
    expect(decoded).toHaveLength(2);
    const config = {
      accountId,
      limit: 30_000_000n,
      revision: 'rev-1',
      createdAt: now - 3600,
      updatedAt: now - 3600
    };
    const proposal = { accountId, usdAmount: 1n, now };
    const before = assessSpendingLimit(config, [sendSpend, consumeSpend], proposal);
    const after = assessSpendingLimit(config, decoded, proposal);
    expect(after).toEqual(before);
    expect(after.breach?.spent).toBe(40_000_000n);
    const decodedConsume = decoded.find(r => r.id === consumeSpend.id);
    expect(decodedConsume?.extraInputs?.gcPurchase).toEqual({ orderId: 'ord-1' });
    expect(decodedConsume?.displayMessage).toBeUndefined();
  });

  it('fits oversized transfer history in retainCapturedSnapshot and rebuildWalletStorage and keeps protected overflow intact', async () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const hugeCompleted = (id: string, initiatedAt: number): ITransaction => ({
      id,
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt,
      displayIcon: 'SEND',
      displayMessage: 'h'.repeat(900_000)
    });

    // retainCapturedSnapshot via captureWalletAccounts
    jest
      .mocked(NoteFile.deserialize)
      .mockReset()
      .mockReturnValue(noteFile as unknown as NoteFile);
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce(retained.walletStoreGeneration);
    mockJournal.read.mockResolvedValueOnce(retained);
    mockSpendingHistory.toArray.mockResolvedValueOnce([
      hugeCompleted('cap-old', now - 200_000),
      hugeCompleted('cap-new', now - 150_000)
    ]);
    mockProxyListRecoveryNoteFilesPage.mockResolvedValueOnce({ files: [], consumed: [], nextCursor: null });
    let capturedSaved: RecoveryData | undefined;
    mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
      capturedSaved = await update(retained);
    });
    await captureWalletAccounts(
      mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
      mockSession.accounts,
      () => {}
    );
    expect(capturedSaved).toBeDefined();
    expect(byteSize(capturedSaved!)).toBeLessThanOrEqual(maxBytes);
    expect(capturedSaved!.transfers['cap-old']).toBeUndefined();
    expect(capturedSaved!.transfers['cap-new']).toBeDefined();

    // rebuildWalletStorage retained journal write
    jest.mocked(Repo.restoreRecoveryTransfers).mockResolvedValueOnce({
      limits: retained.limits,
      transfers: [hugeCompleted('reb-old', now - 200_000), hugeCompleted('reb-new', now - 150_000)]
    });
    let rebuildSaved: RecoveryData | undefined;
    mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => RecoveryData) => {
      rebuildSaved = update(retained);
    });
    await rebuildWalletStorage();
    expect(rebuildSaved).toBeDefined();
    expect(byteSize(rebuildSaved!)).toBeLessThanOrEqual(maxBytes);
    expect(rebuildSaved!.transfers['reb-old']).toBeUndefined();
    expect(rebuildSaved!.transfers['reb-new']).toBeDefined();

    // Protected notes exceeding maxBytes stay untouched so StorageJournal.validate fails closed.
    const protectedOverflow = {
      ...retained,
      notes: ['z'.repeat(maxBytes + 1024)],
      transfers: {
        'still-unresolved': codec.serializeRecoveryTransfer({
          id: 'still-unresolved',
          type: 'send',
          accountId,
          status: ITransactionStatus.Unconfirmed,
          initiatedAt: now,
          displayIcon: 'SEND',
          mayHaveSubmitted: true
        })
      }
    };
    const unfitted = fitRecoveryDataToBudget(protectedOverflow, 'mainnet');
    expect(unfitted.notes).toEqual(protectedOverflow.notes);
    expect(unfitted.transfers['still-unresolved']).toBeDefined();
    expect(byteSize(unfitted)).toBeGreaterThan(maxBytes);
  });

  it('Pass 3a preserves small swap orderNoteBytes, active send noteDelivery, and tracking fields while stopping at budget', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const orderNoteBytes = Uint8Array.from({ length: 64 }, (_, i) => (i * 7 + 1) % 256);
    const smallSwap: ITransaction = {
      id: 'small-swap',
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 120,
      completedAt: now - 100,
      spentUsd: 10_000_000n,
      noteType: NoteTypeEnum.Private,
      displayIcon: 'SWAP',
      extraInputs: {
        orderNoteBytes,
        orderId: 'order-1',
        expiresAt: now + 3600,
        solverPost: { state: 'pending', failures: 0, nextAttemptAt: now + 10 }
      }
    };
    const activeSingleSend: ITransaction = {
      id: 'active-single-send',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 115,
      completedAt: now - 95,
      spentUsd: 5_000_000n,
      displayIcon: 'SEND',
      displayMessage: 'a'.repeat(50_000),
      noteDelivery: 'pending',
      outputNoteIds: ['0xsingle'],
      secondaryAccountId: 'recipient-single',
      transactionId: '0xtx-single',
      faucetId: '0xfaucet1',
      finalAccountCommitment: '0xcommit1'
    };
    const activeSend: ITransaction = {
      id: 'active-send',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 110,
      completedAt: now - 90,
      spentUsd: 5_000_000n,
      displayIcon: 'SEND',
      displayMessage: 'b'.repeat(50_000),
      noteDelivery: 'pending',
      relayNoteIds: ['0xnote1', '0xnote2'],
      relayRecipientId: 'recipient-multi',
      relayAckedNoteIds: ['0xnote1'],
      relayDeadNoteIds: ['0xdead'],
      relayAttempts: 3,
      nextRelayAt: now + 60,
      relayOutageDeferred: true,
      relayVerifyPushes: 1,
      secondaryAccountId: 'recipient-1',
      transactionId: '0xtx1',
      faucetId: '0xfaucet1',
      finalAccountCommitment: '0xcommit1'
    };
    const activeExecute: ITransaction = {
      id: 'active-execute',
      type: 'execute',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 105,
      completedAt: now - 85,
      spentUsd: 5_000_000n,
      displayIcon: 'DEFAULT',
      displayMessage: 'c'.repeat(50_000),
      noteDelivery: 'undelivered',
      relayNoteIds: ['0xexec-note'],
      relayRecipientId: 'recipient-exec',
      delegatedNoteFileBytes: Uint8Array.of(1, 2, 3)
    };
    const bloatedSpend: ITransaction = {
      id: 'bloated-spend',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 60,
      completedAt: now - 50,
      spentUsd: 20_000_000n,
      displayIcon: 'SEND',
      displayMessage: 'd'.repeat(50_000)
    };
    const rawActiveExecute = JSON.stringify({
      ...(JSON.parse(codec.serializeRecoveryTransfer(activeExecute)) as Record<string, unknown>),
      delegatedNoteFileBytes: { $bytes: u8ToB64(Uint8Array.of(1, 2, 3)) }
    });
    const input: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(maxBytes - 10_000)],
      transfers: {
        [smallSwap.id]: codec.serializeRecoveryTransfer(smallSwap),
        [activeSingleSend.id]: codec.serializeRecoveryTransfer(activeSingleSend),
        [activeSend.id]: codec.serializeRecoveryTransfer(activeSend),
        [activeExecute.id]: rawActiveExecute,
        [bloatedSpend.id]: codec.serializeRecoveryTransfer(bloatedSpend)
      }
    };
    expect(byteSize(input)).toBeGreaterThan(maxBytes);

    const fitted = fitRecoveryDataToBudget(input, 'mainnet');
    expect(byteSize(fitted)).toBeLessThanOrEqual(maxBytes);
    const decoded = codec.deserializeRecoveryTransfers(fitted.transfers, () => true);
    const decodedSwap = decoded.find(r => r.id === smallSwap.id);
    expect(decodedSwap?.extraInputs?.orderNoteBytes).toEqual(orderNoteBytes);
    expect(decodedSwap?.extraInputs?.orderId).toBe('order-1');
    expect(decodedSwap?.extraInputs?.expiresAt).toBe(now + 3600);
    expect(decodedSwap?.noteType).toBe(NoteTypeEnum.Private);
    const decodedSingle = decoded.find(r => r.id === activeSingleSend.id)!;
    expect(decodedSingle.noteDelivery).toBe('pending');
    expect(decodedSingle.outputNoteIds).toEqual(['0xsingle']);
    expect(relayNoteIdsOf(decodedSingle)).toEqual(['0xsingle']);
    expect(relayRecipientOf(decodedSingle)).toBe('recipient-single');
    expect(decodedSingle.transactionId).toBe('0xtx-single');
    expect(decodedSingle.faucetId).toBe('0xfaucet1');
    expect(decodedSingle.finalAccountCommitment).toBe('0xcommit1');
    const decodedSend = decoded.find(r => r.id === activeSend.id)!;
    expect(decodedSend.noteDelivery).toBe('pending');
    expect(decodedSend.relayNoteIds).toEqual(['0xnote1', '0xnote2']);
    expect(decodedSend.relayRecipientId).toBe('recipient-multi');
    expect(relayNoteIdsOf(decodedSend)).toEqual(['0xnote1', '0xnote2']);
    expect(relayRecipientOf(decodedSend)).toBe('recipient-multi');
    expect(decodedSend.relayAckedNoteIds).toEqual(['0xnote1']);
    expect(decodedSend.relayDeadNoteIds).toEqual(['0xdead']);
    expect(decodedSend.relayAttempts).toBe(3);
    expect(decodedSend.nextRelayAt).toBe(now + 60);
    expect(decodedSend.relayOutageDeferred).toBe(true);
    expect(decodedSend.relayVerifyPushes).toBe(1);
    expect(decodedSend.secondaryAccountId).toBe('recipient-1');
    expect(decodedSend.transactionId).toBe('0xtx1');
    expect(decodedSend.faucetId).toBe('0xfaucet1');
    expect(decodedSend.finalAccountCommitment).toBe('0xcommit1');
    const decodedExec = decoded.find(r => r.id === activeExecute.id)!;
    expect(decodedExec.noteDelivery).toBe('undelivered');
    expect(relayNoteIdsOf(decodedExec)).toEqual(['0xexec-note']);
    expect(relayRecipientOf(decodedExec)).toBe('recipient-exec');
    expect(decodedExec.delegatedNoteFileBytes).toBeUndefined();
    const decodedBloated = decoded.find(r => r.id === bloatedSpend.id);
    expect(decodedBloated?.displayMessage).toBeUndefined();
  });

  it('protects spending rows with negative safe-integer initiatedAt from Step 2 eviction', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const input: RecoveryData = {
      ...retained,
      transfers: {
        'negative-spend': codec.serializeRecoveryTransfer({
          id: 'negative-spend',
          type: 'send',
          accountId,
          status: ITransactionStatus.Completed,
          initiatedAt: -1,
          spentUsd: 10_000_000n,
          displayIcon: 'SEND',
          displayMessage: 'x'.repeat(200_000)
        }),
        'droppable-big': codec.serializeRecoveryTransfer({
          id: 'droppable-big',
          type: 'send',
          accountId,
          status: ITransactionStatus.Completed,
          initiatedAt: now - 10,
          displayIcon: 'SEND',
          displayMessage: 'd'.repeat(maxBytes + 1024)
        })
      }
    };
    const fitted = fitRecoveryDataToBudget(input, 'mainnet');
    expect(fitted.transfers['negative-spend']).toBeDefined();
    expect(fitted.transfers['droppable-big']).toBeUndefined();
  });

  it('Pass 3b strips delegated delivery bytes before swap orderNoteBytes and stops once under budget', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const delegatedBytes = new Uint8Array(400_000).fill(5);
    const orderNoteBytes = new Uint8Array(128).fill(9);
    const delegatedSend: ITransaction = {
      id: 'delegated-big',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 100,
      spentUsd: 10_000_000n,
      displayIcon: 'SEND',
      noteDelivery: 'pending',
      delegatedNoteFileBytes: delegatedBytes
    };
    const swapWithOrder: ITransaction = {
      id: 'swap-keep-order',
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 90,
      spentUsd: 10_000_000n,
      displayIcon: 'SWAP',
      extraInputs: { orderNoteBytes, orderId: 'ord-keep', expiresAt: now + 3600 }
    };
    const filler: ITransaction = {
      id: 'filler-spend',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 80,
      spentUsd: 10_000_000n,
      displayIcon: 'SEND',
      transactionId: '0xfiller'
    };
    const input: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(maxBytes - 100_000)],
      transfers: {
        [delegatedSend.id]: codec.serializeRecoveryTransfer(delegatedSend),
        [swapWithOrder.id]: codec.serializeRecoveryTransfer(swapWithOrder),
        [filler.id]: codec.serializeRecoveryTransfer(filler)
      }
    };
    // Ensure input exceeds budget even after disposable fields are absent.
    expect(byteSize(input)).toBeGreaterThan(maxBytes);
    const fitted = fitRecoveryDataToBudget(input, 'mainnet');
    expect(byteSize(fitted)).toBeLessThanOrEqual(maxBytes);
    const decoded = codec.deserializeRecoveryTransfers(fitted.transfers, () => true);
    expect(decoded.find(r => r.id === delegatedSend.id)?.delegatedNoteFileBytes).toBeUndefined();
    expect(decoded.find(r => r.id === swapWithOrder.id)?.extraInputs?.orderNoteBytes).toEqual(orderNoteBytes);
    expect(decoded.find(r => r.id === filler.id)?.transactionId).toBe('0xfiller');
  });

  it('compacts multi-byte UTF-8 payloads by UTF-8 byte length and strips swap orderNoteBytes in Pass 3b when still over budget', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    // 250k CJK chars = 250k UTF-16 code units, 750k UTF-8 bytes; 400k ASCII chars = 400k UTF-16, 400k UTF-8 bytes.
    const utf8Heavy: ITransaction = {
      id: 'utf8-heavy',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 100,
      spentUsd: 10_000_000n,
      displayIcon: 'SEND',
      displayMessage: '\u4e2d'.repeat(250_000)
    };
    const asciiLighter: ITransaction = {
      id: 'ascii-lighter',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 90,
      spentUsd: 10_000_000n,
      displayIcon: 'SEND',
      displayMessage: 'a'.repeat(400_000)
    };
    const utf8Input: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(maxBytes - 450_000)],
      transfers: {
        [utf8Heavy.id]: codec.serializeRecoveryTransfer(utf8Heavy),
        [asciiLighter.id]: codec.serializeRecoveryTransfer(asciiLighter)
      }
    };
    expect(byteSize(utf8Input)).toBeGreaterThan(maxBytes);
    const utf8Fitted = fitRecoveryDataToBudget(utf8Input, 'mainnet');
    expect(byteSize(utf8Fitted)).toBeLessThanOrEqual(maxBytes);
    const utf8Decoded = codec.deserializeRecoveryTransfers(utf8Fitted.transfers, () => true);
    expect(utf8Decoded.find(r => r.id === utf8Heavy.id)?.displayMessage).toBeUndefined();
    expect(utf8Decoded.find(r => r.id === asciiLighter.id)?.displayMessage).toBe(asciiLighter.displayMessage);

    // When still over budget after Pass 3a and delegated stripping, Pass 3b strips swap orderNoteBytes and tracking fields.
    const orderNoteBytes = new Uint8Array(2048).fill(3);
    const swapHeavy: ITransaction = {
      id: 'swap-strip-3b',
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 80,
      spentUsd: 10_000_000n,
      displayIcon: 'SWAP',
      transactionId: '0xswaptx',
      outputNoteIds: ['0xout-swap'],
      extraInputs: { orderNoteBytes, orderId: 'ord-strip', expiresAt: now + 3600 }
    };
    const swapInput: RecoveryData = {
      ...retained,
      notes: ['p'.repeat(maxBytes - 1500)],
      transfers: { [swapHeavy.id]: codec.serializeRecoveryTransfer(swapHeavy) }
    };
    expect(byteSize(swapInput)).toBeGreaterThan(maxBytes);
    const swapFitted = fitRecoveryDataToBudget(swapInput, 'mainnet');
    expect(byteSize(swapFitted)).toBeLessThanOrEqual(maxBytes);
    const swapDecoded = codec.deserializeRecoveryTransfers(swapFitted.transfers, () => true);
    const decodedSwap = swapDecoded.find(r => r.id === swapHeavy.id);
    expect(decodedSwap?.spentUsd).toBe(10_000_000n);
    expect(decodedSwap?.transactionId).toBe('0xswaptx');
    expect(decodedSwap?.outputNoteIds).toBeUndefined();
    expect(decodedSwap?.extraInputs?.orderNoteBytes).toBeUndefined();
    expect(decodedSwap?.extraInputs?.orderId).toBe('ord-strip');
  });

  it('rejects unsafe stale-crossing refreshes and refreshes across sibling writers with fail-closed JSON parse', async () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const baseEvidence: NonNullable<ITransaction['submitEvidence']> = [
      { attemptId: 'att-1', capturedAt: now - 200_000, source: 'stage', raisedFlag: true }
    ];
    const mkPending = (id: string, extra?: Partial<ITransaction>): ITransaction => ({
      id,
      type: 'send',
      accountId,
      status: ITransactionStatus.Unconfirmed,
      initiatedAt: now - 200_000,
      amount: 100n,
      attemptId: 'att-1',
      displayIcon: 'SEND',
      mayHaveSubmitted: true,
      submitEvidence: baseEvidence,
      displayMessage: 'm'.repeat(350_000),
      ...extra
    });
    const rBackup = mkPending('r-backup');
    const rIdMismatch = mkPending('r-id-mismatch');
    const rBadStatus = mkPending('r-bad-status');
    const rNonFinite = mkPending('r-non-finite');
    const rEvDrop = mkPending('r-ev-drop');
    const rAttMismatch = mkPending('r-att-mismatch');
    const rFlagDiff = mkPending('r-flag-diff', { displayMessage: 'f'.repeat(800_000) });

    const previous: RecoveryData = {
      ...retained,
      walletStoreGeneration: 'gen-expected',
      transfers: Object.fromEntries(
        [rBackup, rIdMismatch, rBadStatus, rNonFinite, rEvDrop, rAttMismatch, rFlagDiff].map(r => [
          r.id,
          codec.serializeRecoveryTransfer(r)
        ])
      )
    };
    const newRow: ITransaction = {
      id: 'tx-guard-check',
      type: 'send',
      accountId,
      status: ITransactionStatus.Unconfirmed,
      initiatedAt: now,
      displayIcon: 'SEND',
      mayHaveSubmitted: true
    };
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue('gen-expected');
    mockGetTransaction.mockImplementation(async (id: string) => {
      if (id === newRow.id) return newRow;
      if (id === rBackup.id) return { ...rBackup, status: ITransactionStatus.Completed, restoredFromBackup: true };
      if (id === rIdMismatch.id) return { ...rIdMismatch, id: 'other-id', status: ITransactionStatus.Completed };
      if (id === rBadStatus.id) {
        return { ...rBadStatus, status: ITransactionStatus.Unconfirmed, neverCommittedAt: now - 100 };
      }
      if (id === rNonFinite.id) {
        return { ...rNonFinite, status: ITransactionStatus.Failed, neverCommittedAt: Number.NaN };
      }
      if (id === rEvDrop.id) {
        return { ...rEvDrop, status: ITransactionStatus.Completed, submitEvidence: [] };
      }
      if (id === rAttMismatch.id) {
        return {
          ...rAttMismatch,
          status: ITransactionStatus.Failed,
          attemptId: 'att-other',
          neverCommittedAt: now - 100
        };
      }
      if (id === rFlagDiff.id) {
        return {
          ...rFlagDiff,
          status: ITransactionStatus.Completed,
          completedAt: now - 100,
          submitEvidence: [{ attemptId: 'att-1', capturedAt: now - 200_000, source: 'stage' }]
        };
      }
      return undefined;
    });

    let saved: RecoveryData | undefined;
    mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
      saved = await update(previous);
    });
    await retainWalletTransfer(newRow.id);
    expect(saved).toBeDefined();
    for (const kept of [rBackup, rIdMismatch, rBadStatus, rNonFinite, rEvDrop, rAttMismatch]) {
      expect(JSON.parse(saved!.transfers[kept.id]!).status).toBe(ITransactionStatus.Unconfirmed);
    }
    expect(saved!.transfers[rFlagDiff.id]).toBeUndefined();

    // Sibling writer: retainWalletNotes refreshes stale resolved crossings on overflow.
    jest
      .mocked(NoteFile.deserialize)
      .mockReset()
      .mockReturnValue(noteFile as unknown as NoteFile);
    const staleOld = mkPending('stale-for-notes', { displayMessage: 'z'.repeat(maxBytes + 100) });
    const prevNotes: RecoveryData = {
      ...retained,
      walletStoreGeneration: 'gen-expected',
      transfers: { [staleOld.id]: codec.serializeRecoveryTransfer(staleOld) }
    };
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue('gen-expected');
    mockGetTransaction.mockImplementation(async (id: string) =>
      id === staleOld.id ? { ...staleOld, status: ITransactionStatus.Completed, completedAt: now - 100 } : undefined
    );
    let notesSaved: RecoveryData | undefined;
    mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
      notesSaved = await update(prevNotes);
    });
    await retainWalletNotes([u8ToB64(Uint8Array.of(7, 8))], 'https://node.invalid');
    expect(notesSaved).toBeDefined();
    expect(byteSize(notesSaved!)).toBeLessThanOrEqual(maxBytes);
    expect(notesSaved!.transfers[staleOld.id]).toBeUndefined();

    // Sibling writer: retainSpendingLimits refreshes stale resolved crossings on overflow.
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue('gen-expected');
    let limitsSaved: RecoveryData | undefined;
    mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
      limitsSaved = await update(prevNotes);
    });
    await retainSpendingLimits();
    expect(limitsSaved).toBeDefined();
    expect(byteSize(limitsSaved!)).toBeLessThanOrEqual(maxBytes);
    expect(limitsSaved!.transfers[staleOld.id]).toBeUndefined();

    // Sibling writer: retainCapturedSnapshot refreshes stale resolved crossings and survives malformed JSON.
    jest
      .mocked(NoteFile.deserialize)
      .mockReset()
      .mockReturnValue(noteFile as unknown as NoteFile);
    const prevCapture: RecoveryData = {
      ...retained,
      walletStoreGeneration: 'gen-expected',
      transfers: {
        [staleOld.id]: codec.serializeRecoveryTransfer(staleOld),
        corrupt: '{not-valid-json'
      }
    };
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue('gen-expected');
    mockJournal.read.mockResolvedValueOnce(prevCapture);
    mockSpendingHistory.toArray.mockResolvedValueOnce([]);
    mockProxyListRecoveryNoteFilesPage.mockResolvedValueOnce({ files: [], consumed: [], nextCursor: null });
    let captureSaved: RecoveryData | undefined;
    mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
      captureSaved = await update(prevCapture);
    });
    await captureWalletAccounts(
      mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
      mockSession.accounts,
      () => {}
    );
    expect(captureSaved).toBeDefined();
    expect(captureSaved!.transfers[staleOld.id]).toBeUndefined();
    expect(captureSaved!.transfers.corrupt).toBe('{not-valid-json');
  });

  it('Pass 3a preserves swap outputNoteIds, recovered swap recovery, and ISwapExtraInputs fields while dropping recovery on non-recovered swaps', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const recovery = {
      version: 6,
      network: 'mainnet',
      operators: ['op-1'],
      nonce: 1,
      inputNotes: [],
      outputNotes: [],
      completeness: 'decoded' as const,
      reclaimed: false
    };
    const recoveredSwap: ITransaction = {
      id: 'recovered-swap',
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 120,
      completedAt: now - 100,
      spentUsd: 10_000_000n,
      displayIcon: 'SWAP',
      displayMessage: 'r'.repeat(50_000),
      recovered: true,
      recovery,
      outputNoteIds: ['0xorder-note'],
      extraInputs: {
        orderId: 'ord-rec',
        requestedFaucetId: '0xreq',
        requestedAmount: 50n,
        autoConsume: false,
        slippageBps: 100,
        expirySeconds: 3600,
        balanceScope: 'mainnet',
        recoveredTip: { noteId: '0xtip', depth: 2, remainingOffered: 10n },
        recoveredCheckpoint: { noteId: '0xckpt', depth: 2 },
        paybackVerification: { failedNotes: { '0xpb': { attempts: 1, nextAttemptAtMs: now * 1000 } } }
      }
    };
    const liveSwap: ITransaction = {
      id: 'live-swap',
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 110,
      completedAt: now - 90,
      spentUsd: 10_000_000n,
      displayIcon: 'SWAP',
      displayMessage: 'l'.repeat(50_000),
      recovery,
      outputNoteIds: ['0xlive-order'],
      extraInputs: {
        orderId: 'ord-live',
        requestedFaucetId: '0xreq',
        requestedAmount: 25n,
        autoConsume: false,
        slippageBps: 50
      }
    };
    const bloatedSpend: ITransaction = {
      id: 'bloated-for-swap-test',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 60,
      spentUsd: 10_000_000n,
      displayIcon: 'SEND',
      displayMessage: 's'.repeat(50_000)
    };
    const input: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(maxBytes - 10_000)],
      transfers: {
        [recoveredSwap.id]: codec.serializeRecoveryTransfer(recoveredSwap),
        [liveSwap.id]: codec.serializeRecoveryTransfer(liveSwap),
        [bloatedSpend.id]: codec.serializeRecoveryTransfer(bloatedSpend)
      }
    };
    expect(byteSize(input)).toBeGreaterThan(maxBytes);
    const fitted = fitRecoveryDataToBudget(input, 'mainnet');
    expect(byteSize(fitted)).toBeLessThanOrEqual(maxBytes);
    const decoded = codec.deserializeRecoveryTransfers(fitted.transfers, () => true);
    const decodedRecoveredSwap = decoded.find(r => r.id === recoveredSwap.id);
    expect(decodedRecoveredSwap?.outputNoteIds).toEqual(['0xorder-note']);
    expect(decodedRecoveredSwap?.recovery).toEqual(recovery);
    expect(decodedRecoveredSwap?.extraInputs?.autoConsume).toBe(false);
    expect(decodedRecoveredSwap?.extraInputs?.slippageBps).toBe(100);
    expect(decodedRecoveredSwap?.extraInputs?.expirySeconds).toBe(3600);
    expect(decodedRecoveredSwap?.extraInputs?.balanceScope).toBe('mainnet');
    expect(decodedRecoveredSwap?.extraInputs?.recoveredTip).toEqual({
      noteId: '0xtip',
      depth: 2,
      remainingOffered: 10n
    });
    expect(decodedRecoveredSwap?.extraInputs?.recoveredCheckpoint).toEqual({ noteId: '0xckpt', depth: 2 });
    expect(decodedRecoveredSwap?.extraInputs?.paybackVerification).toEqual({
      failedNotes: { '0xpb': { attempts: 1, nextAttemptAtMs: now * 1000 } }
    });
    const decodedLiveSwap = decoded.find(r => r.id === liveSwap.id);
    expect(decodedLiveSwap?.outputNoteIds).toEqual(['0xlive-order']);
    expect(decodedLiveSwap?.extraInputs?.autoConsume).toBe(false);
    expect(decodedLiveSwap?.extraInputs?.slippageBps).toBe(50);
    expect(decodedLiveSwap?.recovery).toBeUndefined();
  });

  it('strips settled legacy delegatedNoteFileBytes in Step 1 without running Pass 3a, and drops restored delivery fields in Pass 3a', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const settledLegacy: ITransaction = {
      id: 'settled-legacy',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 100,
      spentUsd: 10_000_000n,
      displayIcon: 'SEND',
      noteDelivery: 'relayed',
      outputNoteIds: ['0x1'],
      relayAckedNoteIds: ['0x1'],
      relayVerifyPushes: 2,
      delegatedNoteFileBytes: new Uint8Array(60_000).fill(7),
      displayMessage: 'm'.repeat(100_000)
    };
    const rawLegacy = JSON.stringify({
      ...JSON.parse(codec.serializeRecoveryTransfer(settledLegacy)),
      delegatedNoteFileBytes: { $bytes: u8ToB64(new Uint8Array(60_000).fill(7)) }
    });
    const afterStep1LegacyBytes = byteSize({
      ...retained,
      notes: [],
      transfers: { [settledLegacy.id]: codec.serializeRecoveryTransfer(settledLegacy) }
    });
    const step1Input: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(maxBytes - afterStep1LegacyBytes - 500)],
      transfers: { [settledLegacy.id]: rawLegacy }
    };
    expect(byteSize(step1Input)).toBeGreaterThan(maxBytes);
    const step1Fitted = fitRecoveryDataToBudget(step1Input, 'mainnet');
    expect(byteSize(step1Fitted)).toBeLessThanOrEqual(maxBytes);
    const [decodedLegacy] = codec.deserializeRecoveryTransfers(step1Fitted.transfers, () => true);
    expect(decodedLegacy).toBeDefined();
    expect(decodedLegacy?.delegatedNoteFileBytes).toBeUndefined();
    expect(decodedLegacy?.displayMessage).toBe('m'.repeat(100_000));

    const stoppedSend: ITransaction = {
      id: 'stopped-send',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 90,
      spentUsd: 10_000_000n,
      displayIcon: 'SEND',
      noteDelivery: 'pending',
      relayRetriesStopped: true,
      outputNoteIds: ['0x2'],
      displayMessage: 's'.repeat(100_000)
    };
    const restoredSend: ITransaction = {
      id: 'restored-send',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 80,
      spentUsd: 10_000_000n,
      retainedRecoverySpend: true,
      displayIcon: 'SEND',
      restoredFromBackup: true,
      noteDelivery: 'pending',
      outputNoteIds: ['0x3'],
      delegatedNoteFileBytes: new Uint8Array(100).fill(9),
      displayMessage: 'r'.repeat(100_000)
    };
    const rawRestored = JSON.stringify({
      ...JSON.parse(codec.serializeRecoveryTransfer(restoredSend)),
      delegatedNoteFileBytes: { $bytes: u8ToB64(new Uint8Array(100).fill(9)) }
    });
    const pass3aTarget = byteSize({
      ...retained,
      notes: [],
      transfers: {
        [stoppedSend.id]: codec.serializeRecoveryTransfer({
          ...stoppedSend,
          displayMessage: undefined,
          noteDelivery: undefined
        }),
        [restoredSend.id]: codec.serializeRecoveryTransfer({
          ...restoredSend,
          displayMessage: undefined,
          noteDelivery: undefined,
          delegatedNoteFileBytes: undefined
        })
      }
    });
    const pass3aInput: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(maxBytes - pass3aTarget - 500)],
      transfers: {
        [stoppedSend.id]: codec.serializeRecoveryTransfer(stoppedSend),
        [restoredSend.id]: rawRestored
      }
    };
    expect(byteSize(pass3aInput)).toBeGreaterThan(maxBytes);
    const fitted = fitRecoveryDataToBudget(pass3aInput, 'mainnet');
    expect(byteSize(fitted)).toBeLessThanOrEqual(maxBytes);
    const decoded = codec.deserializeRecoveryTransfers(fitted.transfers, () => true);
    const decodedStopped = decoded.find(r => r.id === stoppedSend.id);
    const decodedRestored = decoded.find(r => r.id === restoredSend.id);
    expect(decodedStopped).toBeDefined();
    expect(decodedStopped?.displayMessage).toBeUndefined();
    expect(decodedStopped?.noteDelivery).toBeUndefined();
    expect(decodedRestored).toBeDefined();
    expect(decodedRestored?.displayMessage).toBeUndefined();
    expect(decodedRestored?.noteDelivery).toBeUndefined();
    expect(decodedRestored?.delegatedNoteFileBytes).toBeUndefined();
  });

  it('defers active delegated send eviction past Pass 3a and Pass 3b-1 and strips delegated bytes before evicting older order-note swaps', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const smallDelegated = new Uint8Array(1024).fill(4);
    const bigDelegated = new Uint8Array(300_000).fill(6);
    const unpricedDelegated: ITransaction = {
      id: 'unpriced-delegated',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 200,
      displayIcon: 'SEND',
      noteDelivery: 'pending',
      outputNoteIds: ['0xu1'],
      secondaryAccountId: 'rec-u1',
      delegatedNoteFileBytes: smallDelegated
    };
    const bloatedProtected: ITransaction = {
      id: 'bloated-protected',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 60,
      spentUsd: 10_000_000n,
      displayIcon: 'SEND',
      displayMessage: 'b'.repeat(maxBytes + 1024)
    };
    const inputA: RecoveryData = {
      ...retained,
      transfers: {
        [unpricedDelegated.id]: codec.serializeRecoveryTransfer(unpricedDelegated),
        [bloatedProtected.id]: codec.serializeRecoveryTransfer(bloatedProtected)
      }
    };
    const fittedA = fitRecoveryDataToBudget(inputA, 'mainnet');
    expect(byteSize(fittedA)).toBeLessThanOrEqual(maxBytes);
    expect(fittedA.transfers['unpriced-delegated']).toBeDefined();
    const decodedA = codec.deserializeRecoveryTransfers(fittedA.transfers, () => true);
    expect(decodedA.find(r => r.id === 'unpriced-delegated')?.delegatedNoteFileBytes).toEqual(smallDelegated);

    // 36h-old active delegated send survives Step 2a, drops delegated bytes in Pass 3b-1 before shell eviction,
    // and keeps older order-note swap alive when stripping delegated bytes resolves the overflow.
    const agedDelegated: ITransaction = {
      id: 'aged-delegated',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 36 * 3600,
      displayIcon: 'SEND',
      noteDelivery: 'pending',
      outputNoteIds: ['0xa1'],
      secondaryAccountId: 'rec-a1',
      delegatedNoteFileBytes: bigDelegated
    };
    const oldOrderSwap: ITransaction = {
      id: 'old-order-swap',
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 200_000,
      displayIcon: 'SWAP',
      extraInputs: { orderNoteBytes: new Uint8Array(128).fill(8), orderId: 'old-ord', expiresAt: now + 3600 }
    };
    const inputB: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(maxBytes - 100_000)],
      transfers: {
        [agedDelegated.id]: codec.serializeRecoveryTransfer(agedDelegated),
        [oldOrderSwap.id]: codec.serializeRecoveryTransfer(oldOrderSwap)
      }
    };
    expect(byteSize(inputB)).toBeGreaterThan(maxBytes);
    const fittedB = fitRecoveryDataToBudget(inputB, 'mainnet');
    expect(byteSize(fittedB)).toBeLessThanOrEqual(maxBytes);
    expect(fittedB.transfers['aged-delegated']).toBeDefined();
    expect(fittedB.transfers['old-order-swap']).toBeDefined();
    const decodedB = codec.deserializeRecoveryTransfers(fittedB.transfers, () => true);
    expect(decodedB.find(r => r.id === 'aged-delegated')?.delegatedNoteFileBytes).toBeUndefined();
    expect(decodedB.find(r => r.id === 'old-order-swap')?.extraInputs?.orderNoteBytes).toEqual(
      new Uint8Array(128).fill(8)
    );
  });

  it('evictDroppable subtracts live post-Pass-3a byte lengths instead of recomputing snapshot size per evicted order-note swap', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const orderNoteBytes = new Uint8Array(2048).fill(9);
    const mkBloatedOldSwap = (id: string, initiatedAt: number): ITransaction => ({
      id,
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt,
      displayIcon: 'SWAP',
      displayMessage: 'm'.repeat(300_000),
      extraInputs: { orderNoteBytes, orderId: id, expiresAt: now + 3600 }
    });
    const input: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(maxBytes - 5_000)],
      transfers: Object.fromEntries(
        [0, 1, 2, 3, 4].map(i => {
          const row = mkBloatedOldSwap(`old-swap-${i}`, now - 200_000 - i * 10);
          return [row.id, codec.serializeRecoveryTransfer(row)];
        })
      )
    };
    expect(byteSize(input)).toBeGreaterThan(maxBytes);
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    try {
      const fitted = fitRecoveryDataToBudget(input, 'mainnet');
      expect(byteSize(fitted)).toBeLessThanOrEqual(maxBytes);
      const snapshotCalls = stringifySpy.mock.calls.filter(
        ([arg]) => arg && typeof arg === 'object' && 'version' in arg
      );
      // Initial + after Step 1 + after Pass 3a + at most 1 Step 2b final recheck (not 1 per evicted row).
      expect(snapshotCalls.length).toBeLessThanOrEqual(4);
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it('refuses stale-crossing refresh when journal walletStoreGeneration is undefined or empty against a defined storedGeneration', async () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const staleRow: ITransaction = {
      id: 'r-undef-gen',
      type: 'send',
      accountId,
      status: ITransactionStatus.Unconfirmed,
      initiatedAt: now - 200_000,
      amount: 100n,
      attemptId: 'att-1',
      displayIcon: 'SEND',
      mayHaveSubmitted: true,
      displayMessage: 'g'.repeat(maxBytes + 1024)
    };
    for (const walletStoreGeneration of [undefined, '']) {
      mockBulkGetTransactions.mockClear();
      const prev: RecoveryData = {
        ...retained,
        walletStoreGeneration,
        transfers: { [staleRow.id]: codec.serializeRecoveryTransfer(staleRow) }
      };
      const newRow: ITransaction = {
        id: 'tx-gen-check',
        type: 'send',
        accountId,
        status: ITransactionStatus.Unconfirmed,
        initiatedAt: now,
        displayIcon: 'SEND',
        mayHaveSubmitted: true
      };
      jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce('gen-other');
      mockGetTransaction.mockImplementation(async (id: string) =>
        id === newRow.id
          ? newRow
          : id === staleRow.id
            ? { ...staleRow, status: ITransactionStatus.Completed, completedAt: now - 10 }
            : undefined
      );
      let saved: RecoveryData | undefined;
      mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
        saved = await update(prev);
      });
      await retainWalletTransfer(newRow.id);
      expect(mockBulkGetTransactions).not.toHaveBeenCalled();
      expect(JSON.parse(saved!.transfers[staleRow.id]!).status).toBe(ITransactionStatus.Unconfirmed);
    }
  });

  it('measures JSON-escaped byte savings in Pass 3a so stripping quote-heavy bloat preserves delegated bytes and order notes', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const delegatedBytes = new Uint8Array(40_000).fill(5);
    const orderNoteBytes = new Uint8Array(256).fill(3);
    const quoteBloated: ITransaction = {
      id: 'quote-bloated',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 60,
      spentUsd: 10_000_000n,
      displayIcon: 'SEND',
      displayMessage: '"'.repeat(50_000)
    };
    const activeDelegated: ITransaction = {
      id: 'active-delegated-quote',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 200_000,
      displayIcon: 'SEND',
      noteDelivery: 'pending',
      outputNoteIds: ['0xq1'],
      delegatedNoteFileBytes: delegatedBytes
    };
    const oldOrderSwap: ITransaction = {
      id: 'old-order-quote',
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 300_000,
      displayIcon: 'SWAP',
      extraInputs: { orderNoteBytes, orderId: 'ord-q', expiresAt: now + 3600 }
    };
    const transfers = {
      [quoteBloated.id]: codec.serializeRecoveryTransfer(quoteBloated),
      [activeDelegated.id]: codec.serializeRecoveryTransfer(activeDelegated),
      [oldOrderSwap.id]: codec.serializeRecoveryTransfer(oldOrderSwap)
    };
    const compactBloated: ITransaction = {
      id: quoteBloated.id,
      type: quoteBloated.type,
      accountId,
      status: quoteBloated.status,
      initiatedAt: quoteBloated.initiatedAt,
      spentUsd: quoteBloated.spentUsd,
      displayIcon: quoteBloated.displayIcon
    };
    const targetWithoutQuotes = byteSize({
      ...retained,
      notes: [],
      transfers: {
        ...transfers,
        [quoteBloated.id]: codec.serializeRecoveryTransfer(compactBloated)
      }
    });
    const notePadding = maxBytes - targetWithoutQuotes - 512;
    const input: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(notePadding)],
      transfers
    };
    expect(byteSize(input)).toBeGreaterThan(maxBytes);
    const fitted = fitRecoveryDataToBudget(input, 'mainnet');
    expect(byteSize(fitted)).toBeLessThanOrEqual(maxBytes);
    const decoded = codec.deserializeRecoveryTransfers(fitted.transfers, () => true);
    expect(decoded.find(r => r.id === activeDelegated.id)?.delegatedNoteFileBytes).toEqual(delegatedBytes);
    expect(decoded.find(r => r.id === oldOrderSwap.id)?.extraInputs?.orderNoteBytes).toEqual(orderNoteBytes);
  });

  it('preserves bridged-send and send tracking extraInputs in Pass 3a while stripping displayMessage and raw epochCollateralRequestBytes in Step 1', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const bridgedRow: ITransaction = {
      id: 'bridged-pass3a',
      type: 'bridged-send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 60,
      spentUsd: 10_000_000n,
      displayIcon: 'SEND',
      displayMessage: 'b'.repeat(200_000),
      extraInputs: {
        provider: 'usdcx',
        destinationAddress: '0x000000000000000000000000000000000000dead',
        destinationNetwork: 11155111,
        sourceFaucetId: '0xfaucet',
        claimStatus: 'pending',
        usdcxBurn: { burnNoteId: '0xburn', domain: 0, mintRecipient: '0xdead', status: 'pending' },
        agglayerExitTxHash: '0xexit',
        agglayerDepositCnt: 7,
        oneClick: { quoteId: 'q-1', depositAddress: '0xdep', status: 'PENDING_DEPOSIT' },
        intentNonce: '0xacc:1',
        epochStatus: 'pending',
        fillTxHash: '0xfill',
        fillChainId: 42161,
        epochCollateralRequestBytes: new Uint8Array(64).fill(2)
      } as ITransaction['extraInputs']
    };
    const sendRow: ITransaction = {
      id: 'send-pass3a',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 50,
      spentUsd: 10_000_000n,
      displayIcon: 'SEND',
      displayMessage: 's'.repeat(200_000),
      extraInputs: {
        claimPacket: { packId: 'pack-1', slotCount: 1 },
        claimPacketReclaimMeta: {
          network: 'testnet',
          senderAccountId: accountId,
          createdAtBlock: 100
        },
        claimPacketReclaimSlots: [{ slotIndex: 0, noteId: '0xs0', amount: '10', status: 'active' }],
        recallBlocks: 42,
        calendarRecallTarget: '2027-02-01',
        oneClick: { quoteId: 'q-legacy', depositAddress: '0xdep2', status: 'PENDING_DEPOSIT' }
      } as ITransaction['extraInputs']
    };
    const rawBridgedStep1 = JSON.stringify({
      ...JSON.parse(codec.serializeRecoveryTransfer(bridgedRow)),
      extraInputs: {
        ...JSON.parse(codec.serializeRecoveryTransfer(bridgedRow)).extraInputs,
        epochCollateralRequestBytes: Array.from(new Uint8Array(40_000).fill(2))
      }
    });
    const afterStep1BridgedBytes = byteSize({
      ...retained,
      notes: [],
      transfers: { [bridgedRow.id]: codec.serializeRecoveryTransfer(bridgedRow) }
    });
    const step1Input: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(maxBytes - afterStep1BridgedBytes - 500)],
      transfers: { [bridgedRow.id]: rawBridgedStep1 }
    };
    expect(byteSize(step1Input)).toBeGreaterThan(maxBytes);
    const step1Fitted = fitRecoveryDataToBudget(step1Input, 'mainnet');
    expect(byteSize(step1Fitted)).toBeLessThanOrEqual(maxBytes);
    const [step1Decoded] = codec.deserializeRecoveryTransfers(step1Fitted.transfers, () => true);
    expect(step1Decoded?.extraInputs?.epochCollateralRequestBytes).toBeUndefined();
    expect(step1Decoded?.displayMessage).toBe('b'.repeat(200_000));

    const pass3aTarget = byteSize({
      ...retained,
      notes: [],
      transfers: {
        [bridgedRow.id]: codec.serializeRecoveryTransfer({ ...bridgedRow, displayMessage: undefined }),
        [sendRow.id]: codec.serializeRecoveryTransfer({ ...sendRow, displayMessage: undefined })
      }
    });
    const input: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(maxBytes - pass3aTarget - 500)],
      transfers: {
        [bridgedRow.id]: codec.serializeRecoveryTransfer(bridgedRow),
        [sendRow.id]: codec.serializeRecoveryTransfer(sendRow)
      }
    };
    expect(byteSize(input)).toBeGreaterThan(maxBytes);
    const fitted = fitRecoveryDataToBudget(input, 'mainnet');
    expect(byteSize(fitted)).toBeLessThanOrEqual(maxBytes);
    const decoded = codec.deserializeRecoveryTransfers(fitted.transfers, () => true);
    const decodedBridged = decoded.find(r => r.id === bridgedRow.id);
    const decodedSend = decoded.find(r => r.id === sendRow.id);
    expect(decodedBridged?.displayMessage).toBeUndefined();
    expect(decodedBridged?.extraInputs?.epochCollateralRequestBytes).toBeUndefined();
    expect(decodedBridged?.extraInputs?.usdcxBurn).toEqual({
      burnNoteId: '0xburn',
      domain: 0,
      mintRecipient: '0xdead',
      status: 'pending'
    });
    expect(decodedBridged?.extraInputs?.agglayerExitTxHash).toBe('0xexit');
    expect(decodedBridged?.extraInputs?.agglayerDepositCnt).toBe(7);
    expect(decodedBridged?.extraInputs?.oneClick).toEqual({
      quoteId: 'q-1',
      depositAddress: '0xdep',
      status: 'PENDING_DEPOSIT'
    });
    expect(decodedBridged?.extraInputs?.intentNonce).toBe('0xacc:1');
    expect(decodedBridged?.extraInputs?.epochStatus).toBe('pending');
    expect(decodedBridged?.extraInputs?.fillTxHash).toBe('0xfill');
    expect(decodedBridged?.extraInputs?.fillChainId).toBe(42161);
    expect(decodedSend?.displayMessage).toBeUndefined();
    expect(decodedSend?.extraInputs?.claimPacket).toEqual({ packId: 'pack-1', slotCount: 1 });
    expect(decodedSend?.extraInputs?.claimPacketReclaimMeta).toEqual({
      network: 'testnet',
      senderAccountId: accountId,
      createdAtBlock: 100
    });
    expect(decodedSend?.extraInputs?.claimPacketReclaimSlots).toEqual([
      { slotIndex: 0, noteId: '0xs0', amount: '10', status: 'active' }
    ]);
    expect(decodedSend?.extraInputs?.recallBlocks).toBe(42);
    expect(decodedSend?.extraInputs?.calendarRecallTarget).toBe('2027-02-01');
    expect(decodedSend?.extraInputs?.oneClick).toEqual({
      quoteId: 'q-legacy',
      depositAddress: '0xdep2',
      status: 'PENDING_DEPOSIT'
    });
  });

  it('accepts monotonic submitEvidence progressions and rejects dropped attempts or mutated immutable fields', async () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const baseEntry: NonNullable<ITransaction['submitEvidence']>[number] = {
      attemptId: 'att-1',
      capturedAt: now - 200_000,
      source: 'stage',
      transactionId: '0xtx1',
      outputNoteIds: ['0xn1', '0xn2'],
      submitContext: { endpoint: 'https://rpc', status: 'ok', hidden: '0', leg: 'send' },
      candidateKept: true,
      otherNetworkSince: now - 10_000
    };
    const mkPending = (id: string, submitEvidence: NonNullable<ITransaction['submitEvidence']>): ITransaction => ({
      id,
      type: 'send',
      accountId,
      status: ITransactionStatus.Unconfirmed,
      initiatedAt: now - 200_000,
      amount: 100n,
      attemptId: 'att-1',
      displayIcon: 'SEND',
      mayHaveSubmitted: true,
      submitEvidence,
      displayMessage: 'e'.repeat(400_000)
    });
    const rVerdict = mkPending('ev-verdict', [baseEntry]);
    const rPreSubmit = mkPending('ev-presubmit', [baseEntry]);
    const rGuardianRelease = mkPending('ev-guardian', [{ ...baseEntry, guardianProposalNonce: 7 }]);
    const rCtxOrder = mkPending('ev-ctx-order', [baseEntry]);
    const rDropped = mkPending('ev-dropped', [baseEntry]);
    const rMutated = mkPending('ev-mutated', [baseEntry]);
    const rUnreleased = mkPending('ev-unreleased', [{ ...baseEntry, guardianProposalNonce: 9 }]);
    const rDupLive = mkPending('ev-dup-live', [baseEntry]);

    const rows = [rVerdict, rPreSubmit, rGuardianRelease, rCtxOrder, rDropped, rMutated, rUnreleased, rDupLive];
    const previous: RecoveryData = {
      ...retained,
      walletStoreGeneration: 'gen-expected',
      transfers: Object.fromEntries(rows.map(r => [r.id, codec.serializeRecoveryTransfer(r)]))
    };
    const newRow: ITransaction = {
      id: 'tx-ev-mono',
      type: 'send',
      accountId,
      status: ITransactionStatus.Unconfirmed,
      initiatedAt: now,
      displayIcon: 'SEND',
      mayHaveSubmitted: true
    };
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValue('gen-expected');
    mockGetTransaction.mockImplementation(async (id: string) => {
      if (id === newRow.id) return newRow;
      if (id === rVerdict.id) {
        const { candidateKept: _k, otherNetworkSince: _o, ...rest } = baseEntry;
        return {
          ...rVerdict,
          status: ITransactionStatus.Failed,
          neverCommittedAt: now - 10,
          submitEvidence: [
            {
              ...rest,
              verdict: 'never-committed',
              neverCommittedBy: 'expired',
              endedBy: 'kill',
              endedAt: now - 20
            }
          ]
        };
      }
      if (id === rPreSubmit.id) {
        const { candidateKept: _k, ...rest } = baseEntry;
        return {
          ...rPreSubmit,
          status: ITransactionStatus.Completed,
          completedAt: now - 10,
          submitEvidence: [{ ...rest, preSubmitEnd: true, otherNetworkSince: now - 5 }]
        };
      }
      if (id === rGuardianRelease.id) {
        const { candidateKept: _k, ...rest } = baseEntry;
        return {
          ...rGuardianRelease,
          status: ITransactionStatus.Failed,
          neverCommittedAt: now - 10,
          submitEvidence: [{ ...rest, guardianProposalNonce: 7 }]
        };
      }
      if (id === rCtxOrder.id) {
        return {
          ...rCtxOrder,
          status: ITransactionStatus.Completed,
          completedAt: now - 10,
          submitEvidence: [
            {
              ...baseEntry,
              submitContext: { leg: 'send', hidden: '0', status: 'ok', endpoint: 'https://rpc' },
              initialSeenAtBlock: 12,
              landingSeenAtBlock: 14,
              landingSeenBy: 1
            }
          ]
        };
      }
      if (id === rDropped.id) {
        return { ...rDropped, status: ITransactionStatus.Completed, completedAt: now - 10, submitEvidence: [] };
      }
      if (id === rMutated.id) {
        return {
          ...rMutated,
          status: ITransactionStatus.Completed,
          completedAt: now - 10,
          submitEvidence: [{ ...baseEntry, outputNoteIds: ['0xn1', '0xmutated'] }]
        };
      }
      if (id === rUnreleased.id) {
        const { candidateKept: _k, ...rest } = baseEntry;
        return {
          ...rUnreleased,
          status: ITransactionStatus.Completed,
          completedAt: now - 10,
          submitEvidence: [{ ...rest, guardianProposalNonce: 9 }]
        };
      }
      if (id === rDupLive.id) {
        return {
          ...rDupLive,
          status: ITransactionStatus.Completed,
          completedAt: now - 10,
          submitEvidence: [baseEntry, { ...baseEntry }]
        };
      }
      return undefined;
    });

    let saved: RecoveryData | undefined;
    mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
      saved = await update(previous);
    });
    await retainWalletTransfer(newRow.id);
    for (const accepted of [rVerdict, rPreSubmit, rGuardianRelease, rCtxOrder]) {
      expect(saved!.transfers[accepted.id]).toBeUndefined();
    }
    for (const rejected of [rDropped, rMutated, rUnreleased, rDupLive]) {
      expect(JSON.parse(saved!.transfers[rejected.id]!).status).toBe(ITransactionStatus.Unconfirmed);
    }
  });

  it('defers active-delivery execute rows past Pass 3a and evicts them in Step 2b before older order-note swaps', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const unpricedExec: ITransaction = {
      id: 'unpriced-exec',
      type: 'execute',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 200_000,
      displayIcon: 'DEFAULT',
      noteDelivery: 'pending',
      outputNoteIds: ['0xe1'],
      secondaryAccountId: 'rec-e1'
    };
    const bloatedProtected: ITransaction = {
      id: 'bloated-for-exec',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 60,
      spentUsd: 10_000_000n,
      displayIcon: 'SEND',
      displayMessage: 'b'.repeat(maxBytes + 1024)
    };
    const inputA: RecoveryData = {
      ...retained,
      transfers: {
        [unpricedExec.id]: codec.serializeRecoveryTransfer(unpricedExec),
        [bloatedProtected.id]: codec.serializeRecoveryTransfer(bloatedProtected)
      }
    };
    const fittedA = fitRecoveryDataToBudget(inputA, 'mainnet');
    expect(byteSize(fittedA)).toBeLessThanOrEqual(maxBytes);
    expect(fittedA.transfers['unpriced-exec']).toBeDefined();

    const oldOrderSwap: ITransaction = {
      id: 'old-order-for-exec',
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 300_000,
      displayIcon: 'SWAP',
      extraInputs: { orderNoteBytes: new Uint8Array(128).fill(8), orderId: 'ord-exec', expiresAt: now + 3600 }
    };
    const baseInputB: RecoveryData = {
      ...retained,
      notes: [],
      transfers: {
        [unpricedExec.id]: codec.serializeRecoveryTransfer(unpricedExec),
        [oldOrderSwap.id]: codec.serializeRecoveryTransfer(oldOrderSwap)
      }
    };
    const inputB: RecoveryData = {
      ...baseInputB,
      notes: ['n'.repeat(maxBytes - byteSize(baseInputB) + 100)]
    };
    expect(byteSize(inputB)).toBeGreaterThan(maxBytes);
    const fittedB = fitRecoveryDataToBudget(inputB, 'mainnet');
    expect(byteSize(fittedB)).toBeLessThanOrEqual(maxBytes);
    expect(fittedB.transfers['unpriced-exec']).toBeUndefined();
    expect(fittedB.transfers['old-order-for-exec']).toBeDefined();
  });

  it('fails closed with generation_mismatch when journal walletStoreGeneration is empty string in captureWalletAccounts and retainCapturedSnapshot', async () => {
    jest
      .mocked(NoteFile.deserialize)
      .mockReset()
      .mockReturnValue(noteFile as unknown as NoteFile);
    mockJournal.read.mockResolvedValueOnce({ ...retained, walletStoreGeneration: '' });
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce('gen-other');
    const vault = mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0];
    await captureWalletAccounts(vault, [testAccount], () => {});
    expect(mockReportWalletStorageUnavailable).toHaveBeenCalledWith('generation_mismatch', {
      site: 'capture_generation_check',
      generationMismatchKind: 'stored_diverged'
    });
    expect(mockJournal.retain).not.toHaveBeenCalled();

    mockReportWalletStorageUnavailable.mockClear();
    mockJournal.read.mockResolvedValueOnce(undefined);
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce('gen-other');
    mockProxyListRecoveryNoteFilesPage.mockResolvedValueOnce({ files: [], consumed: [], nextCursor: null });
    mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
      await update({ ...retained, walletStoreGeneration: '' });
    });
    await expect(captureWalletAccounts(vault, [testAccount], () => {})).rejects.toThrow(
      storageHealth.WalletStorageUnavailableError
    );
    expect(mockReportWalletStorageUnavailable).toHaveBeenCalledWith('generation_mismatch', {
      site: 'retain_generation_check',
      generationMismatchKind: 'journal_changed_during_retain'
    });
  });

  it('deprioritizes Red Packet reclaim rows in Step 2, protects unexpired spendingLimitAuthorizationId rows, and preserves submitEvidence and authId in Pass 3a', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const plainOld: ITransaction = {
      id: 'plain-disposable',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 300_000,
      displayIcon: 'SEND',
      displayMessage: 'p'.repeat(200_000)
    };
    const redPacketOld: ITransaction = {
      id: 'red-packet-reclaim',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 400_000,
      displayIcon: 'SEND',
      displayMessage: 'r'.repeat(200_000),
      extraInputs: {
        claimPacket: { packId: 'pack-keep', slotCount: 1 },
        claimPacketReclaimMeta: {
          network: 'testnet',
          senderAccountId: accountId,
          createdAtBlock: 100
        },
        claimPacketReclaimSlots: [{ slotIndex: 0, noteId: '0xrp0', amount: '5', status: 'active' }]
      } as ITransaction['extraInputs']
    };
    const evidence: NonNullable<ITransaction['submitEvidence']> = [
      { attemptId: 'att-ev', capturedAt: now - 30, source: 'stage', transactionId: '0xevtx' }
    ];
    const unexpiredAuth: ITransaction = {
      id: 'auth-unexpired',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 60,
      displayIcon: 'SEND',
      spendingLimitAuthorizationId: 'auth-live-1',
      submitEvidence: evidence,
      displayMessage: 'a'.repeat(200_000)
    };
    const negativeAuth: ITransaction = {
      id: 'auth-negative',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: -5,
      displayIcon: 'SEND',
      spendingLimitAuthorizationId: 'auth-neg-1',
      displayMessage: 'g'.repeat(200_000)
    };
    const expiredAuth: ITransaction = {
      id: 'auth-expired',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 200,
      displayIcon: 'SEND',
      spendingLimitAuthorizationId: 'auth-old-1',
      displayMessage: 'x'.repeat(200_000)
    };
    const input: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(maxBytes - 50_000)],
      transfers: Object.fromEntries(
        [plainOld, redPacketOld, unexpiredAuth, negativeAuth, expiredAuth].map(r => [
          r.id,
          codec.serializeRecoveryTransfer(r)
        ])
      )
    };
    expect(byteSize(input)).toBeGreaterThan(maxBytes);
    const fitted = fitRecoveryDataToBudget(input, 'mainnet');
    expect(byteSize(fitted)).toBeLessThanOrEqual(maxBytes);
    // Ordinary disposable rows (plainOld and expiredAuth) are evicted before Red Packet reclaim.
    expect(fitted.transfers[plainOld.id]).toBeUndefined();
    expect(fitted.transfers[expiredAuth.id]).toBeUndefined();
    // Unexpired and fail-closed negative-timestamp authorization rows survive and keep fields through Pass 3a.
    const decoded = codec.deserializeRecoveryTransfers(fitted.transfers, () => true);
    const keptAuth = decoded.find(r => r.id === unexpiredAuth.id);
    expect(keptAuth?.spendingLimitAuthorizationId).toBe('auth-live-1');
    expect(keptAuth?.submitEvidence).toEqual(evidence);
    expect(keptAuth?.displayMessage).toBeUndefined();
    expect(decoded.find(r => r.id === negativeAuth.id)?.spendingLimitAuthorizationId).toBe('auth-neg-1');

    // Also verify Red Packet reclaim survives Step 2a and preserves its reclaim metadata when Pass 3a fits.
    const rpOnlyInput: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(maxBytes - 20_000)],
      transfers: {
        [plainOld.id]: codec.serializeRecoveryTransfer(plainOld),
        [redPacketOld.id]: codec.serializeRecoveryTransfer({
          ...redPacketOld,
          displayMessage: 'r'.repeat(40_000)
        })
      }
    };
    const rpFitted = fitRecoveryDataToBudget(rpOnlyInput, 'mainnet');
    expect(rpFitted.transfers[plainOld.id]).toBeUndefined();
    const rpDecoded = codec.deserializeRecoveryTransfers(rpFitted.transfers, () => true);
    expect(rpDecoded.find(r => r.id === redPacketOld.id)?.extraInputs?.claimPacketReclaimMeta).toEqual({
      network: 'testnet',
      senderAccountId: accountId,
      createdAtBlock: 100
    });
  });

  it('deduplicates retainWalletNotes entries by commitment identity and prefers NoteWithProof', async () => {
    const detailsB64 = u8ToB64(Uint8Array.of(1, 2, 3));
    const proofB64 = u8ToB64(Uint8Array.of(4, 5, 6));
    const sharedCommitment = '0xabc123';
    jest
      .mocked(NoteFile.deserialize)
      .mockReset()
      .mockImplementation((bytes: Uint8Array) => {
        const isProof = bytes[0] === 4;
        return {
          noteType: () => (isProof ? 'NoteWithProof' : 'NoteDetails'),
          detailsCommitment: () => sharedCommitment,
          noteId: () => undefined,
          free: jest.fn()
        } as unknown as NoteFile;
      });

    let saved: RecoveryData | undefined;
    mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
      saved = await update({ ...retained, notes: [detailsB64] });
    });
    await retainWalletNotes([proofB64], 'https://node.invalid');
    expect(saved?.notes).toEqual([proofB64]);

    let savedReverse: RecoveryData | undefined;
    mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
      savedReverse = await update({ ...retained, notes: [proofB64] });
    });
    await retainWalletNotes([detailsB64], 'https://node.invalid');
    expect(savedReverse?.notes).toEqual([proofB64]);
  });

  it('preserves unexpired spendingLimitAuthorizationId and active heldNoteIds/unconfirmed safety fields in Pass 3b-2 while dropping expired auth IDs', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const spentSince = now - 86_400;
    const makeAuthRow = (overrides: Partial<ITransaction>): ITransaction => ({
      id: 'auth-row',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 30,
      completedAt: now - 20,
      displayIcon: 'SEND',
      transactionId: '0xtx-drop-me',
      finalAccountCommitment: '0xcommit-drop-me',
      faucetId: '0xfaucet-drop-me',
      secondaryAccountId: '0xsec-drop-me',
      ...overrides
    });
    const completedAuth = makeAuthRow({
      id: 'auth-completed',
      spentUsd: 10_000n,
      spendingLimitAuthorizationId: 'auth-completed-id'
    });
    const unpricedAuth = makeAuthRow({
      id: 'auth-unpriced',
      spendingLimitAuthorizationId: 'auth-unpriced-id'
    });
    const preSubmitFailedAuth = makeAuthRow({
      id: 'auth-failed-presubmit',
      status: ITransactionStatus.Failed,
      spendingLimitAuthorizationId: 'auth-failed-presubmit-id'
    });
    const neverCommittedAuth = makeAuthRow({
      id: 'auth-failed-never',
      status: ITransactionStatus.Failed,
      mayHaveSubmitted: true,
      neverCommittedAt: now - 10,
      spendingLimitAuthorizationId: 'auth-failed-never-id'
    });
    const negativeAuth = makeAuthRow({
      id: 'auth-negative',
      initiatedAt: -7,
      spendingLimitAuthorizationId: 'auth-negative-id'
    });
    const expiredAuth = makeAuthRow({
      id: 'auth-expired',
      spentUsd: 5_000n,
      initiatedAt: now - 300,
      spendingLimitAuthorizationId: 'auth-expired-id'
    });
    const heldRow: ITransaction = {
      id: 'held-active',
      type: 'execute',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 60,
      completedAt: now - 60,
      displayIcon: 'DEFAULT',
      heldNoteIds: ['0xheld1'],
      transactionId: '0xtx-drop-held',
      finalAccountCommitment: '0xcommit-drop-held'
    };
    const expiredHeldRow: ITransaction = {
      id: 'held-expired',
      type: 'execute',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 600,
      completedAt: now - 301,
      displayIcon: 'DEFAULT',
      heldNoteIds: ['0xheld-old']
    };
    const unconfirmedFailed: ITransaction = {
      id: 'failed-unconfirmed',
      type: 'send',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 40,
      completedAt: now - 30,
      displayIcon: 'SEND',
      error: TRANSACTION_ENGINE_RECOVERED_ERROR,
      rawError: 'Request timed out',
      processingStartedAt: now - 40,
      rotationFunding: true,
      attemptId: 'att-1',
      guardianCandidate: { endpoint: 'https://guardian.test', nonce: 7, proposedAt: now - 35, attemptId: 'att-1' },
      submitEvidence: [{ attemptId: 'att-1', capturedAt: now - 35, source: 'stage' }],
      transactionId: '0xtx-drop-unc',
      finalAccountCommitment: '0xcommit-drop-unc'
    };
    const unconfirmedConsume: ITransaction = {
      id: 'failed-unconfirmed-consume',
      type: 'consume',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 45,
      completedAt: now - 35,
      displayIcon: 'RECEIVE',
      noteId: '0xclaim-keep',
      noteIds: ['0xclaim-keep'],
      consumeEntryPoint: 'claim',
      submitEvidence: [{ attemptId: 'att-c1', capturedAt: now - 40, source: 'stage' }],
      transactionId: '0xtx-drop-consume'
    };
    const unconfirmedBridge: ITransaction = {
      id: 'failed-unconfirmed-bridge',
      type: 'bridged-send',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 42,
      completedAt: now - 32,
      displayIcon: 'SEND',
      attemptId: 'att-b1',
      extraInputs: {
        provider: 'usdcx',
        destinationAddress: '0xdest',
        destinationNetwork: 'base',
        destinationChain: 'Base',
        sourceFaucetId: '0xfaucet',
        claimStatus: 'pending',
        depositReady: false
      },
      submitEvidence: [{ attemptId: 'att-b1', capturedAt: now - 38, source: 'stage' }],
      transactionId: '0xtx-drop-bridge'
    };

    const transfers = Object.fromEntries(
      [
        completedAuth,
        unpricedAuth,
        preSubmitFailedAuth,
        neverCommittedAuth,
        negativeAuth,
        expiredAuth,
        heldRow,
        expiredHeldRow,
        unconfirmedFailed,
        unconfirmedConsume,
        unconfirmedBridge
      ].map(r => [r.id, codec.serializeRecoveryTransfer(r)])
    );
    const input: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(maxBytes - 10)],
      transfers
    };
    const fitted = fitRecoveryDataToBudget(input, 'mainnet', { spentSince });
    const decoded = codec.deserializeRecoveryTransfers(fitted.transfers, () => true);
    const byId = new Map(decoded.map(row => [row.id, row]));

    expect(byId.get(completedAuth.id)?.spendingLimitAuthorizationId).toBe('auth-completed-id');
    expect(byId.get(completedAuth.id)?.transactionId).toBe('0xtx-drop-me');
    expect(byId.get(unpricedAuth.id)?.spendingLimitAuthorizationId).toBe('auth-unpriced-id');
    expect(byId.get(preSubmitFailedAuth.id)?.spendingLimitAuthorizationId).toBe('auth-failed-presubmit-id');
    expect(byId.get(neverCommittedAuth.id)?.spendingLimitAuthorizationId).toBe('auth-failed-never-id');
    expect(byId.get(negativeAuth.id)?.spendingLimitAuthorizationId).toBe('auth-negative-id');
    expect(byId.get(expiredAuth.id)?.spendingLimitAuthorizationId).toBeUndefined();
    expect(byId.get(heldRow.id)?.heldNoteIds).toEqual(['0xheld1']);
    expect(byId.get(heldRow.id)?.transactionId).toBe('0xtx-drop-held');
    expect(byId.get(expiredHeldRow.id)).toBeUndefined();
    expect(byId.get(unconfirmedFailed.id)?.error).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
    expect(byId.get(unconfirmedFailed.id)?.rawError).toBe('Request timed out');
    expect(byId.get(unconfirmedFailed.id)?.processingStartedAt).toBe(now - 40);
    expect(byId.get(unconfirmedFailed.id)?.rotationFunding).toBe(true);
    expect(byId.get(unconfirmedFailed.id)?.attemptId).toBe('att-1');
    expect(byId.get(unconfirmedFailed.id)?.guardianCandidate).toEqual({
      endpoint: 'https://guardian.test',
      nonce: 7,
      proposedAt: now - 35,
      attemptId: 'att-1'
    });
    expect(byId.get(unconfirmedFailed.id)?.submitEvidence).toHaveLength(1);
    expect(byId.get(unconfirmedFailed.id)?.transactionId).toBe('0xtx-drop-unc');
    expect(byId.get(unconfirmedConsume.id)?.noteId).toBe('0xclaim-keep');
    expect(byId.get(unconfirmedConsume.id)?.noteIds).toEqual(['0xclaim-keep']);
    expect(byId.get(unconfirmedConsume.id)?.consumeEntryPoint).toBe('claim');
    expect(byId.get(unconfirmedConsume.id)?.transactionId).toBe('0xtx-drop-consume');
    expect(byId.get(unconfirmedBridge.id)?.extraInputs).toEqual({
      provider: 'usdcx',
      destinationAddress: '0xdest',
      destinationNetwork: 'base',
      destinationChain: 'Base',
      sourceFaucetId: '0xfaucet',
      claimStatus: 'pending',
      depositReady: false
    });
    expect(byId.get(unconfirmedBridge.id)?.attemptId).toBe('att-b1');
    expect(byId.get(unconfirmedBridge.id)?.transactionId).toBe('0xtx-drop-bridge');
  });

  it('preserves earn-deposit, register-name, consume (including settlement-only reclaim), switch-guardian, outputNoteIds, and failed diagnostics in Pass 3a', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const plainDrop: ITransaction = {
      id: 'plain-drop-p3a',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 400_000,
      displayIcon: 'SEND',
      displayMessage: 'd'.repeat(200_000)
    };
    const earnDeposit: ITransaction = {
      id: 'earn-dep-1',
      type: 'earn-deposit',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 100,
      spentUsd: 100n,
      displayIcon: 'SEND',
      displayMessage: 'e'.repeat(10_000),
      outputNoteIds: ['0xearn-out'],
      extraInputs: {
        evmRecipient: '0x0000000000000000000000000000000000000001',
        marketUid: '1delta:8453:USDC',
        sourceFaucetId: '0xfaucet',
        intentNonce: 'nonce-1',
        epochStatus: 'pending',
        recallBlocks: 40,
        protocol: '1delta',
        chainId: 8453
      }
    };
    const registerName: ITransaction = {
      id: 'reg-name-1',
      type: 'register-name',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 90,
      spentUsd: 50n,
      displayIcon: 'DEFAULT',
      displayMessage: 'r'.repeat(10_000),
      extraInputs: {
        label: 'alice',
        network: 'testnet',
        registrationNoteId: '0xregnote',
        reclaimHeight: 500,
        builtAtBlock: 400,
        priceBaseUnits: '100',
        networkFeeBaseUnits: '10',
        phase: 'submitted',
        phaseUpdatedAt: now * 1000
      }
    };
    const consumeSettlementOnly: ITransaction = {
      id: 'consume-reclaim-settlement',
      type: 'consume',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 350_000,
      displayIcon: 'RECEIVE',
      displayMessage: 'c'.repeat(5_000),
      noteId: '0xrp-settled',
      noteIds: ['0xrp-settled'],
      consumeEntryPoint: 'claim',
      extraInputs: {
        claimPacketClaimedPackId: 'pack-claimed',
        claimPacketReclaimSettlement: { packId: 'pack-settled', noteIds: ['0xrp-settled'] }
      }
    };
    const consumeTracking: ITransaction = {
      id: 'consume-links',
      type: 'consume',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 80,
      displayIcon: 'RECEIVE',
      displayMessage: 'k'.repeat(5_000),
      spentUsd: 1n,
      extraInputs: {
        bridgeIn: { provider: 'usdcx', bridgeReceiveTxId: 'br-1' },
        swapOrderTxId: 'swap-1',
        swapSettleKind: 'settle',
        swapPaybackAmounts: { '0xpb': '12' },
        midenNameClaim: { label: 'alice', registerTxId: 'reg-name-1' },
        claimPacketClaim: { packId: 'p1', slotIndex: 0, noteId: '0xslot0', amount: '5' },
        claimPacketReclaimSlots: [{ packId: 'p1', slotIndex: 1, noteId: '0xslot1', amount: '5', isReclaim: true }],
        gcPurchase: {
          saleNoteId: '0xsale',
          sellerAccountId: '0xseller',
          payFaucetId: '0xpay',
          fillAmount: '1',
          gcFaucetId: '0xgc',
          expectedAmount: '2'
        }
      }
    };
    const switchGuardian: ITransaction = {
      id: 'switch-g-1',
      type: 'switch-guardian',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 70,
      spentUsd: 1n,
      displayIcon: 'DEFAULT',
      displayMessage: 'g'.repeat(5_000),
      extraInputs: {
        newGuardianEndpoint: 'https://guardian.new',
        registerFailed: true,
        switchedDirectly: true,
        directSwitchReason: 'unreachable',
        commitUnconfirmed: true
      }
    };
    const completedSend: ITransaction = {
      id: 'send-output-ids',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 60,
      spentUsd: 25n,
      displayIcon: 'SEND',
      displayMessage: 's'.repeat(5_000),
      outputNoteIds: ['0xout-send-1', '0xout-send-2']
    };
    const failedSpend: ITransaction = {
      id: 'failed-diag',
      type: 'send',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 50,
      spentUsd: 10n,
      displayIcon: 'SEND',
      displayMessage: 'f'.repeat(5_000),
      error: 'Insufficient balance',
      rawError: 'Vault balance shortfall detail',
      processingStartedAt: now - 50,
      rotationFunding: true,
      attemptId: 'att-fail-diag',
      guardianCandidate: {
        endpoint: 'https://guardian.test',
        nonce: 11,
        proposedAt: now - 50,
        attemptId: 'att-fail-diag'
      },
      noteId: '0xnote-fail',
      noteIds: ['0xnote-fail'],
      consumeEntryPoint: 'claim'
    };
    const replaceHotKeyDiscarded: ITransaction = {
      id: 'replace-hot-key-discarded',
      type: 'replace-hot-key',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 45,
      spentUsd: 1n,
      displayIcon: 'DEFAULT',
      displayMessage: 'h'.repeat(5_000),
      error: 'Transaction lost during processing',
      extraInputs: { nodeDiscarded: true }
    };

    const rows = [
      plainDrop,
      earnDeposit,
      registerName,
      consumeSettlementOnly,
      consumeTracking,
      switchGuardian,
      completedSend,
      failedSpend,
      replaceHotKeyDiscarded
    ];
    const keptRows = rows.slice(1);
    const transfers = Object.fromEntries(rows.map(r => [r.id, codec.serializeRecoveryTransfer(r)]));
    const pass3aTarget = byteSize({
      ...retained,
      notes: [],
      transfers: Object.fromEntries(
        keptRows.map(r => [r.id, codec.serializeRecoveryTransfer({ ...r, displayMessage: undefined })])
      )
    });
    const input: RecoveryData = { ...retained, notes: ['n'.repeat(maxBytes - pass3aTarget - 500)], transfers };
    const fitted = fitRecoveryDataToBudget(input, 'mainnet');
    expect(byteSize(fitted)).toBeLessThanOrEqual(maxBytes);
    expect(fitted.transfers[plainDrop.id]).toBeUndefined();

    const decoded = codec.deserializeRecoveryTransfers(fitted.transfers, () => true);
    const byId = new Map(decoded.map(row => [row.id, row]));
    for (const row of keptRows) {
      expect(byId.get(row.id)?.displayMessage).toBeUndefined();
    }
    expect(byId.get(earnDeposit.id)?.outputNoteIds).toEqual(['0xearn-out']);
    expect(byId.get(earnDeposit.id)?.extraInputs).toMatchObject({
      marketUid: '1delta:8453:USDC',
      intentNonce: 'nonce-1',
      protocol: '1delta',
      chainId: 8453
    });
    expect(byId.get(registerName.id)?.extraInputs).toMatchObject({
      label: 'alice',
      registrationNoteId: '0xregnote',
      phase: 'submitted'
    });
    expect(byId.get(consumeSettlementOnly.id)?.noteId).toBe('0xrp-settled');
    expect(byId.get(consumeSettlementOnly.id)?.noteIds).toEqual(['0xrp-settled']);
    expect(byId.get(consumeSettlementOnly.id)?.consumeEntryPoint).toBe('claim');
    expect(byId.get(consumeSettlementOnly.id)?.extraInputs).toMatchObject({
      claimPacketClaimedPackId: 'pack-claimed',
      claimPacketReclaimSettlement: { packId: 'pack-settled', noteIds: ['0xrp-settled'] }
    });
    expect(byId.get(consumeTracking.id)?.extraInputs).toMatchObject({
      bridgeIn: { provider: 'usdcx', bridgeReceiveTxId: 'br-1' },
      swapOrderTxId: 'swap-1',
      midenNameClaim: { label: 'alice', registerTxId: 'reg-name-1' },
      claimPacketClaim: { packId: 'p1', slotIndex: 0 },
      claimPacketReclaimSlots: [{ packId: 'p1', slotIndex: 1 }],
      gcPurchase: { saleNoteId: '0xsale' }
    });
    expect(byId.get(switchGuardian.id)?.extraInputs).toMatchObject({
      newGuardianEndpoint: 'https://guardian.new',
      registerFailed: true,
      switchedDirectly: true,
      commitUnconfirmed: true
    });
    expect(byId.get(completedSend.id)?.outputNoteIds).toEqual(['0xout-send-1', '0xout-send-2']);
    expect(byId.get(failedSpend.id)?.error).toBe('Insufficient balance');
    expect(byId.get(failedSpend.id)?.rawError).toBe('Vault balance shortfall detail');
    expect(byId.get(failedSpend.id)?.processingStartedAt).toBe(now - 50);
    expect(byId.get(failedSpend.id)?.rotationFunding).toBe(true);
    expect(byId.get(failedSpend.id)?.attemptId).toBe('att-fail-diag');
    expect(byId.get(failedSpend.id)?.guardianCandidate).toEqual({
      endpoint: 'https://guardian.test',
      nonce: 11,
      proposedAt: now - 50,
      attemptId: 'att-fail-diag'
    });
    expect(byId.get(failedSpend.id)?.noteId).toBe('0xnote-fail');
    expect(byId.get(failedSpend.id)?.consumeEntryPoint).toBe('claim');
    expect(byId.get(replaceHotKeyDiscarded.id)?.extraInputs).toMatchObject({ nodeDiscarded: true });
  });

  it('uses strict rolling-window cutoff in Step 2, evicts Step 2b tiers in order, and expires stale note delivery past RETRY_WINDOW_SECONDS', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const spentSince = now - 86_400;
    const atCutoff: ITransaction = {
      id: 'spend-at-cutoff',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: spentSince,
      spentUsd: 100n,
      displayIcon: 'SEND',
      displayMessage: 'a'.repeat(40_000)
    };
    const insideWindow: ITransaction = {
      id: 'spend-inside-window',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: spentSince + 1,
      spentUsd: 100n,
      displayIcon: 'SEND'
    };
    const staleDelivery: ITransaction = {
      id: 'stale-delivery-72h',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 72 * 60 * 60 - 10,
      completedAt: now - 72 * 60 * 60 - 10,
      displayIcon: 'SEND',
      noteDelivery: 'relayed',
      outputNoteIds: ['0xstale'],
      relayAckedNoteIds: ['0xstale'],
      relayVerifyPushes: 0,
      delegatedNoteFileBytes: Uint8Array.of(9, 8, 7)
    };
    const cutoffTransfers = Object.fromEntries(
      [atCutoff, insideWindow, staleDelivery].map(r => [r.id, codec.serializeRecoveryTransfer(r, now)])
    );
    const cutoffFitted = fitRecoveryDataToBudget(
      {
        ...retained,
        notes: ['n'.repeat(maxBytes - byteSize({ ...retained, notes: [], transfers: cutoffTransfers }) + 20_000)],
        transfers: cutoffTransfers
      },
      'mainnet',
      { spentSince }
    );
    expect(cutoffFitted.transfers[atCutoff.id]).toBeUndefined();
    expect(cutoffFitted.transfers[insideWindow.id]).toBeDefined();
    expect(cutoffFitted.transfers[staleDelivery.id]).toBeUndefined();

    // Compact rows (no disposable Pass 3a bloat) verifying Step 2b eviction order:
    // droppableActiveDelivery -> droppableRedPacketReclaim -> lostOrderNote -> liveOrderNote
    const activeDeliv: ITransaction = {
      id: 't1-active-delivery',
      type: 'execute',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 200_000,
      completedAt: now - 200_000,
      displayIcon: 'DEFAULT',
      noteDelivery: 'pending',
      relayNoteIds: ['0xdeliv'],
      relayRecipientId: 'recip'
    };
    const reclaimRow: ITransaction = {
      id: 't2-red-packet-reclaim',
      type: 'consume',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 300_000,
      completedAt: now - 300_000,
      displayIcon: 'RECEIVE',
      extraInputs: {
        claimPacketReclaimSettlement: { packId: 'pack-order', noteIds: ['0xrp-order'] }
      }
    };
    const lostOrder: ITransaction = {
      id: 't3-lost-order',
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 250_000,
      completedAt: now - 250_000,
      displayIcon: 'SWAP',
      extraInputs: {
        orderId: 'ord-lost',
        orderNoteBytes: new Uint8Array(64).fill(3),
        expiresAt: now + 3600
      }
    };
    const liveOrder: ITransaction = {
      id: 't4-live-order',
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 350_000,
      completedAt: now - 350_000,
      displayIcon: 'SWAP',
      extraInputs: {
        orderId: 'ord-live',
        orderNoteBytes: new Uint8Array(64).fill(4),
        expiresAt: now + 3600
      }
    };
    const lostOrderRaw = JSON.stringify({
      ...(JSON.parse(codec.serializeRecoveryTransfer(lostOrder, now)) as Record<string, unknown>),
      extraInputs: {
        orderId: 'ord-lost',
        orderNoteBytes: { $bytes: u8ToB64(new Uint8Array(5000).fill(3)) },
        expiresAt: now + 3600
      }
    });
    const tierTransfers: Record<string, string> = {
      [activeDeliv.id]: codec.serializeRecoveryTransfer(activeDeliv, now),
      [reclaimRow.id]: codec.serializeRecoveryTransfer(reclaimRow, now),
      [lostOrder.id]: lostOrderRaw,
      [liveOrder.id]: codec.serializeRecoveryTransfer(liveOrder, now)
    };
    // Keep t3's oversized orderNoteBytes stripped in Pass 3a by making it > SOLVER_ORDER_MAX_BYTES (4096).
    const baseTierBytes = byteSize({ ...retained, notes: [], transfers: tierTransfers });
    const targetForDrop1 = maxBytes - baseTierBytes + 20;
    const step1 = fitRecoveryDataToBudget(
      { ...retained, notes: ['n'.repeat(targetForDrop1)], transfers: tierTransfers },
      'mainnet',
      { spentSince }
    );
    expect(step1.transfers[activeDeliv.id]).toBeDefined();

    const makeTierBudget = (dropCount: number) => {
      const noDeliv = { ...tierTransfers };
      const lostCompact = JSON.stringify({
        ...(JSON.parse(lostOrderRaw) as Record<string, unknown>),
        extraInputs: { orderId: 'ord-lost', expiresAt: now + 3600 }
      });
      noDeliv[lostOrder.id] = lostCompact;
      const dropIds = [activeDeliv.id, reclaimRow.id, lostOrder.id, liveOrder.id];
      const sizeAfter = (count: number) => {
        const remaining = { ...noDeliv };
        for (let i = 0; i < count; i++) delete remaining[dropIds[i]!];
        return byteSize({ ...retained, notes: [], transfers: remaining });
      };
      const prevSize = sizeAfter(dropCount - 1);
      const nextSize = sizeAfter(dropCount);
      return maxBytes - Math.floor((prevSize + nextSize) / 2);
    };
    const fitDrop1 = fitRecoveryDataToBudget(
      { ...retained, notes: ['n'.repeat(makeTierBudget(1))], transfers: tierTransfers },
      'mainnet',
      { spentSince }
    );
    expect(fitDrop1.transfers[activeDeliv.id]).toBeUndefined();
    expect(fitDrop1.transfers[reclaimRow.id]).toBeDefined();
    expect(fitDrop1.transfers[lostOrder.id]).toBeDefined();
    expect(fitDrop1.transfers[liveOrder.id]).toBeDefined();

    const fitDrop2 = fitRecoveryDataToBudget(
      { ...retained, notes: ['n'.repeat(makeTierBudget(2))], transfers: tierTransfers },
      'mainnet',
      { spentSince }
    );
    expect(fitDrop2.transfers[activeDeliv.id]).toBeUndefined();
    expect(fitDrop2.transfers[reclaimRow.id]).toBeUndefined();
    expect(fitDrop2.transfers[lostOrder.id]).toBeDefined();
    expect(fitDrop2.transfers[liveOrder.id]).toBeDefined();

    const fitDrop3 = fitRecoveryDataToBudget(
      { ...retained, notes: ['n'.repeat(makeTierBudget(3))], transfers: tierTransfers },
      'mainnet',
      { spentSince }
    );
    expect(fitDrop3.transfers[activeDeliv.id]).toBeUndefined();
    expect(fitDrop3.transfers[reclaimRow.id]).toBeUndefined();
    expect(fitDrop3.transfers[lostOrder.id]).toBeUndefined();
    expect(fitDrop3.transfers[liveOrder.id]).toBeDefined();
  });

  it('keeps protected and deferred prior transfers in retainCapturedSnapshot under budget and skips redundant note parses and full-snapshot stringify', async () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const oldDelivery: ITransaction = {
      id: 'prior-active-delivery',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 10_000,
      completedAt: now - 10_000,
      displayIcon: 'SEND',
      noteDelivery: 'pending',
      relayNoteIds: ['0xn1'],
      relayRecipientId: 'recip-1'
    };
    const oldReclaim: ITransaction = {
      id: 'prior-reclaim',
      type: 'consume',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 500_000,
      displayIcon: 'RECEIVE',
      extraInputs: { claimPacketReclaimSettlement: { packId: 'pk', noteIds: ['0xrp'] } }
    };
    const oldOrder: ITransaction = {
      id: 'prior-order',
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 500_000,
      displayIcon: 'SWAP',
      extraInputs: { orderId: 'o1', orderNoteBytes: Uint8Array.of(1, 2, 3), expiresAt: now + 3600 }
    };
    const oldAuth: ITransaction = {
      id: 'prior-auth',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 30,
      displayIcon: 'SEND',
      spendingLimitAuthorizationId: 'auth-prior'
    };
    const oldHeld: ITransaction = {
      id: 'prior-held',
      type: 'execute',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 60,
      completedAt: now - 60,
      displayIcon: 'DEFAULT',
      heldNoteIds: ['0xheld-prior']
    };
    const negSpend: ITransaction = {
      id: 'prior-neg-spend',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: -10,
      spentUsd: 42n,
      displayIcon: 'SEND'
    };
    const nonTerminal: ITransaction = {
      id: 'prior-queued',
      type: 'send',
      accountId,
      status: ITransactionStatus.Queued,
      initiatedAt: now - 500_000,
      displayIcon: 'SEND'
    };
    const unconfirmedFailedReason: ITransaction = {
      id: 'prior-unconfirmed-reason',
      type: 'send',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 500_000,
      displayIcon: 'SEND',
      error: TRANSACTION_ENGINE_RECOVERED_ERROR
    };
    const unconfirmedFailedAttempt: ITransaction = {
      id: 'prior-unconfirmed-attempt',
      type: 'send',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 500_000,
      displayIcon: 'SEND',
      submitEvidence: [{ attemptId: 'att-old', capturedAt: now - 500_000, source: 'stage' }]
    };
    const definiteFailed: ITransaction = {
      id: 'prior-definite-failed',
      type: 'send',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 500_000,
      displayIcon: 'SEND',
      error: 'Ordinary failure'
    };
    const backupUnconfirmed: ITransaction = {
      id: 'prior-backup-unconfirmed',
      type: 'send',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 500_000,
      displayIcon: 'SEND',
      error: TRANSACTION_ENGINE_RECOVERED_ERROR,
      restoredFromBackup: true,
      submitEvidence: [{ attemptId: 'att-bk', capturedAt: now - 500_000, source: 'stage' }]
    };
    const unmarkedOrderLiteral = JSON.stringify({
      id: 'prior-unmarked-order-literal',
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 500_000,
      displayIcon: 'SWAP',
      extraInputs: { orderNoteBytes: { $bytes: 'AQID' } }
    });
    const stringOrderLiteral = JSON.stringify({
      id: 'prior-string-order-literal',
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 500_000,
      displayIcon: 'SWAP',
      extraInputs: { orderNoteBytes: 'AQID' }
    });
    const priorTransfers: Record<string, string> = {
      ...Object.fromEntries(
        [
          oldDelivery,
          oldReclaim,
          oldOrder,
          oldAuth,
          oldHeld,
          negSpend,
          nonTerminal,
          unconfirmedFailedReason,
          unconfirmedFailedAttempt,
          definiteFailed,
          backupUnconfirmed
        ].map(r => [r.id, codec.serializeRecoveryTransfer(r, now)])
      ),
      'prior-unmarked-order-literal': unmarkedOrderLiteral,
      'prior-string-order-literal': stringOrderLiteral
    };
    const existingNoteB64 = u8ToB64(Uint8Array.of(11, 12, 13));
    const newNoteB64 = u8ToB64(Uint8Array.of(21, 22, 23));
    mockJournal.read.mockResolvedValueOnce({
      ...retained,
      notes: [existingNoteB64],
      transfers: priorTransfers
    });
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce(retained.walletStoreGeneration);
    mockSpendingHistory.toArray.mockResolvedValueOnce([]);
    mockProxyGetAccount.mockResolvedValueOnce({ serialize: () => new Uint8Array([1]), free: jest.fn() });
    mockProxyListRecoveryNoteFilesPage.mockResolvedValueOnce({ files: [], consumed: [], nextCursor: null });
    jest
      .mocked(NoteFile.deserialize)
      .mockReset()
      .mockImplementation(
        (bytes: Uint8Array) =>
          ({
            noteType: () => 'NoteDetails',
            detailsCommitment: () => `0xnote-${bytes[0]}`,
            noteId: () => undefined,
            free: jest.fn()
          }) as unknown as NoteFile
      );
    let capturedData: RecoveryData | undefined;
    mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
      capturedData = await update({ ...retained, notes: [existingNoteB64], transfers: priorTransfers });
    });
    await captureWalletAccounts(
      mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
      mockSession.accounts,
      () => {}
    );
    for (const keptId of [
      oldDelivery.id,
      oldReclaim.id,
      oldOrder.id,
      oldAuth.id,
      oldHeld.id,
      negSpend.id,
      nonTerminal.id,
      unconfirmedFailedReason.id,
      unconfirmedFailedAttempt.id
    ]) {
      expect(capturedData?.transfers[keptId]).toBeDefined();
    }
    expect(capturedData?.transfers[definiteFailed.id]).toBeUndefined();
    expect(capturedData?.transfers[backupUnconfirmed.id]).toBeUndefined();
    // Unmarked object under BYTE_FIELDS fails deserializeRecoveryTransfers, so retainCapturedSnapshot fails closed.
    expect(capturedData?.transfers['prior-unmarked-order-literal']).toBe(unmarkedOrderLiteral);
    // Readable plain string under orderNoteBytes is not an order note and is pruned.
    expect(capturedData?.transfers['prior-string-order-literal']).toBeUndefined();

    // F9 + F10: under-budget retainWalletNotes skips full-snapshot JSON.stringify, parses new incoming notes once,
    // and skips NoteFile.deserialize on data.notes when incoming notes already exist verbatim.
    const deserializeSpy = jest.mocked(NoteFile.deserialize);
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    try {
      deserializeSpy.mockClear();
      stringifySpy.mockClear();
      mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
        await update({ ...retained, notes: [existingNoteB64], transfers: {} });
      });
      await retainWalletNotes([existingNoteB64], 'https://node.invalid');
      // Only incoming note parsed once; existing data.notes skipped via verbatim fast path.
      expect(deserializeSpy).toHaveBeenCalledTimes(1);
      expect(
        stringifySpy.mock.calls.filter(([arg]) => arg && typeof arg === 'object' && 'version' in arg)
      ).toHaveLength(0);

      deserializeSpy.mockClear();
      mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
        await update({ ...retained, notes: [existingNoteB64], transfers: {} });
      });
      await retainWalletNotes([newNoteB64], 'https://node.invalid');
      // 1 parse for incoming note (reused in merge) + 1 parse for existingNoteB64 (not 2+1).
      expect(deserializeSpy).toHaveBeenCalledTimes(2);
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it('preserves readsAsNotConfirmed, retry-safety flags, heldNoteIds on unconfirmed Failed rows, rotationFunding, replace-hot-key fields, and guards backup/unmarked-order rows', () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const spentSince = now - 86_400;

    // F21: preSubmitStop Sepolia burn with Guardian 503 stays readsAsNotConfirmed === false.
    const preSubmitStopBurn: ITransaction = {
      id: 'pre-submit-stop-burn',
      type: 'bridged-send',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 40,
      spentUsd: 10n,
      displayIcon: 'SEND',
      displayMessage: 'x'.repeat(20_000),
      error: 'GUARDIAN HTTP error 503',
      rawError: 'GUARDIAN HTTP error 503',
      preSubmitStop: true,
      proposalEffectRefused: true,
      processingStartedAt: now - 39,
      cancelledInFlightAt: now - 38,
      transactionId: '0xburn-tx',
      badgeNetwork: 'testnet',
      outputNoteIds: ['0xburn-out'],
      extraInputs: {
        provider: 'usdcx',
        destinationAddress: '0xdest',
        destinationNetwork: 11155111,
        destinationChain: 'Sepolia',
        sourceFaucetId: '0xfaucet',
        claimStatus: 'pending',
        depositReady: false,
        usdcxBurn: {
          burnNoteId: '0xburn',
          domain: 0,
          mintRecipient: '0xdest',
          status: 'failed',
          sourceNetwork: 'testnet'
        },
        marketDeposit: { market: 'perps', collateralFaucetId: '0xfaucet', amountBaseUnits: '100' },
        bridgeOperation: {
          version: 1,
          owner: 'wallet',
          operationId: 'op-1',
          revision: 'rev-1',
          sepoliaBurn: { unlockId: 'u1', noteId: '0xburn', requestHash: '0xreq', expiresAt: now + 600 },
          sourceAttempt: { phase: 'uncertain', intentNonce: 'nonce-1' },
          approvals: [
            { kind: 'source', approvedAt: now - 40 } as unknown as NonNullable<
              NonNullable<NonNullable<ITransaction['extraInputs']>['bridgeOperation']>['approvals']
            >[number]
          ],
          walletScope: { network: 'testnet', rpcUrl: 'https://rpc.test' },
          review: {
            route: { recovery: { network: 'testnet' } },
            extraHeavy: 'z'.repeat(10_000)
          } as unknown as NonNullable<NonNullable<ITransaction['extraInputs']>['bridgeOperation']>['review']
        }
      } as ITransaction['extraInputs']
    };

    // F21: Failed row with stage: 'submitting' and NETWORK_DROP (no mayHaveSubmitted) stays protected and readsAsNotConfirmed === true.
    const submittingDrop: ITransaction = {
      id: 'submitting-drop',
      type: 'send',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 300_000,
      displayIcon: 'SEND',
      displayMessage: 'y'.repeat(10_000),
      stage: 'submitting',
      error: 'Failed to fetch',
      rawError: 'Failed to fetch'
    };

    // F21: Failed row with Guardian 503 and no mayHaveSubmitted stays protected via readsAsNotConfirmed.
    const guardian503: ITransaction = {
      id: 'guardian-503',
      type: 'send',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 300_000,
      displayIcon: 'SEND',
      displayMessage: 'g'.repeat(10_000),
      error: 'GUARDIAN HTTP error 503',
      rawError: 'GUARDIAN HTTP error 503',
      extraInputs: {
        oneClick: { quoteId: 'q-legacy', depositAddress: '0xdep', status: 'PENDING_DEPOSIT' }
      } as ITransaction['extraInputs']
    };

    // F21: preSubmitKill flag survives compaction.
    const preSubmitKillRow: ITransaction = {
      id: 'pre-submit-kill',
      type: 'send',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 50,
      spentUsd: 10n,
      displayIcon: 'SEND',
      preSubmitKill: true,
      proposalEffectRefused: true,
      displayMessage: 'k'.repeat(10_000),
      extraInputs: {
        oneClick: { quoteId: 'q-kill', depositAddress: '0xdep2', status: 'FAILED' }
      } as ITransaction['extraInputs']
    };

    // F22: restoredFromBackup unconfirmed Failed row is evicted in Step 2.
    const backupFailedUnconfirmed: ITransaction = {
      id: 'backup-unconfirmed-step2',
      type: 'send',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 400_000,
      displayIcon: 'SEND',
      error: TRANSACTION_ENGINE_RECOVERED_ERROR,
      restoredFromBackup: true,
      displayMessage: 'b'.repeat(20_000)
    };

    // F24: unconfirmed Failed execute/consume rows keep heldNoteIds in Pass 3a and Pass 3b-2.
    const unconfirmedExecute: ITransaction = {
      id: 'unconfirmed-execute-held',
      type: 'execute',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 300_000,
      displayIcon: 'DEFAULT',
      heldNoteIds: ['0xheld-exec'],
      submitEvidence: [{ attemptId: 'att-exec', capturedAt: now - 200, source: 'stage' }],
      displayMessage: 'e'.repeat(10_000)
    };
    const unconfirmedConsumeHeld: ITransaction = {
      id: 'unconfirmed-consume-held',
      type: 'consume',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 300_000,
      displayIcon: 'RECEIVE',
      noteId: '0xheld-cons',
      heldNoteIds: ['0xheld-cons'],
      submitEvidence: [{ attemptId: 'att-cons', capturedAt: now - 200, source: 'stage' }],
      displayMessage: 'c'.repeat(10_000)
    };

    // F27: Completed consume row keeps rotationFunding; replace-hot-key keeps mode, revokedSignerCommitment, newHotPublicKey, and rotationRequest.
    const completedFunding: ITransaction = {
      id: 'completed-funding',
      type: 'consume',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 60,
      spentUsd: 1n,
      rotationFunding: true,
      displayIcon: 'RECEIVE',
      displayMessage: 'f'.repeat(10_000)
    };
    const replaceHotKey: ITransaction = {
      id: 'replace-hot-key-meta',
      type: 'replace-hot-key',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 55,
      spentUsd: 1n,
      displayIcon: 'DEFAULT',
      displayMessage: 'h'.repeat(10_000),
      extraInputs: {
        nodeDiscarded: true,
        mode: 'add',
        revokedSignerCommitment: '0xrevoked',
        newHotPublicKey: '0xnewhot',
        rotationRequest: { nonce: 3, target: '0xnewhot' }
      }
    };

    const legacySepoliaRetry: ITransaction = {
      id: 'legacy-sepolia-retry-bytes',
      type: 'bridged-send',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 400_000,
      firstInitiatedAt: now - 400_000,
      displayIcon: 'SEND',
      displayMessage: 'l'.repeat(10_000),
      requestBytes: new Uint8Array([10, 20, 30, 40]),
      extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 }
    };
    const agglayerBackfillRow: ITransaction = {
      id: 'agglayer-backfill-bytes',
      type: 'bridged-send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 400_000,
      displayIcon: 'SEND',
      displayMessage: 'a'.repeat(10_000),
      requestBytes: new Uint8Array([50, 60, 70, 80]),
      extraInputs: { provider: 'agglayer' }
    };

    // Pass 3a scenario: keep protected rows, fail closed on unreadable legacy object, evict backupFailedUnconfirmed and plain string order row.
    const unmarkedOrderRaw = JSON.stringify({
      id: 'unmarked-order-step2',
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 400_000,
      displayIcon: 'SWAP',
      extraInputs: { orderNoteBytes: { $bytes: 'AQID' } }
    });
    const stringOrderRaw = JSON.stringify({
      id: 'string-order-step2',
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 400_000,
      displayIcon: 'SWAP',
      extraInputs: { orderNoteBytes: 'AQID' }
    });
    const rows = [
      preSubmitStopBurn,
      submittingDrop,
      guardian503,
      preSubmitKillRow,
      backupFailedUnconfirmed,
      unconfirmedExecute,
      unconfirmedConsumeHeld,
      completedFunding,
      replaceHotKey,
      legacySepoliaRetry,
      agglayerBackfillRow
    ];
    const keptRows = rows.filter(r => r.id !== backupFailedUnconfirmed.id);
    const pass3aTransfers: Record<string, string> = {
      ...Object.fromEntries(rows.map(r => [r.id, codec.serializeRecoveryTransfer(r, now)])),
      'unmarked-order-step2': unmarkedOrderRaw,
      'string-order-step2': stringOrderRaw
    };
    // Protect a real order note so string-order-step2 is tested against plain eviction.
    const v2OrderSwap: ITransaction = {
      id: 'v2-order-swap',
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 350_000,
      displayIcon: 'SWAP',
      extraInputs: { orderNoteBytes: new Uint8Array([1, 2, 3, 4]) } as ITransaction['extraInputs']
    };
    pass3aTransfers[v2OrderSwap.id] = codec.serializeRecoveryTransfer(v2OrderSwap, now);
    const pass3aTarget = byteSize({
      ...retained,
      notes: [],
      transfers: {
        ...Object.fromEntries(
          keptRows.map(r => [r.id, codec.serializeRecoveryTransfer({ ...r, displayMessage: undefined }, now)])
        ),
        'unmarked-order-step2': unmarkedOrderRaw,
        [v2OrderSwap.id]: codec.serializeRecoveryTransfer(v2OrderSwap, now)
      }
    });
    const pass3aInput: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(maxBytes - pass3aTarget - 500)],
      transfers: pass3aTransfers
    };
    const fitted3a = fitRecoveryDataToBudget(pass3aInput, 'mainnet', { spentSince });
    expect(byteSize(fitted3a)).toBeLessThanOrEqual(maxBytes);
    expect(fitted3a.transfers['unmarked-order-step2']).toBe(unmarkedOrderRaw);
    expect(fitted3a.transfers['string-order-step2']).toBeUndefined();
    const { 'unmarked-order-step2': _unreadable, ...readableTransfers3a } = fitted3a.transfers;
    const decoded3a = new Map(codec.deserializeRecoveryTransfers(readableTransfers3a, () => true).map(r => [r.id, r]));
    expect(decoded3a.get(backupFailedUnconfirmed.id)).toBeUndefined();
    expect(decoded3a.get(v2OrderSwap.id)).toBeDefined();
    for (const row of keptRows) {
      expect(decoded3a.get(row.id)?.displayMessage).toBeUndefined();
    }
    expect(decoded3a.get(submittingDrop.id)?.stage).toBe('submitting');
    expect(readsAsNotConfirmed(decoded3a.get(submittingDrop.id)!, now)).toBe(true);
    expect(decoded3a.get(guardian503.id)).toBeDefined();
    expect(readsAsNotConfirmed(decoded3a.get(guardian503.id)!, now)).toBe(true);
    expect(decoded3a.get(preSubmitStopBurn.id)?.preSubmitStop).toBe(true);
    expect(readsAsNotConfirmed(decoded3a.get(preSubmitStopBurn.id)!, now)).toBe(false);
    expect(decoded3a.get(preSubmitKillRow.id)?.preSubmitKill).toBe(true);
    expect(decoded3a.get(preSubmitKillRow.id)?.proposalEffectRefused).toBe(true);
    expect(decoded3a.get(unconfirmedExecute.id)?.heldNoteIds).toEqual(['0xheld-exec']);
    expect(decoded3a.get(unconfirmedConsumeHeld.id)?.heldNoteIds).toEqual(['0xheld-cons']);
    expect(decoded3a.get(completedFunding.id)?.rotationFunding).toBe(true);
    expect(decoded3a.get(replaceHotKey.id)?.extraInputs).toMatchObject({
      nodeDiscarded: true,
      mode: 'add',
      revokedSignerCommitment: '0xrevoked',
      newHotPublicKey: '0xnewhot',
      rotationRequest: { nonce: 3, target: '0xnewhot' }
    });
    expect(decoded3a.get(legacySepoliaRetry.id)?.requestBytes).toEqual(legacySepoliaRetry.requestBytes);
    expect(decoded3a.get(agglayerBackfillRow.id)?.requestBytes).toEqual(agglayerBackfillRow.requestBytes);

    // Pass 3b-2 scenario: force extreme budget pressure so Pass 3b-2 strips heavy blobs while keeping safety/classification fields.
    const pass3bRows = [
      preSubmitStopBurn,
      submittingDrop,
      guardian503,
      preSubmitKillRow,
      unconfirmedExecute,
      unconfirmedConsumeHeld,
      completedFunding,
      replaceHotKey,
      legacySepoliaRetry,
      agglayerBackfillRow
    ];
    const pass3bInput: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(maxBytes - 10)],
      transfers: Object.fromEntries(pass3bRows.map(r => [r.id, codec.serializeRecoveryTransfer(r, now)]))
    };
    const fitted3b = fitRecoveryDataToBudget(pass3bInput, 'mainnet', { spentSince });
    expect(byteSize(fitted3b)).toBeLessThanOrEqual(4 * 1024 * 1024);
    const decoded3b = new Map(codec.deserializeRecoveryTransfers(fitted3b.transfers, () => true).map(r => [r.id, r]));
    for (const row of pass3bRows) {
      expect(decoded3b.get(row.id)?.displayMessage).toBeUndefined();
    }
    const burn3b = decoded3b.get(preSubmitStopBurn.id)!;
    expect(burn3b.preSubmitStop).toBe(true);
    expect(burn3b.proposalEffectRefused).toBe(true);
    expect(burn3b.processingStartedAt).toBe(now - 39);
    expect(burn3b.cancelledInFlightAt).toBe(now - 38);
    expect(burn3b.transactionId).toBe('0xburn-tx');
    expect(burn3b.badgeNetwork).toBe('testnet');
    expect(burn3b.outputNoteIds).toBeUndefined();
    expect(burn3b.extraInputs).toMatchObject({
      provider: 'usdcx',
      destinationNetwork: 11155111,
      usdcxBurn: { sourceNetwork: 'testnet' },
      marketDeposit: { market: 'perps' },
      bridgeOperation: {
        version: 1,
        owner: 'wallet',
        operationId: 'op-1',
        revision: 'rev-1',
        sepoliaBurn: { unlockId: 'u1', noteId: '0xburn', requestHash: '0xreq', expiresAt: now + 600 },
        sourceAttempt: { phase: 'uncertain', intentNonce: 'nonce-1' },
        review: { route: { recovery: { network: 'testnet' } } }
      }
    });
    const burnOp3b = burn3b.extraInputs?.bridgeOperation as Record<string, unknown>;
    expect(burnOp3b.approvals).toBeUndefined();
    expect(burnOp3b.walletScope).toBeUndefined();
    expect((burnOp3b.review as Record<string, unknown>).extraHeavy).toBeUndefined();
    expect(decoded3b.get(submittingDrop.id)?.stage).toBe('submitting');
    expect(readsAsNotConfirmed(decoded3b.get(submittingDrop.id)!, now)).toBe(true);
    expect(decoded3b.get(guardian503.id)?.extraInputs).toMatchObject({
      oneClick: { quoteId: 'q-legacy' }
    });
    expect(decoded3b.get(preSubmitKillRow.id)?.preSubmitKill).toBe(true);
    expect(decoded3b.get(preSubmitKillRow.id)?.proposalEffectRefused).toBe(true);
    expect(decoded3b.get(preSubmitKillRow.id)?.extraInputs).toMatchObject({
      oneClick: { quoteId: 'q-kill' }
    });
    expect(decoded3b.get(unconfirmedExecute.id)?.heldNoteIds).toEqual(['0xheld-exec']);
    expect(decoded3b.get(unconfirmedConsumeHeld.id)?.heldNoteIds).toEqual(['0xheld-cons']);
    expect(decoded3b.get(completedFunding.id)?.rotationFunding).toBe(true);
    expect(decoded3b.get(replaceHotKey.id)?.extraInputs).toMatchObject({
      nodeDiscarded: true,
      mode: 'add',
      revokedSignerCommitment: '0xrevoked',
      newHotPublicKey: '0xnewhot',
      rotationRequest: { nonce: 3, target: '0xnewhot' }
    });
    expect(decoded3b.get(legacySepoliaRetry.id)?.firstInitiatedAt).toBe(now - 400_000);
    expect(decoded3b.get(legacySepoliaRetry.id)?.requestBytes).toEqual(legacySepoliaRetry.requestBytes);
    expect(decoded3b.get(agglayerBackfillRow.id)?.requestBytes).toEqual(agglayerBackfillRow.requestBytes);

    // F28: fitRecoveryDataToBudget forwards nowSec (= spentSince + MAX_WINDOW_SECONDS) to serializeRecoveryTransfer.
    const expiredDelivery: ITransaction = {
      id: 'expired-by-spent-since',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 100,
      completedAt: now - 100,
      spentUsd: 1n,
      displayIcon: 'SEND',
      noteDelivery: 'pending',
      delegatedNoteFileBytes: new Uint8Array(64).fill(5)
    };
    const futureSpentSince = now + RETRY_WINDOW_SECONDS;
    const f28Input: RecoveryData = {
      ...retained,
      notes: ['n'.repeat(maxBytes - 10)],
      transfers: { [expiredDelivery.id]: codec.serializeRecoveryTransfer(expiredDelivery, now) }
    };
    const serializeSpy = jest.mocked(Repo.serializeRecoveryTransfer);
    serializeSpy.mockClear();
    fitRecoveryDataToBudget(f28Input, 'mainnet', { spentSince: futureSpentSince });
    expect(serializeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: expiredDelivery.id }),
      futureSpentSince + 86_400
    );
  });

  it('preserves unknown $recoveryEncoding and malformed v2 $bytes rows verbatim without outranking valid deliveries or reclaims', async () => {
    installRealCodec();
    const now = Math.floor(Date.now() / 1000);
    const spentSince = now - 86_400;
    const unknownEncRaw = JSON.stringify({
      id: 'unknown-enc-3',
      $recoveryEncoding: 3,
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 500_000,
      displayIcon: 'SWAP',
      extraInputs: { orderNoteBytes: { $bytes: 'AQID' } }
    });
    const malformedV2Raw = JSON.stringify({
      id: 'malformed-v2-bytes',
      $recoveryEncoding: 2,
      type: 'swap',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 500_000,
      displayIcon: 'SWAP',
      extraInputs: { orderNoteBytes: { $bytes: 'not-base64!' } }
    });
    const plainDrop: ITransaction = {
      id: 'plain-evict-for-unreadable',
      type: 'send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 400_000,
      displayIcon: 'SEND',
      displayMessage: 'p'.repeat(40_000)
    };
    const activeDelivery: ITransaction = {
      id: 'valid-active-delivery',
      type: 'execute',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 300_000,
      completedAt: now - 300_000,
      displayIcon: 'DEFAULT',
      noteDelivery: 'pending',
      relayNoteIds: ['0xdeliv'],
      relayRecipientId: 'recip'
    };
    const reclaimRow: ITransaction = {
      id: 'valid-reclaim',
      type: 'consume',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 350_000,
      completedAt: now - 350_000,
      displayIcon: 'RECEIVE',
      extraInputs: { claimPacketReclaimSettlement: { packId: 'pack-1', noteIds: ['0xrp'] } }
    };
    const transfers: Record<string, string> = {
      'unknown-enc-3': unknownEncRaw,
      'malformed-v2-bytes': malformedV2Raw,
      [plainDrop.id]: codec.serializeRecoveryTransfer(plainDrop, now),
      [activeDelivery.id]: codec.serializeRecoveryTransfer(activeDelivery, now),
      [reclaimRow.id]: codec.serializeRecoveryTransfer(reclaimRow, now)
    };
    const targetWithoutPlain = byteSize({
      ...retained,
      notes: [],
      transfers: Object.fromEntries(Object.entries(transfers).filter(([id]) => id !== plainDrop.id))
    });
    const fitted = fitRecoveryDataToBudget(
      { ...retained, notes: ['n'.repeat(maxBytes - targetWithoutPlain - 500)], transfers },
      'mainnet',
      { spentSince }
    );
    expect(byteSize(fitted)).toBeLessThanOrEqual(maxBytes);
    expect(fitted.transfers[plainDrop.id]).toBeUndefined();
    expect(fitted.transfers['unknown-enc-3']).toBe(unknownEncRaw);
    expect(fitted.transfers['malformed-v2-bytes']).toBe(malformedV2Raw);
    expect(fitted.transfers[activeDelivery.id]).toBeDefined();
    expect(fitted.transfers[reclaimRow.id]).toBeDefined();

    // Even under extreme budget pressure, unreadable entries are never evicted.
    const extreme = fitRecoveryDataToBudget({ ...retained, notes: ['n'.repeat(maxBytes - 10)], transfers }, 'mainnet', {
      spentSince
    });
    expect(extreme.transfers['unknown-enc-3']).toBe(unknownEncRaw);
    expect(extreme.transfers['malformed-v2-bytes']).toBe(malformedV2Raw);

    // retainCapturedSnapshot keeps unreadable entries, legacy Sepolia retry, and Agglayer backfill rows verbatim.
    const legacySepolia: ITransaction = {
      id: 'prior-legacy-sepolia',
      type: 'bridged-send',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 500_000,
      firstInitiatedAt: now - 500_000,
      displayIcon: 'SEND',
      requestBytes: new Uint8Array([1, 2, 3, 4]),
      extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 }
    };
    const agglayerBackfill: ITransaction = {
      id: 'prior-agg-backfill',
      type: 'bridged-send',
      accountId,
      status: ITransactionStatus.Completed,
      initiatedAt: now - 500_000,
      displayIcon: 'SEND',
      requestBytes: new Uint8Array([5, 6, 7, 8]),
      extraInputs: { provider: 'agglayer' }
    };
    const definiteFailed: ITransaction = {
      id: 'prior-droppable-failed',
      type: 'send',
      accountId,
      status: ITransactionStatus.Failed,
      initiatedAt: now - 500_000,
      displayIcon: 'SEND',
      error: 'Ordinary failure'
    };
    const priorTransfers: Record<string, string> = {
      'unknown-enc-3': unknownEncRaw,
      'malformed-v2-bytes': malformedV2Raw,
      [legacySepolia.id]: codec.serializeRecoveryTransfer(legacySepolia, now),
      [agglayerBackfill.id]: codec.serializeRecoveryTransfer(agglayerBackfill, now),
      [definiteFailed.id]: codec.serializeRecoveryTransfer(definiteFailed, now)
    };
    mockJournal.read.mockResolvedValueOnce({ ...retained, notes: [], transfers: priorTransfers });
    jest.mocked(Repo.readWalletStoreGeneration).mockResolvedValueOnce(retained.walletStoreGeneration);
    mockSpendingHistory.toArray.mockResolvedValueOnce([]);
    mockProxyGetAccount.mockResolvedValueOnce({ serialize: () => new Uint8Array([1]), free: jest.fn() });
    mockProxyListRecoveryNoteFilesPage.mockResolvedValueOnce({ files: [], consumed: [], nextCursor: null });
    let capturedData: RecoveryData | undefined;
    mockJournal.retain.mockImplementationOnce(async (update: (data: RecoveryData) => Promise<RecoveryData>) => {
      capturedData = await update({ ...retained, notes: [], transfers: priorTransfers });
    });
    await captureWalletAccounts(
      mockSession.vault as unknown as Parameters<typeof captureWalletAccounts>[0],
      mockSession.accounts,
      () => {}
    );
    expect(capturedData?.transfers['unknown-enc-3']).toBe(unknownEncRaw);
    expect(capturedData?.transfers['malformed-v2-bytes']).toBe(malformedV2Raw);
    expect(capturedData?.transfers[legacySepolia.id]).toBeDefined();
    expect(capturedData?.transfers[agglayerBackfill.id]).toBeDefined();
    expect(capturedData?.transfers[definiteFailed.id]).toBeUndefined();
  });
});
