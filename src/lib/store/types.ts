import { AllowedPrivateData, PrivateDataPermission } from '@miden-sdk/miden-wallet-adapter-base';

import type { TxAssetView } from 'app/confirm/decode';
import type { NoteFlow } from 'app/confirm/note-flow';
import type { AuthPurpose } from 'lib/auth/auth-purpose';
import type { StrictAuthenticationProtectors } from 'lib/auth/strict-action-authentication';
import { ExchangeRateRecord, FiatCurrencyOption } from 'lib/fiat-currency';
import type { IConsumedAssetTotal, IShieldBurner, ShieldBurnerMode } from 'lib/miden/db/types';
import { TokenBalanceData } from 'lib/miden/front/balance';
import { AssetMetadata } from 'lib/miden/metadata';
import type { TokenMetadataOverride, TokenMetadataOverrides } from 'lib/miden/metadata/overrides';
import type { PerpsBurnerMetadata } from 'lib/miden/perps-key/derive';
import type { HyperliquidUserActionPayload } from 'lib/miden/perps-key/hyperliquid-digest';
import type { PredictionsBurnerMetadata } from 'lib/miden/predictions-key/derive';
import type {
  SpendingLimitAssessment,
  SpendingLimitConfiguration,
  SpendingLimitDraft
} from 'lib/miden/spending-limits/types';
import { MidenDAppSessions, MidenNetwork, MidenState } from 'lib/miden/types';
import type { PlatformAuthCredential, PlatformUnlockCommand, PlatformUnlockResult } from 'lib/platform-auth/types';
import { type TokenPrices } from 'lib/prices/binance';
import {
  ApplyUserEndpointOutcome,
  BackupRefreshOutcome,
  BackupRefreshReason,
  BorrowEpochClaim,
  GuardianSyncStatus,
  ImportedAccountBackup,
  GuardianRecoveryAction,
  PerpsDiscoveredBurnerInput,
  PerpsEnsureAgentResult,
  PerpsSignL1ActionResult,
  PerpsSignUserActionResult,
  PredictionsDiscoveredBurnerInput,
  PredictionsEnsureAgentResult,
  PredictionsSignL1ActionResult,
  PredictionsSignUserActionResult,
  RecoveryPreparation,
  SerializedConsumableNote,
  SignEvmOperation,
  RelaySignRequest,
  RelaySignResult,
  SeedPhraseStatus,
  ShieldBurnerPatch,
  ShieldSignedMessageResult,
  ShieldTransitRingStatus,
  UsdcxBurnFeeEstimate,
  WalletAccount,
  WalletBackupMaterial,
  WalletSettings,
  WalletStatus
} from 'lib/shared/types';
import type { ShieldPendingConfirmView, ShieldTabStateSnapshot } from 'lib/shield/bridge-types';
import { WalletType } from 'screens/onboarding/types';

/**
 * Core wallet state (synced from backend)
 */
export interface WalletSlice {
  storageUnavailable?: boolean;
  /** Authoritative storage-failure id from the backend, including a volatile id whose disk write failed. */
  storageFailure?: string;
  seedPhraseStatus?: SeedPhraseStatus;
  status: WalletStatus;
  unlockId?: string;
  accounts: WalletAccount[];
  currentAccount: WalletAccount | null;
  networks: MidenNetwork[];
  settings: WalletSettings | null;
  ownMnemonic: boolean | null;
}

/**
 * Balance state (cached from IndexedDB via fetchBalances)
 */
export interface BalancesSlice {
  balances: Record<string, TokenBalanceData[]>;
  balancesLoading: Record<string, boolean>;
  balanceReadFailed: Record<string, boolean>;
  balanceRefreshFailed: Record<string, boolean>;
  balanceReadInFlight: Record<string, boolean>;
  balancesLastFetched: Record<string, number>;
  /**
   * The display faucet id each account's last landed read built its MIDEN row for. No override
   * rewrites that row: the reader built it as the native token's, not from that faucet's record.
   */
  balancesDisplayFaucetId: Record<string, string>;
}

/**
 * Assets metadata (previously TokensMetadataProvider)
 */
export interface AssetsSlice {
  /** The metadata each screen shows: the faucet's values with the user's override applied. */
  assetsMetadata: Record<string, AssetMetadata>;
  /** The display values the user set, by faucet id. Loaded from storage by `TokensMetadataProvider`. */
  tokenMetadataOverrides: TokenMetadataOverrides;
}

