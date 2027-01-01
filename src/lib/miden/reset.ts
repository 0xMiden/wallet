import { ALERTS_STORE_STORAGE_KEY } from 'lib/alerts/constants';
import { onBackupStorageCleared } from 'lib/backup/state';
import { BADGE_STORAGE_KEY } from 'lib/badges/types';
import { BORROW_SCAN_KEY } from 'lib/borrow/scan-marks';
import { BREAD_CONNECT_QUEUE_KEY, BREAD_CONNECT_SESSION_KEYS } from 'lib/bread-connect/keys';
import { OPEN_LINK_SESSION_KEYS } from 'lib/dapp-browser/open-link-keys';
import { EXPLORE_CONFIG_FLOOR_KEY } from 'lib/explore-config/floor-key';
import { preparePlatformCredentialWipeInTurn } from 'lib/miden/back/platform-unlock-store';
import { clearEphemeralClaimSecrets } from 'lib/miden/claim-links/ephemeral-secrets';
import {
  discardPendingClaimLinksForWalletReplacement,
  PENDING_CLAIM_TAKEN_KEY
} from 'lib/miden/claim-links/pending-claim';
import { clearStagedIMessagePackets } from 'lib/miden/claim-links/share';
import { inStorageTurn, rereadStorageCache } from 'lib/miden/front/storage';
import { GUARDIAN_HISTORY_GENERATION_KEY, withWalletRecoveryLifetime } from 'lib/miden/guardian/history-storage';
import * as Repo from 'lib/miden/repo';
import { ENDPOINT_OVERRIDE_STORAGE_KEY, forgetDeveloperNetworkChoice } from 'lib/miden-chain/effective-endpoints';
import { primeNativeAssetId, resetNativeAssetCache } from 'lib/miden-chain/native-asset';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { PERPS_PREFS_STORAGE_KEY } from 'lib/perps/config';
import { isDesktop, isExtension, isMobile } from 'lib/platform';
import { DESKTOP_STORAGE_PREFIX, getStorageProvider } from 'lib/platform/storage-adapter';
import { PLATFORM_CREDENTIALS_STORAGE_KEY, PLATFORM_RESET_STORAGE_KEY } from 'lib/platform-auth/types';
import { bridgeConfigDerivedKey } from 'lib/remote-config/derived-snapshot';
import { BRIDGE_CONFIG_FLOOR_KEY, bridgeConfigCacheKey } from 'lib/remote-config/source';
import { REWARDS_ALL_KV_KEYS } from 'lib/rewards/types';
import { AUTO_CONSUME_STORAGE_KEY } from 'lib/settings/constants';
import { storageCleared } from 'lib/storage-cleared';
import { tokenListCacheKey } from 'lib/token-list/cache-key';
import { isRecord } from 'lib/update/guards';

const BRIDGE_CONFIG_DOCUMENT_KEYS: readonly string[] = Object.values(MIDEN_NETWORK_NAME).flatMap(network => [
  bridgeConfigCacheKey(network),
  bridgeConfigDerivedKey(network)
]);

const TOKEN_LIST_CACHE_KEYS: readonly string[] = Object.values(MIDEN_NETWORK_NAME).map(tokenListCacheKey);

// Configuration, not wallet data, so a reset keeps it. The dev-settings endpoint override
// selects the network a wallet is created for and is set BEFORE creation; losing it mints the
// account on one network while the client resolves another. Developer Settings' reset takes it
// with the wipe through `keepEndpointOverride: false` rather than clearing it afterwards. The
// bridge config and Explore catalog floors are the highest document versions each network has
// accepted; losing one would let a reset wallet accept an older, superseded document. Each
// network's accepted bridge config document, its derivation, and its cached verified token list
// are network configuration too, kept across wallet setup/recovery and resets so existing
// sessions do not lose public network data (Developer Settings' reset still drops bridge config
// documents and derivations with the endpoint override so they re-derive against the default node).
export const PRESERVED_STORAGE_KEYS: readonly string[] = [
  ENDPOINT_OVERRIDE_STORAGE_KEY,
  BRIDGE_CONFIG_FLOOR_KEY,
  EXPLORE_CONFIG_FLOOR_KEY,
  PLATFORM_CREDENTIALS_STORAGE_KEY,
  PLATFORM_RESET_STORAGE_KEY,
  ...BRIDGE_CONFIG_DOCUMENT_KEYS,
  ...TOKEN_LIST_CACHE_KEYS
];

