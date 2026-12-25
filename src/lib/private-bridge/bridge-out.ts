import { isAddress } from 'viem';

import { accountRefToSdk } from 'lib/miden/sdk/helpers';
import { retireWasmClientForUnheldTrap } from 'lib/miden/sdk/miden-client';
import { isWasmTrap } from 'lib/miden/sdk/wasm-handle';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { cacheScope, getNativeAssetId } from 'lib/miden-chain/native-asset';
import { initBridgeConfig } from 'lib/remote-config/runtime';
import { MAX_PRIVATE_BRIDGE_HOURS } from 'lib/remote-config/schema';
import { getPrivateBridgeConfig } from 'lib/remote-config/values';
import { throwIfAborted } from 'lib/shared/abort';
import { readUsdcxMinimumBurn } from 'lib/usdcx/burn';
import { readUsdcxBurnPrice } from 'lib/usdcx/burn-price';
import { getUsdcxDestination } from 'lib/usdcx/constant';
import { requireUsdcxFaucetId, UsdcxBurnError, validateUsdcxWithdrawal } from 'lib/usdcx/withdrawal';

import { PrivateBridgeError } from './errors';
import { createBridgeNotes } from './notes';
import { PRIVATE_BRIDGE_RECORD_VERSION, type PrivateBridgeRecord } from './record';
import { newReleaseId } from './release';

/** The fee of the passthrough transaction. `checks/contract-attacks.mjs` of the service checks its margin. */
export const PASSTHROUGH_FEE = 10_000n;
/** The burn pays this many times the price of now, because the price can go up during the wait. */
export const BURN_PRICE_MARGIN = 10n;

const MAX_WAIT_MS = MAX_PRIVATE_BRIDGE_HOURS * 60 * 60 * 1000;

export interface PrivateBridgeOutInputs {
  senderPublicKey: string;
  /** The amount of the burn in USDCx base units. The fee and the sponsorship come on top of it. */
  amount: bigint;
  destinationAddress: string;
  destinationChainId: number;
  /** A time in milliseconds, with the random wait in it. The service does not add one. */
  releaseAt: number;
  signal?: AbortSignal;
}

/**
 * Builds and verifies a private bridge-out. It sends nothing. The caller must store the record before it sends the
 * private note (`record.ts`).
 *
 * Call it outside `withWasmClientLock`: it reads the node, on RpcClients of its own, and it makes no call on the
 * client. Because no lock sees a trap here, it retires the client for one itself. An amount or destination that a
 * burn cannot have gives a `UsdcxBurnError`; all other refusals give a `PrivateBridgeError`.
 */
export async function buildPrivateBridgeOut(inputs: PrivateBridgeOutInputs): Promise<PrivateBridgeRecord> {
  try {
    return await build(inputs);
  } catch (error) {
    if (isWasmTrap(error)) retireWasmClientForUnheldTrap(error);
    throw error;
  }
}

async function build(inputs: PrivateBridgeOutInputs): Promise<PrivateBridgeRecord> {
  const { senderPublicKey, amount, destinationAddress, destinationChainId, releaseAt, signal } = inputs;
  throwIfAborted(signal);
  await Promise.all([initBridgeConfig(), ensureSdkWasmReady()]);
  if (getPrivateBridgeConfig() === null) throw new PrivateBridgeError('not_configured');
  // The ID of an account contains its storage mode.
  const sender = accountRefToSdk(senderPublicKey);
  if (sender.isPublic()) throw new PrivateBridgeError('public_account');
  // `isAddress` checks the checksum of a mixed-case address. Money that goes to the zero address is lost.
  if (!isAddress(destinationAddress) || BigInt(destinationAddress) === 0n) {
    throw new UsdcxBurnError('usdcxInvalidDestination');
  }
  const scope = cacheScope();
  const nativeFaucet = await getNativeAssetId();
  const [minimum, burnPrice] = await Promise.all([readUsdcxMinimumBurn({ requireProof: true }), readUsdcxBurnPrice()]);
  throwIfAborted(signal);

  // No await from here. All values are of the node and the document that the wallet uses now.
  const config = getPrivateBridgeConfig();
  const faucet = requireUsdcxFaucetId();
  if (config === null || scope !== cacheScope() || faucet !== nativeFaucet) {
    throw new PrivateBridgeError('configuration_changed');
  }
  if (!Number.isSafeInteger(releaseAt) || releaseAt < 0 || releaseAt > Date.now() + MAX_WAIT_MS) {
    throw new PrivateBridgeError('release_time_invalid');
  }
  validateUsdcxWithdrawal(faucet, destinationChainId, amount, minimum);
  const sponsorship = burnPrice * BURN_PRICE_MARGIN;
  const { body, noteId, burnNoteId } = createBridgeNotes({
    senderId: sender.toString(),
    passthroughId: config.passthroughId,
    faucetId: accountRefToSdk(faucet).toString(),
    amount,
    fee: PASSTHROUGH_FEE,
    sponsorship,
    destinationAddress,
    destinationDomain: getUsdcxDestination(destinationChainId).domain
  });
  return {
    version: PRIVATE_BRIDGE_RECORD_VERSION,
    network: getEffectiveNetworkName(),
    serviceUrl: config.baseUrl,
    releaseId: newReleaseId(),
    body: { ...body, releaseAt },
    noteId,
    burnNoteId,
    amount: amount.toString(),
    fee: PASSTHROUGH_FEE.toString(),
    sponsorship: sponsorship.toString(),
    destinationAddress: destinationAddress.toLowerCase(),
    destinationChainId,
    status: 'prepared'
  };
}
