import {
  decodeAbiParameters,
  decodeFunctionData,
  hexToString,
  padHex,
  zeroAddress,
  type Address,
  type Hex
} from 'viem';
import { hashAuthorization } from 'viem/utils';

import { batchDigest, isRelayNonce, readFeeCall, type BatchCall } from 'lib/evm-relay/batch';
import { resolveHyperliquidUserChain, type HyperliquidNetwork } from 'lib/miden/perps-key/hyperliquid-digest';
import type { PerpsCctpFundingConfig, RelayConfig } from 'lib/remote-config/schema';
import { isRecord } from 'lib/update/guards';
import {
  CCTP_EXECUTOR_HOOK_NAME,
  CCTP_EXECUTOR_PAYLOAD_VERSION,
  CCTP_FORWARD_HOOK_NAME,
  CCTP_HOOK_VERSION,
  ERC20_APPROVE_ABI,
  TOKEN_MESSENGER_WITH_FEES_ABI,
  USDCX_DEPOSIT_HOOK_DATA,
  USDCX_DEPOSIT_MAX_FEE,
  XRESERVE_ABI
} from 'lib/usdcx/protocol';

/**
 * Pure, zero-I/O signing guards enforced inside Vault before signing any Hyperliquid L1 action,
 * User-Signed EIP-712 action, or Arbitrum Calibur CCTP batch with a Perps burner or agent key.
 */

export type SignValidationResult = { ok: true } | { ok: false; reason: string };

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const EVEN_HEX = /^0x(?:[0-9a-fA-F]{2})*$/;
const DECIMAL_UINT = /^(0|[1-9][0-9]{0,77})$/;
const POSITIVE_AMOUNT = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const UINT256_LIMIT = 1n << 256n;
const MAX_DEADLINE_SECONDS = 24 * 60 * 60;
const MAX_CALLDATA_BYTES = 32 * 1024;

const ALLOWED_L1_ACTIONS = new Set([
  'order',
  'cancel',
  'cancelByCloid',
  'updateLeverage',
  'updateIsolatedMargin',
  'modify',
  'batchModify',
  'scheduleCancel'
]);

const ALLOWED_USER_ACTIONS = new Set(['usdClassTransfer', 'withdraw3', 'spotSend', 'approveBuilderFee']);

function lower(value: string): string {
  return value.toLowerCase();
}

function addressToBytes32Lower(address: Address): Hex {
  return padHex(lower(address) as Address, { size: 32 }).toLowerCase() as Hex;
}

function isNonEmptyPositiveDecimal(value: unknown): boolean {
  if (typeof value !== 'string' || !POSITIVE_AMOUNT.test(value)) return false;
  return Number(value) > 0;
}

function parseFeeRateHundredthsBps(value: unknown): bigint | null {
  if (typeof value !== 'string' || !value.endsWith('%')) return null;
  const numText = value.slice(0, -1);
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,4})?$/.test(numText)) return null;
  const [intPart = '0', fracPart = ''] = numText.split('.');
  const frac4 = fracPart.padEnd(4, '0');
  return BigInt(intPart) * 10_000n + BigInt(frac4);
}

function hasReduceOnlyFlag(entry: unknown): boolean {
  return isRecord(entry) && typeof entry.r === 'boolean';
}

function isReduceOnlyTrue(entry: unknown): boolean {
  return isRecord(entry) && entry.r === true;
}

