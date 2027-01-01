/* eslint-disable import/first */

const _g = globalThis as any;
_g.__resetTest = {
  prefStub: { keys: jest.fn(), remove: jest.fn(), clear: jest.fn(), set: jest.fn() }
};

const mockDbDelete = jest.fn();
const mockDbOpen = jest.fn();
const mockReplaceTransactionHistory = jest.fn();
const mockSpendingLimitsClear = jest.fn();
const mockPortfolioObservationsClear = jest.fn();
const mockPositionEventsClear = jest.fn();
const mockPerpsTransfersClear = jest.fn();
const mockPredictionsTransfersClear = jest.fn();
const mockRewardsReceiptsClear = jest.fn();
const mockClaimPacketsClear = jest.fn();
const mockShieldBurnersClear = jest.fn();
const mockShieldRelayJobsClear = jest.fn();
const mockBorrowLoansClear = jest.fn();
const mockClearMobileAlertsForWalletReset = jest.fn(async () => true);
const mockClearRecoveredPaybackPriorityQueue = jest.fn();
const mockClearSwapNoteVerifyPriorityQueue = jest.fn();
jest.mock('lib/mobile/native-notifications', () => ({
  clearMobileAlertsForWalletReset: () => mockClearMobileAlertsForWalletReset()
}));
jest.mock('lib/miden/swap/recovered-private-paybacks', () => ({
  clearRecoveredPaybackPriorityQueue: () => mockClearRecoveredPaybackPriorityQueue()
}));
jest.mock('lib/miden/swap/unverified-swap-notes', () => ({
  clearSwapNoteVerifyPriorityQueue: () => mockClearSwapNoteVerifyPriorityQueue()
}));

jest.mock('lib/miden/repo', () => ({
  db: {
    delete: () => mockDbDelete(),
    open: () => mockDbOpen()
  },
  replaceTransactionHistory: () => mockReplaceTransactionHistory(),
  spendingLimits: {
    clear: () => mockSpendingLimitsClear()
  },
  portfolioObservations: {
    clear: () => mockPortfolioObservationsClear()
  },
  positionEvents: {
    clear: () => mockPositionEventsClear()
  },
  perpsTransfers: {
    clear: () => mockPerpsTransfersClear()
  },
  predictionsTransfers: {
    clear: () => mockPredictionsTransfersClear()
  },
  rewardsReceipts: {
    clear: () => mockRewardsReceiptsClear()
  },
  claimPackets: {
    clear: () => mockClaimPacketsClear()
  },
  shieldBurners: {
    clear: () => mockShieldBurnersClear()
  },
  shieldRelayJobs: {
    clear: () => mockShieldRelayJobsClear()
  },
  borrowLoans: {
    clear: () => mockBorrowLoansClear()
  }
}));

jest.mock('lib/platform', () => ({
  isMobile: jest.fn(() => false),
  isDesktop: jest.fn(() => false),
  isExtension: jest.fn(() => false)
}));

jest.mock('lib/miden-chain/native-asset', () => ({
  resetNativeAssetCache: jest.fn(async () => {}),
  primeNativeAssetId: jest.fn()
}));

const mockForgetDeveloperNetworkChoice = jest.fn<Promise<void>, []>(async () => {});
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ENDPOINT_OVERRIDE_STORAGE_KEY: 'endpoint_overrides',
  forgetDeveloperNetworkChoice: () => mockForgetDeveloperNetworkChoice()
}));

const mockBrowserStorageGet = jest.fn();
const mockBrowserStorageRemove = jest.fn();
const mockBrowserStorageClear = jest.fn();
const mockBrowserStorageSet = jest.fn();
jest.mock('webextension-polyfill', () => ({
  __esModule: true,
  default: {
    runtime: {
      onMessage: {
        addListener: jest.fn(),
        removeListener: jest.fn()
      },
      sendMessage: jest.fn()
    },
    storage: {
      local: {
        get: (...args: unknown[]) => mockBrowserStorageGet(...args),
        remove: (...args: unknown[]) => mockBrowserStorageRemove(...args),
        clear: (...args: unknown[]) => mockBrowserStorageClear(...args),
        set: (...args: unknown[]) => mockBrowserStorageSet(...args)
      }
    }
  }
}));

const mockReread = jest.fn<Promise<void>, []>(async () => {});
const mockStorageTurnTails = new Map<string, Promise<void>>();
const mockStorageTurnObservers = new Set<(name: string) => void>();
const mockInStorageTurn = jest.fn((name: string, operation: () => Promise<unknown>) => {
  mockStorageTurnObservers.forEach(observer => observer(name));
  const run = (mockStorageTurnTails.get(name) ?? Promise.resolve()).then(operation);
  mockStorageTurnTails.set(
    name,
    run.then(
      () => undefined,
      () => undefined
    )
  );
  return run;
});
const mockPutToStorage = jest.fn<Promise<void>, [string, unknown]>(async () => {});
jest.mock('lib/miden/front/storage', () => ({
  rereadStorageCache: () => mockReread(),
  inStorageTurn: (name: string, operation: () => Promise<unknown>) => mockInStorageTurn(name, operation),
  putToStorage: (key: string, value: unknown) => mockPutToStorage(key, value)
}));

let mockAlertsHydrated = true;
let mockAlertsProfileRegistered = false;
let mockRetiredAlertsDevices: Array<{ id: string }> = [];
const mockAlertsHydrate = jest.fn(async () => {
  mockAlertsHydrated = true;
});
const mockSetAlertsRemoteSyncState = jest.fn((patch: { profileRegistered?: boolean }) => {
  if (typeof patch.profileRegistered === 'boolean') {
    mockAlertsProfileRegistered = patch.profileRegistered;
  }
});
const mockDeleteRemoteProfile = jest.fn(async () => {
  mockAlertsProfileRegistered = false;
  return true;
});
jest.mock('lib/alerts/store', () => ({
  useAlertsStore: {
    getState: () => ({
      hydrated: mockAlertsHydrated,
      remoteSyncState: { profileRegistered: mockAlertsProfileRegistered, retiredDevices: mockRetiredAlertsDevices },
      hydrate: () => mockAlertsHydrate(),
      setRemoteSyncState: (patch: { profileRegistered?: boolean }) => mockSetAlertsRemoteSyncState(patch)
    })
  }
}));
jest.mock('lib/alerts/api-client', () => ({
  sharedAlertsApiClient: {
    deleteRemoteProfileBestEffort: (...args: unknown[]) =>
      (mockDeleteRemoteProfile as (...a: unknown[]) => unknown)(...args)
  }
}));
jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () => ({ status: 'ready', config: null })
}));

jest.mock(
  '@capacitor/preferences',
  () => ({
    Preferences: (globalThis as any).__resetTest.prefStub
  }),
  { virtual: true }
);

import { ALERTS_STORE_STORAGE_KEY } from 'lib/alerts/constants';
import { backupStorageEpoch } from 'lib/backup/state';
import { BADGE_SEEN_STORAGE_KEY, BADGE_STORAGE_KEY } from 'lib/badges/types';
import { BORROW_SCAN_KEY } from 'lib/borrow/scan-marks';
import { CARRIED_MAINNET_CODE_STORAGE_KEY } from 'lib/carried-mainnet-code';
import { getAccountsWriteQueue } from 'lib/miden/back/accounts-write-queue';
import { encodeClaimLinkUrl } from 'lib/miden/claim-links/payload';
import {
  __resetPendingClaimLinksForTest,
  acceptClaimLink,
  getPendingClaimLink,
  PENDING_CLAIM_LINK_KEY,
  PENDING_CLAIM_TAKEN_KEY
} from 'lib/miden/claim-links/pending-claim';
import { inStorageTurn, putToStorage } from 'lib/miden/front/storage';
import { TEST_CONSUME_AUTHORIZATION_KEY } from 'lib/miden/sdk/test-consume-authorization';
import { primeNativeAssetId, resetNativeAssetCache } from 'lib/miden-chain/native-asset';
import { PERPS_PREFS_STORAGE_KEY } from 'lib/perps/config';
import { isDesktop, isExtension, isMobile } from 'lib/platform';
import { CapacitorStorage, DESKTOP_STORAGE_PREFIX } from 'lib/platform/storage-adapter';
import {
  PLATFORM_CREDENTIALS_STORAGE_KEY,
  PLATFORM_RESET_STORAGE_KEY,
  PLATFORM_UNLOCK_STORAGE_KEY
} from 'lib/platform-auth/types';
import * as rewardsStore from 'lib/rewards/store';
import { REWARDS_ALL_KV_KEYS, REWARDS_STATE_STORAGE_KEY } from 'lib/rewards/types';
import { ACTIVITY_READ_STORAGE_KEY, AUTO_CONSUME_STORAGE_KEY } from 'lib/settings/constants';
import { onStorageCleared } from 'lib/storage-cleared';

import {
  clearClientStorage,
  clearClientStorageAfterRestore,
  clearStorage,
  deleteRegisteredRemoteAlertsProfileBestEffort,
  PENDING_ADMISSION_STORAGE_KEY,
  PRESERVED_STORAGE_KEYS,
  resetStorageDestructive,
  SETUP_WIPE_KEPT_KEYS
} from './reset';

const PENDING_CLAIM_URL = encodeClaimLinkUrl({
  mode: 'individual',
  network: 'testnet',
  slotCount: 1,
  slotIndex: 0,
  createdAtBlock: 100,
  reclaimHeight: 500,
  senderAccountIdHex: '0x112233445566778899001122334455',
  faucetIdHex: '0x998877665544332211009988776655',
  amounts: [100n],
  keyBytes: new Uint8Array(16).fill(0xa5)
});

