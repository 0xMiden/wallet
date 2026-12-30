/**
 * JS fallback for the secure-hot-key facade. Used by extension and desktop
 * (Tauri reuses this for now; desktop SE work deferred per Phase 4 scope).
 *
 * In this fallback the "ciphertext" is the serialized AuthSecretKey blob —
 * the per-key wrap that mobile gets via Secure Enclave / StrongBox is replaced
 * by the vault-key envelope the caller applies on top before persisting. This
 * means hot-key isolation on extension is only as strong as the vault password
 * (acknowledged in the migration plan, Risks §6).
 */

import { AuthSecretKey, Word } from '@miden-sdk/miden-sdk/lazy';
import { Buffer } from 'buffer';

import { readWasmHandle } from 'lib/miden/sdk/wasm-handle';
import type { AuthScheme } from 'lib/shared/types';

export type GeneratedHotKey = {
  ciphertext: string;
  // SDK serialize().slice(1) form — matches the storage-key convention used by
  // the rest of the wallet so vault.signWord can lookup by this hex directly.
  publicKeyHex: string;
  // Multisig commitment (toCommitment().toHex()) — what MultisigClient.create
  // expects in `signerCommitments`.
  commitmentHex: string;
};

export async function generateHotKey(scheme: AuthScheme = 'ecdsa'): Promise<GeneratedHotKey> {
  const rawSeed = crypto.getRandomValues(new Uint8Array(32));
  const sk = scheme === 'falcon' ? AuthSecretKey.rpoFalconWithRNG(rawSeed) : AuthSecretKey.ecdsaWithRNG(rawSeed);
  return describeHotKey(sk);
}

export async function importHotKey(secretKeyHex: string, _scheme: 'falcon'): Promise<GeneratedHotKey> {
  const sk = AuthSecretKey.deserialize(new Uint8Array(Buffer.from(`02${secretKeyHex}`, 'hex')));
  return describeHotKey(sk);
}

function describeHotKey(sk: AuthSecretKey): GeneratedHotKey {
  return readWasmHandle(sk, secret => {
    const ciphertext = Buffer.from(secret.serialize()).toString('hex');
    return readWasmHandle(secret.publicKey(), publicKey => {
      const publicKeyHex = Buffer.from(publicKey.serialize().slice(1)).toString('hex');
      const commitmentHex = readWasmHandle(publicKey.toCommitment(), commitment => commitment.toHex());
      return { ciphertext, publicKeyHex, commitmentHex };
    });
  });
}

export async function signHotDigest(ciphertext: string, wordHex: string): Promise<string> {
  // Keep the vault's pre-sign check and the synchronous WASM signature in one turn.
  return readWasmHandle(AuthSecretKey.deserialize(new Uint8Array(Buffer.from(ciphertext, 'hex'))), sk =>
    readWasmHandle(Word.fromHex(wordHex), word =>
      readWasmHandle(sk.sign(word), signature => `0x${Buffer.from(signature.serialize().slice(1)).toString('hex')}`)
    )
  );
}

export async function deleteHotKey(_ciphertext: string): Promise<void> {
  // No-op in the JS fallback: the vault-wrapped blob is removed by the caller
  // when it deletes the account record. There's no native handle to release.
}

/**
 * Decode the serialized AuthSecretKey ciphertext and return the raw secret
 * hex (drops the 1-byte scheme prefix). Matches the native
 * plugins' return shape so the facade hands callers a platform-agnostic hex
 * string.
 */
export async function revealHotKey(ciphertext: string): Promise<string> {
  return readWasmHandle(AuthSecretKey.deserialize(new Uint8Array(Buffer.from(ciphertext, 'hex'))), sk =>
    Buffer.from(sk.serialize().slice(1)).toString('hex')
  );
}
