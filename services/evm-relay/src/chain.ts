// Read the chain RPC for the routes and the Sender, and send signed relay transactions. The account read sends at most
// two JSON-RPC batches; the relay read, the quote read, the receipt read and the fee read one batch each; the
// broadcast one call. An estimate (a quote read with `simulateAs`) in an ERC-20 sends one more batch, the balance slot
// probe, when the isolate has no result for the token yet. A quote read sends its batch one more time, without the gas
// simulations, when the node refuses the batch with them. It is not a general RPC proxy.
import {
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  hexToBigInt,
  isHex,
  keccak256,
  numberToHex,
  parseAbi,
  serializeTransaction
} from 'viem';

import {
  BALANCE_PROBE_TIMEOUT_MS,
  BALANCE_SLOTS,
  balanceOverride,
  findBalanceSlot,
  isRpcRevertError,
  type BalanceSlots,
  type StorageOverride
} from './balance-override';
import type { ChainConfig, Hex } from './config';
import { notConfigured } from './errors';
import { MAX_TOKEN_DECIMALS, NATIVE_DECIMALS } from './fee';
import { isRecord } from './http';
import { THE_COMPACT, recoveryEvidenceData, recoveryShown, type RecoveryCheck } from './recovery';
import { rpcUrlOf } from './secrets';
import { parseTraceSimulation, type SimulationResult } from './simulate-trace';
import { isSimulationUnsupported, simulatedGasOf, simulationCalls, type SimulatedGas } from './simulated-gas';
import type { Env } from './types';
import {
  CALIBUR_ABI,
  RELAY_NONCE_KEY,
  caliburDelegationCode,
  isCaliburDelegation,
  isNativeToken
} from '../../../src/lib/evm-relay/batch';

export type { SimulationResult } from './simulate-trace';

export const OP_STACK_GAS_PRICE_ORACLE: Hex = '0x420000000000000000000000000000000000000f';
export const OP_STACK_CHAIN_IDS: ReadonlySet<number> = new Set([10, 8453, 84532]);
export const OP_STACK_GAS_PRICE_ORACLE_ABI = parseAbi(['function getL1Fee(bytes data) view returns (uint256)']);

/** The time budget of one account read, for both batches together. */
export const RPC_TIMEOUT_MS = 8_000;
/** How long a verified Calibur implementation code stays in memory. */
export const IMPLEMENTATION_TTL_MS = 5 * 60_000;
/** The part of RPC_TIMEOUT_MS for a quote batch with gas simulations. The batch without them gets the other part. */
export const SIMULATION_TIMEOUT_MS = 3_000;
/** How long the quotes of a chain send no gas simulation, after its node refused the batch or does not know the method. */
export const SIMULATION_PAUSE_MS = 5 * 60_000;

export interface AccountState {
  /** True when the account code is the EIP-7702 delegation to the pinned Calibur. */
  delegated: boolean;
  /** The pending transaction count of the address. */
  authorizationNonce: number;
  /** The salt of the Calibur EIP-712 domain of the address. */
  salt: Hex;
  /** One balance per requested token, in request order. */
  balances: bigint[];
  /** `getSeq(RELAY_NONCE_KEY)` of the address. */
  sequence: bigint;
  /** The funds of the relayer, when the read names the relayer (`sponsor` mode). Else null. */
  relayer: RelayerFunds | null;
}

/** The native balance of the relayer, with the fees that the node suggests now. */
export interface RelayerFunds extends FeeQuote {
  balance: bigint;
}

/** An EIP-7702 authorization of the address, as the Sender signs it into a type 4 transaction. */
export interface RelayAuthorization {
  address: Hex;
  chainId: number;
  nonce: number;
  r: Hex;
  s: Hex;
  yParity: number;
}

/** The transaction that the relay route simulates: `execute` on the address, from the relayer. */
export interface RelayCall {
  evmAddress: Hex;
  relayer: Hex;
  /** The calldata of `execute`. */
  data: Hex;
  /** The simulation includes it when it is not null. */
  authorization: RelayAuthorization | null;
  /** Calibur nonce key used by the batch (defaults to `RELAY_NONCE_KEY`). */
  nonceKey?: bigint;
  /** A recovery batch with no fee: the same JSON-RPC batch also reads the lock (recovery.ts). */
  recovery?: RecoveryCheck;
}

/** The chain state that the relay route needs, read in one JSON-RPC batch. */
export interface RelayState {
  /** True when the account code is the EIP-7702 delegation to the pinned Calibur. */
  delegated: boolean;
  /** The pending transaction count of the address. */
  authorizationNonce: number;
  /** The pending transaction count of the relayer. */
  relayerNonce: number;
  relayerBalance: bigint;
  /** The base fee of the next block. */
  baseFee: bigint;
  priorityFee: bigint;
  /** The gas estimate of the call, or null when the call reverts. */
  gasEstimate: bigint | null;
  /** `getSeq(nonceKey)` of the address: the sequence that the next relay batch must use. */
  sequence: bigint;
  /** OP-Stack L1 data fee in wei on OP-Stack rollups. */
  l1Fee?: bigint;
  /** True when the chain shows the lock of `RelayCall.recovery`. Absent when the call has no `recovery`. */
  recoveryShown?: boolean;
}

/**
 * The simulations of a quote (quote-gas.ts): the unsigned batch as the address itself, and the calibration batch of
 * the Worker's own calibration account, which measures what the signed `execute` adds on this chain.
 */
export interface QuoteCall {
  evmAddress: Hex;
  relayer: Hex;
  /** The calldata of the self-call `execute(BatchedCall)`, with the fee call at its end. */
  data: Hex;
  /** Signed-path calldata for the L1 reads of OP-Stack and Arbitrum: they include the signed wrapper and signature. */
  l1FeeData?: Hex;
  /**
   * The account that runs the self-call of the batch. Absent: `evmAddress`. POST /v1/estimate sets the relayer, which
   * holds the native coin. For an ERC-20 fee token, that self-call also gets a simulated balance of the token
   * (balance-override.ts). The other reads of the batch (the code, the sequence) stay on `evmAddress`.
   */
  simulateAs?: Hex;
  feeToken: Hex;
  /** True or false when the request says; null or omitted: the chain decides (true when the address does not delegate). */
  authorization?: boolean | null;
  /** Calibur nonce key used by the batch (defaults to `RELAY_NONCE_KEY`). */
  nonceKey?: bigint;
  calibration: {
    address: Hex;
    /** `execute(BatchedCall)` of an empty batch, as the calibration account itself. */
    selfData: Hex;
    /** `execute(SignedBatchedCall, signature)` of an empty batch, signed by the calibration account. */
    signedData: Hex;
    /** The calibration account's authorization to the pinned Calibur, at nonce 0. */
    authorization: RelayAuthorization;
  };
}

