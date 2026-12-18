// The chain read of the dashboard overview: the funds of the relayer on one chain, in one JSON-RPC batch. The batch
// reads the native balance, the fees that the node suggests now, and for each fee token its balance and, on a cold
// read, its symbol and decimals. The symbol and the decimals of a token do not change, so the read keeps them in memory.
// `gasStatusOf` gives the relays left of a chain from the funds and the stats of its Sender.
import { decodeFunctionResult, encodeFunctionData, erc20Abi, hexToBigInt, isHex } from 'viem';

import { RpcUnavailableError, type FeeQuote, type RpcCall, type RpcOutcome } from '../chain';
import type { ChainConfig, Hex, PriceSymbol } from '../config';
import { MAX_TOKEN_DECIMALS } from '../fee';
import { isRecord } from '../http';
import type { SenderStats } from '../sender';
import {
  CRITICAL_RELAYS_LEFT,
  FALLBACK_RELAY_GAS,
  LOW_RELAYS_LEFT,
  type FundsLevel,
  type GasStatus,
  type RpcBatch
} from './contract';

/** The longest symbol that the overview shows. A longer answer shows the short form of the address. */
const MAX_SYMBOL_LENGTH = 32;
/** A symbol of printable characters only: no control character and no format character (bidi, zero width). */
const SYMBOL_TEXT = /^[^\p{Cc}\p{Cf}]+$/u;
const FEE_HISTORY: RpcCall = { method: 'eth_feeHistory', params: ['0x1', 'latest', []] };
const PRIORITY_FEE: RpcCall = { method: 'eth_maxPriorityFeePerGas', params: [] };

/** What the overview knows of a token without a read. */
export interface TokenFacts {
  /** Null until a read gave a symbol, or the short form of the address for a token that has no string symbol. */
  symbol: string | null;
  /** Null until a read gave the decimals. */
  decimals: number | null;
}

/** The token facts, keyed by `<chainId>:<token>`. */
export type TokenFactsCache = Map<string, TokenFacts>;

/** One fee token of the chain at the relayer. */
export interface TokenFunds {
  token: Hex;
  priceSymbol: PriceSymbol;
  symbol: string;
  decimals: number;
  balance: bigint;
}

export interface ChainFunds {
  /** Wei. */
  nativeBalance: bigint;
  /** The fee tokens in config order. A token whose decimals or balance did not read is not in the list. */
  tokens: TokenFunds[];
  /** Null when the node did not give the fees. */
  fees: FeeQuote | null;
}

/** The short form of an address, for a token that has no string symbol: `0xabcd…1234`. */
export function shortAddress(token: Hex): string {
  return `${token.slice(0, 6)}…${token.slice(-4)}`;
}

function unavailable(): RpcUnavailableError {
  return new RpcUnavailableError('The chain RPC does not answer.');
}

function erc20Call(token: Hex, data: Hex): RpcCall {
  return { method: 'eth_call', params: [{ to: token, data }, 'latest'] };
}

/**
 * True when a JSON-RPC error says that the call reverts, not that the node failed. It is the rule of chain.ts: a code
 * 3 (Geth, Besu), a code -32015 (Nethermind), or a message about a revert.
 */
function isRevert({ code, message }: { code: number; message: string }): boolean {
  switch (code) {
    case 3:
    case -32015:
      return true;
    default:
      return /revert|gas required exceeds/i.test(message);
  }
}

/**
 * The outcome of a token call. `value`: the call answered hex data. `token_fault`: the call reverts or answered data
 * that does not decode, which is a fault of the token contract and does not change on a new read. `rpc_fault`: the node
 * failed.
 */
type CallResult<T> = { kind: 'value'; value: T } | { kind: 'token_fault' } | { kind: 'rpc_fault' };

function callResultOf<T>(outcome: RpcOutcome | undefined, decode: (data: Hex) => T): CallResult<T> {
  if (outcome === undefined) return { kind: 'rpc_fault' };
  if ('error' in outcome) return isRevert(outcome.error) ? { kind: 'token_fault' } : { kind: 'rpc_fault' };
  if (!isHex(outcome.result)) return { kind: 'rpc_fault' };
  try {
    return { kind: 'value', value: decode(outcome.result) };
  } catch {
    return { kind: 'token_fault' };
  }
}

