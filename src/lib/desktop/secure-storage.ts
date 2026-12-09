/**
 * Hardware-backed secure storage for desktop app (Tauri)
 *
 * Provides hardware security using:
 * - macOS: the data-protection Keychain (Touch ID or the account password)
 * - Windows: TPM 2.0 (Windows Hello), not yet implemented
 *
 * The protected value is the vault key, which in turn encrypts all wallet data.
 *
 * On macOS, each encrypt writes the vault key into a new generic-password item in
 * the data-protection Keychain and returns a handle (`mvk1:<id>`) that names the
 * item. The item is available only on this Mac while it is unlocked, is never
 * synchronized, and needs user presence for each read of its data. The handle holds
 * no secret.
 *
 * Wallets from older builds store a legacy wrapper: the vault key encrypted to a
 * Secure Enclave P-256 key. That format is read only. A decrypt of a legacy wrapper
 * also returns a replacement handle, which the caller stores (see
 * `decryptWithHardwareKey`).
 *
 * IMPORTANT: Only import this module when running in a Tauri context.
 * Use `isDesktop()` from 'lib/platform' to check before importing.
 */

import { isDesktop } from 'lib/platform';

// Lazy import Tauri invoke to avoid issues in non-Tauri environments
let tauriInvoke: typeof import('@tauri-apps/api/core').invoke | null = null;

async function getInvoke() {
  if (!tauriInvoke) {
    if (!isDesktop()) {
      throw new Error('Secure storage operations are only available in desktop app');
    }
    const { invoke } = await import('@tauri-apps/api/core');
    tauriInvoke = invoke;
  }
  return tauriInvoke;
}

/**
 * What the `decrypt_with_hardware_key` command returns.
 *
 * `rewrapped` is a replacement wrapper of the same plaintext in the current format.
 * It is present only when the given wrapper was a legacy one and the rewrap succeeded.
 */
interface HardwareDecryptResult {
  decrypted: string;
  rewrapped?: string | null;
  /** True when the native side tried to make a replacement wrapper and could not. */
  rewrapFailed?: boolean;
}

/**
 * Check if hardware security is available on this platform
 *
 * Returns true on macOS and Windows
 */
export async function isHardwareSecurityAvailable(): Promise<boolean> {
  if (!isDesktop()) {
    return false;
  }

  try {
    const invoke = await getInvoke();
    return invoke<boolean>('is_hardware_security_available');
  } catch {
    return false;
  }
}

/**
 * Check if hardware protection material exists
 *
 * This does NOT trigger biometric authentication. On macOS it is true when a
 * vault-key Keychain item or the legacy Secure Enclave key exists, so a wallet
 * from an older build and a migrated wallet both try the hardware unlock.
 */
export async function hasHardwareKey(): Promise<boolean> {
  const invoke = await getInvoke();
  return invoke<boolean>('has_hardware_key');
}

/**
 * Prepare the hardware-backed protection
 *
 * On macOS: does nothing. Each encrypt makes its own Keychain item, so no key must
 * exist first.
 * On Windows: Creates a key in the TPM
 */
export async function generateHardwareKey(): Promise<void> {
  const invoke = await getInvoke();
  await invoke('generate_hardware_key');
}

/**
 * Protect data with the hardware-backed storage
 *
 * On macOS this writes the data into a NEW data-protection Keychain item and shows
 * no prompt. It never changes an item that exists, so a wrapper that is stored now
 * still decrypts if the caller discards this one.
 *
 * @param data - The data to protect (will be treated as UTF-8 string)
 * @returns A handle that names the item (`mvk1:<id>`). It holds no secret.
 */
export async function encryptWithHardwareKey(data: string): Promise<string> {
  const invoke = await getInvoke();
  return invoke<string>('encrypt_with_hardware_key', { data });
}

/**
 * Decrypt a wrapper from encryptWithHardwareKey (or a legacy wrapper)
 *
 * This will trigger biometric authentication (Touch ID / Windows Hello).
 * If the user cancels authentication, this will throw an error.
 *
 * For a legacy Secure Enclave wrapper, the native side also stores the plaintext
 * in a new Keychain item and returns its handle. This function then awaits
 * `onRewrapped` with that handle before it returns, so the caller can store it in
 * place of the legacy wrapper. If the caller keeps the legacy wrapper, the next
 * decrypt tries the rewrap again.
 *
 * @param encrypted - A handle or a legacy base64 wrapper
 * @param onRewrapped - Stores the replacement wrapper; called only when there is one
 * @param options - `rewrap: false` tells the native side not to make a replacement in this decrypt;
 *   `onRewrapFailed` is called when the native side tried to make one and could not
 * @returns The decrypted data as a string
 */
export async function decryptWithHardwareKey(
  encrypted: string,
  onRewrapped?: (rewrapped: string) => Promise<void>,
  options?: { rewrap?: boolean; onRewrapFailed?: () => void }
): Promise<string> {
  const invoke = await getInvoke();
  const result = await invoke<HardwareDecryptResult>('decrypt_with_hardware_key', {
    encrypted,
    ...(options?.rewrap === false && { rewrap: false })
  });
  if (typeof result.rewrapped === 'string') {
    await onRewrapped?.(result.rewrapped);
  }
  if (result.rewrapFailed === true) {
    options?.onRewrapFailed?.();
  }
  return result.decrypted;
}

/**
 * Delete the hardware-backed storage
 *
 * On macOS this removes every vault-key Keychain item and the legacy Secure
 * Enclave key. After this, no stored wrapper can be decrypted.
 *
 * Used when:
 * - User resets their wallet
 * - User disables biometric unlock
 */
export async function deleteHardwareKey(): Promise<void> {
  const invoke = await getInvoke();
  await invoke('delete_hardware_key');
}

/**
 * Log a message from JavaScript to Rust's stdout
 *
 * Use this for debugging since webview console.log isn't visible
 * in the Tauri terminal.
 */
export async function tauriLog(message: string): Promise<void> {
  try {
    const invoke = await getInvoke();
    await invoke('js_log', { message });
  } catch {
    // Fallback to console.log if Tauri isn't available
    console.log(message);
  }
}
