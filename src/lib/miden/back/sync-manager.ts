import browser from 'webextension-polyfill';

import { SIDEBAR_SYNC_VAULT_KEY, sidebarVaultProof } from 'lib/extension/sidebar-home-cache';
import { getMessage } from 'lib/i18n';
import { classifySyncError, isLikelyNetworkError } from 'lib/miden/activity/connectivity-classify';
import { clearReachabilityIssues, markConnectivityIssue } from 'lib/miden/activity/connectivity-state';
import { beginBalanceSnapshot } from 'lib/miden/balance-snapshot';
import { isWorthClaiming, noteUnknownClaimFloor, totalClaimableAmount } from 'lib/miden/fees/spendable';
import { getQuarantinedNoteIds } from 'lib/miden/note-quarantine';
import {
  checkStorage,
  getWalletStorageFailure,
  isStorageStalled,
  isStorageStalledError,
  isStorageStalledNow,
  markWalletStorageUnavailable,
  observeWalletStorageError,
  WalletStorageUnavailableError
} from 'lib/miden/storage-health';
import {
  computeSyncBackoffMs,
  FUSED_SYNC_PROBE_INTERVAL_MS,
  MAX_CONSECUTIVE_SYNC_FAILURES,
  MAX_CONSECUTIVE_WATCHDOG_EVICTIONS,
  monotonicNowMs
} from 'lib/miden/sync-backoff';
import { getBlockTimestamps } from 'lib/miden-chain/block-timestamps';
import { getEffectiveRpcUrl, whenEndpointOverridesLoaded } from 'lib/miden-chain/effective-endpoints';
import { getClaimFloorBaseFee, getNativeAssetId } from 'lib/miden-chain/native-asset';
import {
  areBackgroundSettingsMirrored,
  isAutoConsumeEnabledAsync,
  isDelegateProofEnabledAsync,
  readMirroredDelegateProof
} from 'lib/settings/helpers';
import { SerializedConsumableNote, SerializedVaultAsset, SyncData, WalletMessageType } from 'lib/shared/types';

import { isOwnClaimableNote } from '../claimable-note-ownership';
import { toNoteTypeString } from '../helpers';
import { fetchTokenMetadata } from '../metadata';
import { showBackgroundNotification } from './background-notification';
import { getIntercom } from './defaults';
import { midenClientProxy, runsWasmInThisRealm } from './miden-client-proxy';
import { mergeAndPersistSeenNoteIds } from './note-checker-storage';
import { isRotationPendingAccount } from './rotation-pending';
import { isUnlocked, store } from './store';
import { Vault } from './vault';
import { sameWalletAccountId } from '../sdk/helpers';
import { getCurrentWasmLockHold, getMidenClient, withWasmClientLock, type WasmLockHold } from '../sdk/miden-client';
import { isSyncWatchdogEviction, WASM_LOCK_SYNC_WATCHDOG_MS, WasmClientPoisonedError } from '../sdk/wasm-client-poison';
import { isHeldBackPeerSwapPayback, isPeerSwapPayback, localSwapOrders, swapOrderIdsOf } from '../swap/classification';
import type { RecoveredSwapOrderRef } from '../swap/recovered-order';
import { recoverPrivateSwapPaybacks } from '../swap/recovered-private-paybacks';
import {
  checkRefusedRecoveredOrders,
  classifySwapSettlementSnapshot,
  noteZeroFillBuildHoldFailure,
  type PreparedPswapReclaim,
  reconcileSwapOrderNotes
} from '../swap/settlement';
import { startSolverOrderPosts } from '../swap/solver-order-posts';
import { verifyStuckSwapNotes } from '../swap/unverified-swap-notes';
import { ClaimFeeRefusedError } from '../transaction/claim-fee';
import { chunkAutoConsumeBatch } from '../transaction/constants';
import { getNoteHoldingTransactions } from '../transaction/get';
import { initiateConsumeNotesTransaction, initiateConsumeTransaction } from '../transaction/initiate';
import { sweepNoteDeliveries } from '../transaction/note-delivery-sweep';
import { runTrimTick } from '../transaction/trim-result-bytes';
import { heldNoteIdsOf } from '../transaction/verdict-rules';
import { ConsumableNote, NoteTypeEnum } from '../types';

// `init_vault` is the ESM module factory for `./vault`, injected by Vite's
// SW bundle transform. We must NOT add a source-level binding (e.g.
// `declare const init_vault`) because Rolldown would rename the factory to
// `init_vault$1` to avoid the collision, breaking the lazy accessor at
// runtime. The @ts-expect-error below is the intended escape hatch.

const ALARM_NAME = 'miden-sync';

// Watchdog ceiling for a single syncState call. On testnet with slow RPC a
// sync can legitimately take 5-25s, so this is set well above the typical
// worst case: it exists to catch a genuinely wedged sync, not to cap a
// slow-but-healthy one. Note this timeout does NOT release the WASM client
// WASM work early — withTimeout (below) only rejects the outer promise; the
// underlying syncState keeps running. It DOES release the JS mutex, because the
// rejection propagates out of the lock callback (which is why this hold needs no
// watchdog ceiling of its own — see `WASM_LOCK_SYNC_WATCHDOG_MS`), but the
// abandoned sync still occupies the SDK's in-flight map, so an aggressive ceiling
// buys little and merely turns healthy slow syncs into spurious "node
// unreachable" reports.
// On a real breach the circuit breaker (below) trips and we back off.
const SYNC_TIMEOUT_MS = 30_000;

// Consecutive watchdog evictions of this realm's sync hold. Counted separately from
// `consecutiveSyncFailures` because it answers a different question: not "is the node
// failing" but "is this realm's sync parked in a way replacing the client cannot fix".
let consecutiveWatchdogEvictions = 0;

// Circuit breaker: after MAX_CONSECUTIVE_SYNC_FAILURES timeouts/errors in
// a row we skip sync attempts for the backoff window, then allow probes until
// the streak fills again (the inline loop is stricter — one probe per window —
// see `sync-backoff.ts`). A
// successful sync resets the counter. Protects both the wasm client and the
// RPC backend from being hammered when the network (or the node) is flapping.
// The parameters are shared with the mobile/desktop inline loop (#777) — see
// `lib/miden/sync-backoff`. Re-exported so this module's own test can keep
// asserting the curve through the path that consumes it; new callers should
// import from `sync-backoff` directly.
export { computeSyncBackoffMs };

// Concurrent doSync() callers join the in-flight sync instead of being dropped.
// The previous boolean-guard silently no-op'd concurrent calls, so a single stuck
// sync made every triggerSync() during that window return without having synced.
let inFlight: Promise<void> | null = null;
let queuedForcedSync: Promise<void> | null = null;

