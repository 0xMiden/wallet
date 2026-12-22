import {
  FUSED_SYNC_PROBE_INTERVAL_MS,
  MAX_CONSECUTIVE_ABANDONED_PROBES,
  MAX_CONSECUTIVE_WATCHDOG_EVICTIONS,
  monotonicNowMs
} from 'lib/miden/sync-backoff';
import { canonicalGuardianEndpoint } from 'lib/settings/helpers';

import { isPipelineKillLink, isRealmIntactAbort } from '../sdk/sdk-error-code';
import { isSyncWatchdogEviction } from '../sdk/wasm-client-poison';

/**
 * The automatic WASM probes this realm runs on a timer, each identified by the same
 * string it passes as its hold `label` so a fuse entry and an eviction record name the
 * same thing.
 *
 * Every one of them is a hold that (a) runs unattended on a cadence, (b) rebuilds the
 * client when the slot is empty — which after any eviction it is — and so (c) can park
 * on the node that just refused to answer, poisoning and leaking a client per lap. They
 * are exactly the population the fuse exists to throttle.
 *
 * The guardian key carries the ACCOUNT, because `syncGuardianAccounts` loops over every
 * guardian account and each talks to its own guardian endpoint. Keying them together was
 * the same defeat-by-ordering this ledger was split up to fix, one level down: a healthy
 * sibling's success wiped the parked account's evidence within the same lap, so the
 * threshold was unreachable and a guardian wallet parked and leaked a client every two
 * minutes forever. Guardian is the wallet's DEFAULT account type, so that path is the
 * likeliest one in the product, not a corner.
 *
 * `swap-zero-fill-build` names a call, not a hold: the zero-fill PSWAP cancel-request build inside the
 * `swap-settlement` hold and the service worker's `sw-notes-read` hold. The claimable-notes poll never makes that node
 * call, so the build parks independently of the note read it shares those holds with.
 */
export type SyncFuseKey =
  | 'idle-sync'
  | 'claimable-notes'
  | 'balances'
  | 'note-import'
  | 'note-delivery'
  | 'note-delivery-receipt'
  | 'swap-order-tracking'
  | 'swap-zero-fill-build'
  // The import that verifies an Unverified swap payback or remainder: a block-header read the note poll never makes.
  | 'swap-note-verify'
  // The import of the paybacks rebuilt for a private order restored from the encrypted backup.
  | 'swap-payback-recover'
  // Shared by the badge issuer's commit and swap verdict holds: one client asking one node.
  | 'badge-verdict'
  // Rewards engine on-chain verification hold.
  | 'rewards-verdict'
  | `pending-rotation-recheck:${string}`
  | `guardian-sync:${string}`
  | `guardian-drift:${string}`
  | `guardian-adopt:${string}`
  | `guardian-self-heal:${string}`;

/**
 * The fuse key for one guardian account's sync probe.
 *
 * Carries the ENDPOINT as well as the account, on the same principle as
 * {@link clearSyncFuseForEndpointChange}: every conclusion in this ledger is about one
 * node, and repointing an account at a different guardian makes the old conclusion
 * meaningless. Folding it into the key invalidates that evidence by construction — there
 * is no clear-on-change hook to remember, and no way for a lit fuse to keep a
 * freshly-repointed account quiet for the next half hour.
 */
export const guardianSyncFuseKey = (accountPublicKey: string, guardianEndpoint: string): SyncFuseKey =>
  `guardian-sync:${accountPublicKey}@${canonicalGuardianEndpoint(guardianEndpoint)}`;

