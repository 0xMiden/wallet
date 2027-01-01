import {
  AccountBuilder,
  AccountComponent,
  AccountStorageMode,
  AuthSecretKey,
  Felt,
  FeltArray,
  type GetKeyCallback,
  getWasmOrThrow,
  Poseidon2,
  Signature,
  SigningInputs,
  TransactionSummary,
  Word,
  PublicKey
} from '@miden-sdk/miden-sdk/lazy';
import { SendTransaction, SignKind } from '@miden-sdk/miden-wallet-adapter-base';
import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { hexToBytes, utf8ToBytes } from '@noble/hashes/utils';
import { v4 as uuid } from 'uuid';
import { parseSignature, parseTransaction, toHex } from 'viem';
import type { Address, Hex } from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import type { PrivateKeyAccount } from 'viem/accounts';

import { generateMnemonic, validateMnemonic } from '@miden/hd-key';
import { type GuardianAuthOperation, MidenDAppErrorType } from 'lib/adapter/types';
import {
  alertsPublicKeyHex,
  deriveAlertsSecretKey,
  generateRandomAlertsSecretKey,
  isValidAlertsSecretKey,
  signAlertsMessage
} from 'lib/alerts/alert-key';
import { ALERTS_STORE_STORAGE_KEY } from 'lib/alerts/constants';
import {
  alertsE2eePublicKeyFromSecret,
  decryptAlertPayloadEnvelope,
  generateAlertsE2eeSecretKey,
  isValidAlertsE2eeSecretKey
} from 'lib/alerts/crypto';
import { type AuthPurpose, authPromptReason } from 'lib/auth/auth-purpose';
import type { BackupMergeRecords } from 'lib/backup/state';
import { deriveSyncSecretKey, isValidSyncSecretKey, signSyncMessage, syncPublicKeyHex } from 'lib/backup/sync-key';
import {
  mergeBadgeSyncPrivateRecords,
  readBadgeSyncPrivateRecord,
  sameBadgeSyncPrivateRecord,
  type BadgeId,
  type BadgeSyncPrivateRecord,
  type BadgeWitness
} from 'lib/badges/types';
import type { HardwareDecryptPrompt } from 'lib/biometric';
import type { CaliburSignPlan } from 'lib/evm-relay/calibur-sign-rules';
import { RELAY_RESUME_GRACE_SECONDS } from 'lib/evm-relay/submit';
import { getMessage } from 'lib/i18n';
import { isLikelyNetworkError } from 'lib/miden/activity/connectivity-classify';
import { getAccountsWriteQueue } from 'lib/miden/back/accounts-write-queue';
import { HOT_KEY_CHANGED, HOT_KEY_NOT_STORED, PublicError } from 'lib/miden/back/defaults';
import { undoFailedSetup } from 'lib/miden/back/failed-setup';
import { getStoredPlatformVaultKey } from 'lib/miden/back/platform-unlock-store';
import { CosignNotGrantedError } from 'lib/miden/back/public-error';
import {
  encryptAndSaveMany,
  fetchAndDecryptOne,
  getPlain,
  isStored,
  removeMany,
  savePlain,
  STORAGE_ITEM_NOT_FOUND
} from 'lib/miden/back/safe-storage';
import { refundWrapMigrationAttempt, spendWrapMigrationAttempt } from 'lib/miden/back/wrap-migration-budget';
import {
  reportWrapMigrated,
  reportWrapMigrationFailed,
  type WrapMigrationStage
} from 'lib/miden/back/wrap-migration-report';
import type { BorrowChainContext } from 'lib/miden/borrow-key/context';
import { deriveBorrowLoanKey } from 'lib/miden/borrow-key/derive';
import { BorrowSignRuleError, planBorrowSignature } from 'lib/miden/borrow-key/sign-rules';
import type { ClaimPacketSecretBundle } from 'lib/miden/claim-links/types';
import { signableArbitraryElements } from 'lib/miden/dapp-sign-inputs';
import { DAPP_SIGN_RULE } from 'lib/miden/dapp-sign-rule';
import { readTransactionIndexChunks, statusIndexSpecs } from 'lib/miden/db/index-query';
import { isCurrentRotationRequest, ITransaction, ITransactionStatus, type IShieldBurner } from 'lib/miden/db/types';
import { inStorageTurn } from 'lib/miden/front/storage';
import { encodePrivateKeyPair, parsePrivateKeyPair } from 'lib/miden/guardian/private-key-pair';
import {
  computeGuardianAuthDigest,
  MAX_TX_SUMMARY_B64_CHARS,
  normalizeCallerOrigin,
  normalizeCommitmentHex,
  validateAndNormalizeGuardianAuthOperation
} from 'lib/miden/guardian-auth/digest';
import { deriveLoginKeyScalar } from 'lib/miden/login-key/derive';
import * as Passworder from 'lib/miden/passworder';
import { derivePerpsBurnerKey, MAX_PERPS_BURNER_INDEX, type PerpsBurnerMetadata } from 'lib/miden/perps-key/derive';
import {
  hashPerpsL1Action,
  resolveHyperliquidUserChain,
  signPerpsUserActionTypedData,
  signatureToHyperliquidWire,
  type HyperliquidNetwork,
  type HyperliquidUserActionPayload,
  type HyperliquidWireSignature
} from 'lib/miden/perps-key/hyperliquid-digest';
import {
  PerpsSignRuleError,
  planPerpsBurnerEvmSignature,
  validatePerpsL1Action,
  validatePerpsUserAction,
  type PerpsBurnerEvmWithdrawTarget,
  type SignValidationResult
} from 'lib/miden/perps-key/sign-rules';
import {
  derivePredictionsBurnerKey,
  MAX_PREDICTIONS_BURNER_INDEX,
  type PredictionsBurnerMetadata
} from 'lib/miden/predictions-key/derive';
import { validatePredictionsL1Action, validatePredictionsUserAction } from 'lib/miden/predictions-key/sign-rules';
import { deriveRelayKeyScalar } from 'lib/miden/relay-key/derive';
import * as Repo from 'lib/miden/repo';
import { clearStorage, SETUP_WIPE_KEPT_KEYS } from 'lib/miden/reset';
import {
  deriveShieldBurnerKey,
  MAX_SHIELD_EPOCH,
  MAX_SHIELD_SITE_INDEX,
  normalizeShieldOrigin
} from 'lib/miden/shield-key/derive';
import {
  planShieldEvmSignature,
  ShieldSignRuleError,
  validateShieldPersonalMessage,
  validateShieldTypedData
} from 'lib/miden/shield-key/sign-rules';
import { signBytesInputs } from 'lib/miden/sign-bytes/domain';
import { getEffectiveDefaultGuardianEndpoint } from 'lib/miden-chain/effective-endpoints';
import { isDesktop, isMobile } from 'lib/platform';
import { parsePlatformAuthCredential } from 'lib/platform-auth/protocol';
import { VAULT_KEY_PASSWORD_STORAGE_KEY, type PlatformAuthCredential } from 'lib/platform-auth/types';
import type { PerpsCctpFundingConfig, RelayChainConfig, RelayConfig } from 'lib/remote-config/schema';
import * as secureHotKey from 'lib/secure-hot-key';
import { commitmentFromPublicKeyHex, commitmentToHex, sameCommitment } from 'lib/secure-hot-key/commitment';
import { b64ToU8, bytesToHex, u8ToB64 } from 'lib/shared/helpers';
import {
  AuthScheme,
  BorrowEpochClaim,
  GuardianRecoveryAction,
  SeedPhraseStatus,
  GuardianSyncStatus,
  HotKeyRotatedOutVerdict,
  ImportedAccountBackup,
  KeyDerivation,
  PerpsEnsureAgentResult,
  RelaySignRequest,
  RelaySignResult,
  ShieldBurnerPatch,
  ShieldSignedMessageResult,
  ShieldTransitAccountRecord,
  ShieldTransitRingStatus,
  SignEvmOperation,
  WalletAccount,
  WalletBackupMaterial,
  RecoveryPreparation,
  WalletSettings
} from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

import { fieldWordFromBase64 } from './login-word';
import { midenClientProxy } from './miden-client-proxy';
import { StorageJournal } from './storage-journal';
import {
  MNEMONIC_PATTERN,
  importedAccountBackupFailure,
  isExcludedFromWalletFile,
  isWalletAccount,
  normalizeBackupHex
} from '../backup-file';
import {
  authorizeRecovery,
  beginRecoveryAuthorization,
  clearRecoveryAuthorization,
  clearRecoveryAuthorizations,
  getAuthorizedRecoveryPublicKey,
  getRecoveryAuthorization,
  getRecoveryAction,
  isRecoveryTransaction
} from './recovery-authorization';
import type { CreatedGuardianKeys, GuardianCreateKey, PendingGuardianRegistration } from '../guardian/account';
import {
  fetchGuardianCreateKey,
  hasSignerCommitment,
  registerGuardianAccount,
  resolveGuardianEndpoint
} from '../guardian/account';
import { normalizeHex } from '../guardian/operator-map';
import { walletSignerScheme } from '../guardian/signer';
import { deriveClientSeed, makeColdSeedDeriver, walletTypeIndex } from '../sdk/derive-seed';
import { getBech32AddressFromAccountId, sameWalletAccountId } from '../sdk/helpers';
import {
  assertWasmHoldCurrent,
  getCurrentWasmLockHold,
  getMidenClient,
  installRealmKeystore,
  isRealmKeystoreInstalled,
  retireWasmClientForUnheldTrap,
  uninstallRealmKeystore,
  withWasmClientLock
} from '../sdk/miden-client';
import type {
  PreparedGuardianHotKeyRecovery,
  PreparedGuardianSeedRecovery,
  PreparedWalletSeedRecovery
} from '../sdk/miden-client-interface';
import { resolvePublicKeyCommitments } from '../sdk/resolve-public-key-commitments';
import { isAccountNotFoundOnChainError, isWasmTrap, readWasmHandle, rethrowTrapOrKill } from '../sdk/sdk-error-code';
import { isWasmClientPoisonedError } from '../sdk/wasm-client-poison';
import { isFailedSignatureSwitchBeforeSubmit } from '../transaction/verdict-rules';
export type { PerpsBurnerMetadata, PredictionsBurnerMetadata };

export interface CosignSignatureResult {
  signature: string;
  scheme: AuthScheme;
  publicKey?: string;
  signedCommitment: string;
}

export interface VaultSpawnOptions {
  onBeforeCommit?: () => Promise<void>;
  checkAccountsAdmitted?: (accountIds: string[]) => Promise<void>;
}

// AUTH SCHEME POLICY
// ============================================================================
//
// New accounts start with ECDSA. `authScheme` records the original account scheme.

/** Scheme stamped on every NEW account this wallet creates. */
const NEW_ACCOUNT_AUTH_SCHEME: AuthScheme = 'ecdsa';

// KEY DERIVATION POLICY
// ============================================================================
//
// Every HD account seed is derived under the `v1` SLIP-0010 scheme (see
// `KeyDerivation` in lib/shared/types and `@miden/hd-key`): the Miden label,
// the Miden coin type and a per-scheme path level (issue #918).

/** Derivation of every HD account seed, stamped on each account this wallet creates. */
const NEW_ACCOUNT_KEY_DERIVATION: KeyDerivation = 'v1';

/**
 * Derives an `AuthSecretKey` from a mnemonic-derived seed under the given
 * scheme. Used by restore paths to repopulate the keystore for accounts
 * whose secret keys can be regenerated from the mnemonic.
 */
const authSecretKeyFromSeed = (scheme: AuthScheme, seed: Uint8Array): AuthSecretKey =>
  scheme === 'ecdsa' ? AuthSecretKey.ecdsaWithRNG(seed) : AuthSecretKey.rpoFalconWithRNG(seed);

async function deriveSwitchRecoveryKey(
  mnemonic: string,
  hdIndex: number,
  scheme: AuthScheme,
  challenge: string,
  saveSecret: boolean
) {
  const seed = makeColdSeedDeriver(mnemonic)(hdIndex, scheme);
  try {
    return await withWasmClientLock(
      async () =>
        readWasmHandle(authSecretKeyFromSeed(scheme, seed), key =>
          readWasmHandle(key.publicKey(), publicKey =>
            readWasmHandle(Word.fromHex(challenge), word =>
              readWasmHandle(key.sign(word), signature => {
                if (!publicKey.verify(word, signature)) throw new Error('The new recovery key could not be verified');
                return {
                  publicKey: Buffer.from(publicKey.serialize().slice(1)).toString('hex'),
                  commitment: readWasmHandle(publicKey.toCommitment(), commitment => commitment.toHex()),
                  secretHex: saveSecret ? Buffer.from(key.serialize()).toString('hex') : undefined
                };
              })
            )
          )
        ),
      { label: 'derive-signature-switch-recovery-key' }
    );
  } finally {
    seed.fill(0);
  }
}

/**
 * Detects the scheme of an `AuthSecretKey` deserialized from raw hex.
 *
 * The SDK's `AuthSecretKey` doesn't expose a `kind()` accessor, but its
 * `getEcdsaK256KeccakSecretKeyAsFelts` / `getRpoFalcon512SecretKeyAsFelts`
 * methods throw on type mismatch. Try the cheap ECDSA path first; falling
 * back to Falcon is correct because `AuthScheme` has only these two members.
 * A `WebAssembly.RuntimeError` and a killed pipeline leave as that same
 * object. Any other throw, including a missing
 * `getEcdsaK256KeccakSecretKeyAsFelts`, still returns `'falcon'`.
 */
const detectAuthScheme = (key: AuthSecretKey): AuthScheme => {
  try {
    key.getEcdsaK256KeccakSecretKeyAsFelts();
    return 'ecdsa';
  } catch (error) {
    rethrowTrapOrKill(error);
    return 'falcon';
  }
};

type ExportAbortReason =
  | 'not-public-onchain'
  | 'missing-sdk-account'
  | 'account-id-mismatch'
  | 'commitment-count'
  | 'secret-read'
  | 'secret-deserialize'
  | 'binding-mismatch';

const buildImportedAccount = (secretKey: AuthSecretKey) =>
  new AccountBuilder(new Uint8Array(32).fill(0))
    .storageMode(AccountStorageMode.public())
    .withAuthComponent(AccountComponent.createAuthComponentFromSecretKey(secretKey))
    .withBasicWalletComponent()
    .build().account;

const STORAGE_KEY_PREFIX = 'vault';
const DEFAULT_SETTINGS = {};

/**
 * How many HD indices `provideRecoverySeed` derives when the account does not
 * know its own (a hot-key-only import). Same range the seed recovery walks.
 */
const RECOVERY_SEED_HD_INDEX_LIMIT = 20;

// Storage keys for vault key protectors
const VAULT_KEY_HARDWARE_STORAGE_KEY = 'vault_key_hardware';

enum StorageEntity {
  Check = 'check',
  Mnemonic = 'mnemonic',
  SeedRemoval = 'seedremoval',
  AccAuthSecretKey = 'accauthsecretkey',
  AccColdSecretKey = 'accouldsecretkey',
  AccEvmSecretKey = 'accevmsecretkey',
  AccAuthPubKey = 'accauthpubkey',
  AccPubKey = 'accpubkey',
  CurrentAccPubKey = 'curraccpubkey',
  Accounts = 'accounts',
  Settings = 'settings',
  OwnMnemonic = 'ownmnemonic',
  SyncSecretKey = 'syncsecretkey',
  BackupMerge = 'backupmerge',
  BadgeSyncPrivate = 'badgesyncprivate',
  PerpsBurners = 'perpsburners',
  PerpsAgentSecretKey = 'perpsagentsecretkey',
  PerpsNonceHwm = 'perpsnoncehwm',
  PredictionsBurners = 'predictionsburners',
  PredictionsAgentSecretKey = 'predictionsagentsecretkey',
  PredictionsNonceHwm = 'predictionsnoncehwm',
  AlertsSecretKey = 'alertssecretkey',
  AlertsE2eeSecretKey = 'alertse2eesecretkey',
  ClaimPacketSecret = 'claimpacketsecret',
  ShieldSites = 'shieldsites',
  ShieldTransitRing = 'shieldtransitring'
}

const checkStrgKey = createStorageKey(StorageEntity.Check);
interface SeedRemovalRecord {
  status: 'removing' | 'removed';
  recoveryPublicKeys: string[];
}
const seedRemovalStrgKey = createStorageKey(StorageEntity.SeedRemoval);

const mnemonicStrgKey = createStorageKey(StorageEntity.Mnemonic);
const accPubKeyStrgKey = createDynamicStorageKey(StorageEntity.AccPubKey);
const accAuthSecretKeyStrgKey = createDynamicStorageKey(StorageEntity.AccAuthSecretKey);
// Mirror of cold-key blobs keyed by cold pubkey, separate from accAuthSecretKey
// so role-aware signWord (Phase 3) can route hot vs cold by storage entity.
const accColdSecretKeyStrgKey = createDynamicStorageKey(StorageEntity.AccColdSecretKey);
// Wallet-derived EVM private key blobs, keyed by lowercased EVM address.
// Derived once per account (creation / restore) so the signing path
// never has to decrypt the mnemonic — see Vault.signEvm.
const accEvmSecretKeyStrgKey = createDynamicStorageKey(StorageEntity.AccEvmSecretKey);
const accAuthPubKeyStrgKey = createDynamicStorageKey(StorageEntity.AccAuthPubKey);
const currentAccPubKeyStrgKey = createStorageKey(StorageEntity.CurrentAccPubKey);
const accountsStrgKey = createStorageKey(StorageEntity.Accounts);
const settingsStrgKey = createStorageKey(StorageEntity.Settings);
const ownMnemonicStrgKey = createStorageKey(StorageEntity.OwnMnemonic);
// The encrypted-backup sync key (lib/backup/sync-key.ts), derived from the phrase on first use and kept under the
// vault key, so the backup goes on after the phrase is removed from the device.
const syncSecretKeyStrgKey = createStorageKey(StorageEntity.SyncSecretKey);
const alertsSecretKeyStrgKey = createStorageKey(StorageEntity.AlertsSecretKey);
const alertsE2eeSecretKeyStrgKey = createStorageKey(StorageEntity.AlertsE2eeSecretKey);
// The backup's plaintext merge records (lib/backup/state.ts): account names and the contacts base. They
// name the user's contacts, so they live under the vault key like the settings they describe.
const backupMergeStrgKey = createStorageKey(StorageEntity.BackupMerge);
const badgeSyncPrivateStrgKey = createStorageKey(StorageEntity.BadgeSyncPrivate);
const perpsBurnersStrgKey = createDynamicStorageKey(StorageEntity.PerpsBurners);
const perpsAgentSecretKeyStrgKey = createDynamicStorageKey(StorageEntity.PerpsAgentSecretKey);
const perpsNonceHwmStrgKey = createDynamicStorageKey(StorageEntity.PerpsNonceHwm);
const predictionsBurnersStrgKey = createDynamicStorageKey(StorageEntity.PredictionsBurners);
const predictionsAgentSecretKeyStrgKey = createDynamicStorageKey(StorageEntity.PredictionsAgentSecretKey);
const predictionsNonceHwmStrgKey = createDynamicStorageKey(StorageEntity.PredictionsNonceHwm);
const claimPacketSecretStrgKey = createDynamicStorageKey(StorageEntity.ClaimPacketSecret);
const shieldSitesStrgKey = createDynamicStorageKey(StorageEntity.ShieldSites);
const shieldTransitRingStrgKey = createDynamicStorageKey(StorageEntity.ShieldTransitRing);

const SHIELD_TRANSIT_RING_SIZE = 4;
const SHIELD_TRANSIT_RING_HD_OFFSET = 10_000;
const SHIELD_TRANSIT_RING_TYPE_STRIDE = 1_000_000;
const SHIELD_TRANSIT_NON_HD_OFFSET = 0x4000_0000;

function shieldTransitRingHdOffset(account: WalletAccount, normKey: string): number {
  if (Number.isSafeInteger(account.hdIndex) && account.hdIndex >= 0) {
    return (
      SHIELD_TRANSIT_RING_HD_OFFSET +
      walletTypeIndex(account.type) * SHIELD_TRANSIT_RING_TYPE_STRIDE +
      account.hdIndex * SHIELD_TRANSIT_RING_SIZE
    );
  }
  const digest = sha256(utf8ToBytes(normKey));
  const slot = (((digest[0]! << 24) | (digest[1]! << 16) | (digest[2]! << 8) | digest[3]!) >>> 0) & 0x07ff_ffff;
  return SHIELD_TRANSIT_NON_HD_OFFSET + slot * SHIELD_TRANSIT_RING_SIZE;
}

interface ShieldRetiredEpochRecord {
  epoch: number;
  address: Address;
  chainId: number;
  mode: IShieldBurner['mode'];
  createdAt: number;
  retiredAt: number;
}

interface StoredShieldSiteState {
  origin: string;
  siteIndex: number;
  epoch: number;
  retry: number;
  address: Address;
  mode: IShieldBurner['mode'];
  chainId: number;
  dirtyApprovals: boolean;
  activeApprovals: IShieldBurner['activeApprovals'];
  createdAt: number;
  lastActiveAt: number;
  retiredAt?: number;
  retiredEpochs: ShieldRetiredEpochRecord[];
}

interface ShieldVaultState {
  nextSiteIndex: number;
  sites: Record<string, StoredShieldSiteState>;
}

interface StoredHyperCoreAgentKey {
  privateKey: Hex;
  address: Address;
  createdAt: number;
  approved: boolean;
}

interface HyperCoreBurnerRecord {
  index: number;
  address: Address;
  alias: string;
  createdAt: number;
  activatedOnHyperCore?: boolean;
}

interface HyperCoreL1SignOpts {
  closeOnly: boolean;
  vaultAddress?: Address;
  expiresAfter?: number;
  allowedBuilder?: Address;
  maxBuilderFeeBps?: number;
}

interface HyperCoreUserSignOpts {
  closeOnly: boolean;
  spotUsdcTokenId?: string;
  allowedBuilder?: Address;
  maxBuilderFeeBps: number;
  credential?: string;
  platformCredential?: PlatformAuthCredential;
  authPurpose?: AuthPurpose;
}

interface HyperCoreDomainScope {
  domainLabel: 'Perps' | 'Predictions';
  burnersStrgKey: (key: string) => string;
  agentSecretKeyStrgKey: (key: string) => string;
  nonceHwmStrgKey: (key: string) => string;
  burnersQueues: Map<string, Promise<unknown>>;
  agentQueues: Map<string, Promise<unknown>>;
  nonceQueues: Map<string, Promise<number>>;
  maxBurnerIndex: number;
  deriveBurner: (rootKey: Hex, index: number) => { index: number; privateKey: Hex; address: Address };
  defaultAlias: (index: number) => string;
  allowVaultAddress: boolean;
  validateL1Action: (action: unknown, opts: HyperCoreL1SignOpts) => SignValidationResult;
  validateUserAction: (
    action: HyperliquidUserActionPayload,
    opts: HyperCoreUserSignOpts & { network: HyperliquidNetwork; burnerAddress: Address }
  ) => SignValidationResult;
  userActionAuthPurpose: (type: 'withdraw3' | 'spotSend') => AuthPurpose;
}

const MAX_PERPS_NONCE_DRIFT_MS = 24 * 60 * 60 * 1000;
const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

const normPerpsAccountKey = (accountPublicKey: string): string => accountPublicKey.trim().toLowerCase();
const perpsAgentStorageSuffix = (accountPublicKey: string, burnerIndex: number, network: HyperliquidNetwork): string =>
  `${normPerpsAccountKey(accountPublicKey)}:${burnerIndex}:${network}`;

// The SDK prefixes serialized public keys and signatures with their scheme tag.
const ECDSA_SIGNATURE_SCHEME_TAG = 0x01;
const FALCON_SIGNATURE_SCHEME_TAG = 0x02;

/** A dApp signature and the base64 word the key signed. */
export type SignedBytes = { signature: string; signedCommitment: string };

const insertKeyCallbackWrapper = (passKey: CryptoKey) => {
  return async (key: Uint8Array, secretKey: Uint8Array) => {
    const pubKeyHex = Buffer.from(key).toString('hex');
    const secretKeyHex = Buffer.from(secretKey).toString('hex');
    await encryptAndSaveMany(
      [
        [accAuthPubKeyStrgKey(pubKeyHex), pubKeyHex],
        [accAuthSecretKeyStrgKey(pubKeyHex), secretKeyHex]
      ],
      passKey
    );
  };
};

/**
 * Persist the hot ciphertext + cold mirror produced by createGuardianAccount,
 * wrapping each blob under the vault key. Cold is also already in the SDK
 * keystore via the standard insertKeyCallback path; the mirror under
 * accColdSecretKeyStrgKey lets role-aware signWord (Phase 3) route hot vs
 * cold by storage entity without touching the WASM keystore.
 *
 * Storage keys use the unprefixed signer-commitment hex (matching the
 * WalletSigner convention everywhere else in the codebase).
 */
async function persistGuardianKeys(vaultKey: CryptoKey, keys: CreatedGuardianKeys) {
  await encryptAndSaveMany(
    [
      [accAuthPubKeyStrgKey(keys.hotPublicKey), keys.hotPublicKey],
      [accAuthSecretKeyStrgKey(keys.hotPublicKey), keys.hotCiphertext],
      [accColdSecretKeyStrgKey(keys.coldPublicKey), keys.coldSecretKeyHex]
    ],
    vaultKey
  );
}

/**
 * Persist only the cold mirror for a recovered Guardian account. No hot key
 * is generated at recovery time — the user activates one explicitly via the
 * post-recovery banner, which fires `initiateReplaceHotKeyTransaction`.
 */
async function persistRecoveredGuardianColdKey(vaultKey: CryptoKey, coldPublicKey: string, coldSecretKeyHex: string) {
  await encryptAndSaveMany([[accColdSecretKeyStrgKey(coldPublicKey), coldSecretKeyHex]], vaultKey);
}

function hasWalletSignerReference(accounts: WalletAccount[], publicKey: string): boolean {
  const normalized = normalizeHex(publicKey);
  return accounts.some(
    account =>
      (account.hotPublicKey && normalizeHex(account.hotPublicKey) === normalized) ||
      (account.coldPublicKey && normalizeHex(account.coldPublicKey) === normalized)
  );
}

async function restoredEverydayCiphertext(publicKey: string, taggedSecretHex: string): Promise<string> {
  if (walletSignerScheme(publicKey) !== 'falcon') return taggedSecretHex;
  const wrapped = await withWasmClientLock(async () => secureHotKey.importHotKey(taggedSecretHex.slice(2), 'falcon'));
  if (wrapped.publicKeyHex !== publicKey) {
    await secureHotKey.deleteHotKey(wrapped.ciphertext);
    throw new PublicError(getMessage('importHotKeyInvalid'));
  }
  return wrapped.ciphertext;
}
/**
 * Persist a wallet-derived EVM private key under the vault key, mirroring the
 * guardian cold-key blob pattern. Idempotent: re-deriving the same account
 * always yields the same address/key pair.
 */
async function persistEvmKey(vaultKey: CryptoKey, evmAddress: Hex, privateKeyHex: Hex) {
  await encryptAndSaveMany([[accEvmSecretKeyStrgKey(evmAddress.toLowerCase()), privateKeyHex]], vaultKey);
}

/**
 * The fields `Vault.updateGuardianBinding` may write in one guarded patch.
 * Deliberately excludes `guardianSyncStatus`: status is advisory, self-corrects
 * on the next tick, and stays last-write-wins so healthy loops cannot starve
 * each other.
 */
export type GuardianBindingPatch = {
  guardianEndpoint?: string;
  guardianOperatorCommitment?: string;
};

type AppliedGuardianBinding = {
  outcome: 'applied';
  accounts: WalletAccount[];
  currentAccount: WalletAccount;
};

/**
 * The pre-wipe guard: a spawn that failed before its opening wipe ran never touched a
 * profile that may still hold a wallet, so only `retire` undoes it. Once the wipe has run,
 * delegates to the shared `undoFailedSetup`.
 */
async function undoRejectedSpawn(spawned: Vault | undefined, protectorInstalled: boolean, caller: string) {
  if (protectorInstalled) {
    await undoFailedSetup(spawned, `Vault.${caller}`);
  } else {
    spawned?.retire();
  }
}

export class Vault {
  // Where the SDK hands this vault's new account secrets. Three transitions move
  // the realm's slot: the constructor installs this sink (a spawn inserts before
  // the store adopts it); lock retires it by identity (`retire`, so a newer vault's
  // stays); and when the flow that constructed a vault ends, adopted or not, the
  // slot is re-derived from the store (the Ready vault's sink or null, actions.ts
  // `syncRealmInsertKeySink`). An adopted vault asserts the slot is its own first
  // inside every hold in which it inserts (#878).
  readonly insertKeySink: ReturnType<typeof insertKeyCallbackWrapper>;
  private badgeSyncPrivateQueue: Promise<unknown> = Promise.resolve();
  readonly storageJournal: StorageJournal;

  constructor(private vaultKey: CryptoKey) {
    this.storageJournal = new StorageJournal(vaultKey);
    this.insertKeySink = insertKeyCallbackWrapper(vaultKey);
    installRealmKeystore({ insertKey: this.insertKeySink });
  }

  /**
   * Drop this vault's insert-key sink from the realm. A sink a newer vault
   * installed meanwhile (an unlock in flight when the lock landed) stays.
   */
  retire(): void {
    uninstallRealmKeystore({ insertKey: this.insertKeySink });
  }

  /**
   * The first statement of every hold in which an ADOPTED vault inserts key
   * material (a spawn's holds run before adoption, where a lock retires by
   * identity and cannot touch the spawn's sink). A lock that landed while this
   * write waited on the accounts queue retired the sink, and the write refuses
   * here, before any irreversible step, instead of failing at the SDK's insert
   * with an account row already landed. A lock cannot land during the hold (it
   * takes the same mutex), so the sink asserted is the sink the insert reaches
   * (#878).
   */
  private assertRealmSinkIsMine(): void {
    if (!isRealmKeystoreInstalled({ insertKey: this.insertKeySink })) {
      throw Object.assign(new PublicError('Wallet is locked'), { reason: 'locked' as const });
    }
  }

  async fetchSeedPhraseStatus(): Promise<SeedPhraseStatus> {
    return Vault.fetchSeedPhraseStatusFromKey(this.vaultKey);
  }

  private static async fetchSeedPhraseStatusFromKey(vaultKey: CryptoKey): Promise<SeedPhraseStatus> {
    if (await isStored(seedRemovalStrgKey)) {
      const record = await fetchAndDecryptOne<SeedRemovalRecord>(seedRemovalStrgKey, vaultKey);
      return record.status;
    }
    if (!(await isStored(mnemonicStrgKey))) return 'unavailable';
    const mnemonic = await fetchAndDecryptOne<string>(mnemonicStrgKey, vaultKey);
    return mnemonic ? 'stored' : 'unavailable';
  }

