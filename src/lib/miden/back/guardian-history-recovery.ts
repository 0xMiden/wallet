import {
  GuardianHttpClient,
  GuardianHttpError,
  type HistoryEntry,
  type HistoryPage
} from '@openzeppelin/guardian-client';
import Dexie from 'dexie';

import { reportGuardianNoteRecoveryProgress } from 'lib/guardian-note-recovery-progress';
import { getGuardianEndpointsForNetwork } from 'lib/miden-chain/constants';
import {
  getEffectiveNetworkName,
  getEndpointState,
  provenBadgeNetwork,
  sameEndpointState,
  type EndpointState
} from 'lib/miden-chain/effective-endpoints';
import { cacheScope } from 'lib/miden-chain/native-asset';
import { initBridgeConfig } from 'lib/remote-config/runtime';
import { sameGuardianEndpoint } from 'lib/settings/helpers';
import type { WalletAccount } from 'lib/shared/types';

import { midenClientProxy } from './miden-client-proxy';
import { type ITransaction, ITransactionStatus } from '../db/types';
import { resolveGuardianEndpoint } from '../guardian/account';
import { withTimeout } from '../guardian/discover';
import {
  GUARDIAN_HISTORY_VERSION,
  GuardianHistoryCheckpoint,
  GuardianHistoryFailure,
  GuardianHistoryDataError,
  historyCheckpointId,
  normalizeHistoryOperators,
  recoveredHistoryRecord,
  reconcileRecoveredSwaps,
  sameNonemptyNotes
} from '../guardian/history';
import { GuardianHistoryFeeUnavailableError, isRecoveryContextReplacedError } from '../guardian/history-errors';
import {
  readGuardianHistoryGeneration,
  readGuardianHistoryState,
  saveGuardianHistoryCheckpoint
} from '../guardian/history-storage';
import { db, transactions } from '../repo';
import { canonicalWalletAccountId } from '../sdk/helpers';
import { isPipelineKillLink } from '../sdk/sdk-error-code';
import { isWasmClientPoisonedError } from '../sdk/wasm-client-poison';
import { WalletStorageUnavailableError } from '../storage-health';
import { currentGuardianWriteGeneration } from '../sync-backoff';

class HistoryInterrupted extends Error {}
class HistoryPrefetchCancelled extends Error {}

export const HISTORY_DELTA_CONCURRENCY = 6;
export const HISTORY_WRITE_BATCH_SIZE = 20;
export const HISTORY_P2IDE_BATCH_SIZE = 50;
const HISTORY_P2IDE_BATCH_BYTES = 8 * 1024 * 1024;
const MAX_REPLAY_RETRIES = 1;

const isOwnOperator = (ownOperators: string[], operator: string) =>
  ownOperators.some(own => sameGuardianEndpoint(own, operator));

// An upgrade replaces the stored row with what recovery derives, and recovery derives no settlement stamp, so a
// recovered swap row keeps its stamps, Cancel expiry, spent-note stamp, remainder, checkpoint and lineage-close
// record (#1487). A stamp without that record stays provisional.
function withStoredSettlementStamps(record: ITransaction, stored: ITransaction): ITransaction {
  if (record.type !== 'swap' || stored.type !== 'swap') return record;
  const {
    settledAt,
    reclaimedAt,
    expiryTriggeredAt,
    expiresAt,
    orderNoteSpentAt,
    recoveredTip,
    recoveredCheckpoint,
    lineageClosedAt
  } = stored.extraInputs ?? {};
  return {
    ...record,
    extraInputs: {
      ...record.extraInputs,
      ...(settledAt != null ? { settledAt } : {}),
      ...(reclaimedAt != null ? { reclaimedAt } : {}),
      ...(expiryTriggeredAt != null ? { expiryTriggeredAt } : {}),
      ...(expiresAt != null ? { expiresAt } : {}),
      ...(orderNoteSpentAt != null ? { orderNoteSpentAt } : {}),
      ...(recoveredTip != null ? { recoveredTip } : {}),
      ...(recoveredCheckpoint != null ? { recoveredCheckpoint } : {}),
      ...(lineageClosedAt != null ? { lineageClosedAt } : {})
    }
  };
}

// Facts `badgesFromHistory` reads on a recovered row. Missing and undefined compare equal, and so does null, which a
// stored row uses for a field the decoded record never carried.
const RECOVERED_BADGE_INPUTS = [
  'phase',
  'requestedAmount',
  'requestedFaucetId',
  'reclaimedAt',
  'swapOrderTxId',
  'swapSettleKind'
];

function badgeInput(row: ITransaction, key: string): unknown {
  const inputs: unknown = row.extraInputs;
  if (typeof inputs !== 'object' || inputs === null || !Object.hasOwn(inputs, key)) return undefined;
  return Reflect.get(inputs, key);
}

function sameBadgeFact(left: unknown, right: unknown): boolean {
  if (left == null || right == null) return left == null && right == null;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => item === right[index])
    );
  }
  return left === right;
}

function sameRecoveredBadgeProjection(stored: ITransaction, record: ITransaction): boolean {
  return (
    stored.type === record.type &&
    stored.status === record.status &&
    stored.accountId === record.accountId &&
    sameBadgeFact(stored.amount, record.amount) &&
    sameBadgeFact(stored.faucetId, record.faucetId) &&
    sameBadgeFact(stored.secondaryAccountId, record.secondaryAccountId) &&
    sameBadgeFact(stored.dappOrigins, record.dappOrigins) &&
    sameBadgeFact(stored.noteId, record.noteId) &&
    sameBadgeFact(stored.noteIds, record.noteIds) &&
    sameBadgeFact(stored.recoveredBadgeNetwork, record.recoveredBadgeNetwork) &&
    RECOVERED_BADGE_INPUTS.every(key => sameBadgeFact(badgeInput(stored, key), badgeInput(record, key)))
  );
}

