import React from 'react';

import type { DeltaObject, HistoryEntry, HistoryPage, Signer } from '@openzeppelin/guardian-client';
import { act, cleanup, render } from '@testing-library/react';
import Dexie, { type ThenShortcut, type Transaction } from 'dexie';
import { SWRConfig } from 'swr';
import { clearInterval, setInterval, setTimeout as realSetTimeout } from 'timers';

import { PageActiveContext } from 'app/layouts/page-active';
import History from 'app/templates/history/History';
import { fetchGuardianNoteRecoveryProgress } from 'lib/guardian-note-recovery-progress';
import { ITransactionStatus, type ITransaction } from 'lib/miden/db/types';
import { MidenContextProvider } from 'lib/miden/front/client';
import { clearGuardianHistoryCheckpoints, readGuardianHistoryState } from 'lib/miden/guardian/history-storage';
import { transactions } from 'lib/miden/repo';
import type { GuardianSummary } from 'lib/miden/sdk/guardian-history';
import { WalletMessageType, WalletStatus, type WalletAccount } from 'lib/shared/types';
import { WalletStoreProvider } from 'lib/store/WalletStoreProvider';
import { WalletType } from 'screens/onboarding/types';

jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: () => false,
  hasExtensionRuntime: () => false,
  isMobile: () => false,
  isDesktop: () => false
}));
jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: async (keys: string[]) => Object.fromEntries(keys.map(key => [key, mockStorage.get(key)])),
    set: async (items: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(items)) {
        mockStorage.set(key, value);
        if (key === 'guardian_history_recovery_v1' && mockHarness) mockHarness.observeCheckpoints(value);
      }
    },
    remove: async (keys: string[]) => {
      for (const key of keys) mockStorage.delete(key);
    }
  })
}));
jest.mock('lib/intercom', () => ({
  ...jest.requireActual('lib/intercom/types'),
  createIntercomClient: () => mockIntercom,
  IntercomClient: class {
    request = (request: { type: WalletMessageType }) => mockIntercom.request(request);
    subscribe = () => () => undefined;
  }
}));
jest.mock('lib/intercom/client', () => ({ createIntercomClient: () => mockIntercom }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getEffectiveNetworkName: () => 'testnet',
  getEffectiveRpcUrl: () => 'https://synthetic-node.invalid',
  provenBadgeNetwork: () => 'testnet'
}));
jest.mock('lib/miden-chain/constants', () => ({
  ...jest.requireActual('lib/miden-chain/constants'),
  getGuardianEndpointsForNetwork: () => mockHarness.operators
}));
jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual('lib/miden-chain/native-asset'),
  cacheScope: () => 'synthetic-node|testnet',
  getNativeAssetIdSync: () => 'synthetic-native',
  getNativeAssetId: async () => 'synthetic-native',
  onNativeAssetChanged: () => () => undefined
}));
jest.mock('lib/remote-config/runtime', () => {
  const fixtures = jest.requireActual<typeof import('lib/epoch/testing/bridge-config')>(
    'lib/epoch/testing/bridge-config'
  );
  return fixtures.remoteConfigRuntimeMock(() => fixtures.TEST_BRIDGE_CONFIG_SNAPSHOT);
});
jest.mock('lib/miden/metadata/utils', () => ({
  getTokenMetadata: async () => ({ symbol: 'SYN', name: 'Synthetic', decimals: 0 })
}));
jest.mock('lib/miden/guardian/account', () => ({
  getSignerDetailsFromAccount: async () => ({ commitment: 'synthetic-signer' }),
  resolveGuardianEndpoint: () => 'https://current.synthetic.invalid'
}));
jest.mock('lib/miden/guardian/native-http', () => ({
  ...jest.requireActual('lib/miden/guardian/native-http'),
  registerGuardianOrigin: () => undefined
}));
jest.mock('lib/miden/sdk/helpers', () => ({
  ...jest.requireActual('lib/miden/sdk/helpers'),
  canonicalWalletAccountId: (id: string) => id,
  sameWalletAccountId: (left: string, right: string) => left === right
}));
jest.mock('lib/miden/sdk/miden-client', () => ({
  withWasmClientLock: (operation: (hold: object) => Promise<unknown>) => mockHarness.lock(operation),
  getCurrentWasmLockHold: () => mockHarness.hold,
  assertWasmHoldCurrent: (hold: object) => {
    if (hold !== mockHarness.hold) throw new Error('Synthetic WASM hold lost');
  }
}));
jest.mock('lib/miden/guardian/signer', () => ({
  WalletSigner: class {
    readonly scheme = 'ecdsa';
    constructor(
      readonly publicKey: string,
      readonly commitment: string
    ) {}
    signRequest = async () => mockHarness.authenticate();
    signAccountIdWithTimestamp = async () => mockHarness.authenticate();
    signCommitment = async () => mockHarness.authenticate();
  }
}));
jest.mock('@openzeppelin/guardian-client', () => ({
  ...jest.requireActual('@openzeppelin/guardian-client'),
  GuardianHttpError: class extends Error {},
  GuardianHttpClient: class {
    private signer?: Signer;
    constructor(private readonly endpoint: string) {}
    setSigner(signer: Signer) {
      this.signer = signer;
    }
    getState = async () => ({ createdAt: '2026-01-01T00:00:00Z' });
    getDeltaProposals = async () => [];
    getDeltaHistory = async (_account: string, options: { cursor?: string }): Promise<HistoryPage> =>
      mockHarness.page(this.endpoint, options.cursor);
    getDelta = async (accountId: string, nonce: number): Promise<DeltaObject> => {
      const signer = this.signer;
      if (!signer) throw new Error('Synthetic client has no installed signer');
      return mockHarness.delta(this.endpoint, nonce, async () =>
        signer.signAccountIdWithTimestamp(accountId, Math.floor(Date.now() / 1000))
      );
    };
  }
}));
jest.mock('./miden-client-proxy', () => ({
  midenClientProxy: {
    getAccount: async () => ({
      vault: () => ({ fungibleAssets: () => [] }),
      nonce: () => ({ asInt: () => 0n })
    }),
    drainPrivateNoteTransport: async () => undefined,
    importRecoveryNoteBytes: async () => ({ imported: 0, failures: 0 }),
    resolveRecoveryScanRange: async () => ({ startBlock: 0, latestBlock: 0 }),
    recoverPublicNotesRange: async () => ({ imported: 0, failures: 0 }),
    decodeGuardianHistoryWithP2ideCandidates: (encoded: string) => mockHarness.decode(Number(encoded)),
    importGuardianHistoryP2ideNoteCandidates: (candidates: {
      fullNotes: Array<{ id: string; bytes: Uint8Array }>;
      partialPublicNoteIds: string[];
    }) => mockHarness.importCandidates(candidates),
    getGuardianResultCommitment: () => mockHarness.commitment()
  }
}));
jest.mock('./sync-manager', () => ({ doSync: async () => undefined }));
jest.mock('./store', () => ({
  store: { getState: () => ({ vault: mockHarness.locked ? null : mockVault }) },
  accountsUpdated: () => undefined
}));
jest.mock('./guardian-history-recovery', () => {
  const actual = jest.requireActual<typeof import('./guardian-history-recovery')>('./guardian-history-recovery');
  return {
    ...actual,
    recoverGuardianHistory: async (...args: Parameters<typeof actual.recoverGuardianHistory>) => {
      mockHarness.historyRuns++;
      mockHarness.logical = 0;
      const result = await actual.recoverGuardianHistory(...args);
      mockHarness.directResults.push(result);
      mockHarness.stamp('t_direct_recovery_return');
      return result;
    }
  };
});

