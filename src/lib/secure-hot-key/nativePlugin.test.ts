/**
 * Wrapper-level test for the native hot-key path. This does NOT validate
 * byte-for-byte ECDSA wire-format parity against the WASM SDK — that gate is
 * the manual on-device run. What we do guard here:
 *  - iOS and Android both forward generate / sign / delete to the HotKey
 *    plugin (same wire format on both platforms, see HotKeyPlugin.swift /
 *    HotKeyPlugin.kt).
 *  - Calling outside iOS/Android (e.g. extension/desktop) throws so callers
 *    can't accidentally hit a no-op native bridge instead of the JS fallback.
 *  - The commitment derivation reframes the publicKey hex with the ECDSA
 *    type prefix (currently hardcoded as 0x01).
 */

import { snapshotHotKeyHardware } from 'lib/telemetry/hot-key-diagnostics';

import { isHotKeyFailure } from './failure';
import * as secureHotKey from './index';
import * as nativePlugin from './nativePlugin';

const mockGenerateHotKey = jest.fn();
const mockSignWithHotKey = jest.fn();
const mockDeleteHotKey = jest.fn();
const mockRevealHotKey = jest.fn();
const mockRewrapHotKey = jest.fn();
jest.mock('./hotKeyPlugin', () => ({
  HotKey: {
    generateHotKey: (...a: unknown[]) => mockGenerateHotKey(...a),
    signWithHotKey: (...a: unknown[]) => mockSignWithHotKey(...a),
    deleteHotKey: (...a: unknown[]) => mockDeleteHotKey(...a),
    revealHotKey: (...a: unknown[]) => mockRevealHotKey(...a),
    rewrapHotKey: (...a: unknown[]) => mockRewrapHotKey(...a)
  }
}));

const mockIsIOS = jest.fn();
const mockIsAndroid = jest.fn();
jest.mock('lib/platform', () => ({
  isIOS: () => mockIsIOS(),
  isAndroid: () => mockIsAndroid(),
  isMobile: () => mockIsIOS() || mockIsAndroid()
}));

const mockReportHotKeyHardwareFailure = jest.fn();
jest.mock('lib/wallet-prompts', () => ({
  reportHotKeyHardwareFailure: (message: string) => mockReportHotKeyHardwareFailure(message)
}));

const mockCommitmentFree = jest.fn();
const mockPublicKeyFree = jest.fn();
const publicKeyDeserialize = jest.fn((bytes: Uint8Array) => ({
  toCommitment: () => ({ toHex: () => `0xcommit:${Array.from(bytes).join(',')}`, free: mockCommitmentFree }),
  free: mockPublicKeyFree
}));
jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  PublicKey: {
    deserialize: (bytes: Uint8Array) => publicKeyDeserialize(bytes)
  }
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockIsIOS.mockReturnValue(false);
  mockIsAndroid.mockReturnValue(false);
});

