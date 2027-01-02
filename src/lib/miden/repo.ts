import Dexie, {
  DBCore,
  DBCoreCursor,
  DBCoreMutateResponse,
  DBCoreTable,
  type DBCoreTransaction,
  type IndexableType,
  Middleware,
  Transaction,
  type Table as TransactionTable
} from 'dexie';

import type { IClaimPacketRecord } from 'lib/miden/claim-links/types';
import { b64ToU8, u8ToB64 } from 'lib/shared/helpers';
import {
  annotateCrash,
  snapshotCrashDiagnostics,
  StorageCrashDiagnostics,
  StorageOperation,
  StorageOwner
} from 'lib/telemetry/crash-diagnostics';

import {
  advanceCursorToTarget,
  compareIdbKeys,
  historyRowFromCursor,
  RANGE_ANY,
  RANGE_BOUND,
  yieldToEventLoop
} from './db/index-query';
import { rewardsNeutralRows } from './db/rewards-neutral-writes';
import {
  canSupplyRecipientEvidence,
  IPerpsTransfer,
  IPredictionsTransfer,
  IShieldBurner,
  IShieldRelayJob,
  ITransaction,
  ITransactionStatus,
  type ITransactionType,
  storedSendRecipientAddress
} from './db/types';
import { PersistedSpendingLimit } from './spending-limits/types';
import { observeWalletStorageError, WalletStorageUnavailableError } from './storage-health';
import { PROOF_FRESHNESS_UNKNOWN_ERROR, STALE_PROOF_ERROR } from './transaction/constants';
import { RETRY_WINDOW_SECONDS, VERIFY_DELAYS_SECONDS } from './transaction/note-delivery-window';
import type { orderFromSavedRequest } from './transaction/pinned-replay-check';
import type { RowJudgement } from './transaction/reconcile-judge';
import { evidenceKey } from './transaction/verdict-rules';
import { type IRewardsReceipt, REWARDS_ALL_KV_KEYS } from '../rewards/types';

export enum Table {
  Transactions = 'transactions',
  SpendingLimits = 'spendingLimits',
  PortfolioObservations = 'portfolioObservations',
  PositionEvents = 'positionEvents',
  RecipientHistory = 'recipientHistory',
  PerpsTransfers = 'perpsTransfers',
  PredictionsTransfers = 'predictionsTransfers',
  ClaimPackets = 'claimPackets',
  RewardsReceipts = 'rewardsReceipts',
  RewardsTransactionRevision = 'rewardsTransactionRevision',
  RewardsPerpsTransferRevision = 'rewardsPerpsTransferRevision',
  RewardsPredictionTransferRevision = 'rewardsPredictionTransferRevision',
  Recovery = 'recovery',
  ShieldBurners = 'shieldBurners',
  ShieldRelayJobs = 'shieldRelayJobs'
}

type RewardsEvidenceSource = Table.Transactions | Table.PerpsTransfers | Table.PredictionsTransfers;
const rewardsNeutralRequests = new WeakSet<object>();

interface RewardsEvidenceRevision {
  revision: number;
}

const rewardsEvidenceStores = {
  [Table.Transactions]: Table.RewardsTransactionRevision,
  [Table.PerpsTransfers]: Table.RewardsPerpsTransferRevision,
  [Table.PredictionsTransfers]: Table.RewardsPredictionTransferRevision
};

function isRewardsEvidenceSource(name: string): name is RewardsEvidenceSource {
  return Object.prototype.hasOwnProperty.call(rewardsEvidenceStores, name);
}

/**
 * The 1.7 store definitions - the last schema before the spending-limits primary-key change.
 * Exported so the migration-proving tests in repo.test.ts seed a database in this
 * EXACT shape rather than a hand-typed duplicate that could silently drift from what
 * `defineSchema` below actually declares.
 *
 * `completedAt` and `initiatedAt` are the ordered cursors for a bounded history page.
 * A nonzero `completedAt` is read from that index; a missing or zero one falls back to
 * `initiatedAt`, and the two streams merge by `(completedAt || initiatedAt, id)`.
 */
export const TRANSACTIONS_V17_STORE = indexes(
  'id',
  'accountId',
  'transactionId',
  'initiatedAt',
  'completedAt',
  'noteId',
  '*noteIds',
  'noteDelivery',
  'extraInputs.destinationAddress',
  'extraInputs.swapOrderTxId',
  'spendingLimitAuthorizationId'
);
export const SPENDING_LIMITS_V17_STORE = indexes('[accountId+faucetId]', 'accountId', 'faucetId', 'revision');

/** The current `transactions` shape (2): the 1.7 indexes plus `type`. */
export const TRANSACTIONS_V2_STORE = indexes(TRANSACTIONS_V17_STORE, 'type');

export const TRANSACTIONS_V3_2_STORE = indexes(
  TRANSACTIONS_V2_STORE,
  '[badgeNetwork+status+type]',
  '[badgeNetwork+status+type+badgeEvidenceRevision]',
  '[recoveredBadgeNetwork+status+type+badgeEvidenceRevision]'
);

export const TRANSACTIONS_V3_4_STORE = indexes(
  TRANSACTIONS_V3_2_STORE,
  'status',
  '[status+type]',
  '[status+completedAt]',
  '*heldNoteIds'
);

export const PORTFOLIO_OBSERVATIONS_V3_3_STORE =
  '[accountId+network+rpcUrl+currency+bucket],[accountId+network+rpcUrl+currency+capturedAt]';

/** Appended in completion order (`seq`); one row per transaction and faucet (`key`). */
export const POSITION_EVENTS_V3_5_STORE = '++seq,&key,txId,[accountId+network+faucetId+seq]';
export const POSITION_EVENTS_V3_6_STORE = `${POSITION_EVENTS_V3_5_STORE},[accountId+network+eventAt]`;
export const PERPS_TRANSFERS_V3_8_STORE = 'id,accountId,[accountId+burnerIndex],status,createdAt';
export const PREDICTIONS_TRANSFERS_V3_9_STORE = 'id,accountId,[accountId+burnerIndex],status,createdAt';
export const CLAIM_PACKETS_V4_STORE = 'packId,role,senderAccountId,createdAt,reclaimHeight';
export const REWARDS_RECEIPTS_V4_STORE =
  'id,seasonId,accountId,vertical,settledAt,[seasonId+vertical],[seasonId+utcDay]';
export const SHIELD_BURNERS_V5_3_STORE =
  '[accountPublicKey+origin],origin,accountPublicKey,[accountPublicKey+siteIndex],address,retiredAt,lastActiveAt';
export const SHIELD_RELAY_JOBS_V5_3_STORE =
  'jobId,chainId,burnerAddress,*sentHashes,finalTxHash,batchId,status,updatedAt';

/** The current `spendingLimits` shape (1.9), exported for the same reason as the 1.7 constants above. */
export const SPENDING_LIMITS_V19_STORE = indexes('accountId', 'revision');

// Types a badge is built from, beside the predicate below. The repo test locks this list to the badge module's union.
export const BADGE_EVIDENCE_ROW_TYPES: readonly ITransactionType[] = [
  'send',
  'swap',
  'consume',
  'bridged-receive',
  'bridged-send'
];

const BADGE_EVIDENCE_ROW_TYPE_SET: ReadonlySet<string> = new Set(BADGE_EVIDENCE_ROW_TYPES);

// The backfill reader's completed-mainnet check. A recovered receipt still counts when it was restored; an ordinary
// row does not. The recovered arm is mainnet on `recoveredBadgeNetwork`, the ordinary arm on `badgeNetwork`.
const suppliesBadgeEvidence = (row: {
  status?: unknown;
  type?: unknown;
  recovered?: unknown;
  recoveredBadgeNetwork?: unknown;
  badgeNetwork?: unknown;
  restoredFromBackup?: unknown;
}): boolean =>
  row.status === ITransactionStatus.Completed &&
  typeof row.type === 'string' &&
  BADGE_EVIDENCE_ROW_TYPE_SET.has(row.type) &&
  (row.recovered === true
    ? row.recoveredBadgeNetwork === 'mainnet'
    : row.badgeNetwork === 'mainnet' && row.restoredFromBackup !== true);

const recipientEvidenceIndex = 'recipientEvidence';
const recipientEvidencePendingIndex = 'recipientEvidencePending';
const recipientProjectionWrites = new WeakSet<DBCoreTransaction>();

const hasRecipientSource = (row: ITransaction): boolean =>
  typeof row.accountId === 'string' && canSupplyRecipientEvidence(row) && storedSendRecipientAddress(row) !== undefined;

const withPendingRecipientEvidence = (row: ITransaction): ITransaction => {
  const pending = hasRecipientSource(row);
  if (!pending && row.recipientEvidence === undefined && row.recipientEvidencePending === undefined) return row;
  const { recipientEvidence: _evidence, recipientEvidencePending: _pending, ...rest } = row;
  return pending ? { ...rest, recipientEvidencePending: 1 } : rest;
};

type BadgeChangeSpec = { [keyPath: string]: unknown };

const revisionFor = (revisions: Map<string, string>, key: unknown): string => {
  const id = String(key);
  const existing = revisions.get(id);
  if (existing !== undefined) return existing;
  const created = crypto.randomUUID();
  revisions.set(id, created);
  return created;
};

// Eligible values gain one new token. Anything else keeps a caller-supplied token and gains nothing when omitted.
const withEvidenceRevision = (row: ITransaction, revisions: Map<string, string>): ITransaction => {
  if (!suppliesBadgeEvidence(row)) return row;
  return { ...row, badgeEvidenceRevision: revisionFor(revisions, row.id) };
};

const withoutSharedDerivedChanges = (spec: BadgeChangeSpec): BadgeChangeSpec => {
  const entries = Object.entries(spec);
  const clean = entries.filter(
    ([key]) =>
      key !== 'badgeEvidenceRevision' &&
      key !== recipientEvidenceIndex &&
      !key.startsWith(`${recipientEvidenceIndex}.`) &&
      key !== recipientEvidencePendingIndex
  );
  return clean.length === entries.length ? spec : Object.fromEntries(clean);
};

const mergedBadgeRow = (stored: unknown, changes: BadgeChangeSpec) => {
  if (typeof stored !== 'object' || stored === null) return undefined;
  const read = (key: string): unknown =>
    Object.prototype.hasOwnProperty.call(changes, key) ? changes[key] : Reflect.get(stored, key);
  return {
    status: read('status'),
    type: read('type'),
    recovered: read('recovered'),
    recoveredBadgeNetwork: read('recoveredBadgeNetwork'),
    badgeNetwork: read('badgeNetwork'),
    restoredFromBackup: read('restoredFromBackup')
  };
};

