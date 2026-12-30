import { Note, RpcClient } from '@miden-sdk/miden-sdk/lazy';

import { initiateBridgedSendTransaction } from 'lib/miden/transaction/initiate';
import { getNativeAssetId } from 'lib/miden-chain/native-asset';

import { initiateUsdcxBurn, readUsdcxMinimumBurn } from './burn';
import { validateUsdcxWithdrawal } from './withdrawal';

jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () =>
    jest
      .requireActual<typeof import('lib/remote-config/testing/fixture')>('lib/remote-config/testing/fixture')
      .testBridgeSnapshot()
}));

const mockGetAccountProof = jest.fn();
const mockFree = jest.fn();
let mockSourceScope = 'rpc-a|testnet';
let mockNativeVerified = true;
// The own notes the built request reports creating: the one burn note, unless a test says otherwise.
const mockOwnNotes = jest.fn((): { id: () => { toString: () => string } }[] => [
  { id: () => ({ toString: () => 'burn-note-id' }) }
]);
// Enough of the SDK for `buildUsdcxBurnRequest` to assemble a request out of stand-ins.
jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  const felts = { toFelts: () => [] };
  const builder = {
    withOwnOutputNotes: () => builder,
    withFeeConversionSalt: () => builder,
    build: () => ({ serialize: () => new Uint8Array([1]), expectedOutputOwnNotes: () => mockOwnNotes() })
  };
  return {
    Endpoint: jest.fn((url: string) => ({ endpoint: url })),
    NoteScript: { burn: () => ({ root: () => 'burn-root' }) },
    RpcClient: jest.fn(() => ({ getAccountProof: mockGetAccountProof, free: mockFree })),
    FeltArray: jest.fn(),
    FungibleAsset: jest.fn(() => ({ vaultKey: () => felts, intoWord: () => felts })),
    NetworkAccountTarget: jest.fn(() => ({ toAttachment: () => ({}) })),
    Note: { withAttachments: jest.fn(() => ({ id: () => ({ toString: () => 'burn-note-id' }) })) },
    NoteArray: jest.fn(),
    NoteAssets: jest.fn(),
    NoteAttachment: { fromWords: () => ({}) },
    NoteAttachmentScheme: jest.fn(),
    NoteExecutionHint: { always: () => ({}) },
    NoteMetadata: jest.fn(),
    NoteRecipient: { fromScript: () => ({}) },
    NoteStorage: jest.fn(),
    NoteTag: jest.fn(),
    NoteType: { Public: 1 },
    TransactionRequestBuilder: jest.fn(() => builder),
    Word: jest.fn()
  };
});
jest.mock('lib/miden/sdk/helpers', () => ({
  accountRefToSdk: (ref: string) => ref,
  getBech32AddressFromAccountId: () => 'mtst1usdcxfaucet',
  randomFeeSalt: () => ({})
}));
jest.mock('lib/miden/transaction/initiate', () => ({ initiateBridgedSendTransaction: jest.fn() }));
let mockRpcUrl = 'https://rpc.example';
jest.mock('lib/miden-chain/constants', () => ({ getRpcEndpoint: () => ({ endpoint: mockRpcUrl }) }));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual<typeof import('lib/miden-chain/effective-endpoints')>('lib/miden-chain/effective-endpoints'),
  getEffectiveRpcUrl: () => mockRpcUrl
}));
jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetId: jest.fn(),
  getNativeAssetIdSync: () => 'mtst1usdcxfaucet',
  getSdkSyncedNativeAssetIdSync: () => (mockNativeVerified ? 'mtst1usdcxfaucet' : null),
  cacheScope: () => mockSourceScope
}));
jest.mock('./withdrawal', () => ({
  ...jest.requireActual<typeof import('./withdrawal')>('./withdrawal'),
  requireUsdcxFaucetId: () => 'usdcx-faucet',
  validateUsdcxWithdrawal: jest.fn()
}));

const proof = (minimum?: bigint) => ({
  getStorageSlotValue: (slot: string) =>
    minimum !== undefined && slot.endsWith('min_burn_amount')
      ? { toFelts: () => [{ asInt: () => minimum }] }
      : undefined
});