const sharedForwardingSpec = (label: 'iOS' | 'Android', setPlatform: () => void) => {
  describe(`secure-hot-key nativePlugin (${label})`, () => {
    beforeEach(setPlatform);

    it('generateHotKey forwards to HotKey and frames commitment with the 0x01 type prefix', async () => {
      // Native plugin returns the compressed secp256k1 pubkey: 33 bytes
      // (parity prefix + 32-byte x). The wrapper enforces this length and
      // rejects anything else — see commitmentFromPublicKeyHex.
      const compressedHex = '02' + 'ab'.repeat(32);
      mockGenerateHotKey.mockResolvedValue({
        ciphertext: 'tag:payload',
        publicKeyHex: compressedHex
      });

      const out = await nativePlugin.generateHotKey();

      expect(mockGenerateHotKey).toHaveBeenCalledTimes(1);
      expect(out.ciphertext).toBe('tag:payload');
      expect(out.publicKeyHex).toBe(compressedHex);

      const framed = publicKeyDeserialize.mock.calls[0]?.[0];
      expect(framed).toBeInstanceOf(Uint8Array);
      expect(framed!.length).toBe(34); // 1 type prefix + 33 compressed pubkey
      expect(framed![0]).toBe(1); // type prefix
      expect(framed![1]).toBe(0x02); // first byte of compressed pubkey
      expect(out.commitmentHex).toMatch(/^0xcommit:1,2(,171){32}$/);
      expect(mockPublicKeyFree).toHaveBeenCalledTimes(1);
      expect(mockCommitmentFree).toHaveBeenCalledTimes(1);
    });

    it('wraps only WASM commitment derivation (never HotKey.generateHotKey or StrongBox reporting) in wrapWasm', async () => {
      const order: string[] = [];
      const wrapWasm = jest.fn(async <T>(op: () => Promise<T>) => {
        order.push('wrapWasm:enter');
        try {
          return await op();
        } finally {
          order.push('wrapWasm:exit');
        }
      });
      mockGenerateHotKey.mockImplementationOnce(async () => {
        order.push('HotKey.generateHotKey');
        return {
          ciphertext: 'tag:payload',
          publicKeyHex: '02' + 'ab'.repeat(32),
          strongBoxError: 'degraded'
        };
      });
      mockReportHotKeyHardwareFailure.mockImplementationOnce(async () => {
        order.push('reportStrongBox');
      });
      publicKeyDeserialize.mockImplementationOnce((bytes: Uint8Array) => {
        order.push('PublicKey.deserialize');
        return {
          toCommitment: () => ({ toHex: () => `0xcommit:${Array.from(bytes).length}`, free: mockCommitmentFree }),
          free: mockPublicKeyFree
        };
      });

      await Reflect.apply(nativePlugin.generateHotKey, undefined, ['ecdsa', wrapWasm]);
      expect(wrapWasm).toHaveBeenCalledTimes(1);
      expect(order).toEqual([
        'HotKey.generateHotKey',
        'reportStrongBox',
        'wrapWasm:enter',
        'PublicKey.deserialize',
        'wrapWasm:exit'
      ]);
    });

    it('frames a requested Falcon native key with the Falcon SDK tag', async () => {
      const publicKeyHex = 'ab'.repeat(897);
      mockGenerateHotKey.mockResolvedValue({ ciphertext: 'falcon:tag:payload', publicKeyHex });

      const generated = await nativePlugin.generateHotKey('falcon');

      expect(mockGenerateHotKey).toHaveBeenCalledWith({ scheme: 'falcon' });
      expect(generated.publicKeyHex).toBe(publicKeyHex);
      expect(publicKeyDeserialize).toHaveBeenCalledWith(new Uint8Array([2, ...new Array(897).fill(0xab)]));
    });

    it('restores the original Falcon secret using the protected native bridge', async () => {
      const secretKeyHex = 'cd'.repeat(1281);
      const restored = { ciphertext: 'falcon:tag:payload', publicKeyHex: 'ab'.repeat(897) };
      mockGenerateHotKey.mockResolvedValue(restored);
      const restore: (secret: string, scheme: 'falcon') => Promise<typeof restored> =
        Reflect.get(secureHotKey, 'importHotKey') ?? ((_secret, scheme) => secureHotKey.generateHotKey(scheme));

      await expect(restore(secretKeyHex, 'falcon')).resolves.toMatchObject(restored);
      expect(mockGenerateHotKey).toHaveBeenCalledWith({ scheme: 'falcon', secretKeyHex });
    });

    it('rejects trailing whitespace before sending Falcon key material to native storage', async () => {
      await expect(secureHotKey.importHotKey(`${'cd'.repeat(1281)}\n`, 'falcon')).rejects.toThrow(
        'Invalid raw Falcon hot key'
      );
      expect(mockGenerateHotKey).not.toHaveBeenCalled();
    });

    it('rewrapHotKey returns the new blob that native made for an older one', async () => {
      mockRewrapHotKey.mockResolvedValue({ ciphertext: 'v2:tag:handle' });

      await expect(secureHotKey.rewrapHotKey('tag:payload')).resolves.toBe('v2:tag:handle');
      expect(mockRewrapHotKey).toHaveBeenCalledWith({ ciphertext: 'tag:payload' });
    });

    it('rewrapHotKey returns the same blob when native changed nothing', async () => {
      mockRewrapHotKey.mockResolvedValue({ ciphertext: 'falcon:v2:tag:handle' });

      await expect(secureHotKey.rewrapHotKey('falcon:v2:tag:handle')).resolves.toBe('falcon:v2:tag:handle');
    });

    it('rewrapHotKey refuses a blob that would sign through the JS fallback', async () => {
      mockRewrapHotKey.mockResolvedValue({ ciphertext: 'deadbeef' });

      await expect(secureHotKey.rewrapHotKey('tag:payload')).rejects.toThrow(
        'Native plugin returned an invalid rewrapped hot key'
      );
    });

    it.each([
      ['an ECDSA blob that came back as Falcon', 'tag:payload', 'falcon:v2:tag:handle'],
      ['a Falcon blob that came back as ECDSA', 'falcon:tag:payload', 'v2:tag:handle']
    ])('rewrapHotKey refuses %s', async (_name, stored, returned) => {
      mockRewrapHotKey.mockResolvedValue({ ciphertext: returned });

      await expect(secureHotKey.rewrapHotKey(stored)).rejects.toThrow(
        'Native plugin returned an invalid rewrapped hot key'
      );
    });

    it('rewrapHotKey passes a native failure on and shows no prompt', async () => {
      mockRewrapHotKey.mockRejectedValue(Object.assign(new Error('gone'), { code: 'KEY_NOT_FOUND' }));

      await expect(secureHotKey.rewrapHotKey('tag:payload')).rejects.toThrow('gone');
      expect(mockReportHotKeyHardwareFailure).not.toHaveBeenCalled();
    });

    it('rewrapHotKey leaves a JS-fallback blob alone and does not call native', async () => {
      await expect(secureHotKey.rewrapHotKey('deadbeef')).resolves.toBe('deadbeef');
      expect(mockRewrapHotKey).not.toHaveBeenCalled();
    });

    it('generateHotKey reports (without failing) when native carries a strongBoxError', async () => {
      const compressedHex = '02' + 'ab'.repeat(32);
      mockGenerateHotKey.mockResolvedValue({
        ciphertext: 'tag:payload',
        publicKeyHex: compressedHex,
        strongBoxError: 'KeyStoreException: -1000'
      });
      mockReportHotKeyHardwareFailure.mockResolvedValue(undefined);

      const out = await nativePlugin.generateHotKey();

      // The key works (degraded to TEE) — generation must still resolve with
      // the full GeneratedHotKey shape, with the degradation reported.
      expect(out.ciphertext).toBe('tag:payload');
      expect(out.publicKeyHex).toBe(compressedHex);
      expect(mockReportHotKeyHardwareFailure).toHaveBeenCalledWith(
        'StrongBox failed, key degraded to TEE: KeyStoreException: -1000'
      );
    });

    it('generateHotKey does not report when native returns no strongBoxError', async () => {
      mockGenerateHotKey.mockResolvedValue({
        ciphertext: 'tag:payload',
        publicKeyHex: '02' + 'ab'.repeat(32)
      });

      await nativePlugin.generateHotKey();

      expect(mockReportHotKeyHardwareFailure).not.toHaveBeenCalled();
    });

    it('generateHotKey still resolves when the strongBoxError report itself rejects', async () => {
      const compressedHex = '02' + 'ab'.repeat(32);
      mockGenerateHotKey.mockResolvedValue({
        ciphertext: 'tag:payload',
        publicKeyHex: compressedHex,
        strongBoxError: 'KeyStoreException: -1000'
      });
      mockReportHotKeyHardwareFailure.mockRejectedValue(new Error('storage down'));

      const out = await nativePlugin.generateHotKey();

      expect(out.ciphertext).toBe('tag:payload');
      expect(out.publicKeyHex).toBe(compressedHex);
    });

    it('generateHotKey rejects when native returns a non-33-byte public key', async () => {
      mockGenerateHotKey.mockResolvedValue({
        ciphertext: 'tag:payload',
        publicKeyHex: 'aabbcc' // only 3 bytes
      });

      await expect(nativePlugin.generateHotKey()).rejects.toThrow('unexpected public key length 3 (expected 33)');
    });

    it('signHotDigest forwards ciphertext + digest and returns the native signatureHex unchanged', async () => {
      mockSignWithHotKey.mockResolvedValue({ signatureHex: '0xdeadbeef' });

      const sig = await nativePlugin.signHotDigest('tag:payload', '0xfeedface');

      expect(mockSignWithHotKey).toHaveBeenCalledWith({
        ciphertext: 'tag:payload',
        digestHex: '0xfeedface'
      });
      expect(sig).toBe('0xdeadbeef');
    });

    it('deleteHotKey forwards ciphertext to HotKey', async () => {
      mockDeleteHotKey.mockResolvedValue(undefined);

      await nativePlugin.deleteHotKey('tag:payload');

      expect(mockDeleteHotKey).toHaveBeenCalledWith({ ciphertext: 'tag:payload' });
    });

    it('revealHotKey forwards ciphertext and returns the native secretKeyHex unchanged', async () => {
      mockRevealHotKey.mockResolvedValue({ secretKeyHex: 'aa'.repeat(32) });

      const secret = await nativePlugin.revealHotKey('tag:payload');

      expect(mockRevealHotKey).toHaveBeenCalledWith({ ciphertext: 'tag:payload' });
      expect(secret).toBe('aa'.repeat(32));
    });

    it('passes a reveal approval through the facade to the plugin', async () => {
      mockRevealHotKey.mockResolvedValue({ secretKeyHex: 'aa'.repeat(32) });

      await secureHotKey.revealHotKey('tag:payload', 'APPROVAL');

      expect(mockRevealHotKey).toHaveBeenCalledWith({ ciphertext: 'tag:payload', approval: 'APPROVAL' });
    });
  });
};

