import { Buffer } from 'buffer';
import PQueue from 'p-queue';
import { validate as isUuid } from 'uuid';
import { parseSignature, type Address, type Hex } from 'viem';
import type { Runtime } from 'webextension-polyfill';

import { ACCOUNT_NAME_PATTERN } from 'app/defaults';
import { MidenDAppErrorType, MidenDAppMessageType, MidenDAppRequest, MidenDAppResponse } from 'lib/adapter/types';
import type { AuthPurpose } from 'lib/auth/auth-purpose';
import type { StrictAuthenticationProtectors } from 'lib/auth/strict-action-authentication';
import { installBackupSignalHandler } from 'lib/backup/adopt-signal';
import { captureBadgeSyncToken, deleteBackupProfile, onBackupLock, runBackupRefresh } from 'lib/backup/refresh';
import { backupStorageEpoch } from 'lib/backup/state';
import {
  BADGE_STORAGE_KEY,
  hasAnyBadgeWitness,
  readBadgeSyncPrivateRecord,
  type BadgeId,
  type BadgeWitness
} from 'lib/badges/types';
import { getMessage } from 'lib/i18n';
import { isMainnetAccountAdmitted, redeemMainnetAccessCode } from 'lib/mainnet-access';
import { importAllNotes, retryDeadletteredNotes as drainNoteDeadletter } from 'lib/miden/activity';
import { getAccountsWriteQueue } from 'lib/miden/back/accounts-write-queue';
import { intercom, MAINNET_ACCESS_CODE_REJECTED, PublicError } from 'lib/miden/back/defaults';
import { undoFailedSetup } from 'lib/miden/back/failed-setup';
import {
  applyUserGuardianEndpoint as applyVerifiedGuardianEndpoint,
  resolveGuardianDrift,
  revertGuardianEndpointAfterDiscard as revertDiscardedGuardianEndpoint
} from 'lib/miden/back/guardian-drift';
import { maybeStartGuardianRecovery, releaseGuardianRecoveriesOnLock } from 'lib/miden/back/guardian-recovery';
import { midenClientProxy, runsWasmInThisRealm } from 'lib/miden/back/miden-client-proxy';
import * as PlatformUnlock from 'lib/miden/back/platform-unlock-store';
import {
  toFront,
  store,
  inited,
  isUnlocked,
  locked,
  unlocked,
  withInited,
  withUnlocked,
  settingsUpdated,
  seedPhraseStatusUpdated,
  accountsUpdated,
  currentAccountUpdated
} from 'lib/miden/back/store';
import { Vault, type GuardianBindingPatch } from 'lib/miden/back/vault';
import { readBorrowChainContext } from 'lib/miden/borrow-key/context';
import {
  clearEphemeralClaimSecrets,
  deleteEphemeralClaimSecret,
  setEphemeralClaimSecret,
  type EphemeralClaimFallbackCandidate
} from 'lib/miden/claim-links/ephemeral-secrets';
import { buildShareUrlsForSecretBundle } from 'lib/miden/claim-links/lifecycle';
import { clearStagedIMessagePackets } from 'lib/miden/claim-links/share';
import type {
  BuildClaimPacketCreateInput,
  ClaimPacketCreateOptions,
  ClaimPacketSecretBundle,
  IConsumeClaimPacketLink,
  QueuedClaimPacketCreateResult
} from 'lib/miden/claim-links/types';
import type { IShieldBurner } from 'lib/miden/db/types';
import { inStorageTurn } from 'lib/miden/front/storage';
import type { PerpsBurnerMetadata } from 'lib/miden/perps-key/derive';
import type { HyperliquidNetwork, HyperliquidUserActionPayload } from 'lib/miden/perps-key/hyperliquid-digest';
import type { PerpsBurnerEvmWithdrawTarget } from 'lib/miden/perps-key/sign-rules';
import type { PredictionsBurnerMetadata } from 'lib/miden/predictions-key/derive';
import { planRelaySignature, RelaySignRuleError, relaySignChainId } from 'lib/miden/relay-key/sign-rules';
import { PENDING_ADMISSION_STORAGE_KEY } from 'lib/miden/reset';
import { sameWalletAccountId } from 'lib/miden/sdk/helpers';
import {
  assertWasmHoldCurrent,
  getMidenClient,
  installRealmKeystore,
  uninstallRealmKeystore,
  withWasmClientLock
} from 'lib/miden/sdk/miden-client';
import type { AssertLive } from 'lib/miden/sdk/miden-client-interface';
import {
  readSpendingLimit as readStoredSpendingLimit,
  saveSpendingLimit as saveStoredSpendingLimit
} from 'lib/miden/spending-limits/config';
import { assessOutgoingSpendingLimitDetails } from 'lib/miden/spending-limits/queue';
import {
  PersistedSpendingLimit,
  SerializedSpendingLimitAssessment,
  SerializedSpendingLimitDraft,
  parseSerializedSpendingAmount,
  parseSerializedSpendingLimitDraft,
  toPersistedSpendingLimit,
  toSerializedSpendingLimitAssessment
} from 'lib/miden/spending-limits/types';
import {
  assertWalletStorageAvailable,
  getWalletStorageFailure,
  observeWalletStorageError
} from 'lib/miden/storage-health';
import { buildSdkSignCallback } from 'lib/miden/transaction/sign-callback';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import {
  getEffectiveNetworkName,
  getEffectiveRpcUrl,
  loadEndpointOverrides
} from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import type { PlatformAuthCredential, PlatformUnlockCommand, PlatformUnlockResult } from 'lib/platform-auth/types';
import { detectPerpsPlatform } from 'lib/remote-config/availability';
import {
  ensurePerpsBackendEligibility,
  ensurePredictionsBackendEligibility,
  getBridgeConfigSnapshot,
  initBridgeConfig,
  type BridgeConfigSnapshot
} from 'lib/remote-config/runtime';
import type { PerpsCctpFundingConfig, PerpsPlatform, RelayConfig } from 'lib/remote-config/schema';
import {
  getRelayChain,
  isBurnerShieldEnabled,
  selectPerpsConfig,
  selectPerpsRelayConfig,
  selectPredictionsConfig,
  selectPredictionsRelayConfig
} from 'lib/remote-config/values';
import { b64ToU8 } from 'lib/shared/helpers';
import {
  BackupRefreshOutcome,
  BackupRefreshReason,
  BorrowEpochClaim,
  GetStateResponse,
  GuardianRecoveryAction,
  GuardianSyncStatus,
  EstimateUsdcxBurnFeeRequest,
  EstimateUsdcxBurnFeeResponse,
  ImportedAccountBackup,
  PerpsDiscoveredBurnerInput,
  PerpsEnsureAgentResult,
  PerpsSignL1ActionResult,
  PerpsSignUserActionResult,
  PredictionsDiscoveredBurnerInput,
  PredictionsEnsureAgentResult,
  PredictionsSignL1ActionResult,
  PredictionsSignUserActionResult,
  ReportTelemetryEventRequest,
  ReportTelemetryEventResponse,
  RelaySignRequest,
  RelaySignResult,
  SerializedSpend,
  ShieldBurnerPatch,
  ShieldSignedMessageResult,
  ShieldTransitRingStatus,
  SignEvmOperation,
  WalletAccount,
  WalletMessageType,
  WalletSettings,
  WalletStatus
} from 'lib/shared/types';
import { resolveTelemetryContext } from 'lib/telemetry/context';
import { sendEvent } from 'lib/telemetry/sink';
import { isRecord } from 'lib/update/guards';
import { estimateUsdcxBurnFeeReserve } from 'lib/usdcx/burn-fee';
import { burnFeeFailureOf } from 'lib/usdcx/burn-fee-failure';
import { usdcxRemoteRecipientFor } from 'lib/usdcx/deposit-target';
import { midenAccountHexToXReserveRecipient } from 'lib/usdcx/recipient';
import { WalletType } from 'screens/onboarding/types';

import { clearRecoveryAuthorization, clearRecoveryAuthorizations } from './recovery-authorization';
import { MidenSharedStorageKey } from '../types';
import {
  dappDebug,
  getAllDApps,
  getCurrentPermission,
  removeDApp,
  requestDisconnect,
  requestPermission,
  requestSendTransaction,
  requestTransaction,
  requestConsumeTransaction,
  requestPrivateNotes,
  requestSign,
  requestAssets,
  requestImportPrivateNote,
  requestConsumableNotes,
  requestGuardianAuth,
  requestGuardianInfo,
  requestLoginKey,
  requestLoginSign,
  requestMultisigProposalApproval,
  waitForTransaction
} from './dapp';

// Lazy queue initialization: in the Vite SW build, module-scope init (init_actions)
// may not complete because it transitively depends on dapp.ts which imports frontend
// modules that hang in SW context. Making queues lazy ensures they're available on
// first use regardless of whether init_actions completed.
let _dappQueue: PQueue | undefined;
function getDappQueue() {
  if (!_dappQueue) _dappQueue = new PQueue({ concurrency: 1 });
  return _dappQueue;
}

/** A queued dApp request's turn came after the deadline its caller set, so the user was never asked. */
export class DAppQueueDeadlineError extends Error {
  name = 'DAppQueueDeadlineError';
}

// The accounts-list single-writer serializer, shared with the detached Guardian
// note recovery. Unlock and account import ride the same queue so they
// implicitly serialize against each other too, which is the safer default.
const getUnlockQueue = getAccountsWriteQueue;

// Service worker cold-start race: in the Vite SW build, top-level await is
// stripped so the `vault.ts` ESM module factory (`init_vault`) may not have
// completed when this module is first reached. Awaiting the factory directly
// is idempotent (subsequent calls resolve immediately) and guarantees the
// `Vault` binding is populated before we touch it.
//
// `init_vault` is injected into the bundle by Vite's ESM transform — it is
// not a source-level symbol. We must NOT add a source-level `init_vault`
// binding (e.g. `declare const init_vault`) because Rolldown would rename
// the auto-generated factory to `init_vault$1` to avoid the collision, and
// our call would then resolve to `undefined` at runtime. The vite plugin
// emits a top-level `var init_vault = init_vault$1;` alias so the lookup
// below resolves correctly in the SW bundle. In Jest (no bundle transform)
// the symbol is undefined and we skip the factory call — the module is
// already fully evaluated by the test runner.
let _vault: typeof Vault | null = null;
async function getVault() {
  if (!_vault) {
    // @ts-expect-error init_vault is injected by Vite's SW bundle transform
    if (typeof init_vault === 'function') await init_vault();
    _vault = Vault;
  }
  return _vault;
}

/**
 * The realm's insert-key sink follows the store: the Ready vault's, else none.
 * Called when a flow that constructed a vault ends, adopted or not, so a vault
 * that never became the store's (a failed unlock, a failed spawn) cannot leave
 * its sink installed, and a re-unlock that fails over a Ready vault leaves the
 * Ready vault's sink in place. Not called by lock(), which retires only the vault
 * it locks: a flow still constructing (a spawn between its key and its adoption,
 * with storage already wiped) keeps its sink through a lock landing mid-way (#878).
 */
function syncRealmInsertKeySink() {
  const state = store.getState();
  installRealmKeystore({
    insertKey: state.status === WalletStatus.Ready && state.vault ? state.vault.insertKeySink : null
  });
}

export async function init() {
  return getAccountsWriteQueue().add(async () => {
    console.log('[Actions.init] Starting...');
    // This realm's one SDK client signs every inline write with the vault (#878):
    // installed once, here, before anything can ask it to sign. Every realm that
    // writes runs init (the service worker, mobile and desktop); the extension
    // popup never does and never signs; the offscreen document builds its own
    // client with its reverse-IPC signer.
    installRealmKeystore({
      sign: buildSdkSignCallback(
        async (publicKey, signingInputs) =>
          new Uint8Array(Buffer.from(await signTransaction(publicKey, signingInputs), 'hex'))
      )
    });
    // The encrypted backup's keys live in this realm, so a Guardian adoption or a completed
    // transaction seen here refreshes the history directly; a realm without this handler (the
    // extension popup) forwards the signal here.
    installBackupSignalHandler((reason, badgeWitnesses) => refreshBackup(reason, badgeWitnesses));
    const vault = await getVault(); // wait for vault initialization
    const vaultExist = (await vault.isExist()) && (await keepsSetupPendingAdmission());
    console.log('[Actions.init] Vault exists:', vaultExist);
    inited(vaultExist);
    console.log('[Actions.init] Called inited()');
  });
}

export async function getFrontState(): Promise<GetStateResponse['state']> {
  try {
    const state = store.getState();
    if (state.inited) {
      // A thrown read fails closed with no id. A resolved id, including the volatile one kept when the disk write
      // fails, is both the boolean and the generation the recovery screen binds to.
      const storage = await getWalletStorageFailure().then(
        failure => ({ storageFailure: failure, storageUnavailable: Boolean(failure) }),
        () => ({ storageFailure: undefined, storageUnavailable: true })
      );
      return { ...toFront(state), backendInitialized: true, ...storage };
    }
  } catch {
    // store not initialized yet
  }
  // Pending Idle must not hydrate the frontend as a real onboarding state.
  return {
    status: 0,
    accounts: [],
    currentAccount: null,
    networks: [],
    settings: null,
    ownMnemonic: null,
    backendInitialized: false
  };
}