/** The chain state that the quote route needs, read in one JSON-RPC batch. */
export interface QuoteState {
  /** True when the account code is the EIP-7702 delegation to the pinned Calibur. */
  delegated: boolean;
  baseFee: bigint;
  priorityFee: bigint;
  /** The gas estimate of the unsigned batch as the address itself (or as `simulateAs`), or null when it reverts. */
  batchEstimate: bigint | null;
  /** The Calibur sequence for the next relay batch. */
  sequence: bigint;
  /** The estimates of the calibration batch: as itself, signed, and signed with an authorization. */
  calibration: { self: bigint; signed: bigint; signedWithAuthorization: bigint };
  /** The gas that the batch uses (simulated-gas.ts). Null: the node gave no simulation, or the batch reverts in it. */
  simulated: SimulatedGas | null;
  /** The native balance of the relayer: the quote route refuses a batch that the relayer cannot pay the gas of. */
  relayerBalance: bigint;
  feeTokenDecimals: number;
  /** OP-Stack L1 data fee in wei on OP-Stack rollups. */
  l1Fee?: bigint;
}

export interface SimulateCall {
  evmAddress: Hex;
  data: Hex;
}

/** The fees of a transaction that the relayer signs now. */
export interface FeeQuote {
  /** The base fee of the next block. */
  baseFee: bigint;
  /** The tip, by the rule of the chain (`priorityFeeRuleOf`). */
  priorityFee: bigint;
}

/** The status of a mined transaction. */
export type ReceiptStatus = 'success' | 'reverted';

/**
 * The receipt of a mined transaction: its status and its cost to the sender. A cost field is null when the receipt
 * does not have the values that it needs or a value does not decode. The status does not depend on them.
 */
export interface MinedReceipt {
  status: ReceiptStatus;
  gasUsed: bigint | null;
  /** `gasUsed × effectiveGasPrice`, plus `l1Fee` when the receipt has one (OP Stack chains), in wei. */
  feeWei: bigint | null;
}

/** `nonce_used`: the node refuses the bytes because a mined transaction already holds their nonce. */
export type BroadcastOutcome = 'accepted' | 'nonce_used';

/**
 * The base fee multiple in `maxFeePerGas`. An Ethereum base fee rises at most 12.5 % per block, so it needs 12 full
 * blocks (144 seconds) to pass 4 times its value: longer than a quote is valid. The chain charges only the real base
 * fee, but the funds checks of the relayer use this maximum.
 */
export const MAX_FEE_BASE_MULTIPLE = 4n;

/** The `maxFeePerGas` of a relay transaction. */
export function maxFeeOf({ baseFee, priorityFee }: FeeQuote): bigint {
  return MAX_FEE_BASE_MULTIPLE * baseFee + priorityFee;
}

/** The limits of the priority fee on a chain, in wei. */
export interface PriorityFeeRule {
  floor: bigint;
  /** Not null: the tip comes from the rewards of the last blocks, up to this cap. Null: the node suggests the tip. */
  rewardCap: bigint | null;
}

const NO_FLOOR: PriorityFeeRule = { floor: 0n, rewardCap: null };

/**
 * The user pays the tip in the quoted fee, so each value is as small as the blocks of the chain accept (README, Gas
 * price). Ethereum does not use the suggestion of the node: it was 65 wei while full blocks took 0.1 gwei and more.
 * Unmapped chains, including Arbitrum, Robinhood, Arc, Optimism (10) and testnets (84532, 11155111), default to
 * `NO_FLOOR`.
 */
const PRIORITY_FEE_RULES: ReadonlyMap<number, PriorityFeeRule> = new Map([
  [1, { floor: 10_000_000n, rewardCap: 500_000_000n }],
  [137, { floor: 25_000_000_000n, rewardCap: null }],
  [8453, { floor: 1_000_000n, rewardCap: null }]
]);

export function priorityFeeRuleOf(chainId: number): PriorityFeeRule {
  return PRIORITY_FEE_RULES.get(chainId) ?? NO_FLOOR;
}

/** The chain access of the routes. The tests give a fake. */
export interface ChainReader {
  /**
   * Read the address and the balance of each token. The zero address is the native coin. With `relayer`, the same
   * batch also reads the funds of the relayer (`AccountState.relayer`).
   */
  readAccount(
    chain: ChainConfig,
    address: Hex,
    tokens: readonly Hex[],
    relayer?: Hex,
    nonceKey?: bigint
  ): Promise<AccountState>;
  readRelay(chain: ChainConfig, call: RelayCall): Promise<RelayState>;
  /** Read the quote state, including the decimals of its fee token. */
  readQuote(chain: ChainConfig, call: QuoteCall): Promise<QuoteState>;
  /** Simulate a batch via `debug_traceCall` (falling back to `eth_call` + `eth_estimateGas`). */
  simulateBatch?(chain: ChainConfig, call: SimulateCall): Promise<SimulationResult>;
}

/** The RPC failed, timed out or sent an answer that does not decode. */
export class RpcUnavailableError extends Error {}

/** The chain does not hold the pinned Calibur, or the signing domain is not the expected one. */
export class ChainIntegrityError extends Error {}

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface ReaderOptions {
  fetcher?: Fetcher;
  now?: () => number;
  /** The implementation code cache. The default is shared by every request of the isolate. */
  cache?: Map<string, CachedCode>;
  /**
   * The token decimals cache, keyed by `<chainId>:<token>`. A token's decimals do not change, so an entry does not
   * expire. The default is shared by every request of the isolate.
   */
  decimals?: Map<string, number>;
  /** The fee token balance slot cache of POST /v1/estimate. The default is shared by every request of the isolate. */
  balanceSlots?: BalanceSlots;
  /** The end of the simulation pause of each chain (ms). The default is shared by every request of the isolate. */
  simulationPauses?: Map<number, number>;
}

export interface CachedCode {
  code: Hex;
  expiresAt: number;
}

export interface RpcCall {
  method: string;
  params: unknown[];
}

/** The answer to one call of a batch: a result or a JSON-RPC error. */
export type RpcOutcome = { result: unknown } | { error: { code: number; message: string } };