const RECORDS = 1_214;
const STALL_WALL_MS = 300_000;
const CURRENT = 'https://current.synthetic.invalid';
const PREVIOUS = 'https://previous.synthetic.invalid';
const LOCAL_NONCE = 1_190;
const PAYBACK_NONCE = 1_165;
const ORDER_NONCE = 1_164;
const EPOCH = Date.parse('2026-11-20T00:00:00Z');
const wallNow = () => jest.getRealSystemTime();
const mockStorage = new Map<string, unknown>();
const account: WalletAccount = {
  publicKey: 'synthetic-account',
  name: 'Synthetic',
  type: WalletType.Guardian,
  isPublic: false,
  hdIndex: 0,
  coldPublicKey: 'synthetic-cold',
  authScheme: 'ecdsa',
  guardianNoteRecoveryPending: true
};
const mockIntercom = {
  request: async (request: { type: WalletMessageType }) => {
    if (request.type !== WalletMessageType.GetStateRequest) throw new Error(`Unexpected intercom ${request.type}`);
    return {
      type: WalletMessageType.GetStateResponse,
      state: { status: WalletStatus.Ready, accounts: [account], currentAccount: account, networks: [], settings: {} }
    };
  },
  subscribe: () => () => undefined
};
const mockVault = {
  setGuardianNoteRecoveryPending: async (id: string, pending: boolean) => {
    if (id !== account.publicKey || pending) throw new Error('Unexpected synthetic flag write');
    mockHarness.pending = pending;
    mockHarness.notesAtFlagClear = mockHarness.completedNotes.length;
    mockHarness.stamp('t_pending_flag_cleared');
    return [{ ...account, guardianNoteRecoveryPending: pending }];
  }
};

const timestamp = (nonce: number) => new Date(EPOCH - (RECORDS - nonce) * 1_000).toISOString();
const rowId = (nonce: number) => `guardian-history:testnet:synthetic-account:synthetic-commitment-${nonce}`;
const headKey = `completed-${rowId(RECORDS)}`;
const historyEntry = (nonce: number): HistoryEntry => ({
  nonce,
  status: 'canonical',
  timestamp: timestamp(nonce),
  newCommitment: `synthetic-commitment-${nonce}`,
  inputNotes: [],
  outputNotes: [],
  decodeWarnings: []
});
const canonicalDelta = (nonce: number): DeltaObject => ({
  accountId: account.publicKey,
  nonce,
  prevCommitment: `synthetic-commitment-${nonce - 1}`,
  newCommitment: `synthetic-commitment-${nonce}`,
  deltaPayload: { txSummary: { data: String(nonce) }, signatures: [] },
  status: { status: 'canonical', timestamp: timestamp(nonce) },
  metadata: {
    proposal: {
      proposalType:
        nonce === ORDER_NONCE ? 'swap' : nonce === PAYBACK_NONCE || nonce % 7 === 0 ? 'consume_notes' : 'p2id'
    }
  }
});
function summary(nonce: number): GuardianSummary {
  const consume = nonce === PAYBACK_NONCE || (nonce !== ORDER_NONCE && nonce % 7 === 0);
  return {
    accountId: account.publicKey,
    inputNotes: consume
      ? [
          {
            id: `synthetic-input-${nonce}`,
            visibility: 'public',
            sender: 'synthetic-sender',
            assets: [{ faucetId: nonce === PAYBACK_NONCE ? 'synthetic-requested' : 'synthetic-asset', amount: '7' }],
            swap: nonce === PAYBACK_NONCE ? { orderId: '77' } : undefined
          }
        ]
      : [],
    outputNotes: [0, 1].map(index => ({
      id: `synthetic-output-${nonce}-${index}`,
      visibility: 'public',
      recipient: 'synthetic-recipient',
      assets: consume ? [] : [{ faucetId: 'synthetic-asset', amount: '7' }],
      swap:
        nonce === ORDER_NONCE && index === 0
          ? { orderId: '77', requestedAsset: { faucetId: 'synthetic-requested', amount: '14' } }
          : undefined
    }))
  };
}