beforeEach(() => {
  jest.clearAllMocks();
  mockAlertsHydrated = true;
  mockAlertsProfileRegistered = false;
  mockRetiredAlertsDevices = [];
  mockAlertsHydrate.mockClear();
  mockSetAlertsRemoteSyncState.mockClear();
  mockDeleteRemoteProfile.mockClear();
  mockStorageTurnTails.clear();
  mockStorageTurnObservers.clear();
  mockInStorageTurn.mockClear();
  mockPutToStorage.mockReset().mockResolvedValue(undefined);
  localStorage.clear();
  sessionStorage.clear();
  __resetPendingClaimLinksForTest();
  (isMobile as jest.Mock).mockReturnValue(false);
  (isDesktop as jest.Mock).mockReturnValue(false);
  (isExtension as jest.Mock).mockReturnValue(false);
  // clearAllMocks keeps queued once-values, so one a failing test never used would reach the next.
  for (const step of [
    mockDbDelete,
    mockDbOpen,
    mockReplaceTransactionHistory,
    mockSpendingLimitsClear,
    mockPortfolioObservationsClear,
    mockPositionEventsClear,
    mockPerpsTransfersClear,
    mockPredictionsTransfersClear,
    mockRewardsReceiptsClear,
    mockClaimPacketsClear,
    mockShieldBurnersClear,
    mockShieldRelayJobsClear,
    mockBorrowLoansClear,
    mockBrowserStorageRemove,
    mockForgetDeveloperNetworkChoice,
    _g.__resetTest.prefStub.remove
  ]) {
    step.mockReset().mockResolvedValue(undefined);
  }
  _g.__resetTest.prefStub.keys.mockResolvedValue({ keys: [] });
  mockBrowserStorageGet.mockResolvedValue({});
  mockBrowserStorageSet.mockReset().mockResolvedValue(undefined);
});

describe('pending claim links across wallet setup and replacement', () => {
  it.each([
    ['destructive reset', resetStorageDestructive],
    ['committed restore', clearClientStorageAfterRestore]
  ] as const)('clears the pending bearer and suppresses its launch replay after %s', async (_label, wipe) => {
    expect(acceptClaimLink(PENDING_CLAIM_URL, 1_000, { fromLaunch: true })).toBe(true);
    expect(getPendingClaimLink()?.url).toBe(PENDING_CLAIM_URL);

    await wipe();

    expect(sessionStorage.getItem(PENDING_CLAIM_LINK_KEY)).toBeNull();
    expect(getPendingClaimLink()).toBeNull();
    expect(JSON.parse(sessionStorage.getItem(PENDING_CLAIM_TAKEN_KEY) ?? '[]')).toEqual([
      expect.stringMatching(/^[0-9a-f]{64}$/)
    ]);

    __resetPendingClaimLinksForTest();
    expect(acceptClaimLink(PENDING_CLAIM_URL, 4_000, { fromLaunch: true })).toBe(false);
    expect(getPendingClaimLink()).toBeNull();
  });

  it('carries an incoming claim into the wallet during soft setup', async () => {
    expect(acceptClaimLink(PENDING_CLAIM_URL, 1_000)).toBe(true);

    await clearStorage();

    expect(getPendingClaimLink()?.url).toBe(PENDING_CLAIM_URL);
    expect(sessionStorage.getItem(PENDING_CLAIM_LINK_KEY)).toBe(PENDING_CLAIM_URL);
  });
});

const extensionWipes: Array<[string, () => Promise<void>]> = [
  ['setup', () => clearStorage(false)],
  ['options', () => resetStorageDestructive()],
  ['developer', () => resetStorageDestructive({ keepEndpointOverride: false })]
];
const alertsResetMarker = () => ({ version: 1, storageEpoch: expect.any(String), pendingMismatchAccount: null });
const desktopAlertsKey = `${DESKTOP_STORAGE_PREFIX}${ALERTS_STORE_STORAGE_KEY}`;
it.each(extensionWipes)(
  'journals credential IDs before the %s wipe without reentering its account turn',
  async (_name, wipe) => {
    jest.mocked(isExtension).mockReturnValue(true);
    const data: Record<string, unknown> = {
      vault_key_password: 'fixture protector',
      [PLATFORM_UNLOCK_STORAGE_KEY]: {
        version: 1,
        credentialId: 'AQIDBA',
        prfSalt: 'A'.repeat(43),
        wrappedKey: 'A'.repeat(80),
        backupEligible: false
      },
      [PLATFORM_RESET_STORAGE_KEY]: { nonce: 'A'.repeat(43) },
      [PLATFORM_CREDENTIALS_STORAGE_KEY]: {
        pending: [
          {
            enrollmentId: 'old',
            binding: 'old',
            credential: {
              credentialId: 'BQYHCA',
              prfSalt: 'A'.repeat(43),
              backupEligible: true
            }
          }
        ],
        toSignal: []
      }
    };
    mockBrowserStorageGet.mockImplementation(async (keys: string[] | null) =>
      keys === null ? { ...data } : Object.fromEntries(keys.map(key => [key, data[key]]))
    );
    mockBrowserStorageSet.mockImplementation(async (items: Record<string, unknown>) => Object.assign(data, items));
    mockBrowserStorageRemove.mockImplementation(async (keys: string[]) => {
      for (const key of keys) delete data[key];
    });
    await getAccountsWriteQueue().add(wipe);
    expect(data[PLATFORM_UNLOCK_STORAGE_KEY]).toBeUndefined();
    expect(data[PLATFORM_CREDENTIALS_STORAGE_KEY]).toEqual({ pending: [], toSignal: ['AQIDBA', 'BQYHCA'] });
    expect(data[PLATFORM_RESET_STORAGE_KEY]).toEqual({ nonce: 'A'.repeat(43) });
  }
);

