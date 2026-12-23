import { monotonicNowMs } from 'lib/miden/sync-backoff';
import {
  isWalletStorageFailureReason,
  type WalletStorageFailureKind,
  type WalletStorageFailureReason,
  type WalletStorageUnavailableDetails
} from 'lib/telemetry/storage-recovery-contract';

export {
  WALLET_STORAGE_FAILURE_REASONS,
  type WalletStorageFailureReason
} from 'lib/telemetry/storage-recovery-contract';

export const WALLET_STORAGE_FAILURE_KEY = 'miden_wallet_storage_failure_v1';

let pendingFailure: string | undefined;
const listeners = new Set<() => void>();

export function onWalletStorageChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notifyWalletStorageChanged() {
  for (const listener of listeners) listener();
}

export async function getWalletStorageFailure(): Promise<string | undefined> {
  if (pendingFailure) return pendingFailure;
  const { getStorageProvider } = await import('lib/platform/storage-adapter');
  const stored: unknown = (await getStorageProvider().get([WALLET_STORAGE_FAILURE_KEY]))[WALLET_STORAGE_FAILURE_KEY];
  if (pendingFailure) return pendingFailure;
  if (stored !== undefined && stored !== null && (typeof stored !== 'string' || stored.length === 0)) {
    throw new WalletStorageUnavailableError();
  }
  return typeof stored === 'string' ? stored : undefined;
}

export async function markWalletStorageUnavailable(
  reason: WalletStorageFailureReason = 'unknown',
  sourceError?: unknown,
  details?: WalletStorageUnavailableDetails
): Promise<void> {
  if (typeof sourceError === 'object' && sourceError !== null) {
    if (reportedStorageErrors.has(sourceError)) return;
    reportedStorageErrors.add(sourceError);
  }
  const safeReason: WalletStorageFailureReason = isWalletStorageFailureReason(reason) ? reason : 'unknown';
  const failure = crypto.randomUUID();
  pendingFailure = failure;
  notifyWalletStorageChanged();
  void import('lib/telemetry/storage-recovery-diagnostics')
    .then(({ reportWalletStorageUnavailable }) =>
      details === undefined
        ? reportWalletStorageUnavailable(safeReason)
        : reportWalletStorageUnavailable(safeReason, details)
    )
    .catch(() => {});
  try {
    const { inStorageTurn, putToStorage } = await import('./front/storage');
    await inStorageTurn(WALLET_STORAGE_FAILURE_KEY, async () => {
      if (pendingFailure !== failure) return;
      await putToStorage(WALLET_STORAGE_FAILURE_KEY, failure);
      if (pendingFailure === failure) pendingFailure = undefined;
    });
  } catch {
    // Even when free space prevents this write, this realm must stop.
  }
}

export type ConditionalStorageFailureResult = 'marked' | 'existing' | 'unreadable' | 'aborted';

export async function markWalletStorageUnavailableIfUnset(
  reason: WalletStorageFailureReason,
  shouldProceed?: () => boolean
): Promise<ConditionalStorageFailureResult> {
  if (pendingFailure) return 'existing';
  if (shouldProceed && !shouldProceed()) return 'aborted';
  let inStorageTurn: typeof import('./front/storage').inStorageTurn;
  let putToStorage: typeof import('./front/storage').putToStorage;
  let getStorageProvider: typeof import('lib/platform/storage-adapter').getStorageProvider;
  try {
    [{ inStorageTurn, putToStorage }, { getStorageProvider }] = await Promise.all([
      import('./front/storage'),
      import('lib/platform/storage-adapter')
    ]);
  } catch {
    console.warn('Wallet storage health unreadable at stage: import');
    return 'unreadable';
  }
  let guardError: unknown;
  let hasGuardError = false;
  const checkProceed = (): boolean => {
    if (!shouldProceed) return true;
    try {
      return shouldProceed();
    } catch (error) {
      hasGuardError = true;
      guardError = error;
      throw error;
    }
  };
  try {
    return await inStorageTurn(WALLET_STORAGE_FAILURE_KEY, async () => {
      if (pendingFailure) return 'existing';
      if (!checkProceed()) return 'aborted';
      let stored: unknown;
      try {
        stored = (await getStorageProvider().get([WALLET_STORAGE_FAILURE_KEY]))[WALLET_STORAGE_FAILURE_KEY];
      } catch {
        console.warn('Wallet storage health unreadable at stage: read');
        return 'unreadable';
      }
      if (pendingFailure) return 'existing';
      if (typeof stored === 'string' && stored.length > 0) return 'existing';
      if (stored !== undefined && stored !== null) {
        console.warn(`Wallet storage health unreadable at stage: corrupt-marker (${typeof stored})`);
        return 'unreadable';
      }
      if (!checkProceed()) return 'aborted';
      const safeReason: WalletStorageFailureReason = isWalletStorageFailureReason(reason) ? reason : 'unknown';
      const failure = crypto.randomUUID();
      pendingFailure = failure;
      try {
        notifyWalletStorageChanged();
      } catch {
        // Listener failures must not misclassify an already-recorded failure as unreadable.
      }
      void import('lib/telemetry/storage-recovery-diagnostics')
        .then(({ reportWalletStorageUnavailable }) => reportWalletStorageUnavailable(safeReason))
        .catch(() => {});
      try {
        if (pendingFailure !== failure) return 'marked';
        await putToStorage(WALLET_STORAGE_FAILURE_KEY, failure);
        if (pendingFailure === failure) pendingFailure = undefined;
      } catch {
        // Even when free space prevents this write, this realm must stop.
      }
      return 'marked';
    });
  } catch {
    if (hasGuardError) throw guardError;
    console.warn('Wallet storage health unreadable at stage: turn');
    return 'unreadable';
  }
}