interface Stamp {
  fakeMs: number;
  wallMs: number;
}
type HistoryResult = Awaited<ReturnType<typeof import('./guardian-history-recovery').recoverGuardianHistory>>;
class SyntheticHistory {
  readonly operators: string[];
  readonly nonces = Array.from({ length: RECORDS }, (_, index) => RECORDS - index);
  readonly due = new Map<() => void, number>();
  readonly releases = new Set<() => void>();
  readonly events: Record<string, Stamp> = {};
  readonly completedNotes: string[] = [];
  readonly requested: Array<{ endpoint: string; nonce: number }> = [];
  readonly decoded: number[] = [];
  readonly directResults: HistoryResult[] = [];
  readonly checkpointSnapshots: Array<{ operator: string; cursor?: string; completed: boolean; notes: number }> = [];
  readonly uncompletedQueries = { started: 0, settled: 0, settledMs: 0, maxSettledMs: 0, durations: [] as number[] };
  historyRuns = 0;
  accountIdReads = 0;
  stalledSnapshotReads = 0;
  snapshotStallsOutstanding = 0;
  openTransactions = 0;
  dueAtStallStart = 0;
  pending = true;
  locked = false;
  hold: object | null = null;
  raw = 0;
  peakRaw = 0;
  activeWasm = 0;
  peakWasm = 0;
  consumers = 0;
  peakConsumers = 0;
  logical = 0;
  peakLogical = 0;
  pageCount = 0;
  rawEntries = 0;
  commits = 0;
  inserts = 0;
  uniqueRows = 0;
  notesAtFlagClear = -1;
  authCalls = 0;
  commitmentCalls = 0;
  proofRpcCalls = 0;
  proofRpcMs = 0;
  guardianDeltaMs = 0;
  wasmWaitMs = 0;
  wasmExecMs = 0;
  decodeCalls = 0;
  importBatches = 0;
  cancelling = false;
  pauseNote: string | undefined;
  pauseReached = false;
  pausedImport: (() => void) | undefined;
  private chain = Promise.resolve();
  private readonly startFake = Date.now();
  private readonly startWall = wallNow();

