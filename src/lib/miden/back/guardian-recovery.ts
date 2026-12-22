import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';

import { restoreHistoryFromBackup } from 'lib/backup/refresh';
import {
  clearGuardianNoteRecoveryProgress,
  fetchGuardianNoteRecoveryProgress,
  type GuardianNoteRecoveryProgress,
  reportGuardianNoteRecoveryProgress
} from 'lib/guardian-note-recovery-progress';
import { findOwnSignerCommitment, resolveGuardianEndpoint } from 'lib/miden/guardian/account';
import { readGuardianHistoryGeneration } from 'lib/miden/guardian/history-storage';
import { registerGuardianOrigin } from 'lib/miden/guardian/native-http';
import { WalletSigner } from 'lib/miden/guardian/signer';
import { canonicalWalletAccountId } from 'lib/miden/sdk/helpers';
import { withWasmClientLock } from 'lib/miden/sdk/miden-client';
import { isPipelineKillLink } from 'lib/miden/sdk/sdk-error-code';
import { isWasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';
import { currentGuardianWriteGeneration, retireGuardianWritesForEndpointChange } from 'lib/miden/sync-backoff';
import { getAllUncompletedTransactions, isRotationAwaitingFunding } from 'lib/miden/transaction/get';
import {
  getEffectiveRpcUrl,
  getEndpointState,
  sameEndpointState,
  type EndpointState
} from 'lib/miden-chain/effective-endpoints';
import { b64ToU8 } from 'lib/shared/helpers';
import { WalletAccount } from 'lib/shared/types';

import { getAccountsWriteQueue } from './accounts-write-queue';
import {
  forgetUnsupportedHistorySources,
  recoverGuardianHistory,
  terminalGuardianHistoryGeneration
} from './guardian-history-recovery';
import { midenClientProxy } from './miden-client-proxy';
import { accountsUpdated, store } from './store';
import { doSync } from './sync-manager';
import type { Vault } from './vault';

// Guardian exposes canonical deltas through getDeltaHistory. Recover history
// after pending notes and the required device-key rotation. The notes pass
// can run before the rotation when the rotation waits for funds, because only
// this pass finds the notes that can pay for it.

export interface GuardianPendingNoteRecoveryResult {
  proposalNotes: number;
  publicNotes: number;
  sourceFailures: number;
  /**
   * Set when the run stopped early to get out of the way — the wallet locked
   * under it, or a transaction appeared. Not a failure: the caller releases the
   * account's reservation so it is retried in this same backend lifetime.
   */
  deferred: boolean;
  /**
   * Set when the deferral came from a lock eviction. The caller keeps the
   * reservation instead, so the pass resumes at the next backend start.
   */
  evicted: boolean;
}

/**
 * The live vault, or null when the wallet is locked.
 *
 * The recovery runs detached for minutes, so it must never hold a `Vault`
 * across those awaits: an auto-lock nulls the store's vault, and `withUnlocked`
 * only asserts the store is INITED (see `store.ts`), so nothing downstream
 * would notice. A captured vault would keep cold-signing Guardian requests
 * after the user locked, and `accountsUpdated` merges into state that `locked`
 * deliberately rebuilt empty ("Security stuff! ... Reset all properties!"),
 * repopulating `accounts`/`currentAccount` into a locked wallet's front state.
 * Resolving it at each point of use is the same defence the transaction
 * processor's `withUnlockedVault` provides for issue #313.
 */
function liveVault(): Vault | null {
  return store.getState().vault ?? null;
}

function isWalletLocked(): boolean {
  return liveVault() === null;
}

/**
 * Whether the run must stop and give the client back, checked between every
 * chunk. Kickoff-time gating is not enough: the run lasts minutes, and the
 * user can lock the wallet or start a transaction at any point inside it. A
 * transaction's short-deadline reads queued behind a recovery op get
 * deadline-killed — the "hot-key rotation always fails on the first try" bug
 * this feature's gating exists to avoid.
 *
 * Returns the reason to stop, or null to keep going.
 */
/**
 * True for the rejection the SW raises when it tears down the offscreen realm.
 *
 * This is expected traffic, not a broken source. On the extension the offscreen
 * client is on (`vite.background.config.ts`), read deadlines are armed at
 * DISPATCH, and recovery chunks are not critical ops — so an AutoSync read
 * queued behind a chunk trips its own 15s deadline while still waiting, and
 * `onDeadline` kills the realm, taking the chunk with it. Counting that as a
 * source failure would keep the account's reservation and strand the recovery
 * for the rest of the session; treated as a deferral it resumes from the
 * checkpoint on the next offer instead.
 *
 * An eviction of the op's lock hold is the same abandonment, whether it comes
 * from the inline path's own hold or is rehydrated from the offscreen realm by
 * the proxy. So is a call on a terminated client: the next offer runs on its
 * successor.
 */
function isAbortedOp(error: unknown): boolean {
  return isPipelineKillLink(error);
}

/** The proxy's context error, matched by name so this module does not import the class. */
function isRecoveryContextReplaced(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  try {
    return Reflect.get(error, 'name') === 'RecoveryContextReplacedError';
  } catch {
    return false;
  }
}

function recoveryContextReplaced(): Error {
  const error = new Error('recovery context replaced');
  error.name = 'RecoveryContextReplacedError';
  return error;
}

/** Opaque endpoint identity for a public checkpoint, with keys in deterministic order. */
export function publicBackfillScope(state: EndpointState, effectiveRpcUrl: string): string {
  const override = state.override;
  const fields =
    override &&
    Object.keys(override)
      .sort()
      .map(key => {
        const value = Reflect.get(override, key);
        return value === undefined ? [key] : [key, value];
      });
  const preimage = JSON.stringify([state.feeFaucetId ?? null, fields, effectiveRpcUrl]);
  return bytesToHex(sha256(new TextEncoder().encode(preimage)));
}

/** Defers the pass for an aborted op, recording whether the abort was an eviction. */
function deferAbortedOp(result: GuardianPendingNoteRecoveryResult, error: unknown): void {
  result.deferred = true;
  result.evicted = isWasmClientPoisonedError(error);
}

/** The shortest time between two reads of the in-flight transaction queue during the history pass. */
const HISTORY_QUEUE_READ_INTERVAL_MS = 1000;

interface EndpointFence {
  epoch: number;
  endpoints: EndpointState;
  publicScope: string;
}

function captureEndpointFence(): EndpointFence {
  const endpoints = getEndpointState();
  return {
    epoch: currentGuardianWriteGeneration(),
    endpoints,
    publicScope: publicBackfillScope(endpoints, getEffectiveRpcUrl())
  };
}

function endpointChanged(fence: EndpointFence): boolean {
  return currentGuardianWriteGeneration() !== fence.epoch || !sameEndpointState(fence.endpoints, getEndpointState());
}

async function clearProgressIfSameGeneration(accountId: string, generation: string): Promise<void> {
  try {
    if ((await readGuardianHistoryGeneration()) !== generation) return;
  } catch {
    return;
  }
  await clearGuardianNoteRecoveryProgress(accountId);
}

async function shouldYield(
  fence: EndpointFence
): Promise<'endpoint changed' | 'wallet locked' | 'transaction in flight' | null> {
  if (endpointChanged(fence)) return 'endpoint changed';
  if (isWalletLocked()) return 'wallet locked';
  try {
    if (!(await isSafeToRunNow())) return 'transaction in flight';
  } catch (error) {
    // Advisory check: a rejected Dexie query is no reason to abandon a run
    // that is otherwise making progress.
    console.warn('[GuardianRecovery] Could not check for live transactions mid-run; continuing:', error);
  }
  if (endpointChanged(fence)) return 'endpoint changed';
  return null;
}

/**
 * Upper bound on notes accepted from a Guardian's pending proposals. The
 * response is remote and only as trustworthy as the operator, and every entry
 * costs a base64 decode, a WASM deserialize, an RPC round trip and a store
 * write — so it is capped rather than iterated to whatever length arrives.
 *
 * Going over the cap is a failed source, so the pending flag stays set and the
 * account is retried on the next backend start rather than finishing over the
 * notes that did not fit. There is no cursor: the retry re-reads the pending
 * list from the top, and what makes that converge is the list SHRINKING as the
 * notes already imported get consumed and their proposals stop being pending.
 * An account holding more than this many notes that stay pending indefinitely
 * would need a cursor to finish, which is not built — it stays flagged, which
 * is the safe direction.
 */
const MAX_PROPOSAL_NOTES = 500;

/**
 * Proposals inspected at all. `MAX_PROPOSAL_NOTES` bounds what is kept, which
 * does not bound the work: a response listing a million proposals of the wrong
 * type is rejected entry by entry, and that iteration is itself the cost.
 */
const MAX_PROPOSALS_EXAMINED = 1_000;

/**
 * Proposal notes imported per offscreen op. The public backfill is chunked for
 * exactly this reason and the proposal import must be too: on mobile and
 * desktop `USE_OFFSCREEN_CLIENT` is off, so a single call runs inline and holds
 * the one WASM mutex — with no op deadline — for as long as it takes.
 */
const PROPOSAL_IMPORT_BATCH_SIZE = 25;

/**
 * Longest base64 note accepted from a Guardian. `MAX_PROPOSAL_NOTES` bounds the
 * COUNT; without a length bound too, a handful of entries can still be
 * gigabytes of string, and `b64ToU8` materializes each one as a second copy in
 * a service worker with no memory headroom. A serialized consume note is a few
 * KB, so this is orders of magnitude of slack.
 */
const MAX_PROPOSAL_NOTE_B64_LENGTH = 1_000_000;

interface GuardianClientContext {
  guardian: GuardianHttpClient;
  /** Hex account id (`0x…`) — Guardian request signing (`AuthDigest`) rejects the composite bech32 publicKey. */
  guardianAccountId: string;
}

interface GuardianPendingNotePayload {
  proposalNoteBytes: Uint8Array[];
  proposalFetchFailed: boolean;
}

function withHexPrefix(value: string): string {
  return value.startsWith('0x') ? value : `0x${value}`;
}

async function createGuardianClientContext(account: WalletAccount, endpoint?: string): Promise<GuardianClientContext> {
  // Prefer the cold key when the account has one (seed-based recovery). A
  // hot-key-only import carries no cold key at all — its note recovery signs
  // with the hot key instead, which the guardian accepts for these read
  // endpoints exactly as it does for the everyday proposal flow
  // (`front/guardian-manager` binds MultisigService to the hot signer).
  const useCold = Boolean(account.coldPublicKey);
  const signerPublicKey = useCold ? account.coldPublicKey : account.hotPublicKey;
  if (!signerPublicKey) {
    throw new Error(`Recovered Guardian account ${account.publicKey} is missing its cold public key`);
  }
  const commitment = await withWasmClientLock(async () => {
    const sdkAccount = await midenClientProxy.getAccount(account.publicKey);
    if (!sdkAccount) throw new Error(`Recovered Guardian account ${account.publicKey} is unavailable locally`);
    // Find this device's own signer by membership. Its slot is not fixed: a
    // membership change moves the slots.
    const own = await findOwnSignerCommitment(sdkAccount, signerPublicKey);
    if (own === undefined) {
      throw new Error(
        `Recovered Guardian account ${account.publicKey}: no on-chain signer holds this device's ` +
          `${useCold ? 'cold' : 'hot'} key`
      );
    }
    return own.startsWith('0x') ? own.slice(2) : own;
  });

  const guardianEndpoint = endpoint ?? resolveGuardianEndpoint(account);
  registerGuardianOrigin(guardianEndpoint);
  const guardian = new GuardianHttpClient(guardianEndpoint);
  guardian.setSigner(
    // Resolved per signature, never captured: a lock landing mid-run must stop
    // the signing key from signing anything further.
    new WalletSigner(withHexPrefix(signerPublicKey), withHexPrefix(commitment), (publicKey, wordHex) => {
      const vault = liveVault();
      if (!vault) throw new Error('Wallet is locked: refusing to sign a Guardian recovery request');
      return vault.signWord(publicKey, wordHex);
    })
  );
  return {
    guardian,
    guardianAccountId: canonicalWalletAccountId(account.publicKey)
  };
}

async function fetchProposalNotePayload(
  account: WalletAccount,
  context: GuardianClientContext
): Promise<GuardianPendingNotePayload> {
  try {
    const proposals = await context.guardian.getDeltaProposals(context.guardianAccountId);
    const proposalNoteBytes: Uint8Array[] = [];
    let undecodable = 0;
    let unsupportedVersion = 0;
    let malformed = 0;
    let truncated = false;
    // The proposal list, and every note list inside it, is remote input: bound
    // what is even LOOKED AT, not just what is kept. Otherwise an operator can
    // spend the service worker's CPU on a response of a million entries that
    // are all rejected.
    if (proposals.length > MAX_PROPOSALS_EXAMINED) truncated = true;
    for (const proposal of proposals.slice(0, MAX_PROPOSALS_EXAMINED)) {
      // Reached through optional chaining, not a bare dereference: one null
      // entry or one missing `deltaPayload` in a remote list would otherwise
      // throw past this loop and discard every note collected from the
      // proposals before it — the opposite of the per-note isolation below.
      const metadata = proposal?.deltaPayload?.metadata;
      if (metadata === undefined || metadata === null) {
        malformed++;
        continue;
      }
      if (metadata.proposalType !== 'consume_notes') continue;
      if (metadata.consumeNotesMetadataVersion !== 2) {
        // A consume proposal in a shape this build cannot read may still be
        // carrying notes. Skipping it silently would let the pass finish clean
        // and clear the one-shot flag over them, so it counts as a failed
        // source and the recovery is retried by a build that understands it.
        unsupportedVersion++;
        continue;
      }
      const encodedNotes = metadata.consumeNotesNotes ?? [];
      if (encodedNotes.length > MAX_PROPOSAL_NOTES) truncated = true;
      for (const encodedNote of encodedNotes.slice(0, MAX_PROPOSAL_NOTES)) {
        if (proposalNoteBytes.length >= MAX_PROPOSAL_NOTES) {
          truncated = true;
          break;
        }
        if (typeof encodedNote !== 'string' || encodedNote.length > MAX_PROPOSAL_NOTE_B64_LENGTH) {
          undecodable++;
          continue;
        }
        // Decode per note: the payload is remote, and `b64ToU8` throws on
        // malformed base64. One bad entry must not discard the notes already
        // collected from earlier proposals.
        try {
          proposalNoteBytes.push(b64ToU8(encodedNote));
        } catch {
          undecodable++;
        }
      }
      if (truncated) break;
    }
    if (truncated) {
      console.warn(
        `[GuardianRecovery] Guardian offered more proposal notes than the ${MAX_PROPOSAL_NOTES} cap for ` +
          `${account.publicKey}; importing what fits and keeping the recovery pending`
      );
    }
    // Counted rather than logged per entry: a hostile payload would otherwise
    // choose how many lines it writes to the console.
    console.log(
      `[GuardianRecovery] Pending proposals for ${account.publicKey}: ${proposals.length} proposals, ` +
        `${proposalNoteBytes.length} embedded consume notes, ${undecodable} undecodable, ` +
        `${unsupportedVersion} of an unsupported version, ${malformed} malformed`
    );
    return {
      proposalNoteBytes,
      proposalFetchFailed: undecodable > 0 || truncated || unsupportedVersion > 0 || malformed > 0
    };
  } catch (error) {
    console.warn(`[GuardianRecovery] Pending proposal lookup failed for ${account.publicKey}:`, error);
    return { proposalNoteBytes: [], proposalFetchFailed: true };
  }
}

/**
 * Account creation time (unix seconds) from the Guardian's `getState`
 * metadata. 0 on any failure or on a value that cannot be a creation time —
 * the scan-range resolver treats 0 as "unknown" and falls back to scanning
 * from genesis.
 *
 * The value only ever narrows the scan, so a wrong one silently costs
 * recovered notes: a timestamp in the future makes the resolver start at the
 * chain tip, the run then finds nothing and reports success, and the one-shot
 * flag clears. Since it comes from a remote operator (and from that host's
 * clock), anything at or beyond "now" is treated as unusable rather than
 * trusted.
 */
async function fetchAccountCreatedAtSeconds(account: WalletAccount, context: GuardianClientContext): Promise<number> {
  try {
    const state = await context.guardian.getState(context.guardianAccountId);
    const parsed = Date.parse(state.createdAt);
    if (Number.isNaN(parsed)) return 0;
    const createdAtSeconds = Math.floor(parsed / 1000);
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (createdAtSeconds <= 0 || createdAtSeconds > nowSeconds) {
      console.warn(
        `[GuardianRecovery] Ignoring implausible createdAt "${state.createdAt}" for ${account.publicKey}; ` +
          'scanning from genesis instead'
      );
      return 0;
    }
    return createdAtSeconds;
  } catch (error) {
    console.warn(`[GuardianRecovery] Account createdAt lookup failed for ${account.publicKey}:`, error);
    return 0;
  }
}

/**
 * Blocks per public-backfill chunk. Bounds the node reads one chunk makes
 * (they run without the WASM mutex, #2266; only the import of the notes they
 * keep takes it) and sets the granularity of the progress card.
 */
const PUBLIC_BACKFILL_CHUNK_BLOCKS = 200_000;

/**
 * A resumable pass reuses the progress record as its checkpoint.
 *
 * Deferring for a transaction is not rare — it is the norm. The recovery's job
 * is to make consumable notes visible, auto-consume is on by default
 * (`DEFAULT_AUTO_CONSUME`), and the SW enqueues a consume for every newly
 * visible native-asset note, so importing notes MANUFACTURES the transactions
 * that make `shouldYield` fire. Without a checkpoint each deferral would throw
 * the whole pass away and the next one would re-pay the transport drain, the
 * Guardian client setup, the proposal imports and the scan-range resolution
 * before reaching the block it had already got to — a wallet that never
 * finishes recovering.
 *
 * Only a pass with NO source failures may be checkpointed: the record carries a
 * block watermark, not a failure count, so resuming past a failed source would
 * let a later clean pass clear the one-shot pending flag over notes that were
 * never imported.
 */
type ResumePoint = { step: 'public'; block: number } | { step: 'history' };

function resumePointFor(
  account: WalletAccount,
  progress: GuardianNoteRecoveryProgress | null,
  historyGeneration: string,
  publicScope: string
): ResumePoint | null {
  if (!progress || progress.accountId !== account.publicKey) return null;
  // `sourcesClean` is what makes the watermark trustworthy, and it must be
  // present: the `finally` below only discards a failed pass's record on a
  // GRACEFUL exit, and the service worker being evicted mid-run is a case the
  // rest of this feature explicitly plans for. Without this check, a pass whose
  // transport drain failed — or whose earlier backfill chunk failed while a
  // later one advanced the watermark past it — is resumed, completes cleanly,
  // and clears the one-shot flag over notes nothing ever imported.
  //
  // Staleness is deliberately NOT considered. An old record is exactly the case
  // worth resuming: it means the run died rather than finished.
  if (progress.sourcesClean !== true) return null;
  // Every resumable step resumes only for the wallet that wrote it: a record
  // from another history generation (or from before generations were
  // recorded) gets a full pass. A history step is written only after a clean
  // notes pass, so its retry skips straight to history; `history-failed` is
  // terminal and never resumed.
  if (progress.historyGeneration !== historyGeneration) return null;
  // A public, history or history-partial checkpoint resumes only for the endpoint that wrote it.
  // An absent or different scope starts over cleanly.
  if (progress.publicScope !== publicScope) return null;
  if (progress.step === 'history' || progress.step === 'history-partial') return { step: 'history' };
  if (progress.step !== 'public' || progress.syncedToBlock === undefined) return null;
  return { step: 'public', block: progress.syncedToBlock };
}

export async function recoverPendingNotes(
  account: WalletAccount,
  historyGeneration: string,
  fence: EndpointFence = captureEndpointFence()
): Promise<GuardianPendingNoteRecoveryResult> {
  const result: GuardianPendingNoteRecoveryResult = {
    proposalNotes: 0,
    publicNotes: 0,
    sourceFailures: 0,
    deferred: false,
    evicted: false
  };

  // Highest watermark this pass has persisted, so the deferral log can say
  // whether there is anything to resume from. Null until the public step runs.
  let checkpointedBlock: number | null = null;
  // The same endpoint must own the selected cursor and every subsequent public read.
  const phase = { generation: historyGeneration, endpoints: fence.endpoints };
  const { publicScope } = fence;
  const assertPublicPhase = (generation: string) => {
    if (generation !== phase.generation || endpointChanged(fence)) {
      throw recoveryContextReplaced();
    }
  };

  let resume: ResumePoint | null = null;
  try {
    resume = resumePointFor(
      account,
      await fetchGuardianNoteRecoveryProgress(account.publicKey),
      historyGeneration,
      publicScope
    );
  } catch (error) {
    console.warn(`[GuardianRecovery] Could not read the checkpoint for ${account.publicKey}; starting over:`, error);
  }
  if (endpointChanged(fence)) {
    result.deferred = true;
    return result;
  }
  const resumeFromBlock = resume?.step === 'public' ? resume.block : null;
  console.log(
    `[GuardianRecovery] Recovering pending notes for ${account.publicKey}` +
      (resume === null
        ? '...'
        : resume.step === 'history'
          ? ' (resuming at the history phase)'
          : ` (resuming the public backfill at block ${resume.block})`)
  );

  try {
    let context: GuardianClientContext | undefined;
    let createdAtSeconds = 0;

    // Source 1: drain the private-note transport backlog.
    //
    // Re-run on a RESUMED pass as well, unlike source 2. This is the wallet's
    // only caller of the SDK's `fetchPrivate`, so a private note that lands in
    // the transport while the pass is deferred is fetched by nothing else —
    // and once a later pass finishes cleanly the one-shot flag clears and no
    // pass ever runs again. It is a single short op and `mode: 'all'` re-reads
    // the whole backlog, so repeating it costs almost nothing.
    //
    // The progress write is skipped when resuming: it would downgrade this
    // account's entry from `public` or `history` back to `transport` and lose the
    // very checkpoint being resumed from.
    if (resume === null) {
      await reportGuardianNoteRecoveryProgress({ accountId: account.publicKey, step: 'transport' });
      if (endpointChanged(fence)) {
        result.deferred = true;
        result.sourceFailures = 0;
        return result;
      }
    }
    try {
      await midenClientProxy.drainPrivateNoteTransport();
    } catch (error) {
      if (isAbortedOp(error)) {
        deferAbortedOp(result, error);
        console.warn(`[GuardianRecovery] Transport drain aborted with the offscreen realm for ${account.publicKey}`);
        return result;
      }
      if (endpointChanged(fence)) {
        result.deferred = true;
        result.sourceFailures = 0;
        return result;
      }
      result.sourceFailures++;
      console.warn(`[GuardianRecovery] Private-note transport drain failed for ${account.publicKey}:`, error);
    }

    const yieldedBeforeProposals = await shouldYield(fence);
    if (yieldedBeforeProposals) {
      result.deferred = true;
      console.warn(`[GuardianRecovery] Yielding (${yieldedBeforeProposals}) before proposals for ${account.publicKey}`);
      return result;
    }

    // Source 2 is skipped on a resumed pass, because re-importing the same
    // proposal notes is the expensive half to repeat. What makes that safe is
    // `sourcesClean` on the record: reaching the `public` step does NOT by
    // itself mean this source succeeded (a failure here only increments a
    // counter and falls through), so the resume point is gated on the writing
    // pass having been failure-free — see `resumePointFor`.
    if (resume === null) {
      // Source 2: notes embedded in pending consume proposals.
      await reportGuardianNoteRecoveryProgress({ accountId: account.publicKey, step: 'proposals' });
      if (endpointChanged(fence)) {
        result.deferred = true;
        result.sourceFailures = 0;
        return result;
      }
      try {
        context = await createGuardianClientContext(account);
      } catch (error) {
        // The setup reads the account through the offscreen realm, so it can be
        // aborted by a deadline kill like every other dispatch here — expected
        // traffic, not a broken source. Counting it as a failure would strand
        // the account for the rest of the backend's lifetime AND skip the
        // public backfill, which needs this context for the creation block.
        if (isAbortedOp(error)) {
          deferAbortedOp(result, error);
          console.warn(
            `[GuardianRecovery] Guardian client setup aborted with the offscreen realm for ${account.publicKey}`
          );
          return result;
        }
        if (endpointChanged(fence)) {
          result.deferred = true;
          result.sourceFailures = 0;
          return result;
        }
        result.sourceFailures++;
        console.warn(`[GuardianRecovery] Guardian client setup failed for ${account.publicKey}:`, error);
      }
      if (context && endpointChanged(fence)) {
        result.deferred = true;
        result.sourceFailures = 0;
        return result;
      }
      if (context) {
        const payload = await fetchProposalNotePayload(account, context);
        if (endpointChanged(fence)) {
          result.deferred = true;
          result.sourceFailures = 0;
          return result;
        }
        if (payload.proposalFetchFailed) result.sourceFailures++;
        // Batched so no single op holds the WASM mutex for the whole payload.
        for (let start = 0; start < payload.proposalNoteBytes.length; start += PROPOSAL_IMPORT_BATCH_SIZE) {
          const batch = payload.proposalNoteBytes.slice(start, start + PROPOSAL_IMPORT_BATCH_SIZE);
          const yielded = await shouldYield(fence);
          if (yielded) {
            result.deferred = true;
            console.warn(`[GuardianRecovery] Yielding (${yielded}) mid-proposal-import for ${account.publicKey}`);
            return result;
          }
          try {
            const imported = await midenClientProxy.importRecoveryNoteBytes(batch);
            result.proposalNotes += imported.imported;
            result.sourceFailures += imported.failures;
          } catch (error) {
            if (isAbortedOp(error)) {
              deferAbortedOp(result, error);
              console.warn(
                `[GuardianRecovery] Proposal import aborted with the offscreen realm for ${account.publicKey}`
              );
              return result;
            }
            if (endpointChanged(fence)) {
              result.deferred = true;
              result.sourceFailures = 0;
              return result;
            }
            result.sourceFailures++;
            console.warn(`[GuardianRecovery] Proposal note import failed for ${account.publicKey}:`, error);
          }
          if (endpointChanged(fence)) {
            result.deferred = true;
            result.sourceFailures = 0;
            return result;
          }
          // Re-stamped per batch, not per phase: the record ages out after
          // GUARDIAN_NOTE_RECOVERY_PROGRESS_STALE_MS, and the whole proposal
          // phase can outlast that — the card would vanish mid-run and the
          // user would think it had finished.
          await reportGuardianNoteRecoveryProgress({ accountId: account.publicKey, step: 'proposals' });
          if (endpointChanged(fence)) {
            result.deferred = true;
            result.sourceFailures = 0;
            return result;
          }
        }
        createdAtSeconds = await fetchAccountCreatedAtSeconds(account, context);
        if (endpointChanged(fence)) {
          result.deferred = true;
          result.sourceFailures = 0;
          return result;
        }
      }
    }

    // Source 3: public notes by account tag, scanned from the account's
    // creation block (not genesis) in bounded chunks with live progress.
    //
    // Skipped when the Guardian was unreachable on a fresh pass: `createdAt`
    // would be unknown, which means scanning genesis→tip, and the same failure
    // keeps the pending flag set — so every backend start would re-walk the
    // whole chain, forever, for an account whose cold key or local record is
    // permanently absent. A resumed pass has its range from the checkpoint and
    // does not need the Guardian at all.
    if (resume === null && !context) {
      console.warn(
        `[GuardianRecovery] Skipping the public backfill for ${account.publicKey}: ` +
          'no Guardian client, so the creation block is unknown and the scan would start at genesis'
      );
      return result;
    }

    // A history resume follows a clean notes pass, which already finished the backfill.
    if (resume?.step !== 'history') {
      try {
        assertPublicPhase(await readGuardianHistoryGeneration());
        const reportPublic = async (progress: GuardianNoteRecoveryProgress): Promise<void> => {
          assertPublicPhase(await readGuardianHistoryGeneration());
          await reportGuardianNoteRecoveryProgress({ ...progress, publicScope });
          assertPublicPhase(await readGuardianHistoryGeneration());
        };
        // On a resumed pass only the chain tip is needed, and passing 0 makes the
        // resolver return it after ONE header read instead of binary-searching
        // for a creation block the checkpoint already supersedes.
        const range = await midenClientProxy.resolveRecoveryScanRange(
          resumeFromBlock === null ? createdAtSeconds : 0,
          phase
        );
        const latestBlock = range.latestBlock;
        const startBlock = resumeFromBlock === null ? range.startBlock : Math.min(resumeFromBlock, latestBlock);
        console.log(`[GuardianRecovery] Public backfill for ${account.publicKey}: blocks ${startBlock}-${latestBlock}`);
        await reportPublic({
          accountId: account.publicKey,
          step: 'public',
          startBlock,
          syncedToBlock: startBlock,
          latestBlock,
          sourcesClean: result.sourceFailures === 0,
          historyGeneration
        });
        checkpointedBlock = result.sourceFailures === 0 ? startBlock : null;
        let scannedToBlock = startBlock;
        // A work list rather than a fixed stride, because a chunk can come back
        // `saturated` - too wide for the node, or holding more tag matches than
        // one op should import. Halves are pushed to the FRONT, so ranges are
        // still completed in ascending order and `scannedToBlock` stays a true
        // watermark. Each retry is its own offscreen op, which is the point: the
        // narrowing happens between ops, not inside one holding the WASM mutex.
        const pending: Array<[number, number, number]> = [];
        for (let blockFrom = startBlock; blockFrom <= latestBlock; blockFrom += PUBLIC_BACKFILL_CHUNK_BLOCKS) {
          pending.push([blockFrom, Math.min(latestBlock, blockFrom + PUBLIC_BACKFILL_CHUNK_BLOCKS - 1), 0]);
        }
        while (pending.length > 0) {
          const [blockFrom, blockTo, noteOffset] = pending.shift()!;
          const yielded = await shouldYield(fence);
          if (yielded) {
            result.deferred = true;
            console.warn(`[GuardianRecovery] Yielding (${yielded}) mid-backfill for ${account.publicKey}`);
            return result;
          }
          assertPublicPhase(await readGuardianHistoryGeneration());
          try {
            const chunk = await midenClientProxy.recoverPublicNotesRange(
              account.publicKey,
              blockFrom,
              blockTo,
              noteOffset,
              phase
            );
            result.publicNotes += chunk.imported;
            result.sourceFailures += chunk.failures;
            if (chunk.saturated && blockTo > blockFrom) {
              const midpoint = blockFrom + Math.floor((blockTo - blockFrom) / 2);
              pending.unshift([blockFrom, midpoint, 0], [midpoint + 1, blockTo, 0]);
            } else if (chunk.saturated) {
              // Unsplittable and still saturated. The flag comes over the realm
              // boundary as JSON, so this is also the guard that keeps a bogus
              // `saturated` from looping forever on a one-block range.
              result.sourceFailures++;
              console.warn(`[GuardianRecovery] Block ${blockFrom} stayed saturated for ${account.publicKey}; skipping`);
            } else if (chunk.nextNoteOffset !== undefined && chunk.nextNoteOffset > noteOffset) {
              // The range fits but its notes do not: same range, next page. The
              // strict advance is what makes this terminate - the offset crosses
              // the realm boundary as JSON, and one that failed to move would
              // re-run this page forever.
              pending.unshift([blockFrom, blockTo, chunk.nextNoteOffset]);
            } else {
              if (chunk.nextNoteOffset !== undefined) {
                result.sourceFailures++;
                console.warn(
                  `[GuardianRecovery] Blocks ${blockFrom}-${blockTo} asked to resume at note ` +
                    `${chunk.nextNoteOffset}, which does not advance past ${noteOffset}; skipping the rest`
                );
              }
              // Only a range that actually completed advances the reported
              // progress, so the card never claims one it skipped or half-did.
              scannedToBlock = blockTo;
            }
          } catch (error) {
            if (isAbortedOp(error)) {
              deferAbortedOp(result, error);
              console.warn(
                `[GuardianRecovery] Backfill chunk ${blockFrom}-${blockTo} aborted with the offscreen realm; ` +
                  `will resume ${account.publicKey} from block ${scannedToBlock}`
              );
              return result;
            }
            if (isRecoveryContextReplaced(error)) {
              if (endpointChanged(fence)) {
                result.deferred = true;
                result.sourceFailures = 0;
              } else {
                result.sourceFailures++;
              }
              return result;
            }
            result.sourceFailures++;
            console.warn(
              `[GuardianRecovery] Public backfill chunk ${blockFrom}-${blockTo} failed for ${account.publicKey}:`,
              error
            );
          }
          await reportPublic({
            accountId: account.publicKey,
            step: 'public',
            startBlock,
            syncedToBlock: scannedToBlock,
            latestBlock,
            // Re-stamped per chunk: a failure anywhere in this pass makes the
            // watermark unusable as a resume point, including for a pass that
            // never reaches its `finally` because the realm was evicted.
            sourcesClean: result.sourceFailures === 0,
            historyGeneration
          });
          checkpointedBlock = result.sourceFailures === 0 ? scannedToBlock : null;
        }
      } catch (error) {
        if (isAbortedOp(error)) {
          deferAbortedOp(result, error);
          console.warn(`[GuardianRecovery] Public backfill aborted with the offscreen realm for ${account.publicKey}`);
          return result;
        }
        if (endpointChanged(fence)) {
          result.deferred = true;
          result.sourceFailures = 0;
          return result;
        }
        if (isRecoveryContextReplaced(error)) {
          result.sourceFailures++;
          return result;
        }
        result.sourceFailures++;
        console.warn(`[GuardianRecovery] Public account-tag recovery failed for ${account.publicKey}:`, error);
      }
    }

    const yieldedBeforeSync = await shouldYield(fence);
    if (yieldedBeforeSync) {
      result.deferred = true;
      console.warn(
        `[GuardianRecovery] Yielding (${yieldedBeforeSync}) before the closing sync for ${account.publicKey}`
      );
      return result;
    }
    if (resume?.step !== 'history') {
      const generation = await readGuardianHistoryGeneration();
      if (endpointChanged(fence)) {
        result.deferred = true;
        result.sourceFailures = 0;
        return result;
      }
      if (generation !== phase.generation) {
        result.sourceFailures++;
        return result;
      }
    }
    await doSync(true);
    if (endpointChanged(fence)) {
      result.deferred = true;
      result.sourceFailures = 0;
      return result;
    }
    console.log(
      `[GuardianRecovery] Pending notes for ${account.publicKey}: ` +
        `proposal notes imported=${result.proposalNotes}, ` +
        `public notes imported=${result.publicNotes}, ` +
        `source failures=${result.sourceFailures}`
    );
    return result;
  } finally {
    // Keep the record ONLY as a checkpoint for a clean deferral — that is what
    // lets the next pass resume at the block this one reached instead of
    // redoing every source. Any other exit clears it: a finished pass has
    // nothing left to narrate, and a pass that failed a source must start over
    // (the record carries a watermark, not a failure count, so resuming past a
    // failed source could clear the pending flag over notes never imported).
    const changed = endpointChanged(fence);
    if (result.deferred && result.sourceFailures === 0 && !changed) {
      // Only the public step writes a resumable watermark, so a deferral before
      // it has nothing to resume from — saying otherwise sends whoever reads
      // this looking for a checkpoint that was never written.
      console.log(
        resume?.step === 'history'
          ? `[GuardianRecovery] Keeping the checkpoint for ${account.publicKey} to resume at the history phase`
          : checkpointedBlock === null
            ? `[GuardianRecovery] Deferring ${account.publicKey} before the backfill; the next pass starts over`
            : `[GuardianRecovery] Keeping the checkpoint for ${account.publicKey} to resume from block ${checkpointedBlock}`
      );
    } else if (changed) {
      await clearProgressIfSameGeneration(account.publicKey, historyGeneration);
    } else {
      await clearGuardianNoteRecoveryProgress(account.publicKey);
    }
  }
}

/** A finished run's kept reservation: the wallet generation it belongs to, whether a source failed, and whether eviction stopped it. */
interface KeptReservation {
  generation: string | undefined;
  failed: boolean;
  evicted?: boolean;
}

/**
 * Each account's recovery reservation. Absent means free, null means a run (or
 * the start gate) holds it in flight, and a KeptReservation means a finished
 * run keeps it. A pass that FAILED a source keeps it, so an account gets at
 * most one such attempt per unlock: the flag stays set for the next unlock or
 * backend start to retry, without GuardianRecoveryProvider's 5s poll re-running
 * the full drain/backfill in a loop against a persistently failing source. A
 * notes or history pass deferred by a lock eviction keeps it too and resumes
 * from its checkpoint at the next backend start, since a re-offer would re-run
 * an op that can hold the mutex for the whole watchdog on every lap. A clean
 * pass and a terminal history failure keep it once the flag is cleared, so the
 * cleared flag is the stop.
 *
 * A reservation is released again only where the run never really got its
 * turn (a refused start, a rejected eligibility query, or a wallet lock), since
 * those are transient and should be retried within this same backend lifetime,
 * where a flag write does not land, for the next offer, and after a clean notes
 * pass whose history waits for the key rotation, so the history pass can start
 * in this backend lifetime once the rotation lands. A kept one with
 * `failed` set is released by the next lock (`releaseGuardianRecoveriesOnLock`),
 * so the provider offers it again; a run queued or in flight yields to the lock
 * through `shouldYield` on its own.
 *
 * Every kept reservation belongs to the wallet generation its run took: a
 * wallet replaced since then, by a seed or file restore that sets the flag
 * again, is admitted on its next offer. A run marks its reservation kept only
 * once it has nothing left to await. A run's null is released only by that
 * run's own terminal exits, which return at once, so a null seen at a kept
 * write is the run's own.
 */
const reservations = new Map<string, KeptReservation | null>();

/** Bumped by every lock, so a run that ends after one knows its entry is already due for release. */
let lockEpoch = 0;

/** Last observed endpoint generation and state from `sync-backoff` and `effective-endpoints`. */
let lastSyncedEndpointEpoch = currentGuardianWriteGeneration();
let lastSyncedEndpointState: EndpointState | undefined;

/**
 * Purges failed and lock-evicted reservations and resets per-session history
 * source exclusions whenever an endpoint override change moved the shared
 * endpoint generation or effective endpoint state.
 */
function syncEndpointEpoch(): void {
  const currentEpoch = currentGuardianWriteGeneration();
  const currentEndpoints = getEndpointState();
  if (
    currentEpoch === lastSyncedEndpointEpoch &&
    (lastSyncedEndpointState === undefined || sameEndpointState(currentEndpoints, lastSyncedEndpointState))
  ) {
    lastSyncedEndpointState = currentEndpoints;
    return;
  }
  lastSyncedEndpointEpoch = currentEpoch;
  lastSyncedEndpointState = currentEndpoints;
  for (const [publicKey, held] of reservations) {
    if (held?.failed || held?.evicted) reservations.delete(publicKey);
  }
  forgetUnsupportedHistorySources();
}

/**
 * The backend's lock hook. Frees every account a failed source held, so the
 * provider offers it again after the next unlock, as the partial-history card
 * promises, and starts a new session for the history sources that answered
 * unsupported, whose data failed a check, or whose operator the account may
 * never have used could not be read (deferredFailurePasses) or decoded
 * (abortedDecodePasses), so that pass asks them again unless they are at
 * MAX_UNSUPPORTED_HISTORY_PASSES or, for a decode, MAX_ABORTED_DECODE_PASSES.
 * A wallet-side failure that spends neither count, such as a failed fee
 * lookup, has no cap.
 */
export function releaseGuardianRecoveriesOnLock(): void {
  lockEpoch++;
  for (const [publicKey, held] of reservations) {
    if (held?.failed) reservations.delete(publicKey);
  }
  forgetUnsupportedHistorySources();
}

/**
 * The backend's endpoint-change hook. Advances the recovery endpoint epoch so
 * any in-flight run discards its reservation and stale checkpoint on exit, and
 * clears prior failed/evicted reservations and history exclusions immediately.
 */
export function releaseGuardianRecoveriesOnEndpointChange(): void {
  retireGuardianWritesForEndpointChange();
  syncEndpointEpoch();
}

/**
 * Recoveries run one at a time. They are long, they monopolize the single
 * WASM/offscreen client, and they narrate their progress through one shared
 * storage record — so two concurrent runs would both contend for that client
 * and interleave their progress writes, blanking each other's card. Seed
 * recovery flags EVERY adopted account, so more than one eligible account is
 * the normal case, not an edge case.
 */
let recoveryQueue: Promise<void> = Promise.resolve();

/**
 * Start the detached pending-note recovery for a seed-recovered account, but
 * only once it cannot collide with a live transaction: the mandatory hot-key
 * rotation must have landed and no transaction may be queued or generating —
 * on ANY account, since every account shares the single WASM/offscreen
 * client. The recovery holds that client for long stretches; a concurrent
 * transaction's short-deadline reads queue behind it and get deadline-killed
 * — the "hot-key rotation always fails on the first try" bug. The trigger
 * lives in the frontend (GuardianRecoveryProvider), which retries until this
 * returns true.
 *
 * One exception: a rotation that waits for funds starts the notes pass (see
 * `notesPassDueBeforeRotation`). The same transaction check applies to it.
 *
 * Returns true when the recovery was started (it then runs detached), false
 * when the account is ineligible or busy right now.
 */
export async function maybeStartGuardianRecovery(account: WalletAccount): Promise<boolean> {
  if (!account.guardianNoteRecoveryPending) return false;
  if (account.requiresHotKeyRotation && !(await notesPassDueBeforeRotation(account))) return false;
  syncEndpointEpoch();
  const gateFence = captureEndpointFence();
  const held = reservations.get(account.publicKey);
  if (held === null) return false;
  if (held !== undefined) {
    // Admission puts the reservation back in flight, which already reserves the slot for the run that follows.
    if (!(await admitReplacedWallet(account.publicKey, held))) {
      syncEndpointEpoch();
      return false;
    }
  } else {
    // Reserve the slot BEFORE awaiting: concurrent requests for the same
    // account (popup + full page both mount the provider) would otherwise both
    // pass the check above while the first one's Dexie query is in flight.
    reservations.set(account.publicKey, null);
  }
  try {
    // A terminal history checkpoint (a node's "no fee" answer, or an own operator's unsupported answer or a
    // source's invalid data marked at the cap) whose run could not clear the flag clears it here, so the gate
    // never holds the flag itself. A terminal checkpoint of the current generation exists only after a clean
    // notes pass, since the history phase runs only after one, so nothing is left for a run to recover. The clear
    // is bound to the generation the gate judged, so a wallet imported since then answers 'replaced' and keeps its
    // own flag.
    const terminalGeneration = await terminalGuardianHistoryGeneration(account);
    if (endpointChanged(gateFence)) {
      reservations.delete(account.publicKey);
      return false;
    }
    if (terminalGeneration !== null) {
      if ((await clearPendingFlag(account, terminalGeneration, gateFence)) === 'cleared') {
        keepReservation(account.publicKey, { generation: terminalGeneration, failed: false });
      }
      return false;
    }
    if (!(await isSafeToRunNow()) || endpointChanged(gateFence)) {
      reservations.delete(account.publicKey);
      return false;
    }
  } catch (error) {
    // Release the reservation: a rejected Dexie query is transient, and
    // holding the slot would make the account unstartable for the rest of
    // this backend's lifetime while its pending flag stays set.
    reservations.delete(account.publicKey);
    throw error;
  }

  // Queued rather than launched: `recoveryQueue` serializes runs across
  // accounts. The `catch` is belt-and-braces — `runDetachedRecovery` swallows
  // its own errors, but a rejection here would short-circuit every later
  // `.then` and strand accounts that are already marked started.
  recoveryQueue = recoveryQueue.then(() => runDetachedRecovery(account, gateFence)).catch(() => {});
  return true;
}

/**
 * Whether a kept reservation belongs to a wallet generation that has been
 * replaced since. A read that rejects counts as unchanged. The reservation is
 * taken back in flight only if it is still the one read before the await, so of
 * two racing starts, or a start racing a lock, only one wins it.
 */
async function admitReplacedWallet(publicKey: string, held: KeptReservation): Promise<boolean> {
  if (held.generation === undefined) return false;
  let current: string;
  try {
    current = await readGuardianHistoryGeneration();
  } catch {
    return false;
  }
  if (current === held.generation || reservations.get(publicKey) !== held) return false;
  reservations.set(publicKey, null);
  return true;
}

/** Marks a run's reservation kept. The null check is defence in depth: only the run itself releases its null. */
function keepReservation(publicKey: string, kept: KeptReservation): void {
  if (reservations.get(publicKey) === null) reservations.set(publicKey, kept);
}

/**
 * Whether a rotation-pending account may run its notes pass before the rotation.
 *
 * The rotation pays its fee from the vault. When the vault is empty, the gate
 * waits for native notes in the live claimable list and claims them. Notes that
 * were committed before the recovery reach that list only through this pass, so
 * a strict "rotation first" rule deadlocks: the rotation waits for funds, the
 * funds wait for this pass, and this pass waits for the rotation. So when the
 * rotation waits for funds (the gate shows its funding panel), the notes pass
 * runs. History still waits for the rotation (see `runDetachedRecovery`).
 *
 * A clean notes pass leaves a history checkpoint of this wallet's generation.
 * When one exists the notes pass is done, and only the rotation unblocks the
 * rest, so this returns false and the account is not run again until then.
 */
async function notesPassDueBeforeRotation(account: WalletAccount): Promise<boolean> {
  if (!(await isRotationAwaitingFunding(account.publicKey, account.hotKeyRotationRequest))) return false;
  const progress = await fetchGuardianNoteRecoveryProgress(account.publicKey);
  const generation = await readGuardianHistoryGeneration();
  const publicScope = publicBackfillScope(getEndpointState(), getEffectiveRpcUrl());
  return resumePointFor(account, progress, generation, publicScope)?.step !== 'history';
}

/**
 * No transaction queued or generating on ANY account — they all share the one
 * WASM/offscreen client, and a transaction's short-deadline reads queued
 * behind the recovery get deadline-killed.
 */
async function isSafeToRunNow(): Promise<boolean> {
  const uncompleted = await getAllUncompletedTransactions();
  return uncompleted.length === 0;
}

/**
 * The detached recovery itself. Never throws. The pending flag is cleared
 * after a pass in which every source succeeded, or after a terminal history
 * failure that no retry can finish; a failed or interrupted run leaves it set
 * and a later unlock or backend start retries. Every source is idempotent
 * (imports and syncs, no destructive step).
 */
async function runDetachedRecovery(account: WalletAccount, fence: EndpointFence): Promise<void> {
  // Re-check at the head of the queue, not just at kickoff: this entry may
  // have waited out another account's whole recovery, and the user can have
  // locked the wallet, started a transaction or switched endpoints in the meantime.
  const yieldedAtTurn = await shouldYield(fence);
  if (yieldedAtTurn) {
    reservations.delete(account.publicKey);
    console.log(`[GuardianRecovery] Deferring recovery for ${account.publicKey} at its turn: ${yieldedAtTurn}`);
    return;
  }

  console.log(`[GuardianRecovery] Starting detached pending-note recovery for ${account.publicKey}`);
  const epoch = lockEpoch;
  // Set on each exit that keeps the reservation with the flag set for a failed or deferred source.
  let failed = false;
  let generation: string | undefined;
  try {
    // Read once, first: the notes pass's resume point, every history write and the flag clear
    // all belong to the wallet this generation names.
    generation = await readGuardianHistoryGeneration();
    const result = await recoverPendingNotes(account, generation, fence);
    if (result.deferred && result.evicted) {
      if (endpointChanged(fence)) {
        await clearProgressIfSameGeneration(account.publicKey, generation);
        reservations.delete(account.publicKey);
      } else {
        keepReservation(account.publicKey, { generation, failed: false, evicted: true });
      }
      console.warn(
        `[GuardianRecovery] Recovery for ${account.publicKey} deferred by a lock eviction; will resume on the next start`
      );
      return;
    }
    if (result.deferred) {
      // Giving way is not a failing source: release the reservation so the
      // provider's poll restarts this account once the wallet is free again,
      // instead of waiting for the next backend start.
      if (endpointChanged(fence)) {
        await clearProgressIfSameGeneration(account.publicKey, generation);
      }
      reservations.delete(account.publicKey);
      console.warn(`[GuardianRecovery] Recovery for ${account.publicKey} deferred; will be re-offered`);
      return;
    }
    if (result.sourceFailures > 0) {
      failed = true;
      console.warn(
        `[GuardianRecovery] Keeping recovery pending for ${account.publicKey}: ` +
          `${result.sourceFailures} source(s) failed; will retry on the next unlock or backend start`
      );
      return;
    }
    // A rotation-pending account ran this pass only because its rotation waits
    // for funds. History waits for the rotation, so the flag stays set. The
    // history checkpoint makes the next pass skip to history, and it stops new
    // notes passes until then. The release lets the provider start that pass
    // once the rotation lands.
    if (account.requiresHotKeyRotation) {
      if (endpointChanged(fence)) {
        reservations.delete(account.publicKey);
        return;
      }
      await reportGuardianNoteRecoveryProgress({
        accountId: account.publicKey,
        step: 'history',
        operator: resolveGuardianEndpoint(account),
        sourcesClean: true,
        historyGeneration: generation,
        publicScope: fence.publicScope
      });
      if (endpointChanged(fence)) {
        await clearProgressIfSameGeneration(account.publicKey, generation);
        reservations.delete(account.publicKey);
        return;
      }
      reservations.delete(account.publicKey);
      console.log(`[GuardianRecovery] Notes recovered for ${account.publicKey}; history waits for the key rotation`);
      return;
    }
    if (endpointChanged(fence)) {
      reservations.delete(account.publicKey);
      console.log(`[GuardianRecovery] Deferring history recovery for ${account.publicKey}: endpoint changed`);
      return;
    }
    // Load backup receipts before the Guardian fills gaps in the account history.
    await restoreHistoryFromBackup();
    if (endpointChanged(fence)) {
      reservations.delete(account.publicKey);
      console.log(`[GuardianRecovery] Deferring history recovery for ${account.publicKey}: endpoint changed`);
      return;
    }
    // History shares the seed-restore flag: the flag clears once every Guardian
    // source is read or history fails terminally, and a failed source retries
    // in the next session.
    // The history pass reads the queue once per entry through `shouldYield` and checks the wallet lock, with that last
    // queue verdict, on every other check, because the queue read scans a table that grows with each restored row.
    // Even that read is skipped when the last one is under a second old.
    let queueVerdict: 'transaction in flight' | null = null;
    let queueReadAt = -Infinity;
    const history = await recoverGuardianHistory(account, {
      createClient: createGuardianClientContext,
      shouldYield: async () => {
        if (endpointChanged(fence)) return 'endpoint changed';
        if (isWalletLocked()) return 'wallet locked';
        if (performance.now() - queueReadAt < HISTORY_QUEUE_READ_INTERVAL_MS) return queueVerdict;
        const verdict = await shouldYield(fence);
        queueReadAt = performance.now();
        queueVerdict = verdict === 'transaction in flight' ? verdict : null;
        return verdict;
      },
      shouldYieldCheap: async () =>
        endpointChanged(fence) ? 'endpoint changed' : isWalletLocked() ? 'wallet locked' : queueVerdict,
      generation,
      endpointEpoch: fence.epoch,
      endpointState: fence.endpoints,
      publicScope: fence.publicScope
    });
    if (history.deferred && history.evicted) {
      if (endpointChanged(fence)) {
        await clearProgressIfSameGeneration(account.publicKey, generation);
        reservations.delete(account.publicKey);
      } else {
        keepReservation(account.publicKey, { generation, failed: false, evicted: true });
      }
      console.warn(
        `[GuardianRecovery] Recovery for ${account.publicKey} deferred by a lock eviction; will resume on the next start`
      );
      return;
    }
    if (history.deferred) {
      if (endpointChanged(fence)) {
        await clearProgressIfSameGeneration(account.publicKey, generation);
      }
      reservations.delete(account.publicKey);
      return;
    }
    // An endpoint change or wallet replacement while the pass ran owns the record from here:
    // no report, no flag clear, and no reservation held for it.
    const changed = endpointChanged(fence);
    const replaced =
      !changed &&
      (history.failed || history.sourceFailures > 0 || history.deferredSources > 0) &&
      (await readGuardianHistoryGeneration()) !== generation;
    const changedAfterRead = changed || endpointChanged(fence);
    if (changedAfterRead || replaced) {
      if (changedAfterRead) await clearProgressIfSameGeneration(account.publicKey, generation);
      reservations.delete(account.publicKey);
      return;
    }
    if (history.failed) {
      // Written before the flag so the home card finds it, and kept: it is that card's record. A pass that
      // can never finish must not hold the flag, which also gates seed-phrase removal, so the cleared flag
      // is the stop, as on the clean path.
      await reportGuardianNoteRecoveryProgress({
        accountId: account.publicKey,
        step: 'history-failed',
        restored: history.restored
      });
      if (endpointChanged(fence)) {
        await clearProgressIfSameGeneration(account.publicKey, generation);
        reservations.delete(account.publicKey);
        return;
      }
      const outcome = await clearPendingFlag(account, generation, fence);
      if (outcome === 'cleared') {
        keepReservation(account.publicKey, { generation, failed: false });
      } else if (outcome === 'endpoint-changed' || (outcome !== 'replaced' && endpointChanged(fence))) {
        await clearProgressIfSameGeneration(account.publicKey, generation);
      }
      return;
    }
    // A deferred source (an operator the account may never have used that serves no history yet or cannot be read,
    // until its count reaches MAX_UNSUPPORTED_HISTORY_PASSES, or cannot be decoded, until MAX_ABORTED_DECODE_PASSES;
    // a wallet-side failure such as a failed fee lookup has no cap) keeps the flag and retries here too.
    if (history.sourceFailures > 0 || history.deferredSources > 0) {
      failed = true;
      await reportGuardianNoteRecoveryProgress({
        accountId: account.publicKey,
        step: 'history-partial',
        restored: history.restored,
        sourcesClean: true,
        historyGeneration: generation,
        publicScope: fence.publicScope
      });
      return;
    }
    // Only a written flag ends the record. On 'retry' the history record this
    // run last wrote stays, so the next offer resumes at history instead of
    // re-running the notes backfill; on 'replaced' the new wallet owns it.
    const outcome = await clearPendingFlag(account, generation, fence);
    if (outcome !== 'cleared') {
      if (outcome === 'endpoint-changed' || (outcome !== 'replaced' && endpointChanged(fence))) {
        await clearProgressIfSameGeneration(account.publicKey, generation);
      }
      return;
    }
    await clearProgressIfSameGeneration(account.publicKey, generation);
    keepReservation(account.publicKey, { generation, failed: false });
  } catch (error) {
    failed = true;
    console.warn(`[GuardianRecovery] Detached pending-note recovery failed for ${account.publicKey}:`, error);
  } finally {
    if (failed) {
      // A wallet replaced while the run failed owns the record from here, whichever exit failed, so no reservation
      // is kept for it.
      let replaced = false;
      if (generation !== undefined) {
        try {
          replaced = (await readGuardianHistoryGeneration()) !== generation;
        } catch {
          // A re-read that fails counts as unchanged: the finally must not throw.
        }
      }
      const changed = endpointChanged(fence);
      // A lock or endpoint change that landed during the run, or during that read, would already have released
      // a failed reservation, so this run releases itself. Nothing is awaited between these tests and the keep.
      if (lockEpoch !== epoch || changed || replaced) {
        if (changed && !replaced && generation !== undefined) {
          try {
            await clearProgressIfSameGeneration(account.publicKey, generation);
          } catch {
            // Best effort: the finally must not throw.
          }
        }
        reservations.delete(account.publicKey);
      } else {
        keepReservation(account.publicKey, { generation, failed: true });
      }
    }
  }
}

type FlagClearOutcome = 'cleared' | 'retry' | 'replaced' | 'endpoint-changed';

/**
 * The terminal write. Joins the accounts-list write queue: this is a
 * read-modify-write of the whole accounts array landing at a moment the user
 * cannot predict, and an unqueued account create racing it drops one of the
 * two writes.
 *
 * Never throws, and releases the account's reservation on every path that
 * leaves the flag set: the pass is over, so the only thing standing between
 * the user and a finished recovery is this write, and holding the reservation
 * would make the account unstartable for the rest of this backend's lifetime
 * with nothing left to clear it.
 *
 * Resolves 'cleared' once the flag is written, whatever the broadcast then
 * does; 'retry' when the wallet is locked at the write or the write fails
 * before it lands, so the flag stays set for the next offer; 'replaced'
 * when the history generation moved under the run: the wallet was replaced,
 * so nothing is written and the flag is the new wallet's; and
 * 'endpoint-changed' when the endpoints changed before the write committed.
 */
async function clearPendingFlag(
  account: WalletAccount,
  generation: string,
  fence: EndpointFence
): Promise<FlagClearOutcome> {
  // An object, not a `let`: TypeScript narrows a `let` to its initializer and never sees the queued callback's writes.
  const state: { outcome: FlagClearOutcome } = { outcome: 'retry' };
  try {
    await getAccountsWriteQueue().add(async () => {
      if (endpointChanged(fence)) {
        state.outcome = 'endpoint-changed';
        reservations.delete(account.publicKey);
        console.warn(`[GuardianRecovery] Endpoints changed before clearing the flag for ${account.publicKey}`);
        return;
      }
      const vault = liveVault();
      if (!vault) {
        reservations.delete(account.publicKey);
        console.warn(`[GuardianRecovery] Wallet locked before clearing the flag for ${account.publicKey}; will retry`);
        return;
      }
      if ((await readGuardianHistoryGeneration()) !== generation) {
        state.outcome = 'replaced';
        reservations.delete(account.publicKey);
        console.warn(`[GuardianRecovery] The wallet changed before clearing the flag for ${account.publicKey}`);
        return;
      }
      if (endpointChanged(fence)) {
        state.outcome = 'endpoint-changed';
        reservations.delete(account.publicKey);
        console.warn(`[GuardianRecovery] Endpoints changed before clearing the flag for ${account.publicKey}`);
        return;
      }
      const updated = await vault.setGuardianNoteRecoveryPending(account.publicKey, false);
      state.outcome = 'cleared';
      // A lock between the write and the broadcast would merge accounts back
      // into the state `locked` just reset; the flag is already persisted, so
      // dropping the broadcast is the safe half to lose.
      if (isWalletLocked()) return;
      accountsUpdated(updated);
    });
  } catch (error) {
    // After 'cleared' the flag is no longer set, so the run keeps its reservation in flight until its own end.
    if (state.outcome !== 'cleared') {
      if (endpointChanged(fence)) state.outcome = 'endpoint-changed';
      reservations.delete(account.publicKey);
    }
    console.warn(`[GuardianRecovery] Failed to clear the recovery flag for ${account.publicKey}; will retry:`, error);
  }
  return state.outcome;
}
