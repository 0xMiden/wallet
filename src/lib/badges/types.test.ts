import {
  emptyBadgeSyncPrivateRecord,
  mergeBadgeSyncPrivateRecords,
  mergeBadgeWitness,
  normalizeBadgeTxId,
  readBadgeCredentials,
  readBadgeSyncPrivateRecord,
  readBadgeWitness,
  readBadgeWitnessMap,
  sameBadgeSyncPrivateRecord,
  type BadgeWitness
} from './types';

const TX_1 = '0x' + 'A1'.repeat(32);
const TX_2 = 'b2'.repeat(32);

describe('badge witness and private record types', () => {
  it('normalizes 32-byte tx hashes and rejects invalid ones', () => {
    expect(normalizeBadgeTxId(`  ${TX_1}  `)).toBe('a1'.repeat(32));
    expect(normalizeBadgeTxId(TX_2)).toBe(TX_2);
    expect(normalizeBadgeTxId('tx-1')).toBeNull();
    expect(normalizeBadgeTxId('0x' + '1'.repeat(63))).toBeNull();
    expect(normalizeBadgeTxId(123)).toBeNull();
  });

  it('validates witness structures and strips unexpected fields', () => {
    const parsed = readBadgeWitness({
      transactionIds: [TX_1, TX_1.toLowerCase(), 'not-a-hash', TX_2],
      swap: { orderId: '7', offeredFaucetId: 'coin-a', requestedFaucetId: 'coin-b' },
      bridgeProvider: 'agglayer',
      verifiedAt: 1700000000000,
      extra: 'ignored'
    });
    expect(parsed).toEqual({
      transactionIds: ['a1'.repeat(32), TX_2],
      swap: { orderId: '7', offeredFaucetId: 'coin-a', requestedFaucetId: 'coin-b' },
      bridgeProvider: 'agglayer',
      verifiedAt: 1700000000000
    });
    expect(readBadgeWitness({ transactionIds: ['bad'] })).toBeNull();
    expect(
      readBadgeWitness({
        transactionIds: [TX_2],
        bridgeProvider: 'unknown-provider',
        verifiedAt: -5,
        swap: { orderId: '' }
      })
    ).toEqual({ transactionIds: [TX_2] });
  });

  it('orders witnesses by catalog order and drops unknown badge keys', () => {
    const map = readBadgeWitnessMap({
      'first-swap': { transactionIds: [TX_2] },
      'not-a-badge': { transactionIds: [TX_1] },
      'first-send': { transactionIds: [TX_1] }
    });
    expect(Object.keys(map)).toEqual(['first-send', 'first-swap']);
  });

  it('sanitizes credentials, strips unsafe keys, and enforces the 2048 byte budget', () => {
    const dirty = JSON.parse('{"__proto__":{"polluted":true},"good":{"proof":"abc","n":1}}');
    const clean = readBadgeCredentials(dirty);
    expect(clean).toEqual({ good: { proof: 'abc', n: 1 } });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const huge: Record<string, string> = {};
    for (let i = 0; i < 40; i += 1) {
      huge[`k${String(i).padStart(2, '0')}`] = 'x'.repeat(120);
    }
    const bounded = readBadgeCredentials(huge);
    expect(new TextEncoder().encode(JSON.stringify(bounded)).byteLength).toBeLessThanOrEqual(2048);
  });

  it('merges local and remote private records deterministically', () => {
    const local = readBadgeSyncPrivateRecord({
      v: 1,
      witnesses: {
        'first-send': { transactionIds: [TX_2], verifiedAt: 200 },
        'first-deposit': { transactionIds: [TX_1], bridgeProvider: 'epoch', verifiedAt: 150 }
      },
      credentials: { credA: { v: 1 } }
    });
    const remote = readBadgeSyncPrivateRecord({
      v: 1,
      witnesses: {
        'first-send': { transactionIds: [TX_1], verifiedAt: 100 },
        'first-swap': {
          transactionIds: [TX_2],
          swap: { orderId: '42', offeredFaucetId: 'a', requestedFaucetId: 'b' }
        }
      },
      credentials: { credB: { v: 2 } }
    });

    const merged = mergeBadgeSyncPrivateRecords(local, remote);
    expect(merged).toEqual({
      v: 1,
      witnesses: {
        'first-deposit': { transactionIds: [TX_1.slice(2).toLowerCase()], bridgeProvider: 'epoch', verifiedAt: 150 },
        'first-send': { transactionIds: [TX_1.slice(2).toLowerCase(), TX_2], verifiedAt: 100 },
        'first-swap': {
          transactionIds: [TX_2],
          swap: { orderId: '42', offeredFaucetId: 'a', requestedFaucetId: 'b' }
        }
      },
      credentials: { credA: { v: 1 }, credB: { v: 2 } }
    });
    expect(sameBadgeSyncPrivateRecord(merged, mergeBadgeSyncPrivateRecords(remote, local))).toBe(true);
    expect(readBadgeSyncPrivateRecord('corrupt')).toEqual(emptyBadgeSyncPrivateRecord());
  });

  it('caps witness tx IDs at 16, credential keys at 32, depth at 8, and strips NaN/circular values', () => {
    const manyTxIds = Array.from({ length: 20 }, (_, i) => i.toString(16).padStart(64, '0')).reverse();
    const witness = readBadgeWitness({ transactionIds: manyTxIds });
    expect(witness?.transactionIds).toHaveLength(16);
    expect(witness?.transactionIds[0]).toBe('0'.repeat(64));
    expect(witness?.transactionIds[15]).toBe((15).toString(16).padStart(64, '0'));

    const tooManyCreds: Record<string, number> = {};
    for (let i = 0; i < 36; i += 1) {
      tooManyCreds[`k${String(i).padStart(2, '0')}`] = i;
    }
    const cappedCreds = readBadgeCredentials(tooManyCreds);
    expect(Object.keys(cappedCreds)).toHaveLength(32);
    expect(cappedCreds.k00).toBe(0);
    expect(cappedCreds.k31).toBe(31);
    expect(cappedCreds.k32).toBeUndefined();

    // Depth 8 allowed; depth 9 stripped; NaN/Infinity/unsafe/circular stripped safely.
    const nested9: Record<string, unknown> = { leaf: 'too-deep' };
    let nested: Record<string, unknown> = nested9;
    for (let d = 8; d >= 1; d -= 1) {
      nested = { [`d${d}`]: nested };
    }
    const circular: Record<string, unknown> = { keep: 'ok' };
    circular.self = circular;
    const circularArr: unknown[] = [1];
    circularArr.push(circularArr);

    const sanitized = readBadgeCredentials({
      depthTest: nested,
      numbers: [1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2],
      circular,
      circularArr,
      nestedUnsafe: JSON.parse('{"__proto__":{"pwn":true},"constructor":"bad","prototype":"bad","safe":42}')
    });
    expect(sanitized.numbers).toEqual([1, 2]);
    expect(sanitized.circular).toEqual({ keep: 'ok' });
    expect(sanitized.circularArr).toEqual([1]);
    expect(sanitized.nestedUnsafe).toEqual({ safe: 42 });
    // Traverse 8 levels down from credential value root (d1..d8 -> d8 object becomes empty after depth 8).
    let cursor = sanitized.depthTest as Record<string, unknown>;
    for (let d = 1; d <= 8; d += 1) {
      expect(cursor[`d${d}`]).toBeDefined();
      cursor = cursor[`d${d}`] as Record<string, unknown>;
    }
    expect(cursor).toEqual({});
  });

  it('merges conflicting witnesses and credentials commutatively and associatively', () => {
    const unsanitizedA = {
      transactionIds: [`0x${'F'.repeat(64)}`, 'bad-tx'],
      swap: { orderId: '20', offeredFaucetId: 'a', requestedFaucetId: 'b', extra: 'drop' },
      bridgeProvider: 'usdcx',
      verifiedAt: 300
    } as unknown as BadgeWitness;
    const b: BadgeWitness = {
      transactionIds: ['1'.repeat(64)],
      swap: { orderId: '05', offeredFaucetId: 'a', requestedFaucetId: 'b' },
      bridgeProvider: 'agglayer',
      verifiedAt: 200
    };
    const c: BadgeWitness = {
      transactionIds: ['2'.repeat(64)],
      verifiedAt: 100
    };

    const ab = mergeBadgeWitness(unsanitizedA, b);
    const ba = mergeBadgeWitness(b, unsanitizedA);
    expect(ab).toEqual(ba);
    expect(JSON.stringify(ab)).toBe(JSON.stringify(ba));
    expect(mergeBadgeWitness(ab, c)).toEqual(mergeBadgeWitness(unsanitizedA, mergeBadgeWitness(b, c)));

    const recA = readBadgeSyncPrivateRecord({
      v: 1,
      witnesses: {
        'first-swap': unsanitizedA,
        'first-deposit': { transactionIds: ['a'.repeat(64)], bridgeProvider: 'epoch' }
      },
      credentials: { zkV1: { proof: 'z-proof', rev: 2 }, onlyA: 1 }
    });
    const recB = readBadgeSyncPrivateRecord({
      v: 1,
      witnesses: { 'first-swap': b, 'first-deposit': { transactionIds: ['b'.repeat(64)], bridgeProvider: 'agglayer' } },
      credentials: { zkV1: { proof: 'a-proof', rev: 1 }, onlyB: 2 }
    });
    const recC = readBadgeSyncPrivateRecord({
      v: 1,
      witnesses: { 'first-swap': c },
      credentials: { zkV1: { proof: 'm-proof', rev: 3 }, onlyC: 3 }
    });

    const mAB = mergeBadgeSyncPrivateRecords(recA, recB);
    const mBA = mergeBadgeSyncPrivateRecords(recB, recA);
    expect(sameBadgeSyncPrivateRecord(mAB, mBA)).toBe(true);
    expect(
      sameBadgeSyncPrivateRecord(
        mergeBadgeSyncPrivateRecords(mAB, recC),
        mergeBadgeSyncPrivateRecords(recA, mergeBadgeSyncPrivateRecords(recB, recC))
      )
    ).toBe(true);
  });
});