const reviseTransactionPut = (
  coreTable: DBCoreTable,
  req: Extract<Parameters<DBCoreTable['mutate']>[0], { type: 'put' }>
): Promise<DBCoreMutateResponse> => {
  const write = (values: readonly ITransaction[], updates: typeof req.updates) => {
    const changeSpec = req.changeSpec && withoutSharedDerivedChanges(req.changeSpec);
    const request = {
      ...req,
      values: values.map(withPendingRecipientEvidence),
      ...(updates && { updates }),
      ...(changeSpec && { changeSpec })
    };
    // A rewritten request can contain changes from a hook, so it must invalidate Rewards.
    if (req.values.length > 0 && req.values.every(row => rewardsNeutralRows.has(row))) {
      req.values.forEach(row => rewardsNeutralRows.delete(row));
      rewardsNeutralRequests.add(request);
    }
    return coreTable.mutate(request);
  };
  const perKey = req.updates;
  if (!perKey) {
    const revisions = new Map<string, string>();
    return write(
      req.values.map((row: ITransaction) => withEvidenceRevision(row, revisions)),
      undefined
    );
  }
  // The stored row is read on this mutate's transaction. A shared changeSpec is not this path: modify already
  // merged it into `values`, and reading again would add a second getMany beside the one modify counts.
  return coreTable.getMany({ trans: req.trans, keys: perKey.keys }).then(stored => {
    const revisions = new Map<string, string>();
    const eligibleIds = new Set<string>();
    const judgedIds = new Set<string>();
    // Dexie omits missing rows from values but keeps their entries in changeSpecs.
    let valueIndex = 0;
    const changeSpecs = perKey.changeSpecs.map((changes, index) => {
      const key = perKey.keys[index];
      const merged = mergedBadgeRow(stored[index], changes);
      if (merged === undefined) return changes;
      const updatedRow: ITransaction | undefined = req.values[valueIndex++];
      const id = String(key);
      judgedIds.add(id);
      const pending: BadgeChangeSpec = {
        ...withoutSharedDerivedChanges(changes),
        recipientEvidence: undefined,
        recipientEvidencePending: updatedRow && hasRecipientSource(updatedRow) ? 1 : undefined
      };
      if (!suppliesBadgeEvidence(merged)) return pending;
      eligibleIds.add(id);
      return { ...pending, badgeEvidenceRevision: revisionFor(revisions, key) };
    });
    const values = req.values.map((row: ITransaction) => {
      const id = String(row.id);
      if (!judgedIds.has(id)) return withEvidenceRevision(row, revisions);
      if (!eligibleIds.has(id)) return row;
      return { ...row, badgeEvidenceRevision: revisionFor(revisions, row.id) };
    });
    return write(values, { ...perKey, changeSpecs });
  });
};

/**
 * Declares every version this app has ever shipped, against whichever Dexie instance it is
 * handed. Applied once below to build the real, shared `db` - and again by `createSchemaFor`,
 * exported so a test can replay the EXACT same chain against an isolated database instead of a
 * parallel hand-authored one that could drift from what production actually runs and so stop
 * catching the defect it exists to catch.
 */
function defineSchema(target: Dexie): void {
  target
    .version(1)
    .stores({
      transactionRequests: indexes('id', 'accountId', 'initiatedAt', 'completedAt')
    })
    .upgrade(async (tx: Transaction) => {
      await tx.db.table<any, string>('transactionRequests').clear();
    });

  target
    .version(1.1)
    .stores({
      [Table.Transactions]: indexes('id', 'accountId', 'transactionId', 'initiatedAt', 'completedAt'),
      transactionRequests: null
    })
    .upgrade(async (tx: Transaction) => {
      await tx.db.table<any, string>('transactionRequests').clear();
      await tx.db.table<ITransaction, string>(Table.Transactions).clear();
    });

  target.version(1.2).stores({
    [Table.Transactions]: indexes('id', 'accountId', 'transactionId', 'initiatedAt', 'completedAt', 'noteId')
  });

  // v1.3 — `bridge` → `bridged-send`. Adds an index on the EVM destination so the
  // activity-detail claim flow can look a bridged send up by recipient, and
  // rewrites legacy `bridge` rows into the richer `BridgedSendTransaction` shape
  // (structured `extraInputs` with provider + claim status) so readers only ever
  // deal with one discriminator. All legacy rows were Agglayer Miden→EVM bridges.
  target
    .version(1.3)
    .stores({
      [Table.Transactions]: indexes(
        'id',
        'accountId',
        'transactionId',
        'initiatedAt',
        'completedAt',
        'noteId',
        'extraInputs.destinationAddress'
      )
    })
    .upgrade(async (tx: Transaction) => {
      await tx.db
        .table<any, string>(Table.Transactions)
        .toCollection()
        .modify(t => {
          // `false`, not a bare return - dexie re-puts an unchanged deep clone for anything else, so
          // a bare return here rewrote EVERY transaction row, `resultBytes` blobs included, inside
          // the versionchange transaction on the critical path of `db.open()`. Same rule as
          // `setTransactionStage` and `markCancelledInFlight` in transaction/helper.ts.
          if (t.type !== 'bridge') return false;
          const prev = t.extraInputs ?? {};
          t.type = 'bridged-send';
          t.extraInputs = {
            provider: 'agglayer',
            destinationAddress: prev.destinationAddress ?? '',
            destinationNetwork: prev.destinationNetwork ?? 0,
            sourceFaucetId: t.faucetId ?? '',
            // ITransactionStatus.Completed === 2. A completed Miden-side bridge may
            // still need an L1 claim; anything else never reached that point.
            claimStatus: t.status === 2 ? 'pending' : 'not-applicable'
          };
          return undefined;
        });
    });

  // v1.4 — batch consume. Multi-entry index on `noteIds` so the consume dedup can
  // find a note that's part of an in-flight batch row (whose scalar `noteId` only
  // holds the first note). Backfills `noteIds = [noteId]` on existing consume rows
  // so readers can rely on the array shape going forward.
  target
    .version(1.4)
    .stores({
      [Table.Transactions]: indexes(
        'id',
        'accountId',
        'transactionId',
        'initiatedAt',
        'completedAt',
        'noteId',
        '*noteIds',
        'extraInputs.destinationAddress'
      )
    })
    .upgrade(async (tx: Transaction) => {
      await tx.db
        .table<any, string>(Table.Transactions)
        .toCollection()
        .modify(t => {
          // `false` on the declining path, for the same reason as v1.3 above.
          if (t.type !== 'consume' || !t.noteId || Array.isArray(t.noteIds)) return false;
          t.noteIds = [t.noteId];
          return undefined;
        });
    });

  // v1.5 — private-note delivery sweep. Indexes `noteDelivery` so the sweep can ask
  // for the handful of rows that still owe or may owe a delivery instead of scanning
  // the whole history every cycle. No upgrade step: Dexie omits records whose index
  // key is `undefined`, and `undefined` is exactly the "no relay applies" case (public
  // sends, non-relaying types, and every row written before the field existed), so an
  // un-backfilled table already yields the correct — empty — result.
  target.version(1.5).stores({
    [Table.Transactions]: indexes(
      'id',
      'accountId',
      'transactionId',
      'initiatedAt',
      'completedAt',
      'noteId',
      '*noteIds',
      'noteDelivery',
      'extraInputs.destinationAddress'
    )
  });

  // v1.6 - linked swap settlement reads. The history detail live query observes
  // only rows for its order instead of rerunning after every transaction write.
  target.version(1.6).stores({
    [Table.Transactions]: indexes(
      'id',
      'accountId',
      'transactionId',
      'initiatedAt',
      'completedAt',
      'noteId',
      '*noteIds',
      'noteDelivery',
      'extraInputs.destinationAddress',
      'extraInputs.swapOrderTxId'
    )
  });

  target.version(1.7).stores({
    [Table.Transactions]: TRANSACTIONS_V17_STORE,
    [Table.SpendingLimits]: SPENDING_LIMITS_V17_STORE
  });

  // v1.8/v1.9 - one USD cap per account replaces the per-asset caps, keyed by account alone instead
  // of `[accountId+faucetId]`. Split across two versions because Dexie has no in-place primary-key
  // change: declaring the new key directly against the existing table throws `UpgradeError: Not yet
  // support for changing primary key`, even when the table is empty (verified in repo.test.ts against
  // a real 1.7 database, replaying this exact function - not a duplicate that could drift from it).
  // Dropping the store in one version and recreating it with the new key in the next is the
  // supported shape. A native-unit cap cannot be restated in dollars for an asset nobody prices
  // anyway, and the feature is days old, so there is nothing to carry across - the records are
  // dropped and the screen asks for one number instead.
  target.version(1.8).stores({
    [Table.SpendingLimits]: null
  });

  target.version(1.9).stores({
    [Table.SpendingLimits]: SPENDING_LIMITS_V19_STORE
  });

  // v2 - type-scoped reads. The app-root bridge watcher asks for the `bridged-receive` and
  // `bridged-send` rows every eight seconds, and without an index each ask walked the whole
  // history. No upgrade step: IndexedDB builds a new index over the rows already stored.
  // `spendingLimits` is named again at its 1.9 shape so this version does not drop that table.
  // Bounded history pages keep walking the existing `completedAt` and `initiatedAt` indexes on
  // this store. The `type` index does not replace them.
  target.version(2).stores({
    [Table.Transactions]: TRANSACTIONS_V2_STORE,
    [Table.SpendingLimits]: SPENDING_LIMITS_V19_STORE
  });

  // v3 - the private-note delivery sweep is the only retry once the SDK stopped re-sending a failed
  // note (0.17.2). A row that spent the old four-attempt budget within the new 72-hour retry window
  // (`RETRY_WINDOW_SECONDS` in the sweep, a literal here because the sweep imports this module) gets
  // the new schedule once: `relayAttempts` back to 1 and `nextRelayAt` cleared, so the sweep arms it
  // from its send. A `relayed` row needs nothing (it is due its verification pushes as it is), nor
  // does one with attempts left, and a restored row is never pushed. Stores unchanged.
  target
    .version(3)
    .stores({
      [Table.Transactions]: TRANSACTIONS_V2_STORE,
      [Table.SpendingLimits]: SPENDING_LIMITS_V19_STORE
    })
    .upgrade(async (tx: Transaction) => {
      const now = Math.floor(Date.now() / 1000);
      await tx.db
        .table<ITransaction, string>(Table.Transactions)
        .where('noteDelivery')
        .anyOf('pending', 'undelivered')
        .modify(t => {
          const sentAt = t.completedAt ?? t.initiatedAt ?? 0;
          // `false` on the declining path, for the same reason as v1.3 above.
          if (t.restoredFromBackup || (t.relayAttempts ?? 1) < 4 || now - sentAt >= 72 * 60 * 60) return false;
          t.relayAttempts = 1;
          delete t.nextRelayAt;
          return undefined;
        });
    });

  // v3.1 - only newly queued Mainnet rows can supply badge evidence. The compound index lets the badge
  // issuer read just the Completed rows of the types a badge is built from, without scanning old history
  // (and its large result blobs) for private achievements; no legacy backfill.
  target.version(3.1).stores({
    [Table.Transactions]: indexes(TRANSACTIONS_V2_STORE, '[badgeNetwork+status+type]'),
    [Table.SpendingLimits]: SPENDING_LIMITS_V19_STORE
  });

  // v3.2 - a local revision for rows the badge backfill can read. The v3.1 index selects completed mainnet
  // rows of those types; a restored ordinary row is in that index and is declined, so its result blob stays put.
  // Recovered rows have no network stamp on a database that predates this schema, and no index selects them.
  target
    .version(3.2)
    .stores({
      [Table.Transactions]: TRANSACTIONS_V3_2_STORE,
      [Table.SpendingLimits]: SPENDING_LIMITS_V19_STORE
    })
    .upgrade(async (tx: Transaction) => {
      await tx.db
        .table<ITransaction, string>(Table.Transactions)
        .where('[badgeNetwork+status+type]')
        .anyOf(BADGE_EVIDENCE_ROW_TYPES.map(type => ['mainnet', ITransactionStatus.Completed, type]))
        .modify(row => {
          // `false` on the declining path, for the same reason as v1.3 above.
          if (!suppliesBadgeEvidence(row)) return false;
          row.badgeEvidenceRevision = crypto.randomUUID();
          return undefined;
        });
    });

  target.version(3.3).stores({
    [Table.Transactions]: TRANSACTIONS_V3_2_STORE,
    [Table.SpendingLimits]: SPENDING_LIMITS_V19_STORE,
    [Table.PortfolioObservations]: PORTFOLIO_OBSERVATIONS_V3_3_STORE
  });

  // v3.4 - status, [status+type], [status+completedAt], and *heldNoteIds indexes so periodic
  // pending-note checks, queue/loop reads, and bounded history checks avoid full-store scans.
  // All existing stores are carried forward; IndexedDB builds the new indexes natively without
  // rewriting existing rows.
  target.version(3.4).stores({
    [Table.Transactions]: TRANSACTIONS_V3_4_STORE,
    [Table.SpendingLimits]: SPENDING_LIMITS_V19_STORE,
    [Table.PortfolioObservations]: PORTFOLIO_OBSERVATIONS_V3_3_STORE
  });

  // v3.5 - the cost of each token as it arrives, for position profit and loss (#2029). A new table, so no upgrade.
  target.version(3.5).stores({
    [Table.Transactions]: TRANSACTIONS_V3_4_STORE,
    [Table.SpendingLimits]: SPENDING_LIMITS_V19_STORE,
    [Table.PortfolioObservations]: PORTFOLIO_OBSERVATIONS_V3_3_STORE,
    [Table.PositionEvents]: POSITION_EVENTS_V3_5_STORE
  });

  // v3.6 - index the earliest recorded position event by account and network.
  target.version(3.6).stores({
    [Table.Transactions]: TRANSACTIONS_V3_4_STORE,
    [Table.SpendingLimits]: SPENDING_LIMITS_V19_STORE,
    [Table.PortfolioObservations]: PORTFOLIO_OBSERVATIONS_V3_3_STORE,
    [Table.PositionEvents]: POSITION_EVENTS_V3_6_STORE
  });

  target.version(3.7).stores({
    [Table.Transactions]: indexes(TRANSACTIONS_V3_4_STORE, recipientEvidenceIndex, recipientEvidencePendingIndex),
    [Table.RecipientHistory]: 'id'
  });

  // v3.8 - add crash-safe perpsTransfers table for NEAR Intents 1Click and Circle USDCx/CCTP funding legs.
  target.version(3.8).stores({
    [Table.PerpsTransfers]: PERPS_TRANSFERS_V3_8_STORE
  });

  // v3.9 - add crash-safe predictionsTransfers table (omitted from exports, neutralized on import).
  target.version(3.9).stores({
    [Table.PredictionsTransfers]: PREDICTIONS_TRANSFERS_V3_9_STORE
  });

  // The two v4 variants created different tables. Dexie reapplies v4 during the upgrade,
  // so declare both there to keep the existing table and create the missing one.
  target.version(4).stores({
    [Table.ClaimPackets]: CLAIM_PACKETS_V4_STORE,
    [Table.RewardsReceipts]: REWARDS_RECEIPTS_V4_STORE
  });
  target.version(4.1).stores({
    [Table.RewardsTransactionRevision]: '++revision',
    [Table.RewardsPerpsTransferRevision]: '++revision',
    [Table.RewardsPredictionTransferRevision]: '++revision'
  });
  target.version(5).stores({});
  // Reapply the revision stores to databases already on main version 5.
  target.version(5.1).stores({});
  target.version(5.2).stores({ [Table.Recovery]: 'id' });
  // v5.3 - local-only Burner Shield per-origin registry and relay job/hash tracker (never exported in backups).
  target.version(5.3).stores({
    [Table.ShieldBurners]: SHIELD_BURNERS_V5_3_STORE,
    [Table.ShieldRelayJobs]: SHIELD_RELAY_JOBS_V5_3_STORE
  });

  // Every new transaction row is inserted with add or bulkAdd, so the placeable-`initiatedAt` check
  // (#1007) sits on `add` alone. It is a middleware, not a `creating` hook, because any hook routes
  // every put, so every `.modify()` and `.update()`, through a read of the rows it replaces.
  target.use({
    stack: 'dbcore',
    name: 'TransactionInitiatedAtCheck',
    create: down => ({
      ...down,
      table: name => {
        const table = down.table(name);
        if (name !== Table.Transactions) return table;
        return {
          ...table,
          mutate: req => {
            if (req.type === 'put' && recipientProjectionWrites.has(req.trans)) return table.mutate(req);
            if (req.type === 'add') {
              const rows: readonly ITransaction[] = req.values;
              const unplaceable = rows.find(row => !isPlaceableInitiatedAt(row.initiatedAt));
              if (unplaceable !== undefined) {
                throw new Error(`transaction ${unplaceable.id} has an unplaceable initiatedAt`);
              }
              const revisions = new Map<string, string>();
              return table.mutate({
                ...req,
                values: rows.map(row => withPendingRecipientEvidence(withEvidenceRevision(row, revisions)))
              });
            }
            if (req.type === 'put') return reviseTransactionPut(table, req);
            return table.mutate(req);
          }
        };
      }
    })
  });
}