// The accounts of a mainnet setup not yet published, never its code or secrets: its presence at init means the
// realm stopped before the setup published, perhaps before the node admitted an account.
export const PENDING_ADMISSION_STORAGE_KEY = 'pending_mainnet_admission';

// A setup spawn's wipe, which runs after the setup wrote its marker: a realm that stops inside the spawn leaves the
// marker for init. Every other wipe removes it.
export const SETUP_WIPE_KEPT_KEYS: readonly string[] = [...PRESERVED_STORAGE_KEYS, PENDING_ADMISSION_STORAGE_KEY];

const E2E_CONSUME_AUTHORIZATION_KEY = 'e2e_mainnet_consume_authorization';
const E2E_CONSUME_REQUIRED_KEY = `${E2E_CONSUME_AUTHORIZATION_KEY}_required`;

// Developer Settings' reset. A derivation was read from the override's node, so it goes with the override, and its
// document with it: the wallet re-derives against the default node, and a stored document that differs from the
// published one at its version can be replaced. The floors stay.
const DEVELOPER_RESET_KEPT_KEYS: readonly string[] = PRESERVED_STORAGE_KEYS.filter(
  key => key !== ENDPOINT_OVERRIDE_STORAGE_KEY && !BRIDGE_CONFIG_DOCUMENT_KEYS.includes(key)
);

// A partial sequential wipe must retire the old recovery generation before other data is removed.
function recoveryGenerationFirst(keys: string[], generationKey = GUARDIAN_HISTORY_GENERATION_KEY): string[] {
  const index = keys.indexOf(generationKey);
  return index > 0 ? [generationKey, ...keys.slice(0, index), ...keys.slice(index + 1)] : keys;
}

async function withAlertsResetFence(
  keep: readonly string[],
  prepareWipe: (kept: readonly string[]) => Promise<() => void | Promise<void>>
) {
  await inStorageTurn(ALERTS_STORE_STORAGE_KEY, async () => {
    const keepsAlerts = keep.includes(ALERTS_STORE_STORAGE_KEY);
    const wipe = await prepareWipe(keepsAlerts ? keep : [...keep, ALERTS_STORE_STORAGE_KEY]);
    if (!keepsAlerts) {
      const storageEpoch = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte =>
        byte.toString(16).padStart(2, '0')
      ).join('');
      // Fence old writers after preflight succeeds, before any Wallet keys are removed.
      await getStorageProvider().set({
        [ALERTS_STORE_STORAGE_KEY]: { version: 1, storageEpoch, pendingMismatchAccount: null }
      });
    }
    await wipe();
  });
}

function inWalletStorageWipeTurn(wipe: () => Promise<void>, clearsPerpsPreferences = true): Promise<void> {
  return inStorageTurn(BADGE_STORAGE_KEY, () =>
    clearsPerpsPreferences ? inStorageTurn(PERPS_PREFS_STORAGE_KEY, wipe) : wipe()
  );
}