export async function isDAppEnabled() {
  const storage = getStorageProvider();
  const vault = await getVault();
  const bools = await Promise.all([
    vault.isExist(),
    (async () => {
      const key = MidenSharedStorageKey.DAppEnabled;
      const items = await storage.get([key]);
      return key in items ? items[key] : true;
    })()
  ]);

  return bools.every(Boolean);
}

// Mainnet admits only an account registered with an access code, so a setup there publishes no other.
const isInviteOnlyNetwork = () => getEffectiveNetworkName() === MIDEN_NETWORK_NAME.MAINNET;

async function readPendingAdmission(): Promise<string[] | undefined> {
  try {
    const items = await getStorageProvider().get([PENDING_ADMISSION_STORAGE_KEY]);
    const accountIds: unknown = items[PENDING_ADMISSION_STORAGE_KEY];
    return Array.isArray(accountIds) && accountIds.every((id): id is string => typeof id === 'string')
      ? accountIds
      : undefined;
  } catch {
    // An unreadable marker never wipes a wallet.
    return undefined;
  }
}

async function markPendingAdmission(accountIds: string[]) {
  await getStorageProvider().set({ [PENDING_ADMISSION_STORAGE_KEY]: accountIds });
}

// A published setup's accounts are admitted: a marker a failed removal leaves only makes the next start ask again.
async function clearPendingAdmission() {
  await getStorageProvider()
    .remove([PENDING_ADMISSION_STORAGE_KEY])
    .catch(error => console.warn('[Actions] could not clear the pending-admission marker:', error));
}

async function admitsEveryAccount(accountIds: string[]): Promise<boolean> {
  for (const accountId of accountIds) if (!(await isMainnetAccountAdmitted(accountId))) return false;
  return true;
}

/**
 * Whether init keeps an existing vault. A setup marked pending with no accounts stopped inside its spawn and is
 * undone. Otherwise init asks the node about each account: one it does not admit undoes the setup, and no answer
 * keeps the wallet and the marker so the next start asks again.
 */
async function keepsSetupPendingAdmission(): Promise<boolean> {
  const accountIds = await readPendingAdmission();
  if (accountIds === undefined) return true;
  let admitted = false;
  try {
    if (accountIds.length > 0) {
      // The node to ask is the stored network's, and a mobile or desktop realm runs init before its page loads it.
      await loadEndpointOverrides();
      admitted = await admitsEveryAccount(accountIds);
    }
  } catch (error) {
    console.warn('[Actions.init] could not ask the node about a setup pending admission:', error);
    return true;
  }
  if (!admitted) {
    await undoFailedSetup(undefined, 'Actions.init');
    return false;
  }
  await clearPendingAdmission();
  return true;
}

// Keep the account ID after a failed admission request so a retry uses the same account.
let pendingAccessVault: { inputs: string; vault: Vault } | null = null;

async function discardPendingAccessVault() {
  if (!pendingAccessVault) return;
  await undoFailedSetup(pendingAccessVault.vault, 'Actions.pendingAccessSetup');
  pendingAccessVault = null;
}

/**
 * A setup's spawn. A marked setup writes its marker first, with no accounts: the spawn's wipe keeps it and the spawn
 * persists the vault before it returns, so a realm that stops inside it leaves the marker for init. Once the spawn
 * returns, the marker lists every account the vault holds. Any other setup first removes a marker an earlier one left,
 * which that wipe would otherwise keep and init would read as this setup's.
 */
export interface SpawnSetupHooks {
  onBeforeCommit: () => Promise<void>;
  checkAccountsAdmitted: (accountIds: string[]) => Promise<void>;
}

/**
 * A setup that may need pre-commit validation (Guardian lookup, network reachability,
 * invite-only admission check) defers writing or removing `PENDING_ADMISSION_STORAGE_KEY`
 * until `hooks.onBeforeCommit()` fires at the commit boundary. Earlier `undo` on a
 * pre-commit failure is skipped so any existing wallet and its admission state survive.
 */
async function spawnSetup(marked: boolean, spawn: (hooks: SpawnSetupHooks) => Promise<Vault>): Promise<Vault> {
  let committed = false;
  const onBeforeCommit = async () => {
    committed = true;
    if (!marked) {
      // Not swallowed: a marker this cannot read or remove would outlive the wipe.
      const storage = getStorageProvider();
      if ((await storage.get([PENDING_ADMISSION_STORAGE_KEY]))[PENDING_ADMISSION_STORAGE_KEY] !== undefined)
        await storage.remove([PENDING_ADMISSION_STORAGE_KEY]);
      return;
    }
    await markPendingAdmission([]);
  };
  const checkAccountsAdmitted = async (accountIds: string[]) => {
    if (isInviteOnlyNetwork() && !(await admitsEveryAccount(accountIds))) {
      throw new PublicError(getMessage('mainnetAccountNotAdmitted'));
    }
  };
  let vault: Vault;
  try {
    vault = await spawn({ onBeforeCommit, checkAccountsAdmitted });
    committed = true;
  } catch (error) {
    // A pre-commit rejection leaves any existing wallet intact; only clear the
    // admission marker if commit already started and wrote one.
    if (marked && committed) await clearPendingAdmission();
    throw error;
  }
  if (marked) {
    try {
      await markPendingAdmission((await vault.fetchAccounts()).map(({ publicKey }) => publicKey));
    } catch (error) {
      await undoFailedSetup(vault, 'Actions.spawnSetup');
      throw error;
    }
  }
  return vault;
}

async function getAccessSetupVault(
  inputs: string,
  accessCode: string | undefined,
  spawn: (hooks: SpawnSetupHooks) => Promise<Vault>
) {
  if (accessCode && pendingAccessVault?.inputs === inputs) return pendingAccessVault.vault;
  await discardPendingAccessVault();
  const vault = await spawnSetup(Boolean(accessCode) || isInviteOnlyNetwork(), spawn);
  if (accessCode) pendingAccessVault = { inputs, vault };
  return vault;
}

async function registerSetupAccessCode(accountId: string, code: string) {
  const outcome = await redeemMainnetAccessCode(code, { accountId, rpcUrl: getEffectiveRpcUrl() });
  if (outcome === 'rejected') {
    // No retry can admit this account with this code: the caller's finally undoes it now.
    pendingAccessVault = null;
    throw Object.assign(new PublicError(getMessage('mainnetAccessCodeRejected')), {
      code: MAINNET_ACCESS_CODE_REJECTED
    });
  }
}

/**
 * A setup publishes on mainnet only accounts the node admits. A code registers only the current one, and a seed import,
 * a hot key or a wallet file can bring several.
 */
async function assertEveryMainnetAdmitted(accounts: WalletAccount[]) {
  if (!(await admitsEveryAccount(accounts.map(({ publicKey }) => publicKey))))
    throw new PublicError(getMessage('mainnetAccountNotAdmitted'));
}

// An access code registers one account, so no other account a wallet adds there would be admitted.
function refuseSecondMainnetAccount() {
  if (isInviteOnlyNetwork()) throw new PublicError(getMessage('mainnetSecondAccountRefused'));
}

export function registerNewWallet(
  walletType: WalletType,
  password?: string,
  mnemonic?: string,
  ownMnemonic?: boolean,
  guardianEndpoint?: string,
  accessCode?: string
) {
  console.log(
    '[Actions.registerNewWallet] Called with walletType:',
    walletType,
    'mnemonic provided:',
    Boolean(mnemonic),
    'ownMnemonic flag:',
    ownMnemonic
  );
  // On the accounts write queue, like unlock and imports: an adopted vault's
  // queued account creation must not run through a spawn's provisional sink.
  return withInited(() =>
    getUnlockQueue().add(async () => {
      console.log('[Actions.registerNewWallet] Starting...');
      let vault: Vault | undefined;
      let published = false;
      try {
        // A new wallet there needs a code; a seed import may bring an account the node already admits.
        if (isInviteOnlyNetwork() && !ownMnemonic && !accessCode) throw new PublicError(getMessage('noCodeBody'));
        let admittedPrecheckedIds: Set<string> | null = null;
        vault = await getAccessSetupVault(
          JSON.stringify(['new', walletType, password, mnemonic, ownMnemonic, guardianEndpoint]),
          accessCode,
          ({ onBeforeCommit, checkAccountsAdmitted }) =>
            Vault.spawn(walletType, password ?? '', mnemonic, ownMnemonic, guardianEndpoint, {
              onBeforeCommit,
              checkAccountsAdmitted:
                ownMnemonic && !accessCode
                  ? async accountIds => {
                      await checkAccountsAdmitted(accountIds);
                      admittedPrecheckedIds = new Set(accountIds);
                    }
                  : undefined
            })
        );
        console.log('[Actions.registerNewWallet] Vault.spawn completed, initializing state...');
        const accounts = await vault.fetchAccounts();
        const settings = await vault.fetchSettings();
        const currentAccount = await vault.getCurrentAccount();
        if (accessCode) await registerSetupAccessCode(currentAccount.publicKey, accessCode);
        if (isInviteOnlyNetwork()) {
          const unverified = admittedPrecheckedIds
            ? accounts.filter(account => !admittedPrecheckedIds!.has(account.publicKey))
            : accounts;
          if (unverified.length > 0) await assertEveryMainnetAdmitted(unverified);
        }
        const ownMnemonicFlag = await vault.isOwnMnemonic();
        await captureBeforeUnlock(vault, accounts);
        unlocked({
          vault,
          accounts,
          settings,
          currentAccount,
          ownMnemonic: ownMnemonicFlag,
          seedPhraseStatus: await vault.fetchSeedPhraseStatus()
        });
        published = true;
        pendingAccessVault = null;
        if (accessCode || isInviteOnlyNetwork()) await clearPendingAdmission();
        console.log('[Actions.registerNewWallet] Completed');
      } catch (err: unknown) {
        console.error('[Actions.registerNewWallet] FAILED:', err);
        throw err;
      } finally {
        if (!published && vault && pendingAccessVault?.vault !== vault)
          await undoFailedSetup(vault, 'Actions.registerNewWallet');
        syncRealmInsertKeySink();
      }
    })
  );
}

/** Seed-less Guardian import: spawn from the existing hot:EVM key pair. */
export function registerWalletFromHotKey(password?: string, keyPairPayload?: string, guardianEndpoint?: string) {
  return withInited(() =>
    getUnlockQueue().add(async () => {
      const inviteOnly = isInviteOnlyNetwork();
      let vault: Vault | undefined;
      let published = false;
      try {
        if (!keyPairPayload) throw new PublicError(getMessage('importHotKeyInvalid'));
        await discardPendingAccessVault();
        let admittedPrecheckedIds: Set<string> | null = null;
        vault = await spawnSetup(inviteOnly, ({ onBeforeCommit, checkAccountsAdmitted }) =>
          Vault.spawnFromHotKey(password, keyPairPayload, guardianEndpoint, {
            onBeforeCommit,
            checkAccountsAdmitted: async accountIds => {
              await checkAccountsAdmitted(accountIds);
              admittedPrecheckedIds = new Set(accountIds);
            }
          })
        );
        const accounts = await vault.fetchAccounts();
        const settings = await vault.fetchSettings();
        const currentAccount = await vault.getCurrentAccount();
        if (inviteOnly) {
          const unverified = admittedPrecheckedIds
            ? accounts.filter(account => !admittedPrecheckedIds!.has(account.publicKey))
            : accounts;
          if (unverified.length > 0) await assertEveryMainnetAdmitted(unverified);
        }
        const ownMnemonicFlag = await vault.isOwnMnemonic();
        await captureBeforeUnlock(vault, accounts);
        unlocked({
          vault,
          accounts,
          settings,
          currentAccount,
          ownMnemonic: ownMnemonicFlag,
          seedPhraseStatus: await vault.fetchSeedPhraseStatus()
        });
        published = true;
        if (inviteOnly) await clearPendingAdmission();
      } finally {
        if (!published && vault) await undoFailedSetup(vault, 'Actions.registerWalletFromHotKey');
        syncRealmInsertKeySink();
      }
    })
  );
}