// The one construction path, so the production db and `createSchemaFor`'s replay cannot differ.
// `modifyChunkSize` caps how many records dexie's `modify` materialises at once (`getMany` +
// `deepClone` per chunk). It defaults to 200, which is also the reaper's batch size, so one trim
// held ~200 x ~237 KB of result blobs resident inside a single write transaction. Capping the
// chunk bounds that without changing how many rows a pass selects - the reaper's drain rate is
// governed by its own batch size, and tuning one constant from two directions is how these two
// concerns collide. It applies to every `modify` on this database, including the schema upgrades
// above, which walk the whole table.
function buildTridentDb(name: string): Dexie {
  const target = new Dexie(name, { modifyChunkSize: 25, chromeTransactionDurability: 'strict' });
  defineSchema(target);
  installRewardsEvidenceRevisions(target);
  installWalletStorageDiagnostics(target);
  return target;
}

function installRewardsEvidenceRevisions(target: Dexie): void {
  const writes = new WeakMap<DBCoreTransaction, Map<RewardsEvidenceSource, Promise<void>>>();
  target.use({
    stack: 'dbcore',
    name: 'RewardsEvidenceRevisions',
    // Run below Dexie's level 2 hooks so a rejected hook never schedules a revision write.
    level: 1,
    create: down => ({
      ...down,
      transaction(stores, mode, options) {
        const revisions = stores.filter(isRewardsEvidenceSource).map(source => rewardsEvidenceStores[source]);
        if (mode !== 'readwrite' || revisions.length === 0) {
          return down.transaction(stores, mode, options);
        }
        const trans = down.transaction([...new Set([...stores, ...revisions])], mode, options);
        writes.set(trans, new Map());
        return trans;
      },
      table(name) {
        const table = down.table(name);
        if (!isRewardsEvidenceSource(name)) return table;
        return {
          ...table,
          mutate(req) {
            // Upgrade transactions start before this schema exists and cannot have a live Rewards reader.
            const revisions = writes.get(req.trans);
            if (!revisions || recipientProjectionWrites.has(req.trans) || rewardsNeutralRequests.has(req)) {
              return table.mutate(req);
            }
            let revision = revisions.get(name);
            if (!revision) {
              const sidecar = down.table(rewardsEvidenceStores[name]);
              // Clearing the row leaves IndexedDB's key generator intact across views.
              revision = sidecar
                .mutate({
                  type: 'deleteRange',
                  trans: req.trans,
                  range: { type: RANGE_ANY, lower: undefined, upper: undefined }
                })
                .then(result => {
                  if (result.numFailures > 0) throw result.failures[0];
                  return sidecar.mutate({ type: 'add', trans: req.trans, values: [{}] });
                })
                .then(result => {
                  if (result.numFailures > 0) throw result.failures[0];
                });
              revisions.set(name, revision);
            }
            return revision.then(() => table.mutate(req));
          }
        };
      }
    })
  });
}

function walletTableOwner(name: string): StorageOwner | undefined {
  if (name === Table.Transactions) return 'wallet_transactions';
  if (name === Table.SpendingLimits) return 'wallet_limits';
  return undefined;
}

function observeWalletStorage<T>(
  invoke: () => Promise<T>,
  owner: StorageOwner,
  operation: StorageOperation
): Promise<T> {
  try {
    // Keep the invoked promise's chain and Dexie's active transaction zone.
    return invoke().then(undefined, (error: unknown) => {
      observeWalletStorageError(error, 'dexie_storage_error', {
        site: 'dexie_middleware',
        storageOwner: owner,
        storageOperation: operation
      });
      annotateCrash(error, { storageOwner: owner, storageOperation: operation });
      throw error;
    });
  } catch (error) {
    observeWalletStorageError(error, 'dexie_storage_error', {
      site: 'dexie_middleware',
      storageOwner: owner,
      storageOperation: operation
    });
    annotateCrash(error, { storageOwner: owner, storageOperation: operation });
    throw error;
  }
}

function observeWalletCursor(cursor: DBCoreCursor, owner: StorageOwner): DBCoreCursor {
  const start = cursor.start;
  const observedStart: DBCoreCursor['start'] = function (this: DBCoreCursor, ...args) {
    return observeWalletStorage(() => start.apply(this, args), owner, 'cursor_iteration');
  };
  // Dexie replaces start on exhaustion; next must keep using that replacement.
  cursor.start = observedStart;
  return cursor;
}

function installWalletStorageDiagnostics(target: Dexie): void {
  const middleware: Middleware<DBCore> = {
    stack: 'dbcore',
    name: 'WalletStorageDiagnostics',
    level: 11,
    create: down => {
      const transaction: DBCore['transaction'] = (...args) => {
        const [stores] = args;
        const store = stores.length === 1 ? stores[0] : undefined;
        const owner = store === undefined ? 'wallet_database' : (walletTableOwner(store) ?? 'wallet_database');
        const site = store === Table.Recovery ? 'dexie_generation' : 'dexie_middleware';
        try {
          const tx = down.transaction(...args);
          if (typeof (tx as IDBTransaction).addEventListener === 'function') {
            (tx as IDBTransaction).addEventListener('abort', () =>
              observeWalletStorageError((tx as IDBTransaction).error, 'dexie_storage_error', {
                site,
                storageOwner: owner,
                storageOperation: 'transaction'
              })
            );
          }
          return tx;
        } catch (error) {
          observeWalletStorageError(error, 'dexie_storage_error', {
            site,
            storageOwner: owner,
            storageOperation: 'transaction'
          });
          annotateCrash(error, { storageOwner: owner, storageOperation: 'transaction' });
          throw error;
        }
      };
      return {
        ...down,
        transaction,
        table: name => {
          const table = down.table(name);
          const owner = walletTableOwner(name);
          if (owner === undefined) return table;
          const get: DBCoreTable['get'] = (...args) => observeWalletStorage(() => table.get(...args), owner, 'get');
          const getMany: DBCoreTable['getMany'] = (...args) =>
            observeWalletStorage(() => table.getMany(...args), owner, 'get');
          const query: DBCoreTable['query'] = (...args) =>
            observeWalletStorage(() => table.query(...args), owner, 'query');
          const count: DBCoreTable['count'] = (...args) =>
            observeWalletStorage(() => table.count(...args), owner, 'count');
          const openCursor: DBCoreTable['openCursor'] = (...args) =>
            observeWalletStorage(() => table.openCursor(...args), owner, 'cursor_open').then(cursor =>
              cursor === null ? null : observeWalletCursor(cursor, owner)
            );
          const mutate: DBCoreTable['mutate'] = (...args) =>
            observeWalletStorage(() => table.mutate(...args), owner, 'mutate').then(
              (response: DBCoreMutateResponse) => {
                // DBCore resolves partial failures; Dexie builds the public aggregate later.
                let observed = false;
                for (const failure of Object.values(response.failures)) {
                  if (
                    !observed &&
                    observeWalletStorageError(failure, 'dexie_storage_error', {
                      site: 'dexie_middleware',
                      storageOwner: owner,
                      storageOperation: 'mutate'
                    })
                  ) {
                    observed = true;
                  }
                  annotateCrash(failure, { storageOwner: owner, storageOperation: 'mutate' });
                }
                return response;
              }
            );
          return { ...table, get, getMany, query, count, openCursor, mutate };
        }
      };
    }
  };
  target.use(middleware);

  const open = target.open;
  const rejectOpen = (error: unknown): never => {
    // A failed upgrade can already identify a table through Dexie's error links.
    const existing: StorageCrashDiagnostics = snapshotCrashDiagnostics(error);
    const hasExistingPair = existing.storageOwner !== undefined && existing.storageOperation !== undefined;
    observeWalletStorageError(error, 'dexie_storage_error', {
      site: 'dexie_open',
      storageOwner: hasExistingPair ? existing.storageOwner : 'wallet_database',
      storageOperation: hasExistingPair ? existing.storageOperation : 'open'
    });
    if (!hasExistingPair) {
      annotateCrash(error, { storageOwner: 'wallet_database', storageOperation: 'open' });
    }
    throw error;
  };
  const observedOpen: Dexie['open'] = function (this: Dexie, ...args) {
    try {
      return open.apply(this, args).then(undefined, rejectOpen);
    } catch (error) {
      return rejectOpen(error);
    }
  };
  target.open = observedOpen;
}