/**
 * UI state (network selection, etc.)
 */
export interface UISlice {
  selectedNetworkId: string | null;
  confirmation: { id: string; error?: any } | null;
}

/**
 * Fiat currency state (previously FiatCurrencyProvider)
 */
export interface FiatCurrencySlice {
  selectedFiatCurrency: FiatCurrencyOption | null;
  fiatRates: ExchangeRateRecord | null;
  fiatRatesLoading: boolean;
  tokenPrices: TokenPrices;
  tokenPricesStatus?: 'loading' | 'ready' | 'error';
}

/**
 * Sync state
 */
export interface SyncSlice {
  isInitialized: boolean;
  isSyncing: boolean;
  lastSyncedAt: number | null;
  /** True after the first chain sync completes (used for initial loading indicator) */
  hasCompletedInitialSync: boolean;
}

/**
 * Transaction and dApp browser UI state
 */
export interface TransactionUiSlice {
  /**
   * Whether the dApp browser is open (mobile only).
   *
   * Backwards-compat boolean — kept in lockstep with `activeDappSessionId`.
   * Existing consumers like `native-notifications.ts` continue to read this.
   * New code should prefer `activeDappSessionId` (a string id is friendlier
   * for the multi-instance world that lands in PR-4).
   */
  isDappBrowserOpen: boolean;
  /**
   * The id of the dApp session currently in the foreground, or null when the
   * launcher is showing. Single-session in PR-1; PR-3 adds a parked-session
   * list; PR-4 generalizes to a per-instance map.
   */
  activeDappSessionId: string | null;
  /**
   * On-chain hash of the most recently completed transaction initiated in
   * this session, used to render a "View on Midenscan" action in the
   * transaction-complete modal. Cleared when the modal opens for a new tx
   * or closes, so a stale hash never leaks across sends.
   */
  lastCompletedTxHash: string | null;
  /** Whether the transaction progress modal is open */
  isTransactionModalOpen: boolean;
  /** Whether the user explicitly dismissed the modal (prevents auto-reopen until transactions complete) */
  isTransactionModalDismissedByUser: boolean;
}

/**
 * Note toast state (mobile only)
 */
export interface NoteToastSlice {
  /** Set of note IDs that have been seen (to detect new notes) */
  seenNoteIds: Set<string>;
  /** Whether the note received toast is visible */
  isNoteToastVisible: boolean;
  /** Timestamp when the toast was shown (used as key to reset timer) */
  noteToastShownAt: number | null;
}

/** A refresh after an acknowledged create-account or seed removal. */
export type PostActionRefreshOutcome = 'synced' | 'pending';

/**
 * Actions for wallet mutations
 */
export interface WalletActions {
  // Sync action
  syncFromBackend: (state: MidenState) => void;

  // Auth actions
  registerWallet: (
    walletType: WalletType,
    password: string | undefined,
    mnemonic: string,
    ownMnemonic: boolean,
    guardianEndpoint?: string,
    accessCode?: string
  ) => Promise<void>;
  registerWalletFromHotKey: (
    password: string | undefined,
    keyPairPayload: string,
    guardianEndpoint?: string
  ) => Promise<void>;
  importWalletFromClient: (
    password: string | undefined,
    mnemonic: string,
    walletAccounts: WalletAccount[],
    importedAccounts: ImportedAccountBackup[]
  ) => Promise<void>;
  unlock: (password?: string) => Promise<void>;
  platformUnlock: (command: PlatformUnlockCommand) => Promise<PlatformUnlockResult>;

  // Account actions
  createAccount: (walletType: WalletType, name?: string) => Promise<PostActionRefreshOutcome>;
  updateCurrentAccount: (accountPublicKey: string) => Promise<void>;
  editAccountName: (accountPublicKey: string, name: string) => Promise<void>;
  removeSeedPhrase: (password?: string) => Promise<PostActionRefreshOutcome>;
  provideRecoverySeed: (transactionId: string, mnemonic: string, action: GuardianRecoveryAction) => Promise<void>;
  prepareRecoveryTransaction: (transactionId: string) => Promise<RecoveryPreparation>;
  releaseRecoveryAuthorization: (transactionId: string) => Promise<void>;
  revealMnemonic: (password?: string) => Promise<string>;
  exportWalletBackupMaterial: (password?: string) => Promise<WalletBackupMaterial>;
  revealPrivateKey: (accountPublicKey: string, password?: string) => Promise<string>;
  exportAccountFile: (accountPublicKey: string, password?: string) => Promise<Uint8Array>;
  revealHotKey: (accountPublicKey: string, password?: string) => Promise<string>;
  importAccount: (privateKey: string, name?: string) => Promise<string>;

