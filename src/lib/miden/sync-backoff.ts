/**
 * Shared sync circuit-breaker parameters (gap 14, issue #777).
 *
 * Two drivers, one set of parameters: the extension service worker's `doSync`
 * (`back/sync-manager.ts`) skips attempts while inside the backoff window, and
 * the mobile/desktop inline loop (`front/useSyncTrigger.ts`) reschedules itself
 * onto the remainder of that window. Both trip on the same streak
 * (`MAX_CONSECUTIVE_SYNC_FAILURES`) and draw every window from the same curve
 * (`computeSyncBackoffMs`), so neither platform can quietly drift onto a
 * different backoff SHAPE than the other — an unbacked-off sync loop is the
 * suspected #777 trigger. Note this is parity of shape, not of request count
 * per cycle: the next paragraph's re-trip rule means the SW fires more probes
 * BETWEEN windows than the inline loop does (inside an open window neither
 * platform probes at all, bar a forced one).
 *
 * What is deliberately NOT shared is the RE-TRIP rule, so don't read the two as
 * one state machine. The SW zeroes its failure streak when it opens a window,
 * so it takes another full streak to escalate; the inline loop leaves the streak
 * standing, so every further failed probe escalates immediately. The inline loop
 * is therefore the stricter of the two — one probe per window, doubling each
 * time — which is the right bias on the platform where the sync loop is the
 * only sync driver and a wedged hold blocks the whole app's WASM access.
 *
 * Both DO share the clock (`monotonicNowMs`) and for a plainer reason than the
 * shape of their drivers suggests. It is tempting to argue that the SW can keep
 * `Date.now()` because it only reads the deadline as a skip check while its
 * alarm keeps firing — but a backward clock step holds that check true for the
 * size of the step, and an attempt skipped is an attempt not made, so the
 * user-visible outcome is the same stalled wallet the inline loop would get.
 * The inline loop needs one extra guard the SW does not, though: it SLEEPS the
 * remainder on the timer that is its only driver, so that remainder is clamped
 * to `MAX_SYNC_BACKOFF_MS` and cannot become an arbitrarily long stall.
 *
 * This module is dependency-free so the frontend hook can import it without
 * dragging in the service worker's vault/intercom graph.
 */

/**
 * Consecutive sync failures before the circuit breaker trips (and before the
 * "cannot reach the Miden node" banner is surfaced — #273/#596): a lone slow
 * or blipped sync must neither flap the banner nor cost the user the fast
 * 3s cadence.
 */
export const MAX_CONSECUTIVE_SYNC_FAILURES = 3;

/**
 * Consecutive sync WATCHDOG evictions before the inline loop drops to the fused
 * probe cadence (issue #777).
 *
 * A watchdog eviction on the sync path is not just a failure, it is proof that
 * the realm's sync is unrecoverable in-process: the node accepted the request
 * and never answered, and the SDK memoises that never-settling promise in a
 * module-level map the wallet cannot reach, so every later `syncState()` joins
 * it and parks for a full ceiling too. Each such cycle costs two minutes of the
 * whole app's WASM access plus a client rebuild. The breaker spaces the cycle
 * out but never stops growing it; only this ends the fast cycle.
 *
 * Deliberately one MORE than the failure streak rather than the same count.
 * Giving up needs strictly more evidence than backing off does: at exactly the
 * streak the fuse would blow on the third fast probe, before the breaker's first
 * window had ever been served — so the loop would never actually test the one
 * hypothesis that matters, that waiting does not help. At streak + 1 it opens a
 * window, waits it out, probes again, and only then concludes. One eviction can
 * be a slow node having a bad minute (the recorded healthy worst case is 30-60s
 * on mobile, well inside the ceiling); four in a row, spanning a served backoff
 * window, is not.
 */
export const MAX_CONSECUTIVE_WATCHDOG_EVICTIONS = MAX_CONSECUTIVE_SYNC_FAILURES + 1;

/**
 * Consecutive ABANDONED probes on one key before that probe is fused (#800).
 *
 * A separate count from the evictions above, deliberately, because it answers a
 * different question. An eviction is evidence about the NODE: the request was
 * accepted and never answered. A realm trap is evidence about nothing at all, since
 * the client is replaced in milliseconds and the node was never asked, so folding
 * traps into the eviction count would let four of them silence a perfectly healthy
 * operator for half an hour.
 *
 * What this bound is actually about is the account LOOP. Every loop-terminating
 * `break` in `runGuardianAccountsSync` fires on any poison, and the per-probe fuse
 * is their only escape ramp: while an abandoned probe adds no evidence the pass
 * aborts at the same account on every lap and the accounts behind it are never
 * synced again. Fusing the trapping key is what lets the loop reach them.
 *
 * Twice the eviction threshold, because a trap costs milliseconds where an eviction
 * costs a two-minute park: much weaker per-event evidence, so a short burst must not
 * sideline a healthy account. Still small enough, at the 3s tick, that the accounts
 * behind the break wait seconds rather than minutes.
 */
export const MAX_CONSECUTIVE_ABANDONED_PROBES = MAX_CONSECUTIVE_WATCHDOG_EVICTIONS * 2;