export const db = buildTridentDb('TridentMain');

const recovery = db.table<{ id: string; generation: string }, string>(Table.Recovery);

export async function readWalletStoreGeneration(): Promise<string | undefined> {
  try {
    return (await recovery.get('wallet'))?.generation;
  } catch (error) {
    observeWalletStorageError(error, 'dexie_storage_error', { site: 'dexie_generation' });
    throw error;
  }
}

export async function writeWalletStoreGeneration(generation: string): Promise<void> {
  try {
    await db.transaction('rw', recovery, async () => {
      const active = (await recovery.get('wallet'))?.generation;
      if (active && active !== generation) throw new Error('Wallet storage generation changed');
      if (!active) await recovery.add({ id: 'wallet', generation });
    });
  } catch (error) {
    observeWalletStorageError(error, 'dexie_storage_error', {
      site: 'dexie_generation',
      storageOwner: 'wallet_database',
      storageOperation: 'transaction'
    });
    throw error;
  }
}

export const transactions = db.table<ITransaction, string>(Table.Transactions);

export interface RewardsEvidenceSnapshot<T> {
  database: IDBDatabase;
  revision?: number;
  value: T;
}

export function readRewardsEvidence<T>(
  source: RewardsEvidenceSource,
  previous: RewardsEvidenceSnapshot<T> | undefined,
  read: () => Promise<T>
): Promise<RewardsEvidenceSnapshot<T>> {
  const revisions = db.table<RewardsEvidenceRevision, number>(rewardsEvidenceStores[source]);
  return db.transaction('r', [db.table(source), revisions], async tx => {
    // A deleted database starts a new key generator when a wallet view reopens it.
    const database = tx.idbtrans.db;
    const revision = (await revisions.toCollection().last())?.revision;
    if (previous?.database === database && previous.revision === revision) return previous;
    return { database, revision, value: await read() };
  });
}

const RECIPIENT_HISTORY_VERSION = 2;

interface RecipientHistoryProgress {
  id: 'history';
  lastId?: IndexableType;
  complete: boolean;
  version?: number;
}

const isRecipientHistoryCurrent = (progress: RecipientHistoryProgress | undefined): boolean =>
  progress?.complete === true && progress.version === RECIPIENT_HISTORY_VERSION;

const recipientHistory = db.table<RecipientHistoryProgress, string>(Table.RecipientHistory);
const recipientTransactions = db.table<ITransaction, IndexableType>(Table.Transactions);
const recipientHistoryBatchSize = 16;
const finishedRecipientHistory = {
  id: 'history',
  complete: true,
  version: RECIPIENT_HISTORY_VERSION
} satisfies RecipientHistoryProgress;
let recipientHistoryPreparation: Promise<void> | undefined;

export function prepareRecipientHistory(): Promise<void> {
  if (recipientHistoryPreparation) return recipientHistoryPreparation;
  recipientHistoryPreparation = Dexie.ignoreTransaction(async () => {
    await yieldToEventLoop();
    const { ensureSdkWasmReady } = await import('lib/miden-chain/constants');
    const { canonicalWalletAccountId } = await import('./sdk/helpers');
    const { recipientEvidenceInput, recipientKey } = await import('./transaction/recipient');
    await ensureSdkWasmReady();

    while (true) {
      const { isCurrent, progress, keys, rows } = await db.transaction(
        'r',
        [recipientTransactions, recipientHistory],
        async () => {
          const progress = await recipientHistory.get('history');
          const isCurrent = isRecipientHistoryCurrent(progress);
          const resumeId = progress?.version === RECIPIENT_HISTORY_VERSION ? progress.lastId : undefined;
          const pending = isCurrent
            ? recipientTransactions.where(recipientEvidencePendingIndex).equals(1)
            : resumeId === undefined
              ? recipientTransactions.orderBy('id')
              : recipientTransactions.where('id').above(resumeId);
          const keys = await pending.limit(recipientHistoryBatchSize).primaryKeys();
          return { isCurrent, progress, keys, rows: keys.length ? await recipientTransactions.bulkGet(keys) : [] };
        }
      );
      if (isCurrent && progress?.lastId === undefined && !keys.length) return;

      // Decode outside the write transaction so transaction status updates never wait for WASM.
      const candidates = rows.map(row => {
        const input = recipientEvidenceInput(row);
        const sender = input ? canonicalWalletAccountId(input[0]) : '';
        const key = input ? recipientKey(input[1]) : '';
        const evidence: ITransaction['recipientEvidence'] = sender && key ? [sender, key] : undefined;
        return { input, evidence };
      });
      await db.transaction('rw', [recipientTransactions, recipientHistory], async tx => {
        const current = await recipientHistory.get('history');
        const currentId = current?.lastId;
        const priorId = progress?.lastId;
        const sameId =
          currentId === undefined || priorId === undefined
            ? currentId === priorId
            : compareIdbKeys(currentId, priorId) === 0;
        if (current?.complete !== progress?.complete || current?.version !== progress?.version || !sameId) return;

        const latest = keys.length ? await recipientTransactions.bulkGet(keys) : [];
        const updates = latest.flatMap((row, i) => {
          const candidate = candidates[i];
          if (!row || !candidate) return [];
          const { input, evidence } = candidate;
          const source = recipientEvidenceInput(row);
          if (source?.[0] !== input?.[0] || source?.[1] !== input?.[1]) return [];

          const { recipientEvidence: oldEvidence, recipientEvidencePending: pending, ...rest } = row;
          const unchanged = evidence
            ? Array.isArray(oldEvidence) &&
              oldEvidence.length === 2 &&
              oldEvidence[0] === evidence[0] &&
              oldEvidence[1] === evidence[1]
            : oldEvidence === undefined;
          if (unchanged && pending === undefined) return [];
          return [evidence ? { ...rest, recipientEvidence: evidence } : rest];
        });

        if (updates.length) {
          recipientProjectionWrites.add(tx.idbtrans);
          try {
            await recipientTransactions.bulkPut(updates);
          } finally {
            recipientProjectionWrites.delete(tx.idbtrans);
          }
        }

        if (!isCurrent || progress?.lastId !== undefined) {
          await recipientHistory.put(
            !isCurrent && keys.length === recipientHistoryBatchSize
              ? { id: 'history', lastId: keys.at(-1), complete: false, version: RECIPIENT_HISTORY_VERSION }
              : finishedRecipientHistory
          );
        }
      });
      await yieldToEventLoop();
    }
  }).finally(() => {
    recipientHistoryPreparation = undefined;
  });
  return recipientHistoryPreparation;
}

export async function hasSentToRecipient(sender: string, recipient: string): Promise<boolean> {
  if (!sender || !recipient) return false;
  const { ensureSdkWasmReady } = await import('lib/miden-chain/constants');
  const { canonicalWalletAccountId } = await import('./sdk/helpers');
  const { recipientKey } = await import('./transaction/recipient');
  await ensureSdkWasmReady();
  const canonicalSender = canonicalWalletAccountId(sender);
  const canonicalRecipient = recipientKey(recipient);
  if (!canonicalSender || !canonicalRecipient) return false;
  while (true) {
    const known = await db.transaction('r', [transactions, recipientHistory], async () => {
      // Old wallet builds accepted local-looking fields in backup JSON. Trust the
      // derived index only after every legacy row has been checked.
      if (!isRecipientHistoryCurrent(await recipientHistory.get('history'))) return undefined;
      const match = await transactions
        .where(recipientEvidenceIndex)
        .equals([canonicalSender, canonicalRecipient])
        .firstKey();
      if (match !== undefined) return true;
      const pending = await transactions.where(recipientEvidencePendingIndex).equals(1).firstKey();
      return pending === undefined ? false : undefined;
    });
    if (known !== undefined) return known;
    await prepareRecipientHistory();
  }
}

/** Position of an index cursor (`(indexKey, primaryKey)`). */
export interface HistoryIndexPosition {
  key: number;
  primaryKey: string;
}

/** One row of an ordered `completedAt` or `initiatedAt` cursor, plus the step that advances it. */
export interface HistoryIndexCursor {
  readonly value: ITransaction;
  readonly done: boolean;
  next(): Promise<HistoryIndexCursor>;
}

/** Inclusive bounds omit `lowerOpen` / `upperOpen`. An absent bound is the whole index. */
export interface HistoryIndexBound {
  lower?: number;
  lowerOpen?: boolean;
  upper?: number;
  upperOpen?: boolean;
  /** Inclusive resume target within the range (skips ahead in O(log N) via `continuePrimaryKey`). */
  resumeAt?: HistoryIndexPosition;
  /** Exclusive resume position (advances strictly past `(key, primaryKey)`). */
  resumeAfter?: HistoryIndexPosition;
}

/**
 * Opens an ordered cursor on `completedAt` or `initiatedAt`. Caller must already be inside
 * `table.db.transaction`, which is what keeps the cursor's IndexedDB transaction alive.
 * Records Dexie does not index (a missing `completedAt`) are not on that cursor.
 */
export async function openTransactionIndexCursor(
  table: TransactionTable<ITransaction, string>,
  indexName: 'completedAt' | 'initiatedAt',
  reverse: boolean,
  bound?: HistoryIndexBound
): Promise<HistoryIndexCursor | null> {
  const current = Dexie.currentTransaction;
  if (current === null) throw new Error('openTransactionIndexCursor requires a transaction');
  const index = table.core.schema.getIndexByKeyPath(indexName);
  if (index === undefined) throw new Error(`transactions ${indexName} index is missing`);
  const cursor = await table.core.openCursor({
    trans: current.idbtrans,
    values: true,
    reverse,
    query: { index, range: historyIndexRange(bound) }
  });
  if (cursor === null) return null;
  if (bound?.resumeAfter !== undefined) {
    const alive = await advanceCursorToTarget(cursor, bound.resumeAfter, reverse, false);
    if (!alive) return null;
  } else if (bound?.resumeAt !== undefined) {
    const alive = await advanceCursorToTarget(cursor, bound.resumeAt, reverse, true);
    if (!alive) return null;
  }
  return wrapHistoryIndexCursor(cursor);
}