function validateOrderBuilder(
  builder: unknown,
  orders: unknown[],
  opts: { closeOnly: boolean; allowedBuilder?: Address; maxBuilderFeeBps?: number }
): SignValidationResult {
  if (opts.closeOnly) {
    return { ok: false, reason: 'Close-Only mode blocks order builder fees' };
  }
  if (orders.some(isReduceOnlyTrue)) {
    return { ok: false, reason: 'Reduce-only orders cannot attach builder fees' };
  }
  if (!isRecord(builder) || typeof builder.b !== 'string' || !EVM_ADDRESS.test(builder.b)) {
    return { ok: false, reason: 'Malformed order builder payload' };
  }
  if (typeof builder.f !== 'number' || !Number.isSafeInteger(builder.f) || builder.f <= 0) {
    return { ok: false, reason: 'Malformed order builder fee' };
  }
  if (!opts.allowedBuilder || lower(builder.b) !== lower(opts.allowedBuilder)) {
    return { ok: false, reason: 'Order builder address does not match remote config' };
  }
  const maxBps = opts.maxBuilderFeeBps ?? 0;
  if (
    typeof maxBps !== 'number' ||
    !Number.isFinite(maxBps) ||
    maxBps < 0 ||
    BigInt(builder.f) > BigInt(Math.floor(maxBps * 10))
  ) {
    return { ok: false, reason: 'Order builder fee exceeds configured maxBuilderFeeBps' };
  }
  return { ok: true };
}

/** Validates Hyperliquid L1 actions against structure and Close-Only Safe Mode rules. */
export function validatePerpsL1Action(
  action: unknown,
  opts: { closeOnly: boolean; allowedBuilder?: Address; maxBuilderFeeBps?: number }
): SignValidationResult {
  if (!isRecord(action) || typeof action.type !== 'string') {
    return { ok: false, reason: 'Invalid L1 action payload' };
  }
  const type = action.type;
  if (!ALLOWED_L1_ACTIONS.has(type)) {
    return { ok: false, reason: `Unsupported L1 action type: ${type}` };
  }

  switch (type) {
    case 'order': {
      if (!Array.isArray(action.orders) || action.orders.length === 0 || !action.orders.every(hasReduceOnlyFlag)) {
        return { ok: false, reason: 'Malformed orders payload' };
      }
      if (opts.closeOnly && !action.orders.every(isReduceOnlyTrue)) {
        return { ok: false, reason: 'Close-Only mode permits reduceOnly orders only' };
      }
      if (action.builder !== undefined) {
        const builderCheck = validateOrderBuilder(action.builder, action.orders, opts);
        if (!builderCheck.ok) return builderCheck;
      }
      return { ok: true };
    }
    case 'modify': {
      if (!hasReduceOnlyFlag(action.order)) {
        return { ok: false, reason: 'Malformed modify payload' };
      }
      if ('builder' in action && action.builder !== undefined) {
        return { ok: false, reason: 'Modify actions cannot include builder fees' };
      }
      if (opts.closeOnly && !isReduceOnlyTrue(action.order)) {
        return { ok: false, reason: 'Close-Only mode permits reduceOnly modify only' };
      }
      return { ok: true };
    }
    case 'batchModify': {
      if (
        !Array.isArray(action.modifies) ||
        action.modifies.length === 0 ||
        !action.modifies.every(item => isRecord(item) && hasReduceOnlyFlag(item.order))
      ) {
        return { ok: false, reason: 'Malformed batchModify payload' };
      }
      if ('builder' in action && action.builder !== undefined) {
        return { ok: false, reason: 'Batch modify actions cannot include builder fees' };
      }
      if (opts.closeOnly && !action.modifies.every(item => isRecord(item) && isReduceOnlyTrue(item.order))) {
        return { ok: false, reason: 'Close-Only mode permits reduceOnly batchModify only' };
      }
      return { ok: true };
    }
    case 'updateIsolatedMargin': {
      if (typeof action.ntli !== 'number' || !Number.isSafeInteger(action.ntli) || action.ntli === 0) {
        return { ok: false, reason: 'Malformed isolated margin adjustment' };
      }
      if (opts.closeOnly && action.ntli < 0) {
        return { ok: false, reason: 'Close-Only mode blocks margin removal from open positions' };
      }
      return { ok: true };
    }
    case 'updateLeverage': {
      if (opts.closeOnly) {
        return { ok: false, reason: 'Close-Only mode blocks leverage updates' };
      }
      if (typeof action.leverage !== 'number' || !Number.isSafeInteger(action.leverage) || action.leverage < 1) {
        return { ok: false, reason: 'Malformed leverage payload' };
      }
      return { ok: true };
    }
    case 'cancel':
    case 'cancelByCloid': {
      if (!Array.isArray(action.cancels) || action.cancels.length === 0) {
        return { ok: false, reason: 'Malformed cancel payload' };
      }
      return { ok: true };
    }
    case 'scheduleCancel':
      return { ok: true };
    default:
      return { ok: false, reason: 'Unsupported L1 action' };
  }
}

