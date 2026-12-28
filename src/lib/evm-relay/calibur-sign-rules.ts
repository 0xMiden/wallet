import { zeroAddress, type Address, type Hex } from 'viem';
import { hashAuthorization } from 'viem/utils';

import { batchDigest, type BatchCall } from 'lib/evm-relay/batch';
import type { RelayChainConfig } from 'lib/remote-config/schema';
import { isRecord } from 'lib/update/guards';

/** Refusal codes produced by the shared Calibur authorization/batch planner. */
export type CaliburSignRefusal =
  | 'request'
  | 'op'
  | 'chain-id'
  | 'nonce'
  | 'calls'
  | 'call'
  | 'call-to'
  | 'call-value'
  | 'call-data'
  | 'batch-nonce'
  | 'batch-nonce-key'
  | 'salt'
  | 'deadline'
  | 'evm-address';

/** Digest plan returned by {@link planCaliburSignature}. */
export type CaliburSignPlan =
  | { op: 'authorization'; digest: Hex; authorization: { address: Address; chainId: number; nonce: number } }
  | { op: 'batch'; digest: Hex };

/** Trusted backend/vault context for signing an EIP-7702 authorization or Calibur batch. */
export interface CaliburSignContext {
  evmAddress: string;
  chain: RelayChainConfig;
  nowSeconds: number;
}

/** Policy parameters distinguishing Relay and Shield Calibur signing modes. */
export interface CaliburSignRules {
  maxCalls: number;
  maxCallDataBytes: number;
  maxDeadlineSeconds: number;
  allowBigIntUint256: boolean;
  isAllowedBatchNonce: (batchNonce: bigint) => boolean;
  validateCall?: (call: BatchCall, context: { evmAddress: Address; caliburAddress: Address }) => void;
  refuse: (code: CaliburSignRefusal, message: string) => never;
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const EVEN_HEX = /^0x(?:[0-9a-fA-F]{2})*$/;
// A decimal with no sign and no leading zero. 2^256 has 78 digits.
const DECIMAL_UINT = /^(0|[1-9][0-9]{0,77})$/;
const UINT256_LIMIT = 1n << 256n;

const AUTHORIZATION_KEYS = ['op', 'chainId', 'nonce'];
const BATCH_KEYS = ['op', 'chainId', 'calls', 'batchNonce', 'salt', 'deadline'];
const CALL_KEYS = ['to', 'value', 'data'];

/** True when `value` is a strictly positive safe integer (valid EVM chain ID). */
export function positiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Validates that `value` is a plain record with the exact expected own keys. */
function exactRecord(
  value: unknown,
  keys: readonly string[],
  code: CaliburSignRefusal,
  refuse: CaliburSignRules['refuse'],
  message: string
): Record<string, unknown> {
  if (!isRecord(value)) refuse(code, message);
  const own = Object.keys(value);
  if (own.length !== keys.length || !keys.every(key => own.includes(key))) refuse(code, message);
  return value;
}

function parseEvmAddress(value: unknown, code: CaliburSignRefusal, refuse: CaliburSignRules['refuse']): Address {
  if (typeof value !== 'string' || !EVM_ADDRESS.test(value)) refuse(code, 'Invalid EVM address');
  return `0x${value.slice(2).toLowerCase()}`;
}

function parseUint256(
  value: unknown,
  code: CaliburSignRefusal,
  allowBigInt: boolean,
  refuse: CaliburSignRules['refuse']
): bigint {
  if (allowBigInt && typeof value === 'bigint') {
    if (value < 0n || value >= UINT256_LIMIT) refuse(code, 'uint256 out of range');
    return value;
  }
  if (typeof value === 'string' && DECIMAL_UINT.test(value)) {
    const parsed = BigInt(value);
    if (parsed >= UINT256_LIMIT) refuse(code, 'uint256 out of range');
    return parsed;
  }
  refuse(code, 'Expected uint256');
}

function checkedChainId(value: unknown, chain: RelayChainConfig, refuse: CaliburSignRules['refuse']): number {
  if (!positiveSafeInteger(value) || value !== chain.chainId) refuse('chain-id', 'Chain ID mismatch');
  return value;
}

function parseCaliburSalt(value: unknown, caliburAddress: Address, refuse: CaliburSignRules['refuse']): Hex {
  if (typeof value !== 'string' || !BYTES32.test(value)) {
    refuse('salt', 'Salt does not match pinned Calibur implementation');
  }
  const salt: Hex = `0x${value.slice(2).toLowerCase()}`;
  if (salt.slice(-40) !== caliburAddress.slice(2)) {
    refuse('salt', 'Salt does not match pinned Calibur implementation');
  }
  return salt;
}

function parseDeadline(
  value: unknown,
  nowSeconds: number,
  maxDeadlineSeconds: number,
  refuse: CaliburSignRules['refuse']
): bigint {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value <= nowSeconds ||
    value > nowSeconds + maxDeadlineSeconds
  ) {
    refuse('deadline', 'Deadline out of range');
  }
  return BigInt(value);
}

