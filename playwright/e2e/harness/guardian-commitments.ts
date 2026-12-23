import { targetOf, type GuardianOrigins } from './guardian-fault';

/**
 * Guardian settlement tracking, read off a wallet's own guardian traffic.
 *
 * A delta the wallet pushes (`POST /delta`) stays a candidate until the guardian's canonicalization worker
 * matches it against the chain, and canonical state reads keep answering the previous commitment until then. Under
 * Guardian v0.22.0 delegated execution (`POST`/`GET /delta/proposal/execution`), the guardian proves and submits the
 * transaction itself and reports execution state (`pending`, `proving`, `submitted`, `committed`, `failed`) plus an
 * optional `delta_nonce`. While a candidate or delegated execution is pending the guardian refuses every new proposal
 * for the account with 409, and a device-key rotation fails terminally on that by design
 * (`REQUEUEABLE_ON_PENDING_CONFLICT`, `src/lib/miden/transaction/index.ts`). A spec that hands an account to another
 * wallet the moment its last transaction lands therefore races the guardian. The ledger tracks each account's last
 * pushed commitment, in-flight/committed delegated executions, and last canonical state/nonce so the handoff can wait
 * for settlement instead of guessing a delay.
 */

export type GuardianCommitmentRead = 'push' | 'state' | 'execution';

export interface UnsettledAccount {
  accountId: string;
  pushed?: string;
  /** The last canonical commitment read back, if any. */
  canonical?: string;
  /** Proposal IDs of delegated executions not yet reported `committed` or `failed`. */
  pendingExecutions?: string[];
  /** Highest `delta_nonce` observed from a `committed` delegated execution. */
  committedExecutionNonce?: number;
  /** Highest canonical `nonce` observed from `GET /state/nonce`. */
  canonicalNonce?: number;
}

export interface GuardianExecutionCounts {
  deltaPushes: number;
  committedExecutions: number;
  failedExecutions: number;
  committedProposalIds: string[];
}

export interface GuardianCommitmentLedger {
  /** Records a successful answer: a push's `new_commitment`, a state read's `commitment`/`nonce`, or an execution status. */
  record(read: GuardianCommitmentRead, body: unknown): void;
  /** Accounts whose canonical state or delegated executions have not settled yet. */
  unsettled(): UnsettledAccount[];
  /** How many accounts have a recorded push or delegated execution. */
  pushedAccounts(): number;
  /** How many state reads were recorded, for failure messages. */
  stateReads(): number;
  /** Wire-level counts separating `POST /delta` pushes from delegated execution transitions. */
  executionCounts(): GuardianExecutionCounts;
}

const normalizeHex = (value: string): string => value.trim().toLowerCase().replace(/^0x/, '');

/** A non-empty string field of a JSON body, normalized as hex, or undefined. */
function hexField(body: unknown, key: string): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const value: unknown = Reflect.get(body, key);
  return typeof value === 'string' && value.trim() !== '' ? normalizeHex(value) : undefined;
}

/** A non-empty string field of a JSON body, trimmed and lowercased, or undefined. */
function stringField(body: unknown, key: string): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const value: unknown = Reflect.get(body, key);
  return typeof value === 'string' && value.trim() !== '' ? value.trim().toLowerCase() : undefined;
}

/** A finite numeric field of a JSON body, or undefined. */
function numberField(body: unknown, key: string): number | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const value: unknown = Reflect.get(body, key);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

interface AccountCommitmentEntry {
  pushed?: string;
  pushedNonce?: number;
  canonical?: string;
  pendingExecutions: Set<string>;
  observedPush: boolean;
  observedExecution: boolean;
  committedExecutionNonce?: number;
  canonicalNonce?: number;
}

