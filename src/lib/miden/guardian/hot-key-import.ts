/**
 * Normalization + deserialization for a user-pasted Guardian HOT secret key.
 *
 * The wallet reveals raw ECDSA and Falcon secret bytes. The SDK expects a one-byte scheme tag, so inputs can carry
 * the tag or the raw bytes from the key-pair export.
 *
 * These helpers operate on standalone SDK keys and account values.
 */
import { AuthSecretKey, type Account } from '@miden-sdk/miden-sdk/lazy';
import { AccountInspector } from '@openzeppelin/miden-multisig-client';
import { Buffer } from 'buffer';

import { sameCommitment } from 'lib/secure-hot-key/commitment';

import { guardianCosigners } from './configure';
import { isGuardianKeyCommitment } from './key-commitment';
import { FALCON_HOT_KEY_RAW_HEX_LEN, FALCON_HOT_KEY_TAG_HEX, normalizeFalconHotSecretKeyHex } from './private-key-pair';
import { isWasmTrap, rethrowTrapOrKill } from '../sdk/sdk-error-code';

/** Raw scalar form — what `Vault.revealHotKey` shows the user. */
export const HOT_KEY_SCALAR_HEX_LEN = 64;
/** Full `AuthSecretKey.serialize()` form — scheme tag byte + scalar. */
export const HOT_KEY_SERIALIZED_HEX_LEN = 66;

/**
 * Clean a pasted hot key to bare lowercase hex. This can run before loading the SDK.
 */
export function normalizeHotSecretKeyHex(input: string): string | null {
  const cleaned = input.trim().toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]+$/.test(cleaned)) return null;
  if (cleaned.length === HOT_KEY_SCALAR_HEX_LEN || cleaned.length === HOT_KEY_SERIALIZED_HEX_LEN) return cleaned;
  return normalizeFalconHotSecretKeyHex(cleaned);
}

/**
 * The scheme tag byte an ECDSA `AuthSecretKey` serializes under, read from the
 * SDK itself rather than hardcoded: serialize a throwaway deterministic key
 * once and take its leading byte. (`ECDSA_SIGNATURE_SCHEME_TAG` in vault.ts is
 * the SIGNATURE tag — the key tag is a separate enum and must not be assumed.)
 */
let cachedEcdsaKeyTagHex: string | undefined;
export function ecdsaSecretKeyTagHex(): string {
  if (cachedEcdsaKeyTagHex !== undefined) return cachedEcdsaKeyTagHex;
  const tag = readEcdsaKeyTag(AuthSecretKey.ecdsaWithRNG(new Uint8Array(32).fill(1)));
  cachedEcdsaKeyTagHex = tag;
  return tag;
}

// The vault's hot-key imports decode inside a WASM hold, so a trap or kill leaves as itself: no free after a trapped
// serialize, and none swallowed from the free. Not readWasmHandle, whose ordinary free failure would fail the paste.
function readEcdsaKeyTag(probe: AuthSecretKey): string {
  let trapped = false;
  try {
    return Buffer.from(probe.serialize().slice(0, 1)).toString('hex');
  } catch (error) {
    trapped = isWasmTrap(error);
    throw error;
  } finally {
    if (!trapped) {
      try {
        probe.free();
      } catch (error) {
        rethrowTrapOrKill(error);
        // Already freed / stubbed handle - nothing to release.
      }
    }
  }
}

/**
 * Deserialize a normalized hot-key hex (either accepted form) into an
 * `AuthSecretKey`. The caller owns the returned WASM handle and must `free()`
 * it. Throws on anything `normalizeHotSecretKeyHex` rejects or the SDK cannot
 * decode.
 */
export function deserializeHotSecretKey(input: string): AuthSecretKey {
  const cleaned = normalizeHotSecretKeyHex(input);
  if (!cleaned) throw new Error('Invalid hot key hex');
  let full = cleaned;
  if (cleaned.length === HOT_KEY_SCALAR_HEX_LEN) full = ecdsaSecretKeyTagHex() + cleaned;
  if (cleaned.length === FALCON_HOT_KEY_RAW_HEX_LEN) full = FALCON_HOT_KEY_TAG_HEX + cleaned;
  return AuthSecretKey.deserialize(new Uint8Array(Buffer.from(full, 'hex')));
}

/** A complete Falcon Wallet signer policy with an ECDSA Guardian, admitting the pasted key. */
export function hasActiveFalconWalletSigner(account: Account, commitment: string): boolean {
  try {
    const policy = AccountInspector.fromAccount(account);
    if (!isGuardianKeyCommitment(policy.guardianCommitment)) return false;
    const signers = guardianCosigners(policy);
    return (
      signers.length >= 2 &&
      signers.every(signer => signer.scheme === 'falcon') &&
      signers.some(signer => sameCommitment(signer.commitment, commitment))
    );
  } catch (error) {
    rethrowTrapOrKill(error);
    return false;
  }
}