const IMPLEMENTATION_CACHE = new Map<string, CachedCode>();
const DECIMALS_CACHE = new Map<string, number>();
const SIMULATION_PAUSES = new Map<number, number>();
export const defaultFetcher: Fetcher = (url, init) => fetch(url, init);
/** The base fees of the next block, plus the 10th percentile tip of the last 5 blocks on chains with a reward cap. */
export function feeHistoryCall(chainId: number): RpcCall {
  return priorityFeeRuleOf(chainId).rewardCap !== null
    ? { method: 'eth_feeHistory', params: ['0x5', 'latest', [10]] }
    : { method: 'eth_feeHistory', params: ['0x1', 'latest', []] };
}
export const PRIORITY_FEE: RpcCall = { method: 'eth_maxPriorityFeePerGas', params: [] };

function unavailable(): RpcUnavailableError {
  return new RpcUnavailableError('The chain RPC does not answer.');
}

function outcomeOf(item: Record<string, unknown>): RpcOutcome {
  if (Object.hasOwn(item, 'result')) return { result: item.result };
  const { error } = item;
  if (!isRecord(error) || typeof error.code !== 'number') throw unavailable();
  return { error: { code: error.code, message: typeof error.message === 'string' ? error.message : '' } };
}

/** Send the calls as one JSON-RPC batch. Return the outcome of each call, in call order. */
async function sendBatch(fetcher: Fetcher, url: string, calls: RpcCall[], signal: AbortSignal): Promise<RpcOutcome[]> {
  let payload: unknown;
  try {
    const response = await fetcher(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(calls.map((call, id) => ({ jsonrpc: '2.0', id, ...call }))),
      signal
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new RpcUnavailableError(`RPC HTTP ${response.status}`);
    }
    payload = await response.json();
  } catch (error) {
    if (error instanceof RpcUnavailableError) throw error;
    // A fetch error can include the private RPC URL. Keep only its type.
    const errorName = error instanceof TypeError ? 'TypeError' : error instanceof DOMException ? error.name : 'Error';
    throw new RpcUnavailableError(signal.aborted ? 'RPC request timed out' : `RPC request failed (${errorName})`);
  }
  if (!Array.isArray(payload)) throw new RpcUnavailableError('RPC response is not a batch');
  const outcomes = new Map<number, RpcOutcome>();
  for (const item of payload) {
    if (!isRecord(item) || typeof item.id !== 'number') throw new RpcUnavailableError('RPC response has no numeric id');
    outcomes.set(item.id, outcomeOf(item));
  }
  return calls.map((_call, id) => {
    const outcome = outcomes.get(id);
    if (outcome === undefined) throw new RpcUnavailableError(`RPC response is missing batch result ${id}`);
    return outcome;
  });
}

/** The hex result of an outcome. An error or another value is an RPC failure. */
function hexOf(outcome: RpcOutcome | undefined): Hex {
  if (outcome === undefined || !('result' in outcome) || !isHex(outcome.result)) throw unavailable();
  return outcome.result;
}

/** Send the calls as one JSON-RPC batch. Return one hex result per call, in call order. */
async function rpcBatch(fetcher: Fetcher, url: string, calls: RpcCall[], signal: AbortSignal): Promise<Hex[]> {
  return (await sendBatch(fetcher, url, calls, signal)).map(hexOf);
}

/** Run a decode. A result that does not decode is an RPC failure. */
function decoded<T>(decode: () => T): T {
  try {
    return decode();
  } catch {
    throw unavailable();
  }
}

function resultAt(results: Hex[], index: number): Hex {
  const result = results[index];
  if (result === undefined) throw unavailable();
  return result;
}

const getCode = (address: Hex): RpcCall => ({ method: 'eth_getCode', params: [address, 'latest'] });

function ethCall(to: Hex, data: Hex, override: Record<string, unknown> | null): RpcCall {
  const params: RpcCall['params'] = [{ to, data }, 'latest'];
  if (override !== null) params.push(override);
  return { method: 'eth_call', params };
}

/** `getSeq(nonceKey)` on the address, with the state override when it is not null. */
function getSeqCall(
  address: Hex,
  override: Record<string, unknown> | null,
  nonceKey: bigint = RELAY_NONCE_KEY
): RpcCall {
  return ethCall(address, encodeFunctionData({ abi: CALIBUR_ABI, functionName: 'getSeq', args: [nonceKey] }), override);
}

function opStackL1FeeCall(
  chainId: number,
  to: Hex,
  data: Hex,
  authorizationList?: readonly RelayAuthorization[]
): RpcCall | null {
  if (!OP_STACK_CHAIN_IDS.has(chainId)) return null;
  const base = {
    chainId,
    to,
    data,
    value: 0n,
    nonce: 0,
    gas: 0n,
    maxFeePerGas: 0n,
    maxPriorityFeePerGas: 0n
  };
  const unsignedTx =
    authorizationList !== undefined
      ? serializeTransaction({ ...base, type: 'eip7702', authorizationList })
      : serializeTransaction({ ...base, type: 'eip1559' });
  return ethCall(
    OP_STACK_GAS_PRICE_ORACLE,
    encodeFunctionData({ abi: OP_STACK_GAS_PRICE_ORACLE_ABI, functionName: 'getL1Fee', args: [unsignedTx] }),
    null
  );
}

function decodeL1Fee(result: Hex): bigint {
  return decoded(() =>
    decodeFunctionResult({ abi: OP_STACK_GAS_PRICE_ORACLE_ABI, functionName: 'getL1Fee', data: result })
  );
}

function decodeSequence(result: Hex): bigint {
  return decoded(() => decodeFunctionResult({ abi: CALIBUR_ABI, functionName: 'getSeq', data: result }));
}

function balanceCall(token: Hex, address: Hex): RpcCall {
  if (isNativeToken(token)) return { method: 'eth_getBalance', params: [address, 'latest'] };
  return ethCall(token, encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [address] }), null);
}

