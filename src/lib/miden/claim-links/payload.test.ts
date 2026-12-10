import { ClaimPacketPayloadError } from './errors';
import * as ClaimLinks from './index';
import {
  CLAIM_LINK_VERSION,
  crc16CcittFalse,
  decodeClaimPayload,
  encodeClaimLinkUrl,
  encodeClaimPayload,
  extractClaimFragmentParams,
  parseClaimLinkUrl,
  redactClaimUrl,
  sanitizeClaimMemo
} from './payload';

const SENDER = '0x112233445566778899001122334455';
const FAUCET = '0x998877665544332211009988776655';
const DUST_FAUCET = '0xaabbccddeeff001122334455667788';
const KEY = Uint8Array.from({ length: 16 }, (_, i) => i + 1);

describe('claim-links binary payload codec & URL parser', () => {
  const withCrc = (buf: Uint8Array): Uint8Array => {
    const next = buf.slice();
    const crc = crc16CcittFalse(next.subarray(0, next.length - 2));
    next[next.length - 2] = (crc >> 8) & 0xff;
    next[next.length - 1] = crc & 0xff;
    return next;
  };

  it('round-trips group equal-split packet across all optional fields', () => {
    const url = encodeClaimLinkUrl({
      mode: 'group',
      network: 'testnet',
      slotCount: 5,
      slotIndex: 0,
      createdAtBlock: 12_345,
      reclaimHeight: 50_000,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      feeDustFaucetIdHex: DUST_FAUCET,
      feeDustPerSlot: 300n,
      amounts: [1_000n, 1_000n, 1_000n, 1_000n, 1_000n],
      keyBytes: KEY,
      memo: 'Happy New Year 🧧',
      previewSymbol: 'USDCx',
      previewDecimals: 6
    });

    expect(url.startsWith(`https://bread.miden.xyz/claim#v=${CLAIM_LINK_VERSION}&p=`)).toBe(true);

    const parsed = parseClaimLinkUrl(url);
    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({
      version: 1,
      mode: 'group',
      network: 'testnet',
      equalSplit: true,
      slotCount: 5,
      slotIndex: 0,
      createdAtBlock: 12_345,
      reclaimHeight: 50_000,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      feeDustFaucetIdHex: DUST_FAUCET,
      feeDustPerSlot: 300n,
      amounts: [1_000n, 1_000n, 1_000n, 1_000n, 1_000n],
      memo: 'Happy New Year 🧧',
      previewSymbol: 'USDCx',
      previewDecimals: 6
    });
    expect(parsed?.keyBytes).toEqual(KEY);
  });

  it('round-trips group lucky-split packet and individual link mode across networks', () => {
    const groupRandomUrl = encodeClaimLinkUrl(
      {
        mode: 'group',
        network: 'mainnet',
        slotCount: 3,
        slotIndex: 0,
        createdAtBlock: 999,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [100n, 250n, 650n],
        keyBytes: KEY
      },
      'miden://claim'
    );
    const parsedRandom = parseClaimLinkUrl(groupRandomUrl);
    expect(parsedRandom?.network).toBe('mainnet');
    expect(parsedRandom?.equalSplit).toBe(false);
    expect(parsedRandom?.amounts).toEqual([100n, 250n, 650n]);

    const indUrl = encodeClaimLinkUrl({
      mode: 'individual',
      network: 'devnet',
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 42,
      reclaimHeight: 142,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      amounts: [777n],
      keyBytes: KEY
    });
    const parsedInd = parseClaimLinkUrl(`#${extractClaimFragmentParams(indUrl)}`);
    expect(parsedInd?.mode).toBe('individual');
    expect(parsedInd?.network).toBe('devnet');
    expect(parsedInd?.slotCount).toBe(1);
    expect(parsedInd?.amounts).toEqual([777n]);

    const localRaw = encodeClaimLinkUrl({
      mode: 'individual',
      network: 'local',
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 1,
      reclaimHeight: 0,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      amounts: [50n],
      keyBytes: KEY
    });
    expect(parseClaimLinkUrl(extractClaimFragmentParams(localRaw)!)?.network).toBe('local');
  });

  it('enforces strict encode/decode validation and rejects malformed inputs', () => {
    const valid = encodeClaimPayload({
      mode: 'group',
      network: 'testnet',
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 1,
      reclaimHeight: 0,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      amounts: [10n],
      keyBytes: KEY
    });

    // Empty / oversized / trailing byte / wrong version / invalid network code
    expect(() => decodeClaimPayload(new Uint8Array(0))).toThrow(ClaimPacketPayloadError);
    expect(() => decodeClaimPayload(new Uint8Array(600))).toThrow(ClaimPacketPayloadError);
    expect(() => decodeClaimPayload(Uint8Array.from([...valid, 0]))).toThrow(ClaimPacketPayloadError);
    const badVer = valid.slice();
    badVer[0] = 2;
    expect(() => decodeClaimPayload(badVer)).toThrow(ClaimPacketPayloadError);
    const badNet = valid.slice();
    badNet[1] = (badNet[1]! & 0x1f) | (7 << 5);
    expect(() => decodeClaimPayload(badNet)).toThrow(ClaimPacketPayloadError);

    // Individual mode constraints
    expect(() =>
      encodeClaimPayload({
        mode: 'individual',
        network: 'testnet',
        slotCount: 2,
        slotIndex: 0,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [10n, 10n],
        keyBytes: KEY
      })
    ).toThrow(ClaimPacketPayloadError);

    expect(() =>
      encodeClaimPayload({
        mode: 'group',
        network: 'testnet',
        slotCount: 2,
        slotIndex: 1,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [10n, 10n],
        keyBytes: KEY
      })
    ).toThrow(ClaimPacketPayloadError);

    expect(() =>
      encodeClaimPayload({
        mode: 'group',
        network: 'testnet',
        slotCount: 1,
        slotIndex: 0,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [0n],
        keyBytes: KEY
      })
    ).toThrow(ClaimPacketPayloadError);

    expect(() =>
      encodeClaimPayload({
        mode: 'group',
        network: 'testnet',
        slotCount: 1,
        slotIndex: 0,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [10n],
        keyBytes: KEY,
        memo: 'a'.repeat(65)
      })
    ).toThrow(ClaimPacketPayloadError);

    expect(() =>
      encodeClaimPayload({
        mode: 'group',
        network: 'testnet',
        slotCount: 1,
        slotIndex: 0,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [10n],
        keyBytes: KEY,
        previewSymbol: 'TOO_LONG_SYMB',
        previewDecimals: 6
      })
    ).toThrow(ClaimPacketPayloadError);

    expect(() =>
      encodeClaimPayload({
        mode: 'group',
        network: 'testnet',
        slotCount: 1,
        slotIndex: 0,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [10n],
        keyBytes: KEY,
        previewSymbol: 'ETH',
        previewDecimals: 19
      })
    ).toThrow(ClaimPacketPayloadError);

    expect(() =>
      encodeClaimPayload({
        mode: 'group',
        network: 'testnet',
        slotCount: 1,
        slotIndex: 0,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [10n],
        keyBytes: KEY,
        previewSymbol: 'ETH',
        previewDecimals: -1
      })
    ).toThrow(ClaimPacketPayloadError);

    // Crafted payload with previewDecimals = 19 fails decode
    const validDec18 = encodeClaimPayload({
      mode: 'group',
      network: 'testnet',
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 1,
      reclaimHeight: 0,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      amounts: [10n],
      keyBytes: KEY,
      previewSymbol: 'ETH',
      previewDecimals: 18
    });
    const tampered = new Uint8Array(validDec18);
    // Trailing layout: previewDecimals(1) + symbolLen(1) + ETH(3) + CRC(2) -> previewDecimals is at length - 7
    tampered[tampered.length - 7] = 19;
    expect(() => decodeClaimPayload(tampered)).toThrow(/CRC-16 checksum mismatch/);
    expect(() => decodeClaimPayload(withCrc(tampered))).toThrow(/Preview decimals 19 exceed 18/);

    // parseClaimLinkUrl safe null handling
    expect(ClaimLinks.parseClaimLinkUrl).toBe(parseClaimLinkUrl);
    expect(parseClaimLinkUrl('')).toBeNull();
    expect(parseClaimLinkUrl('https://bread.miden.xyz/claim#v=2&p=abc')).toBeNull();
    expect(parseClaimLinkUrl('https://bread.miden.xyz/claim#v=1&p=***')).toBeNull();
    expect(parseClaimLinkUrl('not-a-claim-link')).toBeNull();
    // Truncated decoded buffer
    expect(parseClaimLinkUrl('https://bread.miden.xyz/claim#v=1&p=AQID')).toBeNull();
    // Invalid base64 padding (len % 4 === 1 -> atob catch)
    expect(parseClaimLinkUrl('https://bread.miden.xyz/claim#v=1&p=A')).toBeNull();
    // Slot count 0 & equal-split zero slot amount
    const eqEncoded = encodeClaimPayload({
      mode: 'group',
      network: 'testnet',
      slotCount: 2,
      slotIndex: 0,
      createdAtBlock: 1,
      reclaimHeight: 0,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      amounts: [10n, 10n],
      keyBytes: KEY
    });
    const zeroCount = eqEncoded.slice();
    zeroCount[2] = 0;
    expect(() => decodeClaimPayload(withCrc(zeroCount))).toThrow(/Invalid slotCount/);
    const zeroEqAmount = eqEncoded.slice();
    // Header(4)+created(4)+reclaim(4)+sender(15)+faucet(15) = 42..50 is equal u64 amount
    zeroEqAmount.fill(0, 42, 50);
    expect(() => decodeClaimPayload(withCrc(zeroEqAmount))).toThrow(/Slot amount must be >= 1/);

    // Invalid slotCount / amounts mismatch / keyBytes length
    for (const badInput of [
      {
        mode: 'group' as const,
        network: 'testnet' as const,
        slotCount: 0,
        slotIndex: 0,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [10n],
        keyBytes: KEY
      },
      {
        mode: 'group' as const,
        network: 'testnet' as const,
        slotCount: 2,
        slotIndex: 0,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [10n],
        keyBytes: KEY
      },
      {
        mode: 'group' as const,
        network: 'testnet' as const,
        slotCount: 1,
        slotIndex: 0,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [10n],
        keyBytes: new Uint8Array(8)
      }
    ]) {
      expect(() => encodeClaimPayload(badInput)).toThrow(ClaimPacketPayloadError);
    }

    // Zero feeDustPerSlot omits dust cleanly
    const noDustDecoded = decodeClaimPayload(
      encodeClaimPayload({
        mode: 'group',
        network: 'testnet',
        slotCount: 1,
        slotIndex: 0,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        feeDustFaucetIdHex: DUST_FAUCET,
        feeDustPerSlot: 0n,
        amounts: [10n],
        keyBytes: KEY
      })
    );
    expect(noDustDecoded.feeDustFaucetIdHex).toBeUndefined();

    // Crafted binary decode edge failures: CRC mismatch, wrong slotIndex in group, zero amount, zero dust, truncated
    const twoSlot = encodeClaimPayload({
      mode: 'group',
      network: 'testnet',
      slotCount: 2,
      slotIndex: 0,
      createdAtBlock: 1,
      reclaimHeight: 0,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      feeDustFaucetIdHex: DUST_FAUCET,
      feeDustPerSlot: 100n,
      amounts: [10n, 20n],
      keyBytes: KEY,
      previewSymbol: 'MIDEN',
      previewDecimals: 6,
      memo: 'hi'
    });

    // Uncorrected bit flip fails CRC check
    const crcFlipped = twoSlot.slice();
    crcFlipped[8] = (crcFlipped[8] ?? 0) ^ 0x01;
    expect(() => decodeClaimPayload(crcFlipped)).toThrow(/checksum mismatch/);

    const indBadCount = twoSlot.slice();
    indBadCount[1] = indBadCount[1]! | 0x01; // individual flag with slotCount=2
    expect(() => decodeClaimPayload(withCrc(indBadCount))).toThrow(ClaimPacketPayloadError);

    const badSlotIdx = twoSlot.slice();
    badSlotIdx[3] = 5; // slotIndex >= slotCount
    expect(() => decodeClaimPayload(withCrc(badSlotIdx))).toThrow(ClaimPacketPayloadError);

    const groupNonZeroIdx = twoSlot.slice();
    groupNonZeroIdx[3] = 1; // slotIndex 1 in group mode
    expect(() => decodeClaimPayload(withCrc(groupNonZeroIdx))).toThrow(ClaimPacketPayloadError);

    // Zero feeDustPerSlot at offset 4+8+30+15 = 57..65
    const zeroDust = twoSlot.slice();
    zeroDust.fill(0, 57, 65);
    expect(() => decodeClaimPayload(withCrc(zeroDust))).toThrow(ClaimPacketPayloadError);

    // Truncated mid-buffer & zero amount
    expect(() => decodeClaimPayload(twoSlot.subarray(0, 60))).toThrow(ClaimPacketPayloadError);
    const zeroAmount = twoSlot.slice();
    zeroAmount.fill(0, 65, 73);
    expect(() => decodeClaimPayload(withCrc(zeroAmount))).toThrow(ClaimPacketPayloadError);
    expect(() => decodeClaimPayload(twoSlot.subarray(0, 75))).toThrow(ClaimPacketPayloadError);

    // Bad symbol len (= 0 and > 12) and invalid UTF-8 symbol / memo
    const symZeroOffset = 65 + 16 + 16 + 1;
    const badSymZero = twoSlot.slice();
    badSymZero[symZeroOffset] = 0;
    expect(() => decodeClaimPayload(withCrc(badSymZero))).toThrow(ClaimPacketPayloadError);
    const badSymUtf8 = twoSlot.slice();
    badSymUtf8[symZeroOffset + 1] = 0xff;
    expect(() => decodeClaimPayload(withCrc(badSymUtf8))).toThrow(ClaimPacketPayloadError);

    const memoLenOffset = symZeroOffset + 1 + 5;
    const badMemoLen = twoSlot.slice();
    badMemoLen[memoLenOffset] = 0;
    expect(() => decodeClaimPayload(withCrc(badMemoLen))).toThrow(ClaimPacketPayloadError);
    const badMemoUtf8 = twoSlot.slice();
    badMemoUtf8[memoLenOffset + 1] = 0xff;
    expect(() => decodeClaimPayload(withCrc(badMemoUtf8))).toThrow(ClaimPacketPayloadError);
    expect(() => decodeClaimPayload(twoSlot.subarray(0, twoSlot.length - 1))).toThrow(ClaimPacketPayloadError);
  });

  it('sanitizes URLs, phishing domains, HTML brackets, and bidi controls out of memos', () => {
    expect(sanitizeClaimMemo(undefined)).toBeUndefined();
    expect(sanitizeClaimMemo('   \u202E<>   ')).toBeUndefined();
    expect(sanitizeClaimMemo('Visit https://evil.com/claim or www.phish.xyz now!')).toBe('Visit or now!');
    expect(sanitizeClaimMemo('Free airdrop at scam-drop.click <script>')).toBe('Free airdrop at script');
    expect(sanitizeClaimMemo('Lunar\u0007\u202E Gift\n2026')).toBe('Lunar Gift 2026');

    const withBidiSym = encodeClaimPayload({
      mode: 'group',
      network: 'testnet',
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 1,
      reclaimHeight: 0,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      amounts: [10n],
      keyBytes: KEY,
      previewSymbol: 'U\u202ESx',
      previewDecimals: 6
    });
    expect(decodeClaimPayload(withBidiSym).previewSymbol).toBe('U Sx');

    const emptySymInput = encodeClaimPayload({
      mode: 'group',
      network: 'testnet',
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 1,
      reclaimHeight: 0,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      amounts: [10n],
      keyBytes: KEY,
      previewSymbol: '\u202E<>',
      previewDecimals: 6
    });
    expect(decodeClaimPayload(emptySymInput).previewSymbol).toBeUndefined();

    // Manually forged 5-byte payload symbol consisting only of BiDi + HTML brackets -> rejected on decode
    const forgedBidiBase = encodeClaimPayload({
      mode: 'group',
      network: 'testnet',
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 1,
      reclaimHeight: 0,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      amounts: [10n],
      keyBytes: KEY,
      previewSymbol: 'MIDEN',
      previewDecimals: 6
    });
    const forgedBidiBytes = forgedBidiBase.slice();
    // Group equal split: header(4)+created(4)+reclaim(4)+sender(15)+faucet(15)+amount(8)+key(16)+dec(1)+symLen(1) = 68..73
    forgedBidiBytes.set([0xe2, 0x80, 0xae, 0x3c, 0x3e], 68);
    expect(() => decodeClaimPayload(withCrc(forgedBidiBytes))).toThrow(ClaimPacketPayloadError);
  });

  it('redacts claim link secrets in text and logs', () => {
    const url = encodeClaimLinkUrl({
      mode: 'group',
      network: 'testnet',
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 1,
      reclaimHeight: 0,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      amounts: [10n],
      keyBytes: KEY
    });

    const msg1 = redactClaimUrl(`Opening ${url} now`);
    expect(msg1).toBe('Opening https://bread.miden.xyz/claim#[REDACTED] now');

    const msg2 = redactClaimUrl('Pasted fragment #v=1&p=AbCdEf_123-xyz failed');
    expect(msg2).toBe('Pasted fragment #v=1&p=[REDACTED] failed');

    const msg3 = redactClaimUrl('Query ?p=AbCdEf_123-xyz&foo=bar and /CLAIM#v=1&p=secret');
    expect(msg3).toBe('Query ?p=[REDACTED]&foo=bar and /claim#[REDACTED]');
  });

  it('covers payload boundary, validation, and URL extraction error branches', () => {
    expect(ClaimLinks.extractClaimFragmentParams('   ')).toBeNull();
    expect(ClaimLinks.extractClaimFragmentParams('v=1&p=AQID')).toBe('v=1&p=AQID');
    expect(ClaimLinks.extractClaimFragmentParams('unrecognized')).toBeNull();

    const customUrl = (encodeClaimLinkUrl as (...args: unknown[]) => string)(
      {
        mode: 'individual',
        network: 'devnet',
        slotCount: 1,
        slotIndex: 0,
        createdAtBlock: 1,
        reclaimHeight: 2,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        feeDustFaucetIdHex: FAUCET,
        feeDustPerSlot: 0n,
        amounts: [10n],
        keyBytes: KEY
      },
      'https://override.test///#stale'
    );
    expect(customUrl.startsWith('https://bread.miden.xyz/claim#v=1&p=')).toBe(true);
    expect(parseClaimLinkUrl(customUrl)?.feeDustPerSlot).toBeUndefined();

    // Group mode non-zero slotIndex and individual mode slotCount != 1 encode guards
    expect(() =>
      encodeClaimPayload({
        mode: 'group',
        network: 'testnet',
        slotCount: 2,
        slotIndex: 1,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [5n, 5n],
        keyBytes: KEY
      })
    ).toThrow(ClaimPacketPayloadError);

    expect(() =>
      encodeClaimPayload({
        mode: 'individual',
        network: 'testnet',
        slotCount: 2,
        slotIndex: 0,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [5n, 5n],
        keyBytes: KEY
      })
    ).toThrow(ClaimPacketPayloadError);

    // Unsupported encode memo/symbol byte lengths & u32/u64 boundaries
    expect(() =>
      encodeClaimPayload({
        mode: 'group',
        network: 'testnet',
        slotCount: 1,
        slotIndex: 0,
        createdAtBlock: -1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [1n],
        keyBytes: KEY
      })
    ).toThrow(ClaimPacketPayloadError);

    expect(() =>
      encodeClaimPayload({
        mode: 'group',
        network: 'testnet',
        slotCount: 1,
        slotIndex: 0,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [1n],
        keyBytes: KEY,
        previewSymbol: 'TOO-LONG-SYMBOL-XYZ',
        previewDecimals: 6
      })
    ).toThrow(ClaimPacketPayloadError);

    expect(() =>
      encodeClaimPayload({
        mode: 'group',
        network: 'testnet',
        slotCount: 1,
        slotIndex: 0,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [1n],
        keyBytes: KEY,
        memo: 'M'.repeat(ClaimLinks.MAX_CLAIM_MEMO_UTF8_BYTES + 1)
      })
    ).toThrow(ClaimPacketPayloadError);

    // Decode error branches: length bounds, bad CRC, bad version, unknown network, slotIndex >= slotCount, feeDust=0
    expect(() => decodeClaimPayload(new Uint8Array(10))).toThrow(ClaimPacketPayloadError);
    expect(() => decodeClaimPayload(new Uint8Array(ClaimLinks.MAX_CLAIM_PAYLOAD_BYTES + 1))).toThrow(
      ClaimPacketPayloadError
    );

    const withDust = encodeClaimPayload({
      mode: 'group',
      network: 'testnet',
      slotCount: 2,
      slotIndex: 0,
      createdAtBlock: 1,
      reclaimHeight: 2,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      feeDustFaucetIdHex: FAUCET,
      feeDustPerSlot: 500n,
      amounts: [10n, 20n],
      keyBytes: KEY
    });

    const badCrc = withDust.slice();
    badCrc[badCrc.length - 1] = badCrc[badCrc.length - 1]! ^ 0xff;
    expect(() => decodeClaimPayload(badCrc)).toThrow(ClaimPacketPayloadError);

    const badVer = withDust.slice();
    badVer[0] = 9;
    expect(() => decodeClaimPayload(withCrc(badVer))).toThrow(ClaimPacketPayloadError);

    const badNet = withDust.slice();
    badNet[1] = (badNet[1]! & ~0b1110_0000) | (7 << 5);
    expect(() => decodeClaimPayload(withCrc(badNet))).toThrow(ClaimPacketPayloadError);

    const badSlotIdx = withDust.slice();
    badSlotIdx[3] = 2;
    expect(() => decodeClaimPayload(withCrc(badSlotIdx))).toThrow(ClaimPacketPayloadError);

    const indivMismatch = encodeClaimPayload({
      mode: 'individual',
      network: 'testnet',
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 1,
      reclaimHeight: 0,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      amounts: [10n],
      keyBytes: KEY
    });
    const badGroupSlot = indivMismatch.slice();
    badGroupSlot[1] = badGroupSlot[1]! & ~0b0000_0001; // switch individual -> group with slotIndex=0 ok; set slotCount=2 & slotIndex=1
    badGroupSlot[2] = 2;
    badGroupSlot[3] = 1;
    expect(() => decodeClaimPayload(withCrc(badGroupSlot))).toThrow(ClaimPacketPayloadError);

    const badIndivSlots = withDust.slice();
    badIndivSlots[1] = badIndivSlots[1]! | 0b0000_0001;
    expect(() => decodeClaimPayload(withCrc(badIndivSlots))).toThrow(ClaimPacketPayloadError);

    const zeroDust = withDust.slice();
    // Header(4)+created(4)+reclaim(4)+sender(15)+faucet(15)+dustFaucet(15) = 57..65 is feeDustPerSlot
    zeroDust.fill(0, 57, 65);
    expect(() => decodeClaimPayload(withCrc(zeroDust))).toThrow(ClaimPacketPayloadError);

    const zeroNonEqSlot = withDust.slice();
    // Non-equal 2 slots start at offset 65: slot0=65..73, slot1=73..81
    zeroNonEqSlot.fill(0, 73, 81);
    expect(() => decodeClaimPayload(withCrc(zeroNonEqSlot))).toThrow(ClaimPacketPayloadError);

    // Truncated body hits BinaryReader Unexpected EOF paths and overflowing memoLen throws
    expect(() => decodeClaimPayload(withCrc(withDust.subarray(0, 48)))).toThrow(ClaimPacketPayloadError);
    expect(() => decodeClaimPayload(withCrc(indivMismatch.subarray(0, 46)))).toThrow(ClaimPacketPayloadError);
    const memoOnly = encodeClaimPayload({
      mode: 'group',
      network: 'testnet',
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 1,
      reclaimHeight: 0,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      amounts: [10n],
      keyBytes: KEY,
      memo: 'hi'
    });
    const badMemoOverflow = memoOnly.slice();
    badMemoOverflow[badMemoOverflow.length - 5] = ClaimLinks.MAX_CLAIM_MEMO_UTF8_BYTES + 1;
    expect(() => decodeClaimPayload(withCrc(badMemoOverflow))).toThrow(ClaimPacketPayloadError);

    // Oversized base64url URL payload (>512 bytes), feeDustPerSlot u64 overflow, slotIndex >= slotCount,
    // decode slotCount > MAX_RED_PACKET_SLOTS, and decode previewDecimals > 18 with valid CRC
    expect(parseClaimLinkUrl(`https://bread.miden.xyz/claim#v=1&p=${'A'.repeat(700)}`)).toBeNull();
    expect(() =>
      encodeClaimPayload({
        mode: 'group',
        network: 'testnet',
        slotCount: 1,
        slotIndex: 0,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        feeDustFaucetIdHex: FAUCET,
        feeDustPerSlot: 0x1_0000_0000_0000_0000n,
        amounts: [10n],
        keyBytes: KEY
      })
    ).toThrow(ClaimPacketPayloadError);
    expect(() =>
      encodeClaimPayload({
        mode: 'group',
        network: 'testnet',
        slotCount: 1,
        slotIndex: 1,
        createdAtBlock: 1,
        reclaimHeight: 0,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [10n],
        keyBytes: KEY
      })
    ).toThrow(ClaimPacketPayloadError);

    const badSlotCount = indivMismatch.slice();
    badSlotCount[2] = 25;
    expect(() => decodeClaimPayload(withCrc(badSlotCount))).toThrow(ClaimPacketPayloadError);

    const decPreview = encodeClaimPayload({
      mode: 'group',
      network: 'testnet',
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 1,
      reclaimHeight: 0,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      amounts: [10n],
      keyBytes: KEY,
      previewSymbol: 'ETH',
      previewDecimals: 6
    });
    const badPreviewDec = decPreview.slice();
    badPreviewDec[badPreviewDec.length - 7] = 19;
    expect(() => decodeClaimPayload(withCrc(badPreviewDec))).toThrow(ClaimPacketPayloadError);
  });

  it('produces exact fixed golden URLs shared with Swift RedPacketExtensionTests parity vectors', () => {
    const groupUrl = encodeClaimLinkUrl({
      mode: 'group',
      network: 'testnet',
      slotCount: 3,
      slotIndex: 0,
      createdAtBlock: 100,
      reclaimHeight: 500,
      senderAccountIdHex: '0x111111111111111111111111111111',
      faucetIdHex: '0x222222222222222222222222222222',
      feeDustFaucetIdHex: '0x333333333333333333333333333333',
      feeDustPerSlot: 200n,
      amounts: [1_000_000n, 1_000_000n, 1_000_000n],
      keyBytes: Uint8Array.from({ length: 16 }, () => 0x44),
      memo: 'Gift',
      previewSymbol: 'USDCx',
      previewDecimals: 6
    });
    expect(groupUrl).toBe(
      'https://bread.miden.xyz/claim#v=1&p=AT4DAAAAAGQAAAH0ERERERERERERERERERERIiIiIiIiIiIiIiIiIiIiMzMzMzMzMzMzMzMzMzMzAAAAAAAAAMgAAAAAAA9CQEREREREREREREREREREREQGBVVTREN4BEdpZnRtvg'
    );
    expect(parseClaimLinkUrl(groupUrl)).toMatchObject({
      mode: 'group',
      network: 'testnet',
      slotCount: 3,
      slotIndex: 0,
      feeDustPerSlot: 200n,
      amounts: [1_000_000n, 1_000_000n, 1_000_000n],
      memo: 'Gift',
      previewSymbol: 'USDCx',
      previewDecimals: 6
    });

    const individualUrl = encodeClaimLinkUrl({
      mode: 'individual',
      network: 'mainnet',
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 42,
      reclaimHeight: 0,
      senderAccountIdHex: '0x111111111111111111111111111111',
      faucetIdHex: '0x222222222222222222222222222222',
      amounts: [777_000_000n],
      keyBytes: Uint8Array.from({ length: 16 }, (_, i) => i + 1),
      memo: 'Lucky Gift',
      previewSymbol: 'MIDEN',
      previewDecimals: 6
    });
    expect(individualUrl).toBe(
      'https://bread.miden.xyz/claim#v=1&p=AR0BAAAAACoAAAAAERERERERERERERERERERIiIiIiIiIiIiIiIiIiIiAAAAAC5QFEABAgMEBQYHCAkKCwwNDg8QBgVNSURFTgpMdWNreSBHaWZ0Ngo'
    );
    expect(parseClaimLinkUrl(individualUrl)).toMatchObject({
      mode: 'individual',
      network: 'mainnet',
      slotCount: 1,
      slotIndex: 0,
      amounts: [777_000_000n],
      memo: 'Lucky Gift',
      previewSymbol: 'MIDEN',
      previewDecimals: 6
    });
  });
});