/**
 * Bumped whenever the realm stops pointing at the node a guardian write was decided against.
 *
 * `retireGuardianSyncPasses` retires the frontend LOOP, but the loop is not where the durable
 * write happens. The discard rollback runs in the backend, takes no token, and spends a chain read
 * and two operator probes before `updateGuardianBinding`; the loop's own retirement check sits
 * after that call returns, so it suppresses the row settlement while the binding has already been
 * rewritten. Nothing else catches it either: an endpoint save never moves `guardianEpoch`, so the
 * epoch CAS the write already performs is blind to it. A guard that cannot fire is documentation,
 * and the settings screen states this protection as fact.
 *
 * It lives HERE rather than in either realm's own module because both have to reach it: the
 * extension bumps it from the service worker's endpoint-override handler, while mobile and desktop
 * share one realm and bump it from the settings save. This module is dependency-free for exactly
 * that reason, so neither side drags the other's graph in to read a counter.
 */
let guardianWriteGeneration = 0;

/** Retire guardian writes decided against the node the realm has just left. */
export function retireGuardianWritesForEndpointChange(): void {
  guardianWriteGeneration += 1;
}

/** The generation a write should capture before its reads and re-check before it commits. */
export function currentGuardianWriteGeneration(): number {
  return guardianWriteGeneration;
}

let guardianRecoveryEndpointEpoch = 0;

/** Retire failed or evicted guardian recoveries decided against the endpoints the realm has just left. */
export function retireGuardianRecoveriesForEndpointChange(): void {
  guardianRecoveryEndpointEpoch += 1;
}

/** The endpoint epoch captured when a recovery starts or checks whether a kept failure/eviction belongs to a prior endpoint. */
export function currentGuardianRecoveryEndpointEpoch(): number {
  return guardianRecoveryEndpointEpoch;
}

/**
 * Probe cadence once the fuse has blown (issue #777) — a STRETCH, not a stop.
 *
 * An earlier shape parked automatic probes entirely and waited for a user
 * gesture. That was wrong in both directions. It over-trusted the gesture: the
 * only foreground kick is mobile-only (`useForegroundRefresh` returns unless
 * `isMobile()`), while this loop also drives desktop, and the connectivity
 * banner's Retry is dismissible for the lifetime of an active issue — so a
 * fused desktop wallet could have no automatic and no reachable manual way
 * back. And it over-trusted the diagnosis: what the fuse observes is a sync
 * that has not answered yet, which is not the same as one that never will. A
 * parked gRPC-web fetch can still be torn down by the OS or answered late, and
 * once the SDK's in-flight entry clears, an ordinary probe works again. Nothing
 * in the realm reports that moment, so the only way to find it is to look.
 *
 * 30 minutes: an order of magnitude above the breaker's ceiling, which is the
 * point — the breaker's job is to stop hammering a rate-limiting node, and its
 * schedule would keep paying a parked sync's price (a full ceiling of the whole
 * app's WASM access, plus a client the SDK cannot free while the abandoned sync
 * references it) every few minutes forever. At this cadence that price is paid
 * once per half hour, bounded and self-healing, with no dependence on a UI
 * affordance existing on the platform the user is holding.
 */
export const FUSED_SYNC_PROBE_INTERVAL_MS = 30 * 60_000;

// Circuit-breaker backoff: EXPONENTIAL with jitter (gap 14). Each consecutive
// trip roughly doubles the wait (capped at BACKOFF_MAX_MS) so a sustained outage
// is probed ever less aggressively instead of hammered every 30s; the jitter
// de-syncs many wallets from all probing in lockstep. A successful sync resets
// the trip count back to the base interval.
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 5 * 60_000;

/**
 * Backoff (ms) for the Nth consecutive breaker trip (1-based): base for the
 * first trip, doubling each subsequent trip up to the cap, plus 0–20% jitter.
 * Pure + injectable RNG so it's unit-testable.
 */
export function computeSyncBackoffMs(tripCount: number, rand: () => number = Math.random): number {
  const exp = Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, tripCount - 1), BACKOFF_MAX_MS);
  return Math.round(exp + exp * 0.2 * rand());
}

/**
 * The largest value `computeSyncBackoffMs` can return (the cap plus its full
 * jitter). A driver that waits out the REMAINDER of a window rather than a
 * freshly computed delay needs this: the remainder is arithmetic on a clock, and
 * clamping it to the curve's own maximum keeps a clock anomaly from turning a
 * bounded backoff into an unbounded stall.
 */
export const MAX_SYNC_BACKOFF_MS = Math.round(BACKOFF_MAX_MS * 1.2);

/**
 * Monotonic-where-available clock for backoff deadlines, mirroring the WASM
 * lock's `monotonicNow`. `Date.now()` is wall-clock: an NTP correction, a
 * user clock change or a mobile resume can step it, and a deadline stored
 * against it then expires early or — worse for a driver that sleeps out the
 * remainder — stretches by the size of the step.
 *
 * Note that 0 is a VALID stamp on this clock (it is the time origin), so a
 * caller must use `null`/`undefined` for "no deadline", never 0.
 */
export function monotonicNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}
