import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { InputNoteState } from '@miden-sdk/miden-sdk/lazy';

import {
  getFailedTransactions,
  getUnconfirmedTransactions,
  isFailedClaim,
  verifyStuckTransactionsFromNode
} from 'lib/miden/activity';
import { midenClientProxy } from 'lib/miden/back/miden-client-proxy';
import { useAccount } from 'lib/miden/front';
import {
  ClaimableNoteWithMetadata,
  isCurrentClaimableNotesRead,
  useClaimableNotes,
  type ScopedClaimableNotesRead
} from 'lib/miden/front/claimable-notes';
import { assertWasmHoldCurrent, withWasmClientLock } from 'lib/miden/sdk/miden-client';
import { WASM_LOCK_SYNC_WATCHDOG_MS } from 'lib/miden/sdk/wasm-client-poison';
import { isExtension } from 'lib/platform';
import { isDelegateProofEnabled } from 'lib/settings/helpers';
import { WalletAccount, WalletMessageType } from 'lib/shared/types';
import { getIntercom } from 'lib/store';

export interface ClaimNotesState {
  account: WalletAccount;
  isFetchingNotes: boolean;
  safeClaimableNotes: ClaimableNoteWithMetadata[];
  isDelegatedProvingEnabled: boolean;
  /** Notes that failed but where a retry can still help (a locally failed consume). */
  retriableNoteIds: Set<string>;
  /** The row each retriable note last failed on: what its card may say follows that row (#2060). */
  retriableTxIds: ReadonlyMap<string, string>;
  /** Notes the node/client reports as terminally Invalid — a retry cannot help. */
  invalidNoteIds: Set<string>;
  checkingNoteIds: Set<string>;
}

const EMPTY_IDS: ReadonlySet<string> = new Set<string>();
const EMPTY_TX_IDS: ReadonlyMap<string, string> = new Map();
const EMPTY_NOTE_IDS = new Set<string>();
type ClaimCheckState = {
  accountId: string;
  retriableTxIds: ReadonlyMap<string, string>;
  invalidNoteIds: Set<string>;
  checkingNoteIds: Set<string>;
};
const emptyCheckState = (accountId: string): ClaimCheckState => ({
  accountId,
  retriableTxIds: EMPTY_TX_IDS,
  invalidNoteIds: EMPTY_NOTE_IDS,
  checkingNoteIds: EMPTY_NOTE_IDS
});
/** The last published invalid set per account, read by the tab's unread mark. */
const publishedInvalid = new Map<string, ReadonlySet<string>>();
/** Each account's newest check, so an older run that resolves late cannot overwrite it. */
const latestRun = new Map<string, number>();
let runCounter = 0;
const listeners = new Set<() => void>();

