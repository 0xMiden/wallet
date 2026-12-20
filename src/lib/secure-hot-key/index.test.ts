import { isHotKeyFailure } from './failure';
import * as secureHotKey from './index';

const mockIsMobile = jest.fn();
jest.mock('lib/platform', () => ({
  isMobile: () => mockIsMobile()
}));

const mockJsGenerateHotKey = jest.fn();
const mockJsSignHotDigest = jest.fn();
const mockJsDeleteHotKey = jest.fn();
const mockJsRevealHotKey = jest.fn();
jest.mock('./jsFallback', () => ({
  generateHotKey: (...args: unknown[]) => mockJsGenerateHotKey(...args),
  signHotDigest: (...args: unknown[]) => mockJsSignHotDigest(...args),
  deleteHotKey: (ciphertext: string) => mockJsDeleteHotKey(ciphertext),
  revealHotKey: (ciphertext: string) => mockJsRevealHotKey(ciphertext)
}));

const mockNativeGenerateHotKey = jest.fn();
const mockNativeSignHotDigest = jest.fn();
const mockNativeDeleteHotKey = jest.fn();
const mockNativeRevealHotKey = jest.fn();
jest.mock('./nativePlugin', () => ({
  generateHotKey: (...args: unknown[]) => mockNativeGenerateHotKey(...args),
  signHotDigest: (...args: unknown[]) => mockNativeSignHotDigest(...args),
  deleteHotKey: (ciphertext: string) => mockNativeDeleteHotKey(ciphertext),
  revealHotKey: (ciphertext: string) => mockNativeRevealHotKey(ciphertext)
}));

const mockReportHotKeyHardwareFailure = jest.fn();
const mockReportHotKeyRotationNeeded = jest.fn();
jest.mock('lib/wallet-prompts', () => ({
  reportHotKeyHardwareFailure: (message: string) => mockReportHotKeyHardwareFailure(message),
  reportHotKeyRotationNeeded: () => mockReportHotKeyRotationNeeded()
}));

beforeEach(() => {
  jest.clearAllMocks();
});

