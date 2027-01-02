/* eslint-disable import/first */
/**
 * Coverage tests for `src/offscreen/main.ts` — the offscreen document that
 * boots the multi-threaded rayon WASM pool and answers OFFSCREEN_PROVE
 * requests over chrome.runtime.
 *
 * The module has NO exports; everything happens as top-level side effects at
 * import time (init() → getWasmOrThrow → initThreadPool → OFFSCREEN_READY) plus
 * a chrome.runtime.onMessage listener. So each scenario re-imports the module
 * with `jest.resetModules()` after arranging:
 *   - a hand-rolled `chrome` mock whose onMessage.addListener captures the
 *     registered listener so we can invoke it directly, and whose sendMessage
 *     we can make resolve or reject.
 *   - `self.crossOriginIsolated` and `navigator.hardwareConcurrency` globals.
 *   - a per-test-controllable `@miden-sdk/miden-sdk/lazy` mock (via the global
 *     `__off` control object) exposing getWasmOrThrow / initThreadPool /
 *     WebClient / TransactionResult / TransactionProver.
 *
 * The jest.mock factory below overrides the repo's default wasmMock.js mapping
 * (which doesn't export any of the symbols this module needs).
 */

import {
  encodeArg,
  OFFSCREEN_OP_STARTED,
  OFFSCREEN_RELOAD_ENDPOINTS,
  OFFSCREEN_SIGN_REQUEST,
  OFFSCREEN_SUBMIT_GATE
} from 'lib/miden/back/offscreen-codec';
import { GuardianHistoryDataError } from 'lib/miden/guardian/history-errors';
import { CHAIN_TIP_READ_TIMEOUT_MS } from 'lib/miden/guardian/proof-freshness';

type Listener = (msg: any, sender: any, sendResponse: (r?: any) => void) => boolean | undefined;

const G = globalThis as any;
const originalE2eFlag = process.env.MIDEN_E2E_TEST;
const mockRestoreFetchFaults = jest.fn<Promise<void>, []>();
jest.mock('lib/miden/guardian/history-storage', () => {
  const actual = jest.requireActual('lib/miden/guardian/history-storage');
  return { ...actual, withWalletRecoveryLifetime: jest.fn(actual.withWalletRecoveryLifetime) };
});

jest.mock('./e2e-fetch-faults', () => ({ restoreOffscreenFetchFaults: () => mockRestoreFetchFaults() }), {
  virtual: true
});
const mockAssertGuardianAuthorization = jest.fn(async (..._args: unknown[]): Promise<number | undefined> => undefined);
jest.mock('../lib/miden/sdk/test-guardian-authorization', () => ({
  assertTestGuardianRequestAuthorization: (...args: unknown[]) => mockAssertGuardianAuthorization(...args)
}));

// This spec has no static import/export, so without a module marker TS treats it
// as a global script and its top-level helpers (logSpy/flush/loadModule/…) collide
// with identically-named globals in sibling spec files (TS2451/TS2393). The empty
// export makes it a module so every top-level declaration is file-scoped. It is a
// pure module marker, not a test-helper export, hence the jest/no-export override.
// eslint-disable-next-line jest/no-export
export {};

// Override the moduleNameMapper → wasmMock.js binding for the lazy subpath.
// The factory decides `initThreadPool`'s presence at import time from the
// `hasInitThreadPool` flag (set before each `await import`), and delegates
// every call to jest.fns on the `__off` control object so per-test behaviour
// (resolve / reject / return values) is fully controllable.

jest.mock('lib/settings/helpers', () => ({
  ...jest.requireActual('lib/settings/helpers'),
  isCrashReportingEnabledAsync: jest.fn(async () => true)
}));

jest.mock('lib/miden-chain/native-asset', () => ({
  cacheScope: () => 'offscreen-rpc|devnet',
  getNativeAssetIdSync: () => null,
  getVerificationBaseFeeSync: () => null,
  captureNativeAssetSnapshot: (scope: string) => ({ scope, revision: 0 }),
  setNativeAssetPublisher: (publisher: (id: string, scope: string) => Promise<void>) => {
    G.__off.nativePublisher = publisher;
  },
  recordSyncedFeeFaucetId: jest.fn(async (id: string, snapshot: { scope: string }, assertLive: () => void) => {
    assertLive();
    try {
      await G.__off.nativePublisher(id, snapshot.scope);
    } catch {
      return false;
    }
    assertLive();
    return true;
  })
}));
// A tip read runs on an RpcClient of its own, outside the client this suite fakes.
jest.mock('lib/miden/sdk/pswap-order-note', () => ({
  ...jest.requireActual('lib/miden/sdk/pswap-order-note'),
  readChainTip: (...a: any[]) => (globalThis as any).__off.readChainTip(...a)
}));
jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  const g = globalThis as any;
  const mod: any = {
    getWasmOrThrow: (...a: any[]) => g.__off.getWasmOrThrow(...a),
    Address: {
      fromAccountId: (accountId: { canonical: string }) => ({ toBech32: () => accountId.canonical })
    },
    NetworkId: { testnet: () => 'testnet' },
    InputNoteState: { ConsumedAuthenticatedLocal: 'local-auth', ConsumedUnauthenticatedLocal: 'local-unauth' },
    WebClient: class {
      constructor() {
        g.__off.webClientCtorCount++;
      }
    },
    TransactionResult: {
      deserialize: (...a: any[]) => g.__off.deserializeTxResult(...a)
    },
    // Slice 6a: the guardianPipeline DISPATCH deserializes the co-signed request
    // bytes back into a TransactionRequest before executing it.
    TransactionRequest: {
      deserialize: (...a: any[]) => g.__off.deserializeTxRequest(...a)
    },
    // Slice 7b: the sendPrivateNote DISPATCH re-hydrates the relayed note from the
    // raw bytes that crossed the boundary.
    Note: {
      deserialize: (...a: any[]) => g.__off.deserializeNote(...a)
    },
    TransactionProver: {
      deserialize: (...a: any[]) => g.__off.deserializeProver(...a),
      newLocalProver: (...a: any[]) => g.__off.newLocalProver(...a)
    },
    // #945: a worker proof comes back as bytes and is rebuilt here for submitProven.
    ProvenTransaction: {
      deserialize: (bytes: Uint8Array) => g.__off.deserializeProof(bytes)
    }
  };
  // Single-threaded SDK builds simply don't export initThreadPool; model that
  // by omitting the property entirely so `typeof initThreadPool !== 'function'`.
  if (g.__off.hasInitThreadPool) {
    mod.initThreadPool = (...a: any[]) => g.__off.initThreadPool(...a);
  }
  return mod;
});

// The offscreen doc now owns the full client singleton (issue #260 §3.4); mock
// the SW-side accessor so OFFSCREEN_CALL dispatch is fully controllable and the
// real client graph never loads. Harmless to the OFFSCREEN_PROVE tests, which
// never touch getMidenClient. `withWasmClientLock` / `yieldWasmClientLock` are a
// real (tiny) mutex sharing one lock so W1's serialization of concurrent
// OFFSCREEN_CALLs — and follow-up #1's mutex-yield during the commit-wait sleep —
// are BOTH testable against the same lock; its closure state resets per test
// because loadModule() re-runs this factory after jest.resetModules().
jest.mock('lib/miden/sdk/miden-client', () => {
  const g = globalThis as any;
  const { WasmClientPoisonedError: PoisonError } = jest.requireActual('lib/miden/sdk/wasm-client-poison');
  let locked = false;
  const waiters: Array<() => void> = [];
  const acquire = async (): Promise<void> => {
    if (!locked) {
      locked = true;
      return;
    }
    await new Promise<void>(resolve => waiters.push(resolve));
  };
  const release = (): void => {
    const next = waiters.shift();
    if (next) next();
    else locked = false;
  };
  // Issue #775: eviction is not cancellation. The real lock rejects the WAITER
  // with a poisoned error and releases the mutex, while the operation keeps
  // running — which is the only state in which a corpse and its successor are
  // both live. `g.__off.evictHolder()` reproduces exactly that, so the offscreen
  // behaviours that depend on it (a stamp under the corpse's own id, a sign the
  // corpse must not get) are reachable from a test. Exported off the mock module
  // rather than the `__off` control object, whose contents are replaced per test.
  let evictCurrent: (() => void) | null = null;
  // The newest hold's own operation, which an eviction abandons rather than settles:
  // what it rejects with is the abandoned flow's outcome, not the waiter's (#945).
  let lastRunning: Promise<unknown> | null = null;
  // Issue #775: each hold gets an IDENTITY, mirroring the real module, because the
  // behaviours under test turn on whether a yielding flow still owns the mutex.
  // A single shared token cannot express that — with one, an evicted flow's yield
  // still queues on `acquire()` and therefore can never observe a successor
  // holding the lock, which is the entire hazard.
  let currentHold: object | null = null;
  // Holds that were EVICTED. The real module sets `killed` on the holder, and its
  // in-flight yield then reacquires, sees the flag and hands the mutex straight
  // back WITHOUT becoming owner again. Modelling only the release let an evicted
  // flow reclaim ownership on the way out of its sleep, which made every
  // hold-liveness guard downstream of a yield look satisfied — the corpse read as
  // the legitimate owner, which is exactly the state those guards exist to reject.
  const deadHolds = new WeakSet<object>();
  const lockOptionsSeen: Array<unknown> = [];
  const withWasmClientLock = async <T>(op: (hold: object) => Promise<T>, options?: unknown): Promise<T> => {
    lockOptionsSeen.push(options);
    await acquire();
    let settled = false;
    const releaseOnce = (): void => {
      if (settled) return;
      settled = true;
      if (currentHold === hold) currentHold = null;
      release();
    };
    const evicted = new Promise<never>((_resolve, reject) => {
      evictCurrent = () => {
        // The operation is deliberately NOT awaited or cancelled here.
        deadHolds.add(hold);
        releaseOnce();
        // The REAL class, not a look-alike `Error`. `handleCall` forwards
        // `errorName`/`errorReason` only for `WasmClientPoisonedError`, and the SW's
        // kill classifiers key off exactly that — so a plain error made every
        // eviction test here silently assert the ORDINARY-failure path, which is the
        // one shape the poison contract exists to keep it out of.
        reject(new PoisonError('realm-error', new Error('evicted by the test harness')));
      };
    });
    // `aborted` is the real hold's eviction signal, which `proveInWorker` hands the
    // transport as its cancel (#945).
    const hold = { mock: 'wasm-lock-hold', aborted: evicted };
    currentHold = hold;
    try {
      const running = op(hold);
      lastRunning = running;
      return await Promise.race([running, evicted]);
    } finally {
      releaseOnce();
    }
  };
  const __evictHolder = (): void => {
    const evict = evictCurrent;
    evictCurrent = null;
    if (evict) evict();
  };
  // Mirrors the real yieldWasmClientLock: release the lock, run the (WASM-free)
  // op, then reacquire before resolving — so a second op can win the lock while a
  // commit-wait sleeps, proving the yield actually releases it.
  //
  // A caller whose hold is no longer current has been EVICTED, and the real module
  // then runs the op without touching the mutex at all: releasing would hand away
  // a lock somebody else owns, and reacquiring would deadlock a flow nobody is
  // waiting on. So an evicted flow resumes IMMEDIATELY after its sleep, while the
  // successor still holds the lock — the window the corpse guards exist for.
  const yieldWasmClientLock = async <T>(op: () => Promise<T>, hold?: object): Promise<T> => {
    if (hold !== undefined && hold !== currentHold) return op();
    release();
    try {
      return await op();
    } finally {
      await acquire();
      if (hold !== undefined && !deadHolds.has(hold)) {
        currentHold = hold;
      } else {
        // Evicted while suspended: this flow must not resume as owner.
        release();
      }
    }
  };
  // Test hook: true while the shared lock is held (used to assert the commit-wait
  // yielded it during the sleep).
  const isWasmClientBusy = (): boolean => locked;
  return {
    getMidenClient: (...a: any[]) => g.__off.getMidenClient(...a),
    withWasmClientLock,
    tryWithWasmClientLock: async <T>(
      op: (hold: object) => Promise<T>,
      options?: unknown
    ): Promise<{ ran: false } | { ran: true; value: T }> => {
      if (locked) return { ran: false };
      return { ran: true, value: await withWasmClientLock(op, options) };
    },
    lockOptionsSeen,
    withWasmLockWatchdogPaused: async <T>(op: () => Promise<T>): Promise<T> => op(),
    yieldWasmClientLock,
    isWasmClientBusy,
    __evictHolder,
    __lastRunning: () => lastRunning,
    getCurrentWasmLockHold: () => currentHold,
    // A caught trap's retire, routed to the control object so a test can see which hold it was handed.
    retireWasmClientForCaughtTrap: (...a: unknown[]) => g.__off.retireWasmClientForCaughtTrap?.(...a),
    // #788 follow-up: the shared post-await ownership re-check the dispatches run.
    // Re-implements the REAL comparison against this mock's own `currentHold` —
    // a no-op here would satisfy every eviction test below vacuously, because the
    // guards under test could then never fire.
    assertWasmHoldCurrent: (hold: object | null, where: string, step?: string): void => {
      if (hold !== null && hold === currentHold) return;
      throw new PoisonError('watchdog', new Error(`operation abandoned ${where}${step ? `, ${step}` : ''}`));
    },
    onWasmClientPoisoned: (listener: () => void) => {
      g.__off.poisonedListeners = g.__off.poisonedListeners ?? [];
      g.__off.poisonedListeners.push(listener);
      return () => {};
    }
  };
});

// `local-prove-transport` imports the lock module by its RELATIVE path, which jest
// keys apart from the `lib/...` alias above (the root `__mocks__/lib/...` manual mock
// is bound to the alias). Point the relative id at the same mock instance, so the
// worker-prove helper sees this file's holds (#945).
jest.mock('../lib/miden/sdk/miden-client', () => jest.requireMock('lib/miden/sdk/miden-client'));

// An offscreen document has no chrome.storage, so every storage call rejects here as it does
// in the real realm. The REAL effective-endpoints module runs on top of it: a stub of it hid
// #1482, where this realm silently ran on the build's network.
jest.mock('lib/platform/storage-adapter', () => {
  const g = globalThis as any;
  const refuse = async () => {
    g.__off.storageCalls++;
    throw new TypeError("Cannot read properties of undefined (reading 'local')");
  };
  return { getStorageProvider: () => ({ get: refuse, set: refuse, remove: refuse }) };
});

// Slice 5: the offscreen doc creates its client via `MidenClientInterface.create`
// (with the reverse-IPC sign stub + `useWorker:false`) instead of the SW
// singleton `getMidenClient`. Delegate `create` to the SAME `g.__off.getMidenClient`
// control fn so the existing "reuses client" / "S1 retry" assertions keep working;
// the create options are captured on `g.__off.createOptions` for the new assertions.
// `remoteProver` / `withDelegatedProveTimeout` must be part of this factory, not
// omitted: the guardian pipeline names its delegated prover EXPLICITLY and bounds the
// wait, and both helpers live in this module. A partial mock exporting only
// `MidenClientInterface` resolves them to `undefined`, so `remoteProver()` throws
// INSIDE the pipeline's own remote-prove catch — which reads that as "the remote
// prove failed" and silently re-proves locally. Every delegated guardian prove would
// then pass its assertions while never delegating at all, hiding precisely the
// regression these tests exist to catch (the same partial-mock trap that once
// silenced `sdk/prove-telemetry`; see `offscreen-realm.ts`).
jest.mock('lib/miden/sdk/miden-client-interface', () => {
  const g = globalThis as any;
  return {
    MidenClientInterface: {
      create: (opts: any) => {
        g.__off.createOptions.push(opts);
        // What `create` bakes into the client, read from this realm's effective-endpoints.
        const endpoints = jest.requireActual('lib/miden-chain/effective-endpoints');
        g.__off.createEndpoints.push({
          network: endpoints.getEffectiveNetworkName(),
          rpcUrl: endpoints.getEffectiveRpcUrl(),
          proverUrl: endpoints.getEffectiveProverUrl(),
          noteTransportUrl: endpoints.getEffectiveNoteTransportUrl(),
          feeFaucetId: endpoints.getEffectiveFeeFaucetId()
        });
        return g.__off.getMidenClient(opts);
      }
    },
    useSdkRecoveryStore: (...args: unknown[]) => g.__off.useSdkRecoveryStore(...args),
    clearSdkRecoveryStorePin: (...args: unknown[]) => g.__off.clearSdkRecoveryStorePin?.(...args),
    remoteProver: (...a: any[]) => g.__off.remoteProver(...a),
    // Pass-through: the wrapper's own timeout behaviour is covered in
    // miden-client-interface.test.ts. What matters here is only that the pipeline
    // routes its delegated prove THROUGH it, asserted via `guardianProveBounded`.
    withDelegatedProveTimeout: (p: Promise<unknown>) => {
      g.__off.guardianProveBounded = true;
      return p;
    },
    isDelegatedProveTimeoutError: (error: unknown) =>
      jest
        .requireActual<typeof import('lib/miden/sdk/miden-client-interface')>('lib/miden/sdk/miden-client-interface')
        .isDelegatedProveTimeoutError(error)
  };
});

jest.mock('lib/miden/swap/balance', () => {
  const g = globalThis as any;
  return {
    readSwapFeeContext: (...a: any[]) => g.__off.readSwapFeeContext(...a),
    assertSwapFeeContextMatches: (...a: any[]) => g.__off.assertSwapFeeContextMatches(...a)
  };
});

// The dry run's request preparation, which reads the account through the client, answered per test.
jest.mock('lib/miden/sdk/custom-request', () => ({
  prepareCustomRequestBytes: (...a: any[]) => (globalThis as any).__off.prepareCustomRequestBytes(...a)
}));

jest.mock('lib/miden/sdk/storage-recovery-ops', () => ({
  readRecoveryNoteFilesPage: (...a: any[]) => (globalThis as any).__off.readRecoveryNoteFilesPage(...a),
  restoreVerifiedRecoveryStoreInClient: (...a: any[]) =>
    (globalThis as any).__off.restoreVerifiedRecoveryStoreInClient(...a)
}));

// #945: every local prove in this document goes to the prove worker client, which
// is replaced here by a fake transport. The default proof bytes are [1, 2, 3].
const mockProveTransport = {
  prove: jest.fn(async (_request: { txResult: Uint8Array }, _options?: object) => ({
    proven: new Uint8Array([1, 2, 3]),
    durationMs: 42
  })),
  prewarm: jest.fn(),
  // How many `ProveWorkerClient` instances main.ts constructed. main.ts builds exactly
  // one at module top and reuses it for every OFFSCREEN_PROVE, so this stays 1 per
  // `loadModule()` regardless of how many prove requests a test sends.
  ctorCount: 0
};

jest.mock('./prove-worker-client', () => ({
  ProveWorkerClient: class {
    constructor() {
      mockProveTransport.ctorCount++;
    }
    prove(request: { txResult: Uint8Array }, options?: object) {
      return mockProveTransport.prove(request, options);
    }
    prewarm() {
      mockProveTransport.prewarm();
    }
  }
}));

// What a service worker on the build's own network sends with every call (#1482).
const SW_ENDPOINTS = { override: null, feeFaucetId: undefined };

// The forward channel accepts this extension's service worker, which arrives with an id and neither a url nor a tab.
const EXTENSION_ID = 'this-extension';

let capturedListener: Listener | undefined;
let logSpy: jest.SpyInstance;
let warnSpy: jest.SpyInstance;
let errorSpy: jest.SpyInstance;

function resetControl() {
  G.__off = {
    storageCalls: 0,
    // One entry per client build: the effective endpoints at the moment `create` ran.
    createEndpoints: [] as any[],
    getWasmOrThrow: jest.fn(async () => {}),
    hasInitThreadPool: true,
    initThreadPool: jest.fn(async () => {}),
    webClientCtorCount: 0,
    deserializeTxResult: jest.fn(() => ({ __txResult: true })),
    readChainTip: jest.fn(async () => 0),
    // Slice 6a: TransactionRequest.deserialize(trBytes) → a request handle the
    // guardianPipeline hands to executeRequest. Echo the bytes so the test can
    // assert the co-signed request crossed intact.
    deserializeTxRequest: jest.fn((b: Uint8Array) => ({ __trFromBytes: Array.from(b), authArg: () => undefined })),
    // The dry run's request preparation; the bytes pass through unless a test holds or changes them.
    prepareCustomRequestBytes: jest.fn(async (_client: unknown, _account: string, bytes: Uint8Array) => bytes),
    // Slice 7b: Note.deserialize(noteBytes) → a live-Note handle the sendPrivateNote
    // DISPATCH hands to the client. Echo the bytes so the test can assert the note
    // crossed intact.
    deserializeNote: jest.fn((b: Uint8Array) => ({ __noteFromBytes: Array.from(b) })),
    deserializeProver: jest.fn(async (d: string) => ({ __fromDescriptor: d })),
    newLocalProver: jest.fn(() => ({ __local: true })),
    // The explicit REMOTE prover the guardian pipeline hands a delegated prove, so
    // the assertions can tell a real delegation from the SDK default-prover fallback
    // (`prove({})`) that never dispatches out of this realm. Overridden to
    // `undefined` by the test covering "no prover endpoint configured".
    remoteProver: jest.fn(() => ({ __remote: true })),
    // Set by the `withDelegatedProveTimeout` mock when the pipeline routes its
    // delegated prove through the bounded wrapper.
    guardianProveBounded: false,
    // OFFSCREEN_CALL dispatch: the offscreen-owned client's getAccount returns
    // an Account-like object exposing serialize() (the SDK's real serializer).
    clientGetAccount: jest.fn(async (_id: string) => ({ serialize: () => new Uint8Array([10, 20, 30]) })),
    clientGetGuardianDriftCommitment: jest.fn<Promise<string | null>, unknown[]>(async () => null),
    clientGetBalanceVaultSnapshot: jest.fn(async () => null),
    // Slice-3 read methods on the offscreen-owned client.
    clientSyncState: jest.fn(async () => ({ __syncSummary: true })),
    // Slice-6b structural commit-wait on the offscreen-owned client (void).
    // Retained for back-compat; the follow-up #1 dispatch no longer calls it —
    // it drives the poll loop via client.client.syncChain + transactions.list below.
    clientWaitForTransactionCommit: jest.fn(async (_id: string) => {}),
    // Follow-up #1: the in-realm commit-wait poll loop drives these directly on the
    // raw client. `syncChain` is the chain-only sync each iteration; `transactionsList`
    // returns the id-filtered TransactionRecord[]. Default: a single committed record so
    // a plain commit-wait resolves on the first poll. Per-test overrides model pending →
    // committed, discarded, and never-committed (timeout).
    committedStatus: { transactionStatus: () => ({ isCommitted: () => true, isDiscarded: () => false }) },
    pendingStatus: { transactionStatus: () => ({ isCommitted: () => false, isDiscarded: () => false }) },
    discardedStatus: { transactionStatus: () => ({ isCommitted: () => false, isDiscarded: () => true }) },
    clientSyncChain: jest.fn(async () => ({ __syncSummary: true })),
    clientTransactionsList: jest.fn(async (_q: { ids: string[] }) => [(globalThis as any).__off.committedStatus]),
    clientExportNote: jest.fn(async (_id: string, _t: string) => new Uint8Array([44, 55, 66])),
    clientGetInputNoteDetails: jest.fn(async (_q: unknown) => [
      { noteId: '0xabc', senderAccountId: 'mtst1qsender', assets: [], noteType: 0, nullifier: '0xn', state: 2 }
    ]),
    clientGetDetailsCommitmentMatches: jest.fn(async (_commitments: string[]) => [
      {
        notes: [
          { noteId: '0xreal', senderAccountId: 'mtst1qsender', assets: [], noteType: 0, nullifier: '0xn', state: 2 }
        ],
        uncommitted: 1
      }
    ]),
    clientGetTransactionCommitState: jest.fn(async (_txId: string) => 'committed'),
    // Slice-4 consumable-note DTOs on the offscreen-owned client.
    clientGetConsumableNoteDtos: jest.fn(async (_id: string) => [
      {
        noteId: '0xnote',
        nullifier: '0xnull',
        noteType: 1,
        senderAccountId: 'mtst1qsender',
        state: 2,
        assets: [{ amount: '100', faucetId: 'mtst1qfaucet' }],
        swapAttachment: null
      }
    ]),
    clientBuildPswapCancelRequest: jest.fn(
      async (_accountId: string, _noteId: string) => new Uint8Array([20, 14, 7, 6])
    ),
    clientBuildPswapConsumeRequest: jest.fn(
      async (_accountId: string, _inputs: unknown) => new Uint8Array([21, 15, 8, 7])
    ),
    clientBuildClaimPacketConsumeRequest: jest.fn(
      async (_accountId: string, _slots: unknown, secretBytes?: Uint8Array) =>
        new Uint8Array(secretBytes ? [secretBytes[0] ?? 0, 9, 8] : [9, 8])
    ),
    clientBuildClaimPacketCreateRequest: jest.fn(async () => ({
      requestBytes: new Uint8Array([4, 5, 6]),
      approvedOutputNoteIds: ['0xn0'],
      packetRecord: { packId: 'p1' },
      secretBundle: { packId: 'p1' },
      shareUrls: ['https://bread.miden.xyz/claim#v=1&p=test']
    })),
    // Slice-5 consume: the offscreen-owned client's consumeNoteId returns a
    // TransactionResult-like object exposing serialize() (the offscreen DISPATCH
    // ships the serialized bytes back).
    clientConsumeNoteId: jest.fn(async (_dto: unknown) => ({ serialize: () => new Uint8Array([77, 88, 99]) })),
    // Slice-5b writes on the offscreen-owned client — each returns a
    // TransactionResult-like object exposing serialize() (the DISPATCH ships the
    // serialized bytes back).
    clientSendTransaction: jest.fn(async (_tx: unknown) => ({ serialize: () => new Uint8Array([11, 22, 33]) })),
    clientSwapTransaction: jest.fn(async (_tx: unknown) => ({ serialize: () => new Uint8Array([44, 55, 66, 77]) })),
    readSwapFeeContext: jest.fn(async (scope: string) => ({
      scope,
      nativeAssetId: 'mtst1qfee',
      feeFaucetId: null,
      baseFee: 7n
    })),
    assertSwapFeeContextMatches: jest.fn((queued: any, current: any, expectedScope: string) => {
      if (
        queued.scope !== expectedScope ||
        current.scope !== expectedScope ||
        queued.nativeAssetId !== current.nativeAssetId ||
        queued.feeFaucetId !== current.feeFaucetId ||
        queued.baseFee !== current.baseFee
      ) {
        throw new Error('swapBalanceUnavailable');
      }
      return current;
    }),
    clientNewTransaction: jest.fn(async (_a: unknown, _b: unknown, _c: unknown) => ({
      serialize: () => new Uint8Array([88, 99])
    })),
    // Slice-7a deferred reach-through reads on the offscreen-owned client. The
    // live-record returns are shaped exactly as the shared reducers read them; the
    // sync height + pswap lineage are reached through the raw `.client`.
    clientGetSyncHeight: jest.fn(async () => 4242),
    clientSync: jest.fn(async () => ({ blockNum: () => 5000 })),
    clientLineage: jest.fn(async (_orderId: string) => ({
      orderId: () => '77',
      currentTipNoteId: () => ({ toString: () => '0xtip' }),
      currentDepth: () => 2,
      state: () => 1,
      remainingOffered: () => 10n,
      remainingRequested: () => 20n
    })),
    clientGetInputNote: jest.fn(async (_id: string) => ({
      metadata: () => ({ noteType: () => 1 }),
      details: () => {
        throw new Error('note details unavailable');
      }
    })),
    clientImportNoteBytes: jest.fn(async (_bytes: Uint8Array) => '0ximportedid'),
    clientDrainPrivateNoteTransport: jest.fn(async () => {}),
    clientImportGuardianHistoryP2ideNotes: jest.fn(async () => undefined),
    clientDecodeGuardianHistory: jest.fn(async (_encoded: string) => ({
      accountId: 'account',
      inputNotes: [],
      outputNotes: []
    })),
    clientImportRecoveryNoteBytes: jest.fn(async () => ({ imported: 1, failures: 0 })),
    clientImportRecoveryNoteFiles: jest.fn(async () => ({ imported: 2, failures: 0 })),
    // Slice 7b: the private-note relay on the offscreen-owned client (void).
    clientSendPrivateNote: jest.fn(async (_note: unknown, _to: string) => {}),
    clientRelayPrivateNoteById: jest.fn(async (_noteId: string, _to: string) => {}),
    clientIsOutputNoteConsumed: jest.fn(async (_noteId: string) => false),
    // Slice 6a guardianPipeline: the RAW client transactions API the DISPATCH
    // drives directly (execute→prove→submit→apply on a pre-built request). The
    // default returns a TransactionExecution-like whose result serializes to
    // [55,66,77]; `prove` records the options it was called with (prover
    // selection assertions) and honors a per-test `guardianProveShouldFailOnce`
    // flag (the delegated remote→local fallback). Overridable per test.
    guardianProveCalls: [] as any[],
    guardianProveShouldFailOnce: false,
    // Overridable so a test can choose between a transport-shaped failure (which
    // is what marks a prover outage) and a semantic one (which must not).
    guardianProveFailureMessage: 'remote prover deadline expired',
    // When set, the failing prove throws this instead of an Error carrying the message above.
    guardianProveError: undefined as Error | undefined,
    guardianSubmitted: false,
    guardianApplied: false,
    // #1233: the apply retry's read of the local account, on the raw client the pipeline drives.
    // Default: no such account, so a retry fails closed and the older tests keep wrapping.
    clientAccountsGet: jest.fn(async (_accountId: unknown): Promise<unknown> => null),
    deserializeProof: jest.fn((bytes: Uint8Array) => ({ __proofFromBytes: Array.from(bytes) })),
    // #945: a worker proof is submitted through submitProven with the result it proves.
    guardianSubmitProven: jest.fn(async (_proof: unknown, _result: unknown) => {
      G.__off.guardianSubmitted = true;
      return {
        apply: jest.fn(async () => {
          G.__off.guardianApplied = true;
        })
      };
    }),
    guardianExecuteRequest: jest.fn(async (_accountId: string, _tr: unknown) => {
      const g2 = globalThis as any;
      return {
        result: { serialize: () => new Uint8Array([55, 66, 77]) },
        id: { toHex: () => 'guardian-exec-hash' },
        prove: jest.fn(async (options?: any) => {
          g2.__off.guardianProveCalls.push(options);
          // #945: no local prove may run on this document's thread.
          if (options?.prover?.__local) throw new Error('in-realm prove reached');
          if (g2.__off.guardianProveShouldFailOnce) {
            g2.__off.guardianProveShouldFailOnce = false;
            throw g2.__off.guardianProveError ?? new Error(g2.__off.guardianProveFailureMessage);
          }
          return {
            submit: jest.fn(async () => {
              g2.__off.guardianSubmitted = true;
              return {
                apply: jest.fn(async () => {
                  g2.__off.guardianApplied = true;
                })
              };
            })
          };
        })
      };
    }),
    // Create options captured per MidenClientInterface.create call (slice 5).
    createOptions: [] as any[],
    // Issue #775: recovery marks a displaced client poisoned instead of freeing
    // it, so the client's own corpse guards keep firing for flows that still
    // hold it.
    clientMarkPoisoned: jest.fn(),
    // Set by a test to model the client being poisoned under a live flow — a trap
    // taken by ANOTHER flow marks the shared client, and the corpse guards read it.
    clientIsDisposed: false,
    // Per-BUILD identity, so a rebuild is observable. The shared `clientIsDisposed`
    // flag alone cannot tell "the poll kept using the poisoned client" from "the poll
    // rebuilt and used the new one" — every build reads the same flag and every call
    // lands on the same control spy. `disposedBuilds` disposes ONE build, and
    // `listBuilds` records which build each `transactions.list` came from.
    clientBuilds: 0,
    disposedBuilds: new Set<number>(),
    listBuilds: [] as number[],
    getMidenClient: jest.fn(async () => {
      const build = ++(globalThis as any).__off.clientBuilds;
      const instance = {
        __build: build,
        get isDisposed() {
          const off = (globalThis as any).__off;
          return off.clientIsDisposed || off.disposedBuilds.has(build);
        },
        markPoisoned: (...a: any[]) => (globalThis as any).__off.clientMarkPoisoned(...a),
        getAccount: (...a: any[]) => (globalThis as any).__off.clientGetAccount(...a),
        syncState: async (...a: any[]) => {
          const sync = (globalThis as any).__off.clientSyncState;
          const { syncAndRecordFeeFaucet } = jest.requireActual('lib/miden/sdk/sync-and-record-fee-faucet');
          const summary = await syncAndRecordFeeFaucet(
            instance.client,
            () => sync(...a),
            typeof a[0] === 'function' ? a[0] : () => {}
          );
          if (typeof summary?.blockNum === 'function') return summary;
          return { ...summary, blockNum: () => 5000 };
        },
        waitForTransactionCommit: (...a: any[]) => (globalThis as any).__off.clientWaitForTransactionCommit(...a),
        exportNote: (...a: any[]) => (globalThis as any).__off.clientExportNote(...a),
        getInputNoteDetails: (...a: any[]) => (globalThis as any).__off.clientGetInputNoteDetails(...a),
        getDetailsCommitmentMatches: (...a: any[]) => (globalThis as any).__off.clientGetDetailsCommitmentMatches(...a),
        getTransactionCommitState: (...a: any[]) => (globalThis as any).__off.clientGetTransactionCommitState(...a),
        getConsumableNoteDtos: (...a: any[]) => (globalThis as any).__off.clientGetConsumableNoteDtos(...a),
        getGuardianDriftCommitment: (...args: unknown[]) => G.__off.clientGetGuardianDriftCommitment(...args),
        getBalanceVaultSnapshot: (...args: unknown[]) => G.__off.clientGetBalanceVaultSnapshot(...args),
        buildPswapCancelRequest: (...a: any[]) => (globalThis as any).__off.clientBuildPswapCancelRequest(...a),
        buildPswapConsumeRequest: (...a: any[]) => (globalThis as any).__off.clientBuildPswapConsumeRequest(...a),
        buildClaimPacketConsumeRequest: (...a: any[]) =>
          (globalThis as any).__off.clientBuildClaimPacketConsumeRequest(...a),
        buildClaimPacketCreateRequest: (...a: any[]) =>
          (globalThis as any).__off.clientBuildClaimPacketCreateRequest(...a),
        consumeNoteId: (...a: any[]) => (globalThis as any).__off.clientConsumeNoteId(...a),
        sendTransaction: (...a: any[]) => (globalThis as any).__off.clientSendTransaction(...a),
        swapTransaction: (...a: any[]) => (globalThis as any).__off.clientSwapTransaction(...a),
        newTransaction: (...a: any[]) => (globalThis as any).__off.clientNewTransaction(...a),
        // Slice-7a: getInputNote / importNoteBytes are interface methods on the
        // offscreen-owned client; the DISPATCH reduces getInputNote in-realm.
        getInputNote: (...a: any[]) => (globalThis as any).__off.clientGetInputNote(...a),
        importNoteBytes: (...a: any[]) => (globalThis as any).__off.clientImportNoteBytes(...a),
        drainPrivateNoteTransport: (...a: any[]) => (globalThis as any).__off.clientDrainPrivateNoteTransport(...a),
        importGuardianHistoryP2ideNotes: G.__off.clientImportGuardianHistoryP2ideNotes,
        decodeGuardianHistory: (...a: any[]) => (globalThis as any).__off.clientDecodeGuardianHistory(...a),
        importRecoveryNoteBytes: (...a: any[]) => (globalThis as any).__off.clientImportRecoveryNoteBytes(...a),
        importRecoveryNoteFiles: (...a: any[]) => (globalThis as any).__off.clientImportRecoveryNoteFiles(...a),
        sendPrivateNote: (...a: any[]) => (globalThis as any).__off.clientSendPrivateNote(...a),
        relayPrivateNoteById: (...a: any[]) => (globalThis as any).__off.clientRelayPrivateNoteById(...a),
        isOutputNoteConsumed: (...a: any[]) => (globalThis as any).__off.clientIsOutputNoteConsumed(...a),
        // The raw client the guardian leaf pipeline + slice-7a sync-height/lineage
        // reads drive directly.
        client: {
          feeFaucetId: jest.fn(async () => ({ toString: () => '0x817edea77acc5d71616e493afecea3' })),
          transactions: {
            executeRequest: (...a: any[]) => (globalThis as any).__off.guardianExecuteRequest(...a),
            submitProven: (proof: unknown, result: unknown) => G.__off.guardianSubmitProven(proof, result),
            // Follow-up #1: id-filtered transaction list the commit-wait poll loop reads.
            list: (...a: any[]) => {
              (globalThis as any).__off.listBuilds.push(build);
              return (globalThis as any).__off.clientTransactionsList(...a);
            }
          },
          // Follow-up #1: chain-only sync the commit-wait poll loop runs each iteration.
          syncChain: (...a: any[]) => (globalThis as any).__off.clientSyncChain(...a),
          getSyncHeight: (...a: any[]) => (globalThis as any).__off.clientGetSyncHeight(...a),
          sync: (...a: any[]) => (globalThis as any).__off.clientSync(...a),
          accounts: { get: (...a: any[]) => (globalThis as any).__off.clientAccountsGet(...a) },
          pswap: {
            lineage: (orderId: string) => G.__off.clientLineage(orderId),
            lineages: () => G.__off.clientLineages()
          }
        }
      };
      jest
        .requireActual('lib/miden/sdk/sync-and-record-fee-faucet')
        .bindFeeFaucetClientScope(instance.client, 'offscreen-rpc|devnet');
      return instance;
    })
  };
}

function installChromeMock() {
  capturedListener = undefined;
  G.chrome = {
    runtime: {
      id: EXTENSION_ID,
      getURL: (path: string) => `chrome-extension://${EXTENSION_ID}/${path}`,
      // The Guardian leaf submits only once the service worker opens its submit gate (#1644).
      sendMessage: jest.fn((m?: { type?: string }) =>
        Promise.resolve(
          m?.type === OFFSCREEN_SUBMIT_GATE || m?.type === OFFSCREEN_OP_STARTED ? { ok: true } : undefined
        )
      ),
      onMessage: {
        addListener: jest.fn((l: Listener) => {
          // Existing calls pass `{}`. A sender with no id, url, or tab is the worker fixture, so those calls still
          // reach the handler. An explicit sender, including a missing one, is left as the caller passed it.
          capturedListener = (msg, sender, sendResponse) => {
            const bare =
              sender != null && sender.id === undefined && sender.url === undefined && sender.tab === undefined;
            return l(msg, bare ? { id: EXTENSION_ID } : sender, sendResponse);
          };
        })
      }
    }
  };
}

function setCrossOriginIsolated(value: boolean) {
  Object.defineProperty(globalThis, 'crossOriginIsolated', {
    value,
    configurable: true,
    writable: true
  });
}

function setHardwareConcurrency(value: number | undefined) {
  Object.defineProperty(navigator, 'hardwareConcurrency', {
    value,
    configurable: true
  });
}

// Flush the microtask + macrotask queue enough times for the init() promise
// chain (two awaits) and the follow-up sendMessage().catch() to settle.
const flush = async () => {
  for (let i = 0; i < 6; i++) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise(resolve => setTimeout(resolve, 0));
  }
};

/** Reset modules, arrange globals, import the module and let init() settle. */
async function loadModule(opts: { coi?: boolean; hwc?: number | undefined } = {}) {
  const coi = opts.coi ?? true;
  // Use an `in` check so an *explicit* `hwc: undefined` (exercising the `?? 4`
  // fallback) isn't clobbered by a destructuring default.
  const hwc = 'hwc' in opts ? opts.hwc : 8;
  jest.resetModules();
  installChromeMock();
  setCrossOriginIsolated(coi);
  setHardwareConcurrency(hwc);
  await import('./main');
  await flush();
}

beforeEach(() => {
  resetControl();
  mockAssertGuardianAuthorization.mockReset().mockResolvedValue(undefined);
  mockRestoreFetchFaults.mockReset().mockResolvedValue(undefined);
  mockProveTransport.prove.mockClear();
  mockProveTransport.prewarm.mockClear();
  mockProveTransport.ctorCount = 0;
  G.__off.clientIsDisposed = false;
  G.__off.disposedBuilds = new Set<number>();
  G.__off.listBuilds = [];
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  if (originalE2eFlag === undefined) delete process.env.MIDEN_E2E_TEST;
  else process.env.MIDEN_E2E_TEST = originalE2eFlag;
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
  delete G.chrome;
});

describe('offscreen/main — startup / init()', () => {
  it('waits for restored E2E faults before starting WASM', async () => {
    process.env.MIDEN_E2E_TEST = 'true';
    let release: (() => void) | undefined;
    mockRestoreFetchFaults.mockReturnValue(new Promise<void>(resolve => (release = resolve)));
    try {
      await loadModule();
      expect(G.__off.getWasmOrThrow).not.toHaveBeenCalled();
      release?.();
      await flush();
      expect(G.__off.getWasmOrThrow).toHaveBeenCalledTimes(1);
      expect(G.chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'OFFSCREEN_READY' });
    } finally {
      release?.();
      await flush();
    }
  });

  it('does not start WASM or signal ready after an E2E fault-policy read failure', async () => {
    process.env.MIDEN_E2E_TEST = 'true';
    mockRestoreFetchFaults.mockRejectedValue(new Error('fault-policy read unavailable'));
    await loadModule();
    expect(G.__off.getWasmOrThrow).not.toHaveBeenCalled();
    expect(G.chrome.runtime.sendMessage).not.toHaveBeenCalledWith({ type: 'OFFSCREEN_READY' });
  });

  it('does not gate ordinary startup on E2E fault storage', async () => {
    process.env.MIDEN_E2E_TEST = 'false';
    mockRestoreFetchFaults.mockRejectedValue(new Error('must not read fault storage'));
    await loadModule();
    expect(G.__off.getWasmOrThrow).toHaveBeenCalledTimes(1);
    expect(G.chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'OFFSCREEN_READY' });
  });

  it('boots the rayon pool and signals OFFSCREEN_READY (COI on, MT build, hwc known)', async () => {
    await loadModule({ coi: true, hwc: 8 });

    expect(G.__off.getWasmOrThrow).toHaveBeenCalledTimes(1);
    expect(G.__off.initThreadPool).toHaveBeenCalledWith(6);
    // COI on → no SharedArrayBuffer warning.
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('crossOriginIsolated=false'));
    // Timing + loaded log fired, plus the ready signal to the SW.
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('initThreadPool(6) took'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('loaded'));
    expect(G.chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'OFFSCREEN_READY' });
    // Message listener registered.
    expect(typeof capturedListener).toBe('function');
  });

  it('installs the prove worker as the local prove transport without starting it (#945)', async () => {
    await loadModule();
    const { getLocalProveTransport } = await import('lib/miden/sdk/local-prove-transport');
    const transport = getLocalProveTransport();
    expect(transport).not.toBeNull();
    expect(mockProveTransport.prewarm).not.toHaveBeenCalled();
    expect(mockProveTransport.prove).not.toHaveBeenCalled();

    // Not just "an object with a function named prove" - any stub would pass that.
    // Calling it must reach the mocked ProveWorkerClient instance main.ts actually
    // constructed and installed, not a look-alike.
    const request = { txResult: new Uint8Array([7]) };
    await transport?.prove(request);
    expect(mockProveTransport.prove).toHaveBeenCalledWith(request, undefined);
  });

  // This realm has no extension storage: the network arrives with each call (#1482).
  it('boots without a storage read', async () => {
    await loadModule();
    expect(G.__off.getWasmOrThrow).toHaveBeenCalledTimes(1);
    expect(G.__off.storageCalls).toBe(0);
  });

  it('warns when crossOriginIsolated is false (SAB unavailable)', async () => {
    await loadModule({ coi: false });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('crossOriginIsolated=false'));
    // Still brings up the pool and signals ready.
    expect(G.__off.initThreadPool).toHaveBeenCalledWith(6);
    expect(G.chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'OFFSCREEN_READY' });
  });

  // Scaling saturates at the performance-core count and goes negative beyond it:
  // on a 4P+6E machine, 6 threads was 5386-5524ms while 8 was 5742-5860ms and 10
  // was 6424ms. See the table in main.ts for the full sweep.
  it.each([
    [8, 6],
    [10, 6],
    [16, 6]
  ])('caps the pool at 6 when hardwareConcurrency is %i', async (hwc, expected) => {
    resetControl();
    await loadModule({ hwc });
    expect(G.__off.initThreadPool).toHaveBeenCalledWith(expected);
  });

  it.each([
    [2, 2],
    [4, 4],
    [6, 6]
  ])('leaves a %i-core machine uncapped', async (hwc, expected) => {
    resetControl();
    await loadModule({ hwc });
    expect(G.__off.initThreadPool).toHaveBeenCalledWith(expected);
  });

  it('defaults to 4 threads when navigator.hardwareConcurrency is undefined', async () => {
    await loadModule({ hwc: undefined });
    expect(G.__off.initThreadPool).toHaveBeenCalledWith(4);
  });

  it('warns and skips initThreadPool when the SDK build is single-threaded', async () => {
    resetControl();
    G.__off.hasInitThreadPool = false;
    await loadModule();
    expect(G.__off.initThreadPool).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('initThreadPool not exported'));
    // init() still resolves → OFFSCREEN_READY fires.
    expect(G.chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'OFFSCREEN_READY' });
  });

  it('swallows the OFFSCREEN_READY sendMessage rejection when the SW is not listening', async () => {
    resetControl();
    jest.resetModules();
    installChromeMock();
    setCrossOriginIsolated(true);
    setHardwareConcurrency(8);
    G.chrome.runtime.sendMessage = jest.fn(() => Promise.reject(new Error('no receiver')));
    await import('./main');
    await flush();
    // No unhandled rejection / no error logged from the swallowed .catch(()=>{}).
    expect(G.chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'OFFSCREEN_READY' });
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('init failed'), expect.anything());
  });

  it('logs the error and does not signal ready when init() fails', async () => {
    resetControl();
    G.__off.getWasmOrThrow = jest.fn(async () => {
      throw new Error('wasm load boom');
    });
    await loadModule();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('init failed'), expect.any(Error));
    expect(G.chrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  // Issue #260 flip-prep #4: the doc marks its own realm at module top so the
  // recursion guard (isInOffscreenDocument) can short-circuit isOffscreenAvailable
  // → false in-realm, making a write prove locally instead of re-dispatching
  // OFFSCREEN_PROVE to a non-existent in-doc handler.
  it('marks the realm as the offscreen document (__MIDEN_IN_OFFSCREEN_DOC__ = true) at module load', async () => {
    delete (G as any).__MIDEN_IN_OFFSCREEN_DOC__;
    await loadModule();
    expect((G as any).__MIDEN_IN_OFFSCREEN_DOC__).toBe(true);
  });
});

describe('offscreen/main — telemetry forwarding', () => {
  it('installs a transport, because nothing else in this realm would', async () => {
    // The failure this catches, which the whole suite used to miss: the reporter
    // sends directly when it is the worker and uses an installed transport when
    // it is a page. This document is neither — it HAS a `window`, so it takes the
    // page branch, and it never loads the React app, so nothing installs one.
    // Left alone it silently drops every event, and proving happens HERE on the
    // extension's default build.
    await loadModule();
    const { reportOperation } = await import('lib/telemetry/report-operation');
    G.chrome.runtime.sendMessage.mockClear();

    reportOperation({ operation: 'prove', result: 'completed', durationMs: 5, step: 'prove_fallback' });
    await flush();

    expect(G.chrome.runtime.sendMessage).toHaveBeenCalledWith({
      target: 'sw',
      type: 'OFFSCREEN_TELEMETRY_EVENT',
      event: expect.objectContaining({ phase: 'settled', operation: 'prove', step: 'prove_fallback' })
    });
  });

  it('does not let a forwarding failure escape into a prove', async () => {
    // The transport is awaited inside the reporter, which swallows — but this is
    // the realm where a stray rejection would take a transaction down with it,
    // so the property is worth pinning at the boundary rather than inferred from
    // a unit test two modules away.
    await loadModule();
    const { reportOperation } = await import('lib/telemetry/report-operation');
    G.chrome.runtime.sendMessage.mockRejectedValue(new Error('the worker is gone'));

    expect(() => reportOperation({ operation: 'prove', result: 'completed', durationMs: 5 })).not.toThrow();
    await flush();
  });
});

describe('offscreen/main — onMessage listener guard clauses', () => {
  it('ignores an undefined message (returns false, no response)', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const ret = capturedListener!(undefined, {}, sendResponse);
    expect(ret).toBe(false);
    await flush();
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('ignores a message not targeted at the offscreen doc (returns false)', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const ret = capturedListener!({ target: 'somewhere-else', type: 'OFFSCREEN_PROVE' }, {}, sendResponse);
    expect(ret).toBe(false);
    await flush();
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('ignores a non-OFFSCREEN_PROVE message even when target matches (returns false)', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const ret = capturedListener!({ target: 'offscreen', type: 'SOMETHING_ELSE' }, {}, sendResponse);
    expect(ret).toBe(false);
    await flush();
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('answers OFFSCREEN_CALL from the service worker and from an extension page', async () => {
    await loadModule();
    const call = (opId: string) => ({
      target: 'offscreen',
      type: 'OFFSCREEN_CALL',
      op_id: opId,
      method: 'getAccount',
      argsB64: [encodeArg('mtst1qqaccount')],
      deadline_ms: 1000,
      endpoints: SW_ENDPOINTS
    });

    const workerResponse = jest.fn();
    expect(capturedListener!(call('op-worker'), { id: G.chrome.runtime.id }, workerResponse)).toBe(true);
    await flush();
    expect(workerResponse).toHaveBeenCalled();

    const pageResponse = jest.fn();
    expect(
      capturedListener!(
        call('op-page'),
        { id: G.chrome.runtime.id, url: G.chrome.runtime.getURL('popup.html'), tab: { id: 4 } },
        pageResponse
      )
    ).toBe(true);
    await flush();
    expect(pageResponse).toHaveBeenCalled();
  });

  it('refuses a content script, a foreign id, and a missing sender for every offscreen op', async () => {
    await loadModule();
    const requests = [
      {
        target: 'offscreen',
        type: 'OFFSCREEN_CALL',
        op_id: 'op-refused',
        method: 'getAccount',
        argsB64: [encodeArg('mtst1qqaccount')],
        deadline_ms: 1000,
        endpoints: SW_ENDPOINTS
      },
      {
        target: 'offscreen',
        type: 'OFFSCREEN_PROVE',
        txResultB64: Buffer.from([9]).toString('base64'),
        proverDescriptor: null
      },
      { target: 'offscreen', type: 'OFFSCREEN_RELOAD_ENDPOINTS', endpoints: SW_ENDPOINTS }
    ];
    const senders = [
      { id: G.chrome.runtime.id, url: 'https://dapp.example/', tab: { id: 3 } },
      { id: 'some-other-extension-id' },
      undefined
    ];
    for (const sender of senders) {
      for (const request of requests) {
        const sendResponse = jest.fn();
        expect(capturedListener!(request, sender, sendResponse)).toBe(false);
        await flush();
        expect(sendResponse).not.toHaveBeenCalled();
      }
    }
  });
});

describe('offscreen/main — OFFSCREEN_PROVE handling', () => {
  const provReq = (extra: Record<string, unknown>) => ({
    target: 'offscreen',
    type: 'OFFSCREEN_PROVE',
    txResultB64: Buffer.from([9, 8, 7]).toString('base64'),
    ...extra
  });

  it.each([
    ['a null', null],
    ["a 'local'", 'local'],
    ['a non-string', 42]
  ])(
    'forwards the decoded bytes to the prove worker as a local prove for %s descriptor (#945)',
    async (_label, proverDescriptor) => {
      await loadModule();
      const sendResponse = jest.fn();
      const ret = capturedListener!(provReq({ proverDescriptor }), {}, sendResponse);
      expect(ret).toBe(true);
      await flush();

      expect(mockProveTransport.prove).toHaveBeenCalledTimes(1);
      expect(mockProveTransport.prove.mock.calls[0]?.[0]).toEqual({ txResult: new Uint8Array([9, 8, 7]) });
      // No WASM call in this realm at all: nothing deserialized, no prover, no client.
      expect(G.__off.deserializeTxResult).not.toHaveBeenCalled();
      expect(G.__off.newLocalProver).not.toHaveBeenCalled();
      expect(G.__off.webClientCtorCount).toBe(0);

      expect(sendResponse).toHaveBeenCalledTimes(1);
      const resp = sendResponse.mock.calls[0][0];
      expect(resp.ok).toBe(true);
      expect(resp.durationMs).toBe(42);
      expect(Array.from(Buffer.from(resp.provenB64, 'base64'))).toEqual([1, 2, 3]);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('prove duration_ms='));
    }
  );

  it('answers ok:false for a string descriptor other than local without reaching the prove worker (#945)', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    capturedListener!(provReq({ proverDescriptor: 'remote|http://x|5000' }), {}, sendResponse);
    await flush();

    expect(mockProveTransport.prove).not.toHaveBeenCalled();
    expect(G.__off.deserializeProver).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledWith({ ok: false, error: 'unsupported prover descriptor' });
  });

  it('proves successive requests through the one worker client, constructing no WebClient here', async () => {
    await loadModule();
    const r1 = jest.fn();
    capturedListener!(provReq({ proverDescriptor: null }), {}, r1);
    await flush();
    const r2 = jest.fn();
    capturedListener!(provReq({ proverDescriptor: null }), {}, r2);
    await flush();

    expect(r1.mock.calls[0][0].ok).toBe(true);
    expect(r2.mock.calls[0][0].ok).toBe(true);
    expect(mockProveTransport.prove).toHaveBeenCalledTimes(2);
    // The one worker client: both proves went through the same construction, not one each.
    expect(mockProveTransport.ctorCount).toBe(1);
    expect(G.__off.webClientCtorCount).toBe(0);
  });

  it('responds ok:false with the Error message when the worker prove fails', async () => {
    await loadModule();
    mockProveTransport.prove.mockRejectedValueOnce(new Error('WASM exploded'));
    const sendResponse = jest.fn();
    capturedListener!(provReq({ proverDescriptor: null }), {}, sendResponse);
    await flush();

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('prove failed'), expect.any(Error));
    expect(sendResponse).toHaveBeenCalledWith({ ok: false, error: 'WASM exploded' });
  });

  it('responds ok:false with String(err) when the thrown value has no message', async () => {
    await loadModule();
    mockProveTransport.prove.mockRejectedValueOnce('raw failure string');
    const sendResponse = jest.fn();
    capturedListener!(provReq({ proverDescriptor: null }), {}, sendResponse);
    await flush();

    expect(sendResponse).toHaveBeenCalledWith({ ok: false, error: 'raw failure string' });
  });

  it('chunk-encodes proven output larger than 0x8000 bytes', async () => {
    await loadModule();
    const big = new Uint8Array(0x9000).fill(0x42);
    mockProveTransport.prove.mockResolvedValueOnce({ proven: big, durationMs: 1 });
    const sendResponse = jest.fn();
    capturedListener!(provReq({ proverDescriptor: null }), {}, sendResponse);
    await flush();

    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    const decoded = Buffer.from(resp.provenB64, 'base64');
    expect(decoded.length).toBe(0x9000);
    expect(decoded[0]).toBe(0x42);
    expect(decoded[0x9000 - 1]).toBe(0x42);
  });
});

describe('offscreen/main — OFFSCREEN_CALL dispatch (issue #260)', () => {
  const callReq = (extra: Record<string, unknown>) => ({
    target: 'offscreen',
    type: 'OFFSCREEN_CALL',
    op_id: 'op-abc',
    deadline_ms: 1000,
    argsB64: [],
    endpoints: SW_ENDPOINTS,
    ...extra
  });

  it('dispatches getAccount, serializes the Account, and echoes op_id (ok:true)', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const ret = capturedListener!(
      callReq({ method: 'getAccount', argsB64: [encodeArg('mtst1qqaccount')] }),
      {},
      sendResponse
    );
    expect(ret).toBe(true);
    await flush();

    // Arg decoded across the wire back to the original accountId.
    expect(G.__off.clientGetAccount).toHaveBeenCalledWith('mtst1qqaccount');
    // getMidenClient resolved the offscreen-owned client.
    expect(G.__off.getMidenClient).toHaveBeenCalledTimes(1);

    expect(sendResponse).toHaveBeenCalledTimes(1);
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(resp.op_id).toBe('op-abc');
    expect(typeof resp.durationMs).toBe('number');
    // resultB64 round-trips the serialized [10,20,30] Account bytes.
    expect(Array.from(Buffer.from(resp.resultB64, 'base64'))).toEqual([10, 20, 30]);
  });

  // Issue #260 flip-prep #3: when an op wins the WASM mutex and begins executing,
  // the doc posts OFFSCREEN_OP_STARTED (target sw, op_id) so the SW arms the write
  // deadline at execution start, not dispatch. Fire-and-forget, from inside the lock.
  it('posts OFFSCREEN_OP_STARTED (target sw + op_id) when the op begins executing', async () => {
    await loadModule();
    const posted: any[] = [];
    G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
      posted.push(m);
      return undefined;
    });
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({ op_id: 'op-start', method: 'getAccount', argsB64: [encodeArg('a')] }),
      {},
      sendResponse
    );
    await flush();

    const started = posted.find(m => m?.type === 'OFFSCREEN_OP_STARTED');
    expect(started).toBeTruthy();
    expect(started.target).toBe('sw');
    expect(started.op_id).toBe('op-start');
    // The dispatched op still completed normally.
    expect(sendResponse.mock.calls[0][0].ok).toBe(true);
  });

  it('abandons a call evicted while its client was still building, before touching the ambient id (#777)', async () => {
    // The build is a parking await INSIDE the hold, and its eager genesis fetch goes
    // to the very node a `syncState` dispatch is now bounded against — so an eviction
    // here is reachable, not theoretical. What resumes is worse than an unmutexed WASM
    // call: `currentOpId` and `reassertCurrentOpId` are AMBIENT, so a corpse would
    // overwrite the successor's, routing the successor's mid-execute sign to the
    // corpse's callbacks and deadline, and then null the id on its own way out.
    await loadModule();
    const miden: any = await import('lib/miden/sdk/miden-client');
    const posted: any[] = [];
    G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
      posted.push(m);
      return undefined;
    });

    const buildClient = G.__off.getMidenClient;
    let releaseBuild!: () => void;
    const parkedBuild = new Promise<void>(resolve => {
      releaseBuild = resolve;
    });
    G.__off.getMidenClient = jest.fn(async (...args: unknown[]) => {
      await parkedBuild;
      return buildClient(...args);
    });

    const sendResponse = jest.fn();
    capturedListener!(callReq({ op_id: 'op-evicted-in-build', method: 'syncState', argsB64: [] }), {}, sendResponse);
    await flush();
    // Parked in the build, holding the lock, having touched nothing yet.
    expect(posted.find(m => m?.type === 'OFFSCREEN_OP_STARTED')).toBeUndefined();

    miden.__evictHolder();
    releaseBuild();
    await flush();

    // The response comes from the EVICTION itself — the lock's rejection wins the
    // race, so this call is answered before the parked build even resolves. Asserted
    // to pin the classification the SW's kill rails read; the guard's own contribution
    // is the two assertions below it.
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(false);
    expect(resp.errorName).toBe('WasmClientPoisonedError');
    expect(posted.find(m => m?.type === 'OFFSCREEN_OP_STARTED')).toBeUndefined();
    expect(G.__off.clientSyncState).not.toHaveBeenCalled();
  });

  it('getAccount: refuses to serialize the account read before an eviction (#788)', async () => {
    // The Account the read returns is a borrow of the shared client's RefCell, not
    // a snapshot — so when an eviction during the read hands the mutex to a
    // successor, the abandoned dispatch's `serialize()` would be a second borrow
    // alongside whatever the successor is doing. The guard must stop this
    // read-only dispatch at its first post-await WASM touch.
    await loadModule();
    const miden: any = await import('lib/miden/sdk/miden-client');
    const serializeSpy = jest.fn(() => new Uint8Array([10, 20, 30]));
    let releaseRead!: () => void;
    const parkedRead = new Promise<void>(resolve => {
      releaseRead = resolve;
    });
    G.__off.clientGetAccount = jest.fn(async () => {
      await parkedRead;
      return { serialize: serializeSpy };
    });

    const sendResponse = jest.fn();
    capturedListener!(
      callReq({ op_id: 'op-acc-evicted', method: 'getAccount', argsB64: [encodeArg('mtst1qqaccount')] }),
      {},
      sendResponse
    );
    await flush();

    miden.__evictHolder();
    releaseRead();
    await flush();

    // The corpse never touched the account it was handed; the SW-side answer is the
    // eviction's own poison classification.
    expect(serializeSpy).not.toHaveBeenCalled();
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(false);
    expect(resp.errorName).toBe('WasmClientPoisonedError');
  });

  // The same guard for the reads whose reach-through happens one frame
  // deeper, INSIDE `MidenClientInterface`, where the dispatch cannot place a
  // check either side of it: `exportNote` serializes the live export result,
  // `getInputNoteDetails` and `getDetailsCommitmentMatches` reduce live records, and `getConsumableNoteDtos`
  // makes a second shared-client call (`getSyncHeight`) after the listing's
  // await. Each is handed a liveness callback, and these dispatches used to be
  // marked `_context` — the reach-through was simply unguarded.
  //
  // The assertion is on the CALLBACK, not just its presence: a dispatch that
  // passes a function which never throws satisfies `expect.any(Function)` and
  // guards nothing.
  it.each([
    ['exportNote', 'clientExportNote', ['note-x', 'Details'], undefined, 'in offscreen'],
    ['getInputNoteDetails', 'clientGetInputNoteDetails', [{ ids: ['0xabc'] }], undefined, 'in offscreen'],
    [
      'getDetailsCommitmentMatches',
      'clientGetDetailsCommitmentMatches',
      [['0xcommitment'], ['0xreal']],
      undefined,
      'in offscreen'
    ],
    // The consumability read names each of its checks; the dispatch forwards that step into its own label.
    [
      'getConsumableNotes',
      'clientGetConsumableNoteDtos',
      ['mtst1qqaccount'],
      'after the reader build',
      'in offscreen getConsumableNotes, after the reader build'
    ],
    [
      'getGuardianDriftCommitment',
      'clientGetGuardianDriftCommitment',
      ['mtst1qqaccount'],
      'after the account header read',
      'in offscreen getGuardianDriftCommitment, after the account header read'
    ],
    [
      'getBalanceVaultSnapshot',
      'clientGetBalanceVaultSnapshot',
      ['mtst1qqaccount'],
      'after the reader build',
      'in offscreen getBalanceVaultSnapshot, after the reader build'
    ]
  ] as const)(
    '%s: hands the interface a liveness check that refuses after an eviction (#788)',
    async (method, clientFn, args, step, expected) => {
      await loadModule();
      const miden: any = await import('lib/miden/sdk/miden-client');
      let assertLive!: (step?: string) => void;
      let releaseRead!: () => void;
      const parkedRead = new Promise<void>(resolve => {
        releaseRead = resolve;
      });
      G.__off[clientFn] = jest.fn(async (...called: unknown[]) => {
        assertLive = called[called.length - 1] as (step?: string) => void;
        await parkedRead;
        return [];
      });

      const sendResponse = jest.fn();
      capturedListener!(
        callReq({ op_id: `op-${method}-evicted`, method, argsB64: args.map(encodeArg) }),
        {},
        sendResponse
      );
      await flush();

      expect(G.__off[clientFn]).toHaveBeenCalledWith(...args, expect.any(Function));

      // While the hold is still ours the check is silent — the falsifier for the
      // throw below, which would otherwise pass against a callback that always
      // throws and guards nothing either.
      expect(() => assertLive()).not.toThrow();

      miden.__evictHolder();
      let thrown: unknown;
      try {
        assertLive(step);
      } catch (e) {
        thrown = e;
      }
      // The poison class, so the SW's kill classifiers read it as an abandonment
      // rather than an ordinary failure; the site names itself on the `cause`.
      expect((thrown as Error)?.name).toBe('WasmClientPoisonedError');
      expect(((thrown as Error).cause as Error).message).toContain(expected);

      releaseRead();
      await flush();
      expect(sendResponse.mock.calls[0][0].ok).toBe(false);
    }
  );

  it('does NOT post OFFSCREEN_OP_STARTED for an unknown method (never wins the mutex)', async () => {
    await loadModule();
    const posted: any[] = [];
    G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
      posted.push(m);
      return undefined;
    });
    const sendResponse = jest.fn();
    capturedListener!(callReq({ op_id: 'op-x', method: 'frobnicate', argsB64: [] }), {}, sendResponse);
    await flush();

    expect(posted.find(m => m?.type === 'OFFSCREEN_OP_STARTED')).toBeUndefined();
    expect(sendResponse.mock.calls[0][0].errorCode).toBe('UNKNOWN_METHOD');
  });

  it('returns resultB64:null when getAccount finds no account', async () => {
    await loadModule();
    G.__off.clientGetAccount = jest.fn(async () => null);
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method: 'getAccount', argsB64: [encodeArg('missing')] }), {}, sendResponse);
    await flush();

    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(resp.op_id).toBe('op-abc');
    expect(resp.resultB64).toBeNull();
  });

  it('reuses the offscreen-owned client across successive calls', async () => {
    await loadModule();
    const r1 = jest.fn();
    capturedListener!(callReq({ method: 'getAccount', argsB64: [encodeArg('a')] }), {}, r1);
    await flush();
    const r2 = jest.fn();
    capturedListener!(callReq({ method: 'getAccount', argsB64: [encodeArg('b')] }), {}, r2);
    await flush();

    expect(r1.mock.calls[0][0].ok).toBe(true);
    expect(r2.mock.calls[0][0].ok).toBe(true);
    // getOrCreateClient cached the client → getMidenClient ran exactly once.
    expect(G.__off.getMidenClient).toHaveBeenCalledTimes(1);
  });

  it('responds ok:false + UNKNOWN_METHOD for an unregistered method', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const ret = capturedListener!(callReq({ method: 'frobnicate', argsB64: [] }), {}, sendResponse);
    expect(ret).toBe(true);
    await flush();

    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(false);
    expect(resp.op_id).toBe('op-abc');
    expect(resp.errorCode).toBe('UNKNOWN_METHOD');
    // Never resolved a client for an unknown method.
    expect(G.__off.getMidenClient).not.toHaveBeenCalled();
  });

  it('responds ok:false with the Error message when the dispatched method throws', async () => {
    await loadModule();
    G.__off.clientGetAccount = jest.fn(async () => {
      throw new Error('store read boom');
    });
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method: 'getAccount', argsB64: [encodeArg('x')] }), {}, sendResponse);
    await flush();

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("call 'getAccount' failed"), expect.any(Error));
    const resp = sendResponse.mock.calls[0][0];
    expect(resp).toEqual({ ok: false, op_id: 'op-abc', error: 'store read boom' });
  });

  it('imports a recovered P2IDE output under the offscreen WASM lock', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'importGuardianHistoryP2ideNotes',
        argsB64: ['summary', 'account', 'note'].map(encodeArg)
      }),
      {},
      sendResponse
    );
    await flush();
    expect(G.__off.clientImportGuardianHistoryP2ideNotes).toHaveBeenCalledWith(
      'summary',
      'account',
      'note',
      expect.anything(),
      'op-abc'
    );
    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: true, resultB64: null });
  });

  it('names a history data error on the ok:false reply, so the SW rebuilds its class', async () => {
    await loadModule();
    let liveHold: unknown;
    G.__off.clientDecodeGuardianHistory = jest.fn(async () => {
      liveHold = jest.requireMock('lib/miden/sdk/miden-client').getCurrentWasmLockHold();
      throw new GuardianHistoryDataError('Guardian summary is too large');
    });
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method: 'decodeGuardianHistory', argsB64: [encodeArg('summary')] }), {}, sendResponse);
    await flush();

    expect(liveHold).toBeDefined();
    expect(G.__off.clientDecodeGuardianHistory).toHaveBeenCalledWith('summary', liveHold);
    expect(sendResponse.mock.calls[0][0]).toMatchObject({
      ok: false,
      op_id: 'op-abc',
      errorName: 'GuardianHistoryDataError',
      error: 'Guardian summary is too large'
    });
  });

  it('preserves the SDK errorCode on the ok:false reply when a WRITE throws an apply-after-submit error (#260 funds-critical)', async () => {
    await loadModule();
    // The offscreen client runs `useWorker:false`, so a failed write throws the RAW
    // main-thread JsError still carrying the SDK's `errorCode` string (the exact
    // shape `extractSdkErrorCode` reads on the flag-off inline path). The catch must
    // ship that code across the bus, or the SW classifier reads undefined and
    // MISCLASSIFIES an on-chain-live tx as Failed → requeue → double-spend.
    const applyErr: Error & { errorCode?: string } = new Error('local apply failed after submit');
    applyErr.errorCode = 'ApplyTransactionAfterSubmitFailed';
    G.__off.clientSendTransaction = jest.fn(async () => {
      throw applyErr;
    });
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'sendTransaction',
        argsB64: [
          encodeArg({
            accountId: 'mtst1qacc',
            secondaryAccountId: 'mtst1qrecipient',
            faucetId: 'mtst1qfaucet',
            noteType: 'public',
            amount: '1000',
            extraInputs: {}
          })
        ]
      }),
      {},
      sendResponse
    );
    await flush();

    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(false);
    expect(resp.op_id).toBe('op-abc');
    expect(resp.error).toContain('local apply failed after submit');
    // The stable code rides the reply → the SW re-attaches it → Completed, not Failed.
    expect(resp.errorCode).toBe('ApplyTransactionAfterSubmitFailed');
  });

  it('ignores an OFFSCREEN_CALL not targeted at the offscreen doc (returns false)', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const ret = capturedListener!(
      {
        target: 'somewhere-else',
        type: 'OFFSCREEN_CALL',
        op_id: 'x',
        method: 'getAccount',
        argsB64: [],
        deadline_ms: null
      },
      {},
      sendResponse
    );
    expect(ret).toBe(false);
    await flush();
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('W1: serializes concurrent OFFSCREEN_CALLs through the offscreen WASM mutex', async () => {
    await loadModule();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    G.__off.clientGetAccount = jest.fn(async (id: string) => {
      order.push(`start:${id}`);
      if (id === 'first') await firstGate;
      order.push(`end:${id}`);
      return { serialize: () => new Uint8Array([1]) };
    });

    const r1 = jest.fn();
    const r2 = jest.fn();
    capturedListener!(callReq({ op_id: 'op1', method: 'getAccount', argsB64: [encodeArg('first')] }), {}, r1);
    capturedListener!(callReq({ op_id: 'op2', method: 'getAccount', argsB64: [encodeArg('second')] }), {}, r2);
    await flush();

    // Second op is queued behind the first's lock — it has NOT begun dispatch.
    expect(order).toEqual(['start:first']);

    releaseFirst();
    await flush();

    // First fully completes and releases before the second even starts.
    expect(order).toEqual(['start:first', 'end:first', 'start:second', 'end:second']);
    expect(r1.mock.calls[0][0].ok).toBe(true);
    expect(r2.mock.calls[0][0].ok).toBe(true);
  });

  it('a try-lock account read answers busy while the offscreen mutex is held, and the account when it is free', async () => {
    await loadModule();
    const miden = await import('lib/miden/sdk/miden-client');
    let releaseHolder!: () => void;
    const held = miden.withWasmClientLock(
      () =>
        new Promise<void>(resolve => {
          releaseHolder = resolve;
        })
    );
    await flush();
    const busyResponse = jest.fn();
    capturedListener!(
      callReq({ op_id: 'fee-busy', method: 'tryGetAccount', argsB64: [encodeArg('fee-account')] }),
      {},
      busyResponse
    );
    await flush();
    const repliesWhileHeld = busyResponse.mock.calls.map(([reply]) => reply);
    const wasHeld = miden.isWasmClientBusy();
    const accountReadsWhileHeld = G.__off.clientGetAccount.mock.calls.length;
    const clientBuildsWhileHeld = G.__off.getMidenClient.mock.calls.length;
    releaseHolder();
    await held;
    await flush();

    expect(repliesWhileHeld).toEqual([
      expect.objectContaining({
        ok: true,
        op_id: 'fee-busy',
        resultB64: Buffer.from(JSON.stringify({ ran: false })).toString('base64')
      })
    ]);
    expect(wasHeld).toBe(true);
    expect(accountReadsWhileHeld).toBe(0);
    expect(clientBuildsWhileHeld).toBe(0);

    const freeResponse = jest.fn();
    capturedListener!(
      callReq({ op_id: 'fee-free', method: 'tryGetAccount', argsB64: [encodeArg('fee-account')] }),
      {},
      freeResponse
    );
    await flush();

    expect(freeResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: true,
        op_id: 'fee-free',
        resultB64: Buffer.from(
          JSON.stringify({ ran: true, accountB64: Buffer.from([10, 20, 30]).toString('base64') })
        ).toString('base64')
      })
    );
    expect(G.__off.clientGetAccount).toHaveBeenCalledWith('fee-account');
    expect(miden.isWasmClientBusy()).toBe(false);
  });

  it('bounds a syncState dispatch at the sync ceiling, and leaves the writes on the default (#777)', async () => {
    // The service worker's 30s `withTimeout` bounds its OWN promise, not this hold.
    // A node that accepts SyncChainMmr and never answers held this realm's mutex — the
    // one every send and claim queues behind — until the five-minute last resort, with
    // the SW having discarded the answer four and a half minutes earlier.
    await loadModule();
    const miden: any = await import('lib/miden/sdk/miden-client');
    const before = miden.lockOptionsSeen.length;

    capturedListener!(callReq({ op_id: 'sync-op', method: 'syncState', argsB64: [] }), {}, jest.fn());
    await flush();
    capturedListener!(
      callReq({ op_id: 'drift-op', method: 'getGuardianDriftCommitment', argsB64: [encodeArg('mtst1qqaccount')] }),
      {},
      jest.fn()
    );
    await flush();
    capturedListener!(
      callReq({ op_id: 'export-op', method: 'exportNote', argsB64: [encodeArg('n'), encodeArg('Details')] }),
      {},
      jest.fn()
    );
    await flush();

    const [syncOptions, driftOptions, exportOptions] = miden.lockOptionsSeen.slice(before);
    expect(syncOptions).toEqual({ watchdogMs: 120_000, label: 'offscreen-sync' });
    expect(driftOptions).toEqual({ watchdogMs: 120_000, label: 'offscreen-guardian-drift-read' });
    // A write is legitimately long — it signs and proves, and carries its own
    // deadline — so it stays on the default ceiling.
    expect(exportOptions).toBeUndefined();
  });

  it('dispatches syncState, runs the sync, and returns resultB64:null (SyncSummary discarded)', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const ret = capturedListener!(callReq({ method: 'syncState', argsB64: [] }), {}, sendResponse);
    expect(ret).toBe(true);
    await flush();

    expect(G.__off.clientSyncState).toHaveBeenCalledTimes(1);
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(resp.op_id).toBe('op-abc');
    // The sync ran, but its SyncSummary is deliberately not serialized.
    expect(resp.resultB64).toBeNull();
  });

  it('drives the commit-wait poll loop in-realm (syncChain + id-filtered list) and resolves resultB64:null when committed', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const ret = capturedListener!(
      callReq({ method: 'waitForTransactionCommit', argsB64: [encodeArg('0xtxid')] }),
      {},
      sendResponse
    );
    expect(ret).toBe(true);
    await flush();

    // Follow-up #1: the wait no longer delegates to the SDK's waitFor — it drives the
    // poll loop against the OFFSCREEN-owned raw client (the realm that applied the tx),
    // reproducing waitFor's chain-sync + id-filter. The default status is committed, so
    // it resolves on the first poll WITHOUT ever sleeping (no yield needed).
    expect(G.__off.clientSyncChain).toHaveBeenCalledTimes(1);
    expect(G.__off.clientTransactionsList).toHaveBeenCalledWith({ ids: ['0xtxid'] });
    // The old delegate is never called anymore.
    expect(G.__off.clientWaitForTransactionCommit).not.toHaveBeenCalled();
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(resp.op_id).toBe('op-abc');
    // The wait resolves void — nothing to serialize back to the SW.
    expect(resp.resultB64).toBeNull();
  });

  it('commit-wait tolerates a transient syncChain failure and still resolves when committed (matches SDK waitFor)', async () => {
    await loadModule();
    // syncChain throws (transient) but the id-filtered list still reports committed —
    // the loop must swallow the sync error and proceed, exactly as the SDK waitFor does.
    G.__off.clientSyncChain = jest.fn(async () => {
      throw new Error('node unreachable (transient)');
    });
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({ method: 'waitForTransactionCommit', argsB64: [encodeArg('0xtxid')] }),
      {},
      sendResponse
    );
    await flush();

    expect(G.__off.clientSyncChain).toHaveBeenCalled();
    expect(G.__off.clientTransactionsList).toHaveBeenCalledWith({ ids: ['0xtxid'] });
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(resp.resultB64).toBeNull();
  });

  it.each(['RuntimeError', 'WasmClientPoisonedError'])(
    'commit-wait stops before listing transactions after a direct syncChain %s',
    async errorName => {
      await loadModule();
      const { WasmClientPoisonedError } = jest.requireActual('lib/miden/sdk/wasm-client-poison');
      const error =
        errorName === 'RuntimeError'
          ? new WebAssembly.RuntimeError('sync trapped')
          : new WasmClientPoisonedError('watchdog');
      G.__off.clientSyncChain.mockRejectedValueOnce(error);
      const reply = jest.fn();
      capturedListener!(callReq({ method: 'waitForTransactionCommit', argsB64: [encodeArg('0xtxid')] }), {}, reply);
      await flush();
      expect(reply).toHaveBeenCalledTimes(1);
      expect(reply.mock.calls[0]?.[0]).toMatchObject({ ok: false, errorName });
      expect(G.__off.clientSyncChain).toHaveBeenCalledTimes(1);
      expect(G.__off.clientTransactionsList).not.toHaveBeenCalled();
    }
  );

  it('commit-wait keeps polling while pending, then resolves once the tx commits (follow-up #1)', async () => {
    await loadModule();
    jest.useFakeTimers();
    try {
      // Pending for the first two polls, committed on the third.
      G.__off.clientTransactionsList = jest
        .fn()
        .mockResolvedValueOnce([G.__off.pendingStatus])
        .mockResolvedValueOnce([G.__off.pendingStatus])
        .mockResolvedValue([G.__off.committedStatus]);

      const sendResponse = jest.fn();
      capturedListener!(
        callReq({ method: 'waitForTransactionCommit', argsB64: [encodeArg('0xtxid')] }),
        {},
        sendResponse
      );

      // Advance through the 1 s inter-poll sleeps until the commit is observed.
      for (let i = 0; i < 6 && sendResponse.mock.calls.length === 0; i++) {
        // eslint-disable-next-line no-await-in-loop
        await jest.advanceTimersByTimeAsync(1_000);
      }

      expect(G.__off.clientTransactionsList).toHaveBeenCalledTimes(3);
      const resp = sendResponse.mock.calls[0][0];
      expect(resp.ok).toBe(true);
      expect(resp.resultB64).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  // The first check runs straight after submit, before any block, so a 5 s sleep ended nearly every wait on its
  // second check, about 5 s in, however soon the block came (#1492).
  it('commit-wait checks again one second after a pending check (#1492)', async () => {
    await loadModule();
    jest.useFakeTimers();
    try {
      G.__off.clientTransactionsList = jest
        .fn()
        .mockResolvedValueOnce([G.__off.pendingStatus])
        .mockResolvedValue([G.__off.committedStatus]);

      const sendResponse = jest.fn();
      capturedListener!(
        callReq({ method: 'waitForTransactionCommit', argsB64: [encodeArg('0xtxid')] }),
        {},
        sendResponse
      );
      for (let i = 0; i < 6; i++) await jest.advanceTimersByTimeAsync(0);
      expect(G.__off.clientTransactionsList).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(999);
      expect(G.__off.clientTransactionsList).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1);
      for (let i = 0; i < 6; i++) await jest.advanceTimersByTimeAsync(0);
      expect(G.__off.clientTransactionsList).toHaveBeenCalledTimes(2);
      expect(sendResponse).toHaveBeenCalledTimes(1);
      expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: true, resultB64: null });
    } finally {
      jest.useRealTimers();
    }
  });

  it('commit-wait throws (ok:false) when the tx is DISCARDED (rejected)', async () => {
    await loadModule();
    G.__off.clientTransactionsList = jest.fn(async () => [G.__off.discardedStatus]);
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({ method: 'waitForTransactionCommit', argsB64: [encodeArg('0xbadtx')] }),
      {},
      sendResponse
    );
    await flush();

    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(false);
    expect(resp.error).toContain('Transaction rejected');
    expect(resp.error).toContain('0xbadtx');
  });

  it('commit-wait throws (ok:false) with a timeout error when the tx never commits', async () => {
    await loadModule();
    jest.useFakeTimers();
    try {
      // Never commits → the loop must give up at the 60s timeout ceiling.
      G.__off.clientTransactionsList = jest.fn(async () => [G.__off.pendingStatus]);
      const sendResponse = jest.fn();
      capturedListener!(
        callReq({ method: 'waitForTransactionCommit', argsB64: [encodeArg('0xtxid')] }),
        {},
        sendResponse
      );

      // 60 s / 1 s = 60 sleeps before the timeout check throws.
      for (let i = 0; i < 65 && sendResponse.mock.calls.length === 0; i++) {
        // eslint-disable-next-line no-await-in-loop
        await jest.advanceTimersByTimeAsync(1_000);
      }

      const resp = sendResponse.mock.calls[0][0];
      expect(resp.ok).toBe(false);
      expect(resp.error).toContain('Transaction confirmation timed out after 60000ms');
    } finally {
      jest.useRealTimers();
    }
  });

  it('follow-up #1: commit-wait RELEASES the offscreen WASM mutex during its inter-poll sleep so a second op runs', async () => {
    const miden = await import('lib/miden/sdk/miden-client');
    await loadModule();
    jest.useFakeTimers();
    try {
      // Keep the commit-wait pending so it stays in the sleep loop.
      G.__off.clientTransactionsList = jest.fn(async () => [G.__off.pendingStatus]);

      // op1: the commit-wait. It acquires the WASM mutex (via handleCall's
      // withWasmClientLock), polls once (pending), then sleeps — yielding the mutex.
      const r1 = jest.fn();
      capturedListener!(
        callReq({ op_id: 'op1-wait', method: 'waitForTransactionCommit', argsB64: [encodeArg('0xtxid')] }),
        {},
        r1
      );
      await jest.advanceTimersByTimeAsync(0); // settle op1 into its first sleep

      // op1 has not resolved and is sleeping; the mutex must be FREE (yielded).
      expect(r1).not.toHaveBeenCalled();
      expect((miden as any).isWasmClientBusy()).toBe(false);

      // op2: a plain read fired WHILE op1 sleeps. If the yield didn't release the
      // mutex, op2 would queue behind op1 forever; with the yield it runs now.
      const r2 = jest.fn();
      capturedListener!(callReq({ op_id: 'op2-read', method: 'getAccount', argsB64: [encodeArg('acct')] }), {}, r2);
      await jest.advanceTimersByTimeAsync(0);

      // op2 completed DURING op1's sleep — proof the mutex was released.
      expect(r2).toHaveBeenCalledTimes(1);
      expect(r2.mock.calls[0][0].ok).toBe(true);
      expect(G.__off.clientGetAccount).toHaveBeenCalledWith('acct');
      // op1 is still waiting.
      expect(r1).not.toHaveBeenCalled();

      // Let op1 commit and finish so nothing is left dangling.
      G.__off.clientTransactionsList = jest.fn(async () => [G.__off.committedStatus]);
      await jest.advanceTimersByTimeAsync(1_000);
      expect(r1).toHaveBeenCalledTimes(1);
      expect(r1.mock.calls[0][0].ok).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('follow-up #2: an interloper op that signs during the commit-wait sleep sees ITS op_id, and the commit-wait re-asserts its own after the yield', async () => {
    await loadModule();
    jest.useFakeTimers();
    try {
      // Keep the commit-wait pending so it stays in the sleep loop.
      G.__off.clientTransactionsList = jest.fn(async () => [G.__off.pendingStatus]);
      // The interloper write triggers a mid-execute sign via the reverse-IPC stub.
      G.__off.clientConsumeNoteId = jest.fn(async () => {
        const signCb = G.__off.createOptions[0].signCallback;
        await signCb(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6]));
        return { serialize: () => new Uint8Array([9]) };
      });
      // Record the op_id tagged on each reverse-IPC sign request.
      const signOpIds: string[] = [];
      G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
        if (m?.type === OFFSCREEN_SIGN_REQUEST) {
          signOpIds.push(m.op_id);
          return { ok: true, sign_id: m.sign_id, signatureB64: Buffer.from([7]).toString('base64') };
        }
        return undefined; // OFFSCREEN_READY / OFFSCREEN_OP_STARTED etc.
      });

      // op1: the commit-wait. Settle it into its first sleep (mutex yielded).
      const r1 = jest.fn();
      capturedListener!(
        callReq({ op_id: 'op1-wait', method: 'waitForTransactionCommit', argsB64: [encodeArg('0xtxid')] }),
        {},
        r1
      );
      await jest.advanceTimersByTimeAsync(0);

      // op2: an interloper WRITE fired during op1's sleep. Its mid-execute sign must be
      // tagged with op2's id — the ambient op_id is op2 while op2 owns the mutex.
      const r2 = jest.fn();
      capturedListener!(
        callReq({
          op_id: 'op2-sign',
          method: 'consumeNoteId',
          argsB64: [encodeArg({ accountId: 'a', noteId: 'n', noteIds: ['n'] })]
        }),
        {},
        r2
      );
      await jest.advanceTimersByTimeAsync(0);

      expect(r2).toHaveBeenCalledTimes(1);
      expect(r2.mock.calls[0][0].ok).toBe(true);
      expect(signOpIds).toEqual(['op2-sign']); // the interloper's sign saw ITS id

      // op1 resumes from the sleep and RE-ASSERTS its own op_id (op2 had cleared the
      // global on completion). Advance into op1's next sleep, then drive a sign
      // directly: it must carry op1's id — proof the invariant was restored. Without
      // the re-assert the ambient id would be null here and this sign would throw.
      await jest.advanceTimersByTimeAsync(1_000);
      await jest.advanceTimersByTimeAsync(0);
      const signCb = G.__off.createOptions[0].signCallback;
      await signCb(new Uint8Array([8]), new Uint8Array([8]));

      expect(signOpIds).toEqual(['op2-sign', 'op1-wait']);
      // op1 is still pending (never committed); no dangling assertion needed — the
      // realm-reset in afterEach tears it down.
      expect(r1).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('an EVICTED commit-wait stops re-asserting its op_id, so the live successor keeps its own (#775)', async () => {
    // The mirror image of follow-up #2, and the reason that re-assert is
    // conditional. The eviction rejects the SW-side caller but does not stop this
    // loop - the corpse keeps polling every second for up to a minute. Re-asserting
    // unconditionally means each of those polls stamps a dead op's id over
    // whoever is genuinely running, and the ambient id is what tags a reverse-IPC
    // sign. The SW pauses the WRITE DEADLINE of the op a sign is tagged with, so
    // a live write's sign attributed to the corpse leaves the real write's
    // deadline running while it waits on the user.
    await loadModule();
    // AFTER loadModule: it resets the module registry, so an earlier import would
    // hand back a different mock instance with its own lock state.
    const miden: any = await import('lib/miden/sdk/miden-client');
    jest.useFakeTimers();
    try {
      // The corpse must be evicted while it is RUNNING and owns the lock, which
      // is the only state eviction actually targets — a holder suspended in a
      // yield is not the eviction target. Park its first poll to hold it there.
      let releasePoll!: () => void;
      const firstPoll = new Promise<void>(resolve => {
        releasePoll = resolve;
      });
      let polls = 0;
      G.__off.clientTransactionsList = jest.fn(async () => {
        if (++polls === 1) await firstPoll;
        return [G.__off.pendingStatus];
      });
      let releaseSuccessor!: (v: unknown) => void;
      G.__off.clientConsumeNoteId = jest.fn(
        () =>
          new Promise(resolve => {
            releaseSuccessor = resolve;
          })
      );
      const signOpIds: string[] = [];
      G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
        if (m?.type === OFFSCREEN_SIGN_REQUEST) {
          signOpIds.push(m.op_id);
          return { ok: true, sign_id: m.sign_id, signatureB64: Buffer.from([7]).toString('base64') };
        }
        return undefined;
      });

      const r1 = jest.fn();
      capturedListener!(
        callReq({ op_id: 'op1-evicted', method: 'waitForTransactionCommit', argsB64: [encodeArg('0xtxid')] }),
        {},
        r1
      );
      await jest.advanceTimersByTimeAsync(0);

      // Evict exactly as lock recovery does: the SW-side caller's promise rejects
      // and the mutex frees, while the poll loop carries on running.
      miden.__evictHolder();
      for (let i = 0; i < 6; i++) await jest.advanceTimersByTimeAsync(0);
      expect(r1).toHaveBeenCalledTimes(1);
      expect(r1.mock.calls[0][0].ok).toBe(false);

      // A live successor takes the now-free lock and parks mid-execute, so it is
      // the genuine owner of the ambient id for the whole window that follows.
      const r2 = jest.fn();
      capturedListener!(
        callReq({
          op_id: 'op2-live',
          method: 'consumeNoteId',
          argsB64: [encodeArg({ accountId: 'a', noteId: 'n', noteIds: ['n'] })]
        }),
        {},
        r2
      );
      await jest.advanceTimersByTimeAsync(0);

      // Let the corpse out of its parked poll. Its hold is stale now, so its
      // yield runs the sleep WITHOUT the mutex and it resumes straight into the
      // re-assert while the successor is still holding — several polls' worth of
      // chances to stamp its dead id over the live one.
      releasePoll();
      await jest.advanceTimersByTimeAsync(15_000);

      const signCb = G.__off.createOptions[0].signCallback;
      await signCb(new Uint8Array([8]), new Uint8Array([8]));
      expect(signOpIds).toEqual(['op2-live']);

      releaseSuccessor({ serialize: () => new Uint8Array([9]) });
      await jest.advanceTimersByTimeAsync(0);
      expect(r2.mock.calls[0][0].ok).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('an EVICTED commit-wait stops making WASM calls entirely, not just re-stamping its id (#775)', async () => {
    // Once the hold is stale the yield no longer touches the mutex, so every
    // remaining lap ran `syncChain` + `transactions.list` with NO mutex held, right
    // alongside the successor that legitimately holds it — the concurrent-access
    // crash the mutex exists to prevent, for up to a minute after nobody is left
    // awaiting the result.
    await loadModule();
    const miden: any = await import('lib/miden/sdk/miden-client');
    jest.useFakeTimers();
    try {
      let releasePoll!: () => void;
      const firstPoll = new Promise<void>(resolve => {
        releasePoll = resolve;
      });
      let polls = 0;
      G.__off.clientTransactionsList = jest.fn(async () => {
        if (++polls === 1) await firstPoll;
        return [G.__off.pendingStatus];
      });

      const r1 = jest.fn();
      capturedListener!(
        callReq({ op_id: 'op1-evicted', method: 'waitForTransactionCommit', argsB64: [encodeArg('0xtxid')] }),
        {},
        r1
      );
      await jest.advanceTimersByTimeAsync(0);

      miden.__evictHolder();
      for (let i = 0; i < 6; i++) await jest.advanceTimersByTimeAsync(0);
      expect(r1.mock.calls[0][0].ok).toBe(false);

      // A successor takes the freed lock and holds it across the whole window.
      let releaseSuccessor!: (v: unknown) => void;
      G.__off.clientConsumeNoteId = jest.fn(
        () =>
          new Promise(resolve => {
            releaseSuccessor = resolve;
          })
      );
      const r2 = jest.fn();
      capturedListener!(
        callReq({
          op_id: 'op2-live',
          method: 'consumeNoteId',
          argsB64: [encodeArg({ accountId: 'a', noteId: 'n', noteIds: ['n'] })]
        }),
        {},
        r2
      );
      await jest.advanceTimersByTimeAsync(0);

      const syncsBefore = G.__off.clientSyncChain.mock.calls.length;
      releasePoll();
      await jest.advanceTimersByTimeAsync(30_000);

      // The corpse ran its parked poll to completion and then stopped: no further
      // laps, at a second apiece across 30 s.
      expect(polls).toBe(1);
      expect(G.__off.clientSyncChain.mock.calls.length).toBe(syncsBefore);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('abandoning a confirmation poll'));

      releaseSuccessor({ serialize: () => new Uint8Array([9]) });
      await jest.advanceTimersByTimeAsync(0);
      expect(r2.mock.calls[0][0].ok).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a LIVE commit-wait whose client is replaced under it rebuilds and keeps polling (#775)', async () => {
    // The other half of the same guard, and the half that is observable — but NOT the
    // same situation. The hold is still ours, so nobody else is in the client; what
    // happened is that an interloper op which took the mutex during one of our sleeps
    // was evicted, replacing the singleton. Abandoning here threw away a structural
    // guardian confirmation — whose rotation may already be on chain — over somebody
    // else's eviction. Answering `null` would be worse still: that is the committed
    // path, and a guardian leaf reads it as licence to run its structural completion
    // (rotating the local hot-key pointer against a change that never landed). So the
    // poll does neither: it rebuilds and keeps looking.
    await loadModule();
    jest.useFakeTimers();
    try {
      let releasePoll!: () => void;
      const firstPoll = new Promise<void>(resolve => {
        releasePoll = resolve;
      });
      G.__off.clientTransactionsList = jest
        .fn()
        .mockImplementationOnce(async () => {
          await firstPoll;
          return [G.__off.pendingStatus];
        })
        .mockImplementation(async () => [G.__off.committedStatus]);

      const r1 = jest.fn();
      capturedListener!(
        callReq({ op_id: 'op1-live', method: 'waitForTransactionCommit', argsB64: [encodeArg('0xtxid')] }),
        {},
        r1
      );
      await jest.advanceTimersByTimeAsync(0);

      // No eviction: this dispatch still owns its hold and is still awaited. Only the
      // client goes bad under it.
      G.__off.clientIsDisposed = true;
      releasePoll();
      await jest.advanceTimersByTimeAsync(10_000);

      // Re-resolved rather than abandoned, and the answer comes from a poll that
      // actually saw the commit.
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('rebuilding and continuing'));
      expect(r1).toHaveBeenCalledTimes(1);
      expect(r1.mock.calls[0][0].ok).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('polls the REBUILT client, not the poisoned one it was handed (#775)', async () => {
    // The assertion the test above cannot make: that the rebuild actually happened.
    // Keeping the old reference would answer from a client the realm has abandoned —
    // reading a store the poisoned module may never advance again — so the poll must
    // be seen to move onto the new build. Only THIS build is disposed (the shared
    // flag would dispose the replacement too), and the poison hook nulls the realm's
    // memo exactly as production does, so the next resolve constructs build 2.
    await loadModule();
    const disposedBuild = G.__off.clientBuilds;
    jest.useFakeTimers();
    try {
      let releasePoll!: () => void;
      const firstPoll = new Promise<void>(resolve => {
        releasePoll = resolve;
      });
      G.__off.clientTransactionsList = jest
        .fn()
        .mockImplementationOnce(async () => {
          await firstPoll;
          return [G.__off.pendingStatus];
        })
        .mockImplementation(async () => [G.__off.committedStatus]);

      const r1 = jest.fn();
      capturedListener!(
        callReq({ op_id: 'op1-rebuild', method: 'waitForTransactionCommit', argsB64: [encodeArg('0xtxid')] }),
        {},
        r1
      );
      await jest.advanceTimersByTimeAsync(0);
      const pollingBuild = G.__off.listBuilds[0];
      expect(pollingBuild).toBeGreaterThan(disposedBuild - 1);

      // An interloper's eviction poisons the shared client and drops the memo.
      G.__off.disposedBuilds.add(pollingBuild);
      for (const listener of G.__off.poisonedListeners ?? []) listener();
      releasePoll();
      await jest.advanceTimersByTimeAsync(10_000);

      expect(r1.mock.calls[0][0].ok).toBe(true);
      // Every lap after the rebuild came from a LATER build than the poisoned one.
      const buildsAfter = G.__off.listBuilds.slice(1);
      expect(buildsAfter.length).toBeGreaterThan(0);
      expect(buildsAfter.every((build: number) => build > pollingBuild)).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the poison classification when the REBUILD itself fails (#775)', async () => {
    // The rebuild reaches the node (the create does an eager genesis fetch), so it can
    // fail on its own. Surfacing that as a plain error writes the row Failed like any
    // ordinary failure — and for a structural guardian op that means skipping a
    // completion step for a rotation that may be on chain. What happened is still an
    // abandonment, so it has to be reported as one: `isWasmClientPoisonedError` is
    // what every kill classifier reads to tell those apart.
    await loadModule();
    const disposedBuild = G.__off.clientBuilds;
    jest.useFakeTimers();
    try {
      let releasePoll!: () => void;
      const firstPoll = new Promise<void>(resolve => {
        releasePoll = resolve;
      });
      G.__off.clientTransactionsList = jest.fn(async () => {
        await firstPoll;
        return [G.__off.pendingStatus];
      });

      const r1 = jest.fn();
      capturedListener!(
        callReq({ op_id: 'op1-rebuild-fails', method: 'waitForTransactionCommit', argsB64: [encodeArg('0xtxid')] }),
        {},
        r1
      );
      await jest.advanceTimersByTimeAsync(0);

      G.__off.disposedBuilds.add(G.__off.listBuilds[0] ?? disposedBuild + 1);
      for (const listener of G.__off.poisonedListeners ?? []) listener();
      G.__off.getMidenClient = jest.fn(async () => {
        throw new Error('genesis fetch failed');
      });
      releasePoll();
      await jest.advanceTimersByTimeAsync(10_000);

      expect(r1).toHaveBeenCalledTimes(1);
      const resp = r1.mock.calls[0][0];
      expect(resp.ok).toBe(false);
      // The classification is the point: unwrapped, this arrives as a plain `Error`
      // carrying "genesis fetch failed", which the SW writes Failed like any other.
      expect(resp.errorName).toBe('WasmClientPoisonedError');
      expect(resp.errorReason).toBe('watchdog');
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops polling when the hold goes stale during the REBUILD (#775)', async () => {
    // The rebuild is itself an await, and a long one — the create does an eager
    // genesis fetch against the same node whose parking caused the eviction that
    // poisoned us. An eviction landing inside it leaves the loop holding a fresh,
    // healthy client and NO mutex, so its next WASM call runs alongside the successor
    // that legitimately holds the lock. The loop-top guard cannot see this: it ran
    // before the rebuild started, and the post-sync one is already a call too late.
    await loadModule();
    const miden: any = await import('lib/miden/sdk/miden-client');
    jest.useFakeTimers();
    try {
      G.__off.clientTransactionsList = jest.fn(async () => [G.__off.pendingStatus]);

      const r1 = jest.fn();
      capturedListener!(
        callReq({
          op_id: 'op1-evicted-in-rebuild',
          method: 'waitForTransactionCommit',
          argsB64: [encodeArg('0xtxid')]
        }),
        {},
        r1
      );
      // Let the first lap complete and park in its inter-poll sleep.
      for (let i = 0; i < 6; i++) await jest.advanceTimersByTimeAsync(0);
      expect(G.__off.clientSyncChain).toHaveBeenCalledTimes(1);
      const pollingBuild = G.__off.listBuilds[0];

      // An interloper's eviction poisons this build and drops the memo while we sleep,
      // and the replacement's construction then parks.
      G.__off.disposedBuilds.add(pollingBuild);
      for (const listener of G.__off.poisonedListeners ?? []) listener();
      const buildClient = G.__off.getMidenClient;
      let releaseRebuild!: () => void;
      const parkedRebuild = new Promise<void>(resolve => {
        releaseRebuild = resolve;
      });
      G.__off.getMidenClient = jest.fn(async (...args: unknown[]) => {
        await parkedRebuild;
        return buildClient(...args);
      });

      // Second lap: takes the rebuild branch and parks there.
      await jest.advanceTimersByTimeAsync(1_000);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('rebuilding and continuing'));

      // Evicted while the rebuild is in flight, then the rebuild succeeds.
      miden.__evictHolder();
      for (let i = 0; i < 6; i++) await jest.advanceTimersByTimeAsync(0);
      releaseRebuild();
      await jest.advanceTimersByTimeAsync(30_000);

      expect(r1.mock.calls[0][0].ok).toBe(false);
      // Not one further WASM call on the rebuilt client. `syncChain` is the assertion
      // that bites: it is the FIRST call after the rebuild, so a guard only after the
      // sync would already have let it run unmutexed.
      expect(G.__off.clientSyncChain).toHaveBeenCalledTimes(1);
      expect(G.__off.clientTransactionsList).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops polling when the hold goes stale during the post-sync WASM call (#775)', async () => {
    // The loop-top guard cannot cover the window it opens itself: an eviction landing
    // inside `syncChain()` — whose own failure is swallowed — would otherwise let
    // `transactions.list()` run with NO mutex held, alongside the successor that
    // legitimately holds it. That is the double-borrow the mutex exists to prevent,
    // reached through the one await the guard sits in front of.
    await loadModule();
    const miden: any = await import('lib/miden/sdk/miden-client');
    jest.useFakeTimers();
    try {
      let releaseSync!: () => void;
      const parkedSync = new Promise<void>(resolve => {
        releaseSync = resolve;
      });
      let syncs = 0;
      G.__off.clientSyncChain = jest.fn(async () => {
        if (++syncs === 1) await parkedSync;
        return { __syncSummary: true };
      });
      G.__off.clientTransactionsList = jest.fn(async () => [G.__off.pendingStatus]);

      const r1 = jest.fn();
      capturedListener!(
        callReq({ op_id: 'op1-evicted-in-sync', method: 'waitForTransactionCommit', argsB64: [encodeArg('0xtxid')] }),
        {},
        r1
      );
      await jest.advanceTimersByTimeAsync(0);

      // Evicted while parked INSIDE the sync, then the sync answers late.
      miden.__evictHolder();
      for (let i = 0; i < 6; i++) await jest.advanceTimersByTimeAsync(0);
      expect(r1.mock.calls[0][0].ok).toBe(false);

      releaseSync();
      await jest.advanceTimersByTimeAsync(30_000);

      // The corpse never reached its WASM read, and never ran another lap.
      expect(G.__off.clientTransactionsList).not.toHaveBeenCalled();
      expect(syncs).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops before the status read when the hold goes stale during the transactions.list await (#788)', async () => {
    // The post-sync guard covers the `transactions.list` CALL, but the list is an
    // await of its own, and the records it returns are borrows of the shared
    // client — a `transactionStatus()` read after an eviction landing inside the
    // list would double-borrow alongside the successor. A read-only poll, so the
    // never-guard-post-submit rule does not apply.
    await loadModule();
    const miden: any = await import('lib/miden/sdk/miden-client');
    const statusSpy = jest.fn(() => ({ isCommitted: () => true, isDiscarded: () => false }));
    let releaseList!: () => void;
    const parkedList = new Promise<void>(resolve => {
      releaseList = resolve;
    });
    G.__off.clientTransactionsList = jest.fn(async () => {
      await parkedList;
      return [{ transactionStatus: statusSpy }];
    });

    const sendResponse = jest.fn();
    capturedListener!(
      callReq({ op_id: 'op-evicted-in-list', method: 'waitForTransactionCommit', argsB64: [encodeArg('0xtxid')] }),
      {},
      sendResponse
    );
    await flush();

    // Evicted while parked INSIDE the list, then the list answers late — with a
    // status that reads COMMITTED, so an unguarded loop would report success.
    miden.__evictHolder();
    releaseList();
    await flush();

    expect(statusSpy).not.toHaveBeenCalled();
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(false);
    expect(resp.errorName).toBe('WasmClientPoisonedError');
  });

  it('a LIVE commit-wait whose replacement client is ALSO poisoned still never reports a commit (#775)', async () => {
    // The rebuild is not a licence to answer "committed" without seeing one. If the
    // realm keeps poisoning every client it builds, the poll must run out of time and
    // say so — the one answer it must never invent is the successful one.
    await loadModule();
    jest.useFakeTimers();
    try {
      G.__off.clientTransactionsList = jest.fn(async () => [G.__off.pendingStatus]);
      G.__off.clientIsDisposed = true;

      const r1 = jest.fn();
      capturedListener!(
        callReq({ op_id: 'op1-live-forever', method: 'waitForTransactionCommit', argsB64: [encodeArg('0xtxid')] }),
        {},
        r1
      );
      await jest.advanceTimersByTimeAsync(70_000);

      expect(r1).toHaveBeenCalledTimes(1);
      expect(r1.mock.calls[0][0].ok).toBe(false);
      expect(String(r1.mock.calls[0][0].error)).toContain('timed out');
      // It really did take the rebuild branch, on every lap, rather than reaching the
      // deadline some other way: with the branch skipped the poll polls a disposed
      // client and still times out, so the assertions above alone cannot tell the two
      // apart. (Build COUNT is not the signal — the realm memoizes, and nothing here
      // poisons the memo, so every lap gets the same disposed instance back. That is
      // the scenario: a realm that cannot produce a healthy client must run out of
      // time rather than invent a commit.)
      const rebuildWarnings = warnSpy.mock.calls.filter(call => String(call[0]).includes('rebuilding and continuing'));
      expect(rebuildWarnings.length).toBeGreaterThan(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('dispatches exportNote and ships the serialized note bytes verbatim', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const ret = capturedListener!(
      callReq({ method: 'exportNote', argsB64: [encodeArg('note-x'), encodeArg('Details')] }),
      {},
      sendResponse
    );
    expect(ret).toBe(true);
    await flush();

    // Both args decoded across the wire.
    // Both args decoded, plus the post-await liveness re-check the interface
    // method runs before the serialize (see the guarded-reach-through test below).
    expect(G.__off.clientExportNote).toHaveBeenCalledWith('note-x', 'Details', expect.any(Function));
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(Array.from(Buffer.from(resp.resultB64, 'base64'))).toEqual([44, 55, 66]);
  });

  it('dispatches getInputNoteDetails and JSON-encodes the plain DTO array', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const ret = capturedListener!(
      callReq({ method: 'getInputNoteDetails', argsB64: [encodeArg({ ids: ['0xabc'] })] }),
      {},
      sendResponse
    );
    expect(ret).toBe(true);
    await flush();

    // The plain-object query decoded back intact.
    expect(G.__off.clientGetInputNoteDetails).toHaveBeenCalledWith({ ids: ['0xabc'] }, expect.any(Function));
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    // resultB64 is the UTF-8 JSON of the DTO array — decode + parse it back and
    // prove the numeric enums (noteType:0, state:2) and strings all survived.
    const decoded = JSON.parse(Buffer.from(resp.resultB64, 'base64').toString('utf8'));
    expect(decoded).toEqual([
      { noteId: '0xabc', senderAccountId: 'mtst1qsender', assets: [], noteType: 0, nullifier: '0xn', state: 2 }
    ]);
  });

  it('dispatches a commitment batch and JSON-encodes the ordered DTO entries', async () => {
    await loadModule();
    const dto = [
      { notes: [{ noteId: 'n9' }], uncommitted: 0 },
      { notes: [], uncommitted: 1 }
    ];
    G.__off.clientGetDetailsCommitmentMatches.mockResolvedValueOnce(dto);
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'getDetailsCommitmentMatches',
        argsB64: [encodeArg(['0xcommitment', '0xother']), encodeArg(['n9', 'n10'])]
      }),
      {},
      sendResponse
    );
    await flush();

    expect(G.__off.clientGetDetailsCommitmentMatches).toHaveBeenCalledWith(
      ['0xcommitment', '0xother'],
      ['n9', 'n10'],
      expect.any(Function)
    );
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(JSON.parse(Buffer.from(resp.resultB64, 'base64').toString('utf8'))).toEqual(dto);
  });

  it('dispatches getDetailsCommitmentMatches and JSON-encodes its plain DTO (#1389)', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({ method: 'getDetailsCommitmentMatches', argsB64: [encodeArg(['0xcommitment']), encodeArg(['0xreal'])] }),
      {},
      sendResponse
    );
    await flush();

    expect(G.__off.clientGetDetailsCommitmentMatches).toHaveBeenCalledWith(
      ['0xcommitment'],
      ['0xreal'],
      expect.any(Function)
    );
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(JSON.parse(Buffer.from(resp.resultB64, 'base64').toString('utf8'))).toEqual([
      {
        notes: [
          { noteId: '0xreal', senderAccountId: 'mtst1qsender', assets: [], noteType: 0, nullifier: '0xn', state: 2 }
        ],
        uncommitted: 1
      }
    ]);
  });

  // The read the send/swap retry guard is built on. It has to actually run in
  // this realm: the SW-side proxy previously answered a hardcoded 'not-found'
  // for the flag-on path, which `verifySendLanded` reads as "cannot prove it
  // landed" and retries through — so the guard was inert on the default path.
  it.each(['committed', 'pending', 'not-found'] as const)(
    'dispatches getTransactionCommitState and JSON-encodes %p',
    async expected => {
      await loadModule();
      G.__off.clientGetTransactionCommitState.mockResolvedValueOnce(expected);
      const sendResponse = jest.fn();
      const ret = capturedListener!(
        callReq({ method: 'getTransactionCommitState', argsB64: [encodeArg('0xtxid')] }),
        {},
        sendResponse
      );
      expect(ret).toBe(true);
      await flush();

      expect(G.__off.clientGetTransactionCommitState).toHaveBeenCalledWith('0xtxid');
      const resp = sendResponse.mock.calls[0][0];
      expect(resp.ok).toBe(true);
      expect(JSON.parse(Buffer.from(resp.resultB64, 'base64').toString('utf8'))).toBe(expected);
    }
  );

  it('dispatches getConsumableNotes and JSON-encodes the reduced DTO array (issue #260 slice 4)', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const ret = capturedListener!(
      callReq({ method: 'getConsumableNotes', argsB64: [encodeArg('mtst1qqaccount')] }),
      {},
      sendResponse
    );
    expect(ret).toBe(true);
    await flush();

    // accountId arg decoded across the wire; reduction ran on the offscreen client.
    expect(G.__off.clientGetConsumableNoteDtos).toHaveBeenCalledWith('mtst1qqaccount', expect.any(Function));
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(resp.op_id).toBe('op-abc');
    // resultB64 is UTF-8 JSON of the DTO array — the numeric enums (noteType:1,
    // state:2), nested asset strings and swapAttachment all survive the round-trip.
    const decoded = JSON.parse(Buffer.from(resp.resultB64, 'base64').toString('utf8'));
    expect(decoded).toEqual([
      {
        noteId: '0xnote',
        nullifier: '0xnull',
        noteType: 1,
        senderAccountId: 'mtst1qsender',
        state: 2,
        assets: [{ amount: '100', faucetId: 'mtst1qfaucet' }],
        swapAttachment: null
      }
    ]);
  });

  it.each(['ab'.repeat(32), null])('encodes only the Guardian drift commitment: %p', async commitment => {
    await loadModule();
    G.__off.clientGetGuardianDriftCommitment.mockResolvedValueOnce(commitment);
    const sendResponse = jest.fn();
    expect(
      capturedListener!(
        callReq({ method: 'getGuardianDriftCommitment', argsB64: [encodeArg('mtst1qqaccount')] }),
        {},
        sendResponse
      )
    ).toBe(true);
    await flush();

    expect(G.__off.clientGetGuardianDriftCommitment).toHaveBeenCalledWith('mtst1qqaccount', expect.any(Function));
    expect(G.__off.clientGetAccount).not.toHaveBeenCalled();
    const response = sendResponse.mock.calls[0][0];
    expect(response.ok).toBe(true);
    expect(JSON.parse(Buffer.from(response.resultB64, 'base64').toString('utf8'))).toBe(commitment);
  });

  it('encodes an absent balance vault snapshot as JSON null', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const ret = capturedListener!(
      callReq({ method: 'getBalanceVaultSnapshot', argsB64: [encodeArg('mtst1qqaccount')] }),
      {},
      sendResponse
    );
    expect(ret).toBe(true);
    await flush();

    expect(G.__off.clientGetBalanceVaultSnapshot).toHaveBeenCalledWith('mtst1qqaccount', expect.any(Function));
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(Buffer.from(resp.resultB64, 'base64').toString('utf8')).toBe('null');
  });

  it('dispatches buildPswapCancelRequest and returns the fee-aware request bytes verbatim', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const ret = capturedListener!(
      callReq({
        method: 'buildPswapCancelRequest',
        argsB64: [encodeArg('mtst1qqaccount'), encodeArg('0xtip')]
      }),
      {},
      sendResponse
    );
    expect(ret).toBe(true);
    await flush();

    // A request without the flag builds as a live order does, with it false (#1487).
    expect(G.__off.clientBuildPswapCancelRequest).toHaveBeenCalledWith(
      'mtst1qqaccount',
      '0xtip',
      expect.any(Function),
      {
        allowNodeNote: false
      }
    );
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(Buffer.from(resp.resultB64, 'base64')).toEqual(Buffer.from([20, 14, 7, 6]));
  });

  it('dispatches a node-note buildPswapCancelRequest with its option', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'buildPswapCancelRequest',
        argsB64: [encodeArg('mtst1qqaccount'), encodeArg('0xtip'), encodeArg(true)]
      }),
      {},
      sendResponse
    );
    await flush();

    expect(G.__off.clientBuildPswapCancelRequest).toHaveBeenCalledWith(
      'mtst1qqaccount',
      '0xtip',
      expect.any(Function),
      {
        allowNodeNote: true
      }
    );
    expect(sendResponse.mock.calls[0][0].ok).toBe(true);
  });

  it("dispatches buildPswapCancelRequest with the row's order note bytes decoded from base64", async () => {
    await loadModule();
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'buildPswapCancelRequest',
        argsB64: [encodeArg('mtst1qqaccount'), encodeArg('0xtip'), encodeArg(false), encodeArg('AQID')]
      }),
      {},
      sendResponse
    );
    await flush();

    expect(G.__off.clientBuildPswapCancelRequest).toHaveBeenCalledWith(
      'mtst1qqaccount',
      '0xtip',
      expect.any(Function),
      { allowNodeNote: false, orderNoteBytes: new Uint8Array([1, 2, 3]) }
    );
    expect(sendResponse.mock.calls[0][0].ok).toBe(true);
  });

  it('forwards closed errorPurchaseBuildReason for buildPswapConsumeRequest failures only', async () => {
    await loadModule();
    const { annotatePurchaseBuild } = await import('lib/telemetry/purchase-build-diagnostics');
    const failure = new Error('GameCoin sale note 0xdeadbeef is unavailable');
    annotatePurchaseBuild(failure, { purchaseBuildReason: 'sale_note_absent' });
    G.__off.clientBuildPswapConsumeRequest.mockRejectedValueOnce(failure);
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'purchase-fail-op',
        method: 'buildPswapConsumeRequest',
        argsB64: [encodeArg('mtst1buyer'), encodeArg('0xdeadbeef'), encodeArg('1000'), encodeArg('mtst1seller')]
      }),
      {},
      sendResponse
    );
    await flush();
    expect(sendResponse.mock.calls[0]?.[0]).toMatchObject({
      ok: false,
      op_id: 'purchase-fail-op',
      errorPurchaseBuildReason: 'sale_note_absent'
    });

    const otherFailure = new Error('cancel failed');
    annotatePurchaseBuild(otherFailure, { purchaseBuildReason: 'sale_note_absent' });
    G.__off.clientBuildPswapCancelRequest.mockRejectedValueOnce(otherFailure);
    const cancelResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'cancel-fail-op',
        method: 'buildPswapCancelRequest',
        argsB64: [encodeArg('mtst1buyer'), encodeArg('0xdeadbeef'), encodeArg(false)]
      }),
      {},
      cancelResponse
    );
    await flush();
    expect(cancelResponse).toHaveBeenCalledTimes(1);
    expect(cancelResponse.mock.calls[0]?.[0]).toMatchObject({ ok: false, op_id: 'cancel-fail-op' });
    expect(cancelResponse.mock.calls[0]?.[0]?.errorPurchaseBuildReason).toBeUndefined();
  });

  it('forwards closed errorVaultShortfall for vault-shortfall errors on all four allowed methods only', async () => {
    await loadModule();
    const { annotateVaultShortfall } = await import('lib/telemetry/vault-shortfall-diagnostics');
    const shortfall = new Error('assertion failed with error code: 644413868907058392');
    const expected = {
      vaultShortfallKind: 'unavailable',
      vaultBalanceState: 'account_missing',
      hasPendingSend: 'unavailable',
      consumeNoteCount: 'not_applicable'
    } as const;
    G.__off.clientSendTransaction.mockRejectedValueOnce(shortfall);
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'vault-shortfall-send-op',
        method: 'sendTransaction',
        argsB64: [
          encodeArg({
            accountId: 'mtst1sender',
            secondaryAccountId: 'mtst1recipient',
            faucetId: 'mtst1faucet',
            amount: '100',
            noteType: 'private'
          })
        ]
      }),
      {},
      sendResponse
    );
    await flush();
    expect(sendResponse.mock.calls[0]?.[0]).toMatchObject({
      ok: false,
      op_id: 'vault-shortfall-send-op',
      errorVaultShortfall: expected
    });

    G.__off.clientConsumeNoteId.mockRejectedValueOnce(
      new Error('assertion failed with error code: 644413868907058392')
    );
    const consumeResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'vault-shortfall-consume-op',
        method: 'consumeNoteId',
        argsB64: [encodeArg({ accountId: 'mtst1sender', noteId: '0xn1', noteIds: ['0xn1', '0xn2'] })]
      }),
      {},
      consumeResponse
    );
    await flush();
    expect(consumeResponse.mock.calls[0]?.[0]).toMatchObject({
      ok: false,
      op_id: 'vault-shortfall-consume-op',
      errorVaultShortfall: { ...expected, consumeNoteCount: 'multiple' }
    });

    G.__off.clientSwapTransaction.mockRejectedValueOnce(
      new Error('assertion failed with error code: 644413868907058392')
    );
    const swapResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'vault-shortfall-swap-op',
        method: 'swapTransaction',
        argsB64: [
          encodeArg({
            accountId: 'mtst1sender',
            faucetId: 'mtst1faucet',
            amount: '100',
            noteType: 'public',
            extraInputs: {
              requestedFaucetId: 'mtst1req',
              requestedAmount: '50',
              balanceScope: 'testnet|queued-endpoint'
            },
            swapFeeContext: {
              scope: 'testnet|queued-endpoint',
              nativeAssetId: 'mtst1qfee',
              feeFaucetId: null,
              baseFee: '7'
            }
          })
        ]
      }),
      {},
      swapResponse
    );
    await flush();
    expect(swapResponse.mock.calls[0]?.[0]).toMatchObject({
      ok: false,
      op_id: 'vault-shortfall-swap-op',
      errorVaultShortfall: expected
    });

    const gpShortfall = new Error('assertion failed with error code: 644413868907058392');
    G.__off.deserializeTxRequest.mockImplementationOnce(() => {
      throw gpShortfall;
    });
    const gpResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'vault-shortfall-gp-op',
        method: 'guardianPipeline',
        argsB64: [encodeArg('mtst1sender'), encodeArg(new Uint8Array([1])), encodeArg(true), encodeArg(null)]
      }),
      {},
      gpResponse
    );
    await flush();
    expect(gpResponse.mock.calls[0]?.[0]).toMatchObject({
      ok: false,
      op_id: 'vault-shortfall-gp-op',
      errorVaultShortfall: { ...expected, consumeNoteCount: 'unavailable' }
    });

    // Cold offscreen sync caches (returning null in this file's mock) fall back to the SW-supplied feeConfig on the envelope.
    G.__off.clientNewTransaction.mockRejectedValueOnce(
      new Error('assertion failed with error code: 644413868907058392')
    );
    const newTxResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'vault-shortfall-newtx-op',
        method: 'newTransaction',
        feeConfig: {
          scope: 'offscreen-rpc|devnet',
          feeFaucetId: null,
          nativeAssetId: 'mtst1qfee',
          verificationBaseFee: 7
        },
        argsB64: [encodeArg('mtst1sender'), encodeArg(new Uint8Array([1])), encodeArg(false)]
      }),
      {},
      newTxResponse
    );
    await flush();
    expect(newTxResponse.mock.calls[0]?.[0]).toMatchObject({
      ok: false,
      op_id: 'vault-shortfall-newtx-op',
      errorVaultShortfall: { ...expected, consumeNoteCount: 'unavailable' }
    });

    // Zero verificationBaseFee is valid on zero-fee chains (classifies sufficient_reserve instead of fee_config_unknown).
    G.__off.clientAccountsGet.mockResolvedValueOnce({
      vault: () => ({
        fungibleAssets: () => [
          { faucetId: () => ({ canonical: 'mtst1qfee' }), amount: () => 10n },
          { faucetId: () => ({ canonical: 'mtst1faucet' }), amount: () => 50n }
        ]
      })
    });
    G.__off.clientSendTransaction.mockRejectedValueOnce(
      new Error('assertion failed with error code: 644413868907058392')
    );
    const zeroFeeResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'vault-shortfall-zero-fee-op',
        method: 'sendTransaction',
        feeConfig: {
          scope: 'offscreen-rpc|devnet',
          feeFaucetId: null,
          nativeAssetId: 'mtst1qfee',
          verificationBaseFee: 0
        },
        argsB64: [
          encodeArg({
            accountId: 'mtst1sender',
            secondaryAccountId: 'mtst1recipient',
            faucetId: 'mtst1faucet',
            amount: '100',
            noteType: 'private'
          })
        ]
      }),
      {},
      zeroFeeResponse
    );
    await flush();
    expect(zeroFeeResponse.mock.calls[0]?.[0]).toMatchObject({
      ok: false,
      op_id: 'vault-shortfall-zero-fee-op',
      errorVaultShortfall: {
        vaultShortfallKind: 'stale_or_unknown',
        vaultBalanceState: 'sufficient_reserve',
        hasPendingSend: 'unavailable',
        consumeNoteCount: 'not_applicable'
      }
    });

    // Mismatched feeConfig.scope is ignored instead of classifying with another endpoint's fee config.
    G.__off.clientAccountsGet.mockResolvedValueOnce({
      vault: () => ({
        fungibleAssets: () => [{ faucetId: () => ({ canonical: 'mtst1qfee' }), amount: () => 10n }]
      })
    });
    G.__off.clientNewTransaction.mockRejectedValueOnce(
      new Error('assertion failed with error code: 644413868907058392')
    );
    const staleScopeResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'vault-shortfall-stale-scope-op',
        method: 'newTransaction',
        feeConfig: {
          scope: 'other-rpc|devnet',
          feeFaucetId: null,
          nativeAssetId: 'mtst1qfee',
          verificationBaseFee: 7
        },
        argsB64: [encodeArg('mtst1sender'), encodeArg(new Uint8Array([1])), encodeArg(false)]
      }),
      {},
      staleScopeResponse
    );
    await flush();
    expect(staleScopeResponse.mock.calls[0]?.[0]).toMatchObject({
      ok: false,
      op_id: 'vault-shortfall-stale-scope-op',
      errorVaultShortfall: {
        vaultShortfallKind: 'stale_or_unknown',
        vaultBalanceState: 'fee_config_unknown',
        hasPendingSend: 'unavailable',
        consumeNoteCount: 'unavailable'
      }
    });

    const nonShortfall = new Error('unrelated send failure');
    annotateVaultShortfall(nonShortfall, expected);
    G.__off.clientSendTransaction.mockRejectedValueOnce(nonShortfall);
    const nonShortfallResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'non-shortfall-send-op',
        method: 'sendTransaction',
        argsB64: [
          encodeArg({
            accountId: 'mtst1sender',
            secondaryAccountId: 'mtst1recipient',
            faucetId: 'mtst1faucet',
            amount: '100',
            noteType: 'private'
          })
        ]
      }),
      {},
      nonShortfallResponse
    );
    await flush();
    expect(nonShortfallResponse.mock.calls[0]?.[0]?.errorVaultShortfall).toBeUndefined();

    const unrelated = new Error('assertion failed with error code: 644413868907058392');
    annotateVaultShortfall(unrelated, expected);
    G.__off.clientBuildPswapCancelRequest.mockRejectedValueOnce(unrelated);
    const unrelatedResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'unrelated-shortfall-op',
        method: 'buildPswapCancelRequest',
        argsB64: [encodeArg('mtst1buyer'), encodeArg('0xdeadbeef'), encodeArg(false)]
      }),
      {},
      unrelatedResponse
    );
    await flush();
    expect(unrelatedResponse.mock.calls[0]?.[0]?.errorVaultShortfall).toBeUndefined();
  });

  it('dispatches buildClaimPacketCreateRequest → encodes wire payload with requestBytesB64', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const input = {
      accountId: 'acc',
      faucetId: '0xf1',
      totalAmount: '100',
      slotCount: 1,
      distribution: 'equal',
      mode: 'group',
      network: 'testnet',
      blocksUntilExpiry: 10
    };
    const ret = capturedListener!(
      callReq({
        method: 'buildClaimPacketCreateRequest',
        argsB64: [encodeArg(JSON.stringify(input))]
      }),
      {},
      sendResponse
    );
    expect(ret).toBe(true);
    await flush();

    expect(G.__off.clientBuildClaimPacketCreateRequest).toHaveBeenCalledWith(input, expect.any(Function));
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    const wire = JSON.parse(Buffer.from(resp.resultB64, 'base64').toString('utf8'));
    expect(wire.requestBytesB64).toBe(Buffer.from([4, 5, 6]).toString('base64'));
    expect(wire.packetRecord.packId).toBe('p1');
  });

  it('dispatches buildClaimPacketConsumeRequest with hold guard and zeroes secretBytes after build', async () => {
    const actualCodec = jest.requireActual(
      'lib/miden/back/offscreen-codec'
    ) as typeof import('lib/miden/back/offscreen-codec');
    const mockB64ToBytes = jest.fn((b64: string) => actualCodec.b64ToBytes(b64));
    jest.doMock('lib/miden/back/offscreen-codec', () => ({ ...actualCodec, b64ToBytes: mockB64ToBytes }));
    try {
      await loadModule();
      const sendResponse = jest.fn();
      let seenSecretRef: Uint8Array | undefined;
      let seenSecretCopy: Uint8Array | undefined;
      G.__off.clientBuildClaimPacketConsumeRequest.mockImplementationOnce(
        async (_accountId: string, _slots: unknown, secretBytes?: Uint8Array) => {
          seenSecretRef = secretBytes;
          seenSecretCopy = secretBytes ? Uint8Array.from(secretBytes) : undefined;
          return new Uint8Array([7, 8, 9]);
        }
      );
      const secretB64 = Buffer.alloc(32, 0xab).toString('base64');
      const ret = capturedListener!(
        callReq({
          method: 'buildClaimPacketConsumeRequest',
          argsB64: [encodeArg('acc'), encodeArg('[]'), encodeArg(secretB64)]
        }),
        {},
        sendResponse
      );
      expect(ret).toBe(true);
      await flush();

      expect(mockB64ToBytes).toHaveBeenCalledWith(secretB64);
      expect(seenSecretCopy).toEqual(new Uint8Array(32).fill(0xab));
      expect(G.__off.clientBuildClaimPacketConsumeRequest).toHaveBeenCalledWith(
        'acc',
        [],
        expect.any(Uint8Array),
        expect.any(Function),
        'op-abc'
      );
      expect(seenSecretRef).toEqual(new Uint8Array(32).fill(0));
      expect(sendResponse.mock.calls[0][0].ok).toBe(true);
    } finally {
      jest.dontMock('lib/miden/back/offscreen-codec');
    }
  });

  // ─── Slice 7a: deferred reach-through reads ─────────────────────────────────
  it('dispatches getSyncHeight(fresh:false) → reads the last-synced height, JSON-encoded', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const ret = capturedListener!(callReq({ method: 'getSyncHeight', argsB64: [encodeArg(false)] }), {}, sendResponse);
    expect(ret).toBe(true);
    await flush();

    // Not fresh → getSyncHeight, never a network sync.
    expect(G.__off.clientGetSyncHeight).toHaveBeenCalledTimes(1);
    expect(G.__off.clientSync).not.toHaveBeenCalled();
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(JSON.parse(Buffer.from(resp.resultB64, 'base64').toString('utf8'))).toBe(4242);
  });

  it('dispatches getSyncHeight(fresh:true) → runs a network sync and returns its blockNum', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method: 'getSyncHeight', argsB64: [encodeArg(true)] }), {}, sendResponse);
    await flush();

    // Fresh → sync().blockNum(), never the cached getSyncHeight.
    expect(G.__off.clientSyncState).toHaveBeenCalledTimes(1);
    expect(G.__off.clientGetSyncHeight).not.toHaveBeenCalled();
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(JSON.parse(Buffer.from(resp.resultB64, 'base64').toString('utf8'))).toBe(5000);
  });

  it('getSyncHeight(fresh): refuses to read blockNum() off the summary after an eviction (#788)', async () => {
    // The fresh branch parks on a network sync, and the SyncSummary it returns is
    // a borrow of the shared client — `.blockNum()` after an eviction is the
    // double borrow the hold re-check exists to refuse.
    await loadModule();
    const miden: any = await import('lib/miden/sdk/miden-client');
    const blockNumSpy = jest.fn(() => 5000);
    let releaseSync!: () => void;
    const parkedSync = new Promise<void>(resolve => {
      releaseSync = resolve;
    });
    G.__off.clientSyncState = jest.fn(async () => {
      await parkedSync;
      return { blockNum: blockNumSpy };
    });

    const sendResponse = jest.fn();
    capturedListener!(
      callReq({ op_id: 'op-height-evicted', method: 'getSyncHeight', argsB64: [encodeArg(true)] }),
      {},
      sendResponse
    );
    await flush();

    miden.__evictHolder();
    releaseSync();
    await flush();

    expect(blockNumSpy).not.toHaveBeenCalled();
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(false);
    expect(resp.errorName).toBe('WasmClientPoisonedError');
  });

  it('dispatches getPswapLineage → reduces the live record in-realm to a JSON DTO', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method: 'getPswapLineage', argsB64: [encodeArg('77')] }), {}, sendResponse);
    await flush();

    // The order id decoded across the wire; the reduction ran on the offscreen client.
    expect(G.__off.clientLineage).toHaveBeenCalledWith('77');
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    // Every field the callers read survives, BigInts as decimal strings.
    expect(JSON.parse(Buffer.from(resp.resultB64, 'base64').toString('utf8'))).toEqual({
      orderId: '77',
      currentTipNoteId: '0xtip',
      currentDepth: 2,
      state: 1,
      remainingOffered: '10',
      remainingRequested: '20'
    });
  });

  it('dispatches getPswapLineage → returns resultB64:null when the order is not tracked', async () => {
    await loadModule();
    G.__off.clientLineage = jest.fn(async () => null);
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method: 'getPswapLineage', argsB64: [encodeArg('99')] }), {}, sendResponse);
    await flush();

    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(resp.resultB64).toBeNull();
  });

  it('getPswapLineage: refuses to reduce the live record after an eviction (#788)', async () => {
    // The reduction reaches through the record's live WASM methods, and the record
    // is a borrow of the shared client — an eviction during the lineage read must
    // stop the dispatch before the first touch. One tracking spy behind EVERY
    // record method: the reducer's read order is its own business, so the
    // assertion is that no method was touched at all.
    await loadModule();
    const miden: any = await import('lib/miden/sdk/miden-client');
    const recordRead = jest.fn();
    let releaseLineage!: () => void;
    const parkedLineage = new Promise<void>(resolve => {
      releaseLineage = resolve;
    });
    G.__off.clientLineage = jest.fn(async () => {
      await parkedLineage;
      return {
        orderId: () => {
          recordRead();
          return '77';
        },
        currentTipNoteId: () => {
          recordRead();
          return { toString: () => '0xtip' };
        },
        currentDepth: () => {
          recordRead();
          return 2;
        },
        state: () => {
          recordRead();
          return 1;
        },
        remainingOffered: () => {
          recordRead();
          return 10n;
        },
        remainingRequested: () => {
          recordRead();
          return 20n;
        }
      };
    });

    const sendResponse = jest.fn();
    capturedListener!(
      callReq({ op_id: 'op-lineage-evicted', method: 'getPswapLineage', argsB64: [encodeArg('77')] }),
      {},
      sendResponse
    );
    await flush();

    miden.__evictHolder();
    releaseLineage();
    await flush();

    expect(recordRead).not.toHaveBeenCalled();
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(false);
    expect(resp.errorName).toBe('WasmClientPoisonedError');
  });

  it('dispatches one bulk lineage read and reduces every result in the owning realm', async () => {
    await loadModule();
    G.__off.clientLineages = jest.fn(async () => [
      await G.__off.clientLineage(),
      {
        orderId: () => '88',
        currentTipNoteId: () => ({ toString: () => '0xtip88' }),
        currentDepth: () => 0,
        state: () => 0,
        remainingOffered: () => 9007199254740993n,
        remainingRequested: () => 40n
      }
    ]);
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method: 'getPswapLineages', argsB64: [] }), {}, sendResponse);
    await flush();
    expect(G.__off.clientLineages).toHaveBeenCalledTimes(1);
    const response = sendResponse.mock.calls[0][0];
    expect(response.ok).toBe(true);
    expect(JSON.parse(Buffer.from(response.resultB64, 'base64').toString('utf8'))).toEqual([
      {
        orderId: '77',
        currentTipNoteId: '0xtip',
        currentDepth: 2,
        state: 1,
        remainingOffered: '10',
        remainingRequested: '20'
      },
      {
        orderId: '88',
        currentTipNoteId: '0xtip88',
        currentDepth: 0,
        state: 0,
        remainingOffered: '9007199254740993',
        remainingRequested: '40'
      }
    ]);
  });

  it('serializes an empty bulk lineage snapshot as an array', async () => {
    await loadModule();
    G.__off.clientLineages = jest.fn(async () => []);
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method: 'getPswapLineages', argsB64: [] }), {}, sendResponse);
    await flush();
    const response = sendResponse.mock.calls[0][0];
    expect(response.ok).toBe(true);
    expect(JSON.parse(Buffer.from(response.resultB64, 'base64').toString('utf8'))).toEqual([]);
  });

  it('does not reduce a bulk lineage snapshot after its offscreen hold is evicted', async () => {
    await loadModule();
    const miden = await import('lib/miden/sdk/miden-client');
    const evict: () => void = Reflect.get(miden, '__evictHolder');
    const recordRead = jest.fn(() => '77');
    let release!: () => void;
    const parked = new Promise<void>(resolve => {
      release = resolve;
    });
    G.__off.clientLineages = jest.fn(async () => {
      await parked;
      return [{ orderId: recordRead }];
    });
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method: 'getPswapLineages', argsB64: [] }), {}, sendResponse);
    await flush();
    evict();
    release();
    await flush();
    expect(recordRead).not.toHaveBeenCalled();
    expect(sendResponse.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        ok: false,
        errorName: 'WasmClientPoisonedError'
      })
    );
  });

  it('dispatches getInputNoteSummary → reduces the live record to its noteType (JSON DTO)', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method: 'getInputNoteSummary', argsB64: [encodeArg('0xn')] }), {}, sendResponse);
    await flush();

    expect(G.__off.clientGetInputNote).toHaveBeenCalledWith('0xn');
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(JSON.parse(Buffer.from(resp.resultB64, 'base64').toString('utf8'))).toMatchObject({ noteType: 1 });
  });

  it('dispatches getInputNoteSummary → returns resultB64:null for a not-found note', async () => {
    await loadModule();
    G.__off.clientGetInputNote = jest.fn(async () => null);
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method: 'getInputNoteSummary', argsB64: [encodeArg('missing')] }), {}, sendResponse);
    await flush();

    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(resp.resultB64).toBeNull();
  });

  it('offscreen summary carries fee assets and rejects stale reduction', async () => {
    await loadModule();
    const nativeId = 'native-faucet';
    const tokenId = 'token-faucet';
    const details = jest.fn(() => ({
      assets: () => ({
        fungibleAssets: () => [
          { faucetId: () => ({ canonical: nativeId }), amount: () => 10000n },
          { faucetId: () => ({ canonical: tokenId }), amount: () => 7n }
        ]
      })
    }));
    G.__off.clientGetInputNote.mockResolvedValue({ metadata: () => ({ noteType: () => 1 }), details });
    const liveResponse = jest.fn();
    capturedListener!(callReq({ method: 'getInputNoteSummary', argsB64: [encodeArg('0xn')] }), {}, liveResponse);
    await flush();

    expect(G.__off.clientGetInputNote).toHaveBeenCalledTimes(1);
    expect(liveResponse.mock.calls[0][0].ok).toBe(true);
    const summary = JSON.parse(Buffer.from(liveResponse.mock.calls[0][0].resultB64, 'base64').toString('utf8'));
    expect(summary).toEqual({
      noteType: 1,
      assets: [
        { faucetId: nativeId, amount: '10000' },
        { faucetId: tokenId, amount: '7' }
      ]
    });
    expect(details).toHaveBeenCalledTimes(1);

    const miden: any = await import('lib/miden/sdk/miden-client');
    const staleRecord = { metadata: jest.fn(() => ({ noteType: () => 1 })), details };
    staleRecord.details.mockClear();
    let releaseNote!: () => void;
    const parkedNote = new Promise<void>(resolve => {
      releaseNote = resolve;
    });
    G.__off.clientGetInputNote = jest.fn(async () => {
      await parkedNote;
      return staleRecord;
    });

    const sendResponse = jest.fn();
    capturedListener!(
      callReq({ op_id: 'op-summary-evicted', method: 'getInputNoteSummary', argsB64: [encodeArg('0xn')] }),
      {},
      sendResponse
    );
    await flush();

    miden.__evictHolder();
    releaseNote();
    await flush();

    expect(staleRecord.metadata).not.toHaveBeenCalled();
    expect(staleRecord.details).not.toHaveBeenCalled();
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(false);
    expect(resp.errorName).toBe('WasmClientPoisonedError');
  });

  it('dispatches importNoteBytes → imports into the offscreen store and ships the id back as bytes', async () => {
    await loadModule();
    let liveHold: unknown;
    G.__off.clientImportNoteBytes = jest.fn(async (_bytes: Uint8Array, _hold: unknown) => {
      liveHold = jest.requireMock('lib/miden/sdk/miden-client').getCurrentWasmLockHold();
      return '0ximportedid';
    });
    const sendResponse = jest.fn();
    const noteBytes = new Uint8Array([0xab, 0xcd, 0xef]);
    capturedListener!(callReq({ method: 'importNoteBytes', argsB64: [encodeArg(noteBytes)] }), {}, sendResponse);
    await flush();

    // The raw note bytes crossed intact and were imported into THIS client's store.
    expect(G.__off.clientImportNoteBytes).toHaveBeenCalledTimes(1);
    expect(Array.from(G.__off.clientImportNoteBytes.mock.calls[0][0])).toEqual([0xab, 0xcd, 0xef]);
    expect(liveHold).toEqual(expect.anything());
    expect(G.__off.clientImportNoteBytes.mock.calls[0][1]).toBe(liveHold);
    expect(G.__off.clientImportNoteBytes.mock.calls[0][2]).toEqual({ opId: 'op-abc' });
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(Buffer.from(resp.resultB64, 'base64').toString('utf8')).toBe('0ximportedid');
  });

  it('dispatches proposal-note import and restores note bytes', async () => {
    await loadModule();
    let liveHold: unknown;
    G.__off.clientImportRecoveryNoteBytes = jest.fn(async (_notes: Uint8Array[], _hold: unknown) => {
      liveHold = jest.requireMock('lib/miden/sdk/miden-client').getCurrentWasmLockHold();
      return { imported: 1, failures: 0 };
    });
    const sendResponse = jest.fn();
    const encodedNotes = [Buffer.from([1, 2]).toString('base64'), Buffer.from([3]).toString('base64')];
    const ret = capturedListener!(
      callReq({ method: 'importRecoveryNoteBytes', argsB64: [encodeArg(encodedNotes)] }),
      {},
      sendResponse
    );
    expect(ret).toBe(true);
    await flush();

    expect(G.__off.clientImportRecoveryNoteBytes).toHaveBeenCalledTimes(1);
    expect(G.__off.clientImportRecoveryNoteBytes.mock.calls[0][0]).toEqual([
      new Uint8Array([1, 2]),
      new Uint8Array([3])
    ]);
    expect(liveHold).toEqual(expect.anything());
    expect(G.__off.clientImportRecoveryNoteBytes.mock.calls[0][1]).toBe(liveHold);
    expect(G.__off.clientImportRecoveryNoteBytes.mock.calls[0][2]).toBe('op-abc');
    const response = sendResponse.mock.calls[0][0];
    expect(JSON.parse(Buffer.from(response.resultB64, 'base64').toString('utf8'))).toEqual({
      imported: 1,
      failures: 0
    });
  });

  it('dispatches the public-backfill note import under its hold and restores the note files', async () => {
    await loadModule();
    let liveHold: unknown;
    G.__off.clientImportRecoveryNoteFiles = jest.fn(async (_noteFiles: Uint8Array[], _hold: unknown) => {
      liveHold = jest.requireMock('lib/miden/sdk/miden-client').getCurrentWasmLockHold();
      return { imported: 2, failures: 0 };
    });
    const sendResponse = jest.fn();
    const encoded = [Buffer.from([4]).toString('base64'), Buffer.from([5, 6]).toString('base64')];
    const ret = capturedListener!(
      callReq({ method: 'importRecoveryNoteFiles', argsB64: [encodeArg(encoded)] }),
      {},
      sendResponse
    );
    expect(ret).toBe(true);
    await flush();

    expect(G.__off.clientImportRecoveryNoteFiles.mock.calls[0][0]).toEqual([
      new Uint8Array([4]),
      new Uint8Array([5, 6])
    ]);
    expect(liveHold).toEqual(expect.anything());
    expect(G.__off.clientImportRecoveryNoteFiles.mock.calls[0][1]).toBe(liveHold);
    expect(G.__off.clientImportRecoveryNoteFiles.mock.calls[0][2]).toBe('op-abc');
    const response = sendResponse.mock.calls[0][0];
    expect(JSON.parse(Buffer.from(response.resultB64, 'base64').toString('utf8'))).toEqual({
      imported: 2,
      failures: 0
    });
  });

  // The reads run in the service worker now (#2266), so the offscreen document serves no such op.
  it.each(['recoverPublicNotesRange', 'resolveRecoveryScanRange'])('serves no %s op', async method => {
    await loadModule();
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method, argsB64: [] }), {}, sendResponse);
    await flush();

    expect(sendResponse.mock.calls[0][0].ok).toBe(false);
  });

  it('dispatches the private-note transport drain with a null result', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const ret = capturedListener!(callReq({ method: 'drainPrivateNoteTransport', argsB64: [] }), {}, sendResponse);
    expect(ret).toBe(true);
    await flush();

    expect(G.__off.clientDrainPrivateNoteTransport).toHaveBeenCalledTimes(1);
    const response = sendResponse.mock.calls[0][0];
    expect(response.ok).toBe(true);
    expect(response.resultB64).toBeNull();
  });

  it('dispatches getSerializedInputNoteDetails → reduces each live record in-realm to the wire DTO array', async () => {
    await loadModule();
    // A per-id live record carrying the detail reach-through. Empty fungibleAssets
    // keeps the reduction off the (unmocked) SDK bech32 helper; state/nullifier/noteId
    // still prove the in-realm reduction + per-id iteration, and 'missing' is skipped.
    G.__off.clientGetInputNote = jest.fn(async (id: string) =>
      id === 'missing'
        ? null
        : {
            details: () => ({ assets: () => ({ fungibleAssets: () => [] }) }),
            state: () => ({ toString: () => 'Invalid' }),
            nullifier: () => ({ toString: () => `0x${id}` })
          }
    );
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({ method: 'getSerializedInputNoteDetails', argsB64: [encodeArg(['n1', 'missing', 'n2'])] }),
      {},
      sendResponse
    );
    await flush();

    // One getInputNote per requested id, run against the offscreen-owned client.
    expect(G.__off.clientGetInputNote).toHaveBeenCalledTimes(3);
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    // resultB64 is UTF-8 JSON of the wire DTO array; the not-found note is skipped.
    expect(JSON.parse(Buffer.from(resp.resultB64, 'base64').toString('utf8'))).toEqual([
      { noteId: 'n1', state: 'Invalid', assets: [], nullifier: '0xn1' },
      { noteId: 'n2', state: 'Invalid', assets: [], nullifier: '0xn2' }
    ]);
  });

  it('getSerializedInputNoteDetails: an eviction mid-loop stops the record reduction AND every later fetch (#788)', async () => {
    // The shared loop swallows per-note throws (a not-found note is a skip), so no
    // single up-front check can stop it — the liveness question is PER-ITERATION:
    // the record read after each await and the NEXT iteration's fetch are both
    // WASM borrows. Note 1 resolves before the eviction; the eviction lands during
    // note 2's fetch; note 2's record must never be read and note 3 must never be
    // fetched at all.
    await loadModule();
    const miden: any = await import('lib/miden/sdk/miden-client');
    const secondRecordRead = jest.fn();
    let releaseSecond!: () => void;
    const parkedSecond = new Promise<void>(resolve => {
      releaseSecond = resolve;
    });
    G.__off.clientGetInputNote = jest.fn(async (id: string) => {
      if (id === 'n2') {
        await parkedSecond;
        return {
          details: () => {
            secondRecordRead();
            return { assets: () => ({ fungibleAssets: () => [] }) };
          },
          state: () => {
            secondRecordRead();
            return { toString: () => 'Invalid' };
          },
          nullifier: () => {
            secondRecordRead();
            return { toString: () => '0xn2' };
          }
        };
      }
      return {
        details: () => ({ assets: () => ({ fungibleAssets: () => [] }) }),
        state: () => ({ toString: () => 'Invalid' }),
        nullifier: () => ({ toString: () => `0x${id}` })
      };
    });

    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-details-evicted',
        method: 'getSerializedInputNoteDetails',
        argsB64: [encodeArg(['n1', 'n2', 'n3'])]
      }),
      {},
      sendResponse
    );
    await flush();

    miden.__evictHolder();
    releaseSecond();
    await flush();

    // Note 2's record was fetched before the eviction but never READ after it, and
    // note 3's fetch — a WASM call in its own right — never happened.
    expect(secondRecordRead).not.toHaveBeenCalled();
    expect(G.__off.clientGetInputNote).toHaveBeenCalledTimes(2);
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(false);
    expect(resp.errorName).toBe('WasmClientPoisonedError');
  });

  describe('dryRunTransaction (the USDCx burn fee probe)', () => {
    const REQUEST = new Uint8Array([1, 2, 3]);
    const dryRunReq = (op_id = 'op-dry-run') =>
      callReq({ op_id, method: 'dryRunTransaction', argsB64: [encodeArg('0xaccount'), encodeArg(REQUEST)] });
    const decoded = (resp: { resultB64: string }) => JSON.parse(Buffer.from(resp.resultB64, 'base64').toString('utf8'));

    it("executes the request on this document's client with no sync and no note import", async () => {
      await loadModule();
      const { executeForSummaryAtTip } = await import('@openzeppelin/miden-multisig-client');
      const sendResponse = jest.fn();

      capturedListener!(dryRunReq(), {}, sendResponse);
      await flush();

      const resp = sendResponse.mock.calls[0][0];
      expect(resp.ok).toBe(true);
      // The multisig mock's summary serializes to [0xab].
      expect(decoded(resp)).toEqual({ summaryBytes: Buffer.from([0xab]).toString('base64') });
      const client = await G.__off.getMidenClient.mock.results[0].value;
      expect(G.__off.prepareCustomRequestBytes).toHaveBeenCalledWith(
        client.client,
        '0xaccount',
        REQUEST,
        expect.objectContaining({ mock: 'wasm-lock-hold' })
      );
      expect(executeForSummaryAtTip).toHaveBeenCalledWith(client.client, '0xaccount', {
        __trFromBytes: [1, 2, 3],
        authArg: expect.any(Function)
      });
      expect(G.__off.clientSyncState).not.toHaveBeenCalled();
      expect(G.__off.clientSyncChain).not.toHaveBeenCalled();
      expect(G.__off.clientImportNoteBytes).not.toHaveBeenCalled();
    });

    it('executes locally when the account is already fully authorized, still submitting nothing', async () => {
      await loadModule();
      const { executeForSummaryAtTip } = await import('@openzeppelin/miden-multisig-client');
      jest
        .mocked(executeForSummaryAtTip)
        .mockRejectedValueOnce(new Error('TRANSACTION_ALREADY_AUTHORIZED: already fully authorized'));
      const sendResponse = jest.fn();

      capturedListener!(dryRunReq(), {}, sendResponse);
      await flush();

      const resp = sendResponse.mock.calls[0][0];
      expect(resp.ok).toBe(true);
      expect(decoded(resp)).toEqual({ executedBytes: Buffer.from([55, 66, 77]).toString('base64') });
      expect(G.__off.guardianExecuteRequest).toHaveBeenCalledWith('0xaccount', {
        __trFromBytes: [1, 2, 3],
        authArg: expect.any(Function)
      });
      expect(G.__off.guardianSubmitted).toBe(false);
    });

    it.each([
      ['no signer for the account', 'storage error: Failed to get secret key from IndexedDB'],
      ['no fee faucet for the network', 'no fee faucet is known for network `mlcl`']
    ])('executes locally when the summary fails with %s, still submitting nothing', async (_kind, message) => {
      await loadModule();
      const { executeForSummaryAtTip } = await import('@openzeppelin/miden-multisig-client');
      jest.mocked(executeForSummaryAtTip).mockRejectedValueOnce(new Error(message));
      const sendResponse = jest.fn();

      capturedListener!(dryRunReq(), {}, sendResponse);
      await flush();

      const resp = sendResponse.mock.calls[0][0];
      expect(resp.ok).toBe(true);
      expect(decoded(resp)).toEqual({ executedBytes: Buffer.from([55, 66, 77]).toString('base64') });
      expect(G.__off.guardianExecuteRequest).toHaveBeenCalledWith('0xaccount', {
        __trFromBytes: [1, 2, 3],
        authArg: expect.any(Function)
      });
      expect(G.__off.guardianSubmitted).toBe(false);
    });

    it.each([
      ['an execution failure', () => new Error('the kernel assertion failed')],
      ['a trap', () => new WebAssembly.RuntimeError('failed to generate signature')]
    ])('reports %s as it stands, with no local retry', async (_kind, failure) => {
      await loadModule();
      const { executeForSummaryAtTip } = await import('@openzeppelin/miden-multisig-client');
      const error = failure();
      jest.mocked(executeForSummaryAtTip).mockRejectedValueOnce(error);
      const sendResponse = jest.fn();

      capturedListener!(dryRunReq(), {}, sendResponse);
      await flush();

      const resp = sendResponse.mock.calls[0][0];
      expect(resp.ok).toBe(false);
      expect(resp.error).toBe(error.message);
      expect(G.__off.guardianExecuteRequest).not.toHaveBeenCalled();
    });

    it('refuses to execute once an eviction took its hold during the request preparation', async () => {
      await loadModule();
      const miden: any = await import('lib/miden/sdk/miden-client');
      const { executeForSummaryAtTip } = await import('@openzeppelin/miden-multisig-client');
      let releasePreparation: (() => void) | undefined;
      G.__off.prepareCustomRequestBytes = jest.fn(async (_client: unknown, _account: string, bytes: Uint8Array) => {
        await new Promise<void>(resolve => {
          releasePreparation = resolve;
        });
        return bytes;
      });
      const sendResponse = jest.fn();

      capturedListener!(dryRunReq('op-dry-run-evicted'), {}, sendResponse);
      await flush();
      miden.__evictHolder();
      releasePreparation?.();
      await flush();

      expect(executeForSummaryAtTip).not.toHaveBeenCalled();
      expect(G.__off.deserializeTxRequest).not.toHaveBeenCalled();
      const resp = sendResponse.mock.calls[0][0];
      expect(resp.ok).toBe(false);
      expect(resp.errorName).toBe('WasmClientPoisonedError');
    });
  });

  it('getInputNoteDetails maps a JSON-null query arg back to undefined for the SDK', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    // encodeArg(undefined) → 's:null'; decodeArg → null; dispatch does `?? undefined`.
    capturedListener!(callReq({ method: 'getInputNoteDetails', argsB64: [encodeArg(undefined)] }), {}, sendResponse);
    await flush();

    expect(G.__off.clientGetInputNoteDetails).toHaveBeenCalledWith(undefined, expect.any(Function));
    expect(sendResponse.mock.calls[0][0].ok).toBe(true);
  });

  // Both relays run on the SW client (`midenClientProxy`), so this realm no longer answers them.
  it.each([
    ['sendPrivateNote', [encodeArg(new Uint8Array([0xde, 0xad])), encodeArg('mtst1qrecipient')]],
    ['relayPrivateNoteById', [encodeArg('0xnote'), encodeArg('mtst1qrecipient')]]
  ])('answers %s as an unknown method, relaying nothing', async (method, argsB64) => {
    await loadModule();
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method, argsB64 }), {}, sendResponse);
    await flush();

    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorCode: 'UNKNOWN_METHOD' });
    expect(G.__off.clientSendPrivateNote).not.toHaveBeenCalled();
    expect(G.__off.clientRelayPrivateNoteById).not.toHaveBeenCalled();
  });

  it('dispatches isOutputNoteConsumed → returns the receipt as bytes', async () => {
    await loadModule();
    G.__off.clientIsOutputNoteConsumed.mockResolvedValueOnce(true);
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method: 'isOutputNoteConsumed', argsB64: [encodeArg('0xnote')] }), {}, sendResponse);
    await flush();

    expect(G.__off.clientIsOutputNoteConsumed).toHaveBeenCalledWith('0xnote');
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(Buffer.from(resp.resultB64, 'base64').toString()).toBe('true');
  });

  it('serializes concurrent slice-3 reads through the same offscreen WASM mutex', async () => {
    await loadModule();
    const order: string[] = [];
    let releaseSync!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseSync = resolve;
    });
    G.__off.clientSyncState = jest.fn(async () => {
      order.push('sync:start');
      await gate;
      order.push('sync:end');
      return { __syncSummary: true };
    });
    G.__off.clientExportNote = jest.fn(async () => {
      order.push('export:run');
      return new Uint8Array([1]);
    });

    const r1 = jest.fn();
    const r2 = jest.fn();
    capturedListener!(callReq({ op_id: 'op1', method: 'syncState', argsB64: [] }), {}, r1);
    capturedListener!(
      callReq({ op_id: 'op2', method: 'exportNote', argsB64: [encodeArg('n'), encodeArg('Details')] }),
      {},
      r2
    );
    await flush();

    // exportNote is queued behind syncState's WASM lock — it has NOT run yet.
    expect(order).toEqual(['sync:start']);
    releaseSync();
    await flush();
    expect(order).toEqual(['sync:start', 'sync:end', 'export:run']);
    expect(r1.mock.calls[0][0].ok).toBe(true);
    expect(r2.mock.calls[0][0].ok).toBe(true);
  });

  it('creates the offscreen client with the reverse-IPC sign stub + useWorker:false (slice 5)', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method: 'getAccount', argsB64: [encodeArg('a')] }), {}, sendResponse);
    await flush();

    // MidenClientInterface.create ran once with the two Slice-5 overrides.
    expect(G.__off.createOptions.length).toBe(1);
    const opts = G.__off.createOptions[0];
    expect(opts.useWorker).toBe(false);
    expect(typeof opts.signCallback).toBe('function');
  });

  it('dispatches consumeNoteId (whole-op write) and serializes the TransactionResult (slice 5a)', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const dto = {
      accountId: 'mtst1qacc',
      noteId: '0xn1',
      noteIds: ['0xn1', '0xn2'],
      delegateTransaction: false
    };
    const ret = capturedListener!(callReq({ method: 'consumeNoteId', argsB64: [encodeArg(dto)] }), {}, sendResponse);
    expect(ret).toBe(true);
    await flush();

    // The plain consume DTO decoded across the wire and drove the offscreen client.
    expect(G.__off.clientConsumeNoteId).toHaveBeenCalledWith(dto, expect.any(Function));
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(resp.op_id).toBe('op-abc');
    // resultB64 round-trips the serialized [77,88,99] TransactionResult bytes.
    expect(Array.from(Buffer.from(resp.resultB64, 'base64'))).toEqual([77, 88, 99]);
  });

  it('dispatches sendTransaction (whole-op write), re-widens the string amount to BigInt, serializes the result (slice 5b)', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const dto = {
      accountId: 'mtst1qacc',
      secondaryAccountId: 'mtst1qrecipient',
      faucetId: 'mtst1qfaucet',
      noteType: 'public',
      amount: '1000',
      delegateTransaction: false,
      extraInputs: {
        recallBlocks: 100,
        oneClick: {
          fundingDeadline: '2026-10-22T12:00:00.000Z',
          quote: { quote: { deadline: '2026-10-22T12:10:00.000Z' } }
        }
      }
    };
    const ret = capturedListener!(callReq({ method: 'sendTransaction', argsB64: [encodeArg(dto)] }), {}, sendResponse);
    expect(ret).toBe(true);
    await flush();

    // The DTO decoded across the wire; the string amount was re-widened to a BigInt
    // so the reconstructed row matches what the SDK reads on the SW-inline path.
    expect(G.__off.clientSendTransaction).toHaveBeenCalledTimes(1);
    expect(G.__off.clientSendTransaction).toHaveBeenCalledWith(expect.anything(), expect.any(Function));
    const receivedTx = G.__off.clientSendTransaction.mock.calls[0][0];
    expect(typeof receivedTx.amount).toBe('bigint');
    expect(receivedTx.amount).toBe(1000n);
    expect(receivedTx.accountId).toBe('mtst1qacc');
    expect(receivedTx.secondaryAccountId).toBe('mtst1qrecipient');
    expect(receivedTx.noteType).toBe('public');
    expect(receivedTx.extraInputs).toEqual({
      recallBlocks: 100,
      oneClick: {
        fundingDeadline: '2026-10-22T12:00:00.000Z',
        quote: { quote: { deadline: '2026-10-22T12:10:00.000Z' } }
      }
    });
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(resp.op_id).toBe('op-abc');
    expect(Array.from(Buffer.from(resp.resultB64, 'base64'))).toEqual([11, 22, 33]);
  });

  it('sendTransaction: an evicted dispatch still serializes its result — post-submit is never guarded (#788)', async () => {
    // `client.sendTransaction` is execute→prove→submit→apply in one opaque call,
    // so when control returns here the transaction may already be broadcast.
    // Completing beats aborting past a possible submit — a hold re-check before
    // the serialize would abandon a write the network may have accepted — so this
    // dispatch deliberately has NONE. Pinned so a future guard sweep doesn't add
    // one.
    await loadModule();
    const miden: any = await import('lib/miden/sdk/miden-client');
    const serializeSpy = jest.fn(() => new Uint8Array([11, 22, 33]));
    let releaseWrite!: () => void;
    const parkedWrite = new Promise<void>(resolve => {
      releaseWrite = resolve;
    });
    G.__off.clientSendTransaction = jest.fn(async () => {
      await parkedWrite;
      return { serialize: serializeSpy };
    });

    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-send-evicted',
        method: 'sendTransaction',
        argsB64: [
          encodeArg({
            accountId: 'mtst1qacc',
            secondaryAccountId: 'mtst1qrecipient',
            faucetId: 'mtst1qfaucet',
            noteType: 'public',
            amount: '1000',
            extraInputs: {}
          })
        ]
      }),
      {},
      sendResponse
    );
    await flush();

    miden.__evictHolder();
    releaseWrite();
    await flush();

    // The corpse finished its serialize; the SW was answered by the eviction's
    // poison classification, which is what tells it the submit may have landed.
    expect(serializeSpy).toHaveBeenCalledTimes(1);
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(false);
    expect(resp.errorName).toBe('WasmClientPoisonedError');
  });

  // PR #524: the staged send's per-step stamps are the one thing the SW still needs
  // MID-flight, so they reverse across the bus tagged with the ambient op_id (the
  // same attribution the sign stub uses) instead of riding the final result.
  it('sendTransaction posts an OFFSCREEN_STAGE_EVENT (target sw + ambient op_id) per stage, fire-and-forget (PR #524)', async () => {
    await loadModule();
    const posted: any[] = [];
    G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
      posted.push(m);
      return m?.type === OFFSCREEN_SUBMIT_GATE ? { ok: true } : undefined;
    });
    // The offscreen client drives its onStage hook exactly as the SDK's staged
    // execute → prove → submit pipeline does.
    G.__off.clientSendTransaction = jest.fn(async (_tx: unknown, onStage?: (s: string) => Promise<void> | void) => {
      await onStage?.('executing');
      await onStage?.('proving');
      await onStage?.('submitting');
      return { serialize: () => new Uint8Array([11, 22, 33]) };
    });
    const sendResponse = jest.fn();
    const dto = {
      accountId: 'mtst1qacc',
      secondaryAccountId: 'mtst1qrecipient',
      faucetId: 'mtst1qfaucet',
      noteType: 'public',
      amount: '1000',
      delegateTransaction: false,
      extraInputs: { recallBlocks: 100 }
    };
    capturedListener!(
      callReq({ op_id: 'op-stage', method: 'sendTransaction', argsB64: [encodeArg(dto)], submitGated: true }),
      {},
      sendResponse
    );
    await flush();

    const stageEvents = posted.filter(m => m?.type === 'OFFSCREEN_STAGE_EVENT');
    expect(stageEvents.map(m => m.stage)).toEqual(['executing', 'proving']);
    expect(posted).toContainEqual(
      expect.objectContaining({ type: OFFSCREEN_SUBMIT_GATE, target: 'sw', op_id: 'op-stage' })
    );
    // Every stamp is SW-targeted (the doc's own `target === 'offscreen'` listener
    // can never pick it up) and carries THIS op's ambient id.
    expect(stageEvents.every(m => m.target === 'sw' && m.op_id === 'op-stage')).toBe(true);
    // The write itself completed normally — the stamps rode alongside it.
    expect(sendResponse.mock.calls[0][0].ok).toBe(true);
    expect(Array.from(Buffer.from(sendResponse.mock.calls[0][0].resultB64, 'base64'))).toEqual([11, 22, 33]);
  });

  it.each<[string, string[]]>([
    ['consumeNoteId', [encodeArg({ accountId: 'mtst1qacc', noteId: '0xn1', noteIds: ['0xn1'] })]],
    [
      'sendTransaction',
      [
        encodeArg({
          accountId: 'mtst1qacc',
          secondaryAccountId: 'mtst1qrecipient',
          faucetId: 'mtst1qfaucet',
          noteType: 'public',
          amount: '1',
          extraInputs: {}
        })
      ]
    ],
    [
      'swapTransaction',
      [
        encodeArg({
          accountId: 'mtst1qacc',
          faucetId: 'mtst1qoffered',
          amount: '1',
          extraInputs: { requestedFaucetId: 'mtst1qrequested', requestedAmount: '2' },
          swapFeeContext: {
            scope: 'testnet|queued-endpoint',
            nativeAssetId: 'mtst1qfee',
            feeFaucetId: null,
            baseFee: '7'
          }
        })
      ]
    ],
    ['newTransaction', [encodeArg('mtst1qacc'), encodeArg(new Uint8Array([1])), encodeArg(true)]]
  ])('%s posts its submitting stamp with the evidence the leaf read (#1081)', async (method, argsB64) => {
    await loadModule();
    const posted: unknown[] = [];
    G.chrome.runtime.sendMessage = jest.fn(async (message: unknown) => {
      posted.push(message);
    });
    const leaf = jest.fn(async (...args: unknown[]) => {
      const onStage = args.find(arg => typeof arg === 'function');
      if (typeof onStage === 'function') await onStage('submitting', { evidence: { refBlock: 9 } });
      return { serialize: () => new Uint8Array([1]) };
    });
    const leaves: Record<string, string> = {
      consumeNoteId: 'clientConsumeNoteId',
      sendTransaction: 'clientSendTransaction',
      swapTransaction: 'clientSwapTransaction',
      newTransaction: 'clientNewTransaction'
    };
    G.__off[leaves[method]!] = leaf;
    const sendResponse = jest.fn();
    capturedListener!(callReq({ op_id: 'op-evidence', method, argsB64 }), {}, sendResponse);
    await flush();

    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: true });
    expect(posted).toContainEqual(
      expect.objectContaining({
        type: 'OFFSCREEN_STAGE_EVENT',
        op_id: 'op-evidence',
        stage: 'submitting',
        evidence: { refBlock: 9 }
      })
    );
  });

  it.each([false, true])('holds a gated send behind its journal gate when evicted is %s', async evicted => {
    await loadModule();
    const lock = await import('lib/miden/sdk/miden-client');
    let reply!: (answer: { ok: true }) => void;
    const parked = new Promise<{ ok: true }>(resolve => {
      reply = resolve;
    });
    const gate = jest.fn(() => parked);
    G.chrome.runtime.sendMessage = jest.fn(async (message: { type: string }) =>
      message.type === OFFSCREEN_SUBMIT_GATE ? gate() : undefined
    );
    const submit = jest.fn();
    G.__off.clientSendTransaction = jest.fn(async (_tx: unknown, onStage: (s: string) => Promise<void> | void) => {
      await onStage('submitting');
      submit();
      return { serialize: () => Uint8Array.of(1) };
    });
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        submitGated: true,
        method: 'sendTransaction',
        argsB64: [
          encodeArg({
            accountId: 'a',
            secondaryAccountId: 'b',
            faucetId: 'f',
            noteType: 'public',
            amount: '1',
            extraInputs: {}
          })
        ]
      }),
      {},
      sendResponse
    );
    await flush();

    expect(submit).not.toHaveBeenCalled();
    expect(gate).toHaveBeenCalledTimes(1);
    if (evicted) Reflect.get(lock, '__evictHolder')();
    reply({ ok: true });
    await waitForReply(sendResponse);
    await flush();

    expect(submit).toHaveBeenCalledTimes(evicted ? 0 : 1);
    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: !evicted });
  });

  // A single-key write whose service worker gates its submit asks that gate for its 'submitting' stamp and waits for the
  // answer, so the worker records the crossing before the submit; a refusal, or no answer, submits nothing (#1081).
  describe('a single-key write the service worker gates', () => {
    const gatedWrites: Array<[string, string, string[]]> = [
      [
        'sendTransaction',
        'clientSendTransaction',
        [
          encodeArg({
            accountId: 'mtst1qacc',
            secondaryAccountId: 'mtst1qrecipient',
            faucetId: 'mtst1qfaucet',
            noteType: 'private',
            amount: '1',
            extraInputs: {}
          })
        ]
      ],
      [
        'swapTransaction',
        'clientSwapTransaction',
        [
          encodeArg({
            accountId: 'mtst1qacc',
            faucetId: 'mtst1qoffered',
            amount: '1',
            extraInputs: { requestedFaucetId: 'mtst1qrequested', requestedAmount: '2' },
            swapFeeContext: {
              scope: 'testnet|queued-endpoint',
              nativeAssetId: 'mtst1qfee',
              feeFaucetId: null,
              baseFee: '7'
            }
          })
        ]
      ],
      [
        'newTransaction',
        'clientNewTransaction',
        [encodeArg('mtst1qacc'), encodeArg(new Uint8Array([1])), encodeArg(true)]
      ]
    ];
    // The leaf as the client drives it: the 'submitting' stamp, then the submit.
    const leafThatSubmits = (order: string[]) =>
      jest.fn(async (...args: unknown[]) => {
        const onStage = args.find(arg => typeof arg === 'function');
        if (typeof onStage === 'function') await onStage('submitting', { evidence: { refBlock: 9 } });
        order.push('submit');
        return { serialize: () => new Uint8Array([1]) };
      });

    it.each(gatedWrites)('%s submits only once its gate answered yes', async (method, leaf, argsB64) => {
      await loadModule();
      const order: string[] = [];
      const posted: any[] = [];
      let answer: ((reply: unknown) => void) | undefined;
      G.chrome.runtime.sendMessage = jest.fn((m: any) => {
        posted.push(m);
        if (m?.type !== OFFSCREEN_SUBMIT_GATE) return Promise.resolve(undefined);
        order.push('gate');
        return new Promise(resolve => {
          answer = resolve;
        });
      });
      G.__off[leaf] = leafThatSubmits(order);
      const sendResponse = jest.fn();
      capturedListener!(callReq({ op_id: 'op-gated', method, argsB64, submitGated: true }), {}, sendResponse);
      await flush();

      expect(order).toEqual(['gate']);
      expect(posted).toContainEqual({
        target: 'sw',
        type: OFFSCREEN_SUBMIT_GATE,
        op_id: 'op-gated',
        evidence: { refBlock: 9 }
      });
      answer?.({ ok: true });
      await flush();
      expect(order).toEqual(['gate', 'submit']);
      // The gate is the crossing's record, so no fire-and-forget 'submitting' stamp rides beside it.
      expect(posted.filter(m => m?.type === 'OFFSCREEN_STAGE_EVENT' && m.stage === 'submitting')).toEqual([]);
      expect(sendResponse.mock.calls[0][0].ok).toBe(true);
    });

    const refusals: Array<[string, () => Promise<unknown>]> = [
      ['a refusal', async () => ({ ok: false, error: 'op op-gated has already settled' })],
      ['no answer', async () => undefined],
      ['a lost message', async () => Promise.reject(new Error('Could not establish connection'))]
    ];
    it.each(
      gatedWrites.flatMap(([method, leaf, argsB64]) =>
        refusals.map(([label, reply]) => [method, label, leaf, argsB64, reply] as const)
      )
    )('%s submits nothing after %s, failing before its submit', async (method, _label, leaf, argsB64, reply) => {
      await loadModule();
      const order: string[] = [];
      G.chrome.runtime.sendMessage = jest.fn((m: any) =>
        m?.type === OFFSCREEN_SUBMIT_GATE ? reply() : Promise.resolve(undefined)
      );
      G.__off[leaf] = leafThatSubmits(order);
      const sendResponse = jest.fn();
      capturedListener!(callReq({ op_id: 'op-gated', method, argsB64, submitGated: true }), {}, sendResponse);
      await flush();

      expect(order).toEqual([]);
      // Not a prover failure: nothing re-proves it, and the service worker leaves no entry for it.
      expect(sendResponse.mock.calls[0][0]).toMatchObject({
        ok: false,
        errorName: 'SubmitCrossingUnrecordedError',
        errorBeforeSubmit: true
      });
    });
  });

  it('a stage-event post failure NEVER reaches the write (rejects and synchronous throws are both swallowed)', async () => {
    await loadModule();
    // Model both failure modes on the SAME channel the OP_STARTED signal uses: a
    // rejected promise (no SW receiver) and a synchronous throw (torn-down port).
    let call = 0;
    G.chrome.runtime.sendMessage = jest.fn(() => {
      call += 1;
      if (call % 2 === 0) throw new Error('port closed');
      return Promise.reject(new Error('no receiver'));
    });
    G.__off.clientSendTransaction = jest.fn(async (_tx: unknown, onStage?: (s: string) => Promise<void> | void) => {
      await onStage?.('executing');
      await onStage?.('proving');
      await onStage?.('submitting');
      return { serialize: () => new Uint8Array([11, 22, 33]) };
    });
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-stage-fail',
        method: 'sendTransaction',
        argsB64: [encodeArg({ accountId: 'a', amount: '1', extraInputs: {} })]
      }),
      {},
      sendResponse
    );
    await flush();

    // Losing a stamp costs one blank duration in the UI; it must never fail a
    // funds-moving send.
    expect(sendResponse).toHaveBeenCalledTimes(1);
    expect(sendResponse.mock.calls[0][0].ok).toBe(true);
  });

  it('dispatches swapTransaction (whole-op write), re-widens both string amounts to BigInt, serializes the result (slice 5b)', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    G.__off.readSwapFeeContext.mockResolvedValue({
      scope: 'testnet|queued-endpoint',
      nativeAssetId: 'mtst1qfee',
      feeFaucetId: null,
      baseFee: 7n
    });
    const dto = {
      accountId: 'mtst1qacc',
      faucetId: 'mtst1qoffered',
      amount: '500',
      delegateTransaction: false,
      extraInputs: {
        requestedFaucetId: 'mtst1qrequested',
        requestedAmount: '250',
        balanceScope: 'testnet|queued-endpoint'
      },
      swapFeeContext: {
        scope: 'testnet|queued-endpoint',
        nativeAssetId: 'mtst1qfee',
        feeFaucetId: null,
        baseFee: '7'
      }
    };
    const ret = capturedListener!(callReq({ method: 'swapTransaction', argsB64: [encodeArg(dto)] }), {}, sendResponse);
    expect(ret).toBe(true);
    await flush();

    expect(G.__off.readSwapFeeContext).toHaveBeenCalledWith('testnet|queued-endpoint');
    expect(G.__off.clientSwapTransaction).toHaveBeenCalledTimes(1);
    expect(G.__off.clientSwapTransaction).toHaveBeenCalledWith(expect.anything(), expect.any(Function), {
      scope: 'testnet|queued-endpoint',
      nativeAssetId: 'mtst1qfee',
      feeFaucetId: null,
      baseFee: 7n
    });
    const receivedTx = G.__off.clientSwapTransaction.mock.calls[0][0];
    // Offered amount AND requested amount both re-widened to BigInt.
    expect(receivedTx.amount).toBe(500n);
    expect(typeof receivedTx.extraInputs.requestedAmount).toBe('bigint');
    expect(receivedTx.extraInputs.requestedAmount).toBe(250n);
    expect(receivedTx.extraInputs.requestedFaucetId).toBe('mtst1qrequested');
    expect(receivedTx.extraInputs.balanceScope).toBe('testnet|queued-endpoint');
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(Array.from(Buffer.from(resp.resultB64, 'base64'))).toEqual([44, 55, 66, 77]);
  });

  it('rejects swap submission when the protocol fee asset changed since the queued balance check', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    G.__off.readSwapFeeContext.mockResolvedValue({
      scope: 'testnet|queued-endpoint',
      nativeAssetId: 'mtst1qchanged-fee',
      feeFaucetId: null,
      baseFee: 7n
    });
    const dto = {
      accountId: 'mtst1qacc',
      faucetId: 'mtst1qoffered',
      amount: '500',
      delegateTransaction: false,
      extraInputs: {
        requestedFaucetId: 'mtst1qrequested',
        requestedAmount: '250',
        balanceScope: 'testnet|queued-endpoint'
      },
      swapFeeContext: {
        scope: 'testnet|queued-endpoint',
        nativeAssetId: 'mtst1qfee',
        feeFaucetId: null,
        baseFee: '7'
      }
    };

    capturedListener!(callReq({ method: 'swapTransaction', argsB64: [encodeArg(dto)] }), {}, sendResponse);
    await flush();

    expect(G.__off.assertSwapFeeContextMatches).toHaveBeenCalledWith(
      { scope: 'testnet|queued-endpoint', nativeAssetId: 'mtst1qfee', feeFaucetId: null, baseFee: 7n },
      { scope: 'testnet|queued-endpoint', nativeAssetId: 'mtst1qchanged-fee', feeFaucetId: null, baseFee: 7n },
      'testnet|queued-endpoint'
    );
    expect(G.__off.clientSwapTransaction).not.toHaveBeenCalled();
    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, error: 'swapBalanceUnavailable' });
  });

  it('rejects swap submission when offscreen fee discovery is older than the queued fee', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    G.__off.readSwapFeeContext.mockResolvedValue({
      scope: 'testnet|queued-endpoint',
      nativeAssetId: 'mtst1qfee',
      feeFaucetId: null,
      baseFee: 5n
    });
    const dto = {
      accountId: 'mtst1qacc',
      faucetId: 'mtst1qoffered',
      amount: '500',
      delegateTransaction: false,
      extraInputs: {
        requestedFaucetId: 'mtst1qrequested',
        requestedAmount: '250',
        balanceScope: 'testnet|queued-endpoint'
      },
      swapFeeContext: {
        scope: 'testnet|queued-endpoint',
        nativeAssetId: 'mtst1qfee',
        feeFaucetId: null,
        baseFee: '7'
      }
    };

    capturedListener!(callReq({ method: 'swapTransaction', argsB64: [encodeArg(dto)] }), {}, sendResponse);
    await flush();

    expect(G.__off.clientSwapTransaction).not.toHaveBeenCalled();
    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, error: 'swapBalanceUnavailable' });
  });

  it.each(['sendTransaction', 'swapTransaction', 'consumeNoteId', 'newTransaction'])(
    '%s: a result that cannot serialize after the submit replies untagged (#1081)',
    async method => {
      await loadModule();
      const unserializable = {
        serialize: () => {
          throw new Error('serialize failed');
        }
      };
      G.__off.clientSendTransaction = jest.fn(async () => unserializable);
      G.__off.clientSwapTransaction = jest.fn(async () => unserializable);
      G.__off.clientConsumeNoteId = jest.fn(async () => unserializable);
      G.__off.clientNewTransaction = jest.fn(async () => unserializable);
      const sendResponse = jest.fn();
      const args: Record<string, unknown[]> = {
        sendTransaction: [
          {
            accountId: 'a',
            secondaryAccountId: 'b',
            faucetId: 'f',
            noteType: 'public',
            amount: '1',
            extraInputs: {}
          }
        ],
        swapTransaction: [
          {
            accountId: 'a',
            faucetId: 'f',
            amount: '1',
            extraInputs: { requestedFaucetId: 'g', requestedAmount: '2' },
            swapFeeContext: {
              scope: 'testnet|queued-endpoint',
              nativeAssetId: 'mtst1qfee',
              feeFaucetId: null,
              baseFee: '7'
            }
          }
        ],
        consumeNoteId: [{ accountId: 'a', noteId: 'n', noteIds: ['n'] }],
        newTransaction: ['a', new Uint8Array([1]), false]
      };
      capturedListener!(callReq({ method, argsB64: args[method]!.map(encodeArg) }), {}, sendResponse);
      await flush();
      expect(sendResponse.mock.calls[0][0].ok).toBe(false);
      expect(sendResponse.mock.calls[0][0].errorBeforeSubmit).toBeUndefined();
      // Only a trap there crosses as landed; an ordinary failure keeps its own shape.
      expect(sendResponse.mock.calls[0][0].errorCode).toBeUndefined();
    }
  );

  it.each(['sendTransaction', 'swapTransaction'])(
    '%s: an amount that cannot decode replies tagged, before the leaf runs (#1081)',
    async method => {
      await loadModule();
      const sendResponse = jest.fn();
      const dtos: Record<string, object> = {
        sendTransaction: {
          accountId: 'a',
          secondaryAccountId: 'b',
          faucetId: 'f',
          noteType: 'public',
          amount: 'not-a-number',
          extraInputs: {}
        },
        swapTransaction: {
          accountId: 'a',
          faucetId: 'f',
          amount: '1',
          extraInputs: { requestedFaucetId: 'g', requestedAmount: 'not-a-number' },
          swapFeeContext: {
            scope: 'testnet|queued-endpoint',
            nativeAssetId: 'mtst1qfee',
            feeFaucetId: null,
            baseFee: '7'
          }
        }
      };
      capturedListener!(callReq({ method, argsB64: [encodeArg(dtos[method])] }), {}, sendResponse);
      await flush();
      expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorBeforeSubmit: true });
      const leaves: Record<string, jest.Mock> = {
        sendTransaction: G.__off.clientSendTransaction,
        swapTransaction: G.__off.clientSwapTransaction
      };
      expect(leaves[method]).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['refused', { ok: false, error: 'operation no longer owns this source' }],
    ['missing', undefined]
  ])('owned newTransaction never submits when the existing SW gate response is %s', async (_label, answer) => {
    await loadModule();
    const submit = jest.fn();
    G.__off.clientNewTransaction.mockImplementation(
      async (
        _account: string,
        _bytes: Uint8Array,
        _delegated: boolean,
        onStage: (stage: string, detail?: { evidence: { refBlock: number } }) => void | Promise<void>
      ) => {
        await onStage('submitting', { evidence: { refBlock: 4 } });
        submit();
        return { serialize: () => new Uint8Array([88, 99]) };
      }
    );
    G.chrome.runtime.sendMessage = jest.fn(async (message: { type?: string }) =>
      message.type === OFFSCREEN_SUBMIT_GATE ? answer : undefined
    );
    const reply = new Promise<unknown>(resolve => {
      capturedListener!(
        callReq({
          method: 'newTransaction',
          argsB64: [encodeArg('acct'), encodeArg(new Uint8Array([1])), encodeArg(false), encodeArg(true)]
        }),
        {},
        resolve
      );
    });
    expect(await reply).toMatchObject({ ok: false });
    expect(submit).not.toHaveBeenCalled();
    expect(G.chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: OFFSCREEN_SUBMIT_GATE,
        op_id: 'op-abc',
        evidence: { refBlock: 4 }
      })
    );
  });

  const sepoliaCases = ['allowed', 'revoked', 'expired'] as const;
  const mockSepoliaGate = (events: string[], outcome: (typeof sepoliaCases)[number], expireOn: 'enter' | 'recheck') => {
    const deadline = Date.now() + 1000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(deadline - 1);
    G.chrome.runtime.sendMessage = jest.fn(async (m: { type?: string; action?: string; stage?: string }) => {
      if (m.type === 'OFFSCREEN_STAGE_EVENT' && m.stage) events.push(m.stage);
      if (m.type !== OFFSCREEN_SUBMIT_GATE) return undefined;
      const action = m.action ?? 'enter';
      events.push(action);
      if (outcome === 'expired' && action === expireOn) clock.mockReturnValue(deadline);
      return { ok: action !== 'recheck' || outcome !== 'revoked' };
    });
    return { deadline, clock };
  };

  it.each(sepoliaCases)('checks the Sepolia session and deadline on the single-key leaf (%s)', async outcome => {
    await loadModule();
    const events: string[] = [];
    G.__off.clientNewTransaction.mockImplementation(
      async (
        _acct: string,
        _bytes: Uint8Array,
        _delegate: boolean,
        onStage: (stage: string) => Promise<void>,
        beforeSubmit: (() => void) & { recheck?: () => Promise<void> }
      ) => {
        await onStage('submitting');
        events.push('acquired');
        await beforeSubmit.recheck?.();
        beforeSubmit();
        events.push('submit');
        return { serialize: () => new Uint8Array([88, 99]) };
      }
    );
    // A positive recheck can return at the deadline. The final synchronous check must still veto.
    const { deadline, clock } = mockSepoliaGate(events, outcome, 'recheck');
    try {
      const argsB64 = ['acct', new Uint8Array([1]), false, true, deadline].map(encodeArg);
      const reply = await new Promise<unknown>(resolve =>
        capturedListener!(callReq({ method: 'newTransaction', argsB64 }), {}, resolve)
      );
      const allowed = outcome === 'allowed';
      expect(G.__off.clientNewTransaction).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['enter', 'acquired', 'recheck', ...(allowed ? ['submit'] : [])]);
      expect(reply).toMatchObject({ ok: allowed });
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['enter', 'recheck'] as const)(
    'forwards errorBeforeSubmit from submit-gate refusals on newTransaction (%s)',
    async action => {
      await loadModule();
      G.__off.clientNewTransaction.mockImplementation(
        async (
          _acct: string,
          _bytes: Uint8Array,
          _delegate: boolean,
          onStage: (stage: string) => Promise<void>,
          beforeSubmit: (() => void) & { recheck?: () => Promise<void> }
        ) => {
          await onStage('submitting');
          await beforeSubmit.recheck?.();
          beforeSubmit();
          return { serialize: () => new Uint8Array([88, 99]) };
        }
      );
      G.chrome.runtime.sendMessage = jest.fn(async (m: { type?: string; action?: string }) => {
        if (m.type !== OFFSCREEN_SUBMIT_GATE) return undefined;
        const currentAction = m.action ?? 'enter';
        return currentAction === action ? { ok: false, error: 'veto', errorBeforeSubmit: true } : { ok: true };
      });
      const argsB64 = ['acct', new Uint8Array([1]), false, true, Date.now() + 1000].map(encodeArg);
      const reply = await new Promise<unknown>(resolve =>
        capturedListener!(callReq({ method: 'newTransaction', argsB64 }), {}, resolve)
      );
      expect(reply).toMatchObject({ ok: false, errorBeforeSubmit: true });
    }
  );

  it('owned newTransaction waits for the authoritative gate before its one source submission', async () => {
    await loadModule();
    let open: (answer: unknown) => void = () => undefined;
    const gate = new Promise(resolve => {
      open = resolve;
    });
    const submit = jest.fn();
    G.chrome.runtime.sendMessage = jest.fn(async (message: { type?: string }) =>
      message.type === OFFSCREEN_SUBMIT_GATE ? gate : undefined
    );
    G.__off.clientNewTransaction.mockImplementation(
      async (
        _account: string,
        _bytes: Uint8Array,
        _delegated: boolean,
        onStage: (stage: string, detail?: { evidence: { refBlock: number } }) => void | Promise<void>
      ) => {
        await onStage('submitting', { evidence: { refBlock: 4 } });
        submit();
        return { serialize: () => new Uint8Array([88, 99]) };
      }
    );
    const reply = new Promise<unknown>(resolve => {
      capturedListener!(
        callReq({
          method: 'newTransaction',
          argsB64: [encodeArg('acct'), encodeArg(new Uint8Array([1])), encodeArg(false), encodeArg(true)]
        }),
        {},
        resolve
      );
    });
    try {
      await flush();
      expect(submit).not.toHaveBeenCalled();
    } finally {
      open({ ok: true });
    }
    expect(await reply).toMatchObject({ ok: true });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('dispatches newTransaction (execute) with positional args — requestBytes as raw bytes — and serializes the result (slice 5b)', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const requestBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const ret = capturedListener!(
      callReq({
        method: 'newTransaction',
        argsB64: [encodeArg('mtst1qacc'), encodeArg(requestBytes), encodeArg(true)]
      }),
      {},
      sendResponse
    );
    expect(ret).toBe(true);
    await flush();

    expect(G.__off.clientNewTransaction).toHaveBeenCalledTimes(1);
    const [accountId, bytes, delegate] = G.__off.clientNewTransaction.mock.calls[0];
    expect(accountId).toBe('mtst1qacc');
    // requestBytes crossed as RAW bytes (Uint8Array), intact.
    expect(bytes instanceof Uint8Array).toBe(true);
    expect(Array.from(bytes)).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect(delegate).toBe(true);
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(Array.from(Buffer.from(resp.resultB64, 'base64'))).toEqual([88, 99]);
  });

  it('newTransaction maps a JSON-null delegate arg back to undefined for the SDK (slice 5b)', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const requestBytes = new Uint8Array([1, 2]);
    // encodeArg(undefined) → 's:null'; decodeArg → null; dispatch does `?? undefined`.
    capturedListener!(
      callReq({
        method: 'newTransaction',
        argsB64: [encodeArg('mtst1qacc'), encodeArg(requestBytes), encodeArg(undefined)]
      }),
      {},
      sendResponse
    );
    await flush();

    const [, , delegate] = G.__off.clientNewTransaction.mock.calls[0];
    expect(delegate).toBeUndefined();
    expect(sendResponse.mock.calls[0][0].ok).toBe(true);
  });

  it('consumeNoteId signs mid-execute via the reverse-IPC stub, tagged with the ambient op_id (slice 5)', async () => {
    await loadModule();
    // Make the mock client's consumeNoteId invoke the reverse-IPC sign stub with
    // sample (pubkey, signingInputs) bytes, exactly as the SDK does mid-execute.
    let signatureSeen: Uint8Array | null = null;
    G.__off.clientConsumeNoteId = jest.fn(async () => {
      const signCb = G.__off.createOptions[0].signCallback;
      signatureSeen = await signCb(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6]));
      return { serialize: () => new Uint8Array([77, 88, 99]) };
    });
    // Intercept the OFFSCREEN_SIGN_REQUEST the stub posts and answer with a signature.
    let signReq: any = null;
    G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
      if (m?.type === OFFSCREEN_SIGN_REQUEST) {
        signReq = m;
        return { ok: true, sign_id: m.sign_id, signatureB64: Buffer.from([9, 9, 9]).toString('base64') };
      }
      return undefined; // OFFSCREEN_READY etc.
    });

    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-sign',
        method: 'consumeNoteId',
        argsB64: [encodeArg({ accountId: 'a', noteId: 'n', noteIds: ['n'] })]
      }),
      {},
      sendResponse
    );
    await flush();

    // The stub reversed the sign to the SW, tagged with the write op's ambient id.
    expect(signReq).not.toBeNull();
    expect(signReq.target).toBe('sw');
    expect(signReq.type).toBe(OFFSCREEN_SIGN_REQUEST);
    expect(signReq.op_id).toBe('op-sign');
    expect(typeof signReq.sign_id).toBe('string');
    // Only raw bytes crossed — the exact (pubkey, signingInputs) the SDK handed the stub.
    expect(Array.from(Buffer.from(signReq.publicKeyB64, 'base64'))).toEqual([1, 2, 3]);
    expect(Array.from(Buffer.from(signReq.signingInputsB64, 'base64'))).toEqual([4, 5, 6]);
    // The SW's signature bytes flowed back into the SDK sign call.
    expect(signatureSeen).not.toBeNull();
    expect(Array.from(signatureSeen!)).toEqual([9, 9, 9]);
    // And the consume completed, shipping the serialized result.
    expect(sendResponse.mock.calls[0][0].ok).toBe(true);
  });

  it('consumeNoteId sign stub throws when the SW responds ok:false (execute fails)', async () => {
    await loadModule();
    G.__off.clientConsumeNoteId = jest.fn(async () => {
      const signCb = G.__off.createOptions[0].signCallback;
      // The stub must throw so the SDK execute fails; surface that as the op error.
      await signCb(new Uint8Array([1]), new Uint8Array([2]));
      return { serialize: () => new Uint8Array([0]) };
    });
    G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
      if (m?.type === OFFSCREEN_SIGN_REQUEST) {
        return { ok: false, sign_id: m.sign_id, error: 'vault locked', reason: 'locked' };
      }
      return undefined;
    });

    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'consumeNoteId',
        argsB64: [encodeArg({ accountId: 'a', noteId: 'n', noteIds: ['n'] })]
      }),
      {},
      sendResponse
    );
    await flush();

    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(false);
    expect(resp.error).toContain('offscreen sign failed');
  });

  it('the reverse-IPC sign stub throws when invoked with no OFFSCREEN_CALL in flight (no ambient op_id)', async () => {
    await loadModule();
    // Run (and finish) a dispatch so the client is created + createOptions captured;
    // after it completes, the ambient op_id is cleared back to null.
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method: 'getAccount', argsB64: [encodeArg('a')] }), {}, sendResponse);
    await flush();

    const signCb = G.__off.createOptions[0].signCallback;
    await expect(signCb(new Uint8Array([1]), new Uint8Array([2]))).rejects.toThrow('no ambient op_id');
  });

  it('S1: a failed client-create is not cached — the next call retries within the same doc', async () => {
    await loadModule();
    G.__off.getMidenClient = jest
      .fn()
      .mockRejectedValueOnce(new Error('genesis fetch failed'))
      .mockResolvedValueOnce({ getAccount: (...a: any[]) => G.__off.clientGetAccount(...a) });

    const r1 = jest.fn();
    capturedListener!(callReq({ method: 'getAccount', argsB64: [encodeArg('a')] }), {}, r1);
    await flush();
    expect(r1.mock.calls[0][0].ok).toBe(false);
    expect(r1.mock.calls[0][0].error).toContain('genesis fetch failed');

    const r2 = jest.fn();
    capturedListener!(callReq({ method: 'getAccount', argsB64: [encodeArg('a')] }), {}, r2);
    await flush();
    expect(r2.mock.calls[0][0].ok).toBe(true);
    // The rejected create was not cached → getMidenClient ran again (retry).
    expect(G.__off.getMidenClient).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'the client build',
      () => {
        G.__off.getMidenClient = jest.fn(async () => {
          throw new Error('genesis fetch failed');
        });
      },
      [encodeArg('a'), encodeArg(new Uint8Array([1])), encodeArg(false)],
      'genesis fetch failed'
    ],
    [
      'init',
      () => {
        G.__off.getWasmOrThrow = jest.fn(async () => {
          throw new Error('wasm load failed');
        });
      },
      [encodeArg('a'), encodeArg(new Uint8Array([1])), encodeArg(false)],
      'wasm load failed'
    ],
    ['the argument decode', () => {}, ['x:not-an-encoded-argument'], 'unrecognized argument tag']
  ])('a failure in %s, before any leaf runs, replies tagged (#1081)', async (_step, arrange, argsB64, reason) => {
    arrange();
    await loadModule();
    const sendResponse = jest.fn();
    capturedListener!(callReq({ method: 'newTransaction', argsB64 }), {}, sendResponse);
    await flush();
    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorBeforeSubmit: true });
    expect(sendResponse.mock.calls[0][0].error).toContain(reason);
    expect(G.__off.clientNewTransaction).not.toHaveBeenCalled();
  });

  // ─── Slice 6a: guardianPipeline (the guardian write LEAF pipeline) ──────────
  it('guardianPipeline refuses before execute when the exact signed authority is missing or expired', async () => {
    mockAssertGuardianAuthorization.mockRejectedValue(new Error('Guardian signed authority expired'));
    await loadModule();
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'guardian-actual-byte-gate',
        method: 'guardianPipeline',
        argsB64: [
          encodeArg('mtst1qguardian'),
          encodeArg(new Uint8Array([1, 2, 3, 4])),
          encodeArg(false),
          encodeArg(null),
          encodeArg(undefined),
          encodeArg(false),
          encodeArg('send')
        ]
      }),
      {},
      sendResponse
    );
    await flush();
    expect(sendResponse.mock.calls[0]?.[0]).toMatchObject({
      ok: false,
      errorBeforeSubmit: true,
      error: expect.stringContaining('Guardian signed authority expired')
    });
    expect(G.__off.guardianExecuteRequest).not.toHaveBeenCalled();
    expect(mockProveTransport.prove).not.toHaveBeenCalled();
    expect(G.__off.guardianSubmitted).not.toBe(true);
  });

  it('guardianPipeline sends only closed observations from the exact executed request on rejection', async () => {
    await loadModule();
    const original = new Error('ERR_FEE_CONVERSION_INFO_COMMITMENT_MISMATCH private 0xabcdef');
    G.__off.guardianExecuteRequest.mockRejectedValueOnce(original);
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'execution-diagnostic-op',
        method: 'guardianPipeline',
        argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1, 2, 3, 4])), encodeArg(false)]
      }),
      {},
      sendResponse
    );
    await flush();
    expect(sendResponse).toHaveBeenCalledTimes(1);
    expect(sendResponse.mock.calls[0]?.[0]).toMatchObject({
      ok: false,
      op_id: 'execution-diagnostic-op',
      errorTransactionExecution: {
        executionRoute: 'guardian_signed_request',
        authObservation: 'observed',
        authArgPresence: 'absent',
        authLayout: 'absent',
        commitmentMatch: 'unavailable',
        accountAuthCode: 'unavailable'
      }
    });
    expect(G.__off.deserializeTxRequest).toHaveBeenCalledTimes(1);
    expect(G.__off.guardianExecuteRequest.mock.calls[0]?.[1]).toBe(G.__off.deserializeTxRequest.mock.results[0]?.value);
    expect(G.__off.guardianSubmitted).toBe(false);
  });

  it('guardianPipeline: deserializes the co-signed request, proves in the prove worker, submits the proof and applies', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    const trBytes = new Uint8Array([1, 2, 3, 4]);
    capturedListener!(
      callReq({
        op_id: 'op-g',
        method: 'guardianPipeline',
        argsB64: [encodeArg('mtst1qguardian'), encodeArg(trBytes), encodeArg(false)]
      }),
      {},
      sendResponse
    );
    await flush();

    // The fully-signed, guardian-co-signed request crossed as bytes and was
    // deserialized back into a TransactionRequest in-realm (§4.0).
    expect(G.__off.deserializeTxRequest).toHaveBeenCalledTimes(1);
    expect(Array.from(G.__off.deserializeTxRequest.mock.calls[0][0])).toEqual([1, 2, 3, 4]);
    // executeRequest got the accountId + the deserialized request (NOT a bundled
    // MidenClientInterface write method — the request is pre-built).
    expect(G.__off.guardianExecuteRequest).toHaveBeenCalledTimes(1);
    const [acct, tr] = G.__off.guardianExecuteRequest.mock.calls[0];
    expect(acct).toBe('mtst1qguardian');
    expect(tr).toEqual(expect.objectContaining({ __trFromBytes: [1, 2, 3, 4] }));
    // Non-delegated: prewarmed at entry, proved once in the worker from the exact
    // serialized result, and never proved on this document's thread (#945).
    expect(mockProveTransport.prewarm).toHaveBeenCalledTimes(1);
    expect(mockProveTransport.prove).toHaveBeenCalledTimes(1);
    expect(mockProveTransport.prove.mock.calls[0]?.[0]).toEqual({ txResult: new Uint8Array([55, 66, 77]) });
    expect(G.__off.guardianProveCalls).toEqual([]);
    expect(G.__off.newLocalProver).not.toHaveBeenCalled();
    const executed = await G.__off.guardianExecuteRequest.mock.results[0].value;
    expect(G.__off.guardianSubmitProven).toHaveBeenCalledWith({ __proofFromBytes: [1, 2, 3] }, executed.result);
    // submit + apply both ran in-realm.
    expect(G.__off.guardianSubmitted).toBe(true);
    expect(G.__off.guardianApplied).toBe(true);
    // Only the serialized TransactionResult (executedTx.result) crossed back.
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(resp.op_id).toBe('op-g');
    expect(Array.from(Buffer.from(resp.resultB64, 'base64'))).toEqual([55, 66, 77]);
  });

  it('guardianPipeline: refuses an expired 1Click quote after proving and before submit', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-g-expired',
        method: 'guardianPipeline',
        argsB64: [
          encodeArg('mtst1qguardian'),
          encodeArg(new Uint8Array([1, 2, 3, 4])),
          encodeArg(false),
          encodeArg(null),
          encodeArg('2000-01-01T00:00:00.000Z'),
          encodeArg(true)
        ]
      }),
      {},
      sendResponse
    );
    await flush();

    expect(mockProveTransport.prove).toHaveBeenCalledTimes(1);
    expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
    expect(G.__off.guardianSubmitted).not.toBe(true);
    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorBeforeSubmit: true });
    expect(sendResponse.mock.calls[0][0].error).toContain('expired');
  });

  it('guardianPipeline: stops before proving when the hold is evicted during executeRequest (#777)', async () => {
    // `executeRequest` is a network round trip on the NORMAL ceiling — the pause
    // brackets in this pipeline cover proving, not this — so a node that accepts and
    // never answers is evicted here. An eviction abandons the callback rather than
    // stopping it, so what resumes would prove and submit with no mutex held,
    // alongside the successor that legitimately holds it. Both checks sit at points
    // that are provably pre-submit, so refusing cannot orphan a broadcast tx.
    await loadModule();
    const miden: any = await import('lib/miden/sdk/miden-client');
    let releaseExecute!: () => void;
    const parkedExecute = new Promise<void>(resolve => {
      releaseExecute = resolve;
    });
    const realExecute = G.__off.guardianExecuteRequest;
    G.__off.guardianExecuteRequest = jest.fn(async (...args: unknown[]) => {
      await parkedExecute;
      return realExecute(...args);
    });

    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-g-evicted',
        method: 'guardianPipeline',
        argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
      }),
      {},
      sendResponse
    );
    await flush();

    miden.__evictHolder();
    releaseExecute();
    await flush();

    // Nothing proved, nothing submitted, nothing applied.
    expect(G.__off.newLocalProver).not.toHaveBeenCalled();
    expect(mockProveTransport.prove).not.toHaveBeenCalled();
    expect(G.__off.guardianSubmitted).toBe(false);
    expect(G.__off.guardianApplied).toBe(false);
    expect(sendResponse.mock.calls[0][0].ok).toBe(false);
  });

  it('guardianPipeline: stops before proving and submitting when ignoresInvalidInputNotes drops every input note', async () => {
    await loadModule();
    const freeNotes = jest.fn();
    const freeExecuted = jest.fn();
    G.__off.deserializeTxRequest.mockReturnValueOnce({
      __trFromBytes: [9, 8, 7],
      authArg: () => undefined,
      ignoresInvalidInputNotes: () => true,
      expectedOutputOwnNotes: () => []
    });
    const realExecute = G.__off.guardianExecuteRequest;
    G.__off.guardianExecuteRequest = jest.fn(async (...args: unknown[]) => {
      const executed = await realExecute(...args);
      return {
        ...executed,
        result: {
          ...executed.result,
          executedTransaction: () => ({
            inputNotes: () => ({ isEmpty: () => true, free: freeNotes }),
            free: freeExecuted
          })
        }
      };
    });

    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-g-empty-ignored-notes',
        method: 'guardianPipeline',
        argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([9, 8, 7])), encodeArg(false)]
      }),
      {},
      sendResponse
    );
    await flush();

    expect(mockProveTransport.prove).not.toHaveBeenCalled();
    expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
    expect(G.__off.guardianSubmitted).not.toBe(true);
    expect(G.__off.guardianApplied).not.toBe(true);
    expect(freeNotes).toHaveBeenCalledTimes(1);
    expect(freeExecuted).toHaveBeenCalledTimes(1);
    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorBeforeSubmit: true });
    expect(sendResponse.mock.calls[0][0].error).toMatch(/No valid input notes remain to consume/);
  });

  it('guardianPipeline: stops before SUBMIT when the hold is evicted during the worker prove (#777, #945)', async () => {
    // The prove is the longest await in the pipeline, and with the worker the
    // watchdog can fire while it runs, so the check after it is the last thing
    // between an abandoned pipeline and an irreversible broadcast.
    await loadModule();
    const miden: any = await import('lib/miden/sdk/miden-client');
    let releaseProve!: () => void;
    mockProveTransport.prove.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseProve = () => resolve({ proven: new Uint8Array([1]), durationMs: 1 });
        })
    );

    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-g-evicted-prove',
        method: 'guardianPipeline',
        argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
      }),
      {},
      sendResponse
    );
    await flush();
    expect(mockProveTransport.prove).toHaveBeenCalledTimes(1);

    miden.__evictHolder();
    releaseProve();
    await flush();

    expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
    expect(G.__off.guardianSubmitted).toBe(false);
    expect(G.__off.guardianApplied).toBe(false);
    expect(sendResponse.mock.calls[0][0].ok).toBe(false);
  });

  it('guardianPipeline: an eviction cancels the worker prove, and the abandoned dispatch fails as poisoned (#945)', async () => {
    // The reply is the waiter's, which the eviction settles first, so only the
    // abandoned dispatch itself can say the cancel reached it as poison.
    await loadModule();
    const miden = jest.requireMock<
      typeof import('lib/miden/sdk/miden-client') & {
        __evictHolder: () => void;
        __lastRunning: () => Promise<unknown> | null;
      }
    >('lib/miden/sdk/miden-client');
    // A worker that answers only through the cancel, as the real client does on an eviction.
    mockProveTransport.prove.mockImplementationOnce(async (_request, options) => {
      const cancel: unknown = options && Reflect.get(options, 'cancel');
      if (cancel instanceof Promise) await cancel;
      throw new Error('no cancel reached the transport');
    });

    capturedListener!(
      callReq({
        op_id: 'op-g-cancelled-prove',
        method: 'guardianPipeline',
        argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
      }),
      {},
      jest.fn()
    );
    await flush();
    expect(mockProveTransport.prove).toHaveBeenCalledTimes(1);
    const dispatch = miden.__lastRunning();

    miden.__evictHolder();
    const abandoned = await dispatch?.catch((caught: unknown) => caught);

    expect(abandoned).toHaveProperty('name', 'WasmClientPoisonedError');
    expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
  });

  it('guardianPipeline (delegated): stops before SUBMIT when the hold is evicted during the delegated prove (#777, #945)', async () => {
    // The delegated leg never touches the prove worker, so the helper's own
    // post-prove check cannot cover it: the pipeline's own
    // `assertWasmHoldCurrent(hold, 'in the guardian pipeline before submit')` is
    // the ONLY guard standing between an eviction during this leg's longest
    // await and an irreversible broadcast.
    await loadModule();
    const miden = jest.requireMock<typeof import('lib/miden/sdk/miden-client') & { __evictHolder: () => void }>(
      'lib/miden/sdk/miden-client'
    );
    let releaseProve!: () => void;
    const parkedProve = new Promise<void>(resolve => {
      releaseProve = resolve;
    });
    // The prove lives inside the executeRequest handle, so it is parked by
    // substituting the handle rather than by a top-level spy.
    G.__off.guardianExecuteRequest = jest.fn(async () => ({
      result: { serialize: () => new Uint8Array([55, 66, 77]) },
      id: { toHex: () => 'guardian-exec-hash' },
      prove: jest.fn(async () => {
        await parkedProve;
        return {
          submit: jest.fn(async () => {
            G.__off.guardianSubmitted = true;
            return { apply: jest.fn(async () => void (G.__off.guardianApplied = true)) };
          })
        };
      })
    }));

    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-g-evicted-prove-delegated',
        method: 'guardianPipeline',
        argsB64: [encodeArg('acc'), encodeArg(new Uint8Array([1])), encodeArg(true)]
      }),
      {},
      sendResponse
    );
    await flush();

    miden.__evictHolder();
    releaseProve();
    await flush();

    expect(G.__off.guardianSubmitted).toBe(false);
    expect(G.__off.guardianApplied).toBe(false);
    expect(sendResponse.mock.calls[0][0].ok).toBe(false);
  });

  it('guardianPipeline: a worker failure fails the write before submit, as ProveWorkerError (#945)', async () => {
    await loadModule();
    const { ProveWorkerError } = await import('lib/miden/sdk/local-prove-transport');
    mockProveTransport.prove.mockRejectedValueOnce(new ProveWorkerError('crashed', 'RuntimeError: unreachable'));

    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'guardianPipeline',
        argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
      }),
      {},
      sendResponse
    );
    await flush();

    expect(G.__off.guardianProveCalls).toEqual([]);
    expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
    expect(sendResponse.mock.calls[0][0]).toMatchObject({
      ok: false,
      errorName: 'ProveWorkerError',
      error: 'Local prove failed in the prove worker (crashed)'
    });
  });

  const boundTipRequest = (blockNumbers = [42]) => ({
    authArg: () => ({ toHex: () => '0xauth' }),
    adviceMap: () => ({ get: () => Array.from({ length: 12 }, (_, i) => ({ asInt: () => (i === 0 ? 42n : 0n) })) }),
    blockNumbers: () => blockNumbers
  });

  const callTipPipeline = () => {
    const response = jest.fn();
    capturedListener!(
      callReq({
        method: 'guardianPipeline',
        argsB64: [encodeArg('acc'), encodeArg(new Uint8Array([9])), encodeArg(false), encodeArg('BwcH')]
      }),
      {},
      response
    );
    return response;
  };

  it('guardianPipeline: syncs the tip and executes without the historical crossed anchor', async () => {
    await loadModule();
    const request = boundTipRequest();
    G.__off.deserializeTxRequest.mockReturnValue(request);
    const response = callTipPipeline();
    await flush();

    expect(response.mock.calls[0][0].ok).toBe(true);
    expect(G.__off.guardianExecuteRequest).toHaveBeenCalledWith('acc', request);
    const syncOrder = G.__off.clientSyncChain.mock.invocationCallOrder[0];
    const heightOrder = G.__off.clientGetSyncHeight.mock.invocationCallOrder[0];
    const executeOrder = G.__off.guardianExecuteRequest.mock.invocationCallOrder[0];
    expect(syncOrder).toBeLessThan(heightOrder);
    expect(heightOrder).toBeLessThan(executeOrder);
  });

  it('guardianPipeline: refuses an undeclared bound block before syncing or executing', async () => {
    await loadModule();
    G.__off.deserializeTxRequest.mockReturnValue(boundTipRequest([]));
    const response = callTipPipeline();
    await flush();

    expect(response.mock.calls[0][0]).toMatchObject({ ok: false, errorName: 'BoundBlockNotDeclaredError' });
    expect(G.__off.clientSyncChain).not.toHaveBeenCalled();
    expect(G.__off.guardianExecuteRequest).not.toHaveBeenCalled();
  });

  it('guardianPipeline: refuses execution when the synced node is below the bound block', async () => {
    await loadModule();
    G.__off.deserializeTxRequest.mockReturnValue(boundTipRequest());
    G.__off.clientGetSyncHeight.mockResolvedValue(41);
    const response = callTipPipeline();
    await flush();

    expect(response.mock.calls[0][0]).toMatchObject({ ok: false, errorName: 'ChainBehindBoundBlockError' });
    expect(G.__off.clientSyncChain).toHaveBeenCalledTimes(1);
    expect(G.__off.guardianExecuteRequest).not.toHaveBeenCalled();
    expect(G.__off.guardianSubmitted).toBe(false);
  });

  it.each([
    { parkedMethod: 'clientSyncChain', expectedHeightReads: 0 },
    { parkedMethod: 'clientGetSyncHeight', expectedHeightReads: 1 }
  ])(
    'guardianPipeline: eviction during $parkedMethod blocks the next WASM call',
    async ({ parkedMethod, expectedHeightReads }) => {
      await loadModule();
      G.__off.deserializeTxRequest.mockReturnValue(boundTipRequest());
      const miden: any = await import('lib/miden/sdk/miden-client');
      let resume!: (value: number) => void;
      G.__off[parkedMethod].mockImplementationOnce(
        () =>
          new Promise<number>(resolve => {
            resume = resolve;
          })
      );
      const response = callTipPipeline();
      await flush();
      expect(G.__off[parkedMethod]).toHaveBeenCalledTimes(1);

      miden.__evictHolder();
      resume(100);
      await flush();

      expect(response.mock.calls[0][0].ok).toBe(false);
      expect(G.__off.clientGetSyncHeight).toHaveBeenCalledTimes(expectedHeightReads);
      expect(G.__off.guardianExecuteRequest).not.toHaveBeenCalled();
      expect(G.__off.guardianSubmitted).toBe(false);
    }
  );

  it('guardianPipeline (delegated): proves with an EXPLICIT remote prover under the bounded wait, never a local prover, then submits/applies', async () => {
    await loadModule();
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'guardianPipeline',
        argsB64: [encodeArg('acc'), encodeArg(new Uint8Array([9])), encodeArg(true)]
      }),
      {},
      sendResponse
    );
    await flush();

    // A delegated prove must NAME its remote prover. `prove({})` — the empty form —
    // selects the SDK's default-prover fallback, which requires an initialized client
    // and so never dispatches from this prover-only realm: the remote prover logs no
    // request and the await never settles, hanging the write until the service
    // worker's deadline kills the document (#718).
    expect(G.__off.remoteProver).toHaveBeenCalledTimes(1);
    expect(G.__off.guardianProveCalls).toEqual([{ prover: { __remote: true } }]);
    // ...and it must be BOUNDED, or nothing can convert a silent prover into the
    // rejection the local fallback needs.
    expect(G.__off.guardianProveBounded).toBe(true);
    expect(G.__off.newLocalProver).not.toHaveBeenCalled();
    // A delegated write neither starts nor uses the prove worker (#945).
    expect(mockProveTransport.prewarm).not.toHaveBeenCalled();
    expect(mockProveTransport.prove).not.toHaveBeenCalled();
    expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
    expect(G.__off.guardianApplied).toBe(true);
    expect(sendResponse.mock.calls[0][0].ok).toBe(true);
  });

  it('guardianPipeline (delegated): falls back to the SDK default prove({}) only when no prover endpoint resolves', async () => {
    await loadModule();
    // `remoteProver()` returns undefined when the effective network has no prover
    // URL. There is nothing to name in that case, so the empty form is correct — it
    // is the only shape that preserves the pre-existing behaviour for a network
    // without a prover, and it must NOT become a local prove.
    G.__off.remoteProver = jest.fn(() => undefined);
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'guardianPipeline',
        argsB64: [encodeArg('acc'), encodeArg(new Uint8Array([9])), encodeArg(true)]
      }),
      {},
      sendResponse
    );
    await flush();

    expect(G.__off.guardianProveCalls).toEqual([{}]);
    expect(G.__off.guardianProveBounded).toBe(true);
    expect(G.__off.newLocalProver).not.toHaveBeenCalled();
    expect(sendResponse.mock.calls[0][0].ok).toBe(true);
  });

  it('guardianPipeline (delegated): a remote prove failure re-proves the same result in the prove worker', async () => {
    await loadModule();
    G.__off.guardianProveShouldFailOnce = true;
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'guardianPipeline',
        argsB64: [encodeArg('acc'), encodeArg(new Uint8Array([9])), encodeArg(true)]
      }),
      {},
      sendResponse
    );
    await flush();

    // First attempt: the explicit remote prover threw. Second: the worker, on the
    // same executed result, submitted through submitProven (#945).
    expect(G.__off.guardianProveCalls).toEqual([{ prover: { __remote: true } }]);
    expect(G.__off.newLocalProver).not.toHaveBeenCalled();
    expect(mockProveTransport.prove).toHaveBeenCalledTimes(1);
    expect(mockProveTransport.prove.mock.calls[0]?.[0]).toEqual({ txResult: new Uint8Array([55, 66, 77]) });
    const executed = await G.__off.guardianExecuteRequest.mock.results[0].value;
    expect(G.__off.guardianSubmitProven).toHaveBeenCalledWith({ __proofFromBytes: [1, 2, 3] }, executed.result);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('delegated guardian prove failed'), expect.any(Error));
    expect(G.__off.guardianApplied).toBe(true);
    expect(sendResponse.mock.calls[0][0].ok).toBe(true);
  });

  it('guardianPipeline (delegated): a trap from the delegated prove fails the write without a local re-prove', async () => {
    await loadModule();
    G.__off.guardianProveShouldFailOnce = true;
    G.__off.guardianProveError = new WebAssembly.RuntimeError('unreachable');
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'guardianPipeline',
        argsB64: [encodeArg('acc'), encodeArg(new Uint8Array([9])), encodeArg(true)]
      }),
      {},
      sendResponse
    );
    await flush();

    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, error: 'unreachable' });
    expect(mockProveTransport.prove).not.toHaveBeenCalled();
    expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('delegated guardian prove failed'),
      expect.anything()
    );
  });

  it('guardianPipeline (delegated): a worker failure on the fallback leg fails the write before submit (#945)', async () => {
    await loadModule();
    G.__off.guardianProveShouldFailOnce = true;
    mockProveTransport.prove.mockRejectedValueOnce(new Error('worker gone'));
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'guardianPipeline',
        argsB64: [encodeArg('acc'), encodeArg(new Uint8Array([9])), encodeArg(true)]
      }),
      {},
      sendResponse
    );
    await flush();

    expect(mockProveTransport.prove).toHaveBeenCalledTimes(1);
    expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
    expect(G.__off.guardianSubmitted).toBe(false);
    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, error: 'worker gone' });
  });

  it('guardianPipeline (delegated): a transport-shaped prove failure reports a prover outage from THIS realm', async () => {
    // The realm bug this closes, which is the third of its kind. The worker's
    // guardian catch gates `markConnectivityIssue('prover')` on the row's stage
    // being `proving`, and only the INLINE leaf ever stamps that. This leaf
    // reports no stages back at all, so on the default build — where every
    // guardian type routes here — the row is still frozen at `sending`, that
    // gate can never fire, and a prover failing only on guardian operations
    // produced no `service_prover` event from anywhere.
    //
    // Asserted through the forward rather than through module state, because the
    // forward is the only part the worker can see.
    await loadModule();
    G.__off.guardianProveShouldFailOnce = true;
    G.__off.guardianProveFailureMessage = 'transport error: connection refused';
    G.chrome.runtime.sendMessage.mockClear();
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'guardianPipeline',
        argsB64: [encodeArg('acc'), encodeArg(new Uint8Array([9])), encodeArg(true)]
      }),
      {},
      sendResponse
    );
    await flush();

    const forwarded = G.chrome.runtime.sendMessage.mock.calls
      .map(([message]: [{ event?: { operation?: string } }]) => message.event?.operation)
      .filter((operation: string | undefined) => operation !== undefined);

    // The outage AND the fallback: the transaction still succeeded on the local
    // prover, so a reader needs both to tell "the prover is down" from "the
    // prover is down and transactions are failing".
    expect(forwarded).toContain('service_prover');
    expect(forwarded).toContain('prove');
    expect(sendResponse.mock.calls[0][0].ok).toBe(true);
  });

  it('guardianPipeline (delegated): a semantic prove failure reports no outage', async () => {
    // The gate has to be the error's shape, not merely that a prove failed.
    // Marking an outage on "invalid transaction request" would attribute a
    // malformed request to the prover being down, and since a mark no-ops while
    // one is already active it would then swallow the next real outage entirely.
    await loadModule();
    G.__off.guardianProveShouldFailOnce = true;
    G.__off.guardianProveFailureMessage = 'invalid transaction request';
    G.chrome.runtime.sendMessage.mockClear();
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'guardianPipeline',
        argsB64: [encodeArg('acc'), encodeArg(new Uint8Array([9])), encodeArg(true)]
      }),
      {},
      sendResponse
    );
    await flush();

    const forwarded = G.chrome.runtime.sendMessage.mock.calls.map(
      ([message]: [{ event?: { operation?: string } }]) => message.event?.operation
    );

    expect(forwarded).not.toContain('service_prover');
    expect(sendResponse.mock.calls[0][0].ok).toBe(true);
  });

  it('guardianPipeline: preserves the SDK errorCode when the pipeline throws apply-after-submit (slice 6a funds-critical)', async () => {
    await loadModule();
    // useWorker:false → a failed pipeline throws the RAW main-thread JsError still
    // carrying `errorCode`; the catch must ship it so the SW re-attaches it and the
    // GUARDIAN classifier marks the tx Completed, never Failed → requeue → double-spend.
    const applyErr: Error & { errorCode?: string } = new Error('local apply failed after submit');
    applyErr.errorCode = 'ApplyTransactionAfterSubmitFailed';
    G.__off.guardianExecuteRequest = jest.fn(async () => {
      throw applyErr;
    });
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'guardianPipeline',
        argsB64: [encodeArg('acc'), encodeArg(new Uint8Array([1])), encodeArg(false)]
      }),
      {},
      sendResponse
    );
    await flush();

    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(false);
    expect(resp.error).toContain('local apply failed after submit');
    expect(resp.errorCode).toBe('ApplyTransactionAfterSubmitFailed');
  });

  // #1233: a failed apply waits in real time before its retry reads the account, so every reply
  // after one comes later than a flush.
  const waitForReply = async (sendResponse: jest.Mock) => {
    for (let i = 0; i < 60 && sendResponse.mock.calls.length === 0; i++) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };

  it('guardianPipeline: an apply failure after submit replies with the apply-after-submit code (#1233)', async () => {
    await loadModule();
    const { isApplyAfterSubmitError } = await import('lib/miden/sdk/sdk-error-code');
    G.__off.guardianSubmitProven = jest.fn(async () => {
      G.__off.guardianSubmitted = true;
      return {
        apply: jest.fn(async () => {
          throw new Error('IndexedDB transaction aborted while applying the transaction update: QuotaExceededError');
        })
      };
    });
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'guardianPipeline',
        argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
      }),
      {},
      sendResponse
    );
    await waitForReply(sendResponse);

    expect(G.__off.guardianSubmitted).toBe(true);
    const resp = sendResponse.mock.calls[0][0];
    expect(resp).toMatchObject({
      ok: false,
      errorCode: 'ApplyTransactionAfterSubmitFailed',
      errorName: 'ApplyAfterSubmitError'
    });
    expect(resp.errorReason).toBeUndefined();
    // The `cause` never crosses the realm. The service worker rebuilds
    // `Offscreen call '<method>' failed: <error>` with the code re-attached
    // (miden-client-proxy finishOp), and each signal alone classifies as landed.
    expect(isApplyAfterSubmitError({ errorCode: resp.errorCode })).toBe(true);
    expect(isApplyAfterSubmitError(new Error(`Offscreen call 'guardianPipeline' failed: ${resp.error}`))).toBe(true);
  });

  it('guardianPipeline: a rejected submit replies without the apply-after-submit code (#1233)', async () => {
    await loadModule();
    G.__off.guardianSubmitProven = jest.fn(async () => {
      throw new Error('node refused the proven transaction');
    });
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'guardianPipeline',
        argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
      }),
      {},
      sendResponse
    );
    await flush();

    const resp = sendResponse.mock.calls[0][0];
    expect(resp).toMatchObject({ ok: false, error: 'node refused the proven transaction' });
    expect(resp.errorCode).toBeUndefined();
    expect(resp.errorName).toBeUndefined();
    expect(resp.errorBeforeSubmit).toBeUndefined();
  });

  it('guardianPipeline: an apply error that cannot be stringified still replies with the apply-after-submit code (#1233)', async () => {
    await loadModule();
    // `String()` throws on a null-prototype object. The apply-failure breadcrumb stringifies the
    // error even with markers off, so an unguarded one would replace the landed verdict.
    G.__off.guardianSubmitProven = jest.fn(async () => ({
      apply: jest.fn(async () => {
        throw Object.create(null);
      })
    }));
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        method: 'guardianPipeline',
        argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
      }),
      {},
      sendResponse
    );
    await waitForReply(sendResponse);

    expect(sendResponse.mock.calls[0][0]).toMatchObject({
      ok: false,
      errorCode: 'ApplyTransactionAfterSubmitFailed',
      errorName: 'ApplyAfterSubmitError'
    });
  });

  // #1233: the apply retry runs in this realm's own hold, off the executed result's initial account
  // commitment.
  const retryableResult = () => ({
    serialize: () => new Uint8Array([55, 66, 77]),
    executedTransaction: () => ({
      id: () => ({ toHex: () => '0xlanded' }),
      accountId: () => 'sdk-guardian',
      initialAccountHeader: () => ({ to_commitment: () => ({ toHex: () => '0xinitial' }) })
    })
  });
  const callGuardianPipeline = (sendResponse: jest.Mock) =>
    capturedListener!(
      callReq({
        method: 'guardianPipeline',
        argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
      }),
      {},
      sendResponse
    );

  it("guardianPipeline: a trap in the apply after submit retires through the dispatch's hold and replies with the apply-after-submit code", async () => {
    await loadModule();
    const miden = jest.requireMock<typeof import('lib/miden/sdk/miden-client')>('lib/miden/sdk/miden-client');
    const trap = new WebAssembly.RuntimeError('unreachable');
    G.__off.retireWasmClientForCaughtTrap = jest.fn();
    const apply = jest.fn(async () => {
      throw trap;
    });
    let submittingHold: unknown;
    G.__off.guardianSubmitProven = jest.fn(async () => {
      submittingHold = miden.getCurrentWasmLockHold();
      return { apply };
    });
    const sendResponse = jest.fn();

    callGuardianPipeline(sendResponse);
    await waitForReply(sendResponse);

    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorCode: 'ApplyTransactionAfterSubmitFailed' });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(submittingHold).toBeTruthy();
    expect(G.__off.retireWasmClientForCaughtTrap).toHaveBeenCalledTimes(1);
    expect(G.__off.retireWasmClientForCaughtTrap.mock.calls[0][0]).toBe(submittingHold);
    expect(G.__off.retireWasmClientForCaughtTrap.mock.calls[0][1]).toBe(trap);
  });

  // The leaf submitted and applied before the serialize, so a trap there is the client failing past submit. It is
  // retired through the dispatch's own hold and replies as landed: an untagged reply fails a row the node holds.
  it.each(['sendTransaction', 'consumeNoteId', 'swapTransaction', 'newTransaction', 'guardianPipeline'])(
    "%s: a trap serializing the applied result retires through the dispatch's hold and replies landed",
    async method => {
      await loadModule();
      const miden = jest.requireMock<typeof import('lib/miden/sdk/miden-client')>('lib/miden/sdk/miden-client');
      const { isApplyAfterSubmitError } = await import('lib/miden/sdk/sdk-error-code');
      const trap = new WebAssembly.RuntimeError('unreachable');
      G.__off.retireWasmClientForCaughtTrap = jest.fn();
      let dispatchHold: unknown;
      const trappingResult = () => {
        dispatchHold = miden.getCurrentWasmLockHold();
        return {
          // The Guardian leaf's worker prove serializes the result before its submit too; only the one after is landed.
          serialize: () => {
            if (method === 'guardianPipeline' && !G.__off.guardianApplied) return new Uint8Array([1]);
            throw trap;
          }
        };
      };
      G.__off.clientSendTransaction = jest.fn(async () => trappingResult());
      G.__off.clientConsumeNoteId = jest.fn(async () => trappingResult());
      G.__off.clientSwapTransaction = jest.fn(async () => trappingResult());
      G.__off.clientNewTransaction = jest.fn(async () => trappingResult());
      const guardianExecute = G.__off.guardianExecuteRequest.getMockImplementation()!;
      G.__off.guardianExecuteRequest = jest.fn(async (accountId: string, request: unknown) => ({
        ...(await guardianExecute(accountId, request)),
        result: trappingResult()
      }));
      const args: Record<string, unknown[]> = {
        sendTransaction: [
          {
            accountId: 'a',
            secondaryAccountId: 'b',
            faucetId: 'f',
            noteType: 'private',
            amount: '1',
            extraInputs: {}
          }
        ],
        consumeNoteId: [{ accountId: 'a', noteId: 'n', noteIds: ['n'] }],
        swapTransaction: [
          {
            accountId: 'a',
            faucetId: 'f',
            amount: '1',
            extraInputs: { requestedFaucetId: 'g', requestedAmount: '2' },
            swapFeeContext: {
              scope: 'testnet|queued-endpoint',
              nativeAssetId: 'mtst1qfee',
              feeFaucetId: null,
              baseFee: '7'
            }
          }
        ],
        newTransaction: ['a', new Uint8Array([1]), false],
        guardianPipeline: ['mtst1qguardian', new Uint8Array([1]), false]
      };
      const sendResponse = jest.fn();

      capturedListener!(callReq({ method, argsB64: args[method]!.map(encodeArg) }), {}, sendResponse);
      await waitForReply(sendResponse);

      const resp = sendResponse.mock.calls[0][0];
      expect(resp).toMatchObject({ ok: false, errorCode: 'ApplyTransactionAfterSubmitFailed' });
      // The apply completed, so the store holds the notes the attempt's stamp recorded: a landed send owes them.
      expect(resp.errorLanded).toEqual({ applied: true });
      expect(resp.errorBeforeSubmit).toBeUndefined();
      expect(isApplyAfterSubmitError({ errorCode: resp.errorCode })).toBe(true);
      // Only the Guardian leaf applies through this harness's own apply; the other leaves' clients are stubs.
      expect(G.__off.guardianApplied).toBe(method === 'guardianPipeline');
      expect(dispatchHold).toBeTruthy();
      expect(G.__off.retireWasmClientForCaughtTrap).toHaveBeenCalledTimes(1);
      expect(G.__off.retireWasmClientForCaughtTrap).toHaveBeenCalledWith(dispatchHold, trap);
    }
  );

  it('swapTransaction: a retire that throws after a trap serializing the applied result still replies landed', async () => {
    await loadModule();
    const trap = new WebAssembly.RuntimeError('unreachable');
    G.__off.retireWasmClientForCaughtTrap = jest.fn(() => {
      throw new Error('retire failed');
    });
    G.__off.clientSwapTransaction = jest.fn(async () => ({
      serialize: () => {
        throw trap;
      }
    }));
    const errSpy = jest.spyOn(console, 'error').mockImplementation();
    const sendResponse = jest.fn();
    const dto = {
      accountId: 'a',
      faucetId: 'f',
      amount: '1',
      extraInputs: { requestedFaucetId: 'g', requestedAmount: '2' },
      swapFeeContext: { scope: 'testnet|queued-endpoint', nativeAssetId: 'mtst1qfee', feeFaucetId: null, baseFee: '7' }
    };

    try {
      capturedListener!(callReq({ method: 'swapTransaction', argsB64: [encodeArg(dto)] }), {}, sendResponse);
      await waitForReply(sendResponse);
    } finally {
      errSpy.mockRestore();
    }

    expect(G.__off.retireWasmClientForCaughtTrap).toHaveBeenCalledTimes(1);
    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorCode: 'ApplyTransactionAfterSubmitFailed' });
  });

  it('guardianPipeline: a failure before the submit call replies tagged (#1081)', async () => {
    await loadModule();
    G.__off.guardianExecuteRequest = jest.fn(async () => {
      throw new Error('transaction execution failed: transaction is unauthorized');
    });
    const sendResponse = jest.fn();
    callGuardianPipeline(sendResponse);
    await waitForReply(sendResponse);
    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorBeforeSubmit: true });
  });

  it('guardianPipeline: the submit gate carries the evidence read before submit (#1081, #1644)', async () => {
    await loadModule();
    const posted: any[] = [];
    G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
      posted.push(m);
      return m?.type === OFFSCREEN_SUBMIT_GATE ? { ok: true } : undefined;
    });
    G.__off.guardianExecuteRequest = jest.fn(async () => ({
      result: retryableResult(),
      id: { toHex: () => '0xlanded' },
      prove: jest.fn()
    }));
    G.__off.guardianSubmitProven = jest.fn(async () => ({ apply: jest.fn(async () => {}) }));
    const sendResponse = jest.fn();
    callGuardianPipeline(sendResponse);
    await waitForReply(sendResponse);
    const gate = posted.find(m => m?.type === OFFSCREEN_SUBMIT_GATE);
    expect(gate.evidence).toMatchObject({ transactionId: '0xlanded', initialCommitment: '0xinitial' });
  });

  // #1644: the gate is the only way to the submit call, so an attempt the service worker never let through cannot
  // have reached the node, and the reply says so.
  it.each([
    ['refuses it', { ok: false, error: 'op is not awaiting a submit' }],
    ['never answers', undefined]
  ])(
    'guardianPipeline: a submit gate the service worker %s fails the write before its submit (#1644)',
    async (_label, answer) => {
      await loadModule();
      G.chrome.runtime.sendMessage = jest.fn(async (m: any) =>
        m?.type === OFFSCREEN_SUBMIT_GATE ? answer : undefined
      );
      G.__off.guardianExecuteRequest = jest.fn(async () => ({
        result: retryableResult(),
        id: { toHex: () => '0xlanded' },
        prove: jest.fn()
      }));
      G.__off.guardianSubmitProven = jest.fn(async () => ({ apply: jest.fn(async () => {}) }));
      const sendResponse = jest.fn();
      callGuardianPipeline(sendResponse);
      await waitForReply(sendResponse);
      expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
      expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorBeforeSubmit: true });
    }
  );

  describe('guardianPipeline: a proof past its submit window (#2060)', () => {
    const FEE_POLICY_WINDOW_BLOCKS = 20;
    const proofOnBlock = (refBlock: number) => ({
      refBlockNumber: () => refBlock,
      expirationBlockNumber: () => refBlock + FEE_POLICY_WINDOW_BLOCKS
    });

    /** Every worker prove comes back on the next of `refBlocks`, the last repeating; `events` lists what crossed. */
    const arrange = async (refBlocks: number[], tip: number) => {
      await loadModule();
      const events: string[] = [];
      const gates: any[] = [];
      G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
        if (m?.type === 'OFFSCREEN_STAGE_EVENT') events.push(m.stage);
        if (m?.type === OFFSCREEN_SUBMIT_GATE) {
          gates.push(m);
          events.push('gate');
          return { ok: true };
        }
        return undefined;
      });
      const proofs = refBlocks.map(proofOnBlock);
      let proved = 0;
      mockProveTransport.prove.mockImplementation(async () => {
        proved += 1;
        return { proven: new Uint8Array([1]), durationMs: 1 };
      });
      G.__off.deserializeProof = jest.fn(() => proofs[Math.min(proved, proofs.length) - 1]);
      G.__off.readChainTip = jest.fn(async () => tip);
      G.__off.guardianExecuteRequest = jest.fn(async () => {
        events.push('execute');
        return { result: retryableResult(), id: { toHex: () => '0xlanded' } };
      });
      G.__off.guardianSubmitProven = jest.fn(async () => {
        events.push('submit');
        return { apply: jest.fn(async () => {}) };
      });
      return { events, gates, proofs };
    };

    afterEach(() => {
      mockProveTransport.prove.mockImplementation(async () => ({ proven: new Uint8Array([1, 2, 3]), durationMs: 42 }));
    });

    it('re-executes a stale proof at a later tip and sends only the fresh one', async () => {
      const { events, gates, proofs } = await arrange([1_000, 1_018], 1_018);
      const sendResponse = jest.fn();
      callGuardianPipeline(sendResponse);
      await waitForReply(sendResponse);

      expect(sendResponse.mock.calls[0][0].ok).toBe(true);
      expect(G.__off.clientSyncChain).toHaveBeenCalledTimes(2);
      expect(mockProveTransport.prove).toHaveBeenCalledTimes(2);
      // A re-execution posts no stage: the row stays on 'proving', as on the inline leaf.
      expect(events).toEqual(['executing', 'execute', 'proving', 'execute', 'gate', 'submit']);
      expect(gates).toHaveLength(1);
      expect(gates[0].evidence).toMatchObject({ refBlock: 1_018, expirationBlock: 1_038 });
      expect(G.__off.guardianSubmitProven).toHaveBeenCalledTimes(1);
      expect(G.__off.guardianSubmitProven.mock.calls[0][0]).toBe(proofs[1]);
    });

    it('re-executes a delegated swap past its window on the same approval and submits the fresh proof once', async () => {
      const { events, gates, proofs } = await arrange([1_000, 1_018], 1_018);
      const executeRequest = G.__off.guardianExecuteRequest;
      const submits: jest.Mock[] = [];
      G.__off.guardianExecuteRequest = jest.fn(async (...args: unknown[]) => {
        const proof = proofs[submits.length];
        const submit = jest.fn(async () => {
          events.push('submit');
          return { apply: jest.fn(async () => {}) };
        });
        submits.push(submit);
        return { ...(await executeRequest(...args)), prove: jest.fn(async () => ({ proof, submit })) };
      });
      const sendResponse = jest.fn();
      // The leaf takes a swap's co-signed request like any other, so what makes this one a delegated swap is its call.
      capturedListener!(
        callReq({
          method: 'guardianPipeline',
          argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([7, 7])), encodeArg(true)]
        }),
        {},
        sendResponse
      );
      await waitForReply(sendResponse);

      expect(sendResponse.mock.calls[0][0].ok).toBe(true);
      expect(events).toEqual(['executing', 'execute', 'proving', 'execute', 'gate', 'submit']);
      expect(gates).toHaveLength(1);
      expect(gates[0].evidence).toMatchObject({ refBlock: 1_018, expirationBlock: 1_038 });
      expect(G.__off.deserializeTxRequest).toHaveBeenCalledTimes(1);
      const request = G.__off.deserializeTxRequest.mock.results[0]?.value;
      expect(G.__off.guardianExecuteRequest.mock.calls.map((call: unknown[]) => call[1])).toEqual([request, request]);
      expect(submits[0]).not.toHaveBeenCalled();
      expect(submits[1]).toHaveBeenCalledTimes(1);
      expect(mockProveTransport.prove).not.toHaveBeenCalled();
    });

    const initialCommitmentOf = (execution: number) => `0xinitial${execution}`;

    /** A result that says which execution it came from. */
    const resultOfExecution = (execution: number) => {
      const base = retryableResult();
      return {
        serialize: () => new Uint8Array([execution]),
        executedTransaction: () => ({
          ...base.executedTransaction(),
          id: () => ({ toHex: () => `0xexecution${execution}` }),
          initialAccountHeader: () => ({ to_commitment: () => ({ toHex: () => initialCommitmentOf(execution) }) })
        })
      };
    };

    /**
     * Each execution hands out its own result. The first apply fails, and a retried apply goes ahead only on the
     * commitment of the result it was handed, so the store holds the second execution's.
     */
    const arrangeResults = () => {
      const results: ReturnType<typeof resultOfExecution>[] = [];
      G.__off.guardianExecuteRequest = jest.fn(async () => {
        const result = resultOfExecution(results.length);
        results.push(result);
        return { result, id: { toHex: () => '0xlanded' } };
      });
      const apply = jest.fn(async () => {}).mockRejectedValueOnce(new Error('IndexedDB transaction aborted'));
      G.__off.guardianSubmitProven = jest.fn(async () => ({ apply }));
      G.__off.clientAccountsGet = jest.fn(async () => ({
        to_commitment: () => ({ toHex: () => initialCommitmentOf(1) })
      }));
      return { results, apply };
    };

    const expectFreshExecutionCarriedThrough = ({ results, apply }: ReturnType<typeof arrangeResults>, reply: any) => {
      expect(reply.ok).toBe(true);
      expect(results).toHaveLength(2);
      expect(G.__off.guardianSubmitProven).toHaveBeenCalledTimes(1);
      expect(G.__off.guardianSubmitProven.mock.calls[0][1]).toBe(results[1]);
      expect(apply).toHaveBeenCalledTimes(2);
      expect(Array.from(Buffer.from(reply.resultB64, 'base64'))).toEqual([1]);
    };

    it('pairs a worker proof with its own execution through the submit, the apply and the reply', async () => {
      const { proofs } = await arrange([1_000, 1_018], 1_018);
      const arranged = arrangeResults();
      const sendResponse = jest.fn();
      callGuardianPipeline(sendResponse);
      await waitForReply(sendResponse);

      expectFreshExecutionCarriedThrough(arranged, sendResponse.mock.calls[0][0]);
      expect(G.__off.guardianSubmitProven.mock.calls[0][0]).toBe(proofs[1]);
    });

    it('pairs a fallback proof with its own execution, and keeps off the prover that failed', async () => {
      const { proofs } = await arrange([1_000, 1_018], 1_018);
      const arranged = arrangeResults();
      const executeRequest = G.__off.guardianExecuteRequest;
      G.__off.guardianExecuteRequest = jest.fn(async (...args: unknown[]) => ({
        ...(await executeRequest(...args)),
        prove: jest.fn(async (options: unknown) => {
          G.__off.guardianProveCalls.push(options);
          throw new Error('remote prover did not answer');
        })
      }));
      const sendResponse = jest.fn();
      capturedListener!(
        callReq({
          method: 'guardianPipeline',
          argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(true)]
        }),
        {},
        sendResponse
      );
      await waitForReply(sendResponse);

      expectFreshExecutionCarriedThrough(arranged, sendResponse.mock.calls[0][0]);
      expect(G.__off.guardianSubmitProven.mock.calls[0][0]).toBe(proofs[1]);
      // One wait on the remote prover: the fallback proved the first pass, and the second went straight to the worker.
      expect(G.__off.guardianProveCalls).toHaveLength(1);
      expect(mockProveTransport.prove).toHaveBeenCalledTimes(2);
    });

    it('stops at the budget that keeps it inside the write deadline, past which the inline leaf goes on', async () => {
      await arrange([1_000], 1_100);
      let clock = performance.now();
      const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => clock);
      const executeRequest = G.__off.guardianExecuteRequest;
      G.__off.guardianExecuteRequest = jest.fn(async (...args: unknown[]) => ({
        ...(await executeRequest(...args)),
        prove: jest.fn(async () => {
          clock += 123_000;
          throw new Error('remote prover did not answer');
        })
      }));
      const workerProve = mockProveTransport.prove.getMockImplementation()!;
      mockProveTransport.prove.mockImplementation(async (...args: unknown[]) => {
        clock += 20_000;
        return workerProve(...(args as Parameters<typeof workerProve>));
      });
      const sendResponse = jest.fn();
      capturedListener!(
        callReq({
          method: 'guardianPipeline',
          argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(true)]
        }),
        {},
        sendResponse
      );
      try {
        await waitForReply(sendResponse);
      } finally {
        nowSpy.mockRestore();
      }

      expect(sendResponse.mock.calls[0][0]).toMatchObject({
        ok: false,
        errorName: 'StaleProofError',
        errorBeforeSubmit: true
      });
      expect(G.__off.guardianExecuteRequest).toHaveBeenCalledTimes(1);
    });

    it('gives up before its gate, tagged, once the re-executions are spent', async () => {
      const { events } = await arrange([1_000], 1_100);
      const sendResponse = jest.fn();
      callGuardianPipeline(sendResponse);
      await waitForReply(sendResponse);

      expect(sendResponse.mock.calls[0][0]).toMatchObject({
        ok: false,
        errorName: 'StaleProofError',
        errorBeforeSubmit: true,
        errorStaleProof: {
          staleProofReason: 'max_reexecutions',
          staleProofPhase: 'before_gate',
          staleProofReexecutions: '2',
          staleProofPace: 'under_16s',
          staleProofPassProver: 'local_preferred',
          staleProofFallbackReason: 'none',
          staleProofPriorPhase: 'before_gate'
        }
      });
      expect(events).toEqual(['executing', 'execute', 'proving', 'execute', 'execute']);
      expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
      expect(G.__off.guardianSubmitted).toBe(false);
    });

    it.each([
      ['a stale', 1_100],
      ['a fresh', 1_000]
    ])('stops %s proof on an eviction during the tip read, before its gate', async (_label, tip) => {
      const { events } = await arrange([1_000], 1_100);
      const miden: any = await import('lib/miden/sdk/miden-client');
      let answerTip!: (tip: number) => void;
      G.__off.readChainTip = jest.fn(
        () =>
          new Promise<number>(resolve => {
            answerTip = resolve;
          })
      );
      const sendResponse = jest.fn();
      callGuardianPipeline(sendResponse);
      await flush();
      expect(G.__off.readChainTip).toHaveBeenCalledTimes(1);

      miden.__evictHolder();
      answerTip(tip);
      await flush();

      expect(G.__off.clientSyncChain).toHaveBeenCalledTimes(1);
      expect(mockProveTransport.prove).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['executing', 'execute', 'proving']);
      expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
      expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorName: 'WasmClientPoisonedError' });
      expect(sendResponse.mock.calls[0][0].errorBeforeSubmit).toBeUndefined();
    });

    it('stops before its gate, tagged, when the tip cannot be read', async () => {
      const { events } = await arrange([1_000], 1_100);
      G.__off.readChainTip = jest.fn(async () => {
        throw new Error('node down');
      });
      const sendResponse = jest.fn();
      callGuardianPipeline(sendResponse);
      await waitForReply(sendResponse);

      expect(sendResponse.mock.calls[0][0]).toMatchObject({
        ok: false,
        errorName: 'ProofFreshnessUnknownError',
        errorBeforeSubmit: true,
        errorProofFreshnessUnknown: {
          proofFreshnessReason: 'rejected',
          proofFreshnessPhase: 'before_gate',
          proofFreshnessAttempts: '2',
          proofFreshnessErrorClass: 'other'
        }
      });
      expect(sendResponse.mock.calls[0][0].error).toContain('node down');
      expect(sendResponse.mock.calls[0][0].error).not.toContain(`${CHAIN_TIP_READ_TIMEOUT_MS} ms`);
      expect(events).toEqual(['executing', 'execute', 'proving']);
      expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
      expect(G.__off.guardianSubmitted).toBe(false);
    });

    it('stops before its gate with closed timeout_silent diagnostics when the tip hangs', async () => {
      await arrange([1_000], 1_100);
      jest.useFakeTimers();
      try {
        let tipStarted!: () => void;
        const waitingForTip = new Promise<void>(resolve => {
          tipStarted = resolve;
        });
        G.__off.readChainTip = jest.fn(() => {
          tipStarted();
          return new Promise<number>(() => {});
        });
        const sendResponse = jest.fn();
        callGuardianPipeline(sendResponse);
        await waitingForTip;
        await jest.advanceTimersByTimeAsync(CHAIN_TIP_READ_TIMEOUT_MS);
        for (let i = 0; i < 20 && sendResponse.mock.calls.length === 0; i++) {
          // eslint-disable-next-line no-await-in-loop
          await jest.advanceTimersByTimeAsync(0);
        }

        expect(sendResponse.mock.calls[0][0]).toMatchObject({
          ok: false,
          errorName: 'ProofFreshnessUnknownError',
          errorBeforeSubmit: true,
          errorProofFreshnessUnknown: {
            proofFreshnessReason: 'timeout_silent',
            proofFreshnessPhase: 'before_gate',
            proofFreshnessAttempts: '1',
            proofFreshnessErrorClass: 'none',
            proofFreshnessTimeoutPath: 'timer_fired',
            proofFreshnessElapsedBucket: '5_to_15s',
            proofFreshnessReexecution: '0',
            proofFreshnessUnsettledTipReads: '0'
          }
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('reads no tip for a proof with no expiration', async () => {
      await loadModule();
      const sendResponse = jest.fn();
      callGuardianPipeline(sendResponse);
      await waitForReply(sendResponse);

      expect(sendResponse.mock.calls[0][0].ok).toBe(true);
      expect(G.__off.readChainTip).not.toHaveBeenCalled();
    });

    it('re-proves remotely on a delegated write and submits only the fresh proof', async () => {
      await arrange([1_000], 1_018);
      const submits: jest.Mock[] = [];
      let refBlock = 1_000;
      G.__off.guardianExecuteRequest = jest.fn(async () => {
        const proof = proofOnBlock(refBlock);
        refBlock = 1_018;
        const submit = jest.fn(async () => ({ apply: jest.fn(async () => {}) }));
        submits.push(submit);
        return {
          result: retryableResult(),
          id: { toHex: () => '0xlanded' },
          prove: jest.fn(async (options: unknown) => {
            G.__off.guardianProveCalls.push(options);
            return { proof, submit };
          })
        };
      });
      const sendResponse = jest.fn();
      capturedListener!(
        callReq({
          method: 'guardianPipeline',
          argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(true)]
        }),
        {},
        sendResponse
      );
      await waitForReply(sendResponse);

      expect(sendResponse.mock.calls[0][0].ok).toBe(true);
      expect(G.__off.guardianProveCalls).toHaveLength(2);
      expect(submits[0]).not.toHaveBeenCalled();
      expect(submits[1]).toHaveBeenCalledTimes(1);
      expect(mockProveTransport.prove).not.toHaveBeenCalled();
    });

    it('re-executes and submits only the fresh proof when the chain passes expiry during a delayed submit gate (#2325)', async () => {
      const { events, gates, proofs } = await arrange([1_000, 1_025], 1_000);
      let chainTip = 1_000;
      G.__off.readChainTip = jest.fn(async () => chainTip);
      let delayedFirstGate = false;
      G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
        if (m?.type === 'OFFSCREEN_STAGE_EVENT') events.push(m.stage);
        if (m?.type === OFFSCREEN_SUBMIT_GATE) {
          gates.push(m);
          if (m.action === 'retract') {
            events.push('gate:retract');
            return { ok: true };
          }
          events.push('gate');
          if (!delayedFirstGate) {
            delayedFirstGate = true;
            // Simulate a slow IndexedDB/submission-gate update while the chain moves past proof 0's expiry (1_020).
            await new Promise<void>(resolve => setTimeout(resolve, 10));
            chainTip = 1_025;
          }
          return { ok: true };
        }
        return undefined;
      });

      const sendResponse = jest.fn();
      callGuardianPipeline(sendResponse);
      await waitForReply(sendResponse);

      expect(sendResponse.mock.calls[0][0].ok).toBe(true);
      expect(G.__off.clientSyncChain).toHaveBeenCalledTimes(2);
      expect(mockProveTransport.prove).toHaveBeenCalledTimes(2);
      expect(events).toEqual(['executing', 'execute', 'proving', 'gate', 'gate:retract', 'execute', 'gate', 'submit']);
      expect(gates).toHaveLength(3);
      expect(gates[0]).toMatchObject({ evidence: { refBlock: 1_000, expirationBlock: 1_020 } });
      expect(gates[1]).toMatchObject({ action: 'retract' });
      expect(gates[2]).toMatchObject({ evidence: { refBlock: 1_025, expirationBlock: 1_045 } });
      expect(G.__off.guardianSubmitProven).toHaveBeenCalledTimes(1);
      expect(G.__off.guardianSubmitProven).not.toHaveBeenCalledWith(proofs[0], expect.anything());
      expect(G.__off.guardianSubmitProven.mock.calls[0][0]).toBe(proofs[1]);
    });

    it('re-executes a delegated write when the chain passes expiry during a delayed submit gate and submits only the fresh proof (#2325)', async () => {
      const { events, gates, proofs } = await arrange([1_000, 1_025], 1_000);
      let chainTip = 1_000;
      G.__off.readChainTip = jest.fn(async () => chainTip);
      let delayedFirstGate = false;
      G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
        if (m?.type === 'OFFSCREEN_STAGE_EVENT') events.push(m.stage);
        if (m?.type === OFFSCREEN_SUBMIT_GATE) {
          gates.push(m);
          if (m.action === 'retract') {
            events.push('gate:retract');
            return { ok: true };
          }
          events.push('gate');
          if (!delayedFirstGate) {
            delayedFirstGate = true;
            await new Promise<void>(resolve => setTimeout(resolve, 10));
            chainTip = 1_025;
          }
          return { ok: true };
        }
        return undefined;
      });
      const executeRequest = G.__off.guardianExecuteRequest;
      const submits: jest.Mock[] = [];
      G.__off.guardianExecuteRequest = jest.fn(async (...args: unknown[]) => {
        const proof = proofs[submits.length];
        const submit = jest.fn(async () => {
          events.push('submit');
          return { apply: jest.fn(async () => {}) };
        });
        submits.push(submit);
        return { ...(await executeRequest(...args)), prove: jest.fn(async () => ({ proof, submit })) };
      });

      const sendResponse = jest.fn();
      capturedListener!(
        callReq({
          method: 'guardianPipeline',
          argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([7, 7])), encodeArg(true)]
        }),
        {},
        sendResponse
      );
      await waitForReply(sendResponse);

      expect(sendResponse.mock.calls[0][0].ok).toBe(true);
      expect(events).toEqual(['executing', 'execute', 'proving', 'gate', 'gate:retract', 'execute', 'gate', 'submit']);
      expect(gates[1]).toMatchObject({ action: 'retract' });
      expect(gates[2]).toMatchObject({ evidence: { refBlock: 1_025, expirationBlock: 1_045 } });
      expect(submits[0]).not.toHaveBeenCalled();
      expect(submits[1]).toHaveBeenCalledTimes(1);
    });

    it('aborts before broadcast and retracts the gate when a delayed submit gate leaves the proof stale and retries cannot catch up (#2325)', async () => {
      const { events, gates } = await arrange([1_000], 1_000);
      let chainTip = 1_000;
      G.__off.readChainTip = jest.fn(async () => chainTip);
      let delayedFirstGate = false;
      G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
        if (m?.type === 'OFFSCREEN_STAGE_EVENT') events.push(m.stage);
        if (m?.type === OFFSCREEN_SUBMIT_GATE) {
          gates.push(m);
          if (m.action === 'retract') {
            events.push('gate:retract');
            return { ok: true };
          }
          events.push('gate');
          if (!delayedFirstGate) {
            delayedFirstGate = true;
            await new Promise<void>(resolve => setTimeout(resolve, 10));
            chainTip = 1_025;
          }
          return { ok: true };
        }
        return undefined;
      });

      const sendResponse = jest.fn();
      callGuardianPipeline(sendResponse);
      await waitForReply(sendResponse);

      expect(sendResponse.mock.calls[0][0]).toMatchObject({
        ok: false,
        errorName: 'StaleProofError',
        errorBeforeSubmit: true
      });
      expect(events).toEqual(['executing', 'execute', 'proving', 'gate', 'gate:retract', 'execute', 'execute']);
      expect(gates.filter(g => g.action === 'retract')).toHaveLength(1);
      expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
      expect(G.__off.guardianSubmitted).toBe(false);
    });

    it('aborts before broadcast and retracts the gate when the post-gate chain tip read fails (#2325)', async () => {
      const { events, gates } = await arrange([1_000], 1_000);
      G.__off.readChainTip = jest
        .fn()
        .mockResolvedValueOnce(1_000)
        .mockRejectedValue(new Error('node down after gate'));
      G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
        if (m?.type === 'OFFSCREEN_STAGE_EVENT') events.push(m.stage);
        if (m?.type === OFFSCREEN_SUBMIT_GATE) {
          gates.push(m);
          events.push(m.action === 'retract' ? 'gate:retract' : 'gate');
          return { ok: true };
        }
        return undefined;
      });

      const sendResponse = jest.fn();
      callGuardianPipeline(sendResponse);
      await waitForReply(sendResponse);

      expect(sendResponse.mock.calls[0][0]).toMatchObject({
        ok: false,
        errorName: 'ProofFreshnessUnknownError',
        errorBeforeSubmit: true
      });
      expect(sendResponse.mock.calls[0][0].error).toContain('node down after gate');
      expect(events).toEqual(['executing', 'execute', 'proving', 'gate', 'gate:retract']);
      expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
      expect(G.__off.guardianSubmitted).toBe(false);
    });

    it('aborts before broadcast with StaleProofError when retracting a stale post-gate crossing is refused (#2325)', async () => {
      const { events } = await arrange([1_000, 1_025], 1_000);
      let chainTip = 1_000;
      G.__off.readChainTip = jest.fn(async () => chainTip);
      G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
        if (m?.type === 'OFFSCREEN_STAGE_EVENT') events.push(m.stage);
        if (m?.type === OFFSCREEN_SUBMIT_GATE) {
          if (m.action === 'retract') {
            events.push('gate:retract-refused');
            return { ok: false, error: 'retract failed' };
          }
          events.push('gate');
          chainTip = 1_025;
          return { ok: true };
        }
        return undefined;
      });

      const sendResponse = jest.fn();
      callGuardianPipeline(sendResponse);
      await waitForReply(sendResponse);

      expect(sendResponse.mock.calls[0][0]).toMatchObject({
        ok: false,
        errorName: 'StaleProofError',
        errorBeforeSubmit: true,
        errorStaleProof: {
          staleProofReason: 'retract_failed',
          staleProofPhase: 'after_gate',
          staleProofReexecutions: '0',
          staleProofPace: 'under_16s',
          staleProofPassProver: 'local_preferred',
          staleProofFallbackReason: 'none',
          staleProofPriorPhase: 'none'
        }
      });
      expect(events).toEqual(['executing', 'execute', 'proving', 'gate', 'gate:retract-refused']);
      expect(G.__off.guardianExecuteRequest).toHaveBeenCalledTimes(1);
      expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
      expect(G.__off.guardianSubmitted).toBe(false);
    });

    it.each([
      ['remote_unavailable', undefined, new Error('remote failed')],
      ['timeout', { prove: true }, new Error('Delegated guardian prove timed out after 30000ms')],
      ['error', { prove: true }, new Error('transport refused')]
    ] as const)(
      'records delegated fallback reason %s and dominant leg on stale delegated guardian proof',
      async (expectedReason, proverValue, proveError) => {
        await arrange([1_000], 1_100);
        let now = 1_000;
        const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
        G.__off.remoteProver = jest.fn(() => proverValue);
        G.__off.clientSyncChain = jest.fn(async () => {
          now += 20;
        });
        G.__off.guardianExecuteRequest = jest.fn(async () => {
          now += 40;
          return {
            result: retryableResult(),
            id: { toHex: () => '0xlanded' },
            prove: jest.fn(async () => {
              now += 30_000;
              throw proveError;
            })
          };
        });
        mockProveTransport.prove.mockImplementation(async () => {
          now += 35_000;
          return { proven: new Uint8Array([1]), durationMs: 35_000 };
        });
        G.__off.deserializeProof = jest.fn(() => proofOnBlock(1_000));
        const sendResponse = jest.fn();
        try {
          capturedListener!(
            callReq({
              method: 'guardianPipeline',
              argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(true)]
            }),
            {},
            sendResponse
          );
          await waitForReply(sendResponse);
        } finally {
          nowSpy.mockRestore();
        }

        expect(sendResponse.mock.calls[0][0]).toMatchObject({
          ok: false,
          errorName: 'StaleProofError',
          errorBeforeSubmit: true,
          errorStaleProof: {
            staleProofReason: 'max_reexecutions',
            staleProofPhase: 'before_gate',
            staleProofReexecutions: '2',
            staleProofPassProver: 'local_forced',
            staleProofFallbackReason: expectedReason,
            staleProofDominantLeg: 'prove_local',
            staleProofPriorPhase: 'before_gate'
          }
        });
      }
    );

    it.each([
      {
        label: 'delegated success dominates prove_delegated',
        delegate: true,
        prover: { prove: true },
        syncMs: 10,
        execMs: 20,
        delegatedMs: 30_000,
        delegatedThrows: undefined,
        localMs: 0,
        expectedProver: 'delegated',
        expectedFallback: 'none',
        expectedLeg: 'prove_delegated'
      },
      {
        label: 'delegated failure dominates prove_delegated over shorter fallback',
        delegate: true,
        prover: { prove: true },
        syncMs: 10,
        execMs: 20,
        delegatedMs: 30_000,
        delegatedThrows: new Error('transport refused'),
        localMs: 5_000,
        expectedProver: 'delegated_fallback',
        expectedFallback: 'error',
        expectedLeg: 'prove_delegated'
      },
      {
        label: 'fallback prove_local dominates shorter delegated failure',
        delegate: true,
        prover: { prove: true },
        syncMs: 10,
        execMs: 20,
        delegatedMs: 5_000,
        delegatedThrows: new Error('transport refused'),
        localMs: 30_000,
        expectedProver: 'delegated_fallback',
        expectedFallback: 'error',
        expectedLeg: 'prove_local'
      },
      {
        label: 'remote_unavailable failure never attributes prove({}) time to prove_delegated',
        delegate: true,
        prover: undefined,
        syncMs: 10,
        execMs: 20,
        delegatedMs: 30_000,
        delegatedThrows: new Error('remote failed'),
        localMs: 5_000,
        expectedProver: 'delegated_fallback',
        expectedFallback: 'remote_unavailable',
        expectedLeg: 'prove_local'
      },
      {
        label: 'remote_unavailable success never attributes prove({}) time to prove_delegated',
        delegate: true,
        prover: undefined,
        syncMs: 10,
        execMs: 100,
        delegatedMs: 30_000,
        delegatedThrows: undefined,
        localMs: 0,
        expectedProver: 'delegated',
        expectedFallback: 'none',
        expectedLeg: 'execute_request'
      },
      {
        label: 'local_preferred records prepare_tip as dominant leg',
        delegate: false,
        prover: undefined,
        syncMs: 500,
        execMs: 20,
        delegatedMs: 0,
        delegatedThrows: undefined,
        localMs: 100,
        expectedProver: 'local_preferred',
        expectedFallback: 'none',
        expectedLeg: 'prepare_tip'
      },
      {
        label: 'local_preferred records execute_request as dominant leg',
        delegate: false,
        prover: undefined,
        syncMs: 20,
        execMs: 500,
        delegatedMs: 0,
        delegatedThrows: undefined,
        localMs: 100,
        expectedProver: 'local_preferred',
        expectedFallback: 'none',
        expectedLeg: 'execute_request'
      },
      {
        label: 'local_preferred records non-delegated prove_local as dominant leg',
        delegate: false,
        prover: undefined,
        syncMs: 20,
        execMs: 50,
        delegatedMs: 0,
        delegatedThrows: undefined,
        localMs: 500,
        expectedProver: 'local_preferred',
        expectedFallback: 'none',
        expectedLeg: 'prove_local'
      }
    ])(
      'records pass-0 stale_proof leg and prover diagnostics: $label',
      async ({
        delegate,
        prover,
        syncMs,
        execMs,
        delegatedMs,
        delegatedThrows,
        localMs,
        expectedProver,
        expectedFallback,
        expectedLeg
      }) => {
        await arrange([1_000], 1_000);
        let chainTip = 1_000;
        let now = 1_000;
        const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
        G.__off.remoteProver = jest.fn(() => prover);
        G.__off.readChainTip = jest.fn(async () => chainTip);
        G.__off.clientSyncChain = jest.fn(async () => {
          now += syncMs;
        });
        G.__off.guardianExecuteRequest = jest.fn(async () => {
          now += execMs;
          return {
            result: retryableResult(),
            id: { toHex: () => '0xlanded' },
            prove: jest.fn(async () => {
              now += delegatedMs;
              if (delegatedThrows) throw delegatedThrows;
              return { proof: proofOnBlock(1_000), submit: jest.fn() };
            })
          };
        });
        mockProveTransport.prove.mockImplementation(async () => {
          now += localMs;
          return { proven: new Uint8Array([1]), durationMs: localMs };
        });
        G.__off.deserializeProof = jest.fn(() => proofOnBlock(1_000));
        G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
          if (m?.type === OFFSCREEN_SUBMIT_GATE) {
            if (m.action === 'retract') return { ok: false, error: 'retract refused' };
            chainTip = 1_025;
            return { ok: true };
          }
          return undefined;
        });
        const sendResponse = jest.fn();
        try {
          capturedListener!(
            callReq({
              method: 'guardianPipeline',
              argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(delegate)]
            }),
            {},
            sendResponse
          );
          await waitForReply(sendResponse);
        } finally {
          nowSpy.mockRestore();
        }

        expect(sendResponse.mock.calls[0][0]).toMatchObject({
          ok: false,
          errorName: 'StaleProofError',
          errorBeforeSubmit: true,
          errorStaleProof: {
            staleProofReason: 'retract_failed',
            staleProofPhase: 'after_gate',
            staleProofReexecutions: '0',
            staleProofPassProver: expectedProver,
            staleProofFallbackReason: expectedFallback,
            staleProofDominantLeg: expectedLeg,
            staleProofPriorPhase: 'none'
          }
        });
      }
    );

    it('never enters submit gate when oneClickDeadline is already expired (#2325)', async () => {
      const { events, gates } = await arrange([1_000], 1_000);
      const sendResponse = jest.fn();
      capturedListener!(
        callReq({
          method: 'guardianPipeline',
          submitGated: true,
          argsB64: [
            encodeArg('mtst1qguardian'),
            encodeArg(new Uint8Array([1])),
            encodeArg(false),
            encodeArg(null),
            encodeArg('2000-01-01T00:00:00.000Z'),
            encodeArg(true)
          ]
        }),
        {},
        sendResponse
      );
      await waitForReply(sendResponse);

      expect(sendResponse.mock.calls[0][0]).toMatchObject({
        ok: false,
        errorName: 'OneClickDeadlineError',
        errorBeforeSubmit: true
      });
      expect(gates).toEqual([]);
      expect(events).toEqual(['executing', 'execute', 'proving']);
      expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
    });

    it('retracts submit gate when oneClickDeadline expires during gate or post-gate tip check (#2325)', async () => {
      const { events, gates } = await arrange([1_000], 1_000);
      let now = Date.now();
      const deadline = new Date(now + 1_000).toISOString();
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
        if (m?.type === 'OFFSCREEN_STAGE_EVENT') events.push(m.stage);
        if (m?.type === OFFSCREEN_SUBMIT_GATE) {
          gates.push(m);
          if (m.action === 'retract') {
            events.push('gate:retract');
            return { ok: true };
          }
          events.push('gate');
          now = Date.parse(deadline) + 1;
          return { ok: true };
        }
        return undefined;
      });
      try {
        const sendResponse = jest.fn();
        capturedListener!(
          callReq({
            method: 'guardianPipeline',
            submitGated: true,
            argsB64: [
              encodeArg('mtst1qguardian'),
              encodeArg(new Uint8Array([1])),
              encodeArg(false),
              encodeArg(null),
              encodeArg(deadline),
              encodeArg(true)
            ]
          }),
          {},
          sendResponse
        );
        await waitForReply(sendResponse);

        expect(sendResponse.mock.calls[0][0]).toMatchObject({
          ok: false,
          errorName: 'OneClickDeadlineError',
          errorBeforeSubmit: true
        });
        expect(events).toEqual(['executing', 'execute', 'proving', 'gate', 'gate:retract']);
        expect(gates.filter(g => g.action === 'retract')).toHaveLength(1);
        expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
      } finally {
        nowSpy.mockRestore();
      }
    });

    it.each(sepoliaCases)('rechecks Sepolia consent after the final Guardian tip read (%s)', async outcome => {
      const { events } = await arrange([1_000], 1_000);
      G.__off.readChainTip = jest.fn(async () => {
        events.push('tip');
        return 1_000;
      });
      const { deadline, clock } = mockSepoliaGate(events, outcome, 'enter');
      try {
        const args = ['mtst1qguardian', new Uint8Array([1]), false, null, null, false, null, deadline];
        const argsB64 = args.map(encodeArg);
        const reply = jest.fn();
        capturedListener!(callReq({ method: 'guardianPipeline', submitGated: true, argsB64 }), {}, reply);
        await waitForReply(reply);
        const allowed = outcome === 'allowed';
        expect(events).toEqual([
          'executing',
          'execute',
          'proving',
          'tip',
          'enter',
          'tip',
          ...(outcome === 'expired' ? [] : ['recheck']),
          allowed ? 'submit' : 'retract'
        ]);
        expect(reply.mock.calls[0][0]).toMatchObject(allowed ? { ok: true } : { ok: false, errorBeforeSubmit: true });
        expect(G.__off.guardianSubmitProven).toHaveBeenCalledTimes(allowed ? 1 : 0);
      } finally {
        clock.mockRestore();
      }
    });

    it('retracts the Guardian submit gate when the canary slot expires after proving', async () => {
      const { gates } = await arrange([1_000], 1_000);
      let now = Date.now();
      const deadline = now + 1_000;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
      mockAssertGuardianAuthorization.mockResolvedValue(deadline);
      G.chrome.runtime.sendMessage = jest.fn(async (message: any) => {
        if (message?.type !== OFFSCREEN_SUBMIT_GATE) return undefined;
        gates.push(message);
        now = deadline;
        return { ok: true };
      });
      try {
        const sendResponse = jest.fn();
        capturedListener!(
          callReq({
            method: 'guardianPipeline',
            submitGated: true,
            argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
          }),
          {},
          sendResponse
        );
        await waitForReply(sendResponse);
        expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorBeforeSubmit: true });
        expect(gates.filter(gate => gate.action === 'retract')).toHaveLength(1);
        expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    });

    it('retracts submit gate best-effort when lock hold is evicted during post-gate checks (#2325)', async () => {
      const { events, gates } = await arrange([1_000], 1_000);
      const miden: any = await import('lib/miden/sdk/miden-client');
      let tipReads = 0;
      G.__off.readChainTip = jest.fn(async () => {
        tipReads += 1;
        if (tipReads === 2) miden.__evictHolder();
        return 1_000;
      });
      G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
        if (m?.type === 'OFFSCREEN_STAGE_EVENT') events.push(m.stage);
        if (m?.type === OFFSCREEN_SUBMIT_GATE) {
          gates.push(m);
          events.push(m.action === 'retract' ? 'gate:retract' : 'gate');
          return { ok: true };
        }
        return undefined;
      });

      const sendResponse = jest.fn();
      capturedListener!(
        callReq({
          method: 'guardianPipeline',
          submitGated: true,
          argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
        }),
        {},
        sendResponse
      );
      await waitForReply(sendResponse);
      await miden.__lastRunning()?.catch(() => {});
      await flush();

      expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorName: 'WasmClientPoisonedError' });
      expect(events).toEqual(['executing', 'execute', 'proving', 'gate', 'gate:retract']);
      expect(gates.filter(g => g.action === 'retract')).toHaveLength(1);
      expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
    });

    it('retracts submit gate best-effort when lock hold is evicted during the gate round trip (#2325)', async () => {
      const { events, gates } = await arrange([1_000], 1_000);
      const miden: any = await import('lib/miden/sdk/miden-client');
      G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
        if (m?.type === 'OFFSCREEN_STAGE_EVENT') events.push(m.stage);
        if (m?.type === OFFSCREEN_SUBMIT_GATE) {
          gates.push(m);
          if (m.action === 'retract') {
            events.push('gate:retract');
            return { ok: true };
          }
          events.push('gate');
          miden.__evictHolder();
          return { ok: true };
        }
        return undefined;
      });

      const sendResponse = jest.fn();
      capturedListener!(
        callReq({
          method: 'guardianPipeline',
          submitGated: true,
          argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
        }),
        {},
        sendResponse
      );
      await waitForReply(sendResponse);
      await miden.__lastRunning()?.catch(() => {});
      await flush();

      expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorName: 'WasmClientPoisonedError' });
      expect(events).toEqual(['executing', 'execute', 'proving', 'gate', 'gate:retract']);
      expect(gates.filter(g => g.action === 'retract')).toHaveLength(1);
      expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
    });

    it.each(['passSubmitGate', 'post-gate readChainTip'] as const)(
      'completes submitGate retract before sendResponse on lock eviction during %s (#2325)',
      async where => {
        const { events, gates } = await arrange([1_000], 1_000);
        const miden: any = await import('lib/miden/sdk/miden-client');
        const lateAfterResponse: any[] = [];
        const sendResponse = jest.fn();

        if (where === 'post-gate readChainTip') {
          let tipReads = 0;
          G.__off.readChainTip = jest.fn(async () => {
            tipReads += 1;
            if (tipReads === 2) miden.__evictHolder();
            return 1_000;
          });
        }

        let resolveGateOpen: ((reply: { ok: boolean }) => void) | undefined;
        G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
          if (m?.type === 'OFFSCREEN_STAGE_EVENT' || m?.type === OFFSCREEN_SUBMIT_GATE) {
            if (sendResponse.mock.calls.length > 0) {
              lateAfterResponse.push(m);
              if (m?.type === OFFSCREEN_SUBMIT_GATE) {
                return { ok: false, error: 'op settled after sendResponse' };
              }
              return undefined;
            }
          }
          if (m?.type === 'OFFSCREEN_STAGE_EVENT') events.push(m.stage);
          if (m?.type === OFFSCREEN_SUBMIT_GATE) {
            gates.push(m);
            if (m.action === 'retract') {
              events.push('gate:retract');
              return { ok: true };
            }
            events.push('gate');
            if (where === 'passSubmitGate') {
              miden.__evictHolder();
              // Hold the gate open reply until after `sendResponse` tears down the SW gate, so `commit`'s catch also
              // hits `retractSubmitGate`'s `context.gateClosed` guard after `handleCall` already retracted and replied.
              return await new Promise<{ ok: boolean }>(resolve => {
                resolveGateOpen = resolve;
              });
            }
            return { ok: true };
          }
          return undefined;
        });

        capturedListener!(
          callReq({
            method: 'guardianPipeline',
            submitGated: true,
            argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
          }),
          {},
          sendResponse
        );
        await waitForReply(sendResponse);
        resolveGateOpen?.({ ok: true });
        await miden.__lastRunning()?.catch(() => {});
        await flush();

        expect(lateAfterResponse).toEqual([]);
        expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorName: 'WasmClientPoisonedError' });
        expect(events).toEqual(['executing', 'execute', 'proving', 'gate', 'gate:retract']);
        expect(gates.filter(g => g.action === 'retract')).toHaveLength(1);
        expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
      }
    );

    it.each([
      ['ok', { ok: true }],
      ['refused', { ok: false, error: 'retract failed' }]
    ] as const)(
      'awaits in-flight submitGate.retract on lock eviction without dropping sendResponse when retract is %s (#2325)',
      async (_label, retractReply) => {
        const { events, gates } = await arrange([1_000], 1_000);
        const miden: any = await import('lib/miden/sdk/miden-client');
        const lateAfterResponse: any[] = [];
        const sendResponse = jest.fn();
        let tipReads = 0;
        G.__off.readChainTip = jest.fn(async () => {
          tipReads += 1;
          return tipReads === 1 ? 1_000 : 1_100;
        });

        let resolveRetract!: (reply: { ok: boolean; error?: string }) => void;
        let retractStarted!: () => void;
        const retractInFlight = new Promise<void>(resolve => {
          retractStarted = resolve;
        });

        G.chrome.runtime.sendMessage = jest.fn((m: any) => {
          if (m?.type === 'OFFSCREEN_STAGE_EVENT' || m?.type === OFFSCREEN_SUBMIT_GATE) {
            if (sendResponse.mock.calls.length > 0) {
              lateAfterResponse.push(m);
              if (m?.type === OFFSCREEN_SUBMIT_GATE) {
                return Promise.resolve({ ok: false, error: 'op settled after sendResponse' });
              }
              return Promise.resolve(undefined);
            }
          }
          if (m?.type === 'OFFSCREEN_STAGE_EVENT') {
            events.push(m.stage);
            return Promise.resolve(undefined);
          }
          if (m?.type === OFFSCREEN_SUBMIT_GATE) {
            gates.push(m);
            if (m.action === 'retract') {
              events.push('gate:retract');
              retractStarted();
              return new Promise(resolve => {
                resolveRetract = resolve;
              });
            }
            events.push('gate');
            return Promise.resolve({ ok: true });
          }
          return Promise.resolve(undefined);
        });

        capturedListener!(
          callReq({
            method: 'guardianPipeline',
            submitGated: true,
            argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
          }),
          {},
          sendResponse
        );

        await retractInFlight;
        miden.__evictHolder();
        await flush();

        expect(sendResponse).not.toHaveBeenCalled();

        resolveRetract(retractReply);
        await waitForReply(sendResponse);
        await miden.__lastRunning()?.catch(() => {});
        await flush();

        expect(lateAfterResponse).toEqual([]);
        expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorName: 'WasmClientPoisonedError' });
        expect(gates.filter(g => g.action === 'retract')).toHaveLength(1);
        expect(G.__off.guardianSubmitProven).not.toHaveBeenCalled();
      }
    );

    it('emits no retract and suppresses post-reply events when lock hold is evicted during attempt.submit (#2325)', async () => {
      const { events, gates } = await arrange([1_000], 1_000);
      const miden: any = await import('lib/miden/sdk/miden-client');
      const lateAfterResponse: any[] = [];
      const sendResponse = jest.fn();

      G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
        if (m?.type === 'OFFSCREEN_STAGE_EVENT' || m?.type === OFFSCREEN_SUBMIT_GATE) {
          if (sendResponse.mock.calls.length > 0) {
            lateAfterResponse.push(m);
            return undefined;
          }
        }
        if (m?.type === 'OFFSCREEN_STAGE_EVENT') events.push(m.stage);
        if (m?.type === OFFSCREEN_SUBMIT_GATE) {
          gates.push(m);
          events.push(m.action === 'retract' ? 'gate:retract' : 'gate');
          return { ok: true };
        }
        return undefined;
      });

      let resolveSubmit!: (value: unknown) => void;
      G.__off.guardianSubmitProven = jest.fn(
        () =>
          new Promise(resolve => {
            resolveSubmit = resolve;
            miden.__evictHolder();
          })
      );

      capturedListener!(
        callReq({
          method: 'guardianPipeline',
          submitGated: true,
          argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
        }),
        {},
        sendResponse
      );
      await waitForReply(sendResponse);

      resolveSubmit({ toHex: () => '0xabc' });
      await miden.__lastRunning()?.catch(() => {});
      await flush();

      expect(lateAfterResponse).toEqual([]);
      expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorName: 'WasmClientPoisonedError' });
      expect(gates.filter(g => g.action === 'retract')).toHaveLength(0);
      expect(events).toEqual(['executing', 'execute', 'proving', 'gate']);
    });

    it('sets activeContext.gateClosed before sendResponse when evicted on parked gate open so resumed guardianPipeline emits no late retract (#2325)', async () => {
      const { events, gates } = await arrange([1_000], 1_000);
      const miden: any = await import('lib/miden/sdk/miden-client');
      const lateAfterResponse: any[] = [];
      const sendResponse = jest.fn();
      let gateEntered!: () => void;
      const enteredGate = new Promise<void>(resolve => {
        gateEntered = resolve;
      });
      let releaseOpenGate!: () => void;
      const openGateReleased = new Promise<void>(resolve => {
        releaseOpenGate = resolve;
      });

      G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
        if (m?.type === 'OFFSCREEN_STAGE_EVENT' || m?.type === OFFSCREEN_SUBMIT_GATE) {
          if (sendResponse.mock.calls.length > 0) {
            lateAfterResponse.push(m);
            return undefined;
          }
        }
        if (m?.type === 'OFFSCREEN_STAGE_EVENT') events.push(m.stage);
        if (m?.type === OFFSCREEN_SUBMIT_GATE) {
          gates.push(m);
          events.push(m.action === 'retract' ? 'gate:retract' : 'gate');
          if (m.action !== 'retract') {
            gateEntered();
            await openGateReleased;
          }
          return { ok: true };
        }
        return undefined;
      });

      capturedListener!(
        callReq({
          method: 'guardianPipeline',
          submitGated: true,
          argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
        }),
        {},
        sendResponse
      );
      await enteredGate;
      miden.__evictHolder();
      await waitForReply(sendResponse);

      releaseOpenGate();
      await miden.__lastRunning()?.catch(() => {});
      await flush();

      expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorName: 'WasmClientPoisonedError' });
      expect(gates.filter(g => g.action === 'retract')).toHaveLength(1);
      expect(lateAfterResponse).toEqual([]);
      expect(events).toEqual(['executing', 'execute', 'proving', 'gate', 'gate:retract']);
    });
  });

  it('newTransaction: closes submit gate before sendResponse on eviction so abandoned leafStageStamp emits no late gate messages (#2325)', async () => {
    await loadModule();
    const miden: any = await import('lib/miden/sdk/miden-client');
    const lateGateMessages: any[] = [];
    const sendResponse = jest.fn();

    G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
      if (m?.type === OFFSCREEN_SUBMIT_GATE) {
        if (sendResponse.mock.calls.length > 0) {
          lateGateMessages.push(m);
          return { ok: false, error: 'settled after sendResponse' };
        }
        return { ok: true };
      }
      return undefined;
    });

    let entered!: () => void;
    const execEntered = new Promise<void>(resolve => {
      entered = resolve;
    });
    let releaseLeaf!: () => void;
    const leafParked = new Promise<void>(resolve => {
      releaseLeaf = resolve;
    });
    const submit = jest.fn();
    G.__off.clientNewTransaction.mockImplementationOnce(
      async (
        _account: string,
        _bytes: Uint8Array,
        _delegated: boolean,
        onStage: (stage: string, detail?: { evidence: { refBlock: number } }) => void | Promise<void>
      ) => {
        entered();
        await leafParked;
        onStage('proving');
        await onStage('submitting', { evidence: { refBlock: 4 } });
        submit();
        return { serialize: () => new Uint8Array([1]) };
      }
    );

    capturedListener!(
      callReq({
        method: 'newTransaction',
        argsB64: [encodeArg('acct'), encodeArg(new Uint8Array([1])), encodeArg(false), encodeArg(true)]
      }),
      {},
      sendResponse
    );
    await execEntered;
    miden.__evictHolder();
    await waitForReply(sendResponse);

    releaseLeaf();
    await miden.__lastRunning()?.catch(() => {});
    await flush();

    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorName: 'WasmClientPoisonedError' });
    expect(lateGateMessages).toEqual([]);
    expect(submit).not.toHaveBeenCalled();
  });

  it('guardianPipeline: an apply that fails once and then lands replies ok (#1233)', async () => {
    await loadModule();
    G.__off.guardianExecuteRequest = jest.fn(async () => ({
      result: retryableResult(),
      id: { toHex: () => '0xlanded' },
      prove: jest.fn()
    }));
    const apply = jest.fn(async () => {}).mockRejectedValueOnce(new Error('IndexedDB transaction aborted'));
    G.__off.guardianSubmitProven = jest.fn(async () => ({ apply }));
    G.__off.clientAccountsGet = jest.fn(async () => ({ to_commitment: () => ({ toHex: () => '0xinitial' }) }));
    const sendResponse = jest.fn();

    callGuardianPipeline(sendResponse);
    await waitForReply(sendResponse);

    expect(apply).toHaveBeenCalledTimes(2);
    expect(G.__off.clientAccountsGet).toHaveBeenCalledWith('sdk-guardian');
    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: true });
  });

  it('guardianPipeline: an apply whose account write landed is not applied again (#1233)', async () => {
    await loadModule();
    G.__off.guardianExecuteRequest = jest.fn(async () => ({
      result: retryableResult(),
      id: { toHex: () => '0xlanded' },
      prove: jest.fn()
    }));
    const apply = jest.fn(async () => {
      throw new Error('note update failed');
    });
    G.__off.guardianSubmitProven = jest.fn(async () => ({ apply }));
    // The store's account already moved to the post-transaction state.
    G.__off.clientAccountsGet = jest.fn(async () => ({ to_commitment: () => ({ toHex: () => '0xfinal' }) }));
    const sendResponse = jest.fn();

    callGuardianPipeline(sendResponse);
    await waitForReply(sendResponse);

    expect(apply).toHaveBeenCalledTimes(1);
    expect(sendResponse.mock.calls[0][0]).toMatchObject({
      ok: false,
      errorCode: 'ApplyTransactionAfterSubmitFailed'
    });
  });

  it('guardianPipeline: an apply whose hold is evicted after the first failure is not applied again (#1233)', async () => {
    // The eviction settles the reply with the waiter's poison first, so only the abandoned dispatch
    // shows the wrap. The store still holds the initial account: only the hold check stops a retry.
    await loadModule();
    const { isApplyAfterSubmitError } = await import('lib/miden/sdk/sdk-error-code');
    const miden = jest.requireMock<
      typeof import('lib/miden/sdk/miden-client') & {
        __evictHolder: () => void;
        __lastRunning: () => Promise<unknown> | null;
      }
    >('lib/miden/sdk/miden-client');
    G.__off.guardianExecuteRequest = jest.fn(async () => ({
      result: retryableResult(),
      id: { toHex: () => '0xlanded' },
      prove: jest.fn()
    }));
    let dispatch: Promise<unknown> | null = null;
    const apply = jest
      .fn(async () => {})
      .mockImplementationOnce(async () => {
        dispatch = miden.__lastRunning();
        miden.__evictHolder();
        throw new Error('IndexedDB transaction aborted');
      });
    G.__off.guardianSubmitProven = jest.fn(async () => ({ apply }));
    G.__off.clientAccountsGet = jest.fn(async () => ({ to_commitment: () => ({ toHex: () => '0xinitial' }) }));
    const sendResponse = jest.fn();

    callGuardianPipeline(sendResponse);
    await waitForReply(sendResponse);
    const abandoned = await Promise.resolve(dispatch).catch((caught: unknown) => caught);

    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: false, errorName: 'WasmClientPoisonedError' });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(G.__off.clientAccountsGet).not.toHaveBeenCalled();
    expect(isApplyAfterSubmitError(abandoned)).toBe(true);
  });

  it('guardianPipeline: an apply that keeps failing replies with the landed transaction id beside its code (#1233)', async () => {
    await loadModule();
    G.__off.guardianExecuteRequest = jest.fn(async () => ({
      result: retryableResult(),
      id: { toHex: () => '0xlanded' },
      prove: jest.fn()
    }));
    G.__off.guardianSubmitProven = jest.fn(async () => ({
      apply: jest.fn(async () => {
        throw new Error('QuotaExceededError');
      })
    }));
    const sendResponse = jest.fn();

    callGuardianPipeline(sendResponse);
    await waitForReply(sendResponse);

    const reply = sendResponse.mock.calls[0][0];
    expect(reply).toMatchObject({
      ok: false,
      errorCode: 'ApplyTransactionAfterSubmitFailed',
      errorLanded: { transactionId: '0xlanded' }
    });
    expect(reply).not.toHaveProperty('errorTransactionId');
    expect(reply).not.toHaveProperty('errorPrivateOutputNotes');
  });

  it('guardianPipeline: a landed failure replies with its private output note count (#1233)', async () => {
    await loadModule();
    const { ApplyAfterSubmitError } = await import('lib/miden/sdk/sdk-error-code');
    G.__off.guardianExecuteRequest = jest.fn(async () => {
      throw new ApplyAfterSubmitError(new Error('QuotaExceededError'), {
        transactionId: '0xlanded',
        privateOutputNotes: 2
      });
    });
    const sendResponse = jest.fn();

    callGuardianPipeline(sendResponse);
    await waitForReply(sendResponse);

    const reply = sendResponse.mock.calls[0][0];
    expect(reply).toMatchObject({
      ok: false,
      errorCode: 'ApplyTransactionAfterSubmitFailed',
      errorLanded: { transactionId: '0xlanded', privateOutputNotes: 2 }
    });
    expect(reply).not.toHaveProperty('errorTransactionId');
    expect(reply).not.toHaveProperty('errorPrivateOutputNotes');
  });

  it('guardianPipeline: a landed failure replies with its order id as a JSON-safe string', async () => {
    await loadModule();
    const { ApplyAfterSubmitError } = await import('lib/miden/sdk/sdk-error-code');
    const orderNoteId = `0x${'ab'.repeat(32)}`;
    G.__off.guardianExecuteRequest = jest.fn(async () => {
      throw new ApplyAfterSubmitError(new Error('QuotaExceededError'), {
        transactionId: '0xlanded',
        orderId: '42',
        orderNoteId
      });
    });
    const sendResponse = jest.fn();

    callGuardianPipeline(sendResponse);
    await waitForReply(sendResponse);

    const reply = sendResponse.mock.calls[0][0];
    expect(reply.errorLanded).toEqual({ transactionId: '0xlanded', orderId: '42', orderNoteId });
    expect(() => JSON.stringify(reply)).not.toThrow();
  });

  it('guardianPipeline: the executeRequest keystore sign reverses to the SW via OFFSCREEN_SIGN_REQUEST tagged with the op_id', async () => {
    await loadModule();
    let signatureSeen: Uint8Array | null = null;
    G.__off.guardianExecuteRequest = jest.fn(async () => {
      const signCb = G.__off.createOptions[0].signCallback;
      signatureSeen = await signCb(new Uint8Array([1, 2]), new Uint8Array([3, 4]));
      return {
        result: { serialize: () => new Uint8Array([55, 66, 77]) },
        id: { toHex: () => 'h' },
        prove: async () => ({ submit: async () => ({ apply: async () => {} }) })
      };
    });
    let signReq: any = null;
    G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
      if (m?.type === OFFSCREEN_SIGN_REQUEST) {
        signReq = m;
        return { ok: true, sign_id: m.sign_id, signatureB64: Buffer.from([7, 7]).toString('base64') };
      }
      return m?.type === OFFSCREEN_SUBMIT_GATE ? { ok: true } : undefined;
    });

    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-gsign',
        method: 'guardianPipeline',
        argsB64: [encodeArg('acc'), encodeArg(new Uint8Array([1])), encodeArg(false)]
      }),
      {},
      sendResponse
    );
    await flush();

    // The mid-execute sign reversed to the SW over the EXISTING channel, tagged
    // with the guardian op's ambient id — no new IPC channel.
    expect(signReq).not.toBeNull();
    expect(signReq.type).toBe(OFFSCREEN_SIGN_REQUEST);
    expect(signReq.op_id).toBe('op-gsign');
    expect(Array.from(Buffer.from(signReq.publicKeyB64, 'base64'))).toEqual([1, 2]);
    expect(Array.from(signatureSeen!)).toEqual([7, 7]);
    expect(sendResponse.mock.calls[0][0].ok).toBe(true);
  });

  // PR #524 × slice 6a. Guardian is the wallet's DEFAULT account type, so the leaf
  // that runs here must stamp the same three boundaries `runGuardianPipeline`
  // stamps SW-inline — otherwise the default send flow renders a blank duration on
  // every step (and the step highlight never reaches `submitting`) on the one build
  // that defaults the flag ON. Unlike the send dispatch, no SDK `onStage` hook is
  // involved: this pipeline drives the raw transactions API, so it posts the stamps
  // itself, and the assertion is on the INTERLEAVING with execute / prove / submit.
  it('guardianPipeline marks the same three boundaries the inline pipeline stamps, the submit through its gate', async () => {
    await loadModule();
    const timeline: string[] = [];
    G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
      if (m?.type === 'OFFSCREEN_STAGE_EVENT') timeline.push(`stage:${m.stage}|${m.target}|${m.op_id}`);
      if (m?.type === OFFSCREEN_SUBMIT_GATE) {
        timeline.push(`gate|${m.target}|${m.op_id}`);
        return { ok: true };
      }
      return undefined;
    });
    G.__off.guardianExecuteRequest = jest.fn(async () => {
      timeline.push('executeRequest');
      return { result: { serialize: () => new Uint8Array([55, 66, 77]) }, id: { toHex: () => 'h' } };
    });
    mockProveTransport.prove.mockImplementationOnce(async () => {
      timeline.push('worker prove');
      return { proven: new Uint8Array([1]), durationMs: 1 };
    });
    G.__off.guardianSubmitProven = jest.fn(async () => {
      timeline.push('submitProven');
      return { apply: async () => timeline.push('apply') };
    });

    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-gstage',
        method: 'guardianPipeline',
        argsB64: [encodeArg('acc'), encodeArg(new Uint8Array([1])), encodeArg(false)]
      }),
      {},
      sendResponse
    );
    await flush();

    // Each stamp precedes the step it opens, every stamp is SW-targeted (so this
    // doc's own `target === 'offscreen'` listener can never pick it back up) and
    // carries THIS op's ambient id.
    expect(timeline).toEqual([
      'stage:executing|sw|op-gstage',
      'executeRequest',
      'stage:proving|sw|op-gstage',
      'worker prove',
      'gate|sw|op-gstage',
      'submitProven',
      'apply'
    ]);
    expect(sendResponse.mock.calls[0][0].ok).toBe(true);
  });

  // The settled guard in `postStageEvent`. The stamp is addressed correctly — it
  // carries the id of the dispatch that fired it — but it is about a step whose
  // outcome the SW already has, and replaying it would rewind that row's stage
  // (or, for 'submitting', re-arm may-have-submitted on a row already
  // adjudicated). Deliberately NOT the loud failure the sign stub raises for a
  // missing id: a stamp is telemetry, a signature is the transaction.
  it('a stage stamp fired after its dispatch settled is dropped, not posted', async () => {
    await loadModule();
    // Capture the `onStage` hook the send dispatch hands the client, then let the
    // op finish — which clears the ambient op_id back to null.
    let capturedOnStage: ((s: string) => void) | undefined;
    G.__off.clientSendTransaction = jest.fn(async (_tx: unknown, onStage?: (s: string) => void) => {
      capturedOnStage = onStage;
      return { serialize: () => new Uint8Array([11, 22, 33]) };
    });
    const sendResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-settled',
        method: 'sendTransaction',
        argsB64: [encodeArg({ accountId: 'a', amount: '1', extraInputs: {} })]
      }),
      {},
      sendResponse
    );
    await flush();
    expect(sendResponse.mock.calls[0][0].ok).toBe(true);

    // Now fire a late stamp, outside any op.
    const posted: any[] = [];
    G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
      posted.push(m);
      return undefined;
    });
    expect(() => capturedOnStage!('proving')).not.toThrow();
    await flush();

    // Nothing crossed the bus — in particular nothing addressed to a row the SW
    // has already been told the outcome of.
    expect(posted).toEqual([]);
  });

  // The other half of the same rule (issue #775): a dispatch that is STILL
  // RUNNING keeps stamping, and does so under its OWN id even after a successor
  // has taken over the ambient one. Reading the ambient id at post time is what
  // put an evicted send's 'submitting' stamp on the successor's row — and
  // `stageStampFor` turns that into `markMayHaveSubmitted`, so the wallet
  // refused to retry a send that had never been broadcast.
  it('a still-running evicted dispatch stamps under its own op_id, not the successor ambient one', async () => {
    await loadModule();
    // AFTER loadModule: it resets the module registry, so an earlier import
    // would hand back a different mock instance with its own lock state.
    const miden: any = await import('lib/miden/sdk/miden-client');
    const posted: any[] = [];
    G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
      if (m?.type === 'OFFSCREEN_STAGE_EVENT') posted.push(`stage:${m.stage}|${m.op_id}`);
      if (m?.type === 'OFFSCREEN_SUBMIT_GATE') posted.push(`gate:${m.op_id}`);
      return undefined;
    });

    // The first send parks mid-flight, holding its onStage hook.
    let capturedOnStage: ((s: string) => Promise<void> | void) | undefined;
    let releaseFirst!: () => void;
    const firstParked = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    G.__off.clientSendTransaction = jest.fn(async (_tx: unknown, onStage?: (s: string) => void) => {
      capturedOnStage = onStage;
      await firstParked;
      return { serialize: () => new Uint8Array([1]) };
    });
    const firstResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-displaced',
        method: 'sendTransaction',
        argsB64: [encodeArg({ accountId: 'a', amount: '1', extraInputs: {} })]
      }),
      {},
      firstResponse
    );
    await flush();

    // Recovery evicts it: the waiter fails and the mutex frees, but the send is
    // still in there, still holding an onStage hook.
    miden.__evictHolder();
    await flush();
    expect(firstResponse.mock.calls[0][0].ok).toBe(false);

    // The successor now owns the lock and the ambient id.
    let finishSuccessor!: (result: unknown) => void;
    G.__off.clientSendTransaction = jest.fn(
      () =>
        new Promise(resolve => {
          finishSuccessor = resolve;
        })
    );
    const secondResponse = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-successor',
        method: 'sendTransaction',
        argsB64: [encodeArg({ accountId: 'a', amount: '1', extraInputs: {} })],
        submitGated: true
      }),
      {},
      secondResponse
    );
    await flush();

    // Un-gated op-displaced posts a fire-and-forget stage event under its own op_id (not the successor's).
    await expect(Promise.resolve(capturedOnStage!('submitting'))).resolves.toBeUndefined();
    await flush();

    expect(posted).toEqual(['stage:submitting|op-displaced']);

    releaseFirst();
    finishSuccessor({ serialize: () => new Uint8Array([2]) });
    await flush();
    expect(secondResponse.mock.calls[0][0].ok).toBe(true);
  });
});

// --- The network this realm runs on comes from the service worker (#1482) ---
//
// An offscreen document has no chrome.storage, so it cannot load the endpoint override
// the way the SW and the page do. The SW sends its endpoint state with every call and
// with OFFSCREEN_RELOAD_ENDPOINTS; these run on the REAL effective-endpoints module, with
// every storage call rejecting as it does in the real document.
describe('offscreen/main - the network comes from the service worker (#1482)', () => {
  // The realm's own effective-endpoints, which everything here but the client reads too
  // (bech32 prefixes, the native-asset scope). Required lazily: loading it pulls the SDK mock,
  // which reads the per-test control object.
  const realm = () => jest.requireActual('lib/miden-chain/effective-endpoints');
  const mainnet = () => ({ override: realm().buildNetworkChoiceOverride('mainnet'), feeFaucetId: '0xmainfee' });
  const custom = () => ({
    override: { ...realm().buildDefaultOverrideFor('devnet'), rpcUrl: 'https://custom.example/rpc' },
    feeFaucetId: '0xcustomfee'
  });
  const MAINNET_BUILD = {
    network: 'mainnet',
    rpcUrl: 'https://rpc.mainnet.miden.io',
    proverUrl: 'https://tx-prover.mainnet.miden.io',
    noteTransportUrl: 'https://transport.mainnet.miden.io',
    feeFaucetId: '0xmainfee'
  };

  const callReq = (endpoints: unknown, op_id = 'op-network') => ({
    target: 'offscreen',
    type: 'OFFSCREEN_CALL',
    op_id,
    method: 'getAccount',
    deadline_ms: 1000,
    argsB64: [encodeArg('acc')],
    endpoints
  });
  const call = async (endpoints: unknown, op_id?: string) => {
    const reply = jest.fn();
    capturedListener!(callReq(endpoints, op_id), {}, reply);
    await flush();
    return reply.mock.calls[0]?.[0];
  };
  const reload = async (endpoints?: unknown, recoveryUsesCedarStore?: boolean) => {
    const ack = jest.fn();
    const ret = capturedListener!(
      {
        target: 'offscreen',
        type: 'OFFSCREEN_RELOAD_ENDPOINTS',
        ...(endpoints ? { endpoints } : {}),
        ...(recoveryUsesCedarStore === undefined ? {} : { recoveryUsesCedarStore })
      },
      {},
      ack
    );
    expect(ret).toBe(true);
    await flush();
    return ack.mock.calls[0]?.[0];
  };

  it('builds the client on the network the call carries, though this realm cannot read storage', async () => {
    await loadModule();
    expect((await call(mainnet())).ok).toBe(true);

    expect(G.__off.createEndpoints).toEqual([MAINNET_BUILD]);
    expect(realm().getEffectiveNetworkName()).toBe('mainnet');
    expect(G.__off.storageCalls).toBe(0);
  });

  it('adopts the verified recovery store before its next same-endpoint client build', async () => {
    await loadModule();
    G.__off.useSdkRecoveryStore = jest.fn();
    expect((await call(mainnet())).ok).toBe(true);
    expect(G.__off.createOptions).toHaveLength(1);

    expect(await reload(mainnet(), false)).toEqual({ ok: true });
    expect(G.__off.useSdkRecoveryStore).toHaveBeenCalledWith(MAINNET_BUILD.rpcUrl, false);
    expect((await call(mainnet())).ok).toBe(true);
    expect(G.__off.createOptions).toHaveLength(2);
  });

  it('refuses a call that carries no network state, and builds no client', async () => {
    await loadModule();
    const { endpoints: _none, ...bare } = callReq(undefined);
    const reply = jest.fn();
    capturedListener!(bare, {}, reply);
    await flush();

    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply.mock.calls[0][0]).toMatchObject({ ok: false, op_id: 'op-network', errorBeforeSubmit: true });
    expect(reply.mock.calls[0][0].error).toContain("call 'getAccount' carries no network state");
    expect(G.__off.createOptions).toHaveLength(0);
    expect(G.__off.clientGetAccount).not.toHaveBeenCalled();
  });

  it('rebuilds the client when a call carries another state, and reuses it for the same one', async () => {
    await loadModule();
    expect((await call(mainnet(), 'op-1')).ok).toBe(true);
    // An equal state in a fresh object, as every message delivers it.
    expect((await call(mainnet(), 'op-2')).ok).toBe(true);
    expect(G.__off.createEndpoints).toEqual([MAINNET_BUILD]);

    expect((await call(custom(), 'op-3')).ok).toBe(true);
    expect(G.__off.createEndpoints).toHaveLength(2);
    expect(G.__off.createEndpoints[1]).toMatchObject({
      network: 'devnet',
      rpcUrl: 'https://custom.example/rpc',
      feeFaucetId: '0xcustomfee'
    });
  });

  // Adopted on receipt, so the service worker's latest message wins in send order even on a cold document.
  it('a reload sent after a call wins when the call arrived while init was still pending', async () => {
    let finishInit!: () => void;
    G.__off.getWasmOrThrow = jest.fn(
      () =>
        new Promise<void>(resolve => {
          finishInit = resolve;
        })
    );
    await loadModule();
    const reply = jest.fn();
    capturedListener!(callReq(mainnet()), {}, reply);
    await flush();
    expect(await reload(custom())).toEqual({ ok: true });

    finishInit();
    await flush();
    expect(reply.mock.calls[0]?.[0]?.ok).toBe(true);
    expect(G.__off.createEndpoints).toEqual([
      expect.objectContaining({ rpcUrl: 'https://custom.example/rpc', feeFaucetId: '0xcustomfee' })
    ]);
  });

  it('a reload with state adopts it and drops the client', async () => {
    await loadModule();
    expect((await call(mainnet())).ok).toBe(true);

    expect(await reload(custom())).toEqual({ ok: true });
    expect(realm().getEffectiveRpcUrl()).toBe('https://custom.example/rpc');
    expect(realm().getEffectiveFeeFaucetId()).toBe('0xcustomfee');
    expect(G.__off.createEndpoints).toHaveLength(1);
    expect((await call(custom())).ok).toBe(true);
    expect(G.__off.createEndpoints).toHaveLength(2);
    expect(G.__off.createEndpoints[1].rpcUrl).toBe('https://custom.example/rpc');

    // The same state again still drops the client it was just rebuilt on: seed removal discards it this way.
    expect(await reload(custom())).toEqual({ ok: true });
    expect((await call(custom())).ok).toBe(true);
    expect(G.__off.createEndpoints).toHaveLength(3);
    expect(G.__off.createEndpoints[2].rpcUrl).toBe('https://custom.example/rpc');
  });

  it('refuses a reload without state, keeping the adopted state and the client', async () => {
    await loadModule();
    expect((await call(custom())).ok).toBe(true);

    const ack = await reload();
    expect(ack).toMatchObject({ ok: false });
    expect(ack.error).toContain('carries no network state');
    expect(realm().getEffectiveRpcUrl()).toBe('https://custom.example/rpc');
    expect((await call(custom())).ok).toBe(true);
    expect(G.__off.createEndpoints).toHaveLength(1);
  });

  it('a reload is answered ok:false, never dropped, when adopting its state throws', async () => {
    await loadModule();
    expect((await call(custom())).ok).toBe(true);
    const unreadable = {
      override: Object.defineProperty({ ...custom().override }, 'rpcUrl', {
        enumerable: true,
        get() {
          throw new Error('unreadable state');
        }
      }),
      feeFaucetId: '0xcustomfee'
    };

    expect(await reload(unreadable)).toEqual({ ok: false, error: 'unreadable state' });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('endpoint reload failed'), expect.any(Error));
  });
});

// The SW sends OFFSCREEN_RELOAD_ENDPOINTS, carrying its endpoint state, when the saved override
// changes and when seed removal discards the client: its own resetMidenClient() reaches only the
// SW realm, while flag-on it is the client HERE that talks to the node.
describe('offscreen/main - OFFSCREEN_RELOAD_ENDPOINTS (endpoint overrides)', () => {
  const callReq = (extra: Record<string, unknown>) => ({
    target: 'offscreen',
    type: 'OFFSCREEN_CALL',
    op_id: 'op-endpoints',
    deadline_ms: 1000,
    argsB64: [],
    endpoints: SW_ENDPOINTS,
    ...extra
  });
  const reloadReq = { target: 'offscreen', type: 'OFFSCREEN_RELOAD_ENDPOINTS', endpoints: SW_ENDPOINTS };

  it('refuses a queued recovery import across a same-endpoint reload', async () => {
    await loadModule();
    let finishRead!: (account: { serialize: () => Uint8Array }) => void;
    G.__off.clientGetAccount.mockReturnValueOnce(
      new Promise(resolve => {
        finishRead = resolve;
      })
    );

    const read = jest.fn();
    capturedListener!(callReq({ op_id: 'op-read', method: 'getAccount', argsB64: [encodeArg('acc')] }), {}, read);
    await flush();
    expect(G.__off.clientGetAccount).toHaveBeenCalledWith('acc');

    const imported = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-recovery',
        method: 'importRecoveryNoteFiles',
        argsB64: [encodeArg([Buffer.from([4]).toString('base64')])]
      }),
      {},
      imported
    );
    await flush();

    const ack = jest.fn();
    capturedListener!(reloadReq, {}, ack);
    await flush();
    expect(ack).toHaveBeenCalledWith({ ok: true });

    finishRead({ serialize: () => new Uint8Array([1]) });
    await flush();

    expect(read).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
    expect(G.__off.clientImportRecoveryNoteFiles).not.toHaveBeenCalled();
    expect(imported).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, errorName: 'RecoveryContextReplacedError' })
    );
  });

  it('refuses a queued recovery import across a different endpoint', async () => {
    await loadModule();
    const other = {
      override: {
        ...jest.requireActual('lib/miden-chain/effective-endpoints').buildDefaultOverrideFor('devnet'),
        rpcUrl: 'https://other.example/rpc'
      },
      feeFaucetId: undefined
    };
    let finishRead!: (account: { serialize: () => Uint8Array }) => void;
    G.__off.clientGetAccount.mockReturnValueOnce(
      new Promise(resolve => {
        finishRead = resolve;
      })
    );

    const read = jest.fn();
    capturedListener!(callReq({ op_id: 'op-read', method: 'getAccount', argsB64: [encodeArg('acc')] }), {}, read);
    await flush();

    const imported = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-recovery',
        method: 'importRecoveryNoteFiles',
        argsB64: [encodeArg([Buffer.from([4]).toString('base64')])]
      }),
      {},
      imported
    );
    await flush();

    const ack = jest.fn();
    capturedListener!({ ...reloadReq, endpoints: other }, {}, ack);
    await flush();
    expect(ack).toHaveBeenCalledWith({ ok: true });

    finishRead({ serialize: () => new Uint8Array([1]) });
    await flush();

    expect(G.__off.clientImportRecoveryNoteFiles).not.toHaveBeenCalled();
    expect(imported).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, errorName: 'RecoveryContextReplacedError' })
    );
  });

  it.each(['same', 'different'] as const)(
    'refuses a recovery import whose client build is crossed by a %s-endpoint reload',
    async which => {
      await loadModule();
      const endpoints =
        which === 'same'
          ? SW_ENDPOINTS
          : {
              override: {
                ...jest.requireActual('lib/miden-chain/effective-endpoints').buildDefaultOverrideFor('devnet'),
                rpcUrl: 'https://other.example/rpc'
              },
              feeFaucetId: undefined
            };
      let finishCreate!: (client: { markPoisoned: () => void; importRecoveryNoteFiles: jest.Mock }) => void;
      G.__off.getMidenClient.mockReturnValueOnce(
        new Promise(resolve => {
          finishCreate = resolve;
        })
      );

      const imported = jest.fn();
      capturedListener!(
        callReq({
          op_id: 'op-recovery',
          method: 'importRecoveryNoteFiles',
          argsB64: [encodeArg([Buffer.from([4]).toString('base64')])]
        }),
        {},
        imported
      );
      await flush();
      expect(G.__off.getMidenClient).toHaveBeenCalled();

      const ack = jest.fn();
      capturedListener!({ ...reloadReq, endpoints }, {}, ack);
      await flush();
      expect(ack).toHaveBeenCalledWith({ ok: true });

      finishCreate({
        markPoisoned: () => {},
        importRecoveryNoteFiles: G.__off.clientImportRecoveryNoteFiles
      });
      await flush();

      expect(G.__off.clientImportRecoveryNoteFiles).not.toHaveBeenCalled();
      expect(imported).toHaveBeenCalledWith(
        expect.objectContaining({ ok: false, errorName: 'RecoveryContextReplacedError' })
      );
    }
  );

  const askForRecoveryImport = () => {
    const reply = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-recovery-start',
        method: 'importRecoveryNoteFiles',
        argsB64: [encodeArg([Buffer.from([4]).toString('base64')])]
      }),
      {},
      reply
    );
    return reply;
  };

  const mockStartReply = (reply: () => Promise<unknown>) =>
    G.chrome.runtime.sendMessage.mockImplementation((message?: { type?: string }) =>
      message?.type === OFFSCREEN_OP_STARTED ? reply() : Promise.resolve(undefined)
    );

  it.each([
    ['missing', () => Promise.resolve(undefined)],
    ['denied', () => Promise.resolve({ ok: false })],
    ['extra field', () => Promise.resolve({ ok: true, generation: 'gen-1' })],
    ['wrong type', () => Promise.resolve({ ok: 'true' })],
    ['null', () => Promise.resolve(null)],
    ['rejected', () => Promise.reject(new Error('port closed'))]
  ] as const)('skips recovery import on a %s start acknowledgement', async (_name, reply) => {
    await loadModule();
    mockStartReply(reply);
    const imported = askForRecoveryImport();
    await flush();

    expect(G.__off.clientImportRecoveryNoteFiles).not.toHaveBeenCalled();
    expect(imported).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, errorName: 'RecoveryContextReplacedError' })
    );
  });

  it('takes one shared storage turn for a successful mocked recovery import', async () => {
    await loadModule();
    const { withWalletRecoveryLifetime } = await import('lib/miden/guardian/history-storage');
    mockStartReply(() => Promise.resolve({ ok: true }));
    const imported = askForRecoveryImport();
    await flush();

    expect(imported).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
    expect(withWalletRecoveryLifetime).toHaveBeenCalledTimes(1);
    expect(withWalletRecoveryLifetime).toHaveBeenCalledWith(expect.any(Function), expect.any(Promise));
  });

  it('releases the recovery lifetime turn when a hanging recovery import hold is evicted', async () => {
    await loadModule();
    const { withWalletRecoveryLifetime } = await import('lib/miden/guardian/history-storage');
    const miden: any = await import('lib/miden/sdk/miden-client');
    mockStartReply(() => Promise.resolve({ ok: true }));
    G.__off.clientImportRecoveryNoteFiles.mockImplementationOnce(() => new Promise(() => {}));

    const imported = askForRecoveryImport();
    await flush();
    expect(G.__off.clientImportRecoveryNoteFiles).toHaveBeenCalledTimes(1);

    miden.__evictHolder();
    await flush();
    expect(imported).toHaveBeenCalledWith(expect.objectContaining({ ok: false, errorName: 'WasmClientPoisonedError' }));

    let nextTurnRan = false;
    void withWalletRecoveryLifetime(async () => {
      nextTurnRan = true;
    });
    await flush();
    expect(nextTurnRan).toBe(true);
  });

  it('normalizes a synchronous recovery import start-signal throw', async () => {
    await loadModule();
    mockStartReply(() => {
      throw new Error('port closed');
    });
    const imported = askForRecoveryImport();
    await flush();

    expect(G.__off.clientImportRecoveryNoteFiles).not.toHaveBeenCalled();
    expect(imported).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, errorName: 'RecoveryContextReplacedError' })
    );
  });

  it.each(['reload', 'successor lock'] as const)(
    'skips recovery import after a %s while the start acknowledgement is pending',
    async interruption => {
      await loadModule();
      let acknowledge!: (reply: { ok: true }) => void;
      mockStartReply(
        () =>
          new Promise(resolve => {
            acknowledge = resolve;
          })
      );
      const imported = askForRecoveryImport();
      await flush();

      expect(acknowledge).toBeDefined();
      expect(G.__off.clientImportRecoveryNoteFiles).not.toHaveBeenCalled();
      const miden = jest.requireMock('lib/miden/sdk/miden-client');
      const currentHold = miden.getCurrentWasmLockHold;
      const reply = jest.fn();
      try {
        if (interruption === 'reload') {
          capturedListener!(reloadReq, {}, reply);
          await flush();
        } else {
          miden.getCurrentWasmLockHold = () => ({ mock: 'successor' });
        }
        expect(reply.mock.calls).toEqual(interruption === 'reload' ? [[{ ok: true }]] : []);
        acknowledge({ ok: true });
        await flush();

        expect(G.__off.clientImportRecoveryNoteFiles).not.toHaveBeenCalled();
        expect(imported).toHaveBeenCalledWith(
          expect.objectContaining({
            ok: false,
            errorName: interruption === 'reload' ? 'RecoveryContextReplacedError' : 'WasmClientPoisonedError'
          })
        );
      } finally {
        miden.getCurrentWasmLockHold = currentHold;
      }
    }
  );

  it('reports WasmClientPoisonedError when a successor lock takes over before start acknowledgement rejects', async () => {
    await loadModule();
    let rejectAck!: (error: Error) => void;
    mockStartReply(
      () =>
        new Promise((_, reject) => {
          rejectAck = reject;
        })
    );
    const imported = askForRecoveryImport();
    await flush();

    expect(rejectAck).toBeDefined();
    expect(G.__off.clientImportRecoveryNoteFiles).not.toHaveBeenCalled();
    const miden = jest.requireMock('lib/miden/sdk/miden-client');
    const currentHold = miden.getCurrentWasmLockHold;
    try {
      miden.getCurrentWasmLockHold = () => ({ mock: 'successor' });
      rejectAck(new Error('port closed'));
      await flush();

      expect(G.__off.clientImportRecoveryNoteFiles).not.toHaveBeenCalled();
      expect(imported).toHaveBeenCalledWith(
        expect.objectContaining({ ok: false, errorName: 'WasmClientPoisonedError' })
      );
    } finally {
      miden.getCurrentWasmLockHold = currentHold;
    }
  });

  it('allows an ordinary read when its start-signal promise rejects', async () => {
    await loadModule();
    mockStartReply(() => Promise.reject(new Error('port closed')));
    const reply = jest.fn();
    capturedListener!(callReq({ method: 'getAccount', argsB64: [encodeArg('acc')] }), {}, reply);
    await flush();

    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
  });

  it('finishes an import already inside the client after a reload', async () => {
    await loadModule();
    let finishImport!: (result: { imported: number; failures: number }) => void;
    G.__off.clientImportRecoveryNoteFiles.mockReturnValueOnce(
      new Promise(resolve => {
        finishImport = resolve;
      })
    );

    const imported = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-recovery',
        method: 'importRecoveryNoteFiles',
        argsB64: [encodeArg([Buffer.from([4]).toString('base64')])]
      }),
      {},
      imported
    );
    await flush();
    expect(G.__off.clientImportRecoveryNoteFiles).toHaveBeenCalledTimes(1);
    expect(imported).not.toHaveBeenCalled();

    const ack = jest.fn();
    capturedListener!(reloadReq, {}, ack);
    await flush();
    expect(ack).toHaveBeenCalledWith({ ok: true });
    expect(imported).not.toHaveBeenCalled();

    finishImport({ imported: 2, failures: 0 });
    await flush();

    expect(imported).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
  });

  it('leaves an in-flight write untouched — it finishes on the client it already captured', async () => {
    await loadModule();
    let finishWrite!: (result: unknown) => void;
    G.__off.clientConsumeNoteId = jest.fn(
      () =>
        new Promise(resolve => {
          finishWrite = resolve;
        })
    );

    const write = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-write',
        method: 'consumeNoteId',
        argsB64: [encodeArg({ accountId: 'acc', noteId: 'n', noteIds: ['n'] })]
      }),
      {},
      write
    );
    await flush();
    expect(G.__off.createOptions).toHaveLength(1);
    expect(write).not.toHaveBeenCalled();

    const ack = jest.fn();
    capturedListener!(reloadReq, {}, ack);
    await flush();

    // The reload acknowledged WITHOUT waiting on the write (it takes no WASM lock)
    // and without disturbing it: still in flight, still one client.
    expect(ack).toHaveBeenCalledWith({ ok: true });
    expect(write).not.toHaveBeenCalled();
    expect(G.__off.createOptions).toHaveLength(1);

    finishWrite({ serialize: () => new Uint8Array([77, 88, 99]) });
    await flush();
    const resp = write.mock.calls[0][0];
    expect(resp.ok).toBe(true);
    expect(Array.from(Buffer.from(resp.resultB64, 'base64'))).toEqual([77, 88, 99]);
  });
});

// --- Lock recovery in THIS realm (issue #775) -------------------------------
//
// `disposeAllInstances()` reaches only `midenClientSingleton`, which this realm
// deliberately does not use — so recovery fires a realm-local hook and main.ts
// is what makes it mean anything here. This is the realm the recorded trap
// happened in, so each strand of that hook gets its own test.
describe('offscreen/main — WASM lock recovery hook', () => {
  const firePoisoned = () => {
    for (const listener of G.__off.poisonedListeners ?? []) listener();
  };

  const callReq = (extra: Record<string, unknown>) => ({
    target: 'offscreen',
    type: 'OFFSCREEN_CALL',
    op_id: 'op-1',
    method: 'getAccount',
    argsB64: [encodeArg('acc')],
    endpoints: SW_ENDPOINTS,
    ...extra
  });

  it('registers the hook at module load', async () => {
    await loadModule();
    expect(G.__off.poisonedListeners).toHaveLength(1);
  });

  it('drops the client so the next call rebuilds, and MARKS the displaced one poisoned', async () => {
    await loadModule();
    const r1 = jest.fn();
    capturedListener!(callReq({}), {}, r1);
    await flush();
    expect(G.__off.createOptions).toHaveLength(1);

    firePoisoned();
    await flush();

    // Marking is what keeps the client's own corpse guards live for a flow that
    // already holds it: dropping the module reference hides the client from the
    // next caller but leaves an evicted dispatch looking like a healthy owner,
    // free to release the successor's mutex or pause its watchdog.
    expect(G.__off.clientMarkPoisoned).toHaveBeenCalledTimes(1);

    const r2 = jest.fn();
    capturedListener!(callReq({ op_id: 'op-2' }), {}, r2);
    await flush();
    expect(r2.mock.calls[0][0].ok).toBe(true);
    expect(G.__off.createOptions).toHaveLength(2);
    expect(G.__off.createOptions[1].useWorker).toBe(false);
  });

  it('leaves the prove worker alone: an OFFSCREEN_PROVE after a poisoning still proves through it (#945)', async () => {
    await loadModule();
    const request = { target: 'offscreen', type: 'OFFSCREEN_PROVE', txResultB64: Buffer.from([9]).toString('base64') };
    const p1 = jest.fn();
    capturedListener!(request, {}, p1);
    await flush();
    expect(p1.mock.calls[0][0].ok).toBe(true);

    firePoisoned();
    await flush();

    const p2 = jest.fn();
    capturedListener!(request, {}, p2);
    await flush();
    expect(p2.mock.calls[0][0].ok).toBe(true);
    // The worker's WASM instance is separate, so a trap here does not abort it and
    // this realm builds no prover of its own.
    expect(mockProveTransport.prove).toHaveBeenCalledTimes(2);
    expect(mockProveTransport.prove.mock.calls.map(call => call[0])).toEqual([
      { txResult: new Uint8Array([9]) },
      { txResult: new Uint8Array([9]) }
    ]);
    expect(G.__off.webClientCtorCount).toBe(0);
  });

  it('a decode that retires its trapped client replies with the data error and the next call rebuilds', async () => {
    await loadModule();
    const r1 = jest.fn();
    capturedListener!(callReq({}), {}, r1);
    await flush();
    expect(G.__off.createOptions).toHaveLength(1);

    let passedHold: unknown;
    let liveHold: unknown;
    G.__off.clientDecodeGuardianHistory = jest.fn(async (_encoded: string, hold: unknown) => {
      passedHold = hold;
      liveHold = jest.requireMock('lib/miden/sdk/miden-client').getCurrentWasmLockHold();
      firePoisoned();
      throw new GuardianHistoryDataError('Guardian summary does not deserialize', {
        cause: new WebAssembly.RuntimeError('unreachable')
      });
    });
    const r2 = jest.fn();
    capturedListener!(
      callReq({ op_id: 'op-2', method: 'decodeGuardianHistory', argsB64: [encodeArg('summary')] }),
      {},
      r2
    );
    await flush();
    expect(r2.mock.calls[0][0]).toMatchObject({
      ok: false,
      errorName: 'GuardianHistoryDataError',
      error: 'Guardian summary does not deserialize'
    });
    expect(liveHold).toBeDefined();
    expect(passedHold).toBe(liveHold);
    expect(G.__off.clientMarkPoisoned).toHaveBeenCalledTimes(1);

    const r3 = jest.fn();
    capturedListener!(callReq({ op_id: 'op-3' }), {}, r3);
    await flush();
    expect(r3.mock.calls[0][0].ok).toBe(true);
    expect(G.__off.createOptions).toHaveLength(2);
    expect(G.__off.createOptions[1].useWorker).toBe(false);
  });

  it('a no-op fire (nothing built yet) neither logs nor breaks the next call', async () => {
    await loadModule();
    firePoisoned();
    await flush();
    expect(G.__off.clientMarkPoisoned).not.toHaveBeenCalled();

    const r = jest.fn();
    capturedListener!(callReq({}), {}, r);
    await flush();
    expect(r.mock.calls[0][0].ok).toBe(true);
  });

  it('a create in flight when the poisoning lands resolves to an ALREADY-marked client (#775 F-056)', async () => {
    await loadModule();
    const orderLog: string[] = [];
    G.__off.clientMarkPoisoned.mockImplementation(() => orderLog.push('marked'));
    G.__off.clientGetAccount.mockImplementation(async () => {
      orderLog.push('used');
      return undefined;
    });

    // Gate the create so the poisoning lands while it is in flight, with a
    // dispatch already awaiting the memoized promise.
    let releaseCreate!: (c: unknown) => void;
    const gate = new Promise<unknown>(resolve => {
      releaseCreate = resolve;
    });
    G.__off.getMidenClient.mockReturnValueOnce(gate);
    const r1 = jest.fn();
    capturedListener!(callReq({}), {}, r1);
    await flush();

    // What both replace paths do before notifying: bump the cross-module
    // generation, then fire the realm hook.
    const { bumpWasmClientGeneration } = require('lib/miden/sdk/wasm-client-poison');
    bumpWasmClientGeneration();
    firePoisoned();
    await flush();

    releaseCreate({
      markPoisoned: (...a: unknown[]) => G.__off.clientMarkPoisoned(...a),
      getAccount: (...a: unknown[]) => G.__off.clientGetAccount(...a)
    });
    await flush();

    // The awaiting dispatch is ahead of the poison hook's own late
    // `.then(markPoisoned)` in the microtask queue — the generation check
    // inside the create chain is what guarantees the mark lands FIRST.
    expect(orderLog[0]).toBe('marked');
    expect(orderLog).toContain('used');
    expect(r1.mock.calls[0][0].ok).toBe(true);
  });

  it('refuses a sign from the displaced client, even while a successor op makes the ambient id look valid', async () => {
    await loadModule();
    const signed: any[] = [];
    G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
      if (m?.type === OFFSCREEN_SIGN_REQUEST) {
        signed.push(m);
        return { ok: true, sign_id: m.sign_id, signatureB64: Buffer.from([7]).toString('base64') };
      }
      return undefined;
    });

    const r1 = jest.fn();
    capturedListener!(callReq({ op_id: 'op-corpse' }), {}, r1);
    await flush();
    const corpseSign = G.__off.createOptions[0].signCallback;

    firePoisoned();
    await flush();

    // A successor takes the lock and publishes ITS op_id as the ambient one, so
    // the corpse's sign can no longer be caught by the no-ambient-id guard —
    // the id it would read is real, just not its own.
    let finishSuccessor!: (result: unknown) => void;
    G.__off.clientConsumeNoteId = jest.fn(
      () =>
        new Promise(resolve => {
          finishSuccessor = resolve;
        })
    );
    const r2 = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-successor',
        method: 'consumeNoteId',
        argsB64: [encodeArg({ accountId: 'a', noteId: 'n', noteIds: ['n'] })]
      }),
      {},
      r2
    );
    await flush();

    await expect(corpseSign(new Uint8Array([1]), new Uint8Array([2]))).rejects.toThrow(
      'poisoned by WASM lock recovery'
    );
    // Nothing reversed to the SW: a signature tagged 'op-successor' would pause
    // that op's write deadline, and a failure would land a `locked` reason in its
    // slot for the SW to re-tag onto its error.
    expect(signed).toHaveLength(0);

    // The REBUILT client's sign is unaffected — the token is per client.
    const liveSign = G.__off.createOptions[1].signCallback;
    await expect(liveSign(new Uint8Array([3]), new Uint8Array([4]))).resolves.toEqual(new Uint8Array([7]));
    expect(signed).toHaveLength(1);
    expect(signed[0].op_id).toBe('op-successor');

    finishSuccessor({ serialize: () => new Uint8Array([5]) });
    await flush();
    expect(r2.mock.calls[0][0].ok).toBe(true);
  });

  it('does not let a late sign reply from an evicted op clobber a successor guardianPipeline signReason', async () => {
    await loadModule();
    const listener = capturedListener!;
    for (const lateReply of [
      { ok: false, reason: 'internal', error: 'late evicted fault' },
      { ok: true, signatureB64: Buffer.from([9]).toString('base64') }
    ]) {
      let resolveLateSign!: (resp: unknown) => void;
      let signCalls = 0;
      const previousExecute = G.__off.guardianExecuteRequest;
      const previousSendMessage = G.chrome.runtime.sendMessage;
      try {
        G.chrome.runtime.sendMessage = jest.fn(async (msg: { type?: string; sign_id?: string }) => {
          if (msg?.type === OFFSCREEN_SIGN_REQUEST) {
            signCalls += 1;
            if (signCalls === 1) {
              return new Promise(resolve => {
                resolveLateSign = resolve;
              });
            }
            return { ok: false, sign_id: msg.sign_id, error: 'vault locked', reason: 'locked' };
          }
          return msg?.type === OFFSCREEN_SUBMIT_GATE ? { ok: true } : undefined;
        });

        let releaseOpB!: () => void;
        const opBWait = new Promise<void>(resolve => {
          releaseOpB = resolve;
        });
        let execCalls = 0;
        G.__off.guardianExecuteRequest = jest.fn(async () => {
          execCalls += 1;
          if (execCalls === 1) {
            const signCb = G.__off.createOptions.at(-1).signCallback as (
              pk: Uint8Array,
              inp: Uint8Array
            ) => Promise<Uint8Array>;
            await signCb(new Uint8Array([1]), new Uint8Array([2])).catch(() => {});
            return {
              result: { serialize: () => new Uint8Array([1]) },
              id: { toHex: () => 'h' },
              prove: async () => ({ submit: async () => ({ apply: async () => {} }) })
            };
          }
          const liveSign = G.__off.createOptions.at(-1).signCallback as (
            pk: Uint8Array,
            inp: Uint8Array
          ) => Promise<Uint8Array>;
          try {
            await liveSign(new Uint8Array([1]), new Uint8Array([2]));
          } catch {
            await opBWait;
            // Throw immediately without re-signing so a clobbered lastSignFailure is never overwritten.
            throw new Error('sdk wrapped locked error');
          }
          throw new Error('expected sign rejection');
        });

        const { __evictHolder } = jest.requireMock('lib/miden/sdk/miden-client') as { __evictHolder: () => void };
        const req = callReq({
          op_id: 'op-shared-id',
          method: 'guardianPipeline',
          argsB64: [encodeArg('acct-1'), encodeArg(new Uint8Array([1, 2, 3])), encodeArg(true), encodeArg(null)]
        });
        const replyA = new Promise<Record<string, unknown>>(resolve => {
          listener(req, {}, resp => resolve(resp as Record<string, unknown>));
        });
        await flush();
        __evictHolder();
        firePoisoned();
        await flush();
        const opAResult = await replyA;
        expect(opAResult.ok).toBe(false);

        const replyB = new Promise<Record<string, unknown>>(resolve => {
          listener(req, {}, resp => resolve(resp as Record<string, unknown>));
        });
        await flush();
        resolveLateSign({ ...lateReply, sign_id: 's1' });
        await flush();
        releaseOpB();
        const opBResult = await replyB;
        expect(opBResult).toMatchObject({
          ok: false,
          errorOffscreenGuardian: {
            offscreenGuardianSubstep: 'execute_request',
            offscreenGuardianPass: 'initial',
            offscreenGuardianErrorClass: 'error',
            offscreenGuardianSignReason: 'locked',
            offscreenGuardianSubmitGateReason: 'none'
          }
        });
      } finally {
        G.__off.guardianExecuteRequest = previousExecute;
        G.chrome.runtime.sendMessage = previousSendMessage;
      }
    }

    // Separately verify op A's finally does not clear a same-op_id successor's ambient currentOpId.
    let resolveLateSign!: (resp: unknown) => void;
    let signCalls = 0;
    let secondSignErr: unknown;
    const previousExecute = G.__off.guardianExecuteRequest;
    const previousSendMessage = G.chrome.runtime.sendMessage;
    try {
      G.chrome.runtime.sendMessage = jest.fn(async (msg: { type?: string; sign_id?: string }) => {
        if (msg?.type === OFFSCREEN_SIGN_REQUEST) {
          signCalls += 1;
          if (signCalls === 1) {
            return new Promise(resolve => {
              resolveLateSign = resolve;
            });
          }
          return { ok: false, sign_id: msg.sign_id, error: 'vault locked', reason: 'locked' };
        }
        return msg?.type === OFFSCREEN_SUBMIT_GATE ? { ok: true } : undefined;
      });
      let releaseOpB!: () => void;
      const opBWait = new Promise<void>(resolve => {
        releaseOpB = resolve;
      });
      let execCalls = 0;
      G.__off.guardianExecuteRequest = jest.fn(async () => {
        execCalls += 1;
        const signCb = G.__off.createOptions.at(-1).signCallback as (
          pk: Uint8Array,
          inp: Uint8Array
        ) => Promise<Uint8Array>;
        if (execCalls === 1) {
          await signCb(new Uint8Array([1]), new Uint8Array([2])).catch(() => {});
          return {
            result: { serialize: () => new Uint8Array([1]) },
            id: { toHex: () => 'h' },
            prove: async () => ({ submit: async () => ({ apply: async () => {} }) })
          };
        }
        await opBWait;
        secondSignErr = await signCb(new Uint8Array([1]), new Uint8Array([2])).catch((err: unknown) => err);
        throw new Error('sdk wrapped locked error');
      });
      const { __evictHolder } = jest.requireMock('lib/miden/sdk/miden-client') as { __evictHolder: () => void };
      const req = callReq({
        op_id: 'op-shared-id',
        method: 'guardianPipeline',
        argsB64: [encodeArg('acct-1'), encodeArg(new Uint8Array([1, 2, 3])), encodeArg(true), encodeArg(null)]
      });
      const replyA = new Promise<Record<string, unknown>>(resolve => {
        listener(req, {}, resp => resolve(resp as Record<string, unknown>));
      });
      await flush();
      __evictHolder();
      firePoisoned();
      await flush();
      expect((await replyA).ok).toBe(false);
      const replyB = new Promise<Record<string, unknown>>(resolve => {
        listener(req, {}, resp => resolve(resp as Record<string, unknown>));
      });
      await flush();
      resolveLateSign({ ok: false, reason: 'internal', error: 'late evicted fault', sign_id: 's1' });
      await flush();
      releaseOpB();
      await replyB;
      expect(secondSignErr).toMatchObject({ message: expect.stringContaining('vault locked') });
    } finally {
      G.__off.guardianExecuteRequest = previousExecute;
      G.chrome.runtime.sendMessage = previousSendMessage;
    }
  });

  it('still answers the SW when the thrown value has a throwing `reason` accessor', async () => {
    // The failure reply is built from a value of unknown provenance. Reading
    // `.reason` (or `.name`) unguarded lets a foreign accessor throw out of the
    // catch, and then `sendResponse` never runs at all — the SW waits out its
    // per-op deadline and kills the realm instead of getting the failure it is
    // owed. Both reads go through the guarded helpers for that reason.
    await loadModule();
    G.__off.clientGetAccount = jest.fn(async () => {
      // Not an Error on purpose: a plain object is what a foreign realm can
      // throw, and it is the only way to give `reason` a hostile accessor.
      // eslint-disable-next-line no-throw-literal
      throw {
        name: 'WasmClientPoisonedError',
        message: 'evicted',
        get reason(): string {
          throw new Error('accessor from a foreign realm');
        }
      };
    });
    const r = jest.fn();
    capturedListener!(callReq({ op_id: 'op-hostile' }), {}, r);
    await flush();

    const resp = r.mock.calls[0][0];
    expect(resp.ok).toBe(false);
    expect(resp.op_id).toBe('op-hostile');
    // The class still crosses — that is what makes the SW treat the op as
    // abandoned-outcome-unknown rather than plainly failed — and the
    // unreadable reason simply drops, where the SW's own fallback covers it.
    expect(resp.errorName).toBe('WasmClientPoisonedError');
    expect(resp.errorReason).toBeUndefined();
  });

  it('still answers the SW when EVERY field of the thrown value throws on read', async () => {
    // The worst case of the same hazard: `name`, `message` and the code the
    // classifier reads are all hostile accessors. There is nothing left to
    // report, but the one thing that must still happen is the reply — a silent
    // catch here is indistinguishable to the SW from a wedged realm, and it pays
    // the full per-op deadline before killing the document to find out.
    await loadModule();
    G.__off.clientGetAccount = jest.fn(async () => {
      // eslint-disable-next-line no-throw-literal
      throw {
        get name(): string {
          throw new Error('hostile name');
        },
        get message(): string {
          throw new Error('hostile message');
        },
        get errorCode(): string {
          throw new Error('hostile code');
        }
      };
    });
    const r = jest.fn();
    capturedListener!(callReq({ op_id: 'op-all-hostile' }), {}, r);
    await flush();

    const resp = r.mock.calls[0][0];
    expect(resp.ok).toBe(false);
    expect(resp.op_id).toBe('op-all-hostile');
    // A placeholder rather than a crash, and no class claimed for a value that
    // would not name one.
    expect(typeof resp.error).toBe('string');
    expect(resp.errorName).toBeUndefined();
    expect(resp.errorCode).toBeUndefined();
  });

  it('leaves the ambient op_id clear when the evicted op unwinds, so a corpse sign has nothing to borrow', async () => {
    await loadModule();
    const signed: any[] = [];
    G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
      if (m?.type === OFFSCREEN_SIGN_REQUEST) {
        signed.push(m);
        return { ok: true, sign_id: m.sign_id, signatureB64: Buffer.from([7]).toString('base64') };
      }
      return undefined;
    });

    // An op whose dispatch REJECTS unwinds through handleCall's catch — the same
    // path an eviction takes, where the locked section's own finally never runs.
    G.__off.clientGetAccount = jest.fn(async () => {
      throw new Error('evicted');
    });
    const r = jest.fn();
    capturedListener!(callReq({ op_id: 'op-evicted' }), {}, r);
    await flush();
    expect(r.mock.calls[0][0].ok).toBe(false);

    const signCb = G.__off.createOptions[0].signCallback;
    await expect(signCb(new Uint8Array([1]), new Uint8Array([2]))).rejects.toThrow('no ambient op_id');
    expect(signed).toHaveLength(0);
  });

  it('resolves the client INSIDE the lock, so an op queued behind a poisoned holder gets the rebuilt one', async () => {
    await loadModule();
    // Op A holds the lock; op B queues behind it. Recovery lands while B waits.
    let finishA!: (result: unknown) => void;
    G.__off.clientConsumeNoteId = jest.fn(
      () =>
        new Promise(resolve => {
          finishA = resolve;
        })
    );

    const a = jest.fn();
    capturedListener!(
      callReq({
        op_id: 'op-a',
        method: 'consumeNoteId',
        argsB64: [encodeArg({ accountId: 'acc', noteId: 'n', noteIds: ['n'] })]
      }),
      {},
      a
    );
    await flush();
    const b = jest.fn();
    capturedListener!(callReq({ op_id: 'op-b' }), {}, b);
    await flush();
    expect(G.__off.createOptions).toHaveLength(1);

    firePoisoned();
    await flush();
    finishA({ serialize: () => new Uint8Array([1]) });
    await flush();

    expect(b.mock.calls[0][0].ok).toBe(true);
    // B ran on a client created AFTER the poisoning. Reading the slot before
    // queueing would have pinned it to the poisoned one — and the ops most
    // likely to be queued are precisely those waiting behind the holder that
    // trapped.
    expect(G.__off.createOptions).toHaveLength(2);
  });
});

// --- Connectivity reports: this realm reports, it does NOT write the snapshot ---
//
// `lib/miden/activity/connectivity-state` is module-scoped — per realm — and mirrors
// the WHOLE snapshot to one shared storage key. Both realms mark into it (the SW from
// sync-manager, this realm from `proveWithFallback` around every write it executes),
// so a blind write here replaces the SW's node/network categorization wholesale. This
// realm therefore installs a REPORTER at module load and forwards each observation.
describe('offscreen/main — connectivity reports (issue #260 single writer)', () => {
  /** The connectivity-state module instance THIS loaded copy of main.ts installed its
   * reporter on. Must be imported after `loadModule()` — `jest.resetModules()` gives
   * each load a fresh registry, so a static import would be a different instance. */
  const connectivityState = () => import('lib/miden/activity/connectivity-state');

  const connectivityPosts = (posted: any[]) => posted.filter(m => m?.type === 'OFFSCREEN_CONNECTIVITY_EVENT');

  function capturePosts(): any[] {
    const posted: any[] = [];
    G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
      posted.push(m);
      return undefined;
    });
    return posted;
  }

  it('installs a reporter at load, so a mark posts an SW-targeted event instead of writing storage', async () => {
    await loadModule();
    const posted = capturePosts();

    const { markConnectivityIssue, getConnectivityState } = await connectivityState();
    markConnectivityIssue('prover');
    await flush();

    expect(connectivityPosts(posted)).toEqual([
      { target: 'sw', type: 'OFFSCREEN_CONNECTIVITY_EVENT', category: 'prover', active: true }
    ]);
    // Reported, not applied locally: this realm's snapshot stays empty, which is what
    // keeps it out of the shared storage key the SW owns.
    expect(getConnectivityState().prover.active).toBe(false);
  });

  it('posts a clear as `active: false`', async () => {
    await loadModule();
    const posted = capturePosts();

    const { clearConnectivityIssue } = await connectivityState();
    clearConnectivityIssue('prover');
    await flush();

    expect(connectivityPosts(posted)).toEqual([
      { target: 'sw', type: 'OFFSCREEN_CONNECTIVITY_EVENT', category: 'prover', active: false }
    ]);
  });

  // Drop-safety: the post is fire-and-forget with no delivery guarantee, so the value
  // is re-sent on EVERY prove. Suppressing repeats here would let one lost clear latch
  // the banner active permanently — nothing else would ever re-send it.
  it('re-posts on every mark/clear, not only on transitions', async () => {
    await loadModule();
    const posted = capturePosts();

    const { markConnectivityIssue, clearConnectivityIssue } = await connectivityState();
    markConnectivityIssue('prover');
    markConnectivityIssue('prover');
    clearConnectivityIssue('prover');
    clearConnectivityIssue('prover');
    await flush();

    expect(connectivityPosts(posted).map(m => m.active)).toEqual([true, true, false, false]);
  });

  // These marks run INSIDE `proveWithFallback`'s success/failure handlers, so a throw
  // out of the post would be read as a prove failure — a funds-path consequence for a
  // banner update. Both failure modes of the channel must be absorbed.
  //
  // The double is keyed on the MESSAGE, deliberately not on a call counter.
  // `chrome.runtime.sendMessage` is a shared global that this module also posts
  // `OFFSCREEN_READY` to once `ensureInit()` settles (main.ts), and a counter made
  // which failure branch each connectivity post took depend on whether that unrelated
  // post had already landed — i.e. on scheduling. Keying on the message pins the mark
  // to the rejected-promise path and the clear to the synchronous throw whatever else
  // the module posts, and the `posted` assertion below turns a stray post into an
  // explicit failure rather than a silent branch swap.
  it('a post failure NEVER reaches the prove (rejection and synchronous throw both swallowed)', async () => {
    await loadModule();
    const posted: any[] = [];
    G.chrome.runtime.sendMessage = jest.fn((m: any) => {
      if (m?.type !== 'OFFSCREEN_CONNECTIVITY_EVENT') return Promise.resolve(undefined);
      posted.push(m);
      // The two ways this channel fails: no SW receiver (the returned promise rejects)
      // and a torn-down port (a synchronous throw). The rejection is deferred a tick
      // rather than pre-rejected, which is both what the real `chrome.runtime.sendMessage`
      // does — it resolves/rejects once the receiver has (not) answered — and what keeps
      // the fixture from depending on WHEN the handler is attached: the promise is still
      // pending when it is returned, so the only way its rejection can escape is a
      // production path that never attaches one.
      if (m.active === true) {
        return new Promise((_resolve, reject) => setTimeout(() => reject(new Error('no receiver')), 0));
      }
      throw new Error('port closed');
    });

    const { markConnectivityIssue, clearConnectivityIssue } = await connectivityState();
    expect(() => markConnectivityIssue('prover')).not.toThrow();
    expect(() => clearConnectivityIssue('prover')).not.toThrow();
    await flush();

    // Exactly the two posts this test provoked, in order — so an extra connectivity
    // post from anywhere else fails here instead of shifting the fixture underneath it.
    expect(posted.map(m => m.active)).toEqual([true, false]);
    // A rejected post is swallowed silently — no reporter-threw warning was logged.
    expect(warnSpy).not.toHaveBeenCalledWith('[connectivity-state] reporter threw:', expect.anything());
  });
});

// --- E2E prove markers: what this realm reports while a write is in flight ----
//
// The offscreen document is the realm that runs every wallet write and the only one
// the Playwright harness cannot attach a console to (a hidden target, absent from
// `context.pages()`). Settle-time prove telemetry cannot cover a write that never
// returns — it records once a prove FINISHES — so these markers, relayed to the
// service worker as they happen, are the only record of where a hang stopped (#718).
//
// The regression this guards is specifically the GUARDIAN pipeline: it drives the raw
// `client.client.transactions` API itself rather than going through the instrumented
// `MidenClientInterface`, so before this it narrated nothing at all — and a guardian
// write is the wallet's DEFAULT account type.
describe('offscreen/main — E2E prove markers (#718)', () => {
  const markerLines = (posted: any[]): string[] =>
    posted.filter(m => m?.type === 'OFFSCREEN_PROVE_MARKER').map(m => String(m.line));

  function capturePosts(): any[] {
    const posted: any[] = [];
    G.chrome.runtime.sendMessage = jest.fn(async (m: any) => {
      posted.push(m);
      return m?.type === OFFSCREEN_SUBMIT_GATE ? { ok: true } : undefined;
    });
    return posted;
  }

  const callReq = (extra: Record<string, unknown>) => ({
    target: 'offscreen',
    type: 'OFFSCREEN_CALL',
    op_id: 'op-markers',
    deadline_ms: 1000,
    argsB64: [],
    endpoints: SW_ENDPOINTS,
    ...extra
  });

  // `PROVE_TIMING_ENABLED` is captured at MODULE LOAD, so the env var has to be set
  // before the import that `loadModule()` performs — not inside the test body.
  const withE2EFlag = async (value: string | undefined, run: () => Promise<void>) => {
    const previous = process.env.MIDEN_E2E_TEST;
    if (value === undefined) delete process.env.MIDEN_E2E_TEST;
    else process.env.MIDEN_E2E_TEST = value;
    try {
      await run();
    } finally {
      if (previous === undefined) delete process.env.MIDEN_E2E_TEST;
      else process.env.MIDEN_E2E_TEST = previous;
    }
  };

  it('relays a guardian pipeline\u2019s per-call markers to the SW, naming every boundary a hang can stop at', async () => {
    await withE2EFlag('true', async () => {
      await loadModule();
      const posted = capturePosts();
      capturedListener!(
        callReq({
          method: 'guardianPipeline',
          argsB64: [encodeArg('acc'), encodeArg(new Uint8Array([9])), encodeArg(true)]
        }),
        {},
        jest.fn()
      );
      await flush();

      const lines = markerLines(posted);
      // The op ENVELOPE — where a write waits on the WASM mutex, hydrates WASM and
      // builds the client. Without these a write that never started is
      // indistinguishable from one wedged inside the SDK.
      expect(lines.some(l => l.includes("call 'guardianPipeline' op=op-markers entered"))).toBe(true);
      // The client is resolved INSIDE the lock (issue #775), so the boundaries
      // are: await the mutex → win it and build/fetch the client → dispatch.
      expect(lines.some(l => l.includes("call 'guardianPipeline' init ready; awaiting WASM mutex"))).toBe(true);
      expect(lines.some(l => l.includes("call 'guardianPipeline' won WASM mutex; getting client"))).toBe(true);
      expect(lines.some(l => l.includes("call 'guardianPipeline' client ready; dispatching"))).toBe(true);
      // The pipeline's own boundaries, including which prover the delegated prove
      // named — the distinction between a real delegation and the default-prover
      // fallback that never dispatches out of this realm.
      expect(lines.some(l => l.includes('guardianPipeline entered delegateTransaction=true'))).toBe(true);
      expect(lines.some(l => l.includes('guardianPipeline calling executeRequest'))).toBe(true);
      expect(lines.some(l => l.includes('guardianPipeline delegated prove, remoteProver=set'))).toBe(true);
      expect(lines.some(l => l.includes('guardianPipeline prove returned; submitting'))).toBe(true);
      expect(lines.some(l => l.includes('guardianPipeline apply returned'))).toBe(true);
      // Every line carries the `[prove-timing]` prefix the harness probe greps for.
      expect(lines.every(l => l.startsWith('[prove-timing] '))).toBe(true);
    });
  });

  it('names tip preparation as the last pipeline marker when the chain sync fails', async () => {
    await withE2EFlag('true', async () => {
      await loadModule();
      G.__off.clientSyncChain.mockRejectedValueOnce(new Error('tip sync failed'));
      const posted = capturePosts();
      capturedListener!(
        callReq({
          method: 'guardianPipeline',
          argsB64: [encodeArg('acc'), encodeArg(new Uint8Array([9])), encodeArg(false), encodeArg('BwcH')]
        }),
        {},
        jest.fn()
      );
      await flush();

      const pipelineLines = markerLines(posted).filter(l => l.includes('] guardianPipeline '));
      expect(pipelineLines[pipelineLines.length - 1]).toContain('guardianPipeline preparing current tip');
      expect(pipelineLines.some(l => l.includes('guardianPipeline calling executeRequest'))).toBe(false);
    });
  });

  it('records tip execution after preparing the current tip', async () => {
    await withE2EFlag('true', async () => {
      await loadModule();
      const posted = capturePosts();
      capturedListener!(
        callReq({
          method: 'guardianPipeline',
          argsB64: [encodeArg('acc'), encodeArg(new Uint8Array([9])), encodeArg(false), encodeArg('BwcH')]
        }),
        {},
        jest.fn()
      );
      await flush();

      expect(G.__off.clientSyncChain.mock.invocationCallOrder[0]).toBeLessThan(
        G.__off.guardianExecuteRequest.mock.invocationCallOrder[0]
      );
      expect(markerLines(posted).some(l => l.includes('guardianPipeline calling executeRequest at current tip'))).toBe(
        true
      );
    });
  });

  it('records nothing at all when the E2E flag is off (production builds)', async () => {
    await withE2EFlag(undefined, async () => {
      await loadModule();
      const posted = capturePosts();
      capturedListener!(
        callReq({
          method: 'guardianPipeline',
          // Four slots, the shape the SW packer always sends; the leaf reads
          // nothing from the 4th.
          argsB64: [encodeArg('acc'), encodeArg(new Uint8Array([9])), encodeArg(false), encodeArg('BwcH')]
        }),
        {},
        jest.fn()
      );
      await flush();

      expect(markerLines(posted)).toEqual([]);
    });
  });

  // #945: `ProveWorkerError.detail` carries the prover's real failure text, which
  // this realm's own `.message` never does (it is closed wallet text - see the
  // class doc). Without it on the FAILED marker too, a worker crash during a
  // guardian write leaves this trail saying only "crashed", the one thing a
  // developer already knew.
  it('carries a ProveWorkerError’s detail on the FAILED marker (#945)', async () => {
    await withE2EFlag('true', async () => {
      await loadModule();
      const { ProveWorkerError } = await import('lib/miden/sdk/local-prove-transport');
      mockProveTransport.prove.mockRejectedValueOnce(new ProveWorkerError('crashed', 'RuntimeError: unreachable'));
      const posted = capturePosts();
      capturedListener!(
        callReq({
          method: 'guardianPipeline',
          argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
        }),
        {},
        jest.fn()
      );
      await flush();

      const lines = markerLines(posted);
      expect(lines.some(l => /call 'guardianPipeline' FAILED .*detail=RuntimeError: unreachable$/.test(l))).toBe(true);
    });
  });

  // #1233: a failed apply after submit crosses back as `ApplyAfterSubmitError`, whose text
  // replaces the store's on the FAILED marker while its cause stays in this realm, so the
  // pipeline's own marker is the only record the harness can read of why the local write failed.
  it('names the store error when an apply fails after submit (#1233)', async () => {
    await withE2EFlag('true', async () => {
      await loadModule();
      G.__off.guardianSubmitProven = jest.fn(async () => ({
        apply: jest.fn(async () => {
          throw new Error('IndexedDB transaction aborted: QuotaExceededError');
        })
      }));
      const posted = capturePosts();
      capturedListener!(
        callReq({
          method: 'guardianPipeline',
          argsB64: [encodeArg('mtst1qguardian'), encodeArg(new Uint8Array([1])), encodeArg(false)]
        }),
        {},
        jest.fn()
      );
      await flush();

      const pipelineLines = markerLines(posted).filter(l => l.includes('] guardianPipeline '));
      expect(
        pipelineLines.some(l =>
          l.endsWith(
            'guardianPipeline apply FAILED after submit (Error: IndexedDB transaction aborted: QuotaExceededError)'
          )
        )
      ).toBe(true);
    });
  });
});

describe('offscreen fee identity transport', () => {
  it('bounds a parked identity IPC at 15 seconds and lets the next successful sync publish', async () => {
    await loadModule();
    jest.useFakeTimers();
    try {
      let messages = 0;
      G.chrome.runtime.sendMessage.mockImplementation((message: { type?: string }) => {
        if (message.type !== 'OFFSCREEN_NATIVE_ASSET_EVENT') return Promise.resolve(undefined);
        messages++;
        return messages === 1 ? new Promise(() => {}) : Promise.resolve({ ok: true });
      });
      const first = jest.fn();
      const request = (op_id: string) => ({
        target: 'offscreen',
        type: 'OFFSCREEN_CALL',
        op_id,
        method: 'getSyncHeight',
        argsB64: [encodeArg(true)],
        deadlineMs: null,
        endpoints: SW_ENDPOINTS
      });
      capturedListener!(request('parked-fee-ipc'), {}, first);
      await jest.advanceTimersByTimeAsync(14_999);
      expect(first).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(first).toHaveBeenCalledTimes(1);
      expect(first.mock.calls[0]?.[0]).toMatchObject({ ok: true });
      expect(JSON.parse(atob(first.mock.calls[0]?.[0].resultB64))).toBe(5000);
      expect(messages).toBe(1);
      const second = jest.fn();
      capturedListener!(request('recovered-fee-ipc'), {}, second);
      await jest.advanceTimersByTimeAsync(0);
      expect(second.mock.calls[0]?.[0]).toMatchObject({ ok: true });
      expect(JSON.parse(atob(second.mock.calls[0]?.[0].resultB64))).toBe(5000);
      expect(messages).toBe(2);
      expect(G.__off.clientSyncState).toHaveBeenCalledTimes(2);
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  it.each(['syncState', 'waitForTransactionCommit', 'getSyncHeight'])(
    'publishes a scoped plain ID through runtime after %s without storage',
    async method => {
      await loadModule();
      G.chrome.runtime.sendMessage.mockImplementation(async (message: { type?: string }) =>
        message.type === 'OFFSCREEN_NATIVE_ASSET_EVENT' ? { ok: true } : undefined
      );
      const argsB64 =
        method === 'waitForTransactionCommit'
          ? [encodeArg('0xtxid')]
          : method === 'getSyncHeight'
            ? [encodeArg(true)]
            : [];
      const reply = jest.fn();
      capturedListener!(
        {
          target: 'offscreen',
          type: 'OFFSCREEN_CALL',
          op_id: 'fee-identity-transport',
          method,
          argsB64,
          deadlineMs: null,
          endpoints: SW_ENDPOINTS
        },
        {},
        reply
      );
      await flush();
      expect(G.chrome.runtime.sendMessage).toHaveBeenCalledWith({
        target: 'sw',
        type: 'OFFSCREEN_NATIVE_ASSET_EVENT',
        id: '0x817edea77acc5d71616e493afecea3',
        scope: 'offscreen-rpc|devnet'
      });
      expect(reply.mock.calls[0]?.[0]).toMatchObject({ ok: true });
    }
  );
});

describe('actual execution producer through offscreen encoder, proxy, cancellation and wire', () => {
  it.each(['ordinary_new_transaction', 'guardian_signed_request'])(
    'carries %s through every actual diagnostic boundary without sending private material',
    async route => {
      const previousDsn = process.env.SENTRY_DSN;
      const previousClient = process.env.MIDEN_USE_OFFSCREEN_CLIENT;
      const previousProving = process.env.MIDEN_USE_OFFSCREEN_PROVING;
      const previousRealm = G.__MIDEN_IN_OFFSCREEN_DOC__;
      const originalFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
      process.env.SENTRY_DSN = 'https://publickey@o0.ingest.de.sentry.io/1';
      process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
      process.env.MIDEN_USE_OFFSCREEN_PROVING = 'false';
      const bodies: string[] = [];
      Object.defineProperty(globalThis, 'fetch', {
        configurable: true,
        writable: true,
        value: async (_url: unknown, init?: { body?: unknown }) => {
          const body = init?.body;
          bodies.push(typeof body === 'string' ? body : ArrayBuffer.isView(body) ? new TextDecoder().decode(body) : '');
          return { status: 200, headers: new Headers() };
        }
      });
      let stopCrashReporting = () => {};
      try {
        await loadModule();
        const receiveOffscreen = capturedListener;
        if (!receiveOffscreen) throw new Error('offscreen dispatcher not installed');
        // The two realms share one Jest registry; only the SW-side route selector reads this marker here.
        G.__MIDEN_IN_OFFSCREEN_DOC__ = false;
        G.chrome.offscreen = { hasDocument: async () => true, createDocument: jest.fn(), closeDocument: jest.fn() };
        G.chrome.runtime.onMessage.removeListener = jest.fn();
        const endpoints = await import('lib/miden-chain/effective-endpoints');
        await endpoints.loadEndpointOverrides();
        const proxy = await import('lib/miden/back/miden-client-proxy');
        const Repo = await import('lib/miden/repo');
        const { cancelTransaction } = await import('lib/miden/transaction/cancel');
        const { ITransactionStatus } = await import('lib/miden/db/types');
        const { initCrashReporting, stopCrashReporting: stopReporting } = await import('lib/telemetry/crash');
        stopCrashReporting = stopReporting;
        const original = new Error(
          'assertion failed with error code: 15404814807981965102 private 0xabcdef amount 987654321 https://private.example/path'
        );
        G.__off.guardianExecuteRequest.mockRejectedValueOnce(original);
        const request = Object.freeze({ authArg: () => undefined });
        G.__off.deserializeTxRequest.mockReturnValueOnce(request);
        if (route === 'ordinary_new_transaction') {
          const { MidenClientInterface } = jest.requireActual<typeof import('lib/miden/sdk/miden-client-interface')>(
            'lib/miden/sdk/miden-client-interface'
          );
          const client: import('lib/miden/sdk/miden-client-interface').MidenClientInterface = Reflect.construct(
            MidenClientInterface,
            [
              {
                transactions: { executeRequest: G.__off.guardianExecuteRequest },
                accounts: { get: G.__off.clientAccountsGet }
              },
              'testnet'
            ]
          );
          G.__off.clientNewTransaction.mockImplementation(
            (
              account: string,
              bytes: Uint8Array,
              delegated: boolean | undefined,
              stage: Parameters<typeof client.newTransaction>[3]
            ) => client.newTransaction(account, bytes, delegated, stage)
          );
        }
        let encoded: unknown;
        G.chrome.runtime.sendMessage.mockImplementation(
          (message: { target?: string; type?: string; op_id?: string }) => {
            if (message.target === 'offscreen')
              return new Promise(resolve => {
                receiveOffscreen(message, {}, response => {
                  encoded = response;
                  resolve(response);
                });
              });
            if (message.type === 'OFFSCREEN_OP_STARTED' && message.op_id) proxy.markOpStarted(message.op_id);
            return Promise.resolve(undefined);
          }
        );
        initCrashReporting({ listenToGlobals: false });
        const bytes = new Uint8Array([11, 12, 13]);
        const running =
          route === 'ordinary_new_transaction'
            ? proxy.midenClientProxy.newTransaction('private-account', bytes, false, async () => new Uint8Array())
            : proxy.dispatchGuardianPipeline('private-account', bytes, false, async () => new Uint8Array());
        const reconstructed: unknown = await running.catch(error => error);
        expect(reconstructed).not.toBe(original);
        const { snapshotCrashDiagnostics } = await import('lib/telemetry/crash-diagnostics');
        expect(snapshotCrashDiagnostics(original)).toMatchObject({
          executionRoute: route,
          authObservation: 'observed'
        });
        expect(G.__off.guardianExecuteRequest).toHaveBeenCalledTimes(1);
        expect(G.__off.guardianExecuteRequest).toHaveBeenCalledWith('private-account', request);
        expect(G.__off.deserializeTxRequest).toHaveBeenCalledTimes(1);
        expect(G.__off.deserializeTxRequest).toHaveBeenCalledWith(bytes);
        expect(bytes).toEqual(new Uint8Array([11, 12, 13]));
        expect(G.__off.clientAccountsGet).not.toHaveBeenCalled();
        expect(G.__off.guardianSubmitted).toBe(false);
        const row: import('lib/miden/db/types').ITransaction = {
          id: 'private-execution-row',
          type: 'execute',
          accountId: 'private-account',
          status: ITransactionStatus.GeneratingTransaction,
          stage: 'sending',
          initiatedAt: Math.floor(Date.now() / 1000),
          displayIcon: 'SEND'
        };
        await Repo.transactions.put(row);
        await cancelTransaction(row, reconstructed);
        for (let index = 0; index < 5; index++) await new Promise(resolve => setTimeout(resolve, 5));
        const envelope = bodies.find(body => body.includes('WalletTransactionFailure'));
        expect(envelope).toBeDefined();
        expect(envelope).toContain('"executionRoute":"' + route + '"');
        expect(envelope).toContain('"executionObservation":"observed"');
        expect(envelope).toContain('"executionArguments":"absent"');
        expect(envelope).toContain('ERR_FEE_CONVERSION_INFO_COMMITMENT_MISMATCH');
        for (const sentinel of ['0xabcdef', '987654321', 'private.example', 'private-account', 'private-execution-row'])
          expect(envelope).not.toContain(sentinel);
        expect((await Repo.transactions.get(row.id))?.status).toBe(ITransactionStatus.Failed);
        expect(encoded).toMatchObject({
          ok: false,
          errorTransactionExecution: {
            executionRoute: route,
            authObservation: 'observed',
            authArgPresence: 'absent',
            authLayout: 'absent',
            commitmentMatch: 'unavailable',
            accountAuthCode: 'unavailable'
          }
        });
      } finally {
        stopCrashReporting();
        if (originalFetch) Object.defineProperty(globalThis, 'fetch', originalFetch);
        else Reflect.deleteProperty(globalThis, 'fetch');
        if (previousDsn === undefined) delete process.env.SENTRY_DSN;
        else process.env.SENTRY_DSN = previousDsn;
        if (previousClient === undefined) delete process.env.MIDEN_USE_OFFSCREEN_CLIENT;
        else process.env.MIDEN_USE_OFFSCREEN_CLIENT = previousClient;
        if (previousProving === undefined) delete process.env.MIDEN_USE_OFFSCREEN_PROVING;
        else process.env.MIDEN_USE_OFFSCREEN_PROVING = previousProving;
        G.__MIDEN_IN_OFFSCREEN_DOC__ = previousRealm;
      }
    }
  );

  it('emits closed errorPreflightSyncErrorClass on syncState failures and omits it on other methods', async () => {
    await loadModule();
    const request = (method: string, argsB64: string[], op_id: string) => ({
      target: 'offscreen',
      type: 'OFFSCREEN_CALL',
      op_id,
      method,
      argsB64,
      deadline_ms: 1000,
      endpoints: SW_ENDPOINTS
    });
    const previousSync = G.__off.clientSyncState;
    const previousGetAccount = G.__off.clientGetAccount;
    G.__off.clientSyncState = jest.fn(async () => {
      throw new WebAssembly.RuntimeError('unreachable');
    });
    G.__off.clientGetAccount = jest.fn(async () => {
      throw new WebAssembly.RuntimeError('unreachable');
    });
    try {
      const dispatchAndAwait = (method: string, argsB64: string[], op_id: string) =>
        new Promise<Record<string, unknown>>(resolve => {
          capturedListener!(request(method, argsB64, op_id), {}, resp => resolve(resp as Record<string, unknown>));
        });
      const syncReply = await dispatchAndAwait('syncState', [], 'op-sync-trap');
      expect(syncReply).toMatchObject({
        ok: false,
        errorName: 'RuntimeError',
        errorPreflightSyncErrorClass: 'wasm_trap'
      });

      const readReply = await dispatchAndAwait('getAccount', [encodeArg('acct')], 'op-read-trap');
      expect(readReply.errorPreflightSyncErrorClass).toBeUndefined();

      const missingEndpointsSync = await new Promise<Record<string, unknown>>(resolve => {
        capturedListener!(
          {
            target: 'offscreen',
            type: 'OFFSCREEN_CALL',
            op_id: 'op-sync-no-endpoints',
            method: 'syncState',
            argsB64: [],
            deadline_ms: 1000
          },
          {},
          resp => resolve(resp as Record<string, unknown>)
        );
      });
      expect(missingEndpointsSync).toMatchObject({
        ok: false,
        errorBeforeSubmit: true,
        errorPreflightSyncErrorClass: 'other'
      });
    } finally {
      G.__off.clientSyncState = previousSync;
      G.__off.clientGetAccount = previousGetAccount;
    }
  });

  it('emits closed errorServiceAccountReadOutcome on getAccount failures and omits it on other methods', async () => {
    await loadModule();
    const { StorageStalledError } = await import('lib/miden/storage-health');
    const request = (method: string, argsB64: string[], op_id: string, endpoints?: unknown) => ({
      target: 'offscreen',
      type: 'OFFSCREEN_CALL',
      op_id,
      method,
      argsB64,
      deadline_ms: 1000,
      ...(endpoints === undefined ? {} : { endpoints })
    });
    const dispatchAndAwait = (method: string, argsB64: string[], op_id: string, endpoints?: unknown) =>
      new Promise<Record<string, unknown>>(resolve => {
        capturedListener!(request(method, argsB64, op_id, endpoints), {}, resp =>
          resolve(resp as Record<string, unknown>)
        );
      });
    const previousSync = G.__off.clientSyncState;
    const previousGetAccount = G.__off.clientGetAccount;
    try {
      G.__off.clientSyncState = jest.fn(async () => {
        throw new WebAssembly.RuntimeError('unreachable');
      });
      const syncReply = await dispatchAndAwait('syncState', [], 'op-sync-no-read-outcome', SW_ENDPOINTS);
      expect(syncReply.ok).toBe(false);
      expect(syncReply.errorServiceAccountReadOutcome).toBeUndefined();

      const missingEndpointsSync = await dispatchAndAwait('syncState', [], 'op-sync-missing-ep-no-read-outcome');
      expect(missingEndpointsSync).toMatchObject({ ok: false, errorBeforeSubmit: true });
      expect(missingEndpointsSync.errorServiceAccountReadOutcome).toBeUndefined();

      const missingEndpointsGetAccount = await dispatchAndAwait(
        'getAccount',
        [encodeArg('acct')],
        'op-read-missing-ep'
      );
      expect(missingEndpointsGetAccount).toMatchObject({
        ok: false,
        errorBeforeSubmit: true
      });
      expect(missingEndpointsGetAccount.errorServiceAccountReadOutcome).toBeUndefined();

      const cases: Array<{ label: string; error: () => unknown; expected: string | undefined }> = [
        { label: 'client-terminated', error: () => new Error('Client terminated'), expected: 'client_terminated' },
        {
          label: 'webclient-terminated',
          error: () => new Error('WebClient terminated'),
          expected: 'client_terminated'
        },
        { label: 'storage-stalled', error: () => new StorageStalledError(), expected: 'storage_stalled' },
        { label: 'plain-error', error: () => new Error('account read failed'), expected: undefined },
        {
          label: 'wasm-trap',
          error: () => new WebAssembly.RuntimeError('unreachable'),
          expected: 'wasm_trap'
        }
      ];
      for (const { label, error, expected } of cases) {
        G.__off.clientGetAccount = jest.fn(async () => {
          throw error();
        });
        const tryReply = await dispatchAndAwait('tryGetAccount', [encodeArg('acct')], `op-try-${label}`, SW_ENDPOINTS);
        expect(tryReply.ok).toBe(false);
        expect(tryReply.errorServiceAccountReadOutcome).toBeUndefined();

        const readReply = await dispatchAndAwait('getAccount', [encodeArg('acct')], `op-read-${label}`, SW_ENDPOINTS);
        expect(readReply.ok).toBe(false);
        expect(readReply.errorServiceAccountReadOutcome).toBe(expected);
      }
    } finally {
      G.__off.clientSyncState = previousSync;
      G.__off.clientGetAccount = previousGetAccount;
    }
  });

  it('emits closed errorKernelProgram on write kernel failures and omits it on read, kill, or plain errors', async () => {
    await loadModule();
    const request = (method: string, argsB64: string[], op_id: string) => ({
      target: 'offscreen',
      type: 'OFFSCREEN_CALL',
      op_id,
      method,
      argsB64,
      deadline_ms: 1000,
      endpoints: SW_ENDPOINTS
    });
    const kernelError = () =>
      new Error(
        "failed to execute transaction: failed to execute transaction kernel program:\n  x error during processing of event 'miden::protocol::auth::request' (ID: 12345)\n  `-> failed to construct transaction summary"
      );
    const previousConsume = G.__off.clientConsumeNoteId;
    const previousGetAccount = G.__off.clientGetAccount;
    const dispatchAndAwait = (method: string, argsB64: string[], op_id: string) =>
      new Promise<Record<string, unknown>>(resolve => {
        capturedListener!(request(method, argsB64, op_id), {}, resp => resolve(resp as Record<string, unknown>));
      });
    try {
      G.__off.clientConsumeNoteId = jest.fn(async () => {
        throw kernelError();
      });
      G.__off.clientGetAccount = jest.fn(async () => {
        throw kernelError();
      });
      const writeReply = await dispatchAndAwait(
        'consumeNoteId',
        [encodeArg({ accountId: 'acc', noteId: 'n', noteIds: ['n'] })],
        'op-consume-kernel'
      );
      expect(writeReply).toMatchObject({
        ok: false,
        errorKernelProgram: { kernelProgramSubcause: 'event_summary_build', kernelProgramEvent: 'signer_request' }
      });

      const readReply = await dispatchAndAwait('getAccount', [encodeArg('acc')], 'op-read-kernel');
      expect(readReply.errorKernelProgram).toBeUndefined();

      G.__off.clientConsumeNoteId = jest.fn(async () => {
        throw new Error(
          'failed to execute transaction: failed to execute transaction kernel program:\n  x RPC error: boom'
        );
      });
      const unknownKernelReply = await dispatchAndAwait(
        'consumeNoteId',
        [encodeArg({ accountId: 'acc', noteId: 'n', noteIds: ['n'] })],
        'op-consume-kernel-unknown'
      );
      expect(unknownKernelReply).toMatchObject({
        ok: false,
        errorKernelProgram: {
          kernelProgramSubcause: 'unknown',
          kernelProgramEvent: 'none',
          kernelProgramUnknownReason: 'truncated_opaque_rpc'
        }
      });

      G.__off.clientConsumeNoteId = jest.fn(async () => {
        throw new Error('plain write error');
      });
      const plainReply = await dispatchAndAwait(
        'consumeNoteId',
        [encodeArg({ accountId: 'acc', noteId: 'n', noteIds: ['n'] })],
        'op-consume-plain'
      );
      expect(plainReply.errorKernelProgram).toBeUndefined();

      const { WasmClientPoisonedError } = await import('lib/miden/sdk/wasm-client-poison');
      G.__off.clientConsumeNoteId = jest.fn(async () => {
        throw new WasmClientPoisonedError('watchdog', kernelError());
      });
      const killReply = await dispatchAndAwait(
        'consumeNoteId',
        [encodeArg({ accountId: 'acc', noteId: 'n', noteIds: ['n'] })],
        'op-consume-kill'
      );
      expect(killReply.errorKernelProgram).toBeUndefined();

      G.__off.clientConsumeNoteId = jest.fn(async () => {
        throw Object.assign(kernelError(), { name: 'CustomKernelError' });
      });
      const namedReply = await dispatchAndAwait(
        'consumeNoteId',
        [encodeArg({ accountId: 'acc', noteId: 'n', noteIds: ['n'] })],
        'op-consume-named'
      );
      expect(namedReply.errorName).toBe('CustomKernelError');
      expect(namedReply.errorKernelProgram).toBeUndefined();
    } finally {
      G.__off.clientConsumeNoteId = previousConsume;
      G.__off.clientGetAccount = previousGetAccount;
    }
  });

  it('emits closed errorOffscreenGuardian with substep, pass, error class, and sign reason on guardianPipeline failures', async () => {
    await loadModule();
    const request = (op_id: string, delegateTransaction = true) => ({
      target: 'offscreen',
      type: 'OFFSCREEN_CALL',
      op_id,
      method: 'guardianPipeline',
      argsB64: [
        encodeArg('acct-1'),
        encodeArg(new Uint8Array([1, 2, 3])),
        encodeArg(delegateTransaction),
        encodeArg(null)
      ],
      deadline_ms: 1000,
      endpoints: SW_ENDPOINTS
    });
    const dispatchAndAwait = (op_id: string, delegateTransaction = true) =>
      new Promise<Record<string, unknown>>(resolve => {
        capturedListener!(request(op_id, delegateTransaction), {}, resp => resolve(resp as Record<string, unknown>));
      });
    const previousExecute = G.__off.guardianExecuteRequest;
    const previousSendMessage = G.chrome.runtime.sendMessage;
    try {
      G.__off.guardianExecuteRequest = jest.fn(async () => {
        throw new TypeError('mtst1qsecret 0xdeadbeef 42000');
      });
      const typeReply = await dispatchAndAwait('op-guardian-type-error');
      expect(typeReply).toMatchObject({
        ok: false,
        errorOffscreenGuardian: {
          offscreenGuardianSubstep: 'execute_request',
          offscreenGuardianPass: 'initial',
          offscreenGuardianErrorClass: 'type_error',
          offscreenGuardianSignReason: 'none',
          offscreenGuardianSubmitGateReason: 'none'
        }
      });

      G.__off.guardianExecuteRequest = jest.fn(async () => {
        const signCb = G.__off.createOptions[0].signCallback as (
          pk: Uint8Array,
          inp: Uint8Array
        ) => Promise<Uint8Array>;
        try {
          await signCb(new Uint8Array([1]), new Uint8Array([2]));
        } catch {
          throw new Error('sdk wrapped mtst1qsecret 0xabcdef 12345');
        }
        return {};
      });
      G.chrome.runtime.sendMessage = jest.fn(async (msg: { type?: string; sign_id?: string }) => {
        if (msg?.type === OFFSCREEN_SIGN_REQUEST) {
          return {
            ok: false,
            sign_id: msg.sign_id,
            error: 'internal vault fault mtst1qsecret',
            reason: 'internal'
          };
        }
        return msg?.type === OFFSCREEN_SUBMIT_GATE ? { ok: true } : undefined;
      });
      const wrappedSignReply = await dispatchAndAwait('op-guardian-sign-wrap');
      expect(wrappedSignReply).toMatchObject({
        ok: false,
        errorOffscreenGuardian: {
          offscreenGuardianSubstep: 'execute_request',
          offscreenGuardianPass: 'initial',
          offscreenGuardianErrorClass: 'error',
          offscreenGuardianSignReason: 'internal',
          offscreenGuardianSubmitGateReason: 'none'
        }
      });

      G.__off.guardianExecuteRequest = jest.fn(async () => {
        const signCb = G.__off.createOptions[0].signCallback as (
          pk: Uint8Array,
          inp: Uint8Array
        ) => Promise<Uint8Array>;
        await signCb(new Uint8Array([1]), new Uint8Array([2]));
        return {};
      });
      const directSignReply = await dispatchAndAwait('op-guardian-sign-direct');
      expect(directSignReply).toMatchObject({
        ok: false,
        errorOffscreenGuardian: {
          offscreenGuardianSubstep: 'execute_request',
          offscreenGuardianPass: 'initial',
          offscreenGuardianErrorClass: 'offscreen_sign_failed',
          offscreenGuardianSignReason: 'internal',
          offscreenGuardianSubmitGateReason: 'none'
        }
      });

      G.__off.guardianExecuteRequest = jest.fn(async () => {
        throw Object.assign(new Error('fee unknown mtst1qsecret'), { name: 'IgnoredInputNotesFeeUnknownError' });
      });
      const feeReply = await dispatchAndAwait('op-guardian-fee-unknown');
      expect(feeReply).toMatchObject({
        ok: false,
        errorOffscreenGuardian: {
          offscreenGuardianSubstep: 'execute_request',
          offscreenGuardianPass: 'initial',
          offscreenGuardianErrorClass: 'ignored_input_notes_fee_unknown',
          offscreenGuardianSignReason: 'none',
          offscreenGuardianSubmitGateReason: 'none'
        }
      });

      G.__off.guardianExecuteRequest = jest.fn(async () => ({
        result: { serialize: () => new Uint8Array([55, 66, 77]) },
        id: { toHex: () => 'h' },
        prove: async () => ({ submit: async () => ({ apply: async () => {} }) })
      }));
      G.chrome.runtime.sendMessage = jest.fn(async (msg: { type?: string }) => {
        if (msg?.type === OFFSCREEN_SUBMIT_GATE) {
          return { ok: false, error: 'gate denied mtst1qsecret 0xabcdef' };
        }
        return undefined;
      });
      const gateReply = await dispatchAndAwait('op-guardian-gate-refused');
      expect(gateReply).toMatchObject({
        ok: false,
        errorOffscreenGuardian: {
          offscreenGuardianSubstep: 'submit_gate',
          offscreenGuardianPass: 'initial',
          offscreenGuardianErrorClass: 'submit_gate_refused',
          offscreenGuardianSignReason: 'none',
          offscreenGuardianSubmitGateReason: 'other'
        }
      });

      G.chrome.runtime.sendMessage = jest.fn(async (msg: { type?: string }) => {
        if (msg?.type === OFFSCREEN_SUBMIT_GATE) {
          return { ok: false, error: 'row unmarked mtst1qsecret', reason: 'retain_row_unmarked' };
        }
        return undefined;
      });
      const gateSpecificReply = await dispatchAndAwait('op-guardian-gate-specific');
      expect(gateSpecificReply).toMatchObject({
        ok: false,
        errorOffscreenGuardian: {
          offscreenGuardianSubstep: 'submit_gate',
          offscreenGuardianPass: 'initial',
          offscreenGuardianErrorClass: 'submit_gate_refused',
          offscreenGuardianSignReason: 'none',
          offscreenGuardianSubmitGateReason: 'retain_row_unmarked'
        }
      });

      G.chrome.runtime.sendMessage = jest.fn(async (msg: { type?: string }) => {
        if (msg?.type === OFFSCREEN_SUBMIT_GATE) {
          return { ok: false, error: 'unknown mtst1qsecret', reason: 'private-canary' };
        }
        return undefined;
      });
      const gateUnknownReply = await dispatchAndAwait('op-guardian-gate-unknown-reason');
      expect(gateUnknownReply).toMatchObject({
        ok: false,
        errorOffscreenGuardian: {
          offscreenGuardianSubstep: 'submit_gate',
          offscreenGuardianPass: 'initial',
          offscreenGuardianErrorClass: 'submit_gate_refused',
          offscreenGuardianSignReason: 'none',
          offscreenGuardianSubmitGateReason: 'other'
        }
      });

      G.chrome.runtime.sendMessage = jest.fn(async () => undefined);
      const gateNoRespReply = await dispatchAndAwait('op-guardian-gate-no-response');
      expect(gateNoRespReply).toMatchObject({
        ok: false,
        errorOffscreenGuardian: {
          offscreenGuardianSubstep: 'submit_gate',
          offscreenGuardianPass: 'initial',
          offscreenGuardianErrorClass: 'submit_gate_refused',
          offscreenGuardianSignReason: 'none',
          offscreenGuardianSubmitGateReason: 'no_response'
        }
      });

      G.chrome.runtime.sendMessage = jest.fn(async (msg: { type?: string }) => {
        if (msg?.type === OFFSCREEN_SUBMIT_GATE) {
          return {
            ok: false,
            error: 'hostile',
            get reason() {
              throw new Error('getter boom');
            }
          };
        }
        return undefined;
      });
      const gateHostileReply = await dispatchAndAwait('op-guardian-gate-hostile-reason');
      expect(gateHostileReply).toMatchObject({
        ok: false,
        errorOffscreenGuardian: {
          offscreenGuardianSubstep: 'submit_gate',
          offscreenGuardianPass: 'initial',
          offscreenGuardianErrorClass: 'submit_gate_refused',
          offscreenGuardianSignReason: 'none',
          offscreenGuardianSubmitGateReason: 'other'
        }
      });

      const gateInactiveReply = await dispatchAndAwait('');
      expect(gateInactiveReply).toMatchObject({
        ok: false,
        errorOffscreenGuardian: {
          offscreenGuardianSubstep: 'submit_gate',
          offscreenGuardianPass: 'initial',
          offscreenGuardianErrorClass: 'submit_gate_refused',
          offscreenGuardianSignReason: 'none',
          offscreenGuardianSubmitGateReason: 'offscreen_inactive'
        }
      });

      G.chrome.runtime.sendMessage = jest.fn(async (msg: { type?: string }) => {
        if (msg?.type === OFFSCREEN_SUBMIT_GATE) {
          throw new Error('Could not establish connection. mtst1qsecret');
        }
        return undefined;
      });
      const gateRejectedReply = await dispatchAndAwait('op-guardian-gate-rejected-ipc');
      expect(gateRejectedReply).toMatchObject({
        ok: false,
        errorOffscreenGuardian: {
          offscreenGuardianSubstep: 'submit_gate',
          offscreenGuardianPass: 'initial',
          offscreenGuardianErrorClass: 'submit_gate_refused',
          offscreenGuardianSignReason: 'none',
          offscreenGuardianSubmitGateReason: 'no_response'
        }
      });

      const serializedDiagnostics = JSON.stringify([
        typeReply.errorOffscreenGuardian,
        wrappedSignReply.errorOffscreenGuardian,
        directSignReply.errorOffscreenGuardian,
        feeReply.errorOffscreenGuardian,
        gateReply.errorOffscreenGuardian,
        gateSpecificReply.errorOffscreenGuardian,
        gateUnknownReply.errorOffscreenGuardian,
        gateNoRespReply.errorOffscreenGuardian,
        gateHostileReply.errorOffscreenGuardian,
        gateInactiveReply.errorOffscreenGuardian,
        gateRejectedReply.errorOffscreenGuardian
      ]);
      for (const secret of ['mtst1qsecret', '0xdeadbeef', '0xabcdef', '42000', '12345', 'private-canary']) {
        expect(serializedDiagnostics).not.toContain(secret);
      }

      const { WasmClientPoisonedError } = await import('lib/miden/sdk/wasm-client-poison');
      G.__off.guardianExecuteRequest = jest.fn(async () => {
        throw new WasmClientPoisonedError('watchdog', new Error('evicted'));
      });
      const poisonReply = await dispatchAndAwait('op-guardian-poison');
      expect(poisonReply.errorOffscreenGuardian).toBeUndefined();

      for (const [label, thrown, expectedClass] of [
        ['string', 'mtst1qsecret 0xdeadbeef 42000', 'string'],
        ['number', 42, 'non_error'],
        ['undefined', undefined, 'unavailable'],
        ['null', null, 'unavailable']
      ] as const) {
        G.__off.guardianExecuteRequest = jest.fn(async () => {
          throw thrown;
        });
        const primitiveReply = await dispatchAndAwait(`op-guardian-primitive-${label}`);
        expect(primitiveReply).toMatchObject({
          ok: false,
          errorBeforeSubmit: true,
          errorOffscreenGuardian: {
            offscreenGuardianSubstep: 'execute_request',
            offscreenGuardianPass: 'initial',
            offscreenGuardianErrorClass: expectedClass,
            offscreenGuardianSignReason: 'none',
            offscreenGuardianSubmitGateReason: 'none'
          }
        });
        expect(JSON.stringify(primitiveReply.errorOffscreenGuardian)).not.toContain('mtst1qsecret');
      }

      G.__off.guardianExecuteRequest = jest.fn(async () => {
        throw new Error('should not execute');
      });
      const prevGetClient = G.__off.getMidenClient;
      G.__off.getMidenClient = jest.fn(async () => {
        // eslint-disable-next-line no-throw-literal
        throw 'mtst1qsecret-init';
      });
      // Reset cached client by simulating endpoint reload before stepBeforeSubmit runs.
      await new Promise<void>(resolve => {
        capturedListener!({ target: 'offscreen', type: OFFSCREEN_RELOAD_ENDPOINTS, endpoints: SW_ENDPOINTS }, {}, () =>
          resolve()
        );
      });
      const preDispatchReply = await dispatchAndAwait('op-guardian-pre-dispatch-string');
      G.__off.getMidenClient = prevGetClient;
      await new Promise<void>(resolve => {
        capturedListener!({ target: 'offscreen', type: OFFSCREEN_RELOAD_ENDPOINTS, endpoints: SW_ENDPOINTS }, {}, () =>
          resolve()
        );
      });
      expect(preDispatchReply).toMatchObject({
        ok: false,
        errorBeforeSubmit: true,
        errorOffscreenGuardian: {
          offscreenGuardianSubstep: 'unobserved',
          offscreenGuardianPass: 'unavailable',
          offscreenGuardianErrorClass: 'string',
          offscreenGuardianSignReason: 'none',
          offscreenGuardianSubmitGateReason: 'none'
        }
      });

      G.chrome.runtime.sendMessage = jest.fn(async (msg: { type?: string }) => {
        if (msg?.type === OFFSCREEN_SIGN_REQUEST) {
          throw new Error('port closed mtst1qsecret');
        }
        return undefined;
      });
      G.__off.guardianExecuteRequest = jest.fn(async () => {
        const signCb = G.__off.createOptions.at(-1).signCallback as (
          pk: Uint8Array,
          inp: Uint8Array
        ) => Promise<Uint8Array>;
        try {
          await signCb(new Uint8Array([1]), new Uint8Array([2]));
        } catch {
          throw new Error('sdk wrapped port closed');
        }
        return {};
      });
      const rejectedSignReply = await dispatchAndAwait('op-guardian-sign-rejected-ipc');
      expect(rejectedSignReply).toMatchObject({
        ok: false,
        errorOffscreenGuardian: {
          offscreenGuardianSubstep: 'execute_request',
          offscreenGuardianPass: 'initial',
          offscreenGuardianErrorClass: 'error',
          offscreenGuardianSignReason: 'no_response',
          offscreenGuardianSubmitGateReason: 'none'
        }
      });

      const missingEndpointsReply = await new Promise<Record<string, unknown>>(resolve => {
        const { endpoints: _none, ...bare } = request('op-guardian-no-endpoints');
        capturedListener!(bare, {}, resp => resolve(resp as Record<string, unknown>));
      });
      expect(missingEndpointsReply).toMatchObject({
        ok: false,
        errorBeforeSubmit: true,
        errorOffscreenGuardian: {
          offscreenGuardianSubstep: 'unobserved',
          offscreenGuardianPass: 'unavailable',
          offscreenGuardianErrorClass: 'error',
          offscreenGuardianSignReason: 'none',
          offscreenGuardianSubmitGateReason: 'none'
        }
      });
    } finally {
      G.__off.guardianExecuteRequest = previousExecute;
      G.chrome.runtime.sendMessage = previousSendMessage;
    }
  });

  it('dispatches storage-recovery ops with exact decoded arguments, endpoint pinning, and cedar pin adoption', async () => {
    const expectedRpcUrl = 'https://rpc.testnet.miden.io';
    const page = { files: ['AQID'], consumed: [['0xnote', '0xnull']], nextCursor: '0xnext' };
    G.__off.readRecoveryNoteFilesPage = jest.fn(async () => page);
    G.__off.restoreVerifiedRecoveryStoreInClient = jest.fn(async () => ({ verifiedAccounts: 1, verifiedNotes: 2 }));
    G.__off.useSdkRecoveryStore = jest.fn();
    await loadModule();
    const dispatchAndAwait = (method: string, argsB64: string[], op_id: string, extra: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>(resolve => {
        capturedListener!(
          {
            target: 'offscreen',
            type: 'OFFSCREEN_CALL',
            op_id,
            method,
            argsB64,
            deadline_ms: 1000,
            endpoints: SW_ENDPOINTS,
            ...extra
          },
          {},
          resp => resolve(resp as Record<string, unknown>)
        );
      });

    const badListReply = await dispatchAndAwait(
      'listRecoveryNoteFilesPage',
      [encodeArg(null), encodeArg([123]), encodeArg([]), encodeArg([])],
      'op-rec-bad-list'
    );
    expect(badListReply.ok).toBe(false);
    expect(badListReply.error).toContain('malformed arguments');

    const okListPageReply = await dispatchAndAwait(
      'listRecoveryNoteFilesPage',
      [encodeArg('0xcursor'), encodeArg(['0xret']), encodeArg(['0xqid']), encodeArg(['0xqcom'])],
      'op-rec-ok-list',
      { recoveryUsesCedarStore: true }
    );
    expect(okListPageReply.ok).toBe(true);
    expect(G.__off.useSdkRecoveryStore).toHaveBeenCalledTimes(1);
    expect(G.__off.useSdkRecoveryStore).toHaveBeenCalledWith(expectedRpcUrl, true);

    const repeatListPageReply = await dispatchAndAwait(
      'listRecoveryNoteFilesPage',
      [encodeArg('0xcursor'), encodeArg(['0xret']), encodeArg(['0xqid']), encodeArg(['0xqcom'])],
      'op-rec-repeat-list',
      { recoveryUsesCedarStore: true }
    );
    expect(repeatListPageReply.ok).toBe(true);
    expect(G.__off.useSdkRecoveryStore).toHaveBeenCalledTimes(1);

    const sameReloadReply = await new Promise<Record<string, unknown>>(resolve => {
      capturedListener!(
        {
          target: 'offscreen',
          type: 'OFFSCREEN_RELOAD_ENDPOINTS',
          endpoints: SW_ENDPOINTS,
          recoveryUsesCedarStore: true
        },
        {},
        resp => resolve(resp as Record<string, unknown>)
      );
    });
    expect(sameReloadReply.ok).toBe(true);
    expect(G.__off.useSdkRecoveryStore).toHaveBeenCalledTimes(1);

    const changedListPageReply = await dispatchAndAwait(
      'listRecoveryNoteFilesPage',
      [encodeArg('0xcursor'), encodeArg(['0xret']), encodeArg(['0xqid']), encodeArg(['0xqcom'])],
      'op-rec-changed-list',
      { recoveryUsesCedarStore: false }
    );
    expect(changedListPageReply.ok).toBe(true);
    expect(G.__off.useSdkRecoveryStore).toHaveBeenCalledTimes(2);
    expect(G.__off.useSdkRecoveryStore).toHaveBeenLastCalledWith(expectedRpcUrl, false);
    expect(G.__off.readRecoveryNoteFilesPage).toHaveBeenCalledWith(
      expect.anything(),
      {
        after: '0xcursor',
        retainedIdentities: ['0xret'],
        quarantinedIds: ['0xqid'],
        quarantinedCommitments: ['0xqcom']
      },
      expect.any(Function)
    );
    expect(JSON.parse(Buffer.from(String(okListPageReply.resultB64), 'base64').toString('utf8'))).toEqual(page);

    const removedImportReply = await dispatchAndAwait(
      'importPublicAccountBytes',
      [encodeArg('mtst1public'), encodeArg(expectedRpcUrl)],
      'op-rec-removed-import'
    );
    expect(removedImportReply).toMatchObject({
      ok: false,
      error: "Unknown offscreen method 'importPublicAccountBytes'"
    });

    const badRestoreReply = await dispatchAndAwait(
      'restoreVerifiedRecoveryStore',
      [encodeArg([123]), encodeArg([]), encodeArg(expectedRpcUrl)],
      'op-rec-bad-restore'
    );
    expect(badRestoreReply.ok).toBe(false);
    expect(badRestoreReply.error).toContain('malformed payload');

    const mismatchRestoreReply = await dispatchAndAwait(
      'restoreVerifiedRecoveryStore',
      [encodeArg(['AQID']), encodeArg(['BAU=']), encodeArg('https://other-endpoint.invalid')],
      'op-rec-mismatch-restore'
    );
    expect(mismatchRestoreReply).toMatchObject({ ok: false, errorName: 'WalletStorageUnavailableError' });
    expect(G.__off.restoreVerifiedRecoveryStoreInClient).not.toHaveBeenCalled();

    const okRestoreReply = await dispatchAndAwait(
      'restoreVerifiedRecoveryStore',
      [encodeArg(['AQID']), encodeArg(['BAU=', 'Bgc=']), encodeArg(expectedRpcUrl)],
      'op-rec-ok-restore'
    );
    expect(okRestoreReply.ok).toBe(true);
    expect(G.__off.restoreVerifiedRecoveryStoreInClient).toHaveBeenCalledWith(
      expect.anything(),
      { accountStatesB64: ['AQID'], noteFilesB64: ['BAU=', 'Bgc='] },
      expect.any(Function)
    );
    expect(JSON.parse(Buffer.from(String(okRestoreReply.resultB64), 'base64').toString('utf8'))).toEqual({
      verifiedAccounts: 1,
      verifiedNotes: 2
    });
  });

  it('ignores stale recoveryPinEpoch calls and clears the pin on unpinned reload', async () => {
    const expectedRpcUrl = 'https://rpc.testnet.miden.io';
    G.__off.readRecoveryNoteFilesPage = jest.fn(async () => ({ files: [], consumed: [], nextCursor: null }));
    G.__off.useSdkRecoveryStore = jest.fn();
    G.__off.clearSdkRecoveryStorePin = jest.fn();
    await loadModule();
    const dispatchAndAwait = (method: string, argsB64: string[], op_id: string, extra: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>(resolve => {
        capturedListener!(
          {
            target: 'offscreen',
            type: 'OFFSCREEN_CALL',
            op_id,
            method,
            argsB64,
            deadline_ms: 1000,
            endpoints: SW_ENDPOINTS,
            ...extra
          },
          {},
          resp => resolve(resp as Record<string, unknown>)
        );
      });
    const sendReload = (extra: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>(resolve => {
        capturedListener!(
          {
            target: 'offscreen',
            type: 'OFFSCREEN_RELOAD_ENDPOINTS',
            endpoints: SW_ENDPOINTS,
            ...extra
          },
          {},
          resp => resolve(resp as Record<string, unknown>)
        );
      });

    await sendReload({ recoveryUsesCedarStore: true, recoveryPinEpoch: 2, recoveryPinSource: 'sw-a' });
    expect(G.__off.useSdkRecoveryStore).toHaveBeenCalledTimes(1);
    expect(G.__off.useSdkRecoveryStore).toHaveBeenLastCalledWith(expectedRpcUrl, true);

    const staleCall = await dispatchAndAwait(
      'listRecoveryNoteFilesPage',
      [encodeArg(null), encodeArg([]), encodeArg([]), encodeArg([])],
      'op-stale-epoch',
      { recoveryUsesCedarStore: false, recoveryPinEpoch: 1, recoveryPinSource: 'sw-a' }
    );
    expect(staleCall.ok).toBe(true);
    expect(G.__off.useSdkRecoveryStore).toHaveBeenCalledTimes(1);

    const equalEpochSameSource = await dispatchAndAwait(
      'listRecoveryNoteFilesPage',
      [encodeArg(null), encodeArg([]), encodeArg([]), encodeArg([])],
      'op-equal-epoch-same-source',
      { recoveryUsesCedarStore: false, recoveryPinEpoch: 2, recoveryPinSource: 'sw-a' }
    );
    expect(equalEpochSameSource.ok).toBe(true);
    expect(G.__off.useSdkRecoveryStore).toHaveBeenCalledTimes(1);
    const clientBuildsBeforeRestart = G.__off.getMidenClient.mock.calls.length;

    // After an MV3 SW restart, a new recoveryPinSource starts at epoch 1 and must still be adopted.
    const restartedSwCall = await dispatchAndAwait(
      'listRecoveryNoteFilesPage',
      [encodeArg(null), encodeArg([]), encodeArg([]), encodeArg([])],
      'op-new-source',
      { recoveryUsesCedarStore: false, recoveryPinEpoch: 1, recoveryPinSource: 'sw-b' }
    );
    expect(restartedSwCall.ok).toBe(true);
    expect(G.__off.useSdkRecoveryStore).toHaveBeenCalledTimes(2);
    expect(G.__off.useSdkRecoveryStore).toHaveBeenLastCalledWith(expectedRpcUrl, false);
    expect(G.__off.getMidenClient).toHaveBeenCalledTimes(clientBuildsBeforeRestart + 1);

    // Also verify a new source matching the existing pin updates its source/epoch so later calls from sw-b are ordered.
    await sendReload({ recoveryUsesCedarStore: false, recoveryPinEpoch: 1, recoveryPinSource: 'sw-c' });
    expect(G.__off.useSdkRecoveryStore).toHaveBeenCalledTimes(2);
    const staleInSwC = await dispatchAndAwait(
      'listRecoveryNoteFilesPage',
      [encodeArg(null), encodeArg([]), encodeArg([]), encodeArg([])],
      'op-stale-sw-c',
      { recoveryUsesCedarStore: true, recoveryPinEpoch: 1, recoveryPinSource: 'sw-c' }
    );
    expect(staleInSwC.ok).toBe(true);
    expect(G.__off.useSdkRecoveryStore).toHaveBeenCalledTimes(2);

    await sendReload({ recoveryUsesCedarStore: null, recoveryPinEpoch: 2, recoveryPinSource: 'sw-c' });
    expect(G.__off.clearSdkRecoveryStorePin).toHaveBeenCalledTimes(1);

    const staleAfterUnpin = await dispatchAndAwait(
      'listRecoveryNoteFilesPage',
      [encodeArg(null), encodeArg([]), encodeArg([]), encodeArg([])],
      'op-stale-after-unpin',
      { recoveryUsesCedarStore: true, recoveryPinEpoch: 1, recoveryPinSource: 'sw-c' }
    );
    expect(staleAfterUnpin.ok).toBe(true);
    expect(G.__off.useSdkRecoveryStore).toHaveBeenCalledTimes(2);

    const staleReloadReply = await sendReload({
      recoveryUsesCedarStore: true,
      recoveryPinEpoch: 1,
      recoveryPinSource: 'sw-c'
    });
    expect(staleReloadReply).toMatchObject({ ok: false, error: 'stale recovery pin epoch' });
    expect(G.__off.useSdkRecoveryStore).toHaveBeenCalledTimes(2);
  });

  it('retries getOrCreateClient without throwing WasmClientPoisonedError when pin changes mid-build', async () => {
    G.__off.readRecoveryNoteFilesPage = jest.fn(async () => ({ files: [], consumed: [], nextCursor: null }));
    G.__off.useSdkRecoveryStore = jest.fn();
    G.__off.clearSdkRecoveryStorePin = jest.fn();
    let releaseFirstBuild!: () => void;
    let firstBuildStarted!: () => void;
    const firstBuildReady = new Promise<void>(resolve => {
      firstBuildStarted = resolve;
    });
    const fakeClient = { notes: { listPage: async () => [] } };
    await loadModule();
    let builds = 0;
    G.__off.getMidenClient = jest.fn(async () => {
      builds++;
      if (builds === 1) {
        firstBuildStarted();
        await new Promise<void>(resolve => {
          releaseFirstBuild = resolve;
        });
      }
      return fakeClient;
    });

    const callPromise = new Promise<Record<string, unknown>>(resolve => {
      capturedListener!(
        {
          target: 'offscreen',
          type: 'OFFSCREEN_CALL',
          op_id: 'op-pin-mid-build',
          method: 'listRecoveryNoteFilesPage',
          argsB64: [encodeArg(null), encodeArg([]), encodeArg([]), encodeArg([])],
          deadline_ms: 1000,
          endpoints: SW_ENDPOINTS
        },
        {},
        resp => resolve(resp as Record<string, unknown>)
      );
    });
    await firstBuildReady;

    await new Promise<Record<string, unknown>>(resolve => {
      capturedListener!(
        {
          target: 'offscreen',
          type: 'OFFSCREEN_RELOAD_ENDPOINTS',
          endpoints: SW_ENDPOINTS,
          recoveryUsesCedarStore: null,
          recoveryPinEpoch: 1,
          recoveryPinSource: 'sw-mid'
        },
        {},
        resp => resolve(resp as Record<string, unknown>)
      );
    });
    releaseFirstBuild();

    const reply = await callPromise;
    expect(reply.ok).toBe(true);
    expect(reply.errorName).toBeUndefined();
    expect(builds).toBe(2);
  });

  it('skips cancelled queued calls on mutex acquisition and handles verifyUnverifiedSwapNotes payloads', async () => {
    const verifyStep = { result: null, hasMore: false };
    const verifyUnverifiedSwapNotes = jest.fn(async () => verifyStep);
    await loadModule();
    G.__off.getMidenClient = jest.fn(async () => ({ verifyUnverifiedSwapNotes }));

    // Malformed payload is rejected.
    const badReply = await new Promise<Record<string, unknown>>(resolve => {
      capturedListener!(
        {
          target: 'offscreen',
          type: 'OFFSCREEN_CALL',
          op_id: 'op-verify-bad',
          method: 'verifyUnverifiedSwapNotes',
          argsB64: [encodeArg(['7']), encodeArg([]), encodeArg(null), encodeArg('not-an-array')],
          deadline_ms: 1000,
          endpoints: SW_ENDPOINTS
        },
        {},
        resp => resolve(resp as Record<string, unknown>)
      );
    });
    expect(badReply.ok).toBe(false);

    // Valid payload passes priorityOrderIds and encodes { result, hasMore }.
    const okReply = await new Promise<Record<string, unknown>>(resolve => {
      capturedListener!(
        {
          target: 'offscreen',
          type: 'OFFSCREEN_CALL',
          op_id: 'op-verify-ok',
          method: 'verifyUnverifiedSwapNotes',
          argsB64: [encodeArg(['7', '9']), encodeArg(['0xs']), encodeArg({ '7': ['f1'] }), encodeArg(['9'])],
          deadline_ms: 1000,
          endpoints: SW_ENDPOINTS
        },
        {},
        resp => resolve(resp as Record<string, unknown>)
      );
    });
    expect(okReply.ok).toBe(true);
    expect(verifyUnverifiedSwapNotes).toHaveBeenCalledWith(['7', '9'], expect.anything(), ['0xs'], { '7': ['f1'] }, [
      '9'
    ]);
    expect(JSON.parse(Buffer.from(okReply.resultB64 as string, 'base64').toString('utf8'))).toEqual(verifyStep);

    // OFFSCREEN_CANCEL prevents a queued call from dispatching when it later runs.
    verifyUnverifiedSwapNotes.mockClear();
    expect(
      capturedListener!({ target: 'offscreen', type: 'OFFSCREEN_CANCEL', op_id: 'op-cancelled' }, {}, () => {})
    ).toBe(false);
    const cancelledReply = await new Promise<Record<string, unknown>>(resolve => {
      capturedListener!(
        {
          target: 'offscreen',
          type: 'OFFSCREEN_CALL',
          op_id: 'op-cancelled',
          method: 'verifyUnverifiedSwapNotes',
          argsB64: [encodeArg(['7'])],
          deadline_ms: 1000,
          endpoints: SW_ENDPOINTS
        },
        {},
        resp => resolve(resp as Record<string, unknown>)
      );
    });
    expect(cancelledReply).toMatchObject({ ok: false, op_id: 'op-cancelled', errorName: 'OperationAbortedError' });
    expect(verifyUnverifiedSwapNotes).not.toHaveBeenCalled();

    // FIFO eviction caps cancelledOpIds at 256 so the oldest cancelled op is no longer blocked.
    for (let i = 0; i < 256; i++) {
      capturedListener!({ target: 'offscreen', type: 'OFFSCREEN_CANCEL', op_id: `op-fill-${i}` }, {}, () => {});
    }
    capturedListener!({ target: 'offscreen', type: 'OFFSCREEN_CANCEL', op_id: 'op-fill-256' }, {}, () => {});
    const evictedReply = await new Promise<Record<string, unknown>>(resolve => {
      capturedListener!(
        {
          target: 'offscreen',
          type: 'OFFSCREEN_CALL',
          op_id: 'op-fill-0',
          method: 'verifyUnverifiedSwapNotes',
          argsB64: [encodeArg(['7'])],
          deadline_ms: 1000,
          endpoints: SW_ENDPOINTS
        },
        {},
        resp => resolve(resp as Record<string, unknown>)
      );
    });
    expect(evictedReply.ok).toBe(true);
    expect(verifyUnverifiedSwapNotes).toHaveBeenCalledTimes(1);

    // OFFSCREEN_CANCEL arriving while getOrCreateClient() is pending prevents OFFSCREEN_OP_STARTED and dispatch().
    verifyUnverifiedSwapNotes.mockClear();
    const sentMessages: Array<Record<string, unknown>> = [];
    const sendSpy = chrome.runtime.sendMessage as unknown as jest.Mock;
    sendSpy.mockImplementation((msg: Record<string, unknown>) => {
      sentMessages.push(msg);
      return Promise.resolve(undefined);
    });
    let releaseInit!: () => void;
    let initStarted!: () => void;
    const initReady = new Promise<void>(resolve => {
      initStarted = resolve;
    });
    G.__off.getMidenClient = jest.fn(async () => {
      initStarted();
      await new Promise<void>(resolve => {
        releaseInit = resolve;
      });
      return { verifyUnverifiedSwapNotes };
    });
    capturedListener!(
      { target: 'offscreen', type: 'OFFSCREEN_RELOAD_ENDPOINTS', endpoints: SW_ENDPOINTS },
      {},
      () => {}
    );
    const pendingReply = new Promise<Record<string, unknown>>(resolve => {
      capturedListener!(
        {
          target: 'offscreen',
          type: 'OFFSCREEN_CALL',
          op_id: 'op-cancel-during-init',
          method: 'verifyUnverifiedSwapNotes',
          argsB64: [encodeArg(['7'])],
          deadline_ms: 1000,
          endpoints: SW_ENDPOINTS
        },
        {},
        resp => resolve(resp as Record<string, unknown>)
      );
    });
    await initReady;
    capturedListener!({ target: 'offscreen', type: 'OFFSCREEN_CANCEL', op_id: 'op-cancel-during-init' }, {}, () => {});
    releaseInit();
    expect(await pendingReply).toMatchObject({
      ok: false,
      op_id: 'op-cancel-during-init',
      errorName: 'OperationAbortedError'
    });
    expect(sentMessages.some(msg => msg.type === 'OFFSCREEN_OP_STARTED' && msg.op_id === 'op-cancel-during-init')).toBe(
      false
    );
    expect(verifyUnverifiedSwapNotes).not.toHaveBeenCalled();
  });

  it('emits closed errorTimeoutOrigin on timeout failures and omits it on non-timeout or reconstructed failures', async () => {
    await loadModule();
    const prevSync = G.__off.clientSyncState;
    try {
      const dispatch = (op_id: string, method: string, argsB64: string[]) =>
        new Promise<Record<string, unknown>>(resolve => {
          capturedListener!(
            {
              target: 'offscreen',
              type: 'OFFSCREEN_CALL',
              op_id,
              method,
              argsB64,
              deadline_ms: null,
              endpoints: SW_ENDPOINTS
            },
            {},
            resp => resolve(resp as Record<string, unknown>)
          );
        });

      const rpcTimeout = Object.assign(new Error('RPC "tip" timed out after 4000ms'), { name: 'RpcTimeoutError' });
      G.__off.clientSyncState = jest.fn(async () => {
        throw rpcTimeout;
      });
      const rpcReply = await dispatch('op-timeout-rpc', 'syncState', []);
      expect(rpcReply).toMatchObject({ ok: false, errorName: 'RpcTimeoutError', errorTimeoutOrigin: 'rpc_timeout' });

      const ordinary = new Error('ordinary sync failure');
      G.__off.clientSyncState = jest.fn(async () => {
        throw ordinary;
      });
      const ordinaryReply = await dispatch('op-timeout-none', 'syncState', []);
      expect(ordinaryReply.errorTimeoutOrigin).toBeUndefined();

      const { WasmClientPoisonedError } = await import('lib/miden/sdk/wasm-client-poison');
      G.__off.clientSyncState = jest.fn(async () => {
        throw new WasmClientPoisonedError('watchdog', rpcTimeout);
      });
      const poisonReply = await dispatch('op-timeout-poison', 'syncState', []);
      expect(poisonReply.errorTimeoutOrigin).toBeUndefined();
    } finally {
      G.__off.clientSyncState = prevSync;
    }
  });
});
