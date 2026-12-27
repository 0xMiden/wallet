import {
  closedDiagnosticPair,
  ownDiagnosticData,
  rootDiagnosticStore,
  safeOwnDiagnosticData
} from './closed-root-diagnostics';

export const HOT_KEY_WRAP_FORMATS = ['aes_v2', 'legacy_rsa', 'unknown'] as const;
export type HotKeyWrapFormat = (typeof HOT_KEY_WRAP_FORMATS)[number];

export const HOT_KEY_OP_STAGES = ['parse', 'keystore_load', 'get_key', 'cipher_init', 'cipher_final', 'other'] as const;
export type HotKeyOpStage = (typeof HOT_KEY_OP_STAGES)[number];

export const HOT_KEY_HARDWARE_CLASSES = [
  'strongbox_unavailable',
  'keystore_exception',
  'provider_exception',
  'no_such_algorithm',
  'no_such_provider',
  'message_match'
] as const;
export type HotKeyHardwareClass = (typeof HOT_KEY_HARDWARE_CLASSES)[number];

export const HOT_KEY_KEYSTORE_TRANSIENTS = ['true', 'false', 'unavailable'] as const;
export type HotKeyKeystoreTransient = (typeof HOT_KEY_KEYSTORE_TRANSIENTS)[number];

export interface HotKeyHardwareDiagnostics {
  hotKeyWrapFormat: HotKeyWrapFormat;
  hotKeyOpStage: HotKeyOpStage;
  hotKeyHardwareClass: HotKeyHardwareClass;
  hotKeyKeystoreTransient?: HotKeyKeystoreTransient;
}

export const validateHotKeyHardwareDiagnostics = (value: unknown): HotKeyHardwareDiagnostics | undefined => {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    if (Object.prototype.hasOwnProperty.call(value, 'hotKeyKeystoreTransient')) {
      return closedDiagnosticPair<HotKeyHardwareDiagnostics>(value, {
        hotKeyWrapFormat: HOT_KEY_WRAP_FORMATS,
        hotKeyOpStage: HOT_KEY_OP_STAGES,
        hotKeyHardwareClass: HOT_KEY_HARDWARE_CLASSES,
        hotKeyKeystoreTransient: HOT_KEY_KEYSTORE_TRANSIENTS
      });
    }
    return closedDiagnosticPair<HotKeyHardwareDiagnostics>(value, {
      hotKeyWrapFormat: HOT_KEY_WRAP_FORMATS,
      hotKeyOpStage: HOT_KEY_OP_STAGES,
      hotKeyHardwareClass: HOT_KEY_HARDWARE_CLASSES
    });
  } catch {
    return undefined;
  }
};

/**
 * Extracts only allowlisted closed-enum fields from a native Capacitor
 * HARDWARE_UNAVAILABLE rejection's `data` payload, dropping any extra keys.
 */
export function extractHotKeyHardwareDiagnostics(error: unknown): HotKeyHardwareDiagnostics | undefined {
  try {
    if (safeOwnDiagnosticData(error, 'code') !== 'HARDWARE_UNAVAILABLE') return undefined;
    const data = safeOwnDiagnosticData(error, 'data');
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined;
    const picked: Record<string, unknown> = {
      hotKeyWrapFormat: ownDiagnosticData(data, 'hotKeyWrapFormat'),
      hotKeyOpStage: ownDiagnosticData(data, 'hotKeyOpStage'),
      hotKeyHardwareClass: ownDiagnosticData(data, 'hotKeyHardwareClass')
    };
    if (Object.prototype.hasOwnProperty.call(data, 'hotKeyKeystoreTransient')) {
      const transient = ownDiagnosticData(data, 'hotKeyKeystoreTransient');
      if (transient !== undefined) picked.hotKeyKeystoreTransient = transient;
    }
    return validateHotKeyHardwareDiagnostics(picked);
  } catch {
    return undefined;
  }
}

const store = rootDiagnosticStore(validateHotKeyHardwareDiagnostics);
export const annotateHotKeyHardware = store.annotate;
export const snapshotHotKeyHardware = store.snapshot;
