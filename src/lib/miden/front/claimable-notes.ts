import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import isEqual from 'fast-deep-equal';
import { unstable_serialize, useSWRConfig } from 'swr';

import { getNoteHoldingTransactions } from 'lib/miden/activity';
import { getNativeDisplayMetadataSync } from 'lib/miden/metadata/native';
import { applyOverrideFor, getTokenMetadataOverrides, type TokenMetadataOverrides } from 'lib/miden/metadata/overrides';
import {
  METADATA_QUEUE_JOB_TIMEOUT_MS,
  TOKENS_BASE_METADATA_STORAGE_KEY,
  TOKENS_METADATA_SCHEMA_STORAGE_KEY,
  TOKENS_METADATA_SCHEMA_VERSION
} from 'lib/miden/metadata/storage';
import { getQuarantinedNoteIds } from 'lib/miden/note-quarantine';
import { withStorageDeadline } from 'lib/miden/storage-deadline';
import type { AccountScope } from 'lib/miden-chain/account-scope';
import { getBlockTimestamps } from 'lib/miden-chain/block-timestamps';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { getNativeAssetIdSync } from 'lib/miden-chain/native-asset';
import { hasExtensionRuntime, isExtension, isIOS } from 'lib/platform';
import { SerializedConsumableNote, SyncData, WalletMessageType } from 'lib/shared/types';
import { onStorageCleared } from 'lib/storage-cleared';
import { faucetMetadataOf, getIntercom, useWalletStore } from 'lib/store';
import { useRetryableSWR } from 'lib/swr';
import { isInteracting, whenInteractionIdle } from 'lib/ui/interaction-priority';

import { midenClientProxy } from '../back/miden-client-proxy';
import { isOwnClaimableNote } from '../claimable-note-ownership';
import { toNoteTypeString } from '../helpers';
import { AssetMetadata } from '../metadata';
import { claimingTxIdByNoteId } from './claiming-tx-map';
import { onNotesRefresh, requestNotesRefresh } from './note-refresh';
import { fetchFromStorage, putToStorage } from './storage';
import { isSyncFused, noteProbeFailure, noteSyncSuccess } from './sync-fuse';
import type { ConsumableNoteDto } from '../sdk/consumable-notes';
import { assertWasmHoldCurrent, runWhenClientIdle, withWasmClientLock } from '../sdk/miden-client';
import { WASM_LOCK_SYNC_WATCHDOG_MS } from '../sdk/wasm-client-poison';
import { classifySwapOrderNotes, isPeerSwapPayback, localSwapOrders, swapOrderIdsOf } from '../swap/classification';
import { ConsumableNote, NoteTypeEnum, SwapOrderNoteMetadata } from '../types';
import { useTokensMetadata } from './assets';
import { isTestSyncPaused } from './test-sync-pause';

// Debug info for iOS troubleshooting
export type ClaimableNotesDebugInfo = {
  rawNotesCount: number;
  parsedNotesCount: number;
  notesWithMetadataCount: number;
  missingFaucetIds: string[];
  metadataCacheKeys: string[];
  lastFetchTime: string;
  error?: string;
};

function createInitialDebugInfo(): ClaimableNotesDebugInfo {
  return {
    rawNotesCount: 0,
    parsedNotesCount: 0,
    notesWithMetadataCount: 0,
    missingFaucetIds: [],
    metadataCacheKeys: [],
    lastFetchTime: 'never'
  };
}

const INITIAL_DEBUG_INFO: ClaimableNotesDebugInfo = createInitialDebugInfo();

// -------------------- Types --------------------

type ParsedNote = {
  id: string;
  faucetId: string;
  amountBaseUnits: string;
  senderAddress: string;
  isBeingClaimed: boolean;
  claimingTxId?: string;
  type: NoteTypeEnum | 'unknown';
  swapOrder?: SwapOrderNoteMetadata;
  recallableAtMs?: number;
  standardPayment?: boolean;
  peerSwapPayback?: boolean;
  carriesMoreAssets?: boolean;
  /** Block that includes the note; its timestamp becomes `receivedAt` once the note read is done. */
  blockNum?: number;
  /** Note inclusion time, in Unix seconds. */
  receivedAt?: number;
};

// -------------------- Pure helpers (no side effects) --------------------

function parseNotes(
  rawNotes: ConsumableNoteDto[],
  notesBeingClaimed: ReadonlyMap<string, string>,
  swapOrders: Map<string, SwapOrderNoteMetadata> = new Map(),
  // The ids of the swap orders this device placed: a payback of any other order is a peer's (`isPeerSwapPayback`).
  ownSwapOrderIds: ReadonlySet<string> = new Set()
): ParsedNote[] {
  const parsed: ParsedNote[] = [];

  // Notes now arrive as reduced DTOs (issue #260, slice 4): the reach-through to
  // `.id()/.metadata()/.details()` — and the per-note try/catch that guarded it —
  // now live in the shared reducer, which already dropped any un-reducible note.
  for (const note of rawNotes) {
    // Partial (metadata-less) notes have no ID yet and cannot be claimed — skip
    // until sync completes them.
    const noteId = note.noteId;
    if (!noteId) continue;

    // Only the first fungible asset is surfaced (unchanged); an empty asset set
    // means the note can't be displayed — skip it.
    const firstAsset = note.assets[0];
    if (!firstAsset) continue;

    // Only this account's notes: another trader's PSWAP order on a tracked pair tag is
    // consumable by anyone, and is not a payment to this account (#2118).
    const swapOrder = swapOrders.get(noteId);
    if (!isOwnClaimableNote({ standardPayment: note.standardPayment, swapOrder })) continue;

    const kind = note.noteType !== undefined ? toNoteTypeString(note.noteType) : 'unknown';
    parsed.push({
      id: noteId,
      faucetId: firstAsset.faucetId,
      amountBaseUnits: firstAsset.amount,
      senderAddress: note.senderAccountId ?? '',
      isBeingClaimed: notesBeingClaimed.has(noteId),
      claimingTxId: notesBeingClaimed.get(noteId),
      type: kind,
      swapOrder,
      blockNum: note.blockNum,
      recallableAtMs: note.recallableAtMs,
      standardPayment: note.standardPayment,
      peerSwapPayback: isPeerSwapPayback(note, ownSwapOrderIds) ? true : undefined,
      // The claim fee gate cannot see the other assets, one of which may pay the fee.
      carriesMoreAssets: note.assets.length > 1
    });
  }

  return parsed;
}

const STORED_V2_SNAPSHOT_TTL_MS = 30_000;

interface StoredV2MetadataSnapshot {
  metadata: Map<string, AssetMetadata>;
  overrides: TokenMetadataOverrides;
  expiresAt: number;
}

type StoredV2ReadResult =
  | {
      ok: true;
      metadata: Map<string, AssetMetadata>;
      overrides: TokenMetadataOverrides;
    }
  | { ok: false };

interface PendingStoredV2Waiter {
  coordinator: CacheKeyRefreshCoordinator;
  displayFaucets: Set<string>;
  prefetchFaucets: Set<string>;
  hadIncompleteSubset: boolean;
  fetchMetadata: (id: string) => Promise<AssetMetadata>;
  setTokensBaseMetadata: (batch: Record<string, AssetMetadata>) => Promise<void>;
}

let storedV2Snapshot: StoredV2MetadataSnapshot | null = null;
let storedV2HydrationPromise: Promise<void> | null = null;
let storedV2HydrationGeneration = 0;
const pendingStoredV2Waiters = new Map<string, PendingStoredV2Waiter>();

function invalidateStoredV2Snapshot(): void {
  storedV2HydrationGeneration += 1;
  storedV2Snapshot = null;
  storedV2HydrationPromise = null;
  pendingStoredV2Waiters.clear();
}

onStorageCleared(invalidateStoredV2Snapshot);

function isStoredV2SnapshotFresh(snapshot: StoredV2MetadataSnapshot | null = storedV2Snapshot): boolean {
  return snapshot !== null && Date.now() < snapshot.expiresAt;
}

