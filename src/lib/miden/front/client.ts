import { useCallback, useMemo } from 'react';

import { AllowedPrivateData, PrivateDataPermission } from '@miden-sdk/miden-wallet-adapter-base';
import constate from 'constate';

import { createIntercomClient, IIntercomClient, type IntercomRequestOptions } from 'lib/intercom/client';
import {
  GuardianSignatureSchemeStatus,
  GuardianSyncStatus,
  ImportedAccountBackup,
  RelaySignRequest,
  SignEvmOperation,
  WalletAccount,
  WalletMessageType,
  WalletRequest,
  WalletResponse,
  WalletSettings,
  WalletStatus
} from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { WalletType } from 'screens/onboarding/types';

import { useStorage } from './storage';
import { WALLET_STORAGE_FAILURE_KEY } from '../storage-health';
import { MidenState } from '../types';

let intercom: IIntercomClient | null;
function getIntercom() {
  if (!intercom) {
    intercom = createIntercomClient();
  }
  return intercom;
}

/**
 * MidenContextProvider and useMidenContext
 *
 * These are now implemented using Zustand for state management.
 * The Zustand store handles:
 * - State synchronization with the backend via intercom
 * - Optimistic updates for mutations
 * - Unified caching for wallet state
 *
 * The constate wrapper is kept for backward compatibility with existing consumers.
 */