export function registerImportedWallet(
  password: string | undefined,
  mnemonic: string | undefined,
  walletAccounts: WalletAccount[],
  importedAccounts: ImportedAccountBackup[]
) {
  return withInited(() =>
    getUnlockQueue().add(async () => {
      const inviteOnly = isInviteOnlyNetwork();
      let vault: Vault | undefined;
      let published = false;
      try {
        await discardPendingAccessVault();
        // Password may be undefined for hardware-only wallets
        // spawnFromMidenClient() returns the vault directly, avoiding a second biometric prompt
        vault = await spawnSetup(inviteOnly, async ({ onBeforeCommit }) => {
          await onBeforeCommit();
          return Vault.spawnFromMidenClient(password ?? '', mnemonic ?? '', walletAccounts, importedAccounts);
        });
        const accounts = await vault.fetchAccounts();
        const settings = await vault.fetchSettings();
        const currentAccount = await vault.getCurrentAccount();
        if (inviteOnly) await assertEveryMainnetAdmitted(accounts);
        const ownMnemonicFlag = await vault.isOwnMnemonic();
        await captureBeforeUnlock(vault, accounts);
        unlocked({
          vault,
          accounts,
          settings,
          currentAccount,
          ownMnemonic: ownMnemonicFlag,
          seedPhraseStatus: await vault.fetchSeedPhraseStatus()
        });
        published = true;
        if (inviteOnly) await clearPendingAdmission();
      } finally {
        if (!published && vault) await undoFailedSetup(vault, 'Actions.registerImportedWallet');
        syncRealmInsertKeySink();
      }
    })
  );
}

const perpsLockListeners = new Set<() => void>();

/**
 * Registers a synchronous lock listener (e.g., Perps WS teardown and memory cache wipe)
 * fired without awaiting inside `lockForResetInTurn`.
 */
export function registerPerpsLockListener(listener: () => void): () => void {
  perpsLockListeners.add(listener);
  return () => {
    perpsLockListeners.delete(listener);
  };
}

const alertsLockListeners = new Set<() => void>();

export function registerAlertsLockListener(fn: () => void): () => void {
  alertsLockListeners.add(fn);
  return () => alertsLockListeners.delete(fn);
}

const shieldResetListeners = new Set<() => void>();

export function registerShieldResetListener(fn: () => void): () => void {
  shieldResetListeners.add(fn);
  return () => shieldResetListeners.delete(fn);
}

function onAlertsLock(): void {
  for (const listener of alertsLockListeners) {
    try {
      listener();
    } catch (error) {
      console.warn('[lock] Alerts lock listener failed:', error);
    }
  }
}

function onShieldReset(): void {
  for (const listener of shieldResetListeners) {
    try {
      listener();
    } catch (error) {
      console.warn('[shield] Reset listener failed:', error);
    }
  }
}

function onPerpsLock(): void {
  for (const listener of perpsLockListeners) {
    try {
      listener();
    } catch (error) {
      console.warn('[lock] Perps lock listener failed:', error);
    }
  }
}

export function lock() {
  return withInited(lockForResetInTurn);
}

export async function lockForResetInTurn() {
  // Wait for any in-flight WASM operation (e.g. TransactionProcessor's
  // consume loop) to drain before clearing the vault key. If we lock while
  // the kernel is mid-`miden::protocol::auth::request`, the signing
  // callback has no key → executeTransaction fails → notes can end up
  // stuck. Seen in the 1000-op stress run: 7/7 executeTransaction errors
  // coincided with LOCK_REQUEST arriving while a consume loop was active.
  await withWasmClientLock(async () => {
    const { vault } = store.getState();
    clearRecoveryAuthorizations();
    releaseGuardianRecoveriesOnLock();
    // Not awaited: lock must not wait on the native bridge.
    void import('lib/biometric')
      .then(biometric => biometric.discardRevealApproval())
      .catch(error => console.warn('[lock] could not drop reveal approvals:', error));
    // The backup's storage key and AES key live for one unlock only.
    onBackupLock();
    // Synchronous fire-and-forget Perps & Alerts teardown; never await inside WASM lock.
    onPerpsLock();
    onAlertsLock();
    clearEphemeralClaimSecrets();
    locked();
    onShieldReset();
    // Only the vault being locked gives up its insert-key sink; one an unlock in
    // flight just installed stays (#878).
    vault?.retire();
  });
  await clearStagedIMessagePackets();
}

export function unlock(password?: string) {
  return unlockUsing(
    () => Vault.setup(password),
    () => true
  );
}

async function captureBeforeUnlock(vault: Vault, accounts: WalletAccount[], canAdopt = () => true) {
  const rpc = getEffectiveRpcUrl();
  try {
    if (!vault.storageJournal || (await getWalletStorageFailure())) return;
    const { captureWalletAccounts } = await import('./storage-recovery');
    await captureWalletAccounts(vault, accounts, () => {
      if (!canAdopt() || getEffectiveRpcUrl() !== rpc) throw new Error('The wallet changed');
    });
  } catch (error) {
    observeWalletStorageError(error);
    console.warn('[Actions] unlock recovery capture failed:', error);
  }
}

function unlockUsing(createVault: () => Promise<Vault>, canAdopt: () => boolean) {
  return withInited(() =>
    getUnlockQueue().add(async () => {
      // Constructed inside the try: the constructor installs the candidate's sink,
      // and the finally below is what puts the store's back if anything after the
      // construction throws (#878).
      try {
        if (!canAdopt()) throw new PublicError(getMessage('passkeyUnlockUnavailable'));
        const vault = await createVault();
        // Resuming an interrupted removal is best-effort. It reaches the keystore, a
        // client build and the offscreen document, and it throws seedRemovalFailed by
        // design; letting that escape would leave the wallet permanently unopenable,
        // because the status stays 'removing' and every retry re-runs the same failing
        // step.
        // Staying at 'removing' is the designed outcome - it is what the
        // seedRemovalIncomplete notice asks the user to retry.
        // It also takes the same mutual exclusion the explicit Settings removal
        // takes, for the same reason: removeSeedPhrase calls
        // clearRecoveryAuthorizations(), which zeroes a secret without checking
        // whether a pipeline is mid-sign with it, and unlock() can run over an
        // already-Ready vault whose transaction loop is live (#878). Declining
        // the lock leaves the status at 'removing', which is the designed retry.
        if ((await vault.fetchSeedPhraseStatus()) === 'removing') {
          await navigator.locks
            .request('generate-transactions-loop', { ifAvailable: true }, async lock => {
              if (lock) await vault.removeSeedPhrase();
            })
            .catch(e => console.warn('[unlock] seed removal resume failed (non-fatal):', e));
        }
        // Best-effort, like the resume above: a record with no relay address only waits for the next unlock.
        await vault
          .backfillRelayEvmAddresses()
          .catch(e => console.warn('[unlock] relay address backfill failed (non-fatal):', e));
        // Best-effort also: a hot key that stays in an older wrap format still signs.
        await vault.rewrapHotKeys().catch(e => console.warn('[unlock] hot key rewrap failed (non-fatal):', e));
        const accounts = await vault.fetchAccounts();
        const settings = await vault.fetchSettings();
        const currentAccount = await vault.getCurrentAccount();
        const ownMnemonic = await vault.isOwnMnemonic();
        const seedPhraseStatus = await vault.fetchSeedPhraseStatus();
        if (!canAdopt()) throw new PublicError(getMessage('passkeyUnlockUnavailable'));
        await captureBeforeUnlock(vault, accounts, canAdopt);
        if (!canAdopt()) throw new PublicError(getMessage('passkeyUnlockUnavailable'));
        unlocked({
          vault,
          accounts,
          settings,
          currentAccount,
          ownMnemonic,
          seedPhraseStatus
        });
      } finally {
        syncRealmInsertKeySink();
      }
    })
  );
}

export async function platformUnlock(
  command: PlatformUnlockCommand,
  owner: Runtime.Port,
  available: boolean
): Promise<PlatformUnlockResult> {
  if (command.action === 'unlock') {
    await unlockUsing(
      () => Vault.setupWithPlatformCredential(command.credentialId, command.prfSecret),
      () => intercom.isConnected(owner)
    );
    return { action: 'unlock' };
  }
  return withInited(() =>
    getUnlockQueue().add(async (): Promise<PlatformUnlockResult> => {
      const current = store.getState();
      if (
        ['begin', 'commit', 'remove'].includes(command.action) &&
        (current.status !== WalletStatus.Ready || current.vault === null || !intercom.isConnected(owner))
      ) {
        throw new PublicError(getMessage('passkeyUnlockUnavailable'));
      }
      switch (command.action) {
        case 'state':
          return { action: 'state', state: await PlatformUnlock.readPlatformUnlockState(available) };
        case 'begin':
          return {
            action: 'begin',
            enrollmentId: await PlatformUnlock.beginPlatformEnrollment(owner, command.expectedCredentialId)
          };
        case 'track':
          await PlatformUnlock.trackPlatformEnrollment(owner, command.enrollmentId, command.credential);
          break;
        case 'commit':
          await PlatformUnlock.commitPlatformEnrollment(
            owner,
            command.enrollmentId,
            command.password,
            command.prfSecret
          );
          break;
        case 'abandon':
          await PlatformUnlock.abandonPlatformEnrollments(owner, command.enrollmentId);
          break;
        case 'remove':
          await PlatformUnlock.removePlatformUnlock(command.expectedCredentialId);
          break;
        case 'pending-signals':
          return { action: 'pending-signals', credentialIds: await PlatformUnlock.getPendingPlatformSignals() };
        case 'signal-complete':
          await PlatformUnlock.acknowledgePlatformSignal(command.credentialId);
          break;
      }
      return { action: command.action };
    })
  );
}

export function updateCurrentAccount(accPublicKey: string) {
  return withUnlocked(async ({ vault }) => {
    const currentAccount = await vault.setCurrentAccount(accPublicKey);
    currentAccountUpdated(currentAccount);
    onShieldReset();
  });
}

export function getCurrentAccount() {
  return withUnlocked(async ({ vault }) => {
    const currentAccount = await vault.getCurrentAccount();
    return currentAccount;
  });
}

export function createHDAccount(walletType: WalletType, name?: string) {
  // Serialize on the accounts write queue, for the same reason `importAccount`
  // does: `vault.createHDAccount` reads the accounts list, does seconds of WASM
  // work, then writes the list back. Anything else doing a read-modify-write of
  // that list in the meantime — another create, an import, or the detached
  // Guardian recovery clearing its pending flag — loses one of the two writes.
  return withUnlocked(({ vault }) =>
    getAccountsWriteQueue().add(async () => {
      refuseSecondMainnetAccount();
      if (name) {
        name = name.trim();
        if (!ACCOUNT_NAME_PATTERN.test(name)) {
          throw new Error('Invalid name. Up to 16 characters; cannot start with whitespace or hyphen.');
        }
      }

      const accounts = await vault.createHDAccount(walletType, name);
      // A Guardian creation registers outside the WASM lock, so a lock can land meanwhile. The
      // `locked` state is built fresh on purpose; publishing into it would hand a locked popup
      // the account list. The vault holds the account, and the next unlock loads it (#1207).
      if (store.getState().vault === vault) accountsUpdated({ accounts });
    })
  );
}

// Stub implementations kept in the exported shape so the frontend's
// action map stays stable. Parameters are `_`-prefixed to satisfy
// noUnusedParameters without stripping the public signature.
export function decryptCiphertexts(_accPublicKey: string, _cipherTexts: string[]) {}

export function revealViewKey(_accPublicKey: string, _password: string) {}

export function revealMnemonic(password?: string) {
  return withInited(() => Vault.revealMnemonic(password));
}

export function exportWalletBackupMaterial(password?: string) {
  return withInited(() => Vault.exportWalletBackupMaterial(password));
}

export function revealPrivateKey(accPubKeyCommitment: string, password?: string) {
  return withInited(() => Vault.revealPrivateKey(accPubKeyCommitment, password));
}

export function exportAccountFile(accountPublicKey: string, password?: string) {
  return withInited(() =>
    Vault.withAccountFileKeyReader(accountPublicKey, password, async getKey => {
      try {
        return await withWasmClientLock(
          async hold => {
            installRealmKeystore({ getKey });
            const client = await getMidenClient();
            assertWasmHoldCurrent(hold, 'export-account-file', 'after client acquisition');
            const bytes = await client.exportAccountFile(accountPublicKey, step =>
              assertWasmHoldCurrent(hold, 'export-account-file', step)
            );
            try {
              // Encoded straight from `bytes` rather than through an intermediate Buffer copy,
              // because every copy is another live plaintext of the account's auth key that the
              // screen's own fill(0) cannot reach. The base64 string itself is immutable and stays
              // resident until GC - the transport is a string here the way revealPrivateKey and
              // revealMnemonic already are - so this zeroes the one copy it does own.
              return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
            } finally {
              bytes.fill(0);
            }
          },
          { label: 'export-account-file' }
        );
      } finally {
        uninstallRealmKeystore({ getKey });
      }
    })
  );
}

export function revealHotKey(accountPublicKey: string, password?: string) {
  return withInited(() => {
    const hotPublicKey = store.getState().accounts.find(a => a.publicKey === accountPublicKey)?.hotPublicKey;
    return Vault.revealHotKey(accountPublicKey, password, hotPublicKey);
  });
}

export function revealPublicKey(_accPublicKey: string) {}