function historyIndexRange(bound: HistoryIndexBound | undefined) {
  // Dexie range kinds are numeric: Any is 3 and Range is 2. The const enum does not exist at runtime.
  if (bound === undefined || (bound.lower === undefined && bound.upper === undefined)) {
    return { type: RANGE_ANY, lower: undefined, upper: undefined };
  }
  return {
    type: RANGE_BOUND,
    lower: bound.lower,
    upper: bound.upper,
    lowerOpen: bound.lowerOpen === true,
    upperOpen: bound.upperOpen === true
  };
}

function wrapHistoryIndexCursor(cursor: DBCoreCursor): HistoryIndexCursor {
  return {
    get value() {
      return historyRowFromCursor(cursor);
    },
    get done() {
      return cursor.done === true;
    },
    next() {
      return cursor.next().then(advanced => wrapHistoryIndexCursor(advanced));
    }
  };
}

/**
 * Non-negative safe integer: the spending-limit policy's rule for a transaction time it can judge (a
 * matching row with any other refuses the assessment), stricter than the `initiatedAt` index, which
 * places any number at or above 0 (#1007).
 */
function isPlaceableInitiatedAt(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

export const spendingLimits = db.table<PersistedSpendingLimit, string>(Table.SpendingLimits);
export const portfolioObservations = db.table(Table.PortfolioObservations);
export const positionEvents = db.table(Table.PositionEvents);
export const perpsTransfers = db.table<IPerpsTransfer, string>(Table.PerpsTransfers);
export const predictionsTransfers = db.table<IPredictionsTransfer, string>(Table.PredictionsTransfers);
export const claimPackets = db.table<IClaimPacketRecord, string>(Table.ClaimPackets);
export const rewardsReceipts = db.table<IRewardsReceipt, string>(Table.RewardsReceipts);
export const shieldBurners = db.table<IShieldBurner, [string, string]>(Table.ShieldBurners);
export const shieldRelayJobs = db.table<IShieldRelayJob, string>(Table.ShieldRelayJobs);

/**
 * Builds an independent, uniquely-named database running the exact same version chain as the
 * production `db` above. Exported only for the migration-proving test in repo.test.ts, which
 * needs to exercise the REAL, current chain against an isolated instance rather than a
 * hand-authored duplicate - see `defineSchema`'s doc comment for why that distinction matters.
 */
export function createSchemaFor(name: string): Dexie {
  return buildTridentDb(name);
}

function indexes(...items: string[]) {
  return items.join(',');
}

/**
 * Marker for a BigInt that survived `JSON.stringify`. Rows carry BigInt in more
 * than one place — the top-level `amount`, `extraInputs.requestedAmount` and
 * `orderId` on a swap, `assetTotals[].amount` on a batch claim — and hand-listing
 * them in both directions has silently broken the export before: any field added
 * later lands in the untouched rest-spread and throws "Do not know how to
 * serialize a BigInt" at `JSON.stringify`, which the export screen reports as
 * success while writing no file. Walk the value instead, so a new BigInt field
 * anywhere on a row costs nothing here.
 */
const BIGINT_TAG = '$bigint';

interface TaggedBigInt {
  [BIGINT_TAG]: string;
}

const BYTES_TAG = '$bytes';
const RECOVERY_ENCODING_KEY = '$recoveryEncoding';
const RECOVERY_ENCODING_V2 = 2;
const SEPOLIA_CHAIN_ID = 11155111;

export function isV2RecoveryTransfer(parsed: object): boolean {
  return (
    Object.prototype.hasOwnProperty.call(parsed, RECOVERY_ENCODING_KEY) &&
    Reflect.get(parsed, RECOVERY_ENCODING_KEY) === RECOVERY_ENCODING_V2
  );
}

interface TaggedBytes {
  [BYTES_TAG]: string;
}

/**
 * `$bigint$`, `$bigint$$`, … — the escaped forms of real data that happens to
 * have the tag's exact shape.
 *
 * The tag is a reserved word in a namespace the wallet does not control: rows
 * carry `extraInputs`, which holds objects a dApp had a hand in. An object that
 * is literally `{"$bigint": "…"}` would come back from a round-trip as a BigInt
 * rather than as itself — and when its string is not a number, `BigInt()` throws
 * and takes the whole import down with it, from data a dApp chose. Escaping by
 * appending a `$` on the way out and stripping one on the way back in is
 * reversible at every nesting level, so no object can be mistaken for a tag.
 */
const ESCAPED_BIGINT_TAG = /^\$bigint\$+$/;

/** Same collision-free escaping scheme as `ESCAPED_BIGINT_TAG`, for tagged recovery `$bytes` envelopes. */
const ESCAPED_BYTES_TAG = /^\$bytes\$+$/;

/**
 * Only a canonical decimal integer is a tag this code wrote — `toString()` on a
 * BigInt produces nothing else. Anything else under the key is foreign data that
 * merely borrowed the name, and is left exactly as it is rather than fed to
 * `BigInt()` to throw.
 */
const CANONICAL_BIGINT = /^-?(0|[1-9]\d*)$/;

/** The object's only own key, or undefined if it does not have exactly one. */
const soleKeyOf = (value: object): string | undefined => {
  if (Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  return keys.length === 1 ? keys[0] : undefined;
};

// Requires the tag to be the object's ONLY key. A tagged BigInt this code wrote
// never has siblings, so anything that does is real data that merely resembles
// the tag — and collapsing it to a BigInt would silently discard every other
// field on it.
const isTaggedBigInt = (value: object): value is TaggedBigInt => {
  if (soleKeyOf(value) !== BIGINT_TAG) return false;
  const tagged: unknown = Reflect.get(value, BIGINT_TAG);
  return typeof tagged === 'string' && CANONICAL_BIGINT.test(tagged);
};

export const isTaggedBytes = (value: object): value is TaggedBytes => {
  if (soleKeyOf(value) !== BYTES_TAG) return false;
  const tagged: unknown = Reflect.get(value, BYTES_TAG);
  return typeof tagged === 'string' && tagged.length > 0;
};

/**
 * Byte fields are written as plain number arrays (`toSerializable` turns every
 * `Uint8Array` into one) and restored by name.
 */
const BYTE_FIELDS = new Set(['requestBytes', 'resultBytes', 'orderNoteBytes', 'delegatedNoteFileBytes']);

/**
 * A transaction row nests two or three levels. The bound exists so a malformed
 * file fails here, in the pure mapping step, instead of surviving the walk to
 * become a partial write — and so a hostile dump cannot recurse the walker into
 * a stack overflow. `importDb` replaces the table atomically, so a failure at
 * either point costs the user nothing; failing early just keeps the reason close
 * to the cause.
 */
const MAX_WALK_DEPTH = 64;

/**
 * These are cryptographic request/result blobs. A byte that did not survive the
 * file intact is not a cosmetic defect — it is a different blob, and nothing
 * downstream re-checks it, so the only place the damage can still be noticed is
 * here. `Uint8Array` silently truncates whatever it is handed (`999` stores as
 * `231`, `-1` as `255`, a string as `0`), which is exactly the wrong behaviour
 * for a value whose whole purpose is to be exact.
 */
const isByteValue = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255;

const bytesFromArray = (value: unknown[], key: string): Uint8Array => {
  if (!value.every(isByteValue)) throw new Error(`importDb: ${key} contains a value that is not a byte`);
  return Uint8Array.from(value);
};

const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const bytesFromBase64 = (value: string, key: string): Uint8Array => {
  if (!CANONICAL_BASE64.test(value)) {
    throw new Error(`importDb: ${key} is not valid base64`);
  }
  const decoded = b64ToU8(value);
  if (u8ToB64(decoded) !== value) {
    throw new Error(`importDb: ${key} is not canonical base64`);
  }
  return decoded;
};

const toSerializable = (
  value: unknown,
  key?: string,
  depth = 0,
  withinBridgeOperation = false,
  bytesAsBase64 = false
): unknown => {
  const bridgeOperation = withinBridgeOperation || key === 'bridgeOperation';
  if (depth > MAX_WALK_DEPTH) throw new Error('exportDb: transaction row nested too deeply');
  if (typeof value === 'bigint') return { [BIGINT_TAG]: value.toString() };
  if (value instanceof Uint8Array) {
    return bytesAsBase64 && value.byteLength > 0 ? { [BYTES_TAG]: u8ToB64(value) } : Array.from(value);
  }
  if (Array.isArray(value)) {
    return value.map(entry => toSerializable(entry, undefined, depth + 1, bridgeOperation, bytesAsBase64));
  }
  if (typeof value === 'object' && value !== null) {
    // Native asset scopes contain the private wallet RPC too; export history, never local source authority.
    const mapped = Object.fromEntries(
      Object.entries(value)
        .filter(
          ([entryKey]) =>
            !(key === 'extraInputs' && entryKey === 'epochCollateralRequestBytes') &&
            (!bridgeOperation ||
              !(
                (key === 'bridgeOperation' && entryKey === 'walletScope') ||
                (key === 'nativeAsset' && entryKey === 'scope')
              ))
        )
        .map(([entryKey, entry]) => [
          entryKey,
          toSerializable(entry, entryKey, depth + 1, bridgeOperation, bytesAsBase64)
        ])
    );
    const sole = soleKeyOf(mapped);
    // Real data wearing the tag's shape, escaped so the import walk gives it
    // back rather than reading it as a number this code wrote.
    if (
      sole !== undefined &&
      (sole === BIGINT_TAG ||
        ESCAPED_BIGINT_TAG.test(sole) ||
        (bytesAsBase64 && (sole === BYTES_TAG || ESCAPED_BYTES_TAG.test(sole))))
    ) {
      return { [`${sole}$`]: mapped[sole] };
    }
    return mapped;
  }
  return value;
};

const fromSerializable = (value: unknown, key?: string, depth = 0, allowBase64Bytes = false): unknown => {
  if (depth > MAX_WALK_DEPTH) throw new Error('importDb: dump nested too deeply');
  const isByteField = key !== undefined && BYTE_FIELDS.has(key);
  if (Array.isArray(value)) {
    // Legacy dumps stored byte arrays untagged, so they are restored by name.
    if (isByteField) return bytesFromArray(value, key);
    return value.map(entry => fromSerializable(entry, undefined, depth + 1, allowBase64Bytes));
  }
  if (typeof value === 'object' && value !== null) {
    if (isTaggedBigInt(value)) return BigInt(value[BIGINT_TAG]);
    if (allowBase64Bytes && isTaggedBytes(value)) return bytesFromBase64(value[BYTES_TAG], key ?? BYTES_TAG);
    if (isByteField) throw new Error(`importDb: ${key} is not a byte array`);
    const sole = soleKeyOf(value);
    if (sole !== undefined && (ESCAPED_BIGINT_TAG.test(sole) || (allowBase64Bytes && ESCAPED_BYTES_TAG.test(sole)))) {
      return {
        [sole.slice(0, -1)]: fromSerializable(Reflect.get(value, sole), undefined, depth + 1, allowBase64Bytes)
      };
    }
    return mapValues(value, (entry, entryKey) => fromSerializable(entry, entryKey, depth + 1, allowBase64Bytes));
  }
  return value;
};

function mapValues(source: object, transform: (value: unknown, key: string) => unknown): Record<string, unknown> {
  return Object.fromEntries(Object.entries(source).map(([key, value]) => [key, transform(value, key)]));
}

/** `number` is accepted because the pre-tag importer coerced it through `BigInt`. */
const isBigIntSource = (value: unknown): value is string | number | bigint =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint';

const IMPORTED_UNFINISHED_REASON = 'Not restored — a backup carries history, not pending work';

/**
 * Import deliberately does NOT rewrite the lifecycle markers a row carries in
 * `extraInputs` (`phase`, `claimStatus`, `epochStatus`).
 *
 * An earlier revision did, on the theory that settling them stops a restored row
 * from being resumed "by construction". It does — but those same strings are
 * what `bridgeStatusOf` and the status pills render, so settling them rewrote
 * bridges and deposits the user had genuinely completed as **Failed**, on rows
 * whose `status` is `Completed`. That put the reason string out of reach too:
 * the failure card is gated on `status === Failed`, so the user saw a bare
 * "Failed" with no explanation, and no code path could ever correct it. It
 * corrupted honest restores to defend against hostile ones.
 *
 * Provenance and permission are separate concerns, and only permission needs
 * enforcing here. `restoredFromBackup` marks provenance; the doors that SIGN or
 * QUEUE work check it (`isRequeueableTransaction`, `resubmitEarnWithdrawal`, the
 * earn/bridge reconcilers, `localSwapOrders`, consume dedup, the bridge claim and
 * reclaim affordances). Display reads the row as the backup recorded it.
 */

/**
 * Land every imported row in a terminal state, flagged as restored.
 *
 * A backup is a record of what HAPPENED. A row restored as `Queued` is not a
 * record, it is a work item: `safeGenerateTransactionsLoop` picks up any queued
 * row it finds, with no check on where the row came from, and drives it through
 * the signer — so a hostile or tampered backup could otherwise have the wallet
 * sign and broadcast a send the user never authorised, with no confirmation
 * step. Even an honest backup's queued row is stale by restore time and would
 * only fail against chain state that has moved on.
 *
 * `GeneratingTransaction` gets the same treatment: it is the other non-terminal
 * status, and the loop's in-progress check would stall on it forever.
 *
 * `Failed` alone is NOT enough. `isRequeueableTransaction` offers a one-tap
 * Retry on any failed send/consume/swap/bridged-send/execute, and that requeue
 * re-signs the row's original recipient and amount with no confirmation — so
 * stopping at `Failed` would just move the unattended signature one tap away.
 * `restoredFromBackup` is the durable marker that keeps the row inert; every
 * row in the dump carries it, not only the ones neutralized here, so a restored
 * *completed* row is also identifiable as unverified local data rather than
 * something this wallet witnessed on chain.
 *
 * The terminal shape has to match `cancelTransaction`'s, because failing a row
 * moves it onto the completed-history path: `getCompletedTransactions` includes
 * failed rows, and that path reads `completedAt` as the row's timestamp with no
 * fallback — a missing one becomes an invalid `Date` and throws while grouping
 * history by day, taking down the whole activity list.
 */
const neutralizeUnfinishedTransaction = <T extends object>(tx: T): T => {
  // Spread FIRST, literal second: reversing these two would let a dump supply
  // its own `restoredFromBackup: false` and disable the whole gate.
  const restored = { ...tx, restoredFromBackup: true };
  const status = Reflect.get(tx, 'status');
  const initiatedAt = Reflect.get(tx, 'initiatedAt');
  const completedAt = Reflect.get(tx, 'completedAt');
  // Unconditional, on the terminal path too. Any row that ends up Completed or
  // Failed is read back through the completed-history path, which takes
  // `completedAt` as the row's timestamp with NO fallback — a missing one
  // becomes an invalid `Date` and throws while grouping history by day, taking
  // down the whole activity list. A dump is free to carry `{status: 2}` and no
  // `completedAt` at all, so this cannot be left to the unfinished branch.
  const timestamp =
    typeof completedAt === 'number'
      ? completedAt
      : typeof initiatedAt === 'number'
        ? initiatedAt
        : Math.floor(Date.now() / 1000);

  // An imported row takes an `initiatedAt` the insert check accepts (its own, else its completedAt, else
  // now), or the check would refuse the whole restore (#1007).
  const placedAt = isPlaceableInitiatedAt(initiatedAt)
    ? initiatedAt
    : isPlaceableInitiatedAt(completedAt)
      ? completedAt
      : Math.floor(Date.now() / 1000);

  // An allow-list of the terminal statuses, not a deny-list of the running ones.
  // A dump is free to carry `status: 99`, or the string `"0"`, or no status at
  // all; every consumer compares with `===`, so such a row is invisible in every
  // history view while still occupying its id — and a deny-list would wave it
  // through unstamped. Anything not recognisably terminal is treated as unfinished.
  if (status === ITransactionStatus.Completed || status === ITransactionStatus.Failed) {
    return { ...restored, completedAt: timestamp, initiatedAt: placedAt };
  }
  return {
    ...restored,
    status: ITransactionStatus.Failed,
    error: IMPORTED_UNFINISHED_REASON,
    // `displayIcon`/`displayMessage` are re-derived for failed rows when history
    // renders, so only the fields history reads straight off the row are set here.
    completedAt: timestamp,
    initiatedAt: placedAt
  };
};

const allOwedAcked = (row: ITransaction): boolean => {
  const owed = row.relayNoteIds ?? row.outputNoteIds ?? [];
  if (owed.length === 0) return false;
  if (row.relayAckedNoteIds === undefined) return row.noteDelivery === 'relayed';
  const acked = new Set(row.relayAckedNoteIds);
  return owed.every(noteId => acked.has(noteId));
};

const verifyPushesDone = (row: ITransaction): boolean => {
  const stored = Math.trunc(row.relayVerifyPushes ?? 0);
  return !Number.isFinite(stored) || stored >= VERIFY_DELAYS_SECONDS.length;
};

export const isUnresolvedRecoveryCrossing = (row: object): boolean =>
  Reflect.get(row, 'restoredFromBackup') !== true &&
  Reflect.get(row, 'mayHaveSubmitted') === true &&
  Reflect.get(row, 'status') !== ITransactionStatus.Completed &&
  Reflect.get(row, 'neverCommittedAt') === undefined;

const hasRequeueableRequestBytes = (row: ITransaction): boolean => {
  switch (row.type) {
    case 'swap':
    case 'execute':
      return true;
    case 'bridged-send': {
      const provider = row.extraInputs?.provider;
      return provider === 'agglayer' || provider === 'usdcx' || provider === undefined;
    }
    case 'send':
      return (
        row.extraInputs?.claimPacket !== undefined ||
        Boolean(row.extraInputs?.recallBlocks) ||
        row.extraInputs?.calendarRecallTarget !== undefined
      );
    default:
      return false;
  }
};

export const hasActiveNoteDelivery = (
  row: ITransaction,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): boolean => {
  if (
    row.restoredFromBackup === true ||
    row.noteDelivery === undefined ||
    row.noteDelivery === 'confirmed' ||
    row.relayRetriesStopped === true ||
    (row.noteDelivery === 'relayed' && allOwedAcked(row) && verifyPushesDone(row))
  ) {
    return false;
  }
  const referenceAt = row.completedAt ?? row.initiatedAt;
  return !(
    typeof referenceAt === 'number' &&
    Number.isFinite(referenceAt) &&
    nowSeconds - referenceAt > RETRY_WINDOW_SECONDS
  );
};

export const hasActiveDelegatedDelivery = (row: ITransaction, nowSeconds?: number): boolean =>
  row.type === 'send' && hasActiveNoteDelivery(row, nowSeconds);

const needsAgglayerExitBackfill = (row: ITransaction): boolean =>
  row.restoredFromBackup !== true &&
  row.type === 'bridged-send' &&
  row.extraInputs?.provider === 'agglayer' &&
  row.extraInputs.agglayerExitTxHash === undefined &&
  !row.extraInputs.agglayerExitTxHashUnavailable &&
  !row.extraInputs.agglayerExitUnfiled &&
  row.neverCommittedAt === undefined &&
  row.preSubmitStop !== true &&
  row.preSubmitKill !== true &&
  Boolean(row.requestBytes?.length);

const hasLegacySepoliaRequestBytes = (row: ITransaction): boolean => {
  if (
    row.restoredFromBackup === true ||
    row.status === ITransactionStatus.Completed ||
    row.neverCommittedAt !== undefined ||
    row.type !== 'bridged-send' ||
    row.extraInputs?.provider !== 'usdcx'
  ) {
    return false;
  }
  if (row.firstInitiatedAt === undefined || !row.requestBytes?.length) return false;
  if (row.attemptId !== undefined || row.submitEvidence?.length) return false;
  if (
    row.preSubmitKill === true ||
    row.preSubmitStop === true ||
    row.error === STALE_PROOF_ERROR ||
    row.error === PROOF_FRESHNESS_UNKNOWN_ERROR
  ) {
    return false;
  }
  const operation: unknown = Reflect.get(row.extraInputs, 'bridgeOperation');
  if (operation && typeof operation === 'object' && Reflect.get(operation, 'sepoliaBurn') !== undefined) {
    return false;
  }
  if (row.extraInputs.destinationNetwork !== SEPOLIA_CHAIN_ID) return false;
  const usdcxBurn: unknown = Reflect.get(row.extraInputs, 'usdcxBurn');
  const sourceNetwork: unknown =
    usdcxBurn && typeof usdcxBurn === 'object' ? Reflect.get(usdcxBurn, 'sourceNetwork') : undefined;
  const review: unknown = operation && typeof operation === 'object' ? Reflect.get(operation, 'review') : undefined;
  const route: unknown = review && typeof review === 'object' ? Reflect.get(review, 'route') : undefined;
  const recovery: unknown = route && typeof route === 'object' ? Reflect.get(route, 'recovery') : undefined;
  const recoveryNetwork: unknown =
    recovery && typeof recovery === 'object' ? Reflect.get(recovery, 'network') : undefined;
  return (
    (sourceNetwork !== 'devnet' && sourceNetwork !== 'localnet') ||
    row.badgeNetwork === 'testnet' ||
    recoveryNetwork === 'testnet'
  );
};

export const needsRetainedRequestBytes = (row: ITransaction): boolean =>
  (isUnresolvedRecoveryCrossing(row) && hasRequeueableRequestBytes(row)) ||
  needsAgglayerExitBackfill(row) ||
  hasLegacySepoliaRequestBytes(row);

export function serializeRecoveryTransfer(row: ITransaction, nowSeconds?: number): string {
  const retainRequestBytes = needsRetainedRequestBytes(row);
  const retainDelegatedDelivery = hasActiveDelegatedDelivery(row, nowSeconds);
  const {
    dappOrigins: _origins,
    resultBytes: _result,
    delegatedNoteFileBytes,
    delegatedOutputNotes,
    requestBytes,
    ...rest
  } = row;
  const compact: Partial<ITransaction> = { ...rest };
  if (retainRequestBytes && requestBytes !== undefined) compact.requestBytes = requestBytes;
  if (retainDelegatedDelivery) {
    if (delegatedNoteFileBytes !== undefined && delegatedNoteFileBytes.length > 0) {
      compact.delegatedNoteFileBytes = delegatedNoteFileBytes;
    } else if (delegatedOutputNotes?.length === 1) {
      compact.delegatedOutputNotes = delegatedOutputNotes;
    }
  }
  return JSON.stringify({
    ...mapValues(compact, (value, key) => toSerializable(value, key, 0, false, true)),
    [RECOVERY_ENCODING_KEY]: RECOVERY_ENCODING_V2
  });
}

export function deserializeRecoveryTransfers(
  transfers: Readonly<Record<string, string>>,
  canRestore: (accountId: string) => boolean
): ITransaction[] {
  return Object.entries(transfers).map(([id, value]) => {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid retained transfer');
    }
    const hasEncoding = Object.prototype.hasOwnProperty.call(parsed, RECOVERY_ENCODING_KEY);
    const allowBase64Bytes = hasEncoding && Reflect.get(parsed, RECOVERY_ENCODING_KEY) === RECOVERY_ENCODING_V2;
    if (hasEncoding && !allowBase64Bytes) {
      throw new Error('Invalid retained transfer');
    }
    const decoded = Object.fromEntries(
      Object.entries(parsed)
        .filter(([key]) => key !== RECOVERY_ENCODING_KEY)
        .map(([key, entry]) => [key, fromSerializable(entry, key, 0, allowBase64Bytes)])
    );
    const row = decoded as unknown as ITransaction;
    if (row.id !== id || typeof row.accountId !== 'string' || !canRestore(row.accountId)) {
      throw new Error('Invalid retained transfer');
    }
    return row;
  });
}

type RecoveryStoreGeneration = { observed: string | undefined; verified: string; spendingSince: number };
export type RecoveryLanding = NonNullable<RowJudgement['landed']> & {
  savedOrder?: Awaited<ReturnType<typeof orderFromSavedRequest>>;
};

export const hasDifferentRecoveryIdentity = (current: ITransaction, retained: ITransaction): boolean =>
  current.accountId !== retained.accountId ||
  current.type !== retained.type ||
  current.initiatedAt !== retained.initiatedAt ||
  current.amount !== retained.amount ||
  current.spentUsd !== retained.spentUsd;

function conflictsWithRecovery(
  current: ITransaction,
  retained: ITransaction | undefined,
  spendingSince: number
): boolean {
  const pending =
    current.mayHaveSubmitted === true &&
    current.status !== ITransactionStatus.Completed &&
    current.neverCommittedAt === undefined;
  if (!retained) {
    return (
      pending ||
      current.status === ITransactionStatus.Queued ||
      current.status === ITransactionStatus.GeneratingTransaction ||
      current.status === ITransactionStatus.Unconfirmed ||
      (current.spentUsd !== undefined &&
        current.initiatedAt >= spendingSince &&
        (current.restoredFromBackup !== true || current.retainedRecoverySpend === true))
    );
  }
  return (
    hasDifferentRecoveryIdentity(current, retained) ||
    (pending &&
      (retained.mayHaveSubmitted !== true ||
        evidenceKey(current.submitEvidence) !== evidenceKey(retained.submitEvidence)))
  );
}

async function recoveryLimitValidator(limits: readonly PersistedSpendingLimit[], canRestore: (id: string) => boolean) {
  const { parsePersistedSpendingLimit } = await import('./spending-limits/types');
  for (const limit of limits) {
    if (!canRestore(limit.accountId)) throw new WalletStorageUnavailableError();
    parsePersistedSpendingLimit(limit);
  }
  return parsePersistedSpendingLimit;
}

async function readRecoveryStoreLimits(
  transfers: readonly ITransaction[],
  canRestore: (id: string) => boolean,
  assertCurrent: () => void,
  generation: RecoveryStoreGeneration,
  validateLimit: (limit: PersistedSpendingLimit) => unknown
): Promise<Map<string, PersistedSpendingLimit>> {
  assertCurrent();
  if ((await readWalletStoreGeneration()) !== generation.observed) throw new WalletStorageUnavailableError();
  const replacingGeneration = generation.observed !== generation.verified;
  if (replacingGeneration) {
    const retained = new Map(transfers.map(row => [row.id, row]));
    const conflict = await transactions
      .filter(
        row =>
          (retained.has(row.id) || canRestore(row.accountId)) &&
          conflictsWithRecovery(row, retained.get(row.id), generation.spendingSince)
      )
      .first();
    if (conflict) throw new WalletStorageUnavailableError();
  }
  const limits = (await spendingLimits.toArray()).filter(limit => canRestore(limit.accountId));
  if (replacingGeneration) limits.forEach(validateLimit);
  assertCurrent();
  return new Map(limits.map(limit => [limit.accountId, limit]));
}

export async function checkRecoveryStoreCompatibility(
  transfers: readonly ITransaction[],
  limits: readonly PersistedSpendingLimit[],
  canRestore: (id: string) => boolean,
  assertCurrent: () => void,
  generation: RecoveryStoreGeneration
): Promise<void> {
  const validateLimit = await recoveryLimitValidator(limits, canRestore);
  await db.transaction('r', transactions, spendingLimits, recovery, () =>
    readRecoveryStoreLimits(transfers, canRestore, assertCurrent, generation, validateLimit)
  );
}

export async function restoreRecoveryTransfers(
  transfers: readonly ITransaction[],
  limits: readonly PersistedSpendingLimit[],
  canRestore: (accountId: string) => boolean,
  assertCurrent: () => void,
  generation: RecoveryStoreGeneration & { verifiedTransfers?: ReadonlyMap<string, RecoveryLanding | undefined> }
): Promise<{ limits: PersistedSpendingLimit[]; transfers: ITransaction[] }> {
  const rows = transfers.map(row => {
    const trusted = row.restoredFromBackup !== true || row.retainedRecoverySpend === true;
    return { ...neutralizeUnfinishedTransaction(row), retainedRecoverySpend: trusted && row.spentUsd !== undefined };
  });
  const validateLimit = await recoveryLimitValidator(limits, canRestore);
  const [
    { applyVerifiedLanding, countNoteDeliveryWrite, verifiedLandingRowFields },
    { sameRequestBytes },
    { recordLandedDeliveryTarget }
  ] = await Promise.all([
    import('./transaction/helper'),
    import('./transaction/pinned-replay-check'),
    import('./transaction/reconcile-unconfirmed')
  ]);
  const retainedTransfers = [...transfers];
  let deliveryChanged = false;
  const acceptedLimits = await db.transaction('rw', transactions, spendingLimits, recovery, async () => {
    const limitsByAccount = await readRecoveryStoreLimits(
      transfers,
      canRestore,
      assertCurrent,
      generation,
      validateLimit
    );
    const replacingGeneration = generation.observed !== generation.verified;

    for (const [index, row] of rows.entries()) {
      assertCurrent();
      const current = await transactions.get(row.id);
      if (current && current.accountId !== row.accountId) throw new WalletStorageUnavailableError();
      if (generation.verifiedTransfers?.has(row.id)) {
        const evidence = row.submitEvidence ?? [];
        const observed = current?.submitEvidence ?? [];
        if (
          current &&
          (hasDifferentRecoveryIdentity(current, row) ||
            current.attemptId !== row.attemptId ||
            observed.some(entry => !evidence.some(saved => evidenceKey([saved]) === evidenceKey([entry]))))
        ) {
          throw new WalletStorageUnavailableError();
        }
        const landing = generation.verifiedTransfers.get(row.id);
        if (current?.status === ITransactionStatus.Completed) {
          if (
            !landing ||
            (landing.boundTransactionId !== undefined &&
              current.transactionId !== undefined &&
              current.transactionId !== landing.boundTransactionId)
          ) {
            throw new WalletStorageUnavailableError();
          }
          retainedTransfers[index] = current;
          continue;
        }
        const target = current ?? row;
        target.completedAt = row.completedAt;
        target.mayHaveSubmitted = row.mayHaveSubmitted;
        target.neverCommittedAt = row.neverCommittedAt;
        target.submitEvidence = evidence.map(
          entry => observed.find(live => live.attemptId === entry.attemptId) ?? entry
        );
        if (landing) {
          applyVerifiedLanding(
            target,
            { ...verifiedLandingRowFields(target), transactionId: landing.boundTransactionId ?? target.transactionId },
            sameRequestBytes(target.requestBytes, row.requestBytes) ? landing.savedOrder : undefined
          );
          recordLandedDeliveryTarget(target, landing);
          deliveryChanged ||= target.noteDelivery !== undefined;
        } else {
          target.status = row.status;
        }
        assertCurrent();
        await transactions.put(target);
        retainedTransfers[index] = target;
      } else if (!current || (replacingGeneration && current.status !== ITransactionStatus.Completed)) {
        assertCurrent();
        await transactions.put(row);
      }
    }
    for (const limit of limits) {
      assertCurrent();
      const current = limitsByAccount.get(limit.accountId);
      if (!current || (replacingGeneration && BigInt(limit.limit) < BigInt(current.limit))) {
        await spendingLimits.put(limit);
        limitsByAccount.set(limit.accountId, limit);
      }
    }
    assertCurrent();
    if (replacingGeneration) await recovery.put({ id: 'wallet', generation: generation.verified });
    assertCurrent();
    return [...limitsByAccount.values()];
  });
  if (deliveryChanged) countNoteDeliveryWrite();
  return { limits: acceptedLimits, transfers: retainedTransfers };
}

export async function exportDb(): Promise<string> {
  const dump: { [tableName: string]: unknown[] } = {};
  await db.transaction('r', [transactions, perpsTransfers, claimPackets], async () => {
    const rawTransactions = await transactions.toArray();
    // dApp origins stay out because a backup must not record which dApps the user used (#1416).
    const serializableTransactions = rawTransactions.map(
      ({
        amount,
        dappOrigins: _dappOrigins,
        initiatingDappOrigin: _initiatingDappOrigin,
        recoveredBadgeNetwork: _recoveredBadgeNetwork,
        badgeEvidenceRevision: _badgeEvidenceRevision,
        retainedRecoverySpend: _retainedRecoverySpend,
        recipientEvidence: _recipientEvidence,
        recipientEvidencePending: _recipientEvidencePending,
        ...rest
      }) => ({
        ...mapValues(rest, toSerializable),
        // `amount` keeps its plain-string shape so files stay readable by builds
        // that predate the tag; `fromSerializable` accepts either form.
        ...(amount !== undefined && { amount: amount.toString() })
      })
    );
    dump[Table.Transactions] = serializableTransactions;
    const rawPerpsTransfers = await perpsTransfers.toArray();
    if (rawPerpsTransfers.length > 0) {
      dump[Table.PerpsTransfers] = rawPerpsTransfers.map(row => mapValues(row, toSerializable));
    }
    const rawClaimPackets = await claimPackets.toArray();
    if (rawClaimPackets.length > 0) {
      dump[Table.ClaimPackets] = rawClaimPackets
        .map(row => sanitizeImportedClaimPacketRecord(row, { normalizePending: false }))
        .filter((row): row is IClaimPacketRecord => row !== null);
    }
  });
  return JSON.stringify(dump);
}

/**
 * A dump's swap Cancel stamp (`expiryTriggeredAt`) is dropped. On a Guardian-recovered order it is the permission
 * settlement acts on to return the order, which only this wallet's own Cancel may give (#1487); on any other restored
 * row nothing reads it. A recovered order also drops what else this wallet's own tracking and Cancel wrote on it (the
 * expiry, which recovery never writes, the remainder and checkpoint tracking found, and the lineage-close records
 * `lineageClosedAt` and `orderNoteSpentAt`): with only the stamp gone, the lapsed expiry left the order showing its
 * return as pending with no Cancel, and nothing would ever act on it, and a kept record closed the order with no read
 * of the node. It imports open, a settledAt or reclaimedAt on it provisional until its next lineage read, and its
 * Cancel is offered again.
 */
const CANCEL_STAMP = new Set(['expiryTriggeredAt']);
const RECOVERED_ORDER_LOCAL_STATE = new Set([
  'expiryTriggeredAt',
  'expiresAt',
  'recoveredTip',
  'recoveredCheckpoint',
  'lineageClosedAt',
  'orderNoteSpentAt'
]);

const importedExtraInputs = (extraInputs: unknown, recovered: boolean): unknown => {
  if (typeof extraInputs !== 'object' || extraInputs === null || Array.isArray(extraInputs)) return extraInputs;
  const dropped = recovered ? RECOVERED_ORDER_LOCAL_STATE : CANCEL_STAMP;
  return Object.fromEntries(Object.entries(extraInputs).filter(([key]) => !dropped.has(key)));
};

const TERMINAL_HYPERCORE_TRANSFER_STATUSES = new Set(['completed', 'failed', 'refunded', 'restored']);

function neutralizeImportedHyperCoreTransfer<T extends IPerpsTransfer | IPredictionsTransfer>(
  row: Record<string, unknown>
): T {
  const {
    substage: _substage,
    sweepPendingSince: _sweepPendingSince,
    status: rawStatus,
    ...rest
  } = mapValues(row, fromSerializable);
  const status =
    typeof rawStatus === 'string' && TERMINAL_HYPERCORE_TRANSFER_STATUSES.has(rawStatus) ? rawStatus : 'restored';
  return { ...rest, status, restoredFromBackup: true } as unknown as T;
}

export async function replaceTransactionHistory(rows: readonly ITransaction[] = []): Promise<void> {
  // A failed restore rolls back both the clear and the checkpoint. A finished
  // marker also invalidates an in-flight scan of the previous history.
  await db.transaction('rw', [transactions, recipientHistory], async () => {
    await transactions.clear();
    await recipientHistory.put(finishedRecipientHistory);
    if (rows.length) await transactions.bulkAdd(rows);
  });
}

const CLAIM_PACKET_SLOT_STATUSES = new Set(['pending', 'unclaimed', 'claimed', 'reclaimed', 'expired']);
const CLAIM_PACKET_NETWORKS = new Set(['mainnet', 'testnet', 'devnet', 'local']);

/**
 * Strict allowlist sanitizer for ClaimPackets in encrypted backups: strips all unexpected
 * fields (ensuring zero secrets can ever enter or leave an export) and resets in-flight
 * `'pending'` slot statuses on restore so unclaimed notes remain reclaimable after expiry.
 */
function sanitizeImportedClaimPacketRecord(
  raw: unknown,
  opts: { normalizePending: boolean }
): IClaimPacketRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.packId !== 'string' ||
    (r.role !== 'sent' && r.role !== 'claimed') ||
    (r.mode !== 'group' && r.mode !== 'individual') ||
    typeof r.network !== 'string' ||
    !CLAIM_PACKET_NETWORKS.has(r.network) ||
    typeof r.senderAccountId !== 'string' ||
    typeof r.faucetId !== 'string' ||
    typeof r.totalAmount !== 'string' ||
    typeof r.slotCount !== 'number' ||
    typeof r.createdAtBlock !== 'number' ||
    typeof r.reclaimHeight !== 'number' ||
    typeof r.createdAt !== 'number' ||
    typeof r.updatedAt !== 'number' ||
    !Array.isArray(r.slots)
  ) {
    return null;
  }

  const slots: IClaimPacketRecord['slots'] = [];
  for (const rawSlot of r.slots) {
    if (typeof rawSlot !== 'object' || rawSlot === null || Array.isArray(rawSlot)) continue;
    const s = rawSlot as Record<string, unknown>;
    if (
      typeof s.index !== 'number' ||
      typeof s.noteId !== 'string' ||
      typeof s.nullifier !== 'string' ||
      typeof s.serialHex !== 'string' ||
      typeof s.digestHex !== 'string' ||
      typeof s.tag !== 'number' ||
      typeof s.amount !== 'string' ||
      typeof s.status !== 'string' ||
      !CLAIM_PACKET_SLOT_STATUSES.has(s.status)
    ) {
      continue;
    }
    const status =
      opts.normalizePending && s.status === 'pending'
        ? 'unclaimed'
        : (s.status as IClaimPacketRecord['slots'][number]['status']);
    slots.push({
      index: s.index,
      noteId: s.noteId,
      nullifier: s.nullifier,
      serialHex: s.serialHex,
      digestHex: s.digestHex,
      tag: s.tag,
      amount: s.amount,
      ...(typeof s.feeDustAmount === 'string' ? { feeDustAmount: s.feeDustAmount } : {}),
      status,
      ...(typeof s.claimedAt === 'number' ? { claimedAt: s.claimedAt } : {}),
      ...(!opts.normalizePending && typeof s.txId === 'string' ? { txId: s.txId } : {})
    });
  }

  return {
    packId: r.packId,
    role: r.role,
    mode: r.mode,
    network: r.network as IClaimPacketRecord['network'],
    senderAccountId: r.senderAccountId,
    faucetId: r.faucetId,
    totalAmount: r.totalAmount,
    ...(typeof r.feeDustFaucetId === 'string' ? { feeDustFaucetId: r.feeDustFaucetId } : {}),
    ...(typeof r.feeDustPerSlot === 'string' ? { feeDustPerSlot: r.feeDustPerSlot } : {}),
    slotCount: r.slotCount,
    createdAtBlock: r.createdAtBlock,
    reclaimHeight: r.reclaimHeight,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    ...(typeof r.memo === 'string' ? { memo: r.memo } : {}),
    ...(typeof r.displaySymbol === 'string' ? { displaySymbol: r.displaySymbol } : {}),
    ...(typeof r.displayDecimals === 'number' ? { displayDecimals: r.displayDecimals } : {}),
    ...(typeof r.txId === 'string' ? { txId: r.txId } : {}),
    ...(typeof r.claimedSlotIndex === 'number' ? { claimedSlotIndex: r.claimedSlotIndex } : {}),
    slots
  };
}

