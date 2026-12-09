/**
 * Custom LocalBiometric plugin for iOS only.
 * This is a local Capacitor plugin that provides biometric authentication
 * using iOS LocalAuthentication framework directly.
 *
 * Also includes hardware security methods for Secure Enclave vault key protection.
 *
 * The Guardian per-account hot-key lives in its own plugin — see
 * `src/lib/secure-hot-key/hotKeyPlugin.ts`.
 */

import { registerPlugin } from '@capacitor/core';

export interface LocalBiometricPlugin {
  isAvailable(): Promise<{
    isAvailable: boolean;
    biometryType: number; // 0 = none, 1 = TouchID, 2 = FaceID, 4 = OpticID
    errorCode?: number;
    errorMessage?: string;
  }>;

  verifyIdentity(options: { reason: string; useFallback?: boolean }): Promise<void>;

  setCredentials(options: { server: string; username: string; password: string }): Promise<void>;

  getCredentials(options: { server: string }): Promise<{ username: string; password: string }>;

  deleteCredentials(options: { server: string }): Promise<void>;

  // Hardware security methods for Secure Enclave vault key protection
  isHardwareSecurityAvailable(): Promise<{ available: boolean }>;

  hasHardwareKey(): Promise<{ exists: boolean }>;

  generateHardwareKey(): Promise<void>;

  encryptWithHardwareKey(options: { data: string; reason?: string }): Promise<{ encrypted: string }>;

  /**
   * `rewrapped` comes only with a wrapper made by the earlier key: its verified replacement.
   * `revealHotKeyPublicKey` says this decrypt is the first half of revealing that everyday key. Native
   * then shows its own text for that action and returns `revealApproval`, which `HotKey.revealHotKey`
   * accepts once, for that key only.
   */
  decryptWithHardwareKey(options: {
    encrypted: string;
    reason?: string;
    revealHotKeyPublicKey?: string;
    /** False: do not replace an older wrapper in this call. The default is true. */
    rewrap?: boolean;
  }): Promise<{
    decrypted: string;
    rewrapped?: string;
    /** True when a replacement of an older wrapper was tried and could not be made. */
    rewrapFailed?: boolean;
    revealApproval?: string;
  }>;

  /** Drops that approval. With none named, drops every approval and closes any open prompt (lock). */
  discardRevealApproval(options: { approval?: string }): Promise<void>;

  deleteHardwareKey(): Promise<void>;
}

// Register the plugin - this connects to the native Swift implementation
export const LocalBiometric = registerPlugin<LocalBiometricPlugin>('LocalBiometric');

/**
 * Android Hardware Security plugin interface.
 * Similar to iOS LocalBiometric but using Android Keystore with biometric binding.
 */
export interface HardwareSecurityPlugin {
  isHardwareSecurityAvailable(): Promise<{ available: boolean }>;

  hasHardwareKey(): Promise<{ exists: boolean }>;

  generateHardwareKey(): Promise<void>;

  encryptWithHardwareKey(options: { data: string }): Promise<{ encrypted: string }>;

  decryptWithHardwareKey(options: { encrypted: string }): Promise<{ decrypted: string }>;

  deleteHardwareKey(): Promise<void>;

  /** Raw `canAuthenticate(BIOMETRIC_STRONG/WEAK)` codes, and whether this user is a work profile. */
  biometricStatus(): Promise<{ code: number; weakCode?: number; managedProfile: boolean }>;

  /** Opens strong-biometric enrollment, falling back to a Settings screen. Never rejects. */
  openBiometricSettings(): Promise<void>;
}

// Register the Android plugin
export const HardwareSecurity = registerPlugin<HardwareSecurityPlugin>('HardwareSecurity');
