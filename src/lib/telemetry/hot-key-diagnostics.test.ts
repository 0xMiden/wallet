import {
  annotateHotKeyHardware,
  extractHotKeyHardwareDiagnostics,
  HOT_KEY_HARDWARE_CLASSES,
  HOT_KEY_KEYSTORE_TRANSIENTS,
  HOT_KEY_OP_STAGES,
  HOT_KEY_WRAP_FORMATS,
  snapshotHotKeyHardware,
  validateHotKeyHardwareDiagnostics
} from './hot-key-diagnostics';

describe('hot-key-diagnostics', () => {
  it('validates all closed-enum combinations and rejects missing hotKeyKeystoreTransient', () => {
    for (const hotKeyWrapFormat of HOT_KEY_WRAP_FORMATS) {
      for (const hotKeyOpStage of HOT_KEY_OP_STAGES) {
        for (const hotKeyHardwareClass of HOT_KEY_HARDWARE_CLASSES) {
          const base = { hotKeyWrapFormat, hotKeyOpStage, hotKeyHardwareClass };
          expect(validateHotKeyHardwareDiagnostics(base)).toBeUndefined();
          for (const hotKeyKeystoreTransient of HOT_KEY_KEYSTORE_TRANSIENTS) {
            const full = { ...base, hotKeyKeystoreTransient };
            expect(validateHotKeyHardwareDiagnostics(full)).toEqual(full);
          }
        }
      }
    }
  });

  it('rejects malformed, extra-key, getter, and inherited payloads', () => {
    expect(validateHotKeyHardwareDiagnostics(null)).toBeUndefined();
    expect(validateHotKeyHardwareDiagnostics([])).toBeUndefined();
    expect(
      validateHotKeyHardwareDiagnostics({
        hotKeyWrapFormat: 'aes_v2',
        hotKeyOpStage: 'cipher_final',
        hotKeyHardwareClass: 'keystore_exception',
        hotKeyKeystoreTransient: 'true',
        extra: 'alias'
      })
    ).toBeUndefined();
    expect(
      validateHotKeyHardwareDiagnostics({
        hotKeyWrapFormat: 'aes_v2',
        hotKeyOpStage: 'cipher_final',
        hotKeyHardwareClass: 'keystore_exception',
        hotKeyKeystoreTransient: undefined
      })
    ).toBeUndefined();
    expect(
      validateHotKeyHardwareDiagnostics({
        hotKeyWrapFormat: 'aes_v2',
        hotKeyOpStage: 'cipher_final',
        hotKeyHardwareClass: 'keystore_exception',
        hotKeyKeystoreTransient: 'maybe'
      })
    ).toBeUndefined();

    const getterObject = {
      hotKeyWrapFormat: 'aes_v2',
      hotKeyOpStage: 'cipher_final',
      hotKeyKeystoreTransient: 'true'
    };
    Object.defineProperty(getterObject, 'hotKeyHardwareClass', {
      enumerable: true,
      get: () => 'keystore_exception'
    });
    expect(validateHotKeyHardwareDiagnostics(getterObject)).toBeUndefined();

    const inherited = Object.assign(Object.create({ hotKeyWrapFormat: 'aes_v2' }), {
      hotKeyOpStage: 'cipher_final',
      hotKeyHardwareClass: 'keystore_exception',
      hotKeyKeystoreTransient: 'true'
    });
    expect(validateHotKeyHardwareDiagnostics(inherited)).toBeUndefined();
  });

  it('extracts only allowlisted own data fields from HARDWARE_UNAVAILABLE errors', () => {
    const valid = Object.assign(new Error('Secure hardware unavailable: KeyStoreException'), {
      code: 'HARDWARE_UNAVAILABLE',
      data: {
        hotKeyWrapFormat: 'aes_v2',
        hotKeyOpStage: 'cipher_final',
        hotKeyHardwareClass: 'keystore_exception',
        hotKeyKeystoreTransient: 'true',
        alias: 'com.miden.wallet.hot.aes.SECRET',
        rawMessage: 'Keymaster error -62'
      }
    });
    expect(extractHotKeyHardwareDiagnostics(valid)).toEqual({
      hotKeyWrapFormat: 'aes_v2',
      hotKeyOpStage: 'cipher_final',
      hotKeyHardwareClass: 'keystore_exception',
      hotKeyKeystoreTransient: 'true'
    });

    const missingTransient = Object.assign(new Error('Secure hardware unavailable'), {
      code: 'HARDWARE_UNAVAILABLE',
      data: {
        hotKeyWrapFormat: 'legacy_rsa',
        hotKeyOpStage: 'get_key',
        hotKeyHardwareClass: 'provider_exception',
        hotKeyKeystoreTransient: undefined
      }
    });
    expect(extractHotKeyHardwareDiagnostics(missingTransient)).toBeUndefined();

    const wrongCode = Object.assign(new Error('cancelled'), {
      code: 'USER_CANCELLED',
      data: {
        hotKeyWrapFormat: 'aes_v2',
        hotKeyOpStage: 'cipher_final',
        hotKeyHardwareClass: 'keystore_exception',
        hotKeyKeystoreTransient: 'true'
      }
    });
    expect(extractHotKeyHardwareDiagnostics(wrongCode)).toBeUndefined();

    const invalidOptional = Object.assign(new Error('hw'), {
      code: 'HARDWARE_UNAVAILABLE',
      data: {
        hotKeyWrapFormat: 'aes_v2',
        hotKeyOpStage: 'cipher_final',
        hotKeyHardwareClass: 'keystore_exception',
        hotKeyKeystoreTransient: 'canary'
      }
    });
    expect(extractHotKeyHardwareDiagnostics(invalidOptional)).toBeUndefined();

    const getterData = Object.assign(new Error('hw'), { code: 'HARDWARE_UNAVAILABLE' });
    Object.defineProperty(getterData, 'data', {
      enumerable: true,
      get: () => ({
        hotKeyWrapFormat: 'aes_v2',
        hotKeyOpStage: 'cipher_final',
        hotKeyHardwareClass: 'keystore_exception',
        hotKeyKeystoreTransient: 'true'
      })
    });
    expect(extractHotKeyHardwareDiagnostics(getterData)).toBeUndefined();
  });

  it('stores root-only validated diagnostics', () => {
    const root = new Error('hw');
    const diag = {
      hotKeyWrapFormat: 'aes_v2',
      hotKeyOpStage: 'keystore_load',
      hotKeyHardwareClass: 'message_match',
      hotKeyKeystoreTransient: 'unavailable'
    } as const;
    annotateHotKeyHardware(root, diag);
    expect(snapshotHotKeyHardware(root)).toEqual(diag);
    expect(snapshotHotKeyHardware(new Error('wrapper', { cause: root }))).toBeUndefined();
    annotateHotKeyHardware(root, { hotKeyWrapFormat: 'invalid' });
    expect(snapshotHotKeyHardware(root)).toBeUndefined();
  });
});