export const [MidenContextProvider, useMidenContext] = constate(() => {
  // Get state from Zustand store
  const status = useWalletStore(s => s.status);
  const isInitialized = useWalletStore(s => s.isInitialized);
  const accounts = useWalletStore(s => s.accounts);
  const currentAccount = useWalletStore(s => s.currentAccount);
  const networks = useWalletStore(s => s.networks);
  const settings = useWalletStore(s => s.settings);
  const ownMnemonic = useWalletStore(s => s.ownMnemonic);
  const confirmation = useWalletStore(s => s.confirmation);
  const [storedStorageFailure] = useStorage<unknown>(WALLET_STORAGE_FAILURE_KEY, null);
  const hasStoredStorageFailure = storedStorageFailure !== null && storedStorageFailure !== undefined;
  const validStoredStorageFailure =
    typeof storedStorageFailure === 'string' && storedStorageFailure.length > 0 ? storedStorageFailure : undefined;
  const backendStorageUnavailable = useWalletStore(s => s.storageUnavailable);
  const backendStorageFailure = useWalletStore(s => s.storageFailure);
  const rebuildWalletStorage = useCallback(async () => {
    const response = await request({ type: WalletMessageType.RebuildWalletStorageRequest });
    assertResponse(response.type === WalletMessageType.RebuildWalletStorageResponse);
    return response.result;
  }, []);

  // Get actions from Zustand store
  const storeRegisterWallet = useWalletStore(s => s.registerWallet);
  const storeRegisterWalletFromHotKey = useWalletStore(s => s.registerWalletFromHotKey);
  const storeImportWalletFromClient = useWalletStore(s => s.importWalletFromClient);
  const storeUnlock = useWalletStore(s => s.unlock);
  const platformUnlock = useWalletStore(s => s.platformUnlock);
  const storeCreateAccount = useWalletStore(s => s.createAccount);
  const storeUpdateCurrentAccount = useWalletStore(s => s.updateCurrentAccount);
  const storeEditAccountName = useWalletStore(s => s.editAccountName);
  const removeSeedPhrase = useWalletStore(s => s.removeSeedPhrase);
  const provideRecoverySeed = useWalletStore(s => s.provideRecoverySeed);
  // Encrypted backup (wallet-api): the backend holds the keys, these name the event.
  const refreshBackup = useWalletStore(s => s.refreshBackup);
  const deleteBackup = useWalletStore(s => s.deleteBackup);
  const storeRevealMnemonic = useWalletStore(s => s.revealMnemonic);
  const storeExportWalletBackupMaterial = useWalletStore(s => s.exportWalletBackupMaterial);
  const storeRevealPrivateKey = useWalletStore(s => s.revealPrivateKey);
  const storeExportAccountFile = useWalletStore(s => s.exportAccountFile);
  const storeRevealHotKey = useWalletStore(s => s.revealHotKey);
  const storeSetGuardianOperatorCommitment = useWalletStore(s => s.setGuardianOperatorCommitment);
  const storeSetGuardianSyncStatus = useWalletStore(s => s.setGuardianSyncStatus);
  const storeCheckGuardianDrift = useWalletStore(s => s.checkGuardianDrift);
  const storeApplyUserGuardianEndpoint = useWalletStore(s => s.applyUserGuardianEndpoint);
  const storeStartGuardianRecovery = useWalletStore(s => s.startGuardianRecovery);
  const storeImportAccount = useWalletStore(s => s.importAccount);
  const storeUpdateSettings = useWalletStore(s => s.updateSettings);
  const storeSignTransaction = useWalletStore(s => s.signTransaction);
  const storeSignEvm = useWalletStore(s => s.signEvm);
  const storeSignRelay = useWalletStore(s => s.signRelay);
  const storeGetAuthSecretKey = useWalletStore(s => s.getAuthSecretKey);
  const storeGetDAppPayload = useWalletStore(s => s.getDAppPayload);
  const storeSimulateCustomTransaction = useWalletStore(s => s.simulateCustomTransaction);
  const estimateUsdcxBurnFee = useWalletStore(s => s.estimateUsdcxBurnFee);
  const storeConfirmDAppPermission = useWalletStore(s => s.confirmDAppPermission);
  const storeConfirmDAppSign = useWalletStore(s => s.confirmDAppSign);
  const storeConfirmDAppPrivateNotes = useWalletStore(s => s.confirmDAppPrivateNotes);
  const storeConfirmDAppAssets = useWalletStore(s => s.confirmDAppAssets);
  const storeConfirmDAppImportPrivateNote = useWalletStore(s => s.confirmDAppImportPrivateNote);
  const storeConfirmDAppConsumableNotes = useWalletStore(s => s.confirmDAppConsumableNotes);
  const storeConfirmDAppUnlock = useWalletStore(s => s.confirmDAppUnlock);
  const storeConfirmDAppTransaction = useWalletStore(s => s.confirmDAppTransaction);
  const storeGetAllDAppSessions = useWalletStore(s => s.getAllDAppSessions);
  const storeRemoveDAppSession = useWalletStore(s => s.removeDAppSession);
  const storeResetConfirmation = useWalletStore(s => s.resetConfirmation);

  // Build the state object for backward compatibility
  const state: MidenState = useMemo(
    () => ({
      status,
      accounts,
      currentAccount,
      networks,
      settings,
      ownMnemonic
    }),
    [status, accounts, currentAccount, networks, settings, ownMnemonic]
  );

  // Derive convenience booleans
  const idle = status === WalletStatus.Idle;
  const locked = status === WalletStatus.Locked;
  const ready = status === WalletStatus.Ready;

  // Create a copy of networks for backward compatibility
  const defaultNetworks = networks;
  const networksCopy = useMemo(() => [...networks], [networks]);

  // Wrap store actions in useCallback for stable references
  const registerWallet = useCallback(
    async (
      walletType: WalletType,
      password: string | undefined,
      mnemonic: string,
      ownMnemonic: boolean,
      guardianEndpoint?: string,
      accessCode?: string
    ) => {
      await storeRegisterWallet(walletType, password, mnemonic, ownMnemonic, guardianEndpoint, accessCode);
    },
    [storeRegisterWallet]
  );

  const registerWalletFromHotKey = useCallback(
    async (password: string | undefined, keyPairPayload: string, guardianEndpoint?: string) => {
      await storeRegisterWalletFromHotKey(password, keyPairPayload, guardianEndpoint);
    },
    [storeRegisterWalletFromHotKey]
  );

  const importWalletFromClient = useCallback(
    async (
      password: string | undefined,
      mnemonic: string,
      walletAccounts: WalletAccount[],
      importedAccounts: ImportedAccountBackup[]
    ) => {
      await storeImportWalletFromClient(password, mnemonic, walletAccounts, importedAccounts);
    },
    [storeImportWalletFromClient]
  );

  const unlock = useCallback(
    async (password?: string) => {
      await storeUnlock(password);
    },
    [storeUnlock]
  );

  const createAccount = useCallback(
    async (walletType: WalletType, name?: string) => {
      return storeCreateAccount(walletType, name);
    },
    [storeCreateAccount]
  );

  const updateCurrentAccount = useCallback(
    async (accountPublicKey: string) => {
      await storeUpdateCurrentAccount(accountPublicKey);
    },
    [storeUpdateCurrentAccount]
  );

  const editAccountName = useCallback(
    async (accountPublicKey: string, name: string) => {
      await storeEditAccountName(accountPublicKey, name);
    },
    [storeEditAccountName]
  );

  const revealMnemonic = useCallback(
    async (password?: string) => {
      return storeRevealMnemonic(password);
    },
    [storeRevealMnemonic]
  );

  const exportWalletBackupMaterial = useCallback(
    async (password?: string) => storeExportWalletBackupMaterial(password),
    [storeExportWalletBackupMaterial]
  );

  const revealPrivateKey = useCallback(
    async (accountPublicKey: string, password?: string) => {
      return storeRevealPrivateKey(accountPublicKey, password);
    },
    [storeRevealPrivateKey]
  );

  const exportAccountFile = useCallback(
    async (accountPublicKey: string, password?: string) => {
      return storeExportAccountFile(accountPublicKey, password);
    },
    [storeExportAccountFile]
  );

  const revealHotKey = useCallback(
    async (accountPublicKey: string, password?: string) => {
      return storeRevealHotKey(accountPublicKey, password);
    },
    [storeRevealHotKey]
  );

  const importAccount = useCallback(
    async (privateKey: string, name?: string) => {
      return storeImportAccount(privateKey, name);
    },
    [storeImportAccount]
  );

  const setGuardianOperatorCommitment = useCallback(
    async (accountPublicKey: string, guardianOperatorCommitment: string) => {
      await storeSetGuardianOperatorCommitment(accountPublicKey, guardianOperatorCommitment);
    },
    [storeSetGuardianOperatorCommitment]
  );

  const setGuardianSyncStatus = useCallback(
    async (accountPublicKey: string, guardianSyncStatus: GuardianSyncStatus) => {
      await storeSetGuardianSyncStatus(accountPublicKey, guardianSyncStatus);
    },
    [storeSetGuardianSyncStatus]
  );

  const checkGuardianDrift = useCallback(
    async (accountPublicKey: string) => {
      return storeCheckGuardianDrift(accountPublicKey);
    },
    [storeCheckGuardianDrift]
  );

  const applyUserGuardianEndpoint = useCallback(
    async (accountPublicKey: string, guardianEndpoint: string) => {
      return storeApplyUserGuardianEndpoint(accountPublicKey, guardianEndpoint);
    },
    [storeApplyUserGuardianEndpoint]
  );

  const startGuardianRecovery = useCallback(
    async (accountPublicKey: string) => {
      return storeStartGuardianRecovery(accountPublicKey);
    },
    [storeStartGuardianRecovery]
  );

  const updateSettings = useCallback(
    async (newSettings: Partial<WalletSettings>) => {
      await storeUpdateSettings(newSettings);
    },
    [storeUpdateSettings]
  );

  const signTransaction = useCallback(
    async (publicKey: string, signingInputs: string, beforeSign?: () => void) => {
      if (beforeSign) return storeSignTransaction(publicKey, signingInputs, beforeSign);
      return storeSignTransaction(publicKey, signingInputs);
    },
    [storeSignTransaction]
  );

  const signEvm = useCallback(
    async (accountPublicKey: string, operation: SignEvmOperation) => {
      return storeSignEvm(accountPublicKey, operation);
    },
    [storeSignEvm]
  );

  const signRelay = useCallback(
    async (accountPublicKey: string, request: RelaySignRequest) => {
      return storeSignRelay(accountPublicKey, request);
    },
    [storeSignRelay]
  );

  const getAuthSecretKey = useCallback(
    async (key: string) => {
      return storeGetAuthSecretKey(key);
    },
    [storeGetAuthSecretKey]
  );

  const getDAppPayload = useCallback(
    async (id: string) => {
      return storeGetDAppPayload(id);
    },
    [storeGetDAppPayload]
  );

  const simulateCustomTransaction = useCallback(
    async (id: string) => {
      return storeSimulateCustomTransaction(id);
    },
    [storeSimulateCustomTransaction]
  );

  const confirmDAppPermission = useCallback(
    async (
      id: string,
      confirmed: boolean,
      accountId: string,
      privateDataPermission: PrivateDataPermission,
      allowedPrivateData: AllowedPrivateData
    ) => {
      await storeConfirmDAppPermission(id, confirmed, accountId, privateDataPermission, allowedPrivateData);
    },
    [storeConfirmDAppPermission]
  );

  const confirmDAppSign = useCallback(
    async (id: string, confirmed: boolean) => {
      await storeConfirmDAppSign(id, confirmed);
    },
    [storeConfirmDAppSign]
  );

  const confirmDAppPrivateNotes = useCallback(
    async (id: string, confirmed: boolean) => {
      await storeConfirmDAppPrivateNotes(id, confirmed);
    },
    [storeConfirmDAppPrivateNotes]
  );

  const confirmDAppAssets = useCallback(
    async (id: string, confirmed: boolean) => {
      await storeConfirmDAppAssets(id, confirmed);
    },
    [storeConfirmDAppAssets]
  );

  const confirmDAppImportPrivateNote = useCallback(
    async (id: string, confirmed: boolean) => {
      await storeConfirmDAppImportPrivateNote(id, confirmed);
    },
    [storeConfirmDAppImportPrivateNote]
  );

  const confirmDAppConsumableNotes = useCallback(
    async (id: string, confirmed: boolean) => {
      await storeConfirmDAppConsumableNotes(id, confirmed);
    },
    [storeConfirmDAppConsumableNotes]
  );

  const confirmDAppUnlock = useCallback(
    async (id: string) => {
      await storeConfirmDAppUnlock(id);
    },
    [storeConfirmDAppUnlock]
  );

  const confirmDAppTransaction = useCallback(
    async (id: string, confirmed: boolean, delegate: boolean, spendingLimitAuthenticated?: true) => {
      await storeConfirmDAppTransaction(id, confirmed, delegate, spendingLimitAuthenticated);
    },
    [storeConfirmDAppTransaction]
  );

  const getAllDAppSessions = useCallback(async () => {
    return storeGetAllDAppSessions();
  }, [storeGetAllDAppSessions]);

  const removeDAppSession = useCallback(
    async (origin: string) => {
      await storeRemoveDAppSession(origin);
    },
    [storeRemoveDAppSession]
  );

  const resetConfirmation = useCallback(() => {
    storeResetConfirmation();
  }, [storeResetConfirmation]);

  // Stub implementations for unimplemented actions. Parameters are
  // prefixed with `_` so TypeScript's noUnusedParameters allows them
  // to stay as part of the public stub signatures; implementations
  // will wire them up when the features land.
  const decryptCiphertexts = useCallback(async (_accPublicKey: string, _ciphertexts: string[]) => {}, []);
  const revealViewKey = useCallback(async (_accountPublicKey: string, _password: string) => {}, []);
  const removeAccount = useCallback(async (_accountPublicKey: string, _password: string) => {}, []);
  const importWatchOnlyAccount = useCallback(async (_viewKey: string) => {}, []);
  const importMnemonicAccount = useCallback(
    async (_mnemonic: string, _password?: string, _derivationPath?: string) => {},
    []
  );
  const confirmDAppDecrypt = useCallback(async (_id: string, _confirmed: boolean) => {}, []);
  const confirmDAppBulkTransactions = useCallback(
    async (_id: string, _confirmed: boolean, _delegate: boolean) => {},
    []
  );
  const confirmDAppDeploy = useCallback(async (_id: string, _confirmed: boolean, _delegate: boolean) => {}, []);
  const getOwnedRecords = useCallback(async (_accPublicKey: string) => {}, []);

  return {
    state,
    // Aliases
    status,
    defaultNetworks,
    networks: networksCopy,
    accounts,
    settings,
    currentAccount,
    ownMnemonic,
    idle,
    locked,
    ready,
    hydrated: isInitialized,
    storageUnavailable: Boolean(hasStoredStorageFailure || backendStorageUnavailable),
    storageFailure: backendStorageFailure || validStoredStorageFailure,
    rebuildWalletStorage,

    // Misc
    confirmation,
    resetConfirmation,

    // Actions
    registerWallet,
    registerWalletFromHotKey,
    unlock,
    platformUnlock,

    createAccount,
    updateCurrentAccount,
    revealViewKey,
    revealPrivateKey,
    exportAccountFile,
    revealHotKey,
    setGuardianOperatorCommitment,
    setGuardianSyncStatus,
    checkGuardianDrift,
    applyUserGuardianEndpoint,
    startGuardianRecovery,
    revealMnemonic,
    exportWalletBackupMaterial,
    removeSeedPhrase,
    provideRecoverySeed,
    refreshBackup,
    deleteBackup,
    removeAccount,
    editAccountName,
    importAccount,
    importWatchOnlyAccount,
    importMnemonicAccount,
    updateSettings,
    signTransaction,
    signEvm,
    signRelay,
    getAuthSecretKey,
    getDAppPayload,
    simulateCustomTransaction,
    estimateUsdcxBurnFee,
    confirmDAppPermission,
    confirmDAppSign,
    confirmDAppDecrypt,
    confirmDAppPrivateNotes,
    confirmDAppAssets,
    confirmDAppImportPrivateNote,
    confirmDAppConsumableNotes,
    confirmDAppUnlock,
    confirmDAppTransaction,
    confirmDAppBulkTransactions,
    confirmDAppDeploy,
    getAllDAppSessions,
    removeDAppSession,
    decryptCiphertexts,
    getOwnedRecords,
    importWalletFromClient
  };
});

export type MidenContext = ReturnType<typeof useMidenContext>;

export async function getGuardianSignatureSchemeStatus(
  accountPublicKey: string
): Promise<GuardianSignatureSchemeStatus> {
  const response = await request({ type: WalletMessageType.GuardianSignatureSchemeStatusRequest, accountPublicKey });
  assertResponse(response.type === WalletMessageType.GuardianSignatureSchemeStatusResponse);
  return response.status;
}

export async function switchGuardianSignatureScheme(accountPublicKey: string, reviewToken: string): Promise<string> {
  const response = await request({
    type: WalletMessageType.SwitchGuardianSignatureSchemeRequest,
    accountPublicKey,
    reviewToken
  });
  assertResponse(response.type === WalletMessageType.SwitchGuardianSignatureSchemeResponse);
  return response.transactionId;
}

export async function request<T extends WalletRequest>(req: T, options?: IntercomRequestOptions) {
  const res = await getIntercom().request(req, options);
  assertResponse('type' in res);
  return res as WalletResponse;
}

export function assertResponse(condition: any): asserts condition {
  /* c8 ignore next 3 -- defensive assertion, never false in mocked intercom */
  if (!condition) {
    throw new Error('Invalid response received.');
  }
}