  async removeSeedPhrase(onStarted?: () => void): Promise<void> {
    const status = await this.fetchSeedPhraseStatus();
    let record: SeedRemovalRecord;
    switch (status) {
      case 'removed':
        return;
      case 'removing':
        record = await fetchAndDecryptOne<SeedRemovalRecord>(seedRemovalStrgKey, this.vaultKey);
        break;
      case 'stored': {
        const accounts = await this.fetchAccounts();
        const recoveryPublicKeys: string[] = [];
        for (const account of accounts) {
          if (
            account.hdIndex >= 0 &&
            (!account.evmAddress || !(await isStored(accEvmSecretKeyStrgKey(account.evmAddress.toLowerCase()))))
          ) {
            throw new PublicError(getMessage('seedRemovalKeysNotReady'));
          }
          if (account.type !== WalletType.Guardian) continue;
          if (
            !account.hotPublicKey ||
            !account.coldPublicKey ||
            account.hotPublicKey === account.coldPublicKey ||
            account.requiresHotKeyRotation ||
            account.guardianNoteRecoveryPending ||
            !(await isStored(accAuthSecretKeyStrgKey(account.hotPublicKey)))
          ) {
            throw new PublicError(getMessage('seedRemovalKeysNotReady'));
          }
          recoveryPublicKeys.push(account.coldPublicKey);
        }
        const [pending] = await readTransactionIndexChunks(
          Repo.transactions,
          statusIndexSpecs([
            ITransactionStatus.Queued,
            ITransactionStatus.GeneratingTransaction,
            ITransactionStatus.Unconfirmed
          ]),
          tx =>
            !tx.restoredFromBackup &&
            (tx.status !== ITransactionStatus.Unconfirmed || tx.type === 'switch-signature-scheme'),
          { limit: 1 }
        );
        if (pending) throw new PublicError(getMessage('seedRemovalBusy'));
        const isActiveTransfer = (row: { restoredFromBackup?: boolean; status: string }) =>
          !row.restoredFromBackup &&
          (row.status === 'pending' || row.status === 'submitted' || row.status === 'settling');
        const nowSec = Math.floor(Date.now() / 1000);
        const [activePerps, activePredictions, activeShieldRelay] = await Promise.all([
          Repo.perpsTransfers.filter(isActiveTransfer).first(),
          Repo.predictionsTransfers.filter(isActiveTransfer).first(),
          Repo.shieldRelayJobs
            ?.filter(
              row =>
                row.status === 'pending' &&
                !(typeof row.deadline === 'number' && nowSec > row.deadline + RELAY_RESUME_GRACE_SECONDS)
            )
            .first()
        ]);
        if (activePerps || activePredictions || activeShieldRelay) throw new PublicError(getMessage('seedRemovalBusy'));
        // The backup sync key is derived from the phrase. Store it before the phrase
        // leaves this device, so the backup continues to work after the removal.
        await this.withSyncSecretKey(() => undefined);
        await this.withAlertsSecretKey(() => undefined);
        record = { status: 'removing', recoveryPublicKeys };
        await encryptAndSaveMany([[seedRemovalStrgKey, record]], this.vaultKey);
        onStarted?.();
        break;
      }
      default:
        throw new PublicError(getMessage('seedPhraseUnavailable'));
    }
    clearRecoveryAuthorizations();
    const keys = [mnemonicStrgKey];
    await withWasmClientLock(async hold => {
      this.assertRealmSinkIsMine();
      const client = await getMidenClient();
      assertWasmHoldCurrent(hold, 'in removeSeedPhrase after the client build');
      for (const publicKeyHex of record.recoveryPublicKeys) {
        const bytes = Buffer.from(publicKeyHex, 'hex');
        const framed = new Uint8Array(bytes.length + 1);
        framed[0] = walletSignerScheme(publicKeyHex) === 'falcon' ? 2 : 1;
        framed.set(bytes, 1);
        const publicKey = PublicKey.deserialize(framed);
        let commitment: Word | undefined;
        let trapped = false;
        try {
          const derivedCommitment = publicKey.toCommitment();
          commitment = derivedCommitment;
          keys.push(accAuthSecretKeyStrgKey(Buffer.from(derivedCommitment.serialize()).toString('hex')));
          await client.client.keystore.remove(derivedCommitment);
          assertWasmHoldCurrent(hold, 'in removeSeedPhrase after a keystore removal');
          // A missing secret causes an SDK storage error. Check the public mapping instead.
          const retainedAccountId = await client.client.keystore.getAccountId(derivedCommitment);
          assertWasmHoldCurrent(hold, 'in removeSeedPhrase after the mapping lookup');
          if (retainedAccountId) {
            retainedAccountId.free();
            throw new PublicError(getMessage('seedRemovalFailed'));
          }
        } catch (error) {
          trapped = isWasmTrap(error);
          throw error;
        } finally {
          // Hold-gated flag: a trap or a hold this flow no longer owns skips the free.
          if (!trapped && getCurrentWasmLockHold() === hold) {
            commitment?.free();
            publicKey.free();
          }
        }
        keys.push(accColdSecretKeyStrgKey(publicKeyHex), accAuthSecretKeyStrgKey(publicKeyHex));
      }
      await removeMany(keys);
      if ((await Promise.all(keys.map(isStored))).some(Boolean)) throw new PublicError(getMessage('seedRemovalFailed'));
    });
    const { resetMidenClient } = await import('../sdk/miden-client');
    await resetMidenClient();
    const { reloadOffscreenEndpointOverrides } = await import('./miden-client-proxy');
    await reloadOffscreenEndpointOverrides();
    const completed: SeedRemovalRecord = { ...record, status: 'removed' };
    await encryptAndSaveMany([[seedRemovalStrgKey, completed]], this.vaultKey);
  }

  async prepareRecoveryTransaction(transactionId: string): Promise<RecoveryPreparation> {
    const transaction = await Repo.transactions.get(transactionId);
    if (!transaction || !isRecoveryTransaction(transaction)) return { ready: true };
    const seedStatus = await this.fetchSeedPhraseStatus();
    if (seedStatus === 'stored' && transaction.type !== 'switch-signature-scheme') return { ready: true };
    const accounts = await this.fetchAccounts();
    const account = accounts.find(acc => sameWalletAccountId(acc.publicKey, transaction.accountId));
    if (seedStatus === 'stored') {
      const mnemonic = await fetchAndDecryptOne<string>(mnemonicStrgKey, this.vaultKey);
      await this.stageSignatureSwitchKeys(transaction, account, mnemonic);
      return { ready: true };
    }
    // A hot-key-only import stores no cold public key. The seed prompt derives
    // one for this transaction; the authorization is the only place it lives.
    const coldPublicKey = account?.coldPublicKey ?? getAuthorizedRecoveryPublicKey(transaction);
    if (coldPublicKey && beginRecoveryAuthorization(transaction, coldPublicKey)) {
      return { ready: true, coldPublicKey };
    }
    await Repo.transactions.update(transactionId, {
      awaitingRecoverySeed: true,
      recoverySeedRequestedAt: transaction.recoverySeedRequestedAt ?? Math.floor(Date.now() / 1000)
    });
    return { ready: false };
  }

  async provideRecoverySeed(transactionId: string, mnemonic: string, action: GuardianRecoveryAction): Promise<void> {
    const phrase = mnemonic.trim().toLowerCase().split(/\s+/).join(' ');
    if (!validateMnemonic(phrase)) throw new PublicError(getMessage('invalidRecoverySeed'));
    const transaction = await Repo.transactions.get(transactionId);
    if (
      !transaction ||
      !isRecoveryTransaction(transaction) ||
      transaction.restoredFromBackup ||
      transaction.status !== ITransactionStatus.Queued ||
      !transaction.awaitingRecoverySeed
    ) {
      throw new PublicError(getMessage('recoveryActionUnavailable'));
    }
    if (JSON.stringify(getRecoveryAction(transaction)) !== JSON.stringify(action)) {
      throw new PublicError(getMessage('recoveryActionUnavailable'));
    }
    const accounts = await this.fetchAccounts();
    const account = accounts.find(acc => sameWalletAccountId(acc.publicKey, transaction.accountId));
    if (!account || account.type !== WalletType.Guardian) {
      throw new PublicError(getMessage('recoveryActionUnavailable'));
    }
    // A seed-derived account knows its HD index. A hot-key-only import does not
    // (hdIndex is -1) and stores no cold public key, so walk the recovery range
    // and let the on-chain cold signer commitment pick the index. Nothing found
    // here is persisted: the derived key lives in the recovery authorization only.
    const hdIndices =
      account.hdIndex >= 0
        ? [account.hdIndex]
        : Array.from({ length: RECOVERY_SEED_HD_INDEX_LIMIT }, (_, hdIndex) => hdIndex);
    const deriveColdSeed = makeColdSeedDeriver(phrase, account.type);
    const authorization = await withWasmClientLock(async hold => {
      const sdkAccount = await midenClientProxy.getAccount(account.publicKey);
      assertWasmHoldCurrent(hold, 'in provideRecoverySeed after the account read');
      if (!sdkAccount) throw new PublicError(getMessage('recoveryActionUnavailable'));
      for (const hdIndex of hdIndices) {
        const scheme = account.guardianWalletAuthScheme ?? 'ecdsa';
        const seed = deriveColdSeed(hdIndex, scheme);
        const key = authSecretKeyFromSeed(scheme, seed);
        seed.fill(0);
        // readWasmHandle frees the commitment, then the public key, then the key.
        const matched = readWasmHandle(key, secretKey =>
          readWasmHandle(secretKey.publicKey(), pub =>
            readWasmHandle(pub.toCommitment(), commitment => {
              const publicKeyHex = Buffer.from(pub.serialize().slice(1)).toString('hex');
              const matchesStoredKey = account.coldPublicKey === undefined || publicKeyHex === account.coldPublicKey;
              // The derived cold key must be a member of the signer set, in any slot.
              if (matchesStoredKey && hasSignerCommitment(sdkAccount, commitment.toHex())) {
                return { publicKeyHex, secret: secretKey.serialize() };
              }
              return undefined;
            })
          )
        );
        if (matched) return matched;
      }
      throw new PublicError(getMessage('wrongRecoverySeed'));
    });
    try {
      const authorizedRow =
        transaction.type === 'switch-signature-scheme'
          ? await this.stageSignatureSwitchKeys(transaction, account, phrase)
          : transaction;
      authorizeRecovery(authorizedRow, authorization.publicKeyHex, authorization.secret);
    } catch (error) {
      authorization.secret.fill(0);
      throw error;
    }
    // The key was authorized BEFORE this write, so every way the write can fail
    // to hand the row to the pipeline must zero it again. A rejected write and a
    // write that matched no row leave the same state - an authorized key no
    // transaction will ever spend - so they are treated the same.
    let updated: number;
    try {
      updated = await Repo.transactions
        .where({ id: transactionId })
        .filter(
          tx =>
            tx.status === ITransactionStatus.Queued &&
            tx.awaitingRecoverySeed === true &&
            tx.recoverySeedRequestedAt !== undefined
        )
        .modify(tx => {
          const resumedAt = Math.floor(Date.now() / 1000);
          tx.initiatedAt += Math.max(0, resumedAt - tx.recoverySeedRequestedAt!);
          tx.awaitingRecoverySeed = false;
          delete tx.recoverySeedRequestedAt;
        });
    } catch (err) {
      clearRecoveryAuthorization(transactionId);
      throw err;
    }
    if (!updated) {
      clearRecoveryAuthorization(transactionId);
      throw new PublicError(getMessage('recoveryActionUnavailable'));
    }
  }

  private async stageSignatureSwitchKeys(
    transaction: ITransaction,
    account: WalletAccount | undefined,
    mnemonic: string
  ): Promise<ITransaction> {
    const action = getRecoveryAction(transaction);
    if (
      action.type !== 'switch-signature-scheme' ||
      account?.type !== WalletType.Guardian ||
      account.hdIndex < 0 ||
      transaction.restoredFromBackup ||
      transaction.status !== ITransactionStatus.Queued
    ) {
      throw new PublicError(getMessage('recoveryActionUnavailable'));
    }
    if (action.newHotCommitment && action.newColdCommitment) return transaction;

    const { targetScheme } = action;
    const tag = targetScheme === 'falcon' ? FALCON_SIGNATURE_SCHEME_TAG : ECDSA_SIGNATURE_SCHEME_TAG;
    const cold = await deriveSwitchRecoveryKey(
      mnemonic,
      account.hdIndex,
      targetScheme,
      action.initialCommitment,
      false
    );
    const hot = await secureHotKey.generateHotKey(targetScheme, async op => {
      await getWasmOrThrow();
      return withWasmClientLock(op, { label: 'generate-signature-switch-everyday-key' });
    });
    try {
      const rawSignature = await secureHotKey.signHotDigest(hot.ciphertext, action.initialCommitment, async op => {
        await getWasmOrThrow();
        return withWasmClientLock(op, { label: 'verify-signature-switch-everyday-key-sign' });
      });
      await withWasmClientLock(
        async () => {
          const publicKey = Buffer.from(hot.publicKeyHex, 'hex');
          const raw = Buffer.from(rawSignature.replace(/^0x/, ''), 'hex');
          const verified = readWasmHandle(PublicKey.deserialize(new Uint8Array([tag, ...publicKey])), key =>
            readWasmHandle(
              key.toCommitment(),
              commitment =>
                sameCommitment(commitment.toHex(), hot.commitmentHex) &&
                readWasmHandle(Word.fromHex(action.initialCommitment), word =>
                  readWasmHandle(Signature.deserialize(new Uint8Array([tag, ...raw])), signature =>
                    key.verify(word, signature)
                  )
                )
            )
          );
          if (!verified) throw new Error('The new everyday key could not be verified');
        },
        { label: 'verify-signature-switch-everyday-key' }
      );
      await this.persistNewHotKey(hot.publicKeyHex, hot.ciphertext);
      const extraInputs = {
        ...transaction.extraInputs,
        newHotCommitment: hot.commitmentHex,
        newColdCommitment: cold.commitment,
        newHotPublicKey: hot.publicKeyHex,
        newColdPublicKey: cold.publicKey
      };
      const updated = await Repo.transactions
        .where({ id: transaction.id })
        .filter(
          row =>
            row.status === ITransactionStatus.Queued &&
            JSON.stringify(getRecoveryAction(row)) === JSON.stringify(action)
        )
        .modify(row => {
          row.extraInputs = extraInputs;
        });
      if (!updated) throw new PublicError(getMessage('recoveryActionUnavailable'));
      return { ...transaction, extraInputs };
    } catch (error) {
      await this.releaseHotKeyBlobs(hot.publicKeyHex, 'stageSignatureSwitchKeys', hot.ciphertext);
      throw error;
    }
  }

  static async isExist() {
    const stored = await isStored(checkStrgKey);
    return stored;
  }

  /**
   * Check if hardware security (biometric unlock) is available and configured
   */
  static async hasHardwareProtector(): Promise<boolean> {
    if (!isDesktop() && !isMobile()) {
      return false;
    }

    const hardwareVaultKey = await getPlain<string>(VAULT_KEY_HARDWARE_STORAGE_KEY);
    return !!hardwareVaultKey;
  }

  /**
   * Check if password-based protector exists
   * Returns false for hardware-only wallets (mobile/desktop with Secure Enclave)
   */
  static async hasPasswordProtector(): Promise<boolean> {
    const passwordVaultKey = await getPlain<string>(VAULT_KEY_PASSWORD_STORAGE_KEY);
    return !!passwordVaultKey;
  }

  /** Verify the configured protector without constructing or adopting another vault. */
  static async verifyProtector(
    credential: string | undefined,
    purpose: AuthPurpose,
    platformCredential?: PlatformAuthCredential
  ): Promise<void> {
    if (credential !== undefined && platformCredential !== undefined) {
      throw new PublicError('Conflicting authentication credentials');
    }
    if (platformCredential !== undefined) {
      const parsed = parsePlatformAuthCredential(platformCredential);
      if (parsed === null) {
        throw new PublicError('Invalid platform credential');
      }
      try {
        await getStoredPlatformVaultKey(parsed.credentialId, parsed.prfSecret);
      } catch {
        throw new PublicError('Platform authentication failed');
      }
      return;
    }
    if (credential !== undefined) {
      await Vault.unlockWithPassword(credential);
      return;
    }
    await Vault.getHardwareVaultKey(purpose);
  }

  /**
   * Try to unlock the vault using hardware-backed security (biometric)
   * This will trigger Touch ID / Face ID / Windows Hello prompt
   *
   * Constructing the Vault installs its insert-key sink for the realm (#878);
   * a caller that does not adopt the result must run inside a flow whose
   * `syncRealmInsertKeySink` re-derives the sink from the store.
   *
   * @returns Vault instance if successful, null if hardware unlock not available/failed
   */
  static async tryHardwareUnlock(): Promise<Vault | null> {
    try {
      const vaultKey = await Vault.getHardwareVaultKey('unlock');
      return new Vault(vaultKey);
    } catch {
      return null;
    }
  }

  /**
   * Get the vault key using hardware-backed security (biometric).
   * Throws if hardware unlock is not available or fails.
   */
  private static async getHardwareVaultKey(
    purpose: AuthPurpose,
    revealHotKey?: HardwareDecryptPrompt['revealHotKey']
  ): Promise<CryptoKey> {
    if (!isDesktop() && !isMobile()) {
      throw new PublicError('Hardware unlock is not available on this platform');
    }

    const encryptedVaultKey = await getPlain<string>(VAULT_KEY_HARDWARE_STORAGE_KEY);
    if (!encryptedVaultKey) {
      throw new PublicError('Hardware protector is not configured');
    }

    const decryptWithHardwareKey = isDesktop()
      ? (await import('lib/desktop/secure-storage')).decryptWithHardwareKey
      : (await import('lib/biometric')).decryptWithHardwareKey;

    // The platform replaces an older wrapper only while this app version has a migration attempt left.
    const rewrap = await spendWrapMigrationAttempt('vaultKey');
    let vaultKeyBase64: string;
    try {
      vaultKeyBase64 = await decryptWithHardwareKey(
        encryptedVaultKey,
        rewrapped => replaceHardwareWrapper(encryptedVaultKey, rewrapped),
        {
          reason: authPromptReason(purpose),
          revealHotKey,
          rewrap,
          onRewrapFailed: () => reportWrapMigrationFailed('vault_key', 'native_rewrap')
        }
      );
    } catch (error) {
      // The decrypt did not complete (a cancelled prompt, for example), so no migration was tried.
      if (rewrap) await refundWrapMigrationAttempt('vaultKey');
      throw error;
    }
    const vaultKeyBytes = new Uint8Array(Buffer.from(vaultKeyBase64, 'base64'));
    return Passworder.importVaultKey(vaultKeyBytes);
  }

  /**
   * Setup (unlock) an existing wallet
   *
   * Tries hardware unlock first if available, then falls back to password.
   * If password is provided, skips hardware unlock attempt.
   *
   * Constructing the Vault installs its insert-key sink for the realm (#878);
   * `syncRealmInsertKeySink` (actions.ts) is the only restore, so call this
   * inside the try it compensates.
   */
  static async setup(password?: string): Promise<Vault> {
    return withError('Failed to unlock wallet', async () => {
      // If password is not provided, try hardware unlock first
      if (!password) {
        const vault = await Vault.tryHardwareUnlock();
        if (vault) {
          return vault;
        }
        throw new PublicError('Password required');
      }

      // Password-based unlock
      const vaultKey = await Vault.unlockWithPassword(password);
      return new Vault(vaultKey);
    });
  }

  static async setupWithPlatformCredential(credentialId: string, prfSecret: string): Promise<Vault> {
    return withError(
      'Failed to unlock wallet',
      async () => new Vault(await getStoredPlatformVaultKey(credentialId, prfSecret))
    );
  }

  static async exportWalletBackupMaterial(password?: string): Promise<WalletBackupMaterial> {
    // Authentication is not serialized work, and on mobile and desktop it is a
    // hardware prompt the user answers in their own time. Taking the accounts
    // write queue around it would stall unlock and every account write behind a
    // dialog. The queue is taken below, around the reads that need it.
    const vaultKey = password
      ? await Vault.unlockWithPassword(password)
      : await Vault.getHardwareVaultKey('export-wallet-file');

    return withError('Failed to prepare encrypted wallet backup', async () => {
      // Every member of the file comes from one turn of the single-writer queue,
      // so an account write cannot land between the accounts read and either
      // database dump and leave the file describing two different wallets. The
      // queue is taken before the WASM lock because createHDAccount and
      // importAccount take them in that order; inverting here would deadlock.
      const snapshot = await getAccountsWriteQueue().add(async () => {
        // Read the seed tolerantly: local seed-phrase removal deletes this key
        // outright, and fetching an absent key throws. Such a wallet still holds
        // imported secrets worth backing up, so it gets a file with no phrase
        // rather than a dead end.
        const hasStoredMnemonic = await isStored(mnemonicStrgKey);
        const [seedPhrase, accounts] = await Promise.all([
          hasStoredMnemonic ? fetchAndDecryptOne<string>(mnemonicStrgKey, vaultKey) : Promise.resolve(''),
          fetchAndDecryptOne<WalletAccount[]>(accountsStrgKey, vaultKey)
        ]);
        if (!Array.isArray(accounts)) {
          throw new PublicError('Accounts not found');
        }
        // A phrase that exists has to be a real one: the old exporter read it
        // through revealMnemonic, so this pattern gated every file ever written.
        if (seedPhrase !== '' && !MNEMONIC_PATTERN.test(seedPhrase)) {
          throw new PublicError('Mnemonic does not match the expected pattern');
        }
        // With no phrase, an HD account cannot be restored at all: its key is
        // re-derived from the seed and is not carried in the file. Refuse by name
        // rather than write a backup this wallet would later reject.
        // The reader refuses a record that fails this predicate, so a file carrying
        // one decrypts and is then rejected as invalid or damaged: a backup that
        // silently is not one, which is the defect this whole change exists to end.
        if (!accounts.every(isWalletAccount)) {
          console.error('[walletBackup] refused: a stored account record is not one this wallet can restore');
          throw new PublicError('Wallet account records cannot be written to a backup file');
        }
        if (seedPhrase === '' && accounts.some(account => account.hdIndex >= 0)) {
          console.error('[walletBackup] refused: no seed phrase, and an account still needs one');
          throw new PublicError('Wallet has no recovery phrase to back up its derived accounts');
        }
        // The record goes with the key: the restore refuses a whole file holding an imported
        // record without its secret. Its SDK row stays in the dump, and the restore skips it.
        const fileAccounts = accounts.filter(account => !isExcludedFromWalletFile(account));
        if (fileAccounts.length === 0) {
          console.error('[walletBackup] refused: every account is restored from its own keys, not a file');
          throw new PublicError('Wallet has no accounts an encrypted file can restore');
        }

        const { importedAccounts, midenClientDbContent } = await withWasmClientLock(
          async hold => {
            const midenClient = await getMidenClient();
            assertWasmHoldCurrent(hold, 'in exportWalletBackupMaterial after the client build');
            const backups: ImportedAccountBackup[] = [];

            for (const walletAccount of fileAccounts.filter(account => account.hdIndex < 0)) {
              // Every abort reads the same to the user, so the reason is logged
              // here or the failure cannot be diagnosed from a report. The name is
              // the only account detail that travels; no secret or commitment does.
              const fail = (reason: ExportAbortReason, cause?: unknown): never => {
                console.error('[walletBackup] imported account cannot be backed up:', reason, cause ?? '');
                throw new PublicError(importedAccountBackupFailure(walletAccount.name));
              };
              if (!walletAccount.isPublic || walletAccount.type !== WalletType.OnChain) fail('not-public-onchain');

              const account = await midenClient.getAccount(walletAccount.publicKey);
              assertWasmHoldCurrent(hold, 'in exportWalletBackupMaterial after the account read');
              const sdkAccount = account ?? fail('missing-sdk-account');
              if (!sameWalletAccountId(getBech32AddressFromAccountId(sdkAccount.id()), walletAccount.publicKey)) {
                fail('account-id-mismatch');
              }

              const commitments = resolvePublicKeyCommitments(sdkAccount);
              if (commitments.length !== 1) fail('commitment-count');
              const publicKeyCommitment = normalizeBackupHex(commitments[0]!.toHex());

              let secretKeyHex: string;
              try {
                secretKeyHex = await fetchAndDecryptOne<string>(accAuthSecretKeyStrgKey(publicKeyCommitment), vaultKey);
              } catch (cause) {
                fail('secret-read', cause);
              }
              assertWasmHoldCurrent(hold, 'in exportWalletBackupMaterial after the secret read');

              let secretKey: AuthSecretKey;
              try {
                secretKey = AuthSecretKey.deserialize(new Uint8Array(Buffer.from(secretKeyHex!, 'hex')));
              } catch (cause) {
                rethrowTrapOrKill(cause);
                fail('secret-deserialize', cause);
              }
              if (
                detectAuthScheme(secretKey!) !== walletAccount.authScheme ||
                normalizeBackupHex(secretKey!.publicKey().toCommitment().toHex()) !== publicKeyCommitment ||
                !sameWalletAccountId(
                  getBech32AddressFromAccountId(buildImportedAccount(secretKey!).id()),
                  walletAccount.publicKey
                )
              ) {
                fail('binding-mismatch');
              }

              backups.push({
                accountId: walletAccount.publicKey,
                publicKeyCommitment,
                authScheme: walletAccount.authScheme,
                secretKeyHex: secretKeyHex!
              });
            }

            const database = await midenClient.exportDb();
            assertWasmHoldCurrent(hold, 'in exportWalletBackupMaterial after the database export');
            return { importedAccounts: backups, midenClientDbContent: database };
          },
          { label: 'vault-export-wallet-backup' }
        );

        return { seedPhrase, accounts: fileAccounts, midenClientDbContent, importedAccounts };
      });

      if (!snapshot) throw new PublicError('Failed to prepare encrypted wallet backup');

      // Outside the turn on purpose. The queue is also the unlock queue, so every
      // turn of it costs an unlock and every account write, and nothing in the
      // restore cross-checks transactions against the accounts: this dump is
      // display history, not part of what the turn keeps mutually consistent.
      const walletDbContent = await Repo.exportDb();

      return { ...snapshot, walletDbContent };
    });
  }

  /**
   * Unlock vault with password and return the vault key
   */
  private static async unlockWithPassword(password: string): Promise<CryptoKey> {
    const encryptedVaultKey = await getPlain<string>(VAULT_KEY_PASSWORD_STORAGE_KEY);
    if (!encryptedVaultKey) {
      // Check if this is a hardware-only wallet
      const hasHardware = await Vault.hasHardwareProtector();
      if (hasHardware) {
        throw new PublicError(
          'This wallet uses biometric unlock only. Use Face ID/Touch ID or recover with your recovery phrase.'
        );
      }
      throw new PublicError('Invalid password');
    }

    try {
      const vaultKeyBytes = await Passworder.decryptVaultKeyWithPassword(encryptedVaultKey, password);
      return Passworder.importVaultKey(vaultKeyBytes);
    } catch {
      throw new PublicError('Invalid password');
    }
  }

  static async spawn(
    walletType: WalletType,
    password: string,
    mnemonic?: string,
    ownMnemonic?: boolean,
    guardianEndpoint?: string,
    options?: VaultSpawnOptions
  ): Promise<Vault> {
    console.log('Spawning new vault with wallet type', walletType);
    let spawned: Vault | undefined;
    // Set once commit starts: before this point, pre-commit rejections leave any existing wallet untouched.
    let protectorInstalled = false;
    return withError('Failed to create wallet', async (): Promise<Vault> => {
      console.log('[Vault.spawn] Step 1: generating vault key...');
      // Generate random vault key (256-bit)
      const vaultKeyBytes = Passworder.generateVaultKey();
      const vaultKey = await Passworder.importVaultKey(vaultKeyBytes);
      console.log('[Vault.spawn] Step 2: vault key generated');

      const resolvedMnemonic = mnemonic || generateMnemonic();

      // Validate and encrypt the protector payload in memory BEFORE touching storage or realm keystore.
      const preparedProtector = await prepareVaultProtector(vaultKeyBytes, password);

      const hdAccIndex = 0;
      const walletSeed = deriveClientSeed(resolvedMnemonic, {
        keyDerivation: NEW_ACCOUNT_KEY_DERIVATION,
        walletType,
        authScheme: NEW_ACCOUNT_AUTH_SCHEME,
        hdIndex: hdAccIndex
      });

      console.log('[Vault.spawn] Step 5: getting miden client...');
      // Under a labelled hold: a first creation fetches genesis and can park, and this
      // flow rides the accounts write queue, so the hold's ceiling is what bounds it.
      // Released before the recovery scan below, which takes the mutex per match (#878).
      let midenClient = await withWasmClientLock(async () => getMidenClient(), { label: 'spawn-client-build' });
      // Spawn holds this reference across long unlocked stretches (a guardian
      // recovery probes up to 20 HD indices on-chain), and lock recovery can
      // dispose the singletons from a timer or an error listener at any point in
      // between — leaving a terminated client whose every call throws. Re-resolve
      // rather than call into a corpse (#775).
      const liveClient = async () => {
        if (midenClient.isDisposed) midenClient = await getMidenClient();
        return midenClient;
      };
      console.log('[Vault.spawn] Step 6: client ready, network:', midenClient.network, 'ownMnemonic:', ownMnemonic);

      const isGuardianRecovery = walletType === WalletType.Guardian && ownMnemonic && midenClient.network !== 'mock';
      const resolvedGuardianEndpoint = guardianEndpoint ?? getEffectiveDefaultGuardianEndpoint();

      type SpawnedAccount = {
        accountId: string;
        hdIndex: number;
        authScheme: AuthScheme;
        keyDerivation: KeyDerivation;
        guardianKeys?: CreatedGuardianKeys;
        guardianEndpoint?: string;
        guardianWalletAuthScheme?: AuthScheme;
        recoveredCold?: { coldPublicKey: string; coldSecretKeyHex: string };
      };

      let preparedSeedRecovery: PreparedGuardianSeedRecovery | undefined;
      let preparedWalletSeedRecovery: PreparedWalletSeedRecovery | undefined;
      let guardianCreateKey: GuardianCreateKey | undefined;
      let createdAccounts: SpawnedAccount[];

      try {
        // Pre-commit validation & remote lookups (ZERO storage wipes / DB writes until commit passes).
        if (isGuardianRecovery) {
          console.log('[Vault.spawn] Step 7a: pre-commit scanning Guardian accounts...');
          const deriveColdSeed = makeColdSeedDeriver(resolvedMnemonic, WalletType.Guardian);
          preparedSeedRecovery = await (async () =>
            (await liveClient()).prepareGuardianRecoveryBySeed(deriveColdSeed, resolvedGuardianEndpoint))().catch(
            mapGuardianRecoveryError
          );

          await options?.checkAccountsAdmitted?.(preparedSeedRecovery.accountIds);
        } else if (walletType === WalletType.Guardian) {
          // Pre-fetch guardian create key before wiping any existing wallet (#1207 + #2360).
          guardianCreateKey = await fetchGuardianCreateKey(guardianEndpoint);
        } else if (ownMnemonic && midenClient.network !== 'mock') {
          // Derive deterministic accountId in memory + probe read-only before wiping existing wallet.
          preparedWalletSeedRecovery = await (async () =>
            (await liveClient()).prepareWalletSeedRecovery(walletType, walletSeed, NEW_ACCOUNT_AUTH_SCHEME))().catch(
            mapGuardianRecoveryError
          );

          await options?.checkAccountsAdmitted?.([preparedWalletSeedRecovery.accountId]);
        }

        // COMMIT POINT: pre-commit validation succeeded. Notify pending-admission guard, take over
        // the realm's insert-key sink (#878), wipe old storage, and save the prepared protector.
        await options?.onBeforeCommit?.();
        spawned = new Vault(vaultKey);
        console.log('[Vault.spawn] Step 3: clearing storage...');
        await clearStorage(true, SETUP_WIPE_KEPT_KEYS);
        console.log('[Vault.spawn] Step 4: storage cleared');
        protectorInstalled = true;
        await savePlain(preparedProtector.storageKey, preparedProtector.value);

        if (isGuardianRecovery) {
          const recovered = await (async () =>
            (await liveClient()).adoptPreparedGuardianSeedRecovery(preparedSeedRecovery!))().catch(
            mapGuardianRecoveryError
          );
          // One recovery can match the same account at more than one HD index.
          // Keep the first (lowest-index) match; the vault holds one record per account.
          const seen = new Set<string>();
          const uniqueRecovered = recovered.filter(r => {
            if (seen.has(r.accountId)) return false;
            seen.add(r.accountId);
            return true;
          });
          createdAccounts = uniqueRecovered.map(r => ({
            accountId: r.accountId,
            hdIndex: r.hdIndex,
            authScheme: NEW_ACCOUNT_AUTH_SCHEME,
            guardianWalletAuthScheme: r.guardianWalletAuthScheme,
            keyDerivation: NEW_ACCOUNT_KEY_DERIVATION,
            // Recovery is scoped to a single operator endpoint, so every adopted
            // account is registered with the same endpoint we looked up against.
            guardianEndpoint: resolvedGuardianEndpoint,
            recoveredCold: { coldPublicKey: r.coldPublicKey, coldSecretKeyHex: r.coldSecretKeyHex }
          }));
        } else {
          console.log('[Vault.spawn] Step 7b: acquiring WASM client lock for create/import path...');
          const created = await withWasmClientLock(
            async (
              hold
            ): Promise<{
              accountId: string;
              accAuthScheme: AuthScheme;
              keyDerivation: KeyDerivation;
              guardianKeys?: CreatedGuardianKeys;
              guardianEndpoint?: string;
              guardianRegistration?: PendingGuardianRegistration;
            }> => {
              const client = await liveClient();
              assertWasmHoldCurrent(hold, 'in Vault.spawn after the client build');
              if (guardianCreateKey) {
                console.log('[Vault.spawn] Step 8: syncing state then creating Guardian account...');
                await client.syncState();
                assertWasmHoldCurrent(hold, 'in Vault.spawn after the guardian-path sync');
                const result = await client.createGuardianMidenWallet(walletSeed, guardianCreateKey, step =>
                  assertWasmHoldCurrent(hold, 'in Vault.spawn during Guardian creation', step)
                );
                return {
                  accountId: result.accountId,
                  accAuthScheme: NEW_ACCOUNT_AUTH_SCHEME,
                  keyDerivation: NEW_ACCOUNT_KEY_DERIVATION,
                  guardianKeys: result.keys,
                  guardianEndpoint: result.guardianEndpoint,
                  guardianRegistration: result.registration
                };
              }

              if (preparedWalletSeedRecovery?.foundOnChain) {
                assertWasmHoldCurrent(hold, 'in Vault.spawn before the account import');
                console.log('[Vault.spawn] Step 8a: importing existing on-chain account...');
                return {
                  accountId: await client.importPublicMidenWalletFromSeed(walletSeed, NEW_ACCOUNT_AUTH_SCHEME),
                  accAuthScheme: NEW_ACCOUNT_AUTH_SCHEME,
                  keyDerivation: NEW_ACCOUNT_KEY_DERIVATION
                };
              }
              assertWasmHoldCurrent(hold, 'in Vault.spawn before the pre-create sync');
              console.log('[Vault.spawn] Step 8b: syncing state...');
              try {
                await client.syncState();
              } catch (error) {
                if (midenClient.network !== 'mock') throw error;
                console.warn('[Vault.spawn] mock sync failed; creating the account anyway', error);
              }
              assertWasmHoldCurrent(hold, 'in Vault.spawn before the wallet create');
              console.log('[Vault.spawn] Step 9: creating miden wallet...');
              const id = await client.createMidenWallet(walletType, walletSeed, NEW_ACCOUNT_AUTH_SCHEME);
              return {
                accountId: id,
                accAuthScheme: NEW_ACCOUNT_AUTH_SCHEME,
                keyDerivation: NEW_ACCOUNT_KEY_DERIVATION
              };
            },
            { label: 'vault-spawn' }
          );
          if (created.guardianRegistration) await registerGuardianAccount(created.guardianRegistration);
          createdAccounts = [
            {
              accountId: created.accountId,
              hdIndex: hdAccIndex,
              authScheme: created.accAuthScheme,
              keyDerivation: created.keyDerivation,
              guardianKeys: created.guardianKeys,
              guardianEndpoint: created.guardianEndpoint
            }
          ];
        }
      } catch (error) {
        if (!isWasmTrap(error) && !isWasmClientPoisonedError(error)) {
          preparedSeedRecovery?.dispose();
        }
        throw error;
      }

      // Derive the EVM keys and relay addresses for the HD accounts.
      // Save the addresses on the accounts and encrypt the EVM keys below.
      const evmKeys = new Map<number, { address: Hex; privateKeyHex: Hex; relayAddress: Hex }>();
      for (const c of createdAccounts) {
        const evmKey = deriveEvmKeyPair(resolvedMnemonic, walletType, c.hdIndex);
        evmKeys.set(c.hdIndex, { ...evmKey, relayAddress: relayEvmAddressOf(evmKey.privateKeyHex) });
      }

      const initialAccounts: WalletAccount[] = createdAccounts.map(
        (c, idx): WalletAccount => ({
          publicKey: c.accountId,
          name: getMessage('defaultAccountName', { accountNumber: String(idx + 1) }),
          isPublic: walletType === WalletType.OnChain,
          type: walletType,
          hdIndex: c.hdIndex,
          authScheme: c.authScheme,
          keyDerivation: c.keyDerivation,
          evmAddress: evmKeys.get(c.hdIndex)?.address,
          relayEvmAddress: evmKeys.get(c.hdIndex)?.relayAddress,
          ...(c.guardianEndpoint && { guardianEndpoint: c.guardianEndpoint }),
          ...(c.guardianWalletAuthScheme && { guardianWalletAuthScheme: c.guardianWalletAuthScheme }),
          ...(c.guardianKeys && {
            hotPublicKey: c.guardianKeys.hotPublicKey,
            coldPublicKey: c.guardianKeys.coldPublicKey
          }),
          ...(c.recoveredCold && {
            coldPublicKey: c.recoveredCold.coldPublicKey,
            requiresHotKeyRotation: true,
            hotKeyRotationRequest: uuid(),
            guardianNoteRecoveryPending: true
          })
        })
      );

      await encryptAndSaveMany(
        [
          [checkStrgKey, generateCheck()],
          [mnemonicStrgKey, resolvedMnemonic],
          ...createdAccounts.map(c => [accPubKeyStrgKey(c.accountId), c.accountId] as [string, string]),
          [accountsStrgKey, initialAccounts]
        ],
        vaultKey
      );
      for (const c of createdAccounts) {
        const evmKey = evmKeys.get(c.hdIndex);
        if (evmKey) {
          await persistEvmKey(vaultKey, evmKey.address, evmKey.privateKeyHex);
        }
        if (c.guardianKeys) {
          await persistGuardianKeys(vaultKey, c.guardianKeys);
        }
        if (c.recoveredCold) {
          await persistRecoveredGuardianColdKey(
            vaultKey,
            c.recoveredCold.coldPublicKey,
            c.recoveredCold.coldSecretKeyHex
          );
        }
      }
      await savePlain(currentAccPubKeyStrgKey, initialAccounts[0]!.publicKey);
      await savePlain(ownMnemonicStrgKey, ownMnemonic ?? false);

      // The instance constructed when its key was made, so the caller need not unlock() separately.
      return spawned;
    }).catch(async error => {
      await undoRejectedSpawn(spawned, protectorInstalled, 'spawn');
      throw error;
    });
  }