export class WalletStorageUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super('Wallet storage unavailable', options);
    this.name = 'WalletStorageUnavailableError';
  }
}

export async function assertWalletStorageAvailable(): Promise<void> {
  if (await getWalletStorageFailure()) throw new WalletStorageUnavailableError();
}

const reportedStorageErrors = new WeakSet<object>();

export function observeWalletStorageError(
  error: unknown,
  reason: WalletStorageFailureReason = 'unknown',
  details?: Omit<WalletStorageUnavailableDetails, 'kind'>
): boolean {
  const chain: object[] = [];
  let kind: WalletStorageFailureKind | undefined;
  let alreadyReported = false;
  for (let cause = error, depth = 0; typeof cause === 'object' && cause !== null && depth < 5; depth++) {
    if (chain.includes(cause)) break;
    chain.push(cause);
    if (reportedStorageErrors.has(cause)) {
      alreadyReported = true;
      break;
    }
    const {
      name,
      message,
      cause: next,
      inner
    } = cause as {
      name?: string;
      message?: string;
      cause?: unknown;
      inner?: unknown;
    };
    if (kind === undefined) {
      if (name === 'QuotaExceededError') {
        kind = 'quota';
      } else if (
        name === 'UnknownError' &&
        /backing[ -]store|I\/?O error|FILE_ERROR_NO_SPACE|database.*corrupt/i.test(message ?? '')
      ) {
        kind = 'io';
      }
    }
    cause = next ?? inner;
  }
  if (alreadyReported) {
    for (const link of chain) reportedStorageErrors.add(link);
    return true;
  }
  if (kind !== undefined) {
    for (const link of chain) reportedStorageErrors.add(link);
    void markWalletStorageUnavailable(reason, undefined, { ...details, kind });
    return true;
  }
  return false;
}

export async function clearVerifiedStorageFailure(expected: string, assertCurrent?: () => void): Promise<void> {
  const { inStorageTurn, putToStorage } = await import('./front/storage');
  const { getStorageProvider } = await import('lib/platform/storage-adapter');
  await inStorageTurn(WALLET_STORAGE_FAILURE_KEY, async () => {
    const stored: unknown = (await getStorageProvider().get([WALLET_STORAGE_FAILURE_KEY]))[WALLET_STORAGE_FAILURE_KEY];
    const storedMatches = stored === expected;
    const volatileMatches = (stored === undefined || stored === null) && pendingFailure === expected;
    if ((!storedMatches && !volatileMatches) || (pendingFailure && pendingFailure !== expected)) {
      throw new WalletStorageUnavailableError();
    }
    assertCurrent?.();
    await putToStorage(WALLET_STORAGE_FAILURE_KEY, null);
    if (pendingFailure && pendingFailure !== expected) throw new WalletStorageUnavailableError();
    pendingFailure = undefined;
  });
  notifyWalletStorageChanged();
}

/** chrome.storage mirror of the stall flag; the popup banner reads it, the service worker is its only writer. */
export const STORAGE_STALL_KEY = 'miden-storage-stall';

/** How long the probe database may take to open before storage counts as not answering. A healthy open takes milliseconds. */
export const STORAGE_PROBE_DEADLINE_MS = 5_000;

/** While stalled, calls fail fast and re-probe at most this often, reusing the one pending open, so a stall adds no work. */
export const STORAGE_RECHECK_INTERVAL_MS = 10_000;

const PROBE_DB_NAME = 'miden-storage-probe';

