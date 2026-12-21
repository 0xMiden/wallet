import type { BalanceRequirement } from 'lib/miden/balance-snapshot';
import type { ITransaction } from 'lib/miden/db/types';
import { isBurnerShieldEnabled } from 'lib/remote-config/values';

import { badgeCandidates, getIssuableBadges, witnessFromCandidate, type BadgeCandidate } from './evidence';
import { hasAnyBadgeWitness, readEarnedBadges, type BadgeId, type BadgeWitness } from './types';

export interface BadgeIssuanceSource {
  /** All local wallet accounts, not just the selected account. */
  accounts(): readonly string[];
  isMainnet(): boolean;
  /** False while the realm's client is fused: the pass takes no hold and leaves every candidate pending. */
  canVerify(): boolean;
  /** The Mainnet-stamped Completed rows these badges' evidence is built from. */
  readTransactions(badges: readonly BadgeId[]): Promise<ITransaction[]>;
  /**
   * A hold: books its own failure against the fuse before rejecting. Once it holds the lock it asks
   * `checkable` again, and answers null without a client call when that is false.
   */
  isCommitted(transactionId: string, checkable: () => boolean): Promise<boolean | null>;
  isBalanceReflected(requirement: BalanceRequirement): boolean;
  /** A hold, like `isCommitted`. */
  isFilledApprovedSwap(swap: NonNullable<BadgeCandidate['swap']>, checkable: () => boolean): Promise<boolean | null>;
  /** Every hold of the pass that made a client call answered. */
  reportVerified(): void;
  readAwards(): Promise<unknown>;
  /** Must merge under a cross-context storage lock, rechecking `isCurrent` before writing. */
  mergeAwards(
    awards: readonly BadgeId[],
    isCurrent: () => boolean,
    witnesses?: Partial<Record<BadgeId, BadgeWitness>>
  ): Promise<boolean | void>;
  reportError(error: unknown): void;
}

/** Not checked: a fuse lit or the pass went stale first, so the candidate stays pending as it was. */
type Verdict = 'committed' | 'not-committed' | 'not-checked';

// The first retry stays under the manager's 15 s cadence, so a commit that lands soon is seen on the next tick.
const RETRY_BASE_MS = 10_000;
const RETRY_MAX_MS = 5 * 60_000;

const candidateKey = (candidate: BadgeCandidate) =>
  JSON.stringify([
    candidate.badge,
    [...candidate.transactionIds].sort(),
    candidate.swap ?? null,
    candidate.balances ?? []
  ]);

