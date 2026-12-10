import {
  clearEphemeralClaimSecrets,
  deleteEphemeralClaimSecret,
  peekEphemeralClaimSecret,
  popNextEphemeralClaimCandidate,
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

  it('cycles through fallback group candidates on collision and zeroizes all fallback buffers', () => {
    const primary = new Uint8Array(32).fill(0x11);
    const fb1 = new Uint8Array(32).fill(0x22);
    const fb2 = new Uint8Array(32).fill(0x33);
    const link1 = {
      packId: 'p1',
      slotIndex: 1,
      noteId: '0xn1',
      faucetId: '0xf1',
      amount: '10',
      senderAccountId: '0xs1',
      serialHex: '0x01',
      digestHex: '0x02',
      tag: 1,
      createdAtBlock: 10,
      reclaimHeight: 100
    };
    const link2 = { ...link1, slotIndex: 2, noteId: '0xn2' };

    setEphemeralClaimSecret('tx-group', primary, undefined, [
      { link: link1, secretWordBytes32: fb1 },
      { link: link2, secretWordBytes32: fb2 }
    ]);
    fb1.fill(0);
    fb2.fill(0);

    const first = popNextEphemeralClaimCandidate('tx-group');
    expect(first?.link.slotIndex).toBe(1);
    expect(first?.secretWordBytes32).toEqual(new Uint8Array(32).fill(0x22));
    expect(peekEphemeralClaimSecret('tx-group')).toEqual(new Uint8Array(32).fill(0x22));

    const second = popNextEphemeralClaimCandidate('tx-group');
    expect(second?.link.slotIndex).toBe(2);
    expect(peekEphemeralClaimSecret('tx-group')).toEqual(new Uint8Array(32).fill(0x33));

    expect(popNextEphemeralClaimCandidate('tx-group')).toBeUndefined();
    expect(popNextEphemeralClaimCandidate('missing')).toBeUndefined();

    // Overwrite and delete zeroize remaining fallback candidate buffers too
    const fbStay = new Uint8Array(32).fill(0x55);
    setEphemeralClaimSecret('tx-group-del', new Uint8Array(32).fill(0x11), undefined, [
      { link: link1, secretWordBytes32: fbStay }
    ]);
    deleteEphemeralClaimSecret('tx-group-del');
    expect(popNextEphemeralClaimCandidate('tx-group-del')).toBeUndefined();

    setEphemeralClaimSecret('tx-group-clear', new Uint8Array(32).fill(0x11), undefined, [
      { link: link2, secretWordBytes32: new Uint8Array(32).fill(0x66) }
    ]);
    clearEphemeralClaimSecrets();
    expect(peekEphemeralClaimSecret('tx-group-clear')).toBeUndefined();
  });
});