describe('clearStorage', () => {
  it('still drops observations if a transaction-table clear rejects after the vault wipe', async () => {
    mockReplaceTransactionHistory.mockRejectedValueOnce(new Error('transaction table blocked'));
    await expect(clearStorage()).rejects.toThrow('transaction table blocked');
    expect(mockPortfolioObservationsClear).toHaveBeenCalledTimes(1);
    expect(mockPositionEventsClear).toHaveBeenCalledTimes(1);
    expect(mockPerpsTransfersClear).not.toHaveBeenCalled();
  });

  it('drops observations on both soft and key-value-only wallet wipes', async () => {
    await clearStorage(false);
    expect(mockPortfolioObservationsClear).toHaveBeenCalledTimes(1);
    expect(mockPositionEventsClear).toHaveBeenCalledTimes(1);
    expect(mockRewardsReceiptsClear).toHaveBeenCalledTimes(1);
    expect(mockPerpsTransfersClear).not.toHaveBeenCalled();
    await clearStorage();
    expect(mockPortfolioObservationsClear).toHaveBeenCalledTimes(2);
    expect(mockPositionEventsClear).toHaveBeenCalledTimes(2);
    expect(mockRewardsReceiptsClear).toHaveBeenCalledTimes(2);
    expect(mockPerpsTransfersClear).toHaveBeenCalledTimes(1);
    expect(mockPredictionsTransfersClear).toHaveBeenCalledTimes(1);
    expect(mockClaimPacketsClear).toHaveBeenCalledTimes(1);
    expect(mockShieldBurnersClear).toHaveBeenCalledTimes(1);
    expect(mockShieldRelayJobsClear).toHaveBeenCalledTimes(1);
    expect(mockBorrowLoansClear).toHaveBeenCalledTimes(1);
  });
  it('clears the transactions table by default and never deletes the DB', async () => {
    await clearStorage();
    expect(mockReplaceTransactionHistory).toHaveBeenCalled();
    // The caps and the history they are computed from go together. Recovery from the same
    // mnemonic reproduces the same account ids, so a configuration left behind here would keep
    // enforcing a cap over a spend total that was just zeroed.
    expect(mockSpendingLimitsClear).toHaveBeenCalled();
    expect(mockPerpsTransfersClear).toHaveBeenCalled();
    expect(mockPredictionsTransfersClear).toHaveBeenCalled();
    expect(mockClaimPacketsClear).toHaveBeenCalled();
    expect(mockShieldBurnersClear).toHaveBeenCalled();
    expect(mockShieldRelayJobsClear).toHaveBeenCalled();
    // db.delete() would force every other open handle closed and leave the
    // page Dexie connection unrecoverable — see commit message.
    expect(mockDbDelete).not.toHaveBeenCalled();
    expect(mockDbOpen).not.toHaveBeenCalled();
  });

  it('advances rewards lifecycle generation before clearing rewards receipts', async () => {
    const getGen = (rewardsStore as { getRewardsLifecycleGeneration?: () => number }).getRewardsLifecycleGeneration;
    expect(typeof getGen).toBe('function');

    const before = getGen!();
    let genAtClear: number | null = null;
    let genAtDestructiveDelete: number | null = null;
    mockRewardsReceiptsClear.mockImplementationOnce(async () => {
      genAtClear = getGen!();
    });
    mockDbDelete.mockImplementationOnce(async () => {
      genAtDestructiveDelete = getGen!();
    });

    await clearStorage();
    expect(genAtClear).not.toBeNull();
    expect(genAtClear!).toBeGreaterThan(before);
    const afterClear = getGen!();
    expect(afterClear).toBeGreaterThanOrEqual(genAtClear!);

    await resetStorageDestructive();
    expect(genAtDestructiveDelete).not.toBeNull();
    expect(genAtDestructiveDelete!).toBeGreaterThan(afterClear);
    expect(getGen!()).toBeGreaterThanOrEqual(genAtDestructiveDelete!);
  });

  it('skips the table clear when clearDb=false', async () => {
    await clearStorage(false);
    expect(mockReplaceTransactionHistory).not.toHaveBeenCalled();
    expect(mockSpendingLimitsClear).not.toHaveBeenCalled();
    expect(mockPerpsTransfersClear).not.toHaveBeenCalled();
    expect(mockShieldBurnersClear).not.toHaveBeenCalled();
    expect(mockShieldRelayJobsClear).not.toHaveBeenCalled();
    expect(mockBorrowLoansClear).not.toHaveBeenCalled();
    expect(mockDbDelete).not.toHaveBeenCalled();
  });

  const OVERRIDE = { networkName: 'localnet', rpcUrl: 'https://rpc.custom' };

  it('preserves kept Preferences keys and writes only the alert reset fence on mobile', async () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    _g.__resetTest.prefStub.keys.mockResolvedValue({ keys: ['endpoint_overrides', 'vault_key', 'accounts'] });
    const write = jest.spyOn(CapacitorStorage.prototype, 'set').mockResolvedValue(undefined);

    try {
      await clearStorage();

      expect(_g.__resetTest.prefStub.remove.mock.calls).toEqual([[{ key: 'vault_key' }], [{ key: 'accounts' }]]);
      expect(_g.__resetTest.prefStub.clear).not.toHaveBeenCalled();
      expect(write.mock.calls).toEqual([[{ [ALERTS_STORE_STORAGE_KEY]: alertsResetMarker() }]]);
    } finally {
      write.mockRestore();
    }
  });

  it('preserves saved alerts when listing the Preferences keys fails', async () => {
    jest.mocked(isMobile).mockReturnValue(true);
    _g.__resetTest.prefStub.keys.mockRejectedValue(new Error('bridge down'));
    const savedAlerts = { version: 1, storageEpoch: 'prior', rulesByScope: { private: ['price-rule'] } };
    const data = { [ALERTS_STORE_STORAGE_KEY]: savedAlerts };
    const write = jest.spyOn(CapacitorStorage.prototype, 'set').mockImplementation(async value => {
      Object.assign(data, value);
    });

    try {
      await expect(clearStorage()).rejects.toThrow('bridge down');
      expect(_g.__resetTest.prefStub.remove).not.toHaveBeenCalled();
      expect(data[ALERTS_STORE_STORAGE_KEY]).toEqual(savedAlerts);
    } finally {
      write.mockRestore();
    }
  });

  it('rejects when a Preferences removal fails, having never offered a kept key for removal', async () => {
    jest.mocked(isMobile).mockReturnValue(true);
    _g.__resetTest.prefStub.keys.mockResolvedValue({ keys: ['endpoint_overrides', 'vault_key', 'accounts'] });
    _g.__resetTest.prefStub.remove.mockRejectedValueOnce(new Error('write refused'));

    await expect(clearStorage()).rejects.toThrow('write refused');
    const removed = _g.__resetTest.prefStub.remove.mock.calls.map((c: [{ key: string }]) => c[0].key);
    expect(removed).not.toContain('endpoint_overrides');
  });

  it('removes wallet localStorage keys while preserving the endpoint override and the new alerts reset marker', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    localStorage.setItem('miden_wallet_endpoint_overrides', JSON.stringify(OVERRIDE));
    localStorage.setItem('miden_wallet_vault_key', 'v');
    localStorage.setItem('ui_cache', 'u');
    const clearSpy = jest.spyOn(Storage.prototype, 'clear');
    const setSpy = jest.spyOn(Storage.prototype, 'setItem');

    try {
      await clearStorage();

      expect(Object.keys(localStorage).sort()).toEqual([desktopAlertsKey, 'miden_wallet_endpoint_overrides'].sort());
      expect(localStorage.getItem('miden_wallet_endpoint_overrides')).toBe(JSON.stringify(OVERRIDE));
      expect(clearSpy).not.toHaveBeenCalled();
      expect(setSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(localStorage.getItem(desktopAlertsKey)!)).toEqual(alertsResetMarker());
    } finally {
      clearSpy.mockRestore();
      setSpy.mockRestore();
    }
  });

  it('removes extension wallet data in one call and writes only the new alerts reset marker', async () => {
    (isExtension as jest.Mock).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({ endpoint_overrides: OVERRIDE, vault_key: 'v', accounts: [] });

    await clearStorage();

    expect(mockBrowserStorageGet).toHaveBeenCalledWith(null);
    expect(mockBrowserStorageRemove.mock.calls).toEqual([[['vault_key', 'accounts']]]);
    expect(mockBrowserStorageClear).not.toHaveBeenCalled();
    expect(mockBrowserStorageSet.mock.calls).toEqual([[{ [ALERTS_STORE_STORAGE_KEY]: alertsResetMarker() }]]);
  });

  it('replaces existing alert data with a new empty generation before removing extension wallet keys', async () => {
    jest.mocked(isExtension).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({
      [ALERTS_STORE_STORAGE_KEY]: { storageEpoch: 'previous', rulesByScope: { private: ['old_rule'] } },
      vault_key: 'v'
    });

    await clearStorage(false);

    expect(mockBrowserStorageSet.mock.calls).toEqual([[{ [ALERTS_STORE_STORAGE_KEY]: alertsResetMarker() }]]);
    expect(mockBrowserStorageSet.mock.calls[0]?.[0]?.[ALERTS_STORE_STORAGE_KEY]?.storageEpoch).not.toBe('previous');
    expect(mockBrowserStorageSet.mock.invocationCallOrder[0]!).toBeLessThan(
      mockBrowserStorageRemove.mock.invocationCallOrder[0]!
    );
    expect(mockBrowserStorageRemove.mock.calls).toEqual([[['vault_key']]]);
  });

  it('makes no removal call on the extension when only kept keys exist', async () => {
    (isExtension as jest.Mock).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({ endpoint_overrides: OVERRIDE });

    await clearStorage();

    expect(mockBrowserStorageRemove).not.toHaveBeenCalled();
  });

  it('rejects when the extension removal fails', async () => {
    (isExtension as jest.Mock).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({ vault_key: 'v' });
    mockBrowserStorageRemove.mockRejectedValue(new Error('quota'));

    await expect(clearStorage()).rejects.toThrow('quota');
  });

  // The registration that uses a carried mainnet code starts with this wipe, which is what makes the code single use.
  it("takes the code a switch to mainnet carried with a wallet setup's wipe", async () => {
    jest.mocked(isExtension).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({
      endpoint_overrides: OVERRIDE,
      [PENDING_ADMISSION_STORAGE_KEY]: [],
      [CARRIED_MAINNET_CODE_STORAGE_KEY]: { code: '8gKIgL0O6HcU' }
    });

    await clearStorage(true, SETUP_WIPE_KEPT_KEYS);

    expect(mockBrowserStorageRemove.mock.calls).toEqual([[[CARRIED_MAINNET_CODE_STORAGE_KEY]]]);
  });

  const consumeRequiredKey = `${TEST_CONSUME_AUTHORIZATION_KEY}_required`;

  it('retains the blocked quote-only consume guard during E2E wallet setup', async () => {
    const env = jest.replaceProperty(process, 'env', { ...process.env, MIDEN_E2E_TEST: 'true' });
    try {
      jest.mocked(isExtension).mockReturnValue(true);
      mockBrowserStorageGet.mockResolvedValue({
        endpoint_overrides: OVERRIDE,
        [PENDING_ADMISSION_STORAGE_KEY]: [],
        [PLATFORM_CREDENTIALS_STORAGE_KEY]: { token: 'dummy-platform-credential' },
        [consumeRequiredKey]: { status: 'blocked' },
        [AUTO_CONSUME_STORAGE_KEY]: false,
        vault_key: 'v'
      });

      await clearStorage(true, SETUP_WIPE_KEPT_KEYS);
      await clearStorage(false, SETUP_WIPE_KEPT_KEYS);

      expect(mockBrowserStorageGet).toHaveBeenCalledWith(null);
      expect(mockBrowserStorageRemove.mock.calls).toEqual([[['vault_key']], [['vault_key']]]);
      expect(mockBrowserStorageSet.mock.calls).toEqual([
        [{ [ALERTS_STORE_STORAGE_KEY]: alertsResetMarker() }],
        [{ [ALERTS_STORE_STORAGE_KEY]: alertsResetMarker() }]
      ]);
      expect(mockBrowserStorageClear).not.toHaveBeenCalled();
    } finally {
      env.restore();
    }
  });

  it.each(['armed', 'waiting', 'released', 'spent'])(
    'does not preserve a %s consume authorization or its account-bound guard during E2E setup',
    async status => {
      const env = jest.replaceProperty(process, 'env', { ...process.env, MIDEN_E2E_TEST: 'true' });
      try {
        jest.mocked(isExtension).mockReturnValue(true);
        mockBrowserStorageGet.mockResolvedValue({
          [TEST_CONSUME_AUTHORIZATION_KEY]: { status, accountId: 'dummy-account', nonce: 'dummy-request' },
          [consumeRequiredKey]: { accountId: 'dummy-account', nonce: 'dummy-request' },
          [AUTO_CONSUME_STORAGE_KEY]: false
        });

        await clearStorage(true, SETUP_WIPE_KEPT_KEYS);

        expect(mockBrowserStorageRemove).toHaveBeenCalledWith([
          TEST_CONSUME_AUTHORIZATION_KEY,
          consumeRequiredKey,
          AUTO_CONSUME_STORAGE_KEY
        ]);
      } finally {
        env.restore();
      }
    }
  );

  it.each([
    { mode: 'false', keep: SETUP_WIPE_KEPT_KEYS, marker: { status: 'blocked' }, mirror: false, keepBlock: false },
    { mode: 'true', keep: PRESERVED_STORAGE_KEYS, marker: { status: 'blocked' }, mirror: false, keepBlock: false },
    {
      mode: 'true',
      keep: SETUP_WIPE_KEPT_KEYS,
      marker: { status: 'blocked', nonce: 'dummy' },
      mirror: false,
      keepBlock: false
    },
    { mode: 'true', keep: SETUP_WIPE_KEPT_KEYS, marker: { status: 'blocked' }, mirror: true, keepBlock: true },
    { mode: 'true', keep: SETUP_WIPE_KEPT_KEYS, marker: { status: 'blocked' }, mirror: 'false', keepBlock: true },
    { mode: 'true', keep: SETUP_WIPE_KEPT_KEYS, marker: undefined, mirror: false, keepBlock: false }
  ])(
    'does not keep unrelated or invalid E2E quote guard storage (%#)',
    async ({ mode, keep, marker, mirror, keepBlock }) => {
      const env = jest.replaceProperty(process, 'env', { ...process.env, MIDEN_E2E_TEST: mode });
      try {
        jest.mocked(isExtension).mockReturnValue(true);
        mockBrowserStorageGet.mockResolvedValue({
          ...(marker ? { [consumeRequiredKey]: marker } : {}),
          [AUTO_CONSUME_STORAGE_KEY]: mirror,
          vault_key: 'v'
        });

        await clearStorage(false, keep);

        expect(mockBrowserStorageRemove).toHaveBeenCalledWith([
          ...(marker && !keepBlock ? [consumeRequiredKey] : []),
          AUTO_CONSUME_STORAGE_KEY,
          'vault_key'
        ]);
      } finally {
        env.restore();
      }
    }
  );

  it.each([
    {
      scenario: 'setup finds an existing consume authorization',
      reset: () => clearStorage(true, SETUP_WIPE_KEPT_KEYS),
      hasPolicy: true
    },
    { scenario: 'an explicit destructive reset runs', reset: resetStorageDestructive, hasPolicy: false }
  ])('removes a blocked quote guard when $scenario', async ({ reset, hasPolicy }) => {
    const env = jest.replaceProperty(process, 'env', { ...process.env, MIDEN_E2E_TEST: 'true' });
    try {
      jest.mocked(isExtension).mockReturnValue(true);
      mockBrowserStorageGet.mockResolvedValue({
        [consumeRequiredKey]: { status: 'blocked' },
        [AUTO_CONSUME_STORAGE_KEY]: false,
        ...(hasPolicy ? { [TEST_CONSUME_AUTHORIZATION_KEY]: { status: 'spent' } } : {}),
        vault_key: 'v'
      });

      await reset();

      expect(mockBrowserStorageRemove).toHaveBeenCalledWith([
        consumeRequiredKey,
        AUTO_CONSUME_STORAGE_KEY,
        ...(hasPolicy ? [TEST_CONSUME_AUTHORIZATION_KEY] : []),
        'vault_key'
      ]);
      expect(mockBrowserStorageSet.mock.calls).toEqual([[{ [ALERTS_STORE_STORAGE_KEY]: alertsResetMarker() }]]);
    } finally {
      env.restore();
    }
  });

  it('keeps only the list its caller passes', async () => {
    jest.mocked(isExtension).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({ endpoint_overrides: OVERRIDE, vault_key: 'v' });

    await clearStorage(false, []);

    expect(mockBrowserStorageRemove.mock.calls).toEqual([[['endpoint_overrides', 'vault_key']]]);
  });

  it('preserves saved alerts when listing the extension keys fails', async () => {
    jest.mocked(isExtension).mockReturnValue(true);
    const savedAlerts = { version: 1, storageEpoch: 'prior', rulesByScope: { private: ['price-rule'] } };
    const data = { [ALERTS_STORE_STORAGE_KEY]: savedAlerts };
    mockBrowserStorageGet.mockImplementation(async key => {
      if (key === null) throw new Error('storage down');
      return {};
    });
    mockBrowserStorageSet.mockImplementation(async value => {
      Object.assign(data, value);
    });

    await expect(clearStorage()).rejects.toThrow('storage down');
    expect(mockBrowserStorageGet).toHaveBeenCalledWith(null);
    expect(mockBrowserStorageRemove).not.toHaveBeenCalled();
    expect(data[ALERTS_STORE_STORAGE_KEY]).toEqual(savedAlerts);
  });

  // The key-value store holds the vault, so a wipe that stops partway never leaves a wallet that
  // unlocks without its caps.
  it('clears the key-value store before the tables', async () => {
    jest.mocked(isExtension).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({ vault_key: 'v' });

    await clearStorage();

    expect(mockBrowserStorageRemove.mock.invocationCallOrder[0]!).toBeLessThan(
      mockReplaceTransactionHistory.mock.invocationCallOrder[0]!
    );
    expect(mockBrowserStorageRemove.mock.invocationCallOrder[0]!).toBeLessThan(
      mockSpendingLimitsClear.mock.invocationCallOrder[0]!
    );
  });

  it('leaves the tables intact on key-value failure and allows the next reset', async () => {
    jest.mocked(isExtension).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({ vault_key: 'v' });
    const clearError = new Error('storage clear failed');
    mockBrowserStorageRemove.mockRejectedValueOnce(clearError);

    await expect(clearStorage()).rejects.toBe(clearError);

    expect(mockReplaceTransactionHistory).not.toHaveBeenCalled();
    expect(mockSpendingLimitsClear).not.toHaveBeenCalled();

    await clearStorage();

    expect(mockBrowserStorageRemove).toHaveBeenCalledTimes(2);
    expect(mockBrowserStorageRemove.mock.invocationCallOrder[1]!).toBeLessThan(
      mockReplaceTransactionHistory.mock.invocationCallOrder[0]!
    );
    expect(mockBrowserStorageRemove.mock.invocationCallOrder[1]!).toBeLessThan(
      mockSpendingLimitsClear.mock.invocationCallOrder[0]!
    );
  });

  it('rediscovers the native asset right after resetting its cache, so the first balance after an import does not wait on it (#1123)', async () => {
    const order: string[] = [];
    (resetNativeAssetCache as jest.Mock).mockImplementation(async () => {
      await Promise.resolve();
      order.push('reset');
    });
    (primeNativeAssetId as jest.Mock).mockImplementation(() => {
      order.push('prime');
    });

    await clearStorage();

    expect(order).toEqual(['reset', 'prime']);
  });
});

