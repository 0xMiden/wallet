/**
 * The `badges` feature: one fixed-bucket encrypted entry keyed `badges:v1:mainnet`.
 *
 * Plaintext JSON carries:
 * - `earned`: wallet-wide earned `BadgeId[]`
 * - `seen`: viewed `BadgeId[]` or `null` when no seen baseline has been initialized yet
 * - `witnesses`: private transaction/swap/bridge evidence refs retained for future ZK/credential upgrades
 * - `credentials`: forward-compatible map reserved for verifiable credentials
 *
 * Plaintext is padded with trailing ASCII spaces (`0x20`) to a fixed 2048-byte bucket
 * (or 3840-byte overflow bucket) so wire ciphertext size does not reveal badge or
 * witness count, while keeping decoded blobs within the 4096-byte server cap.
 */
import {
  BADGE_SEEN_STORAGE_KEY,
  BADGE_STORAGE_KEY,
  hasAnyBadgeWitness,
  mergeBadgeSyncPrivateRecords,
  readBadgeSyncPrivateRecord,
  readEarnedBadges,
  type BadgeSyncEnvelope
} from 'lib/badges/types';
import { fetchFromStorage, inStorageTurn, putToStorage } from 'lib/miden/front/storage';
import { isRecord } from 'lib/update/guards';

import { WalletApiError } from '../api-client';
import { plaintextDigest } from '../crypto';
import { type IncomingEntry, hashedKeyOf, readFeature, serialLane, uploadEntries } from '../entries';
import { type BackupSession, assertSessionLive } from '../session';

export const BADGES_ENTRY_KEY = 'badges:v1:mainnet';
export const BADGE_PLAINTEXT_BUCKET_SMALL = 2048;
export const BADGE_PLAINTEXT_BUCKET_LARGE = 3840;

const badgesLane = serialLane();

function utf8BytesLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** Deterministic bucket padding using trailing ASCII spaces so identical envelopes share one digest. */
export function padBadgeSyncPlaintext(json: string): string {
  const bytes = utf8BytesLength(json);
  if (bytes <= BADGE_PLAINTEXT_BUCKET_SMALL) {
    return json + ' '.repeat(BADGE_PLAINTEXT_BUCKET_SMALL - bytes);
  }
  if (bytes <= BADGE_PLAINTEXT_BUCKET_LARGE) {
    return json + ' '.repeat(BADGE_PLAINTEXT_BUCKET_LARGE - bytes);
  }
  throw new Error(`Badge sync plaintext exceeds ${BADGE_PLAINTEXT_BUCKET_LARGE} bytes (${bytes})`);
}

type RemoteBadgeEntry =
  | { kind: 'ok'; envelope: BadgeSyncEnvelope }
  | { kind: 'future-version' }
  | { kind: 'unreadable' };

function parseBadgeEnvelopeRaw(raw: Record<string, unknown>): BadgeSyncEnvelope | null {
  if (raw.v !== 1 || !Array.isArray(raw.earned)) return null;
  if (raw.seen !== undefined && raw.seen !== null && !Array.isArray(raw.seen)) return null;
  const earned = readEarnedBadges(raw.earned);
  const seen =
    raw.seen === null || raw.seen === undefined ? null : readEarnedBadges(raw.seen).filter(id => earned.includes(id));
  const privateRecord = readBadgeSyncPrivateRecord({
    v: 1,
    witnesses: raw.witnesses,
    credentials: raw.credentials
  });
  return {
    v: 1,
    earned,
    seen,
    witnesses: privateRecord.witnesses,
    credentials: privateRecord.credentials
  };
}

function inspectBadgeSyncEnvelope(plaintext: string): RemoteBadgeEntry {
  let raw: unknown;
  try {
    raw = JSON.parse(plaintext.trim());
  } catch {
    return { kind: 'unreadable' };
  }
  if (!isRecord(raw)) return { kind: 'unreadable' };
  if (typeof raw.v === 'number' && Number.isFinite(raw.v) && raw.v > 1) {
    return { kind: 'future-version' };
  }
  const envelope = parseBadgeEnvelopeRaw(raw);
  return envelope === null ? { kind: 'unreadable' } : { kind: 'ok', envelope };
}

/** Strict parser for decrypted remote `badges:v1:mainnet` plaintext. Returns null on malformed data. */
export function parseBadgeSyncEnvelope(plaintext: string): BadgeSyncEnvelope | null {
  const inspected = inspectBadgeSyncEnvelope(plaintext);
  return inspected.kind === 'ok' ? inspected.envelope : null;
}