// NOTE: account removal is not implemented (no-op). The
// "Remove Account" UI therefore currently does nothing. When this is wired up,
// it MUST, for Guardian accounts, release the hardware-backed hot key via
// `secureHotKey.deleteHotKey(<hot ciphertext>)` and remove the cold-key blob
// (`accColdSecretKeyStrgKey`) in addition to the account record/keys — otherwise
// the SE/Keystore entry and cold key material outlive the deleted account.
export function removeAccount(_accPublicKey: string, _password: string) {}

export async function editAccount(accPublicKey: string, name: string) {
  console.log({ accPublicKey, name });
  // Queued: renaming also reads the accounts list and writes it back, so it can
  // drop (or be dropped by) a concurrent create/import/recovery write.
  await withUnlocked(({ vault }) =>
    getAccountsWriteQueue().add(async () => {
      name = name.trim();
      if (!ACCOUNT_NAME_PATTERN.test(name)) {
        throw new Error('Invalid name. Up to 16 characters; cannot start with whitespace or hyphen.');
      }

      // The rename time goes with the name: the backup merges names by the time of the rename, not of the upload.
      const updatedAccounts = await vault.editAccountName(accPublicKey, name, Date.now());
      console.log({ updatedAccounts });
      accountsUpdated(updatedAccounts);
    })
  );
  // The new name goes to the encrypted backup at once, after the write and outside the accounts queue: a peer
  // rename that the refresh applies waits for that queue. The refresh never throws. Not awaited, so the caller's
  // response does not wait for the network.
  runBackupRefresh('account-renamed');
}

export function importAccount(privateKey: string, name?: string) {
  // Serialize on the unlock queue: `importAccountFromPrivateKey` reads
  // the accounts list, calls into WASM, then writes the updated list.
  // Two concurrent imports would otherwise both read the stale list and
  // the second write would drop the first account.
  return withUnlocked(({ vault }) =>
    getUnlockQueue().add(async () => {
      refuseSecondMainnetAccount();
      if (name !== undefined) {
        name = name.trim();
        if (name && !ACCOUNT_NAME_PATTERN.test(name)) {
          throw new Error('Invalid name. Up to 16 characters; cannot start with whitespace or hyphen.');
        }
      }

      const accounts = await vault.importAccountFromPrivateKey(privateKey, name);
      accountsUpdated({ accounts });
      return accounts[accounts.length - 1]!.publicKey;
    })
  );
}

export function importMnemonicAccount(_mnemonic: string, _password?: string, _derivationPath?: string) {}

export function importFundraiserAccount(_email: string, _password: string, _mnemonic: string) {}

export function importWatchOnlyAccount(_viewKey: string) {}

export async function updateSettings(settings: Partial<WalletSettings>) {
  await withUnlocked(async ({ vault }) => {
    if (Object.keys(settings).length === 0) return;
    const updatedSettings = await vault.updateSettings(settings);
    // createCustomNetworksSnapshot(updatedSettings);
    settingsUpdated(updatedSettings);
  });
  // A changed contacts list goes to the encrypted backup at once, after the write and outside it:
  // the refresh merges with the server copy and uploads, and it never throws. Not awaited, so the
  // caller's response does not wait for the network.
  if (settings.contacts !== undefined) runBackupRefresh('contacts-changed');
}

export async function getSpendingLimit(accountId: string): Promise<PersistedSpendingLimit | undefined> {
  const configuration = await readStoredSpendingLimit(accountId);
  return configuration === undefined ? undefined : toPersistedSpendingLimit(configuration);
}

export async function saveSpendingLimit(
  serializedDraft: SerializedSpendingLimitDraft,
  observedRevision: string | undefined,
  strictlyAuthenticated: boolean
): Promise<PersistedSpendingLimit | undefined> {
  await assertWalletStorageAvailable();
  const saved = await saveStoredSpendingLimit(parseSerializedSpendingLimitDraft(serializedDraft), {
    observedRevision,
    strictlyAuthenticated
  });
  const { retainSpendingLimits } = await import('./storage-recovery');
  await retainSpendingLimits();
  return saved === undefined ? undefined : toPersistedSpendingLimit(saved);
}

export async function assessOutgoingSpendingLimit(
  accountId: string,
  spends: readonly SerializedSpend[]
): Promise<SerializedSpendingLimitAssessment | undefined> {
  const details = await assessOutgoingSpendingLimitDetails({
    accountId,
    spends: spends.map(spend => ({ faucetId: spend.faucetId, amount: parseSerializedSpendingAmount(spend.amount) }))
  });
  return details === undefined ? undefined : toSerializedSpendingLimitAssessment(details.assessment);
}

export async function getStrictAuthenticationProtectors(): Promise<StrictAuthenticationProtectors> {
  const [hardware, password] = await Promise.all([Vault.hasHardwareProtector(), Vault.hasPasswordProtector()]);
  return { hardware, password };
}

export async function verifyStrictActionAuthentication(
  credential: string | undefined,
  purpose: AuthPurpose
): Promise<void> {
  await Vault.verifyProtector(credential, purpose);
}

export async function signTransaction(publicKey: string, signingInputs: string) {
  await assertWalletStorageAvailable();
  return withUnlocked(({ vault }) => vault.signTransaction(publicKey, signingInputs));
}

export async function signWord(publicKey: string, wordHex: string, transactionId?: string, rotationProposal?: true) {
  await assertWalletStorageAvailable();
  return withUnlocked(async ({ vault }) => {
    return await vault.signWord(publicKey, wordHex, transactionId, rotationProposal);
  });
}

export async function signEvm(accountPublicKey: string, operation: SignEvmOperation) {
  await assertWalletStorageAvailable();
  return withUnlocked(({ vault }) => vault.signEvm(accountPublicKey, operation));
}

function signatureParity(yParity: number | undefined): 0 | 1 {
  switch (yParity) {
    case 0:
      return 0;
    case 1:
      return 1;
    default:
      throw new PublicError('Relay signature has no parity');
  }
}

/**
 * Sign with the relay key of an account under the relay rules (`lib/miden/relay-key/sign-rules.ts`). The backend
 * builds the digest from its own config and from the account: the request cannot name the delegate or the executor,
 * and it cannot give a raw digest. The request comes over a port, so the rules read it as untrusted JSON.
 */
export async function signRelay(accountPublicKey: string, request: RelaySignRequest): Promise<RelaySignResult> {
  try {
    await assertWalletStorageAvailable();
    const chainId = relaySignChainId(request);
    await initBridgeConfig();
    const chain = getRelayChain(chainId);
    if (!chain) throw new PublicError('The relay does not serve this chain');
    await ensureSdkWasmReady();
    return await withUnlocked(async ({ vault }) => {
      const account = (await vault.fetchAccounts()).find(acc => sameWalletAccountId(acc.publicKey, accountPublicKey));
      if (!account?.relayEvmAddress) throw new PublicError('Account has no relay key');
      const plan = planRelaySignature(request, {
        relayAddress: account.relayEvmAddress,
        chain,
        nowSeconds: Math.floor(Date.now() / 1000)
      });
      const signature = await vault.signRelayDigest(account.publicKey, plan.digest);
      switch (plan.op) {
        case 'authorization': {
          const { r, s, yParity } = parseSignature(signature);
          return {
            op: 'authorization',
            authorization: { ...plan.authorization, r, s, yParity: signatureParity(yParity) }
          };
        }
        case 'batch':
          return { op: 'batch', digest: plan.digest, signature };
      }
    });
  } catch (error) {
    if (error instanceof RelaySignRuleError) throw new PublicError(error.message);
    throw error;
  }
}

/** The EVM address of one Borrow loan. The wallet derives it from the account's own EVM key. */
export function getBorrowLoanAddress(accountPublicKey: string, loanIndex: number): Promise<Address> {
  return withPerpsVault(vault => vault.getBorrowLoanAddress(accountPublicKey, loanIndex));
}

/**
 * Sign with the key of one Borrow loan under the loan rules (`lib/miden/borrow-key/sign-rules.ts`). The backend reads
 * each address from its own config. It does not read `features.borrow`, so a user can always repay an open loan while
 * the document lists the market.
 */
export async function signBorrowLoan(
  accountPublicKey: string,
  loanIndex: number,
  request: RelaySignRequest,
  epochClaim?: BorrowEpochClaim
): Promise<RelaySignResult> {
  try {
    const chainId = relaySignChainId(request);
    await initBridgeConfig();
    const context = await readBorrowChainContext(chainId, request);
    return await withPerpsVault(vault =>
      vault.signBorrowLoan(accountPublicKey, loanIndex, context, request, epochClaim)
    );
  } catch (error) {
    if (error instanceof RelaySignRuleError) throw new PublicError(error.message);
    throw error;
  }
}

type HyperCoreDomainKey = 'perps' | 'predictions';

interface HyperCoreDomainPolicyConfig {
  isTestnet: boolean;
  platforms: Record<PerpsPlatform, boolean>;
  builderAddress?: Address;
  maxBuilderFeeBps: number;
  funding?: {
    cctp?: PerpsCctpFundingConfig;
    nearIntents?: { spotUsdcTokenId?: string };
  };
}

interface HyperCoreDomainSpec {
  featureKey: HyperCoreDomainKey;
  selectConfig: (snapshot: BridgeConfigSnapshot) => HyperCoreDomainPolicyConfig | null;
  selectRelayConfig: (snapshot: BridgeConfigSnapshot) => RelayConfig | null;
  ensureEligibility: () => Promise<{ allowed: boolean }>;
  notConfiguredError: 'PERPS_NOT_CONFIGURED' | 'PREDICTIONS_NOT_CONFIGURED';
  closeOnlyError: 'PERPS_CLOSE_ONLY' | 'PREDICTIONS_CLOSE_ONLY';
  cctpNotConfiguredError: 'PERPS_CCTP_NOT_CONFIGURED' | 'PREDICTIONS_CCTP_NOT_CONFIGURED';
  listBurners: (vault: Vault, accountPublicKey: string) => Promise<PerpsBurnerMetadata[]>;
  createBurner: (vault: Vault, accountPublicKey: string, alias?: string) => Promise<PerpsBurnerMetadata>;
  renameBurner: (
    vault: Vault,
    accountPublicKey: string,
    burnerIndex: number,
    alias: string
  ) => Promise<PerpsBurnerMetadata[]>;
  restoreBurners: (
    vault: Vault,
    accountPublicKey: string,
    discovered: PerpsDiscoveredBurnerInput[]
  ) => Promise<PerpsBurnerMetadata[]>;
  previewBurnerAddresses: (
    vault: Vault,
    accountPublicKey: string,
    startIndex: number,
    count: number
  ) => Promise<Array<{ index: number; address: Address }>>;
  ensureAgent: (
    vault: Vault,
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork,
    opts?: { forceRotate?: boolean }
  ) => Promise<PerpsEnsureAgentResult>;
  markAgentApproved: (
    vault: Vault,
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork,
    agentAddress: Address
  ) => Promise<void>;
  signL1Action: (
    vault: Vault,
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork,
    action: unknown,
    opts: { closeOnly: boolean; vaultAddress?: Address; expiresAfter?: number },
    domainConfig: HyperCoreDomainPolicyConfig
  ) => Promise<PerpsSignL1ActionResult>;
  signUserAction: (
    vault: Vault,
    accountPublicKey: string,
    burnerIndex: number,
    network: HyperliquidNetwork,
    action: HyperliquidUserActionPayload,
    opts: {
      closeOnly: boolean;
      credential?: string;
      platformCredential?: PlatformAuthCredential;
      authPurpose?: AuthPurpose;
    },
    domainConfig: HyperCoreDomainPolicyConfig
  ) => Promise<PerpsSignUserActionResult>;
  signBurnerEvmOp: (
    vault: Vault,
    accountPublicKey: string,
    burnerIndex: number,
    request: RelaySignRequest,
    opts: {
      cctpConfig: PerpsCctpFundingConfig;
      relayConfig: RelayConfig;
      closeOnly: boolean;
      withdrawTarget?: PerpsBurnerEvmWithdrawTarget;
    }
  ) => Promise<RelaySignResult>;
}