/**
 * The fuse key for one guardian account's DRIFT reconciliation probe.
 *
 * Separate from `guardianSyncFuseKey` on both halves of the granularity rule. It is a
 * different SUBJECT: drift's hold reads the local WASM account, while the sync key
 * gates a round trip to the operator, so folding them together let a wedged client
 * silence a healthy operator and vice versa. And it needs a different GATE: drift runs
 * deliberately ahead of the sync fuse - a repaired pointer changes the endpoint, so
 * drift is that fuse's own exit ramp and must not sit behind it - which left drift
 * feeding a ledger it could never consult. Since its eviction stops the whole pass,
 * one account's parked drift read then starved every other guardian account
 * indefinitely, with no observation left that could clear the fuse. With a key of its
 * own, drift is skipped after the usual evidence and the pass gets past it.
 *
 * Carries no endpoint: drift's probe is not addressed to the operator, so there is
 * nothing an endpoint change would invalidate. `clearSyncFuseForEndpointChange` still
 * drops it with everything else, because the NODE it reads against did change.
 *
 * PER ACCOUNT even though drift's hold reads the realm's single local client, so the
 * thing that parks is arguably realm-wide and N accounts now cost N x
 * MAX_CONSECUTIVE_WATCHDOG_EVICTIONS parks rather than one set. That cost is real and
 * it is the right trade: a realm-wide key reintroduces the cross-account erasure this
 * whole ledger was split up to end, because drift runs for EVERY guardian account on
 * every lap and the pass is sequential - a healthy account's success would zero what a
 * parked account had accumulated, within the same lap, forever. The failure mode of
 * "too coarse" is that the fuse never lights at all and the wallet parks and leaks a
 * client every lap indefinitely; the failure mode of "too fine" is that a key cannot
 * accumulate enough evidence, and that one does not apply here, since each account's
 * drift probe runs on every lap. Bounded extra cost beats an unreachable threshold.
 */
export const guardianDriftFuseKey = (accountPublicKey: string): SyncFuseKey => `guardian-drift:${accountPublicKey}`;

/**
 * The fuse key for one guardian account's PENDING-ROTATION RECHECK probe.
 *
 * Carries the account for the same reason `guardianSyncFuseKey` does, and it was a bare
 * literal first - which put the defeat-by-ordering one level up from the one that
 * splitting this ledger fixed. The recheck aggregates its per-row outcomes and books
 * once, but the function runs PER ACCOUNT, so "once" is once per account: with a healthy
 * account and a parked one in the same list, the healthy one's `noteSyncSuccess` erased
 * the parked one's eviction on every lap and the threshold was unreachable. The
 * aggregation comment claimed to have fixed the cross-account case; only a keyed ledger
 * can.
 *
 * Carries no endpoint, unlike the sync key: this probe reads the NODE about a
 * transaction hash, never the operator - which is also why it runs ahead of the sync
 * fuse and the 429 cooldown. `clearSyncFuseForEndpointChange` still drops it, because
 * the node it reads against is what changed.
 */
export const pendingRotationRecheckFuseKey = (accountPublicKey: string): SyncFuseKey =>
  `pending-rotation-recheck:${accountPublicKey}`;

/**
 * The fuse key for the self-heal's adopt from the guardian a landed switch left behind (#1233): the
 * hold label that adopt passes, and account plus endpoint because the heal loops the accounts in
 * sequence and each names its own previous guardian.
 */
export const guardianAdoptFuseKey = (accountPublicKey: string, previousGuardianEndpoint: string): SyncFuseKey =>
  `guardian-adopt:${accountPublicKey}@${canonicalGuardianEndpoint(previousGuardianEndpoint)}`;

/**
 * The fuse key for one account's guardian self-heals (#1233). Both heals share it, and so does the
 * pending-activation finisher that runs the cold one: they are exclusive arms of one lap for the same
 * account and endpoint, and park on the same node sync. Not the account's sync key, whose 401 is
 * booked as a non-eviction failure in the same lap and would withdraw the heal's evidence.
 */
export const guardianSelfHealFuseKey = (accountPublicKey: string, guardianEndpoint: string): SyncFuseKey =>
  `guardian-self-heal:${accountPublicKey}@${canonicalGuardianEndpoint(guardianEndpoint)}`;

/**
 * A failure slower than this held the realm's WASM lock long enough to count as a park: the worst
 * unpaused lock share stays near 17% while quick errors retry on their usual cadence.
 */
export const PARKED_SYNC_FAILURE_MS = 10_000;

interface FuseEntry {
  evictions: number;
  // Counted SEPARATELY from evictions, never folded in. The two answer different
  // questions, and either one zeroing the other rebuilds the 0 to 1 to 0 oscillation
  // that made both thresholds unreachable. See `noteAbandonedSyncProbe`.
  abandons: number;
  fusedUntilMs: number | null;
}