function resolveStoredV2Entry(
  snapshot:
    | StoredV2MetadataSnapshot
    | { metadata: Map<string, AssetMetadata>; overrides: TokenMetadataOverrides }
    | null
    | undefined,
  faucetId: string
): AssetMetadata | undefined {
  const entry = snapshot?.metadata.get(faucetId);
  return entry ? applyOwnOverrideFor(faucetId, entry, snapshot?.overrides) : undefined;
}

async function readStoredV2Metadata(
  isLive: () => boolean
): Promise<{ ok: true; metadata: Map<string, AssetMetadata> } | { ok: false }> {
  try {
    const version = await fetchFromStorage<unknown>(TOKENS_METADATA_SCHEMA_STORAGE_KEY);
    if (!isLive()) return { ok: false };
    if (typeof version !== 'number' || !Number.isFinite(version) || version < TOKENS_METADATA_SCHEMA_VERSION) {
      return { ok: true, metadata: new Map() };
    }
    const raw = await fetchFromStorage<unknown>(TOKENS_BASE_METADATA_STORAGE_KEY);
    if (!isLive()) return { ok: false };
    if (!isRecord(raw)) return { ok: true, metadata: new Map() };
    const metadataByFaucetId = new Map<string, AssetMetadata>();
    for (const [faucetId, value] of Object.entries(raw)) {
      if (isValidAssetMetadata(value)) {
        metadataByFaucetId.set(faucetId, value);
      }
    }
    return { ok: true, metadata: metadataByFaucetId };
  } catch {
    return { ok: false };
  }
}

async function readStoredV2Snapshot(isLive: () => boolean): Promise<StoredV2ReadResult> {
  const baseResult = await readStoredV2Metadata(isLive);
  if (!baseResult.ok || !isLive()) return { ok: false };
  if (baseResult.metadata.size === 0) {
    return { ok: true, metadata: baseResult.metadata, overrides: {} };
  }
  try {
    const overrides = await getTokenMetadataOverrides();
    if (!isLive()) return { ok: false };
    return { ok: true, metadata: baseResult.metadata, overrides };
  } catch {
    return { ok: false };
  }
}

function buildMetadataMapFromCache(
  notes: ParsedNote[],
  cache: Record<string, AssetMetadata> | undefined,
  storedV2: StoredV2MetadataSnapshot | null
): {
  metadataByFaucetId: Map<string, AssetMetadata>;
  missingFromCacheFaucets: string[];
  usedStoredV2Faucets: string[];
} {
  const metadataByFaucetId = new Map<string, AssetMetadata>();
  const missingFromCache = new Set<string>();
  const usedStoredV2 = new Set<string>();
  const nativeId = getNativeAssetIdSync();
  for (const n of notes) {
    if (n.faucetId === nativeId) {
      metadataByFaucetId.set(n.faucetId, getNativeDisplayMetadataSync(ownRecordValue(cache, n.faucetId), n.faucetId));
    } else {
      const cached = ownRecordValue(cache, n.faucetId);
      if (isValidAssetMetadata(cached)) {
        metadataByFaucetId.set(n.faucetId, cached);
      } else {
        const storedEntry = resolveStoredV2Entry(storedV2, n.faucetId);
        if (storedEntry) {
          usedStoredV2.add(n.faucetId);
          metadataByFaucetId.set(n.faucetId, storedEntry);
        } else {
          missingFromCache.add(n.faucetId);
        }
      }
    }
  }
  return {
    metadataByFaucetId,
    missingFromCacheFaucets: Array.from(missingFromCache),
    usedStoredV2Faucets: Array.from(usedStoredV2)
  };
}

/** Missing means no faucet record: an entry an override made is shown meanwhile, and the record must still come. */
function findMissingFaucetIds(notes: ParsedNote[], storedV2: StoredV2MetadataSnapshot | null): string[] {
  const missing = new Set<string>();
  const nativeId = getNativeAssetIdSync();
  for (const n of notes) {
    if (
      n.faucetId !== nativeId &&
      !isValidAssetMetadata(faucetMetadataOf(n.faucetId)) &&
      !storedV2?.metadata.has(n.faucetId)
    ) {
      missing.add(n.faucetId);
    }
  }
  return Array.from(missing);
}

function attachMetadataToNotes(
  notes: ParsedNote[],
  metadataByFaucetId: ReadonlyMap<string, AssetMetadata>
): Array<ConsumableNote & { metadata: AssetMetadata }> {
  // Only return notes that have metadata available
  // Notes without metadata will appear after metadata is fetched and SWR revalidates
  return notes
    .filter(n => metadataByFaucetId.has(n.faucetId))
    .map(n => ({
      id: n.id,
      faucetId: n.faucetId,
      amount: n.amountBaseUnits, // base units
      metadata: metadataByFaucetId.get(n.faucetId)!,
      senderAddress: n.senderAddress,
      isBeingClaimed: n.isBeingClaimed,
      claimingTxId: n.claimingTxId,
      type: n.type,
      swapOrder: n.swapOrder,
      receivedAt: n.receivedAt,
      recallableAtMs: n.recallableAtMs,
      standardPayment: n.standardPayment,
      peerSwapPayback: n.peerSwapPayback,
      carriesMoreAssets: n.carriesMoreAssets
    }));
}

/**
 * Whether the claim list shows a note: every note but a swap note settlement claims unattended. A payback marked
 * `coverageShort` is listed for a manual claim, and settlement may still claim it on its own read of notes and lineages.
 */
const isListedClaimableNote = (note: {
  swapOrder?: { role?: 'tip' | 'payback'; autoConsume?: boolean; coverageShort?: true };
}): boolean =>
  !note.swapOrder ||
  (note.swapOrder.role !== 'tip' && (note.swapOrder.autoConsume === false || note.swapOrder.coverageShort === true));

// -------------------- Side-effect helpers --------------------

async function persistMetadataIfAny(
  toPersist: Record<string, AssetMetadata>,
  setTokensBaseMetadata: (batch: Record<string, AssetMetadata>) => Promise<void>
): Promise<void> {
  if (Object.keys(toPersist).length > 0) {
    await setTokensBaseMetadata(toPersist);
    if (storedV2Snapshot) {
      storedV2Snapshot = { ...storedV2Snapshot, expiresAt: 0 };
    }
  }
}

// -------------------- Data fetching --------------------