const HYPERCORE_DOMAINS: Record<HyperCoreDomainKey, HyperCoreDomainSpec> = {
  perps: {
    featureKey: 'perps',
    selectConfig: selectPerpsConfig,
    selectRelayConfig: selectPerpsRelayConfig,
    ensureEligibility: () => ensurePerpsBackendEligibility(),
    notConfiguredError: 'PERPS_NOT_CONFIGURED',
    closeOnlyError: 'PERPS_CLOSE_ONLY',
    cctpNotConfiguredError: 'PERPS_CCTP_NOT_CONFIGURED',
    listBurners: (vault, accountPublicKey) => vault.listPerpsBurners(accountPublicKey),
    createBurner: (vault, accountPublicKey, alias) => vault.createPerpsBurner(accountPublicKey, alias),
    renameBurner: (vault, accountPublicKey, burnerIndex, alias) =>
      vault.renamePerpsBurner(accountPublicKey, burnerIndex, alias),
    restoreBurners: (vault, accountPublicKey, discovered) => vault.restorePerpsBurners(accountPublicKey, discovered),
    previewBurnerAddresses: (vault, accountPublicKey, startIndex, count) =>
      vault.previewPerpsBurnerAddresses(accountPublicKey, startIndex, count),
    ensureAgent: (vault, accountPublicKey, burnerIndex, network, opts) =>
      vault.ensurePerpsAgent(accountPublicKey, burnerIndex, network, opts),
    markAgentApproved: (vault, accountPublicKey, burnerIndex, network, agentAddress) =>
      vault.markPerpsAgentApproved(accountPublicKey, burnerIndex, network, agentAddress),
    signL1Action: (vault, accountPublicKey, burnerIndex, network, action, opts, domainConfig) =>
      vault.signPerpsL1Action(accountPublicKey, burnerIndex, network, action, {
        closeOnly: opts.closeOnly,
        allowedBuilder: domainConfig.builderAddress,
        maxBuilderFeeBps: domainConfig.maxBuilderFeeBps,
        vaultAddress: opts.vaultAddress,
        expiresAfter: opts.expiresAfter
      }),
    signUserAction: (vault, accountPublicKey, burnerIndex, network, action, opts, domainConfig) =>
      vault.signPerpsUserAction(accountPublicKey, burnerIndex, network, action, {
        closeOnly: opts.closeOnly,
        allowedBuilder: domainConfig.builderAddress,
        maxBuilderFeeBps: domainConfig.maxBuilderFeeBps,
        credential: opts.credential,
        ...(opts.platformCredential !== undefined ? { platformCredential: opts.platformCredential } : {}),
        authPurpose: opts.authPurpose
      }),
    signBurnerEvmOp: (vault, accountPublicKey, burnerIndex, request, opts) =>
      vault.signPerpsBurnerEvmOp(accountPublicKey, burnerIndex, request, opts)
  },
  predictions: {
    featureKey: 'predictions',
    selectConfig: selectPredictionsConfig,
    selectRelayConfig: selectPredictionsRelayConfig,
    ensureEligibility: () => ensurePredictionsBackendEligibility(),
    notConfiguredError: 'PREDICTIONS_NOT_CONFIGURED',
    closeOnlyError: 'PREDICTIONS_CLOSE_ONLY',
    cctpNotConfiguredError: 'PREDICTIONS_CCTP_NOT_CONFIGURED',
    listBurners: (vault, accountPublicKey) => vault.listPredictionsBurners(accountPublicKey),
    createBurner: (vault, accountPublicKey, alias) => vault.createPredictionsBurner(accountPublicKey, alias),
    renameBurner: (vault, accountPublicKey, burnerIndex, alias) =>
      vault.renamePredictionsBurner(accountPublicKey, burnerIndex, alias),
    restoreBurners: (vault, accountPublicKey, discovered) =>
      vault.restorePredictionsBurners(accountPublicKey, discovered),
    previewBurnerAddresses: (vault, accountPublicKey, startIndex, count) =>
      vault.previewPredictionsBurnerAddresses(accountPublicKey, startIndex, count),
    ensureAgent: (vault, accountPublicKey, burnerIndex, network, opts) =>
      vault.ensurePredictionsAgent(accountPublicKey, burnerIndex, network, opts),
    markAgentApproved: (vault, accountPublicKey, burnerIndex, network, agentAddress) =>
      vault.markPredictionsAgentApproved(accountPublicKey, burnerIndex, network, agentAddress),
    signL1Action: (vault, accountPublicKey, burnerIndex, network, action, opts, domainConfig) =>
      vault.signPredictionsL1Action(accountPublicKey, burnerIndex, network, action, {
        closeOnly: opts.closeOnly,
        vaultAddress: opts.vaultAddress,
        expiresAfter: opts.expiresAfter,
        allowedBuilder: domainConfig.builderAddress,
        maxBuilderFeeBps: domainConfig.maxBuilderFeeBps
      }),
    signUserAction: (vault, accountPublicKey, burnerIndex, network, action, opts, domainConfig) =>
      vault.signPredictionsUserAction(accountPublicKey, burnerIndex, network, action, {
        closeOnly: opts.closeOnly,
        spotUsdcTokenId: domainConfig.funding?.nearIntents?.spotUsdcTokenId,
        allowedBuilder: domainConfig.builderAddress,
        maxBuilderFeeBps: domainConfig.maxBuilderFeeBps,
        credential: opts.credential,
        ...(opts.platformCredential !== undefined ? { platformCredential: opts.platformCredential } : {})
      }),
    signBurnerEvmOp: (vault, accountPublicKey, burnerIndex, request, opts) =>
      vault.signPredictionsBurnerEvmOp(accountPublicKey, burnerIndex, request, opts)
  }
};

async function resolveHyperCoreBackendPolicy(domain: HyperCoreDomainKey) {
  const spec = HYPERCORE_DOMAINS[domain];
  await initBridgeConfig();
  const initialSnapshot = getBridgeConfigSnapshot();
  if (!spec.selectConfig(initialSnapshot)) {
    throw new PublicError(spec.notConfiguredError);
  }
  const eligibility = await spec.ensureEligibility();
  const snapshot = getBridgeConfigSnapshot();
  const domainConfig = spec.selectConfig(snapshot);
  if (!domainConfig) {
    throw new PublicError(spec.notConfiguredError);
  }
  const platform = detectPerpsPlatform();
  const tradeAllowed =
    snapshot.config?.features[spec.featureKey] === true &&
    domainConfig.platforms[platform] === true &&
    eligibility.allowed === true;
  const network: HyperliquidNetwork = domainConfig.isTestnet ? 'testnet' : 'mainnet';
  return {
    spec,
    snapshot,
    domainConfig,
    closeOnly: !tradeAllowed,
    network
  };
}

async function resolvePerpsWithdrawTarget(
  snapshot: BridgeConfigSnapshot,
  accountPublicKey: string,
  arbitrumChainId: number
): Promise<PerpsBurnerEvmWithdrawTarget | undefined> {
  const cfg = snapshot.config;
  if (!cfg) return undefined;
  const midenDomain = cfg['bridge-providers'].usdcx.midenDomain;
  if (typeof midenDomain !== 'number') return undefined;
  const arbEntry = Object.values(cfg.supportedEvmChains).find(c => c.chainId === arbitrumChainId);
  const deposit = arbEntry?.bridges.usdcx?.deposit;
  if (deposit?.route !== 'executor') return undefined;
  const execUsdcx = cfg.supportedEvmChains[deposit.executorChain]?.bridges.usdcx;
  const executorCfg = execUsdcx?.executor;
  if (!executorCfg) return undefined;
  const xReserve = execUsdcx.deposit?.route === 'xreserve' ? execUsdcx.deposit.xReserve : undefined;
  const usdc = execUsdcx.tokens.USDC?.contractAddress;
  if (!xReserve || !usdc) return undefined;
  let expectedMidenRecipient: Hex;
  if (/^0x[0-9a-fA-F]{30}$/.test(accountPublicKey)) {
    expectedMidenRecipient = midenAccountHexToXReserveRecipient(accountPublicKey);
  } else {
    await ensureSdkWasmReady();
    expectedMidenRecipient = usdcxRemoteRecipientFor(accountPublicKey);
  }
  return {
    executorDomain: execUsdcx.domain,
    midenDomain,
    executor: executorCfg.address,
    handler: executorCfg.handler,
    xReserve,
    usdc,
    expectedMidenRecipient
  };
}

function withPerpsVault<T>(fn: (vault: Vault) => Promise<T>): Promise<T> {
  return withUnlocked(async ({ vault }) => {
    await assertWalletStorageAvailable();
    try {
      return await fn(vault);
    } finally {
      const updated = vault.consumePerpsAccountsUpdate?.();
      if (updated && store.getState().vault === vault) {
        if (typeof vault.fetchAccounts === 'function' && typeof vault.getCurrentAccount === 'function') {
          try {
            await getAccountsWriteQueue().add(async () => {
              if (store.getState().vault !== vault) return;
              const [accounts, currentAccount] = await Promise.all([vault.fetchAccounts(), vault.getCurrentAccount()]);
              if (store.getState().vault === vault) {
                accountsUpdated({ accounts, currentAccount });
              }
            });
          } catch (error) {
            console.warn('[withPerpsVault] Failed to refresh accounts after backfill:', error);
          }
        } else {
          accountsUpdated(updated);
        }
      }
    }
  });
}

async function hyperCoreCreateBurner(
  domain: HyperCoreDomainKey,
  accountPublicKey: string,
  alias?: string
): Promise<PerpsBurnerMetadata> {
  const policy = await resolveHyperCoreBackendPolicy(domain);
  if (policy.closeOnly) {
    throw new PublicError(policy.spec.closeOnlyError);
  }
  return withPerpsVault(vault => policy.spec.createBurner(vault, accountPublicKey, alias));
}

async function hyperCoreEnsureAgent(
  domain: HyperCoreDomainKey,
  accountPublicKey: string,
  burnerIndex: number,
  opts?: { forceRotate?: boolean }
): Promise<PerpsEnsureAgentResult> {
  const policy = await resolveHyperCoreBackendPolicy(domain);
  return withPerpsVault(vault => policy.spec.ensureAgent(vault, accountPublicKey, burnerIndex, policy.network, opts));
}

async function hyperCoreMarkAgentApproved(
  domain: HyperCoreDomainKey,
  accountPublicKey: string,
  burnerIndex: number,
  agentAddress: Address
): Promise<void> {
  const policy = await resolveHyperCoreBackendPolicy(domain);
  return withPerpsVault(vault =>
    policy.spec.markAgentApproved(vault, accountPublicKey, burnerIndex, policy.network, agentAddress)
  );
}

async function hyperCoreSignL1Action(
  domain: HyperCoreDomainKey,
  accountPublicKey: string,
  burnerIndex: number,
  action: unknown,
  opts?: { vaultAddress?: Address; expiresAfter?: number }
): Promise<PerpsSignL1ActionResult> {
  const policy = await resolveHyperCoreBackendPolicy(domain);
  return withPerpsVault(vault =>
    policy.spec.signL1Action(
      vault,
      accountPublicKey,
      burnerIndex,
      policy.network,
      action,
      {
        closeOnly: policy.closeOnly,
        vaultAddress: opts?.vaultAddress,
        expiresAfter: opts?.expiresAfter
      },
      policy.domainConfig
    )
  );
}

async function hyperCoreSignUserAction(
  domain: HyperCoreDomainKey,
  accountPublicKey: string,
  burnerIndex: number,
  action: HyperliquidUserActionPayload,
  opts?: { credential?: string; platformCredential?: PlatformAuthCredential; authPurpose?: AuthPurpose }
): Promise<PerpsSignUserActionResult> {
  const policy = await resolveHyperCoreBackendPolicy(domain);
  return withPerpsVault(vault =>
    policy.spec.signUserAction(
      vault,
      accountPublicKey,
      burnerIndex,
      policy.network,
      action,
      {
        closeOnly: policy.closeOnly,
        credential: opts?.credential,
        ...(opts?.platformCredential !== undefined ? { platformCredential: opts.platformCredential } : {}),
        authPurpose: opts?.authPurpose
      },
      policy.domainConfig
    )
  );
}

async function hyperCoreSignBurnerEvmOp(
  domain: HyperCoreDomainKey,
  accountPublicKey: string,
  burnerIndex: number,
  request: RelaySignRequest
): Promise<RelaySignResult> {
  const policy = await resolveHyperCoreBackendPolicy(domain);
  const cctpConfig = policy.domainConfig.funding?.cctp;
  const relayConfig = policy.spec.selectRelayConfig(policy.snapshot);
  if (!cctpConfig || !relayConfig) {
    throw new PublicError(policy.spec.cctpNotConfiguredError);
  }
  const withdrawTarget =
    isRecord(request) && request.op === 'batch'
      ? await resolvePerpsWithdrawTarget(policy.snapshot, accountPublicKey, cctpConfig.chainId)
      : undefined;
  return withPerpsVault(vault =>
    policy.spec.signBurnerEvmOp(vault, accountPublicKey, burnerIndex, request, {
      cctpConfig,
      relayConfig,
      closeOnly: policy.closeOnly,
      withdrawTarget
    })
  );
}

export function perpsListBurners(accountPublicKey: string): Promise<PerpsBurnerMetadata[]> {
  return withPerpsVault(vault => HYPERCORE_DOMAINS.perps.listBurners(vault, accountPublicKey));
}

export function perpsCreateBurner(accountPublicKey: string, alias?: string): Promise<PerpsBurnerMetadata> {
  return hyperCoreCreateBurner('perps', accountPublicKey, alias);
}

