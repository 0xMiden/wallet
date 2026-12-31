/**
 * Platform-abstraction facade for the Guardian "hot" signing key.
 *
 * Hot keys live outside the WASM keystore. On mobile, they are wrapped under
 * a per-account hardware-backed key (iOS Secure Enclave or Android
 * Keystore/StrongBox) and unwrapped inside a native plugin. The native
 * plugin requires device authentication to reveal a key. On extension and desktop, the JS fallback
 * serializes an `AuthSecretKey` blob and relies on the
 * surrounding vault envelope for at-rest protection.
 *
 * Mobile devices whose secure hardware is genuinely unusable (the native
 * plugins reject with code HARDWARE_UNAVAILABLE) fall back to the JS
 * implementation at generate time so onboarding still succeeds — the key is
 * then only as protected as the vault envelope, same trade-off as extension.
 * Falcon issuance requires native wrapping on mobile.
 * Per-key operations route by blob format, not platform: native ciphertexts
 * always contain ':' (Falcon starts with "falcon:"), JS-fallback ones are
 * plain hex (never do), so a mobile account minted via the fallback keeps
 * signing with it while hardware-backed accounts stay native.
 *
 * Callers should never need to know which path executed: all operations
 * take/return strings.
 */

import { isMobile } from 'lib/platform';
import type { AuthScheme } from 'lib/shared/types';

import * as jsFallback from './jsFallback';
import * as nativePlugin from './nativePlugin';

export type { GeneratedHotKey } from './jsFallback';

function readErrorField(error: unknown, key: string): string | undefined {
  if (typeof error === 'object' && error !== null && key in error) {
    const value = Reflect.get(error, key);
    return typeof value === 'string' ? value : undefined;
  }
  return undefined;
}

function describeError(error: unknown): string {
  const code = readErrorField(error, 'code');
  const message = readErrorField(error, 'message') ?? String(error);
  return code ? `[${code}] ${message}` : message;
}

/**
 * Native reject codes that are ordinary, expected outcomes of an interactive
 * or transient state — the user tapped Cancel on the biometric sheet, no OS
 * authenticator is enrolled, another prompt is already up, the device is
 * locked, or biometric auth simply failed. None of these indicate defective
 * secure hardware, so they must never seed the "secure hardware failure"
 * report prompt (a normal Cancel reading as a hardware failure is worse than
 * no signal at all). AUTH_UNAVAILABLE in particular is the reveal gate
 * working as designed on a device with no OS lock enrolled — the native
 * plugins intentionally refuse to reveal without OS-level authentication
 * (see confirmPresenceThenReveal in HotKeyPlugin.kt / revealHotKey in
 * HotKeyPlugin.swift); do not route it to a fallback that skips the gate.
 */
const BENIGN_NATIVE_CODES = new Set([
  'USER_CANCELLED',
  'AUTH_UNAVAILABLE',
  'AUTH_FAILED',
  'BIOMETRIC_BUSY',
  // A one-use reveal approval that lapsed (lock, background, timeout, a newer prompt) or named
  // another key. Asking again is the remedy.
  'APPROVAL_EXPIRED',
  'APPROVAL_MISMATCH',
  'DEVICE_LOCKED',
  // Caller/input fault (a malformed digest handed to the native sign path), not
  // a hardware condition — surfacing it as a "secure hardware failure" would be
  // wrong. Nothing the user can act on, so it stays silent (the throw still
  // propagates to the caller).
  'INVALID_INPUT'
]);

/**
 * Native reject codes whose remedy is a hot-key ROTATION, not a hardware
 * report — the secure element is fine, but this particular key/blob can no
 * longer be used:
 *  - UNWRAP_FAILED   — wrapper key exists but can't decrypt this blob (e.g. an
 *                      OS upgrade dropped an OAEP authorization).
 *  - KEY_INVALIDATED — OS invalidated the key outright (e.g. biometric
 *                      re-enrollment on a legacy auth-bound key).
 *  - KEY_NOT_FOUND   — the wrapper key is simply gone: cleared/corrupted
 *                      Keystore, or a device migration (Quick Start / iCloud
 *                      restore) where the vault blob restores but the
 *                      device-only, non-extractable SE/Keystore key does not.
 *                      Without this, every autosync sign (~3s) after a device
 *                      migration falsely reports "defective hardware".
 *  - BAD_CIPHERTEXT  — the stored wrapped-scalar blob is malformed/corrupted
 *                      and can't be recovered; re-minting via rotation is the
 *                      only remedy.
 * Routed to the rotation prompt so the user gets an actionable "rotate your
 * device key" instead of a "defective hardware" report.
 */
const ROTATION_NATIVE_CODES = new Set(['UNWRAP_FAILED', 'KEY_INVALIDATED', 'KEY_NOT_FOUND', 'BAD_CIPHERTEXT']);

/**
 * Run a native hot-key op and, if it fails on mobile, surface the matching
 * user-facing signal before re-throwing (the caller still sees the failure —
 * this only adds the prompt). Failures are triaged by the native plugins'
 * stable codes: benign interactive/transient outcomes surface nothing,
 * blob/key mismatches seed the rotation prompt, and everything else — a
 * genuine HARDWARE_UNAVAILABLE or an unclassified native error (a stuck
 * transaction can come from any plugin failure) — records the raw error and
 * seeds the hardware-failure report prompt. Recovered failures (a
 * HARDWARE_UNAVAILABLE that falls back to JS at generate time) never reach
 * here, because the wrapped op resolves instead of throwing. The report
 * module is imported lazily so the wallet-prompts / faucet / React dependencies
 * never enter the facade's static graph (e.g. the extension service-worker bundle).
 */
