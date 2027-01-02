import { EXPIRATION_DELTA_BLOCKS } from 'lib/miden/helpers';
import { installHiddenDocument, type HiddenDocument } from 'lib/mobile/testing/hidden-document';

import { APPLY_RETRY_DELAYS_MS } from './apply-after-submit';
import { DELEGATED_PROVE_TIMEOUT_MS } from './delegated-prove-timeout';
import type { AccountChainState } from '../guardian/recovery-verification';

type MidenClientInterfaceType = import('./miden-client-interface').MidenClientInterface;
// The shared native-HTTP recorder (guardian/__mocks__/native-http), the instance the code under test imported.
const requireProbes = () =>
  jest.requireMock<typeof import('../guardian/__mocks__/native-http')>('../guardian/native-http');

jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual('lib/miden-chain/native-asset'),
  recordSyncedFeeFaucetId: jest.fn(async () => true)
}));

describe('MidenClientInterface', () => {
  afterEach(() => {
    // doMock survives resetModules; only the store-name case below registers this one.
    jest.dontMock('./store-name');
    jest.resetModules();
    jest.clearAllMocks();
  });

  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  beforeEach(() => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  const fakeTransactionResult = {
    executedTransaction: () => ({
      id: () => ({ toHex: () => 'tx-hex' }),
      outputNotes: () => ({ notes: () => [] }),
      inputNotes: () => ({ notes: () => [] })
    }),
    serialize: () => new Uint8Array([7])
  };

  function buildFakeMidenClient(overrides: Record<string, any> = {}) {
    return {
      accounts: {
        create: jest.fn(async () => ({ id: () => 'id' })),
        get: jest.fn(async () => 'acc'),
        list: jest.fn(async () => ['acc']),
        import: jest.fn(async () => ({ id: () => 'id' })),
        ...overrides.accounts
      },
      notes: {
        list: jest.fn(async () => [
          {
            id: () => ({ toString: () => 'note-1' }),
            metadata: () => ({
              noteType: () => 'type',
              sender: () => 'sender'
            }),
            nullifier: () => 'nullifier',
            state: () => 'state',
            details: () => ({
              assets: () => ({
                fungibleAssets: () => [
                  {
                    amount: () => ({ toString: () => '10' }),
                    faucetId: () => 'faucet'
                  }
                ],
                nonFungibleAssets: () => []
              })
            })
          }
        ]),
        listAvailable: jest.fn(async () => []),
        import: jest.fn(async () => 'note'),
        export: jest.fn(async () => ({ serialize: () => new Uint8Array([1]) })),
        sendPrivateOutput: jest.fn(async () => undefined),
        sendPrivate: jest.fn(async () => undefined),
        ...overrides.notes
      },
      transactions: {
        send: jest.fn(async () => ({ txId: 'tx-id', result: fakeTransactionResult })),
        consume: jest.fn(async () => ({ txId: 'tx-id', result: fakeTransactionResult })),
        submit: jest.fn(async () => ({ txId: 'tx-id', result: fakeTransactionResult })),
        // Staged pipeline used by the non-offscreen send path:
        // executeRequest → prove → submit → apply.
        executeRequest: jest.fn(async () => ({
          id: 'tx-id',
          result: fakeTransactionResult,
          prove: jest.fn(async () => ({
            submit: jest.fn(async () => ({ apply: jest.fn(async () => undefined) }))
          }))
        })),
        list: jest.fn(async () => [
          { accountId: () => 'id', serialize: () => new Uint8Array([9]) },
          { accountId: () => 'other', serialize: () => new Uint8Array([9]) }
        ]),
        waitFor: jest.fn(async () => {}),
        ...overrides.transactions
      },
      // The non-offscreen send reads the sender's account through the inner raw client, for the
      // vault key that carries the outgoing asset's callback flag, and builds its request with
      // `buildSendTransactionRequest`; without `getAccount` the send path throws. The staged consume
      // reads its notes and builds its request here too (#1233).
      _withInnerWebClient: jest.fn(async (fn: (inner: any) => Promise<any>) =>
        fn(
          overrides.__inner ?? {
            getAccount: jest.fn(async () => ({ vault: jest.fn() })),
            getInputNote: jest.fn(async (id: string) => ({ toNote: () => ({ note: id }) })),
            newConsumeTransactionRequest: jest.fn(async () => ({ serialize: () => new Uint8Array([8]) }))
          }
        )
      ),
      feeFaucetId: jest.fn(async () => ({ toString: () => '0x817edea77acc5d71616e493afecea3' })),
      sync: jest.fn(async () => ({ blockNum: () => 5 })),
      getSyncHeight: jest.fn(async () => 5),
      storeIdentifier: jest.fn(() => 'test-store'),
      terminate: jest.fn(),
      defaultProver: null,
      ...overrides
    };
  }

  /**
   * A staged write as the fake client runs it (#1233): every attempt's `prove` runs `onProve` with
   * the options it was given, and a proof submits and applies.
   */
  function stagedExecuteRequest(onProve: (options?: { prover?: unknown }) => void | Promise<void> = () => {}) {
    const apply = jest.fn(async () => undefined);
    const submit = jest.fn(async () => ({ apply }));
    const prove = jest.fn(async (options?: { prover?: unknown }) => {
      await onProve(options);
      return { submit };
    });
    const executeRequest = jest.fn(async (_account: unknown, _request: unknown) => ({
      id: 'tx-id',
      result: fakeTransactionResult,
      prove
    }));
    return { executeRequest, prove, submit, apply };
  }

  /** The SDK and id helpers a staged consume or swap reaches, stubbed for a test account id (#1233). */
  function mockStagedSdk(sdk: Record<string, unknown> = {}, helpers: Record<string, unknown> = {}) {
    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteType: { Private: 0, Public: 1 },
      TransactionProver: { newLocalProver: jest.fn(() => 'local') },
      TransactionRequest: { deserialize: jest.fn(() => ({})) },
      ...sdk
    }));
    jest.doMock('./helpers', () => ({
      getBech32AddressFromAccountId: (id: any) => String(id),
      walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
      buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) })),
      buildPswapCreateRequest: jest.fn(() => ({ kind: 'pswap', serialize: () => new Uint8Array([4]) })),
      buildConsumeTransactionRequest: jest.fn(() => ({ kind: 'consume', serialize: () => new Uint8Array([7]) })),
      ...helpers
    }));
    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));
  }

  /**
   * Settles a write whose apply may fail after its submit, with the apply retry's waits run on fake
   * timers so they cost no real time (#1233). Resolves to the write's result or its rejection.
   */
  async function settleThroughApplyRetry(write: () => Promise<unknown>): Promise<unknown> {
    jest.useFakeTimers();
    try {
      const settled = write().catch((caught: unknown) => caught);
      await jest.advanceTimersByTimeAsync(APPLY_RETRY_DELAYS_MS.reduce((total, ms) => total + ms, 0));
      return await settled;
    } finally {
      jest.useRealTimers();
    }
  }

  describe('full input note export', () => {
    async function exportHarness(input: unknown) {
      mockStagedSdk({
        NoteExportFormat: { Id: 'Id', Full: 'Full', Details: 'Details' },
        NoteFile: { fromInputNote: () => ({ serialize: () => new Uint8Array([4, 5]) }) }
      });
      const { MidenClientInterface } = await import('./miden-client-interface');
      const { NoteExportType } = jest.requireActual<typeof import('./constants')>('./constants');
      const client = Object.create(MidenClientInterface.prototype) as MidenClientInterfaceType;
      const notes = {
        get: jest.fn(async () => input),
        export: jest.fn(async () => {
          if (input) throw new Error('No output note found');
          return { serialize: () => new Uint8Array([1, 2]) };
        })
      };
      client.client = { notes } as unknown as MidenClientInterfaceType['client'];
      return { client, notes, full: NoteExportType.FULL };
    }

    it('exports an authenticated received note that has no output record', async () => {
      const { client, full } = await exportHarness({ isAuthenticated: () => true, toInputNote: () => ({}) });
      await expect(client.exportNote('received', full)).resolves.toEqual(new Uint8Array([4, 5]));
    });

    it('rejects an input note without its inclusion proof', async () => {
      const { client, full } = await exportHarness({ isAuthenticated: () => false });
      await expect(client.exportNote('received', full)).rejects.toThrow('Input note is not authenticated');
    });

    it('checks ownership before touching an input record returned after an await', async () => {
      const input = { isAuthenticated: jest.fn(() => true), toInputNote: jest.fn() };
      const { client, full } = await exportHarness(input);
      await expect(
        client.exportNote('received', full, () => {
          throw new Error('retired hold');
        })
      ).rejects.toThrow('retired hold');
      expect(input.isAuthenticated).not.toHaveBeenCalled();
      expect(input.toInputNote).not.toHaveBeenCalled();
    });

    it('preserves full output export when no received record exists', async () => {
      const { client, full } = await exportHarness(null);
      await expect(client.exportNote('sent', full)).resolves.toEqual(new Uint8Array([1, 2]));
    });
  });

  it('creates a client with provided callbacks', async () => {
    const fakeMidenClient = buildFakeMidenClient();
    const createMock = jest.fn(async () => fakeMidenClient);
    // The realm client opens the store the resolver names (#2086).
    const sdkStoreNameFor = jest.fn(async () => 'MidenClientDB_mcst');
    jest.doMock('./store-name', () => ({ sdkStoreNameFor }));

    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      MidenClient: { create: createMock, createMock: jest.fn() },
      NoteFile: { deserialize: jest.fn(() => ({ noteType: () => 'NoteId', free: jest.fn() })) },
      AccountFile: { deserialize: jest.fn(() => ({})) },
      NoteExportFormat: { Id: 'Id', Full: 'Full', Details: 'Details' },
      NoteType: { Private: 'Private', Public: 'Public' },
      TransactionRequest: { deserialize: jest.fn(() => ({})) },
      TransactionProver: {
        newRemoteProver: jest.fn(() => 'remote'),
        newLocalProver: jest.fn(() => 'local')
      },
      getWasmOrThrow: jest.fn(async () => ({
        AccountId: {
          fromHex: jest.fn((id: string) => id),
          fromBech32: jest.fn((id: string) => id)
        },
        NoteType: { Public: 'public', Private: 'private' }
      })),
      WasmWebClient: {
        createClient: jest.fn(async () => ({
          getConsumableNotes: jest.fn(async () => []),
          terminate: jest.fn()
        }))
      },
      exportStore: jest.fn(async () => '{"version":1,"data":"dump"}'),
      importStore: jest.fn()
    }));
    jest.doMock('lib/miden-chain/effective-endpoints', () => ({
      getEffectiveNetworkName: () => 'localnet',
      getEffectiveRpcUrl: () => 'rpc-local',
      getEffectiveProverUrl: () => undefined,
      getEffectiveNoteTransportUrl: () => undefined,
      getEffectiveFeeFaucetId: () => '0xfee'
    }));
    jest.doMock('./constants', () => ({ ...jest.requireActual('./constants'), NoteExportType: {} }));
    jest.doMock('./helpers', () => ({
      getBech32AddressFromAccountId: (id: any) => String(id),
      walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
      buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) })),
      buildConsumeTransactionRequest: jest.fn(() => ({ kind: 'consume', serialize: () => new Uint8Array([7]) }))
    }));
    jest.doMock('../helpers', () => ({
      // Real `isPrivateNoteType`: it is the note-type validation under test on
      // the send paths below, so stubbing it would make those assertions vacuous.
      ...jest.requireActual('../helpers'),
      getNoteRecallableAtMs: jest.fn(() => undefined),
      toNoteType: jest.fn()
    }));
    jest.doMock('../db/types', () => ({
      ConsumeTransaction: class {},
      SendTransaction: class {}
    }));
    jest.doMock('screens/onboarding/types', () => ({
      WalletType: { OnChain: 'on-chain', OffChain: 'off-chain' }
    }));
    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const { withWasmClientLock } = await import('./miden-client');
    const { snapshotCrashDiagnostics } = await import('lib/telemetry/crash-diagnostics');
    const initializationFailure = new Error('SDK startup failed');
    for (const useWorker of [true, false]) {
      createMock.mockRejectedValueOnce(initializationFailure);
      await expect(MidenClientInterface.create({ useWorker })).rejects.toBe(initializationFailure);
      expect(snapshotCrashDiagnostics(initializationFailure)).toEqual({
        operation: 'sdk_initialize',
        stage: 'client_create',
        workerMode: useWorker ? 'enabled' : 'disabled',
        clientRole: 'primary'
      });
    }
    // A trap adds its memory evidence; outside an isolated extension page shared probes and views read as unavailable.
    const trap = new WebAssembly.RuntimeError('unreachable');
    createMock.mockRejectedValueOnce(trap);
    await expect(MidenClientInterface.create({ useWorker: true })).rejects.toBe(trap);
    expect(snapshotCrashDiagnostics(trap)).toEqual({
      operation: 'sdk_initialize',
      stage: 'client_create',
      workerMode: 'enabled',
      clientRole: 'primary',
      sharedMemoryProbe: 'unavailable',
      nonSharedMemoryProbe: 'grew',
      sharedSmallMemoryProbe: 'unavailable',
      extensionViews: 'unavailable',
      currentExtensionView: 'unavailable',
      offscreenViewOpen: 'unavailable'
    });
    // Worker-deserialized RuntimeError (plain Error with name "RuntimeError") gets startup evidence only when useWorker is true.
    const workerTrap = new Error('unreachable');
    workerTrap.name = 'RuntimeError';
    createMock.mockRejectedValueOnce(workerTrap);
    await expect(MidenClientInterface.create({ useWorker: true })).rejects.toBe(workerTrap);
    expect(snapshotCrashDiagnostics(workerTrap)).toEqual({
      operation: 'sdk_initialize',
      stage: 'client_create',
      workerMode: 'enabled',
      clientRole: 'primary',
      sharedMemoryProbe: 'unavailable',
      nonSharedMemoryProbe: 'grew',
      sharedSmallMemoryProbe: 'unavailable',
      extensionViews: 'unavailable',
      currentExtensionView: 'unavailable',
      offscreenViewOpen: 'unavailable'
    });
    const nonWorkerSpoof = new Error('unreachable');
    nonWorkerSpoof.name = 'RuntimeError';
    createMock.mockRejectedValueOnce(nonWorkerSpoof);
    await expect(MidenClientInterface.create({ useWorker: false })).rejects.toBe(nonWorkerSpoof);
    expect(snapshotCrashDiagnostics(nonWorkerSpoof)).toEqual({
      operation: 'sdk_initialize',
      stage: 'client_create',
      workerMode: 'disabled',
      clientRole: 'primary'
    });
    const workerPlainError = new Error('unreachable');
    createMock.mockRejectedValueOnce(workerPlainError);
    await expect(MidenClientInterface.create({ useWorker: true })).rejects.toBe(workerPlainError);
    expect(snapshotCrashDiagnostics(workerPlainError)).toEqual({
      operation: 'sdk_initialize',
      stage: 'client_create',
      workerMode: 'enabled',
      clientRole: 'primary'
    });
    createMock.mockClear();
    const insertKeyCallback = jest.fn();
    const client = await MidenClientInterface.create({
      seed: new Uint8Array([1, 2, 3]),
      insertKeyCallback
    });

    expect(sdkStoreNameFor).toHaveBeenCalledWith('rpc-local');
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        rpcUrl: 'rpc-local',
        storeName: 'MidenClientDB_mcst',
        seed: expect.any(Uint8Array),
        keystore: expect.objectContaining({
          insertKey: insertKeyCallback
        })
      })
    );

    // smoke a few methods
    await client.createMidenWallet('on-chain' as any, new Uint8Array([4]));
    await client.importPublicMidenWalletFromSeed(new Uint8Array([5]));
    await withWasmClientLock(hold => client.importNoteBytes(new Uint8Array([1, 2]), hold));
    await client.getInputNoteDetails();
    await client.getConsumableNotes('id');
    await client.exportNote('note', {} as any);
    await client.getTransactionsForAccount('id');
    await client.exportDb();
    await client.importDb('{"version":1,"data":"dump"}');
    await client.sendTransaction({
      accountId: 'id',
      amount: BigInt(1),
      secondaryAccountId: 'recip',
      faucetId: 'faucet',
      noteType: 'public' as any,
      type: 'send',
      extraInputs: { recallBlocks: 1 },
      status: 0,
      initiatedAt: Math.floor(Date.now() / 1000),
      displayIcon: 'SEND'
    } as any);
    await client.consumeNoteId({
      accountId: 'id',
      noteId: 'note',
      faucetId: 'f',
      type: 'consume'
    } as any);
    await client.newTransaction('acc-id', new Uint8Array([1, 2]));

    // Freed last: a disposed client refuses to submit a write (#1233).
    client.free();
    expect(client.client.terminate).toBeDefined();
  });

  describe('the SDK observation sink', () => {
    /**
     * Every option `MidenClientInterface.create` may pass. Pinned as an exact
     * set rather than as a set of `objectContaining` assertions, because the
     * property that matters here is an ABSENCE: the SDK's high-fidelity
     * observation channel is opt-in at construction, and the wallet's promise
     * is that it never asks for it. A guard naming that flag would itself
     * break `guarantees.test.ts`, which forbids the name anywhere in `src`.
     * An exact key set forbids it — and anything else new — without naming it.
     */
    const CREATE_OPTION_KEYS = [
      'feeFaucetId',
      'indexedDb',
      'keystore',
      'noteTransportMaxRetries',
      'noteTransportUrl',
      'observer',
      'proverUrl',
      'rpcUrl',
      'seed',
      'useWorker'
    ];

    async function createAndCaptureOptions(noteTransportUrl?: string) {
      const createMock = jest.fn(async (_options: Record<string, unknown>) => buildFakeMidenClient());
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        MidenClient: { create: createMock, createMock: jest.fn() },
        TransactionProver: { newLocalProver: jest.fn(() => 'local') }
      }));
      jest.doMock('lib/miden-chain/effective-endpoints', () => ({
        getEffectiveNetworkName: () => 'localnet',
        getEffectiveRpcUrl: () => 'rpc-local',
        getEffectiveProverUrl: () => undefined,
        getEffectiveNoteTransportUrl: () => noteTransportUrl,
        getEffectiveFeeFaucetId: () => '0xfee'
      }));
      jest.doMock('lib/miden/activity/connectivity-state', () => ({
        markConnectivityIssue: jest.fn(),
        clearConnectivityIssue: jest.fn()
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      await MidenClientInterface.create({});
      const options: Record<string, unknown> = createMock.mock.calls[0]?.[0] ?? {};
      return options;
    }

    it('registers an observer at client construction', async () => {
      expect(typeof (await createAndCaptureOptions()).observer).toBe('function');
    });

    it('passes exactly the options it means to, so no observation flag can be added unnoticed', async () => {
      expect(Object.keys(await createAndCaptureOptions()).sort()).toEqual(CREATE_OPTION_KEYS);
    });

    it('relays through its transport with no in-call retries, leaving every retry to the delivery sweep', async () => {
      const options = await createAndCaptureOptions('https://transport.test');
      expect(options.noteTransportUrl).toBe('https://transport.test');
      expect(options.noteTransportMaxRetries).toBe(0);
    });

    it('passes the same zero without a transport, where the client makes no send at all', async () => {
      const options = await createAndCaptureOptions();
      expect(options.noteTransportUrl).toBeUndefined();
      expect(options.noteTransportMaxRetries).toBe(0);
    });

    it('forwards indexedDb.onFailure payload to reportSdkStorageFailure while alive and suppresses after free()', async () => {
      const reportSdkStorageFailure = jest.fn(async () => undefined);
      const createMock = jest.fn(async (_options: Record<string, unknown>) => buildFakeMidenClient());
      jest.doMock('./storage-recovery-bridge', () => ({
        ...jest.requireActual('./storage-recovery-bridge'),
        reportSdkStorageFailure
      }));
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        MidenClient: { create: createMock, createMock: jest.fn() },
        TransactionProver: { newLocalProver: jest.fn(() => 'local') }
      }));
      jest.doMock('lib/miden-chain/effective-endpoints', () => ({
        getEffectiveNetworkName: () => 'localnet',
        getEffectiveRpcUrl: () => 'rpc-local',
        getEffectiveProverUrl: () => undefined,
        getEffectiveNoteTransportUrl: () => undefined,
        getEffectiveFeeFaucetId: () => '0xfee'
      }));
      jest.doMock('lib/miden/activity/connectivity-state', () => ({
        markConnectivityIssue: jest.fn(),
        clearConnectivityIssue: jest.fn()
      }));

      try {
        const { MidenClientInterface } = await import('./miden-client-interface');
        const instance = await MidenClientInterface.create({});
        const options = createMock.mock.calls[0]?.[0] as { indexedDb?: { onFailure?: (failure: unknown) => void } };
        const onFailure = options?.indexedDb?.onFailure;
        expect(typeof onFailure).toBe('function');

        const firstFailure = { kind: 'quota', phase: 'write', errorName: 'QuotaExceededError' };
        onFailure?.(firstFailure);
        expect(reportSdkStorageFailure).toHaveBeenCalledTimes(1);
        expect(reportSdkStorageFailure).toHaveBeenCalledWith(firstFailure);

        instance.free();
        onFailure?.({ kind: 'io', phase: 'commit', errorName: 'UnknownError' });
        expect(reportSdkStorageFailure).toHaveBeenCalledTimes(1);
      } finally {
        jest.dontMock('./storage-recovery-bridge');
      }
    });

    /**
     * Drive a delegated consume whose prove reports one SDK prove step, the way the real client
     * does inside a staged consume's prove (#1233). Returns the prove ring so the caller can assert
     * what the attempt collected.
     */
    async function runProveWithObservation(options: { failFirstCall?: boolean } = {}) {
      mockStagedSdk();
      const proveTelemetry = await import('./prove-telemetry');
      proveTelemetry.__resetProveTelemetryForTest();

      let call = 0;
      const staged = stagedExecuteRequest(() => {
        call++;
        const failed = options.failFirstCall === true && call === 1;
        proveTelemetry.recordSdkProveStep({ durationMs: failed ? 8_000 : 2_000, failed });
        if (failed) throw new Error('remote prover unreachable');
      });

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(
        buildFakeMidenClient({ transactions: { executeRequest: staged.executeRequest } }) as any,
        'net'
      );
      await client.consumeNoteId({
        accountId: 'acc-id',
        noteId: 'note-1',
        type: 'consume',
        delegateTransaction: true
      } as any);

      return proveTelemetry;
    }

    it('attributes the SDK-measured prove step to the wallet prove attempt around it', async () => {
      const proveTelemetry = await runProveWithObservation();
      const ring = proveTelemetry.getProveTelemetry();

      expect(ring).toHaveLength(1);
      expect(ring[0]?.proveStepMs).toBe(2_000);
      expect(ring[0]?.proveStepFailed).toBeUndefined();
    });

    it('sums both prove steps across a delegate failure and its local re-prove', async () => {
      const proveTelemetry = await runProveWithObservation({ failFirstCall: true });
      const ring = proveTelemetry.getProveTelemetry();

      expect(ring).toHaveLength(1);
      expect(ring[0]?.fellBack).toBe(true);
      expect(ring[0]?.proveStepMs).toBe(10_000);
      expect(ring[0]?.proveStepFailed).toBe(true);
    });

    it('closes the attempt when the prove throws, so a later step is not attributed to it', async () => {
      mockStagedSdk();

      const proveTelemetry = await import('./prove-telemetry');
      proveTelemetry.__resetProveTelemetryForTest();

      const staged = stagedExecuteRequest(() => {
        throw new Error('note has already been consumed');
      });
      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(
        buildFakeMidenClient({ transactions: { executeRequest: staged.executeRequest } }) as any,
        'net'
      );

      await expect(
        client.consumeNoteId({ accountId: 'a', noteId: 'n', type: 'consume', delegateTransaction: false } as any)
      ).rejects.toThrow('note has already been consumed');

      // Had the failed attempt been left open, this step would arrive in an
      // ambiguous two-attempt window and be dropped rather than attributed.
      const next = proveTelemetry.beginProveAttempt();
      proveTelemetry.recordSdkProveStep({ durationMs: 5_000, failed: false });
      const entry = next.record({ path: 'local', durationMs: 10, fellBack: false });
      expect(entry?.proveStepMs).toBe(5_000);
    });
  });

  it('records the synchronized protocol faucet before returning the original summary', async () => {
    const summary = { blockNum: () => 27152 };
    const fakeMidenClient = buildFakeMidenClient({
      sync: jest.fn(async () => summary),
      feeFaucetId: jest.fn(async () => ({ toString: () => 'synced-fee-id' }))
    });
    const publication = jest.fn(async () => true);
    jest.doMock('lib/miden-chain/native-asset', () => ({
      ...jest.requireActual('lib/miden-chain/native-asset'),
      recordSyncedFeeFaucetId: publication
    }));
    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      MidenClient: { create: jest.fn(async () => fakeMidenClient) }
    }));
    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = await MidenClientInterface.create();
    await expect(client.syncState()).resolves.toBe(summary);
    expect(publication).toHaveBeenCalledWith('synced-fee-id', expect.any(Object), expect.any(Function));
  });

  it('creates client from existing MidenClient using fromClient', async () => {
    const fakeMidenClient = buildFakeMidenClient();

    jest.doMock('./helpers', () => ({
      getBech32AddressFromAccountId: (id: any) => String(id),
      walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
      buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
    }));
    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    expect(client.network).toBe('testnet');
    expect(client.client).toBe(fakeMidenClient);

    // Test passthrough methods
    await client.getAccount('acc-id');
    expect(fakeMidenClient.accounts.get).toHaveBeenCalled();

    await client.getAccounts();
    expect(fakeMidenClient.accounts.list).toHaveBeenCalled();

    await client.getInputNotes();
    expect(fakeMidenClient.notes.list).toHaveBeenCalled();

    await client.syncState();
    expect(fakeMidenClient.sync).toHaveBeenCalled();

    await client.importAccountById('acc-123');
    expect(fakeMidenClient.accounts.import).toHaveBeenCalled();
  });

  it('uses the SDK available-note listing for mock clients', async () => {
    const availableNote = { id: 'available-note' };
    const fakeMidenClient = buildFakeMidenClient({
      notes: {
        listAvailable: jest.fn(async () => [availableNote])
      }
    });

    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client: MidenClientInterfaceType = Reflect.apply(MidenClientInterface.fromClient, MidenClientInterface, [
      fakeMidenClient,
      'mock'
    ]);

    await expect(client.getConsumableNotes('mock-account')).resolves.toEqual([availableNote]);
    expect(fakeMidenClient.notes.listAvailable).toHaveBeenCalledWith({ account: 'mock-account' });
  });

  it('getInputNoteDetails skips partial notes whose id() is undefined', async () => {
    const fakeMidenClient = buildFakeMidenClient();
    // A partial (metadata-less) record: id() returns undefined until sync
    // completes the note. It must be filtered out, not crash the mapper.
    fakeMidenClient.notes.list = jest.fn(
      async (): Promise<any[]> => [
        { id: () => undefined, nullifier: () => undefined },
        {
          id: () => ({ toString: () => 'note-2' }),
          metadata: () => ({
            noteType: () => 'type',
            sender: () => 'sender'
          }),
          nullifier: () => 'nullifier',
          state: () => 'state',
          details: () => ({
            assets: () => ({
              fungibleAssets: () => [],
              nonFungibleAssets: () => []
            })
          })
        }
      ]
    );

    jest.doMock('./helpers', () => ({
      getBech32AddressFromAccountId: (id: any) => String(id),
      walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
      buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
    }));
    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    const details = await client.getInputNoteDetails();
    expect(details).toHaveLength(1);
    expect(details[0]?.noteId).toBe('note-2');
  });

  it('getInputNoteDetails lists the NFTs of a note, with their faucet and short asset id (#1600)', async () => {
    const fakeMidenClient = buildFakeMidenClient();
    fakeMidenClient.notes.list = jest.fn(
      async (): Promise<any[]> => [
        {
          id: () => ({ toString: () => 'note-nft' }),
          metadata: () => ({ noteType: () => 'type', sender: () => 'sender' }),
          nullifier: () => 'nullifier',
          state: () => 'state',
          details: () => ({
            assets: () => ({
              fungibleAssets: () => [],
              nonFungibleAssets: () => [
                { faucetId: () => 'nft-faucet', intoWord: () => ({ toHex: () => `0x${'ab'.repeat(32)}` }) }
              ]
            })
          })
        }
      ]
    );
    jest.doMock('./helpers', () => ({
      getBech32AddressFromAccountId: (id: any) => String(id),
      walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
      buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
    }));
    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    const [note] = await client.getInputNoteDetails();
    expect(note?.assets).toEqual([]);
    expect(note?.standardPayment).toBe(false);
    expect(note?.nonFungibleAssets).toEqual([{ faucetId: 'nft-faucet', assetId: '0xabababab\u2026ababab' }]);
  });

  // The id `importNoteBytes` returns for a details-only file is no note id, so the store cannot look it up (#1389).
  describe('getDetailsCommitmentMatches', () => {
    // Pending fixture records need an id so the candidate query can list them before they have metadata.
    const record = (commitment: string, noteId: string, committed = true) => ({
      id: () => ({ toString: () => noteId }),
      nullifier: () => (committed ? `nf-${noteId}` : undefined),
      metadata: () => (committed ? { noteType: () => 'type', sender: () => 'sender' } : undefined),
      state: () => 'state',
      details: jest.fn(() => ({
        commitment,
        assets: () => ({ fungibleAssets: () => [], nonFungibleAssets: () => [] })
      }))
    });

    const clientListing = async (records: ReturnType<typeof record>[]) => {
      const fakeMidenClient = buildFakeMidenClient();
      fakeMidenClient.notes.list = jest.fn(async (query?: { ids?: string[] }) =>
        records.filter(note => query?.ids === undefined || query.ids.includes(note.id().toString()))
      );
      jest.doMock('./note-details-commitment', () => ({
        ...jest.requireActual('./note-details-commitment'),
        noteDetailsCommitment: jest.fn((details: { commitment: string }) => details.commitment)
      }));
      jest.doMock('./helpers', () => ({
        getBech32AddressFromAccountId: (id: any) => String(id),
        walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
        accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
        canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
        buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
      }));
      jest.doMock('lib/miden/activity/connectivity-state', () => ({
        markConnectivityIssue: jest.fn(),
        clearConnectivityIssue: jest.fn()
      }));
      const { MidenClientInterface } = await import('./miden-client-interface');
      return { fakeMidenClient, client: MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet') };
    };

    it('answers the committed records with the commitment, in any spelling, and counts the uncommitted ones', async () => {
      const { fakeMidenClient, client } = await clientListing([
        record('abc1', '0xcommitted'),
        record('abc1', '0xpending', false),
        record('other', '0xunrelated')
      ]);
      const assertLive = jest.fn();

      const matches = await client.getDetailsCommitmentMatches(['0xABC1'], ['0xcommitted', '0xpending'], assertLive);

      expect(fakeMidenClient.notes.list).toHaveBeenCalledWith({ ids: ['0xcommitted', '0xpending'] });
      expect(assertLive).toHaveBeenCalledTimes(1);
      expect(matches[0]?.uncommitted).toBe(1);
      expect(matches[0]?.notes).toEqual([
        expect.objectContaining({ noteId: '0xcommitted', nullifier: 'nf-0xcommitted' })
      ]);
    });

    it('answers each commitment from one listing, in the order asked', async () => {
      const records = [
        record('abc1', '0xone'),
        record('def2', '0xtwo'),
        record('abc1', '0xthree'),
        record('abc1', '0xoutside')
      ];
      const { fakeMidenClient, client } = await clientListing(records);

      const matches = await client.getDetailsCommitmentMatches(
        ['0xDEF2', '0xabc1', '0xnone'],
        ['0xone', '0xtwo', '0xthree'],
        jest.fn()
      );

      expect(fakeMidenClient.notes.list).toHaveBeenCalledTimes(1);
      expect(matches.map(match => match.notes.map(note => note.noteId))).toEqual([['0xtwo'], ['0xone', '0xthree'], []]);
      const { noteDetailsCommitment } = await import('./note-details-commitment');
      expect(noteDetailsCommitment).toHaveBeenCalledTimes(3);
    });

    it('normalizes every commitment spelling and counts uncommitted matches per entry', async () => {
      const { client } = await clientListing([record('def2', '0xtwo'), record('abc1', '0xpending', false)]);

      const matches = await client.getDetailsCommitmentMatches(
        ['0xDEF2', 'def2', '0XDeF2', 'abc1'],
        ['0xtwo', '0xpending']
      );

      expect(matches.map(match => match.notes.map(note => note.noteId))).toEqual([['0xtwo'], ['0xtwo'], ['0xtwo'], []]);
      expect(matches.map(match => match.uncommitted)).toEqual([0, 0, 0, 1]);
    });

    it('reads no record once the listing comes back to a hold that is no longer current', async () => {
      const listed = record('abc1', '0xcommitted');
      const { client } = await clientListing([listed]);

      await expect(
        client.getDetailsCommitmentMatches(['0xabc1'], ['0xcommitted'], () => {
          throw new Error('evicted');
        })
      ).rejects.toThrow('evicted');
      expect(listed.details).not.toHaveBeenCalled();
    });

    it('lists and hashes nothing when no candidate ids are consumable', async () => {
      const { fakeMidenClient, client } = await clientListing([record('abc1', '0xoutside')]);

      await expect(client.getDetailsCommitmentMatches(['0xabc1', 'def2'], [])).resolves.toEqual([
        { notes: [], uncommitted: 0 },
        { notes: [], uncommitted: 0 }
      ]);
      expect(fakeMidenClient.notes.list).not.toHaveBeenCalled();
      const { noteDetailsCommitment } = await import('./note-details-commitment');
      expect(noteDetailsCommitment).not.toHaveBeenCalled();
    });
  });

  it('imports wallet from bytes', async () => {
    const fakeMidenClient = buildFakeMidenClient();

    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteType: { Private: 0, Public: 1 },
      AccountFile: { deserialize: jest.fn(() => ({})) }
    }));
    jest.doMock('./helpers', () => ({
      getBech32AddressFromAccountId: (id: any) => String(id),
      walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
      buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
    }));
    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    const result = await client.importMidenWallet(new Uint8Array([1, 2, 3]));
    expect(result).toBe('id');
    expect(fakeMidenClient.accounts.import).toHaveBeenCalled();
  });

  it('exports a serialized account file through the supported SDK account export path', async () => {
    const accountFile = {
      authSecretKeyCount: jest.fn(() => 1),
      serialize: jest.fn(() => new Uint8Array([4, 5, 6])),
      free: jest.fn()
    };
    const fakeMidenClient = buildFakeMidenClient({
      accounts: { export: jest.fn(async () => accountFile) }
    });
    const assertLive = jest.fn();

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    await expect(client.exportAccountFile('mtst1account_suffix', assertLive)).resolves.toEqual(
      new Uint8Array([4, 5, 6])
    );
    expect(fakeMidenClient.accounts.export).toHaveBeenCalledWith('sdk-mtst1account');
    expect(assertLive).toHaveBeenCalledWith('after account export');
    expect(accountFile.authSecretKeyCount).toHaveBeenCalledTimes(1);
    expect(accountFile.serialize).toHaveBeenCalledTimes(1);
    expect(accountFile.free).toHaveBeenCalledTimes(1);
  });

  it('reduces a hex-form composite id through the canonical helper, not a bare underscore split', async () => {
    const accountFile = {
      authSecretKeyCount: jest.fn(() => 1),
      serialize: jest.fn(() => new Uint8Array([4, 5, 6])),
      free: jest.fn()
    };
    const fakeMidenClient = buildFakeMidenClient({
      accounts: { export: jest.fn(async () => accountFile) }
    });

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    await client.exportAccountFile('0x1234abcd_suffix');

    // A bare split would hand the SDK '0x1234abcd' unchanged; the helper canonicalizes it.
    expect(fakeMidenClient.accounts.export).toHaveBeenCalledWith('sdk-0x1234abcd');
  });

  it('refuses an account file with no authentication secret key and frees it', async () => {
    const accountFile = {
      authSecretKeyCount: jest.fn(() => 0),
      serialize: jest.fn(),
      free: jest.fn()
    };
    const fakeMidenClient = buildFakeMidenClient({
      accounts: { export: jest.fn(async () => accountFile) }
    });

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    const { PublicError: PublicErrorClass } = await import('lib/miden/back/defaults');
    const refusal = await client.exportAccountFile('mtst1account').catch((cause: unknown) => cause);
    expect(refusal).toBeInstanceOf(PublicErrorClass);
    expect((refusal as Error).message).toBe('Account file does not contain an authentication secret key');
    expect(accountFile.serialize).not.toHaveBeenCalled();
    expect(accountFile.free).toHaveBeenCalledTimes(1);
  });

  it('refuses an account file carrying more keys than the one account being exported', async () => {
    // The vault reader refuses the commitments it can name; this is the backstop for the ones it
    // cannot, so a file can never fold in a key the user never acknowledged exporting.
    const accountFile = {
      authSecretKeyCount: jest.fn(() => 2),
      serialize: jest.fn(),
      free: jest.fn()
    };
    const fakeMidenClient = buildFakeMidenClient({
      accounts: { export: jest.fn(async () => accountFile) }
    });

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    // PublicError specifically: Vault.withError preserves only that class, so a bare Error would
    // reach the user as the generic 'Failed to export account file' instead of this reason.
    // One invocation, both assertions, so the free() count below still measures one export.
    const { PublicError } = await import('lib/miden/back/defaults');
    const refusal = await client.exportAccountFile('mtst1account').catch((cause: unknown) => cause);
    expect(refusal).toBeInstanceOf(PublicError);
    expect((refusal as Error).message).toBe('Account file contains 2 authentication secret keys, expected exactly one');
    expect(accountFile.serialize).not.toHaveBeenCalled();
    expect(accountFile.free).toHaveBeenCalledTimes(1);
  });

  it('keeps the unwinding error when releasing the account file also fails', async () => {
    // free() runs on the path assertLive may just have proved abandoned, where the handle belongs
    // to a client somebody else now owns. A throw there must not replace the real cause.
    const accountFile = {
      authSecretKeyCount: jest.fn(() => 1),
      serialize: jest.fn(),
      free: jest.fn(() => {
        throw new Error('free failed');
      })
    };
    const fakeMidenClient = buildFakeMidenClient({
      accounts: { export: jest.fn(async () => accountFile) }
    });
    const assertLive = jest.fn(() => {
      throw new Error('export-account-file abandoned');
    });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    await expect(client.exportAccountFile('mtst1account', assertLive)).rejects.toThrow('export-account-file abandoned');
    expect(accountFile.free).toHaveBeenCalledTimes(1);
    consoleError.mockRestore();
  });

  it('sends private note', async () => {
    const fakeMidenClient = buildFakeMidenClient();
    const acct = { kind: 'acct' };

    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));
    jest.doMock('./helpers', () => ({
      ...jest.requireActual('./helpers'),
      accountRefToSdk: jest.fn(() => acct)
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    const mockNote = { id: () => 'note-id', assets: () => [] } as any;
    await client.sendPrivateNote(mockNote, 'recipient-bech32');

    expect(fakeMidenClient.notes.sendPrivateOutput).toHaveBeenCalledWith({
      noteId: 'note-id',
      to: acct
    });
  });

  it('relays private note from authenticated NoteFile bytes and frees handles', async () => {
    const fakeMidenClient = buildFakeMidenClient();
    const acct = { kind: 'acct' };
    const noteFree = jest.fn();
    const proofFree = jest.fn();
    const fileFree = jest.fn();
    const note = { id: () => 'note-id', free: noteFree };
    const inclusionProof = { kind: 'proof', free: proofFree };
    const noteFile = { note: () => note, inclusionProof: () => inclusionProof, free: fileFree };

    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteFile: { deserialize: jest.fn(() => noteFile) }
    }));
    jest.doMock('./helpers', () => ({
      ...jest.requireActual('./helpers'),
      accountRefToSdk: jest.fn(() => acct)
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    const bytes = new Uint8Array([1, 2, 3]);
    await client.relayPrivateNoteFileBytes(bytes, 'recipient-bech32');

    expect(fakeMidenClient.notes.sendPrivate).toHaveBeenCalledWith({
      note,
      to: acct,
      inclusionProof
    });
    expect(proofFree).toHaveBeenCalledTimes(1);
    expect(noteFree).toHaveBeenCalledTimes(1);
    expect(fileFree).toHaveBeenCalledTimes(1);
  });

  it('rejects NoteFile bytes missing an inclusion proof and frees handles', async () => {
    const fakeMidenClient = buildFakeMidenClient();
    const noteFree = jest.fn();
    const fileFree = jest.fn();
    const note = { id: () => 'note-id', free: noteFree };
    const noteFile = { note: () => note, inclusionProof: () => undefined, free: fileFree };

    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteFile: { deserialize: jest.fn(() => noteFile) }
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    await expect(client.relayPrivateNoteFileBytes(new Uint8Array([9]), 'recipient-bech32')).rejects.toThrow(
      'missing an inclusion proof'
    );
    expect(fakeMidenClient.notes.sendPrivate).not.toHaveBeenCalled();
    expect(noteFree).toHaveBeenCalledTimes(1);
    expect(fileFree).toHaveBeenCalledTimes(1);
  });

  it('relayPrivateNoteFileBytes checks assertLive after sendPrivate and skips frees when poisoned', async () => {
    const fakeMidenClient = buildFakeMidenClient();
    const noteFree = jest.fn();
    const proofFree = jest.fn();
    const fileFree = jest.fn();
    const note = { id: () => 'note-id', free: noteFree };
    const inclusionProof = { kind: 'proof', free: proofFree };
    const noteFile = { note: () => note, inclusionProof: () => inclusionProof, free: fileFree };
    const { WasmClientPoisonedError } = await import('./wasm-client-poison');
    const assertLive = jest
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new WasmClientPoisonedError('watchdog', 100);
      });

    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteFile: { deserialize: jest.fn(() => noteFile) }
    }));
    jest.doMock('./helpers', () => ({
      ...jest.requireActual('./helpers'),
      accountRefToSdk: jest.fn(() => ({ id: 'recipient' }))
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    await expect(
      client.relayPrivateNoteFileBytes(new Uint8Array([1, 2, 3]), 'recipient-bech32', assertLive)
    ).rejects.toThrow(WasmClientPoisonedError);
    expect(assertLive).toHaveBeenCalledTimes(3);
    expect(proofFree).not.toHaveBeenCalled();
    expect(noteFree).not.toHaveBeenCalled();
    expect(fileFree).not.toHaveBeenCalled();
  });

  it('relayPrivateNoteB64 fetches inclusion proof, calls assertLive after RPC, relays, and returns NoteFile bytes', async () => {
    const fakeMidenClient = buildFakeMidenClient();
    const noteFree = jest.fn();
    const noteIdFree = jest.fn();
    const proofFree = jest.fn();
    const inputFree = jest.fn();
    const fileFree = jest.fn();
    const rpcFree = jest.fn();
    const note = { id: () => ({ toString: () => 'note-b64', free: noteIdFree }), free: noteFree };
    const inclusionProof = { free: proofFree };
    const inputNote = { free: inputFree };
    const serialized = new Uint8Array([11, 12, 13]);
    const noteFile = { serialize: () => serialized, free: fileFree };
    const acct = { id: 'recipient' };
    const events: string[] = [];
    const getNotesById = jest.fn(async () => {
      events.push('rpc');
      return [{ noteId: 'note-b64', inclusionProof }];
    });
    const assertLive = jest.fn(() => {
      events.push('assertLive');
    });

    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      Note: { deserialize: jest.fn(() => note) },
      InputNote: { authenticated: jest.fn(() => inputNote) },
      NoteFile: { fromInputNote: jest.fn(() => noteFile) },
      RpcClient: jest.fn(() => ({ getNotesById, free: rpcFree })),
      Endpoint: jest.fn((url: string) => ({ url }))
    }));
    jest.doMock('./helpers', () => ({
      ...jest.requireActual('./helpers'),
      accountRefToSdk: jest.fn(() => acct)
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    await expect(client.relayPrivateNoteB64('AQID', 'recipient-bech32', assertLive)).resolves.toEqual(serialized);
    expect(events).toEqual(['assertLive', 'rpc', 'assertLive', 'assertLive']);
    expect(fakeMidenClient.notes.sendPrivate).toHaveBeenCalledWith({ note, to: acct, inclusionProof });
    expect(fileFree).toHaveBeenCalledTimes(1);
    expect(inputFree).toHaveBeenCalledTimes(1);
    expect(proofFree).toHaveBeenCalledTimes(1);
    expect(noteIdFree).not.toHaveBeenCalled();
    expect(noteFree).toHaveBeenCalledTimes(1);
    expect(rpcFree).toHaveBeenCalledTimes(1);

    rpcFree.mockClear();
    getNotesById.mockRejectedValueOnce(new WebAssembly.RuntimeError('unreachable'));
    await expect(client.relayPrivateNoteB64('AQID', 'recipient-bech32')).rejects.toThrow(WebAssembly.RuntimeError);
    await Promise.resolve();
    expect(rpcFree).not.toHaveBeenCalled();

    getNotesById.mockRejectedValueOnce(new Error('timeout'));
    await expect(client.relayPrivateNoteB64('AQID', 'recipient-bech32')).rejects.toThrow(
      'Delegated note proof lookup failed: timeout'
    );
    getNotesById.mockResolvedValueOnce([]);
    await expect(client.relayPrivateNoteB64('AQID', 'recipient-bech32')).rejects.toThrow('missing an inclusion proof');

    // Sync throw from getNotesById frees rpc for plain Error, skips free for WASM trap.
    rpcFree.mockClear();
    getNotesById.mockImplementationOnce(() => {
      throw new Error('sync abi failure');
    });
    await expect(client.relayPrivateNoteB64('AQID', 'recipient-bech32')).rejects.toThrow(
      'Delegated note proof lookup failed: sync abi failure'
    );
    expect(rpcFree).toHaveBeenCalledTimes(1);

    rpcFree.mockClear();
    getNotesById.mockImplementationOnce(() => {
      throw new WebAssembly.RuntimeError('sync trap');
    });
    await expect(client.relayPrivateNoteB64('AQID', 'recipient-bech32')).rejects.toThrow(WebAssembly.RuntimeError);
    expect(rpcFree).not.toHaveBeenCalled();

    // Post-sendPrivate assertLive poison skips InputNote.authenticated and handle frees.
    const { WasmClientPoisonedError } = await import('./wasm-client-poison');
    const authenticatedMock = (await import('@miden-sdk/miden-sdk/lazy')).InputNote.authenticated as jest.Mock;
    authenticatedMock.mockClear();
    fileFree.mockClear();
    inputFree.mockClear();
    proofFree.mockClear();
    noteIdFree.mockClear();
    noteFree.mockClear();
    getNotesById.mockResolvedValueOnce([{ noteId: 'note-b64', inclusionProof }]);
    const poisonAfterSend = jest
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new WasmClientPoisonedError('watchdog', 100);
      });
    await expect(client.relayPrivateNoteB64('AQID', 'recipient-bech32', poisonAfterSend)).rejects.toThrow(
      WasmClientPoisonedError
    );
    expect(poisonAfterSend).toHaveBeenCalledTimes(3);
    expect(authenticatedMock).not.toHaveBeenCalled();
    expect(fileFree).not.toHaveBeenCalled();
    expect(inputFree).not.toHaveBeenCalled();
    expect(proofFree).not.toHaveBeenCalled();
    expect(noteIdFree).not.toHaveBeenCalled();
    expect(noteFree).not.toHaveBeenCalled();
  });

  it('executes new transaction and returns TransactionResult', async () => {
    const fakeMidenClient = buildFakeMidenClient();

    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteType: { Private: 0, Public: 1 },
      TransactionRequest: { deserialize: jest.fn(() => ({})) },
      TransactionProver: {
        newLocalProver: jest.fn(() => 'local')
      }
    }));
    jest.doMock('./helpers', () => ({
      getBech32AddressFromAccountId: (id: any) => String(id),
      walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
      buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
    }));
    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    const result = await client.newTransaction('acc-id', new Uint8Array([1, 2]));
    expect(result).toBe(fakeTransactionResult);
    // Staged execute → prove → submit → apply (not the all-in-one
    // `transactions.submit`), so the prove-fallback has a seam to stop at.
    expect(fakeMidenClient.transactions.executeRequest).toHaveBeenCalled();
    expect(fakeMidenClient.transactions.submit).not.toHaveBeenCalled();
  });

  it('waits for transaction commit successfully', async () => {
    const fakeMidenClient = buildFakeMidenClient();

    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    await client.waitForTransactionCommit('tx-123', 5000, 10);
    expect(fakeMidenClient.transactions.waitFor).toHaveBeenCalledWith('tx-123', {
      timeout: 5000,
      interval: 10
    });
  });

  // The first check runs straight after submit, before any block, so a 5 s interval ended nearly every wait on
  // its second check, about 5 s in, however soon the block came (#1492).
  it('polls for the commit once a second by default, within the 60 s ceiling (#1492)', async () => {
    const fakeMidenClient = buildFakeMidenClient();

    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    await client.waitForTransactionCommit('tx-123');
    expect(fakeMidenClient.transactions.waitFor).toHaveBeenCalledWith('tx-123', {
      timeout: 60_000,
      interval: 1_000
    });
  });

  it('throws timeout when transaction does not commit', async () => {
    const fakeMidenClient = buildFakeMidenClient({
      transactions: {
        waitFor: jest.fn(async () => {
          throw new Error('Transaction confirmation timed out after 50ms');
        })
      }
    });

    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    await expect(client.waitForTransactionCommit('tx-456', 50, 10)).rejects.toThrow(
      'Transaction confirmation timed out'
    );
  });

  it('sends transaction without recall blocks', async () => {
    const fakeMidenClient = buildFakeMidenClient();

    jest.doMock('./helpers', () => ({
      getBech32AddressFromAccountId: (id: any) => String(id),
      walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
      buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
    }));
    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteType: { Private: 'Private', Public: 'Public' },
      TransactionProver: {
        newLocalProver: jest.fn(() => 'local')
      },
      TransactionRequest: { deserialize: jest.fn(() => ({})) },
      getWasmOrThrow: async () => ({
        AccountId: { fromHex: (id: string) => id, fromBech32: (id: string) => id },
        NoteType: { Public: 'public', Private: 'private' }
      })
    }));
    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    const result = await client.sendTransaction({
      accountId: 'sender',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet',
      noteType: 'public' as any,
      amount: BigInt(100),
      extraInputs: {}
    } as any);

    expect(result).toBe(fakeTransactionResult);
    // The non-offscreen send drives the staged pipeline (executeRequest → prove →
    // submit → apply), not the all-in-one `transactions.send`.
    expect(fakeMidenClient.transactions.executeRequest).toHaveBeenCalled();
    expect(fakeMidenClient.transactions.send).not.toHaveBeenCalled();
    const { buildSendTransactionRequest } = jest.requireMock('./helpers');
    expect(buildSendTransactionRequest.mock.calls[0][6]).toBe(600);
  });

  it('refuses an expired 1Click send after its final stage stamp and does not submit or rebuild', async () => {
    let now = Date.now();
    const fundingDeadline = new Date(now + 1_000).toISOString();
    const providerDeadline = new Date(now + 60_000).toISOString();
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const submit = jest.fn(async () => ({ apply: jest.fn(async () => undefined) }));
    const prove = jest.fn(async () => ({ submit }));
    const fakeMidenClient = buildFakeMidenClient({
      transactions: {
        executeRequest: jest.fn(async () => ({ id: 'tx-id', result: fakeTransactionResult, prove }))
      }
    });
    jest.doMock('./helpers', () => ({
      getBech32AddressFromAccountId: (id: string) => String(id),
      walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
      buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
    }));
    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteType: { Private: 'Private', Public: 'Public' },
      TransactionProver: { newLocalProver: jest.fn(() => 'local') },
      TransactionRequest: { deserialize: jest.fn(() => ({})) },
      getWasmOrThrow: async () => ({
        AccountId: { fromHex: (id: string) => id, fromBech32: (id: string) => id },
        NoteType: { Public: 'public', Private: 'private' }
      })
    }));
    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));
    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');
    const stages: string[] = [];

    try {
      await expect(
        client.sendTransaction(
          {
            accountId: 'sender',
            secondaryAccountId: 'deposit',
            faucetId: 'faucet',
            noteType: 'public' as any,
            amount: BigInt(1),
            extraInputs: {
              oneClick: {
                fundingDeadline,
                request: { deadline: fundingDeadline },
                quote: {
                  quoteRequest: { deadline: fundingDeadline },
                  quote: { deadline: providerDeadline }
                }
              }
            }
          } as any,
          stage => {
            stages.push(stage);
            if (stage === 'submitting') now = Date.parse(fundingDeadline);
          }
        )
      ).rejects.toThrow(/expired/i);
    } finally {
      nowSpy.mockRestore();
    }
    expect(stages).toEqual(['executing', 'proving', 'submitting']);
    expect(fakeMidenClient.transactions.executeRequest).toHaveBeenCalledTimes(1);
    expect(prove).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  });

  it('reports executing/proving/submitting stages through the onStage callback', async () => {
    const fakeMidenClient = buildFakeMidenClient();

    jest.doMock('./helpers', () => ({
      getBech32AddressFromAccountId: (id: any) => String(id),
      walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
      buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
    }));
    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteType: { Private: 0, Public: 1 },
      TransactionProver: { newLocalProver: jest.fn(() => 'local') },
      TransactionRequest: { deserialize: jest.fn(() => ({})) },
      getWasmOrThrow: async () => ({
        AccountId: { fromHex: (id: string) => id, fromBech32: (id: string) => id },
        NoteType: { Public: 'public', Private: 'private' }
      })
    }));
    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    const stages: string[] = [];
    await client.sendTransaction(
      {
        accountId: 'sender',
        secondaryAccountId: 'recipient',
        faucetId: 'faucet',
        noteType: 'public' as any,
        amount: BigInt(1),
        extraInputs: {}
      } as any,
      stage => {
        stages.push(stage);
      }
    );

    expect(stages).toEqual(['executing', 'proving', 'submitting']);
  });

  it('re-runs the staged send pipeline locally when the delegated prover fails', async () => {
    let proveCalls = 0;
    const fakeMidenClient = buildFakeMidenClient({
      transactions: {
        executeRequest: jest.fn(async () => ({
          id: 'tx-id',
          result: fakeTransactionResult,
          prove: jest.fn(async (opts?: any) => {
            proveCalls += 1;
            // Delegated (no prover) attempt fails; the local-prover retry succeeds.
            if (!opts?.prover) throw new Error('remote prover deadline exceeded');
            return { submit: jest.fn(async () => ({ apply: jest.fn(async () => undefined) })) };
          })
        }))
      }
    });

    jest.doMock('./helpers', () => ({
      getBech32AddressFromAccountId: (id: any) => String(id),
      walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
      buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
    }));
    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteType: { Private: 0, Public: 1 },
      TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
      TransactionRequest: { deserialize: jest.fn(() => ({})) },
      getWasmOrThrow: async () => ({
        AccountId: { fromHex: (id: string) => id, fromBech32: (id: string) => id },
        NoteType: { Public: 'public', Private: 'private' }
      })
    }));
    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    const result = await client.sendTransaction({
      accountId: 'sender',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet',
      noteType: 'public' as any,
      amount: BigInt(1),
      extraInputs: {},
      delegateTransaction: true
    } as any);

    expect(result).toBe(fakeTransactionResult);
    // The delegated prove threw, so proveWithFallback re-ran the whole staged
    // callback (rebuild → execute → prove → submit → apply) with a local prover —
    // exactly one submit lands, matching the old atomic `.send` re-run semantics.
    expect(fakeMidenClient.transactions.executeRequest).toHaveBeenCalledTimes(2);
    expect(proveCalls).toBe(2);
  });

  // The SDK and id helpers a staged send reaches, with the prove telemetry recorded rather than reported.
  const mockSendSdk = () => {
    jest.doMock('./helpers', () => ({
      getBech32AddressFromAccountId: (id: any) => String(id),
      walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
      buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
    }));
    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteType: { Private: 0, Public: 1 },
      TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
      TransactionRequest: { deserialize: jest.fn(() => ({})) },
      getWasmOrThrow: async () => ({
        AccountId: { fromHex: (id: string) => id, fromBech32: (id: string) => id },
        NoteType: { Public: 'public', Private: 'private' }
      })
    }));
    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));
    jest.doMock('lib/telemetry/report-operation', () => ({
      ...jest.requireActual('lib/telemetry/report-operation'),
      reportProve: jest.fn()
    }));
  };

  it('replays the calendar Send request when local fallback starts after the target', async () => {
    mockSendSdk();
    const { buildSendTransactionRequest } = await import('./helpers');
    const { TransactionRequest } = await import('@miden-sdk/miden-sdk/lazy');
    const { MidenClientInterface } = await import('./miden-client-interface');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-01T12:00:00.000Z'));
    const firstBytes = Uint8Array.of(1);
    jest
      .mocked(buildSendTransactionRequest)
      .mockReturnValueOnce({ serialize: () => firstBytes } as any)
      .mockReturnValueOnce({ serialize: () => Uint8Array.of(2) } as any);
    const submit = jest.fn(async () => ({ apply: jest.fn(async () => undefined) }));
    const prove = jest.fn(async (options?: { prover?: unknown }) => {
      if (!options?.prover) {
        clock.mockReturnValue(Date.parse('2030-01-01T12:00:31.000Z'));
        throw new Error('remote prover deadline exceeded');
      }
      return { submit };
    });
    const executeRequest = jest.fn(async () => ({ id: 'tx-id', result: fakeTransactionResult, prove }));
    const client = MidenClientInterface.fromClient(
      buildFakeMidenClient({ transactions: { executeRequest } }) as any,
      'testnet'
    );

    try {
      await client.sendTransaction({
        accountId: 'sender',
        secondaryAccountId: 'recipient',
        faucetId: 'faucet',
        noteType: 'public',
        amount: 1n,
        extraInputs: { recallBlocks: 25, calendarRecallTarget: '2030-01-01T12:00:30.000Z' },
        delegateTransaction: true
      } as any);
    } finally {
      clock.mockRestore();
    }

    expect(executeRequest).toHaveBeenCalledTimes(2);
    expect(prove).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(jest.mocked(TransactionRequest.deserialize).mock.calls).toEqual([[firstBytes], [firstBytes]]);
    expect(buildSendTransactionRequest).toHaveBeenCalledTimes(1);
  });

  // A delegated send whose 'submitting' stamp throws the crossing error, itself or wrapped as a cause.
  const sendWithFailingCrossing = async (
    wrapped: boolean,
    prove: jest.Mock
  ): Promise<{ thrown: Error; rejection: unknown; executeRequest: jest.Mock }> => {
    const executeRequest = jest.fn(async () => ({ id: 'tx-id', result: fakeTransactionResult, prove }));
    mockSendSdk();
    const { MidenClientInterface } = await import('./miden-client-interface');
    const { SubmitCrossingUnrecordedError } = await import('./sdk-error-code');
    const client = MidenClientInterface.fromClient(
      buildFakeMidenClient({ transactions: { executeRequest } }) as any,
      'testnet'
    );
    const crossing = new SubmitCrossingUnrecordedError('row-1', new Error('QuotaExceededError'));
    const thrown = wrapped ? new Error('the stamp failed', { cause: crossing }) : crossing;
    const rejection = await client
      .sendTransaction(
        {
          accountId: 'sender',
          secondaryAccountId: 'recipient',
          faucetId: 'faucet',
          noteType: 'public' as any,
          amount: BigInt(1),
          extraInputs: {},
          delegateTransaction: true
        } as any,
        async stage => {
          if (stage === 'submitting') throw thrown;
        }
      )
      .catch((error: unknown) => error);
    return { thrown, rejection, executeRequest };
  };

  it.each([false, true])(
    'does not re-run a delegated send whose submit crossing could not be recorded, wrapped: %s (#1081)',
    async wrapped => {
      const submit = jest.fn(async () => ({ apply: jest.fn(async () => undefined) }));
      const prove = jest.fn(async () => ({ submit }));
      const { thrown, rejection, executeRequest } = await sendWithFailingCrossing(wrapped, prove);
      const { hasErrorBeforeSubmit } = await import('./sdk-error-code');

      expect(rejection).toBe(thrown);
      expect(hasErrorBeforeSubmit(rejection)).toBe(true);
      expect(executeRequest).toHaveBeenCalledTimes(1);
      expect(submit).not.toHaveBeenCalled();
    }
  );

  it.each([false, true])(
    'a local fallback whose submit crossing could not be recorded is no failed prove_fallback, wrapped: %s (#1081)',
    async wrapped => {
      const submit = jest.fn(async () => ({ apply: jest.fn(async () => undefined) }));
      // The delegated attempt fails at its remote prove, before any stamp; the local fallback proves.
      const prove = jest.fn(async (options?: { prover?: unknown }) => {
        if (!options?.prover) throw new Error('remote prover deadline exceeded');
        return { submit };
      });
      const { thrown, rejection } = await sendWithFailingCrossing(wrapped, prove);
      const { hasErrorBeforeSubmit } = await import('./sdk-error-code');
      const { reportProve } = await import('lib/telemetry/report-operation');

      expect(rejection).toBe(thrown);
      expect(hasErrorBeforeSubmit(rejection)).toBe(true);
      expect(prove).toHaveBeenCalledTimes(2);
      expect(submit).not.toHaveBeenCalled();
      expect(jest.mocked(reportProve)).not.toHaveBeenCalledWith(
        expect.objectContaining({ step: 'prove_fallback', error: expect.anything() })
      );
    }
  );

  // Regression (funds safety): `proveWithFallback`'s callback is not a prove step
  // — for every caller it also submits and applies. Retrying it wholesale after a
  // failure at or AFTER `submit()` re-broadcasts the transfer, and because the
  // send path rebuilds its request each attempt (a fresh random note serial → a
  // different output note the node has no reason to reject as a duplicate) the
  // user is debited twice. It also destroyed the apply-after-submit
  // classification: the retry's error replaced the original, so
  // `isApplyAfterSubmitError` stopped firing and a transfer that IS on chain was
  // marked Failed → the user's Retry then sent a third time.
  const runDelegatedSendFailingAt = async (failAt: 'submit' | 'apply', err: Error) => {
    let submitCalls = 0;
    const fakeMidenClient = buildFakeMidenClient({
      transactions: {
        executeRequest: jest.fn(async () => ({
          id: 'tx-id',
          result: fakeTransactionResult,
          prove: jest.fn(async () => ({
            submit: jest.fn(async () => {
              submitCalls += 1;
              if (failAt === 'submit') throw err;
              return { apply: jest.fn(async () => Promise.reject(err)) };
            })
          }))
        }))
      }
    });
    jest.doMock('./helpers', () => ({
      getBech32AddressFromAccountId: (id: any) => String(id),
      walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
      buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
    }));
    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteType: { Private: 0, Public: 1 },
      TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
      TransactionRequest: { deserialize: jest.fn(() => ({})) },
      getWasmOrThrow: async () => ({
        AccountId: { fromHex: (id: string) => id, fromBech32: (id: string) => id },
        NoteType: { Public: 'public', Private: 'private' }
      })
    }));
    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');
    const rejection = await settleThroughApplyRetry(() =>
      client.sendTransaction({
        accountId: 'sender',
        secondaryAccountId: 'recipient',
        faucetId: 'faucet',
        noteType: 'public' as any,
        amount: BigInt(1),
        extraInputs: {},
        delegateTransaction: true
      } as any)
    );
    return { rejection, fakeMidenClient, submitCalls: () => submitCalls };
  };

  it('does not re-run the send pipeline when the delegated attempt already reached submit - submit rejects (the node may still have accepted it)', async () => {
    const err = new Error('network error while submitting');

    const { rejection, fakeMidenClient, submitCalls } = await runDelegatedSendFailingAt('submit', err);

    // A rejected submit propagates as itself: the node may not have the write.
    expect(rejection).toBe(err);
    expect(fakeMidenClient.transactions.executeRequest).toHaveBeenCalledTimes(1);
    expect(submitCalls()).toBe(1);
  });

  it('does not re-run the send pipeline when the delegated attempt already reached submit - apply rejects after a successful submit (#1233)', async () => {
    // A raw store failure, which is what a staged apply rejects with: only the site's own wrap can
    // say the node already has the write.
    const storeAbort = new Error(
      'IndexedDB transaction aborted while applying the transaction update: QuotaExceededError'
    );

    const { rejection, fakeMidenClient, submitCalls } = await runDelegatedSendFailingAt('apply', storeAbort);
    const { extractSdkErrorCode } = await import('./sdk-error-code');

    expect(extractSdkErrorCode(rejection)).toBe('ApplyTransactionAfterSubmitFailed');
    expect(rejection).toHaveProperty('cause', storeAbort);
    expect(fakeMidenClient.transactions.executeRequest).toHaveBeenCalledTimes(1);
    expect(submitCalls()).toBe(1);
  });

  it('sendTransaction throws a friendly error when _withInnerWebClient is missing', async () => {
    const fakeMidenClient = buildFakeMidenClient({ _withInnerWebClient: undefined });

    jest.doMock('./helpers', () => ({
      getBech32AddressFromAccountId: (id: any) => String(id),
      walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
      canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
      buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
    }));
    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteType: { Private: 0, Public: 1 },
      TransactionProver: { newLocalProver: jest.fn(() => 'local') },
      TransactionRequest: { deserialize: jest.fn(() => ({})) },
      getWasmOrThrow: async () => ({
        AccountId: { fromHex: (id: string) => id, fromBech32: (id: string) => id },
        NoteType: { Public: 'public', Private: 'private' }
      })
    }));
    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    await expect(
      client.sendTransaction({
        accountId: 'sender',
        secondaryAccountId: 'recipient',
        faucetId: 'faucet',
        noteType: 'public' as any,
        amount: BigInt(1),
        extraInputs: {}
      } as any)
    ).rejects.toThrow(/_withInnerWebClient missing/);
  });

  // A consume the node accepted whose apply then fails must not be re-run: the retry's error would
  // replace the landed one and the row would read Failed. The staged consume reaches that apply
  // itself (#1233), so the SDK's own mempool text arrives wrapped with the landed code.
  it('does not re-run a staged consume whose apply failed after its submit (#1233)', async () => {
    const sdkApplyFailure = new Error(
      "Transaction 0xabc was accepted into the node's mempool at block 42 but the local store update failed."
    );
    const staged = stagedExecuteRequest();
    staged.apply.mockRejectedValue(sdkApplyFailure);
    mockStagedSdk();
    const { MidenClientInterface } = await import('./miden-client-interface');
    const { extractSdkErrorCode } = await import('./sdk-error-code');
    const client = MidenClientInterface.fromClient(
      buildFakeMidenClient({ transactions: { executeRequest: staged.executeRequest } }) as any,
      'testnet'
    );

    const error = await settleThroughApplyRetry(() =>
      client.consumeNoteId({
        accountId: 'acc-id',
        noteId: 'note-1',
        type: 'consume',
        delegateTransaction: true
      } as any)
    );

    expect(extractSdkErrorCode(error)).toBe('ApplyTransactionAfterSubmitFailed');
    expect(error).toHaveProperty('cause', sdkApplyFailure);
    expect(staged.executeRequest).toHaveBeenCalledTimes(1);
  });

  // Swap is staged (#1233), so a delegated prove that fails falls back like the send's. What must
  // never be re-run is a swap whose submit was reached: a retry would draw a fresh serial, mint a
  // SECOND PSWAP note and lock the offered asset twice.
  it('refuses a swap before SDK execution when its vault balance changed after queueing', async () => {
    const staged = stagedExecuteRequest();
    mockStagedSdk();
    const { MidenClientInterface } = await import('./miden-client-interface');
    const guard = jest.requireMock('lib/miden/swap/balance').assertSwapAccountBalance;
    guard.mockImplementationOnce(() => {
      throw new Error('amountMustBeLessThanBalance');
    });
    const client = MidenClientInterface.fromClient(
      buildFakeMidenClient({
        transactions: { executeRequest: staged.executeRequest }
      }) as any,
      'testnet'
    );
    await expect(
      client.swapTransaction({
        accountId: 'acc-id',
        faucetId: 'offered-faucet',
        amount: 10n,
        type: 'swap',
        extraInputs: { requestedFaucetId: 'wanted-faucet', requestedAmount: 20n }
      } as any)
    ).rejects.toThrow('amountMustBeLessThanBalance');
    expect(staged.executeRequest).not.toHaveBeenCalled();
    expect(staged.submit).not.toHaveBeenCalled();
  });

  it('refuses a queued swap after its endpoint changes before execution', async () => {
    const staged = stagedExecuteRequest();
    mockStagedSdk();
    const { MidenClientInterface } = await import('./miden-client-interface');
    const getFeeContext = jest.requireMock('lib/miden/swap/balance').getSwapFeeContextSync;
    getFeeContext.mockImplementationOnce((scope?: string) => {
      if (scope !== 'testnet|current-endpoint') throw new Error('swapBalanceUnavailable');
      return {};
    });
    const client = MidenClientInterface.fromClient(
      buildFakeMidenClient({ transactions: { executeRequest: staged.executeRequest } }) as any,
      'testnet'
    );

    await expect(
      client.swapTransaction({
        accountId: 'acc-id',
        faucetId: 'offered-faucet',
        amount: 10n,
        type: 'swap',
        extraInputs: {
          requestedFaucetId: 'wanted-faucet',
          requestedAmount: 20n,
          balanceScope: 'testnet|queued-endpoint'
        }
      } as any)
    ).rejects.toThrow('swapBalanceUnavailable');

    expect(getFeeContext).toHaveBeenCalledWith('testnet|queued-endpoint');
    expect(staged.executeRequest).not.toHaveBeenCalled();
    expect(staged.submit).not.toHaveBeenCalled();
  });

  it('does not re-run a delegated swap whose submit failed', async () => {
    const refused = new Error('node refused the PSWAP');
    const staged = stagedExecuteRequest();
    staged.submit.mockRejectedValueOnce(refused);
    mockStagedSdk();
    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(
      buildFakeMidenClient({
        transactions: { executeRequest: staged.executeRequest },
        // The reference request the vault-key re-emit is measured against.
        __inner: { newPswapCreateTransactionRequest: jest.fn(() => ({ serialize: () => new Uint8Array([3]) })) }
      }) as any,
      'testnet'
    );

    await expect(
      client.swapTransaction({
        accountId: 'acc-id',
        faucetId: 'offered-faucet',
        amount: BigInt(10),
        type: 'swap',
        delegateTransaction: true,
        extraInputs: { requestedFaucetId: 'wanted-faucet', requestedAmount: BigInt(20) }
      } as any)
    ).rejects.toBe(refused);

    expect(staged.executeRequest).toHaveBeenCalledTimes(1);
    expect(staged.prove).toHaveBeenCalledTimes(1);
    expect(staged.submit).toHaveBeenCalledTimes(1);
    const { buildPswapCreateRequest } = jest.requireMock('./helpers');
    expect(buildPswapCreateRequest.mock.calls[0][4]).toBe(600);
  });

  it.each([
    ['a private order', 'private', 0],
    ['a public order', 'public', 1],
    ['a row without a type', undefined, 1]
  ])('builds %s note with a matching payback', async (_label, noteType, orderType) => {
    const staged = stagedExecuteRequest();
    // The built request names one readable PSWAP note: a private order is refused before its execute without one.
    const readableOrderNote = {
      recipient: () => ({ script: () => ({ root: () => ({ toHex: () => 'pswap-root' }) }) }),
      serialize: () => new Uint8Array([1, 2, 3])
    };
    mockStagedSdk(
      { NoteScript: { pswap: () => ({ root: () => ({ toHex: () => 'pswap-root' }) }) } },
      {
        buildPswapCreateRequest: jest.fn(() => ({
          kind: 'pswap',
          serialize: () => new Uint8Array([4]),
          expectedOutputOwnNotes: () => [readableOrderNote]
        }))
      }
    );
    const { MidenClientInterface } = await import('./miden-client-interface');
    const newPswapCreateTransactionRequest = jest.fn(() => ({ serialize: () => new Uint8Array([3]) }));
    const client = MidenClientInterface.fromClient(
      buildFakeMidenClient({
        transactions: { executeRequest: staged.executeRequest },
        __inner: { newPswapCreateTransactionRequest }
      }) as any,
      'testnet'
    );
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await client.swapTransaction({
        accountId: 'acc-id',
        faucetId: 'offered-faucet',
        amount: 10n,
        type: 'swap',
        ...(noteType === undefined ? {} : { noteType }),
        extraInputs: { requestedFaucetId: 'wanted-faucet', requestedAmount: 20n }
      } as any);
    } finally {
      warn.mockRestore();
    }

    expect(newPswapCreateTransactionRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      10n,
      expect.anything(),
      20n,
      orderType,
      orderType
    );
  });

  it('refuses a swap row whose note type it cannot read, before any request exists', async () => {
    const staged = stagedExecuteRequest();
    mockStagedSdk();
    const { MidenClientInterface } = await import('./miden-client-interface');
    const newPswapCreateTransactionRequest = jest.fn();
    const client = MidenClientInterface.fromClient(
      buildFakeMidenClient({
        transactions: { executeRequest: staged.executeRequest },
        __inner: { newPswapCreateTransactionRequest }
      }) as any,
      'testnet'
    );

    await expect(
      client.swapTransaction({
        accountId: 'acc-id',
        faucetId: 'offered-faucet',
        amount: 10n,
        type: 'swap',
        noteType: 'secret',
        extraInputs: { requestedFaucetId: 'wanted-faucet', requestedAmount: 20n }
      } as any)
    ).rejects.toThrow();
    expect(newPswapCreateTransactionRequest).not.toHaveBeenCalled();
    expect(staged.executeRequest).not.toHaveBeenCalled();
  });

  // `newTransaction` (dApp custom transactions + the Agglayer bridged-send) is
  // staged for the same reason the send path is: so a failure at or after submit
  // cannot be retried into a second broadcast of the same request.
  it('does not re-execute newTransaction when the delegated attempt already reached submit', async () => {
    const submitErr = new Error('network error while submitting');
    const executeRequest = jest.fn(async () => ({
      id: 'tx-id',
      result: fakeTransactionResult,
      prove: jest.fn(async () => ({ submit: jest.fn(async () => Promise.reject(submitErr)) }))
    }));
    const fakeMidenClient = buildFakeMidenClient({ transactions: { executeRequest } });

    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteType: { Private: 0, Public: 1 },
      TransactionProver: { newLocalProver: jest.fn(() => 'local') },
      TransactionRequest: { deserialize: jest.fn(() => ({})) }
    }));
    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    await expect(client.newTransaction('acc-id', new Uint8Array([1, 2]), true)).rejects.toBe(submitErr);

    expect(executeRequest).toHaveBeenCalledTimes(1);
  });

  it('refuses newTransaction without local fallback when ignoresInvalidInputNotes drops every input note', async () => {
    const freeNotes = jest.fn();
    const freeExecuted = jest.fn();
    const prove = jest.fn();
    const executeRequest = jest.fn(async () => ({
      id: 'tx-id',
      result: {
        executedTransaction: () => ({
          inputNotes: () => ({ isEmpty: () => true, free: freeNotes }),
          free: freeExecuted
        })
      },
      prove
    }));
    const fakeMidenClient = buildFakeMidenClient({ transactions: { executeRequest } });
    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteType: { Private: 0, Public: 1 },
      TransactionProver: { newLocalProver: jest.fn(() => 'local') },
      TransactionRequest: {
        deserialize: jest.fn(() => ({
          ignoresInvalidInputNotes: () => true,
          expectedOutputOwnNotes: () => []
        }))
      }
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    await expect(client.newTransaction('acc-id', new Uint8Array([1, 2]), true)).rejects.toMatchObject({
      name: 'EmptyIgnoredInputNotesError'
    });

    expect(executeRequest).toHaveBeenCalledTimes(1);
    expect(prove).not.toHaveBeenCalled();
    expect(freeNotes).toHaveBeenCalledTimes(1);
    expect(freeExecuted).toHaveBeenCalledTimes(1);
  });

  it('rejects staged newTransaction with WasmClientPoisonedError when evicted during executeRequest before checking ignored input notes', async () => {
    const ignoresInvalidInputNotes = jest.fn(() => true);
    const executedTransaction = jest.fn();
    let client!: MidenClientInterfaceType;
    const executeRequest = jest.fn(async () => {
      client.markPoisoned();
      return { id: 'tx-id', result: { executedTransaction }, prove: jest.fn() };
    });
    const fakeMidenClient = buildFakeMidenClient({ transactions: { executeRequest } });
    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteType: { Private: 0, Public: 1 },
      TransactionProver: { newLocalProver: jest.fn(() => 'local') },
      TransactionRequest: { deserialize: jest.fn(() => ({ ignoresInvalidInputNotes })) }
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    await expect(client.newTransaction('acc-id', new Uint8Array([1, 2]), true)).rejects.toMatchObject({
      name: 'WasmClientPoisonedError'
    });

    expect(executeRequest).toHaveBeenCalledTimes(1);
    expect(ignoresInvalidInputNotes).not.toHaveBeenCalled();
    expect(executedTransaction).not.toHaveBeenCalled();
  });

  it('short-circuits EmptyIgnoredInputNotesError during local fallback without reporting prove_fallback or overwriting cause', async () => {
    const remoteErr = new Error('remote prover deadline exceeded');
    const freeNotes = jest.fn();
    const freeExecuted = jest.fn();
    const reportProve = jest.fn();
    const executeRequest = jest
      .fn()
      .mockResolvedValueOnce({
        id: 'tx-id-1',
        result: {
          executedTransaction: () => ({
            inputNotes: () => ({ isEmpty: () => false, free: freeNotes }),
            free: freeExecuted
          })
        },
        prove: jest.fn(async () => {
          throw remoteErr;
        })
      })
      .mockResolvedValueOnce({
        id: 'tx-id-2',
        result: {
          executedTransaction: () => ({
            inputNotes: () => ({ isEmpty: () => true, free: freeNotes }),
            free: freeExecuted
          })
        },
        prove: jest.fn()
      });
    const fakeMidenClient = buildFakeMidenClient({ transactions: { executeRequest } });
    jest.doMock('lib/telemetry/report-operation', () => ({ reportProve }));
    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteType: { Private: 0, Public: 1 },
      TransactionProver: { newLocalProver: jest.fn(() => 'local') },
      TransactionRequest: {
        deserialize: jest.fn(() => ({
          ignoresInvalidInputNotes: () => true,
          expectedOutputOwnNotes: () => []
        }))
      }
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const { hasErrorBeforeSubmit } = await import('./sdk-error-code');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    const error = await client.newTransaction('acc-id', new Uint8Array([1, 2]), true).catch((e: unknown) => e);

    expect(executeRequest).toHaveBeenCalledTimes(2);
    expect(error).toMatchObject({ name: 'EmptyIgnoredInputNotesError' });
    expect((error as Error).cause).toBeUndefined();
    expect(hasErrorBeforeSubmit(error)).toBe(true);
    expect(reportProve).not.toHaveBeenCalledWith(expect.objectContaining({ step: 'prove_fallback' }));
    expect(freeNotes).toHaveBeenCalledTimes(2);
    expect(freeExecuted).toHaveBeenCalledTimes(2);
  });

  it('reports a newTransaction whose apply fails after its submit as submitted, with the store error as its cause (#1233)', async () => {
    const storeAbort = new Error('IndexedDB transaction aborted while applying the transaction update');
    const executeRequest = jest.fn(async () => ({
      id: 'tx-id',
      result: fakeTransactionResult,
      prove: jest.fn(async () => ({
        submit: jest.fn(async () => ({ apply: jest.fn(async () => Promise.reject(storeAbort)) }))
      }))
    }));
    const fakeMidenClient = buildFakeMidenClient({ transactions: { executeRequest } });
    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteType: { Private: 0, Public: 1 },
      TransactionProver: { newLocalProver: jest.fn(() => 'local') },
      TransactionRequest: { deserialize: jest.fn(() => ({})) }
    }));
    jest.doMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));

    const { MidenClientInterface } = await import('./miden-client-interface');
    const { extractSdkErrorCode } = await import('./sdk-error-code');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    const error = await settleThroughApplyRetry(() => client.newTransaction('acc-id', new Uint8Array([1, 2]), true));

    // A dApp transaction or an Agglayer bridge the node accepted: never re-executed, and reported
    // as landed so the loop catch completes it.
    expect(extractSdkErrorCode(error)).toBe('ApplyTransactionAfterSubmitFailed');
    expect(error).toHaveProperty('cause', storeAbort);
    expect(executeRequest).toHaveBeenCalledTimes(1);
  });

  it('tags a failure raised before markSubmitting, never one at or after it (#1081)', async () => {
    mockStagedSdk();
    const { hasErrorBeforeSubmit } = jest.requireActual('./sdk-error-code');
    const { MidenClientInterface } = await import('./miden-client-interface');
    // A delegated prove that fails, then a local re-prove that fails too: both before the submit.
    const failing = stagedExecuteRequest(() => {
      throw new Error('prover exploded');
    });
    const failingClient = MidenClientInterface.fromClient(
      buildFakeMidenClient({ transactions: { executeRequest: failing.executeRequest } }) as any,
      'net'
    );
    const proveError = await failingClient.newTransaction('acc-id', new Uint8Array([1]), true).catch((e: unknown) => e);
    expect(hasErrorBeforeSubmit(proveError)).toBe(true);
    // A submit the node refuses: at the submit.
    const refused = stagedExecuteRequest();
    refused.submit.mockRejectedValue(new Error('node refused'));
    const refusedClient = MidenClientInterface.fromClient(
      buildFakeMidenClient({ transactions: { executeRequest: refused.executeRequest } }) as any,
      'net'
    );
    const submitError = await refusedClient
      .newTransaction('acc-id', new Uint8Array([1]), true)
      .catch((e: unknown) => e);
    expect(hasErrorBeforeSubmit(submitError)).toBe(false);
  });

  it('tags a local prove that fails with nothing to fall back to (#1081)', async () => {
    mockStagedSdk();
    const { hasErrorBeforeSubmit } = jest.requireActual('./sdk-error-code');
    const { MidenClientInterface } = await import('./miden-client-interface');
    const failing = stagedExecuteRequest(() => {
      throw new Error('local prover exploded');
    });
    const client = MidenClientInterface.fromClient(
      buildFakeMidenClient({ transactions: { executeRequest: failing.executeRequest } }) as any,
      'net'
    );
    const error = await client.newTransaction('acc-id', new Uint8Array([1]), false).catch((e: unknown) => e);
    expect(error).toHaveProperty('message', 'local prover exploded');
    expect(hasErrorBeforeSubmit(error)).toBe(true);
    expect(failing.submit).not.toHaveBeenCalled();
  });

  it('tags a recall sync that fails before any request exists (#1081)', async () => {
    mockStagedSdk();
    const { hasErrorBeforeSubmit } = jest.requireActual('./sdk-error-code');
    const { MidenClientInterface } = await import('./miden-client-interface');
    const staged = stagedExecuteRequest();
    const client = MidenClientInterface.fromClient(
      buildFakeMidenClient({
        transactions: { executeRequest: staged.executeRequest },
        sync: jest.fn(async () => {
          throw new Error('sync failed');
        })
      }) as any,
      'net'
    );
    const error = await client
      .sendTransaction({
        accountId: 'acc-id',
        amount: BigInt(1),
        secondaryAccountId: 'recip',
        faucetId: 'faucet',
        noteType: 'public',
        type: 'send',
        extraInputs: { recallBlocks: 10 }
      } as any)
      .catch((e: unknown) => e);
    expect(hasErrorBeforeSubmit(error)).toBe(true);
    expect(staged.executeRequest).not.toHaveBeenCalled();
  });

  it('consumeNoteId returns TransactionResult', async () => {
    const staged = stagedExecuteRequest();
    // `consume` set here because the override replaces the default `transactions` wholesale, and
    // the assertion below needs a mock to read.
    const fakeMidenClient = buildFakeMidenClient({
      transactions: { executeRequest: staged.executeRequest, consume: jest.fn() }
    });
    mockStagedSdk();
    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    const result = await client.consumeNoteId({ accountId: 'acc-id', noteId: 'note-1', type: 'consume' } as any);

    expect(result).toBe(fakeTransactionResult);
    // Staged (#1233): execute, prove, submit and apply, never the SDK's opaque consume.
    expect(staged.executeRequest).toHaveBeenCalledWith('sdk-acc-id', {});
    expect(staged.apply).toHaveBeenCalledTimes(1);
    expect(fakeMidenClient.transactions.consume).not.toHaveBeenCalled();
  });

  it('consumeNoteId: a delegated consume whose remote prover never answers falls back locally (#718)', async () => {
    // A remote prover that goes quiet mid-proof used to park this call forever with the client
    // lock held, and every later claim queued behind it. The delegated prove is bounded and
    // pre-submit, so the fallback re-proves locally on the same notes (#1233 staged the consume).
    jest.useFakeTimers();
    try {
      const staged = stagedExecuteRequest();
      // Delegated attempt: the prove never settles. The local re-prove succeeds.
      staged.prove.mockImplementationOnce(() => new Promise<never>(() => {}));
      const fakeMidenClient = buildFakeMidenClient({ transactions: { executeRequest: staged.executeRequest } });
      mockStagedSdk();
      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      const pending = client.consumeNoteId({
        accountId: 'acc-id',
        noteId: 'note-1',
        type: 'consume',
        delegateTransaction: true
      } as any);

      await jest.advanceTimersByTimeAsync(DELEGATED_PROVE_TIMEOUT_MS);

      expect(await pending).toBe(fakeTransactionResult);
      expect(staged.prove).toHaveBeenCalledTimes(2);
      // First delegated (no explicit prover resolves in this test), then the local prover.
      expect(staged.prove.mock.calls[0]?.[0]?.prover).toBeUndefined();
      expect(staged.prove.mock.calls[1]?.[0]?.prover).toBe('local');
    } finally {
      jest.useRealTimers();
    }
  });

  describe('withDelegatedProveTimeout counts running time only (#473)', () => {
    let doc: HiddenDocument;
    let stopTracking: (() => void) | null = null;

    beforeEach(() => {
      jest.useFakeTimers();
      doc = installHiddenDocument();
    });

    afterEach(() => {
      stopTracking?.();
      stopTracking = null;
      doc.restore();
      jest.useRealTimers();
    });

    // One module registry for both, so the deadline reads the tracker these tests drive.
    async function loadWithTracking() {
      const backgroundTime = await import('lib/mobile/background-time');
      const { withDelegatedProveTimeout } = await import('./miden-client-interface');
      backgroundTime.initBackgroundTimeTracking();
      stopTracking = backgroundTime.__resetBackgroundTimeForTest;
      return withDelegatedProveTimeout;
    }

    function recordOutcome(promise: Promise<unknown>): () => unknown {
      let outcome: unknown;
      promise.then(
        value => {
          outcome = { value };
        },
        (error: unknown) => {
          outcome = { error };
        }
      );
      return () => outcome;
    }

    it('a prove that answers after 150 s, 140 s of them frozen in the background, resolves', async () => {
      const withDelegatedProveTimeout = await loadWithTracking();
      let answer!: (proof: string) => void;
      const outcome = recordOutcome(
        withDelegatedProveTimeout(
          new Promise<string>(resolve => {
            answer = resolve;
          }),
          'Delegated send prove'
        )
      );

      await jest.advanceTimersByTimeAsync(10_000);
      doc.setHidden(true);
      // The deadline's timer comes due inside the freeze.
      doc.freezeFor(DELEGATED_PROVE_TIMEOUT_MS + 20_000);
      doc.setHidden(false);
      expect(outcome()).toBeUndefined();
      answer('proof');
      // Also drains the zero-delay job a visibilitychange queues from another listener
      // in this import graph, so the only timer that could be left is the deadline.
      await jest.advanceTimersByTimeAsync(0);

      expect(outcome()).toEqual({ value: 'proof' });
      expect(jest.getTimerCount()).toBe(0);
    });

    it('rejects with the same message once DELEGATED_PROVE_TIMEOUT_MS of visible time pass', async () => {
      const withDelegatedProveTimeout = await loadWithTracking();
      const { isDelegatedProveTimeoutError } = await import('./miden-client-interface');
      const outcome = recordOutcome(withDelegatedProveTimeout(new Promise<never>(() => {}), 'Delegated send prove'));

      await jest.advanceTimersByTimeAsync(DELEGATED_PROVE_TIMEOUT_MS - 1);
      expect(outcome()).toBeUndefined();
      await jest.advanceTimersByTimeAsync(1);
      const settled = outcome() as { error: unknown };
      expect(settled).toEqual({
        error: new Error(
          `Delegated send prove timed out after ${DELEGATED_PROVE_TIMEOUT_MS}ms waiting for the remote prover`
        )
      });
      expect(isDelegatedProveTimeoutError(settled.error)).toBe(true);
      if (settled.error instanceof Error) {
        settled.error.message = 'opaque failure';
      }
      expect(isDelegatedProveTimeoutError(settled.error)).toBe(true);
      expect(isDelegatedProveTimeoutError(new Error('opaque failure'))).toBe(false);
      expect(isDelegatedProveTimeoutError(new Error('request timed out'))).toBe(true);
      expect(isDelegatedProveTimeoutError(new Error('deadline exceeded'))).toBe(true);
      expect(isDelegatedProveTimeoutError(new Error('prover unavailable'))).toBe(false);
      expect(isDelegatedProveTimeoutError('timeout')).toBe(false);
      expect(isDelegatedProveTimeoutError(null)).toBe(false);
      const hostile = new Error('safe');
      Object.defineProperty(hostile, 'message', {
        get() {
          throw new Error('throwing message');
        }
      });
      expect(isDelegatedProveTimeoutError(hostile)).toBe(false);
    });

    it('a prove that fails before the deadline cancels it', async () => {
      const withDelegatedProveTimeout = await loadWithTracking();
      const failure = new Error('prover unavailable');

      await expect(withDelegatedProveTimeout(Promise.reject(failure), 'Delegated send prove')).rejects.toBe(failure);
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  describe('proveDelegated re-proves remotely once across a freeze (#473)', () => {
    const LABEL = 'Delegated send prove';
    const RETRY_LOG = `[${LABEL}] failed across a frozen stretch; retrying the remote prover once`;
    let doc: HiddenDocument;
    let stopTracking: (() => void) | null = null;
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
      jest.useFakeTimers();
      doc = installHiddenDocument();
      warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      stopTracking?.();
      stopTracking = null;
      doc.restore();
      warnSpy.mockRestore();
      jest.useRealTimers();
    });

    // Each `newRemoteProver` call returns a distinct handle, so a retry's fresh prover is visible.
    async function loadProveDelegated() {
      let made = 0;
      const newRemoteProver = jest.fn(() => ({ remote: ++made }));
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        TransactionProver: { newRemoteProver, newLocalProver: jest.fn(() => 'local') }
      }));
      jest.doMock('lib/miden-chain/effective-endpoints', () => ({
        getEffectiveNetworkName: () => 'localnet',
        getEffectiveRpcUrl: () => 'rpc-local',
        getEffectiveProverUrl: () => 'https://prover.example',
        getEffectiveNoteTransportUrl: () => undefined
      }));
      const backgroundTime = await import('lib/mobile/background-time');
      const { proveDelegated } = await import('./miden-client-interface');
      backgroundTime.initBackgroundTimeTracking();
      stopTracking = backgroundTime.__resetBackgroundTimeForTest;
      return { proveDelegated, newRemoteProver };
    }

    /** A prove that stays in flight until the test fails it. */
    function pendingProve() {
      let fail!: (error: unknown) => void;
      const promise = new Promise<never>((_, reject) => {
        fail = reject;
      });
      return { promise, fail };
    }

    function freezeFor(ms: number) {
      doc.setHidden(true);
      doc.freezeFor(ms);
      doc.setHidden(false);
    }

    it('a prove that fails across a freeze is re-proved once with a fresh remote prover', async () => {
      const { proveDelegated, newRemoteProver } = await loadProveDelegated();
      const first = pendingProve();
      const prove = jest.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce('proof');
      const beforeRetry = jest.fn();
      const proving = proveDelegated(prove, LABEL, beforeRetry);

      freezeFor(140_000);
      const failure = new Error('DeadlineExceeded: Request timed out');
      first.fail(failure);

      await expect(proving).resolves.toBe('proof');
      expect(prove).toHaveBeenCalledTimes(2);
      expect(prove.mock.calls[0]?.[0]).toEqual({ remote: 1 });
      expect(prove.mock.calls[1]?.[0]).toEqual({ remote: 2 });
      expect(newRemoteProver).toHaveBeenCalledTimes(2);
      expect(beforeRetry).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(RETRY_LOG, failure);
      // Drains the zero-delay job a visibilitychange queues from another listener in this import
      // graph, so a timer left now is a deadline that was not cancelled.
      await jest.advanceTimersByTimeAsync(0);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('a prove that fails across a 40 s freeze is re-proved once remotely', async () => {
      const { proveDelegated, newRemoteProver } = await loadProveDelegated();
      const first = pendingProve();
      const prove = jest.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce('proof');
      const settled = proveDelegated(prove, LABEL, jest.fn()).then(
        value => ({ value }),
        (error: unknown) => ({ error })
      );

      freezeFor(40_000);
      first.fail(new Error('DeadlineExceeded: Request timed out'));
      const outcome = await settled;

      expect(newRemoteProver).toHaveBeenCalledTimes(2);
      expect(outcome).toEqual({ value: 'proof' });
      expect(prove).toHaveBeenCalledTimes(2);
    });

    it('a failure with no frozen time does not retry', async () => {
      const { proveDelegated } = await loadProveDelegated();
      const failure = new Error('prover unavailable');
      const prove = jest.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce('proof');
      const beforeRetry = jest.fn();

      await expect(proveDelegated(prove, LABEL, beforeRetry)).rejects.toBe(failure);
      expect(prove).toHaveBeenCalledTimes(1);
      expect(beforeRetry).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('a second failure propagates, the retry having run under a fresh DELEGATED_PROVE_TIMEOUT_MS deadline', async () => {
      const { proveDelegated } = await loadProveDelegated();
      const first = pendingProve();
      const prove = jest
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(new Promise<never>(() => {}));
      let outcome: unknown = 'pending';
      proveDelegated(prove, LABEL, jest.fn()).then(
        () => {
          outcome = 'resolved';
        },
        (error: unknown) => {
          outcome = error;
        }
      );

      freezeFor(DELEGATED_PROVE_TIMEOUT_MS + 20_000);
      first.fail(new Error('DeadlineExceeded: Request timed out'));
      // The retry gets a whole fresh deadline.
      await jest.advanceTimersByTimeAsync(DELEGATED_PROVE_TIMEOUT_MS - 1);
      expect(prove).toHaveBeenCalledTimes(2);
      expect(outcome).toBe('pending');
      await jest.advanceTimersByTimeAsync(1);

      expect(outcome).toEqual(
        new Error(`${LABEL} timed out after ${DELEGATED_PROVE_TIMEOUT_MS}ms waiting for the remote prover`)
      );
      expect(prove).toHaveBeenCalledTimes(2);
    });

    it('a trap across a freeze is never retried', async () => {
      const { proveDelegated } = await loadProveDelegated();
      const first = pendingProve();
      const prove = jest.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce('proof');
      const beforeRetry = jest.fn();
      const proving = proveDelegated(prove, LABEL, beforeRetry);

      freezeFor(140_000);
      const trap = new WebAssembly.RuntimeError('unreachable');
      first.fail(trap);

      await expect(proving).rejects.toBe(trap);
      expect(prove).toHaveBeenCalledTimes(1);
      expect(beforeRetry).not.toHaveBeenCalled();
    });

    it('a throwing beforeRetry propagates and no second prove starts', async () => {
      const { proveDelegated } = await loadProveDelegated();
      const first = pendingProve();
      const prove = jest.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce('proof');
      const holdGone = new Error('hold lost');
      const proving = proveDelegated(prove, LABEL, () => {
        throw holdGone;
      });

      freezeFor(140_000);
      first.fail(new Error('DeadlineExceeded: Request timed out'));

      await expect(proving).rejects.toBe(holdGone);
      expect(prove).toHaveBeenCalledTimes(1);
    });

    it('a consume whose client was retired during the freeze starts no remote re-prove', async () => {
      const first = pendingProve();
      const staged = stagedExecuteRequest();
      staged.prove.mockReturnValueOnce(first.promise);
      const fakeMidenClient = buildFakeMidenClient({ transactions: { executeRequest: staged.executeRequest } });
      mockStagedSdk();
      const backgroundTime = await import('lib/mobile/background-time');
      const { MidenClientInterface } = await import('./miden-client-interface');
      backgroundTime.initBackgroundTimeTracking();
      stopTracking = backgroundTime.__resetBackgroundTimeForTest;
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      let outcome: unknown = 'pending';
      client
        .consumeNoteId({ accountId: 'acc-id', noteId: 'note-1', type: 'consume', delegateTransaction: true } as any)
        .then(
          () => {
            outcome = 'resolved';
          },
          (error: unknown) => {
            outcome = error;
          }
        );
      await jest.advanceTimersByTimeAsync(0);
      expect(staged.prove).toHaveBeenCalledTimes(1);

      freezeFor(140_000);
      client.markPoisoned();
      first.fail(new Error('DeadlineExceeded: Request timed out'));
      await jest.advanceTimersByTimeAsync(0);

      expect(staged.prove).toHaveBeenCalledTimes(1);
      expect(outcome).toMatchObject({ name: 'WasmClientPoisonedError' });
      const { isLockEvictedError } = await import('./sdk-error-code');
      expect(isLockEvictedError(outcome)).toBe(true);
    });
  });

  it('marks syncState replaced-client WasmClientPoisonedError as lock-evicted (#2325)', async () => {
    jest.dontMock('lib/miden-chain/effective-endpoints');
    mockStagedSdk();
    const { MidenClientInterface } = await import('./miden-client-interface');
    const { isLockEvictedError } = await import('./sdk-error-code');
    const client = MidenClientInterface.fromClient(buildFakeMidenClient() as any, 'testnet');

    client.markPoisoned();
    const syncErr = await client.syncState().catch((err: unknown) => err);

    expect(syncErr).toMatchObject({ name: 'WasmClientPoisonedError' });
    expect(isLockEvictedError(syncErr)).toBe(true);
  });

  it('marks worker prove and staged prove/re-prove hold-loss evictions as lock-evicted (#2325)', async () => {
    jest.dontMock('lib/miden-chain/effective-endpoints');
    const { isLockEvictedError } = await import('./sdk-error-code');

    try {
      // 1. proveInWorker refuses when client was poisoned before proveInWorker runs (:2823)
      {
        mockStagedSdk();
        jest.doMock('./local-prove-transport', () => ({
          getLocalProveTransport: () => ({ prewarm: jest.fn() }),
          proveInWorker: jest.fn(),
          recordProveTiming: jest.fn()
        }));
        let client!: MidenClientInterfaceType;
        const staged = stagedExecuteRequest();
        staged.executeRequest.mockImplementationOnce(async () => {
          client.markPoisoned();
          return { id: 'tx-id', result: fakeTransactionResult, prove: staged.prove };
        });
        const { MidenClientInterface } = await import('./miden-client-interface');
        client = MidenClientInterface.fromClient(
          buildFakeMidenClient({ transactions: { executeRequest: staged.executeRequest } }) as any,
          'testnet'
        );
        const err = await client
          .consumeNoteId({ accountId: 'acc-id', noteId: 'note-1', type: 'consume' } as any)
          .catch(e => e);
        expect(isLockEvictedError(err)).toBe(true);
      }

      // 2. proveInWorkerAndSubmit refuses after proveInWorker when hold is poisoned during prove (:2279)
      {
        jest.resetModules();
        mockStagedSdk();
        const hold = { id: 'live-worker-hold' };
        jest.doMock('./miden-client', () => ({
          ...jest.requireActual('./miden-client'),
          getCurrentWasmLockHold: () => hold
        }));
        let client!: MidenClientInterfaceType;
        const proveInWorker = jest.fn(async () => {
          client.markPoisoned();
          return 'worker-proof';
        });
        jest.doMock('./local-prove-transport', () => ({
          getLocalProveTransport: () => ({ prewarm: jest.fn() }),
          proveInWorker,
          recordProveTiming: jest.fn()
        }));
        try {
          const staged = stagedExecuteRequest();
          const { MidenClientInterface } = await import('./miden-client-interface');
          const { isLockEvictedError: checkEvicted } = await import('./sdk-error-code');
          client = MidenClientInterface.fromClient(
            buildFakeMidenClient({ transactions: { executeRequest: staged.executeRequest } }) as any,
            'testnet'
          );
          const err = await client
            .consumeNoteId({ accountId: 'acc-id', noteId: 'note-1', type: 'consume' } as any)
            .catch(e => e);
          expect(proveInWorker).toHaveBeenCalledTimes(1);
          expect((err as Error & { cause?: Error }).cause?.message).toContain('after worker prove or submit gate');
          expect(checkEvicted(err)).toBe(true);
        } finally {
          jest.dontMock('./miden-client');
        }
      }

      // 3. proveInRealmAndSubmit local prove marks eviction right after prove (:2346)
      {
        jest.resetModules();
        mockStagedSdk();
        jest.dontMock('./local-prove-transport');
        let client!: MidenClientInterfaceType;
        const staged = stagedExecuteRequest(() => {
          client.markPoisoned();
        });
        const { MidenClientInterface } = await import('./miden-client-interface');
        const { isLockEvictedError: checkEvicted } = await import('./sdk-error-code');
        client = MidenClientInterface.fromClient(
          buildFakeMidenClient({ transactions: { executeRequest: staged.executeRequest } }) as any,
          'testnet'
        );
        const err = await client
          .consumeNoteId({ accountId: 'acc-id', noteId: 'note-1', type: 'consume', delegateTransaction: false } as any)
          .catch(e => e);
        expect(checkEvicted(err)).toBe(true);
      }

      // 4. proveDelegated remote re-prove guard marks eviction before passing error to proveWithFallback (:2327)
      {
        jest.resetModules();
        jest.useFakeTimers();
        const hiddenDoc = installHiddenDocument();
        let resetBgTime: (() => void) | undefined;
        try {
          mockStagedSdk();
          const reportProve = jest.fn();
          jest.doMock('lib/telemetry/report-operation', () => ({ reportProve }));
          let failFirst!: (err: unknown) => void;
          const firstProve = new Promise<never>((_, reject) => {
            failFirst = reject;
          });
          const staged = stagedExecuteRequest();
          staged.prove.mockReturnValueOnce(firstProve);
          const backgroundTime = await import('lib/mobile/background-time');
          backgroundTime.initBackgroundTimeTracking();
          resetBgTime = backgroundTime.__resetBackgroundTimeForTest;
          const { MidenClientInterface } = await import('./miden-client-interface');
          const { isLockEvictedError: checkEvicted } = await import('./sdk-error-code');
          const client = MidenClientInterface.fromClient(
            buildFakeMidenClient({ transactions: { executeRequest: staged.executeRequest } }) as any,
            'testnet'
          );
          const pending = client
            .consumeNoteId({ accountId: 'acc-id', noteId: 'note-1', type: 'consume', delegateTransaction: true } as any)
            .catch(e => e);
          await jest.advanceTimersByTimeAsync(0);
          hiddenDoc.setHidden(true);
          hiddenDoc.freezeFor(140_000);
          hiddenDoc.setHidden(false);
          client.markPoisoned();
          failFirst(new Error('DeadlineExceeded: Request timed out'));
          await pending;
          expect(checkEvicted(reportProve.mock.calls[0]?.[0]?.error)).toBe(true);
        } finally {
          resetBgTime?.();
          jest.dontMock('lib/telemetry/report-operation');
          hiddenDoc.restore();
          jest.useRealTimers();
        }
      }
    } finally {
      jest.dontMock('./local-prove-transport');
    }
  });

  it('every non-Guardian write leaf builds its request with EXPIRATION_DELTA_BLOCKS itself (#1081)', async () => {
    const staged = stagedExecuteRequest();
    mockStagedSdk({
      getWasmOrThrow: async () => ({
        AccountId: { fromHex: (id: string) => id, fromBech32: (id: string) => id },
        NoteType: { Public: 'public', Private: 'private' }
      })
    });
    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(
      buildFakeMidenClient({
        transactions: { executeRequest: staged.executeRequest },
        __inner: {
          getAccount: jest.fn(async () => ({ vault: jest.fn() })),
          getInputNote: jest.fn(async (id: string) => ({ toNote: () => ({ note: id }) })),
          newPswapCreateTransactionRequest: jest.fn(() => ({ serialize: () => new Uint8Array([3]) }))
        }
      }) as any,
      'testnet'
    );

    await client.consumeNoteId({ accountId: 'acc-id', noteId: 'note-1', type: 'consume' } as any);
    await client.sendTransaction({
      accountId: 'sender',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet',
      noteType: 'public',
      amount: BigInt(1),
      extraInputs: {}
    } as any);
    const feeContext = {
      scope: 'testnet|current-endpoint',
      nativeAssetId: 'native-faucet',
      feeFaucetId: null,
      baseFee: 7n
    };
    await client.swapTransaction(
      {
        accountId: 'acc-id',
        faucetId: 'offered-faucet',
        amount: BigInt(10),
        type: 'swap',
        extraInputs: {
          requestedFaucetId: 'wanted-faucet',
          requestedAmount: BigInt(20),
          balanceScope: 'testnet|current-endpoint'
        }
      } as any,
      undefined,
      feeContext
    );

    const { buildConsumeTransactionRequest, buildSendTransactionRequest, buildPswapCreateRequest } =
      jest.requireMock('./helpers');
    expect(buildConsumeTransactionRequest).toHaveBeenCalledWith(expect.any(Array), EXPIRATION_DELTA_BLOCKS);
    expect(buildSendTransactionRequest).toHaveBeenCalledWith(
      expect.anything(),
      'sender',
      'recipient',
      'faucet',
      BigInt(1),
      'public',
      EXPIRATION_DELTA_BLOCKS,
      undefined
    );
    expect(buildPswapCreateRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'offered-faucet',
      BigInt(10),
      EXPIRATION_DELTA_BLOCKS
    );
    expect(jest.requireMock('lib/miden/swap/balance').assertSwapAccountBalance).toHaveBeenCalledWith(
      expect.anything(),
      'acc-id',
      'offered-faucet',
      10n,
      feeContext,
      'testnet|current-endpoint'
    );
  });

  it('consumeNoteId consumes every noteId in one transaction when a batch is given', async () => {
    const staged = stagedExecuteRequest();
    const inner = {
      getInputNote: jest.fn(async (id: string) => ({ toNote: () => ({ note: id }) })),
      newConsumeTransactionRequest: jest.fn(async (_notes: unknown[], _account: unknown) => ({
        serialize: () => new Uint8Array([8])
      }))
    };
    const fakeMidenClient = buildFakeMidenClient({
      transactions: { executeRequest: staged.executeRequest },
      __inner: inner
    });
    mockStagedSdk();
    const { MidenClientInterface } = await import('./miden-client-interface');
    const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

    await client.consumeNoteId({
      accountId: 'acc-id',
      noteId: 'note-1',
      noteIds: ['note-1', 'note-2', 'note-3'],
      type: 'consume'
    } as any);

    const { buildConsumeTransactionRequest } = jest.requireMock('./helpers');
    expect(buildConsumeTransactionRequest).toHaveBeenCalledWith(expect.any(Array), 600);
    // The SDK's finished request has no expiration setter, so it is no longer built.
    expect(inner.newConsumeTransactionRequest).not.toHaveBeenCalled();
    // Claim All batches into a single consume (one proof, one submit) rather
    // than falling back to the singular `noteId`.
    expect(buildConsumeTransactionRequest).toHaveBeenCalledTimes(1);
    expect(buildConsumeTransactionRequest.mock.calls[0]?.[0]).toEqual([
      { note: 'note-1' },
      { note: 'note-2' },
      { note: 'note-3' }
    ]);
    expect(staged.submit).toHaveBeenCalledTimes(1);
  });

  describe('miscellaneous branches', () => {
    it('create() returns a mock-network client when MIDEN_USE_MOCK_CLIENT=true', async () => {
      const fakeMockClient = buildFakeMidenClient();
      const createMock = jest.fn(async () => fakeMockClient);

      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        NoteType: { Private: 0, Public: 1 },
        MidenClient: { create: jest.fn(), createMock },
        NoteFile: { deserialize: jest.fn(() => ({ noteType: () => 'NoteId', free: jest.fn() })) },
        AccountFile: { deserialize: jest.fn(() => ({})) },
        TransactionRequest: { deserialize: jest.fn(() => ({})) },
        TransactionProver: {
          newRemoteProver: jest.fn(() => 'remote'),
          newLocalProver: jest.fn(() => 'local')
        },
        NoteExportFormat: { Id: 'Id', Full: 'Full', Details: 'Details' },
        exportStore: jest.fn(async () => '{}'),
        importStore: jest.fn()
      }));
      jest.doMock('lib/miden-chain/effective-endpoints', () => ({
        getEffectiveNetworkName: () => 'localnet',
        getEffectiveRpcUrl: () => 'rpc',
        getEffectiveProverUrl: () => undefined,
        getEffectiveNoteTransportUrl: () => undefined,
        getEffectiveFeeFaucetId: () => '0xfee'
      }));
      jest.doMock('./helpers', () => ({
        getBech32AddressFromAccountId: (id: any) => String(id),
        walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
        accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
        canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
        buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
      }));
      jest.doMock('lib/miden/activity/connectivity-issues', () => ({ addConnectivityIssue: jest.fn() }));

      const prev = process.env.MIDEN_USE_MOCK_CLIENT;
      process.env.MIDEN_USE_MOCK_CLIENT = 'true';
      try {
        const { MidenClientInterface } = await import('./miden-client-interface');
        const client = await MidenClientInterface.create({ seed: new Uint8Array([1, 2, 3]) });
        expect(client.network).toBe('mock');
        expect(createMock).toHaveBeenCalledWith({ seed: expect.any(Uint8Array) });
        const { snapshotCrashDiagnostics } = await import('lib/telemetry/crash-diagnostics');
        const failure = new Error('mock startup failed');
        createMock.mockRejectedValueOnce(failure);
        await expect(MidenClientInterface.create()).rejects.toBe(failure);
        expect(snapshotCrashDiagnostics(failure)).toEqual({
          operation: 'sdk_initialize',
          stage: 'mock_create',
          workerMode: 'disabled'
        });
      } finally {
        process.env.MIDEN_USE_MOCK_CLIENT = prev;
      }
    });

    it('create() omits keystore when no keystore callbacks are provided', async () => {
      const fakeMidenClient = buildFakeMidenClient();
      const createReal = jest.fn(async () => fakeMidenClient);

      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        NoteType: { Private: 0, Public: 1 },
        MidenClient: { create: createReal, createMock: jest.fn() },
        NoteFile: { deserialize: jest.fn(() => ({ noteType: () => 'NoteId', free: jest.fn() })) },
        AccountFile: { deserialize: jest.fn(() => ({})) },
        TransactionRequest: { deserialize: jest.fn(() => ({})) },
        TransactionProver: {
          newRemoteProver: jest.fn(() => 'remote'),
          newLocalProver: jest.fn(() => 'local')
        },
        NoteExportFormat: { Id: 'Id', Full: 'Full', Details: 'Details' },
        exportStore: jest.fn(async () => '{}'),
        importStore: jest.fn()
      }));
      jest.doMock('lib/miden-chain/effective-endpoints', () => ({
        getEffectiveNetworkName: () => 'localnet',
        getEffectiveRpcUrl: () => 'rpc',
        getEffectiveProverUrl: () => undefined,
        getEffectiveNoteTransportUrl: () => undefined,
        getEffectiveFeeFaucetId: () => '0xfee'
      }));
      jest.doMock('./helpers', () => ({
        getBech32AddressFromAccountId: (id: any) => String(id),
        walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
        accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
        canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
        buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
      }));
      jest.doMock('lib/miden/activity/connectivity-issues', () => ({ addConnectivityIssue: jest.fn() }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      await MidenClientInterface.create({}); // no callbacks → hasKeystore=false → keystore: undefined

      expect(createReal).toHaveBeenCalledWith(
        expect.objectContaining({
          keystore: undefined
        })
      );
    });

    it('create() refuses by name the keystore members the creator left out (#878)', async () => {
      const fakeMidenClient = buildFakeMidenClient();
      const createReal = jest.fn(async (_options: any) => fakeMidenClient);

      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        NoteType: { Private: 0, Public: 1 },
        MidenClient: { create: createReal, createMock: jest.fn() },
        NoteFile: { deserialize: jest.fn(() => ({ noteType: () => 'NoteId', free: jest.fn() })) },
        AccountFile: { deserialize: jest.fn(() => ({})) },
        TransactionRequest: { deserialize: jest.fn(() => ({})) },
        TransactionProver: {
          newRemoteProver: jest.fn(() => 'remote'),
          newLocalProver: jest.fn(() => 'local')
        },
        NoteExportFormat: { Id: 'Id', Full: 'Full', Details: 'Details' },
        exportStore: jest.fn(async () => '{}'),
        importStore: jest.fn()
      }));
      jest.doMock('lib/miden-chain/effective-endpoints', () => ({
        getEffectiveNetworkName: () => 'localnet',
        getEffectiveRpcUrl: () => 'rpc',
        getEffectiveProverUrl: () => undefined,
        getEffectiveNoteTransportUrl: () => undefined,
        getEffectiveFeeFaucetId: () => '0xfee'
      }));
      jest.doMock('./helpers', () => ({
        getBech32AddressFromAccountId: (id: any) => String(id),
        walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
        accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
        canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
        buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
      }));
      jest.doMock('lib/miden/activity/connectivity-issues', () => ({ addConnectivityIssue: jest.fn() }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const signCallback = jest.fn(async () => new Uint8Array([1]));
      // The offscreen document's shape: a signer and nothing else.
      await MidenClientInterface.create({ signCallback });

      const { keystore } = createReal.mock.calls[0]![0];
      // Functions that refuse by name, not undefined slots: a TypeError on an undefined
      // member would also name it, so the pin is the refusal phrase and the type.
      expect(typeof keystore.getKey).toBe('function');
      expect(typeof keystore.insertKey).toBe('function');
      await expect(keystore.getKey('pk')).rejects.toThrow(
        'getKey requested on a client created with no getKey callback'
      );
      await expect(keystore.insertKey('pk', 'sk')).rejects.toThrow(
        'insertKey requested on a client created with no insertKey callback'
      );
      expect(typeof keystore.sign).toBe('function');
      expect(keystore.sign).not.toBe(signCallback);
    });

    it('createGuardianMidenWallet returns accountId + hot/cold key material', async () => {
      const fakeMidenClient = buildFakeMidenClient();
      const keys = {
        hotPublicKey: 'hot-pub',
        coldPublicKey: 'cold-pub',
        hotCiphertext: 'hot-ct',
        coldSecretKeyHex: 'cold-sk'
      };
      const createGuardianAccount = jest.fn(async () => ({
        account: { id: () => ({ toString: () => 'guardian-id' }) },
        keys,
        guardianEndpoint: 'https://picked-guardian.example',
        registration: { stateBase64: 'state' }
      }));

      jest.doMock('./helpers', () => ({
        getBech32AddressFromAccountId: (id: any) => (typeof id === 'function' ? id().toString() : String(id)),
        walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
        accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
        canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
        buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
      }));
      jest.doMock('screens/onboarding/types', () => ({
        WalletType: { OnChain: 'on-chain', OffChain: 'off-chain', Guardian: 'guardian' }
      }));
      jest.doMock('../guardian/account', () => ({
        createGuardianAccount,
        hasSignerCommitment: jest.fn()
      }));
      jest.doMock('lib/miden/activity/connectivity-issues', () => ({
        addConnectivityIssue: jest.fn()
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      const createKey = {
        guardianEndpoint: 'https://picked-guardian.example',
        guardianCommitment: 'c',
        guardianPubkey: 'p',
        rateLimitBudgetLeftMs: 90_000
      };
      const assertLive = jest.fn();
      const result = await client.createGuardianMidenWallet(new Uint8Array([9]), createKey, assertLive);

      // The caller fetched createKey before this hold (#1207) and forwards it
      // straight through; the caller's hold re-check goes through as itself:
      // any other function drops every re-check the vault's hold relies on.
      expect(createGuardianAccount).toHaveBeenCalledWith(
        fakeMidenClient,
        createKey,
        expect.any(Uint8Array),
        assertLive
      );
      expect(result).toEqual({
        accountId: 'guardian-id',
        keys,
        guardianEndpoint: 'https://picked-guardian.example',
        registration: { stateBase64: 'state' }
      });
    });

    // A Guardian account is created only through createGuardianMidenWallet, whose caller fetches
    // the key before its hold and registers after it (#1207); createMidenWallet runs inside a hold.
    it('createMidenWallet refuses a Guardian wallet type, fetching no guardian key and building no account', async () => {
      const fakeMidenClient = buildFakeMidenClient();
      const fetchGuardianCreateKey = jest.fn(async () => ({
        guardianEndpoint: 'https://default-guardian.example',
        guardianCommitment: 'c',
        rateLimitBudgetLeftMs: 90_000
      }));
      const createGuardianAccount = jest.fn(async () => ({
        account: { id: () => ({ toString: () => 'guardian-id' }) },
        registration: { stateBase64: 'state' }
      }));

      jest.doMock('./helpers', () => ({ getBech32AddressFromAccountId: (id: unknown) => String(id) }));
      jest.doMock('screens/onboarding/types', () => ({
        WalletType: { OnChain: 'on-chain', OffChain: 'off-chain', Guardian: 'guardian' }
      }));
      jest.doMock('../guardian/account', () => ({
        fetchGuardianCreateKey,
        createGuardianAccount,
        registerGuardianAccount: jest.fn(async () => {}),
        hasSignerCommitment: jest.fn()
      }));
      jest.doMock('lib/miden/activity/connectivity-issues', () => ({
        addConnectivityIssue: jest.fn()
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const { WalletType } = await import('screens/onboarding/types');
      const client = MidenClientInterface.fromClient(fakeMidenClient as never, 'testnet');

      await expect(client.createMidenWallet(WalletType.Guardian, new Uint8Array([9]))).rejects.toThrow(
        'createGuardianMidenWallet'
      );
      expect(fetchGuardianCreateKey).not.toHaveBeenCalled();
      expect(createGuardianAccount).not.toHaveBeenCalled();
      expect(fakeMidenClient.accounts.create).not.toHaveBeenCalled();
    });

    // Shared by the two recovery cases below: two matches at HD index 0, then misses until the gap
    // limit ends the scan (a hold per match is two holds; one hoisted around the index's matches
    // would be one). The lock mock counts holds and records labels; the adoption and the key insert
    // refuse a call made outside a hold; the hold check throws the poison error once revoked.
    // Every served account's hot and guardian slots; the account seed binds both.
    const SERVED_HOT = 'd0'.repeat(32);
    const SERVED_GUARDIAN = 'be'.repeat(32);
    const setupRecovery = async (
      onLookup?: (client: MidenClientInterfaceType) => void,
      {
        finds = true,
        falconFinds = false,
        network = 'testnet',
        endpoint = 'https://guardian.example',
        realChainReads = false
      } = {}
    ) => {
      const held = { count: 0, labels: [] as string[], revoked: false };
      const lookupCalls = { count: 0 };
      let iface: MidenClientInterfaceType | undefined;
      const requireHeld = (what: string) => {
        if (held.count === 0) throw new Error(`${what} called with no WASM lock hold`);
      };
      const insert = jest.fn(async (_id: unknown, _sk: unknown) => requireHeld('keystore.insert'));
      const adopt = jest.fn(async (_client: unknown, _account: unknown) => {
        events.push('adopt');
        requireHeld('insertGuardianAccountMonotonically');
      });
      const fakeMidenClient = { ...buildFakeMidenClient(), keystore: { insert } };
      let lookups = 0;
      const matchAt = (n: number) => ({ state: { stateJson: { data: Buffer.from([n]).toString('base64') } } });
      const scripted: Array<number[]> = [[1, 2]];
      const accountNames: Record<number, string> = { 1: 'recovered-a', 2: 'recovered-b', 3: 'recovered-c' };
      // Accounts never deployed; the chain read below still reports every account deployed.
      const fresh = new Set<number>();
      const accountFor = (bytes: Uint8Array) => ({
        id: () => ({ toString: () => accountNames[bytes[0] ?? 0], free: jest.fn() }),
        nonce: () => ({ asInt: () => 1n, free: jest.fn() }),
        isNew: () => fresh.has(bytes[0] ?? 0),
        to_commitment: () => ({ toHex: () => '0xfeed', free: jest.fn() })
      });
      const events: string[] = [];
      const signerSlots: Record<number, string> = {};
      // Accounts 1 and 2 are served at index 0, account 3 at index 1.
      const coldSlotOf = (acc: { id: () => { toString: () => string } }) => {
        const n = Number(Object.keys(accountNames).find(k => accountNames[Number(k)] === acc.id().toString()));
        return signerSlots[n] ?? (n <= 2 ? 'c001' : 'c002');
      };
      // With `realChainReads` the real reader runs on this node client; each read waits until the test settles it.
      const nodeReads = {
        pending: [] as Array<{ id: string; heldAtStart: number; settle: (read: unknown) => void }>,
        createNodeReads: jest.fn(async () => ({
          account: jest.fn(
            (id: string) =>
              new Promise(settle => {
                nodeReads.pending.push({ id, heldAtStart: held.count, settle });
              })
          )
        }))
      };
      // The stub accounts all hash to 'feed', so the chain agrees with them unless a test says otherwise.
      // One batch for every id: the answer is a map keyed by id, and a decode hold still current throws.
      const chainStates = jest.fn(
        async (ids: readonly string[]): Promise<Map<string, AccountChainState>> =>
          new Map(ids.map(id => [id, { kind: 'deployed', commitment: 'feed' }]))
      );
      const chainRead = jest.fn(async (ids: readonly string[]): Promise<Map<string, AccountChainState>> => {
        if (held.count > 0) throw new Error('chain read with the WASM lock held');
        return chainStates(ids);
      });
      // By default the phrase rebuilds the account served for its cold key: index 0 serves accounts 1 and 2.
      const rebuild = jest.fn(async (recipe: { coldCommitment: string; initSeed: Uint8Array }) => {
        if (held.count === 0) throw new Error('rebuilt with no WASM lock hold');
        return { accountIdHex: recipe.coldCommitment === '0xC001' ? 'recovered-a' : 'recovered-c', commitment: 'feed' };
      });

      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...jest.requireActual('../../../../__mocks__/wasmMock.js'),
        AuthSecretKey: {
          // The commitment follows the seed, so every HD index derives its own.
          ecdsaWithRNG: jest.fn((seed: Uint8Array) => {
            const commitment = `0xC0${String(seed[0]).padStart(2, '0')}`;
            return {
              publicKey: () => ({
                serialize: () => new Uint8Array([0, 0xaa, 0xbb]),
                toCommitment: () => ({ toHex: () => commitment, free: jest.fn() }),
                free: jest.fn()
              }),
              serialize: () => new Uint8Array([0xcc])
            };
          }),
          rpoFalconWithRNG: jest.fn((seed: Uint8Array) => {
            const commitment = `0xF0${String(seed[0]).padStart(2, '0')}`;
            return {
              publicKey: () => ({
                serialize: () => new Uint8Array([1, 0x11, 0x22]),
                toCommitment: () => ({ toHex: () => commitment, free: jest.fn() }),
                free: jest.fn()
              }),
              serialize: () => new Uint8Array([0x33])
            };
          })
        },
        Account: { deserialize: jest.fn((bytes: Uint8Array) => accountFor(bytes)) }
      }));
      jest.doMock('./miden-client', () => {
        const { WasmClientPoisonedError } = jest.requireActual('./wasm-client-poison');
        return {
          withWasmClientLock: async <T>(fn: (hold: object) => Promise<T>, options?: { label?: string }) => {
            held.count++;
            held.labels.push(options?.label ?? '');
            try {
              return await fn({});
            } finally {
              held.count--;
            }
          },
          assertWasmHoldCurrent: (_hold: object, where: string) => {
            if (held.revoked) throw new WasmClientPoisonedError('watchdog', new Error(`operation abandoned ${where}`));
          },
          yieldWasmClientLock: async <T>(op: () => Promise<T>) => op(),
          withWasmLockWatchdogPaused: async <T>(op: () => Promise<T>) => op(),
          getCurrentWasmLockHold: () => null
        };
      });
      jest.doMock('@openzeppelin/miden-multisig-client', () => ({
        MultisigClient: class {
          recoverByKey = jest.fn(async (signer: { scheme: string; commitment?: string }) => {
            lookupCalls.count++;
            if (iface) onLookup?.(iface);
            if (signer.scheme === 'falcon') {
              return falconFinds && signer.commitment === '0xF001' ? [matchAt(1)] : [];
            }
            return finds ? (scripted[lookups++] ?? []).map(matchAt) : [];
          });
        },
        EcdsaSigner: class {},
        FalconSigner: class {
          readonly scheme = 'falcon';
          readonly commitment: string;
          constructor(key: { publicKey(): { toCommitment(): { toHex(): string } } }) {
            this.commitment = key.publicKey().toCommitment().toHex();
          }
        },
        AccountInspector: {
          getSignerPublicKeyCommitments: jest.fn((acc: { id: () => { toString: () => string } }) => {
            events.push('verify');
            return [SERVED_HOT, coldSlotOf(acc)];
          }),
          getGuardianPublicKeyCommitment: jest.fn(() => SERVED_GUARDIAN),
          fromAccount: jest.fn(() => ({
            numSigners: 2,
            threshold: 1,
            signerCommitments: [SERVED_HOT, '0xf001'],
            signers: [
              { commitment: SERVED_HOT, scheme: 'falcon' },
              { commitment: '0xf001', scheme: 'falcon' }
            ],
            guardianCommitment: SERVED_GUARDIAN,
            guardianScheme: 'ecdsa',
            procedureThresholds: new Map(),
            vaultBalances: []
          }))
        }
      }));
      jest.doMock('../guardian/account', () => ({
        createGuardianAccount: jest.fn(),
        hasSignerCommitment: jest.fn(),
        insertGuardianAccountMonotonically: adopt
      }));
      jest.doMock('../guardian/native-http');
      if (realChainReads) {
        jest.doMock('../guardian/recovery-verification', () => jest.requireActual('../guardian/recovery-verification'));
        jest.doMock('../transaction/reconcile-reads', () => ({
          RPC_READ_TIMEOUT_MS: 15_000,
          createNodeReads: nodeReads.createNodeReads
        }));
      } else {
        jest.doMock('../guardian/recovery-verification', () => ({
          ...jest.requireActual('../guardian/recovery-verification'),
          readAccountChainStates: chainRead
        }));
      }
      jest.doMock('../guardian/account-recipe', () => ({
        ...jest.requireActual('../guardian/account-recipe'),
        rebuildGuardianAccount: rebuild
      }));
      jest.doMock('./helpers', () => ({
        getBech32AddressFromAccountId: (id: any) => (typeof id === 'function' ? id().toString() : String(id))
      }));
      jest.doMock('lib/miden-chain/effective-endpoints', () => ({
        getEffectiveNetworkName: () => 'testnet',
        getEffectiveRpcUrl: () => 'https://rpc.example',
        getEffectiveProverUrl: () => undefined,
        getEffectiveNoteTransportUrl: () => undefined,
        getEffectiveFeeFaucetId: () => '0xfee'
      }));
      jest.doMock('lib/miden/activity/connectivity-issues', () => ({ addConnectivityIssue: jest.fn() }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, network);
      iface = client;
      const recover = async () =>
        client.adoptPreparedGuardianSeedRecovery(
          await client.prepareGuardianRecoveryBySeed(hdIndex => new Uint8Array(32).fill(hdIndex + 1), endpoint)
        );
      return {
        held,
        insert,
        adopt,
        fakeMidenClient,
        client,
        lookupCalls,
        recover,
        probes: requireProbes(),
        scripted,
        events,
        signerSlots,
        chainRead,
        chainStates,
        fresh,
        rebuild,
        nodeReads
      };
    };

    it('adopts a confirmed rotated Guardian account with the recovered Falcon cold key', async () => {
      const { adopt, client, insert } = await setupRecovery(undefined, { finds: false, falconFinds: true });
      const derive = jest.fn((hdIndex: number, scheme?: 'ecdsa' | 'falcon') => {
        const seed = new Uint8Array(32).fill(hdIndex + 1);
        if (scheme === 'falcon') seed[1] = 9;
        return seed;
      });

      const prepared = await client.prepareGuardianRecoveryBySeed(derive, 'https://guardian.example');
      expect(derive).toHaveBeenCalledWith(0, 'ecdsa');
      expect(derive).toHaveBeenCalledWith(0, 'falcon');
      expect(adopt).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();

      await expect(client.adoptPreparedGuardianSeedRecovery(prepared)).resolves.toEqual([
        {
          accountId: 'recovered-a',
          hdIndex: 0,
          coldPublicKey: '1122',
          coldSecretKeyHex: '33',
          guardianWalletAuthScheme: 'falcon'
        }
      ]);
      expect(adopt).toHaveBeenCalledTimes(1);
      expect(insert).toHaveBeenCalledTimes(1);
    });

    it('prepareGuardianRecoveryBySeed + adoptPreparedGuardianSeedRecovery adopts each match under the WASM lock and inserts its cold key', async () => {
      const { held, insert, adopt, fakeMidenClient, recover, probes } = await setupRecovery();

      const recovered = await recover();

      expect(recovered).toEqual([
        { accountId: 'recovered-a', hdIndex: 0, coldPublicKey: 'aabb', coldSecretKeyHex: 'cc' },
        { accountId: 'recovered-b', hdIndex: 0, coldPublicKey: 'aabb', coldSecretKeyHex: 'cc' }
      ]);
      // One labelled hold per match; the adoption and the insert ran inside it, on this client, with that match.
      expect(held.labels).toEqual([
        'recover-guardian-decode',
        'recover-guardian-decode',
        'recover-guardian-adopt',
        'recover-guardian-adopt'
      ]);
      expect(adopt.mock.calls.map(([c, a]) => [c, (a as any).id().toString()])).toEqual([
        [fakeMidenClient, 'recovered-a'],
        [fakeMidenClient, 'recovered-b']
      ]);
      expect(insert).toHaveBeenCalledTimes(2);
      expect(held.count).toBe(0);
      // Not yet bound, so the endpoint stays routed only once an account is adopted from it.
      expect(probes.mockProbeVerdicts).toEqual([['https://guardian.example', true]]);
      expect(probes.registerGuardianOrigin).not.toHaveBeenCalled();
    });

    it('seed recovery refuses an account whose recovery signer is not the key derived at that index, adopting nothing', async () => {
      jest.doMock('lib/i18n', () => ({ getMessage: (key: string) => key }));
      const { insert, adopt, recover, signerSlots } = await setupRecovery();
      signerSlots[2] = 'ffff';

      await expect(recover()).rejects.toMatchObject({
        code: 'GUARDIAN_RECOVERY_UNVERIFIED',
        message: 'guardianRecoveryUnverified'
      });
      expect(adopt).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    });

    it('seed recovery verifies every match of every index before adopting any', async () => {
      const { insert, scripted, events, recover } = await setupRecovery();
      scripted.push([3]);
      const sks: unknown[] = [];
      const { AuthSecretKey } = await import('@miden-sdk/miden-sdk/lazy');
      const ecdsaWithRNG = AuthSecretKey.ecdsaWithRNG as jest.Mock;
      const derive = ecdsaWithRNG.getMockImplementation()!;
      ecdsaWithRNG.mockImplementation((seed: Uint8Array) => {
        const sk = derive(seed);
        sks.push(sk);
        return sk;
      });

      const recovered = await recover();

      expect(recovered.map(r => r.hdIndex)).toEqual([0, 0, 1]);
      // Every match was verified, and all of it before the first adoption.
      expect(events.filter(e => e === 'verify').length).toBeGreaterThanOrEqual(3);
      expect(events.indexOf('adopt')).toBeGreaterThan(events.lastIndexOf('verify'));
      expect(events.filter(e => e === 'adopt')).toHaveLength(3);
      const inserted = insert.mock.calls.map(call => (call as unknown[])[1]);
      expect(inserted).toEqual([sks[0], sks[0], sks[1]]);
    });

    it("seed recovery refuses an account at one index that carries another index's recovery key, adopting nothing", async () => {
      jest.doMock('lib/i18n', () => ({ getMessage: (key: string) => key }));
      const { insert, adopt, scripted, signerSlots, recover } = await setupRecovery();
      scripted.push([3]);
      signerSlots[3] = 'c001';

      await expect(recover()).rejects.toMatchObject({ code: 'GUARDIAN_RECOVERY_UNVERIFIED' });
      expect(adopt).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    });

    it('seed recovery refuses a deployed account whose served state differs from the chain, adopting nothing', async () => {
      jest.doMock('lib/i18n', () => ({ getMessage: (key: string) => key }));
      const { insert, adopt, chainStates, recover } = await setupRecovery();
      chainStates.mockImplementation(
        async (ids: readonly string[]) =>
          new Map(
            ids.map(id => [
              id,
              id === 'recovered-b'
                ? { kind: 'deployed' as const, commitment: 'beef' }
                : { kind: 'deployed' as const, commitment: 'feed' }
            ])
          )
      );

      await expect(recover()).rejects.toMatchObject({
        code: 'GUARDIAN_RECOVERY_UNVERIFIED',
        message: 'guardianRecoveryBehindNetwork'
      });
      expect(adopt).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    });

    it('seed recovery refuses with the network copy when the chain cannot be read, adopting nothing', async () => {
      jest.doMock('lib/i18n', () => ({ getMessage: (key: string) => key }));
      const { insert, adopt, chainStates, recover } = await setupRecovery();
      chainStates.mockImplementation(
        async (ids: readonly string[]) => new Map(ids.map(id => [id, { kind: 'unknown' as const }]))
      );

      await expect(recover()).rejects.toMatchObject({
        code: 'GUARDIAN_RECOVERY_NETWORK_UNREACHABLE',
        message: 'guardianRecoveryNetworkUnreachable'
      });
      expect(adopt).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    });

    it('seed recovery reads the chain once per account and outside the WASM lock', async () => {
      const { chainRead, scripted, recover } = await setupRecovery();
      scripted[0] = [1, 1, 2];

      await recover();

      // Three matches of two accounts: one batch, none under a hold (the mock throws if one is held).
      expect(chainRead).toHaveBeenCalledTimes(1);
      expect(chainRead.mock.calls[0]?.[0]).toEqual(['recovered-a', 'recovered-a', 'recovered-b']);
    });

    it('seed recovery reads every served account on one node client, with the reads in flight together and no hold', async () => {
      try {
        const { nodeReads, recover } = await setupRecovery(undefined, { realChainReads: true });
        const recovering = recover();
        for (let tick = 0; tick < 50 && nodeReads.pending.length < 2; tick++) {
          await new Promise(resolve => setTimeout(resolve, 0));
        }

        expect(nodeReads.pending.map(read => read.id).sort()).toEqual(['recovered-a', 'recovered-b']);
        expect(nodeReads.createNodeReads).toHaveBeenCalledTimes(1);
        expect(nodeReads.pending.every(read => read.heldAtStart === 0)).toBe(true);
        for (const read of nodeReads.pending) read.settle({ ok: true, state: { blockNum: 1, commitment: '0xfeed' } });
        await expect(recovering).resolves.toHaveLength(2);
      } finally {
        jest.dontMock('../transaction/reconcile-reads');
      }
    });

    it('seed recovery adopts a deployed account whose served state is the chain state', async () => {
      const { adopt, chainRead, recover } = await setupRecovery();

      await expect(recover()).resolves.toHaveLength(2);
      expect(chainRead).toHaveBeenCalledTimes(1);
      expect(chainRead.mock.calls[0]?.[0]).toEqual(['recovered-a', 'recovered-b']);
      expect(adopt).toHaveBeenCalledTimes(2);
    });

    it('seed recovery refuses a never-deployed account that does not rebuild from the recovery phrase, adopting nothing', async () => {
      jest.doMock('lib/i18n', () => ({ getMessage: (key: string) => key }));
      const { insert, adopt, chainStates, scripted, fresh, rebuild, recover } = await setupRecovery();
      scripted[0] = [1];
      fresh.add(1);
      chainStates.mockImplementation(
        async (ids: readonly string[]) => new Map(ids.map(id => [id, { kind: 'absent' as const }]))
      );
      rebuild.mockResolvedValue({ accountIdHex: 'someone-else', commitment: 'feed' });

      await expect(recover()).rejects.toMatchObject({
        code: 'GUARDIAN_RECOVERY_UNVERIFIED',
        message: 'guardianRecoveryUnverified'
      });
      expect(rebuild).toHaveBeenCalledTimes(2);
      expect(adopt).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    });

    it('seed recovery adopts a never-deployed account that rebuilds from the recovery phrase', async () => {
      const { held, adopt, chainStates, scripted, fresh, rebuild, recover } = await setupRecovery();
      scripted[0] = [1];
      fresh.add(1);
      chainStates.mockImplementation(
        async (ids: readonly string[]) => new Map(ids.map(id => [id, { kind: 'absent' as const }]))
      );

      await expect(recover()).resolves.toEqual([expect.objectContaining({ accountId: 'recovered-a', hdIndex: 0 })]);
      expect(rebuild).toHaveBeenCalledTimes(1);
      expect(adopt).toHaveBeenCalledTimes(1);
      expect(held.labels).toEqual(['recover-guardian-decode', 'recover-guardian-rebuild', 'recover-guardian-adopt']);
    });

    it('seed recovery rebuilds with the seed of the index that matched', async () => {
      const { chainStates, scripted, signerSlots, fresh, rebuild, recover } = await setupRecovery();
      scripted.splice(0, 1, [1], [], [3]);
      signerSlots[3] = 'c003';
      fresh.add(1).add(3);
      chainStates.mockImplementation(
        async (ids: readonly string[]) => new Map(ids.map(id => [id, { kind: 'absent' as const }]))
      );
      const { deriveGuardianAccountSeed } = await import('../guardian/account-recipe');

      await expect(recover()).resolves.toEqual([
        expect.objectContaining({ accountId: 'recovered-a', hdIndex: 0 }),
        expect.objectContaining({ accountId: 'recovered-c', hdIndex: 2 })
      ]);
      expect(rebuild.mock.calls.map(([recipe]) => [recipe.coldCommitment, recipe.initSeed])).toEqual([
        ['0xC001', await deriveGuardianAccountSeed(new Uint8Array(32).fill(1), SERVED_HOT, SERVED_GUARDIAN)],
        ['0xC003', await deriveGuardianAccountSeed(new Uint8Array(32).fill(3), SERVED_HOT, SERVED_GUARDIAN)]
      ]);
    });

    it('seed recovery never rebuilds when the chain cannot be read', async () => {
      jest.doMock('lib/i18n', () => ({ getMessage: (key: string) => key }));
      const { adopt, chainStates, fresh, rebuild, recover } = await setupRecovery();
      fresh.add(1).add(2);
      chainStates.mockImplementation(
        async (ids: readonly string[]) => new Map(ids.map(id => [id, { kind: 'unknown' as const }]))
      );

      await expect(recover()).rejects.toMatchObject({ code: 'GUARDIAN_RECOVERY_NETWORK_UNREACHABLE' });
      expect(rebuild).not.toHaveBeenCalled();
      expect(adopt).not.toHaveBeenCalled();
    });

    it('seed recovery accepts the recovery signer in any case or prefix', async () => {
      const { adopt, recover, signerSlots } = await setupRecovery();
      signerSlots[1] = '0xC001';

      await expect(recover()).resolves.toHaveLength(2);
      expect(adopt).toHaveBeenCalledTimes(2);
    });

    it('prepareGuardianRecoveryBySeed releases an endpoint with no account for the seed, never registering it', async () => {
      const { recover, probes } = await setupRecovery(undefined, { finds: false });
      const { NoGuardianAccountsFoundError } = await import('./guardian-recovery-errors');

      await expect(recover()).rejects.toBeInstanceOf(NoGuardianAccountsFoundError);
      expect(probes.mockProbeVerdicts).toEqual([['https://guardian.example', false]]);
      expect(probes.registerGuardianOrigin).not.toHaveBeenCalled();
    });

    it('prepareGuardianRecoveryBySeed: a client replaced during the lookup adopts nothing (#775)', async () => {
      // The lookup parks outside the lock; the singleton is replaced under it.
      const { insert, adopt, recover } = await setupRecovery(client => client.markPoisoned());

      await expect(recover()).rejects.toThrow('The Miden client was replaced while scanning for Guardian accounts');
      expect(adopt).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    });

    it('adoptPreparedGuardianSeedRecovery: an eviction during the adoption stops the cold-key insert (#775)', async () => {
      const { held, insert, adopt, recover } = await setupRecovery();
      adopt.mockImplementationOnce(async () => {
        held.revoked = true;
      });

      await expect(recover()).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
      expect(insert).not.toHaveBeenCalled();
      expect(held.count).toBe(0);
    });

    // An operator of another network holds that chain's accounts; its state must not reach this client's store, and
    // the recovery's key must not be shown to it. One no network lists (self-hosted, local) stays allowed.
    const OZ_TESTNET = 'https://guardian-testnet.openzeppelin.com';
    const refusedOperators: Array<[string, string, string]> = [
      ['a testnet operator on mainnet', 'mainnet', OZ_TESTNET],
      ['a renamed testnet operator on mainnet', 'mainnet', 'https://guardian.openzeppelin.com'],
      ['a testnet operator on devnet', 'devnet', OZ_TESTNET],
      ['a devnet operator on testnet', 'testnet', 'https://guardian-devnet.openzeppelin.com']
    ];
    const allowedOperators: Array<[string, string, string]> = [
      ['a testnet operator on testnet', 'testnet', OZ_TESTNET],
      ['a self-hosted operator on mainnet', 'mainnet', 'https://guardian.example'],
      ['a local operator on testnet', 'testnet', 'http://localhost:3000']
    ];

    it.each(refusedOperators)('seed recovery refuses %s before any lookup', async (_case, network, endpoint) => {
      jest.doMock('lib/i18n', () => ({ getMessage: (key: string) => key }));
      const { insert, adopt, lookupCalls, recover } = await setupRecovery(undefined, { network, endpoint });

      await expect(recover()).rejects.toThrow('guardianOtherNetwork');
      expect(lookupCalls.count).toBe(0);
      expect(adopt).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    });

    it.each(allowedOperators)('seed recovery adopts from %s', async (_case, network, endpoint) => {
      const { adopt, recover } = await setupRecovery(undefined, { network, endpoint });

      await expect(recover()).resolves.toHaveLength(2);
      expect(adopt).toHaveBeenCalledTimes(2);
    });

    it('prepareGuardianRecoveryBySeed verifies served accounts without calling adopt or keystore.insert until adoptPreparedGuardianSeedRecovery', async () => {
      const { adopt, insert, fakeMidenClient, client, probes } = await setupRecovery();
      const { AuthSecretKey } = await import('@miden-sdk/miden-sdk/lazy');
      const freeSpies: jest.Mock[] = [];
      const origDerive = (AuthSecretKey.ecdsaWithRNG as jest.Mock).getMockImplementation()!;
      (AuthSecretKey.ecdsaWithRNG as jest.Mock).mockImplementation((seed: Uint8Array) => {
        const free = jest.fn();
        freeSpies.push(free);
        return { ...origDerive(seed), free };
      });

      const prepared = await client.prepareGuardianRecoveryBySeed(
        hdIndex => new Uint8Array(32).fill(hdIndex + 1),
        'https://guardian.example'
      );

      expect(prepared.accountIds).toEqual(['recovered-a', 'recovered-b']);
      expect(prepared.guardianEndpoint).toBe('https://guardian.example');
      expect(adopt).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
      expect(probes.mockProbeVerdicts).toEqual([['https://guardian.example', true]]);
      expect(freeSpies[0]).toHaveBeenCalledTimes(0);

      const recovered = await client.adoptPreparedGuardianSeedRecovery(prepared);

      expect(recovered).toEqual([
        { accountId: 'recovered-a', hdIndex: 0, coldPublicKey: 'aabb', coldSecretKeyHex: 'cc' },
        { accountId: 'recovered-b', hdIndex: 0, coldPublicKey: 'aabb', coldSecretKeyHex: 'cc' }
      ]);
      expect(adopt.mock.calls.map(([c, a]) => [c, (a as any).id().toString()])).toEqual([
        [fakeMidenClient, 'recovered-a'],
        [fakeMidenClient, 'recovered-b']
      ]);
      expect(insert).toHaveBeenCalledTimes(2);
      expect(freeSpies[0]).toHaveBeenCalledTimes(1);
    });

    it('prepareGuardianRecoveryBySeed frees prepared AuthSecretKey handles when dispose() aborts adoption and throws NoGuardianAccountsFoundError on empty', async () => {
      const { client, adopt, insert } = await setupRecovery();
      const { AuthSecretKey } = await import('@miden-sdk/miden-sdk/lazy');
      const freeSpies: jest.Mock[] = [];
      const origDerive = (AuthSecretKey.ecdsaWithRNG as jest.Mock).getMockImplementation()!;
      (AuthSecretKey.ecdsaWithRNG as jest.Mock).mockImplementation((seed: Uint8Array) => {
        const free = jest.fn();
        freeSpies.push(free);
        return { ...origDerive(seed), free };
      });

      const prepared = await client.prepareGuardianRecoveryBySeed(
        hdIndex => new Uint8Array(32).fill(hdIndex + 1),
        'https://guardian.example'
      );
      expect(freeSpies[0]).toHaveBeenCalledTimes(0);
      prepared.dispose();

      expect(freeSpies[0]).toHaveBeenCalledTimes(1);
      expect(adopt).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();

      const empty = await setupRecovery(undefined, { finds: false });
      const { NoGuardianAccountsFoundError } = await import('./guardian-recovery-errors');
      await expect(
        empty.client.prepareGuardianRecoveryBySeed(
          hdIndex => new Uint8Array(32).fill(hdIndex + 1),
          'https://guardian.example'
        )
      ).rejects.toBeInstanceOf(NoGuardianAccountsFoundError);
      expect(empty.adopt).not.toHaveBeenCalled();
    });

    const trackRecoveryChildBuffers = () => {
      const buffers: Uint8Array[] = [];
      return {
        derive: (hdIndex: number) => {
          const buffer = new Uint8Array(32).fill(hdIndex + 1);
          buffers.push(buffer);
          return buffer;
        },
        cleared: () => buffers.map(buffer => buffer.every(byte => byte === 0))
      };
    };

    it('prepareGuardianRecoveryBySeed clears derived child buffers after a match and misses', async () => {
      const { client, lookupCalls } = await setupRecovery(undefined, { finds: false, falconFinds: true });
      const { derive, cleared } = trackRecoveryChildBuffers();
      const prepared = await client.prepareGuardianRecoveryBySeed(derive, 'https://guardian.example');

      try {
        expect(prepared.accountIds).toEqual(['recovered-a']);
        expect(prepared.entries).toEqual([expect.objectContaining({ hdIndex: 0, guardianWalletAuthScheme: 'falcon' })]);
        expect(lookupCalls.count).toBeGreaterThan(prepared.entries.length);
        expect(cleared()).toEqual(Array(lookupCalls.count).fill(true));
      } finally {
        prepared.dispose();
      }
    });

    it('prepareGuardianRecoveryBySeed clears derived child buffers when a later Guardian lookup throws', async () => {
      const lookupError = new Error('Guardian lookup failed');
      let attempts = 0;
      const { client, chainRead, lookupCalls } = await setupRecovery(() => {
        attempts++;
        if (attempts === 3) throw lookupError;
      });
      const { derive, cleared } = trackRecoveryChildBuffers();

      await expect(client.prepareGuardianRecoveryBySeed(derive, 'https://guardian.example')).rejects.toBe(lookupError);
      expect(lookupCalls.count).toBe(3);
      expect(chainRead).not.toHaveBeenCalled();
      expect(cleared()).toEqual([true, true, true]);
    });

    it.each([
      ['WasmClientPoisonedError (even when isDisposed is false)', 'poison', 0],
      ['WebAssembly.RuntimeError', 'trap', 0],
      ['ordinary RPC error', 'ordinary', 1]
    ] as const)(
      'prepareGuardianRecoveryBySeed cold-key disposal on %s expects %i free call(s)',
      async (_label, kind, expectedFreeCalls) => {
        const { client, chainStates } = await setupRecovery();
        const { AuthSecretKey } = await import('@miden-sdk/miden-sdk/lazy');
        const { WasmClientPoisonedError } = await import('./wasm-client-poison');
        const freeSpies: jest.Mock[] = [];
        const origDerive = (AuthSecretKey.ecdsaWithRNG as jest.Mock).getMockImplementation()!;
        (AuthSecretKey.ecdsaWithRNG as jest.Mock).mockImplementation((seed: Uint8Array) => {
          const free = jest.fn();
          freeSpies.push(free);
          return { ...origDerive(seed), free };
        });

        const err =
          kind === 'poison'
            ? new WasmClientPoisonedError('watchdog', new Error('operation abandoned'))
            : kind === 'trap'
              ? new WebAssembly.RuntimeError('unreachable')
              : new Error('rpc timeout');
        chainStates.mockRejectedValueOnce(err);

        await expect(
          client.prepareGuardianRecoveryBySeed(
            hdIndex => new Uint8Array(32).fill(hdIndex + 1),
            'https://guardian.example'
          )
        ).rejects.toBe(err);
        expect(client.isDisposed).toBe(false);
        expect(freeSpies[0]).toHaveBeenCalledTimes(expectedFreeCalls);
      }
    );

    it('prepareGuardianRecoveryByHotKey stages active hot-key lookup without adopting until adoptPreparedGuardianHotKeyRecovery', async () => {
      const { client, adopt, insert, probes, signerSlots } = await setupRecovery(undefined, {
        endpoint: 'https://guardian.example'
      });
      signerSlots[0] = '0xaabb';
      signerSlots[1] = '0xaabb';
      const secretKeyFree = jest.fn();
      jest.doMock('../guardian/hot-key-import', () => ({
        deserializeHotSecretKey: jest.fn(() => ({
          publicKey: () => ({
            serialize: () => new Uint8Array([0, 0x11, 0x22]),
            toCommitment: () => ({ toHex: () => '0xaabb', free: jest.fn() }),
            free: jest.fn()
          }),
          free: secretKeyFree
        }))
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const hotClient = MidenClientInterface.fromClient((client as any).client, 'testnet');
      const mockState = {
        bytes: new Uint8Array(),
        accountIdHex: '0x01',
        accountId: 'hot-acc-1',
        nonce: 0n,
        isNew: false,
        commitment: 'feed'
      };
      jest.spyOn(hotClient as any, 'lookupServedStatesByKey').mockResolvedValueOnce([mockState]);

      const prepared = await hotClient.prepareGuardianRecoveryByHotKey('deadbeef', 'https://guardian.example');
      expect(prepared.accountIds).toEqual(['hot-acc-1']);
      expect(prepared.hotPublicKey).toBe('1122');
      expect(adopt).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
      expect(probes.mockProbeVerdicts).toContainEqual(['https://guardian.example', true]);

      prepared.dispose();
      expect(secretKeyFree).toHaveBeenCalledTimes(1);

      jest.spyOn(hotClient as any, 'lookupServedStatesByKey').mockResolvedValueOnce([mockState]);
      const preparedForAdopt = await hotClient.prepareGuardianRecoveryByHotKey('deadbeef', 'https://guardian.example');
      const adoptedSpy = jest.spyOn(hotClient as any, 'adoptServedStates').mockResolvedValueOnce(['hot-acc-1']);

      const adopted = await hotClient.adoptPreparedGuardianHotKeyRecovery(preparedForAdopt);
      expect(adopted).toEqual([{ accountId: 'hot-acc-1', hotPublicKey: '1122' }]);
      expect(adoptedSpy).toHaveBeenCalledWith(preparedForAdopt.states, preparedForAdopt.secretKey);
    });

    it('adopts a pasted Falcon key only for its current verified Guardian account', async () => {
      const { client, adopt, insert, chainStates } = await setupRecovery(undefined, {
        finds: false,
        falconFinds: true
      });
      const hotPublicKey = 'd1'.repeat(897);
      const rawSecret = 'a7'.repeat(1281);
      const secretKey = {
        publicKey: () => ({
          serialize: () => Uint8Array.from([2, ...Buffer.from(hotPublicKey, 'hex')]),
          toCommitment: () => ({ toHex: () => '0xF001', free: jest.fn() }),
          free: jest.fn()
        }),
        free: jest.fn()
      };
      jest.doMock('../guardian/hot-key-import', () => ({
        ...jest.requireActual('../guardian/hot-key-import'),
        deserializeHotSecretKey: jest.fn(() => secretKey)
      }));
      const prepare = () => client.prepareGuardianRecoveryByHotKey(rawSecret, 'https://guardian.example');
      const prepared = await prepare();
      expect(prepared.accountIds).toEqual(['recovered-a']);
      expect(adopt).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
      await expect(client.adoptPreparedGuardianHotKeyRecovery(prepared)).resolves.toEqual([
        { accountId: 'recovered-a', hotPublicKey, guardianWalletAuthScheme: 'falcon' }
      ]);
      expect(adopt).toHaveBeenCalledTimes(1);
      expect(insert).toHaveBeenCalledTimes(1);

      chainStates.mockResolvedValueOnce(new Map([['recovered-a', { kind: 'deployed', commitment: 'different' }]]));
      await expect(prepare()).rejects.toThrow();
      expect(adopt).toHaveBeenCalledTimes(1);
      expect(insert).toHaveBeenCalledTimes(1);
    });

    it('checkNodeReachable checks blockCommitment(0) via createNodeReads and throws when node is unreachable', async () => {
      const blockCommitment = jest.fn<Promise<string | undefined>, [number]>(async () => '0xgenesis');
      jest.doMock('../transaction/reconcile-reads', () => ({
        createNodeReads: jest.fn(async () => ({
          account: jest.fn(),
          blockCommitment
        }))
      }));
      jest.doMock('lib/miden/activity/connectivity-issues', () => ({ addConnectivityIssue: jest.fn() }));
      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(buildFakeMidenClient() as any, 'testnet');

      await expect(client.checkNodeReachable()).resolves.toBeUndefined();
      expect(blockCommitment).toHaveBeenCalledWith(0);

      blockCommitment.mockResolvedValueOnce(undefined);
      await expect(client.checkNodeReachable()).rejects.toThrow(/reach.*Miden network/i);
    });

    describe('prepareWalletSeedRecovery', () => {
      const setupPrepareSeedRecovery = async ({
        network = 'testnet',
        commitmentHex = '0xdeadbeef',
        blockCommitmentValue = '0xgenesis' as string | undefined
      } = {}) => {
        let heldCount = 0;
        const mockTerminate = jest.fn();
        const mockAccountsCreate = jest.fn(async () => ({ id: () => 'sdk-derived-id' }));
        const createMock = jest.fn(async () => ({
          accounts: { create: mockAccountsCreate },
          terminate: mockTerminate
        }));
        const commitmentFree = jest.fn();
        const proofFree = jest.fn();
        const rpcFree = jest.fn();
        let proofCallHeldCount: number | undefined;
        const mockGetAccountProof = jest.fn(async () => {
          proofCallHeldCount = heldCount;
          return {
            accountCommitment: () => ({ toHex: () => commitmentHex, free: commitmentFree }),
            free: proofFree
          };
        });
        const blockCommitment = jest.fn<Promise<string | undefined>, [number]>(async () => blockCommitmentValue);
        const ensureSdkWasmReady = jest.fn(async () => undefined);
        const getMessage = jest.fn((key: string, subs?: { reason?: string }) =>
          subs?.reason ? `${key}:${subs.reason}` : key
        );

        jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
          ...jest.requireActual('../../../../__mocks__/wasmMock.js'),
          MidenClient: { create: jest.fn(), createMock },
          Endpoint: jest.fn((url: string) => ({ url })),
          RpcClient: jest.fn(() => ({ getAccountProof: mockGetAccountProof, free: rpcFree }))
        }));
        jest.doMock('./miden-client', () => ({
          withWasmClientLock: async <T>(fn: (hold: object) => Promise<T>) => {
            heldCount++;
            try {
              return await fn({});
            } finally {
              heldCount--;
            }
          },
          yieldWasmClientLock: async <T>(op: () => Promise<T>) => op(),
          withWasmLockWatchdogPaused: async <T>(op: () => Promise<T>) => op(),
          getCurrentWasmLockHold: () => null
        }));
        jest.doMock('lib/miden-chain/constants', () => ({
          ...jest.requireActual('lib/miden-chain/constants'),
          ensureSdkWasmReady
        }));
        jest.doMock('lib/miden-chain/effective-endpoints', () => ({
          getEffectiveNetworkName: () => network,
          getEffectiveRpcUrl: () => 'https://rpc.example',
          getEffectiveProverUrl: () => undefined,
          getEffectiveNoteTransportUrl: () => undefined,
          getEffectiveFeeFaucetId: () => '0xfee'
        }));
        jest.doMock('./helpers', () => ({
          getBech32AddressFromAccountId: jest.fn(() => 'mtst1derived'),
          accountRefToSdk: jest.fn((id: string) => ({ sdkRef: id }))
        }));
        jest.doMock('../transaction/reconcile-reads', () => ({
          createNodeReads: jest.fn(async () => ({
            account: jest.fn(),
            blockCommitment
          }))
        }));
        jest.doMock('lib/miden/activity/connectivity-issues', () => ({ addConnectivityIssue: jest.fn() }));
        jest.doMock('lib/i18n', () => ({ getMessage }));

        const { MidenClientInterface } = await import('./miden-client-interface');
        const { WalletType } = await import('screens/onboarding/types');
        const { PublicError } = await import('lib/miden/back/defaults');
        const { WasmClientPoisonedError } = await import('./wasm-client-poison');
        const client = MidenClientInterface.fromClient(buildFakeMidenClient() as any, network);

        return {
          client,
          WalletType,
          PublicError,
          WasmClientPoisonedError,
          createMock,
          mockAccountsCreate,
          mockTerminate,
          mockGetAccountProof,
          commitmentFree,
          proofFree,
          rpcFree,
          blockCommitment,
          ensureSdkWasmReady,
          getMessage,
          getProofCallHeldCount: () => proofCallHeldCount
        };
      };

      it('OffChain derives deterministic private accountId in mock client, terminates it, verifies node reachability, and returns foundOnChain: false', async () => {
        const {
          client,
          WalletType,
          PublicError,
          createMock,
          mockAccountsCreate,
          mockTerminate,
          mockGetAccountProof,
          blockCommitment
        } = await setupPrepareSeedRecovery();
        const seed = new Uint8Array(32).fill(7);

        const prepared = await client.prepareWalletSeedRecovery(WalletType.OffChain, seed, 'ecdsa');

        expect(prepared).toEqual({
          walletType: WalletType.OffChain,
          accountId: 'mtst1derived',
          foundOnChain: false
        });
        expect(createMock).toHaveBeenCalledTimes(1);
        expect(mockAccountsCreate).toHaveBeenCalledWith({ storage: 'private', seed, auth: 'ecdsa' });
        expect(mockTerminate).toHaveBeenCalledTimes(1);
        expect(blockCommitment).toHaveBeenCalledWith(0);
        expect(mockGetAccountProof).not.toHaveBeenCalled();

        blockCommitment.mockResolvedValueOnce(undefined);
        await expect(client.prepareWalletSeedRecovery(WalletType.OffChain, seed, 'ecdsa')).rejects.toThrow(PublicError);

        blockCommitment.mockResolvedValueOnce(undefined);
        await expect(client.prepareWalletSeedRecovery(WalletType.OffChain, seed, 'ecdsa')).rejects.toThrow(
          /Could not reach the Miden network to look up your account.*Details: Could not reach the Miden network/
        );
      });

      it('OffChain preserves PublicError, WASM traps, and WasmClientPoisonedError from checkNodeReachable', async () => {
        const { client, WalletType, PublicError, WasmClientPoisonedError } = await setupPrepareSeedRecovery();
        const seed = new Uint8Array(32).fill(7);

        const pubErr = new PublicError('custom public err');
        jest.spyOn(client, 'checkNodeReachable').mockRejectedValueOnce(pubErr);
        await expect(client.prepareWalletSeedRecovery(WalletType.OffChain, seed, 'ecdsa')).rejects.toBe(pubErr);

        const poisonErr = new WasmClientPoisonedError('watchdog', new Error('abandoned'));
        jest.spyOn(client, 'checkNodeReachable').mockRejectedValueOnce(poisonErr);
        await expect(client.prepareWalletSeedRecovery(WalletType.OffChain, seed, 'ecdsa')).rejects.toBe(poisonErr);

        const trapErr = new WebAssembly.RuntimeError('unreachable');
        jest.spyOn(client, 'checkNodeReachable').mockRejectedValueOnce(trapErr);
        await expect(client.prepareWalletSeedRecovery(WalletType.OffChain, seed, 'ecdsa')).rejects.toBe(trapErr);
      });

      it('OnChain probes read-only outside WASM lock, frees proof/rpc, and returns foundOnChain: true for non-zero commitment', async () => {
        const {
          client,
          WalletType,
          mockAccountsCreate,
          mockTerminate,
          mockGetAccountProof,
          commitmentFree,
          proofFree,
          rpcFree,
          ensureSdkWasmReady,
          getProofCallHeldCount
        } = await setupPrepareSeedRecovery({ commitmentHex: '0x1234abcd' });
        const seed = new Uint8Array(32).fill(9);

        const prepared = await client.prepareWalletSeedRecovery(WalletType.OnChain, seed, 'ecdsa');

        expect(prepared).toEqual({
          walletType: WalletType.OnChain,
          accountId: 'mtst1derived',
          foundOnChain: true
        });
        expect(mockAccountsCreate).toHaveBeenCalledWith({ storage: 'public', seed, auth: 'ecdsa' });
        expect(mockTerminate).toHaveBeenCalledTimes(1);
        expect(ensureSdkWasmReady).toHaveBeenCalledTimes(1);
        expect(mockGetAccountProof).toHaveBeenCalledWith({ sdkRef: 'mtst1derived' }, null, null);
        expect(getProofCallHeldCount()).toBe(0);
        expect(commitmentFree).toHaveBeenCalledTimes(1);
        expect(proofFree).toHaveBeenCalledTimes(1);
        expect(rpcFree).toHaveBeenCalledTimes(1);
      });

      it('OnChain returns foundOnChain: false on zero commitment or node not-found responses', async () => {
        const { client, WalletType, mockGetAccountProof, commitmentFree, proofFree, rpcFree } =
          await setupPrepareSeedRecovery({ commitmentHex: `0x${'0'.repeat(64)}` });
        const seed = new Uint8Array(32).fill(9);

        await expect(client.prepareWalletSeedRecovery(WalletType.OnChain, seed, 'ecdsa')).resolves.toEqual({
          walletType: WalletType.OnChain,
          accountId: 'mtst1derived',
          foundOnChain: false
        });
        expect(commitmentFree).toHaveBeenCalledTimes(1);
        expect(proofFree).toHaveBeenCalledTimes(1);
        expect(rpcFree).toHaveBeenCalledTimes(1);

        mockGetAccountProof.mockRejectedValueOnce(
          Object.assign(new Error('missing'), { code: 'ACCOUNT_NOT_FOUND_ON_CHAIN' })
        );
        await expect(client.prepareWalletSeedRecovery(WalletType.OnChain, seed, 'ecdsa')).resolves.toEqual({
          walletType: WalletType.OnChain,
          accountId: 'mtst1derived',
          foundOnChain: false
        });

        mockGetAccountProof.mockRejectedValueOnce(
          new Error('RPC error: grpc request failed for get_account_proof: account 0x0e3b not found at block 42')
        );
        await expect(client.prepareWalletSeedRecovery(WalletType.OnChain, seed, 'ecdsa')).resolves.toEqual({
          walletType: WalletType.OnChain,
          accountId: 'mtst1derived',
          foundOnChain: false
        });
      });

      it('OnChain classifies network errors as connectivity PublicError and unclassified errors as restoreAccountLookupFailed', async () => {
        const { client, WalletType, PublicError, mockGetAccountProof, rpcFree, getMessage } =
          await setupPrepareSeedRecovery();
        const seed = new Uint8Array(32).fill(9);

        mockGetAccountProof.mockRejectedValueOnce(new Error('Failed to fetch'));
        await expect(client.prepareWalletSeedRecovery(WalletType.OnChain, seed, 'ecdsa')).rejects.toThrow(
          /Could not reach the Miden network to look up your account.*Details: Failed to fetch/
        );
        expect(rpcFree).toHaveBeenCalledTimes(1);

        mockGetAccountProof.mockRejectedValueOnce(new Error('unexpected deserialization mismatch'));
        const err = await client.prepareWalletSeedRecovery(WalletType.OnChain, seed, 'ecdsa').catch((e: unknown) => e);
        expect(err).toBeInstanceOf(PublicError);
        expect((err as Error).message).toBe('restoreAccountLookupFailed:unexpected deserialization mismatch');
        expect(getMessage).toHaveBeenCalledWith('restoreAccountLookupFailed', {
          reason: 'unexpected deserialization mismatch'
        });
        expect(rpcFree).toHaveBeenCalledTimes(2);
      });

      it('rethrows WASM traps and kills without freeing trapped mockClient, proof, or rpc handles', async () => {
        const {
          client,
          WalletType,
          WasmClientPoisonedError,
          mockAccountsCreate,
          mockTerminate,
          mockGetAccountProof,
          proofFree,
          rpcFree
        } = await setupPrepareSeedRecovery();
        const seed = new Uint8Array(32).fill(9);

        const createTrap = new WebAssembly.RuntimeError('unreachable');
        mockAccountsCreate.mockRejectedValueOnce(createTrap);
        await expect(client.prepareWalletSeedRecovery(WalletType.OnChain, seed, 'ecdsa')).rejects.toBe(createTrap);
        expect(mockTerminate).not.toHaveBeenCalled();

        const poison = new WasmClientPoisonedError('watchdog', new Error('abandoned'));
        mockAccountsCreate.mockRejectedValueOnce(new Error('wrapper', { cause: poison }));
        await expect(client.prepareWalletSeedRecovery(WalletType.OnChain, seed, 'ecdsa')).rejects.toBe(poison);
        expect(mockTerminate).not.toHaveBeenCalled();

        const proofTrap = new WebAssembly.RuntimeError('memory access out of bounds');
        mockGetAccountProof.mockRejectedValueOnce(proofTrap);
        await expect(client.prepareWalletSeedRecovery(WalletType.OnChain, seed, 'ecdsa')).rejects.toBe(proofTrap);
        expect(proofFree).not.toHaveBeenCalled();
        expect(rpcFree).not.toHaveBeenCalled();
      });
    });

    it('refuses a pasted hot key against an operator of another network before any lookup', async () => {
      jest.doMock('lib/i18n', () => ({ getMessage: (key: string) => key }));
      const { adopt, lookupCalls, client } = await setupRecovery(undefined, { network: 'mainnet' });
      jest.doMock('../guardian/hot-key-import', () => ({
        deserializeHotSecretKey: () => ({
          publicKey: () => ({
            serialize: () => new Uint8Array([0, 0x11]),
            toCommitment: () => ({ toHex: () => '0xaabb', free: jest.fn() }),
            free: jest.fn()
          })
        })
      }));

      await expect(client.prepareGuardianRecoveryByHotKey('deadbeef', OZ_TESTNET)).rejects.toThrow(
        'guardianOtherNetwork'
      );
      expect(lookupCalls.count).toBe(0);
      expect(adopt).not.toHaveBeenCalled();
    });

    it('a guardian lookup that never answers makes the recovery reject after one attempt instead of parking the accounts queue (#878)', async () => {
      const fakeMidenClient = { ...buildFakeMidenClient(), keystore: { insert: jest.fn(async () => undefined) } };
      const recoverByKey = jest.fn(() => new Promise<never>(() => {}));
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...jest.requireActual('../../../../__mocks__/wasmMock.js'),
        AuthSecretKey: {
          ecdsaWithRNG: jest.fn(() => ({
            publicKey: () => ({
              serialize: () => new Uint8Array([0, 0xaa, 0xbb]),
              toCommitment: () => ({ toHex: () => '0xAABB', free: jest.fn() }),
              free: jest.fn()
            }),
            serialize: () => new Uint8Array([0xcc])
          }))
        }
      }));
      jest.doMock('./miden-client', () => ({
        withWasmClientLock: async <T>(fn: (hold: object) => Promise<T>) => fn({}),
        yieldWasmClientLock: async <T>(op: () => Promise<T>) => op(),
        withWasmLockWatchdogPaused: async <T>(op: () => Promise<T>) => op(),
        getCurrentWasmLockHold: () => null
      }));
      jest.doMock('@openzeppelin/miden-multisig-client', () => ({
        MultisigClient: class {
          recoverByKey = recoverByKey;
        },
        EcdsaSigner: class {}
      }));
      jest.doMock('../guardian/native-http');
      jest.doMock('lib/miden-chain/effective-endpoints', () => ({
        getEffectiveNetworkName: () => 'testnet',
        getEffectiveRpcUrl: () => 'https://rpc.example',
        getEffectiveProverUrl: () => undefined,
        getEffectiveNoteTransportUrl: () => undefined,
        getEffectiveFeeFaucetId: () => '0xfee'
      }));
      jest.doMock('lib/miden/activity/connectivity-issues', () => ({ addConnectivityIssue: jest.fn() }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      jest.useFakeTimers();
      try {
        const pending = client.prepareGuardianRecoveryBySeed(() => new Uint8Array(32), 'https://guardian.example');
        pending.catch(() => {});
        // Past the bound: one attempt, no retry (an abandoned attempt is never aborted).
        await jest.advanceTimersByTimeAsync(30_000 + 1_000);
        await expect(pending).rejects.toThrow();
        expect(recoverByKey).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('getInputNote delegates to client.notes.get and returns its result', async () => {
      const fakeMidenClient = buildFakeMidenClient({
        notes: { get: jest.fn(async () => 'fetched-note') }
      });

      jest.doMock('lib/miden/activity/connectivity-issues', () => ({ addConnectivityIssue: jest.fn() }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      await expect(client.getInputNote('note-xyz')).resolves.toBe('fetched-note' as never);
      expect(fakeMidenClient.notes.get).toHaveBeenCalledWith('note-xyz');
    });
  });

  describe('prepareGuardianRecoveryByHotKey and adoptPreparedGuardianHotKeyRecovery', () => {
    // The pasted key's commitment as its toHex() returns it (0x-prefixed); the method
    // normalizes it before the membership check.
    const PASTED_COMMITMENT = '0xaabb';

    // The membership check compares like the real one: any slot, any case or prefix.
    const membershipOf = (onChain: string[]) =>
      jest.fn((_account: unknown, commitment: string) =>
        onChain.some(entry => jest.requireActual('lib/secure-hot-key/commitment').sameCommitment(entry, commitment))
      );

    // The lookup itself (lookupServedStatesByKey) is spied on the instance rather than
    // driven end to end (that path is already covered by the seed recovery
    // tests above); what's under test here is this method's own not-found throw and its
    // verify callback's refusal, so only the key handling around them runs for real.
    const setup = (hasSignerCommitment: jest.Mock = jest.fn()) => {
      const publicKey = {
        serialize: () => new Uint8Array([0, 0x11, 0x22]),
        toCommitment: () => ({ toHex: () => PASTED_COMMITMENT, free: jest.fn() }),
        free: jest.fn()
      };
      jest.doMock('../guardian/hot-key-import', () => ({
        deserializeHotSecretKey: jest.fn(() => ({ publicKey: () => publicKey }))
      }));
      jest.doMock('lib/i18n', () => ({ getMessage: jest.fn((key: string) => key) }));
      jest.doMock('../guardian/native-http');
      jest.doMock('../guardian/account', () => ({
        hasSignerCommitment,
        insertGuardianAccountMonotonically: jest.fn(),
        createGuardianAccount: jest.fn()
      }));
      jest.doMock('lib/miden/activity/connectivity-issues', () => ({ addConnectivityIssue: jest.fn() }));
    };

    // lookupServedStatesByKey's 3rd argument is the verify callback under test; invoking it
    // with a stub account exercises its accept path and two refusals without a real lookup.
    const spyLookupServedStatesByKeyInvokingVerify = (client: unknown, stubAccount: unknown) =>
      jest.spyOn(client as any, 'lookupServedStatesByKey').mockImplementation(async (...args: unknown[]) => {
        const verify = args[2] as ((acc: unknown) => Promise<void>) | undefined;
        await verify?.(stubAccount);
        return [
          {
            bytes: new Uint8Array(),
            accountIdHex: '0x01',
            accountId: 'unreachable',
            nonce: 0n,
            isNew: false,
            commitment: 'feed'
          }
        ];
      });

    it('rejects with GUARDIAN_ACCOUNT_NOT_FOUND and the localized no-account message when nothing was found', async () => {
      setup();
      const { MidenClientInterface } = await import('./miden-client-interface');
      const { GUARDIAN_ACCOUNT_NOT_FOUND, NoGuardianAccountsFoundError } = await import('./guardian-recovery-errors');
      const client = MidenClientInterface.fromClient(buildFakeMidenClient() as any, 'testnet');
      jest.spyOn(client as any, 'lookupServedStatesByKey').mockResolvedValue([]);

      const rejection = client.prepareGuardianRecoveryByHotKey('deadbeef', 'https://guardian.example');

      await expect(rejection).rejects.toBeInstanceOf(NoGuardianAccountsFoundError);
      await expect(rejection).rejects.toMatchObject({
        code: GUARDIAN_ACCOUNT_NOT_FOUND,
        message: 'importHotKeyNoAccount'
      });
      expect(requireProbes().mockProbeVerdicts).toEqual([['https://guardian.example', false]]);
    });

    it('releases the endpoint when the lookup fails, never registering it', async () => {
      setup();
      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(buildFakeMidenClient() as any, 'testnet');
      jest.spyOn(client as any, 'lookupServedStatesByKey').mockRejectedValue(new Error('HTTP 404'));

      await expect(client.prepareGuardianRecoveryByHotKey('deadbeef', 'https://guardian.example')).rejects.toThrow(
        'HTTP 404'
      );
      expect(requireProbes().mockProbeVerdicts).toEqual([['https://guardian.example', false]]);
      expect(requireProbes().registerGuardianOrigin).not.toHaveBeenCalled();
    });

    it('resolves with the adopted account when the pasted key is the current hot key, in any case or prefix', async () => {
      const stubAccount = {};
      const hasSignerCommitment = membershipOf(['AABB', 'ffff']);
      setup(hasSignerCommitment);
      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(buildFakeMidenClient() as any, 'testnet');
      spyLookupServedStatesByKeyInvokingVerify(client, stubAccount);
      jest.spyOn(client as any, 'adoptServedStates').mockResolvedValueOnce(['unreachable']);

      const prepared = await client.prepareGuardianRecoveryByHotKey('deadbeef', 'https://guardian.example');
      await expect(client.adoptPreparedGuardianHotKeyRecovery(prepared)).resolves.toEqual([
        { accountId: 'unreachable', hotPublicKey: '1122' }
      ]);
      expect(hasSignerCommitment).toHaveBeenCalledWith(stubAccount, 'aabb');
      expect(requireProbes().mockProbeVerdicts).toEqual([['https://guardian.example', true]]);
    });

    it('adopts the account when the pasted hot key sits at a later slot of the signer set', async () => {
      const stubAccount = {};
      setup(membershipOf(['ffff', 'eeee', '0xAABB']));
      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(buildFakeMidenClient() as any, 'testnet');
      spyLookupServedStatesByKeyInvokingVerify(client, stubAccount);
      jest.spyOn(client as any, 'adoptServedStates').mockResolvedValueOnce(['unreachable']);

      const prepared = await client.prepareGuardianRecoveryByHotKey('deadbeef', 'https://guardian.example');
      await expect(client.adoptPreparedGuardianHotKeyRecovery(prepared)).resolves.toEqual([
        { accountId: 'unreachable', hotPublicKey: '1122' }
      ]);
    });

    it.each([
      ['public key', 'serialize'],
      ['commitment', 'toHex']
    ])(
      'leaves a trapped %s read of the pasted key as the trap, freeing no handle and looking nothing up',
      async (_read, at) => {
        setup();
        const trap = new WebAssembly.RuntimeError('unreachable');
        const trapAt = (read: string, value: () => unknown) => () => {
          if (read === at) throw trap;
          return value();
        };
        const frees = { secretKey: jest.fn(), publicKey: jest.fn(), commitment: jest.fn() };
        jest.doMock('../guardian/hot-key-import', () => ({
          deserializeHotSecretKey: jest.fn(() => ({
            publicKey: () => ({
              serialize: trapAt('serialize', () => new Uint8Array([0, 0x11, 0x22])),
              toCommitment: () => ({ toHex: trapAt('toHex', () => PASTED_COMMITMENT), free: frees.commitment }),
              free: frees.publicKey
            }),
            free: frees.secretKey
          }))
        }));
        const { MidenClientInterface } = await import('./miden-client-interface');
        const client = MidenClientInterface.fromClient(buildFakeMidenClient() as any, 'testnet');
        const lookup = jest.spyOn(client as any, 'lookupServedStatesByKey');

        await expect(client.prepareGuardianRecoveryByHotKey('deadbeef', 'https://guardian.example')).rejects.toBe(trap);
        expect(frees.commitment).not.toHaveBeenCalled();
        expect(frees.publicKey).not.toHaveBeenCalled();
        expect(frees.secretKey).not.toHaveBeenCalled();
        expect(lookup).not.toHaveBeenCalled();
      }
    );

    it('frees the pasted key reads after an ordinary failure of its commitment', async () => {
      setup();
      const frees = { publicKey: jest.fn(), commitment: jest.fn() };
      jest.doMock('../guardian/hot-key-import', () => ({
        deserializeHotSecretKey: jest.fn(() => ({
          publicKey: () => ({
            serialize: () => new Uint8Array([0, 0x11, 0x22]),
            toCommitment: () => ({
              toHex: () => {
                throw new Error('not a commitment');
              },
              free: frees.commitment
            }),
            free: frees.publicKey
          })
        }))
      }));
      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(buildFakeMidenClient() as any, 'testnet');

      await expect(client.prepareGuardianRecoveryByHotKey('deadbeef', 'https://guardian.example')).rejects.toThrow(
        'not a commitment'
      );
      expect(frees.commitment).toHaveBeenCalledTimes(1);
      expect(frees.publicKey).toHaveBeenCalledTimes(1);
    });

    it('rejects with no code when no slot of the signer set holds the pasted key', async () => {
      const stubAccount = {};
      setup(membershipOf(['ffff', 'eeee']));
      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(buildFakeMidenClient() as any, 'testnet');
      spyLookupServedStatesByKeyInvokingVerify(client, stubAccount);

      const rejection = client.prepareGuardianRecoveryByHotKey('deadbeef', 'https://guardian.example');

      await expect(rejection).rejects.toMatchObject({ message: 'importHotKeyNotActive' });
      await expect(rejection).rejects.not.toHaveProperty('code');
    });
  });

  describe('importAccountBySeed', () => {
    it('delegates to importPublicMidenWalletFromSeed', async () => {
      const fakeMidenClient = buildFakeMidenClient({
        accounts: {
          import: jest.fn(async () => ({ id: () => 'public-acc-id' }))
        }
      });

      jest.doMock('./helpers', () => ({
        getBech32AddressFromAccountId: (id: any) => String(id),
        walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
        accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
        canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
        buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
      }));
      jest.doMock('screens/onboarding/types', () => ({
        WalletType: { OnChain: 'on-chain', OffChain: 'off-chain', Guardian: 'guardian' }
      }));
      jest.doMock('lib/miden/activity/connectivity-issues', () => ({
        addConnectivityIssue: jest.fn()
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      const result = await client.importAccountBySeed(new Uint8Array([1, 2, 3]));

      expect(result).toBe('public-acc-id');
      expect(fakeMidenClient.accounts.import).toHaveBeenCalledWith({ seed: expect.any(Uint8Array) });
    });

    // importGuardianAccountBySeed was removed in Phase 8 — replaced by the
    // atomic recoverGuardianAccountsBySeed orchestrator that does lookup +
    // adopt + cold-signed `replace_signer` rotation in one step. The
    // orchestrator's end-to-end behavior depends on the guardian SDK,
    // secureHotKey facade, and on-chain proving — covered by the manual
    // devnet smoke in the Phase 8 plan rather than a fully-mocked unit
    // test. Phase 9 will add comprehensive coverage with a faked
    // MultisigClient.
  });

  it('recordProveTiming swallows globalThis.__PROVE_TIMINGS__ push errors silently', async () => {
    // Cover the catch branch in recordProveTiming — verifies the helper
    // doesn't throw when __PROVE_TIMINGS__ is frozen / non-writable.
    const prevFlag = process.env.MIDEN_E2E_TEST;
    process.env.MIDEN_E2E_TEST = 'true';
    Object.defineProperty(globalThis, '__PROVE_TIMINGS__', {
      value: Object.freeze([]),
      writable: false,
      configurable: true
    });

    try {
      mockStagedSdk();

      const fakeMidenClient = buildFakeMidenClient();
      await jest.isolateModulesAsync(async () => {
        const { MidenClientInterface } = await import('./miden-client-interface');
        const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');
        // Should not throw despite the frozen array — the catch swallows it.
        const result = await client.consumeNoteId({
          accountId: 'acc-id',
          noteId: 'note-1',
          type: 'consume'
        } as any);
        expect(result).toBe(fakeTransactionResult);
      });
    } finally {
      if (prevFlag === undefined) {
        delete process.env.MIDEN_E2E_TEST;
      } else {
        process.env.MIDEN_E2E_TEST = prevFlag;
      }
      Object.defineProperty(globalThis, '__PROVE_TIMINGS__', {
        value: undefined,
        writable: true,
        configurable: true
      });
      delete (globalThis as { __PROVE_TIMINGS__?: string[] }).__PROVE_TIMINGS__;
    }
  });

  it('consumeNoteId records prove-timing markers under MIDEN_E2E_TEST=true', async () => {
    // The PROVE_TIMING_ENABLED constant is captured at module-load time,
    // so isolateModules + a fresh require is needed to flip the gate on.
    const prevFlag = process.env.MIDEN_E2E_TEST;
    process.env.MIDEN_E2E_TEST = 'true';
    delete (globalThis as { __PROVE_TIMINGS__?: string[] }).__PROVE_TIMINGS__;

    try {
      mockStagedSdk();

      const fakeMidenClient = buildFakeMidenClient();
      let consumeResult!: unknown;
      await jest.isolateModulesAsync(async () => {
        const { MidenClientInterface } = await import('./miden-client-interface');
        const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');
        consumeResult = await client.consumeNoteId({
          accountId: 'acc-id',
          noteId: 'note-1',
          type: 'consume'
        } as any);
      });

      expect(consumeResult).toBe(fakeTransactionResult);
      const markers = (globalThis as { __PROVE_TIMINGS__?: string[] }).__PROVE_TIMINGS__ ?? [];
      expect(markers.length).toBeGreaterThan(0);
      expect(markers.some(l => /consumeNoteId entered/.test(l))).toBe(true);
      expect(markers.some(l => /consumeNoteId staged consume returned/.test(l))).toBe(true);
    } finally {
      if (prevFlag === undefined) {
        delete process.env.MIDEN_E2E_TEST;
      } else {
        process.env.MIDEN_E2E_TEST = prevFlag;
      }
      delete (globalThis as { __PROVE_TIMINGS__?: string[] }).__PROVE_TIMINGS__;
    }
  });

  it('localProverFactory uses newCallbackProver(buildNativeProverCallback()) when isMobile()', async () => {
    // Mobile path branch — withProverFallback should construct a
    // CallbackProver routed through the native-prover plugin, not a
    // LocalProver. Mocks isMobile + native-prover plugin + TransactionProver
    // so the branch is reachable from jsdom without a real Capacitor host.
    const newCallbackProver = jest.fn(
      (_callback: (input: Uint8Array) => Promise<Uint8Array>) => 'callback-prover-instance'
    );
    const newLocalProver = jest.fn(() => 'should-not-be-called');
    const nativeProverPlugin = { prove: jest.fn() };

    const staged = stagedExecuteRequest();
    const fakeMidenClient = buildFakeMidenClient({ transactions: { executeRequest: staged.executeRequest } });

    // Scope doMocks inside isolateModulesAsync so they don't leak to other
    // tests in this file (Jest's doMock state is per-module-registry).
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('lib/platform', () => ({
          isMobile: () => true,
          isExtension: () => false,
          isDesktop: () => false
        }));
        mockStagedSdk({ TransactionProver: { newCallbackProver, newLocalProver } });
        jest.doMock('@miden/native-prover', () => ({ MidenNativeProver: nativeProverPlugin }));

        const { MidenClientInterface } = await import('./miden-client-interface');
        const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');
        const result = await client.consumeNoteId({
          accountId: 'acc-id',
          noteId: 'note-1',
          type: 'consume',
          delegateTransaction: false
        } as any);
        expect(result).toBe(fakeTransactionResult);
      });

      // The mobile branch picks newCallbackProver, not newLocalProver.
      expect(newCallbackProver).toHaveBeenCalledTimes(1);
      expect(newLocalProver).not.toHaveBeenCalled();
      // ...and forwards a function (the callback closure) into it.
      const firstCall = newCallbackProver.mock.calls[0];
      expect(firstCall).toBeDefined();
      expect(typeof firstCall![0]).toBe('function');

      // The staged prove then receives that closure-wrapping prover instance (#1233).
      expect(staged.prove.mock.calls.at(-1)?.[0]?.prover).toBe('callback-prover-instance');
    } finally {
      // jest.doMock persists past jest.resetModules, so undo the mobile and native-prover mocks even
      // when this test fails; otherwise every later test in the file runs with isMobile() true.
      jest.dontMock('lib/platform');
      jest.dontMock('@miden/native-prover');
    }
  });

  it('consumeNoteId surfaces SDK exception with name+message in prove-timing log', async () => {
    const prevFlag = process.env.MIDEN_E2E_TEST;
    process.env.MIDEN_E2E_TEST = 'true';
    delete (globalThis as { __PROVE_TIMINGS__?: string[] }).__PROVE_TIMINGS__;

    try {
      mockStagedSdk();

      const consumeErr = new Error('kernel exec failed');
      consumeErr.name = 'TestKernelError';
      const fakeMidenClient = buildFakeMidenClient({
        transactions: { executeRequest: jest.fn().mockRejectedValue(consumeErr) }
      });

      await jest.isolateModulesAsync(async () => {
        const { MidenClientInterface } = await import('./miden-client-interface');
        const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');
        await expect(
          client.consumeNoteId({ accountId: 'acc-id', noteId: 'note-1', type: 'consume' } as any)
        ).rejects.toBe(consumeErr);
      });

      const markers = (globalThis as { __PROVE_TIMINGS__?: string[] }).__PROVE_TIMINGS__ ?? [];
      expect(markers.some(l => /consumeNoteId staged consume THREW.*TestKernelError.*kernel exec failed/.test(l))).toBe(
        true
      );
    } finally {
      if (prevFlag === undefined) {
        delete process.env.MIDEN_E2E_TEST;
      } else {
        process.env.MIDEN_E2E_TEST = prevFlag;
      }
      delete (globalThis as { __PROVE_TIMINGS__?: string[] }).__PROVE_TIMINGS__;
    }
  });

  describe('withProverFallback connectivity-state categorization', () => {
    // Build a client that fails the first (delegate) call with a provided error and
    // succeeds the second (local-prover) call. Returns the connectivity-state spies
    // so the caller can assert whether prover was marked / cleared.
    async function runDelegateFailureCase(err: Error) {
      const markConnectivityIssue = jest.fn();
      const clearConnectivityIssue = jest.fn();
      let call = 0;
      const staged = stagedExecuteRequest(() => {
        call++;
        if (call === 1) throw err;
      });
      const fakeMidenClient = buildFakeMidenClient({ transactions: { executeRequest: staged.executeRequest } });

      mockStagedSdk();
      jest.doMock('lib/miden/activity/connectivity-state', () => ({
        markConnectivityIssue,
        clearConnectivityIssue
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      const result = await client.consumeNoteId({
        accountId: 'acc-id',
        noteId: 'note-1',
        type: 'consume',
        delegateTransaction: true
      } as any);

      expect(result).toBe(fakeTransactionResult);
      expect(staged.prove).toHaveBeenCalledTimes(2); // delegate attempt + local retry
      return { markConnectivityIssue, clearConnectivityIssue };
    }

    it('does NOT mark prover for "note has already been consumed"', async () => {
      const { markConnectivityIssue } = await runDelegateFailureCase(
        new Error('failed to execute transaction: invalid transaction request: note 0xdead has already been consumed')
      );
      expect(markConnectivityIssue).not.toHaveBeenCalled();
    });

    it('rethrows immediately without local-prover retry when delegateTransaction=false', async () => {
      // shouldDelegate=false → the local-prover-fallback branch is skipped and
      // the error bubbles straight through the `throw err` line.
      const markConnectivityIssue = jest.fn();
      const clearConnectivityIssue = jest.fn();
      const staged = stagedExecuteRequest(() => {
        throw new Error('prover unreachable');
      });
      const fakeMidenClient = buildFakeMidenClient({ transactions: { executeRequest: staged.executeRequest } });

      mockStagedSdk();
      jest.doMock('lib/miden/activity/connectivity-state', () => ({
        markConnectivityIssue,
        clearConnectivityIssue
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      await expect(
        client.consumeNoteId({
          accountId: 'acc-id',
          noteId: 'note-1',
          type: 'consume',
          delegateTransaction: false
        } as any)
      ).rejects.toThrow('prover unreachable');

      // Called once (no local-prover retry) and banner untouched.
      expect(staged.prove).toHaveBeenCalledTimes(1);
      expect(markConnectivityIssue).not.toHaveBeenCalled();
    });

    it('does NOT mark prover for "invalid transaction request"', async () => {
      const { markConnectivityIssue } = await runDelegateFailureCase(
        new Error('invalid transaction request: something else went wrong')
      );
      expect(markConnectivityIssue).not.toHaveBeenCalled();
    });

    it('DOES mark prover on "Failed to fetch"', async () => {
      const { markConnectivityIssue } = await runDelegateFailureCase(new Error('Failed to fetch'));
      expect(markConnectivityIssue).toHaveBeenCalledWith('prover');
    });

    it('DOES mark prover on 502 Bad Gateway', async () => {
      const { markConnectivityIssue } = await runDelegateFailureCase(
        new Error('prover responded with status code 502: Bad Gateway')
      );
      expect(markConnectivityIssue).toHaveBeenCalledWith('prover');
    });

    it('DOES mark prover on abort / timeout', async () => {
      const { markConnectivityIssue } = await runDelegateFailureCase(new Error('The operation was aborted'));
      expect(markConnectivityIssue).toHaveBeenCalledWith('prover');
    });

    it.each([
      ['NetworkError when attempting to fetch resource'],
      ['grpc network error occurred'],
      ['Load failed'],
      ['request was abort'],
      ['request timed out after 30s'],
      ['timeout waiting for response'],
      ['connection refused'],
      ['transport error: closed stream'],
      ['rpc error: deadline exceeded']
    ])('DOES mark prover for %p', async message => {
      const { markConnectivityIssue } = await runDelegateFailureCase(new Error(message));
      expect(markConnectivityIssue).toHaveBeenCalledWith('prover');
    });

    it.each([['note has already been consumed'], ['some unrecognized wasm error']])(
      'does NOT mark prover for %p',
      async message => {
        const { markConnectivityIssue } = await runDelegateFailureCase(new Error(message));
        expect(markConnectivityIssue).not.toHaveBeenCalled();
      }
    );

    it('clears prover on a successful prover call', async () => {
      const markConnectivityIssue = jest.fn();
      const clearConnectivityIssue = jest.fn();
      const staged = stagedExecuteRequest();
      const fakeMidenClient = buildFakeMidenClient({ transactions: { executeRequest: staged.executeRequest } });

      mockStagedSdk();
      jest.doMock('lib/miden/activity/connectivity-state', () => ({
        markConnectivityIssue,
        clearConnectivityIssue
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      await client.consumeNoteId({
        accountId: 'acc-id',
        noteId: 'note-1',
        type: 'consume',
        delegateTransaction: true
      } as any);

      expect(markConnectivityIssue).not.toHaveBeenCalled();
      expect(clearConnectivityIssue).toHaveBeenCalledWith('prover');
    });
  });

  describe('staged consume and swap (#1233)', () => {
    const consumeTx = { accountId: 'acc-id', noteId: 'note-1', type: 'consume', delegateTransaction: true };
    const swapTx = {
      accountId: 'acc-id',
      faucetId: 'offered-faucet',
      amount: BigInt(10),
      type: 'swap',
      delegateTransaction: true,
      extraInputs: { requestedFaucetId: 'wanted-faucet', requestedAmount: BigInt(20) }
    };
    const writes: Array<[string, (client: MidenClientInterfaceType) => Promise<unknown>]> = [
      ['consume', client => client.consumeNoteId(consumeTx as any)],
      ['swap', client => client.swapTransaction(swapTx as any)]
    ];

    const stagedClient = async (executeRequest: jest.Mock) => {
      mockStagedSdk();
      const { MidenClientInterface } = await import('./miden-client-interface');
      return MidenClientInterface.fromClient(
        buildFakeMidenClient({
          transactions: { executeRequest },
          __inner: {
            getInputNote: jest.fn(async (id: string) => ({ toNote: () => ({ note: id }) })),
            newConsumeTransactionRequest: jest.fn(async () => ({ serialize: () => new Uint8Array([8]) })),
            newPswapCreateTransactionRequest: jest.fn(() => ({ serialize: () => new Uint8Array([3]) }))
          }
        }) as any,
        'testnet'
      );
    };

    it.each(writes)('%s: a delegated prove that fails falls back to the local prover', async (_write, run) => {
      const staged = stagedExecuteRequest(options => {
        if (options?.prover !== 'local') throw new Error('remote prover deadline exceeded');
      });
      const client = await stagedClient(staged.executeRequest);

      await expect(run(client)).resolves.toBe(fakeTransactionResult);

      expect(staged.prove).toHaveBeenCalledTimes(2);
      expect(staged.prove.mock.calls[1]?.[0]?.prover).toBe('local');
      expect(staged.submit).toHaveBeenCalledTimes(1);
    });

    it.each(writes)('%s: a submit that fails is not re-run locally', async (_write, run) => {
      const refused = new Error('node refused the transaction');
      const staged = stagedExecuteRequest();
      staged.submit.mockRejectedValueOnce(refused);
      const client = await stagedClient(staged.executeRequest);

      await expect(run(client)).rejects.toBe(refused);

      expect(staged.executeRequest).toHaveBeenCalledTimes(1);
      expect(staged.submit).toHaveBeenCalledTimes(1);
    });

    it('a delegated swap whose client was marked poisoned during its prove neither proves locally nor submits', async () => {
      let client: MidenClientInterfaceType | undefined;
      const staged = stagedExecuteRequest(options => {
        if (options?.prover === 'local') return;
        // Recovery marks an evicted flow's client before it hands the mutex on (#775).
        client?.markPoisoned();
        throw new Error(
          `Delegated swap prove timed out after ${DELEGATED_PROVE_TIMEOUT_MS}ms waiting for the remote prover`
        );
      });
      client = await stagedClient(staged.executeRequest);
      const { WasmClientPoisonedError } = await import('./wasm-client-poison');

      const poisonErr = await client.swapTransaction(swapTx as any).catch((err: unknown) => err);
      expect(poisonErr).toBeInstanceOf(WasmClientPoisonedError);
      const { isLockEvictedError } = await import('./sdk-error-code');
      expect(isLockEvictedError(poisonErr)).toBe(true);

      expect(staged.prove).toHaveBeenCalledTimes(1);
      expect(staged.submit).not.toHaveBeenCalled();
    });

    it.each(writes)(
      '%s: an apply that fails after the submit carries the landed code and its cause',
      async (_write, run) => {
        const storeAbort = new Error('IndexedDB transaction aborted while applying the transaction update');
        const staged = stagedExecuteRequest();
        staged.apply.mockRejectedValue(storeAbort);
        const client = await stagedClient(staged.executeRequest);
        const { extractSdkErrorCode } = await import('./sdk-error-code');

        const error = await settleThroughApplyRetry(() => run(client));

        expect(extractSdkErrorCode(error)).toBe('ApplyTransactionAfterSubmitFailed');
        expect(error).toHaveProperty('cause', storeAbort);
        expect(staged.executeRequest).toHaveBeenCalledTimes(1);
      }
    );

    // The order is fixed when the request is built, so it is read then, before the execute, and a landed failure that
    // reads nothing off the result still carries it.
    const PSWAP_ROOT = 'pswap-root';
    const BUILT_ORDER_NOTE = `0x${'AB'.repeat(32)}`;
    const builtOrderNote = () => ({
      id: () => ({ toString: () => BUILT_ORDER_NOTE }),
      metadata: () => ({ noteType: () => 1 }),
      recipient: () => ({
        script: () => ({ root: () => ({ toHex: () => PSWAP_ROOT }) }),
        serialNum: () => ({ toFelts: () => [{ asInt: () => 0n }, { asInt: () => 42n }] })
      })
    });
    const swapClientWithBuiltRequest = async (executeRequest: jest.Mock, expectedOutputOwnNotes: jest.Mock) => {
      const built = { kind: 'pswap', serialize: () => new Uint8Array([4]), expectedOutputOwnNotes };
      mockStagedSdk(
        { NoteScript: { pswap: () => ({ root: () => ({ toHex: () => PSWAP_ROOT }) }) } },
        { buildPswapCreateRequest: jest.fn(() => built) }
      );
      const { MidenClientInterface } = await import('./miden-client-interface');
      return MidenClientInterface.fromClient(
        buildFakeMidenClient({
          transactions: { executeRequest },
          __inner: { newPswapCreateTransactionRequest: jest.fn(() => ({ serialize: () => new Uint8Array([3]) })) }
        }) as any,
        'testnet'
      );
    };

    it('a swap whose apply traps after its submit rejects with the order its built request names', async () => {
      const trap = new WebAssembly.RuntimeError('unreachable');
      const calls: string[] = [];
      const staged = stagedExecuteRequest();
      staged.apply.mockRejectedValue(trap);
      const execute = staged.executeRequest.getMockImplementation()!;
      staged.executeRequest.mockImplementation(async (account: unknown, request: unknown) => {
        calls.push('execute');
        return execute(account, request);
      });
      const expectedOutputOwnNotes = jest.fn(() => {
        calls.push('order');
        return [builtOrderNote()];
      });
      const client = await swapClientWithBuiltRequest(staged.executeRequest, expectedOutputOwnNotes);
      const { extractLanded, isApplyAfterSubmitError } = await import('./sdk-error-code');

      const error = await client.swapTransaction(swapTx as any).catch((caught: unknown) => caught);

      expect(isApplyAfterSubmitError(error)).toBe(true);
      expect(extractLanded(error)).toEqual({ orderId: '42', orderNoteId: BUILT_ORDER_NOTE.toLowerCase() });
      expect(calls).toEqual(['order', 'execute']);
      expect(staged.submit).toHaveBeenCalledTimes(1);
    });

    it('a trap reading the built swap request`s order leaves as itself before the execute', async () => {
      const trap = new WebAssembly.RuntimeError('unreachable');
      const staged = stagedExecuteRequest();
      const expectedOutputOwnNotes = jest.fn(() => {
        throw trap;
      });
      const client = await swapClientWithBuiltRequest(staged.executeRequest, expectedOutputOwnNotes);

      await expect(client.swapTransaction(swapTx as any)).rejects.toBe(trap);

      expect(expectedOutputOwnNotes).toHaveBeenCalledTimes(1);
      expect(staged.executeRequest).not.toHaveBeenCalled();
      expect(staged.submit).not.toHaveBeenCalled();
    });

    // The solver gets a private order only from its note bytes, so a private order whose bytes cannot be read, or can
    // never be posted, is refused before the execute.
    const unreadableOrderNote = () => ({
      ...builtOrderNote(),
      serialize: () => {
        throw new Error('note cannot serialize');
      }
    });
    const orderNoteOfSize = (size: number) => ({ ...builtOrderNote(), serialize: () => new Uint8Array(size) });

    it.each([
      ['whose order note cannot be read', unreadableOrderNote],
      ['whose order note is longer than the solver accepts', () => orderNoteOfSize(4097)]
    ])('a private swap %s is refused before the execute', async (_label, orderNote) => {
      const staged = stagedExecuteRequest();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const client = await swapClientWithBuiltRequest(
        staged.executeRequest,
        jest.fn(() => [orderNote()])
      );
      const { hasErrorBeforeSubmit } = await import('./sdk-error-code');

      let rejection: unknown;
      try {
        rejection = await client
          .swapTransaction({ ...swapTx, noteType: 'private' } as any)
          .catch((caught: unknown) => caught);
      } finally {
        warn.mockRestore();
      }
      expect(staged.executeRequest).not.toHaveBeenCalled();
      expect(staged.submit).not.toHaveBeenCalled();
      expect(rejection).toBeInstanceOf(Error);
      expect(hasErrorBeforeSubmit(rejection)).toBe(true);
    });

    // The refusal recurs on every build, so a delegated attempt must not fall back to a local prover and build again.
    it('a delegated private swap whose order note cannot be read builds once and does not fall back', async () => {
      const staged = stagedExecuteRequest();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const ownNotes = jest.fn(() => [unreadableOrderNote()]);
      const client = await swapClientWithBuiltRequest(staged.executeRequest, ownNotes);
      const { hasErrorBeforeSubmit } = await import('./sdk-error-code');

      let rejection: unknown;
      try {
        rejection = await client
          .swapTransaction({ ...swapTx, noteType: 'private', delegateTransaction: true } as any)
          .catch((caught: unknown) => caught);
      } finally {
        warn.mockRestore();
      }
      expect(ownNotes).toHaveBeenCalledTimes(1);
      expect(staged.executeRequest).not.toHaveBeenCalled();
      expect(hasErrorBeforeSubmit(rejection)).toBe(true);
    });

    it('a public swap whose order note cannot be read still executes', async () => {
      const staged = stagedExecuteRequest();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const client = await swapClientWithBuiltRequest(
        staged.executeRequest,
        jest.fn(() => [unreadableOrderNote()])
      );

      try {
        await client.swapTransaction({ ...swapTx, noteType: 'public' } as any);
      } finally {
        warn.mockRestore();
      }

      expect(staged.executeRequest).toHaveBeenCalledTimes(1);
      expect(staged.submit).toHaveBeenCalledTimes(1);
    });

    // A single-key swap saves no request, so the attempt's stamp is where a landing without the result finds its order.
    it('a swap stamps submitting with the order its built request names, before it submits', async () => {
      const staged = stagedExecuteRequest();
      const calls: string[] = [];
      staged.submit.mockImplementation(async () => {
        calls.push('submit');
        return { apply: staged.apply };
      });
      const onStage = jest.fn(async (stage: string) => {
        calls.push(`stamp:${stage}`);
      });
      jest.dontMock('./miden-client');
      const client = await swapClientWithBuiltRequest(
        staged.executeRequest,
        // A single-key order's note reaches the row only through this stamp, and the solver post reads only the row.
        jest.fn(() => [{ ...builtOrderNote(), serialize: () => new Uint8Array([1, 2, 3]) }])
      );
      const { withWasmClientLock } = await import('./miden-client');

      await withWasmClientLock(async () => client.swapTransaction(swapTx as any, onStage));

      expect(onStage).toHaveBeenCalledWith('submitting', {
        evidence: expect.objectContaining({
          transactionId: 'tx-hex',
          orderId: '42',
          orderNoteId: BUILT_ORDER_NOTE.toLowerCase(),
          orderNoteB64: 'AQID'
        })
      });
      expect(calls.indexOf('stamp:submitting')).toBeLessThan(calls.indexOf('submit'));
    });

    it.each<'consume' | 'swap' | 'newTransaction'>(['consume', 'swap', 'newTransaction'])(
      'the staged %s stamps submitting with the evidence, before it submits (#1081)',
      async write => {
        const staged = stagedExecuteRequest();
        const order: string[] = [];
        staged.submit.mockImplementation(async () => {
          order.push('submit');
          return { apply: staged.apply };
        });
        const onStage = jest.fn(async (stage: string) => {
          order.push(`stamp:${stage}`);
        });
        // Under a real hold, since a write that holds none reads no evidence; an earlier test's lock stub would
        // otherwise outlive the module reset.
        jest.dontMock('./miden-client');
        const client = await stagedClient(staged.executeRequest);
        const { withWasmClientLock } = await import('./miden-client');
        await withWasmClientLock(async () => {
          if (write === 'consume') await client.consumeNoteId(consumeTx as any, onStage);
          else if (write === 'swap') await client.swapTransaction(swapTx as any, onStage);
          else await client.newTransaction('acc-id', new Uint8Array([1]), true, onStage);
        });

        expect(onStage).toHaveBeenCalledWith('submitting', {
          evidence: expect.objectContaining({ transactionId: 'tx-hex' })
        });
        expect(order.indexOf('stamp:submitting')).toBeGreaterThan(-1);
        expect(order.indexOf('stamp:submitting')).toBeLessThan(order.indexOf('submit'));
      }
    );
  });

  // Offscreen-prove paths.
  //
  // Each test runs with `MIDEN_USE_OFFSCREEN_PROVING=true` (set before the
  // module is imported, via `process.env`) so `shouldUseOffscreenProver`
  // returns true. We mock `isOffscreenAvailable` to true and stub the
  // proveViaOffscreen + WASM lock surfaces.
  //
  // The mock client carries `_withInnerWebClient` running its callback
  // against a stub `inner` that captures executeTransaction /
  // submitProvenTransaction / applyTransaction calls so we can assert the
  // right pipeline pieces ran.
  describe('proveLocallyViaOffscreen', () => {
    const ORIGINAL_OFFSCREEN_FLAG = process.env.MIDEN_USE_OFFSCREEN_PROVING;

    beforeEach(() => {
      process.env.MIDEN_USE_OFFSCREEN_PROVING = 'true';
    });

    afterEach(() => {
      if (ORIGINAL_OFFSCREEN_FLAG === undefined) {
        delete process.env.MIDEN_USE_OFFSCREEN_PROVING;
      } else {
        process.env.MIDEN_USE_OFFSCREEN_PROVING = ORIGINAL_OFFSCREEN_FLAG;
      }
    });

    function buildOffscreenStubs(opts: { proveViaOffscreen?: jest.Mock } = {}) {
      const isOffscreenAvailable = jest.fn(() => true);
      const proveViaOffscreen =
        opts.proveViaOffscreen ??
        jest.fn(async () => ({
          provenBytes: new Uint8Array([0x99, 0x99]).buffer,
          durationMs: 42
        }));

      jest.doMock('lib/miden/back/offscreen-prover', () => ({
        isOffscreenAvailable,
        proveViaOffscreen
      }));
      jest.doMock('./miden-client', () => ({
        yieldWasmClientLock: async <T>(op: () => Promise<T>) => op(),
        withWasmLockWatchdogPaused: async <T>(op: () => Promise<T>) => op(),
        getCurrentWasmLockHold: () => null
      }));

      return { proveViaOffscreen };
    }

    function buildWasmStub() {
      return {
        TransactionResult: {
          deserialize: jest.fn(() => fakeTransactionResult)
        },
        ProvenTransaction: {
          deserialize: jest.fn(() => 'fake-proven')
        },
        AccountId: {
          fromHex: jest.fn((id: string) => ({ tag: 'hex', id })),
          fromBech32: jest.fn((id: string) => ({ tag: 'bech32', id }))
        },
        NoteType: { Public: 'Public', Private: 'Private' }
      };
    }

    function buildClientWithInner(inner: any, fakeWasm: any) {
      const fakeMidenClient = buildFakeMidenClient();
      // The proveLocallyViaOffscreen path runs its critical sections via
      // `_withInnerWebClient(fn)` — install a stub that runs `fn` against
      // a tracker so the test can assert submitProvenTransaction +
      // applyTransaction were called in order.
      (fakeMidenClient as any)._withInnerWebClient = async (fn: any) => fn(inner);
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...fakeWasm,
        TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
        TransactionRequest: { deserialize: jest.fn(() => ({})) }
      }));
      jest.doMock('./helpers', () => ({
        getBech32AddressFromAccountId: (id: any) => String(id),
        walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
        accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
        canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
        buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) })),
        buildConsumeTransactionRequest: jest.fn((_notes: unknown[], _expirationDelta: number) => ({
          kind: 'consume-request'
        }))
      }));
      jest.doMock('lib/miden/activity/connectivity-state', () => ({
        markConnectivityIssue: jest.fn(),
        clearConnectivityIssue: jest.fn()
      }));
      return fakeMidenClient;
    }

    it('runs execute, offscreen prove, submit and apply', async () => {
      const fakeWasm = buildWasmStub();
      const inner = {
        executeTransaction: jest.fn(async () => fakeTransactionResult),
        submitProvenTransaction: jest.fn(async () => 100),
        applyTransaction: jest.fn(async () => undefined),
        getAccount: jest.fn(async () => undefined)
      };
      const stubs = buildOffscreenStubs();
      const fakeMidenClient = buildClientWithInner(inner, fakeWasm);
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...fakeWasm,
        TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
        TransactionRequest: { deserialize: jest.fn(() => ({})) },
        getWasmOrThrow: async () => fakeWasm
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      await client.sendTransaction({
        accountId: 'sender',
        secondaryAccountId: 'recip',
        faucetId: 'faucet',
        noteType: 'public' as any,
        amount: BigInt(100),
        extraInputs: {}
      } as any);

      expect(inner.executeTransaction).toHaveBeenCalledTimes(1);
      expect(stubs.proveViaOffscreen).toHaveBeenCalledTimes(1);
      expect(inner.submitProvenTransaction).toHaveBeenCalledTimes(1);
      expect(inner.applyTransaction).toHaveBeenCalledTimes(1);
    });

    it('stamps submitting with the evidence of the offscreen proof, before it submits (#1081)', async () => {
      const fakeWasm = buildWasmStub();
      const order: string[] = [];
      const inner = {
        executeTransaction: jest.fn(async () => fakeTransactionResult),
        submitProvenTransaction: jest.fn(async () => {
          order.push('submit');
          return 100;
        }),
        applyTransaction: jest.fn(async () => undefined),
        getAccount: jest.fn(async () => undefined)
      };
      buildOffscreenStubs();
      // The write still owns the hold it took, so its leaf reads the evidence.
      const hold = {};
      jest.doMock('./miden-client', () => ({
        yieldWasmClientLock: async <T>(op: () => Promise<T>) => op(),
        withWasmLockWatchdogPaused: async <T>(op: () => Promise<T>) => op(),
        getCurrentWasmLockHold: () => hold
      }));
      const fakeMidenClient = buildClientWithInner(inner, fakeWasm);
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...fakeWasm,
        TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
        TransactionRequest: { deserialize: jest.fn(() => ({})) },
        getWasmOrThrow: async () => fakeWasm
      }));
      const onStage = jest.fn(async (stage: string) => {
        order.push(`stamp:${stage}`);
      });

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');
      await client.sendTransaction(
        {
          accountId: 'sender',
          secondaryAccountId: 'recip',
          faucetId: 'faucet',
          noteType: 'public' as any,
          amount: BigInt(100),
          extraInputs: {}
        } as any,
        onStage
      );

      expect(onStage).toHaveBeenCalledWith('submitting', {
        evidence: expect.objectContaining({ transactionId: 'tx-hex' })
      });
      expect(order).toEqual(['stamp:executing', 'stamp:proving', 'stamp:submitting', 'submit']);
    });

    it('skips the mutex yield once the client is disposed — an evicted corpse must not release a lock it no longer owns', async () => {
      const fakeWasm = buildWasmStub();
      const inner = {
        executeTransaction: jest.fn(async () => fakeTransactionResult),
        submitProvenTransaction: jest.fn(async () => 100),
        applyTransaction: jest.fn(async () => undefined),
        getAccount: jest.fn(async () => undefined)
      };
      const stubs = buildOffscreenStubs();
      const fakeMidenClient = buildClientWithInner(inner, fakeWasm);
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...fakeWasm,
        TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
        TransactionRequest: { deserialize: jest.fn(() => ({})) },
        getWasmOrThrow: async () => fakeWasm
      }));
      // Lock recovery (issue #775) disposes the client BEFORE releasing the
      // mutex, so `disposed` marks this flow as evicted; yielding would hand
      // back a lock that now belongs to the next holder.
      const yieldMock = jest.fn(async (op: () => Promise<unknown>) => op());
      jest.doMock('./miden-client', () => ({
        yieldWasmClientLock: yieldMock,
        withWasmLockWatchdogPaused: async <T>(op: () => Promise<T>) => op(),
        getCurrentWasmLockHold: () => null
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      const err = await client
        .sendTransaction(
          {
            accountId: 'sender',
            secondaryAccountId: 'recip',
            faucetId: 'faucet',
            noteType: 'public' as any,
            amount: BigInt(100),
            extraInputs: {}
          } as any,
          async stage => {
            if (stage === 'proving') client.free();
          }
        )
        .catch((caught: unknown) => caught);

      expect(err).toMatchObject({ name: 'WasmClientPoisonedError' });
      const { isLockEvictedError } = await import('./sdk-error-code');
      expect(isLockEvictedError(err)).toBe(true);

      expect(stubs.proveViaOffscreen).toHaveBeenCalledTimes(1);
      expect(yieldMock).not.toHaveBeenCalled();
      expect(inner.submitProvenTransaction).not.toHaveBeenCalled();
      expect(inner.applyTransaction).not.toHaveBeenCalled();
    });

    it('marks offscreen submit inner-client acquisition eviction as lock-evicted (#2325)', async () => {
      const fakeWasm = buildWasmStub();
      const inner = {
        executeTransaction: jest.fn(async () => fakeTransactionResult),
        submitProvenTransaction: jest.fn(async () => 100),
        applyTransaction: jest.fn(async () => undefined),
        getAccount: jest.fn(async () => undefined)
      };
      buildOffscreenStubs();
      const fakeMidenClient = buildClientWithInner(inner, fakeWasm);
      let client!: MidenClientInterfaceType;
      let innerCalls = 0;
      (fakeMidenClient as any)._withInnerWebClient = async (fn: any) => {
        innerCalls += 1;
        if (innerCalls === 2) client.markPoisoned();
        return fn(inner);
      };
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...fakeWasm,
        TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
        TransactionRequest: { deserialize: jest.fn(() => ({})) },
        getWasmOrThrow: async () => fakeWasm
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const { isLockEvictedError } = await import('./sdk-error-code');
      client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      const err = await client
        .sendTransaction({
          accountId: 'sender',
          secondaryAccountId: 'recip',
          faucetId: 'faucet',
          noteType: 'public' as any,
          amount: BigInt(100),
          extraInputs: {}
        } as any)
        .catch((caught: unknown) => caught);

      expect(innerCalls).toBe(2);
      expect((err as Error & { cause?: Error }).cause?.message).toContain('while acquiring offscreen submit client');
      expect(isLockEvictedError(err)).toBe(true);
      expect(inner.submitProvenTransaction).not.toHaveBeenCalled();
    });

    it.each([
      ['a Never send', {}, undefined, false],
      // The fake client syncs to block 5, so a 600-block window reclaims at 605 (#308).
      ['a reclaimable send', { recallBlocks: 600 }, 605, false],
      ['a delayed calendar send', { recallBlocks: 600, calendarRecallTarget: '2030-01-01T12:00:30.000Z' }, 15, false],
      [
        'an expired calendar send',
        { recallBlocks: 600, calendarRecallTarget: '2030-01-01T12:00:00.000Z' },
        undefined,
        true
      ]
    ] as const)(
      "honors %s's reviewed recall term when building its request",
      async (_label, extraInputs, reclaimAfter, refused) => {
        const fakeWasm = buildWasmStub();
        // A marker account, NOT undefined: the sender's vault key (callback flag
        // included) has to reach the builder. With `undefined` the builder falls
        // through to `new FungibleAsset(...)` and its default Disabled flag.
        const senderAccount = { tag: 'sender-account' };
        const inner = {
          executeTransaction: jest.fn(async () => fakeTransactionResult),
          submitProvenTransaction: jest.fn(async () => 100),
          applyTransaction: jest.fn(async () => undefined),
          getAccount: jest.fn(async () => senderAccount)
        };
        buildOffscreenStubs();
        const fakeMidenClient = buildClientWithInner(inner, fakeWasm);
        const buildSendTransactionRequest = jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }));
        jest.doMock('./helpers', () => ({
          getBech32AddressFromAccountId: (id: any) => String(id),
          walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
          accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
          buildSendTransactionRequest
        }));
        jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
          ...fakeWasm,
          TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
          TransactionRequest: { deserialize: jest.fn(() => ({})) },
          getWasmOrThrow: async () => fakeWasm
        }));

        const { MidenClientInterface } = await import('./miden-client-interface');
        const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

        const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-01T12:00:00.000Z'));
        try {
          const sending = client.sendTransaction({
            // Composite `<address>_<suffix>` sender: `resolveAccountId` must strip the
            // suffix before parsing, or the bech32 parser sees a string it can reject.
            accountId: 'mtst1sender_qr7qqq9wr6w',
            // Uppercase '0X' too: `AccountId.fromHex` throws on it, so a reference
            // that is otherwise valid would fail to resolve here.
            secondaryAccountId: '0XRecipient',
            faucetId: 'mtst1faucet',
            noteType: 'private' as any,
            amount: BigInt(250),
            extraInputs
          } as any);
          await expect(
            sending.then(
              () => null,
              (error: Error) => error.name
            )
          ).resolves.toBe(refused ? 'CalendarRecallReviewRequiredError' : null);
        } finally {
          clock.mockRestore();
        }

        expect(fakeWasm.AccountId.fromBech32).toHaveBeenCalledWith('mtst1sender');
        expect(fakeWasm.AccountId.fromHex).toHaveBeenCalledWith('0xRecipient');
        expect(inner.getAccount).toHaveBeenCalled();
        const id = expect.anything();
        const buildArgs = [senderAccount, id, id, 'mtst1faucet', 250n, 'Private', 600, reclaimAfter];
        expect(buildSendTransactionRequest.mock.calls).toEqual(refused ? [] : [buildArgs]);
        expect(inner.submitProvenTransaction).toHaveBeenCalledTimes(refused ? 0 : 1);
      }
    );

    it('consumeNoteId offscreen path: builds the request from inner.getInputNote → toNote and the delta', async () => {
      const fakeWasm = buildWasmStub();
      const note = { kind: 'note' };
      const inputNoteRecord = { toNote: jest.fn(() => note) };
      const inner = {
        getInputNote: jest.fn(async () => inputNoteRecord),
        newConsumeTransactionRequest: jest.fn(async (_notes: unknown[], _account: unknown) => ({ kind: 'request' })),
        executeTransaction: jest.fn(async (_accountId: unknown, _request: unknown) => fakeTransactionResult),
        submitProvenTransaction: jest.fn(async () => 100),
        applyTransaction: jest.fn(async () => undefined)
      };
      const stubs = buildOffscreenStubs({});
      const fakeMidenClient = buildClientWithInner(inner, fakeWasm);
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...fakeWasm,
        TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
        TransactionRequest: { deserialize: jest.fn(() => ({})) },
        getWasmOrThrow: async () => fakeWasm
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      await client.consumeNoteId({
        accountId: 'mtst1acc',
        noteId: 'note-id-123',
        type: 'consume'
      } as any);

      expect(inner.getInputNote).toHaveBeenCalledWith('note-id-123');
      expect(inputNoteRecord.toNote).toHaveBeenCalledTimes(1);
      const { buildConsumeTransactionRequest } = jest.requireMock('./helpers');
      expect(buildConsumeTransactionRequest).toHaveBeenCalledWith([note], 600);
      expect(inner.newConsumeTransactionRequest).not.toHaveBeenCalled();
      // The builder's request is the one executed, on the resolved account.
      expect(inner.executeTransaction).toHaveBeenCalledWith(
        { tag: 'bech32', id: 'mtst1acc' },
        buildConsumeTransactionRequest.mock.results[0]?.value
      );
      // Then through the offscreen pipeline.
      expect(stubs.proveViaOffscreen).toHaveBeenCalledTimes(1);
      expect(inner.submitProvenTransaction).toHaveBeenCalledTimes(1);
      expect(inner.applyTransaction).toHaveBeenCalledTimes(1);
    });

    it('consumeNoteId offscreen path: throws when getInputNote returns null', async () => {
      const fakeWasm = buildWasmStub();
      const inner = {
        getInputNote: jest.fn(async () => null),
        newConsumeTransactionRequest: jest.fn(),
        executeTransaction: jest.fn(),
        submitProvenTransaction: jest.fn(),
        applyTransaction: jest.fn()
      };
      buildOffscreenStubs({});
      const fakeMidenClient = buildClientWithInner(inner, fakeWasm);
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...fakeWasm,
        TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
        TransactionRequest: { deserialize: jest.fn(() => ({})) },
        getWasmOrThrow: async () => fakeWasm
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      await expect(
        client.consumeNoteId({
          accountId: 'mtst1acc',
          noteId: 'missing-note',
          type: 'consume'
        } as any)
      ).rejects.toThrow(/Note missing-note not found in store/);
    });

    // The claim's offscreen-proved leg applies through the same wrap as the other writes (#1233), so a
    // claim the node accepted whose apply fails reports as submitted and the loop catch completes it.
    it('consumeNoteId offscreen path: an apply that fails after the submit rejects as ApplyAfterSubmitError (#1233)', async () => {
      const fakeWasm = buildWasmStub();
      const storeAbort = new Error('IndexedDB transaction aborted while applying the transaction update');
      const inner = {
        getInputNote: jest.fn(async () => ({ toNote: () => ({ kind: 'note' }) })),
        newConsumeTransactionRequest: jest.fn(async (_notes: unknown[], _account: unknown) => ({ kind: 'request' })),
        executeTransaction: jest.fn(async (_accountId: unknown, _request: unknown) => fakeTransactionResult),
        submitProvenTransaction: jest.fn(async () => 100),
        applyTransaction: jest.fn(async () => Promise.reject(storeAbort)),
        getAccount: jest.fn(async () => undefined)
      };
      buildOffscreenStubs({});
      const fakeMidenClient = buildClientWithInner(inner, fakeWasm);
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...fakeWasm,
        TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
        TransactionRequest: { deserialize: jest.fn(() => ({})) },
        getWasmOrThrow: async () => fakeWasm
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const { ApplyAfterSubmitError } = await import('./sdk-error-code');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      const error = await settleThroughApplyRetry(() =>
        client.consumeNoteId({ accountId: 'mtst1acc', noteId: 'note-id-123', type: 'consume' } as any)
      );

      expect(error).toBeInstanceOf(ApplyAfterSubmitError);
      expect(error).toHaveProperty('cause', storeAbort);
      expect(inner.executeTransaction).toHaveBeenCalledTimes(1);
      expect(inner.submitProvenTransaction).toHaveBeenCalledTimes(1);
    });

    it('newTransaction offscreen path: deserializes a fresh request and runs the offscreen pipeline', async () => {
      const fakeWasm = buildWasmStub();
      const inner = {
        executeTransaction: jest.fn(async () => fakeTransactionResult),
        submitProvenTransaction: jest.fn(async () => 100),
        applyTransaction: jest.fn(async () => undefined)
      };
      const stubs = buildOffscreenStubs({});
      const fakeMidenClient = buildClientWithInner(inner, fakeWasm);
      const txRequestDeserialize = jest.fn(() => ({ kind: 'fresh-request' }));
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...fakeWasm,
        TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
        TransactionRequest: { deserialize: txRequestDeserialize },
        getWasmOrThrow: async () => fakeWasm
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      const requestBytes = new Uint8Array([0xde, 0xad]);
      await client.newTransaction('mtst1acc', requestBytes);

      // Exactly one deserialize: the one inside proveLocallyViaOffscreen's builder
      // closure. `newTransaction` no longer deserializes eagerly at the top of the
      // method — a wasm-bindgen request is consumed by execution, so each attempt
      // now hydrates its own from the bytes.
      expect(txRequestDeserialize).toHaveBeenCalledTimes(1);
      expect(stubs.proveViaOffscreen).toHaveBeenCalledTimes(1);
      expect(inner.submitProvenTransaction).toHaveBeenCalledTimes(1);
    });

    it('newTransaction offscreen path: refuses before proving when ignoresInvalidInputNotes drops every input note', async () => {
      const fakeWasm = buildWasmStub();
      const freeNotes = jest.fn();
      const freeExecuted = jest.fn();
      const inner = {
        executeTransaction: jest.fn(async () => ({
          ...fakeTransactionResult,
          executedTransaction: () => ({
            inputNotes: () => ({ isEmpty: () => true, free: freeNotes }),
            free: freeExecuted
          })
        })),
        submitProvenTransaction: jest.fn(async () => 100),
        applyTransaction: jest.fn(async () => undefined)
      };
      const stubs = buildOffscreenStubs({});
      const fakeMidenClient = buildClientWithInner(inner, fakeWasm);
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...fakeWasm,
        TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
        TransactionRequest: {
          deserialize: jest.fn(() => ({
            ignoresInvalidInputNotes: () => true,
            expectedOutputOwnNotes: () => []
          }))
        },
        getWasmOrThrow: async () => fakeWasm
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      await expect(client.newTransaction('mtst1acc', new Uint8Array([0xde, 0xad]))).rejects.toMatchObject({
        name: 'EmptyIgnoredInputNotesError'
      });

      expect(stubs.proveViaOffscreen).not.toHaveBeenCalled();
      expect(inner.submitProvenTransaction).not.toHaveBeenCalled();
      expect(freeNotes).toHaveBeenCalledTimes(1);
      expect(freeExecuted).toHaveBeenCalledTimes(1);
    });

    it('newTransaction offscreen path: rejects with WasmClientPoisonedError when evicted during executeTransaction before checking ignored input notes', async () => {
      const fakeWasm = buildWasmStub();
      const ignoresInvalidInputNotes = jest.fn(() => true);
      const executedTransaction = jest.fn();
      let client!: MidenClientInterfaceType;
      const inner = {
        executeTransaction: jest.fn(async () => {
          client.markPoisoned();
          return { ...fakeTransactionResult, executedTransaction };
        }),
        submitProvenTransaction: jest.fn(async () => 100),
        applyTransaction: jest.fn(async () => undefined)
      };
      const stubs = buildOffscreenStubs({});
      const fakeMidenClient = buildClientWithInner(inner, fakeWasm);
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...fakeWasm,
        TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
        TransactionRequest: { deserialize: jest.fn(() => ({ ignoresInvalidInputNotes })) },
        getWasmOrThrow: async () => fakeWasm
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      await expect(client.newTransaction('mtst1acc', new Uint8Array([0xde, 0xad]))).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });

      expect(inner.executeTransaction).toHaveBeenCalledTimes(1);
      expect(ignoresInvalidInputNotes).not.toHaveBeenCalled();
      expect(executedTransaction).not.toHaveBeenCalled();
      expect(stubs.proveViaOffscreen).not.toHaveBeenCalled();
    });

    it('rethrows a trap from the prover descriptor instead of proving on the trapped client', async () => {
      const trap = new WebAssembly.RuntimeError('unreachable');
      const fakeWasm = buildWasmStub();
      const inner = {
        executeTransaction: jest.fn(async () => fakeTransactionResult),
        submitProvenTransaction: jest.fn(async () => 100),
        applyTransaction: jest.fn(async () => undefined),
        getAccount: jest.fn(async () => undefined),
        newSendTransactionRequest: jest.fn(async () => ({}))
      };
      const stubs = buildOffscreenStubs();
      const fakeMidenClient = buildClientWithInner(inner, fakeWasm);
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...fakeWasm,
        TransactionProver: {
          newLocalProver: jest.fn(() => ({
            serialize: () => {
              throw trap;
            }
          }))
        },
        TransactionRequest: { deserialize: jest.fn(() => ({})) },
        getWasmOrThrow: async () => fakeWasm
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      await expect(
        client.sendTransaction({
          accountId: 'sender',
          secondaryAccountId: 'recip',
          faucetId: 'faucet',
          noteType: 'public' as any,
          amount: BigInt(100),
          extraInputs: {}
        } as any)
      ).rejects.toBe(trap);
      expect(stubs.proveViaOffscreen).not.toHaveBeenCalled();
      expect(inner.executeTransaction).not.toHaveBeenCalled();
    });

    it('throws and logs when proveLocallyViaOffscreen pipeline fails', async () => {
      const fakeWasm = buildWasmStub();
      const inner = {
        executeTransaction: jest.fn(async () => {
          throw new Error('execute failed');
        }),
        submitProvenTransaction: jest.fn(),
        applyTransaction: jest.fn(),
        getAccount: jest.fn(async () => undefined)
      };
      buildOffscreenStubs({});
      const fakeMidenClient = buildClientWithInner(inner, fakeWasm);
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...fakeWasm,
        TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
        TransactionRequest: { deserialize: jest.fn(() => ({})) },
        getWasmOrThrow: async () => fakeWasm
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      await expect(
        client.sendTransaction({
          accountId: 'sender',
          secondaryAccountId: 'recip',
          faucetId: 'faucet',
          noteType: 'public' as any,
          amount: BigInt(100),
          extraInputs: {}
        } as any)
      ).rejects.toThrow(/execute failed/);
    });

    it('reports an apply that fails after the offscreen-proved submit as submitted, with the store error as its cause (#1233)', async () => {
      const fakeWasm = buildWasmStub();
      const storeAbort = new Error('IndexedDB transaction aborted while applying the transaction update');
      const inner = {
        executeTransaction: jest.fn(async () => fakeTransactionResult),
        submitProvenTransaction: jest.fn(async () => 100),
        applyTransaction: jest.fn(async () => Promise.reject(storeAbort)),
        getAccount: jest.fn(async () => undefined)
      };
      buildOffscreenStubs();
      const fakeMidenClient = buildClientWithInner(inner, fakeWasm);
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...fakeWasm,
        TransactionProver: { newLocalProver: jest.fn(() => ({ serialize: () => 'local' })) },
        TransactionRequest: { deserialize: jest.fn(() => ({})) },
        getWasmOrThrow: async () => fakeWasm
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const { extractSdkErrorCode } = await import('./sdk-error-code');
      const client = MidenClientInterface.fromClient(fakeMidenClient as any, 'testnet');

      const error = await settleThroughApplyRetry(() =>
        client.newTransaction('mtst1acc', new Uint8Array([0xde, 0xad]))
      );

      expect(inner.submitProvenTransaction).toHaveBeenCalledTimes(1);
      expect(extractSdkErrorCode(error)).toBe('ApplyTransactionAfterSubmitFailed');
      expect(error).toHaveProperty('cause', storeAbort);
    });
  });

  describe('importNoteBytes', () => {
    const retainIncomingNotes = jest.fn<Promise<void>, [{ notes: Uint8Array[] }, string, string?]>();
    const quarantineNoteDetailsCommitments = jest.fn<Promise<void>, [Array<{ commitment: string; noteId?: string }>]>();
    const getEffectiveRpcUrl = jest.fn(() => 'rpc-local');
    const detailsFile = () => ({
      noteType: () => 'NoteDetails',
      noteId: () => undefined,
      detailsCommitment: () => '0xdetails',
      serialize: jest.fn(() => Uint8Array.of(3, 4)),
      free: jest.fn()
    });

    beforeEach(() => {
      retainIncomingNotes.mockReset().mockResolvedValue(undefined);
      quarantineNoteDetailsCommitments.mockReset().mockResolvedValue(undefined);
      getEffectiveRpcUrl.mockReturnValue('rpc-local');
      jest.dontMock('./miden-client');
      jest.doMock('./storage-recovery-bridge', () => ({
        ...jest.requireActual('./storage-recovery-bridge'),
        retainIncomingNotes
      }));
      jest.doMock('../note-quarantine', () => ({
        ...jest.requireActual('../note-quarantine'),
        quarantineNoteDetailsCommitments
      }));
    });

    afterEach(() => {
      jest.dontMock('./storage-recovery-bridge');
      jest.dontMock('../note-quarantine');
    });

    // Builds a MidenClientInterface with the SDK's note (de)serialization mocked,
    // so we can drive importNoteBytes down each branch. Mirrors the doMock scaffold
    // used by the smoke test above.
    async function setup(sdk: {
      noteFileDeserialize: jest.Mock;
      noteDeserialize: jest.Mock;
      fromExpectedNote?: jest.Mock;
    }) {
      const fakeMidenClient = buildFakeMidenClient();
      const importMock = fakeMidenClient.notes.import as jest.Mock;
      // Only `fromExpectedNote` is exposed: `fromNoteDetails` is the
      // zero-valued-sync-hint constructor whose tag-0 file can never commit, so
      // a regression back to it must fail loudly here rather than silently
      // import an unclaimable note.
      const fromExpectedNote =
        sdk.fromExpectedNote ??
        jest.fn((details: any, tag: any, afterBlockNum: number) => ({
          ...detailsFile(),
          kind: 'from-details',
          details,
          tag,
          afterBlockNum
        }));
      const NoteDetailsCtor = jest.fn(function (this: any, assets: any, recipient: any) {
        this.assets = assets;
        this.recipient = recipient;
      });

      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        NoteType: { Private: 0, Public: 1 },
        MidenClient: { create: jest.fn(async () => fakeMidenClient) },
        NoteFile: { deserialize: sdk.noteFileDeserialize, fromExpectedNote },
        Note: { deserialize: sdk.noteDeserialize },
        NoteDetails: NoteDetailsCtor,
        AccountFile: { deserialize: jest.fn(() => ({})) },
        NoteExportFormat: { Id: 'Id', Full: 'Full', Details: 'Details' },
        TransactionRequest: { deserialize: jest.fn(() => ({})) },
        TransactionProver: { newRemoteProver: jest.fn(), newLocalProver: jest.fn() },
        exportStore: jest.fn(),
        importStore: jest.fn()
      }));
      jest.doMock('lib/miden-chain/effective-endpoints', () => ({
        getEffectiveNetworkName: () => 'localnet',
        getEffectiveRpcUrl,
        getEffectiveProverUrl: () => undefined,
        getEffectiveNoteTransportUrl: () => undefined,
        getEffectiveFeeFaucetId: () => '0xfee'
      }));
      jest.doMock('./constants', () => ({ ...jest.requireActual('./constants'), NoteExportType: {} }));
      jest.doMock('./helpers', () => ({
        getBech32AddressFromAccountId: (id: any) => String(id),
        walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
        accountRefToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
        canonicalWalletAccountId: (id: string) => `sdk-${id.split('_')[0] ?? id}`,
        buildSendTransactionRequest: jest.fn(() => ({ kind: 'request', serialize: () => new Uint8Array([1]) }))
      }));
      jest.doMock('../helpers', () => ({
        ...jest.requireActual('../helpers'),
        getNoteRecallableAtMs: jest.fn(() => undefined),
        toNoteType: jest.fn()
      }));
      jest.doMock('../db/types', () => ({ ConsumeTransaction: class {}, SendTransaction: class {} }));
      jest.doMock('screens/onboarding/types', () => ({ WalletType: { OnChain: 'on-chain', OffChain: 'off-chain' } }));
      jest.doMock('lib/miden/activity/connectivity-state', () => ({
        markConnectivityIssue: jest.fn(),
        clearConnectivityIssue: jest.fn()
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const { withWasmClientLock } = await import('./miden-client');
      const client = await MidenClientInterface.create({
        seed: new Uint8Array([1, 2, 3]),
        insertKeyCallback: jest.fn()
      });
      const importBytes = (bytes: Uint8Array, options?: { quarantinedSimulation?: boolean; opId?: string }) =>
        withWasmClientLock(hold => client.importNoteBytes(bytes, hold, options));
      return { client, importBytes, importMock, fromExpectedNote, NoteDetailsCtor, withWasmClientLock };
    }

    it('imports serialized NoteFile bytes directly without touching the Note fallback', async () => {
      const noteFile = detailsFile();
      const noteFileDeserialize = jest.fn(() => noteFile);
      const noteDeserialize = jest.fn();
      const { importBytes, importMock } = await setup({ noteFileDeserialize, noteDeserialize });

      await expect(importBytes(Uint8Array.of(1, 2))).resolves.toBe('note');

      expect(noteFileDeserialize).toHaveBeenCalled();
      expect(noteDeserialize).not.toHaveBeenCalled();
      expect(retainIncomingNotes).toHaveBeenCalledWith({ notes: [Uint8Array.of(3, 4)] }, 'rpc-local', undefined);
      expect(importMock).toHaveBeenCalledWith(noteFile);
      expect(noteFile.free).toHaveBeenCalledTimes(1);
    });

    it('rejects explicit note import when recovery journaling fails and frees the borrowed NoteFile', async () => {
      const { WalletStorageUnavailableError } = await import('../storage-health');
      const journalError = new WalletStorageUnavailableError();
      const noteFile = detailsFile();
      retainIncomingNotes.mockRejectedValueOnce(journalError);
      const { importBytes, importMock } = await setup({
        noteFileDeserialize: jest.fn(() => noteFile),
        noteDeserialize: jest.fn()
      });

      await expect(importBytes(Uint8Array.of(1, 2))).rejects.toBe(journalError);
      expect(importMock).not.toHaveBeenCalled();
      expect(noteFile.free).toHaveBeenCalledTimes(1);
    });

    it('classifies an ordinary recovery journal write failure as wallet storage unavailable', async () => {
      const { WalletStorageUnavailableError } = await import('../storage-health');
      const journalError = new Error('synthetic recovery journal write failed');
      const noteFile = detailsFile();
      retainIncomingNotes.mockRejectedValueOnce(journalError);
      const { importBytes, importMock } = await setup({
        noteFileDeserialize: jest.fn(() => noteFile),
        noteDeserialize: jest.fn()
      });

      const result = importBytes(Uint8Array.of(1, 2));
      await expect(result).rejects.toBeInstanceOf(WalletStorageUnavailableError);
      await expect(result).rejects.toMatchObject({ cause: journalError });
      expect(importMock).not.toHaveBeenCalled();
      expect(noteFile.free).toHaveBeenCalledTimes(1);
    });

    it('quarantines simulation note commitment without journaling it', async () => {
      const noteFile = detailsFile();
      const { importBytes, importMock } = await setup({
        noteFileDeserialize: jest.fn(() => noteFile),
        noteDeserialize: jest.fn()
      });

      await expect(importBytes(Uint8Array.of(1, 2), { quarantinedSimulation: true })).resolves.toBe('note');
      expect(retainIncomingNotes).not.toHaveBeenCalled();
      expect(quarantineNoteDetailsCommitments).toHaveBeenCalledWith([{ commitment: '0xdetails', noteId: undefined }]);
      expect(importMock).toHaveBeenCalledWith(noteFile);
      expect(noteFile.free).toHaveBeenCalledTimes(1);
    });

    it('wraps a serialized Note (e.g. note.serialize()) into a NoteFile and imports it', async () => {
      const noteFileDeserialize = jest.fn(() => {
        throw new Error('notefile deserialization failed: invalid utf-8 sequence of 1 bytes from index 1');
      });
      const fakeNote = {
        assets: jest.fn(() => 'note-assets'),
        recipient: jest.fn(() => 'note-recipient'),
        metadata: jest.fn(() => ({ tag: () => 'note-tag-1241513984' }))
      };
      const noteDeserialize = jest.fn(() => fakeNote);
      const fromExpectedNote = jest.fn((details: any, tag: any) => ({
        ...detailsFile(),
        kind: 'wrapped',
        details,
        tag
      }));
      const { importBytes, importMock, NoteDetailsCtor } = await setup({
        noteFileDeserialize,
        noteDeserialize,
        fromExpectedNote
      });

      await importBytes(new Uint8Array([9, 9, 9]));

      expect(noteDeserialize).toHaveBeenCalled();
      // NoteDetails built from the note's assets + recipient, then wrapped.
      expect(NoteDetailsCtor).toHaveBeenCalledWith('note-assets', 'note-recipient');
      expect(fromExpectedNote).toHaveBeenCalled();
      expect(importMock).toHaveBeenCalledWith(expect.objectContaining({ kind: 'wrapped' }));
    });

    /**
     * A NoteFile's tag is what makes an imported expected note resolvable: the
     * client asks the node for the notes carrying that tag and subscribes to it.
     * Wrapping with the SDK's zero-valued sync hint (`NoteFile.fromNoteDetails`)
     * produced tag 0, which no real note carries — so a private note that was
     * already committed on chain stayed `Expected` forever: never in the
     * claimable list, never consumable, and leaving a dead tag-0 subscription on
     * every later sync.
     */
    it("wraps a bare Note with the note's OWN tag, not a zero-valued sync hint", async () => {
      const noteFileDeserialize = jest.fn(() => {
        throw new Error('notefile deserialization failed: invalid utf-8 sequence of 1 bytes from index 2');
      });
      const noteTag = { value: 1241513984 };
      const metadata = jest.fn(() => ({ tag: () => noteTag }));
      const noteDeserialize = jest.fn(() => ({
        assets: jest.fn(() => 'note-assets'),
        recipient: jest.fn(() => 'note-recipient'),
        metadata
      }));
      const { importBytes, importMock, fromExpectedNote } = await setup({ noteFileDeserialize, noteDeserialize });

      await importBytes(new Uint8Array([9, 9, 9]));

      expect(metadata).toHaveBeenCalled();
      const [, tagArg, afterBlockArg] = fromExpectedNote.mock.calls[0]!;
      expect(tagArg).toBe(noteTag);
      // A bare Note carries no block information, so the scan starts at genesis.
      expect(afterBlockArg).toBe(0);
      expect(importMock).toHaveBeenCalledWith(expect.objectContaining({ tag: noteTag, afterBlockNum: 0 }));
    });

    it('throws a clear, actionable error when bytes are neither a NoteFile nor a Note', async () => {
      const noteFileDeserialize = jest.fn(() => {
        throw new Error('notefile deserialization failed');
      });
      const noteDeserialize = jest.fn(() => {
        throw new Error('note deserialization failed');
      });
      const { importBytes, importMock } = await setup({ noteFileDeserialize, noteDeserialize });

      await expect(importBytes(new Uint8Array([0]))).rejects.toThrow(
        /neither a serialized NoteFile nor a serialized Note/
      );
      expect(importMock).not.toHaveBeenCalled();
    });

    it('stringifies non-Error throwables when reporting the neither-NoteFile-nor-Note error', async () => {
      // Deserializers can throw non-Error values; the error message must still
      // surface their details via String(...) rather than printing [object].
      // Throw through an indirection so the intentional non-Error throw doesn't
      // trip eslint's no-throw-literal.
      const reject = (value: unknown) => {
        throw value;
      };
      const noteFileDeserialize = jest.fn(() => reject('raw-notefile-failure'));
      const noteDeserialize = jest.fn(() => reject('raw-note-failure'));
      const { importBytes, importMock } = await setup({ noteFileDeserialize, noteDeserialize });

      await expect(importBytes(new Uint8Array([0]))).rejects.toThrow(
        /NoteFile parse error: raw-notefile-failure; Note parse error: raw-note-failure/
      );
      expect(importMock).not.toHaveBeenCalled();
    });
  });

  // These cases register narrow jest.doMock surfaces, which survive jest.resetModules(). Each goes through
  // readerDoMock, and the afterEach below undoes exactly what was registered (as the native-prover test above
  // does by hand), so the block need not stay last in the file.
  const fromBech32 = jest.fn((accountId: string) => ({ accountId }));
  const readerSpies: jest.SpyInstance[] = [];
  const readerMocks = new Set<string>();
  const readerDoMock = (specifier: string, factory: () => unknown) => {
    readerMocks.add(specifier);
    jest.doMock(specifier, factory);
  };
  afterEach(() => {
    for (const spy of readerSpies.splice(0)) spy.mockRestore();
    for (const specifier of readerMocks) jest.dontMock(specifier);
    readerMocks.clear();
  });
  async function importWithReader(
    createClient: jest.Mock,
    getRpcUrl: () => string = () => 'https://rpc.example',
    getFeeFaucetId: () => string | undefined = () => '0xfee',
    accountFromBech32: jest.Mock = fromBech32
  ) {
    // The real backoff curve with no jitter, on a test clock (as the sync-backoff tests drive it).
    const clock = { now: 0 };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    readerSpies.push(
      jest.spyOn(performance, 'now').mockImplementation(() => clock.now),
      jest.spyOn(Math, 'random').mockReturnValue(0),
      warn
    );
    readerDoMock('@miden-sdk/miden-sdk/lazy', () => ({
      NoteType: { Private: 0, Public: 1 },
      ...jest.requireActual('../../../../__mocks__/wasmMock.js'),
      NoteScript: {
        p2ide: () => ({ root: () => ({ toHex: () => P2IDE_ROOT }) }),
        feeSponsorship: () => ({ root: () => ({ toHex: () => '0xsponsorship' }) })
      },
      getWasmOrThrow: jest.fn(async () => ({
        AccountId: { fromBech32: accountFromBech32, fromHex: jest.fn() }
      })),
      WasmWebClient: { createClient }
    }));
    readerDoMock('lib/miden-chain/effective-endpoints', () => ({
      getEffectiveNetworkName: () => 'testnet',
      getEffectiveRpcUrl: () => getRpcUrl(),
      getEffectiveProverUrl: () => undefined,
      getEffectiveNoteTransportUrl: () => undefined,
      getEffectiveFeeFaucetId: () => getFeeFaucetId()
    }));
    readerDoMock('lib/miden/activity/connectivity-state', () => ({
      markConnectivityIssue: jest.fn(),
      clearConnectivityIssue: jest.fn()
    }));
    const { MidenClientInterface, useSdkRecoveryStore } = await import('./miden-client-interface');
    const { bumpWasmClientGeneration } = await import('./wasm-client-poison');
    const makeClient = (
      getSyncHeight: jest.Mock = jest.fn(async () => 10),
      overrides: Record<string, any> = {}
    ): MidenClientInterfaceType =>
      Reflect.apply(MidenClientInterface.fromClient, MidenClientInterface, [
        buildFakeMidenClient({ getSyncHeight, ...overrides }),
        'testnet'
      ]);
    return { makeClient, bumpWasmClientGeneration, useSdkRecoveryStore, clock, log: logSpy, warn };
  }
  const emptyReader = () => ({ getConsumableNotes: jest.fn(async () => []) });
  // Miden 0.17 P2IDE storage: [reclaimer.suffix, reclaimer.prefix, target.suffix, target.prefix, reclaim, timelock].
  const P2IDE_ROOT = '0xp2ide';
  const QUERIED = { prefix: 0x00000000abcdef01n, suffix: 0x2f1a3b4c5d6e0000n };
  const OTHER = { prefix: 0x00000000feedbeefn, suffix: 0x7c9d1e2f3a4b0000n };
  const queriedAccount = jest.fn(() => ({
    prefix: () => ({ asInt: () => QUERIED.prefix }),
    suffix: () => ({ asInt: () => QUERIED.suffix })
  }));
  const p2ideRecipient = (target: typeof QUERIED, reclaimHeight: bigint) => ({
    script: () => ({ root: () => ({ toHex: () => P2IDE_ROOT }) }),
    storage: () => ({
      items: () =>
        [QUERIED.suffix, QUERIED.prefix, target.suffix, target.prefix, reclaimHeight, 0n].map(value => ({
          asInt: () => value
        }))
    })
  });
  // The reader's own lines on a console spy: 'building' for its builds, 'build ' for how a build settled.
  const readerLines = (spy: jest.SpyInstance, kind: 'building' | 'build ') =>
    spy.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith(`[realm-reader] ${kind}`));

  it('filters notes gated beyond the sync height through ONE reader per realm, shared across interfaces', async () => {
    const currentlyConsumable = { id: 'currently-consumable' };
    const ungated = { id: 'ungated' };
    const futureGated = { id: 'future-gated' };
    const consumableRecord = (note: object, consumableAfterBlock: number | undefined) => ({
      inputNoteRecord: () => note,
      noteConsumability: () => [
        {
          consumptionStatus: () => ({
            consumableAfterBlock: () => consumableAfterBlock
          })
        }
      ]
    });
    const getConsumableNotes = jest.fn(async () => [
      consumableRecord(futureGated, 11),
      consumableRecord(currentlyConsumable, 10),
      consumableRecord(ungated, undefined)
    ]);
    const createClient = jest.fn(async () => ({ getConsumableNotes }));
    const { makeClient, log } = await importWithReader(createClient);

    const first = makeClient();
    await expect(first.getConsumableNotes('mtst1account')).resolves.toEqual([currentlyConsumable, ungated]);
    // An inline signed write replaces the interface, not the realm's reader (#868).
    first.free();
    const second = makeClient();
    await expect(second.getConsumableNotes('mtst1account')).resolves.toEqual([currentlyConsumable, ungated]);
    expect(createClient).toHaveBeenCalledTimes(1);
    // The trailing `false` is `useWorker` (the SDK's 6th positional parameter, which
    // defaults to TRUE). Only an MV3 service worker lacks `Worker`; the offscreen
    // document, mobile WebViews and the desktop webview would otherwise spawn a Web
    // Worker plus a second WASM instance for the reader.
    expect(createClient).toHaveBeenCalledWith(
      'https://rpc.example',
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      '0xfee'
    );
    expect(fromBech32).toHaveBeenCalledWith('mtst1account');
    expect(getConsumableNotes).toHaveBeenCalledWith({ accountId: 'mtst1account' });
    // One build line for the realm, however many interfaces read through it.
    const builds = readerLines(log, 'building');
    expect(builds).toHaveLength(1);
    expect(builds[0]).toContain('(first build)');
    expect(builds[0]).toContain(' at rpc.example');
    expect(builds[0]).not.toContain('strands');
  });

  it('builds the reader on the store the realm client opens (#2086)', async () => {
    const sdkStoreNameFor = jest.fn(async () => 'MidenClientDB_mcst');
    readerDoMock('./store-name', () => ({ sdkStoreNameFor }));
    const createClient = jest.fn(async () => emptyReader());
    const { makeClient } = await importWithReader(createClient);
    await makeClient().getConsumableNotes('mtst1account');
    expect(sdkStoreNameFor).toHaveBeenCalledWith('https://rpc.example');
    expect(createClient).toHaveBeenCalledWith(
      'https://rpc.example',
      undefined,
      undefined,
      'MidenClientDB_mcst',
      undefined,
      false,
      undefined,
      '0xfee'
    );
  });

  it('rebuilds the reader on the recovery store without terminating the old reader', async () => {
    let storeName: string | undefined = 'MidenClientDB_mcst';
    const pinSdkRecoveryStore = jest.fn(() => {
      storeName = undefined;
    });
    readerDoMock('./store-name', () => ({ sdkStoreNameFor: async () => storeName, pinSdkRecoveryStore }));
    const original = { ...emptyReader(), terminate: jest.fn() };
    const createClient = jest.fn(async (..._args: unknown[]) => emptyReader()).mockResolvedValueOnce(original);
    const { makeClient, useSdkRecoveryStore } = await importWithReader(createClient);
    await makeClient().getConsumableNotes('mtst1account');

    useSdkRecoveryStore('https://rpc.example', false);
    await makeClient().getConsumableNotes('mtst1account');

    expect(pinSdkRecoveryStore).toHaveBeenCalledWith('https://rpc.example', false);
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(createClient.mock.calls.map(args => args[3])).toEqual(['MidenClientDB_mcst', undefined]);
    expect(original.terminate).not.toHaveBeenCalled();
  });

  // The SDK's static P2IDE check reads an absent reclaim height as 0 and answers the reclaimer (usually the sender)
  // "consumable now" (0xMiden/protocol#3675), while the script refuses every non-target at a reclaim height of 0.
  it('drops a P2IDE this account can never consume, and keeps one it can', async () => {
    const consumableNow = (note: object) => ({
      inputNoteRecord: () => note,
      noteConsumability: () => [{ consumptionStatus: () => ({ consumableAfterBlock: () => undefined }) }]
    });
    const reclaimDisabled = { id: 'reclaim-disabled', details: () => ({ recipient: () => p2ideRecipient(OTHER, 0n) }) };
    const reclaimReached = { id: 'reclaim-reached', details: () => ({ recipient: () => p2ideRecipient(OTHER, 5n) }) };
    const ownTarget = { id: 'own-target', details: () => ({ recipient: () => p2ideRecipient(QUERIED, 0n) }) };
    const getConsumableNotes = jest.fn(async () => [
      consumableNow(reclaimDisabled),
      consumableNow(reclaimReached),
      consumableNow(ownTarget)
    ]);
    const { makeClient } = await importWithReader(
      jest.fn(async () => ({ getConsumableNotes })),
      undefined,
      undefined,
      queriedAccount
    );

    await expect(makeClient().getConsumableNotes('mtst1account')).resolves.toEqual([reclaimReached, ownTarget]);
    expect(queriedAccount).toHaveBeenCalledWith('mtst1account');
  });

  it('names the one account that can consume a stored reclaim-disabled P2IDE in its details', async () => {
    const stored = (id: string, target: typeof QUERIED, reclaimHeight: bigint) => ({
      id: () => ({ toString: () => id }),
      nullifier: () => `nullifier-${id}`,
      metadata: () => undefined,
      state: () => 0,
      details: () => ({
        assets: () => ({ fungibleAssets: () => [], nonFungibleAssets: () => [] }),
        recipient: () => p2ideRecipient(target, reclaimHeight)
      })
    });
    const { makeClient } = await importWithReader(jest.fn(async () => emptyReader()));
    const client = makeClient(undefined, {
      notes: { list: jest.fn(async () => [stored('reclaim-disabled', OTHER, 0n), stored('reclaim-set', OTHER, 9n)]) }
    });

    const [disabled, set] = await client.getInputNoteDetails();
    expect(disabled?.restriction).toEqual({ prefix: OTHER.prefix.toString(), suffix: OTHER.suffix.toString() });
    expect(set).toBeDefined();
    expect(set?.restriction).toBeUndefined();
  });

  it('rebuilds the reader after a client replacement, and only then', async () => {
    const createClient = jest.fn(async () => emptyReader());
    const { makeClient, bumpWasmClientGeneration, log } = await importWithReader(createClient);
    const client = makeClient();

    await client.getConsumableNotes('mtst1account');
    bumpWasmClientGeneration();
    await client.getConsumableNotes('mtst1account');
    expect(createClient).toHaveBeenCalledTimes(2);
    await client.getConsumableNotes('mtst1account');
    expect(createClient).toHaveBeenCalledTimes(2);
    const builds = readerLines(log, 'building');
    expect(builds).toHaveLength(2);
    expect(builds[0]).toContain('(first build)');
    expect(builds[1]).toContain('(client replaced)');
    expect(builds[1]).toContain('it strands the previous reader (generation ');
  });

  it('rebuilds the reader when the RPC endpoint changes without a client replacement', async () => {
    let rpcUrl = 'https://rpc-a.example';
    const createClient = jest.fn(async () => emptyReader());
    const { makeClient, bumpWasmClientGeneration, log } = await importWithReader(createClient, () => rpcUrl);
    const client = makeClient();

    await client.getConsumableNotes('mtst1account');
    // The offscreen document, mobile and desktop repoint without bumping the generation.
    rpcUrl = 'https://rpc-b.example';
    await client.getConsumableNotes('mtst1account');
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(createClient).toHaveBeenLastCalledWith(
      'https://rpc-b.example',
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      '0xfee'
    );
    const builds = readerLines(log, 'building');
    expect(builds).toHaveLength(2);
    expect(builds[1]).toContain('(endpoint changed)');
    expect(builds[1]).toContain(' at rpc-b.example');
    expect(builds[1]).toMatch(/it strands the previous reader \(generation \d+ at rpc-a\.example\)$/);
    // The SW's endpoint reload replaces the client and repoints it together: the line names both.
    bumpWasmClientGeneration();
    rpcUrl = 'https://rpc-c.example';
    await client.getConsumableNotes('mtst1account');
    expect(readerLines(log, 'building')[2]).toContain('(client replaced and endpoint changed)');
  });

  // An E2E-injected fee faucet or a developer override can change it under the same node (#1482).
  it('rebuilds the reader when the fee faucet changes with the same RPC URL', async () => {
    let feeFaucetId = '0xfee-a';
    const createClient = jest.fn(async () => emptyReader());
    const { makeClient, log } = await importWithReader(createClient, undefined, () => feeFaucetId);
    const client = makeClient();

    await client.getConsumableNotes('mtst1account');
    feeFaucetId = '0xfee-b';
    await client.getConsumableNotes('mtst1account');
    await client.getConsumableNotes('mtst1account');
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(createClient).toHaveBeenLastCalledWith(
      'https://rpc.example',
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      '0xfee-b'
    );
    expect(readerLines(log, 'building')[1]).toContain('(fee faucet changed)');
  });

  it('logs only the host of the endpoint, never its credentials, path or query', async () => {
    let rpcUrl = 'https://user:secret@rpc.example:8443/v1/node?key=secret';
    const createClient = jest.fn(async () => emptyReader());
    const { makeClient, log } = await importWithReader(createClient, () => rpcUrl);
    const client = makeClient();

    await client.getConsumableNotes('mtst1account');
    rpcUrl = 'not a url';
    await client.getConsumableNotes('mtst1account');
    const builds = readerLines(log, 'building');
    expect(builds).toHaveLength(2);
    expect(builds[0]).toContain(' at rpc.example:8443');
    expect(builds.join('\n')).not.toMatch(/secret|user|\/v1|key=/);
    expect(builds[1]).toContain(' at <unparsable endpoint>');
  });

  it('getConsumableNoteDtos applies the SAME reclaim gate, then reduces the survivors to DTOs', async () => {
    // Live-record-shaped survivors so the reducer can reach through them.
    const liveRecord = (id: string) => ({
      id: () => ({ toString: () => id }),
      nullifier: () => `null-${id}`,
      metadata: () => ({ sender: () => `sender-${id}`, noteType: () => 1 }),
      state: () => 2,
      details: () => ({
        assets: () => ({
          fungibleAssets: () => [{ faucetId: () => `faucet-${id}`, amount: () => ({ toString: () => '100' }) }],
          nonFungibleAssets: () => []
        })
      }),
      attachments: () => []
    });
    const consumableRecord = (note: object, consumableAfterBlock: number | undefined) => ({
      inputNoteRecord: () => note,
      noteConsumability: () => [{ consumptionStatus: () => ({ consumableAfterBlock: () => consumableAfterBlock }) }]
    });
    const kept = liveRecord('kept');
    const gated = liveRecord('gated');
    const getConsumableNotes = jest.fn(async () => [
      consumableRecord(gated, 11), // gated beyond sync height 10 → filtered
      consumableRecord(kept, 10) // 10 <= 10 → kept
    ]);
    const createClient = jest.fn(async () => ({ getConsumableNotes }));
    // The reducer bech32-encodes account ids; stub to a recognizable transform (registered before the import).
    readerDoMock('./helpers', () => ({
      ...jest.requireActual('./helpers'),
      getBech32AddressFromAccountId: (accountId: unknown) => `bech32(${String(accountId)})`
    }));
    const { makeClient } = await importWithReader(createClient);
    const client = makeClient();

    // Only the kept (non-gated) note survives, reduced to a full DTO.
    await expect(client.getConsumableNoteDtos('mtst1account')).resolves.toEqual([
      {
        noteId: 'kept',
        nullifier: 'null-kept',
        noteType: 1,
        senderAccountId: 'bech32(sender-kept)',
        state: 2,
        assets: [{ amount: '100', faucetId: 'bech32(faucet-kept)' }],
        swapAttachment: null,
        // The fixture record has no readable script.
        standardPayment: false
      }
    ]);
  });

  // An evicted consumability read must neither reach the realm reader nor list through one
  // it acquired across a parking build (F-022, F-024). `evicted` stands in for the hold
  // passing to a successor; assertLive throws once it is set, as the callers' checks do.
  const evictable = () => {
    const state = { evicted: false };
    const assertLive = jest.fn(() => {
      if (state.evicted) throw new Error('hold evicted');
    });
    return { state, assertLive };
  };

  it('does not reach the reader when the hold is evicted during the height read', async () => {
    const createClient = jest.fn(async () => emptyReader());
    const { makeClient } = await importWithReader(createClient);
    const { state, assertLive } = evictable();
    const getSyncHeight = jest.fn(async () => {
      state.evicted = true;
      return 10;
    });

    await expect(makeClient(getSyncHeight).getConsumableNoteDtos('mtst1account', assertLive)).rejects.toThrow(
      'hold evicted'
    );
    expect(getSyncHeight).toHaveBeenCalledTimes(1);
    expect(createClient).not.toHaveBeenCalled();
    expect(assertLive.mock.calls).toEqual([['after the sync-height read']]);
  });

  it('does not list through a reader whose build outlived the hold', async () => {
    const { state, assertLive } = evictable();
    const reader = emptyReader();
    const createClient = jest.fn(async () => {
      state.evicted = true; // the first build parks on a genesis fetch; the watchdog fires meanwhile
      return reader;
    });
    const { makeClient } = await importWithReader(createClient);

    await expect(makeClient().getConsumableNoteDtos('mtst1account', assertLive)).rejects.toThrow('hold evicted');
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(reader.getConsumableNotes).not.toHaveBeenCalled();
    expect(assertLive.mock.calls).toEqual([['after the sync-height read'], ['after the reader build']]);
  });

  it('stops before the second height read when the hold is evicted during the listing', async () => {
    const { state, assertLive } = evictable();
    const createClient = jest.fn(async () => ({
      getConsumableNotes: jest.fn(async () => {
        state.evicted = true;
        return [];
      })
    }));
    const { makeClient } = await importWithReader(createClient);
    const getSyncHeight = jest.fn(async () => 10);

    await expect(makeClient(getSyncHeight).getConsumableNoteDtos('mtst1account', assertLive)).rejects.toThrow(
      'hold evicted'
    );
    expect(getSyncHeight).toHaveBeenCalledTimes(1);
    // Each check names the await it follows, so the eviction message says which one parked.
    expect(assertLive.mock.calls).toEqual([
      ['after the sync-height read'],
      ['after the reader build'],
      ['after the listing']
    ]);
  });

  it('backs off a failed reader build instead of rebuilding on every read', async () => {
    const failure = new DOMException(
      'Unable to open database file at /private/0xfeed for balance 12.5',
      'UnknownError'
    );
    const createClient = jest
      .fn()
      .mockRejectedValueOnce(failure)
      .mockImplementation(async () => emptyReader());
    const { makeClient, clock, log, warn } = await importWithReader(createClient);
    const client = makeClient();

    await expect(client.getConsumableNotes('mtst1account')).rejects.toBe(failure);
    const { snapshotCrashDiagnostics } = await import('lib/telemetry/crash-diagnostics');
    expect(snapshotCrashDiagnostics(failure)).toMatchObject({
      operation: 'sdk_initialize',
      stage: 'client_create',
      workerMode: 'disabled',
      clientRole: 'realm_reader'
    });
    expect(JSON.stringify(snapshotCrashDiagnostics(failure))).not.toMatch(/0xfeed|private|12\.5/);
    // A failed build may have stranded its store connection, so inside the window there is no new build.
    clock.now += 29_999;
    await expect(client.getConsumableNotes('mtst1account')).rejects.toBe(failure);
    expect(createClient).toHaveBeenCalledTimes(1);
    clock.now += 1;
    await expect(client.getConsumableNotes('mtst1account')).resolves.toEqual([]);
    expect(createClient).toHaveBeenCalledTimes(2);
    // One warn for the failed build, naming its window and carrying the error; the read served from the window adds
    // none. The build that ended the window says why it ran, and that it ended the streak.
    expect(readerLines(warn, 'build ')).toEqual([expect.stringContaining('failed (1 in a row) - next build in 30s')]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[realm-reader]'), failure);
    const builds = readerLines(log, 'building');
    expect(builds).toHaveLength(2);
    expect(builds[1]).toContain('(backoff window ended)');
    // The build it replaces had failed, so there was no reader to strand.
    expect(builds[1]).toContain(' - replacing the previous build (generation ');
    expect(builds[1]).not.toContain('strands');
    expect(readerLines(log, 'build ')).toEqual([expect.stringContaining('succeeded (failed builds before it: 1)')]);
  });

  it('lengthens the backoff on consecutive failures up to the sync breaker cap', async () => {
    const createClient = jest.fn(async () => {
      throw new Error('rpc down');
    });
    const { makeClient, clock, warn } = await importWithReader(createClient);
    const client = makeClient();

    // The breaker's curve for an ordinary failure: doubling to the 5 min cap, which then repeats. Never the 30 min
    // fuse, which is for a call that never answered.
    const windows = [30_000, 60_000, 120_000, 240_000, 300_000, 300_000];
    for (const [index, windowMs] of windows.entries()) {
      await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
      expect(createClient).toHaveBeenCalledTimes(index + 1);
      clock.now += windowMs - 1;
      await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
      expect(createClient).toHaveBeenCalledTimes(index + 1);
      clock.now += 1;
    }
    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
    expect(createClient).toHaveBeenCalledTimes(windows.length + 1);
    expect(readerLines(warn, 'build ')).toEqual(
      [...windows, 300_000].map((windowMs, index) =>
        expect.stringContaining(`failed (${index + 1} in a row) - next build in ${windowMs / 1000}s`)
      )
    );
  });

  it('builds at once after a client replacement or a repoint, even inside the backoff', async () => {
    let rpcUrl = 'https://rpc-a.example';
    const createClient = jest
      .fn()
      .mockRejectedValueOnce(new Error('rpc down'))
      .mockRejectedValueOnce(new Error('rpc down'))
      .mockImplementation(async () => emptyReader());
    const { makeClient, bumpWasmClientGeneration } = await importWithReader(createClient, () => rpcUrl);
    const client = makeClient();

    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
    bumpWasmClientGeneration();
    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
    expect(createClient).toHaveBeenCalledTimes(2);
    rpcUrl = 'https://rpc-b.example';
    await expect(client.getConsumableNotes('mtst1account')).resolves.toEqual([]);
    expect(createClient).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['a client replacement', 'generation'],
    ['a repoint', 'url']
  ])('a failure after %s starts from the first backoff window', async (_label, change) => {
    let rpcUrl = 'https://rpc-a.example';
    const createClient = jest.fn(async () => {
      throw new Error('rpc down');
    });
    const { makeClient, clock, bumpWasmClientGeneration } = await importWithReader(createClient, () => rpcUrl);
    const client = makeClient();

    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
    clock.now += 29_999;
    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
    expect(createClient).toHaveBeenCalledTimes(1);
    clock.now += 1;
    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
    if (change === 'generation') bumpWasmClientGeneration();
    else rpcUrl = 'https://rpc-b.example';
    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
    expect(createClient).toHaveBeenCalledTimes(3);
    // The new key's first window is 30 s; carrying the old key's count over would make it 120 s.
    clock.now += 29_999;
    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
    expect(createClient).toHaveBeenCalledTimes(3);
    clock.now += 1;
    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
    expect(createClient).toHaveBeenCalledTimes(4);
  });

  it('a build for another key retires the old backoff, so a repoint back builds at once', async () => {
    let rpcUrl = 'https://rpc-a.example';
    const createClient = jest
      .fn()
      .mockRejectedValueOnce(new Error('rpc down'))
      .mockImplementation(async () => emptyReader());
    const { makeClient } = await importWithReader(createClient, () => rpcUrl);
    const client = makeClient();

    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
    rpcUrl = 'https://rpc-b.example';
    await expect(client.getConsumableNotes('mtst1account')).resolves.toEqual([]);
    rpcUrl = 'https://rpc-a.example';
    await expect(client.getConsumableNotes('mtst1account')).resolves.toEqual([]);
    expect(createClient).toHaveBeenCalledTimes(3);
  });

  it('a key that comes back after another starts from the first window, whatever its old entry counted (A -> B -> A)', async () => {
    let rpcUrl = 'https://rpc-a.example';
    const createClient = jest
      .fn()
      .mockRejectedValueOnce(new Error('rpc down')) // A: first failure
      .mockImplementationOnce(async () => emptyReader()) // A: success after the window
      .mockImplementationOnce(async () => emptyReader()) // B: success
      .mockRejectedValueOnce(new Error('rpc down')) // A again: must count as a first failure
      .mockImplementation(async () => emptyReader());
    const { makeClient, clock } = await importWithReader(createClient, () => rpcUrl);
    const client = makeClient();

    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
    clock.now += 29_999;
    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
    expect(createClient).toHaveBeenCalledTimes(1);
    clock.now += 1;
    await expect(client.getConsumableNotes('mtst1account')).resolves.toEqual([]);
    rpcUrl = 'https://rpc-b.example';
    await expect(client.getConsumableNotes('mtst1account')).resolves.toEqual([]);
    rpcUrl = 'https://rpc-a.example';
    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
    expect(createClient).toHaveBeenCalledTimes(4);
    // First window again (30 s). The successful A entry still counts its one failure (a success resets nothing), so
    // a count carried across the keys would make this window 60 s.
    clock.now += 29_999;
    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
    expect(createClient).toHaveBeenCalledTimes(4);
    clock.now += 1;
    await expect(client.getConsumableNotes('mtst1account')).resolves.toEqual([]);
    expect(createClient).toHaveBeenCalledTimes(5);
  });

  const deferredCreateClient = () => {
    const builds: { resolve: (reader: unknown) => void; reject: (error: Error) => void }[] = [];
    const createClient = jest.fn(
      () =>
        new Promise((resolve, reject) => {
          builds.push({ resolve, reject });
        })
    );
    const build = (index: number) => {
      const handle = builds[index];
      if (!handle) throw new Error(`build #${index + 1} never started`);
      return handle;
    };
    const waitForBuilds = async (count: number) => {
      for (let i = 0; i < 50 && createClient.mock.calls.length < count; i++) {
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      expect(createClient).toHaveBeenCalledTimes(count);
    };
    return { createClient, build, waitForBuilds };
  };

  it.each([
    ['rejects', (settle: { reject: (error: Error) => void }) => settle.reject(new Error('stale build failed'))],
    ['resolves', (settle: { resolve: (reader: unknown) => void }) => settle.resolve(emptyReader())]
  ])('a stale build that %s late cannot touch the backoff of the build that replaced it', async (how, settleStale) => {
    const { createClient, build, waitForBuilds } = deferredCreateClient();
    const { makeClient, bumpWasmClientGeneration, clock, log, warn } = await importWithReader(createClient);
    const client = makeClient();

    // Read #1 must reach the reader before the bump, or both reads share one build.
    const first = client.getConsumableNotes('mtst1account').catch(() => undefined);
    await waitForBuilds(1);
    bumpWasmClientGeneration();
    const second = client.getConsumableNotes('mtst1account');
    await waitForBuilds(2);
    build(1).reject(new Error('current build failed'));
    await expect(second).rejects.toThrow('current build failed');
    // The stale build settles later, so a window it cleared, re-armed or stretched would differ from the current
    // build's own.
    clock.now += 10_000;
    settleStale(build(0));
    await first;

    // The current build's own first window (30 s from its own failure) ends exactly on time.
    clock.now += 19_999;
    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('current build failed');
    expect(createClient).toHaveBeenCalledTimes(2);
    clock.now += 1;
    const third = client.getConsumableNotes('mtst1account');
    await waitForBuilds(3);
    // And its count stayed its own: build three is its SECOND failure, so the next window is 60 s. A stale settle
    // that bumped the count would make it 120 s, and one that zeroed it 30 s.
    build(2).reject(new Error('third build failed'));
    await expect(third).rejects.toThrow('third build failed');
    clock.now += 59_999;
    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('third build failed');
    expect(createClient).toHaveBeenCalledTimes(3);
    clock.now += 1;
    void client.getConsumableNotes('mtst1account').catch(() => undefined);
    await waitForBuilds(4);
    // Only the build that governs its key names a window; the stale one, if it fails, says it no longer governs.
    const failures = readerLines(warn, 'build ');
    expect(failures.filter(line => line.includes('next build in'))).toEqual([
      expect.stringContaining('failed (1 in a row) - next build in 30s'),
      expect.stringContaining('failed (2 in a row) - next build in 60s')
    ]);
    expect(failures.filter(line => line.includes('moved on'))).toHaveLength(how === 'rejects' ? 1 : 0);
    // No build here succeeded after failing, so no line claims a streak ended.
    expect(readerLines(log, 'build ')).toEqual([]);
  });

  it('a failed build backs off from its own failure, not from the read that started it', async () => {
    const { createClient, build, waitForBuilds } = deferredCreateClient();
    const { makeClient, clock } = await importWithReader(createClient);
    const client = makeClient();

    const first = client.getConsumableNotes('mtst1account');
    await waitForBuilds(1);
    // The build parks past its whole first window (a slow genesis fetch) before it fails.
    clock.now += 45_000;
    build(0).reject(new Error('rpc down'));
    await expect(first).rejects.toThrow('rpc down');
    clock.now += 29_999;
    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('rpc down');
    expect(createClient).toHaveBeenCalledTimes(1);
    clock.now += 1;
    void client.getConsumableNotes('mtst1account').catch(() => undefined);
    await waitForBuilds(2);
  });

  it('a build that fails after a client replacement backs off only its own generation', async () => {
    const { createClient, build, waitForBuilds } = deferredCreateClient();
    const { makeClient, bumpWasmClientGeneration, warn } = await importWithReader(createClient);
    const client = makeClient();

    const first = client.getConsumableNotes('mtst1account');
    await waitForBuilds(1);
    // The watchdog evicts the hold mid-build: the generation moves on before the build settles, and nothing
    // looks the reader up in between, so the failed build is still the one in the slot.
    bumpWasmClientGeneration();
    build(0).reject(new Error('stale build failed'));
    await expect(first).rejects.toThrow('stale build failed');
    // Its key moved while it was pending, so it names no window: the next read builds at once.
    expect(readerLines(warn, 'build ')).toEqual([expect.stringContaining('failed after the reader moved on')]);

    const second = client.getConsumableNotes('mtst1account');
    await waitForBuilds(2);
    build(1).resolve(emptyReader());
    await expect(second).resolves.toEqual([]);
  });

  it('a build whose URL moved while it was pending backs off only its own URL', async () => {
    let rpcUrl = 'https://rpc-a.example';
    const { createClient, build, waitForBuilds } = deferredCreateClient();
    const { makeClient, warn } = await importWithReader(createClient, () => rpcUrl);
    const client = makeClient();

    const first = client.getConsumableNotes('mtst1account');
    await waitForBuilds(1);
    rpcUrl = 'https://rpc-b.example';
    build(0).reject(new Error('stale build failed'));
    await expect(first).rejects.toThrow('stale build failed');
    // Its key moved while it was pending, so it names no window: the next read builds at once.
    expect(readerLines(warn, 'build ')).toEqual([expect.stringContaining('failed after the reader moved on')]);

    const second = client.getConsumableNotes('mtst1account');
    await waitForBuilds(2);
    build(1).resolve(emptyReader());
    await expect(second).resolves.toEqual([]);
  });

  it('a build whose fee faucet moved while it was pending backs off only its own key', async () => {
    let feeFaucetId = '0xfee-a';
    const { createClient, build, waitForBuilds } = deferredCreateClient();
    const { makeClient, warn } = await importWithReader(createClient, undefined, () => feeFaucetId);
    const client = makeClient();

    const first = client.getConsumableNotes('mtst1account');
    await waitForBuilds(1);
    feeFaucetId = '0xfee-b';
    build(0).reject(new Error('stale build failed'));
    await expect(first).rejects.toThrow('stale build failed');
    expect(readerLines(warn, 'build ')).toEqual([expect.stringContaining('failed after the reader moved on')]);

    const second = client.getConsumableNotes('mtst1account');
    await waitForBuilds(2);
    build(1).resolve(emptyReader());
    await expect(second).resolves.toEqual([]);
  });

  it('a build whose URL moved away and back before any read keeps its own window', async () => {
    let rpcUrl = 'https://rpc-a.example';
    const { createClient, build, waitForBuilds } = deferredCreateClient();
    const { makeClient, clock } = await importWithReader(createClient, () => rpcUrl);
    const client = makeClient();

    const first = client.getConsumableNotes('mtst1account');
    await waitForBuilds(1);
    rpcUrl = 'https://rpc-b.example';
    build(0).reject(new Error('stale build failed'));
    await expect(first).rejects.toThrow('stale build failed');
    // Back on its own URL before any read: the failed build is its key's entry again, so its own window applies. A
    // build that skipped the stamp here would serve its rejection forever.
    rpcUrl = 'https://rpc-a.example';
    clock.now += 29_999;
    await expect(client.getConsumableNotes('mtst1account')).rejects.toThrow('stale build failed');
    expect(createClient).toHaveBeenCalledTimes(1);
    clock.now += 1;
    void client.getConsumableNotes('mtst1account').catch(() => undefined);
    await waitForBuilds(2);
  });

  it('shares one reader build between concurrent first reads', async () => {
    const createClient = jest.fn(async () => emptyReader());
    const { makeClient } = await importWithReader(createClient);
    const client = makeClient();

    await Promise.all([client.getConsumableNotes('mtst1account'), client.getConsumableNotes('mtst1account')]);
    expect(createClient).toHaveBeenCalledTimes(1);
  });

  it('a stale build failure leaves a healthy replacement reader in place, with no window and no rebuild', async () => {
    const { createClient, build, waitForBuilds } = deferredCreateClient();
    const { makeClient, bumpWasmClientGeneration, clock, warn } = await importWithReader(createClient);
    const client = makeClient();

    // Wait for read #1 to reach the reader (past its own awaits) before the bump, or
    // both reads would share one new-generation build and prove nothing.
    const first = client.getConsumableNotes('mtst1account');
    await waitForBuilds(1);
    bumpWasmClientGeneration();
    const second = client.getConsumableNotes('mtst1account');
    await waitForBuilds(2);
    build(1).resolve(emptyReader());
    await expect(second).resolves.toEqual([]);
    build(0).reject(new Error('stale build failed'));
    await expect(first).rejects.toThrow('stale build failed');

    await expect(client.getConsumableNotes('mtst1account')).resolves.toEqual([]);
    expect(createClient).toHaveBeenCalledTimes(2);
    // A built reader is never rebuilt for its own key. Had the stale failure stamped it, it would carry a 30 s
    // window and be rebuilt (the old one stranded) once that passed. waitForBuilds exits early once the count is
    // reached, so flush explicitly before checking that no third build started.
    clock.now += 30_000;
    const later = client.getConsumableNotes('mtst1account');
    for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0));
    expect(createClient).toHaveBeenCalledTimes(2);
    await expect(later).resolves.toEqual([]);
    expect(readerLines(warn, 'build ')).toEqual([expect.stringContaining('failed after the reader moved on')]);
  });

  // Last on purpose: it proves the reader block above left no module mock registered behind it.
  it('leaves no reader-block module mock behind for the tests that follow', async () => {
    // Each check tells a reader-block double from the base module this spec otherwise gets.
    const lazy = await import('@miden-sdk/miden-sdk/lazy');
    expect('WasmWebClient' in lazy).toBe(false); // the base is __mocks__/wasmMock.js
    const endpoints = await import('lib/miden-chain/effective-endpoints');
    expect('loadEndpointOverrides' in endpoints).toBe(true);
    const connectivity = await import('lib/miden/activity/connectivity-state');
    expect('getConnectivityState' in connectivity).toBe(true);
    const helpers = await import('./helpers');
    let bech32: unknown;
    try {
      bech32 = Reflect.apply(helpers.getBech32AddressFromAccountId, undefined, ['x']);
    } catch {
      bech32 = undefined;
    }
    expect(bech32).not.toBe('bech32(x)');
    // And no spy the block installs outlives its test (console.log is spied file-wide, so it is not one of them).
    expect(jest.isMockFunction(performance.now)).toBe(false);
    expect(jest.isMockFunction(Math.random)).toBe(false);
    expect(jest.isMockFunction(console.warn)).toBe(false);
  });

  it('buildClaimPacketCreateRequest reads sync height and delegates to buildCreateRedPacketRequest', async () => {
    const buildCreate = jest.fn(async (params: any) => ({
      requestBytes: new Uint8Array([9, 8, 7]),
      approvedOutputNoteIds: ['0xn0'],
      packetRecord: {
        packId: 'pack-iface',
        createdAtBlock: params.createdAtBlock,
        reclaimHeight: params.reclaimHeight
      },
      secretBundle: { packId: 'pack-iface' },
      shareUrls: ['https://bread.miden.xyz/claim#v=1&p=iface']
    }));

    await jest.isolateModulesAsync(async () => {
      jest.doMock('lib/miden/claim-links/lifecycle', () => ({
        buildConsumeClaimRequestFromLink: jest.fn(),
        buildCreateRedPacketRequest: buildCreate
      }));
      const { MidenClientInterface } = await import('./miden-client-interface');
      const fake = buildFakeMidenClient({ getSyncHeight: jest.fn(async () => 400) });
      const client = await MidenClientInterface.fromClient(fake as any, 'testnet');
      const res = await client.buildClaimPacketCreateRequest({
        accountId: 'acc-1',
        faucetId: '0xf1',
        totalAmount: '500',
        feeDustFaucetId: '0xdust',
        feeDustPerSlot: '250',
        slotCount: 2,
        distribution: 'equal',
        mode: 'group',
        network: 'testnet',
        blocksUntilExpiry: 120
      });
      expect(res.requestBytes).toEqual(new Uint8Array([9, 8, 7]));
      expect(buildCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          createdAtBlock: 400,
          reclaimHeight: 520,
          totalAmount: 500n,
          feeDustPerSlot: 250n
        })
      );
      expect(buildCreate.mock.calls[0]?.[0]).not.toHaveProperty('baseUrl');
    });
  });

  it('buildClaimPacketConsumeRequest frees temporary RpcClient on failure and rethrows WASM traps from notes.get', async () => {
    const freeRpc = jest.fn();
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
        ...jest.requireActual('@miden-sdk/miden-sdk/lazy'),
        RpcClient: jest.fn(() => ({ free: freeRpc })),
        Endpoint: jest.fn((url: string) => ({ url }))
      }));
      jest.doMock('lib/miden/claim-links/transport', () => ({
        reconstructPacketSlotForReclaim: jest.fn(async () => ({ noteId: '0xn0' })),
        importReconstructedPacketNote: jest.fn(async () => {
          throw new Error('rpc import failed');
        })
      }));
      jest.doMock('lib/miden/claim-links/lifecycle', () => ({
        buildConsumeClaimRequestFromLink: jest.fn(),
        buildCreateRedPacketRequest: jest.fn()
      }));

      const { MidenClientInterface } = await import('./miden-client-interface');
      const fake = buildFakeMidenClient({
        notes: { get: jest.fn(async () => null) }
      });
      const client = await MidenClientInterface.fromClient(fake as any, 'testnet');
      await expect(
        client.buildClaimPacketConsumeRequest(
          'acc-1',
          [
            {
              packId: 'p1',
              slotIndex: 0,
              noteId: '0xn0',
              faucetId: '0xf1',
              amount: '10',
              senderAccountId: '0xs1',
              serialHex: '0x01',
              digestHex: '0x02',
              tag: 1,
              createdAtBlock: 10,
              reclaimHeight: 100
            }
          ],
          new Uint8Array(32).fill(1)
        )
      ).rejects.toThrow('rpc import failed');
      expect(freeRpc).toHaveBeenCalledTimes(1);

      const trapClient = await MidenClientInterface.fromClient(
        buildFakeMidenClient({
          notes: {
            get: jest.fn(async () => {
              throw new WebAssembly.RuntimeError('unreachable');
            })
          }
        }) as any,
        'testnet'
      );
      await expect(
        trapClient.buildClaimPacketConsumeRequest(
          'acc-1',
          [
            {
              packId: 'p1',
              slotIndex: 0,
              noteId: '0xn0',
              faucetId: '0xf1',
              amount: '10',
              senderAccountId: '0xs1',
              serialHex: '0x01',
              digestHex: '0x02',
              tag: 1,
              createdAtBlock: 10,
              reclaimHeight: 100
            }
          ],
          new Uint8Array(32).fill(1)
        )
      ).rejects.toThrow(WebAssembly.RuntimeError);
      expect(freeRpc).toHaveBeenCalledTimes(2);

      freeRpc.mockImplementationOnce(() => {
        throw new Error('rpc free trap');
      });
      await expect(
        trapClient.buildClaimPacketConsumeRequest(
          'acc-1',
          [
            {
              packId: 'p1',
              slotIndex: 0,
              noteId: '0xn0',
              faucetId: '0xf1',
              amount: '10',
              senderAccountId: '0xs1',
              serialHex: '0x01',
              digestHex: '0x02',
              tag: 1,
              createdAtBlock: 10,
              reclaimHeight: 100
            }
          ],
          new Uint8Array(32).fill(1)
        )
      ).rejects.toThrow(WebAssembly.RuntimeError);
      expect(freeRpc).toHaveBeenCalledTimes(3);
    });
  });
});

// Vault arithmetic has its own SDK-read regressions; these fixtures isolate staged proof routing.
jest.mock('lib/miden/swap/balance', () => ({
  getSwapFeeContextSync: jest.fn(() => ({})),
  assertSwapAccountBalance: jest.fn()
}));
