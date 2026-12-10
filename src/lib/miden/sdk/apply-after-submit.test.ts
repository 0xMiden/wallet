import { type Note, NoteScript, NoteType, type OutputNote } from '@miden-sdk/miden-sdk/lazy';

import {
  APPLY_RETRY_DELAYS_MS,
  applyAfterSubmit,
  type ApplyAfterSubmitRetry,
  isLandedTailError,
  LandedTailError,
  orderNoteBytesOf,
  recordedSwapOrder,
  requestOrderOf,
  submittedSwapOrder,
  swapOrderOf
} from './apply-after-submit';
import { extractLanded, extractSdkErrorCode, isApplyAfterSubmitError } from './sdk-error-code';
import { WasmClientPoisonedError } from './wasm-client-poison';
import type { UserOutputNote } from '../activity/fee-notes';

// A chain whose fee is not known yet, so no output note is set aside as the fee note.
jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetIdSync: () => null,
  getVerificationBaseFeeSync: () => null
}));

const INITIAL = '0xinitial';
const FINAL = '0xfinal';

const withCommitment = (hex: string) => ({ to_commitment: () => ({ toHex: () => hex }) });

const outputNote = (noteType: NoteType) =>
  ({
    metadata: () => ({ noteType: () => noteType }),
    intoFull: () => ({
      recipient: () => ({
        script: () => ({ root: () => ({ toHex: () => 'other' }) }),
        serialNum: () => ({ toFelts: () => [] })
      })
    })
  }) as unknown as OutputNote;

const ORDER_NOTE_ID = `0x${'ab'.repeat(32)}`;

const fullNoteWithSerial = () => ({
  recipient: () => ({
    script: () => ({ root: () => NoteScript.pswap().root() }),
    serialNum: () => ({ toFelts: () => [0n, 42n, 0n, 0n].map(value => ({ asInt: () => value })) })
  })
});

/** A note whose serial's felt 1 is 42, the lineage id a PSWAP order is tracked by. */
const orderNote = (noteType: NoteType, intoFull: () => unknown = fullNoteWithSerial) =>
  ({
    id: () => ({ toString: () => ORDER_NOTE_ID }),
    metadata: () => ({ noteType: () => noteType }),
    intoFull
  }) as unknown as OutputNote;

const resultWithNotes = (notes: OutputNote[], executed: Record<string, unknown> = {}) => ({
  executedTransaction: () => ({
    id: () => ({ toHex: () => '0xtx' }),
    accountId: () => 'acc',
    initialAccountHeader: () => withCommitment(INITIAL),
    outputNotes: () => ({ notes: () => notes }),
    ...executed
  })
});

const failingApply = () =>
  jest.fn(async () => {
    throw new Error('IndexedDB transaction aborted');
  });

/**
 * A transaction on account 'acc' that started at INITIAL, submitted in a hold that stays current,
 * whose store holds `local` (null: no such account) until a test says otherwise.
 */
const arrange = (overrides: Partial<ApplyAfterSubmitRetry<string>> = {}, local: string | null = INITIAL) => {
  const options: ApplyAfterSubmitRetry<string> = {
    apply: jest.fn(async () => {}),
    result: {
      executedTransaction: () => ({
        id: () => ({ toHex: () => '0xtx' }),
        accountId: () => 'acc',
        initialAccountHeader: () => withCommitment(INITIAL),
        finalAccountHeader: () => withCommitment('final-commit'),
        outputNotes: () => ({ notes: () => [] })
      })
    },
    readLocalAccount: jest.fn(async (_accountId: string) => (local === null ? null : withCommitment(local))),
    holdIsCurrent: () => true,
    retireTrap: jest.fn(),
    sleep: jest.fn(async (_ms: number) => {}),
    ...overrides
  };
  return options;
};

