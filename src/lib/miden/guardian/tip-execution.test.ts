import { TX_FEE_NOTE_TAG } from 'lib/miden/activity/fee-notes';
import { hasErrorBeforeSubmit } from 'lib/miden/sdk/sdk-error-code';
import { WasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';
import {
  cacheScope,
  getNativeAssetIdSync,
  getVerificationBaseFeeSync,
  isVerificationBaseFeeKnownAbsent
} from 'lib/miden-chain/native-asset';
import { snapshotCrashDiagnostics } from 'lib/telemetry/crash-diagnostics';
import { snapshotTipPreparation } from 'lib/telemetry/signing-timeout-diagnostics';

import {
  assertIgnoredInputNotesConsumed,
  EmptyIgnoredInputNotesError,
  IgnoredInputNotesFeeUnknownError,
  prepareGuardianTipExecution
} from './tip-execution';

const mockSyncAndRecord = jest.fn();
jest.mock('lib/miden/sdk/sync-and-record-fee-faucet', () => ({
  syncAndRecordFeeFaucet: (...args: unknown[]) => mockSyncAndRecord(...args)
}));
const mockRequestBoundBlockNum = jest.fn<number | undefined, [unknown]>(() => 42);
jest.mock('@openzeppelin/miden-multisig-client', () => ({
  ...jest.requireActual('@openzeppelin/miden-multisig-client'),
  requestBoundBlockNum: (request: unknown) => mockRequestBoundBlockNum(request)
}));

jest.mock('lib/miden-chain/native-asset', () => ({
  cacheScope: jest.fn(() => 'testnet-scope'),
  getNativeAssetIdSync: jest.fn(() => 'mtst1native'),
  getVerificationBaseFeeSync: jest.fn(() => 10),
  isVerificationBaseFeeKnownAbsent: jest.fn(() => false)
}));

jest.mock('lib/miden/sdk/helpers', () => ({
  getBech32AddressFromAccountId: jest.fn((id: { toString?: () => string } | string) =>
    typeof id === 'string' ? id : (id.toString?.() ?? 'mtst1other')
  )
}));

const makeNote = ({
  tag,
  faucetId,
  amount,
  free = jest.fn()
}: {
  tag: number;
  faucetId: string;
  amount: bigint;
  free?: jest.Mock;
}) => ({
  metadata: jest.fn().mockReturnValue({ tag: () => ({ asU32: () => tag }) }),
  assets: jest.fn().mockReturnValue({
    nonFungibleAssets: () => [],
    fungibleAssets: () => [{ faucetId: () => faucetId, amount: () => amount }]
  }),
  detailsCommitment: jest.fn(),
  id: jest.fn(),
  intoFull: () => undefined,
  recipientDigest: jest.fn(),
  [Symbol.dispose]: free,
  free
});

const MULTISIG_EXECUTED_TRANSACTIONS_SLOT = 'miden::standards::auth::multisig::executed_transactions';

describe('assertIgnoredInputNotesConsumed', () => {
  it('returns without reading the executed transaction when ignoresInvalidInputNotes is false', () => {
    const readExecuted = jest.fn();
    assertIgnoredInputNotesConsumed({ ignoresInvalidInputNotes: () => false }, readExecuted);
    expect(readExecuted).not.toHaveBeenCalled();
  });

  it('marks EmptyIgnoredInputNotesError as errorBeforeSubmit', () => {
    const error = new EmptyIgnoredInputNotesError();
    expect(error.errorBeforeSubmit).toBe(true);
    expect(hasErrorBeforeSubmit(error)).toBe(true);
  });

  it('passes and frees executed by default when at least one input note executed', () => {
    const freeNotes = jest.fn();
    const freeExecuted = jest.fn();
    assertIgnoredInputNotesConsumed({ ignoresInvalidInputNotes: () => true }, () => ({
      inputNotes: () => ({ isEmpty: () => false, free: freeNotes }),
      free: freeExecuted
    }));
    expect(freeNotes).toHaveBeenCalledTimes(1);
    expect(freeExecuted).toHaveBeenCalledTimes(1);
  });

  it('does not free a borrowed summary when ownsExecuted is false', () => {
    const freeNotes = jest.fn();
    const freeSummary = jest.fn();
    assertIgnoredInputNotesConsumed(
      { ignoresInvalidInputNotes: () => true },
      () => ({ inputNotes: () => ({ isEmpty: () => false, free: freeNotes }), free: freeSummary }),
      { ownsExecuted: false }
    );
    expect(freeNotes).toHaveBeenCalledTimes(1);
    expect(freeSummary).not.toHaveBeenCalled();
  });

  it('passes and frees expected own output notes when all input notes were dropped but own outputs exist', () => {
    const freeNote = jest.fn();
    const freeNotes = jest.fn();
    const freeExecuted = jest.fn();
    assertIgnoredInputNotesConsumed(
      {
        ignoresInvalidInputNotes: () => true,
        expectedOutputOwnNotes: () => [{ free: freeNote }]
      },
      () => ({ inputNotes: () => ({ isEmpty: () => true, free: freeNotes }), free: freeExecuted })
    );
    expect(freeNote).toHaveBeenCalledTimes(1);
    expect(freeNotes).toHaveBeenCalledTimes(1);
    expect(freeExecuted).toHaveBeenCalledTimes(1);
  });

  it('allows empty input notes when request declares expectedFutureNotes, accountCodeUpgrade, or scriptArg', () => {
    const freeFuture = jest.fn();
    const freeUpgrade = jest.fn();
    const freeScriptArg = jest.fn();
    const freeExecuted = jest.fn();
    assertIgnoredInputNotesConsumed(
      { ignoresInvalidInputNotes: () => true, expectedFutureNotes: () => [{ free: freeFuture }] },
      () => ({ inputNotes: () => ({ isEmpty: () => true }), free: freeExecuted })
    );
    assertIgnoredInputNotesConsumed(
      { ignoresInvalidInputNotes: () => true, accountCodeUpgrade: () => ({ free: freeUpgrade }) },
      () => ({ inputNotes: () => ({ isEmpty: () => true }), free: freeExecuted })
    );
    assertIgnoredInputNotesConsumed(
      { ignoresInvalidInputNotes: () => true, scriptArg: () => ({ free: freeScriptArg }) },
      () => ({ inputNotes: () => ({ isEmpty: () => true }), free: freeExecuted })
    );
    expect(freeFuture).toHaveBeenCalledTimes(1);
    expect(freeUpgrade).toHaveBeenCalledTimes(1);
    expect(freeScriptArg).toHaveBeenCalledTimes(1);
    expect(freeExecuted).toHaveBeenCalledTimes(3);
  });

  it('allows empty input notes when ExecutedTransaction emits userOutputNotes and frees all notes', () => {
    const freeOutput = jest.fn();
    const freeNotes = jest.fn();
    const freeExecuted = jest.fn();
    assertIgnoredInputNotesConsumed({ ignoresInvalidInputNotes: () => true, expectedOutputOwnNotes: () => [] }, () => ({
      inputNotes: () => ({ isEmpty: () => true, free: freeNotes }),
      userOutputNotes: () => [{ free: freeOutput }],
      free: freeExecuted
    }));
    expect(freeOutput).toHaveBeenCalledTimes(1);
    expect(freeNotes).toHaveBeenCalledTimes(1);
    expect(freeExecuted).toHaveBeenCalledTimes(1);
  });

  it('allows empty input notes when TransactionSummary emits a non-fee note and frees each note once', () => {
    const freeFee = jest.fn();
    const freeUser = jest.fn();
    const feeNote = makeNote({ tag: TX_FEE_NOTE_TAG, faucetId: 'mtst1native', amount: 10n, free: freeFee });
    const userNote = makeNote({ tag: 1, faucetId: 'mtst1other', amount: 5n, free: freeUser });
    assertIgnoredInputNotesConsumed(
      { ignoresInvalidInputNotes: () => true, expectedOutputOwnNotes: () => [] },
      () => ({
        inputNotes: () => ({ isEmpty: () => true }),
        outputNotes: () => ({ notes: () => [feeNote, userNote] })
      }),
      { ownsExecuted: false, summaryFeeScope: 'testnet-scope' }
    );
    expect(freeFee).toHaveBeenCalledTimes(1);
    expect(freeUser).toHaveBeenCalledTimes(1);
  });

  it('still throws EmptyIgnoredInputNotesError when TransactionSummary emits only the kernel fee note (including above kernel ceiling)', () => {
    const freeFee = jest.fn();
    const freeNotes = jest.fn();
    const feeNote = makeNote({ tag: TX_FEE_NOTE_TAG, faucetId: 'mtst1native', amount: 10_000n, free: freeFee });
    expect(() =>
      assertIgnoredInputNotesConsumed(
        { ignoresInvalidInputNotes: () => true, expectedOutputOwnNotes: () => [] },
        () => ({
          inputNotes: () => ({ isEmpty: () => true, free: freeNotes }),
          outputNotes: () => ({ notes: () => [feeNote] })
        }),
        { ownsExecuted: false, summaryFeeScope: 'testnet-scope' }
      )
    ).toThrow(EmptyIgnoredInputNotesError);
    expect(freeFee).toHaveBeenCalledTimes(1);
    expect(freeNotes).toHaveBeenCalledTimes(1);
  });

  it('fails closed with IgnoredInputNotesFeeUnknownError on TransactionSummary when fee cache is missing, stale-scope, null, or lacks native asset', () => {
    const outputNotes = jest.fn(() => ({ notes: () => [] }));
    const err = new IgnoredInputNotesFeeUnknownError();
    expect(err.errorBeforeSubmit).toBe(true);
    expect(hasErrorBeforeSubmit(err)).toBe(true);

    // 1. summaryFeeScope omitted
    expect(() =>
      assertIgnoredInputNotesConsumed(
        { ignoresInvalidInputNotes: () => true, expectedOutputOwnNotes: () => [] },
        () => ({ inputNotes: () => ({ isEmpty: () => true }), outputNotes }),
        { ownsExecuted: false }
      )
    ).toThrow(IgnoredInputNotesFeeUnknownError);

    // 2. cache scope moved
    expect(() =>
      assertIgnoredInputNotesConsumed(
        { ignoresInvalidInputNotes: () => true, expectedOutputOwnNotes: () => [] },
        () => ({ inputNotes: () => ({ isEmpty: () => true }), outputNotes }),
        { ownsExecuted: false, summaryFeeScope: 'other-scope' }
      )
    ).toThrow(IgnoredInputNotesFeeUnknownError);

    // 3. verification base fee null and not known-absent
    jest.mocked(getVerificationBaseFeeSync).mockReturnValueOnce(null);
    jest.mocked(isVerificationBaseFeeKnownAbsent).mockReturnValueOnce(false);
    expect(() =>
      assertIgnoredInputNotesConsumed(
        { ignoresInvalidInputNotes: () => true, expectedOutputOwnNotes: () => [] },
        () => ({ inputNotes: () => ({ isEmpty: () => true }), outputNotes }),
        { ownsExecuted: false, summaryFeeScope: 'testnet-scope' }
      )
    ).toThrow(IgnoredInputNotesFeeUnknownError);

    // 4. native asset id null
    jest.mocked(getNativeAssetIdSync).mockReturnValueOnce(null);
    expect(() =>
      assertIgnoredInputNotesConsumed(
        { ignoresInvalidInputNotes: () => true, expectedOutputOwnNotes: () => [] },
        () => ({ inputNotes: () => ({ isEmpty: () => true }), outputNotes }),
        { ownsExecuted: false, summaryFeeScope: 'testnet-scope' }
      )
    ).toThrow(IgnoredInputNotesFeeUnknownError);

    expect(outputNotes).not.toHaveBeenCalled();
    expect(cacheScope).toHaveBeenCalled();
  });

  it('allows storage-only TransactionSummary requests without reading outputNotes even when fee is unknown', () => {
    const outputNotes = jest.fn(() => ({ notes: () => [] }));
    const freeSlot = jest.fn();
    const freeStorage = jest.fn();
    const freeDelta = jest.fn();
    const run = (opts: { ownsExecuted: false; summaryFeeScope?: string }) =>
      assertIgnoredInputNotesConsumed(
        { ignoresInvalidInputNotes: () => true, expectedOutputOwnNotes: () => [] },
        () => ({
          inputNotes: () => ({ isEmpty: () => true }),
          outputNotes,
          accountDelta: () => ({
            storage: () => ({
              isEmpty: () => false,
              valueSlots: () => [{ slotName: 'app::state::counter', free: freeSlot }],
              mapSlots: () => [],
              free: freeStorage
            }),
            free: freeDelta
          })
        }),
        opts
      );

    run({ ownsExecuted: false });
    run({ ownsExecuted: false, summaryFeeScope: 'other-scope' });
    jest.mocked(getNativeAssetIdSync).mockReturnValueOnce(null);
    run({ ownsExecuted: false, summaryFeeScope: 'testnet-scope' });

    expect(outputNotes).not.toHaveBeenCalled();
    expect(freeSlot).toHaveBeenCalledTimes(3);
    expect(freeStorage).toHaveBeenCalledTimes(3);
    expect(freeDelta).toHaveBeenCalledTimes(3);
  });

  it('allows empty input notes for non-auth value or map storage changes on accountPatch and accountDelta', () => {
    const freePatchSlot = jest.fn();
    const freePatchStorage = jest.fn();
    const freePatch = jest.fn();
    const freeDeltaSlot = jest.fn();
    const freeDeltaStorage = jest.fn();
    const freeDelta = jest.fn();
    assertIgnoredInputNotesConsumed({ ignoresInvalidInputNotes: () => true, expectedOutputOwnNotes: () => [] }, () => ({
      inputNotes: () => ({ isEmpty: () => true }),
      accountPatch: () => ({
        storage: () => ({
          isEmpty: () => false,
          valueSlots: () => [{ slotName: 'app::state::counter', free: freePatchSlot }],
          mapSlots: () => [],
          free: freePatchStorage
        }),
        free: freePatch
      })
    }));
    assertIgnoredInputNotesConsumed(
      { ignoresInvalidInputNotes: () => true, expectedOutputOwnNotes: () => [] },
      () => ({
        inputNotes: () => ({ isEmpty: () => true }),
        accountDelta: () => ({
          storage: () => ({
            isEmpty: () => false,
            valueSlots: () => [],
            mapSlots: () => [{ slotName: 'app::state::entries', free: freeDeltaSlot }],
            free: freeDeltaStorage
          }),
          free: freeDelta
        })
      }),
      { ownsExecuted: false }
    );
    expect(freePatchSlot).toHaveBeenCalledTimes(1);
    expect(freePatchStorage).toHaveBeenCalledTimes(1);
    expect(freePatch).toHaveBeenCalledTimes(1);
    expect(freeDeltaSlot).toHaveBeenCalledTimes(1);
    expect(freeDeltaStorage).toHaveBeenCalledTimes(1);
    expect(freeDelta).toHaveBeenCalledTimes(1);
  });

  it('still throws when only the multisig executed_transactions slot changed', () => {
    const freeValueSlot = jest.fn();
    const freeMapSlot = jest.fn();
    const freeStorage = jest.fn();
    const freePatch = jest.fn();
    const freeNotes = jest.fn();
    const freeExecuted = jest.fn();
    expect(() =>
      assertIgnoredInputNotesConsumed(
        { ignoresInvalidInputNotes: () => true, expectedOutputOwnNotes: () => [] },
        () => ({
          inputNotes: () => ({ isEmpty: () => true, free: freeNotes }),
          accountPatch: () => ({
            storage: () => ({
              isEmpty: () => false,
              valueSlots: () => [{ slotName: MULTISIG_EXECUTED_TRANSACTIONS_SLOT, free: freeValueSlot }],
              mapSlots: () => [{ slotName: MULTISIG_EXECUTED_TRANSACTIONS_SLOT, free: freeMapSlot }],
              free: freeStorage
            }),
            free: freePatch
          }),
          free: freeExecuted
        })
      )
    ).toThrow(EmptyIgnoredInputNotesError);
    expect(freeValueSlot).toHaveBeenCalledTimes(1);
    expect(freeMapSlot).toHaveBeenCalledTimes(1);
    expect(freeStorage).toHaveBeenCalledTimes(1);
    expect(freePatch).toHaveBeenCalledTimes(1);
    expect(freeNotes).toHaveBeenCalledTimes(1);
    expect(freeExecuted).toHaveBeenCalledTimes(1);
  });

  it('continues freeing remaining handles after a non-trap free error and rethrows the first error', () => {
    const firstErr = new Error('free failed');
    const freeSecond = jest.fn();
    const freeExecuted = jest.fn();
    expect(() =>
      assertIgnoredInputNotesConsumed(
        {
          ignoresInvalidInputNotes: () => true,
          expectedOutputOwnNotes: () => [
            {
              free: () => {
                throw firstErr;
              }
            },
            { free: freeSecond }
          ]
        },
        () => ({ inputNotes: () => ({ isEmpty: () => true }), free: freeExecuted })
      )
    ).toThrow(firstErr);
    expect(freeSecond).toHaveBeenCalledTimes(1);
    expect(freeExecuted).toHaveBeenCalledTimes(1);
  });

  it('stops freeing immediately and rethrows the trap when free or an effect read throws a WASM trap', () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const freeAfterTrap = jest.fn();
    const freeExecuted = jest.fn();
    expect(() =>
      assertIgnoredInputNotesConsumed(
        {
          ignoresInvalidInputNotes: () => true,
          expectedOutputOwnNotes: () => [
            {
              free: () => {
                throw trap;
              }
            },
            { free: freeAfterTrap }
          ]
        },
        () => ({ inputNotes: () => ({ isEmpty: () => true }), free: freeExecuted })
      )
    ).toThrow(trap);
    expect(freeAfterTrap).not.toHaveBeenCalled();
    expect(freeExecuted).not.toHaveBeenCalled();

    const freeNotes = jest.fn();
    const freeSlotAfterTrap = jest.fn();
    const freeStorage = jest.fn();
    const freePatch = jest.fn();
    expect(() =>
      assertIgnoredInputNotesConsumed(
        { ignoresInvalidInputNotes: () => true, expectedOutputOwnNotes: () => [] },
        () => ({
          inputNotes: () => ({ isEmpty: () => true, free: freeNotes }),
          accountPatch: () => ({
            storage: () => ({
              isEmpty: () => false,
              valueSlots: () => [
                {
                  get slotName(): string {
                    throw trap;
                  },
                  free: freeSlotAfterTrap
                }
              ],
              free: freeStorage
            }),
            free: freePatch
          }),
          free: freeExecuted
        })
      )
    ).toThrow(trap);
    expect(freeSlotAfterTrap).not.toHaveBeenCalled();
    expect(freeStorage).not.toHaveBeenCalled();
    expect(freePatch).not.toHaveBeenCalled();
    expect(freeExecuted).not.toHaveBeenCalled();
  });

  it('throws EmptyIgnoredInputNotesError and frees handles when all input notes were dropped and no own outputs exist', () => {
    const freeNotes = jest.fn();
    const freeExecuted = jest.fn();
    expect(() =>
      assertIgnoredInputNotesConsumed(
        {
          ignoresInvalidInputNotes: () => true,
          expectedOutputOwnNotes: () => []
        },
        () => ({ inputNotes: () => ({ isEmpty: () => true, free: freeNotes }), free: freeExecuted })
      )
    ).toThrow(EmptyIgnoredInputNotesError);
    expect(freeNotes).toHaveBeenCalledTimes(1);
    expect(freeExecuted).toHaveBeenCalledTimes(1);
  });

  it('does not free handles when reading inputNotes throws a WASM trap', () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const freeNotes = jest.fn();
    const freeExecuted = jest.fn();
    expect(() =>
      assertIgnoredInputNotesConsumed({ ignoresInvalidInputNotes: () => true }, () => ({
        inputNotes: () => ({
          isEmpty: () => {
            throw trap;
          },
          free: freeNotes
        }),
        free: freeExecuted
      }))
    ).toThrow(trap);
    expect(freeNotes).not.toHaveBeenCalled();
    expect(freeExecuted).not.toHaveBeenCalled();
  });
});