async function withHardwareFailureReport<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (error) {
    const code = readErrorField(error, 'code');
    if (isMobile() && !(code !== undefined && BENIGN_NATIVE_CODES.has(code))) {
      try {
        if (code !== undefined && ROTATION_NATIVE_CODES.has(code)) {
          const { reportHotKeyRotationNeeded } = await import('lib/wallet-prompts');
          await reportHotKeyRotationNeeded();
        } else {
          const { reportHotKeyHardwareFailure } = await import('lib/wallet-prompts');
          await reportHotKeyHardwareFailure(describeError(error));
        }
      } catch (reportError) {
        console.warn('[secure-hot-key] failed to surface hot-key failure prompt:', reportError);
      }
    }
    throw error;
  }
}

// Reject code raised by both native HotKey plugins when Keystore/StrongBox
// (Android) or the Secure Enclave (iOS) genuinely cannot be used — distinct
// from transient states (DEVICE_LOCKED) and user-driven ones (USER_CANCELLED).
const HARDWARE_UNAVAILABLE_CODE = 'HARDWARE_UNAVAILABLE';

function isHardwareUnavailable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  return Reflect.get(error, 'code') === HARDWARE_UNAVAILABLE_CODE;
}

function implFor(ciphertext: string) {
  return ciphertext.includes(':') ? nativePlugin : jsFallback;
}

export async function generateHotKey(scheme: AuthScheme = 'ecdsa', wrapWasm?: <T>(op: () => Promise<T>) => Promise<T>) {
  const runJs = () => (wrapWasm ? wrapWasm(() => jsFallback.generateHotKey()) : jsFallback.generateHotKey());
  if (!isMobile()) {
    return wrapWasm ? wrapWasm(() => jsFallback.generateHotKey(scheme)) : jsFallback.generateHotKey(scheme);
  }
  return withHardwareFailureReport(async () => {
    try {
      return wrapWasm !== undefined
        ? await nativePlugin.generateHotKey(scheme, wrapWasm)
        : await nativePlugin.generateHotKey(scheme);
    } catch (error) {
      if (scheme === 'falcon' || !isHardwareUnavailable(error)) throw error;
      console.warn('[secure-hot-key] secure hardware unavailable, generating JS-fallback hot key:', error);
      return runJs();
    }
  });
}

export async function importHotKey(secretKeyHex: string, scheme: 'falcon') {
  if (!/^[0-9a-f]{2562}$/i.test(secretKeyHex)) {
    throw new Error('Invalid raw Falcon hot key');
  }
  if (!isMobile()) return jsFallback.importHotKey(secretKeyHex, scheme);
  return withHardwareFailureReport(() => nativePlugin.importHotKey(secretKeyHex, scheme));
}

/** Only the local WASM key can sign in the same turn as a synchronous approval check. */
export function canSignHotDigestInline(ciphertext: string): boolean {
  return implFor(ciphertext) === jsFallback;
}

export async function signHotDigest(
  ciphertext: string,
  wordHex: string,
  wrapJs?: (sign: () => Promise<string>) => Promise<string>
): Promise<string> {
  if (canSignHotDigestInline(ciphertext)) {
    return withHardwareFailureReport(() =>
      wrapJs
        ? wrapJs(() => jsFallback.signHotDigest(ciphertext, wordHex))
        : jsFallback.signHotDigest(ciphertext, wordHex)
    );
  }
  return withHardwareFailureReport(() => nativePlugin.signHotDigest(ciphertext, wordHex));
}

export async function deleteHotKey(ciphertext: string): Promise<void> {
  return implFor(ciphertext).deleteHotKey(ciphertext);
}

/**
 * A blob that the native plugin returns from a rewrap is usable only when it keeps the two
 * properties that route a blob: a native blob contains ':', and a Falcon blob starts with
 * "falcon:". A blob without them would sign through the wrong path.
 */
function isRoutedLike(ciphertext: string, rewrapped: string): boolean {
  return rewrapped.includes(':') && rewrapped.startsWith('falcon:') === ciphertext.startsWith('falcon:');
}

/**
 * Return the blob to store for this hot key. The native plugins move a key from an older wrap
 * format (Secure Enclave P-256 on iOS, Keystore RSA on Android) to the current symmetric one.
 * The result is the input when nothing changed. A JS-fallback blob has no native wrapper, so
 * it does not change.
 *
 * The caller stores a changed blob and does nothing else. The native plugin keeps the old
 * wrapper key until a later call gives it the new blob, which shows that the blob is stored.
 * Thus a failed store loses nothing: the old blob still signs.
 *
 * A failure rejects and shows no prompt. The old blob stays in use, and a key that cannot
 * sign reports that through `signHotDigest`.
 */
export async function rewrapHotKey(ciphertext: string): Promise<string> {
  if (implFor(ciphertext) !== nativePlugin) return ciphertext;
  const rewrapped = await nativePlugin.rewrapHotKey(ciphertext);
  if (!isRoutedLike(ciphertext, rewrapped)) {
    throw new Error('Native plugin returned an invalid rewrapped hot key');
  }
  return rewrapped;
}

/**
 * Unwrap the hot ciphertext and return the raw secret hex for its scheme.
 * On native-wrapped keys this runs the SE/StrongBox unwrap path (same as
 * `signHotDigest`, minus the actual signing step). On JS-fallback keys it
 * decodes the serialized `AuthSecretKey` and strips the 1-byte scheme prefix
 * so the format matches the native return.
 */
export async function revealHotKey(ciphertext: string, approval?: string): Promise<string> {
  return withHardwareFailureReport(() => implFor(ciphertext).revealHotKey(ciphertext, approval));
}