/** Runs `clear` over a stored read state and returns, per announcement, whether the key was gone. */
async function announcementsSeeingTheKeyGone(clear: () => unknown): Promise<boolean[]> {
  localStorage.setItem(ACTIVITY_READ_STORAGE_KEY, JSON.stringify({ seenBefore: 1, ids: {} }));
  const seen: boolean[] = [];
  const unsubscribe = onStorageCleared(() => seen.push(localStorage.getItem(ACTIVITY_READ_STORAGE_KEY) === null));
  await clear();
  unsubscribe();
  return seen;
}

describe('resetStorageDestructive', () => {
  it('clears mobile alert delivery and buffered actions only during a destructive wipe', async () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    _g.__resetTest.prefStub.keys.mockResolvedValue({ keys: ['vault_key'] });

    await clearStorage();
    expect(mockClearMobileAlertsForWalletReset).not.toHaveBeenCalled();

    await resetStorageDestructive();

    expect(mockClearMobileAlertsForWalletReset).toHaveBeenCalledTimes(1);
    const [clearedAlerts] = mockClearMobileAlertsForWalletReset.mock.invocationCallOrder;
    expect(clearedAlerts).toBeGreaterThan(_g.__resetTest.prefStub.remove.mock.invocationCallOrder.at(-1));
    expect(clearedAlerts!).toBeLessThan(mockDbDelete.mock.invocationCallOrder[0]!);
  });

  it('finishes the wipe and reports incomplete native alert cleanup without logging native data', async () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockClearMobileAlertsForWalletReset.mockRejectedValueOnce(new Error('native details'));
    try {
      await expect(resetStorageDestructive()).resolves.toBeUndefined();

      expect(mockDbDelete).toHaveBeenCalledTimes(1);
      expect(mockDbOpen).toHaveBeenCalledTimes(1);
      expect(warning).toHaveBeenCalledWith('[WalletReset] Native wallet alert cleanup did not complete');
    } finally {
      warning.mockRestore();
    }
  });

  it('drops and reopens the IndexedDB and keeps only the endpoint override', async () => {
    (isExtension as jest.Mock).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({
      endpoint_overrides: { rpcUrl: 'https://rpc.custom' },
      accounts: [],
      vault_key: 'v'
    });

    await resetStorageDestructive();

    expect(mockDbDelete).toHaveBeenCalled();
    expect(mockDbOpen).toHaveBeenCalled();
    expect(mockBrowserStorageRemove.mock.calls).toEqual([[['accounts', 'vault_key']]]);
    expect(mockBrowserStorageClear).not.toHaveBeenCalled();
  });

  it('removes the request links Bread holds on mobile, which the wallet-setup wipe keeps', async () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    localStorage.setItem('bread-connect:queue', '[]');

    await clearStorage();
    expect(localStorage.getItem('bread-connect:queue')).toBe('[]');

    await resetStorageDestructive();
    expect(localStorage.getItem('bread-connect:queue')).toBeNull();
  });

  // The options page calls it with no options and relies on the override surviving.
  it('keeps the endpoint override across the wipe by default', async () => {
    (isExtension as jest.Mock).mockReturnValue(true);
    const OVERRIDE = { networkName: 'localnet', rpcUrl: 'https://rpc.custom' };
    mockBrowserStorageGet.mockResolvedValue({ endpoint_overrides: OVERRIDE, vault_key: 'v' });

    await resetStorageDestructive();

    expect(mockBrowserStorageRemove.mock.calls).toEqual([[['vault_key']]]);
    expect(mockBrowserStorageSet.mock.calls).toEqual([[{ [ALERTS_STORE_STORAGE_KEY]: alertsResetMarker() }]]);
  });

  it('clears the endpoint override when asked not to keep it', async () => {
    (isExtension as jest.Mock).mockReturnValue(true);
    const OVERRIDE = { networkName: 'localnet', rpcUrl: 'https://rpc.custom' };
    mockBrowserStorageGet.mockResolvedValue({ endpoint_overrides: OVERRIDE, vault_key: 'v' });

    await resetStorageDestructive({ keepEndpointOverride: false });

    expect(mockBrowserStorageRemove.mock.calls).toEqual([[['endpoint_overrides', 'vault_key']]]);
    expect(mockBrowserStorageSet.mock.calls).toEqual([[{ [ALERTS_STORE_STORAGE_KEY]: alertsResetMarker() }]]);
  });

  it('strips the developer marker before the key-value clear and the database delete', async () => {
    jest.mocked(isExtension).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({ vault_key: 'v' });

    await resetStorageDestructive();

    expect(mockForgetDeveloperNetworkChoice).toHaveBeenCalledTimes(1);
    expect(mockForgetDeveloperNetworkChoice.mock.invocationCallOrder[0]!).toBeLessThan(
      mockBrowserStorageRemove.mock.invocationCallOrder[0]!
    );
    expect(mockForgetDeveloperNetworkChoice.mock.invocationCallOrder[0]!).toBeLessThan(
      mockDbDelete.mock.invocationCallOrder[0]!
    );
  });

  it('does not wipe when stripping the developer marker rejects', async () => {
    jest.mocked(isExtension).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({ vault_key: 'v' });
    const stripError = new Error('marker write failed');
    mockForgetDeveloperNetworkChoice.mockRejectedValueOnce(stripError);
    jest.mocked(resetNativeAssetCache).mockClear();

    await expect(resetStorageDestructive()).rejects.toBe(stripError);

    expect(mockDbDelete).not.toHaveBeenCalled();
    expect(mockBrowserStorageRemove).not.toHaveBeenCalled();
    expect(jest.mocked(resetNativeAssetCache)).not.toHaveBeenCalled();
  });

  it('leaves the developer network choice alone when the override goes with the wipe', async () => {
    await resetStorageDestructive({ keepEndpointOverride: false });

    expect(mockForgetDeveloperNetworkChoice).not.toHaveBeenCalled();
  });

  // The key-value store holds the vault, so clearing it first leaves no wallet to unlock after a
  // later step rejects.
  it('clears the key-value store before it deletes the database', async () => {
    jest.mocked(isExtension).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({ vault_key: 'v' });

    await resetStorageDestructive();

    expect(mockBrowserStorageRemove.mock.invocationCallOrder[0]!).toBeLessThan(
      mockDbDelete.mock.invocationCallOrder[0]!
    );
  });

  it('rejects without deleting the database when the key-value clear rejects', async () => {
    jest.mocked(isExtension).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({ vault_key: 'v' });
    const clearError = new Error('storage clear failed');
    mockBrowserStorageRemove.mockRejectedValueOnce(clearError);

    await expect(resetStorageDestructive()).rejects.toBe(clearError);

    expect(mockDbDelete).not.toHaveBeenCalled();
  });

  it('clears the transactions, spending limits and observations when the delete rejects', async () => {
    const deleteError = new Error('delete blocked');
    mockDbDelete.mockRejectedValueOnce(deleteError);

    await expect(resetStorageDestructive()).rejects.toBe(deleteError);

    expect(mockReplaceTransactionHistory).toHaveBeenCalledTimes(1);
    expect(mockSpendingLimitsClear).toHaveBeenCalledTimes(1);
    expect(mockPortfolioObservationsClear).toHaveBeenCalledTimes(1);
    expect(mockPositionEventsClear).toHaveBeenCalledTimes(1);
    expect(mockPerpsTransfersClear).toHaveBeenCalledTimes(1);
    expect(mockPredictionsTransfersClear).toHaveBeenCalledTimes(1);
    expect(mockRewardsReceiptsClear).toHaveBeenCalledTimes(1);
    expect(mockClaimPacketsClear).toHaveBeenCalledTimes(1);
    expect(mockShieldBurnersClear).toHaveBeenCalledTimes(1);
    expect(mockShieldRelayJobsClear).toHaveBeenCalledTimes(1);
    expect(mockBorrowLoansClear).toHaveBeenCalledTimes(1);
  });

  it('still drops the developer network choice, and rejects with the delete error, when the delete rejects', async () => {
    const deleteError = new Error('delete blocked');
    mockDbDelete.mockRejectedValueOnce(deleteError);
    jest.mocked(resetNativeAssetCache).mockClear();

    await expect(resetStorageDestructive()).rejects.toBe(deleteError);

    expect(mockForgetDeveloperNetworkChoice).toHaveBeenCalledTimes(1);
    expect(jest.mocked(resetNativeAssetCache)).not.toHaveBeenCalled();
  });

  it('still clears the spending limits and rethrows the delete error when the cleanup steps reject', async () => {
    const deleteError = new Error('delete blocked');
    mockDbDelete.mockRejectedValueOnce(deleteError);
    mockDbOpen.mockRejectedValueOnce(new Error('open failed'));
    mockReplaceTransactionHistory.mockRejectedValueOnce(new Error('clear failed'));

    await expect(resetStorageDestructive()).rejects.toBe(deleteError);

    expect(mockSpendingLimitsClear).toHaveBeenCalledTimes(1);
  });
});