/**
 * Validates Hyperliquid User-Signed EIP-712 actions (`usdClassTransfer`, `withdraw3`, `spotSend`, `approveBuilderFee`).
 * Always rejects caller-supplied `approveAgent` payloads because agent keys are managed exclusively inside Vault.
 */
export function validatePerpsUserAction(
  action: unknown,
  opts: { network: HyperliquidNetwork; closeOnly: boolean; allowedBuilder?: Address; maxBuilderFeeBps: number }
): SignValidationResult {
  if (!isRecord(action) || typeof action.type !== 'string') {
    return { ok: false, reason: 'Invalid user action payload' };
  }
  if (action.type === 'approveAgent') {
    return { ok: false, reason: 'approveAgent must be created and signed exclusively inside Vault' };
  }
  if (!ALLOWED_USER_ACTIONS.has(action.type)) {
    return { ok: false, reason: `Unsupported user action type: ${action.type}` };
  }
  try {
    resolveHyperliquidUserChain(opts.network, action);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'Invalid Hyperliquid chain metadata' };
  }

  switch (action.type) {
    case 'usdClassTransfer': {
      if (typeof action.toPerp !== 'boolean' || !isNonEmptyPositiveDecimal(action.amount)) {
        return { ok: false, reason: 'Malformed usdClassTransfer payload' };
      }
      return { ok: true };
    }
    case 'withdraw3': {
      if (
        typeof action.destination !== 'string' ||
        !EVM_ADDRESS.test(action.destination) ||
        !isNonEmptyPositiveDecimal(action.amount)
      ) {
        return { ok: false, reason: 'Malformed withdraw3 payload' };
      }
      return { ok: true };
    }
    case 'spotSend': {
      if (
        typeof action.destination !== 'string' ||
        !EVM_ADDRESS.test(action.destination) ||
        typeof action.token !== 'string' ||
        !/^USDC(?::0x[0-9a-fA-F]+)?$/.test(action.token) ||
        !isNonEmptyPositiveDecimal(action.amount)
      ) {
        return { ok: false, reason: 'Malformed spotSend payload' };
      }
      return { ok: true };
    }
    case 'approveBuilderFee': {
      if (opts.closeOnly) {
        return { ok: false, reason: 'Close-Only mode blocks builder fee approvals' };
      }
      if (typeof action.builder !== 'string' || !EVM_ADDRESS.test(action.builder)) {
        return { ok: false, reason: 'Malformed builder address' };
      }
      if (!opts.allowedBuilder || lower(action.builder) !== lower(opts.allowedBuilder)) {
        return { ok: false, reason: 'Builder address does not match remote config' };
      }
      if (!Number.isSafeInteger(opts.maxBuilderFeeBps) || opts.maxBuilderFeeBps < 0) {
        return { ok: false, reason: 'Invalid configured maxBuilderFeeBps' };
      }
      const hundredthsBps = parseFeeRateHundredthsBps(action.maxFeeRate);
      if (hundredthsBps === null || hundredthsBps > BigInt(opts.maxBuilderFeeBps) * 100n) {
        return { ok: false, reason: 'Builder fee exceeds configured maxBuilderFeeBps' };
      }
      return { ok: true };
    }
    default:
      return { ok: false, reason: 'Unsupported user action' };
  }
}

export type PerpsEvmRefusal =
  | 'request'
  | 'op'
  | 'chain-id'
  | 'nonce'
  | 'calls'
  | 'call-to'
  | 'call-data'
  | 'call-value'
  | 'batch-nonce'
  | 'salt'
  | 'deadline'
  | 'close-only'
  | 'approve'
  | 'cctp-burn'
  | 'cctp-hook'
  | 'relay-fee';