  /**
   * Spawn a wallet from existing Guardian hot and EVM private keys — the seed-less
   * import flow. Pre-commit lookup/verification runs BEFORE storage is cleared so
   * invalid keys, unreachable Guardian endpoints, rotated-out keys, or unadmitted
   * mainnet accounts leave any existing wallet intact.
   */
  static async spawnFromHotKey(
    password: string | undefined,
    keyPairPayload: string,
    guardianEndpoint?: string,
    options?: VaultSpawnOptions
  ): Promise<Vault> {
    let spawned: Vault | undefined;
    // Set once commit starts: any pre-commit failure leaves existing wallet storage untouched.
    let protectorInstalled = false;
    return withError('Failed to import wallet from key', async (): Promise<Vault> => {
      const pair = parsePrivateKeyPair(keyPairPayload);
      if (!pair) throw new PublicError(getMessage('importHotKeyInvalid'));
      const evmPrivateKey: Hex = `0x${pair.evmPrivateKey}`;
      const evmAccount = privateKeyToAccount(evmPrivateKey);
      const relayEvmAddress = relayEvmAddressOf(evmPrivateKey);
      const vaultKeyBytes = Passworder.generateVaultKey();
      const vaultKey = await Passworder.importVaultKey(vaultKeyBytes);

      // Validate + canonicalize the pasted key BEFORE any storage wipe or network work.
      const [{ deserializeHotSecretKey }] = await Promise.all([import('../guardian/hot-key-import'), getWasmOrThrow()]);
      const { hotPublicKey, hotSecretKeyHex } = await withWasmClientLock(async () => {
        let secretKey: AuthSecretKey;
        try {
          secretKey = deserializeHotSecretKey(pair.hotPrivateKey);
        } catch (error) {
          rethrowTrapOrKill(error);
          throw new PublicError(getMessage('importHotKeyInvalid'));
        }
        return readWasmHandle(secretKey, key =>
          readWasmHandle(key.publicKey(), pub => {
            const hotPublicKey = Buffer.from(pub.serialize().slice(1)).toString('hex');
            if (detectAuthScheme(key) !== walletSignerScheme(hotPublicKey)) {
              throw new PublicError(getMessage('importHotKeyWrongScheme'));
            }
            return { hotPublicKey, hotSecretKeyHex: Buffer.from(key.serialize()).toString('hex') };
          })
        );
      });

      const preparedProtector = await prepareVaultProtector(vaultKeyBytes, password);

      let midenClient = await withWasmClientLock(async () => getMidenClient(), { label: 'spawn-hot-key-client-build' });
      const liveClient = async () => {
        if (midenClient.isDisposed) midenClient = await getMidenClient();
        return midenClient;
      };

      const resolvedGuardianEndpoint = guardianEndpoint ?? getEffectiveDefaultGuardianEndpoint();
      let preparedHotKeyRecovery: PreparedGuardianHotKeyRecovery | undefined;
      let recovered: { accountId: string; hotPublicKey: string; guardianWalletAuthScheme?: AuthScheme }[];
      let hotCiphertext: string;

      try {
        preparedHotKeyRecovery = await (async () =>
          (await liveClient()).prepareGuardianRecoveryByHotKey(hotSecretKeyHex, resolvedGuardianEndpoint))().catch(
          mapGuardianRecoveryError
        );

        await options?.checkAccountsAdmitted?.(preparedHotKeyRecovery.accountIds);
        hotCiphertext = await restoredEverydayCiphertext(hotPublicKey, hotSecretKeyHex);

        // COMMIT POINT: paste validation, protector setup, Guardian lookup, and admission check passed.
        await options?.onBeforeCommit?.();
        spawned = new Vault(vaultKey);
        await clearStorage(true, SETUP_WIPE_KEPT_KEYS);
        protectorInstalled = true;
        await savePlain(preparedProtector.storageKey, preparedProtector.value);

        recovered = await (async () =>
          (await liveClient()).adoptPreparedGuardianHotKeyRecovery(preparedHotKeyRecovery!))().catch(
          mapGuardianRecoveryError
        );
      } catch (err) {
        if (!isWasmTrap(err) && !isWasmClientPoisonedError(err)) {
          preparedHotKeyRecovery?.dispose();
        }
        throw err;
      }

      const initialAccounts: WalletAccount[] = recovered.map(
        (r, idx): WalletAccount => ({
          publicKey: r.accountId,
          name: getMessage('defaultAccountName', { accountNumber: String(idx + 1) }),
          isPublic: false,
          type: WalletType.Guardian,
          hdIndex: -1,
          authScheme: NEW_ACCOUNT_AUTH_SCHEME,
          ...(r.guardianWalletAuthScheme && { guardianWalletAuthScheme: r.guardianWalletAuthScheme }),
          hotPublicKey: r.hotPublicKey,
          guardianEndpoint: resolvedGuardianEndpoint,
          guardianNoteRecoveryPending: true,
          evmAddress: evmAccount.address,
          relayEvmAddress
          // Deliberately ABSENT: coldPublicKey (not derivable without the
          // seed; its absence is the "no recovery capability" marker the UI
          // gates on), requiresHotKeyRotation (see the method doc).
        })
      );

      await encryptAndSaveMany(
        [
          [checkStrgKey, generateCheck()],
          ...recovered.map(r => [accPubKeyStrgKey(r.accountId), r.accountId] as [string, string]),
          [accountsStrgKey, initialAccounts]
        ],
        vaultKey
      );
      await spawned.persistNewHotKey(hotPublicKey, hotCiphertext);
      await persistEvmKey(vaultKey, evmAccount.address, evmPrivateKey);
      await savePlain(currentAccPubKeyStrgKey, initialAccounts[0]!.publicKey);
      await savePlain(ownMnemonicStrgKey, true);

      return spawned;
    }).catch(async error => {
      await undoRejectedSpawn(spawned, protectorInstalled, 'spawnFromHotKey');
      throw error;
    });
  }

  static async spawnFromMidenClient(
    password: string,
    mnemonic: string,
    walletAccounts: WalletAccount[],
    importedAccounts: ImportedAccountBackup[]
  ): Promise<Vault> {
    let spawned: Vault | undefined;
    // The protector has to exist before the keystore inserts, but everything else
    // that makes the vault real is written only after the validation below. This
    // records that a rejection downstream has a protector to undo.
    let protectorInstalled = false;
    return withError('Failed to spawn from miden client', async (): Promise<Vault> => {
      // The export path names why it refused; a restore that refuses is read
      // from the same logs, so it names its reason too. No secret, commitment or
      // key material is logged, only which check fired.
      const failMalformedImport = (reason: string, cause?: unknown): never => {
        console.error('[walletRestore] rejected: malformed imported account data:', reason, cause ?? '');
        throw new PublicError('Encrypted file contains malformed imported account data');
      };
      const failMissingImport = (reason: string): never => {
        console.error('[walletRestore] rejected: missing imported account data:', reason);
        throw new PublicError('Encrypted file is missing imported account data');
      };
      const failMismatchedImport = (reason: string): never => {
        console.error('[walletRestore] rejected: imported secret does not match its account:', reason);
        throw new PublicError('Encrypted file imported account secret does not match its account');
      };
      const importedWalletAccounts = walletAccounts.filter(account => account.hdIndex < 0);
      // A phrase that is present has to be a real one, and no phrase is legal only
      // when no account needs one. The restore derives HD keys from the seed,
      // so an empty phrase with an HD account present would derive that key from
      // mnemonicToSeedSync(''), a fixed value, while the wallet presented the
      // account as ordinary. Checked once, before any WASM or keystore work.
      if (mnemonic !== '' && !MNEMONIC_PATTERN.test(mnemonic)) {
        failMalformedImport('seed-phrase-not-a-real-phrase');
      }
      if (mnemonic === '' && walletAccounts.some(account => account.hdIndex >= 0)) {
        failMalformedImport('hd-account-without-seed');
      }
      if (importedAccounts.length < importedWalletAccounts.length) failMissingImport('fewer-imports-than-accounts');
      if (importedAccounts.length > importedWalletAccounts.length) failMalformedImport('more-imports-than-accounts');
      for (let index = 0; index < importedAccounts.length; index++) {
        const backup = importedAccounts[index]!;
        const commitment = normalizeBackupHex(backup.publicKeyCommitment);
        const secretKeyHex = normalizeBackupHex(backup.secretKeyHex);
        if (
          commitment.length === 0 ||
          commitment.length > 32_768 ||
          commitment.length % 2 !== 0 ||
          !/^[0-9a-f]+$/.test(commitment) ||
          secretKeyHex.length === 0 ||
          secretKeyHex.length > 32_768 ||
          secretKeyHex.length % 2 !== 0 ||
          !/^[0-9a-f]+$/.test(secretKeyHex) ||
          (backup.authScheme !== 'falcon' && backup.authScheme !== 'ecdsa')
        ) {
          failMalformedImport('import-field-shape');
        }
        const matchingWalletAccounts = importedWalletAccounts.filter(account =>
          sameWalletAccountId(account.publicKey, backup.accountId)
        );
        if (matchingWalletAccounts.length === 0) failMismatchedImport('no-account-for-import');
        if (matchingWalletAccounts.length > 1) failMalformedImport('several-accounts-for-import');
        const duplicatesPrevious = importedAccounts.slice(0, index).some(previous => {
          return (
            sameWalletAccountId(previous.accountId, backup.accountId) ||
            normalizeBackupHex(previous.publicKeyCommitment) === commitment ||
            normalizeBackupHex(previous.secretKeyHex) === secretKeyHex
          );
        });
        if (duplicatesPrevious) {
          failMalformedImport('duplicate-import-entry');
        }
      }

      if (walletAccounts.length === 0) {
        throw new PublicError('Encrypted file contains no restorable accounts');
      }

      // Generate random vault key (256-bit)
      const vaultKeyBytes = Passworder.generateVaultKey();
      const vaultKey = await Passworder.importVaultKey(vaultKeyBytes);
      // Validate and encrypt the protector payload in memory BEFORE touching storage or realm keystore.
      const preparedProtector = await prepareVaultProtector(vaultKeyBytes, password);

      // Constructed as soon as the key exists: the constructor installs the realm's
      // insert-key sink, and the restore below already inserts the derived secrets (#878).
      spawned = new Vault(vaultKey);

      // Keeps a mainnet setup's pending-admission marker, as `spawn`'s wipe does.
      await clearStorage(false, SETUP_WIPE_KEPT_KEYS);
      protectorInstalled = true;
      await savePlain(preparedProtector.storageKey, preparedProtector.value);

      // A Guardian account's cold key comes back from the phrase and its state from the dump.
      // The everyday key never travels in a file, so each lands in the recovered shape.
      const restoredGuardianColdKeys = new Map<string, { coldPublicKey: string; coldSecretKeyHex: string }>();
      // Wrap WASM client operations in a lock to prevent concurrent access
      await withWasmClientLock(
        async hold => {
          const midenClient = await getMidenClient();
          // The client build can park (a genesis fetch against a slow node); a
          // watchdog eviction during it hands the mutex to a successor, and the
          // reads below would then be a second borrow of a client somebody else
          // is inside. Every guard in this restore is pre-write for the account
          // it protects, and a rejected spawn never publishes its partial state.
          assertWasmHoldCurrent(hold, 'in spawnFromMidenClient after the client build');
          const accountHeaders = await midenClient.getAccounts();
          assertWasmHoldCurrent(hold, 'in spawnFromMidenClient after the account list read');
          const preparedKeys: Array<{
            accountId: ReturnType<(typeof accountHeaders)[number]['id']>;
            imported: boolean;
            secretKey: AuthSecretKey;
          }> = [];
          const validatedImportedAccountIds: string[] = [];

          // Have to do this sequentially else the wasm fails
          for (const accountHeader of accountHeaders) {
            // An eviction during an account read must stop before any value
            // borrowed from that account is inspected.
            assertWasmHoldCurrent(hold, 'in spawnFromMidenClient before an account read');
            const account = await midenClient.getAccount(getBech32AddressFromAccountId(accountHeader.id()));
            // Before touching the returned Account: `isFaucet()`/`id()` are WASM
            // calls on an object borrowed from the client's RefCell, so reading
            // them after an eviction is the double borrow, not merely a stale read.
            assertWasmHoldCurrent(hold, 'in spawnFromMidenClient after an account read');
            if (!account || account.isFaucet()) {
              continue;
            }
            const accountId = account.id();
            const accountAddress = getBech32AddressFromAccountId(accountId);
            const walletAccount = walletAccounts.find(wa => sameWalletAccountId(wa.publicKey, accountAddress));
            if (!walletAccount) {
              // Account exists in the restored miden-client DB but has no
              // matching `WalletAccount` entry. The complete imported-account
              // check below rejects any owned omission.
              // A hot-key Guardian's row lands here by design: the exporter leaves its
              // record out (isExcludedFromWalletFile), so refusing it refuses the file.
              continue;
            }
            if (walletAccount.hdIndex < 0) {
              if (!walletAccount.isPublic || walletAccount.type !== WalletType.OnChain)
                failMismatchedImport('not-public-onchain');
              const backup = importedAccounts.find(item =>
                sameWalletAccountId(item.accountId, walletAccount.publicKey)
              );
              const restoredBackup = backup ?? failMissingImport('no-import-for-account');
              if (!sameWalletAccountId(restoredBackup.accountId, accountAddress))
                failMismatchedImport('account-id-mismatch');
              const commitments = resolvePublicKeyCommitments(account);
              if (commitments.length !== 1) failMismatchedImport('commitment-count');
              const publicKeyCommitment = normalizeBackupHex(commitments[0]!.toHex());
              if (publicKeyCommitment !== normalizeBackupHex(restoredBackup.publicKeyCommitment)) {
                failMismatchedImport('commitment-mismatch');
              }

              let secretKey: AuthSecretKey;
              try {
                secretKey = AuthSecretKey.deserialize(
                  new Uint8Array(Buffer.from(normalizeBackupHex(restoredBackup.secretKeyHex), 'hex'))
                );
              } catch (cause) {
                rethrowTrapOrKill(cause);
                failMalformedImport('secret-deserialize', cause);
              }
              if (
                detectAuthScheme(secretKey!) !== restoredBackup.authScheme ||
                walletAccount.authScheme !== restoredBackup.authScheme ||
                normalizeBackupHex(secretKey!.publicKey().toCommitment().toHex()) !== publicKeyCommitment ||
                !sameWalletAccountId(
                  getBech32AddressFromAccountId(buildImportedAccount(secretKey!).id()),
                  accountAddress
                )
              ) {
                failMismatchedImport('binding-mismatch');
              }
              preparedKeys.push({ accountId, imported: true, secretKey: secretKey! });
              validatedImportedAccountIds.push(walletAccount.publicKey);
              continue;
            }
            const scheme = walletAccount.guardianWalletAuthScheme ?? walletAccount.authScheme;
            const walletSeed = deriveClientSeed(mnemonic, {
              keyDerivation: NEW_ACCOUNT_KEY_DERIVATION,
              walletType: walletAccount.type,
              authScheme: scheme,
              hdIndex: walletAccount.hdIndex
            });
            const secretKey = authSecretKeyFromSeed(scheme, walletSeed);
            walletSeed.fill(0);
            if (walletAccount.type === WalletType.Guardian) {
              // The phrase has to derive the cold signer the restored account names on chain, else the
              // file and the phrase belong to different wallets and nothing would ever sign.
              if (walletAccount.authScheme !== 'ecdsa') failMismatchedImport('guardian-auth-scheme');
              // The derived cold key must be a member of the signer set. Its slot is not
              // fixed: a membership change moves the slots.
              const derivedPublicKey = secretKey.publicKey();
              const derivedCommitment = derivedPublicKey.toCommitment();
              const coldPublicKey = Buffer.from(derivedPublicKey.serialize().slice(1)).toString('hex');
              const matchesChain = hasSignerCommitment(account, derivedCommitment.toHex());
              derivedCommitment.free();
              derivedPublicKey.free();
              if (
                !matchesChain ||
                (walletAccount.coldPublicKey !== undefined && walletAccount.coldPublicKey !== coldPublicKey)
              ) {
                failMismatchedImport('guardian-cold-key-mismatch');
              }
              restoredGuardianColdKeys.set(walletAccount.publicKey, {
                coldPublicKey,
                coldSecretKeyHex: Buffer.from(secretKey.serialize()).toString('hex')
              });
            }
            preparedKeys.push({ accountId, imported: false, secretKey });
          }

          // An account the file lists with no state in its dump would be a Guardian account with nothing to sign.
          for (const walletAccount of walletAccounts) {
            if (
              walletAccount.type === WalletType.Guardian &&
              walletAccount.hdIndex >= 0 &&
              !restoredGuardianColdKeys.has(walletAccount.publicKey)
            ) {
              failMissingImport('guardian-state-missing');
            }
          }

          if (
            validatedImportedAccountIds.length !== importedWalletAccounts.length ||
            importedWalletAccounts.some(
              walletAccount =>
                !validatedImportedAccountIds.some(accountId => sameWalletAccountId(accountId, walletAccount.publicKey))
            )
          ) {
            failMissingImport('unvalidated-imported-account');
          }

          for (const prepared of preparedKeys) {
            assertWasmHoldCurrent(hold, 'in spawnFromMidenClient before a keystore insert');
            try {
              await midenClient.client.keystore.insert(prepared.accountId, prepared.secretKey);
            } catch (error) {
              if (prepared.imported && !isWasmClientPoisonedError(error)) {
                // Every other refusal in this function names its reason in the log
                // through the fail* helpers. This one replaces the SDK's error with
                // a generic one, so without this line the single failure that is the
                // wallet's fault rather than the file's leaves nothing behind. The
                // secret itself is never logged, only the cause.
                console.error('[walletRestore] rejected: imported secret insert failed:', error);
                throw new PublicError('Failed to restore imported account secret');
              }
              throw error;
            }
            assertWasmHoldCurrent(hold, 'in spawnFromMidenClient after a keystore insert');
          }
        },
        { label: 'vault-spawn-from-client' }
      );

      // Stamp wallet-derived EVM identities for HD accounts and persist their
      // encrypted key blobs (the encrypted file carries account records only, so
      // blobs must be re-derived on every import). A file with no phrase carries
      // no HD account - the guard above refuses that pairing - so this loop simply
      // has nothing to derive in that case.
      // The relay address is never read from the file: an HD account gets the one its re-derived EVM key gives, and
      // an imported account, which has no stored EVM key, gets none.
      const accountsToSave: WalletAccount[] = [];
      for (const { relayEvmAddress: _fileRelayAddress, ...wa } of walletAccounts) {
        if (wa.hdIndex < 0) {
          accountsToSave.push(wa);
          continue;
        }
        const evmKey = deriveEvmKeyPair(mnemonic, wa.type, wa.hdIndex);
        const relayEvmAddress = relayEvmAddressOf(evmKey.privateKeyHex);
        await persistEvmKey(vaultKey, evmKey.address, evmKey.privateKeyHex);
        const cold = restoredGuardianColdKeys.get(wa.publicKey);
        if (!cold) {
          accountsToSave.push({ ...wa, evmAddress: evmKey.address, relayEvmAddress });
          continue;
        }
        await persistRecoveredGuardianColdKey(vaultKey, cold.coldPublicKey, cold.coldSecretKeyHex);
        // The same shape a seed recovery leaves: no everyday key until one is rotated in or imported.
        const { hotPublicKey: _lostHotKey, ...withoutHotKey } = wa;
        accountsToSave.push({
          ...withoutHotKey,
          evmAddress: evmKey.address,
          relayEvmAddress,
          coldPublicKey: cold.coldPublicKey,
          requiresHotKeyRotation: true,
          hotKeyRotationRequest: uuid(),
          guardianNoteRecoveryPending: true
        });
      }

      await encryptAndSaveMany(
        [
          [checkStrgKey, generateCheck()],
          [mnemonicStrgKey, mnemonic],
          [accountsStrgKey, accountsToSave]
        ],
        vaultKey
      );
      await savePlain(currentAccPubKeyStrgKey, accountsToSave[0]!.publicKey);
      // A restore from a file with no phrase does not own a mnemonic, and saying it
      // does offers the user a reveal and a backup that can only ever fail.
      await savePlain(ownMnemonicStrgKey, mnemonic !== '');

      return spawned;
    }).catch(async error => {
      await undoRejectedSpawn(spawned, protectorInstalled, 'spawnFromMidenClient');
      throw error;
    });
  }

  static async getCurrentAccountPublicKey() {
    return await getPlain<string>(currentAccPubKeyStrgKey);
  }

  async fetchSettings(): Promise<WalletSettings> {
    return withError('Failed to fetch settings', async () => {
      if (!(await isStored(settingsStrgKey))) return DEFAULT_SETTINGS;
      const settings = await fetchAndDecryptOne<WalletSettings>(settingsStrgKey, this.vaultKey);
      return { ...DEFAULT_SETTINGS, ...settings };
    });
  }

  async createHDAccount(walletType: WalletType, name?: string): Promise<WalletAccount[]> {
    return withError('Failed to create account', async () => {
      // TODO: Accept temporary seed input when account creation is available.
      // Load-bearing for the encrypted-file restore too: a file whose accounts are
      // all imported stores an EMPTY mnemonic, which this reports as 'unavailable'.
      // Without the refusal the derivation below would run mnemonicToSeedSync(''),
      // the same fixed value on every device, and the new account's key would not
      // be secret.
      if ((await this.fetchSeedPhraseStatus()) !== 'stored')
        throw new PublicError(getMessage('seedRequiredForAccountCreation'));
      console.log('[Vault.createHDAccount] Step 1: start, walletType =', walletType);
      const [mnemonic, allAccounts] = await Promise.all([
        fetchAndDecryptOne<string>(mnemonicStrgKey, this.vaultKey),
        this.fetchAccounts()
      ]);
      console.log('[Vault.createHDAccount] Step 2: mnemonic + accounts loaded, count =', allAccounts.length);

      const isOwnMnemonic = await this.isOwnMnemonic();
      console.log('[Vault.createHDAccount] Step 3: isOwnMnemonic =', isOwnMnemonic);

      let hdAccIndex;
      let accounts;
      if (walletType === WalletType.OnChain) {
        accounts = allAccounts.filter(acc => acc.isPublic);
      } else {
        accounts = allAccounts.filter(acc => !acc.isPublic);
      }
      hdAccIndex = accounts.length;
      console.log('[Vault.createHDAccount] Step 4: hdAccIndex =', hdAccIndex);

      const walletSeed = deriveClientSeed(mnemonic, {
        keyDerivation: NEW_ACCOUNT_KEY_DERIVATION,
        walletType,
        authScheme: NEW_ACCOUNT_AUTH_SCHEME,
        hdIndex: hdAccIndex
      });

      // A second Guardian account must bind to the SAME operator endpoint as the
      // wallet's existing Guardian account(s): source it from a sibling's
      // per-account `guardianEndpoint` via resolveGuardianEndpoint. undefined when
      // there is no existing Guardian account, in which case fetchGuardianCreateKey
      // binds to the network default.
      const existingGuardianAccount =
        walletType === WalletType.Guardian ? allAccounts.find(a => a.type === WalletType.Guardian) : undefined;
      const guardianEndpoint = existingGuardianAccount ? resolveGuardianEndpoint(existingGuardianAccount) : undefined;
      // Fetched with no hold, and registered after it, as in Vault.spawn (#1207). Its 429 waits are
      // long, so a lock that landed while this creation queued refuses it before the fetch, and one
      // that lands during a wait refuses it after that wait, as the hold's own check would.
      let guardianCreateKey: GuardianCreateKey | undefined;
      if (walletType === WalletType.Guardian) {
        this.assertRealmSinkIsMine();
        guardianCreateKey = await fetchGuardianCreateKey(guardianEndpoint, () => this.assertRealmSinkIsMine());
      }

      console.log('[Vault.createHDAccount] Step 5: seed derived, acquiring WASM lock');

      // Wrap WASM client operations in a lock to prevent concurrent access.
      // New accounts are created under NEW_ACCOUNT_AUTH_SCHEME and
      // NEW_ACCOUNT_KEY_DERIVATION. The import-from-seed path fires for
      // own-mnemonic wallets re-deriving an account this seed already created at
      // this index: `Vault.spawn` only restores index 0, so a multi-account wallet
      // reaches its later accounts through here.
      const newScheme: AuthScheme = NEW_ACCOUNT_AUTH_SCHEME;
      const created = await withWasmClientLock(
        async (
          hold
        ): Promise<{
          accountId: string;
          keyDerivation: KeyDerivation;
          guardianKeys?: CreatedGuardianKeys;
          guardianEndpoint?: string;
          guardianRegistration?: PendingGuardianRegistration;
        }> => {
          this.assertRealmSinkIsMine();
          console.log('[Vault.createHDAccount] Step 6: WASM lock acquired, getting client');
          const midenClient = await getMidenClient();
          // The client build is the only parking await before the create/import
          // calls below; a watchdog eviction during it hands the mutex to a
          // successor, and each of those calls would then be a second borrow of
          // a client somebody else is inside. Provably pre-write: no account
          // exists yet and every vault write happens after the lock releases.
          // (The catch below keeps its own corpse-guard for evictions DURING
          // the import, where the disposed/poisoned client reference is the
          // observable signal.)
          assertWasmHoldCurrent(hold, 'in createHDAccount after the client build');
          console.log('[Vault.createHDAccount] Step 7: client ready, network =', midenClient.network);

          if (guardianCreateKey) {
            console.log('[Vault.createHDAccount] Step 8: createGuardianMidenWallet');
            // Same re-check as Vault.spawn's: creation parks inside this hold.
            const result = await midenClient.createGuardianMidenWallet(walletSeed, guardianCreateKey, step =>
              assertWasmHoldCurrent(hold, 'in createHDAccount during Guardian creation', step)
            );
            return {
              accountId: result.accountId,
              keyDerivation: NEW_ACCOUNT_KEY_DERIVATION,
              guardianKeys: result.keys,
              guardianEndpoint: result.guardianEndpoint,
              guardianRegistration: result.registration
            };
          }

          if (isOwnMnemonic && walletType === WalletType.OnChain) {
            // Same guard as the `Vault.spawn` import: an eviction during the
            // import must not let it fall through to a fresh create.
            assertWasmHoldCurrent(hold, 'in createHDAccount before the import probe');
            try {
              console.log('[Vault.createHDAccount] Step 8a: probing the import');
              const accountId = await midenClient.importPublicMidenWalletFromSeed(walletSeed, NEW_ACCOUNT_AUTH_SCHEME);
              return { accountId, keyDerivation: NEW_ACCOUNT_KEY_DERIVATION };
            } catch (e) {
              // A lock-recovery eviction is not a "not on chain" answer either:
              // the outer caller has already been rejected, so falling through
              // would create a spurious empty account nobody is waiting for, on
              // a client recovery just replaced - the same fund-loss shape as
              // the network case below (issue #775).
              if (isWasmClientPoisonedError(e) || midenClient.isDisposed) {
                throw e;
              }
              // The node answered "no such account": a miss, and the only answer
              // that moves on to create-fresh. On a 0.16 node that answer carries
              // "RPC error", which the network check below would read as an outage (#1127).
              if (!isAccountNotFoundOnChainError(e)) {
                const reason = e instanceof Error ? e.message : String(e);
                // A network-unreachable import and a genuine "not on chain" miss are
                // different answers; swallowing both creates a fresh EMPTY wallet on a
                // transient node blip, hiding the user's real (correctly-seeded)
                // account - a fund-loss shape. Mirror the Vault.spawn guard:
                // connectivity aborts so the user can retry against a reachable node
                // (resilience gap 13).
                if (isLikelyNetworkError(e)) {
                  console.error('[Vault.createHDAccount] import could not reach the node', e);
                  throw new PublicError(
                    'Could not reach the Miden network to look up your account. Your recovery phrase is fine. ' +
                      `Please check your connection and try again. Details: ${reason}`
                  );
                }
                // Anything else says nothing about the chain; see the Vault.spawn import.
                console.error('[Vault.createHDAccount] the import probe failed', e);
                throw new PublicError(getMessage('createAccountLookupFailed', { reason }));
              }
              console.warn('[Vault.createHDAccount] no account on chain at this index', e);
            }
            console.warn('Seed not found on chain; creating a new wallet instead');
            assertWasmHoldCurrent(hold, 'in createHDAccount before the fresh create');
            const accountId = await midenClient.createMidenWallet(walletType, walletSeed, newScheme);
            return { accountId, keyDerivation: NEW_ACCOUNT_KEY_DERIVATION };
          }
          console.log('[Vault.createHDAccount] Step 8b: createMidenWallet');
          const id = await midenClient.createMidenWallet(walletType, walletSeed, newScheme);
          console.log('[Vault.createHDAccount] Step 9: createMidenWallet returned', id);
          return { accountId: id, keyDerivation: NEW_ACCOUNT_KEY_DERIVATION };
        },
        { label: 'vault-create-hd-account' }
      );
      // Before the account writes, as in Vault.spawn: a failed registration leaves the SDK account and
      // its cold key, but no entry in the vault's account list (harmless: the cold key is HD-derived
      // and a retry rewrites it).
      if (created.guardianRegistration) await registerGuardianAccount(created.guardianRegistration);
      const walletId = created.accountId;
      console.log('[Vault.createHDAccount] Step 10: walletId =', walletId);

      const accName = name || getNewAccountName(allAccounts);

      // Wallet-derived EVM identity. The guard at the top of this function refuses
      // a seedless vault outright, so there is no no-seed arm here: a stale comment
      // claiming this function tolerates an empty mnemonic is what let the Miden
      // derivation above go unguarded in the first place.
      const evmKey = deriveEvmKeyPair(mnemonic, walletType, hdAccIndex);

      const newAccount: WalletAccount = {
        type: walletType,
        name: accName,
        publicKey: walletId,
        isPublic: walletType === WalletType.OnChain,
        hdIndex: hdAccIndex,
        authScheme: newScheme,
        keyDerivation: created.keyDerivation,
        evmAddress: evmKey.address,
        relayEvmAddress: relayEvmAddressOf(evmKey.privateKeyHex),
        ...(created.guardianEndpoint && { guardianEndpoint: created.guardianEndpoint }),
        ...(created.guardianKeys && {
          hotPublicKey: created.guardianKeys.hotPublicKey,
          coldPublicKey: created.guardianKeys.coldPublicKey
        })
      };

      const newAllAcounts = concatAccount(allAccounts, newAccount);

      await encryptAndSaveMany(
        [
          [accPubKeyStrgKey(walletId), walletId],
          // Miden stores no private key or view key here (we dont store a pk, and a vk isnt a thing yet)
          [accountsStrgKey, newAllAcounts]
        ],
        this.vaultKey
      );
      if (created.guardianKeys) {
        await persistGuardianKeys(this.vaultKey, created.guardianKeys);
      }
      await persistEvmKey(this.vaultKey, evmKey.address, evmKey.privateKeyHex);

      return newAllAcounts;
    });
  }

