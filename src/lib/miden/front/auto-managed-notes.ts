import { useMemo, useState } from 'react';

import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import { useClaimFloorBaseFee } from 'app/hooks/useVerificationBaseFee';
import { isWorthClaiming, noteUnknownClaimFloor, totalClaimableAmount } from 'lib/miden/fees/spendable';
import { isHeldBackPeerSwapPayback, soonestPeerSwapPaybackHoldMs } from 'lib/miden/swap/classification';
import { isAutoConsumeEnabled } from 'lib/settings/helpers';
import { useDeadlineExpiredTick } from 'lib/ui/deadline-ticker';

import { useClaimableNotes } from './claimable-notes';
import { useFailedNoteClaims } from './useFailedNoteClaims';
import type { ConsumableNote } from '../types';

type AutoConsumeNoteShape = Pick<
  ConsumableNote,
  | 'id'
  | 'faucetId'
  | 'swapOrder'
  | 'isBeingClaimed'
  | 'amount'
  | 'fromCache'
  | 'standardPayment'
  | 'peerSwapPayback'
  | 'receivedAt'
>;

const NO_NOTE_IDS: ReadonlySet<string> = new Set();

function isNativeNonSwapNote(note: AutoConsumeNoteShape, nativeFaucetId: string | null): boolean {
  return nativeFaucetId !== null && note.faucetId === nativeFaucetId && !note.swapOrder;
}

/**
 * A native standard payment that an unattended claim can take. A payback of a PSWAP order that this device did not
 * place is not one: the device that placed the order claims it, and each other device of the account sees the same
 * note with no `swapOrder`, so without this rule they would all claim it at the same time (multi-device).
 */
function isUnattendedNativeNote(note: AutoConsumeNoteShape, nativeFaucetId: string | null): boolean {
  return (
    isNativeNonSwapNote(note, nativeFaucetId) &&
    note.standardPayment === true &&
    note.peerSwapPayback !== true &&
    !note.isBeingClaimed
  );
}

/** The batch rule of `selectAutoConsumeBatch`, applied as though every entry were confirmed live.
 * Only a standard payment (P2ID or P2IDE) is taken: the consumable list also holds other
 * traders' public PSWAP orders on a pair tag the account still tracks, and consuming one
 * fills that order from this account's balance (#2118). A note with no flag is not taken. */
function nativeBatchWorthClaiming<T extends AutoConsumeNoteShape>(
  notes: readonly T[],
  nativeFaucetId: string | null,
  verificationBaseFee: number | null
): T[] {
  const batch = notes.filter(note => isUnattendedNativeNote(note, nativeFaucetId));
  return isWorthClaiming(totalClaimableAmount(batch.map(note => note.amount)), verificationBaseFee) ? batch : [];
}

/**
 * The native (MIDEN) notes an unattended auto-consumer claims now, as one batch.
 * Home's `midenNotes` and `NativeNoteAutoConsumeManager` take their batch from here;
 * the service worker's `runSync` keeps its own copy of this rule in `sync-manager.ts`
 * (serialized notes, an in-flight set read from the queue), so change both together.
 *
 * A native swap note settles through its own lineage-aware path, or stays a manual
 * claim when its per-order auto-consume is off. A `fromCache` entry is never taken: no
 * live read has confirmed it, so the note may already be spent, consumed or recalled.
 * Notes already being claimed, or held by a dApp transaction that will consume them
 * (`claimingTxIdByNoteId`), are left out BEFORE the value check, which has to measure
 * the set that will actually be claimed: counting an in-flight note let a lone new dust
 * note ride in on the in-flight batch's value and be claimed alone for a full fee.
 *
 * None of the three calls this for a seed-recovered account whose everyday-key rotation
 * is pending: its rotation gate claims those notes with the recovery key (#805).
 *
 * The value check runs on the BATCH TOTAL, because a batch of up to
 * MAX_NOTES_PER_UNATTENDED_CLAIM notes is one transaction paying one fee; judged per note, a backlog of
 * individually marginal notes was refused in full. The consumers queue a larger batch in chunks of that size,
 * each measured on its own (`chunkAutoConsumeBatch`, #1644). The fee is the claim floor's (`getClaimFloorBaseFee`):
 * it claims nothing while the fee is unknown, and a chain proven to report no fee reads 0, so auto-consume stays on
 * there.
 */
export function selectAutoConsumeBatch<T extends AutoConsumeNoteShape>(
  notes: readonly T[],
  nativeFaucetId: string | null,
  verificationBaseFee: number | null
): T[] {
  const live = notes.filter(note => !note.fromCache);
  // Home and the mobile manager share this key, so the realm logs the unknown floor once.
  noteUnknownClaimFloor(
    'auto-consume',
    verificationBaseFee,
    live.some(note => isUnattendedNativeNote(note, nativeFaucetId))
  );
  return nativeBatchWorthClaiming(live, nativeFaucetId, verificationBaseFee);
}

/**
 * The subset of `notes` the user has to claim by hand (#811): every note except the
 * native notes a consume or a dApp transaction already covers, whatever the auto-consume
 * setting (turning it off cancels no queued consume), and, while auto-consume is on, the
 * batch the auto-consumers claim. A native note worth too little to auto-claim therefore still
 * asks, as does a native swap note whose per-order auto-consume is off; swap notes that
 * settle automatically never reach this list, because `useClaimableNotes` drops them. A
 * cache-first list, every entry cached, is judged as if a live read had confirmed it:
 * nothing claims those entries yet, but a prompt raised for them would vanish as soon as
 * the live read hands the same notes to an auto-consumer. A list with any live entry is
 * judged exactly as the auto-consumers judge it, cached entries left out of the batch
 * total. `undefined` stays `undefined` so callers keep their "not loaded yet" branch.
 *
 * A note of the batch whose last claim failed (`failedNoteIds`, from `useFailedClaimNoteIds`) stays in the list: the
 * user must see a claim that the wallet could not make. The auto-consumers still take it after its backoff, because
 * `selectAutoConsumeBatch` does not read the failures. A note that a live claim covers stays out.
 */