  constructor(readonly overlap: boolean) {
    this.operators = overlap ? [CURRENT, PREVIOUS] : [CURRENT];
    this.stamp('t_start');
  }
  stamp(event: string) {
    this.events[event] = { fakeMs: Date.now() - this.startFake, wallMs: wallNow() - this.startWall };
  }
  reportProgress() {
    console.info(
      'guardian-history-synthetic-progress',
      JSON.stringify({
        fakeMs: Date.now() - this.startFake,
        wallMs: wallNow() - this.startWall,
        pages: this.pageCount,
        requested: this.requested.length,
        decoded: this.decoded.length,
        completedNotes: this.completedNotes.length,
        raw: this.raw,
        consumers: this.consumers,
        activeWasm: this.activeWasm,
        lockHeld: this.hold !== null,
        due: this.due.size,
        nextDueMs: this.due.size ? Math.min(...this.due.values()) - Date.now() : null,
        commits: this.commits,
        checkpointSnapshots: this.checkpointSnapshots.length,
        firstPersisted: Boolean(this.events.t_first_persisted_recent_row),
        firstVisible: Boolean(this.events.t_first_visible_recent_row),
        allCheckpointsDone: Boolean(this.events.t_all_checkpoints_done),
        historyRuns: this.historyRuns,
        directReturns: this.directResults.length,
        uncompletedQueriesStarted: this.uncompletedQueries.started,
        uncompletedQueriesSettled: this.uncompletedQueries.settled,
        uncompletedQueriesOutstanding: this.uncompletedQueries.started - this.uncompletedQueries.settled,
        uncompletedQueriesSettledMs: this.uncompletedQueries.settledMs,
        uncompletedQueriesMaxSettledMs: this.uncompletedQueries.maxSettledMs,
        pending: this.pending,
        cancelling: this.cancelling
      })
    );
  }
  observeCheckpoints(value: unknown) {
    if (!value || typeof value !== 'object') return;
    const checkpoints: unknown = Reflect.get(value, 'checkpoints');
    if (!checkpoints || typeof checkpoints !== 'object') return;
    const rows: unknown[] = Object.values(checkpoints);
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const operator: unknown = Reflect.get(row, 'operator');
      const cursor: unknown = Reflect.get(row, 'cursor');
      if (typeof operator !== 'string') continue;
      this.checkpointSnapshots.push({
        operator,
        cursor: typeof cursor === 'string' ? cursor : undefined,
        completed: Reflect.get(row, 'completed') === true,
        notes: this.completedNotes.length
      });
    }
    if (
      rows.length === this.operators.length &&
      rows.every(row => row !== null && typeof row === 'object' && Reflect.get(row, 'completed') === true)
    )
      this.stamp('t_all_checkpoints_done');
  }
  async delay(ms: number) {
    if (this.cancelling) return;
    const deadline = Date.now() + ms;
    await new Promise<void>(resolve => {
      const release = () => {
        clearTimeout(timer);
        this.releases.delete(release);
        this.due.delete(release);
        resolve();
      };
      const timer = setTimeout(release, ms);
      this.releases.add(release);
      this.due.set(release, deadline);
    });
  }
  async lock<T>(operation: (hold: object) => Promise<T>): Promise<T> {
    const queuedAt = Date.now();
    const previous = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>(resolve => {
      release = resolve;
    });
    await previous;
    this.wasmWaitMs += Date.now() - queuedAt;
    const hold = {};
    this.hold = hold;
    try {
      return await operation(hold);
    } finally {
      this.hold = null;
      release();
    }
  }
  private async wasm(ms: number) {
    this.activeWasm++;
    this.peakWasm = Math.max(this.peakWasm, this.activeWasm);
    this.wasmExecMs += ms;
    try {
      await this.delay(ms);
    } finally {
      this.activeWasm--;
    }
  }
  async authenticate() {
    this.authCalls++;
    // A signature is WASM work, so it waits for the lock like the client operations it can now overlap with.
    await this.lock(() => this.wasm(5));
    return 'synthetic-signature';
  }
  async page(endpoint: string, cursor?: string): Promise<HistoryPage> {
    const nonces = this.overlap && endpoint === CURRENT ? this.nonces.slice(0, 22) : this.nonces;
    const offset = cursor === undefined ? 0 : Number(cursor);
    const page = nonces.slice(offset, offset + 50);
    this.pageCount++;
    this.rawEntries += page.length;
    return {
      entries: page.map(historyEntry),
      nextCursor: offset + 50 < nonces.length ? String(offset + 50) : undefined
    };
  }
  async delta(endpoint: string, nonce: number, authenticate: () => Promise<string>) {
    this.requested.push({ endpoint, nonce });
    this.raw++;
    this.logical++;
    this.peakRaw = Math.max(this.peakRaw, this.raw);
    this.peakLogical = Math.max(this.peakLogical, this.logical);
    try {
      await authenticate();
      const started = Date.now();
      await this.delay(100);
      this.guardianDeltaMs += Date.now() - started;
      return canonicalDelta(nonce);
    } finally {
      this.raw--;
    }
  }
  private async consume<T>(ms: number, result: () => T): Promise<T> {
    this.consumers++;
    this.peakConsumers = Math.max(this.peakConsumers, this.consumers);
    try {
      return await this.lock(async () => {
        await this.wasm(ms);
        return result();
      });
    } finally {
      this.consumers--;
    }
  }
  async decode(nonce: number) {
    this.decoded.push(nonce);
    this.decodeCalls++;
    this.logical--;
    const parsed = summary(nonce);
    // Realistic mix: ~10% own full P2IDE outputs, ~5% own public partial outputs, rest non-P2IDE (skipped).
    const fullNotes =
      nonce % 10 === 0 ? [{ id: `synthetic-output-${nonce}-0`, bytes: new Uint8Array([nonce & 0xff]) }] : [];
    const partialPublicNoteIds = nonce % 20 === 5 ? [`synthetic-output-${nonce}-1`] : [];
    return this.consume(5, () => ({
      summary: parsed,
      p2ideCandidates: { fullNotes, partialPublicNoteIds }
    }));
  }
  async importCandidates(candidates: {
    fullNotes: Array<{ id: string; bytes: Uint8Array }>;
    partialPublicNoteIds: string[];
  }) {
    const ids = [...candidates.fullNotes.map(note => note.id), ...candidates.partialPublicNoteIds];
    if (ids.length === 0) return;
    if (this.pauseNote && ids.includes(this.pauseNote) && !this.cancelling) {
      this.pauseReached = true;
      await new Promise<void>(resolve => {
        const release = () => {
          this.releases.delete(release);
          this.pausedImport = undefined;
          resolve();
        };
        this.pausedImport = release;
        this.releases.add(release);
      });
    }
    this.importBatches++;
    // Batched node proof read outside the WASM lock (up to 100 ids per request).
    const batches = Math.ceil(ids.length / 100);
    for (let i = 0; i < batches; i++) {
      this.proofRpcCalls++;
      const started = Date.now();
      await this.delay(80);
      this.proofRpcMs += Date.now() - started;
    }
    // Only the filtered reclaimable P2IDE notes enter the WASM lock for NoteFile import.
    await this.consume(ids.length * 5, () => undefined);
    this.completedNotes.push(...ids);
    this.stamp('t_all_notes_done');
  }
  async commitment() {
    this.commitmentCalls++;
    return this.consume(5, () => `synthetic-commitment-${LOCAL_NONCE}`);
  }
  cancel() {
    this.cancelling = true;
    this.locked = true;
    for (const release of [...this.releases]) release();
  }
}
let mockHarness: SyntheticHistory;