  // Settings actions
  updateSettings: (newSettings: Partial<WalletSettings>) => Promise<void>;
  readSpendingLimit: (accountId: string) => Promise<SpendingLimitConfiguration | undefined>;
  saveSpendingLimit: (
    draft: SpendingLimitDraft,
    observedRevision: string | undefined,
    strictlyAuthenticated: boolean
  ) => Promise<SpendingLimitConfiguration | undefined>;
  assessSpendingLimit: (
    accountId: string,
    spends: readonly IConsumedAssetTotal[]
  ) => Promise<SpendingLimitAssessment | undefined>;
  getStrictAuthenticationProtectors: () => Promise<StrictAuthenticationProtectors>;
  verifyStrictActionAuthentication: (credential: string | undefined, purpose: AuthPurpose) => Promise<void>;

  // Signing actions
  signTransaction: (publicKey: string, signingInputs: string, beforeSign?: () => void) => Promise<Uint8Array>;
  signWord: (publicKey: string, wordHex: string, transactionId?: string, rotationProposal?: true) => Promise<string>;
  signEvm: (accountPublicKey: string, operation: SignEvmOperation) => Promise<`0x${string}`>;
  /** Signs with the account's relay key; the backend builds what it signs (`lib/miden/relay-key/sign-rules.ts`). */
  signRelay: (accountPublicKey: string, request: RelaySignRequest) => Promise<RelaySignResult>;
  /** The EVM address of one Borrow loan (`lib/miden/borrow-key/derive.ts`). Rejects for an account with no EVM key. */
  getBorrowLoanAddress: (accountPublicKey: string, loanIndex: number) => Promise<`0x${string}`>;
  /**
   * Signs with the key of one Borrow loan, only the calls that a loan needs (`lib/miden/borrow-key/sign-rules.ts`). A
   * batch with an Epoch deposit also needs its `epochClaim`.
   */
  signBorrowLoan: (
    accountPublicKey: string,
    loanIndex: number,
    request: RelaySignRequest,
    epochClaim?: BorrowEpochClaim
  ) => Promise<RelaySignResult>;
  perpsListBurners: (accountPublicKey: string) => Promise<PerpsBurnerMetadata[]>;
  perpsCreateBurner: (accountPublicKey: string, alias?: string) => Promise<PerpsBurnerMetadata>;
  perpsRenameBurner: (accountPublicKey: string, burnerIndex: number, alias: string) => Promise<PerpsBurnerMetadata[]>;
  perpsRestoreBurners: (
    accountPublicKey: string,
    discovered: PerpsDiscoveredBurnerInput[]
  ) => Promise<PerpsBurnerMetadata[]>;
  perpsPreviewBurnerAddresses: (
    accountPublicKey: string,
    startIndex: number,
    count: number
  ) => Promise<Array<{ index: number; address: `0x${string}` }>>;
  perpsEnsureAgent: (
    accountPublicKey: string,
    burnerIndex: number,
    opts?: { forceRotate?: boolean }
  ) => Promise<PerpsEnsureAgentResult>;
  perpsMarkAgentApproved: (accountPublicKey: string, burnerIndex: number, agentAddress: `0x${string}`) => Promise<void>;
  perpsSignL1Action: (
    accountPublicKey: string,
    burnerIndex: number,
    action: Record<string, unknown>,
    opts?: { vaultAddress?: `0x${string}`; expiresAfter?: number }
  ) => Promise<PerpsSignL1ActionResult>;
  perpsSignUserAction: (
    accountPublicKey: string,
    burnerIndex: number,
    action: HyperliquidUserActionPayload,
    opts?: { credential?: string; platformCredential?: PlatformAuthCredential; authPurpose?: AuthPurpose }
  ) => Promise<PerpsSignUserActionResult>;
  perpsSignBurnerEvmOp: (
    accountPublicKey: string,
    burnerIndex: number,
    request: RelaySignRequest
  ) => Promise<RelaySignResult>;
  predictionsListBurners: (accountPublicKey: string) => Promise<PredictionsBurnerMetadata[]>;
  predictionsCreateBurner: (accountPublicKey: string, alias?: string) => Promise<PredictionsBurnerMetadata>;
  predictionsRenameBurner: (
    accountPublicKey: string,
    burnerIndex: number,
    alias: string
  ) => Promise<PredictionsBurnerMetadata[]>;
  predictionsRestoreBurners: (
    accountPublicKey: string,
    discovered: PredictionsDiscoveredBurnerInput[]
  ) => Promise<PredictionsBurnerMetadata[]>;
  predictionsPreviewBurnerAddresses: (
    accountPublicKey: string,
    startIndex: number,
    count: number
  ) => Promise<Array<{ index: number; address: `0x${string}` }>>;
  predictionsEnsureAgent: (
    accountPublicKey: string,
    burnerIndex: number,
    opts?: { forceRotate?: boolean }
  ) => Promise<PredictionsEnsureAgentResult>;
  predictionsMarkAgentApproved: (
    accountPublicKey: string,
    burnerIndex: number,
    agentAddress: `0x${string}`
  ) => Promise<void>;
  predictionsSignL1Action: (
    accountPublicKey: string,
    burnerIndex: number,
    action: Record<string, unknown>,
    opts?: { vaultAddress?: `0x${string}`; expiresAfter?: number }
  ) => Promise<PredictionsSignL1ActionResult>;
  predictionsSignUserAction: (
    accountPublicKey: string,
    burnerIndex: number,
    action: HyperliquidUserActionPayload,
    opts?: { credential?: string; platformCredential?: PlatformAuthCredential }
  ) => Promise<PredictionsSignUserActionResult>;
  predictionsSignBurnerEvmOp: (
    accountPublicKey: string,
    burnerIndex: number,
    request: RelaySignRequest
  ) => Promise<RelaySignResult>;
  shieldGetOrCreateBurner: (
    accountPublicKey: string,
    origin: string,
    chainId: number,
    mode?: ShieldBurnerMode
  ) => Promise<IShieldBurner>;
  shieldRotateBurner: (accountPublicKey: string, origin: string, chainId: number) => Promise<IShieldBurner>;
  shieldRetireBurner: (accountPublicKey: string, origin: string) => Promise<IShieldBurner>;
  shieldListBurners: (accountPublicKey: string, includeRetired?: boolean) => Promise<IShieldBurner[]>;
  shieldUpdateBurner: (accountPublicKey: string, origin: string, patch: ShieldBurnerPatch) => Promise<IShieldBurner>;
  shieldPreviewAddresses: (
    accountPublicKey: string,
    startSiteIndex: number,
    siteCount: number,
    epochsPerSite: number,
    startEpoch?: number
  ) => Promise<Array<{ siteIndex: number; epoch: number; address: `0x${string}` }>>;
  shieldSignEvmOp: (
    accountPublicKey: string,
    origin: string,
    chainId: number,
    request: RelaySignRequest
  ) => Promise<RelaySignResult>;
  shieldSignPersonalMessage: (
    accountPublicKey: string,
    origin: string,
    message: string
  ) => Promise<ShieldSignedMessageResult>;
  shieldSignTypedData: (
    accountPublicKey: string,
    origin: string,
    chainId: number,
    typedData: unknown
  ) => Promise<ShieldSignedMessageResult>;
  shieldGetTransitRingStatus: (accountPublicKey: string) => Promise<ShieldTransitRingStatus>;
  shieldEnsureTransitRing: (accountPublicKey: string) => Promise<ShieldTransitRingStatus>;
  shieldGetActiveTabState: () => Promise<ShieldTabStateSnapshot>;
  shieldSetSidePanelOpen: (open: boolean) => Promise<void>;
  shieldResolveConfirm: (
    confirmId: string,
    approved: boolean,
    clampedCalls?: Array<{ to: `0x${string}`; value: string; data: `0x${string}` }>
  ) => Promise<boolean>;
  shieldGetPendingConfirm: (confirmId: string) => Promise<ShieldPendingConfirmView | null>;
  shieldConnectTab: (
    accountPublicKey: string,
    origin: string,
    chainId?: number,
    mode?: ShieldBurnerMode
  ) => Promise<ShieldTabStateSnapshot>;
  shieldDisconnectTab: (origin: string) => Promise<ShieldTabStateSnapshot>;
  shieldSwitchChain: (accountPublicKey: string, origin: string, chainId: number) => Promise<ShieldTabStateSnapshot>;
  shieldSetMode: (accountPublicKey: string, origin: string, mode: ShieldBurnerMode) => Promise<ShieldTabStateSnapshot>;
  shieldSubmitInternalBatch: (
    accountPublicKey: string,
    origin: string,
    chainId: number,
    calls: Array<{ to: `0x${string}`; value: string; data: `0x${string}` }>,
    target?: { siteIndex: number; epoch: number }
  ) => Promise<{ jobId: `0x${string}`; txHash: `0x${string}` }>;
  persistNewHotKey: (newHotPubKey: string, newHotCiphertext: string) => Promise<void>;
  swapHotKey: (accountPublicKey: string, newHotPubKey: string, expectedHotPubKey?: string | null) => Promise<void>;
  /** Installs the everyday key from a saved key pair on a recovered account that has none. */
  importHotKeyPair: (accountPublicKey: string, keyPairPayload: string) => Promise<void>;
  setGuardianEndpoint: (accountPublicKey: string, guardianEndpoint: string) => Promise<void>;
  /**
   * Conditional rollback after the node discards a rotation. Refused unless the
   * account still names `discardedEndpoint`, so a rollback carrying old evidence
   * cannot overwrite a binding something authoritative has since moved.
   */
  revertGuardianEndpointAfterDiscard: (
    accountPublicKey: string,
    discardedEndpoint: string,
    revertTo: string
  ) => Promise<'reverted' | 'superseded' | 'stale'>;
  setGuardianOperatorCommitment: (accountPublicKey: string, guardianOperatorCommitment: string) => Promise<void>;
  setGuardianSyncStatus: (accountPublicKey: string, guardianSyncStatus: GuardianSyncStatus) => Promise<void>;
  /**
   * Persist the verdict that another device rotated the account's hot key away
   * from `hotPublicKey`; the backend writes it only while that is still the
   * stored key. See `HotKeyRotatedOutVerdict`.
   */
  markHotKeyRotatedOut: (accountPublicKey: string, hotPublicKey: string, onChainHotCommitment: string) => Promise<void>;
  /**
   * Make this device the account's main one: drop the rotated-out hot key and
   * flag the account for the rotation `HotKeyRotationGate` runs.
   */
  retireRotatedOutHotKey: (accountPublicKey: string, expectedHotPubKey: string) => Promise<void>;
  /**
   * Ask the backend for the encrypted-backup refresh of one event. The backend
   * holds the keys; this only names the event and returns what it did.
   */
  refreshBackup: (reason: BackupRefreshReason) => Promise<BackupRefreshOutcome>;
  /** Delete the encrypted-backup profile on the server and the local backup records. */
  deleteBackup: () => Promise<BackupRefreshOutcome>;
  checkGuardianDrift: (accountPublicKey: string) => Promise<GuardianSyncStatus>;
  applyUserGuardianEndpoint: (accountPublicKey: string, guardianEndpoint: string) => Promise<ApplyUserEndpointOutcome>;
  startGuardianRecovery: (accountPublicKey: string) => Promise<boolean>;
  getPublicKeyForCommitment: (commitment: string) => Promise<string>;
  getAuthSecretKey: (key: string) => Promise<string>;

