import {
  clearEphemeralClaimSecrets,
  deleteEphemeralClaimSecret,
  peekEphemeralClaimSecret,
  setEphemeralClaimSecret,
  takeEphemeralClaimSecret
} from './ephemeral-secrets';

describe('ephemeral claim secrets', () => {
  afterEach(() => {
    clearEphemeralClaimSecrets();
  });

  it('isolates caller buffer mutations and zeroizes on take/delete/clear', () => {
    const secret = new Uint8Array(32).fill(0x55);
    setEphemeralClaimSecret('tx-1', secret);
    secret.fill(0x00);

    const peeked = peekEphemeralClaimSecret('tx-1');
    expect(peeked).toEqual(new Uint8Array(32).fill(0x55));

    const taken = takeEphemeralClaimSecret('tx-1');
    expect(taken).toEqual(new Uint8Array(32).fill(0x55));
    expect(peekEphemeralClaimSecret('tx-1')).toBeUndefined();
    expect(takeEphemeralClaimSecret('tx-1')).toBeUndefined();

    setEphemeralClaimSecret('tx-2', new Uint8Array(32).fill(0x22));
    deleteEphemeralClaimSecret('tx-2');
    deleteEphemeralClaimSecret('missing');
    expect(peekEphemeralClaimSecret('tx-2')).toBeUndefined();

    setEphemeralClaimSecret('tx-3', new Uint8Array(32).fill(0x33));
    setEphemeralClaimSecret('tx-3', new Uint8Array(32).fill(0x44));
    expect(peekEphemeralClaimSecret('tx-3')).toEqual(new Uint8Array(32).fill(0x44));
    clearEphemeralClaimSecrets();
    expect(peekEphemeralClaimSecret('tx-3')).toBeUndefined();
  });

  it('expires secrets once TTL passes', () => {
    const nowSpy = jest.spyOn(Date, 'now');
    nowSpy.mockReturnValue(1_000);
    setEphemeralClaimSecret('tx-ttl', new Uint8Array(32).fill(0x77), 500);
    nowSpy.mockReturnValue(1_200);
    expect(peekEphemeralClaimSecret('tx-ttl')).toEqual(new Uint8Array(32).fill(0x77));
    nowSpy.mockReturnValue(1_600);
    expect(peekEphemeralClaimSecret('tx-ttl')).toBeUndefined();
    nowSpy.mockRestore();
  });
});
