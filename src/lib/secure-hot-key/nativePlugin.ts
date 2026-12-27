/**
 * Native iOS and Android use the same HotKey bridge. The ciphertext contains
 * a wrapper tag and, for Falcon, a scheme prefix. Both platforms return
 * untagged SDK public key and signature bytes.
 */

import { isAndroid, isIOS } from 'lib/platform';
import type { AuthScheme } from 'lib/shared/types';
import { annotateHotKeyHardware, extractHotKeyHardwareDiagnostics } from 'lib/telemetry/hot-key-diagnostics';

import { commitmentFromPublicKeyHex } from './commitment';
import { markHotKeyFailure } from './failure';
import { HotKey } from './hotKeyPlugin';
import type { GeneratedHotKey } from './jsFallback';

function assertMobile(): void {
  if (!isIOS() && !isAndroid()) {
    throw new Error('secure-hot-key native plugin invoked outside iOS/Android');
  }
}

// Only the plugin's own rejection names a device-key code in a transaction-failure report
// (lib/telemetry/transaction-failure); assertMobile's error and the SDK commitment step keep their own identity.
async function pluginCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    markHotKeyFailure(error);
    const hardwareDiagnostics = extractHotKeyHardwareDiagnostics(error);
    if (hardwareDiagnostics !== undefined) annotateHotKeyHardware(error, hardwareDiagnostics);
    throw error;
  }
}

export function generateHotKey(
  scheme: AuthScheme = 'ecdsa',
  wrapWasm?: <T>(op: () => Promise<T>) => Promise<T>
): Promise<GeneratedHotKey> {
  return wrapHotKey(scheme, undefined, wrapWasm);
}

export function importHotKey(secretKeyHex: string, scheme: 'falcon'): Promise<GeneratedHotKey> {
  return wrapHotKey(scheme, secretKeyHex);
}

async function wrapHotKey(
  scheme: AuthScheme,
  secretKeyHex?: string,
  wrapWasm?: <T>(op: () => Promise<T>) => Promise<T>
): Promise<GeneratedHotKey> {
  assertMobile();

  const { ciphertext, publicKeyHex, strongBoxError } = await pluginCall(() => {
    if (scheme === 'ecdsa') return HotKey.generateHotKey();
    return HotKey.generateHotKey(secretKeyHex === undefined ? { scheme } : { scheme, secretKeyHex });
  });
  if (scheme === 'falcon' && !ciphertext.startsWith('falcon:')) {
    throw new Error('Native plugin returned an invalid Falcon hot-key envelope');
  }
  if (strongBoxError) {
    // The key works (TEE-backed), but a present StrongBox failed to produce
    // one — surface the report prompt with the raw error without failing the
    // generation. Lazy import mirrors the facade's withHardwareFailureReport.
    try {
      const { reportHotKeyHardwareFailure } = await import('lib/wallet-prompts');
      await reportHotKeyHardwareFailure(`StrongBox failed, key degraded to TEE: ${strongBoxError}`);
    } catch (reportError) {
      console.warn('[secure-hot-key] failed to surface StrongBox degradation prompt:', reportError);
    }
  }
  const commitmentHex = wrapWasm
    ? await wrapWasm(() => commitmentFromPublicKeyHex(publicKeyHex, scheme))
    : await commitmentFromPublicKeyHex(publicKeyHex, scheme);
  return { ciphertext, publicKeyHex, commitmentHex };
}

export async function signHotDigest(ciphertext: string, wordHex: string): Promise<string> {
  assertMobile();

  const { signatureHex } = await pluginCall(() =>
    HotKey.signWithHotKey({
      ciphertext,
      digestHex: wordHex
    })
  );
  return signatureHex;
}

export async function deleteHotKey(ciphertext: string): Promise<void> {
  assertMobile();

  await pluginCall(() => HotKey.deleteHotKey({ ciphertext }));
}

/**
 * Ask the native plugin for the blob to store for this key. The result is the input when the
 * key is already in the current wrap format. This is not a transaction step, so a failure
 * gets no device-key mark.
 */
export async function rewrapHotKey(ciphertext: string): Promise<string> {
  assertMobile();

  const result = await HotKey.rewrapHotKey({ ciphertext });
  return result.ciphertext;
}

export async function revealHotKey(ciphertext: string, approval?: string): Promise<string> {
  assertMobile();

  const { secretKeyHex } = await pluginCall(() =>
    HotKey.revealHotKey(approval === undefined ? { ciphertext } : { ciphertext, approval })
  );
  return secretKeyHex;
}