export function mergeBadgeSyncEnvelopes(local: BadgeSyncEnvelope, remote: BadgeSyncEnvelope): BadgeSyncEnvelope {
  const localEarned = readEarnedBadges(local.earned);
  const remoteEarned = readEarnedBadges(remote.earned);
  const earned = readEarnedBadges([...localEarned, ...remoteEarned]);
  const seen =
    local.seen === null && remote.seen === null
      ? null
      : readEarnedBadges([
          ...(local.seen === null ? localEarned : local.seen),
          ...(remote.seen === null ? remoteEarned : remote.seen)
        ]).filter(id => earned.includes(id));
  const privateMerged = mergeBadgeSyncPrivateRecords(
    { v: 1, witnesses: local.witnesses, credentials: local.credentials },
    { v: 1, witnesses: remote.witnesses, credentials: remote.credentials }
  );
  return {
    v: 1,
    earned,
    seen,
    witnesses: privateMerged.witnesses,
    credentials: privateMerged.credentials
  };
}

function isEmptyEnvelope(envelope: BadgeSyncEnvelope): boolean {
  return (
    envelope.earned.length === 0 &&
    envelope.seen === null &&
    !hasAnyBadgeWitness(envelope.witnesses) &&
    Object.keys(envelope.credentials).length === 0
  );
}

function serializeEnvelope(envelope: BadgeSyncEnvelope): string {
  const canonical: BadgeSyncEnvelope = {
    v: 1,
    earned: readEarnedBadges(envelope.earned),
    seen: envelope.seen === null ? null : readEarnedBadges(envelope.seen).filter(id => envelope.earned.includes(id)),
    witnesses: envelope.witnesses,
    credentials: envelope.credentials
  };
  return padBadgeSyncPlaintext(JSON.stringify(canonical));
}

function trySerializeEnvelope(envelope: BadgeSyncEnvelope): string | null {
  try {
    return serializeEnvelope(envelope);
  } catch (error) {
    console.warn('[backup] badge sync plaintext exceeds size cap; skipping upload', error);
    return null;
  }
}

function isUnknownFeatureError(error: unknown): boolean {
  return error instanceof WalletApiError && error.code === 'unknown_feature';
}

export function syncBadges(session: BackupSession, read: boolean): Promise<boolean> {
  return badgesLane(() => syncBadgesNow(session, read));
}

interface RemoteBadgesRead {
  mergeResult: { merged: BadgeSyncEnvelope; localChanged: boolean } | null;
  higherVersion: boolean;
  supported: boolean;
}

function hasStoredHigherVersion(session: BackupSession, targetKey: string): boolean {
  const badgeState = session.state.features.badges;
  const knownDigest = badgeState.entries[targetKey]?.digest;
  return knownDigest !== undefined && badgeState.higherVersionDigest === knownDigest;
}

async function readRemoteBadges(session: BackupSession): Promise<RemoteBadgesRead> {
  const targetKey = hashedKeyOf(session, BADGES_ENTRY_KEY);
  let mergeResult: { merged: BadgeSyncEnvelope; localChanged: boolean } | null = null;
  let higherVersion = hasStoredHigherVersion(session, targetKey);
  try {
    await readFeature(session, 'badges', {
      since: false,
      apply: async (entries: IncomingEntry[]) => {
        const latest = entries.find(entry => entry.hashedKey === targetKey);
        if (latest === undefined) return;
        const inspected = inspectBadgeSyncEnvelope(latest.plaintext);
        if (inspected.kind === 'ok') {
          mergeResult = await applyAndMergeLocal(session, inspected.envelope);
          higherVersion = false;
          delete session.state.features.badges.higherVersionDigest;
        } else if (inspected.kind === 'future-version') {
          higherVersion = true;
          session.state.features.badges.higherVersionDigest = plaintextDigest(latest.plaintext);
        } else {
          higherVersion = false;
          delete session.state.features.badges.higherVersionDigest;
        }
      }
    });
    return { mergeResult, higherVersion, supported: true };
  } catch (error) {
    if (isUnknownFeatureError(error)) {
      return { mergeResult: null, higherVersion, supported: false };
    }
    throw error;
  }
}