async function fetchNotesFromLocalClient(
  publicAddress: string,
  coordinator: CacheKeyRefreshCoordinator
): Promise<ParsedNote[]> {
  // Block numbers only name blocks on the endpoint the notes are read from.
  const readScope = getEffectiveRpcUrl();
  let rawNotes: ConsumableNoteDto[] = [];
  try {
    // DTOs via the proxy (issue #260, slice 4): flag-off falls through to the
    // same inline client, so on mobile/desktop this is behavior-identical.
    // Bounded at the SYNC ceiling, not left on the 5-minute backstop (#777). This
    // is nominally a read, but on the inline path it builds the client when the slot
    // is empty — and after a sync eviction the slot is ALWAYS empty — so its genesis
    // fetch parks on the very node the sync just gave up on. On the default ceiling
    // this 5s poll then owned the mutex for 300s per lap, which is worse than the
    // hold it inherited it from: the sync loop's own fuse takes the sync OUT of the
    // queue, leaving this poll as the sole occupant of a wallet that looks idle.
    rawNotes = await withWasmClientLock(
      async hold =>
        midenClientProxy.getConsumableNotes(publicAddress, step =>
          assertWasmHoldCurrent(hold, 'inside the claimable-notes read', step)
        ),
      {
        watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS,
        label: 'claimable-notes'
      }
    );
  } catch (e) {
    // This probe keeps its OWN fuse ledger entry. Bounding the hold above capped each
    // park at 120s but did nothing about the rate: on a parked node a 5s poll earns an
    // eviction — and leaks the client it poisoned — roughly every other lap, forever.
    // Keyed on 'claimable-notes' rather than shared, because a healthy chain sync says
    // nothing about a note read whose call is parked, and a single counter let either
    // fact erase the other.
    noteProbeFailure('claimable-notes', e);
    recordCoordinatorDebugError(coordinator, 'getConsumableNotes failed', e, true);
    throw e;
  }

  // Notes the pre-confirm dry-run imported to simulate a not-yet-approved custom transaction, hidden from the
  // claimable UI until the user confirms (or forever, if they cancel). See note-quarantine.ts.
  //
  // Read BEFORE the holding rows, as the service worker does: a confirm queues the dApp transaction holding the
  // note and only then releases the quarantine, so in this order a confirm landing between the reads leaves the note
  // hidden or held. The other order could see it released and not yet held, and auto-consume would count it.
  const quarantined = await getQuarantinedNoteIds();
  const uncompletedTxs = await getNoteHoldingTransactions(publicAddress);
  const notesBeingClaimed = claimingTxIdByNoteId(uncompletedTxs);

  // Per-order PSWAP lineage inside classifySwapOrderNotes routes through the proxy
  // (issue #260, slice 7a); the caller lock still serializes the flag-OFF inline
  // lineage reads (byte-identical), and flag-ON they hit the offscreen client.
  // Bounded and labelled for the same reason as the read above, which it follows on the
  // same 5s cadence: flag-OFF it is inline WASM, it rebuilds the client when the slot is
  // empty, and left on the 5-minute backstop it reopened exactly the unbounded park the
  // read no longer takes — one hold further down the same function.
  // Read once, outside the hold: the classification below takes them, and so does the peer-payback flag.
  const ownSwapOrders = await localSwapOrders(publicAddress);
  let swapOrders;
  try {
    swapOrders = await withWasmClientLock(
      // Two holds read notes and lineages, so a fill can show before its payback: a short one is marked, not dropped.
      async hold => classifySwapOrderNotes(rawNotes, publicAddress, ownSwapOrders, hold),
      {
        watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS,
        label: 'claimable-notes-swap-lineage'
      }
    );
  } catch (e) {
    // Same ledger as the read above: this is the second hold of one probe, and an
    // eviction here is the same parked client with the same per-lap cost.
    noteProbeFailure('claimable-notes', e);
    recordCoordinatorDebugError(coordinator, 'classifySwapOrderNotes failed', e, true);
    throw e;
  }

  // Both holds went through, so the probe went through. Reported here rather than after
  // the first one: the mutex is released between them, so the swap-lineage hold rebuilds
  // and can park on its own — and a success booked before it ran cleared the very
  // evidence that hold was accumulating, which is how a fuse becomes unreachable.
  noteSyncSuccess('claimable-notes');

  // NOTE: `parseNotes`'s 2nd arg (`notesBeingClaimed`) only flags matching
  // notes as `isBeingClaimed` — it does NOT remove them from the result, so
  // it cannot be reused to hide quarantined notes. We instead filter the
  // parsed result by id (parseNotes derives ids the same way, via
  // `note.id()?.toString()`, so the ids match exactly).
  const parsed = parseNotes(rawNotes, notesBeingClaimed, swapOrders, swapOrderIdsOf(ownSwapOrders));
  const visible = quarantined.size === 0 ? parsed : parsed.filter(n => !quarantined.has(n.id));
  // Display dates come from block headers, read now that both holds have released the client.
  const blockTimes = await getBlockTimestamps(
    visible.flatMap(n => (n.blockNum === undefined ? [] : [n.blockNum])),
    readScope
  );
  return visible.map(n => (n.blockNum === undefined ? n : { ...n, receivedAt: blockTimes.get(n.blockNum) }));
}

// -------------------- Cache-first list (mobile/desktop) --------------------

/** One claimable note as the local hook returns it: the note plus its token metadata. */
export type ClaimableNoteWithMetadata = ConsumableNote & { metadata: AssetMetadata };

// Storage key style copied from `lib/miden-chain/native-asset.ts` (`<name>:<version>:<scope>`)
// and written through the same platform key-value helpers, so mobile, desktop and the
// extension all use one storage layer. The scope is the endpoint the notes were read from plus
// the account public address, and every in-memory copy below is keyed the same way: a key
// that cannot collide is what keeps another account's notes, or another chain's, from ever
// being served under this one.
const CLAIMABLE_NOTES_CACHE_PREFIX = 'claimable_notes:v1:';

/**
 * Upper bound on the notes kept per account. A real pending list is a handful of
 * notes; a few hundred is far above that and keeps the entry small enough to read
 * on every mount.
 */
const MAX_CACHED_CLAIMABLE_NOTES = 300;

function claimableNotesCacheKey(publicAddress: string): string {
  return `${CLAIMABLE_NOTES_CACHE_PREFIX}${getEffectiveRpcUrl()}|${getEffectiveNetworkName()}:${publicAddress}`;
}

/**
 * Fixed order for the returned list: newest first, ties broken by note id.
 *
 * Applied to BOTH the cached list and the live one, so replacing the cache with the
 * live read never reshuffles the cards under the user's finger — the WASM read returns
 * notes in client order, which is not stable between laps.
 */
