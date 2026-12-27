// Read the two secrets: the relayer key and the RPC URL of each chain. No function returns or logs a secret value,
// except relayerKey, whose value only the signers use, and rpcUrlOf, whose value only the chain reader uses.
import { privateKeyToAddress } from 'viem/accounts';

import type { Hex } from './config';
import type { Env } from './types';

/** 64 hex characters, with or without `0x`. */
const PRIVATE_KEY = /^(?:0x)?([0-9a-fA-F]{64})$/;

/** The last derivation. It saves one curve multiplication per request. */
let derived: { key: Hex; address: Hex | null } | null = null;

function deriveAddress(key: Hex): Hex | null {
  try {
    const address = privateKeyToAddress(key);
    return `0x${address.slice(2).toLowerCase()}`;
  } catch {
    // The key is 32 bytes of hex but not a valid secp256k1 scalar.
    return null;
  }
}

/**
 * The relayer key, always with the `0x` prefix. RELAYER_PRIVATE_KEY can have the prefix or not. Null when it is missing
 * or is not 64 hex characters after the optional prefix. Only the signers and `relayerAddress` use the value.
 */
export function relayerKey(env: Env): Hex | null {
  const key = env.RELAYER_PRIVATE_KEY;
  if (typeof key !== 'string') return null;
  const digits = PRIVATE_KEY.exec(key)?.[1];
  return digits === undefined ? null : `0x${digits}`;
}

/** The relayer address, lower case. Null when RELAYER_PRIVATE_KEY is missing or is not a valid key. */
export function relayerAddress(env: Env): Hex | null {
  const key = relayerKey(env);
  if (key === null) return null;
  if (derived?.key !== key) derived = { key, address: deriveAddress(key) };
  return derived.address;
}

/**
 * The JSON-RPC URL of a chain from the key `RPC_URL_<chainId>` of the env. In the env in effect (rpc-settings.ts) that is
 * the dashboard endpoint when an operator set one, else the secret. Null when it is missing or not an HTTP(S) URL.
 */
export function rpcUrlOf(env: Env, chainId: number): string | null {
  const value: unknown = Reflect.get(env, `RPC_URL_${chainId}`);
  if (typeof value !== 'string') return null;
  try {
    const { protocol } = new URL(value);
    switch (protocol) {
      case 'https:':
      case 'http:':
        return value;
      default:
        return null;
    }
  } catch {
    return null;
  }
}