/**
 * The sync fuse (#777): per-probe evidence that this realm's WASM client is PARKED, and
 * the standing deadline that evidence buys.
 *
 * Module-scoped, and in a module of its own rather than inside `useSyncTrigger`, because
 * what it records belongs to the REALM's client — the dead in-flight call lives in the
 * SDK's module-level map — and four different timers drive a hold against that one
 * client. The hook's loop is merely the loudest.
 *
 * KEYED PER PROBE, which is the correction that makes the shared ledger actually work.
 * A single counter looked right and was defeated by ordering: `useSyncTrigger` clears
 * the ledger on every healthy chain sync and only THEN fires guardian sync, so against a
 * healthy node with a parked guardian the count oscillated 0 → 1 → 0 forever and the
 * threshold was unreachable. The wallet kept paying a two-minute app-wide park and a
 * leaked client every lap, indefinitely — the precise outcome sharing the ledger was
 * supposed to end. Evidence is therefore withdrawn only by a success on the SAME probe:
 * one probe reaching the node says nothing about another probe's parked call, and both
 * facts have to be able to coexist.
 *
 * "Probe" means the narrowest thing that can park INDEPENDENTLY, which is why the
 * guardian key carries the account: two guardian accounts have two endpoints, and one
 * answering says nothing about the other. Getting that granularity wrong in either
 * direction has the same cost — too coarse and a healthy sibling erases the parked one's
 * evidence every lap (the bug above), too fine and no key ever accumulates enough.
 *
 * The state survives remounts on purpose. The hook's effect is rebuilt on every `status`
 * transition, so an idle auto-lock followed by an unlock used to throw the evidence away
 * and hand a provably parked realm back the 3s cadence, plus four more two-minute
 * evictions to re-earn a conclusion it had already reached. The breaker's state stays
 * effect-scoped, and that asymmetry is the point: a remount there legitimately means the
 * user came back and a node outage may well be over, whereas a remount tells you nothing
 * at all about a call parked in a module the remount did not touch.
 *
 * A standing deadline rather than a flag plus the breaker's window, because the two must
 * not share one field: while fused, any single non-watchdog failure re-entered the
 * breaker's arm and overwrote the fused deadline with a window at most a fifth as long,
 * so one offline blip mid-fuse cost the user the whole cadence. Kept separate, each
 * consumer waits for the later of the two.
 */
const ledger = new Map<SyncFuseKey, FuseEntry>();

const entryFor = (key: SyncFuseKey): FuseEntry => {
  const existing = ledger.get(key);
  if (existing) return existing;
  const fresh: FuseEntry = { evictions: 0, abandons: 0, fusedUntilMs: null };
  ledger.set(key, fresh);
  return fresh;
};

/** This probe's fused deadline, or null when its fuse has not blown. */
export function syncFuseUntilMs(key: SyncFuseKey): number | null {
  return ledger.get(key)?.fusedUntilMs ?? null;
}

/**
 * True while this probe is fused and its current window has not run out.
 *
 * The gate for a probe that has no scheduler of its own to stretch — an SWR poll, or the
 * guardian sync the idle loop fires and forgets. Without it a lit fuse bought nothing:
 * the fired-and-forgotten guardian sync started a fresh two-minute park on the very next
 * tick after the eviction, and the SWR polls kept doing so every five seconds.
 */
export function isSyncFused(key: SyncFuseKey): boolean {
  const until = syncFuseUntilMs(key);
  return until !== null && until - monotonicNowMs() > 0;
}

/**
 * A hold taken by this probe was evicted by the watchdog.
 *
 * The one failure that proves the realm's call is unrecoverable rather than merely
 * failing: the node accepted the request and never answered, and the SDK will hand the
 * same dead promise to every later probe, so replacing the client cannot reach it.
 */
export function noteSyncWatchdogEviction(key: SyncFuseKey): void {
  const entry = entryFor(key);
  entry.evictions++;
  if (entry.evictions < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS) return;
  if (entry.fusedUntilMs === null) {
    console.warn(
      `[sync-fuse] ${entry.evictions} consecutive watchdog evictions of '${key}' — the realm's call is ` +
        'parked and replacing the client cannot reach it; dropping automatic probes to one per ' +
        `${Math.round(FUSED_SYNC_PROBE_INTERVAL_MS / 60_000)} min until one succeeds (#777)`
    );
  }
  // Re-armed after EVERY qualifying failure while the evidence stands, not only after
  // the eviction that lit the fuse. "One probe per 30 min until one succeeds" is the
  // contract, and a probe that fails some other way has not succeeded — arming only on
  // the eviction let the deadline expire and the consumer fall back to its much shorter
  // ordinary interval.
  //
  // A DEADLINE rather than a per-run delay, for the same reason the breaker keeps one: a
  // tick the guards skip must serve out the wait, not restart it. As a per-run delay,
  // every skipped tick re-armed the full cadence, so a user who opened the send flow
  // while fused pushed their next probe out by another half hour each time.
  entry.fusedUntilMs = monotonicNowMs() + FUSED_SYNC_PROBE_INTERVAL_MS;
}

