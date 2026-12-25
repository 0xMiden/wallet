import { erc20Abi, type Account, type Address, type Chain, type Hash } from 'viem';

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

const ALLOWANCE_CONFIRMATIONS = 4;
const ALLOWANCE_STABLE_READS = 3;
const ALLOWANCE_POLL_INTERVAL_MS = 1_000;
const ALLOWANCE_RECEIPT_TIMEOUT_MS = 180_000;
const ALLOWANCE_SETTLE_TIMEOUT_MS = 60_000;

/**
 * Ensures an ERC-20 allowance for a direct-approve token (such as Arbitrum USDC)
 * has settled across load-balanced RPC replicas before submitting a dependent tx.
 */
export async function ensureErc20AllowanceSettled(params: {
  publicClient: {
    readContract: (args: {
      address: Address;
      abi: typeof erc20Abi;
      functionName: 'allowance';
      args: readonly [Address, Address];
    }) => Promise<bigint>;
    waitForTransactionReceipt: (args: {
      hash: Hash;
      confirmations: number;
      timeout: number;
    }) => Promise<{ status: 'success' | 'reverted' }>;
  };
  walletClient: {
    writeContract: (args: {
      address: Address;
      abi: typeof erc20Abi;
      functionName: 'approve';
      args: readonly [Address, bigint];
      account: Account;
      chain: Chain;
    }) => Promise<Hash>;
  };
  account: Account;
  chain: Chain;
  token: Address;
  spender: Address;
  requiredAmount: bigint;
  onApproveSubmitted: (hash: Hash) => void;
}): Promise<void> {
  const { publicClient, walletClient, account, chain, token, spender, requiredAmount, onApproveSubmitted } = params;

  if (requiredAmount <= 0n) {
    throw new Error(`requiredAmount must be positive, got ${requiredAmount}`);
  }

  const readAllowance = () =>
    publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [account.address, spender]
    });

  const pollAllowanceSettled = async (
    stopWhenShort: boolean,
    phase: 'initial check' | 'post-approve settle',
    approveHash?: Hash
  ): Promise<boolean> => {
    const deadline = Date.now() + ALLOWANCE_SETTLE_TIMEOUT_MS;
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
          if (streak >= ALLOWANCE_STABLE_READS) return true;
        } else {
          if (stopWhenShort) return false;
          streak = 0;
        }
      } catch (error) {
        lastError = error;
        streak = 0;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        const detail =
          lastError !== undefined
            ? `last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`
            : `last allowance: ${lastAllowance}`;
        const txDetail = approveHash ? ` (approve tx ${approveHash})` : '';
        throw new Error(
          `ERC20 allowance for ${token} spender ${spender} did not settle to >= ${requiredAmount} during ${phase}${txDetail} within ${ALLOWANCE_SETTLE_TIMEOUT_MS}ms (${detail})`
        );
      }
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(ALLOWANCE_POLL_INTERVAL_MS, remainingMs)));
    }
  };

  if (await pollAllowanceSettled(true, 'initial check')) return;

  const hash = await walletClient.writeContract({
    address: token,
    abi: erc20Abi,
    functionName: 'approve',
    args: [spender, requiredAmount],
    account,
    chain
  });
  onApproveSubmitted(hash);

  let receipt: { status: 'success' | 'reverted' };
  try {
    receipt = await publicClient.waitForTransactionReceipt({
      hash,
      confirmations: ALLOWANCE_CONFIRMATIONS,
      timeout: ALLOWANCE_RECEIPT_TIMEOUT_MS
    });
  } catch (error) {
    throw new Error(
      `ERC20 approve transaction ${hash} receipt wait failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
  if (receipt.status !== 'success') {
    throw new Error(`ERC20 approve transaction ${hash} did not succeed (status=${receipt.status})`);
  }

  await pollAllowanceSettled(false, 'post-approve settle', hash);
}
