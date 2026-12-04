import {
  CollateralType,
  EpochIntentSDK,
  EVM_TO_MIDEN_EXTRA_TYPESTRING,
  GetTaskDataParams,
  IntentQuoteResult,
  SolveIntentParams,
  TaskType
} from '@epoch-protocol/epoch-intents-sdk';
import { AccountId } from '@miden-sdk/miden-sdk';
import { formatUnits, parseUnits } from 'viem';

import { EpochReviewChangedError } from 'lib/epoch/review-error';
import { accountRefToSdk } from 'lib/miden/sdk/helpers';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { readReownNativeFailure } from 'lib/walletconnect/native-request-failure';

import { readCompactLockBalance, strandedDepositAmount } from './bridge-in-lock';
import { MIDEN_DESTINATION_CHAIN_ID } from './config';
import type { CrossChainIntentParams, EpochReviewedOutput, EVMToMidenIntentParams, IntentResult } from './types';

export function reviewedEpochMinimum(value: string, decimals: number): bigint {
  if (
    typeof value !== 'string' ||
    !Number.isSafeInteger(decimals) ||
    decimals < 0 ||
    decimals > 255 ||
    !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) ||
    (value.split('.')[1]?.length ?? 0) > decimals
  )
    throw new EpochReviewChangedError();
  const minimum = parseUnits(value, decimals);
  if (minimum <= 0n || minimum >= 1n << 256n) throw new EpochReviewChangedError();
  return minimum;
}

export function assertEpochReviewedOutput(output: EpochReviewedOutput | undefined): void {
  if (
    !output ||
    typeof output.minimumOutputBaseUnits !== 'string' ||
    !/^[1-9]\d*$/.test(output.minimumOutputBaseUnits) ||
    BigInt(output.minimumOutputBaseUnits) >= 1n << 256n ||
    !/^0x[\da-f]{40}$/i.test(output.outputTokenAddress) ||
    !Number.isSafeInteger(output.outputTokenDecimals) ||
    output.outputTokenDecimals < 0 ||
    output.outputTokenDecimals > 255 ||
    !output.validity ||
    (output.validity.kind !== 'provider' &&
      (output.validity.kind !== 'time' ||
        !Number.isFinite(output.validity.expiresAt) ||
        output.validity.expiresAt <= Date.now()))
  )
    throw new EpochReviewChangedError();
}

export function assertCompactEpochScope(output: EpochReviewedOutput | undefined): void {
  if (
    !output?.walletScope ||
    output.walletScope.network !== getEffectiveNetworkName() ||
    output.walletScope.rpcUrl !== getEffectiveRpcUrl()
  )
    throw new EpochReviewChangedError();
}

export interface CrossChainQuote {
  taskTypeString: string;
  intentData: unknown;
  quoteResult: IntentQuoteResult;
  params: CrossChainIntentParams;
}

/** Pre-fetched EVM->Miden reverse quote (`tokenInAmount: "0"` + Miden `minTokenOut`). */
export interface EVMToMidenQuote {
  taskTypeString: string;
  intentData: unknown;
  quoteResult: IntentQuoteResult;
  params: EVMToMidenIntentParams;
}

/** Format base-unit token amount for display. */
export function formatQuoteTokenIn(raw: string | undefined, tokenDecimals: number): string {
  if (!raw || raw === '0') return 'calculated at execution';
  try {
    // If backend ever returns a human-readable decimal string, normalize it.
    // IMPORTANT: integer strings (e.g. "1099993") are base units and must use
    // formatUnits(BigInt(...), dec), not parseUnits(...), otherwise decimals are lost.
    if (/^\d+\.\d+$/.test(raw)) {
      return formatUnits(parseUnits(raw, tokenDecimals), tokenDecimals);
    }

    return formatUnits(BigInt(raw), tokenDecimals);
  } catch {
    return raw;
  }
}

/**
 * Cross-chain bridge architecture using P2ID notes:
 *
 * 1. User creates a P2ID note on Miden targeting the trusted allocator service
 * 2. The allocator service (holding the P2ID note) builds an Epoch intent via SIO
 * 3. SIO solver fulfills the intent on the destination EVM chain
 * 4. On successful execution, the allocator consumes the P2ID note (claiming the Miden funds)
 * 5. If the intent fails/expires, the P2ID note can be recalled by the user
 *
 * This keeps funds locked in a P2ID note (not custodied) until the cross-chain
 * intent is fulfilled — privacy-preserving on the Miden side, trustless on EVM side.
 */

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const ZERO_HASH = '0x0000000000000000000000000000000000000000000000000000000000000000';