describe('the storage cache after a key-value wipe (#1177)', () => {
  type Platform = 'mobile' | 'desktop' | 'extension';
  type Reset = () => Promise<void>;
  const resets: Array<[string, Reset]> = [
    ['clearStorage', () => clearStorage()],
    ['resetStorageDestructive', () => resetStorageDestructive()]
  ];
  const platforms: Platform[] = ['mobile', 'desktop', 'extension'];
  const cases = resets.flatMap(([name, reset]) =>
    platforms.map((platform): [string, Platform, Reset] => [name, platform, reset])
  );

  let removeItem: jest.SpyInstance<void, [key: string]>;
  beforeEach(() => {
    removeItem = jest.spyOn(Storage.prototype, 'removeItem');
  });
  afterEach(() => removeItem.mockRestore());

  // Puts one wallet key in the platform's store and returns the mock that removes it.
  const onPlatform = (
    platform: Platform,
    { failRemoval = false } = {}
  ): { mock: { invocationCallOrder: number[] } } => {
    jest.mocked(isMobile).mockReturnValue(platform === 'mobile');
    jest.mocked(isDesktop).mockReturnValue(platform === 'desktop');
    jest.mocked(isExtension).mockReturnValue(platform === 'extension');
    _g.__resetTest.prefStub.keys.mockResolvedValue({ keys: ['vault_key'] });
    localStorage.setItem('miden_wallet_vault_key', 'v');
    mockBrowserStorageGet.mockResolvedValue({ vault_key: 'v' });
    const failure = new Error('removal failed');
    if (platform === 'mobile') {
      if (failRemoval) _g.__resetTest.prefStub.remove.mockRejectedValueOnce(failure);
      return _g.__resetTest.prefStub.remove;
    }
    if (platform === 'desktop') {
      if (failRemoval) {
        removeItem.mockImplementation(() => {
          throw failure;
        });
      }
      return removeItem;
    }
    if (failRemoval) mockBrowserStorageRemove.mockRejectedValueOnce(failure);
    return mockBrowserStorageRemove;
  };

  it.each(cases)('%s on %s re-reads the storage cache once, after the removal', async (_name, platform, reset) => {
    const removal = onPlatform(platform);

    await reset();

    expect(removal.mock.invocationCallOrder).toHaveLength(1);
    expect(mockReread).toHaveBeenCalledTimes(1);
    expect(mockReread.mock.invocationCallOrder[0]!).toBeGreaterThan(removal.mock.invocationCallOrder[0]!);
  });

  it.each(cases)(
    '%s on %s still re-reads the storage cache when the removal fails, and rejects with that failure',
    async (_name, platform, reset) => {
      onPlatform(platform, { failRemoval: true });

      await expect(reset()).rejects.toThrow('removal failed');

      expect(mockReread).toHaveBeenCalledTimes(1);
    }
  );
});

describe('the desktop wipe announcement', () => {
  it('announces the desktop clear only once localStorage is empty', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    expect(await announcementsSeeingTheKeyGone(() => resetStorageDestructive())).toEqual([true]);
  });
});

describe('clearClientStorage', () => {
  it("keeps the kept keys in their desktop form, removes every other localStorage key, and every sessionStorage key but open-link's and Bread Connect's records", async () => {
    localStorage.setItem('miden_wallet_endpoint_overrides', '{"rpcUrl":"https://rpc.custom"}');
    localStorage.setItem('miden_wallet_vault_key', 'v');
    localStorage.setItem('ui_cache', 'u');
    sessionStorage.setItem('open-link:taken', '["com.miden.wallet://open?url=https%3A%2F%2Flive.example%2F"]');
    sessionStorage.setItem('open-link:pending', 'https://bread.miden.xyz/open#url=https%3A%2F%2Fheld.example%2F');
    sessionStorage.setItem('open-link:launch', 'https://bread.miden.xyz/open#url=https%3A%2F%2Flaunch.example%2F');
    sessionStorage.setItem('bread-connect:taken', '["AAAAAAAAAAAAAAAAAAAAAA"]');
    sessionStorage.setItem('draft', 'd');

    await clearClientStorage();
    expect(mockPortfolioObservationsClear).toHaveBeenCalledTimes(1);
    expect(mockPositionEventsClear).toHaveBeenCalledTimes(1);
    expect(mockRewardsReceiptsClear).toHaveBeenCalledTimes(1);
    expect(mockPerpsTransfersClear).toHaveBeenCalledTimes(1);
    expect(mockPredictionsTransfersClear).toHaveBeenCalledTimes(1);
    expect(mockClaimPacketsClear).toHaveBeenCalledTimes(1);
    expect(mockShieldBurnersClear).toHaveBeenCalledTimes(1);
    expect(mockShieldRelayJobsClear).toHaveBeenCalledTimes(1);
    expect(mockBorrowLoansClear).toHaveBeenCalledTimes(1);

    expect(Object.keys(localStorage)).toEqual(['miden_wallet_endpoint_overrides']);
    expect(sessionStorage.getItem('open-link:taken')).toBe(
      '["com.miden.wallet://open?url=https%3A%2F%2Flive.example%2F"]'
    );
    expect(sessionStorage.getItem('open-link:pending')).toBe(
      'https://bread.miden.xyz/open#url=https%3A%2F%2Fheld.example%2F'
    );
    expect(sessionStorage.getItem('open-link:launch')).toBe(
      'https://bread.miden.xyz/open#url=https%3A%2F%2Flaunch.example%2F'
    );
    expect(sessionStorage.getItem('bread-connect:taken')).toBe('["AAAAAAAAAAAAAAAAAAAAAA"]');
    expect(sessionStorage.getItem('draft')).toBeNull();
  });

  it('re-reads the storage cache after the localStorage and sessionStorage removals (#1177)', async () => {
    localStorage.setItem('miden_wallet_vault_key', 'v');
    sessionStorage.setItem('draft', 'd');
    const removeItem = jest.spyOn(Storage.prototype, 'removeItem');
    const clear = jest.spyOn(Storage.prototype, 'clear');
    try {
      await clearClientStorage();

      expect(removeItem).toHaveBeenCalledTimes(2);
      expect(clear).not.toHaveBeenCalled();
      expect(mockReread).toHaveBeenCalledTimes(1);
      const wipedAt = Math.max(...removeItem.mock.invocationCallOrder);
      expect(mockReread.mock.invocationCallOrder[0]!).toBeGreaterThan(wipedAt);
    } finally {
      removeItem.mockRestore();
      clear.mockRestore();
    }
  });

  it('still re-reads the storage cache when a localStorage removal throws, then rejects (#1177)', async () => {
    localStorage.setItem('miden_wallet_vault_key', 'v');
    const removeItem = jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('storage down');
    });
    try {
      await expect(clearClientStorage()).rejects.toThrow('storage down');

      expect(mockReread).toHaveBeenCalledTimes(1);
    } finally {
      removeItem.mockRestore();
    }
  });

  it('removes the marks of the loan scan before the loans, and no other reset keeps them', async () => {
    jest.mocked(isMobile).mockReturnValue(true);
    await clearClientStorage();
    const { remove } = _g.__resetTest.prefStub;
    expect(remove).toHaveBeenCalledWith({ key: BORROW_SCAN_KEY });
    expect(remove.mock.invocationCallOrder.at(-1)).toBeLessThan(mockBorrowLoansClear.mock.invocationCallOrder[0]!);
    expect(SETUP_WIPE_KEPT_KEYS).not.toContain(BORROW_SCAN_KEY);
  });

  it('announces the clear only once localStorage is empty', async () => {
    expect(await announcementsSeeingTheKeyGone(() => clearClientStorage())).toEqual([true]);
  });
});

