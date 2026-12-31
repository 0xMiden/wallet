import { formatUnits, hexToBytes, isAddress, padHex, parseUnits } from 'viem';
import { sepolia } from 'viem/chains';

import type { QuoteResult } from 'lib/bridge/core/quote';
import type { BridgeRoute } from 'lib/bridge/core/routes';
import type { IUsdcxNetworkFeeBudget } from 'lib/miden/db/types';
import { maxSendableNativeBaseUnits } from 'lib/miden/fees/spendable';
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

/** Whether the effective network offers USDCx withdrawals at all, before any token is chosen. */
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

// Ethereum's Circle domain is shared across network families. Validate the pair only on Testnet.
export function isConsistentWithdrawalDomain(chainId: number, domain: number, sourceNetwork?: string): boolean {
  return (
    (sourceNetwork !== 'testnet' && getEffectiveNetworkName() !== 'testnet') ||
    (chainId === sepolia.id) === (domain === 0)
  );
}

/**
 * Whether `destinationChainId` is a destination a burn can pay out to on the effective network:
 * a `usdcxDestinations` entry, which holds only chains of the effective network's family (testnet chains on
 * testnet), whose withdrawal is available.
 */
export function isUsdcxDestinationChain(destinationChainId: number): boolean {
  const snapshot = getBridgeConfigSnapshot();
  if (destinationChainId === sepolia.id) {
    const source = getEffectiveNetworkName();
    if (snapshot.network !== source || snapshot.config?.network !== source) return false;
  }
  const entry = usdcxDestinations().get(destinationChainId);
  return (
    !!entry &&
    isConsistentWithdrawalDomain(destinationChainId, entry.domain) &&
    featureAvailability('usdcxWithdrawal', snapshot, undefined, destinationChainId).state === 'available'
  );
}

const SEPOLIA_MINIMUM = 3_000_000n;
export const USDCX_BURN_CHECK_THRESHOLD = 5_000_000n;

/** Use only for the selected native Circle withdrawal. Domain zero is shared with Ethereum mainnet. */
export function isSepoliaWithdrawal(chainId?: number): boolean {
  return chainId === sepolia.id && getEffectiveNetworkName() === 'testnet';
}

export function isSepoliaRoute(route: BridgeRoute): boolean {
  return (
    route.provider === 'xreserve' &&
    route.mode === 'send' &&
    route.recovery.network === 'testnet' &&
    route.recovery.config.supportedEvmChains[route.destination.network]?.chainId === sepolia.id
  );
}

/** Never let parseUnits round an extra decimal across a policy boundary. Zero is valid only for a fee. */
export function parseUsdcxAmount(text: string): bigint | undefined {
  if (typeof text !== 'string' || !/^(?:0|[1-9]\d{0,12})(?:\.\d{1,6})?$/.test(text)) return undefined;
  const amount = parseUnits(text, USDCX_DECIMALS);
  return amount <= (1n << 63n) - (1n << 31n) ? amount : undefined;
}

export function usdcxMinimumBurn(minimum: bigint, chainId?: number): bigint {
  const required = minimum > USDCX_MIN_BURN ? minimum : USDCX_MIN_BURN;
  return isSepoliaWithdrawal(chainId) && required < SEPOLIA_MINIMUM ? SEPOLIA_MINIMUM : required;
}

export function usdcxMinimumBurnShortfall(
  amount: bigint,
  minimum = USDCX_MIN_BURN,
  destinationChainId?: number
): { amount: string } | undefined {
  const requiredMinimum = usdcxMinimumBurn(minimum, destinationChainId);
  if (amount >= requiredMinimum) return undefined;
  return { amount: formatUnits(requiredMinimum, USDCX_DECIMALS) };
}

/** A measured burn budget already includes any sponsorship. Keep the larger reserve once. */
export function canFundUsdcxBurn(
  balance: bigint | undefined,
  amount: bigint,
  budget: IUsdcxNetworkFeeBudget,
  verificationBaseFee: number | null
): boolean {
  return (
    balance !== undefined &&
    amount > 0n &&
    /^(0|[1-9]\d{0,18})$/.test(budget.maxAmount) &&
    amount + BigInt(budget.maxAmount) <= balance &&
    amount <= maxSendableNativeBaseUnits(balance, verificationBaseFee)
  );
}

/** A withdrawal estimate is consent to exact gross, deduction and net, until this response's deadline. */
export function sepoliaQuoteDeadline(quote: QuoteResult | undefined, gross: bigint | undefined, now: number): number {
  const fee = parseUsdcxAmount(quote?.fee ?? '');
  const received = parseUsdcxAmount(quote?.received ?? '');
  if (
    quote?.kind !== 'withdrawal' ||
    quote.validity?.kind !== 'time' ||
    !Number.isFinite(quote.validity.expiresAt) ||
    !(quote.validity.expiresAt > now) ||
    gross === undefined ||
    gross < SEPOLIA_MINIMUM ||
    fee === undefined ||
    !received ||
    fee + received !== gross
  )
    throw new UsdcxBurnError('usdcxPayoutQuoteUnavailable');
  return quote.validity.expiresAt;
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
