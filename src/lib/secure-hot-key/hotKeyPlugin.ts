/**
 * Capacitor handle for the per-account Guardian "hot" signing key.
 * iOS implementation lives in ios/App/App/HotKeyPlugin.swift; Android lands
 * in Phase 4b and will register the same `HotKey` jsName so this interface
 * stays platform-shared.
 *
 * Native side ECIES-wraps a fresh secp256k1 secret under a per-account
 * Secure Enclave / StrongBox P-256 key; the resulting ciphertext embeds the
 * key tag so signWithHotKey can look it up without an extra arg.
 */

import { registerPlugin } from '@capacitor/core';

import type { AuthScheme } from 'lib/shared/types';

export interface HotKeyPlugin {
  // `strongBoxError` (Android only) is set when the device HAS a StrongBox
  // but it failed to produce a working key (generation, hardware check, or
  // the wrap round-trip probe), so the plugin degraded to an ordinary
  // TEE-backed key. The returned key works; the error is surfaced so the
  // user can report the misbehaving secure element.
  generateHotKey(options?: { scheme: AuthScheme }): Promise<{ ciphertext: string; publicKeyHex: string; strongBoxError?: string }>;

  signWithHotKey(options: { ciphertext: string; digestHex: string }): Promise<{ signatureHex: string }>;

  deleteHotKey(options: { ciphertext: string }): Promise<void>;

  // Unwraps the SE/StrongBox-wrapped secret and returns the raw 32-byte
  // secp256k1 secret hex. Triggers a biometric prompt on both platforms.
  // iOS accepts `approval` from the vault key decrypt of the same reveal and then
  // does not prompt again; an approval it no longer holds is rejected. Android
  // ignores it. Used by Settings → Reveal Hot Key.
  revealHotKey(options: { ciphertext: string; approval?: string }): Promise<{ secretKeyHex: string }>;
}

export const HotKey = registerPlugin<HotKeyPlugin>('HotKey');
