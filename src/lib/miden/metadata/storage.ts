import PQueue from 'p-queue';

import { DEFAULT_STORAGE_DEADLINE_MS, withStorageDeadline } from 'lib/miden/storage-deadline';

import { AssetMetadata } from './types';

export const TOKENS_BASE_METADATA_STORAGE_KEY = 'tokens_base_metadata';
export const TOKENS_METADATA_SCHEMA_STORAGE_KEY = 'tokens_base_metadata_schema';

/**
 * The shape version of the records under `tokens_base_metadata`.
 * Version 2 reads the name and the description from the faucet.
 * Older records copy the symbol into the name.
 */
export const TOKENS_METADATA_SCHEMA_VERSION = 2;

const tokensBaseMetadataWriteQueue = new PQueue({ concurrency: 1 });

/** The most time one job holds the write queue. Without it, one lost storage reply stops each later job (#2518). */
export const METADATA_QUEUE_JOB_TIMEOUT_MS = DEFAULT_STORAGE_DEADLINE_MS;

const ALWAYS_TRUE = () => true;

// The check runs one time in each realm. A failed or aborted check clears this value, so the next call tries again.
let schemaCheck: Promise<void> | null = null;
let schemaCheckGuards: Set<() => boolean> | null = null;

const anyGuardAllows = (guards: Set<() => boolean>): boolean => {
  for (const guard of guards) {
    if (guard()) return true;
  }
  return false;
};

export async function updateTokensBaseMetadata(
  toSet: Record<string, AssetMetadata>,
  readMetadata: () => Promise<Record<string, AssetMetadata> | null>,
  writeMetadata: (metadata: Record<string, AssetMetadata>) => Promise<void>,
  shouldProceed?: () => boolean
): Promise<void> {
  await tokensBaseMetadataWriteQueue.add(() =>
    withStorageDeadline(
      async isLive => {
        if (shouldProceed && !shouldProceed()) return;
        const cached = (await readMetadata()) ?? {};
        // After the time limit, a later job can have written. This job's copy of the cache is then old.
        if (!isLive() || (shouldProceed && !shouldProceed())) return;
        await writeMetadata({ ...cached, ...toSet });
      },
      'token-metadata-write',
      METADATA_QUEUE_JOB_TIMEOUT_MS
    )
  );
}

/**
 * Clears the token metadata cache when its records are older than the current shape.
 * Run it before a read of the cache. The cache fills again on demand.
 *
 * The check runs in the write queue, so a merge of the old cache cannot start before the clear.
 * After the first success in a realm, a call costs nothing.
 */
export function ensureTokensMetadataSchema(
  read: (key: string) => Promise<number | null>,
  write: (key: string, value: Record<string, AssetMetadata> | number) => Promise<void>,
  shouldProceed?: () => boolean
): Promise<void> {
  const guard = shouldProceed ?? ALWAYS_TRUE;
  if (schemaCheck) {
    schemaCheckGuards?.add(guard);
    return schemaCheck;
  }
  const guards = new Set<() => boolean>([guard]);
  schemaCheckGuards = guards;
  let aborted = false;
  let run: Promise<void> | undefined;
  const abortCheck = (): false => {
    aborted = true;
    if (schemaCheckGuards === guards) {
      schemaCheckGuards = null;
      schemaCheck = null;
    }
    return false;
  };
  run = tokensBaseMetadataWriteQueue
    .add(() =>
      withStorageDeadline(
        async isLive => {
          if (!anyGuardAllows(guards)) return abortCheck();
          const version = await read(TOKENS_METADATA_SCHEMA_STORAGE_KEY);
          // Storage is not typed, so the check also refuses a value that is not a number.
          if (typeof version === 'number' && version >= TOKENS_METADATA_SCHEMA_VERSION) return true;
          // After the time limit, a later check can have cleared the cache and a job can have filled it again.
          if (!isLive() || !anyGuardAllows(guards)) return abortCheck();
          await write(TOKENS_BASE_METADATA_STORAGE_KEY, {});
          if (!isLive() || !anyGuardAllows(guards)) return abortCheck();
          // The old `detailed_asset_metadata_*` keys stay. The storage API cannot list keys, and nothing reads them.
          await write(TOKENS_METADATA_SCHEMA_STORAGE_KEY, TOKENS_METADATA_SCHEMA_VERSION);
          return true;
        },
        'token-metadata-schema-check',
        METADATA_QUEUE_JOB_TIMEOUT_MS
      )
    )
    .then(completed => {
      if (schemaCheckGuards === guards) schemaCheckGuards = null;
      if (!completed && run !== undefined && schemaCheck === run) schemaCheck = null;
    })
    .catch(error => {
      if (schemaCheckGuards === guards) schemaCheckGuards = null;
      if (run !== undefined && schemaCheck === run) schemaCheck = null;
      throw error;
    });
  if (!aborted) schemaCheck = run;
  return run;
}