// Circuit-breaker state. Module-level is fine — the SW process is the only
// doSync caller in the extension path; mobile/desktop runs have one sync loop.
let consecutiveSyncFailures = 0;
// When the last successful sync whose note list reached storage finished. A pass whose
// sync failed writes this again, so a reader can tell a sync that went through from a
// pass that only re-published the client's cached notes. Taken only once the write
// lands: a stamp no reader could have seen must not surface on a later failed pass.
let lastPublishedSyncAt: number | undefined;
// On the monotonic clock (`monotonicNowMs`), like the inline loop's: a wall-clock
// deadline stepped backwards keeps this window "open" for the size of the step,
// and while the alarm keeps firing, every attempt inside it is skipped — so the
// user-visible outcome is a wallet that stops syncing, same as on mobile. Safe to
// hold monotonically because the window is module state that dies with the SW
// realm; it is never persisted across a restart.
//
// Which cuts the other way too, and is worth knowing: an idle MV3 worker is
// terminated between alarm wakes, so with no page open each wake starts with no
// window at all and the breaker only really holds while a page keeps the worker
// alive. Not introduced here — the `Date.now()` state it replaced was just as
// realm-local — and not a freeze risk on this platform, where the alarm is
// clamped to one minute anyway. `null` rather than 0 for "no
// window": 0 is a real stamp on this clock (it is the time origin), so the
// sentinel has to be outside the number domain — see `monotonicNowMs`.
let syncBackoffUntilMs: number | null = null;
/**
 * The FUSED deadline, kept apart from the breaker's (#777).
 *
 * They used to share `syncBackoffUntilMs`, written breaker-first and fuse-last so the
 * longer one won. That held for automatic probes and broke for forced ones: the breaker's
 * arm is unconditional, the fuse's re-arm is `!force`, and `consecutiveSyncFailures` keeps
 * climbing on forced failures — so two failed Retry taps against a parked node overwrote a
 * 30-minute fused window with a 30-second breaker one, and the automatic loop went back to
 * re-entering the park it had just concluded it should stop entering. Separate fields make
 * the read take the later of the two, which is what "a fuse is a floor, not a value" means.
 */
let syncFusedUntilMs: number | null = null;

/** The later of the breaker's window and the fuse's, or null when neither is armed. */
const currentSyncBackoffDeadlineMs = (): number | null => {
  if (syncBackoffUntilMs === null) return syncFusedUntilMs;
  if (syncFusedUntilMs === null) return syncBackoffUntilMs;
  return Math.max(syncBackoffUntilMs, syncFusedUntilMs);
};
// How many times the breaker has tripped in a row (drives the exponential
// backoff); reset by any successful sync.
let breakerTripCount = 0;

/**
 * Discard every conclusion the breaker and the fuse reached against the OLD node, because
 * both are claims about one node's behaviour and the endpoint just stopped being that node.
 * Without this, repointing a fused wallet at a working RPC left it syncing once per
 * `FUSED_SYNC_PROBE_INTERVAL_MS` — the repoint reads as "the fix did nothing" for half an
 * hour, and the fuse's own exit condition (one successful sync) is exactly what the wallet
 * has stopped giving itself the chance to observe.
 */
export function resetSyncBackoffForEndpointChange(): void {
  consecutiveSyncFailures = 0;
  consecutiveWatchdogEvictions = 0;
  syncBackoffUntilMs = null;
  syncFusedUntilMs = null;
  breakerTripCount = 0;
}

// Lazy Vault initialization to prevent service worker cold-start race.
// See actions.ts:getVault for the full explanation. In Jest, `init_vault`
// is undefined; the typeof guard skips the factory call.
let _vault: typeof Vault | null = null;
async function getVault() {
  if (!_vault) {
    // @ts-expect-error init_vault is injected by Vite's SW bundle transform
    if (typeof init_vault === 'function') await init_vault();
    _vault = Vault;
  }
  return _vault;
}