export class PerpsSignRuleError extends Error {
  constructor(
    readonly reason: PerpsEvmRefusal,
    detail?: string
  ) {
    super(detail ? `Perps EVM signature refused (${reason}): ${detail}` : `Perps EVM signature refused: ${reason}`);
    this.name = 'PerpsSignRuleError';
  }
}

export interface PerpsBurnerEvmWithdrawTarget {
  /** Destination CCTP domain of the executor chain (e.g. Arc/Ethereum). Falls back to `midenDomain` if omitted. */
  executorDomain?: number;
  midenDomain: number;
  executor: Address;
  handler: Address;
  xReserve: Address;
  usdc: Address;
  expectedMidenRecipient?: Hex;
}

export interface PerpsBurnerEvmSignContext {
  burnerAddress: Address;
  cctpConfig: PerpsCctpFundingConfig;
  relayConfig: RelayConfig;
  nowSeconds: number;
  closeOnly: boolean;
  withdrawTarget?: PerpsBurnerEvmWithdrawTarget;
}

export type PerpsBurnerEvmSignPlan =
  | { op: 'authorization'; digest: Hex; authorization: { address: Address; chainId: number; nonce: number } }
  | { op: 'batch'; digest: Hex };

function parseAddress(value: unknown, reason: PerpsEvmRefusal): Address {
  if (typeof value !== 'string' || !EVM_ADDRESS.test(value)) throw new PerpsSignRuleError(reason);
  return lower(value) as Address;
}

function parseUint256(value: unknown, reason: PerpsEvmRefusal): bigint {
  if (typeof value !== 'string' || !DECIMAL_UINT.test(value)) throw new PerpsSignRuleError(reason);
  const parsed = BigInt(value);
  if (parsed >= UINT256_LIMIT) throw new PerpsSignRuleError(reason);
  return parsed;
}

interface DecodedHookFrame {
  name: string;
  version: number;
  payload: Hex;
}

function decodeComposableHookFrames(hookData: Hex): DecodedHookFrame[] {
  const bytesHex = hookData.slice(2);
  if (bytesHex.length === 0 || bytesHex.length % 2 !== 0) return [];
  const raw = Buffer.from(bytesHex, 'hex');
  const frames: DecodedHookFrame[] = [];
  let offset = 0;
  while (offset + 32 <= raw.length) {
    const name = hexToString(`0x${raw.subarray(offset, offset + 24).toString('hex')}`, { size: 24 }).replace(
      /\0+$/,
      ''
    );
    const version = raw.readUInt32BE(offset + 24);
    const payloadLen = raw.readUInt32BE(offset + 28);
    const payloadEnd = offset + 32 + payloadLen;
    if (payloadEnd > raw.length) throw new PerpsSignRuleError('cctp-hook', 'truncated frame');
    frames.push({
      name,
      version,
      payload: `0x${raw.subarray(offset + 32, payloadEnd).toString('hex')}` as Hex
    });
    offset = payloadEnd;
  }
  if (offset !== raw.length) throw new PerpsSignRuleError('cctp-hook', 'trailing bytes');
  return frames;
}

function validateApproveCall(call: BatchCall, usdc: Address, messenger: Address): void {
  if (call.to !== lower(usdc) || call.value !== 0n) {
    throw new PerpsSignRuleError('approve', 'call 0 must target Arbitrum USDC with zero value');
  }
  try {
    const decoded = decodeFunctionData({ abi: ERC20_APPROVE_ABI, data: call.data });
    if (decoded.functionName !== 'approve') throw new PerpsSignRuleError('approve');
    const [spender, amount] = decoded.args;
    if (lower(spender) !== lower(messenger) || amount <= 0n) {
      throw new PerpsSignRuleError('approve', 'spender or allowance invalid');
    }
  } catch (err) {
    if (err instanceof PerpsSignRuleError) throw err;
    throw new PerpsSignRuleError('approve', 'not an ERC20 approve');
  }
}