// A kept key is never deleted and written back, so a partial wipe cannot lose it. Wait for Badge and Perps
// preference writes to settle before taking the removal snapshot, and hold the turns through cache reconciliation.
async function clearPlatformKeyValueStorage(keep: readonly string[]): Promise<void> {
  await inWalletStorageWipeTurn(async () => {
    try {
      if (isExtension()) await preparePlatformCredentialWipeInTurn();
      if (isMobile() || isDesktop() || isExtension()) {
        await withAlertsResetFence(keep, async kept => {
          if (isMobile()) {
            const { Preferences } = await import('@capacitor/preferences');
            const { keys } = await Preferences.keys();
            const doomed = recoveryGenerationFirst(keys.filter(key => !kept.includes(key)));
            return async () => {
              for (const key of doomed) await Preferences.remove({ key });
            };
          }
          if (isDesktop()) return () => removeLocalStorageExcept(kept);
          const browser = await import('webextension-polyfill');
          const stored = await browser.default.storage.local.get(null);
          const required = stored[E2E_CONSUME_REQUIRED_KEY];
          // A quote-only recovery keeps its block in place without carrying a previous wallet's authorization.
          const keepQuoteGuard =
            process.env.MIDEN_E2E_TEST === 'true' &&
            keep === SETUP_WIPE_KEPT_KEYS &&
            stored[E2E_CONSUME_AUTHORIZATION_KEY] === undefined &&
            isRecord(required) &&
            Object.keys(required).length === 1 &&
            required.status === 'blocked';
          const doomed = recoveryGenerationFirst(
            Object.keys(stored).filter(
              key =>
                !kept.includes(key) &&
                !(
                  keepQuoteGuard &&
                  (key === E2E_CONSUME_REQUIRED_KEY || (key === AUTO_CONSUME_STORAGE_KEY && stored[key] === false))
                )
            )
          );
          return async () => {
            if (doomed.length > 0) await browser.default.storage.local.remove(doomed);
          };
        });
      }
    } finally {
      // A reader mounted after the wipe would otherwise render the previous wallet's value, and a wipe that
      // failed part way has still removed keys. The re-read never rejects, so the wipe's own error stands.
      await rereadStorageCache();
      // The backup's cached device id went with its stored copy, and a backup session opened before the wipe
      // belongs to the wallet that is gone: a recovery with the same phrase starts its own history stream.
      onBackupStorageCleared();
      // No storage event fires in the document that wipes, so off the extension this announces it to every
      // onStorageChanged subscriber; the extension's browser.storage.onChanged already reports the removals.
      if (isMobile() || isDesktop()) storageCleared();
    }
  });
}

// Desktop's key-value store lives in localStorage, so its kept keys carry DesktopStorage's prefix.
function removeLocalStorageExcept(keep: readonly string[], preserveDesktopKeys = false): void {
  const kept = new Set(keep.map(key => DESKTOP_STORAGE_PREFIX + key));
  const generationKey = DESKTOP_STORAGE_PREFIX + GUARDIAN_HISTORY_GENERATION_KEY;
  for (const key of recoveryGenerationFirst(Object.keys(localStorage), generationKey)) {
    if (kept.has(key)) continue;
    if (preserveDesktopKeys && key.startsWith(DESKTOP_STORAGE_PREFIX)) continue;
    localStorage.removeItem(key);
  }
}

function removeSessionStorageExcept(keep: readonly string[]): void {
  for (const key of Object.keys(sessionStorage)) {
    if (!keep.includes(key)) sessionStorage.removeItem(key);
  }
}

/**
 * Soft storage reset called during wallet creation / spawn.
 *
 * Removes every platform key-value entry except `keep` (by default `PRESERVED_STORAGE_KEYS`) and
 * then empties the `transactions` and `spendingLimits` tables, but deliberately keeps the TridentMain Dexie
 * connection alive. Using `db.delete()` here would fire a `versionchange` event
 * to every other open handle (notably the page's, which was opened lazily by the
 * onboarding UI), force them closed, and leave no path to reopen them short of a
 * page reload - which is how we end up with `DatabaseClosedError` on every
 * subsequent page-side Dexie read and custom-faucet `fetchTokenMetadata` calls
 * racing against a partially-loaded SDK.
 *
 * The key-value clear comes first, as in `resetStorageDestructive`, because the vault lives there: a clear
 * that rejects, even part way, leaves the caps and the history as they were, so a vault it did not reach
 * keeps them, and a table clear that rejects leaves no vault. `clearStorage(false)` clears only the
 * key-value store.
 *
 * If you need the full "throw away everything, including live connections
 * from other tabs/contexts" semantic, call `resetStorageDestructive` below.
 */
