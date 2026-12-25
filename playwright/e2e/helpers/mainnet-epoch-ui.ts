import { erc20Abi, getAddress, type Account, type Address, type Chain, type Hash } from 'viem';

import { parseMainnetEpochCheckpoint, type MainnetEpochCheckpoint } from './mainnet-epoch-checkpoint';
import { planOneClickRoundTrip, tokenValueUsdMicro, type OneClickRoundTripPlan } from './mainnet-one-click-plan';
import { parseEpochTokenOutBaseUnits } from '../../../src/lib/epoch/quote-output';

export interface EpochInspectedCollateral {
  rowId: string;
  noteId: string;
  reclaimHeight: number;
}
export interface EpochForwardHooks<T> {
  enqueue: () => Promise<void>;
  inspect: () => Promise<EpochInspectedCollateral>;
  persist: (inspection: EpochInspectedCollateral) => Promise<void>;
  release: () => Promise<void>;
  authorizeSigned: () => Promise<void>;
  settle: () => Promise<T>;
  cancelQueued: () => Promise<boolean>;
  unspent: () => Promise<void>;
  uncertain: () => Promise<void>;
}
export async function runGuardedEpochForward<T>(hooks: EpochForwardHooks<T>): Promise<T> {
  let mayHaveSubmitted = false;
  try {
    await hooks.enqueue();
    const inspected = await hooks.inspect();
    await hooks.persist(inspected);
    mayHaveSubmitted = true;
    await hooks.release();
    await hooks.authorizeSigned();
    return await hooks.settle();
  } catch (error) {
    if (mayHaveSubmitted) {
      await hooks.uncertain();
    } else {
      let cancelled = false;
      try {
        cancelled = await hooks.cancelQueued();
      } catch {
        /* The held request remains unresolved. */
      }
      if (cancelled) await hooks.unspent();
      else await hooks.uncertain();
    }
    throw error;
  }
}

export function planEpochRoundTrip(state: MainnetEpochCheckpoint, returnInput: bigint): OneClickRoundTripPlan {
  parseMainnetEpochCheckpoint(state);
  const settled = ['forward-settled', 'reverse-authorized', 'complete'].includes(state.phase);
  const forward = BigInt(settled ? (state.forwardReceived ?? state.forwardMinimum) : state.forwardMinimum);
  if (returnInput <= 0n || returnInput > forward || BigInt(state.evm.nativeBalance) < BigInt(state.evmFeeBudget)) {
    throw new Error('Epoch return exceeds its attributed proceeds or existing gas balance');
  }
  const valuation = state.reverseAuthority?.valuation;
  const nativePrice = BigInt(valuation?.stableUsdMicros ?? state.native.usdMicros);
  const tokenPrice = BigInt(valuation?.stableUsdMicros ?? state.evm.tokenUsdMicros);
  const feeBudget = BigInt(state.feeBudget);
  const plan = planOneClickRoundTrip({
    routeId: `epoch:${state.evm.chainId}:${state.evm.token}`,
    symbol: state.native.symbol,
    amountBaseUnits: BigInt(state.principal),
    availableBaseUnits: BigInt(state.native.balance) - feeBudget,
    forward: {
      inputUsdMicros: tokenValueUsdMicro(BigInt(state.principal), 6, nativePrice, true),
      minimumOutputUsdMicros: tokenValueUsdMicro(forward, 6, tokenPrice, false),
      nativeFeeUsdMicros: tokenValueUsdMicro(feeBudget, 6, nativePrice, true)
    },
    reverse: {
      inputUsdMicros: tokenValueUsdMicro(returnInput, 6, tokenPrice, true),
      minimumOutputUsdMicros: tokenValueUsdMicro(BigInt(state.reverseMinimum), 6, nativePrice, false),
      nativeFeeUsdMicros: tokenValueUsdMicro(
        BigInt(state.evmFeeBudget),
        18,
        BigInt(valuation?.gasUsdMicros ?? state.evm.nativeUsdMicros),
        true
      )
    }
  });
  if (plan.worstCaseCostUsdMicros > BigInt(state.lossBudgetUsdMicros)) {
    throw new Error('Epoch quote exceeds the shared remaining mainnet loss allowance');
  }
  return plan;
}

export interface EpochForwardQuoteExchange {
  ok: boolean;
  status: number;
  requestBody: unknown;
  body: Record<string, unknown> | null;
}

function isPlainObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readField(value: unknown, key: string): unknown {
  return isPlainObject(value) ? Reflect.get(value, key) : undefined;
}