/**
 * The browser's IndexedDB backend does not answer (#2148). Not a node or network fault, so it must reach neither the
 * connectivity banner nor the sync circuit breaker, and restarting the offscreen document cannot cure it: the new
 * client opens the same stuck database.
 */
export class StorageStalledError extends Error {
  constructor() {
    super('Browser storage is not answering; the browser must be restarted');
    this.name = 'StorageStalledError';
  }
}

export function isStorageStalledError(err: unknown): err is StorageStalledError {
  return err instanceof StorageStalledError || (err as { name?: unknown } | null)?.name === 'StorageStalledError';
}

// One open at a time: while the backend is silent the request never settles, and a fresh one per recheck would leave
// an unbounded pile of pending requests. It closes its connection when a late open finally succeeds.
let pendingOpen: Promise<void> | null = null;

// Any answer proves the backend alive, including an error or a blocked open; only silence is a stall.
function openProbeDb(): Promise<void> {
  if (pendingOpen) return pendingOpen;
  const open = new Promise<void>(resolve => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(PROBE_DB_NAME, 1);
    } catch {
      resolve();
      return;
    }
    req.onsuccess = () => {
      req.result.close();
      resolve();
    };
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
  pendingOpen = open;
  void open.then(() => {
    if (pendingOpen === open) pendingOpen = null;
  });
  return open;
}

/** Opens a tiny dedicated database under a short deadline, separate from every sync and network timeout. */
export async function probeStorage(deadlineMs: number = STORAGE_PROBE_DEADLINE_MS): Promise<'ok' | 'stalled'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<'stalled'>(resolve => {
    timer = setTimeout(() => resolve('stalled'), deadlineMs);
  });
  try {
    return await Promise.race([openProbeDb().then(() => 'ok' as const), stalled]);
  } finally {
    clearTimeout(timer);
  }
}

let stalled = false;
let mirrored: boolean | null = null;
let mirrorWriting = false;
let lastProbeAtMs: number | null = null;
let probing: Promise<boolean> | null = null;
let startupProbe: Promise<boolean> | null = null;

export function isStorageStalled(): boolean {
  return stalled;
}

// `mirrored` records only a write that landed, so a failed one (a clear of a persisted true above all) is retried by
// the next call instead of leaving the banner up after recovery.
function syncMirror(): void {
  if (mirrorWriting || mirrored === stalled) return;
  const next = stalled;
  mirrorWriting = true;
  let write: Promise<unknown>;
  try {
    write = import('lib/miden/front/storage').then(({ putToStorage }) => putToStorage(STORAGE_STALL_KEY, next));
  } catch (err) {
    write = Promise.reject(err);
  }
  write
    .then(() => {
      mirrored = next;
    })
    .catch(err => console.warn('[storage-health] mirror failed:', err))
    .finally(() => {
      mirrorWriting = false;
      // Only a flag that moved during the write; a failed write waits for the next call.
      if (next !== stalled) syncMirror();
    });
}

function setStalled(next: boolean): void {
  stalled = next;
  syncMirror();
}

/**
 * Starts the probe at service worker start, before anything touches Dexie, so a stall at wake still writes the mirror.
 * Every gate waits for it, and it replaces a flag a previous worker left behind.
 */
export function beginStartupProbe(): void {
  startupProbe ??= checkStorage();
}

/** Probes now (one probe at a time), updates the flag and resolves true while storage is stalled. */
export function checkStorage(): Promise<boolean> {
  if (probing) return probing;
  probing = probeStorage()
    .then(result => {
      lastProbeAtMs = monotonicNowMs();
      setStalled(result === 'stalled');
      return stalled;
    })
    .finally(() => {
      probing = null;
    });
  return probing;
}

/**
 * Gate for work that needs storage. Free while healthy; while stalled it answers from the flag and re-probes at most
 * once per {@link STORAGE_RECHECK_INTERVAL_MS}, which is also how a recovered browser clears the flag.
 */
export async function isStorageStalledNow(): Promise<boolean> {
  if (startupProbe) await startupProbe;
  if (!stalled) {
    if (mirrored !== null) syncMirror();
    return false;
  }
  if (lastProbeAtMs !== null && monotonicNowMs() - lastProbeAtMs < STORAGE_RECHECK_INTERVAL_MS) return true;
  return checkStorage();
}

/** Test-only: restore the module to its initial state. */
export function resetStorageHealthForTests(): void {
  pendingFailure = undefined;
  stalled = false;
  mirrored = null;
  mirrorWriting = false;
  lastProbeAtMs = null;
  probing = null;
  startupProbe = null;
  pendingOpen = null;
}