function decodeSymbol(data: Hex): string {
  const symbol = decodeFunctionResult({ abi: erc20Abi, functionName: 'symbol', data });
  if (symbol.length === 0 || symbol.length > MAX_SYMBOL_LENGTH || !SYMBOL_TEXT.test(symbol)) {
    throw new Error('The symbol is not a short printable text.');
  }
  return symbol;
}

function decodeDecimals(data: Hex): number {
  const decimals = decodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', data });
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > MAX_TOKEN_DECIMALS) {
    throw new Error('The decimals are out of range.');
  }
  return decimals;
}

function decodeBalance(data: Hex): bigint {
  return decodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', data });
}

/** A hex quantity. Any other outcome is an RPC failure. */
function quantityOf(outcome: RpcOutcome | undefined): bigint {
  if (outcome === undefined || !('result' in outcome) || !isHex(outcome.result)) throw unavailable();
  const { result } = outcome;
  try {
    return hexToBigInt(result);
  } catch {
    throw unavailable();
  }
}

/** The base fee of the next block: the last entry of `baseFeePerGas` in `eth_feeHistory`, as chain.ts reads it. */
function nextBaseFee(outcome: RpcOutcome | undefined): bigint {
  if (outcome === undefined || !('result' in outcome) || !isRecord(outcome.result)) throw unavailable();
  const fees = outcome.result.baseFeePerGas;
  if (!Array.isArray(fees)) throw unavailable();
  return quantityOf({ result: fees[fees.length - 1] });
}

/** The fees, or null when the node did not give them. The overview then has no cost estimate, but the chain stays. */
function feesOf(history: RpcOutcome | undefined, priority: RpcOutcome | undefined): FeeQuote | null {
  try {
    return { baseFee: nextBaseFee(history), priorityFee: quantityOf(priority) };
  } catch (error) {
    if (error instanceof RpcUnavailableError) return null;
    throw error;
  }
}

/** The batch slots of one token: the index of each call, or null when the cache already holds the value. */
interface TokenSlots {
  token: Hex;
  priceSymbol: PriceSymbol;
  key: string;
  balance: number;
  symbol: number | null;
  decimals: number | null;
}

const DECIMAL_INTEGER = /^(0|[1-9][0-9]*)$/;
const MAX_RELAYS_LEFT = BigInt(Number.MAX_SAFE_INTEGER);

/** The cost of one relay, in wei: the history's mean cost, else FALLBACK_RELAY_GAS at the expected gas price. */
function relayCostOf(stats: SenderStats, funds: ChainFunds): { wei: bigint; source: 'history' | 'estimate' } | null {
  const recent = stats.recentRelayCostWei;
  if (recent !== null) {
    if (!DECIMAL_INTEGER.test(recent)) throw new Error('The Sender gave a relay cost that is not a decimal integer.');
    return { wei: BigInt(recent), source: 'history' };
  }
  if (funds.fees === null) return null;
  // The expected price, not the `maxFeePerGas` ceiling: a relay pays the base fee plus the priority fee.
  return { wei: FALLBACK_RELAY_GAS * (funds.fees.baseFee + funds.fees.priorityFee), source: 'estimate' };
}

function levelOf(relaysLeft: number): FundsLevel {
  switch (true) {
    case relaysLeft < CRITICAL_RELAYS_LEFT:
      return 'critical';
    case relaysLeft < LOW_RELAYS_LEFT:
      return 'low';
    default:
      return 'ok';
  }
}

/** The level when no relay count is known: an empty balance cannot pay any relay. */
function balanceLevelOf(funds: ChainFunds): FundsLevel {
  return funds.nativeBalance === 0n ? 'critical' : 'ok';
}

/**
 * The gas status of a chain: how many relays the native balance can still pay, and its level. The overview of the
 * dashboard and the low-gas alerts (src/alerts/run.ts) both use this one computation.
 */