function isBlankQuoteValue(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

/** Mirror `@epoch-protocol/epoch-commons-sdk`'s `parseQuoteFromPath` without importing the transitive package. */
function parseQuoteFromPath(path: unknown): { tokenIn: unknown; tokenOut: unknown } | null {
  if (!Array.isArray(path) || path.length === 0) return null;
  let tokenIn: unknown;
  for (const chainPath of path) {
    if (!Array.isArray(chainPath)) continue;
    for (const entityRow of chainPath) {
      if (!Array.isArray(entityRow)) continue;
      for (const item of entityRow) {
        const amount = readField(readField(item, 'token'), 'amount');
        if (amount) {
          tokenIn = amount;
          break;
        }
      }
      if (tokenIn) break;
    }
    if (tokenIn) break;
  }
  const lastChain = path.at(-1);
  const tokenRow = Array.isArray(lastChain) ? lastChain.at(-2) : undefined;
  const lastItem = Array.isArray(tokenRow) ? tokenRow.at(-1) : undefined;
  const tokenOut = readField(readField(lastItem, 'token'), 'amount');
  if (tokenIn && tokenOut) return { tokenIn, tokenOut };
  return null;
}

/** Validate a captured wallet review `POST /checkIfDepositNeeded` exchange against principal and floor. */
export function validateEpochForwardWalletQuote(
  exchange: EpochForwardQuoteExchange,
  principal: bigint,
  forwardMinOut: bigint
): bigint {
  if (!exchange.ok || !exchange.body || exchange.body.success !== true) {
    throw new Error(
      `Epoch wallet review quote failed (status=${exchange.status}, success=${String(exchange.body?.success)})`
    );
  }
  const requestTokenInAmount = readField(
    readField(readField(exchange.requestBody, 'compact'), 'mandate'),
    'tokenInAmount'
  );
  if (requestTokenInAmount !== principal.toString()) {
    throw new Error(
      `Epoch wallet review quote request compact.mandate.tokenInAmount ${String(requestTokenInAmount ?? '')} did not match principal ${principal}`
    );
  }
  let responseTokenIn = exchange.body.tokenIn;
  let responseTokenOut = exchange.body.tokenOut;
  if (
    (isBlankQuoteValue(responseTokenIn) || isBlankQuoteValue(responseTokenOut)) &&
    Array.isArray(exchange.body.path) &&
    exchange.body.path.length > 0
  ) {
    const pathQuote = parseQuoteFromPath(exchange.body.path[0]);
    if (pathQuote) {
      const usedPathTokenOut = isBlankQuoteValue(responseTokenOut);
      if (isBlankQuoteValue(responseTokenIn)) responseTokenIn = pathQuote.tokenIn;
      if (usedPathTokenOut) {
        if (parseEpochTokenOutBaseUnits(pathQuote.tokenIn, 6) !== principal) {
          throw new Error(
            `Epoch wallet review quote path[0].tokenIn ${String(pathQuote.tokenIn)} did not match principal ${principal}`
          );
        }
        responseTokenOut = pathQuote.tokenOut;
      }
    }
  }
  if (!isBlankQuoteValue(responseTokenIn) && parseEpochTokenOutBaseUnits(responseTokenIn, 6) !== principal) {
    throw new Error(
      `Epoch wallet review quote tokenIn ${String(responseTokenIn)} did not match principal ${principal}`
    );
  }
  // Parse exact 6-decimal allocator quote output (integer or decimal) rather than the 2dp rounded-down UI display string.
  const exactReviewedOut = parseEpochTokenOutBaseUnits(responseTokenOut, 6);
  if (exactReviewedOut === null || exactReviewedOut <= 0n) {
    throw new Error(`Epoch wallet review quote tokenOut is unusable: ${String(responseTokenOut ?? '')}`);
  }
  if (exactReviewedOut < forwardMinOut) {
    throw new Error(`Epoch wallet review quote ${exactReviewedOut} fell below capped preflight quote ${forwardMinOut}`);
  }
  return exactReviewedOut;
}

const DEFAULT_HEALTH_TIMEOUT_MS = 30_000;
const DEFAULT_ALLOWANCE_CONFIRMATIONS = 4;
const DEFAULT_ALLOWANCE_STABLE_READS = 3;
const DEFAULT_ALLOWANCE_POLL_INTERVAL_MS = 1_000;
const DEFAULT_ALLOWANCE_RECEIPT_TIMEOUT_MS = 180_000;
const DEFAULT_ALLOWANCE_SETTLE_TIMEOUT_MS = 60_000;

export async function resolveEpochCompactAddress(
  allocatorUrl: string,
  chainId: number,
  fetchImpl: typeof fetch = fetch
): Promise<Address> {
  const url = `${allocatorUrl.replace(/\/+$/, '')}/health`;
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(DEFAULT_HEALTH_TIMEOUT_MS)
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Epoch /health request failed with HTTP ${response.status}`);
  }
  let health: unknown;
  try {
    health = await response.json();
  } catch {
    throw new Error('Epoch /health returned invalid JSON');
  }
  const status = readField(health, 'status');
  if (status !== 'healthy') {
    throw new Error(`Epoch /health reported unhealthy status: ${String(status ?? '')}`);
  }
  const compactAddresses = readField(health, 'compactAddresses');
  const chainKey = String(chainId);
  const rawAddress =
    isPlainObject(compactAddresses) && Object.hasOwn(compactAddresses, chainKey)
      ? readField(compactAddresses, chainKey)
      : undefined;
  if (typeof rawAddress !== 'string' || rawAddress.trim() === '') {
    throw new Error(`Epoch /health missing compactAddresses[${chainId}]`);
  }
  try {
    return getAddress(rawAddress);
  } catch {
    throw new Error(`Epoch /health returned invalid Compact address for chain ${chainId}: ${rawAddress}`);
  }
}

export interface Erc20AllowancePublicClient {
  readContract: (params: {
    address: Address;
    abi: typeof erc20Abi;
    functionName: 'allowance';
    args: readonly [Address, Address];
  }) => Promise<bigint>;
  waitForTransactionReceipt: (params: {
    hash: Hash;
    confirmations: number;
    timeout: number;
  }) => Promise<{ status: 'success' | 'reverted' }>;
}

export interface Erc20AllowanceWalletClient {
  writeContract: (params: {
    address: Address;
    abi: typeof erc20Abi;
    functionName: 'approve';
    args: readonly [Address, bigint];
    account: Account;
    chain: Chain;
  }) => Promise<Hash>;
}

export interface EnsureErc20AllowanceSettledParams {
  publicClient: Erc20AllowancePublicClient;
  walletClient: Erc20AllowanceWalletClient;
  account: Account;
  chain: Chain;
  token: Address;
  spender: Address;
  requiredAmount: bigint;
  confirmations?: number;
  stableReads?: number;
  pollIntervalMs?: number;
  receiptTimeoutMs?: number;
  settleTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export type EnsureErc20AllowanceSettledResult =
  | { approved: false; allowance: bigint }
  | { approved: true; txHash: Hash; allowance: bigint };

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export async function ensureErc20AllowanceSettled(
  params: EnsureErc20AllowanceSettledParams
): Promise<EnsureErc20AllowanceSettledResult> {
  const {
    publicClient,
    walletClient,
    account,
    chain,
    token,
    spender,
    requiredAmount,
    confirmations = DEFAULT_ALLOWANCE_CONFIRMATIONS,
    stableReads = DEFAULT_ALLOWANCE_STABLE_READS,
    pollIntervalMs = DEFAULT_ALLOWANCE_POLL_INTERVAL_MS,
    receiptTimeoutMs = DEFAULT_ALLOWANCE_RECEIPT_TIMEOUT_MS,
    settleTimeoutMs = DEFAULT_ALLOWANCE_SETTLE_TIMEOUT_MS,
    sleep = defaultSleep,
    now = Date.now
  } = params;

  if (requiredAmount <= 0n) {
    throw new Error(`requiredAmount must be positive, got ${requiredAmount}`);
  }
  if (!Number.isInteger(confirmations) || confirmations < 1) {
    throw new Error(`confirmations must be a positive integer, got ${confirmations}`);
  }
  if (!Number.isInteger(stableReads) || stableReads < 1) {
    throw new Error(`stableReads must be a positive integer, got ${stableReads}`);
  }
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 0) {
    throw new Error(`pollIntervalMs must be a non-negative finite number, got ${pollIntervalMs}`);
  }
  if (!Number.isFinite(receiptTimeoutMs) || receiptTimeoutMs <= 0) {
    throw new Error(`receiptTimeoutMs must be a positive finite number, got ${receiptTimeoutMs}`);
  }
  if (!Number.isFinite(settleTimeoutMs) || settleTimeoutMs < 0) {
    throw new Error(`settleTimeoutMs must be a non-negative finite number, got ${settleTimeoutMs}`);
  }

  const readAllowance = () =>
    publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [account.address, spender]
    });

  const initialAllowance = await readAllowance();
  if (initialAllowance >= requiredAmount) {
    return { approved: false, allowance: initialAllowance };
  }

  const hash = await walletClient.writeContract({
    address: token,
    abi: erc20Abi,
    functionName: 'approve',
    args: [spender, requiredAmount],
    account,
    chain
  });

  const receipt = await publicClient.waitForTransactionReceipt({
    hash,
    confirmations,
    timeout: receiptTimeoutMs
  });
  if (receipt.status !== 'success') {
    throw new Error(`ERC20 approve transaction ${hash} did not succeed (status=${receipt.status})`);
  }

  const deadline = now() + settleTimeoutMs;
  let streak = 0;
  let lastAllowance = 0n;
  let lastError: unknown;
  while (true) {
    try {
      const allowance = await readAllowance();
      lastAllowance = allowance;
      lastError = undefined;
      if (allowance >= requiredAmount) {
        streak += 1;
        if (streak >= stableReads) {
          return { approved: true, txHash: hash, allowance: lastAllowance };
        }
      } else {
        streak = 0;
      }
    } catch (error) {
      lastError = error;
      streak = 0;
    }
    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      const detail =
        lastError !== undefined
          ? `last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`
          : `last allowance: ${lastAllowance}`;
      throw new Error(
        `ERC20 allowance for ${token} spender ${spender} did not settle to >= ${requiredAmount} within ${settleTimeoutMs}ms (${detail})`
      );
    }
    await sleep(Math.min(pollIntervalMs, remainingMs));
  }
}