function decodeBalance(token: Hex, result: Hex): bigint {
  if (isNativeToken(token)) return decoded(() => hexToBigInt(result));
  return decoded(() => decodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', data: result }));
}

/** The `decimals()` call of an ERC-20. */
function decimalsCall(token: Hex): RpcCall {
  return ethCall(token, encodeFunctionData({ abi: erc20Abi, functionName: 'decimals' }), null);
}

/**
 * A revert of `decimals()`, or a hex answer that does not decode or exceeds MAX_TOKEN_DECIMALS, is a token config
 * error. Any other RPC error, or a result that is not hex, is unavailable.
 */
function decodeDecimals(outcome: RpcOutcome | undefined): number {
  if (outcome === undefined) throw unavailable();
  if ('error' in outcome) {
    if (isRevert(outcome.error)) throw new ChainIntegrityError('A fee token does not answer decimals().');
    throw unavailable();
  }
  const data = hexOf(outcome);
  let decimals: number;
  try {
    decimals = decodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', data });
  } catch {
    throw new ChainIntegrityError('A fee token does not answer decimals().');
  }
  if (decimals > MAX_TOKEN_DECIMALS) throw new ChainIntegrityError('A fee token has too many decimals.');
  return decimals;
}

/**
 * True when The Compact shows the lock of the recovery. An empty result or a revert is an answer of the chain: The
 * Compact is not there, or it has no such lock. Any other RPC error is unavailable.
 */
function decodeRecovery(check: RecoveryCheck, outcome: RpcOutcome | undefined): boolean {
  if (outcome !== undefined && 'error' in outcome && isRevert(outcome.error)) return false;
  const result = hexOf(outcome);
  return decoded(() => recoveryShown(check, result));
}

function decodeNonce(result: Hex): number {
  const nonce = decoded(() => hexToBigInt(result));
  if (nonce > BigInt(Number.MAX_SAFE_INTEGER)) throw unavailable();
  return Number(nonce);
}

/** Return the code when its keccak256 is the pinned runtime hash. */
function verifiedImplementation(code: Hex, chain: ChainConfig): Hex {
  if (keccak256(code) !== chain.calibur.runtimeHash) {
    throw new ChainIntegrityError('The Calibur runtime hash does not match the pin.');
  }
  return code;
}

/** Check the EIP-712 domain of the address and return its salt. */
function verifiedSalt(result: Hex, chain: ChainConfig, address: Hex): Hex {
  const [, name, version, chainId, verifyingContract, salt] = decoded(() =>
    decodeFunctionResult({ abi: CALIBUR_ABI, functionName: 'eip712Domain', data: result })
  );
  const pin = chain.calibur;
  // The last 20 bytes of the salt are the Calibur implementation address.
  const valid =
    name === pin.domainName &&
    version === pin.domainVersion &&
    chainId === BigInt(chain.chainId) &&
    verifyingContract.toLowerCase() === address &&
    salt.slice(-40).toLowerCase() === pin.address.slice(2);
  if (!valid) throw new ChainIntegrityError('The Calibur signing domain is not the expected domain.');
  return `0x${salt.slice(2).toLowerCase()}`;
}

/** The reader over the JSON-RPC URL of each chain. */
export function createRpcReader(env: Env, options: ReaderOptions = {}): ChainReader {
  const fetcher: Fetcher = options.fetcher ?? defaultFetcher;
  const now = options.now ?? Date.now;
  const cache = options.cache ?? IMPLEMENTATION_CACHE;
  const decimalsCache = options.decimals ?? DECIMALS_CACHE;
  const balanceSlots = options.balanceSlots ?? BALANCE_SLOTS;
  const simulationPauses = options.simulationPauses ?? SIMULATION_PAUSES;

  /**
   * The decimals of the token when they are known without a read: 18 for the native coin, or the cached value. Null
   * when the read batch must ask the token.
   */
  function knownDecimals(chain: ChainConfig, token: Hex): number | null {
    if (isNativeToken(token)) return NATIVE_DECIMALS;
    return decimalsCache.get(`${chain.chainId}:${token}`) ?? null;
  }

  /** The decimals from the known value, else from the batch outcome, which is then cached. */
  function decimalsFrom(chain: ChainConfig, token: Hex, known: number | null, outcome: RpcOutcome | undefined) {
    if (known !== null) return known;
    const decimals = decodeDecimals(outcome);
    decimalsCache.set(`${chain.chainId}:${token}`, decimals);
    return decimals;
  }

  async function readAccount(
    chain: ChainConfig,
    address: Hex,
    tokens: readonly Hex[],
    relayer?: Hex,
    nonceKey?: bigint
  ): Promise<AccountState> {
    const url = rpcUrlOf(env, chain.chainId);
    if (url === null) throw notConfigured();
    const signal = AbortSignal.timeout(RPC_TIMEOUT_MS);
    const pin = chain.calibur;
    const cacheKey = `${chain.chainId}:${pin.address}:${pin.runtimeHash}`;
    const cached = cache.get(cacheKey);
    const known = cached !== undefined && cached.expiresAt > now() ? cached.code : null;

    // Batch 1: the account code, the nonce, the balances and, when the cache has none, the Calibur code. With a
    // relayer, the batch ends with its native balance and the fees of the node.
    const codeCalls = known === null ? [getCode(pin.address)] : [];
    const fundsCalls: RpcCall[] =
      relayer === undefined
        ? []
        : [{ method: 'eth_getBalance', params: [relayer, 'latest'] }, feeHistoryCall(chain.chainId), PRIORITY_FEE];
    const first = await sendBatch(
      fetcher,
      url,
      [
        getCode(address),
        { method: 'eth_getTransactionCount', params: [address, 'pending'] },
        ...tokens.map(token => balanceCall(token, address)),
        ...codeCalls,
        ...fundsCalls
      ],
      signal
    );
    let implementation = known;
    if (implementation === null) {
      implementation = verifiedImplementation(hexOf(first[2 + tokens.length]), chain);
      cache.set(cacheKey, { code: implementation, expiresAt: now() + IMPLEMENTATION_TTL_MS });
    }
    const delegated = isCaliburDelegation(hexOf(first[0]), pin);
    const fundsAt = 2 + tokens.length + codeCalls.length;
    const funds: RelayerFunds | null =
      relayer === undefined
        ? null
        : {
            balance: decoded(() => hexToBigInt(hexOf(first[fundsAt]))),
            baseFee: nextBaseFee(first[fundsAt + 1]),
            priorityFee: priorityFeeOf(chain.chainId, first[fundsAt + 1], first[fundsAt + 2])
          };

    // Batch 2: the sequence and the domain. Storage of an earlier delegation stays on the address, so an address
    // that does not delegate now reads them with the Calibur code put on it by a state override.
    const override = delegated ? null : { [address]: { code: implementation } };
    const second = await rpcBatch(
      fetcher,
      url,
      [
        getSeqCall(address, override, nonceKey),
        ethCall(address, encodeFunctionData({ abi: CALIBUR_ABI, functionName: 'eip712Domain' }), override)
      ],
      signal
    );
    return {
      delegated,
      authorizationNonce: decodeNonce(hexOf(first[1])),
      salt: verifiedSalt(resultAt(second, 1), chain, address),
      balances: tokens.map((token, index) => decodeBalance(token, hexOf(first[2 + index]))),
      sequence: decodeSequence(resultAt(second, 0)),
      relayer: funds
    };
  }

  async function readRelay(chain: ChainConfig, call: RelayCall): Promise<RelayState> {
    const url = rpcUrlOf(env, chain.chainId);
    if (url === null) throw notConfigured();
    const { evmAddress, relayer, recovery } = call;
    // One batch. The estimate includes the authorization when the request has one: a plain call on an address that
    // does not delegate executes nothing and succeeds, so only a simulation with the authorization checks the batch.
    // `getSeq` sends a state override that puts the EIP-7702 delegation to the pinned Calibur on the address. The
    // storage of an earlier delegation stays, so an address that does not delegate now still gives its stored
    // sequence. For an address that delegates to the pinned Calibur, the override is its own code and changes nothing.
    // The read cannot use the verified Calibur code of the account read, because that code is not in memory in every
    // isolate, and the read has no second request to fetch it.
    const delegation = { [evmAddress]: { code: caliburDelegationCode(chain.calibur) } };
    const l1FeeCall = opStackL1FeeCall(
      chain.chainId,
      evmAddress,
      call.data,
      call.authorization !== null ? [call.authorization] : undefined
    );
    const outcomes = await sendBatch(
      fetcher,
      url,
      [
        getCode(evmAddress),
        { method: 'eth_getTransactionCount', params: [evmAddress, 'pending'] },
        { method: 'eth_getTransactionCount', params: [relayer, 'pending'] },
        { method: 'eth_getBalance', params: [relayer, 'latest'] },
        feeHistoryCall(chain.chainId),
        PRIORITY_FEE,
        { method: 'eth_estimateGas', params: [estimateOf(call)] },
        getSeqCall(evmAddress, delegation, call.nonceKey),
        ...(l1FeeCall === null ? [] : [l1FeeCall]),
        ...(recovery === undefined ? [] : [ethCall(THE_COMPACT, recoveryEvidenceData(recovery, evmAddress), null)])
      ],
      AbortSignal.timeout(RPC_TIMEOUT_MS)
    );
    const state: RelayState = {
      delegated: isCaliburDelegation(hexOf(outcomes[0]), chain.calibur),
      authorizationNonce: decodeNonce(hexOf(outcomes[1])),
      relayerNonce: decodeNonce(hexOf(outcomes[2])),
      relayerBalance: decoded(() => hexToBigInt(hexOf(outcomes[3]))),
      baseFee: nextBaseFee(outcomes[4]),
      priorityFee: priorityFeeOf(chain.chainId, outcomes[4], outcomes[5]),
      gasEstimate: gasEstimateOf(outcomes[6]),
      sequence: decodeSequence(hexOf(outcomes[7]))
    };
    if (l1FeeCall !== null) {
      state.l1Fee = decodeL1Fee(hexOf(outcomes[8]));
    }
    if (recovery !== undefined) {
      // The lock read is the last call of the batch, after the L1 fee read of an OP-Stack chain.
      state.recoveryShown = decodeRecovery(recovery, outcomes[l1FeeCall === null ? 8 : 9]);
    }
    return state;
  }

  /**
   * The override that gives `simulateAs` the simulated balance of the ERC-20 fee token. Empty for a quote (no
   * `simulateAs`), for the native coin, and when the probe finds no balance slot or fails.
   */
  async function simulatedFeeBalance(chain: ChainConfig, call: QuoteCall, url: string): Promise<StorageOverride> {
    const { simulateAs, feeToken } = call;
    if (simulateAs === undefined || isNativeToken(feeToken)) return {};
    const send = (calls: RpcCall[]) => sendBatch(fetcher, url, calls, AbortSignal.timeout(BALANCE_PROBE_TIMEOUT_MS));
    const slot = await findBalanceSlot(send, chain.chainId, feeToken, simulateAs, balanceSlots);
    return slot === null ? {} : balanceOverride(feeToken, simulateAs, slot);
  }

  /** Send no gas simulation to the chain for SIMULATION_PAUSE_MS, and write one line for the operator. */
  function pauseSimulations(chainId: number, reason: string): void {
    simulationPauses.set(chainId, now() + SIMULATION_PAUSE_MS);
    console.warn(`evm-relay: no gas simulation on chain ${chainId} (${reason}): the fees use the gas estimate.`);
  }

  /** Ignore errors on unused fallback `eth_maxPriorityFeePerGas` (index 2) when reward history already supplied tips. */
  function hasQuoteNodeError(chainId: number, answers: RpcOutcome[]): boolean {
    const hasHistoryTip = priorityFeeRuleOf(chainId).rewardCap !== null && recentTip(answers[1]) !== null;
    return answers.some((outcome, index) => isNodeError(outcome) && !(hasHistoryTip && index === 2));
  }

  /**
   * Send the reads of a quote with its gas simulations at the end of the same JSON-RPC batch. A node can refuse or
   * delay the whole batch because of the simulations, or answer each read with an error (a limit on the batch). The
   * reads then go one more time without them, in the time that is left, and the chain gets a pause: the next quotes do
   * not wait. `simulations` is empty when the node gave none.
   */
  async function sendQuoteBatch(chainId: number, url: string, reads: RpcCall[], simulations: RpcCall[]) {
    if ((simulationPauses.get(chainId) ?? 0) > now()) {
      const signal = AbortSignal.timeout(RPC_TIMEOUT_MS);
      return { reads: await sendBatch(fetcher, url, reads, signal), simulations: [] };
    }
    try {
      const signal = AbortSignal.timeout(SIMULATION_TIMEOUT_MS);
      const outcomes = await sendBatch(fetcher, url, [...reads, ...simulations], signal);
      const answers = outcomes.slice(0, reads.length);
      if (hasQuoteNodeError(chainId, answers)) throw unavailable();
      if (isSimulationUnsupported(outcomes[reads.length])) pauseSimulations(chainId, 'method not supported');
      return { reads: answers, simulations: outcomes.slice(reads.length) };
    } catch (error) {
      if (!(error instanceof RpcUnavailableError)) throw error;
      const signal = AbortSignal.timeout(RPC_TIMEOUT_MS - SIMULATION_TIMEOUT_MS);
      const answers = await sendBatch(fetcher, url, reads, signal);
      // When the reads fail again, the simulations are not the cause.
      if (!hasQuoteNodeError(chainId, answers)) pauseSimulations(chainId, 'batch refused');
      return { reads: answers, simulations: [] };
    }
  }

  async function readQuote(chain: ChainConfig, call: QuoteCall): Promise<QuoteState> {
    const url = rpcUrlOf(env, chain.chainId);
    if (url === null) throw notConfigured();
    const { evmAddress, relayer, calibration } = call;
    const batchAccount = call.simulateAs ?? evmAddress;
    const delegationCode = caliburDelegationCode(chain.calibur);
    const known = knownDecimals(chain, call.feeToken);
    const feeBalance = await simulatedFeeBalance(chain, call, url);
    const l1Data = call.l1FeeData ?? call.data;
    const noAuthL1Call = call.authorization !== true ? opStackL1FeeCall(chain.chainId, evmAddress, l1Data) : null;
    const withAuthL1Call =
      call.authorization !== false
        ? opStackL1FeeCall(chain.chainId, evmAddress, l1Data, [calibration.authorization])
        : null;
    const l1FeeCalls = [
      ...(noAuthL1Call === null ? [] : [noAuthL1Call]),
      ...(withAuthL1Call === null ? [] : [withAuthL1Call])
    ];
    // One batch. Each simulation puts the EIP-7702 delegation to the pinned Calibur on its account with a state
    // override, as the getSeq read of readRelay does: for an address that delegates already, it changes nothing. The
    // signed calibration batch with an authorization has no override: its authorization puts the delegation there, as
    // the real transaction of an address that does not delegate yet does. Only the batch self-call runs as
    // `batchAccount`; the code read and the sequence read are always of `evmAddress`. For an estimate, the batch
    // self-call also has the simulated fee token balance (`feeBalance`): one more entry of the same state override.
    const authorized = estimateOf({
      evmAddress: calibration.address,
      relayer,
      data: calibration.signedData,
      authorization: calibration.authorization
    });
    const { reads: outcomes, simulations } = await sendQuoteBatch(
      chain.chainId,
      url,
      [
        getCode(evmAddress),
        feeHistoryCall(chain.chainId),
        PRIORITY_FEE,
        selfEstimate(batchAccount, call.data, delegationCode, feeBalance),
        selfEstimate(calibration.address, calibration.selfData, delegationCode),
        {
          method: 'eth_estimateGas',
          params: [
            { from: relayer, to: calibration.address, data: calibration.signedData, value: '0x0' },
            'latest',
            { [calibration.address]: { code: delegationCode } }
          ]
        },
        { method: 'eth_estimateGas', params: [authorized] },
        getSeqCall(evmAddress, { [evmAddress]: { code: delegationCode } }, call.nonceKey),
        { method: 'eth_getBalance', params: [relayer, 'latest'] },
        ...(known === null ? [decimalsCall(call.feeToken)] : []),
        ...l1FeeCalls
      ],
      simulationCalls({ chain, call, storage: feeBalance, authorized })
    );
    const field = <T>(index: number, name: string, decode: (outcome: RpcOutcome | undefined) => T): T =>
      quoteField(outcomes, index, name, decode);
    const l1Index = 9 + (known === null ? 1 : 0);
    const delegated = field(0, 'eth_getCode', outcome => isCaliburDelegation(hexOf(outcome), chain.calibur));
    const sequence = field(7, 'getSeq', outcome => decodeSequence(hexOf(outcome)));
    const authorization = call.authorization ?? !delegated;
    const state: QuoteState = {
      delegated,
      baseFee: field(1, 'eth_feeHistory', nextBaseFee),
      priorityFee: field(2, 'eth_maxPriorityFeePerGas', outcome => priorityFeeOf(chain.chainId, outcomes[1], outcome)),
      batchEstimate: field(3, 'batch estimate', gasEstimateOf),
      calibration: {
        self: field(4, 'calibration self estimate', calibrationEstimateOf),
        signed: field(5, 'calibration signed estimate', calibrationEstimateOf),
        signedWithAuthorization: field(6, 'calibration estimate with authorization', calibrationEstimateOf)
      },
      simulated: simulatedGasOf(chain.chainId, simulations, { authorization, sequence }),
      sequence,
      relayerBalance: field(8, 'relayer balance', outcome => decoded(() => hexToBigInt(hexOf(outcome)))),
      feeTokenDecimals: field(9, 'decimals', outcome => decimalsFrom(chain, call.feeToken, known, outcome))
    };
    if (noAuthL1Call !== null && withAuthL1Call !== null) {
      const noAuthL1Fee = field(l1Index, 'l1 fee', outcome => decodeL1Fee(hexOf(outcome)));
      const withAuthL1Fee = field(l1Index + 1, 'l1 fee (authorization)', outcome => decodeL1Fee(hexOf(outcome)));
      state.l1Fee = state.delegated ? noAuthL1Fee : withAuthL1Fee;
    } else if (noAuthL1Call !== null || withAuthL1Call !== null) {
      state.l1Fee = field(l1Index, 'l1 fee', outcome => decodeL1Fee(hexOf(outcome)));
    }
    return state;
  }

  async function simulateBatchFallback(
    url: string,
    tx: Record<string, unknown>,
    override: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<SimulationResult> {
    const outcomes = await sendBatch(
      fetcher,
      url,
      [
        { method: 'eth_call', params: [tx, 'latest', override] },
        { method: 'eth_estimateGas', params: [tx, 'latest', override] }
      ],
      signal
    );
    const callOutcome = outcomes[0];
    if (callOutcome === undefined) throw unavailable();
    if ('error' in callOutcome) {
      if (isRevert(callOutcome.error)) {
        return {
          ok: false,
          gasEstimate: null,
          limitedSimulation: true,
          assetChanges: [],
          approvalChanges: [],
          revertReason: callOutcome.error.message || 'execution reverted'
        };
      }
      throw unavailable();
    }
    const gasEstimate = gasEstimateOf(outcomes[1]);
    if (gasEstimate === null) {
      return {
        ok: false,
        gasEstimate: null,
        limitedSimulation: true,
        assetChanges: [],
        approvalChanges: [],
        revertReason: 'execution reverted'
      };
    }
    return {
      ok: true,
      gasEstimate,
      limitedSimulation: true,
      assetChanges: [],
      approvalChanges: []
    };
  }

  async function simulateBatch(chain: ChainConfig, call: SimulateCall): Promise<SimulationResult> {
    const url = rpcUrlOf(env, chain.chainId);
    if (url === null) throw notConfigured();
    const signal = AbortSignal.timeout(RPC_TIMEOUT_MS);
    const override = { [call.evmAddress]: { code: caliburDelegationCode(chain.calibur) } };
    const tx = { from: call.evmAddress, to: call.evmAddress, data: call.data, value: '0x0' };
    try {
      const [outcome] = await sendBatch(
        fetcher,
        url,
        [
          {
            method: 'debug_traceCall',
            params: [tx, 'latest', { tracer: 'callTracer', tracerConfig: { withLog: true }, stateOverrides: override }]
          }
        ],
        signal
      );
      if (outcome === undefined) throw unavailable();
      if ('result' in outcome) {
        const parsed = parseTraceSimulation(call.evmAddress, outcome.result);
        if (parsed === null) throw unavailable();
        return parsed;
      }
      if (isRevert(outcome.error)) {
        return {
          ok: false,
          gasEstimate: null,
          limitedSimulation: false,
          assetChanges: [],
          approvalChanges: [],
          revertReason: outcome.error.message || 'execution reverted'
        };
      }
      if (isUnsupportedTraceError(outcome.error)) {
        return simulateBatchFallback(url, tx, override, signal);
      }
      throw unavailable();
    } catch (error) {
      if (error instanceof RpcUnavailableError && /RPC HTTP (400|405|501)/.test(error.message)) {
        return simulateBatchFallback(url, tx, override, signal);
      }
      throw error;
    }
  }

  return { readAccount, readRelay, readQuote, simulateBatch };
}

/**
 * Decode one outcome of the quote batch. An RpcUnavailableError names the batch index and the call that failed, and
 * the JSON-RPC error code when the node answered one. It never holds the node's error message or the RPC URL.
 */
function quoteField<T>(
  outcomes: RpcOutcome[],
  index: number,
  name: string,
  decode: (outcome: RpcOutcome | undefined) => T
): T {
  const outcome = outcomes[index];
  try {
    return decode(outcome);
  } catch (error) {
    if (!(error instanceof RpcUnavailableError)) throw error;
    const cause = outcome !== undefined && 'error' in outcome ? `RPC error ${outcome.error.code}` : 'invalid result';
    throw new RpcUnavailableError(`quote batch result ${index} (${name}): ${cause}`);
  }
}

/**
 * `eth_estimateGas` of `execute(BatchedCall)` from the account to itself, with the delegation put on the account. The
 * entries of `storage` (other contracts) go into the same state override.
 */
function selfEstimate(account: Hex, data: Hex, delegationCode: Hex, storage: StorageOverride = {}): RpcCall {
  return {
    method: 'eth_estimateGas',
    params: [
      { from: account, to: account, data, value: '0x0' },
      'latest',
      { ...storage, [account]: { code: delegationCode } }
    ]
  };
}

/**
 * The estimate of a calibration batch. That batch is the Worker's own and must not revert: a revert means that the
 * chain does not run the pinned Calibur as expected, which is ChainIntegrityError, not a failure of the caller's batch.
 */
function calibrationEstimateOf(outcome: RpcOutcome | undefined): bigint {
  const estimate = gasEstimateOf(outcome);
  if (estimate === null) throw new ChainIntegrityError('The quote calibration batch fails in simulation.');
  return estimate;
}

/** Format an EIP-7702 authorization for JSON-RPC `authorizationList` with signature values as hex quantities. */
export function authorizationRpcOf({
  address,
  chainId,
  nonce,
  r,
  s,
  yParity
}: {
  address: Hex;
  chainId: number;
  nonce: number;
  r: Hex;
  s: Hex;
  yParity?: number | undefined;
}): Record<string, Hex> {
  if (yParity === undefined) throw new Error('The authorization has no yParity.');
  // The RPC reads the signature values as quantities. Remove leading zeros.
  return {
    address,
    chainId: numberToHex(chainId),
    nonce: numberToHex(nonce),
    r: numberToHex(hexToBigInt(r)),
    s: numberToHex(hexToBigInt(s)),
    yParity: numberToHex(yParity)
  };
}

/** The `eth_estimateGas` transaction of a relay call. */
function estimateOf({ evmAddress, relayer, data, authorization }: RelayCall): Record<string, unknown> {
  const transaction: Record<string, unknown> = { from: relayer, to: evmAddress, data, value: '0x0' };
  if (authorization !== null) {
    transaction.authorizationList = [authorizationRpcOf(authorization)];
  }
  return transaction;
}

/** The base fee of the next block: the last entry of `baseFeePerGas` in `eth_feeHistory`. */
function nextBaseFee(outcome: RpcOutcome | undefined): bigint {
  if (outcome === undefined || !('result' in outcome) || !isRecord(outcome.result)) throw unavailable();
  const fees = outcome.result.baseFeePerGas;
  if (!Array.isArray(fees)) throw unavailable();
  const next: unknown = fees[fees.length - 1];
  if (!isHex(next)) throw unavailable();
  return decoded(() => hexToBigInt(next));
}

/** The highest 10th percentile tip of the blocks in an `eth_feeHistory` answer. Null when the answer has no tips. */
function recentTip(history: RpcOutcome | undefined): bigint | null {
  if (history === undefined || !('result' in history) || !isRecord(history.result)) return null;
  const { reward } = history.result;
  if (!Array.isArray(reward)) return null;
  const tips = reward.flatMap((block: unknown) => {
    const tip: unknown = Array.isArray(block) ? block[0] : null;
    return isHex(tip) && tip.length > 2 ? [decoded(() => hexToBigInt(tip))] : [];
  });
  return tips.length === 0 ? null : tips.reduce((highest, tip) => (tip > highest ? tip : highest));
}

/**
 * The priority fee of a transaction on the chain, by its PriorityFeeRule. Every fee read of the Worker uses this. When
 * the history of a chain with a cap has no tips, the suggestion of the node takes their place.
 */
export function priorityFeeOf(
  chainId: number,
  history: RpcOutcome | undefined,
  suggestion: RpcOutcome | undefined
): bigint {
  const { floor, rewardCap } = priorityFeeRuleOf(chainId);
  const fromHistory = rewardCap === null ? null : recentTip(history);
  const tip = fromHistory ?? decoded(() => hexToBigInt(hexOf(suggestion)));
  const capped = rewardCap !== null && tip > rewardCap ? rewardCap : tip;
  return capped > floor ? capped : floor;
}

/** True when a JSON-RPC error indicates `debug_traceCall` or `stateOverrides` is not supported by this node. */
function isUnsupportedTraceError({ code, message }: { code: number; message: string }): boolean {
  if (code === -32601 || code === -32602) return true;
  return /method not found|not supported|unsupported|tracer|disabled|not available|stateOverrides/i.test(message);
}

/** True when a JSON-RPC error of `eth_estimateGas` says that the call reverts, not that the node failed. */
function isRevert(error: { code: number; message: string }): boolean {
  return isRpcRevertError(error);
}

/** True for an error of the node itself (a limit, a failure), not a revert of the call. */
function isNodeError(outcome: RpcOutcome): boolean {
  return 'error' in outcome && !isRevert(outcome.error);
}

/** The gas estimate, or null when the call reverts. Any other error is an RPC failure. */
export function gasEstimateOf(outcome: RpcOutcome | undefined): bigint | null {
  if (outcome !== undefined && 'error' in outcome && isRevert(outcome.error)) return null;
  return decoded(() => hexToBigInt(hexOf(outcome)));
}

/** Send the calls of the Sender as one JSON-RPC batch to the chain's RPC URL. */
export function senderBatch(env: Env, chainId: number, calls: RpcCall[], fetcher: Fetcher): Promise<RpcOutcome[]> {
  const url = rpcUrlOf(env, chainId);
  if (url === null) throw unavailable();
  return sendBatch(fetcher, url, calls, AbortSignal.timeout(RPC_TIMEOUT_MS));
}

/**
 * Send the calls to the chain as one JSON-RPC batch, with the time budget RPC_TIMEOUT_MS. Return the outcome of each
 * call, in call order. The operator dashboard routes (src/admin) read the chain through this function. Throws
 * RpcUnavailableError on a failed request; the error never holds the URL.
 */
export function chainBatch(
  env: Env,
  chainId: number,
  calls: RpcCall[],
  fetcher: Fetcher = defaultFetcher
): Promise<RpcOutcome[]> {
  return senderBatch(env, chainId, calls, fetcher);
}

/**
 * Send signed transaction bytes to the chain. The node answers "already known" when it has the transaction, which is
 * a success. It answers "nonce too low" when a mined transaction holds the nonce: `nonce_used`. Throws
 * RpcUnavailableError on any other failure. The error never holds the bytes or the URL.
 */
export async function broadcastTransaction(
  env: Env,
  chainId: number,
  raw: Hex,
  fetcher: Fetcher = defaultFetcher
): Promise<BroadcastOutcome> {
  const [outcome] = await senderBatch(env, chainId, [{ method: 'eth_sendRawTransaction', params: [raw] }], fetcher);
  if (outcome === undefined) throw unavailable();
  if ('result' in outcome) return 'accepted';
  const { message } = outcome.error;
  // Geth and Erigon: "already known", "nonce too low". Besu: "Known transaction", "NONCE_TOO_LOW". Nethermind:
  // "AlreadyKnown", "OldNonce".
  if (/already ?known|known transaction/i.test(message)) return 'accepted';
  if (/nonce too low|nonce_too_low|oldnonce/i.test(message)) return 'nonce_used';
  throw unavailable();
}

/** The status of a receipt. A receipt without a known status is an RPC failure. */
function receiptStatusOf(receipt: Record<string, unknown>): ReceiptStatus {
  switch (receipt.status) {
    case '0x1':
      return 'success';
    case '0x0':
      return 'reverted';
    default:
      throw unavailable();
  }
}

/** A JSON-RPC quantity of at most 256 bits, or null when the value is not one. */
function quantityOf(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(value)) return null;
  return BigInt(value);
}

/**
 * The cost of a mined transaction to the sender. `l1Fee` is the L1 data fee of an OP Stack chain, which the gas price
 * does not include. A receipt without `l1Fee` has no such fee. A value that does not decode gives null, so that the
 * history never shows a cost that is too low.
 */
function receiptCostOf(receipt: Record<string, unknown>): { gasUsed: bigint | null; feeWei: bigint | null } {
  const gasUsed = quantityOf(receipt.gasUsed);
  const gasPrice = quantityOf(receipt.effectiveGasPrice);
  const l1Fee = receipt.l1Fee === undefined || receipt.l1Fee === null ? 0n : quantityOf(receipt.l1Fee);
  if (gasUsed === null || gasPrice === null || l1Fee === null) return { gasUsed, feeWei: null };
  return { gasUsed, feeWei: gasUsed * gasPrice + l1Fee };
}

/** The receipt, or null when the chain has none yet. Only the status can make the read fail. */
function minedReceiptOf(outcome: RpcOutcome): MinedReceipt | null {
  if (!('result' in outcome)) throw unavailable();
  const { result } = outcome;
  if (result === null) return null;
  if (!isRecord(result)) throw unavailable();
  return { status: receiptStatusOf(result), ...receiptCostOf(result) };
}

/** The receipt of each hash, in hash order, in one JSON-RPC batch. Null while the chain has no receipt. */
export async function readMinedReceipts(
  env: Env,
  chainId: number,
  hashes: readonly Hex[],
  fetcher: Fetcher = defaultFetcher
): Promise<(MinedReceipt | null)[]> {
  if (hashes.length === 0) return [];
  const calls = hashes.map(hash => ({ method: 'eth_getTransactionReceipt', params: [hash] }));
  return (await senderBatch(env, chainId, calls, fetcher)).map(minedReceiptOf);
}

/** The receipt status of each hash: `readMinedReceipts` without the cost. */
export async function readReceipts(
  env: Env,
  chainId: number,
  hashes: readonly Hex[],
  fetcher: Fetcher = defaultFetcher
): Promise<(ReceiptStatus | null)[]> {
  return (await readMinedReceipts(env, chainId, hashes, fetcher)).map(receipt => receipt?.status ?? null);
}

/** The base fee of the next block and the priority fee, in one JSON-RPC batch. */
export async function readFees(env: Env, chainId: number, fetcher: Fetcher = defaultFetcher): Promise<FeeQuote> {
  const [history, priority] = await senderBatch(env, chainId, [feeHistoryCall(chainId), PRIORITY_FEE], fetcher);
  return { baseFee: nextBaseFee(history), priorityFee: priorityFeeOf(chainId, history, priority) };
}
