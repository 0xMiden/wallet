import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { hashAuthorization, recoverAuthorizationAddress } from 'viem/utils';
import type { Runtime } from 'webextension-polyfill';

import { MidenDAppMessageType, type MidenDAppRequest } from 'lib/adapter/types';
import { ALERTS_STORE_STORAGE_KEY } from 'lib/alerts/constants';
import type { BackupSignalReason } from 'lib/backup/adopt-signal';
import { onBackupStorageCleared } from 'lib/backup/state';
import { BADGE_STORAGE_KEY, type BadgeId, type BadgeWitness } from 'lib/badges/types';
import { batchNonceOf, buildFeeCall, type BatchCall } from 'lib/evm-relay/batch';
import {
  SEPOLIA_CALIBUR_PIN,
  TEST_ERC20,
  TEST_EXECUTOR,
  TEST_FEE_RECIPIENT,
  TEST_TARGET
} from 'lib/evm-relay/batch/testing';
import { getMessage } from 'lib/i18n';
import { getAccountsWriteQueue } from 'lib/miden/back/accounts-write-queue';
import { PublicError } from 'lib/miden/back/defaults';
import { buildShareUrlsForSecretBundle } from 'lib/miden/claim-links/lifecycle';
import type { BuildClaimPacketCreateInput } from 'lib/miden/claim-links/types';
import { ITransactionStatus, SendTransaction } from 'lib/miden/db/types';
import { planRelaySignature } from 'lib/miden/relay-key/sign-rules';
import { claimPackets, spendingLimits, transactions } from 'lib/miden/repo';
import { clearStorage, PENDING_ADMISSION_STORAGE_KEY, SETUP_WIPE_KEPT_KEYS } from 'lib/miden/reset';
import { createSpendingLimitAuthorization } from 'lib/miden/spending-limits/authorization';
import {
  SpendingLimitAuthorizationRequiredError,
  SpendingLimitPriceUnavailableError
} from 'lib/miden/spending-limits/types';
import { resolveSpendsUsd } from 'lib/miden/spending-limits/valuation';
import {
  clearVerifiedStorageFailure,
  getWalletStorageFailure,
  markWalletStorageUnavailable
} from 'lib/miden/storage-health';
import { NoteTypeEnum } from 'lib/miden/types';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import type { RelayChainConfig } from 'lib/remote-config/schema';
import {
  type BackupRefreshOutcome,
  type BackupRefreshReason,
  type RelaySignRequest,
  EstimateUsdcxBurnFeeRequest,
  type UsdcxBurnFeeEstimate,
  WalletMessageType,
  WalletStatus
} from 'lib/shared/types';
import { sendEvent } from 'lib/telemetry/sink';
import { WalletType } from 'screens/onboarding/types';

import {
  DAppQueueDeadlineError,
  getFrontState,
  lock,
  unlock,
  platformUnlock,
  provideRecoverySeed,
  registerNewWallet,
  registerPerpsLockListener,
  registerShieldResetListener,
  registerWalletFromHotKey,
  removeSeedPhrase,
  registerImportedWallet,
  updateCurrentAccount,
  editAccount,
  updateSettings,
  signTransaction,
  signRelay,
  getAuthSecretKey,
  setGuardianOperatorCommitment,
  setGuardianSyncStatus,
  startGuardianRecovery,
  checkGuardianDrift,
  applyUserGuardianEndpoint,
  revertGuardianEndpointAfterDiscard,
  getAllDAppSessions,
  getCurrentAccount,
  createHDAccount,
  processDApp,
  init,
  isDAppEnabled,
  revealMnemonic,
  exportWalletBackupMaterial,
  removeDAppSession,
  decryptCiphertexts,
  exportAccountFile,
  revealViewKey,
  revealPrivateKey,
  revealHotKey,
  revealPublicKey,
  removeAccount,
  importAccount,
  importMnemonicAccount,
  importFundraiserAccount,
  importWatchOnlyAccount,
  handleReportTelemetryEvent,
  estimateUsdcxBurnFee,
  getSpendingLimit,
  saveSpendingLimit,
  assessOutgoingSpendingLimit,
  getStrictAuthenticationProtectors,
  verifyStrictActionAuthentication,
  swapHotKey,
  importHotKeyPair,
  refreshBackup,
  deleteBackup,
  getAlertsPublicKey,
  signAlertsLogin,
  getAlertsE2eePublicKey,
  decryptAlertEnvelope,
  stageEphemeralClaimSecret,
  buildClaimPacketCreate,
  getClaimPacketSyncHeight
} from './actions';
import { midenClientProxy } from './miden-client-proxy';
import packageJson from '../../../../package.json';
import {
  clearEphemeralClaimSecrets,
  peekEphemeralClaimSecret,
  popNextEphemeralClaimCandidate
} from '../claim-links/ephemeral-secrets';

jest.mock('lib/miden/spending-limits/valuation', () => ({ resolveSpendsUsd: jest.fn() }));

const mockEstimateUsdcxBurnFeeReserve = jest.fn<Promise<UsdcxBurnFeeEstimate>, [string, number]>();
jest.mock('lib/usdcx/burn-fee', () => ({
  estimateUsdcxBurnFeeReserve: (accountPublicKey: string, destinationChainId: number) =>
    mockEstimateUsdcxBurnFeeReserve(accountPublicKey, destinationChainId)
}));

// The relay sign action reads its config through these. A test sets them; the default is "no relay".
const mockInitBridgeConfig = jest.fn();
const mockGetRelayChain = jest.fn<RelayChainConfig | null, [number]>(() => null);
jest.mock('lib/remote-config/runtime', () => {
  const actual = jest.requireActual('lib/remote-config/runtime');
  return {
    ...actual,
    initBridgeConfig: async () => {
      mockInitBridgeConfig();
      return actual.getBridgeConfigSnapshot();
    }
  };
});
jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual('lib/remote-config/values'),
  getRelayChain: (chainId: number) => mockGetRelayChain(chainId)
}));

const mockedResolve = jest.mocked(resolveSpendsUsd);
let mockOwnerConnected = true;
jest.mock('lib/miden/back/defaults', () => ({
  ...jest.requireActual('lib/miden/back/defaults'),
  intercom: { isConnected: () => mockOwnerConnected }
}));

// Create mock vault instance
const mockRedeemAccess = jest.fn<Promise<'granted' | 'rejected'>, [string, { accountId: string; rpcUrl: string }]>();
const mockAdmitted = jest.fn<Promise<boolean>, [string]>();
jest.mock('lib/mainnet-access', () => ({
  redeemMainnetAccessCode: (code: string, target: { accountId: string; rpcUrl: string }) =>
    mockRedeemAccess(code, target),
  isMainnetAccountAdmitted: (accountId: string) => mockAdmitted(accountId)
}));

// The endpoint override a case sets; null leaves the build network's defaults.
let mockEndpointOverride: { rpcUrl: string; networkName: MIDEN_NETWORK_NAME } | null = null;
const mockLoadEndpointOverrides = jest.fn();
jest.mock('lib/miden-chain/effective-endpoints', () => {
  const actual = jest.requireActual('lib/miden-chain/effective-endpoints');
  return {
    ...actual,
    loadEndpointOverrides: () => {
      mockLoadEndpointOverrides();
      return actual.loadEndpointOverrides();
    },
    getEffectiveRpcUrl: () => mockEndpointOverride?.rpcUrl ?? actual.getEffectiveRpcUrl(),
    getEffectiveNetworkName: () => mockEndpointOverride?.networkName ?? actual.getEffectiveNetworkName()
  };
});

const mockVault = {
  storageJournal: { read: jest.fn(), retain: jest.fn().mockResolvedValue(undefined) },
  fetchSeedPhraseStatus: jest.fn().mockResolvedValue('stored'),
  provideRecoverySeed: jest.fn(),
  fetchAccounts: jest.fn(),
  fetchSettings: jest.fn(),
  getCurrentAccount: jest.fn(),
  setCurrentAccount: jest.fn(),
  isOwnMnemonic: jest.fn(),
  createHDAccount: jest.fn(),
  editAccountName: jest.fn(),
  updateSettings: jest.fn(),
  signTransaction: jest.fn(),
  getAuthSecretKey: jest.fn(),
  importAccountFromPrivateKey: jest.fn(),
  setGuardianEndpoint: jest.fn(),
  setGuardianOperatorCommitment: jest.fn(),
  setGuardianSyncStatus: jest.fn(),
  updateGuardianBinding: jest.fn(),
  swapHotKey: jest.fn(),
  importHotKeyPair: jest.fn(),
  signRelayDigest: jest.fn(),
  retire: jest.fn(),
  insertKeySink: jest.fn(),
  alertsPublicKey: jest.fn(),
  signWithAlertsKey: jest.fn(),
  alertsE2eePublicKey: jest.fn(),
  decryptAlertEnvelope: jest.fn(),
  saveClaimPacketSecret: jest.fn(async () => undefined),
  getClaimPacketSecret: jest.fn(),
  discardUnqueuedClaimPacketSecret: jest.fn(async () => undefined),
  mergeBadgeSyncPrivateRecord: jest.fn(async () => ({
    record: { v: 1, witnesses: {}, credentials: {} },
    changed: true
  }))
};

// A spawned vault whose first read fails, so the action never publishes it.
const unpublishableVault = () => ({
  fetchAccounts: jest.fn().mockRejectedValue(new Error('account read failed')),
  fetchSettings: jest.fn(),
  getCurrentAccount: jest.fn(),
  isOwnMnemonic: jest.fn(),
  retire: jest.fn()
});

// Mock store callbacks
const mockInited = jest.fn();
const mockLocked = jest.fn();
const mockAccountsUpdated = jest.fn();
const mockSettingsUpdated = jest.fn();
const mockCurrentAccountUpdated = jest.fn();

// Mock store state
let mockStoreState = {
  inited: true,
  status: WalletStatus.Ready,
  accounts: [],
  currentAccount: null,
  networks: [],
  settings: null,
  ownMnemonic: null
};

// The realm keystore (#878): init installs the signer; lock retires the vault, which uninstalls its sink.
// The store's real `locked` drops the vault and the Ready status, so an action that
// needs the vault it locks must read it first; the mock models that transition.
mockLocked.mockImplementation(() => {
  mockStoreState.status = WalletStatus.Locked;
  delete (mockStoreState as { vault?: unknown }).vault;
});

const mockHold = {};
const mockExportAccountFile = jest.fn();
const mockGetMidenClient = jest.fn();
const mockAssertWasmHoldCurrent = jest.fn();
let mockRunsWasmInThisRealm = true;
jest.mock('./miden-client-proxy', () =>
  Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(jest.requireActual('./miden-client-proxy')),
      runsWasmInThisRealm: { value: () => mockRunsWasmInThisRealm }
    }
  )
);

const mockWithWasmClientLock = jest.fn();
const mockClearStagedIMessagePackets = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
jest.mock('lib/miden/claim-links/share', () => ({
  clearStagedIMessagePackets: () => mockClearStagedIMessagePackets()
}));

let mockRealmGetKey: ((key: Uint8Array) => Promise<Uint8Array | null | undefined>) | null = null;
const mockInstallRealmKeystore = jest.fn();
const mockUninstallRealmKeystore = jest.fn();
jest.mock('lib/miden/sdk/miden-client', () => ({
  ...jest.requireActual('lib/miden/sdk/miden-client'),
  assertWasmHoldCurrent: (...a: unknown[]) => mockAssertWasmHoldCurrent(...a),
  getMidenClient: (...a: unknown[]) => mockGetMidenClient(...a),
  installRealmKeystore: (...a: unknown[]) => mockInstallRealmKeystore(...a),
  uninstallRealmKeystore: (...a: unknown[]) => mockUninstallRealmKeystore(...a),
  withWasmClientLock: (...a: unknown[]) => mockWithWasmClientLock(...a)
}));

jest.mock('lib/miden/back/guardian-drift', () => ({
  resolveGuardianDrift: jest.fn(),
  applyUserGuardianEndpoint: jest.fn(),
  revertGuardianEndpointAfterDiscard: jest.fn()
}));

jest.mock('lib/miden/back/guardian-recovery', () => ({
  maybeStartGuardianRecovery: jest.fn(),
  releaseGuardianRecoveriesOnLock: jest.fn()
}));

// The encrypted backup is the network boundary of these actions: each action only names the event.
const mockRunBackupRefresh = jest.fn<Promise<BackupRefreshOutcome>, [BackupRefreshReason, unknown?]>();
const mockDeleteBackupProfile = jest.fn<Promise<BackupRefreshOutcome>, []>();
const mockOnBackupLock = jest.fn<void, []>();
jest.mock('lib/backup/refresh', () => ({
  runBackupRefresh: (reason: BackupRefreshReason, badgeSyncToken?: unknown) =>
    badgeSyncToken === undefined ? mockRunBackupRefresh(reason) : mockRunBackupRefresh(reason, badgeSyncToken),
  deleteBackupProfile: () => mockDeleteBackupProfile(),
  onBackupLock: () => mockOnBackupLock(),
  captureBadgeSyncToken: () => {
    const { backupStorageEpoch } = jest.requireActual<typeof import('lib/backup/state')>('lib/backup/state');
    return { generation: 0, storageEpoch: backupStorageEpoch() };
  }
}));

const mockInstallBackupSignalHandler = jest.fn<
  void,
  [
    | ((
        reason: BackupSignalReason,
        badgeWitnesses?: Partial<Record<BadgeId, BadgeWitness>>
      ) => Promise<BackupRefreshOutcome> | BackupRefreshOutcome | void)
    | null
  ]
>();
jest.mock('lib/backup/adopt-signal', () => ({
  installBackupSignalHandler: (
    next:
      | ((
          reason: BackupSignalReason,
          badgeWitnesses?: Partial<Record<BadgeId, BadgeWitness>>
        ) => Promise<BackupRefreshOutcome> | BackupRefreshOutcome | void)
      | null
  ) => mockInstallBackupSignalHandler(next)
}));

const mockVaultGetKey = jest.fn();
const mockWithAccountFileKeyReader = jest.fn();
jest.mock('lib/miden/back/vault', () => ({
  Vault: {
    isExist: jest.fn(),
    spawn: jest.fn(),
    spawnFromHotKey: jest.fn(),
    setup: jest.fn(),
    setupWithPlatformCredential: jest.fn(),
    revealMnemonic: jest.fn(),
    exportWalletBackupMaterial: jest.fn(),
    revealPrivateKey: jest.fn(),
    // A jest.fn wrapping a LAZY forwarder: the factory is hoisted above the const, so referencing
    // it directly is a TDZ error, but a plain arrow is not a mock and the suite-wide
    // Object.values(Vault).forEach(m => m.mockClear()) then throws on it.
    withAccountFileKeyReader: jest.fn((...a: unknown[]) => mockWithAccountFileKeyReader(...a)),
    spawnFromMidenClient: jest.fn(),
    getCurrentAccountPublicKey: jest.fn(),
    hasHardwareProtector: jest.fn(),
    hasPasswordProtector: jest.fn(),
    verifyProtector: jest.fn()
  }
}));

const mockUnlocked = jest.fn();

const mockDiscardRevealApproval = jest.fn(async (..._args: unknown[]) => {});
jest.mock('lib/biometric', () => ({
  discardRevealApproval: (...args: unknown[]) => mockDiscardRevealApproval(...args)
}));

jest.mock('./store', () => {
  const actual = jest.requireActual<typeof import('./store')>('./store');
  return {
    store: {
      getState: jest.fn(() => mockStoreState)
    },
    isUnlocked: jest.fn(actual.isUnlocked),
    toFront: jest.fn(state => state),
    inited: jest.fn((...args: any[]) => mockInited(...args)),
    locked: jest.fn((...args: any[]) => mockLocked(...args)),
    unlocked: jest.fn((...args: any[]) => mockUnlocked(...args)),
    accountsUpdated: jest.fn((...args: any[]) => mockAccountsUpdated(...args)),
    settingsUpdated: jest.fn((...args: any[]) => mockSettingsUpdated(...args)),
    currentAccountUpdated: jest.fn((...args: any[]) => mockCurrentAccountUpdated(...args)),
    seedPhraseStatusUpdated: jest.fn(),
    withInited: jest.fn(async fn => fn()),
    withUnlocked: jest.fn(async fn => fn({ vault: mockVault }))
  };
});

jest.mock('./dapp', () => ({
  dappDebug: jest.fn(),
  getAllDApps: jest.fn(),
  removeDApp: jest.fn(),
  getCurrentPermission: jest.fn(),
  requestPermission: jest.fn(),
  requestDisconnect: jest.fn(),
  requestTransaction: jest.fn(),
  requestSendTransaction: jest.fn(),
  requestConsumeTransaction: jest.fn(),
  requestPrivateNotes: jest.fn(),
  requestSign: jest.fn(),
  requestAssets: jest.fn(),
  requestImportPrivateNote: jest.fn(),
  requestConsumableNotes: jest.fn(),
  requestGuardianInfo: jest.fn(),
  requestGuardianAuth: jest.fn(),
  requestMultisigProposalApproval: jest.fn(),
  requestLoginKey: jest.fn(),
  requestLoginSign: jest.fn(),
  waitForTransaction: jest.fn()
}));

// The failed-restore undo reaches `storage.local.remove` through clearStorage; without it
// the undo throws inside a finally and masks the failure it was undoing.
const mockStorageRemove = jest.fn().mockResolvedValue(undefined);
const mockStorageSet = jest.fn().mockResolvedValue(undefined);

jest.mock('webextension-polyfill', () => {
  // One object behind both views: consumers read `default ?? module`, and a test
  // that steers `storage.local.get` must steer the same mock either way.
  const storage = {
    local: {
      get: jest.fn().mockResolvedValue({ DAppEnabled: true }),
      set: (...args: unknown[]) => mockStorageSet(...args),
      // A storage reset lists the keys (`get(null)`) and removes all but the kept ones, so the
      // failed-restore undo reaches `remove` through clearStorage.
      remove: (...args: unknown[]) => mockStorageRemove(...args)
    }
  };
  const runtime = { onMessage: { addListener: jest.fn() } };
  return { __esModule: true, default: { storage, runtime }, storage, runtime };
});

// `unlock`'s seed-removal resume and the explicit `removeSeedPhrase` both take
// the generate-transactions-loop lock. jsdom's `navigator` is non-configurable,
// so attach `.locks` to whatever object it already is. `lockResult` null models
// the loop already holding it. A request without options (the reset's badge
// storage turn) waits for its lock, so it is always granted one.
let nextLockGate: (() => Promise<void>) | null = null;
let mockLocksRequest: jest.Mock;
const installNavigatorLocksMock = (lockResult: unknown = {}) => {
  const nav = (globalThis as unknown as { navigator?: object }).navigator || {};
  mockLocksRequest = jest.fn(async (_name: string, optsOrCb: unknown, cb?: (l: unknown) => unknown) => {
    const gate = nextLockGate;
    nextLockGate = null;
    if (gate) await gate();
    return typeof optsOrCb === 'function' ? optsOrCb({}) : cb?.(lockResult);
  });
  Object.defineProperty(nav, 'locks', {
    value: {
      request: mockLocksRequest
    },
    writable: true,
    configurable: true
  });
};
installNavigatorLocksMock();