// An eviction, an offscreen abort or a terminated client of a summary or local result-commitment decode the pass was
// not interrupted for. It says the decode did not finish, not that the bytes failed a check, so the source is filed
// 'network' and never spends the invalid-data cap.
class HistoryDecodeAborted extends Error {
  constructor(
    readonly session: number,
    cause: unknown
  ) {
    super('Guardian history decode was aborted', { cause });
  }
}

// A failure of one request attempt, carrying the session that attempt was issued in.
class HistoryRequestFailed extends Error {
  constructor(
    readonly session: number,
    cause: unknown
  ) {
    super('Guardian history request failed', { cause });
  }
}

type HistoryPageOutcome =
  | { kind: 'page'; page: HistoryPage; session: number }
  | { kind: 'unsupported'; session: number };

/**
 * The interval on which the history phase re-writes its live progress record while it runs, from a timer in the realm
 * the pass runs in, so the record stays well inside GUARDIAN_NOTE_RECOVERY_PROGRESS_STALE_MS through every wait, those
 * with no deadline included: createClient's lock wait, and inline decode and commitment ops on mobile and desktop.
 * Each page also writes it at its start.
 */
export const GUARDIAN_HISTORY_PROGRESS_REFRESH_MS = 30_000;

export const MAX_HISTORY_ENTRIES_PER_SOURCE = 10_000;
export const MAX_HISTORY_CURSOR_LENGTH = 1024;
// The repeat check catches a loop of up to this many pages; termination rests on the entry cap and falling nonces.
export const MAX_HISTORY_SEEN_CURSORS = 64;

/**
 * Sessions a source can answer "no history" before it ends: empty for an operator the account may never have used,
 * and as a terminal failure for one it used. A source whose data fails a check in this many sessions is terminal too,
 * and an operator the account may never have used whose request cannot be answered in this many sessions (its
 * deferredFailurePasses) completes empty, as one whose decode does not finish in MAX_ABORTED_DECODE_PASSES sessions
 * does. Each count is spent at most once per session, and a terminal source ends recovery once the pass has read the
 * other operators. A failure that no request or decode carries (a fee lookup that fails with an error, a client that
 * cannot be built, a local write) spends no count and has no cap: it is the wallet's own and meets every operator.
 */
export const MAX_UNSUPPORTED_HISTORY_PASSES = 3;

/**
 * Sessions in which a summary or local result-commitment decode for an operator the account may never have used can
 * fail to finish (its abortedDecodePasses) before the operator completes empty. The decode did not finish when its
 * wait for the WASM lock, a fee lookup inside it or its walk ran past the offscreen deadline, or an eviction took it;
 * a trap on the operator's bytes is invalid data instead. An abort in every session is a decode this device cannot
 * finish in time, while the higher cap lets a transient stall behind the post-unlock sync pass. An abort is charged
 * only in the session it began in.
 */
export const MAX_ABORTED_DECODE_PASSES = 2 * MAX_UNSUPPORTED_HISTORY_PASSES;

function atHistoryCap(checkpoint: GuardianHistoryCheckpoint): boolean {
  if (checkpoint.failure === 'unsupported')
    return !checkpoint.completed && (checkpoint.unsupportedPasses ?? 0) >= MAX_UNSUPPORTED_HISTORY_PASSES;
  return checkpoint.failure === 'invalid-data' && (checkpoint.invalidDataPasses ?? 0) >= MAX_UNSUPPORTED_HISTORY_PASSES;
}

// Checkpoints answered unsupported, whose data failed a check, whose summary or commitment decode was aborted, or whose
// operator the account may never have used was deferred because a request could not be answered (deferredFailurePasses)
// or a decode was aborted (abortedDecodePasses), since the backend started or the wallet last locked. Each is recorded
// once per session, so a deferral restart cannot spend a cap or decode again. An answer to an attempt or a decode
// begun before a lock is left out of the session the lock started.
const unsupportedHistorySources = new Set<string>();
const invalidDataHistorySources = new Set<string>();
const abortedDecodeHistorySources = new Set<string>();
const deferredFailureHistorySources = new Set<string>();
let unsupportedHistorySession = 0;
let lastHistoryEndpointEpoch = currentGuardianWriteGeneration();
let lastHistoryEndpointState: EndpointState | undefined;
// Read through a function so a closure made inside the pass's loops carries no reference to the variable itself.
const currentHistorySession = () => unsupportedHistorySession;

export function forgetUnsupportedHistorySources(): void {
  lastHistoryEndpointEpoch = currentGuardianWriteGeneration();
  lastHistoryEndpointState = getEndpointState();
  unsupportedHistorySession++;
  unsupportedHistorySources.clear();
  invalidDataHistorySources.clear();
  abortedDecodeHistorySources.clear();
  deferredFailureHistorySources.clear();
}

function syncHistoryEndpointEpoch(): void {
  const currentEndpoints = getEndpointState();
  if (
    currentGuardianWriteGeneration() === lastHistoryEndpointEpoch &&
    (lastHistoryEndpointState === undefined || sameEndpointState(currentEndpoints, lastHistoryEndpointState))
  ) {
    lastHistoryEndpointState = currentEndpoints;
    return;
  }
  forgetUnsupportedHistorySources();
}

export interface GuardianHistoryRecoveryContext {
  createClient: (
    account: WalletAccount,
    endpoint: string
  ) => Promise<{
    guardian: GuardianHttpClient;
    guardianAccountId: string;
  }>;
  shouldYield: () => Promise<string | null>;
  /**
   * The wallet-lock part of `shouldYield` without its in-flight transaction read, for the checks inside one entry. The
   * pass runs `shouldYield` once per entry and this one on every other check. Absent, every check uses `shouldYield`.
   */
  shouldYieldCheap?: () => Promise<string | null>;
  /** The history generation the detached run read when it started; every write of this pass is bound to it. */
  generation: string;
  /** Endpoint epoch captured when the detached run started; defaults to the current epoch. */
  endpointEpoch?: number;
  /** Endpoint state captured when the detached run started; defaults to the current state. */
  endpointState?: EndpointState;
  /** Endpoint scope bound to `history` progress checkpoints written by this pass. */
  publicScope?: string;
}

