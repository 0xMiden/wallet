/* eslint-disable import/first */
import {
  canonicalizeGuardianPayloadJson,
  computeGuardianAuthDigest,
  FELT_ORDER,
  feltFromU64Reduced,
  formatGuardianUtcSeconds,
  MAX_SESSION_GRANT_WINDOW_SECONDS,
  normalizeCallerOrigin,
  normalizeCommitmentHex,
  normalizeGuardianEndpoint,
  normalizeSessionPublicKeyHex,
  validateAndNormalizeGuardianAuthOperation
} from './digest';

const mockAccountIdFromHex = jest.fn();
const mockAddressFromBech32 = jest.fn();
const mockAccountIdStringToSdk = jest.fn();
const mockHashElements = jest.fn();
const mockFreeTracker = jest.fn();

jest.mock('lib/miden/sdk/helpers', () => ({
  accountIdStringToSdk: (...args: unknown[]) => mockAccountIdStringToSdk(...args)
}));

jest.mock('lib/miden/sdk/normalize-miden-address', () => ({
  normalizeMidenAddress: (address: string) => address.trim()
}));

jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  const makeFelt = (value: bigint) => ({
    asInt: () => value,
    free: () => mockFreeTracker('felt')
  });
  const makeWord = (values: bigint[]) => {
    const bytes = new Uint8Array(32);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setBigUint64(8 * i, v, true));
    const hex = `0x${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}`;
    return {
      toFelts: () => values.map(makeFelt),
      toHex: () => hex,
      serialize: () => bytes,
      free: () => mockFreeTracker('word')
    };
  };
  return {
    Felt: function Felt(value: bigint) {
      if (value < 0n || value >= 0xffffffff00000001n) {
        throw new Error('non-canonical felt');
      }
      return makeFelt(value);
    },
    FeltArray: function FeltArray(elements: Array<{ asInt: () => bigint }>) {
      return {
        elements,
        free: () => mockFreeTracker('feltArray')
      };
    },
    Rpo256: {
      hashElements: (feltArray: { elements: Array<{ asInt: () => bigint }> }) => {
        const nums = feltArray.elements.map(e => e.asInt());
        mockHashElements(nums);
        // Deterministic stand-in reduction for unit tests (full Rpo256 parity runs in test/guardian-auth-digest.node.test.mjs).
        let acc = BigInt(nums.length);
        for (const n of nums) {
          acc = (acc * 1315423911n + n + 1n) % 0xffffffff00000001n;
        }
        return makeWord([acc, acc ^ 1n, acc ^ 2n, acc ^ 3n]);
      }
    },
    Word: {
      fromHex: (hex: string) => {
        const clean = hex.slice(2);
        const vals = [0, 1, 2, 3].map(idx => {
          const slice = clean.slice(idx * 16, idx * 16 + 16);
          return BigInt(`0x${slice}`) % 0xffffffff00000001n;
        });
        return makeWord(vals);
      }
    },
    AccountId: {
      fromHex: (hex: string) => mockAccountIdFromHex(hex)
    },
    Address: {
      fromBech32: (addr: string) => mockAddressFromBech32(addr)
    }
  };
});

const SIGNER = `0x${'11'.repeat(32)}`;
const GUARDIAN = `0x${'22'.repeat(32)}`;
const SESSION_KEY = `0x02${'33'.repeat(32)}`;

beforeEach(() => {
  jest.clearAllMocks();
  const makeAccountId = (p: bigint, s: bigint) => ({
    prefix: () => ({ asInt: () => p, free: () => mockFreeTracker('felt') }),
    suffix: () => ({ asInt: () => s, free: () => mockFreeTracker('felt') }),
    free: () => mockFreeTracker('accountId')
  });
  mockAccountIdFromHex.mockImplementation(() => makeAccountId(100n, 200n));
  mockAddressFromBech32.mockImplementation((addr: string) =>
    addr === 'mtst1fallback' ? { accountId: () => undefined } : { accountId: () => makeAccountId(300n, 400n) }
  );
  mockAccountIdStringToSdk.mockImplementation(() => makeAccountId(500n, 600n));
});