describe('applyAfterSubmit (#1233)', () => {
  it('applies once and reads nothing when the first apply lands', async () => {
    const executedTransaction = jest.fn(() => ({
      id: () => ({ toHex: () => '0xtx' }),
      accountId: () => 'acc',
      initialAccountHeader: () => withCommitment(INITIAL),
      outputNotes: () => ({ notes: () => [] })
    }));
    const options = arrange({ result: { executedTransaction } });

    await applyAfterSubmit(options);

    expect(options.apply).toHaveBeenCalledTimes(1);
    expect(options.readLocalAccount).not.toHaveBeenCalled();
    expect(executedTransaction).not.toHaveBeenCalled();
  });

  it('a first failure then success does not wrap', async () => {
    const apply = jest.fn(async () => {}).mockRejectedValueOnce(new Error('IndexedDB transaction aborted'));
    const sleep = jest.fn(async (_ms: number) => {});
    const options = arrange({ apply, sleep });

    await expect(applyAfterSubmit(options)).resolves.toBeUndefined();

    expect(apply).toHaveBeenCalledTimes(2);
    expect(options.readLocalAccount).toHaveBeenCalledWith('acc');
    expect(sleep).toHaveBeenCalledWith(APPLY_RETRY_DELAYS_MS[0]);
  });

  it('a local commitment equal to the final one does not re-apply', async () => {
    const noteWrite = new Error('note update failed');
    const apply = jest.fn(async () => {
      throw noteWrite;
    });
    const calls: string[] = [];
    const sleep = jest.fn(async (_ms: number) => {
      calls.push('sleep');
    });
    const readLocalAccount = jest.fn(async (_accountId: string) => {
      calls.push('read');
      return withCommitment(FINAL);
    });
    const options = arrange({ apply, sleep, readLocalAccount });

    const error = await applyAfterSubmit(options).catch((caught: unknown) => caught);

    expect(apply).toHaveBeenCalledTimes(1);
    // The one wait comes before the read, so the compare sits right before the write it guards.
    expect(calls).toEqual(['sleep', 'read']);
    expect(isApplyAfterSubmitError(error)).toBe(true);
    expect(error).toHaveProperty('cause', noteWrite);
  });

  it('an evicted hold does not re-apply and reads nothing', async () => {
    const apply = jest.fn(async () => {
      throw new Error('IndexedDB transaction aborted');
    });
    const options = arrange({ apply, holdIsCurrent: () => false });

    await expect(applyAfterSubmit(options)).rejects.toMatchObject({ code: 'ApplyTransactionAfterSubmitFailed' });

    expect(apply).toHaveBeenCalledTimes(1);
    expect(options.readLocalAccount).not.toHaveBeenCalled();
  });

  it('a hold evicted during the wait does not re-apply', async () => {
    let current = true;
    const apply = jest.fn(async () => {
      throw new Error('IndexedDB transaction aborted');
    });
    const sleep = jest.fn(async (_ms: number) => {
      current = false;
    });
    const options = arrange({ apply, sleep, holdIsCurrent: () => current });

    await expect(applyAfterSubmit(options)).rejects.toMatchObject({ code: 'ApplyTransactionAfterSubmitFailed' });

    expect(sleep).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('a hold evicted during the read does not touch the account it returned', async () => {
    let current = true;
    const apply = jest.fn(async () => {
      throw new Error('IndexedDB transaction aborted');
    });
    // The account is a borrow of the client, which an eviction during the read hands to a successor.
    const toCommitment = jest.fn(() => ({ toHex: () => INITIAL }));
    const readLocalAccount = jest.fn(async (_accountId: string) => {
      current = false;
      return { to_commitment: toCommitment };
    });
    const sleep = jest.fn(async (_ms: number) => {});
    const options = arrange({ apply, readLocalAccount, sleep, holdIsCurrent: () => current });

    const error = await applyAfterSubmit(options).catch((caught: unknown) => caught);

    expect(toCommitment).not.toHaveBeenCalled();
    // The wait before the read, and no second one after the refusal.
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(isApplyAfterSubmitError(error)).toBe(true);
  });

  it('waits 250 ms and then 1 s before the two retries', async () => {
    const apply = jest.fn(async () => {
      throw new Error('IndexedDB transaction aborted');
    });
    const sleep = jest.fn(async (_ms: number) => {});

    await applyAfterSubmit(arrange({ apply, sleep })).catch(() => undefined);

    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([250, 1000]);
  });

  it('a missing account does not re-apply', async () => {
    const apply = jest.fn(async () => {
      throw new Error('IndexedDB transaction aborted');
    });
    const options = arrange({ apply }, null);

    await expect(applyAfterSubmit(options)).rejects.toMatchObject({ code: 'ApplyTransactionAfterSubmitFailed' });
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('an unreadable account does not re-apply', async () => {
    const apply = jest.fn(async () => {
      throw new Error('IndexedDB transaction aborted');
    });
    const readLocalAccount = jest.fn(async (_accountId: string) => {
      throw new Error('database closed');
    });
    const options = arrange({ apply, readLocalAccount });

    await expect(applyAfterSubmit(options)).rejects.toMatchObject({ code: 'ApplyTransactionAfterSubmitFailed' });
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('every attempt failing wraps the last failure with the landed code, and reports each one', async () => {
    const first = new Error('first');
    const second = new Error('second');
    const third = new Error('third');
    const apply = jest
      .fn(async () => {})
      .mockRejectedValueOnce(first)
      .mockRejectedValueOnce(second)
      .mockRejectedValueOnce(third);
    const sleep = jest.fn(async (_ms: number) => {});
    const seen: unknown[] = [];
    const options = arrange({ apply, sleep, onApplyFailed: error => seen.push(error) });

    const error = await applyAfterSubmit(options).catch((caught: unknown) => caught);

    expect(apply).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([...APPLY_RETRY_DELAYS_MS]);
    expect(extractSdkErrorCode(error)).toBe('ApplyTransactionAfterSubmitFailed');
    expect(error).toHaveProperty('cause', third);
    expect(seen).toEqual([first, second, third]);
  });

  it('a throwing observer does not replace the landed verdict', async () => {
    const apply = jest.fn(async () => {
      throw new Error('IndexedDB transaction aborted');
    });
    const options = arrange(
      {
        apply,
        onApplyFailed: () => {
          throw new Error('breadcrumb failed');
        }
      },
      FINAL
    );

    await expect(applyAfterSubmit(options)).rejects.toMatchObject({ code: 'ApplyTransactionAfterSubmitFailed' });
  });

  it('a bare-string rejection still wraps, with the string as its cause', async () => {
    const apply = jest.fn(async () => {
      // eslint-disable-next-line no-throw-literal
      throw 'QuotaExceededError';
    });
    const options = arrange({ apply }, FINAL);

    const error = await applyAfterSubmit(options).catch((caught: unknown) => caught);

    expect(isApplyAfterSubmitError(error)).toBe(true);
    expect(error).toHaveProperty('cause', 'QuotaExceededError');
  });

  it('the wrap carries the executed transaction id, read while the hold was current (#1233)', async () => {
    const apply = jest.fn(async () => {
      throw new Error('IndexedDB transaction aborted');
    });

    const error = await applyAfterSubmit(arrange({ apply }, FINAL)).catch((caught: unknown) => caught);

    expect(extractLanded(error)).toMatchObject({ transactionId: '0xtx' });
  });

  it("the exhausted retries' wrap carries the executed final account commitment (#1233)", async () => {
    const apply = jest.fn(async () => {
      throw new Error('IndexedDB transaction aborted');
    });

    const error = await applyAfterSubmit(arrange({ apply })).catch((caught: unknown) => caught);

    expect(apply).toHaveBeenCalledTimes(3);
    expect(extractLanded(error)).toEqual({
      transactionId: '0xtx',
      privateOutputNotes: 0,
      finalAccountCommitment: 'final-commit'
    });
  });

  it('an unreadable final account header leaves the commitment unread and still carries the id (#1233)', async () => {
    const apply = jest.fn(async () => {
      throw new Error('IndexedDB transaction aborted');
    });
    const result = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => '0xtx' }),
        accountId: () => 'acc',
        initialAccountHeader: () => withCommitment(INITIAL),
        finalAccountHeader: (): { to_commitment(): { toHex(): string } } => {
          throw new Error('recursive use of an object detected');
        },
        outputNotes: () => ({ notes: () => [] })
      })
    };

    const error = await applyAfterSubmit(arrange({ apply, result }, FINAL)).catch((caught: unknown) => caught);

    expect(isApplyAfterSubmitError(error)).toBe(true);
    expect(extractLanded(error)).toStrictEqual({ transactionId: '0xtx', privateOutputNotes: 0 });
  });

  it('the wrap carries how many private user output notes the transaction produced (#1233)', async () => {
    const apply = jest.fn(async () => {
      throw new Error('IndexedDB transaction aborted');
    });
    const notes = [outputNote(NoteType.Private), outputNote(NoteType.Public), outputNote(NoteType.Private)];
    const result = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => '0xtx' }),
        accountId: () => 'acc',
        initialAccountHeader: () => withCommitment(INITIAL),
        outputNotes: () => ({ notes: () => notes })
      })
    };

    const error = await applyAfterSubmit(arrange({ apply, result }, FINAL)).catch((caught: unknown) => caught);

    expect(extractLanded(error)).toEqual({ transactionId: '0xtx', privateOutputNotes: 2 });
  });

  it('an unreadable output note list leaves the count unread and still carries the id (#1233)', async () => {
    const apply = jest.fn(async () => {
      throw new Error('IndexedDB transaction aborted');
    });
    const result = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => '0xtx' }),
        accountId: () => 'acc',
        initialAccountHeader: () => withCommitment(INITIAL),
        outputNotes: (): { notes: () => OutputNote[] } => {
          throw new Error('recursive use of an object detected');
        }
      })
    };

    const error = await applyAfterSubmit(arrange({ apply, result }, FINAL)).catch((caught: unknown) => caught);

    expect(isApplyAfterSubmitError(error)).toBe(true);
    expect(extractLanded(error)).toEqual({ transactionId: '0xtx' });
  });

  it('a fee check that traps while the landed facts are read retires the hold once and reads no later fact', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const apply = jest.fn(async () => {
      throw new Error('IndexedDB transaction aborted');
    });
    const finalAccountHeader = jest.fn(() => withCommitment(FINAL));
    const retireTrap = jest.fn();
    const result = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => '0xtx' }),
        accountId: () => 'acc',
        initialAccountHeader: () => withCommitment(INITIAL),
        finalAccountHeader,
        blockHeader: (): { verificationBaseFee(): number } => {
          throw trap;
        },
        outputNotes: () => ({ notes: () => [outputNote(NoteType.Private), outputNote(NoteType.Public)] })
      })
    };

    const error = await applyAfterSubmit(arrange({ apply, result, retireTrap })).catch((caught: unknown) => caught);

    expect(isApplyAfterSubmitError(error)).toBe(true);
    expect(retireTrap).toHaveBeenCalledTimes(1);
    expect(retireTrap.mock.calls[0]![0]).toBe(trap);
    expect(finalAccountHeader).not.toHaveBeenCalled();
    expect(extractLanded(error)).toEqual({ transactionId: '0xtx' });
  });

  it('the wrap carries the order a public first user output note opens, read while the hold was current', async () => {
    const result = resultWithNotes([orderNote(NoteType.Public)]);

    const error = await applyAfterSubmit(arrange({ apply: failingApply(), result }, FINAL)).catch(
      (caught: unknown) => caught
    );

    const landed = extractLanded(error);
    expect(landed).toEqual({ transactionId: '0xtx', privateOutputNotes: 0, orderId: '42', orderNoteId: ORDER_NOTE_ID });
    // The facts cross a JSON-only reply, which carries no bigint.
    expect(typeof landed.orderId).toBe('string');
  });

  it('a private first user output note never has its serial read into the landed facts', async () => {
    const intoFull = jest.fn(fullNoteWithSerial);
    const result = resultWithNotes([orderNote(NoteType.Private, intoFull)]);

    const error = await applyAfterSubmit(arrange({ apply: failingApply(), result }, FINAL)).catch(
      (caught: unknown) => caught
    );

    expect(extractLanded(error)).toEqual({ transactionId: '0xtx', privateOutputNotes: 1 });
    expect(intoFull).not.toHaveBeenCalled();
  });

  it.each([
    ['an error', new Error('recursive use of an object detected')],
    ['a trap', new WebAssembly.RuntimeError('unreachable')]
  ])(
    'an order read that throws %s leaves it unread and keeps the landed verdict and the other facts',
    async (_, thrown) => {
      const retireTrap = jest.fn();
      const result = resultWithNotes([
        orderNote(NoteType.Public, () => {
          throw thrown;
        })
      ]);

      const error = await applyAfterSubmit(arrange({ apply: failingApply(), result, retireTrap }, FINAL)).catch(
        (caught: unknown) => caught
      );

      expect(isApplyAfterSubmitError(error)).toBe(true);
      expect(extractLanded(error)).toEqual({ transactionId: '0xtx', privateOutputNotes: 0 });
      expect(retireTrap.mock.calls.map(([cause]) => cause)).toEqual(
        thrown instanceof WebAssembly.RuntimeError ? [thrown] : []
      );
    }
  );

  it('an id() trap with the local commitment at FINAL retires the hold and does not read the output notes', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const outputNotes = jest.fn(() => ({ notes: () => [] }));
    const id = jest.fn(() => {
      throw trap;
    });
    const retireTrap = jest.fn();
    const result = {
      executedTransaction: () => ({
        id,
        accountId: () => 'acc',
        initialAccountHeader: () => withCommitment(INITIAL),
        finalAccountHeader: () => withCommitment(FINAL),
        outputNotes
      })
    };

    const error = await applyAfterSubmit(arrange({ apply: failingApply(), result, retireTrap }, FINAL)).catch(
      (caught: unknown) => caught
    );

    expect(outputNotes).not.toHaveBeenCalled();
    expect(retireTrap).toHaveBeenCalledTimes(1);
    expect(retireTrap).toHaveBeenCalledWith(trap);
    expect(isApplyAfterSubmitError(error)).toBe(true);
    expect(extractLanded(error)).toEqual({});
  });

  it('an apply() trap under the initial local commitment is not retried and reads no id', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const apply = jest.fn(async () => {
      throw trap;
    });
    const id = jest.fn(() => ({ toHex: () => '0xtx' }));
    const retireTrap = jest.fn();
    const result = {
      executedTransaction: () => ({
        id,
        accountId: () => 'acc',
        initialAccountHeader: () => withCommitment(INITIAL),
        outputNotes: () => ({ notes: () => [] })
      })
    };

    const error = await applyAfterSubmit(arrange({ apply, result, retireTrap })).catch((caught: unknown) => caught);

    expect(apply).toHaveBeenCalledTimes(1);
    expect(id).not.toHaveBeenCalled();
    expect(retireTrap).toHaveBeenCalledTimes(1);
    expect(retireTrap).toHaveBeenCalledWith(trap);
    expect(isApplyAfterSubmitError(error)).toBe(true);
    expect(extractLanded(error)).toEqual({});
  });

  it('a retried apply() that traps after an ordinary failure is not retried again and reads no id', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const apply = jest
      .fn<Promise<void>, []>()
      .mockRejectedValueOnce(new Error('IndexedDB transaction aborted'))
      .mockRejectedValueOnce(trap);
    const id = jest.fn(() => ({ toHex: () => '0xtx' }));
    const retireTrap = jest.fn();
    const result = {
      executedTransaction: () => ({
        id,
        accountId: () => 'acc',
        initialAccountHeader: () => withCommitment(INITIAL),
        outputNotes: () => ({ notes: () => [] })
      })
    };

    const error = await applyAfterSubmit(arrange({ apply, result, retireTrap })).catch((caught: unknown) => caught);

    expect(apply).toHaveBeenCalledTimes(2);
    expect(id).not.toHaveBeenCalled();
    expect(retireTrap).toHaveBeenCalledTimes(1);
    expect(retireTrap).toHaveBeenCalledWith(trap);
    expect(isApplyAfterSubmitError(error)).toBe(true);
    expect(extractLanded(error)).toEqual({});
  });

  // The async half of the initial-account check: the store read itself rejects with the trap.
  it('a store read that rejects with a trap retires the hold, is not retried and reads no fact', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const id = jest.fn(() => ({ toHex: () => '0xtx' }));
    const retireTrap = jest.fn();
    const readLocalAccount = jest.fn(async (_accountId: string): Promise<{ to_commitment(): { toHex(): string } }> => {
      throw trap;
    });
    const result = {
      executedTransaction: () => ({
        id,
        accountId: () => 'acc',
        initialAccountHeader: () => withCommitment(INITIAL),
        outputNotes: () => ({ notes: () => [] })
      })
    };
    const options = arrange({ apply: failingApply(), result, readLocalAccount, retireTrap });

    const error = await applyAfterSubmit(options).catch((caught: unknown) => caught);

    expect(retireTrap).toHaveBeenCalledTimes(1);
    expect(retireTrap.mock.calls[0]![0]).toBe(trap);
    expect(options.apply).toHaveBeenCalledTimes(1);
    expect(id).not.toHaveBeenCalled();
    expect(isApplyAfterSubmitError(error)).toBe(true);
    expect(error).toHaveProperty('cause', trap);
    expect(extractLanded(error)).toEqual({});
  });

  it('an initialAccountHeader() trap after an ordinary apply failure retires the hold and reads no id', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const apply = jest.fn(async () => {
      throw new Error('IndexedDB transaction aborted');
    });
    const id = jest.fn(() => ({ toHex: () => '0xtx' }));
    const retireTrap = jest.fn();
    const result = {
      executedTransaction: () => ({
        id,
        accountId: () => 'acc',
        initialAccountHeader: () => {
          throw trap;
        },
        outputNotes: () => ({ notes: () => [] })
      })
    };

    const error = await applyAfterSubmit(arrange({ apply, result, retireTrap })).catch((caught: unknown) => caught);

    expect(retireTrap).toHaveBeenCalledTimes(1);
    expect(retireTrap).toHaveBeenCalledWith(trap);
    expect(id).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(isApplyAfterSubmitError(error)).toBe(true);
    expect(extractLanded(error)).toEqual({});
  });

  it.each([
    {
      name: 'an apply() trap',
      arrange: (trap: WebAssembly.RuntimeError) => ({
        apply: jest.fn(async () => {
          throw trap;
        }),
        local: INITIAL,
        initialAccountHeader: () => withCommitment(INITIAL),
        id: () => ({ toHex: () => '0xtx' }),
        cause: trap
      })
    },
    {
      name: 'an initialAccountHeader() trap after an ordinary apply failure',
      arrange: (trap: WebAssembly.RuntimeError) => ({
        apply: failingApply(),
        local: INITIAL,
        initialAccountHeader: (): { to_commitment(): { toHex(): string } } => {
          throw trap;
        },
        id: () => ({ toHex: () => '0xtx' }),
        cause: trap
      })
    },
    {
      name: 'an id() trap with the local commitment at FINAL',
      arrange: (trap: WebAssembly.RuntimeError) => {
        const ordinary = new Error('IndexedDB transaction aborted');
        return {
          apply: jest.fn(async () => {
            throw ordinary;
          }),
          local: FINAL,
          initialAccountHeader: () => withCommitment(INITIAL),
          id: (): { toHex(): string } => {
            throw trap;
          },
          cause: ordinary
        };
      }
    }
  ])('a retire that throws keeps the landed verdict ($name)', async ({ arrange: arrangeCase }) => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const { apply, local, initialAccountHeader, id, cause } = arrangeCase(trap);
    const retireTrap = jest.fn(() => {
      throw new Error('retire failed');
    });
    const result = {
      executedTransaction: () => ({
        id,
        accountId: () => 'acc',
        initialAccountHeader,
        finalAccountHeader: () => withCommitment(FINAL),
        outputNotes: () => ({ notes: () => [] })
      })
    };
    const errSpy = jest.spyOn(console, 'error').mockImplementation();
    try {
      const error = await applyAfterSubmit(arrange({ apply, result, retireTrap }, local)).catch(
        (caught: unknown) => caught
      );

      expect(isApplyAfterSubmitError(error)).toBe(true);
      expect(error).toHaveProperty('cause', cause);
      expect(extractLanded(error)).toEqual({});
      expect(retireTrap).toHaveBeenCalledTimes(1);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('two public output notes on a charging chain whose fee note was not set aside name no order', async () => {
    const result = resultWithNotes([orderNote(NoteType.Public), orderNote(NoteType.Public)], {
      blockHeader: () => ({ verificationBaseFee: () => 10 })
    });

    const error = await applyAfterSubmit(arrange({ apply: failingApply(), result }, FINAL)).catch(
      (caught: unknown) => caught
    );

    expect(extractLanded(error)).toEqual({ transactionId: '0xtx', privateOutputNotes: 0 });
  });

  it('a hold evicted during the retries leaves the id and the count unread', async () => {
    const id = jest.fn(() => ({ toHex: () => '0xtx' }));
    const outputNotes = jest.fn(() => ({ notes: () => [outputNote(NoteType.Private)] }));
    const executed = { id, accountId: () => 'acc', initialAccountHeader: () => withCommitment(INITIAL), outputNotes };
    const holdIsCurrent = jest.fn(() => false).mockReturnValueOnce(true);
    const apply = jest.fn(async () => {
      throw new Error('IndexedDB transaction aborted');
    });
    const options = arrange({ apply, holdIsCurrent, result: { executedTransaction: () => executed } });

    const error = await applyAfterSubmit(options).catch((caught: unknown) => caught);

    expect(isApplyAfterSubmitError(error)).toBe(true);
    expect(extractLanded(error)).toEqual({});
    expect(id).not.toHaveBeenCalled();
    expect(outputNotes).not.toHaveBeenCalled();
  });

  it('an evicted hold leaves the id and the count unread (#1233)', async () => {
    const executedTransaction = jest.fn(() => ({
      id: () => ({ toHex: () => '0xtx' }),
      accountId: () => 'acc',
      initialAccountHeader: () => withCommitment(INITIAL),
      outputNotes: () => ({ notes: () => [outputNote(NoteType.Private)] })
    }));
    const apply = jest.fn(async () => {
      throw new Error('IndexedDB transaction aborted');
    });
    const options = arrange({ apply, holdIsCurrent: () => false, result: { executedTransaction } });

    const error = await applyAfterSubmit(options).catch((caught: unknown) => caught);

    expect(extractLanded(error)).toEqual({});
    expect(executedTransaction).not.toHaveBeenCalled();
  });
});

