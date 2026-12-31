import { RpcClient } from '@miden-sdk/miden-sdk/lazy';

import { isMidenAsset } from 'lib/miden/assets';
import { fetchFromStorage, putToStorage } from 'lib/miden/front/storage';
import { accountRefToSdk } from 'lib/miden/sdk/helpers';
import { isWasmTrap } from 'lib/miden/sdk/wasm-handle';
import { withStorageDeadline } from 'lib/miden/storage-deadline';
import { ensureSdkWasmReady, getRpcEndpoint } from 'lib/miden-chain/constants';
import { withRpcTimeout } from 'lib/miden-chain/rpc-timeout';

import { DEFAULT_TOKEN_METADATA } from './defaults';
import { readFaucetProofMetadata } from './faucet-proof';
import { getNativeDisplayMetadataSync } from './native';
import {
  ensureTokensMetadataSchema,
  METADATA_QUEUE_JOB_TIMEOUT_MS,
  TOKENS_BASE_METADATA_STORAGE_KEY,
  updateTokensBaseMetadata
} from './storage';
import { AssetMetadata } from './types';

async function persistTokenMetadata(
  assetId: string,
  metadata: AssetMetadata,
  shouldPersist: () => boolean = () => true
): Promise<void> {
  await updateTokensBaseMetadata(
    { [assetId]: metadata },
    () => fetchFromStorage<Record<string, AssetMetadata>>(TOKENS_BASE_METADATA_STORAGE_KEY),
    cached => putToStorage(TOKENS_BASE_METADATA_STORAGE_KEY, cached),
    shouldPersist
  );
}

async function cacheTokenMetadata(
  assetId: string,
  metadata: AssetMetadata,
  shouldPersist: () => boolean = () => true
): Promise<AssetMetadata> {
  if (!shouldPersist()) return metadata;
  try {
    await persistTokenMetadata(assetId, metadata, shouldPersist);
  } /* c8 ignore next 2 -- metadata remains usable when persistence is unavailable */ catch {
    // A storage failure must not turn a successful RPC response into a metadata failure.
  }

  return metadata;
}

export async function fetchTokenMetadata(
  assetId: string,
  shouldPersist: () => boolean = () => true
): Promise<AssetMetadata> {
  if (isMidenAsset(assetId)) return getNativeDisplayMetadataSync();

  // Check cache before hitting RPC
  if (shouldPersist()) {
    try {
      // Records of an older shape must not be served. This clears them one time per wallet.
      await ensureTokensMetadataSchema(fetchFromStorage, putToStorage, shouldPersist);
      if (shouldPersist()) {
        const cached = await withStorageDeadline(
          () => fetchFromStorage<Record<string, AssetMetadata>>(TOKENS_BASE_METADATA_STORAGE_KEY),
          'token-metadata-cache-read',
          METADATA_QUEUE_JOB_TIMEOUT_MS
        );
        if (cached && cached[assetId]) {
          return cached[assetId];
        }
      }
    } /* c8 ignore next 2 -- IndexedDB cache miss, defensive fallback */ catch {
      // Cache miss - proceed to RPC
    }
  }

  return fetchChainTokenMetadata(assetId, shouldPersist);
}

/** Reads RPC metadata directly, without display branding or the general token cache. */
export async function fetchChainTokenMetadata(
  assetId: string,
  shouldPersist: () => boolean = () => true
): Promise<AssetMetadata> {
  try {
    // Page-side: gate on SDK WASM readiness so the wasm-bindgen `Endpoint`
    // constructor doesn't fire before the SDK chunk has hydrated. Without
    // this, the first faucet metadata fetch on a freshly-loaded page reliably
    // hits "Cannot read properties of undefined (reading '__wbindgen_malloc')",
    // gets blacklisted via `autoFetchMetadataFails`, and the token displays
    // with default metadata for the rest of the session.
    await ensureSdkWasmReady();
    const accountId = accountRefToSdk(assetId);
    const endpoint = getRpcEndpoint();
    const rpcClient = new RpcClient(endpoint);
    let rpcAttempt: ReturnType<RpcClient['getAccountProof']> | undefined;
    let proof: Awaited<ReturnType<RpcClient['getAccountProof']>> | undefined;
    let wasmTrapped = false;
    try {
      proof = await withRpcTimeout(
        () => {
          try {
            rpcAttempt = rpcClient.getAccountProof(accountId);
          } catch (err) {
            if (isWasmTrap(err)) wasmTrapped = true;
            throw err;
          }
          return rpcAttempt;
        },
        'faucet-metadata-proof',
        { retries: 0 }
      );
      let hasHeader: ReturnType<NonNullable<typeof proof>['accountHeader']>;
      let metadata: AssetMetadata | undefined;
      try {
        hasHeader = proof.accountHeader();
        if (hasHeader) {
          try {
            metadata = readFaucetProofMetadata(proof);
          } catch (err) {
            if (isWasmTrap(err)) throw err;
            // A present public header with incompatible standard storage is deterministic.
            console.warn('Invalid standard faucet metadata for', assetId, '- using default metadata', err);
          }
        }
      } catch (err) {
        if (isWasmTrap(err)) wasmTrapped = true;
        throw err;
      } finally {
        if (!wasmTrapped) {
          try {
            proof.free?.();
          } catch (err) {
            if (isWasmTrap(err)) wasmTrapped = true;
            throw err;
          }
        }
      }

      if (!hasHeader) {
        let isPublic = false;
        try {
          isPublic = accountId.isPublic();
        } catch (err) {
          if (isWasmTrap(err)) wasmTrapped = true;
          throw err;
        }
        if (isPublic) {
          // if the account was public and we couldn't fetch metadata it should not happen in first place
          // but in case it does we return unknown metadata without caching it so a later fetch can retry
          console.warn('Failed to fetch metadata from chain for', assetId, 'Using default metadata');
          return DEFAULT_TOKEN_METADATA;
        }
        // if the account is private we are assigning it the unknown metadata, as there is no way to fetch the metadata from chain
        return cacheTokenMetadata(assetId, DEFAULT_TOKEN_METADATA, shouldPersist);
      }

      return cacheTokenMetadata(assetId, metadata ?? DEFAULT_TOKEN_METADATA, shouldPersist);
    } finally {
      if (rpcAttempt) {
        void rpcAttempt.then(
          resolved => {
            if (wasmTrapped) return;
            try {
              if (resolved !== proof) resolved?.free?.();
            } catch (err) {
              if (isWasmTrap(err)) wasmTrapped = true;
              // Ignore cleanup errors on late-settling WASM handles.
            } finally {
              if (!wasmTrapped) {
                try {
                  rpcClient.free?.();
                } catch {
                  // Ignore cleanup errors on late-settling WASM handles.
                }
              }
            }
          },
          err => {
            if (isWasmTrap(err)) wasmTrapped = true;
            if (!wasmTrapped) {
              try {
                rpcClient.free?.();
              } catch {
                // Ignore cleanup errors on late-settling WASM handles.
              }
            }
          }
        );
      } else if (!wasmTrapped) {
        try {
          rpcClient.free?.();
        } catch {
          // Ignore cleanup errors on WASM handles.
        }
      }
    }
  } catch (err) {
    console.error(err);

    throw new NotFoundTokenMetadata();
  }
}

export class NotFoundTokenMetadata extends Error {
  name = 'NotFoundTokenMetadata';
  message = 'Metadata for token not found';
}