/**
 * A hold taken by this probe parked the realm's lock: a watchdog eviction, or a failure slower than
 * {@link PARKED_SYNC_FAILURE_MS}. Lights the fuse on the first one, for a probe that holds the lock
 * for another node's answer, so one park is already the cost the next lap would pay again. Otherwise
 * the rules of {@link noteSyncWatchdogEviction}: the same deadline, re-armed on every park, warned once.
 */
export function noteSyncParked(key: SyncFuseKey): void {
  const entry = entryFor(key);
  entry.evictions++;
  if (entry.fusedUntilMs === null) {
    console.warn(
      `[sync-fuse] '${key}' parked the realm's WASM lock; dropping it to one probe per ` +
        `${Math.round(FUSED_SYNC_PROBE_INTERVAL_MS / 60_000)} min until one succeeds (#1233)`
    );
  }
  entry.fusedUntilMs = monotonicNowMs() + FUSED_SYNC_PROBE_INTERVAL_MS;
}

/**
 * This probe failed for some reason OTHER than a watchdog eviction.
 *
 * Withdraws the evidence, but only before the fuse blows. Once lit, a non-eviction
 * failure is no proof the parked call recovered — only a SUCCESS is that — and zeroing
 * here meant one offline blip mid-fuse bought four fresh evictions, eight more minutes of
 * parked WASM, to re-reach a conclusion nothing had contradicted. While fused it instead
 * re-arms the deadline, for the "until one succeeds" reason above.
 */
export function noteNonEvictionSyncFailure(key: SyncFuseKey): void {
  const entry = entryFor(key);
  if (entry.fusedUntilMs === null) {
    entry.evictions = 0;
    // Both counts, because this is the one failure shape that proves the probe REACHED
    // the node: it neither parked nor trapped, so it breaks a run of either.
    entry.abandons = 0;
    return;
  }
  entry.fusedUntilMs = monotonicNowMs() + FUSED_SYNC_PROBE_INTERVAL_MS;
}

/**
 * This probe went through. The only thing that clears its fuse: it proves the call is
 * not parked after all, which is the one observation the fuse is waiting for.
 */
/**
 * This probe was ABANDONED rather than answered: it learned nothing about the node.
 *
 * The third outcome, and the ledger had only two. `noteNonEvictionSyncFailure` means
 * "the probe reached the node and the node failed us", which is why it may zero the
 * count: a failure that came back breaks a run of evictions. But two failure shapes
 * reach a caller carrying no information about the node at all, and routing either of
 * them through that function ERASED evidence instead of merely declining to add:
 *
 *   - a `realm-error` poison, i.e. a WASM trap in this realm. The abandoned call is
 *     still parked wherever it was; a trap says nothing about whether the node
 *     answered. `isSyncWatchdogEviction` is deliberately watchdog-only, so this
 *     landed in the "some other reason" arm and zeroed the count.
 *   - a local failure before any hold (a Dexie read, a dynamic import, a listener
 *     that threw), which is not the node's doing either.
 *
 * Zeroing on those is what made the loop-terminating `break`s unbounded over half of
 * their own trigger set. The breaks fire on ANY poison, and the per-probe fuse is
 * their only escape ramp; with a recurring realm-error eviction the count could never
 * reach `MAX_CONSECUTIVE_WATCHDOG_EVICTIONS`, so the pass aborted at the same account
 * on every lap and the guardian accounts after it were never synced again. Alternating
 * the two poison reasons was worse than either: 0 to 1 to 0 forever, the exact
 * unreachable threshold that keying this ledger per probe was written to end.
 *
 * So: re-arm a LIT fuse ("one probe per 30 min until one SUCCEEDS" is the contract,
 * and an abandoned probe has not succeeded), and on an UNLIT one add to a count of its
 * own. Never a success, never a withdrawal of the eviction count.
 *
 * A COUNT OF ITS OWN, because merely declining to erase fixed half the defect and left
 * the other half standing. The breaks fire on ANY poison and the fuse is their only
 * escape ramp, so a recurring trap still aborted the pass at the same account every lap
 * while that account's key sat at zero forever, unable to light the one thing that would
 * have skipped it. Folding traps into `evictions` is not the alternative: four of them
 * would then mute a healthy operator for half an hour on evidence about nothing but this
 * realm. So the count is separate and carries its own threshold, and NEITHER count
 * zeroes the other - that is the same oscillation described above, one level over.
 */