export function normalizeMidenIdToHex(id: string): string {
  const raw = (id ?? '').trim();
  if (!raw) return raw;

  // Already hex.
  if (raw.startsWith('0x') || raw.startsWith('0X')) {
    try {
      return AccountId.fromHex(`0x${raw.slice(2)}`).toString();
    } catch {
      return raw;
    }
  }

  // Plain hex without 0x.
  if (/^[0-9a-fA-F]+$/.test(raw) && raw.length % 2 === 0) {
    try {
      return AccountId.fromHex(`0x${raw}`).toString();
    } catch {
      return raw;
    }
  }

  // Bech32 (address or account). Wallet adapter often returns `mtst..._...`.
  try {
    if (raw.includes('_')) {
      return accountRefToSdk(raw).toString();
    }
  } catch {
    // fallthrough
  }

  try {
    return AccountId.fromBech32(raw).toString();
  } catch {
    return raw;
  }
}

export function buildEpochTaskDataParams(params: CrossChainIntentParams): GetTaskDataParams {
  if (params.midenReclaimHeight == null || params.midenReclaimHeight <= 0) {
    throw new Error(
      'Miden→EVM: midenReclaimHeight is required and must be an ABSOLUTE future Miden block ' +
        '(currentMidenBlock + delta, delta ≥ 1000). A stale value makes the P2IDE note reclaimable ' +
        'at creation and the intent will fail.'
    );
  }

  const midenSourceAccountHex = normalizeMidenIdToHex(params.midenAccountId);
  const midenFaucetIdHex = normalizeMidenIdToHex(params.midenFaucetId);

  const outputToken = params.outputTokenAddress || ZERO_ADDRESS;

  // midenAmount and minTokenOut are both base units. "0" / empty → reverse-quote route.
  const tokenInAmount = (params.midenAmount ?? '').trim() || '0';
  const scaledMinTokenOut = (params.minTokenOut ?? '').trim() || '0';

  const taskDataParams = {
    taskType: 'gettokenout' as TaskType,
    intentData: {
      // isNative must be false — tokenIn is zero-address (Miden-sourced) but tokenOut is a real EVM token
      isNative: false,
      depositTokenAddress: ZERO_ADDRESS,
      tokenInAmount,
      outputTokenAddress: outputToken,
      minTokenOut: scaledMinTokenOut,
      destinationChainId: String(params.destinationChainId),
      protocolHashIdentifier: ZERO_HASH,
      recipient: params.evmRecipient
    },
    // Mirror EpochSwapWidget Miden extraData pattern exactly. The canonical
    // `MIDEN_TO_EVM_EXTRA_TYPESTRING` suffix (the four miden* string fields) must
    // stay LAST — the allocator's witness validator (`validateWitnessTypeString`,
    // epoch-commons-sdk) asserts it, so `midenReclaimHeight` goes first.
    extraDataTypestring:
      'uint256 midenReclaimHeight,' +
      'string midenSourceAccount,string midenFaucetId,string midenNoteType,string midenNoteId',
    extraData: {
      midenSourceAccount: midenSourceAccountHex,
      midenFaucetId: midenFaucetIdHex,
      midenNoteType: 'P2IDE',
      midenNoteId: '',
      midenReclaimHeight: String(params.midenReclaimHeight)
    }
  };

  return taskDataParams;
}

/**
 * The Miden base units a typed EVM->Miden deposit amount asks for, or undefined when
 * the amount is not a number or rounds to zero at the faucet's decimals. A reverse
 * quote needs a positive `minTokenOut`, and a quote is only good for the amount it
 * was made for.
 */
export function evmToMidenMinTokenOut(amount: string, faucetDecimals: number): string | undefined {
  try {
    const units = parseUnits(amount.trim(), faucetDecimals);
    return units > 0n ? units.toString() : undefined;
  } catch {
    return undefined;
  }
}