async function clearSwapPriorityQueues(): Promise<void> {
  const [{ clearRecoveredPaybackPriorityQueue }, { clearSwapNoteVerifyPriorityQueue }] = await Promise.all([
    import('lib/miden/swap/recovered-private-paybacks'),
    import('lib/miden/swap/unverified-swap-notes')
  ]);
  clearRecoveredPaybackPriorityQueue();
  clearSwapNoteVerifyPriorityQueue();
}

export async function clearStorage(clearDb: boolean = true, keep: readonly string[] = PRESERVED_STORAGE_KEYS) {
  const { invalidateRewardsLifecycle } = await import('lib/rewards/store');
  invalidateRewardsLifecycle();
  await clearStagedIMessagePackets();
  await withWalletRecoveryLifetime(async () => {
    await clearPlatformKeyValueStorage(keep);
    clearEphemeralClaimSecrets();
    await clearSwapPriorityQueues();
    await Repo.portfolioObservations.clear();
    await Repo.positionEvents.clear();
    await Repo.rewardsReceipts?.clear();
    if (clearDb) {
      await Repo.replaceTransactionHistory();
      // The spend history and the caps computed from it go together. Recovery from the same mnemonic
      // reproduces the same account ids, so a surviving configuration would key-match the recovered
      // account and keep enforcing a cap over a total that was just zeroed - and the disclosure copy
      // promises that resetting app data removes both.
      await Repo.spendingLimits.clear();
      await Repo.perpsTransfers.clear();
      await Repo.predictionsTransfers.clear();
      await Repo.claimPackets.clear();
      await Repo.shieldBurners?.clear();
      await Repo.shieldRelayJobs?.clear();
      // The marks of the scan went with the key-value store, so it finds the loans again (`lib/borrow/recovery.ts`).
      await Repo.borrowLoans?.clear();
    }
  });
  await resetNativeAssetCache();
  // Rediscover now rather than on first use: the wallet being created or imported reads its
  // balance the moment it is Ready, and that read would otherwise wait on this RPC (#1123).
  primeNativeAssetId();
}

/**
 * Hard reset - explicitly what the options-page "Reset Wallet" button wants.
 * Deletes the Dexie database (forcing every live handle closed) AND every
 * platform key-value entry except `PRESERVED_STORAGE_KEYS`. Callers should only
 * use this when the user has explicitly opted into a full wipe; for wallet
 * creation flows use `clearStorage` above instead.
 *
 * The endpoint override survives the key-value clear unless `keepEndpointOverride` is false,
 * which takes it with the wipe instead of leaving it to a separate step that can fail after it, and
 * takes every network's bridge config document and derivation with it; the floors stay either way.
 *
 * The key-value clear comes first, so a partial wipe leaves no vault. The delete closes every storage handle;
 * this realm reopens its own at once, and a reload reopens the other realms' handles (and this realm's, when
 * no reopen succeeded) and drops in-memory state, so a caller reports a rejected wipe and then reloads, and
 * reports a reload that cannot start. The reload does not depend on the page staying open at any point: on the
 * extension, where closing the page leaves the service worker running, a caller arms a `pagehide` reload before
 * the wipe and keeps it until its own reload has been attempted, and the extension reloads once either way.
 *
 * It fails closed. The vault lives in the key-value store, so a step after the clear that rejects leaves no
 * wallet to unlock, and a clear that rejects, even part way, leaves the database untouched, so a vault it did
 * not reach keeps its caps. A delete or reopen that rejects would leave the old rows to whatever runs next (a
 * restore from an encrypted file keeps the tables), so it reopens the database and clears the transactions and
 * spending limits, each step best effort, then rethrows the original error. A caller's re-entry guard stays set
 * through its report until the reload has been attempted.
 */