describe('secure-hot-key facade', () => {
  it('routes every operation to the JS fallback off mobile', async () => {
    mockIsMobile.mockReturnValue(false);
    mockJsGenerateHotKey.mockResolvedValue({
      ciphertext: 'js-ciphertext',
      publicKeyHex: 'js-public',
      commitmentHex: 'js-commitment'
    });
    mockJsSignHotDigest.mockResolvedValue('0xjs-signature');
    mockJsDeleteHotKey.mockResolvedValue(undefined);
    mockJsRevealHotKey.mockResolvedValue('js-secret');

    await expect(secureHotKey.generateHotKey()).resolves.toEqual({
      ciphertext: 'js-ciphertext',
      publicKeyHex: 'js-public',
      commitmentHex: 'js-commitment'
    });
    await expect(secureHotKey.signHotDigest('js-ciphertext', '0xword')).resolves.toBe('0xjs-signature');
    await expect(secureHotKey.deleteHotKey('js-ciphertext')).resolves.toBeUndefined();
    await expect(secureHotKey.revealHotKey('js-ciphertext')).resolves.toBe('js-secret');

    expect(mockJsGenerateHotKey).toHaveBeenCalledTimes(1);
    expect(mockJsSignHotDigest).toHaveBeenCalledWith('js-ciphertext', '0xword');
    expect(mockJsDeleteHotKey).toHaveBeenCalledWith('js-ciphertext');
    expect(mockJsRevealHotKey).toHaveBeenCalledWith('js-ciphertext');
    expect(mockNativeGenerateHotKey).not.toHaveBeenCalled();
    expect(mockNativeSignHotDigest).not.toHaveBeenCalled();
    expect(mockNativeDeleteHotKey).not.toHaveBeenCalled();
    expect(mockNativeRevealHotKey).not.toHaveBeenCalled();
  });

  it('routes every operation to the native plugin on mobile', async () => {
    mockIsMobile.mockReturnValue(true);
    // Native ciphertexts are "<b64-tag>:<b64-payload>" — the ':' is what the
    // per-blob router keys off.
    const nativeCiphertext = 'dGFn:cGF5bG9hZA==';
    mockNativeGenerateHotKey.mockResolvedValue({
      ciphertext: nativeCiphertext,
      publicKeyHex: 'native-public',
      commitmentHex: 'native-commitment'
    });
    mockNativeSignHotDigest.mockResolvedValue('0xnative-signature');
    mockNativeDeleteHotKey.mockResolvedValue(undefined);
    mockNativeRevealHotKey.mockResolvedValue('native-secret');

    await expect(secureHotKey.generateHotKey()).resolves.toEqual({
      ciphertext: nativeCiphertext,
      publicKeyHex: 'native-public',
      commitmentHex: 'native-commitment'
    });
    await expect(secureHotKey.signHotDigest(nativeCiphertext, '0xword')).resolves.toBe('0xnative-signature');
    await expect(secureHotKey.deleteHotKey(nativeCiphertext)).resolves.toBeUndefined();
    await expect(secureHotKey.revealHotKey(nativeCiphertext)).resolves.toBe('native-secret');

    expect(mockNativeGenerateHotKey).toHaveBeenCalledTimes(1);
    expect(mockNativeSignHotDigest).toHaveBeenCalledWith(nativeCiphertext, '0xword');
    expect(mockNativeDeleteHotKey).toHaveBeenCalledWith(nativeCiphertext);
    expect(mockNativeRevealHotKey).toHaveBeenCalledWith(nativeCiphertext);
    expect(mockJsGenerateHotKey).not.toHaveBeenCalled();
    expect(mockJsSignHotDigest).not.toHaveBeenCalled();
    expect(mockJsDeleteHotKey).not.toHaveBeenCalled();
    expect(mockJsRevealHotKey).not.toHaveBeenCalled();
  });

  it('falls back to the JS implementation when generate rejects with HARDWARE_UNAVAILABLE on mobile', async () => {
    mockIsMobile.mockReturnValue(true);
    mockNativeGenerateHotKey.mockRejectedValue(
      Object.assign(new Error('Secure hardware unavailable'), { code: 'HARDWARE_UNAVAILABLE' })
    );
    mockJsGenerateHotKey.mockResolvedValue({
      ciphertext: 'deadbeef',
      publicKeyHex: 'js-public',
      commitmentHex: 'js-commitment'
    });

    await expect(secureHotKey.generateHotKey()).resolves.toEqual({
      ciphertext: 'deadbeef',
      publicKeyHex: 'js-public',
      commitmentHex: 'js-commitment'
    });
    expect(mockNativeGenerateHotKey).toHaveBeenCalledTimes(1);
    expect(mockJsGenerateHotKey).toHaveBeenCalledTimes(1);
  });

  it('refuses Falcon generation without protected mobile storage', async () => {
    mockIsMobile.mockReturnValue(true);
    const unavailable = Object.assign(new Error('Secure hardware unavailable'), { code: 'HARDWARE_UNAVAILABLE' });
    mockNativeGenerateHotKey.mockRejectedValueOnce(unavailable);

    const error = await Reflect.apply(secureHotKey.generateHotKey, undefined, ['falcon']).catch(
      (failure: unknown) => failure
    );

    expect(error).toBe(unavailable);
    expect(mockNativeGenerateHotKey).toHaveBeenCalledWith('falcon');
    expect(mockJsGenerateHotKey).not.toHaveBeenCalled();
  });

  it('re-throws other native generate errors without falling back', async () => {
    mockIsMobile.mockReturnValue(true);
    mockNativeGenerateHotKey.mockRejectedValue(
      Object.assign(new Error('Hot key not accessible while device is locked'), { code: 'DEVICE_LOCKED' })
    );

    await expect(secureHotKey.generateHotKey()).rejects.toThrow('device is locked');
    expect(mockJsGenerateHotKey).not.toHaveBeenCalled();
  });

  it('routes per-key operations by blob format on mobile (JS-fallback key stays JS)', async () => {
    mockIsMobile.mockReturnValue(true);
    mockJsSignHotDigest.mockResolvedValue('0xjs-signature');
    mockJsDeleteHotKey.mockResolvedValue(undefined);
    mockJsRevealHotKey.mockResolvedValue('js-secret');

    // Hex blob (no ':') = minted via the JS fallback — must not hit native.
    await expect(secureHotKey.signHotDigest('deadbeef', '0xword')).resolves.toBe('0xjs-signature');
    await expect(secureHotKey.deleteHotKey('deadbeef')).resolves.toBeUndefined();
    await expect(secureHotKey.revealHotKey('deadbeef')).resolves.toBe('js-secret');

    expect(mockJsSignHotDigest).toHaveBeenCalledWith('deadbeef', '0xword');
    expect(mockNativeSignHotDigest).not.toHaveBeenCalled();
    expect(mockNativeDeleteHotKey).not.toHaveBeenCalled();
    expect(mockNativeRevealHotKey).not.toHaveBeenCalled();
  });

  it('surfaces the report prompt (with code prefix) for any native op failure on mobile', async () => {
    mockIsMobile.mockReturnValue(true);
    mockReportHotKeyHardwareFailure.mockResolvedValue(undefined);
    const hardwareError = Object.assign(new Error('Secure hardware unavailable: INCOMPATIBLE_MGF_DIGEST'), {
      code: 'HARDWARE_UNAVAILABLE'
    });
    mockNativeSignHotDigest.mockRejectedValue(hardwareError);

    await expect(secureHotKey.signHotDigest('nativetag:nativepayload', '0xword')).rejects.toBe(hardwareError);

    expect(mockReportHotKeyHardwareFailure).toHaveBeenCalledWith(
      '[HARDWARE_UNAVAILABLE] Secure hardware unavailable: INCOMPATIBLE_MGF_DIGEST'
    );
  });

  it('surfaces the report prompt for a code-less native failure on mobile', async () => {
    mockIsMobile.mockReturnValue(true);
    mockReportHotKeyHardwareFailure.mockResolvedValue(undefined);
    const plainError = new Error('Hot-key sign failed: something odd');
    mockNativeSignHotDigest.mockRejectedValue(plainError);

    await expect(secureHotKey.signHotDigest('nativetag:nativepayload', '0xword')).rejects.toBe(plainError);

    expect(mockReportHotKeyHardwareFailure).toHaveBeenCalledWith('Hot-key sign failed: something odd');
  });

  it.each([
    ['USER_CANCELLED'],
    ['AUTH_UNAVAILABLE'],
    ['AUTH_FAILED'],
    ['BIOMETRIC_BUSY'],
    // A one-use reveal approval that lapsed or named another key.
    ['APPROVAL_EXPIRED'],
    ['APPROVAL_MISMATCH'],
    ['DEVICE_LOCKED'],
    // Caller/input fault — must not read as a hardware failure.
    ['INVALID_INPUT']
  ])('does not surface any prompt for the benign native code %s (e.g. Cancel on the biometric sheet)', async code => {
    mockIsMobile.mockReturnValue(true);
    const benignError = Object.assign(new Error('Authentication cancelled'), { code });
    mockNativeRevealHotKey.mockRejectedValue(benignError);

    await expect(secureHotKey.revealHotKey('nativetag:nativepayload')).rejects.toBe(benignError);

    expect(mockReportHotKeyHardwareFailure).not.toHaveBeenCalled();
    expect(mockReportHotKeyRotationNeeded).not.toHaveBeenCalled();
  });

  it.each([['UNWRAP_FAILED'], ['KEY_INVALIDATED'], ['KEY_NOT_FOUND'], ['BAD_CIPHERTEXT']])(
    'surfaces the rotation prompt (not the hardware report) for the native code %s',
    async code => {
      mockIsMobile.mockReturnValue(true);
      mockReportHotKeyRotationNeeded.mockResolvedValue(undefined);
      const rotationError = Object.assign(new Error('Hot-key sign failed: hot-key unwrap failed'), { code });
      mockNativeSignHotDigest.mockRejectedValue(rotationError);

      await expect(secureHotKey.signHotDigest('nativetag:nativepayload', '0xword')).rejects.toBe(rotationError);

      expect(mockReportHotKeyRotationNeeded).toHaveBeenCalledTimes(1);
      expect(mockReportHotKeyHardwareFailure).not.toHaveBeenCalled();
    }
  );

  it('still rejects with the original error when the rotation prompt itself fails to seed', async () => {
    mockIsMobile.mockReturnValue(true);
    mockReportHotKeyRotationNeeded.mockRejectedValue(new Error('storage down'));
    const rotationError = Object.assign(new Error('unwrap failed'), { code: 'UNWRAP_FAILED' });
    mockNativeSignHotDigest.mockRejectedValue(rotationError);

    await expect(secureHotKey.signHotDigest('nativetag:nativepayload', '0xword')).rejects.toBe(rotationError);
  });

  it('never marks a JS-fallback failure, and still surfaces its hardware prompt on mobile', async () => {
    mockIsMobile.mockReturnValue(true);
    mockReportHotKeyHardwareFailure.mockResolvedValue(undefined);
    mockNativeGenerateHotKey.mockRejectedValueOnce(
      Object.assign(new Error('Secure hardware unavailable'), { code: 'HARDWARE_UNAVAILABLE' })
    );
    const fallbackErrors = [
      new Error('js generate'),
      new Error('js sign'),
      new Error('js reveal'),
      new Error('js delete')
    ];
    mockJsGenerateHotKey.mockRejectedValueOnce(fallbackErrors[0]);
    mockJsSignHotDigest.mockRejectedValueOnce(fallbackErrors[1]);
    mockJsRevealHotKey.mockRejectedValueOnce(fallbackErrors[2]);
    mockJsDeleteHotKey.mockRejectedValueOnce(fallbackErrors[3]);

    const rejected = [
      await secureHotKey.generateHotKey().catch((error: unknown) => error),
      await secureHotKey.signHotDigest('deadbeef', '0xword').catch((error: unknown) => error),
      await secureHotKey.revealHotKey('deadbeef').catch((error: unknown) => error),
      await secureHotKey.deleteHotKey('deadbeef').catch((error: unknown) => error)
    ];

    expect(rejected).toEqual(fallbackErrors);
    expect(rejected.map(isHotKeyFailure)).toEqual([false, false, false, false]);
    expect(mockReportHotKeyHardwareFailure.mock.calls).toEqual([['js generate'], ['js sign'], ['js reveal']]);
  });

  it('does not surface the report prompt for failures off mobile (JS fallback path)', async () => {
    mockIsMobile.mockReturnValue(false);
    const error = Object.assign(new Error('nope'), { code: 'HARDWARE_UNAVAILABLE' });
    mockJsSignHotDigest.mockRejectedValue(error);

    await expect(secureHotKey.signHotDigest('js-ciphertext', '0xword')).rejects.toBe(error);

    expect(mockReportHotKeyHardwareFailure).not.toHaveBeenCalled();
  });

  it('applies wrapJs only to jsFallback signing (never nativePlugin or failure reporting) and forwards wrapWasm on generateHotKey', async () => {
    const events: string[] = [];
    const wrapJs = jest.fn(async <T>(op: () => Promise<T>) => {
      events.push('wrapJs:enter');
      try {
        return await op();
      } finally {
        events.push('wrapJs:exit');
      }
    });
    const wrapWasm = jest.fn(async <T>(op: () => Promise<T>) => {
      events.push('wrapWasm:enter');
      try {
        return await op();
      } finally {
        events.push('wrapWasm:exit');
      }
    });

    mockIsMobile.mockReturnValue(true);
    mockNativeSignHotDigest.mockImplementationOnce(async () => {
      events.push('native:sign');
      return '0xnative-sig';
    });
    await expect(Reflect.apply(secureHotKey.signHotDigest, undefined, ['se:blob', '0xword', wrapJs])).resolves.toBe(
      '0xnative-sig'
    );
    expect(wrapJs).not.toHaveBeenCalled();
    expect(events).toEqual(['native:sign']);

    events.length = 0;
    mockJsSignHotDigest.mockImplementationOnce(async () => {
      events.push('js:sign');
      return '0xjs-sig';
    });
    await expect(Reflect.apply(secureHotKey.signHotDigest, undefined, ['010203', '0xword', wrapJs])).resolves.toBe(
      '0xjs-sig'
    );
    expect(wrapJs).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['wrapJs:enter', 'js:sign', 'wrapJs:exit']);

    // Native failure reporting runs outside wrapJs when nativePlugin rejects, and generateHotKey forwards wrapWasm.
    events.length = 0;
    mockNativeSignHotDigest.mockRejectedValueOnce(new Error('native boom'));
    mockReportHotKeyHardwareFailure.mockImplementationOnce(async () => {
      events.push('report');
    });
    await expect(Reflect.apply(secureHotKey.signHotDigest, undefined, ['se:blob', '0xword', wrapJs])).rejects.toThrow(
      'native boom'
    );
    expect(wrapJs).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['report']);

    mockIsMobile.mockReturnValue(false);
    mockJsGenerateHotKey.mockResolvedValueOnce({ ciphertext: 'js', publicKeyHex: 'pub', commitmentHex: 'comm' });
    await Reflect.apply(secureHotKey.generateHotKey, undefined, ['ecdsa', wrapWasm]);
    expect(wrapWasm).toHaveBeenCalledTimes(1);

    mockIsMobile.mockReturnValue(true);
    mockNativeGenerateHotKey.mockResolvedValueOnce({
      ciphertext: 'se:blob',
      publicKeyHex: 'pub',
      commitmentHex: 'comm'
    });
    await Reflect.apply(secureHotKey.generateHotKey, undefined, ['ecdsa', wrapWasm]);
    expect(mockNativeGenerateHotKey).toHaveBeenLastCalledWith('ecdsa', wrapWasm);

    mockNativeGenerateHotKey.mockRejectedValueOnce(
      Object.assign(new Error('Secure hardware unavailable'), { code: 'HARDWARE_UNAVAILABLE' })
    );
    mockJsGenerateHotKey.mockResolvedValueOnce({ ciphertext: 'js-fb', publicKeyHex: 'pub', commitmentHex: 'comm' });
    await Reflect.apply(secureHotKey.generateHotKey, undefined, ['ecdsa', wrapWasm]);
    expect(wrapWasm).toHaveBeenCalledTimes(2);
  });
});