  /**
   * Import an account from a raw hex-encoded auth secret key.
   *
   * Rebuilds a public wallet account deterministically from the secret
   * key (same auth component + `AccountBuilder` seed → same account id
   * across wallets), registers it with the miden client, and persists
   * the secret into the vault via the standard `keystore.insert` path
   * (which routes through `insertKeyCallbackWrapper`). Imported
   * accounts are tagged with `hdIndex: -1` since they are not derived
   * from the wallet mnemonic.
   *
   * Callers must serialize concurrent invocations (e.g. via the unlock
   * queue). The name-uniqueness check and accounts-list write are
   * separated by a WASM client call, so two parallel imports could
   * otherwise both pass the check and race the final save.
   */
  async importAccountFromPrivateKey(privateKeyHex: string, name?: string): Promise<WalletAccount[]> {
    return withError('Failed to import account from private key', async () => {
      const trimmed = privateKeyHex.trim();
      if (!isValidHex(trimmed) || trimmed.length > MAX_PRIVATE_KEY_HEX_LEN) {
        throw new PublicError('Private key must be valid even-length hex');
      }

      const userSuppliedName = name?.trim();
      if (userSuppliedName) {
        const existingAccounts = await this.fetchAccounts();
        if (existingAccounts.some(a => a.name === userSuppliedName)) {
          throw new PublicError('Account with same name already exists');
        }
      }

      const secretKeyBytes = new Uint8Array(Buffer.from(trimmed, 'hex'));

      const { publicKey, importedAuthScheme } = await withWasmClientLock(
        async hold => {
          this.assertRealmSinkIsMine();
          const midenClient = await getMidenClient();
          // The client build is the only parking await before the WASM work
          // below: the deserialize/builder chain is synchronous and runs straight
          // into the two inserts. Deliberately NO guard between accounts.insert
          // and keystore.insert — once the account row has landed, completing the
          // key write beats aborting (an account without its key cannot sign, and
          // this path has no way to re-attach one later).
          assertWasmHoldCurrent(hold, 'in importAccountFromPrivateKey after the client build');
          let secretKey: AuthSecretKey;
          try {
            secretKey = AuthSecretKey.deserialize(secretKeyBytes);
          } catch (error) {
            rethrowTrapOrKill(error);
            throw new PublicError('Invalid private key');
          }

          const detectedScheme = detectAuthScheme(secretKey);

          const account = buildImportedAccount(secretKey);
          await midenClient.client.accounts.insert({ account });
          await midenClient.client.keystore.insert(account.id(), secretKey);

          return {
            publicKey: getBech32AddressFromAccountId(account.id()),
            importedAuthScheme: detectedScheme
          };
        },
        { label: 'vault-import-private-key' }
      );

      // Re-read the accounts list AFTER the WASM lock released. The
      // pre-read above was only to validate a user-supplied name early;
      // re-reading here defends against any other writer (e.g. another
      // account-creating path) that slipped in while we were in WASM.
      // `concatAccount` below throws on duplicate bech32 id, so
      // re-importing the same key still fails cleanly.
      const allAccounts = await this.fetchAccounts();
      const accName = userSuppliedName || pickFreshAccountName(allAccounts);

      const newAccount: WalletAccount = {
        publicKey,
        name: accName,
        isPublic: true,
        type: WalletType.OnChain,
        hdIndex: -1,
        // Imported accounts inherit the scheme of the supplied private
        // key (Falcon-encoded keys → falcon, ECDSA-encoded → ecdsa).
        // Detected via the SDK's per-scheme accessors that throw on
        // type mismatch — see `detectAuthScheme`.
        authScheme: importedAuthScheme
      };

      const newAllAccounts = concatAccount(allAccounts, newAccount);

      await encryptAndSaveMany(
        [
          [accPubKeyStrgKey(publicKey), publicKey],
          [accountsStrgKey, newAllAccounts]
        ],
        this.vaultKey
      );

      return newAllAccounts;
    });
  }

  async importMnemonicAccount(_chainId: string, _mnemonic: string, _password?: string, _derivationPath?: string) {}

  async importFundraiserAccount(_chainId: string, _email: string, _password: string, _mnemonic: string) {}

  /**
   * Rename an account. `renamedAt` (unix ms) is the time of the rename that gives this name: now for a rename by
   * the user, or the rename time of a peer's backup entry. It is kept as `nameUpdatedAt`; without it the time of
   * the new name is unknown, and the account keeps no time.
   */
  async editAccountName(accPublicKey: string, name: string, renamedAt?: number) {
    return withError('Failed to edit account name', async () => {
      const allAccounts = await this.fetchAccounts();
      if (!allAccounts.some(acc => acc.publicKey === accPublicKey)) {
        throw new PublicError('Account not found');
      }

      if (allAccounts.some(acc => acc.publicKey !== accPublicKey && acc.name === name)) {
        throw new PublicError('Account with same name already exist');
      }

      const newAllAccounts = allAccounts.map(acc =>
        acc.publicKey === accPublicKey ? { ...acc, name, nameUpdatedAt: renamedAt } : acc
      );
      await encryptAndSaveMany([[accountsStrgKey, newAllAccounts]], this.vaultKey);

      const currentAccount = await this.getCurrentAccount();
      return { accounts: newAllAccounts, currentAccount };
    });
  }

  /**
   * Persist the hot key blob a replace-hot-key row minted (resolveRotationHotKey in transaction/index.ts).
   * Called BEFORE the rotation tx is submitted so the new ciphertext is durable
   * even if the app dies after submit but before complete — the on-chain account
   * state determines which hotPublicKey is canonical, and `swapHotKey` (called
   * from completeReplaceHotKeyTransaction) reconciles the WalletAccount pointer
   * against it. Old hot stays valid until rotation lands so this is idempotent.
   */
  async persistNewHotKey(newHotPubKey: string, newHotCiphertext: string) {
    return withError('Failed to persist new hot key', async () => {
      await encryptAndSaveMany(
        [
          [accAuthPubKeyStrgKey(newHotPubKey), newHotPubKey],
          [accAuthSecretKeyStrgKey(newHotPubKey), newHotCiphertext]
        ],
        this.vaultKey
      );
    });
  }

  async finalizeSignatureSwitch(transaction: ITransaction) {
    const action = getRecoveryAction(transaction);
    const accounts = await this.fetchAccounts();
    const account = accounts.find(acc => sameWalletAccountId(acc.publicKey, transaction.accountId));
    const { newHotPublicKey, newColdPublicKey } = transaction.extraInputs ?? {};
    if (
      action.type !== 'switch-signature-scheme' ||
      !action.newColdCommitment ||
      !action.newHotCommitment ||
      account?.type !== WalletType.Guardian ||
      !account.hotPublicKey ||
      !account.coldPublicKey ||
      typeof newHotPublicKey !== 'string' ||
      typeof newColdPublicKey !== 'string'
    ) {
      throw new PublicError(getMessage('recoveryActionUnavailable'));
    }
    const matches = (row: ITransaction) =>
      !row.restoredFromBackup &&
      (row.status === ITransactionStatus.GeneratingTransaction || row.status === ITransactionStatus.Unconfirmed) &&
      row.accountId === transaction.accountId &&
      row.extraInputs?.newHotPublicKey === newHotPublicKey &&
      row.extraInputs?.newColdPublicKey === newColdPublicKey &&
      JSON.stringify(getRecoveryAction(row)) === JSON.stringify(action);
    const pending = await Repo.transactions.get(transaction.id);
    if (!pending || !matches(pending)) throw new PublicError(getMessage('recoveryActionUnavailable'));

    const { targetScheme } = action;
    const oldScheme = targetScheme === 'falcon' ? 'ecdsa' : 'falcon';
    const currentScheme = account.guardianWalletAuthScheme ?? 'ecdsa';
    const swapped =
      currentScheme === targetScheme &&
      account.hotPublicKey === newHotPublicKey &&
      account.coldPublicKey === newColdPublicKey;
    const previous = pending.extraInputs?.previousWalletSigners;
    const oldHotPublicKey = previous?.hotPublicKey ?? account.hotPublicKey;
    const oldColdPublicKey = previous?.coldPublicKey ?? account.coldPublicKey;
    if (
      typeof oldHotPublicKey !== 'string' ||
      typeof oldColdPublicKey !== 'string' ||
      (swapped
        ? !previous
        : currentScheme !== oldScheme ||
          account.hotPublicKey !== oldHotPublicKey ||
          account.coldPublicKey !== oldColdPublicKey)
    ) {
      throw new PublicError(getMessage('recoveryActionUnavailable'));
    }

    const oldColdCommitment = await withWasmClientLock(async hold => {
      this.assertRealmSinkIsMine();
      const hot = await commitmentFromPublicKeyHex(oldHotPublicKey, oldScheme);
      assertWasmHoldCurrent(hold, 'signature switch: verify the old everyday key');
      const cold = await commitmentFromPublicKeyHex(oldColdPublicKey, oldScheme);
      assertWasmHoldCurrent(hold, 'signature switch: verify the old recovery key');
      if (
        sameCommitment(hot, cold) ||
        !action.oldSignerCommitments.some(expected => sameCommitment(expected, hot)) ||
        !action.oldSignerCommitments.some(expected => sameCommitment(expected, cold))
      ) {
        throw new PublicError(getMessage('recoveryActionUnavailable'));
      }
      return normalizeHex(cold);
    });

    if (!swapped && (await this.fetchSeedPhraseStatus()) === 'stored') {
      const mnemonic = await fetchAndDecryptOne<string>(mnemonicStrgKey, this.vaultKey);
      const key = await deriveSwitchRecoveryKey(
        mnemonic,
        account.hdIndex,
        targetScheme,
        action.initialCommitment,
        true
      );
      if (
        key.publicKey !== newColdPublicKey ||
        !sameCommitment(key.commitment, action.newColdCommitment) ||
        !key.secretHex
      ) {
        throw new PublicError(getMessage('recoveryActionUnavailable'));
      }
      await persistRecoveredGuardianColdKey(this.vaultKey, newColdPublicKey, key.secretHex);
    }

    // Keep public references on the pending row so cleanup can resume after the pointer write.
    const marked = await Repo.transactions
      .where({ id: transaction.id })
      .filter(
        row => matches(row) && JSON.stringify(row.extraInputs?.previousWalletSigners) === JSON.stringify(previous)
      )
      .modify(row => {
        row.extraInputs = {
          ...row.extraInputs,
          previousWalletSigners: { hotPublicKey: oldHotPublicKey, coldPublicKey: oldColdPublicKey }
        };
      });
    if (!marked) throw new PublicError(getMessage('recoveryActionUnavailable'));
    this.assertRealmSinkIsMine();
    const result = await this.swapHotKey(account.publicKey, newHotPublicKey, account.hotPublicKey, {
      expectedColdPubKey: oldColdPublicKey,
      newColdPubKey: newColdPublicKey,
      targetScheme
    });
    if (!hasWalletSignerReference(result.accounts, oldHotPublicKey)) {
      await this.releaseHotKeyBlobs(oldHotPublicKey, 'finalizeSignatureSwitch');
    }
    if (!hasWalletSignerReference(result.accounts, oldColdPublicKey)) {
      await this.releaseRetiredSignatureRecoveryKey(account.publicKey, oldColdPublicKey, oldColdCommitment);
    }
    return result;
  }

  private async releaseRetiredSignatureRecoveryKey(accountPublicKey: string, publicKey: string, commitmentHex: string) {
    const safeToRemove = await withWasmClientLock(async hold => {
      this.assertRealmSinkIsMine();
      const client = await getMidenClient();
      assertWasmHoldCurrent(hold, 'signature switch: load the keystore');
      const commitment = Word.fromHex(`0x${commitmentHex}`);
      let trapped = false;
      try {
        const owner = await client.client.keystore.getAccountId(commitment);
        assertWasmHoldCurrent(hold, 'signature switch: find the old recovery key owner');
        if (!owner) return true;
        if (!readWasmHandle(owner, id => sameWalletAccountId(id.toString(), accountPublicKey))) return false;
        await client.client.keystore.remove(commitment);
        assertWasmHoldCurrent(hold, 'signature switch: remove the old recovery key');
        const retained = await client.client.keystore.getAccountId(commitment);
        assertWasmHoldCurrent(hold, 'signature switch: check the old recovery key removal');
        if (retained) {
          retained.free();
          throw new PublicError(getMessage('recoveryActionUnavailable'));
        }
        return true;
      } catch (error) {
        trapped = isWasmTrap(error);
        throw error;
      } finally {
        if (!trapped && getCurrentWasmLockHold() === hold) commitment.free();
      }
    });
    if (!safeToRemove) return;
    await removeMany([
      accColdSecretKeyStrgKey(publicKey),
      accAuthPubKeyStrgKey(publicKey),
      accAuthSecretKeyStrgKey(publicKey),
      accAuthPubKeyStrgKey(commitmentHex),
      accAuthSecretKeyStrgKey(commitmentHex)
    ]);
  }

  async releaseFailedSignatureSwitch(transactionId: string) {
    const row = await Repo.transactions.get(transactionId);
    if (!isFailedSignatureSwitchBeforeSubmit(row)) return;
    const action = getRecoveryAction(row);
    const publicKey = row.extraInputs?.newHotPublicKey;
    if (action.type !== 'switch-signature-scheme' || !action.newHotCommitment || typeof publicKey !== 'string') return;
    if (hasWalletSignerReference(await this.fetchAccounts(), publicKey)) return;
    const commitment = await withWasmClientLock(async hold => {
      const derived = await commitmentFromPublicKeyHex(publicKey, action.targetScheme);
      assertWasmHoldCurrent(hold, 'signature switch: verify the unused everyday key');
      return derived;
    });
    if (!sameCommitment(commitment, action.newHotCommitment)) return;
    // The queue protects account references, while the transaction may still receive submit evidence.
    const current = await Repo.transactions.get(transactionId);
    if (
      isFailedSignatureSwitchBeforeSubmit(current) &&
      current.extraInputs?.newHotPublicKey === publicKey &&
      JSON.stringify(getRecoveryAction(current)) === JSON.stringify(action)
    ) {
      this.assertRealmSinkIsMine();
      await this.releaseHotKeyBlobs(publicKey, 'releaseFailedSignatureSwitch');
    }
  }

  /**
   * Give a recovered or file-restored Guardian account (no everyday key, `requiresHotKeyRotation`)
   * the everyday key from a saved key pair, in place of a rotation that needs the Guardian operator.
   * The key has to be the one the restored account state names as its everyday signer on chain; the
   * recovery key and a rotated-out key are refused with the same reasons as the key-pair import at
   * onboarding. The pair's EVM half is not read: the account's own is derived from the phrase.
   */
  async importHotKeyPair(accountPublicKey: string, keyPairPayload: string) {
    return withError('Failed to import the everyday key', async () => {
      const pair = parsePrivateKeyPair(keyPairPayload);
      if (!pair) throw new PublicError(getMessage('importHotKeyInvalid'));
      const accounts = await this.fetchAccounts();
      const account = accounts.find(acc => sameWalletAccountId(acc.publicKey, accountPublicKey));
      if (
        !account ||
        account.type !== WalletType.Guardian ||
        account.requiresHotKeyRotation !== true ||
        account.hotPublicKey ||
        !account.coldPublicKey
      ) {
        throw new PublicError('This account does not need an everyday key');
      }
      const coldPublicKey = account.coldPublicKey;
      const [{ deserializeHotSecretKey, hasActiveFalconWalletSigner }] = await Promise.all([
        import('../guardian/hot-key-import'),
        getWasmOrThrow()
      ]);
      const { hotPublicKey, hotSecretKeyHex } = await withWasmClientLock(async hold => {
        const sdkAccount = await midenClientProxy.getAccount(account.publicKey);
        assertWasmHoldCurrent(hold, 'in importHotKeyPair after the account read');
        if (!sdkAccount) throw new PublicError('This account is not in the wallet database');
        let secretKey: AuthSecretKey;
        try {
          secretKey = deserializeHotSecretKey(pair.hotPrivateKey);
        } catch (error) {
          rethrowTrapOrKill(error);
          throw new PublicError(getMessage('importHotKeyInvalid'));
        }
        let publicKey: PublicKey | undefined;
        let commitment: Word | undefined;
        let trapped = false;
        try {
          const scheme = detectAuthScheme(secretKey);
          if (scheme !== (account.guardianWalletAuthScheme ?? 'ecdsa')) {
            throw new PublicError(getMessage('importHotKeyWrongScheme'));
          }
          const derivedPublicKey = secretKey.publicKey();
          publicKey = derivedPublicKey;
          const derivedCommitment = derivedPublicKey.toCommitment();
          commitment = derivedCommitment;
          const pastedPublicKey = Buffer.from(derivedPublicKey.serialize().slice(1)).toString('hex');
          // The cold key is also a member of the signer set, so check it first: it must never
          // become the everyday key.
          if (normalizeHex(pastedPublicKey) === normalizeHex(coldPublicKey)) {
            throw new PublicError(getMessage('importHotKeyIsRecoveryKey'));
          }
          // Accept the key when any slot holds its commitment. The signer set can hold more than
          // one everyday key, and a membership change moves the slots.
          const commitmentHex = derivedCommitment.toHex();
          if (
            scheme === 'falcon'
              ? !hasActiveFalconWalletSigner(sdkAccount, commitmentHex)
              : !hasSignerCommitment(sdkAccount, commitmentHex)
          ) {
            throw new PublicError(getMessage('importHotKeyNotActive'));
          }
          return {
            hotPublicKey: pastedPublicKey,
            hotSecretKeyHex: Buffer.from(secretKey.serialize()).toString('hex')
          };
        } catch (error) {
          trapped = isWasmTrap(error);
          throw error;
        } finally {
          // Hold-gated flag: a trap or a hold this flow no longer owns skips the free.
          if (!trapped && getCurrentWasmLockHold() === hold) {
            commitment?.free();
            publicKey?.free();
            secretKey.free();
          }
        }
      });
      await this.persistNewHotKey(hotPublicKey, await restoredEverydayCiphertext(hotPublicKey, hotSecretKeyHex));
      return this.swapHotKey(account.publicKey, hotPublicKey, null);
    });
  }

  /**
   * Finalize a hot-key rotation: update WalletAccount.hotPublicKey to
   * `newHotPubKey`, clear the `requiresHotKeyRotation` flag (set during
   * recovery), and release any previously-persisted hot ciphertext. The old
   * hot pubkey is read from the persisted WalletAccount — the caller doesn't
   * pass it. For the post-recovery initial-activation case the record has no
   * prior `hotPublicKey`, so the cleanup steps are skipped.
   *
   * On mobile we release the SE/StrongBox wrapper key for the old ciphertext
   * via secureHotKey.deleteHotKey — best-effort, not fatal if it fails (the
   * JS fallback's deleteHotKey is a no-op anyway).
   *
   * `expectedHotPubKey` is the hot key the caller read before it decided to swap. Omitted, nothing is
   * checked. A string must equal the stored `hotPublicKey`, and null requires a record with none (a
   * keyless pending activation). Any other record is refused with a `PublicError` coded
   * `HOT_KEY_CHANGED`, and nothing is written or released.
   */
  async swapHotKey(
    accountPublicKey: string,
    newHotPubKey: string,
    expectedHotPubKey?: string | null,
    signatureSwitch?: { expectedColdPubKey: string; newColdPubKey: string; targetScheme: AuthScheme }
  ) {
    return withError('Failed to swap hot key', async () => {
      const allAccounts = await this.fetchAccounts();
      const account = allAccounts.find(acc => acc.publicKey === accountPublicKey);
      if (!account) {
        throw new PublicError('Account not found');
      }
      if (
        signatureSwitch &&
        account.type === WalletType.Guardian &&
        (account.guardianWalletAuthScheme ?? 'ecdsa') === signatureSwitch.targetScheme &&
        account.hotPublicKey === newHotPubKey &&
        account.coldPublicKey === signatureSwitch.newColdPubKey
      ) {
        return { accounts: allAccounts, currentAccount: await this.getCurrentAccount() };
      }
      if (
        signatureSwitch &&
        (account.type !== WalletType.Guardian || account.coldPublicKey !== signatureSwitch.expectedColdPubKey)
      ) {
        throw new PublicError(getMessage('recoveryActionUnavailable'));
      }
      // Checked here, inside the caller's accounts-write-queue turn, because a background heal in
      // another realm shares no lock with the rotation pipeline. Ahead of the stored-key check, whose
      // code closes the heal's budget for good, so a moved pointer is never reported as a missing key.
      if (expectedHotPubKey !== undefined && (account.hotPublicKey ?? null) !== expectedHotPubKey) {
        throw Object.assign(new PublicError('The account hot key changed'), { code: HOT_KEY_CHANGED });
      }
      // Before the pointer: a swap to a key this vault lacks points the account at nothing, and an
      // encrypted-file restore keeps the rotation rows without necessarily keeping their keys.
      if (!(await isStored(accAuthSecretKeyStrgKey(newHotPubKey)))) {
        throw Object.assign(new PublicError('The new hot key is not stored in this wallet'), {
          code: HOT_KEY_NOT_STORED
        });
      }
      if (
        signatureSwitch &&
        (await this.fetchSeedPhraseStatus()) === 'stored' &&
        !(await isStored(accColdSecretKeyStrgKey(signatureSwitch.newColdPubKey)))
      ) {
        throw Object.assign(new PublicError('The new recovery key is not stored in this wallet'), {
          code: HOT_KEY_NOT_STORED
        });
      }

      const oldHotPubKey = account.hotPublicKey;

      // Update the account pointer FIRST, so the new hot key is durable before we
      // release the old one. The inverse order has a lockout window: if removing
      // the old blobs succeeded but this write then threw, `hotPublicKey` would
      // point at a deleted key and the account could never sign again.
      // The new key is the on-chain hot signer, so a rotated-out verdict about the old
      // one is finished with: this device is the account's main device again.
      const newAllAccounts = allAccounts.map(acc =>
        acc.publicKey === accountPublicKey
          ? {
              ...acc,
              hotPublicKey: newHotPubKey,
              ...(signatureSwitch && {
                coldPublicKey: signatureSwitch.newColdPubKey,
                guardianWalletAuthScheme: signatureSwitch.targetScheme
              }),
              requiresHotKeyRotation: false,
              hotKeyRotationRequest: undefined,
              hotKeyRotatedOut: undefined
            }
          : acc
      );
      await encryptAndSaveMany([[accountsStrgKey, newAllAccounts]], this.vaultKey);

      // Now best-effort release the old hot key. A crash here only orphans the
      // old blobs (inert) — never a broken pointer.
      if (!signatureSwitch && oldHotPubKey && oldHotPubKey !== newHotPubKey) {
        await this.releaseHotKeyBlobs(oldHotPubKey, 'swapHotKey');
      }

      const currentAccount = await this.getCurrentAccount();
      return { accounts: newAllAccounts, currentAccount };
    });
  }

  /**
   * Release a hot key this wallet no longer points at: the native wrapper key
   * (best-effort, the JS fallback's delete is a no-op) and the two blobs. Only
   * called AFTER the account pointer has moved off the key, so a crash here
   * orphans inert blobs and never breaks a pointer.
   */
  private async releaseHotKeyBlobs(hotPubKey: string, caller: string, generatedCiphertext?: string): Promise<void> {
    try {
      const ciphertext =
        generatedCiphertext ?? (await fetchAndDecryptOne<string>(accAuthSecretKeyStrgKey(hotPubKey), this.vaultKey));
      await secureHotKey.deleteHotKey(ciphertext);
    } catch (e) {
      console.warn(`${caller}: failed to release old native key (non-fatal):`, e);
    }
    await removeMany([accAuthPubKeyStrgKey(hotPubKey), accAuthSecretKeyStrgKey(hotPubKey)]);
  }

  /**
   * Record that another device rotated the account's hot key (see
   * `HotKeyRotatedOutVerdict` in `lib/shared/types`). The detector read the
   * account in another realm, so the write holds only while the stored hot key
   * is still the one it judged: a rotation back that landed in between moves
   * the pointer, and the verdict would then accuse a live key. Returns whether
   * the verdict was written; a refused write is not an error, since the record
   * it was about is gone.
   */
  async markHotKeyRotatedOut(
    accountPublicKey: string,
    hotPublicKey: string,
    onChainHotCommitment: string
  ): Promise<{ written: boolean; accounts: WalletAccount[]; currentAccount: WalletAccount | undefined }> {
    return withError('Failed to record the hot-key rotation', async () => {
      const allAccounts = await this.fetchAccounts();
      const account = allAccounts.find(acc => acc.publicKey === accountPublicKey);
      if (!account) {
        throw new PublicError('Account not found');
      }
      const currentAccount = await this.getCurrentAccount();
      if (account.hotPublicKey !== hotPublicKey) {
        return { written: false, accounts: allAccounts, currentAccount };
      }
      // Idempotent on the same key: the sync tick reaches this once per cooldown.
      if (account.hotKeyRotatedOut?.hotPublicKey === hotPublicKey) {
        return { written: false, accounts: allAccounts, currentAccount };
      }
      const hotKeyRotatedOut: HotKeyRotatedOutVerdict = { hotPublicKey, onChainHotCommitment, detectedAt: Date.now() };
      const newAllAccounts = allAccounts.map(acc =>
        acc.publicKey === accountPublicKey ? { ...acc, hotKeyRotatedOut } : acc
      );
      await encryptAndSaveMany([[accountsStrgKey, newAllAccounts]], this.vaultKey);
      return { written: true, accounts: newAllAccounts, currentAccount: await this.getCurrentAccount() };
    });
  }

  /**
   * Make this device the account's main device again, step one: drop the hot
   * key another device rotated out and flag the account for a rotation
   * (`requiresHotKeyRotation`, no `hotPublicKey`), the exact shape of a
   * seed-recovered account, so `HotKeyRotationGate` runs the cold-signed
   * rotation that installs a new key here and, through its post-rotation
   * re-register, revokes the other device. Needs the cold key, which signs the
   * rotation; a hot-key-only import has none and is refused. Refused with
   * `HOT_KEY_CHANGED` unless the stored key is still `expectedHotPubKey`, so a
   * tap on a stale banner cannot retire a key a rotation back just installed.
   */
  async retireRotatedOutHotKey(accountPublicKey: string, expectedHotPubKey: string) {
    return withError('Failed to retire the rotated-out hot key', async () => {
      const allAccounts = await this.fetchAccounts();
      const account = allAccounts.find(acc => acc.publicKey === accountPublicKey);
      if (!account) {
        throw new PublicError('Account not found');
      }
      if (account.hotPublicKey !== expectedHotPubKey) {
        throw Object.assign(new PublicError('The account hot key changed'), { code: HOT_KEY_CHANGED });
      }
      if (account.type !== WalletType.Guardian || !account.coldPublicKey) {
        throw new PublicError('This account has no recovery key to rotate with');
      }
      // Only a persisted verdict about this very key may retire it: a healthy account's live key is
      // never droppable by a request that merely knows its public key.
      if (account.hotKeyRotatedOut?.hotPublicKey !== expectedHotPubKey) {
        throw Object.assign(new PublicError('The account hot key is not rotated out'), { code: HOT_KEY_CHANGED });
      }
      // The pointer moves FIRST, as in swapHotKey: a release that lands before the
      // write would leave the account pointing at a deleted key.
      const newAllAccounts = allAccounts.map(acc =>
        acc.publicKey === accountPublicKey
          ? {
              ...acc,
              hotPublicKey: undefined,
              requiresHotKeyRotation: true,
              hotKeyRotationRequest: uuid(),
              hotKeyRotatedOut: undefined
            }
          : acc
      );
      await encryptAndSaveMany([[accountsStrgKey, newAllAccounts]], this.vaultKey);
      // The pointer has moved, so a failed release only orphans inert blobs: it must not fail the
      // call and leave the caller on the stale record.
      await this.releaseHotKeyBlobs(expectedHotPubKey, 'retireRotatedOutHotKey').catch(releaseError => {
        console.warn('retireRotatedOutHotKey: failed to remove old key blobs (non-fatal):', releaseError);
      });
      const currentAccount = await this.getCurrentAccount();
      return { accounts: newAllAccounts, currentAccount };
    });
  }