async function applyAndMergeLocal(
  session: BackupSession,
  remote: BadgeSyncEnvelope | null
): Promise<{ merged: BadgeSyncEnvelope; localChanged: boolean }> {
  let localChanged = false;
  let merged: BadgeSyncEnvelope = { v: 1, earned: [], seen: null, witnesses: {}, credentials: {} };

  await inStorageTurn(BADGE_STORAGE_KEY, async () => {
    assertSessionLive(session);
    const [rawLocalEarned, rawLocalSeen, privateResult] = await Promise.all([
      fetchFromStorage<unknown>(BADGE_STORAGE_KEY),
      fetchFromStorage<unknown>(BADGE_SEEN_STORAGE_KEY),
      session.vault.mergeBadgeSyncPrivateRecord(
        remote ? { witnesses: remote.witnesses, credentials: remote.credentials } : {}
      )
    ]);
    assertSessionLive(session);

    const localEarned = readEarnedBadges(rawLocalEarned);
    const localSeen = Array.isArray(rawLocalSeen)
      ? readEarnedBadges(rawLocalSeen).filter(id => localEarned.includes(id))
      : null;

    if (privateResult.changed) localChanged = true;

    // Filter Vault witnesses to badges actually committed to BADGE_STORAGE_KEY so speculative
    // pre-commit witnesses cannot upload or merge ahead of the local award write.
    const localWitnesses: BadgeSyncEnvelope['witnesses'] = {};
    for (const id of localEarned) {
      const witness = privateResult.record.witnesses[id];
      if (witness !== undefined) {
        localWitnesses[id] = witness;
      }
    }

    const localEnvelope: BadgeSyncEnvelope = {
      v: 1,
      earned: localEarned,
      seen: localSeen,
      witnesses: localWitnesses,
      credentials: privateResult.record.credentials
    };

    merged = remote === null ? localEnvelope : mergeBadgeSyncEnvelopes(localEnvelope, remote);

    const seenDiffers =
      merged.seen !== null &&
      (!Array.isArray(rawLocalSeen) || JSON.stringify(merged.seen) !== JSON.stringify(localSeen));
    if (seenDiffers) {
      await putToStorage(BADGE_SEEN_STORAGE_KEY, merged.seen);
      localChanged = true;
    }

    if (JSON.stringify(merged.earned) !== JSON.stringify(localEarned)) {
      await putToStorage(BADGE_STORAGE_KEY, merged.earned);
      localChanged = true;
    }
  });

  return { merged, localChanged };
}

async function syncBadgesNow(session: BackupSession, read: boolean): Promise<boolean> {
  assertSessionLive(session);
  const targetKey = hashedKeyOf(session, BADGES_ENTRY_KEY);
  const didRead = read || session.state.features.badges.etag === null;
  let mergeResult: { merged: BadgeSyncEnvelope; localChanged: boolean } | null = null;
  let higherVersion = hasStoredHigherVersion(session, targetKey);

  if (didRead) {
    const initial = await readRemoteBadges(session);
    if (!initial.supported) return false;
    mergeResult = initial.mergeResult;
    higherVersion = initial.higherVersion;
  }

  let { merged, localChanged } = mergeResult ?? (await applyAndMergeLocal(session, null));
  assertSessionLive(session);

  if (higherVersion || isEmptyEnvelope(merged)) {
    return localChanged;
  }

  let plaintext = trySerializeEnvelope(merged);
  if (plaintext === null) return localChanged;
  const knownDigest = session.state.features.badges.entries[targetKey]?.digest;

  // When called with `read === false` (e.g. after a 304 index) and local state changed since our
  // last server digest, conditionally read remote before uploading so we never clobber a peer.
  if (!didRead && knownDigest !== plaintextDigest(plaintext)) {
    const catchUp = await readRemoteBadges(session);
    if (!catchUp.supported || catchUp.higherVersion) return localChanged;
    if (catchUp.mergeResult !== null) {
      merged = catchUp.mergeResult.merged;
      localChanged = localChanged || catchUp.mergeResult.localChanged;
      assertSessionLive(session);
      plaintext = trySerializeEnvelope(merged);
      if (plaintext === null) return localChanged;
    }
  }

  try {
    const written = await uploadEntries(session, 'badges', [{ entryKey: BADGES_ENTRY_KEY, plaintext }]);
    return localChanged || written.length > 0;
  } catch (error) {
    if (isUnknownFeatureError(error)) return localChanged;
    throw error;
  }
}
