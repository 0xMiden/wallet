// The simulated fee token balance of POST /v1/estimate. The estimate runs the batch as the relayer, and the batch moves
// the fee token. A relayer with less of the token than the batch moves makes the simulation revert. Thus the estimate
// puts a large balance of the ERC-20 fee token on the relayer with a `stateDiff` state override. The storage slot of
// the balance is not in the config: a probe finds it at run time, and the isolate keeps the result. A quote never
// uses this module: there the real balance of the deposit address must decide.
import {
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  isHex,
  keccak256,
  numberToHex
} from 'viem';

import type { RpcCall, RpcOutcome } from './chain';
import type { Hex } from './config';

/**
 * The base slots of the balance mapping that the probe tries, in this order. For each base slot, the balance of an
 * account is at `keccak256(abi.encode(account, base))`, the Solidity layout of a `mapping(address => uint256)`.
 * - 0 to 15: the declared position of the mapping in a plain or a proxy ERC-20. The fee tokens of `DEFAULT_FEE_TOKENS`
 *   use 0, 1, 2, 5 and 9 (Circle's USDC: 9; USDT: 2; PYUSD, PAXG and USDG: 1).
 * - The ERC-7201 namespace of the OpenZeppelin v5 upgradeable ERC20 (`openzeppelin.storage.ERC20`), whose first field
 *   is `_balances`. No default fee token uses it now.
 * Arc's USDC (`0x3600…0000`) has no balance slot: its `balanceOf` reads the native balance of the account. No
 * candidate matches, so its estimate gets no override. The relayer pays the gas in that same coin, so it holds some.
 */
export const BALANCE_SLOT_CANDIDATES: readonly bigint[] = [
  ...Array.from({ length: 16 }, (_unused, slot) => BigInt(slot)),
  0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n
];

/**
 * The balance that the estimate gives the relayer, and the value that the probe writes and expects back. It is 10^18:
 * - It is below 2^64: USDG keeps the balance in the low 64 bits of the word, and its `balanceOf` reads only those
 *   bits. A larger value never reads back, and the probe then finds no slot.
 * - It is far below 2^255: Circle's USDC keeps its blacklist flag in the top bit of the balance word.
 * - It is 10^12 whole tokens at 6 decimals and 1 whole token at 18 decimals. The estimate batches move tiny sample
 *   amounts, so it is more than enough.
 * One value for the probe and the estimate: the probe then proves that `balanceOf` returns this exact balance.
 */
export const SIMULATED_BALANCE = 10n ** 18n;

/** The time budget of the probe. The estimate batch keeps its own budget after it. */
export const BALANCE_PROBE_TIMEOUT_MS = 3_000;

/** The most entries of the slot cache. The fee tokens of the config are fewer; the bound is a guard. */
export const MAX_BALANCE_SLOT_ENTRIES = 64;

/** The balance slot of each `<chainId>:<token>`, or null when no candidate matched. */
export type BalanceSlots = Map<string, bigint | null>;

/** A `stateDiff` state override: storage slot to 32-byte value, for each contract. */
export type StorageOverride = Record<Hex, { stateDiff: Record<Hex, Hex> }>;

/** Send the calls as one JSON-RPC batch. It throws when the batch fails as a whole. */
export type BatchSender = (calls: RpcCall[]) => Promise<RpcOutcome[]>;

/** The result of one candidate in the probe. `unknown`: the node gave no answer that decides. */
type CandidateResult = 'match' | 'no_match' | 'unknown';

/** The default cache: shared by every request of the isolate. */
export const BALANCE_SLOTS: BalanceSlots = new Map();

const SIMULATED_WORD = numberToHex(SIMULATED_BALANCE, { size: 32 });

/** The storage key of the balance of `account` in a mapping at the base slot `slot`. */
export function balanceSlotKey(account: Hex, slot: bigint): Hex {
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [account, slot]));
}

/** The override that gives `account` the simulated balance of `token`, with the balance mapping at `slot`. */
export function balanceOverride(token: Hex, account: Hex, slot: bigint): StorageOverride {
  return { [token]: { stateDiff: { [balanceSlotKey(account, slot)]: SIMULATED_WORD } } };
}

/** `balanceOf(account)` on the token, with the simulated balance written at one candidate slot only. */
function probeCall(token: Hex, account: Hex, slot: bigint): RpcCall {
  return {
    method: 'eth_call',
    params: [
      { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [account] }) },
      'latest',
      balanceOverride(token, account, slot)
    ]
  };
}

/**
 * A hex answer decides: it matches when it decodes to the simulated balance. A JSON-RPC error or an answer that is not
 * hex does not decide, because a node limit can cause it as well as the token.
 */
function candidateResult(outcome: RpcOutcome | undefined): CandidateResult {
  if (outcome === undefined || !('result' in outcome) || !isHex(outcome.result)) return 'unknown';
  const data = outcome.result;
  try {
    const balance = decodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', data });
    return balance === SIMULATED_BALANCE ? 'match' : 'no_match';
  } catch {
    return 'no_match';
  }
}

/** Keep the result. When the cache is full, remove the oldest entry first. */
function remember(cache: BalanceSlots, key: string, slot: bigint | null): void {
  if (!cache.has(key) && cache.size >= MAX_BALANCE_SLOT_ENTRIES) {
    const [oldest] = cache.keys();
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, slot);
}

/**
 * Find the base slot of the balance mapping of an ERC-20 with one JSON-RPC batch: one `balanceOf(account)` per
 * candidate, each with the simulated balance written at that candidate only. Never write more than one candidate in
 * one call: other mappings are keyed by the address too (the blacklist of USDT), and a write there can make the token
 * revert. The first candidate that reads back the simulated balance is the slot.
 *
 * The cache keeps a found slot and also "no candidate matched" when each candidate gave a deciding answer. It keeps
 * nothing when the batch fails or a candidate gives no deciding answer, so the next estimate tries again. A failure
 * never throws: the estimate then runs with no override.
 */
export async function findBalanceSlot(
  send: BatchSender,
  chainId: number,
  token: Hex,
  account: Hex,
  cache: BalanceSlots
): Promise<bigint | null> {
  const key = `${chainId}:${token}`;
  const cached = cache.get(key);
  // A cached null is "no candidate matched": it also ends the search.
  if (cached !== undefined) return cached;
  let outcomes: RpcOutcome[];
  try {
    outcomes = await send(BALANCE_SLOT_CANDIDATES.map(slot => probeCall(token, account, slot)));
  } catch {
    // A fixed text only: the error of a failed request can hold the RPC URL.
    console.warn(`evm-relay: the fee token balance probe failed on chain ${chainId}.`);
    return null;
  }
  const results = BALANCE_SLOT_CANDIDATES.map((_slot, index) => candidateResult(outcomes[index]));
  const found = BALANCE_SLOT_CANDIDATES.find((_slot, index) => results[index] === 'match');
  if (found !== undefined) {
    remember(cache, key, found);
    return found;
  }
  if (results.includes('unknown')) {
    console.warn(`evm-relay: the fee token balance probe failed on chain ${chainId}.`);
    return null;
  }
  console.warn(
    `evm-relay: no balance slot of the fee token ${token} on chain ${chainId}; estimates use the real balance.`
  );
  remember(cache, key, null);
  return null;
}