export function createGuardianCommitmentLedger(): GuardianCommitmentLedger {
  const accounts = new Map<string, AccountCommitmentEntry>();
  const committedProposalIds = new Set<string>();
  const failedProposalIds = new Set<string>();
  const proposalAttempt = new Map<string, number>();
  let deltaPushes = 0;
  let stateReads = 0;
  const getOrCreate = (accountId: string): AccountCommitmentEntry => {
    const existing = accounts.get(accountId);
    if (existing) return existing;
    const created: AccountCommitmentEntry = {
      pendingExecutions: new Set(),
      observedPush: false,
      observedExecution: false
    };
    accounts.set(accountId, created);
    return created;
  };
  return {
    record(read, body) {
      const accountId = hexField(body, 'account_id');
      if (accountId === undefined) return;
      if (read === 'execution') {
        const state = stringField(body, 'state');
        if (state === undefined) return;
        const entry = getOrCreate(accountId);
        entry.observedExecution = true;
        const proposalId = hexField(body, 'proposal_id');
        const attempt = numberField(body, 'attempt');
        if (proposalId !== undefined && attempt !== undefined) {
          const prev = proposalAttempt.get(proposalId);
          if (prev !== undefined && attempt < prev) return;
          if (prev === undefined || attempt > prev) {
            proposalAttempt.set(proposalId, attempt);
            failedProposalIds.delete(proposalId);
          }
        }
        if (state === 'pending' || state === 'proving' || state === 'submitted') {
          if (proposalId !== undefined && !committedProposalIds.has(proposalId) && !failedProposalIds.has(proposalId)) {
            entry.pendingExecutions.add(proposalId);
          }
        } else if (state === 'committed') {
          if (proposalId !== undefined) {
            entry.pendingExecutions.delete(proposalId);
            failedProposalIds.delete(proposalId);
            committedProposalIds.add(proposalId);
          }
          const deltaNonce = numberField(body, 'delta_nonce');
          if (deltaNonce !== undefined) {
            entry.committedExecutionNonce = Math.max(entry.committedExecutionNonce ?? -1, deltaNonce);
            // A committed delegated execution strictly ahead of an earlier POST /delta means that push is no longer pending.
            if (entry.pushed !== undefined && entry.pushedNonce !== undefined && deltaNonce > entry.pushedNonce) {
              entry.pushed = undefined;
              entry.pushedNonce = undefined;
            }
          }
        } else if (state === 'failed') {
          if (proposalId !== undefined) {
            entry.pendingExecutions.delete(proposalId);
            failedProposalIds.add(proposalId);
          }
        }
        return;
      }
      const commitment = hexField(body, read === 'push' ? 'new_commitment' : 'commitment');
      if (commitment === undefined) return;
      const entry = getOrCreate(accountId);
      if (read === 'push') {
        entry.observedPush = true;
        entry.pushed = commitment;
        entry.pushedNonce = numberField(body, 'nonce');
        deltaPushes++;
      } else {
        entry.canonical = commitment;
        const nonce = numberField(body, 'nonce');
        if (nonce !== undefined) {
          entry.canonicalNonce = Math.max(entry.canonicalNonce ?? -1, nonce);
        }
        // Clear a settled push so a later delegated execution advancing canonical state does not leave the old push looking unsettled.
        if (
          entry.pushed !== undefined &&
          (entry.canonical === entry.pushed ||
            (entry.pushedNonce !== undefined &&
              entry.canonicalNonce !== undefined &&
              entry.canonicalNonce > entry.pushedNonce))
        ) {
          entry.pushed = undefined;
          entry.pushedNonce = undefined;
        }
        stateReads++;
      }
    },
    unsettled() {
      return [...accounts].flatMap(([accountId, entry]) => {
        const pushUnsettled = entry.pushed !== undefined && entry.canonical !== entry.pushed;
        const executionPending = entry.pendingExecutions.size > 0;
        const executionNonceStale =
          entry.committedExecutionNonce !== undefined &&
          entry.canonicalNonce !== undefined &&
          entry.canonicalNonce < entry.committedExecutionNonce;
        if (!pushUnsettled && !executionPending && !executionNonceStale) return [];
        const unsettled: UnsettledAccount = {
          accountId,
          pushed: entry.pushed,
          canonical: entry.canonical
        };
        if (executionPending) unsettled.pendingExecutions = [...entry.pendingExecutions];
        if (executionNonceStale) {
          unsettled.committedExecutionNonce = entry.committedExecutionNonce;
          unsettled.canonicalNonce = entry.canonicalNonce;
        }
        return [unsettled];
      });
    },
    pushedAccounts() {
      return [...accounts.values()].filter(entry => entry.observedPush || entry.observedExecution).length;
    },
    stateReads() {
      return stateReads;
    },
    executionCounts() {
      return {
        deltaPushes,
        committedExecutions: committedProposalIds.size,
        failedExecutions: failedProposalIds.size,
        committedProposalIds: [...committedProposalIds]
      };
    }
  };
}