describe('clearClientStorageAfterRestore', () => {
  it.each(['succeeds', 'fails'])(
    'continues a desktop Rewards purge after one key fails and keeps the original error when receipt cleanup %s',
    async receiptCleanup => {
      jest.mocked(isDesktop).mockReturnValue(true);
      const keys = REWARDS_ALL_KV_KEYS.map(key => DESKTOP_STORAGE_PREFIX + key);
      const failedKey = DESKTOP_STORAGE_PREFIX + REWARDS_STATE_STORAGE_KEY;
      for (const key of keys) localStorage.setItem(key, 'old Rewards');
      const vaultKey = DESKTOP_STORAGE_PREFIX + 'vault_check';
      localStorage.setItem(vaultKey, 'restored vault');
      const originalRemove = Storage.prototype.removeItem;
      const removalError = new Error('Rewards state removal failed');
      const remove = jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key) {
        if (key === failedKey) throw removalError;
        originalRemove.call(this, key);
      });
      if (receiptCleanup === 'fails') mockRewardsReceiptsClear.mockRejectedValueOnce(new Error('Receipt clear failed'));
      const cleared = jest.fn();
      const unsubscribe = onStorageCleared(cleared);

      try {
        const failure = await clearClientStorageAfterRestore().catch((error: unknown) => error);

        expect({
          attempted: remove.mock.calls.flat(),
          retained: Object.keys(localStorage).sort(),
          receiptClears: mockRewardsReceiptsClear.mock.calls.length,
          rereads: mockReread.mock.calls.length,
          announcements: cleared.mock.calls.length
        }).toEqual({
          attempted: keys,
          retained: [failedKey, vaultKey].sort(),
          receiptClears: 1,
          rereads: 1,
          announcements: 1
        });
        expect(localStorage.getItem(vaultKey)).toBe('restored vault');
        expect(failure).toBe(removalError);
      } finally {
        unsubscribe();
        remove.mockRestore();
      }
    }
  );

  it.each(['mobile', 'extension'] as const)(
    'reports a failed Rewards state removal after attempting all Rewards keys and reconciling caches on %s',
    async platform => {
      const mobile = platform === 'mobile';
      jest.mocked(isMobile).mockReturnValue(mobile);
      jest.mocked(isExtension).mockReturnValue(!mobile);
      const remove: jest.Mock = mobile ? _g.__resetTest.prefStub.remove : mockBrowserStorageRemove;
      const removalError = new Error('Rewards state removal failed');
      remove.mockImplementation(async (input: { key: string } | string[]) => {
        const keys = Array.isArray(input) ? input : [input.key];
        if (keys.includes(REWARDS_STATE_STORAGE_KEY)) throw removalError;
      });

      const cleared = jest.fn();
      const unsubscribe = onStorageCleared(cleared);
      try {
        const result = await clearClientStorageAfterRestore().catch((error: unknown) => error);
        const removalCalls = mobile ? REWARDS_ALL_KV_KEYS.map(key => [{ key }]) : [[REWARDS_ALL_KV_KEYS]];
        expect(remove.mock.calls).toEqual(removalCalls);
        expect(mockReread).toHaveBeenCalledTimes(1);
        expect(cleared).toHaveBeenCalledTimes(1);
        const rereadAt = mockReread.mock.invocationCallOrder[0]!;
        expect(rereadAt).toBeGreaterThan(Math.max(...remove.mock.invocationCallOrder));
        expect(cleared.mock.invocationCallOrder[0]!).toBeGreaterThan(rereadAt);
        expect(result).toBe(removalError);
      } finally {
        unsubscribe();
      }
    }
  );

  it('preserves miden_wallet_* desktop storage and preserved keys while clearing stale UI cache and session records when isDesktop() is true', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    localStorage.setItem('miden_wallet_endpoint_overrides', '{"rpcUrl":"https://rpc.custom"}');
    localStorage.setItem('miden_wallet_vault_key_password', 'new-pw-key');
    localStorage.setItem('miden_wallet_vault_check', 'new-check');
    localStorage.setItem('miden_wallet_accounts', 'new-accounts');
    for (const rewardsKey of REWARDS_ALL_KV_KEYS) {
      localStorage.setItem(`${DESKTOP_STORAGE_PREFIX}${rewardsKey}`, JSON.stringify({ leaked: true }));
    }
    localStorage.setItem('ui_cache', 'stale-ui');
    sessionStorage.setItem('open-link:taken', '["com.miden.wallet://open?url=https%3A%2F%2Flive.example%2F"]');
    sessionStorage.setItem('open-link:pending', 'https://bread.miden.xyz/open#url=https%3A%2F%2Fheld.example%2F');
    sessionStorage.setItem('open-link:launch', 'https://bread.miden.xyz/open#url=https%3A%2F%2Flaunch.example%2F');
    sessionStorage.setItem('bread-connect:taken', '["AAAAAAAAAAAAAAAAAAAAAA"]');
    sessionStorage.setItem('draft', 'stale-draft');

    const cleared = jest.fn();
    const unsub = onStorageCleared(cleared);
    const epochBefore = backupStorageEpoch();
    try {
      await clearClientStorageAfterRestore();
    } finally {
      unsub();
    }

    expect(mockPortfolioObservationsClear).toHaveBeenCalledTimes(1);

    expect(mockPositionEventsClear).toHaveBeenCalledTimes(1);
    expect(mockRewardsReceiptsClear).toHaveBeenCalledTimes(1);
    expect(mockShieldBurnersClear).toHaveBeenCalledTimes(1);
    expect(mockShieldRelayJobsClear).toHaveBeenCalledTimes(1);
    // The loans came with the file.
    expect(mockBorrowLoansClear).not.toHaveBeenCalled();
    expect(mockPerpsTransfersClear).not.toHaveBeenCalled();
    expect(Object.keys(localStorage).sort()).toEqual([
      'miden_wallet_accounts',
      'miden_wallet_endpoint_overrides',
      'miden_wallet_vault_check',
      'miden_wallet_vault_key_password'
    ]);
    expect(sessionStorage.getItem('open-link:taken')).toBe(
      '["com.miden.wallet://open?url=https%3A%2F%2Flive.example%2F"]'
    );
    expect(sessionStorage.getItem('open-link:pending')).toBe(
      'https://bread.miden.xyz/open#url=https%3A%2F%2Fheld.example%2F'
    );
    expect(sessionStorage.getItem('open-link:launch')).toBe(
      'https://bread.miden.xyz/open#url=https%3A%2F%2Flaunch.example%2F'
    );
    expect(sessionStorage.getItem('bread-connect:taken')).toBe('["AAAAAAAAAAAAAAAAAAAAAA"]');
    expect(sessionStorage.getItem('draft')).toBeNull();
    expect(mockReread).toHaveBeenCalledTimes(1);
    expect(backupStorageEpoch()).toBeGreaterThan(epochBefore);
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(mockReread.mock.invocationCallOrder[0]!).toBeLessThan(cleared.mock.invocationCallOrder[0]!);
  });

  it('clears non-preserved miden_wallet_* keys on non-desktop while keeping preserved keys and firing cache/storage events', async () => {
    (isDesktop as jest.Mock).mockReturnValue(false);
    localStorage.setItem('miden_wallet_endpoint_overrides', '{"rpcUrl":"https://rpc.custom"}');
    localStorage.setItem('miden_wallet_vault_key', 'v');
    localStorage.setItem('ui_cache', 'u');
    sessionStorage.setItem('draft', 'd');

    const cleared = jest.fn();
    const unsub = onStorageCleared(cleared);
    try {
      await clearClientStorageAfterRestore();
    } finally {
      unsub();
    }

    expect(Object.keys(localStorage)).toEqual(['miden_wallet_endpoint_overrides']);
    expect(sessionStorage.getItem('draft')).toBeNull();
    expect(mockPortfolioObservationsClear).toHaveBeenCalledTimes(1);
    expect(mockPositionEventsClear).toHaveBeenCalledTimes(1);
    expect(mockRewardsReceiptsClear).toHaveBeenCalledTimes(1);
    expect(mockPerpsTransfersClear).not.toHaveBeenCalled();
    expect(mockReread).toHaveBeenCalledTimes(1);
    expect(cleared).toHaveBeenCalledTimes(1);
  });
});

describe('announcing a storage clear', () => {
  const cleared = jest.fn();
  let unsubscribe: () => void;
  beforeEach(() => {
    unsubscribe = onStorageCleared(cleared);
  });
  afterEach(() => unsubscribe());

  it('announces clearClientStorage once, after its cache re-read', async () => {
    await clearClientStorage();
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(mockReread.mock.invocationCallOrder.at(-1)!).toBeLessThan(cleared.mock.invocationCallOrder[0]!);
  });

  it('announces the desktop clear on clearStorage once', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    await clearStorage();
    expect(cleared).toHaveBeenCalledTimes(1);
  });

  it('announces the desktop clear on resetStorageDestructive once', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    await resetStorageDestructive();
    expect(cleared).toHaveBeenCalledTimes(1);
  });
});