export function excludeAutoManagedNotes<T extends AutoConsumeNoteShape>(
  notes: readonly T[] | undefined,
  nativeFaucetId: string | null,
  autoConsumeEnabled: boolean,
  verificationBaseFee: number | null,
  failedNoteIds: ReadonlySet<string> = NO_NOTE_IDS,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): T[] | undefined {
  if (!notes) return undefined;
  const autoConsumed = autoConsumedNoteIds(notes, nativeFaucetId, autoConsumeEnabled, verificationBaseFee);
  return notes.filter(
    note =>
      !isHeldBackPeerSwapPayback(note, nowSeconds) &&
      (!autoConsumed.has(note.id) || failedNoteIds.has(note.id)) &&
      !(note.isBeingClaimed && isNativeNonSwapNote(note, nativeFaucetId))
  );
}

/**
 * The ids of the notes that the native auto-consumers claim without the user, judged as `excludeAutoManagedNotes`
 * judges them (a cache-first list as though a live read confirmed it). Empty while auto-consume is off.
 */
export function autoConsumedNoteIds(
  notes: readonly AutoConsumeNoteShape[],
  nativeFaucetId: string | null,
  autoConsumeEnabled: boolean,
  verificationBaseFee: number | null
): ReadonlySet<string> {
  if (!autoConsumeEnabled) return NO_NOTE_IDS;
  const judged = notes.every(note => note.fromCache) ? notes : notes.filter(note => !note.fromCache);
  return new Set(nativeBatchWorthClaiming(judged, nativeFaucetId, verificationBaseFee).map(note => note.id));
}

/**
 * The ids of the listed notes whose last claim failed (`useFailedNoteClaims`), for `excludeAutoManagedNotes`. The set
 * keeps its identity while the failures stay the same.
 */
export function useFailedClaimNoteIds(
  accountId: string | undefined,
  notes: readonly Pick<ConsumableNote, 'id'>[] | undefined
): ReadonlySet<string> {
  const noteIds = useMemo(() => (notes ?? []).map(note => note.id), [notes]);
  const failed = useFailedNoteClaims(accountId, noteIds);
  return useMemo(() => (failed.size === 0 ? NO_NOTE_IDS : new Set(failed.keys())), [failed]);
}

/**
 * `useClaimableNotes` minus the notes the wallet auto-consumes. This is the list for
 * attention surfaces: the home "You have transfers to accept" card, the received-note
 * notification, the unclaimed red dots. An auto-consumed note whose last claim failed is
 * kept, so these surfaces show it. The Activity tab's Pending list deliberately keeps
 * reading the full list: an auto-consume that keeps failing (a spent note resurrected
 * by recovery, #742) must stay visible and retriable. The notification also reads
 * `allNotes`, to record every listed note as seen, and `isFallback`, so it never takes
 * the persisted list for what exists at load.
 */
type PeerSwapPaybackNoteShape = { peerSwapPayback?: boolean; receivedAt?: number };

/**
 * Tracks the Unix second used to evaluate peer swap payback holds across `notes`.
 * Refreshes only when `notes` changes or the soonest hold deadline expires, so an
 * unrelated re-render after expiry cannot cancel the deadline timer before it wakes.
 */
export function usePeerSwapPaybackNowSec(notes: readonly PeerSwapPaybackNoteShape[] | undefined): number {
  const [snapshot, setSnapshot] = useState(() => ({
    notes,
    nowSec: Math.floor(Date.now() / 1000),
    tick: 0
  }));
  const nextSoonest = soonestPeerSwapPaybackHoldMs(notes, snapshot.nowSec);
  const tick = useDeadlineExpiredTick(nextSoonest);
  const notesMayHaveHold =
    snapshot.notes !== notes &&
    (nextSoonest !== null || soonestPeerSwapPaybackHoldMs(snapshot.notes, snapshot.nowSec) !== null);
  if (notesMayHaveHold || snapshot.tick !== tick) {
    const next = { notes, nowSec: Math.floor(Date.now() / 1000), tick };
    setSnapshot(next);
    return next.nowSec;
  }
  return snapshot.nowSec;
}

export function useManuallyClaimableNotes(publicAddress: string, enabled: boolean = true) {
  const { data: allNotes, isFallback } = useClaimableNotes(publicAddress, enabled);
  const nativeFaucetId = useNativeFeeFaucetId();
  const claimFloorBaseFee = useClaimFloorBaseFee();
  const autoConsumeEnabled = isAutoConsumeEnabled();
  const peerHoldNowSec = usePeerSwapPaybackNowSec(allNotes);

  const announcedNotes = useMemo(
    () => allNotes?.filter(note => !isHeldBackPeerSwapPayback(note, peerHoldNowSec)),
    [allNotes, peerHoldNowSec]
  );

  const failedNoteIds = useFailedClaimNoteIds(enabled ? publicAddress : undefined, allNotes);

  const data = useMemo(
    () =>
      excludeAutoManagedNotes(
        announcedNotes,
        nativeFaucetId,
        autoConsumeEnabled,
        claimFloorBaseFee,
        failedNoteIds,
        peerHoldNowSec
      ),
    [announcedNotes, nativeFaucetId, autoConsumeEnabled, claimFloorBaseFee, failedNoteIds, peerHoldNowSec]
  );

  return { data, allNotes: announcedNotes, isFallback };
}
