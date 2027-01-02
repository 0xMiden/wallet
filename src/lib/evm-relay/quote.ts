/**
 * The relay fee of a batch in `deduct` mode, for a caller that reviews it: ask the relay for a quote, check it
 * against the wallet config, show it, then give it to `submit` (or to the provider's `feeFor`) as the reviewed fee.
 * Before the funds are at the deposit address, `estimateRelayFee` gives a checked estimate for display only.
 * This module knows no bridge and signs nothing.
 */
import type { Address } from 'viem';

import type { RelayChainConfig } from 'lib/remote-config/schema';
import { getRelayChain } from 'lib/remote-config/values';

import { STANDARD_NONCE_KEY, type BatchCall } from './batch';
import { fetchRelayEstimate, fetchRelayQuote, type RelayClientOptions, type RelayQuoteQuery } from './client';
import { RelayRefusedError, RelayUnavailableError } from './errors';
import { relayFeeTokenPriceMicroUsd } from './fee-price';
import {
  SHIELD_MAX_FEE_MICRO_USD,
  assertRelayEstimateMatches,
  assertRelayQuoteMatches,
  type RelayFeeTokenValue,
  type RelayReviewedFee
} from './guards';
import type { RelaySource } from './source';
import type { RelayFeeEstimate, RelayQuote } from './types';

/**
 * The fee token of a quote as the caller knows it: its address (the zero address is the native coin) and its
 * decimals. The decimals come from the caller's own token record, never from the relay service.
 */
export interface RelayFeeAsset {
  address: Address;
  decimals: number;
}

/** A quote that passed `assertRelayQuoteMatches`, with the wallet's value of the fee token that the check used. */
export interface RelayCheckedQuote extends RelayQuote {
  tokenValue: RelayFeeTokenValue;
}

/** The relay of a caller that does not use the deposit relay, such as a Borrow loan. Give both values or none. */
interface RelayEndpointOptions {
  /** The relay entry of the chain. Defaults to `getRelayChain(chainId)`. */
  chain?: RelayChainConfig;
  /** The base URL of the request. Defaults to the one of the deposit relay (`getRelayBaseUrl`). */
  baseUrl?: string;
}

const clientOptions = ({ baseUrl }: RelayEndpointOptions): [] | [RelayClientOptions] =>
  baseUrl === undefined ? [] : [{ baseUrl }];

export interface QuoteRelayFeeOptions extends RelayEndpointOptions {
  /** Whether the batch carries the EIP-7702 authorization. Without it, the relay reads the chain. */
  authorization?: boolean;
  /** Optional Calibur nonce key (`0n` for Burner Shield). Defaults to `RELAY_NONCE_KEY`. */
  nonceKey?: bigint;
  /** Optional USD fee cap in micro-dollars. Defaults to `$0.50` for `STANDARD_NONCE_KEY`, else `chain.maxFeeMicroUsd`. */
  maxFeeMicroUsd?: bigint;
  /** Tests replace the service call, the price read and the clock (ms). */
  fetchQuote?: (query: RelayQuoteQuery) => Promise<RelayQuote>;
  priceMicroUsd?: (chainId: number, token: Address) => Promise<bigint | undefined>;
  now?: () => number;
}

/**
 * The checked quote of a batch of `calls` (without the fee call) from the relay address `from` on `chainId`, paid in
 * `feeToken`. The wallet reads its own USD price of the fee token first, and checks the USD value of the quoted fee
 * against the fee limit of the chain. It throws:
 * - `RelayUnavailableError` (`not_configured`) when the config has no relay entry for the chain;
 * - `RelayRefusedError` (`fee-price-unavailable`) when the wallet has no fresh price of the fee token. The relay is
 *   not asked then;
 * - the errors of `fetchRelayQuote` (`RelayApiError` such as `fee_not_needed` in `sponsor` mode,
 *   `fee_token_not_accepted`, `simulation_failed` or `price_unavailable`; `RelayUnavailableError`; a `TypeError` for a
 *   bad argument);
 * - the errors of `assertRelayQuoteMatches` (`RelayMismatchError`, `RelayRefusedError` `fee-not-accepted` or
 *   `quote-expired`).
 * Submit the signed quote before its `validUntil` time. The relay checks the gas estimate against the quote.
 */
export async function quoteRelayFee(
  from: RelaySource | Address,
  chainId: number,
  calls: readonly BatchCall[],
  feeToken: RelayFeeAsset,
  options: QuoteRelayFeeOptions = {}
): Promise<RelayCheckedQuote> {
  const fetchQuote = options.fetchQuote ?? (request => fetchRelayQuote(request, ...clientOptions(options)));
  const now = options.now ?? (() => Date.now());
  const { chain, query, tokenValue, maxFeeMicroUsd } = await feeRequest(from, chainId, calls, feeToken, options);
  const quote = await fetchQuote(query);
  assertRelayQuoteMatches(quote, chain, feeToken.address, tokenValue, Math.floor(now() / 1000), maxFeeMicroUsd);
  return { ...quote, tokenValue };
}

/** An estimate that passed `assertRelayEstimateMatches`, with the wallet's value of the fee token that the check used. */
export interface RelayCheckedEstimate extends RelayFeeEstimate {
  tokenValue: RelayFeeTokenValue;
}