function validateDepositHook(hookData: Hex, burnerAddress: Address): void {
  if (hookData === '0x' || hookData.length < 42) {
    throw new PerpsSignRuleError('cctp-hook', 'missing HyperCore deposit hook');
  }
  const frames = decodeComposableHookFrames(hookData);
  if (frames.length !== 1) {
    throw new PerpsSignRuleError('cctp-hook', 'deposit hook must contain exactly one frame');
  }
  const [frame] = frames;
  if (!frame || frame.name !== 'hypercore-deposit' || frame.version !== CCTP_HOOK_VERSION) {
    throw new PerpsSignRuleError('cctp-hook', 'invalid HyperCore deposit hook frame');
  }
  if (frame.payload.length !== 66) {
    throw new PerpsSignRuleError('cctp-hook', 'deposit hook payload must be an ABI-encoded address');
  }
  let decodedAddr: Address;
  try {
    [decodedAddr] = decodeAbiParameters([{ type: 'address' }], frame.payload);
  } catch {
    throw new PerpsSignRuleError('cctp-hook', 'undecodable deposit hook address');
  }
  if (lower(decodedAddr) !== lower(burnerAddress)) {
    throw new PerpsSignRuleError('cctp-hook', 'deposit hook burner address mismatch');
  }
}

function validateWithdrawHook(hookData: Hex, burnerAddress: Address, target: PerpsBurnerEvmWithdrawTarget): void {
  const frames = decodeComposableHookFrames(hookData);
  let execFrame: DecodedHookFrame;
  if (frames.length === 1) {
    execFrame = frames[0]!;
  } else if (frames.length === 2) {
    const [forwardFrame, secondFrame] = frames;
    if (
      !forwardFrame ||
      forwardFrame.name !== CCTP_FORWARD_HOOK_NAME ||
      forwardFrame.version !== CCTP_HOOK_VERSION ||
      forwardFrame.payload !== '0x'
    ) {
      throw new PerpsSignRuleError('cctp-hook', 'invalid forward hook frame');
    }
    execFrame = secondFrame!;
  } else {
    throw new PerpsSignRuleError('cctp-hook', 'unexpected withdraw hook frame count');
  }

  if (execFrame.name !== CCTP_EXECUTOR_HOOK_NAME || execFrame.version !== CCTP_HOOK_VERSION) {
    throw new PerpsSignRuleError('cctp-hook', 'missing executor hook frame');
  }
  try {
    const [payloadVersion, recoveryAddress, handler, handlerData] = decodeAbiParameters(
      [{ type: 'uint8' }, { type: 'bytes32' }, { type: 'address' }, { type: 'bytes' }],
      execFrame.payload
    );
    if (
      payloadVersion !== CCTP_EXECUTOR_PAYLOAD_VERSION ||
      lower(recoveryAddress) !== addressToBytes32Lower(burnerAddress) ||
      lower(handler) !== lower(target.handler)
    ) {
      throw new PerpsSignRuleError('cctp-hook', 'executor payload mismatch');
    }
    const [xReserveTarget, approvalTarget, depositCalldata, amountIndices] = decodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'bytes' }, { type: 'uint256[]' }],
      handlerData
    );
    if (
      lower(xReserveTarget) !== lower(target.xReserve) ||
      lower(approvalTarget) !== lower(target.xReserve) ||
      amountIndices.length !== 1 ||
      amountIndices[0] !== 4n
    ) {
      throw new PerpsSignRuleError('cctp-hook', 'invalid xReserve handler data');
    }
    const decoded = decodeFunctionData({ abi: XRESERVE_ABI, data: depositCalldata });
    if (decoded.functionName !== 'depositToRemote') {
      throw new PerpsSignRuleError('cctp-hook', 'invalid xReserve deposit calldata');
    }
    const [value, remoteDomain, remoteRecipient, localToken, maxFee, depositHookData] = decoded.args;
    if (value !== 0n) {
      throw new PerpsSignRuleError('cctp-hook', 'invalid xReserve deposit value');
    }
    if (remoteDomain !== target.midenDomain) {
      throw new PerpsSignRuleError('cctp-hook', 'wrong Miden remote domain');
    }
    if (lower(localToken) !== lower(target.usdc)) {
      throw new PerpsSignRuleError('cctp-hook', 'wrong xReserve local token');
    }
    if (maxFee !== USDCX_DEPOSIT_MAX_FEE) {
      throw new PerpsSignRuleError('cctp-hook', 'invalid xReserve maxFee');
    }
    if (lower(depositHookData) !== lower(USDCX_DEPOSIT_HOOK_DATA)) {
      throw new PerpsSignRuleError('cctp-hook', 'invalid xReserve deposit hookData');
    }
    if (
      /^0x0{64}$/i.test(remoteRecipient) ||
      (target.expectedMidenRecipient && lower(remoteRecipient) !== lower(target.expectedMidenRecipient))
    ) {
      throw new PerpsSignRuleError('cctp-hook', 'wrong Miden recipient');
    }
  } catch (err) {
    if (err instanceof PerpsSignRuleError) throw err;
    throw new PerpsSignRuleError('cctp-hook', 'undecodable withdraw hook');
  }
}

