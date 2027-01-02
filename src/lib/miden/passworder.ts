import { Buffer } from 'buffer';

import { b64ToU8, u8ToB64 } from 'lib/shared/helpers';

/**
 * password => passKey
 * passKey + salt => derivedPassKey
 * stuff + derivedPassKey => enc_stuff
 * enc_stuff + derivedPassKey => stuff
 *
 * Encrypt
 * 1) salt = generateSalt()
 * 2) passKey = generateKey(password*)
 * 3) derivedPassKey = deriveKey(passKey, salt)
 * 3) encryptedStuff = encrypt(stuff*, derivedPassKey)
 * 4) persist*(salt, encryptedStuff)
 *
 * Decrypt
 * 1) load*(salt, encryptedStuff)
 * 2) derivedPassKey = deriveKey(passKey*, salt)
 * 3) stuff = decrypt(encryptedStuff*, derivedPassKey)
 *
 */

export type EncryptedPayload = { dt: string; iv: string };

export async function encrypt(stuff: any, key: CryptoKey): Promise<EncryptedPayload> {
  const stuffStr = JSON.stringify(stuff);
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const encryptedStuff = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv
    },
    key,
    Buffer.from(stuffStr)
  );

  return {
    dt: Buffer.from(encryptedStuff).toString('hex'),
    iv: Buffer.from(iv).toString('hex')
  };
}

export async function decrypt<T = any>(
  { dt: encryptedStuffHex, iv: ivHex }: EncryptedPayload,
  key: CryptoKey
): Promise<T> {
  const stuffBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: Buffer.from(ivHex, 'hex') },
    key,
    Buffer.from(encryptedStuffHex, 'hex')
  );
  const stuffStr = Buffer.from(stuffBuf).toString();
  return JSON.parse(stuffStr);
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export async function encryptBytes(plainBytes: Uint8Array<ArrayBuffer>, key: CryptoKey): Promise<EncryptedPayload> {
  const iv = crypto.getRandomValues(new Uint8Array(16));

  const encryptedStuff = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: iv.buffer
    },
    key,
    plainBytes
  );

  return {
    dt: u8ToB64(new Uint8Array(encryptedStuff)),
    iv: u8ToB64(iv)
  };
}

export async function decryptBytes(payload: EncryptedPayload, key: CryptoKey): Promise<Uint8Array<ArrayBuffer>> {
  const { dt, iv } = payload;

  const encryptedData = b64ToU8(dt);
  const ivBytes = b64ToU8(iv);

  const decryptedStuff = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ivBytes }, key, encryptedData);
  return new Uint8Array(decryptedStuff);
}

export async function encryptJson(jsonStuff: any, key: CryptoKey): Promise<EncryptedPayload> {
  return encryptBytes(textEncoder.encode(JSON.stringify(jsonStuff)), key);
}

export async function decryptJson(payload: EncryptedPayload, key: CryptoKey): Promise<any> {
  const decryptedBytes = await decryptBytes(payload, key);
  const decryptedStr = textDecoder.decode(decryptedBytes);

  try {
    const parsedData = JSON.parse(decryptedStr);
    return parsedData;
  } catch (err) {
    console.error('Failed to parse decrypted JSON:', err);
    throw new Error('Decryption succeeded but JSON parsing failed.');
  }
}

// This is deterministic given the string, per Evan
export async function generateKey(password: string) {
  const hash = await crypto.subtle.digest('SHA-256', Buffer.from(password, 'utf-8'));
  return importKey(hash);
}

export function deriveKey(key: CryptoKey, salt: Uint8Array, iterations = 10_310_000) {
  const saltBuffer = new ArrayBuffer(salt.byteLength);
  new Uint8Array(saltBuffer).set(new Uint8Array(salt));
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBuffer,
      iterations,
      hash: 'SHA-256'
    },
    key,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export function generateSalt(byteCount = 32) {
  const view = new Uint8Array(byteCount);
  crypto.getRandomValues(view);
  return view;
}