export async function deleteRegisteredRemoteAlertsProfileBestEffort(timeoutMs = 800): Promise<boolean> {
  try {
    const { useAlertsStore } = await import('lib/alerts/store');
    if (!useAlertsStore.getState().hydrated) {
      await useAlertsStore.getState().hydrate();
    }
    const store = useAlertsStore.getState();
    const sync = store.remoteSyncState;
    if (!sync.profileRegistered && !sync.registeredEndpoint && !sync.retiredDevices?.length) {
      return false;
    }
    const [{ sharedAlertsApiClient }, { getBridgeConfigSnapshot }] = await Promise.all([
      import('lib/alerts/api-client'),
      import('lib/remote-config/runtime')
    ]);
    return await sharedAlertsApiClient
      .deleteRemoteProfileBestEffort(getBridgeConfigSnapshot(), { timeoutMs })
      .catch(() => false);
  } catch {
    return false;
  }
}

export async function resetStorageDestructive({
  keepEndpointOverride = true,
  cleanupTimeoutMs = 800,
  beforeWipe
}: { keepEndpointOverride?: boolean; cleanupTimeoutMs?: number; beforeWipe?: () => Promise<void> } = {}) {
  // A reset wallet must not stay on the developer's network choice, so the kept override loses it before anything
  // is wiped: a failure here leaves the wallet as it was, and no later failure can leave the choice behind.
  await clearStagedIMessagePackets();
  if (keepEndpointOverride) await forgetDeveloperNetworkChoice();
  await deleteRegisteredRemoteAlertsProfileBestEffort(cleanupTimeoutMs);
  if (beforeWipe) await beforeWipe();
  const { invalidateRewardsLifecycle } = await import('lib/rewards/store');
  invalidateRewardsLifecycle();
  // The reload after it would hold again the request links Bread held for the wallet it removes. On desktop the
  // key-value clear empties localStorage, and the extension's service worker has none.
  if (isMobile()) localStorage.removeItem(BREAD_CONNECT_QUEUE_KEY);
  await withWalletRecoveryLifetime(async () => {
    discardPendingClaimLinksForWalletReplacement();
    clearEphemeralClaimSecrets();
    await clearSwapPriorityQueues();
    await clearPlatformKeyValueStorage(keepEndpointOverride ? PRESERVED_STORAGE_KEYS : DEVELOPER_RESET_KEPT_KEYS);
    if (isMobile()) {
      const alertsCleared = await import('lib/mobile/native-notifications')
        .then(({ clearMobileAlertsForWalletReset }) => clearMobileAlertsForWalletReset())
        .catch(() => false);
      if (!alertsCleared) {
        console.warn('[WalletReset] Native wallet alert cleanup did not complete');
      }
    }
    try {
      await Repo.db.delete();
      await Repo.db.open();
    } catch (err) {
      await Repo.db.open().catch(() => {});
      await Repo.replaceTransactionHistory().catch(() => {});
      await Repo.spendingLimits.clear().catch(() => {});
      await Repo.perpsTransfers.clear().catch(() => {});
      await Repo.predictionsTransfers.clear().catch(() => {});
      await Repo.claimPackets.clear().catch(() => {});
      await Repo.shieldBurners?.clear().catch(() => {});
      await Repo.shieldRelayJobs?.clear().catch(() => {});
      await Repo.borrowLoans?.clear().catch(() => {});
      await Repo.portfolioObservations.clear().catch(() => {});
      await Repo.positionEvents.clear().catch(() => {});
      await Repo.rewardsReceipts?.clear().catch(() => {});
      throw err;
    }
  });
  await resetNativeAssetCache();
}