function sortClaimableNotes<T extends { id: string; receivedAt?: number }>(notes: readonly T[]): T[] {
  return [...notes].sort((a, b) => {
    const aReceivedAt = a.receivedAt ?? 0;
    const bReceivedAt = b.receivedAt ?? 0;
    if (aReceivedAt !== bReceivedAt) return bReceivedAt - aReceivedAt;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidAssetMetadata(value: unknown): value is AssetMetadata {
  if (!isRecord(value)) return false;
  return (
    typeof value.symbol === 'string' &&
    typeof value.name === 'string' &&
    typeof value.decimals === 'number' &&
    Number.isInteger(value.decimals) &&
    value.decimals >= 0 &&
    // Faucet metadata stores decimals as a u8, and formatting pads a string that long.
    value.decimals <= 255
  );
}

function ownRecordValue<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return isRecord(record) && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function applyOwnOverrideFor(
  faucetId: string,
  base: AssetMetadata,
  overrides: TokenMetadataOverrides | undefined
): AssetMetadata {
  return isRecord(overrides) && Object.prototype.hasOwnProperty.call(overrides, faucetId)
    ? applyOverrideFor(faucetId, base, overrides)
    : base;
}

function isOptionalFiniteNumber(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value));
}

/** Accepts only entries that are plain JSON with the fields the UI reads. */
function isCachedClaimableNote(value: unknown): value is ClaimableNoteWithMetadata {
  if (!isRecord(value)) return false;
  if (typeof value.id !== 'string' || value.id.length === 0) return false;
  if (typeof value.faucetId !== 'string' || typeof value.senderAddress !== 'string') return false;
  // Cards parse `amount` with BigInt and scale it by `decimals`, search lowercases the name, and lists
  // sort by and format the two timestamps, all while rendering, so a stored value that would throw or
  // misorder there is dropped here instead.
  if (typeof value.amount !== 'string' || !/^\d+$/.test(value.amount)) return false;
  if (!isOptionalFiniteNumber(value.receivedAt) || !isOptionalFiniteNumber(value.recallableAtMs)) return false;
  return isValidAssetMetadata(value.metadata);
}

/**
 * Last list published per cache key, in memory.
 *
 * Reading the persisted cache is async, so it cannot answer the FIRST render. This map
 * is what makes a remount (tab switch, page pop) instant, and the storage read below
 * covers the first mount after launch — one tick, still seconds ahead of the WASM read.
 */
const claimableNotesMemCache = new Map<string, ClaimableNoteWithMetadata[]>();

/** Marks every entry as unconfirmed, so no claim gate can act on it. */
function markFromCache(notes: readonly ClaimableNoteWithMetadata[]): ClaimableNoteWithMetadata[] {
  return notes.map(note => ({ ...note, fromCache: true }));
}

/**
 * Plain-JSON projection: nothing that is not serialisable reaches storage, and the
 * `fromCache` flag is deliberately NOT written — it says how an entry was READ, and a
 * stored copy that already carried it would survive a live read that cleared it.
 * `metadata` is `AssetMetadata`, which is a plain field record, so it is stored whole:
 * the list has to render its symbols and decimals before the live read lands.
 */
function toCachedClaimableNote(note: ClaimableNoteWithMetadata): ClaimableNoteWithMetadata {
  return {
    metadata: note.metadata,
    id: note.id,
    faucetId: note.faucetId,
    amount: note.amount,
    senderAddress: note.senderAddress,
    isBeingClaimed: note.isBeingClaimed,
    claimingTxId: note.claimingTxId,
    type: note.type,
    swapOrder: note.swapOrder,
    recallableAtMs: note.recallableAtMs,
    standardPayment: note.standardPayment,
    peerSwapPayback: note.peerSwapPayback,
    receivedAt: note.receivedAt
  };
}

async function readCachedClaimableNotes(cacheKey: string): Promise<ClaimableNoteWithMetadata[] | null> {
  const warm = claimableNotesMemCache.get(cacheKey);
  if (warm) return warm;
  try {
    const stored = await fetchFromStorage<unknown>(cacheKey);
    const warmAfter = claimableNotesMemCache.get(cacheKey);
    if (warmAfter) return warmAfter;
    if (coordinatorsByKey.get(cacheKey)?.liveLanded) return null;
    if (!Array.isArray(stored)) return null;
    // The same bound the writer applies, so a stored list can never publish more than the cache keeps.
    // The same ownership filter as the extension's stored list, so the first view lists no foreign order.
    const notes = markFromCache(
      sortClaimableNotes(
        stored.filter(isCachedClaimableNote).filter(isOwnClaimableNote).filter(isListedClaimableNote)
      ).slice(0, MAX_CACHED_CLAIMABLE_NOTES)
    );
    claimableNotesMemCache.set(cacheKey, notes);
    return notes;
  } catch (err) {
    console.warn('[claimable-notes] cache read failed', err);
    return null;
  }
}

/** The list last written per cache key, as JSON, so a poll that changed nothing does not rewrite storage. */
const writtenClaimableNotes = new Map<string, string>();

/**
 * Records the live list under its cache key, once per change. An EMPTY list is written too:
 * an account whose notes were all claimed must not see them return on next launch.
 */
async function writeCachedClaimableNotes(cacheKey: string, notes: readonly ClaimableNoteWithMetadata[]): Promise<void> {
  const bounded = notes.slice(0, MAX_CACHED_CLAIMABLE_NOTES).map(toCachedClaimableNote);
  const written = JSON.stringify(bounded);
  if (writtenClaimableNotes.get(cacheKey) === written) return;
  writtenClaimableNotes.set(cacheKey, written);
  claimableNotesMemCache.set(cacheKey, markFromCache(bounded));
  try {
    await putToStorage(cacheKey, bounded);
  } catch (err) {
    // Clear only this write's marker: a newer write may already have landed and recorded its own.
    if (writtenClaimableNotes.get(cacheKey) === written) writtenClaimableNotes.delete(cacheKey);
    console.warn('[claimable-notes] cache write failed', err);
  }
}

const CLAIMABLE_NOTES_POLL_MS = 5_000;

const incompleteClaimableNoteLists = new WeakSet<readonly ClaimableNoteWithMetadata[]>();

type ClaimableNotesMutate = () => Promise<ClaimableNoteWithMetadata[] | undefined>;

interface CacheKeyRefreshCoordinator {
  subscribers: Set<ClaimableNotesMutate>;
  erroredCount: number;
  inFlightPromise: Promise<ClaimableNoteWithMetadata[] | undefined> | null;
  inFlight: Promise<void> | null;
  inFlightStartedRead: boolean;
  abortedBeforeRead: boolean;
  rerunAfterInFlight: boolean;
  trailingPromise: Promise<void> | null;
  resolveTrailing: (() => void) | null;
  debugInfo: ClaimableNotesDebugInfo;
  // Whether a LIVE read has already landed for this cacheKey while subscribers are active.
  liveLanded: boolean;
  recordedStageError: boolean;
  unsubscribeRefresh?: () => void;
  errorRetryTimer?: ReturnType<typeof setTimeout>;
  removeWakeListeners?: () => void;
}

function recordCoordinatorDebugError(
  coordinator: CacheKeyRefreshCoordinator,
  label: string,
  error: unknown,
  isStageError = false
): void {
  if (isStageError) {
    coordinator.recordedStageError = true;
  }
  coordinator.debugInfo = {
    ...coordinator.debugInfo,
    error: `${label}: ${error}`,
    lastFetchTime: new Date().toISOString()
  };
}

const coordinatorsByKey = new Map<string, CacheKeyRefreshCoordinator>();
const activeCacheKeyCounts = new Map<string, number>();
const abortedIdleKeys = new Set<string>();
const inFlightMetadataFaucets = new Set<string>();

function isClaimableNotesPaused(): boolean {
  return isTestSyncPaused() || isSyncFused('claimable-notes');
}

function canRecoverClaimableNotesNow(): boolean {
  if (isClaimableNotesPaused()) return false;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  return true;
}

function ensureCoordinator(cacheKey: string): CacheKeyRefreshCoordinator {
  let entry = coordinatorsByKey.get(cacheKey);
  if (!entry) {
    entry = {
      subscribers: new Set(),
      erroredCount: 0,
      inFlightPromise: null,
      inFlight: null,
      inFlightStartedRead: false,
      abortedBeforeRead: false,
      rerunAfterInFlight: false,
      trailingPromise: null,
      resolveTrailing: null,
      debugInfo: createInitialDebugInfo(),
      liveLanded: false,
      recordedStageError: false
    };
    coordinatorsByKey.set(cacheKey, entry);
  }
  if (!entry.unsubscribeRefresh) {
    entry.unsubscribeRefresh = onNotesRefresh(() => {
      void requestCoordinatedRefresh(cacheKey);
    });
  }
  return entry;
}

function getOrCreateTrailingPromise(entry: CacheKeyRefreshCoordinator): Promise<void> {
  if (!entry.trailingPromise) {
    entry.trailingPromise = new Promise<void>(resolve => {
      entry.resolveTrailing = resolve;
    });
  }
  return entry.trailingPromise;
}

function requestCoordinatedRefresh(cacheKey: string): Promise<void> {
  const entry = coordinatorsByKey.get(cacheKey);
  if (!entry || isClaimableNotesPaused()) return Promise.resolve();
  if (entry.inFlight) {
    if (entry.inFlightStartedRead || !isInteracting()) {
      entry.rerunAfterInFlight = true;
      return getOrCreateTrailingPromise(entry);
    }
    return entry.inFlight;
  }
  const leaderMutate = entry.subscribers.values().next().value;
  if (!leaderMutate) return Promise.resolve();
  const mutatePromise = leaderMutate();
  const inFlight = entry.inFlight;
  if (inFlight) return inFlight;
  return Promise.resolve(mutatePromise).then(
    () => undefined,
    () => undefined
  );
}

function scheduleErrorRetryTimeout(cacheKey: string, entry: CacheKeyRefreshCoordinator): void {
  if (entry.errorRetryTimer || entry.erroredCount <= 0 || entry.subscribers.size === 0) return;
  if (coordinatorsByKey.get(cacheKey) !== entry) return;
  entry.errorRetryTimer = setTimeout(() => {
    entry.errorRetryTimer = undefined;
    if (coordinatorsByKey.get(cacheKey) !== entry) return;
    if (entry.erroredCount <= 0 || entry.subscribers.size === 0) return;

    if (entry.inFlight) {
      void entry.inFlight.then(() => {
        scheduleErrorRetryTimeout(cacheKey, entry);
      });
      return;
    }

    if (!canRecoverClaimableNotesNow()) {
      scheduleErrorRetryTimeout(cacheKey, entry);
      return;
    }

    const leaderMutate = entry.subscribers.values().next().value;
    if (!leaderMutate) {
      scheduleErrorRetryTimeout(cacheKey, entry);
      return;
    }

    const mutatePromise = Promise.resolve(leaderMutate()).catch(() => undefined);
    const inFlight = entry.inFlight;
    void (inFlight ?? mutatePromise).then(() => {
      scheduleErrorRetryTimeout(cacheKey, entry);
    });
  }, CLAIMABLE_NOTES_POLL_MS);
}

function syncCoordinatorErrorRecovery(cacheKey: string, entry: CacheKeyRefreshCoordinator): void {
  if (entry.erroredCount > 0 && entry.subscribers.size > 0) {
    scheduleErrorRetryTimeout(cacheKey, entry);
    if (!entry.removeWakeListeners) {
      const tryRecover = () => {
        if (canRecoverClaimableNotesNow()) {
          void requestCoordinatedRefresh(cacheKey);
        }
      };
      const onVisibility = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') tryRecover();
      };
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('online', tryRecover);
        window.addEventListener('focus', tryRecover);
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibility);
      }
      entry.removeWakeListeners = () => {
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('online', tryRecover);
          window.removeEventListener('focus', tryRecover);
        }
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibility);
        }
      };
    }
    return;
  }
  if (entry.errorRetryTimer) {
    clearTimeout(entry.errorRetryTimer);
    entry.errorRetryTimer = undefined;
  }
  entry.removeWakeListeners?.();
  entry.removeWakeListeners = undefined;
}