export function classifyHistoryFailure(error: Error): GuardianHistoryFailure {
  if (error instanceof GuardianHistoryDataError) return 'invalid-data';
  if (!(error instanceof GuardianHttpError)) return 'network';
  if (error.code === 'account_not_found') return 'account-not-found';
  switch (error.status) {
    case 401:
    case 403:
      return 'authentication';
    case 404:
    case 405:
    case 501:
      return 'unsupported';
    default:
      return 'network';
  }
}

function isAuthenticationReplay(error: unknown): boolean {
  return error instanceof GuardianHttpError && error.code === 'authentication_replay';
}

// Each attempt reads the session once, as it is issued, and hands it to the request and to its failure alike.
async function historyRequest<T>(
  request: (session: number) => Promise<T>,
  check: () => Promise<void>,
  onReplay?: () => void
): Promise<T> {
  const attempt = async () => {
    const session = unsupportedHistorySession;
    try {
      return await withTimeout(request(session), 15_000, 'Guardian history request');
    } catch (error) {
      throw new HistoryRequestFailed(session, error);
    }
  };
  let transientRetried = false;
  let replayRetries = 0;
  await check();
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      const cause = error instanceof HistoryRequestFailed ? error.cause : error;
      if (isAuthenticationReplay(cause) && replayRetries < MAX_REPLAY_RETRIES) {
        onReplay?.();
        replayRetries++;
        await new Promise(resolve => setTimeout(resolve, 100 + Math.floor(Math.random() * 150)));
        await check();
        continue;
      }
      if (transientRetried || (cause instanceof GuardianHttpError && cause.status < 500 && cause.status !== 429)) {
        throw error;
      }
      transientRetried = true;
      if (cause instanceof GuardianHttpError && cause.status === 429) {
        onReplay?.();
        const retryAfterMs = Math.min(5_000, Math.max(0, (cause.retryAfterSecs?.() ?? 0) * 1_000));
        await new Promise(resolve => setTimeout(resolve, retryAfterMs || 100));
      }
      await check();
    }
  }
}

/**
 * The history generation in which this account has a terminal history checkpoint on the effective network, of this
 * history version, or null when it has none: a node's "no fee" answer (`fee-metadata`) from the node recovery now
 * reads, or a source a pass marked `terminal` (an own operator's unsupported answer or a source's invalid data at
 * MAX_UNSUPPORTED_HISTORY_PASSES). A Developer Settings node switch lifts only the fee stop, while a release that
 * bumps the version lifts every kind. A checkpoint at a cap without the marker is left out: the pass that capped it
 * deferred or met another source's failure, so a later pass reads the other operators before it ends recovery.
 * The state is read once, so the generation returned is the one whose checkpoints were judged.
 */
export async function terminalGuardianHistoryGeneration(account: WalletAccount): Promise<string | null> {
  const state = await readGuardianHistoryState();
  const accountId = canonicalWalletAccountId(account.publicKey);
  const network = getEffectiveNetworkName();
  const scope = cacheScope();
  const terminal = Object.values(state.checkpoints).some(
    checkpoint =>
      checkpoint.accountId === accountId &&
      checkpoint.network === network &&
      checkpoint.version === GUARDIAN_HISTORY_VERSION &&
      ((checkpoint.failure === 'fee-metadata' && checkpoint.feeScope === scope) || checkpoint.terminal === true)
  );
  return terminal ? state.generation : null;
}

/** Whether {@link terminalGuardianHistoryGeneration} finds a terminal history checkpoint for this account. */
export async function hasFailedGuardianHistory(account: WalletAccount): Promise<boolean> {
  return (await terminalGuardianHistoryGeneration(account)) !== null;
}