function validateBurnCall(call: BatchCall, ctx: PerpsBurnerEvmSignContext): void {
  const messenger = lower(ctx.cctpConfig.tokenMessengerWithFees);
  if (call.to !== messenger || call.value !== 0n) {
    throw new PerpsSignRuleError('cctp-burn', 'call 1 must target TokenMessengerWithFees');
  }
  let decoded;
  try {
    decoded = decodeFunctionData({ abi: TOKEN_MESSENGER_WITH_FEES_ABI, data: call.data });
  } catch {
    throw new PerpsSignRuleError('cctp-burn', 'not depositForBurnWithHookAndFees');
  }
  if (decoded.functionName !== 'depositForBurnWithHookAndFees') throw new PerpsSignRuleError('cctp-burn');
  const [amount, destinationDomain, mintRecipient, burnToken, destinationCaller, hookData, claim] = decoded.args;
  if (amount <= 0n || lower(burnToken) !== lower(ctx.cctpConfig.usdc)) {
    throw new PerpsSignRuleError('cctp-burn', 'invalid burn amount or token');
  }
  if (lower(claim.refundAddress) !== lower(ctx.burnerAddress)) {
    throw new PerpsSignRuleError('cctp-burn', 'refundAddress must equal burner');
  }

  if (destinationDomain === ctx.cctpConfig.hyperEvmDomain) {
    if (ctx.closeOnly) throw new PerpsSignRuleError('close-only', 'Close-Only mode blocks HyperCore CCTP deposits');
    const expectedForwarder = addressToBytes32Lower(ctx.cctpConfig.cctpForwarder);
    if (lower(mintRecipient) !== expectedForwarder || lower(destinationCaller) !== expectedForwarder) {
      throw new PerpsSignRuleError('cctp-burn', 'mintRecipient/destinationCaller must match cctpForwarder');
    }
    validateDepositHook(hookData, ctx.burnerAddress);
    return;
  }

  const expectedExecDomain = ctx.withdrawTarget?.executorDomain ?? ctx.withdrawTarget?.midenDomain;
  if (ctx.withdrawTarget && destinationDomain === expectedExecDomain) {
    const expectedExecutor = addressToBytes32Lower(ctx.withdrawTarget.executor);
    if (lower(mintRecipient) !== expectedExecutor || lower(destinationCaller) !== expectedExecutor) {
      throw new PerpsSignRuleError('cctp-burn', 'mintRecipient/destinationCaller must match Arc executor');
    }
    validateWithdrawHook(hookData, ctx.burnerAddress, ctx.withdrawTarget);
    return;
  }

  throw new PerpsSignRuleError('cctp-burn', `disallowed destinationDomain ${destinationDomain}`);
}