  /**
   * The one write path for an account's guardian binding (endpoint and
   * commitment baseline), guarded by a per-account epoch.
   *
   * A repair snapshots the account, probes operators over HTTP, and writes
   * minutes later. Every applied write bumps `guardianEpoch`, and a write whose
   * `expectedEpoch` no longer matches returns `stale` without writing, so a
   * repair that snapshotted before a rotation cannot bring back the old
   * operator's endpoint. The compare and the save are one step only inside
   * `getAccountsWriteQueue`, so every caller runs this there; queueing in here
   * would deadlock the callers that already hold the queue.
   *
   * `expectedEpoch: 'force'` is for rotation completion, which must never lose;
   * it still bumps, and that bump is what turns a stale repair's write `stale`.
   * The whole patch lands in one save.
   *
   * `guardianSyncStatus` is not part of the binding: status is advisory and
   * self-correcting on the next tick, and gating it would let two healthy loops
   * starve each other's writes.
   */
  updateGuardianBinding(
    accountPublicKey: string,
    expectedEpoch: 'force',
    patch: GuardianBindingPatch
  ): Promise<AppliedGuardianBinding>;
  updateGuardianBinding(
    accountPublicKey: string,
    expectedEpoch: number,
    patch: GuardianBindingPatch
  ): Promise<AppliedGuardianBinding | { outcome: 'stale' }>;
  async updateGuardianBinding(
    accountPublicKey: string,
    expectedEpoch: number | 'force',
    patch: GuardianBindingPatch
  ): Promise<AppliedGuardianBinding | { outcome: 'stale' }> {
    return withError('Failed to update guardian binding', async () => {
      const allAccounts = await this.fetchAccounts();
      const account = allAccounts.find(acc => acc.publicKey === accountPublicKey);
      if (!account) {
        throw new PublicError('Account not found');
      }
      const currentEpoch = account.guardianEpoch ?? 0;
      if (expectedEpoch !== 'force' && currentEpoch !== expectedEpoch) {
        return { outcome: 'stale' as const };
      }
      // A patch that changes nothing must not spend an epoch. The epoch is this
      // write's CAS token, not a modification counter: bumping it invalidates the
      // snapshot every concurrent repair is holding and turns their writes `stale`,
      // which for the drift reconciler means unwinding a repair that was never
      // contended. Both fields are optional, so an all-`undefined` patch
      // type-checks, and `'force'` would let it through without even a stale check.
      // Reported as `applied`, because it is: the requested change (none) is in
      // effect, at the epoch the caller already had.
      if (patch.guardianEndpoint === undefined && patch.guardianOperatorCommitment === undefined) {
        return { outcome: 'applied' as const, accounts: allAccounts, currentAccount: await this.getCurrentAccount() };
      }
      // Field by field, NOT `{ ...acc, ...patch }`. Both patch fields are optional
      // and `exactOptionalPropertyTypes` is off, so a spread merges an
      // explicitly-`undefined` field as a value and CLEARS a bound endpoint or
      // commitment baseline: an unbinding, from a call that type-checks. Callers
      // were already dodging it by hand; the guarantee belongs at the write.
      const applyPatch = (acc: WalletAccount): WalletAccount => ({
        ...acc,
        ...(patch.guardianEndpoint !== undefined ? { guardianEndpoint: patch.guardianEndpoint } : {}),
        ...(patch.guardianOperatorCommitment !== undefined
          ? { guardianOperatorCommitment: patch.guardianOperatorCommitment }
          : {}),
        guardianEpoch: currentEpoch + 1
      });
      const accounts = allAccounts.map(acc => (acc.publicKey === accountPublicKey ? applyPatch(acc) : acc));
      await encryptAndSaveMany([[accountsStrgKey, accounts]], this.vaultKey);
      return { outcome: 'applied' as const, accounts, currentAccount: await this.getCurrentAccount() };
    });
  }

  /**
   * Persist a per-account guardian endpoint after a switch-guardian lands, so
   * runtime endpoint resolution (and the next service init) point at the new
   * operator. Returns the updated accounts so the caller can broadcast
   * `accountsUpdated`; without that the Effector snapshot keeps the stale
   * endpoint and the popup rebuilds a service against the old guardian.
   *
   * A forced write: rotation completion must never lose to a concurrent repair,
   * and its bump turns that repair's write `stale`. A writer that reasons from a
   * snapshot calls `updateGuardianBinding` with that snapshot's epoch instead.
   */
  async setGuardianEndpoint(accountPublicKey: string, guardianEndpoint: string) {
    const { accounts, currentAccount } = await this.updateGuardianBinding(accountPublicKey, 'force', {
      guardianEndpoint
    });
    return { accounts, currentAccount };
  }

  /**
   * Persist the operator-wide guardian key commitment baseline for an account,
   * used by out-of-band-switch detection to know whether the on-chain guardian
   * signer still matches the account's stored `guardianEndpoint`.
   *
   * A forced write, like `setGuardianEndpoint`.
   */
  async setGuardianOperatorCommitment(accountPublicKey: string, guardianOperatorCommitment: string) {
    const { accounts, currentAccount } = await this.updateGuardianBinding(accountPublicKey, 'force', {
      guardianOperatorCommitment
    });
    return { accounts, currentAccount };
  }

  /**
   * Persist the local reconciliation state (`GuardianSyncStatus`) for an
   * account — 'in-sync', 'resolving', or 'needs-user-input'. Updated as
   * out-of-band guardian switches are detected and resolved.
   */
  async setGuardianSyncStatus(accountPublicKey: string, guardianSyncStatus: GuardianSyncStatus) {
    return withError('Failed to set guardian sync status', async () => {
      const allAccounts = await this.fetchAccounts();
      const account = allAccounts.find(acc => acc.publicKey === accountPublicKey);
      if (!account) {
        throw new PublicError('Account not found');
      }
      const newAllAccounts = allAccounts.map(acc =>
        acc.publicKey === accountPublicKey ? { ...acc, guardianSyncStatus } : acc
      );
      await encryptAndSaveMany([[accountsStrgKey, newAllAccounts]], this.vaultKey);
      const currentAccount = await this.getCurrentAccount();
      return { accounts: newAllAccounts, currentAccount };
    });
  }

  /**
   * Persist the one-shot pending-note recovery flag for a seed-recovered
   * account. Set on adoption; cleared by the detached recovery after a full
   * pass (a termination mid-run leaves it set so the next unlock retries).
   */
  async setGuardianNoteRecoveryPending(accountPublicKey: string, guardianNoteRecoveryPending: boolean) {
    return withError('Failed to set Guardian note recovery state', async () => {
      const allAccounts = await this.fetchAccounts();
      const account = allAccounts.find(acc => acc.publicKey === accountPublicKey);
      if (!account) {
        throw new PublicError('Account not found');
      }
      const newAllAccounts = allAccounts.map(acc =>
        acc.publicKey === accountPublicKey ? { ...acc, guardianNoteRecoveryPending } : acc
      );
      await encryptAndSaveMany([[accountsStrgKey, newAllAccounts]], this.vaultKey);
      const currentAccount = await this.getCurrentAccount();
      return { accounts: newAllAccounts, currentAccount };
    });
  }

  async updateSettings(settings: Partial<WalletSettings>) {
    return withError('Failed to update settings', async () => {
      const current = await this.fetchSettings();
      const newSettings = { ...current, ...settings };
      await encryptAndSaveMany([[settingsStrgKey, newSettings]], this.vaultKey);
      return newSettings;
    });
  }

  async authorize(_sendTransaction: SendTransaction) {}

  async signData(publicKey: string, data: string, signKind: SignKind, accountId?: string): Promise<SignedBytes> {
    // A Guardian account's signing key is its hot key, stored by `hotPublicKey` under the secure-hot-key
    // facade, while the dApp holds the hot key's COMMITMENT from connect. The default path below reads
    // accAuthSecretKeyStrgKey(<commitment>), which for a Guardian account holds the cold (recovery) key under
    // the cold commitment, so a Guardian request is signed by the hot key or refused, never sent there.
    // Keyed off `accountId` (the request's sourceAccountId): the commitment cannot be mapped back to the account.
    const account = accountId
      ? (await this.fetchAccounts()).find(acc => sameWalletAccountId(acc.publicKey, accountId))
      : undefined;
    if (account?.type === WalletType.Guardian) {
      // A Guardian account signs only `Arbitrary` signing inputs whose preimage has no protocol message layout. The
      // dApp request path refuses all other requests before the prompt; this refuses them again at sign time, before
      // any key is read. A single-key account below is not subject to the rule. Only `signingInputs` needs the SDK.
      let signable = false;
      if (signKind === 'signingInputs') {
        await getWasmOrThrow();
        signable =
          (await withWasmClientLock(async () => signableArbitraryElements(signKind, data), {
            label: 'dapp-sign-rule'
          })) !== undefined;
      }
      if (!signable) throw new PublicError(DAPP_SIGN_RULE);
      return this.signDataWithHotKey(account, publicKey, data, signKind);
    }

    // Decoded before the key is loaded, so a refused payload never deserializes it.
    const word = signBytesInputs(b64ToU8(data), signKind);
    try {
      const secretKey = await fetchAndDecryptOne<string>(accAuthSecretKeyStrgKey(publicKey), this.vaultKey);
      const wasmSecretKey = AuthSecretKey.deserialize(new Uint8Array(Buffer.from(secretKey, 'hex')));
      try {
        // signBytesInputs returns the word both key paths sign, so a verifier checks exactly that word.
        const signature = wasmSecretKey.sign(word);
        try {
          return { signature: u8ToB64(signature.serialize()), signedCommitment: u8ToB64(word.serialize()) };
        } finally {
          signature.free();
        }
      } finally {
        wasmSecretKey.free();
      }
    } finally {
      word.free();
    }
  }

  private async signHotKeyDigest(publicKey: string, wordHex: string, lockLabel: string): Promise<string> {
    const hotCiphertext = await fetchAndDecryptOne<string>(accAuthSecretKeyStrgKey(publicKey), this.vaultKey);
    return secureHotKey.signHotDigest(hotCiphertext, wordHex, async sign => {
      await getWasmOrThrow();
      return withWasmClientLock(sign, { label: lockLabel });
    });
  }

  /** Called while holding `withWasmClientLock` after `getWasmOrThrow()`. */
  private async assertHotSigningCommitment(
    account: WalletAccount,
    requestedPublicKey: string
  ): Promise<{ hotPublicKey: string; scheme: AuthScheme; commitment: string }> {
    const hotPublicKey = account.hotPublicKey;
    if (!hotPublicKey) {
      // A recovered account before its everyday key is activated (`requiresHotKeyRotation`), or one with no key.
      throw new CosignNotGrantedError(
        'This Guardian account has no active everyday key to sign with. Activate the everyday key in the wallet, then try again.'
      );
    }
    // After a hot-key rotation the session still holds the old commitment; a signature by the new key would not
    // verify against it. The extension refuses this after approval, before signing; mobile and desktop only here.
    // Read in every encoding the sign gate accepts (the connect base64 too), or a request it let through fails here.
    const requested = commitmentToHex(requestedPublicKey);
    const scheme = walletSignerScheme(hotPublicKey);
    const commitment = await commitmentFromPublicKeyHex(hotPublicKey, scheme);
    if (requested === undefined || !sameCommitment(commitment, requested)) {
      throw new CosignNotGrantedError(
        "This Guardian account's everyday key changed after this site connected. Reconnect the site, then try again."
      );
    }
    return { hotPublicKey, scheme, commitment };
  }

  private async signDataWithHotKey(
    account: WalletAccount,
    publicKey: string,
    data: string,
    signKind: SignKind
  ): Promise<SignedBytes> {
    await getWasmOrThrow();
    const { hotPublicKey, scheme, wordHex, signedCommitment } = await withWasmClientLock(
      async () => {
        const resolved = await this.assertHotSigningCommitment(account, publicKey);
        const encoded = readWasmHandle(signBytesInputs(b64ToU8(data), signKind), word => ({
          wordHex: word.toHex(),
          signedCommitment: u8ToB64(word.serialize())
        }));
        return { ...resolved, ...encoded };
      },
      { label: 'sign-data-hot-resolve' }
    );
    const sigHex = await this.signHotKeyDigest(hotPublicKey, wordHex, 'sign-data-hot-word');
    const rawSignature = Buffer.from(sigHex.replace(/^0x/, ''), 'hex');
    const tag = scheme === 'falcon' ? FALCON_SIGNATURE_SCHEME_TAG : ECDSA_SIGNATURE_SCHEME_TAG;
    const fullSignature = new Uint8Array([tag, ...rawSignature]);
    return { signature: u8ToB64(fullSignature), signedCommitment };
  }

  private collectGuardianKeyHexes(accounts: WalletAccount[]): Set<string> {
    const keys = new Set<string>();
    for (const acc of accounts) {
      if (acc.type !== WalletType.Guardian) continue;
      if (acc.hotPublicKey) keys.add(acc.hotPublicKey.replace(/^0x/i, '').toLowerCase());
      if (acc.coldPublicKey) keys.add(acc.coldPublicKey.replace(/^0x/i, '').toLowerCase());
    }
    return keys;
  }

  /** Called while holding `withWasmClientLock` when `account.type === WalletType.Guardian`. */
  private async resolveCosignSigner(
    account: WalletAccount,
    requestedPublicKey: string,
    accounts: WalletAccount[]
  ): Promise<
    | { kind: 'guardian'; hotPublicKey: string; scheme: AuthScheme; activeCommitment: string }
    | { kind: 'single'; requestedHex: string; guardianKeyHexes: Set<string> }
  > {
    if (account.type === WalletType.Guardian) {
      const { hotPublicKey, scheme, commitment } = await this.assertHotSigningCommitment(account, requestedPublicKey);
      return { kind: 'guardian', hotPublicKey, scheme, activeCommitment: commitment };
    }
    const requestedHex = commitmentToHex(requestedPublicKey);
    if (requestedHex === undefined) {
      throw new PublicError('Invalid signing key commitment');
    }
    return { kind: 'single', requestedHex, guardianKeyHexes: this.collectGuardianKeyHexes(accounts) };
  }

  private async signUnwrappedWordWithResolvedSigner(
    signer:
      | { kind: 'guardian'; hotPublicKey: string; scheme: AuthScheme; activeCommitment: string }
      | { kind: 'single'; requestedHex: string; guardianKeyHexes: Set<string> },
    wordHex: string,
    signedCommitment: string,
    checkActiveCommitment?: (activeCommitment: string) => void
  ): Promise<CosignSignatureResult> {
    if (signer.kind === 'guardian') {
      checkActiveCommitment?.(signer.activeCommitment);
      const sigHex = await this.signHotKeyDigest(signer.hotPublicKey, wordHex, 'cosign-hot-word-sign');
      const rawSignature = Buffer.from(sigHex.replace(/^0x/i, ''), 'hex');
      const rawPublicKeyB64 =
        signer.scheme === 'ecdsa' ? u8ToB64(Buffer.from(signer.hotPublicKey.replace(/^0x/i, ''), 'hex')) : undefined;
      return {
        signature: u8ToB64(rawSignature),
        scheme: signer.scheme,
        ...(rawPublicKeyB64 !== undefined ? { publicKey: rawPublicKeyB64 } : {}),
        signedCommitment
      };
    }

    const secretKey = await fetchAndDecryptOne<string>(accAuthSecretKeyStrgKey(signer.requestedHex), this.vaultKey);
    const secretKeyBytes = new Uint8Array(Buffer.from(secretKey, 'hex'));
    try {
      await getWasmOrThrow();
      return await withWasmClientLock(
        async () =>
          readWasmHandle(AuthSecretKey.deserialize(secretKeyBytes), wasmSecretKey => {
            const scheme = detectAuthScheme(wasmSecretKey);
            return readWasmHandle(wasmSecretKey.publicKey(), wasmPublicKey => {
              const rawPublicKeyHex = Buffer.from(wasmPublicKey.serialize().slice(1)).toString('hex').toLowerCase();
              if (signer.guardianKeyHexes.has(rawPublicKeyHex)) {
                throw new CosignNotGrantedError('Signing key belongs to a Guardian account');
              }
              const derivedCommitment = readWasmHandle(wasmPublicKey.toCommitment(), commitment => commitment.toHex());
              if (!sameCommitment(derivedCommitment, signer.requestedHex)) {
                throw new CosignNotGrantedError('Signing key does not match the connected commitment');
              }
              checkActiveCommitment?.(derivedCommitment);
              return readWasmHandle(Word.fromHex(wordHex), wordHandle =>
                readWasmHandle(wasmSecretKey.sign(wordHandle), sigHandle => {
                  const serializedSig = sigHandle.serialize();
                  const expectedTag = scheme === 'falcon' ? FALCON_SIGNATURE_SCHEME_TAG : ECDSA_SIGNATURE_SCHEME_TAG;
                  if (serializedSig.length < 2 || serializedSig[0] !== expectedTag) {
                    throw new PublicError('Signing key produced an unexpected signature scheme tag');
                  }
                  const rawSignature = serializedSig.slice(1);
                  const rawPublicKeyB64 = scheme === 'ecdsa' ? u8ToB64(wasmPublicKey.serialize().slice(1)) : undefined;
                  return {
                    signature: u8ToB64(rawSignature),
                    scheme,
                    ...(rawPublicKeyB64 !== undefined ? { publicKey: rawPublicKeyB64 } : {}),
                    signedCommitment
                  };
                })
              );
            });
          }),
        { label: 'cosign-word-sign' }
      );
    } finally {
      secretKeyBytes.fill(0);
    }
  }

  /**
   * Recompute a structured Guardian authentication digest in WASM (binding caller `origin` on `sessionGrant` and
   * enforcing key ownership and anti-self-account guards) and sign the unwrapped `Word` digest.
   */
  async signGuardianAuth(
    accountId: string,
    publicKey: string,
    origin: string,
    operation: GuardianAuthOperation
  ): Promise<CosignSignatureResult> {
    const normalizedOp = validateAndNormalizeGuardianAuthOperation(operation);
    const normalizedOrigin = normalizeCallerOrigin(origin);
    const accounts = await this.fetchAccounts();

    await getWasmOrThrow();
    let checkInvariant!: (activeCommitment: string) => void;
    const { signer, wordHex, wordBytesB64 } = await withWasmClientLock(
      async () => {
        const account = accounts.find(acc => sameWalletAccountId(acc.publicKey, accountId));
        if (!account) throw new CosignNotGrantedError('Account not found');
        if (
          normalizedOp.kind === 'accountRequest' &&
          accounts.some(acc => sameWalletAccountId(acc.publicKey, normalizedOp.accountId))
        ) {
          throw new CosignNotGrantedError('Cannot sign a Guardian account request targeting a wallet account');
        }

        const resolvedSigner = await this.resolveCosignSigner(account, publicKey, accounts);
        checkInvariant = (activeCommitment: string) => {
          if (!sameCommitment(normalizedOp.signerCommitment, activeCommitment)) {
            throw new CosignNotGrantedError('Guardian signer commitment does not match the connected account key');
          }
          if (normalizedOp.kind === 'lookup' && !sameCommitment(normalizedOp.keyCommitment, activeCommitment)) {
            throw new CosignNotGrantedError('Guardian lookup key commitment does not match the connected account key');
          }
        };
        checkInvariant(
          resolvedSigner.kind === 'guardian' ? resolvedSigner.activeCommitment : resolvedSigner.requestedHex
        );

        const digest = computeGuardianAuthDigest(normalizedOp, normalizedOrigin);
        return { signer: resolvedSigner, wordHex: digest.wordHex, wordBytesB64: digest.wordBytesB64 };
      },
      { label: 'guardian-auth-digest' }
    );
    return this.signUnwrappedWordWithResolvedSigner(signer, wordHex, wordBytesB64, checkInvariant);
  }

  /**
   * Deserialize an external multisig `TransactionSummary` inside WASM, verify it does not target any wallet
   * account (and matches `expectedMultisigAccountId`, `expectedCommitment`, and `expectedSignerCommitment` when
   * provided), and sign its unwrapped commitment word.
   */
  async signMultisigProposal(
    accountId: string,
    publicKey: string,
    txSummaryB64: string,
    options?: {
      expectedMultisigAccountId?: string;
      expectedCommitment?: string;
      expectedSignerCommitment?: string;
    }
  ): Promise<CosignSignatureResult> {
    if (typeof txSummaryB64 !== 'string' || !txSummaryB64 || txSummaryB64.length > MAX_TX_SUMMARY_B64_CHARS) {
      throw new PublicError('Transaction summary payload is invalid');
    }
    const opts = options ?? {};
    const expectedCommitment =
      opts.expectedCommitment !== undefined
        ? normalizeCommitmentHex(opts.expectedCommitment, 'expectedCommitment')
        : undefined;
    const expectedSignerCommitment =
      opts.expectedSignerCommitment !== undefined
        ? normalizeCommitmentHex(opts.expectedSignerCommitment, 'expectedSignerCommitment')
        : undefined;

    let txSummaryBytes: Uint8Array;
    try {
      txSummaryBytes = b64ToU8(txSummaryB64);
    } catch {
      throw new PublicError('Transaction summary payload is invalid');
    }
    if (txSummaryBytes.length === 0) {
      throw new PublicError('Transaction summary payload is invalid');
    }

    const accounts = await this.fetchAccounts();
    await getWasmOrThrow();
    let checkSignerCommitment: ((activeCommitment: string) => void) | undefined;
    const { signer, wordHex, wordBytesB64 } = await withWasmClientLock(
      async () => {
        const account = accounts.find(acc => sameWalletAccountId(acc.publicKey, accountId));
        if (!account) throw new CosignNotGrantedError('Account not found');

        const resolvedSigner = await this.resolveCosignSigner(account, publicKey, accounts);
        checkSignerCommitment =
          expectedSignerCommitment !== undefined
            ? (activeCommitment: string) => {
                if (!sameCommitment(expectedSignerCommitment, activeCommitment)) {
                  throw new CosignNotGrantedError('Signer commitment does not match the connected account key');
                }
              }
            : undefined;
        if (checkSignerCommitment) {
          checkSignerCommitment(
            resolvedSigner.kind === 'guardian' ? resolvedSigner.activeCommitment : resolvedSigner.requestedHex
          );
        }

        const {
          summaryAccountId,
          wordHex: summaryWordHex,
          wordBytesB64: summaryWordBytesB64
        } = (() => {
          try {
            return readWasmHandle(TransactionSummary.deserialize(txSummaryBytes), summary => {
              const accountIdStr = readWasmHandle(summary.accountDelta(), delta =>
                readWasmHandle(delta.id(), id => id.toString())
              );
              return readWasmHandle(summary.toCommitment(), commitment => ({
                summaryAccountId: accountIdStr,
                wordHex: commitment.toHex(),
                wordBytesB64: u8ToB64(commitment.serialize())
              }));
            });
          } catch (error) {
            rethrowTrapOrKill(error);
            throw new PublicError('Transaction summary payload is invalid');
          }
        })();

        if (accounts.some(acc => sameWalletAccountId(acc.publicKey, summaryAccountId))) {
          throw new CosignNotGrantedError('Cannot approve a multisig proposal targeting a wallet account');
        }
        if (opts.expectedMultisigAccountId && !sameWalletAccountId(summaryAccountId, opts.expectedMultisigAccountId)) {
          throw new CosignNotGrantedError('Multisig proposal account does not match the specified multisigAccountId');
        }
        if (expectedCommitment !== undefined && summaryWordHex.toLowerCase() !== expectedCommitment) {
          throw new PublicError('Multisig proposal commitment does not match TransactionSummary commitment');
        }

        return { signer: resolvedSigner, wordHex: summaryWordHex, wordBytesB64: summaryWordBytesB64 };
      },
      { label: 'multisig-proposal-summary' }
    );

    return this.signUnwrappedWordWithResolvedSigner(signer, wordHex, wordBytesB64, checkSignerCommitment);
  }

  /**
   * The commitment of `accountId`'s login key for `domain`: base64 of 32 bytes, as `connect` returns the account key
   * commitment.
   */
  async loginKeyCommitment(accountId: string, domain: string): Promise<string> {
    return withError('Failed to derive the login key', () =>
      this.withLoginKey(accountId, domain, secretKey =>
        readWasmHandle(secretKey.publicKey(), publicKey =>
          readWasmHandle(publicKey.toCommitment(), commitment => u8ToB64(commitment.serialize()))
        )
      )
    );
  }

  /**
   * Sign the login message for `word` with `accountId`'s login key for `domain`: Poseidon2 of the login tag and the
   * word, never the word itself. `word` is base64 of 32 bytes holding four little-endian u64 field elements, each
   * strictly below 0xffffffff00000001. Returns base64 of the 66-byte signature `[0x01, r, s, v]`.
   */
  async signWithLoginKey(accountId: string, domain: string, word: string): Promise<string> {
    return withError('Failed to sign with the login key', async () => {
      const wordBytes = loginWordBytes(word);
      return this.withLoginKey(accountId, domain, secretKey => {
        let loginWord: Word;
        try {
          loginWord = Word.deserialize(wordBytes);
        } catch (error) {
          rethrowTrapOrKill(error);
          // Not the SDK's error: `withError` logs it, and it can quote the word.
          throw notAWordToSign();
        }
        const message = readWasmHandle(loginWord, loginMessage);
        return readWasmHandle(message, toSign =>
          readWasmHandle(secretKey.sign(toSign), signature => u8ToB64(signature.serialize()))
        );
      });
    });
  }

  /**
   * Run `use` on `accountId`'s login key for `domain`, the ECDSA key whose scalar `deriveLoginKeyScalar` derives from
   * the account's root key. The key is freed, and the root and the scalar zeroed, before this settles. No WASM hold is
   * taken, so a trap here is retired before `withError` flattens it, and no handle is freed after it.
   */
  private async withLoginKey<T>(accountId: string, domain: string, use: (secretKey: AuthSecretKey) => T): Promise<T> {
    const root = await this.loginKeyRoot(accountId);
    try {
      // Nothing on this path has loaded the WASM module: on the extension the service worker holds no client.
      const [{ deserializeHotSecretKey }] = await Promise.all([import('../guardian/hot-key-import'), getWasmOrThrow()]);
      const scalar = deriveLoginKeyScalar(root, 'evm', domain);
      try {
        return readWasmHandle(deserializeHotSecretKey(bytesToHex(scalar)), use);
      } catch (error) {
        if (isWasmTrap(error)) retireWasmClientForUnheldTrap(error);
        throw error;
      } finally {
        scalar.fill(0);
      }
    } finally {
      root.fill(0);
    }
  }

  /**
   * The root key of `accountId`'s login keys, as bytes the caller zeroes: the stored EVM key, or the EVM key derived
   * from the seed phrase for an account from before EVM keys were stored. Anything else, a single private-key import
   * included, is refused, never served by another of the wallet's keys.
   */
  private async loginKeyRoot(accountId: string): Promise<Uint8Array> {
    const account = (await this.fetchAccounts()).find(acc => sameWalletAccountId(acc.publicKey, accountId));
    if (!account) throw loginKeyUnavailable();
    const evmStorageKey = account.evmAddress && accEvmSecretKeyStrgKey(account.evmAddress.toLowerCase());
    if (evmStorageKey && (await isStored(evmStorageKey))) {
      return decodeLoginKeyRoot(await fetchAndDecryptOne<Hex>(evmStorageKey, this.vaultKey));
    }
    if (account.hdIndex >= 0 && (await this.fetchSeedPhraseStatus()) === 'stored') {
      // In memory only: an older account's record and stored keys stay as they are.
      const mnemonic = await fetchAndDecryptOne<string>(mnemonicStrgKey, this.vaultKey);
      const evmKey = deriveEvmKeyPair(mnemonic, account.type, account.hdIndex);
      if (account.evmAddress && evmKey.address.toLowerCase() !== account.evmAddress.toLowerCase()) {
        throw loginKeyUnavailable();
      }
      return decodeLoginKeyRoot(evmKey.privateKeyHex);
    }
    throw loginKeyUnavailable();
  }

  async signTransaction(publicKey: string, signingInputs: string, beforeSign?: () => void): Promise<string> {
    const secretKey = await fetchAndDecryptOne<string>(accAuthSecretKeyStrgKey(publicKey), this.vaultKey);
    beforeSign?.();
    const secretKeyBytes = new Uint8Array(Buffer.from(secretKey, 'hex'));
    const wasmSigningInputs = SigningInputs.deserialize(new Uint8Array(Buffer.from(signingInputs, 'hex')));
    const wasmSecretKey = AuthSecretKey.deserialize(secretKeyBytes);
    const signature = wasmSecretKey.signData(wasmSigningInputs);
    return Buffer.from(signature.serialize()).toString('hex');
  }

  private async assertRotationProposalCurrent(publicKey: string, transactionId?: string): Promise<void> {
    const row = transactionId ? await Repo.transactions.get(transactionId) : undefined;
    if (
      !row ||
      row.type !== 'replace-hot-key' ||
      row.extraInputs?.revokedSignerCommitment ||
      row.restoredFromBackup ||
      row.status !== ITransactionStatus.GeneratingTransaction
    ) {
      throw new PublicError(getMessage('recoveryActionUnavailable'));
    }
    const account = (await this.fetchAccounts()).find(candidate =>
      sameWalletAccountId(candidate.publicKey, row.accountId)
    );
    if (
      !account ||
      !isCurrentRotationRequest(row.extraInputs?.rotationRequest, account) ||
      (account.coldPublicKey ?? getAuthorizedRecoveryPublicKey(row)) !== publicKey
    ) {
      throw new PublicError(getMessage('recoveryActionUnavailable'));
    }
  }

  /**
   * Sign a word with the key matching `publicKey`. Routes by storage entity:
   * a Guardian account's `coldPublicKey` decrypts the cold blob from
   * `accColdSecretKeyStrgKey` and signs in WASM; everything else loads the
   * hot ciphertext from `accAuthSecretKeyStrgKey` and dispatches through the
   * secure-hot-key facade — JS fallback today, SE/StrongBox unwrap on mobile
   * once Phase 4 lands. Non-Guardian accounts that still keep a single key
   * under `accAuthSecretKeyStrgKey` fall through the hot path: the JS
   * fallback's deserialize+sign is identical to the previous implementation.
   */
  async signWord(
    publicKey: string,
    wordHex: string,
    transactionId?: string,
    rotationProposal?: true,
    beforeSign?: () => void
  ): Promise<string> {
    const accounts = await this.fetchAccounts();
    let account = accounts.find(acc => acc.coldPublicKey === publicKey);
    let transaction: ITransaction | undefined;
    if (!account && transactionId) {
      // A hot-key-only import stores no cold public key. The key the seed
      // prompt authorized for this transaction is that account's cold key.
      transaction = await Repo.transactions.get(transactionId);
      if (transaction && isRecoveryTransaction(transaction) && getRecoveryAuthorization(transaction, publicKey)) {
        const recoveryAccountId = transaction.accountId;
        account = accounts.find(acc => sameWalletAccountId(recoveryAccountId, acc.publicKey));
      }
    }
    const isCold = account !== undefined;
    if (isCold && beforeSign) throw new Error('Expected the Guardian hot signer');
    if (isCold && (await this.fetchSeedPhraseStatus()) !== 'stored') {
      if (!transactionId) throw new PublicError(getMessage('recoverySeedRequired'));
      transaction ??= await Repo.transactions.get(transactionId);
      if (
        !transaction ||
        !account ||
        !sameWalletAccountId(transaction.accountId, account.publicKey) ||
        !isRecoveryTransaction(transaction) ||
        transaction.status !== ITransactionStatus.GeneratingTransaction
      ) {
        throw new PublicError(getMessage('recoverySeedRequired'));
      }
      const secret = getRecoveryAuthorization(transaction, publicKey);
      if (!secret) throw new PublicError(getMessage('recoverySeedRequired'));
      if (rotationProposal === true) await this.assertRotationProposalCurrent(publicKey, transactionId);
      const key = AuthSecretKey.deserialize(secret);
      const word = Word.fromHex(wordHex);
      try {
        const signature = key.sign(word);
        try {
          return `0x${Buffer.from(signature.serialize().slice(1)).toString('hex')}`;
        } finally {
          signature.free();
        }
      } finally {
        key.free();
        word.free();
      }
    }
    if (isCold) {
      const coldHex = await fetchAndDecryptOne<string>(accColdSecretKeyStrgKey(publicKey), this.vaultKey);
      // Guardian signing already holds WASM. An account writer may itself be waiting for WASM.
      if (rotationProposal === true) await this.assertRotationProposalCurrent(publicKey, transactionId);
      const wasmSecretKey = AuthSecretKey.deserialize(new Uint8Array(Buffer.from(coldHex, 'hex')));
      const signature = wasmSecretKey.sign(Word.fromHex(wordHex));
      return `0x${Buffer.from(signature.serialize().slice(1)).toString('hex')}`;
    }

    if (rotationProposal === true) throw new PublicError(getMessage('recoveryActionUnavailable'));
    const hotCiphertext = await fetchAndDecryptOne<string>(accAuthSecretKeyStrgKey(publicKey), this.vaultKey);
    // Native signing can wait for biometrics and cannot run the review check after that wait.
    if (beforeSign && !secureHotKey.canSignHotDigestInline(hotCiphertext)) {
      throw new Error('This device key cannot enforce the Circle withdrawal review deadline');
    }
    beforeSign?.();
    return secureHotKey.signHotDigest(hotCiphertext, wordHex);
  }