export function perpsRenameBurner(
  accountPublicKey: string,
  burnerIndex: number,
  alias: string
): Promise<PerpsBurnerMetadata[]> {
  return withPerpsVault(vault => HYPERCORE_DOMAINS.perps.renameBurner(vault, accountPublicKey, burnerIndex, alias));
}

export function perpsRestoreBurners(
  accountPublicKey: string,
  discovered: PerpsDiscoveredBurnerInput[]
): Promise<PerpsBurnerMetadata[]> {
  return withPerpsVault(vault => HYPERCORE_DOMAINS.perps.restoreBurners(vault, accountPublicKey, discovered));
}

export function perpsPreviewBurnerAddresses(
  accountPublicKey: string,
  startIndex: number,
  count: number
): Promise<Array<{ index: number; address: Address }>> {
  return withPerpsVault(vault =>
    HYPERCORE_DOMAINS.perps.previewBurnerAddresses(vault, accountPublicKey, startIndex, count)
  );
}

export function perpsEnsureAgent(
  accountPublicKey: string,
  burnerIndex: number,
  opts?: { forceRotate?: boolean }
): Promise<PerpsEnsureAgentResult> {
  return hyperCoreEnsureAgent('perps', accountPublicKey, burnerIndex, opts);
}

export function perpsMarkAgentApproved(
  accountPublicKey: string,
  burnerIndex: number,
  agentAddress: Address
): Promise<void> {
  return hyperCoreMarkAgentApproved('perps', accountPublicKey, burnerIndex, agentAddress);
}

export function perpsSignL1Action(
  accountPublicKey: string,
  burnerIndex: number,
  action: unknown,
  opts?: { vaultAddress?: Address; expiresAfter?: number }
): Promise<PerpsSignL1ActionResult> {
  return hyperCoreSignL1Action('perps', accountPublicKey, burnerIndex, action, opts);
}

export function perpsSignUserAction(
  accountPublicKey: string,
  burnerIndex: number,
  action: HyperliquidUserActionPayload,
  opts?: { credential?: string; platformCredential?: PlatformAuthCredential; authPurpose?: AuthPurpose }
): Promise<PerpsSignUserActionResult> {
  return hyperCoreSignUserAction('perps', accountPublicKey, burnerIndex, action, opts);
}

export function perpsSignBurnerEvmOp(
  accountPublicKey: string,
  burnerIndex: number,
  request: RelaySignRequest
): Promise<RelaySignResult> {
  return hyperCoreSignBurnerEvmOp('perps', accountPublicKey, burnerIndex, request);
}

export function predictionsListBurners(accountPublicKey: string): Promise<PredictionsBurnerMetadata[]> {
  return withPerpsVault(vault => HYPERCORE_DOMAINS.predictions.listBurners(vault, accountPublicKey));
}

export function predictionsCreateBurner(accountPublicKey: string, alias?: string): Promise<PredictionsBurnerMetadata> {
  return hyperCoreCreateBurner('predictions', accountPublicKey, alias);
}

export function predictionsRenameBurner(
  accountPublicKey: string,
  burnerIndex: number,
  alias: string
): Promise<PredictionsBurnerMetadata[]> {
  return withPerpsVault(vault =>
    HYPERCORE_DOMAINS.predictions.renameBurner(vault, accountPublicKey, burnerIndex, alias)
  );
}

export function predictionsRestoreBurners(
  accountPublicKey: string,
  discovered: PredictionsDiscoveredBurnerInput[]
): Promise<PredictionsBurnerMetadata[]> {
  return withPerpsVault(vault => HYPERCORE_DOMAINS.predictions.restoreBurners(vault, accountPublicKey, discovered));
}

export function predictionsPreviewBurnerAddresses(
  accountPublicKey: string,
  startIndex: number,
  count: number
): Promise<Array<{ index: number; address: Address }>> {
  return withPerpsVault(vault =>
    HYPERCORE_DOMAINS.predictions.previewBurnerAddresses(vault, accountPublicKey, startIndex, count)
  );
}

export function predictionsEnsureAgent(
  accountPublicKey: string,
  burnerIndex: number,
  opts?: { forceRotate?: boolean }
): Promise<PredictionsEnsureAgentResult> {
  return hyperCoreEnsureAgent('predictions', accountPublicKey, burnerIndex, opts);
}

export function predictionsMarkAgentApproved(
  accountPublicKey: string,
  burnerIndex: number,
  agentAddress: Address
): Promise<void> {
  return hyperCoreMarkAgentApproved('predictions', accountPublicKey, burnerIndex, agentAddress);
}

export function predictionsSignL1Action(
  accountPublicKey: string,
  burnerIndex: number,
  action: unknown,
  opts?: { vaultAddress?: Address; expiresAfter?: number }
): Promise<PredictionsSignL1ActionResult> {
  return hyperCoreSignL1Action('predictions', accountPublicKey, burnerIndex, action, opts);
}

export function predictionsSignUserAction(
  accountPublicKey: string,
  burnerIndex: number,
  action: HyperliquidUserActionPayload,
  opts?: { credential?: string; platformCredential?: PlatformAuthCredential }
): Promise<PredictionsSignUserActionResult> {
  return hyperCoreSignUserAction('predictions', accountPublicKey, burnerIndex, action, opts);
}

export function predictionsSignBurnerEvmOp(
  accountPublicKey: string,
  burnerIndex: number,
  request: RelaySignRequest
): Promise<RelaySignResult> {
  return hyperCoreSignBurnerEvmOp('predictions', accountPublicKey, burnerIndex, request);
}

function assertBurnerShieldEnabled(): void {
  if (!isBurnerShieldEnabled()) {
    throw new PublicError('Burner Shield is disabled');
  }
}

export function shieldGetOrCreateBurner(
  accountPublicKey: string,
  origin: string,
  chainId: number,
  mode?: IShieldBurner['mode']
): Promise<IShieldBurner> {
  assertBurnerShieldEnabled();
  return withPerpsVault(vault => vault.getOrCreateShieldBurner(accountPublicKey, origin, chainId, mode));
}

export function shieldRotateBurner(accountPublicKey: string, origin: string, chainId: number): Promise<IShieldBurner> {
  assertBurnerShieldEnabled();
  return withPerpsVault(vault => vault.rotateShieldBurner(accountPublicKey, origin, chainId));
}

export function shieldRetireBurner(accountPublicKey: string, origin: string): Promise<IShieldBurner> {
  assertBurnerShieldEnabled();
  return withPerpsVault(vault => vault.retireShieldBurner(accountPublicKey, origin));
}

export function shieldListBurners(accountPublicKey: string, includeRetired?: boolean): Promise<IShieldBurner[]> {
  assertBurnerShieldEnabled();
  return withPerpsVault(vault => vault.listShieldBurners(accountPublicKey, includeRetired));
}

export function shieldUpdateBurner(
  accountPublicKey: string,
  origin: string,
  patch: ShieldBurnerPatch
): Promise<IShieldBurner> {
  assertBurnerShieldEnabled();
  return withPerpsVault(vault => vault.updateShieldBurner(accountPublicKey, origin, patch));
}

export function shieldPreviewAddresses(
  accountPublicKey: string,
  startSiteIndex: number,
  siteCount: number,
  epochsPerSite: number,
  startEpoch?: number
): Promise<Array<{ siteIndex: number; epoch: number; address: Address }>> {
  assertBurnerShieldEnabled();
  return withPerpsVault(vault =>
    vault.previewShieldAddresses(accountPublicKey, startSiteIndex, siteCount, epochsPerSite, startEpoch)
  );
}

export async function shieldSignEvmOp(
  accountPublicKey: string,
  origin: string,
  chainId: number,
  request: RelaySignRequest,
  expected?: { expectedEpoch?: number; expectedAddress?: Address }
): Promise<RelaySignResult> {
  await initBridgeConfig();
  assertBurnerShieldEnabled();
  const chain = getRelayChain(chainId);
  if (!chain) throw new PublicError('The relay does not serve this chain');
  return withPerpsVault(vault => vault.signShieldEvmOp(accountPublicKey, origin, chain, request, expected));
}

export async function shieldSignSlotEvmOp(
  accountPublicKey: string,
  siteIndex: number,
  epoch: number,
  chainId: number,
  request: RelaySignRequest
): Promise<RelaySignResult> {
  await initBridgeConfig();
  assertBurnerShieldEnabled();
  const chain = getRelayChain(chainId);
  if (!chain) throw new PublicError('The relay does not serve this chain');
  return withPerpsVault(vault => vault.signShieldSlotEvmOp(accountPublicKey, siteIndex, epoch, chain, request));
}

export function shieldSignPersonalMessage(
  accountPublicKey: string,
  origin: string,
  message: string,
  expected?: { expectedEpoch?: number; expectedAddress?: Address }
): Promise<ShieldSignedMessageResult> {
  assertBurnerShieldEnabled();
  return withPerpsVault(vault => vault.signShieldPersonalMessage(accountPublicKey, origin, message, expected));
}

export function shieldSignTypedData(
  accountPublicKey: string,
  origin: string,
  chainId: number,
  typedData: unknown,
  expected?: { expectedEpoch?: number; expectedAddress?: Address }
): Promise<ShieldSignedMessageResult> {
  assertBurnerShieldEnabled();
  return withPerpsVault(vault => vault.signShieldTypedData(accountPublicKey, origin, chainId, typedData, expected));
}

export function shieldGetTransitRingStatus(accountPublicKey: string): Promise<ShieldTransitRingStatus> {
  assertBurnerShieldEnabled();
  return withUnlocked(({ vault }) => vault.getShieldTransitRingStatus(accountPublicKey, isInviteOnlyNetwork()));
}

export function shieldEnsureTransitRing(accountPublicKey: string): Promise<ShieldTransitRingStatus> {
  assertBurnerShieldEnabled();
  return withUnlocked(async ({ vault }) => {
    await ensureSdkWasmReady();
    return vault.ensureShieldTransitRing(accountPublicKey, isInviteOnlyNetwork());
  });
}

export function persistNewHotKey(newHotPubKey: string, newHotCiphertext: string) {
  return withUnlocked(async ({ vault }) => {
    await vault.persistNewHotKey(newHotPubKey, newHotCiphertext);
  });
}

// The guardian per-account writers below all read the accounts list and write it
// back, so they join the same queue as create/import/rename and the recovery's
// terminal flag write. They are the ones most likely to collide with it in
// practice: `resolveGuardianDrift` fires them on unlock, which is exactly when
// the recovery is running.
//
// Queued HERE rather than inside the Vault methods, for the reason
// `Vault.updateGuardianBinding` documents: callers that already hold this queue
// reach those methods directly, so queueing inside them would deadlock.

export function setGuardianEndpoint(accountPublicKey: string, guardianEndpoint: string) {
  return withUnlocked(({ vault }) =>
    getAccountsWriteQueue().add(async () => {
      const updated = await vault.setGuardianEndpoint(accountPublicKey, guardianEndpoint);
      // Push the updated WalletAccount[] into the Effector store so the frontStore
      // mapping fires StateUpdated. Without this the popup's Zustand snapshot keeps
      // the old endpoint, so the Guardian Settings display stays stale and the next
      // guardian sync rebuilds a service against the old operator.
      accountsUpdated(updated);
    })
  );
}

/**
 * Point an account back at its previous operator after the node DISCARDED the
 * rotation that moved it. The guards live in `guardian-drift.ts` next to the
 * other write that verifies an endpoint against the chain before binding it;
 * this wrapper only supplies the queued vault adapter and broadcasts the result.
 *
 * Deliberately NOT `setGuardianEndpoint`, which is `force` - for the
 * authoritative writers that must never lose. This is the opposite kind of
 * write: its evidence is up to half an hour old and everything it touches may
 * have moved since.
 *
 * Broadcast only on `'reverted'`, like `checkGuardianDrift`: the other two
 * outcomes wrote nothing, and this runs off a 3 s loop.
 */
export function revertGuardianEndpointAfterDiscard(
  accountPublicKey: string,
  discardedEndpoint: string,
  revertTo: string
) {
  return withUnlocked(async ({ vault }) => {
    const outcome = await revertDiscardedGuardianEndpoint(
      queuedDriftVaultAdapter(vault),
      accountPublicKey,
      discardedEndpoint,
      revertTo
    );
    if (outcome === 'reverted') {
      accountsUpdated({ accounts: await vault.fetchAccounts(), currentAccount: await vault.getCurrentAccount() });
    }
    return outcome;
  });
}

export function setGuardianOperatorCommitment(accountPublicKey: string, guardianOperatorCommitment: string) {
  return withUnlocked(({ vault }) =>
    getAccountsWriteQueue().add(async () => {
      const updated = await vault.setGuardianOperatorCommitment(accountPublicKey, guardianOperatorCommitment);
      accountsUpdated(updated);
    })
  );
}

export function setGuardianSyncStatus(accountPublicKey: string, guardianSyncStatus: GuardianSyncStatus) {
  return withUnlocked(({ vault }) =>
    getAccountsWriteQueue().add(async () => {
      const updated = await vault.setGuardianSyncStatus(accountPublicKey, guardianSyncStatus);
      accountsUpdated(updated);
    })
  );
}

