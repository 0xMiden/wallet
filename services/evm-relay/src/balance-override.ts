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

/** True when a JSON-RPC error indicates a deterministic execution revert rather than a node or rate-limit failure. */
export function isRpcRevertError({ code, message }: { code: number; message: string }): boolean {
  switch (code) {
    // 3: a revert with data (Geth, Besu). -32015: a VM execution error (Nethermind).
    case 3:
    case -32015:
      return true;
    default:
      return /revert|gas required exceeds/i.test(message);
  }
}

/** `balanceOf(account)` on the token, with the simulated balance written at one candidate slot only. */
function probeCall(token: Hex, account: Hex, slot: bigint, simulatedBalance = SIMULATED_BALANCE): RpcCall {
  const value = simulatedBalance === SIMULATED_BALANCE ? SIMULATED_WORD : numberToHex(simulatedBalance, { size: 32 });
  return {
    method: 'eth_call',
    params: [
      { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [account] }) },
      'latest',
      { [token]: { stateDiff: { [balanceSlotKey(account, slot)]: value } } }
    ]
  };
}

/**
 * A hex answer or deterministic EVM revert decides: a match reads `expectedBalance`. Other JSON-RPC errors (such
 * as rate limits) do not decide.
 */
function candidateResult(outcome: RpcOutcome | undefined, expectedBalance = SIMULATED_BALANCE): CandidateResult {
  if (outcome === undefined) return 'unknown';
  if ('error' in outcome) return isRpcRevertError(outcome.error) ? 'no_match' : 'unknown';
  if (!isHex(outcome.result)) return 'unknown';
  const data = outcome.result;
  try {
    const balance = decodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', data });
    return balance === expectedBalance ? 'match' : 'no_match';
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

const IN_FLIGHT_PROBES = new WeakMap<BalanceSlots, Map<string, Promise<bigint | null>>>();

function inFlightMapOf(cache: BalanceSlots): Map<string, Promise<bigint | null>> {
  let map = IN_FLIGHT_PROBES.get(cache);
  if (map === undefined) {
    map = new Map();
    IN_FLIGHT_PROBES.set(cache, map);
  }
  return map;
}

async function runProbeBatch(
  send: BatchSender,
  chainId: number,
  token: Hex,
  account: Hex,
  slots: readonly bigint[],
  simulatedBalance: bigint
): Promise<{ status: 'ok'; matches: bigint[]; hasUnknown: boolean } | { status: 'failed' }> {
  let outcomes: RpcOutcome[];
  try {
    outcomes = await send(slots.map(slot => probeCall(token, account, slot, simulatedBalance)));
  } catch {
    // A fixed text only: the error of a failed request can hold the RPC URL.
    console.warn(`evm-relay: the fee token balance probe failed for ${token} on chain ${chainId} (batch error).`);
    return { status: 'failed' };
  }
  const results = slots.map((_slot, index) => candidateResult(outcomes[index], simulatedBalance));
  return {
    status: 'ok',
    matches: slots.filter((_slot, index) => results[index] === 'match'),
    hasUnknown: results.includes('unknown')
  };
}

async function probeBalanceSlot(
  send: BatchSender,
  chainId: number,
  token: Hex,
  account: Hex,
  cache: BalanceSlots,
  key: string
): Promise<bigint | null> {
  const first = await runProbeBatch(send, chainId, token, account, BALANCE_SLOT_CANDIDATES, SIMULATED_BALANCE);
  if (first.status === 'failed') return null;

  let matches = first.matches;
  let hasUnknown = first.hasUnknown;
  if (matches.length > 1) {
    // Disambiguate when the relayer's un-overridden balance already equals `SIMULATED_BALANCE`.
    const second = await runProbeBatch(send, chainId, token, account, matches, SIMULATED_BALANCE + 1n);
    if (second.status === 'failed') return null;
    matches = second.matches;
    hasUnknown = second.hasUnknown;
  }

  if (matches.length === 1) {
    const slot = matches[0];
    if (slot !== undefined) {
      remember(cache, key, slot);
      return slot;
    }
  }
  if (hasUnknown) {
    console.warn(`evm-relay: the fee token balance probe failed for ${token} on chain ${chainId} (undecided result).`);
    return null;
  }
  console.warn(
    `evm-relay: no balance slot of the fee token ${token} on chain ${chainId}; estimates use the real balance.`
  );
  remember(cache, key, null);
  return null;
}

/**
 * Find the base slot of the balance mapping of an ERC-20 with one JSON-RPC batch: one `balanceOf(account)` per
 * candidate, each with the simulated balance written at that candidate only. Never write more than one candidate in
 * one call: other mappings are keyed by the address too (the blacklist of USDT), and a write there can make the token
 * revert. Requires a unique candidate match (re-probing ambiguous matches once with `SIMULATED_BALANCE + 1n`) and
 * coalesces concurrent cold probes per cache and token key.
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
  const inFlight = inFlightMapOf(cache);
  const existing = inFlight.get(key);
  if (existing !== undefined) return existing;
  const pending = probeBalanceSlot(send, chainId, token, account, cache, key).finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, pending);
  return pending;
}