/**
 * Which settlement read a guardian request is: the push itself (`POST /delta`), a delegated execution
 * (`POST`/`GET /delta/proposal/execution`), or a canonical state read (`GET /state` or `GET /state/nonce`).
 * Other proposal traffic under `/delta/...`, delta reads and `/state/lookup` are none of these.
 */
export function guardianCommitmentReadOf(
  method: string,
  url: string,
  origins: GuardianOrigins
): GuardianCommitmentRead | null {
  const target = targetOf(url, origins);
  if (target === null) return null;
  const origin = target === 'A' ? origins.a : origins.b;
  if (origin === undefined) return null;
  const path = url.slice(origin.replace(/\/+$/, '').length).split(/[?#]/)[0];
  if (method === 'POST' && path === '/delta') return 'push';
  if ((method === 'POST' || method === 'GET') && path === '/delta/proposal/execution') return 'execution';
  if (method === 'GET' && (path === '/state' || path === '/state/nonce')) return 'state';
  return null;
}

export interface ObservedResponse {
  ok(): boolean;
  text(): Promise<string>;
}

/** The Route surface observation touches. Playwright's `Route` satisfies it structurally. */
export interface ObservableRoute<R extends ObservedResponse> {
  fetch(options: { timeout: number }): Promise<R>;
  fulfill(options: { response: R }): Promise<void>;
  abort(errorCode?: string): Promise<void>;
}

/**
 * Sends the request on, records what a successful answer says, and hands the wallet exactly that answer. The
 * fetch has no deadline of its own, so a slow guardian is exactly as slow as it was under `route.continue()`.
 */
export async function observeGuardianRead<R extends ObservedResponse>(
  route: ObservableRoute<R>,
  read: GuardianCommitmentRead,
  ledger: GuardianCommitmentLedger
): Promise<void> {
  let response: R;
  try {
    response = await route.fetch({ timeout: 0 });
  } catch {
    // A request that failed on the wire fails for the wallet too, instead of staying pending.
    await route.abort('failed').catch(() => {});
    return;
  }
  if (response.ok()) {
    try {
      ledger.record(read, JSON.parse(await response.text()));
    } catch {
      // An unparseable body records nothing; the wallet still receives it unchanged.
    }
  }
  await route.fulfill({ response });
}

export interface SettleWaitOptions {
  timeoutMs: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Resolves, with the time it waited, once every pushed account's canonical state has caught up with its last
 * push. Call it after the wallet's queue has drained: nothing is left to push then, so a ledger without a push
 * means tracking started too late or never saw the traffic, and waiting cannot fix either.
 */
export async function waitForGuardianLedgerSettled(
  ledger: GuardianCommitmentLedger,
  {
    timeoutMs,
    pollMs = 1_000,
    now = Date.now,
    sleep = ms => new Promise<void>(resolve => setTimeout(resolve, ms))
  }: SettleWaitOptions
): Promise<number> {
  if (ledger.pushedAccounts() === 0) {
    throw new Error(
      'waitForGuardianSettled: no delta push was observed, so there is nothing to wait for; ' +
        'trackGuardianCommitments() has to run before the wallet transacts'
    );
  }
  const started = now();
  for (;;) {
    const unsettled = ledger.unsettled();
    if (unsettled.length === 0) return now() - started;
    if (now() - started >= timeoutMs) {
      const detail = unsettled
        .map(({ accountId, pushed, canonical, pendingExecutions, committedExecutionNonce, canonicalNonce }) => {
          const parts: string[] = [];
          if (pushed !== undefined && canonical !== pushed) {
            parts.push(`pushed ${pushed}, canonical ${canonical ?? 'never read'}`);
          }
          if (pendingExecutions && pendingExecutions.length > 0) {
            parts.push(`pending executions ${pendingExecutions.join(', ')}`);
          }
          if (committedExecutionNonce !== undefined && canonicalNonce !== undefined) {
            parts.push(`committed execution nonce ${committedExecutionNonce}, canonical nonce ${canonicalNonce}`);
          }
          return `account ${accountId} ${parts.join('; ')}`;
        })
        .join('; ');
      throw new Error(
        `waitForGuardianSettled: the guardian has not canonicalized the last pushed delta after ${timeoutMs}ms ` +
          `(state reads observed: ${ledger.stateReads()}): ${detail}`
      );
    }
    await sleep(pollMs);
  }
}