export async function importDb(dump: string): Promise<void> {
  const { withWalletRecoveryLifetime } = await import('./guardian/history-storage');
  await withWalletRecoveryLifetime(() => importDbInRecoveryLifetimeTurn(dump));
}

/** Replaces wallet history while the caller holds the wallet recovery lifetime turn. */
export async function importDbInRecoveryLifetimeTurn(dump: string): Promise<void> {
  const { invalidateRewardsLifecycle } = await import('lib/rewards/store');
  invalidateRewardsLifecycle();
  const data = JSON.parse(dump);
  const rawTx = data[Table.Transactions];
  const rawPerps = data[Table.PerpsTransfers];
  const rawPredictions = data[Table.PredictionsTransfers];
  const rawClaimPackets = data[Table.ClaimPackets];

  const transactionsToImport: ITransaction[] | null = Array.isArray(rawTx)
    ? rawTx.map((tx: object) => {
        // Ignore dApp origins supplied by a backup, which cannot establish local attribution or access.
        const {
          amount,
          dappOrigins: _dappOrigins,
          initiatingDappOrigin: _initiatingDappOrigin,
          recoveredBadgeNetwork: _recoveredBadgeNetwork,
          badgeEvidenceRevision: _badgeEvidenceRevision,
          retainedRecoverySpend: _retainedRecoverySpend,
          recipientEvidence: _recipientEvidence,
          recipientEvidencePending: _recipientEvidencePending,
          extraInputs,
          ...rest
        } = mapValues(tx, fromSerializable);
        const imported = {
          ...rest,
          ...(extraInputs !== undefined && { extraInputs: importedExtraInputs(extraInputs, rest.recovered === true) }),
          ...(isBigIntSource(amount) && { amount: BigInt(amount) })
        } as unknown as ITransaction;
        return neutralizeUnfinishedTransaction(imported);
      })
    : null;

  const perpsToImport = Array.isArray(rawPerps)
    ? rawPerps.map((row: Record<string, unknown>) => neutralizeImportedHyperCoreTransfer<IPerpsTransfer>(row))
    : null;
  const predictionsToImport = Array.isArray(rawPredictions)
    ? rawPredictions.map((row: Record<string, unknown>) =>
        neutralizeImportedHyperCoreTransfer<IPredictionsTransfer>(row)
      )
    : null;
  const claimPacketsToImport = Array.isArray(rawClaimPackets)
    ? rawClaimPackets
        .map((row: unknown) => sanitizeImportedClaimPacketRecord(row, { normalizePending: true }))
        .filter((row): row is IClaimPacketRecord => row !== null)
    : null;

  if (transactionsToImport) {
    const { clearGuardianHistoryCheckpointsInTurn } = await import('./guardian/history-storage');
    await clearGuardianHistoryCheckpointsInTurn();
  }

  await db.transaction(
    'rw',
    [
      transactions,
      recipientHistory,
      perpsTransfers,
      predictionsTransfers,
      claimPackets,
      rewardsReceipts,
      shieldBurners,
      shieldRelayJobs
    ],
    async () => {
      if (transactionsToImport) {
        await transactions.clear();
        await recipientHistory.put(finishedRecipientHistory);
        if (transactionsToImport.length) await transactions.bulkAdd(transactionsToImport);
      }
      if (transactionsToImport || perpsToImport || predictionsToImport || claimPacketsToImport) {
        await perpsTransfers.clear();
        if (perpsToImport && perpsToImport.length > 0) {
          await perpsTransfers.bulkAdd(perpsToImport);
        }
        await predictionsTransfers.clear();
        if (predictionsToImport && predictionsToImport.length > 0) {
          await predictionsTransfers.bulkAdd(predictionsToImport);
        }
        await claimPackets.clear();
        if (claimPacketsToImport && claimPacketsToImport.length > 0) {
          await claimPackets.bulkPut(claimPacketsToImport);
        }
      }
      // Always wipe local-only seasonal rewards receipts and Burner Shield state on any backup import.
      await rewardsReceipts.clear();
      await shieldBurners.clear();
      await shieldRelayJobs.clear();
    }
  );

  // Run KV purge sequentially after IndexedDB transaction closes (never await Web Locks inside a Dexie transaction).
  const [{ BADGE_STORAGE_KEY }, storageMod, { getStorageProvider }, { isExtension }, { storageCleared }] =
    await Promise.all([
      import('lib/badges/types'),
      import('lib/miden/front/storage'),
      import('lib/platform/storage-adapter'),
      import('lib/platform'),
      import('lib/storage-cleared')
    ]);
  const purgeRewardsKv = async () => {
    invalidateRewardsLifecycle();
    let purged = false;
    try {
      await rewardsReceipts.clear();
      await getStorageProvider().remove([...REWARDS_ALL_KV_KEYS]);
      purged = true;
    } finally {
      // Removal can partially succeed, and the caller must still receive the original purge error.
      await Promise.resolve()
        .then(() => storageMod.rereadStorageCache?.())
        .finally(() => {
          if (!isExtension()) storageCleared();
        })
        .catch(error => {
          if (purged) throw error;
          console.warn('[rewards] Failed to reconcile storage after backup import:', error);
        });
    }
  };
  await (storageMod.inStorageTurn ? storageMod.inStorageTurn(BADGE_STORAGE_KEY, purgeRewardsKv) : purgeRewardsKv());
}