describe('the order a swap`s request names, read before its submit', () => {
  const REQUEST_NOTE_ID = `0x${'cd'.repeat(32)}`;
  const withRequestOrder = (options: ApplyAfterSubmitRetry<string>) =>
    Object.assign(options, { requestOrder: { orderId: '7', orderNoteId: REQUEST_NOTE_ID } });
  const unreadResult = (executed: Record<string, unknown> = {}) => {
    const id = jest.fn(() => ({ toHex: () => '0xtx' }));
    const outputNotes = jest.fn(() => ({ notes: () => [] }));
    const result = {
      executedTransaction: () => ({
        id,
        accountId: () => 'acc',
        initialAccountHeader: () => withCommitment(INITIAL),
        outputNotes,
        ...executed
      })
    };
    return { id, outputNotes, result };
  };

  it('an apply() trap carries it and reads nothing off the result', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const apply = jest.fn(async () => {
      throw trap;
    });
    const retireTrap = jest.fn();
    const { id, outputNotes, result } = unreadResult();

    const error = await applyAfterSubmit(withRequestOrder(arrange({ apply, result, retireTrap }))).catch(
      (caught: unknown) => caught
    );

    expect(isApplyAfterSubmitError(error)).toBe(true);
    expect(extractLanded(error)).toEqual({ orderId: '7', orderNoteId: REQUEST_NOTE_ID });
    expect(id).not.toHaveBeenCalled();
    expect(outputNotes).not.toHaveBeenCalled();
    expect(retireTrap).toHaveBeenCalledTimes(1);
    expect(retireTrap).toHaveBeenCalledWith(trap);
  });

  it('an initialAccountHeader() trap carries it and reads nothing off the result', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const retireTrap = jest.fn();
    const { id, outputNotes, result } = unreadResult({
      initialAccountHeader: () => {
        throw trap;
      }
    });

    const error = await applyAfterSubmit(
      withRequestOrder(arrange({ apply: failingApply(), result, retireTrap }))
    ).catch((caught: unknown) => caught);

    expect(isApplyAfterSubmitError(error)).toBe(true);
    expect(extractLanded(error)).toEqual({ orderId: '7', orderNoteId: REQUEST_NOTE_ID });
    expect(id).not.toHaveBeenCalled();
    expect(outputNotes).not.toHaveBeenCalled();
    expect(retireTrap).toHaveBeenCalledTimes(1);
    expect(retireTrap).toHaveBeenCalledWith(trap);
  });

  it('an evicted hold carries it and reads nothing off the result', async () => {
    const executedTransaction = jest.fn(() => unreadResult().result.executedTransaction());
    const options = arrange({ apply: failingApply(), holdIsCurrent: () => false, result: { executedTransaction } });

    const error = await applyAfterSubmit(withRequestOrder(options)).catch((caught: unknown) => caught);

    expect(isApplyAfterSubmitError(error)).toBe(true);
    expect(extractLanded(error)).toEqual({ orderId: '7', orderNoteId: REQUEST_NOTE_ID });
    expect(executedTransaction).not.toHaveBeenCalled();
  });

  it('a result read that names an order replaces it as a pair', async () => {
    const result = resultWithNotes([orderNote(NoteType.Public)]);

    const error = await applyAfterSubmit(withRequestOrder(arrange({ apply: failingApply(), result }, FINAL))).catch(
      (caught: unknown) => caught
    );

    expect(extractLanded(error)).toMatchObject({ orderId: '42', orderNoteId: ORDER_NOTE_ID });
  });
});