describe('actions', () => {
  let consoleLogSpy: jest.SpyInstance;

  beforeEach(() => {
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    // Reset only the mocks we care about, not the module mocks. The static
    // `Vault.*` mocks belong in here too: they live on the module factory, not on
    // `mockVault`, so without this a call recorded by one test satisfies a later
    // test's assertion and a negative assertion goes red for an unrelated reason.
    const { Vault: staticVault } = jest.requireMock<{ Vault: Record<string, jest.Mock> }>('lib/miden/back/vault');
    Object.values(staticVault).forEach(mock => mock.mockClear());
    // Steered per-test with mockRejectedValueOnce, so it resets where the others
    // do: an unconsumed one-shot would otherwise run a later test's undo down the
    // failure arm while its name claims the successful one.
    mockStorageRemove.mockReset().mockResolvedValue(undefined);
    mockStorageSet.mockReset().mockResolvedValue(undefined);
    mockAdmitted.mockReset();
    mockRunBackupRefresh.mockReset().mockResolvedValue('unchanged');
    mockDeleteBackupProfile.mockReset().mockResolvedValue('updated');
    mockOnBackupLock.mockReset();
    mockInstallBackupSignalHandler.mockReset();
    mockEndpointOverride = null;
    mockInited.mockClear();
    mockOwnerConnected = true;
    mockLocked.mockClear();
    mockUnlocked.mockClear();
    mockAccountsUpdated.mockClear();
    mockSettingsUpdated.mockClear();
    mockCurrentAccountUpdated.mockClear();
    Object.values(mockVault).forEach(mock => {
      if (typeof mock === 'function') mock.mockClear();
    });
    mockVault.storageJournal.read.mockClear();
    mockVault.storageJournal.retain.mockClear();
    mockRealmGetKey = null;
    mockExportAccountFile.mockReset().mockImplementation(async (_account, assertLive) => {
      assertLive('after account export');
      return new Uint8Array([4, 5, 6]);
    });
    mockGetMidenClient.mockReset().mockResolvedValue({ exportAccountFile: mockExportAccountFile });
    mockAssertWasmHoldCurrent.mockClear();
    mockWithWasmClientLock.mockReset().mockImplementation(async operation => operation(mockHold));
    mockVaultGetKey.mockReset().mockResolvedValue(new Uint8Array([7]));
    mockWithAccountFileKeyReader
      .mockReset()
      .mockImplementation(async (_accountPublicKey, _password, operation) => operation(mockVaultGetKey));
    mockInstallRealmKeystore.mockReset().mockImplementation(callbacks => {
      if ('getKey' in callbacks) mockRealmGetKey = callbacks.getKey;
    });
    mockUninstallRealmKeystore.mockReset().mockImplementation(callbacks => {
      if (callbacks.getKey === mockRealmGetKey) mockRealmGetKey = null;
    });
    mockStoreState = {
      inited: true,
      status: WalletStatus.Ready,
      accounts: [],
      currentAccount: null,
      networks: [],
      settings: null,
      ownMnemonic: null
    };
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
  });

  describe('init', () => {
    it('keeps startup admission cleanup in the same account-writer turn as resets', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const order: string[] = [];
      let release: () => void = () => undefined;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const writer = getAccountsWriteQueue().add(async () => {
        await gate;
        order.push('writer');
      });
      Vault.isExist.mockImplementationOnce(async () => {
        order.push('init');
        return false;
      });
      const starting = init();
      release();
      await Promise.all([writer, starting]);
      expect(order).toEqual(['writer', 'init']);
    });

    it('installs the vault signer as the realm signer, before anything can ask the SDK client to sign (#878)', async () => {
      mockInstallRealmKeystore.mockClear();
      await init();
      expect(mockInstallRealmKeystore).toHaveBeenCalledWith({ sign: expect.any(Function) });
      const { sign } = mockInstallRealmKeystore.mock.calls[0]![0];
      // The SDK's byte shape over the vault's hex signer: hex in, bytes out.
      mockVault.signTransaction.mockResolvedValueOnce('abcd');
      await expect(sign(new Uint8Array([0x01, 0x02]), new Uint8Array([0x10]))).resolves.toEqual(
        new Uint8Array([0xab, 0xcd])
      );
      expect(mockVault.signTransaction).toHaveBeenCalledWith('0102', '10');
      // A locked vault reaches the SDK as a classified error, which the transaction loop defers on.
      mockVault.signTransaction.mockRejectedValueOnce(
        Object.assign(new Error('Wallet is locked'), { reason: 'locked' })
      );
      await expect(sign(new Uint8Array([1]), new Uint8Array([2]))).rejects.toMatchObject({ reason: 'locked' });
    });

    it('calls Vault.isExist and inited', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.isExist.mockResolvedValueOnce(true);

      await init();

      expect(Vault.isExist).toHaveBeenCalled();
      expect(mockInited).toHaveBeenCalledWith(true);
    });

    it('preserves an existing vault when its pending admission marker cannot be read', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const { get } = jest.requireMock('webextension-polyfill').default.storage.local;
      Vault.isExist.mockResolvedValueOnce(true);
      get.mockRejectedValueOnce(new Error('storage temporarily unavailable'));

      await init();

      expect(mockInited).toHaveBeenCalledWith(true);
      expect(mockAdmitted).not.toHaveBeenCalled();
      expect(mockStorageRemove).not.toHaveBeenCalled();
    });

    it('passes false to inited when vault does not exist', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.isExist.mockResolvedValueOnce(false);

      await init();

      expect(mockInited).toHaveBeenCalledWith(false);
    });

    // The backup keys live in this realm, so a signal raised here runs the refresh directly.
    it('installs the backup signal handler, which runs the refresh of the signalled event', async () => {
      Object.assign(mockStoreState, { vault: mockVault });
      await init();

      expect(mockInstallBackupSignalHandler).toHaveBeenCalledTimes(1);
      const handler = mockInstallBackupSignalHandler.mock.calls[0]![0];
      expect(handler).not.toBeNull();
      mockRunBackupRefresh
        .mockResolvedValueOnce('unchanged')
        .mockResolvedValueOnce('updated')
        .mockResolvedValueOnce('unchanged');
      await expect(handler?.('guardian-adopt')).resolves.toBe('unchanged');
      await expect(handler?.('transaction-completed')).resolves.toBe('updated');
      const witnesses = { 'first-send': { transactionIds: ['a'.repeat(64)], verifiedAt: 100 } };
      await expect(handler?.('badges-changed', witnesses)).resolves.toBe('unchanged');
      expect(mockVault.mergeBadgeSyncPrivateRecord).toHaveBeenCalledWith({
        witnesses: { 'first-send': { transactionIds: ['a'.repeat(64)], verifiedAt: 100 } }
      });
      expect(mockRunBackupRefresh.mock.calls).toEqual([
        ['guardian-adopt'],
        ['transaction-completed'],
        ['badges-changed', expect.objectContaining({ generation: 0 })]
      ]);
    });
  });

  describe('isDAppEnabled', () => {
    it('returns true when vault exists and DApp is enabled', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.isExist.mockResolvedValueOnce(true);

      const result = await isDAppEnabled();

      expect(result).toBe(true);
    });

    it('returns false when vault does not exist', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.isExist.mockResolvedValueOnce(false);

      const result = await isDAppEnabled();

      expect(result).toBe(false);
    });

    it('defaults to true when DAppEnabled key is not in storage', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.isExist.mockResolvedValueOnce(true);

      // Mock storage to return empty object (key not present)
      const browser = jest.requireMock('webextension-polyfill');
      browser.storage.local.get.mockResolvedValueOnce({});

      const result = await isDAppEnabled();
      expect(result).toBe(true);
    });
  });

  describe('startGuardianRecovery', () => {
    it('starts recovery for the matching account', async () => {
      const account = { publicKey: 'account-a' };
      const { maybeStartGuardianRecovery } = jest.requireMock('lib/miden/back/guardian-recovery');
      maybeStartGuardianRecovery.mockClear();
      mockVault.fetchAccounts.mockResolvedValueOnce([account]);
      maybeStartGuardianRecovery.mockResolvedValueOnce(true);

      await expect(startGuardianRecovery(account.publicKey)).resolves.toBe(true);
      // No vault argument: the detached run resolves the live vault per use so
      // a lock mid-run cannot be signed through.
      expect(maybeStartGuardianRecovery).toHaveBeenCalledWith(account);
    });

    it('returns false without starting recovery when the account is missing', async () => {
      const { maybeStartGuardianRecovery } = jest.requireMock('lib/miden/back/guardian-recovery');
      maybeStartGuardianRecovery.mockClear();
      mockVault.fetchAccounts.mockResolvedValueOnce([]);

      await expect(startGuardianRecovery('missing-account')).resolves.toBe(false);
      expect(maybeStartGuardianRecovery).not.toHaveBeenCalled();
    });
  });

  describe('getFrontState', () => {
    it.each([WalletStatus.Ready, WalletStatus.Locked])(
      'returns initialized status %s from one snapshot',
      async status => {
        const { store } = jest.requireMock('lib/miden/back/store');
        store.getState.mockClear();
        mockStoreState.inited = true;
        mockStoreState.status = status;

        const result = await getFrontState();

        expect(result.status).toBe(status);
        expect(store.getState).toHaveBeenCalledTimes(1);
        expect(result).toHaveProperty('backendInitialized', true);
      }
    );

    it('exposes the active failure ID even when the disk refuses the marker', async () => {
      mockStoreState.inited = true;
      mockStoreState.status = WalletStatus.Ready;
      mockStorageSet.mockRejectedValueOnce(new DOMException('No space left', 'QuotaExceededError'));

      await markWalletStorageUnavailable();
      const failure = await getWalletStorageFailure();
      try {
        expect(failure).toEqual(expect.any(String));
        await expect(getFrontState()).resolves.toMatchObject({
          storageFailure: failure,
          storageUnavailable: true
        });
      } finally {
        if (failure) await clearVerifiedStorageFailure(failure);
      }
    });

    it('returns pending Idle when inited is false', async () => {
      mockStoreState.inited = false;

      const result = await getFrontState();

      expect(result.status).toBe(WalletStatus.Idle);
      expect(result.accounts).toEqual([]);
      expect(result.currentAccount).toBeNull();
      expect(result).toHaveProperty('backendInitialized', false);
    });

    it('marks initialized Idle as a genuine onboarding state', async () => {
      mockStoreState.inited = true;
      mockStoreState.status = WalletStatus.Idle;

      expect(await getFrontState()).toMatchObject({ status: WalletStatus.Idle, backendInitialized: true });
    });

    it('marks a failed store read as pending', async () => {
      const { store } = jest.requireMock('lib/miden/back/store');
      store.getState.mockImplementationOnce(() => {
        throw new Error('Store unavailable');
      });

      expect(await getFrontState()).toMatchObject({ status: WalletStatus.Idle, backendInitialized: false });
    });
  });

  describe('lock', () => {
    it('waits for Messages shelf invalidation without holding the WASM lock', async () => {
      let acknowledge!: () => void;
      const acknowledgement = new Promise<void>(resolve => {
        acknowledge = resolve;
      });
      mockClearStagedIMessagePackets.mockReturnValueOnce(acknowledgement);
      let released = false;
      mockWithWasmClientLock.mockImplementationOnce(async operation => {
        await operation(mockHold);
        released = true;
      });

      let completed = false;
      const locking = lock().then(() => {
        completed = true;
      });
      try {
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(released).toBe(true);
        expect(completed).toBe(false);
      } finally {
        acknowledge();
        await locking;
      }
    });

    it('drops every reveal approval and closes open prompts', async () => {
      mockDiscardRevealApproval.mockClear();

      await lock();
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(mockDiscardRevealApproval.mock.calls).toEqual([[]]);
    });

    it('continues locking and notifies the remaining Perps listener after a listener fails', async () => {
      const error = new Error('listener teardown failed');
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const next = jest.fn();
      const unsubscribeBad = registerPerpsLockListener(() => {
        throw error;
      });
      const unsubscribeNext = registerPerpsLockListener(next);
      try {
        await lock();

        expect(warn).toHaveBeenCalledWith('[lock] Perps lock listener failed:', error);
        expect(next).toHaveBeenCalledTimes(1);
        expect(mockLocked).toHaveBeenCalledTimes(1);
      } finally {
        unsubscribeBad();
        unsubscribeNext();
        warn.mockRestore();
      }
    });

    it('calls locked', async () => {
      await lock();

      expect(mockLocked).toHaveBeenCalled();
    });

    it('invokes shield reset listener only after locked updates store state', async () => {
      const order: string[] = [];
      mockLocked.mockImplementationOnce(() => {
        order.push('locked');
      });
      const unsub = registerShieldResetListener(() => {
        order.push('shieldReset');
      });
      try {
        await lock();
        expect(order).toEqual(['locked', 'shieldReset']);
      } finally {
        unsub();
      }
    });

    // The backup's storage key and AES key live for one unlock only.
    it('drops the backup session keys once, before locked', async () => {
      await lock();

      expect(mockOnBackupLock).toHaveBeenCalledTimes(1);
      expect(mockOnBackupLock.mock.invocationCallOrder[0]).toBeLessThan(mockLocked.mock.invocationCallOrder[0]!);
    });

    it('releases the Guardian recoveries a failed source kept, once, under the WASM lock before locked', async () => {
      const { releaseGuardianRecoveriesOnLock } = jest.requireMock('lib/miden/back/guardian-recovery');
      releaseGuardianRecoveriesOnLock.mockClear();
      await lock();
      expect(releaseGuardianRecoveriesOnLock).toHaveBeenCalledTimes(1);
      expect(releaseGuardianRecoveriesOnLock.mock.invocationCallOrder[0]).toBeGreaterThan(
        mockWithWasmClientLock.mock.invocationCallOrder[0]!
      );
      expect(releaseGuardianRecoveriesOnLock.mock.invocationCallOrder[0]).toBeLessThan(
        mockLocked.mock.invocationCallOrder[0]!
      );
    });

    it('retires the vault it locks: its insert-key sink leaves the realm with it (#878)', async () => {
      Object.assign(mockStoreState, { vault: mockVault });
      await lock();
      expect(mockLocked).toHaveBeenCalled();
      expect(mockVault.retire).toHaveBeenCalledTimes(1);
    });

    it('retires nothing when no vault is held: an unlock or spawn in flight keeps the sink it installed (#878)', async () => {
      mockUninstallRealmKeystore.mockClear();
      mockInstallRealmKeystore.mockClear();
      await lock();
      expect(mockVault.retire).not.toHaveBeenCalled();
      expect(mockUninstallRealmKeystore).not.toHaveBeenCalled();
      // And never re-derives the sink from a store that holds nothing: that would
      // null a spawn's sink between its key and its adoption (a store resync in lock
      // was proposed and rejected under review; F-025 in the #878 ledger).
      expect(mockInstallRealmKeystore).not.toHaveBeenCalled();
    });
  });

  const passwordUnlock = unlock;
  describe.each<['password' | 'platform']>([['password'], ['platform']])('unlock (%s)', method => {
    const port: Runtime.Port = {
      name: 'intercom',
      sender: { id: 'wallet', url: 'chrome-extension://wallet/sidepanel.html' },
      postMessage: jest.fn(),
      disconnect: jest.fn(),
      onDisconnect: { addListener: jest.fn(), removeListener: jest.fn(), hasListener: jest.fn(() => false) },
      onMessage: { addListener: jest.fn(), removeListener: jest.fn(), hasListener: jest.fn(() => false) }
    };
    const unlock = (password?: string) =>
      method === 'password'
        ? passwordUnlock(password)
        : platformUnlock(
            { action: 'unlock', credentialId: 'AQIDBA', prfSecret: 'E'.repeat(42) + 'A' },
            port,
            true
          ).then(() => undefined);
    beforeEach(() => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.setup.mockReset();
      if (method === 'platform') Vault.setupWithPlatformCredential = Vault.setup;
    });
    afterEach(() => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.setup.mockReset();
    });
    const unlockableVault = () => ({
      fetchSeedPhraseStatus: jest.fn().mockResolvedValue('stored'),
      fetchAccounts: jest.fn().mockResolvedValue([]),
      fetchSettings: jest.fn().mockResolvedValue({}),
      getCurrentAccount: jest.fn().mockResolvedValue(null),
      isOwnMnemonic: jest.fn().mockResolvedValue(true),
      backfillRelayEvmAddresses: jest.fn().mockResolvedValue(undefined),
      rewrapHotKeys: jest.fn().mockResolvedValue(undefined),
      insertKeySink: jest.fn()
    });

    it('adopting the vault installs its insert-key sink for the realm (#878)', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const adopted = unlockableVault();
      Vault.setup.mockResolvedValueOnce(adopted);
      mockUnlocked.mockImplementationOnce(({ vault }: { vault: unknown }) => {
        mockStoreState.status = WalletStatus.Ready;
        Object.assign(mockStoreState, { vault });
      });
      mockInstallRealmKeystore.mockClear();
      await unlock('pw');
      expect(mockInstallRealmKeystore).toHaveBeenLastCalledWith({ insertKey: adopted.insertKeySink });
    });

    it('a failed unlock leaves the realm sink as the store has it: none while Locked (#878)', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const candidate = unlockableVault();
      candidate.fetchAccounts.mockRejectedValueOnce(new Error('storage read failed'));
      Vault.setup.mockResolvedValueOnce(candidate);
      mockStoreState.status = WalletStatus.Locked;
      mockInstallRealmKeystore.mockClear();
      await expect(unlock('pw')).rejects.toThrow('storage read failed');
      expect(mockUnlocked).not.toHaveBeenCalled();
      expect(mockInstallRealmKeystore).toHaveBeenLastCalledWith({ insertKey: null });
    });

    it('a failed unlock while Locked over a vault the store still holds installs no sink (#878)', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const candidate = unlockableVault();
      candidate.fetchAccounts.mockRejectedValueOnce(new Error('storage read failed'));
      Vault.setup.mockResolvedValueOnce(candidate);
      // A lock landed before this flow's finally: the vault is still on the state
      // object but the status is not Ready, and the status alone decides.
      mockStoreState.status = WalletStatus.Locked;
      Object.assign(mockStoreState, { vault: mockVault });
      mockInstallRealmKeystore.mockClear();
      await expect(unlock('pw')).rejects.toThrow('storage read failed');
      expect(mockInstallRealmKeystore).toHaveBeenLastCalledWith({ insertKey: null });
    });

    it("a setup that constructs its vault and then throws, over a Ready vault, keeps the Ready vault's sink (#878)", async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const candidateSink = jest.fn();
      // The constructor installed the candidate's sink; setup then failed before returning it.
      Vault.setup.mockImplementationOnce(async () => {
        mockInstallRealmKeystore({ insertKey: candidateSink });
        throw new Error('setup failed after construction');
      });
      Object.assign(mockStoreState, { vault: mockVault });
      mockInstallRealmKeystore.mockClear();
      await expect(unlock('pw')).rejects.toThrow('setup failed after construction');
      expect(mockInstallRealmKeystore).toHaveBeenLastCalledWith({ insertKey: mockVault.insertKeySink });
    });

    it("a failed re-unlock over a Ready vault keeps the Ready vault's sink (#878)", async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const candidate = unlockableVault();
      candidate.fetchSettings.mockRejectedValueOnce(new Error('storage read failed'));
      Vault.setup.mockResolvedValueOnce(candidate);
      Object.assign(mockStoreState, { vault: mockVault });
      mockInstallRealmKeystore.mockClear();
      await expect(unlock('pw')).rejects.toThrow('storage read failed');
      expect(mockInstallRealmKeystore).toHaveBeenLastCalledWith({ insertKey: mockVault.insertKeySink });
    });

    if (method === 'platform') {
      it('does not publish an unlock whose page disconnected while hydration was pending', async () => {
        const { Vault } = jest.requireMock('lib/miden/back/vault');
        const candidate = unlockableVault();
        candidate.fetchAccounts.mockImplementationOnce(async () => {
          mockOwnerConnected = false;
          return [];
        });
        Vault.setup.mockResolvedValueOnce(candidate);
        await expect(unlock()).rejects.toThrow();
        expect(mockUnlocked).not.toHaveBeenCalled();
      });
      it('does not construct a vault for a queued request from a disconnected page', async () => {
        const { Vault } = jest.requireMock('lib/miden/back/vault');
        Vault.setup.mockResolvedValueOnce(unlockableVault());
        mockOwnerConnected = false;
        await expect(unlock()).rejects.toThrow();
        expect(Vault.setup).not.toHaveBeenCalled();
      });
    }

    it('uses the unlocked vault for recovery seed input without another password check', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.setup.mockClear();
      const action = { type: 'switch-guardian', accountId: 'account', newGuardianEndpoint: 'https://guardian.example' };
      await provideRecoverySeed('transaction', 'test phrase', {
        type: 'switch-guardian',
        accountId: action.accountId,
        newGuardianEndpoint: action.newGuardianEndpoint
      });

      expect(mockVault.provideRecoverySeed).toHaveBeenCalledWith('transaction', 'test phrase', action);
      expect(Vault.setup).not.toHaveBeenCalled();
    });

    it.each(['stored', 'removing', 'removed', 'unavailable'])('unlocks with seed status %s', async status => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const mockVaultInstance = {
        fetchSeedPhraseStatus: jest.fn().mockResolvedValue(status),
        removeSeedPhrase: jest.fn().mockResolvedValue(undefined),
        fetchAccounts: jest.fn().mockResolvedValue([]),
        fetchSettings: jest.fn().mockResolvedValue({}),
        getCurrentAccount: jest.fn().mockResolvedValue(null),
        isOwnMnemonic: jest.fn().mockResolvedValue(true),
        backfillRelayEvmAddresses: jest.fn().mockResolvedValue(undefined),
        rewrapHotKeys: jest.fn().mockResolvedValue(undefined)
      };
      Vault.setup.mockResolvedValueOnce(mockVaultInstance);

      await unlock('password123');

      expect(Vault.setup).toHaveBeenCalledWith(
        ...(method === 'password' ? ['password123'] : ['AQIDBA', 'E'.repeat(42) + 'A'])
      );
      expect(mockVaultInstance.removeSeedPhrase).toHaveBeenCalledTimes(Number(status === 'removing'));
      expect(mockVaultInstance.fetchAccounts).toHaveBeenCalled();
      expect(mockVaultInstance.fetchSettings).toHaveBeenCalled();
      expect(mockUnlocked).toHaveBeenCalled();
    });

    it('unlocks without running any account migration', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const migrations = {
        migrateLegacyGuardianAccounts: jest.fn().mockResolvedValue(undefined),
        backfillEvmAddresses: jest.fn().mockResolvedValue(undefined),
        backfillGuardianEndpoints: jest.fn().mockResolvedValue(undefined)
      };
      Vault.setup.mockResolvedValueOnce({ ...unlockableVault(), ...migrations });

      await unlock('pw');

      expect(mockUnlocked).toHaveBeenCalled();
      expect(migrations.migrateLegacyGuardianAccounts).not.toHaveBeenCalled();
      expect(migrations.backfillEvmAddresses).not.toHaveBeenCalled();
      expect(migrations.backfillGuardianEndpoints).not.toHaveBeenCalled();
    });

    it('stamps relay addresses before it reads the accounts it publishes', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const vault = unlockableVault();
      Vault.setup.mockResolvedValueOnce(vault);

      await unlock('pw');

      expect(vault.backfillRelayEvmAddresses).toHaveBeenCalledTimes(1);
      expect(vault.backfillRelayEvmAddresses.mock.invocationCallOrder[0]).toBeLessThan(
        vault.fetchAccounts.mock.invocationCallOrder[0]!
      );
      expect(mockUnlocked).toHaveBeenCalled();
    });

    it('still unlocks when the relay address backfill fails', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const vault = unlockableVault();
      vault.backfillRelayEvmAddresses.mockRejectedValueOnce(new Error('backfill failed'));
      Vault.setup.mockResolvedValueOnce(vault);

      await expect(unlock('pw')).resolves.toBeUndefined();
      expect(mockUnlocked).toHaveBeenCalled();
    });

    it('rewraps the hot keys before it reads the accounts it publishes', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const vault = unlockableVault();
      Vault.setup.mockResolvedValueOnce(vault);

      await unlock('pw');

      expect(vault.rewrapHotKeys).toHaveBeenCalledTimes(1);
      expect(vault.rewrapHotKeys.mock.invocationCallOrder[0]).toBeLessThan(
        vault.fetchAccounts.mock.invocationCallOrder[0]!
      );
      expect(mockUnlocked).toHaveBeenCalled();
    });

    it('still unlocks when the hot key rewrap fails', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const vault = unlockableVault();
      vault.rewrapHotKeys.mockRejectedValueOnce(new Error('rewrap failed'));
      Vault.setup.mockResolvedValueOnce(vault);

      await expect(unlock('pw')).resolves.toBeUndefined();
      expect(mockUnlocked).toHaveBeenCalled();
    });

    it('still unlocks when the resumed seed removal fails, leaving the status at removing', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      // removeSeedPhrase throws seedRemovalFailed by design, and reaches the
      // keystore, a client build and the offscreen document. If that rejection
      // escaped unlock() the wallet could never be opened again: the status
      // stays 'removing', so every later unlock re-runs the same failing step.
      const mockVaultInstance = {
        fetchSeedPhraseStatus: jest.fn().mockResolvedValue('removing'),
        removeSeedPhrase: jest.fn().mockRejectedValue(new Error('Removal failed')),
        fetchAccounts: jest.fn().mockResolvedValue([]),
        fetchSettings: jest.fn().mockResolvedValue({}),
        getCurrentAccount: jest.fn().mockResolvedValue(null),
        isOwnMnemonic: jest.fn().mockResolvedValue(true),
        backfillRelayEvmAddresses: jest.fn().mockResolvedValue(undefined),
        rewrapHotKeys: jest.fn().mockResolvedValue(undefined)
      };
      Vault.setup.mockResolvedValueOnce(mockVaultInstance);

      await expect(unlock('password123')).resolves.toBeUndefined();

      expect(mockVaultInstance.removeSeedPhrase).toHaveBeenCalled();
      // The wallet is open, and the unfinished removal is still reported as
      // 'removing' so the Settings notice can ask the user to retry it.
      expect(mockUnlocked).toHaveBeenCalledWith(expect.objectContaining({ seedPhraseStatus: 'removing' }));
    });

    it('defers the resumed seed removal while the transaction loop holds the lock', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      // removeSeedPhrase zeroes every recovery authorization without checking
      // whether a pipeline is mid-sign with one, so it must not run beside the
      // loop. unlock() can land over an already-Ready vault whose loop is live.
      const mockVaultInstance = {
        fetchSeedPhraseStatus: jest.fn().mockResolvedValue('removing'),
        removeSeedPhrase: jest.fn().mockResolvedValue(undefined),
        fetchAccounts: jest.fn().mockResolvedValue([]),
        fetchSettings: jest.fn().mockResolvedValue({}),
        getCurrentAccount: jest.fn().mockResolvedValue(null),
        isOwnMnemonic: jest.fn().mockResolvedValue(true),
        backfillRelayEvmAddresses: jest.fn().mockResolvedValue(undefined),
        rewrapHotKeys: jest.fn().mockResolvedValue(undefined)
      };
      Vault.setup.mockResolvedValueOnce(mockVaultInstance);
      installNavigatorLocksMock(null); // the loop holds it
      try {
        await expect(unlock('password123')).resolves.toBeUndefined();
        expect(mockVaultInstance.removeSeedPhrase).not.toHaveBeenCalled();
        // Unlock still completes, and the removal stays pending for a later try.
        expect(mockUnlocked).toHaveBeenCalledWith(expect.objectContaining({ seedPhraseStatus: 'removing' }));
      } finally {
        installNavigatorLocksMock();
      }
    });
  });

  describe('key storage after seed removal and key import', () => {
    it('keeps the active callback when authentication for seed removal fails', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.setup.mockRejectedValueOnce(new Error('authentication failed'));
      Object.assign(mockStoreState, { vault: mockVault });
      await expect(removeSeedPhrase('pw')).rejects.toThrow('authentication failed');
      expect(mockInstallRealmKeystore).toHaveBeenLastCalledWith({ insertKey: mockVault.insertKeySink });
    });

    // The prompt after a recovery passes no credential: the unlocked vault removes the phrase, and a passcode
    // wallet (no hardware protector) is never asked for a credential-free unlock it cannot do.
    it('removes the phrase with the unlocked vault when no password is given', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      // `withUnlocked` is mocked to hand out `mockVault`, so the removal lands on it.
      const removeOnUnlocked = jest.fn().mockResolvedValue(undefined);
      Object.assign(mockVault, { removeSeedPhrase: removeOnUnlocked });
      try {
        await expect(removeSeedPhrase()).resolves.toBeUndefined();
        expect(Vault.setup).not.toHaveBeenCalled();
        expect(removeOnUnlocked).toHaveBeenCalledTimes(1);
      } finally {
        // The shared mock's `beforeEach` clears every value as a mock, so the property must go, not stay undefined.
        Reflect.deleteProperty(mockVault, 'removeSeedPhrase');
      }
    });

    it('leaves the recovery phrase untouched when the writer lock is busy after authentication', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const remove = jest.fn();
      Vault.setup.mockResolvedValueOnce({ removeSeedPhrase: remove });
      Object.assign(mockStoreState, { vault: mockVault });
      installNavigatorLocksMock(null);
      try {
        await expect(removeSeedPhrase('fixture')).rejects.toThrow(PublicError);

        expect(Vault.setup).toHaveBeenCalledWith('fixture');
        expect(remove).not.toHaveBeenCalled();
        expect(mockInstallRealmKeystore).toHaveBeenLastCalledWith({ insertKey: mockVault.insertKeySink });
      } finally {
        installNavigatorLocksMock();
      }
    });

    it('installs the imported wallet callback after key import', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const imported = { ...mockVault, insertKeySink: jest.fn() };
      Vault.spawnFromHotKey.mockResolvedValueOnce(imported);
      mockUnlocked.mockImplementationOnce(() => {
        Object.assign(mockStoreState, { status: WalletStatus.Ready, vault: imported });
      });
      await registerWalletFromHotKey('pw', 'hot:evm', 'https://guardian.example');
      expect(mockInstallRealmKeystore).toHaveBeenLastCalledWith({ insertKey: imported.insertKeySink });
    });

    it('keeps the active callback when key import fails', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.spawnFromHotKey.mockRejectedValueOnce(new Error('import failed'));
      Object.assign(mockStoreState, { vault: mockVault });
      await expect(registerWalletFromHotKey('pw', 'hot:evm')).rejects.toThrow('import failed');
      expect(mockInstallRealmKeystore).toHaveBeenLastCalledWith({ insertKey: mockVault.insertKeySink });
    });
  });

  describe('registerNewWallet', () => {
    it('registers the final account before publishing and keeps it for a failed-request retry', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      mockEndpointOverride = { rpcUrl: 'http://127.0.0.1:57291', networkName: MIDEN_NETWORK_NAME.LOCALNET };
      const candidate = {
        ...mockVault,
        fetchAccounts: jest.fn().mockResolvedValue([{ publicKey: 'final-account' }]),
        getCurrentAccount: jest.fn().mockResolvedValue({ publicKey: 'final-account' })
      };
      Vault.spawn.mockResolvedValueOnce(candidate);
      mockRedeemAccess.mockRejectedValueOnce(new Error('Node unavailable'));
      mockRedeemAccess.mockImplementationOnce(async () => {
        expect(mockUnlocked).not.toHaveBeenCalled();
        return 'granted';
      });
      try {
        await expect(
          registerNewWallet(WalletType.OffChain, 'pw', 'words', false, undefined, '8gKIgL0O6HcU')
        ).rejects.toThrow('Node unavailable');
        expect(mockUnlocked).not.toHaveBeenCalled();
        expect(candidate.retire).not.toHaveBeenCalled();
        await registerNewWallet(WalletType.OffChain, 'pw', 'words', false, undefined, '8gKIgL0O6HcU');
        expect(Vault.spawn).toHaveBeenCalledTimes(1);
        expect(mockRedeemAccess).toHaveBeenLastCalledWith('8gKIgL0O6HcU', {
          accountId: 'final-account',
          rpcUrl: 'http://127.0.0.1:57291'
        });
        expect(mockUnlocked).toHaveBeenCalledTimes(1);
      } finally {
        mockRedeemAccess.mockReset();
      }
    });

    const spawnedFor = (publicKey: string, ...otherAccounts: string[]) => ({
      ...mockVault,
      fetchAccounts: jest.fn().mockResolvedValue([publicKey, ...otherAccounts].map(key => ({ publicKey: key }))),
      getCurrentAccount: jest.fn().mockResolvedValue({ publicKey }),
      retire: jest.fn()
    });
    // The realm's storage in the admission cases: a setup's writes and wipes land in it, and a restart reads it.
    let stored: Record<string, unknown> = {};
    const SAVED_VAULT_KEY = 'spawned-vault';
    const useModelledStorage = () => {
      const { get } = jest.requireMock('webextension-polyfill').default.storage.local;
      beforeEach(() => {
        stored = { DAppEnabled: true };
        get.mockImplementation(async (keys: string[] | null) =>
          keys === null
            ? { ...stored }
            : Object.fromEntries(keys.filter(key => key in stored).map(key => [key, stored[key]]))
        );
        mockStorageSet.mockImplementation(async (items: Record<string, unknown>) => {
          Object.assign(stored, items);
        });
        mockStorageRemove.mockImplementation(async (keys: string[]) => {
          for (const key of keys) delete stored[key];
        });
      });
      afterEach(() => {
        get.mockReset().mockResolvedValue({ DAppEnabled: true });
      });
    };
    // A spawn as the real ones run: it commits through `onBeforeCommit`, wipes
    // through the real clearStorage with the keep list they pass, saves its
    // vault, and returns it once `returns` settles. One that never settles is a
    // realm that stopped inside the spawn.
    const wipingSpawn =
      (vault: unknown, returns: Promise<unknown> = Promise.resolve()) =>
      async (...args: unknown[]) => {
        const opts = args.find(arg => arg && typeof arg === 'object' && 'onBeforeCommit' in arg) as
          | {
              onBeforeCommit?: () => Promise<void>;
            }
          | undefined;
        await opts?.onBeforeCommit?.();
        await clearStorage(false, SETUP_WIPE_KEPT_KEYS);
        await getStorageProvider().set({ [SAVED_VAULT_KEY]: 'vault' });
        await returns;
        return vault;
      };
    // Stands for a realm that stopped: the test rejects it once it is done, so nothing waiting on it runs before.
    const stoppedRealm = () => {
      let stop: (error: Error) => void = () => {};
      const promise = new Promise<never>((_resolve, reject) => {
        stop = reject;
      });
      return { promise, stop: () => stop(new Error('realm stopped')) };
    };
    const until = async (done: () => boolean) => {
      while (!done()) await new Promise(resolve => setTimeout(resolve, 0));
    };
    // A realm restart: a fresh actions module, which holds no pending vault, over the same storage. Returns the keys
    // the restart removed.
    const restartOver = async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      mockStorageRemove.mockClear();
      mockLoadEndpointOverrides.mockClear();
      Vault.isExist.mockResolvedValueOnce(true);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        // The isolated registry shares these mocks, so the storage they model is the same.
        await jest.isolateModulesAsync(async () => {
          const restarted: typeof import('./actions') = jest.requireActual('./actions');
          await restarted.init();
        });
      } finally {
        warn.mockRestore();
      }
      return mockStorageRemove.mock.calls.flatMap(call => call[0] as string[]);
    };

    describe('off an invite-only network', () => {
      useModelledStorage();

      beforeEach(() => {
        mockEndpointOverride = { rpcUrl: 'https://rpc.testnet.miden.io', networkName: MIDEN_NETWORK_NAME.TESTNET };
      });

      it.each([
        ['a create', 'spawn', () => registerNewWallet(WalletType.Guardian, 'pw', 'words', false)],
        ['a seed import', 'spawn', () => registerNewWallet(WalletType.Guardian, 'pw', 'words', true)],
        ['a hot-key setup', 'spawnFromHotKey', () => registerWalletFromHotKey('pw', 'hot:evm')],
        ['a wallet-file restore', 'spawnFromMidenClient', () => registerImportedWallet('pw', 'words', [], [])]
      ] as const)(
        '%s removes a marker an earlier setup left before its spawn, so the next start keeps its wallet',
        async (_name, spawnMethod, invoke) => {
          const { Vault } = jest.requireMock('lib/miden/back/vault');
          // A mainnet setup whose realm stopped inside its spawn, before the profile moved off mainnet.
          stored[PENDING_ADMISSION_STORAGE_KEY] = [];
          let markedAtSpawn: unknown;
          Vault[spawnMethod].mockImplementationOnce(async (...args: unknown[]) => {
            const opts = args.find(arg => arg && typeof arg === 'object' && 'onBeforeCommit' in arg) as
              | { onBeforeCommit?: () => Promise<void> }
              | undefined;
            await opts?.onBeforeCommit?.();
            markedAtSpawn = stored[PENDING_ADMISSION_STORAGE_KEY];
            return wipingSpawn(spawnedFor('testnet-account'))();
          });

          await invoke();

          expect(stored).not.toHaveProperty(PENDING_ADMISSION_STORAGE_KEY);
          expect(markedAtSpawn).toBeUndefined();
          expect(mockUnlocked).toHaveBeenCalledTimes(1);
          const removed = await restartOver();
          expect(mockInited).toHaveBeenLastCalledWith(true);
          expect(removed).toEqual([]);
          expect(mockAdmitted).not.toHaveBeenCalled();
        }
      );
    });

    describe('on an invite-only network', () => {
      const MAINNET = { rpcUrl: 'https://rpc.mainnet.miden.io', networkName: MIDEN_NETWORK_NAME.MAINNET };
      useModelledStorage();

      beforeEach(() => {
        mockEndpointOverride = MAINNET;
        // The node admits every account unless a case says otherwise.
        mockAdmitted.mockResolvedValue(true);
      });

      afterEach(() => {
        mockRedeemAccess.mockReset();
      });

      it.each([
        ['seed import', 'spawn', () => registerNewWallet(WalletType.Guardian, 'pw', 'words', true)],
        ['hot-key import', 'spawnFromHotKey', () => registerWalletFromHotKey('pw', 'hot:evm')]
      ] as const)('checks only newly found accounts after %s preflight', async (_name, spawnMethod, invoke) => {
        const { Vault } = jest.requireMock('lib/miden/back/vault');
        const checked = 'prechecked-account';
        const discovered = 'subsequent-account';
        Vault[spawnMethod].mockImplementationOnce(async (...args: unknown[]) => {
          const hooks = args[args.length - 1] as {
            checkAccountsAdmitted(accountIds: string[]): Promise<void>;
          };
          await hooks.checkAccountsAdmitted([checked]);
          return spawnedFor(checked, discovered);
        });

        await invoke();

        expect(mockAdmitted.mock.calls).toEqual([[checked], [discovered]]);
        expect(mockUnlocked).toHaveBeenCalledTimes(1);
      });

      it('retires a spawned vault without publishing when its admission marker cannot be written', async () => {
        const { Vault } = jest.requireMock('lib/miden/back/vault');
        const candidate = spawnedFor('provisional-account');
        Vault.spawnFromHotKey.mockResolvedValueOnce(candidate);
        mockStorageSet.mockRejectedValueOnce(new Error('marker write failed'));

        await expect(registerWalletFromHotKey('pw', 'hot:evm')).rejects.toThrow('marker write failed');

        expect(candidate.retire).toHaveBeenCalledTimes(1);
        expect(mockUnlocked).not.toHaveBeenCalled();
      });

      it('undoes a create at once when the node refuses its code, so a new code spawns afresh', async () => {
        const { Vault } = jest.requireMock('lib/miden/back/vault');
        const refused = spawnedFor('refused-account');
        Vault.spawn.mockResolvedValueOnce(refused).mockResolvedValueOnce(spawnedFor('next-account'));
        mockRedeemAccess.mockResolvedValueOnce('rejected').mockResolvedValueOnce('granted');

        const failure = await registerNewWallet(
          WalletType.Guardian,
          'pw',
          'words',
          false,
          undefined,
          'refusedCode1'
        ).catch((error: unknown) => error);
        // clearStorage ran: the refused account's vault is gone, not kept for a retry.
        expect(mockStorageRemove).toHaveBeenCalled();
        expect(refused.retire).toHaveBeenCalledTimes(1);
        expect(mockUnlocked).not.toHaveBeenCalled();
        expect(failure).toMatchObject({ code: 'MAINNET_ACCESS_CODE_REJECTED' });

        await registerNewWallet(WalletType.Guardian, 'pw', 'words', false, undefined, 'acceptedCode');
        expect(Vault.spawn).toHaveBeenCalledTimes(2);
        expect(mockRedeemAccess).toHaveBeenLastCalledWith('acceptedCode', {
          accountId: 'next-account',
          rpcUrl: MAINNET.rpcUrl
        });
        expect(mockUnlocked).toHaveBeenCalledTimes(1);
      });

      it('marks a create the node has not admitted, without its code, and clears the mark once admitted', async () => {
        const { Vault } = jest.requireMock('lib/miden/back/vault');
        Vault.spawn.mockImplementationOnce(wipingSpawn(spawnedFor('final-account')));
        mockRedeemAccess.mockRejectedValueOnce(new Error('Node unavailable')).mockResolvedValueOnce('granted');

        await expect(
          registerNewWallet(WalletType.Guardian, 'pw', 'words', false, undefined, 'secretCode12')
        ).rejects.toThrow('Node unavailable');
        expect(stored[PENDING_ADMISSION_STORAGE_KEY]).toEqual(['final-account']);
        expect(JSON.stringify(mockStorageSet.mock.calls)).not.toContain('secretCode12');
        expect(JSON.stringify(mockStorageSet.mock.calls)).not.toContain('words');

        await registerNewWallet(WalletType.Guardian, 'pw', 'words', false, undefined, 'secretCode12');
        expect(Vault.spawn).toHaveBeenCalledTimes(1);
        expect(stored).not.toHaveProperty(PENDING_ADMISSION_STORAGE_KEY);
        expect(mockUnlocked).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['undoes it when the node does not admit the account', 'pw-refused', false, false],
        ['keeps it and drops the mark when the node admits it', 'pw-admitted', true, true],
        ['keeps it and the mark when the node gives no answer', 'pw-unanswered', undefined, true]
      ] as const)(
        'asks the node, on the next start, about a setup its realm stopped in: %s',
        async (_name, password, admitted, kept) => {
          const { Vault } = jest.requireMock('lib/miden/back/vault');
          Vault.spawn.mockImplementationOnce(wipingSpawn(spawnedFor('final-account')));
          mockRedeemAccess.mockRejectedValueOnce(new Error('Node unavailable'));
          // A password per case, so this create spawns instead of reusing the vault an earlier case left pending.
          await expect(
            registerNewWallet(WalletType.Guardian, password, 'words', false, undefined, 'secretCode12')
          ).rejects.toThrow('Node unavailable');
          expect(stored[PENDING_ADMISSION_STORAGE_KEY]).toEqual(['final-account']);
          const storedKeys = Object.keys(stored).filter(key => key !== ALERTS_STORE_STORAGE_KEY);
          const previousAlertsFence = stored[ALERTS_STORE_STORAGE_KEY];
          if (admitted === undefined) mockAdmitted.mockRejectedValueOnce(new Error('Node unavailable'));
          else mockAdmitted.mockResolvedValueOnce(admitted);

          const removed = await restartOver();

          expect(mockInited).toHaveBeenLastCalledWith(kept);
          expect(mockAdmitted).toHaveBeenCalledWith('final-account');
          // The node asked is the stored network's: a mobile realm runs init before its page loads the choice.
          expect(mockLoadEndpointOverrides.mock.invocationCallOrder[0]).toBeLessThan(
            mockAdmitted.mock.invocationCallOrder[0]!
          );
          const everyStoredKey = expect.arrayContaining(storedKeys);
          expect(removed).toEqual(
            admitted === false ? everyStoredKey : admitted ? [PENDING_ADMISSION_STORAGE_KEY] : []
          );
          const resetFence = {
            version: 1,
            storageEpoch: expect.stringMatching(/^[a-f0-9]{32}$/),
            pendingMismatchAccount: null
          };
          expect(stored[ALERTS_STORE_STORAGE_KEY]).toEqual(admitted === false ? resetFence : previousAlertsFence);
        }
      );

      it.each([
        [
          'a create',
          'spawn',
          () => registerNewWallet(WalletType.Guardian, 'pw-stopped', 'words', false, undefined, 'secretCode12')
        ],
        ['a seed import', 'spawn', () => registerNewWallet(WalletType.Guardian, 'pw', 'words', true)],
        ['a hot-key setup', 'spawnFromHotKey', () => registerWalletFromHotKey('pw', 'hot:evm')],
        ['a wallet-file restore', 'spawnFromMidenClient', () => registerImportedWallet('pw', 'words', [], [])]
      ] as const)(
        'undoes at the next start %s whose realm stopped inside the spawn',
        async (_name, spawnMethod, invoke) => {
          const { Vault } = jest.requireMock('lib/miden/back/vault');
          const realm = stoppedRealm();
          Vault[spawnMethod].mockImplementationOnce(wipingSpawn(spawnedFor('stopped-account'), realm.promise));
          const setup = invoke().catch(() => undefined);
          try {
            await until(() => SAVED_VAULT_KEY in stored);
            expect(stored[PENDING_ADMISSION_STORAGE_KEY]).toEqual([]);

            const removed = await restartOver();

            expect(mockInited).toHaveBeenLastCalledWith(false);
            expect(removed).toEqual(expect.arrayContaining([SAVED_VAULT_KEY, PENDING_ADMISSION_STORAGE_KEY]));
            expect(mockAdmitted).not.toHaveBeenCalled();
          } finally {
            realm.stop();
            await setup;
          }
        }
      );

      it('undoes at the next start a wallet file stopped after its spawn whose secondary account is not admitted', async () => {
        const { Vault } = jest.requireMock('lib/miden/back/vault');
        Vault.spawnFromMidenClient.mockImplementationOnce(
          wipingSpawn(spawnedFor('current-account', 'secondary-account'))
        );
        const realm = stoppedRealm();
        mockAdmitted.mockReturnValueOnce(realm.promise);
        const setup = registerImportedWallet('pw', 'words', [], []).catch(() => undefined);
        try {
          await until(() => mockAdmitted.mock.calls.length > 0);
          mockAdmitted.mockImplementation(async accountId => accountId === 'current-account');

          const removed = await restartOver();

          expect(removed).toEqual(expect.arrayContaining([SAVED_VAULT_KEY, PENDING_ADMISSION_STORAGE_KEY]));
          expect(mockInited).toHaveBeenLastCalledWith(false);
          expect(mockAdmitted).toHaveBeenCalledWith('secondary-account');
        } finally {
          realm.stop();
          await setup;
        }
      });

      it('refuses a create without a code before the spawn, and lets a seed import without one spawn', async () => {
        const { Vault } = jest.requireMock('lib/miden/back/vault');
        await registerNewWallet(WalletType.Guardian, 'pw', 'words', false).catch(() => undefined);
        expect(Vault.spawn).not.toHaveBeenCalled();
        expect(mockUnlocked).not.toHaveBeenCalled();

        Vault.spawn.mockResolvedValueOnce(spawnedFor('recovered-account'));
        mockAdmitted.mockResolvedValueOnce(true);
        await registerNewWallet(WalletType.Guardian, 'pw', 'words', true);
        expect(Vault.spawn).toHaveBeenCalledTimes(1);
        expect(mockAdmitted).toHaveBeenCalledWith('recovered-account');
        expect(mockUnlocked).toHaveBeenCalledTimes(1);
      });

      it.each([
        [
          'a create',
          'spawn',
          () => registerNewWallet(WalletType.Guardian, 'pw-marked', 'words', false, undefined, 'secretCode12')
        ],
        ['a seed import', 'spawn', () => registerNewWallet(WalletType.Guardian, 'pw', 'words', true)],
        ['a hot-key import', 'spawnFromHotKey', () => registerWalletFromHotKey('pw', 'hot:evm')],
        ['a wallet-file import', 'spawnFromMidenClient', () => registerImportedWallet('pw', 'words', [], [])]
      ] as const)(
        '%s marks its setup before the spawn and every account it holds right after it, and clears the mark once published',
        async (_name, spawnMethod, invoke) => {
          const { Vault } = jest.requireMock('lib/miden/back/vault');
          let markedAtSpawn: unknown;
          let markedAtFirstCheck: unknown;
          let markedAtPublish: unknown;
          Vault[spawnMethod].mockImplementationOnce(async (...args: unknown[]) => {
            const opts = args.find(arg => arg && typeof arg === 'object' && 'onBeforeCommit' in arg) as
              | { onBeforeCommit?: () => Promise<void> }
              | undefined;
            if (!opts?.onBeforeCommit) {
              markedAtSpawn = stored[PENDING_ADMISSION_STORAGE_KEY];
              return wipingSpawn(spawnedFor('admitted-account', 'second-account'))(...args);
            }
            // Pre-commit phase must NOT write PENDING_ADMISSION_STORAGE_KEY before onBeforeCommit.
            expect(stored[PENDING_ADMISSION_STORAGE_KEY]).toBeUndefined();
            return wipingSpawn(spawnedFor('admitted-account', 'second-account'))(
              ...args.map(arg =>
                arg === opts
                  ? {
                      ...opts,
                      onBeforeCommit: async () => {
                        await opts.onBeforeCommit!();
                        markedAtSpawn = stored[PENDING_ADMISSION_STORAGE_KEY];
                      }
                    }
                  : arg
              )
            );
          });
          mockRedeemAccess.mockResolvedValueOnce('granted');
          mockAdmitted.mockImplementation(async () => {
            if (markedAtFirstCheck === undefined) markedAtFirstCheck = stored[PENDING_ADMISSION_STORAGE_KEY];
            return true;
          });
          mockUnlocked.mockImplementationOnce(() => {
            markedAtPublish = stored[PENDING_ADMISSION_STORAGE_KEY];
          });

          await invoke();

          expect(markedAtSpawn).toEqual([]);
          expect(markedAtFirstCheck).toEqual(['admitted-account', 'second-account']);
          expect(mockAdmitted).toHaveBeenCalledWith('second-account');
          expect(JSON.stringify(mockStorageSet.mock.calls)).not.toContain('words');
          expect(mockUnlocked).toHaveBeenCalledTimes(1);
          expect(markedAtPublish).toEqual(['admitted-account', 'second-account']);
          expect(stored).not.toHaveProperty(PENDING_ADMISSION_STORAGE_KEY);
        }
      );

      it.each([
        ['a seed import', 'spawn', () => registerNewWallet(WalletType.Guardian, 'pw', 'words', true)],
        ['a hot-key setup', 'spawnFromHotKey', () => registerWalletFromHotKey('pw', 'hot:evm')],
        ['a wallet-file restore', 'spawnFromMidenClient', () => registerImportedWallet('pw', 'words', [], [])]
      ] as const)(
        '%s that brings a second account the node does not admit is refused before publishing and leaves no vault',
        async (_name, spawnMethod, invoke) => {
          const { Vault } = jest.requireMock('lib/miden/back/vault');
          const restored = spawnedFor('current-account', 'secondary-account');
          Vault[spawnMethod].mockImplementationOnce(wipingSpawn(restored));
          mockAdmitted.mockImplementation(async accountId => accountId === 'current-account');

          const outcome = await invoke().then(
            () => 'published',
            (error: unknown) => error
          );

          expect(mockUnlocked).not.toHaveBeenCalled();
          expect(outcome).toBeInstanceOf(PublicError);
          expect(mockAdmitted).toHaveBeenCalledWith('secondary-account');
          expect(restored.retire).toHaveBeenCalledTimes(1);
          expect(stored).not.toHaveProperty(SAVED_VAULT_KEY);
          expect(stored).not.toHaveProperty(PENDING_ADMISSION_STORAGE_KEY);
        }
      );

      it.each([
        ['a seed import', 'spawn', () => registerNewWallet(WalletType.Guardian, 'pw', 'words', true)],
        ['a hot-key import', 'spawnFromHotKey', () => registerWalletFromHotKey('pw', 'hot:evm')],
        ['a wallet-file import', 'spawnFromMidenClient', () => registerImportedWallet('pw', 'words', [], [])]
      ] as const)('%s whose account the node does not admit leaves no vault', async (_name, spawnMethod, invoke) => {
        const { Vault } = jest.requireMock('lib/miden/back/vault');
        const imported = spawnedFor('unadmitted-account');
        Vault[spawnMethod].mockResolvedValueOnce(imported);
        mockAdmitted.mockResolvedValueOnce(false);

        const outcome = await invoke().then(
          () => 'published',
          (error: unknown) => error
        );
        expect(mockUnlocked).not.toHaveBeenCalled();
        expect(imported.retire).toHaveBeenCalledTimes(1);
        expect(mockStorageRemove).toHaveBeenCalled();
        expect(mockAdmitted).toHaveBeenCalledWith('unadmitted-account');
        expect(outcome).toBeInstanceOf(Error);
      });

      it.each([
        ['seed recovery', 'spawn', () => registerNewWallet(WalletType.Guardian, 'pw', 'words', true)],
        ['OnChain seed restore', 'spawn', () => registerNewWallet(WalletType.OnChain, 'pw', 'words', true)],
        ['OffChain seed restore', 'spawn', () => registerNewWallet(WalletType.OffChain, 'pw', 'words', true)],
        ['hot-key recovery', 'spawnFromHotKey', () => registerWalletFromHotKey('pw', 'hot:evm')]
      ] as const)(
        'pre-commit %s failure does not leave PENDING_ADMISSION_STORAGE_KEY=[] or call undoFailedSetup, keeping existing wallet on next init()',
        async (_name, spawnMethod, invoke) => {
          const { Vault } = jest.requireMock('lib/miden/back/vault');
          stored[SAVED_VAULT_KEY] = 'existing-wallet-vault';
          stored[PENDING_ADMISSION_STORAGE_KEY] = ['existing-account'];
          Vault[spawnMethod].mockRejectedValueOnce(new Error('guardian lookup failed'));

          await expect(invoke()).rejects.toThrow('guardian lookup failed');

          expect(stored[SAVED_VAULT_KEY]).toBe('existing-wallet-vault');
          expect(stored[PENDING_ADMISSION_STORAGE_KEY]).toEqual(['existing-account']);
          expect(mockStorageRemove).not.toHaveBeenCalled();
          expect(mockUnlocked).not.toHaveBeenCalled();

          // Existing wallet remains intact (not wiped on restart) when admitted on mainnet.
          mockAdmitted.mockResolvedValueOnce(true);
          await restartOver();
          expect(mockInited).toHaveBeenLastCalledWith(true);
        }
      );

      it.each([
        [
          'seed recovery without pre-existing marker',
          'spawn',
          () => registerNewWallet(WalletType.Guardian, 'pw', 'words', true)
        ],
        [
          'hot-key recovery without pre-existing marker',
          'spawnFromHotKey',
          () => registerWalletFromHotKey('pw', 'hot:evm')
        ]
      ] as const)(
        'pre-commit %s failure never writes PENDING_ADMISSION_STORAGE_KEY=[]',
        async (_name, spawnMethod, invoke) => {
          const { Vault } = jest.requireMock('lib/miden/back/vault');
          stored[SAVED_VAULT_KEY] = 'existing-wallet-vault';
          delete stored[PENDING_ADMISSION_STORAGE_KEY];
          Vault[spawnMethod].mockRejectedValueOnce(new Error('no guardian account'));

          await expect(invoke()).rejects.toThrow('no guardian account');

          expect(stored).not.toHaveProperty(PENDING_ADMISSION_STORAGE_KEY);
          expect(mockStorageRemove).not.toHaveBeenCalled();
        }
      );

      it.each([
        ['seed recovery', 'spawn', () => registerNewWallet(WalletType.Guardian, 'pw', 'words', true)],
        ['OnChain seed restore', 'spawn', () => registerNewWallet(WalletType.OnChain, 'pw', 'words', true)],
        ['OffChain seed restore', 'spawn', () => registerNewWallet(WalletType.OffChain, 'pw', 'words', true)],
        ['hot-key recovery', 'spawnFromHotKey', () => registerWalletFromHotKey('pw', 'hot:evm')]
      ] as const)(
        'unadmitted recovered account in %s aborts via checkAccountsAdmitted BEFORE onBeforeCommit / wipe',
        async (_name, spawnMethod, invoke) => {
          const { Vault } = jest.requireMock('lib/miden/back/vault');
          stored[SAVED_VAULT_KEY] = 'existing-wallet-vault';
          mockAdmitted.mockResolvedValueOnce(false);
          let ranBeforeCommit = false;

          Vault[spawnMethod].mockImplementationOnce(async (...args: unknown[]) => {
            const opts = args.find(arg => arg && typeof arg === 'object' && 'checkAccountsAdmitted' in arg) as
              | {
                  onBeforeCommit?: () => Promise<void>;
                  checkAccountsAdmitted?: (accountIds: string[]) => Promise<void>;
                }
              | undefined;
            if (!opts?.checkAccountsAdmitted || !opts?.onBeforeCommit) {
              throw new Error('Expected checkAccountsAdmitted and onBeforeCommit options');
            }
            await opts.checkAccountsAdmitted(['unadmitted-recovered-account']);
            ranBeforeCommit = true;
            await opts.onBeforeCommit();
            await clearStorage(false, SETUP_WIPE_KEPT_KEYS);
            return spawnedFor('unadmitted-recovered-account');
          });

          await expect(invoke()).rejects.toBeInstanceOf(PublicError);
          expect(ranBeforeCommit).toBe(false);
          expect(stored[SAVED_VAULT_KEY]).toBe('existing-wallet-vault');
          expect(stored).not.toHaveProperty(PENDING_ADMISSION_STORAGE_KEY);
          expect(mockStorageRemove).not.toHaveBeenCalled();
        }
      );
    });

    it('reads no admission for an import on a network that is not invite-only', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.spawnFromHotKey.mockResolvedValueOnce(mockVault);
      Vault.spawnFromMidenClient.mockResolvedValueOnce(mockVault);
      Vault.spawn.mockResolvedValueOnce(mockVault);
      await registerWalletFromHotKey('pw', 'hot:evm');
      await registerImportedWallet('pw', 'words', [], []);
      await registerNewWallet(WalletType.Guardian, 'pw', 'words', true);
      expect(mockAdmitted).not.toHaveBeenCalled();
      expect(mockStorageSet).not.toHaveBeenCalled();
      expect(mockUnlocked).toHaveBeenCalledTimes(3);
    });

    it('a spawn that fails leaves the realm sink as the store has it (#878)', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.spawn.mockRejectedValueOnce(new Error('hardware setup failed'));
      mockStoreState.status = WalletStatus.Idle;
      mockInstallRealmKeystore.mockClear();
      await expect(registerNewWallet(0 as any, 'pw')).rejects.toThrow('hardware setup failed');
      expect(mockInstallRealmKeystore).toHaveBeenLastCalledWith({ insertKey: null });
    });

    it('adopting the spawned vault installs its insert-key sink for the realm (#878)', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const spawned = { ...mockVault, insertKeySink: jest.fn() };
      Vault.spawn.mockResolvedValueOnce(spawned);
      mockUnlocked.mockImplementationOnce(({ vault }: { vault: unknown }) => {
        mockStoreState.status = WalletStatus.Ready;
        Object.assign(mockStoreState, { vault });
      });
      mockInstallRealmKeystore.mockClear();
      await registerNewWallet(0 as any, 'pw');
      expect(mockInstallRealmKeystore).toHaveBeenLastCalledWith({ insertKey: spawned.insertKeySink });
    });

    it('an import whose spawn fails leaves the realm sink as the store has it (#878)', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.spawnFromMidenClient.mockRejectedValueOnce(new Error('restore failed'));
      mockStoreState.status = WalletStatus.Idle;
      mockInstallRealmKeystore.mockClear();
      await expect(registerImportedWallet('pw', 'mnemonic', [], [])).rejects.toThrow('restore failed');
      expect(mockInstallRealmKeystore).toHaveBeenLastCalledWith({ insertKey: null });
    });

    it('adopting the imported vault installs its insert-key sink for the realm (#878)', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const imported = { ...mockVault, insertKeySink: jest.fn() };
      Vault.spawnFromMidenClient.mockResolvedValueOnce(imported);
      mockUnlocked.mockImplementationOnce(({ vault }: { vault: unknown }) => {
        mockStoreState.status = WalletStatus.Ready;
        Object.assign(mockStoreState, { vault });
      });
      mockInstallRealmKeystore.mockClear();
      await registerImportedWallet('pw', 'mnemonic', [], []);
      expect(mockInstallRealmKeystore).toHaveBeenLastCalledWith({ insertKey: imported.insertKeySink });
    });

    it('rides the accounts write queue: an import queued behind a spawn waits for it (#878)', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      let spawnInFlight = false;
      let importStartedWhileSpawnInFlight = false;
      Vault.spawn.mockImplementationOnce(async () => {
        spawnInFlight = true;
        await new Promise(r => setTimeout(r, 20));
        spawnInFlight = false;
        throw new Error('spawn failed after its window');
      });
      mockVault.importAccountFromPrivateKey.mockImplementationOnce(async () => {
        if (spawnInFlight) importStartedWhileSpawnInFlight = true;
        return [{ publicKey: 'pk1', name: 'A', isPublic: true, hdIndex: -1 }];
      });
      const spawning = registerNewWallet(0 as any, 'pw').catch(() => {});
      await importAccount('deadbeef', 'A');
      await spawning;
      expect(importStartedWhileSpawnInFlight).toBe(false);
    });

    it('creates new vault and unlocks', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const mockVaultInstance = {
        fetchSeedPhraseStatus: jest.fn().mockResolvedValue('stored'),
        fetchAccounts: jest.fn().mockResolvedValue([]),
        fetchSettings: jest.fn().mockResolvedValue({}),
        getCurrentAccount: jest.fn().mockResolvedValue(null),
        isOwnMnemonic: jest.fn().mockResolvedValue(false)
      };
      Vault.spawn.mockResolvedValueOnce(mockVaultInstance);

      await registerNewWallet(WalletType.Guardian, 'password123', 'mnemonic words', true, 'https://guardian.example');

      expect(Vault.spawn).toHaveBeenCalledWith(
        WalletType.Guardian,
        'password123',
        'mnemonic words',
        true,
        'https://guardian.example',
        expect.objectContaining({
          onBeforeCommit: expect.any(Function),
          checkAccountsAdmitted: expect.any(Function)
        })
      );
      expect(mockVaultInstance.fetchAccounts).toHaveBeenCalled();
      expect(mockUnlocked).toHaveBeenCalled();
    });

    it('undoes a created wallet when its setup fails after the spawn resolved (#946)', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const provisionalVault = unpublishableVault();
      Vault.spawn.mockResolvedValueOnce(provisionalVault);

      await expect(registerNewWallet(WalletType.OnChain, 'pw')).rejects.toThrow('account read failed');

      expect(provisionalVault.retire).toHaveBeenCalledTimes(1);
      expect(mockUnlocked).not.toHaveBeenCalled();
      // The spawn RESOLVED, so its own undo cannot fire: this one clears the vault it wrote.
      expect(mockStorageRemove).toHaveBeenCalled();
    });

    it('never undoes a published wallet (#946)', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.spawn.mockResolvedValueOnce(mockVault);

      await registerNewWallet(WalletType.OnChain, 'pw');

      expect(mockVault.retire).not.toHaveBeenCalled();
      expect(mockStorageRemove).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['registerNewWallet', 'spawn', () => registerNewWallet(WalletType.OnChain, 'pw')],
    ['registerWalletFromHotKey', 'spawnFromHotKey', () => registerWalletFromHotKey('pw', 'hot:evm')],
    ['registerImportedWallet', 'spawnFromMidenClient', () => registerImportedWallet('pw', 'mnemonic', [], [])]
  ] as const)(
    '%s finishes its undo before a queued retry spawns, so the undo cannot wipe the retry (#946)',
    async (_action, spawnMethod, invoke) => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const order: string[] = [];
      Vault[spawnMethod].mockResolvedValueOnce(unpublishableVault()).mockImplementationOnce(async () => {
        order.push('retry spawn');
        return mockVault;
      });
      mockStorageRemove.mockImplementation(async (removed: string[]) => {
        order.push(`remove ${removed.join(',')}`);
      });

      const failed = invoke();
      const retried = invoke();
      await expect(failed).rejects.toThrow('account read failed');
      await retried;

      expect(order).toEqual(['remove DAppEnabled', 'retry spawn']);
    }
  );

  describe('registerWalletFromHotKey', () => {
    it('rejects a missing hot-key import payload without spawning a vault', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');

      await expect(registerWalletFromHotKey('pw')).rejects.toThrow(PublicError);

      expect(Vault.spawnFromHotKey).not.toHaveBeenCalled();
      expect(mockStorageRemove).not.toHaveBeenCalled();
    });

    it('undoes an imported wallet when its setup fails after the spawn resolved (#946)', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const provisionalVault = unpublishableVault();
      Vault.spawnFromHotKey.mockResolvedValueOnce(provisionalVault);

      await expect(registerWalletFromHotKey('pw', 'hot:evm')).rejects.toThrow('account read failed');

      expect(provisionalVault.retire).toHaveBeenCalledTimes(1);
      expect(mockUnlocked).not.toHaveBeenCalled();
      expect(mockStorageRemove).toHaveBeenCalled();
    });

    it('never undoes a published wallet (#946)', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.spawnFromHotKey.mockResolvedValueOnce(mockVault);

      await registerWalletFromHotKey('pw', 'hot:evm');

      expect(mockVault.retire).not.toHaveBeenCalled();
      expect(mockStorageRemove).not.toHaveBeenCalled();
    });
  });

  describe('registerNewWallet with undefined password', () => {
    it('passes empty string when password is undefined', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const mockVaultInstance = {
        fetchSeedPhraseStatus: jest.fn().mockResolvedValue('stored'),
        fetchAccounts: jest.fn().mockResolvedValue([]),
        fetchSettings: jest.fn().mockResolvedValue({}),
        getCurrentAccount: jest.fn().mockResolvedValue(null),
        isOwnMnemonic: jest.fn().mockResolvedValue(false)
      };
      Vault.spawn.mockResolvedValueOnce(mockVaultInstance);

      await registerNewWallet(WalletType.Guardian, undefined, 'mnemonic words', true);

      expect(Vault.spawn).toHaveBeenCalledWith(
        WalletType.Guardian,
        '',
        'mnemonic words',
        true,
        undefined,
        expect.objectContaining({
          onBeforeCommit: expect.any(Function),
          checkAccountsAdmitted: expect.any(Function)
        })
      );
    });
  });

  describe('registerImportedWallet', () => {
    it('imports wallet from miden client and unlocks', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const importedAccounts = [
        { accountId: 'account-id', publicKeyCommitment: 'a1b2', authScheme: 'falcon' as const, secretKeyHex: '0102' }
      ];
      const mockVaultInstance = {
        fetchSeedPhraseStatus: jest.fn().mockResolvedValue('stored'),
        fetchAccounts: jest.fn().mockResolvedValue([]),
        fetchSettings: jest.fn().mockResolvedValue({}),
        getCurrentAccount: jest.fn().mockResolvedValue(null),
        isOwnMnemonic: jest.fn().mockResolvedValue(true)
      };
      Vault.spawnFromMidenClient.mockResolvedValueOnce(mockVaultInstance);

      await registerImportedWallet('password123', 'mnemonic words', [], importedAccounts);

      expect(mockVaultInstance.fetchAccounts).toHaveBeenCalled();
      expect(mockUnlocked).toHaveBeenCalled();
      expect(Vault.spawnFromMidenClient).toHaveBeenCalledWith('password123', 'mnemonic words', [], importedAccounts);
      expect(Vault.setup).not.toHaveBeenCalled();
    });

    it('retires a spawned vault when initialization fails before publication', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const provisionalVault = {
        fetchAccounts: jest.fn().mockRejectedValue(new Error('account read failed')),
        fetchSettings: jest.fn(),
        getCurrentAccount: jest.fn(),
        isOwnMnemonic: jest.fn(),
        retire: jest.fn()
      };
      Vault.spawnFromMidenClient.mockResolvedValueOnce(provisionalVault);

      mockStorageRemove.mockClear();

      await expect(registerImportedWallet('password', 'mnemonic', [], [])).rejects.toThrow('account read failed');
      expect(provisionalVault.retire).toHaveBeenCalledTimes(1);
      expect(mockUnlocked).not.toHaveBeenCalled();
      // The spawn RESOLVED, so its own undo cannot fire: without this one the
      // profile keeps a complete, unlockable vault while the UI reports failure.
      expect(mockStorageRemove).toHaveBeenCalled();
    });

    it('does not let a failed undo replace the failure it was undoing', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.spawnFromMidenClient.mockResolvedValueOnce({
        fetchAccounts: jest.fn().mockRejectedValue(new Error('account read failed')),
        fetchSettings: jest.fn(),
        getCurrentAccount: jest.fn(),
        isOwnMnemonic: jest.fn(),
        retire: jest.fn()
      });
      mockStorageRemove.mockRejectedValueOnce(new Error('storage unavailable'));
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      // The undo runs in a finally, so an unguarded throw there would surface the
      // storage error and hide the real cause.
      await expect(registerImportedWallet('password', 'mnemonic', [], [])).rejects.toThrow('account read failed');
      // Prove the undo was actually attempted: without this the assertion above is
      // equally satisfied by a run in which it never fired.
      expect(mockStorageRemove).toHaveBeenCalled();
      consoleErrorSpy.mockRestore();
    });

    it('keeps the endpoint override through a failed restore undo (#1174)', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.spawnFromMidenClient.mockResolvedValueOnce({
        fetchAccounts: jest.fn().mockRejectedValue(new Error('account read failed')),
        fetchSettings: jest.fn(),
        getCurrentAccount: jest.fn(),
        isOwnMnemonic: jest.fn(),
        retire: jest.fn()
      });
      const { get } = jest.requireMock('webextension-polyfill').default.storage.local;
      get.mockImplementation(async (keys: unknown) =>
        keys === null ? { DAppEnabled: true, endpoint_overrides: '{}' } : { DAppEnabled: true }
      );
      try {
        await expect(registerImportedWallet('password', 'mnemonic', [], [])).rejects.toThrow('account read failed');
        const removed = mockStorageRemove.mock.calls.flatMap(call => call[0] as string[]);
        expect(removed).toContain('DAppEnabled');
        expect(removed).not.toContain('endpoint_overrides');
      } finally {
        get.mockReset().mockResolvedValue({ DAppEnabled: true });
      }
    });
  });

  describe('registerImportedWallet with undefined params', () => {
    it('passes empty strings when password and mnemonic are undefined', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const mockVaultInstance = {
        fetchSeedPhraseStatus: jest.fn().mockResolvedValue('stored'),
        fetchAccounts: jest.fn().mockResolvedValue([]),
        fetchSettings: jest.fn().mockResolvedValue({}),
        getCurrentAccount: jest.fn().mockResolvedValue(null),
        isOwnMnemonic: jest.fn().mockResolvedValue(true)
      };
      Vault.spawnFromMidenClient.mockResolvedValueOnce(mockVaultInstance);

      await registerImportedWallet(undefined, undefined, [], []);

      expect(Vault.spawnFromMidenClient).toHaveBeenCalledWith('', '', [], []);
    });
  });

  describe('updateCurrentAccount', () => {
    it('updates current account and fires event', async () => {
      const newAccount = { publicKey: 'pk1', name: 'Account 1' };
      mockVault.setCurrentAccount.mockResolvedValueOnce(newAccount);

      await updateCurrentAccount('pk1');

      expect(mockVault.setCurrentAccount).toHaveBeenCalledWith('pk1');
      expect(mockCurrentAccountUpdated).toHaveBeenCalledWith(newAccount);
    });

    it('invokes shield reset listener only after currentAccountUpdated updates store state', async () => {
      const order: string[] = [];
      mockCurrentAccountUpdated.mockImplementationOnce(() => {
        order.push('currentAccountUpdated');
      });
      const unsub = registerShieldResetListener(() => {
        order.push('shieldReset');
      });
      try {
        mockVault.setCurrentAccount.mockResolvedValueOnce({ publicKey: 'pk2', name: 'Account 2' });
        await updateCurrentAccount('pk2');
        expect(order).toEqual(['currentAccountUpdated', 'shieldReset']);
      } finally {
        unsub();
      }
    });
  });

  describe('editAccount', () => {
    it('trims name and updates accounts, with the time of the rename', async () => {
      const updatedAccounts = { accounts: [{ publicKey: 'pk1', name: 'Trimmed' }] };
      mockVault.editAccountName.mockResolvedValueOnce(updatedAccounts);
      const renamedAt = 1_800_000_000_000;
      const now = jest.spyOn(Date, 'now').mockReturnValue(renamedAt);
      try {
        await editAccount('pk1', '  Trimmed  ');
      } finally {
        now.mockRestore();
      }

      expect(mockVault.editAccountName).toHaveBeenCalledWith('pk1', 'Trimmed', renamedAt);
      expect(mockAccountsUpdated).toHaveBeenCalledWith(updatedAccounts);
    });

    it('throws for invalid name', async () => {
      const longName = 'a'.repeat(20); // > 16 chars

      await expect(editAccount('pk1', longName)).rejects.toThrow('Invalid name');
    });

    // A rename goes to the encrypted backup at once, after the write and outside the accounts queue.
    it('runs the accounts backup refresh after the rename, and does not wait for it', async () => {
      const updatedAccounts = { accounts: [{ publicKey: 'pk1', name: 'Savings' }] };
      mockVault.editAccountName.mockResolvedValueOnce(updatedAccounts);
      mockRunBackupRefresh.mockReturnValueOnce(new Promise<BackupRefreshOutcome>(() => {}));

      await editAccount('pk1', 'Savings');

      expect(mockRunBackupRefresh).toHaveBeenCalledTimes(1);
      expect(mockRunBackupRefresh).toHaveBeenCalledWith('account-renamed');
      expect(mockRunBackupRefresh.mock.invocationCallOrder[0]).toBeGreaterThan(
        mockAccountsUpdated.mock.invocationCallOrder[0]!
      );
    });

    it('does not refresh the backup when the rename fails', async () => {
      await expect(editAccount('pk1', 'a'.repeat(20))).rejects.toThrow('Invalid name');
      mockVault.editAccountName.mockRejectedValueOnce(new Error('Account with same name already exist'));
      await expect(editAccount('pk1', 'Taken')).rejects.toThrow('same name');

      expect(mockRunBackupRefresh).not.toHaveBeenCalled();
    });
  });

  describe('updateSettings', () => {
    it('updates settings and fires event', async () => {
      const newSettings = { contacts: [] };
      mockVault.updateSettings.mockResolvedValueOnce(newSettings);

      await updateSettings({ contacts: [] });

      expect(mockVault.updateSettings).toHaveBeenCalledWith({ contacts: [] });
      expect(mockSettingsUpdated).toHaveBeenCalledWith(newSettings);
    });

    // A changed contacts list goes to the encrypted backup at once, after the vault write.
    it('runs the contacts backup refresh after the write when the settings carry contacts', async () => {
      const contacts = [{ address: 'mtst1friend', name: 'Friend' }];
      mockVault.updateSettings.mockResolvedValueOnce({ contacts });

      await updateSettings({ contacts });

      expect(mockRunBackupRefresh).toHaveBeenCalledTimes(1);
      expect(mockRunBackupRefresh).toHaveBeenCalledWith('contacts-changed');
      expect(mockRunBackupRefresh.mock.invocationCallOrder[0]).toBeGreaterThan(
        mockSettingsUpdated.mock.invocationCallOrder[0]!
      );
    });

    it('runs the contacts backup refresh for an emptied contacts list too', async () => {
      mockVault.updateSettings.mockResolvedValueOnce({ contacts: [] });

      await updateSettings({ contacts: [] });

      expect(mockRunBackupRefresh).toHaveBeenCalledWith('contacts-changed');
    });

    it('leaves wallet state and backup unchanged for an empty settings update', async () => {
      await updateSettings({});

      expect(mockVault.updateSettings).not.toHaveBeenCalled();
      expect(mockSettingsUpdated).not.toHaveBeenCalled();
      expect(mockRunBackupRefresh).not.toHaveBeenCalled();
    });

    it('does not refresh the backup when the vault write fails', async () => {
      mockVault.updateSettings.mockRejectedValueOnce(new Error('write failed'));

      await expect(updateSettings({ contacts: [] })).rejects.toThrow('write failed');

      expect(mockRunBackupRefresh).not.toHaveBeenCalled();
    });

    it('does not wait for the backup refresh before it resolves', async () => {
      mockVault.updateSettings.mockResolvedValueOnce({ contacts: [] });
      mockRunBackupRefresh.mockReturnValueOnce(new Promise<BackupRefreshOutcome>(() => {}));

      await expect(updateSettings({ contacts: [] })).resolves.toBeUndefined();
      expect(mockRunBackupRefresh).toHaveBeenCalledTimes(1);
    });
  });

  describe('encrypted backup', () => {
    it('refreshBackup runs the refresh of the named event and returns its outcome', async () => {
      mockRunBackupRefresh.mockResolvedValueOnce('updated');

      await expect(refreshBackup('activity-open')).resolves.toBe('updated');
      expect(mockRunBackupRefresh).toHaveBeenCalledWith('activity-open');
    });

    it('refreshBackup merges sanitized badge witnesses inside the badge storage turn and aborts on lock, wipe, or vault replacement', async () => {
      const witnesses = {
        'first-send': { transactionIds: [`0x${'A'.repeat(64)}`, 'bad-tx'], verifiedAt: 123 }
      };
      const sanitizedWitnesses = {
        'first-send': { transactionIds: ['a'.repeat(64)], verifiedAt: 123 }
      };

      // Locked at entry: returns 'locked' without writing witnesses or scheduling sync.
      mockStoreState.status = WalletStatus.Locked;
      await expect(refreshBackup('badges-changed', witnesses)).resolves.toBe('locked');
      expect(mockVault.mergeBadgeSyncPrivateRecord).not.toHaveBeenCalled();
      expect(mockRunBackupRefresh).not.toHaveBeenCalled();

      // Unlocked: saves sanitized witnesses inside BADGE_STORAGE_KEY turn and forwards token.
      mockStoreState.status = WalletStatus.Ready;
      Object.assign(mockStoreState, { vault: mockVault });
      mockRunBackupRefresh.mockResolvedValueOnce('unchanged');
      mockLocksRequest.mockClear();
      await expect(refreshBackup('badges-changed', witnesses)).resolves.toBe('unchanged');
      expect(mockLocksRequest).toHaveBeenCalledWith(BADGE_STORAGE_KEY, expect.any(Function));
      expect(mockVault.mergeBadgeSyncPrivateRecord).toHaveBeenCalledWith({ witnesses: sanitizedWitnesses });
      expect(mockRunBackupRefresh).toHaveBeenCalledWith(
        'badges-changed',
        expect.objectContaining({ generation: 0, storageEpoch: expect.any(Number) })
      );

      // Vault replaced while waiting for BADGE_STORAGE_KEY turn: aborts cleanly without merging into stale vault.
      mockVault.mergeBadgeSyncPrivateRecord.mockClear();
      mockRunBackupRefresh.mockClear();
      let releaseTurn: () => void = () => {};
      const turnGate = new Promise<void>(resolve => {
        releaseTurn = resolve;
      });
      let enteredTurn = false;
      nextLockGate = async () => {
        enteredTurn = true;
        await turnGate;
      };
      const replacementPending = refreshBackup('badges-changed', witnesses);
      while (!enteredTurn) await new Promise(resolve => setTimeout(resolve, 0));
      Object.assign(mockStoreState, { vault: { ...mockVault } });
      releaseTurn();
      await expect(replacementPending).resolves.toBe('locked');
      expect(mockVault.mergeBadgeSyncPrivateRecord).not.toHaveBeenCalled();
      expect(mockRunBackupRefresh).not.toHaveBeenCalled();

      // Storage wiped while waiting for BADGE_STORAGE_KEY turn: aborts cleanly without merging or scheduling sync.
      Object.assign(mockStoreState, { vault: mockVault });
      let releaseWipeTurn: () => void = () => {};
      const wipeTurnGate = new Promise<void>(resolve => {
        releaseWipeTurn = resolve;
      });
      let enteredWipeTurn = false;
      nextLockGate = async () => {
        enteredWipeTurn = true;
        await wipeTurnGate;
      };
      const wipePending = refreshBackup('badges-changed', witnesses);
      while (!enteredWipeTurn) await new Promise(resolve => setTimeout(resolve, 0));
      onBackupStorageCleared();
      releaseWipeTurn();
      await expect(wipePending).resolves.toBe('locked');
      expect(mockVault.mergeBadgeSyncPrivateRecord).not.toHaveBeenCalled();
      expect(mockRunBackupRefresh).not.toHaveBeenCalled();

      // Locked during vault.mergeBadgeSyncPrivateRecord: returns 'locked' without calling runBackupRefresh.
      Object.assign(mockStoreState, { vault: mockVault });
      mockVault.mergeBadgeSyncPrivateRecord.mockImplementationOnce(async () => {
        mockStoreState.status = WalletStatus.Locked;
        return { record: { v: 1, witnesses: {}, credentials: {} }, changed: true };
      });
      await expect(refreshBackup('badges-changed', witnesses)).resolves.toBe('locked');
      expect(mockRunBackupRefresh).not.toHaveBeenCalled();

      // Vault write error during mergeBadgeSyncPrivateRecord: returns 'failed' without calling runBackupRefresh.
      mockStoreState.status = WalletStatus.Ready;
      Object.assign(mockStoreState, { vault: mockVault });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      mockVault.mergeBadgeSyncPrivateRecord.mockRejectedValueOnce(new Error('vault write failed'));
      try {
        await expect(refreshBackup('badges-changed', witnesses)).resolves.toBe('failed');
        expect(mockRunBackupRefresh).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('deleteBackup deletes the backup profile and returns its outcome', async () => {
      mockDeleteBackupProfile.mockResolvedValueOnce('disabled');

      await expect(deleteBackup()).resolves.toBe('disabled');
      expect(mockDeleteBackupProfile).toHaveBeenCalledTimes(1);
      expect(mockRunBackupRefresh).not.toHaveBeenCalled();
    });

    it('getAlertsPublicKey and signAlertsLogin delegate to vault and enforce strict login grammar & pubkey match', async () => {
      const pub66 = `02${'a'.repeat(64)}`;
      mockVault.alertsPublicKey.mockResolvedValue(pub66);
      await expect(getAlertsPublicKey()).resolves.toBe(pub66);

      const validChallenge = `miden-alerts:login:nonce_abcdef123456:${pub66}`;
      mockVault.signWithAlertsKey.mockResolvedValueOnce('deadbeef');
      await expect(signAlertsLogin(validChallenge)).resolves.toBe('deadbeef');
      expect(mockVault.signWithAlertsKey).toHaveBeenCalledWith(validChallenge);

      expect(() => signAlertsLogin('arbitrary-non-login-payload')).toThrow('Invalid alerts login challenge');
      await expect(signAlertsLogin(`miden-alerts:login:nonce_abcdef123456:02${'b'.repeat(64)}`)).rejects.toThrow(
        'Alerts login challenge public key mismatch'
      );

      mockVault.alertsE2eePublicKey.mockResolvedValueOnce('e2ee_pub_b64url');
      await expect(getAlertsE2eePublicKey()).resolves.toBe('e2ee_pub_b64url');

      mockVault.decryptAlertEnvelope.mockResolvedValueOnce({ detailedTitle: 'Margin urgent' });
      const ctx = { profileId: 'p1', deviceId: 'd1', eventId: 'e1' };
      await expect(decryptAlertEnvelope('env_b64url', ctx)).resolves.toEqual({ detailedTitle: 'Margin urgent' });
      expect(mockVault.decryptAlertEnvelope).toHaveBeenCalledWith('env_b64url', ctx);
    });
  });

  describe('spending limits', () => {
    const ACCOUNT = 'account-a';

    beforeEach(async () => {
      // A 1:1 passthrough by default: most cases here exercise the message-layer plumbing, not
      // real dollar valuation, which policy.test.ts and valuation.test.ts already cover.
      mockedResolve.mockImplementation(async spends => spends.reduce((total, spend) => total + spend.amount, 0n));
      await saveSpendingLimit({ accountId: ACCOUNT, limit: '50000000' }, undefined, true);
    });

    it('returns the one configuration for an account', async () => {
      await expect(getSpendingLimit(ACCOUNT)).resolves.toMatchObject({ limit: '50000000' });
    });

    it('reports no configuration for an account with none', async () => {
      await expect(getSpendingLimit('account-unconfigured')).resolves.toBeUndefined();
    });

    it('rejects a non-canonical transport amount without writing it', async () => {
      await expect(saveSpendingLimit({ accountId: 'account-b', limit: '090' }, undefined, true)).rejects.toThrow(
        /policy is unavailable/i
      );
      await expect(spendingLimits.get('account-b')).resolves.toBeUndefined();
    });

    it('assesses a multi-asset proposal as one dollar figure', async () => {
      mockedResolve.mockResolvedValueOnce(4_010_000_000n);

      const assessment = await assessOutgoingSpendingLimit(ACCOUNT, [
        { faucetId: 'eth', amount: '1000000000000000000' },
        { faucetId: 'usdc', amount: '10000000' }
      ]);

      expect(assessment?.usdAmount).toBe('4010000000');
    });

    it('surfaces a price failure as its own code rather than a policy failure', async () => {
      mockedResolve.mockRejectedValue(new SpendingLimitPriceUnavailableError('ETH'));

      await expect(assessOutgoingSpendingLimit(ACCOUNT, [{ faucetId: 'eth', amount: '1' }])).rejects.toMatchObject({
        code: 'SPENDING_LIMIT_PRICE_UNAVAILABLE'
      });
    });

    it('reports no assessment when the account has no policy', async () => {
      // The transport must distinguish "no limit configured" from "assessed and fine": the dApp
      // and UI branches both key off undefined to skip the challenge entirely.
      await expect(
        assessOutgoingSpendingLimit('account-unconfigured', [{ faucetId: 'faucet-a', amount: '20' }])
      ).resolves.toBeUndefined();
    });

    it('serializes a breach built from real transaction history', async () => {
      const now = Math.floor(Date.now() / 1000);
      const previous = new SendTransaction(ACCOUNT, 90n, 'account-b', 'faucet-a', NoteTypeEnum.Public);
      previous.initiatedAt = now - 1;
      await transactions.add({ ...previous, spentUsd: 40_000_000n });

      mockedResolve.mockResolvedValueOnce(20_000_000n);

      await expect(
        assessOutgoingSpendingLimit(ACCOUNT, [{ faucetId: 'faucet-a', amount: '20' }])
      ).resolves.toMatchObject({
        usdAmount: '20000000',
        breach: { spent: '40000000', overBy: '10000000' }
      });
    });

    it('reports no configuration back when a save removes the limit', async () => {
      const stored = await getSpendingLimit(ACCOUNT);

      // Clearing the limit deletes the record, and the caller needs undefined rather than a
      // stale row so the settings screen stops showing a limit that no longer exists.
      await expect(saveSpendingLimit({ accountId: ACCOUNT }, stored?.revision, true)).resolves.toBeUndefined();
      await expect(getSpendingLimit(ACCOUNT)).resolves.toBeUndefined();
    });

    it('rejects a non-canonical preflight proposal amount', async () => {
      await expect(assessOutgoingSpendingLimit(ACCOUNT, [{ faucetId: 'faucet-a', amount: '020' }])).rejects.toThrow(
        /policy is unavailable/i
      );
    });
  });

  describe('strict authentication', () => {
    it('reports the configured protectors', async () => {
      const { Vault: MockVault } = jest.requireMock('lib/miden/back/vault');
      MockVault.hasHardwareProtector.mockResolvedValueOnce(true);
      MockVault.hasPasswordProtector.mockResolvedValueOnce(false);

      await expect(getStrictAuthenticationProtectors()).resolves.toEqual({ hardware: true, password: false });
    });

    it('verifies without adopting another vault', async () => {
      const { Vault: MockVault } = jest.requireMock('lib/miden/back/vault');
      MockVault.verifyProtector.mockResolvedValueOnce(undefined);

      await expect(verifyStrictActionAuthentication('secret', 'remove-device')).resolves.toBeUndefined();
      expect(MockVault.verifyProtector).toHaveBeenCalledWith('secret', 'remove-device');
    });
  });

  describe('signTransaction', () => {
    it('calls vault signTransaction', async () => {
      mockVault.signTransaction.mockResolvedValueOnce('signature');

      const result = await signTransaction('pk1', 'inputs');

      expect(mockVault.signTransaction).toHaveBeenCalledWith('pk1', 'inputs');
      expect(result).toBe('signature');
    });
  });

  describe('signRelay', () => {
    const CHAIN_ID = 11155111;
    // The pinned v1 relay key of Hardhat key #0 (lib/miden/relay-key/derive.test.ts) and its address.
    const relayKey = privateKeyToAccount('0x1772fe91fd5a0e606a5fed77763cffebdf7d0a44f86be481c60319286db10e6f');
    const RELAY_ADDRESS = '0x69ee74A6F96658C72fb4Db3bDE950972cc865bfA';
    const CHAIN: RelayChainConfig = {
      key: 'sepolia',
      chainId: CHAIN_ID,
      executor: TEST_EXECUTOR,
      calibur: SEPOLIA_CALIBUR_PIN,
      maxFeeMicroUsd: 500_000
    };
    const salt: Hex = `0x${'0'.repeat(24)}${SEPOLIA_CALIBUR_PIN.address.slice(2).toLowerCase()}`;
    const calls: BatchCall[] = [
      { to: TEST_TARGET, value: 0n, data: '0xcafe0001' },
      buildFeeCall({ token: TEST_ERC20, recipient: TEST_FEE_RECIPIENT, amount: 1000n })
    ];
    const batchRequest = (deadline: number): RelaySignRequest => ({
      op: 'batch',
      chainId: CHAIN_ID,
      calls: calls.map(call => ({ to: call.to, value: call.value.toString(), data: call.data })),
      batchNonce: batchNonceOf(2n).toString(),
      salt,
      deadline
    });

    beforeEach(() => {
      jest.useFakeTimers({ now: 1_800_000_000_000, doNotFake: ['nextTick', 'setImmediate'] });
      mockInitBridgeConfig.mockClear();
      mockGetRelayChain.mockReset().mockReturnValue(CHAIN);
      mockVault.fetchAccounts.mockResolvedValue([{ publicKey: 'pk1_suffix', relayEvmAddress: RELAY_ADDRESS }]);
      mockVault.signRelayDigest
        .mockReset()
        .mockImplementation(async (_pk: string, digest: Hex) => relayKey.sign({ hash: digest }));
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('signs an authorization to the pinned Calibur and returns it split', async () => {
      const result = await signRelay('pk1_suffix', { op: 'authorization', chainId: CHAIN_ID, nonce: 5 });

      const unsigned = { address: SEPOLIA_CALIBUR_PIN.address, chainId: CHAIN_ID, nonce: 5 };
      expect(mockInitBridgeConfig).toHaveBeenCalledTimes(1);
      expect(mockGetRelayChain).toHaveBeenCalledWith(CHAIN_ID);
      expect(mockVault.signRelayDigest).toHaveBeenCalledWith('pk1_suffix', hashAuthorization(unsigned));
      if (result.op !== 'authorization') throw new Error('expected an authorization');
      expect(result.authorization).toEqual(expect.objectContaining(unsigned));
      expect([0, 1]).toContain(result.authorization.yParity);
      expect(await recoverAuthorizationAddress({ authorization: result.authorization })).toBe(RELAY_ADDRESS);
    });

    it("signs a batch of the request's calls with the config executor and the account's relay address", async () => {
      const request = batchRequest(1_800_000_600);
      const result = await signRelay('pk1_suffix', request);

      const expected = planRelaySignature(request, {
        relayAddress: RELAY_ADDRESS,
        chain: CHAIN,
        nowSeconds: 1_800_000_000
      });
      expect(mockVault.signRelayDigest).toHaveBeenCalledWith('pk1_suffix', expected.digest);
      expect(result).toEqual({
        op: 'batch',
        digest: expected.digest,
        signature: await relayKey.sign({ hash: expected.digest })
      });
    });

    it('refuses a batch whose deadline is past 24 hours from the clock', async () => {
      await expect(signRelay('pk1_suffix', batchRequest(1_800_000_000 + 86_401))).rejects.toThrow(
        new PublicError('Relay signature refused: deadline')
      );
      expect(mockVault.signRelayDigest).not.toHaveBeenCalled();
    });

    it('refuses while the relay does not serve the chain', async () => {
      mockGetRelayChain.mockReturnValue(null);
      await expect(signRelay('pk1_suffix', { op: 'authorization', chainId: CHAIN_ID, nonce: 0 })).rejects.toThrow(
        PublicError
      );
      expect(mockVault.signRelayDigest).not.toHaveBeenCalled();
    });

    it('refuses a batch with a call to the relay address itself', async () => {
      const request = batchRequest(1_800_000_600);
      if (request.op !== 'batch') throw new Error('expected a batch');
      const selfCall: RelaySignRequest = { ...request, calls: [{ to: RELAY_ADDRESS, value: '0', data: '0x' }] };
      await expect(signRelay('pk1_suffix', selfCall)).rejects.toThrow('Relay signature refused: call-to');
      expect(mockVault.signRelayDigest).not.toHaveBeenCalled();
    });

    it('passes on an error that is not a rule refusal', async () => {
      mockVault.signRelayDigest.mockRejectedValueOnce(new PublicError('Failed to sign relay payload'));
      await expect(signRelay('pk1_suffix', batchRequest(1_800_000_600))).rejects.toThrow(
        'Failed to sign relay payload'
      );
    });

    it('refuses a caller-supplied digest', async () => {
      const base: RelaySignRequest = { op: 'authorization', chainId: CHAIN_ID, nonce: 0 };
      // A port can deliver any shape; this one passes the type but asks for a raw digest.
      const hostile = Object.assign({}, base, { op: 'typed-data', digest: `0x${'11'.repeat(32)}` });
      await expect(signRelay('pk1_suffix', hostile)).rejects.toThrow('Relay signature refused: op');
      expect(mockVault.signRelayDigest).not.toHaveBeenCalled();
    });

    it('refuses an account with no relay address', async () => {
      mockVault.fetchAccounts.mockResolvedValue([{ publicKey: 'pk1_suffix' }]);
      await expect(signRelay('pk1_suffix', { op: 'authorization', chainId: CHAIN_ID, nonce: 0 })).rejects.toThrow(
        'Account has no relay key'
      );
      expect(mockVault.signRelayDigest).not.toHaveBeenCalled();
    });

    it('refuses a request with no chain before it reads the config', async () => {
      const base: RelaySignRequest = { op: 'authorization', chainId: CHAIN_ID, nonce: 0 };
      const hostile = Object.assign({}, base, { chainId: 0 });
      await expect(signRelay('pk1_suffix', hostile)).rejects.toThrow('Relay signature refused: chain-id');
      expect(mockInitBridgeConfig).not.toHaveBeenCalled();
    });
  });

  describe('getAuthSecretKey', () => {
    it('calls vault getAuthSecretKey', async () => {
      mockVault.getAuthSecretKey.mockResolvedValueOnce('secret-key');

      const result = await getAuthSecretKey('key-id');

      expect(mockVault.getAuthSecretKey).toHaveBeenCalledWith('key-id');
      expect(result).toBe('secret-key');
    });
  });

  describe('setGuardianOperatorCommitment', () => {
    it('updates the vault and fires accountsUpdated', async () => {
      const updated = { accounts: [], currentAccount: undefined };
      mockVault.setGuardianOperatorCommitment.mockResolvedValueOnce(updated);

      await setGuardianOperatorCommitment('pk1', 'commitment-hex');

      expect(mockVault.setGuardianOperatorCommitment).toHaveBeenCalledWith('pk1', 'commitment-hex');
      expect(mockAccountsUpdated).toHaveBeenCalledWith(updated);
    });
  });

  describe('importHotKeyPair', () => {
    it('hands the pair to the vault and fires accountsUpdated', async () => {
      const updated = { accounts: [], currentAccount: undefined };
      mockVault.importHotKeyPair.mockResolvedValueOnce(updated);

      await importHotKeyPair('pk1', 'hot:evm');

      expect(mockVault.importHotKeyPair).toHaveBeenCalledWith('pk1', 'hot:evm');
      expect(mockAccountsUpdated).toHaveBeenCalledWith(updated);
    });
  });

  describe('swapHotKey', () => {
    it('passes the expectation to the vault and fires accountsUpdated (#1233)', async () => {
      const updated = { accounts: [], currentAccount: undefined };
      mockVault.swapHotKey.mockResolvedValueOnce(updated);

      await swapHotKey('pk1', 'new-pub', 'old-pub');

      expect(mockVault.swapHotKey).toHaveBeenCalledWith('pk1', 'new-pub', 'old-pub');
      expect(mockAccountsUpdated).toHaveBeenCalledWith(updated);
    });

    it('passes no expectation when the caller passes none (#1233)', async () => {
      mockVault.swapHotKey.mockResolvedValueOnce({ accounts: [], currentAccount: undefined });

      await swapHotKey('pk1', 'new-pub');

      expect(mockVault.swapHotKey).toHaveBeenCalledWith('pk1', 'new-pub', undefined);
    });
  });

  describe('setGuardianSyncStatus', () => {
    it('updates the vault and fires accountsUpdated', async () => {
      const updated = { accounts: [], currentAccount: undefined };
      mockVault.setGuardianSyncStatus.mockResolvedValueOnce(updated);

      await setGuardianSyncStatus('pk1', 'needs-user-input');

      expect(mockVault.setGuardianSyncStatus).toHaveBeenCalledWith('pk1', 'needs-user-input');
      expect(mockAccountsUpdated).toHaveBeenCalledWith(updated);
    });
  });

  describe('checkGuardianDrift', () => {
    it('delegates to resolveGuardianDrift and broadcasts the refreshed account state when changed', async () => {
      const { resolveGuardianDrift } = jest.requireMock('lib/miden/back/guardian-drift');
      const accounts = [{ publicKey: 'pk1' }];
      const currentAccount = accounts[0];
      mockVault.fetchAccounts.mockResolvedValue(accounts);
      mockVault.getCurrentAccount.mockResolvedValue(currentAccount);
      resolveGuardianDrift.mockResolvedValueOnce({ status: 'needs-user-input', changed: true });

      const result = await checkGuardianDrift('pk1');

      expect(result).toBe('needs-user-input');
      expect(resolveGuardianDrift).toHaveBeenCalledWith(expect.any(Object), 'pk1');
      expect(mockAccountsUpdated).toHaveBeenCalledWith({ accounts, currentAccount });
    });

    it('does not re-fetch accounts or broadcast when resolveGuardianDrift reports no change (no-op drift check)', async () => {
      const { resolveGuardianDrift } = jest.requireMock('lib/miden/back/guardian-drift');
      resolveGuardianDrift.mockResolvedValueOnce({ status: 'in-sync', changed: false });
      mockVault.fetchAccounts.mockClear();
      mockVault.getCurrentAccount.mockClear();

      const result = await checkGuardianDrift('pk1');

      expect(result).toBe('in-sync');
      expect(mockVault.fetchAccounts).not.toHaveBeenCalled();
      expect(mockVault.getCurrentAccount).not.toHaveBeenCalled();
      expect(mockAccountsUpdated).not.toHaveBeenCalled();
    });

    it('wires the vault adapter passed to resolveGuardianDrift to the real vault methods', async () => {
      const { resolveGuardianDrift } = jest.requireMock('lib/miden/back/guardian-drift');
      const accounts = [
        { publicKey: 'pk1', guardianOperatorCommitment: 'abc' },
        { publicKey: 'pk2', guardianOperatorCommitment: 'def' }
      ];
      mockVault.fetchAccounts.mockResolvedValue(accounts);
      mockVault.getCurrentAccount.mockResolvedValue(undefined);
      mockVault.updateGuardianBinding.mockResolvedValueOnce({
        outcome: 'applied',
        accounts,
        currentAccount: undefined
      });
      mockVault.setGuardianSyncStatus.mockResolvedValueOnce({ accounts, currentAccount: undefined });

      resolveGuardianDrift.mockImplementationOnce(async (driftVault: any, pk: string) => {
        const account = await driftVault.getAccount(pk);
        expect(account).toEqual(accounts[0]);
        await driftVault.updateGuardianBinding(pk, 7, {
          guardianEndpoint: 'https://new-operator',
          guardianOperatorCommitment: 'newC'
        });
        await driftVault.setGuardianSyncStatus(pk, 'in-sync');
        return { status: 'in-sync', changed: true };
      });

      await checkGuardianDrift('pk1');

      expect(mockVault.updateGuardianBinding).toHaveBeenCalledWith('pk1', 7, {
        guardianEndpoint: 'https://new-operator',
        guardianOperatorCommitment: 'newC'
      });
      expect(mockVault.setGuardianSyncStatus).toHaveBeenCalledWith('pk1', 'in-sync');
    });

    it("adapter's getAccount returns undefined when no account matches the public key", async () => {
      const { resolveGuardianDrift } = jest.requireMock('lib/miden/back/guardian-drift');
      mockVault.fetchAccounts.mockResolvedValue([{ publicKey: 'other-pk' }]);
      mockVault.getCurrentAccount.mockResolvedValue(undefined);

      resolveGuardianDrift.mockImplementationOnce(async (driftVault: any, pk: string) => {
        const account = await driftVault.getAccount(pk);
        expect(account).toBeUndefined();
        return { status: 'in-sync', changed: false };
      });

      await checkGuardianDrift('missing-pk');
    });

    it("adapter's setGuardianSyncStatusIf writes only when the check accepts the stored account", async () => {
      const { resolveGuardianDrift } = jest.requireMock('lib/miden/back/guardian-drift');
      const accounts = [{ publicKey: 'pk1' }];
      mockVault.fetchAccounts.mockResolvedValue(accounts);
      mockVault.getCurrentAccount.mockResolvedValue(undefined);
      mockVault.setGuardianSyncStatus.mockResolvedValue({ accounts, currentAccount: undefined });
      const holds = jest.fn((account?: { publicKey: string }) => account === accounts[0]);

      resolveGuardianDrift.mockImplementationOnce(async (driftVault: any, pk: string) => {
        expect(await driftVault.setGuardianSyncStatusIf(pk, 'in-sync', holds)).toBe(true);
        expect(await driftVault.setGuardianSyncStatusIf('missing-pk', 'in-sync', holds)).toBe(false);
        return { status: 'in-sync', changed: false };
      });

      await checkGuardianDrift('pk1');

      expect(holds.mock.calls).toEqual([[accounts[0]], [undefined]]);
      expect(mockVault.setGuardianSyncStatus).toHaveBeenCalledTimes(1);
      expect(mockVault.setGuardianSyncStatus).toHaveBeenCalledWith('pk1', 'in-sync');
    });

    it("runs the adapter's binding write and conditional status write inside the accounts write queue", async () => {
      const { resolveGuardianDrift } = jest.requireMock('lib/miden/back/guardian-drift');
      mockVault.fetchAccounts.mockResolvedValue([{ publicKey: 'pk1' }]);
      mockVault.getCurrentAccount.mockResolvedValue(undefined);
      mockVault.updateGuardianBinding.mockResolvedValue({
        outcome: 'applied',
        accounts: [],
        currentAccount: undefined
      });
      const holds = jest.fn(() => true);
      let releaseQueue!: () => void;
      const queueHeld = new Promise<void>(resolve => {
        releaseQueue = resolve;
      });
      // Another accounts writer holds the queue while the resolver writes.
      const writer = getAccountsWriteQueue().add(() => queueHeld);
      let writes: Promise<unknown> | undefined;
      resolveGuardianDrift.mockImplementationOnce(async (driftVault: any, pk: string) => {
        writes = Promise.all([
          driftVault.updateGuardianBinding(pk, 7, { guardianOperatorCommitment: 'newC' }),
          driftVault.setGuardianSyncStatusIf(pk, 'in-sync', holds)
        ]);
        return { status: 'in-sync', changed: false };
      });

      try {
        await checkGuardianDrift('pk1');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(mockVault.updateGuardianBinding).not.toHaveBeenCalled();
        expect(holds).not.toHaveBeenCalled();
      } finally {
        releaseQueue();
      }
      await writer;
      await writes;
      expect(mockVault.updateGuardianBinding).toHaveBeenCalledWith('pk1', 7, { guardianOperatorCommitment: 'newC' });
      expect(holds).toHaveBeenCalledTimes(1);
      expect(mockVault.setGuardianSyncStatus).toHaveBeenCalledWith('pk1', 'in-sync');
    });
  });

  describe('applyUserGuardianEndpoint', () => {
    it('persists via the guardian-drift verifier and broadcasts the refreshed account state when applied', async () => {
      const { applyUserGuardianEndpoint: applyVerified } = jest.requireMock('lib/miden/back/guardian-drift');
      const accounts = [{ publicKey: 'pk1' }];
      const currentAccount = accounts[0];
      mockVault.fetchAccounts.mockResolvedValue(accounts);
      mockVault.getCurrentAccount.mockResolvedValue(currentAccount);
      applyVerified.mockResolvedValueOnce('applied');

      const result = await applyUserGuardianEndpoint('pk1', 'https://mine');

      expect(result).toBe('applied');
      expect(applyVerified).toHaveBeenCalledWith(expect.any(Object), 'pk1', 'https://mine');
      expect(mockAccountsUpdated).toHaveBeenCalledWith({ accounts, currentAccount });
    });

    it('does not re-read or broadcast account state when the endpoint fails verification', async () => {
      const { applyUserGuardianEndpoint: applyVerified } = jest.requireMock('lib/miden/back/guardian-drift');
      applyVerified.mockResolvedValueOnce('mismatch');
      mockAccountsUpdated.mockClear();
      mockVault.fetchAccounts.mockReset();

      const result = await applyUserGuardianEndpoint('pk1', 'https://wrong');

      expect(result).toBe('mismatch');
      expect(mockAccountsUpdated).not.toHaveBeenCalled();
    });

    it('wires the vault adapter passed to the verifier to the real vault setters', async () => {
      const { applyUserGuardianEndpoint: applyVerified } = jest.requireMock('lib/miden/back/guardian-drift');
      const accounts = [{ publicKey: 'pk1', guardianOperatorCommitment: 'abc' }];
      mockVault.fetchAccounts.mockResolvedValue(accounts);
      mockVault.getCurrentAccount.mockResolvedValue(undefined);
      mockVault.updateGuardianBinding.mockResolvedValueOnce({
        outcome: 'applied',
        accounts,
        currentAccount: undefined
      });
      mockVault.setGuardianSyncStatus.mockResolvedValueOnce({ accounts, currentAccount: undefined });

      applyVerified.mockImplementationOnce(async (driftVault: any, pk: string) => {
        const account = await driftVault.getAccount(pk);
        expect(account).toEqual(accounts[0]);
        await driftVault.updateGuardianBinding(pk, 7, {
          guardianEndpoint: 'https://new-operator',
          guardianOperatorCommitment: 'newC'
        });
        await driftVault.setGuardianSyncStatus(pk, 'in-sync');
        return true;
      });

      await applyUserGuardianEndpoint('pk1', 'https://new-operator');

      expect(mockVault.updateGuardianBinding).toHaveBeenCalledWith('pk1', 7, {
        guardianEndpoint: 'https://new-operator',
        guardianOperatorCommitment: 'newC'
      });
      expect(mockVault.setGuardianSyncStatus).toHaveBeenCalledWith('pk1', 'in-sync');
    });
  });

  // The rollback the pending-rotation recheck runs when the node discards a
  // guardian switch. The decision itself lives in `guardian-drift` next to the
  // on-chain authority check it needs (see `guardian-drift.test.ts`); what this
  // action owes is the queued vault and a broadcast that fires ONLY on a write.
  describe('revertGuardianEndpointAfterDiscard', () => {
    it('broadcasts the new accounts once the rollback actually wrote', async () => {
      const { revertGuardianEndpointAfterDiscard: revert } = jest.requireMock('lib/miden/back/guardian-drift');
      const accounts = [{ publicKey: 'pk1', guardianEndpoint: 'https://old' }];
      revert.mockResolvedValueOnce('reverted');
      mockVault.fetchAccounts.mockResolvedValue(accounts);
      mockVault.getCurrentAccount.mockResolvedValue(accounts[0]);

      const result = await revertGuardianEndpointAfterDiscard('pk1', 'https://new', 'https://old');

      expect(result).toBe('reverted');
      expect(revert).toHaveBeenCalledWith(expect.any(Object), 'pk1', 'https://new', 'https://old');
      expect(mockAccountsUpdated).toHaveBeenCalledWith({ accounts, currentAccount: accounts[0] });
    });

    // `'superseded'` and `'stale'` both mean nothing was written. Broadcasting
    // on them would push a fresh `accounts` array on every recheck tick, and the
    // frontend re-renders on identity, not on value.
    it.each(['superseded', 'stale'])('stays silent when the rollback did not write (%s)', async outcome => {
      const { revertGuardianEndpointAfterDiscard: revert } = jest.requireMock('lib/miden/back/guardian-drift');
      revert.mockResolvedValueOnce(outcome);
      mockAccountsUpdated.mockClear();

      const result = await revertGuardianEndpointAfterDiscard('pk1', 'https://new', 'https://old');

      expect(result).toBe(outcome);
      expect(mockAccountsUpdated).not.toHaveBeenCalled();
    });
  });

  describe('getAllDAppSessions', () => {
    it('returns all DApp sessions', async () => {
      const { getAllDApps } = jest.requireMock('./dapp');
      getAllDApps.mockResolvedValueOnce({ 'https://example.com': [] });

      const result = await getAllDAppSessions();

      expect(result).toEqual({ 'https://example.com': [] });
    });
  });

  describe('revealMnemonic', () => {
    it('calls Vault.revealMnemonic with password', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.revealMnemonic.mockResolvedValueOnce('word1 word2 word3');

      const result = await revealMnemonic('password123');

      expect(Vault.revealMnemonic).toHaveBeenCalledWith('password123');
      expect(result).toBe('word1 word2 word3');
    });
  });

  describe('exportAccountFile', () => {
    const installedGetKey = () => mockInstallRealmKeystore.mock.calls.at(-1)?.[0].getKey;

    it('exports under one lock and removes the scoped key reader after success', async () => {
      await expect(exportAccountFile('mtst1account_suffix', 'password123')).resolves.toBe('BAUG');

      expect(mockWithAccountFileKeyReader).toHaveBeenCalledWith(
        'mtst1account_suffix',
        'password123',
        expect.any(Function)
      );
      expect(mockWithWasmClientLock).toHaveBeenCalledWith(expect.any(Function), { label: 'export-account-file' });
      expect(mockAssertWasmHoldCurrent).toHaveBeenCalledWith(
        mockHold,
        'export-account-file',
        'after client acquisition'
      );
      expect(mockExportAccountFile).toHaveBeenCalledWith('mtst1account_suffix', expect.any(Function));
      expect(mockUninstallRealmKeystore).toHaveBeenCalledWith({ getKey: installedGetKey() });
      expect(mockRealmGetKey).toBeNull();
    });

    it('zeroes the exported bytes it owns once they have been encoded', async () => {
      const exported = new Uint8Array([4, 5, 6]);
      mockExportAccountFile.mockResolvedValueOnce(exported);

      await expect(exportAccountFile('mtst1account_suffix', 'password123')).resolves.toBe('BAUG');

      expect(Array.from(exported)).toEqual([0, 0, 0]);
    });

    it('removes the scoped key reader when installation fails after assigning it', async () => {
      mockInstallRealmKeystore.mockImplementationOnce(callbacks => {
        mockRealmGetKey = callbacks.getKey;
        throw new Error('install failed');
      });

      await expect(exportAccountFile('mtst1account', 'password123')).rejects.toThrow('install failed');

      expect(mockUninstallRealmKeystore).toHaveBeenCalledWith({ getKey: installedGetKey() });
      expect(mockRealmGetKey).toBeNull();
    });

    it('removes the scoped key reader when client acquisition fails', async () => {
      mockGetMidenClient.mockRejectedValueOnce(new Error('client unavailable'));

      await expect(exportAccountFile('mtst1account', 'password123')).rejects.toThrow('client unavailable');

      expect(mockUninstallRealmKeystore).toHaveBeenCalledWith({ getKey: installedGetKey() });
      expect(mockRealmGetKey).toBeNull();
    });

    it('removes the scoped key reader when the lock hold is no longer current', async () => {
      mockAssertWasmHoldCurrent.mockImplementationOnce(() => {
        throw new Error('operation abandoned');
      });

      await expect(exportAccountFile('mtst1account', 'password123')).rejects.toThrow('operation abandoned');

      expect(mockExportAccountFile).not.toHaveBeenCalled();
      expect(mockUninstallRealmKeystore).toHaveBeenCalledWith({ getKey: installedGetKey() });
      expect(mockRealmGetKey).toBeNull();
    });

    it('removes the scoped key reader when SDK export fails', async () => {
      mockExportAccountFile.mockRejectedValueOnce(new Error('SDK export failed'));

      await expect(exportAccountFile('mtst1account', 'password123')).rejects.toThrow('SDK export failed');

      expect(mockUninstallRealmKeystore).toHaveBeenCalledWith({ getKey: installedGetKey() });
      expect(mockRealmGetKey).toBeNull();
    });

    it('removes the scoped key reader when the lock abandons a parked SDK export', async () => {
      let finishExport!: (bytes: Uint8Array) => void;
      const parkedExport = new Promise<Uint8Array>(resolve => {
        finishExport = resolve;
      });
      const abandonedOperations: Promise<unknown>[] = [];
      mockExportAccountFile.mockReturnValueOnce(parkedExport);
      mockWithWasmClientLock.mockImplementationOnce(async operation => {
        const abandonedOperation = operation(mockHold);
        abandonedOperations.push(abandonedOperation);
        abandonedOperation.catch(() => {});
        await Promise.resolve();
        await Promise.resolve();
        throw new Error('lock watchdog abandoned export');
      });

      try {
        await expect(exportAccountFile('mtst1account', 'password123')).rejects.toThrow(
          'lock watchdog abandoned export'
        );

        expect(mockExportAccountFile).toHaveBeenCalledTimes(1);
        expect(mockUninstallRealmKeystore).toHaveBeenCalledWith({ getKey: installedGetKey() });
        expect(mockRealmGetKey).toBeNull();
      } finally {
        finishExport(new Uint8Array([4, 5, 6]));
        await Promise.all(abandonedOperations);
      }
    });

    it('removes the scoped key reader when the requested vault key is missing', async () => {
      mockVaultGetKey.mockRejectedValueOnce(new Error('Authentication key not found for account export'));
      mockExportAccountFile.mockImplementationOnce(async () => {
        await mockRealmGetKey?.(new Uint8Array([9]));
        return new Uint8Array();
      });

      await expect(exportAccountFile('mtst1account', 'password123')).rejects.toThrow(
        'Authentication key not found for account export'
      );

      expect(mockUninstallRealmKeystore).toHaveBeenCalledWith({ getKey: installedGetKey() });
      expect(mockRealmGetKey).toBeNull();
    });

    it('does not install a key reader when step-up authentication fails', async () => {
      mockWithAccountFileKeyReader.mockRejectedValueOnce(new Error('Invalid password'));

      await expect(exportAccountFile('mtst1account', 'wrong-password')).rejects.toThrow('Invalid password');

      expect(mockInstallRealmKeystore).not.toHaveBeenCalled();
      expect(mockUninstallRealmKeystore).not.toHaveBeenCalled();
      expect(mockRealmGetKey).toBeNull();
    });
  });

  describe('removeDAppSession', () => {
    it('removes DApp session for current account', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      const { removeDApp } = jest.requireMock('./dapp');
      Vault.getCurrentAccountPublicKey.mockResolvedValueOnce('current-pk');
      removeDApp.mockResolvedValueOnce(true);

      const result = await removeDAppSession('https://example.com');

      expect(Vault.getCurrentAccountPublicKey).toHaveBeenCalled();
      expect(removeDApp).toHaveBeenCalledWith('https://example.com', 'current-pk');
      expect(result).toBe(true);
    });
  });

  describe('getCurrentAccount', () => {
    it('returns current account from vault', async () => {
      const account = { publicKey: 'pk1', name: 'My Account' };
      mockVault.getCurrentAccount.mockResolvedValueOnce(account);

      const result = await getCurrentAccount();

      expect(mockVault.getCurrentAccount).toHaveBeenCalled();
      expect(result).toEqual(account);
    });
  });

  describe('adding an account on an invite-only network', () => {
    beforeEach(() => {
      Object.assign(mockStoreState, { vault: mockVault });
      mockEndpointOverride = { rpcUrl: 'https://rpc.mainnet.miden.io', networkName: MIDEN_NETWORK_NAME.MAINNET };
    });

    it.each([
      ['createHDAccount', () => createHDAccount(WalletType.Guardian, 'Second')],
      ['importAccount', () => importAccount('deadbeef', 'Imported')]
    ] as const)('%s refuses before any vault write', async (_name, add) => {
      const refusal = await add().then(
        () => 'added',
        (error: unknown) => error
      );

      expect(refusal).toBeInstanceOf(PublicError);
      expect(refusal).toMatchObject({ message: getMessage('mainnetSecondAccountRefused') });
      expect(mockVault.createHDAccount).not.toHaveBeenCalled();
      expect(mockVault.importAccountFromPrivateKey).not.toHaveBeenCalled();
      expect(mockStorageSet).not.toHaveBeenCalled();
      expect(mockAccountsUpdated).not.toHaveBeenCalled();
    });
  });

  describe('createHDAccount', () => {
    beforeEach(() => {
      Object.assign(mockStoreState, { vault: mockVault });
    });

    it('creates HD account without name', async () => {
      const accounts = [{ publicKey: 'pk1', name: 'Account 1' }];
      mockVault.createHDAccount.mockResolvedValueOnce(accounts);

      await createHDAccount(WalletType.OnChain);

      expect(mockVault.createHDAccount).toHaveBeenCalledWith(WalletType.OnChain, undefined);
      expect(mockAccountsUpdated).toHaveBeenCalledWith({ accounts });
    });

    it('creates HD account with valid name', async () => {
      const accounts = [{ publicKey: 'pk1', name: 'MyWallet' }];
      mockVault.createHDAccount.mockResolvedValueOnce(accounts);

      await createHDAccount(WalletType.OnChain, '  MyWallet  ');

      expect(mockVault.createHDAccount).toHaveBeenCalledWith(WalletType.OnChain, 'MyWallet');
      expect(mockAccountsUpdated).toHaveBeenCalledWith({ accounts });
    });

    it('throws for name longer than 16 characters', async () => {
      const longName = 'a'.repeat(17);

      await expect(createHDAccount(WalletType.OnChain, longName)).rejects.toThrow('Invalid name');
    });

    it('does not publish the new accounts to a store a lock reset while the account was created (#1207)', async () => {
      const accounts = [{ publicKey: 'pk1', name: 'Guardian 1' }];
      mockVault.createHDAccount.mockImplementationOnce(async () => {
        mockLocked();
        return accounts;
      });

      await createHDAccount(WalletType.Guardian);

      expect(mockAccountsUpdated).not.toHaveBeenCalled();
    });
  });

  describe('processDApp', () => {
    // Every dispatch now runs through the "DApps Interaction" kill switch, and
    // `isDAppEnabled()` is `vault.isExist() && settings.DAppEnabled`. The suite's
    // shared Vault mock resolves `undefined` by default, so the enabled state has
    // to be arranged explicitly here (and reset so it can't leak into the
    // `mockResolvedValueOnce`-based specs elsewhere in this file).
    beforeEach(() => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.isExist.mockResolvedValue(true);
    });

    afterEach(() => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.isExist.mockReset();
    });

    it('handles GetCurrentPermissionRequest', async () => {
      const { getCurrentPermission } = jest.requireMock('./dapp');
      getCurrentPermission.mockResolvedValueOnce({ granted: true });

      const result = await processDApp('https://example.com', {
        type: MidenDAppMessageType.GetCurrentPermissionRequest
      } as any);

      expect(getCurrentPermission).toHaveBeenCalledWith('https://example.com');
      expect(result).toEqual({ granted: true });
    });

    it('handles PermissionRequest', async () => {
      const { requestPermission } = jest.requireMock('./dapp');
      requestPermission.mockResolvedValueOnce({ approved: true });

      const req = { type: MidenDAppMessageType.PermissionRequest, data: {} };
      const result = await processDApp('https://example.com', req as any);

      // PR-4 chunk 8: processDApp threads sessionId (undefined for legacy
      // single-instance callers) through to handlers.
      expect(requestPermission).toHaveBeenCalledWith('https://example.com', req, undefined);
      expect(result).toEqual({ approved: true });
    });

    it('handles DisconnectRequest', async () => {
      const { requestDisconnect } = jest.requireMock('./dapp');
      requestDisconnect.mockResolvedValueOnce({ disconnected: true });

      const req = { type: MidenDAppMessageType.DisconnectRequest };
      const result = await processDApp('https://example.com', req as any);

      expect(requestDisconnect).toHaveBeenCalledWith('https://example.com', req);
      expect(result).toEqual({ disconnected: true });
    });

    it('handles SignRequest', async () => {
      const { requestSign } = jest.requireMock('./dapp');
      requestSign.mockResolvedValueOnce({ signature: '0x123' });

      const req = { type: MidenDAppMessageType.SignRequest, payload: 'data' };
      const result = await processDApp('https://example.com', req as any);

      expect(requestSign).toHaveBeenCalledWith('https://example.com', req, undefined);
      expect(result).toEqual({ signature: '0x123' });
    });

    it('refuses a queued request whose start deadline has passed, before it asks the user', async () => {
      const { requestSign } = jest.requireMock('./dapp');
      requestSign.mockClear();
      const req = { type: MidenDAppMessageType.SignRequest, payload: 'data' };

      await expect(processDApp('https://example.com', req as any, undefined, Date.now() - 1)).rejects.toBeInstanceOf(
        DAppQueueDeadlineError
      );
      expect(requestSign).not.toHaveBeenCalled();
    });

    it('checks the start deadline when the request reaches the front of the queue', async () => {
      const { requestPermission, requestSign } = jest.requireMock('./dapp');
      requestSign.mockClear().mockResolvedValueOnce({ signature: '0x123' });
      let release: (value: unknown) => void = () => undefined;
      requestPermission.mockImplementationOnce(() => new Promise(resolve => (release = resolve)));
      const sign = { type: MidenDAppMessageType.SignRequest, payload: 'data' };
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
      try {
        const ahead = processDApp('https://other.example', { type: MidenDAppMessageType.PermissionRequest } as any);
        const onTime = processDApp('https://example.com', sign as any, undefined, 5_000);
        const late = processDApp('https://example.com', sign as any, undefined, 2_000);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(requestPermission).toHaveBeenCalled();
        expect(requestSign).not.toHaveBeenCalled();

        now.mockReturnValue(3_000);
        release({ approved: true });

        await expect(ahead).resolves.toEqual({ approved: true });
        await expect(onTime).resolves.toEqual({ signature: '0x123' });
        await expect(late).rejects.toBeInstanceOf(DAppQueueDeadlineError);
        expect(requestSign).toHaveBeenCalledTimes(1);
      } finally {
        now.mockRestore();
      }
    });

    it.each([MidenDAppMessageType.LoginKeyRequest, MidenDAppMessageType.LoginSignRequest])(
      'checks the queue-start deadline for %s after waiting behind another request',
      async type => {
        const { requestDisconnect, requestLoginKey, requestLoginSign } = jest.requireMock('./dapp');
        const isKey = type === MidenDAppMessageType.LoginKeyRequest;
        const handler = isKey ? requestLoginKey : requestLoginSign;
        const response = isKey
          ? { type: MidenDAppMessageType.LoginKeyResponse, loginKey: 'AQID' }
          : { type: MidenDAppMessageType.LoginSignResponse, signature: 'BAUG' };
        const request: MidenDAppRequest = isKey
          ? { type: MidenDAppMessageType.LoginKeyRequest, sourceAccountId: 'acc' }
          : {
              type: MidenDAppMessageType.LoginSignRequest,
              sourceAccountId: 'acc',
              payload: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
              kind: 'word'
            };
        handler.mockReset().mockResolvedValue(response);
        let releaseQueue = () => {};
        requestDisconnect.mockReset().mockImplementationOnce(
          () =>
            new Promise<void>(resolve => {
              releaseQueue = resolve;
            })
        );
        const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
        const held = processDApp('https://other.example', { type: MidenDAppMessageType.DisconnectRequest });
        let settled: Promise<PromiseSettledResult<Awaited<typeof held>>[]> = Promise.allSettled([held]);
        try {
          await new Promise(resolve => setTimeout(resolve, 0));
          expect(requestDisconnect).toHaveBeenCalledTimes(1);
          const onTime = processDApp('https://example.com', request, 'session-7', 5_000);
          const late = processDApp('https://example.com', request, 'session-7', 2_000);
          settled = Promise.allSettled([held, onTime, late]);
          await new Promise(resolve => setTimeout(resolve, 0));
          expect(handler).not.toHaveBeenCalled();

          now.mockReturnValue(3_000);
          releaseQueue();

          const results = await settled;
          expect(results[0]?.status).toBe('fulfilled');
          expect(results[1]).toEqual({ status: 'fulfilled', value: response });
          expect(results[2]).toEqual({ status: 'rejected', reason: expect.any(DAppQueueDeadlineError) });
          expect(handler).toHaveBeenCalledTimes(1);
          const expectedCall = isKey ? ['https://example.com', request] : ['https://example.com', request, 'session-7'];
          expect(handler).toHaveBeenCalledWith(...expectedCall);
        } finally {
          // A failed assertion must not leave the shared queue held for later tests.
          releaseQueue();
          await settled;
          now.mockRestore();
        }
      }
    );

    it('returns undefined for unknown request type', async () => {
      const result = await processDApp('https://example.com', { type: 'UNKNOWN' } as any);

      expect(result).toBeUndefined();
    });

    it('handles TransactionRequest', async () => {
      const { requestTransaction } = jest.requireMock('./dapp');
      requestTransaction.mockResolvedValueOnce({ txId: 'tx-123' });

      const req = { type: MidenDAppMessageType.TransactionRequest, data: {} };
      const result = await processDApp('https://example.com', req as any);

      expect(requestTransaction).toHaveBeenCalledWith('https://example.com', req, undefined);
      expect(result).toEqual({ txId: 'tx-123' });
    });

    it('handles SendTransactionRequest', async () => {
      const { requestSendTransaction } = jest.requireMock('./dapp');
      requestSendTransaction.mockResolvedValueOnce({ sent: true });

      const req = { type: MidenDAppMessageType.SendTransactionRequest, data: {} };
      const result = await processDApp('https://example.com', req as any);

      expect(requestSendTransaction).toHaveBeenCalledWith('https://example.com', req, undefined);
      expect(result).toEqual({ sent: true });
    });

    it('handles ConsumeRequest', async () => {
      const { requestConsumeTransaction } = jest.requireMock('./dapp');
      requestConsumeTransaction.mockResolvedValueOnce({ consumed: true });

      const req = { type: MidenDAppMessageType.ConsumeRequest, data: {} };
      const result = await processDApp('https://example.com', req as any);

      expect(requestConsumeTransaction).toHaveBeenCalledWith('https://example.com', req, undefined);
      expect(result).toEqual({ consumed: true });
    });

    it('handles PrivateNotesRequest', async () => {
      const { requestPrivateNotes } = jest.requireMock('./dapp');
      requestPrivateNotes.mockResolvedValueOnce({ notes: [] });

      const req = { type: MidenDAppMessageType.PrivateNotesRequest, data: {} };
      const result = await processDApp('https://example.com', req as any);

      expect(requestPrivateNotes).toHaveBeenCalledWith('https://example.com', req, undefined);
      expect(result).toEqual({ notes: [] });
    });

    it('handles AssetsRequest', async () => {
      const { requestAssets } = jest.requireMock('./dapp');
      requestAssets.mockResolvedValueOnce({ assets: [] });

      const req = { type: MidenDAppMessageType.AssetsRequest, data: {} };
      const result = await processDApp('https://example.com', req as any);

      expect(requestAssets).toHaveBeenCalledWith('https://example.com', req, undefined);
      expect(result).toEqual({ assets: [] });
    });

    it('handles GuardianInfoRequest', async () => {
      const { requestGuardianInfo } = jest.requireMock('./dapp');
      requestGuardianInfo.mockResolvedValueOnce({ guardianInfo: {} });

      const req = { type: MidenDAppMessageType.GuardianInfoRequest, sourcePublicKey: 'pk' };
      const result = await processDApp('https://example.com', req as any);

      expect(requestGuardianInfo).toHaveBeenCalledWith('https://example.com', req);
      expect(result).toEqual({ guardianInfo: {} });
    });

    it('handles ImportPrivateNoteRequest', async () => {
      const { requestImportPrivateNote } = jest.requireMock('./dapp');
      requestImportPrivateNote.mockResolvedValueOnce({ imported: true });

      const req = { type: MidenDAppMessageType.ImportPrivateNoteRequest, data: {} };
      const result = await processDApp('https://example.com', req as any);

      expect(requestImportPrivateNote).toHaveBeenCalledWith('https://example.com', req, undefined);
      expect(result).toEqual({ imported: true });
    });

    it('handles ConsumableNotesRequest', async () => {
      const { requestConsumableNotes } = jest.requireMock('./dapp');
      requestConsumableNotes.mockResolvedValueOnce({ notes: [] });

      const req = { type: MidenDAppMessageType.ConsumableNotesRequest, data: {} };
      const result = await processDApp('https://example.com', req as any);

      expect(requestConsumableNotes).toHaveBeenCalledWith('https://example.com', req, undefined);
      expect(result).toEqual({ notes: [] });
    });

    it('handles WaitForTransactionRequest', async () => {
      const { waitForTransaction } = jest.requireMock('./dapp');
      waitForTransaction.mockResolvedValueOnce({ status: 'completed' });

      const req = { type: MidenDAppMessageType.WaitForTransactionRequest, txId: 'tx-123' };
      const result = await processDApp('https://example.com', req as any);

      expect(waitForTransaction).toHaveBeenCalledWith('https://example.com', req);
      expect(result).toEqual({ status: 'completed' });
    });

    // The confirmation store keys prompts by session and the mobile modal renders
    // only the FOREGROUND session's slot, so a handler that drops the id parks its
    // prompt in the unrendered '__default__' slot — the promise never settles and
    // the shared concurrency-1 dApp queue wedges for every origin.
    it.each([
      [MidenDAppMessageType.SignRequest, 'requestSign'],
      [MidenDAppMessageType.PrivateNotesRequest, 'requestPrivateNotes'],
      [MidenDAppMessageType.AssetsRequest, 'requestAssets'],
      [MidenDAppMessageType.ImportPrivateNoteRequest, 'requestImportPrivateNote'],
      [MidenDAppMessageType.ConsumableNotesRequest, 'requestConsumableNotes']
    ])('threads the multi-instance sessionId into %s', async (type, handlerName) => {
      const handler = jest.requireMock('./dapp')[handlerName as string];
      handler.mockResolvedValueOnce({});

      const req = { type, data: {} };
      await processDApp('https://example.com', req as any, 'session-7');

      expect(handler).toHaveBeenCalledWith('https://example.com', req, 'session-7');
    });

    // Both wait their turn on the one dApp queue, as SIGN_REQUEST does, and the DApps Interaction switch refuses both.
    it('routes both messages through processDApp', async () => {
      const { requestSign, requestLoginKey, requestLoginSign } = jest.requireMock('./dapp');
      let releaseQueue = () => {};
      requestSign.mockReset().mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            releaseQueue = () => resolve();
          })
      );
      requestLoginKey.mockReset().mockResolvedValueOnce({ loginKey: 'login-key' });
      requestLoginSign.mockReset().mockResolvedValueOnce({ signature: 'login-signature' });
      const keyReq = { type: MidenDAppMessageType.LoginKeyRequest, sourceAccountId: 'acc' };
      const signInReq = {
        type: MidenDAppMessageType.LoginSignRequest,
        sourceAccountId: 'acc',
        payload: 'word',
        kind: 'word'
      };

      const held = processDApp('https://example.com', { type: MidenDAppMessageType.SignRequest } as any);
      await new Promise(r => setTimeout(r, 0));
      expect(requestSign).toHaveBeenCalledTimes(1);
      const key = processDApp('https://example.com', keyReq as any);
      const signIn = processDApp('https://example.com', signInReq as any, 'session-7');
      try {
        await new Promise(r => setTimeout(r, 0));
        expect(requestLoginKey).not.toHaveBeenCalled();
        expect(requestLoginSign).not.toHaveBeenCalled();
      } finally {
        // A failure above must not leave the shared queue held for the specs after this one.
        releaseQueue();
      }
      await expect(key).resolves.toEqual({ loginKey: 'login-key' });
      await expect(signIn).resolves.toEqual({ signature: 'login-signature' });
      await held;
      expect(requestLoginKey).toHaveBeenCalledWith('https://example.com', keyReq);
      expect(requestLoginSign).toHaveBeenCalledWith('https://example.com', signInReq, 'session-7');

      const browser = jest.requireMock('webextension-polyfill');
      for (const req of [keyReq, signInReq]) {
        browser.storage.local.get.mockResolvedValueOnce({ DAppEnabled: false });
        await expect(processDApp('https://example.com', req as any)).rejects.toThrow('NOT_GRANTED');
      }
      expect(requestLoginKey).toHaveBeenCalledTimes(1);
      expect(requestLoginSign).toHaveBeenCalledTimes(1);
    });

    it('routes GuardianAuthRequest and MultisigProposalApprovalRequest sequentially with sessionId and DAppEnabled gate', async () => {
      const { requestDisconnect, requestSign, requestGuardianAuth, requestMultisigProposalApproval } =
        jest.requireMock('./dapp');
      const authReq = {
        type: MidenDAppMessageType.GuardianAuthRequest,
        version: 1,
        sourceAccountId: 'acc',
        sourcePublicKey: 'pk',
        operation: {
          version: 1,
          kind: 'lookup',
          guardianEndpoint: 'https://guardian.testnet.miden.io',
          signerCommitment: `0x${'11'.repeat(32)}`,
          keyCommitment: `0x${'11'.repeat(32)}`,
          timestampMs: 1_700_000_000_000
        }
      };
      const propReq = {
        type: MidenDAppMessageType.MultisigProposalApprovalRequest,
        version: 1,
        sourceAccountId: 'acc',
        sourcePublicKey: 'pk',
        txSummary: 'AQID',
        multisigAccountId: 'mtst1ms'
      };
      requestGuardianAuth
        .mockReset()
        .mockResolvedValue({ type: MidenDAppMessageType.GuardianAuthResponse, signature: 'sig1' });
      requestMultisigProposalApproval
        .mockReset()
        .mockResolvedValue({ type: MidenDAppMessageType.MultisigProposalApprovalResponse, signature: 'sig2' });

      let releaseQueue = () => {};
      requestDisconnect.mockReset();
      requestSign.mockReset().mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            releaseQueue = resolve;
          })
      );

      const held = processDApp('https://example.com', { type: MidenDAppMessageType.SignRequest } as any);
      await new Promise(r => setTimeout(r, 0));
      const pAuth = processDApp('https://example.com', authReq as any, 'sess-1');
      const pProp = processDApp('https://example.com', propReq as any, 'sess-2');
      try {
        await new Promise(r => setTimeout(r, 0));
        expect(requestGuardianAuth).not.toHaveBeenCalled();
        expect(requestMultisigProposalApproval).not.toHaveBeenCalled();
      } finally {
        releaseQueue();
      }
      await expect(pAuth).resolves.toEqual({ type: MidenDAppMessageType.GuardianAuthResponse, signature: 'sig1' });
      await expect(pProp).resolves.toEqual({
        type: MidenDAppMessageType.MultisigProposalApprovalResponse,
        signature: 'sig2'
      });
      await held;
      expect(requestGuardianAuth).toHaveBeenCalledWith('https://example.com', authReq, 'sess-1');
      expect(requestMultisigProposalApproval).toHaveBeenCalledWith('https://example.com', propReq, 'sess-2');

      const browser = jest.requireMock('webextension-polyfill');
      for (const req of [authReq, propReq]) {
        browser.storage.local.get.mockResolvedValueOnce({ DAppEnabled: false });
        await expect(processDApp('https://example.com', req as any)).rejects.toThrow('NOT_GRANTED');
      }
      expect(requestGuardianAuth).toHaveBeenCalledTimes(1);
      expect(requestMultisigProposalApproval).toHaveBeenCalledTimes(1);
    });

    it("leaves a login signature's word out of the debug dump", async () => {
      const { dappDebug, requestLoginSign } = jest.requireMock('./dapp');
      dappDebug.mockClear();
      requestLoginSign.mockReset().mockResolvedValueOnce({ signature: 'login-signature' });
      const signInReq = {
        type: MidenDAppMessageType.LoginSignRequest,
        sourceAccountId: 'acc',
        payload: 'word-to-sign',
        kind: 'word'
      };

      await processDApp('https://example.com', signInReq as any);
      expect(dappDebug).toHaveBeenCalledWith(
        '[processDApp] Full request:',
        JSON.stringify({ ...signInReq, payload: '[redacted]' })
      );
      expect(JSON.stringify(dappDebug.mock.calls)).not.toContain('word-to-sign');
      // The handler still gets the word.
      expect(requestLoginSign).toHaveBeenCalledWith('https://example.com', signInReq, undefined);
    });

    // The Settings toggle used to be enforced only in the extension's PageRequest
    // arm; mobile and desktop call processDApp directly, so it was inert there.
    it('refuses every request when the DApps Interaction switch is off', async () => {
      const browser = jest.requireMock('webextension-polyfill');
      browser.storage.local.get.mockResolvedValueOnce({ DAppEnabled: false });
      const { requestPermission } = jest.requireMock('./dapp');
      // The `./dapp` module mocks are shared across this file and are not reset
      // between specs, so clear this one before asserting it is never reached.
      requestPermission.mockClear();

      await expect(
        processDApp('https://example.com', { type: MidenDAppMessageType.PermissionRequest } as any)
      ).rejects.toThrow('NOT_GRANTED');

      expect(requestPermission).not.toHaveBeenCalled();
    });

    it('refuses when the vault does not exist yet', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.isExist.mockResolvedValue(false);
      const { getCurrentPermission } = jest.requireMock('./dapp');
      getCurrentPermission.mockClear();

      await expect(
        processDApp('https://example.com', { type: MidenDAppMessageType.GetCurrentPermissionRequest } as any)
      ).rejects.toThrow('NOT_GRANTED');

      expect(getCurrentPermission).not.toHaveBeenCalled();
    });
  });

  describe('stub action functions', () => {
    it('decryptCiphertexts is a no-op stub', () => {
      expect(() => decryptCiphertexts('pk', ['ct1'])).not.toThrow();
    });

    it('revealViewKey is a no-op stub', () => {
      expect(() => revealViewKey('pk', 'pw')).not.toThrow();
    });

    it('revealPublicKey is a no-op stub', () => {
      expect(() => revealPublicKey('pk')).not.toThrow();
    });

    it('removeAccount is a no-op stub', () => {
      expect(() => removeAccount('pk', 'pw')).not.toThrow();
    });

    it('importMnemonicAccount is a no-op stub', () => {
      expect(() => importMnemonicAccount('mnemonic')).not.toThrow();
    });

    it('importFundraiserAccount is a no-op stub', () => {
      expect(() => importFundraiserAccount('e@x', 'pw', 'mnemonic')).not.toThrow();
    });

    it('importWatchOnlyAccount is a no-op stub', () => {
      expect(() => importWatchOnlyAccount('vk')).not.toThrow();
    });
  });

  describe('revealHotKey', () => {
    it('gives the vault the stored hot public key, so one approval can be bound to it', async () => {
      const { Vault } = jest.requireMock('lib/miden/back/vault');
      Vault.revealHotKey = jest.fn().mockResolvedValue('PAIR');
      (mockStoreState as { accounts?: unknown[] }).accounts = [{ publicKey: 'acc-1', hotPublicKey: '02ab' }];

      await expect(revealHotKey('acc-1', undefined)).resolves.toBe('PAIR');

      expect(Vault.revealHotKey).toHaveBeenCalledWith('acc-1', undefined, '02ab');
    });
  });

  describe('revealPrivateKey', () => {
    it('delegates to Vault.revealPrivateKey', async () => {
      const { Vault } = require('lib/miden/back/vault');
      (Vault.revealPrivateKey as jest.Mock).mockResolvedValueOnce('deadbeef');

      const result = await revealPrivateKey('pk-commitment-hex', 'password');

      expect(Vault.revealPrivateKey).toHaveBeenCalledWith('pk-commitment-hex', 'password');
      expect(result).toBe('deadbeef');
    });

    it('forwards undefined password for hardware-unlock path', async () => {
      const { Vault } = require('lib/miden/back/vault');
      (Vault.revealPrivateKey as jest.Mock).mockResolvedValueOnce('abc123');

      await revealPrivateKey('pk-commitment-hex');

      expect(Vault.revealPrivateKey).toHaveBeenCalledWith('pk-commitment-hex', undefined);
    });
  });

  describe('exportWalletBackupMaterial', () => {
    it('forwards the password and returns the vault snapshot unchanged', async () => {
      // The serialization this used to assert now lives with the queue, in
      // Vault.exportWalletBackupMaterial; this layer only authenticates and forwards.
      const { Vault } = require('lib/miden/back/vault');
      const snapshot = {
        seedPhrase: 'words',
        accounts: [],
        midenClientDbContent: 'mc',
        walletDbContent: 'wallet',
        importedAccounts: []
      };
      (Vault.exportWalletBackupMaterial as jest.Mock).mockResolvedValueOnce(snapshot);

      await expect(exportWalletBackupMaterial('password')).resolves.toBe(snapshot);
      expect(Vault.exportWalletBackupMaterial).toHaveBeenCalledWith('password');
    });
  });

  describe('importAccount', () => {
    it('imports via vault, broadcasts accountsUpdated, returns new public key', async () => {
      const newAccounts = [{ publicKey: 'mtst1newly-imported', name: 'Imported', isPublic: true, hdIndex: -1 }];
      mockVault.importAccountFromPrivateKey.mockResolvedValueOnce(newAccounts);

      const result = await importAccount('deadbeef', 'My Import');

      expect(mockVault.importAccountFromPrivateKey).toHaveBeenCalledWith('deadbeef', 'My Import');
      expect(mockAccountsUpdated).toHaveBeenCalledWith({ accounts: newAccounts });
      expect(result).toBe('mtst1newly-imported');
    });

    it('rejects names that exceed 16 characters', async () => {
      await expect(importAccount('deadbeef', 'a'.repeat(17))).rejects.toThrow(/Invalid name/);
      expect(mockVault.importAccountFromPrivateKey).not.toHaveBeenCalled();
    });

    it('serializes concurrent imports through the unlock queue', async () => {
      // Two importAccount calls fired simultaneously must not run their
      // vault-level work in parallel — otherwise both can read the same
      // stale accounts list pre-WASM and the later write clobbers the
      // earlier one. PQueue concurrency: 1 inside `getUnlockQueue`
      // enforces this; prove it by watching whether the second call's
      // vault method observes the first still in-flight.
      let firstCallInFlight = false;
      let secondStartedWhileFirstInFlight = false;

      mockVault.importAccountFromPrivateKey
        .mockImplementationOnce(async () => {
          firstCallInFlight = true;
          await new Promise(r => setTimeout(r, 20));
          firstCallInFlight = false;
          return [{ publicKey: 'pk1', name: 'A', isPublic: true, hdIndex: -1 }];
        })
        .mockImplementationOnce(async () => {
          if (firstCallInFlight) {
            secondStartedWhileFirstInFlight = true;
          }
          return [
            { publicKey: 'pk1', name: 'A', isPublic: true, hdIndex: -1 },
            { publicKey: 'pk2', name: 'B', isPublic: true, hdIndex: -1 }
          ];
        });

      const [pk1, pk2] = await Promise.all([importAccount('deadbeef', 'A'), importAccount('cafebabe', 'B')]);

      expect(secondStartedWhileFirstInFlight).toBe(false);
      expect(pk1).toBe('pk1');
      expect(pk2).toBe('pk2');
    });
  });

  describe('estimateUsdcxBurnFee', () => {
    const request: EstimateUsdcxBurnFeeRequest = {
      type: WalletMessageType.EstimateUsdcxBurnFeeRequest,
      accountPublicKey: 'mm1account',
      destinationChainId: 5042002
    };

    beforeEach(() => mockEstimateUsdcxBurnFeeReserve.mockReset());

    it('measures for the account and chain and answers the reserve as a decimal string', async () => {
      mockEstimateUsdcxBurnFeeReserve.mockResolvedValueOnce({
        outcome: 'measured',
        reserve: 9007199254740993n,
        faucetId: 'native',
        scope: 'source-scope'
      });

      await expect(estimateUsdcxBurnFee(request)).resolves.toEqual({
        type: WalletMessageType.EstimateUsdcxBurnFeeResponse,
        outcome: 'measured',
        feeReserve: '9007199254740993',
        faucetId: 'native',
        scope: 'source-scope'
      });
      expect(mockEstimateUsdcxBurnFeeReserve).toHaveBeenCalledWith('mm1account', 5042002);
    });

    it('answers a measured zero as a measurement', async () => {
      mockEstimateUsdcxBurnFeeReserve.mockResolvedValueOnce({
        outcome: 'measured',
        reserve: 0n,
        faucetId: 'native',
        scope: 'source-scope'
      });

      await expect(estimateUsdcxBurnFee(request)).resolves.toStrictEqual({
        type: WalletMessageType.EstimateUsdcxBurnFeeResponse,
        outcome: 'measured',
        feeReserve: '0',
        faucetId: 'native',
        scope: 'source-scope'
      });
    });

    it('preserves only a fixed failed-measurement reason on the response', async () => {
      const failed: UsdcxBurnFeeEstimate = { outcome: 'failed' };
      mockEstimateUsdcxBurnFeeReserve.mockResolvedValueOnce(
        Object.assign(failed, { failure: 'dry_run_failed', message: 'private-account amount=123' })
      );
      await expect(estimateUsdcxBurnFee(request)).resolves.toEqual({
        type: WalletMessageType.EstimateUsdcxBurnFeeResponse,
        outcome: 'failed',
        failure: 'dry_run_failed'
      });
    });

    it.each<'busy' | 'failed'>(['busy', 'failed'])('answers %s as itself, with no reserve', async outcome => {
      mockEstimateUsdcxBurnFeeReserve.mockResolvedValueOnce({ outcome });

      await expect(estimateUsdcxBurnFee(request)).resolves.toStrictEqual({
        type: WalletMessageType.EstimateUsdcxBurnFeeResponse,
        outcome
      });
    });
  });

  // The lazy `getVault()` accessor in actions.ts has a `typeof init_vault === 'function'`
  // guard that only fires in the SW bundle (Vite injects `init_vault`). In Jest the
  // symbol is undefined, so the true arm of that branch is unreachable without a
  // shim. We isolate the module, install a fake `init_vault` on globalThis, and
  // re-import to drive the factory-await arm.
  describe('lazy getVault() with init_vault present (SW bundle simulation)', () => {
    it('awaits init_vault when defined and proceeds to Vault.isExist', async () => {
      const initVaultStub = jest.fn(async () => {});
      (globalThis as any).init_vault = initVaultStub;
      try {
        await jest.isolateModulesAsync(async () => {
          jest.doMock('lib/miden/back/vault', () => ({
            Vault: {
              isExist: jest.fn().mockResolvedValue(true),
              spawn: jest.fn(),
              setup: jest.fn(),
              spawnFromMidenClient: jest.fn(),
              getCurrentAccountPublicKey: jest.fn()
            }
          }));
          jest.doMock('./store', () => ({
            store: { getState: jest.fn(() => ({ inited: true })) },
            toFront: jest.fn(s => s),
            inited: jest.fn(),
            locked: jest.fn(),
            unlocked: jest.fn(),
            accountsUpdated: jest.fn(),
            settingsUpdated: jest.fn(),
            currentAccountUpdated: jest.fn(),
            withInited: jest.fn(async (fn: any) => fn()),
            withUnlocked: jest.fn(async (fn: any) => fn({ vault: {} }))
          }));
          jest.doMock('./dapp', () => ({
            dappDebug: jest.fn(),
            getAllDApps: jest.fn(),
            removeDApp: jest.fn(),
            getCurrentPermission: jest.fn(),
            requestPermission: jest.fn(),
            requestDisconnect: jest.fn(),
            requestTransaction: jest.fn(),
            requestSendTransaction: jest.fn(),
            requestConsumeTransaction: jest.fn(),
            requestPrivateNotes: jest.fn(),
            requestSign: jest.fn(),
            requestAssets: jest.fn(),
            requestImportPrivateNote: jest.fn(),
            requestConsumableNotes: jest.fn(),
            waitForTransaction: jest.fn()
          }));
          jest.doMock('webextension-polyfill', () => ({
            runtime: { onMessage: { addListener: jest.fn() } },
            storage: { local: { get: jest.fn().mockResolvedValue({ DAppEnabled: true }) } }
          }));

          const isolated = await import('./actions');
          await isolated.init();
          // The factory must have been awaited at least once on first vault access.
          expect(initVaultStub).toHaveBeenCalled();

          // A second call (via isDAppEnabled) does NOT re-enter the factory because
          // the lazy `_vault` is now memoized — exercises the falsy `if (!_vault)` arm.
          initVaultStub.mockClear();
          await isolated.isDAppEnabled();
          expect(initVaultStub).not.toHaveBeenCalled();
        });
      } finally {
        delete (globalThis as any).init_vault;
      }
    });
  });
});