describe('wallet storage reset serialization', () => {
  const cases = (['extension', 'mobile', 'desktop', 'client'] as const).flatMap(mode => [
    {
      mode,
      label: 'badge seen',
      turn: BADGE_STORAGE_KEY,
      key: BADGE_SEEN_STORAGE_KEY,
      value: ['first-send']
    },
    {
      mode,
      label: 'Perps preferences',
      turn: PERPS_PREFS_STORAGE_KEY,
      key: PERPS_PREFS_STORAGE_KEY,
      value: { proMode: true }
    }
  ]);

  it.each(cases)(
    'removes an in-flight $label write from the reset snapshot ($mode)',
    async ({ mode, turn, key, value }) => {
      const desktop = mode === 'desktop' || mode === 'client';
      const values = new Map<string, unknown>([['vault_check', 'v']]);
      const removed = new Set<string>();
      const desktopKey = `${DESKTOP_STORAGE_PREFIX}${key}`;
      const vaultDesktopKey = `${DESKTOP_STORAGE_PREFIX}vault_check`;
      let releaseWrite!: () => void;
      const writeGate = new Promise<void>(resolve => {
        releaseWrite = resolve;
      });
      let signalWriteStarted!: () => void;
      const writeStarted = new Promise<void>(resolve => {
        signalWriteStarted = resolve;
      });
      let signalSnapshotStarted!: () => void;
      const snapshotStarted = new Promise<void>(resolve => {
        signalSnapshotStarted = resolve;
      });
      let snapshotSignalled = false;
      const signalSnapshot = () => {
        if (snapshotSignalled) return;
        snapshotSignalled = true;
        signalSnapshotStarted();
      };
      let signalResetTurn!: () => void;
      const resetTurnStarted = new Promise<void>(resolve => {
        signalResetTurn = resolve;
      });
      let resetPromise: Promise<unknown> | undefined;
      let writer: Promise<unknown> | undefined;
      let removeSpy: jest.SpyInstance | undefined;
      const resetTurnObserver = (name: string) => {
        if (name === turn) signalResetTurn();
      };

      if (mode === 'extension') {
        jest.mocked(isExtension).mockReturnValue(true);
        mockBrowserStorageGet.mockImplementation(async (keys: string[] | null) => {
          if (keys === null) signalSnapshot();
          return Object.fromEntries(values);
        });
        mockBrowserStorageRemove.mockImplementation(async (keys: string[]) => {
          keys.forEach(key => {
            removed.add(key);
            values.delete(key);
          });
        });
      } else if (mode === 'mobile') {
        jest.mocked(isMobile).mockReturnValue(true);
        _g.__resetTest.prefStub.keys.mockImplementation(async () => {
          signalSnapshot();
          return { keys: [...values.keys()] };
        });
        _g.__resetTest.prefStub.remove.mockImplementation(async ({ key }: { key: string }) => {
          removed.add(key);
          values.delete(key);
        });
      } else {
        jest.mocked(isDesktop).mockReturnValue(true);
        localStorage.setItem(vaultDesktopKey, 'v');
        const originalRemoveItem = Storage.prototype.removeItem;
        removeSpy = jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
          this: Storage,
          key: string
        ) {
          if (key.startsWith(DESKTOP_STORAGE_PREFIX)) {
            const name = key.slice(DESKTOP_STORAGE_PREFIX.length);
            removed.add(name);
            if (name === 'vault_check') signalSnapshot();
          }
          return originalRemoveItem.call(this, key);
        });
      }

      mockPutToStorage.mockImplementation(async (key: string, value: unknown) => {
        signalWriteStarted();
        await writeGate;
        if (desktop) localStorage.setItem(`${DESKTOP_STORAGE_PREFIX}${key}`, JSON.stringify(value));
        else values.set(key, value);
      });

      try {
        writer = inStorageTurn(turn, () => putToStorage(key, value));
        await writeStarted;
        mockStorageTurnObservers.add(resetTurnObserver);
        resetPromise = mode === 'client' ? clearClientStorage() : clearStorage(false);
        const resetQueuedBeforeSnapshot = await Promise.race([
          resetTurnStarted.then(() => true),
          snapshotStarted.then(() => false)
        ]);
        mockStorageTurnObservers.delete(resetTurnObserver);
        releaseWrite();
        await Promise.all([writer, resetPromise]);

        expect(removed.has(key)).toBe(true);
        const stored = desktop ? localStorage.getItem(desktopKey) !== null : values.has(key);
        expect(stored).toBe(false);
        expect(resetQueuedBeforeSnapshot).toBe(true);
      } finally {
        mockStorageTurnObservers.delete(resetTurnObserver);
        releaseWrite();
        await writer?.catch(() => {});
        await resetPromise?.catch(() => {});
        removeSpy?.mockRestore();
      }
    }
  );
});

describe('announcing the platform wipe, once fully settled', () => {
  it('on mobile, announces once, after the keys are removed and the cache re-read', async () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    _g.__resetTest.prefStub.keys.mockResolvedValueOnce({ keys: ['doomed', 'endpoint_overrides'] });
    _g.__resetTest.prefStub.remove.mockResolvedValue(undefined);
    const cleared = jest.fn();
    const unsubscribe = onStorageCleared(cleared);

    await clearStorage();
    unsubscribe();

    expect(cleared).toHaveBeenCalledTimes(1);
    expect(_g.__resetTest.prefStub.remove.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      cleared.mock.invocationCallOrder[0]!
    );
    expect(mockReread.mock.invocationCallOrder.at(-1)!).toBeLessThan(cleared.mock.invocationCallOrder[0]!);
  });

  it('on desktop, announces once, after the keys are removed and the cache re-read', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    localStorage.setItem('doomed', '1');
    const removeSpy = jest.spyOn(Storage.prototype, 'removeItem');
    const cleared = jest.fn();
    const unsubscribe = onStorageCleared(cleared);

    await clearStorage();
    unsubscribe();

    expect(cleared).toHaveBeenCalledTimes(1);
    expect(removeSpy.mock.invocationCallOrder.at(-1)!).toBeLessThan(cleared.mock.invocationCallOrder[0]!);
    expect(mockReread.mock.invocationCallOrder.at(-1)!).toBeLessThan(cleared.mock.invocationCallOrder[0]!);
    removeSpy.mockRestore();
  });

  it('on the extension, announces nothing: browser.storage.onChanged reports the removals', async () => {
    (isExtension as jest.Mock).mockReturnValue(true);
    const cleared = jest.fn();
    const unsubscribe = onStorageCleared(cleared);

    await clearStorage();
    unsubscribe();

    expect(cleared).not.toHaveBeenCalled();
  });
});

describe('the bridge config version floor', () => {
  const FLOOR = { bridge_config_floor_v1: { testnet: 4 } };

  it('survives the wallet-setup wipe', async () => {
    jest.mocked(isExtension).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({ ...FLOOR, vault_key: 'v' });

    await clearStorage();

    expect(mockBrowserStorageRemove.mock.calls).toEqual([[['vault_key']]]);
  });

  it('survives the destructive reset that takes the endpoint override with it', async () => {
    jest.mocked(isExtension).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({
      endpoint_overrides: { rpcUrl: 'https://rpc.custom' },
      ...FLOOR,
      vault_key: 'v'
    });

    await resetStorageDestructive({ keepEndpointOverride: false });

    expect(mockBrowserStorageRemove.mock.calls).toEqual([[['endpoint_overrides', 'vault_key']]]);
  });

  it('survives the mobile wipe', async () => {
    jest.mocked(isMobile).mockReturnValue(true);
    _g.__resetTest.prefStub.keys.mockResolvedValue({ keys: ['bridge_config_floor_v1', 'vault_key'] });

    await clearStorage();

    expect(_g.__resetTest.prefStub.remove.mock.calls).toEqual([[{ key: 'vault_key' }]]);
  });

  it('survives the recovery page wipe in its desktop form', async () => {
    localStorage.setItem('miden_wallet_bridge_config_floor_v1', '{"testnet":4}');
    localStorage.setItem('miden_wallet_vault_key', 'v');

    await clearClientStorage();

    expect(Object.keys(localStorage)).toEqual(['miden_wallet_bridge_config_floor_v1']);
  });
});

// Each network's accepted document and its derivation are network configuration, as the floor is. The service worker
// has no scheduler, so a wipe that took them left its synchronous readers with no document after a create or import.
// Developer Settings' reset takes them with the override they may have been read through, and keeps the floors.
describe('the bridge config documents', () => {
  const DOCUMENTS = [
    'bridge_config_v1:testnet',
    'bridge_config_derived_v2:testnet',
    'bridge_config_v1:devnet',
    'bridge_config_derived_v2:devnet'
  ];
  const onExtension = () => {
    jest.mocked(isExtension).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({
      endpoint_overrides: { rpcUrl: 'https://rpc.custom' },
      ...Object.fromEntries(DOCUMENTS.map(key => [key, {}])),
      bridge_config_floor_v1: { testnet: 4 },
      explore_config_floor_v1: { testnet: 2 },
      vault_key: 'v'
    });
  };
  const inDesktopForm = () => {
    for (const key of [...DOCUMENTS, 'vault_key']) localStorage.setItem(`miden_wallet_${key}`, '{}');
  };
  const desktopKeys = () => Object.keys(localStorage).sort();

  it('survive the wallet-setup wipe on mobile, which removes the rest', async () => {
    jest.mocked(isMobile).mockReturnValue(true);
    _g.__resetTest.prefStub.keys.mockResolvedValue({ keys: [...DOCUMENTS, 'vault_key'] });

    await clearStorage();

    expect(_g.__resetTest.prefStub.remove.mock.calls).toEqual([[{ key: 'vault_key' }]]);
  });

  it('survive the wallet-setup wipe on desktop in their desktop form, which removes the rest', async () => {
    jest.mocked(isDesktop).mockReturnValue(true);
    inDesktopForm();

    await clearStorage();

    expect(desktopKeys()).toEqual([...DOCUMENTS.map(key => `miden_wallet_${key}`), desktopAlertsKey].sort());
  });

  it('survive the wallet-setup wipe on the extension, which removes the rest', async () => {
    onExtension();

    await clearStorage();

    expect(mockBrowserStorageRemove.mock.calls).toEqual([[['vault_key']]]);
  });

  it('go with the destructive reset that takes the endpoint override with it, which keeps the floors', async () => {
    onExtension();

    await resetStorageDestructive({ keepEndpointOverride: false });

    expect(mockBrowserStorageRemove.mock.calls).toEqual([[['endpoint_overrides', ...DOCUMENTS, 'vault_key']]]);
  });

  it('survive the destructive reset that keeps the endpoint override, which removes the rest', async () => {
    onExtension();

    await resetStorageDestructive();

    expect(mockBrowserStorageRemove.mock.calls).toEqual([[['vault_key']]]);
  });

  it('survive the recovery page wipe in their desktop form', async () => {
    inDesktopForm();

    await clearClientStorage();

    expect(desktopKeys()).toEqual(DOCUMENTS.map(key => `miden_wallet_${key}`).sort());
  });
});