function scheduleMetadataPrefetch(
  missingFaucetIds: readonly string[],
  fetchMetadata: (id: string) => Promise<AssetMetadata>,
  setTokensBaseMetadata: (batch: Record<string, AssetMetadata>) => Promise<void>
): void {
  const toFetchMetadataIds = missingFaucetIds.filter(id => !inFlightMetadataFaucets.has(id));
  if (toFetchMetadataIds.length === 0) return;
  for (const id of toFetchMetadataIds) inFlightMetadataFaucets.add(id);
  runWhenClientIdle(async () => {
    try {
      const fetched = new Map<string, AssetMetadata>();
      for (const id of toFetchMetadataIds) {
        try {
          fetched.set(id, await fetchMetadata(id));
        } catch (e) {
          console.warn('Metadata fetch failed for', id, e);
        }
      }
      if (fetched.size > 0) {
        await persistMetadataIfAny(Object.fromEntries(fetched), setTokensBaseMetadata);
        // Surface the newly described notes right away instead of waiting out dedupingInterval.
        requestNotesRefresh();
      }
    } finally {
      for (const id of toFetchMetadataIds) inFlightMetadataFaucets.delete(id);
    }
  });
}

function ensureStoredV2HydrationForKey(
  cacheKey: string,
  coordinator: CacheKeyRefreshCoordinator,
  displayFaucets: readonly string[],
  prefetchFaucets: readonly string[],
  fetchMetadata: (id: string) => Promise<AssetMetadata>,
  setTokensBaseMetadata: (batch: Record<string, AssetMetadata>) => Promise<void>,
  hadIncompleteSubset: boolean
): void {
  if (isStoredV2SnapshotFresh()) return;
  if (displayFaucets.length === 0 && prefetchFaucets.length === 0) {
    pendingStoredV2Waiters.delete(cacheKey);
    return;
  }
  if ((activeCacheKeyCounts.get(cacheKey) ?? 0) === 0 || coordinatorsByKey.get(cacheKey) !== coordinator) {
    return;
  }
  pendingStoredV2Waiters.set(cacheKey, {
    coordinator,
    displayFaucets: new Set(displayFaucets),
    prefetchFaucets: new Set(prefetchFaucets),
    hadIncompleteSubset,
    fetchMetadata,
    setTokensBaseMetadata
  });
  if (storedV2HydrationPromise) return;

  const generation = storedV2HydrationGeneration;
  let pending!: Promise<void>;
  pending = withStorageDeadline(
    isLive => readStoredV2Snapshot(isLive),
    'stored-v2-metadata-hydrate',
    METADATA_QUEUE_JOB_TIMEOUT_MS
  ).then(
    result => {
      if (generation !== storedV2HydrationGeneration || storedV2HydrationPromise !== pending) return;
      storedV2HydrationPromise = null;
      const waiters = Array.from(pendingStoredV2Waiters.entries());
      pendingStoredV2Waiters.clear();
      const previousSnapshot = storedV2Snapshot;
      if (result.ok) {
        storedV2Snapshot = {
          metadata: result.metadata,
          overrides: result.overrides,
          expiresAt: Date.now() + STORED_V2_SNAPSHOT_TTL_MS
        };
      }

      for (const [waiterCacheKey, waiter] of waiters) {
        const isActive =
          (activeCacheKeyCounts.get(waiterCacheKey) ?? 0) > 0 &&
          coordinatorsByKey.get(waiterCacheKey) === waiter.coordinator &&
          waiter.coordinator.subscribers.size > 0;
        if (!isActive) continue;

        const stillMissing: string[] = [];
        for (const faucetId of waiter.prefetchFaucets) {
          const activeSnapshot = result.ok ? result : storedV2Snapshot;
          if (!activeSnapshot?.metadata.has(faucetId) && !isValidAssetMetadata(faucetMetadataOf(faucetId))) {
            stillMissing.push(faucetId);
          }
        }
        if (stillMissing.length > 0) {
          scheduleMetadataPrefetch(stillMissing, waiter.fetchMetadata, waiter.setTokensBaseMetadata);
        }

        if (result.ok) {
          let hasChangedDisplay = false;
          for (const faucetId of waiter.displayFaucets) {
            const prevResolved = resolveStoredV2Entry(previousSnapshot, faucetId);
            const nextResolved = resolveStoredV2Entry(result, faucetId);
            if (!isEqual(prevResolved, nextResolved)) {
              hasChangedDisplay = true;
              break;
            }
          }
          const resolvedInitialIncomplete = previousSnapshot === null && waiter.hadIncompleteSubset;
          if (hasChangedDisplay || resolvedInitialIncomplete) {
            void requestCoordinatedRefresh(waiterCacheKey);
          }
        }
      }
    },
    () => {
      if (generation !== storedV2HydrationGeneration || storedV2HydrationPromise !== pending) return;
      storedV2HydrationPromise = null;
      pendingStoredV2Waiters.clear();
    }
  );
  storedV2HydrationPromise = pending;
}

function disposeCoordinator(cacheKey: string, entry: CacheKeyRefreshCoordinator): void {
  pendingStoredV2Waiters.delete(cacheKey);
  entry.unsubscribeRefresh?.();
  entry.unsubscribeRefresh = undefined;
  if (entry.errorRetryTimer) {
    clearTimeout(entry.errorRetryTimer);
    entry.errorRetryTimer = undefined;
  }
  entry.removeWakeListeners?.();
  entry.removeWakeListeners = undefined;
  entry.inFlightPromise = null;
  entry.inFlight = null;
  entry.inFlightStartedRead = false;
  entry.abortedBeforeRead = false;
  entry.rerunAfterInFlight = false;
  entry.liveLanded = false;
  entry.recordedStageError = false;
  entry.debugInfo = createInitialDebugInfo();
  const resolve = entry.resolveTrailing;
  entry.trailingPromise = null;
  entry.resolveTrailing = null;
  coordinatorsByKey.delete(cacheKey);
  resolve?.();
}

/** Test-only: drops the in-memory half of the cache and refresh coordinators. */
export function __resetClaimableNotesCacheForTests(): void {
  invalidateStoredV2Snapshot();
  claimableNotesMemCache.clear();
  writtenClaimableNotes.clear();
  inFlightMetadataFaucets.clear();
  activeCacheKeyCounts.clear();
  abortedIdleKeys.clear();
  for (const [cacheKey, entry] of coordinatorsByKey) {
    disposeCoordinator(cacheKey, entry);
  }
}

// -------------------- Extension hook (reads from Zustand) --------------------