beforeEach(() => {
  mockSourceScope = 'rpc-a|testnet';
  mockNativeVerified = true;
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('readUsdcxMinimumBurn', () => {
  it("takes the faucet's minimum when it is larger than 1 USDCx, through its own RPC client", async () => {
    mockGetAccountProof.mockResolvedValueOnce(proof(7_000_000n));
    await expect(readUsdcxMinimumBurn()).resolves.toBe(7_000_000n);
    expect(mockGetAccountProof).toHaveBeenCalledWith('usdcx-faucet');
    expect(mockFree).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a smaller faucet minimum', proof(500_000n)],
    ['no faucet minimum', proof()]
  ])('keeps 1 USDCx for %s', async (_, answer) => {
    mockGetAccountProof.mockResolvedValueOnce(answer);
    await expect(readUsdcxMinimumBurn()).resolves.toBe(1_000_000n);
  });

  it('keeps 1 USDCx when the read fails', async () => {
    mockGetAccountProof.mockRejectedValue(new Error('node down'));
    await expect(readUsdcxMinimumBurn()).resolves.toBe(1_000_000n);
  });

  // A node that accepts the connection and never answers must not hold the burn forever.
  it('keeps 1 USDCx when the read never answers, after one retry', async () => {
    jest.useFakeTimers();
    try {
      mockGetAccountProof.mockReturnValue(new Promise(() => {}));
      const outcome = readUsdcxMinimumBurn();
      await jest.advanceTimersByTimeAsync(30_000);
      await expect(outcome).resolves.toBe(1_000_000n);
      expect(mockGetAccountProof).toHaveBeenCalledTimes(2);
      expect(mockFree).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects with signal.reason before allocating an RpcClient when already aborted', async () => {
    const controller = new AbortController();
    const reason = new Error('pre-aborted');
    controller.abort(reason);
    await expect(readUsdcxMinimumBurn({ signal: controller.signal })).rejects.toBe(reason);
    expect(RpcClient).not.toHaveBeenCalled();
    expect(mockGetAccountProof).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('skips retry and propagates signal.reason when aborted on failure', async () => {
    const controller = new AbortController();
    const reason = new Error('abort after first failure');
    mockGetAccountProof.mockImplementationOnce(async () => {
      controller.abort(reason);
      throw new Error('node down');
    });
    await expect(readUsdcxMinimumBurn({ signal: controller.signal })).rejects.toBe(reason);
    // Flush the 4-microtask rejection unwind so a broken waiters guard would have triggered retry.
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(RpcClient).toHaveBeenCalledTimes(1);
    expect(mockGetAccountProof).toHaveBeenCalledTimes(1);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('aborts a pending read immediately without retrying or allocating a second RpcClient', async () => {
    const controller = new AbortController();
    const reason = new Error('abort in flight');
    let rejectProof!: (err: unknown) => void;
    mockGetAccountProof.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectProof = reject;
        })
    );
    const pending = readUsdcxMinimumBurn({ signal: controller.signal });
    await Promise.resolve();
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    rejectProof(new Error('late failure'));
    // Flush the 4-microtask rejection unwind so a broken waiters guard would have triggered retry.
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(RpcClient).toHaveBeenCalledTimes(1);
    expect(mockGetAccountProof).toHaveBeenCalledTimes(1);
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe('initiateUsdcxBurn', () => {
  const args = {
    senderPublicKey: 'mtst1sender',
    faucetId: 'usdcx-faucet',
    amount: 10_000_000n,
    destinationAddress: '0x1111111111111111111111111111111111111111',
    destinationChainId: 5042002,
    networkFeeBudget: {
      faucetId: 'mtst1usdcxfaucet',
      maxAmount: '300',
      scope: '0eab4363008ac48565a556005f9429c4a85838ec79dc00c463d15dcbb4c14c5c'
    }
  };

  beforeEach(() => {
    mockGetAccountProof.mockResolvedValue(proof(1_000_000n));
    jest.mocked(initiateBridgedSendTransaction).mockResolvedValue('burn-row');
  });

  it("validates the burn against the faucet's minimum when it is larger", async () => {
    mockGetAccountProof.mockResolvedValue(proof(20_000_000n));
    await initiateUsdcxBurn(args);
    expect(validateUsdcxWithdrawal).toHaveBeenCalledWith('usdcx-faucet', 5042002, 10_000_000n, 20_000_000n);
  });

  it('does not build a burn below 5 USDCx if the faucet minimum read fails', async () => {
    mockGetAccountProof.mockRejectedValue(new Error('node down'));

    await expect(initiateUsdcxBurn({ ...args, amount: 1_000_000n })).rejects.toThrow('usdcxBurnMinimumUnavailable');
    expect(Note.withAttachments).not.toHaveBeenCalled();
    expect(initiateBridgedSendTransaction).not.toHaveBeenCalled();
  });

  it('does not build a burn below 5 USDCx if the proof has no minimum slot', async () => {
    mockGetAccountProof.mockResolvedValue(proof());

    await expect(initiateUsdcxBurn({ ...args, amount: 4_999_999n })).rejects.toThrow('usdcxBurnMinimumUnavailable');
    expect(Note.withAttachments).not.toHaveBeenCalled();
    expect(initiateBridgedSendTransaction).not.toHaveBeenCalled();
  });

  it('keeps the submission fallback for a burn of 5 USDCx', async () => {
    mockGetAccountProof.mockResolvedValue(proof());

    await expect(initiateUsdcxBurn({ ...args, amount: 5_000_000n })).resolves.toBe('burn-row');
  });

  it('saves the burn note and its network for the public withdrawal lookup', async () => {
    await expect(initiateUsdcxBurn(args)).resolves.toBe('burn-row');

    expect(jest.mocked(initiateBridgedSendTransaction).mock.calls[0]?.[12]).toEqual({
      noteId: 'burn-note-id',
      sourceNetwork: 'testnet',
      destinationDomain: 26,
      networkFeeBudget: args.networkFeeBudget,
      phase: 'pending'
    });
  });

  it.each(['', '-1', '0002'])('queues no row for malformed reviewed cap %s', async maxAmount => {
    await expect(
      initiateUsdcxBurn({
        ...args,
        networkFeeBudget: { ...args.networkFeeBudget, maxAmount }
      })
    ).rejects.toThrow('usdcxBurnFeeUnavailable');
    expect(initiateBridgedSendTransaction).not.toHaveBeenCalled();
  });

  it('does not invent missing consent or accept an uncorroborated native identity', async () => {
    const missing = { ...args };
    Reflect.deleteProperty(missing, 'networkFeeBudget');
    await expect(initiateUsdcxBurn(missing)).rejects.toThrow('usdcxBurnFeeUnavailable');
    mockNativeVerified = false;
    await expect(initiateUsdcxBurn(args)).rejects.toThrow('usdcxBurnFeeUnavailable');
    expect(initiateBridgedSendTransaction).not.toHaveBeenCalled();
  });

  it('copies only the reviewed budget before asynchronous work can mutate its input', async () => {
    const request = { ...args, networkFeeBudget: { ...args.networkFeeBudget } };
    Object.assign(request.networkFeeBudget, { unreviewed: 'not transaction metadata' });
    mockGetAccountProof.mockImplementationOnce(async () => {
      request.networkFeeBudget.maxAmount = '900';
      return proof(1_000_000n);
    });
    await initiateUsdcxBurn(request);
    expect(jest.mocked(initiateBridgedSendTransaction).mock.calls[0]?.[12]?.networkFeeBudget).toEqual(
      args.networkFeeBudget
    );
  });

  it('queues no row if the source scope changes while the faucet minimum is read', async () => {
    mockGetAccountProof.mockImplementationOnce(async () => {
      mockSourceScope = 'rpc-b|testnet';
      return proof(1_000_000n);
    });
    await expect(initiateUsdcxBurn(args)).rejects.toThrow('usdcxBurnFeeUnavailable');
    expect(initiateBridgedSendTransaction).not.toHaveBeenCalled();
  });

  // Signing may create only this note, so the row records the one note the queued request creates.
  it('records the burn note the request was built with on the row', async () => {
    await initiateUsdcxBurn(args);

    const call: unknown[] = jest.mocked(initiateBridgedSendTransaction).mock.calls[0] ?? [];
    expect(call[6]).toBe('burn-note-id');
    expect(call[12]).toMatchObject({ noteId: 'burn-note-id' });
  });

  it('forwards shieldFunding: true as arg 19 to initiateBridgedSendTransaction and omits it when undefined', async () => {
    await initiateUsdcxBurn({ ...args, shieldFunding: true });

    const withShieldCall: unknown[] = jest.mocked(initiateBridgedSendTransaction).mock.calls[0] ?? [];
    expect(withShieldCall).toHaveLength(19);
    expect(withShieldCall[18]).toBe(true);

    await initiateUsdcxBurn(args);

    const withoutShieldCall: unknown[] = jest.mocked(initiateBridgedSendTransaction).mock.calls[1] ?? [];
    expect(withoutShieldCall).toHaveLength(16);
    expect(withoutShieldCall[18]).toBeUndefined();
  });

  it.each([
    ['no note', []],
    [
      'two notes',
      [{ id: () => ({ toString: () => 'burn-note-id' }) }, { id: () => ({ toString: () => 'other-note-id' }) }]
    ]
  ])('queues no row when the built request creates %s rather than one', async (_count, notes) => {
    mockOwnNotes.mockReturnValueOnce(notes);

    await expect(initiateUsdcxBurn(args)).rejects.toThrow(
      `the request creates ${notes.length} own output notes, not one`
    );
    expect(initiateBridgedSendTransaction).not.toHaveBeenCalled();
  });

  it('aborts pending RPC work immediately when signal aborts and never invokes initiateBridgedSendTransaction', async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error('already aborted'));
    await expect(initiateUsdcxBurn({ ...args, signal: preAborted.signal })).rejects.toThrow('already aborted');
    expect(getNativeAssetId).not.toHaveBeenCalled();

    let resolveNative!: () => void;
    jest.mocked(getNativeAssetId).mockImplementationOnce(
      () =>
        new Promise<string>(resolve => {
          resolveNative = () => resolve('mtst1usdcxfaucet');
        })
    );
    const nativeController = new AbortController();
    const pendingNative = initiateUsdcxBurn({ ...args, signal: nativeController.signal });
    await Promise.resolve();
    nativeController.abort(new Error('native abort'));
    await expect(pendingNative).rejects.toThrow('native abort');
    expect(mockGetAccountProof).not.toHaveBeenCalled();
    resolveNative();

    let resolveProof!: (value: ReturnType<typeof proof>) => void;
    mockGetAccountProof.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveProof = resolve;
        })
    );
    const controller = new AbortController();
    const pendingBurn = initiateUsdcxBurn({ ...args, signal: controller.signal });

    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve();
    }
    controller.abort(new Error('lock timeout'));
    await expect(pendingBurn).rejects.toThrow('lock timeout');

    // Even if the underlying RPC promise settles afterwards, no bridged send transaction is queued.
    resolveProof(proof(1_000_000n));
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
    expect(initiateBridgedSendTransaction).not.toHaveBeenCalled();

    // Synchronous abort occurring right before dispatch must prevent initiateBridgedSendTransaction.
    const dispatchController = new AbortController();
    mockOwnNotes.mockImplementationOnce(() => {
      dispatchController.abort(new Error('pre-dispatch abort'));
      return [{ id: () => ({ toString: () => 'burn-note-id' }) }];
    });
    await expect(initiateUsdcxBurn({ ...args, signal: dispatchController.signal })).rejects.toThrow(
      'pre-dispatch abort'
    );
    expect(initiateBridgedSendTransaction).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent readUsdcxMinimumBurn calls into one RPC proof read', async () => {
    let resolveProof!: (value: ReturnType<typeof proof>) => void;
    mockGetAccountProof.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveProof = resolve;
        })
    );
    const first = readUsdcxMinimumBurn({ requireProof: true });
    const second = readUsdcxMinimumBurn({ requireProof: true });
    await Promise.resolve();
    expect(mockGetAccountProof).toHaveBeenCalledTimes(1);
    resolveProof(proof(3_000_000n));
    await expect(Promise.all([first, second])).resolves.toEqual([3_000_000n, 3_000_000n]);
    expect(mockGetAccountProof).toHaveBeenCalledTimes(1);
  });

  it('keys concurrent readUsdcxMinimumBurn deduplication by effective RPC URL', async () => {
    const resolvers: Array<(value: ReturnType<typeof proof>) => void> = [];
    mockGetAccountProof.mockImplementation(
      () =>
        new Promise(resolve => {
          resolvers.push(resolve);
        })
    );
    try {
      mockRpcUrl = 'https://rpc-a.example';
      const first = readUsdcxMinimumBurn({ requireProof: true });
      mockRpcUrl = 'https://rpc-b.example';
      const second = readUsdcxMinimumBurn({ requireProof: true });
      await Promise.resolve();
      expect(mockGetAccountProof).toHaveBeenCalledTimes(2);
      resolvers[0]!(proof(3_000_000n));
      resolvers[1]!(proof(4_000_000n));
      await expect(Promise.all([first, second])).resolves.toEqual([3_000_000n, 4_000_000n]);
    } finally {
      mockRpcUrl = 'https://rpc.example';
    }
  });

  it('keeps retrying against the captured RPC URL even if the effective URL switches mid-read', async () => {
    const { Endpoint } = jest.requireMock<{ Endpoint: jest.Mock }>('@miden-sdk/miden-sdk/lazy');
    Endpoint.mockClear();
    try {
      mockRpcUrl = 'https://rpc-a.example';
      mockGetAccountProof
        .mockImplementationOnce(async () => {
          mockRpcUrl = 'https://rpc-b.example';
          throw new Error('transient failure');
        })
        .mockResolvedValueOnce(proof(5_000_000n));
      await expect(readUsdcxMinimumBurn({ requireProof: true })).resolves.toBe(5_000_000n);
      expect(Endpoint.mock.calls).toEqual([['https://rpc-a.example'], ['https://rpc-a.example']]);
    } finally {
      mockRpcUrl = 'https://rpc.example';
    }
  });

  it('coalesces a new waiter onto the unsettled RpcClient read after the prior waiter aborts', async () => {
    let resolveProof!: (value: ReturnType<typeof proof>) => void;
    mockGetAccountProof.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveProof = resolve;
        })
    );
    const controller = new AbortController();
    const reason = new Error('first caller left');
    const first = readUsdcxMinimumBurn({ requireProof: true, signal: controller.signal });
    await Promise.resolve();
    controller.abort(reason);
    await expect(first).rejects.toBe(reason);
    const second = readUsdcxMinimumBurn({ requireProof: true });
    resolveProof(proof(6_000_000n));
    await expect(second).resolves.toBe(6_000_000n);
    expect(RpcClient).toHaveBeenCalledTimes(1);
    expect(mockGetAccountProof).toHaveBeenCalledTimes(1);
  });

  it('starts a fresh read instead of reusing a rejected entry in the settlement microtask window', async () => {
    let rejectAttempt0!: (err: unknown) => void;
    let rejectAttempt1!: (err: unknown) => void;
    mockGetAccountProof
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectAttempt0 = reject;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectAttempt1 = reject;
          })
      )
      .mockResolvedValueOnce(proof(7_000_000n));
    const first = readUsdcxMinimumBurn({ requireProof: true }).catch((err: unknown) => err);
    await Promise.resolve();
    rejectAttempt0(new Error('attempt 0 failed'));
    // Let attempt 0 unwind into attempt 1 while first is still awaiting.
    for (let i = 0; i < 4; i++) await Promise.resolve();
    expect(mockGetAccountProof).toHaveBeenCalledTimes(2);
    // Reject attempt 1 so the entry hits terminal rejection, wait for attempt 1's rejection handler to fire,
    // and call readUsdcxMinimumBurn before any post-rejection active.promise.finally microtask could run.
    rejectAttempt1(new Error('attempt 1 failed'));
    // 4 microtasks unwinds mockGetAccountProof -> free wrapper -> raceTimeout -> async withRpcTimeout -> runAttempt's reject handler.
    for (let i = 0; i < 4; i++) await Promise.resolve();
    const second = readUsdcxMinimumBurn({ requireProof: true });
    expect(await first).toMatchObject({ message: 'usdcxBurnMinimumUnavailable' });
    await expect(second).resolves.toBe(7_000_000n);
    expect(mockGetAccountProof).toHaveBeenCalledTimes(3);
  });

  it('frees the AccountProof on success, slot-read throw, and late settlement after timeout', async () => {
    const okFree = jest.fn();
    mockGetAccountProof.mockResolvedValueOnce({ ...proof(3_000_000n), free: okFree });
    await expect(readUsdcxMinimumBurn({ requireProof: true })).resolves.toBe(3_000_000n);
    expect(okFree).toHaveBeenCalledTimes(1);

    const throwFree = jest.fn();
    mockGetAccountProof.mockResolvedValueOnce({
      getStorageSlotValue: () => {
        throw new Error('slot error');
      },
      free: throwFree
    });
    await expect(readUsdcxMinimumBurn({ requireProof: true })).rejects.toThrow('usdcxBurnMinimumUnavailable');
    expect(throwFree).toHaveBeenCalledTimes(1);

    jest.useFakeTimers();
    try {
      let resolveLate!: (value: unknown) => void;
      const lateFree = jest.fn();
      mockGetAccountProof.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveLate = resolve;
          })
      );
      mockGetAccountProof.mockRejectedValueOnce(new Error('retry failed'));
      const outcome = readUsdcxMinimumBurn();
      await jest.advanceTimersByTimeAsync(15_000);
      await expect(outcome).resolves.toBe(1_000_000n);
      resolveLate({ ...proof(9_000_000n), free: lateFree });
      await Promise.resolve();
      expect(lateFree).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