/** One flight per controller. DB commits wake it immediately; retries also cover later chain confirmation. */
export function createBadgeIssuer(source: BadgeIssuanceSource) {
  let stopped = false;
  let running = false;
  let dirty = false;
  let awaitingBalance = false;
  // A commit is final, so a committed transaction is never asked about again.
  const committed = new Set<string>();
  const backoff = new Map<string, { failures: number; until: number }>();
  const isCurrent = (fingerprint: string) =>
    !stopped && source.isMainnet() && JSON.stringify([...source.accounts()].sort()) === fingerprint;
  // Monotonic, so a wall-clock change neither stalls nor shortens a backoff.
  const backOff = (key: string) => {
    const failures = (backoff.get(key)?.failures ?? 0) + 1;
    const interval = Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS);
    backoff.set(key, { failures, until: performance.now() + interval });
  };

  async function refresh(): Promise<void> {
    if (stopped) return;
    dirty = true;
    if (running) return;
    running = true;
    try {
      while (dirty && !stopped) {
        dirty = false;
        const accounts = [...source.accounts()];
        const fingerprint = JSON.stringify([...accounts].sort());
        const current = () => isCurrent(fingerprint);
        if (!current() || !source.canVerify()) continue;
        const earned = readEarnedBadges(await source.readAwards());
        const wanted = getIssuableBadges().filter(badge => !earned.includes(badge));
        if (!wanted.length) {
          awaitingBalance = false;
          continue;
        }
        const candidates = badgeCandidates(await source.readTransactions(wanted), accounts, wanted);
        const keys = new Set(candidates.map(candidateKey));
        for (const key of backoff.keys()) {
          if (!keys.has(key)) backoff.delete(key);
        }
        const uncommitted = new Set<string>();
        const additions: BadgeId[] = [];
        const verifiedCandidates = new Set<string>();
        let holds = 0;
        const reflected = (candidate: BadgeCandidate) =>
          candidate.balances?.every(requirement => source.isBalanceReflected(requirement)) ?? true;
        // Asked before every hold and again inside it: a fuse lit mid-pass, or while a hold queued, stops it.
        const checkable = () => current() && source.canVerify();
        const verify = async (candidate: BadgeCandidate): Promise<Verdict> => {
          for (const id of candidate.transactionIds) {
            if (committed.has(id)) continue;
            if (uncommitted.has(id)) return 'not-committed';
            if (!checkable()) return 'not-checked';
            const verdict = await source.isCommitted(id, checkable);
            // A hold that declined made no client call, so it answered nothing.
            if (verdict === null) return 'not-checked';
            holds += 1;
            if (!current()) return 'not-checked';
            if (!verdict) {
              uncommitted.add(id);
              return 'not-committed';
            }
            committed.add(id);
          }
          if (!candidate.swap) return 'committed';
          if (!checkable()) return 'not-checked';
          const filled = await source.isFilledApprovedSwap(candidate.swap, checkable);
          if (filled === null) return 'not-checked';
          holds += 1;
          if (!current()) return 'not-checked';
          return filled ? 'committed' : 'not-committed';
        };
        awaitingBalance = false;
        for (const candidate of candidates) {
          if (!current()) break;
          const key = candidateKey(candidate);
          if (additions.includes(candidate.badge) || (backoff.get(key)?.until ?? 0) > performance.now()) continue;
          if (!reflected(candidate)) {
            awaitingBalance = true;
            continue;
          }
          const verdict = await verify(candidate);
          // Only an answer backs a candidate off; one the pass never checked keeps its place.
          if (verdict === 'not-committed') backOff(key);
          if (verdict !== 'committed' || !current()) continue;
          backoff.delete(key);
          if (reflected(candidate)) {
            additions.push(candidate.badge);
            verifiedCandidates.add(key);
          } else {
            awaitingBalance = true;
          }
        }
        // A failed hold rejects out of the pass and a declined one is not counted, so every counted hold answered.
        if (holds > 0) source.reportVerified();
        if (current() && additions.length) {
          // A cancellation or a failed settlement may have changed while the SDK answered.
          const fresh = badgeCandidates(await source.readTransactions(additions), accounts, additions);
          const stillEligible = fresh.filter(
            candidate =>
              additions.includes(candidate.badge) &&
              verifiedCandidates.has(candidateKey(candidate)) &&
              reflected(candidate)
          );
          // Storage locking can await another context: recheck the *displayed* snapshots and flag state there too.
          const badges = stillEligible.map(candidate => candidate.badge);
          const onlyMiniapp = badges.length === 1 && badges[0] === 'miniapp-explorer';
          const ready = () => current() && stillEligible.every(reflected) && (!onlyMiniapp || isBurnerShieldEnabled());
          if (ready() && stillEligible.length) {
            const witnesses: Partial<Record<BadgeId, BadgeWitness>> = {};
            const now = Date.now();
            for (const candidate of stillEligible) {
              const witness = witnessFromCandidate(candidate, now);
              if (witness) witnesses[candidate.badge] = witness;
            }
            if (hasAnyBadgeWitness(witnesses)) {
              await source.mergeAwards(badges, ready, witnesses);
            } else {
              await source.mergeAwards(badges, ready);
            }
          }
        }
      }
    } catch (error) {
      source.reportError(error);
    } finally {
      running = false;
    }
  }

  return {
    refresh,
    /** A candidate waits only on its balance snapshot, so a balance landing can complete it. */
    awaitsBalance: () => awaitingBalance,
    stop() {
      stopped = true;
    }
  };
}