describe('requestOrderOf', () => {
  /** A saved-request note: it carries its recipient itself. */
  const requestNote = (noteType: NoteType, id = ORDER_NOTE_ID) =>
    ({
      id: () => ({ toString: () => id }),
      metadata: () => ({ noteType: () => noteType }),
      recipient: () => fullNoteWithSerial().recipient()
    }) as unknown as Note;

  it('names the request`s one public PSWAP note, its id in lower case', () => {
    const upper = `0x${'AB'.repeat(32)}`;
    expect(requestOrderOf(() => [requestNote(NoteType.Public, upper)])).toEqual({
      orderId: '42',
      orderNoteId: upper.toLowerCase()
    });
  });

  it.each<[string, () => Note[]]>([
    ['a private note', () => [requestNote(NoteType.Private)]],
    ['two PSWAP notes', () => [requestNote(NoteType.Public), requestNote(NoteType.Public)]],
    ['a note id that is not note-id shaped', () => [requestNote(NoteType.Public, 'order-note')]]
  ])('names no order for %s', (_label, readNotes) => {
    expect(requestOrderOf(readNotes)).toBeUndefined();
  });

  it('names the private PSWAP note of a private order when the reader includes private orders', () => {
    expect(requestOrderOf(() => [requestNote(NoteType.Private)], { includePrivate: true })).toEqual({
      orderId: '42',
      orderNoteId: ORDER_NOTE_ID
    });
  });

  it('records no order when the read fails, and says so', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(
        requestOrderOf(() => {
          throw new Error('null pointer passed to rust');
        })
      ).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('lets a trap leave as itself and a kill as its kill link', () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const kill = new WasmClientPoisonedError('watchdog', new Error('evicted'));
    const thrown = (error: unknown) => {
      try {
        requestOrderOf(() => {
          throw error;
        });
      } catch (caught) {
        return caught;
      }
      return undefined;
    };

    expect(thrown(trap)).toBe(trap);
    expect(thrown(new Error('read failed', { cause: kill }))).toBe(kill);
  });
});

