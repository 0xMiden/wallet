import { useEffect, useState } from 'react';

import { EpochIntentSDK } from '@epoch-protocol/epoch-intents-sdk';
import { useAppKitAccount } from '@reown/appkit/react';
import { sepolia } from 'viem/chains';

import type { RelaySendHooks } from 'lib/evm-relay/provider';
import { findRelaySource, relayServesChain } from 'lib/evm-relay/source';
import { initBridgeConfig } from 'lib/remote-config/runtime';
import type { RelayChainConfig } from 'lib/remote-config/schema';
import { getEpochAllocatorUrl, getRelayChain } from 'lib/remote-config/values';
import type { ReownNativeFailure } from 'lib/walletconnect/native-request-failure';

import { buildEpochReadOnlyWalletClient, buildEpochWalletClient, epochChain, getEvmConnection } from './client';
import { MIDEN_DESTINATION_CHAIN_ID } from './config';
import { buildVaultEvmWalletClient } from './evm-account';

// An instance is reused only for the allocator it was built with, so a config that moves the allocator is picked up
// by the next call instead of reaching the old host. Reconcile watchers, fill polls and withdrawals build one without a
// user action, possibly before this realm hydrated the config, so each build first awaits that (never the network).
type SdkCache = { address: string; chainId: number; apiBaseUrl: string; sdk: EpochIntentSDK };

let defaultCache: SdkCache | null = null;
let midenCache: SdkCache | null = null;
let readOnlyCache: SdkCache | null = null;
let signingCache: SdkCache | null = null;
// The SDK of a relay source. Its relay provider keeps the relay entry of the config that it was built with, so a relay
// entry with another value (a new document) builds a new SDK. `getRelayChain` gives a new object on each read, so the
// cache keeps the entry's value (`relayChainKey`), never the object.
let relayCache: (SdkCache & { relayChainKey: string }) | null = null;

/** The value of a relay entry, for the cache: every field, so any change of the entry builds a new SDK. */
function relayChainKeyOf(relayChain: RelayChainConfig): string {
  return JSON.stringify(relayChain);
}

async function buildSdk(
  address: `0x${string}`,
  apiBaseUrl: string,
  walletOptions: Parameters<typeof buildEpochWalletClient>[1]
): Promise<EpochIntentSDK> {
  const walletClient = await buildEpochWalletClient(address, walletOptions);
  return new EpochIntentSDK({ apiBaseUrl, walletClient });
}

/**
 * Singleton SDK getter. Returns null while disconnected so callers can early-out.
 *
 * - `forMidenFlow: true` → fresh walletClient with chain.id = 999999999 (Miden→EVM).
 * - default → walletClient with chain.id = Sepolia (EVM→Miden and everything else).
 *
 * Caches one instance per (address, flow) so repeated calls in a single
 * session don't rebuild. Resets via `resetEpochSdk()` (called on WC disconnect).
 *
 * `account` is the EVM address that the caller verified and expects to sign. When it is given and the connected
 * address is another one (the comparison ignores letter case), return null and leave every cache as it is. When it
 * matches, build the SDK for that account.
 *
 * When `account` is the relay address of an account of this wallet (and the flow is not `forMidenFlow`), no external
 * wallet takes part: the SDK sends through the relay provider on `chainId` (`buildEpochWalletClient`), and it is cached
 * under its own key. It is null when the relay does not serve `chainId`. `relayHooks` (a relay source only) go to each
 * relay send of that SDK, for example the fee of each send in `deduct` mode; an SDK with hooks is built for the call
 * and is not cached.
 */
