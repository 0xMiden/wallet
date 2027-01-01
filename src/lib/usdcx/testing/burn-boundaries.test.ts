import { mockOwnNotes } from './burn-boundaries';

let wasMockAfterCleanup: boolean | undefined;
afterEach(() => {
  const sdk = jest.requireMock<typeof import('@miden-sdk/miden-sdk/lazy')>('@miden-sdk/miden-sdk/lazy');
  wasMockAfterCleanup = jest.isMockFunction(sdk.TransactionRequest.prototype.serialize);
});

describe('burn-boundaries serialize spy cleanup', () => {
  const sdk = () => jest.requireMock<typeof import('@miden-sdk/miden-sdk/lazy')>('@miden-sdk/miden-sdk/lazy');
  const fakeRequest = () => ({
    expectedOutputOwnNotes: () => [{ id: () => ({ toString: () => '0xnote' }) }]
  });

  it('first call records the note once', () => {
    mockOwnNotes.mockClear();
    expect(() => sdk().TransactionRequest.prototype.serialize.call(fakeRequest())).toThrow();
    expect(mockOwnNotes).toHaveBeenCalledTimes(1);
  });

  it('second test without jest.restoreAllMocks restores the spy in afterEach and does not recurse', () => {
    expect(wasMockAfterCleanup).toBe(false);
    mockOwnNotes.mockClear();
    expect(() => sdk().TransactionRequest.prototype.serialize.call(fakeRequest())).toThrow();
    expect(mockOwnNotes).toHaveBeenCalledTimes(1);
  });
});