export function noteAbandonedSyncProbe(key: SyncFuseKey): void {
  const entry = entryFor(key);
  if (entry.fusedUntilMs !== null) {
    entry.fusedUntilMs = monotonicNowMs() + FUSED_SYNC_PROBE_INTERVAL_MS;
    return;
  }
  entry.abandons++;
  if (entry.abandons < MAX_CONSECUTIVE_ABANDONED_PROBES) return;
  console.warn(
    `[sync-fuse] ${entry.abandons} consecutive abandoned probes of '${key}' - the pass aborts here every ` +
      'lap and starves every probe behind it; dropping this one to a probe per ' +
      `${Math.round(FUSED_SYNC_PROBE_INTERVAL_MS / 60_000)} min so the rest can run (#800)`
  );
  entry.fusedUntilMs = monotonicNowMs() + FUSED_SYNC_PROBE_INTERVAL_MS;
}

/**
 * Book one failed probe against `key`, splitting on the only question the fuse asks. Every
 * probe that books its failures through here reads the same failure the same way.
 *
 * TWO DIFFERENT PREDICATES for two different decisions, and collapsing them into one
 * is the mistake this helper exists to make impossible. A caller's BREAK wants any
 * poison at all, because what makes continuing unsafe is that the mutex is already a
 * successor's - equally true of a trap. The FUSE wants watchdog evictions only: its
 * claim is "the node took our request and never answered, so replacing the client
 * cannot reach it", and a `realm-error` trap's client is replaced in milliseconds, so
 * it proves nothing about a parked node. Booked on the wide predicate, four traps
 * silenced a healthy operator for half an hour.
 *
 * THREE OUTCOMES, NOT TWO. A poison that is not a watchdog eviction, an offscreen kill,
 * or a call on a terminated client abandoned the probe without learning anything about
 * the node, so it must not zero the eviction evidence the way a returned failure does -
 * see `noteAbandonedSyncProbe` for why that left the loop-terminating breaks unbounded.
 * Any other failure must be REPORTED, not skipped: while unlit it withdraws the evidence
 * (so a producer that only ever adds would fuse permanently on the first four evictions
 * of its life), and while lit it re-arms the deadline (so "one probe per 30 min until
 * one SUCCEEDS" holds).
 *
 * And one that is no evidence at all: an abort that tore nothing down (`isRealmIntactAbort`,
 * an offscreen read failed on its own deadline while a critical op held the document). It
 * never reached the node and the realm runs on, so it goes to {@link noteLocalProbeFailure}
 * and only re-arms. Booked as abandoned, routine reads that lost a race against a write lit
 * the fuse on a healthy node.
 *
 * Reads `error` itself, not its cause chain, except for the intact-abort check, which walks
 * the chain as `isRealmIntactAbort` does. A caller that classifies through the chain hands
 * over the innermost killed-pipeline error it found there; a failure that never left the
 * realm goes to {@link noteLocalProbeFailure} instead.
 *
 * The idle-sync loop in `useSyncTrigger` does not book through here, on purpose: it keeps a
 * two-way split that counts a `realm-error` eviction toward its breaker's failure streak, so a
 * realm that traps on every sync is not probed every 3 s, and lets that eviction reset the
 * fuse's count like any other failure.
 */
export function noteProbeFailure(key: SyncFuseKey, error: unknown): void {
  if (isRealmIntactAbort(error)) noteLocalProbeFailure(key);
  else if (isSyncWatchdogEviction(error)) noteSyncWatchdogEviction(key);
  else if (isPipelineKillLink(error)) noteAbandonedSyncProbe(key);
  else noteNonEvictionSyncFailure(key);
}

/**
 * This probe failed without leaving the realm (a note this client's store lacks, a refusal
 * made before any request, a transport the client has disabled): the node neither answered
 * nor parked us, so the evidence is neither added to nor withdrawn. A window that is lit, or
 * lapsed with this as the probe it granted, is re-armed all the same: "one probe per window
 * until one SUCCEEDS" holds, and this one did not succeed.
 */
