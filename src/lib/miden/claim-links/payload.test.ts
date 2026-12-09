import { ClaimPacketPayloadError } from './errors';
import {
  CLAIM_LINK_VERSION,
  decodeClaimPayload,
  encodeClaimLinkUrl,
  encodeClaimPayload,
  extractClaimFragmentParams,
  parseClaimLinkUrl,
  redactClaimUrl
} from './payload';

const SENDER = '0x112233445566778899001122334455';
const FAUCET = '0x998877665544332211009988776655';
const DUST_FAUCET = '0xaabbccddeeff001122334455667788';
const KEY = Uint8Array.from({ length: 16 }, (_, i) => i + 1);

describe('claim-links binary payload codec & URL parser', () => {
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

    // parseClaimLinkUrl safe null handling
    expect(parseClaimLinkUrl('')).toBeNull();
    expect(parseClaimLinkUrl('https://bread.miden.xyz/claim#v=2&p=abc')).toBeNull();
    expect(parseClaimLinkUrl('https://bread.miden.xyz/claim#v=1&p=***')).toBeNull();
    expect(parseClaimLinkUrl('not-a-claim-link')).toBeNull();
    // Truncated decoded buffer
    expect(parseClaimLinkUrl('https://bread.miden.xyz/claim#v=1&p=AQID')).toBeNull();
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
  });
});