export function buildEVMToMidenTaskDataParams(params: EVMToMidenIntentParams) {
  const midenRecipientHex = normalizeMidenIdToHex(params.midenRecipientId);
  const midenFaucetHex = normalizeMidenIdToHex(params.midenFaucetId);

  const minHuman = (params.minTokenOut ?? '').trim();
  // Do not scale using frontend-provided decimals. Treat minTokenOut as already
  // being in base units, and let backend derive/validate decimals from faucet id.
  const scaledMinMidenOut = minHuman ? minHuman : '0';

  if (scaledMinMidenOut === '0') {
    throw new Error('EVM→Miden: set minTokenOut (Miden tokens to receive, in base units) for the reverse quote.');
  }

  const destinationChainId = params.destinationChainId ?? MIDEN_DESTINATION_CHAIN_ID;
  if (destinationChainId !== MIDEN_DESTINATION_CHAIN_ID) {
    throw new Error(
      `EVM→Miden: destinationChainId must be ${MIDEN_DESTINATION_CHAIN_ID} (Miden output). Got ${destinationChainId}.`
    );
  }

  const taskDataParams = {
    taskType: TaskType.GetTokenOut,
    intentData: {
      isNative: params.isNative === true,
      depositTokenAddress: params.isNative === true ? ZERO_ADDRESS : params.evmTokenAddress,
      // Reverse quote: the allocator derives the EVM `tokenIn` from minTokenOut.
      tokenInAmount: '0',
      outputTokenAddress: ZERO_ADDRESS,
      minTokenOut: scaledMinMidenOut, // Miden-side minimum out (base units)
      destinationChainId: String(destinationChainId),
      protocolHashIdentifier: ZERO_HASH,
      recipient: params.evmSourceAddress
    },
    // The SDK's canonical EVM→Miden witness shape (recipient + faucet only).
    // The allocator validates the typestring against this constant; an extra
    // field such as `midenNoteType` makes the quote unavailable.
    extraDataTypestring: EVM_TO_MIDEN_EXTRA_TYPESTRING,
    extraData: {
      midenRecipientAccount: midenRecipientHex,
      midenFaucetId: midenFaucetHex
    }
  };

  return taskDataParams;
}

/**
 * Step 1: reverse-quote EVM->Miden. The allocator only quotes this direction
 * from the Miden-side `minTokenOut` (base units) with `tokenInAmount: "0"`
 * and answers with the EVM `tokenIn` the sponsor must deposit. A forward
 * quote (fixed EVM input) returns NO_QUOTE_AVAILABLE.
 */
export async function getEVMToMidenQuote(
  sdk: EpochIntentSDK,
  params: EVMToMidenIntentParams,
  sponsorAddress: string
): Promise<EVMToMidenQuote> {
  const taskDataParams = buildEVMToMidenTaskDataParams(params);
  const { taskTypeString, intentData } = await sdk.getTaskData(taskDataParams);

  const quoteResult = await sdk.getIntentQuote({
    sponsorAddress: sponsorAddress as `0x${string}`,
    taskTypeString,
    intentData,
    isNative: params.isNative === true
  });

  if (!quoteResult.success) {
    throw new Error(quoteResult.error ?? 'Quote failed');
  }

  return { taskTypeString, intentData, quoteResult, params };
}

/** `solveResult.intentRequestData.compact.expires`, when that path is present. */
function solvedCompactExpires(solveResult: unknown): string | undefined {
  if (typeof solveResult !== 'object' || solveResult === null) return undefined;
  const intentRequestData: unknown = Reflect.get(solveResult, 'intentRequestData');
  if (typeof intentRequestData !== 'object' || intentRequestData === null) return undefined;
  const compact: unknown = Reflect.get(intentRequestData, 'compact');
  if (typeof compact !== 'object' || compact === null) return undefined;
  const expires: unknown = Reflect.get(compact, 'expires');
  if (typeof expires === 'string') return expires;
  if (typeof expires === 'bigint') return expires.toString();
  return undefined;
}