export function gasStatusOf(stats: SenderStats, funds: ChainFunds): GasStatus {
  const cost = relayCostOf(stats, funds);
  if (cost === null) return { level: balanceLevelOf(funds), relaysLeft: null, costPerRelayWei: null, costSource: null };
  const costPerRelayWei = cost.wei.toString();
  // A cost of 0 gives no relay count: the division has no result.
  if (cost.wei === 0n) {
    return { level: balanceLevelOf(funds), relaysLeft: null, costPerRelayWei, costSource: cost.source };
  }
  const quotient = funds.nativeBalance / cost.wei;
  const relaysLeft = Number(quotient > MAX_RELAYS_LEFT ? MAX_RELAYS_LEFT : quotient);
  return { level: levelOf(relaysLeft), relaysLeft, costPerRelayWei, costSource: cost.source };
}

/**
 * Read the funds of the relayer on the chain in one JSON-RPC batch. A failed batch or a native balance that does not
 * read throws RpcUnavailableError. A token fault never throws: a symbol that does not read shows the short form of the
 * address, and a token whose decimals or balance does not read is left out. A balance that the node failed to read
 * throws, so the overview never shows a balance that it did not read.
 */
export async function readChainFunds(
  rpc: RpcBatch,
  chain: ChainConfig,
  relayer: Hex,
  cache: TokenFactsCache
): Promise<ChainFunds> {
  const calls: RpcCall[] = [{ method: 'eth_getBalance', params: [relayer, 'latest'] }, FEE_HISTORY, PRIORITY_FEE];
  const slotOf = (call: RpcCall): number => calls.push(call) - 1;
  const balanceData = encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [relayer] });
  const symbolData = encodeFunctionData({ abi: erc20Abi, functionName: 'symbol' });
  const decimalsData = encodeFunctionData({ abi: erc20Abi, functionName: 'decimals' });
  const slots: TokenSlots[] = [...chain.feeTokens].map(([token, priceSymbol]) => {
    const key = `${chain.chainId}:${token}`;
    const known = cache.get(key) ?? { symbol: null, decimals: null };
    return {
      token,
      priceSymbol,
      key,
      balance: slotOf(erc20Call(token, balanceData)),
      symbol: known.symbol === null ? slotOf(erc20Call(token, symbolData)) : null,
      decimals: known.decimals === null ? slotOf(erc20Call(token, decimalsData)) : null
    };
  });

  const outcomes = await rpc(chain.chainId, calls);
  const nativeBalance = quantityOf(outcomes[0]);
  const fees = feesOf(outcomes[1], outcomes[2]);
  const tokens: TokenFunds[] = [];
  for (const slot of slots) {
    const funds = tokenFundsOf(slot, outcomes, cache);
    if (funds !== null) tokens.push(funds);
  }
  return { nativeBalance, tokens, fees };
}

/** The funds of one token from the batch, or null when the token is left out. Updates the cache. */
function tokenFundsOf(slot: TokenSlots, outcomes: RpcOutcome[], cache: TokenFactsCache): TokenFunds | null {
  const known: TokenFacts = cache.get(slot.key) ?? { symbol: null, decimals: null };
  const facts: TokenFacts = { ...known };

  if (slot.symbol !== null) {
    const symbol = callResultOf(outcomes[slot.symbol], decodeSymbol);
    switch (symbol.kind) {
      case 'value':
        facts.symbol = symbol.value;
        break;
      // A token that has no string symbol keeps the short form. A failed node is asked again on the next read.
      case 'token_fault':
        facts.symbol = shortAddress(slot.token);
        break;
      case 'rpc_fault':
        break;
    }
  }
  if (slot.decimals !== null) {
    const decimals = callResultOf(outcomes[slot.decimals], decodeDecimals);
    if (decimals.kind === 'value') facts.decimals = decimals.value;
  }
  cache.set(slot.key, facts);

  const balance = callResultOf(outcomes[slot.balance], decodeBalance);
  if (balance.kind === 'rpc_fault') throw unavailable();
  if (balance.kind === 'token_fault' || facts.decimals === null) return null;
  return {
    token: slot.token,
    priceSymbol: slot.priceSymbol,
    symbol: facts.symbol ?? shortAddress(slot.token),
    decimals: facts.decimals,
    balance: balance.value
  };
}
