import { mockOwnNotes } from './burn-boundaries';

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

  it('second test without jest.restoreAllMocks does not double-wrap or recurse', () => {
    mockOwnNotes.mockClear();
    expect(() => sdk().TransactionRequest.prototype.serialize.call(fakeRequest())).toThrow();
    expect(mockOwnNotes).toHaveBeenCalledTimes(1);
  });
});