  /**
   * Sign an EVM payload with the wallet-derived EVM key of the given Miden
   * account. The ONLY EVM API on the vault — its three operations back the
   * viem `toAccount` CustomSource callbacks of the frontend WalletClient
   * (see lib/epoch/evm-account.ts). Decrypts only the 32-byte leaf key
   * (never the mnemonic), signs, and lets every reference fall out of scope.
   * The relay key never signs here: see `signRelayDigest`.
   */
  async signEvm(accountPublicKey: string, operation: SignEvmOperation): Promise<Hex> {
    return withError('Failed to sign EVM payload', async () => {
      const { key } = await this.fetchEvmPrivateKey(accountPublicKey);
      const evmAccount = privateKeyToAccount(key);
      switch (operation.op) {
        case 'transaction':
          return evmAccount.signTransaction(parseTransaction(operation.serializedTransaction));
        case 'typed-data':
          return evmAccount.sign({ hash: operation.digest });
        case 'message':
          return evmAccount.signMessage({ message: { raw: operation.messageHex } });
      }
    });
  }

  /**
   * Sign one 32-byte digest with the relay key of the account. Only the relay sign action calls it, with a digest
   * that the backend built under the relay rules (`lib/miden/relay-key/sign-rules.ts`). The vault derives the relay
   * key from the decrypted EVM key for this call only, and refuses when its address is not the account's
   * `relayEvmAddress`.
   */
  async signRelayDigest(accountPublicKey: string, digest: Hex): Promise<Hex> {
    return withError('Failed to sign relay payload', async () => {
      if (!/^0x[0-9a-fA-F]{64}$/.test(digest)) throw new PublicError('Relay digest is not 32 bytes');
      const { account, key } = await this.fetchEvmPrivateKey(accountPublicKey);
      const relayAccount = relayEvmAccount(key);
      if (account.relayEvmAddress?.toLowerCase() !== relayAccount.address.toLowerCase()) {
        throw new PublicError('Account has no relay key');
      }
      return relayAccount.sign({ hash: digest });
    });
  }

  /** The account and its decrypted EVM private key. Throws a `PublicError` when either is missing. */
  private async fetchEvmPrivateKey(accountPublicKey: string): Promise<{ account: WalletAccount; key: Hex }> {
    const accounts = await this.fetchAccounts();
    const account = accounts.find(acc => sameWalletAccountId(acc.publicKey, accountPublicKey));
    if (!account?.evmAddress) {
      throw new PublicError('Account has no EVM key');
    }
    const key = await fetchAndDecryptOne<Hex>(accEvmSecretKeyStrgKey(account.evmAddress.toLowerCase()), this.vaultKey);
    if (!key) {
      throw new PublicError('EVM key not found');
    }
    return { account, key };
  }

  /**
   * Stamp `relayEvmAddress` on each account record that has a stored EVM key and no relay address, which is a record
   * from before relay keys existed. It needs no recovery phrase. Unlock runs it on the accounts write queue. An account
   * whose EVM key does not read is logged and skipped, and the next unlock tries it again. When no record changes, it
   * writes nothing, so a second run is a no-op.
   */
  async backfillRelayEvmAddresses(): Promise<void> {
    const relayAddresses = new Map<string, Hex>();
    for (const account of await this.fetchAccounts()) {
      if (account.relayEvmAddress || !account.evmAddress) continue;
      try {
        const evmStorageKey = accEvmSecretKeyStrgKey(account.evmAddress.toLowerCase());
        if (!(await isStored(evmStorageKey))) continue;
        const privateKeyHex = await fetchAndDecryptOne<Hex>(evmStorageKey, this.vaultKey);
        if (privateKeyToAccount(privateKeyHex).address.toLowerCase() !== account.evmAddress.toLowerCase()) {
          throw new Error('the stored EVM key does not match the account');
        }
        relayAddresses.set(account.publicKey, relayEvmAddressOf(privateKeyHex));
      } catch (error) {
        console.warn('[Vault.backfillRelayEvmAddresses] skipped an account:', error);
      }
    }
    if (relayAddresses.size === 0) return;
    // Read the records again just before the write, so the write keeps every other field as it is now.
    const accounts = (await this.fetchAccounts()).map(account => {
      const relayEvmAddress = relayAddresses.get(account.publicKey);
      return relayEvmAddress && !account.relayEvmAddress ? { ...account, relayEvmAddress } : account;
    });
    await encryptAndSaveMany([[accountsStrgKey, accounts]], this.vaultKey);
  }

  /**
   * Move the hot key of each account to the current wrap format of the native plugin (see `rewrapHotKey` in
   * `lib/secure-hot-key`), and store each blob that changed. Only mobile has a native wrapper. Unlock runs it on the
   * accounts write queue, so no account write can release a key between the read and the write of its blob. A key
   * that fails is logged and skipped: its old blob still signs, and the next unlock tries it again. When no blob
   * changes, it writes nothing, so a second run is a no-op.
   *
   * Each pass reserves one attempt from the migration budget of this app version (see `wrap-migration-budget`)
   * before calling native code. If no key fails, it gives the attempt back, so the native cleanup of older wrapper
   * keys continues at later unlocks. With no attempt left, or when the budget cannot record one, the pass does not run.
   */
  async rewrapHotKeys(): Promise<void> {
    if (!isMobile()) return;
    // The accounts are read before the reservation: a read that rejects ends the pass without spending an attempt.
    const hotPublicKeys = new Set<string>();
    for (const account of await this.fetchAccounts()) {
      if (account.hotPublicKey) hotPublicKeys.add(account.hotPublicKey);
    }
    if (!(await spendWrapMigrationAttempt('hotKeys'))) return;
    let migrated = false;
    // The first failure of the pass: one pass sends at most one failure report.
    let failure: { stage: WrapMigrationStage; cause: Error | undefined } | undefined;
    for (const hotPublicKey of hotPublicKeys) {
      let stage: WrapMigrationStage = 'blob_read';
      try {
        const storageKey = accAuthSecretKeyStrgKey(hotPublicKey);
        if (!(await isStored(storageKey))) continue;
        const ciphertext = await fetchAndDecryptOne<string>(storageKey, this.vaultKey);
        stage = 'native_rewrap';
        const rewrapped = await secureHotKey.rewrapHotKey(ciphertext);
        if (rewrapped === ciphertext) continue;
        stage = 'store_write';
        await encryptAndSaveMany([[storageKey, rewrapped]], this.vaultKey);
        migrated = true;
      } catch (error) {
        failure ??= { stage, cause: error instanceof Error ? error : undefined };
        console.warn('[Vault.rewrapHotKeys] skipped a hot key:', error);
      }
    }
    if (migrated) reportWrapMigrated('hot_key');
    if (failure) {
      reportWrapMigrationFailed('hot_key', failure.stage, failure.cause);
    } else {
      await refundWrapMigrationAttempt('hotKeys');
    }
  }

  /**
   * The compressed public key of the backup sync key, as lowercase hex, or null
   * when this wallet has no sync key (no stored phrase and no stored sync key).
   */
  async syncPublicKey(): Promise<string | null> {
    return this.withSyncSecretKey(syncPublicKeyHex);
  }

  /**
   * Sign `message` with the backup sync key (compact, over SHA-256 of the
   * message). Returns null when this wallet has no sync key. The key never
   * leaves this method.
   */
  async signWithSyncKey(message: string): Promise<Uint8Array | null> {
    return this.withSyncSecretKey(secret => signSyncMessage(secret, message));
  }

  /**
   * Compressed secp256k1 public key hex of the alerts push identity key.
   * Available both for phrase-backed wallets (SLIP-0010 `'miden alerts'`) and seedless hot-key wallets.
   */
  async alertsPublicKey(): Promise<string | null> {
    return this.withAlertsSecretKey(alertsPublicKeyHex);
  }

  /**
   * Sign a challenge string with the dedicated alerts identity key (compact secp256k1 over SHA-256).
   * Returns lowercase hex string or null when unavailable.
   */
  async signWithAlertsKey(message: string): Promise<string | null> {
    return this.withAlertsSecretKey(secret => bytesToHex(signAlertsMessage(secret, message)));
  }

  /** Base64url X25519 device encryption public key; private scalar stays encrypted under vaultKey. */
  async alertsE2eePublicKey(): Promise<string | null> {
    return this.withAlertsE2eeSecretKey(alertsE2eePublicKeyFromSecret);
  }

  /** Decrypts a server push E2EE envelope inside Vault without exposing the X25519 private scalar. */
  async decryptAlertEnvelope(
    envelopeB64Url: string,
    context: { profileId: string; deviceId: string; eventId: string }
  ): Promise<Record<string, unknown> | null> {
    return this.withAlertsE2eeSecretKey(secret => decryptAlertPayloadEnvelope(envelopeB64Url, secret, context));
  }

  /** The stored backup merge records, as stored (the caller parses them), or undefined when there are none. */
  async fetchBackupMergeRecords(): Promise<unknown> {
    return withError('Failed to fetch the backup merge records', async () => {
      if (!(await isStored(backupMergeStrgKey))) return undefined;
      return fetchAndDecryptOne<unknown>(backupMergeStrgKey, this.vaultKey);
    });
  }

  async saveBackupMergeRecords(records: BackupMergeRecords): Promise<void> {
    return withError('Failed to save the backup merge records', async () => {
      await encryptAndSaveMany([[backupMergeStrgKey, records]], this.vaultKey);
    });
  }

  /** Encrypted private badge witnesses and future credentials stored under `this.vaultKey`. */
  async fetchBadgeSyncPrivateRecord(): Promise<unknown> {
    const run = this.badgeSyncPrivateQueue.then(async () => {
      if (!(await isStored(badgeSyncPrivateStrgKey))) return undefined;
      return fetchAndDecryptOne<unknown>(badgeSyncPrivateStrgKey, this.vaultKey);
    });
    this.badgeSyncPrivateQueue = run.catch(() => {});
    return withError('Failed to fetch the private badge sync record', () => run);
  }

  async mergeBadgeSyncPrivateRecord(incomingInput: {
    witnesses?: Partial<Record<BadgeId, BadgeWitness>>;
    credentials?: Record<string, unknown>;
  }): Promise<{ record: BadgeSyncPrivateRecord; changed: boolean }> {
    const incoming = readBadgeSyncPrivateRecord({
      v: 1,
      witnesses: incomingInput.witnesses ?? {},
      credentials: incomingInput.credentials ?? {}
    });
    const run = this.badgeSyncPrivateQueue.then(async () => {
      const raw = (await isStored(badgeSyncPrivateStrgKey))
        ? await fetchAndDecryptOne<unknown>(badgeSyncPrivateStrgKey, this.vaultKey)
        : undefined;
      const current = readBadgeSyncPrivateRecord(raw);
      const merged = mergeBadgeSyncPrivateRecords(current, incoming);
      const changed = !sameBadgeSyncPrivateRecord(current, merged);
      if (changed) {
        await encryptAndSaveMany([[badgeSyncPrivateStrgKey, merged]], this.vaultKey);
      }
      return { record: merged, changed };
    });
    this.badgeSyncPrivateQueue = run.catch(() => {});
    return withError('Failed to merge the private badge sync record', () => run);
  }

  private readonly perpsDomainScope: HyperCoreDomainScope = {
    domainLabel: 'Perps',
    burnersStrgKey: perpsBurnersStrgKey,
    agentSecretKeyStrgKey: perpsAgentSecretKeyStrgKey,
    nonceHwmStrgKey: perpsNonceHwmStrgKey,
    burnersQueues: new Map<string, Promise<unknown>>(),
    agentQueues: new Map<string, Promise<unknown>>(),
    nonceQueues: new Map<string, Promise<number>>(),
    maxBurnerIndex: MAX_PERPS_BURNER_INDEX,
    deriveBurner: derivePerpsBurnerKey,
    defaultAlias: idx => `Trading ${idx + 1}`,
    allowVaultAddress: true,
    validateL1Action: (action, opts) =>
      validatePerpsL1Action(action, {
        closeOnly: opts.closeOnly,
        allowedBuilder: opts.allowedBuilder,
        maxBuilderFeeBps: opts.maxBuilderFeeBps
      }),
    validateUserAction: (action, opts) =>
      validatePerpsUserAction(action, {
        network: opts.network,
        closeOnly: opts.closeOnly,
        allowedBuilder: opts.allowedBuilder,
        maxBuilderFeeBps: opts.maxBuilderFeeBps
      }),
    userActionAuthPurpose: type => (type === 'spotSend' ? 'perps-spot-send' : 'perps-withdraw')
  };
  private readonly predictionsDomainScope: HyperCoreDomainScope = {
    domainLabel: 'Predictions',
    burnersStrgKey: predictionsBurnersStrgKey,
    agentSecretKeyStrgKey: predictionsAgentSecretKeyStrgKey,
    nonceHwmStrgKey: predictionsNonceHwmStrgKey,
    burnersQueues: new Map<string, Promise<unknown>>(),
    agentQueues: new Map<string, Promise<unknown>>(),
    nonceQueues: new Map<string, Promise<number>>(),
    maxBurnerIndex: MAX_PREDICTIONS_BURNER_INDEX,
    deriveBurner: derivePredictionsBurnerKey,
    defaultAlias: idx => `Predictions ${idx + 1}`,
    allowVaultAddress: false,
    validateL1Action: (action, opts) =>
      validatePredictionsL1Action(action, {
        closeOnly: opts.closeOnly,
        allowedBuilder: opts.allowedBuilder,
        maxBuilderFeeBps: opts.maxBuilderFeeBps
      }),
    validateUserAction: (action, opts) =>
      validatePredictionsUserAction(action, {
        network: opts.network,
        closeOnly: opts.closeOnly,
        burnerAddress: opts.burnerAddress,
        spotUsdcTokenId: opts.spotUsdcTokenId,
        allowedBuilder: opts.allowedBuilder,
        maxBuilderFeeBps: opts.maxBuilderFeeBps
      }),
    userActionAuthPurpose: type => (type === 'spotSend' ? 'predictions-spot-send' : 'predictions-withdraw')
  };
  private pendingPerpsAccountsUpdate: { accounts: WalletAccount[]; currentAccount: WalletAccount } | null = null;

  consumePerpsAccountsUpdate(): { accounts: WalletAccount[]; currentAccount: WalletAccount } | null {
    const pending = this.pendingPerpsAccountsUpdate;
    this.pendingPerpsAccountsUpdate = null;
    return pending;
  }

  /**
   * WASM-free lookup of an account's encrypted root EVM key by normalized public key.
   * NEVER calls `sameWalletAccountId()` so Perps hot paths never touch WASM.
   */
  private async fetchEvmPrivateKeyForPerps(accountPublicKey: string): Promise<Hex> {
    const target = normPerpsAccountKey(accountPublicKey);
    const accounts = await this.fetchAccounts();
    const account = accounts.find(acc => normPerpsAccountKey(acc.publicKey) === target);
    if (!account) {
      throw new PublicError('Account has no EVM key');
    }
    const keyPath = account.evmAddress ? accEvmSecretKeyStrgKey(account.evmAddress.toLowerCase()) : undefined;
    if (keyPath && (await isStored(keyPath))) {
      return fetchAndDecryptOne<Hex>(keyPath, this.vaultKey);
    }
    if (account.hdIndex >= 0 && (await this.fetchSeedPhraseStatus()) === 'stored') {
      const mnemonic = await fetchAndDecryptOne<string>(mnemonicStrgKey, this.vaultKey);
      const evmKey = deriveEvmKeyPair(mnemonic, account.type, account.hdIndex);
      if (account.evmAddress && evmKey.address.toLowerCase() !== account.evmAddress.toLowerCase()) {
        throw new PublicError('EVM key not found');
      }
      await persistEvmKey(this.vaultKey, evmKey.address, evmKey.privateKeyHex);
      if (!account.evmAddress || !account.relayEvmAddress) {
        await getAccountsWriteQueue().add(async () => {
          const latestAccounts = await this.fetchAccounts();
          const latestAccount = latestAccounts.find(acc => normPerpsAccountKey(acc.publicKey) === target);
          if (!latestAccount) {
            throw new PublicError('Account has no EVM key');
          }
          if (latestAccount.evmAddress && evmKey.address.toLowerCase() !== latestAccount.evmAddress.toLowerCase()) {
            throw new PublicError('EVM key not found');
          }
          if (latestAccount.evmAddress && latestAccount.relayEvmAddress) {
            return;
          }
          const relayEvmAddress = latestAccount.relayEvmAddress ?? relayEvmAddressOf(evmKey.privateKeyHex);
          const updatedAccounts = latestAccounts.map(acc =>
            normPerpsAccountKey(acc.publicKey) === target
              ? {
                  ...acc,
                  evmAddress: acc.evmAddress ?? evmKey.address,
                  relayEvmAddress: acc.relayEvmAddress ?? relayEvmAddress
                }
              : acc
          );
          await encryptAndSaveMany([[accountsStrgKey, updatedAccounts]], this.vaultKey);
          this.pendingPerpsAccountsUpdate = {
            accounts: updatedAccounts,
            currentAccount: await this.getCurrentAccount()
          };
        });
      }
      return evmKey.privateKeyHex;
    }
    throw new PublicError(account.evmAddress ? 'EVM key not found' : 'Account has no EVM key');
  }

  private async allocateScopedNonce(
    scope: HyperCoreDomainScope,
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork
  ): Promise<number> {
    const scopeKey = perpsAgentStorageSuffix(accountPublicKey, burnerIndex, network);
    const prevQueue = scope.nonceQueues.get(scopeKey) ?? Promise.resolve(0);
    const run = prevQueue
      .catch(() => 0)
      .then(async () => {
        const storageKey = scope.nonceHwmStrgKey(scopeKey);
        const prevHwm = (await isStored(storageKey)) ? await fetchAndDecryptOne<number>(storageKey, this.vaultKey) : 0;
        const now = Date.now();
        const next = Math.max(now, prevHwm + 1);
        if (next - now > MAX_PERPS_NONCE_DRIFT_MS) {
          throw new PublicError(`${scope.domainLabel} nonce drift exceeded 24 hours`);
        }
        await encryptAndSaveMany([[storageKey, next]], this.vaultKey);
        return next;
      });
    scope.nonceQueues.set(scopeKey, run);
    return run;
  }

  private enqueuePerpsScope<T>(
    queues: Map<string, Promise<unknown>>,
    scopeKey: string,
    op: () => Promise<T>
  ): Promise<T> {
    const prevQueue = queues.get(scopeKey) ?? Promise.resolve();
    const run = prevQueue.catch(() => undefined).then(op);
    queues.set(
      scopeKey,
      run.catch(() => undefined)
    );
    return run;
  }

  private async readOrSeedScopedBurners(
    scope: HyperCoreDomainScope,
    accountPublicKey: string
  ): Promise<HyperCoreBurnerRecord[]> {
    const normKey = normPerpsAccountKey(accountPublicKey);
    const storageKey = scope.burnersStrgKey(normKey);
    if (await isStored(storageKey)) {
      const stored = await fetchAndDecryptOne<HyperCoreBurnerRecord[]>(storageKey, this.vaultKey);
      if (Array.isArray(stored) && stored.length > 0) return stored;
    }
    const evmRootKey = await this.fetchEvmPrivateKeyForPerps(accountPublicKey);
    const burner0 = scope.deriveBurner(evmRootKey, 0);
    const initial: HyperCoreBurnerRecord[] = [
      {
        index: 0,
        address: burner0.address,
        alias: scope.defaultAlias(0),
        createdAt: Date.now()
      }
    ];
    await encryptAndSaveMany([[storageKey, initial]], this.vaultKey);
    return initial;
  }

  private listScopedBurners(scope: HyperCoreDomainScope, accountPublicKey: string): Promise<HyperCoreBurnerRecord[]> {
    return this.enqueuePerpsScope(scope.burnersQueues, normPerpsAccountKey(accountPublicKey), () =>
      withError(`Failed to list ${scope.domainLabel} trading addresses`, () =>
        this.readOrSeedScopedBurners(scope, accountPublicKey)
      )
    );
  }

  private previewScopedBurnerAddresses(
    scope: HyperCoreDomainScope,
    accountPublicKey: string,
    startIndex: number,
    count: number
  ): Promise<Array<{ index: number; address: Address }>> {
    return withError(`Failed to preview ${scope.domainLabel} trading addresses`, async () => {
      if (!Number.isSafeInteger(startIndex) || startIndex < 0) {
        throw new PublicError(`Invalid ${scope.domainLabel} start index`);
      }
      if (!Number.isSafeInteger(count) || count < 1 || count > 20) {
        throw new PublicError(`Invalid ${scope.domainLabel} preview count`);
      }
      if (startIndex > scope.maxBurnerIndex) {
        return [];
      }
      const evmRootKey = await this.fetchEvmPrivateKeyForPerps(accountPublicKey);
      const endIndex = Math.min(startIndex + count - 1, scope.maxBurnerIndex);
      const out: Array<{ index: number; address: Address }> = [];
      for (let idx = startIndex; idx <= endIndex; idx += 1) {
        const derived = scope.deriveBurner(evmRootKey, idx);
        out.push({ index: idx, address: derived.address });
      }
      return out;
    });
  }

  private createScopedBurner(
    scope: HyperCoreDomainScope,
    accountPublicKey: string,
    alias?: string
  ): Promise<HyperCoreBurnerRecord> {
    const normKey = normPerpsAccountKey(accountPublicKey);
    return this.enqueuePerpsScope(scope.burnersQueues, normKey, () =>
      withError(`Failed to create ${scope.domainLabel} trading address`, async () => {
        const existing = await this.readOrSeedScopedBurners(scope, accountPublicKey);
        const maxIdx = existing.reduce((max, item) => Math.max(max, item.index), -1);
        const nextIdx = maxIdx + 1;
        if (nextIdx > scope.maxBurnerIndex) {
          throw new PublicError(`Maximum number of ${scope.domainLabel} trading addresses reached`);
        }
        const evmRootKey = await this.fetchEvmPrivateKeyForPerps(accountPublicKey);
        const derived = scope.deriveBurner(evmRootKey, nextIdx);
        const cleanAlias = alias?.trim().slice(0, 32) || scope.defaultAlias(nextIdx);
        const record: HyperCoreBurnerRecord = {
          index: nextIdx,
          address: derived.address,
          alias: cleanAlias,
          createdAt: Date.now()
        };
        await encryptAndSaveMany([[scope.burnersStrgKey(normKey), [...existing, record]]], this.vaultKey);
        return record;
      })
    );
  }

  private renameScopedBurner(
    scope: HyperCoreDomainScope,
    accountPublicKey: string,
    burnerIndex: number,
    alias: string
  ): Promise<HyperCoreBurnerRecord[]> {
    const normKey = normPerpsAccountKey(accountPublicKey);
    return this.enqueuePerpsScope(scope.burnersQueues, normKey, () =>
      withError(`Failed to rename ${scope.domainLabel} trading address`, async () => {
        const trimmed = alias.trim();
        if (!trimmed || trimmed.length > 32) {
          throw new PublicError('Trading address alias must be 1 to 32 characters');
        }
        const list = await this.readOrSeedScopedBurners(scope, accountPublicKey);
        if (!list.some(b => b.index === burnerIndex)) {
          throw new PublicError(`${scope.domainLabel} trading address not found`);
        }
        const updated = list.map(b => (b.index === burnerIndex ? { ...b, alias: trimmed } : b));
        await encryptAndSaveMany([[scope.burnersStrgKey(normKey), updated]], this.vaultKey);
        return updated;
      })
    );
  }

  private restoreScopedBurners(
    scope: HyperCoreDomainScope,
    accountPublicKey: string,
    discovered: Array<{ index: number; activatedOnHyperCore?: boolean }>
  ): Promise<HyperCoreBurnerRecord[]> {
    const normKey = normPerpsAccountKey(accountPublicKey);
    return this.enqueuePerpsScope(scope.burnersQueues, normKey, () =>
      withError(`Failed to restore ${scope.domainLabel} trading addresses`, async () => {
        const evmRootKey = await this.fetchEvmPrivateKeyForPerps(accountPublicKey);
        const existing = await this.readOrSeedScopedBurners(scope, accountPublicKey);
        const byIndex = new Map<number, HyperCoreBurnerRecord>(existing.map(b => [b.index, b]));

        for (const item of discovered) {
          if (!Number.isSafeInteger(item.index) || item.index < 0 || item.index > scope.maxBurnerIndex) continue;
          const current = byIndex.get(item.index);
          if (current) {
            if (item.activatedOnHyperCore !== undefined) {
              byIndex.set(item.index, { ...current, activatedOnHyperCore: item.activatedOnHyperCore });
            }
          } else {
            const derived = scope.deriveBurner(evmRootKey, item.index);
            byIndex.set(item.index, {
              index: item.index,
              address: derived.address,
              alias: scope.defaultAlias(item.index),
              createdAt: Date.now(),
              ...(item.activatedOnHyperCore === undefined ? {} : { activatedOnHyperCore: item.activatedOnHyperCore })
            });
          }
        }

        const sorted = [...byIndex.values()].sort((a, b) => a.index - b.index);
        await encryptAndSaveMany([[scope.burnersStrgKey(normKey), sorted]], this.vaultKey);
        return sorted;
      })
    );
  }

  private async ensureScopedAgent(
    scope: HyperCoreDomainScope,
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork,
    opts: { forceRotate?: boolean } = {}
  ): Promise<PerpsEnsureAgentResult> {
    const scopeKey = perpsAgentStorageSuffix(accountPublicKey, burnerIndex, network);
    return this.enqueuePerpsScope(scope.agentQueues, scopeKey, () =>
      withError(`Failed to prepare ${scope.domainLabel} trading agent`, async () => {
        const storageKey = scope.agentSecretKeyStrgKey(scopeKey);

        let agentRecord: StoredHyperCoreAgentKey | null =
          !opts.forceRotate && (await isStored(storageKey))
            ? await fetchAndDecryptOne<StoredHyperCoreAgentKey>(storageKey, this.vaultKey)
            : null;

        if (agentRecord?.approved) {
          return {
            agentAddress: agentRecord.address,
            alreadyApproved: true
          };
        }

        const evmRootKey = await this.fetchEvmPrivateKeyForPerps(accountPublicKey);
        const burner = scope.deriveBurner(evmRootKey, burnerIndex);

        if (!agentRecord) {
          let candidateBytes = secp256k1.utils.randomSecretKey();
          let scalar = BigInt(`0x${bytesToHex(candidateBytes)}`);
          while (scalar <= 0n || scalar >= SECP256K1_ORDER) {
            candidateBytes = secp256k1.utils.randomSecretKey();
            scalar = BigInt(`0x${bytesToHex(candidateBytes)}`);
          }
          const privateKey: Hex = `0x${bytesToHex(candidateBytes)}`;
          const account = privateKeyToAccount(privateKey);
          agentRecord = {
            privateKey,
            address: account.address,
            createdAt: Date.now(),
            approved: false
          };
          await encryptAndSaveMany([[storageKey, agentRecord]], this.vaultKey);
        }

        const nonce = await this.allocateScopedNonce(scope, accountPublicKey, burnerIndex, network);
        const approveAgentAction: Extract<HyperliquidUserActionPayload, { type: 'approveAgent' }> = {
          type: 'approveAgent',
          hyperliquidChain: network === 'mainnet' ? 'Mainnet' : 'Testnet',
          signatureChainId: '0x66eee',
          agentAddress: agentRecord.address,
          agentName: 'Bread',
          nonce
        };
        const rawSig = await signPerpsUserActionTypedData(
          privateKeyToAccount(burner.privateKey),
          network,
          approveAgentAction
        );

        return {
          agentAddress: agentRecord.address,
          approveAgentAction,
          signature: signatureToHyperliquidWire(rawSig),
          nonce,
          alreadyApproved: agentRecord.approved
        };
      })
    );
  }

  private async markScopedAgentApproved(
    scope: HyperCoreDomainScope,
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork,
    agentAddress: Address
  ): Promise<void> {
    const scopeKey = perpsAgentStorageSuffix(accountPublicKey, burnerIndex, network);
    return this.enqueuePerpsScope(scope.agentQueues, scopeKey, () =>
      withError(`Failed to mark ${scope.domainLabel} trading agent approved`, async () => {
        const storageKey = scope.agentSecretKeyStrgKey(scopeKey);
        if (!(await isStored(storageKey))) throw new PublicError('AGENT_NOT_INITIALIZED');
        const existing = await fetchAndDecryptOne<StoredHyperCoreAgentKey>(storageKey, this.vaultKey);
        if (existing.address.toLowerCase() !== agentAddress.toLowerCase()) {
          throw new PublicError('AGENT_MISMATCH');
        }
        if (!existing.approved) {
          await encryptAndSaveMany([[storageKey, { ...existing, approved: true }]], this.vaultKey);
        }
      })
    );
  }

  private signScopedBurnerEvmOp(
    scope: HyperCoreDomainScope,
    accountPublicKey: string,
    burnerIndex: number,
    request: unknown,
    opts: {
      cctpConfig: PerpsCctpFundingConfig;
      relayConfig: RelayConfig;
      closeOnly: boolean;
      withdrawTarget?: PerpsBurnerEvmWithdrawTarget;
    }
  ): Promise<
    | {
        op: 'authorization';
        authorization: { address: Address; chainId: number; nonce: number; r: Hex; s: Hex; yParity: 0 | 1 };
      }
    | { op: 'batch'; digest: Hex; signature: Hex }
  > {
    return withError(`Failed to sign ${scope.domainLabel} EVM operation`, async () => {
      const evmRootKey = await this.fetchEvmPrivateKeyForPerps(accountPublicKey);
      const burner = scope.deriveBurner(evmRootKey, burnerIndex);
      const plan = (() => {
        try {
          return planPerpsBurnerEvmSignature(request, {
            burnerAddress: burner.address,
            cctpConfig: opts.cctpConfig,
            relayConfig: opts.relayConfig,
            nowSeconds: Math.floor(Date.now() / 1000),
            closeOnly: opts.closeOnly,
            withdrawTarget: opts.withdrawTarget
          });
        } catch (err) {
          if (err instanceof PerpsSignRuleError) throw new PublicError(err.message);
          throw err;
        }
      })();

      const signature = await privateKeyToAccount(burner.privateKey).sign({ hash: plan.digest });
      if (plan.op === 'authorization') {
        const parsed = parseSignature(signature);
        const yParity: 0 | 1 = parsed.yParity === 1 || parsed.v === 28n ? 1 : 0;
        return {
          op: 'authorization',
          authorization: { ...plan.authorization, r: parsed.r, s: parsed.s, yParity }
        };
      }
      return { op: 'batch', digest: plan.digest, signature };
    });
  }