export async function buildEVMToMidenIntent(
  sdk: Pick<EpochIntentSDK, 'getTaskData' | 'solveIntent'> & Partial<Pick<EpochIntentSDK, 'getDepositedBalances'>>,
  params: EVMToMidenIntentParams & { preFetchedQuote?: EVMToMidenQuote },
  beforeSolve?: () => Promise<void>
): Promise<IntentResult> {
  let taskTypeString: string;
  let intentData: unknown;
  let quoteResult: IntentQuoteResult | undefined;

  if (params.preFetchedQuote) {
    ({ taskTypeString, intentData, quoteResult } = params.preFetchedQuote);
  } else {
    const taskDataParams = buildEVMToMidenTaskDataParams(params);
    ({ taskTypeString, intentData } = await sdk.getTaskData(taskDataParams));
  }

  // The SDK deposits into The Compact before it asks the allocator for the allocation, and a refused allocation
  // only gives an error message. The lock balance before and after the solve tells if a deposit landed (#2120). Both
  // reads must work: without the read before, the lock can hold older funds, so no deposit is reported.
  const lockToken = params.isNative === true ? ZERO_ADDRESS : params.evmTokenAddress;
  const lockBefore = await readCompactLockBalance(sdk, params.evmSourceAddress, lockToken);
  let solving = false;

  try {
    await beforeSolve?.();
    solving = true;
    const solveResult = await sdk.solveIntent({
      isNative: params.isNative === true,
      sponsorAddress: params.evmSourceAddress as `0x${string}`,
      taskTypeString,
      intentData,
      quoteResult,
      collateralType: 'evm' as CollateralType
    });
    solving = false;

    const compactExpires = solvedCompactExpires(solveResult);
    return {
      taskTypeString,
      intentData: intentData as Record<string, unknown>,
      solveResult,
      ...(compactExpires !== undefined ? { compactExpires } : {})
    };
  } catch (err) {
    if (!beforeSolve) console.error('[EpochBridge] EVM→Miden solveIntent failed:', err);
    const nativeFailure = solving ? readReownNativeFailure(err) : undefined;
    const lockAfter = await readCompactLockBalance(sdk, params.evmSourceAddress, lockToken);
    const stranded = strandedDepositAmount(lockBefore, lockAfter);
    return {
      taskTypeString,
      intentData: intentData as Record<string, unknown>,
      error: err instanceof Error ? err.message : 'Failed to solve EVM→Miden intent',
      ...(nativeFailure?.nativeOrigin === 'request_expired' ? { nativeFailure } : {}),
      ...(stranded !== undefined && lockAfter !== undefined
        ? { strandedDeposit: { lockId: lockAfter.lockId, amount: stranded.toString(), tokenAddress: lockToken } }
        : {})
    };
  }
}

/**
 * Get a cross-chain quote without executing. Forward route when `params.midenAmount`
 * is set (compute `tokenOut` from the given Miden input); reverse route when it's
 * absent/"0" (backend derives the required input from `minTokenOut`).
 * `buildEpochTaskDataParams` defaults `tokenInAmount` to "0", so omitting
 * `midenAmount` keeps the reverse behaviour for callers that rely on it.
 */
export async function getCrossChainQuote(
  sdk: EpochIntentSDK,
  params: CrossChainIntentParams,
  sponsorAddress: string
): Promise<CrossChainQuote> {
  const taskDataParams = buildEpochTaskDataParams(params);
  const { taskTypeString, intentData } = await sdk.getTaskData(taskDataParams);

  const quoteResult = await sdk.getIntentQuote({
    sponsorAddress: sponsorAddress as `0x${string}`,
    taskTypeString,
    intentData,
    isNative: false
  });

  if (!quoteResult.success) {
    throw new Error(quoteResult.error ?? 'Quote failed');
  }

  return { taskTypeString, intentData, quoteResult, params };
}

export async function buildCrossChainIntent(
  sdk: EpochIntentSDK,
  params: CrossChainIntentParams & {
    collateralType?: CollateralType;
    midenSourceAccount?: string;
    createMidenP2IDENote?: SolveIntentParams['createMidenP2IDENote'];
    /** Pre-fetched quote from getCrossChainQuote — skips getTaskData step. */
    preFetchedQuote?: CrossChainQuote;
  }
): Promise<IntentResult> {
  const midenFaucetIdHex = normalizeMidenIdToHex(params.midenFaucetId);
  const midenSourceHex = normalizeMidenIdToHex(params.midenSourceAccount || params.midenAccountId);
  let taskTypeString: string;
  let intentData: unknown;
  let quoteResult: IntentQuoteResult | undefined;

  if (params.preFetchedQuote) {
    ({ taskTypeString, intentData, quoteResult } = params.preFetchedQuote);
  } else {
    const taskDataParams = buildEpochTaskDataParams(params);
    ({ taskTypeString, intentData } = await sdk.getTaskData(taskDataParams));
  }

  try {
    const solveResult = await sdk.solveIntent({
      isNative: false,
      sponsorAddress: params.evmRecipient as `0x${string}`,
      taskTypeString,
      intentData,
      quoteResult,
      collateralType: (params.collateralType ?? 'miden') as CollateralType,
      midenFaucetId: midenFaucetIdHex,
      midenSourceAccount: midenSourceHex,
      createMidenP2IDENote: params.createMidenP2IDENote
    });

    return {
      taskTypeString,
      intentData: intentData as Record<string, unknown>,
      solveResult // Include the full execution result
    };
  } catch (err) {
    console.error('[EpochBridge] solveIntent failed:', err);
    // Still return the task data even if solve fails
    return {
      taskTypeString,
      intentData: intentData as Record<string, unknown>,
      error: err instanceof Error ? err.message : 'Failed to solve intent'
    };
  }
}
