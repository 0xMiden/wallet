import {
  accountHex15ToBytes,
  bytes32ToLimbs,
  bytesToAccountHex15,
  bytesToFourGoldilocksFelts,
  bytesToHex,
  computePackId,
  deriveSlotMaterial,
  generateMasterKey,
  GOLDILOCKS_PRIME,
  hexToBytes,
  limbsToBytes32,
  normalizeAccountHex15,
  splitPacketAmount
} from './crypto';
import { ClaimPacketPayloadError } from './errors';

describe('claim-links crypto', () => {
  it('generates 16-byte CSPRNG keys', () => {
    const k1 = generateMasterKey();
    const k2 = generateMasterKey();
    expect(k1).toHaveLength(16);
    expect(k2).toHaveLength(16);
    expect(bytesToHex(k1)).not.toEqual(bytesToHex(k2));
  });

  it('derives deterministic 62-bit Goldilocks limbs and 31-bit tags per slot', async () => {
    const key = new Uint8Array(16).fill(0xab);
    const s0 = await deriveSlotMaterial(key, 0);
    const s0Again = await deriveSlotMaterial(key, 0);
    const s1 = await deriveSlotMaterial(key, 1);

    expect(s0).toEqual(s0Again);
    expect(s0.secretLimbs).not.toEqual(s1.secretLimbs);
    expect(s0.serialLimbs).not.toEqual(s1.serialLimbs);
    expect(s0.tag).not.toEqual(s1.tag);

    for (const limb of [...s0.secretLimbs, ...s0.serialLimbs, ...s1.secretLimbs, ...s1.serialLimbs]) {
      expect(limb >= 0n).toBe(true);
      expect(limb < GOLDILOCKS_PRIME).toBe(true);
      expect(limb < 1n << 62n).toBe(true);
    }
    expect(s0.tag).toBeGreaterThanOrEqual(0);
    expect(s0.tag).toBeLessThanOrEqual(0x7fff_ffff);
  });

  it('rejects invalid key length or slotIndex in deriveSlotMaterial', async () => {
    await expect(deriveSlotMaterial(new Uint8Array(8), 0)).rejects.toThrow(ClaimPacketPayloadError);
    await expect(deriveSlotMaterial(new Uint8Array(16), -1)).rejects.toThrow(ClaimPacketPayloadError);
    await expect(deriveSlotMaterial(new Uint8Array(16), 20)).rejects.toThrow(ClaimPacketPayloadError);
    await expect(deriveSlotMaterial(new Uint8Array(16), 1.5)).rejects.toThrow(ClaimPacketPayloadError);
  });

  it('round-trips limbsToBytes32 and rejects out-of-range limbs', () => {
    const limbs: [bigint, bigint, bigint, bigint] = [1n, 2n, 0x3fff_ffff_ffff_ffffn, GOLDILOCKS_PRIME - 1n];
    const encoded = limbsToBytes32(limbs);
    expect(encoded).toHaveLength(32);
    expect(bytes32ToLimbs(encoded)).toEqual(limbs);

    expect(() => limbsToBytes32([GOLDILOCKS_PRIME, 0n, 0n, 0n])).toThrow(ClaimPacketPayloadError);
    expect(() => limbsToBytes32([-1n, 0n, 0n, 0n])).toThrow(ClaimPacketPayloadError);
    expect(() => bytes32ToLimbs(new Uint8Array(31))).toThrow(ClaimPacketPayloadError);

    const badBuf = new Uint8Array(32);
    new DataView(badBuf.buffer).setBigUint64(0, GOLDILOCKS_PRIME, false);
    expect(() => bytes32ToLimbs(badBuf)).toThrow(ClaimPacketPayloadError);
    expect(() => bytesToFourGoldilocksFelts(new Uint8Array(16))).toThrow(ClaimPacketPayloadError);
  });

  it('conserves exact integer sums in equal and random split modes', () => {
    const equal = splitPacketAmount(100n, 3, 'equal');
    expect(equal).toEqual([34n, 33n, 33n]);
    expect(equal.reduce((a, b) => a + b, 0n)).toBe(100n);

    expect(splitPacketAmount(50n, 1, 'random')).toEqual([50n]);

    const luckyLow = splitPacketAmount(10_000n, 5, 'random', () => 0);
    expect(luckyLow).toHaveLength(5);
    expect(luckyLow.every(v => v >= 1n)).toBe(true);
    expect(luckyLow.reduce((a, b) => a + b, 0n)).toBe(10_000n);

    const luckyHigh = splitPacketAmount(10_000_000_000_000n, 4, 'random', () => 0.99);
    expect(luckyHigh).toHaveLength(4);
    expect(luckyHigh.every(v => v >= 1n)).toBe(true);
    expect(luckyHigh.reduce((a, b) => a + b, 0n)).toBe(10_000_000_000_000n);

    // Works with default crypto RNG and tight span (= 0 when totalAmount === slotCount)
    const minSplit = splitPacketAmount(5n, 5, 'random', () => 0);
    expect(minSplit).toEqual([1n, 1n, 1n, 1n, 1n]);
    const defaultLucky = splitPacketAmount(1_000n, 4, 'random');
    expect(defaultLucky.reduce((a, b) => a + b, 0n)).toBe(1_000n);

    expect(() => splitPacketAmount(10n, 0, 'equal')).toThrow(ClaimPacketPayloadError);
    expect(() => splitPacketAmount(100n, 21, 'equal')).toThrow(ClaimPacketPayloadError);
    expect(() => splitPacketAmount(4n, 5, 'equal')).toThrow(ClaimPacketPayloadError);
  });

  it('computes order-independent packId from noteIds without secret key', async () => {
    const a = await computePackId(['0xbbb', '0xaaa']);
    const b = await computePackId(['0xAAA', '0xbbb ']);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    await expect(computePackId([])).rejects.toThrow(ClaimPacketPayloadError);
  });

  it('normalizes 15-byte Miden hex ids and validates hex inputs', () => {
    const norm = normalizeAccountHex15('0xABCD');
    expect(norm).toBe('0x00000000000000000000000000abcd');
    const bytes = accountHex15ToBytes(norm);
    expect(bytes).toHaveLength(15);
    expect(bytesToAccountHex15(bytes)).toBe(norm);

    expect(hexToBytes('0x010a')).toEqual(Uint8Array.of(1, 10));
    expect(() => hexToBytes('0x123')).toThrow(ClaimPacketPayloadError);
    expect(() => hexToBytes('zzzz')).toThrow(ClaimPacketPayloadError);
    expect(() => normalizeAccountHex15('not-hex')).toThrow(ClaimPacketPayloadError);
    expect(() => bytesToAccountHex15(new Uint8Array(14))).toThrow(ClaimPacketPayloadError);
  });
});