  async listPerpsBurners(accountPublicKey: string): Promise<PerpsBurnerMetadata[]> {
    return this.listScopedBurners(this.perpsDomainScope, accountPublicKey);
  }

  async previewPerpsBurnerAddresses(
    accountPublicKey: string,
    startIndex: number,
    count: number
  ): Promise<Array<{ index: number; address: Address }>> {
    return this.previewScopedBurnerAddresses(this.perpsDomainScope, accountPublicKey, startIndex, count);
  }

  async createPerpsBurner(accountPublicKey: string, alias?: string): Promise<PerpsBurnerMetadata> {
    return this.createScopedBurner(this.perpsDomainScope, accountPublicKey, alias);
  }

  async renamePerpsBurner(
    accountPublicKey: string,
    burnerIndex: number,
    alias: string
  ): Promise<PerpsBurnerMetadata[]> {
    return this.renameScopedBurner(this.perpsDomainScope, accountPublicKey, burnerIndex, alias);
  }

  async restorePerpsBurners(
    accountPublicKey: string,
    discovered: Array<{ index: number; activatedOnHyperCore?: boolean }>
  ): Promise<PerpsBurnerMetadata[]> {
    return this.restoreScopedBurners(this.perpsDomainScope, accountPublicKey, discovered);
  }

  async ensurePerpsAgent(
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork,
    opts: { forceRotate?: boolean } = {}
  ) {
    return this.ensureScopedAgent(this.perpsDomainScope, accountPublicKey, burnerIndex, network, opts);
  }

  async markPerpsAgentApproved(
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork,
    agentAddress: Address
  ): Promise<void> {
    return this.markScopedAgentApproved(this.perpsDomainScope, accountPublicKey, burnerIndex, network, agentAddress);
  }

  private signScopedL1Action(
    scope: HyperCoreDomainScope,
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork,
    action: unknown,
    opts: HyperCoreL1SignOpts
  ): Promise<{ signature: HyperliquidWireSignature; nonce: number; rawHex: Hex; agentAddress: Address }> {
    const scopeKey = perpsAgentStorageSuffix(accountPublicKey, burnerIndex, network);
    return this.enqueuePerpsScope(scope.agentQueues, scopeKey, () =>
      withError(`Failed to sign ${scope.domainLabel} L1 action`, async () => {
        if (!scope.allowVaultAddress && opts.vaultAddress !== undefined) {
          throw new PublicError(`${scope.domainLabel} actions do not support vault addresses`);
        }
        const check = scope.validateL1Action(action, opts);
        if (!check.ok) throw new PublicError(check.reason);

        const storageKey = scope.agentSecretKeyStrgKey(scopeKey);
        if (!(await isStored(storageKey))) {
          throw new PublicError('AGENT_NOT_INITIALIZED');
        }
        const agent = await fetchAndDecryptOne<StoredHyperCoreAgentKey>(storageKey, this.vaultKey);
        if (!agent.approved) {
          throw new PublicError('AGENT_NOT_APPROVED');
        }
        const nonce = await this.allocateScopedNonce(scope, accountPublicKey, burnerIndex, network);
        const vaultAddress = scope.allowVaultAddress ? opts.vaultAddress : undefined;
        const { typedData } = hashPerpsL1Action(network, action, nonce, vaultAddress, opts.expiresAfter);
        const rawHex = await privateKeyToAccount(agent.privateKey).signTypedData(typedData);
        return {
          signature: signatureToHyperliquidWire(rawHex),
          nonce,
          rawHex,
          agentAddress: agent.address
        };
      })
    );
  }

  private signScopedUserAction(
    scope: HyperCoreDomainScope,
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork,
    action: HyperliquidUserActionPayload,
    opts: HyperCoreUserSignOpts
  ): Promise<{
    action: HyperliquidUserActionPayload;
    signature: HyperliquidWireSignature;
    nonce: number;
    rawHex: Hex;
    burnerAddress: Address;
  }> {
    return withError(`Failed to sign ${scope.domainLabel} user action`, async () => {
      // Always derive the Vault burner address first before running any sign rule or prompt.
      const evmRootKey = await this.fetchEvmPrivateKeyForPerps(accountPublicKey);
      const burner = scope.deriveBurner(evmRootKey, burnerIndex);

      const check = scope.validateUserAction(action, { ...opts, network, burnerAddress: burner.address });
      if (!check.ok) throw new PublicError(check.reason);

      if (action.type === 'withdraw3' || action.type === 'spotSend') {
        const expectedPurpose = scope.userActionAuthPurpose(action.type);
        if (opts.authPurpose !== undefined && opts.authPurpose !== expectedPurpose) {
          throw new PublicError(`Invalid auth purpose for ${action.type}`);
        }
        if (opts.platformCredential !== undefined) {
          await Vault.verifyProtector(opts.credential, expectedPurpose, opts.platformCredential);
        } else {
          await Vault.verifyProtector(opts.credential, expectedPurpose);
        }
      } else if (opts.authPurpose !== undefined) {
        throw new PublicError(`Invalid auth purpose for ${action.type}`);
      }

      const allocated = await this.allocateScopedNonce(scope, accountPublicKey, burnerIndex, network);
      const { hyperliquidChain, signatureChainId } = resolveHyperliquidUserChain(network, action);
      const payload: HyperliquidUserActionPayload =
        action.type === 'withdraw3' || action.type === 'spotSend'
          ? { ...action, hyperliquidChain, signatureChainId, time: allocated }
          : { ...action, hyperliquidChain, signatureChainId, nonce: allocated };
      const rawHex = await signPerpsUserActionTypedData(privateKeyToAccount(burner.privateKey), network, payload);
      return {
        action: payload,
        signature: signatureToHyperliquidWire(rawHex),
        nonce: allocated,
        rawHex,
        burnerAddress: burner.address
      };
    });
  }

  async signPerpsL1Action(
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork,
    action: unknown,
    opts: {
      closeOnly: boolean;
      allowedBuilder?: Address;
      maxBuilderFeeBps?: number;
      vaultAddress?: Address;
      expiresAfter?: number;
    }
  ): Promise<{ signature: HyperliquidWireSignature; nonce: number; rawHex: Hex; agentAddress: Address }> {
    return this.signScopedL1Action(this.perpsDomainScope, accountPublicKey, burnerIndex, network, action, opts);
  }

  async signPerpsUserAction(
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork,
    action: HyperliquidUserActionPayload,
    opts: {
      closeOnly: boolean;
      allowedBuilder?: Address;
      maxBuilderFeeBps: number;
      credential?: string;
      platformCredential?: PlatformAuthCredential;
      authPurpose?: AuthPurpose;
    }
  ): Promise<{
    action: HyperliquidUserActionPayload;
    signature: HyperliquidWireSignature;
    nonce: number;
    rawHex: Hex;
    burnerAddress: Address;
  }> {
    return this.signScopedUserAction(this.perpsDomainScope, accountPublicKey, burnerIndex, network, action, opts);
  }

  async signPerpsBurnerEvmOp(
    accountPublicKey: string,
    burnerIndex: number,
    request: unknown,
    opts: {
      cctpConfig: PerpsCctpFundingConfig;
      relayConfig: RelayConfig;
      closeOnly: boolean;
      withdrawTarget?: PerpsBurnerEvmWithdrawTarget;
    }
  ) {
    return this.signScopedBurnerEvmOp(this.perpsDomainScope, accountPublicKey, burnerIndex, request, opts);
  }

  async listPredictionsBurners(accountPublicKey: string): Promise<PredictionsBurnerMetadata[]> {
    return this.listScopedBurners(this.predictionsDomainScope, accountPublicKey);
  }

  async previewPredictionsBurnerAddresses(
    accountPublicKey: string,
    startIndex: number,
    count: number
  ): Promise<Array<{ index: number; address: Address }>> {
    return this.previewScopedBurnerAddresses(this.predictionsDomainScope, accountPublicKey, startIndex, count);
  }

  async createPredictionsBurner(accountPublicKey: string, alias?: string): Promise<PredictionsBurnerMetadata> {
    return this.createScopedBurner(this.predictionsDomainScope, accountPublicKey, alias);
  }

  async renamePredictionsBurner(
    accountPublicKey: string,
    burnerIndex: number,
    alias: string
  ): Promise<PredictionsBurnerMetadata[]> {
    return this.renameScopedBurner(this.predictionsDomainScope, accountPublicKey, burnerIndex, alias);
  }

  async restorePredictionsBurners(
    accountPublicKey: string,
    discovered: Array<{ index: number; activatedOnHyperCore?: boolean }>
  ): Promise<PredictionsBurnerMetadata[]> {
    return this.restoreScopedBurners(this.predictionsDomainScope, accountPublicKey, discovered);
  }

  async ensurePredictionsAgent(
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork,
    opts: { forceRotate?: boolean } = {}
  ) {
    return this.ensureScopedAgent(this.predictionsDomainScope, accountPublicKey, burnerIndex, network, opts);
  }

  async markPredictionsAgentApproved(
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork,
    agentAddress: Address
  ): Promise<void> {
    return this.markScopedAgentApproved(
      this.predictionsDomainScope,
      accountPublicKey,
      burnerIndex,
      network,
      agentAddress
    );
  }

  async signPredictionsL1Action(
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork,
    action: unknown,
    opts: {
      closeOnly: boolean;
      vaultAddress?: Address;
      expiresAfter?: number;
      allowedBuilder?: Address;
      maxBuilderFeeBps?: number;
    }
  ): Promise<{ signature: HyperliquidWireSignature; nonce: number; rawHex: Hex; agentAddress: Address }> {
    return this.signScopedL1Action(this.predictionsDomainScope, accountPublicKey, burnerIndex, network, action, opts);
  }

  async signPredictionsUserAction(
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork,
    action: HyperliquidUserActionPayload,
    opts: {
      closeOnly: boolean;
      spotUsdcTokenId?: string;
      allowedBuilder?: Address;
      maxBuilderFeeBps: number;
      credential?: string;
      platformCredential?: PlatformAuthCredential;
    }
  ): Promise<{
    action: HyperliquidUserActionPayload;
    signature: HyperliquidWireSignature;
    nonce: number;
    rawHex: Hex;
    burnerAddress: Address;
  }> {
    return this.signScopedUserAction(this.predictionsDomainScope, accountPublicKey, burnerIndex, network, action, opts);
  }

  async signPredictionsBurnerEvmOp(
    accountPublicKey: string,
    burnerIndex: number,
    request: unknown,
    opts: {
      cctpConfig: PerpsCctpFundingConfig;
      relayConfig: RelayConfig;
      closeOnly: boolean;
      withdrawTarget?: PerpsBurnerEvmWithdrawTarget;
    }
  ) {
    return this.signScopedBurnerEvmOp(this.predictionsDomainScope, accountPublicKey, burnerIndex, request, opts);
  }

  private readonly shieldSitesQueues = new Map<string, Promise<unknown>>();
  private readonly shieldTransitQueues = new Map<string, Promise<unknown>>();

  private toPublicShieldBurner(accountPublicKey: string, site: StoredShieldSiteState): IShieldBurner {
    return {
      origin: site.origin,
      accountPublicKey,
      siteIndex: site.siteIndex,
      epoch: site.epoch,
      retry: site.retry,
      address: site.address,
      mode: site.mode,
      chainId: site.chainId,
      dirtyApprovals: site.dirtyApprovals,
      activeApprovals: site.activeApprovals,
      createdAt: site.createdAt,
      lastActiveAt: site.lastActiveAt,
      ...(site.retiredAt !== undefined ? { retiredAt: site.retiredAt } : {})
    };
  }

  private async mirrorShieldBurnerToRepo(burner: IShieldBurner): Promise<void> {
    try {
      await Repo.shieldBurners?.put(burner);
    } catch {
      // Optional Dexie mirror; unit tests that mock Repo without shieldBurners skip cleanly.
    }
  }

  private async readShieldVaultState(accountPublicKey: string): Promise<ShieldVaultState> {
    const key = shieldSitesStrgKey(normPerpsAccountKey(accountPublicKey));
    if (await isStored(key)) {
      const stored = await fetchAndDecryptOne<ShieldVaultState>(key, this.vaultKey);
      if (stored && typeof stored.nextSiteIndex === 'number' && stored.sites && typeof stored.sites === 'object') {
        return stored;
      }
    }
    return { nextSiteIndex: 0, sites: {} };
  }

  private async mutateShieldSiteState(
    accountPublicKey: string,
    originInput: string,
    errMessage: string,
    mutate: (ctx: {
      origin: string;
      state: ShieldVaultState;
      existing: StoredShieldSiteState | undefined;
    }) => Promise<{ site: StoredShieldSiteState; nextState?: ShieldVaultState; persist?: boolean }>
  ): Promise<IShieldBurner> {
    const origin = normalizeShieldOrigin(originInput);
    const normKey = normPerpsAccountKey(accountPublicKey);
    return this.enqueuePerpsScope(this.shieldSitesQueues, normKey, () =>
      withError(errMessage, async () => {
        const state = await this.readShieldVaultState(accountPublicKey);
        const result = await mutate({ origin, state, existing: state.sites[origin] });
        if (result.persist !== false) {
          const nextState = result.nextState ?? {
            ...state,
            sites: { ...state.sites, [origin]: result.site }
          };
          await encryptAndSaveMany([[shieldSitesStrgKey(normKey), nextState]], this.vaultKey);
        }
        const pub = this.toPublicShieldBurner(accountPublicKey, result.site);
        if (result.persist !== false) {
          await this.mirrorShieldBurnerToRepo(pub);
        }
        return pub;
      })
    );
  }

  async getOrCreateShieldBurner(
    accountPublicKey: string,
    originInput: string,
    chainId: number,
    mode: IShieldBurner['mode'] = 'sticky'
  ): Promise<IShieldBurner> {
    return this.mutateShieldSiteState(
      accountPublicKey,
      originInput,
      'Failed to prepare Shield burner',
      async ({ origin, state, existing }) => {
        const now = Date.now();
        if (existing && existing.retiredAt === undefined) {
          return { site: { ...existing, lastActiveAt: now } };
        }

        const evmRootKey = await this.fetchEvmPrivateKeyForPerps(accountPublicKey);
        const siteIndex = existing ? existing.siteIndex : state.nextSiteIndex;
        const epoch = existing ? existing.epoch + 1 : 0;
        if (!existing && siteIndex > MAX_SHIELD_SITE_INDEX) {
          throw new PublicError('Maximum Shield site capacity reached');
        }
        if (epoch > MAX_SHIELD_EPOCH) {
          throw new PublicError('Maximum Shield epoch capacity reached for this site');
        }
        const derived = deriveShieldBurnerKey(evmRootKey, siteIndex, epoch);
        const created: StoredShieldSiteState = {
          origin,
          siteIndex,
          epoch,
          retry: derived.retry,
          address: derived.address,
          mode,
          chainId,
          dirtyApprovals: false,
          activeApprovals: [],
          createdAt: now,
          lastActiveAt: now,
          retiredEpochs: existing?.retiredEpochs ?? []
        };
        return {
          site: created,
          nextState: {
            nextSiteIndex: existing ? state.nextSiteIndex : siteIndex + 1,
            sites: { ...state.sites, [origin]: created }
          }
        };
      }
    );
  }

  async rotateShieldBurner(accountPublicKey: string, originInput: string, chainId: number): Promise<IShieldBurner> {
    return this.mutateShieldSiteState(
      accountPublicKey,
      originInput,
      'Failed to rotate Shield burner',
      async ({ origin, existing }) => {
        if (!existing) {
          throw new PublicError('No Shield burner found for this origin');
        }
        const now = Date.now();
        const nextEpoch = existing.epoch + 1;
        if (nextEpoch > MAX_SHIELD_EPOCH) {
          throw new PublicError('Maximum Shield epoch capacity reached for this site');
        }
        const evmRootKey = await this.fetchEvmPrivateKeyForPerps(accountPublicKey);
        const derived = deriveShieldBurnerKey(evmRootKey, existing.siteIndex, nextEpoch);
        const retiredEpochs =
          existing.retiredAt === undefined
            ? [
                ...existing.retiredEpochs,
                {
                  epoch: existing.epoch,
                  address: existing.address,
                  chainId: existing.chainId,
                  mode: existing.mode,
                  createdAt: existing.createdAt,
                  retiredAt: now
                }
              ]
            : existing.retiredEpochs;
        const rotated: StoredShieldSiteState = {
          origin,
          siteIndex: existing.siteIndex,
          epoch: nextEpoch,
          retry: derived.retry,
          address: derived.address,
          mode: existing.mode,
          chainId: chainId || existing.chainId,
          dirtyApprovals: false,
          activeApprovals: [],
          createdAt: now,
          lastActiveAt: now,
          retiredEpochs
        };
        return { site: rotated };
      }
    );
  }

  async retireShieldBurner(accountPublicKey: string, originInput: string): Promise<IShieldBurner> {
    return this.mutateShieldSiteState(
      accountPublicKey,
      originInput,
      'Failed to retire Shield burner',
      async ({ existing }) => {
        if (!existing) {
          throw new PublicError('No Shield burner found for this origin');
        }
        if (existing.retiredAt !== undefined) {
          return { site: existing, persist: false };
        }
        const now = Date.now();
        const retired: StoredShieldSiteState = {
          ...existing,
          dirtyApprovals: false,
          activeApprovals: [],
          retiredAt: now,
          lastActiveAt: now,
          retiredEpochs: [
            ...existing.retiredEpochs,
            {
              epoch: existing.epoch,
              address: existing.address,
              chainId: existing.chainId,
              mode: existing.mode,
              createdAt: existing.createdAt,
              retiredAt: now
            }
          ]
        };
        return { site: retired };
      }
    );
  }

  async listShieldBurners(accountPublicKey: string, includeRetired = false): Promise<IShieldBurner[]> {
    const normKey = normPerpsAccountKey(accountPublicKey);
    return this.enqueuePerpsScope(this.shieldSitesQueues, normKey, () =>
      withError('Failed to list Shield burners', async () => {
        const state = await this.readShieldVaultState(accountPublicKey);
        const out: IShieldBurner[] = [];
        for (const site of Object.values(state.sites)) {
          if (site.retiredAt === undefined) {
            out.push(this.toPublicShieldBurner(accountPublicKey, site));
          }
          if (includeRetired) {
            for (const past of site.retiredEpochs) {
              out.push({
                origin: site.origin,
                accountPublicKey,
                siteIndex: site.siteIndex,
                epoch: past.epoch,
                retry: 0,
                address: past.address,
                mode: past.mode,
                chainId: past.chainId,
                dirtyApprovals: false,
                activeApprovals: [],
                createdAt: past.createdAt,
                lastActiveAt: past.retiredAt,
                retiredAt: past.retiredAt
              });
            }
          }
        }
        return out.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
      })
    );
  }

  async updateShieldBurner(
    accountPublicKey: string,
    originInput: string,
    patch: ShieldBurnerPatch
  ): Promise<IShieldBurner> {
    return this.mutateShieldSiteState(
      accountPublicKey,
      originInput,
      'Failed to update Shield burner',
      async ({ existing }) => {
        if (!existing) {
          throw new PublicError('No Shield burner found for this origin');
        }
        if (existing.retiredAt !== undefined) {
          throw new PublicError('Shield burner is retired for this origin');
        }
        if (patch.expectedEpoch !== undefined && existing.epoch !== patch.expectedEpoch) {
          throw new PublicError('Shield burner epoch mismatch');
        }
        if (
          patch.expectedAddress !== undefined &&
          existing.address.toLowerCase() !== patch.expectedAddress.toLowerCase()
        ) {
          throw new PublicError('Shield burner address mismatch');
        }
        const updated: StoredShieldSiteState = {
          ...existing,
          ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
          ...(patch.chainId !== undefined ? { chainId: patch.chainId } : {}),
          ...(patch.dirtyApprovals !== undefined ? { dirtyApprovals: patch.dirtyApprovals } : {}),
          ...(patch.activeApprovals !== undefined ? { activeApprovals: patch.activeApprovals } : {}),
          lastActiveAt: patch.lastActiveAt ?? Date.now()
        };
        return { site: updated };
      }
    );
  }

  async previewShieldAddresses(
    accountPublicKey: string,
    startSiteIndex: number,
    siteCount: number,
    epochsPerSite: number,
    startEpoch = 0
  ): Promise<Array<{ siteIndex: number; epoch: number; address: Address }>> {
    return withError('Failed to preview Shield recovery addresses', async () => {
      if (
        !Number.isSafeInteger(startSiteIndex) ||
        startSiteIndex < 0 ||
        !Number.isSafeInteger(siteCount) ||
        siteCount < 1 ||
        siteCount > 25 ||
        !Number.isSafeInteger(epochsPerSite) ||
        epochsPerSite < 1 ||
        epochsPerSite > 10 ||
        !Number.isSafeInteger(startEpoch) ||
        startEpoch < 0 ||
        startEpoch > MAX_SHIELD_EPOCH
      ) {
        throw new PublicError('Invalid Shield recovery preview range');
      }
      const evmRootKey = await this.fetchEvmPrivateKeyForPerps(accountPublicKey);
      const out: Array<{ siteIndex: number; epoch: number; address: Address }> = [];
      const endSite = Math.min(startSiteIndex + siteCount - 1, MAX_SHIELD_SITE_INDEX);
      const endEpoch = Math.min(startEpoch + epochsPerSite, MAX_SHIELD_EPOCH + 1);
      for (let siteIndex = startSiteIndex; siteIndex <= endSite; siteIndex += 1) {
        for (let epoch = startEpoch; epoch < endEpoch; epoch += 1) {
          const derived = deriveShieldBurnerKey(evmRootKey, siteIndex, epoch);
          out.push({ siteIndex, epoch, address: derived.address });
        }
      }
      return out;
    });
  }

  private async resolveActiveShieldSiteKey(
    accountPublicKey: string,
    originInput: string,
    expected?: { expectedEpoch?: number; expectedAddress?: Address }
  ): Promise<{ origin: string; site: StoredShieldSiteState; privateKey: Hex; address: Address }> {
    const origin = normalizeShieldOrigin(originInput);
    const normKey = normPerpsAccountKey(accountPublicKey);
    return this.enqueuePerpsScope(this.shieldSitesQueues, normKey, async () => {
      const state = await this.readShieldVaultState(accountPublicKey);
      const site = state.sites[origin];
      if (!site || site.retiredAt !== undefined) {
        throw new PublicError('No active Shield burner for this origin');
      }
      if (expected?.expectedEpoch !== undefined && site.epoch !== expected.expectedEpoch) {
        throw new PublicError('Shield burner epoch mismatch');
      }
      if (
        expected?.expectedAddress !== undefined &&
        site.address.toLowerCase() !== expected.expectedAddress.toLowerCase()
      ) {
        throw new PublicError('Shield burner address mismatch');
      }
      const evmRootKey = await this.fetchEvmPrivateKeyForPerps(accountPublicKey);
      const derived = deriveShieldBurnerKey(evmRootKey, site.siteIndex, site.epoch);
      return { origin, site, privateKey: derived.privateKey, address: derived.address };
    });
  }

  private async executeSignedShieldEvmOp(
    address: Address,
    privateKey: Hex,
    chain: RelayChainConfig,
    request: RelaySignRequest
  ): Promise<RelaySignResult> {
    let plan;
    try {
      plan = planShieldEvmSignature(request, {
        burnerAddress: address,
        chain,
        nowSeconds: Math.floor(Date.now() / 1000)
      });
    } catch (err) {
      if (err instanceof ShieldSignRuleError) throw new PublicError(err.message);
      throw err;
    }
    return signCaliburPlan(privateKey, plan);
  }

  /** The EVM address of one Borrow loan of an account. */
  async getBorrowLoanAddress(accountPublicKey: string, loanIndex: number): Promise<Address> {
    return withError('Failed to read the Borrow loan address', async () => {
      const evmRootKey = await this.fetchEvmPrivateKeyForPerps(accountPublicKey);
      return deriveBorrowLoanKey(evmRootKey, loanIndex).address;
    });
  }

  /**
   * Signs with the key of one Borrow loan, only what `planBorrowSignature` allows. `context` comes from the backend's
   * own config (`readBorrowChainContext`). The vault adds the loan address, and the account as it is stored.
   */
  async signBorrowLoan(
    accountPublicKey: string,
    loanIndex: number,
    context: BorrowChainContext,
    request: RelaySignRequest,
    epochClaim?: BorrowEpochClaim
  ): Promise<RelaySignResult> {
    return withError('Failed to sign for the Borrow loan', async () => {
      const evmRootKey = await this.fetchEvmPrivateKeyForPerps(accountPublicKey);
      const target = normPerpsAccountKey(accountPublicKey);
      const account = (await this.fetchAccounts()).find(acc => normPerpsAccountKey(acc.publicKey) === target);
      if (!account) throw new PublicError('Account has no EVM key');
      const { address, privateKey } = deriveBorrowLoanKey(evmRootKey, loanIndex);
      try {
        const plan = planBorrowSignature(request, epochClaim, {
          ...context,
          loanAddress: address,
          accountPublicKey: account.publicKey,
          nowSeconds: Math.floor(Date.now() / 1000)
        });
        return await signCaliburPlan(privateKey, plan);
      } catch (err) {
        if (err instanceof BorrowSignRuleError) throw new PublicError(err.message);
        throw err;
      }
    });
  }

  async signShieldEvmOp(
    accountPublicKey: string,
    originInput: string,
    chain: RelayChainConfig,
    request: RelaySignRequest,
    expected?: { expectedEpoch?: number; expectedAddress?: Address }
  ): Promise<RelaySignResult> {
    return withError('Failed to sign Shield EVM operation', async () => {
      const { address, privateKey } = await this.resolveActiveShieldSiteKey(accountPublicKey, originInput, expected);
      return this.executeSignedShieldEvmOp(address, privateKey, chain, request);
    });
  }

  /** Signs an internal sweep/revoke Calibur op for a specific deterministic (siteIndex, epoch), including retired/recovered slots. */
  async signShieldSlotEvmOp(
    accountPublicKey: string,
    siteIndex: number,
    epoch: number,
    chain: RelayChainConfig,
    request: RelaySignRequest
  ): Promise<RelaySignResult> {
    return withError('Failed to sign Shield slot EVM operation', async () => {
      const evmRootKey = await this.fetchEvmPrivateKeyForPerps(accountPublicKey);
      const derived = deriveShieldBurnerKey(evmRootKey, siteIndex, epoch);
      return this.executeSignedShieldEvmOp(derived.address, derived.privateKey, chain, request);
    });
  }

  async signShieldPersonalMessage(
    accountPublicKey: string,
    originInput: string,
    message: string,
    expected?: { expectedEpoch?: number; expectedAddress?: Address }
  ): Promise<ShieldSignedMessageResult> {
    return withError('Failed to sign Shield personal message', async () => {
      const origin = normalizeShieldOrigin(originInput);
      try {
        validateShieldPersonalMessage(message, origin);
      } catch (err) {
        if (err instanceof ShieldSignRuleError) throw new PublicError(err.message);
        throw err;
      }
      const { address, privateKey } = await this.resolveActiveShieldSiteKey(accountPublicKey, origin, expected);
      const unprefixed = message.startsWith('0x') ? message.slice(2) : undefined;
      const raw =
        unprefixed !== undefined && (unprefixed.length === 0 || isValidHex(unprefixed))
          ? hexToBytes(unprefixed)
          : undefined;
      // Calibur ERC-1271 verifies raw 65-byte ECDSA root-key signatures directly for EIP-191 personal_sign digests.
      const signature = await privateKeyToAccount(privateKey).signMessage({
        message: raw ? { raw } : message
      });
      return { signature, erc1271Signature: signature, address };
    });
  }

  async signShieldTypedData(
    accountPublicKey: string,
    originInput: string,
    chainId: number,
    typedData: unknown,
    expected?: { expectedEpoch?: number; expectedAddress?: Address }
  ): Promise<ShieldSignedMessageResult> {
    return withError('Failed to sign Shield typed data', async () => {
      const { address, privateKey } = await this.resolveActiveShieldSiteKey(accountPublicKey, originInput, expected);
      let validated;
      try {
        validated = validateShieldTypedData(typedData, address, chainId);
      } catch (err) {
        if (err instanceof ShieldSignRuleError) throw new PublicError(err.message);
        throw err;
      }
      const signature = await privateKeyToAccount(privateKey).signTypedData(
        validated as unknown as Parameters<PrivateKeyAccount['signTypedData']>[0]
      );
      return { signature, erc1271Signature: signature, address };
    });
  }

  async getShieldTransitRingStatus(accountPublicKey: string, inviteOnly: boolean): Promise<ShieldTransitRingStatus> {
    const normKey = normPerpsAccountKey(accountPublicKey);
    return this.enqueuePerpsScope(this.shieldTransitQueues, normKey, () =>
      withError('Failed to read Shield Transit Ring status', async () => {
        const accountsList = await this.fetchAccounts();
        const account = accountsList.find(acc => normPerpsAccountKey(acc.publicKey) === normKey);
        if (!account) {
          throw new PublicError('Account not found');
        }
        const key = shieldTransitRingStrgKey(normKey);
        const stored = (await isStored(key))
          ? await fetchAndDecryptOne<ShieldTransitAccountRecord[]>(key, this.vaultKey)
          : [];
        const accounts = Array.isArray(stored) ? stored : [];
        if (inviteOnly) {
          return { enabled: false, reason: 'mainnet_invite_only', accounts };
        }
        if ((await this.fetchSeedPhraseStatus()) !== 'stored') {
          return { enabled: false, reason: 'seed_removed', accounts };
        }
        return { enabled: true, accounts };
      })
    );
  }

  async ensureShieldTransitRing(accountPublicKey: string, inviteOnly: boolean): Promise<ShieldTransitRingStatus> {
    const normKey = normPerpsAccountKey(accountPublicKey);
    return this.enqueuePerpsScope(this.shieldTransitQueues, normKey, () =>
      withError('Failed to prepare Shield Transit Ring', async () => {
        const accountsList = await this.fetchAccounts();
        const account = accountsList.find(acc => normPerpsAccountKey(acc.publicKey) === normKey);
        if (!account) {
          throw new PublicError('Account not found');
        }
        const baseHdOffset = shieldTransitRingHdOffset(account, normKey);
        const isHdAccount = Number.isSafeInteger(account.hdIndex) && account.hdIndex >= 0;
        const key = shieldTransitRingStrgKey(normKey);
        const stored = (await isStored(key))
          ? await fetchAndDecryptOne<ShieldTransitAccountRecord[]>(key, this.vaultKey)
          : [];
        const existing = Array.isArray(stored) ? stored : [];
        if (inviteOnly) {
          return { enabled: false, reason: 'mainnet_invite_only', accounts: existing };
        }
        if ((await this.fetchSeedPhraseStatus()) !== 'stored') {
          return { enabled: false, reason: 'seed_removed', accounts: existing };
        }
        if (existing.length === SHIELD_TRANSIT_RING_SIZE) {
          return { enabled: true, accounts: existing };
        }
        const mnemonic = await fetchAndDecryptOne<string>(mnemonicStrgKey, this.vaultKey);
        const records = await withWasmClientLock(
          async hold => {
            this.assertRealmSinkIsMine();
            const client = await getMidenClient();
            assertWasmHoldCurrent(hold, 'in ensureShieldTransitRing after client build');
            const progress: ShieldTransitAccountRecord[] = [...existing];
            const recordedIndices = new Set(existing.map(r => r.transitIndex));
            let saved = false;
            try {
              for (let transitIndex = 0; transitIndex < SHIELD_TRANSIT_RING_SIZE; transitIndex += 1) {
                assertWasmHoldCurrent(hold, 'in ensureShieldTransitRing before importPublicMidenWalletFromSeed');
                if (recordedIndices.has(transitIndex)) continue;
                const hdIndex = baseHdOffset + transitIndex;
                const walletSeed = deriveClientSeed(mnemonic, {
                  keyDerivation: NEW_ACCOUNT_KEY_DERIVATION,
                  walletType: isHdAccount ? account.type : WalletType.OnChain,
                  authScheme: NEW_ACCOUNT_AUTH_SCHEME,
                  hdIndex
                });
                try {
                  let accountId: string;
                  let imported = false;
                  try {
                    accountId = await client.importPublicMidenWalletFromSeed(walletSeed, NEW_ACCOUNT_AUTH_SCHEME);
                    imported = true;
                  } catch (e) {
                    if (isWasmClientPoisonedError(e) || client.isDisposed || !isAccountNotFoundOnChainError(e)) {
                      throw e;
                    }
                    assertWasmHoldCurrent(hold, 'in ensureShieldTransitRing before createMidenWallet');
                    accountId = await client.createMidenWallet(WalletType.OnChain, walletSeed, NEW_ACCOUNT_AUTH_SCHEME);
                    assertWasmHoldCurrent(hold, 'in ensureShieldTransitRing after createMidenWallet');
                  }
                  if (imported) {
                    assertWasmHoldCurrent(hold, 'in ensureShieldTransitRing after importPublicMidenWalletFromSeed');
                  }
                  progress.push({ transitIndex, hdIndex, accountId, createdAt: Date.now() });
                } finally {
                  walletSeed.fill(0);
                }
              }
              assertWasmHoldCurrent(hold, 'in ensureShieldTransitRing before saving');
              const sorted = [...progress].sort((a, b) => a.transitIndex - b.transitIndex);
              await encryptAndSaveMany([[key, sorted]], this.vaultKey);
              saved = true;
              return sorted;
            } finally {
              if (!saved && progress.length > existing.length && getCurrentWasmLockHold() === hold) {
                const sorted = [...progress].sort((a, b) => a.transitIndex - b.transitIndex);
                try {
                  await encryptAndSaveMany([[key, sorted]], this.vaultKey);
                } catch {
                  // Preserve the primary failure when best-effort partial persistence fails.
                }
              }
            }
          },
          { label: 'vault-ensure-shield-transit-ring' }
        );
        return { enabled: true, accounts: records };
      })
    );
  }