interface Backend {
  recovery: typeof import('./guardian-recovery');
  repo: typeof import('../repo');
  dispose: () => void;
}
function freshBackend(): Backend {
  let recovery!: typeof import('./guardian-recovery');
  let repo!: typeof import('../repo');
  const queryCounters = mockHarness.uncompletedQueries;
  let restoreQuery: () => void = () => undefined;
  jest.isolateModules(() => {
    repo = jest.requireActual<typeof import('../repo')>('../repo');
    jest.doMock('lib/miden/transaction/get', () => {
      const actual = jest.requireActual<typeof import('lib/miden/transaction/get')>('lib/miden/transaction/get');
      const instrumented = {
        ...actual,
        getAllUncompletedTransactions: async () => {
          // Keep late settlements with this fixture, including across backend resumes.
          const owner = queryCounters;
          const startedAt = performance.now();
          owner.started++;
          try {
            return await actual.getAllUncompletedTransactions();
          } finally {
            const elapsedMs = performance.now() - startedAt;
            owner.settled++;
            owner.settledMs += elapsedMs;
            owner.maxSettledMs = Math.max(owner.maxSettledMs, elapsedMs);
            owner.durations.push(elapsedMs);
          }
        }
      };
      restoreQuery = () => {
        instrumented.getAllUncompletedTransactions = actual.getAllUncompletedTransactions;
      };
      return instrumented;
    });
    try {
      recovery = jest.requireActual<typeof import('./guardian-recovery')>('./guardian-recovery');
    } catch (error) {
      restoreQuery();
      throw error;
    } finally {
      jest.dontMock('lib/miden/transaction/get');
    }
  });
  const seen = new WeakSet<Transaction>();
  const trackedTransactions = new WeakSet<Transaction>();
  const trackOpen = (transaction: Transaction) => {
    if (trackedTransactions.has(transaction)) return;
    if (!transaction.storeNames.includes(repo.transactions.name)) return;
    trackedTransactions.add(transaction);
    mockHarness.openTransactions += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      mockHarness.openTransactions -= 1;
    };
    transaction.on('complete', release);
    transaction.on('abort', release);
    transaction.on('error', release);
  };
  const database = repo.db;
  const createTransaction = database._createTransaction;
  database._createTransaction = function (mode, storeNames, schema, parentTransaction) {
    const transaction = createTransaction.call(this, mode, storeNames, schema, parentTransaction);
    trackOpen(transaction);
    return transaction;
  };
  const collectionPrototype = database.Collection.prototype;
  const originalToArray = collectionPrototype.toArray;
  const accountQuery = (collection: object) => {
    const context: unknown = Reflect.get(collection, '_ctx');
    if (!context || typeof context !== 'object') return false;
    if (Reflect.get(context, 'index') !== 'accountId') return false;
    const table: unknown = Reflect.get(context, 'table');
    return !!table && typeof table === 'object' && Reflect.get(table, 'name') === repo.transactions.name;
  };
  collectionPrototype.toArray = Dexie.override(originalToArray, toArray => {
    return function (this: typeof collectionPrototype, thenShortcut?: ThenShortcut<ITransaction[], ITransaction[]>) {
      const read = () => (thenShortcut === undefined ? toArray.call(this) : toArray.call(this, thenShortcut));
      if (!accountQuery(this)) return read();
      mockHarness.accountIdReads += 1;
      if (mockHarness.accountIdReads !== 2) return read();
      const harness = mockHarness;
      harness.stalledSnapshotReads += 1;
      harness.dueAtStallStart = harness.due.size;
      harness.snapshotStallsOutstanding += 1;
      let openGate: () => void = () => undefined;
      const gate = new Promise<void>(resolve => {
        openGate = resolve;
      });
      realSetTimeout(openGate, 100);
      return Dexie.Promise.resolve(gate)
        .then(read)
        .finally(() => {
          harness.snapshotStallsOutstanding -= 1;
        });
    };
  });
  const watch = (transaction: Transaction) => {
    if (seen.has(transaction)) return;
    seen.add(transaction);
    trackOpen(transaction);
    transaction.on('complete', () => {
      mockHarness.commits++;
      mockHarness.stamp('t_last_row');
    });
  };
  const creating = (_key: string, row: ITransaction, transaction: Transaction) => {
    watch(transaction);
    transaction.on('complete', () => {
      mockHarness.inserts++;
      if (row.id === rowId(RECORDS) && !mockHarness.events.t_first_persisted_recent_row) {
        mockHarness.stamp('t_first_persisted_recent_row');
      }
    });
  };
  const updating = (_changes: object, _key: string, _row: ITransaction, transaction: Transaction) => watch(transaction);
  repo.transactions.hook('creating', creating);
  repo.transactions.hook('updating', updating);
  return {
    recovery,
    repo,
    dispose: () => {
      restoreQuery();
      repo.transactions.hook('creating').unsubscribe(creating);
      repo.transactions.hook('updating').unsubscribe(updating);
      repo.db.close();
    }
  };
}

interface HistoryTestDiagnostics {
  closed: boolean;
  intervals: Set<ReturnType<typeof setInterval>>;
}
let testDiagnostics: HistoryTestDiagnostics;

async function pump(diagnostics: HistoryTestDiagnostics, done: () => boolean, limit = 400_000) {
  const start = Date.now();
  let idle = 0;
  let idleStartWall = 0;
  let lastProgress = '';
  let lastProgressWall = wallNow();
  let reports = 0;
  let diagnostic: ReturnType<typeof setInterval> | undefined;
  if (!diagnostics.closed) {
    const harness = mockHarness;
    harness.reportProgress();
    // Native timers report a stalled pump without advancing its fake clock.
    const interval = setInterval(() => {
      if (diagnostics.closed) return;
      harness.reportProgress();
      if (++reports === 120) {
        clearInterval(interval);
        diagnostics.intervals.delete(interval);
      }
    }, 30_000);
    diagnostic = interval;
    diagnostics.intervals.add(interval);
  }
  try {
    while (!done() && Date.now() - start <= limit) {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      if (done()) return;
      const due = Math.min(...mockHarness.due.values());
      // A scripted delay() stays on the fake clock. Jump to the next one only while no IndexedDB work is outstanding:
      // the page-snapshot stall, an open transactions-table transaction, or an uncompleted-transaction read.
      // advanceTimersByTimeAsync(0) above still flushes timers that are already expired.
      const indexedDbOutstanding =
        mockHarness.snapshotStallsOutstanding > 0 ||
        mockHarness.openTransactions > 0 ||
        mockHarness.uncompletedQueries.started !== mockHarness.uncompletedQueries.settled;
      if (Number.isFinite(due) && !indexedDbOutstanding) {
        idle = 0;
        await act(async () => {
          await jest.advanceTimersByTimeAsync(Math.max(0, due - Date.now()));
        });
      } else {
        // Real async work may be pending, so wait real time and count a stall only when no harness counter moves for
        // STALL_WALL_MS of wall time.
        const progress = `${mockHarness.requested.length}|${mockHarness.decoded.length}|${mockHarness.completedNotes.length}|${mockHarness.commits}|${mockHarness.pageCount}|${mockHarness.uncompletedQueries.settled}`;
        if (progress !== lastProgress) {
          lastProgress = progress;
          lastProgressWall = wallNow();
        }
        if (++idle === 1) idleStartWall = wallNow();
        await new Promise<void>(resolve => {
          realSetTimeout(resolve, 5);
        });
        if (wallNow() - lastProgressWall > STALL_WALL_MS) {
          throw new Error(
            `Synthetic barrier not reached: ${JSON.stringify({
              events: mockHarness.events,
              raw: mockHarness.raw,
              notes: mockHarness.completedNotes.length,
              stalledWallMs: wallNow() - lastProgressWall,
              idleIterations: idle,
              idleStartWall,
              queriesStarted: mockHarness.uncompletedQueries.started,
              queriesSettled: mockHarness.uncompletedQueries.settled
            })}`
          );
        }
      }
    }
    if (!done()) throw new Error('Synthetic fake-clock safety ceiling exceeded');
  } finally {
    if (diagnostic) {
      clearInterval(diagnostic);
      diagnostics.intervals.delete(diagnostic);
    }
  }
}