export async function getEpochSdk(opts?: {
  forMidenFlow?: boolean;
  chainId?: number;
  allocatorUrl?: string;
  account?: `0x${string}`;
  relayHooks?: RelaySendHooks;
  onNativeSendFailure?: (failure: ReownNativeFailure | undefined | null) => void;
}): Promise<EpochIntentSDK | null> {
  if (opts?.account !== undefined && !opts.forMidenFlow) {
    await initBridgeConfig();
    const relay = findRelaySource(opts.account);
    if (relay !== null) {
      return getRelaySdk(relay.address, opts.chainId ?? sepolia.id, opts.allocatorUrl, opts.relayHooks);
    }
    if (opts.relayHooks !== undefined) return null;
  }
  const onNativeSendFailure = opts?.onNativeSendFailure;
  const { address } = await getEvmConnection();
  if (!address) {
    // WC disconnected — invalidate any SDK still pointing at a now-stale
    // provider/account so the next connect rebuilds cleanly.
    defaultCache = null;
    midenCache = null;
    return null;
  }
  if (opts?.account !== undefined && opts.account.toLowerCase() !== address.toLowerCase()) return null;
  await initBridgeConfig();
  const apiBaseUrl = opts?.allocatorUrl ?? getEpochAllocatorUrl();
  const chainId = opts?.forMidenFlow ? MIDEN_DESTINATION_CHAIN_ID : (opts?.chainId ?? sepolia.id);
  const account = opts?.account ?? (address as `0x${string}`);
  if (onNativeSendFailure) return buildSdk(account, apiBaseUrl, { chainOverride: chainId, onNativeSendFailure });
  const slot = opts?.forMidenFlow ? midenCache : defaultCache;
  if (slot && slot.address === address && slot.chainId === chainId && slot.apiBaseUrl === apiBaseUrl) {
    return slot.sdk;
  }
  const sdk = await buildSdk(account, apiBaseUrl, { chainOverride: chainId });
  const entry: SdkCache = { address, chainId, apiBaseUrl, sdk };
  if (opts?.forMidenFlow) {
    midenCache = entry;
  } else {
    defaultCache = entry;
  }
  return sdk;
}

/**
 * The SDK of the relay address `address` on `chainId`, or null when the relay does not serve that chain. With
 * `relayHooks`, a new SDK whose relay sends use them, which the cache does not keep.
 */
async function getRelaySdk(
  address: `0x${string}`,
  chainId: number,
  allocatorUrl: string | undefined,
  relayHooks: RelaySendHooks | undefined
): Promise<EpochIntentSDK | null> {
  const relayChain = getRelayChain(chainId);
  if (relayChain === null || !relayServesChain(chainId)) return null;
  const apiBaseUrl = allocatorUrl ?? getEpochAllocatorUrl();
  if (relayHooks !== undefined) return buildSdk(address, apiBaseUrl, { chainOverride: chainId, relayHooks });
  const relayChainKey = relayChainKeyOf(relayChain);
  const cached = relayCache;
  if (
    cached?.address === address &&
    cached.chainId === chainId &&
    cached.apiBaseUrl === apiBaseUrl &&
    cached.relayChainKey === relayChainKey
  ) {
    return cached.sdk;
  }
  const sdk = await buildSdk(address, apiBaseUrl, { chainOverride: chainId });
  relayCache = { address, chainId, apiBaseUrl, relayChainKey, sdk };
  return sdk;
}

/**
 * Read-only Miden→EVM SDK that needs NO connected EVM wallet — the EVM leg is
 * solver-fulfilled against a Miden-side P2IDE note, so nothing is signed on EVM.
 * `sponsorAddress` is the destination, which doubles as the walletClient account.
 * Used by the send-flow Fast route (quote + send) so the user only supplies the
 * recipient address. Caches one instance per destination.
 */
export async function getEpochReadOnlySdk(
  destinationAddress: `0x${string}`,
  savedAllocatorUrl?: string
): Promise<EpochIntentSDK> {
  await initBridgeConfig();
  const apiBaseUrl = savedAllocatorUrl ?? getEpochAllocatorUrl();
  const chainId = MIDEN_DESTINATION_CHAIN_ID;
  const cached = readOnlyCache;
  if (cached?.address === destinationAddress && cached.chainId === chainId && cached.apiBaseUrl === apiBaseUrl) {
    return cached.sdk;
  }
  const walletClient = buildEpochReadOnlyWalletClient(destinationAddress, {
    chainOverride: MIDEN_DESTINATION_CHAIN_ID
  });
  const sdk = new EpochIntentSDK({ apiBaseUrl, walletClient });
  readOnlyCache = { address: destinationAddress, chainId, apiBaseUrl, sdk };
  return sdk;
}

/**
 * Write-capable SDK bound to the wallet-derived EVM account of a Miden
 * account (the Epoch position owner). Needs NO connected external wallet —
 * signing round-trips to the vault via the WalletClient from
 * buildVaultEvmWalletClient. This is the withdraw path: the SDK's Compact
 * writes (`withdrawToken` etc.) sign and broadcast on `chainId` as `evmAddress`.
 * The chain defaults to Sepolia. The cache key is the owner address, that chain, and the allocator.
 */