// The recovery page's own wipe. On desktop localStorage is also the key-value store, so it keeps
// what a wallet-setup reset keeps, and re-reads the cache as every other wipe does; on the extension
// and mobile those names are not in it, and the re-read finds nothing changed. sessionStorage keeps
// open-link and Bread Connect records and claim-link digests because the platform keeps reporting the launch
// link for the rest of the app session. Only Desktop cleanup that removes platform keys needs the Perps preference turn.
async function runClientStorageCleanup(preserveDesktopKeys: boolean, clearBackupCache: boolean): Promise<void> {
  discardPendingClaimLinksForWalletReplacement();
  const rewardsRemovalErrors: unknown[] = [];
  const recordRewardsRemovalError = (error: unknown) => {
    rewardsRemovalErrors.push(error);
  };
  const wipe = async () => {
    try {
      if (isDesktop() && !preserveDesktopKeys) {
        await withAlertsResetFence(PRESERVED_STORAGE_KEYS, async kept => () => removeLocalStorageExcept(kept));
      } else {
        removeLocalStorageExcept(PRESERVED_STORAGE_KEYS, preserveDesktopKeys);
      }
      if (preserveDesktopKeys) {
        for (const key of REWARDS_ALL_KV_KEYS) {
          try {
            localStorage.removeItem(DESKTOP_STORAGE_PREFIX + key);
          } catch (error) {
            recordRewardsRemovalError(error);
          }
        }
      } else {
        if (isMobile()) {
          const { Preferences } = await import('@capacitor/preferences');
          for (const key of REWARDS_ALL_KV_KEYS) {
            await Preferences.remove({ key }).catch(recordRewardsRemovalError);
          }
        } else if (isExtension()) {
          const browser = await import('webextension-polyfill');
          await browser.default.storage.local.remove([...REWARDS_ALL_KV_KEYS]).catch(recordRewardsRemovalError);
        }
      }
      await Repo.rewardsReceipts?.clear().catch(recordRewardsRemovalError);
      removeSessionStorageExcept([...OPEN_LINK_SESSION_KEYS, ...BREAD_CONNECT_SESSION_KEYS, PENDING_CLAIM_TAKEN_KEY]);
    } finally {
      if (clearBackupCache) {
        onBackupStorageCleared();
      }
      await rereadStorageCache();
      // localStorage was cleared in this document, which gets no storage event for it (activity-read caches it).
      storageCleared();
    }
  };
  try {
    await inWalletStorageWipeTurn(wipe, isDesktop() && !preserveDesktopKeys);
    await Repo.portfolioObservations.clear();
    await Repo.positionEvents.clear();
  } finally {
    if (rewardsRemovalErrors.length > 0) throw rewardsRemovalErrors[0];
  }
}

export async function clearClientStorage(): Promise<void> {
  await clearStagedIMessagePackets();
  clearEphemeralClaimSecrets();
  await clearSwapPriorityQueues();
  const cleanup = async () => {
    await runClientStorageCleanup(false, false);
    await Repo.perpsTransfers.clear();
    await Repo.predictionsTransfers.clear();
    await Repo.claimPackets.clear();
    await Repo.shieldBurners?.clear();
    await Repo.shieldRelayJobs?.clear();
    // The marks go first: with no mark, the address scan finds the loans of the account again. The cleanup above took
    // them on desktop, where the key-value store is in localStorage.
    if (isMobile() || isExtension()) await getStorageProvider().remove([BORROW_SCAN_KEY]);
    await Repo.borrowLoans?.clear();
  };
  await (isDesktop() ? withWalletRecoveryLifetime(cleanup) : cleanup());
}

/**
 * Cleans client-side session caches and non-vault localStorage after a
 * non-destructive backend restore has committed. On Desktop, KV entries live in
 * localStorage under `miden_wallet_*` and have already been replaced by Vault;
 * keep them so post-restore UI cleanup never deletes the new vault.
 */
export async function clearClientStorageAfterRestore(): Promise<void> {
  await clearStagedIMessagePackets();
  clearEphemeralClaimSecrets();
  await clearSwapPriorityQueues();
  await runClientStorageCleanup(isDesktop(), true);
  await Repo.claimPackets.clear();
  await Repo.shieldBurners?.clear();
  await Repo.shieldRelayJobs?.clear();
}
