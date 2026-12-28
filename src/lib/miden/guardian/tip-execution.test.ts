import { TX_FEE_NOTE_TAG } from 'lib/miden/activity/fee-notes';
import { hasErrorBeforeSubmit } from 'lib/miden/sdk/sdk-error-code';
import {
  cacheScope,
  getNativeAssetIdSync,
  getVerificationBaseFeeSync,
  isVerificationBaseFeeKnownAbsent
} from 'lib/miden-chain/native-asset';

import {
  assertIgnoredInputNotesConsumed,
  EmptyIgnoredInputNotesError,
  IgnoredInputNotesFeeUnknownError
} from './tip-execution';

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