const originalFetch = globalThis.fetch;
const originalMatchMedia = window.matchMedia;
const mockUnexpectedFetch = jest.fn(async () => {
  throw new Error('Unexpected live fetch in synthetic recovery');
});
beforeAll(() => {
  globalThis.fetch = mockUnexpectedFetch;
  window.matchMedia = (media: string): MediaQueryList => ({
    matches: true,
    media,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false
  });
});
afterAll(() => {
  globalThis.fetch = originalFetch;
  window.matchMedia = originalMatchMedia;
});
beforeEach(() => {
  testDiagnostics = { closed: false, intervals: new Set() };
});
afterEach(() => {
  testDiagnostics.closed = true;
  for (const interval of testDiagnostics.intervals) clearInterval(interval);
  testDiagnostics.intervals.clear();
  cleanup();
  jest.useRealTimers();
});

async function fixture(overlap: boolean, diagnostics: HistoryTestDiagnostics) {
  mockStorage.clear();
  await transactions.clear();
  await clearGuardianHistoryCheckpoints();
  await transactions.put({
    id: 'synthetic-rich-local',
    accountId: account.publicKey,
    status: ITransactionStatus.Completed,
    type: 'execute',
    initiatedAt: Math.floor(Date.parse(timestamp(LOCAL_NONCE)) / 1000),
    completedAt: Math.floor(Date.parse(timestamp(LOCAL_NONCE)) / 1000),
    displayIcon: 'SEND',
    resultBytes: new Uint8Array([1]),
    extraInputs: { destinationAddress: 'synthetic-destination', retainedLocalDetail: 'rich-local' }
  });
  jest.useFakeTimers({ now: EPOCH, doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'performance'] });
  mockHarness = new SyntheticHistory(overlap);
  const backend = freshBackend();
  const observer = new MutationObserver(() => {
    if (!mockHarness.events.t_first_visible_recent_row && document.querySelector(`[data-entry-key="${headKey}"]`)) {
      mockHarness.stamp('t_first_visible_recent_row');
    }
  });
  observer.observe(document.body, { subtree: true, childList: true });
  let view: ReturnType<typeof render> | undefined;
  try {
    await act(async () => {
      view = render(
        <SWRConfig value={{ provider: () => new Map() }}>
          <WalletStoreProvider>
            <MidenContextProvider>
              <PageActiveContext.Provider value={true}>
                <History address={account.publicKey} fullHistory />
              </PageActiveContext.Provider>
            </MidenContextProvider>
          </WalletStoreProvider>
        </SWRConfig>
      );
    });
  } catch (error) {
    observer.disconnect();
    backend.dispose();
    throw error;
  }
  return {
    backend,
    dispose: async () => {
      mockHarness.cancel();
      try {
        await pump(
          diagnostics,
          () =>
            mockHarness.raw === 0 &&
            mockHarness.consumers === 0 &&
            mockHarness.directResults.length === mockHarness.historyRuns
        );
        for (let index = 0; index < 20; index++) {
          await act(async () => {
            await jest.advanceTimersByTimeAsync(0);
          });
        }
      } finally {
        try {
          await act(async () => {
            view?.unmount();
          });
        } finally {
          observer.disconnect();
          backend.dispose();
          jest.useRealTimers();
        }
      }
    }
  };
}