  /**
   * Give the sync secret key to `use` and zero it after. The key is read from
   * its own vault entry. When that entry does not exist and the phrase is
   * stored, the key is derived from the phrase and saved first.
   */
  private async withSyncSecretKey<T>(use: (secret: Uint8Array) => T): Promise<T | null> {
    let secretHex: string | null = null;
    if (await isStored(syncSecretKeyStrgKey)) {
      secretHex = await fetchAndDecryptOne<string>(syncSecretKeyStrgKey, this.vaultKey);
    } else if ((await this.fetchSeedPhraseStatus()) === 'stored') {
      const mnemonic = await fetchAndDecryptOne<string>(mnemonicStrgKey, this.vaultKey);
      const derived = deriveSyncSecretKey(mnemonic);
      secretHex = bytesToHex(derived);
      derived.fill(0);
      await encryptAndSaveMany([[syncSecretKeyStrgKey, secretHex]], this.vaultKey);
    }
    if (secretHex === null || !/^[0-9a-f]{64}$/.test(secretHex)) return null;
    const secret = new Uint8Array(Buffer.from(secretHex, 'hex'));
    try {
      return isValidSyncSecretKey(secret) ? use(secret) : null;
    } finally {
      secret.fill(0);
    }
  }

  private readOrCreateAlertsKey(
    slot: string,
    generate: () => Uint8Array | Promise<Uint8Array>
  ): Promise<string | null> {
    return inStorageTurn(ALERTS_STORE_STORAGE_KEY, async () => {
      if (await isStored(slot)) {
        return fetchAndDecryptOne<string | null>(slot, this.vaultKey);
      }
      // Authenticate the current vault before recreating a key slot the reset turn may have wiped.
      await fetchAndDecryptOne<string>(checkStrgKey, this.vaultKey);
      const secret = await generate();
      const hex = bytesToHex(secret);
      secret.fill(0);
      await encryptAndSaveMany([[slot, hex]], this.vaultKey);
      return hex;
    });
  }

  private async withAlertsSecretKey<T>(use: (secret: Uint8Array) => T): Promise<T | null> {
    const secretHex = await this.readOrCreateAlertsKey(alertsSecretKeyStrgKey, async () => {
      if ((await this.fetchSeedPhraseStatus()) !== 'stored') return generateRandomAlertsSecretKey();
      return deriveAlertsSecretKey(await fetchAndDecryptOne<string>(mnemonicStrgKey, this.vaultKey));
    });
    if (secretHex === null || !/^[0-9a-f]{64}$/.test(secretHex)) return null;
    const secret = new Uint8Array(Buffer.from(secretHex, 'hex'));
    try {
      return isValidAlertsSecretKey(secret) ? use(secret) : null;
    } finally {
      secret.fill(0);
    }
  }

  private async withAlertsE2eeSecretKey<T>(use: (secret: Uint8Array) => T): Promise<T | null> {
    const secretHex = await this.readOrCreateAlertsKey(alertsE2eeSecretKeyStrgKey, generateAlertsE2eeSecretKey);
    if (secretHex === null || !/^[0-9a-f]{64}$/.test(secretHex)) return null;
    const secret = new Uint8Array(Buffer.from(secretHex, 'hex'));
    try {
      return isValidAlertsE2eeSecretKey(secret) ? use(secret) : null;
    } finally {
      secret.fill(0);
    }
  }

  async getPublicKeyForCommitment(pkc: string): Promise<string> {
    try {
      const sk = await fetchAndDecryptOne<string>(accAuthSecretKeyStrgKey(pkc), this.vaultKey);
      let secretKeyBytes = new Uint8Array(Buffer.from(sk, 'hex'));
      const wasmSecretKey = AuthSecretKey.deserialize(secretKeyBytes);
      // Skip first byte (type prefix) from serialized public key
      return Buffer.from(wasmSecretKey.publicKey().serialize().slice(1)).toString('hex');
    } catch (e) {
      console.error('Error in getPublicKeyForCommitment', e);
      throw new PublicError('Failed to get public key for commitment');
    }
  }

  async getAuthSecretKey(key: string) {
    const secretKey = await fetchAndDecryptOne<string>(accAuthSecretKeyStrgKey(key), this.vaultKey);
    return secretKey;
  }

  async decrypt(_accPublicKey: string, _cipherTexts: string[]) {}

  async decryptCipherText(_accPublicKey: string, _cipherText: string, _tpk: string, _index: number) {}

  async decryptCipherTextOrRecord() {}

  async revealViewKey(_accPublicKey: string) {}

  static async revealMnemonic(password?: string) {
    let vaultKey: CryptoKey;

    if (password) {
      vaultKey = await Vault.unlockWithPassword(password);
    } else {
      vaultKey = await Vault.getHardwareVaultKey('view-recovery-phrase');
    }

    return withError('Failed to reveal recovery phrase', async () => {
      if ((await Vault.fetchSeedPhraseStatusFromKey(vaultKey)) !== 'stored')
        throw new PublicError(getMessage('seedPhraseRemoved'));
      const mnemonic = await fetchAndDecryptOne<string>(mnemonicStrgKey, vaultKey);
      if (!MNEMONIC_PATTERN.test(mnemonic)) {
        throw new PublicError('Mnemonic does not match the expected pattern');
      }
      return mnemonic;
    });
  }

  /**
   * Reveal the raw hex-encoded auth secret key for a given account.
   * The key here is the account's public-key commitment hex (no `0x`) —
   * the same key used by `insertKeyCallbackWrapper` when storing the
   * secret. The caller is responsible for deriving it from the account
   * (see `getAccountPublicKeyCommitment` in `RevealSecret.tsx`).
   */
  static async revealPrivateKey(accountPubKeyCommitment: string, password?: string) {
    let vaultKey: CryptoKey;

    if (password) {
      vaultKey = await Vault.unlockWithPassword(password);
    } else {
      vaultKey = await Vault.getHardwareVaultKey('reveal-private-key');
    }

    return withError('Failed to reveal private key', async () => {
      // The private key comes from the seed phrase. Refuse after removal, as the mnemonic reveal does.
      if ((await Vault.fetchSeedPhraseStatusFromKey(vaultKey)) !== 'stored')
        throw new PublicError(getMessage('recoverySeedRequired'));
      const secretKeyHex = await fetchAndDecryptOne<string>(accAuthSecretKeyStrgKey(accountPubKeyCommitment), vaultKey);
      if (!secretKeyHex) {
        throw new PublicError('Private key not found for this account');
      }
      return secretKeyHex;
    });
  }

  static async withAccountFileKeyReader<T>(
    accountPublicKey: string,
    password: string | undefined,
    operation: (getKey: GetKeyCallback) => Promise<T>
  ): Promise<T> {
    return withError('Failed to export account file', async () => {
      // An empty string is not a credential, it is a caller that lost track of its own branch.
      // Letting it fall through would decide the AUTHENTICATION METHOD from a falsy check and
      // answer a passcode wallet with 'Hardware protector is not configured'.
      if (password === '') {
        throw new PublicError('A password or passcode is required to export this account');
      }
      const vaultKey = password
        ? await Vault.unlockWithPassword(password)
        : await Vault.getHardwareVaultKey('export-account-file');
      // The invariant is about the ACCOUNT, not about the key the SDK happens to ask for, so it is
      // decided here, once, before any key is served. Keying it on the requested commitment cannot
      // work: accAuthSecretKeyStrgKey is polymorphic - insertKeyCallbackWrapper stores a serialized
      // AuthSecretKey there, persistGuardianKeys stores a Guardian's PLATFORM-WRAPPED hot ciphertext
      // under the same shape, and a Guardian's COLD secret is under it too (see persistGuardianKeys:
      // cold also reaches the SDK keystore through the standard insertKeyCallback path). A Guardian
      // whose hot key is not yet activated has no hot commitment to recognize at all. `type` is the
      // one signal that holds in every one of those states, and it is what revealHotKey uses.
      // No `.catch` here on purpose: a guard built from stored state fails CLOSED, so an unreadable
      // accounts record aborts the export instead of silently disabling the refusal.
      const accounts = await fetchAndDecryptOne<WalletAccount[]>(accountsStrgKey, vaultKey);
      const account = (Array.isArray(accounts) ? accounts : []).find(acc =>
        sameWalletAccountId(acc.publicKey, accountPublicKey)
      );
      if (!account) {
        throw new PublicError('Account not found');
      }
      if (account.type === WalletType.Guardian) {
        throw new PublicError('A Guardian account cannot be exported to an account file');
      }

      // Defence in depth for the keys we CAN name. A non-Guardian account's own auth commitment is
      // not recorded on WalletAccount, so this cannot be a whitelist of one; it is a denylist of
      // every other account's known key material, so a future SDK change that asks for the wrong
      // commitment mid-export cannot fold a second account's secret into this file.
      const otherAccountKeys = new Set(
        (Array.isArray(accounts) ? accounts : [])
          .filter(acc => acc !== account)
          .flatMap(acc => [acc.hotPublicKey, acc.coldPublicKey])
          .filter((key): key is string => Boolean(key))
          .map(key => key.replace(/^0x/i, '').toLowerCase())
      );

      // The SDK reduces a keystore callback's throw to its message text, so a PublicError raised
      // inside getKey loses its identity crossing back and `withError` below flattens it to the
      // generic verdict. Record the classification here and restore it on the near side of that
      // boundary, or the reason the export failed reaches the user as "something went wrong".
      let readerFailure: PublicError | null = null;

      const getKey: GetKeyCallback = async publicKey => {
        // Cleared per call: a stale classification from an earlier key must never describe why a
        // later one ended.
        readerFailure = null;
        const commitment = Buffer.from(publicKey).toString('hex');
        if (otherAccountKeys.has(commitment.replace(/^0x/i, '').toLowerCase())) {
          console.error('[accountFileExport] refused: this key belongs to a different account');
          readerFailure = new PublicError('The export asked for a key that belongs to a different account');
          throw readerFailure;
        }
        const secretKeyHex = await fetchAndDecryptOne<string>(accAuthSecretKeyStrgKey(commitment), vaultKey).catch(
          cause => {
            // A keystore callback's throw crosses the SDK boundary as its message alone, so this is
            // the whole diagnostic a failed export will ever have. Only an ABSENT key may be reported
            // as an absent key - safe-storage signals that with STORAGE_ITEM_NOT_FOUND - while a
            // decrypt or storage failure keeps its own cause instead of being mislabelled.
            if (cause instanceof Error && cause.message === STORAGE_ITEM_NOT_FOUND) {
              readerFailure = new PublicError('Authentication key not found for account export');
              throw readerFailure;
            }
            console.error('[accountFileExport] could not read the authentication key:', cause);
            throw cause;
          }
        );
        if (!secretKeyHex) {
          readerFailure = new PublicError('Authentication key not found for account export');
          throw readerFailure;
        }
        return new Uint8Array(Buffer.from(secretKeyHex, 'hex'));
      };

      try {
        return await operation(getKey);
      } catch (cause: unknown) {
        // An abandonment keeps its identity: `isWasmClientPoisonedError` is what kill classifiers
        // read, and a rewrap would report an operation that may still be in flight as a flat
        // failure. Only a non-abandonment failure may be re-labelled with what getKey classified.
        if (readerFailure && !isWasmClientPoisonedError(cause)) throw readerFailure;
        throw cause;
      }
    });
  }

  /**
   * Reveal the raw secp256k1 hot secret for a 3-key Guardian account. Unwraps
   * the platform-specific ciphertext via the secure-hot-key facade — on mobile
   * this triggers a biometric prompt (the password arg authenticates the vault
   * BEFORE the SE/StrongBox unwrap fires). Returns hot:evm, each raw 64-char hex.
   *
   * Looks up the account by bech32 publicKey (the WalletAccount.publicKey
   * field). Throws on non-Guardian accounts and on Guardian accounts whose
   * `hotPublicKey` is not yet set (post-recovery, pre-banner-activation).
   */
  static async revealHotKey(accountPublicKey: string, password?: string, hotPublicKey?: string): Promise<string> {
    // One prompt for the whole reveal: the vault key decrypt names the action, and the approval it
    // returns lets the hot key plugin, which has no key of its own to prompt with, skip a second one.
    let approval: string | undefined;
    const revealRequest = hotPublicKey
      ? { publicKey: hotPublicKey, onApproval: (id: string) => (approval = id) }
      : undefined;
    const reveal = async (vaultKey: CryptoKey) => {
      const allAccounts = await fetchAndDecryptOne<WalletAccount[]>(accountsStrgKey, vaultKey);
      const account = allAccounts?.find(a => a.publicKey === accountPublicKey);
      if (!account) {
        throw new PublicError('Account not found');
      }
      if (account.type !== WalletType.Guardian || !account.hotPublicKey) {
        throw new PublicError('Everyday key is only available for activated Guardian accounts');
      }
      const ciphertext = await fetchAndDecryptOne<string>(accAuthSecretKeyStrgKey(account.hotPublicKey), vaultKey);
      if (!ciphertext) {
        throw new PublicError('Everyday key ciphertext not found');
      }
      if (!account.evmAddress) throw new PublicError(getMessage('evmPrivateKeyMissing'));
      const evmStorageKey = accEvmSecretKeyStrgKey(account.evmAddress.toLowerCase());
      if (!(await isStored(evmStorageKey))) throw new PublicError(getMessage('evmPrivateKeyMissing'));
      const evmPrivateKey = await fetchAndDecryptOne<string>(evmStorageKey, vaultKey);
      if (!evmPrivateKey) throw new PublicError(getMessage('evmPrivateKeyMissing'));
      const hotPrivateKey = await secureHotKey.revealHotKey(ciphertext, approval);
      const pair = parsePrivateKeyPair(`${hotPrivateKey}:${evmPrivateKey}`);
      if (!pair) throw new PublicError(getMessage('importHotKeyInvalid'));
      return encodePrivateKeyPair(pair);
    };
    try {
      const vaultKey = password
        ? await Vault.unlockWithPassword(password)
        : await Vault.getHardwareVaultKey('reveal-everyday-key', revealRequest);
      return await withError('Failed to reveal everyday key', () => reveal(vaultKey));
    } finally {
      // Gone already if native used it. This covers a failure between the two native calls.
      if (approval !== undefined) await (await import('lib/biometric')).discardRevealApproval(approval);
    }
  }

  async getCurrentAccount() {
    const currAccountPubkey = await getPlain<string>(currentAccPubKeyStrgKey);
    const allAccounts = await this.fetchAccounts();
    if (allAccounts.length < 1) {
      throw new PublicError('No accounts created yet.');
    }
    let currentAccount = allAccounts.find(acc => acc.publicKey === currAccountPubkey);
    if (!currentAccount) {
      currentAccount = await this.setCurrentAccount(allAccounts[0]!.publicKey);
    }
    return currentAccount;
  }

  async isOwnMnemonic() {
    const ownMnemonic = await getPlain<boolean>(ownMnemonicStrgKey);
    return ownMnemonic === undefined ? true : ownMnemonic;
  }

  async setCurrentAccount(accPublicKey: string) {
    return withError('Failed to set current account', async () => {
      const allAccounts = await this.fetchAccounts();
      const newCurrentAccount = allAccounts.find(acc => acc.publicKey === accPublicKey);
      if (!newCurrentAccount) {
        throw new PublicError('Account not found');
      }
      await savePlain(currentAccPubKeyStrgKey, accPublicKey);

      return newCurrentAccount;
    });
  }

  async getOwnedRecords() {}

  async fetchAccounts() {
    const accounts = await fetchAndDecryptOne<WalletAccount[]>(accountsStrgKey, this.vaultKey);
    if (!Array.isArray(accounts)) {
      throw new PublicError('Accounts not found');
    }
    return accounts;
  }

  async saveClaimPacketSecret(bundle: ClaimPacketSecretBundle): Promise<void> {
    return withError('Failed to save claim packet secret', async () => {
      const key = claimPacketSecretStrgKey(bundle.packId);
      if (await isStored(key)) throw new PublicError('A Red Packet bundle already exists');
      await encryptAndSaveMany([[key, bundle]], this.vaultKey);
    });
  }

  discardUnqueuedClaimPacketSecret(packId: string): Promise<void> {
    return removeMany([claimPacketSecretStrgKey(packId)]);
  }

  async getClaimPacketSecret(packId: string): Promise<ClaimPacketSecretBundle | null> {
    return withError('Failed to read claim packet secret', async () => {
      const key = claimPacketSecretStrgKey(packId);
      if (!(await isStored(key))) return null;
      return await fetchAndDecryptOne<ClaimPacketSecretBundle>(key, this.vaultKey);
    });
  }
}

/**
 * Misc
 */

function generateCheck() {
  return generateMnemonic();
}

function concatAccount(current: WalletAccount[], newOne: WalletAccount) {
  if (current.every(a => a.publicKey !== newOne.publicKey)) {
    return [...current, newOne];
  }

  throw new PublicError('Account already exists');
}

function getNewAccountName(allAccounts: WalletAccount[], templateI18nKey = 'defaultAccountName') {
  return getMessage(templateI18nKey, { accountNumber: String(allAccounts.length + 1) });
}

// When auto-naming a new account we can't blindly use
// `allAccounts.length + 1` as the suffix: a user who manually renamed one
// of their earlier accounts to match the template ("Account 3" etc.)
// would then collide on the next auto-insert. Walk forward from 1 until
// we find a name nobody else is holding. Starting from 1 (not length+1)
// handles the pathological case where a user renamed every earlier
// account to a non-template name and the expected slot is now free.
function pickFreshAccountName(allAccounts: WalletAccount[]): string {
  const existing = new Set(allAccounts.map(a => a.name));
  const scanLimit = allAccounts.length + 100;
  for (let i = 1; i <= scanLimit; i++) {
    const candidate = getMessage('defaultAccountName', { accountNumber: String(i) });
    if (!existing.has(candidate)) {
      return candidate;
    }
  }
  // Pathological: every candidate up to scanLimit was taken. Fall back to
  // a short wall-clock-derived suffix. Kept intentionally short (6 digits)
  // so the resulting name still fits `ACCOUNT_NAME_PATTERN`'s 16-char cap.
  return getMessage('defaultAccountName', { accountNumber: String(Date.now() % 1_000_000) });
}

// Falcon-512 serialized auth-secret keys are ~1281 bytes → ~2562 hex chars.
// The 4 KiB cap is comfortably above that but tight enough to catch
// accidentally-pasted seed phrases or encrypted-file JSON bodies before
// allocating under the WASM lock.
const MAX_PRIVATE_KEY_HEX_LEN = 4 * 1024;

function isValidHex(s: string): boolean {
  if (s.length === 0 || s.length % 2 !== 0) return false;
  return /^[0-9a-fA-F]+$/.test(s);
}

/**
 * Derivation of the wallet's EVM identity for a Miden HD account, at account
 * creation / restore, or in memory for the login key of an account from before
 * EVM keys were stored. BIP-44 Ethereum path
 * m/44'/60'/{walletTypeIndex}'/0/{hdIndex}, deliberately independent of the
 * SLIP-0010 Miden branch used by `deriveClientSeed` (coin type 60 vs Miden's), so
 * the Miden and EVM key families can never collide. The walletTypeIndex segment
 * mirrors getMainDerivationPath: hdIndex is allocated per privacy bucket, so
 * without it an OnChain and an OffChain account at the same bucket index would
 * derive the SAME EVM key/address — commingling Epoch positions and breaking
 * public/private account isolation. Nothing key-bearing escapes except the
 * returned pair, which callers persist encrypted or hold in memory, and drop.
 */
function deriveEvmKeyPair(
  mnemonic: string,
  walletType: WalletType,
  hdIndex: number
): { address: Hex; privateKeyHex: Hex } {
  const hdAccount = mnemonicToAccount(mnemonic, { accountIndex: walletTypeIndex(walletType), addressIndex: hdIndex });
  const privateKey = hdAccount.getHdKey().privateKey;
  if (!privateKey) {
    throw new PublicError('EVM key derivation failed');
  }
  return { address: hdAccount.address, privateKeyHex: toHex(privateKey) };
}

/**
 * The EVM key `hex` encodes, with or without `0x`, as login key root bytes the caller zeroes after use; the decoding
 * buffer is zeroed here. Refused unless the hex is exactly 32 whole bytes: decoding anything else truncates it, and a
 * short or empty root still derives a key.
 */
function decodeLoginKeyRoot(hex: string): Uint8Array {
  const unprefixed = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (!isValidHex(unprefixed) || unprefixed.length !== 64) throw loginKeyUnavailable();
  const decoded = Buffer.from(unprefixed, 'hex');
  const root = new Uint8Array(decoded);
  decoded.fill(0);
  return root;
}

/**
 * The relay key of the EVM key `evmPrivateKeyHex` (with or without `0x`), as a viem account. The key exists only in
 * memory for the caller's use. The decoded EVM key bytes and the derived scalar are zeroed here.
 */
function relayEvmAccount(evmPrivateKeyHex: string): PrivateKeyAccount {
  const unprefixed = evmPrivateKeyHex.startsWith('0x') ? evmPrivateKeyHex.slice(2) : evmPrivateKeyHex;
  if (!isValidHex(unprefixed) || unprefixed.length !== 64) throw new PublicError('EVM key not found');
  const root = hexToBytes(unprefixed);
  try {
    const scalar = deriveRelayKeyScalar(root);
    try {
      return privateKeyToAccount(`0x${bytesToHex(scalar)}`);
    } finally {
      scalar.fill(0);
    }
  } finally {
    root.fill(0);
  }
}

/** The relay address of the EVM key `evmPrivateKeyHex`: the public data that goes on the account record. */
function relayEvmAddressOf(evmPrivateKeyHex: string): Hex {
  return relayEvmAccount(evmPrivateKeyHex).address;
}

/** Decode base64 of 32 bytes holding four little-endian u64s strictly below 0xffffffff00000001, before any key read. */
function loginWordBytes(word: string): Uint8Array {
  const bytes = fieldWordFromBase64(word);
  if (bytes === null) throw notAWordToSign();
  return bytes;
}

// `Bread login v1` in ASCII, four bytes to a field element, little-endian, the last zero-padded. Sites hash the same
// tag to check a login signature, so it never changes within v1.
const LOGIN_MESSAGE_TAG = [0x61657242n, 0x6f6c2064n, 0x206e6967n, 0x00003176n];

/** The message a login key signs for `word`: Poseidon2 of the login tag's elements, then the word's, in order. */
function loginMessage(word: Word): Word {
  // The browser binding takes each element into the array, and the array into the hash.
  return Poseidon2.hashElements(new FeltArray([...LOGIN_MESSAGE_TAG.map(value => new Felt(value)), ...word.toFelts()]));
}

/** A login key refusal. The site reads its message, so it names no key, commitment or domain. */
function loginKeyUnavailable(): PublicError {
  return new PublicError(`${MidenDAppErrorType.LoginKeyUnavailable}: this account's root key is not on this device`);
}

/** A refusal of a word to sign with a login key. It never quotes the word. */
function notAWordToSign(): PublicError {
  return new PublicError(`${MidenDAppErrorType.InvalidParams}: not a word to sign`);
}

function createStorageKey(id: StorageEntity) {
  return combineStorageKey(STORAGE_KEY_PREFIX, id);
}

function createDynamicStorageKey(id: StorageEntity) {
  const keyBase = combineStorageKey(STORAGE_KEY_PREFIX, id);
  return (...subKeys: (number | string)[]) => combineStorageKey(keyBase, ...subKeys);
}

function combineStorageKey(...parts: (string | number)[]) {
  return parts.join('_');
}

function mapGuardianRecoveryError(err: unknown): never {
  if (isWasmTrap(err)) retireWasmClientForUnheldTrap(err);
  rethrowTrapOrKill(err);
  if (err instanceof PublicError) throw err;
  throw toPublicError(err);
}

// Flattening to PublicError drops the class; keep the code so the UI can still tell not-found apart.
function toPublicError(err: unknown): PublicError {
  const publicError = new PublicError(err instanceof Error ? err.message : String(err));
  if (err instanceof Error && 'code' in err && typeof err.code === 'string') {
    Object.assign(publicError, { code: err.code });
  }
  return publicError;
}

/** Signs the digest of a checked Calibur plan with a derived key. */
async function signCaliburPlan(privateKey: Hex, plan: CaliburSignPlan): Promise<RelaySignResult> {
  const signature = await privateKeyToAccount(privateKey).sign({ hash: plan.digest });
  switch (plan.op) {
    case 'authorization': {
      const parsed = parseSignature(signature);
      const yParity: 0 | 1 = parsed.yParity === 1 || parsed.v === 28n ? 1 : 0;
      return {
        op: 'authorization',
        authorization: { ...plan.authorization, r: parsed.r, s: parsed.s, yParity }
      };
    }
    case 'batch':
      return { op: 'batch', digest: plan.digest, signature };
  }
}

async function withError<T>(errMessage: string, factory: (doThrow: () => void) => Promise<T>) {
  try {
    return await factory(() => {
      throw new Error('<stub>');
    });
  } catch (err: unknown) {
    console.error(`[Vault.withError] ${errMessage} - original error:`, err);
    // An abandonment keeps its identity. Every other failure here is a verdict —
    // the operation did not happen — and a generic `PublicError` is the right
    // thing to show for it. `WasmClientPoisonedError` claims something else
    // entirely: the callback was evicted mid-flight and may yet complete, so an
    // account create or import reported as a flat failure invites the retry that
    // makes a duplicate. Callers tell the two apart with
    // `isWasmClientPoisonedError`, which a rewrap destroys.
    if (isWasmClientPoisonedError(err)) throw err;
    throw err instanceof PublicError ? err : new PublicError(errMessage);
  }
}

/**
 * Check if hardware security is available for vault key protection
 * Returns true on desktop (with Secure Enclave/TPM) or mobile (with Secure Enclave/TEE)
 */
async function isHardwareSecurityAvailableForVault(): Promise<boolean> {
  if (!isDesktop() && !isMobile()) {
    return false;
  }

  try {
    if (isDesktop()) {
      const ss = await import('lib/desktop/secure-storage');
      return await ss.isHardwareSecurityAvailable();
    }
    if (isMobile()) {
      const hs = await import('lib/biometric');
      return await hs.isHardwareSecurityAvailable();
    }
  } catch (error) {
    return false;
  }
  return false;
}

type PreparedVaultProtector = {
  storageKey: string;
  value: string;
};

/**
 * Swaps the stored hardware wrapper for its replacement in one write, but only while the one that was
 * decrypted is still stored: the prompt stays open as long as the user likes, and a wallet set up
 * meanwhile must keep its own protector. A failed write keeps the old wrapper, which still decrypts.
 */
async function replaceHardwareWrapper(previous: string, replacement: string): Promise<void> {
  try {
    if ((await getPlain<string>(VAULT_KEY_HARDWARE_STORAGE_KEY)) !== previous) return;
    await savePlain(VAULT_KEY_HARDWARE_STORAGE_KEY, replacement);
    reportWrapMigrated('vault_key');
  } catch (error) {
    console.warn('[Vault] could not replace the hardware wrapper, will retry at the next unlock', error);
    reportWrapMigrationFailed('vault_key', 'store_write', error instanceof Error ? error : undefined);
  }
}

/**
 * Encrypts `vaultKeyBytes` with the device's hardware key WITHOUT persisting to
 * platform storage. Only generates a hardware key when none exists yet; callers
 * persist the returned ciphertext once commit begins.
 */
async function prepareHardwareProtector(vaultKeyBytes: Uint8Array): Promise<string | null> {
  if (!isDesktop() && !isMobile()) {
    return null;
  }

  if (isDesktop()) {
    try {
      const ss = await import('lib/desktop/secure-storage');
      await ss.tauriLog('[setupHardwareProtector] Starting...');
      const available = await ss.isHardwareSecurityAvailable();
      await ss.tauriLog(`[setupHardwareProtector] Hardware security available: ${available}`);
      if (available) {
        const hasKey = await ss.hasHardwareKey();
        await ss.tauriLog(`[setupHardwareProtector] Has existing hardware key: ${hasKey}`);
        if (!hasKey) {
          await ss.tauriLog('[setupHardwareProtector] Generating hardware key...');
          await ss.generateHardwareKey();
          await ss.tauriLog('[setupHardwareProtector] Hardware key generated');
        }
        await ss.tauriLog('[setupHardwareProtector] Encrypting vault key with hardware key...');
        const vaultKeyBase64 = Buffer.from(vaultKeyBytes).toString('base64');
        return await ss.encryptWithHardwareKey(vaultKeyBase64);
      }
    } catch (error) {
      const ss = await import('lib/desktop/secure-storage');
      await ss.tauriLog(`[setupHardwareProtector] Failed: ${error}`);
      return null;
    }
  }

  if (isMobile()) {
    try {
      const hs = await import('lib/biometric');
      const available = await hs.isHardwareSecurityAvailable();
      if (available) {
        const hasKey = await hs.hasHardwareKey();
        if (!hasKey) {
          await hs.generateHardwareKey();
        }
        const vaultKeyBase64 = Buffer.from(vaultKeyBytes).toString('base64');
        return await hs.encryptWithHardwareKey(vaultKeyBase64, authPromptReason('set-up'));
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Validates and builds the vault protector payload (hardware-backed or password-
 * encrypted) in memory BEFORE storage is wiped or mutated.
 */
async function prepareVaultProtector(
  vaultKeyBytes: Uint8Array,
  password: string | undefined
): Promise<PreparedVaultProtector> {
  const useHardwareOnly = !password;
  const hardwareAvailable = await isHardwareSecurityAvailableForVault();
  if (useHardwareOnly && hardwareAvailable) {
    const hardwareProtectedVaultKey = await prepareHardwareProtector(vaultKeyBytes);
    if (!hardwareProtectedVaultKey) {
      throw new PublicError('Hardware security setup failed. Please try again.');
    }
    return { storageKey: VAULT_KEY_HARDWARE_STORAGE_KEY, value: hardwareProtectedVaultKey };
  }
  // Never fall back to encrypting the vault key under an empty string.
  if (!password) {
    throw new PublicError('Password is required for password-based vault protection');
  }
  const passwordProtectedVaultKey = await Passworder.encryptVaultKeyWithPassword(vaultKeyBytes, password);
  return { storageKey: VAULT_KEY_PASSWORD_STORAGE_KEY, value: passwordProtectedVaultKey };
}