describe('recordedSwapOrder', () => {
  it('reads a well-formed record as the landed facts` pair', () => {
    expect(recordedSwapOrder({ requestOrder: { orderId: '42', noteId: ORDER_NOTE_ID } })).toEqual({
      orderId: '42',
      orderNoteId: ORDER_NOTE_ID
    });
  });

  it.each<[string, unknown]>([
    ['no extraInputs', undefined],
    ['no record', { requestedFaucetId: 'f' }],
    ['a record that is no object', { requestOrder: '42' }],
    ['a hex order id', { requestOrder: { orderId: '0x2a', noteId: ORDER_NOTE_ID } }],
    ['an order id at the field modulus', { requestOrder: { orderId: '18446744069414584321', noteId: ORDER_NOTE_ID } }],
    ['no note id', { requestOrder: { orderId: '42' } }],
    ['a note id that is not note-id shaped', { requestOrder: { orderId: '42', noteId: 'order-note' } }]
  ])('reads none from %s', (_label, extraInputs) => {
    expect(recordedSwapOrder(extraInputs)).toBeUndefined();
  });
});

describe('submittedSwapOrder', () => {
  const OTHER_NOTE_ID = `0x${'cd'.repeat(32)}`;
  const stamp = (attemptId: string, order: Record<string, unknown> = {}) => ({
    attemptId,
    capturedAt: 1,
    source: 'stage' as const,
    ...order
  });
  const ofA1 = (entry: { attemptId: string }) => entry.attemptId === 'a1';

  it('reads the order the matching attempts recorded, ignoring the others', () => {
    const entries = [
      stamp('a0', { orderId: '7', orderNoteId: OTHER_NOTE_ID }),
      stamp('a1', { orderId: '42', orderNoteId: ORDER_NOTE_ID }),
      stamp('a1')
    ];
    expect(submittedSwapOrder(entries, ofA1)).toEqual({ orderId: '42', orderNoteId: ORDER_NOTE_ID });
  });

  it.each<[string, Record<string, unknown>[]]>([
    ['no entries', []],
    ['entries that name no order', [{}]],
    [
      'matching entries that disagree',
      [
        { orderId: '42', orderNoteId: ORDER_NOTE_ID },
        { orderId: '7', orderNoteId: OTHER_NOTE_ID }
      ]
    ],
    ['an order with no note', [{ orderId: '42' }]],
    ['a hex order id', [{ orderId: '0x2a', orderNoteId: ORDER_NOTE_ID }]],
    ['a well-formed order beside a malformed one', [{ orderId: '42', orderNoteId: ORDER_NOTE_ID }, { orderId: '42' }]]
  ])('reads none from %s', (_label, orders) => {
    expect(
      submittedSwapOrder(
        orders.map(order => stamp('a1', order)),
        ofA1
      )
    ).toBeUndefined();
  });

  it('reads none from a row with no evidence', () => {
    expect(submittedSwapOrder(undefined, ofA1)).toBeUndefined();
  });
});