function validateFeeCall(call: BatchCall, ctx: PerpsBurnerEvmSignContext): void {
  const fee = readFeeCall(call);
  const expectedRecipient = lower(ctx.relayConfig.feeRecipient ?? ctx.relayConfig.executor);
  const maxFee = BigInt(ctx.relayConfig.maxFee.l2);
  if (!fee || lower(fee.token) !== lower(ctx.cctpConfig.usdc) || lower(fee.recipient) !== expectedRecipient) {
    throw new PerpsSignRuleError('relay-fee', 'unexpected fee token or recipient');
  }
  if (fee.amount > maxFee) {
    throw new PerpsSignRuleError('relay-fee', 'fee exceeds maxFee.l2');
  }
}

/**
 * Validates and plans an Arbitrum Calibur EIP-7702 authorization or 2/3-call CCTP batch
 * signed by a burner EVM key inside Vault, preventing arbitrary call/blind-digest signing.
 */
export function planPerpsBurnerEvmSignature(request: unknown, ctx: PerpsBurnerEvmSignContext): PerpsBurnerEvmSignPlan {
  if (!isRecord(request)) throw new PerpsSignRuleError('request');
  const burnerAddress = parseAddress(ctx.burnerAddress, 'call-to');
  const chainId = request.chainId;
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId !== ctx.cctpConfig.chainId) {
    throw new PerpsSignRuleError('chain-id');
  }

  if (request.op === 'authorization') {
    if (typeof request.nonce !== 'number' || !Number.isSafeInteger(request.nonce) || request.nonce < 0) {
      throw new PerpsSignRuleError('nonce');
    }
    const authorization = { address: ctx.relayConfig.calibur.address, chainId, nonce: request.nonce };
    return { op: 'authorization', digest: hashAuthorization(authorization), authorization };
  }

  if (request.op !== 'batch') throw new PerpsSignRuleError('op');
  if (!Array.isArray(request.calls) || request.calls.length < 2 || request.calls.length > 3) {
    throw new PerpsSignRuleError('calls');
  }
  const calls: BatchCall[] = request.calls.map(raw => {
    if (!isRecord(raw)) throw new PerpsSignRuleError('calls');
    const to = parseAddress(raw.to, 'call-to');
    if (to === zeroAddress || to === burnerAddress) throw new PerpsSignRuleError('call-to');
    const data = raw.data;
    if (typeof data !== 'string' || !EVEN_HEX.test(data) || (data.length - 2) / 2 > MAX_CALLDATA_BYTES) {
      throw new PerpsSignRuleError('call-data');
    }
    return { to, value: parseUint256(raw.value, 'call-value'), data: lower(data) as Hex };
  });

  validateApproveCall(calls[0]!, ctx.cctpConfig.usdc, ctx.cctpConfig.tokenMessengerWithFees);
  validateBurnCall(calls[1]!, ctx);
  if (calls.length === 3) validateFeeCall(calls[2]!, ctx);

  const batchNonce = parseUint256(request.batchNonce, 'batch-nonce');
  if (!isRelayNonce(batchNonce)) throw new PerpsSignRuleError('batch-nonce');

  const saltRaw = request.salt;
  if (
    typeof saltRaw !== 'string' ||
    !BYTES32.test(saltRaw) ||
    lower(saltRaw).slice(-40) !== lower(ctx.relayConfig.calibur.address).slice(2)
  ) {
    throw new PerpsSignRuleError('salt');
  }

  const dl = request.deadline;
  if (
    typeof dl !== 'number' ||
    !Number.isSafeInteger(dl) ||
    dl <= ctx.nowSeconds ||
    dl > ctx.nowSeconds + MAX_DEADLINE_SECONDS
  ) {
    throw new PerpsSignRuleError('deadline');
  }

  return {
    op: 'batch',
    digest: batchDigest(
      ctx.relayConfig.calibur,
      {
        chainId,
        evmAddress: burnerAddress,
        executor: ctx.relayConfig.executor,
        batchNonce,
        salt: lower(saltRaw) as Hex,
        deadline: BigInt(dl)
      },
      calls
    )
  };
}