async function finish(backend: Backend, diagnostics: HistoryTestDiagnostics) {
  await pump(diagnostics, () => !mockHarness.pending);
  await pump(diagnostics, () => mockHarness.directResults.length > 0);
  const state = await readGuardianHistoryState();
  expect(Object.values(state.checkpoints)).toHaveLength(mockHarness.operators.length);
  expect(Object.values(state.checkpoints).every(checkpoint => checkpoint.completed && !checkpoint.failure)).toBe(true);
  expect(mockHarness.directResults.at(-1)).toMatchObject({ deferred: false, sourceFailures: 0, deferredSources: 0 });
  expect(mockHarness.notesAtFlagClear).toBe(mockHarness.completedNotes.length);
  expect(mockHarness.events.t_all_checkpoints_done).toBeDefined();
  expect(mockHarness.events.t_pending_flag_cleared!.fakeMs).toBeGreaterThanOrEqual(
    mockHarness.events.t_all_checkpoints_done!.fakeMs
  );
  expect(mockHarness.events.t_all_checkpoints_done!.fakeMs).toBeGreaterThanOrEqual(
    mockHarness.events.t_all_notes_done!.fakeMs
  );
  expect(mockHarness.inserts).toBe(RECORDS - 1);
  expect(await transactions.count()).toBe(RECORDS);
  const expectedNotes = mockHarness.nonces
    .flatMap(nonce => [
      ...(nonce % 10 === 0 ? [`synthetic-output-${nonce}-0`] : []),
      ...(nonce % 20 === 5 ? [`synthetic-output-${nonce}-1`] : [])
    ])
    .sort();
  expect([...new Set(mockHarness.completedNotes)].sort()).toEqual(expectedNotes);
  const rows = await transactions.toArray();
  mockHarness.uniqueRows = rows.length;
  expect(rows.map(row => row.id).sort()).toEqual(
    mockHarness.nonces.map(nonce => (nonce === LOCAL_NONCE ? 'synthetic-rich-local' : rowId(nonce))).sort()
  );
  expect(Object.values(state.checkpoints).map(checkpoint => checkpoint.entryCount)).toEqual(
    mockHarness.overlap ? [22, RECORDS] : [RECORDS]
  );
  expect(mockHarness.peakRaw).toBeLessThanOrEqual(6);
  expect(mockHarness.peakLogical).toBeLessThanOrEqual(6);
  expect(mockHarness.peakWasm).toBe(1);
  expect(mockHarness.peakConsumers).toBe(1);
  expect(mockUnexpectedFetch).not.toHaveBeenCalled();
  const local = await transactions.get('synthetic-rich-local');
  expect(local?.extraInputs).toEqual({
    destinationAddress: 'synthetic-destination',
    retainedLocalDetail: 'rich-local'
  });
  expect(local?.recovered).toBeUndefined();
  const order = await transactions.get(rowId(ORDER_NONCE));
  expect(order?.extraInputs.autoConsume).toBe(false);
  expect(order?.extraInputs.settledAt).toBeUndefined();
  expect(order?.extraInputs.expiresAt).toBeUndefined();
  expect((await transactions.get(rowId(PAYBACK_NONCE)))?.extraInputs.swapOrderTxId).toBe(order?.id);
  expect(await backend.repo.transactions.count()).toBe(RECORDS);
}

function measurements(label: string) {
  const events = mockHarness.events;
  const firstPersistedMs = events.t_first_persisted_recent_row?.fakeMs ?? Infinity;
  const firstVisibleMs = events.t_first_visible_recent_row?.fakeMs ?? Infinity;
  const fullCompletionMs = events.t_pending_flag_cleared?.fakeMs ?? Infinity;
  const result = {
    label,
    events,
    firstPersistedMs,
    firstVisibleMs,
    fullCompletionMs,
    pages: mockHarness.pageCount,
    rawEntries: mockHarness.rawEntries,
    deltaCalls: mockHarness.requested.length,
    completedOutputs: mockHarness.completedNotes.length,
    uniqueRows: mockHarness.uniqueRows,
    preexistingLocalRows: 1,
    notesAtFlagClear: mockHarness.notesAtFlagClear,
    uniqueOutputs: new Set(mockHarness.completedNotes).size,
    commits: mockHarness.commits,
    inserts: mockHarness.inserts,
    authCalls: mockHarness.authCalls,
    commitmentCalls: mockHarness.commitmentCalls,
    decodeCalls: mockHarness.decodeCalls,
    importBatches: mockHarness.importBatches,
    proofRpcCalls: mockHarness.proofRpcCalls,
    proofRpcMs: mockHarness.proofRpcMs,
    guardianDeltaMs: mockHarness.guardianDeltaMs,
    wasmWaitMs: mockHarness.wasmWaitMs,
    wasmExecMs: mockHarness.wasmExecMs,
    peakRaw: mockHarness.peakRaw,
    peakLogical: mockHarness.peakLogical,
    peakWasmByRealm: { inline: mockHarness.peakWasm },
    peakSdkConsumers: mockHarness.peakConsumers,
    headIdentity: rowId(RECORDS),
    checkpoints: mockHarness.checkpointSnapshots,
    controlledOverheadMs: { page: 0, metadata: 0, signerSetup: 0, commitment: 5, pendingNoteScan: 0 }
  };
  console.info('guardian-history-synthetic', JSON.stringify(result));
  return result;
}

const SAMPLES = 5;
// One sample per test so each is selectable with -t and has its own wall timeout; the whole-loop 180s limit was
// smaller than a single sample's real wall time.
it.each(Array.from({ length: SAMPLES }, (_, index) => index + 1))(
  'benchmarks first visible history and complete recovery for 1214 synthetic records sample %d',
  async sampleNumber => {
    const index = sampleNumber - 1;
    const diagnostics = testDiagnostics;
    const test = await fixture(false, diagnostics);
    try {
      expect(await test.backend.recovery.maybeStartGuardianRecovery(account)).toBe(true);
      await finish(test.backend, diagnostics);
      // The normal SWR poll is allowed to draw the known head, never forced through mutate or a shorter interval.
      if (!mockHarness.events.t_first_visible_recent_row) {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(10_000);
        });
        await pump(diagnostics, () => Boolean(mockHarness.events.t_first_visible_recent_row));
      }
      expect(mockHarness.pageCount).toBe(25);
      expect(mockHarness.rawEntries).toBe(RECORDS);
      expect(mockHarness.completedNotes).toHaveLength(182);
      expect(mockHarness.proofRpcCalls).toBe(25);
      expect(mockHarness.commits).toBeLessThanOrEqual(130);
      expect(document.querySelector(`[data-entry-key="${headKey}"]`)).not.toBeNull();
      expect(document.querySelector('[data-entry-key]')?.getAttribute('data-entry-key')).toBe(headKey);
      const sample = measurements(`A-${index + 1}`);
      // Logged before teardown, so these wall figures carry no cancel or dispose time.
      const durations = mockHarness.uncompletedQueries.durations;
      const buckets: number[] = [];
      for (let start = 0; start < durations.length; start += 200) {
        const slice = durations.slice(start, start + 200);
        buckets.push(Math.round((slice.reduce((sum, value) => sum + value, 0) / slice.length) * 100) / 100);
      }
      console.info(
        'guardian-history-synthetic-sample',
        JSON.stringify({
          sample: index + 1,
          wallMsAtFlagCleared: sample.events.t_pending_flag_cleared?.wallMs,
          wallMsAtAllCheckpointsDone: sample.events.t_all_checkpoints_done?.wallMs,
          wallMsAtFirstVisible: sample.events.t_first_visible_recent_row?.wallMs,
          queriesStarted: mockHarness.uncompletedQueries.started,
          queriesSettled: mockHarness.uncompletedQueries.settled,
          queriesSettledMs: mockHarness.uncompletedQueries.settledMs,
          queriesMaxMs: mockHarness.uncompletedQueries.maxSettledMs,
          meanQueryMsPer200Queries: buckets,
          stalledSnapshotReads: mockHarness.stalledSnapshotReads,
          dueAtStallStart: mockHarness.dueAtStallStart
        })
      );
      expect(mockHarness.stalledSnapshotReads).toBeGreaterThanOrEqual(1);
      expect(mockHarness.dueAtStallStart).toBeGreaterThan(0);
      expect(sample.firstPersistedMs).toBeLessThanOrEqual(200);
      // The History view polls every 10,000 ms, so this metric is quantized by that poll and the budget is margin over it.
      expect(sample.firstVisibleMs).toBeLessThanOrEqual(10_500);
      expect(sample.fullCompletionMs).toBeLessThanOrEqual(60_000);
    } finally {
      await test.dispose();
    }
  },
  3_000_000
);