jest.mock('lib/telemetry/sink', () => ({ sendEvent: jest.fn() }));

describe('handleReportTelemetryEvent', () => {
  afterEach(() => jest.resetAllMocks());

  it('forwards the event with a background-derived context', async () => {
    const response = await handleReportTelemetryEvent({
      type: WalletMessageType.ReportTelemetryEventRequest,
      event: { phase: 'started', flow: 'send', flowId: 'f1', runId: 'r1' }
    });
    expect(response.type).toBe(WalletMessageType.ReportTelemetryEventResponse);
    expect(jest.mocked(sendEvent).mock.calls[0]?.[1]).toEqual({
      appVersion: packageJson.version,
      platform: expect.any(String),
      network: expect.any(String)
    });
  });
});

describe('Red Packets claim-link backend actions', () => {
  const createInput: BuildClaimPacketCreateInput = {
    accountId: `0x${'11'.repeat(15)}`,
    faucetId: `0x${'22'.repeat(15)}`,
    totalAmount: '100',
    slotCount: 1,
    distribution: 'equal',
    mode: 'group',
    network: 'testnet',
    blocksUntilExpiry: 0
  };
  const buildFixture = (packId: string): Awaited<ReturnType<typeof midenClientProxy.buildClaimPacketCreateRequest>> => {
    const noteId = `0x${'33'.repeat(32)}`;
    const createdAt = 1_000;
    return {
      requestBytes: new Uint8Array([1, 2, 3]),
      approvedOutputNoteIds: [noteId],
      packetRecord: {
        packId,
        role: 'sent',
        mode: createInput.mode,
        network: createInput.network,
        senderAccountId: createInput.accountId,
        faucetId: createInput.faucetId,
        totalAmount: createInput.totalAmount,
        slotCount: createInput.slotCount,
        createdAtBlock: 10,
        reclaimHeight: 0,
        createdAt,
        updatedAt: createdAt,
        slots: [
          {
            index: 0,
            noteId,
            nullifier: `0x${'44'.repeat(32)}`,
            serialHex: `0x${'55'.repeat(32)}`,
            digestHex: `0x${'66'.repeat(32)}`,
            tag: 1,
            amount: createInput.totalAmount,
            status: 'pending'
          }
        ]
      },
      secretBundle: {
        packId,
        mode: createInput.mode,
        network: createInput.network,
        senderAccountIdHex: createInput.accountId,
        faucetIdHex: createInput.faucetId,
        amounts: [createInput.totalAmount],
        slotKeysHex: ['77'.repeat(32)],
        createdAtBlock: 10,
        reclaimHeight: 0,
        createdAt
      },
      shareUrls: ['https://bread.miden.xyz/claim#v=1&p=synthetic-fixture']
    };
  };

  beforeEach(() => {
    mockRunsWasmInThisRealm = true;
    mockAssertWasmHoldCurrent.mockClear();
    mockVault.saveClaimPacketSecret.mockReset().mockResolvedValue(undefined);
    mockVault.discardUnqueuedClaimPacketSecret.mockReset().mockResolvedValue(undefined);
    mockWithWasmClientLock.mockReset().mockImplementation(async operation => operation(mockHold));
    const storeMock = jest.requireMock('lib/miden/back/store') as { withUnlocked: jest.Mock };
    storeMock.withUnlocked.mockImplementation((fn: (arg: { vault: unknown }) => unknown) => fn({ vault: mockVault }));
  });

  afterEach(async () => {
    clearEphemeralClaimSecrets();
    jest.restoreAllMocks();
    mockedResolve.mockReset();
    await Promise.all([
      spendingLimits.delete(createInput.accountId),
      claimPackets.where('senderAccountId').equals(createInput.accountId).delete(),
      transactions.where('accountId').equals(createInput.accountId).delete()
    ]);
  });

  it('requires spending authorization before saving a Red Packet secret', async () => {
    const built = buildFixture('denied-create');
    jest.spyOn(midenClientProxy, 'buildClaimPacketCreateRequest').mockResolvedValueOnce(built);
    mockedResolve.mockResolvedValueOnce(100n);
    await spendingLimits.put({
      accountId: createInput.accountId,
      limit: '20',
      revision: 'denied-create',
      createdAt: 1,
      updatedAt: 1
    });

    try {
      const outcome = await buildClaimPacketCreate(createInput).then(
        () => 'accepted',
        (error: unknown) => error
      );

      expect({
        outcome,
        vaultWrites: mockVault.saveClaimPacketSecret.mock.calls.length,
        packet: await claimPackets.get(built.packetRecord.packId),
        transactionCount: await transactions.where('accountId').equals(createInput.accountId).count()
      }).toEqual({
        outcome: expect.any(SpendingLimitAuthorizationRequiredError),
        vaultWrites: 0,
        packet: undefined,
        transactionCount: 0
      });
    } finally {
      mockedResolve.mockReset();
      await spendingLimits.delete(createInput.accountId);
    }
  });

  it('retains only the admitted Red Packet secret after a spending challenge', async () => {
    const refused = buildFixture('challenge-create');
    const admitted = buildFixture('authorized-create');
    jest
      .spyOn(midenClientProxy, 'buildClaimPacketCreateRequest')
      .mockResolvedValueOnce(refused)
      .mockResolvedValueOnce(admitted);
    mockedResolve.mockResolvedValue(100n);
    await spendingLimits.put({
      accountId: createInput.accountId,
      limit: '20',
      revision: 'authorized-create',
      createdAt: 1,
      updatedAt: 1
    });

    const refusal = await buildClaimPacketCreate(createInput).catch((error: unknown) => error);
    if (!(refusal instanceof SpendingLimitAuthorizationRequiredError)) throw new Error('Expected spending challenge');
    const authorization = createSpendingLimitAuthorization(refusal.assessment, [
      { faucetId: createInput.faucetId, amount: BigInt(createInput.totalAmount) }
    ]);
    if (authorization.kind !== 'usd') throw new Error('Expected priced authorization');
    const result = await buildClaimPacketCreate(createInput, {
      spendingLimitAuthorization: { ...authorization, usdAmount: authorization.usdAmount.toString() }
    });
    const { txId } = result;

    expect(result).toEqual({
      txId,
      packetRecord: { ...admitted.packetRecord, txId },
      shareUrls: admitted.shareUrls
    });
    expect(mockVault.saveClaimPacketSecret).toHaveBeenCalledTimes(1);
    expect(mockVault.saveClaimPacketSecret).toHaveBeenCalledWith(admitted.secretBundle);
    expect(mockVault.discardUnqueuedClaimPacketSecret).not.toHaveBeenCalled();
    expect(await claimPackets.get(refused.packetRecord.packId)).toBeUndefined();
    expect(await claimPackets.get(admitted.packetRecord.packId)).toEqual(result.packetRecord);
    expect(await transactions.get(txId)).toMatchObject({ spendingLimitAuthorizationId: authorization.id });
    expect(await transactions.where('accountId').equals(createInput.accountId).count()).toBe(1);
  });

  it('discards the newly saved bundle if its requester disconnects before commit', async () => {
    const built = buildFixture('abandoned-create');
    jest.spyOn(midenClientProxy, 'buildClaimPacketCreateRequest').mockResolvedValueOnce(built);
    const assertConnected = jest
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error('Connection closed before commit');
      });

    await expect(buildClaimPacketCreate(createInput, {}, assertConnected)).rejects.toThrow(
      'Connection closed before commit'
    );
    expect(mockVault.saveClaimPacketSecret).toHaveBeenCalledWith(built.secretBundle);
    expect(mockVault.discardUnqueuedClaimPacketSecret).toHaveBeenCalledWith(built.packetRecord.packId);
    expect(await claimPackets.get(built.packetRecord.packId)).toBeUndefined();
    expect(await transactions.where('accountId').equals(createInput.accountId).count()).toBe(0);
  });

  it('returns the same admitted Red Packet when its request is repeated', async () => {
    const built = buildFixture('replayed-create');
    built.secretBundle.slotKeysHex = ['77'.repeat(16)];
    built.shareUrls = buildShareUrlsForSecretBundle(built.secretBundle);
    mockVault.getClaimPacketSecret.mockResolvedValueOnce(built.secretBundle);
    const build = jest
      .spyOn(midenClientProxy, 'buildClaimPacketCreateRequest')
      .mockResolvedValueOnce(built)
      .mockResolvedValueOnce(buildFixture('unexpected-replay'));
    const options = { txId: '03333333-3333-4333-8333-333333333333', delegateTransaction: true };

    const first = await buildClaimPacketCreate(createInput, options);
    const replay = await buildClaimPacketCreate(createInput, options);

    expect(replay).toEqual(first);
    expect(first.txId).toBe(options.txId);
    expect(build).toHaveBeenCalledTimes(1);
    expect(mockVault.saveClaimPacketSecret).toHaveBeenCalledTimes(1);
    expect(await transactions.where('accountId').equals(createInput.accountId).count()).toBe(1);
  });

  it('recovers an admitted Red Packet after the send has completed', async () => {
    const built = buildFixture('replayed-completed-create');
    built.secretBundle.slotKeysHex = ['77'.repeat(16)];
    built.shareUrls = buildShareUrlsForSecretBundle(built.secretBundle);
    mockVault.getClaimPacketSecret.mockResolvedValueOnce(built.secretBundle);
    const build = jest.spyOn(midenClientProxy, 'buildClaimPacketCreateRequest').mockResolvedValueOnce(built);
    const txId = '03333333-3333-4333-8333-333333333333';
    const transactionId = `0x${'88'.repeat(32)}`;

    await buildClaimPacketCreate(createInput, { txId });
    await transactions.update(txId, { status: ITransactionStatus.Completed, transactionId });
    await claimPackets.update(built.packetRecord.packId, { txId: transactionId });

    await expect(buildClaimPacketCreate(createInput, { txId })).resolves.toMatchObject({
      txId,
      packetRecord: { packId: built.packetRecord.packId },
      shareUrls: built.shareUrls
    });
    expect(build).toHaveBeenCalledTimes(1);
    expect(mockVault.saveClaimPacketSecret).toHaveBeenCalledTimes(1);
  });

  it('validates & stages ephemeral claim secrets including fallback candidates', async () => {
    const validB64 = Buffer.alloc(32, 0x11).toString('base64');
    const fbB64 = Buffer.alloc(32, 0x22).toString('base64');
    const badB64 = Buffer.alloc(16, 0x33).toString('base64');
    const link = {
      packId: 'p1',
      slotIndex: 1,
      noteId: '0xn1',
      faucetId: '0xf1',
      amount: '10',
      senderAccountId: '0xs1',
      serialHex: '0x01',
      digestHex: '0x02',
      tag: 1,
      createdAtBlock: 10,
      reclaimHeight: 100
    };

    await expect(stageEphemeralClaimSecret('', validB64)).rejects.toThrow(PublicError);
    await expect(stageEphemeralClaimSecret('tx-bad', badB64)).rejects.toThrow(PublicError);
    await expect(stageEphemeralClaimSecret('tx-bad-fb', validB64, [{ link, secretBase64: badB64 }])).rejects.toThrow(
      PublicError
    );

    await stageEphemeralClaimSecret('tx-ok', validB64, [{ link, secretBase64: fbB64 }]);
    expect(peekEphemeralClaimSecret('tx-ok')).toEqual(new Uint8Array(32).fill(0x11));
    expect(popNextEphemeralClaimCandidate('tx-ok')?.link.slotIndex).toBe(1);
    expect(peekEphemeralClaimSecret('tx-ok')).toEqual(new Uint8Array(32).fill(0x22));
  });

  it('forwards offscreen Red Packet requests without taking the local WASM lock', async () => {
    mockRunsWasmInThisRealm = false;
    const built = buildFixture('offscreen-create');
    jest.spyOn(midenClientProxy, 'buildClaimPacketCreateRequest').mockResolvedValueOnce(built);
    jest.spyOn(midenClientProxy, 'getSyncHeight').mockResolvedValueOnce(512);

    const created = await buildClaimPacketCreate(createInput);
    expect(created).toEqual({
      txId: expect.any(String),
      packetRecord: { ...built.packetRecord, txId: created.txId },
      shareUrls: built.shareUrls
    });
    expect(await transactions.get(created.txId)).toMatchObject({
      requestBytes: built.requestBytes,
      approvedOutputNoteIds: built.approvedOutputNoteIds
    });
    expect((jest.requireActual('./actions') as Record<string, unknown>).saveClaimPacketSecret).toBeUndefined();
    expect(mockVault.saveClaimPacketSecret).toHaveBeenCalledWith(built.secretBundle);
    expect(await getClaimPacketSyncHeight()).toBe(512);
    expect(mockWithWasmClientLock).not.toHaveBeenCalled();
  });

  it('rolls back the queued Red Packet when saving its Vault secret fails', async () => {
    const built = buildFixture('vault-write-failed-create');
    jest.spyOn(midenClientProxy, 'buildClaimPacketCreateRequest').mockResolvedValueOnce(built);
    mockVault.saveClaimPacketSecret.mockRejectedValueOnce(new Error('vault write failed'));

    await expect(buildClaimPacketCreate(createInput)).rejects.toThrow('vault write failed');
    expect(await claimPackets.get(built.packetRecord.packId)).toBeUndefined();
    expect(await transactions.where('accountId').equals(createInput.accountId).count()).toBe(0);
    expect(mockVault.discardUnqueuedClaimPacketSecret).not.toHaveBeenCalled();
  });

  it('acquires withWasmClientLock for buildClaimPacketCreate and getClaimPacketSyncHeight when inline', async () => {
    jest.spyOn(midenClientProxy, 'buildClaimPacketCreateRequest').mockResolvedValueOnce(buildFixture('inline-create'));
    jest.spyOn(midenClientProxy, 'getSyncHeight').mockResolvedValueOnce(512);

    await buildClaimPacketCreate(createInput);
    expect(mockWithWasmClientLock).toHaveBeenCalledTimes(1);

    await getClaimPacketSyncHeight();
    expect(mockWithWasmClientLock).toHaveBeenCalledTimes(2);
  });

  it('serializes buildClaimPacketCreate behind an active withWasmClientLock holder', async () => {
    let releaseLock = () => {};
    let lockHeld = true;
    const gate = new Promise<void>(resolve => {
      releaseLock = () => {
        lockHeld = false;
        resolve();
      };
    });
    mockWithWasmClientLock.mockImplementationOnce(async (fn: (h: unknown) => Promise<unknown>) => {
      await gate;
      return fn(mockHold);
    });
    const proxyBuildSpy = jest
      .spyOn(midenClientProxy, 'buildClaimPacketCreateRequest')
      .mockImplementationOnce(async (_input, assertLive) => {
        expect(lockHeld).toBe(false);
        assertLive?.('after building the fixture packet');
        return buildFixture('locked-create');
      });
    const pendingCreate = buildClaimPacketCreate(createInput);
    await Promise.resolve();
    expect(proxyBuildSpy).not.toHaveBeenCalled();
    releaseLock();
    await pendingCreate;
    expect(proxyBuildSpy).toHaveBeenCalledTimes(1);
    expect(mockAssertWasmHoldCurrent).toHaveBeenCalledWith(
      mockHold,
      'in buildClaimPacketCreate',
      'after building the fixture packet'
    );
  });
});
