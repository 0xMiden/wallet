import { formatUnits, hexToBytes, isAddress, padHex } from 'viem';
import { sepolia } from 'viem/chains';

import { sameWalletAccountId } from 'lib/miden/sdk/helpers';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { getNativeAssetIdSync } from 'lib/miden-chain/native-asset';
import { featureAvailability } from 'lib/remote-config/availability';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';

import { USDCX_DECIMALS, USDCX_MIN_BURN, usdcxDestinations, usdcxPayoutFeeShortfall } from './constant';

export class UsdcxBurnError extends Error {
  /** `values` fills the copy's placeholders, such as the fee allowance a burn must exceed. */
  constructor(
    readonly translationKey: string,
    readonly values?: Record<string, string>
  ) {
    super(translationKey);
    this.name = 'UsdcxBurnError';
  }
}

/**
 * The USDCx faucet id. USDCx is the chain's native asset, so the id is the one the wallet discovers
 * (`lib/miden-chain/native-asset`), never a compiled constant. Throws until the first discovery lands.
 */
export function requireUsdcxFaucetId(): string {
  const faucetId = getNativeAssetIdSync();
  if (!faucetId) throw new UsdcxBurnError('usdcxFaucetUnavailable');
  return faucetId;
}

export function isUsdcxFaucet(faucetId: string | undefined): boolean {
  const usdcxFaucetId = getNativeAssetIdSync();
  return !!faucetId && !!usdcxFaucetId && sameWalletAccountId(faucetId, usdcxFaucetId);
}

/** Whether the effective network offers USDCx withdrawals at all, before any token is chosen: testnet only. */
export function isUsdcxWithdrawalNetwork(): boolean {
  return featureAvailability('usdcxWithdrawal', getBridgeConfigSnapshot()).state === 'available';
}

export function isUsdcxWithdrawalAvailable(faucetId: string | undefined, chainId?: number): boolean {
  const available = chainId === undefined ? isUsdcxWithdrawalNetwork() : isUsdcxDestinationChain(chainId);
  return available && isUsdcxFaucet(faucetId);
}

/**
 * Canonical XReserveBurnItems of miden-usdcx 0.17: three words, `[domain, 0, 0, 0]`, then the
 * recipient's eight LE u32 limbs as a double word. The faucet's burn policy refuses a domain
 * word whose padding is not zero.
 */
export function encodeBurnWithdrawal(destinationAddress: string, destinationDomain: number): bigint[] {
  if (!Number.isInteger(destinationDomain) || destinationDomain < 0 || destinationDomain > 0xffffffff) {
    throw new UsdcxBurnError('usdcxInvalidDestination');
  }
  if (!isAddress(destinationAddress)) throw new UsdcxBurnError('usdcxInvalidDestination');
  const bytes = hexToBytes(padHex(destinationAddress, { size: 32 }));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return [
    BigInt(destinationDomain),
    0n,
    0n,
    0n,
    ...Array.from({ length: 8 }, (_, i) => BigInt(view.getUint32(i * 4, true)))
  ];
}

/**
 * Whether `destinationChainId` is a destination a burn can pay out to on the effective network:
 * a `usdcxDestinations` entry, which holds only chains of the effective network's family (testnet chains on
 * testnet), whose withdrawal is available.
 */
export function isUsdcxDestinationChain(destinationChainId: number): boolean {
  const entry = usdcxDestinations().get(destinationChainId);
  return (
    !!entry &&
    featureAvailability('usdcxWithdrawal', getBridgeConfigSnapshot(), undefined, destinationChainId).state ===
      'available'
  );
}

export function isSepoliaWithdrawal(destinationChainId?: number): boolean {
  return destinationChainId === sepolia.id && getEffectiveNetworkName() === 'testnet';
}

export function usdcxBurnMinimum(minimum: bigint, destinationChainId?: number): bigint {
  const floor = isSepoliaWithdrawal(destinationChainId) ? 3_000_000n : USDCX_MIN_BURN;
  return minimum > floor ? minimum : floor;
}

/** The effective minimum a burn falls below, formatted for `usdcxBelowMinimumBurn`. */
export function usdcxMinimumBurnShortfall(
  amount: bigint,
  minimum = USDCX_MIN_BURN,
  destinationChainId?: number
): { amount: string } | undefined {
  const requiredMinimum = usdcxBurnMinimum(minimum, destinationChainId);
  if (amount >= requiredMinimum) return undefined;
  return { amount: formatUnits(requiredMinimum, USDCX_DECIMALS) };
}

export function usdcxBurnAmountIssue(
  amount: bigint | undefined,
  minimum: bigint,
  destinationChainId?: number
):
  | {
      key: 'usdcxInvalidAmount' | 'usdcxBelowMinimumBurn' | 'usdcxSendMoreThanPayoutFee';
      values?: Record<string, string>;
    }
  | undefined {
  if (amount === undefined || amount <= 0n) return { key: 'usdcxInvalidAmount' };
  const shortfall = usdcxMinimumBurnShortfall(amount, minimum, destinationChainId);
  if (shortfall) return { key: 'usdcxBelowMinimumBurn', values: shortfall };
  if (destinationChainId === undefined) return;
  const fee = usdcxPayoutFeeShortfall(destinationChainId, amount);
  if (fee) return { key: 'usdcxSendMoreThanPayoutFee', values: fee };
  return undefined;
}

export function validateUsdcxWithdrawal(
  faucetId: string,
  destinationChainId: number,
  amount: bigint,
  minimum = USDCX_MIN_BURN
): void {
  if (!isUsdcxWithdrawalAvailable(faucetId)) throw new UsdcxBurnError('usdcxUnsupportedFaucet');
  if (!isUsdcxDestinationChain(destinationChainId)) throw new UsdcxBurnError('usdcxInvalidDestination');
  const issue = usdcxBurnAmountIssue(amount, minimum, destinationChainId);
  if (issue) throw new UsdcxBurnError(issue.key, issue.values);
}