describe('LandedTailError (PR #2183)', () => {
  it('carries what left the tail as its cause, and the id read after it', () => {
    const cause = new Error('fee read');
    const error = new LandedTailError(cause, { transactionId: 'landed-id' });

    expect(error.cause).toBe(cause);
    expect(error.transactionId).toBe('landed-id');
    expect(isLandedTailError(error)).toBe(true);
  });

  // Text never classifies it: the wrap is made only after the leaf resolved.
  it('carries the order read after it and the note it was read off', () => {
    const error = new LandedTailError(new Error('fee read'), { orderId: '42', orderNoteId: ORDER_NOTE_ID });

    expect(error.orderId).toBe('42');
    expect(error.orderNoteId).toBe(ORDER_NOTE_ID);
  });

  it('is not an apply-after-submit error, and an error that is not one is not landed', () => {
    expect(isApplyAfterSubmitError(new LandedTailError(new Error('fee read')))).toBe(false);
    expect(isLandedTailError(new Error('fee read'))).toBe(false);
    expect(isLandedTailError(undefined)).toBe(false);
  });

  it('is found one cause deeper, so a caller wrapping it does not turn a landed row into a failed one', () => {
    const wrapped = new Error('pipeline failed', { cause: new LandedTailError(new Error('fee read')) });

    expect(isLandedTailError(wrapped)).toBe(true);
  });
});