export function noteLocalProbeFailure(key: SyncFuseKey): void {
  const entry = ledger.get(key);
  if (!entry || entry.fusedUntilMs === null) return;
  entry.fusedUntilMs = monotonicNowMs() + FUSED_SYNC_PROBE_INTERVAL_MS;
}

export function noteSyncSuccess(key: SyncFuseKey): void {
  const entry = ledger.get(key);
  if (!entry) return;
  entry.evictions = 0;
  entry.abandons = 0;
  entry.fusedUntilMs = null;
}

/**
 * A user gesture buys this probe ONE immediate attempt through a lit fuse
 * (#788 follow-up: the dead-letter drain's Retry). The deadline is cleared so
 * the next automatic pass runs now, but the EVIDENCE stands: if the granted
 * probe parks again, the very next eviction re-lights the fuse rather than
 * starting a fresh evidence budget — a gesture is one probe, never a licence
 * to walk the realm back onto the fast cadence against a still-parked call.
 * Same philosophy as the idle loop's Retry exemption in #788.
 *
 * The deadline is EXPIRED rather than cleared, and the difference is the whole
 * contract. `null` is also how this ledger spells "not fused", and
 * `noteNonEvictionSyncFailure` reads exactly that field to decide whether to
 * withdraw the evidence — so nulling it here meant a granted probe that then
 * failed for any ordinary reason (a storage write, a client build) zeroed the
 * eviction count and disarmed the fuse outright, buying
 * `MAX_CONSECUTIVE_WATCHDOG_EVICTIONS` fresh two-minute parks to re-reach a
 * conclusion nothing had contradicted. An already-expired deadline reads as
 * unfused to `isSyncFused` — which is the one probe the gesture buys — while
 * every writer still sees a lit fuse and re-arms it.
 *
 * Which is exactly why an UNLIT fuse must be left alone rather than stamped
 * with an expired deadline. Writing one there says "fused, window over" about a
 * probe that never blew a fuse at all, and `noteNonEvictionSyncFailure` reads
 * that as a lit fuse and arms the full 30 min on the next ordinary failure. The
 * common case is not exotic: a store with any dead-lettered note grants on
 * every drain, and `importAllNotes` routes every non-watchdog failure there —
 * so one Retry followed by one storage blip silenced note import for half an
 * hour on zero eviction evidence, throttling the very imports the drain exists
 * to rescue. A gesture buys a probe THROUGH a fuse; with no fuse in the way
 * there is nothing to buy.
 */
export function grantManualSyncProbe(key: SyncFuseKey): void {
  const entry = ledger.get(key);
  if (!entry || entry.fusedUntilMs === null) return;
  entry.fusedUntilMs = monotonicNowMs();
}

/**
 * Every probe's evidence is void — the realm now talks to a different node.
 *
 * The fuse's claim is about one node's parked call, so an endpoint change invalidates it
 * outright. Without this, repointing a wallet at a working node left it silent for up to
 * another half hour on evidence earned against the node it no longer uses, and the fuse
 * deliberately does not depend on a UI affordance to recover.
 */
/**
 * This probe's SUBJECT no longer exists, so its whole entry is void.
 *
 * Distinct from `noteSyncSuccess`, and deliberately not spelled as one. A success is
 * the claim "a round trip reached this node and came back", which is the only
 * observation allowed to withdraw parked-node evidence; booking one because a probe
 * found nothing to do would clear that evidence on the strength of a local IndexedDB
 * read, which says nothing about whether the node parked us.
 *
 * What retirement fixes is the opposite hazard. `fusedUntilMs` is non-null for "lit",
 * and an EXPIRED non-null deadline is load-bearing (see `grantManualSyncProbe`):
 * writers still read it as lit and re-arm. So a probe whose subject disappears while
 * its fuse is lit leaves that field non-null forever, and one ordinary failure much
 * later arms a full 30-minute silence on evidence about a question that has since been
 * answered. Dropping the entry says "there is nothing here to be fused about", which
 * is the truth.
 */
export function retireSyncFuse(key: SyncFuseKey): void {
  ledger.delete(key);
}

export function clearSyncFuseForEndpointChange(): void {
  if (ledger.size === 0) return;
  ledger.clear();
  console.warn('[sync-fuse] endpoint changed — discarding every fuse conclusion earned against the old node');
}

/** Test-only: the module-scoped state above would otherwise leak between tests. */
export function __resetSyncFuseStateForTests(): void {
  ledger.clear();
}