export async function recoverGuardianHistory(account: WalletAccount, context: GuardianHistoryRecoveryContext) {
  const startEndpointEpoch = context.endpointEpoch ?? currentGuardianWriteGeneration();
  const startEndpoints = context.endpointState ?? getEndpointState();
  const recoveryBound = { generation: context.generation, endpoints: startEndpoints };
  syncHistoryEndpointEpoch();
  const endpointChanged = () =>
    currentGuardianWriteGeneration() !== startEndpointEpoch || !sameEndpointState(startEndpoints, getEndpointState());
  if (endpointChanged()) {
    return { deferred: true, sourceFailures: 0, restored: 0, deferredSources: 0 };
  }
  const hasFailed = await hasFailedGuardianHistory(account);
  if (endpointChanged()) {
    return { deferred: true, sourceFailures: 0, restored: 0, deferredSources: 0 };
  }
  if (hasFailed) {
    return { deferred: false, sourceFailures: 1, restored: 0, failed: true, deferredSources: 0 };
  }
  const network = getEffectiveNetworkName();
  const canonicalAccountId = canonicalWalletAccountId(account.publicKey);
  const initialState = await readGuardianHistoryState();
  if (initialState.generation !== context.generation || endpointChanged()) {
    return { deferred: true, sourceFailures: 0, restored: 0, deferredSources: 0 };
  }
  const local = await transactions.where('accountId').equals(account.publicKey).toArray();
  const current = resolveGuardianEndpoint(account);
  // Guardian history and backup files can name any host, so only rows this wallet made add operators.
  const previous: string[] = [];
  for (const row of local) {
    if (row.recovered || row.restoredFromBackup) continue;
    // A switch's origin is always the wallet's own endpoint; its target only once the switch completed.
    const target = row.status === ITransactionStatus.Completed ? row.extraInputs?.newGuardianEndpoint : undefined;
    for (const value of [row.extraInputs?.previousGuardianEndpoint, target]) {
      if (typeof value === 'string') previous.push(value);
    }
  }
  // The network's operators are the config document's list, so the stored document is in memory before the read: a
  // pass that ran first would ask the bundled list, and an operator the document removed with it.
  await initBridgeConfig();
  if (endpointChanged()) {
    return { deferred: true, sourceFailures: 0, restored: 0, deferredSources: 0 };
  }
  const operators = normalizeHistoryOperators([current, ...getGuardianEndpointsForNetwork(network), ...previous]);
  const ownOperators = normalizeHistoryOperators([current, ...previous]);
  // `reportHistory` guards writes by reusing `interruptedBy` (with `checkYield` or a no-yield predicate).
  const interruptedBy = (yields: () => Promise<string | null>) => async () => {
    if (await yields()) return true;
    if (network !== getEffectiveNetworkName() || endpointChanged()) return true;
    if ((await readGuardianHistoryGeneration()) !== context.generation) return true;
    return network !== getEffectiveNetworkName() || endpointChanged();
  };
  const interrupted = interruptedBy(context.shouldYield);
  // `shouldYield` reads every queued and generating transaction, a scan that grows with the restored history, so
  // the pass makes it once per entry (`check`) and gives every other check the wallet-lock part alone (`checkCheap`).
  const interruptedCheaply = interruptedBy(context.shouldYieldCheap ?? context.shouldYield);
  const interruptedWithoutYield = interruptedBy(async () => null);
  const check = async () => {
    if (await interrupted()) throw new HistoryInterrupted();
  };
  const checkCheap = async () => {
    if (await interruptedCheaply()) throw new HistoryInterrupted();
  };
  const checkNoYield = async () => {
    if (await interruptedWithoutYield()) throw new HistoryInterrupted();
  };
  const saveOrInterrupt = async (next: GuardianHistoryCheckpoint): Promise<void> => {
    await checkCheap();
    const saved = await saveGuardianHistoryCheckpoint(
      context.generation,
      next,
      () => network === getEffectiveNetworkName() && !endpointChanged()
    );
    if (!saved) throw new HistoryInterrupted();
    await checkCheap();
  };
  let sourceFailures = 0;
  let deferredSources = 0;
  // Sources this pass found at a cap. They end recovery only if every other source completes in the same pass.
  const terminal: GuardianHistoryCheckpoint[] = [];
  let restored = local.filter(row => row.recovered && row.recovery?.network === network).length;
  const commitments = new Map<string, string>();
  const reportHistory = async (operator: string, checkYield = true) => {
    const stop = checkYield ? checkCheap : checkNoYield;
    await stop();
    await reportGuardianNoteRecoveryProgress({
      accountId: account.publicKey,
      step: 'history',
      operator,
      restored,
      sourcesClean: true,
      historyGeneration: context.generation,
      publicScope: context.publicScope
    });
    await stop();
  };
  // Ticks run one at a time on one chain, and the phase awaits it before returning, so no tick lands after the
  // terminal record. A progress write never fails the recovery it narrates, so a tick never rejects.
  let currentOperator: string | undefined;
  let stopped = false;
  let ticks = Promise.resolve();
  const tick = async () => {
    try {
      if (stopped || (await interrupted())) return;
      const operator = currentOperator;
      if (stopped || operator === undefined) return;
      await reportHistory(operator);
    } catch (error) {
      if (error instanceof HistoryInterrupted) return;
      console.warn('[GuardianHistory] Could not refresh the live progress record:', error);
    }
  };
  const refresh = setInterval(() => {
    ticks = ticks.then(tick);
  }, GUARDIAN_HISTORY_PROGRESS_REFRESH_MS);
  try {
    // Only a clean notes pass reaches this phase, so a retry may resume here.
    if (operators[0] !== undefined) await reportHistory(operators[0], false);
    for (const operator of operators) {
      if (endpointChanged()) throw new HistoryInterrupted();
      const id = historyCheckpointId(network, canonicalAccountId, operator);
      const stored = initialState.checkpoints[id];
      // Only a current-version checkpoint resumes, so every save carries the version the fee stop matches.
      let checkpoint: GuardianHistoryCheckpoint =
        stored?.version === GUARDIAN_HISTORY_VERSION
          ? stored
          : {
              id,
              network,
              accountId: canonicalAccountId,
              operator,
              version: GUARDIAN_HISTORY_VERSION,
              seenCursors: [],
              completed: false,
              restored: 0
            };
      if (checkpoint.completed) continue;
      if (atHistoryCap(checkpoint)) {
        sourceFailures++;
        terminal.push(checkpoint);
        continue;
      }
      if (unsupportedHistorySources.has(id) && checkpoint.failure === 'unsupported') {
        if (isOwnOperator(ownOperators, operator)) sourceFailures++;
        else deferredSources++;
        continue;
      }
      if (invalidDataHistorySources.has(id) && checkpoint.failure === 'invalid-data') {
        sourceFailures++;
        continue;
      }
      if (abortedDecodeHistorySources.has(id) && checkpoint.failure === 'network') {
        sourceFailures++;
        continue;
      }
      if (
        deferredFailureHistorySources.has(id) &&
        checkpoint.failure !== undefined &&
        !isOwnOperator(ownOperators, operator)
      ) {
        deferredSources++;
        continue;
      }
      currentOperator = operator;
      // A data failure belongs to the session of the request that returned the data: the page's for the page
      // checks, the entry's getDelta for that entry.
      let dataSession = unsupportedHistorySession;
      // The node a fee-unavailable answer came from: read before the decode that answered.
      let decodeScope: string | undefined;
      try {
        if (checkpoint.cursor && checkpoint.cursor.length > MAX_HISTORY_CURSOR_LENGTH)
          throw new GuardianHistoryDataError('Saved Guardian history cursor exceeds the length limit');
        await check();
        dataSession = currentHistorySession();
        const { guardian, guardianAccountId } = await context.createClient(account, operator);
        const deltaConcurrency = { value: HISTORY_DELTA_CONCURRENCY };
        while (!checkpoint.completed) {
          await reportHistory(operator);
          const pageCheckpoint = checkpoint;
          // A timed-out attempt can settle after its retry starts, so each reports only through its own value.
          const outcome = await historyRequest(
            session =>
              guardian.getDeltaHistory(guardianAccountId, { limit: 50, cursor: pageCheckpoint.cursor }).then(
                (page): HistoryPageOutcome => ({ kind: 'page', page, session }),
                (error): HistoryPageOutcome => {
                  if (error instanceof GuardianHttpError && !pageCheckpoint.cursor && pageCheckpoint.restored === 0) {
                    if (error.code === 'account_not_found')
                      return { kind: 'page', page: { entries: [], nextCursor: undefined }, session };
                    if (classifyHistoryFailure(error) === 'unsupported') return { kind: 'unsupported', session };
                  }
                  throw error;
                }
              ),
            check
          );
          dataSession = outcome.session;
          if (outcome.kind === 'unsupported') {
            // Asked once per session up to MAX_UNSUPPORTED_HISTORY_PASSES: an operator the account may never have
            // used is a deferred source and then completes empty, while one it used is a failed source and then a
            // terminal one, which ends recovery once the pass has read the other operators.
            const own = isOwnOperator(ownOperators, operator);
            const unsupportedPasses = (checkpoint.unsupportedPasses ?? 0) + 1;
            const exhausted = unsupportedPasses >= MAX_UNSUPPORTED_HISTORY_PASSES;
            checkpoint = { ...checkpoint, failure: 'unsupported', unsupportedPasses, completed: exhausted && !own };
            await saveOrInterrupt(checkpoint);
            if (exhausted && own) {
              sourceFailures++;
              terminal.push(checkpoint);
            } else if (!exhausted) {
              if (outcome.session === unsupportedHistorySession) unsupportedHistorySources.add(id);
              if (own) sourceFailures++;
              else deferredSources++;
            }
            break;
          }
          const { page } = outcome;
          if (page.entries.length > 50)
            throw new GuardianHistoryDataError('Guardian history page exceeds the requested limit');
          // The checkpoint schema keeps only string cursors, so any other one would drop every saved checkpoint.
          if (
            page.nextCursor !== undefined &&
            (typeof page.nextCursor !== 'string' || page.nextCursor.length > MAX_HISTORY_CURSOR_LENGTH)
          )
            throw new GuardianHistoryDataError('Guardian history cursor exceeds the length limit');
          if (
            page.nextCursor &&
            (page.nextCursor === checkpoint.cursor || checkpoint.seenCursors.includes(page.nextCursor))
          ) {
            throw new GuardianHistoryDataError('Guardian history cursor repeats');
          }
          if (page.entries.length === 0 && page.nextCursor)
            throw new GuardianHistoryDataError('Guardian history page is empty but not the last');
          // An entry without a safe integer nonce would reach getDelta, which cannot request it or sends a fraction.
          if (page.entries.some(entry => !Number.isSafeInteger(entry.nonce)))
            throw new GuardianHistoryDataError('Guardian history entry is not canonical');
          // Operators list history newest-first by nonce, so each page must fall below every earlier one.
          const { lowestNonce } = checkpoint;
          if (lowestNonce !== undefined && page.entries.some(entry => !(entry.nonce < lowestNonce)))
            throw new GuardianHistoryDataError('Guardian history nonces do not fall across pages');
          const entryCount = (checkpoint.entryCount ?? 0) + page.entries.length;
          if (entryCount > MAX_HISTORY_ENTRIES_PER_SOURCE)
            throw new GuardianHistoryDataError('Guardian history exceeds the entry limit');
          const loaded: { rows?: ITransaction[] } = {};
          let added = 0;
          let commitmentsDecoded = false;
          let pendingRecords: ITransaction[] = [];
          let reconciled = false;
          let needsReconcile = false;
          const pageImportedP2ideIds = new Set<string>();
          const pendingFullP2ideNotes = new Map<string, Uint8Array>();
          const pendingPartialPublicNoteIds = new Set<string>();
          const flushedFullP2ideNotes = new Map<string, Uint8Array>();
          const flushedPartialPublicNoteIds = new Set<string>();
          const flushedP2ideBytes = { value: 0 };
          // Decode local results outside the database transaction and between yield checks, only once the page has a
          // record to match: a page without any would be charged for an abort it has no use for.
          const decodeLocalCommitments = async () => {
            if (commitmentsDecoded) return;
            commitmentsDecoded = true;
            for (const row of local) {
              if (!row.resultBytes || commitments.has(row.id) || row.recovery || row.finalAccountCommitment) continue;
              await checkCheap();
              const commitmentSession = currentHistorySession();
              try {
                commitments.set(row.id, await midenClientProxy.getGuardianResultCommitment(row.resultBytes));
              } catch (error) {
                if (isPipelineKillLink(error)) {
                  if (await interrupted()) throw error;
                  throw new HistoryDecodeAborted(commitmentSession, error);
                }
                commitments.set(row.id, '');
              }
            }
          };
          // Flush the first record immediately so recent history shows while the rest imports, then batch subsequent
          // records in bounded transactions. The checkpoint moves only after every note of the page is imported, so a
          // replay of an interrupted page finds saved rows by id and imports the notes again.
          const flushRecords = async (reconcile = false): Promise<number> => {
            if (pendingRecords.length === 0 && !(reconcile && loaded.rows)) return 0;
            const batch = pendingRecords;
            pendingRecords = [];
            if (batch.length > 0) {
              await decodeLocalCommitments();
              loaded.rows ??= await transactions.where('accountId').equals(account.publicKey).toArray();
            }
            const batchAdded = await db.transaction('rw', transactions, async () => {
              await Dexie.waitFor(checkCheap());
              const rows = loaded.rows;
              let inserted = 0;
              if (rows) {
                for (const record of batch) {
                  const finalCommitment = record.recovery?.finalCommitment;
                  const matches = (row: ITransaction) => {
                    if (row.recovery && row.recovery.network !== network) return false;
                    if (row.id === record.id) return true;
                    // A backup receipt has no result bytes; it carries the commitment its device read from them.
                    const localCommitment =
                      row.recovery?.finalCommitment ?? row.finalAccountCommitment ?? commitments.get(row.id);
                    if (finalCommitment && localCommitment) return finalCommitment === localCommitment;
                    const inputMatches = sameNonemptyNotes(row.inputNoteIds, record.inputNoteIds);
                    const outputMatches = sameNonemptyNotes(row.outputNoteIds, record.outputNoteIds);
                    if (row.inputNoteIds?.length && record.inputNoteIds?.length && !inputMatches) return false;
                    if (row.outputNoteIds?.length && record.outputNoteIds?.length && !outputMatches) return false;
                    return (
                      inputMatches ||
                      outputMatches ||
                      (row.type === 'consume' &&
                        record.type === 'consume' &&
                        sameNonemptyNotes(row.noteIds, record.noteIds))
                    );
                  };
                  // The snapshot only names the candidate: swap tracking and Cancel write these rows between batches,
                  // so every write starts from the row as stored now, read inside this transaction.
                  const candidate = rows.find(matches);
                  const stored = await transactions.get(candidate?.id ?? record.id);
                  const match = stored && matches(stored) ? stored : undefined;
                  const slot = candidate ? rows.indexOf(candidate) : -1;
                  if (slot >= 0) {
                    if (match) rows[slot] = match;
                    else rows.splice(slot, 1);
                  } else if (match) {
                    rows.push(match);
                  }
                  if (match) {
                    if (match.recovered) {
                      if (match.recovery) {
                        const operators = normalizeHistoryOperators([...match.recovery.operators, operator]);
                        const recovery = { ...match.recovery, operators };
                        // A decoded record replaces a partial or older recovery, and a current one whose badge facts
                        // differ, including the provenance stamp a backup cannot keep.
                        if (
                          record.recovery?.completeness === 'decoded' &&
                          (match.recovery.completeness === 'partial' ||
                            match.recovery.version < GUARDIAN_HISTORY_VERSION ||
                            !sameRecoveredBadgeProjection(match, record))
                        ) {
                          const upgraded = {
                            ...withStoredSettlementStamps(record, match),
                            id: match.id,
                            recovery: { ...record.recovery, operators }
                          };
                          await transactions.put(upgraded);
                          Object.assign(match, upgraded);
                        } else {
                          await transactions.update(match.id, { recovery });
                          match.recovery = recovery;
                        }
                      }
                    } else if (
                      match.type === 'consume' &&
                      record.type === 'consume' &&
                      record.recovery?.completeness === 'decoded'
                    ) {
                      // A local row keeps its own receipt fields and gains only the retained note links.
                      const recovery = {
                        ...record.recovery,
                        operators: normalizeHistoryOperators([
                          ...(match.recovery?.operators ?? []),
                          ...record.recovery.operators
                        ])
                      };
                      match.recovery = recovery;
                      await transactions.update(match.id, { recovery });
                    }
                    continue;
                  }
                  await transactions.put(record);
                  rows.push(record);
                  inserted++;
                }
              }
              if (reconcile && loaded.rows) {
                // Read inside the writing transaction, so a row another writer changed since the snapshot keeps it.
                const settled = await transactions.where('accountId').equals(account.publicKey).toArray();
                for (const row of reconcileRecoveredSwaps(settled)) await transactions.put(row);
              }
              return inserted;
            });
            if (batch.length > 0) {
              for (const [noteId, bytes] of pendingFullP2ideNotes.entries()) {
                if (!flushedFullP2ideNotes.has(noteId)) {
                  flushedFullP2ideNotes.set(noteId, bytes);
                  flushedP2ideBytes.value += bytes.byteLength;
                }
                flushedPartialPublicNoteIds.delete(noteId);
              }
              for (const noteId of pendingPartialPublicNoteIds) {
                if (!flushedFullP2ideNotes.has(noteId)) flushedPartialPublicNoteIds.add(noteId);
              }
              pendingFullP2ideNotes.clear();
              pendingPartialPublicNoteIds.clear();
            }
            if (reconcile && loaded.rows) reconciled = true;
            else if (batch.length > 0) needsReconcile = true;
            return batchAdded;
          };
          const flushP2ideCandidates = async () => {
            while (flushedFullP2ideNotes.size > 0 || flushedPartialPublicNoteIds.size > 0) {
              const fullNotes: Array<{ id: string; bytes: Uint8Array }> = [];
              const partialPublicNoteIds: string[] = [];
              let batchBytes = 0;
              for (const [id, bytes] of [...flushedFullP2ideNotes.entries()]) {
                if (
                  fullNotes.length >= HISTORY_P2IDE_BATCH_SIZE ||
                  (fullNotes.length > 0 && batchBytes + bytes.byteLength > HISTORY_P2IDE_BATCH_BYTES)
                ) {
                  break;
                }
                fullNotes.push({ id, bytes });
                batchBytes += bytes.byteLength;
                flushedFullP2ideNotes.delete(id);
                flushedP2ideBytes.value = Math.max(0, flushedP2ideBytes.value - bytes.byteLength);
              }
              const remaining = HISTORY_P2IDE_BATCH_SIZE - fullNotes.length;
              if (remaining > 0) {
                for (const noteId of [...flushedPartialPublicNoteIds]) {
                  if (partialPublicNoteIds.length >= remaining) break;
                  partialPublicNoteIds.push(noteId);
                  flushedPartialPublicNoteIds.delete(noteId);
                }
              }
              await checkCheap();
              await midenClientProxy
                .importGuardianHistoryP2ideNoteCandidates(
                  { fullNotes, partialPublicNoteIds },
                  account.publicKey,
                  recoveryBound,
                  checkCheap
                )
                .catch((error: unknown) => {
                  if (isRecoveryContextReplacedError(error)) throw new HistoryInterrupted();
                  throw error;
                });
              await checkCheap();
              for (const note of fullNotes) pageImportedP2ideIds.add(note.id);
              for (const noteId of partialPublicNoteIds) pageImportedP2ideIds.add(noteId);
            }
          };
          // Keep up to deltaConcurrency delta requests in flight and buffered within this page while decoding
          // newest-first. Any sibling rejection halts further prefetching and retries without masking the real failure
          // or a wallet-lock interruption.
          const prefetched = new Map<number, ReturnType<typeof requestDelta>>();
          let nextPrefetch = 0;
          const prefetchState: { stop: boolean; interrupted: boolean; errorSet: boolean; error?: unknown } = {
            stop: false,
            interrupted: false,
            errorSet: false
          };
          const checkPrefetch = async () => {
            await checkCheap();
            if (prefetchState.stop) throw new HistoryPrefetchCancelled();
          };
          const requestDelta = (entry: HistoryEntry) => {
            const request = historyRequest(
              session => guardian.getDelta(guardianAccountId, entry.nonce).then(delta => ({ delta, session })),
              checkPrefetch,
              () => {
                deltaConcurrency.value = 1;
              }
            );
            // An abandoned request must not surface as an unhandled rejection; the loop rethrows it when awaited.
            request.catch(error => {
              if (error instanceof HistoryInterrupted) {
                prefetchState.interrupted = true;
                prefetchState.stop = true;
                return;
              }
              if (error instanceof HistoryPrefetchCancelled) {
                prefetchState.stop = true;
                return;
              }
              if (!prefetchState.stop && !prefetchState.errorSet) {
                prefetchState.errorSet = true;
                prefetchState.error = error;
              }
              prefetchState.stop = true;
            });
            return request;
          };
          const fillDeltaWindow = (currentPosition: number) => {
            const limit = Math.min(page.entries.length, currentPosition + deltaConcurrency.value);
            while (!prefetchState.stop && nextPrefetch < limit) {
              const index = nextPrefetch++;
              prefetched.set(index, requestDelta(page.entries[index]!));
            }
          };
          try {
            for (const [position, entry] of page.entries.entries()) {
              await check();
              fillDeltaWindow(position);
              const pending = prefetched.get(position)!;
              prefetched.delete(position);
              const answer = await pending.catch(error => {
                if (prefetchState.interrupted) throw new HistoryInterrupted();
                if (error instanceof HistoryPrefetchCancelled) {
                  throw prefetchState.errorSet ? prefetchState.error : new HistoryInterrupted();
                }
                throw error;
              });
              dataSession = answer.session;
              // The delta already parsed and mapped inside getDelta, so a summary missing from it is the operator's data.
              const encoded = answer.delta.deltaPayload?.txSummary?.data;
              if (typeof encoded !== 'string' || encoded.length === 0)
                throw new GuardianHistoryDataError('Guardian history delta carries no summary');
              await checkCheap();
              const decodeSession = unsupportedHistorySession;
              decodeScope = cacheScope();
              const decoded = await midenClientProxy
                .decodeGuardianHistoryWithP2ideCandidates(encoded, account.publicKey, recoveryBound)
                .catch(async (error: unknown) => {
                  if (isRecoveryContextReplacedError(error)) throw new HistoryInterrupted();
                  if (!isPipelineKillLink(error)) throw error;
                  if (await interrupted()) throw error;
                  throw new HistoryDecodeAborted(decodeSession, error);
                });
              for (const candidate of decoded.p2ideCandidates.fullNotes) {
                if (
                  !pageImportedP2ideIds.has(candidate.id) &&
                  !flushedFullP2ideNotes.has(candidate.id) &&
                  !pendingFullP2ideNotes.has(candidate.id)
                ) {
                  pendingFullP2ideNotes.set(candidate.id, candidate.bytes);
                }
                pendingPartialPublicNoteIds.delete(candidate.id);
              }
              for (const noteId of decoded.p2ideCandidates.partialPublicNoteIds) {
                if (
                  !pageImportedP2ideIds.has(noteId) &&
                  !flushedFullP2ideNotes.has(noteId) &&
                  !pendingFullP2ideNotes.has(noteId)
                ) {
                  pendingPartialPublicNoteIds.add(noteId);
                }
              }
              const record = recoveredHistoryRecord(
                account.publicKey,
                canonicalAccountId,
                network,
                operator,
                entry,
                answer.delta,
                decoded.summary
              );
              record.recoveredBadgeNetwork = provenBadgeNetwork() ?? '';
              pendingRecords.push(record);
              if (position === 0) {
                const inserted = await flushRecords(page.entries.length === 1);
                added += inserted;
                restored += inserted;
              } else if (pendingRecords.length >= HISTORY_WRITE_BATCH_SIZE) {
                const inserted = await flushRecords(false);
                added += inserted;
                restored += inserted;
              }
              if (
                flushedFullP2ideNotes.size + flushedPartialPublicNoteIds.size >= HISTORY_P2IDE_BATCH_SIZE ||
                flushedP2ideBytes.value >= HISTORY_P2IDE_BATCH_BYTES
              ) {
                await flushP2ideCandidates();
              }
            }
          } catch (pageError) {
            const isCleanupFatal = (err: unknown) =>
              err instanceof HistoryInterrupted ||
              err instanceof HistoryDecodeAborted ||
              err instanceof WebAssembly.RuntimeError ||
              err instanceof WalletStorageUnavailableError ||
              isPipelineKillLink(err) ||
              isWasmClientPoisonedError(err) ||
              isRecoveryContextReplacedError(err);
            if (
              prefetchState.interrupted &&
              (pageError instanceof HistoryDecodeAborted || !isCleanupFatal(pageError))
            ) {
              throw new HistoryInterrupted();
            }
            if (!isCleanupFatal(pageError) && !prefetchState.interrupted && !(await interrupted())) {
              // Discard unflushed tail rows and their P2IDE candidates so cleanup matches persisted rows only.
              pendingRecords = [];
              pendingFullP2ideNotes.clear();
              pendingPartialPublicNoteIds.clear();
              if (needsReconcile && !reconciled && loaded.rows) {
                try {
                  await flushRecords(true);
                } catch (cleanupError) {
                  if (isCleanupFatal(cleanupError)) throw cleanupError;
                }
              }
              try {
                await flushP2ideCandidates();
              } catch (cleanupError) {
                if (isCleanupFatal(cleanupError)) throw cleanupError;
              }
            }
            throw pageError;
          } finally {
            prefetchState.stop = true;
            prefetched.clear();
          }
          await checkCheap();
          if (pendingRecords.length > 0 || (!reconciled && loaded.rows)) {
            const inserted = await flushRecords(true);
            added += inserted;
            restored += inserted;
          }
          await flushP2ideCandidates();
          checkpoint = {
            ...checkpoint,
            cursor: page.nextCursor,
            seenCursors: [...checkpoint.seenCursors, ...(checkpoint.cursor ? [checkpoint.cursor] : [])].slice(
              -MAX_HISTORY_SEEN_CURSORS
            ),
            completed: !page.nextCursor,
            restored: checkpoint.restored + added,
            lowestNonce: page.entries.reduce<number | undefined>(
              (lowest, entry) => (lowest === undefined ? entry.nonce : Math.min(lowest, entry.nonce)),
              lowestNonce
            ),
            entryCount,
            failure: undefined,
            feeScope: undefined,
            deferredFailurePasses: undefined,
            abortedDecodePasses: undefined
          };
          await saveOrInterrupt(checkpoint);
        }
      } catch (thrown) {
        const error = thrown instanceof HistoryRequestFailed ? thrown.cause : thrown;
        if (error instanceof HistoryInterrupted || isPipelineKillLink(error)) throw error;
        if (error instanceof GuardianHistoryFeeUnavailableError) {
          if (await interrupted()) throw new HistoryInterrupted();
          await saveOrInterrupt({
            ...checkpoint,
            failure: 'fee-metadata',
            feeScope: decodeScope ?? cacheScope()
          });
          return { deferred: false, sourceFailures: sourceFailures + 1, restored, failed: true, deferredSources };
        }
        const failure = error instanceof Error ? classifyHistoryFailure(error) : 'invalid-data';
        if (failure !== 'invalid-data' && !isOwnOperator(ownOperators, operator)) {
          // Each class spends only its own count, once: a failed request its deferredFailurePasses, in the session its
          // attempt was issued in, and an aborted decode its abortedDecodePasses, only if it began in this session. A
          // failure neither carries, such as a failed fee lookup on the wallet's own node, defers the source uncounted.
          const session =
            thrown instanceof HistoryRequestFailed || thrown instanceof HistoryDecodeAborted
              ? thrown.session
              : undefined;
          const deferredFailurePasses =
            thrown instanceof HistoryRequestFailed
              ? (checkpoint.deferredFailurePasses ?? 0) + 1
              : checkpoint.deferredFailurePasses;
          const abortedDecodePasses =
            thrown instanceof HistoryDecodeAborted && thrown.session === unsupportedHistorySession
              ? (checkpoint.abortedDecodePasses ?? 0) + 1
              : checkpoint.abortedDecodePasses;
          const completed =
            (deferredFailurePasses ?? 0) >= MAX_UNSUPPORTED_HISTORY_PASSES ||
            (abortedDecodePasses ?? 0) >= MAX_ABORTED_DECODE_PASSES;
          const deferred = { ...checkpoint, failure, deferredFailurePasses, abortedDecodePasses, completed };
          await saveOrInterrupt(deferred);
          if (!completed) {
            deferredSources++;
            if (session === unsupportedHistorySession) deferredFailureHistorySources.add(id);
          }
          console.warn(`[GuardianHistory] Source deferred (${failure}): ${operator}`, error);
          continue;
        }
        // Data that fails a check fails the same way on every retry, so it is terminal once it repeats up to the
        // cap. The count is spent at most once per session, so a deferral restart does not ask the source again.
        const invalidDataPasses = failure === 'invalid-data' ? (checkpoint.invalidDataPasses ?? 0) + 1 : undefined;
        const saved = { ...checkpoint, failure, invalidDataPasses: invalidDataPasses ?? checkpoint.invalidDataPasses };
        await saveOrInterrupt(saved);
        sourceFailures++;
        if (failure === 'invalid-data' && dataSession === unsupportedHistorySession) invalidDataHistorySources.add(id);
        if (error instanceof HistoryDecodeAborted && error.session === unsupportedHistorySession)
          abortedDecodeHistorySources.add(id);
        console.warn(`[GuardianHistory] Source failed (${failure}): ${operator}`, error);
        if (invalidDataPasses !== undefined && invalidDataPasses >= MAX_UNSUPPORTED_HISTORY_PASSES)
          terminal.push(saved);
      }
    }
    if (terminal.length > 0 && sourceFailures === terminal.length && deferredSources === 0) {
      for (const capped of terminal) {
        await saveOrInterrupt({ ...capped, terminal: true });
      }
      return { deferred: false, sourceFailures, restored, failed: true, deferredSources };
    }
  } catch (error) {
    // Reported apart from a yield: an evicted run keeps its reservation until the next backend start, as for notes.
    if (isWasmClientPoisonedError(error))
      return { deferred: true, evicted: true, sourceFailures, restored, deferredSources };
    if (error instanceof HistoryInterrupted || isPipelineKillLink(error)) {
      return { deferred: true, sourceFailures, restored, deferredSources };
    }
    throw error;
  } finally {
    clearInterval(refresh);
    stopped = true;
    await ticks;
  }
  return { deferred: false, sourceFailures, restored, deferredSources };
}