/**
 * Persist the verdict that another device rotated the account's hot key. On
 * the accounts write queue like every other read-modify-write of the list;
 * broadcast only when the vault wrote it, so a refused (stale) verdict moves
 * nothing on screen.
 */
export function markHotKeyRotatedOut(accountPublicKey: string, hotPublicKey: string, onChainHotCommitment: string) {
  return withUnlocked(({ vault }) =>
    getAccountsWriteQueue().add(async () => {
      const { written, ...updated } = await vault.markHotKeyRotatedOut(
        accountPublicKey,
        hotPublicKey,
        onChainHotCommitment
      );
      if (written) accountsUpdated(updated);
    })
  );
}

/** Drop the rotated-out hot key and flag the account for a rotation to this device. */
export function retireRotatedOutHotKey(accountPublicKey: string, expectedHotPubKey: string) {
  return withUnlocked(({ vault }) =>
    getAccountsWriteQueue().add(async () => {
      const updated = await vault.retireRotatedOutHotKey(accountPublicKey, expectedHotPubKey);
      accountsUpdated(updated);
    })
  );
}

/**
 * Frontend-triggered kickoff for the detached Guardian pending-note recovery.
 * Fired by GuardianRecoveryProvider for every flagged account; returns false
 * (so the provider retries) while the account is still ineligible or busy.
 * `maybeStartGuardianRecovery` holds the rules.
 */
export function startGuardianRecovery(accountPublicKey: string) {
  return withUnlocked(async ({ vault }) => {
    const accounts = await vault.fetchAccounts();
    const account = accounts.find(acc => acc.publicKey === accountPublicKey);
    if (!account) return false;
    // No vault handed over: the run outlives this call by minutes and resolves
    // the live vault at each point of use instead of capturing this one.
    return maybeStartGuardianRecovery(account);
  });
}

/**
 * The drift resolvers' vault adapter, with each accounts-list write on the
 * single-writer queue. Only the individual writes are queued, not the whole
 * resolution: it makes guardian HTTP calls between them, and holding the queue
 * across those would stall an unrelated account create for as long as the
 * operator takes to answer.
 */
function queuedDriftVaultAdapter(vault: Vault) {
  return {
    getAccount: async (pk: string) => (await vault.fetchAccounts()).find(acc => acc.publicKey === pk),
    updateGuardianBinding: (pk: string, expectedEpoch: number, patch: GuardianBindingPatch) =>
      getAccountsWriteQueue().add(() => vault.updateGuardianBinding(pk, expectedEpoch, patch)),
    setGuardianSyncStatus: (pk: string, status: GuardianSyncStatus) =>
      getAccountsWriteQueue().add(() => vault.setGuardianSyncStatus(pk, status)),
    setGuardianSyncStatusIf: (pk: string, status: GuardianSyncStatus, holds: (account?: WalletAccount) => boolean) =>
      getAccountsWriteQueue().add(async () => {
        if (!holds((await vault.fetchAccounts()).find(acc => acc.publicKey === pk))) return false;
        await vault.setGuardianSyncStatus(pk, status);
        return true;
      })
  };
}

/**
 * Detect and, where possible, auto-resolve an out-of-band guardian switch for
 * an account. `resolveGuardianDrift` writes through the vault's guardian
 * setters directly (not through the `setGuardian*` actions above), so this
 * wrapper re-reads the current account state afterward and broadcasts it -
 * same reason `setGuardianEndpoint` broadcasts: without it the popup's
 * Zustand snapshot keeps the stale endpoint/commitment/status. Only does so
 * when `resolveGuardianDrift` reports `changed: true` - the periodic
 * guardian-sync loop calls this every 3s per guardian account, and on the
 * common no-op tick (nothing drifted) there's nothing new to broadcast.
 */
export function checkGuardianDrift(accountPublicKey: string) {
  return withUnlocked(async ({ vault }) => {
    const { status, changed } = await resolveGuardianDrift(queuedDriftVaultAdapter(vault), accountPublicKey);
    if (changed) {
      const accounts = await vault.fetchAccounts();
      const currentAccount = await vault.getCurrentAccount();
      accountsUpdated({ accounts, currentAccount });
    }
    return status;
  });
}

/**
 * Persist a user-supplied Guardian URL for an account flagged
 * `needs-user-input`, verifying it against the on-chain guardian commitment
 * first (see `applyVerifiedGuardianEndpoint` in `guardian-drift.ts`). Mirrors
 * `checkGuardianDrift`: the verify+persist logic writes through the vault
 * adapter directly, so this wrapper re-reads the account and broadcasts it
 * only when the endpoint was actually applied.
 */
export function applyUserGuardianEndpoint(accountPublicKey: string, endpoint: string) {
  return withUnlocked(async ({ vault }) => {
    const outcome = await applyVerifiedGuardianEndpoint(queuedDriftVaultAdapter(vault), accountPublicKey, endpoint);
    if (outcome === 'applied') {
      const accounts = await vault.fetchAccounts();
      const currentAccount = await vault.getCurrentAccount();
      accountsUpdated({ accounts, currentAccount });
    }
    return outcome;
  });
}

/**
 * The Activity notice's Retry (#788 follow-up): drain the note dead-letter
 * store back onto the import queue, then kick one import pass so the user sees
 * the outcome now rather than on the transaction loop's next lap. Runs in the
 * realm that owns the pass — the SW switch and the in-process switch both
 * dispatch here, so the two platforms cannot drift. The kick is
 * fire-and-forget: the drain's result is the requeue count, and the pass's own
 * failures already go through the queue's budgets and, if it comes to that,
 * back to the dead-letter store.
 */
export async function retryDeadletteredNotes(): Promise<{ requeued: number }> {
  const result = await drainNoteDeadletter();
  if (result.requeued > 0) {
    void importAllNotes().catch(e => console.warn('[retryDeadletteredNotes] kicked import pass failed', e));
  }
  return result;
}

export function swapHotKey(accountPublicKey: string, newHotPubKey: string, expectedHotPubKey?: string | null) {
  return withUnlocked(({ vault }) =>
    getAccountsWriteQueue().add(async () => {
      const updated = await vault.swapHotKey(accountPublicKey, newHotPubKey, expectedHotPubKey);
      // Push the updated WalletAccount[] into the Effector store so the
      // frontStore mapping fires StateUpdated. Without this, the popup's Zustand
      // `accounts[i].hotPublicKey` stays at the pre-rotation value, the next
      // sync cycle reads the stale pubkey, and `getOrCreateMultisigService`
      // re-binds against the old hot key.
      accountsUpdated(updated);
    })
  );
}

export function importHotKeyPair(accountPublicKey: string, keyPairPayload: string) {
  return withUnlocked(({ vault }) =>
    getAccountsWriteQueue().add(async () => {
      const updated = await vault.importHotKeyPair(accountPublicKey, keyPairPayload);
      accountsUpdated(updated);
    })
  );
}

export function getPublicKeyForCommitment(commitment: string) {
  return withUnlocked(async ({ vault }) => {
    return await vault.getPublicKeyForCommitment(commitment);
  });
}

export function getAuthSecretKey(key: string) {
  return withUnlocked(async ({ vault }) => {
    return await vault.getAuthSecretKey(key);
  });
}

export { confirmationNotFound } from './dapp';

export function getAllDAppSessions() {
  return getAllDApps();
}

export function removeDAppSession(origin: string) {
  return withUnlocked(async () => {
    const currentAccountPublicKey = await Vault.getCurrentAccountPublicKey();
    return removeDApp(origin, currentAccountPublicKey!);
  });
}

/**
 * Top-level dApp request dispatcher.
 *
 * PR-4 chunk 8: accepts an optional `sessionId` parameter so multi-
 * instance callers can route confirmation prompts to a specific dApp
 * session. The id flows through to handlers in `dapp.ts` that key
 * `dappConfirmationStore` requests by it. Single-session callers
 * (extension popup, faucet-webview, native-notifications) omit the
 * argument and the legacy "default" slot is used.
 *
 * Enforces the Settings → "DApps Interaction" kill switch HERE, at the single
 * point every transport funnels through, rather than at each entry point. The
 * `MidenMessageType.PageRequest` arms in `back/main.ts` and
 * `intercom/in-process-request-handler.ts` keep their own check because they
 * additionally gate the PING availability probe (which never reaches this
 * function); the mobile in-app browser and the desktop Tauri dApp window do NOT
 * go through PageRequest at all — `handleWebViewMessage` calls this directly —
 * so before this gate existed the toggle was inert on three of the four shipped
 * platforms. Throwing (rather than returning void) surfaces to the dApp as a
 * rejected request instead of a silent `null`.
 *
 * `startBy` (epoch ms) refuses a queued request whose turn comes later with
 * `DAppQueueDeadlineError`, before it asks the user. The queue runs every
 * origin's requests one at a time, so a Bread Connect request can wait behind
 * other prompts until its app has stopped waiting for the answer.
 */
export async function processDApp(
  origin: string,
  req: MidenDAppRequest,
  sessionId?: string,
  startBy?: number
): Promise<MidenDAppResponse | void> {
  dappDebug('[processDApp] Called with origin:', origin, 'sessionId:', sessionId, 'req type:', req?.type);
  if (!(await isDAppEnabled())) {
    throw new Error(MidenDAppErrorType.NotGranted);
  }
  // This dumps the full request payload (addresses, amounts, note ids,
  // transaction payload). Gated behind DEBUG_DAPP_BRIDGE so release
  // builds don't leak transaction data to os_log / logcat. A login
  // signature's word is left out even then.
  const dumped = req?.type === MidenDAppMessageType.LoginSignRequest ? { ...req, payload: '[redacted]' } : req;
  dappDebug('[processDApp] Full request:', JSON.stringify(dumped));
  const queued = <T>(handle: () => Promise<T>) =>
    withInited(() =>
      getDappQueue().add(() => {
        if (startBy !== undefined && Date.now() > startBy) {
          throw new DAppQueueDeadlineError('The request waited in the dApp queue past its deadline');
        }
        return handle();
      })
    );
  switch (req?.type) {
    case MidenDAppMessageType.GetCurrentPermissionRequest:
      return withInited(() => getCurrentPermission(origin));

    case MidenDAppMessageType.PermissionRequest:
      return queued(() => requestPermission(origin, req, sessionId));

    case MidenDAppMessageType.DisconnectRequest:
      return queued(() => requestDisconnect(origin, req));

    case MidenDAppMessageType.TransactionRequest:
      return queued(() => requestTransaction(origin, req, sessionId));

    case MidenDAppMessageType.SendTransactionRequest:
      return queued(() => requestSendTransaction(origin, req, sessionId));

    case MidenDAppMessageType.ConsumeRequest:
      return queued(() => requestConsumeTransaction(origin, req, sessionId));

    case MidenDAppMessageType.PrivateNotesRequest:
      return queued(() => requestPrivateNotes(origin, req, sessionId));

    case MidenDAppMessageType.SignRequest:
      return queued(() => requestSign(origin, req, sessionId));

    case MidenDAppMessageType.LoginSignRequest:
      return queued(() => requestLoginSign(origin, req, sessionId));

    case MidenDAppMessageType.GuardianAuthRequest:
      return queued(() => requestGuardianAuth(origin, req, sessionId));

    case MidenDAppMessageType.MultisigProposalApprovalRequest:
      return queued(() => requestMultisigProposalApproval(origin, req, sessionId));

    case MidenDAppMessageType.AssetsRequest:
      return queued(() => requestAssets(origin, req, sessionId));

    case MidenDAppMessageType.GuardianInfoRequest:
      return queued(() => requestGuardianInfo(origin, req));

    case MidenDAppMessageType.LoginKeyRequest:
      return queued(() => requestLoginKey(origin, req));

    case MidenDAppMessageType.ImportPrivateNoteRequest:
      return queued(() => requestImportPrivateNote(origin, req, sessionId));

    case MidenDAppMessageType.ConsumableNotesRequest:
      return queued(() => requestConsumableNotes(origin, req, sessionId));

    case MidenDAppMessageType.WaitForTransactionRequest:
      // Off the dApp queue, which runs one request at a time: a wait lasts up to five minutes. Under `withInited` only,
      // so a dApp's wait on its own transaction survives an auto-lock (#1416).
      return withInited(() => waitForTransaction(origin, req));
  }
}

export async function handleReportTelemetryEvent(
  req: ReportTelemetryEventRequest
): Promise<ReportTelemetryEventResponse> {
  // Defence in depth, and only that — `isNameableEvent` inside `sendEvent` is the
  // control that actually holds. It refuses every case this would: a missing phase
  // composes `open_undefined`, which has no phase suffix and fails the pattern.
  // Kept because this is the boundary where an untyped message arrives (the
  // offscreen document forwards over `chrome.runtime.sendMessage`, which is
  // `unknown` at the wire) and refusing at the boundary costs one array lookup.
  // Do not read it as the reason a malformed name cannot egress; that is the sink.
  if (VALID_PHASES.includes((req.event as { phase?: string } | null)?.phase as string)) {
    await sendEvent(req.event, resolveTelemetryContext());
  }
  return { type: WalletMessageType.ReportTelemetryEventResponse };
}