describe('swapOrderOf', () => {
  const asUserNotes = (notes: OutputNote[]) => notes as unknown as UserOutputNote[];

  it('names the one public PSWAP user note beside a note that is not one', () => {
    const split = {
      feeNote: outputNote(NoteType.Public),
      userNotes: asUserNotes([orderNote(NoteType.Public), outputNote(NoteType.Private)])
    };

    expect(swapOrderOf(split)).toEqual({ orderId: '42', orderNoteId: ORDER_NOTE_ID });
  });

  it('a lone public PSWAP note is the order, and two PSWAP notes or no user note name none', () => {
    expect(swapOrderOf({ feeNote: undefined, userNotes: asUserNotes([orderNote(NoteType.Public)]) })).toEqual({
      orderId: '42',
      orderNoteId: ORDER_NOTE_ID
    });
    expect(
      swapOrderOf({
        feeNote: undefined,
        userNotes: asUserNotes([orderNote(NoteType.Public), orderNote(NoteType.Public)])
      })
    ).toBeUndefined();
    expect(swapOrderOf({ feeNote: outputNote(NoteType.Public), userNotes: [] })).toBeUndefined();
  });

  it('opens a private PSWAP note only for a reader that includes private orders', () => {
    const split = { feeNote: undefined, userNotes: asUserNotes([orderNote(NoteType.Private)]) };

    expect(swapOrderOf(split)).toBeUndefined();
    expect(swapOrderOf(split, { includePrivate: true })).toEqual({ orderId: '42', orderNoteId: ORDER_NOTE_ID });
  });
});