  // DApp actions
  getDAppPayload: (id: string) => Promise<any>;
  /** The background's dry run of a dApp custom request, decoded there; amounts back as bigints. */
  simulateCustomTransaction: (id: string) => Promise<{ view?: TxAssetView; noteFlow?: NoteFlow; error?: string }>;
  /** Native-asset base units a USDCx burn needs for its cost, from a dry run, or why it was not measured. */
  estimateUsdcxBurnFee: (accountPublicKey: string, destinationChainId: number) => Promise<UsdcxBurnFeeEstimate>;
  confirmDAppPermission: (
    id: string,
    confirmed: boolean,
    accountId: string,
    privateDataPermission: PrivateDataPermission,
    allowedPrivateData: AllowedPrivateData
  ) => Promise<void>;
  confirmDAppSign: (id: string, confirmed: boolean) => Promise<void>;
  confirmDAppPrivateNotes: (id: string, confirmed: boolean) => Promise<void>;
  confirmDAppAssets: (id: string, confirmed: boolean) => Promise<void>;
  confirmDAppImportPrivateNote: (id: string, confirmed: boolean) => Promise<void>;
  confirmDAppConsumableNotes: (id: string, confirmed: boolean) => Promise<void>;
  confirmDAppUnlock: (id: string) => Promise<void>;
  confirmDAppTransaction: (
    id: string,
    confirmed: boolean,
    delegate: boolean,
    spendingLimitAuthenticated?: true
  ) => Promise<void>;
  getAllDAppSessions: () => Promise<MidenDAppSessions>;
  removeDAppSession: (origin: string) => Promise<void>;