/** Dry-run a USDCx burn and answer how much of the native asset its cost needs. Signs and submits nothing. */
export function estimateUsdcxBurnFee(req: EstimateUsdcxBurnFeeRequest): Promise<EstimateUsdcxBurnFeeResponse> {
  return withInited(async (): Promise<EstimateUsdcxBurnFeeResponse> => {
    const estimate = await estimateUsdcxBurnFeeReserve(req.accountPublicKey, req.destinationChainId);
    const type = WalletMessageType.EstimateUsdcxBurnFeeResponse;
    const failure = burnFeeFailureOf(estimate);
    return estimate.outcome === 'measured'
      ? {
          type,
          outcome: 'measured',
          feeReserve: estimate.reserve.toString(),
          faucetId: estimate.faucetId,
          scope: estimate.scope
        }
      : estimate.outcome === 'failed' && failure
        ? { type, outcome: 'failed', failure }
        : { type, outcome: estimate.outcome };
  });
}

const VALID_PHASES: readonly string[] = ['started', 'ended', 'settled', 'visit', 'discovery', 'step'];

// async function createCustomNetworksSnapshot(settings: WalletSettings) {
//   try {
//     if (settings.customNetworks) {
//       await browser.storage.local.set({
//         custom_networks_snapshot: settings.customNetworks
//       });
//     }
//   } catch {}
// }

/**
 * Removes the recovery phrase from this device. With a `password` the vault is unlocked again first, which is the
 * Settings flow's re-authentication. Without one the unlocked session's vault does the removal: the prompt after
 * a recovery runs minutes after the user typed the phrase and the passcode, so it asks for neither again, and a
 * wallet behind a passcode (no hardware protector) has no credential-free unlock to fall back to.
 */
export function removeSeedPhrase(password?: string) {
  return withUnlocked(({ vault: unlockedVault }) =>
    getAccountsWriteQueue().add(async () => {
      try {
        const vault = password ? await Vault.setup(password) : unlockedVault;
        await navigator.locks.request('generate-transactions-loop', { ifAvailable: true }, async lock => {
          if (!lock) throw new PublicError(getMessage('seedRemovalBusy'));
          try {
            await vault.removeSeedPhrase(() => seedPhraseStatusUpdated('removing'));
          } finally {
            seedPhraseStatusUpdated(await vault.fetchSeedPhraseStatus());
          }
        });
      } finally {
        syncRealmInsertKeySink();
      }
    })
  );
}

/**
 * Run the encrypted-backup refresh of one event (lib/backup/refresh.ts). Never
 * throws: the outcome says what happened, and a no-op off mainnet or while locked.
 */
export async function refreshBackup(
  reason: BackupRefreshReason,
  badgeWitnesses?: Partial<Record<BadgeId, BadgeWitness>>
): Promise<BackupRefreshOutcome> {
  if (reason === 'badges-changed' && hasAnyBadgeWitness(badgeWitnesses)) {
    const sanitized = readBadgeSyncPrivateRecord({ v: 1, witnesses: badgeWitnesses, credentials: {} }).witnesses;
    if (hasAnyBadgeWitness(sanitized)) {
      const initial = store.getState();
      if (!isUnlocked(initial)) return 'locked';
      const { vault } = initial;
      const badgeSyncToken = captureBadgeSyncToken();
      const witnessSave = await inStorageTurn<'saved' | 'locked' | 'failed'>(BADGE_STORAGE_KEY, async () => {
        const current = store.getState();
        if (!isUnlocked(current) || current.vault !== vault || backupStorageEpoch() !== badgeSyncToken.storageEpoch) {
          return 'locked';
        }
        try {
          await vault.mergeBadgeSyncPrivateRecord({ witnesses: sanitized });
          return 'saved';
        } catch (error) {
          console.warn('[backup] failed to save private badge witnesses', error);
          return 'failed';
        }
      });
      if (witnessSave !== 'saved') return witnessSave;
      const after = store.getState();
      if (!isUnlocked(after) || after.vault !== vault || backupStorageEpoch() !== badgeSyncToken.storageEpoch) {
        return 'locked';
      }
      return runBackupRefresh(reason, badgeSyncToken);
    }
  }
  return runBackupRefresh(reason);
}

/** Delete the encrypted-backup profile on the server, then the local backup records. */
export function deleteBackup(): Promise<BackupRefreshOutcome> {
  return deleteBackupProfile();
}

export function provideRecoverySeed(transactionId: string, mnemonic: string, action: GuardianRecoveryAction) {
  return withUnlocked(({ vault }) => vault.provideRecoverySeed(transactionId, mnemonic, action));
}

export function getGuardianSignatureSchemeStatus(accountPublicKey: string) {
  return withUnlocked(async ({ vault }) => {
    const { readSignatureSwitchStatus } = await import('../transaction/signature-switch');
    const account = (await vault.fetchAccounts()).find(acc => sameWalletAccountId(acc.publicKey, accountPublicKey));
    return readSignatureSwitchStatus(account);
  });
}

export function switchGuardianSignatureScheme(accountPublicKey: string, reviewToken: string) {
  return withUnlocked(async ({ vault }) => {
    const { queueSignatureSwitch } = await import('../transaction/signature-switch');
    const account = (await vault.fetchAccounts()).find(acc => sameWalletAccountId(acc.publicKey, accountPublicKey));
    return queueSignatureSwitch(account, reviewToken);
  });
}

export function prepareRecoveryTransaction(transactionId: string) {
  return withUnlocked(({ vault }) => vault.prepareRecoveryTransaction(transactionId));
}

export function releaseRecoveryAuthorization(transactionId: string) {
  return clearRecoveryAuthorization(transactionId);
}

const ALERTS_LOGIN_CHALLENGE_RE = /^miden-alerts:login:[A-Za-z0-9_-]{16,64}:(?:02|03)[0-9a-f]{64}$/;

export function getAlertsPublicKey(): Promise<string | null> {
  return withUnlocked(({ vault }) => vault.alertsPublicKey());
}

export function signAlertsLogin(message: string): Promise<string | null> {
  if (typeof message !== 'string' || !ALERTS_LOGIN_CHALLENGE_RE.test(message)) {
    throw new PublicError('Invalid alerts login challenge');
  }
  return withUnlocked(async ({ vault }) => {
    const pub = await vault.alertsPublicKey();
    const embeddedPub = message.split(':')[3];
    if (!pub || embeddedPub !== pub) {
      throw new PublicError('Alerts login challenge public key mismatch');
    }
    return vault.signWithAlertsKey(message);
  });
}

export function getAlertsE2eePublicKey(): Promise<string | null> {
  return withUnlocked(({ vault }) => vault.alertsE2eePublicKey());
}

export function decryptAlertEnvelope(
  envelopeB64Url: string,
  context: { profileId: string; deviceId: string; eventId: string }
): Promise<Record<string, unknown> | null> {
  if (typeof envelopeB64Url !== 'string' || envelopeB64Url.length > 16_384) {
    throw new PublicError('Invalid alert envelope payload');
  }
  return withUnlocked(({ vault }) => vault.decryptAlertEnvelope(envelopeB64Url, context));
}

export function getClaimPacketSecret(packId: string): Promise<ClaimPacketSecretBundle | null> {
  return withUnlocked(({ vault }) => vault.getClaimPacketSecret(packId));
}

export function stageEphemeralClaimSecret(
  txId: string,
  secretBase64: string,
  fallbackCandidates?: ReadonlyArray<{ link: IConsumeClaimPacketLink; secretBase64: string }>
): Promise<void> {
  return withUnlocked(async () => {
    if (!txId || typeof txId !== 'string') {
      throw new PublicError('Invalid ephemeral claim secret token');
    }
    const bytes = b64ToU8(secretBase64);
    if (bytes.length !== 32) {
      bytes.fill(0);
      throw new PublicError('Ephemeral claim secret must be 32 bytes');
    }
    const decodedFallbacks: EphemeralClaimFallbackCandidate[] = [];
    try {
      if (fallbackCandidates) {
        for (const item of fallbackCandidates) {
          const fbBytes = b64ToU8(item.secretBase64);
          if (fbBytes.length !== 32) {
            fbBytes.fill(0);
            throw new PublicError('Ephemeral claim secret must be 32 bytes');
          }
          decodedFallbacks.push({ link: item.link, secretWordBytes32: fbBytes });
        }
      }
      setEphemeralClaimSecret(txId, bytes, undefined, decodedFallbacks);
    } finally {
      bytes.fill(0);
      for (const fb of decodedFallbacks) {
        fb.secretWordBytes32.fill(0);
      }
    }
  });
}

export async function deleteEphemeralClaimSecretByTxId(txId: string): Promise<void> {
  deleteEphemeralClaimSecret(txId);
}

export function buildClaimPacketCreate(
  input: BuildClaimPacketCreateInput,
  options: ClaimPacketCreateOptions = {},
  assertRequesterConnected?: () => void
): Promise<QueuedClaimPacketCreateResult> {
  return withUnlocked(async ({ vault }) => {
    if (options.txId !== undefined && !isUuid(options.txId)) throw new PublicError('Invalid Red Packet transaction ID');
    const requireCurrentVault = () =>
      withUnlocked(({ vault: activeVault }) => {
        if (activeVault !== vault) throw new PublicError('Wallet changed while preparing Red Packet');
        return activeVault;
      });
    const recoverQueued = async (): Promise<QueuedClaimPacketCreateResult | undefined> => {
      if (!options.txId) return;
      const { claimPackets, transactions } = await import('../repo');
      const transaction = await transactions.get(options.txId);
      if (!transaction) return;
      const packId = transaction.type === 'send' ? transaction.extraInputs?.claimPacket?.packId : undefined;
      const packetRecord = packId ? await claimPackets.get(packId) : undefined;
      if (
        !packetRecord?.txId ||
        (packetRecord.txId !== transaction.id && packetRecord.txId !== transaction.transactionId) ||
        packetRecord.role !== 'sent' ||
        packetRecord.network !== input.network ||
        packetRecord.totalAmount !== input.totalAmount ||
        !sameWalletAccountId(packetRecord.faucetId, input.faucetId) ||
        !sameWalletAccountId(packetRecord.senderAccountId, input.accountId)
      ) {
        throw new PublicError('The Red Packet transaction ID is already in use');
      }
      const bundle = await requireCurrentVault().getClaimPacketSecret(packetRecord.packId);
      if (!bundle) throw new PublicError('This packet is already queued. Open Red Packets to check its status.');
      return { txId: options.txId, packetRecord, shareUrls: buildShareUrlsForSecretBundle(bundle) };
    };

    const queued = await recoverQueued();
    if (queued) return queued;
    const { queueBuiltRedPacket } = await import('../claim-links/queue');
    const build = (assertLive?: AssertLive) => midenClientProxy.buildClaimPacketCreateRequest(input, assertLive);
    const built = runsWasmInThisRealm()
      ? await withWasmClientLock(
          hold => build(step => assertWasmHoldCurrent(hold, 'in buildClaimPacketCreate', step)),
          { label: 'claim-packet-create' }
        )
      : await build();
    if (built.secretBundle.packId !== built.packetRecord.packId) {
      throw new PublicError('Red Packet data does not match its saved bundle');
    }
    const authorization = options.spendingLimitAuthorization;
    let saving: Promise<void> | undefined;
    try {
      return await queueBuiltRedPacket(
        input,
        built,
        {
          txId: options.txId,
          delegateTransaction: options.delegateTransaction,
          spendingLimitAuthorization:
            authorization?.kind === 'usd'
              ? { ...authorization, usdAmount: parseSerializedSpendingAmount(authorization.usdAmount) }
              : authorization
        },
        () => {
          assertRequesterConnected?.();
          saving = requireCurrentVault().saveClaimPacketSecret(built.secretBundle);
          return saving.then(() => assertRequesterConnected?.());
        }
      );
    } catch (error) {
      await saving
        ?.then(
          () => vault.discardUnqueuedClaimPacketSecret(built.packetRecord.packId),
          () => {}
        )
        .catch(() => console.warn('[claim-links] Failed to discard an unqueued Red Packet bundle'));
      if (error instanceof Error && error.name === 'ConstraintError') {
        const existing = await recoverQueued();
        if (existing) return existing;
      }
      throw error;
    }
  });
}

export function getClaimPacketSyncHeight(): Promise<number> {
  return withUnlocked(() =>
    runsWasmInThisRealm()
      ? withWasmClientLock(() => midenClientProxy.getSyncHeight(), { label: 'claim-packet-sync-height' })
      : midenClientProxy.getSyncHeight()
  );
}
