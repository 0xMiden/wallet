/**
 * Capacitor interface for the native iOS and Android Guardian hot-key plugins.
 * The wrapped ciphertext carries the key's scheme and tag for later access.
 */

import { registerPlugin } from '@capacitor/core';

import type { AuthScheme } from 'lib/shared/types';

export interface HotKeyPlugin {
  // `strongBoxError` (Android only) is set when the device HAS a StrongBox
  // but it failed to produce a working key (generation, hardware check, or
  // the wrap round-trip probe), so the plugin degraded to an ordinary
  // TEE-backed key. The returned key works; the error is surfaced so the
  // user can report the misbehaving secure element.
  generateHotKey(options?: { scheme: AuthScheme; secretKeyHex?: string }): Promise<{
    ciphertext: string;
    publicKeyHex: string;
    strongBoxError?: string;
  }>;

  signWithHotKey(options: { ciphertext: string; digestHex: string }): Promise<{ signatureHex: string }>;

  deleteHotKey(options: { ciphertext: string }): Promise<void>;

  // Unwraps the SE/StrongBox-wrapped secret and returns raw secret hex after
  // device authentication.
  // iOS accepts `approval` from the vault key decrypt of the same reveal and then
  // does not prompt again; an approval it no longer holds is rejected. Android
  // ignores it. Used by Settings → Reveal Hot Key.
  revealHotKey(options: { ciphertext: string; approval?: string }): Promise<{ secretKeyHex: string }>;

  // Moves a key to the current wrap format. It never prompts and it is safe to repeat.
  // For a blob in an older format, it resolves a new blob and keeps the old wrapper key,
  // because the caller has not stored the new blob yet. For a blob in the current format,
  // it resolves the same blob and removes the wrapper key that an older blob used.
  rewrapHotKey(options: { ciphertext: string }): Promise<{ ciphertext: string }>;
}

export const HotKey = registerPlugin<HotKeyPlugin>('HotKey');
