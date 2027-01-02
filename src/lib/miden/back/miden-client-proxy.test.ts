/* eslint-disable import/first */
/**
 * Tests for the SW-side `MidenClientProxy` (issue #260, slice 1).
 *
 * Coverage:
 *   - flag routing: OFF → inline `getMidenClient().getAccount`; ON → offscreen.
 *   - the OFFSCREEN_CALL envelope the proxy emits (target/type/op_id/method/
 *     argsB64/deadline_ms) and the serialize round-trip back to an Account.
 *   - the per-op deadline → closeDocument + reopen + reject-ALL-in-flight with
 *     OperationAbortedError.
 *   - the §4 downgrade: a real prove in flight turns a read deadline into a
 *     reject-without-kill (doc survives).
 *
 * The real `offscreen-prover` + `offscreen-codec` run against a hand-rolled
 * chrome.offscreen/runtime mock (mirroring offscreen-prover.test.ts). The SDK
 * (`Account`/`getWasmOrThrow`) and the inline `getMidenClient` are mocked via a
 * global `__px` control object so each branch is fully deterministic.
 */

const G = globalThis as any;

// Marks the file as a module so its top-level helpers stay file-scoped.
// eslint-disable-next-line jest/no-export
export {};

jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  const g = globalThis as any;
  return {
    getWasmOrThrow: (...a: any[]) => g.__px.getWasmOrThrow(...a),
    Address: {
      fromAccountId: (accountId: { canonical: string }) => ({ toBech32: () => accountId.canonical })
    },
    NetworkId: { testnet: () => 'testnet' },
    Account: { deserialize: (...a: any[]) => g.__px.accountDeserialize(...a) },
    // Slice 5: the flag-on offscreen consume re-hydrates the serialized
    // TransactionResult on the SW side.
    TransactionResult: { deserialize: (...a: any[]) => g.__px.txResultDeserialize(...a) },
    // The inline dry run deserializes the request it executes.
    TransactionRequest: { deserialize: (...a: any[]) => g.__px.txRequestDeserialize(...a) },
    // A write's effect-checked signer reads what the offscreen execute asks it to sign.
    SigningInputs: { deserialize: (...a: any[]) => g.__px.signingInputsDeserialize(...a) },
    SigningInputsType: { TransactionSummary: 0, Arbitrary: 1, Blind: 2 }
  };
});

// The stall flag is driven by the test; the error class stays real.
jest.mock('lib/miden/storage-health', () => {
  const g = globalThis as any;
  return {
    ...jest.requireActual('lib/miden/storage-health'),
    checkStorage: async () => {
      await g.__px.probeGate;
      return g.__px.storageStalled;
    },
    isStorageStalledNow: async () => g.__px.storageStalled
  };
});

// The dry run's request preparation, which reads the account through the client, answered here.
jest.mock('lib/miden/sdk/custom-request', () => {
  const g = globalThis as any;
  return { prepareCustomRequestBytes: (...a: any[]) => g.__px.prepareCustomRequestBytes(...a) };
});

// The public backfill binds each read to the wallet generation. The hook, when a test installs one, sees the
// real reader so a displacement can be applied on a chosen read; every other call is that reader.
jest.mock('lib/miden/guardian/history-storage', () => {
  const actual = jest.requireActual('lib/miden/guardian/history-storage');
  const g = globalThis as any;
  return {
    ...actual,
    readExistingGuardianHistoryGeneration: () => {
      const hook = g.__px?.readExistingGuardianHistoryGeneration;
      if (typeof hook === 'function') return hook(actual.readExistingGuardianHistoryGeneration);
      return actual.readExistingGuardianHistoryGeneration();
    },
    readGuardianHistoryGeneration: () => {
      const hook = g.__px?.readGuardianHistoryGeneration;
      if (typeof hook === 'function') return hook(actual.readGuardianHistoryGeneration);
      return actual.readGuardianHistoryGeneration();
    }
  };
});

// The pending-note recovery's node reads, which run in this realm without the lock.
jest.mock('lib/miden/sdk/recovery-public-notes', () => {
  const g = globalThis as any;
  class PartialPublicNoteMissingError extends Error {
    constructor(readonly noteFiles: Uint8Array[]) {
      super('Public output note is missing from the node');
      this.name = 'PartialPublicNoteMissingError';
    }
  }
  return {
    PartialPublicNoteMissingError,
    readRecoverablePublicNotes: (...a: any[]) => g.__px.readRecoverablePublicNotes(...a),
    readGuardianHistoryP2ideNoteFiles: (...a: any[]) => g.__px.readGuardianHistoryP2ideNoteFiles(...a),
    resolveRecoveryScanRange: (...a: any[]) => g.__px.resolveRecoveryScanRange(...a)
  };
});

jest.mock('lib/miden/sdk/guardian-history', () => {
  const actual = jest.requireActual('lib/miden/sdk/guardian-history');
  const g = globalThis as any;
  return {
    ...actual,
    decodeGuardianSummaryWithCandidates: (...a: any[]) => g.__px.decodeGuardianSummaryWithCandidates(...a)
  };
});

jest.mock('lib/miden/sdk/miden-client', () => {
  const g = globalThis as any;
  return {
    getMidenClient: (...a: any[]) => g.__px.getMidenClient(...a),
    getCurrentWasmLockHold: () => g.__px.inlineHold,
    assertWasmHoldCurrent: (hold: unknown) => {
      if (hold !== g.__px.inlineHold) {
        if (g.__px.poisonOnHoldMismatch) {
          const { WasmClientPoisonedError } = jest.requireActual('lib/miden/sdk/wasm-client-poison');
          throw new WasmClientPoisonedError('watchdog', new Error('hold replaced'));
        }
        throw new Error('hold replaced');
      }
    },
    // The flag-off consume takes the CALLER lock itself (byte-identical to the
    // old switch-under-lock); route through the control so tests can assert it.
    withWasmClientLock: (...a: any[]) => g.__px.withWasmClientLock(...a),
    withHoldSigner: (...a: any[]) => g.__px.withHoldSigner(...a),
    retireWasmClientForCaughtTrap: (...a: any[]) => g.__px.retireWasmClientForCaughtTrap(...a),
    retireWasmClientForUnheldTrap: (...a: any[]) => g.__px.retireWasmClientForUnheldTrap(...a)
  };
});
jest.mock('../sdk/miden-client', () => jest.requireMock('lib/miden/sdk/miden-client'));

jest.mock('lib/miden/swap/fee-context', () => {
  const g = globalThis as any;
  return { readSwapFeeContext: (...a: any[]) => g.__px.readSwapFeeContext(...a) };
});

// A runtime id makes this realm an extension, so endpoint reset uses the polyfill's storage. The shared mock has
// no remove; this file's copy does, and it forgets the key.
jest.mock('webextension-polyfill', () => {
  const actual = jest.requireActual('../../../../__mocks__/webextension-polyfill');
  const browser = actual.default;
  const stored: Record<string, unknown> = {};
  const local = {
    async get(keys: string[] | Record<string, unknown>) {
      if (!Array.isArray(keys)) return { ...stored };
      const items: Record<string, unknown> = {};
      for (const key of keys) items[key] = stored[key];
      return items;
    },
    async set(items: Record<string, unknown>) {
      Object.assign(stored, items);
    },
    async remove(keys: string[]) {
      for (const key of keys) delete stored[key];
    }
  };
  const wrapped = { ...browser, storage: { ...browser.storage, local } };
  return { __esModule: true, ...wrapped, default: wrapped };
});

import { WASM_LOCK_SYNC_WATCHDOG_MS } from 'lib/miden/sdk/wasm-client-poison';

import { decodeArg } from './offscreen-codec';
import type { OffscreenSignRequest } from './offscreen-codec';

// Use the REAL offscreen-prover (issue #260, slice 5): ensureOffscreenDocument /
// forceClose drive the chrome mock, and the criticalOp counters are the genuine
// module state the write path increments — so a "read deadline while a write is
// in flight" downgrade is exercised against real bookkeeping, not a stub.

type OnMessageListener = (msg: any, sender: any, sendResponse: (r?: any) => void) => boolean | undefined;
type WasmLockHold = import('lib/miden/sdk/miden-client').WasmLockHold;

let fakeChrome: any;
let docExists = false;

function installChromeMock(opts: { withOffscreen?: boolean } = {}) {
  const { withOffscreen = true } = opts;
  docExists = false;
  fakeChrome = {
    runtime: {
      id: 'this-extension',
      getURL: (path: string) => `chrome-extension://this-extension/${path}`,
      sendMessage: jest.fn(),
      onMessage: {
        listeners: [] as OnMessageListener[],
        addListener: jest.fn((l: OnMessageListener) => {
          fakeChrome.runtime.onMessage.listeners.push(l);
        }),
        removeListener: jest.fn((l: OnMessageListener) => {
          fakeChrome.runtime.onMessage.listeners = fakeChrome.runtime.onMessage.listeners.filter(
            (x: OnMessageListener) => x !== l
          );
        })
      }
    }
  };
  if (withOffscreen) {
    fakeChrome.offscreen = {
      createDocument: jest.fn(async () => {
        docExists = true;
      }),
      closeDocument: jest.fn(async () => {
        docExists = false;
      }),
      hasDocument: jest.fn(async () => docExists),
      Reason: { WORKERS: 'WORKERS' }
    };
  }
  G.chrome = fakeChrome;
}

/** Resolve the reopen/open ready gate. */
function fireReady() {
  const sender = { id: fakeChrome.runtime.id, url: fakeChrome.runtime.getURL('offscreen.html') };
  for (const l of fakeChrome.runtime.onMessage.listeners) l({ type: 'OFFSCREEN_READY' }, sender, () => {});
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const ORDER_NOTE_ID = `0x${'ab'.repeat(32)}`;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let ORIGINAL_FLAG: string | undefined;

function resetControl() {
  G.__px = {
    storageStalled: false,
    getWasmOrThrow: jest.fn(async () => ({})),
    accountDeserialize: jest.fn((bytes: Uint8Array) => ({ __account: Array.from(bytes) })),
    // Slice 5: rehydrate a serialized TransactionResult on the SW side.
    txResultDeserialize: jest.fn((bytes: Uint8Array) => ({ __txResult: Array.from(bytes) })),
    txRequestDeserialize: jest.fn((bytes: Uint8Array) => ({ __request: Array.from(bytes) })),
    signingInputsDeserialize: jest.fn(() => ({ variantType: 1, free: jest.fn() })),
    prepareCustomRequestBytes: jest.fn(async (_client: unknown, _account: string, bytes: Uint8Array) => bytes),
    inlineGetAccount: jest.fn(async () => ({ __inlineAccount: true })),
    inlineGetGuardianDriftCommitment: jest.fn(async () => null),
    inlineGetBalanceVaultSnapshot: jest.fn(async () => null),
    // The inline (flag-off) client also exposes the slice-3/4/5 methods so the
    // flag-off pass-through of each is assertable against a spy.
    inlineSyncState: jest.fn(async () => ({ __syncSummary: true, blockNum: () => 5000 })),
    // Slice 6b: the flag-off pass-through of the structural commit-wait.
    inlineWaitForTransactionCommit: jest.fn(async () => {}),
    // Slice 7b: the flag-off pass-through of the private-note relay.
    inlineSendPrivateNote: jest.fn(async () => {}),
    inlineRelayPrivateNoteById: jest.fn(async () => {}),
    inlineRelayPrivateNoteFileBytes: jest.fn(async () => {}),
    inlineRelayPrivateNoteB64: jest.fn(async () => new Uint8Array([9, 9])),
    inlineIsOutputNoteConsumed: jest.fn(async () => false),
    inlineExportNote: jest.fn(async () => new Uint8Array([1, 2, 3])),
    inlineGetInputNoteDetails: jest.fn(async () => [{ __inlineDetail: true }]),
    inlineGetDetailsCommitmentMatches: jest.fn(async () => [{ notes: [{ __inlineDetail: true }], uncommitted: 1 }]),
    inlineGetConsumableNoteDtos: jest.fn(async () => [{ __inlineConsumable: true }]),
    inlineBuildPswapCancelRequest: jest.fn(async () => new Uint8Array([20, 14, 7, 6])),
    inlineBuildPswapConsumeRequest: jest.fn(async () => new Uint8Array([21, 15, 8, 7])),
    inlineBuildClaimPacketConsumeRequest: jest.fn(async () => new Uint8Array([15, 16, 17])),
    inlineBuildClaimPacketCreateRequest: jest.fn(async () => ({
      requestBytes: new Uint8Array([1, 2, 3]),
      approvedOutputNoteIds: ['0xn0'],
      packetRecord: { packId: 'p1' },
      secretBundle: { packId: 'p1' },
      shareUrls: ['https://bread.miden.xyz/claim#v=1&p=test']
    })),
    inlineConsumeNoteId: jest.fn(async () => ({ __inlineTxResult: true })),
    // Slice 5b: the flag-off passthrough of each remaining non-guardian write.
    inlineSendTransaction: jest.fn(async () => ({ __inlineSendResult: true })),
    inlineSwapTransaction: jest.fn(async () => ({ __inlineSwapResult: true })),
    inlineNewTransaction: jest.fn(async () => ({ __inlineNewResult: true })),
    readSwapFeeContext: jest.fn(async (scope?: string) => ({
      scope: scope ?? 'testnet|default',
      nativeAssetId: 'mtst1qfee',
      feeFaucetId: null,
      baseFee: 7n
    })),
    // Slice 7a: the flag-off passthrough of the deferred reach-through reads. The
    // raw client (`.client`) exposes getSyncHeight / sync / pswap.lineage; the
    // interface exposes getInputNote / importNoteBytes. The live-record returns are
    // shaped exactly as the shared reducers read them.
    inlineGetSyncHeight: jest.fn(async () => 4242),
    inlineSync: jest.fn(async () => ({ blockNum: () => 5000 })),
    inlineLineage: jest.fn(async () => ({
      orderId: () => '77',
      currentTipNoteId: () => ({ toString: () => '0xtip' }),
      currentDepth: () => 2,
      state: () => 1,
      remainingOffered: () => 10n,
      remainingRequested: () => 20n
    })),
    inlineLineages: jest.fn(async () => [
      {
        orderId: () => '77',
        currentTipNoteId: () => ({ toString: () => '0xtip' }),
        currentDepth: () => 2,
        state: () => 1,
        remainingOffered: () => 9007199254740993n,
        remainingRequested: () => 20n
      },
      {
        orderId: () => '88',
        currentTipNoteId: () => ({ toString: () => '0xtip88' }),
        currentDepth: () => 0,
        state: () => 0,
        remainingOffered: () => 30n,
        remainingRequested: () => 40n
      }
    ]),
    inlineGetInputNote: jest.fn(async () => ({
      metadata: () => ({ noteType: () => 1 }),
      details: () => {
        throw new Error('note details unavailable');
      }
    })),
    inlineGetTransactionCommitState: jest.fn(async () => 'committed'),
    inlineImportNoteBytes: jest.fn(async () => '0ximportedid'),
    inlineDrainPrivateNoteTransport: jest.fn(async () => {}),
    inlineImportRecoveryNoteBytes: jest.fn(async () => ({ imported: 2, failures: 0 })),
    inlineImportRecoveryNoteFiles: jest.fn(async () => ({ imported: 3, failures: 0 })),
    readRecoverablePublicNotes: jest.fn(async () => ({
      noteFiles: [new Uint8Array([4]), new Uint8Array([5, 6])],
      failures: 1,
      saturated: false
    })),
    readGuardianHistoryP2ideNoteFiles: jest.fn(async () => []),
    decodeGuardianSummaryWithCandidates: jest.fn(async () => ({
      summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
      p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [] }
    })),
    resolveRecoveryScanRange: jest.fn(async () => ({ startBlock: 7, latestBlock: 99 })),
    inlineImportGuardianHistoryP2ideNotes: jest.fn(async () => undefined),
    inlineDecodeGuardianHistory: jest.fn(async () => ({ __inlineSummary: true })),
    inlineGetGuardianResultCommitment: jest.fn(async () => '0xinlinecommitment'),
    inlineHold: { mock: 'inline-hold' },
    // A real pass-through lock so the flag-off "caller lock preserved" assertion
    // is meaningful (spy call count) while still executing the wrapped op.
    withWasmClientLock: jest.fn(async (fn: (hold: unknown) => Promise<unknown>) => fn(G.__px.inlineHold)),
    withHoldSigner: jest.fn(async (_hold: unknown, _signer: unknown, run: () => Promise<unknown>) => run()),
    retireWasmClientForCaughtTrap: jest.fn(),
    retireWasmClientForUnheldTrap: jest.fn(),
    getMidenClient: jest.fn(async () => ({
      getAccount: (...a: any[]) => G.__px.inlineGetAccount(...a),
      syncState: (...a: any[]) => G.__px.inlineSyncState(...a),
      waitForTransactionCommit: (...a: any[]) => G.__px.inlineWaitForTransactionCommit(...a),
      sendPrivateNote: (...a: any[]) => G.__px.inlineSendPrivateNote(...a),
      relayPrivateNoteById: (...a: any[]) => G.__px.inlineRelayPrivateNoteById(...a),
      relayPrivateNoteFileBytes: (...a: any[]) => G.__px.inlineRelayPrivateNoteFileBytes(...a),
      relayPrivateNoteB64: (...a: any[]) => G.__px.inlineRelayPrivateNoteB64(...a),
      isOutputNoteConsumed: (...a: any[]) => G.__px.inlineIsOutputNoteConsumed(...a),
      exportNote: (...a: any[]) => G.__px.inlineExportNote(...a),
      getInputNoteDetails: (...a: any[]) => G.__px.inlineGetInputNoteDetails(...a),
      getDetailsCommitmentMatches: (...a: any[]) => G.__px.inlineGetDetailsCommitmentMatches(...a),
      getTransactionCommitState: (...a: any[]) => G.__px.inlineGetTransactionCommitState(...a),
      getConsumableNoteDtos: (...a: any[]) => G.__px.inlineGetConsumableNoteDtos(...a),
      getGuardianDriftCommitment: (...args: unknown[]) => G.__px.inlineGetGuardianDriftCommitment(...args),
      getBalanceVaultSnapshot: (...args: unknown[]) => G.__px.inlineGetBalanceVaultSnapshot(...args),
      buildPswapCancelRequest: (...a: any[]) => G.__px.inlineBuildPswapCancelRequest(...a),
      buildPswapConsumeRequest: (...a: any[]) => G.__px.inlineBuildPswapConsumeRequest(...a),
      buildClaimPacketConsumeRequest: (...a: any[]) => G.__px.inlineBuildClaimPacketConsumeRequest(...a),
      buildClaimPacketCreateRequest: (...a: any[]) => G.__px.inlineBuildClaimPacketCreateRequest(...a),
      consumeNoteId: (...a: any[]) => G.__px.inlineConsumeNoteId(...a),
      sendTransaction: (...a: any[]) => G.__px.inlineSendTransaction(...a),
      swapTransaction: (...a: any[]) => G.__px.inlineSwapTransaction(...a),
      newTransaction: (...a: any[]) => G.__px.inlineNewTransaction(...a),
      // Slice 7a: getInputNote / importNoteBytes are interface methods; the sync
      // height + pswap lineage are reached through the raw `.client`.
      getInputNote: (...a: any[]) => G.__px.inlineGetInputNote(...a),
      importNoteBytes: (...a: any[]) => G.__px.inlineImportNoteBytes(...a),
      drainPrivateNoteTransport: (...a: any[]) => G.__px.inlineDrainPrivateNoteTransport(...a),
      importRecoveryNoteBytes: (...a: any[]) => G.__px.inlineImportRecoveryNoteBytes(...a),
      importRecoveryNoteFiles: (...a: any[]) => G.__px.inlineImportRecoveryNoteFiles(...a),
      decodeGuardianHistory: (...a: any[]) => G.__px.inlineDecodeGuardianHistory(...a),
      importGuardianHistoryP2ideNotes: G.__px.inlineImportGuardianHistoryP2ideNotes,
      getGuardianResultCommitment: (...a: any[]) => G.__px.inlineGetGuardianResultCommitment(...a),
      client: {
        getSyncHeight: (...a: any[]) => G.__px.inlineGetSyncHeight(...a),
        sync: (...a: any[]) => G.__px.inlineSync(...a),
        pswap: {
          lineage: (orderId: string | bigint) => G.__px.inlineLineage(orderId),
          lineages: () => G.__px.inlineLineages()
        }
      }
    }))
  };
}

/**
 * Set the flag, reset module registry, and import a fresh proxy. The realm starts with nothing stored and,
 * unless `overridesLoaded` is false, has run its first override load, as start() does before any message
 * reaches the offscreen document (#1482).
 */
async function loadProxy(flagOn: boolean, { overridesLoaded = true }: { overridesLoaded?: boolean } = {}) {
  if (flagOn) process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
  else delete process.env.MIDEN_USE_OFFSCREEN_CLIENT;
  jest.resetModules();
  const endpoints = await import('lib/miden-chain/effective-endpoints');
  await endpoints.clearEndpointOverride();
  if (overridesLoaded) await endpoints.loadEndpointOverrides();
  return import('./miden-client-proxy');
}

function tryReadAccount(proxy: object, accountId: string): Promise<unknown> {
  const method: unknown = Reflect.get(proxy, 'tryGetAccount');
  if (typeof method !== 'function') throw new Error('midenClientProxy.tryGetAccount is missing');
  return Promise.resolve(Reflect.apply(method, proxy, [accountId]));
}

beforeEach(() => {
  ORIGINAL_FLAG = process.env.MIDEN_USE_OFFSCREEN_CLIENT;
  resetControl();
  installChromeMock();
});

afterEach(() => {
  if (ORIGINAL_FLAG === undefined) delete process.env.MIDEN_USE_OFFSCREEN_CLIENT;
  else process.env.MIDEN_USE_OFFSCREEN_CLIENT = ORIGINAL_FLAG;
  delete G.chrome;
});

describe('MidenClientProxy — flag routing', () => {
  it('the try-lock read reports busy without waiting', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(JSON.stringify({ ran: false })).toString('base64'),
      durationMs: 0
    }));

    const read = tryReadAccount(midenClientProxy, 'busy-fee-account');
    await flush();
    fireReady();
    const result = await read;

    expect(result).toEqual({ ran: false });
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'tryGetAccount',
        argsB64: ['s:"busy-fee-account"'],
        deadline_ms: 15_000
      })
    );
    expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
    expect(G.__px.getMidenClient).not.toHaveBeenCalled();
    expect(G.__px.accountDeserialize).not.toHaveBeenCalled();
  });

  it('the try-lock inline read runs under the caller hold', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const { withWasmClientLock, getCurrentWasmLockHold } = await import('lib/miden/sdk/miden-client');
    const account = { __inlineFeeAccount: true };
    let callerHold: unknown;
    let holdAtRead: unknown;
    G.__px.inlineGetAccount.mockImplementation(async () => {
      holdAtRead = getCurrentWasmLockHold();
      return account;
    });

    const result = await withWasmClientLock(async hold => {
      callerHold = hold;
      return tryReadAccount(midenClientProxy, 'inline-fee-account');
    });

    expect(result).toEqual({ ran: true, account });
    expect(holdAtRead).toBe(callerHold);
    expect(G.__px.withWasmClientLock).toHaveBeenCalledTimes(1);
    expect(G.__px.inlineGetAccount).toHaveBeenCalledWith('inline-fee-account');
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag OFF → getAccount goes inline (getMidenClient), never touches offscreen', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const result = await midenClientProxy.getAccount('acc-1');

    expect(G.__px.getMidenClient).toHaveBeenCalledTimes(1);
    expect(G.__px.inlineGetAccount).toHaveBeenCalledWith('acc-1');
    expect(result).toEqual({ __inlineAccount: true });
    // No offscreen doc created, no message sent, no rehydrate.
    expect(fakeChrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
    expect(G.__px.accountDeserialize).not.toHaveBeenCalled();
  });

  it('flag ON but no chrome.offscreen API → falls back inline', async () => {
    installChromeMock({ withOffscreen: false });
    const { midenClientProxy } = await loadProxy(true);
    const result = await midenClientProxy.getAccount('acc-2');

    expect(G.__px.inlineGetAccount).toHaveBeenCalledWith('acc-2');
    expect(result).toEqual({ __inlineAccount: true });
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON → getAccount routes through the offscreen proxy and rehydrates the Account', async () => {
    const { midenClientProxy } = await loadProxy(true);
    // Offscreen echoes op_id + returns serialized [7,7,7] bytes.
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from([7, 7, 7]).toString('base64'),
      durationMs: 3
    }));

    const p = midenClientProxy.getAccount('acc-3');
    await flush();
    fireReady(); // let ensureOffscreenDocument resolve
    const account = await p;

    // Never used the inline client.
    expect(G.__px.getMidenClient).not.toHaveBeenCalled();
    // Emitted exactly one OFFSCREEN_CALL envelope with the right shape.
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.target).toBe('offscreen');
    expect(env.type).toBe('OFFSCREEN_CALL');
    expect(typeof env.op_id).toBe('string');
    expect(env.method).toBe('getAccount');
    expect(env.deadline_ms).toBe(15_000);
    expect(env.argsB64).toEqual(['s:"acc-3"']); // encodeArg('acc-3')
    // Rehydrated via Account.deserialize on the SW side, WASM ensured first.
    expect(G.__px.getWasmOrThrow).toHaveBeenCalledTimes(1);
    expect(G.__px.accountDeserialize).toHaveBeenCalledTimes(1);
    expect(account).toEqual({ __account: [7, 7, 7] });
  });

  it('flag ON → getAccount returns null when the offscreen result is null (no rehydrate)', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));

    const p = midenClientProxy.getAccount('missing');
    await flush();
    fireReady();
    const account = await p;

    expect(account).toBeNull();
    expect(G.__px.accountDeserialize).not.toHaveBeenCalled();
  });

  it('flag ON → an ok:false offscreen response rejects the caller', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: false,
      op_id: env.op_id,
      error: 'boom in offscreen'
    }));

    const p = midenClientProxy.getAccount('acc').catch((e: Error) => e);
    await flush();
    fireReady();
    const err = await p;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('boom in offscreen');
  });

  it('routes pending-note recovery chunks inline when the offscreen client is disabled', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const noteBytes = [new Uint8Array([1, 2]), new Uint8Array([3])];

    await midenClientProxy.drainPrivateNoteTransport();
    const imported = await midenClientProxy.importRecoveryNoteBytes(noteBytes);
    const scanRange = await midenClientProxy.resolveRecoveryScanRange(1_700_000_000);
    const publicCount = await midenClientProxy.recoverPublicNotesRange('mtst1guardian', 100, 200);

    // The drain, the proposal import and the public import: the two node reads take no lock.
    expect(G.__px.withWasmClientLock).toHaveBeenCalledTimes(3);
    expect(G.__px.inlineDrainPrivateNoteTransport).toHaveBeenCalledTimes(1);
    expect(G.__px.inlineImportRecoveryNoteBytes).toHaveBeenCalledWith(noteBytes, G.__px.inlineHold);
    expect(G.__px.resolveRecoveryScanRange).toHaveBeenCalledWith(1_700_000_000);
    expect(G.__px.readRecoverablePublicNotes).toHaveBeenCalledWith('mtst1guardian', 100, 200, 0);
    expect(G.__px.inlineImportRecoveryNoteFiles).toHaveBeenCalledWith(
      [new Uint8Array([4]), new Uint8Array([5, 6])],
      G.__px.inlineHold
    );
    expect(imported).toEqual({ imported: 2, failures: 0 });
    expect(scanRange).toEqual({ startBlock: 7, latestBlock: 99 });
    // The read's failures add to the import's.
    expect(publicCount).toEqual({ imported: 3, failures: 1, saturated: false, nextNoteOffset: undefined });
  });

  it('routes proposal-note import through offscreen and preserves note bytes', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const sdkResult = { imported: 1, failures: 0 };
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(JSON.stringify(sdkResult)).toString('base64'),
      durationMs: 2
    }));

    const pending = midenClientProxy.importRecoveryNoteBytes([new Uint8Array([7, 8, 9])]);
    await flush();
    fireReady();
    const result = await pending;

    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('importRecoveryNoteBytes');
    expect(env.deadline_ms).toBe(60_000);
    expect(env.argsB64).toEqual([`s:["${Buffer.from([7, 8, 9]).toString('base64')}"]`]);
    expect(result).toEqual(sdkResult);
  });

  it('decodes history entries in the service worker without offscreen IPC or WASM lock when flag is ON', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const decoded = await midenClientProxy.decodeGuardianHistoryWithP2ideCandidates('encoded-1', 'account');
    expect(decoded).toEqual({
      summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
      p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [] }
    });
    expect(G.__px.decodeGuardianSummaryWithCandidates).toHaveBeenCalledWith('encoded-1', 'account');
    expect(G.__px.withWasmClientLock).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('decodes history entries under withWasmClientLock only after preparing and binding outside the lock', async () => {
    const { midenClientProxy } = await loadProxy(false);
    let releasePrep!: (wasm: object) => void;
    G.__px.getWasmOrThrow.mockReturnValueOnce(
      new Promise(resolve => {
        releasePrep = resolve;
      })
    );
    const pending = midenClientProxy.decodeGuardianHistoryWithP2ideCandidates('encoded-1', 'account');
    await flush();
    expect(G.__px.withWasmClientLock).not.toHaveBeenCalled();
    releasePrep({});
    await pending;
    expect(G.__px.withWasmClientLock).toHaveBeenCalledTimes(1);
    expect(G.__px.decodeGuardianSummaryWithCandidates).toHaveBeenCalledWith('encoded-1', 'account', G.__px.inlineHold);
  });

  it('rejects post-wipe bound checks without minting a new generation key', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const history = await import('lib/miden/guardian/history-storage');
    const endpoints = await import('lib/miden-chain/effective-endpoints');
    const bound = {
      generation: await history.readGuardianHistoryGeneration(),
      endpoints: endpoints.getEndpointState()
    };
    const { putToStorage, fetchFromStorage } = await import('lib/miden/front/storage');
    G.__px.decodeGuardianSummaryWithCandidates.mockImplementationOnce(async () => {
      await putToStorage('guardian_history_generation_v1', null);
      return {
        summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
        p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [] }
      };
    });
    await expect(
      midenClientProxy.decodeGuardianHistoryWithP2ideCandidates('encoded-1', 'account', bound)
    ).rejects.toMatchObject({ name: 'RecoveryContextReplacedError' });
    expect(await fetchFromStorage('guardian_history_generation_v1')).toBeNull();
  });

  it('refuses offscreen importRecoveryNoteFiles dispatch after a wipe without minting a new generation key', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const history = await import('lib/miden/guardian/history-storage');
    const endpoints = await import('lib/miden-chain/effective-endpoints');
    const { putToStorage, fetchFromStorage } = await import('lib/miden/front/storage');
    const bound = {
      generation: await history.readGuardianHistoryGeneration(),
      endpoints: endpoints.getEndpointState()
    };
    await putToStorage('guardian_history_generation_v1', null);
    const pending = midenClientProxy.importRecoveryNoteFiles([new Uint8Array([1])], bound);
    const outcome = pending.catch((error: unknown) => error);
    await flush();
    fireReady();
    await flush();
    expect(await outcome).toMatchObject({ name: 'RecoveryContextReplacedError' });
    expect(await fetchFromStorage('guardian_history_generation_v1')).toBeNull();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('checks yield between 50-note P2IDE import batches', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const noteFiles = Array.from({ length: 65 }, (_, i) => new Uint8Array([i]));
    G.__px.readGuardianHistoryP2ideNoteFiles.mockResolvedValueOnce(noteFiles);
    G.__px.inlineImportRecoveryNoteFiles.mockResolvedValueOnce({ imported: 50, failures: 0 });
    let calls = 0;
    const checkYield = jest.fn(async () => {
      // Call 1: before proof read; call 2: before batch 1; call 3: before batch 2.
      if (++calls === 3) throw new Error('yielded');
    });
    await expect(
      midenClientProxy.importGuardianHistoryP2ideNoteCandidates(
        { fullNotes: [{ id: 'n1', bytes: new Uint8Array([1]) }], partialPublicNoteIds: [] },
        'account',
        undefined,
        checkYield
      )
    ).rejects.toThrow('yielded');
    expect(G.__px.inlineImportRecoveryNoteFiles).toHaveBeenCalledTimes(1);
  });

  it('imports ready noteFiles attached to PartialPublicNoteMissingError before rethrowing', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const { PartialPublicNoteMissingError } = await import('lib/miden/sdk/recovery-public-notes');
    const ready = [new Uint8Array([9, 8])];
    G.__px.readGuardianHistoryP2ideNoteFiles.mockRejectedValueOnce(new PartialPublicNoteMissingError(ready));
    G.__px.inlineImportRecoveryNoteFiles.mockResolvedValueOnce({ imported: 1, failures: 0 });
    await expect(
      midenClientProxy.importGuardianHistoryP2ideNoteCandidates(
        { fullNotes: [{ id: 'full-1', bytes: new Uint8Array([1]) }], partialPublicNoteIds: ['missing-1'] },
        'account'
      )
    ).rejects.toThrow('Public output note is missing from the node');
    expect(G.__px.inlineImportRecoveryNoteFiles).toHaveBeenCalledWith(ready, expect.anything());
  });

  it('aborts history decode with RecoveryContextReplacedError when endpoints change during preparation', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { applyEndpointOverride, buildDefaultOverrideFor } = await import('lib/miden-chain/effective-endpoints');
    const { MIDEN_NETWORK_NAME } = await import('lib/miden-chain/networks-config');
    G.__px.decodeGuardianSummaryWithCandidates.mockImplementationOnce(async () => {
      await applyEndpointOverride({
        ...buildDefaultOverrideFor(MIDEN_NETWORK_NAME.DEVNET),
        rpcUrl: 'https://replacement.example/rpc'
      });
      return {
        summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
        p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [] }
      };
    });
    await expect(
      midenClientProxy.decodeGuardianHistoryWithP2ideCandidates('encoded-1', 'account')
    ).rejects.toMatchObject({ name: 'RecoveryContextReplacedError' });
  });

  it('short-circuits empty P2IDE candidate imports without RPC or WASM lock', async () => {
    const { midenClientProxy } = await loadProxy(true);
    await midenClientProxy.importGuardianHistoryP2ideNoteCandidates(
      { fullNotes: [], partialPublicNoteIds: [] },
      'account'
    );
    expect(G.__px.readGuardianHistoryP2ideNoteFiles).not.toHaveBeenCalled();
    expect(G.__px.withWasmClientLock).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('reads P2IDE proofs outside the lock and imports NoteFiles in chunks of 50', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const noteFiles = Array.from({ length: 65 }, (_, i) => new Uint8Array([i]));
    G.__px.readGuardianHistoryP2ideNoteFiles.mockResolvedValueOnce(noteFiles);
    G.__px.inlineImportRecoveryNoteFiles
      .mockResolvedValueOnce({ imported: 50, failures: 0 })
      .mockResolvedValueOnce({ imported: 15, failures: 0 });
    await midenClientProxy.importGuardianHistoryP2ideNoteCandidates(
      { fullNotes: [{ id: 'n1', bytes: new Uint8Array([1]) }], partialPublicNoteIds: [] },
      'account'
    );
    expect(G.__px.readGuardianHistoryP2ideNoteFiles).toHaveBeenCalledTimes(1);
    expect(G.__px.inlineImportRecoveryNoteFiles).toHaveBeenCalledTimes(2);
    expect(G.__px.inlineImportRecoveryNoteFiles.mock.calls[0][0]).toHaveLength(50);
    expect(G.__px.inlineImportRecoveryNoteFiles.mock.calls[1][0]).toHaveLength(15);
  });

  it('throws when any P2IDE noteFile import reports a failure', async () => {
    const { midenClientProxy } = await loadProxy(false);
    G.__px.readGuardianHistoryP2ideNoteFiles.mockResolvedValueOnce([new Uint8Array([1])]);
    G.__px.inlineImportRecoveryNoteFiles.mockResolvedValueOnce({ imported: 0, failures: 1 });
    await expect(
      midenClientProxy.importGuardianHistoryP2ideNoteCandidates(
        { fullNotes: [{ id: 'n1', bytes: new Uint8Array([1]) }], partialPublicNoteIds: [] },
        'account'
      )
    ).rejects.toThrow('Could not import a recovered P2IDE note');
  });

  it('aborts with RecoveryContextReplacedError when endpoints change during P2IDE proof read', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { applyEndpointOverride, buildDefaultOverrideFor } = await import('lib/miden-chain/effective-endpoints');
    const { MIDEN_NETWORK_NAME } = await import('lib/miden-chain/networks-config');
    G.__px.readGuardianHistoryP2ideNoteFiles.mockImplementationOnce(async () => {
      await applyEndpointOverride({
        ...buildDefaultOverrideFor(MIDEN_NETWORK_NAME.DEVNET),
        rpcUrl: 'https://replacement.example/rpc'
      });
      return [new Uint8Array([1])];
    });
    await expect(
      midenClientProxy.importGuardianHistoryP2ideNoteCandidates(
        { fullNotes: [{ id: 'n1', bytes: new Uint8Array([1]) }], partialPublicNoteIds: [] },
        'account'
      )
    ).rejects.toMatchObject({ name: 'RecoveryContextReplacedError' });
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  // #2266: the read held the offscreen mutex for its network time, queued reads
  // timed out behind it, and their deadline kill took the chunk with it.
  it('reads a public-backfill range in the service worker and sends only the import offscreen', async () => {
    const { midenClientProxy } = await loadProxy(true);
    G.__px.readRecoverablePublicNotes.mockResolvedValueOnce({
      noteFiles: [new Uint8Array([4]), new Uint8Array([5, 6])],
      failures: 1,
      saturated: false,
      nextNoteOffset: 400
    });
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(JSON.stringify({ imported: 2, failures: 0 })).toString('base64'),
      durationMs: 2
    }));

    const pending = midenClientProxy.recoverPublicNotesRange('mtst1guardian', 1_000, 1_999, 200);
    await flush();
    fireReady();
    const result = await pending;

    expect(G.__px.readRecoverablePublicNotes).toHaveBeenCalledWith('mtst1guardian', 1_000, 1_999, 200);
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('importRecoveryNoteFiles');
    expect(env.deadline_ms).toBe(60_000);
    expect(env.argsB64).toEqual([
      `s:["${Buffer.from([4]).toString('base64')}","${Buffer.from([5, 6]).toString('base64')}"]`
    ]);
    expect(result).toEqual({ imported: 2, failures: 1, saturated: false, nextNoteOffset: 400 });
  });

  it.each([false, true])('rejects a public read after endpoints change (offscreen=%s)', async offscreen => {
    const { midenClientProxy } = await loadProxy(offscreen);
    const { applyEndpointOverride, buildDefaultOverrideFor } = await import('lib/miden-chain/effective-endpoints');
    const { MIDEN_NETWORK_NAME } = await import('lib/miden-chain/networks-config');
    const override = {
      ...buildDefaultOverrideFor(MIDEN_NETWORK_NAME.DEVNET),
      rpcUrl: 'https://replacement.example/rpc'
    };
    let finishRead!: (read: { noteFiles: Uint8Array[]; failures: number; saturated: boolean }) => void;
    const read = new Promise<{ noteFiles: Uint8Array[]; failures: number; saturated: boolean }>(resolve => {
      finishRead = resolve;
    });
    G.__px.readRecoverablePublicNotes.mockReturnValueOnce(read);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(JSON.stringify({ imported: 2, failures: 0 })).toString('base64'),
      durationMs: 2
    }));

    const pending = midenClientProxy.recoverPublicNotesRange('mtst1guardian', 1_000, 1_999);
    // Attach the rejection handler before releasing the read.
    const outcome = pending.catch((error: unknown) => error);
    await flush();
    expect(G.__px.readRecoverablePublicNotes).toHaveBeenCalledWith('mtst1guardian', 1_000, 1_999, 0);
    await applyEndpointOverride(override);
    finishRead({ noteFiles: [new Uint8Array([4])], failures: 0, saturated: false });
    await flush();
    fireReady();
    const result = await outcome;

    expect(G.__px.inlineImportRecoveryNoteFiles).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
    expect(result).toMatchObject({ name: 'RecoveryContextReplacedError' });
  });

  it.each([
    [false, 'endpoint', 'empty', { noteFiles: [], failures: 0, saturated: false }],
    [false, 'endpoint', 'saturated', { noteFiles: [], failures: 1, saturated: true }],
    [false, 'endpoint', 'files', { noteFiles: [new Uint8Array([9])], failures: 0, saturated: false }],
    [true, 'endpoint', 'empty', { noteFiles: [], failures: 0, saturated: false }],
    [true, 'endpoint', 'saturated', { noteFiles: [], failures: 1, saturated: true }],
    [true, 'endpoint', 'files', { noteFiles: [new Uint8Array([9])], failures: 0, saturated: false }],
    [false, 'generation', 'empty', { noteFiles: [], failures: 0, saturated: false }],
    [false, 'generation', 'saturated', { noteFiles: [], failures: 1, saturated: true }],
    [false, 'generation', 'files', { noteFiles: [new Uint8Array([9])], failures: 0, saturated: false }],
    [true, 'generation', 'empty', { noteFiles: [], failures: 0, saturated: false }],
    [true, 'generation', 'saturated', { noteFiles: [], failures: 1, saturated: true }],
    [true, 'generation', 'files', { noteFiles: [new Uint8Array([9])], failures: 0, saturated: false }]
  ] as const)(
    'rejects a public read (offscreen=%s) after the %s moves (%s)',
    async (offscreen, move, _shape, payload) => {
      const { midenClientProxy, RecoveryContextReplacedError } = await loadProxy(offscreen);
      let finishRead!: (read: { noteFiles: readonly Uint8Array[]; failures: number; saturated: boolean }) => void;
      const read = new Promise<{ noteFiles: readonly Uint8Array[]; failures: number; saturated: boolean }>(resolve => {
        finishRead = resolve;
      });
      G.__px.readRecoverablePublicNotes.mockReturnValueOnce(read);

      const pending = midenClientProxy.recoverPublicNotesRange('mtst1guardian', 1_000, 1_999);
      const outcome = pending.catch((error: unknown) => error);
      await flush();
      expect(G.__px.readRecoverablePublicNotes).toHaveBeenCalledWith('mtst1guardian', 1_000, 1_999, 0);
      if (move === 'endpoint') {
        const { applyEndpointOverride, buildDefaultOverrideFor } = await import('lib/miden-chain/effective-endpoints');
        const { MIDEN_NETWORK_NAME } = await import('lib/miden-chain/networks-config');
        await applyEndpointOverride({
          ...buildDefaultOverrideFor(MIDEN_NETWORK_NAME.DEVNET),
          rpcUrl: 'https://replacement.example/rpc'
        });
      } else {
        const { clearGuardianHistoryCheckpoints } = await import('lib/miden/guardian/history-storage');
        await clearGuardianHistoryCheckpoints();
      }
      finishRead(payload);
      await flush();
      fireReady();

      expect(await outcome).toBeInstanceOf(RecoveryContextReplacedError);
      expect(G.__px.inlineImportRecoveryNoteFiles).not.toHaveBeenCalled();
      expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
    }
  );

  it.each([
    [false, 'endpoint'],
    [true, 'endpoint'],
    [false, 'generation'],
    [true, 'generation']
  ] as const)('rejects the scan range (offscreen=%s) after the %s moves', async (offscreen, move) => {
    const { midenClientProxy, RecoveryContextReplacedError } = await loadProxy(offscreen);
    let finishRead!: (range: { startBlock: number; latestBlock: number }) => void;
    const read = new Promise<{ startBlock: number; latestBlock: number }>(resolve => {
      finishRead = resolve;
    });
    G.__px.resolveRecoveryScanRange.mockReturnValueOnce(read);

    const pending = midenClientProxy.resolveRecoveryScanRange(1_700_000_000);
    const outcome = pending.catch((error: unknown) => error);
    await flush();
    expect(G.__px.resolveRecoveryScanRange).toHaveBeenCalledWith(1_700_000_000);
    if (move === 'endpoint') {
      const { applyEndpointOverride, buildDefaultOverrideFor } = await import('lib/miden-chain/effective-endpoints');
      const { MIDEN_NETWORK_NAME } = await import('lib/miden-chain/networks-config');
      await applyEndpointOverride({
        ...buildDefaultOverrideFor(MIDEN_NETWORK_NAME.DEVNET),
        rpcUrl: 'https://replacement.example/rpc'
      });
    } else {
      const { clearGuardianHistoryCheckpoints } = await import('lib/miden/guardian/history-storage');
      await clearGuardianHistoryCheckpoints();
    }
    finishRead({ startBlock: 7, latestBlock: 99 });

    expect(await outcome).toBeInstanceOf(RecoveryContextReplacedError);
  });

  it('still imports a public range when the endpoint and the wallet stay put', async () => {
    const { midenClientProxy } = await loadProxy(false);

    const result = await midenClientProxy.recoverPublicNotesRange('mtst1guardian', 100, 200);

    expect(G.__px.inlineImportRecoveryNoteFiles).toHaveBeenCalledWith(
      [new Uint8Array([4]), new Uint8Array([5, 6])],
      G.__px.inlineHold
    );
    expect(result).toEqual({ imported: 3, failures: 1, saturated: false, nextNoteOffset: undefined });
  });

  it.each(['endpoint', 'generation'] as const)(
    'does not import when the %s moves inside getMidenClient',
    async move => {
      const { midenClientProxy, RecoveryContextReplacedError } = await loadProxy(false);
      G.__px.getMidenClient.mockImplementationOnce(async () => {
        if (move === 'endpoint') {
          const { applyEndpointOverride, buildDefaultOverrideFor } =
            await import('lib/miden-chain/effective-endpoints');
          const { MIDEN_NETWORK_NAME } = await import('lib/miden-chain/networks-config');
          await applyEndpointOverride({
            ...buildDefaultOverrideFor(MIDEN_NETWORK_NAME.DEVNET),
            rpcUrl: 'https://replacement.example/rpc'
          });
        } else {
          const { clearGuardianHistoryCheckpoints } = await import('lib/miden/guardian/history-storage');
          await clearGuardianHistoryCheckpoints();
        }
        return {
          importRecoveryNoteFiles: (...args: unknown[]) => G.__px.inlineImportRecoveryNoteFiles(...args)
        } as never;
      });

      await expect(midenClientProxy.recoverPublicNotesRange('mtst1guardian', 100, 200)).rejects.toBeInstanceOf(
        RecoveryContextReplacedError
      );
      expect(G.__px.inlineImportRecoveryNoteFiles).not.toHaveBeenCalled();
    }
  );

  it('releases the recovery lifetime turn when inline importRecoveryNoteFiles hold is evicted', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const { readGuardianHistoryGeneration, withWalletRecoveryLifetime } =
      await import('lib/miden/guardian/history-storage');
    const { getEndpointState } = await import('lib/miden-chain/effective-endpoints');
    const { WasmClientPoisonedError } = await import('lib/miden/sdk/wasm-client-poison');
    const bound = {
      generation: await readGuardianHistoryGeneration(),
      endpoints: getEndpointState()
    };

    let rejectAborted!: (reason: Error) => void;
    const aborted = new Promise<never>((_, reject) => {
      rejectAborted = reject;
    });
    const inlineHold = { mock: 'inline-hold', aborted };
    G.__px.inlineHold = inlineHold;
    G.__px.withWasmClientLock.mockImplementationOnce(async (fn: (hold: unknown) => Promise<unknown>) =>
      Promise.race([fn(inlineHold), aborted])
    );
    G.__px.inlineImportRecoveryNoteFiles.mockImplementationOnce(() => new Promise(() => {}));

    const pending = midenClientProxy.importRecoveryNoteFiles([new Uint8Array([4])], bound);
    await flush();
    expect(G.__px.inlineImportRecoveryNoteFiles).toHaveBeenCalledTimes(1);

    rejectAborted(new WasmClientPoisonedError('watchdog', new Error('evicted inline import')));
    await expect(pending).rejects.toBeInstanceOf(WasmClientPoisonedError);

    let nextTurnRan = false;
    await withWalletRecoveryLifetime(async () => {
      nextTurnRan = true;
    });
    expect(nextTurnRan).toBe(true);
  });

  it.each(['getMidenClient', 'recoveryTurn', 'generationRead'] as const)(
    'throws WasmClientPoisonedError instead of RecoveryContextReplacedError when inline importRecoveryNoteFiles loses hold during %s',
    async stage => {
      const { midenClientProxy } = await loadProxy(false);
      const { readGuardianHistoryGeneration, withWalletRecoveryLifetime } =
        await import('lib/miden/guardian/history-storage');
      const { getEndpointState } = await import('lib/miden-chain/effective-endpoints');
      const { WasmClientPoisonedError } = await import('lib/miden/sdk/wasm-client-poison');
      const bound = {
        generation: await readGuardianHistoryGeneration(),
        endpoints: getEndpointState()
      };
      G.__px.poisonOnHoldMismatch = true;

      let releaseTurn: (() => void) | undefined;
      if (stage === 'getMidenClient') {
        void withWalletRecoveryLifetime(
          () =>
            new Promise<void>(resolve => {
              releaseTurn = resolve;
            })
        );
        G.__px.getMidenClient.mockImplementationOnce(async () => {
          G.__px.inlineHold = { mock: 'successor-hold' };
          return {
            importRecoveryNoteFiles: (...args: unknown[]) => G.__px.inlineImportRecoveryNoteFiles(...args)
          } as never;
        });
      } else if (stage === 'recoveryTurn') {
        void withWalletRecoveryLifetime(
          () =>
            new Promise<void>(resolve => {
              releaseTurn = resolve;
            })
        );
      } else {
        G.__px.readExistingGuardianHistoryGeneration = async () => {
          G.__px.inlineHold = { mock: 'successor-hold' };
          return 'replacement-generation';
        };
      }

      const pending = midenClientProxy.importRecoveryNoteFiles([new Uint8Array([4])], bound);
      let settledBeforeCheck = false;
      const outcome = pending.then(
        () => {
          settledBeforeCheck = true;
          return undefined;
        },
        err => {
          settledBeforeCheck = true;
          return err;
        }
      );
      try {
        if (stage === 'recoveryTurn') {
          await flush();
          G.__px.inlineHold = { mock: 'successor-hold' };
          releaseTurn?.();
        }
        await flush();
        expect(settledBeforeCheck).toBe(true);
        expect(await outcome).toBeInstanceOf(WasmClientPoisonedError);
        expect(G.__px.inlineImportRecoveryNoteFiles).not.toHaveBeenCalled();
      } finally {
        releaseTurn?.();
      }
    }
  );

  it('does not send the import when the endpoint moves inside the offscreen dispatch', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { applyEndpointOverride, buildDefaultOverrideFor } = await import('lib/miden-chain/effective-endpoints');
    const { MIDEN_NETWORK_NAME } = await import('lib/miden-chain/networks-config');
    const override = {
      ...buildDefaultOverrideFor(MIDEN_NETWORK_NAME.DEVNET),
      rpcUrl: 'https://replacement.example/rpc'
    };
    G.__px.readExistingGuardianHistoryGeneration = async (real: () => Promise<string | null>) => {
      await applyEndpointOverride(override);
      return real();
    };
    G.__px.readRecoverablePublicNotes.mockResolvedValueOnce({
      noteFiles: [new Uint8Array([4])],
      failures: 0,
      saturated: false
    });
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(JSON.stringify({ imported: 2, failures: 0 })).toString('base64'),
      durationMs: 2
    }));

    const pending = midenClientProxy.recoverPublicNotesRange('mtst1guardian', 1_000, 1_999);
    const outcome = pending.catch((error: unknown) => error);
    await flush();
    fireReady();
    await flush();

    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
    expect(await outcome).toMatchObject({ name: 'RecoveryContextReplacedError' });
  });

  it('refuses the original public context if endpoints change during read preparation', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { readGuardianHistoryGeneration } = await import('lib/miden/guardian/history-storage');
    const { applyEndpointOverride, buildDefaultOverrideFor, getEndpointState } =
      await import('lib/miden-chain/effective-endpoints');
    const { MIDEN_NETWORK_NAME } = await import('lib/miden-chain/networks-config');
    const expected = { generation: await readGuardianHistoryGeneration(), endpoints: getEndpointState() };
    G.__px.readRecoverablePublicNotes.mockResolvedValueOnce({ noteFiles: [], failures: 0, saturated: false });
    let finishPreparation!: (wasm: object) => void;
    G.__px.getWasmOrThrow.mockReturnValueOnce(
      new Promise(resolve => {
        finishPreparation = resolve;
      })
    );

    const read = midenClientProxy.recoverPublicNotesRange('mtst1guardian', 1_000, 1_999, 0, expected);
    const outcome = read.catch((error: unknown) => error);
    await flush();
    expect(G.__px.getWasmOrThrow).toHaveBeenCalled();
    await applyEndpointOverride({
      ...buildDefaultOverrideFor(MIDEN_NETWORK_NAME.DEVNET),
      rpcUrl: 'https://replacement.example/rpc'
    });
    finishPreparation({});
    expect(await outcome).toMatchObject({ name: 'RecoveryContextReplacedError' });
    expect(G.__px.readRecoverablePublicNotes).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it.each(['generation', 'endpoint', 'settled operation', 'failed generation read', 'unchanged context'] as const)(
    'answers a recovery import start acknowledgement with %s',
    async change => {
      const proxy = await loadProxy(true);
      const history = await import('lib/miden/guardian/history-storage');
      const endpoints = await import('lib/miden-chain/effective-endpoints');
      const { MIDEN_NETWORK_NAME } = await import('lib/miden-chain/networks-config');
      const bound = {
        generation: await history.readGuardianHistoryGeneration(),
        endpoints: endpoints.getEndpointState()
      };
      const result = { imported: 1, failures: 0 };
      let finishImport!: () => void;
      fakeChrome.runtime.sendMessage.mockImplementation(
        (env: { op_id: string }) =>
          new Promise(resolve => {
            finishImport = () =>
              resolve({
                ok: true,
                op_id: env.op_id,
                resultB64: Buffer.from(JSON.stringify(result)).toString('base64'),
                durationMs: 0
              });
          })
      );
      const pending = proxy.midenClientProxy.importRecoveryNoteFiles([new Uint8Array([4])], bound);
      await flush();
      fireReady();
      await flush();

      const env = fakeChrome.runtime.sendMessage.mock.calls[0]?.[0];
      let releaseRead!: () => void;
      const readGate = new Promise<void>(resolve => {
        releaseRead = resolve;
      });
      try {
        expect(env).toMatchObject({ method: 'importRecoveryNoteFiles' });
        expect(env).not.toHaveProperty('boundContext');
        expect(JSON.stringify(env)).not.toContain(bound.generation);

        G.__px.readExistingGuardianHistoryGeneration = async (real: () => Promise<string | null>) => {
          await readGate;
          if (change === 'failed generation read') throw new Error('history store unavailable');
          return real();
        };
        const acknowledge = Reflect.get(proxy, 'acknowledgeRecoveryImportStart') as
          | ((opId: string) => Promise<{ ok: boolean }> | undefined)
          | undefined;
        const acknowledgement = acknowledge?.(env.op_id);

        if (change === 'generation') {
          await history.clearGuardianHistoryCheckpoints();
        } else if (change === 'endpoint') {
          await endpoints.applyEndpointOverride({
            ...endpoints.buildDefaultOverrideFor(MIDEN_NETWORK_NAME.DEVNET),
            rpcUrl: 'https://replacement.example/rpc'
          });
        } else if (change === 'settled operation') {
          finishImport();
          await pending;
        }
        expect(proxy.__test.inFlightOpIds().includes(env.op_id)).toBe(change !== 'settled operation');
        releaseRead();

        expect(await acknowledgement).toEqual({ ok: change === 'unchanged context' });
      } finally {
        releaseRead();
        finishImport();
        await pending;
      }
    }
  );

  it('leaves an ordinary read start acknowledgement fire-and-forget', async () => {
    const proxy = await loadProxy(true);
    let finishRead!: () => void;
    fakeChrome.runtime.sendMessage.mockImplementation(
      (env: { op_id: string }) =>
        new Promise(resolve => {
          finishRead = () => resolve({ ok: true, op_id: env.op_id, durationMs: 0 });
        })
    );
    const pending = proxy.midenClientProxy.call('getAccount', ['acc'], { deadlineMs: 1_000 });
    await flush();
    fireReady();
    await flush();

    try {
      const [opId] = proxy.__test.inFlightOpIds();
      const acknowledge = Reflect.get(proxy, 'acknowledgeRecoveryImportStart') as
        | ((id: string | undefined) => unknown)
        | undefined;
      expect(opId).toBeDefined();
      expect(acknowledge?.(opId)).toBeUndefined();
    } finally {
      finishRead();
      await pending;
    }
  });

  it('propagates a recovery context replacement from the offscreen import', async () => {
    const { midenClientProxy, RecoveryContextReplacedError } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'recovery context replaced',
      errorName: 'RecoveryContextReplacedError',
      durationMs: 2
    }));

    const pending = midenClientProxy.recoverPublicNotesRange('mtst1guardian', 1_000, 1_999);
    const outcome = pending.catch((error: unknown) => error);
    await flush();
    fireReady();

    expect(await outcome).toBeInstanceOf(RecoveryContextReplacedError);
  });

  it('takes no offscreen op for a range whose read keeps no note', async () => {
    const { midenClientProxy } = await loadProxy(true);
    G.__px.readRecoverablePublicNotes.mockResolvedValueOnce({ noteFiles: [], failures: 0, saturated: false });

    const result = await midenClientProxy.recoverPublicNotesRange('mtst1guardian', 1_000, 200_999);

    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
    expect(fakeChrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(result).toEqual({ imported: 0, failures: 0, saturated: false, nextNoteOffset: undefined });
  });

  it('hands a saturated range back without an import', async () => {
    const { midenClientProxy } = await loadProxy(true);
    G.__px.readRecoverablePublicNotes.mockResolvedValueOnce({ noteFiles: [], failures: 0, saturated: true });

    const result = await midenClientProxy.recoverPublicNotesRange('mtst1guardian', 1_000, 200_999);

    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
    expect(result).toEqual({ imported: 0, failures: 0, saturated: true });
  });

  it('resolves the scan range in the service worker without an offscreen op', async () => {
    const { midenClientProxy } = await loadProxy(true);

    const result = await midenClientProxy.resolveRecoveryScanRange(1_700_000_000);

    expect(G.__px.resolveRecoveryScanRange).toHaveBeenCalledWith(1_700_000_000);
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
    expect(result).toEqual({ startBlock: 7, latestBlock: 99 });
  });

  // A missing `failures` would make the orchestrator's accumulator NaN, and
  // `NaN > 0` is false — reading as a clean pass over a chunk that reported
  // nothing, which clears the one-shot recovery flag.
  it.each([
    ['a missing count', { imported: 4 }],
    ['a non-numeric count', { imported: 4, failures: 'none' }],
    ['a negative count', { imported: 4, failures: -1 }]
  ])('rejects a recovery chunk payload with %s', async (_label, payload) => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(JSON.stringify(payload)).toString('base64'),
      durationMs: 2
    }));

    const pending = midenClientProxy.recoverPublicNotesRange('mtst1guardian', 0, 10);
    await flush();
    fireReady();

    await expect(pending).rejects.toThrow('malformed failures');
  });
});

describe('MidenClientProxy — slice-3 reads: syncState', () => {
  it('flag OFF → syncState goes inline (getMidenClient), never touches offscreen', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const result = await midenClientProxy.syncState();

    expect(G.__px.inlineSyncState).toHaveBeenCalledTimes(1);
    // The SyncSummary the inline client returns is discarded — resolves void.
    expect(result).toBeUndefined();
    expect(fakeChrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON → syncState dispatches OFFSCREEN_CALL with the sync deadline + empty args, resolves void', async () => {
    const { midenClientProxy } = await loadProxy(true);
    // Offscreen runs the sync and returns a null result (SyncSummary discarded).
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 12
    }));

    const p = midenClientProxy.syncState();
    await flush();
    fireReady();
    const result = await p;

    expect(result).toBeUndefined();
    // Inline client untouched.
    expect(G.__px.inlineSyncState).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.type).toBe('OFFSCREEN_CALL');
    expect(env.method).toBe('syncState');
    expect(env.argsB64).toEqual([]);
    // Sync's backstop deadline sits above the caller's own 30s SYNC_TIMEOUT.
    expect(env.deadline_ms).toBe(45_000);
  });
});

describe('MidenClientProxy — slice-6b waitForTransactionCommit (structural commit-wait)', () => {
  it('flag OFF → waitForTransactionCommit runs inline under withWasmClientLock (byte-identical), never touches offscreen', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const result = await midenClientProxy.waitForTransactionCommit('0xtxid');

    // The caller lock wraps the op (exactly the block the structural completion path
    // ran before this fix pulled it into the proxy).
    expect(G.__px.withWasmClientLock).toHaveBeenCalledTimes(1);
    // Polled the SW inline client — the one that applied the tx flag-off.
    expect(G.__px.getMidenClient).toHaveBeenCalledTimes(1);
    expect(G.__px.inlineWaitForTransactionCommit).toHaveBeenCalledWith('0xtxid');
    expect(result).toBeUndefined();
    // Offscreen never touched.
    expect(fakeChrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON but no chrome.offscreen API → waitForTransactionCommit falls back inline', async () => {
    installChromeMock({ withOffscreen: false });
    const { midenClientProxy } = await loadProxy(true);
    await midenClientProxy.waitForTransactionCommit('0xtxid');

    expect(G.__px.inlineWaitForTransactionCommit).toHaveBeenCalledWith('0xtxid');
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON → dispatches OFFSCREEN_CALL to the realm that applied the tx (150s deadline), never the dormant SW client', async () => {
    const { midenClientProxy } = await loadProxy(true);
    // The offscreen side runs the SDK waitFor and returns null (void discarded).
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 12
    }));

    const p = midenClientProxy.waitForTransactionCommit('0xtxid');
    await flush();
    fireReady();
    const result = await p;

    expect(result).toBeUndefined();
    // THE FIX: the wait crossed to the offscreen realm (which owns the applied state);
    // the raw SW client — dormant/unsynced flag-on — was NEVER polled, so it can't
    // time out at ~60s and strand the structural completion.
    expect(G.__px.getMidenClient).not.toHaveBeenCalled();
    expect(G.__px.inlineWaitForTransactionCommit).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.type).toBe('OFFSCREEN_CALL');
    expect(env.method).toBe('waitForTransactionCommit');
    expect(env.argsB64).toEqual(['s:"0xtxid"']); // encodeArg('0xtxid')
    // A commit-wait blocks up to the ~60s poll window AND now yields the offscreen
    // mutex during its sleeps (follow-up #1), so its wall-clock can absorb other ops'
    // mutex-holds — its deadline sits well ABOVE 60s (150s), NOT a read's short 15s.
    expect(env.deadline_ms).toBe(150_000);
  });

  it('flag ON → a deadline kill rejects with OperationAbortedError (parity with flag-off waitFor timeout → Failed)', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { OperationAbortedError } = await import('./offscreen-codec');
    // The offscreen wait never responds → only the deadline can end it. Use the
    // generic `call` with a short deadline to exercise the same kill path without
    // waiting the production 150s (the routing test above pins the real 150s value).
    fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));

    const p = midenClientProxy.call('waitForTransactionCommit', ['0xtxid'], { deadlineMs: 20 }).catch((e: Error) => e);
    await flush();
    fireReady();
    await flush();
    await wait(40);
    fireReady();
    await flush();

    const err = await p;
    expect(err).toBeInstanceOf(OperationAbortedError);
    expect((err as any).reason).toBe('deadline');
  });
});

describe('MidenClientProxy — slice-7b sendPrivateNote (private-note relay)', () => {
  // A live-Note stand-in: exposes serialize() (the flag-ON path crosses these bytes)
  // and is passed straight through on the flag-OFF path (never serialized there).
  const makeNote = (bytes: number[]) => ({ serialize: () => new Uint8Array(bytes) });

  it('flag OFF → sendPrivateNote runs inline under withWasmClientLock on the SW client (byte-identical), never serializes, never touches offscreen', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const note = makeNote([9, 9]);
    const serializeSpy = jest.spyOn(note, 'serialize');

    const result = await midenClientProxy.sendPrivateNote(note as any, 'mtst1qrecipient');

    // Caller lock wraps the relay — exactly the block the completion path ran before
    // this slice pulled it into the proxy.
    expect(G.__px.withWasmClientLock).toHaveBeenCalledTimes(1);
    // Relayed on the SW inline client — the one that created the note flag-off.
    expect(G.__px.getMidenClient).toHaveBeenCalledTimes(1);
    // The user's own relay keeps its default hold: it is not a timer-driven probe.
    expect(G.__px.withWasmClientLock.mock.calls[0]).toHaveLength(1);
    // The LIVE note object crossed straight through — never serialized on this path.
    expect(G.__px.inlineSendPrivateNote).toHaveBeenCalledWith(note, 'mtst1qrecipient');
    expect(serializeSpy).not.toHaveBeenCalled();
    expect(result).toBeUndefined();
    // Offscreen never touched.
    expect(fakeChrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON but no chrome.offscreen API → sendPrivateNote falls back inline', async () => {
    installChromeMock({ withOffscreen: false });
    const { midenClientProxy } = await loadProxy(true);
    const note = makeNote([1]);

    await midenClientProxy.sendPrivateNote(note as any, 'mtst1qrecipient');

    expect(G.__px.inlineSendPrivateNote).toHaveBeenCalledWith(note, 'mtst1qrecipient');
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON → sendPrivateNote still relays on the SW client (offscreen fetch to 127.0.0.1 is CORS-blocked)', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const note = makeNote([0xde, 0xad, 0xbe, 0xef]);

    const result = await midenClientProxy.sendPrivateNote(note as any, 'mtst1qrecipient');

    expect(result).toBeUndefined();
    expect(G.__px.inlineSendPrivateNote).toHaveBeenCalledWith(note, 'mtst1qrecipient');
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON → relayPrivateNoteById re-pushes on the SW client under withWasmClientLock, as sendPrivateNote relays', async () => {
    // The sweep's re-push runs where the original relay runs. Offscreen fetch to a
    // localnet transport is CORS-blocked, and the SW client resolves the output note
    // the offscreen client applied.
    const { midenClientProxy } = await loadProxy(true);

    const result = await midenClientProxy.relayPrivateNoteById('0xnote', 'mtst1qrecipient');

    expect(result).toBeUndefined();
    expect(G.__px.withWasmClientLock).toHaveBeenCalledTimes(1);
    // An unattended hold, so bounded at the sync ceiling and named in any eviction record.
    expect(G.__px.withWasmClientLock).toHaveBeenCalledWith(expect.any(Function), {
      watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS,
      label: 'note-delivery-push'
    });
    expect(G.__px.getMidenClient).toHaveBeenCalledTimes(1);
    expect(G.__px.inlineRelayPrivateNoteById).toHaveBeenCalledWith('0xnote', 'mtst1qrecipient');
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON → relayPrivateNoteFileBytes pushes on the SW client under withWasmClientLock', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const bytes = new Uint8Array([4, 5, 6]);

    const result = await midenClientProxy.relayPrivateNoteFileBytes(bytes, 'mtst1qrecipient');

    expect(result).toBeUndefined();
    expect(G.__px.withWasmClientLock).toHaveBeenCalledTimes(1);
    expect(G.__px.withWasmClientLock).toHaveBeenCalledWith(expect.any(Function), {
      watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS,
      label: 'note-delivery-push'
    });
    expect(G.__px.getMidenClient).toHaveBeenCalledTimes(1);
    expect(G.__px.inlineRelayPrivateNoteFileBytes).toHaveBeenCalledWith(bytes, 'mtst1qrecipient', expect.any(Function));
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag OFF → relayPrivateNoteFileBytes and relayPrivateNoteB64 run inline under withWasmClientLock', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const bytes = new Uint8Array([4, 5, 6]);
    await midenClientProxy.relayPrivateNoteFileBytes(bytes, 'mtst1qrecipient');
    expect(G.__px.inlineRelayPrivateNoteFileBytes).toHaveBeenCalledWith(bytes, 'mtst1qrecipient', expect.any(Function));
    const auth = await midenClientProxy.relayPrivateNoteB64('AQID', 'mtst1qrecipient');
    expect(auth).toEqual(new Uint8Array([9, 9]));
    expect(G.__px.inlineRelayPrivateNoteB64).toHaveBeenCalledWith('AQID', 'mtst1qrecipient', expect.any(Function));
  });

  it('flag ON → relayPrivateNoteB64 pushes on the SW client under withWasmClientLock and returns NoteFile bytes', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const auth = await midenClientProxy.relayPrivateNoteB64('AQID', 'mtst1qrecipient');
    expect(auth).toEqual(new Uint8Array([9, 9]));
    expect(G.__px.withWasmClientLock).toHaveBeenCalledWith(expect.any(Function), {
      watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS,
      label: 'note-delivery-push'
    });
    expect(G.__px.inlineRelayPrivateNoteB64).toHaveBeenCalledWith('AQID', 'mtst1qrecipient', expect.any(Function));
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON → isOutputNoteConsumed is a plain read and decodes the boolean', async () => {
    // The delivery receipt. A read, not a critical op: losing it costs one sweep
    // cycle, and the sweep's fallback ("not proven delivered") is the safe answer.
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from('true').toString('base64'),
      durationMs: 1
    }));

    const p = midenClientProxy.isOutputNoteConsumed('0xnote');
    await flush();
    fireReady();

    expect(await p).toBe(true);
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('isOutputNoteConsumed');
    expect(env.deadline_ms).toBe(15_000);
  });

  it('flag ON → an empty receipt result reads as not-consumed rather than throwing', async () => {
    // A missing result must not wedge the sweep: it re-pushes, which is harmless.
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));

    const p = midenClientProxy.isOutputNoteConsumed('0xnote');
    await flush();
    fireReady();

    expect(await p).toBe(false);
  });

  it('flag OFF → both sweep calls run inline on the SW client under the WASM lock', async () => {
    const { midenClientProxy } = await loadProxy(false);
    G.__px.inlineIsOutputNoteConsumed.mockResolvedValueOnce(true);

    expect(await midenClientProxy.isOutputNoteConsumed('0xnote')).toBe(true);
    await midenClientProxy.relayPrivateNoteById('0xnote', 'mtst1qrecipient');

    expect(G.__px.inlineIsOutputNoteConsumed).toHaveBeenCalledWith('0xnote');
    expect(G.__px.inlineRelayPrivateNoteById).toHaveBeenCalledWith('0xnote', 'mtst1qrecipient');
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
    expect(G.__px.withWasmClientLock.mock.calls.map((call: unknown[]) => call[1])).toEqual([
      { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'note-delivery-receipt' },
      { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'note-delivery-push' }
    ]);
  });

  it('flag ON → a deadline kill rejects with OperationAbortedError (caught by the completion relay → Completed, degraded)', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { OperationAbortedError } = await import('./offscreen-codec');
    // The offscreen relay never responds → only the deadline can end it. Use the
    // generic `call` with a short deadline to exercise the same kill path.
    fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));

    const p = midenClientProxy
      .call('sendPrivateNote', [new Uint8Array([1]), 'to'], { deadlineMs: 20 })
      .catch((e: Error) => e);
    await flush();
    fireReady();
    await flush();
    await wait(40);
    fireReady();
    await flush();

    const err = await p;
    expect(err).toBeInstanceOf(OperationAbortedError);
    expect((err as any).reason).toBe('deadline');
  });
});

describe('MidenClientProxy — the assertLive liveness check on the INLINE path', () => {
  // These three reads reach through to a live SDK object BETWEEN two of their own
  // awaits, so the only place the ownership re-check can go is inside the
  // interface method. Threading it through the proxy is what makes that check
  // reachable at all on mobile, desktop, Firefox and every flag-off build — with
  // the parameter dropped here it existed solely for the offscreen dispatch, and
  // the shipping paths ran unguarded.
  it('flag OFF → forwards the caller check into each of the three reads', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const assertLive = jest.fn();

    await midenClientProxy.exportNote('note-1', 'Details' as any, assertLive);
    await midenClientProxy.getInputNoteDetails({ ids: ['n1'] } as any, assertLive);
    await midenClientProxy.getConsumableNotes('acc-1', assertLive);

    expect(G.__px.inlineExportNote).toHaveBeenCalledWith('note-1', 'Details', assertLive);
    expect(G.__px.inlineGetInputNoteDetails).toHaveBeenCalledWith({ ids: ['n1'] }, assertLive);
    expect(G.__px.inlineGetConsumableNoteDtos).toHaveBeenCalledWith('acc-1', assertLive);
  });

  it('flag ON → does NOT try to send the check over the wire', async () => {
    // It cannot be serialized, and it must not be: under the flag the
    // reach-through happens in the offscreen realm under the OFFSCREEN hold, and
    // that dispatch injects its own check. The caller's hold is the wrong hold to
    // ask about there.
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from([1]).toString('base64'),
      durationMs: 1
    }));
    const assertLive = jest.fn();

    const p = midenClientProxy.exportNote('note-2', 'Details' as any, assertLive);
    await flush();
    fireReady();
    await p;

    const [envelope] = fakeChrome.runtime.sendMessage.mock.calls[0];
    // The two real arguments and nothing else — a third slot here would be an
    // un-JSON-able function tagged onto the wire.
    expect(envelope.argsB64).toEqual(['s:"note-2"', 's:"Details"']);
    expect(assertLive).not.toHaveBeenCalled();
  });
});

describe('MidenClientProxy — slice-3 reads: exportNote', () => {
  it('flag OFF → exportNote goes inline and returns the raw bytes', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const bytes = await midenClientProxy.exportNote('note-1', 'Details' as any);

    expect(G.__px.inlineExportNote).toHaveBeenCalledWith('note-1', 'Details', undefined);
    expect(Array.from(bytes)).toEqual([1, 2, 3]);
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON → exportNote round-trips the serialized note bytes back verbatim', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from([9, 8, 7, 6]).toString('base64'),
      durationMs: 4
    }));

    const p = midenClientProxy.exportNote('note-2', 'Details' as any);
    await flush();
    fireReady();
    const bytes = await p;

    expect(G.__px.inlineExportNote).not.toHaveBeenCalled();
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('exportNote');
    expect(env.deadline_ms).toBe(15_000);
    // Args cross the wire: noteId + the (string-enum) export type, both JSON-tagged.
    expect(env.argsB64).toEqual(['s:"note-2"', 's:"Details"']);
    // Bytes came back intact (no re-hydration — the caller wants raw bytes).
    expect(Array.from(bytes)).toEqual([9, 8, 7, 6]);
  });

  it('flag ON → a null offscreen result throws (exportNote must always yield bytes)', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));

    const p = midenClientProxy.exportNote('note-3', 'Details' as any).catch((e: Error) => e);
    await flush();
    fireReady();
    const err = await p;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('returned no bytes');
  });
});

describe('MidenClientProxy — slice-3 reads: getInputNoteDetails (plain-DTO round-trip)', () => {
  it('flag OFF → getInputNoteDetails goes inline, forwarding the query', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const details = await midenClientProxy.getInputNoteDetails({ ids: ['n1'] } as any);

    expect(G.__px.inlineGetInputNoteDetails).toHaveBeenCalledWith({ ids: ['n1'] }, undefined);
    expect(details).toEqual([{ __inlineDetail: true }]);
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON → the DTO array survives JSON→bytes→base64→JSON round-trip intact', async () => {
    const { midenClientProxy } = await loadProxy(true);
    // A representative DTO: NUMERIC NoteType/InputNoteState enums (0/2) plus
    // string ids/assets — exactly the InputNoteDetails shape. This is the whole
    // reason getInputNoteDetails CAN move while getConsumableNotes cannot: the
    // interface already reduced the live InputNoteRecord to plain JSON.
    const dto = [
      {
        noteId: '0xabc',
        senderAccountId: 'mtst1qsender',
        assets: [{ amount: '100', faucetId: 'mtst1qfaucet' }],
        noteType: 0,
        nullifier: '0xnull',
        state: 2
      }
    ];
    const bytes = new TextEncoder().encode(JSON.stringify(dto));
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(bytes).toString('base64'),
      durationMs: 6
    }));

    const p = midenClientProxy.getInputNoteDetails({ ids: ['0xabc'] } as any);
    await flush();
    fireReady();
    const details = await p;

    expect(G.__px.inlineGetInputNoteDetails).not.toHaveBeenCalled();
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('getInputNoteDetails');
    // Query arg JSON-tagged across the wire.
    expect(env.argsB64).toEqual(['s:{"ids":["0xabc"]}']);
    // The parsed DTO is deep-equal to what the offscreen side produced — the
    // numeric enums and nested asset strings all survived.
    expect(details).toEqual(dto);
  });

  it('flag ON → an undefined query round-trips as JSON null and an empty result → []', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(new TextEncoder().encode('[]')).toString('base64'),
      durationMs: 2
    }));

    const p = midenClientProxy.getInputNoteDetails();
    await flush();
    fireReady();
    const details = await p;

    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    // `undefined` arg is JSON-null on the wire (decodeArg → null → `?? undefined`).
    expect(env.argsB64).toEqual(['s:null']);
    expect(details).toEqual([]);
  });
});

// The records a details commitment names, read where the store lives (#1389).
describe('MidenClientProxy - getDetailsCommitmentMatches', () => {
  it('forwards a batch inline with its liveness check and preserves entry order', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const assertLive = jest.fn();
    const dto = [
      { notes: [{ noteId: 'n9' }], uncommitted: 0 },
      { notes: [], uncommitted: 1 }
    ];
    G.__px.inlineGetDetailsCommitmentMatches.mockResolvedValueOnce(dto);

    await expect(
      midenClientProxy.getDetailsCommitmentMatches(['0xcommitment', '0xother'], ['n9', 'n10'], assertLive)
    ).resolves.toEqual(dto);

    expect(G.__px.inlineGetDetailsCommitmentMatches).toHaveBeenCalledWith(
      ['0xcommitment', '0xother'],
      ['n9', 'n10'],
      assertLive
    );
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('forwards a batch offscreen and decodes each result in order', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const dto = [
      { notes: [{ noteId: 'n9' }], uncommitted: 0 },
      { notes: [], uncommitted: 1 }
    ];
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(JSON.stringify(dto)).toString('base64'),
      durationMs: 1
    }));

    const pending = midenClientProxy.getDetailsCommitmentMatches(['0xcommitment', '0xother'], ['n9', 'n10']);
    await flush();
    fireReady();

    await expect(pending).resolves.toEqual(dto);
    expect(fakeChrome.runtime.sendMessage.mock.calls[0][0].argsB64).toEqual([
      's:["0xcommitment","0xother"]',
      's:["n9","n10"]'
    ]);
  });

  it('returns one empty entry per requested commitment for a null offscreen reply', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));

    const pending = midenClientProxy.getDetailsCommitmentMatches(['0xcommitment', '0xother'], []);
    await flush();
    fireReady();

    await expect(pending).resolves.toEqual([
      { notes: [], uncommitted: 0 },
      { notes: [], uncommitted: 0 }
    ]);
  });

  it('flag OFF goes inline, forwarding the commitment and the caller check', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const assertLive = jest.fn();

    const matches = await midenClientProxy.getDetailsCommitmentMatches(['0xcommitment'], ['n9'], assertLive);

    expect(G.__px.inlineGetDetailsCommitmentMatches).toHaveBeenCalledWith(['0xcommitment'], ['n9'], assertLive);
    expect(matches).toEqual([{ notes: [{ __inlineDetail: true }], uncommitted: 1 }]);
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON asks the offscreen client and parses the DTO it answers', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const dto = [
      {
        notes: [
          { noteId: '0xreal', senderAccountId: 'mtst1qsender', assets: [], noteType: 0, nullifier: '0xn', state: 2 }
        ],
        uncommitted: 1
      }
    ];
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(new TextEncoder().encode(JSON.stringify(dto))).toString('base64'),
      durationMs: 3
    }));

    const p = midenClientProxy.getDetailsCommitmentMatches(['0xcommitment'], ['0xreal'], jest.fn());
    await flush();
    fireReady();
    const matches = await p;

    expect(G.__px.inlineGetDetailsCommitmentMatches).not.toHaveBeenCalled();
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('getDetailsCommitmentMatches');
    expect(env.argsB64).toEqual(['s:["0xcommitment"]', 's:["0xreal"]']);
    expect(matches).toEqual(dto);
  });

  it('flag ON reads no result as no match', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));

    const p = midenClientProxy.getDetailsCommitmentMatches(['0xcommitment'], []);
    await flush();
    fireReady();

    await expect(p).resolves.toEqual([{ notes: [], uncommitted: 0 }]);
  });
});

/**
 * This read backs the send/swap idempotent-retry guard, and it used to be a
 * hardcoded 'not-found' whenever the flag was on — which is the DEFAULT in the
 * service worker. 'not-found' is not a safe placeholder: `verifySendLanded` maps
 * it to 'unknown', its "cannot prove it landed" verdict, and the retry proceeds
 * on that. So the only path that shipped was the one where the guard could never
 * fire, and a Failed row whose submit had landed was resubmitted — paying twice.
 */
describe('MidenClientProxy — getTransactionCommitState (retry double-send guard)', () => {
  it('flag OFF → goes inline, forwarding the tx id', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const state = await midenClientProxy.getTransactionCommitState('0xtxid');

    expect(G.__px.inlineGetTransactionCommitState).toHaveBeenCalledWith('0xtxid');
    expect(state).toBe('committed');
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it.each(['committed', 'pending', 'not-found'] as const)(
    'flag ON → dispatches and returns %p verbatim',
    async expected => {
      const { midenClientProxy } = await loadProxy(true);
      fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
        ok: true,
        op_id: env.op_id,
        resultB64: Buffer.from(new TextEncoder().encode(JSON.stringify(expected))).toString('base64'),
        durationMs: 3
      }));

      const p = midenClientProxy.getTransactionCommitState('0xtxid');
      await flush();
      fireReady();
      const state = await p;

      expect(G.__px.inlineGetTransactionCommitState).not.toHaveBeenCalled();
      const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
      expect(env.method).toBe('getTransactionCommitState');
      expect(env.argsB64).toEqual(['s:"0xtxid"']);
      expect(state).toBe(expected);
    }
  );

  it('flag ON → an empty dispatch result THROWS rather than reporting a state nobody checked', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));

    const p = midenClientProxy.getTransactionCommitState('0xtxid');
    await flush();
    fireReady();

    // The caller's catch turns a throw into the same conservative 'unknown', but
    // it also logs — where a fabricated 'not-found' was silent.
    await expect(p).rejects.toThrow(/getTransactionCommitState/);
  });
});

describe('MidenClientProxy — slice-4 consumable notes (DTO round-trip)', () => {
  it('flag OFF → getConsumableNotes goes inline via getConsumableNoteDtos (the reducing form)', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const notes = await midenClientProxy.getConsumableNotes('acc-1');

    // Flag-off routes to the DTO-reducing interface method, NOT the raw
    // getConsumableNotes — so the reclaim gate + reduction run inline, exactly
    // as before this slice (just relocated into one place).
    expect(G.__px.inlineGetConsumableNoteDtos).toHaveBeenCalledWith('acc-1', undefined);
    expect(notes).toEqual([{ __inlineConsumable: true }]);
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON → getConsumableNotes routes offscreen and JSON-parses the DTO array back', async () => {
    const { midenClientProxy } = await loadProxy(true);
    // The offscreen side runs the reclaim gate against ITS OWN (sync-running)
    // realm's height and ships a reduced DTO array as UTF-8 JSON.
    const dto = [
      {
        noteId: '0xnote',
        nullifier: '0xnull',
        noteType: 1,
        senderAccountId: 'mtst1qsender',
        state: 2,
        assets: [{ amount: '100', faucetId: 'mtst1qfaucet' }],
        swapAttachment: { orderId: '77', depth: 2 }
      }
    ];
    const bytes = new TextEncoder().encode(JSON.stringify(dto));
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(bytes).toString('base64'),
      durationMs: 7
    }));

    const p = midenClientProxy.getConsumableNotes('acc-2');
    await flush();
    fireReady();
    const notes = await p;

    // Inline reducing form untouched.
    expect(G.__px.inlineGetConsumableNoteDtos).not.toHaveBeenCalled();
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('getConsumableNotes');
    expect(env.deadline_ms).toBe(15_000);
    expect(env.argsB64).toEqual(['s:"acc-2"']);
    // Full DTO survived JSON→bytes→base64→JSON, swapAttachment + numeric enums intact.
    expect(notes).toEqual(dto);
  });

  it('flag ON → a null offscreen result yields an empty DTO array', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));

    const p = midenClientProxy.getConsumableNotes('acc-3');
    await flush();
    fireReady();
    expect(await p).toEqual([]);
  });
});

describe('MidenClientProxy Guardian drift reads', () => {
  it('checks the inline hold before touching the client', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const assertLive = jest.fn(() => {
      throw new Error('hold replaced');
    });

    await expect(midenClientProxy.getGuardianDriftCommitment('acc-1', assertLive)).rejects.toThrow('hold replaced');
    expect(assertLive).toHaveBeenCalledWith('after building the Guardian drift client');
    expect(G.__px.inlineGetGuardianDriftCommitment).not.toHaveBeenCalled();
  });

  it('forwards inline reads after checking hold ownership', async () => {
    const commitment = 'ab'.repeat(32);
    G.__px.inlineGetGuardianDriftCommitment.mockResolvedValueOnce(commitment);
    const { midenClientProxy } = await loadProxy(false);
    const assertLive = jest.fn();

    await expect(midenClientProxy.getGuardianDriftCommitment('acc-1', assertLive)).resolves.toBe(commitment);
    expect(assertLive).toHaveBeenCalledWith('after building the Guardian drift client');
    expect(G.__px.inlineGetGuardianDriftCommitment).toHaveBeenCalledWith('acc-1', assertLive);
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it.each(['ab'.repeat(32), null])('decodes a reduced result without deserializing an account: %p', async value => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(JSON.stringify(value)).toString('base64'),
      durationMs: 1
    }));
    const assertLive = jest.fn();
    const result = midenClientProxy.getGuardianDriftCommitment('acc-1', assertLive);
    await flush();
    fireReady();

    expect(await result).toEqual(value);
    expect(assertLive).toHaveBeenCalledWith('after the offscreen Guardian drift read');
    expect(G.__px.accountDeserialize).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'getGuardianDriftCommitment', deadline_ms: 15_000, argsB64: ['s:"acc-1"'] })
    );
  });

  it('rejects when cacheScope changes while the offscreen Guardian drift read is in flight', async () => {
    let scope = 'mainnet';
    jest.doMock('lib/miden-chain/native-asset', () => ({
      ...jest.requireActual('lib/miden-chain/native-asset'),
      cacheScope: jest.fn(() => scope)
    }));
    const { midenClientProxy } = await loadProxy(true);
    jest.dontMock('lib/miden-chain/native-asset');
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => {
      scope = 'testnet';
      return {
        ok: true,
        op_id: env.op_id,
        resultB64: Buffer.from(JSON.stringify('ab'.repeat(32))).toString('base64'),
        durationMs: 1
      };
    });

    const result = midenClientProxy.getGuardianDriftCommitment('acc-1', jest.fn());
    await flush();
    fireReady();

    await expect(result).rejects.toThrow('Guardian drift account read endpoint changed');
  });

  it.each([
    null,
    Buffer.from('not-json').toString('base64'),
    Buffer.from(JSON.stringify('0x' + 'ab'.repeat(32))).toString('base64'),
    Buffer.from(JSON.stringify('ab'.repeat(31))).toString('base64'),
    Buffer.from(JSON.stringify('zz'.repeat(32))).toString('base64'),
    Buffer.from(JSON.stringify(123)).toString('base64')
  ])('rejects missing or malformed offscreen Guardian drift results: %p', async resultB64 => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: true,
      op_id: env.op_id,
      resultB64,
      durationMs: 1
    }));

    const result = midenClientProxy.getGuardianDriftCommitment('acc-1', jest.fn());
    await flush();
    fireReady();

    await expect(result).rejects.toThrow();
  });
});

describe('MidenClientProxy balance vault snapshots', () => {
  it('checks inline hold ownership after building the client', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const assertLive = jest.fn(() => {
      throw new Error('hold replaced');
    });

    await expect(midenClientProxy.getBalanceVaultSnapshot('acc-1', assertLive)).rejects.toThrow('hold replaced');
    expect(assertLive).toHaveBeenCalledWith('after the balance vault client build');
    expect(G.__px.inlineGetBalanceVaultSnapshot).not.toHaveBeenCalled();
  });

  const snapshot = {
    accountNonce: '5',
    vaultAssets: [{ faucetId: 'mtst1qfaucet', amountBaseUnits: '200' }]
  };

  it.each([snapshot, null])('decodes an explicit offscreen snapshot or absent account: %p', async value => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(JSON.stringify(value)).toString('base64'),
      durationMs: 1
    }));

    const result = midenClientProxy.getBalanceVaultSnapshot('acc-1');
    await flush();
    fireReady();
    expect(await result).toEqual(value);
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'getBalanceVaultSnapshot', deadline_ms: 15_000, argsB64: ['s:"acc-1"'] })
    );
  });

  it.each([
    null,
    Buffer.from(JSON.stringify({ ...snapshot, accountNonce: '1.5' })).toString('base64'),
    Buffer.from(
      JSON.stringify({ ...snapshot, vaultAssets: [{ faucetId: 'mtst1qfaucet', amountBaseUnits: '-1' }] })
    ).toString('base64')
  ])('rejects missing bytes or malformed offscreen values: %p', async resultB64 => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: true,
      op_id: env.op_id,
      resultB64,
      durationMs: 1
    }));

    const result = midenClientProxy.getBalanceVaultSnapshot('acc-1');
    await flush();
    fireReady();
    await expect(result).rejects.toThrow();
  });
});

describe('MidenClientProxy — zero-fill PSWAP cancel request', () => {
  it('flag OFF builds in the inline canonical client and forwards the hold check', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const assertLive = jest.fn();

    await expect(midenClientProxy.buildPswapCancelRequest('acc-1', 'tip-1', assertLive)).resolves.toEqual(
      new Uint8Array([20, 14, 7, 6])
    );

    // One call with the flag, false for a live order (#1487).
    expect(G.__px.inlineBuildPswapCancelRequest).toHaveBeenCalledWith('acc-1', 'tip-1', assertLive, {
      allowNodeNote: false
    });
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON returns the offscreen-built request bytes verbatim', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const bytes = new Uint8Array([20, 14, 7, 6]);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(bytes).toString('base64'),
      durationMs: 4
    }));

    const pending = midenClientProxy.buildPswapCancelRequest('acc-2', 'tip-2');
    await flush();
    fireReady();

    await expect(pending).resolves.toEqual(bytes);
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('buildPswapCancelRequest');
    expect(env.argsB64).toEqual(['s:"acc-2"', 's:"tip-2"', 's:false']);
    expect(env.deadline_ms).toBe(15_000);
    expect(G.__px.inlineBuildPswapCancelRequest).not.toHaveBeenCalled();
  });

  // A recovered order's note exists only on the node (#1487).
  it('flag OFF forwards the node-note option to the inline client', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const assertLive = jest.fn();

    await midenClientProxy.buildPswapCancelRequest('acc-1', 'tip-1', assertLive, { allowNodeNote: true });

    expect(G.__px.inlineBuildPswapCancelRequest).toHaveBeenCalledWith('acc-1', 'tip-1', assertLive, {
      allowNodeNote: true
    });
  });

  it('flag ON sends the node-note option, with room in the deadline for its two node reads', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const bytes = new Uint8Array([9, 9]);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(bytes).toString('base64'),
      durationMs: 4
    }));

    const pending = midenClientProxy.buildPswapCancelRequest('acc-2', 'tip-2', undefined, { allowNodeNote: true });
    await flush();
    fireReady();

    await expect(pending).resolves.toEqual(bytes);
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.argsB64).toEqual(['s:"acc-2"', 's:"tip-2"', 's:true']);
    expect(env.deadline_ms).toBe(25_000);
  });

  // A private order note has no body on the node: the row's own copy crosses as base64 as a fourth argument.
  it("flag ON sends the row's order note bytes as base64 only when the caller has them", async () => {
    const { midenClientProxy } = await loadProxy(true);
    const bytes = new Uint8Array([7]);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(bytes).toString('base64'),
      durationMs: 2
    }));

    const pending = midenClientProxy.buildPswapCancelRequest('acc-4', 'tip-4', undefined, {
      orderNoteBytes: new Uint8Array([1, 2, 3])
    });
    await flush();
    fireReady();

    await expect(pending).resolves.toEqual(bytes);
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.argsB64).toEqual(['s:"acc-4"', 's:"tip-4"', 's:false', 's:"AQID"']);
    expect(env.deadline_ms).toBe(15_000);
  });

  it('flag ON refuses a missing request payload', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));

    const pending = midenClientProxy.buildPswapCancelRequest('acc-3', 'tip-3');
    await flush();
    fireReady();

    await expect(pending).rejects.toThrow('returned no request bytes');
  });

  it('flag OFF builds in inline canonical client and forwards assertLive without inspecting or acquiring lock', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const input = {
      accountId: 'acc',
      faucetId: '0xf1',
      totalAmount: '100',
      slotCount: 1,
      distribution: 'equal' as const,
      mode: 'group' as const,
      network: 'testnet' as const,
      blocksUntilExpiry: 0
    };
    const assertLive = jest.fn();

    // Even when another coroutine holds the inline WASM lock, proxy forwards caller's assertLive directly.
    G.__px.inlineHold = { foreign: true };
    const resHeld = await midenClientProxy.buildClaimPacketCreateRequest(input, assertLive);
    expect(G.__px.inlineBuildClaimPacketCreateRequest).toHaveBeenCalledWith(input, assertLive);
    expect(G.__px.withWasmClientLock).not.toHaveBeenCalled();
    expect(resHeld.requestBytes).toEqual(new Uint8Array([1, 2, 3]));

    G.__px.inlineHold = null;
    const resUnheld = await midenClientProxy.buildClaimPacketCreateRequest(input);
    expect(G.__px.inlineBuildClaimPacketCreateRequest).toHaveBeenLastCalledWith(input, undefined);
    expect(G.__px.withWasmClientLock).not.toHaveBeenCalled();
    expect(resUnheld.requestBytes).toEqual(new Uint8Array([1, 2, 3]));

    const secret = new Uint8Array(32).fill(5);
    const consumeBytes = await midenClientProxy.buildClaimPacketConsumeRequest('acc', [], secret, assertLive);
    expect(G.__px.inlineBuildClaimPacketConsumeRequest).toHaveBeenCalledWith('acc', [], secret, assertLive);
    expect(G.__px.withWasmClientLock).not.toHaveBeenCalled();
    expect(consumeBytes).toEqual(new Uint8Array([15, 16, 17]));
  });

  it('flag ON → buildClaimPacketCreateRequest decodes offscreen JSON + requestBytesB64 and throws on null', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const wire = {
      requestBytesB64: Buffer.from([7, 8, 9]).toString('base64'),
      approvedOutputNoteIds: ['0xn0'],
      packetRecord: { packId: 'p1' },
      secretBundle: { packId: 'p1' },
      shareUrls: ['https://bread.miden.xyz/claim#v=1&p=test']
    };
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(JSON.stringify(wire), 'utf8').toString('base64'),
      durationMs: 3
    }));

    const pending = midenClientProxy.buildClaimPacketCreateRequest({
      accountId: 'acc',
      faucetId: '0xf1',
      totalAmount: '100',
      slotCount: 1,
      distribution: 'equal',
      mode: 'group',
      network: 'testnet',
      blocksUntilExpiry: 0
    });
    await flush();
    fireReady();
    const res = await pending;
    expect(res.requestBytes).toEqual(new Uint8Array([7, 8, 9]));
    expect(res.packetRecord.packId).toBe('p1');

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));
    const errPending = midenClientProxy
      .buildClaimPacketCreateRequest({
        accountId: 'acc',
        faucetId: '0xf1',
        totalAmount: '100',
        slotCount: 1,
        distribution: 'equal',
        mode: 'group',
        network: 'testnet',
        blocksUntilExpiry: 0
      })
      .catch((e: Error) => e);
    await flush();
    fireReady();
    expect(((await errPending) as Error).message).toContain('returned no payload');
  });
});

describe('MidenClientProxy — slice-7a reach-through reads', () => {
  // ── getSyncHeight ─────────────────────────────────────────────────────────
  it('flag OFF → getSyncHeight() reads the inline client height verbatim (no sync)', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const height = await midenClientProxy.getSyncHeight();

    expect(G.__px.inlineGetSyncHeight).toHaveBeenCalledTimes(1);
    expect(G.__px.inlineSync).not.toHaveBeenCalled();
    expect(height).toBe(4242);
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag OFF → getSyncHeight({ fresh:true }) runs the inline network sync + reads blockNum (byte-identical)', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const height = await midenClientProxy.getSyncHeight({ fresh: true });

    expect(G.__px.inlineSyncState).toHaveBeenCalledTimes(1);
    expect(G.__px.inlineSync).not.toHaveBeenCalled();
    expect(G.__px.inlineGetSyncHeight).not.toHaveBeenCalled();
    expect(height).toBe(5000);
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('refuses to sync after inline client acquisition outlives its hold', async () => {
    const { midenClientProxy } = await loadProxy(false);
    let release: (client: unknown) => void = () => undefined;
    G.__px.getMidenClient.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = resolve;
        })
    );
    const height = midenClientProxy.getSyncHeight({ fresh: true });
    G.__px.inlineHold = { replacement: true };
    release({ syncState: G.__px.inlineSyncState });
    await expect(height).rejects.toThrow('hold replaced');
    expect(G.__px.inlineSyncState).not.toHaveBeenCalled();
  });

  it('does not read a borrowed height summary after its sync lost the hold', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const blockNum = jest.fn(() => 5000);
    G.__px.inlineSyncState.mockImplementationOnce(async () => {
      G.__px.inlineHold = { replacement: true };
      return { blockNum };
    });
    await expect(midenClientProxy.getSyncHeight({ fresh: true })).rejects.toThrow('hold replaced');
    expect(blockNum).not.toHaveBeenCalled();
  });

  it('flag ON → getSyncHeight() dispatches with the read deadline + fresh:false and parses the number', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(new TextEncoder().encode(JSON.stringify(4242))).toString('base64'),
      durationMs: 2
    }));

    const p = midenClientProxy.getSyncHeight();
    await flush();
    fireReady();
    const height = await p;

    expect(G.__px.getMidenClient).not.toHaveBeenCalled();
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('getSyncHeight');
    expect(env.deadline_ms).toBe(15_000);
    expect(env.argsB64).toEqual(['s:false']);
    expect(height).toBe(4242);
  });

  it('flag ON → getSyncHeight({ fresh:true }) carries the SYNC backstop deadline + fresh:true', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(new TextEncoder().encode(JSON.stringify(5000))).toString('base64'),
      durationMs: 12
    }));

    const p = midenClientProxy.getSyncHeight({ fresh: true });
    await flush();
    fireReady();
    const height = await p;

    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('getSyncHeight');
    // A fresh read runs a network sync → the 45s sync backstop, not the 15s read one.
    expect(env.deadline_ms).toBe(45_000);
    expect(env.argsB64).toEqual(['s:true']);
    expect(height).toBe(5000);
  });

  it('flag ON → a null getSyncHeight result throws (height must always come back)', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));

    const p = midenClientProxy.getSyncHeight().catch((e: Error) => e);
    await flush();
    fireReady();
    const err = await p;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('returned no height');
  });

  // ── getPswapLineage ───────────────────────────────────────────────────────
  it('flag OFF → getPswapLineage reduces the inline live PswapLineageRecord to a DTO', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const dto = await midenClientProxy.getPswapLineage('77');

    expect(G.__px.inlineLineage).toHaveBeenCalledWith('77');
    // The shared reducer read every field the two callers use, BigInts → strings.
    expect(dto).toEqual({
      orderId: '77',
      currentTipNoteId: '0xtip',
      currentDepth: 2,
      state: 1,
      remainingOffered: '10',
      remainingRequested: '20'
    });
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag OFF → getPswapLineage returns null when the client is not tracking the order', async () => {
    const { midenClientProxy } = await loadProxy(false);
    G.__px.inlineLineage = jest.fn(async () => null);
    expect(await midenClientProxy.getPswapLineage('99')).toBeNull();
  });

  it('flag ON → getPswapLineage dispatches with the order id as a string and parses the DTO back', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const dto = {
      orderId: '77',
      currentTipNoteId: '0xtip',
      currentDepth: 2,
      state: 1,
      remainingOffered: '10',
      remainingRequested: '20'
    };
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(new TextEncoder().encode(JSON.stringify(dto))).toString('base64'),
      durationMs: 3
    }));

    // A BigInt order id must cross as a string (JSON can't encode BigInt).
    const p = midenClientProxy.getPswapLineage(77n);
    await flush();
    fireReady();
    const result = await p;

    expect(G.__px.inlineLineage).not.toHaveBeenCalled();
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('getPswapLineage');
    expect(env.deadline_ms).toBe(15_000);
    expect(env.argsB64).toEqual(['s:"77"']);
    expect(result).toEqual(dto);
  });

  it('flag ON → a null getPswapLineage result yields null (order not tracked offscreen)', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));
    const p = midenClientProxy.getPswapLineage('77');
    await flush();
    fireReady();
    expect(await p).toBeNull();
  });

  it('reads all inline lineages once without IPC and preserves decimal amounts', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const result = await midenClientProxy.getPswapLineages(() => {});

    expect(G.__px.inlineLineages).toHaveBeenCalledTimes(1);
    expect(G.__px.inlineLineage).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
    expect(result).toEqual([
      {
        orderId: '77',
        currentTipNoteId: '0xtip',
        currentDepth: 2,
        state: 1,
        remainingOffered: '9007199254740993',
        remainingRequested: '20'
      },
      {
        orderId: '88',
        currentTipNoteId: '0xtip88',
        currentDepth: 0,
        state: 0,
        remainingOffered: '30',
        remainingRequested: '40'
      }
    ]);
  });

  it('does not start a bulk SDK read after the client acquisition loses its hold', async () => {
    const { midenClientProxy } = await loadProxy(false);
    let live = true;
    const acquire = G.__px.getMidenClient;
    G.__px.getMidenClient = jest.fn(async () => {
      const client = await acquire();
      live = false;
      return client;
    });
    await expect(
      midenClientProxy.getPswapLineages(() => {
        if (!live) throw new Error('abandoned hold');
      })
    ).rejects.toThrow('abandoned hold');
    expect(G.__px.inlineLineages).not.toHaveBeenCalled();
  });

  it('does not reduce bulk live records after the SDK read loses its hold', async () => {
    const { midenClientProxy } = await loadProxy(false);
    let live = true;
    const readRecord = jest.fn(() => '77');
    G.__px.inlineLineages = jest.fn(async () => {
      live = false;
      return [{ orderId: readRecord }];
    });
    await expect(
      midenClientProxy.getPswapLineages(() => {
        if (!live) throw new Error('abandoned hold');
      })
    ).rejects.toThrow('abandoned hold');
    expect(readRecord).not.toHaveBeenCalled();
  });

  it.each([
    [],
    [
      {
        orderId: '77',
        currentTipNoteId: '0xtip',
        currentDepth: 2,
        state: 1,
        remainingOffered: '9007199254740993',
        remainingRequested: '20'
      }
    ]
  ])('routes a bulk lineage snapshot through offscreen with no arguments', async (...rows) => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(JSON.stringify(rows)).toString('base64'),
      durationMs: 1
    }));
    const pending = midenClientProxy.getPswapLineages(() => {});
    await flush();
    fireReady();
    expect(await pending).toEqual(rows);
    expect(fakeChrome.runtime.sendMessage.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        method: 'getPswapLineages',
        argsB64: [],
        deadline_ms: 15_000
      })
    );
    expect(G.__px.inlineLineages).not.toHaveBeenCalled();
  });

  it('rejects an absent offscreen bulk snapshot instead of reporting no tracked orders', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));
    const pending = midenClientProxy.getPswapLineages(() => {}).catch((error: Error) => error);
    await flush();
    fireReady();
    expect(await pending).toEqual(new Error('getPswapLineages: offscreen document returned no snapshot'));
  });

  // ── getInputNoteSummary ───────────────────────────────────────────────────
  it('inline summary carries fee assets under its current hold', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const nativeId = 'native-faucet';
    const tokenId = 'token-faucet';
    const record = {
      metadata: jest.fn(() => ({ noteType: () => 1 })),
      details: jest.fn(() => ({
        assets: () => ({
          fungibleAssets: () => [
            { faucetId: () => ({ canonical: nativeId }), amount: () => 10000n },
            { faucetId: () => ({ canonical: tokenId }), amount: () => 7n }
          ]
        })
      }))
    };
    G.__px.inlineGetInputNote.mockResolvedValue(record);
    const summary = await midenClientProxy.getInputNoteSummary('0xn');

    expect(G.__px.inlineGetInputNote).toHaveBeenCalledWith('0xn');
    expect(G.__px.inlineGetInputNote).toHaveBeenCalledTimes(1);
    expect(summary).toEqual({
      noteType: 1,
      assets: [
        { faucetId: nativeId, amount: '10000' },
        { faucetId: tokenId, amount: '7' }
      ]
    });
    expect(record.details).toHaveBeenCalledTimes(1);
    expect(JSON.parse(JSON.stringify(summary))).toEqual(summary);
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();

    const client = await G.__px.getMidenClient();
    G.__px.inlineGetInputNote.mockClear();
    G.__px.getMidenClient = jest.fn(async () => {
      G.__px.inlineHold = { mock: 'replacement-during-build' };
      return client;
    });
    await expect(midenClientProxy.getInputNoteSummary('stale-build')).rejects.toThrow('hold replaced');
    expect(G.__px.inlineGetInputNote).not.toHaveBeenCalled();

    const staleRecord = { metadata: record.metadata, details: record.details };
    staleRecord.metadata.mockClear();
    staleRecord.details.mockClear();
    G.__px.getMidenClient = jest.fn(async () => client);
    G.__px.inlineGetInputNote.mockImplementation(async () => {
      G.__px.inlineHold = { mock: 'replacement-during-read' };
      return staleRecord;
    });
    await expect(midenClientProxy.getInputNoteSummary('stale-record')).rejects.toThrow('hold replaced');
    expect(staleRecord.metadata).not.toHaveBeenCalled();
    expect(staleRecord.details).not.toHaveBeenCalled();
  });

  it('flag OFF → getInputNoteSummary returns null for a not-found note (preserves the caller throw)', async () => {
    const { midenClientProxy } = await loadProxy(false);
    G.__px.inlineGetInputNote = jest.fn(async () => null);
    expect(await midenClientProxy.getInputNoteSummary('missing')).toBeNull();
  });

  it('flag ON → getInputNoteSummary dispatches by note id and parses the DTO back', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const nativeId = 'native-faucet';
    const tokenId = 'token-faucet';
    const dto = {
      noteType: 1,
      assets: [
        { faucetId: nativeId, amount: '10000' },
        { faucetId: tokenId, amount: '7' }
      ]
    };
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(new TextEncoder().encode(JSON.stringify(dto))).toString('base64'),
      durationMs: 2
    }));

    const p = midenClientProxy.getInputNoteSummary('0xn');
    await flush();
    fireReady();
    const summary = await p;

    expect(G.__px.inlineGetInputNote).not.toHaveBeenCalled();
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('getInputNoteSummary');
    expect(env.deadline_ms).toBe(15_000);
    expect(env.argsB64).toEqual(['s:"0xn"']);
    expect(summary).toEqual(dto);
  });

  it('flag ON → a null getInputNoteSummary result is a not-found note (null)', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));
    const p = midenClientProxy.getInputNoteSummary('missing');
    await flush();
    fireReady();
    expect(await p).toBeNull();
  });

  // ── importNoteBytes (store WRITE) ─────────────────────────────────────────
  const callerHold = { mock: 'caller-hold' } as unknown as WasmLockHold;

  it('flag OFF → importNoteBytes imports into the inline client store and returns the id', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const bytes = new Uint8Array([1, 2, 3]);
    const id = await midenClientProxy.importNoteBytes(bytes, callerHold);

    expect(G.__px.inlineImportNoteBytes).toHaveBeenCalledWith(bytes, callerHold);
    expect(G.__px.withWasmClientLock).not.toHaveBeenCalled();
    expect(id).toBe('0ximportedid');
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON → importNoteBytes ships raw bytes to the offscreen store and returns the imported id', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(new TextEncoder().encode('0xoffscreenid')).toString('base64'),
      durationMs: 3
    }));

    const p = midenClientProxy.importNoteBytes(new Uint8Array([0xab, 0xcd]), callerHold);
    await flush();
    fireReady();
    const id = await p;

    // Imported into the OFFSCREEN store, never the dormant SW client.
    expect(G.__px.inlineImportNoteBytes).not.toHaveBeenCalled();
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('importNoteBytes');
    expect(env.deadline_ms).toBe(60_000);
    // Note bytes cross as RAW base64 (the 'b:' tag), never JSON, and the hold stays in this realm.
    expect(env.argsB64).toHaveLength(1);
    expect(env.argsB64[0].startsWith('b:')).toBe(true);
    expect(Array.from(Buffer.from(env.argsB64[0].slice(2), 'base64'))).toEqual([0xab, 0xcd]);
    expect(id).toBe('0xoffscreenid');
  });

  it('preserves a typed recovery journal failure from offscreen note import', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { WalletStorageUnavailableError } = await import('../storage-health');
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'Wallet storage unavailable',
      errorName: 'WalletStorageUnavailableError'
    }));

    const result = midenClientProxy.importNoteBytes(new Uint8Array([1]), callerHold).catch((error: unknown) => error);
    await flush();
    fireReady();

    expect(await result).toBeInstanceOf(WalletStorageUnavailableError);
  });

  it('flag ON → a null importNoteBytes result throws (an import must yield an id)', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));
    const p = midenClientProxy.importNoteBytes(new Uint8Array([1]), callerHold).catch((e: Error) => e);
    await flush();
    fireReady();
    const err = await p;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('no note id');
  });
});

describe('MidenClientProxy - Guardian history ops', () => {
  it.each([
    {
      name: 'importGuardianHistoryP2ideNotes',
      invoke: (proxy: typeof import('./miden-client-proxy').midenClientProxy) =>
        proxy.importGuardianHistoryP2ideNotes('summary', 'account', 'note'),
      inline: () => G.__px.inlineImportGuardianHistoryP2ideNotes,
      args: () => ['summary', 'account', 'note', G.__px.inlineHold],
      expected: undefined
    },
    {
      name: 'decodeGuardianHistory',
      invoke: (proxy: any) => proxy.decodeGuardianHistory('summary'),
      inline: () => G.__px.inlineDecodeGuardianHistory,
      args: () => ['summary', G.__px.inlineHold],
      expected: { __inlineSummary: true }
    },
    {
      name: 'getGuardianResultCommitment',
      invoke: (proxy: any) => proxy.getGuardianResultCommitment(new Uint8Array([4, 2])),
      inline: () => G.__px.inlineGetGuardianResultCommitment,
      args: () => [new Uint8Array([4, 2]), G.__px.inlineHold],
      expected: '0xinlinecommitment'
    }
  ])(
    'flag ON but no chrome.offscreen API → $name runs inline under withWasmClientLock, with the hold it took',
    async ({ invoke, inline, args, expected }) => {
      installChromeMock({ withOffscreen: false });
      const { midenClientProxy } = await loadProxy(true);
      await expect(invoke(midenClientProxy)).resolves.toEqual(expected);
      expect(G.__px.withWasmClientLock).toHaveBeenCalledTimes(1);
      expect(inline()).toHaveBeenCalledWith(...args());
      expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
    }
  );
});

describe('MidenClientProxy — slice-7-reads getSerializedInputNoteDetails (invalid-note detail batch)', () => {
  // A live-record mock carrying exactly what the detail reducer reaches through.
  // `fungibleAssets: []` keeps the reducer off the SDK bech32 helper (unmocked here)
  // while still proving state/nullifier/noteId reduction and per-id iteration.
  const record = (state: string, nullifier: string) => ({
    details: () => ({ assets: () => ({ fungibleAssets: () => [] }) }),
    state: () => ({ toString: () => state }),
    nullifier: () => ({ toString: () => nullifier })
  });

  it('flag OFF → reduces inline records per id, skips a not-found (null) note, never touches offscreen', async () => {
    const { midenClientProxy } = await loadProxy(false);
    G.__px.inlineGetInputNote = jest.fn(async (id: string) =>
      id === 'missing' ? null : record('Invalid', `null-${id}`)
    );

    const notes = await midenClientProxy.getSerializedInputNoteDetails(['n1', 'missing', 'n2']);

    // One inline getInputNote per requested id (byte-identical to the old handler loop).
    expect(G.__px.inlineGetInputNote).toHaveBeenCalledTimes(3);
    expect(notes).toEqual([
      { noteId: 'n1', state: 'Invalid', assets: [], nullifier: 'null-n1' },
      { noteId: 'n2', state: 'Invalid', assets: [], nullifier: 'null-n2' }
    ]);
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag OFF → skips a note whose lookup throws (the inline per-note try/catch)', async () => {
    const { midenClientProxy } = await loadProxy(false);
    G.__px.inlineGetInputNote = jest.fn(async (id: string) => {
      if (id === 'boom') throw new Error('not found');
      return record('Committed', '0xok');
    });

    const notes = await midenClientProxy.getSerializedInputNoteDetails(['boom', 'ok']);
    expect(notes).toEqual([{ noteId: 'ok', state: 'Committed', assets: [], nullifier: '0xok' }]);
  });

  it('flag ON → dispatches the id batch in ONE op (read deadline) and parses the DTO array back', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const dtos = [
      { noteId: 'n1', state: 'Invalid', assets: [{ amount: '5', faucetId: 'mtst1qfaucet' }], nullifier: '0xn1' }
    ];
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(new TextEncoder().encode(JSON.stringify(dtos))).toString('base64'),
      durationMs: 3
    }));

    const p = midenClientProxy.getSerializedInputNoteDetails(['n1', 'n2']);
    await flush();
    fireReady();
    const notes = await p;

    // Never used the dormant SW client.
    expect(G.__px.inlineGetInputNote).not.toHaveBeenCalled();
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('getSerializedInputNoteDetails');
    expect(env.deadline_ms).toBe(15_000);
    // The whole id array crosses as ONE JSON arg — one offscreen op, not one-per-note.
    expect(env.argsB64).toEqual(['s:["n1","n2"]']);
    expect(notes).toEqual(dtos);
  });

  it('flag ON → a null result yields [] (no matching notes in the offscreen store)', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));
    const p = midenClientProxy.getSerializedInputNoteDetails(['n1']);
    await flush();
    fireReady();
    expect(await p).toEqual([]);
  });
});

/** A sign request the offscreen document posts for `op_id`: public key 0x0a, signing inputs 0x0b. */
function signRequestFor(op_id: string): OffscreenSignRequest {
  return {
    target: 'sw',
    type: 'OFFSCREEN_SIGN_REQUEST',
    op_id,
    sign_id: `sign-${op_id}`,
    publicKeyB64: Buffer.from([0x0a]).toString('base64'),
    signingInputsB64: Buffer.from([0x0b]).toString('base64')
  };
}

describe('MidenClientProxy - dryRunTransaction (the USDCx burn fee probe)', () => {
  const REQUEST = new Uint8Array([1, 2, 3]);

  it('flag OFF → dry-runs on the inline client under the caller hold, with no sync and no note import', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const { executeForSummaryAtTip } = await import('@openzeppelin/miden-multisig-client');

    const result = await midenClientProxy.dryRunTransaction('0xaccount', REQUEST, G.__px.inlineHold);

    // The multisig mock's summary serializes to [0xab].
    expect(result).toEqual({ summaryBytes: Buffer.from([0xab]).toString('base64') });
    const inline = await G.__px.getMidenClient.mock.results[0].value;
    expect(G.__px.prepareCustomRequestBytes).toHaveBeenCalledWith(
      inline.client,
      '0xaccount',
      REQUEST,
      G.__px.inlineHold
    );
    expect(executeForSummaryAtTip).toHaveBeenCalledWith(inline.client, '0xaccount', { __request: [1, 2, 3] });
    expect(G.__px.inlineSyncState).not.toHaveBeenCalled();
    expect(G.__px.inlineSync).not.toHaveBeenCalled();
    expect(G.__px.inlineImportNoteBytes).not.toHaveBeenCalled();
    // The caller holds the lock; the proxy takes none of its own.
    expect(G.__px.withWasmClientLock).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON → forwards ONE dryRunTransaction op with a deadline and parses its result', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const answer = { executedBytes: 'ZXhlY3V0ZWQ=' };
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(new TextEncoder().encode(JSON.stringify(answer))).toString('base64'),
      durationMs: 2
    }));

    const p = midenClientProxy.dryRunTransaction('0xaccount', REQUEST, G.__px.inlineHold);
    await flush();
    fireReady();

    await expect(p).resolves.toEqual(answer);
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('dryRunTransaction');
    expect(env.deadline_ms).toEqual(expect.any(Number));
    expect(env.deadline_ms).toBeGreaterThan(0);
    expect(env.argsB64).toEqual(['s:"0xaccount"', `b:${Buffer.from(REQUEST).toString('base64')}`]);
    // The service worker's own client is never built for the probe.
    expect(G.__px.getMidenClient).not.toHaveBeenCalled();
  });

  it('flag ON → a dry run that answers nothing rejects', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));

    const p = midenClientProxy.dryRunTransaction('0xaccount', REQUEST, G.__px.inlineHold).catch((e: Error) => e);
    await flush();
    fireReady();

    expect(await p).toBeInstanceOf(Error);
  });

  // A single-key account's dry run signs mid-execute, and as a read it registers no signer of its own.
  it('signs a dry run with the default signer while its op runs', async () => {
    const { midenClientProxy, handleOffscreenSignRequest } = await loadProxy(true);
    const defaultSigner = jest.fn(async () => new Uint8Array([0x7]));
    const answer = { executedBytes: 'ZXhlY3V0ZWQ=' };
    const signResponses: unknown[] = [];
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => {
      signResponses.push(await handleOffscreenSignRequest(signRequestFor(env.op_id), defaultSigner));
      return {
        ok: true,
        op_id: env.op_id,
        resultB64: Buffer.from(new TextEncoder().encode(JSON.stringify(answer))).toString('base64'),
        durationMs: 2
      };
    });

    const p = midenClientProxy.dryRunTransaction('0xaccount', REQUEST, G.__px.inlineHold);
    await flush();
    fireReady();

    await expect(p).resolves.toEqual(answer);
    expect(defaultSigner).toHaveBeenCalledWith('0a', '0b');
    expect(signResponses).toEqual([
      { ok: true, sign_id: expect.any(String), signatureB64: Buffer.from([0x7]).toString('base64') }
    ]);
  });

  it('flag ON → a dry run whose default signer throws settles with no sign reason', async () => {
    const { midenClientProxy, handleOffscreenSignRequest, __test } = await loadProxy(true);
    const defaultSigner = jest.fn(async () => {
      throw new Error('signer unavailable');
    });
    let signResponse: any;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => {
      signResponse = await handleOffscreenSignRequest(signRequestFor(env.op_id), defaultSigner);
      return { ok: false, op_id: env.op_id, error: 'sign failed in offscreen execute' };
    });

    const settled = midenClientProxy.dryRunTransaction('0xaccount', REQUEST, G.__px.inlineHold).catch((e: Error) => e);
    await flush();
    fireReady();
    await settled;

    // The failure is classified and returned; the reason is released with the signing read.
    expect(signResponse).toEqual(expect.objectContaining({ ok: false, reason: 'internal' }));
    expect(__test.opSignReasonsSize()).toBe(0);
  });

  it('records no sign reason when the op released its signer before the signer failed', async () => {
    const { handleOffscreenSignRequest, __test } = await loadProxy(true);
    let fail: (e: Error) => void = () => undefined;
    const signer = jest.fn(
      () =>
        new Promise<Uint8Array>((_resolve, reject) => {
          fail = reject;
        })
    );
    const release = __test.allowDefaultSigner('op-late');

    const pending = handleOffscreenSignRequest(signRequestFor('op-late'), signer);
    await flush();
    release();
    fail(new Error('signer failed after the op ended'));

    expect(await pending).toEqual(expect.objectContaining({ ok: false, sign_id: 'sign-op-late' }));
    expect(__test.opSignReasonsSize()).toBe(0);
  });

  it("refuses the dry run's op once it has settled", async () => {
    const { midenClientProxy, handleOffscreenSignRequest } = await loadProxy(true);
    const defaultSigner = jest.fn(async () => new Uint8Array([0x7]));
    let dryRunOpId = '';
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => {
      dryRunOpId = env.op_id;
      await handleOffscreenSignRequest(signRequestFor(env.op_id), defaultSigner);
      return {
        ok: true,
        op_id: env.op_id,
        resultB64: Buffer.from(new TextEncoder().encode('{}')).toString('base64'),
        durationMs: 1
      };
    });

    const p = midenClientProxy.dryRunTransaction('0xaccount', REQUEST, G.__px.inlineHold);
    await flush();
    fireReady();
    await p;
    expect(defaultSigner).toHaveBeenCalledTimes(1);

    const late = await handleOffscreenSignRequest(signRequestFor(dryRunOpId), defaultSigner);

    expect(late).toEqual(expect.objectContaining({ ok: false, reason: 'rejected' }));
    expect(defaultSigner).toHaveBeenCalledTimes(1);
  });
});

describe('MidenClientProxy — deadline kill', () => {
  it('deadline → closeDocument + reopen + rejects the op with OperationAbortedError', async () => {
    const { midenClientProxy, __test } = await loadProxy(true);
    const { OperationAbortedError } = await import('./offscreen-codec');
    // Never resolves → the only way out is the deadline.
    fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));

    const p = midenClientProxy.call('getAccount', ['acc'], { deadlineMs: 20 }).catch((e: Error) => e);
    await flush();
    fireReady(); // open resolves → message sent → deadline armed
    await flush();
    expect(__test.inFlightSize()).toBe(1);

    await wait(40); // trip the deadline
    fireReady(); // let the reopen's ready gate resolve
    await flush();

    const err = await p;
    expect(err).toBeInstanceOf(OperationAbortedError);
    expect((err as any).reason).toBe('deadline');
    expect((err as any).facts).toEqual({
      started: false,
      deadline: { owner: 'own', timer: 'dispatch', killer: 'read' }
    });
    expect(fakeChrome.offscreen.closeDocument).toHaveBeenCalledTimes(1);
    // Reopened a fresh doc (initial create + reopen create).
    expect(fakeChrome.offscreen.createDocument.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(__test.inFlightSize()).toBe(0);
  });

  it.each([
    ['isOutputNoteConsumed', 'mock-note'],
    ['getAccount', 'mock-account'],
    ['getConsumableNotes', 'mock-account']
  ] as const)('lets a running sync finish when a queued %s read reaches its deadline', async (method, arg) => {
    jest.useFakeTimers();
    try {
      const { midenClientProxy, markOpStarted } = await loadProxy(true);
      let finishSync!: () => void;
      const syncWork = new Promise<void>(resolve => {
        finishSync = resolve;
      });
      let readOpId = '';
      fakeChrome.runtime.sendMessage.mockImplementation(
        async (env: { type?: string; method?: string; op_id: string }) => {
          if (env.method === 'syncState') {
            markOpStarted(env.op_id);
            await syncWork;
            return { ok: true, op_id: env.op_id, resultB64: null, durationMs: 20_000 };
          }
          if (env.method === method) {
            readOpId = env.op_id;
          }
          return new Promise(() => {});
        }
      );

      const sync = midenClientProxy.syncState();
      void sync.catch(() => {});
      await jest.advanceTimersByTimeAsync(0);
      fireReady();
      await jest.advanceTimersByTimeAsync(0);
      expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ method: 'syncState' }));

      const read = midenClientProxy[method](arg).catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(0);
      expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ method, deadline_ms: 15_000 })
      );

      await jest.advanceTimersByTimeAsync(15_000);
      await expect(read).resolves.toMatchObject({
        reason: 'deadline-no-kill',
        facts: { started: false, deadline: { owner: 'own', timer: 'dispatch', killer: 'read' } }
      });
      expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ target: 'offscreen', type: 'OFFSCREEN_CANCEL', op_id: readOpId })
      );
      expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();

      finishSync();
      await expect(sync).resolves.toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('closes and reopens offscreen when a started syncState reaches its own 45s deadline', async () => {
    jest.useFakeTimers();
    try {
      const { midenClientProxy, markOpStarted, __test } = await loadProxy(true);
      const { OperationAbortedError } = await import('./offscreen-codec');
      fakeChrome.runtime.sendMessage.mockImplementation((env: { method?: string; op_id: string }) => {
        if (env.method === 'syncState') markOpStarted(env.op_id);
        return new Promise(() => {});
      });

      const sync = midenClientProxy.syncState().catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(0);
      fireReady();
      await jest.advanceTimersByTimeAsync(0);
      expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'syncState', deadline_ms: 45_000 })
      );

      await jest.advanceTimersByTimeAsync(45_000);
      fireReady();

      const error = await sync;
      expect(error).toBeInstanceOf(OperationAbortedError);
      expect(error).toMatchObject({
        reason: 'deadline',
        facts: { started: true, deadline: { owner: 'own', timer: 'started', killer: 'read' } }
      });
      expect(fakeChrome.offscreen.closeDocument).toHaveBeenCalledTimes(1);
      expect(fakeChrome.offscreen.createDocument).toHaveBeenCalledTimes(2);
      expect(__test.inFlightSize()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('downgrades a queued importNoteBytes expiring behind a started syncState without closing offscreen', async () => {
    jest.useFakeTimers();
    try {
      const { midenClientProxy, markOpStarted } = await loadProxy(true);
      let finishSync!: () => void;
      const syncWork = new Promise<void>(resolve => {
        finishSync = resolve;
      });
      let syncOpId = '';
      fakeChrome.runtime.sendMessage.mockImplementation(async (env: { method: string; op_id: string }) => {
        if (env.method === 'syncState') {
          syncOpId = env.op_id;
          await syncWork;
          return { ok: true, op_id: env.op_id, resultB64: null, durationMs: 20_000 };
        }
        return new Promise(() => {});
      });

      const sync = midenClientProxy.syncState();
      void sync.catch(() => {});
      await jest.advanceTimersByTimeAsync(0);
      fireReady();
      await jest.advanceTimersByTimeAsync(0);

      const imported = midenClientProxy.importNoteBytes(new Uint8Array([1, 2]), {} as never).catch((e: unknown) => e);
      // Simulate syncState winning the mutex 20s after importNoteBytes was queued so importNoteBytes hits 60s
      // while syncState is only 40s into its 45s started deadline.
      await jest.advanceTimersByTimeAsync(20_000);
      markOpStarted(syncOpId);
      await jest.advanceTimersByTimeAsync(40_000);
      fireReady();
      await expect(imported).resolves.toMatchObject({ reason: 'deadline-no-kill', facts: { started: false } });
      expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
      expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ target: 'offscreen', type: 'OFFSCREEN_CANCEL' })
      );

      finishSync();
      await expect(sync).resolves.toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects a downgraded queued op even if chrome.runtime.sendMessage throws synchronously on OFFSCREEN_CANCEL', async () => {
    jest.useFakeTimers();
    try {
      const { midenClientProxy, markOpStarted } = await loadProxy(true);
      let finishSync!: () => void;
      const syncWork = new Promise<void>(resolve => {
        finishSync = resolve;
      });
      fakeChrome.runtime.sendMessage.mockImplementation((env: { type?: string; method?: string; op_id: string }) => {
        if (env.type === 'OFFSCREEN_CANCEL') {
          throw new Error('Extension context invalidated');
        }
        if (env.method === 'syncState') {
          markOpStarted(env.op_id);
          return syncWork.then(() => ({ ok: true, op_id: env.op_id, resultB64: null, durationMs: 20_000 }));
        }
        return new Promise(() => {});
      });

      const sync = midenClientProxy.syncState();
      void sync.catch(() => {});
      await jest.advanceTimersByTimeAsync(0);
      fireReady();
      await jest.advanceTimersByTimeAsync(0);

      const read = midenClientProxy.isOutputNoteConsumed('mock-note').catch((e: unknown) => e);
      await jest.advanceTimersByTimeAsync(15_000);
      fireReady();
      await expect(read).resolves.toMatchObject({ reason: 'deadline-no-kill', facts: { started: false } });
      expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();

      finishSync();
      await expect(sync).resolves.toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('downgrades a queued isOutputNoteConsumed expiring behind a started importNoteBytes and honors 60s import deadline', async () => {
    jest.useFakeTimers();
    try {
      const { midenClientProxy, markOpStarted } = await loadProxy(true);
      let finishImport!: () => void;
      const importWork = new Promise<void>(resolve => {
        finishImport = resolve;
      });
      fakeChrome.runtime.sendMessage.mockImplementation(async (env: { method: string; op_id: string }) => {
        if (env.method === 'importNoteBytes') {
          markOpStarted(env.op_id);
          await importWork;
          return {
            ok: true,
            op_id: env.op_id,
            resultB64: Buffer.from('note-1').toString('base64'),
            durationMs: 20_000
          };
        }
        return new Promise(() => {});
      });

      const imported = midenClientProxy.importNoteBytes(new Uint8Array([1, 2]), {} as never);
      void imported.catch(() => {});
      await jest.advanceTimersByTimeAsync(0);
      fireReady();
      await jest.advanceTimersByTimeAsync(0);

      const delivery = midenClientProxy.isOutputNoteConsumed('mock-note').catch((e: unknown) => e);
      await jest.advanceTimersByTimeAsync(15_000);
      fireReady();
      await expect(delivery).resolves.toMatchObject({ reason: 'deadline-no-kill', facts: { started: false } });
      expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();

      finishImport();
      await expect(imported).resolves.toBe('note-1');
    } finally {
      jest.useRealTimers();
    }
  });

  it('downgrades a queued isOutputNoteConsumed expiring behind a started verifyUnverifiedSwapNotes', async () => {
    jest.useFakeTimers();
    try {
      const { midenClientProxy, markOpStarted } = await loadProxy(true);
      let finishVerify!: () => void;
      const verifyWork = new Promise<void>(resolve => {
        finishVerify = resolve;
      });
      fakeChrome.runtime.sendMessage.mockImplementation(async (env: { method: string; op_id: string }) => {
        if (env.method === 'verifyUnverifiedSwapNotes') {
          markOpStarted(env.op_id);
          await verifyWork;
          return {
            ok: true,
            op_id: env.op_id,
            resultB64: Buffer.from('{"result":null,"hasMore":false}').toString('base64'),
            durationMs: 20_000
          };
        }
        return new Promise(() => {});
      });

      const verify = midenClientProxy.verifyUnverifiedSwapNotes(['7'], {} as never, [], undefined, ['7']);
      void verify.catch(() => {});
      await jest.advanceTimersByTimeAsync(0);
      fireReady();
      await jest.advanceTimersByTimeAsync(0);

      const delivery = midenClientProxy.isOutputNoteConsumed('mock-note').catch((e: unknown) => e);
      await jest.advanceTimersByTimeAsync(15_000);
      fireReady();
      await expect(delivery).resolves.toMatchObject({ reason: 'deadline-no-kill', facts: { started: false } });
      expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();

      finishVerify();
      await expect(verify).resolves.toEqual({ result: null, hasMore: false });
    } finally {
      jest.useRealTimers();
    }
  });

  it('downgrades a queued same-method importNoteBytes or verifyUnverifiedSwapNotes behind a started sibling', async () => {
    for (const method of ['importNoteBytes', 'verifyUnverifiedSwapNotes'] as const) {
      jest.useFakeTimers();
      try {
        const { midenClientProxy, markOpStarted } = await loadProxy(true);
        let finishFirst!: () => void;
        const firstWork = new Promise<void>(resolve => {
          finishFirst = resolve;
        });
        let firstOpId = '';
        let calls = 0;
        fakeChrome.runtime.sendMessage.mockImplementation(
          async (env: { type?: string; method?: string; op_id: string }) => {
            if (env.method === method) {
              calls += 1;
              if (calls === 1) {
                firstOpId = env.op_id;
                await firstWork;
                return {
                  ok: true,
                  op_id: env.op_id,
                  resultB64: Buffer.from(
                    method === 'importNoteBytes' ? 'note-1' : '{"result":null,"hasMore":false}'
                  ).toString('base64'),
                  durationMs: 20_000
                };
              }
            }
            return new Promise(() => {});
          }
        );

        const call = () =>
          method === 'importNoteBytes'
            ? midenClientProxy.importNoteBytes(new Uint8Array([1]), {} as never)
            : midenClientProxy.verifyUnverifiedSwapNotes(['7'], {} as never, [], undefined, ['7']);

        const first = call();
        void first.catch(() => {});
        await jest.advanceTimersByTimeAsync(0);
        fireReady();
        await jest.advanceTimersByTimeAsync(0);

        const second = call().catch((e: unknown) => e);
        await jest.advanceTimersByTimeAsync(20_000);
        markOpStarted(firstOpId);
        await jest.advanceTimersByTimeAsync(40_000);
        fireReady();
        await expect(second).resolves.toMatchObject({ reason: 'deadline-no-kill', facts: { started: false } });
        expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();

        finishFirst();
        await expect(first).resolves.toBeDefined();
      } finally {
        jest.useRealTimers();
      }
    }
  });

  it.each([
    { scenario: 'without an observed started sync', started: false, timer: 'dispatch' },
    { scenario: 'after its start is observed', started: true, timer: 'started' }
  ])('recovers the offscreen document when a delivery check times out $scenario', async ({ started, timer }) => {
    jest.useFakeTimers();
    try {
      const { midenClientProxy, markOpStarted, __test } = await loadProxy(true);
      const { OperationAbortedError } = await import('./offscreen-codec');
      fakeChrome.runtime.sendMessage.mockImplementation((env: { op_id: string }) => {
        if (started) markOpStarted(env.op_id);
        return new Promise(() => {});
      });

      // The service worker may still be waiting for a previous sync response.
      const sync = started ? midenClientProxy.syncState().catch((error: unknown) => error) : undefined;
      const delivery = midenClientProxy.isOutputNoteConsumed('mock-note').catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(0);
      fireReady();
      await jest.advanceTimersByTimeAsync(0);
      expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'isOutputNoteConsumed', deadline_ms: 15_000 })
      );

      await jest.advanceTimersByTimeAsync(15_000);
      fireReady();

      const error = await delivery;
      expect(error).toBeInstanceOf(OperationAbortedError);
      expect(error).toMatchObject({
        reason: 'deadline',
        facts: { started, deadline: { owner: 'own', timer, killer: 'read' } }
      });
      expect(fakeChrome.offscreen.closeDocument).toHaveBeenCalledTimes(1);
      expect(fakeChrome.offscreen.createDocument).toHaveBeenCalledTimes(2);
      expect(__test.inFlightSize()).toBe(0);
      const syncError = (await sync) as InstanceType<typeof OperationAbortedError> | undefined;
      expect(syncError?.reason).toBe(started ? 'deadline' : undefined);
      expect(syncError?.facts?.deadline?.owner).toBe(started ? 'collateral' : undefined);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a single kill rejects EVERY in-flight op (closing the doc kills all realms)', async () => {
    const { midenClientProxy, __test } = await loadProxy(true);
    const { OperationAbortedError } = await import('./offscreen-codec');
    fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));

    // Op A trips soon; op B has a far deadline but shares the doc.
    const pA = midenClientProxy.call('getAccount', ['a'], { deadlineMs: 20 }).catch((e: Error) => e);
    const pB = midenClientProxy.call('getAccount', ['b'], { deadlineMs: 100_000 }).catch((e: Error) => e);
    await flush();
    fireReady(); // one ready gate serves both (doc created once)
    await flush();
    expect(__test.inFlightSize()).toBe(2);

    await wait(40); // A's deadline fires → kill → reject A AND B
    fireReady();
    await flush();

    const [errA, errB] = await Promise.all([pA, pB]);
    expect(errA).toBeInstanceOf(OperationAbortedError);
    expect(errB).toBeInstanceOf(OperationAbortedError);
    // B never owned the deadline that closed the document: its report must say so.
    expect((errA as any).facts.deadline.owner).toBe('own');
    expect((errB as any).facts).toEqual({
      started: false,
      deadline: { owner: 'collateral', timer: 'dispatch', killer: 'read' }
    });
    expect(__test.inFlightSize()).toBe(0);
  });

  it('reports the timer that fired even when a start signal lands while the document closes', async () => {
    const { midenClientProxy, __test, markOpStarted } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));
    let finishClose!: () => void;
    fakeChrome.offscreen.closeDocument.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          finishClose = resolve;
        })
    );

    const p = midenClientProxy.call('getAccount', ['acc'], { deadlineMs: 20 }).catch((e: Error) => e);
    await flush();
    fireReady();
    await flush();
    const [op_id] = __test.inFlightOpIds();
    await wait(40); // the dispatch deadline fires and the close is now pending
    markOpStarted(op_id!);
    finishClose();
    await flush();
    fireReady();
    await flush();

    const err = await p;
    expect((err as any).reason).toBe('deadline');
    // The start signal did arrive before the rejection; the deadline that fired was still the dispatch one.
    expect((err as any).facts).toEqual({
      started: true,
      deadline: { owner: 'own', timer: 'dispatch', killer: 'read' }
    });
  });

  it('§3.3 downgrade: a critical op in flight turns a read deadline into reject-without-kill', async () => {
    const { midenClientProxy, __test } = await loadProxy(true);
    const { OperationAbortedError } = await import('./offscreen-codec');
    // Simulate a critical op (a whole-op write) owning the doc via the REAL
    // counter the write path uses.
    const prover = await import('./offscreen-prover');
    prover.incrementCriticalOp();
    fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));

    const p = midenClientProxy.call('getAccount', ['acc'], { deadlineMs: 20 }).catch((e: Error) => e);
    await flush();
    fireReady();
    await flush();

    await wait(40); // read deadline fires but a critical op owns the doc
    await flush();

    const err = await p;
    expect(err).toBeInstanceOf(OperationAbortedError);
    expect((err as any).reason).toBe('deadline-no-kill');
    expect((err as any).facts).toEqual({
      started: false,
      deadline: { owner: 'own', timer: 'dispatch', killer: 'read' }
    });
    // The doc (and the write) survived — no teardown.
    expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
    expect(__test.inFlightSize()).toBe(0);
    prover.decrementCriticalOp();
  });

  it('no deadline (null) → no timer, op settles purely on the response', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));

    const p = midenClientProxy.call('syncState', [], { deadlineMs: null });
    await flush();
    fireReady();
    const result = await p;
    expect(result).toBeNull();
    expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
  });

  it('recovers after a kill: a fresh call succeeds through the reopened doc (same-store recovery)', async () => {
    const { midenClientProxy, __test } = await loadProxy(true);
    const { OperationAbortedError } = await import('./offscreen-codec');

    // First op hangs (wedge) so its deadline kills the doc; after reopen we flip
    // sendMessage to a healthy response and prove the next call goes through.
    let wedge = true;
    fakeChrome.runtime.sendMessage.mockImplementation((env: any) => {
      if (wedge) return new Promise(() => {});
      return Promise.resolve({
        ok: true,
        op_id: env.op_id,
        resultB64: Buffer.from([5, 5, 5]).toString('base64'),
        durationMs: 2
      });
    });

    const pKilled = midenClientProxy.call('getAccount', ['a'], { deadlineMs: 20 }).catch((e: Error) => e);
    await flush();
    fireReady(); // initial open
    await flush();
    await wait(40); // trip deadline → closeDocument + reopen
    fireReady(); // reopen ready gate
    await flush();
    expect(await pKilled).toBeInstanceOf(OperationAbortedError);
    expect(fakeChrome.offscreen.closeDocument).toHaveBeenCalledTimes(1);

    // Doc is back up (docExists true after reopen) → a fresh getAccount resolves.
    wedge = false;
    const account = await midenClientProxy.getAccount('b');
    expect(account).toEqual({ __account: [5, 5, 5] });
    expect(G.__px.accountDeserialize).toHaveBeenCalledTimes(1);
    expect(__test.inFlightSize()).toBe(0);
  });
});

describe('MidenClientProxy — stalled browser storage (#2148)', () => {
  it('a read deadline while storage is stalled fails the read without closing or reopening the document', async () => {
    const { midenClientProxy, __test } = await loadProxy(true);
    const { StorageStalledError } = await import('lib/miden/storage-health');
    fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));

    const p = midenClientProxy.call('getAccount', ['acc'], { deadlineMs: 20 }).catch((e: Error) => e);
    await flush();
    fireReady();
    await flush();
    G.__px.storageStalled = true;
    await wait(40);
    await flush();

    expect(await p).toBeInstanceOf(StorageStalledError);
    expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
    expect(fakeChrome.offscreen.createDocument).toHaveBeenCalledTimes(1);
    expect(__test.inFlightSize()).toBe(0);
  });

  it('refuses to dispatch while storage is stalled, before any document or message exists', async () => {
    const { midenClientProxy, __test } = await loadProxy(true);
    const { StorageStalledError } = await import('lib/miden/storage-health');
    G.__px.storageStalled = true;

    const err = await midenClientProxy.call('getAccount', ['acc'], { deadlineMs: 20 }).catch((e: Error) => e);

    expect(err).toBeInstanceOf(StorageStalledError);
    expect(fakeChrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
    expect(__test.inFlightSize()).toBe(0);
  });
});

describe('MidenClientProxy — a write that starts while the deadline probe runs (#2148)', () => {
  it('fails the read without killing the realm that now runs the write', async () => {
    const { midenClientProxy, __test } = await loadProxy(true);
    const { OperationAbortedError } = await import('./offscreen-codec');
    const prover = await import('./offscreen-prover');
    fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));
    let finishProbe!: () => void;
    G.__px.probeGate = new Promise<void>(resolve => {
      finishProbe = resolve;
    });

    const p = midenClientProxy.call('getAccount', ['acc'], { deadlineMs: 20 }).catch((e: Error) => e);
    await flush();
    fireReady();
    await flush();
    await wait(40); // the deadline fires and parks on the probe
    prover.incrementCriticalOp(); // a write takes the document during the probe
    finishProbe();
    await flush();

    const err = await p;
    expect(err).toBeInstanceOf(OperationAbortedError);
    expect((err as any).reason).toBe('deadline-no-kill');
    expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
    expect(__test.inFlightSize()).toBe(0);
    prover.decrementCriticalOp();
  });
});

describe('MidenClientProxy — settlement paths', () => {
  it('an undefined response (doc reaped/closed) → OperationAbortedError(doc-closed)', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { OperationAbortedError } = await import('./offscreen-codec');
    fakeChrome.runtime.sendMessage.mockResolvedValue(undefined);

    const p = midenClientProxy.call('getAccount', ['a'], { deadlineMs: null }).catch((e: Error) => e);
    await flush();
    fireReady();
    const err = await p;
    expect(err).toBeInstanceOf(OperationAbortedError);
    expect((err as any).reason).toBe('doc-closed');
    expect((err as any).facts).toEqual({ started: false });
    // No deadline armed → no kill.
    expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
  });

  // FUNDS-1: a transport rejection is the SAME physical event as the `undefined`
  // response above — the offscreen document went away — so it must settle with the
  // same error TYPE. It used to surface as a bare Error, which classified as an
  // ordinary failure everywhere downstream: `tryCompleteKilledConsume` skipped its
  // node check, and the persisted `rawError` carried no recognizable kill reason.
  it.each([
    ['The message port closed before a response was received.', 'response_channel_closed'],
    [
      'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received.',
      'response_channel_closed'
    ],
    ['Extension context invalidated.', 'context_invalidated'],
    ['Could not establish connection. Receiving end does not exist.', 'no_receiver'],
    ['Unrecognized failure: Extension context invalidated.', 'unknown'],
    [null, 'unknown']
  ])(
    'classifies sendMessage transport rejection %s while keeping the cause',
    async (browserMessage, transportReason) => {
      const { midenClientProxy } = await loadProxy(true);
      const { OperationAbortedError } = await import('./offscreen-codec');
      const transportError =
        browserMessage === null
          ? Object.defineProperty(new Error(), 'message', {
              get() {
                throw new Error('Unreadable transport message');
              }
            })
          : new Error(`${browserMessage} account 0x1234567890abcdef amount 987654321`);
      fakeChrome.runtime.sendMessage.mockRejectedValue(transportError);

      const p = midenClientProxy.call('getAccount', ['a'], { deadlineMs: null }).catch((e: Error) => e);
      await flush();
      fireReady();
      const err = await p;
      expect(err).toBeInstanceOf(OperationAbortedError);
      expect((err as { reason?: string }).reason).toBe('transport');
      expect((err as { facts?: unknown }).facts).toEqual({ started: false, transportReason });
      // The original transport message is preserved, not swallowed.
      expect((err as Error).cause).toBe(transportError);
      expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
    }
  );

  it.each([
    {
      title:
        'settles a synchronous sendMessage throw with no deadline as a transport abort and drops the in-flight entry',
      deadlineMs: null
    },
    {
      title: 'a synchronous sendMessage throw with a deadline does not leave the entry to fire that deadline',
      deadlineMs: 20
    }
  ])('$title', async ({ deadlineMs }) => {
    jest.useFakeTimers();
    try {
      const { midenClientProxy, __test } = await loadProxy(true);
      const { OperationAbortedError } = await import('./offscreen-codec');
      const transportError = new Error('Extension context invalidated.');
      let inFlightAtDispatch: number | undefined;
      fakeChrome.runtime.sendMessage.mockImplementation(() => {
        inFlightAtDispatch = __test.inFlightSize();
        throw transportError;
      });
      const timersBeforeCall = jest.getTimerCount();

      const result = midenClientProxy.call('getAccount', ['a'], { deadlineMs }).catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(0);
      fireReady();
      const error = await result;
      expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
      expect(inFlightAtDispatch).toBe(1);
      expect(error).toBeInstanceOf(OperationAbortedError);
      expect(error).toMatchObject({
        reason: 'transport',
        facts: { started: false, transportReason: 'context_invalidated' }
      });
      expect((error as Error).cause).toBe(transportError);
      expect(__test.inFlightSize()).toBe(0);

      expect(jest.getTimerCount()).toBe(timersBeforeCall);
      await jest.advanceTimersByTimeAsync(40);
      expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
      expect(__test.inFlightSize()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});

// ─── Slice 5a: consumeNoteId (the WRITE pipeline) ───────────────────────────

const consumeTx = () => ({
  id: 'tx-1',
  type: 'consume' as const,
  accountId: 'mtst1qacc',
  noteId: '0xn1',
  noteIds: ['0xn1', '0xn2'],
  amount: 5n, // a BigInt — proves the minimal DTO (never JSON.stringify(tx)) is shipped
  delegateTransaction: false,
  status: 0,
  initiatedAt: 0,
  displayIcon: 'RECEIVE'
});

describe('MidenClientProxy — slice-5a consumeNoteId flag routing', () => {
  it('flag OFF → consumeNoteId runs inline under withWasmClientLock, signed by the per-write signer for its hold', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const signCallback = jest.fn(async () => new Uint8Array([1]));
    const tx = consumeTx();
    const result = await midenClientProxy.consumeNoteId(tx as any, signCallback);

    // The caller lock wraps the op (exactly as the old switch-under-lock did).
    expect(G.__px.withWasmClientLock).toHaveBeenCalledTimes(1);
    expect(G.__px.getMidenClient).toHaveBeenCalledTimes(1);
    // The write hands the lock nothing but the op, and asks for the singleton with no
    // options: its signer is registered for its own hold, never built into a client (#878).
    expect(G.__px.withWasmClientLock.mock.calls[0]).toHaveLength(1);
    expect(G.__px.getMidenClient.mock.calls[0]).toHaveLength(0);
    expect(G.__px.withHoldSigner).toHaveBeenCalledTimes(1);
    expect(G.__px.withHoldSigner).toHaveBeenCalledWith(G.__px.inlineHold, signCallback, expect.any(Function));
    // The inline client's consumeNoteId ran on the full tx object.
    expect(G.__px.inlineConsumeNoteId).toHaveBeenCalledWith(tx, undefined);
    expect(result).toEqual({ __inlineTxResult: true });
    // Offscreen never touched.
    expect(fakeChrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON but no chrome.offscreen API → consumeNoteId falls back inline', async () => {
    installChromeMock({ withOffscreen: false });
    const { midenClientProxy } = await loadProxy(true);
    const result = await midenClientProxy.consumeNoteId(
      consumeTx() as any,
      jest.fn(async () => new Uint8Array())
    );
    expect(G.__px.inlineConsumeNoteId).toHaveBeenCalled();
    expect(result).toEqual({ __inlineTxResult: true });
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON → dispatches a whole-op OFFSCREEN_CALL (minimal DTO, write deadline, criticalOp bracketed) + rehydrates', async () => {
    const { midenClientProxy, __test } = await loadProxy(true);
    const prover = await import('./offscreen-prover');
    let criticalDuring: boolean | undefined;
    let signCbSizeDuring: number | undefined;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      criticalDuring = prover.isCriticalOpInFlight();
      signCbSizeDuring = __test.opSignCallbacksSize();
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1, 2, 3]).toString('base64'), durationMs: 4 };
    });

    const p = midenClientProxy.consumeNoteId(
      consumeTx() as any,
      jest.fn(async () => new Uint8Array())
    );
    await flush();
    fireReady();
    const result = await p;

    // Never used the inline SW client — and NEVER held the SW WASM lock (flag-on
    // serializes in the offscreen doc, keeping the SW free + sign handler unblocked).
    expect(G.__px.getMidenClient).not.toHaveBeenCalled();
    expect(G.__px.withWasmClientLock).not.toHaveBeenCalled();
    // Exactly one OFFSCREEN_CALL, method consumeNoteId, write deadline, MINIMAL DTO.
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('consumeNoteId');
    expect(env.deadline_ms).toBe(__test.writeDeadlineMs());
    expect(env.deadline_ms).toBe(180_000);
    // The DTO carries only the 4 fields the op reads — NOT the BigInt-bearing tx.
    const sentDto = JSON.parse(env.argsB64[0].slice(2));
    expect(sentDto).toEqual({
      accountId: 'mtst1qacc',
      noteId: '0xn1',
      noteIds: ['0xn1', '0xn2'],
      delegateTransaction: false
    });
    // criticalOp + sign callback were bracketed AROUND the op, cleaned up after.
    expect(criticalDuring).toBe(true);
    expect(signCbSizeDuring).toBe(1);
    expect(prover.isCriticalOpInFlight()).toBe(false);
    expect(__test.opSignCallbacksSize()).toBe(0);
    // SW re-hydrated the serialized TransactionResult (WASM ensured first).
    expect(G.__px.getWasmOrThrow).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ __txResult: [1, 2, 3] });
    expect(__test.inFlightSize()).toBe(0);
  });

  it('flag ON → a null offscreen result throws (a consume must always yield a TransactionResult)', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));
    const p = midenClientProxy
      .consumeNoteId(
        consumeTx() as any,
        jest.fn(async () => new Uint8Array())
      )
      .catch((e: Error) => e);
    await flush();
    fireReady();
    const err = await p;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('no TransactionResult bytes');
    // No re-hydrate attempted for a null result.
    expect(G.__px.txResultDeserialize).not.toHaveBeenCalled();
  });
});

describe('MidenClientProxy — slice-5a reverse-IPC sign', () => {
  it('handleOffscreenSignRequest signs via the op-registered callback (not the fallback) and returns bytes', async () => {
    const { midenClientProxy, handleOffscreenSignRequest, __test } = await loadProxy(true);
    const { bytesToB64 } = await import('./offscreen-codec');
    const opSign = jest.fn(async () => new Uint8Array([0xaa, 0xbb]));
    const fallback = jest.fn(async () => new Uint8Array([0xff]));

    // The offscreen op requests a signature mid-execute; capture the op_id and
    // drive the reverse-IPC handler with it.
    let signResult: any;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      signResult = await handleOffscreenSignRequest(
        {
          target: 'sw',
          type: 'OFFSCREEN_SIGN_REQUEST',
          op_id: env.op_id,
          sign_id: 's-1',
          publicKeyB64: bytesToB64(new Uint8Array([0x01, 0x02])),
          signingInputsB64: bytesToB64(new Uint8Array([0x03, 0x04]))
        } as any,
        fallback
      );
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([9]).toString('base64'), durationMs: 1 };
    });

    const p = midenClientProxy.consumeNoteId(consumeTx() as any, opSign);
    await flush();
    fireReady();
    await p;

    // The op's OWN callback signed (with hex-converted args), never the fallback.
    expect(opSign).toHaveBeenCalledWith('0102', '0304');
    expect(fallback).not.toHaveBeenCalled();
    expect(signResult.ok).toBe(true);
    expect(Array.from(Buffer.from(signResult.signatureB64, 'base64'))).toEqual([0xaa, 0xbb]);
    expect(__test.opSignCallbacksSize()).toBe(0); // cleaned up
  });

  it('a sign round-trip on a null-deadline op un-pauses without re-arming a timer', async () => {
    const { handleOffscreenSignRequest, __test } = await loadProxy(true);
    const { bytesToB64 } = await import('./offscreen-codec');
    let settleOp!: (v: any) => void;
    fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(resolve => (settleOp = resolve)));

    // A critical op with NO deadline (deadlineMs: null).
    const { op_id, promise } = __test.dispatchCritical('consumeNoteId', [{}], null);
    void promise.catch(() => {});
    await flush();
    fireReady();
    await flush();
    expect(__test.hasOpTimer(op_id)).toBe(false); // null deadline → never a timer

    await handleOffscreenSignRequest(
      {
        target: 'sw',
        type: 'OFFSCREEN_SIGN_REQUEST',
        op_id,
        sign_id: 's',
        publicKeyB64: bytesToB64(new Uint8Array([1])),
        signingInputsB64: bytesToB64(new Uint8Array([2]))
      } as any,
      jest.fn(async () => new Uint8Array([9]))
    );
    // Paused then un-paused; still no timer (nothing to re-arm for a null deadline).
    expect(__test.isOpPaused(op_id)).toBe(false);
    expect(__test.hasOpTimer(op_id)).toBe(false);

    settleOp({ ok: true, op_id, resultB64: null, durationMs: 1 });
    await promise;
    expect(__test.inFlightSize()).toBe(0);
  });

  it("refuses at the op's own effect-checked signer when its row's check fails, never reaching the base signer", async () => {
    // The chain fee is decided before the write runs, so it is known here.
    jest.doMock('lib/miden-chain/native-asset', () => ({
      ...jest.requireActual('lib/miden-chain/native-asset'),
      getVerificationBaseFee: jest.fn(async () => 0),
      refreshVerificationBaseFee: jest.fn(async () => 0)
    }));
    const { midenClientProxy, handleOffscreenSignRequest } = await loadProxy(true);
    const { bytesToB64 } = await import('./offscreen-codec');
    const { withEffectCheckedSigner } = await import('lib/miden/transaction/effect-checked-signer');
    const { ProposalEffectRefusedError } = await import('lib/miden/transaction/constants');
    jest.dontMock('lib/miden-chain/native-asset');
    // The offscreen execute asks for a signature over something that is not the row's summary.
    G.__px.signingInputsDeserialize.mockReturnValue({ variantType: 1, free: jest.fn() });
    const base = jest.fn(async () => new Uint8Array([0xaa]));
    const fallback = jest.fn(async () => new Uint8Array([0xff]));
    let signResp: any;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      signResp = await handleOffscreenSignRequest(
        {
          target: 'sw',
          type: 'OFFSCREEN_SIGN_REQUEST',
          op_id: env.op_id,
          sign_id: 's',
          publicKeyB64: bytesToB64(new Uint8Array([1])),
          signingInputsB64: bytesToB64(new Uint8Array([2]))
        } as any,
        fallback
      );
      return { ok: false, op_id: env.op_id, error: 'sign failed in offscreen execute' };
    });
    const execute = {
      id: 'execute',
      type: 'execute',
      accountId: 'mtst1qacc',
      status: 1,
      initiatedAt: 0,
      displayIcon: 'DEFAULT',
      approvedOutflow: []
    };
    const written = withEffectCheckedSigner(execute as any, base, signer =>
      midenClientProxy.newTransaction('mtst1qacc', new Uint8Array([4, 4]), false, signer)
    ).catch((e: unknown) => e);
    // The signer looks the chain fee up before the write dispatches, so wait for the document it opens.
    for (let i = 0; i < 100 && fakeChrome.offscreen.createDocument.mock.calls.length === 0; i++) await flush();
    await flush();
    fireReady();
    const refused = await written;

    expect(signResp).toMatchObject({
      ok: false,
      reason: 'internal',
      error: expect.stringContaining('Refused to sign this execute transaction')
    });
    expect(base).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    expect(refused).toBeInstanceOf(ProposalEffectRefusedError);
  });

  it('refuses a sign for an op it is not running, and never calls the default signer', async () => {
    const { handleOffscreenSignRequest } = await loadProxy(true);
    const defaultSigner = jest.fn(async () => new Uint8Array([0x7]));

    const resp = await handleOffscreenSignRequest(signRequestFor('unregistered'), defaultSigner);

    expect(resp).toEqual({
      ok: false,
      sign_id: 'sign-unregistered',
      error: 'offscreen sign: op unregistered is not awaiting a signature',
      reason: 'rejected'
    });
    expect(defaultSigner).not.toHaveBeenCalled();
  });

  it('refuses a sign during a read that never signs', async () => {
    const { midenClientProxy, handleOffscreenSignRequest } = await loadProxy(true);
    const defaultSigner = jest.fn(async () => new Uint8Array([0x7]));
    const signResponses: unknown[] = [];
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => {
      signResponses.push(await handleOffscreenSignRequest(signRequestFor(env.op_id), defaultSigner));
      return { ok: true, op_id: env.op_id, resultB64: null, durationMs: 1 };
    });

    const p = midenClientProxy.getAccount('acc-1');
    await flush();
    fireReady();
    await p;

    expect(signResponses).toEqual([expect.objectContaining({ ok: false, reason: 'rejected' })]);
    expect(defaultSigner).not.toHaveBeenCalled();
  });

  it.each([
    ['a current hold', { mock: 'inline-hold' }],
    ['no hold', null]
  ])(
    'handleOffscreenSignRequest retires a WebAssembly.RuntimeError through the unheld retire when there is %s, and rethrows it',
    async (_holdCase, hold) => {
      const { handleOffscreenSignRequest, __test } = await loadProxy(true);
      const { bytesToB64 } = await import('./offscreen-codec');
      const trap = new WebAssembly.RuntimeError('unreachable');
      G.__px.inlineHold = hold;
      // Only an op this worker runs may sign, so the trap comes from a running read's default signer.
      const release = __test.allowDefaultSigner('op-trap');
      const response = handleOffscreenSignRequest(
        {
          target: 'sw',
          type: 'OFFSCREEN_SIGN_REQUEST',
          op_id: 'op-trap',
          sign_id: 's',
          publicKeyB64: bytesToB64(new Uint8Array([1])),
          signingInputsB64: bytesToB64(new Uint8Array([2]))
        } as any,
        jest.fn(async () => {
          throw trap;
        })
      );
      await expect(response).rejects.toBe(trap);
      release();
      expect(G.__px.retireWasmClientForUnheldTrap).toHaveBeenCalledTimes(1);
      expect(G.__px.retireWasmClientForUnheldTrap).toHaveBeenCalledWith(trap);
      expect(G.__px.retireWasmClientForCaughtTrap).not.toHaveBeenCalled();
    }
  );

  it('locked vault mid-sign → DEFER: op-keyed error tag (isLockedError) — issue #313', async () => {
    const { midenClientProxy, handleOffscreenSignRequest } = await loadProxy(true);
    const { bytesToB64 } = await import('./offscreen-codec');
    // The op's signer throws a locked error (as the SW vault does when locked).
    const opSign = jest.fn(async () => {
      throw Object.assign(new Error('Wallet is locked: vault unavailable'), { reason: 'locked' });
    });

    let signResp: any;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      signResp = await handleOffscreenSignRequest(
        {
          target: 'sw',
          type: 'OFFSCREEN_SIGN_REQUEST',
          op_id: env.op_id,
          sign_id: 's',
          publicKeyB64: bytesToB64(new Uint8Array([1])),
          signingInputsB64: bytesToB64(new Uint8Array([2]))
        } as any,
        jest.fn()
      );
      // The offscreen execute now FAILS because the sign threw.
      return { ok: false, op_id: env.op_id, error: 'sign failed in offscreen execute' };
    });

    const errP = midenClientProxy.consumeNoteId(consumeTx() as any, opSign).catch((e: Error) => e);
    await flush();
    fireReady();
    const err = await errP;

    // The sign handler classified the vault error as 'locked' and reported it.
    expect(signResp.ok).toBe(false);
    expect(signResp.reason).toBe('locked');
    // The consume error is tagged reason:'locked' (OP-KEYED, no global slot) so
    // isLockedError(err) → defer. This is the SOLE carrier of the locked signal
    // for a flag-on offscreen write (issue #260 flip-prep #1).
    expect((err as any).reason).toBe('locked');
  });
});

// Issue #260 flip-prep #3: the whole-op WRITE's REAL deadline is armed at EXECUTION
// START (when the op wins the offscreen WASM mutex and posts OFFSCREEN_OP_STARTED
// → markOpStarted), NOT at dispatch. So queue-wait behind other ops on the single
// offscreen mutex is off-budget: a write that sits in the queue for longer than
// its WRITE_DEADLINE is NOT falsely killed before it executes. At dispatch a
// GENEROUS `CRITICAL_DISPATCH_BACKSTOP_MS` backstop is armed instead (defense-in-
// depth): if the start signal is dropped, the write is eventually reclaimed rather
// than hanging timer-less until SW eviction. `markOpStarted` REPLACES the backstop
// with the real deadline.
describe('MidenClientProxy — slice-flip-prep #3 arm-on-start write deadline', () => {
  it('leaves a Guardian leaf time to submit after its last stale-proof pass (#2060)', async () => {
    const { __test } = await loadProxy(true);
    const { CHAIN_TIP_READ_TIMEOUT_MS, OFFSCREEN_PROOF_BUDGET_MS } = await import('lib/miden/guardian/proof-freshness');
    expect(__test.writeDeadlineMs() - OFFSCREEN_PROOF_BUDGET_MS).toBeGreaterThanOrEqual(
      2 * CHAIN_TIP_READ_TIMEOUT_MS + 14_000
    );
  });

  it('a queued critical write (no OFFSCREEN_OP_STARTED yet) is NOT killed while it waits below the backstop', async () => {
    // Case (c): a write legitimately queued behind slow ops for less than the
    // backstop must NOT be false-killed — the exact bug arm-on-start fixed.
    jest.useFakeTimers();
    try {
      const { __test } = await loadProxy(true);
      // The offscreen op never responds — it is stuck behind the head-of-queue op,
      // and never posts OFFSCREEN_OP_STARTED (it has not begun executing).
      fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));

      const { op_id, promise } = __test.dispatchCritical('consumeNoteId', [{}], __test.writeDeadlineMs());
      void promise.catch(() => {});
      await jest.advanceTimersByTimeAsync(0);
      fireReady(); // open resolves → OFFSCREEN_CALL sent, but the op has NOT started
      await jest.advanceTimersByTimeAsync(0);
      // A timer IS armed at dispatch — but it is the GENEROUS backstop, not the real
      // WRITE_DEADLINE (which is off-budget until execution start, flip-prep #3).
      expect(__test.hasOpTimer(op_id)).toBe(true);

      // Advance FAR past the real write deadline but still below the backstop —
      // stated against the backstop itself rather than as a fixed offset from the
      // deadline, so raising the deadline can't silently push this onto (or past)
      // the backstop and make the test assert the opposite of its name.
      expect(__test.writeDeadlineMs()).toBeLessThan(__test.criticalDispatchBackstopMs());
      await jest.advanceTimersByTimeAsync(__test.criticalDispatchBackstopMs() - 1_000);
      // It was NOT killed: no closeDocument, still in flight — the backstop cannot
      // false-kill a merely-queued write (no false-kill regression).
      expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
      expect(__test.inFlightSize()).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a critical write that NEVER receives OFFSCREEN_OP_STARTED is killed by the dispatch backstop (bounded, not hung forever)', async () => {
    // Case (a): the defense-in-depth guarantee. If the start signal is dropped while
    // the SW stays alive, the backstop reclaims the op instead of letting it hang.
    jest.useFakeTimers();
    try {
      const { __test } = await loadProxy(true);
      const { OperationAbortedError } = await import('./offscreen-codec');
      // The op never responds AND never posts OFFSCREEN_OP_STARTED (dropped signal).
      fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));

      const { op_id, promise } = __test.dispatchCritical('consumeNoteId', [{}], __test.writeDeadlineMs());
      const p = promise.catch((e: Error) => e);
      await jest.advanceTimersByTimeAsync(0);
      fireReady();
      await jest.advanceTimersByTimeAsync(0);
      // A backstop timer IS armed at dispatch — pre-fix this armed NOTHING for a
      // critical write, so a dropped start signal hung the op forever.
      expect(__test.hasOpTimer(op_id)).toBe(true);

      // Past the real write deadline but below the backstop, with NO start signal:
      // still alive — the real deadline is never armed without markOpStarted.
      await jest.advanceTimersByTimeAsync(__test.writeDeadlineMs() + 30_000);
      expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
      expect(__test.inFlightSize()).toBe(1);

      // Crossing the backstop reclaims the dropped-start op — a BOUNDED kill.
      await jest.advanceTimersByTimeAsync(__test.criticalDispatchBackstopMs());
      fireReady(); // reopen ready gate after the kill
      await jest.advanceTimersByTimeAsync(0);

      const err = await p;
      expect(err).toBeInstanceOf(OperationAbortedError);
      expect((err as any).reason).toBe('deadline');
      expect((err as any).facts).toEqual({
        started: false,
        deadline: { owner: 'own', timer: 'backstop', killer: 'write' }
      });
      expect(fakeChrome.offscreen.closeDocument).toHaveBeenCalledTimes(1);
      expect(__test.inFlightSize()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('markOpStarted before the backstop REPLACES it with the real WRITE_DEADLINE (kill a full write deadline from start, not the backstop)', async () => {
    // Case (b): the normal path. The op starts before the backstop fires; the real
    // deadline governs, so the effective kill time is a full write deadline from start — NOT the backstop.
    jest.useFakeTimers();
    try {
      const { __test, markOpStarted } = await loadProxy(true);
      const { OperationAbortedError } = await import('./offscreen-codec');
      fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));

      // Dispatch with the REAL WRITE_DEADLINE so the kill time is measured against
      // production values (not a scaled-down stand-in).
      const { op_id, promise } = __test.dispatchCritical('consumeNoteId', [{}], __test.writeDeadlineMs());
      const p = promise.catch((e: Error) => e);
      await jest.advanceTimersByTimeAsync(0);
      fireReady();
      await jest.advanceTimersByTimeAsync(0);
      expect(__test.hasOpTimer(op_id)).toBe(true); // backstop armed at dispatch

      // The op wins the mutex and begins executing BEFORE the backstop would fire →
      // markOpStarted clears the backstop and arms the real deadline afresh.
      markOpStarted(op_id);
      expect(__test.hasOpTimer(op_id)).toBe(true);

      // Just under the real write deadline from start: NOT killed yet ...
      await jest.advanceTimersByTimeAsync(__test.writeDeadlineMs() - 1_000);
      expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
      expect(__test.inFlightSize()).toBe(1);

      // ... crossing the real write deadline kills it — the effective budget is one write deadline
      // from start, NOT the backstop (which markOpStarted replaced).
      await jest.advanceTimersByTimeAsync(2_000);
      fireReady(); // reopen ready gate after the kill
      await jest.advanceTimersByTimeAsync(0);

      const err = await p;
      expect(err).toBeInstanceOf(OperationAbortedError);
      expect((err as any).reason).toBe('deadline');
      expect(fakeChrome.offscreen.closeDocument).toHaveBeenCalledTimes(1);
      // The kill happened at the real write deadline — WELL below the backstop.
      expect(__test.writeDeadlineMs()).toBeLessThan(__test.criticalDispatchBackstopMs());
      expect(__test.inFlightSize()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('markOpStarted arms the (short) deadline at execution start → a subsequent wedge IS killed', async () => {
    const { __test, markOpStarted } = await loadProxy(true);
    const { OperationAbortedError } = await import('./offscreen-codec');
    fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));

    const { op_id, promise } = __test.dispatchCritical('consumeNoteId', [{}], 20);
    const p = promise.catch((e: Error) => e);
    await flush();
    fireReady();
    await flush();
    // The generous backstop is armed at dispatch (defense-in-depth vs a dropped start
    // signal); the SHORT real deadline is NOT — it is off-budget until execution start.
    expect(__test.hasOpTimer(op_id)).toBe(true);

    // The op wins the WASM mutex and begins executing → OFFSCREEN_OP_STARTED. This
    // REPLACES the backstop with the op's real (here short 20ms) deadline.
    markOpStarted(op_id);
    expect(__test.hasOpTimer(op_id)).toBe(true); // now the real deadline

    await wait(40); // it then wedges in-realm → its own deadline fires
    fireReady(); // reopen ready gate
    await flush();

    const err = await p;
    expect(err).toBeInstanceOf(OperationAbortedError);
    expect((err as any).reason).toBe('deadline');
    expect((err as any).facts).toEqual({
      started: true,
      deadline: { owner: 'own', timer: 'started', killer: 'write' }
    });
    const { snapshotCrashDiagnostics } = await import('lib/telemetry/crash-diagnostics');
    expect(snapshotCrashDiagnostics(err)).toMatchObject({
      offscreenDeadlineMethod: 'consumeNoteId',
      offscreenDeadlineStage: 'not_observed'
    });
    expect(fakeChrome.offscreen.closeDocument).toHaveBeenCalledTimes(1);
    expect(__test.inFlightSize()).toBe(0);
  });

  it('markOpStarted on an already-settled/unknown op is a no-op', async () => {
    const { markOpStarted } = await loadProxy(true);
    // Must not throw for an op id that is not in flight.
    expect(() => markOpStarted('never-dispatched')).not.toThrow();
  });
});

describe('MidenClientProxy — slice-5a §5 write kill window', () => {
  it("the write's OWN deadline fires (unresolved op = wedged execute/prove/submit/apply) → closeDocument + reject + reopen", async () => {
    const { __test, markOpStarted } = await loadProxy(true);
    const { OperationAbortedError } = await import('./offscreen-codec');
    // The offscreen op never responds → only the write's own deadline can end it.
    fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));

    const { op_id, promise } = __test.dispatchCritical('consumeNoteId', [{}], 20);
    const p = promise.catch((e: Error) => e);
    await flush();
    fireReady(); // open resolves → message sent
    await flush();
    expect(__test.inFlightSize()).toBe(1);
    expect(op_id).toBeTruthy();
    markOpStarted(op_id); // op wins the mutex + begins executing → deadline armed

    await wait(40); // trip the write's own deadline
    fireReady(); // reopen ready gate
    await flush();

    const err = await p;
    // A CRITICAL op's own deadline KILLS (the wedge case), unlike a coincident read.
    expect(err).toBeInstanceOf(OperationAbortedError);
    expect((err as any).reason).toBe('deadline');
    expect(fakeChrome.offscreen.closeDocument).toHaveBeenCalledTimes(1);
    expect(fakeChrome.offscreen.createDocument.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(__test.inFlightSize()).toBe(0);
  });

  it('deadline PAUSED during a sign round-trip: a slow sign never triggers a kill; re-armed on the response', async () => {
    const { handleOffscreenSignRequest, __test, markOpStarted } = await loadProxy(true);
    const { bytesToB64 } = await import('./offscreen-codec');
    // The op stays open until we settle it (so the test controls its lifetime and
    // leaves no dangling re-armed timer for a later test).
    let settleOp!: (v: any) => void;
    fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(resolve => (settleOp = resolve)));

    // Dispatch a critical op with a SHORT deadline.
    const { op_id, promise } = __test.dispatchCritical('consumeNoteId', [{}], 30);
    void promise.catch(() => {});
    await flush();
    fireReady();
    await flush();
    markOpStarted(op_id); // op wins the mutex + begins executing → deadline armed
    expect(__test.inFlightSize()).toBe(1);
    expect(__test.hasOpTimer(op_id)).toBe(true);
    expect(__test.isOpPaused(op_id)).toBe(false);

    // Start a sign round-trip whose signer NEVER resolves (a hung Face-ID / unlock).
    let releaseSign!: (v: Uint8Array) => void;
    const slowSigner = jest.fn(() => new Promise<Uint8Array>(resolve => (releaseSign = resolve)));
    const signPromise = handleOffscreenSignRequest(
      {
        target: 'sw',
        type: 'OFFSCREEN_SIGN_REQUEST',
        op_id,
        sign_id: 's',
        publicKeyB64: bytesToB64(new Uint8Array([1])),
        signingInputsB64: bytesToB64(new Uint8Array([2]))
      } as any,
      slowSigner as any
    );
    await flush();
    // The deadline is PAUSED: its timer was cleared for the round-trip.
    expect(__test.isOpPaused(op_id)).toBe(true);
    expect(__test.hasOpTimer(op_id)).toBe(false);

    // Wait far PAST the 30ms deadline while the sign is outstanding — NO kill.
    await wait(80);
    expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
    expect(__test.inFlightSize()).toBe(1);
    expect(__test.isOpPaused(op_id)).toBe(true);

    // Release the sign → deadline re-armed (fresh), op still alive.
    releaseSign(new Uint8Array([0x1]));
    await signPromise;
    await flush();
    expect(__test.isOpPaused(op_id)).toBe(false);
    expect(__test.hasOpTimer(op_id)).toBe(true);
    expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();

    // Settle the op cleanly so its re-armed deadline timer is cleared and doesn't
    // leak into a later test (which would fire onDeadline against this module).
    settleOp({ ok: true, op_id, resultB64: null, durationMs: 1 });
    await promise;
    expect(__test.inFlightSize()).toBe(0);
  });

  it('a deadline re-armed after a sign round-trip reports the resumed timer', async () => {
    const { handleOffscreenSignRequest, __test, markOpStarted } = await loadProxy(true);
    const { bytesToB64 } = await import('./offscreen-codec');
    fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));

    const { op_id, promise } = __test.dispatchCritical('consumeNoteId', [{}], 20);
    const p = promise.catch((e: Error) => e);
    await flush();
    fireReady();
    await flush();
    markOpStarted(op_id);
    await handleOffscreenSignRequest(
      {
        target: 'sw',
        type: 'OFFSCREEN_SIGN_REQUEST',
        op_id,
        sign_id: 's',
        publicKeyB64: bytesToB64(new Uint8Array([1])),
        signingInputsB64: bytesToB64(new Uint8Array([2]))
      } as any,
      (async () => new Uint8Array([1])) as any
    );
    await wait(40); // the re-armed deadline fires
    fireReady();
    await flush();

    const err = await p;
    expect((err as any).reason).toBe('deadline');
    expect((err as any).facts).toEqual({
      started: true,
      deadline: { owner: 'own', timer: 'resumed', killer: 'write' }
    });
    expect(__test.inFlightSize()).toBe(0);
  });

  it('a coincident READ deadline does NOT kill a live write (downgrade), then the write completes', async () => {
    const { midenClientProxy, __test } = await loadProxy(true);
    const { OperationAbortedError } = await import('./offscreen-codec');

    // A critical write op is in flight (never responds until we let it).
    let resolveWrite!: (v: any) => void;
    let writeEnvOpId = '';
    fakeChrome.runtime.sendMessage.mockImplementation((env: any) => {
      if (env.method === 'consumeNoteId') {
        writeEnvOpId = env.op_id;
        return new Promise(resolve => (resolveWrite = resolve));
      }
      // The read hangs so its own (short) deadline fires.
      return new Promise(() => {});
    });

    const writeP = midenClientProxy.consumeNoteId(
      consumeTx() as any,
      jest.fn(async () => new Uint8Array())
    );
    void writeP.catch(() => {}); // avoid an unhandled-rejection race if it ever rejects
    await flush();
    fireReady();
    await flush();
    expect(__test.inFlightSize()).toBe(1); // the write
    const prover = await import('./offscreen-prover');
    expect(prover.isCriticalOpInFlight()).toBe(true); // the write bumped criticalOp

    // Fire a cheap READ with a short deadline WHILE the write is in flight.
    const readP = midenClientProxy.call('getAccount', ['acc'], { deadlineMs: 20 }).catch((e: Error) => e);
    await flush();
    await wait(40); // read deadline fires — but a critical write owns the doc
    await flush();

    const readErr = await readP;
    expect(readErr).toBeInstanceOf(OperationAbortedError);
    expect((readErr as any).reason).toBe('deadline-no-kill');
    // The realm (and the write) SURVIVED — no teardown.
    expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();

    // The write then completes normally.
    resolveWrite({ ok: true, op_id: writeEnvOpId, resultB64: Buffer.from([7]).toString('base64'), durationMs: 1 });
    const result = await writeP;
    expect(result).toEqual({ __txResult: [7] });
    expect(__test.inFlightSize()).toBe(0);
  });
});

// ─── Slice 5b: send / swap / newTransaction (the remaining WRITE pipeline) ────
//
// Each mirrors the slice-5a consumeNoteId contract exactly: flag-OFF runs inline
// under withWasmClientLock on the realm's one client, signed by the realm signer
// (the per-write signCallback unused, #878); flag-ON is a whole-op OFFSCREEN_CALL (minimal DTO / raw bytes in,
// serialized TransactionResult out) run on the SHARED critical machinery (write-deadline
// deadline, criticalOp bracketing, op-scoped sign callback). The kill-window /
// sign-pause / read-downgrade matrix is the SAME shared `dispatchOp` path the
// slice-5a tests exercise via `__test.dispatchCritical` (method-agnostic); the
// per-method tests below prove the ROUTING, DTO field-set, the unused flag-OFF signer, and that
// a killed write rejects with OperationAbortedError (→ the loop marks it Failed).

const sendTx = () => ({
  id: 'tx-send',
  type: 'send' as const,
  accountId: 'mtst1qacc',
  secondaryAccountId: 'mtst1qrecipient',
  faucetId: 'mtst1qfaucet',
  noteType: 'public',
  amount: 1000n, // a BigInt — proves the DTO ships amount as a string, never JSON.stringify(tx)
  delegateTransaction: false,
  extraInputs: {
    recallBlocks: 100,
    oneClick: {
      fundingDeadline: '2026-10-22T12:00:00.000Z',
      request: { deadline: '2026-10-22T12:00:00.000Z' },
      quote: { quote: { deadline: '2026-10-22T12:10:00.000Z' } }
    }
  },
  status: 0,
  initiatedAt: 0,
  displayIcon: 'SEND'
});

const swapTx = () => ({
  id: 'tx-swap',
  type: 'swap' as const,
  accountId: 'mtst1qacc',
  faucetId: 'mtst1qoffered',
  amount: 500n, // BigInt offered amount → decimal string in the DTO
  delegateTransaction: false,
  extraInputs: { requestedFaucetId: 'mtst1qrequested', requestedAmount: 250n, expirySeconds: 120, autoConsume: true },
  status: 0,
  initiatedAt: 0,
  displayIcon: 'SWAP'
});

describe('MidenClientProxy - slice-5b sendTransaction flag routing', () => {
  it('flag OFF → sendTransaction runs inline under withWasmClientLock, signed by the per-write signer for its hold', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const signCallback = jest.fn(async () => new Uint8Array([1]));
    const tx = sendTx();
    const result = await midenClientProxy.sendTransaction(tx as any, signCallback);

    expect(G.__px.withWasmClientLock).toHaveBeenCalledTimes(1);
    expect(G.__px.getMidenClient).toHaveBeenCalledTimes(1);
    // The write hands the lock nothing but the op, and asks for the singleton with no
    // options: its signer is registered for its own hold, never built into a client (#878).
    expect(G.__px.withWasmClientLock.mock.calls[0]).toHaveLength(1);
    expect(G.__px.getMidenClient.mock.calls[0]).toHaveLength(0);
    expect(G.__px.withHoldSigner).toHaveBeenCalledTimes(1);
    expect(G.__px.withHoldSigner).toHaveBeenCalledWith(G.__px.inlineHold, signCallback, expect.any(Function));
    // The inline client's sendTransaction ran on the full tx object. The trailing
    // `onStage` is the PR #524 stage stamp, passed straight through (undefined here
    // — this caller supplied none).
    expect(G.__px.inlineSendTransaction).toHaveBeenCalledWith(tx, undefined);
    expect(result).toEqual({ __inlineSendResult: true });
    expect(fakeChrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON but no chrome.offscreen API → sendTransaction falls back inline', async () => {
    installChromeMock({ withOffscreen: false });
    const { midenClientProxy } = await loadProxy(true);
    const result = await midenClientProxy.sendTransaction(
      sendTx() as any,
      jest.fn(async () => new Uint8Array())
    );
    expect(G.__px.inlineSendTransaction).toHaveBeenCalled();
    expect(result).toEqual({ __inlineSendResult: true });
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it.each([false, true])('flag ON → dispatches a minimal send DTO and rehydrates (calendar: %s)', async calendar => {
    const { midenClientProxy, __test } = await loadProxy(true);
    const prover = await import('./offscreen-prover');
    let criticalDuring: boolean | undefined;
    let signCbSizeDuring: number | undefined;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      criticalDuring = prover.isCriticalOpInFlight();
      signCbSizeDuring = __test.opSignCallbacksSize();
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1, 2, 3]).toString('base64'), durationMs: 4 };
    });

    const tx = sendTx();
    const calendarRecallTarget = '2030-01-01T12:00:30.000Z';
    const p = midenClientProxy.sendTransaction(
      (calendar ? { ...tx, extraInputs: { recallBlocks: 100, calendarRecallTarget } } : tx) as any,
      jest.fn(async () => new Uint8Array())
    );
    await flush();
    fireReady();
    const result = await p;

    // Never used the inline SW client, and NEVER held the SW WASM lock.
    expect(G.__px.getMidenClient).not.toHaveBeenCalled();
    expect(G.__px.withWasmClientLock).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('sendTransaction');
    expect(env.deadline_ms).toBe(180_000);
    // The DTO carries only the fields sendTransaction reads — with the BigInt
    // amount shipped as a decimal STRING (never the BigInt-bearing tx).
    const sentDto = JSON.parse(env.argsB64[0].slice(2));
    expect(sentDto).toEqual({
      accountId: 'mtst1qacc',
      secondaryAccountId: 'mtst1qrecipient',
      faucetId: 'mtst1qfaucet',
      noteType: 'public',
      amount: '1000',
      delegateTransaction: false,
      extraInputs: calendar
        ? { recallBlocks: 100, calendarRecallTarget }
        : {
            recallBlocks: 100,
            oneClick: {
              fundingDeadline: '2026-10-22T12:00:00.000Z',
              request: { deadline: '2026-10-22T12:00:00.000Z' },
              quote: { quote: { deadline: '2026-10-22T12:10:00.000Z' } }
            }
          }
    });
    expect(criticalDuring).toBe(true);
    expect(signCbSizeDuring).toBe(1);
    expect(prover.isCriticalOpInFlight()).toBe(false);
    expect(__test.opSignCallbacksSize()).toBe(0);
    expect(G.__px.getWasmOrThrow).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ __txResult: [1, 2, 3] });
    expect(__test.inFlightSize()).toBe(0);
  });

  it.each([
    ['signed request first', 20, 40],
    ['provider expiry first', 40, 20]
  ])(
    'preserves the %s cutoff through offscreen decoding and SDK consumption',
    async (_label, requestMinutes, providerMinutes) => {
      const requestDeadline = new Date(Date.now() + requestMinutes * 60_000).toISOString();
      const providerDeadline = new Date(Date.now() + providerMinutes * 60_000).toISOString();
      const fundingDeadline = requestMinutes < providerMinutes ? requestDeadline : providerDeadline;
      const { midenClientProxy } = await loadProxy(true);
      fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
        ok: true,
        op_id: env.op_id,
        resultB64: Buffer.from([1, 2, 3]).toString('base64'),
        durationMs: 1
      }));
      const tx = {
        ...sendTx(),
        delegateTransaction: true,
        extraInputs: {
          oneClick: {
            fundingDeadline,
            request: { deadline: requestDeadline },
            quote: { quote: { deadline: providerDeadline } }
          }
        }
      };
      const dispatched = midenClientProxy.sendTransaction(tx as any, jest.fn());
      await flush();
      fireReady();
      await dispatched;

      const envelope = fakeChrome.runtime.sendMessage.mock.calls[0]?.[0];
      expect(envelope?.method).toBe('sendTransaction');
      const decoded = decodeArg(envelope.argsB64[0]) as any;
      expect(decoded.amount).toBe('1000');
      expect(decoded.extraInputs.oneClick.fundingDeadline).toBe(fundingDeadline);
      expect(decoded.extraInputs.oneClick.quote.quote.deadline).toBe(providerDeadline);

      const controlledReceiver = new WebAssembly.RuntimeError('SDK receiver reached after the deadline contract');
      const { MidenClientInterface } = await import('../sdk/miden-client-interface');
      const consumer = MidenClientInterface.fromClient(
        {
          _withInnerWebClient: jest.fn(async () => {
            throw controlledReceiver;
          })
        } as any,
        'testnet'
      );
      const validDecoded = {
        ...decoded,
        extraInputs: {
          ...decoded.extraInputs,
          oneClick: { ...decoded.extraInputs.oneClick, request: { deadline: requestDeadline } }
        }
      };
      await expect(consumer.sendTransaction(validDecoded)).rejects.toBe(controlledReceiver);
      await expect(consumer.sendTransaction(decoded)).rejects.toBe(controlledReceiver);
    }
  );

  it('flag ON → a null offscreen result throws (a send must always yield a TransactionResult)', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));
    const p = midenClientProxy
      .sendTransaction(
        sendTx() as any,
        jest.fn(async () => new Uint8Array())
      )
      .catch((e: Error) => e);
    await flush();
    fireReady();
    const err = await p;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('no TransactionResult bytes');
  });

  it('§5 kill: a wedged send (own deadline fires) rejects with OperationAbortedError → the loop marks it Failed', async () => {
    const { __test, markOpStarted } = await loadProxy(true);
    const { OperationAbortedError } = await import('./offscreen-codec');
    fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));

    const { op_id, promise } = __test.dispatchCritical('sendTransaction', [{}], 20);
    const p = promise.catch((e: Error) => e);
    await flush();
    fireReady();
    await flush();
    expect(__test.inFlightSize()).toBe(1);
    markOpStarted(op_id); // op wins the mutex + begins executing → deadline armed

    await wait(40); // trip the write's own deadline
    fireReady();
    await flush();

    const err = await p;
    expect(err).toBeInstanceOf(OperationAbortedError);
    expect((err as any).reason).toBe('deadline');
    expect(fakeChrome.offscreen.closeDocument).toHaveBeenCalledTimes(1);
    expect(__test.inFlightSize()).toBe(0);
  });
});

// ─── PR #524 per-step send timings survive the rehost (OFFSCREEN_STAGE_EVENT) ──
//
// The staged send stamps `executing`/`proving`/`submitting` as it runs; the
// generating-transaction screen turns those stamps into a duration per step. The
// stamps are keyed by the DB ROW id, which the offscreen write DTO deliberately
// doesn't carry — so the callback is registered OP-SCOPED (exactly like the sign
// callback) and the offscreen realm's fire-and-forget OFFSCREEN_STAGE_EVENT is
// replayed through it. Both flag states must stamp: the SW build
// (vite.background.config.ts) is the one build that defaults the flag ON, so a
// callback that rode the inline leaf only would silently delete the timings on
// Chrome.
describe('MidenClientProxy — sendTransaction per-step stage stamps (PR #524)', () => {
  it('flag OFF → the stage callback is handed straight to the inline sendTransaction (the call the tx loop used to make itself)', async () => {
    const { midenClientProxy, __test } = await loadProxy(false);
    const stages: string[] = [];
    const onStage = jest.fn(async (s: string) => {
      stages.push(s);
    });
    // The inline client drives the callback exactly as the SDK's staged pipeline does.
    G.__px.inlineSendTransaction = jest.fn(async (_tx: any, cb?: (s: string) => Promise<void>) => {
      await cb?.('executing');
      await cb?.('proving');
      await cb?.('submitting');
      return { __inlineSendResult: true };
    });

    const tx = sendTx();
    const result = await midenClientProxy.sendTransaction(
      tx as any,
      jest.fn(async () => new Uint8Array([1])),
      onStage
    );

    expect(G.__px.inlineSendTransaction).toHaveBeenCalledWith(tx, onStage);
    expect(stages).toEqual(['executing', 'proving', 'submitting']);
    expect(result).toEqual({ __inlineSendResult: true });
    // Nothing offscreen: no op registered, no message, no doc.
    expect(__test.opStageCallbacksSize()).toBe(0);
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON → an OFFSCREEN_STAGE_EVENT for the in-flight op_id invokes the registered callback', async () => {
    const { midenClientProxy, handleOffscreenStageEvent, __test } = await loadProxy(true);
    const stages: string[] = [];
    const onStage = jest.fn(async (s: string) => {
      stages.push(s);
    });

    // Mid-op: the offscreen realm posts one stage event per step, tagged with the
    // op_id the SW minted at dispatch, then the write replies.
    let sizeDuring: number | undefined;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      sizeDuring = __test.opStageCallbacksSize();
      handleOffscreenStageEvent(env.op_id, 'executing');
      handleOffscreenStageEvent(env.op_id, 'proving');
      handleOffscreenStageEvent(env.op_id, 'submitting');
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1, 2, 3]).toString('base64'), durationMs: 4 };
    });

    const p = midenClientProxy.sendTransaction(
      sendTx() as any,
      jest.fn(async () => new Uint8Array()),
      onStage
    );
    await flush();
    fireReady();
    const result = await p;
    await flush(); // the callback is invoked without being awaited by the handler

    // The row-bound callback got every stamp, in order — the timings survive the
    // rehost even though the row id never crossed the boundary.
    expect(stages).toEqual(['executing', 'proving', 'submitting']);
    // Registered for exactly this op while it was in flight, and the write itself
    // is untouched (still the offscreen whole-op result).
    expect(sizeDuring).toBe(1);
    expect(result).toEqual({ __txResult: [1, 2, 3] });
    // The inline SW client was never involved.
    expect(G.__px.getMidenClient).not.toHaveBeenCalled();
  });

  it('flag ON → the stage event forwards the evidence it carried, marked unreliable (#1081)', async () => {
    const { midenClientProxy, handleOffscreenStageEvent } = await loadProxy(true);
    const onStage = jest.fn(async () => {});
    const evidence = { transactionId: `0x${'a'.repeat(64)}`, refBlock: 7 };
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      handleOffscreenStageEvent(env.op_id, 'submitting', evidence);
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1, 2, 3]).toString('base64'), durationMs: 4 };
    });
    const p = midenClientProxy.consumeNoteId(
      consumeTx() as any,
      jest.fn(async () => new Uint8Array()),
      onStage
    );
    await flush();
    fireReady();
    await p;
    await flush();
    expect(onStage).toHaveBeenCalledWith('submitting', { reliable: false, evidence });
  });

  it('flag OFF → consume, swap and newTransaction hand the stage callback straight to the inline leaf (#1081)', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const onStage = jest.fn(async () => {});
    const signCallback = jest.fn(async () => new Uint8Array([1]));
    const consume = consumeTx();
    const swap = swapTx();
    const requestBytes = new Uint8Array([1]);

    await midenClientProxy.consumeNoteId(consume as any, signCallback, onStage);
    await midenClientProxy.swapTransaction(swap as any, signCallback, onStage);
    await midenClientProxy.newTransaction('mtst1qacc', requestBytes, true, signCallback, onStage);

    expect(G.__px.inlineConsumeNoteId).toHaveBeenCalledWith(consume, onStage);
    expect(G.__px.inlineSwapTransaction).toHaveBeenCalledWith(swap, onStage, {
      scope: 'testnet|default',
      nativeAssetId: 'mtst1qfee',
      feeFaucetId: null,
      baseFee: 7n
    });
    expect(G.__px.inlineNewTransaction).toHaveBeenCalledWith('mtst1qacc', requestBytes, true, onStage);
  });

  it('flag ON → swap and newTransaction register the stage callback for their op (#1081)', async () => {
    const { midenClientProxy, handleOffscreenStageEvent } = await loadProxy(true);
    const onStage = jest.fn(async () => {});
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      handleOffscreenStageEvent(env.op_id, 'submitting', { refBlock: 3 });
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 };
    });

    const swap = midenClientProxy.swapTransaction(
      swapTx() as any,
      jest.fn(async () => new Uint8Array()),
      onStage
    );
    await flush();
    fireReady();
    await swap;
    const execute = midenClientProxy.newTransaction(
      'mtst1qacc',
      new Uint8Array([1]),
      false,
      jest.fn(async () => new Uint8Array()),
      onStage
    );
    await flush();
    fireReady();
    await execute;
    await flush();

    expect(onStage).toHaveBeenCalledTimes(2);
    expect(onStage).toHaveBeenNthCalledWith(1, 'submitting', { reliable: false, evidence: { refBlock: 3 } });
    expect(onStage).toHaveBeenNthCalledWith(2, 'submitting', { reliable: false, evidence: { refBlock: 3 } });
  });

  it('a stage event for an unknown op_id is ignored silently (never throws)', async () => {
    const { handleOffscreenStageEvent, __test } = await loadProxy(true);
    // Never dispatched, so nothing is registered under this id.
    expect(() => handleOffscreenStageEvent('never-dispatched', 'proving')).not.toThrow();
    expect(__test.opStageCallbacksSize()).toBe(0);
  });

  it('the stage callback is deregistered once the op settles — a late stamp is a silent no-op', async () => {
    const { midenClientProxy, handleOffscreenStageEvent, __test } = await loadProxy(true);
    const onStage = jest.fn();
    let opId = '';
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      opId = env.op_id;
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 };
    });

    const p = midenClientProxy.sendTransaction(
      sendTx() as any,
      jest.fn(async () => new Uint8Array()),
      onStage
    );
    await flush();
    fireReady();
    await p;

    // Torn down in the write's `finally`, on the same line as the sign callback.
    expect(__test.opStageCallbacksSize()).toBe(0);
    expect(__test.opSignCallbacksSize()).toBe(0);
    // A stamp that lost the race with the final response finds no entry: dropped,
    // not thrown, and the callback is never invoked after settle.
    expect(() => handleOffscreenStageEvent(opId, 'submitting')).not.toThrow();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('a throwing / rejecting stage callback never fails the write (the stamp is telemetry)', async () => {
    const { midenClientProxy, handleOffscreenStageEvent } = await loadProxy(true);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    // One synchronous throw, one rejected promise — both non-fatal paths.
    const onStage = jest
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('dexie write blew up');
      })
      .mockImplementationOnce(() => Promise.reject(new Error('dexie write rejected')));

    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      handleOffscreenStageEvent(env.op_id, 'executing');
      handleOffscreenStageEvent(env.op_id, 'proving');
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([5]).toString('base64'), durationMs: 1 };
    });

    const p = midenClientProxy.sendTransaction(
      sendTx() as any,
      jest.fn(async () => new Uint8Array()),
      onStage
    );
    await flush();
    fireReady();
    // The funds-moving write completes normally despite both failures.
    await expect(p).resolves.toEqual({ __txResult: [5] });
    await flush();
    expect(onStage).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledTimes(2);
    warnSpy.mockRestore();
  });

  it('a write with NO stage callback registers nothing', async () => {
    const { midenClientProxy, __test } = await loadProxy(true);
    let stageSizeDuring: number | undefined;
    let signSizeDuring: number | undefined;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      stageSizeDuring = __test.opStageCallbacksSize();
      signSizeDuring = __test.opSignCallbacksSize();
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 };
    });

    const p = midenClientProxy.consumeNoteId(
      consumeTx() as any,
      jest.fn(async () => new Uint8Array())
    );
    await flush();
    fireReady();
    await p;

    // The sign callback is mandatory for every write; the stage stamp is opt-in.
    expect(signSizeDuring).toBe(1);
    expect(stageSizeDuring).toBe(0);
  });
});

describe('MidenClientProxy — slice-5b swapTransaction flag routing', () => {
  it('resolves the fee context before taking the inline WASM lock', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const fee = { scope: 'testnet|queued-endpoint', nativeAssetId: 'mtst1qfee', feeFaucetId: null, baseFee: 7n };
    G.__px.readSwapFeeContext.mockResolvedValue(fee);
    const tx = {
      ...swapTx(),
      extraInputs: { ...swapTx().extraInputs, balanceScope: fee.scope }
    };

    await midenClientProxy.swapTransaction(
      tx as any,
      jest.fn(async () => new Uint8Array())
    );

    expect(G.__px.readSwapFeeContext).toHaveBeenCalledWith(fee.scope);
    expect(G.__px.readSwapFeeContext.mock.invocationCallOrder[0]).toBeLessThan(
      G.__px.withWasmClientLock.mock.invocationCallOrder[0]
    );
    expect(G.__px.inlineSwapTransaction).toHaveBeenCalledWith(tx, undefined, fee);
  });

  it('flag OFF → swapTransaction runs inline under withWasmClientLock, signed by the per-write signer for its hold', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const signCallback = jest.fn(async () => new Uint8Array([1]));
    const tx = swapTx();
    const result = await midenClientProxy.swapTransaction(tx as any, signCallback);

    expect(G.__px.withWasmClientLock).toHaveBeenCalledTimes(1);
    expect(G.__px.getMidenClient).toHaveBeenCalledTimes(1);
    // The write hands the lock nothing but the op, and asks for the singleton with no
    // options: its signer is registered for its own hold, never built into a client (#878).
    expect(G.__px.withWasmClientLock.mock.calls[0]).toHaveLength(1);
    expect(G.__px.getMidenClient.mock.calls[0]).toHaveLength(0);
    expect(G.__px.withHoldSigner).toHaveBeenCalledTimes(1);
    expect(G.__px.withHoldSigner).toHaveBeenCalledWith(G.__px.inlineHold, signCallback, expect.any(Function));
    expect(G.__px.inlineSwapTransaction).toHaveBeenCalledWith(tx, undefined, {
      scope: 'testnet|default',
      nativeAssetId: 'mtst1qfee',
      feeFaucetId: null,
      baseFee: 7n
    });
    expect(result).toEqual({ __inlineSwapResult: true });
    expect(fakeChrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON but no chrome.offscreen API → swapTransaction falls back inline', async () => {
    installChromeMock({ withOffscreen: false });
    const { midenClientProxy } = await loadProxy(true);
    const result = await midenClientProxy.swapTransaction(
      swapTx() as any,
      jest.fn(async () => new Uint8Array())
    );
    expect(G.__px.inlineSwapTransaction).toHaveBeenCalled();
    expect(result).toEqual({ __inlineSwapResult: true });
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON → dispatches a whole-op OFFSCREEN_CALL with the swap DTO (both BigInt amounts as strings) + rehydrates', async () => {
    const { midenClientProxy, __test } = await loadProxy(true);
    const prover = await import('./offscreen-prover');
    const fee = { scope: 'testnet|queued-endpoint', nativeAssetId: 'mtst1qfee', feeFaucetId: null, baseFee: 7n };
    G.__px.readSwapFeeContext.mockResolvedValue(fee);
    const transaction = {
      ...swapTx(),
      extraInputs: { ...swapTx().extraInputs, balanceScope: 'testnet|queued-endpoint' }
    };
    let criticalDuring: boolean | undefined;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      criticalDuring = prover.isCriticalOpInFlight();
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([4, 5, 6]).toString('base64'), durationMs: 4 };
    });

    const p = midenClientProxy.swapTransaction(
      transaction as any,
      jest.fn(async () => new Uint8Array())
    );
    await flush();
    fireReady();
    const result = await p;

    expect(G.__px.getMidenClient).not.toHaveBeenCalled();
    expect(G.__px.withWasmClientLock).not.toHaveBeenCalled();
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('swapTransaction');
    expect(env.deadline_ms).toBe(180_000);
    // Offered amount AND requested amount both cross as decimal strings; the
    // display-only expirySeconds/autoConsume are NOT part of the DTO.
    const sentDto = JSON.parse(env.argsB64[0].slice(2));
    expect(sentDto).toEqual({
      accountId: 'mtst1qacc',
      faucetId: 'mtst1qoffered',
      amount: '500',
      delegateTransaction: false,
      extraInputs: {
        requestedFaucetId: 'mtst1qrequested',
        requestedAmount: '250',
        balanceScope: 'testnet|queued-endpoint'
      },
      swapFeeContext: { ...fee, baseFee: '7' }
    });
    expect(criticalDuring).toBe(true);
    expect(prover.isCriticalOpInFlight()).toBe(false);
    expect(result).toEqual({ __txResult: [4, 5, 6] });
    expect(__test.inFlightSize()).toBe(0);
  });

  it('flag ON → a null offscreen result throws (a swap must always yield a TransactionResult)', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));
    const p = midenClientProxy
      .swapTransaction(
        swapTx() as any,
        jest.fn(async () => new Uint8Array())
      )
      .catch((e: Error) => e);
    await flush();
    fireReady();
    const err = await p;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('no TransactionResult bytes');
  });
});

describe('MidenClientProxy — slice-5b newTransaction (execute) flag routing', () => {
  const reqBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

  it('an owned newTransaction registers the existing op-scoped SW submit gate and requires it on the wire', async () => {
    const { midenClientProxy, handleOffscreenSubmitGate } = await loadProxy(true);
    const submitGate = jest.fn(async () => true);
    let answer: unknown;
    let opId = '';
    let required: string | undefined;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string; argsB64: string[] }) => {
      opId = env.op_id;
      required = env.argsB64[3];
      answer = await handleOffscreenSubmitGate({
        target: 'sw',
        type: 'OFFSCREEN_SUBMIT_GATE',
        op_id: opId,
        evidence: { refBlock: 4 }
      });
      return { ok: true, op_id: opId, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 };
    });
    const pending = midenClientProxy.newTransaction(
      'acct',
      reqBytes,
      false,
      async () => new Uint8Array(),
      undefined,
      submitGate
    );
    await flush();
    fireReady();
    await pending;
    expect(required).toBe('s:true');
    expect(submitGate).toHaveBeenCalledWith({ refBlock: 4 });
    expect(answer).toEqual({ ok: true });
    expect(await handleOffscreenSubmitGate({ target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: opId })).toMatchObject(
      { ok: false }
    );
    expect(submitGate).toHaveBeenCalledTimes(1);
  });

  it('forwards errorBeforeSubmit when the submit gate throws a pre-submit veto', async () => {
    const { midenClientProxy, handleOffscreenSubmitGate } = await loadProxy(true);
    const { markErrorBeforeSubmit } =
      jest.requireActual<typeof import('lib/miden/sdk/sdk-error-code')>('lib/miden/sdk/sdk-error-code');
    let answer: unknown;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => {
      answer = await handleOffscreenSubmitGate({ target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: env.op_id });
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 };
    });
    const submitGate = jest.fn(async () => {
      throw markErrorBeforeSubmit(new Error('Epoch reviewed output changed'));
    });
    const pending = midenClientProxy.newTransaction(
      'acct',
      reqBytes,
      false,
      async () => new Uint8Array(),
      undefined,
      submitGate
    );
    await flush();
    fireReady();
    await pending;
    expect(answer).toMatchObject({ ok: false, errorBeforeSubmit: true });
  });

  it('the inline newTransaction waits for the same gate and refuses a non-granted source', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const gate = jest.fn(async () => false);
    G.__px.inlineNewTransaction.mockImplementation(
      async (
        _account: string,
        _bytes: Uint8Array,
        _delegated: boolean,
        onStage?: (stage: 'submitting', detail: { evidence: { refBlock: number } }) => void | Promise<void>
      ) => {
        await onStage?.('submitting', { evidence: { refBlock: 4 } });
        return { __inlineNewResult: true };
      }
    );
    await expect(
      midenClientProxy.newTransaction('acct', reqBytes, false, async () => new Uint8Array(), undefined, gate)
    ).rejects.toThrow();
    expect(gate).toHaveBeenCalledWith({ refBlock: 4 });
  });

  it('the inline newTransaction preserves submitGate.recheck on beforeSubmit and tags refusals before submit', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const { hasErrorBeforeSubmit } = await import('lib/miden/sdk/sdk-error-code');
    const recheck = jest.fn(async () => true).mockResolvedValueOnce(false);
    const gate = Object.assign(
      jest.fn(async () => true),
      { recheck }
    );
    const assertCurrent = jest.fn();
    G.__px.inlineNewTransaction.mockImplementation(
      async (
        _account: string,
        _bytes: Uint8Array,
        _delegated: boolean,
        onStage?: (stage: 'submitting', detail: { evidence: { refBlock: number } }) => void | Promise<void>,
        beforeSubmit?: (() => void) & { recheck?: () => Promise<void> }
      ) => {
        await onStage?.('submitting', { evidence: { refBlock: 4 } });
        expect(typeof beforeSubmit?.recheck).toBe('function');
        await beforeSubmit?.recheck?.();
        beforeSubmit?.();
        return { __inlineNewResult: true };
      }
    );

    const refused = await midenClientProxy
      .newTransaction('acct', reqBytes, false, async () => new Uint8Array(), undefined, gate, {
        expiresAt: Date.now() + 60_000,
        assertCurrent
      })
      .catch(error => error);
    expect(refused).toBeInstanceOf(Error);
    expect(hasErrorBeforeSubmit(refused)).toBe(true);
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(assertCurrent).not.toHaveBeenCalled();

    const allowed = await midenClientProxy.newTransaction(
      'acct',
      reqBytes,
      false,
      async () => new Uint8Array(),
      undefined,
      gate,
      { expiresAt: Date.now() + 60_000, assertCurrent }
    );
    expect(allowed).toEqual({ __inlineNewResult: true });
    expect(recheck).toHaveBeenCalledTimes(2);
    expect(assertCurrent).toHaveBeenCalledTimes(1);
  });

  it('flag OFF → newTransaction runs inline under withWasmClientLock, signed by the per-write signer for its hold', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const signCallback = jest.fn(async () => new Uint8Array([1]));
    const result = await midenClientProxy.newTransaction('mtst1qacc', reqBytes, false, signCallback);

    expect(G.__px.withWasmClientLock).toHaveBeenCalledTimes(1);
    expect(G.__px.getMidenClient).toHaveBeenCalledTimes(1);
    // The write hands the lock nothing but the op, and asks for the singleton with no
    // options: its signer is registered for its own hold, never built into a client (#878).
    expect(G.__px.withWasmClientLock.mock.calls[0]).toHaveLength(1);
    expect(G.__px.getMidenClient.mock.calls[0]).toHaveLength(0);
    expect(G.__px.withHoldSigner).toHaveBeenCalledTimes(1);
    expect(G.__px.withHoldSigner).toHaveBeenCalledWith(G.__px.inlineHold, signCallback, expect.any(Function));
    // Positional passthrough — accountId, requestBytes, delegateTransaction — verbatim.
    expect(G.__px.inlineNewTransaction).toHaveBeenCalledWith('mtst1qacc', reqBytes, false, undefined);
    expect(result).toEqual({ __inlineNewResult: true });
    expect(fakeChrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON but no chrome.offscreen API → newTransaction falls back inline', async () => {
    installChromeMock({ withOffscreen: false });
    const { midenClientProxy } = await loadProxy(true);
    const result = await midenClientProxy.newTransaction(
      'mtst1qacc',
      reqBytes,
      undefined,
      jest.fn(async () => new Uint8Array())
    );
    expect(G.__px.inlineNewTransaction).toHaveBeenCalledWith('mtst1qacc', reqBytes, undefined, undefined);
    expect(result).toEqual({ __inlineNewResult: true });
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON → dispatches a whole-op OFFSCREEN_CALL with POSITIONAL args (requestBytes as raw bytes) + rehydrates', async () => {
    const { midenClientProxy, __test } = await loadProxy(true);
    const prover = await import('./offscreen-prover');
    let criticalDuring: boolean | undefined;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      criticalDuring = prover.isCriticalOpInFlight();
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([8, 9]).toString('base64'), durationMs: 4 };
    });

    const p = midenClientProxy.newTransaction(
      'mtst1qacc',
      reqBytes,
      true,
      jest.fn(async () => new Uint8Array())
    );
    await flush();
    fireReady();
    const result = await p;

    expect(G.__px.getMidenClient).not.toHaveBeenCalled();
    expect(G.__px.withWasmClientLock).not.toHaveBeenCalled();
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('newTransaction');
    expect(env.deadline_ms).toBe(180_000);
    // accountId (JSON) + requestBytes (RAW bytes, not JSON) + delegateTransaction (JSON).
    expect(env.argsB64[0]).toBe('s:"mtst1qacc"');
    expect(env.argsB64[1].startsWith('b:')).toBe(true);
    expect(Array.from(b64ToBytesLocal(env.argsB64[1].slice(2)))).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect(env.argsB64[2]).toBe('s:true');
    expect(criticalDuring).toBe(true);
    expect(prover.isCriticalOpInFlight()).toBe(false);
    expect(result).toEqual({ __txResult: [8, 9] });
    expect(__test.inFlightSize()).toBe(0);
  });

  it('flag ON → a null offscreen result throws (an execute must always yield a TransactionResult)', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));
    const p = midenClientProxy
      .newTransaction(
        'mtst1qacc',
        reqBytes,
        false,
        jest.fn(async () => new Uint8Array())
      )
      .catch((e: Error) => e);
    await flush();
    fireReady();
    const err = await p;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('no TransactionResult bytes');
  });
});

/** Local base64→bytes for the argsB64 raw-bytes assertion (matches offscreen-codec). */
function b64ToBytesLocal(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

// ─── Slice 5b (funds-critical, #260): errorCode round-trips onto the rejection ─
//
// When a whole-op offscreen WRITE fails DETERMINISTICALLY (submit landed on chain
// but the local apply threw → `ApplyTransactionAfterSubmitFailed`), the offscreen
// reply carries the SDK's stable `errorCode`. The proxy MUST re-attach it to the
// rejection in the exact shape the SW tx classifier reads (`extractSdkErrorCode` →
// `err.errorCode`). If it doesn't, the classifier reads `undefined`, SKIPS the
// "mark Completed" branch, and falls through to cancel → Failed → REQUEUEABLE
// (send/consume/swap/execute) → user Retry re-executes against fresh state →
// DOUBLE-SPEND. All four writes share `dispatchOffscreenWrite`/`finishOp`, so one
// choke point must preserve the code for every one of them.
describe('MidenClientProxy — offscreen WRITE errorCode preservation (funds-critical #260)', () => {
  const APPLY = 'ApplyTransactionAfterSubmitFailed';

  const writeCases: Array<{ name: string; invoke: (p: any) => Promise<unknown> }> = [
    {
      name: 'sendTransaction',
      invoke: p =>
        p.sendTransaction(
          sendTx() as any,
          jest.fn(async () => new Uint8Array())
        )
    },
    {
      name: 'swapTransaction',
      invoke: p =>
        p.swapTransaction(
          swapTx() as any,
          jest.fn(async () => new Uint8Array())
        )
    },
    {
      name: 'consumeNoteId',
      invoke: p =>
        p.consumeNoteId(
          consumeTx() as any,
          jest.fn(async () => new Uint8Array())
        )
    },
    {
      name: 'newTransaction',
      invoke: p =>
        p.newTransaction(
          'mtst1qacc',
          new Uint8Array([0xde, 0xad]),
          false,
          jest.fn(async () => new Uint8Array())
        )
    }
  ];

  it.each(writeCases)(
    '$name: an ApplyTransactionAfterSubmitFailed offscreen reply rejects with an error the SW classifier reads as Completed (not Failed → requeue)',
    async ({ invoke }) => {
      const { midenClientProxy } = await loadProxy(true);
      // The REAL classifier extractor — asserting it returns the code proves the SW
      // takes the `=== 'ApplyTransactionAfterSubmitFailed'` → mark-Completed branch,
      // exactly as the flag-off inline path does.
      const { extractLanded, extractSdkErrorCode } = await import('../sdk/sdk-error-code');
      fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
        ok: false,
        op_id: env.op_id,
        error: 'local apply failed after submit',
        errorCode: APPLY,
        errorLanded: { transactionId: '0xlanded', privateOutputNotes: 2, orderId: '42', orderNoteId: ORDER_NOTE_ID }
      }));

      const p = invoke(midenClientProxy).catch((e: unknown) => e);
      await flush();
      fireReady();
      const err = await p;

      // The offscreen error string is still surfaced on the message...
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('local apply failed after submit');
      // ...AND the stable code rides the rejection in the exact shape the classifier
      // reads → Completed, never Failed → requeue → double-spend.
      expect(extractSdkErrorCode(err)).toBe(APPLY);
      // The order id crosses as the decimal string it was sent as.
      expect(extractLanded(err)).toEqual({
        transactionId: '0xlanded',
        privateOutputNotes: 2,
        orderId: '42',
        orderNoteId: ORDER_NOTE_ID
      });
    }
  );

  // Issue #775, the other half of the same funds-critical rule. An offscreen-realm
  // lock eviction has no error CODE — it is identified by its CLASS, and the SW's
  // kill classifiers (`cancelTransactionAfterPipelineStopped`'s may-have-submitted
  // crossing, `tryCompleteKilledConsume`'s node adjudication) key off exactly that.
  // Rebuilt as a bare `Error` it reads as an ordinary pre-submit failure, and for a
  // send that lets Retry mint a second payment while the abandoned offscreen op is
  // still able to submit.
  it.each(writeCases)(
    '$name: a poison-eviction offscreen reply rejects with a WasmClientPoisonedError, not a bare Error',
    async ({ invoke }) => {
      const { midenClientProxy } = await loadProxy(true);
      const { isWasmClientPoisonedError } = await import('../sdk/wasm-client-poison');
      const { isLockEvictedError } = await import('../sdk/sdk-error-code');
      fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
        ok: false,
        op_id: env.op_id,
        error: 'WASM client poisoned (realm-error): uncaught realm error while holding the WASM client lock',
        errorName: 'WasmClientPoisonedError',
        errorReason: 'realm-error'
      }));

      const p = invoke(midenClientProxy).catch((e: unknown) => e);
      await flush();
      fireReady();
      const err = await p;

      expect(isWasmClientPoisonedError(err)).toBe(true);
      expect(isLockEvictedError(err)).toBe(true);
      expect((err as { reason?: string }).reason).toBe('realm-error');
    }
  );

  it('preserves a terminal history fee error across the offscreen boundary', async () => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'Guardian history fee metadata is unavailable',
      errorName: 'GuardianHistoryFeeUnavailableError'
    }));
    const result = midenClientProxy.decodeGuardianHistory('summary');
    await flush();
    fireReady();
    await expect(result).rejects.toMatchObject({ name: 'GuardianHistoryFeeUnavailableError' });
  });

  it('preserves a history fee lookup error across the offscreen boundary', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { GuardianHistoryFeeLookupError } = await import('../guardian/history-errors');
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'Guardian history fee metadata is not available yet',
      errorName: 'GuardianHistoryFeeLookupError'
    }));
    const result = midenClientProxy.decodeGuardianHistory('summary');
    await flush();
    fireReady();
    await expect(result).rejects.toBeInstanceOf(GuardianHistoryFeeLookupError);
  });

  it('preserves a history data error across the offscreen boundary', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { GuardianHistoryDataError } = await import('../guardian/history-errors');
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'Guardian summary is too large',
      errorName: 'GuardianHistoryDataError'
    }));
    const result = midenClientProxy.decodeGuardianHistory('summary').catch((reason: unknown) => reason);
    await flush();
    fireReady();
    const error = await result;
    expect({ name: (error as Error).name, message: (error as Error).message }).toEqual({
      name: 'GuardianHistoryDataError',
      message: 'Guardian summary is too large'
    });
    expect(error).toBeInstanceOf(GuardianHistoryDataError);
  });

  const summaryB64 = (text: string) => Buffer.from(text).toString('base64');
  const validSummary = { accountId: 'account', inputNotes: [], outputNotes: [] };
  const sharedNoteSummary = { ...validSummary, inputNotes: [{ id: 'note', assets: [], visibility: 'shared' }] };
  it.each<[string, string | null, 'data' | 'transport' | 'valid']>([
    ['text that is not JSON', summaryB64('{'), 'data'],
    ['JSON that fails the summary schema', summaryB64(JSON.stringify(sharedNoteSummary)), 'data'],
    ['no summary', null, 'transport'],
    ['a valid summary', summaryB64(JSON.stringify(validSummary)), 'valid']
  ])('settles an ok history decode reply carrying %s by what failed', async (_label, resultB64, kind) => {
    const { midenClientProxy } = await loadProxy(true);
    const { GuardianHistoryDataError } = await import('../guardian/history-errors');
    const outcomes = {
      data: { name: 'GuardianHistoryDataError', message: 'Guardian summary fails its schema' },
      transport: { name: 'Error', message: 'Missing Guardian summary response' },
      valid: validSummary
    };
    const classes = { data: GuardianHistoryDataError, transport: Error, valid: Object };
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: true,
      op_id: env.op_id,
      resultB64,
      durationMs: 1
    }));
    const result = midenClientProxy.decodeGuardianHistory('summary').catch((reason: unknown) => reason);
    await flush();
    fireReady();
    const settled = await result;
    expect(settled instanceof Error ? { name: settled.name, message: settled.message } : settled).toEqual(
      outcomes[kind]
    );
    expect(settled).toBeInstanceOf(classes[kind]);
  });

  it('a poison reply whose errorReason is missing or garbled is still classified as an eviction', async () => {
    // The classification is what protects the funds; the mechanism name is only
    // diagnostic. An older or malformed payload must therefore degrade to "some
    // eviction happened", never to "an ordinary failure".
    const { midenClientProxy } = await loadProxy(true);
    const { isWasmClientPoisonedError } = await import('../sdk/wasm-client-poison');
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: false,
      op_id: env.op_id,
      error: 'WASM client poisoned',
      errorName: 'WasmClientPoisonedError',
      errorReason: 'not-a-known-reason'
    }));

    const p = midenClientProxy
      .sendTransaction(
        sendTx() as any,
        jest.fn(async () => new Uint8Array())
      )
      .catch((e: unknown) => e);
    await flush();
    fireReady();
    const err = await p;

    expect(isWasmClientPoisonedError(err)).toBe(true);
    // Falls back to the mechanism that bounds every wedge.
    expect((err as { reason?: string }).reason).toBe('watchdog');
  });

  it('an ok:false reply with NO errorCode still rejects (abort/undefined-code path unchanged)', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { extractSdkErrorCode } = await import('../sdk/sdk-error-code');
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: false,
      op_id: env.op_id,
      error: 'generic offscreen failure'
    }));

    const p = midenClientProxy
      .sendTransaction(
        sendTx() as any,
        jest.fn(async () => new Uint8Array())
      )
      .catch((e: unknown) => e);
    await flush();
    fireReady();
    const err = await p;

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('generic offscreen failure');
    // No code on the reply → none on the rejection (classifier falls through to
    // Failed, as it always has for a genuinely-failed pre-submit write).
    expect(extractSdkErrorCode(err)).toBeUndefined();
  });
});

// ─── Slice 6a: dispatchGuardianPipeline (the guardian write LEAF offscreen) ───
//
// A guardian tx's co-signature is contributed BEFORE execute, so the leaf that
// crosses is byte-for-byte the same op-shape as a non-guardian write — it reuses
// `dispatchOffscreenWrite` wholesale. These tests pin the guardian-specific waist:
// the `guardianPipeline` method name, the [accountId, trBytes, delegate,
// chainAnchorB64] DTO with
// the co-signed request crossing as RAW BYTES intact (§4.0), the shared write-deadline
// deadline + criticalOp bracketing, the reused OFFSCREEN_SIGN_REQUEST sign channel,
// the errorCode round-trip, and the retryable abort on a kill.
describe('MidenClientProxy — slice-6a dispatchGuardianPipeline (guardian leaf offscreen)', () => {
  const trBytes = () => new Uint8Array([0xca, 0xfe, 0xba, 0xbe]);

  it('flag ON → dispatches a whole-op guardianPipeline OFFSCREEN_CALL (accountId + co-signed tr bytes intact + delegate, write deadline, criticalOp bracketed) + rehydrates', async () => {
    const { dispatchGuardianPipeline, __test } = await loadProxy(true);
    const prover = await import('./offscreen-prover');
    const { b64ToBytes } = await import('./offscreen-codec');
    let criticalDuring: boolean | undefined;
    let signCbSizeDuring: number | undefined;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      criticalDuring = prover.isCriticalOpInFlight();
      signCbSizeDuring = __test.opSignCallbacksSize();
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([5, 6, 7]).toString('base64'), durationMs: 4 };
    });

    const tr = trBytes();
    const p = dispatchGuardianPipeline(
      'mtst1qguardian',
      tr,
      false,
      jest.fn(async () => new Uint8Array())
    );
    await flush();
    fireReady();
    const result = await p;

    // Never used the inline SW client — and NEVER held the SW WASM lock (the
    // offscreen doc serializes, keeping the SW free + the sign handler unblocked).
    expect(G.__px.getMidenClient).not.toHaveBeenCalled();
    expect(G.__px.withWasmClientLock).not.toHaveBeenCalled();
    // Exactly one OFFSCREEN_CALL, method guardianPipeline, write deadline.
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.method).toBe('guardianPipeline');
    expect(env.deadline_ms).toBe(__test.writeDeadlineMs());
    expect(env.deadline_ms).toBe(180_000);
    // DTO: accountId, proof bytes, delegate, compatibility anchor, deadline, required flag.
    expect(env.argsB64).toHaveLength(6);
    expect(env.argsB64[0]).toBe(`s:${JSON.stringify('mtst1qguardian')}`);
    expect(env.argsB64[2]).toBe('s:false');
    // §4.0: the co-signed request crossed as RAW BYTES, byte-for-byte intact —
    // NOT JSON-mangled — so the advice map carrying the co-signatures survives.
    expect(env.argsB64[1].startsWith('b:')).toBe(true);
    expect(Array.from(b64ToBytes(env.argsB64[1].slice(2)))).toEqual(Array.from(tr));
    // #784: no anchor passed here, and the slot is still present — `encodeArg`
    // maps it to the wire NULL rather than dropping it, so the offscreen
    // dispatch's positional parameters stay aligned.
    expect(env.argsB64[3]).toBe('s:null');
    expect(env.argsB64[4]).toBe('s:null');
    expect(env.argsB64[5]).toBe('s:false');
    // criticalOp + sign callback bracketed AROUND the op, cleaned up after.
    expect(criticalDuring).toBe(true);
    expect(signCbSizeDuring).toBe(1);
    expect(prover.isCriticalOpInFlight()).toBe(false);
    expect(__test.opSignCallbacksSize()).toBe(0);
    // SW re-hydrated the serialized TransactionResult (WASM ensured first).
    expect(G.__px.getWasmOrThrow).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ __txResult: [5, 6, 7] });
    expect(__test.inFlightSize()).toBe(0);
  });

  // #784: wire compatibility only. The offscreen leaf reads nothing from the
  // 4th slot, but the packer still fills it with the value it is handed, and
  // this is the one test that drives the packer with a value: the caller is
  // covered by a mocked `dispatchGuardianPipeline`, the leaf by hand-built envelopes.
  it('#784: the retained 4th DTO slot carries the anchor base64 unchanged (wire compatibility only)', async () => {
    const { dispatchGuardianPipeline } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from([5, 6, 7]).toString('base64'),
      durationMs: 4
    }));

    const p = dispatchGuardianPipeline(
      'mtst1qguardian',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array()),
      undefined,
      'BwcH'
    );
    await flush();
    fireReady();
    await p;

    const env = fakeChrome.runtime.sendMessage.mock.calls[0][0];
    expect(env.argsB64).toHaveLength(6);
    expect(env.argsB64[3]).toBe('s:"BwcH"');
    expect(env.argsB64[4]).toBe('s:null');
    expect(env.argsB64[5]).toBe('s:false');
  });

  it('keeps the explicit native authorization channel on the actual Guardian request wire', async () => {
    const { dispatchGuardianPipeline } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from([9]).toString('base64'),
      durationMs: 1
    }));
    const pending = dispatchGuardianPipeline(
      'acc',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array()),
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      'send'
    );
    await flush();
    fireReady();
    await pending;
    const envelope = fakeChrome.runtime.sendMessage.mock.calls[0]?.[0];
    expect(envelope.argsB64[6]).toBe('s:"send"');
    expect(envelope.argsB64[1]).toBe('b:' + Buffer.from(trBytes()).toString('base64'));
  });

  it('flag ON → an ApplyTransactionAfterSubmitFailed reply rejects with the errorCode the GUARDIAN classifier reads (Completed, not Failed → requeue)', async () => {
    const { dispatchGuardianPipeline } = await loadProxy(true);
    const { extractLanded, extractSdkErrorCode } = await import('../sdk/sdk-error-code');
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: false,
      op_id: env.op_id,
      error: 'local apply failed after submit',
      errorCode: 'ApplyTransactionAfterSubmitFailed',
      errorLanded: { transactionId: '0xlanded', privateOutputNotes: 2, orderId: '42', orderNoteId: ORDER_NOTE_ID }
    }));

    const p = dispatchGuardianPipeline(
      'acc',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array())
    ).catch((e: unknown) => e);
    await flush();
    fireReady();
    const err = await p;

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('local apply failed after submit');
    // The stable code rides the rejection in the shape the guardian classifier reads.
    expect(extractSdkErrorCode(err)).toBe('ApplyTransactionAfterSubmitFailed');
    expect(extractLanded(err)).toEqual({
      transactionId: '0xlanded',
      privateOutputNotes: 2,
      orderId: '42',
      orderNoteId: ORDER_NOTE_ID
    });
  });

  it('flag ON → the executeRequest sign reverses through the op-registered callback over the EXISTING OFFSCREEN_SIGN_REQUEST channel', async () => {
    const { dispatchGuardianPipeline, handleOffscreenSignRequest, __test } = await loadProxy(true);
    const { bytesToB64 } = await import('./offscreen-codec');
    const opSign = jest.fn(async () => new Uint8Array([0xaa, 0xbb]));
    const fallback = jest.fn(async () => new Uint8Array([0xff]));

    let signResult: any;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      signResult = await handleOffscreenSignRequest(
        {
          target: 'sw',
          type: 'OFFSCREEN_SIGN_REQUEST',
          op_id: env.op_id,
          sign_id: 's-g',
          publicKeyB64: bytesToB64(new Uint8Array([0x01, 0x02])),
          signingInputsB64: bytesToB64(new Uint8Array([0x03, 0x04]))
        } as any,
        fallback
      );
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([9]).toString('base64'), durationMs: 1 };
    });

    const p = dispatchGuardianPipeline('acc', trBytes(), true, opSign);
    await flush();
    fireReady();
    await p;

    // The op's OWN callback signed (hex-converted args), never the fallback.
    expect(opSign).toHaveBeenCalledWith('0102', '0304');
    expect(fallback).not.toHaveBeenCalled();
    expect(signResult.ok).toBe(true);
    expect(Array.from(Buffer.from(signResult.signatureB64, 'base64'))).toEqual([0xaa, 0xbb]);
    expect(__test.opSignCallbacksSize()).toBe(0); // cleaned up
  });

  it('flag ON → a doc-closed kill rejects the guardian op with a retryable OperationAbortedError and clears the critical op', async () => {
    const { dispatchGuardianPipeline, __test } = await loadProxy(true);
    const prover = await import('./offscreen-prover');
    const { OperationAbortedError } = await import('./offscreen-codec');
    // The doc was reaped mid-op → sendMessage resolves undefined (design §3.1).
    fakeChrome.runtime.sendMessage.mockImplementation(async () => undefined);

    const p = dispatchGuardianPipeline(
      'acc',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array())
    ).catch((e: unknown) => e);
    await flush();
    fireReady();
    const err = await p;

    expect(err).toBeInstanceOf(OperationAbortedError);
    expect((err as any).reason).toBe('doc-closed');
    // Bookkeeping unwound: no lingering critical op, no in-flight entry.
    expect(prover.isCriticalOpInFlight()).toBe(false);
    expect(__test.inFlightSize()).toBe(0);
    expect(__test.opSignCallbacksSize()).toBe(0);
  });

  // PR #524 × slice 6a. Guardian is the wallet's DEFAULT account type and the SW
  // build defaults the flag ON, so the guardian leaf needs the same op-scoped stage
  // channel the non-guardian send got — without it the default send flow shows a
  // blank duration on every step.
  it('flag ON → forwards the stage callback op-scoped, and the leaf`s OFFSCREEN_STAGE_EVENTs replay through it', async () => {
    const { dispatchGuardianPipeline, handleOffscreenStageEvent, __test } = await loadProxy(true);
    const stages: string[] = [];
    const onStage = jest.fn(async (s: string) => {
      stages.push(s);
    });

    let sizeDuring: number | undefined;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      sizeDuring = __test.opStageCallbacksSize();
      // The offscreen guardianPipeline stamps the same three boundaries the inline
      // `runGuardianPipeline` does, each tagged with the op_id the SW minted here.
      handleOffscreenStageEvent(env.op_id, 'executing');
      handleOffscreenStageEvent(env.op_id, 'proving');
      handleOffscreenStageEvent(env.op_id, 'submitting');
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([5, 6, 7]).toString('base64'), durationMs: 4 };
    });

    const p = dispatchGuardianPipeline(
      'mtst1qguardian',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array()),
      onStage
    );
    await flush();
    fireReady();
    const result = await p;
    await flush(); // the handler invokes the callback without awaiting it

    expect(stages).toEqual(['executing', 'proving', 'submitting']);
    // Registered for exactly this op while in flight, torn down with the sign
    // callback on settle — and the write result itself is untouched.
    expect(sizeDuring).toBe(1);
    expect(__test.opStageCallbacksSize()).toBe(0);
    expect(result).toEqual({ __txResult: [5, 6, 7] });
  });

  it('flag ON → omitting the stage callback registers nothing (the guardian arg stays optional)', async () => {
    const { dispatchGuardianPipeline, __test } = await loadProxy(true);
    let stageSizeDuring: number | undefined;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      stageSizeDuring = __test.opStageCallbacksSize();
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 };
    });

    const p = dispatchGuardianPipeline(
      'acc',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array())
    );
    await flush();
    fireReady();
    await p;

    expect(stageSizeDuring).toBe(0);
  });
});

// --- reloadOffscreenEndpointOverrides ---------------------------------------
//
// The override cache and the client singleton are BOTH module-scoped, so the SW's
// loadEndpointOverrides() + resetMidenClient() reach only the SW realm. Flag-on it
// is the OFFSCREEN client that talks to the node, so it needs its own nudge.
// The offscreen document has no extension storage, so the network it runs on is the one these messages carry (#1482).
// #1644: the Guardian leaf's submit gate opens only for an op this worker still runs, after the leaf recorded the
// crossing, so a leaf the worker never let through never submits.
describe('MidenClientProxy — the Guardian leaf submit gate (#1644)', () => {
  const trBytes = () => new Uint8Array([0xca, 0xfe]);
  const gateReq = (op_id: string, evidence?: unknown) =>
    ({ target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id, evidence }) as never;

  it('opens for the in-flight op once its gate recorded the crossing, with the evidence the leaf read', async () => {
    const { dispatchGuardianPipeline, handleOffscreenSubmitGate } = await loadProxy(true);
    const submitGate = jest.fn(async () => true);
    let answer: unknown;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      answer = await handleOffscreenSubmitGate(gateReq(env.op_id, { refBlock: 4 }));
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 };
    });
    const p = dispatchGuardianPipeline(
      'acc',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array()),
      undefined,
      undefined,
      submitGate
    );
    await flush();
    fireReady();
    await p;
    expect(submitGate).toHaveBeenCalledWith({ refBlock: 4 });
    expect(answer).toEqual({ ok: true });
  });

  it('answers the Sepolia recheck for this live op without recording the crossing twice', async () => {
    const { dispatchGuardianPipeline, handleOffscreenSubmitGate } = await loadProxy(true);
    const recheck = jest.fn(async () => true).mockRejectedValueOnce(new Error('review lapsed'));
    const submitGate = Object.assign(
      jest.fn(async () => true),
      { recheck }
    );
    const answers: unknown[] = [];
    let opId = '';
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      opId = env.op_id;
      answers.push(await handleOffscreenSubmitGate(gateReq(opId)));
      for (let i = 0; i < 2; i++)
        answers.push(
          await handleOffscreenSubmitGate({
            target: 'sw',
            type: 'OFFSCREEN_SUBMIT_GATE',
            op_id: opId,
            action: 'recheck'
          })
        );
      return { ok: true, op_id: opId, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 };
    });
    const p = dispatchGuardianPipeline(
      'acc',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array()),
      undefined,
      undefined,
      submitGate
    );
    await flush();
    fireReady();
    await p;
    expect(submitGate).toHaveBeenCalledTimes(1);
    expect(answers).toMatchObject([{ ok: true }, { ok: false }, { ok: true }]);
    expect(
      await handleOffscreenSubmitGate({ target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: opId, action: 'recheck' })
    ).toMatchObject({ ok: false });
    expect(recheck).toHaveBeenCalledTimes(2);
  });

  it('refuses when the leaf has already settled or could not record the crossing', async () => {
    const { dispatchGuardianPipeline, handleOffscreenSubmitGate } = await loadProxy(true);
    const answers: unknown[] = [];
    const gates = [jest.fn(async () => false), jest.fn(async () => Promise.reject(new Error('IndexedDB closed')))];
    for (const submitGate of gates) {
      fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
        answers.push(await handleOffscreenSubmitGate(gateReq(env.op_id)));
        return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 };
      });
      const p = dispatchGuardianPipeline(
        'acc',
        trBytes(),
        false,
        jest.fn(async () => new Uint8Array()),
        undefined,
        undefined,
        submitGate
      );
      await flush();
      fireReady();
      // eslint-disable-next-line no-await-in-loop
      await p;
    }
    expect(answers).toEqual([
      expect.objectContaining({ ok: false, reason: 'already_settled' }),
      expect.objectContaining({
        ok: false,
        error: expect.stringContaining('IndexedDB closed'),
        reason: 'record_failed'
      })
    ]);

    const { markSubmitGateRecordFailure } = await import('lib/telemetry/offscreen-guardian-diagnostics');
    const taggedErr = new Error('row unmarked');
    markSubmitGateRecordFailure(taggedErr, 'retain_row_unmarked');
    let taggedAnswer: unknown;
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: any) => {
      taggedAnswer = await handleOffscreenSubmitGate(gateReq(env.op_id));
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 };
    });
    const taggedP = dispatchGuardianPipeline(
      'acc',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array()),
      undefined,
      undefined,
      jest.fn(async () => {
        throw taggedErr;
      })
    );
    await flush();
    fireReady();
    await taggedP;
    expect(taggedAnswer).toEqual(
      expect.objectContaining({
        ok: false,
        error: expect.stringContaining('row unmarked'),
        reason: 'retain_row_unmarked'
      })
    );
  });

  // The offscreen realm gets only text for the refusal, so the write's own rejection must carry the failure back: else
  // the row shows the raw text, and a claim that a wallet lock stopped before its submit fails for good.
  const refusedGuardianLeaf = async (
    recordFailure: (modules: {
      SubmitCrossingUnrecordedError: typeof import('../sdk/sdk-error-code').SubmitCrossingUnrecordedError;
      markSubmitGateRecordFailure: typeof import('lib/telemetry/offscreen-guardian-diagnostics').markSubmitGateRecordFailure;
      tagLockedSignReason: typeof import('../transaction/sign-callback').tagLockedSignReason;
    }) => Error,
    reply: { errorName?: string; errorBeforeSubmit: true } = { errorBeforeSubmit: true }
  ) => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { dispatchGuardianPipeline, handleOffscreenSubmitGate } = await loadProxy(true);
    const { SubmitCrossingUnrecordedError, isSubmitCrossingUnrecorded } = await import('../sdk/sdk-error-code');
    const { markSubmitGateRecordFailure } = await import('lib/telemetry/offscreen-guardian-diagnostics');
    const { isLockedError } = await import('../transaction/helper');
    const { tagLockedSignReason } = await import('../transaction/sign-callback');
    const refusal = recordFailure({ SubmitCrossingUnrecordedError, markSubmitGateRecordFailure, tagLockedSignReason });
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
      const answer = await handleOffscreenSubmitGate(gateReq(env.op_id));
      const error = answer.ok ? 'the gate opened' : `offscreen submit gate refused: ${answer.error}`;
      return { ok: false, op_id: env.op_id, error, ...reply };
    });
    const settled = dispatchGuardianPipeline(
      'acc',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array()),
      undefined,
      undefined,
      jest.fn(async () => Promise.reject(refusal))
    ).catch((error: unknown) => error);
    await flush();
    fireReady();
    const error = await settled;
    return { error, refusal, locked: isLockedError(error), unrecorded: isSubmitCrossingUnrecorded(error) };
  };

  it('gives a locked-tagged wallet lock at the crossing back as a lock, with its closed reason in the text', async () => {
    const { error, refusal, locked, unrecorded } = await refusedGuardianLeaf(
      ({ SubmitCrossingUnrecordedError, markSubmitGateRecordFailure, tagLockedSignReason }) => {
        const lock = new Error('vault is null');
        markSubmitGateRecordFailure(lock, 'wallet_locked');
        const unrecorded = new SubmitCrossingUnrecordedError('tx-1', lock, 'wallet_locked');
        tagLockedSignReason(unrecorded, 'locked');
        return unrecorded;
      }
    );
    expect(error).toMatchObject({ errorBeforeSubmit: true, cause: refusal });
    expect(String(error)).toContain('could not record its submit crossing (wallet_locked)');
    expect({ locked, unrecorded }).toEqual({ locked: true, unrecorded: true });
  });

  it('does not tag an untagged wallet_locked crossing refusal as locked', async () => {
    const { error, refusal, locked, unrecorded } = await refusedGuardianLeaf(
      ({ SubmitCrossingUnrecordedError, markSubmitGateRecordFailure }) => {
        const lock = new Error('vault is null');
        markSubmitGateRecordFailure(lock, 'wallet_locked');
        return new SubmitCrossingUnrecordedError('tx-1', lock, 'wallet_locked');
      }
    );
    expect(error).toMatchObject({ errorBeforeSubmit: true, cause: refusal });
    expect(String(error)).toContain('could not record its submit crossing (wallet_locked)');
    expect({ locked, unrecorded }).toEqual({ locked: false, unrecorded: true });
  });

  it('gives any other record failure back as an unrecorded crossing, and never as a lock', async () => {
    const { error, locked, unrecorded } = await refusedGuardianLeaf(
      ({ SubmitCrossingUnrecordedError, markSubmitGateRecordFailure }) => {
        const full = new Error('journal is full');
        markSubmitGateRecordFailure(full, 'retain_journal_capacity');
        return new SubmitCrossingUnrecordedError('tx-1', full, 'retain_journal_capacity');
      }
    );
    expect(String(error)).toContain('(retain_journal_capacity)');
    expect({ locked, unrecorded }).toEqual({ locked: false, unrecorded: true });
  });

  it('gives no refusal back to an eviction, whose pipeline can still submit', async () => {
    const { error, locked, unrecorded } = await refusedGuardianLeaf(
      ({ SubmitCrossingUnrecordedError, markSubmitGateRecordFailure }) => {
        const lock = new Error('vault is null');
        markSubmitGateRecordFailure(lock, 'wallet_locked');
        return new SubmitCrossingUnrecordedError('tx-1', lock, 'wallet_locked');
      },
      { errorName: 'WasmClientPoisonedError', errorBeforeSubmit: true }
    );
    expect(error).toMatchObject({ name: 'WasmClientPoisonedError' });
    expect({ locked, unrecorded }).toEqual({ locked: false, unrecorded: false });
  });

  it('guards recordOffscreenSubmitRefusal by live gate and Error, and attaches it through dispatchOffscreenWrite', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    warnSpy.mockClear();
    const { dispatchGuardianPipeline, recordOffscreenSubmitRefusal } = await loadProxy(true);
    const { SubmitCrossingUnrecordedError, isSubmitCrossingUnrecorded } = await import('../sdk/sdk-error-code');
    const { WalletStorageUnavailableError } = await import('../storage-health');
    const { markSubmitGateRecordFailure } = await import('lib/telemetry/offscreen-guardian-diagnostics');
    const { resolveTransactionErrorMessage, SUBMIT_CROSSING_UNRECORDED_ERROR } =
      await import('../transaction/constants');

    const storageErr = new WalletStorageUnavailableError();
    markSubmitGateRecordFailure(storageErr, 'storage_unavailable');
    recordOffscreenSubmitRefusal(
      'no-such-op',
      new SubmitCrossingUnrecordedError('no-such-op', storageErr, 'storage_unavailable')
    );
    expect(warnSpy).not.toHaveBeenCalled();

    let opId = '';
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
      opId = env.op_id;
      recordOffscreenSubmitRefusal(opId, 'not-an-error');
      expect(warnSpy).not.toHaveBeenCalled();
      const refusal = new SubmitCrossingUnrecordedError(opId, storageErr, 'storage_unavailable');
      recordOffscreenSubmitRefusal(opId, refusal);
      return { ok: false, op_id: opId, error: 'Wallet storage unavailable', errorBeforeSubmit: true };
    });
    const settled = dispatchGuardianPipeline(
      'acc',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array()),
      undefined,
      undefined,
      jest.fn(async () => true)
    ).catch((error: unknown) => error);
    await flush();
    fireReady();
    const error = await settled;

    expect(warnSpy).toHaveBeenCalledWith(
      `[submit-gate] op ${opId} could not record its submit, reason: storage_unavailable`,
      expect.any(SubmitCrossingUnrecordedError)
    );
    expect(isSubmitCrossingUnrecorded(error)).toBe(true);
    expect(((error as Error).cause as Error).cause).toBe(storageErr);
    expect(resolveTransactionErrorMessage(error)).toBe(SUBMIT_CROSSING_UNRECORDED_ERROR);
  });

  it('clears a prior submit refusal when a later record attempt starts on the same op', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const {
      beginOffscreenSubmitRecord,
      dispatchGuardianPipeline,
      handleOffscreenSubmitGate,
      recordOffscreenSubmitRefusal
    } = await loadProxy(true);
    const { SubmitCrossingUnrecordedError, isSubmitCrossingUnrecorded } = await import('../sdk/sdk-error-code');
    const { markSubmitGateRecordFailure } = await import('lib/telemetry/offscreen-guardian-diagnostics');
    const { isLockedError } = await import('../transaction/helper');
    const { tagLockedSignReason } = await import('../transaction/sign-callback');

    const makeLockedRefusal = (opId: string) => {
      const lock = new Error('vault is null');
      markSubmitGateRecordFailure(lock, 'wallet_locked');
      const refusal = new SubmitCrossingUnrecordedError(opId, lock, 'wallet_locked');
      tagLockedSignReason(refusal, 'locked');
      return refusal;
    };

    for (const secondOutcome of ['already_settled', 'ok'] as const) {
      const firstRefusal = makeLockedRefusal('tx-1');
      const gate = jest
        .fn<Promise<boolean>, []>()
        .mockRejectedValueOnce(firstRefusal)
        .mockResolvedValueOnce(secondOutcome === 'ok');
      fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
        const first = await handleOffscreenSubmitGate(gateReq(env.op_id));
        expect(first).toMatchObject({ ok: false, reason: 'wallet_locked' });
        const second = await handleOffscreenSubmitGate(gateReq(env.op_id));
        expect(second).toMatchObject(secondOutcome === 'ok' ? { ok: true } : { ok: false, reason: 'already_settled' });
        return { ok: false, op_id: env.op_id, error: 'later non-lock failure', errorBeforeSubmit: true };
      });
      const settled = dispatchGuardianPipeline(
        'acc',
        trBytes(),
        false,
        jest.fn(async () => new Uint8Array()),
        undefined,
        undefined,
        gate
      ).catch((error: unknown) => error);
      await flush();
      fireReady();
      const error = (await settled) as Error;
      expect(error.cause).toBeUndefined();
      expect(isLockedError(error)).toBe(false);
      expect(isSubmitCrossingUnrecorded(error)).toBe(false);
    }

    for (const secondOutcome of ['already_settled', 'ok'] as const) {
      let rejectFirst!: (reason: Error) => void;
      const gate = jest
        .fn<Promise<boolean>, []>()
        .mockImplementationOnce(
          () =>
            new Promise<boolean>((_, reject) => {
              rejectFirst = reject;
            })
        )
        .mockResolvedValueOnce(secondOutcome === 'ok');
      fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
        const firstPending = handleOffscreenSubmitGate(gateReq(env.op_id));
        const secondPending = handleOffscreenSubmitGate(gateReq(env.op_id));
        rejectFirst(makeLockedRefusal(env.op_id));
        expect(await firstPending).toMatchObject({ ok: false, reason: 'wallet_locked' });
        expect(await secondPending).toMatchObject(
          secondOutcome === 'ok' ? { ok: true } : { ok: false, reason: 'already_settled' }
        );
        return { ok: false, op_id: env.op_id, error: 'later non-lock failure', errorBeforeSubmit: true };
      });
      const settled = dispatchGuardianPipeline(
        'acc',
        trBytes(),
        false,
        jest.fn(async () => new Uint8Array()),
        undefined,
        undefined,
        gate
      ).catch((error: unknown) => error);
      await flush();
      fireReady();
      const error = (await settled) as Error;
      expect(error.cause).toBeUndefined();
      expect(isLockedError(error)).toBe(false);
      expect(isSubmitCrossingUnrecorded(error)).toBe(false);
    }

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
      const oldGen = beginOffscreenSubmitRecord(env.op_id);
      const newGen = beginOffscreenSubmitRecord(env.op_id);
      expect(oldGen).toBeDefined();
      expect(newGen).toBeDefined();
      expect(newGen).not.toBe(oldGen);
      expect(recordOffscreenSubmitRefusal(env.op_id, makeLockedRefusal(env.op_id), oldGen)).toBe(false);
      return { ok: false, op_id: env.op_id, error: 'later non-lock failure', errorBeforeSubmit: true };
    });
    const staleSettled = dispatchGuardianPipeline(
      'acc',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array()),
      undefined,
      undefined,
      jest.fn(async () => true)
    ).catch((error: unknown) => error);
    await flush();
    fireReady();
    const staleError = (await staleSettled) as Error;
    expect(staleError.cause).toBeUndefined();
    expect(isLockedError(staleError)).toBe(false);
    expect(isSubmitCrossingUnrecorded(staleError)).toBe(false);

    let opId = '';
    let recordGen: number | undefined;
    let finishOp!: (r: unknown) => void;
    let releaseWasm!: () => void;
    const settle = jest.fn();
    G.__px.getWasmOrThrow = jest.fn(
      () =>
        new Promise<void>(resolve => {
          releaseWasm = resolve;
        })
    );
    fakeChrome.runtime.sendMessage.mockImplementationOnce(
      (env: { op_id: string }) =>
        new Promise(resolve => {
          opId = env.op_id;
          recordGen = beginOffscreenSubmitRecord(opId);
          finishOp = resolve;
        })
    );
    const postTakePending = dispatchGuardianPipeline(
      'acc',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array()),
      undefined,
      undefined,
      Object.assign(
        jest.fn(async () => true),
        { settle }
      )
    );
    await flush();
    fireReady();
    await flush();
    expect(recordGen).toBeDefined();
    finishOp({ ok: true, op_id: opId, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 });
    await flush();
    expect(settle).toHaveBeenCalledTimes(1);
    expect(beginOffscreenSubmitRecord(opId)).toBeUndefined();
    expect(recordOffscreenSubmitRefusal(opId, makeLockedRefusal(opId), recordGen)).toBe(false);
    releaseWasm();
    await postTakePending;
  });

  it('clears a newer refusal when an active record opens the gate, keeps it on already_settled, and rejects a superseded recordGen', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const {
      beginOffscreenSubmitRecord,
      dispatchGuardianPipeline,
      handleOffscreenSubmitGate,
      recordOffscreenSubmitRefusal
    } = await loadProxy(true);
    const { SubmitCrossingUnrecordedError, isSubmitCrossingUnrecorded } = await import('../sdk/sdk-error-code');
    const { markSubmitGateRecordFailure } = await import('lib/telemetry/offscreen-guardian-diagnostics');
    const { isLockedError } = await import('../transaction/helper');
    const { tagLockedSignReason } = await import('../transaction/sign-callback');

    const makeLockedRefusal = (txId: string) => {
      const lock = new Error('vault is null');
      markSubmitGateRecordFailure(lock, 'wallet_locked');
      const err = new SubmitCrossingUnrecordedError(txId, lock, 'wallet_locked');
      tagLockedSignReason(err, 'locked');
      return err;
    };

    for (const firstOutcome of ['ok', 'already_settled'] as const) {
      let resolveFirst!: (allowed: boolean) => void;
      const gate = jest.fn<Promise<boolean>, []>().mockImplementationOnce(
        () =>
          new Promise<boolean>(resolve => {
            resolveFirst = resolve;
          })
      );
      fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
        const gen1 = beginOffscreenSubmitRecord(env.op_id);
        const firstPending = handleOffscreenSubmitGate(gateReq(env.op_id), gen1);
        const gen2 = beginOffscreenSubmitRecord(env.op_id);
        expect(gen1).toBeDefined();
        expect(gen2).toBeDefined();
        expect(recordOffscreenSubmitRefusal(env.op_id, makeLockedRefusal(env.op_id), gen2)).toBe(true);
        resolveFirst(firstOutcome === 'ok');
        expect(await firstPending).toMatchObject(
          firstOutcome === 'ok' ? { ok: true } : { ok: false, reason: 'already_settled' }
        );
        return { ok: false, op_id: env.op_id, error: 'later non-lock failure', errorBeforeSubmit: true };
      });
      const settled = dispatchGuardianPipeline(
        'acc',
        trBytes(),
        false,
        jest.fn(async () => new Uint8Array()),
        undefined,
        undefined,
        gate
      ).catch((error: unknown) => error);
      await flush();
      fireReady();
      const error = (await settled) as Error;
      expect(error.cause === undefined).toBe(firstOutcome === 'ok');
      expect(isLockedError(error)).toBe(firstOutcome !== 'ok');
      expect(isSubmitCrossingUnrecorded(error)).toBe(firstOutcome !== 'ok');
    }

    const supersededGate = jest.fn(async () => true);
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
      const oldGen = beginOffscreenSubmitRecord(env.op_id);
      const newGen = beginOffscreenSubmitRecord(env.op_id);
      expect(oldGen).toBeDefined();
      expect(newGen).toBeDefined();
      expect(await handleOffscreenSubmitGate(gateReq(env.op_id), oldGen)).toMatchObject({
        ok: false,
        reason: 'other'
      });
      expect(supersededGate).not.toHaveBeenCalled();
      return { ok: false, op_id: env.op_id, error: 'later non-lock failure', errorBeforeSubmit: true };
    });
    const supersededSettled = dispatchGuardianPipeline(
      'acc',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array()),
      undefined,
      undefined,
      supersededGate
    ).catch((error: unknown) => error);
    await flush();
    fireReady();
    const supersededError = (await supersededSettled) as Error;
    expect(supersededError.cause).toBeUndefined();
    expect(isLockedError(supersededError)).toBe(false);
    expect(isSubmitCrossingUnrecorded(supersededError)).toBe(false);
  });

  it('refuses an op that is no longer in flight, and never asks its gate', async () => {
    const { dispatchGuardianPipeline, handleOffscreenSubmitGate } = await loadProxy(true);
    const submitGate = jest.fn(async () => true);
    let opId = '';
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      opId = env.op_id;
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 };
    });
    const p = dispatchGuardianPipeline(
      'acc',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array()),
      undefined,
      undefined,
      submitGate
    );
    await flush();
    fireReady();
    await p;
    expect(await handleOffscreenSubmitGate(gateReq(opId))).toEqual(
      expect.objectContaining({ ok: false, reason: 'not_awaiting_submit' })
    );
    expect(await handleOffscreenSubmitGate(gateReq('never-dispatched'))).toEqual(
      expect.objectContaining({ ok: false, reason: 'not_awaiting_submit' })
    );
    expect(submitGate).not.toHaveBeenCalled();
  });

  it('retracts an open submit gate for an in-flight op and refuses retract failures (#2325)', async () => {
    const { dispatchGuardianPipeline, handleOffscreenSubmitGate } = await loadProxy(true);
    const retract = jest.fn(async () => true);
    const submitGate = Object.assign(
      jest.fn(async () => true),
      { retract }
    );
    const answers: unknown[] = [];
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      answers.push(
        await handleOffscreenSubmitGate({
          target: 'sw',
          type: 'OFFSCREEN_SUBMIT_GATE',
          op_id: env.op_id,
          action: 'retract'
        })
      );
      retract.mockResolvedValueOnce(false);
      answers.push(
        await handleOffscreenSubmitGate({
          target: 'sw',
          type: 'OFFSCREEN_SUBMIT_GATE',
          op_id: env.op_id,
          action: 'retract'
        })
      );
      retract.mockRejectedValueOnce(new Error('IndexedDB failed'));
      answers.push(
        await handleOffscreenSubmitGate({
          target: 'sw',
          type: 'OFFSCREEN_SUBMIT_GATE',
          op_id: env.op_id,
          action: 'retract'
        })
      );
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 };
    });
    const p = dispatchGuardianPipeline(
      'acc',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array()),
      undefined,
      undefined,
      submitGate
    );
    await flush();
    fireReady();
    await p;
    expect(retract).toHaveBeenCalledTimes(3);
    expect(answers).toEqual([
      { ok: true },
      expect.objectContaining({
        ok: false,
        error: expect.stringContaining('already settled'),
        reason: 'already_settled'
      }),
      expect.objectContaining({
        ok: false,
        error: expect.stringContaining('could not retract its submit: Error: IndexedDB failed'),
        reason: 'other'
      })
    ]);
  });

  it('refuses retract completion if the op leaves inFlight while retracting (#2325)', async () => {
    const { dispatchGuardianPipeline, handleOffscreenSubmitGate } = await loadProxy(true);
    let opId = '';
    let resolveRetract!: (ok: boolean) => void;
    const submitGate = Object.assign(
      jest.fn(async () => true),
      {
        retract: jest.fn(
          () =>
            new Promise<boolean>(resolve => {
              resolveRetract = resolve;
            })
        )
      }
    );
    let finishOp!: (r: unknown) => void;
    fakeChrome.runtime.sendMessage.mockImplementation(
      (env: any) =>
        new Promise(resolve => {
          opId = env.op_id;
          finishOp = resolve;
        })
    );
    const p = dispatchGuardianPipeline(
      'acc',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array()),
      undefined,
      undefined,
      submitGate
    );
    await flush();
    fireReady();
    await flush();
    const retractPending = handleOffscreenSubmitGate({
      target: 'sw',
      type: 'OFFSCREEN_SUBMIT_GATE',
      op_id: opId,
      action: 'retract'
    });
    await flush();
    finishOp({ ok: true, op_id: opId, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 });
    await p;
    resolveRetract(true);
    const resolveRetractPending = await retractPending;
    expect(resolveRetractPending).toEqual(
      expect.objectContaining({
        ok: false,
        error: expect.stringContaining('ended while retracting its submit'),
        reason: 'other'
      })
    );
  });

  it('settles submitGate synchronously on takeInFlight, tracks task, and calls failClosed if op leaves inFlight mid-record (#2325)', async () => {
    const { dispatchGuardianPipeline, handleOffscreenSubmitGate } = await loadProxy(true);
    let opId = '';
    let resolveRecord!: (ok: boolean) => void;
    let releaseFailClosed!: () => void;
    const settle = jest.fn();
    const tracked: Promise<unknown>[] = [];
    const track = jest.fn((task: Promise<unknown>) => {
      tracked.push(task);
    });
    const failClosed = jest.fn(
      () =>
        new Promise<void>(resolve => {
          releaseFailClosed = resolve;
        })
    );
    const submitGate = Object.assign(
      jest.fn(
        () =>
          new Promise<boolean>(resolve => {
            resolveRecord = resolve;
          })
      ),
      { settle, failClosed, track }
    );
    let finishOp!: (r: unknown) => void;
    fakeChrome.runtime.sendMessage.mockImplementation(
      (env: any) =>
        new Promise(resolve => {
          opId = env.op_id;
          finishOp = resolve;
        })
    );
    const p = dispatchGuardianPipeline(
      'acc',
      trBytes(),
      false,
      jest.fn(async () => new Uint8Array()),
      undefined,
      undefined,
      submitGate
    );
    await flush();
    fireReady();
    await flush();

    const recordPending = handleOffscreenSubmitGate({
      target: 'sw',
      type: 'OFFSCREEN_SUBMIT_GATE',
      op_id: opId,
      evidence: { refBlock: 4 }
    });
    expect(track).toHaveBeenCalledTimes(1);
    let trackedSettled = false;
    void tracked[0]!.then(() => {
      trackedSettled = true;
    });
    await flush();

    expect(settle).not.toHaveBeenCalled();
    finishOp({ ok: true, op_id: opId, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 });
    await p;
    expect(settle).toHaveBeenCalledTimes(1);

    resolveRecord(true);
    await flush();
    expect(failClosed).toHaveBeenCalledTimes(1);
    expect(trackedSettled).toBe(false);
    releaseFailClosed();
    expect(await recordPending).toEqual(
      expect.objectContaining({
        ok: false,
        error: expect.stringContaining('ended while recording its submit'),
        reason: 'op_ended_during_record'
      })
    );
    await tracked[0];
    expect(trackedSettled).toBe(true);
  });

  it('refuses action retract when the op gate has no retract handler (#2325)', async () => {
    const { midenClientProxy, handleOffscreenSubmitGate } = await loadProxy(true);
    const submitGate = jest.fn(async () => true);
    let answer: unknown;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      answer = await handleOffscreenSubmitGate({
        target: 'sw',
        type: 'OFFSCREEN_SUBMIT_GATE',
        op_id: env.op_id,
        action: 'retract'
      });
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 };
    });
    const p = midenClientProxy.newTransaction(
      'mtst1qacc',
      new Uint8Array([1]),
      false,
      jest.fn(async () => new Uint8Array()),
      jest.fn(async () => {}),
      submitGate
    );
    await flush();
    fireReady();
    await p;
    expect(submitGate).not.toHaveBeenCalled();
    expect(answer).toEqual(
      expect.objectContaining({
        ok: false,
        error: expect.stringContaining('does not support retracting'),
        reason: 'retract_unsupported'
      })
    );
  });
});

// The single-key send, swap and custom writes take the same gate (#1081): the call names it, so the offscreen leaf asks
// it for its 'submitting' stamp and submits only once the crossing is recorded.
describe('MidenClientProxy - the single-key writes submit gate (#1081)', () => {
  const gateReq = (op_id: string, evidence?: unknown) =>
    ({ target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id, evidence }) as never;
  // Called by name, since the gate is the argument after the stage callback this suite is about.
  const callWrite = (proxy: object, method: string, args: unknown[]): Promise<unknown> => {
    const write: unknown = Reflect.get(proxy, method);
    if (typeof write !== 'function') throw new Error(`midenClientProxy.${method} is missing`);
    return Promise.resolve(Reflect.apply(write, proxy, args));
  };
  const signer = () => jest.fn(async () => new Uint8Array());
  const writes: Array<[string, (onStage: unknown, gate?: unknown) => unknown[]]> = [
    ['sendTransaction', (onStage, gate) => [sendTx(), signer(), onStage, gate]],
    ['swapTransaction', (onStage, gate) => [swapTx(), signer(), onStage, gate]],
    ['newTransaction', (onStage, gate) => ['mtst1qacc', new Uint8Array([1]), false, signer(), onStage, gate]]
  ];

  it.each(writes)('flag ON → %s opens its gate for its op, named on the call', async (method, argsOf) => {
    const { midenClientProxy, handleOffscreenSubmitGate } = await loadProxy(true);
    const submitGate = jest.fn(async () => true);
    let answer: unknown;
    let envelope: any;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      envelope = env;
      answer = await handleOffscreenSubmitGate(gateReq(env.op_id, { refBlock: 4 }));
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 };
    });
    const p = callWrite(
      midenClientProxy,
      method,
      argsOf(
        jest.fn(async () => {}),
        submitGate
      )
    );
    await flush();
    fireReady();
    await p;
    expect(answer).toEqual({ ok: true });
    expect(submitGate).toHaveBeenCalledWith({ refBlock: 4 });
    expect(envelope).toMatchObject({ method, submitGated: true });
  });

  it.each(writes)('flag ON → %s called without a gate names none, and its op refuses one', async (method, argsOf) => {
    const { midenClientProxy, handleOffscreenSubmitGate } = await loadProxy(true);
    let answer: unknown;
    let envelope: any;
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => {
      envelope = env;
      answer = await handleOffscreenSubmitGate(gateReq(env.op_id));
      return { ok: true, op_id: env.op_id, resultB64: Buffer.from([1]).toString('base64'), durationMs: 1 };
    });
    const p = callWrite(midenClientProxy, method, argsOf(jest.fn(async () => {})));
    await flush();
    fireReady();
    await p;
    expect(answer).toEqual(expect.objectContaining({ ok: false }));
    expect(envelope.method).toBe(method);
    expect(envelope).not.toHaveProperty('submitGated');
  });

  // Inline, a send or swap leaf awaits the stamp itself before its submit, so the gate has nothing to add. An inline
  // newTransaction asks its gate in place of the 'submitting' stamp instead, since a reviewed bridge source's caller
  // reads whether the gate opened (see 'the inline newTransaction waits for the same gate').
  it('flag OFF → an inline send or swap gets its stage callback as before and the gate is never asked', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const onStage = jest.fn(async () => {});
    const submitGate = jest.fn(async () => true);
    const send = sendTx();
    const swap = swapTx();

    await callWrite(midenClientProxy, 'sendTransaction', [send, signer(), onStage, submitGate]);
    await callWrite(midenClientProxy, 'swapTransaction', [swap, signer(), onStage, submitGate]);

    expect(G.__px.inlineSendTransaction).toHaveBeenCalledWith(send, onStage);
    expect(G.__px.inlineSwapTransaction).toHaveBeenCalledWith(swap, onStage, expect.objectContaining({ baseFee: 7n }));
    expect(submitGate).not.toHaveBeenCalled();
  });

  it('flag OFF → an inline newTransaction stamps its other stages and asks the gate for its submit', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const onStage = jest.fn(async () => {});
    const submitGate = jest.fn(async () => true);
    G.__px.inlineNewTransaction.mockImplementation(
      async (
        _account: string,
        _bytes: Uint8Array,
        _delegated: boolean,
        stage?: (s: 'proving' | 'submitting', detail?: { evidence: { refBlock: number } }) => void | Promise<void>
      ) => {
        await stage?.('proving');
        await stage?.('submitting', { evidence: { refBlock: 4 } });
        return { __inlineNewResult: true };
      }
    );

    await callWrite(midenClientProxy, 'newTransaction', [
      'mtst1qacc',
      new Uint8Array([1]),
      true,
      signer(),
      onStage,
      submitGate
    ]);

    expect(onStage).toHaveBeenCalledWith('proving', undefined);
    expect(onStage).not.toHaveBeenCalledWith('submitting', expect.anything());
    expect(submitGate).toHaveBeenCalledWith({ refBlock: 4 });
  });
});

describe('MidenClientProxy - the endpoint state on every offscreen message (#1482)', () => {
  const customOverride = async () => {
    const { buildDefaultOverrideFor } = await import('lib/miden-chain/effective-endpoints');
    const { MIDEN_NETWORK_NAME } = await import('lib/miden-chain/networks-config');
    return {
      ...buildDefaultOverrideFor(MIDEN_NETWORK_NAME.DEVNET),
      rpcUrl: 'https://custom.example/rpc',
      feeFaucetId: '0xfee'
    };
  };

  it('attaches the state as it is when the message is sent, to a read and to a write', async () => {
    const { midenClientProxy, __test } = await loadProxy(true);
    const { applyEndpointOverride } = await import('lib/miden-chain/effective-endpoints');
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));

    const read = midenClientProxy.getAccount('acc');
    await flush();
    // Saved while the document was still opening: the read goes out on the saved network.
    const override = await customOverride();
    await applyEndpointOverride(override);
    fireReady();
    await read;
    const { promise } = __test.dispatchCritical('sendTransaction', [{}], __test.writeDeadlineMs());
    await promise;

    const envelopes = fakeChrome.runtime.sendMessage.mock.calls.map(([env]: [any]) => env);
    expect(envelopes.map((env: any) => env.method)).toEqual(['getAccount', 'sendTransaction']);
    for (const env of envelopes) {
      expect(env.endpoints).toEqual({ override, feeFaucetId: '0xfee' });
    }
  });

  // The `miden-sync` alarm can reach a call before start() has loaded the override (#1482).
  it('sends no call until the realm has loaded its own override, then sends that override', async () => {
    const { midenClientProxy } = await loadProxy(true, { overridesLoaded: false });
    const endpoints = await import('lib/miden-chain/effective-endpoints');
    const { getStorageProvider } = await import('lib/platform/storage-adapter');
    const { MIDEN_NETWORK_NAME } = await import('lib/miden-chain/networks-config');
    const stored = endpoints.buildNetworkChoiceOverride(MIDEN_NETWORK_NAME.MAINNET);
    await getStorageProvider().set({ [endpoints.ENDPOINT_OVERRIDE_STORAGE_KEY]: stored });
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: any) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));
    const calls = () =>
      fakeChrome.runtime.sendMessage.mock.calls
        .map(([env]: [any]) => env)
        .filter((env: any) => env?.type === 'OFFSCREEN_CALL');

    const read = midenClientProxy.getAccount('acc');
    await flush();
    fireReady();
    await flush();
    expect(calls()).toHaveLength(0);

    await endpoints.loadEndpointOverrides();
    await read;
    expect(calls()).toHaveLength(1);
    expect(calls()[0].endpoints.override).toEqual(stored);
  });

  it('sends no reload until the realm has loaded its own override, then sends the loaded state', async () => {
    docExists = true;
    const { reloadOffscreenEndpointOverrides } = await loadProxy(true, { overridesLoaded: false });
    const endpoints = await import('lib/miden-chain/effective-endpoints');
    const { getStorageProvider } = await import('lib/platform/storage-adapter');
    const stored = await customOverride();
    await getStorageProvider().set({ [endpoints.ENDPOINT_OVERRIDE_STORAGE_KEY]: stored });
    fakeChrome.runtime.sendMessage.mockImplementation(async () => ({ ok: true }));

    const reload = reloadOffscreenEndpointOverrides();
    await flush();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();

    await endpoints.loadEndpointOverrides();
    await expect(reload).resolves.toBe(true);
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledWith({
      target: 'offscreen',
      type: 'OFFSCREEN_RELOAD_ENDPOINTS',
      endpoints: { override: stored, feeFaucetId: '0xfee' },
      recoveryUsesCedarStore: null,
      recoveryPinEpoch: 1,
      recoveryPinSource: expect.any(String)
    });
  });

  it('sends the state with the reload, so a live document switches without reading storage', async () => {
    docExists = true;
    const { reloadOffscreenEndpointOverrides } = await loadProxy(true);
    const { applyEndpointOverride } = await import('lib/miden-chain/effective-endpoints');
    const override = await customOverride();
    await applyEndpointOverride(override);
    fakeChrome.runtime.sendMessage.mockImplementation(async () => ({ ok: true }));

    await expect(reloadOffscreenEndpointOverrides()).resolves.toBe(true);
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledWith({
      target: 'offscreen',
      type: 'OFFSCREEN_RELOAD_ENDPOINTS',
      endpoints: { override, feeFaucetId: '0xfee' },
      recoveryUsesCedarStore: null,
      recoveryPinEpoch: 1,
      recoveryPinSource: expect.any(String)
    });
  });
});

describe('MidenClientProxy — reloadOffscreenEndpointOverrides', () => {
  it('flag OFF → no-op even with a document open (the SW client is the one that talks to the node)', async () => {
    // A doc CAN exist flag-off (the offscreen prover uses one), so the flag is the
    // only thing that may keep the message from being sent here.
    docExists = true;
    const { reloadOffscreenEndpointOverrides } = await loadProxy(false);
    await expect(reloadOffscreenEndpointOverrides()).resolves.toBe(false);
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
    expect(fakeChrome.offscreen.createDocument).not.toHaveBeenCalled();
  });

  it('flag ON but no chrome.offscreen API → no-op (Firefox/Safari have no offscreen realm)', async () => {
    installChromeMock({ withOffscreen: false });
    const { reloadOffscreenEndpointOverrides } = await loadProxy(true);
    await expect(reloadOffscreenEndpointOverrides()).resolves.toBe(false);
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON but NO document open → no-op, and does NOT create one (a later doc gets the state with its first call)', async () => {
    const { reloadOffscreenEndpointOverrides } = await loadProxy(true);
    await expect(reloadOffscreenEndpointOverrides()).resolves.toBe(false);
    expect(fakeChrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('flag ON with a document open → sends OFFSCREEN_RELOAD_ENDPOINTS and reports the ack', async () => {
    docExists = true;
    const { reloadOffscreenEndpointOverrides } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async () => ({ ok: true }));

    await expect(reloadOffscreenEndpointOverrides()).resolves.toBe(true);

    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledWith({
      target: 'offscreen',
      type: 'OFFSCREEN_RELOAD_ENDPOINTS',
      endpoints: { override: null, feeFaucetId: undefined },
      recoveryUsesCedarStore: null,
      recoveryPinEpoch: 1,
      recoveryPinSource: expect.any(String)
    });
    // Reuses the document it found — never respawns the realm.
    expect(fakeChrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
  });

  it('reports false when the offscreen realm answers ok:false', async () => {
    docExists = true;
    const { reloadOffscreenEndpointOverrides } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async () => ({ ok: false, error: 'storage exploded' }));
    await expect(reloadOffscreenEndpointOverrides()).resolves.toBe(false);
  });

  it('passes the exact SDK store selected by recovery even when it is the default', async () => {
    docExists = true;
    const { reloadOffscreenEndpointOverrides } = await loadProxy(true);
    const { getEffectiveRpcUrl } = await import('lib/miden-chain/effective-endpoints');
    fakeChrome.runtime.sendMessage.mockResolvedValue({ ok: true });

    await expect(
      reloadOffscreenEndpointOverrides({ rpcUrl: getEffectiveRpcUrl(), usesCedarStore: false })
    ).resolves.toBe(true);

    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledWith({
      target: 'offscreen',
      type: 'OFFSCREEN_RELOAD_ENDPOINTS',
      endpoints: { override: null, feeFaucetId: undefined },
      recoveryUsesCedarStore: false,
      recoveryPinEpoch: 1,
      recoveryPinSource: expect.any(String)
    });
  });

  it('requires a still-open offscreen document to acknowledge recovery', async () => {
    docExists = true;
    const { reloadOffscreenEndpointOverrides } = await loadProxy(true);
    const { getEffectiveRpcUrl } = await import('lib/miden-chain/effective-endpoints');
    const recoveryStore = { rpcUrl: getEffectiveRpcUrl(), usesCedarStore: false };
    fakeChrome.runtime.sendMessage.mockResolvedValueOnce({ ok: false });

    await expect(reloadOffscreenEndpointOverrides(recoveryStore)).rejects.toThrow(
      'Offscreen SDK did not adopt the wallet recovery store'
    );

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async () => {
      docExists = false;
      throw new Error('document closed');
    });
    await expect(reloadOffscreenEndpointOverrides(recoveryStore)).resolves.toBe(false);
  });

  it('refuses a recovery selection when another RPC becomes effective while waiting', async () => {
    docExists = true;
    const { midenClientProxy, reloadOffscreenEndpointOverrides } = await loadProxy(true, { overridesLoaded: false });
    const endpoints = await import('lib/miden-chain/effective-endpoints');
    const { getStorageProvider } = await import('lib/platform/storage-adapter');
    const { MIDEN_NETWORK_NAME } = await import('lib/miden-chain/networks-config');
    const originalRpcUrl = endpoints.getEffectiveRpcUrl();
    const stored = {
      ...endpoints.buildDefaultOverrideFor(MIDEN_NETWORK_NAME.DEVNET),
      rpcUrl: 'https://replacement.invalid'
    };
    await getStorageProvider().set({ [endpoints.ENDPOINT_OVERRIDE_STORAGE_KEY]: stored });
    const recoveryStore = { rpcUrl: originalRpcUrl, usesCedarStore: true };
    const reload = reloadOffscreenEndpointOverrides(recoveryStore);

    await flush();

    await Promise.all([
      endpoints.loadEndpointOverrides(),
      expect(reload).rejects.toThrow('Wallet storage unavailable')
    ]);
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();

    // Switching back to originalRpcUrl must not resurrect the rejected pin.
    await getStorageProvider().set({ [endpoints.ENDPOINT_OVERRIDE_STORAGE_KEY]: null });
    await endpoints.loadEndpointOverrides();
    expect(endpoints.getEffectiveRpcUrl()).toBe(originalRpcUrl);
    fakeChrome.runtime.sendMessage.mockImplementationOnce(
      async (env: { op_id: string; recoveryUsesCedarStore?: boolean }) => {
        expect(env.recoveryUsesCedarStore).toBeUndefined();
        return {
          ok: true,
          op_id: env.op_id,
          resultB64: Buffer.from(JSON.stringify({ files: [], consumed: [], nextCursor: null })).toString('base64'),
          durationMs: 1
        };
      }
    );
    const callPromise = midenClientProxy.listRecoveryNoteFilesPage({
      after: null,
      retainedIdentities: [],
      quarantinedIds: [],
      quarantinedCommitments: []
    });
    await flush();
    fireReady();
    await expect(callPromise).resolves.toEqual({ files: [], consumed: [], nextCursor: null });
  });

  it('does not mutate pinnedRecoveryStore when offscreen mode is disabled', async () => {
    docExists = true;
    const { reloadOffscreenEndpointOverrides } = await loadProxy(false);
    const endpoints = await import('lib/miden-chain/effective-endpoints');
    await expect(
      reloadOffscreenEndpointOverrides({ rpcUrl: endpoints.getEffectiveRpcUrl(), usesCedarStore: true })
    ).resolves.toBe(false);
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('resolves false instead of throwing when the doc is reaped between the check and the send', async () => {
    docExists = true;
    const { reloadOffscreenEndpointOverrides } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockRejectedValue(new Error('message port closed'));
    // Must not reject: the replacement document gets the state with its first call,
    // so the caller (the RELOAD_ENDPOINT_OVERRIDES handler) has nothing to recover.
    await expect(reloadOffscreenEndpointOverrides()).resolves.toBe(false);
  });

  it('never tears down the realm — an in-flight critical write survives the reload', async () => {
    const { __test, reloadOffscreenEndpointOverrides } = await loadProxy(true);
    // The write never answers; only the reload does.
    fakeChrome.runtime.sendMessage.mockImplementation((env: any) =>
      env?.type === 'OFFSCREEN_RELOAD_ENDPOINTS' ? Promise.resolve({ ok: true }) : new Promise(() => {})
    );

    const { op_id, promise } = __test.dispatchCritical('sendTransaction', [{}], __test.writeDeadlineMs());
    void promise.catch(() => {});
    await flush();
    fireReady(); // ensureOffscreenDocument resolves → the doc is now open
    await flush();
    expect(__test.inFlightSize()).toBe(1);

    await expect(reloadOffscreenEndpointOverrides()).resolves.toBe(true);

    // This is the whole reason it is a message and not forceCloseOffscreenDocument():
    // no close, and the value-moving op is still in flight rather than aborted.
    expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
    expect(__test.inFlightSize()).toBe(1);
    expect(__test.inFlightOpIds()).toEqual([op_id]);
  });
});

describe('the errorBeforeSubmit tag across the bus (#1081)', () => {
  it('rebuilds a tagged reply as a tagged error, and an untagged one untagged', async () => {
    const { __test } = await loadProxy(true);
    const { hasErrorBeforeSubmit } = await import('lib/miden/sdk/sdk-error-code');
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: any) => ({
      ok: false,
      op_id: env.op_id,
      error: 'pre',
      errorBeforeSubmit: true
    }));
    const tagged = __test.dispatchCritical('sendTransaction', [{}], null).promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(hasErrorBeforeSubmit(await tagged)).toBe(true);
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: any) => ({
      ok: false,
      op_id: env.op_id,
      error: 'post'
    }));
    const untagged = __test.dispatchCritical('sendTransaction', [{}], null).promise.catch((e: unknown) => e);
    await flush();
    expect(hasErrorBeforeSubmit(await untagged)).toBe(false);
  });

  it('rebuilds a stale proof as its class, tagged, so the row keeps its copy (#2060)', async () => {
    const { __test } = await loadProxy(true);
    const { hasErrorBeforeSubmit } = await import('lib/miden/sdk/sdk-error-code');
    const { isStaleProofError } = await import('lib/miden/guardian/proof-freshness');
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: any) => ({
      ok: false,
      op_id: env.op_id,
      error: 'stale',
      errorName: 'StaleProofError'
    }));
    const failed = __test.dispatchCritical('sendTransaction', [{}], null).promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    const error = await failed;
    expect(isStaleProofError(error)).toBe(true);
    expect(hasErrorBeforeSubmit(error)).toBe(true);
  });

  it('rebuilds ProofFreshnessUnknownError as its class, tagged, so the row keeps its copy (#2193)', async () => {
    const { __test } = await loadProxy(true);
    const { hasErrorBeforeSubmit } = await import('lib/miden/sdk/sdk-error-code');
    const { isProofFreshnessUnknownError } = await import('lib/miden/guardian/proof-freshness');
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: any) => ({
      ok: false,
      op_id: env.op_id,
      error: 'tip unknown',
      errorName: 'ProofFreshnessUnknownError'
    }));
    const failed = __test.dispatchCritical('sendTransaction', [{}], null).promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    const error = await failed;
    expect(isProofFreshnessUnknownError(error)).toBe(true);
    expect((error as Error).message).toBe('tip unknown');
    expect(hasErrorBeforeSubmit(error)).toBe(true);
  });

  it('forwards closed proof-freshness diagnostics on guardianPipeline only and rejects malformed IPC payloads', async () => {
    const { __test } = await loadProxy(true);
    const { snapshotProofFreshnessUnknown, snapshotStaleProof } =
      await import('lib/telemetry/proof-freshness-diagnostics');
    const validUnknown = {
      proofFreshnessReason: 'rejected',
      proofFreshnessPhase: 'after_gate',
      proofFreshnessAttempts: '2',
      proofFreshnessErrorClass: 'unsettled_read_cap'
    };
    const validStale = {
      staleProofReason: 'budget_exceeded',
      staleProofPhase: 'before_gate',
      staleProofReexecutions: '1',
      staleProofPace: 'over_48s'
    };
    const validStaleWithDetails = {
      ...validStale,
      staleProofPassProver: 'local_forced',
      staleProofFallbackReason: 'timeout',
      staleProofDominantLeg: 'prove_local',
      staleProofPriorPhase: 'before_gate'
    };

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'stale',
      errorName: 'StaleProofError',
      errorStaleProof: validStaleWithDetails
    }));
    const detailedStaleP = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotStaleProof(await detailedStaleP)).toEqual(validStaleWithDetails);

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'stale',
      errorName: 'StaleProofError',
      errorStaleProof: {
        ...validStale,
        staleProofPassProver: 'delegated_fallback',
        staleProofFallbackReason: 'none',
        staleProofDominantLeg: 'prove_local',
        staleProofPriorPhase: 'before_gate'
      }
    }));
    const badStaleDetailsP = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotStaleProof(await badStaleDetailsP)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'tip unknown',
      errorName: 'ProofFreshnessUnknownError',
      errorProofFreshnessUnknown: validUnknown
    }));
    const unknownP = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotProofFreshnessUnknown(await unknownP)).toEqual(validUnknown);

    const validSilentUnknown = {
      proofFreshnessReason: 'timeout_silent',
      proofFreshnessPhase: 'before_gate',
      proofFreshnessAttempts: '1',
      proofFreshnessErrorClass: 'none',
      proofFreshnessTimeoutPath: 'timer_fired',
      proofFreshnessElapsedBucket: '3_to_5s',
      proofFreshnessReexecution: '0',
      proofFreshnessUnsettledTipReads: '1'
    };
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'tip unknown',
      errorName: 'ProofFreshnessUnknownError',
      errorProofFreshnessUnknown: validSilentUnknown
    }));
    const silentUnknownP = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotProofFreshnessUnknown(await silentUnknownP)).toEqual(validSilentUnknown);

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'tip unknown',
      errorName: 'ProofFreshnessUnknownError',
      errorProofFreshnessUnknown: { ...validSilentUnknown, proofFreshnessElapsedBucket: 'invalid' }
    }));
    const badSilentUnknownP = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotProofFreshnessUnknown(await badSilentUnknownP)).toBeUndefined();

    const validTimeoutAfterUnknown = {
      proofFreshnessReason: 'timeout_after_error',
      proofFreshnessPhase: 'before_gate',
      proofFreshnessAttempts: '2',
      proofFreshnessErrorClass: 'timeout',
      proofFreshnessFirstErrorClass: 'network',
      proofFreshnessTimeoutPath: 'retry_rejected_past_bound',
      proofFreshnessElapsedBucket: '5_to_15s',
      proofFreshnessReexecution: '0',
      proofFreshnessUnsettledTipReads: '1'
    };
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'tip unknown',
      errorName: 'ProofFreshnessUnknownError',
      errorProofFreshnessUnknown: validTimeoutAfterUnknown
    }));
    const timeoutAfterP = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotProofFreshnessUnknown(await timeoutAfterP)).toEqual(validTimeoutAfterUnknown);

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'tip unknown',
      errorName: 'ProofFreshnessUnknownError',
      errorProofFreshnessUnknown: {
        ...validTimeoutAfterUnknown,
        proofFreshnessFirstErrorClass: 'timeout',
        proofFreshnessTimeoutPath: 'timer_fired'
      }
    }));
    const badTimeoutAfterP = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotProofFreshnessUnknown(await badTimeoutAfterP)).toBeUndefined();

    const { proofFreshnessFirstErrorClass: _omitFirstClass, ...validTimeoutAfterTimer } = {
      ...validTimeoutAfterUnknown,
      proofFreshnessTimeoutPath: 'timer_fired'
    };
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'tip unknown',
      errorName: 'ProofFreshnessUnknownError',
      errorProofFreshnessUnknown: validTimeoutAfterTimer
    }));
    const timeoutAfterTimerP = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotProofFreshnessUnknown(await timeoutAfterTimerP)).toEqual(validTimeoutAfterTimer);

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'stale',
      errorName: 'StaleProofError',
      errorStaleProof: validStale
    }));
    const staleP = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotStaleProof(await staleP)).toEqual(validStale);

    // Wrong method, mismatched errorName, invalid enum, accessor getter, inherited prop, mismatched op_id are ignored.
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'stale',
      errorName: 'StaleProofError',
      errorStaleProof: validStale
    }));
    const wrongMethod = __test.dispatchCritical('sendTransaction', [{}], null).promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotStaleProof(await wrongMethod)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'stale',
      errorName: 'StaleProofError',
      errorProofFreshnessUnknown: validUnknown
    }));
    const crossField = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotProofFreshnessUnknown(await crossField)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'tip unknown',
      errorName: 'ProofFreshnessUnknownError',
      errorStaleProof: validStale
    }));
    const reverseCrossField = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    const reverseErr = await reverseCrossField;
    expect(snapshotStaleProof(reverseErr)).toBeUndefined();
    expect(snapshotProofFreshnessUnknown(reverseErr)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'plain error',
      errorStaleProof: validStale
    }));
    const plainErrResp = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotStaleProof(await plainErrResp)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'tip unknown',
      errorName: 'ProofFreshnessUnknownError',
      errorProofFreshnessUnknown: {
        ...validUnknown,
        proofFreshnessReason: 'timeout_silent',
        proofFreshnessErrorClass: 'none'
      }
    }));
    const silentAttempt2 = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotProofFreshnessUnknown(await silentAttempt2)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'stale',
      errorName: 'StaleProofError',
      errorStaleProof: { ...validStale, staleProofReason: 'retract_failed', staleProofPhase: 'before_gate' }
    }));
    const badStaleTuple = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotStaleProof(await badStaleTuple)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'tip unknown',
      errorName: 'ProofFreshnessUnknownError',
      errorProofFreshnessUnknown: { ...validUnknown, proofFreshnessErrorClass: 'raw text' }
    }));
    const invalidEnum = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotProofFreshnessUnknown(await invalidEnum)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
      const response = {
        ok: false,
        op_id: env.op_id,
        error: 'stale',
        errorName: 'StaleProofError'
      };
      Object.defineProperty(response, 'errorStaleProof', {
        enumerable: true,
        get: () => validStale
      });
      return response;
    });
    const getterResp = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotStaleProof(await getterResp)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) =>
      Object.assign(Object.create({ errorStaleProof: validStale }), {
        ok: false,
        op_id: env.op_id,
        error: 'stale',
        errorName: 'StaleProofError'
      })
    );
    const inheritedResp = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotStaleProof(await inheritedResp)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async () => ({
      ok: false,
      op_id: 'other-op',
      error: 'stale',
      errorName: 'StaleProofError',
      errorStaleProof: validStale
    }));
    const wrongOp = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotStaleProof(await wrongOp)).toBeUndefined();

    // Symmetric IPC hardening checks for errorProofFreshnessUnknown and throwing getters on both branches.
    const unknownCases: Array<{
      method: string;
      build: (op_id: string) => Record<string, unknown>;
    }> = [
      {
        method: 'sendTransaction',
        build: op_id => ({
          ok: false,
          op_id,
          error: 'tip unknown',
          errorName: 'ProofFreshnessUnknownError',
          errorProofFreshnessUnknown: validUnknown
        })
      },
      {
        method: 'guardianPipeline',
        build: op_id => ({ ok: false, op_id, error: 'plain error', errorProofFreshnessUnknown: validUnknown })
      },
      {
        method: 'guardianPipeline',
        build: op_id => {
          const response = { ok: false, op_id, error: 'tip unknown', errorName: 'ProofFreshnessUnknownError' };
          Object.defineProperty(response, 'errorProofFreshnessUnknown', { enumerable: true, get: () => validUnknown });
          return response;
        }
      },
      {
        method: 'guardianPipeline',
        build: op_id => {
          const response = { ok: false, op_id, error: 'tip unknown', errorName: 'ProofFreshnessUnknownError' };
          Object.defineProperty(response, 'errorProofFreshnessUnknown', {
            enumerable: true,
            get: () => {
              throw new Error('getter boom');
            }
          });
          return response;
        }
      },
      {
        method: 'guardianPipeline',
        build: op_id =>
          Object.assign(Object.create({ errorProofFreshnessUnknown: validUnknown }), {
            ok: false,
            op_id,
            error: 'tip unknown',
            errorName: 'ProofFreshnessUnknownError'
          })
      },
      {
        method: 'guardianPipeline',
        build: () => ({
          ok: false,
          op_id: 'other-op',
          error: 'tip unknown',
          errorName: 'ProofFreshnessUnknownError',
          errorProofFreshnessUnknown: validUnknown
        })
      }
    ];
    for (const { method, build } of unknownCases) {
      fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => build(env.op_id));
      const p = __test
        .dispatchCritical(method, method === 'sendTransaction' ? [{}] : ['acct', new Uint8Array([1])], null)
        .promise.catch((e: unknown) => e);
      await flush();
      fireReady();
      expect(snapshotProofFreshnessUnknown(await p)).toBeUndefined();
    }

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
      const response = { ok: false, op_id: env.op_id, error: 'stale', errorName: 'StaleProofError' };
      Object.defineProperty(response, 'errorStaleProof', {
        enumerable: true,
        get: () => {
          throw new Error('getter boom');
        }
      });
      return response;
    });
    const staleThrowGetter = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotStaleProof(await staleThrowGetter)).toBeUndefined();
  });

  it('forwards closed errorVaultShortfall on allowed methods only and rejects malformed IPC payloads', async () => {
    const { __test } = await loadProxy(true);
    const { snapshotVaultShortfall } = await import('lib/telemetry/vault-shortfall-diagnostics');
    const valid = {
      vaultShortfallKind: 'fee_asset',
      vaultBalanceState: 'below_base_fee',
      hasPendingSend: 'unavailable',
      consumeNoteCount: 'not_applicable'
    };

    for (const method of [
      'consumeNoteId',
      'sendTransaction',
      'swapTransaction',
      'newTransaction',
      'guardianPipeline'
    ] as const) {
      fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
        ok: false,
        op_id: env.op_id,
        error: 'assertion failed with error code: 644413868907058392',
        errorVaultShortfall: valid
      }));
      const p = __test
        .dispatchCritical(method, method === 'sendTransaction' ? [{}] : ['acct', new Uint8Array([1])], null)
        .promise.catch((e: unknown) => e);
      await flush();
      fireReady();
      expect(snapshotVaultShortfall(await p)).toEqual(valid);
    }

    // A marker near offset 4075 must survive the "Offscreen call '<method>' failed: " prefix.
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: `${'x'.repeat(4075)}644413868907058392`,
      errorVaultShortfall: valid
    }));
    const nearLimitPromise = __test
      .dispatchCritical('guardianPipeline', ['acct', new Uint8Array([1])], null)
      .promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotVaultShortfall(await nearLimitPromise)).toEqual(valid);

    // Offscreen vault-shortfall methods forward the SW's feeConfig snapshot on the request envelope.
    let sentEnvelope: Record<string, unknown> | undefined;
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: Record<string, unknown>) => {
      sentEnvelope = env;
      return { ok: false, op_id: env.op_id, error: 'unrelated' };
    });
    const envPromise = __test.dispatchCritical('sendTransaction', [{}], null).promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    await envPromise;
    expect(sentEnvelope?.feeConfig).toEqual({
      scope: expect.any(String),
      feeFaucetId: null,
      nativeAssetId: null,
      verificationBaseFee: null
    });

    const rejectedCases: Array<{ method: string; build: (op_id: string) => Record<string, unknown> }> = [
      {
        method: 'getAccount',
        build: op_id => ({
          ok: false,
          op_id,
          error: 'assertion failed with error code: 644413868907058392',
          errorVaultShortfall: valid
        })
      },
      {
        method: 'guardianPipeline',
        build: op_id => ({
          ok: false,
          op_id,
          error: 'unrelated failure',
          errorVaultShortfall: valid
        })
      },
      {
        method: 'guardianPipeline',
        build: () => ({
          ok: false,
          op_id: 'other-op',
          error: 'assertion failed with error code: 644413868907058392',
          errorVaultShortfall: valid
        })
      },
      {
        method: 'guardianPipeline',
        build: op_id => ({
          ok: false,
          op_id,
          error: 'assertion failed with error code: 644413868907058392',
          errorVaultShortfall: { ...valid, vaultBalanceState: 'sufficient_reserve' }
        })
      },
      {
        method: 'guardianPipeline',
        build: op_id => {
          const response = {
            ok: false,
            op_id,
            error: 'assertion failed with error code: 644413868907058392'
          };
          Object.defineProperty(response, 'errorVaultShortfall', { enumerable: true, get: () => valid });
          return response;
        }
      },
      {
        method: 'guardianPipeline',
        build: op_id =>
          Object.assign(Object.create({ errorVaultShortfall: valid }), {
            ok: false,
            op_id,
            error: 'assertion failed with error code: 644413868907058392'
          })
      },
      {
        method: 'guardianPipeline',
        build: op_id => {
          const response = {
            ok: false,
            op_id,
            error: 'assertion failed with error code: 644413868907058392'
          };
          Object.defineProperty(response, 'errorVaultShortfall', {
            enumerable: true,
            get: () => {
              throw new Error('getter boom');
            }
          });
          return response;
        }
      }
    ];
    for (const { method, build } of rejectedCases) {
      fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => build(env.op_id));
      const p = __test.dispatchCritical(method, ['acct', new Uint8Array([1])], null).promise.catch((e: unknown) => e);
      await flush();
      fireReady();
      expect(snapshotVaultShortfall(await p)).toBeUndefined();
    }
  });

  it('observes vault shortfalls inline on consumeNoteId, sendTransaction, swapTransaction, and newTransaction', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const { snapshotVaultShortfall } = await import('lib/telemetry/vault-shortfall-diagnostics');
    const makeErr = () => new Error('assertion failed with error code: 644413868907058392');
    const client = {
      consumeNoteId: jest.fn(async () => {
        throw makeErr();
      }),
      sendTransaction: jest.fn(async () => {
        throw makeErr();
      }),
      swapTransaction: jest.fn(async () => {
        throw makeErr();
      }),
      newTransaction: jest.fn(async () => {
        throw makeErr();
      }),
      client: {
        accounts: {
          get: jest.fn(async () => null)
        }
      }
    };
    G.__px.getMidenClient.mockResolvedValue(client);
    G.__px.readSwapFeeContext.mockResolvedValueOnce({
      scope: 'testnet|default',
      nativeAssetId: 'mtst1native',
      feeFaucetId: null,
      baseFee: 100n
    });
    const sign = jest.fn(async () => new Uint8Array());

    const consumeErr = await midenClientProxy
      .consumeNoteId({ accountId: 'acct', noteId: 'n1', noteIds: ['n1', 'n2'] } as never, sign)
      .catch((e: unknown) => e);
    expect(snapshotVaultShortfall(consumeErr)).toEqual({
      vaultShortfallKind: 'unavailable',
      vaultBalanceState: 'account_missing',
      hasPendingSend: 'unavailable',
      consumeNoteCount: 'multiple'
    });

    const sendErr = await midenClientProxy
      .sendTransaction({ accountId: 'acct', faucetId: 'mtst1tok', amount: 10n } as never, sign)
      .catch((e: unknown) => e);
    expect(snapshotVaultShortfall(sendErr)).toEqual({
      vaultShortfallKind: 'unavailable',
      vaultBalanceState: 'account_missing',
      hasPendingSend: 'unavailable',
      consumeNoteCount: 'not_applicable'
    });

    const swapErr = await midenClientProxy
      .swapTransaction(
        {
          accountId: 'acct',
          faucetId: 'mtst1tok',
          amount: 10n,
          extraInputs: { requestedFaucetId: 'mtst1req', requestedAmount: 5n }
        } as never,
        sign
      )
      .catch((e: unknown) => e);
    expect(snapshotVaultShortfall(swapErr)).toEqual({
      vaultShortfallKind: 'unavailable',
      vaultBalanceState: 'account_missing',
      hasPendingSend: 'unavailable',
      consumeNoteCount: 'not_applicable'
    });

    const newTxErr = await midenClientProxy
      .newTransaction('acct', new Uint8Array([1]), false, sign)
      .catch((e: unknown) => e);
    expect(snapshotVaultShortfall(newTxErr)).toEqual({
      vaultShortfallKind: 'unavailable',
      vaultBalanceState: 'account_missing',
      hasPendingSend: 'unavailable',
      consumeNoteCount: 'unavailable'
    });
  });

  it('never tags a rebuilt eviction', async () => {
    const { __test } = await loadProxy(true);
    const { hasErrorBeforeSubmit } = await import('lib/miden/sdk/sdk-error-code');
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: any) => ({
      ok: false,
      op_id: env.op_id,
      error: 'evicted',
      errorName: 'WasmClientPoisonedError',
      errorBeforeSubmit: true
    }));
    const poisoned = __test.dispatchCritical('sendTransaction', [{}], null).promise.catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(hasErrorBeforeSubmit(await poisoned)).toBe(false);
  });

  it('a document that cannot be opened fails tagged and registers nothing', async () => {
    const { __test } = await loadProxy(true);
    const { hasErrorBeforeSubmit } = await import('lib/miden/sdk/sdk-error-code');
    fakeChrome.offscreen.createDocument.mockRejectedValueOnce(new Error('cannot create the document'));
    const failed = await __test.dispatchCritical('sendTransaction', [{}], 20).promise.catch((e: unknown) => e);
    expect(hasErrorBeforeSubmit(failed)).toBe(true);
    expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
    expect(__test.inFlightSize()).toBe(0);
  });

  it('an argument that cannot be encoded fails tagged, registers nothing, and kills no concurrent write', async () => {
    jest.useFakeTimers();
    try {
      const { __test } = await loadProxy(true);
      const { hasErrorBeforeSubmit } = await import('lib/miden/sdk/sdk-error-code');
      fakeChrome.runtime.sendMessage.mockImplementation(() => new Promise(() => {}));
      // No deadline, so no timer of its own: only a stale op's backstop could settle it.
      const live = __test.dispatchCritical('sendTransaction', [{}], null);
      let liveSettled = false;
      live.promise.then(
        () => (liveSettled = true),
        () => (liveSettled = true)
      );
      // The first dispatch opens the document and waits for its ready signal.
      await jest.advanceTimersByTimeAsync(0);
      fireReady();
      await jest.advanceTimersByTimeAsync(0);
      const failed = await __test
        .dispatchCritical('sendTransaction', [{ amount: 1n }], 20)
        .promise.catch((e: unknown) => e);
      expect(hasErrorBeforeSubmit(failed)).toBe(true);
      expect(__test.inFlightOpIds()).toEqual([live.op_id]);
      await jest.advanceTimersByTimeAsync(__test.criticalDispatchBackstopMs() + 1);
      expect(liveSettled).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('closed execution error transport', () => {
  it.each(['unknown_value', 'wrong_route', 'throwing_getter'])(
    'ignores %s metadata and preserves the reconstructed failure',
    async kind => {
      const { midenClientProxy } = await loadProxy(true);
      fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => {
        const payload = {
          executionRoute: kind === 'wrong_route' ? 'guardian_signed_request' : 'ordinary_new_transaction',
          authObservation: 'observed',
          authArgPresence: 'present',
          authLayout: 'fee',
          commitmentMatch: kind === 'unknown_value' ? 'private 0xabcdef' : 'fee',
          accountAuthCode: 'unavailable'
        };
        const response = {
          ok: false,
          op_id: env.op_id,
          error: 'unchanged original rejection',
          errorTransactionExecution: payload
        };
        if (kind === 'throwing_getter')
          Object.defineProperty(response, 'errorTransactionExecution', {
            get: () => {
              throw new Error('private diagnostic getter');
            }
          });
        return response;
      });
      const running = midenClientProxy
        .newTransaction('acct', new Uint8Array([1, 2]), false, async () => new Uint8Array())
        .catch(error => error);
      await flush();
      fireReady();
      const error: unknown = await running;
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ message: "Offscreen call 'newTransaction' failed: unchanged original rejection" });
      const { snapshotCrashDiagnostics } = await import('lib/telemetry/crash-diagnostics');
      expect(snapshotCrashDiagnostics(error)).toEqual({});
    }
  );

  it.each([true, false])('binds execution observations to the response op (matched: %s)', async matched => {
    const { midenClientProxy } = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: false,
      op_id: matched ? env.op_id : 'an-old-op',
      error: 'private original failure account 0xabcdef',
      errorTransactionExecution: {
        executionRoute: 'ordinary_new_transaction',
        authObservation: 'observed',
        authArgPresence: 'present',
        authLayout: 'missing_preimage',
        commitmentMatch: 'unavailable',
        accountAuthCode: 'unavailable',
        rawRequest: 'private request bytes'
      }
    }));
    const running = midenClientProxy
      .newTransaction('acct', new Uint8Array([1, 2]), false, async () => new Uint8Array())
      .catch(error => error);
    await flush();
    fireReady();
    const error: unknown = await running;
    const { snapshotCrashDiagnostics } = await import('lib/telemetry/crash-diagnostics');
    expect(snapshotCrashDiagnostics(error)).toEqual(
      matched
        ? {
            executionRoute: 'ordinary_new_transaction',
            authObservation: 'observed',
            authArgPresence: 'present',
            authLayout: 'missing_preimage',
            commitmentMatch: 'unavailable',
            accountAuthCode: 'unavailable'
          }
        : {}
    );
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
  });
});

it('ignores otherwise valid execution metadata for an unrelated response method', async () => {
  const { __test } = await loadProxy(true);
  fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
    ok: false,
    op_id: env.op_id,
    error: 'original send rejection',
    errorTransactionExecution: {
      executionRoute: 'ordinary_new_transaction',
      authObservation: 'observed',
      authArgPresence: 'present',
      authLayout: 'fee',
      commitmentMatch: 'fee',
      accountAuthCode: 'unavailable'
    }
  }));
  const running = __test.dispatchCritical('sendTransaction', [{}], null).promise.catch((error: unknown) => error);
  await flush();
  fireReady();
  const error = await running;
  expect(error).toMatchObject({ message: "Offscreen call 'sendTransaction' failed: original send rejection" });
  const { snapshotCrashDiagnostics } = await import('lib/telemetry/crash-diagnostics');
  expect(snapshotCrashDiagnostics(error)).toEqual({});
});

describe('buildPswapConsumeRequest purchase-build diagnostics', () => {
  const inputs = { noteId: '0xnote', fillAmount: 1_000n, creatorAccountId: 'mtst1seller' };

  it('preserves a valid closed purchaseBuildReason across the offscreen reply, including WasmClientPoisonedError', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { snapshotPurchaseBuild } = await import('lib/telemetry/purchase-build-diagnostics');
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'GameCoin sale note 0xnote is unavailable',
      errorPurchaseBuildReason: 'sale_note_spent'
    }));
    const spent = midenClientProxy.buildPswapConsumeRequest('mtst1buyer', inputs).catch(err => err);
    await flush();
    fireReady();
    expect(snapshotPurchaseBuild(await spent)).toEqual({ purchaseBuildReason: 'sale_note_spent' });

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      errorName: 'WasmClientPoisonedError',
      errorReason: 'watchdog',
      error: 'operation abandoned after the node note read',
      errorPurchaseBuildReason: 'hold_evicted_note_read'
    }));
    const evicted = midenClientProxy.buildPswapConsumeRequest('mtst1buyer', inputs).catch(err => err);
    await flush();
    fireReady();
    expect(snapshotPurchaseBuild(await evicted)).toEqual({ purchaseBuildReason: 'hold_evicted_note_read' });
  });

  it('classifies empty bytes and non-deadline offscreen failures, and skips deadline aborts', async () => {
    const { midenClientProxy, __test } = await loadProxy(true);
    const { snapshotPurchaseBuild } = await import('lib/telemetry/purchase-build-diagnostics');
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: null,
      durationMs: 1
    }));
    const empty = midenClientProxy.buildPswapConsumeRequest('mtst1buyer', inputs).catch(err => err);
    await flush();
    fireReady();
    const emptyErr = await empty;
    expect(emptyErr).toBeInstanceOf(Error);
    expect((emptyErr as Error).message).toContain('returned no request bytes');
    expect(snapshotPurchaseBuild(emptyErr)).toEqual({ purchaseBuildReason: 'offscreen_empty_bytes' });

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'unlisted reason payload 0xdeadbeef',
      errorPurchaseBuildReason: 'not_a_closed_reason'
    }));
    const unlisted = midenClientProxy.buildPswapConsumeRequest('mtst1buyer', inputs).catch(err => err);
    await flush();
    fireReady();
    expect(snapshotPurchaseBuild(await unlisted)).toEqual({ purchaseBuildReason: 'offscreen_call_failed' });

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async () => {
      throw new Error('Could not establish connection. Receiving end does not exist.');
    });
    const transport = midenClientProxy.buildPswapConsumeRequest('mtst1buyer', inputs).catch(err => err);
    await flush();
    fireReady();
    expect(snapshotPurchaseBuild(await transport)).toEqual({ purchaseBuildReason: 'offscreen_call_failed' });

    const { OperationAbortedError } = await import('./offscreen-codec');
    const deadlineErr = new OperationAbortedError('op-deadline', 'deadline', { started: true });
    jest.spyOn(midenClientProxy, 'call').mockRejectedValueOnce(deadlineErr);
    const deadline = await midenClientProxy.buildPswapConsumeRequest('mtst1buyer', inputs).catch(err => err);
    expect(deadline).toBe(deadlineErr);
    expect(snapshotPurchaseBuild(deadline)).toBeUndefined();

    const deadlineNoKillErr = new OperationAbortedError('op-deadline-no-kill', 'deadline-no-kill', {
      started: true,
      deadline: { owner: 'own', timer: 'dispatch', killer: 'read' }
    });
    jest.spyOn(midenClientProxy, 'call').mockRejectedValueOnce(deadlineNoKillErr);
    const deadlineNoKill = await midenClientProxy.buildPswapConsumeRequest('mtst1buyer', inputs).catch(err => err);
    expect(deadlineNoKill).toBe(deadlineNoKillErr);
    expect(snapshotPurchaseBuild(deadlineNoKill)).toBeUndefined();

    const docClosedErr = new OperationAbortedError('op-doc-closed', 'doc-closed', { started: true });
    jest.spyOn(midenClientProxy, 'call').mockRejectedValueOnce(docClosedErr);
    const docClosed = await midenClientProxy.buildPswapConsumeRequest('mtst1buyer', inputs).catch(err => err);
    expect(docClosed).toBe(docClosedErr);
    expect(snapshotPurchaseBuild(docClosed)).toEqual({ purchaseBuildReason: 'offscreen_call_failed' });

    const { WasmClientPoisonedError } = await import('lib/miden/sdk/wasm-client-poison');
    const directPoison = new WasmClientPoisonedError('watchdog', new Error('evicted'));
    jest.spyOn(midenClientProxy, 'call').mockRejectedValueOnce(directPoison);
    const poisoned = await midenClientProxy.buildPswapConsumeRequest('mtst1buyer', inputs).catch(err => err);
    expect(poisoned).toBe(directPoison);
    expect(snapshotPurchaseBuild(poisoned)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      errorName: 'WasmClientPoisonedError',
      errorReason: 'watchdog',
      error: 'evicted without purchase reason'
    }));
    const offscreenPoison = midenClientProxy.buildPswapConsumeRequest('mtst1buyer', inputs).catch(err => err);
    await flush();
    fireReady();
    expect(snapshotPurchaseBuild(await offscreenPoison)).toBeUndefined();

    // Unrelated method ignores errorPurchaseBuildReason.
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'send failed',
      errorPurchaseBuildReason: 'sale_note_spent'
    }));
    const unrelated = __test.dispatchCritical('sendTransaction', [{}], null).promise.catch((err: unknown) => err);
    await flush();
    fireReady();
    expect(snapshotPurchaseBuild(await unrelated)).toBeUndefined();
  });

  it('ignores errorPurchaseBuildReason on a mismatched op_id or throwing getter', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { snapshotPurchaseBuild } = await import('lib/telemetry/purchase-build-diagnostics');
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async () => ({
      ok: false,
      op_id: 'stale-op',
      error: 'stale',
      errorPurchaseBuildReason: 'sale_note_spent'
    }));
    const mismatched = midenClientProxy.buildPswapConsumeRequest('mtst1buyer', inputs).catch(err => err);
    await flush();
    fireReady();
    expect(snapshotPurchaseBuild(await mismatched)).toEqual({ purchaseBuildReason: 'offscreen_call_failed' });

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
      const response = { ok: false, op_id: env.op_id, error: 'hostile' };
      Object.defineProperty(response, 'errorPurchaseBuildReason', {
        get: () => {
          throw new Error('getter');
        }
      });
      return response;
    });
    const hostile = midenClientProxy.buildPswapConsumeRequest('mtst1buyer', inputs).catch(err => err);
    await flush();
    fireReady();
    expect(snapshotPurchaseBuild(await hostile)).toEqual({ purchaseBuildReason: 'offscreen_call_failed' });

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
      const response = { ok: false, op_id: env.op_id, error: 'getter' };
      Object.defineProperty(response, 'errorPurchaseBuildReason', { get: () => 'sale_note_spent' });
      return response;
    });
    const getterResp = midenClientProxy.buildPswapConsumeRequest('mtst1buyer', inputs).catch(err => err);
    await flush();
    fireReady();
    expect(snapshotPurchaseBuild(await getterResp)).toEqual({ purchaseBuildReason: 'offscreen_call_failed' });

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) =>
      Object.assign(Object.create({ errorPurchaseBuildReason: 'sale_note_spent' }), {
        ok: false,
        op_id: env.op_id,
        error: 'inherited'
      })
    );
    const inheritedResp = midenClientProxy.buildPswapConsumeRequest('mtst1buyer', inputs).catch(err => err);
    await flush();
    fireReady();
    expect(snapshotPurchaseBuild(await inheritedResp)).toEqual({ purchaseBuildReason: 'offscreen_call_failed' });
  });
});

it('a deadline and late valid execution payload cannot decorate the abort or its successor', async () => {
  jest.useFakeTimers();
  try {
    const { __test, markOpStarted } = await loadProxy(true);
    const { snapshotCrashDiagnostics } = await import('lib/telemetry/crash-diagnostics');
    const { OperationAbortedError } = await import('./offscreen-codec');
    const pending: Array<(response: unknown) => void> = [];
    fakeChrome.runtime.sendMessage.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
    const expired = __test.dispatchCritical('newTransaction', ['acct', new Uint8Array([1]), false], 20);
    const expiredResult = expired.promise.catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(0);
    fireReady();
    await jest.advanceTimersByTimeAsync(0);
    markOpStarted(expired.op_id);
    await jest.advanceTimersByTimeAsync(21);
    fireReady();
    await jest.advanceTimersByTimeAsync(0);
    const abort = await expiredResult;
    expect(abort).toBeInstanceOf(OperationAbortedError);
    expect(snapshotCrashDiagnostics(abort)).toEqual({
      offscreenDeadlineMethod: 'newTransaction',
      offscreenDeadlineStage: 'not_observed'
    });
    const successor = __test.dispatchCritical('newTransaction', ['acct', new Uint8Array([2]), false], null);
    let settled = false;
    const successorResult = successor.promise.catch((error: unknown) => {
      settled = true;
      return error;
    });
    await jest.advanceTimersByTimeAsync(0);
    const oldReply = pending[0];
    if (!oldReply) throw new Error('old operation never dispatched');
    oldReply({
      ok: false,
      op_id: expired.op_id,
      error: 'late original failure',
      errorTransactionExecution: {
        executionRoute: 'ordinary_new_transaction',
        authObservation: 'observed',
        authArgPresence: 'present',
        authLayout: 'fee',
        commitmentMatch: 'fee',
        accountAuthCode: 'unavailable'
      }
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(__test.inFlightSize()).toBe(1);
    expect(snapshotCrashDiagnostics(abort)).toEqual({
      offscreenDeadlineMethod: 'newTransaction',
      offscreenDeadlineStage: 'not_observed'
    });
    const currentReply = pending[1];
    if (!currentReply) throw new Error('successor never dispatched');
    currentReply({ ok: false, op_id: successor.op_id, error: 'current original failure' });
    await jest.advanceTimersByTimeAsync(0);
    const error = await successorResult;
    expect(error).toMatchObject({ message: "Offscreen call 'newTransaction' failed: current original failure" });
    expect(snapshotCrashDiagnostics(error)).toEqual({});
    expect(__test.inFlightSize()).toBe(0);
    expect(fakeChrome.offscreen.closeDocument).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

it.each(['sendTransaction', 'swapTransaction', 'consumeNoteId', 'newTransaction', 'guardianPipeline'])(
  'records only the actual own started deadline method %s',
  async method => {
    jest.useFakeTimers();
    try {
      const { __test, markOpStarted } = await loadProxy(true);
      const { snapshotCrashDiagnostics } = await import('lib/telemetry/crash-diagnostics');
      fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));
      const owner = __test.dispatchCritical(method, [{}], 20);
      const result = owner.promise.catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(0);
      fireReady();
      await jest.advanceTimersByTimeAsync(0);
      markOpStarted(owner.op_id);
      await jest.advanceTimersByTimeAsync(21);
      fireReady();
      await jest.advanceTimersByTimeAsync(0);
      expect(snapshotCrashDiagnostics(await result)).toMatchObject({
        offscreenDeadlineMethod: method,
        offscreenDeadlineStage: 'not_observed'
      });
    } finally {
      jest.useRealTimers();
    }
  }
);

it('binds the last accepted stage to the eligible owner and never to collateral or settled operations', async () => {
  jest.useFakeTimers();
  try {
    const { dispatchGuardianPipeline, __test, markOpStarted, handleOffscreenStageEvent } = await loadProxy(true);
    const { snapshotCrashDiagnostics } = await import('lib/telemetry/crash-diagnostics');
    let ownerId = '';
    fakeChrome.runtime.sendMessage.mockImplementation((env: { op_id: string; method: string }) => {
      if (env.method === 'guardianPipeline') ownerId = env.op_id;
      return new Promise(() => {});
    });
    const callback = jest.fn(async () => {});
    const owner = dispatchGuardianPipeline(
      'private-account',
      new Uint8Array([1]),
      false,
      jest.fn(async () => new Uint8Array()),
      callback
    ).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(0);
    fireReady();
    await jest.advanceTimersByTimeAsync(0);
    markOpStarted(ownerId);
    handleOffscreenStageEvent(ownerId, 'proving');
    handleOffscreenStageEvent('mismatched', 'submitting');
    handleOffscreenStageEvent(ownerId, 'private-stage' as never);
    const collateral = __test.dispatchCritical('sendTransaction', [{}], null);
    const collateralResult = collateral.promise.catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(0);
    markOpStarted(collateral.op_id);
    await jest.advanceTimersByTimeAsync(__test.writeDeadlineMs() + 1);
    fireReady();
    await jest.advanceTimersByTimeAsync(0);
    const ownerError = await owner,
      otherError = await collateralResult;
    expect(ownerError).not.toBe(otherError);
    expect(otherError).toMatchObject({ facts: { started: true, deadline: { owner: 'collateral' } } });
    expect(snapshotCrashDiagnostics(ownerError)).toMatchObject({
      offscreenDeadlineMethod: 'guardianPipeline',
      offscreenDeadlineStage: 'proving'
    });
    expect(snapshotCrashDiagnostics(otherError)).not.toHaveProperty('offscreenDeadlineMethod');
    expect(snapshotCrashDiagnostics(otherError)).not.toHaveProperty('offscreenDeadlineStage');
    const { snapshotOffscreenDeadline } = await import('lib/telemetry/offscreen-deadline-diagnostics');
    expect(snapshotOffscreenDeadline(otherError)).toBeUndefined();
    expect(callback).toHaveBeenCalledTimes(2);
    handleOffscreenStageEvent(ownerId, 'submitting');
    expect(callback).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
  }
});

it.each(['newTransaction', 'guardianPipeline'])(
  'does not accept injected terminal observations from a %s response',
  async method => {
    const { __test } = await loadProxy(true);
    const { snapshotCrashDiagnostics } = await import('lib/telemetry/crash-diagnostics');
    fakeChrome.runtime.sendMessage.mockImplementation(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'original failure',
      proofWaitAvailability: 'available',
      proposalCreateApi: 'consume_notes',
      proposalCreateFamily: 'sdk_account_read',
      guardianProvingSubstep: 'prove_local',
      offscreenDeadlineMethod: 'guardianPipeline',
      offscreenDeadlineStage: 'proving',
      queueAdmissionObservation: 'selected',
      reapStartRelation: 'before_realm_cutoff',
      errorProofWaitAvailability: 'available',
      errorProposalCreate: { proposalCreateApi: 'consume_notes', proposalCreateFamily: 'sdk_account_read' },
      errorGuardianProving: { guardianProvingSubstep: 'prove_local' },
      errorOffscreenDeadline: { offscreenDeadlineMethod: 'guardianPipeline', offscreenDeadlineStage: 'proving' }
    }));
    const pending = __test.dispatchCritical(method, [{}], null).promise.catch((error: unknown) => error);
    await flush();
    fireReady();
    const error = await pending;
    expect(error).toBeInstanceOf(Error);
    expect(snapshotCrashDiagnostics(error)).toEqual({});
  }
);

describe('MidenClientProxy - a deadline re-armed while its probe runs (#2148)', () => {
  const parkOnProbe = async () => {
    const loaded = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));
    let finishProbe!: () => void;
    G.__px.probeGate = new Promise<void>(resolve => {
      finishProbe = resolve;
    });
    const p = loaded.midenClientProxy.call('getAccount', ['acc'], { deadlineMs: 20 }).catch((e: Error) => e);
    await flush();
    fireReady();
    await flush();
    await wait(40); // the first deadline fires and parks on the probe
    const [op_id] = loaded.__test.inFlightOpIds();
    return { ...loaded, p, op_id: op_id!, finishProbe };
  };

  it('leaves the realm alone when the start signal re-armed the op during the probe', async () => {
    const { __test, markOpStarted, op_id, finishProbe, p } = await parkOnProbe();
    markOpStarted(op_id);
    finishProbe();
    await flush();

    expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
    expect(__test.inFlightSize()).toBe(1);

    // The fresh deadline is still live: let it fire so no timer outlives the test.
    await wait(60);
    await p;
  });

  it('leaves the realm alone when a sign pause and resume re-armed the op during the probe', async () => {
    const { __test, handleOffscreenSignRequest, op_id, finishProbe, p } = await parkOnProbe();
    const release = __test.allowDefaultSigner(op_id);
    await handleOffscreenSignRequest(signRequestFor(op_id), async () => new Uint8Array([0x7]));
    release();
    finishProbe();
    await flush();

    expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
    expect(__test.inFlightSize()).toBe(1);

    // The fresh deadline is still live: let it fire so no timer outlives the test.
    await wait(60);
    await p;
  });
});

describe('MidenClientProxy - a deadline re-armed or blocked while its close waits on the document', () => {
  /** Holds the next document check, which the close makes after the storage probe; later checks answer as usual. */
  const holdNextDocumentCheck = () => {
    let finishCheck!: () => void;
    fakeChrome.offscreen.hasDocument.mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          finishCheck = () => resolve(true);
        })
    );
    return () => finishCheck();
  };

  const parkOnClose = async () => {
    const loaded = await loadProxy(true);
    fakeChrome.runtime.sendMessage.mockReturnValue(new Promise(() => {}));
    const p = loaded.midenClientProxy.call('getAccount', ['acc'], { deadlineMs: 20 }).catch((e: Error) => e);
    await flush();
    fireReady();
    await flush();
    const finishCheck = holdNextDocumentCheck();
    await wait(40); // the deadline fires, passes the probe and parks on the close's document check
    const [op_id] = loaded.__test.inFlightOpIds();
    return { ...loaded, p, op_id: op_id!, finishCheck };
  };

  it('leaves the realm alone when the start signal re-armed the op while the close waited', async () => {
    const { __test, markOpStarted, op_id, finishCheck, p } = await parkOnClose();
    markOpStarted(op_id);
    finishCheck();
    await flush();

    expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
    expect(__test.inFlightSize()).toBe(1);

    // The fresh deadline is still live: let it fire and its reopen come up, so nothing outlives the test.
    await wait(60);
    fireReady();
    await p;
  });

  it('leaves the realm alone when a sign pause and resume re-armed the op while the close waited', async () => {
    const { __test, handleOffscreenSignRequest, op_id, finishCheck, p } = await parkOnClose();
    const release = __test.allowDefaultSigner(op_id);
    await handleOffscreenSignRequest(signRequestFor(op_id), async () => new Uint8Array([0x7]));
    release();
    finishCheck();
    await flush();

    expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
    expect(__test.inFlightSize()).toBe(1);

    // The fresh deadline is still live: let it fire and its reopen come up, so nothing outlives the test.
    await wait(60);
    fireReady();
    await p;
  });

  it('fails only the read when a write takes the document while the close waits', async () => {
    const { midenClientProxy, __test } = await loadProxy(true);
    const { OperationAbortedError } = await import('./offscreen-codec');
    const prover = await import('./offscreen-prover');
    const sent = new Map<string, { method: string; resolve: (resp: unknown) => void }>();
    fakeChrome.runtime.sendMessage.mockImplementation(
      (env: { op_id: string; method: string }) =>
        new Promise(resolve => sent.set(env.op_id, { method: env.method, resolve }))
    );
    const pRead = midenClientProxy.call('getAccount', ['acc'], { deadlineMs: 20 }).catch((e: Error) => e);
    const pOther = midenClientProxy.call('syncState', [], { deadlineMs: 100_000 }).catch((e: Error) => e);
    await flush();
    fireReady();
    await flush();
    const finishCheck = holdNextDocumentCheck();
    await wait(40); // the read's deadline fires, passes the probe and parks on the close's document check
    prover.incrementCriticalOp(); // a write takes the document while the close waits
    finishCheck();
    const err = await pRead;

    expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(OperationAbortedError);
    expect((err as any).reason).toBe('deadline-no-kill');
    const otherId = [...sent].find(([, send]) => send.method === 'syncState')![0];
    expect(__test.inFlightOpIds()).toEqual([otherId]);

    prover.decrementCriticalOp();
    sent.get(otherId)!.resolve({ ok: true, op_id: otherId, resultB64: null, durationMs: 0 });
    expect(await pOther).toBeNull();
  });

  it('propagates closed errorPreflightSyncErrorClass only for matching syncState rejections', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { snapshotPreflightSyncError } = await import('lib/telemetry/state-conflict-diagnostics');

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'memory access out of bounds',
      errorName: 'RuntimeError',
      errorPreflightSyncErrorClass: 'wasm_trap'
    }));
    const valid = midenClientProxy.call('syncState', [], { deadlineMs: 1000 }).catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotPreflightSyncError(await valid)).toBe('wasm_trap');

    const rejectedCases: Array<{ method: string; build: (op_id: string) => Record<string, unknown> }> = [
      {
        method: 'getAccount',
        build: op_id => ({ ok: false, op_id, error: 'trap', errorPreflightSyncErrorClass: 'wasm_trap' })
      },
      {
        method: 'syncState',
        build: () => ({ ok: false, op_id: 'other-op', error: 'trap', errorPreflightSyncErrorClass: 'wasm_trap' })
      },
      {
        method: 'syncState',
        build: op_id => ({ ok: false, op_id, error: 'raw', errorPreflightSyncErrorClass: 'unavailable' })
      },
      {
        method: 'syncState',
        build: op_id => ({ ok: false, op_id, error: 'raw', errorPreflightSyncErrorClass: 'unlisted-error' })
      },
      {
        method: 'syncState',
        build: op_id =>
          Object.assign(Object.create({ errorPreflightSyncErrorClass: 'wasm_trap' }), {
            ok: false,
            op_id,
            error: 'trap'
          })
      },
      {
        method: 'syncState',
        build: op_id => {
          const response = { ok: false, op_id, error: 'trap' };
          Object.defineProperty(response, 'errorPreflightSyncErrorClass', {
            enumerable: true,
            get: () => {
              throw new Error('getter boom');
            }
          });
          return response;
        }
      }
    ];
    for (const { method, build } of rejectedCases) {
      fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => build(env.op_id));
      const p = midenClientProxy
        .call(method, method === 'getAccount' ? ['acc'] : [], { deadlineMs: 1000 })
        .catch((e: unknown) => e);
      await flush();
      fireReady();
      expect(snapshotPreflightSyncError(await p)).toBeUndefined();
    }
  });

  it('propagates closed errorServiceAccountReadOutcome only for matching getAccount rejections without reconstructing traps or kills', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { classifyServiceAccountReadError } = await import('lib/miden/sdk/service-account-read-error');
    const { isClientTerminatedError, isWasmTrap } = await import('lib/miden/sdk/sdk-error-code');
    const { snapshotTimeoutOrigin } = await import('lib/telemetry/offscreen-deadline-diagnostics');

    const forwardedOutcomes = [
      { errorName: 'RuntimeError', error: 'memory access out of bounds', outcome: 'wasm_trap' },
      { errorName: undefined, error: 'Client terminated', outcome: 'client_terminated' },
      { errorName: undefined, error: 'WebClient terminated', outcome: 'client_terminated' },
      { errorName: 'StorageStalledError', error: 'storage stalled', outcome: 'storage_stalled' },
      { errorName: undefined, error: 'storage failed', outcome: 'storage_unavailable' },
      { errorName: undefined, error: 'evicted', outcome: 'lock_evicted' },
      { errorName: undefined, error: 'aborted', outcome: 'offscreen_aborted' }
    ] as const;

    for (const { errorName, error, outcome } of forwardedOutcomes) {
      fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
        ok: false,
        op_id: env.op_id,
        error,
        ...(errorName === undefined ? {} : { errorName }),
        errorServiceAccountReadOutcome: outcome
      }));
      const rejected = midenClientProxy.getAccount('acc').catch((e: unknown) => e);
      await flush();
      fireReady();
      const thrown = await rejected;
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).name).toBe('Error');
      expect((thrown as Error).message).toBe(`Offscreen call 'getAccount' failed: ${error}`);
      expect(thrown).not.toBeInstanceOf(WebAssembly.RuntimeError);
      expect(isWasmTrap(thrown)).toBe(false);
      expect(isClientTerminatedError(thrown)).toBe(false);
      expect(classifyServiceAccountReadError(thrown)).toBe(outcome);
    }

    // Reconstructed errors keep their kill/storage semantics.
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'evicted',
      errorName: 'WasmClientPoisonedError',
      errorReason: 'watchdog',
      errorServiceAccountReadOutcome: 'wasm_trap'
    }));
    const poisonedPromise = midenClientProxy.getAccount('acc').catch((e: unknown) => e);
    await flush();
    fireReady();
    const poisoned = await poisonedPromise;
    expect((poisoned as Error).name).toBe('WasmClientPoisonedError');
    expect(classifyServiceAccountReadError(poisoned)).toBe('lock_evicted');

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'Wallet storage unavailable',
      errorName: 'WalletStorageUnavailableError',
      errorServiceAccountReadOutcome: 'read_rejected'
    }));
    const unavailablePromise = midenClientProxy.getAccount('acc').catch((e: unknown) => e);
    await flush();
    fireReady();
    const unavailable = await unavailablePromise;
    expect((unavailable as Error).name).toBe('WalletStorageUnavailableError');
    expect(classifyServiceAccountReadError(unavailable)).toBe('storage_unavailable');

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'Wallet storage unavailable',
      errorName: 'WalletStorageUnavailableError',
      errorServiceAccountReadOutcome: 'offscreen_aborted'
    }));
    const wrappedAbortPromise = midenClientProxy.getAccount('acc').catch((e: unknown) => e);
    await flush();
    fireReady();
    const wrappedAbort = await wrappedAbortPromise;
    expect((wrappedAbort as Error).name).toBe('WalletStorageUnavailableError');
    expect(classifyServiceAccountReadError(wrappedAbort)).toBe('offscreen_aborted');

    let outcomeGetterCalls = 0;
    let opIdGetterCalls = 0;
    const rejectedCases: Array<{
      method: string;
      build: (op_id: string) => Record<string, unknown>;
      expectedMessage: string;
      assert?: (thrown: unknown) => void;
    }> = [
      {
        method: 'syncState',
        build: op_id => ({ ok: false, op_id, error: 'trap', errorServiceAccountReadOutcome: 'wasm_trap' }),
        expectedMessage: "Offscreen call 'syncState' failed: trap"
      },
      {
        method: 'tryGetAccount',
        build: op_id => ({ ok: false, op_id, error: 'trap', errorServiceAccountReadOutcome: 'wasm_trap' }),
        expectedMessage: "Offscreen call 'tryGetAccount' failed: trap"
      },
      {
        method: 'getAccount',
        build: () => ({ ok: false, op_id: 'other-op', error: 'trap', errorServiceAccountReadOutcome: 'wasm_trap' }),
        expectedMessage: "Offscreen call 'getAccount' failed: trap"
      },
      {
        method: 'getAccount',
        build: op_id => ({ ok: false, op_id, error: 'missing', errorServiceAccountReadOutcome: 'missing_local' }),
        expectedMessage: "Offscreen call 'getAccount' failed: missing"
      },
      {
        method: 'getAccount',
        build: op_id => ({ ok: false, op_id, error: 'plain', errorServiceAccountReadOutcome: 'read_rejected' }),
        expectedMessage: "Offscreen call 'getAccount' failed: plain"
      },
      {
        method: 'getAccount',
        build: op_id => ({ ok: false, op_id, error: 'raw', errorServiceAccountReadOutcome: 'unlisted-outcome' }),
        expectedMessage: "Offscreen call 'getAccount' failed: raw"
      },
      {
        method: 'getAccount',
        build: op_id => ({ ok: false, op_id, error: 'raw', errorServiceAccountReadOutcome: 123 }),
        expectedMessage: "Offscreen call 'getAccount' failed: raw"
      },
      {
        method: 'getAccount',
        build: op_id =>
          Object.assign(Object.create({ errorServiceAccountReadOutcome: 'wasm_trap' }), {
            ok: false,
            op_id,
            error: 'trap'
          }),
        expectedMessage: "Offscreen call 'getAccount' failed: trap"
      },
      {
        method: 'getAccount',
        build: op_id =>
          Object.assign(Object.create({ op_id }), {
            ok: false,
            error: 'trap',
            errorServiceAccountReadOutcome: 'wasm_trap'
          }),
        expectedMessage: "Offscreen call 'getAccount' failed: trap"
      },
      {
        method: 'getAccount',
        build: op_id => {
          const response = { ok: false, op_id, error: 'trap', errorTimeoutOrigin: 'rpc_timeout' };
          Object.defineProperty(response, 'errorServiceAccountReadOutcome', {
            enumerable: true,
            get: () => {
              outcomeGetterCalls += 1;
              throw new Error('getter boom');
            }
          });
          return response;
        },
        expectedMessage: "Offscreen call 'getAccount' failed: trap",
        assert: thrown => {
          expect(outcomeGetterCalls).toBe(0);
          expect(snapshotTimeoutOrigin(thrown)).toBe('rpc_timeout');
        }
      },
      {
        method: 'getAccount',
        build: () => {
          const response = { ok: false, error: 'trap', errorServiceAccountReadOutcome: 'wasm_trap' };
          Object.defineProperty(response, 'op_id', {
            enumerable: true,
            get: () => {
              opIdGetterCalls += 1;
              throw new Error('op_id getter boom');
            }
          });
          return response;
        },
        expectedMessage: "Offscreen call 'getAccount' failed: trap",
        assert: () => {
          expect(opIdGetterCalls).toBe(0);
        }
      }
    ];
    for (const { method, build, expectedMessage, assert } of rejectedCases) {
      fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => build(env.op_id));
      const p = midenClientProxy
        .call(method, method === 'syncState' ? [] : ['acc'], { deadlineMs: 1000 })
        .catch((e: unknown) => e);
      await flush();
      fireReady();
      const thrown = await p;
      expect(classifyServiceAccountReadError(thrown)).toBe('read_rejected');
      expect((thrown as Error).message).toBe(expectedMessage);
      assert?.(thrown);
    }
  });

  it('propagates closed errorKernelProgram only for matching write methods, op_id, generic Error, and valid tuples', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { snapshotKernelProgram } = await import('lib/telemetry/kernel-program-diagnostics');
    const validPayload = { kernelProgramSubcause: 'event_summary_build', kernelProgramEvent: 'signer_request' };

    for (const method of [
      'newTransaction',
      'sendTransaction',
      'consumeNoteId',
      'swapTransaction',
      'guardianPipeline'
    ]) {
      fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
        ok: false,
        op_id: env.op_id,
        error: 'failed to execute transaction: failed to execute transaction kernel program',
        errorKernelProgram: validPayload
      }));
      const p = midenClientProxy.call(method, [], { deadlineMs: 1000 }).catch((e: unknown) => e);
      await flush();
      fireReady();
      expect(snapshotKernelProgram(await p)).toEqual(validPayload);
    }

    const validUnknownKernel = {
      kernelProgramSubcause: 'unknown',
      kernelProgramEvent: 'none',
      kernelProgramUnknownReason: 'truncated_opaque_rpc'
    };
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'failed to execute transaction: failed to execute transaction kernel program',
      errorKernelProgram: validUnknownKernel
    }));
    const unknownKernelP = midenClientProxy.call('guardianPipeline', [], { deadlineMs: 1000 }).catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotKernelProgram(await unknownKernelP)).toEqual(validUnknownKernel);

    const validShapeKernel = {
      kernelProgramSubcause: 'unknown',
      kernelProgramEvent: 'none',
      kernelProgramUnknownReason: 'unmatched_text',
      kernelProgramTextShape: 'has_miette_chrome'
    };
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'failed to execute transaction: failed to execute transaction kernel program',
      errorKernelProgram: validShapeKernel
    }));
    const shapeKernelP = midenClientProxy.call('guardianPipeline', [], { deadlineMs: 1000 }).catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotKernelProgram(await shapeKernelP)).toEqual(validShapeKernel);

    const rejectedCases: Array<{ method: string; build: (op_id: string) => Record<string, unknown> }> = [
      {
        method: 'guardianPipeline',
        build: op_id => ({
          ok: false,
          op_id,
          error: 'kernel',
          errorKernelProgram: {
            kernelProgramSubcause: 'divide_by_zero',
            kernelProgramEvent: 'none',
            kernelProgramUnknownReason: 'unmatched_text'
          }
        })
      },
      {
        method: 'guardianPipeline',
        build: op_id => ({
          ok: false,
          op_id,
          error: 'kernel',
          errorKernelProgram: {
            kernelProgramSubcause: 'unknown',
            kernelProgramEvent: 'none',
            kernelProgramUnknownReason: 'truncated_opaque_rpc',
            kernelProgramTextShape: 'plain_other'
          }
        })
      },
      {
        method: 'getAccount',
        build: op_id => ({ ok: false, op_id, error: 'kernel', errorKernelProgram: validPayload })
      },
      {
        method: 'guardianPipeline',
        build: () => ({ ok: false, op_id: 'other-op', error: 'kernel', errorKernelProgram: validPayload })
      },
      {
        method: 'guardianPipeline',
        build: op_id => ({
          ok: false,
          op_id,
          error: 'evicted',
          errorName: 'WasmClientPoisonedError',
          errorReason: 'watchdog',
          errorKernelProgram: validPayload
        })
      },
      {
        method: 'guardianPipeline',
        build: op_id => ({
          ok: false,
          op_id,
          error: 'stale',
          errorName: 'StaleProofError',
          errorKernelProgram: validPayload
        })
      },
      {
        method: 'guardianPipeline',
        build: op_id => ({
          ok: false,
          op_id,
          error: 'custom named error',
          errorName: 'CustomKernelError',
          errorKernelProgram: validPayload
        })
      },
      {
        method: 'guardianPipeline',
        build: op_id =>
          Object.assign(Object.create({ errorName: 'InheritedError' }), {
            ok: false,
            op_id,
            error: 'kernel',
            errorKernelProgram: validPayload
          })
      },
      {
        method: 'newTransaction',
        build: op_id => ({
          ok: false,
          op_id,
          error: 'kernel',
          errorKernelProgram: { kernelProgramSubcause: 'divide_by_zero', kernelProgramEvent: 'signer_request' }
        })
      },
      {
        method: 'consumeNoteId',
        build: op_id => ({
          ok: false,
          op_id,
          error: 'kernel',
          errorKernelProgram: { ...validPayload, extra: 'nope' }
        })
      },
      {
        method: 'sendTransaction',
        build: op_id =>
          Object.assign(Object.create({ errorKernelProgram: validPayload }), {
            ok: false,
            op_id,
            error: 'kernel'
          })
      },
      {
        method: 'swapTransaction',
        build: op_id => {
          const response = { ok: false, op_id, error: 'kernel' };
          Object.defineProperty(response, 'errorKernelProgram', {
            enumerable: true,
            get: () => {
              throw new Error('getter boom');
            }
          });
          return response;
        }
      }
    ];
    for (const { method, build } of rejectedCases) {
      fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => build(env.op_id));
      const p = midenClientProxy
        .call(method, method === 'getAccount' ? ['acc'] : [], { deadlineMs: 1000 })
        .catch((e: unknown) => e);
      await flush();
      fireReady();
      expect(snapshotKernelProgram(await p)).toBeUndefined();
    }

    let getterCalls = 0;
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
      const response = { ok: false, op_id: env.op_id, error: 'kernel' };
      Object.defineProperty(response, 'errorKernelProgram', {
        enumerable: true,
        get: () => {
          getterCalls += 1;
          return validPayload;
        }
      });
      return response;
    });
    const getterPromise = midenClientProxy.call('swapTransaction', [], { deadlineMs: 1000 }).catch((e: unknown) => e);
    await flush();
    fireReady();
    const getterError = (await getterPromise) as Error;
    expect(getterCalls).toBe(0);
    expect(getterError.message).toContain("Offscreen call 'swapTransaction' failed: kernel");
    expect(snapshotKernelProgram(getterError)).toBeUndefined();
  });

  it('propagates closed errorOffscreenGuardian only for guardianPipeline matching op_id and generic Error', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { snapshotOffscreenGuardian } = await import('lib/telemetry/offscreen-guardian-diagnostics');
    const validPayload = {
      offscreenGuardianSubstep: 'execute_request',
      offscreenGuardianPass: 'initial',
      offscreenGuardianErrorClass: 'offscreen_sign_failed',
      offscreenGuardianSignReason: 'internal',
      offscreenGuardianSubmitGateReason: 'none'
    };

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'mtst1qsecret 0xabcdef1234 99999',
      errorName: 'TypeError',
      errorOffscreenGuardian: validPayload
    }));
    const validP = midenClientProxy.call('guardianPipeline', [], { deadlineMs: 1000 }).catch((e: unknown) => e);
    await flush();
    fireReady();
    const validErr = (await validP) as Error;
    expect(validErr.name).toBe('Error');
    expect(snapshotOffscreenGuardian(validErr)).toEqual(validPayload);

    for (const bad of [
      {
        method: 'swapTransaction',
        build: (op_id: string) => ({ ok: false, op_id, error: 'boom', errorOffscreenGuardian: validPayload })
      },
      {
        method: 'guardianPipeline',
        build: () => ({ ok: false, op_id: 'wrong-op', error: 'boom', errorOffscreenGuardian: validPayload })
      },
      {
        method: 'guardianPipeline',
        build: (op_id: string) => ({
          ok: false,
          op_id,
          error: 'poisoned',
          errorName: 'WasmClientPoisonedError',
          errorReason: 'watchdog',
          errorOffscreenGuardian: validPayload
        })
      },
      {
        method: 'guardianPipeline',
        build: (op_id: string) => ({
          ok: false,
          op_id,
          error: 'stale',
          errorName: 'StaleProofError',
          errorOffscreenGuardian: validPayload
        })
      },
      {
        method: 'guardianPipeline',
        build: (op_id: string) => ({
          ok: false,
          op_id,
          error: 'bad',
          errorOffscreenGuardian: { ...validPayload, extra: 'nope' }
        })
      },
      {
        method: 'guardianPipeline',
        build: (op_id: string) =>
          Object.assign(Object.create({ errorOffscreenGuardian: validPayload }), {
            ok: false,
            op_id,
            error: 'proto'
          })
      }
    ]) {
      fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => bad.build(env.op_id));
      const p = midenClientProxy.call(bad.method, [], { deadlineMs: 1000 }).catch((e: unknown) => e);
      await flush();
      fireReady();
      expect(snapshotOffscreenGuardian(await p)).toBeUndefined();
    }

    let getterCalls = 0;
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
      const response = { ok: false, op_id: env.op_id, error: 'getter' };
      Object.defineProperty(response, 'errorOffscreenGuardian', {
        enumerable: true,
        get: () => {
          getterCalls += 1;
          return validPayload;
        }
      });
      return response;
    });
    const getterP = midenClientProxy.call('guardianPipeline', [], { deadlineMs: 1000 }).catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotOffscreenGuardian(await getterP)).toBeUndefined();
    expect(getterCalls).toBe(0);

    const { CalendarRecallReviewRequiredError } = await import('lib/miden/helpers');
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'recall review',
      errorName: 'CalendarRecallReviewRequiredError',
      errorOffscreenGuardian: validPayload
    }));
    const recallP = midenClientProxy.call('guardianPipeline', [], { deadlineMs: 1000 }).catch((e: unknown) => e);
    await flush();
    fireReady();
    const recallErr = await recallP;
    expect(recallErr).toBeInstanceOf(CalendarRecallReviewRequiredError);
    expect(snapshotOffscreenGuardian(recallErr)).toBeUndefined();

    // A mutating or getter errorName must be ignored without throwing after takeInFlight.
    let errorNameGetterCalls = 0;
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
      const response = {
        ok: false,
        op_id: env.op_id,
        error: 'mutating errorName',
        errorOffscreenGuardian: validPayload
      };
      Object.defineProperty(response, 'errorName', {
        enumerable: true,
        get: () => {
          errorNameGetterCalls += 1;
          return errorNameGetterCalls === 1 ? 'StaleProofError' : 'other';
        }
      });
      return response;
    });
    let hangTimer: ReturnType<typeof setTimeout> | undefined;
    const errorNameGetterP = Promise.race([
      midenClientProxy.call('guardianPipeline', [], { deadlineMs: 1000 }).catch((e: unknown) => e),
      new Promise(resolve => {
        hangTimer = setTimeout(() => resolve('HUNG'), 250);
      })
    ]).finally(() => {
      if (hangTimer !== undefined) clearTimeout(hangTimer);
    });
    await flush();
    fireReady();
    const errorNameGetterResult = await errorNameGetterP;
    expect(errorNameGetterResult).toBeInstanceOf(Error);
    expect(errorNameGetterResult).toMatchObject({
      name: 'Error',
      message: expect.stringContaining('mutating errorName')
    });
    expect(snapshotOffscreenGuardian(errorNameGetterResult)).toBeUndefined();
    expect(errorNameGetterCalls).toBe(0);

    // Inherited errorName must also suppress errorOffscreenGuardian.
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) =>
      Object.assign(Object.create({ errorName: 'StaleProofError' }), {
        ok: false,
        op_id: env.op_id,
        error: 'inherited errorName',
        errorOffscreenGuardian: validPayload
      })
    );
    const inheritedNameP = midenClientProxy.call('guardianPipeline', [], { deadlineMs: 1000 }).catch((e: unknown) => e);
    await flush();
    fireReady();
    const inheritedNameErr = await inheritedNameP;
    expect(inheritedNameErr).toMatchObject({ name: 'Error' });
    expect(snapshotOffscreenGuardian(inheritedNameErr)).toBeUndefined();

    // A Proxy whose getOwnPropertyDescriptor throws for errorName must still settle cleanly.
    const { snapshotKernelProgram } = await import('lib/telemetry/kernel-program-diagnostics');
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
      const target = {
        ok: false,
        op_id: env.op_id,
        error: 'proxy throw errorName',
        errorOffscreenGuardian: validPayload,
        errorKernelProgram: { kernelProgramSubcause: 'divide_by_zero', kernelProgramEvent: 'signer_request' }
      };
      return new Proxy(target, {
        getOwnPropertyDescriptor(obj, prop) {
          if (prop === 'errorName') throw new Error('trap');
          return Object.getOwnPropertyDescriptor(obj, prop);
        }
      });
    });
    let proxyTimer: ReturnType<typeof setTimeout> | undefined;
    const proxyThrowP = Promise.race([
      midenClientProxy.call('guardianPipeline', [], { deadlineMs: 1000 }).catch((e: unknown) => e),
      new Promise(resolve => {
        proxyTimer = setTimeout(() => resolve('HUNG'), 250);
      })
    ]).finally(() => {
      if (proxyTimer !== undefined) clearTimeout(proxyTimer);
    });
    await flush();
    fireReady();
    const proxyThrowErr = await proxyThrowP;
    expect(proxyThrowErr).toMatchObject({ name: 'Error', message: expect.stringContaining('proxy throw errorName') });
    expect(snapshotOffscreenGuardian(proxyThrowErr)).toBeUndefined();
    expect(snapshotKernelProgram(proxyThrowErr)).toBeUndefined();

    // A Proxy mutating errorName descriptor between reads must only be inspected once for errorName.
    let descriptorReads = 0;
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
      const target = {
        ok: false,
        op_id: env.op_id,
        error: 'proxy mutate errorName',
        errorKernelProgram: { kernelProgramSubcause: 'divide_by_zero', kernelProgramEvent: 'signer_request' }
      };
      return new Proxy(target, {
        getOwnPropertyDescriptor(obj, prop) {
          if (prop === 'errorName') {
            descriptorReads += 1;
            return descriptorReads === 1
              ? { configurable: true, enumerable: true, writable: false, value: 'TypeError' }
              : undefined;
          }
          return Object.getOwnPropertyDescriptor(obj, prop);
        }
      });
    });
    const proxyMutateP = midenClientProxy.call('guardianPipeline', [], { deadlineMs: 1000 }).catch((e: unknown) => e);
    await flush();
    fireReady();
    const proxyMutateErr = await proxyMutateP;
    expect(proxyMutateErr).toMatchObject({ name: 'Error' });
    expect(descriptorReads).toBe(1);
    expect(snapshotKernelProgram(proxyMutateErr)).toBeUndefined();

    // Throwing getters on sibling resp fields must never hang finishOp or accept inherited values.
    const { WasmClientPoisonedError } = await import('lib/miden/sdk/wasm-client-poison');
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
      const response = { ok: false, op_id: env.op_id, error: 'poison', errorName: 'WasmClientPoisonedError' };
      Object.defineProperty(response, 'errorReason', {
        enumerable: true,
        get: () => {
          throw new Error('errorReason getter');
        }
      });
      return response;
    });
    let siblingTimer: ReturnType<typeof setTimeout> | undefined;
    const poisonedGetterP = Promise.race([
      midenClientProxy.call('guardianPipeline', [], { deadlineMs: 1000 }).catch((e: unknown) => e),
      new Promise(resolve => {
        siblingTimer = setTimeout(() => resolve('HUNG'), 250);
      })
    ]).finally(() => {
      if (siblingTimer !== undefined) clearTimeout(siblingTimer);
    });
    await flush();
    fireReady();
    expect(await poisonedGetterP).toBeInstanceOf(WasmClientPoisonedError);

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
      const response = { ok: false, op_id: env.op_id };
      for (const field of ['error', 'errorCode', 'errorLanded', 'errorBeforeSubmit', 'errorTransactionExecution']) {
        Object.defineProperty(response, field, {
          enumerable: true,
          get: () => {
            throw new Error(`${field} getter`);
          }
        });
      }
      Object.defineProperty(response, 'errorOffscreenGuardian', {
        enumerable: true,
        value: validPayload
      });
      return response;
    });
    let plainTimer: ReturnType<typeof setTimeout> | undefined;
    const plainGetterP = Promise.race([
      midenClientProxy.call('guardianPipeline', [], { deadlineMs: 1000 }).catch((e: unknown) => e),
      new Promise(resolve => {
        plainTimer = setTimeout(() => resolve('HUNG'), 250);
      })
    ]).finally(() => {
      if (plainTimer !== undefined) clearTimeout(plainTimer);
    });
    await flush();
    fireReady();
    const plainGetterErr = await plainGetterP;
    expect(plainGetterErr).toMatchObject({ name: 'Error' });
    expect(snapshotOffscreenGuardian(plainGetterErr)).toEqual(validPayload);

    // Null response, throwing/inherited ok/resultB64, and non-stringifiable error values must reject cleanly
    // through a real critical dispatch without leaking criticalOpCount, inFlight entries, or timers.
    const { isCriticalOpInFlight } = await import('./offscreen-prover');
    const { hasErrorBeforeSubmit } = await import('lib/miden/sdk/sdk-error-code');
    const { __test: proxyTest } = await import('./miden-client-proxy');
    type RaceResult =
      | { status: 'resolved'; value: string | null }
      | { status: 'rejected'; error: unknown }
      | { status: 'hung' };
    const raceCall = async (buildResponse: (op_id: string) => unknown): Promise<RaceResult> => {
      fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
        expect(isCriticalOpInFlight()).toBe(true);
        expect(proxyTest.inFlightSize()).toBe(1);
        expect(proxyTest.hasOpTimer(env.op_id)).toBe(true);
        return buildResponse(env.op_id);
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const { op_id: dispatchedOpId, promise } = proxyTest.dispatchCritical('guardianPipeline', [], 1000);
      const opPromise = promise.then<RaceResult, RaceResult>(
        value => ({ status: 'resolved', value }),
        error => ({ status: 'rejected', error })
      );
      const racePromise = Promise.race<RaceResult>([
        opPromise,
        new Promise<RaceResult>(resolve => {
          timer = setTimeout(() => resolve({ status: 'hung' }), 250);
        })
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
      expect(isCriticalOpInFlight()).toBe(true);
      await flush();
      fireReady();
      const outcome = await racePromise;
      expect(isCriticalOpInFlight()).toBe(false);
      expect(proxyTest.inFlightSize()).toBe(0);
      expect(proxyTest.hasOpTimer(dispatchedOpId)).toBe(false);
      return outcome;
    };

    const nullRes = await raceCall(() => null);
    expect(nullRes).toMatchObject({
      status: 'rejected',
      error: expect.objectContaining({ message: expect.stringContaining('unreadable response') })
    });

    const inheritedOkRes = await raceCall(() => Object.create({ ok: true, resultB64: 'AQID' }));
    expect(inheritedOkRes).toMatchObject({
      status: 'rejected',
      error: expect.objectContaining({ message: expect.stringContaining('unreadable response') })
    });

    const throwingOkRes = await raceCall(() => {
      const response = {};
      Object.defineProperty(response, 'ok', {
        enumerable: true,
        get: () => {
          throw new Error('ok getter');
        }
      });
      return response;
    });
    expect(throwingOkRes).toMatchObject({
      status: 'rejected',
      error: expect.objectContaining({ message: expect.stringContaining('unreadable response') })
    });

    const throwingResultRes = await raceCall(() => {
      const response = { ok: true };
      Object.defineProperty(response, 'resultB64', {
        enumerable: true,
        get: () => {
          throw new Error('resultB64 getter');
        }
      });
      return response;
    });
    expect(throwingResultRes).toMatchObject({
      status: 'rejected',
      error: expect.objectContaining({ message: expect.stringContaining('unreadable response') })
    });

    const symbolErrorRes = await raceCall(op_id => ({
      ok: false,
      op_id,
      error: Symbol('secret'),
      errorBeforeSubmit: true,
      errorOffscreenGuardian: validPayload
    }));
    expect(symbolErrorRes).toMatchObject({
      status: 'rejected',
      error: expect.objectContaining({ message: expect.stringContaining('Symbol(secret)') })
    });
    const symbolErr = symbolErrorRes.status === 'rejected' ? symbolErrorRes.error : undefined;
    expect(hasErrorBeforeSubmit(symbolErr)).toBe(true);
    expect(snapshotOffscreenGuardian(symbolErr)).toEqual(validPayload);

    const nullProtoErrorRes = await raceCall(op_id => ({
      ok: false,
      op_id,
      error: Object.create(null),
      errorBeforeSubmit: true,
      errorOffscreenGuardian: validPayload
    }));
    expect(nullProtoErrorRes).toMatchObject({
      status: 'rejected',
      error: expect.objectContaining({ message: expect.stringContaining('unreadable error') })
    });
    const nullProtoErr = nullProtoErrorRes.status === 'rejected' ? nullProtoErrorRes.error : undefined;
    expect(hasErrorBeforeSubmit(nullProtoErr)).toBe(true);
    expect(snapshotOffscreenGuardian(nullProtoErr)).toEqual(validPayload);

    const throwingToStringRes = await raceCall(op_id => ({
      ok: false,
      op_id,
      errorName: 'WasmClientPoisonedError',
      error: {
        toString() {
          throw new Error('bad toString');
        }
      }
    }));
    expect(throwingToStringRes).toMatchObject({
      status: 'rejected',
      error: expect.objectContaining({
        reason: 'watchdog',
        cause: expect.objectContaining({ message: 'unreadable error' })
      })
    });
    expect(throwingToStringRes.status === 'rejected' ? throwingToStringRes.error : undefined).toBeInstanceOf(
      WasmClientPoisonedError
    );
  });

  it('routes storage-recovery note paging, public account import, and verified store restore over offscreen IPC', async () => {
    const { midenClientProxy, reloadOffscreenEndpointOverrides } = await loadProxy(true);
    const { encodeArg } = await import('./offscreen-codec');
    const { getEffectiveRpcUrl } = await import('lib/miden-chain/effective-endpoints');
    const { WalletStorageUnavailableError } = await import('../storage-health');
    const expectedRpcUrl = getEffectiveRpcUrl();
    const page = { files: ['AQID'], consumed: [['0xnote', '0xnull']], nextCursor: '0xnext' };

    // Pin recovery store while offscreen document is absent; next OFFSCREEN_CALL must carry it and a consistent source.
    fakeChrome.offscreen.hasDocument.mockResolvedValueOnce(false);
    await expect(reloadOffscreenEndpointOverrides({ rpcUrl: expectedRpcUrl, usesCedarStore: true })).resolves.toBe(
      false
    );

    let reloadSource: string | undefined;
    fakeChrome.offscreen.hasDocument.mockResolvedValueOnce(true);
    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { type: string; recoveryPinSource?: string }) => {
      expect(env.type).toBe('OFFSCREEN_RELOAD_ENDPOINTS');
      reloadSource = env.recoveryPinSource;
      expect(typeof reloadSource).toBe('string');
      expect(reloadSource!.length).toBeGreaterThan(0);
      return { ok: true };
    });
    await expect(reloadOffscreenEndpointOverrides({ rpcUrl: expectedRpcUrl, usesCedarStore: true })).resolves.toBe(
      true
    );

    // If assertLive throws before dispatch, no IPC call is sent.
    const abortBefore = new Error('aborted before dispatch');
    const sendCountBeforeAbort = fakeChrome.runtime.sendMessage.mock.calls.length;
    await expect(
      midenClientProxy.restoreVerifiedRecoveryStore({ accountStatesB64: ['AQID'], noteFilesB64: ['BAU='] }, () => {
        throw abortBefore;
      })
    ).rejects.toBe(abortBefore);
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledTimes(sendCountBeforeAbort);

    fakeChrome.runtime.sendMessage.mockImplementationOnce(
      async (env: {
        op_id: string;
        method: string;
        argsB64: string[];
        recoveryUsesCedarStore?: boolean;
        recoveryPinSource?: string;
      }) => {
        expect(env.method).toBe('listRecoveryNoteFilesPage');
        expect(env.recoveryUsesCedarStore).toBe(true);
        expect(env.recoveryPinSource).toBe(reloadSource);
        expect(env.argsB64).toEqual([
          encodeArg(null),
          encodeArg(['0xret']),
          encodeArg(['0xqid']),
          encodeArg(['0xqcom'])
        ]);
        return {
          ok: true,
          op_id: env.op_id,
          resultB64: Buffer.from(JSON.stringify(page)).toString('base64'),
          durationMs: 1
        };
      }
    );
    const pagePromise = midenClientProxy.listRecoveryNoteFilesPage({
      after: null,
      retainedIdentities: ['0xret'],
      quarantinedIds: ['0xqid'],
      quarantinedCommitments: ['0xqcom']
    });
    await flush();
    fireReady();
    await expect(pagePromise).resolves.toEqual(page);

    fakeChrome.runtime.sendMessage.mockImplementationOnce(
      async (env: { op_id: string; method: string; argsB64: string[] }) => {
        expect(env.method).toBe('restoreVerifiedRecoveryStore');
        expect(env.argsB64).toEqual([encodeArg(['AQID']), encodeArg(['BAU=', 'Bgc=']), encodeArg(expectedRpcUrl)]);
        return {
          ok: true,
          op_id: env.op_id,
          resultB64: Buffer.from(JSON.stringify({ verifiedAccounts: 1, verifiedNotes: 2 })).toString('base64'),
          durationMs: 1
        };
      }
    );
    const restorePromise = midenClientProxy.restoreVerifiedRecoveryStore({
      accountStatesB64: ['AQID'],
      noteFilesB64: ['BAU=', 'Bgc=']
    });
    await flush();
    fireReady();
    await expect(restorePromise).resolves.toEqual({ verifiedAccounts: 1, verifiedNotes: 2 });

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: true,
      op_id: env.op_id,
      resultB64: Buffer.from(JSON.stringify({ verifiedAccounts: 0, verifiedNotes: 0 })).toString('base64'),
      durationMs: 1
    }));
    const mismatchPromise = midenClientProxy
      .restoreVerifiedRecoveryStore({
        accountStatesB64: ['AQID'],
        noteFilesB64: []
      })
      .catch((error: unknown) => error);
    await flush();
    fireReady();
    expect(await mismatchPromise).toBeInstanceOf(WalletStorageUnavailableError);
  });

  it('runs importPublicAccountBytes directly in the caller realm without offscreen IPC', async () => {
    const fetchMock = jest.fn();
    jest.doMock('lib/miden/sdk/storage-recovery-ops', () => ({
      ...jest.requireActual('lib/miden/sdk/storage-recovery-ops'),
      fetchPublicAccountStateB64: (...args: unknown[]) => fetchMock(...args)
    }));
    try {
      const { midenClientProxy } = await loadProxy(true);
      const { getEffectiveRpcUrl } = await import('lib/miden-chain/effective-endpoints');
      const expectedRpcUrl = getEffectiveRpcUrl();
      fetchMock.mockResolvedValueOnce('AQID');
      await expect(midenClientProxy.importPublicAccountBytes('mtst1public')).resolves.toBe('AQID');
      expect(fetchMock).toHaveBeenCalledWith(expectedRpcUrl, 'mtst1public', expect.any(Function));
      expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();

      let live = true;
      fetchMock.mockImplementationOnce(async () => {
        live = false;
        return 'AQID';
      });
      await expect(
        midenClientProxy.importPublicAccountBytes('mtst1public', () => {
          if (!live) throw new Error('stale after fetch');
        })
      ).rejects.toMatchObject({ message: 'stale after fetch' });
      expect(fakeChrome.runtime.sendMessage).not.toHaveBeenCalled();
    } finally {
      jest.dontMock('lib/miden/sdk/storage-recovery-ops');
    }
  });

  it('chunks large note restores across bounded calls and downgrades concurrent reads during restore', async () => {
    const { midenClientProxy, markOpStarted } = await loadProxy(true);
    const { encodeArg } = await import('./offscreen-codec');
    const { getEffectiveRpcUrl } = await import('lib/miden-chain/effective-endpoints');
    const expectedRpcUrl = getEffectiveRpcUrl();
    const notes = Array.from({ length: 35 }, (_, i) => `n-${i}`);
    const sent: Array<{ op_id: string; method: string; argsB64: string[] }> = [];
    let releaseFirstChunk!: () => void;
    let firstChunkInFlight = false;

    fakeChrome.runtime.sendMessage.mockImplementation(
      async (env: { op_id: string; method: string; argsB64: string[] }) => {
        if (env.method === 'exportNote' || env.method === 'listRecoveryNoteFilesPage') return new Promise(() => {});
        sent.push({ op_id: env.op_id, method: env.method, argsB64: env.argsB64 });
        if (sent.length === 1) {
          markOpStarted(env.op_id);
          firstChunkInFlight = true;
          await new Promise<void>(resolve => {
            releaseFirstChunk = resolve;
          });
          firstChunkInFlight = false;
          return {
            ok: true,
            op_id: env.op_id,
            resultB64: Buffer.from(JSON.stringify({ verifiedAccounts: 1, verifiedNotes: 32 })).toString('base64'),
            durationMs: 1
          };
        }
        return {
          ok: true,
          op_id: env.op_id,
          resultB64: Buffer.from(JSON.stringify({ verifiedAccounts: 0, verifiedNotes: 3 })).toString('base64'),
          durationMs: 1
        };
      }
    );

    const restorePromise = midenClientProxy.restoreVerifiedRecoveryStore({
      accountStatesB64: ['AQID'],
      noteFilesB64: notes
    });
    await flush();
    fireReady();
    await flush();
    expect(firstChunkInFlight).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.argsB64).toEqual([encodeArg(['AQID']), encodeArg(notes.slice(0, 32)), encodeArg(expectedRpcUrl)]);

    // Concurrent reads (including listRecoveryNoteFilesPage) downgrade without closing offscreen while restore runs.
    jest.useFakeTimers();
    try {
      const readPromise = midenClientProxy.exportNote('note-1', 'Details' as any).catch((error: unknown) => error);
      const listPromise = midenClientProxy
        .listRecoveryNoteFilesPage({
          after: null,
          retainedIdentities: [],
          quarantinedIds: [],
          quarantinedCommitments: []
        })
        .catch((error: unknown) => error);
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(20_000);
      expect(((await readPromise) as Error).message).toMatch(/deadline-no-kill|aborted/i);
      expect(((await listPromise) as Error).message).toMatch(/deadline-no-kill|aborted/i);
      expect(fakeChrome.offscreen.closeDocument).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }

    releaseFirstChunk();
    await flush();
    await expect(restorePromise).resolves.toEqual({ verifiedAccounts: 1, verifiedNotes: 35 });
    expect(sent.filter(call => call.method === 'restoreVerifiedRecoveryStore')).toHaveLength(2);
    expect(sent.filter(call => call.method === 'restoreVerifiedRecoveryStore')[1]!.argsB64).toEqual([
      encodeArg([]),
      encodeArg(notes.slice(32)),
      encodeArg(expectedRpcUrl)
    ]);
  });

  it('rejects a recovery reload if superseded or RPC changes across awaits, and keeps failed unpins pending', async () => {
    docExists = true;
    const { midenClientProxy, reloadOffscreenEndpointOverrides } = await loadProxy(true);
    const endpoints = await import('lib/miden-chain/effective-endpoints');
    const { MIDEN_NETWORK_NAME } = await import('lib/miden-chain/networks-config');
    const originalRpcUrl = endpoints.getEffectiveRpcUrl();

    // Install a recovery pin, then fail an ordinary unpin while the document stays open.
    fakeChrome.runtime.sendMessage.mockResolvedValueOnce({ ok: true });
    await expect(reloadOffscreenEndpointOverrides({ rpcUrl: originalRpcUrl, usesCedarStore: true })).resolves.toBe(
      true
    );
    fakeChrome.runtime.sendMessage.mockResolvedValueOnce({ ok: false });
    await expect(reloadOffscreenEndpointOverrides()).resolves.toBe(false);

    // Next same-RPC call must send explicit null to clear offscreen instead of resending stale true.
    fakeChrome.runtime.sendMessage.mockImplementationOnce(
      async (env: { op_id: string; recoveryUsesCedarStore?: boolean | null }) => {
        expect(env.recoveryUsesCedarStore).toBeNull();
        return {
          ok: true,
          op_id: env.op_id,
          resultB64: Buffer.from(JSON.stringify({ files: [], consumed: [], nextCursor: null })).toString('base64'),
          durationMs: 1
        };
      }
    );
    const callPromise = midenClientProxy.listRecoveryNoteFilesPage({
      after: null,
      retainedIdentities: [],
      quarantinedIds: [],
      quarantinedCommitments: []
    });
    await flush();
    fireReady();
    await expect(callPromise).resolves.toEqual({ files: [], consumed: [], nextCursor: null });

    // Changing RPC while hasOffscreenDocument() is pending must reject and send no reload.
    const sendsBeforeRace = fakeChrome.runtime.sendMessage.mock.calls.length;
    let resolveHasDoc!: (open: boolean) => void;
    fakeChrome.offscreen.hasDocument.mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          resolveHasDoc = resolve;
        })
    );
    const racingReload = reloadOffscreenEndpointOverrides({ rpcUrl: originalRpcUrl, usesCedarStore: false });
    await flush();
    endpoints.adoptEndpointState({
      override: {
        ...endpoints.buildDefaultOverrideFor(MIDEN_NETWORK_NAME.MAINNET),
        rpcUrl: 'https://rpc.mainnet.miden.io'
      },
      feeFaucetId: undefined
    });
    resolveHasDoc(true);
    await expect(racingReload).rejects.toThrow('Wallet storage unavailable');
    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledTimes(sendsBeforeRace);
  });

  it('tags non-kill inline getMidenClient failures as errorBeforeSubmit when submitGate is supplied', async () => {
    const { midenClientProxy } = await loadProxy(false);
    const { hasErrorBeforeSubmit } = await import('lib/miden/sdk/sdk-error-code');
    G.__px.getMidenClient.mockRejectedValueOnce(new Error('client init failed'));
    const submitGate = jest.fn(async () => true);
    const err = await midenClientProxy
      .newTransaction('acct-1', new Uint8Array([1]), false, jest.fn(), undefined, submitGate)
      .catch((caught: unknown) => caught);
    expect(err).toEqual(new Error('client init failed'));
    expect(hasErrorBeforeSubmit(err)).toBe(true);
  });

  it('forwards validated errorTimeoutOrigin only for plain matching responses and annotates transport diagnostics on both call sites', async () => {
    const { midenClientProxy } = await loadProxy(true);
    const { snapshotOffscreenTransport, snapshotTimeoutOrigin } =
      await import('lib/telemetry/offscreen-deadline-diagnostics');

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'RPC "secret" timed out after 4000ms',
      errorTimeoutOrigin: 'rpc_timeout'
    }));
    const rpcPending = midenClientProxy.call('guardianPipeline', [], { deadlineMs: null }).catch((e: unknown) => e);
    await flush();
    fireReady();
    expect(snapshotTimeoutOrigin(await rpcPending)).toBe('rpc_timeout');

    for (const [errorName, error, origin] of [
      ['RpcTimeoutError', 'RPC "secret" timed out after 4000ms', 'rpc_timeout'],
      ['ProveWorkerError', 'Local prove failed in the prove worker (init-timeout)', 'prove_worker_init_timeout'],
      ['GuardianRequestTimeoutError', 'Guardian request failed', 'guardian_request_timeout'],
      ['GuardianProbeTimeoutError', 'probe timed out after 5000ms', 'guardian_request_timeout'],
      ['CustomTimeoutError', 'custom timeout wrapper', 'rpc_timeout']
    ] as const) {
      fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
        ok: false,
        op_id: env.op_id,
        error,
        errorName,
        errorTimeoutOrigin: origin
      }));
      const namedPending = midenClientProxy.call('guardianPipeline', [], { deadlineMs: null }).catch((e: unknown) => e);
      await flush();
      expect(snapshotTimeoutOrigin(await namedPending)).toBe(origin);
    }

    for (const reconstructed of ['WasmClientPoisonedError', 'StaleProofError'] as const) {
      fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
        ok: false,
        op_id: env.op_id,
        error: 'reconstructed failure',
        errorName: reconstructed,
        errorTimeoutOrigin: 'rpc_timeout'
      }));
      const recPending = midenClientProxy.call('guardianPipeline', [], { deadlineMs: null }).catch((e: unknown) => e);
      await flush();
      expect(snapshotTimeoutOrigin(await recPending)).toBeUndefined();
    }

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => {
      const resp = { ok: false, op_id: env.op_id, error: 'timeout', errorTimeoutOrigin: 'rpc_timeout' };
      Object.defineProperty(resp, 'errorName', { get: () => 'RpcTimeoutError', enumerable: true });
      return resp;
    });
    const getterPending = midenClientProxy.call('guardianPipeline', [], { deadlineMs: null }).catch((e: unknown) => e);
    await flush();
    expect(snapshotTimeoutOrigin(await getterPending)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) =>
      Object.assign(Object.create({ errorName: 'RpcTimeoutError' }), {
        ok: false,
        op_id: env.op_id,
        error: 'timeout',
        errorTimeoutOrigin: 'rpc_timeout'
      })
    );
    const inheritedPending = midenClientProxy
      .call('guardianPipeline', [], { deadlineMs: null })
      .catch((e: unknown) => e);
    await flush();
    expect(snapshotTimeoutOrigin(await inheritedPending)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'timeout',
      errorName: 123,
      errorTimeoutOrigin: 'rpc_timeout'
    }));
    const nonStringPending = midenClientProxy
      .call('guardianPipeline', [], { deadlineMs: null })
      .catch((e: unknown) => e);
    await flush();
    expect(snapshotTimeoutOrigin(await nonStringPending)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async () => ({
      ok: false,
      op_id: 'mismatched-op-id',
      error: 'timeout',
      errorName: 'RpcTimeoutError',
      errorTimeoutOrigin: 'rpc_timeout'
    }));
    const mismatchPending = midenClientProxy
      .call('guardianPipeline', [], { deadlineMs: null })
      .catch((e: unknown) => e);
    await flush();
    expect(snapshotTimeoutOrigin(await mismatchPending)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'timeout',
      errorTimeoutOrigin: 'invalid_origin'
    }));
    const badPending = midenClientProxy.call('guardianPipeline', [], { deadlineMs: null }).catch((e: unknown) => e);
    await flush();
    expect(snapshotTimeoutOrigin(await badPending)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async (env: { op_id: string }) => ({
      ok: false,
      op_id: env.op_id,
      error: 'timeout',
      errorTimeoutOrigin: 'unclassified'
    }));
    const unclassifiedPending = midenClientProxy
      .call('guardianPipeline', [], { deadlineMs: null })
      .catch((e: unknown) => e);
    await flush();
    expect(snapshotTimeoutOrigin(await unclassifiedPending)).toBeUndefined();

    fakeChrome.runtime.sendMessage.mockImplementationOnce(async () => {
      throw new Error('The message channel closed unexpectedly.');
    });
    const asyncPending = midenClientProxy.call('getAccount', ['a'], { deadlineMs: null }).catch((e: unknown) => e);
    await flush();
    expect(snapshotOffscreenTransport(await asyncPending)).toEqual({
      offscreenTransportCallSite: 'async_reject',
      offscreenTransportErrorKind: 'error',
      offscreenTransportMessageShape: 'port_or_channel'
    });

    fakeChrome.runtime.sendMessage.mockImplementationOnce(() => {
      throw new TypeError('Message exceeded maximum allowed size');
    });
    const syncPending = midenClientProxy.call('getAccount', ['a'], { deadlineMs: null }).catch((e: unknown) => e);
    await flush();
    expect(snapshotOffscreenTransport(await syncPending)).toEqual({
      offscreenTransportCallSite: 'sync_throw',
      offscreenTransportErrorKind: 'type_error',
      offscreenTransportMessageShape: 'message_size'
    });
  });
});