export function doSync(force = false): Promise<void> {
  // Reclaim finished transactions' result blobs. This is the extension realm's ONLY driver for it
  // - the `miden-sync` alarm and the popup's SyncRequest both arrive here - so removing this call
  // stops the extension reclaiming anything at all.
  //
  // Ahead of every early return below, and deliberately not inside `runSync`: this is pure local
  // Dexie maintenance with no network dependency and no WASM lock, so neither the in-flight
  // coalescing, nor the circuit breaker, nor the #777 fuse - which can hold this realm off the
  // node for 30 minutes at a time - has any business gating it. Self-throttled and fire-and-forget,
  // so it can neither slow a sync nor fail one.
  if (!isStorageStalled()) void runTrimTick();

  if (inFlight) {
    if (!force) return inFlight;
    if (!queuedForcedSync) {
      queuedForcedSync = inFlight
        .catch(() => {})
        .then(() => {
          queuedForcedSync = null;
          return doSync(true);
        });
    }
    return queuedForcedSync;
  }
  // Circuit-breaker: short-circuit if recent syncs failed and we're waiting out
  // the backoff window. Returning resolved-void here keeps the existing contract
  // for callers (triggerSync, alarm) that don't distinguish success from skip.
  const backoffDeadlineMs = currentSyncBackoffDeadlineMs();
  if (!force && backoffDeadlineMs !== null && monotonicNowMs() < backoffDeadlineMs) {
    return Promise.resolve();
  }
  inFlight = runSync(force).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function runSync(force: boolean): Promise<void> {
  try {
    // The `miden-sync` alarm can fire before start() has loaded the override; until then the note scope below and
    // the state sent to the offscreen document would be the build's network (#1482).
    await whenEndpointOverridesLoaded();
    // Every step below reads IndexedDB; with the browser's backend not answering each one would park forever.
    if (await isStorageStalledNow()) {
      broadcastSyncCompleted();
      return;
    }
    // Skip if wallet not set up
    const vault = await getVault();
    const exists = await vault.isExist();
    if (!exists || (await getWalletStorageFailure())) return;

    // [Lock 1] THE sync for the whole app. The timeout bounds only the
    // RPC itself, NOT the lock acquisition — when a local prove is in
    // flight it holds the wasm-client mutex for the full prove window
    // (~5–15 s on a typical send/consume), and previously that contention
    // looked indistinguishable from a real node-unreachable timeout. The
    // banner that fires on `markConnectivityIssue('node')` is the
    // user-visible "cannot reach the miden node" toast, and seeing it
    // every time a local-prove tx runs is the wrong UX. With the bound
    // around the RPC only, a queued sync waits patiently behind the
    // prove (which itself yields the lock via `yieldWasmClientLock`
    // around the offscreen-doc step, so the wait is short), then runs
    // its actual network call — and only THAT call's slowness fires
    // the timeout. A subsequent sync after the prove yields is the one
    // that clears any active issue, so the steady state is correct.
    // Hoisted: BOTH holds in this lap need to know, because on the inline path the
    // second one has to rebuild the client the first one's eviction discarded.
    const inlineWasm = runsWasmInThisRealm();
    // Set when [Lock 1] was evicted this lap. On the inline path that eviction cleared
    // the client slot, so the downstream read below would rebuild and send the new
    // client's genesis fetch to the node [Lock 1] just gave up on — a second 120s of
    // this realm's only WASM mutex and a second leaked client, for state that cannot
    // have changed since the sync that failed to fetch it. Skipping the read is
    // strictly better than bounding it.
    let syncHoldEvicted = false;
    let syncSucceededAt: number | undefined;
    try {
      // The timeout is only sound when the WASM sync runs in ANOTHER realm. Its
      // rejection propagates out of the lock callback and so RELEASES the mutex
      // while the abandoned `syncState` keeps running — fine across the offscreen
      // boundary (that realm has its own mutex and its own deadline kill), but on
      // the inline path (flag off, or Firefox, where the proxy calls
      // `(await getMidenClient()).syncState()` on THIS realm's singleton) it hands
      // the mutex to the downstream read path below while the sync is still inside
      // the single-threaded client — the double borrow the lock exists to prevent.
      //
      // So the inline path takes the eviction route instead: no JS timeout, and the
      // hold bounded by the sync watchdog. A breach POISONS the client and replaces
      // the singleton, so the successor builds a fresh instance and the abandoned
      // sync's own `isDisposed` guards fire. It costs banner latency on that path
      // (the ceiling, not 30s) and buys the invariant.
      await withWasmClientLock(
        async () => {
          if (inlineWasm) {
            await midenClientProxy.syncState();
            return;
          }
          await withTimeout(midenClientProxy.syncState(), SYNC_TIMEOUT_MS);
        },
        inlineWasm ? { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'sw-sync' } : { label: 'sw-sync' }
      );
      consecutiveSyncFailures = 0;
      syncSucceededAt = Date.now();
      syncBackoffUntilMs = null;
      syncFusedUntilMs = null;
      breakerTripCount = 0;
      // The only thing that clears the fuse: a sync that goes through proves this
      // realm's sync is not parked after all.
      consecutiveWatchdogEvictions = 0;
      // Sync went through end-to-end: the user has connectivity AND the
      // node is responding. Clear any active reachability category. We
      // don't touch `prover` — that's a separate service with separate
      // health and is owned by withProverFallback.
      clearReachabilityIssues();
    } catch (err) {
      // A stalled IndexedDB is the browser's fault, not the node's (#2148): no failure streak, breaker window or
      // connectivity banner, and nothing below may touch storage. The 30 s timeout fires before the offscreen
      // deadline reports the stall, so a timeout is checked against the probe here.
      // A sync timeout, or on the inline path a watchdog eviction, is probed afresh: the cached flag is false after a
      // healthy start, and a stall must not feed the node-failure streak.
      if (
        isStorageStalledError(err) ||
        ((isSyncWatchdogEviction(err) || /sync timeout/i.test(String((err as any)?.message ?? err))) &&
          (await checkStorage()))
      ) {
        console.warn('[SyncManager] sync skipped: browser storage is not answering');
        broadcastSyncCompleted();
        return;
      }
      consecutiveSyncFailures++;
      // The FUSE (#777), same rule and constants as the mobile/desktop loop, because
      // this realm needs it for the same reason: after an eviction the SDK still
      // coalesces every later sync onto the abandoned call, so repeated evictions
      // cannot fix the wedge they are evicting — they just pay a poison-and-rebuild
      // every window, and on the inline path each one leaks the client whose fetch
      // never answered. The ledger is per-realm on purpose: it describes THIS realm's
      // parked client, and the service worker never loads the frontend loop's module.
      //
      // Counted OUTSIDE the breaker's `>= MAX_CONSECUTIVE_SYNC_FAILURES` block and
      // applied outside it too, both deliberately. This path zeroes
      // `consecutiveSyncFailures` whenever a window opens, so a counter inside that
      // block would see one eviction per TRIP rather than per probe — three times the
      // evidence, at two parked minutes each, to reach the same conclusion. And the
      // window has to be the fused one on the eviction that CROSSES the threshold,
      // which is not in general a trip lap.
      //
      // A forced probe neither adds evidence nor withdraws it: this measures what the
      // automatic cadence costs, and a user tap is neither part of that cadence nor
      // throttled by it.
      if (isSyncWatchdogEviction(err)) syncHoldEvicted = true;
      if (!force) {
        if (isSyncWatchdogEviction(err)) {
          consecutiveWatchdogEvictions++;
        } else if (consecutiveWatchdogEvictions < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS) {
          // Withdrawn only BEFORE the fuse blows. Once lit, a non-eviction failure is
          // no proof the parked sync recovered — only a success is that.
          consecutiveWatchdogEvictions = 0;
        }
      }
      console.warn(
        `[SyncManager] syncState failed (${consecutiveSyncFailures}/${MAX_CONSECUTIVE_SYNC_FAILURES}):`,
        err
      );
      // Only surface a connectivity banner once failures are *sustained*.
      // Testnet RPC syncs can legitimately run longer than the watchdog
      // window, so a lone failure (especially a synthetic `Sync timeout`)
      // routinely fires while the node is healthy and block height is still
      // advancing; banner-ing on it produces a flapping false "node
      // unreachable". Gate the banner on the same MAX_CONSECUTIVE_SYNC_FAILURES
      // streak that opens the circuit breaker, so it only appears when the node
      // is persistently unreachable. A later successful sync resets the counter
      // and clears the banner via clearReachabilityIssues().
      if (consecutiveSyncFailures >= MAX_CONSECUTIVE_SYNC_FAILURES) {
        // Categorize as network (browser is offline) or node (we reached the
        // open net but the Miden RPC didn't answer). Skip semantic /
        // non-transport errors so a malformed-response bug in the SDK doesn't
        // masquerade as connectivity. The synthetic `Sync timeout` from
        // withTimeout counts — timeouts are themselves transport-shaped.
        // A sync-watchdog eviction is transport-shaped for the same reason the
        // synthetic timeout is — on the inline path it is now what a wedged sync
        // produces INSTEAD of that timeout, so leaving it out would have silently
        // dropped the banner on exactly the platform this change moved.
        if (
          isLikelyNetworkError(err) ||
          isSyncWatchdogEviction(err) ||
          /sync timeout/i.test(String((err as any)?.message ?? err))
        ) {
          markConnectivityIssue(classifySyncError(err));
        }
        // A FORCED sync — one the automatic cadence did not schedule: the banner's
        // Retry (`SyncRequest` with `force`) and the guardian recovery pass's
        // closing sync — opens or re-arms a window but never ESCALATES one,
        // mirroring the frontend loop (#777). Escalation is meant to measure how
        // long the node has been failing, not how many times the user asked:
        // without the exemption three Retry taps against a down node walked the
        // user's own wallet from 30s to 240s of enforced silence, and Retry is the
        // only affordance that probes through an open window.
        if (!force) breakerTripCount++;
        const backoffMs = computeSyncBackoffMs(Math.max(1, breakerTripCount));
        syncBackoffUntilMs = monotonicNowMs() + backoffMs;
        // Zeroed only for an automatic trip. This path is what lets the SW probe a
        // full streak again between windows (deliberate, and unlike the frontend
        // loop — see `sync-backoff.ts`), and letting a forced failure spend the
        // streak turned the exemption into a way to STOP escalating: alternating
        // two automatic failures with one Retry re-armed at trip 1 forever, so the
        // curve never left 30s while the popup kept probing every 3s.
        if (!force) consecutiveSyncFailures = 0;
        console.warn(
          `[SyncManager] circuit breaker open (trip ${breakerTripCount}) — skipping syncs for ${backoffMs}ms`
        );
      }
      // The fused window, in its OWN field: the reader takes the later of the two
      // deadlines (`currentSyncBackoffDeadlineMs`). Sharing one field and writing the
      // fuse last looked equivalent and was not — the breaker's arm above is
      // unconditional while this re-arm is `!force`, so a failed Retry overwrote a lit
      // 30-minute fuse with a 30-second breaker window and handed the automatic loop
      // straight back into the park.
      //
      // Re-armed on every qualifying failure while the evidence stands, not only on
      // the eviction that lit it: "one probe per 30 min until one succeeds" is the
      // contract, and a probe that fails some other way has not succeeded.
      // `!force` on the re-arm as well as on the count, matching the frontend loop: a
      // failed Retry must not push the automatic probe another half hour out. Escalation
      // measures how long the node has been failing, not how many times the user asked.
      if (!force && consecutiveWatchdogEvictions >= MAX_CONSECUTIVE_WATCHDOG_EVICTIONS) {
        console.warn(
          `[SyncManager] sync fuse lit after ${consecutiveWatchdogEvictions} watchdog evictions — ` +
            `probing once per ${Math.round(FUSED_SYNC_PROBE_INTERVAL_MS / 60_000)} min until one succeeds`
        );
        syncFusedUntilMs = monotonicNowMs() + FUSED_SYNC_PROBE_INTERVAL_MS;
      }
      // Continue to the downstream read path: the client may still have
      // cached state from a prior successful sync worth surfacing.
    }

    if (await getWalletStorageFailure()) return;
    // Private-note delivery sweep. Hosted here rather than in the transaction
    // loop because that loop only runs while there is a transaction to process,
    // and the whole point of the sweep is to act minutes to hours after a send
    // has finished — when, for an otherwise idle wallet, nothing else would ever
    // run it. Placed after the sync attempt so the on-chain consumption receipt
    // it reads is as fresh as this cycle allows, and OUTSIDE the sync's WASM lock
    // because its own proxy calls take that lock themselves.
    //
    // Never allowed to affect the sync: delivery is maintenance behind
    // transactions that have already landed, so a transport problem here must not
    // fail a sync or trip its circuit breaker. Fired and forgotten, like the
    // unconfirmed reconcile below: a pass can push several notes, each bounded only
    // by a gRPC timeout, and SyncCompleted must not wait for them. It never
    // overlaps itself, so a lap that finds one still running joins it.
    //
    // Skipped on the lap whose inline sync was evicted, for the same reason [Lock 2] is
    // below: the sweep's proxy calls take fresh holds, so after an eviction cleared the
    // client slot each of them rebuilds and sends the new client's genesis fetch to the
    // node the sync just gave up on. It is maintenance behind transactions that have
    // already landed — a lap later costs nothing, another two-minute park of this realm's
    // only WASM mutex costs the whole wallet (#777).
    if (!(inlineWasm && syncHoldEvicted)) {
      void sweepNoteDeliveries().catch(err => console.warn('[SyncManager] private-note delivery sweep failed', err));
    }

    // Settle transactions whose submit outcome was unknown (#1081), fired and forgotten so a slow node or Guardian
    // never holds the lap: node reads, and for each kept Guardian candidate the pass releases, a short WASM-lock read
    // to build the cold service, a bounded Guardian abandon and up to 60 s of polling. Only after a successful sync,
    // and skipped after an evicted one like the sweep. transaction-processor is imported dynamically, as below, to keep
    // the service worker's init order acyclic; it holds the vault-backed Guardian provider the release needs.
    if (syncSucceededAt !== undefined && !(inlineWasm && syncHoldEvicted)) {
      void import('./transaction-processor')
        .then(({ reconcileUnconfirmedInWorker }) => reconcileUnconfirmedInWorker())
        .catch(err => console.warn('[SyncManager] unconfirmed reconcile failed', err));
    }

    const intercom = getIntercom()!;
    const vault2 = await getVault();
    const accountPubKey = await vault2.getCurrentAccountPublicKey();
    const current = store.getState();
    if (
      syncSucceededAt !== undefined &&
      isUnlocked(current) &&
      current.vault.storageJournal &&
      !(await getWalletStorageFailure())
    ) {
      const { captureWalletAccounts } = await import('./storage-recovery');
      const rpc = getEffectiveRpcUrl();
      try {
        await captureWalletAccounts(current.vault, current.accounts, () => {
          if (store.getState().vault !== current.vault || getEffectiveRpcUrl() !== rpc) {
            throw new WalletStorageUnavailableError();
          }
        });
      } catch (err) {
        observeWalletStorageError(err);
        console.warn('[SyncManager] recovery capture failed:', err);
      }
      if (await getWalletStorageFailure()) return;
    }

    if (accountPubKey && !(inlineWasm && syncHoldEvicted)) {
      // Loaded once per sync and threaded into classify + reconcile below —
      // localSwapOrders is an unindexed full scan of the transactions table.
      const swapOrderRows = await localSwapOrders(accountPubKey);
      const ownSwapOrderIds = swapOrderIdsOf(swapOrderRows);
      // The order posts to the solver are plain HTTP with no WASM lock; the lap does not wait for them. They need no
      // unlocked vault, because a post signs nothing.
      startSolverOrderPosts(swapOrderRows);

      // Block numbers only name blocks on the endpoint the notes are read from.
      const notesScope = getEffectiveRpcUrl();

      // [Lock 2] Read notes + vault assets from the WASM client — warm on the happy
      // path, but NOT after [Lock 1] was evicted: that eviction poisons the client and
      // clears the slot, so this read rebuilds, and the new client's genesis fetch goes
      // to the node [Lock 1] just gave up on. Left on the 5-minute backstop, a lap
      // against a parked node held this realm's only WASM mutex for 120s + 300s
      // instead of the ~30s the old JS timeout bounded it to — strictly worse than
      // before the ceiling was added, on the one path (#777) that has no offscreen
      // realm to absorb it.
      const settlementNowSeconds = Math.floor(Date.now() / 1000);
      let notesReadHold: WasmLockHold | null = null;
      // Set by the hold below; read only once it has resolved, so an evicted hold's late write never reaches the check.
      let refusedRecoveredOrders: RecoveredSwapOrderRef[] = [];
      const notesRead = await withWasmClientLock(
        async hold => {
          notesReadHold = hold;
          const client = await getMidenClient();
          if (!client)
            return {
              parsedNotes: [] as SerializedConsumableNote[],
              vaultAssets: [] as SerializedVaultAsset[],
              noteBlocks: new Map<string, number>(),
              balanceSnapshot: undefined,
              zeroFillReclaims: new Map<string, PreparedPswapReclaim>(),
              filledOrderIds: new Set<string>()
            };
          // The client build is an await, and on the inline path it can be the long one
          // (a genesis fetch against a parked node). If this hold was evicted while it
          // ran, the mutex is already released and a successor may be inside the client
          // — so every proxy call below would be an UNMUTEXED inline WASM call, which is
          // the double borrow the lock exists to prevent. Same guard, same reason, as the
          // idle loop's sync and the guardian pipeline's stages.
          // Re-checked before every WASM call below, not only here. The build is the
          // longest parking await but it is not the only one: `getConsumableNotes` and
          // `getAccount` are themselves capable of parking on the inline path, and an
          // eviction during any of them releases the mutex while THIS callback carries on
          // to the next call. One guard at the top only covers the first of five.
          const stillOurs = (where: string, step?: string): void => {
            if (getCurrentWasmLockHold() === hold) return;
            throw new WasmClientPoisonedError(
              'watchdog',
              new Error(`sync note read abandoned ${where}${step ? `, ${step}` : ''}`)
            );
          };
          stillOurs('after the client build');

          // Read consumable notes as DTOs (issue #260, slice 4). The reclaim gate
          // + per-note reduction ran inside the client's realm — OFFSCREEN when the
          // flag is on, so the gate uses the sync-running realm's height instead of
          // a stale SW-inline one. Swap-order lineage inside classifySwapOrderNotes
          // now routes through the proxy too (slice 7a), so it no longer needs `client`.
          const rawNotes = await midenClientProxy.getConsumableNotes(accountPubKey, step =>
            stillOurs('inside the consumable-note read', step)
          );
          stillOurs('after the consumable-note read');
          // Notes the pre-confirm dry-run imported to simulate a not-yet-approved
          // custom transaction — hidden from the claimable UI until the user
          // confirms (or forever, if they cancel). See note-quarantine.ts.
          const quarantined = await getQuarantinedNoteIds();
          // The quarantine read is Dexie, not WASM — but it is still an await, and the
          // watchdog does not pause for it, so the check has to sit between it and the
          // next WASM call rather than before it.
          //
          // Not independently falsifiable from outside, and deliberately kept anyway: with
          // no open swap orders the classification issues no WASM calls, so the next guard
          // catches the same eviction one await later, and the site string only travels in
          // the error's `cause`, which `WasmClientPoisonedError` does not render. What it
          // buys is the window where the user DOES have open orders — covered by the
          // classifier's own per-order guard — plus an accurate attribution when it fires.
          stillOurs('after the quarantine read');
          // A locked lap settles nothing (below), so it builds no zero-fill reclaim request it would throw away.
          const settlementSnapshot = await classifySwapSettlementSnapshot(
            rawNotes,
            accountPubKey,
            swapOrderRows,
            hold,
            settlementNowSeconds,
            isUnlocked(store.getState())
          );
          const { classified: swapOrders, zeroFillReclaims, filledOrderIds } = settlementSnapshot;
          refusedRecoveredOrders = settlementSnapshot.refusedRecoveredOrders;
          stillOurs('after the swap-order lineage read');
          // Inclusion block of each note, dated once this hold has released the client (below).
          const noteBlocks = new Map<string, number>();
          const notes: SerializedConsumableNote[] = rawNotes
            .map((note): SerializedConsumableNote | null => {
              // Partial (metadata-less) notes have no ID yet and cannot be
              // consumed — skip until sync completes them.
              const noteId = note.noteId;
              if (!noteId) return null;
              if (quarantined.has(noteId)) return null;
              // Only the first fungible asset is surfaced (unchanged); an empty
              // asset set means the note can't be displayed — skip it.
              const firstAsset = note.assets[0];
              if (!firstAsset) return null;
              if (note.blockNum !== undefined) noteBlocks.set(noteId, note.blockNum);
              return {
                id: noteId,
                faucetId: firstAsset.faucetId,
                amountBaseUnits: firstAsset.amount,
                senderAddress: note.senderAccountId ?? '',
                noteType: note.noteType !== undefined ? toNoteTypeString(note.noteType) : 'unknown',
                recallableAtMs: note.recallableAtMs,
                standardPayment: note.standardPayment,
                peerSwapPayback: isPeerSwapPayback(note, ownSwapOrderIds) ? true : undefined,
                carriesMoreAssets: note.assets.length > 1,
                swapOrder: swapOrders.get(noteId)
              };
            })
            // Only this account's notes reach the claim list, the notifications and the
            // auto-consume pass below: another trader's PSWAP order on a tracked pair tag
            // is consumable by anyone, and is not a payment to this account (#2118).
            .filter((note): note is SerializedConsumableNote => note !== null && isOwnClaimableNote(note));

          const finishSnapshot = beginBalanceSnapshot();
          const vault = await midenClientProxy.getBalanceVaultSnapshot(accountPubKey, step =>
            stillOurs('inside the balance vault read', step)
          );
          stillOurs('after the balance vault read');
          if (!vault && store.getState().accounts.some(entry => sameWalletAccountId(entry.publicKey, accountPubKey))) {
            await markWalletStorageUnavailable('account_missing_in_store');
            throw new WalletStorageUnavailableError();
          }

          return {
            parsedNotes: notes,
            vaultAssets: vault?.vaultAssets ?? [],
            noteBlocks,
            balanceSnapshot: finishSnapshot(vault?.accountNonce),
            zeroFillReclaims,
            filledOrderIds
          };
        },
        {
          label: 'sw-notes-read',
          queueKind: 'note-refresh',
          ...(inlineWasm ? { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS } : {})
        }
      ).catch((err: unknown) => {
        observeWalletStorageError(err, 'sdk_indexeddb_failure', { site: 'sync_notes_read' });
        // A zero-fill build this hold's eviction abandoned books its own key; no other failure of the read is booked.
        noteZeroFillBuildHoldFailure(notesReadHold, err);
        throw err;
      });
      const { parsedNotes, vaultAssets, noteBlocks, balanceSnapshot, zeroFillReclaims, filledOrderIds } = notesRead;

      // A recovered order whose cancel the hold refused is asked about on the node now that the hold is released, here
      // as well as on a page: only an open page closed a spent one, so this realm rebuilt its cancel every lap (#1487).
      // Fired and forgotten like the delivery sweep: bounded node reads the lap need not wait for.
      void checkRefusedRecoveredOrders(refusedRecoveredOrders);
      // A private payback or remainder the SDK stored as Unverified is never consumable until it is verified. The pass
      // takes a short hold of its own after this one, throttles itself and never rejects.
      verifyStuckSwapNotes(swapOrderRows);
      // A private order restored from the encrypted backup has no SDK lineage here: its paybacks are rebuilt from the
      // backed-up order note and the node. Only runs while unlocked because import retains recovery notes in the vault.
      if (isUnlocked(store.getState())) {
        recoverPrivateSwapPaybacks(accountPubKey, undefined, () => isUnlocked(store.getState()));
      }

      // Receive dates from the notes' inclusion blocks, read alongside the metadata below (RPC, outside lock).
      const blockTimesRead = getBlockTimestamps([...noteBlocks.values()], notesScope);

      // Fetch metadata for all faucets in parallel (RPC, outside lock — no WASM needed)
      // Collect all unique faucet IDs from both notes and vault assets
      const allFaucetIds = new Set([...parsedNotes.map(n => n.faucetId), ...vaultAssets.map(a => a.faucetId)]);

      const metadataCache: Record<
        string,
        { decimals: number; symbol: string; name: string; description?: string; scaleIsUnknown?: boolean }
      > = {};
      await Promise.all(
        [...allFaucetIds].map(async faucetId => {
          try {
            const metadata = await fetchTokenMetadata(faucetId);
            metadataCache[faucetId] = {
              decimals: metadata.decimals,
              symbol: metadata.symbol,
              name: metadata.name,
              description: metadata.description,
              scaleIsUnknown: metadata.scaleIsUnknown
            };
          } catch {}
        })
      );

      // Attach metadata to notes
      for (const note of parsedNotes) {
        if (metadataCache[note.faucetId]) {
          note.metadata = metadataCache[note.faucetId];
        }
      }

      const blockTimes = await blockTimesRead;
      for (const note of parsedNotes) {
        const block = noteBlocks.get(note.id);
        if (block !== undefined) note.receivedAt = blockTimes.get(block);
      }

      // Attach metadata to vault assets
      for (const asset of vaultAssets) {
        if (metadataCache[asset.faucetId]) {
          asset.metadata = metadataCache[asset.faucetId];
        }
      }

      // Always update seenNoteIds for background dedup consistency. Every
      // note id goes into the seen set — including swap-managed ones —
      // otherwise a transient classification failure (note untagged for one
      // cycle) makes an already-known note look brand new. Swap-managed
      // auto-consume notes are excluded only from the notification below.
      // Native-asset (MIDEN) note auto-consume — the background counterpart to the
      // frontend NativeNoteAutoConsumeManager (mobile/desktop). Resolve eligibility
      // here so the "click to claim" notification below can exclude notes we are about
      // to auto-consume; the actual consume is enqueued after the swap block. The SW has
      // no localStorage, so the toggle is read from the platform KV mirror — and only
      // once the popup has mirrored the user's REAL settings (areBackgroundSettingsMirrored),
      // so we never act on read-miss defaults for a user who opted out of auto-consume or
      // remote proving (the frontend still covers the app-open case in the meantime).
      let nativeAutoConsumeNotes: ConsumableNote[] = [];
      // Native notes a claim or a dApp transaction already holds are no transfer to accept, so they raise no "click to
      // claim" prompt (the frontend's `excludeAutoManagedNotes` rule). Read by the pass below, so only while it runs.
      let heldNativeNoteIds: string[] = [];
      // Hoisted alongside the notes because the enqueue below needs it too: isolation
      // gives a note its own transaction, and only the fee can say whether that note is
      // worth one on its own. See `initiateConsumeNotesTransaction`.
      let nativeAutoConsumeBaseFee: number | null = null;
      try {
        if (
          !isRotationPendingAccount(accountPubKey) &&
          (await areBackgroundSettingsMirrored()) &&
          (await isAutoConsumeEnabledAsync())
        ) {
          const nativeFaucetId = await getNativeAssetId();
          if (nativeFaucetId) {
            // Notes already held by a consume or a dApp transaction (live, or awaiting its verdict) are
            // excluded BEFORE the value check, because the enqueue below drops exactly those at its
            // dedup gate -- so counting them measured a set larger than the one that
            // gets claimed. Chain-sync lag keeps a consumed note visible for a lap or
            // two, which makes this the steady state rather than an edge case: a lone
            // newly-arrived dust note rode in on the in-flight batch's value and was
            // then claimed by itself for a full fee. A dApp transaction's carried notes are listed
            // the lap after its confirm releases their quarantine, and a claim of one raced it.
            const notesBeingClaimed = new Set((await getNoteHoldingTransactions(accountPubKey)).flatMap(heldNoteIdsOf));
            // Faucet filter FIRST, and BEFORE the fee is read. `getClaimFloorBaseFee`
            // returns a cached value instantly but falls through to an RPC round trip
            // while the fee is still unknown -- which against a parked node is every
            // lap, for the full timeout, on the sync critical path. Nothing downstream
            // needs the fee unless there is something to claim, and the overwhelmingly
            // common case is nothing to claim.
            //
            // The frontend applies the same rule to live notes in `selectAutoConsumeBatch`
            // (front/auto-managed-notes.ts), which also decides what its claim prompts
            // leave out; change the two together. Both callers skip a rotation-pending
            // account, as this pass does above.
            const nativeNotes = parsedNotes.filter(n => n.faucetId === nativeFaucetId && !n.swapOrder);
            heldNativeNoteIds = nativeNotes.filter(n => notesBeingClaimed.has(n.id)).map(n => n.id);
            // Only a standard payment (P2ID or P2IDE) is claimed unattended. The consumable
            // list also holds other traders' public PSWAP orders on a pair tag the account
            // still tracks, and consuming one fills that order from this account's balance
            // (#2118). A note with no flag is not claimed. A payback of a PSWAP order that this device did not place
            // is not claimed here: only the device that placed the order claims it unattended, so two devices of one
            // account do not claim the same payback (the rule of `isUnattendedNativeNote` in the frontend).
            const candidates = nativeNotes.filter(
              n => !notesBeingClaimed.has(n.id) && n.standardPayment === true && n.peerSwapPayback !== true
            );
            // A claim worth no more than its own fee costs the user money to collect.
            // This pass is unattended, so the wallet must not do that on their behalf;
            // while the fee is unknown it claims nothing and the notes are announced as
            // transfers to accept. Measured on the BATCH TOTAL because these are claimed
            // as one transaction paying one fee (see the batch call below) -- judged per
            // note, twenty notes worth 5x the base fee each were all refused despite
            // totalling 100x.
            nativeAutoConsumeBaseFee = candidates.length > 0 ? await getClaimFloorBaseFee() : null;
            noteUnknownClaimFloor(`sync:${accountPubKey}`, nativeAutoConsumeBaseFee, candidates.length > 0);
            if (
              candidates.length > 0 &&
              isWorthClaiming(totalClaimableAmount(candidates.map(n => n.amountBaseUnits)), nativeAutoConsumeBaseFee)
            ) {
              nativeAutoConsumeNotes = candidates.map(n => {
                const type: ConsumableNote['type'] =
                  n.noteType === NoteTypeEnum.Public || n.noteType === NoteTypeEnum.Private ? n.noteType : 'unknown';
                return {
                  id: n.id,
                  faucetId: n.faucetId,
                  amount: n.amountBaseUnits,
                  senderAddress: n.senderAddress,
                  carriesMoreAssets: n.carriesMoreAssets,
                  isBeingClaimed: false,
                  type,
                  swapOrder: undefined,
                  // The queue refuses an auto-consume of a note that is not this account's.
                  standardPayment: n.standardPayment
                };
              });
            }
          }
        }
      } catch (err) {
        console.warn('[native-auto-consume] eligibility check failed', err);
      }

      const managedAutoConsumeIds = new Set([
        ...parsedNotes
          .filter(n => n.swapOrder && (n.swapOrder.role === 'tip' || n.swapOrder.autoConsume !== false))
          .map(n => n.id),
        ...nativeAutoConsumeNotes.map(n => n.id),
        ...heldNativeNoteIds
      ]);
      // A payback of a swap that another device placed is held back from the claim list for a time
      // (`isHeldBackPeerSwapPayback`). It is not recorded as seen while held, so it is announced only if it is still
      // unclaimed when the hold ends.
      const announceable = parsedNotes.filter(n => !isHeldBackPeerSwapPayback(n));
      const newIds = (await mergeAndPersistSeenNoteIds(announceable.map(n => n.id))).filter(
        id => !managedAutoConsumeIds.has(id)
      );

      // Write sync data to chrome.storage.local — the reliable data channel.
      // The popup polls it every 3s (useExtensionClaimableNotes); the stamp is what tells
      // a new successful sync apart from an otherwise identical write.
      const syncData: SyncData = {
        notes: parsedNotes,
        vaultAssets,
        accountPublicKey: accountPubKey,
        balanceSnapshot,
        syncedAt: syncSucceededAt ?? lastPublishedSyncAt
      };
      try {
        // Use the webextension-polyfill `browser` (already imported for alarms)
        // rather than raw `chrome.*`: on the Firefox/MV2 build `chrome.storage`
        // is callback-based and would resolve the await immediately without ever
        // rejecting, so `await chrome.storage…set` there is effectively still
        // fire-and-forget. `browser` gives promise + error semantics on both.
        await browser.storage.local.set({
          miden_cached_consumable_notes: parsedNotes,
          miden_sync_data: syncData,
          [SIDEBAR_SYNC_VAULT_KEY]: sidebarVaultProof(syncData)
        });
        lastPublishedSyncAt = syncData.syncedAt;
      } catch (err) {
        // A failed write (quota exceeded, storage unavailable) must not be
        // swallowed silently: frontends read this cache, so on failure they keep
        // the previous data until the next sync retries the write. Log it. The
        // SyncCompleted signal below still fires — it only clears the sync
        // indicator (the data itself is read from storage), so gating it would
        // just hang that indicator without making the data any fresher.
        console.warn('[SyncManager] Failed to persist sync data to local storage:', err);
      }

      // Broadcast bare SyncCompleted as a signal (data is in chrome.storage.local)
      try {
        intercom.broadcast({ type: WalletMessageType.SyncCompleted });
      } catch {
        // No frontends connected — that's fine
      }

      if (!intercom.hasClients() && newIds.length > 0) {
        // No popup open and new notes arrived — show desktop notification
        const title = getMessage('noteReceivedTitle') || 'You have an incoming transfer';
        const message =
          newIds.length === 1
            ? getMessage('noteReceivedClickToClaim') || 'Click to review and accept it'
            : getMessage('noteReceivedMultiple', { count: String(newIds.length) }) ||
              `You have ${newIds.length} new transfers to accept`;
        showBackgroundNotification(title, message, 'miden-note-received');
      }

      // Reuse the notes classified above under Lock 2 — re-running
      // settleSwapOrders here would repeat the consumable-notes read and all
      // lineage lookups under a fresh WASM lock for no new information.
      const managedNotes: ConsumableNote[] = parsedNotes.flatMap(n => {
        if (!n.swapOrder) return [];
        const type: ConsumableNote['type'] =
          n.noteType === NoteTypeEnum.Public || n.noteType === NoteTypeEnum.Private ? n.noteType : 'unknown';
        return [
          {
            id: n.id,
            faucetId: n.faucetId,
            amount: n.amountBaseUnits,
            senderAddress: n.senderAddress,
            carriesMoreAssets: n.carriesMoreAssets,
            isBeingClaimed: false,
            type,
            swapOrder: { ...n.swapOrder, autoConsume: n.swapOrder.autoConsume ?? true }
          }
        ];
      });
      // Gate on orders, not notes: an order with no consumable notes left may
      // still need its settlement stamp repaired inside reconcile.
      //
      // And only while the vault is unlocked, for the reason the native enqueue below gives: a locked worker cannot
      // sign a settlement claim either. The notes stay swap-managed, and the first lap after unlock settles them; the
      // stamps reconcile writes, which only label the order, wait for that lap too.
      if (swapOrderRows.length > 0 && isUnlocked(store.getState())) {
        try {
          // The user's CURRENT delegated-proving choice, read from the mirrored setting as the native enqueue
          // below reads it, not the choice frozen on the swap row when the order was placed (#1644): a
          // settlement claim proved on the device because the order predates the toggle is what overran the
          // write deadline. A published mirror uses that read, including its absent-key default. While the
          // marker is false, a missing delegate key leaves the order's choice, and any present or unusable
          // delegate mirror selects local proving.
          let settlementDelegate: boolean | undefined;
          if (await areBackgroundSettingsMirrored()) {
            settlementDelegate = await isDelegateProofEnabledAsync();
          } else {
            const present = await readMirroredDelegateProof();
            settlementDelegate = present === undefined ? undefined : false;
          }
          const settlement = await reconcileSwapOrderNotes(
            accountPubKey,
            managedNotes,
            settlementDelegate,
            settlementNowSeconds,
            swapOrderRows,
            zeroFillReclaims,
            // Asked by the queue right before each claim row, so a lock landing while reconcile awaits queues none.
            () => isUnlocked(store.getState()),
            filledOrderIds
          );
          if (settlement.queuedTransactionIds.length > 0) {
            const { startTransactionProcessing } = await import('./transaction-processor');
            startTransactionProcessing().catch(err => console.warn('[swap-settlement] processing failed', err));
          }
        } catch (err) {
          console.warn('[swap-settlement] reconcile failed', err);
        }
      }

      // Enqueue the native-note auto-consume computed above (after swap so swap-managed
      // native notes are already excluded by the `!swapOrder` filter). ONE consume tx for
      // the whole batch, matching the Home-page consumer — see the note below on why the
      // batch is preferred and what the per-note fallback does. Dedup + backoff live
      // inside the initiate helpers, so a repeated ~30s tick never spawns duplicate rows.
      // Proving follows the user's delegated/local setting via the SW-readable mirror —
      // like every other proving path in the wallet.
      //
      // Only while the vault is unlocked: a locked worker cannot sign the claim, so its row would only be deferred
      // until it expired as a failure, reported and notified for a claim the user never started. The note stays
      // auto-consume's (the prompt above still leaves it out) and the first lap after unlock queues it.
      if (nativeAutoConsumeNotes.length > 0 && isUnlocked(store.getState())) {
        try {
          const delegate = await isDelegateProofEnabledAsync();
          // The queue asks this right before each row it writes, after every await of the lap, so a lock that landed
          // since the gate above queues nothing. A lock refuses every note alike, so it ends the pass rather than
          // falling back note by note.
          const canSign = () => isUnlocked(store.getState());
          // ONE transaction per batch: each consume pays its own fee, so a backlog
          // claimed note-by-note charges N fees for what settles in one. A Miden tx is
          // atomic, so a single un-consumable note fails the whole batch; the `true`
          // argument isolates it on the following enqueue, so it cannot drag its healthy
          // mates into the shared row's #215 backoff. NOT the catch below -- this call is
          // a queue write and the real failure happens later, at generation time.
          //
          // A pile over MAX_NOTES_PER_UNATTENDED_CLAIM is several batches (#1644): a
          // consume proves every input note, and one that proves for longer than the
          // extension's write deadline never submits, however often it retries. Each
          // batch pays its own fee, so each is measured against the floor on its own;
          // the whole pile was measured together above, which only a single batch
          // inherits. A batch below the floor waits for more notes, as the pile did.
          const batches = chunkAutoConsumeBatch(nativeAutoConsumeNotes, nativeAutoConsumeBaseFee);
          const batchedNotes = batches.reduce((count, batch) => count + batch.length, 0);
          let feeRefusedNotes = 0;
          for (const batch of batches) {
            try {
              await initiateConsumeNotesTransaction(
                accountPubKey,
                batch,
                delegate,
                false,
                true,
                nativeAutoConsumeBaseFee,
                'auto_consume',
                canSign
              );
            } catch (batchErr) {
              if (batchErr instanceof ClaimFeeRefusedError) {
                console.debug('[native-auto-consume] batch waiting for fee funding', batchErr);
                feeRefusedNotes += batch.length;
                continue;
              }
              if (!canSign()) throw batchErr;
              console.warn('[native-auto-consume] batch enqueue failed, falling back to per-note enqueue', batchErr);
              for (const note of batch) {
                try {
                  await initiateConsumeTransaction(
                    accountPubKey,
                    note,
                    delegate,
                    false,
                    'auto_consume',
                    canSign,
                    nativeAutoConsumeBaseFee
                  );
                } catch (noteErr) {
                  if (noteErr instanceof ClaimFeeRefusedError) {
                    console.debug('[native-auto-consume] note waiting for fee funding', note.id, noteErr);
                    feeRefusedNotes += 1;
                    continue;
                  }
                  if (!canSign()) throw noteErr;
                  console.warn('[native-auto-consume] enqueue failed for note', note.id, noteErr);
                }
              }
            }
          }
          if (feeRefusedNotes === batchedNotes) return;
          const { startTransactionProcessing } = await import('./transaction-processor');
          startTransactionProcessing().catch(err => console.warn('[native-auto-consume] processing failed', err));
        } catch (err) {
          console.warn('[native-auto-consume] native pass failed', err);
        }
      }
    } else {
      // No account — broadcast bare SyncCompleted (just sync status)
      try {
        intercom.broadcast({ type: WalletMessageType.SyncCompleted });
      } catch {
        // No frontends connected — that's fine
      }
    }
  } catch (err) {
    console.warn('[SyncManager] Sync error:', err);
    // Always broadcast SyncCompleted so frontends don't get stuck waiting.
    try {
      getIntercom()!.broadcast({ type: WalletMessageType.SyncCompleted });
    } catch {
      // No frontends connected
    }
  }
}

function broadcastSyncCompleted(): void {
  try {
    getIntercom()!.broadcast({ type: WalletMessageType.SyncCompleted });
  } catch {
    // No frontends connected
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Sync timeout')), ms);
    promise.then(
      val => {
        clearTimeout(timer);
        resolve(val);
      },
      err => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export function setupSyncManager(): void {
  // Background sync alarm. Requests 30s but Chrome clamps to 1min in production.
  // Primary sync (3s) is driven by frontend SyncRequest when popup is open.
  browser.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });

  // NOTE: The alarm listener is registered at the top level of background.ts
  // (Chrome MV3 requires synchronous registration to catch events that wake the SW).

  // Run an initial sync immediately
  doSync().catch(err => console.warn('[SyncManager] Initial sync error:', err));
}