it('completes overlapping synthetic sources without duplicate receipts', async () => {
  const diagnostics = testDiagnostics;
  const test = await fixture(true, diagnostics);
  try {
    expect(await test.backend.recovery.maybeStartGuardianRecovery(account)).toBe(true);
    await finish(test.backend, diagnostics);
    expect(mockHarness.rawEntries).toBe(1_236);
    expect(mockHarness.completedNotes).toHaveLength(185);
    expect(mockHarness.pageCount).toBe(26);
    const head = await transactions.get(rowId(RECORDS));
    expect(head?.recovery?.operators).toEqual([CURRENT, PREVIOUS]);
    measurements('B');
  } finally {
    await test.dispose();
  }
}, 90_000);

it('resumes synthetic history without skipping note completion', async () => {
  const diagnostics = testDiagnostics;
  const test = await fixture(true, diagnostics);
  let resumed: Backend | undefined;
  try {
    mockHarness.pauseNote = `synthetic-output-1210-0`;
    expect(await test.backend.recovery.maybeStartGuardianRecovery(account)).toBe(true);
    await pump(diagnostics, () => mockHarness.pauseReached);
    const headRow = await transactions.get(rowId(RECORDS));
    expect(headRow).toBeDefined();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10_000);
    });
    await pump(diagnostics, () => Boolean(mockHarness.events.t_first_visible_recent_row));
    expect(document.querySelector(`[data-entry-key="${headKey}"]`)).not.toBeNull();
    const headSnapshot = await readGuardianHistoryState();
    expect(
      Object.values(headSnapshot.checkpoints).every(checkpoint => !checkpoint.completed && !checkpoint.cursor)
    ).toBe(true);
    expect(mockHarness.pending).toBe(true);
    mockHarness.locked = true;
    mockHarness.pausedImport?.();
    await pump(diagnostics, () => mockHarness.directResults.length === 1);
    await pump(diagnostics, () => mockHarness.raw === 0 && mockHarness.consumers === 0);
    const firstCompletedNotes = mockHarness.completedNotes.length;
    const progress = await fetchGuardianNoteRecoveryProgress(account.publicKey);
    expect(progress?.historyGeneration).toBe(headSnapshot.generation);

    mockHarness.locked = false;
    mockHarness.pauseNote = `synthetic-output-1160-0`;
    mockHarness.pauseReached = false;
    resumed = freshBackend();
    expect(await resumed.recovery.maybeStartGuardianRecovery(account)).toBe(true);
    await pump(diagnostics, () => mockHarness.pauseReached);
    const pageSnapshot = await readGuardianHistoryState();
    const previous = Object.values(pageSnapshot.checkpoints).find(checkpoint => checkpoint.operator === PREVIOUS);
    expect(previous).toMatchObject({ cursor: '50', entryCount: 50, completed: false });
    expect(mockHarness.pending).toBe(true);
    mockHarness.locked = true;
    mockHarness.pausedImport?.();
    await pump(diagnostics, () => mockHarness.directResults.length === 2);
    await pump(diagnostics, () => mockHarness.raw === 0 && mockHarness.consumers === 0);
    const secondCompletedNotes = mockHarness.completedNotes.length;
    resumed.dispose();
    mockHarness.locked = false;
    mockHarness.pauseNote = undefined;
    resumed = freshBackend();
    expect(await resumed.recovery.maybeStartGuardianRecovery(account)).toBe(true);
    await finish(resumed, diagnostics);
    expect((await readGuardianHistoryState()).generation).toBe(headSnapshot.generation);
    // Each paused batch returns without advancing the checkpoint, so the interrupted page replays its notes.
    expect(firstCompletedNotes).toBe(3);
    expect(secondCompletedNotes).toBe(21);
    expect(mockHarness.completedNotes).toHaveLength(195);
    expect(mockHarness.rawEntries).toBe(1_308);
    expect(mockHarness.pageCount).toBe(28);
    measurements('C');
  } finally {
    try {
      await test.dispose();
    } finally {
      resumed?.recovery.releaseGuardianRecoveriesOnLock();
      resumed?.dispose();
    }
  }
}, 120_000);
