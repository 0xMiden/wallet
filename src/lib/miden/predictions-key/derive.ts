import { utf8ToBytes } from '@noble/hashes/utils';
import type { Hex } from 'viem';

import {
  deriveHyperCoreBurnerKey,
  type DerivedHyperCoreBurnerKey,
  type HyperCoreBurnerDeriveSpec,
  type HyperCoreBurnerMetadata
} from 'lib/miden/perps-key/derive';

/**
 * Frozen HKDF-SHA256 domain separation salt for Predictions burner addresses.
 * Strictly distinct from `PERPS_BURNER_HKDF_SALT` so Predictions and Perps
 * addresses never collide or link across HyperCore ledgers.
 */
export const PREDICTIONS_BURNER_HKDF_SALT = 'Bread predictions burner v1';
export const PREDICTIONS_BURNER_GAP_LIMIT = 5;
export const MAX_PREDICTIONS_BURNER_INDEX = 19;

const MAX_PREDICTIONS_RETRY_ATTEMPTS = 3;

export type DerivedPredictionsBurner = DerivedHyperCoreBurnerKey;
export type PredictionsBurnerMetadata = HyperCoreBurnerMetadata;

const PREDICTIONS_BURNER_DERIVE_SPEC: HyperCoreBurnerDeriveSpec = {
  domainLabel: 'Predictions',
  saltBytes: utf8ToBytes(PREDICTIONS_BURNER_HKDF_SALT),
  maxIndex: MAX_PREDICTIONS_BURNER_INDEX,
  maxRetryAttempts: MAX_PREDICTIONS_RETRY_ATTEMPTS
};

/**
 * Deterministically derives Predictions burner `index` from a root EVM private key
 * via RFC 5869 HKDF-SHA256. Never falls back to BIP-39 so keys remain unlinkable.
 */
export function derivePredictionsBurnerKey(
  rootEvmPrivateKey: Hex,
  index: number,
  expandOverride?: (info: Uint8Array) => Uint8Array
): DerivedPredictionsBurner {
  return deriveHyperCoreBurnerKey(rootEvmPrivateKey, index, PREDICTIONS_BURNER_DERIVE_SPEC, expandOverride);
}