sharedForwardingSpec('iOS', () => {
  mockIsIOS.mockReturnValue(true);
  mockIsAndroid.mockReturnValue(false);
});

sharedForwardingSpec('Android', () => {
  mockIsIOS.mockReturnValue(false);
  mockIsAndroid.mockReturnValue(true);
});

describe('secure-hot-key nativePlugin (non-mobile guard)', () => {
  // Off-mobile (extension/desktop) should never hit this module — secure-hot-key
  // routes to jsFallback there. Belt-and-braces: every export throws so a
  // misrouting is loud rather than a silent no-op.
  it.each([
    ['generateHotKey', () => nativePlugin.generateHotKey()],
    ['signHotDigest', () => nativePlugin.signHotDigest('tag:payload', '0x00')],
    ['deleteHotKey', () => nativePlugin.deleteHotKey('tag:payload')],
    ['revealHotKey', () => nativePlugin.revealHotKey('tag:payload')]
  ])('%s rejects when invoked outside iOS/Android', async (_name, op) => {
    await expect(op()).rejects.toThrow('outside iOS/Android');
    expect(mockGenerateHotKey).not.toHaveBeenCalled();
    expect(mockSignWithHotKey).not.toHaveBeenCalled();
    expect(mockDeleteHotKey).not.toHaveBeenCalled();
    expect(mockRevealHotKey).not.toHaveBeenCalled();
  });
});