describe('the Explore catalog version floor', () => {
  it('is one of the keys every wipe keeps', () => {
    expect(PRESERVED_STORAGE_KEYS).toContain('explore_config_floor_v1');
  });

  it('survives the wallet-setup wipe while the stored catalog goes', async () => {
    jest.mocked(isExtension).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({
      explore_config_floor_v1: { testnet: 2 },
      'explore_config_v1:testnet': { fetchedAt: 1, body: {} },
      vault_key: 'v'
    });

    await clearStorage();

    expect(mockBrowserStorageRemove.mock.calls).toEqual([[['explore_config_v1:testnet', 'vault_key']]]);
  });

  it('survives the recovery page wipe in its desktop form', async () => {
    localStorage.setItem('miden_wallet_explore_config_floor_v1', '{"testnet":2}');
    localStorage.setItem('miden_wallet_vault_key', 'v');

    await clearClientStorage();

    expect(Object.keys(localStorage)).toEqual(['miden_wallet_explore_config_floor_v1']);
  });

  it('starts remote profile cleanup for retired-only Alerts bindings on reset', async () => {
    mockAlertsHydrated = false;
    mockRetiredAlertsDevices = [{ id: 'retired-alerts-device' }];

    await expect(deleteRegisteredRemoteAlertsProfileBestEffort(600)).resolves.toBe(true);
    expect(mockAlertsHydrate).toHaveBeenCalledTimes(1);
    expect(mockDeleteRemoteProfile).toHaveBeenCalledWith(expect.anything(), { timeoutMs: 600 });
  });

  it('skips remote profile delete when profileRegistered is false and deletes once when registered', async () => {
    mockAlertsProfileRegistered = false;
    await resetStorageDestructive();
    expect(mockDeleteRemoteProfile).not.toHaveBeenCalled();

    mockAlertsHydrated = false;
    mockAlertsProfileRegistered = true;
    await resetStorageDestructive();
    expect(mockAlertsHydrate).toHaveBeenCalledTimes(1);
    expect(mockDeleteRemoteProfile).toHaveBeenCalledTimes(1);
    expect(mockDeleteRemoteProfile).toHaveBeenCalledWith(expect.anything(), { timeoutMs: 800 });
    expect(mockAlertsProfileRegistered).toBe(false);

    // Repeating resetStorageDestructive after cleanup does not re-issue remote delete
    await resetStorageDestructive();
    expect(mockDeleteRemoteProfile).toHaveBeenCalledTimes(1);

    // Custom timeoutMs forwarding + boolean return value
    mockAlertsProfileRegistered = true;
    await expect(deleteRegisteredRemoteAlertsProfileBestEffort(600)).resolves.toBe(true);
    expect(mockDeleteRemoteProfile).toHaveBeenLastCalledWith(expect.anything(), { timeoutMs: 600 });

    mockAlertsProfileRegistered = true;
    mockDeleteRemoteProfile.mockResolvedValueOnce(false);
    await expect(deleteRegisteredRemoteAlertsProfileBestEffort(600)).resolves.toBe(false);
    expect(mockAlertsProfileRegistered).toBe(true);
    expect(mockSetAlertsRemoteSyncState).not.toHaveBeenCalled();

    // Non-fatal catch returns boolean false
    mockAlertsHydrated = false;
    mockAlertsHydrate.mockRejectedValueOnce(new Error('hydrate err'));
    await expect(deleteRegisteredRemoteAlertsProfileBestEffort(600)).resolves.toBe(false);
  });

  it('leaves remote Alerts intact when preparing the reset fails', async () => {
    mockAlertsProfileRegistered = true;
    const failure = new Error('network choice could not be cleared');
    mockForgetDeveloperNetworkChoice.mockRejectedValueOnce(failure);

    await expect(resetStorageDestructive()).rejects.toBe(failure);

    expect(mockDeleteRemoteProfile).not.toHaveBeenCalled();
    expect(mockDbDelete).not.toHaveBeenCalled();
  });

  it('cleans up remote Alerts once before locking and wiping the wallet', async () => {
    mockAlertsProfileRegistered = true;
    const beforeWipe = jest.fn(async () => {
      expect(mockForgetDeveloperNetworkChoice).toHaveBeenCalledTimes(1);
      expect(mockDeleteRemoteProfile).toHaveBeenCalledTimes(1);
      expect(mockDbDelete).not.toHaveBeenCalled();
    });

    await resetStorageDestructive({ cleanupTimeoutMs: 600, beforeWipe });

    expect(beforeWipe).toHaveBeenCalledTimes(1);
    expect(mockDeleteRemoteProfile).toHaveBeenCalledWith(expect.anything(), { timeoutMs: 600 });
    expect(mockDbDelete).toHaveBeenCalledTimes(1);
  });
});

describe('the token list cache', () => {
  const TOKEN_LIST_KEYS = [
    'token_list_cache_v2:mainnet',
    'token_list_cache_v2:testnet',
    'token_list_cache_v2:devnet',
    'token_list_cache_v2:localnet'
  ];

  it('is preserved across wallet setup and reset wipes for every network', () => {
    for (const key of TOKEN_LIST_KEYS) {
      expect(PRESERVED_STORAGE_KEYS).toContain(key);
      expect(SETUP_WIPE_KEPT_KEYS).toContain(key);
    }
  });

  it('survives Guardian setup/recovery wipe on extension while removing wallet keys', async () => {
    jest.mocked(isExtension).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({
      'token_list_cache_v2:mainnet': { fetchedAt: 1, body: { tokens: [] } },
      'token_list_cache_v2:testnet': { fetchedAt: 1, body: { tokens: [] } },
      vault_key: 'v',
      accounts: []
    });

    await clearStorage(true, SETUP_WIPE_KEPT_KEYS);

    expect(mockBrowserStorageRemove.mock.calls).toEqual([[['vault_key', 'accounts']]]);
  });

  it('survives the mobile wipe while removing wallet keys', async () => {
    jest.mocked(isMobile).mockReturnValue(true);
    _g.__resetTest.prefStub.keys.mockResolvedValue({ keys: ['token_list_cache_v2:mainnet', 'vault_key'] });

    await clearStorage(true, SETUP_WIPE_KEPT_KEYS);

    expect(_g.__resetTest.prefStub.remove.mock.calls).toEqual([[{ key: 'vault_key' }]]);
  });

  it('survives desktop setup, destructive reset, and recovery wipes in its desktop form', async () => {
    jest.mocked(isDesktop).mockReturnValue(true);
    localStorage.setItem('miden_wallet_token_list_cache_v2:mainnet', '{"fetchedAt":1,"body":{"tokens":[]}}');
    localStorage.setItem('miden_wallet_vault_key', 'v');

    await clearStorage(true, SETUP_WIPE_KEPT_KEYS);
    expect(localStorage.getItem('miden_wallet_token_list_cache_v2:mainnet')).toBe(
      '{"fetchedAt":1,"body":{"tokens":[]}}'
    );
    expect(localStorage.getItem('miden_wallet_vault_key')).toBeNull();

    localStorage.setItem('miden_wallet_vault_key', 'v');
    await clearClientStorage();
    expect(localStorage.getItem('miden_wallet_token_list_cache_v2:mainnet')).toBe(
      '{"fetchedAt":1,"body":{"tokens":[]}}'
    );
    expect(localStorage.getItem('miden_wallet_vault_key')).toBeNull();

    localStorage.setItem('ui_cache', 'stale');
    await clearClientStorageAfterRestore();
    expect(localStorage.getItem('miden_wallet_token_list_cache_v2:mainnet')).toBe(
      '{"fetchedAt":1,"body":{"tokens":[]}}'
    );
    expect(localStorage.getItem('ui_cache')).toBeNull();
  });

  it('survives destructive resets with and without keeping the endpoint override', async () => {
    jest.mocked(isExtension).mockReturnValue(true);
    mockBrowserStorageGet.mockResolvedValue({
      endpoint_overrides: { rpcUrl: 'https://rpc.custom' },
      'token_list_cache_v2:mainnet': { fetchedAt: 1, body: { tokens: [] } },
      'bridge_config_v1:mainnet': {},
      vault_key: 'v'
    });

    await resetStorageDestructive();
    expect(mockBrowserStorageRemove.mock.calls).toEqual([[['vault_key']]]);

    mockBrowserStorageRemove.mockClear();
    await resetStorageDestructive({ keepEndpointOverride: false });
    expect(mockBrowserStorageRemove.mock.calls).toEqual([
      [['endpoint_overrides', 'bridge_config_v1:mainnet', 'vault_key']]
    ]);
  });
});

it('clears swap payback priority queues across wallet reset entry points', async () => {
  await clearStorage();
  await resetStorageDestructive();
  await clearClientStorage();
  await clearClientStorageAfterRestore();
  expect(mockClearRecoveredPaybackPriorityQueue).toHaveBeenCalledTimes(4);
  expect(mockClearSwapNoteVerifyPriorityQueue).toHaveBeenCalledTimes(4);
});