  // UI actions
  setSelectedNetworkId: (networkId: string) => void;
  setConfirmation: (confirmation: { id: string; error?: any } | null) => void;
  resetConfirmation: () => void;
}

/**
 * Asset actions
 */
export interface BalanceActions {
  fetchBalances: (accountAddress: string, tokenMetadatas: Record<string, AssetMetadata>) => Promise<void>;
  setBalancesLoading: (accountAddress: string, isLoading: boolean) => void;
  /**
   * Drops every address's balances, loading flag, last fetch, balanceReadFailed, balanceRefreshFailed and
   * balanceReadInFlight, so each reader waits for a new read.
   */
  clearBalances: () => void;
}

export interface AssetActions {
  /** Takes the faucet's metadata. The store applies the user's overrides before it shows it. */
  setAssetsMetadata: (metadata: Record<string, AssetMetadata>) => void;
  fetchAssetMetadata: (assetId: string) => Promise<AssetMetadata | null>;
  /**
   * Sets the user's display values of a token, and stores them. The screens change at once.
   * Rejects, and puts back the previous values, when the write fails. Rejects for the native token.
   */
  setTokenMetadataOverride: (faucetId: string, override: TokenMetadataOverride) => Promise<void>;
  /** Removes the user's display values of a token, so the faucet's values show again. Rejects when the write fails. */
  clearTokenMetadataOverride: (faucetId: string) => Promise<void>;
  /** Replaces the overrides map with the stored one, and applies it again. */
  hydrateTokenMetadataOverrides: (overrides: TokenMetadataOverrides) => void;
}