describe('guardian-auth/digest helpers', () => {
  it('validates and normalizes guardian endpoints', () => {
    expect(normalizeGuardianEndpoint('https://guardian.example/path/')).toBe('https://guardian.example/path');
    expect(normalizeGuardianEndpoint('http://localhost:3000/')).toBe('http://localhost:3000');
    expect(normalizeGuardianEndpoint('http://127.0.0.1:3001')).toBe('http://127.0.0.1:3001');
    expect(normalizeGuardianEndpoint('http://[::1]:3002')).toBe('http://[::1]:3002');

    expect(() => normalizeGuardianEndpoint(123)).toThrow('must be a string');
    expect(() => normalizeGuardianEndpoint('   ')).toThrow('invalid');
    expect(() => normalizeGuardianEndpoint(`https://a.com/${'x'.repeat(2050)}`)).toThrow('invalid');
    expect(() => normalizeGuardianEndpoint('not-a-url')).toThrow('valid URL');
    expect(() => normalizeGuardianEndpoint('user@guardian.example')).toThrow('valid URL');
    expect(() => normalizeGuardianEndpoint('https://user:pass@guardian.example')).toThrow('credentials');
    expect(() => normalizeGuardianEndpoint('https://guardian.example?a=1')).toThrow('query');
    expect(() => normalizeGuardianEndpoint('https://guardian.example#frag')).toThrow('fragment');
    expect(() => normalizeGuardianEndpoint('http://guardian.example')).toThrow('HTTPS');
    expect(() => normalizeGuardianEndpoint('ftp://guardian.example')).toThrow('HTTPS');
  });

  it('normalizes hex commitments, session public keys, UTC formatting, and caller origins', () => {
    expect(normalizeCommitmentHex(`0X${'AB'.repeat(32)}`, 'signer')).toBe(`0x${'ab'.repeat(32)}`);
    expect(() => normalizeCommitmentHex('0x1234', 'signer')).toThrow('signer');
    expect(normalizeSessionPublicKeyHex(`0X03${'EF'.repeat(32)}`)).toBe(`0x03${'ef'.repeat(32)}`);
    expect(() => normalizeSessionPublicKeyHex(`0x04${'11'.repeat(32)}`)).toThrow('SEC1');
    expect(formatGuardianUtcSeconds(1797528800)).toBe('2026-12-17 17:33:20 UTC');
    expect(feltFromU64Reduced(FELT_ORDER + 5n)).toBe(5n);

    expect(normalizeCallerOrigin('https://multisig.miden.xyz/dashboard?x=1')).toBe('https://multisig.miden.xyz');
    expect(() => normalizeCallerOrigin('   ')).toThrow('Origin is required');
    expect(() => normalizeCallerOrigin('data:text/html,hello')).toThrow('Opaque');
    expect(() => normalizeCallerOrigin('')).toThrow('Origin is required');
    expect(() => normalizeGuardianEndpoint('https://')).toThrow('valid URL');
  });

  it('canonicalizes JSON payloads and rejects invalid, oversized, or deeply nested objects', () => {
    expect(canonicalizeGuardianPayloadJson(undefined)).toEqual({
      normalizedPayload: null,
      canonicalJson: 'null'
    });
    expect(canonicalizeGuardianPayloadJson({ b: 1, a: [2, { d: true, c: 'x', n: null }], bad: Number.NaN })).toEqual({
      normalizedPayload: { b: 1, a: [2, { d: true, c: 'x', n: null }], bad: null },
      canonicalJson: '{"a":[2,{"c":"x","d":true,"n":null}],"b":1,"bad":null}'
    });

    expect(() => canonicalizeGuardianPayloadJson(1n)).toThrow('not JSON-serializable');
    expect(() => canonicalizeGuardianPayloadJson(() => {})).toThrow('not JSON-serializable');
    expect(() => canonicalizeGuardianPayloadJson({ s: 'a'.repeat(70_000) })).toThrow('maximum size');
    expect(() => canonicalizeGuardianPayloadJson({ s: '\u00e9'.repeat(35_000) })).toThrow('maximum size');

    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 66; i += 1) {
      deep = { nested: deep };
    }
    expect(() => canonicalizeGuardianPayloadJson(deep)).toThrow('maximum nesting depth');
  });

  it('validates all GuardianAuthOperation variants strictly', () => {
    const validSession = validateAndNormalizeGuardianAuthOperation({
      kind: 'sessionGrant',
      guardianEndpoint: 'https://guardian.example/',
      guardianCommitment: GUARDIAN,
      signerCommitment: SIGNER,
      sessionPublicKey: SESSION_KEY,
      issuedAt: 1000,
      expiresAt: 2000,
      network: ' testnet '
    });
    expect(validSession).toEqual({
      kind: 'sessionGrant',
      guardianEndpoint: 'https://guardian.example',
      guardianCommitment: GUARDIAN,
      signerCommitment: SIGNER,
      sessionPublicKey: SESSION_KEY,
      issuedAt: 1000,
      expiresAt: 2000,
      network: 'testnet'
    });

    expect(
      validateAndNormalizeGuardianAuthOperation({
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian.example',
        accountId: 'mtst1abc',
        timestampMs: 5,
        operation: 'default',
        legacyAccountTimestampOnly: false
      })
    ).toEqual({
      kind: 'accountRequest',
      guardianEndpoint: 'https://guardian.example',
      accountId: 'mtst1abc',
      timestampMs: 5,
      operation: 'default'
    });

    expect(() => validateAndNormalizeGuardianAuthOperation(null)).toThrow('invalid');
    expect(() => validateAndNormalizeGuardianAuthOperation([])).toThrow('invalid');
    expect(() => validateAndNormalizeGuardianAuthOperation(Object.create({}))).toThrow('invalid');
    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'unknown',
        guardianEndpoint: 'https://guardian.example'
      })
    ).toThrow('Unsupported');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'sessionGrant',
        guardianEndpoint: 'https://guardian.example',
        guardianCommitment: GUARDIAN,
        signerCommitment: SIGNER,
        sessionPublicKey: SESSION_KEY,
        issuedAt: 2000,
        expiresAt: 1000,
        network: 'testnet'
      })
    ).toThrow('validity window');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'sessionGrant',
        guardianEndpoint: 'https://guardian.example',
        guardianCommitment: GUARDIAN,
        signerCommitment: SIGNER,
        sessionPublicKey: SESSION_KEY,
        issuedAt: 1000,
        expiresAt: 1000 + MAX_SESSION_GRANT_WINDOW_SECONDS + 1,
        network: 'testnet'
      })
    ).toThrow('validity window');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'sessionGrant',
        guardianEndpoint: 'https://guardian.example',
        guardianCommitment: GUARDIAN,
        signerCommitment: SIGNER,
        sessionPublicKey: SESSION_KEY,
        issuedAt: -1,
        expiresAt: 1000,
        network: 'testnet'
      })
    ).toThrow('safe integer');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'sessionGrant',
        guardianEndpoint: 'https://guardian.example',
        guardianCommitment: GUARDIAN,
        signerCommitment: SIGNER,
        sessionPublicKey: SESSION_KEY,
        issuedAt: 100,
        expiresAt: 200,
        network: 123
      })
    ).toThrow('must be a string');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'sessionGrant',
        guardianEndpoint: 'https://guardian.example',
        guardianCommitment: GUARDIAN,
        signerCommitment: SIGNER,
        sessionPublicKey: SESSION_KEY,
        issuedAt: 100,
        expiresAt: 200,
        network: 'bad network!'
      })
    ).toThrow('network');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian.example',
        accountId: 42,
        timestampMs: 1
      })
    ).toThrow('must be a string');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian.example',
        accountId: 'mtst1abc',
        timestampMs: 1,
        operation: 'badOp'
      })
    ).toThrow('Unsupported Guardian account request operation');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian.example',
        accountId: 'mtst1abc',
        timestampMs: 1,
        legacyAccountTimestampOnly: 'yes'
      })
    ).toThrow('boolean');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian.example',
        accountId: 'mtst1abc',
        timestampMs: 1,
        legacyAccountTimestampOnly: true,
        payload: { x: 1 }
      })
    ).toThrow('legacyAccountTimestampOnly');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian.example',
        accountId: 'mtst1abc',
        timestampMs: 1,
        legacyAccountTimestampOnly: true,
        operation: 'ExecuteDeltaProposal'
      })
    ).toThrow('legacyAccountTimestampOnly');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian.example',
        accountId: '   ',
        timestampMs: 1
      })
    ).toThrow('accountId');
    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'lookup',
        guardianEndpoint: 'https://guardian.example',
        keyCommitmentHex: SIGNER,
        timestampMs: 1.5
      })
    ).toThrow('safe integer');
  });

  it('computes digests for sessionGrant, sessionRevokeAll, lookup, and all accountRequest forms', () => {
    const grantRes = computeGuardianAuthDigest(
      {
        kind: 'sessionGrant',
        guardianEndpoint: 'https://guardian.example',
        guardianCommitment: GUARDIAN,
        signerCommitment: SIGNER,
        sessionPublicKey: SESSION_KEY,
        issuedAt: 1797500000,
        expiresAt: 1797528800,
        network: 'testnet'
      },
      'https://multisig.miden.xyz/create'
    );
    expect(grantRes.wordHex).toMatch(/^0x[0-9a-f]{64}$/);
    expect(Buffer.from(grantRes.wordBytesB64, 'base64')).toHaveLength(32);

    const revokeRes = computeGuardianAuthDigest(
      {
        kind: 'sessionRevokeAll',
        guardianEndpoint: 'https://guardian.example',
        signerCommitment: SIGNER,
        timestampMs: 1797500999888
      },
      'https://multisig.miden.xyz'
    );
    expect(revokeRes.wordHex).toMatch(/^0x[0-9a-f]{64}$/);

    const lookupRes = computeGuardianAuthDigest(
      {
        kind: 'lookup',
        guardianEndpoint: 'https://guardian.example',
        keyCommitmentHex: SIGNER,
        timestampMs: 1797500123456
      },
      'https://multisig.miden.xyz'
    );
    expect(lookupRes.wordHex).toMatch(/^0x[0-9a-f]{64}$/);

    const acctHex = `0x${'1'.repeat(30)}`;
    const reqDefault = computeGuardianAuthDigest(
      {
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian.example',
        accountId: acctHex,
        timestampMs: 1797500555666,
        payload: { a: 1 }
      },
      'https://multisig.miden.xyz'
    );
    const reqExec = computeGuardianAuthDigest(
      {
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian.example',
        accountId: `0X${'1'.repeat(30)}_suffix`,
        timestampMs: 1797500555666,
        operation: 'ExecuteDeltaProposal',
        payload: { a: 1 }
      },
      'https://multisig.miden.xyz'
    );
    const reqCheck = computeGuardianAuthDigest(
      {
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian.example',
        accountId: 'mtst1regular',
        timestampMs: 1797500555666,
        operation: 'CheckDeltaProposal',
        payload: { a: 1 }
      },
      'https://multisig.miden.xyz'
    );
    const reqLegacy = computeGuardianAuthDigest(
      {
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian.example',
        accountId: 'mtst1fallback',
        timestampMs: 1797500555666,
        legacyAccountTimestampOnly: true
      },
      'https://multisig.miden.xyz'
    );

    expect(new Set([reqDefault.wordHex, reqExec.wordHex, reqCheck.wordHex, reqLegacy.wordHex]).size).toBe(4);
    expect(mockFreeTracker).toHaveBeenCalledWith('accountId');
    expect(mockFreeTracker).toHaveBeenCalledWith('word');
    expect(mockFreeTracker).toHaveBeenCalledWith('feltArray');
  });

  it('rejects control characters in endpoints/accountIds and unsupported accountRequest operations', () => {
    expect(() => normalizeGuardianEndpoint('https://guardian.example/\x01path')).toThrow(
      'Guardian endpoint is invalid'
    );
    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian.example',
        accountId: 'mtst1\x01bad',
        timestampMs: 1
      })
    ).toThrow('accountId is invalid');
    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian.example',
        accountId: 'mtst1abc',
        timestampMs: 1,
        operation: 'UnsupportedOp' as never
      })
    ).toThrow('Unsupported Guardian account request operation');
  });
});
