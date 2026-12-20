import { assertIgnoredInputNotesConsumed, EmptyIgnoredInputNotesError } from './tip-execution';

describe('assertIgnoredInputNotesConsumed', () => {
  it('returns without reading the executed transaction when ignoresInvalidInputNotes is false', () => {
    const readExecuted = jest.fn();
    assertIgnoredInputNotesConsumed({ ignoresInvalidInputNotes: () => false }, readExecuted);
    expect(readExecuted).not.toHaveBeenCalled();
  });

  it('passes when ignoresInvalidInputNotes is true and at least one input note executed', () => {
    const freeNotes = jest.fn();
    const freeExecuted = jest.fn();
    assertIgnoredInputNotesConsumed(
      { ignoresInvalidInputNotes: () => true },
      () => ({ inputNotes: () => ({ isEmpty: () => false, free: freeNotes }), free: freeExecuted }),
      { ownsExecuted: true }
    );
    expect(freeNotes).toHaveBeenCalledTimes(1);
    expect(freeExecuted).toHaveBeenCalledTimes(1);
  });

  it('passes and frees expected own output notes when all input notes were dropped but own outputs exist', () => {
    const freeNote = jest.fn();
    const freeNotes = jest.fn();
    const freeExecuted = jest.fn();
    assertIgnoredInputNotesConsumed(
      {
        ignoresInvalidInputNotes: () => true,
        expectedOutputOwnNotes: () => [{ free: freeNote } as never]
      },
      () => ({ inputNotes: () => ({ isEmpty: () => true, free: freeNotes }), free: freeExecuted }),
      { ownsExecuted: true }
    );
    expect(freeNote).toHaveBeenCalledTimes(1);
    expect(freeNotes).toHaveBeenCalledTimes(1);
    expect(freeExecuted).toHaveBeenCalledTimes(1);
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
        () => ({ inputNotes: () => ({ isEmpty: () => true, free: freeNotes }), free: freeExecuted }),
        { ownsExecuted: true }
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
      assertIgnoredInputNotesConsumed(
        { ignoresInvalidInputNotes: () => true },
        () => ({
          inputNotes: () => ({
            isEmpty: () => {
              throw trap;
            },
            free: freeNotes
          }),
          free: freeExecuted
        }),
        { ownsExecuted: true }
      )
    ).toThrow(trap);
    expect(freeNotes).not.toHaveBeenCalled();
    expect(freeExecuted).not.toHaveBeenCalled();
  });
});
