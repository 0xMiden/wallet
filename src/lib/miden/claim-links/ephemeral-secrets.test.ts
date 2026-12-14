import {
  clearEphemeralClaimSecrets,
  deleteEphemeralClaimSecret,
  peekEphemeralClaimSecret,
  popNextEphemeralClaimCandidate,
  setEphemeralClaimSecret
} from './ephemeral-secrets';

function stageAndObserve(...args: Parameters<typeof setEphemeralClaimSecret>): Uint8Array[] {
  const buffers: Uint8Array[] = [];
  const set = Uint8Array.prototype.set;
  const spy = jest.spyOn(Uint8Array.prototype, 'set').mockImplementation(function (
    this: Uint8Array,
    source: ArrayLike<number>,
    offset?: number
  ) {
    set.call(this, source, offset);
    buffers.push(this);
  });
  try {
    setEphemeralClaimSecret(...args);
  } finally {
    spy.mockRestore();
  }
  return buffers;
}

describe('ephemeral claim secrets', () => {
  afterEach(() => {
    clearEphemeralClaimSecrets();
  });

  it('isolates caller buffer mutations and zeroizes on delete/clear', () => {
    const secret = new Uint8Array(32).fill(0x55);
    setEphemeralClaimSecret('tx-1', secret);
    secret.fill(0x00);

    const peeked = peekEphemeralClaimSecret('tx-1');
    expect(peeked).toEqual(new Uint8Array(32).fill(0x55));

    const callerSecret = new Uint8Array(32).fill(0x22);
    const deleted = stageAndObserve('tx-2', callerSecret);
    expect(deleted).toEqual([callerSecret]);
    expect(deleted[0]).not.toBe(callerSecret);
    deleteEphemeralClaimSecret('tx-2');
    deleteEphemeralClaimSecret('missing');
    expect(deleted).toEqual([new Uint8Array(32)]);
    expect(callerSecret).toEqual(new Uint8Array(32).fill(0x22));
    expect(peekEphemeralClaimSecret('tx-2')).toBeUndefined();

    const replaced = stageAndObserve('tx-3', new Uint8Array(32).fill(0x33));
    expect(replaced).toEqual([new Uint8Array(32).fill(0x33)]);
    const cleared = stageAndObserve('tx-3', new Uint8Array(32).fill(0x44));
    expect(replaced).toEqual([new Uint8Array(32)]);
    expect(cleared).toEqual([new Uint8Array(32).fill(0x44)]);
    expect(peekEphemeralClaimSecret('tx-3')).toEqual(new Uint8Array(32).fill(0x44));
    clearEphemeralClaimSecrets();
    expect(cleared).toEqual([new Uint8Array(32)]);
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

    const fbStay = new Uint8Array(32).fill(0x55);
    const replaced = stageAndObserve('tx-group-del', primary, undefined, [{ link: link1, secretWordBytes32: fbStay }]);
    expect(replaced).toEqual(expect.arrayContaining([primary, fbStay]));
    const deleted = stageAndObserve('tx-group-del', primary, undefined, [{ link: link1, secretWordBytes32: fbStay }]);
    expect(replaced).toEqual([new Uint8Array(32), new Uint8Array(32)]);
    expect(deleted).toEqual(expect.arrayContaining([primary, fbStay]));
    deleteEphemeralClaimSecret('tx-group-del');
    expect(deleted).toEqual([new Uint8Array(32), new Uint8Array(32)]);
    expect(popNextEphemeralClaimCandidate('tx-group-del')).toBeUndefined();

    const cleared = stageAndObserve('tx-group-clear', primary, undefined, [{ link: link2, secretWordBytes32: fbStay }]);
    expect(cleared).toEqual(expect.arrayContaining([primary, fbStay]));
    clearEphemeralClaimSecrets();
    expect(cleared).toEqual([new Uint8Array(32), new Uint8Array(32)]);
    expect(primary).toEqual(new Uint8Array(32).fill(0x11));
    expect(fbStay).toEqual(new Uint8Array(32).fill(0x55));
    expect(peekEphemeralClaimSecret('tx-group-clear')).toBeUndefined();
  });
});