export async function getEpochSigningSdk(
  midenAccountPublicKey: string,
  evmAddress: `0x${string}`,
  chainId: number = sepolia.id
): Promise<EpochIntentSDK> {
  await initBridgeConfig();
  const apiBaseUrl = getEpochAllocatorUrl();
  const cached = signingCache;
  if (cached?.address === evmAddress && cached.chainId === chainId && cached.apiBaseUrl === apiBaseUrl) {
    return cached.sdk;
  }
  const walletClient = buildVaultEvmWalletClient(midenAccountPublicKey, evmAddress, undefined, epochChain(chainId));
  const sdk = new EpochIntentSDK({ apiBaseUrl, walletClient });
  signingCache = { address: evmAddress, chainId, apiBaseUrl, sdk };
  return sdk;
}

/**
 * Ensure the wallet-derived EVM owner is delegated to Epoch's EIP-7702 smart
 * account on `chainId` (Sepolia when none is given). This is intentionally
 * separate from the Miden-funded deposit path: only EVM write flows (notably
 * Smart Withdraw) need the delegation. The status probe makes this safe to
 * call before every write.
 */
export async function ensureEpochSmartAccount(
  midenAccountPublicKey: string,
  evmAddress: `0x${string}`,
  guardedSdk?: EpochIntentSDK,
  chainId: number = sepolia.id
): Promise<EpochIntentSDK> {
  const sdk = guardedSdk ?? (await getEpochSigningSdk(midenAccountPublicKey, evmAddress, chainId));
  const status = await sdk.getWalletGaslessStatus(chainId);

  if (status.delegation === 'epoch') {
    return sdk;
  }
  if (status.delegation === 'other') {
    throw new Error('The EVM account is delegated to an unsupported smart-account implementation.');
  }

  const setup = await sdk.convertToSmartAccount({ chainId });
  if (!setup.ok) {
    throw new Error(setup.reason ?? 'Failed to enable the Epoch smart account.');
  }

  await waitForEpochDelegation(sdk, chainId);
  return sdk;
}

// The SDK's own setup screen waits as long. Base landed in 7 s and Ethereum in 28 s on 2026-11-04 (#2117).
const DELEGATION_WAIT_MS = 60_000;
const DELEGATION_POLL_MS = 2_000;

/**
 * Wait until the setup transaction has landed. Epoch SDK 2.0.1 returns from `convertToSmartAccount` once the relay
 * accepts the transaction, not once it is on chain, and then reports the delegation as `epoch` while the chain still
 * shows none, so the chain is read until it shows the delegation. A failed read is tried again until the wait ends.
 */
async function waitForEpochDelegation(sdk: EpochIntentSDK, chainId: number): Promise<void> {
  const deadline = Date.now() + DELEGATION_WAIT_MS;
  for (;;) {
    const status = await sdk.getWalletGaslessStatus(chainId).catch(() => undefined);
    switch (status?.delegation) {
      case 'epoch':
        return;
      case 'other':
        throw new Error('The EVM account is delegated to an unsupported smart-account implementation.');
      default:
        if (Date.now() >= deadline) {
          throw new Error('Epoch smart-account setup completed but the delegation is not active.');
        }
        await new Promise<void>(resolve => setTimeout(resolve, DELEGATION_POLL_MS));
    }
  }
}

export function resetEpochSdk(): void {
  defaultCache = null;
  midenCache = null;
  readOnlyCache = null;
  signingCache = null;
  relayCache = null;
}

/**
 * React wrapper for the default (Sepolia-chain) SDK. Rebuilds when the
 * connected address changes. Per Epoch's docs we initialize inside useEffect
 * (not useMemo) so React Strict Mode double-mounts don't leave us with
 * `undefined` mid-render.
 */
export function useEpochSdk(): EpochIntentSDK | null {
  const { address, status } = useAppKitAccount({ namespace: 'eip155' });
  const [sdk, setSdk] = useState<EpochIntentSDK | null>(null);

  useEffect(() => {
    if (status !== 'connected' || !address) {
      setSdk(null);
      return;
    }
    let cancelled = false;
    getEpochSdk()
      .then(s => {
        if (!cancelled) setSdk(s);
      })
      .catch(err => {
        console.error('[epoch] useEpochSdk init failed', err);
        if (!cancelled) setSdk(null);
      });
    return () => {
      cancelled = true;
    };
  }, [address, status]);

  return sdk;
}