/** The extension's claim map, tagged with the account generation of the read that produced it. */
interface ClaimingRead {
  generation: number;
  txIdByNoteId: ReadonlyMap<string, string>;
}
const NO_CLAIMING: ReadonlyMap<string, string> = new Map();

function useExtensionClaimableNotes(publicAddress: string, enabled: boolean) {
  const extensionNotes = useWalletStore(s => s.extensionClaimableNotes);
  // Applied only while its generation is current, so after an account switch the previous account's map never shows on
  // the new account's notes, whether the new read is still pending or keeps failing.
  const [claimingRead, setClaimingRead] = useState<ClaimingRead>({ generation: -1, txIdByNoteId: NO_CLAIMING });
  const assetsMetadata = useWalletStore(s => s.assetsMetadata);
  const tokenMetadataOverrides = useWalletStore(s => s.tokenMetadataOverrides);
  // Whether this VISIT has seen the service worker write a sync for this account.
  // miden_sync_data outlives the popup, so the first read is the snapshot a previous
  // session left behind; a consumer that treats the first list as what exists now
  // (the faucet baseline, the note toast) must wait for a live one. Reset during
  // render on an account change, so after A -> B -> A the earlier visit's proof is
  // never reused.
  const [freshness, setFreshness] = useState({ address: publicAddress, fresh: false });
  if (freshness.address !== publicAddress) setFreshness({ address: publicAddress, fresh: false });

  // Poll chrome.storage.local for notes on mount + every 3s.
  // The SW writes miden_sync_data on every sync cycle (see sync-manager.ts).
  // This is the primary data channel — more reliable than intercom broadcasts
  // which can be lost if any port in the forEach throws.
  //
  // We read the account-scoped miden_sync_data (which carries both `notes` and
  // the `accountPublicKey` they belong to) rather than the bare, wallet-wide
  // miden_cached_consumable_notes key. Without this guard, after an account
  // switch the previous account's cached notes are served to — and auto-consumed
  // under — the newly selected account (#280).
  useEffect(() => {
    if (!enabled) return;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = globalThis as any;
    if (!g.chrome?.storage?.local) return;
    // An extension reload or update orphans this page and its extension APIs throw from then on (#1593).
    if (!hasExtensionRuntime()) return;

    // A read that lands after this effect ended belongs to a visit that is over.
    let active = true;
    // The stamp on this visit's first read, which an earlier session may have written.
    // A later read carrying a different stamp is a sync this visit saw succeed; a write
    // with no stamp had no successful sync behind it. Compared by identity, not by
    // clock, so a clock step cannot make an old snapshot look live.
    let firstRead: { stamp: unknown } | null = null;

    const poll = () => {
      g.chrome.storage.local.get('miden_sync_data', (result: any) => {
        // A failed read says nothing about what storage holds, least of all the baseline.
        if (!active || g.chrome.runtime?.lastError) return;
        const syncData: SyncData | undefined = result?.miden_sync_data;
        if (firstRead === null) {
          firstRead = { stamp: syncData?.syncedAt };
        } else if (
          syncData?.accountPublicKey === publicAddress &&
          typeof syncData.syncedAt === 'number' &&
          syncData.syncedAt !== firstRead.stamp
        ) {
          setFreshness(current =>
            current.address === publicAddress && !current.fresh ? { address: publicAddress, fresh: true } : current
          );
        }
        // Nothing synced yet — leave the store untouched so isLoading stays true.
        if (!syncData) return;
        // Only serve notes that belong to the account currently being viewed;
        // for any other account, clear to [] so a stale set is never displayed
        // or auto-consumed.
        const notes: SerializedConsumableNote[] =
          syncData.accountPublicKey === publicAddress ? (syncData.notes ?? []) : [];
        useWalletStore.getState().setExtensionClaimableNotes(notes);
      });
    };

    // Read immediately on mount
    poll();

    // Then poll every 3s (aligned with useSyncTrigger's SyncRequest interval)
    const timer = setInterval(() => {
      if (!hasExtensionRuntime()) {
        clearInterval(timer);
        return;
      }
      poll();
    }, 3_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [enabled, publicAddress]);

  // The popup and the service worker share an origin, so they share this Dexie: an
  // in-flight consume is visible here as a row, with no broadcast needed. Reading the
  // row is what mobile and desktop already do, and unlike the broadcast it also covers
  // a consume that FAILED -- that row leaves Queued/GeneratingTransaction, so the note
  // becomes claimable again instead of staying hidden. Polled on the same 3s cadence as
  // the sync read above so both gates move together. Held claims count too: the dedup
  // refuses a second claim of their notes (#1081).
  // `readClaiming` is async and is called from both the poll and `mutate`, so a read started before
  // an account switch can resolve after it and install the PREVIOUS account's claim gate over the
  // new account's notes. The effect-scoped `cancelled` flag this replaced did that job; lifting the
  // read into a callback so `mutate` could reuse it dropped the guard with it.
  //
  // A GENERATION counter, not an address comparison: comparing addresses is an ABA test, and
  // A -> B -> A is an ordinary thing for a user to do. A read issued under the FIRST A would find
  // the address equal again and install its stale rows over the second A's.
  const readGenerationRef = useRef(0);
  const lastAddressRef = useRef(publicAddress);
  if (lastAddressRef.current !== publicAddress) {
    lastAddressRef.current = publicAddress;
    readGenerationRef.current += 1;
  }

  // Bound at CLOSURE CREATION, not at call time. `readClaiming` closes over `publicAddress`, so a
  // stale copy of it (a caller still holding the previous `mutate`) reads the OLD address -- and
  // reading the generation when that call runs would compare against the already-incremented
  // value and pass. The generation has to travel with the address it was captured beside.
  const boundGeneration = readGenerationRef.current;

  const readClaiming = useCallback(() => {
    return getNoteHoldingTransactions(publicAddress)
      .then(txs => {
        if (readGenerationRef.current !== boundGeneration) {
          console.warn('[claimable-notes] dropped a consume-row read from a previous account');
          return;
        }
        setClaimingRead({ generation: boundGeneration, txIdByNoteId: claimingTxIdByNoteId(txs) });
      })
      .catch(() => {
        // A failed read leaves the previous gate in place: better a stale gate for one
        // tick than a Claim button that reappears under a live consume.
      });
  }, [publicAddress, boundGeneration]);

  useEffect(() => {
    if (!enabled) return;
    void readClaiming();
    const claimingTimer = setInterval(() => void readClaiming(), 3_000);
    return () => clearInterval(claimingTimer);
  }, [enabled, readClaiming]);

  // Map serialized notes to ConsumableNote with metadata. Annotated rather than inferred
  // so both hooks publish the SAME element type: an inferred object literal has no
  // `fromCache` key at all, and the union of the two hooks then hides the flag from every
  // consumer of `useClaimableNotes` — including the claim gates that must read it.
  const computedData = useMemo<ClaimableNoteWithMetadata[] | undefined>(() => {
    if (!enabled || extensionNotes === null) return undefined;
    const claimingTxIds = claimingRead.generation === boundGeneration ? claimingRead.txIdByNoteId : NO_CLAIMING;

    // The same fixed order as the local list (`sortClaimableNotes`): the service worker stores notes in
    // client order, which changes between syncs, and the Activity cards animate every move.
    return sortClaimableNotes<ClaimableNoteWithMetadata>(
      extensionNotes
        // The service worker already drops other accounts' notes; a list it stored
        // before that rule existed may still hold them (#2118).
        .filter(isOwnClaimableNote)
        .filter(isListedClaimableNote)
        .filter(
          n => isValidAssetMetadata(n.metadata) || isValidAssetMetadata(ownRecordValue(assetsMetadata, n.faucetId))
        )
        .map(n => ({
          id: n.id,
          faucetId: n.faucetId,
          amount: n.amountBaseUnits,
          // The service worker attaches the faucet's metadata; the store entry has the override already.
          metadata: isValidAssetMetadata(n.metadata)
            ? applyOwnOverrideFor(n.faucetId, n.metadata, tokenMetadataOverrides)
            : ownRecordValue(assetsMetadata, n.faucetId)!,
          senderAddress: n.senderAddress,
          isBeingClaimed: claimingTxIds.has(n.id),
          claimingTxId: claimingTxIds.get(n.id),
          type: (n.noteType as NoteTypeEnum | 'unknown') ?? 'unknown',
          swapOrder: n.swapOrder ? { ...n.swapOrder, autoConsume: n.swapOrder.autoConsume ?? true } : undefined,
          receivedAt: n.receivedAt,
          recallableAtMs: n.recallableAtMs,
          standardPayment: n.standardPayment,
          peerSwapPayback: n.peerSwapPayback,
          carriesMoreAssets: n.carriesMoreAssets
        }))
    );
  }, [enabled, extensionNotes, claimingRead, boundGeneration, assetsMetadata, tokenMetadataOverrides]);

  const mutate = useCallback(() => {
    if (!enabled) return Promise.resolve();
    // Trigger a SyncRequest to get fresh data
    const intercom = getIntercom();
    intercom.request({ type: WalletMessageType.SyncRequest }).catch(() => {});
    // ALSO re-read the consume rows. The SyncRequest round-trip refreshes the note list but never
    // touches `claimingRead`, which only the 3s poll writes -- so without this a caller that
    // refreshes after queueing a claim (useClaimNotes does) would see `isBeingClaimed` stay false
    // on this platform for up to a full poll period, and offer an enabled Claim All over a live
    // consume. Returns the read so a caller can sequence on it.
    return readClaiming();
  }, [enabled, readClaiming]);

  return {
    data: computedData,
    isFallback: !freshness.fresh,
    mutate,
    isLoading: extensionNotes === null,
    isValidating: false,
    debugInfo: undefined
  };
}

// -------------------- Local hook (WASM client, for mobile/desktop) --------------------

function useLocalClaimableNotes(publicAddress: string, enabled: boolean) {
  const { cache } = useSWRConfig();
  const { allTokensBaseMetadataRef, fetchMetadata, setTokensBaseMetadata } = useTokensMetadata();

  const cacheKey = claimableNotesCacheKey(publicAddress);
  const swrKey = useMemo(() => ['claimable-notes', cacheKey] as const, [cacheKey]);
  const serializedKey = unstable_serialize(swrKey);

  const fetchClaimableNotes = useCallback((): Promise<ClaimableNoteWithMetadata[] | undefined> => {
    const entry = ensureCoordinator(cacheKey);
    if (entry.inFlightPromise) {
      return entry.inFlightPromise;
    }

    const runPromise = (async (): Promise<ClaimableNoteWithMetadata[] | undefined> => {
      // Every read, the 5s SWR poll's included, takes the WASM lock and re-renders the list; let a
      // Home page switch finish first (capped). Gating the fetcher keeps SWR's dedupe and visibility rules.
      await whenInteractionIdle();
      if ((activeCacheKeyCounts.get(cacheKey) ?? 0) === 0) {
        if (coordinatorsByKey.get(cacheKey) === entry) {
          entry.abortedBeforeRead = true;
        }
        abortedIdleKeys.add(cacheKey);
        const existingData: ClaimableNoteWithMetadata[] | undefined = cache.get(serializedKey)?.data;
        return existingData;
      }

      if (coordinatorsByKey.get(cacheKey) === entry) {
        entry.inFlightStartedRead = true;
        entry.recordedStageError = false;
      }
      const parsedNotes = (await fetchNotesFromLocalClient(publicAddress, entry)).filter(isListedClaimableNote);

      // 2) Seed metadata map from memory and the latest v2 storage snapshot (stale-while-revalidate).
      const currentStoredV2 = storedV2Snapshot;
      const storedV2Fresh = isStoredV2SnapshotFresh(currentStoredV2);
      const { metadataByFaucetId, missingFromCacheFaucets, usedStoredV2Faucets } = buildMetadataMapFromCache(
        parsedNotes,
        allTokensBaseMetadataRef.current,
        currentStoredV2
      );

      // 3) Schedule background v2 metadata hydration and/or RPC pre-fetch for unknown tokens (non-blocking).
      // This doesn't "warm up" the WASM client: it fetches token metadata (symbol, decimals)
      // via RPC so tokens display with proper names on subsequent renders instead of "Unknown".
      const missingFaucetIds = findMissingFaucetIds(parsedNotes, currentStoredV2);
      if (
        !storedV2Fresh &&
        (missingFromCacheFaucets.length > 0 || missingFaucetIds.length > 0 || usedStoredV2Faucets.length > 0)
      ) {
        ensureStoredV2HydrationForKey(
          cacheKey,
          entry,
          [...missingFromCacheFaucets, ...usedStoredV2Faucets],
          missingFaucetIds,
          fetchMetadata,
          setTokensBaseMetadata,
          missingFromCacheFaucets.length > 0
        );
      } else {
        pendingStoredV2Waiters.delete(cacheKey);
        if (missingFaucetIds.length > 0) {
          scheduleMetadataPrefetch(missingFaucetIds, fetchMetadata, setTokensBaseMetadata);
        }
      }
      // 4) Return notes with available metadata immediately, in a fixed order (see
      // `sortClaimableNotes`) so a refresh cannot reshuffle the cards.
      const result = sortClaimableNotes(attachMetadataToNotes(parsedNotes, metadataByFaucetId));
      if (!storedV2Fresh && missingFromCacheFaucets.length > 0) {
        incompleteClaimableNoteLists.add(result);
      }

      if (coordinatorsByKey.get(cacheKey) === entry) {
        entry.liveLanded = true;
        // Update debug info
        entry.debugInfo = {
          rawNotesCount: parsedNotes.length,
          parsedNotesCount: parsedNotes.length,
          notesWithMetadataCount: result.length,
          missingFaucetIds,
          metadataCacheKeys: Object.keys(allTokensBaseMetadataRef.current || {}),
          lastFetchTime: new Date().toISOString(),
          error: undefined
        };
      }

      return result;
    })();

    const handoff = runPromise.then(undefined, () => undefined);
    const settledInFlight = handoff.then(async () => {
      if (coordinatorsByKey.get(cacheKey) !== entry) return;
      entry.inFlight = null;
      entry.inFlightPromise = null;
      entry.inFlightStartedRead = false;

      const shouldRerun = entry.rerunAfterInFlight;
      const wasAbortedBeforeRead = entry.abortedBeforeRead;
      entry.rerunAfterInFlight = false;
      entry.abortedBeforeRead = false;

      const activeCount = activeCacheKeyCounts.get(cacheKey) ?? 0;
      const leaderMutate = entry.subscribers.values().next().value;
      const shouldTriggerTrailing =
        ((shouldRerun && (entry.subscribers.size > 0 || activeCount > 0)) ||
          (wasAbortedBeforeRead && activeCount > 0 && entry.subscribers.size > 0)) &&
        !isClaimableNotesPaused();

      const resolve = entry.resolveTrailing;
      entry.trailingPromise = null;
      entry.resolveTrailing = null;

      if (shouldTriggerTrailing && leaderMutate) {
        abortedIdleKeys.delete(cacheKey);
        const mutatePromise = Promise.resolve(leaderMutate()).catch(() => undefined);
        const nextInFlight = entry.inFlight;
        await (nextInFlight ?? mutatePromise);
      }

      resolve?.();

      if (
        coordinatorsByKey.get(cacheKey) === entry &&
        entry.subscribers.size === 0 &&
        !entry.inFlight &&
        !entry.trailingPromise
      ) {
        disposeCoordinator(cacheKey, entry);
      }
    });

    entry.inFlightPromise = runPromise;
    entry.inFlight = settledInFlight;
    return runPromise;
  }, [publicAddress, cacheKey, serializedKey, cache, allTokensBaseMetadataRef, fetchMetadata, setTokensBaseMetadata]);

  // Cache-first render. The persisted read is async and cannot answer the first
  // render, so it is done in an effect and handed to SWR as `fallbackData`; the
  // module-level memory cache (consulted synchronously by the state initialiser)
  // covers every later mount in the same session. Either way the hook returns
  // immediately and the live read replaces the list when it lands.
  const [cachedFallback, setCachedFallback] = useState<{
    key: string;
    notes: ClaimableNoteWithMetadata[];
  } | null>(() => {
    const warm = claimableNotesMemCache.get(cacheKey);
    return warm ? { key: cacheKey, notes: warm } : null;
  });

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    readCachedClaimableNotes(cacheKey)
      .then(notes => {
        if (cancelled || !notes) return;
        // The live read for this account already answered — it is strictly better than
        // the cache, so do not publish behind it.
        if (coordinatorsByKey.get(cacheKey)?.liveLanded) return;
        // Bail out when the state initialiser already took this exact list out of the
        // memory cache: a remount must not cost a second render for the same data.
        setCachedFallback(previous =>
          previous && previous.key === cacheKey && previous.notes === notes ? previous : { key: cacheKey, notes }
        );
      })
      .catch(() => {
        // A missing cache is the normal first-launch state — fall through to the live read.
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, cacheKey]);

  // The state above still holds the PREVIOUS key for one render after an account or endpoint
  // switch, so the key is re-checked here: another account's or chain's notes are never served.
  // For the same reason SWR's `keepPreviousData` is deliberately NOT set — it would
  // serve the old key's data across an account switch, which this cache must not do.
  const fallbackData = cachedFallback?.key === cacheKey ? cachedFallback.notes : undefined;

  useLayoutEffect(() => {
    if (!enabled) return;
    activeCacheKeyCounts.set(cacheKey, (activeCacheKeyCounts.get(cacheKey) ?? 0) + 1);
    return () => {
      const next = (activeCacheKeyCounts.get(cacheKey) ?? 0) - 1;
      if (next > 0) activeCacheKeyCounts.set(cacheKey, next);
      else activeCacheKeyCounts.delete(cacheKey);
    };
  }, [enabled, cacheKey]);

  const key = enabled ? swrKey : null;
  const swrResult = useRetryableSWR(key, enabled ? fetchClaimableNotes : null, {
    fallbackData,
    revalidateOnFocus: false,
    dedupingInterval: 10_000,
    refreshInterval: CLAIMABLE_NOTES_POLL_MS,
    shouldRetryOnError: false,
    compare: (a, b) => {
      if (a === b) return true;
      if (!a || !b) return false;
      if (incompleteClaimableNoteLists.has(a) !== incompleteClaimableNoteLists.has(b)) return false;
      return isEqual(a, b);
    },
    isOnline: () =>
      typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean' ? navigator.onLine : true,
    // Lets an E2E hook quiesce this (heavy, WASM-lock-bound) poll while it does
    // its own single-threaded-WASM read; otherwise the read is livelocked on
    // mobile by the 5s re-fire. No-op in production (tree-shaken).
    // Fused (#777) means this probe's own call is parked: the node took the request and
    // never answered, so the client the next lap builds parks on it too. `isPaused` is
    // the right gate rather than an early return — it withholds the HOLD while leaving
    // the last good note list on screen, where returning [] would have read to the user
    // as "your claimable notes are gone".
    isPaused: isClaimableNotesPaused,
    onError: e => {
      console.error('Error fetching claimable notes:', e);
      const coordinator = coordinatorsByKey.get(cacheKey);
      if (coordinator && !coordinator.recordedStageError) {
        recordCoordinatorDebugError(coordinator, 'SWR error', e);
      }
    }
  });

  // Record the COMPLETE list SWR accepted as live, never an incomplete ready-only subset and never
  // whatever a discarded fetcher returned. The fallback list is the cache itself and is never written back.
  const liveNotes = swrResult.data === fallbackData ? undefined : swrResult.data;
  useEffect(() => {
    if (!enabled || !liveNotes || incompleteClaimableNoteLists.has(liveNotes)) return;
    void writeCachedClaimableNotes(cacheKey, liveNotes);
  }, [enabled, cacheKey, liveNotes]);

  // Coordinate `onNotesRefresh` across all active subscribers for the same `cacheKey` so one
  // sync/foreground event launches one refresh read rather than N concurrent WASM reads whose
  // earlier results SWR discards, and recover polling if SWR latched `cache.error` while
  // offline, hidden, or paused behind a sync fuse.
  const { mutate } = swrResult;
  const coordinatedMutate = useCallback(
    (
      data?:
        | ClaimableNoteWithMetadata[]
        | Promise<ClaimableNoteWithMetadata[] | undefined>
        | ((
            current?: ClaimableNoteWithMetadata[]
          ) => ClaimableNoteWithMetadata[] | Promise<ClaimableNoteWithMetadata[] | undefined> | undefined),
      opts?: boolean | { revalidate?: boolean }
    ): Promise<ClaimableNoteWithMetadata[] | undefined> => {
      if (!enabled) return Promise.resolve(undefined);
      if (data !== undefined || opts !== undefined) {
        return mutate(data, opts);
      }
      return requestCoordinatedRefresh(cacheKey).then(() => cache.get(serializedKey)?.data);
    },
    [enabled, cacheKey, mutate, cache, serializedKey]
  );

  const hasError = Boolean(swrResult.error);
  useLayoutEffect(() => {
    if (!enabled) return;
    const entry = ensureCoordinator(cacheKey);
    const triggerMutate: ClaimableNotesMutate = () => mutate();
    entry.subscribers.add(triggerMutate);
    syncCoordinatorErrorRecovery(cacheKey, entry);
    if (abortedIdleKeys.delete(cacheKey) && !entry.inFlight) {
      void requestCoordinatedRefresh(cacheKey);
    }
    return () => {
      entry.subscribers.delete(triggerMutate);
      if (entry.subscribers.size === 0 && !entry.inFlight && !entry.trailingPromise) {
        disposeCoordinator(cacheKey, entry);
      } else {
        syncCoordinatorErrorRecovery(cacheKey, entry);
      }
    };
  }, [enabled, cacheKey, mutate]);

  useEffect(() => {
    if (!enabled || !hasError) return;
    const entry = coordinatorsByKey.get(cacheKey);
    if (!entry) return;
    entry.erroredCount += 1;
    syncCoordinatorErrorRecovery(cacheKey, entry);
    return () => {
      entry.erroredCount = Math.max(0, entry.erroredCount - 1);
      syncCoordinatorErrorRecovery(cacheKey, entry);
    };
  }, [enabled, cacheKey, hasError]);

  return {
    ...swrResult,
    mutate: coordinatedMutate,
    // True while the list is the persisted cache rather than a live read: a consumer that treats the first
    // list as what exists at load waits for a live one.
    isFallback: fallbackData !== undefined && swrResult.data === fallbackData,
    debugInfo: isIOS()
      ? enabled
        ? (coordinatorsByKey.get(cacheKey)?.debugInfo ?? INITIAL_DEBUG_INFO)
        : INITIAL_DEBUG_INFO
      : undefined
  };
}

// -------------------- Dispatch hook --------------------

export function useClaimableNotes(publicAddress: string, enabled: boolean = true) {
  const extensionMode = isExtension();
  // Both hooks always called (React rules), but only the active one does work
  const extensionResult = useExtensionClaimableNotes(publicAddress, enabled && extensionMode);
  const localResult = useLocalClaimableNotes(publicAddress, enabled && !extensionMode);
  return extensionMode ? extensionResult : localResult;
}

export type ScopedClaimableNotesRead = {
  scope: AccountScope;
  result: ReturnType<typeof useClaimableNotes>;
};

export function isCurrentClaimableNotesRead(
  read: ScopedClaimableNotesRead | undefined,
  accountId: string
): read is ScopedClaimableNotesRead {
  return (
    read !== undefined &&
    read.scope.accountId === accountId &&
    read.scope.network === getEffectiveNetworkName() &&
    read.scope.rpcUrl === getEffectiveRpcUrl()
  );
}
