/* eslint-disable import/first */
import {
  computeGuardianAuthDigest,
  decodeStrictBase64,
  FELT_ORDER,
  feltFromU64Reduced,
  formatGuardianRequestPayloadPreview,
  formatGuardianUtcSeconds,
  MAX_ACCOUNT_REQUEST_PAYLOAD_BYTES,
  MAX_GUARDIAN_TIMESTAMP_MS,
  MAX_SESSION_GRANT_ORIGIN_BYTES,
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
const mockAccountRefToSdk = jest.fn();
const mockHashElements = jest.fn();
const mockFreeTracker = jest.fn();
const mockU8ToB64Spy = jest.fn((bytes: Uint8Array) => jest.requireActual('lib/shared/helpers').u8ToB64(bytes));

jest.mock('lib/shared/helpers', () => ({
  ...jest.requireActual('lib/shared/helpers'),
  u8ToB64: (bytes: Uint8Array) => mockU8ToB64Spy(bytes)
}));

jest.mock('lib/miden/sdk/helpers', () => ({
  accountIdStringToSdk: (...args: unknown[]) => mockAccountIdStringToSdk(...args),
  accountRefToSdk: (...args: unknown[]) => mockAccountRefToSdk(...args)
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
      const array = {
        elements,
        consumed: false,
        free: () => {
          if (array.consumed) throw new Error('null pointer passed to rust');
          mockFreeTracker('feltArray');
        }
      };
      return array;
    },
    Rpo256: {
      // As the SDK's WASM glue does, the hash takes ownership of the array: a later `free()` on it throws.
      hashElements: (feltArray: { elements: Array<{ asInt: () => bigint }>; consumed: boolean }) => {
        feltArray.consumed = true;
        const nums = feltArray.elements.map(e => e.asInt());
        mockHashElements(nums);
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
  mockAccountRefToSdk.mockImplementation((id: string) => {
    if (id.startsWith('0x') || id.startsWith('0X')) return makeAccountId(100n, 200n);
    if (id === 'mtst1fallback') return makeAccountId(500n, 600n);
    return makeAccountId(300n, 400n);
  });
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
    expect(() => normalizeGuardianEndpoint('https://')).toThrow('valid URL');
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
  });

  it('decodes strict Base64 payloads and safely formats payload previews', () => {
    expect(decodeStrictBase64('', 'requestPayload', MAX_ACCOUNT_REQUEST_PAYLOAD_BYTES)).toEqual({
      bytes: new Uint8Array(0),
      canonicalB64: ''
    });
    const b64 = Buffer.from('{"a":1}', 'utf8').toString('base64');
    expect(decodeStrictBase64(b64, 'requestPayload', MAX_ACCOUNT_REQUEST_PAYLOAD_BYTES).canonicalB64).toBe(b64);

    expect(() => decodeStrictBase64(123, 'requestPayload', MAX_ACCOUNT_REQUEST_PAYLOAD_BYTES)).toThrow('Base64 string');
    expect(() => decodeStrictBase64('not-valid!', 'requestPayload', MAX_ACCOUNT_REQUEST_PAYLOAD_BYTES)).toThrow(
      'invalid Base64'
    );
    // Non-canonical trailing padding bit in last base64 char
    expect(() => decodeStrictBase64('AQ=='.replace('Q', 'R'), 'requestPayload', 16)).toThrow('non-canonical');
    mockU8ToB64Spy.mockClear();
    expect(() => decodeStrictBase64('AR==', 'requestPayload', 16)).toThrow('non-canonical');
    expect(() => decodeStrictBase64('AQJ=', 'requestPayload', 16)).toThrow('non-canonical');
    expect(mockU8ToB64Spy).not.toHaveBeenCalled();
    const oversized = Buffer.alloc(MAX_ACCOUNT_REQUEST_PAYLOAD_BYTES + 1, 0x61).toString('base64');
    expect(() => decodeStrictBase64(oversized, 'requestPayload', MAX_ACCOUNT_REQUEST_PAYLOAD_BYTES)).toThrow(
      'exceeds maximum size'
    );
    const overB64Limit = Buffer.alloc(MAX_ACCOUNT_REQUEST_PAYLOAD_BYTES + 3, 0x61).toString('base64');
    expect(() => decodeStrictBase64(overB64Limit, 'requestPayload', MAX_ACCOUNT_REQUEST_PAYLOAD_BYTES)).toThrow(
      'invalid Base64'
    );

    expect(formatGuardianRequestPayloadPreview('')).toEqual({ payloadText: '(empty)', byteLength: 0 });
    expect(
      formatGuardianRequestPayloadPreview(Buffer.from('guardian.ExecuteDeltaProposal\0{"x":1}').toString('base64'))
    ).toEqual({
      action: 'guardian.ExecuteDeltaProposal',
      payloadText: '{"x":1}',
      byteLength: 37
    });
    expect(formatGuardianRequestPayloadPreview(Buffer.from('guardian.Ping\0').toString('base64'))).toEqual({
      action: 'guardian.Ping',
      payloadText: '(empty)',
      byteLength: 14
    });
    // Non-UTF-8 and bidi-control bytes render safely as hex instead of raw control characters
    expect(formatGuardianRequestPayloadPreview(Buffer.from([0xff, 0x00, 0xab]).toString('base64')).payloadText).toBe(
      '0xff00ab (3 bytes)'
    );
    expect(
      formatGuardianRequestPayloadPreview(Buffer.from('bad\u202espoof', 'utf8').toString('base64')).payloadText
    ).toMatch(/^0x626164/);
  });

  it('validates all GuardianAuthOperation variants strictly (matching OpenZeppelin/guardian#649)', () => {
    const validSession = validateAndNormalizeGuardianAuthOperation({
      version: 1,
      kind: 'sessionGrant',
      signerCommitment: SIGNER,
      grant: {
        guardianCommitment: GUARDIAN,
        signerCommitment: SIGNER,
        sessionPublicKey: SESSION_KEY,
        origin: 'https://multisig.miden.xyz',
        issuedAt: 1000,
        expiresAt: 2000,
        network: 'testnet'
      }
    });
    expect(validSession).toEqual({
      version: 1,
      kind: 'sessionGrant',
      signerCommitment: SIGNER,
      grant: {
        guardianCommitment: GUARDIAN,
        signerCommitment: SIGNER,
        sessionPublicKey: SESSION_KEY,
        origin: 'https://multisig.miden.xyz',
        issuedAt: 1000,
        expiresAt: 2000,
        network: 'testnet'
      }
    });

    for (const nonCanonicalOrigin of [
      'https://multisig.miden.xyz/extra',
      'https://multisig.miden.xyz/',
      'https://multisig.miden.xyz:443',
      'https://Multisig.Miden.xyz',
      ' https://multisig.miden.xyz ',
      `https://${'a'.repeat(250)}.example`
    ]) {
      expect(() =>
        validateAndNormalizeGuardianAuthOperation({
          version: 1,
          kind: 'sessionGrant',
          signerCommitment: SIGNER,
          grant: {
            guardianCommitment: GUARDIAN,
            signerCommitment: SIGNER,
            sessionPublicKey: SESSION_KEY,
            origin: nonCanonicalOrigin,
            issuedAt: 1000,
            expiresAt: 2000,
            network: 'testnet'
          }
        })
      ).toThrow(/origin/i);
    }

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        version: 1,
        kind: 'sessionGrant',
        signerCommitment: SIGNER,
        grant: {
          guardianCommitment: GUARDIAN,
          signerCommitment: SIGNER,
          sessionPublicKey: SESSION_KEY,
          origin: 'https://multisig.miden.xyz',
          issuedAt: 1000,
          expiresAt: 2000,
          network: ' testnet '
        }
      })
    ).toThrow('network is invalid');

    for (const largePayloadLen of [65_537, 100_000]) {
      const largeB64 = Buffer.alloc(largePayloadLen, 0x61).toString('base64');
      expect(
        validateAndNormalizeGuardianAuthOperation({
          kind: 'accountRequest',
          signerCommitment: SIGNER,
          accountId: 'mtst1abc',
          timestamp: 1_700_000_000_000,
          requestPayload: largeB64
        }).kind
      ).toBe('accountRequest');
    }

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'accountRequest',
        signerCommitment: SIGNER,
        accountId: 'mtst1abc',
        timestamp: MAX_GUARDIAN_TIMESTAMP_MS + 1
      })
    ).toThrow('out of range');
    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'lookup',
        signerCommitment: SIGNER,
        keyCommitment: SIGNER,
        timestampMs: Number.MAX_SAFE_INTEGER
      })
    ).toThrow('out of range');
    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'sessionRevokeAll',
        signerCommitment: SIGNER,
        timestampMs: MAX_GUARDIAN_TIMESTAMP_MS + 1
      })
    ).toThrow('out of range');
    expect(MAX_SESSION_GRANT_ORIGIN_BYTES).toBe(256);

    expect(
      validateAndNormalizeGuardianAuthOperation({
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian.example/',
        signerCommitment: SIGNER,
        accountId: 'mtst1abc',
        timestamp: 5
      })
    ).toEqual({
      kind: 'accountRequest',
      guardianEndpoint: 'https://guardian.example',
      signerCommitment: SIGNER,
      accountId: 'mtst1abc',
      timestamp: 5
    });

    expect(() => validateAndNormalizeGuardianAuthOperation(null)).toThrow('invalid');
    expect(() => validateAndNormalizeGuardianAuthOperation([])).toThrow('invalid');
    expect(() => validateAndNormalizeGuardianAuthOperation(Object.create({}))).toThrow('invalid');
    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        version: 2,
        kind: 'lookup',
        signerCommitment: SIGNER,
        keyCommitment: SIGNER,
        timestampMs: 1
      })
    ).toThrow('version');
    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'unknown',
        signerCommitment: SIGNER
      })
    ).toThrow('Unsupported');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'sessionGrant',
        signerCommitment: SIGNER,
        grant: {
          guardianCommitment: GUARDIAN,
          signerCommitment: `0x${'99'.repeat(32)}`,
          sessionPublicKey: SESSION_KEY,
          issuedAt: 1000,
          expiresAt: 2000,
          network: 'testnet'
        }
      })
    ).toThrow('does not match');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'sessionGrant',
        signerCommitment: SIGNER,
        grant: {
          guardianCommitment: GUARDIAN,
          signerCommitment: SIGNER,
          sessionPublicKey: SESSION_KEY,
          origin: '',
          issuedAt: 1000,
          expiresAt: 2000,
          network: 'testnet'
        }
      })
    ).toThrow('origin');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'sessionGrant',
        signerCommitment: SIGNER,
        grant: {
          guardianCommitment: GUARDIAN,
          signerCommitment: SIGNER,
          sessionPublicKey: SESSION_KEY,
          issuedAt: 2000,
          expiresAt: 1000,
          network: 'testnet'
        }
      })
    ).toThrow('validity window');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'sessionGrant',
        signerCommitment: SIGNER,
        grant: {
          guardianCommitment: GUARDIAN,
          signerCommitment: SIGNER,
          sessionPublicKey: SESSION_KEY,
          issuedAt: 1000,
          expiresAt: 1000 + MAX_SESSION_GRANT_WINDOW_SECONDS + 1,
          network: 'testnet'
        }
      })
    ).toThrow('validity window');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'sessionGrant',
        signerCommitment: SIGNER,
        grant: {
          guardianCommitment: GUARDIAN,
          signerCommitment: SIGNER,
          sessionPublicKey: SESSION_KEY,
          issuedAt: 100,
          expiresAt: 200,
          network: 'bad network!'
        }
      })
    ).toThrow('network');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'lookup',
        signerCommitment: SIGNER,
        keyCommitment: `0x${'22'.repeat(32)}`,
        timestampMs: 1
      })
    ).toThrow('does not match');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'lookup',
        signerCommitment: SIGNER,
        keyCommitment: SIGNER,
        timestampMs: 1.5
      })
    ).toThrow('safe integer');

    expect(() =>
      validateAndNormalizeGuardianAuthOperation({
        kind: 'accountRequest',
        signerCommitment: SIGNER,
        accountId: 'mtst1\x01bad',
        timestamp: 1
      })
    ).toThrow('accountId is invalid');
  });

  it('computes digests for all kinds, enforces digest & grant origin checks, and frees WASM handles', () => {
    const grantRes = computeGuardianAuthDigest(
      {
        kind: 'sessionGrant',
        guardianEndpoint: 'https://guardian.example',
        signerCommitment: SIGNER,
        grant: {
          guardianCommitment: GUARDIAN,
          signerCommitment: SIGNER,
          sessionPublicKey: SESSION_KEY,
          issuedAt: 1797500000,
          expiresAt: 1797528800,
          network: 'testnet'
        }
      },
      'https://multisig.miden.xyz/create'
    );
    expect(grantRes.wordHex).toMatch(/^0x[0-9a-f]{64}$/);
    expect(Buffer.from(grantRes.wordBytesB64, 'base64')).toHaveLength(32);

    expect(() =>
      computeGuardianAuthDigest(
        {
          kind: 'sessionGrant',
          signerCommitment: SIGNER,
          grant: {
            guardianCommitment: GUARDIAN,
            signerCommitment: SIGNER,
            sessionPublicKey: SESSION_KEY,
            origin: 'https://other.example',
            issuedAt: 1797500000,
            expiresAt: 1797528800,
            network: 'testnet'
          }
        },
        'https://multisig.miden.xyz'
      )
    ).toThrow('origin does not match');

    const revokeRes = computeGuardianAuthDigest(
      {
        kind: 'sessionRevokeAll',
        signerCommitment: SIGNER,
        timestampMs: 1797500999888
      },
      'https://multisig.miden.xyz'
    );
    expect(revokeRes.wordHex).toMatch(/^0x[0-9a-f]{64}$/);

    const lookupRes = computeGuardianAuthDigest(
      {
        kind: 'lookup',
        signerCommitment: SIGNER,
        keyCommitment: SIGNER,
        timestampMs: 1797500123456,
        digest: undefined
      },
      'https://multisig.miden.xyz'
    );
    expect(lookupRes.wordHex).toMatch(/^0x[0-9a-f]{64}$/);

    const acctHex = `0x${'1'.repeat(30)}`;
    const reqWithPayload = computeGuardianAuthDigest(
      {
        kind: 'accountRequest',
        signerCommitment: SIGNER,
        accountId: acctHex,
        timestamp: 1797500555666,
        requestPayload: Buffer.from('{"a":1}').toString('base64')
      },
      'https://multisig.miden.xyz'
    );
    const reqEmptyPayload = computeGuardianAuthDigest(
      {
        kind: 'accountRequest',
        signerCommitment: SIGNER,
        accountId: 'mtst1regular',
        timestamp: 1797500555666,
        requestPayload: ''
      },
      'https://multisig.miden.xyz'
    );
    const reqNoPayload = computeGuardianAuthDigest(
      {
        kind: 'accountRequest',
        signerCommitment: SIGNER,
        accountId: 'mtst1fallback',
        timestamp: 1797500555666
      },
      'https://multisig.miden.xyz'
    );

    expect(new Set([reqWithPayload.wordHex, reqEmptyPayload.wordHex, reqNoPayload.wordHex]).size).toBe(3);

    // Matching client digest passes; mismatching digest fails closed
    const matched = computeGuardianAuthDigest(
      {
        kind: 'lookup',
        signerCommitment: SIGNER,
        keyCommitment: SIGNER,
        timestampMs: 1797500123456,
        digest: lookupRes.wordHex.toUpperCase().replace('0X', '0x')
      },
      'https://multisig.miden.xyz'
    );
    expect(matched.wordHex).toBe(lookupRes.wordHex);

    expect(() =>
      computeGuardianAuthDigest(
        {
          kind: 'lookup',
          signerCommitment: SIGNER,
          keyCommitment: SIGNER,
          timestampMs: 1797500123456,
          digest: `0x${'ff'.repeat(32)}`
        },
        'https://multisig.miden.xyz'
      )
    ).toThrow('does not match the reconstructed request');

    expect(mockFreeTracker).toHaveBeenCalledWith('accountId');
    expect(mockFreeTracker).toHaveBeenCalledWith('word');
    expect(mockFreeTracker).not.toHaveBeenCalledWith('feltArray');
  });

  it('skips handle free on WebAssembly traps and avoids redundant atob passes across validate, digest, and preview', () => {
    const trapAccFree = jest.fn();
    mockAccountRefToSdk.mockImplementationOnce(() => ({
      prefix: () => {
        throw new WebAssembly.RuntimeError('unreachable');
      },
      suffix: () => ({ asInt: () => 2n, free: () => mockFreeTracker('felt') }),
      free: trapAccFree
    }));
    expect(() =>
      computeGuardianAuthDigest(
        {
          kind: 'accountRequest',
          signerCommitment: SIGNER,
          accountId: 'mtst1trap',
          timestamp: 1_700_000_000_000
        },
        'https://multisig.miden.xyz'
      )
    ).toThrow(WebAssembly.RuntimeError);
    expect(trapAccFree).not.toHaveBeenCalled();

    const feltFreeBefore = mockFreeTracker.mock.calls.filter(c => c[0] === 'feltArray').length;
    mockHashElements.mockImplementationOnce(() => {
      throw new WebAssembly.RuntimeError('unreachable');
    });
    expect(() =>
      computeGuardianAuthDigest(
        {
          kind: 'lookup',
          signerCommitment: SIGNER,
          keyCommitment: SIGNER,
          timestampMs: 1_700_000_000_000
        },
        'https://multisig.miden.xyz'
      )
    ).toThrow(WebAssembly.RuntimeError);
    const feltFreeAfter = mockFreeTracker.mock.calls.filter(c => c[0] === 'feltArray').length;
    expect(feltFreeAfter).toBe(feltFreeBefore);

    const payloadBytes = Uint8Array.from(Buffer.from('{"a":1}', 'utf8'));
    const payloadB64 = Buffer.from(payloadBytes).toString('base64');
    const atobSpy = jest.spyOn(globalThis, 'atob');
    try {
      const normNonEmpty = validateAndNormalizeGuardianAuthOperation({
        version: 1,
        kind: 'accountRequest',
        signerCommitment: SIGNER,
        accountId: 'mtst1regular',
        timestamp: 1_700_000_000_000,
        requestPayload: payloadB64
      });
      const normEmpty = validateAndNormalizeGuardianAuthOperation({
        version: 1,
        kind: 'accountRequest',
        signerCommitment: SIGNER,
        accountId: 'mtst1regular',
        timestamp: 1_700_000_000_000,
        requestPayload: ''
      });
      expect(atobSpy).toHaveBeenCalledTimes(0);

      const digestNonEmpty = computeGuardianAuthDigest(normNonEmpty, 'https://multisig.miden.xyz') as {
        requestPayloadBytes?: Uint8Array;
      };
      expect(atobSpy).toHaveBeenCalledTimes(1);
      expect(digestNonEmpty.requestPayloadBytes).toEqual(payloadBytes);

      const preview = formatGuardianRequestPayloadPreview(digestNonEmpty.requestPayloadBytes as unknown as string);
      expect(preview).toEqual({ payloadText: '{"a":1}', byteLength: payloadBytes.length });
      expect(atobSpy).toHaveBeenCalledTimes(1);

      const digestEmpty = computeGuardianAuthDigest(normEmpty, 'https://multisig.miden.xyz') as {
        requestPayloadBytes?: Uint8Array;
      };
      expect(digestEmpty.requestPayloadBytes).toEqual(new Uint8Array(0));
      expect(formatGuardianRequestPayloadPreview(digestEmpty.requestPayloadBytes as unknown as string)).toEqual({
        payloadText: '(empty)',
        byteLength: 0
      });

      const digestOmitted = computeGuardianAuthDigest(
        {
          kind: 'accountRequest',
          signerCommitment: SIGNER,
          accountId: 'mtst1regular',
          timestamp: 1_700_000_000_000
        },
        'https://multisig.miden.xyz'
      ) as { requestPayloadBytes?: Uint8Array };
      expect(digestOmitted.requestPayloadBytes).toBeUndefined();
    } finally {
      atobSpy.mockRestore();
    }
  });
});