function importKey(keyData: ArrayBuffer) {
  return crypto.subtle.importKey('raw', keyData, 'PBKDF2', false, ['deriveBits', 'deriveKey']);
}

// ============================================================================
// Vault Key Model
// ============================================================================

/**
 * Generate a random 256-bit vault key
 *
 * The vault key is a random key used to encrypt all wallet data.
 * It is NOT derived from the password - this makes offline brute-force
 * attacks impossible even if the encrypted data is stolen.
 *
 * @returns Random 32-byte (256-bit) key as Uint8Array
 */
export function generateVaultKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

/**
 * Import raw vault key bytes into a CryptoKey for AES-GCM operations
 */
export async function importVaultKey(vaultKeyBytes: Uint8Array): Promise<CryptoKey> {
  // Copy to new ArrayBuffer to satisfy TypeScript's BufferSource type
  const buffer = new ArrayBuffer(vaultKeyBytes.byteLength);
  new Uint8Array(buffer).set(vaultKeyBytes);
  return crypto.subtle.importKey('raw', buffer, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/**
 * Export CryptoKey back to raw bytes (for encryption/storage)
 */
export async function exportKey(key: CryptoKey): Promise<Uint8Array> {
  // Create a new extractable key for export since vault keys are non-extractable by default
  const keyData = await crypto.subtle.exportKey('raw', key);
  return new Uint8Array(keyData);
}

/**
 * Encrypt the vault key with a password-derived passKey
 *
 * Uses AES-GCM with a random IV. The output format is:
 * salt (32 bytes) + iv (16 bytes) + ciphertext
 * All encoded as base64.
 *
 * @param vaultKey - The vault key bytes to encrypt
 * @param password - User's password
 * @returns Base64-encoded encrypted vault key
 */
export async function encryptVaultKeyWithPassword(vaultKey: Uint8Array, password: string): Promise<string> {
  const salt = generateSalt();
  const passKey = await generateKey(password);
  const derivedKey = await deriveKey(passKey, salt);

  const iv = crypto.getRandomValues(new Uint8Array(16));
  // Copy to new ArrayBuffer to satisfy TypeScript's BufferSource type
  const vaultKeyBuffer = new ArrayBuffer(vaultKey.byteLength);
  new Uint8Array(vaultKeyBuffer).set(vaultKey);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, derivedKey, vaultKeyBuffer);

  // Concatenate: salt (32) + iv (16) + ciphertext
  const combined = new Uint8Array(salt.length + iv.length + ciphertext.byteLength);
  combined.set(salt, 0);
  combined.set(iv, salt.length);
  combined.set(new Uint8Array(ciphertext), salt.length + iv.length);

  return Buffer.from(combined).toString('base64');
}

/**
 * Decrypt the vault key with a password-derived passKey
 *
 * @param encryptedVaultKey - Base64-encoded encrypted vault key from encryptVaultKeyWithPassword
 * @param password - User's password
 * @returns The decrypted vault key bytes
 * @throws If password is incorrect or data is corrupted
 */
export async function decryptVaultKeyWithPassword(encryptedVaultKey: string, password: string): Promise<Uint8Array> {
  const combined = Buffer.from(encryptedVaultKey, 'base64');

  // Extract: salt (32) + iv (16) + ciphertext
  const salt = new Uint8Array(combined.slice(0, 32));
  const iv = new Uint8Array(combined.slice(32, 48));
  const ciphertext = new Uint8Array(combined.slice(48));

  const passKey = await generateKey(password);
  const derivedKey = await deriveKey(passKey, salt);

  const vaultKeyBuffer = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, derivedKey, ciphertext);

  return new Uint8Array(vaultKeyBuffer);
}

/**
 * Verify a password is correct by attempting to decrypt the vault key
 *
 * @param encryptedVaultKey - Base64-encoded encrypted vault key
 * @param password - Password to verify
 * @returns true if password is correct, false otherwise
 */
export async function verifyPassword(encryptedVaultKey: string, password: string): Promise<boolean> {
  try {
    await decryptVaultKeyWithPassword(encryptedVaultKey, password);
    return true;
  } catch {
    return false;
  }
}
