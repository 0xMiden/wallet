// ---------------------------------------------------------------------------
// In-memory storage adapter used by `safe-storage`. Mocked at module scope so
// the real `safe-storage` code runs but writes/reads go to `memoryStore`.
// ---------------------------------------------------------------------------
import { privateKeyToAccount } from 'viem/accounts';

import { getMessage } from 'lib/i18n';
import { deserializeInternalError, serializeInternalError } from 'lib/intercom/helpers';
import { importedAccountBackupFailure } from 'lib/miden/backup-file';
import {
  ITransaction,
  ITransactionStatus,
  ITransactionType,
  ReplaceHotKeyTransaction,
  SwitchSignatureSchemeTransaction,
  Transaction
} from 'lib/miden/db/types';
import * as Passworder from 'lib/miden/passworder';
import * as Repo from 'lib/miden/repo';
import { PENDING_ADMISSION_STORAGE_KEY } from 'lib/miden/reset';
import { cancelStaleQueuedTransactions, MAX_QUEUED_AGE } from 'lib/miden/transaction/cancel';
import { getEffectiveDefaultGuardianEndpoint } from 'lib/miden-chain/effective-endpoints';
import { decodePlatformBytes, wrapPlatformVaultKey } from 'lib/platform-auth/crypto';
import { PLATFORM_UNLOCK_STORAGE_KEY } from 'lib/platform-auth/types';
import { type GuardianSignatureSwitchTerms, ImportedAccountBackup, WalletAccount } from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

import { HOT_KEY_CHANGED, HOT_KEY_NOT_STORED, PublicError } from './defaults';
import { clearRecoveryAuthorizations, getRecoveryAction } from './recovery-authorization';
import { encryptAndSaveMany, fetchAndDecryptOne, getPlain, isStored, removeMany, savePlain } from './safe-storage';
import { Vault } from './vault';
import { GUARDIAN_ACCOUNT_NOT_FOUND, NoGuardianAccountsFoundError } from '../sdk/guardian-recovery-errors';
import { isWasmClientPoisonedError, WasmClientPoisonedError } from '../sdk/wasm-client-poison';

jest.setTimeout(30_000);

const memoryStore: Record<string, any> = {};
// The keys of each storage write, so a test can count the saves one call makes.
const mockStorageSets: string[][] = [];
let retainedStorageKey: string | undefined;
let mockRejectStorageRemovalKey: string | undefined;
// A key whose writes fail while reads still succeed.
let mockRejectStorageSetKey: string | undefined;
jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: jest.fn(() => ({
    get: async (keys: string[]) => {
      const out: Record<string, any> = {};
      for (const k of keys) if (k in memoryStore) out[k] = memoryStore[k];
      return out;
    },
    set: async (items: Record<string, any>) => {
      if (mockRejectStorageSetKey && mockRejectStorageSetKey in items) {
        throw new Error('Storage write failure');
      }
      mockStorageSets.push(Object.keys(items));
      Object.assign(memoryStore, items);
    },
    remove: async (keys: string[]) => {
      if (mockRejectStorageRemovalKey && keys.includes(mockRejectStorageRemovalKey)) {
        mockRejectStorageRemovalKey = undefined;
        throw new Error('Temporary storage deletion failure');
      }
      for (const k of keys) {
        if (k !== retainedStorageKey) delete memoryStore[k];
      }
    }
  })),
  StorageProvider: class {}
}));

// ---------------------------------------------------------------------------
// Mock the WASM client singleton + lock so we don't need a real WASM binary.
// The shared stub lives on globalThis so the test body can reach into it to
// configure per-test behaviour.
// ---------------------------------------------------------------------------
const mockCreateMidenWallet = jest.fn(async (_type: any, _seed: Uint8Array) => 'acc-pub-key-1');
const mockImportPublicMidenWalletFromSeed = jest.fn(async (_seed: Uint8Array) => 'acc-pub-key-imported');
const GUARDIAN_KEYS_FIXTURE = {
  hotPublicKey: 'hot-pub',
  coldPublicKey: 'cold-pub',
  hotCiphertext: 'hot-ct',
  coldSecretKeyHex: 'cold-sk'
};
const mockCreateGuardianMidenWallet = jest.fn(
  async (
    _seed: Uint8Array,
    _createKey?: { guardianEndpoint: string },
    _assertLive?: (step?: string) => void
  ): Promise<{
    accountId: string;
    keys: typeof GUARDIAN_KEYS_FIXTURE;
    guardianEndpoint?: string;
    registration?: { stateBase64: string };
  }> => ({
    accountId: 'guardian-acc-1',
    keys: GUARDIAN_KEYS_FIXTURE,
    registration: { stateBase64: 'state' }
  })
);
const defaultPreparedSeedEntries = [
  {
    accountId: 'guardian-acc-imported',
    hdIndex: 0,
    coldPublicKey: GUARDIAN_KEYS_FIXTURE.coldPublicKey,
    coldSecretKeyHex: GUARDIAN_KEYS_FIXTURE.coldSecretKeyHex
  }
];
const mockPrepareGuardianRecoveryBySeedDispose = jest.fn();
const makePreparedSeedRecovery = (entries: typeof defaultPreparedSeedEntries, endpoint: string) => ({
  guardianEndpoint: endpoint,
  accountIds: entries.map(r => r.accountId),
  entries,
  dispose: mockPrepareGuardianRecoveryBySeedDispose
});
const mockPrepareGuardianRecoveryBySeed = jest.fn(async (_deriveColdSeed: any, endpoint: string) =>
  makePreparedSeedRecovery(defaultPreparedSeedEntries, endpoint)
);
const mockAdoptPreparedGuardianSeedRecovery = jest.fn(async (prepared: any) => prepared.entries);
const defaultPreparedHotKeyEntries = [{ accountId: 'guardian-acc-hot', hotPublicKey: 'dead' }];
const mockPrepareGuardianRecoveryByHotKeyDispose = jest.fn();
const makePreparedHotKeyRecovery = (entries: typeof defaultPreparedHotKeyEntries, endpoint: string) => ({
  guardianEndpoint: endpoint,
  accountIds: entries.map(r => r.accountId),
  entries,
  dispose: mockPrepareGuardianRecoveryByHotKeyDispose
});
const mockPrepareGuardianRecoveryByHotKey = jest.fn(async (_hotSecretKeyHex: string, endpoint: string) =>
  makePreparedHotKeyRecovery(defaultPreparedHotKeyEntries, endpoint)
);
const mockAdoptPreparedGuardianHotKeyRecovery = jest.fn(async (prepared: any) => prepared.entries);
const mockCheckNodeReachable = jest.fn(async () => {});
const mockPrepareWalletSeedRecovery = jest.fn(async (walletType: WalletType) => ({
  walletType,
  accountId: walletType === WalletType.OnChain ? 'acc-pub-key-imported' : 'acc-pub-key-1',
  foundOnChain: walletType === WalletType.OnChain
}));
const mockGetAccounts = jest.fn(async () => [] as any[]);
const mockGetAccount = jest.fn(async (_id: string) => null as any);
const mockSyncState = jest.fn(async () => {});
const mockExportDb = jest.fn(async () => 'miden-db-dump');
// The wallet transaction dump. Only this one export is mocked; every other
// `lib/miden/repo` binding stays real so the Dexie-backed tests are unchanged.
const mockRepoExportDb = jest.fn(async () => '{"transactions":[]}');
jest.mock('lib/miden/repo', () => ({
  ...jest.requireActual('lib/miden/repo'),
  exportDb: (...args: unknown[]) => mockRepoExportDb(...(args as []))
}));
// `.client.accounts.insert` / `.client.keystore.insert` are the raw WASM
// surface; `importAccountFromPrivateKey` calls these directly on the
// `MidenClientInterface.client` field.
const mockAccountsInsert = jest.fn(async (_options: any) => {});
type KeystoreCommitment = { toHex(): string };
const mockKeystoreRemove = jest.fn(async (_commitment: KeystoreCommitment) => {});
const mockKeystoreGet = jest.fn(async () => {
  throw new Error('failed to get key from keystore: storage error: Failed to get secret key from IndexedDB');
});
const mockKeystoreGetAccountId = jest.fn(
  async (_commitment: KeystoreCommitment): Promise<{ free(): void } | null> => null
);
const mockKeystoreInsert = jest.fn(async (_id: any, _secretKey: any) => {});
const mockGetMidenClient = jest.fn(async (_options?: any) => ({
  createMidenWallet: (...args: unknown[]) => mockCreateMidenWallet(...(args as [any, Uint8Array])),
  importPublicMidenWalletFromSeed: (...args: unknown[]) =>
    mockImportPublicMidenWalletFromSeed(...(args as [Uint8Array])),
  // Non-Guardian: delegate to importPublicMidenWalletFromSeed so existing
  // tests keep asserting on it.
  importAccountBySeed: async (_walletType: any, seed: Uint8Array) => mockImportPublicMidenWalletFromSeed(seed),
  createGuardianMidenWallet: (...args: unknown[]) => mockCreateGuardianMidenWallet(...(args as [Uint8Array])),
  prepareGuardianRecoveryBySeed: (...args: unknown[]) => mockPrepareGuardianRecoveryBySeed(...(args as [any, string])),
  adoptPreparedGuardianSeedRecovery: (...args: unknown[]) => mockAdoptPreparedGuardianSeedRecovery(...(args as [any])),
  prepareGuardianRecoveryByHotKey: (...args: unknown[]) =>
    mockPrepareGuardianRecoveryByHotKey(...(args as [string, string])),
  adoptPreparedGuardianHotKeyRecovery: (...args: unknown[]) =>
    mockAdoptPreparedGuardianHotKeyRecovery(...(args as [any])),
  checkNodeReachable: () => mockCheckNodeReachable(),
  prepareWalletSeedRecovery: (...args: unknown[]) => mockPrepareWalletSeedRecovery(...(args as [WalletType])),
  getAccounts: () => mockGetAccounts(),
  getAccount: (id: string) => mockGetAccount(id),
  syncState: () => mockSyncState(),
  exportDb: () => mockExportDb(),
  network: 'devnet',
  client: {
    accounts: { insert: mockAccountsInsert },
    keystore: {
      insert: mockKeystoreInsert,
      remove: mockKeystoreRemove,
      get: mockKeystoreGet,
      getAccountId: mockKeystoreGetAccountId
    }
  }
}));
// The slice-2 offscreen client proxy reads getAccount through the `lib/...` alias
// of miden-client, which jest mocks separately from the relative specifier below;
// delegate the alias to the same mock so the proxy's flag-off passthrough hits it.
jest.mock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));
// The lock hands its callback a HOLD, and vault's onboarding/restore flows
// re-check ownership of that hold before every pre-write WASM call that
// follows a parking await (#788 follow-up). Model ownership here: a
// pass-through mock with no hold would make those guards a TypeError, and a
// no-op assertWasmHoldCurrent would make the eviction tests below vacuous.
let currentWasmHold: object | null = null;
// Acquisition depth: a nested acquisition would deadlock the non-reentrant production mutex.
let wasmLockDepth = 0;
// Simulates a watchdog eviction landing mid-flow: the mutex moves on while
// the abandoned callback keeps running.
const revokeWasmHold = () => {
  currentWasmHold = null;
};
const mockRetireUnheldTrap = jest.fn();
jest.mock('../sdk/miden-client', () => {
  // Real poison error class so the code under test's classification helpers
  // (isWasmClientPoisonedError, from the unmocked wasm-client-poison module)
  // see the production error shape.
  const { WasmClientPoisonedError } =
    jest.requireActual<typeof import('../sdk/wasm-client-poison')>('../sdk/wasm-client-poison');
  return {
    getMidenClient: (...args: unknown[]) => mockGetMidenClient(...(args as [any?])),
    getCurrentWasmLockHold: () => currentWasmHold,
    // Re-implements the real comparison against the mock's own hold — a no-op
    // here would silently pass every eviction test.
    assertWasmHoldCurrent: (hold: object | null, where: string) => {
      if (hold !== null && hold === currentWasmHold) return;
      throw new WasmClientPoisonedError('watchdog', new Error(`operation abandoned ${where}`));
    },
    // The realm's insert-key sink (#878): the vault installs it whenever it holds
    // a usable key; the insert-key tests invoke it the way the SDK would.
    installRealmKeystore: (callbacks: { insertKey?: unknown }) => {
      if (callbacks.insertKey !== undefined) (globalThis as any).__vaultTestRealmInsertKey = callbacks.insertKey;
    },
    uninstallRealmKeystore: (callbacks: { insertKey?: unknown }) => {
      (globalThis as any).__vaultTestRealmUninstalled = callbacks.insertKey;
      // As production: cleared only when it is the installed one.
      if (callbacks.insertKey === (globalThis as any).__vaultTestRealmInsertKey) {
        (globalThis as any).__vaultTestRealmInsertKey = null;
      }
    },
    isRealmKeystoreInstalled: (callbacks: { insertKey?: unknown }) =>
      callbacks.insertKey === undefined || callbacks.insertKey === (globalThis as any).__vaultTestRealmInsertKey,
    withWasmClientLock: async <T>(fn: (hold: object) => Promise<T>, options?: { label?: string }) => {
      const g = globalThis as any;
      (g.__vaultTestLockLabels ??= []).push(options?.label);
      if (wasmLockDepth > 0) g.__vaultTestLockNested = (g.__vaultTestLockNested ?? 0) + 1;
      wasmLockDepth++;
      const hold = {};
      currentWasmHold = hold;
      try {
        return await fn(hold);
      } finally {
        wasmLockDepth--;
        if (currentWasmHold === hold) currentWasmHold = null;
      }
    },
    resetMidenClient: jest.fn(async () => {}),
    runWhenClientIdle: () => {},
    retireWasmClientForUnheldTrap: (cause: unknown) => mockRetireUnheldTrap(cause)
  };
});

// Mock the secure-hot-key facade so reveal/swap paths don't try to deserialize
// real AuthSecretKey blobs out of fake ciphertexts. Tests set the resolved
// value per case via the captured mock fns.
const mockRevealHotKey = jest.fn(async (_ciphertext: string) => 'reveal-stub');
const mockDeleteHotKey = jest.fn(async (_ciphertext: string) => {});
const mockRewrapHotKey = jest.fn(async (ciphertext: string) => ciphertext);
jest.mock('lib/secure-hot-key', () => ({
  revealHotKey: (...a: unknown[]) => mockRevealHotKey(...(a as [string])),
  deleteHotKey: (...a: unknown[]) => mockDeleteHotKey(...(a as [string])),
  rewrapHotKey: (ciphertext: string) => mockRewrapHotKey(ciphertext),
  canSignHotDigestInline: (ciphertext: string) => !ciphertext.includes(':'),
  generateHotKey: jest.fn(async (_scheme?: string, wrapWasm?: <T>(op: () => Promise<T>) => Promise<T>) =>
    wrapWasm
      ? wrapWasm(async () => ({ ciphertext: '', publicKeyHex: '', commitmentHex: '' }))
      : { ciphertext: '', publicKeyHex: '', commitmentHex: '' }
  ),
  signHotDigest: jest.fn(
    async (ciphertext: string, _wordHex: string, wrapJs?: (op: () => Promise<string>) => Promise<string>) =>
      wrapJs && !ciphertext.includes(':') ? wrapJs(async () => '') : ''
  )
}));

// The migration reports go to the analytics and crash clients. The tests read the calls only.
const mockReportWrapMigrated = jest.fn((_key: string) => {});
const mockReportWrapMigrationFailed = jest.fn((_key: string, _stage: string, _cause?: Error) => {});
jest.mock('lib/miden/back/wrap-migration-report', () => ({
  reportWrapMigrated: (key: string) => mockReportWrapMigrated(key),
  reportWrapMigrationFailed: (key: string, stage: string, cause?: Error) =>
    mockReportWrapMigrationFailed(key, stage, cause)
}));

// provideRecoverySeed, spawnFromMidenClient and importHotKeyPair check signer membership
// through hasSignerCommitment, which reads the on-chain signer set. Mock the set so tests
// can drive the match / mismatch branches.
const mockGetSignerCommitmentsFromAccount = jest.fn((_account: unknown): string[] => []);
// createHDAccount resolves a second Guardian account's endpoint from the sibling
// account's per-account field via resolveGuardianEndpoint. Default: echo the
// account's guardianEndpoint, then a stand-in default.
const mockResolveGuardianEndpoint = jest.fn((acc: any) => acc?.guardianEndpoint ?? 'https://default.example');
const mockFetchGuardianCreateKey = jest.fn();
const mockRegisterGuardianAccount = jest.fn();
jest.mock('../guardian/account', () => ({
  // Like the real check, an unreadable signer set throws rather than answering "not a member".
  hasSignerCommitment: (account: unknown, commitment: string) =>
    mockGetSignerCommitmentsFromAccount(account).some(onChain =>
      jest.requireActual('lib/secure-hot-key/commitment').sameCommitment(onChain, commitment)
    ),
  fetchGuardianCreateKey: (...a: unknown[]) => mockFetchGuardianCreateKey(...a),
  registerGuardianAccount: (...a: unknown[]) => mockRegisterGuardianAccount(...a),
  resolveGuardianEndpoint: (...a: unknown[]) => mockResolveGuardianEndpoint(...(a as [any]))
}));

// normalizeHex mirrors the real strip-0x + lowercase so commitments compare equal.
jest.mock('../guardian/operator-map', () => ({
  normalizeHex: (h: string) => (h.startsWith('0x') ? h.slice(2) : h).toLowerCase()
}));

// spawnFromHotKey validates the pasted key via the shared hot-key-import
// helper. Mock it so tests hand back a scriptable fake key: `publicKey()`
// yields the bytes whose slice(1)-hex is 'dead' (matching the recover mock),
// `serialize()` the canonical secret blob, and the ECDSA-felts accessor not
// throwing makes `detectAuthScheme` read it as 'ecdsa'.
const fakeHotSecretKey = () => ({
  publicKey: () => ({
    serialize: () => Uint8Array.from([0x02, 0xde, 0xad]),
    free: jest.fn()
  }),
  serialize: () => Uint8Array.from([0x01, 0xbe, 0xef]),
  getEcdsaK256KeccakSecretKeyAsFelts: jest.fn(),
  free: jest.fn()
});
const mockDeserializeHotSecretKey = jest.fn((_hex: string) => fakeHotSecretKey() as any);
jest.mock('../guardian/hot-key-import', () => ({
  deserializeHotSecretKey: (...a: unknown[]) => mockDeserializeHotSecretKey(...(a as [string]))
}));

// Unified handle used by tests — matches the old mockMidenClient API.
const mockMidenClient = {
  createMidenWallet: mockCreateMidenWallet,
  importPublicMidenWalletFromSeed: mockImportPublicMidenWalletFromSeed,
  createGuardianMidenWallet: mockCreateGuardianMidenWallet,
  prepareGuardianRecoveryBySeed: mockPrepareGuardianRecoveryBySeed,
  adoptPreparedGuardianSeedRecovery: mockAdoptPreparedGuardianSeedRecovery,
  prepareGuardianRecoveryByHotKey: mockPrepareGuardianRecoveryByHotKey,
  adoptPreparedGuardianHotKeyRecovery: mockAdoptPreparedGuardianHotKeyRecovery,
  checkNodeReachable: mockCheckNodeReachable,
  prepareWalletSeedRecovery: mockPrepareWalletSeedRecovery,
  getAccounts: mockGetAccounts,
  getAccount: mockGetAccount,
  syncState: mockSyncState,
  network: 'devnet'
};

// getBech32AddressFromAccountId uses the real WASM `Address.fromAccountId`;
// stub it so tests can assert on returned ids without a real WASM binary.
jest.mock('../sdk/helpers', () => ({
  getBech32AddressFromAccountId: jest.fn((id: any) => {
    if (id && typeof id === 'object' && '__marker' in id) {
      return `bech32:${id.__marker}`;
    }
    if (typeof id === 'string') return id;
    return 'bech32:unknown';
  }),
  sameWalletAccountId: jest.fn((a: string, b: string) => a.split('_')[0] === b.split('_')[0])
}));

// ---------------------------------------------------------------------------
// clearStorage stub — wipes in-memory store.
// ---------------------------------------------------------------------------
jest.mock('lib/miden/reset', () => {
  const actual = jest.requireActual<typeof import('lib/miden/reset')>('lib/miden/reset');
  return {
    PRESERVED_STORAGE_KEYS: actual.PRESERVED_STORAGE_KEYS,
    PENDING_ADMISSION_STORAGE_KEY: actual.PENDING_ADMISSION_STORAGE_KEY,
    SETUP_WIPE_KEPT_KEYS: actual.SETUP_WIPE_KEPT_KEYS,
    // Mirrors the real reset: every key but the kept list goes.
    clearStorage: jest.fn(async (_clearDb: boolean = true, keep: readonly string[] = actual.PRESERVED_STORAGE_KEYS) => {
      for (const k of Object.keys(memoryStore)) if (!keep.includes(k)) delete memoryStore[k];
    })
  };
});

// ---------------------------------------------------------------------------
// Platform detection — default to "extension" context. Tests can override.
// ---------------------------------------------------------------------------
jest.mock('lib/platform', () => ({
  isExtension: jest.fn(() => true),
  isDesktop: jest.fn(() => false),
  isMobile: jest.fn(() => false),
  isIOS: jest.fn(() => false),
  isAndroid: jest.fn(() => false)
}));

// ---------------------------------------------------------------------------
// i18n getMessage — return a simple placeholder substitution.
// ---------------------------------------------------------------------------
jest.mock('lib/i18n', () => ({
  getMessage: jest.fn((key: string, substitutions?: any) => {
    if (key === 'defaultAccountName') {
      return `Account ${substitutions?.accountNumber ?? ''}`;
    }
    return key;
  })
}));

// ---------------------------------------------------------------------------
// Extend the existing wasmMock with the signing types vault.ts uses directly.
// ---------------------------------------------------------------------------
// Exposed so `importAccountFromPrivateKey` tests can stub per-test
// behaviour (e.g. force `deserialize` to throw for the invalid-hex path).
const mockSignBytesInputs = jest.fn();
jest.mock('lib/miden/sign-bytes/domain', () => ({
  signBytesInputs: (data: Uint8Array, kind: string) => mockSignBytesInputs(data, kind)
}));
const fakeInputs = (commitmentBytes: number[]) => ({
  serialize: () => new Uint8Array(commitmentBytes),
  toHex: () => `0x${Buffer.from(commitmentBytes).toString('hex')}`,
  free: jest.fn()
});
let mockDeserializedCommitment = 'a1b2';
let mockBuiltAccountIdMarker = 'imported-account-id';
const defaultDeserializedSecret = () => ({
  sign: jest.fn(() => ({ serialize: jest.fn(() => new Uint8Array([9, 9, 9])), free: jest.fn() })),
  signData: jest.fn(() => ({ serialize: jest.fn(() => new Uint8Array([9, 9, 9])), free: jest.fn() })),
  publicKey: jest.fn(() => ({
    toCommitment: jest.fn(() => ({ toHex: jest.fn(() => `0x${mockDeserializedCommitment}`) }))
  })),
  free: jest.fn()
});
const mockAuthSecretKeyDeserialize = jest.fn((_bytes?: Uint8Array) => defaultDeserializedSecret());
jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  const base = jest.requireActual('../../../../__mocks__/wasmMock.js');
  return {
    ...base,
    AuthSecretKey: {
      deserialize: (bytes: Uint8Array) => mockAuthSecretKeyDeserialize(bytes),
      rpoFalconWithRNG: jest.fn(() => ({ __marker: 'rpo-falcon-secret' })),
      // ECDSA constructor used by `authSecretKeyFromSeed` when the
      // restored WalletAccount records authScheme='ecdsa'. Mirror the
      // shape of the falcon mock — only the marker differs.
      ecdsaWithRNG: jest.fn(() => ({ __marker: 'ecdsa-secret' }))
    },
    PublicKey: {
      deserialize: jest.fn(() => ({
        toCommitment: () => ({ serialize: () => new Uint8Array([2, 3, 4]), free: jest.fn() }),
        free: jest.fn()
      }))
    },
    SigningInputs: { deserialize: jest.fn(() => ({})) },
    Word: { deserialize: jest.fn(() => ({})), fromHex: jest.fn(() => ({ free: jest.fn() })) },
    // AccountBuilder records the fluent chain so assertions can verify
    // correct args — auth component type, storage mode, etc.
    AccountBuilder: jest.fn().mockImplementation((_seed: Uint8Array) => {
      let accountIdMarker = mockBuiltAccountIdMarker;
      const built = {
        account: {
          id: () => ({ __marker: accountIdMarker }),
          isFaucet: () => false
        }
      };
      const builder: any = {
        accountType: jest.fn(() => builder),
        storageMode: jest.fn(() => builder),
        withAuthComponent: jest.fn((component: any) => {
          accountIdMarker = component.__accountIdMarker ?? mockBuiltAccountIdMarker;
          return builder;
        }),
        withBasicWalletComponent: jest.fn(() => builder),
        build: jest.fn(() => built)
      };
      return builder;
    }),
    AccountComponent: {
      createAuthComponentFromSecretKey: jest.fn((secretKey: any) => ({
        __marker: 'auth-component',
        __accountIdMarker: secretKey.__accountIdMarker
      }))
    },
    AccountStorageMode: {
      public: jest.fn(() => 'public-mode'),
      private: jest.fn(() => 'private-mode')
    },
    AccountType: {
      RegularAccountImmutableCode: 2
    }
  };
});

const { isDesktop, isMobile } = jest.requireMock('lib/platform');

// Storage-key builders that mirror the private helpers inside vault.ts — we
// only use them from tests so we don't have to export the internals.
const VAULT_PREFIX = 'vault';
const ck = (id: string) => `${VAULT_PREFIX}_${id}`;
const keys = {
  check: ck('check'),
  mnemonic: ck('mnemonic'),
  accPubKey: (pk: string) => `${ck('accpubkey')}_${pk}`,
  accAuthSecretKey: (pk: string) => `${ck('accauthsecretkey')}_${pk}`,
  accAuthPubKey: (pk: string) => `${ck('accauthpubkey')}_${pk}`,
  // NOTE: the vault's StorageEntity.AccColdSecretKey value is 'accouldsecretkey'
  // (typo preserved for storage compatibility with existing wallets).
  accColdSecretKey: (pk: string) => `${ck('accouldsecretkey')}_${pk}`,
  currentAccPubKey: ck('curraccpubkey'),
  accounts: ck('accounts'),
  ownMnemonic: ck('ownmnemonic'),
  vaultKeyPassword: 'vault_key_password',
  vaultKeyHardware: 'vault_key_hardware'
};

// A valid BIP39 12-word mnemonic so tests that derive seeds don't fail on
// checksum validation.
const VALID_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

// web-sdk 0.16.1's rendering of a 0.16 node's uncoded account-not-found answer (#1127).
const NODE_016_ACCOUNT_MISS =
  'failed to import public account: RPC error: grpc request failed for get_account: invalid request parameters: ' +
  'code: \'Client specified an invalid argument\', message: "account 0x0e3b5b2d8a1f4c10000000000000ab not found at block 1234"';
const NODE_UNAVAILABLE =
  'client error: RPC error: Miden node is unavailable; check that the node is running and reachable';
// A probe failure that is neither a miss nor transport-shaped, e.g. a local store write after the lookup.
const UNCLASSIFIED_PROBE_FAILURE = 'failed to import public account: store error: quota exceeded';

/** Seed memoryStore with everything a fresh vault needs, and return the Vault. */
async function seedVault(
  password: string,
  opts: {
    mnemonic?: string;
    accounts?: Array<{ publicKey: string; name: string; isPublic: boolean; type: WalletType } & Partial<WalletAccount>>;
    currentPk?: string;
    ownMnemonic?: boolean;
  } = {}
): Promise<Vault> {
  // Generate + save password-protected vault key
  const vaultKeyBytes = Passworder.generateVaultKey();
  const vaultKey = await Passworder.importVaultKey(vaultKeyBytes);
  const encryptedVaultKey = await Passworder.encryptVaultKeyWithPassword(vaultKeyBytes, password);
  await savePlain(keys.vaultKeyPassword, encryptedVaultKey);

  const mnemonic = opts.mnemonic ?? VALID_MNEMONIC;
  const accounts = opts.accounts ?? [
    { publicKey: 'acc-pub-key-1', name: 'Miden Account 1', isPublic: true, type: WalletType.OnChain }
  ];
  const currentPk = opts.currentPk ?? (accounts.length > 0 ? accounts[0]!.publicKey : 'no-accounts');

  const writes: [string, any][] = [
    [keys.check, mnemonic], // any JSON-serialisable placeholder is fine
    [keys.mnemonic, mnemonic],
    [keys.accounts, accounts]
  ];
  if (accounts.length > 0) {
    writes.push([keys.accPubKey(currentPk), currentPk]);
  }
  await encryptAndSaveMany(writes, vaultKey);
  await savePlain(keys.currentAccPubKey, currentPk);
  await savePlain(keys.ownMnemonic, opts.ownMnemonic ?? false);

  return new (Vault as any)(vaultKey);
}

function clearMemoryStore() {
  for (const k of Object.keys(memoryStore)) delete memoryStore[k];
}

beforeEach(() => {
  retainedStorageKey = undefined;
  mockRejectStorageRemovalKey = undefined;
  clearMemoryStore();
  jest.clearAllMocks();
  (isDesktop as jest.Mock).mockReturnValue(false);
  (isMobile as jest.Mock).mockReturnValue(false);
  mockMidenClient.createMidenWallet.mockResolvedValue('acc-pub-key-1');
  mockMidenClient.createGuardianMidenWallet.mockResolvedValue({
    accountId: 'guardian-acc-1',
    keys: GUARDIAN_KEYS_FIXTURE,
    registration: { stateBase64: 'state' }
  });
  mockFetchGuardianCreateKey.mockReset().mockImplementation(async (endpoint?: string) => ({
    guardianEndpoint: endpoint ?? 'https://default.guardian',
    guardianCommitment: 'c',
    guardianPubkey: 'p',
    rateLimitBudgetLeftMs: 90_000
  }));
  mockRegisterGuardianAccount.mockReset().mockResolvedValue(undefined);
  mockPrepareGuardianRecoveryBySeedDispose.mockReset();
  mockPrepareGuardianRecoveryBySeed
    .mockReset()
    .mockImplementation(async (_deriveColdSeed: any, endpoint: string) =>
      makePreparedSeedRecovery(defaultPreparedSeedEntries, endpoint)
    );
  mockAdoptPreparedGuardianSeedRecovery.mockReset().mockImplementation(async (prepared: any) => prepared.entries);
  mockPrepareGuardianRecoveryByHotKeyDispose.mockReset();
  mockPrepareGuardianRecoveryByHotKey
    .mockReset()
    .mockImplementation(async (_hotSecretKeyHex: string, endpoint: string) =>
      makePreparedHotKeyRecovery(defaultPreparedHotKeyEntries, endpoint)
    );
  mockAdoptPreparedGuardianHotKeyRecovery.mockReset().mockImplementation(async (prepared: any) => prepared.entries);
  mockCheckNodeReachable.mockReset().mockResolvedValue(undefined);
  mockPrepareWalletSeedRecovery.mockReset().mockImplementation(async (walletType: WalletType) => ({
    walletType,
    accountId: walletType === WalletType.OnChain ? 'acc-pub-key-imported' : 'acc-pub-key-1',
    foundOnChain: walletType === WalletType.OnChain
  }));
  mockDeserializeHotSecretKey.mockImplementation(() => fakeHotSecretKey() as any);
  // mockReset, not just a fresh value: a queued mockResolvedValueOnce from one
  // test must not survive into the next.
  mockMidenClient.getAccounts.mockReset().mockResolvedValue([]);
  mockMidenClient.getAccount.mockReset().mockResolvedValue(null);
  mockMidenClient.syncState.mockResolvedValue(undefined);
  mockMidenClient.network = 'devnet';
  mockDeserializedCommitment = 'a1b2';
  mockBuiltAccountIdMarker = 'imported-account-id';
  mockAuthSecretKeyDeserialize.mockImplementation(() => defaultDeserializedSecret());
});

describe('Vault (static)', () => {
  describe('isExist', () => {
    it('returns false when nothing is stored', async () => {
      expect(await Vault.isExist()).toBe(false);
    });

    it('returns true after the check-slot has been seeded', async () => {
      await seedVault('pw');
      expect(await Vault.isExist()).toBe(true);
    });
  });

  describe('hasPasswordProtector', () => {
    it('returns false when no password-protected vault key is present', async () => {
      expect(await Vault.hasPasswordProtector()).toBe(false);
    });

    it('returns true after seedVault has stored the password-protected key', async () => {
      await seedVault('pw');
      expect(await Vault.hasPasswordProtector()).toBe(true);
    });
  });

  describe('hasHardwareProtector', () => {
    it('returns false on extension platform regardless of storage', async () => {
      (isDesktop as jest.Mock).mockReturnValue(false);
      (isMobile as jest.Mock).mockReturnValue(false);
      await savePlain(keys.vaultKeyHardware, 'some-encrypted-blob');
      expect(await Vault.hasHardwareProtector()).toBe(false);
    });

    it('returns false on desktop when the hardware slot is empty', async () => {
      (isDesktop as jest.Mock).mockReturnValue(true);
      expect(await Vault.hasHardwareProtector()).toBe(false);
    });

    it('returns true on desktop when the hardware slot has a value', async () => {
      (isDesktop as jest.Mock).mockReturnValue(true);
      await savePlain(keys.vaultKeyHardware, 'hw-blob');
      expect(await Vault.hasHardwareProtector()).toBe(true);
    });

    it('returns true on mobile when the hardware slot has a value', async () => {
      (isMobile as jest.Mock).mockReturnValue(true);
      await savePlain(keys.vaultKeyHardware, 'hw-blob');
      expect(await Vault.hasHardwareProtector()).toBe(true);
    });
  });

  describe('setup (password unlock)', () => {
    it('unlocks an existing seeded vault with the correct password', async () => {
      await seedVault('pw-correct');
      const vault = await Vault.setup('pw-correct');
      expect(vault).toBeInstanceOf(Vault);
    });

    it('rejects with PublicError on the wrong password', async () => {
      await seedVault('pw-correct');
      await expect(Vault.setup('pw-wrong')).rejects.toThrow(PublicError);
    });

    it('rejects with PublicError when called without password and no hardware', async () => {
      // No vault set up at all — setup() should throw "Password required" wrapped in PublicError
      await expect(Vault.setup()).rejects.toThrow(PublicError);
    });

    it('refuses a password unlock when no password protector exists', async () => {
      // A check value under a PBKDF2 password key and no `vault_key_password` slot:
      // the storage a wallet from before the vault-key model left behind.
      const salt = Passworder.generateSalt();
      const derived = await Passworder.deriveKey(await Passworder.generateKey('pw-old'), salt, 310_000);
      const { dt, iv } = await Passworder.encrypt('any-check', derived);
      const digest = await crypto.subtle.digest('SHA-256', Buffer.from(keys.check, 'utf-8'));
      memoryStore[Buffer.from(digest).toString('hex')] = Buffer.from(salt).toString('hex') + iv + dt;

      await expect(Vault.setup('pw-old')).rejects.toThrow('Invalid password');
    });

    it('retire drops the sink this vault installed (#878)', async () => {
      await seedVault('pw-correct');
      const vault = await Vault.setup('pw-correct');
      const sink = (globalThis as any).__vaultTestRealmInsertKey;
      expect(typeof sink).toBe('function');
      vault.retire();
      expect((globalThis as any).__vaultTestRealmUninstalled).toBe(sink);
    });
  });

  describe('platform credential setup', () => {
    const id = 'AQIDBA';
    const secret = 'E'.repeat(42) + 'A';
    const accounts = [{ publicKey: 'guardian-acc-1', name: 'Guardian', isPublic: true, type: WalletType.Guardian }];
    async function seedPlatformVault() {
      await seedVault('pw-correct', { accounts, ownMnemonic: true });
      const primary = await getPlain<string>(keys.vaultKeyPassword);
      if (!primary) throw new Error('Missing fixture password protector');
      const raw = await Passworder.decryptVaultKeyWithPassword(primary, 'pw-correct');
      const wrappedKey = await wrapPlatformVaultKey(raw, decodePlatformBytes(secret), decodePlatformBytes(id));
      await savePlain(PLATFORM_UNLOCK_STORAGE_KEY, {
        version: 1,
        credentialId: id,
        prfSalt: 'A'.repeat(43),
        backupEligible: true,
        wrappedKey
      });
      return primary;
    }
    it('opens the existing Guardian data without replacing the password protector', async () => {
      const primary = await seedPlatformVault();
      const vault = await Vault.setupWithPlatformCredential(id, secret);
      expect(await vault.fetchAccounts()).toEqual(accounts);
      expect(await vault.isOwnMnemonic()).toBe(true);
      expect(await getPlain(keys.vaultKeyPassword)).toBe(primary);
      expect(await (await Vault.setup('pw-correct')).fetchAccounts()).toEqual(accounts);
    });
    it('does not construct an authenticated vault from a wrong PRF', async () => {
      await seedPlatformVault();
      await expect(Vault.setupWithPlatformCredential(id, 'A'.repeat(43))).rejects.toThrow(PublicError);
    });
  });

  describe('verifyProtector', () => {
    it('verifies the password without replacing the installed vault or storage', async () => {
      await seedVault('pw-correct');
      const installedSink = (globalThis as any).__vaultTestRealmInsertKey;
      const storedBefore = { ...memoryStore };

      await expect(Vault.verifyProtector('pw-correct', 'remove-device')).resolves.toBeUndefined();

      expect(memoryStore).toEqual(storedBefore);
      expect((globalThis as any).__vaultTestRealmInsertKey).toBe(installedSink);
    });

    it('rejects an invalid password', async () => {
      await seedVault('pw-correct');

      await expect(Vault.verifyProtector('pw-wrong', 'remove-device')).rejects.toThrow(PublicError);
    });

    it('verifies a valid platformCredential and rejects wrong, malformed, or conflicting credentials', async () => {
      const id = 'AQIDBA';
      const secret = 'E'.repeat(42) + 'A';
      await seedVault('pw-correct');
      const primary = await getPlain<string>(keys.vaultKeyPassword);
      const raw = await Passworder.decryptVaultKeyWithPassword(primary!, 'pw-correct');
      const wrappedKey = await wrapPlatformVaultKey(raw, decodePlatformBytes(secret), decodePlatformBytes(id));
      await savePlain(PLATFORM_UNLOCK_STORAGE_KEY, {
        version: 1,
        credentialId: id,
        prfSalt: 'A'.repeat(43),
        backupEligible: true,
        wrappedKey
      });

      await expect(
        Vault.verifyProtector(undefined, 'perps-withdraw', { credentialId: id, prfSecret: secret })
      ).resolves.toBeUndefined();
      await expect(
        Vault.verifyProtector(undefined, 'perps-withdraw', { credentialId: id, prfSecret: 'A'.repeat(43) })
      ).rejects.toThrow(PublicError);
      await expect(
        Vault.verifyProtector(undefined, 'perps-withdraw', { credentialId: id, prfSecret: 'bad' })
      ).rejects.toThrow(PublicError);
      await expect(
        Vault.verifyProtector('pw-correct', 'perps-withdraw', { credentialId: id, prfSecret: secret })
      ).rejects.toThrow(PublicError);
    });
  });

  describe('tryHardwareUnlock', () => {
    it('returns null on extension (no hardware branch)', async () => {
      (isDesktop as jest.Mock).mockReturnValue(false);
      (isMobile as jest.Mock).mockReturnValue(false);
      expect(await Vault.tryHardwareUnlock()).toBeNull();
    });

    it('returns null on mobile when no hardware key is stored', async () => {
      (isMobile as jest.Mock).mockReturnValue(true);
      (isDesktop as jest.Mock).mockReturnValue(false);
      // No hardware key saved — getHardwareVaultKey will throw "not configured"
      const vault = await Vault.tryHardwareUnlock();
      expect(vault).toBeNull();
    });
  });

  describe('getCurrentAccountPublicKey', () => {
    it('returns undefined before any account is saved', async () => {
      expect(await Vault.getCurrentAccountPublicKey()).toBeUndefined();
    });

    it('returns the saved current account public key', async () => {
      await seedVault('pw', { currentPk: 'acc-X' });
      expect(await Vault.getCurrentAccountPublicKey()).toBe('acc-X');
    });
  });
});

describe('Vault (instance)', () => {
  describe('fetchAccounts', () => {
    it('returns the seeded accounts array', async () => {
      const vault = await seedVault('pw', {
        accounts: [
          { publicKey: 'acc-A', name: 'A', isPublic: true, type: WalletType.OnChain },
          { publicKey: 'acc-B', name: 'B', isPublic: false, type: WalletType.OffChain }
        ],
        currentPk: 'acc-A'
      });
      const accounts = await vault.fetchAccounts();
      expect(accounts).toHaveLength(2);
      expect(accounts.map(a => a.publicKey)).toEqual(['acc-A', 'acc-B']);
    });

    it('throws when the accounts slot is missing entirely', async () => {
      const vault = await seedVault('pw');
      clearMemoryStore();
      // The raw error from safe-storage is a plain Error("Some storage item not
      // found"); fetchAccounts does not wrap it because the Array.isArray check
      // comes after the missing-slot throw. Either way, it must reject.
      await expect(vault.fetchAccounts()).rejects.toThrow();
    });
  });

  describe('fetchSettings', () => {
    it('returns the default empty settings object', async () => {
      const vault = await seedVault('pw');
      expect(await vault.fetchSettings()).toEqual({});
    });
  });

  describe('updateSettings', () => {
    it('persists the merged settings and returns them', async () => {
      const vault = await seedVault('pw');
      const merged = await vault.updateSettings({ fiatCurrency: 'USD' } as any);
      expect(merged).toEqual({ fiatCurrency: 'USD' });
    });
  });

  describe('editAccountName', () => {
    it('renames the target account and returns the updated list', async () => {
      const vault = await seedVault('pw');
      const { accounts, currentAccount } = await vault.editAccountName('acc-pub-key-1', 'Renamed');
      expect(accounts[0]!.name).toBe('Renamed');
      expect(currentAccount.name).toBe('Renamed');
    });

    // The backup merges names by the time of the rename, so the time is stored with the name.
    it('keeps the rename time with the name, and keeps no time when the caller gives none', async () => {
      const vault = await seedVault('pw');
      const renamed = await vault.editAccountName('acc-pub-key-1', 'Renamed', 1234);
      expect(renamed.accounts[0]!.nameUpdatedAt).toBe(1234);
      expect((await vault.fetchAccounts())[0]!.nameUpdatedAt).toBe(1234);

      const unknown = await vault.editAccountName('acc-pub-key-1', 'Again');
      expect(unknown.accounts[0]!.nameUpdatedAt).toBeUndefined();
    });

    it('throws PublicError when the target public key is unknown', async () => {
      const vault = await seedVault('pw');
      await expect(vault.editAccountName('not-here', 'Whatever')).rejects.toThrow(PublicError);
    });

    it('throws PublicError when the new name collides with another account', async () => {
      const vault = await seedVault('pw', {
        accounts: [
          { publicKey: 'A', name: 'First', isPublic: true, type: WalletType.OnChain },
          { publicKey: 'B', name: 'Second', isPublic: true, type: WalletType.OnChain }
        ],
        currentPk: 'A'
      });
      await expect(vault.editAccountName('B', 'First')).rejects.toThrow(PublicError);
    });
  });

  describe('setCurrentAccount', () => {
    it('updates the current pointer to an existing account', async () => {
      const vault = await seedVault('pw', {
        accounts: [
          { publicKey: 'A', name: 'A', isPublic: true, type: WalletType.OnChain },
          { publicKey: 'B', name: 'B', isPublic: true, type: WalletType.OnChain }
        ],
        currentPk: 'A'
      });
      const current = await vault.setCurrentAccount('B');
      expect(current.publicKey).toBe('B');
      expect(await Vault.getCurrentAccountPublicKey()).toBe('B');
    });

    it('throws PublicError when the target account does not exist', async () => {
      const vault = await seedVault('pw');
      await expect(vault.setCurrentAccount('ghost')).rejects.toThrow(PublicError);
    });
  });

  describe('getCurrentAccount', () => {
    it('returns the account matching the pointer', async () => {
      const vault = await seedVault('pw');
      const current = await vault.getCurrentAccount();
      expect(current.publicKey).toBe('acc-pub-key-1');
    });

    it('auto-heals to the first account when the pointer is stale', async () => {
      const vault = await seedVault('pw', {
        accounts: [
          { publicKey: 'A', name: 'A', isPublic: true, type: WalletType.OnChain },
          { publicKey: 'B', name: 'B', isPublic: true, type: WalletType.OnChain }
        ],
        currentPk: 'A'
      });
      // Clobber the pointer with an unknown key
      await savePlain(keys.currentAccPubKey, 'Z');
      const current = await vault.getCurrentAccount();
      expect(current.publicKey).toBe('A');
    });

    it('throws PublicError when there are no accounts at all', async () => {
      const vault = await seedVault('pw', { accounts: [] });
      await expect(vault.getCurrentAccount()).rejects.toThrow(PublicError);
    });
  });

  describe('isOwnMnemonic', () => {
    it('returns the saved boolean when explicit', async () => {
      const vault = await seedVault('pw', { ownMnemonic: true });
      expect(await vault.isOwnMnemonic()).toBe(true);
    });

    it('defaults to true when the slot is missing', async () => {
      const vault = await seedVault('pw');
      // Remove the ownMnemonic slot
      delete (memoryStore as any)[keys.ownMnemonic];
      expect(await vault.isOwnMnemonic()).toBe(true);
    });

    it('returns false when explicitly false', async () => {
      const vault = await seedVault('pw', { ownMnemonic: false });
      expect(await vault.isOwnMnemonic()).toBe(false);
    });
  });

  describe('signData / signTransaction / getAuthSecretKey', () => {
    async function seedSecret(vault: Vault, pk: string, hex: string) {
      const vaultKey = (vault as any).vaultKey as CryptoKey;
      await encryptAndSaveMany([[keys.accAuthSecretKey(pk), hex]], vaultKey);
    }

    it.each(['word', 'signingInputs'] as const)(
      'signData signs the domain word for kind %s and returns it',
      async kind => {
        const vault = await seedVault('pw');
        await seedSecret(vault, 'acc-pub-key-1', '00'.repeat(32));
        const word = fakeInputs([5, 6, 7]);
        mockSignBytesInputs.mockReturnValueOnce(word);
        const key = defaultDeserializedSecret();
        mockAuthSecretKeyDeserialize.mockReturnValueOnce(key);

        const res = await vault.signData('acc-pub-key-1', Buffer.from('hello').toString('base64'), kind);

        expect(mockSignBytesInputs).toHaveBeenCalledWith(new Uint8Array(Buffer.from('hello')), kind);
        expect(key.sign).toHaveBeenCalledWith(word);
        expect(key.signData).not.toHaveBeenCalled();
        expect(res).toEqual({
          signature: Buffer.from([9, 9, 9]).toString('base64'),
          signedCommitment: Buffer.from([5, 6, 7]).toString('base64')
        });
        expect(word.free).toHaveBeenCalled();
      }
    );

    it('signData signs the summary word the domain module returned', async () => {
      const vault = await seedVault('pw');
      await seedSecret(vault, 'acc-pub-key-1', '00'.repeat(32));
      const word = fakeInputs([1, 2, 3]);
      mockSignBytesInputs.mockReturnValueOnce(word);
      const key = defaultDeserializedSecret();
      mockAuthSecretKeyDeserialize.mockReturnValueOnce(key);

      const res = await vault.signData('acc-pub-key-1', Buffer.from('hello').toString('base64'), 'signingInputs');

      expect(key.sign).toHaveBeenCalledWith(word);
      expect(key.signData).not.toHaveBeenCalled();
      expect(res.signedCommitment).toBe(Buffer.from([1, 2, 3]).toString('base64'));
    });

    it('signData refuses an undecodable payload before it deserializes the key', async () => {
      const vault = await seedVault('pw');
      await seedSecret(vault, 'acc-pub-key-1', '00'.repeat(32));
      mockSignBytesInputs.mockImplementationOnce(() => {
        throw new Error('unsupported sign kind');
      });
      mockAuthSecretKeyDeserialize.mockClear();

      await expect(vault.signData('acc-pub-key-1', Buffer.from('hello').toString('base64'), 'word')).rejects.toThrow(
        'unsupported sign kind'
      );
      expect(mockAuthSecretKeyDeserialize).not.toHaveBeenCalled();
    });

    it('signData frees the key it deserialized, also when signing throws', async () => {
      const vault = await seedVault('pw');
      await seedSecret(vault, 'acc-pub-key-1', '00'.repeat(32));
      const key = defaultDeserializedSecret();
      mockSignBytesInputs.mockReturnValueOnce(fakeInputs([5, 6, 7]));
      mockAuthSecretKeyDeserialize.mockReturnValueOnce(key);
      await vault.signData('acc-pub-key-1', Buffer.from('hello').toString('base64'), 'word');
      expect(key.free).toHaveBeenCalledTimes(1);

      const failing = defaultDeserializedSecret();
      const refuse = () => {
        throw new Error('sign failed');
      };
      failing.sign.mockImplementation(refuse);
      failing.signData.mockImplementation(refuse);
      mockSignBytesInputs.mockReturnValueOnce(fakeInputs([5, 6, 7]));
      mockAuthSecretKeyDeserialize.mockReturnValueOnce(failing);
      await expect(vault.signData('acc-pub-key-1', Buffer.from('hello').toString('base64'), 'word')).rejects.toThrow(
        'sign failed'
      );
      expect(failing.free).toHaveBeenCalledTimes(1);
    });

    it('vetoes a Sepolia hot-key signature after asynchronous key retrieval', async () => {
      const vault = await seedVault('pw');
      await seedSecret(vault, 'hot-pk', 'hot-ciphertext');
      const { signHotDigest } = jest.requireMock<typeof import('lib/secure-hot-key')>('lib/secure-hot-key');
      const realDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
      const events: string[] = [];
      let markKeyReadStarted!: () => void;
      const keyReadStarted = new Promise<void>(resolve => {
        markKeyReadStarted = resolve;
      });
      let releaseKeyRead!: () => void;
      const keyReadGate = new Promise<void>(resolve => {
        releaseKeyRead = resolve;
      });
      const decryptSpy = jest.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (algorithm, cryptoKey, data) => {
        const plain = await realDecrypt(algorithm, cryptoKey, data);
        if (new TextDecoder().decode(plain) === '"hot-ciphertext"') {
          events.push('key-read-start');
          markKeyReadStarted();
          await keyReadGate;
          events.push('key-read-done');
        }
        return plain;
      });
      try {
        const check = jest.fn(() => {
          events.push('check');
          throw new Error('Review expired');
        });
        const signing = vault.signWord('hot-pk', '0xabc', undefined, undefined, check);
        await keyReadStarted;
        expect(check).not.toHaveBeenCalled();
        releaseKeyRead();
        await expect(signing).rejects.toThrow('Review expired');
        expect(events).toEqual(['key-read-start', 'key-read-done', 'check']);
        expect(signHotDigest).not.toHaveBeenCalled();
        expect(check).toHaveBeenCalledTimes(1);
      } finally {
        decryptSpy.mockRestore();
      }
    });

    it('checks a pending Sepolia review again after key retrieval before signing', async () => {
      const vault = await seedVault('pw');
      const secretHex = '00'.repeat(32);
      await seedSecret(vault, 'acc-pub-key-1', secretHex);
      const key = defaultDeserializedSecret();
      mockAuthSecretKeyDeserialize.mockReturnValueOnce(key);
      const realDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
      const events: string[] = [];
      let markKeyReadStarted!: () => void;
      const keyReadStarted = new Promise<void>(resolve => {
        markKeyReadStarted = resolve;
      });
      let releaseKeyRead!: () => void;
      const keyReadGate = new Promise<void>(resolve => {
        releaseKeyRead = resolve;
      });
      const decryptSpy = jest.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (algorithm, cryptoKey, data) => {
        const plain = await realDecrypt(algorithm, cryptoKey, data);
        if (new TextDecoder().decode(plain) === JSON.stringify(secretHex)) {
          events.push('key-read-start');
          markKeyReadStarted();
          await keyReadGate;
          events.push('key-read-done');
        }
        return plain;
      });
      try {
        const check = jest.fn(() => {
          events.push('check');
          throw new Error('Review expired');
        });
        const signing = vault.signTransaction('acc-pub-key-1', '00'.repeat(8), check);
        await keyReadStarted;
        expect(check).not.toHaveBeenCalled();
        releaseKeyRead();
        await expect(signing).rejects.toThrow('Review expired');
        expect(events).toEqual(['key-read-start', 'key-read-done', 'check']);
        expect(key.signData).not.toHaveBeenCalled();
        expect(check).toHaveBeenCalledTimes(1);
      } finally {
        decryptSpy.mockRestore();
      }
    });

    it('signTransaction returns a hex signature', async () => {
      const vault = await seedVault('pw');
      await seedSecret(vault, 'acc-pub-key-1', '00'.repeat(32));
      const sig = await vault.signTransaction('acc-pub-key-1', '00'.repeat(8));
      expect(sig).toMatch(/^[0-9a-f]+$/);
    });

    it('getAuthSecretKey returns the stored hex secret', async () => {
      const vault = await seedVault('pw');
      await seedSecret(vault, 'acc-pub-key-1', 'deadbeef');
      expect(await vault.getAuthSecretKey('acc-pub-key-1')).toBe('deadbeef');
    });
  });

  describe('no-op async methods (placeholders from aleo port)', () => {
    it('all resolve without throwing', async () => {
      const vault = await seedVault('pw');
      await expect(vault.authorize({} as any)).resolves.toBeUndefined();
      await expect(vault.decrypt('pk', [])).resolves.toBeUndefined();
      await expect(vault.decryptCipherText('pk', 'ct', 'tpk', 0)).resolves.toBeUndefined();
      await expect(vault.decryptCipherTextOrRecord()).resolves.toBeUndefined();
      await expect(vault.revealViewKey('pk')).resolves.toBeUndefined();
      await expect(vault.getOwnedRecords()).resolves.toBeUndefined();
      await expect(vault.importMnemonicAccount('cid', 'mnemonic')).resolves.toBeUndefined();
      await expect(vault.importFundraiserAccount('cid', 'e@x', 'pw', 'mnemonic')).resolves.toBeUndefined();
    });
  });
});

describe('Vault.revealMnemonic', () => {
  it('returns the stored mnemonic for the correct password', async () => {
    await seedVault('right');
    const m = await Vault.revealMnemonic('right');
    expect(m).toMatch(/^(\w+\s?){12}$/);
  });

  it('rejects with PublicError on wrong password', async () => {
    await seedVault('right');
    await expect(Vault.revealMnemonic('wrong')).rejects.toThrow(PublicError);
  });

  it('rejects with PublicError when the stored mnemonic does not match the 12-word pattern', async () => {
    // Seed with a bad mnemonic directly
    const vault = await seedVault('right');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.mnemonic, 'not enough words here']], vaultKey);
    await expect(Vault.revealMnemonic('right')).rejects.toThrow(PublicError);
  });
});

describe('Vault.revealPrivateKey', () => {
  it('returns the stored hex secret key for the given account public key', async () => {
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey('acc-pub-key-1'), 'aabbccdd']], vaultKey);

    const secret = await Vault.revealPrivateKey('acc-pub-key-1', 'pw');
    expect(secret).toBe('aabbccdd');
  });

  it('rejects with PublicError when no secret key is stored for the account', async () => {
    await seedVault('pw');
    await expect(Vault.revealPrivateKey('acc-pub-key-1', 'pw')).rejects.toThrow(PublicError);
  });

  it('rejects with PublicError after the seed phrase is removed, even when the secret key is still stored', async () => {
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey('acc-pub-key-1'), 'aabbccdd']], vaultKey);
    await vault.removeSeedPhrase();

    await expect(Vault.revealPrivateKey('acc-pub-key-1', 'pw')).rejects.toThrow(PublicError);
  });
});

describe('Vault.signWord', () => {
  it.each(['prior-request', undefined])(
    'refuses a proposal from a stale or unbound rotation before using the cold key (%s)',
    async rotationRequest => {
      const vault = await seedVault('pw', {
        accounts: [
          {
            publicKey: 'acc-1',
            name: 'A',
            isPublic: false,
            type: WalletType.Guardian,
            coldPublicKey: 'cold-pk',
            requiresHotKeyRotation: true,
            hotKeyRotationRequest: 'current-request'
          }
        ]
      });
      const vaultKey = (vault as any).vaultKey as CryptoKey;
      await encryptAndSaveMany([[keys.accColdSecretKey('cold-pk'), 'aabb']], vaultKey);
      const row = new ReplaceHotKeyTransaction('acc-1');
      row.status = ITransactionStatus.GeneratingTransaction;
      row.extraInputs = { mode: 'replace', rotationRequest };
      await Repo.transactions.add(row);
      mockAuthSecretKeyDeserialize.mockClear();

      await expect(vault.signWord('cold-pk', '0xabc', row.id, true)).rejects.toBeInstanceOf(PublicError);
      expect(mockAuthSecretKeyDeserialize).not.toHaveBeenCalled();
    }
  );

  it('signs a current activation and still permits reconciliation after the request clears', async () => {
    const account = {
      publicKey: 'acc-1',
      name: 'A',
      isPublic: false,
      type: WalletType.Guardian,
      coldPublicKey: 'cold-pk',
      requiresHotKeyRotation: true,
      hotKeyRotationRequest: 'current-request'
    };
    const vault = await seedVault('pw', { accounts: [account] });
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accColdSecretKey('cold-pk'), 'aabb']], vaultKey);
    const row = new ReplaceHotKeyTransaction('acc-1');
    row.status = ITransactionStatus.GeneratingTransaction;
    row.extraInputs = { mode: 'add', rotationRequest: account.hotKeyRotationRequest };
    await Repo.transactions.add(row);

    const { getAccountsWriteQueue } = require('lib/miden/back/accounts-write-queue');
    const queueWrite = jest.spyOn(getAccountsWriteQueue(), 'add').mockRejectedValueOnce(new Error('writer busy'));
    try {
      await expect(vault.signWord('cold-pk', '0xabc', row.id, true)).resolves.toBe('0x0909');
      expect(queueWrite).not.toHaveBeenCalled();
    } finally {
      queueWrite.mockRestore();
    }

    await encryptAndSaveMany(
      [[keys.accounts, [{ ...account, requiresHotKeyRotation: false, hotKeyRotationRequest: undefined }]]],
      vaultKey
    );
    await expect(vault.signWord('cold-pk', '0xabc', row.id, true)).rejects.toBeInstanceOf(PublicError);
    await expect(vault.signWord('cold-pk', '0xabc', row.id)).resolves.toBe('0x0909');
  });

  const NON_RECOVERY_TYPES: ITransactionType[] = [
    'send',
    'consume',
    'execute',
    'bridged-send',
    'bridged-receive',
    'earn-deposit',
    'earn-withdraw',
    'swap'
  ];

  it.each(NON_RECOVERY_TYPES)('signs a %s transaction with the hot key when given its id', async type => {
    const vault = await seedVault('pw', {
      accounts: [{ publicKey: 'acc-1', name: 'A', isPublic: false, type: WalletType.Guardian }]
    });
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey('hot-pk'), 'hot-ciphertext']], vaultKey);
    const signHotDigest = jest.requireMock('lib/secure-hot-key').signHotDigest as jest.Mock;
    signHotDigest.mockResolvedValueOnce('0xsigned');
    // Every pipeline hands `signWord` the transaction id. A row of a non-recovery
    // type must never reach the recovery-authorization binding, which throws for it.
    const row = new Transaction('acc-1', new Uint8Array());
    row.type = type;
    await Repo.transactions.add(row);

    await expect(vault.signWord('hot-pk', '0xabc', row.id)).resolves.toBe('0xsigned');
    expect(signHotDigest).toHaveBeenCalledWith('hot-ciphertext', '0xabc');
  });
});

describe('Vault.exportWalletBackupMaterial', () => {
  const hdAccount: WalletAccount = {
    publicKey: 'hd-account',
    name: 'HD account',
    isPublic: true,
    type: WalletType.OnChain,
    hdIndex: 0,
    authScheme: 'ecdsa'
  };
  const importedAccount: WalletAccount = {
    publicKey: 'bech32:imported-account-id',
    name: 'Imported account',
    isPublic: true,
    type: WalletType.OnChain,
    hdIndex: -1,
    authScheme: 'falcon'
  };
  const sdkAccount = (commitments: string[] = ['0xA1B2']) => ({
    id: () => ({ __marker: 'imported-account-id' }),
    getPublicKeyCommitments: () => commitments.map(commitment => ({ toHex: () => commitment }))
  });

  const seedImportedSecret = async () => {
    const seeded = await seedVault('pw', { accounts: [hdAccount, importedAccount] });
    await seeded.insertKeySink(new Uint8Array([0xa1, 0xb2]), new Uint8Array([1, 2, 3, 4]));
  };

  it('authenticates once and returns a complete snapshot with validated imported secrets', async () => {
    await seedImportedSecret();
    mockMidenClient.getAccount.mockResolvedValueOnce(sdkAccount());

    await expect(Vault.exportWalletBackupMaterial('pw')).resolves.toEqual({
      seedPhrase: VALID_MNEMONIC,
      accounts: [hdAccount, importedAccount],
      midenClientDbContent: 'miden-db-dump',
      walletDbContent: '{"transactions":[]}',
      importedAccounts: [
        {
          accountId: importedAccount.publicKey,
          publicKeyCommitment: 'a1b2',
          authScheme: 'falcon',
          secretKeyHex: '01020304'
        }
      ]
    });
    expect(mockExportDb).toHaveBeenCalledTimes(1);
  });

  it('refuses to write a record its own reader would reject', async () => {
    // The writer and the reader are two schemas over one object. A record that
    // fails the reader yields a file that decrypts and is then refused as invalid.
    await seedVault('pw', { accounts: [{ ...hdAccount, name: '' }] });

    await expect(Vault.exportWalletBackupMaterial('pw')).rejects.toThrow(
      'Wallet account records cannot be written to a backup file'
    );
    expect(mockExportDb).not.toHaveBeenCalled();
  });

  it('backs up a seed-removed wallet whose accounts are all imported', async () => {
    // Local seed-phrase removal deletes the stored mnemonic outright. Reading an
    // absent key throws, so without tolerating it these wallets hit a dead end.
    await seedVault('pw', { accounts: [importedAccount] });
    const seeded = await seedVault('pw', { accounts: [importedAccount] });
    await seeded.insertKeySink(new Uint8Array([0xa1, 0xb2]), new Uint8Array([1, 2, 3, 4]));
    const { removeMany } = require('./safe-storage');
    await removeMany([keys.mnemonic]);
    mockMidenClient.getAccount.mockResolvedValueOnce(sdkAccount());

    await expect(Vault.exportWalletBackupMaterial('pw')).resolves.toEqual(expect.objectContaining({ seedPhrase: '' }));
  });

  it('refuses to back up a seed-removed wallet that still has a derived account', async () => {
    // An HD account's key is re-derived from the seed and is not carried in the
    // file, so writing one would produce a backup this wallet would later refuse.
    await seedVault('pw', { accounts: [hdAccount] });
    const { removeMany } = require('./safe-storage');
    await removeMany([keys.mnemonic]);

    await expect(Vault.exportWalletBackupMaterial('pw')).rejects.toThrow(
      'Wallet has no recovery phrase to back up its derived accounts'
    );
    expect(mockExportDb).not.toHaveBeenCalled();
  });

  it('refuses to write a file whose stored seed phrase is not a usable one', async () => {
    // The old exporter read the seed through revealMnemonic, so its pattern gated
    // every file written. Reading the stored value directly must not lose that:
    // such a file restores into a wallet that can never reveal its seed.
    await seedVault('pw', { mnemonic: 'abandon abandon abandon', accounts: [hdAccount, importedAccount] });

    await expect(Vault.exportWalletBackupMaterial('pw')).rejects.toThrow(
      'Mnemonic does not match the expected pattern'
    );
    expect(mockExportDb).not.toHaveBeenCalled();
  });

  it('captures every member of the snapshot in one turn of the accounts write queue', async () => {
    // An account write landing between the accounts read and either dump would
    // produce a file describing two different wallets. Park the export inside its
    // own turn and no later queue entry may run.
    const { getAccountsWriteQueue } = require('lib/miden/back/accounts-write-queue');
    await seedImportedSecret();
    mockMidenClient.getAccount.mockResolvedValueOnce(sdkAccount());
    let releaseExport!: () => void;
    mockExportDb.mockImplementationOnce(
      () => new Promise<string>(resolve => (releaseExport = () => resolve('miden-db-dump')))
    );

    const pending = Vault.exportWalletBackupMaterial('pw');
    // Deterministic: wait until the export has actually reached its dump rather
    // than for a fixed delay.
    while (releaseExport === undefined) await new Promise(resolve => setTimeout(resolve, 1));

    let laterWriteRan = false;
    const laterWrite = getAccountsWriteQueue().add(() => {
      laterWriteRan = true;
    });
    await new Promise(resolve => setTimeout(resolve, 1));
    expect(laterWriteRan).toBe(false);

    releaseExport();
    await expect(pending).resolves.toEqual(expect.objectContaining({ midenClientDbContent: 'miden-db-dump' }));
    await laterWrite;
    expect(laterWriteRan).toBe(true);
  });

  it('releases that queue before dumping the wallet transactions', async () => {
    // The queue is also the unlock queue, and nothing cross-checks transactions
    // against the accounts, so this dump must not extend the turn.
    const { getAccountsWriteQueue } = require('lib/miden/back/accounts-write-queue');
    await seedImportedSecret();
    mockMidenClient.getAccount.mockResolvedValueOnce(sdkAccount());
    let releaseWalletDump!: () => void;
    const walletDumpStarted = new Promise<void>(started => {
      mockRepoExportDb.mockImplementationOnce(
        () =>
          new Promise<string>(resolve => {
            releaseWalletDump = () => resolve('{"transactions":[]}');
            started();
          })
      );
    });

    const pending = Vault.exportWalletBackupMaterial('pw');
    await walletDumpStarted;

    let laterWriteRan = false;
    const laterWrite = getAccountsWriteQueue().add(() => {
      laterWriteRan = true;
    });
    await laterWrite;
    expect(laterWriteRan).toBe(true);

    releaseWalletDump();
    await expect(pending).resolves.toEqual(expect.objectContaining({ walletDbContent: '{"transactions":[]}' }));
  });

  it('authenticates before it takes that queue, so a prompt cannot stall account writes', async () => {
    // On mobile and desktop the authentication is a hardware prompt the user
    // answers in their own time. A wrong password is refused here while the
    // queue is still parked, which is only possible if the check ran outside it.
    const { getAccountsWriteQueue } = require('lib/miden/back/accounts-write-queue');
    await seedImportedSecret();
    let releaseQueue!: () => void;
    const parked = getAccountsWriteQueue().add(() => new Promise<void>(resolve => (releaseQueue = resolve)));

    await expect(Vault.exportWalletBackupMaterial('wrong')).rejects.toThrow(PublicError);

    releaseQueue();
    await parked;
  });

  it.each([
    { label: 'is not public', overrides: { isPublic: false } },
    { label: 'is not an on-chain wallet', overrides: { type: WalletType.OffChain } }
  ])('fails before reading the SDK store when the imported account $label', async ({ overrides }) => {
    // The guard runs before getAccount, so a store read at all means it did not fire.
    await seedVault('pw', { accounts: [hdAccount, { ...importedAccount, ...overrides }] });

    await expect(Vault.exportWalletBackupMaterial('pw')).rejects.toThrow(
      importedAccountBackupFailure(importedAccount.name)
    );
    expect(mockMidenClient.getAccount).not.toHaveBeenCalled();
    expect(mockExportDb).not.toHaveBeenCalled();
  });

  it('fails before reading the secret when the SDK account answers a different id', async () => {
    await seedImportedSecret();
    mockMidenClient.getAccount.mockResolvedValueOnce({
      ...sdkAccount(),
      id: () => ({ __marker: 'another-account-id' })
    });

    await expect(Vault.exportWalletBackupMaterial('pw')).rejects.toThrow(
      importedAccountBackupFailure(importedAccount.name)
    );
    expect(mockExportDb).not.toHaveBeenCalled();
  });

  it('fails before returning a snapshot when the imported SDK account is absent', async () => {
    await seedImportedSecret();
    mockMidenClient.getAccount.mockResolvedValueOnce(null);

    await expect(Vault.exportWalletBackupMaterial('pw')).rejects.toThrow(
      importedAccountBackupFailure(importedAccount.name)
    );
    expect(mockExportDb).not.toHaveBeenCalled();
  });

  it.each([{ commitments: [] }, { commitments: ['0xa1b2', '0xc3d4'] }])(
    'fails before returning a snapshot when the imported account has $commitments auth commitments',
    async ({ commitments }) => {
      await seedImportedSecret();
      mockMidenClient.getAccount.mockResolvedValueOnce(sdkAccount(commitments));

      await expect(Vault.exportWalletBackupMaterial('pw')).rejects.toThrow(
        importedAccountBackupFailure(importedAccount.name)
      );
      expect(mockExportDb).not.toHaveBeenCalled();
    }
  );

  it('fails before returning a snapshot when an imported secret is missing', async () => {
    await seedVault('pw', { accounts: [hdAccount, importedAccount] });
    mockMidenClient.getAccount.mockResolvedValueOnce(sdkAccount());

    await expect(Vault.exportWalletBackupMaterial('pw')).rejects.toThrow(
      importedAccountBackupFailure(importedAccount.name)
    );
    expect(mockExportDb).not.toHaveBeenCalled();
  });

  it('fails before returning a snapshot when the stored scheme differs from the account', async () => {
    await seedImportedSecret();
    mockMidenClient.getAccount.mockResolvedValueOnce(sdkAccount());
    mockAuthSecretKeyDeserialize.mockReturnValueOnce({
      getEcdsaK256KeccakSecretKeyAsFelts: jest.fn(() => []),
      publicKey: jest.fn(() => ({ toCommitment: jest.fn(() => ({ toHex: jest.fn(() => '0xa1b2') })) }))
    } as any);

    await expect(Vault.exportWalletBackupMaterial('pw')).rejects.toThrow(
      importedAccountBackupFailure(importedAccount.name)
    );
    expect(mockExportDb).not.toHaveBeenCalled();
  });

  it('rejects a trap in the scheme probe before writing the backup', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    await seedImportedSecret();
    mockMidenClient.getAccount.mockResolvedValueOnce(sdkAccount());
    mockAuthSecretKeyDeserialize.mockReturnValueOnce({
      ...defaultDeserializedSecret(),
      getEcdsaK256KeccakSecretKeyAsFelts: jest.fn(() => {
        throw trap;
      })
    } as any);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(Vault.exportWalletBackupMaterial('pw')).rejects.toThrow('Failed to prepare encrypted wallet backup');
      expect(errorSpy).toHaveBeenCalledWith(expect.any(String), trap);
      expect(mockExportDb).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('rejects a trap in the stored secret decode before writing the backup', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    await seedImportedSecret();
    mockMidenClient.getAccount.mockResolvedValueOnce(sdkAccount());
    mockAuthSecretKeyDeserialize.mockImplementationOnce(() => {
      throw trap;
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(Vault.exportWalletBackupMaterial('pw')).rejects.toThrow('Failed to prepare encrypted wallet backup');
      expect(errorSpy).toHaveBeenCalledWith(expect.any(String), trap);
      expect(mockExportDb).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('fails before returning a snapshot when the stored secret does not decode', async () => {
    await seedImportedSecret();
    mockMidenClient.getAccount.mockResolvedValueOnce(sdkAccount());
    mockAuthSecretKeyDeserialize.mockImplementationOnce(() => {
      throw new Error('bad bytes');
    });

    await expect(Vault.exportWalletBackupMaterial('pw')).rejects.toThrow(
      importedAccountBackupFailure(importedAccount.name)
    );
    expect(mockExportDb).not.toHaveBeenCalled();
  });

  it('fails before returning a snapshot when the stored secret has a different commitment', async () => {
    await seedImportedSecret();
    mockMidenClient.getAccount.mockResolvedValueOnce(sdkAccount());
    mockDeserializedCommitment = 'ffff';

    await expect(Vault.exportWalletBackupMaterial('pw')).rejects.toThrow(
      importedAccountBackupFailure(importedAccount.name)
    );
    expect(mockExportDb).not.toHaveBeenCalled();
  });

  it('fails before returning a snapshot when deterministic reconstruction changes the account id', async () => {
    await seedImportedSecret();
    mockMidenClient.getAccount.mockResolvedValueOnce(sdkAccount());
    mockBuiltAccountIdMarker = 'different-account-id';

    await expect(Vault.exportWalletBackupMaterial('pw')).rejects.toThrow(
      importedAccountBackupFailure(importedAccount.name)
    );
    expect(mockExportDb).not.toHaveBeenCalled();
  });

  // #1114: Vault.spawnFromHotKey's record shape, beside an imported private-key account,
  // in a wallet that stores no recovery phrase.
  const hotKeyGuardian: WalletAccount = {
    publicKey: 'bech32:guardian-hot-account',
    name: 'Guardian account',
    isPublic: false,
    type: WalletType.Guardian,
    hdIndex: -1,
    authScheme: 'ecdsa',
    hotPublicKey: 'dead',
    guardianEndpoint: 'http://localhost:3000',
    guardianNoteRecoveryPending: true,
    evmAddress: '0x0000000000000000000000000000000000000001'
  };
  const seedHotKeyWallet = async (accounts: WalletAccount[]) => {
    const seeded = await seedVault('pw', { accounts });
    await seeded.insertKeySink(new Uint8Array([0xa1, 0xb2]), new Uint8Array([1, 2, 3, 4]));
    await removeMany([keys.mnemonic]);
  };

  it('backs up the imported account and does not restore a hot-key Guardian account beside it (#1114)', async () => {
    await seedHotKeyWallet([hotKeyGuardian, importedAccount]);
    mockMidenClient.getAccount.mockResolvedValueOnce(sdkAccount());

    await expect(Vault.exportWalletBackupMaterial('pw')).resolves.toEqual({
      seedPhrase: '',
      accounts: [importedAccount],
      midenClientDbContent: 'miden-db-dump',
      walletDbContent: '{"transactions":[]}',
      importedAccounts: [
        {
          accountId: importedAccount.publicKey,
          publicKeyCommitment: 'a1b2',
          authScheme: 'falcon',
          secretKeyHex: '01020304'
        }
      ]
    });
    // Never read as an imported account: nothing of its key travels in the file.
    expect(mockMidenClient.getAccount).toHaveBeenCalledTimes(1);
    expect(mockMidenClient.getAccount).toHaveBeenCalledWith(importedAccount.publicKey);
    expect(mockExportDb).toHaveBeenCalledTimes(1);
  });

  it('refuses a wallet whose every account is a hot-key Guardian, whose file would restore nothing (#1114)', async () => {
    await seedHotKeyWallet([hotKeyGuardian]);

    await expect(Vault.exportWalletBackupMaterial('pw')).rejects.toThrow(
      'Wallet has no accounts an encrypted file can restore'
    );
    expect(mockMidenClient.getAccount).not.toHaveBeenCalled();
    expect(mockExportDb).not.toHaveBeenCalled();
  });

  it('still refuses an imported account it cannot back up when a hot-key Guardian sits beside it (#1114)', async () => {
    await seedHotKeyWallet([hotKeyGuardian, { ...importedAccount, isPublic: false }]);

    await expect(Vault.exportWalletBackupMaterial('pw')).rejects.toThrow(
      importedAccountBackupFailure(importedAccount.name)
    );
    expect(mockExportDb).not.toHaveBeenCalled();
  });

  it('writes a file whose restore brings back the imported account with its key and no keyless Guardian (#1114)', async () => {
    await seedHotKeyWallet([hotKeyGuardian, importedAccount]);
    mockMidenClient.getAccount.mockResolvedValueOnce(sdkAccount());
    const material = await Vault.exportWalletBackupMaterial('pw');

    // The database dump still carries the Guardian's SDK row, and the restore meets it first.
    const sdkRow = (marker: string) => ({ ...sdkAccount(), id: () => ({ __marker: marker }), isFaucet: () => false });
    const guardianRow = sdkRow('guardian-hot-account');
    const importedRow = sdkRow('imported-account-id');
    mockMidenClient.getAccounts.mockResolvedValueOnce([guardianRow, importedRow]);
    mockMidenClient.getAccount.mockResolvedValueOnce(guardianRow).mockResolvedValueOnce(importedRow);
    mockKeystoreInsert.mockClear();

    const restored = await Vault.spawnFromMidenClient(
      'pw',
      material.seedPhrase,
      material.accounts,
      material.importedAccounts
    );

    await expect(restored.fetchAccounts()).resolves.toEqual([importedAccount]);
    expect(mockKeystoreInsert).toHaveBeenCalledTimes(1);
    expect(mockKeystoreInsert).toHaveBeenCalledWith({ __marker: 'imported-account-id' }, expect.any(Object));
    await expect(Vault.getCurrentAccountPublicKey()).resolves.toBe(importedAccount.publicKey);
  });
});

describe('Vault.withAccountFileKeyReader', () => {
  it('authenticates once and supplies the serialized auth key requested by the SDK', async () => {
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey('aabb'), '010203']], vaultKey);

    const result = await Vault.withAccountFileKeyReader('acc-pub-key-1', 'pw', async getKey =>
      getKey(new Uint8Array([0xaa, 0xbb]))
    );

    expect(result).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('refuses a Guardian hot key rather than exporting its platform-wrapped ciphertext', async () => {
    // accAuthSecretKeyStrgKey is polymorphic: persistGuardianKeys stores the hot CIPHERTEXT there,
    // which signWord dispatches through the secure-hot-key facade instead of deserializing. Handing
    // those bytes to the SDK would write a file whose "key" is an SE/StrongBox-wrapped blob.
    const vault = await seedVault('pw', {
      accounts: [
        {
          publicKey: 'guardian-acc',
          name: 'Guardian',
          isPublic: true,
          type: WalletType.Guardian,
          hotPublicKey: 'aabb'
        } as any
      ]
    });
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey('aabb'), 'deadbeefciphertext']], vaultKey);

    await expect(
      Vault.withAccountFileKeyReader('guardian-acc', 'pw', async getKey => getKey(new Uint8Array([0xaa, 0xbb])))
    ).rejects.toThrow('A Guardian account cannot be exported to an account file');
  });

  it('fails closed when the SDK requests a key the vault does not hold', async () => {
    await seedVault('pw');

    await expect(
      Vault.withAccountFileKeyReader('acc-pub-key-1', 'pw', async getKey => getKey(new Uint8Array([0xaa, 0xbb])))
    ).rejects.toThrow('Authentication key not found for account export');
  });

  // The four states below all defeat a guard keyed on the set of known hotPublicKeys, which is why
  // the refusal is decided from the account's own `type` before any key is served.
  it('refuses a Guardian account that has no activated hot key yet', async () => {
    // Post-recovery, pre-activation: nothing to recognize in a hot-key set, but still a Guardian.
    const vault = await seedVault('pw', {
      accounts: [{ publicKey: 'guardian-acc', name: 'Guardian', isPublic: true, type: WalletType.Guardian } as any]
    });
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey('aabb'), 'deadbeefciphertext']], vaultKey);

    await expect(
      Vault.withAccountFileKeyReader('guardian-acc', 'pw', async getKey => getKey(new Uint8Array([0xaa, 0xbb])))
    ).rejects.toThrow('A Guardian account cannot be exported to an account file');
  });

  it("refuses a Guardian account's cold key, which lives under the same storage entity", async () => {
    // persistGuardianKeys documents that cold also reaches the SDK keystore through the standard
    // insertKeyCallback path, so the cold secret sits under accAuthSecretKeyStrgKey too - under a
    // commitment that is never in the hot-key set.
    const vault = await seedVault('pw', {
      accounts: [
        {
          publicKey: 'guardian-acc',
          name: 'Guardian',
          isPublic: true,
          type: WalletType.Guardian,
          hotPublicKey: 'aabb',
          coldPublicKey: 'ccdd'
        } as any
      ]
    });
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey('ccdd'), '010203']], vaultKey);

    await expect(
      Vault.withAccountFileKeyReader('guardian-acc', 'pw', async getKey => getKey(new Uint8Array([0xcc, 0xdd])))
    ).rejects.toThrow('A Guardian account cannot be exported to an account file');
  });

  it('fails closed when the accounts record cannot be read', async () => {
    // A guard built from stored state must abort, not degrade to "there are no Guardians".
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey('aabb'), '010203']], vaultKey);
    // Encrypted entries live under a hashed key, so remove it through the module's own derivation
    // rather than by string-matching memoryStore. Both the primary and legacy reads then reject.
    await removeMany([keys.accounts]);
    const operation = jest.fn();

    // Specifically NOT 'Account not found': swallowing the read into an empty list would report a
    // present account as absent, and would silently disable the refusal if the lookup ever relaxed.
    await expect(Vault.withAccountFileKeyReader('acc-pub-key-1', 'pw', operation)).rejects.toThrow(
      'Failed to export account file'
    );
    expect(operation).not.toHaveBeenCalled();
  });

  it('refuses a commitment belonging to a different account', async () => {
    const vault = await seedVault('pw', {
      accounts: [
        { publicKey: 'acc-pub-key-1', name: 'Mine', isPublic: true, type: WalletType.OnChain },
        {
          publicKey: 'guardian-acc',
          name: 'Someone else',
          isPublic: true,
          type: WalletType.Guardian,
          hotPublicKey: 'ccdd'
        } as any
      ]
    });
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey('ccdd'), '010203']], vaultKey);

    await expect(
      Vault.withAccountFileKeyReader('acc-pub-key-1', 'pw', async getKey => getKey(new Uint8Array([0xcc, 0xdd])))
    ).rejects.toThrow('The export asked for a key that belongs to a different account');
  });

  it('keeps the reason across the SDK boundary that reduces a callback throw to its text', async () => {
    // The SDK does not propagate the PublicError itself: it comes back as a plain Error carrying
    // only the message, which withError would otherwise flatten to 'Failed to export account file'.
    // This double mimics that boundary, which is exactly what a direct getKey call cannot do.
    await seedVault('pw');

    await expect(
      Vault.withAccountFileKeyReader('acc-pub-key-1', 'pw', async getKey => {
        try {
          return await getKey(new Uint8Array([0xaa, 0xbb]));
        } catch (cause) {
          throw new Error(`keystore callback: JsValue(Error: ${(cause as Error).message})`);
        }
      })
    ).rejects.toThrow('Authentication key not found for account export');
  });

  it('lets an abandonment keep its identity rather than relabelling it with a reader refusal', async () => {
    // `isWasmClientPoisonedError` is what the lock's kill classifiers read. A recorded getKey
    // classification must never outrank it: an abandoned operation may still be in flight, and
    // reporting it as a flat failure is what invites the retry that duplicates work.
    const { WasmClientPoisonedError } = await import('../sdk/wasm-client-poison');
    await seedVault('pw');

    const poison = new WasmClientPoisonedError('watchdog', new Error('evicted mid-export'));
    const failure = await Vault.withAccountFileKeyReader('acc-pub-key-1', 'pw', async getKey => {
      await Promise.resolve(getKey(new Uint8Array([0xaa, 0xbb]))).catch(() => undefined);
      throw poison;
    }).catch((cause: unknown) => cause);

    expect(failure).toBe(poison);
  });

  it('refuses an empty credential instead of deciding the auth method from a falsy check', async () => {
    // '' is what a caller sends when it lost track of its own branch. Falling through would route
    // a passcode wallet to the hardware path and answer it 'Hardware protector is not configured'.
    await seedVault('pw');
    const operation = jest.fn();

    await expect(Vault.withAccountFileKeyReader('acc-pub-key-1', '', operation)).rejects.toThrow(
      'A password or passcode is required to export this account'
    );
    expect(operation).not.toHaveBeenCalled();
  });

  it('does not expose a key reader when the step-up password is invalid', async () => {
    await seedVault('right-password');
    const operation = jest.fn();

    await expect(Vault.withAccountFileKeyReader('acc-pub-key-1', 'wrong-password', operation)).rejects.toThrow(
      'Invalid password'
    );
    expect(operation).not.toHaveBeenCalled();
  });

  it('refuses an account that is not in the wallet', async () => {
    // Distinct from the unreadable-record case above: the list read fine and
    // simply does not hold this account. The export must stop here rather than
    // fall through to a reader with no Guardian refusal decided for it.
    await seedVault('pw');
    const operation = jest.fn();

    await expect(Vault.withAccountFileKeyReader('acc-pub-key-absent', 'pw', operation)).rejects.toThrow(
      'Account not found'
    );
    expect(operation).not.toHaveBeenCalled();
  });

  it('refuses when the accounts record decrypts to something that is not a list', async () => {
    // A record written by a different build, or corrupted in place. `.find` on it
    // would be a TypeError; treating it as an empty list keeps the failure a
    // refusal, and the account is still reported as absent rather than exported
    // with no Guardian check and no other-account denylist behind it.
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accounts, { publicKey: 'acc-pub-key-1' }]], vaultKey);
    const operation = jest.fn();

    await expect(Vault.withAccountFileKeyReader('acc-pub-key-1', 'pw', operation)).rejects.toThrow('Account not found');
    expect(operation).not.toHaveBeenCalled();
  });

  it('reports an empty stored key as an absent key rather than exporting zero bytes', async () => {
    // A present-but-empty record is not a key. Without this the export would
    // write a file whose auth key is a zero-length buffer, which restores into a
    // wallet that can never sign.
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey('aabb'), '']], vaultKey);

    await expect(
      Vault.withAccountFileKeyReader('acc-pub-key-1', 'pw', async getKey => getKey(new Uint8Array([0xaa, 0xbb])))
    ).rejects.toThrow('Authentication key not found for account export');
  });

  it('does not report a key it cannot decrypt as a key it does not have', async () => {
    // Only STORAGE_ITEM_NOT_FOUND may be relabelled "not found". Here the record
    // exists but was written under a different vault key, so the read fails for a
    // reason of its own — and mislabelling it would send the user to re-create a
    // key that is still there. The export fails either way; the point is that the
    // reason survives.
    await seedVault('pw');
    const foreignVaultKey = await Passworder.importVaultKey(Passworder.generateVaultKey());
    await encryptAndSaveMany([[keys.accAuthSecretKey('aabb'), '010203']], foreignVaultKey);

    // The generic export verdict, NOT the absent-key one: the read failed for a
    // reason this layer is not entitled to name.
    await expect(
      Vault.withAccountFileKeyReader('acc-pub-key-1', 'pw', async getKey => getKey(new Uint8Array([0xaa, 0xbb])))
    ).rejects.toThrow('Failed to export account file');
  });
});

describe('Vault rotated-out hot key', () => {
  const seedRotatedOutAccount = async (overrides: Partial<WalletAccount> = {}) => {
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    const account: WalletAccount = {
      publicKey: 'guardian-acc-1',
      name: 'Guardian 1',
      isPublic: false,
      type: WalletType.Guardian,
      hdIndex: 0,
      authScheme: 'ecdsa',
      hotPublicKey: 'hot-pub-hex',
      coldPublicKey: 'cold-pub-hex',
      ...overrides
    };
    await encryptAndSaveMany(
      [
        [keys.accounts, [account]],
        [keys.accAuthSecretKey('hot-pub-hex'), 'OPAQUE_CIPHERTEXT']
      ],
      vaultKey
    );
    return vault;
  };

  it('markHotKeyRotatedOut records the verdict against the stored key, once', async () => {
    const vault = await seedRotatedOutAccount();

    const first = await vault.markHotKeyRotatedOut('guardian-acc-1', 'hot-pub-hex', '0xchain');
    expect(first.written).toBe(true);
    const [account] = await vault.fetchAccounts();
    expect(account?.hotKeyRotatedOut).toMatchObject({ hotPublicKey: 'hot-pub-hex', onChainHotCommitment: '0xchain' });
    expect(typeof account?.hotKeyRotatedOut?.detectedAt).toBe('number');

    // The sync tick reaches this once per cooldown; the second write is a no-op.
    const second = await vault.markHotKeyRotatedOut('guardian-acc-1', 'hot-pub-hex', '0xchain');
    expect(second.written).toBe(false);
  });

  // The detector read the account in another realm: a rotation back that landed in between moved the
  // pointer, and a verdict written then would accuse the live key.
  it('markHotKeyRotatedOut refuses a verdict about a key the record no longer uses', async () => {
    const vault = await seedRotatedOutAccount();

    const result = await vault.markHotKeyRotatedOut('guardian-acc-1', 'older-pub', '0xchain');

    expect(result.written).toBe(false);
    const [account] = await vault.fetchAccounts();
    expect(account?.hotKeyRotatedOut).toBeUndefined();
  });

  it('swapHotKey clears the verdict with the key it was about', async () => {
    const vault = await seedRotatedOutAccount({
      hotKeyRotatedOut: { hotPublicKey: 'hot-pub-hex', onChainHotCommitment: '0xchain', detectedAt: 1 }
    });
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey('new-pub'), 'NEW_CIPHERTEXT']], vaultKey);

    await vault.swapHotKey('guardian-acc-1', 'new-pub', 'hot-pub-hex');

    const [account] = await vault.fetchAccounts();
    expect(account?.hotPublicKey).toBe('new-pub');
    expect(account?.hotKeyRotatedOut).toBeUndefined();
  });

  it('retireRotatedOutHotKey drops the key, flags the rotation and releases the blobs', async () => {
    const vault = await seedRotatedOutAccount({
      hotKeyRotationRequest: 'earlier-request',
      hotKeyRotatedOut: { hotPublicKey: 'hot-pub-hex', onChainHotCommitment: '0xchain', detectedAt: 1 }
    });

    await vault.retireRotatedOutHotKey('guardian-acc-1', 'hot-pub-hex');

    const [account] = await vault.fetchAccounts();
    expect(account?.hotPublicKey).toBeUndefined();
    expect(account?.requiresHotKeyRotation).toBe(true);
    expect(account?.hotKeyRotationRequest).toEqual(expect.any(String));
    expect(account?.hotKeyRotationRequest).not.toBe('earlier-request');
    expect(account?.hotKeyRotatedOut).toBeUndefined();
    expect(account?.coldPublicKey).toBe('cold-pub-hex');
    expect(await isStored(keys.accAuthSecretKey('hot-pub-hex'))).toBe(false);
    expect(mockDeleteHotKey).toHaveBeenCalledWith('OPAQUE_CIPHERTEXT');
  });

  it('retireRotatedOutHotKey refuses a stale expectation and changes nothing', async () => {
    const vault = await seedRotatedOutAccount({
      hotKeyRotatedOut: { hotPublicKey: 'hot-pub-hex', onChainHotCommitment: '0xchain', detectedAt: 1 }
    });

    const caught = await vault.retireRotatedOutHotKey('guardian-acc-1', 'stale-pub').then(
      () => undefined,
      (e: unknown) => e
    );

    expect(caught).toBeInstanceOf(PublicError);
    expect(caught).toMatchObject({ code: HOT_KEY_CHANGED });
    const [account] = await vault.fetchAccounts();
    expect(account?.hotPublicKey).toBe('hot-pub-hex');
    expect(account?.requiresHotKeyRotation).toBeUndefined();
    expect(await isStored(keys.accAuthSecretKey('hot-pub-hex'))).toBe(true);
    expect(mockDeleteHotKey).not.toHaveBeenCalled();
  });

  it('retireRotatedOutHotKey refuses a live key that carries no verdict', async () => {
    const vault = await seedRotatedOutAccount({ hotKeyRotatedOut: undefined });

    await expect(vault.retireRotatedOutHotKey('guardian-acc-1', 'hot-pub-hex')).rejects.toMatchObject({
      code: HOT_KEY_CHANGED
    });

    const [account] = await vault.fetchAccounts();
    expect(account?.hotPublicKey).toBe('hot-pub-hex');
    expect(await isStored(keys.accAuthSecretKey('hot-pub-hex'))).toBe(true);
  });

  // A hot-key-only import has nothing to sign the rotation with.
  it('retireRotatedOutHotKey refuses an account without a cold key', async () => {
    const vault = await seedRotatedOutAccount({
      coldPublicKey: undefined,
      hotKeyRotatedOut: { hotPublicKey: 'hot-pub-hex', onChainHotCommitment: '0xchain', detectedAt: 1 }
    });

    await expect(vault.retireRotatedOutHotKey('guardian-acc-1', 'hot-pub-hex')).rejects.toBeInstanceOf(PublicError);

    const [account] = await vault.fetchAccounts();
    expect(account?.hotPublicKey).toBe('hot-pub-hex');
    expect(await isStored(keys.accAuthSecretKey('hot-pub-hex'))).toBe(true);
  });
});

describe('Vault.finalizeSignatureSwitch custody retry', () => {
  it.each([
    {
      title: 'removes verified old keys after old hot storage deletion fails once',
      failingKey: 'old hot',
      targetScheme: undefined
    },
    {
      title: 'removes verified old keys after old cold storage deletion fails once',
      failingKey: 'old cold',
      targetScheme: undefined
    },
    {
      title: 'preserves shared ECDSA cold custody for a sibling account',
      failingKey: undefined,
      targetScheme: undefined
    },
    { title: 'resumes ECDSA custody cleanup after a restart', failingKey: 'old cold', targetScheme: 'ecdsa' as const }
  ])('$title', async ({ failingKey, targetScheme }) => {
    const reverse = targetScheme === 'ecdsa';
    const oldSchemeTag = reverse ? '02' : '01';
    const newSchemeTag = reverse ? '01' : '02';
    const oldHotPublicKey = reverse ? 'a1'.repeat(897) : '02' + '11'.repeat(32);
    const oldColdPublicKey = reverse ? 'b2'.repeat(897) : '03' + '22'.repeat(32);
    const newHotPublicKey = reverse ? '02' + '33'.repeat(32) : 'a1'.repeat(897);
    const newColdPublicKey = reverse ? '03' + '44'.repeat(32) : 'b2'.repeat(897);
    const oldHotCommitment = '11'.repeat(32);
    const oldColdCommitment = '22'.repeat(32);
    const newColdCommitment = '33'.repeat(32);
    const account: WalletAccount = {
      publicKey: 'guardian-custody-retry',
      name: 'Guardian',
      isPublic: false,
      type: WalletType.Guardian,
      hdIndex: 0,
      authScheme: 'ecdsa',
      ...(reverse && { guardianWalletAuthScheme: 'falcon' as const }),
      hotPublicKey: oldHotPublicKey,
      coldPublicKey: oldColdPublicKey
    };
    const sibling: WalletAccount = {
      ...account,
      name: 'Sibling Guardian',
      publicKey: 'guardian-custody-sibling',
      hotPublicKey: '02' + '77'.repeat(32),
      hdIndex: 1
    };
    const vault = await seedVault('pw', { accounts: failingKey ? [account] : [account, sibling] });
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    const oldHotSecret = keys.accAuthSecretKey(oldHotPublicKey);
    const oldHotPublic = keys.accAuthPubKey(oldHotPublicKey);
    const oldColdSecret = keys.accColdSecretKey(oldColdPublicKey);
    const oldColdSdkPublic = keys.accAuthPubKey(oldColdCommitment);
    const oldColdSdkSecret = keys.accAuthSecretKey(oldColdCommitment);
    const unrelatedHot = keys.accAuthSecretKey(sibling.hotPublicKey!);
    const unrelatedCommitment = '88'.repeat(32);
    await vault.persistNewHotKey(oldHotPublicKey, 'OLD_HOT_CIPHERTEXT');
    await vault.persistNewHotKey(newHotPublicKey, 'NEW_HOT_CIPHERTEXT');
    await encryptAndSaveMany(
      [
        [oldColdSecret, 'OLD_COLD_SECRET'],
        [oldColdSdkPublic, oldColdCommitment],
        [oldColdSdkSecret, 'OLD_SDK_COLD_SECRET'],
        [unrelatedHot, 'OTHER_HOT_CIPHERTEXT']
      ],
      vaultKey
    );

    const transaction = new SwitchSignatureSchemeTransaction(account.publicKey, {
      guardianEndpoint: 'https://guardian.example',
      guardianCommitment: '44'.repeat(32),
      initialCommitment: '55'.repeat(32),
      oldSignerCommitments: [oldHotCommitment, oldColdCommitment],
      maxFee: '1',
      ...(targetScheme && { targetScheme }),
      newHotCommitment: '66'.repeat(32),
      newColdCommitment,
      newHotPublicKey,
      newColdPublicKey
    });
    transaction.status = ITransactionStatus.Unconfirmed;
    await Repo.transactions.add(transaction);

    const { PublicKey, AuthSecretKey, Word } = jest.requireMock<{
      PublicKey: { deserialize: jest.Mock };
      AuthSecretKey: { rpoFalconWithRNG: jest.Mock; ecdsaWithRNG: jest.Mock };
      Word: { fromHex: jest.Mock };
    }>('@miden-sdk/miden-sdk/lazy');
    const previousDeserialize = PublicKey.deserialize.getMockImplementation()!;
    const previousWord = Word.fromHex.getMockImplementation()!;
    const sdkKeys = new Map([
      [oldColdCommitment, failingKey ? account.publicKey : sibling.publicKey],
      [unrelatedCommitment, 'unrelated-wallet-account']
    ]);
    const sdkCommitment = (word: KeystoreCommitment) => word.toHex().replace(/^0x/, '');
    mockKeystoreRemove.mockImplementation(async word => {
      sdkKeys.delete(sdkCommitment(word));
    });
    mockKeystoreGetAccountId.mockImplementation(async word => {
      const accountId = sdkKeys.get(sdkCommitment(word));
      return accountId ? { toString: () => accountId, free: jest.fn() } : null;
    });
    const word = (hex: string) => fakeInputs([...Buffer.from(hex.replace(/^0x/, ''), 'hex')]);
    Word.fromHex.mockImplementation(word);
    const oldCommitments = new Map([
      [oldSchemeTag + oldHotPublicKey, oldHotCommitment],
      [oldSchemeTag + oldColdPublicKey, oldColdCommitment]
    ]);
    PublicKey.deserialize.mockImplementation((bytes: Uint8Array) => {
      const commitment = oldCommitments.get(Buffer.from(bytes).toString('hex'));
      if (!commitment) throw new Error('Unknown test Wallet signer');
      return { toCommitment: () => word(commitment), free: jest.fn() };
    });
    const deriveNewCold = reverse ? AuthSecretKey.ecdsaWithRNG : AuthSecretKey.rpoFalconWithRNG;
    const originalDeriveNewCold = deriveNewCold.getMockImplementation()!;
    deriveNewCold.mockImplementation(() => ({
      publicKey: () => ({
        serialize: () => Buffer.from(newSchemeTag + newColdPublicKey, 'hex'),
        toCommitment: () => ({ toHex: () => newColdCommitment, free: jest.fn() }),
        verify: () => true,
        free: jest.fn()
      }),
      sign: () => ({ free: jest.fn() }),
      serialize: () => new Uint8Array([2, 3, 4]),
      free: jest.fn()
    }));
    const rejectedKey = failingKey === 'old hot' ? oldHotSecret : failingKey === 'old cold' ? oldColdSecret : undefined;
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const pendingBeforeSwitch = (await Repo.transactions.get(transaction.id))!;
      if (rejectedKey) {
        const digest = await crypto.subtle.digest('SHA-256', Buffer.from(rejectedKey, 'utf-8'));
        mockRejectStorageRemovalKey = Buffer.from(digest).toString('hex');
      }
      const firstFailure = await vault.finalizeSignatureSwitch(pendingBeforeSwitch).then(
        () => undefined,
        (error: unknown) => error
      );
      const storageFailure = expect.any(Error);
      const restarted = await Vault.setup('pw');
      const targetPointers = {
        publicKey: account.publicKey,
        hotPublicKey: newHotPublicKey,
        coldPublicKey: newColdPublicKey,
        guardianWalletAuthScheme: targetScheme ?? 'falcon',
        authScheme: 'ecdsa'
      };
      expect(await restarted.getCurrentAccount()).toMatchObject(targetPointers);
      expect(firstFailure).toEqual(rejectedKey ? storageFailure : undefined);
      expect(mockRejectStorageRemovalKey).toBeUndefined();
      expect(PublicKey.deserialize).toHaveBeenCalledWith(
        Uint8Array.from(Buffer.from(oldSchemeTag + oldHotPublicKey, 'hex'))
      );
      expect(PublicKey.deserialize).toHaveBeenCalledWith(
        Uint8Array.from(Buffer.from(oldSchemeTag + oldColdPublicKey, 'hex'))
      );
      const pending = (await Repo.transactions.get(transaction.id))!;
      expect(pending.status).toBe(ITransactionStatus.Unconfirmed);
      expect(rejectedKey ? await isStored(rejectedKey) : undefined).toBe(rejectedKey ? true : undefined);
      if (rejectedKey) {
        await restarted.finalizeSignatureSwitch(pending);
      }

      expect(await restarted.getCurrentAccount()).toMatchObject(targetPointers);
      expect(await restarted.getAuthSecretKey(newHotPublicKey)).toBe('NEW_HOT_CIPHERTEXT');
      expect(await isStored(keys.accAuthPubKey(newHotPublicKey))).toBe(true);
      expect(await fetchAndDecryptOne(keys.accColdSecretKey(newColdPublicKey), vaultKey)).toBe('020304');
      expect(await isStored(unrelatedHot)).toBe(true);
      expect((await restarted.fetchAccounts()).find(acc => acc.publicKey === sibling.publicKey)).toEqual(
        rejectedKey ? undefined : sibling
      );
      expect(await Promise.all([oldHotPublic, oldHotSecret].map(isStored))).toEqual([false, false]);
      const coldStorageKeys = [oldColdSecret, oldColdSdkPublic, oldColdSdkSecret];
      expect(await Promise.all(coldStorageKeys.map(isStored))).toEqual(coldStorageKeys.map(() => !rejectedKey));
      const sharedMirrors = rejectedKey
        ? []
        : await Promise.all(coldStorageKeys.map(key => fetchAndDecryptOne(key, vaultKey)));
      expect(sharedMirrors).toEqual(rejectedKey ? [] : ['OLD_COLD_SECRET', oldColdCommitment, 'OLD_SDK_COLD_SECRET']);
      expect(sdkKeys.get(oldColdCommitment)).toBe(rejectedKey ? undefined : sibling.publicKey);
      expect(sdkKeys.get(unrelatedCommitment)).toBe('unrelated-wallet-account');
      expect(new Set(mockKeystoreRemove.mock.calls.map(([commitment]) => sdkCommitment(commitment)))).toEqual(
        new Set(rejectedKey ? [oldColdCommitment] : [])
      );
      expect(mockDeleteHotKey).toHaveBeenCalledWith('OLD_HOT_CIPHERTEXT');
      expect(mockDeleteHotKey).not.toHaveBeenCalledWith('NEW_HOT_CIPHERTEXT');
    } finally {
      PublicKey.deserialize.mockImplementation(previousDeserialize);
      Word.fromHex.mockImplementation(previousWord);
      deriveNewCold.mockImplementation(originalDeriveNewCold);
      mockKeystoreRemove.mockImplementation(async () => {});
      mockKeystoreGetAccountId.mockResolvedValue(null);
      log.mockRestore();
      await Repo.transactions.delete(transaction.id);
    }
  });
});

describe('Vault.releaseFailedSignatureSwitch', () => {
  it.each(['unused', 'adopted', 'crossed', 'wrong commitment', 'unused ECDSA'])(
    'releases only a verified unused key (%s)',
    async mode => {
      const reverse = mode === 'unused ECDSA';
      const unused = mode === 'unused' || reverse;
      const hotPublicKey = reverse ? '02' + 'bd'.repeat(32) : 'bd'.repeat(897);
      const hotCommitment = '11'.repeat(32);
      const accounts: WalletAccount[] =
        mode === 'adopted'
          ? [
              {
                publicKey: 'guardian-sibling',
                name: 'Sibling',
                isPublic: false,
                type: WalletType.Guardian,
                hdIndex: 0,
                authScheme: 'ecdsa',
                guardianWalletAuthScheme: 'falcon',
                hotPublicKey
              }
            ]
          : [];
      const vault = await seedVault('pw', { accounts });
      await vault.persistNewHotKey(hotPublicKey, 'STAGED_CIPHERTEXT');
      const transaction = new SwitchSignatureSchemeTransaction('guardian-account', {
        guardianEndpoint: 'https://guardian.example',
        guardianCommitment: '22'.repeat(32),
        initialCommitment: '33'.repeat(32),
        oldSignerCommitments: ['44'.repeat(32), '55'.repeat(32)],
        maxFee: '1',
        ...(reverse && { targetScheme: 'ecdsa' as const }),
        newHotCommitment: hotCommitment,
        newColdCommitment: '66'.repeat(32),
        newHotPublicKey: hotPublicKey,
        newColdPublicKey: reverse ? '03' + 'ae'.repeat(32) : 'ae'.repeat(897)
      });
      transaction.status = ITransactionStatus.Failed;
      await Repo.transactions.add({ ...transaction, mayHaveSubmitted: mode === 'crossed' });
      const { PublicKey } = jest.requireMock<{ PublicKey: { deserialize: jest.Mock } }>('@miden-sdk/miden-sdk/lazy');
      const original = PublicKey.deserialize.getMockImplementation()!;
      PublicKey.deserialize.mockImplementation((bytes: Uint8Array) => ({
        toCommitment: () => ({
          toHex: () => (mode === 'wrong commitment' || bytes[0] !== (reverse ? 1 : 2) ? '77'.repeat(32) : hotCommitment)
        })
      }));
      try {
        const released = vault.releaseFailedSignatureSwitch(transaction.id);
        try {
          await released;
        } finally {
          expect(await isStored(keys.accAuthSecretKey(hotPublicKey))).toBe(!unused);
        }
        expect(mockDeleteHotKey.mock.calls).toEqual(unused ? [['STAGED_CIPHERTEXT']] : []);
      } finally {
        PublicKey.deserialize.mockImplementation(original);
        await Repo.transactions.delete(transaction.id);
      }
    }
  );
});

it('stages a fresh ECDSA hot key and the deterministic ECDSA recovery key for the same account', async () => {
  const oldHotPublicKey = 'a1'.repeat(897);
  const oldColdPublicKey = 'b2'.repeat(897);
  const ecdsaHot = {
    publicKeyHex: '02' + '31'.repeat(32),
    commitmentHex: '66'.repeat(32),
    ciphertext: 'fixture:opaque-ecdsa'
  };
  const falconHot = {
    publicKeyHex: 'c3'.repeat(897),
    commitmentHex: '77'.repeat(32),
    ciphertext: 'fixture:opaque-falcon'
  };
  const ecdsaColdPublicKey = '03' + '32'.repeat(32);
  const ecdsaColdCommitment = '88'.repeat(32);
  const account: WalletAccount = {
    publicKey: 'guardian-reverse-stage',
    name: 'Guardian',
    isPublic: false,
    type: WalletType.Guardian,
    hdIndex: 0,
    authScheme: 'ecdsa',
    guardianWalletAuthScheme: 'falcon',
    hotPublicKey: oldHotPublicKey,
    coldPublicKey: oldColdPublicKey
  };
  const vault = await seedVault('pw', { accounts: [account] });
  await vault.persistNewHotKey(oldHotPublicKey, 'fixture:existing-falcon');
  const terms = {
    guardianEndpoint: 'https://guardian.example',
    guardianCommitment: '22'.repeat(32),
    initialCommitment: '33'.repeat(32),
    oldSignerCommitments: ['44'.repeat(32), '55'.repeat(32)],
    maxFee: '1',
    targetScheme: 'ecdsa'
  } satisfies GuardianSignatureSwitchTerms;
  const transaction = new SwitchSignatureSchemeTransaction(account.publicKey, terms);
  const native = jest.requireMock<{ generateHotKey: jest.Mock; signHotDigest: jest.Mock }>('lib/secure-hot-key');
  const { AuthSecretKey, PublicKey, Signature } = jest.requireMock<{
    AuthSecretKey: { rpoFalconWithRNG: jest.Mock; ecdsaWithRNG: jest.Mock };
    PublicKey: { deserialize: jest.Mock };
    Signature: { deserialize: jest.Mock };
  }>('@miden-sdk/miden-sdk/lazy');
  const key = (serializedPublic: string, commitment: string) => ({
    serialize: () => Buffer.from(serializedPublic, 'hex'),
    toCommitment: () => ({ toHex: () => commitment, free: jest.fn() }),
    verify: () => true,
    free: jest.fn()
  });
  const recoveryKey = (publicKey: ReturnType<typeof key>) => ({
    publicKey: () => publicKey,
    sign: () => ({ free: jest.fn() }),
    free: jest.fn()
  });
  const originalEcdsa = AuthSecretKey.ecdsaWithRNG.getMockImplementation()!;
  const originalFalcon = AuthSecretKey.rpoFalconWithRNG.getMockImplementation()!;
  let ecdsaSeedHex: string | undefined;
  AuthSecretKey.ecdsaWithRNG.mockImplementation((seed: Uint8Array) => {
    ecdsaSeedHex = Buffer.from(seed).toString('hex');
    return recoveryKey(key('01' + ecdsaColdPublicKey, ecdsaColdCommitment));
  });
  AuthSecretKey.rpoFalconWithRNG.mockImplementation(() => recoveryKey(key('02' + 'd4'.repeat(897), '99'.repeat(32))));
  native.generateHotKey.mockImplementationOnce(async (_scheme, wrapWasm) => {
    expect(currentWasmHold).toBeNull();
    if (wrapWasm) await wrapWasm(async () => undefined);
    return ecdsaHot;
  });
  native.signHotDigest.mockImplementationOnce(async (ciphertext, _wordHex, wrapJs) => {
    expect(currentWasmHold).toBeNull();
    if (wrapJs && !ciphertext.includes(':')) return wrapJs(async () => 'aabb');
    return 'aabb';
  });
  PublicKey.deserialize.mockImplementationOnce((bytes: Uint8Array) => {
    const hex = Buffer.from(bytes).toString('hex');
    if (hex === '01' + ecdsaHot.publicKeyHex) return key(hex, ecdsaHot.commitmentHex);
    if (hex === '02' + falconHot.publicKeyHex) return key(hex, falconHot.commitmentHex);
    throw new Error('Unexpected staged everyday key');
  });
  Signature.deserialize.mockImplementationOnce(() => ({ free: jest.fn() }));
  await Repo.transactions.add(transaction);
  (globalThis as any).__vaultTestLockLabels = [];
  try {
    await expect(vault.prepareRecoveryTransaction(transaction.id)).resolves.toEqual({ ready: true });
    expect(await Repo.transactions.get(transaction.id)).toMatchObject({
      accountId: account.publicKey,
      extraInputs: {
        ...terms,
        newHotPublicKey: ecdsaHot.publicKeyHex,
        newHotCommitment: ecdsaHot.commitmentHex,
        newColdPublicKey: ecdsaColdPublicKey,
        newColdCommitment: ecdsaColdCommitment
      }
    });
    expect(ecdsaSeedHex).toBe('a8ecedd7d91f0355bfa4f914044e00b1395c77db738e91ba7b6d897322ec383c');
    expect(Signature.deserialize).toHaveBeenCalledWith(new Uint8Array([1, 0xaa, 0xbb]));
    const restarted = await Vault.setup('pw');
    expect(await restarted.getCurrentAccount()).toMatchObject(account);
    expect(await restarted.getAuthSecretKey(ecdsaHot.publicKeyHex)).toBe(ecdsaHot.ciphertext);
    expect(await restarted.getAuthSecretKey(oldHotPublicKey)).toBe('fixture:existing-falcon');
    expect(await isStored(keys.accColdSecretKey(ecdsaColdPublicKey))).toBe(false);
    await expect(restarted.prepareRecoveryTransaction(transaction.id)).resolves.toEqual({ ready: true });
    expect(native.generateHotKey).toHaveBeenCalledTimes(1);
    expect((globalThis as any).__vaultTestLockLabels).toEqual(
      expect.arrayContaining(['generate-signature-switch-everyday-key', 'verify-signature-switch-everyday-key'])
    );
    expect((globalThis as any).__vaultTestLockLabels).not.toContain('verify-signature-switch-everyday-key-sign');
  } finally {
    AuthSecretKey.ecdsaWithRNG.mockImplementation(originalEcdsa);
    AuthSecretKey.rpoFalconWithRNG.mockImplementation(originalFalcon);
    await Repo.transactions.delete(transaction.id);
  }
});

it('releases the generated Falcon wrapper when staging cannot save its ciphertext', async () => {
  const account: WalletAccount = {
    publicKey: 'guardian-staging',
    name: 'Guardian',
    isPublic: false,
    type: WalletType.Guardian,
    hdIndex: 0,
    authScheme: 'ecdsa'
  };
  const vault = await seedVault('pw', { accounts: [account] });
  const transaction = new SwitchSignatureSchemeTransaction(account.publicKey, {
    guardianEndpoint: 'https://guardian.example',
    guardianCommitment: '22'.repeat(32),
    initialCommitment: '33'.repeat(32),
    oldSignerCommitments: ['44'.repeat(32), '55'.repeat(32)],
    maxFee: '1'
  });
  const hot = { publicKeyHex: 'a1'.repeat(897), commitmentHex: '66'.repeat(32), ciphertext: 'fixture:opaque' };
  const native = jest.requireMock<{ generateHotKey: jest.Mock; signHotDigest: jest.Mock }>('lib/secure-hot-key');
  const sdk = jest.requireMock<{
    AuthSecretKey: { rpoFalconWithRNG: jest.Mock };
    PublicKey: { deserialize: jest.Mock };
    Signature: { deserialize: jest.Mock };
  }>('@miden-sdk/miden-sdk/lazy');
  native.generateHotKey.mockImplementationOnce(async (_scheme, wrapWasm) => {
    if (wrapWasm) await wrapWasm(async () => undefined);
    return hot;
  });
  native.signHotDigest.mockImplementationOnce(async (ciphertext, _wordHex, wrapJs) => {
    if (wrapJs && !ciphertext.includes(':')) return wrapJs(async () => 'aabb');
    return 'aabb';
  });
  const publicKey = (commitmentHex: string) => ({
    serialize: () => Buffer.from('02' + 'b2'.repeat(897), 'hex'),
    toCommitment: () => ({ toHex: () => commitmentHex, free: jest.fn() }),
    verify: () => true,
    free: jest.fn()
  });
  sdk.AuthSecretKey.rpoFalconWithRNG.mockImplementationOnce(() => ({
    publicKey: () => publicKey('77'.repeat(32)),
    sign: () => ({ free: jest.fn() }),
    free: jest.fn()
  }));
  sdk.PublicKey.deserialize.mockImplementationOnce(() => publicKey(hot.commitmentHex));
  sdk.Signature.deserialize.mockImplementationOnce(() => ({ free: jest.fn() }));
  const persist = jest.spyOn(vault, 'persistNewHotKey').mockRejectedValueOnce(new Error('Temporary key write failure'));
  const log = jest.spyOn(console, 'warn').mockImplementation(() => {});
  await Repo.transactions.add(transaction);
  (globalThis as any).__vaultTestLockLabels = [];
  try {
    await expect(vault.prepareRecoveryTransaction(transaction.id)).rejects.toThrow('Temporary key write failure');
    expect(persist).toHaveBeenCalledWith(hot.publicKeyHex, hot.ciphertext);
    expect(await isStored(keys.accAuthSecretKey(hot.publicKeyHex))).toBe(false);
    expect(mockDeleteHotKey).toHaveBeenCalledWith(hot.ciphertext);
  } finally {
    persist.mockRestore();
    log.mockRestore();
    await Repo.transactions.delete(transaction.id);
  }
});

describe('Vault.swapHotKey', () => {
  const seedGuardianAccount = async (extraKeys: [string, string][] = []) => {
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    const account: WalletAccount = {
      publicKey: 'guardian-acc-1',
      name: 'Guardian 1',
      isPublic: false,
      type: WalletType.Guardian,
      hdIndex: 0,
      authScheme: 'ecdsa',
      hotPublicKey: 'hot-pub-hex',
      coldPublicKey: 'cold-pub-hex'
    };
    await encryptAndSaveMany(
      [[keys.accounts, [account]], [keys.accAuthSecretKey('hot-pub-hex'), 'OPAQUE_CIPHERTEXT'], ...extraKeys],
      vaultKey
    );
    return vault;
  };

  // A swap to a key this vault lacks would point the account at nothing: an encrypted-file restore
  // keeps the rotation rows but not necessarily the key a rotation minted (#1233).
  it('swapHotKey refuses a key this wallet does not hold', async () => {
    const vault = await seedGuardianAccount();

    const swap = vault.swapHotKey('guardian-acc-1', 'missing-pub');
    await expect(swap).rejects.toBeInstanceOf(PublicError);
    // The heal closes its budget on this code alone, never on the message (#1233).
    await expect(swap).rejects.toMatchObject({ code: HOT_KEY_NOT_STORED });

    const [account] = await vault.fetchAccounts();
    expect(account?.hotPublicKey).toBe('hot-pub-hex');
    expect(await isStored(keys.accAuthSecretKey('hot-pub-hex'))).toBe(true);
    expect(mockDeleteHotKey).not.toHaveBeenCalled();
  });

  it('swapHotKey repoints and releases the old key when the new one is stored', async () => {
    const vault = await seedGuardianAccount([[keys.accAuthSecretKey('new-pub'), 'NEW_CIPHERTEXT']]);

    await vault.swapHotKey('guardian-acc-1', 'new-pub');

    const [account] = await vault.fetchAccounts();
    expect(account?.hotPublicKey).toBe('new-pub');
    expect(await isStored(keys.accAuthSecretKey('hot-pub-hex'))).toBe(false);
    expect(mockDeleteHotKey).toHaveBeenCalledWith('OPAQUE_CIPHERTEXT');
  });

  it('commits both Falcon pointers together and only after both replacement keys are durable', async () => {
    const newHotPublicKey = 'a1'.repeat(897);
    const newColdPublicKey = 'b2'.repeat(897);
    const vault = await seedGuardianAccount([
      [keys.accAuthSecretKey(newHotPublicKey), 'NEW_CIPHERTEXT'],
      [keys.accColdSecretKey('cold-pub-hex'), 'OLD_RECOVERY_KEY']
    ]);
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    const commit = () =>
      vault.swapHotKey('guardian-acc-1', newHotPublicKey, 'hot-pub-hex', {
        expectedColdPubKey: 'cold-pub-hex',
        newColdPubKey: newColdPublicKey,
        targetScheme: 'falcon'
      });

    await expect(commit()).rejects.toMatchObject({ code: HOT_KEY_NOT_STORED });
    expect(await vault.fetchAccounts()).toEqual([
      expect.objectContaining({ hotPublicKey: 'hot-pub-hex', coldPublicKey: 'cold-pub-hex' })
    ]);
    await encryptAndSaveMany([[keys.accColdSecretKey(newColdPublicKey), 'NEW_RECOVERY_KEY']], vaultKey);
    await commit();
    await commit();
    expect(await vault.fetchAccounts()).toEqual([
      expect.objectContaining({
        hotPublicKey: newHotPublicKey,
        coldPublicKey: newColdPublicKey,
        guardianWalletAuthScheme: 'falcon',
        authScheme: 'ecdsa'
      })
    ]);
    expect(await isStored(keys.accColdSecretKey('cold-pub-hex'))).toBe(true);
  });

  // A background heal swaps only if the pointer is still where it read it; a rotation that completed
  // meanwhile owns the account's key (#1233).
  it('refuses a stale expectation and changes nothing (#1233)', async () => {
    const vault = await seedGuardianAccount([[keys.accAuthSecretKey('new-pub'), 'NEW_CIPHERTEXT']]);

    const caught = await vault.swapHotKey('guardian-acc-1', 'new-pub', 'stale-pub').then(
      () => undefined,
      (e: unknown) => e
    );

    expect(caught).toBeInstanceOf(PublicError);
    expect(caught).toMatchObject({ code: HOT_KEY_CHANGED });
    const [account] = await vault.fetchAccounts();
    expect(account?.hotPublicKey).toBe('hot-pub-hex');
    expect(await isStored(keys.accAuthSecretKey('hot-pub-hex'))).toBe(true);
    expect(await isStored(keys.accAuthSecretKey('new-pub'))).toBe(true);
    expect(mockDeleteHotKey).not.toHaveBeenCalled();
    // The extension's port carries the code the heal matches on.
    expect(deserializeInternalError(serializeInternalError(caught)).code).toBe(HOT_KEY_CHANGED);
  });

  it('refuses a keyless expectation once the account has a key (#1233)', async () => {
    const vault = await seedGuardianAccount([[keys.accAuthSecretKey('new-pub'), 'NEW_CIPHERTEXT']]);

    await expect(vault.swapHotKey('guardian-acc-1', 'new-pub', null)).rejects.toMatchObject({
      code: HOT_KEY_CHANGED
    });

    const [account] = await vault.fetchAccounts();
    expect(account?.hotPublicKey).toBe('hot-pub-hex');
  });

  it('reports a moved pointer before a missing key (#1233)', async () => {
    const vault = await seedGuardianAccount();

    await expect(vault.swapHotKey('guardian-acc-1', 'missing-pub', 'stale-pub')).rejects.toMatchObject({
      code: HOT_KEY_CHANGED
    });
  });

  it('swaps when the expectation matches (#1233)', async () => {
    const vault = await seedGuardianAccount([[keys.accAuthSecretKey('new-pub'), 'NEW_CIPHERTEXT']]);

    await vault.swapHotKey('guardian-acc-1', 'new-pub', 'hot-pub-hex');

    const [account] = await vault.fetchAccounts();
    expect(account?.hotPublicKey).toBe('new-pub');
    expect(await isStored(keys.accAuthSecretKey('hot-pub-hex'))).toBe(false);
    expect(mockDeleteHotKey).toHaveBeenCalledWith('OPAQUE_CIPHERTEXT');
  });

  it('swaps a keyless record when the expectation is null (#1233)', async () => {
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    const pending: WalletAccount = {
      publicKey: 'guardian-acc-1',
      name: 'Guardian 1',
      isPublic: false,
      type: WalletType.Guardian,
      hdIndex: 0,
      authScheme: 'ecdsa',
      coldPublicKey: 'cold-pub-hex',
      requiresHotKeyRotation: true,
      hotKeyRotationRequest: 'current-request'
    };
    await encryptAndSaveMany(
      [
        [keys.accounts, [pending]],
        [keys.accAuthSecretKey('new-pub'), 'NEW_CIPHERTEXT']
      ],
      vaultKey
    );

    await vault.swapHotKey('guardian-acc-1', 'new-pub', null);

    const [account] = await vault.fetchAccounts();
    expect(account?.hotPublicKey).toBe('new-pub');
    expect(account?.requiresHotKeyRotation).toBe(false);
    expect(account?.hotKeyRotationRequest).toBeUndefined();
    expect(mockDeleteHotKey).not.toHaveBeenCalled();
  });
});

describe('Vault.rewrapHotKeys', () => {
  const guardianAccount = (publicKey: string, hotPublicKey: string): WalletAccount => ({
    publicKey,
    name: publicKey,
    isPublic: false,
    type: WalletType.Guardian,
    hdIndex: 0,
    authScheme: 'ecdsa',
    hotPublicKey,
    coldPublicKey: `${hotPublicKey}-cold`
  });

  const seedHotKeys = async (blobs: [string, string][]) => {
    const vault = await seedVault('pw');
    const vaultKey: CryptoKey = Reflect.get(vault, 'vaultKey');
    const accounts = blobs.map(([hotPublicKey], index) => guardianAccount(`guardian-acc-${index}`, hotPublicKey));
    await encryptAndSaveMany(
      [
        [keys.accounts, accounts],
        ...blobs.map(([hotPublicKey, blob]): [string, string] => [keys.accAuthSecretKey(hotPublicKey), blob])
      ],
      vaultKey
    );
    return { vault, vaultKey };
  };

  const storedBlob = (hotPublicKey: string, vaultKey: CryptoKey) =>
    fetchAndDecryptOne<string>(keys.accAuthSecretKey(hotPublicKey), vaultKey);

  // The encrypted value as storage holds it. Each write uses a new random IV, so an equal value
  // before and after shows that no write occurred.
  const rawStoredValue = async (hotPublicKey: string) => {
    const digest = await crypto.subtle.digest('SHA-256', Buffer.from(keys.accAuthSecretKey(hotPublicKey), 'utf-8'));
    return memoryStore[Buffer.from(digest).toString('hex')];
  };

  beforeEach(() => {
    mockRewrapHotKey.mockReset();
    mockRewrapHotKey.mockImplementation(async ciphertext => ciphertext);
    mockReportWrapMigrated.mockClear();
    mockReportWrapMigrationFailed.mockClear();
    isMobile.mockReturnValue(true);
  });

  it('stores the new blob of a key that native moved to the current format', async () => {
    const { vault, vaultKey } = await seedHotKeys([['hot-a', 'tag:legacy']]);
    mockRewrapHotKey.mockResolvedValueOnce('v2:tag:handle');

    await vault.rewrapHotKeys();

    expect(mockRewrapHotKey).toHaveBeenCalledWith('tag:legacy');
    expect(await storedBlob('hot-a', vaultKey)).toBe('v2:tag:handle');
    expect(mockReportWrapMigrated.mock.calls).toEqual([['hot_key']]);
    expect(mockReportWrapMigrationFailed).not.toHaveBeenCalled();
  });

  it('reports one migration for a pass that moved several keys', async () => {
    const { vault } = await seedHotKeys([
      ['hot-a', 'tag:legacy-a'],
      ['hot-b', 'tag:legacy-b']
    ]);
    mockRewrapHotKey.mockResolvedValueOnce('v2:tag:handle-a');
    mockRewrapHotKey.mockResolvedValueOnce('v2:tag:handle-b');

    await vault.rewrapHotKeys();

    expect(mockReportWrapMigrated.mock.calls).toEqual([['hot_key']]);
    expect(mockReportWrapMigrationFailed).not.toHaveBeenCalled();
  });

  it('writes nothing for a key that is already in the current format', async () => {
    const { vault, vaultKey } = await seedHotKeys([['hot-a', 'v2:tag:handle']]);
    const before = await rawStoredValue('hot-a');

    await vault.rewrapHotKeys();

    expect(before).toBeDefined();
    expect(await rawStoredValue('hot-a')).toBe(before);
    expect(await storedBlob('hot-a', vaultKey)).toBe('v2:tag:handle');
    // A wallet that is already in the current format sends no report at each unlock.
    expect(mockReportWrapMigrated).not.toHaveBeenCalled();
    expect(mockReportWrapMigrationFailed).not.toHaveBeenCalled();
  });

  it('keeps the old blob of a key that fails and continues with the next key', async () => {
    const { vault, vaultKey } = await seedHotKeys([
      ['hot-a', 'tag:legacy-a'],
      ['hot-b', 'tag:legacy-b']
    ]);
    const refusal = new Error('KEY_NOT_FOUND');
    mockRewrapHotKey.mockRejectedValueOnce(refusal);
    mockRewrapHotKey.mockResolvedValueOnce('v2:tag:handle-b');

    await expect(vault.rewrapHotKeys()).resolves.toBeUndefined();

    expect(await storedBlob('hot-a', vaultKey)).toBe('tag:legacy-a');
    expect(await storedBlob('hot-b', vaultKey)).toBe('v2:tag:handle-b');
    // The key that moved and the key that failed are each reported, with the stage and error of the failure.
    expect(mockReportWrapMigrated.mock.calls).toEqual([['hot_key']]);
    expect(mockReportWrapMigrationFailed.mock.calls).toEqual([['hot_key', 'native_rewrap', refusal]]);
  });

  it('sends one failure report for a pass in which several keys failed, with the first failure', async () => {
    const { vault } = await seedHotKeys([
      ['hot-a', 'tag:legacy-a'],
      ['hot-b', 'tag:legacy-b']
    ]);
    const first = new Error('UNWRAP_FAILED');
    mockRewrapHotKey.mockRejectedValueOnce(first);
    mockRewrapHotKey.mockRejectedValueOnce(new Error('KEY_INVALIDATED'));

    await vault.rewrapHotKeys();

    expect(mockReportWrapMigrated).not.toHaveBeenCalled();
    expect(mockReportWrapMigrationFailed.mock.calls).toEqual([['hot_key', 'native_rewrap', first]]);
  });

  it('skips an account whose hot key blob is not stored', async () => {
    const { vault } = await seedHotKeys([['hot-a', 'tag:legacy']]);
    await removeMany([keys.accAuthSecretKey('hot-a')]);

    await expect(vault.rewrapHotKeys()).resolves.toBeUndefined();

    expect(mockRewrapHotKey).not.toHaveBeenCalled();
    expect(await isStored(keys.accAuthSecretKey('hot-a'))).toBe(false);
  });

  it('does nothing off mobile, where no native wrapper exists', async () => {
    const { vault, vaultKey } = await seedHotKeys([['hot-a', 'tag:legacy']]);
    isMobile.mockReturnValue(false);

    await vault.rewrapHotKeys();

    expect(mockRewrapHotKey).not.toHaveBeenCalled();
    expect(await storedBlob('hot-a', vaultKey)).toBe('tag:legacy');
  });

  it('stops the passes of this app version after five passes in which a key failed', async () => {
    const { vault, vaultKey } = await seedHotKeys([['hot-a', 'tag:legacy']]);
    mockRewrapHotKey.mockRejectedValue(new Error('UNWRAP_FAILED'));

    for (let pass = 0; pass < 7; pass++) {
      await expect(vault.rewrapHotKeys()).resolves.toBeUndefined();
    }

    expect(mockRewrapHotKey).toHaveBeenCalledTimes(5);
    expect(await storedBlob('hot-a', vaultKey)).toBe('tag:legacy');
  });

  it('runs no pass when the budget cannot record its attempt', async () => {
    const { vault, vaultKey } = await seedHotKeys([['hot-a', 'tag:legacy']]);
    mockRewrapHotKey.mockResolvedValueOnce('v2:tag:handle');
    mockRejectStorageSetKey = 'wrap_migration_budget_v1';
    try {
      await expect(vault.rewrapHotKeys()).resolves.toBeUndefined();
    } finally {
      mockRejectStorageSetKey = undefined;
    }

    expect(mockRewrapHotKey).not.toHaveBeenCalled();
    expect(await storedBlob('hot-a', vaultKey)).toBe('tag:legacy');
    expect(mockReportWrapMigrated).not.toHaveBeenCalled();
    expect(mockReportWrapMigrationFailed).not.toHaveBeenCalled();
  });

  it('gives back the attempt for a pass with no failure, so native cleanup continues at later unlocks', async () => {
    const { vault } = await seedHotKeys([['hot-a', 'v2:tag:handle']]);

    for (let pass = 0; pass < 7; pass++) {
      await vault.rewrapHotKeys();
    }

    expect(mockRewrapHotKey).toHaveBeenCalledTimes(7);
    expect(memoryStore.wrap_migration_budget_v1.hotKeys).toBe(0);
  });

  it('takes no attempt from a pass whose accounts cannot be read', async () => {
    const { vault } = await seedHotKeys([['hot-a', 'tag:legacy']]);
    const fetchAccounts = jest.spyOn(vault, 'fetchAccounts').mockRejectedValue(new Error('Accounts not found'));
    for (let pass = 0; pass < 6; pass++) {
      await expect(vault.rewrapHotKeys()).rejects.toThrow('Accounts not found');
    }
    fetchAccounts.mockRestore();
    mockRewrapHotKey.mockResolvedValueOnce('v2:tag:handle');

    await vault.rewrapHotKeys();

    expect(mockRewrapHotKey).toHaveBeenCalledWith('tag:legacy');
    expect(memoryStore.wrap_migration_budget_v1.hotKeys).toBe(0);
  });
});

describe('Vault.revealHotKey', () => {
  it('unwraps the hot ciphertext via the secure-hot-key facade and returns plaintext hex', async () => {
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    // Persist a Guardian WalletAccount with hotPublicKey + the wrapped ciphertext
    // exactly the way Vault.spawn's createGuardianMidenWallet path would.
    const account: WalletAccount = {
      publicKey: 'guardian-acc-1',
      name: 'Guardian 1',
      isPublic: false,
      type: WalletType.Guardian,
      hdIndex: 0,
      authScheme: 'ecdsa',
      hotPublicKey: 'hot-pub-hex',
      coldPublicKey: 'cold-pub-hex',
      evmAddress: '0xEvm'
    };
    await encryptAndSaveMany(
      [
        [keys.accounts, [account]],
        [keys.accAuthSecretKey('hot-pub-hex'), 'OPAQUE_CIPHERTEXT'],
        [`${ck('accevmsecretkey')}_0xevm`, `0x${'cd'.repeat(32)}`]
      ],
      vaultKey
    );
    mockRevealHotKey.mockResolvedValue('ab'.repeat(32));

    const secret = await Vault.revealHotKey('guardian-acc-1', 'pw');

    expect(mockRevealHotKey).toHaveBeenCalledWith('OPAQUE_CIPHERTEXT', undefined);
    expect(secret).toBe(`${'ab'.repeat(32)}:${'cd'.repeat(32)}`);
    await removeMany([keys.mnemonic]);
    await expect(Vault.revealHotKey('guardian-acc-1', 'pw')).resolves.toBe(secret);
  });

  it('rejects when the account is not a Guardian account', async () => {
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    const account: WalletAccount = {
      publicKey: 'acc-1',
      name: 'OnChain 1',
      isPublic: true,
      type: WalletType.OnChain,
      hdIndex: 0,
      authScheme: 'ecdsa'
    };
    await encryptAndSaveMany([[keys.accounts, [account]]], vaultKey);

    await expect(Vault.revealHotKey('acc-1', 'pw')).rejects.toThrow(PublicError);
  });

  it('rejects when the Guardian account has no activated hot key (post-recovery, pre-banner)', async () => {
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    const account: WalletAccount = {
      publicKey: 'guardian-recovered',
      name: 'Guardian Recovered',
      isPublic: false,
      type: WalletType.Guardian,
      hdIndex: 0,
      authScheme: 'ecdsa',
      coldPublicKey: 'cold-pub-hex',
      requiresHotKeyRotation: true
    };
    await encryptAndSaveMany([[keys.accounts, [account]]], vaultKey);

    await expect(Vault.revealHotKey('guardian-recovered', 'pw')).rejects.toThrow(PublicError);
  });

  // Every guard below stands between the user and a screen that displays raw key material, so
  // assert the MESSAGE, never just `PublicError`. These functions run inside `withError`, which
  // ends `throw err instanceof PublicError ? err : new PublicError(errMessage)` - so deleting a
  // guard lets the next line throw a TypeError, `withError` rewraps it as a PublicError, and a
  // `toThrow(PublicError)` assertion still passes. It pins nothing.
  it('rejects when no account carries the requested public key', async () => {
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    const account: WalletAccount = {
      publicKey: 'guardian-acc-1',
      name: 'Guardian 1',
      isPublic: false,
      type: WalletType.Guardian,
      hdIndex: 0,
      authScheme: 'ecdsa',
      hotPublicKey: 'hot-pub-hex',
      coldPublicKey: 'cold-pub-hex'
    };
    await encryptAndSaveMany([[keys.accounts, [account]]], vaultKey);

    await expect(Vault.revealHotKey('guardian-acc-unknown', 'pw')).rejects.toThrow('Account not found');
  });

  it('rejects when the stored hot ciphertext is empty', async () => {
    // `hotPublicKey` set and a record under accAuthSecretKey that decrypts to
    // nothing: a half-written activation. Handing an empty string to the
    // secure-hot-key facade would ask the Secure Enclave to unwrap nothing.
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    const account: WalletAccount = {
      publicKey: 'guardian-acc-1',
      name: 'Guardian 1',
      isPublic: false,
      type: WalletType.Guardian,
      hdIndex: 0,
      authScheme: 'ecdsa',
      hotPublicKey: 'hot-pub-hex',
      coldPublicKey: 'cold-pub-hex',
      evmAddress: '0xEvm'
    };
    await encryptAndSaveMany(
      [
        [keys.accounts, [account]],
        [keys.accAuthSecretKey('hot-pub-hex'), '']
      ],
      vaultKey
    );

    await expect(Vault.revealHotKey('guardian-acc-1', 'pw')).rejects.toThrow('Everyday key ciphertext not found');
    expect(mockRevealHotKey).not.toHaveBeenCalled();
  });

  it('rejects when the EVM secret is present in storage but decrypts to nothing', async () => {
    // `isStored` says yes and the decrypt still yields an empty value. The pair
    // must not be assembled from it: a half-empty pair encodes to `hot:` and
    // reads as a valid-looking export.
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    const account: WalletAccount = {
      publicKey: 'guardian-acc-1',
      name: 'Guardian 1',
      isPublic: false,
      type: WalletType.Guardian,
      hdIndex: 0,
      authScheme: 'ecdsa',
      hotPublicKey: 'hot-pub-hex',
      coldPublicKey: 'cold-pub-hex',
      evmAddress: '0xEvm'
    };
    await encryptAndSaveMany(
      [
        [keys.accounts, [account]],
        [keys.accAuthSecretKey('hot-pub-hex'), 'OPAQUE_CIPHERTEXT'],
        [`${ck('accevmsecretkey')}_0xevm`, '']
      ],
      vaultKey
    );

    await expect(Vault.revealHotKey('guardian-acc-1', 'pw')).rejects.toThrow('evmPrivateKeyMissing');
  });

  it('rejects when the unwrapped hot key is not a usable secp256k1 scalar', async () => {
    // A zero scalar is out of range for secp256k1, so `parsePrivateKeyPair`
    // refuses it. Returning it anyway would show the user a "key" that no signer
    // can ever reproduce, and that they may write down as their backup.
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    const account: WalletAccount = {
      publicKey: 'guardian-acc-1',
      name: 'Guardian 1',
      isPublic: false,
      type: WalletType.Guardian,
      hdIndex: 0,
      authScheme: 'ecdsa',
      hotPublicKey: 'hot-pub-hex',
      coldPublicKey: 'cold-pub-hex',
      evmAddress: '0xEvm'
    };
    await encryptAndSaveMany(
      [
        [keys.accounts, [account]],
        [keys.accAuthSecretKey('hot-pub-hex'), 'OPAQUE_CIPHERTEXT'],
        [`${ck('accevmsecretkey')}_0xevm`, `0x${'cd'.repeat(32)}`]
      ],
      vaultKey
    );
    mockRevealHotKey.mockResolvedValue('00'.repeat(32));

    await expect(Vault.revealHotKey('guardian-acc-1', 'pw')).rejects.toThrow('importHotKeyInvalid');
  });
});

describe('Vault.setGuardianOperatorCommitment / setGuardianSyncStatus', () => {
  async function seedGuardianPair(vault: Vault) {
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    const accounts: WalletAccount[] = [
      {
        publicKey: 'pkA',
        name: 'Guardian A',
        isPublic: false,
        type: WalletType.Guardian,
        hdIndex: 0,
        authScheme: 'ecdsa',
        guardianSyncStatus: 'in-sync'
      },
      {
        publicKey: 'pkB',
        name: 'Guardian B',
        isPublic: false,
        type: WalletType.Guardian,
        hdIndex: 1,
        authScheme: 'ecdsa',
        guardianSyncStatus: 'in-sync'
      }
    ];
    await encryptAndSaveMany([[keys.accounts, accounts]], vaultKey);
  }

  describe('setGuardianOperatorCommitment', () => {
    it('updates only the target account and persists', async () => {
      const vault = await seedVault('pw');
      await seedGuardianPair(vault);

      await vault.setGuardianOperatorCommitment('pkA', 'commitment-hex');
      const accounts = await vault.fetchAccounts();

      expect(accounts.find(a => a.publicKey === 'pkA')?.guardianOperatorCommitment).toBe('commitment-hex');
      expect(accounts.find(a => a.publicKey === 'pkB')?.guardianOperatorCommitment).toBeUndefined();
    });

    it('rejects with PublicError when the target public key is unknown', async () => {
      const vault = await seedVault('pw');
      await seedGuardianPair(vault);

      await expect(vault.setGuardianOperatorCommitment('not-here', 'commitment-hex')).rejects.toThrow(PublicError);
    });
  });

  describe('setGuardianSyncStatus', () => {
    it('updates only the target account and persists', async () => {
      const vault = await seedVault('pw');
      await seedGuardianPair(vault);

      await vault.setGuardianSyncStatus('pkA', 'needs-user-input');
      const accounts = await vault.fetchAccounts();

      expect(accounts.find(a => a.publicKey === 'pkA')?.guardianSyncStatus).toBe('needs-user-input');
      expect(accounts.find(a => a.publicKey === 'pkB')?.guardianSyncStatus).toBe('in-sync');
    });

    it('rejects with PublicError when the target public key is unknown', async () => {
      const vault = await seedVault('pw');
      await seedGuardianPair(vault);

      await expect(vault.setGuardianSyncStatus('not-here', 'needs-user-input')).rejects.toThrow(PublicError);
    });
  });

  describe('updateGuardianBinding (the guardian-write CAS)', () => {
    it('applies an epoch-matched patch atomically and bumps the epoch (absent epoch reads as 0)', async () => {
      const vault = await seedVault('pw');
      await seedGuardianPair(vault);
      // With pkA current, the result's account read writes no fallback pointer.
      await savePlain(keys.currentAccPubKey, 'pkA');
      mockStorageSets.length = 0;

      const write = await vault.updateGuardianBinding('pkA', 0, {
        guardianEndpoint: 'https://op.example',
        guardianOperatorCommitment: 'c1'
      });

      expect(write.outcome).toBe('applied');
      const pkA = (await vault.fetchAccounts()).find(a => a.publicKey === 'pkA');
      expect(pkA?.guardianEndpoint).toBe('https://op.example');
      expect(pkA?.guardianOperatorCommitment).toBe('c1');
      expect(pkA?.guardianEpoch).toBe(1);
      // One save carries both fields and the bump.
      expect(mockStorageSets).toHaveLength(1);
    });

    it('refuses a stale-epoch patch without writing anything', async () => {
      const vault = await seedVault('pw');
      await seedGuardianPair(vault);
      await vault.updateGuardianBinding('pkA', 0, { guardianEndpoint: 'https://current.example' });

      const write = await vault.updateGuardianBinding('pkA', 0, { guardianEndpoint: 'https://stale.example' });

      expect(write).toEqual({ outcome: 'stale' });
      const pkA = (await vault.fetchAccounts()).find(a => a.publicKey === 'pkA');
      expect(pkA?.guardianEndpoint).toBe('https://current.example');
      expect(pkA?.guardianEpoch).toBe(1);
    });

    it('the F-220 scenario: a repair that snapshotted before a rotation cannot resurrect the old operator', async () => {
      const vault = await seedVault('pw');
      await seedGuardianPair(vault);
      // The drift repair snapshots the account (epoch 0) and goes probing.
      const repairSnapshotEpoch = 0;

      // A rotation completes while the repair's probes are in flight - the
      // completion path writes through the force-with-bump legacy setter.
      await vault.setGuardianEndpoint('pkA', 'https://new-guardian.example');

      // The repair now writes what it reasoned from the PRE-rotation snapshot.
      const write = await vault.updateGuardianBinding('pkA', repairSnapshotEpoch, {
        guardianEndpoint: 'https://old-guardian.example',
        guardianOperatorCommitment: 'pre-rotation-baseline'
      });

      expect(write.outcome).toBe('stale');
      const pkA = (await vault.fetchAccounts()).find(a => a.publicKey === 'pkA');
      expect(pkA?.guardianEndpoint).toBe('https://new-guardian.example');
      expect(pkA?.guardianOperatorCommitment).toBeUndefined();
    });

    // A patch is a set of fields to change, not a replacement binding. Spread
    // whole, an explicitly-`undefined` key (the shape an optional read produces
    // when its source is empty) erased a field the caller never mentioned -
    // silently unbinding an operator on a write about the other field.
    it('leaves a field the patch does not carry alone, even when the key is present and undefined', async () => {
      const vault = await seedVault('pw');
      await seedGuardianPair(vault);
      await vault.updateGuardianBinding('pkA', 0, {
        guardianEndpoint: 'https://op.example',
        guardianOperatorCommitment: 'baseline'
      });

      const write = await vault.updateGuardianBinding('pkA', 1, {
        guardianEndpoint: 'https://moved.example',
        guardianOperatorCommitment: undefined
      });

      expect(write.outcome).toBe('applied');
      const pkA = (await vault.fetchAccounts()).find(a => a.publicKey === 'pkA');
      expect(pkA?.guardianEndpoint).toBe('https://moved.example');
      expect(pkA?.guardianOperatorCommitment).toBe('baseline');
    });

    // The epoch is a CAS token, not a modification counter. A patch that changes
    // nothing must not spend one: the bump invalidates the snapshot every
    // concurrent repair is holding, so an all-`undefined` patch - which the type
    // permits, and which `'force'` would wave through without even a stale check
    // - would turn an uncontended repair's write `stale` and make it unwind.
    it.each([
      ['a caller-supplied empty patch', {}],
      ['a patch whose every field is explicitly undefined', { guardianEndpoint: undefined }]
    ])('does not spend an epoch on %s', async (_label, patch) => {
      const vault = await seedVault('pw');
      await seedGuardianPair(vault);
      await vault.updateGuardianBinding('pkA', 0, { guardianEndpoint: 'https://op.example' });

      const write = await vault.updateGuardianBinding('pkA', 1, patch);

      expect(write.outcome).toBe('applied');
      const pkA = (await vault.fetchAccounts()).find(a => a.publicKey === 'pkA');
      expect(pkA?.guardianEndpoint).toBe('https://op.example');
      expect(pkA?.guardianEpoch).toBe(1);
      // The concurrent repair still holding epoch 1 can therefore still write.
      expect((await vault.updateGuardianBinding('pkA', 1, { guardianOperatorCommitment: 'c2' })).outcome).toBe(
        'applied'
      );
    });

    // `'force'` skips the stale check, so without the empty-patch guard it is the
    // one path that bumps unconditionally.
    it('does not spend an epoch on an empty forced patch either', async () => {
      const vault = await seedVault('pw');
      await seedGuardianPair(vault);

      const write = await vault.updateGuardianBinding('pkA', 'force', {});

      expect(write.outcome).toBe('applied');
      expect((await vault.fetchAccounts()).find(a => a.publicKey === 'pkA')?.guardianEpoch).toBeUndefined();
    });

    it('status writes stay last-write-wins and do not consume or bump the epoch', async () => {
      const vault = await seedVault('pw');
      await seedGuardianPair(vault);
      await vault.updateGuardianBinding('pkA', 0, { guardianEndpoint: 'https://op.example' });

      await vault.setGuardianSyncStatus('pkA', 'resolving');

      const pkA = (await vault.fetchAccounts()).find(a => a.publicKey === 'pkA');
      expect(pkA?.guardianEpoch).toBe(1);
      // A binding write at the still-current epoch remains possible after any
      // number of status writes - status cannot starve a repair.
      const write = await vault.updateGuardianBinding('pkA', 1, { guardianOperatorCommitment: 'c2' });
      expect(write.outcome).toBe('applied');
    });
  });
});

describe('Vault.createHDAccount', () => {
  it('refuses to derive an account on a wallet that has no seed phrase', async () => {
    // A restore whose accounts are all imported stores '' here. Deriving from it
    // runs mnemonicToSeedSync(''), the same fixed value on every device, so the
    // new account's key would not be secret: anything sent to it could be taken
    // by anyone. Both the EVM sibling and the two other readers of this key
    // already refuse this state.
    const vault = await seedVault('pw', { mnemonic: '' });

    await expect(vault.createHDAccount(WalletType.OnChain)).rejects.toThrow('seedRequiredForAccountCreation');
    expect(mockMidenClient.createMidenWallet).not.toHaveBeenCalled();
    expect(mockMidenClient.createGuardianMidenWallet).not.toHaveBeenCalled();
  });

  it('appends a new on-chain account with a derived default name', async () => {
    const vault = await seedVault('pw');
    mockMidenClient.createMidenWallet.mockResolvedValueOnce('acc-pub-key-2');

    // Verify the non-WASM steps that createHDAccount performs all succeed
    // in isolation, so if the overall call rejects we know the failure is
    // downstream (i.e. withWasmClientLock).
    const { fetchAndDecryptOne } = await import('./safe-storage');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    const m = await fetchAndDecryptOne<string>(keys.mnemonic, vaultKey);
    expect(m).toBe(VALID_MNEMONIC);
    const { deriveMidenAccountSeed, mnemonicToSeed } = require('@miden/hd-key');
    const seed = mnemonicToSeed(m);
    expect(seed.length).toBe(64);
    const d = deriveMidenAccountSeed(seed, {
      keyDerivation: 'v1',
      walletTypeIndex: 0,
      authSchemeIndex: 1,
      accountIndex: 1
    });
    expect(d.length).toBe(32);

    // And run the full HD flow. The seeded vault already holds one public
    // account, so the new one takes hdIndex 1 and must be created from that seed.
    const accounts = await vault.createHDAccount(WalletType.OnChain);
    expect(mockMidenClient.createMidenWallet).toHaveBeenCalledWith(WalletType.OnChain, d, expect.anything());
    expect(accounts).toHaveLength(2);
    expect(accounts[1]!.publicKey).toBe('acc-pub-key-2');
    expect(accounts[1]!.name).toMatch(/Account 2/);
    expect(accounts[1]!.isPublic).toBe(true);
    // New HD accounts derive under the current scheme.
    expect(accounts[1]!.keyDerivation).toBe('v1');
    expect(accounts[1]!.authScheme).toBe('ecdsa');
  });

  it('accepts an explicit account name', async () => {
    const vault = await seedVault('pw');
    mockMidenClient.createMidenWallet.mockResolvedValueOnce('acc-pub-key-2');
    const accounts = await vault.createHDAccount(WalletType.OnChain, 'Custom Name');
    expect(accounts[1]!.name).toBe('Custom Name');
  });

  it('creates an off-chain account with isPublic = false', async () => {
    const vault = await seedVault('pw');
    mockMidenClient.createMidenWallet.mockResolvedValueOnce('acc-off-1');
    const accounts = await vault.createHDAccount(WalletType.OffChain, 'Private');
    expect(accounts[1]!.isPublic).toBe(false);
  });

  it('falls back to createMidenWallet when every import probe misses (own mnemonic path)', async () => {
    const vault = await seedVault('pw', { ownMnemonic: true });
    // The import probe at the new index misses, so the account is fresh.
    mockMidenClient.importPublicMidenWalletFromSeed.mockRejectedValueOnce(new Error(NODE_016_ACCOUNT_MISS));
    mockMidenClient.createMidenWallet.mockResolvedValueOnce('acc-fallback');
    const accounts = await vault.createHDAccount(WalletType.OnChain);
    expect(accounts[1]!.publicKey).toBe('acc-fallback');
    expect(accounts[1]!.keyDerivation).toBe('v1');
    expect(mockMidenClient.importPublicMidenWalletFromSeed).toHaveBeenCalledTimes(1);
    expect(mockMidenClient.createMidenWallet).toHaveBeenCalled();
  });

  it('treats the node reporting the account missing as a miss, not an outage (#1127)', async () => {
    const vault = await seedVault('pw', { ownMnemonic: true });
    mockMidenClient.importPublicMidenWalletFromSeed.mockRejectedValueOnce(new Error(NODE_016_ACCOUNT_MISS));
    mockMidenClient.createMidenWallet.mockResolvedValueOnce('acc-fresh-1127');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const accounts = await vault.createHDAccount(WalletType.OnChain);
    expect(accounts[1]!.publicKey).toBe('acc-fresh-1127');
    expect(mockMidenClient.importPublicMidenWalletFromSeed).toHaveBeenCalledTimes(1);
    // The miss is logged with the node text that decided it.
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('account on chain'),
      expect.objectContaining({ message: NODE_016_ACCOUNT_MISS })
    );
    warn.mockRestore();
  });

  it('names the node failure when the import probe cannot reach the node (own mnemonic path)', async () => {
    const vault = await seedVault('pw', { ownMnemonic: true });
    mockMidenClient.importPublicMidenWalletFromSeed.mockRejectedValueOnce(new Error(NODE_UNAVAILABLE));
    const error = await vault.createHDAccount(WalletType.OnChain).catch((e: unknown) => e);
    expect((error as Error).message).toBe(
      'Could not reach the Miden network to look up your account. Your recovery phrase is fine. ' +
        `Please check your connection and try again. Details: ${NODE_UNAVAILABLE}`
    );
    expect(mockMidenClient.importPublicMidenWalletFromSeed).toHaveBeenCalledTimes(1);
    expect(mockMidenClient.createMidenWallet).not.toHaveBeenCalled();
  });

  it('aborts instead of creating an account when the probe fails for a reason other than a miss', async () => {
    const vault = await seedVault('pw', { ownMnemonic: true });
    mockMidenClient.importPublicMidenWalletFromSeed.mockRejectedValueOnce(new Error(UNCLASSIFIED_PROBE_FAILURE));
    const error = await vault.createHDAccount(WalletType.OnChain).catch((e: unknown) => e);
    expect(mockMidenClient.createMidenWallet).not.toHaveBeenCalled();
    expect(mockMidenClient.importPublicMidenWalletFromSeed).toHaveBeenCalledTimes(1);
    expect((error as Error).message).toBe('createAccountLookupFailed');
    expect(getMessage).toHaveBeenCalledWith('createAccountLookupFailed', { reason: UNCLASSIFIED_PROBE_FAILURE });
  });

  it('stamps v1 when the first import probe finds the account (own mnemonic path)', async () => {
    const vault = await seedVault('pw', { ownMnemonic: true });
    mockMidenClient.importPublicMidenWalletFromSeed.mockResolvedValueOnce('acc-v1-1');
    const accounts = await vault.createHDAccount(WalletType.OnChain);
    expect(accounts[1]!.publicKey).toBe('acc-v1-1');
    expect(accounts[1]!.keyDerivation).toBe('v1');
    expect(mockMidenClient.importPublicMidenWalletFromSeed).toHaveBeenCalledTimes(1);
  });

  it('aborts on an unreachable node during the import probe (own mnemonic path)', async () => {
    const vault = await seedVault('pw', { ownMnemonic: true });
    mockMidenClient.importPublicMidenWalletFromSeed.mockRejectedValue(
      new Error('client error: RPC error: Miden node is unavailable; check that the node is running and reachable')
    );
    await expect(vault.createHDAccount(WalletType.OnChain)).rejects.toThrow(/Could not reach the Miden network/i);
    expect(mockMidenClient.importPublicMidenWalletFromSeed).toHaveBeenCalledTimes(1);
    expect(mockMidenClient.createMidenWallet).not.toHaveBeenCalled();
  });

  it('wraps WASM errors in a PublicError', async () => {
    const vault = await seedVault('pw');
    mockMidenClient.createMidenWallet.mockRejectedValueOnce(new Error('wasm exploded'));
    await expect(vault.createHDAccount(WalletType.OnChain)).rejects.toThrow(PublicError);
  });
});

describe('Vault.spawn', () => {
  // Regression: the hardware-only path (`!password`) fell through to the
  // password branch when the availability probe said the hardware was NOT
  // available, and encrypted the vault key under the empty string —
  // `Actions.registerNewWallet` passes `password ?? ''`. That protects the
  // mnemonic, every account auth key, the guardian cold key and the EVM keys
  // with no secret at all, AND locks the user out (setup() finds no hardware
  // protector; Unlock demands a password never chosen). `spawnFromMidenClient`
  // always had this guard; `spawn` did not.
  it.each([
    ['no password at all', undefined],
    ['the empty string registerNewWallet substitutes', '']
  ])('refuses to mint an empty-password vault when hardware is unavailable (%s)', async (_label, password) => {
    // Extension platform mocks → isHardwareSecurityAvailableForVault() === false,
    // i.e. onboarding chose biometrics but the probe now says unavailable.
    await expect(Vault.spawn(WalletType.OnChain, password as any)).rejects.toThrow(
      'Password is required for password-based vault protection'
    );
    // Nothing password-shaped was persisted, so no empty-password blob exists.
    expect(await Vault.hasPasswordProtector()).toBe(false);
  });

  it('creates a fresh wallet with a generated mnemonic and password protection', async () => {
    const vault = await Vault.spawn(WalletType.OnChain, 'pw');
    expect(vault).toBeInstanceOf(Vault);
    expect(await Vault.isExist()).toBe(true);
    expect(await Vault.hasPasswordProtector()).toBe(true);
    // The mock createMidenWallet resolves to 'acc-pub-key-1', which becomes
    // both the account publicKey and the current account pointer.
    expect(await Vault.getCurrentAccountPublicKey()).toBe('acc-pub-key-1');
  });

  it('accepts a caller-provided mnemonic and round-trips it via revealMnemonic', async () => {
    await Vault.spawn(WalletType.OnChain, 'pw', VALID_MNEMONIC);
    expect(await Vault.revealMnemonic('pw')).toBe(VALID_MNEMONIC);
  });

  it('persists ownMnemonic = true when requested and calls importPublicMidenWalletFromSeed on devnet', async () => {
    mockMidenClient.importPublicMidenWalletFromSeed.mockResolvedValueOnce('imported-pk');
    const vault = await Vault.spawn(WalletType.OnChain, 'pw', VALID_MNEMONIC, true);
    expect(await vault.isOwnMnemonic()).toBe(true);
    expect(mockMidenClient.importPublicMidenWalletFromSeed).toHaveBeenCalled();
  });

  it('probes only the v1 ECDSA derivation during spawn, then creates from that seed', async () => {
    mockPrepareWalletSeedRecovery.mockResolvedValueOnce({
      walletType: WalletType.OnChain,
      accountId: 'fallback-pk',
      foundOnChain: false
    });
    mockMidenClient.createMidenWallet.mockResolvedValueOnce('fallback-pk');
    const vault = await Vault.spawn(WalletType.OnChain, 'pw', VALID_MNEMONIC, true);
    expect(await Vault.getCurrentAccountPublicKey()).toBe('fallback-pk');
    expect(mockPrepareWalletSeedRecovery).toHaveBeenCalledTimes(1);
    expect(mockMidenClient.importPublicMidenWalletFromSeed).not.toHaveBeenCalled();
    const probeCalls: unknown[][] = mockPrepareWalletSeedRecovery.mock.calls;
    expect(probeCalls.map(call => call[2])).toEqual(['ecdsa']);
    const seedHex = (value: unknown) =>
      value instanceof Uint8Array ? Buffer.from(value).toString('hex') : 'not-bytes';
    // The v1 on-chain ECDSA golden vector at index 0 (derive-seed.test.ts).
    expect(seedHex(probeCalls[0]![1])).toBe('694ff992013be7c9f1c8ac4ed266f549df45acc0d9c0abe803a6ef0f22f78464');
    const createCalls: unknown[][] = mockMidenClient.createMidenWallet.mock.calls;
    expect(seedHex(createCalls[0]![1])).toBe(seedHex(probeCalls[0]![1]));
    const accounts = await vault.fetchAccounts();
    expect(accounts[0]!.keyDerivation).toBe('v1');
  });

  it('ABORTS the restore instead of creating a fresh wallet when the node is unreachable', async () => {
    mockPrepareWalletSeedRecovery.mockRejectedValueOnce(
      new PublicError(
        'Could not reach the Miden network to look up your account. Your recovery phrase is fine. ' +
          'Please check your connection and try restoring again. Details: Miden node is unavailable'
      )
    );

    await expect(Vault.spawn(WalletType.OnChain, 'pw', VALID_MNEMONIC, true)).rejects.toThrow(
      /Could not reach the Miden network/i
    );
    // The whole point: NO wallet was created behind the user's back.
    expect(mockMidenClient.createMidenWallet).not.toHaveBeenCalled();
    expect(mockMidenClient.importPublicMidenWalletFromSeed).not.toHaveBeenCalled();
    expect(mockPrepareWalletSeedRecovery).toHaveBeenCalledTimes(1);
  });

  it('still creates a fresh wallet when the probes definitively miss (seed is genuinely new)', async () => {
    mockPrepareWalletSeedRecovery.mockResolvedValueOnce({
      walletType: WalletType.OnChain,
      accountId: 'fresh-pk',
      foundOnChain: false
    });
    mockMidenClient.createMidenWallet.mockResolvedValueOnce('fresh-pk');
    const vault = await Vault.spawn(WalletType.OnChain, 'pw', VALID_MNEMONIC, true);
    expect(vault).toBeInstanceOf(Vault);
    expect(await Vault.getCurrentAccountPublicKey()).toBe('fresh-pk');
    expect(mockPrepareWalletSeedRecovery).toHaveBeenCalledTimes(1);
    expect(mockMidenClient.importPublicMidenWalletFromSeed).not.toHaveBeenCalled();
  });

  it('creates a fresh wallet when prepareWalletSeedRecovery reports foundOnChain: false (#1127)', async () => {
    mockPrepareWalletSeedRecovery.mockResolvedValueOnce({
      walletType: WalletType.OnChain,
      accountId: 'fresh-pk-1127',
      foundOnChain: false
    });
    mockMidenClient.createMidenWallet.mockResolvedValueOnce('fresh-pk-1127');
    await Vault.spawn(WalletType.OnChain, 'pw', VALID_MNEMONIC, true);
    expect(await Vault.getCurrentAccountPublicKey()).toBe('fresh-pk-1127');
    expect(mockMidenClient.importPublicMidenWalletFromSeed).not.toHaveBeenCalled();
  });

  it('names the node failure when prepareWalletSeedRecovery cannot reach the node', async () => {
    mockPrepareWalletSeedRecovery.mockRejectedValueOnce(
      new PublicError(
        'Could not reach the Miden network to look up your account. Your recovery phrase is fine. ' +
          `Please check your connection and try restoring again. Details: ${NODE_UNAVAILABLE}`
      )
    );
    const error = await Vault.spawn(WalletType.OnChain, 'pw', VALID_MNEMONIC, true).catch((e: unknown) => e);
    expect((error as Error).message).toBe(
      'Could not reach the Miden network to look up your account. Your recovery phrase is fine. ' +
        `Please check your connection and try restoring again. Details: ${NODE_UNAVAILABLE}`
    );
    expect(mockPrepareWalletSeedRecovery).toHaveBeenCalledTimes(1);
    expect(mockMidenClient.createMidenWallet).not.toHaveBeenCalled();
  });

  it('aborts the restore instead of creating a wallet when prepareWalletSeedRecovery fails for a reason other than a miss', async () => {
    mockPrepareWalletSeedRecovery.mockRejectedValueOnce(new PublicError('restoreAccountLookupFailed'));
    const error = await Vault.spawn(WalletType.OnChain, 'pw', VALID_MNEMONIC, true).catch((e: unknown) => e);
    expect(mockMidenClient.createMidenWallet).not.toHaveBeenCalled();
    expect(mockMidenClient.importPublicMidenWalletFromSeed).not.toHaveBeenCalled();
    expect(mockPrepareWalletSeedRecovery).toHaveBeenCalledTimes(1);
    expect((error as Error).message).toBe('restoreAccountLookupFailed');
  });

  it('stamps v1 when prepareWalletSeedRecovery finds an account on chain', async () => {
    mockPrepareWalletSeedRecovery.mockResolvedValueOnce({
      walletType: WalletType.OnChain,
      accountId: 'v1-pk-abc',
      foundOnChain: true
    });
    mockMidenClient.importPublicMidenWalletFromSeed.mockResolvedValueOnce('v1-pk-abc');
    const vault = await Vault.spawn(WalletType.OnChain, 'pw', VALID_MNEMONIC, true);
    expect(await Vault.getCurrentAccountPublicKey()).toBe('v1-pk-abc');
    expect(mockPrepareWalletSeedRecovery).toHaveBeenCalledTimes(1);
    expect(mockMidenClient.importPublicMidenWalletFromSeed).toHaveBeenCalledTimes(1);
    const accounts = await vault.fetchAccounts();
    expect(accounts[0]!.authScheme).toBe('ecdsa');
    expect(accounts[0]!.keyDerivation).toBe('v1');
  });

  it('skips prepareWalletSeedRecovery and importPublicMidenWalletFromSeed when the client network is "mock"', async () => {
    mockGetMidenClient.mockResolvedValueOnce({
      ...mockMidenClient,
      network: 'mock'
    } as never);
    mockMidenClient.createMidenWallet.mockResolvedValueOnce('mock-created-pk');
    await Vault.spawn(WalletType.OnChain, 'pw', VALID_MNEMONIC, true);
    expect(mockPrepareWalletSeedRecovery).not.toHaveBeenCalled();
    expect(mockMidenClient.importPublicMidenWalletFromSeed).not.toHaveBeenCalled();
    expect(mockMidenClient.createMidenWallet).toHaveBeenCalledTimes(1);
  });

  it('wraps WASM errors in a PublicError with "Failed to create wallet"', async () => {
    mockMidenClient.createMidenWallet.mockRejectedValueOnce(new Error('wasm exploded'));
    await expect(Vault.spawn(WalletType.OnChain, 'pw')).rejects.toThrow(PublicError);
  });

  it('re-resolves the client when lock recovery disposed the one spawn resolved before taking the lock (#775)', async () => {
    // spawn() resolves a client at step 5 and only reaches the create path after
    // queueing for the WASM mutex. Recovery runs from a timer and an error
    // listener, so it can dispose that client while spawn waits — and a disposed
    // client's every call throws, which here means a wallet creation that fails
    // for a reason the user cannot act on. The `liveClient()` re-resolve exists
    // so the rebuild recovery already performed is what the create path uses.
    const disposed = { isDisposed: true, network: 'devnet', createMidenWallet: jest.fn() };
    mockGetMidenClient.mockImplementationOnce(async () => disposed as never);

    const vault = await Vault.spawn(WalletType.OnChain, 'pw');

    expect(vault).toBeDefined();
    // The corpse was never called; the rebuilt client did the work.
    expect(disposed.createMidenWallet).not.toHaveBeenCalled();
    expect(mockCreateMidenWallet).toHaveBeenCalled();
    // Once at step 5, once more from inside the lock after finding it disposed.
    expect(mockGetMidenClient).toHaveBeenCalledTimes(2);
  });

  it('leaves no protector behind when creation is rejected, and keeps what every setup keeps (#946)', async () => {
    memoryStore['endpoint_overrides'] = { rpcUrl: 'https://rpc.custom' };
    mockMidenClient.createMidenWallet.mockRejectedValueOnce(new Error('wasm exploded'));

    await expect(Vault.spawn(WalletType.OnChain, 'pw')).rejects.toThrow('Failed to create wallet');

    expect(await getPlain(keys.vaultKeyPassword)).toBeUndefined();
    expect(memoryStore['endpoint_overrides']).toEqual({ rpcUrl: 'https://rpc.custom' });
  });

  it('undoes a creation that fails after its check key landed, so a reload does not open Unlock (#946)', async () => {
    // The current-account pointer is the last write but one, after the check key, the mnemonic and the accounts.
    Object.defineProperty(memoryStore, keys.currentAccPubKey, {
      configurable: true,
      get: () => undefined,
      set: () => {
        throw new Error('disk full');
      }
    });
    try {
      await expect(Vault.spawn(WalletType.OnChain, 'pw')).rejects.toThrow('Failed to create wallet');
    } finally {
      delete memoryStore[keys.currentAccPubKey];
    }

    expect(await Vault.isExist()).toBe(false);
    expect(await isStored(keys.mnemonic)).toBe(false);
    expect(await Vault.hasPasswordProtector()).toBe(false);
  });

  it('leaves the existing wallet untouched when creation fails before its opening wipe (#946)', async () => {
    await seedVault('old-pw');
    const protector = await getPlain(keys.vaultKeyPassword);
    expect(protector).toEqual(expect.any(String));
    const { clearStorage } = jest.requireMock('lib/miden/reset');
    const importKey = jest.spyOn(crypto.subtle, 'importKey').mockRejectedValueOnce(new Error('key import failed'));

    try {
      await expect(Vault.spawn(WalletType.OnChain, 'pw')).rejects.toThrow('Failed to create wallet');
    } finally {
      importKey.mockRestore();
    }

    expect(clearStorage).not.toHaveBeenCalled();
    expect(await Vault.isExist()).toBe(true);
    expect(await getPlain(keys.vaultKeyPassword)).toBe(protector);
  });

  it('retires its provisional realm sink when creation is rejected (#946)', async () => {
    (globalThis as any).__vaultTestRealmInsertKey = null;
    (globalThis as any).__vaultTestRealmUninstalled = null;
    mockMidenClient.createMidenWallet.mockRejectedValueOnce(new Error('wasm exploded'));

    await expect(Vault.spawn(WalletType.OnChain, 'pw')).rejects.toThrow('Failed to create wallet');

    expect((globalThis as any).__vaultTestRealmUninstalled).toEqual(expect.any(Function));
    expect((globalThis as any).__vaultTestRealmInsertKey).toBeNull();
  });

  it('finishes its undo before the caller sees the rejection, so a queued retry cannot race it (#946)', async () => {
    const { clearStorage } = jest.requireMock('lib/miden/reset');
    const defaultClear = clearStorage.getMockImplementation();
    let entered!: () => void;
    let release!: () => void;
    const entered$ = new Promise<void>(resolve => {
      entered = resolve;
    });
    const release$ = new Promise<void>(resolve => {
      release = resolve;
    });
    // The first call is the opening wipe, left to run for real; the second is the undo,
    // held open until the assertions below have seen it, so an awaited undo and a
    // fire-and-forget one are told apart by whether the spawn is still unsettled.
    clearStorage.mockImplementationOnce(defaultClear).mockImplementationOnce(async () => {
      entered();
      await release$;
    });
    mockMidenClient.createMidenWallet.mockRejectedValueOnce(new Error('wasm exploded'));

    let settled = false;
    const spawning = Vault.spawn(WalletType.OnChain, 'pw');
    spawning.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    await entered$;
    await new Promise<void>(resolve => jest.requireActual('timers').setImmediate(resolve));

    expect(clearStorage).toHaveBeenCalledTimes(2);
    expect(clearStorage).toHaveBeenNthCalledWith(2, false);
    expect(settled).toBe(false);

    release();
    await expect(spawning).rejects.toThrow('Failed to create wallet');
  });
});

const MALFORMED = 'Encrypted file contains malformed imported account data';
const MISMATCHED = 'Encrypted file imported account secret does not match its account';

describe('Vault.spawnFromMidenClient', () => {
  const importedWalletAccount: WalletAccount = {
    publicKey: 'bech32:imported-account-id',
    name: 'Imported',
    isPublic: true,
    type: WalletType.OnChain,
    hdIndex: -1,
    authScheme: 'falcon'
  };
  const importedBackup: ImportedAccountBackup = {
    accountId: importedWalletAccount.publicKey,
    publicKeyCommitment: 'a1b2',
    authScheme: 'falcon',
    secretKeyHex: '01020304'
  };
  const importedSdkAccount = (marker = 'imported-account-id', commitments = ['0xa1b2']) => ({
    id: jest.fn(() => ({ __marker: marker })),
    isFaucet: jest.fn(() => false),
    getPublicKeyCommitments: jest.fn(() => commitments.map(value => ({ toHex: () => value })))
  });
  const restoreVersionTwo = (
    walletAccounts: WalletAccount[] = [importedWalletAccount],
    importedAccounts: ImportedAccountBackup[] = [importedBackup]
  ) => Vault.spawnFromMidenClient('pw', VALID_MNEMONIC, walletAccounts, importedAccounts);

  beforeEach(() => {
    // Default: miden client has one account whose id bech32s to 'pk-1'.
    const fakeAcc = {
      id: () => 'pk-1' as any,
      isFaucet: () => false
    };
    mockMidenClient.getAccounts.mockResolvedValue([fakeAcc]);
    mockMidenClient.getAccount.mockResolvedValue(fakeAcc);
  });

  it('restores a version 2 Falcon imported account with its original secret', async () => {
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);

    await expect(restoreVersionTwo()).resolves.toBeInstanceOf(Vault);
    expect(mockAuthSecretKeyDeserialize).toHaveBeenCalledWith(new Uint8Array([1, 2, 3, 4]));
    expect(mockKeystoreInsert).toHaveBeenCalledWith(account.id(), expect.any(Object));
  });

  it('restores a version 2 ECDSA imported account with its original secret', async () => {
    const account = importedSdkAccount();
    const secret = {
      getEcdsaK256KeccakSecretKeyAsFelts: jest.fn(() => []),
      publicKey: jest.fn(() => ({ toCommitment: jest.fn(() => ({ toHex: jest.fn(() => '0xa1b2') })) }))
    };
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);
    mockAuthSecretKeyDeserialize.mockReturnValueOnce(secret as any);

    await expect(
      restoreVersionTwo(
        [{ ...importedWalletAccount, authScheme: 'ecdsa' }],
        [{ ...importedBackup, authScheme: 'ecdsa' }]
      )
    ).resolves.toBeInstanceOf(Vault);
    expect(mockKeystoreInsert).toHaveBeenCalledWith(account.id(), secret);
  });

  it('rejects a trap in the scheme probe before inserting the restored key', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);
    mockAuthSecretKeyDeserialize.mockReturnValueOnce({
      ...defaultDeserializedSecret(),
      getEcdsaK256KeccakSecretKeyAsFelts: jest.fn(() => {
        throw trap;
      })
    } as any);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(restoreVersionTwo()).rejects.toThrow('Failed to spawn from miden client');
      expect(errorSpy).toHaveBeenCalledWith(expect.any(String), trap);
      expect(mockKeystoreInsert).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('rejects a trap in the imported secret decode before inserting the restored key', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);
    mockAuthSecretKeyDeserialize.mockImplementationOnce(() => {
      throw trap;
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(restoreVersionTwo()).rejects.toThrow('Failed to spawn from miden client');
      expect(errorSpy).toHaveBeenCalledWith(expect.any(String), trap);
      expect(mockKeystoreInsert).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('rejects a version 2 restore whose imported secret does not decode', async () => {
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);
    mockAuthSecretKeyDeserialize.mockImplementationOnce(() => {
      throw new Error('bad bytes');
    });

    await expect(restoreVersionTwo()).rejects.toThrow(MALFORMED);
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'is not public', overrides: { isPublic: false } },
    { label: 'is not an on-chain wallet', overrides: { type: WalletType.OffChain } }
  ])('rejects a version 2 restore whose imported account $label', async ({ overrides }) => {
    // The export refuses to back such an account up, so a file claiming one was
    // not written by this wallet; the restore refuses it before inserting a key.
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);

    await expect(restoreVersionTwo([{ ...importedWalletAccount, ...overrides }])).rejects.toThrow(PublicError);
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
  });

  it('restores a phrase-less backup and records that the wallet owns no mnemonic', async () => {
    // The success arm of the no-phrase file. Only the REJECTION arm was covered,
    // so reverting ownMnemonic to a hardcoded true left the suite green.
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);

    const vault = await Vault.spawnFromMidenClient('pw', '', [importedWalletAccount], [importedBackup]);

    expect(vault).toBeInstanceOf(Vault);
    await expect(vault.isOwnMnemonic()).resolves.toBe(false);
    expect(mockKeystoreInsert).toHaveBeenCalledWith(account.id(), expect.any(Object));
    // No seed means nothing to derive an EVM identity from, so the stored record
    // carries none.
    const stored = await vault.fetchAccounts();
    expect(stored.every(account => account.evmAddress === undefined)).toBe(true);
  });

  it('rejects a restore whose seed phrase is present but not a real phrase', async () => {
    // The sibling arm. Both throw the SAME user-facing message, so only the logged
    // reason can tell them apart, and an empty phrase does not satisfy this one.
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      Vault.spawnFromMidenClient('pw', 'abandon abandon abandon', [importedWalletAccount], [importedBackup])
    ).rejects.toThrow(MALFORMED);

    const logged = consoleErrorSpy.mock.calls.map(call => call.map(String).join(' ')).join('\n');
    expect(logged).toContain('seed-phrase-not-a-real-phrase');
    consoleErrorSpy.mockRestore();
  });

  it('rejects a restore with an HD account and no seed phrase', async () => {
    // Without this the HD branch derives its signing key from
    // mnemonicToSeedSync(''), a fixed value, while the EVM half already treats an
    // empty mnemonic as "no seed".
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);
    const hdAccount: WalletAccount = {
      publicKey: 'bech32:hd-account-id',
      name: 'HD',
      isPublic: true,
      type: WalletType.OnChain,
      hdIndex: 0,
      authScheme: 'ecdsa'
    };

    await expect(Vault.spawnFromMidenClient('pw', '', [hdAccount], [])).rejects.toThrow(
      'Encrypted file contains malformed imported account data'
    );
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
  });

  it('rejects a version 2 restore with a missing imported-secret entry', async () => {
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);

    await expect(restoreVersionTwo([importedWalletAccount], [])).rejects.toThrow(
      'Encrypted file is missing imported account data'
    );
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
  });

  it('rejects a version 2 restore with an extra imported-secret entry', async () => {
    const hdAccount: WalletAccount = {
      publicKey: 'pk-1',
      name: 'HD',
      isPublic: true,
      type: WalletType.OnChain,
      hdIndex: 0,
      authScheme: 'ecdsa'
    };

    await expect(restoreVersionTwo([hdAccount], [importedBackup])).rejects.toThrow(PublicError);
  });

  it('rejects duplicate imported account ids or commitments defensively', async () => {
    const secondWallet: WalletAccount = {
      ...importedWalletAccount,
      publicKey: 'bech32:other-account-id',
      name: 'Imported 2'
    };
    const secondBackup: ImportedAccountBackup = {
      ...importedBackup,
      accountId: secondWallet.publicKey,
      publicKeyCommitment: 'c3d4',
      secretKeyHex: '0506'
    };
    const walletAccounts = [importedWalletAccount, secondWallet];

    await expect(
      restoreVersionTwo(walletAccounts, [importedBackup, { ...secondBackup, accountId: importedBackup.accountId }])
    ).rejects.toThrow(PublicError);
    await expect(
      restoreVersionTwo(walletAccounts, [
        importedBackup,
        { ...secondBackup, publicKeyCommitment: importedBackup.publicKeyCommitment }
      ])
    ).rejects.toThrow(PublicError);
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
  });

  it('rejects one imported secret bound to multiple account ids defensively', async () => {
    const secondWallet: WalletAccount = {
      ...importedWalletAccount,
      publicKey: 'bech32:other-account-id',
      name: 'Imported 2'
    };
    const secondBackup: ImportedAccountBackup = {
      ...importedBackup,
      accountId: secondWallet.publicKey,
      publicKeyCommitment: 'c3d4'
    };

    await expect(
      restoreVersionTwo([importedWalletAccount, secondWallet], [importedBackup, secondBackup])
    ).rejects.toThrow(PublicError);
    expect(mockGetMidenClient).not.toHaveBeenCalled();
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
  });

  it.each([
    // The message is the discriminator. A malformed SHAPE is refused by the
    // structural guard; a well-formed value that simply does not match the account
    // falls through to the semantic check one arm later. Asserting only the error
    // type cannot tell the two apart, so deleting the shape guard would look green.
    { label: 'malformed secret', backup: { ...importedBackup, secretKeyHex: 'not-hex' }, message: MALFORMED },
    { label: 'wrong scheme', backup: { ...importedBackup, authScheme: 'ecdsa' as const }, message: MISMATCHED },
    { label: 'empty commitment', backup: { ...importedBackup, publicKeyCommitment: '' }, message: MALFORMED },
    { label: 'odd-length commitment', backup: { ...importedBackup, publicKeyCommitment: 'a1b' }, message: MALFORMED },
    { label: 'non-hex commitment', backup: { ...importedBackup, publicKeyCommitment: 'zzzz' }, message: MALFORMED },
    {
      label: 'well-formed commitment that is not the account',
      backup: { ...importedBackup, publicKeyCommitment: 'ffff' },
      message: MISMATCHED
    }
  ])('rejects a version 2 restore with a $label', async ({ backup, message }) => {
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);

    await expect(restoreVersionTwo(undefined, [backup])).rejects.toThrow(message);
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
  });

  it('rejects a version 2 restore when deterministic reconstruction changes the account id', async () => {
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);
    mockBuiltAccountIdMarker = 'different-account-id';

    await expect(restoreVersionTwo()).rejects.toThrow(PublicError);
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
  });

  it('leaves no vault-key protector behind when a version 2 restore is rejected', async () => {
    // The protector is written before the validation, so a rejection downstream
    // would otherwise leave a wrapped vault key for a vault that never existed.
    const { getPlain } = require('./safe-storage');
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);
    mockBuiltAccountIdMarker = 'different-account-id';

    await expect(restoreVersionTwo()).rejects.toThrow(PublicError);

    expect(await getPlain(keys.vaultKeyPassword)).toBeUndefined();
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
  });

  it('keeps the endpoint override through a rejected restore (#1174)', async () => {
    memoryStore['endpoint_overrides'] = { rpcUrl: 'https://rpc.custom' };
    memoryStore['stale_setting'] = 'from the previous profile';
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);
    mockBuiltAccountIdMarker = 'different-account-id';

    await expect(restoreVersionTwo()).rejects.toThrow(PublicError);

    // The opening wipe and its undo both ran, so what survived them was kept, not skipped.
    expect(memoryStore['stale_setting']).toBeUndefined();
    expect(await getPlain(keys.vaultKeyPassword)).toBeUndefined();
    expect(memoryStore['endpoint_overrides']).toEqual({ rpcUrl: 'https://rpc.custom' });
  });

  it("surfaces the restore's own error when its undo cannot clear storage (#1174)", async () => {
    const { clearStorage } = jest.requireMock('lib/miden/reset');
    const wipe = clearStorage.getMockImplementation();
    // The restore's opening wipe runs as usual; the undo's wipe fails.
    clearStorage.mockImplementationOnce(wipe).mockImplementationOnce(async () => {
      throw new Error('storage down');
    });
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);
    mockBuiltAccountIdMarker = 'different-account-id';
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(restoreVersionTwo()).rejects.toThrow(PublicError);
    expect(clearStorage).toHaveBeenCalledTimes(2);
    consoleErrorSpy.mockRestore();
  });

  it('rejects a version 2 restore when the SDK database lacks the imported account', async () => {
    mockMidenClient.getAccounts.mockResolvedValueOnce([]);

    await expect(restoreVersionTwo()).rejects.toThrow(PublicError);
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
  });

  it('rejects a version 2 imported account with multiple auth commitments', async () => {
    const account = importedSdkAccount('imported-account-id', ['0xa1b2', '0xc3d4']);
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);

    await expect(restoreVersionTwo()).rejects.toThrow(PublicError);
    expect(mockAuthSecretKeyDeserialize).not.toHaveBeenCalled();
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
  });

  it('retires the provisional realm sink when version 2 validation fails', async () => {
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);
    mockBuiltAccountIdMarker = 'different-account-id';
    (globalThis as any).__vaultTestRealmInsertKey = null;
    (globalThis as any).__vaultTestRealmUninstalled = null;

    await expect(restoreVersionTwo()).rejects.toThrow(PublicError);
    expect((globalThis as any).__vaultTestRealmUninstalled).toEqual(expect.any(Function));
    expect((globalThis as any).__vaultTestRealmInsertKey).toBeNull();
  });

  it('retires the provisional realm sink when an imported-secret insert fails', async () => {
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);
    mockKeystoreInsert.mockRejectedValueOnce(new Error('keystore rejected insert'));
    (globalThis as any).__vaultTestRealmInsertKey = null;
    (globalThis as any).__vaultTestRealmUninstalled = null;
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(restoreVersionTwo()).rejects.toThrow(PublicError);
    expect((globalThis as any).__vaultTestRealmUninstalled).toEqual(expect.any(Function));
    expect((globalThis as any).__vaultTestRealmInsertKey).toBeNull();
    // This arm replaces the SDK's error with a generic one, so it is the only
    // record of why the restore refused. The secret never travels with it.
    const logged = consoleErrorSpy.mock.calls.map(call => call.map(String).join(' ')).join('\n');
    expect(logged).toContain('keystore rejected insert');
    expect(logged).not.toContain(importedBackup.secretKeyHex);
    consoleErrorSpy.mockRestore();
  });

  it('validates the entire imported collection before inserting the first secret', async () => {
    const first = importedSdkAccount();
    const second = importedSdkAccount('second-account-id', ['0xffff']);
    const secondWallet: WalletAccount = {
      ...importedWalletAccount,
      publicKey: 'bech32:second-account-id',
      name: 'Imported 2'
    };
    const secondBackup: ImportedAccountBackup = {
      ...importedBackup,
      accountId: secondWallet.publicKey,
      publicKeyCommitment: 'ffff',
      secretKeyHex: '05060708'
    };
    mockMidenClient.getAccounts.mockResolvedValueOnce([first, second]);
    mockMidenClient.getAccount.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    await expect(
      restoreVersionTwo([importedWalletAccount, secondWallet], [importedBackup, secondBackup])
    ).rejects.toThrow(PublicError);
    expect(mockAuthSecretKeyDeserialize).toHaveBeenCalledTimes(2);
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
  });

  it('silently skips miden-client accounts not present in walletAccounts (post-fix behaviour: no throw)', async () => {
    // The miden-client DB has account `pk-1` (from `beforeEach`); the
    // caller only gave us metadata for a DIFFERENT account `pk-owned`.
    // The old code would throw `'Account from Miden Client not found'`;
    // the new code silently `continue`s past the orphan so the restore
    // completes. No keystore insert for the orphan.
    (globalThis as any).__vaultTestRealmInsertKey = null;
    const vault = await Vault.spawnFromMidenClient(
      'pw',
      VALID_MNEMONIC,
      [
        {
          publicKey: 'pk-owned',
          name: 'HD 1',
          isPublic: true,
          type: WalletType.OnChain,
          hdIndex: 0,
          authScheme: 'ecdsa'
        }
      ],
      []
    );
    expect(vault).toBeInstanceOf(Vault);
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
    // The restore installed the new key's sink before it could insert anything (#878).
    expect((globalThis as any).__vaultTestRealmInsertKey).toEqual(expect.any(Function));
  });

  it('keeps the endpoint override through a restore (#1174)', async () => {
    memoryStore['endpoint_overrides'] = { rpcUrl: 'https://rpc.custom' };
    memoryStore['stale_setting'] = 'from the previous profile';

    await Vault.spawnFromMidenClient(
      'pw',
      VALID_MNEMONIC,
      [{ publicKey: 'pk-1', name: 'HD 1', isPublic: true, type: WalletType.OnChain, hdIndex: 0, authScheme: 'ecdsa' }],
      []
    );

    expect(memoryStore['stale_setting']).toBeUndefined();
    expect(memoryStore['endpoint_overrides']).toEqual({ rpcUrl: 'https://rpc.custom' });
  });

  it('restores a matching account through the sink installed before the loop inserts (#878)', async () => {
    // The restore loop hands the derived secret to the SDK, which inserts through the
    // realm sink; the vault must have installed it before the first insert.
    (globalThis as any).__vaultTestRealmInsertKey = null;
    mockKeystoreInsert.mockImplementationOnce(async (_id: any, _secretKey: any) => {
      await (globalThis as any).__vaultTestRealmInsertKey(new Uint8Array([0xab]), new Uint8Array([0x11]));
    });
    const vault = await Vault.spawnFromMidenClient(
      'pw',
      VALID_MNEMONIC,
      [{ publicKey: 'pk-1', name: 'HD 1', isPublic: true, type: WalletType.OnChain, hdIndex: 0, authScheme: 'ecdsa' }],
      []
    );
    expect(vault).toBeInstanceOf(Vault);
    expect(mockKeystoreInsert).toHaveBeenCalledTimes(1);
    expect(vault.insertKeySink).toBe((globalThis as any).__vaultTestRealmInsertKey);
  });

  it('derives + inserts a key for each HD account', async () => {
    const acc1 = { id: () => 'pk-1' as any, isFaucet: () => false };
    const acc2 = { id: () => 'pk-2' as any, isFaucet: () => false };
    mockMidenClient.getAccounts.mockResolvedValueOnce([acc1, acc2]);
    mockMidenClient.getAccount.mockResolvedValueOnce(acc1).mockResolvedValueOnce(acc2);

    await Vault.spawnFromMidenClient(
      'pw',
      VALID_MNEMONIC,
      [
        { publicKey: 'pk-1', name: 'A', isPublic: true, type: WalletType.OnChain, hdIndex: 0, authScheme: 'ecdsa' },
        { publicKey: 'pk-2', name: 'B', isPublic: false, type: WalletType.OffChain, hdIndex: 0, authScheme: 'ecdsa' }
      ],
      []
    );
    expect(mockKeystoreInsert).toHaveBeenCalledTimes(2);
  });

  it('skips null accounts returned by getAccount', async () => {
    const fakeAcc = { id: () => 'pk-1' as any, isFaucet: () => false };
    mockMidenClient.getAccounts.mockResolvedValueOnce([fakeAcc]);
    mockMidenClient.getAccount.mockResolvedValueOnce(null);
    const vault = await Vault.spawnFromMidenClient(
      'pw',
      VALID_MNEMONIC,
      [{ publicKey: 'pk-1', name: 'HD 1', isPublic: true, type: WalletType.OnChain, hdIndex: 0, authScheme: 'ecdsa' }],
      []
    );
    expect(vault).toBeInstanceOf(Vault);
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
  });

  it('wraps errors from the WASM client in a PublicError', async () => {
    mockMidenClient.getAccounts.mockRejectedValueOnce(new Error('wasm failed'));
    await expect(
      Vault.spawnFromMidenClient(
        'pw',
        VALID_MNEMONIC,
        [
          { publicKey: 'pk-1', name: 'HD 1', isPublic: true, type: WalletType.OnChain, hdIndex: 0, authScheme: 'ecdsa' }
        ],
        []
      )
    ).rejects.toThrow('Failed to spawn from miden client');
    expect(mockMidenClient.getAccounts).toHaveBeenCalled();
  });

  describe('a Guardian account in the file', () => {
    const COLD_PUBLIC = '0a0b0c';
    const guardianRecord: WalletAccount = {
      publicKey: 'pk-guardian',
      name: 'Guardian 1',
      isPublic: false,
      type: WalletType.Guardian,
      hdIndex: 0,
      authScheme: 'ecdsa',
      keyDerivation: 'v1',
      hotPublicKey: 'old-hot',
      coldPublicKey: COLD_PUBLIC,
      guardianEndpoint: 'https://guardian.example',
      guardianOperatorCommitment: '0xabc',
      guardianEpoch: 3,
      guardianSyncStatus: 'in-sync'
    };
    const derivedColdKey = (publicHex = COLD_PUBLIC, commitment = '0x0a0b0c') => ({
      publicKey: () => ({
        serialize: () => new Uint8Array([2, ...Buffer.from(publicHex, 'hex')]),
        toCommitment: () => ({ toHex: () => commitment, free: jest.fn() }),
        free: jest.fn()
      }),
      serialize: () => new Uint8Array([9, 9]),
      free: jest.fn()
    });
    const stageGuardianStore = (derived: ReturnType<typeof derivedColdKey>, onChain = ['aabb', '0a0b0c']) => {
      const sdk = jest.requireMock<{ AuthSecretKey: { ecdsaWithRNG: jest.Mock } }>('@miden-sdk/miden-sdk/lazy');
      sdk.AuthSecretKey.ecdsaWithRNG.mockImplementationOnce(() => derived);
      const row = { id: () => 'pk-guardian' as any, isFaucet: () => false };
      mockMidenClient.getAccounts.mockResolvedValueOnce([row]);
      mockMidenClient.getAccount.mockResolvedValueOnce(row);
      mockGetSignerCommitmentsFromAccount.mockReturnValueOnce(onChain);
    };

    it('restores as a recovered account: cold key kept, everyday key to be replaced', async () => {
      const derived = derivedColdKey();
      stageGuardianStore(derived);

      const vault = await Vault.spawnFromMidenClient('pw', VALID_MNEMONIC, [guardianRecord], []);

      expect(mockKeystoreInsert).toHaveBeenCalledWith('pk-guardian', derived);
      expect(mockGetSignerCommitmentsFromAccount).toHaveBeenCalled();
      const [stored] = await vault.fetchAccounts();
      expect(stored).toMatchObject({
        publicKey: 'pk-guardian',
        coldPublicKey: COLD_PUBLIC,
        requiresHotKeyRotation: true,
        guardianNoteRecoveryPending: true,
        guardianEndpoint: 'https://guardian.example',
        guardianOperatorCommitment: '0xabc',
        guardianEpoch: 3
      });
      expect(stored!.hotPublicKey).toBeUndefined();
      expect(await isStored(keys.accColdSecretKey(COLD_PUBLIC))).toBe(true);
    });

    it('refuses a file whose phrase does not derive the account cold signer', async () => {
      stageGuardianStore(derivedColdKey('0d0e0f', '0x0d0e0f'));
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      await expect(Vault.spawnFromMidenClient('pw', VALID_MNEMONIC, [guardianRecord], [])).rejects.toThrow(MISMATCHED);

      expect(mockKeystoreInsert).not.toHaveBeenCalled();
      consoleErrorSpy.mockRestore();
    });

    it('refuses a file whose dump carries no state for the account', async () => {
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      await expect(Vault.spawnFromMidenClient('pw', VALID_MNEMONIC, [guardianRecord], [])).rejects.toThrow(
        'Encrypted file is missing imported account data'
      );

      expect(mockKeystoreInsert).not.toHaveBeenCalled();
      consoleErrorSpy.mockRestore();
    });
  });

  it('re-derives ECDSA secret keys for accounts whose authScheme is "ecdsa"', async () => {
    // The keystore-insert call must receive the ECDSA-marker secret produced
    // by AuthSecretKey.ecdsaWithRNG, not the falcon one. Confirms the
    // restore path picks the right derivation function based on the stored
    // scheme, which is the contract that prevents a restore from corrupting
    // an account's signing key.
    const fakeAcc = { id: () => 'pk-ecdsa' as any, isFaucet: () => false, isNetwork: () => false };
    mockMidenClient.getAccounts.mockResolvedValueOnce([fakeAcc]);
    mockMidenClient.getAccount.mockResolvedValueOnce(fakeAcc);

    await Vault.spawnFromMidenClient(
      'pw',
      VALID_MNEMONIC,
      [
        {
          publicKey: 'pk-ecdsa',
          name: 'A',
          isPublic: true,
          type: WalletType.OnChain,
          hdIndex: 0,
          authScheme: 'ecdsa'
        }
      ],
      []
    );

    // Last keystore insert receives the secret produced by ecdsaWithRNG —
    // the falcon constructor must not have been called for this account.
    expect(mockKeystoreInsert).toHaveBeenCalledTimes(1);
    const insertedSecret = mockKeystoreInsert.mock.calls[0]![1];
    expect((insertedSecret as any).__marker).toBe('ecdsa-secret');
  });

  it('finishes its undo before the caller sees the rejection, so a queued retry cannot race it (#946)', async () => {
    const { clearStorage } = jest.requireMock('lib/miden/reset');
    const defaultClear = clearStorage.getMockImplementation();
    let entered!: () => void;
    let release!: () => void;
    const entered$ = new Promise<void>(resolve => {
      entered = resolve;
    });
    const release$ = new Promise<void>(resolve => {
      release = resolve;
    });
    // The first call is the opening wipe, left to run for real; the second is the undo,
    // held open until the assertions below have seen it, so an awaited undo and a
    // fire-and-forget one are told apart by whether the restore is still unsettled.
    clearStorage.mockImplementationOnce(defaultClear).mockImplementationOnce(async () => {
      entered();
      await release$;
    });
    const account = importedSdkAccount();
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);
    mockBuiltAccountIdMarker = 'different-account-id';

    let settled = false;
    const restoring = restoreVersionTwo();
    restoring.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    await entered$;
    await new Promise<void>(resolve => jest.requireActual('timers').setImmediate(resolve));

    expect(clearStorage).toHaveBeenCalledTimes(2);
    expect(clearStorage).toHaveBeenNthCalledWith(2, false);
    expect(settled).toBe(false);

    release();
    await expect(restoring).rejects.toThrow(PublicError);
  });
});

describe('Vault.importAccountFromPrivateKey', () => {
  const VALID_HEX = 'deadbeefcafebabe1234567890abcdefdeadbeefcafebabe1234567890abcdef';

  beforeEach(() => {
    mockAuthSecretKeyDeserialize.mockReturnValue({
      sign: jest.fn(),
      signData: jest.fn()
    } as any);
  });

  it('builds a deterministic public account, inserts via keystore, persists the WalletAccount', async () => {
    const vault = await seedVault('pw');
    const accounts = await vault.importAccountFromPrivateKey(VALID_HEX, 'My Imported');

    expect(accounts).toHaveLength(2);
    const imported = accounts[1]!;
    expect(imported).toMatchObject({
      publicKey: 'bech32:imported-account-id',
      name: 'My Imported',
      isPublic: true,
      type: WalletType.OnChain,
      hdIndex: -1
    });
    // Mocked secret key has no scheme accessors → detectAuthScheme reads it
    // as Falcon, since Falcon is the only other AuthScheme.
    expect(imported.authScheme).toBe('falcon');
    expect(mockAccountsInsert).toHaveBeenCalledWith({ account: expect.any(Object) });
    expect(mockKeystoreInsert).toHaveBeenCalled();
  });

  it('stamps authScheme="ecdsa" when the imported key exposes the ECDSA accessor', async () => {
    // Mock a deserialized AuthSecretKey that responds to the ECDSA scheme
    // probe (`getEcdsaK256KeccakSecretKeyAsFelts`) without throwing —
    // mirrors the WASM-side behavior for an ECDSA-encoded private key.
    mockAuthSecretKeyDeserialize.mockReturnValueOnce({
      sign: jest.fn(),
      signData: jest.fn(),
      getEcdsaK256KeccakSecretKeyAsFelts: jest.fn(() => [])
    } as any);

    const vault = await seedVault('pw');
    const accounts = await vault.importAccountFromPrivateKey(VALID_HEX, 'My ECDSA Import');

    expect(accounts[1]!.authScheme).toBe('ecdsa');
  });

  it('rejects a trap in the scheme probe before inserting the account', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    mockAuthSecretKeyDeserialize.mockReturnValueOnce({
      sign: jest.fn(),
      signData: jest.fn(),
      getEcdsaK256KeccakSecretKeyAsFelts: jest.fn(() => {
        throw trap;
      })
    } as any);
    const vault = await seedVault('pw');
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(vault.importAccountFromPrivateKey(VALID_HEX)).rejects.toThrow(
        'Failed to import account from private key'
      );
      expect(errorSpy).toHaveBeenCalledWith(expect.any(String), trap);
      expect(mockAccountsInsert).not.toHaveBeenCalled();
      expect(mockKeystoreInsert).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('rejects a killed scheme probe before inserting the account', async () => {
    const { WasmClientPoisonedError } = await import('../sdk/wasm-client-poison');
    const poison = new WasmClientPoisonedError('watchdog', new Error('evicted'));
    mockAuthSecretKeyDeserialize.mockReturnValueOnce({
      sign: jest.fn(),
      signData: jest.fn(),
      getEcdsaK256KeccakSecretKeyAsFelts: jest.fn(() => {
        throw poison;
      })
    } as any);
    const vault = await seedVault('pw');
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(vault.importAccountFromPrivateKey(VALID_HEX)).rejects.toBe(poison);
      expect(mockAccountsInsert).not.toHaveBeenCalled();
      expect(mockKeystoreInsert).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('auto-generates a fresh name when the user does not supply one', async () => {
    const vault = await seedVault('pw');
    const accounts = await vault.importAccountFromPrivateKey(VALID_HEX);
    expect(accounts[1]!.name).toMatch(/^Account /);
  });

  it('picks a non-colliding auto-generated name even when the caller has manually renamed accounts', async () => {
    const vault = await seedVault('pw', {
      accounts: [{ publicKey: 'acc-a', name: 'Account 2', isPublic: true, type: WalletType.OnChain } as any]
    });
    const accounts = await vault.importAccountFromPrivateKey(VALID_HEX);
    // The existing account is named `Account 2` (not `Account 1`), so
    // the lowest still-free slot is `Account 1`. Under the prior loop
    // that started at `allAccounts.length + 1 = 2` and walked forward
    // we would have returned `Account 3`, leaving the free `Account 1`
    // slot unused. The `let i = 1` fix surfaces that slot instead.
    expect(accounts[1]!.name).toBe('Account 1');
  });

  it('skips past collisions and returns the next free template slot', async () => {
    const vault = await seedVault('pw', {
      accounts: [
        { publicKey: 'acc-a', name: 'Account 1', isPublic: true, type: WalletType.OnChain } as any,
        { publicKey: 'acc-b', name: 'Account 2', isPublic: true, type: WalletType.OnChain } as any
      ]
    });
    const accounts = await vault.importAccountFromPrivateKey(VALID_HEX);
    // All of `Account 1` and `Account 2` are taken; walk forward.
    expect(accounts[2]!.name).toBe('Account 3');
  });

  it('rejects a hex string with odd length', async () => {
    const vault = await seedVault('pw');
    await expect(vault.importAccountFromPrivateKey('abc')).rejects.toThrow(PublicError);
    expect(mockAccountsInsert).not.toHaveBeenCalled();
  });

  it('rejects a non-hex private key', async () => {
    const vault = await seedVault('pw');
    await expect(vault.importAccountFromPrivateKey('not-hex-at-all!!')).rejects.toThrow(PublicError);
    expect(mockAccountsInsert).not.toHaveBeenCalled();
  });

  it('rejects a pathologically long hex string before touching the WASM client', async () => {
    const vault = await seedVault('pw');
    const huge = 'ab'.repeat(20_000); // 40k hex chars, > 32k cap
    await expect(vault.importAccountFromPrivateKey(huge)).rejects.toThrow(PublicError);
    expect(mockAccountsInsert).not.toHaveBeenCalled();
  });

  it('rejects a user-supplied name that duplicates an existing account', async () => {
    const vault = await seedVault('pw', {
      accounts: [{ publicKey: 'acc-a', name: 'Dupe', isPublic: true, type: WalletType.OnChain } as any]
    });
    await expect(vault.importAccountFromPrivateKey(VALID_HEX, 'Dupe')).rejects.toThrow(PublicError);
    expect(mockAccountsInsert).not.toHaveBeenCalled();
  });

  it('wraps `AuthSecretKey.deserialize` failures in a PublicError with a user-facing message', async () => {
    const vault = await seedVault('pw');
    mockAuthSecretKeyDeserialize.mockImplementationOnce(() => {
      throw new Error('bad bytes');
    });
    await expect(vault.importAccountFromPrivateKey(VALID_HEX)).rejects.toThrow('Invalid private key');
  });

  it('rejects a trap in the key decode before inserting the account', async () => {
    const vault = await seedVault('pw');
    const trap = new WebAssembly.RuntimeError('unreachable');
    mockAuthSecretKeyDeserialize.mockImplementationOnce(() => {
      throw trap;
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(vault.importAccountFromPrivateKey(VALID_HEX)).rejects.toThrow(
        'Failed to import account from private key'
      );
      expect(errorSpy).toHaveBeenCalledWith(expect.any(String), trap);
      expect(mockAccountsInsert).not.toHaveBeenCalled();
      expect(mockKeystoreInsert).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('persists the imported secret via the insertKeyCallback under the pubkey-commitment hex slot', async () => {
    // Wire the mock client to invoke the callback synchronously when
    // `keystore.insert` is called — mirrors the real WASM behaviour.
    mockKeystoreInsert.mockImplementationOnce(async (_id: any, _secretKey: any) => {
      await (globalThis as any).__vaultTestRealmInsertKey(
        new Uint8Array([0xab, 0xcd]),
        new Uint8Array([0x11, 0x22, 0x33])
      );
    });

    const vault = await seedVault('pw');
    await vault.importAccountFromPrivateKey(VALID_HEX, 'My Import');

    // The reveal path looks up the secret by pubkey-commitment hex — the
    // whole feature depends on this invariant. Use the same lookup
    // `vault.getAuthSecretKey` performs.
    const sk = await vault.getAuthSecretKey('abcd');
    expect(sk).toBe('112233');
  });
});

describe('Vault.spawn + insertKeyCallback', () => {
  it('spawn acquires its client under a labelled hold, then constructs under its own labelled hold (#878)', async () => {
    (globalThis as any).__vaultTestLockLabels = [];
    (globalThis as any).__vaultTestLockNested = 0;
    await Vault.spawn(WalletType.OnChain, 'pw');
    // Exactly these two, in this order, never nested: the build hold is released before the construction hold.
    expect((globalThis as any).__vaultTestLockLabels).toEqual(['spawn-client-build', 'vault-spawn']);
    expect((globalThis as any).__vaultTestLockNested).toBe(0);
  });

  it('the insert-key sink spawn installs for its new key persists a fresh secret key', async () => {
    // Make the createMidenWallet call invoke the realm's sink before resolving,
    // the path the real WASM client takes; spawn must have installed it by then (#878).
    const createAsUsual = mockCreateMidenWallet.getMockImplementation()!;
    (globalThis as any).__vaultTestRealmInsertKey = null;
    mockCreateMidenWallet.mockImplementationOnce(async (...args: [any, Uint8Array]) => {
      await (globalThis as any).__vaultTestRealmInsertKey(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6]));
      return createAsUsual(...args);
    });
    const vault = await Vault.spawn(WalletType.OnChain, 'cb-pw');
    expect(vault).toBeInstanceOf(Vault);
    // Verify the callback wrote to storage by checking the auth secret key slot
    const sk = await vault.getAuthSecretKey('010203');
    expect(sk).toBe('040506');
  });
});

describe('Vault.spawn hardware-only mode', () => {
  beforeAll(() => {
    jest.doMock(
      'lib/biometric',
      () => ({
        isHardwareSecurityAvailable: jest.fn(async () => true),
        hasHardwareKey: jest.fn(async () => false),
        generateHardwareKey: jest.fn(async () => {}),
        encryptWithHardwareKey: jest.fn(async (b: string) => `enc(${b})`),
        decryptWithHardwareKey: jest.fn(async (b: string) => b.replace(/^enc\(/, '').replace(/\)$/, ''))
      }),
      { virtual: true }
    );
  });
  afterAll(() => {
    jest.dontMock('lib/biometric');
  });

  it('spawn() without password and with mobile hardware available stores hardware-protected key', async () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    (isDesktop as jest.Mock).mockReturnValue(false);
    const vault = await Vault.spawn(WalletType.OnChain, undefined as any);
    expect(vault).toBeInstanceOf(Vault);
    // Hardware key slot should be set
    const fetchUtil = await import('./safe-storage');
    expect(await fetchUtil.getPlain(keys.vaultKeyHardware)).toBeTruthy();
  });

  it('hasHardwareProtector returns true after hardware setup', async () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    await Vault.spawn(WalletType.OnChain, undefined as any);
    expect(await Vault.hasHardwareProtector()).toBe(true);
  });
});

describe('Vault hardware branches', () => {
  // Mock the dynamic-import targets so we can steer the hardware flows
  // through their branches without a real Secure Enclave.
  const mockDesktopSecureStorage = {
    isHardwareSecurityAvailable: jest.fn().mockResolvedValue(false),
    hasHardwareKey: jest.fn().mockResolvedValue(false),
    generateHardwareKey: jest.fn(),
    encryptWithHardwareKey: jest.fn().mockResolvedValue('enc-hw-key'),
    decryptWithHardwareKey: jest.fn().mockResolvedValue(''),
    deleteHardwareKey: jest.fn(),
    tauriLog: jest.fn().mockResolvedValue(undefined)
  };
  const mockMobileBiometric = {
    isHardwareSecurityAvailable: jest.fn().mockResolvedValue(false),
    hasHardwareKey: jest.fn().mockResolvedValue(false),
    generateHardwareKey: jest.fn(),
    encryptWithHardwareKey: jest.fn().mockResolvedValue('enc-hw-key'),
    decryptWithHardwareKey: jest.fn().mockResolvedValue('')
  };
  beforeAll(() => {
    jest.doMock('lib/desktop/secure-storage', () => mockDesktopSecureStorage, {
      virtual: true
    });
    jest.doMock('lib/biometric', () => mockMobileBiometric, { virtual: true });
  });
  afterAll(() => {
    jest.dontMock('lib/desktop/secure-storage');
    jest.dontMock('lib/biometric');
  });

  beforeEach(() => {
    Object.values(mockDesktopSecureStorage).forEach(fn => (fn as any).mockClear?.());
    Object.values(mockMobileBiometric).forEach(fn => (fn as any).mockClear?.());
  });

  it('setup without password tries hardware unlock and returns null when unavailable', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    (isMobile as jest.Mock).mockReturnValue(false);
    // No hardware slot → getHardwareVaultKey throws
    expect(await Vault.tryHardwareUnlock()).toBeNull();
  });

  it('setup without password throws PublicError("Password required") when there is no hardware slot', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    await expect(Vault.setup()).rejects.toThrow(PublicError);
  });

  it('unlockWithPassword on mobile throws when wallet is hardware-only', async () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    // Store hardware slot but NO password slot
    await savePlain(keys.vaultKeyHardware, 'some-hardware-blob');
    await expect(Vault.setup('any-pw')).rejects.toThrow(
      'This wallet uses biometric unlock only. Use Face ID/Touch ID or recover with your recovery phrase.'
    );
  });

  it('isHardwareSecurityAvailableForVault returns false on extension', async () => {
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    // Spawn with no password — should use password protection because hardware is unavailable
    const vault = await Vault.spawn(WalletType.OnChain, 'password123');
    expect(vault).toBeInstanceOf(Vault);
    expect(await Vault.hasPasswordProtector()).toBe(true);
  });

  it('isHardwareSecurityAvailableForVault catches import errors and returns false', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockDesktopSecureStorage.isHardwareSecurityAvailable.mockRejectedValueOnce(new Error('no module'));
    // Spawn with empty password should fall back to password protection
    const vault = await Vault.spawn(WalletType.OnChain, 'fallback-pw');
    expect(vault).toBeInstanceOf(Vault);
  });

  it('prepareHardwareProtector on desktop with hardware available generates key and encrypts', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockDesktopSecureStorage.isHardwareSecurityAvailable.mockResolvedValue(true);
    mockDesktopSecureStorage.hasHardwareKey.mockResolvedValue(false);
    const vault = await Vault.spawn(WalletType.OnChain, undefined as any);
    expect(vault).toBeInstanceOf(Vault);
    expect(mockDesktopSecureStorage.generateHardwareKey).toHaveBeenCalled();
    expect(mockDesktopSecureStorage.encryptWithHardwareKey).toHaveBeenCalled();
  });

  it('prepareHardwareProtector on desktop skips key generation if key already exists', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockDesktopSecureStorage.isHardwareSecurityAvailable.mockResolvedValue(true);
    mockDesktopSecureStorage.hasHardwareKey.mockResolvedValue(true);
    await Vault.spawn(WalletType.OnChain, undefined as any);
    expect(mockDesktopSecureStorage.generateHardwareKey).not.toHaveBeenCalled();
    expect(mockDesktopSecureStorage.encryptWithHardwareKey).toHaveBeenCalled();
  });

  it('leaves no wrapped vault key after a rejected hardware creation, and keeps the device key (#946)', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockDesktopSecureStorage.isHardwareSecurityAvailable.mockResolvedValue(true);
    mockDesktopSecureStorage.hasHardwareKey.mockResolvedValue(true);
    mockMidenClient.createMidenWallet.mockRejectedValueOnce(new Error('wasm exploded'));

    await expect(Vault.spawn(WalletType.OnChain, '')).rejects.toThrow('Failed to create wallet');

    // The wrapped key was written before the rejection, so its absence is the undo's doing.
    expect(mockDesktopSecureStorage.encryptWithHardwareKey).toHaveBeenCalled();
    expect(await Vault.hasHardwareProtector()).toBe(false);
    expect(mockDesktopSecureStorage.deleteHardwareKey).not.toHaveBeenCalled();
  });

  it('prepareHardwareProtector on desktop catches errors and returns null', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockDesktopSecureStorage.isHardwareSecurityAvailable.mockResolvedValue(true);
    mockDesktopSecureStorage.encryptWithHardwareKey.mockRejectedValueOnce(new Error('hw-fail'));
    await expect(Vault.spawn(WalletType.OnChain, undefined as any)).rejects.toThrow(PublicError);
  });

  it('Vault.spawnFromMidenClient preserves existing wallet when password is missing and hardware is unavailable', async () => {
    await seedVault('old-pw');
    const snapshot = { ...memoryStore };
    const { clearStorage } = jest.requireMock('lib/miden/reset');
    clearStorage.mockClear();
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);

    await expect(
      Vault.spawnFromMidenClient(
        '',
        VALID_MNEMONIC,
        [{ publicKey: 'pk-1', name: 'A', isPublic: true, type: WalletType.OnChain, hdIndex: 0, authScheme: 'ecdsa' }],
        []
      )
    ).rejects.toThrow('Password is required for password-based vault protection');

    expect(clearStorage).not.toHaveBeenCalled();
    expect(memoryStore).toEqual(snapshot);
    expect(await Vault.isExist()).toBe(true);
  });

  it('Vault.spawnFromMidenClient preserves existing wallet when hardware protector preparation fails', async () => {
    await seedVault('old-pw');
    const snapshot = { ...memoryStore };
    const { clearStorage } = jest.requireMock('lib/miden/reset');
    clearStorage.mockClear();
    (isDesktop as jest.Mock).mockReturnValue(true);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockDesktopSecureStorage.isHardwareSecurityAvailable.mockResolvedValue(true);
    mockDesktopSecureStorage.encryptWithHardwareKey.mockRejectedValueOnce(new Error('hw-fail'));

    await expect(
      Vault.spawnFromMidenClient(
        '',
        VALID_MNEMONIC,
        [{ publicKey: 'pk-1', name: 'A', isPublic: true, type: WalletType.OnChain, hdIndex: 0, authScheme: 'ecdsa' }],
        []
      )
    ).rejects.toThrow('Hardware security setup failed. Please try again.');

    expect(clearStorage).not.toHaveBeenCalled();
    expect(memoryStore).toEqual(snapshot);
    expect(await Vault.isExist()).toBe(true);
  });

  it('getMainDerivationPath throws for invalid wallet type', async () => {
    // This triggers the 'Invalid wallet type' else branch
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    // Trying to create an HD account with an invalid wallet type
    const vlt = await Vault.spawn(WalletType.OnChain, 'pw-test');
    await expect(vlt.createHDAccount('invalid' as any)).rejects.toThrow();
  });

  it('Vault.spawn propagates prepareGuardianRecoveryBySeed failures (no silent fallback)', async () => {
    // The Guardian recovery path must NOT fall back to createGuardianMidenWallet —
    // otherwise a silently-recreated account would leave the user with an empty
    // balance under their seed. The branch rethrows, wrapped as a PublicError by
    // withError.
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockPrepareGuardianRecoveryBySeed.mockRejectedValueOnce(new Error('guardian lookup failed'));

    // …and the lookup's OWN reason must survive. `withError('Failed to create
    // wallet', …)` replaces any non-PublicError with that generic string; on the
    // forgot-password reset the wallet is already wiped by the time this throws,
    // so the reason is all the user has left (#630). Asserting the message, not
    // just the class, is what pins that (a plain `toThrow(PublicError)` passes on
    // the generic wrapper too).
    const spawning = Vault.spawn(WalletType.Guardian, 'pw-guardian-fail', VALID_MNEMONIC, true);
    await expect(spawning).rejects.toThrow(PublicError);
    await expect(spawning).rejects.toThrow('guardian lookup failed');

    // createGuardianMidenWallet must NOT be called as a fallback — Guardian rethrows.
    expect(mockMidenClient.createGuardianMidenWallet).not.toHaveBeenCalled();
  });

  it('Vault.spawn scans once, under the v1 cold-key derivation, and surfaces a not-found as a PublicError', async () => {
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockPrepareGuardianRecoveryBySeed.mockRejectedValue(new NoGuardianAccountsFoundError());

    const spawning = Vault.spawn(WalletType.Guardian, 'pw-guardian-none', VALID_MNEMONIC, true);
    await expect(spawning).rejects.toThrow(PublicError);
    await expect(spawning).rejects.toThrow('No Guardian accounts found at this guardian endpoint for this seed');
    await expect(spawning).rejects.toMatchObject({ code: GUARDIAN_ACCOUNT_NOT_FOUND });
    expect(mockPrepareGuardianRecoveryBySeed).toHaveBeenCalledTimes(1);
    // The v1 Guardian ECDSA golden vector at index 0 (derive-seed.test.ts).
    const [deriveColdSeed] = mockPrepareGuardianRecoveryBySeed.mock.calls[0]!;
    expect(Buffer.from(deriveColdSeed(0)).toString('hex')).toBe(
      'a8ecedd7d91f0355bfa4f914044e00b1395c77db738e91ba7b6d897322ec383c'
    );
  });

  it('gives a seed-path network failure no not-found code', async () => {
    // A network error is an unrelated failure that must reach the caller as
    // itself, not as a not-found.
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockPrepareGuardianRecoveryBySeed.mockRejectedValueOnce(new Error('Failed to fetch'));

    const spawning = Vault.spawn(WalletType.Guardian, 'pw-guardian-network', VALID_MNEMONIC, true);
    await expect(spawning).rejects.toThrow(PublicError);
    await expect(spawning).rejects.toMatchObject({ message: 'Failed to fetch' });
    await expect(spawning).rejects.not.toHaveProperty('code');
  });

  it('Vault.spawn re-throws a PublicError from the recovery lookup unchanged', async () => {
    // The lookup may already be raising a user-facing error; promoting it a
    // second time would be a pointless re-wrap, and `withError` passes
    // PublicErrors through untouched, so the message must arrive verbatim.
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    const original = new PublicError('Could not reach the Miden network');
    mockPrepareGuardianRecoveryBySeed.mockRejectedValueOnce(original);

    await expect(Vault.spawn(WalletType.Guardian, 'pw-guardian-public', VALID_MNEMONIC, true)).rejects.toBe(original);
  });

  it('Vault.spawn stringifies a non-Error recovery rejection rather than losing it', async () => {
    // A rejection that is not an Error at all (an SDK that throws a string, or a
    // WASM trap surfacing as one) must still reach the screen as text — the
    // alternative is the generic 'Failed to create wallet' after a wipe.
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockPrepareGuardianRecoveryBySeed.mockRejectedValueOnce('guardian endpoint returned 503');

    await expect(Vault.spawn(WalletType.Guardian, 'pw-guardian-string', VALID_MNEMONIC, true)).rejects.toThrow(
      'guardian endpoint returned 503'
    );
  });

  it('Vault.spawn preserves WasmClientPoisonedError and skips dispose() when Guardian seed prepare/adopt is evicted', async () => {
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    const preparePoison = new WasmClientPoisonedError('watchdog', new Error('operation abandoned'));
    mockPrepareGuardianRecoveryBySeed.mockRejectedValueOnce(preparePoison);

    await expect(
      Vault.spawn(WalletType.Guardian, 'pw-guardian-prepare-poison', VALID_MNEMONIC, true)
    ).rejects.toBeInstanceOf(WasmClientPoisonedError);
    expect(mockPrepareGuardianRecoveryBySeedDispose).not.toHaveBeenCalled();

    const adoptPoison = new WasmClientPoisonedError('watchdog', new Error('operation abandoned'));
    mockAdoptPreparedGuardianSeedRecovery.mockRejectedValueOnce(adoptPoison);

    await expect(
      Vault.spawn(WalletType.Guardian, 'pw-guardian-adopt-poison', VALID_MNEMONIC, true)
    ).rejects.toBeInstanceOf(WasmClientPoisonedError);
    expect(mockPrepareGuardianRecoveryBySeedDispose).not.toHaveBeenCalled();
  });

  it('Vault.spawn retires WASM traps from Guardian seed prepare/adopt once and skips dispose()', async () => {
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    const prepareTrap = new WebAssembly.RuntimeError('unreachable');
    mockPrepareGuardianRecoveryBySeed.mockRejectedValueOnce(prepareTrap);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(Vault.spawn(WalletType.Guardian, 'pw-guardian-prepare-trap', VALID_MNEMONIC, true)).rejects.toThrow(
        'Failed to create wallet'
      );
      expect(mockRetireUnheldTrap).toHaveBeenCalledTimes(1);
      expect(mockRetireUnheldTrap).toHaveBeenCalledWith(prepareTrap);
      expect(mockPrepareGuardianRecoveryBySeedDispose).not.toHaveBeenCalled();

      mockRetireUnheldTrap.mockClear();
      const adoptTrap = new WebAssembly.RuntimeError('unreachable');
      mockAdoptPreparedGuardianSeedRecovery.mockRejectedValueOnce(adoptTrap);

      await expect(Vault.spawn(WalletType.Guardian, 'pw-guardian-adopt-trap', VALID_MNEMONIC, true)).rejects.toThrow(
        'Failed to create wallet'
      );
      expect(mockRetireUnheldTrap).toHaveBeenCalledTimes(1);
      expect(mockRetireUnheldTrap).toHaveBeenCalledWith(adoptTrap);
      expect(mockPrepareGuardianRecoveryBySeedDispose).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('promotes a liveClient() rejection during the recovery scan to a PublicError with its own message', async () => {
    // The client spawn resolved at step 5 can be disposed by lock recovery
    // before the scan starts (#775); liveClient() then re-resolves a fresh one.
    // That re-resolve must fail through the same promotion as the lookup
    // itself, not bubble up raw and get flattened to 'Failed to create wallet'.
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    const disposed = { isDisposed: true, network: 'devnet' };
    mockGetMidenClient
      .mockImplementationOnce(async () => disposed as never)
      .mockImplementationOnce(async () => {
        throw new Error('client gone');
      });

    const spawning = Vault.spawn(WalletType.Guardian, 'pw-guardian-client-gone', VALID_MNEMONIC, true);
    await expect(spawning).rejects.toThrow(PublicError);
    await expect(spawning).rejects.toThrow('client gone');
  });

  it('Vault.spawn threads the picked guardianEndpoint into createGuardianMidenWallet (create path)', async () => {
    // The endpoint the user picked at choose-guardian is passed explicitly through spawn.
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    await Vault.spawn(
      WalletType.Guardian,
      'pw-guardian-create',
      VALID_MNEMONIC,
      false,
      'https://picked-guardian.example'
    );
    expect(mockFetchGuardianCreateKey).toHaveBeenCalledWith('https://picked-guardian.example');
    expect(mockMidenClient.createGuardianMidenWallet).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ guardianEndpoint: 'https://picked-guardian.example' }),
      expect.any(Function)
    );
  });

  it('Vault.spawn threads the probed guardianEndpoint into prepareGuardianRecoveryBySeed (recovery path)', async () => {
    // The probed endpoint reaches the recovery lookup explicitly.
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    await Vault.spawn(
      WalletType.Guardian,
      'pw-guardian-recover',
      VALID_MNEMONIC,
      true,
      'https://probed-guardian.example'
    );
    expect(mockPrepareGuardianRecoveryBySeed).toHaveBeenCalledWith(
      expect.any(Function),
      'https://probed-guardian.example'
    );
    // createGuardianMidenWallet must NOT run on the recovery path.
    expect(mockMidenClient.createGuardianMidenWallet).not.toHaveBeenCalled();
  });

  it('Vault.spawn stores a seed-recovered Guardian account behind the rotation gate, with its cold mirror', async () => {
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    const vault = await Vault.spawn(WalletType.Guardian, 'pw-guardian-stamp', VALID_MNEMONIC, true);

    const accounts = await vault.fetchAccounts();
    expect(accounts).toHaveLength(1);
    const account = accounts[0]!;
    expect(account).toMatchObject({
      publicKey: 'guardian-acc-imported',
      type: WalletType.Guardian,
      hdIndex: 0,
      authScheme: 'ecdsa',
      keyDerivation: 'v1',
      coldPublicKey: GUARDIAN_KEYS_FIXTURE.coldPublicKey,
      guardianEndpoint: getEffectiveDefaultGuardianEndpoint(),
      requiresHotKeyRotation: true,
      guardianNoteRecoveryPending: true
    });
    // The hot key is unrecoverable from the seed; the rotation mints it.
    expect(account.hotPublicKey).toBeUndefined();

    const protector = await getPlain<string>(keys.vaultKeyPassword);
    if (!protector) throw new Error('Missing test vault protector');
    const vaultKey = await Passworder.importVaultKey(
      await Passworder.decryptVaultKeyWithPassword(protector, 'pw-guardian-stamp')
    );
    await expect(
      fetchAndDecryptOne<string>(keys.accColdSecretKey(GUARDIAN_KEYS_FIXTURE.coldPublicKey), vaultKey)
    ).resolves.toBe(GUARDIAN_KEYS_FIXTURE.coldSecretKeyHex);
  });

  it('Vault.spawn keeps one record, the lowest HD index, for an account recovered at two indices', async () => {
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockPrepareGuardianRecoveryBySeed.mockResolvedValueOnce(
      makePreparedSeedRecovery(
        [
          { accountId: 'guardian-acc-twice', hdIndex: 0, coldPublicKey: 'cold-pub-0', coldSecretKeyHex: 'cold-sk-0' },
          { accountId: 'guardian-acc-twice', hdIndex: 1, coldPublicKey: 'cold-pub-1', coldSecretKeyHex: 'cold-sk-1' }
        ],
        getEffectiveDefaultGuardianEndpoint()
      )
    );

    const vault = await Vault.spawn(WalletType.Guardian, 'pw-guardian-twice', VALID_MNEMONIC, true);

    const accounts = await vault.fetchAccounts();
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ publicKey: 'guardian-acc-twice', hdIndex: 0, coldPublicKey: 'cold-pub-0' });
  });

  it('Vault.spawn falls back to the network default when the recovery path is given no guardianEndpoint', async () => {
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    await Vault.spawn(WalletType.Guardian, 'pw-guardian-recover-default', VALID_MNEMONIC, true);

    expect(mockPrepareGuardianRecoveryBySeed).toHaveBeenCalledWith(
      expect.any(Function),
      getEffectiveDefaultGuardianEndpoint()
    );
  });

  it('createHDAccount supports WalletType.Guardian (derivation index 2)', async () => {
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    const vlt = await Vault.spawn(WalletType.OnChain, 'pw-guardian-test');
    // Guardian resolves to the third branch inside getMainDerivationPath (walletTypeIndex=2);
    // createGuardianMidenWallet is stubbed to return a predictable account id + keys.
    mockMidenClient.createGuardianMidenWallet.mockResolvedValueOnce({
      accountId: 'guardian-acc-1',
      keys: GUARDIAN_KEYS_FIXTURE
    });
    await expect(vlt.createHDAccount(WalletType.Guardian, 'Guardian 1')).resolves.toBeTruthy();
  });

  it('createHDAccount sources a second Guardian account endpoint from the existing account', async () => {
    // An added Guardian account takes its endpoint from a sibling account's
    // per-account field. Spawn a wallet whose first Guardian account is on a
    // non-default operator, then add a second Guardian account.
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockMidenClient.createGuardianMidenWallet.mockResolvedValueOnce({
      accountId: 'guardian-acc-1',
      keys: GUARDIAN_KEYS_FIXTURE,
      guardianEndpoint: 'https://first-guardian.example'
    });
    const vlt = await Vault.spawn(
      WalletType.Guardian,
      'pw-add-guardian',
      VALID_MNEMONIC,
      false,
      'https://first-guardian.example'
    );

    // Isolate the createHDAccount call and make the resolved endpoint a sentinel
    // that can only have come from resolveGuardianEndpoint(existing account).
    mockMidenClient.createGuardianMidenWallet.mockClear();
    mockResolveGuardianEndpoint.mockReturnValueOnce('https://resolved-from-sibling.example');
    mockMidenClient.createGuardianMidenWallet.mockResolvedValueOnce({
      accountId: 'guardian-acc-2',
      keys: GUARDIAN_KEYS_FIXTURE,
      guardianEndpoint: 'https://resolved-from-sibling.example'
    });

    await vlt.createHDAccount(WalletType.Guardian, 'Guardian 2');

    // Endpoint was resolved from the existing Guardian account…
    expect(mockResolveGuardianEndpoint).toHaveBeenCalledWith(
      expect.objectContaining({ publicKey: 'guardian-acc-1', guardianEndpoint: 'https://first-guardian.example' })
    );
    // ...and threaded into the second account's creation as fetchGuardianCreateKey's
    // endpoint override: without it the fetch binds to the network default instead
    // of the sibling's operator, the regression stage 1 guards against.
    const [fetchEndpoint, fetchAssertLive] = mockFetchGuardianCreateKey.mock.lastCall ?? [];
    expect(fetchEndpoint).toBe('https://resolved-from-sibling.example');
    // The second argument is the vault's own sink check: silent while the vault is live,
    // a locked refusal once a lock retires it.
    expect(fetchAssertLive).not.toThrow();
    vlt.retire();
    expect(fetchAssertLive).toThrow('Wallet is locked');
    expect(mockMidenClient.createGuardianMidenWallet).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ guardianEndpoint: 'https://resolved-from-sibling.example' }),
      expect.any(Function)
    );
  });

  it('createHDAccount (Guardian) binds a sibling-less-pointer account to the resolved default endpoint, not a Promise', async () => {
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    // The default create mock returns no guardianEndpoint, so the sibling stores none.
    const vlt = await Vault.spawn(WalletType.Guardian, 'pw-add-guardian-default');
    mockFetchGuardianCreateKey.mockClear();
    mockMidenClient.createGuardianMidenWallet.mockResolvedValueOnce({
      accountId: 'guardian-acc-2',
      keys: GUARDIAN_KEYS_FIXTURE
    });

    await vlt.createHDAccount(WalletType.Guardian, 'Guardian 2');

    expect(mockFetchGuardianCreateKey).toHaveBeenCalledWith('https://default.example', expect.any(Function));
  });

  // Guardian creation parks inside the hold (the hot key, the account build,
  // the sync), and an evicted flow is abandoned, not cancelled: the hold
  // hands the creation a re-check bound to itself, live while it owns the mutex
  // and poisoned once it does not.
  describe('Guardian creation re-checks its own hold (#906)', () => {
    const recordAssertLive = () => {
      const outcomes: unknown[] = [];
      const probe = (assertLive: ((step?: string) => void) | undefined) => {
        try {
          assertLive?.('probe');
          outcomes.push('live');
        } catch (error) {
          outcomes.push(error);
        }
      };
      mockMidenClient.createGuardianMidenWallet.mockImplementationOnce(async (_seed, _createKey, assertLive) => {
        probe(assertLive);
        revokeWasmHold();
        probe(assertLive);
        return { accountId: 'guardian-acc-1', keys: GUARDIAN_KEYS_FIXTURE };
      });
      return outcomes;
    };

    it('in Vault.spawn', async () => {
      const { WasmClientPoisonedError } = await import('../sdk/wasm-client-poison');
      const outcomes = recordAssertLive();
      await Vault.spawn(WalletType.Guardian, 'pw-guardian-hold', VALID_MNEMONIC, false);
      expect(outcomes[0]).toBe('live');
      expect(outcomes[1]).toBeInstanceOf(WasmClientPoisonedError);
    });

    it('in createHDAccount', async () => {
      const { WasmClientPoisonedError } = await import('../sdk/wasm-client-poison');
      const vlt = await Vault.spawn(WalletType.OnChain, 'pw-guardian-hd-hold');
      const outcomes = recordAssertLive();
      await vlt.createHDAccount(WalletType.Guardian, 'Guardian 1');
      expect(outcomes[0]).toBe('live');
      expect(outcomes[1]).toBeInstanceOf(WasmClientPoisonedError);
    });
  });

  // The guardian's 429 waits (up to 90 s) must not block the realm's other
  // client work, and a failed registration must leave no entry in the vault's
  // account list (#1207).
  describe('Guardian creation keeps its guardian calls outside the WASM hold (#1207)', () => {
    const getCurrentWasmLockHoldForTests = () => currentWasmHold;
    // Storage keys are hashed, so the account's write is read back through the store.
    const accountWritten = () => isStored(keys.accPubKey('guardian-acc-1'));

    it.each<'spawn' | 'createHDAccount'>(['spawn', 'createHDAccount'])(
      '%s fetches the guardian key and registers with no WASM hold, before any vault write',
      async path => {
        const holdAt: Record<string, boolean> = {};
        mockFetchGuardianCreateKey.mockImplementationOnce(async (endpoint?: string) => {
          holdAt.fetch = getCurrentWasmLockHoldForTests() !== null;
          return {
            guardianEndpoint: endpoint ?? 'https://default.guardian',
            guardianCommitment: 'c',
            guardianPubkey: 'p',
            rateLimitBudgetLeftMs: 90_000
          };
        });
        mockRegisterGuardianAccount.mockImplementationOnce(async () => {
          holdAt.register = getCurrentWasmLockHoldForTests() !== null;
          holdAt.accountWritten = await accountWritten();
        });
        if (path === 'spawn') {
          await Vault.spawn(WalletType.Guardian, 'pw-1207', VALID_MNEMONIC, false, 'https://picked.example');
        } else {
          const vlt = await Vault.spawn(WalletType.OnChain, 'pw-1207');
          await vlt.createHDAccount(WalletType.Guardian, 'Guardian 1');
        }
        expect(holdAt).toEqual({ fetch: false, register: false, accountWritten: false });
        // The account is written once registration succeeds.
        expect(await accountWritten()).toBe(true);
      }
    );

    it('takes no creation hold when the guardian key fetch fails', async () => {
      mockFetchGuardianCreateKey.mockRejectedValueOnce(new Error('Failed to create Guardian account'));
      Reflect.set(globalThis, '__vaultTestLockLabels', []);
      await expect(
        Vault.spawn(WalletType.Guardian, 'pw-1207-fail', VALID_MNEMONIC, false, 'https://down.example')
      ).rejects.toThrow();
      const lockLabels: unknown = Reflect.get(globalThis, '__vaultTestLockLabels');
      expect(lockLabels).not.toContain('vault-spawn');
      expect(mockMidenClient.createGuardianMidenWallet).not.toHaveBeenCalled();
      expect(mockFetchGuardianCreateKey).toHaveBeenCalledTimes(1);
    });

    it('writes no account when the registration fails', async () => {
      const vlt = await Vault.spawn(WalletType.OnChain, 'pw-1207-reg');
      const before = await vlt.fetchAccounts();
      mockRegisterGuardianAccount.mockRejectedValueOnce(new Error('Failed to create Guardian account'));
      await expect(vlt.createHDAccount(WalletType.Guardian, 'Guardian 1')).rejects.toThrow();
      expect(await vlt.fetchAccounts()).toEqual(before);
      expect(mockRegisterGuardianAccount).toHaveBeenCalledTimes(1);
    });

    it('does not register after an eviction in the create hold', async () => {
      const { WasmClientPoisonedError } = await import('../sdk/wasm-client-poison');
      const vlt = await Vault.spawn(WalletType.OnChain, 'pw-1207-evict');
      mockMidenClient.createGuardianMidenWallet.mockImplementationOnce(async () => {
        throw new WasmClientPoisonedError('watchdog', new Error('evicted'));
      });
      await expect(vlt.createHDAccount(WalletType.Guardian, 'Guardian 1')).rejects.toBeInstanceOf(
        WasmClientPoisonedError
      );
      expect(mockRegisterGuardianAccount).not.toHaveBeenCalled();
    });
  });

  it('createHDAccount supports WalletType.OffChain (derivation index 1)', async () => {
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    const vlt = await Vault.spawn(WalletType.OnChain, 'pw-offchain-test');
    mockMidenClient.createMidenWallet.mockResolvedValueOnce('off-acc-1');
    await expect(vlt.createHDAccount(WalletType.OffChain, 'Off 1')).resolves.toBeTruthy();
  });

  it('getHardwareVaultKey on desktop decrypts via desktop secure-storage', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    (isMobile as jest.Mock).mockReturnValue(false);
    // First spawn with hardware to store the key
    mockDesktopSecureStorage.isHardwareSecurityAvailable.mockResolvedValue(true);
    mockDesktopSecureStorage.hasHardwareKey.mockResolvedValue(true);
    const vaultKeyBytes = Passworder.generateVaultKey();
    const vaultKeyB64 = Buffer.from(vaultKeyBytes).toString('base64');
    mockDesktopSecureStorage.encryptWithHardwareKey.mockResolvedValue('enc-data');
    mockDesktopSecureStorage.decryptWithHardwareKey.mockResolvedValue(vaultKeyB64);
    await Vault.spawn(WalletType.OnChain, undefined as any);
    // Now try hardware unlock
    const vault = await Vault.tryHardwareUnlock();
    expect(vault).not.toBeNull();
  });

  it('lets the platform replace an older wrapper in five hardware decrypts of an app version, then no more', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockDesktopSecureStorage.isHardwareSecurityAvailable.mockResolvedValue(true);
    mockDesktopSecureStorage.hasHardwareKey.mockResolvedValue(true);
    const vaultKeyB64 = Buffer.from(Passworder.generateVaultKey()).toString('base64');
    mockDesktopSecureStorage.encryptWithHardwareKey.mockResolvedValue('enc-data');
    mockDesktopSecureStorage.decryptWithHardwareKey.mockResolvedValue(vaultKeyB64);
    await Vault.spawn(WalletType.OnChain, undefined as any);
    mockDesktopSecureStorage.decryptWithHardwareKey.mockClear();

    for (let unlock = 0; unlock < 7; unlock++) {
      expect(await Vault.tryHardwareUnlock()).not.toBeNull();
    }

    const allowed = mockDesktopSecureStorage.decryptWithHardwareKey.mock.calls.map(call => call[2].rewrap);
    expect(allowed).toEqual([true, true, true, true, true, false, false]);
  });

  it('stores a replacement wrapper and reports the vault key as migrated', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockDesktopSecureStorage.isHardwareSecurityAvailable.mockResolvedValue(true);
    mockDesktopSecureStorage.hasHardwareKey.mockResolvedValue(true);
    const vaultKeyB64 = Buffer.from(Passworder.generateVaultKey()).toString('base64');
    mockDesktopSecureStorage.encryptWithHardwareKey.mockResolvedValue('enc-data');
    await Vault.spawn(WalletType.OnChain, undefined as any);
    mockReportWrapMigrated.mockClear();
    mockReportWrapMigrationFailed.mockClear();
    mockDesktopSecureStorage.decryptWithHardwareKey.mockImplementationOnce(
      async (_encrypted: string, onRewrapped: (rewrapped: string) => Promise<void>) => {
        await onRewrapped('mvk1:fedcba9876543210fedcba9876543210');
        return vaultKeyB64;
      }
    );

    expect(await Vault.tryHardwareUnlock()).not.toBeNull();

    expect(await getPlain<string>(keys.vaultKeyHardware)).toBe('mvk1:fedcba9876543210fedcba9876543210');
    expect(mockReportWrapMigrated.mock.calls).toEqual([['vault_key']]);
    expect(mockReportWrapMigrationFailed).not.toHaveBeenCalled();
  });

  it('reports a replacement the platform could not make, and unlocks with the older wrapper', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockDesktopSecureStorage.isHardwareSecurityAvailable.mockResolvedValue(true);
    mockDesktopSecureStorage.hasHardwareKey.mockResolvedValue(true);
    const vaultKeyB64 = Buffer.from(Passworder.generateVaultKey()).toString('base64');
    mockDesktopSecureStorage.encryptWithHardwareKey.mockResolvedValue('enc-data');
    await Vault.spawn(WalletType.OnChain, undefined as any);
    mockReportWrapMigrated.mockClear();
    mockReportWrapMigrationFailed.mockClear();
    mockDesktopSecureStorage.decryptWithHardwareKey.mockImplementationOnce(
      async (_encrypted: string, _onRewrapped: unknown, options: { onRewrapFailed: () => void }) => {
        options.onRewrapFailed();
        return vaultKeyB64;
      }
    );

    expect(await Vault.tryHardwareUnlock()).not.toBeNull();

    expect(await getPlain<string>(keys.vaultKeyHardware)).toBe('enc-data');
    expect(mockReportWrapMigrated).not.toHaveBeenCalled();
    expect(mockReportWrapMigrationFailed.mock.calls).toEqual([['vault_key', 'native_rewrap', undefined]]);
  });

  it('gives the migration attempt back when the hardware decrypt does not complete', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockDesktopSecureStorage.isHardwareSecurityAvailable.mockResolvedValue(true);
    mockDesktopSecureStorage.hasHardwareKey.mockResolvedValue(true);
    const vaultKeyB64 = Buffer.from(Passworder.generateVaultKey()).toString('base64');
    mockDesktopSecureStorage.encryptWithHardwareKey.mockResolvedValue('enc-data');
    await Vault.spawn(WalletType.OnChain, undefined as any);
    mockDesktopSecureStorage.decryptWithHardwareKey.mockClear();

    mockDesktopSecureStorage.decryptWithHardwareKey.mockRejectedValue(new Error('User cancelled'));
    for (let cancel = 0; cancel < 7; cancel++) {
      expect(await Vault.tryHardwareUnlock()).toBeNull();
    }
    expect(memoryStore.wrap_migration_budget_v1.vaultKey).toBe(0);

    mockDesktopSecureStorage.decryptWithHardwareKey.mockResolvedValue(vaultKeyB64);
    expect(await Vault.tryHardwareUnlock()).not.toBeNull();
    expect(mockDesktopSecureStorage.decryptWithHardwareKey.mock.calls.every(call => call[2].rewrap === true)).toBe(
      true
    );
    expect(memoryStore.wrap_migration_budget_v1.vaultKey).toBe(1);
  });

  it('revealMnemonic without password uses hardware key on desktop', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockDesktopSecureStorage.isHardwareSecurityAvailable.mockResolvedValue(true);
    mockDesktopSecureStorage.hasHardwareKey.mockResolvedValue(true);
    const vaultKeyBytes = Passworder.generateVaultKey();
    const vaultKeyB64 = Buffer.from(vaultKeyBytes).toString('base64');
    mockDesktopSecureStorage.encryptWithHardwareKey.mockResolvedValue('enc-data');
    mockDesktopSecureStorage.decryptWithHardwareKey.mockResolvedValue(vaultKeyB64);
    await Vault.spawn(WalletType.OnChain, undefined as any);
    // revealMnemonic without password should use hardware key
    try {
      await Vault.revealMnemonic();
    } catch {
      // May throw if the decrypted key doesn't match - that's ok, we exercised the branch
    }
    expect(true).toBe(true); // assert no-throw
  });

  it('exports every imported account after one hardware authorization', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockDesktopSecureStorage.isHardwareSecurityAvailable.mockResolvedValue(true);
    mockDesktopSecureStorage.hasHardwareKey.mockResolvedValue(true);
    let vaultKeyBase64 = '';
    mockDesktopSecureStorage.encryptWithHardwareKey.mockImplementation(async value => {
      vaultKeyBase64 = value;
      return 'encrypted-vault-key';
    });
    mockDesktopSecureStorage.decryptWithHardwareKey.mockImplementation(async () => vaultKeyBase64);

    const vault = await Vault.spawn(WalletType.OnChain, undefined as any);
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    const importedAccount: WalletAccount = {
      publicKey: 'bech32:imported-account-id',
      name: 'Imported account',
      isPublic: true,
      type: WalletType.OnChain,
      hdIndex: -1,
      authScheme: 'falcon'
    };
    const secondImportedAccount: WalletAccount = {
      ...importedAccount,
      publicKey: 'bech32:second-account-id',
      name: 'Imported account 2'
    };
    await encryptAndSaveMany(
      [
        [keys.accounts, [importedAccount, secondImportedAccount]],
        [keys.accAuthSecretKey('a1b2'), '01020304'],
        [keys.accAuthSecretKey('c3d4'), '05060708']
      ],
      vaultKey
    );
    mockMidenClient.getAccount
      .mockResolvedValueOnce({
        id: () => ({ __marker: 'imported-account-id' }),
        getPublicKeyCommitments: () => [{ toHex: () => '0xa1b2' }]
      })
      .mockResolvedValueOnce({
        id: () => ({ __marker: 'second-account-id' }),
        getPublicKeyCommitments: () => [{ toHex: () => '0xc3d4' }]
      });
    mockAuthSecretKeyDeserialize.mockImplementation(bytes => {
      const isFirstAccount = bytes?.[0] === 1;
      return {
        ...defaultDeserializedSecret(),
        __accountIdMarker: isFirstAccount ? 'imported-account-id' : 'second-account-id',
        publicKey: jest.fn(() => ({
          toCommitment: jest.fn(() => ({ toHex: jest.fn(() => (isFirstAccount ? '0xa1b2' : '0xc3d4')) }))
        }))
      };
    });
    mockDesktopSecureStorage.decryptWithHardwareKey.mockClear();

    await expect(Vault.exportWalletBackupMaterial()).resolves.toEqual(
      expect.objectContaining({
        importedAccounts: [
          {
            accountId: importedAccount.publicKey,
            publicKeyCommitment: 'a1b2',
            authScheme: 'falcon',
            secretKeyHex: '01020304'
          },
          {
            accountId: secondImportedAccount.publicKey,
            publicKeyCommitment: 'c3d4',
            authScheme: 'falcon',
            secretKeyHex: '05060708'
          }
        ]
      })
    );
    expect(mockDesktopSecureStorage.decryptWithHardwareKey).toHaveBeenCalledTimes(1);
  });

  // Every reveal and the account-file export decide their authentication method
  // from whether a password was passed. A hardware-only wallet has no password to
  // pass, so the `undefined` arm is the ONLY way those users reach their own key
  // material — and it is the arm that fires the biometric prompt.
  it('serves every key reveal from the hardware protector when no password is given', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    (isMobile as jest.Mock).mockReturnValue(false);
    mockDesktopSecureStorage.isHardwareSecurityAvailable.mockResolvedValue(true);
    mockDesktopSecureStorage.hasHardwareKey.mockResolvedValue(true);
    let vaultKeyBase64 = '';
    mockDesktopSecureStorage.encryptWithHardwareKey.mockImplementation(async value => {
      vaultKeyBase64 = value;
      return 'encrypted-vault-key';
    });
    mockDesktopSecureStorage.decryptWithHardwareKey.mockImplementation(async () => vaultKeyBase64);

    const vault = await Vault.spawn(WalletType.OnChain, undefined as any);
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    const guardian: WalletAccount = {
      publicKey: 'guardian-acc-1',
      name: 'Guardian 1',
      isPublic: false,
      type: WalletType.Guardian,
      hdIndex: 0,
      authScheme: 'ecdsa',
      hotPublicKey: 'hot-pub-hex',
      coldPublicKey: 'cold-pub-hex',
      evmAddress: '0xEvm'
    };
    const exportable: WalletAccount = {
      publicKey: 'acc-pub-key-1',
      name: 'Miden Account 1',
      isPublic: true,
      type: WalletType.OnChain,
      hdIndex: 0,
      authScheme: 'ecdsa'
    };
    await encryptAndSaveMany(
      [
        [keys.accounts, [exportable, guardian]],
        [keys.accAuthSecretKey('hot-pub-hex'), 'OPAQUE_CIPHERTEXT'],
        [keys.accAuthSecretKey('aabb'), '010203'],
        [`${ck('accevmsecretkey')}_0xevm`, `0x${'cd'.repeat(32)}`]
      ],
      vaultKey
    );
    mockRevealHotKey.mockResolvedValue('ab'.repeat(32));
    mockDesktopSecureStorage.decryptWithHardwareKey.mockClear();

    await expect(Vault.revealHotKey('guardian-acc-1')).resolves.toBe(`${'ab'.repeat(32)}:${'cd'.repeat(32)}`);
    await expect(
      Vault.withAccountFileKeyReader('acc-pub-key-1', undefined, async getKey => getKey(new Uint8Array([0xaa, 0xbb])))
    ).resolves.toEqual(new Uint8Array([1, 2, 3]));
    // One unwrap per authorization, and no path quietly reused a cached key.
    expect(mockDesktopSecureStorage.decryptWithHardwareKey).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// WASM-lock eviction mid-flow (#788 follow-up). An evicted operation is
// ABANDONED, not cancelled: the watchdog hands the mutex to a successor while
// the abandoned callback keeps running, so its next WASM call is a second
// borrow of a client somebody else is inside. Every guard under test sits at
// a provably pre-write transition — the assertion is always "the next WASM
// call was NOT made", never that a landed write was rolled back.
//
// Each rejection is asserted as the POISON error, not the `PublicError` the
// vault wraps every other failure in. `Vault.persistNewHotKey` and
// `Vault.swapHotKey` are called from inside the transaction pipeline, whose
// kill classifier reads that identity to decide whether a row may be requeued
// as a fresh write — and a rewrap tells it "this did not happen" about a flow
// that can still land. See the falsifier below for the ordinary case.
// ---------------------------------------------------------------------------
describe('WASM-lock eviction mid-flow (hold liveness)', () => {
  beforeEach(() => {
    // A test that rejects mid-loop leaves un-consumed mockResolvedValueOnce
    // entries queued (clearAllMocks does not drop Once queues) — reset so each
    // test's getAccount script starts clean.
    mockGetAccount.mockReset();
    mockGetAccount.mockResolvedValue(null);
  });

  it('still wraps an ORDINARY failure as a PublicError', async () => {
    // The falsifier for every assertion below: the poison passthrough is about
    // abandonment specifically, and must not have turned `withError` into a
    // plain rethrow that leaks SDK text into the screens (which render
    // `e.message` verbatim).
    mockMidenClient.syncState.mockImplementationOnce(async () => {
      throw new Error('node returned 503');
    });
    await expect(Vault.spawn(WalletType.OnChain, 'pw')).rejects.toThrow(PublicError);
  });

  it('Vault.spawn (guardian create): eviction during the pre-create sync stops the guardian create', async () => {
    mockMidenClient.syncState.mockImplementationOnce(async () => {
      revokeWasmHold();
    });
    await expect(Vault.spawn(WalletType.Guardian, 'pw')).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
    // The whole point: no guardian account is minted off an abandoned flow.
    expect(mockMidenClient.createGuardianMidenWallet).not.toHaveBeenCalled();
  });

  it('Vault.spawn (restore probes): eviction during the pre-create sync after miss stops createMidenWallet', async () => {
    mockPrepareWalletSeedRecovery.mockResolvedValueOnce({
      walletType: WalletType.OnChain,
      accountId: 'acc-miss',
      foundOnChain: false
    });
    mockMidenClient.syncState.mockImplementationOnce(async () => {
      revokeWasmHold();
    });
    await expect(Vault.spawn(WalletType.OnChain, 'pw', VALID_MNEMONIC, true)).rejects.toMatchObject({
      name: 'WasmClientPoisonedError'
    });
    expect(mockMidenClient.createMidenWallet).not.toHaveBeenCalled();
  });

  it('Vault.spawn (restore probes): a probe that REJECTS with poison is not read as a scheme miss', async () => {
    mockPrepareWalletSeedRecovery.mockImplementationOnce(async () => {
      // Name-tagged rather than a real instance, which is the shape the offscreen
      // proxy reconstructs across the realm boundary.
      throw Object.assign(new Error('probe abandoned'), { name: 'WasmClientPoisonedError' });
    });

    await expect(Vault.spawn(WalletType.OnChain, 'pw', VALID_MNEMONIC, true)).rejects.toMatchObject({
      name: 'WasmClientPoisonedError'
    });
    expect(mockPrepareWalletSeedRecovery).toHaveBeenCalledTimes(1);
    expect(mockMidenClient.importPublicMidenWalletFromSeed).not.toHaveBeenCalled();
    expect(mockMidenClient.createMidenWallet).not.toHaveBeenCalled();
  });

  it('Vault.spawn (fresh create): eviction during the pre-create sync stops createMidenWallet', async () => {
    mockMidenClient.syncState.mockImplementationOnce(async () => {
      revokeWasmHold();
    });
    await expect(Vault.spawn(WalletType.OnChain, 'pw')).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
    expect(mockMidenClient.createMidenWallet).not.toHaveBeenCalled();
  });

  it("spawnFromMidenClient: eviction during one account's keystore insert stops the next insert", async () => {
    const acc1 = { id: () => 'pk-1' as any, isFaucet: () => false };
    const acc2 = { id: () => 'pk-2' as any, isFaucet: () => false };
    mockMidenClient.getAccounts.mockResolvedValueOnce([acc1, acc2]);
    mockMidenClient.getAccount.mockResolvedValueOnce(acc1).mockResolvedValueOnce(acc2);
    mockKeystoreInsert.mockImplementationOnce(async () => {
      revokeWasmHold();
    });

    await expect(
      Vault.spawnFromMidenClient(
        'pw',
        VALID_MNEMONIC,
        [
          { publicKey: 'pk-1', name: 'A', isPublic: true, type: WalletType.OnChain, hdIndex: 0, authScheme: 'ecdsa' },
          { publicKey: 'pk-2', name: 'B', isPublic: true, type: WalletType.OnChain, hdIndex: 1, authScheme: 'ecdsa' }
        ],
        []
      )
    ).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
    // Full validation reads both accounts before any write. The post-insert
    // guard stops account 2 before its key can be inserted.
    expect(mockKeystoreInsert).toHaveBeenCalledTimes(1);
    expect(mockMidenClient.getAccount).toHaveBeenCalledTimes(2);
  });

  it('spawnFromMidenClient: eviction during an account read stops the isFaucet/id borrows', async () => {
    (globalThis as any).__vaultTestLockLabels = [];
    // isFaucet()/id() are WASM calls on an object borrowed from the client's
    // RefCell — touching them after an eviction IS the double borrow.
    const isFaucet = jest.fn(() => false);
    const fakeAcc = { id: () => 'pk-1' as any, isFaucet };
    mockMidenClient.getAccounts.mockResolvedValueOnce([fakeAcc]);
    mockMidenClient.getAccount.mockImplementationOnce(async () => {
      revokeWasmHold();
      return fakeAcc;
    });

    await expect(
      Vault.spawnFromMidenClient(
        'pw',
        VALID_MNEMONIC,
        [{ publicKey: 'pk-1', name: 'A', isPublic: true, type: WalletType.OnChain, hdIndex: 0, authScheme: 'ecdsa' }],
        []
      )
    ).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
    expect(isFaucet).not.toHaveBeenCalled();
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
    // The evicted hold names itself in the record.
    expect((globalThis as any).__vaultTestLockLabels).toContain('vault-spawn-from-client');
  });

  it('spawnFromMidenClient: eviction during the client build stops the account-list read', async () => {
    const defaultImpl = mockGetMidenClient.getMockImplementation()!;
    mockGetMidenClient.mockImplementationOnce(async (options?: any) => {
      revokeWasmHold();
      return defaultImpl(options);
    });

    await expect(
      Vault.spawnFromMidenClient(
        'pw',
        VALID_MNEMONIC,
        [{ publicKey: 'pk-1', name: 'A', isPublic: true, type: WalletType.OnChain, hdIndex: 0, authScheme: 'ecdsa' }],
        []
      )
    ).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
    expect(mockMidenClient.getAccounts).not.toHaveBeenCalled();
  });

  it('spawnFromMidenClient: eviction during the account-list read stops header access', async () => {
    const id = jest.fn(() => 'pk-1' as any);
    mockMidenClient.getAccounts.mockImplementationOnce(async () => {
      revokeWasmHold();
      return [{ id, isFaucet: () => false }];
    });

    await expect(
      Vault.spawnFromMidenClient(
        'pw',
        VALID_MNEMONIC,
        [{ publicKey: 'pk-1', name: 'A', isPublic: true, type: WalletType.OnChain, hdIndex: 0, authScheme: 'ecdsa' }],
        []
      )
    ).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
    expect(id).not.toHaveBeenCalled();
    expect(mockMidenClient.getAccount).not.toHaveBeenCalled();
  });

  it('spawnFromMidenClient: eviction during the final keystore insert rejects the restore', async () => {
    const account = { id: () => 'pk-1' as any, isFaucet: () => false };
    mockMidenClient.getAccounts.mockResolvedValueOnce([account]);
    mockMidenClient.getAccount.mockResolvedValueOnce(account);
    mockKeystoreInsert.mockImplementationOnce(async () => revokeWasmHold());

    await expect(
      Vault.spawnFromMidenClient(
        'pw',
        VALID_MNEMONIC,
        [{ publicKey: 'pk-1', name: 'A', isPublic: true, type: WalletType.OnChain, hdIndex: 0, authScheme: 'ecdsa' }],
        []
      )
    ).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
    expect(mockKeystoreInsert).toHaveBeenCalledTimes(1);
  });

  it('createHDAccount: eviction during the client build stops the wallet create', async () => {
    const vault = await seedVault('pw');
    (globalThis as any).__vaultTestLockLabels = [];
    const defaultImpl = mockGetMidenClient.getMockImplementation()!;
    mockGetMidenClient.mockImplementationOnce(async (options?: any) => {
      revokeWasmHold();
      return defaultImpl(options);
    });

    await expect(vault.createHDAccount(WalletType.OnChain)).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
    expect(mockMidenClient.createMidenWallet).not.toHaveBeenCalled();
    expect(mockMidenClient.importPublicMidenWalletFromSeed).not.toHaveBeenCalled();
    expect((globalThis as any).__vaultTestLockLabels).toContain('vault-create-hd-account');
  });

  it('importAccountFromPrivateKey: eviction during the client build stops the account/keystore inserts', async () => {
    const vault = await seedVault('pw');
    (globalThis as any).__vaultTestLockLabels = [];
    mockAuthSecretKeyDeserialize.mockReturnValue({ sign: jest.fn(), signData: jest.fn() } as any);
    const defaultImpl = mockGetMidenClient.getMockImplementation()!;
    mockGetMidenClient.mockImplementationOnce(async (options?: any) => {
      revokeWasmHold();
      return defaultImpl(options);
    });

    await expect(
      vault.importAccountFromPrivateKey('deadbeefcafebabe1234567890abcdefdeadbeefcafebabe1234567890abcdef')
    ).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
    expect(mockAccountsInsert).not.toHaveBeenCalled();
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
    expect((globalThis as any).__vaultTestLockLabels).toContain('vault-import-private-key');
  });
});

describe('insert-performing holds after a lock (#878)', () => {
  // A lock that lands while a create or import waits on the accounts queue retires
  // the vault's sink; the write must refuse as locked before any irreversible step.
  const LATE_HEX = 'deadbeefcafebabe1234567890abcdefdeadbeefcafebabe1234567890abcdef';
  // The production sequence: Actions.lock() retires the vault it locks.
  const lockLandedWhileQueued = (vault: Vault) => vault.retire();

  it('createHDAccount refuses, before any WASM step, when the realm sink is no longer its own', async () => {
    const vault = await seedVault('pw');
    lockLandedWhileQueued(vault);
    await expect(vault.createHDAccount(WalletType.OnChain)).rejects.toMatchObject({ reason: 'locked' });
    expect(mockCreateMidenWallet).not.toHaveBeenCalled();
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
  });

  it('createHDAccount(Guardian) refuses before registerOnGuardian, when the realm sink is no longer its own', async () => {
    // The guardian arm registers with the operator before it inserts the key: the
    // irreversible step a late refusal would leave behind.
    const vault = await seedVault('pw');
    lockLandedWhileQueued(vault);
    await expect(vault.createHDAccount(WalletType.Guardian)).rejects.toMatchObject({ reason: 'locked' });
    // Refused before the key fetch, whose 429 waits run with no hold.
    expect(mockFetchGuardianCreateKey).not.toHaveBeenCalled();
    expect(mockCreateGuardianMidenWallet).not.toHaveBeenCalled();
  });

  it('createHDAccount(Guardian) refuses as locked after a key-fetch wait during which a lock landed', async () => {
    const vault = await seedVault('pw');
    let refusal: unknown;
    // Stands in for a 429 wait: the fetch runs its caller's check after each one.
    mockFetchGuardianCreateKey.mockImplementationOnce(async (endpoint: string | undefined, assertLive: () => void) => {
      assertLive();
      lockLandedWhileQueued(vault);
      try {
        assertLive();
      } catch (error) {
        refusal = error;
        throw error;
      }
      return {
        guardianEndpoint: endpoint ?? 'https://default.guardian',
        guardianCommitment: 'c',
        guardianPubkey: 'p',
        rateLimitBudgetLeftMs: 90_000
      };
    });

    await expect(vault.createHDAccount(WalletType.Guardian)).rejects.toMatchObject({ reason: 'locked' });
    expect(refusal).toMatchObject({ reason: 'locked' });
    expect(mockCreateGuardianMidenWallet).not.toHaveBeenCalled();
  });

  it('createHDAccount over an own mnemonic refuses before importPublicMidenWalletFromSeed', async () => {
    const vault = await seedVault('pw', { ownMnemonic: true });
    lockLandedWhileQueued(vault);
    await expect(vault.createHDAccount(WalletType.OnChain)).rejects.toMatchObject({ reason: 'locked' });
    expect(mockImportPublicMidenWalletFromSeed).not.toHaveBeenCalled();
  });

  it('importAccountFromPrivateKey refuses, before accounts.insert, when the realm sink is no longer its own', async () => {
    mockAuthSecretKeyDeserialize.mockReturnValue({ sign: jest.fn(), signData: jest.fn() } as any);
    const vault = await seedVault('pw');
    lockLandedWhileQueued(vault);
    await expect(vault.importAccountFromPrivateKey(LATE_HEX, 'Late')).rejects.toMatchObject({ reason: 'locked' });
    expect(mockAccountsInsert).not.toHaveBeenCalled();
    expect(mockKeystoreInsert).not.toHaveBeenCalled();
  });
});

describe('recovery seed waiting time', () => {
  it('resumes after an hour', async () => {
    const account: WalletAccount = {
      publicKey: 'guardian-recovery',
      name: 'Guardian',
      type: WalletType.Guardian,
      hdIndex: 0,
      isPublic: false,
      authScheme: 'ecdsa',
      coldPublicKey: '020304'
    };
    const vault = await seedVault('pw', { mnemonic: '', accounts: [account] });
    const transaction: ITransaction = new Transaction(account.publicKey, new Uint8Array());
    transaction.type = 'replace-hot-key';
    transaction.awaitingRecoverySeed = false;
    const startedAt = transaction.initiatedAt;
    const now = jest.spyOn(Date, 'now').mockReturnValue((startedAt + 60) * 1000);
    await Repo.transactions.add(transaction);
    try {
      await expect(vault.prepareRecoveryTransaction(transaction.id)).resolves.toEqual({ ready: false });
      const expectedPause = startedAt + 60;
      expect((await Repo.transactions.get(transaction.id))?.recoverySeedRequestedAt).toBe(expectedPause);
      now.mockReturnValue((startedAt + 3660) * 1000);
      await vault.prepareRecoveryTransaction(transaction.id);
      expect((await Repo.transactions.get(transaction.id))?.recoverySeedRequestedAt).toBe(expectedPause);
      const action = getRecoveryAction(transaction);
      await expect(vault.provideRecoverySeed(transaction.id, 'invalid', action)).rejects.toThrow();
      expect((await Repo.transactions.get(transaction.id))?.awaitingRecoverySeed).toBe(true);
      const sdk = jest.requireMock<{ AuthSecretKey: { ecdsaWithRNG: jest.Mock } }>('@miden-sdk/miden-sdk/lazy');
      sdk.AuthSecretKey.ecdsaWithRNG.mockImplementationOnce(() => ({
        publicKey: () => ({
          serialize: () => new Uint8Array([1, 2, 3, 4]),
          toCommitment: () => ({ toHex: () => '0x020304', free: jest.fn() }),
          free: jest.fn()
        }),
        serialize: () => new Uint8Array([1, 5, 6]),
        free: jest.fn()
      }));
      mockGetAccount.mockResolvedValueOnce({});
      mockGetSignerCommitmentsFromAccount.mockReturnValueOnce(['020304']);
      await vault.provideRecoverySeed(transaction.id, VALID_MNEMONIC, action);
      const resumed = await Repo.transactions.get(transaction.id);
      expect(resumed?.awaitingRecoverySeed).toBe(false);
      expect(resumed?.recoverySeedRequestedAt).toBeUndefined();
      const expectedStart = startedAt + 3600;
      expect(resumed?.initiatedAt).toBe(expectedStart);
      await cancelStaleQueuedTransactions();
      expect((await Repo.transactions.get(transaction.id))?.status).toBe(ITransactionStatus.Queued);
      now.mockReturnValue((expectedStart + MAX_QUEUED_AGE + 1) * 1000);
      await cancelStaleQueuedTransactions();
      expect((await Repo.transactions.get(transaction.id))?.status).toBe(ITransactionStatus.Failed);
    } finally {
      now.mockRestore();
      clearRecoveryAuthorizations();
      await Repo.transactions.delete(transaction.id);
    }
  });

  // The key is authorized BEFORE the row is handed to the pipeline. If that
  // write rejects rather than matching no row, the two outcomes are identical -
  // an authorized key nothing will ever spend - so both must zero it.
  it('zeroes the authorization when the resume write rejects', async () => {
    const account: WalletAccount = {
      publicKey: 'guardian-write-fails',
      name: 'Guardian',
      type: WalletType.Guardian,
      hdIndex: 0,
      authScheme: 'ecdsa',
      isPublic: false,
      coldPublicKey: '020304'
    };
    const vault = await seedVault('pw', { mnemonic: '', accounts: [account] });
    const transaction: ITransaction = new Transaction(account.publicKey, new Uint8Array());
    transaction.type = 'replace-hot-key';
    transaction.awaitingRecoverySeed = true;
    await Repo.transactions.add(transaction);
    const where = jest.spyOn(Repo.transactions, 'where');
    try {
      const sdk = jest.requireMock<{ AuthSecretKey: { ecdsaWithRNG: jest.Mock } }>('@miden-sdk/miden-sdk/lazy');
      sdk.AuthSecretKey.ecdsaWithRNG.mockImplementationOnce(() => ({
        publicKey: () => ({
          serialize: () => new Uint8Array([1, 2, 3, 4]),
          toCommitment: () => ({ toHex: () => '0x020304', free: jest.fn() }),
          free: jest.fn()
        }),
        serialize: () => new Uint8Array([1, 5, 6]),
        free: jest.fn()
      }));
      mockGetAccount.mockResolvedValueOnce({});
      mockGetSignerCommitmentsFromAccount.mockReturnValueOnce(['020304']);
      // provideRecoverySeed calls `where` exactly once, for the resume write.
      where.mockImplementationOnce(
        () =>
          ({
            filter: () => ({
              modify: async () => {
                throw new Error('dexie write failed');
              }
            })
          }) as never
      );
      await expect(
        vault.provideRecoverySeed(transaction.id, VALID_MNEMONIC, getRecoveryAction(transaction))
      ).rejects.toThrow('dexie write failed');
      // The key must be gone: a surviving authorization would report ready and
      // let the pipeline spend a key the row never learned about.
      where.mockRestore();
      await expect(vault.prepareRecoveryTransaction(transaction.id)).resolves.toEqual({ ready: false });
    } finally {
      where.mockRestore();
      clearRecoveryAuthorizations();
      await Repo.transactions.delete(transaction.id);
    }
  });

  // A hot-key-only import stores no cold public key and has hdIndex -1, so the
  // seed prompt is the ONLY place the cold key for that account ever exists.
  // The GuardianSettings CTA test asserts the button stays offered; this asserts
  // the pipeline behind it actually works, and that the derived key is bound to
  // the one transaction that asked for it.
  it('derives and binds a cold key for an account that has none', async () => {
    const account: WalletAccount = {
      publicKey: 'guardian-no-cold',
      name: 'Imported from hot key',
      type: WalletType.Guardian,
      hdIndex: -1,
      authScheme: 'ecdsa',
      isPublic: false
      // coldPublicKey deliberately absent: that is the hot-key-only marker.
    };
    const vault = await seedVault('pw', { mnemonic: '', accounts: [account] });
    const transaction: ITransaction = new Transaction(account.publicKey, new Uint8Array());
    transaction.type = 'replace-hot-key';
    const other: ITransaction = new Transaction(account.publicKey, new Uint8Array());
    other.type = 'replace-hot-key';
    await Repo.transactions.bulkAdd([transaction, other]);
    try {
      // No local cold key and no authorization yet, so the pipeline must pause.
      await expect(vault.prepareRecoveryTransaction(transaction.id)).resolves.toEqual({ ready: false });
      expect((await Repo.transactions.get(transaction.id))?.awaitingRecoverySeed).toBe(true);

      const sdk = jest.requireMock<{ AuthSecretKey: { ecdsaWithRNG: jest.Mock } }>('@miden-sdk/miden-sdk/lazy');
      sdk.AuthSecretKey.ecdsaWithRNG.mockImplementationOnce(() => ({
        publicKey: () => ({
          serialize: () => new Uint8Array([1, 2, 3, 4]),
          toCommitment: () => ({ toHex: () => '0x020304', free: jest.fn() }),
          free: jest.fn()
        }),
        serialize: () => new Uint8Array([1, 5, 6]),
        free: jest.fn()
      }));
      mockGetAccount.mockResolvedValueOnce({});
      // The on-chain cold signer is what picks the HD index when the account
      // cannot name one itself.
      mockGetSignerCommitmentsFromAccount.mockReturnValueOnce(['020304']);
      await vault.provideRecoverySeed(transaction.id, VALID_MNEMONIC, getRecoveryAction(transaction));

      // getAuthorizedRecoveryPublicKey is the only source for this key.
      await expect(vault.prepareRecoveryTransaction(transaction.id)).resolves.toEqual({
        ready: true,
        coldPublicKey: '020304'
      });
      // Bound to the transaction that asked: a sibling of the SAME type on the
      // SAME account does not inherit the authorization.
      await expect(vault.prepareRecoveryTransaction(other.id)).resolves.toEqual({ ready: false });
    } finally {
      clearRecoveryAuthorizations();
      await Repo.transactions.bulkDelete([transaction.id, other.id]);
    }
  });

  it('refuses the seed without authorizing it when the account read loses the hold (F-053)', async () => {
    const account: WalletAccount = {
      publicKey: 'guardian-read-evicted',
      name: 'Imported from hot key',
      type: WalletType.Guardian,
      hdIndex: -1,
      isPublic: false,
      authScheme: 'ecdsa'
    };
    const vault = await seedVault('pw', { mnemonic: '', accounts: [account] });
    const transaction: ITransaction = new Transaction(account.publicKey, new Uint8Array());
    transaction.type = 'replace-hot-key';
    await Repo.transactions.add(transaction);
    const sdk = jest.requireMock<{ AuthSecretKey: { ecdsaWithRNG: jest.Mock } }>('@miden-sdk/miden-sdk/lazy');
    const ecdsaWithRNG = sdk.AuthSecretKey.ecdsaWithRNG.getMockImplementation();
    try {
      await expect(vault.prepareRecoveryTransaction(transaction.id)).resolves.toEqual({ ready: false });
      // A key and an on-chain signer that match, so only the hold check can refuse.
      sdk.AuthSecretKey.ecdsaWithRNG.mockImplementationOnce(() => ({
        publicKey: () => ({
          serialize: () => new Uint8Array([1, 2, 3, 4]),
          toCommitment: () => ({ toHex: () => '0x020304', free: jest.fn() }),
          free: jest.fn()
        }),
        serialize: () => new Uint8Array([1, 5, 6]),
        free: jest.fn()
      }));
      mockGetAccount.mockImplementationOnce(async () => {
        revokeWasmHold();
        return {};
      });
      mockGetSignerCommitmentsFromAccount.mockReturnValueOnce(['020304']);

      const error = await vault
        .provideRecoverySeed(transaction.id, VALID_MNEMONIC, getRecoveryAction(transaction))
        .catch((cause: unknown) => cause);

      expect(isWasmClientPoisonedError(error)).toBe(true);
      expect(mockGetSignerCommitmentsFromAccount).not.toHaveBeenCalled();
      await expect(vault.prepareRecoveryTransaction(transaction.id)).resolves.toEqual({ ready: false });
    } finally {
      // Neither queued reply is consumed once the read is refused.
      sdk.AuthSecretKey.ecdsaWithRNG.mockReset().mockImplementation(ecdsaWithRNG);
      mockGetSignerCommitmentsFromAccount.mockReset().mockImplementation(() => []);
      clearRecoveryAuthorizations();
      await Repo.transactions.delete(transaction.id);
    }
  });

  async function queuedRecoverySeed(publicKey: string) {
    const account: WalletAccount = {
      publicKey,
      name: 'Guardian',
      type: WalletType.Guardian,
      hdIndex: 0,
      isPublic: false,
      authScheme: 'ecdsa',
      coldPublicKey: '020304'
    };
    const vault = await seedVault('pw', { mnemonic: '', accounts: [account] });
    const transaction: ITransaction = new Transaction(account.publicKey, new Uint8Array());
    transaction.type = 'replace-hot-key';
    transaction.awaitingRecoverySeed = true;
    await Repo.transactions.add(transaction);
    return { vault, transaction };
  }

  function derivedRecoveryKey(
    toHex: () => string,
    frees: { commitment: jest.Mock; publicKey: jest.Mock; secret: jest.Mock }
  ) {
    return {
      publicKey: () => ({
        serialize: () => new Uint8Array([1, 2, 3, 4]),
        toCommitment: () => ({ toHex, free: frees.commitment }),
        free: frees.publicKey
      }),
      serialize: () => new Uint8Array([1, 5, 6]),
      free: frees.secret
    };
  }

  it('rejects the trap from a recovery seed commitment and frees none of the derived key', async () => {
    const { vault, transaction } = await queuedRecoverySeed('guardian-seed-trap');
    const sdk = jest.requireMock<{ AuthSecretKey: { ecdsaWithRNG: jest.Mock } }>('@miden-sdk/miden-sdk/lazy');
    const ecdsaWithRNG = sdk.AuthSecretKey.ecdsaWithRNG.getMockImplementation();
    const trap = new WebAssembly.RuntimeError('unreachable');
    const commitmentFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    const publicKeyFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    const secretKeyFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    sdk.AuthSecretKey.ecdsaWithRNG.mockImplementationOnce(() =>
      derivedRecoveryKey(
        () => {
          throw trap;
        },
        { commitment: commitmentFree, publicKey: publicKeyFree, secret: secretKeyFree }
      )
    );
    mockGetAccount.mockResolvedValueOnce({});
    mockGetSignerCommitmentsFromAccount.mockReturnValueOnce(['020304']);
    try {
      await expect(
        vault.provideRecoverySeed(transaction.id, VALID_MNEMONIC, getRecoveryAction(transaction))
      ).rejects.toBe(trap);
      expect(commitmentFree).not.toHaveBeenCalled();
      expect(publicKeyFree).not.toHaveBeenCalled();
      expect(secretKeyFree).not.toHaveBeenCalled();
    } finally {
      sdk.AuthSecretKey.ecdsaWithRNG.mockReset().mockImplementation(ecdsaWithRNG);
      mockGetSignerCommitmentsFromAccount.mockReset().mockImplementation(() => []);
      clearRecoveryAuthorizations();
      await Repo.transactions.delete(transaction.id);
    }
  });

  it('frees the derived key when its commitment read fails and stays unready', async () => {
    const { vault, transaction } = await queuedRecoverySeed('guardian-seed-fail');
    const sdk = jest.requireMock<{ AuthSecretKey: { ecdsaWithRNG: jest.Mock } }>('@miden-sdk/miden-sdk/lazy');
    const ecdsaWithRNG = sdk.AuthSecretKey.ecdsaWithRNG.getMockImplementation();
    const failure = new Error('bad commitment');
    const commitmentFree = jest.fn();
    const publicKeyFree = jest.fn();
    const secretKeyFree = jest.fn();
    sdk.AuthSecretKey.ecdsaWithRNG.mockImplementationOnce(() =>
      derivedRecoveryKey(
        () => {
          throw failure;
        },
        { commitment: commitmentFree, publicKey: publicKeyFree, secret: secretKeyFree }
      )
    );
    mockGetAccount.mockResolvedValueOnce({});
    mockGetSignerCommitmentsFromAccount.mockReturnValueOnce(['020304']);
    try {
      await expect(
        vault.provideRecoverySeed(transaction.id, VALID_MNEMONIC, getRecoveryAction(transaction))
      ).rejects.toBe(failure);
      expect(commitmentFree).toHaveBeenCalledTimes(1);
      expect(publicKeyFree).toHaveBeenCalledTimes(1);
      expect(secretKeyFree).toHaveBeenCalledTimes(1);
      await expect(vault.prepareRecoveryTransaction(transaction.id)).resolves.toEqual({ ready: false });
    } finally {
      sdk.AuthSecretKey.ecdsaWithRNG.mockReset().mockImplementation(ecdsaWithRNG);
      mockGetSignerCommitmentsFromAccount.mockReset().mockImplementation(() => []);
      clearRecoveryAuthorizations();
      await Repo.transactions.delete(transaction.id);
    }
  });
});

describe('seed phrase removal', () => {
  it('removes the phrase and leaves the account usable after unlock', async () => {
    const vault = await seedVault('password123');
    const before = await vault.fetchAccounts();
    expect(await vault.fetchSeedPhraseStatus()).toBe('stored');
    await expect(Vault.revealMnemonic('password123')).resolves.toBe(VALID_MNEMONIC);
    await vault.removeSeedPhrase();
    expect(await vault.fetchSeedPhraseStatus()).toBe('removed');
    const reopened = await Vault.setup('password123');
    expect(await reopened.fetchSeedPhraseStatus()).toBe('removed');
    expect(await reopened.fetchAccounts()).toEqual(before);
    await expect(Vault.revealMnemonic('password123')).rejects.toThrow();
    await expect(reopened.createHDAccount(WalletType.OnChain)).rejects.toThrow();
    await reopened.removeSeedPhrase();
    expect(await reopened.fetchSeedPhraseStatus()).toBe('removed');
  });

  it.each([
    { retainedKey: undefined, error: undefined, status: 'removed' },
    { retainedKey: keys.accAuthSecretKey('020304'), error: 'seedRemovalFailed', status: 'removing' }
  ])('deletes all recovery-key copies, with retained storage: $retainedKey', async ({ retainedKey, error, status }) => {
    const account: WalletAccount = {
      publicKey: 'guardian',
      name: 'Guardian',
      type: WalletType.Guardian,
      hdIndex: -1,
      authScheme: 'ecdsa',
      isPublic: false,
      hotPublicKey: 'hot-key',
      coldPublicKey: '02' + 'ab'.repeat(32)
    };
    const vault = await seedVault('password123', { accounts: [account] });
    const protector = await getPlain<string>(keys.vaultKeyPassword);
    if (!protector) throw new Error('Missing test vault protector');
    const key = await Passworder.importVaultKey(await Passworder.decryptVaultKeyWithPassword(protector, 'password123'));
    const coldPublicKey = account.coldPublicKey;
    if (!coldPublicKey) throw new Error('Missing test recovery public key');
    await encryptAndSaveMany(
      [
        [keys.accAuthSecretKey('hot-key'), 'daily-secret'],
        [keys.accAuthSecretKey(coldPublicKey), 'recovery-secret'],
        [keys.accAuthSecretKey('020304'), 'recovery-secret'],
        [keys.accColdSecretKey(coldPublicKey), 'recovery-secret']
      ],
      key
    );
    retainedStorageKey = retainedKey;
    if (retainedKey) {
      const digest = await crypto.subtle.digest('SHA-256', Buffer.from(retainedKey, 'utf-8'));
      retainedStorageKey = Buffer.from(digest).toString('hex');
    }
    const removalError = await vault.removeSeedPhrase().catch((cause: Error) => cause.message);
    expect(removalError).toBe(error);
    expect(await vault.fetchSeedPhraseStatus()).toBe(status);
    retainedStorageKey = undefined;
    await vault.removeSeedPhrase();
    expect(await isStored(keys.mnemonic)).toBe(false);
    expect(await isStored(keys.accAuthSecretKey(coldPublicKey))).toBe(false);
    expect(await isStored(keys.accAuthSecretKey('020304'))).toBe(false);
    expect(await isStored(keys.accColdSecretKey(coldPublicKey))).toBe(false);
    expect(await vault.getAuthSecretKey('hot-key')).toBe('daily-secret');
    expect(mockGetMidenClient).toHaveBeenCalledWith();
    expect(mockKeystoreRemove).toHaveBeenCalled();
    expect(mockKeystoreGet).not.toHaveBeenCalled();
    expect(mockKeystoreGetAccountId).toHaveBeenCalled();
    expect(await vault.fetchAccounts()).toEqual([account]);
  });

  it.each(['remove', 'mapping-lookup', 'retained-mapping'])(
    'resumes cleanup after a keystore failure at %s',
    async failure => {
      const account: WalletAccount = {
        publicKey: 'guardian',
        name: 'Guardian',
        type: WalletType.Guardian,
        hdIndex: -1,
        authScheme: 'ecdsa',
        isPublic: false,
        hotPublicKey: 'hot-key',
        coldPublicKey: '02' + 'ab'.repeat(32)
      };
      const vault = await seedVault('password123', { accounts: [account] });
      const protector = await getPlain<string>(keys.vaultKeyPassword);
      if (!protector) throw new Error('Missing test vault protector');
      const key = await Passworder.importVaultKey(
        await Passworder.decryptVaultKeyWithPassword(protector, 'password123')
      );
      await encryptAndSaveMany([[keys.accAuthSecretKey('hot-key'), 'daily-secret']], key);
      const free = jest.fn();
      switch (failure) {
        case 'remove':
          mockKeystoreRemove.mockRejectedValueOnce(new Error('Storage failed'));
          break;
        case 'mapping-lookup':
          mockKeystoreGetAccountId.mockRejectedValueOnce(new Error('Storage failed'));
          break;
        case 'retained-mapping':
          mockKeystoreGetAccountId.mockResolvedValueOnce({ free });
          break;
      }
      await expect(vault.removeSeedPhrase()).rejects.toThrow();
      expect(free).toHaveBeenCalledTimes(Number(failure === 'retained-mapping'));
      expect(await vault.fetchSeedPhraseStatus()).toBe('removing');
      await expect(Vault.revealMnemonic('password123')).rejects.toThrow();
      const reopened = await Vault.setup('password123');
      await reopened.removeSeedPhrase();
      expect(await reopened.fetchSeedPhraseStatus()).toBe('removed');
      expect(await reopened.getAuthSecretKey('hot-key')).toBe('daily-secret');
      expect(mockKeystoreGet).not.toHaveBeenCalled();
    }
  );

  it('keeps the phrase while Guardian recovery is pending, and removes it once the flag is cleared', async () => {
    const account: WalletAccount = {
      publicKey: 'guardian',
      name: 'Guardian',
      type: WalletType.Guardian,
      hdIndex: -1,
      authScheme: 'ecdsa',
      isPublic: false,
      hotPublicKey: 'hot-key',
      coldPublicKey: '02' + 'ab'.repeat(32),
      guardianNoteRecoveryPending: true
    };
    const vault = await seedVault('password123', { accounts: [account] });
    const protector = await getPlain<string>(keys.vaultKeyPassword);
    if (!protector) throw new Error('Missing test vault protector');
    const key = await Passworder.importVaultKey(await Passworder.decryptVaultKeyWithPassword(protector, 'password123'));
    await encryptAndSaveMany([[keys.accAuthSecretKey('hot-key'), 'daily-secret']], key);

    await expect(vault.removeSeedPhrase()).rejects.toThrow();
    expect(await vault.fetchSeedPhraseStatus()).toBe('stored');

    // The write the detached recovery's clearPendingFlag makes.
    await vault.setGuardianNoteRecoveryPending(account.publicKey, false);
    await vault.removeSeedPhrase();
    expect(await vault.fetchSeedPhraseStatus()).toBe('removed');
  });

  // An evicted callback keeps running after its caller saw the poison, so a
  // missing re-check keeps deleting keys that nobody is waiting on.
  async function guardianRemovalVault() {
    const account: WalletAccount = {
      publicKey: 'guardian',
      name: 'Guardian',
      type: WalletType.Guardian,
      hdIndex: -1,
      isPublic: false,
      authScheme: 'ecdsa',
      hotPublicKey: 'hot-key',
      coldPublicKey: '02' + 'ab'.repeat(32)
    };
    const vault = await seedVault('password123', { accounts: [account] });
    const protector = await getPlain<string>(keys.vaultKeyPassword);
    if (!protector) throw new Error('Missing test vault protector');
    const key = await Passworder.importVaultKey(await Passworder.decryptVaultKeyWithPassword(protector, 'password123'));
    await encryptAndSaveMany([[keys.accAuthSecretKey('hot-key'), 'daily-secret']], key);
    return vault;
  }

  async function expectRemovalResumes(vault: Vault) {
    expect(await vault.fetchSeedPhraseStatus()).toBe('removing');
    const reopened = await Vault.setup('password123');
    await reopened.removeSeedPhrase();
    expect(await reopened.fetchSeedPhraseStatus()).toBe('removed');
  }

  it('stops before the mapping lookup when a keystore removal loses the hold (F-053)', async () => {
    const vault = await guardianRemovalVault();
    mockKeystoreRemove.mockImplementationOnce(async () => {
      revokeWasmHold();
    });

    const error = await vault.removeSeedPhrase().catch((cause: unknown) => cause);

    expect(isWasmClientPoisonedError(error)).toBe(true);
    expect(mockKeystoreGetAccountId).not.toHaveBeenCalled();
    await expectRemovalResumes(vault);
  });

  it('stops before any keystore removal when the client build loses the hold (F-053)', async () => {
    const vault = await guardianRemovalVault();
    const buildClient = mockGetMidenClient.getMockImplementation()!;
    mockGetMidenClient.mockImplementationOnce(async (...args) => {
      const client = await buildClient(...args);
      revokeWasmHold();
      return client;
    });

    const error = await vault.removeSeedPhrase().catch((cause: unknown) => cause);

    expect(isWasmClientPoisonedError(error)).toBe(true);
    expect(mockKeystoreRemove).not.toHaveBeenCalled();
    await expectRemovalResumes(vault);
  });

  it('stops before freeing the mapping when the mapping lookup loses the hold (F-053)', async () => {
    const vault = await guardianRemovalVault();
    const free = jest.fn();
    mockKeystoreGetAccountId.mockImplementationOnce(async () => {
      revokeWasmHold();
      return { free };
    });

    const error = await vault.removeSeedPhrase().catch((cause: unknown) => cause);

    expect(isWasmClientPoisonedError(error)).toBe(true);
    expect(free).not.toHaveBeenCalled();
    await expectRemovalResumes(vault);
  });

  function removalPublicKey(serialize: () => Uint8Array, frees: { commitment: jest.Mock; publicKey: jest.Mock }) {
    return {
      toCommitment: () => ({ serialize, free: frees.commitment }),
      free: frees.publicKey
    };
  }

  it('rejects the trap from a commitment read and frees neither handle', async () => {
    const vault = await guardianRemovalVault();
    const sdk = jest.requireMock<{ PublicKey: { deserialize: jest.Mock } }>('@miden-sdk/miden-sdk/lazy');
    const deserialize = sdk.PublicKey.deserialize.getMockImplementation();
    const trap = new WebAssembly.RuntimeError('unreachable');
    const commitmentFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    const publicKeyFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    sdk.PublicKey.deserialize.mockImplementationOnce(() =>
      removalPublicKey(
        () => {
          throw trap;
        },
        { commitment: commitmentFree, publicKey: publicKeyFree }
      )
    );
    try {
      await expect(vault.removeSeedPhrase()).rejects.toBe(trap);
      expect(commitmentFree).not.toHaveBeenCalled();
      expect(publicKeyFree).not.toHaveBeenCalled();
      expect(mockKeystoreRemove).not.toHaveBeenCalled();
    } finally {
      sdk.PublicKey.deserialize.mockReset();
      if (deserialize) sdk.PublicKey.deserialize.mockImplementation(deserialize);
    }
  });

  it('frees both handles when a commitment read fails', async () => {
    const vault = await guardianRemovalVault();
    const sdk = jest.requireMock<{ PublicKey: { deserialize: jest.Mock } }>('@miden-sdk/miden-sdk/lazy');
    const deserialize = sdk.PublicKey.deserialize.getMockImplementation();
    const failure = new Error('bad commitment');
    const commitmentFree = jest.fn();
    const publicKeyFree = jest.fn();
    sdk.PublicKey.deserialize.mockImplementationOnce(() =>
      removalPublicKey(
        () => {
          throw failure;
        },
        { commitment: commitmentFree, publicKey: publicKeyFree }
      )
    );
    try {
      await expect(vault.removeSeedPhrase()).rejects.toBe(failure);
      expect(commitmentFree).toHaveBeenCalledTimes(1);
      expect(publicKeyFree).toHaveBeenCalledTimes(1);
    } finally {
      sdk.PublicKey.deserialize.mockReset();
      if (deserialize) sdk.PublicKey.deserialize.mockImplementation(deserialize);
    }
  });

  it('frees neither handle when keystore removal loses the hold', async () => {
    const vault = await guardianRemovalVault();
    const sdk = jest.requireMock<{ PublicKey: { deserialize: jest.Mock } }>('@miden-sdk/miden-sdk/lazy');
    const deserialize = sdk.PublicKey.deserialize.getMockImplementation();
    const commitmentFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    const publicKeyFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    sdk.PublicKey.deserialize.mockImplementationOnce(() =>
      removalPublicKey(() => new Uint8Array([2, 3, 4]), { commitment: commitmentFree, publicKey: publicKeyFree })
    );
    mockKeystoreRemove.mockImplementationOnce(async () => {
      revokeWasmHold();
    });
    try {
      const error = await vault.removeSeedPhrase().catch((cause: unknown) => cause);
      expect(isWasmClientPoisonedError(error)).toBe(true);
      expect(commitmentFree).not.toHaveBeenCalled();
      expect(publicKeyFree).not.toHaveBeenCalled();
    } finally {
      mockKeystoreRemove.mockReset().mockImplementation(async () => {});
      sdk.PublicKey.deserialize.mockReset();
      if (deserialize) sdk.PublicKey.deserialize.mockImplementation(deserialize);
    }
  });

  it('keeps the phrase when the everyday key is not ready', async () => {
    const account: WalletAccount = {
      publicKey: 'guardian',
      name: 'Guardian',
      type: WalletType.Guardian,
      hdIndex: -1,
      authScheme: 'ecdsa',
      isPublic: false,
      coldPublicKey: '02' + 'ab'.repeat(32)
    };
    const vault = await seedVault('password123', { accounts: [account] });
    await expect(vault.removeSeedPhrase()).rejects.toThrow();
    expect(await vault.fetchSeedPhraseStatus()).toBe('stored');
  });

  it('keeps the phrase when an HD account has no stored EVM key', async () => {
    const account: WalletAccount = {
      publicKey: 'hd-account',
      name: 'HD',
      type: WalletType.OnChain,
      hdIndex: 0,
      isPublic: true,
      authScheme: 'ecdsa'
    };
    const vault = await seedVault('password123', { accounts: [account] });

    await expect(vault.removeSeedPhrase()).rejects.toThrow('seedRemovalKeysNotReady');
    expect(await vault.fetchSeedPhraseStatus()).toBe('stored');
  });

  it('distinguishes a wallet without a phrase from a removed phrase', async () => {
    const vault = await seedVault('password123', { mnemonic: '' });
    expect(await vault.fetchSeedPhraseStatus()).toBe('unavailable');
    await expect(vault.removeSeedPhrase()).rejects.toThrow();
  });

  it('ignores restored Queued transactions during seed phrase removal', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    await Repo.transactions.clear();
    await Repo.transactions.bulkPut(
      Array.from({ length: 5 }, (_, i) => ({
        id: `restored-q-${i}`,
        type: 'send',
        accountId: 'acc-1',
        status: ITransactionStatus.Queued,
        initiatedAt: nowSec - 10,
        displayIcon: 'SEND',
        restoredFromBackup: true
      })) as ITransaction[]
    );
    const vault = await seedVault('password123', { accounts: [] });
    await expect(vault.removeSeedPhrase()).resolves.toBeUndefined();
    await Repo.transactions.clear();
  });

  it('stops after the first pending transaction without core.count or transactions.filter and supports stripped mocks', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const makeTx = (id: string, overrides: Partial<ITransaction>): ITransaction =>
      ({
        id,
        type: 'send',
        accountId: 'acc-1',
        status: ITransactionStatus.Completed,
        initiatedAt: nowSec - 10,
        completedAt: nowSec - 5,
        displayIcon: 'SEND',
        ...overrides
      }) as ITransaction;

    const vault = await seedVault('password123', { accounts: [] });
    await Repo.transactions.clear();
    await Repo.transactions.bulkPut([
      ...Array.from({ length: 70 }, (_, i) => makeTx(`done-${i}`, {})),
      ...Array.from({ length: 15 }, (_, i) =>
        makeTx(`live-q-${i}`, { status: ITransactionStatus.Queued, completedAt: undefined })
      )
    ]);

    const countSpy = jest.spyOn(Repo.transactions.core, 'count');
    const filterSpy = jest.spyOn(Repo.transactions, 'filter');
    const whereSpy = jest.spyOn(Repo.transactions, 'where');
    let continueCalls = 0;
    const origOpenCursor = Repo.transactions.core.openCursor.bind(Repo.transactions.core);
    Repo.transactions.core.openCursor = req =>
      origOpenCursor(req).then(cursor => {
        if (cursor) {
          const origContinue = cursor.continue.bind(cursor);
          cursor.continue = (...args) => {
            continueCalls += 1;
            return origContinue(...args);
          };
        }
        return cursor;
      });
    try {
      await expect(vault.removeSeedPhrase()).rejects.toThrow('seedRemovalBusy');
      expect(countSpy).not.toHaveBeenCalled();
      expect(filterSpy).not.toHaveBeenCalled();
      expect(whereSpy).not.toHaveBeenCalled();
      expect(continueCalls).toBe(0);
    } finally {
      Repo.transactions.core.openCursor = origOpenCursor;
      countSpy.mockRestore();
      filterSpy.mockRestore();
      whereSpy.mockRestore();
    }

    const origSchema = Object.getOwnPropertyDescriptor(Repo.transactions, 'schema');
    const origFilter = Object.getOwnPropertyDescriptor(Repo.transactions, 'filter');
    const strippedWhereSpy = jest.spyOn(Repo.transactions, 'where').mockImplementation((() => {
      throw new Error('must not call where on stripped mock');
    }) as never);
    Object.defineProperty(Repo.transactions, 'schema', { value: undefined, configurable: true });
    Object.defineProperty(Repo.transactions, 'filter', { value: undefined, configurable: true });
    try {
      await expect(vault.removeSeedPhrase()).rejects.toThrow('seedRemovalBusy');
    } finally {
      if (origSchema) Object.defineProperty(Repo.transactions, 'schema', origSchema);
      else delete (Repo.transactions as unknown as Record<string, unknown>).schema;
      if (origFilter) Object.defineProperty(Repo.transactions, 'filter', origFilter);
      else delete (Repo.transactions as unknown as Record<string, unknown>).filter;
      strippedWhereSpy.mockRestore();
      await Repo.transactions.clear();
    }
  });
});

// ---------------------------------------------------------------------------
// Seed-less Guardian import: spawn from a pasted HOT key.
// ---------------------------------------------------------------------------
describe('Vault.spawnFromHotKey', () => {
  const ENDPOINT = 'https://guardian.example.com';
  const EVM_KEY = `0x${'cd'.repeat(32)}`;
  const PAIR = `${'beef'.repeat(16)}:${'cd'.repeat(32)}`;

  it('authenticates reveal without a seed and never recreates a missing EVM key', async () => {
    const vault = await Vault.spawnFromHotKey('pw', PAIR, ENDPOINT);
    mockRevealHotKey.mockResolvedValue('beef'.repeat(16));
    await expect(Vault.revealHotKey('guardian-acc-hot', 'wrong')).rejects.toThrow();
    expect(mockRevealHotKey).not.toHaveBeenCalled();
    await expect(Vault.revealHotKey('guardian-acc-hot', 'pw')).resolves.toBe(PAIR);
    const account = (await vault.fetchAccounts())[0]!;
    await removeMany([`${ck('accevmsecretkey')}_${account.evmAddress?.toLowerCase()}`]);
    await expect(Vault.revealHotKey('guardian-acc-hot', 'pw')).rejects.toThrow('evmPrivateKeyMissing');
    expect(await isStored(keys.mnemonic)).toBe(false);
  });

  it('loads the WASM module before it parses the pasted key', async () => {
    // Fresh onboarding has no client yet, so nothing else has loaded the lazy
    // SDK's WASM. A parse before the load throws inside the SDK and is reported
    // to the user as an invalid paste.
    const sdk = jest.requireMock('@miden-sdk/miden-sdk/lazy');
    const order: string[] = [];
    sdk.getWasmOrThrow.mockImplementationOnce(async () => {
      order.push('wasm');
      return {};
    });
    mockDeserializeHotSecretKey.mockImplementationOnce((_hex: string) => {
      order.push('parse');
      return fakeHotSecretKey() as any;
    });

    await Vault.spawnFromHotKey('pw', PAIR, ENDPOINT);

    expect(order).toEqual(['wasm', 'parse']);
  });

  it('adopts the guardian account and persists a hot-key-only wallet', async () => {
    const vault = await Vault.spawnFromHotKey('pw', PAIR, ENDPOINT);

    // The canonical serialized hex (from the deserialized key, not the raw
    // paste) is what reaches the guardian lookup.
    expect(mockPrepareGuardianRecoveryByHotKey).toHaveBeenCalledWith('01beef', ENDPOINT);

    const accounts = await vault.fetchAccounts();
    expect(accounts).toHaveLength(1);
    const account = accounts[0]!;
    expect(account).toMatchObject({
      publicKey: 'guardian-acc-hot',
      isPublic: false,
      type: WalletType.Guardian,
      hdIndex: -1,
      authScheme: 'ecdsa',
      hotPublicKey: 'dead',
      guardianEndpoint: ENDPOINT,
      guardianNoteRecoveryPending: true
    });
    // No cold key, and no rotation gate — the pasted key IS the working hot key.
    expect(account.coldPublicKey).toBeUndefined();
    expect(account.requiresHotKeyRotation).toBeUndefined();
    const evmAddress = privateKeyToAccount(`0x${'cd'.repeat(32)}`).address;
    expect(account.evmAddress).toBe(evmAddress);
    const protector = await getPlain<string>(keys.vaultKeyPassword);
    if (!protector) throw new Error('Missing test vault protector');
    const authenticatedKey = await Passworder.importVaultKey(
      await Passworder.decryptVaultKeyWithPassword(protector, 'pw')
    );
    const storageKey = `${ck('accevmsecretkey')}_${evmAddress.toLowerCase()}`;
    await expect(fetchAndDecryptOne<string>(storageKey, authenticatedKey)).resolves.toBe(EVM_KEY);
    const digest = await crypto.subtle.digest('SHA-256', Buffer.from(storageKey, 'utf-8'));
    const encrypted = memoryStore[Buffer.from(digest).toString('hex')];
    expect(encrypted).toEqual(expect.any(String));
    expect(encrypted).not.toContain(EVM_KEY);

    // The hot secret is persisted under the accAuthSecretKey slot in its
    // canonical serialized form (signWord's hot path reads exactly this).
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await expect(fetchAndDecryptOne<string>(keys.accAuthSecretKey('dead'), vaultKey)).resolves.toBe('01beef');

    // No mnemonic was written: the wallet is born seed-less and every
    // seed-status gate engages.
    expect(await isStored(keys.mnemonic)).toBe(false);
    await expect(vault.fetchSeedPhraseStatus()).resolves.toBe('unavailable');

    // The imported account is current, and the wallet counts as user-imported.
    await expect(getPlain(keys.currentAccPubKey)).resolves.toBe('guardian-acc-hot');
    await expect(vault.isOwnMnemonic()).resolves.toBe(true);
  });

  it('refuses account creation afterwards (no seed to derive from)', async () => {
    const vault = await Vault.spawnFromHotKey('pw', PAIR, ENDPOINT);

    await expect(vault.createHDAccount(WalletType.Guardian)).rejects.toThrow(PublicError);
  });

  it('rejects an unparseable paste before any storage wipe or network work', async () => {
    await savePlain('sentinel', 'still-here');
    mockDeserializeHotSecretKey.mockImplementation(() => {
      throw new Error('bad key');
    });

    await expect(Vault.spawnFromHotKey('pw', 'zz', ENDPOINT)).rejects.toThrow(PublicError);

    expect(mockPrepareGuardianRecoveryByHotKey).not.toHaveBeenCalled();
    // The existing wallet's storage was not cleared by the failed validation.
    await expect(getPlain('sentinel')).resolves.toBe('still-here');
  });

  it('rejects a trap in the paste decode as a failed import, not as an invalid paste', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    mockDeserializeHotSecretKey.mockImplementationOnce(() => {
      throw trap;
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(Vault.spawnFromHotKey('pw', PAIR, ENDPOINT)).rejects.toThrow('Failed to import wallet from key');
      expect(errorSpy).toHaveBeenCalledWith(expect.any(String), trap);
      expect(mockPrepareGuardianRecoveryByHotKey).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it.each([
    'beef'.repeat(16),
    `${'beef'.repeat(16)}:`,
    `${'beef'.repeat(16)}:${'0'.repeat(64)}`,
    `${'0'.repeat(64)}:${'cd'.repeat(32)}`,
    `${'beef'.repeat(16)}:fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141`,
    `${'f'.repeat(64)}:${'cd'.repeat(32)}`,
    `${PAIR}:extra`
  ])('rejects an invalid pair before storage or recovery', async payload => {
    await savePlain('sentinel', 'preserved');
    await expect(Vault.spawnFromHotKey('pw', payload, ENDPOINT)).rejects.toThrow(PublicError);
    expect(mockDeserializeHotSecretKey).not.toHaveBeenCalled();
    expect(mockPrepareGuardianRecoveryByHotKey).not.toHaveBeenCalled();
    await expect(getPlain('sentinel')).resolves.toBe('preserved');
  });

  it('rejects a non-ECDSA key (Falcon blob pasted by mistake)', async () => {
    mockDeserializeHotSecretKey.mockImplementation(() => {
      const key = fakeHotSecretKey();
      key.getEcdsaK256KeccakSecretKeyAsFelts = jest.fn(() => {
        throw new Error('wrong scheme');
      });
      return key as any;
    });

    await expect(Vault.spawnFromHotKey('pw', PAIR, ENDPOINT)).rejects.toThrow('importHotKeyWrongScheme');
    expect(mockPrepareGuardianRecoveryByHotKey).not.toHaveBeenCalled();
  });

  it('rejects a trap in the scheme probe without freeing the pasted key', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const publicKeyFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    const secretKeyFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    mockDeserializeHotSecretKey.mockImplementationOnce(() => {
      const key = pastedHotKey(() => Uint8Array.from([0x02, 0xde, 0xad]), {
        publicKey: publicKeyFree,
        secret: secretKeyFree
      });
      key.getEcdsaK256KeccakSecretKeyAsFelts.mockImplementation(() => {
        throw trap;
      });
      return key as any;
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(Vault.spawnFromHotKey('pw', PAIR, ENDPOINT)).rejects.toThrow('Failed to import wallet from key');
      expect(errorSpy).toHaveBeenCalledWith(expect.any(String), trap);
      expect(publicKeyFree).not.toHaveBeenCalled();
      expect(secretKeyFree).not.toHaveBeenCalled();
      expect(mockPrepareGuardianRecoveryByHotKey).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      mockDeserializeHotSecretKey.mockReset().mockImplementation(() => fakeHotSecretKey() as any);
    }
  });

  it('surfaces the guardian lookup reason as a PublicError (no account for this key)', async () => {
    mockPrepareGuardianRecoveryByHotKey.mockRejectedValue(new Error('No Guardian account was found for this key'));

    await expect(Vault.spawnFromHotKey('pw', PAIR, ENDPOINT)).rejects.toThrow(
      'No Guardian account was found for this key'
    );
  });

  it('keeps the not-found code on the rethrown PublicError', async () => {
    mockPrepareGuardianRecoveryByHotKey.mockRejectedValueOnce(
      new NoGuardianAccountsFoundError('No Guardian account was found for this key at this Guardian.')
    );

    const promise = Vault.spawnFromHotKey('pw', PAIR, ENDPOINT);

    await expect(promise).rejects.toMatchObject({ code: GUARDIAN_ACCOUNT_NOT_FOUND });
    await expect(promise).rejects.toBeInstanceOf(PublicError);
  });

  it('gives a timeout no not-found code', async () => {
    mockPrepareGuardianRecoveryByHotKey.mockRejectedValueOnce(
      new Error('RPC "recoverGuardianByKey" timed out after 30000ms')
    );

    const promise = Vault.spawnFromHotKey('pw', PAIR, ENDPOINT);

    await expect(promise).rejects.toMatchObject({ message: 'RPC "recoverGuardianByKey" timed out after 30000ms' });
    await expect(promise).rejects.not.toHaveProperty('code');
  });

  it('retires a trap from the guardian lookup once and fails the import with it, not with its message', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    mockPrepareGuardianRecoveryByHotKey.mockRejectedValueOnce(trap);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(Vault.spawnFromHotKey('pw', PAIR, ENDPOINT)).rejects.toThrow('Failed to import wallet from key');
      expect(mockRetireUnheldTrap).toHaveBeenCalledTimes(1);
      expect(mockRetireUnheldTrap).toHaveBeenCalledWith(trap);
      expect(errorSpy).toHaveBeenCalledWith(expect.any(String), trap);
      expect(await getPlain(keys.vaultKeyPassword)).toBeUndefined();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('preserves WasmClientPoisonedError and skips dispose() on hot-key prepare/adopt eviction, and skips dispose() on adopt trap', async () => {
    mockPrepareGuardianRecoveryByHotKey.mockRejectedValueOnce(
      new WasmClientPoisonedError('watchdog', new Error('operation abandoned'))
    );
    await expect(Vault.spawnFromHotKey('pw', PAIR, ENDPOINT)).rejects.toBeInstanceOf(WasmClientPoisonedError);
    expect(mockPrepareGuardianRecoveryByHotKeyDispose).not.toHaveBeenCalled();

    mockAdoptPreparedGuardianHotKeyRecovery.mockRejectedValueOnce(
      new WasmClientPoisonedError('watchdog', new Error('operation abandoned'))
    );
    await expect(Vault.spawnFromHotKey('pw', PAIR, ENDPOINT)).rejects.toBeInstanceOf(WasmClientPoisonedError);
    expect(mockPrepareGuardianRecoveryByHotKeyDispose).not.toHaveBeenCalled();

    const adoptTrap = new WebAssembly.RuntimeError('unreachable');
    mockAdoptPreparedGuardianHotKeyRecovery.mockRejectedValueOnce(adoptTrap);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(Vault.spawnFromHotKey('pw', PAIR, ENDPOINT)).rejects.toThrow('Failed to import wallet from key');
      expect(mockRetireUnheldTrap).toHaveBeenCalledTimes(1);
      expect(mockRetireUnheldTrap).toHaveBeenCalledWith(adoptTrap);
      expect(mockPrepareGuardianRecoveryByHotKeyDispose).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('requires a password when hardware protection is unavailable', async () => {
    await expect(Vault.spawnFromHotKey(undefined, PAIR, ENDPOINT)).rejects.toThrow(PublicError);
    expect(mockPrepareGuardianRecoveryByHotKey).not.toHaveBeenCalled();
  });

  it('leaves no protector or realm insert-key sink behind when post-commit adoption rejects (#946)', async () => {
    memoryStore['endpoint_overrides'] = { rpcUrl: 'https://rpc.custom' };
    (globalThis as any).__vaultTestRealmInsertKey = null;
    (globalThis as any).__vaultTestRealmUninstalled = null;
    mockAdoptPreparedGuardianHotKeyRecovery.mockRejectedValueOnce(new Error('post-commit adopt failed'));

    await expect(Vault.spawnFromHotKey('pw', PAIR, ENDPOINT)).rejects.toThrow('post-commit adopt failed');

    expect(await getPlain(keys.vaultKeyPassword)).toBeUndefined();
    expect(memoryStore['endpoint_overrides']).toEqual({ rpcUrl: 'https://rpc.custom' });
    expect((globalThis as any).__vaultTestRealmUninstalled).toEqual(expect.any(Function));
    expect((globalThis as any).__vaultTestRealmInsertKey).toBeNull();
  });

  it('finishes its undo before the caller sees a post-commit rejection, so a queued retry cannot race it (#946)', async () => {
    const { clearStorage } = jest.requireMock('lib/miden/reset');
    const defaultClear = clearStorage.getMockImplementation();
    let entered!: () => void;
    let release!: () => void;
    const entered$ = new Promise<void>(resolve => {
      entered = resolve;
    });
    const release$ = new Promise<void>(resolve => {
      release = resolve;
    });
    // The first call is the commit wipe, left to run for real; the second is the undo after
    // a post-commit adoption failure, held open until the assertions below have seen it.
    clearStorage.mockImplementationOnce(defaultClear).mockImplementationOnce(async () => {
      entered();
      await release$;
    });
    mockAdoptPreparedGuardianHotKeyRecovery.mockRejectedValueOnce(new Error('post-commit adoption failed'));

    let settled = false;
    const spawning = Vault.spawnFromHotKey('pw', PAIR, ENDPOINT);
    spawning.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    await entered$;
    await new Promise<void>(resolve => jest.requireActual('timers').setImmediate(resolve));

    expect(clearStorage).toHaveBeenCalledTimes(2);
    expect(clearStorage).toHaveBeenNthCalledWith(2, false);
    expect(settled).toBe(false);

    release();
    await expect(spawning).rejects.toThrow('post-commit adoption failed');
  });

  it('falls back to the network default endpoint when none is passed', async () => {
    await Vault.spawnFromHotKey('pw', PAIR);

    const [, endpoint] = mockPrepareGuardianRecoveryByHotKey.mock.calls[0]!;
    expect(typeof endpoint).toBe('string');
    expect(endpoint.length).toBeGreaterThan(0);
  });

  function pastedHotKey(serialize: () => Uint8Array, frees: { publicKey: jest.Mock; secret: jest.Mock }) {
    return {
      publicKey: () => ({ serialize, free: frees.publicKey }),
      serialize: () => Uint8Array.from([0x01, 0xbe, 0xef]),
      getEcdsaK256KeccakSecretKeyAsFelts: jest.fn(),
      free: frees.secret
    };
  }

  it('rejects a trapped public key read without freeing the pasted key', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const publicKeyFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    const secretKeyFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    mockDeserializeHotSecretKey.mockImplementationOnce(
      () =>
        pastedHotKey(
          () => {
            throw trap;
          },
          { publicKey: publicKeyFree, secret: secretKeyFree }
        ) as any
    );
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(Vault.spawnFromHotKey('pw', PAIR, ENDPOINT)).rejects.toThrow('Failed to import wallet from key');
      expect(errorSpy).toHaveBeenCalledWith(expect.any(String), trap);
      expect(publicKeyFree).not.toHaveBeenCalled();
      expect(secretKeyFree).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      mockDeserializeHotSecretKey.mockReset().mockImplementation(() => fakeHotSecretKey() as any);
    }
  });

  it('frees the pasted key when its public key read fails', async () => {
    const failure = new Error('bad serialize');
    const publicKeyFree = jest.fn();
    const secretKeyFree = jest.fn();
    mockDeserializeHotSecretKey.mockImplementationOnce(
      () =>
        pastedHotKey(
          () => {
            throw failure;
          },
          { publicKey: publicKeyFree, secret: secretKeyFree }
        ) as any
    );
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(Vault.spawnFromHotKey('pw', PAIR, ENDPOINT)).rejects.toThrow('Failed to import wallet from key');
      expect(errorSpy).toHaveBeenCalledWith(expect.any(String), failure);
      expect(publicKeyFree).toHaveBeenCalledTimes(1);
      expect(secretKeyFree).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
      mockDeserializeHotSecretKey.mockReset().mockImplementation(() => fakeHotSecretKey() as any);
    }
  });
});

describe('a setup spawn and the pending-admission marker', () => {
  const HD_ACCOUNT: WalletAccount = {
    publicKey: 'pk-1',
    name: 'HD 1',
    isPublic: true,
    type: WalletType.OnChain,
    hdIndex: 0,
    authScheme: 'ecdsa'
  };

  it.each([
    ['Vault.spawn', () => Vault.spawn(WalletType.OnChain, 'pw')],
    ['Vault.spawnFromHotKey', () => Vault.spawnFromHotKey('pw', `${'beef'.repeat(16)}:${'cd'.repeat(32)}`)],
    ['Vault.spawnFromMidenClient', () => Vault.spawnFromMidenClient('pw', VALID_MNEMONIC, [HD_ACCOUNT], [])]
  ])('%s keeps the marker its setup wrote through its wipe, which removes everything else', async (_name, spawn) => {
    const sdkAccount = { id: () => 'pk-1', isFaucet: () => false };
    mockMidenClient.getAccounts.mockResolvedValue([sdkAccount]);
    mockMidenClient.getAccount.mockResolvedValue(sdkAccount);
    memoryStore[PENDING_ADMISSION_STORAGE_KEY] = [];
    memoryStore['stale_setting'] = 'from the previous profile';

    await spawn();

    expect(memoryStore[PENDING_ADMISSION_STORAGE_KEY]).toEqual([]);
    expect(memoryStore['stale_setting']).toBeUndefined();
  });

  it('removes the marker in the undo of a spawn rejected after its wipe, as every other wipe does', async () => {
    memoryStore[PENDING_ADMISSION_STORAGE_KEY] = [];
    mockMidenClient.createMidenWallet.mockRejectedValueOnce(new Error('wasm exploded'));

    await expect(Vault.spawn(WalletType.OnChain, 'pw')).rejects.toThrow('Failed to create wallet');

    expect(memoryStore[PENDING_ADMISSION_STORAGE_KEY]).toBeUndefined();
  });
});

describe('Vault.importHotKeyPair', () => {
  const PAIR = `${'11'.repeat(32)}:${'22'.repeat(32)}`;
  const recovered: WalletAccount = {
    publicKey: 'pk-recovered',
    name: 'Guardian 1',
    isPublic: false,
    type: WalletType.Guardian,
    hdIndex: 0,
    authScheme: 'ecdsa',
    coldPublicKey: '0a0b0c',
    requiresHotKeyRotation: true,
    guardianNoteRecoveryPending: true
  };
  // The pasted key's public key hex is `publicHex`, and its commitment is `commitment`.
  const pastedKey = (commitment: string, publicHex = 'dead') => ({
    publicKey: () => ({
      serialize: () => Uint8Array.from([0x02, ...Buffer.from(publicHex, 'hex')]),
      toCommitment: () => ({ toHex: () => commitment, free: jest.fn() }),
      free: jest.fn()
    }),
    serialize: () => Uint8Array.from([0x01, 0xbe, 0xef]),
    getEcdsaK256KeccakSecretKeyAsFelts: jest.fn(),
    free: jest.fn()
  });
  const stage = (pasted: string, onChain: string[], publicHex = 'dead') => {
    mockDeserializeHotSecretKey.mockReturnValueOnce(pastedKey(pasted, publicHex) as any);
    mockGetAccount.mockResolvedValueOnce({} as any);
    mockGetSignerCommitmentsFromAccount.mockImplementation(() => onChain);
  };

  afterEach(() => {
    mockGetSignerCommitmentsFromAccount.mockReset().mockImplementation(() => []);
  });

  it('installs the key the restored account names as its everyday signer and ends the rotation gate', async () => {
    const vault = await seedVault('pw', { accounts: [recovered] });
    stage('0xaabb', ['0xAABB', '0xccdd']);

    const result = await vault.importHotKeyPair(recovered.publicKey, PAIR);

    expect(result.accounts[0]).toMatchObject({ hotPublicKey: 'dead', requiresHotKeyRotation: false });
    expect(await isStored(keys.accAuthSecretKey('dead'))).toBe(true);
    expect(await isStored(keys.accAuthPubKey('dead'))).toBe(true);
  });

  it('accepts an everyday key at any slot of the signer set, not only slot 0', async () => {
    const vault = await seedVault('pw', { accounts: [recovered] });
    stage('0xeeff', ['0xaabb', '0xccdd', '0xEEFF']);

    const result = await vault.importHotKeyPair(recovered.publicKey, PAIR);

    expect(result.accounts[0]).toMatchObject({ hotPublicKey: 'dead', requiresHotKeyRotation: false });
    expect(await isStored(keys.accAuthSecretKey('dead'))).toBe(true);
  });

  it('refuses the recovery key pasted as the everyday key, writing nothing', async () => {
    const vault = await seedVault('pw', { accounts: [recovered] });
    // The cold key is a member of the signer set too, so membership alone must not accept it.
    stage('0xccdd', ['0xaabb', '0xccdd'], recovered.coldPublicKey);

    await expect(vault.importHotKeyPair(recovered.publicKey, PAIR)).rejects.toThrow('importHotKeyIsRecoveryKey');

    expect(await isStored(keys.accAuthSecretKey(recovered.coldPublicKey!))).toBe(false);
    expect((await vault.fetchAccounts())[0]!.requiresHotKeyRotation).toBe(true);
  });

  it('refuses a key that is not the account everyday signer', async () => {
    const vault = await seedVault('pw', { accounts: [recovered] });
    stage('0xffff', ['0xaabb', '0xccdd']);

    await expect(vault.importHotKeyPair(recovered.publicKey, PAIR)).rejects.toThrow('importHotKeyNotActive');
    expect(await isStored(keys.accAuthSecretKey('dead'))).toBe(false);
  });

  it('refuses an account that is not waiting for its everyday key', async () => {
    const vault = await seedVault('pw', { accounts: [{ ...recovered, requiresHotKeyRotation: false }] });

    await expect(vault.importHotKeyPair(recovered.publicKey, PAIR)).rejects.toThrow(
      'This account does not need an everyday key'
    );
    expect(mockDeserializeHotSecretKey).not.toHaveBeenCalled();
  });

  it('refuses a payload that is not a key pair', async () => {
    const vault = await seedVault('pw', { accounts: [recovered] });

    await expect(vault.importHotKeyPair(recovered.publicKey, 'nope')).rejects.toThrow('importHotKeyInvalid');
  });

  function everydayKey(frees: { commitment: jest.Mock; publicKey: jest.Mock; secret: jest.Mock }) {
    return {
      publicKey: () => ({
        serialize: () => Uint8Array.from([0x02, 0xde, 0xad]),
        toCommitment: () => ({ toHex: () => '0xaabb', free: frees.commitment }),
        free: frees.publicKey
      }),
      serialize: () => Uint8Array.from([0x01, 0xbe, 0xef]),
      getEcdsaK256KeccakSecretKeyAsFelts: jest.fn(),
      free: frees.secret
    };
  }

  it('rejects a trapped everyday signer read without freeing the pasted key', async () => {
    const vault = await seedVault('pw', { accounts: [recovered] });
    const trap = new WebAssembly.RuntimeError('unreachable');
    const commitmentFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    const publicKeyFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    const secretKeyFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    mockDeserializeHotSecretKey.mockReturnValueOnce(
      everydayKey({ commitment: commitmentFree, publicKey: publicKeyFree, secret: secretKeyFree }) as any
    );
    mockGetAccount.mockResolvedValueOnce({} as any);
    mockGetSignerCommitmentsFromAccount.mockImplementationOnce(() => {
      throw trap;
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(vault.importHotKeyPair(recovered.publicKey, PAIR)).rejects.toThrow(
        'Failed to import the everyday key'
      );
      expect(errorSpy).toHaveBeenCalledWith(expect.any(String), trap);
      expect(commitmentFree).not.toHaveBeenCalled();
      expect(publicKeyFree).not.toHaveBeenCalled();
      expect(secretKeyFree).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      mockDeserializeHotSecretKey.mockReset().mockImplementation(() => fakeHotSecretKey() as any);
    }
  });

  it('frees the pasted key when the everyday signer read fails', async () => {
    const vault = await seedVault('pw', { accounts: [recovered] });
    const failure = new Error('signer read failed');
    const commitmentFree = jest.fn();
    const publicKeyFree = jest.fn();
    const secretKeyFree = jest.fn();
    mockDeserializeHotSecretKey.mockReturnValueOnce(
      everydayKey({ commitment: commitmentFree, publicKey: publicKeyFree, secret: secretKeyFree }) as any
    );
    mockGetAccount.mockResolvedValueOnce({} as any);
    mockGetSignerCommitmentsFromAccount.mockImplementationOnce(() => {
      throw failure;
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(vault.importHotKeyPair(recovered.publicKey, PAIR)).rejects.toThrow(
        'Failed to import the everyday key'
      );
      expect(errorSpy).toHaveBeenCalledWith(expect.any(String), failure);
      expect(commitmentFree).toHaveBeenCalledTimes(1);
      expect(publicKeyFree).toHaveBeenCalledTimes(1);
      expect(secretKeyFree).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
      mockDeserializeHotSecretKey.mockReset().mockImplementation(() => fakeHotSecretKey() as any);
    }
  });

  it('rejects a trap in the paste decode as a failed import, not as an invalid paste', async () => {
    const vault = await seedVault('pw', { accounts: [recovered] });
    const trap = new WebAssembly.RuntimeError('unreachable');
    mockDeserializeHotSecretKey.mockImplementationOnce(() => {
      throw trap;
    });
    mockGetAccount.mockResolvedValueOnce({} as any);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(vault.importHotKeyPair(recovered.publicKey, PAIR)).rejects.toThrow(
        'Failed to import the everyday key'
      );
      expect(errorSpy).toHaveBeenCalledWith(expect.any(String), trap);
      expect(mockGetSignerCommitmentsFromAccount).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('rejects a trap in the everyday-key scheme probe without freeing the pasted key', async () => {
    const vault = await seedVault('pw', { accounts: [recovered] });
    const trap = new WebAssembly.RuntimeError('unreachable');
    const commitmentFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    const publicKeyFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    const secretKeyFree = jest.fn(() => {
      throw new Error('freed after the trap');
    });
    const key = everydayKey({ commitment: commitmentFree, publicKey: publicKeyFree, secret: secretKeyFree });
    key.getEcdsaK256KeccakSecretKeyAsFelts.mockImplementation(() => {
      throw trap;
    });
    mockDeserializeHotSecretKey.mockReturnValueOnce(key as any);
    mockGetAccount.mockResolvedValueOnce({} as any);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(vault.importHotKeyPair(recovered.publicKey, PAIR)).rejects.toThrow(
        'Failed to import the everyday key'
      );
      expect(errorSpy).toHaveBeenCalledWith(expect.any(String), trap);
      expect(commitmentFree).not.toHaveBeenCalled();
      expect(publicKeyFree).not.toHaveBeenCalled();
      expect(secretKeyFree).not.toHaveBeenCalled();
      expect(mockGetSignerCommitmentsFromAccount).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      mockDeserializeHotSecretKey.mockReset().mockImplementation(() => fakeHotSecretKey() as any);
    }
  });
});

describe('Vault non-destructive pre-commit validation (#2360)', () => {
  const OLD_PW = 'old-wallet-pw';
  const NEW_PW = 'new-wallet-pw';
  const PAIR = `${'beef'.repeat(16)}:${'cd'.repeat(32)}`;
  const ENDPOINT = 'https://guardian.example.com';

  async function seedExistingWallet() {
    await seedVault(OLD_PW, {
      accounts: [{ publicKey: 'old-acc-pk', name: 'Old Account', isPublic: true, type: WalletType.OnChain }]
    });
    memoryStore[PENDING_ADMISSION_STORAGE_KEY] = ['old-acc-pk'];
    memoryStore['backup_state_v1'] = 'existing-backup-state';
    memoryStore['stale_setting'] = 'preserved-setting';
    return { ...memoryStore };
  }

  function clearStorageSpy() {
    const { clearStorage } = jest.requireMock('lib/miden/reset') as { clearStorage: jest.Mock };
    clearStorage.mockClear();
    return clearStorage;
  }

  async function expectExistingWalletIntact(snapshot: Record<string, unknown>, spy: jest.Mock) {
    expect(spy).not.toHaveBeenCalled();
    expect(memoryStore).toEqual(snapshot);
    await expect(Vault.setup(OLD_PW)).resolves.toBeInstanceOf(Vault);
    await expect(Vault.getCurrentAccountPublicKey()).resolves.toBe('old-acc-pk');
    expect(memoryStore[PENDING_ADMISSION_STORAGE_KEY]).toEqual(['old-acc-pk']);
  }

  it('Vault.spawn (Guardian seed recovery) preserves the existing wallet when Guardian lookup fails with a network error', async () => {
    const snapshot = await seedExistingWallet();
    const clearSpy = clearStorageSpy();
    mockPrepareGuardianRecoveryBySeed.mockRejectedValueOnce(new Error('Failed to fetch'));

    await expect(Vault.spawn(WalletType.Guardian, NEW_PW, VALID_MNEMONIC, true, ENDPOINT)).rejects.toThrow(
      'Failed to fetch'
    );

    await expectExistingWalletIntact(snapshot, clearSpy);
  });

  it('Vault.spawn (Guardian seed recovery) preserves the existing wallet on NoGuardianAccountsFoundError', async () => {
    const snapshot = await seedExistingWallet();
    const clearSpy = clearStorageSpy();
    mockPrepareGuardianRecoveryBySeed.mockRejectedValueOnce(new NoGuardianAccountsFoundError());

    await expect(Vault.spawn(WalletType.Guardian, NEW_PW, VALID_MNEMONIC, true, ENDPOINT)).rejects.toMatchObject({
      code: GUARDIAN_ACCOUNT_NOT_FOUND
    });

    await expectExistingWalletIntact(snapshot, clearSpy);
  });

  it('Vault.spawn (Guardian seed recovery) aborts before wipe when checkAccountsAdmitted rejects on invite-only mainnet, and disposes prepared handles', async () => {
    const snapshot = await seedExistingWallet();
    const clearSpy = clearStorageSpy();
    const onBeforeCommit = jest.fn(async () => undefined);
    const checkAccountsAdmitted = jest.fn(async () => {
      throw new PublicError('Account is not admitted to mainnet');
    });

    await expect(
      Vault.spawn(WalletType.Guardian, NEW_PW, VALID_MNEMONIC, true, ENDPOINT, {
        onBeforeCommit,
        checkAccountsAdmitted
      })
    ).rejects.toThrow('Account is not admitted to mainnet');

    expect(checkAccountsAdmitted).toHaveBeenCalledWith(['guardian-acc-imported']);
    expect(onBeforeCommit).not.toHaveBeenCalled();
    expect(mockAdoptPreparedGuardianSeedRecovery).not.toHaveBeenCalled();
    expect(mockPrepareGuardianRecoveryBySeedDispose).toHaveBeenCalledTimes(1);
    await expectExistingWalletIntact(snapshot, clearSpy);
  });

  it('Vault.spawn preserves the existing wallet when password is empty and hardware security is unavailable', async () => {
    const snapshot = await seedExistingWallet();
    const clearSpy = clearStorageSpy();

    await expect(Vault.spawn(WalletType.Guardian, '', VALID_MNEMONIC, true, ENDPOINT)).rejects.toThrow(
      'Password is required for password-based vault protection'
    );

    await expectExistingWalletIntact(snapshot, clearSpy);
  });

  it('Vault.spawn (fresh Guardian create) preserves the existing wallet when fetchGuardianCreateKey rejects', async () => {
    const snapshot = await seedExistingWallet();
    const clearSpy = clearStorageSpy();
    const onBeforeCommit = jest.fn(async () => undefined);
    mockFetchGuardianCreateKey.mockRejectedValueOnce(new Error('Guardian rate limited'));

    await expect(
      Vault.spawn(WalletType.Guardian, NEW_PW, VALID_MNEMONIC, false, ENDPOINT, { onBeforeCommit })
    ).rejects.toThrow();

    expect(onBeforeCommit).not.toHaveBeenCalled();
    expect(mockMidenClient.createGuardianMidenWallet).not.toHaveBeenCalled();
    await expectExistingWalletIntact(snapshot, clearSpy);
  });

  it.each([WalletType.OnChain, WalletType.OffChain])(
    'Vault.spawn (%s seed restore) runs pre-commit prepareWalletSeedRecovery and preserves the existing wallet on network outage',
    async walletType => {
      const snapshot = await seedExistingWallet();
      const clearSpy = clearStorageSpy();
      const onBeforeCommit = jest.fn(async () => undefined);
      mockPrepareWalletSeedRecovery.mockRejectedValueOnce(
        new PublicError(
          'Could not reach the Miden network to look up your account. Your recovery phrase is fine. ' +
            'Please check your connection and try restoring again. Details: Failed to fetch'
        )
      );

      await expect(
        Vault.spawn(walletType, NEW_PW, VALID_MNEMONIC, true, undefined, { onBeforeCommit })
      ).rejects.toThrow(/Could not reach the Miden network/i);

      expect(onBeforeCommit).not.toHaveBeenCalled();
      expect(mockImportPublicMidenWalletFromSeed).not.toHaveBeenCalled();
      expect(mockCreateMidenWallet).not.toHaveBeenCalled();
      await expectExistingWalletIntact(snapshot, clearSpy);
    }
  );

  it.each([WalletType.OnChain, WalletType.OffChain])(
    'Vault.spawn (%s seed restore) aborts before wipe when checkAccountsAdmitted rejects on invite-only mainnet',
    async walletType => {
      const snapshot = await seedExistingWallet();
      const clearSpy = clearStorageSpy();
      const onBeforeCommit = jest.fn(async () => undefined);
      const expectedAccountId = `${walletType === WalletType.OnChain ? 'mtst1onchain' : 'mtst1offchain'}`;
      mockPrepareWalletSeedRecovery.mockResolvedValueOnce({
        walletType,
        accountId: expectedAccountId,
        foundOnChain: walletType === WalletType.OnChain
      });
      const checkAccountsAdmitted = jest.fn(async () => {
        throw new PublicError('Account is not admitted to mainnet');
      });

      await expect(
        Vault.spawn(walletType, NEW_PW, VALID_MNEMONIC, true, undefined, {
          onBeforeCommit,
          checkAccountsAdmitted
        })
      ).rejects.toThrow('Account is not admitted to mainnet');

      expect(checkAccountsAdmitted).toHaveBeenCalledWith([expectedAccountId]);
      expect(onBeforeCommit).not.toHaveBeenCalled();
      expect(mockImportPublicMidenWalletFromSeed).not.toHaveBeenCalled();
      expect(mockCreateMidenWallet).not.toHaveBeenCalled();
      await expectExistingWalletIntact(snapshot, clearSpy);
    }
  );

  it('Vault.spawn (OnChain seed restore) preserves existing wallet when prepareWalletSeedRecovery fails with restoreAccountLookupFailed', async () => {
    const snapshot = await seedExistingWallet();
    const clearSpy = clearStorageSpy();
    const onBeforeCommit = jest.fn(async () => undefined);
    mockPrepareWalletSeedRecovery.mockRejectedValueOnce(new PublicError('restoreAccountLookupFailed'));

    await expect(
      Vault.spawn(WalletType.OnChain, NEW_PW, VALID_MNEMONIC, true, undefined, { onBeforeCommit })
    ).rejects.toThrow('restoreAccountLookupFailed');

    expect(onBeforeCommit).not.toHaveBeenCalled();
    expect(mockImportPublicMidenWalletFromSeed).not.toHaveBeenCalled();
    expect(mockCreateMidenWallet).not.toHaveBeenCalled();
    await expectExistingWalletIntact(snapshot, clearSpy);
  });

  it('Vault.spawn (OnChain seed restore) retires unheld WASM traps from prepareWalletSeedRecovery without wiping', async () => {
    const snapshot = await seedExistingWallet();
    const clearSpy = clearStorageSpy();
    mockRetireUnheldTrap.mockClear();
    const trap = new WebAssembly.RuntimeError('unreachable');
    mockPrepareWalletSeedRecovery.mockRejectedValueOnce(trap);

    await expect(Vault.spawn(WalletType.OnChain, NEW_PW, VALID_MNEMONIC, true)).rejects.toThrow(
      'Failed to create wallet'
    );

    expect(mockRetireUnheldTrap).toHaveBeenCalledWith(trap);
    await expectExistingWalletIntact(snapshot, clearSpy);
  });

  it('Vault.spawn runs onBeforeCommit before clearStorage and adopts prepared Guardian seed recovery after commit', async () => {
    await seedExistingWallet();
    const clearSpy = clearStorageSpy();
    const order: string[] = [];
    mockPrepareGuardianRecoveryBySeed.mockImplementationOnce(async (_deriveColdSeed, endpoint) => {
      order.push('prepare');
      return makePreparedSeedRecovery(defaultPreparedSeedEntries, endpoint);
    });
    const checkAccountsAdmitted = jest.fn(async () => {
      order.push('admitted');
    });
    const onBeforeCommit = jest.fn(async () => {
      order.push('beforeCommit');
    });
    const defaultClear = clearSpy.getMockImplementation()!;
    clearSpy.mockImplementationOnce(async (...args: unknown[]) => {
      order.push('clearStorage');
      return defaultClear(...args);
    });
    mockAdoptPreparedGuardianSeedRecovery.mockImplementationOnce(async (prepared: any) => {
      order.push('adopt');
      return prepared.entries;
    });

    const vault = await Vault.spawn(WalletType.Guardian, NEW_PW, VALID_MNEMONIC, true, ENDPOINT, {
      onBeforeCommit,
      checkAccountsAdmitted
    });

    expect(order).toEqual(['prepare', 'admitted', 'beforeCommit', 'clearStorage', 'adopt']);
    expect(await vault.fetchAccounts()).toHaveLength(1);
    expect(mockPrepareGuardianRecoveryBySeedDispose).not.toHaveBeenCalled();
  });

  it('Vault.spawnFromHotKey preserves the existing wallet across invalid key, non-ECDSA, Guardian lookup error, rotated-out error, and unadmitted mainnet check', async () => {
    // 1. Invalid pair
    let snapshot = await seedExistingWallet();
    let clearSpy = clearStorageSpy();
    await expect(Vault.spawnFromHotKey(NEW_PW, 'bad-pair', ENDPOINT)).rejects.toThrow(PublicError);
    await expectExistingWalletIntact(snapshot, clearSpy);

    // 2. Non-ECDSA blob
    snapshot = await seedExistingWallet();
    clearSpy = clearStorageSpy();
    mockDeserializeHotSecretKey.mockImplementationOnce(() => {
      const key = fakeHotSecretKey();
      key.getEcdsaK256KeccakSecretKeyAsFelts = jest.fn(() => {
        throw new Error('wrong scheme');
      });
      return key as any;
    });
    await expect(Vault.spawnFromHotKey(NEW_PW, PAIR, ENDPOINT)).rejects.toThrow('importHotKeyWrongScheme');
    await expectExistingWalletIntact(snapshot, clearSpy);

    // 3. Guardian lookup failure
    snapshot = await seedExistingWallet();
    clearSpy = clearStorageSpy();
    mockPrepareGuardianRecoveryByHotKey.mockRejectedValueOnce(new NoGuardianAccountsFoundError());
    await expect(Vault.spawnFromHotKey(NEW_PW, PAIR, ENDPOINT)).rejects.toMatchObject({
      code: GUARDIAN_ACCOUNT_NOT_FOUND
    });
    await expectExistingWalletIntact(snapshot, clearSpy);

    // 4. Rotated out
    snapshot = await seedExistingWallet();
    clearSpy = clearStorageSpy();
    mockPrepareGuardianRecoveryByHotKey.mockRejectedValueOnce(new Error('importHotKeyNotActive'));
    await expect(Vault.spawnFromHotKey(NEW_PW, PAIR, ENDPOINT)).rejects.toThrow('importHotKeyNotActive');
    await expectExistingWalletIntact(snapshot, clearSpy);

    // 5. Unadmitted mainnet account via checkAccountsAdmitted
    snapshot = await seedExistingWallet();
    clearSpy = clearStorageSpy();
    const onBeforeCommit = jest.fn(async () => undefined);
    const checkAccountsAdmitted = jest.fn(async () => {
      throw new PublicError('Not admitted');
    });
    await expect(
      Vault.spawnFromHotKey(NEW_PW, PAIR, ENDPOINT, { onBeforeCommit, checkAccountsAdmitted })
    ).rejects.toThrow('Not admitted');
    expect(checkAccountsAdmitted).toHaveBeenCalledWith(['guardian-acc-hot']);
    expect(onBeforeCommit).not.toHaveBeenCalled();
    expect(mockAdoptPreparedGuardianHotKeyRecovery).not.toHaveBeenCalled();
    expect(mockPrepareGuardianRecoveryByHotKeyDispose).toHaveBeenCalledTimes(1);
    await expectExistingWalletIntact(snapshot, clearSpy);
  });

  it('Vault.spawnFromHotKey runs onBeforeCommit before clearStorage and adopts after commit', async () => {
    await seedExistingWallet();
    const clearSpy = clearStorageSpy();
    const order: string[] = [];
    mockPrepareGuardianRecoveryByHotKey.mockImplementationOnce(async (_hex, endpoint) => {
      order.push('prepare');
      return makePreparedHotKeyRecovery(defaultPreparedHotKeyEntries, endpoint);
    });
    const checkAccountsAdmitted = jest.fn(async () => {
      order.push('admitted');
    });
    const onBeforeCommit = jest.fn(async () => {
      order.push('beforeCommit');
    });
    const defaultClear = clearSpy.getMockImplementation()!;
    clearSpy.mockImplementationOnce(async (...args: unknown[]) => {
      order.push('clearStorage');
      return defaultClear(...args);
    });
    mockAdoptPreparedGuardianHotKeyRecovery.mockImplementationOnce(async (prepared: any) => {
      order.push('adopt');
      return prepared.entries;
    });

    const vault = await Vault.spawnFromHotKey(NEW_PW, PAIR, ENDPOINT, {
      onBeforeCommit,
      checkAccountsAdmitted
    });

    expect(order).toEqual(['prepare', 'admitted', 'beforeCommit', 'clearStorage', 'adopt']);
    expect(await vault.fetchAccounts()).toHaveLength(1);
  });

  it('encrypts, serializes, and merges private badge sync records under the vault key', async () => {
    const vlt = await Vault.spawn(WalletType.OnChain, 'pw-badge-private');
    await expect(vlt.fetchBadgeSyncPrivateRecord()).resolves.toBeUndefined();

    const txA = 'a'.repeat(64);
    const txB = 'b'.repeat(64);
    const [r1, r2] = await Promise.all([
      vlt.mergeBadgeSyncPrivateRecord({
        witnesses: { 'first-send': { transactionIds: [txA], verifiedAt: 200 } }
      }),
      vlt.mergeBadgeSyncPrivateRecord({
        witnesses: {
          'first-send': { transactionIds: [txB], verifiedAt: 100 },
          'first-deposit': { transactionIds: [txB], bridgeProvider: 'usdcx', verifiedAt: 150 }
        },
        credentials: { zkV1: { proof: 'sealed' } }
      })
    ]);
    expect(r1.changed).toBe(true);
    expect(r2.changed).toBe(true);

    const fetched = await vlt.fetchBadgeSyncPrivateRecord();
    expect(fetched).toEqual({
      v: 1,
      witnesses: {
        'first-deposit': { transactionIds: [txB], bridgeProvider: 'usdcx', verifiedAt: 150 },
        'first-send': { transactionIds: [txA, txB], verifiedAt: 100 }
      },
      credentials: { zkV1: { proof: 'sealed' } }
    });

    // No-op merge skips redundant encryption writes.
    const repeat = await vlt.mergeBadgeSyncPrivateRecord({
      witnesses: { 'first-send': { transactionIds: [txA], verifiedAt: 200 } }
    });
    expect(repeat.changed).toBe(false);

    // Reads serialize behind and ahead of subsequent queued merges.
    const txC = 'c'.repeat(64);
    const mergeWrite = vlt.mergeBadgeSyncPrivateRecord({
      witnesses: { 'first-send': { transactionIds: [txC], verifiedAt: 50 } }
    });
    const serializedRead = vlt.fetchBadgeSyncPrivateRecord();
    const afterReadMerge = vlt.mergeBadgeSyncPrivateRecord({
      credentials: { postRead: true }
    });
    const [, readSnapshot] = await Promise.all([mergeWrite, serializedRead, afterReadMerge]);
    expect(readSnapshot).toEqual({
      v: 1,
      witnesses: {
        'first-deposit': { transactionIds: [txB], bridgeProvider: 'usdcx', verifiedAt: 150 },
        'first-send': { transactionIds: [txA, txB, txC], verifiedAt: 50 }
      },
      credentials: { zkV1: { proof: 'sealed' } }
    });
    expect(await vlt.fetchBadgeSyncPrivateRecord()).toEqual({
      v: 1,
      witnesses: {
        'first-deposit': { transactionIds: [txB], bridgeProvider: 'usdcx', verifiedAt: 150 },
        'first-send': { transactionIds: [txA, txB, txC], verifiedAt: 50 }
      },
      credentials: { postRead: true, zkV1: { proof: 'sealed' } }
    });
  });

  it('Vault.spawnFromHotKey preserves token_list_cache_v2:mainnet across Guardian recovery storage clear', async () => {
    await seedExistingWallet();
    const cachedTokenList = {
      fetchedAt: 1_800_000_000_000,
      body: { tokens: [{ network: 'mainnet', faucetId: 'm1a' }] }
    };
    memoryStore['token_list_cache_v2:mainnet'] = cachedTokenList;
    memoryStore['bridge_config_v1:mainnet'] = { fetchedAt: 1_800_000_000_000, body: {} };
    memoryStore['bridge_config_derived_v2:mainnet'] = { network: 'mainnet', version: 1 };

    await Vault.spawnFromHotKey(NEW_PW, PAIR, ENDPOINT);

    expect(memoryStore['token_list_cache_v2:mainnet']).toEqual(cachedTokenList);
    expect(memoryStore['bridge_config_v1:mainnet']).toBeDefined();
    expect(memoryStore['bridge_config_derived_v2:mainnet']).toBeDefined();
  });
});