describe('prepareGuardianTipExecution diagnostics', () => {
  beforeEach(() => {
    mockSyncAndRecord.mockReset();
    mockRequestBoundBlockNum.mockReset().mockReturnValue(42);
  });

  const makeRequest = (blocks: number[] = [42]) =>
    ({ blockNumbers: () => blocks }) as unknown as Parameters<typeof prepareGuardianTipExecution>[1];

  const makeClient = (overrides?: Partial<Parameters<typeof prepareGuardianTipExecution>[0]>) => ({
    syncChain: jest.fn(async () => ({}) as never),
    getSyncHeight: jest.fn(async () => 42),
    feeFaucetId: jest.fn(async () => ({ toString: () => '0xfee' }) as never),
    ...overrides
  });

  it.each([
    [
      'sync_chain',
      new Error(
        'grpc request failed for sync_chain_mmr: request to Miden node timed out; the node may be under heavy load'
      ),
      'node_deadline'
    ],
    ['fee_faucet_read', Object.assign(new Error('deadline exceeded'), { name: 'TimeoutError' }), 'timeout_error'],
    ['fee_faucet_record', new Error('request timed out'), 'other_timeout']
  ] as const)('annotates %s timeouts (%#)', async (phase, error, source) => {
    mockSyncAndRecord.mockImplementationOnce(
      async (
        _client: unknown,
        _sync: () => Promise<unknown>,
        _assertLive: () => void,
        onPhase?: (next: string) => void
      ) => {
        onPhase?.(phase);
        throw error;
      }
    );
    await expect(prepareGuardianTipExecution(makeClient(), makeRequest(), () => {})).rejects.toBe(error);
    expect(snapshotTipPreparation(error)).toEqual({
      tipPreparationSubstep: phase,
      tipPreparationTimeoutSource: source
    });
    expect(snapshotCrashDiagnostics(error)).toEqual({
      tipPreparationSubstep: phase,
      tipPreparationTimeoutSource: source
    });
    expect(mockSyncAndRecord).toHaveBeenCalledTimes(1);
  });

  it('annotates sync_height_read timeouts and omits non-timeout or assertLive rejections', async () => {
    mockSyncAndRecord.mockImplementationOnce(
      async (
        _client: unknown,
        _sync: () => Promise<unknown>,
        assertLive: () => void,
        onPhase?: (next: string) => void
      ) => {
        onPhase?.('sync_chain');
        assertLive();
        onPhase?.('fee_faucet_record');
      }
    );
    const heightError = new Error('getSyncHeight timed out');
    const client = makeClient({
      getSyncHeight: jest.fn(async () => {
        throw heightError;
      })
    });
    await expect(prepareGuardianTipExecution(client, makeRequest(), () => {})).rejects.toBe(heightError);
    expect(snapshotTipPreparation(heightError)).toEqual({
      tipPreparationSubstep: 'sync_height_read',
      tipPreparationTimeoutSource: 'other_timeout'
    });

    const poison = new WasmClientPoisonedError('watchdog', new Error('timed out'));
    mockSyncAndRecord.mockImplementationOnce(
      async (
        _client: unknown,
        _sync: () => Promise<unknown>,
        assertLive: () => void,
        onPhase?: (next: string) => void
      ) => {
        onPhase?.('sync_chain');
        assertLive();
      }
    );
    await expect(
      prepareGuardianTipExecution(makeClient(), makeRequest(), () => {
        throw poison;
      })
    ).rejects.toBe(poison);
    expect(snapshotTipPreparation(poison)).toBeUndefined();

    const syntheticLiveTimeout = new Error('timed out inside assertLive');
    mockSyncAndRecord.mockImplementationOnce(
      async (
        _client: unknown,
        _sync: () => Promise<unknown>,
        assertLive: () => void,
        onPhase?: (next: string) => void
      ) => {
        onPhase?.('sync_chain');
        assertLive();
      }
    );
    await expect(
      prepareGuardianTipExecution(makeClient(), makeRequest(), () => {
        throw syntheticLiveTimeout;
      })
    ).rejects.toBe(syntheticLiveTimeout);
    expect(snapshotTipPreparation(syntheticLiveTimeout)).toBeUndefined();
  });

  it('clears reused tip-preparation annotations on non-timeout and post-getSyncHeight assertLive rejections', async () => {
    const { annotateTipPreparation } = await import('lib/telemetry/signing-timeout-diagnostics');
    mockSyncAndRecord.mockResolvedValueOnce(undefined);
    const nonTimeout = new Error('store read failed');
    annotateTipPreparation(nonTimeout, {
      tipPreparationSubstep: 'sync_chain',
      tipPreparationTimeoutSource: 'other_timeout'
    });
    const client = makeClient({
      getSyncHeight: jest.fn(async () => {
        throw nonTimeout;
      })
    });
    await expect(prepareGuardianTipExecution(client, makeRequest(), () => {})).rejects.toBe(nonTimeout);
    expect(snapshotTipPreparation(nonTimeout)).toBeUndefined();

    mockSyncAndRecord.mockImplementationOnce(
      async (_client: unknown, _sync: () => Promise<unknown>, assertLive: () => void) => {
        assertLive();
      }
    );
    const postHeightTimeout = new Error('post-height assertLive timed out');
    annotateTipPreparation(postHeightTimeout, {
      tipPreparationSubstep: 'sync_chain',
      tipPreparationTimeoutSource: 'other_timeout'
    });
    let liveCalls = 0;
    const assertLivePostHeight = () => {
      liveCalls += 1;
      if (liveCalls === 3) throw postHeightTimeout;
    };
    const heightOkClient = makeClient({ getSyncHeight: jest.fn(async () => 42) });
    await expect(prepareGuardianTipExecution(heightOkClient, makeRequest(), assertLivePostHeight)).rejects.toBe(
      postHeightTimeout
    );
    expect(liveCalls).toBe(3);
    expect(snapshotTipPreparation(postHeightTimeout)).toBeUndefined();

    const undeclared = makeRequest([1]);
    const undeclaredErr: unknown = await prepareGuardianTipExecution(makeClient(), undeclared, () => {}).catch(e => e);
    expect(undeclaredErr).toBeInstanceOf(Error);
    expect((undeclaredErr as Error).message).toMatch(/42/);
    expect(snapshotTipPreparation(undeclaredErr)).toBeUndefined();
  });
});