function parseBatchCalls(
  value: unknown,
  evmAddress: Address,
  caliburAddress: Address,
  rules: CaliburSignRules
): BatchCall[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > rules.maxCalls) {
    rules.refuse('calls', `Batch must contain 1 to ${rules.maxCalls} calls`);
  }
  return value.map(raw => {
    const call = exactRecord(raw, CALL_KEYS, 'call', rules.refuse, 'Malformed call item');
    const to = parseEvmAddress(call.to, 'call-to', rules.refuse);
    if (to === zeroAddress || to === evmAddress) {
      rules.refuse('call-to', 'Refused call target (zeroAddress or self-call)');
    }
    const data = call.data;
    if (typeof data !== 'string' || !EVEN_HEX.test(data) || (data.length - 2) / 2 > rules.maxCallDataBytes) {
      rules.refuse('call-data', 'Malformed call calldata');
    }
    const normalizedData: Hex = `0x${data.slice(2).toLowerCase()}`;
    const parsedCall: BatchCall = {
      to,
      value: parseUint256(call.value, 'call-value', rules.allowBigIntUint256, rules.refuse),
      data: normalizedData
    };
    rules.validateCall?.(parsedCall, { evmAddress, caliburAddress });
    return parsedCall;
  });
}

/**
 * Validates an EIP-7702 authorization or Calibur batch signing request and builds the digest from trusted context.
 * Enforces exact object shapes on the request and every call, positive safe integer chain IDs, and caller-supplied rules.
 */
export function planCaliburSignature(
  request: unknown,
  context: CaliburSignContext,
  rules: CaliburSignRules
): CaliburSignPlan {
  if (!isRecord(request)) rules.refuse('request', 'Malformed sign request');
  switch (request.op) {
    case 'authorization': {
      const fields = exactRecord(
        request,
        AUTHORIZATION_KEYS,
        'request',
        rules.refuse,
        'Malformed authorization request'
      );
      const chainId = checkedChainId(fields.chainId, context.chain, rules.refuse);
      const nonce = fields.nonce;
      if (typeof nonce !== 'number' || !Number.isSafeInteger(nonce) || nonce < 0) {
        rules.refuse('nonce', 'Invalid authorization nonce');
      }
      const authorization = { address: context.chain.calibur.address, chainId, nonce };
      return { op: 'authorization', digest: hashAuthorization(authorization), authorization };
    }
    case 'batch': {
      const fields = exactRecord(request, BATCH_KEYS, 'request', rules.refuse, 'Malformed batch request');
      const chainId = checkedChainId(fields.chainId, context.chain, rules.refuse);
      const { chain } = context;
      const evmAddress = parseEvmAddress(context.evmAddress, 'evm-address', rules.refuse);
      const caliburAddress = parseEvmAddress(chain.calibur.address, 'evm-address', rules.refuse);
      const calls = parseBatchCalls(fields.calls, evmAddress, caliburAddress, rules);
      const batchNonce = parseUint256(fields.batchNonce, 'batch-nonce', rules.allowBigIntUint256, rules.refuse);
      if (!rules.isAllowedBatchNonce(batchNonce)) {
        rules.refuse('batch-nonce-key', 'Unsupported Calibur nonce key');
      }
      const envelope = {
        chainId,
        evmAddress,
        executor: chain.executor,
        batchNonce,
        salt: parseCaliburSalt(fields.salt, caliburAddress, rules.refuse),
        deadline: parseDeadline(fields.deadline, context.nowSeconds, rules.maxDeadlineSeconds, rules.refuse)
      };
      return { op: 'batch', digest: batchDigest(chain.calibur, envelope, calls) };
    }
    default:
      rules.refuse('op', 'Unsupported signing op');
  }
}