describe('orderNoteBytesOf', () => {
  const pswapRoot = NoteScript.pswap().root().toHex();
  const candidate = (root: string, bytes: number[]) => ({
    recipient: () => ({ script: () => ({ root: () => ({ toHex: () => root }) }) }),
    serialize: () => new Uint8Array(bytes)
  });

  it('serializes the one PSWAP note of the request, whatever other notes it holds', () => {
    expect(orderNoteBytesOf(() => [candidate('other', [9]), candidate(pswapRoot, [1, 2, 3])])).toEqual(
      new Uint8Array([1, 2, 3])
    );
  });

  it('names no bytes for no PSWAP note or for two', () => {
    expect(orderNoteBytesOf(() => [candidate('other', [9])])).toBeUndefined();
    expect(orderNoteBytesOf(() => [candidate(pswapRoot, [1]), candidate(pswapRoot, [2])])).toBeUndefined();
  });

  it('records no bytes when the read fails, and lets a trap leave as itself', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(
        orderNoteBytesOf(() => {
          throw new Error('null pointer passed to rust');
        })
      ).toBeUndefined();
      const trap = new WebAssembly.RuntimeError('unreachable');
      expect(() =>
        orderNoteBytesOf(() => {
          throw trap;
        })
      ).toThrow(trap);
    } finally {
      warn.mockRestore();
    }
  });
});