function subscribeClaimChecks(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publishInvalid(accountId: string, run: number, ids: ReadonlySet<string>) {
  if (latestRun.get(accountId) !== run) return;
  publishedInvalid.set(accountId, ids);
  listeners.forEach(listener => listener());
}

/**
 * The notes the claim check last found terminally Invalid for `accountId`. Empty until a check has
 * run for that account, so nothing is skipped before one has.
 */
export function useClaimCheckInvalidNoteIds(accountId: string): ReadonlySet<string> {
  return useSyncExternalStore(subscribeClaimChecks, () => publishedInvalid.get(accountId) ?? EMPTY_IDS);
}

export function __resetClaimChecksForTest(): void {
  publishedInvalid.clear();
  latestRun.clear();
  listeners.forEach(listener => listener());
}

/**
 * Claim plumbing for the Activity tab's Pending list: claimable-notes fetching, per-note claiming
 * state, and a re-running failed/unavailable-notes check against local IndexedDB + node state
 * that keeps failed notes visible until the user can act (#456).
 *
 * It no longer performs claims of its own. The batch claimer that lived here — Claim All and the
 * per-asset group claim — belonged to the retired "Pending notes" pages; the one bulk action left
 * is the Pending list's Accept All, which goes through `useActivityClaims.acceptMany`.
 */
export function useClaimNotes(sharedRead?: ScopedClaimableNotesRead): ClaimNotesState {
  const account = useAccount();
  const address = account.publicKey;

  const currentRead = sharedRead && isCurrentClaimableNotesRead(sharedRead, address) ? sharedRead : undefined;
  const ownRead = useClaimableNotes(address, currentRead === undefined);
  const { data: claimableNotes, mutate: mutateClaimableNotes, isLoading } = currentRead?.result ?? ownRead;
  const isDelegatedProvingEnabled = isDelegateProofEnabled();

  const safeClaimableNotes = useMemo(
    () => (claimableNotes ?? []).filter((n): n is NonNullable<typeof n> => n != null),
    [claimableNotes]
  );

  const [checkState, setCheckState] = useState<ClaimCheckState>(() => emptyCheckState(address));
  const activeCheckState = checkState.accountId === address ? checkState : undefined;
  const retriableTxIds = activeCheckState?.retriableTxIds ?? EMPTY_TX_IDS;
  const retriableNoteIds = useMemo(() => new Set(retriableTxIds.keys()), [retriableTxIds]);
  const invalidNoteIds = activeCheckState?.invalidNoteIds ?? EMPTY_NOTE_IDS;
  const checkingNoteIds = activeCheckState?.checkingNoteIds ?? EMPTY_NOTE_IDS;

  // Poll for stuck transactions and verify their state from the node.
  // On extension, skip — the SW handles stuck transaction cleanup via generateTransactionsLoop.
  useEffect(() => {
    if (isExtension()) return;

    const checkStuckTransactions = async () => {
      try {
        const resolved = await verifyStuckTransactionsFromNode();
        if (resolved > 0) {
          mutateClaimableNotes();
        }
      } catch (err) {
        console.warn('[useClaimNotes] Error verifying stuck transactions:', err);
      }
    };

    checkStuckTransactions();

    const interval = setInterval(checkStuckTransactions, 3000);
    return () => clearInterval(interval);
  }, [mutateClaimableNotes]);

  // Keep the latest claimable notes reachable from the stable check callback
  // (focus / visibility handlers) without re-subscribing them every render.
  const safeClaimableNotesRef = useRef(safeClaimableNotes);
  safeClaimableNotesRef.current = safeClaimableNotes;
  const addressRef = useRef(address);
  addressRef.current = address;
  const latestInstanceRunRef = useRef(0);
  const lastCheckedAccountRef = useRef(address);

  // Check for failed/unavailable notes from both local IndexedDB (retriable —
  // a failed consume that a retry can recover) and node/client state (terminal
  // Invalid — a retry cannot help). Splitting the two lets the UI keep a Retry
  // affordance for the former and suppress it for the latter.
  //
  // Each run REPLACES both sets, scoped to the ids still claimable right now, so
  // a note that recovered — or left the list — clears instead of latching (#456).
  // Only the first check with notes present shows the checking spinner; every
  // background re-run stays silent. No polling interval is added.
  const runFailedNotesCheck = useCallback(async (showSpinner: boolean) => {
    const notes = safeClaimableNotesRef.current;
    // Captured at the start: the account may switch while this run awaits, and its result belongs
    // to the account whose notes it checked.
    const accountId = addressRef.current;
    const run = ++runCounter;
    const instanceRun = ++latestInstanceRunRef.current;
    latestRun.set(accountId, run);
    const accountChanged = lastCheckedAccountRef.current !== accountId;
    if (accountChanged) lastCheckedAccountRef.current = accountId;
    if (accountChanged || notes.length === 0) {
      setCheckState(emptyCheckState(accountId));
    }
    if (notes.length === 0) {
      // Nothing claimable: drop any stale flags so old badges don't linger.
      publishInvalid(accountId, run, EMPTY_IDS);
      return;
    }

    const claimableNoteIds = new Set(notes.map(n => n.id));
    if (showSpinner) {
      setCheckState(prev => ({
        ...(prev.accountId === accountId ? prev : emptyCheckState(accountId)),
        checkingNoteIds: new Set(claimableNoteIds)
      }));
    }

    const retriableIds = new Map<string, string>();
    const invalidIds = new Set<string>();

    try {
      // A failed claim's notes are open to a fresh claim, Failed or Unconfirmed; a claim that holds them is not (#1081).
      const claimRows = [...(await getFailedTransactions()), ...(await getUnconfirmedTransactions())];
      const retriableOrder = new Map<string, { initiatedAt: number; queuedSeq: number }>();
      for (const tx of claimRows) {
        if (!isFailedClaim(tx)) continue;
        for (const failedNoteId of tx.noteIds ?? (tx.noteId ? [tx.noteId] : [])) {
          const initiatedAt = tx.initiatedAt ?? 0;
          const queuedSeq = tx.queuedSeq ?? 0;
          const previous = retriableOrder.get(failedNoteId);
          if (
            previous === undefined ||
            initiatedAt > previous.initiatedAt ||
            (initiatedAt === previous.initiatedAt && queuedSeq >= previous.queuedSeq)
          ) {
            retriableOrder.set(failedNoteId, { initiatedAt, queuedSeq });
            retriableIds.set(failedNoteId, tx.id);
          }
        }
      }

      try {
        if (isExtension()) {
          const res = await getIntercom().request({
            type: WalletMessageType.GetInputNoteDetailsRequest,
            noteIds: notes.map(n => n.id)
          });
          if (res && 'type' in res && res.type === WalletMessageType.GetInputNoteDetailsResponse) {
            for (const note of res.notes) {
              if (note.state === 'Invalid') {
                invalidIds.add(note.noteId);
              }
            }
          }
        } else {
          const noteIds = notes.map(n => n.id);
          // `getInputNoteDetails` lists the notes and then reads state off the
          // returned records, which are borrows of this client's RefCell rather
          // than snapshots. On this branch (mobile, desktop, and any build with
          // the offscreen client off) the call runs INLINE against the hold taken
          // right here, so the liveness check has to be handed down from here —
          // the default is a no-op and the reach-through would run on a client a
          // successor owns. Bounded at the sync ceiling like every foreground read: after an
          // eviction the first hold rebuilds the client inside it (#777).
          const noteDetails = await withWasmClientLock(
            async hold =>
              midenClientProxy.getInputNoteDetails({ ids: noteIds }, () =>
                assertWasmHoldCurrent(hold, 'while reading input note details for the claim check')
              ),
            { label: 'claim-note-state-check', watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS }
          );

          for (const note of noteDetails) {
            if (note.state === InputNoteState.Invalid) {
              invalidIds.add(note.noteId);
            }
          }
        }
      } catch (err) {
        console.error('[useClaimNotes] Error checking node state for notes:', err);
      }

      // REPLACE (not union), scoped to the ids still claimable right now. A note
      // reported Invalid is terminal and takes precedence over a retriable flag.
      const scopedInvalidIds = new Set([...invalidIds].filter(id => claimableNoteIds.has(id)));
      // addressRef guards render-to-effect switches; instanceRun avoids cross-mount starvation.
      if (addressRef.current === accountId && latestInstanceRunRef.current === instanceRun) {
        setCheckState(prev => ({
          accountId,
          retriableTxIds: new Map([...retriableIds].filter(([id]) => claimableNoteIds.has(id) && !invalidIds.has(id))),
          invalidNoteIds: scopedInvalidIds,
          checkingNoteIds: prev.accountId === accountId ? prev.checkingNoteIds : EMPTY_NOTE_IDS
        }));
      }
      publishInvalid(accountId, run, scopedInvalidIds);
    } catch (err) {
      console.warn('[useClaimNotes] Error checking failed notes:', err);
    } finally {
      if (showSpinner || latestInstanceRunRef.current === instanceRun) {
        setCheckState(prev =>
          prev.accountId !== accountId || prev.checkingNoteIds.size === 0
            ? prev
            : { ...prev, checkingNoteIds: EMPTY_NOTE_IDS }
        );
      }
    }
  }, []);

  // Primary re-run triggers: the claimable-id signature changing (notes added,
  // removed, or claimed away), a claim taking or letting go of a note, whose row
  // may now be a failed claim, and the account, which can switch to one with the
  // same ids. The first check with notes present shows the spinner; later
  // re-checks run silently.
  const claimableSignature = useMemo(
    () =>
      safeClaimableNotes
        .map(n => `${n.id}:${n.claimingTxId ?? ''}`)
        .sort()
        .join(','),
    [safeClaimableNotes]
  );
  const hasShownInitialSpinner = useRef(false);

  useEffect(() => {
    const showSpinner = !hasShownInitialSpinner.current && safeClaimableNotesRef.current.length > 0;
    if (showSpinner) hasShownInitialSpinner.current = true;
    runFailedNotesCheck(showSpinner);
  }, [address, claimableSignature, runFailedNotesCheck]);

  // Also re-check when the user returns to the tab: a consume may have failed
  // (or a note gone terminal) while the page was backgrounded. Never shows the
  // spinner.
  useEffect(() => {
    const recheck = () => runFailedNotesCheck(false);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') recheck();
    };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [runFailedNotesCheck]);

  return {
    account,
    // Only a read with no list on screen yet counts: the 5 s background revalidation must not
    // animate a loading bar or re-render the list on every lap, and SWR still reports the first read
    // as loading while the persisted list is on screen.
    isFetchingNotes: Boolean(isLoading) && claimableNotes === undefined,
    safeClaimableNotes,
    isDelegatedProvingEnabled,
    retriableNoteIds,
    retriableTxIds,
    invalidNoteIds,
    checkingNoteIds
  };
}