/**
 * Fiat currency actions
 */
export interface FiatCurrencyActions {
  setSelectedFiatCurrency: (currency: FiatCurrencyOption) => void;
  setFiatRates: (rates: ExchangeRateRecord | null) => void;
  fetchFiatRates: () => Promise<void>;
  setTokenPrices: (prices: TokenPrices) => void;
}

/**
 * Sync actions
 */
export interface SyncActions {
  setSyncStatus: (isSyncing: boolean) => void;
}

/**
 * Transaction and dApp browser UI actions
 */
export interface TransactionUiActions {
  setDappBrowserOpen: (isOpen: boolean) => void;
  /**
   * Set the active dApp session id (or clear it). Updates `isDappBrowserOpen`
   * in lockstep so legacy consumers stay correct.
   */
  setActiveDappSession: (sessionId: string | null) => void;
  setLastCompletedTxHash: (txHash: string | null) => void;
  openTransactionModal: () => void;
  /** Close the modal. If dismissedByUser is true, prevents auto-reopen until transactions complete */
  closeTransactionModal: (dismissedByUser?: boolean) => void;
  /** Reset the dismissed flag (called when all transactions complete) */
  resetTransactionModalDismiss: () => void;
}

/**
 * Extension sync state (service worker pushes data to frontend via SyncCompleted)
 */
export interface ExtensionSyncSlice {
  /** Claimable notes pushed from service worker (null = not yet received) */
  extensionClaimableNotes: SerializedConsumableNote[] | null;
  /** Note IDs being claimed (optimistic, cleared on each SyncCompleted) */
}

/**
 * Extension sync actions
 */
export interface ExtensionSyncActions {
  setExtensionClaimableNotes: (notes: SerializedConsumableNote[]) => void;
  /** Remove specific note IDs from the claiming set (e.g. those no longer consumable). */
}

/**
 * Note toast actions (mobile only)
 */
export interface NoteToastActions {
  /** Record new note IDs as seen; toast only for one in notifiableNoteIds (any new note when omitted) */
  checkForNewNotes: (currentNoteIds: string[], notifiableNoteIds?: readonly string[]) => void;
  /** Dismiss the note received toast */
  dismissNoteToast: () => void;
  /** Reset all seen notes (used when switching accounts) */
  resetSeenNotes: () => void;
}

/**
 * Combined store type
 */
export interface WalletStore
  extends
    WalletSlice,
    BalancesSlice,
    AssetsSlice,
    UISlice,
    FiatCurrencySlice,
    SyncSlice,
    TransactionUiSlice,
    NoteToastSlice,
    ExtensionSyncSlice,
    WalletActions,
    BalanceActions,
    AssetActions,
    FiatCurrencyActions,
    SyncActions,
    TransactionUiActions,
    NoteToastActions,
    ExtensionSyncActions {}