export interface EstimateRelayFeeOptions extends RelayEndpointOptions {
  /** Whether the batch will carry the EIP-7702 authorization. Without it, the relay reads the chain. */
  authorization?: boolean;
  /** Optional Calibur nonce key (`0n` for Burner Shield). Defaults to `RELAY_NONCE_KEY`. */
  nonceKey?: bigint;
  /** Optional USD fee cap in micro-dollars. Defaults to `$0.50` for `STANDARD_NONCE_KEY`, else `chain.maxFeeMicroUsd`. */
  maxFeeMicroUsd?: bigint;
  /** Tests replace the service call and the price read. */
  fetchEstimate?: (query: RelayQuoteQuery) => Promise<RelayFeeEstimate>;
  priceMicroUsd?: (chainId: number, token: Address) => Promise<bigint | undefined>;
}

/**
 * The checked fee estimate of a batch of `calls` (without the fee call) from the relay address `from` on `chainId`,
 * paid in `feeToken`, before the funds are at the address. The relay simulates the calls as the relayer (overriding the
 * ERC-20 balance slot via `stateDiff` when detected), so build the calls with a tiny amount: if a token lacks a
 * detectable slot and the relayer holds too little, the relay answers `simulation_failed`. The result is for display,
 * and for the amount that the flow holds back for the fee. It is never given to `submit`: it has no signature, and the
 * relay takes only a quote (`quoteRelayFee`) with the batch.
 *
 * As `quoteRelayFee`, it reads the wallet's own USD price of the fee token first, and checks the USD value of the fee
 * against the fee limit of the chain. It throws:
 * - `RelayUnavailableError` (`not_configured`) when the config has no relay entry for the chain;
 * - `RelayRefusedError` (`fee-price-unavailable`) when the wallet has no fresh price of the fee token. The relay is
 *   not asked then;
 * - the errors of `fetchRelayEstimate` (`RelayApiError` such as `fee_not_needed` in `sponsor` mode,
 *   `fee_token_not_accepted`, `simulation_failed` or `price_unavailable`; `RelayUnavailableError`; a `TypeError` for a
 *   bad argument);
 * - the errors of `assertRelayEstimateMatches` (`RelayMismatchError`, `RelayRefusedError` `fee-not-accepted`).
 */
export async function estimateRelayFee(
  from: { address: Address } | Address,
  chainId: number,
  calls: readonly BatchCall[],
  feeToken: RelayFeeAsset,
  options: EstimateRelayFeeOptions = {}
): Promise<RelayCheckedEstimate> {
  const fetchEstimate = options.fetchEstimate ?? (request => fetchRelayEstimate(request, ...clientOptions(options)));
  const { chain, query, tokenValue, maxFeeMicroUsd } = await feeRequest(from, chainId, calls, feeToken, options);
  const estimate = await fetchEstimate(query);
  assertRelayEstimateMatches(estimate, chain, feeToken.address, tokenValue, maxFeeMicroUsd);
  return { ...estimate, tokenValue };
}

/**
 * The steps before a quote or an estimate: the relay entry of the chain, the request, and the wallet's own value of
 * the fee token. Throws `not_configured` and `fee-price-unavailable` as `quoteRelayFee` says.
 */
async function feeRequest(
  from: { address: Address } | Address,
  chainId: number,
  calls: readonly BatchCall[],
  feeToken: RelayFeeAsset,
  options: Pick<QuoteRelayFeeOptions, 'authorization' | 'nonceKey' | 'maxFeeMicroUsd' | 'priceMicroUsd' | 'chain'>
): Promise<{
  chain: RelayChainConfig;
  query: RelayQuoteQuery;
  tokenValue: RelayFeeTokenValue;
  maxFeeMicroUsd: bigint | undefined;
}> {
  const chain = options.chain ?? getRelayChain(chainId);
  if (chain === null) throw new RelayUnavailableError('not_configured', `relay: chain ${chainId} is not served`);
  const evmAddress = typeof from === 'string' ? from : from.address;
  const query: RelayQuoteQuery = { chainId, evmAddress, calls, feeToken: feeToken.address };
  if (options.authorization !== undefined) query.authorization = options.authorization;
  if (options.nonceKey !== undefined) query.nonceKey = options.nonceKey;
  const priceOf = options.priceMicroUsd ?? relayFeeTokenPriceMicroUsd;
  const priceMicroUsd = await priceOf(chainId, feeToken.address);
  if (priceMicroUsd === undefined) throw new RelayRefusedError('fee-price-unavailable');
  const maxFeeMicroUsd =
    options.maxFeeMicroUsd ?? (options.nonceKey === STANDARD_NONCE_KEY ? SHIELD_MAX_FEE_MICRO_USD : undefined);
  return { chain, query, tokenValue: { decimals: feeToken.decimals, priceMicroUsd }, maxFeeMicroUsd };
}

/** The reviewed fee of a checked quote: give it to `submit` as `options.fee`, or return it from a `feeFor`. */
export function relayQuoteFee(quote: RelayCheckedQuote): RelayReviewedFee {
  const { token, fee, tokenValue, gas, sequence, validUntil, l1Fee, signature } = quote;
  return {
    token,
    amount: fee,
    tokenValue,
    quote: { gas, sequence, validUntil, ...(l1Fee !== undefined && l1Fee > 0n ? { l1Fee } : {}), signature }
  };
}