describe('secure-hot-key nativePlugin (failure marking, through the facade)', () => {
  beforeEach(() => {
    mockIsIOS.mockReturnValue(true);
  });

  it.each([
    ['generateHotKey', mockGenerateHotKey, () => secureHotKey.generateHotKey()],
    ['signWithHotKey', mockSignWithHotKey, () => secureHotKey.signHotDigest('tag:payload', '0x00')],
    ['revealHotKey', mockRevealHotKey, () => secureHotKey.revealHotKey('tag:payload')],
    ['deleteHotKey', mockDeleteHotKey, () => secureHotKey.deleteHotKey('tag:payload')]
  ])('rethrows a HotKey.%s rejection unchanged and marks it', async (_name, plugin, op) => {
    const rejection = Object.assign(new Error('refused by the plugin'), { code: 'USER_CANCELLED' });
    plugin.mockRejectedValueOnce(rejection);

    await expect(op()).rejects.toBe(rejection);
    expect(isHotKeyFailure(rejection)).toBe(true);
  });

  it.each([
    ['signHotDigest', () => secureHotKey.signHotDigest('tag:payload', '0x00')],
    ['revealHotKey', () => secureHotKey.revealHotKey('tag:payload')],
    ['deleteHotKey', () => secureHotKey.deleteHotKey('tag:payload')]
  ])('does not mark a native %s refused outside iOS/Android', async (_name, op) => {
    mockIsIOS.mockReturnValue(false);

    const rejection = await op().catch((error: unknown) => error);

    expect(rejection).toEqual(new Error('secure-hot-key native plugin invoked outside iOS/Android'));
    expect(isHotKeyFailure(rejection)).toBe(false);
  });

  it('does not mark a commitment derivation failure after a successful generate', async () => {
    mockGenerateHotKey.mockResolvedValue({ ciphertext: 'tag:payload', publicKeyHex: 'aabbcc' });

    const rejection = await secureHotKey.generateHotKey().catch((error: unknown) => error);

    expect(rejection).toEqual(new Error('unexpected public key length 3 (expected 33)'));
    expect(isHotKeyFailure(rejection)).toBe(false);
  });

  it('attaches only allowlisted closed-enum diagnostics on HARDWARE_UNAVAILABLE rejections', async () => {
    const rejection = Object.assign(new Error('Secure hardware unavailable: KeyStoreException'), {
      code: 'HARDWARE_UNAVAILABLE',
      data: {
        hotKeyWrapFormat: 'aes_v2',
        hotKeyOpStage: 'cipher_final',
        hotKeyHardwareClass: 'keystore_exception',
        hotKeyKeystoreTransient: 'false',
        alias: 'com.miden.wallet.hot.aes.CANARY',
        extra: 'raw vendor text'
      }
    });
    mockSignWithHotKey.mockRejectedValueOnce(rejection);

    await expect(nativePlugin.signHotDigest('v2:tag:payload', '0x00')).rejects.toBe(rejection);
    expect(isHotKeyFailure(rejection)).toBe(true);
    expect(snapshotHotKeyHardware(rejection)).toEqual({
      hotKeyWrapFormat: 'aes_v2',
      hotKeyOpStage: 'cipher_final',
      hotKeyHardwareClass: 'keystore_exception',
      hotKeyKeystoreTransient: 'false'
    });
  });

  it('ignores diagnostic data on non-HARDWARE_UNAVAILABLE rejections or invalid payloads', async () => {
    const nonHardware = Object.assign(new Error('cancelled'), {
      code: 'USER_CANCELLED',
      data: {
        hotKeyWrapFormat: 'aes_v2',
        hotKeyOpStage: 'cipher_final',
        hotKeyHardwareClass: 'keystore_exception',
        hotKeyKeystoreTransient: 'true'
      }
    });
    mockSignWithHotKey.mockRejectedValueOnce(nonHardware);
    await expect(nativePlugin.signHotDigest('v2:tag:payload', '0x00')).rejects.toBe(nonHardware);
    expect(snapshotHotKeyHardware(nonHardware)).toBeUndefined();

    const invalidData = Object.assign(new Error('hw'), {
      code: 'HARDWARE_UNAVAILABLE',
      data: {
        hotKeyWrapFormat: 'raw-canary',
        hotKeyOpStage: 'cipher_final',
        hotKeyHardwareClass: 'keystore_exception',
        hotKeyKeystoreTransient: 'true'
      }
    });
    mockSignWithHotKey.mockRejectedValueOnce(invalidData);
    await expect(nativePlugin.signHotDigest('v2:tag:payload', '0x00')).rejects.toBe(invalidData);
    expect(snapshotHotKeyHardware(invalidData)).toBeUndefined();

    const missingTransient = Object.assign(new Error('hw'), {
      code: 'HARDWARE_UNAVAILABLE',
      data: {
        hotKeyWrapFormat: 'aes_v2',
        hotKeyOpStage: 'cipher_final',
        hotKeyHardwareClass: 'keystore_exception'
      }
    });
    mockSignWithHotKey.mockRejectedValueOnce(missingTransient);
    await expect(nativePlugin.signHotDigest('v2:tag:payload', '0x00')).rejects.toBe(missingTransient);
    expect(snapshotHotKeyHardware(missingTransient)).toBeUndefined();
  });
});
