import { isRelayNonce } from 'lib/evm-relay/batch';
import {
  planCaliburSignature,
  positiveSafeInteger,
  type CaliburSignPlan,
  type CaliburSignRefusal
} from 'lib/evm-relay/calibur-sign-rules';
import type { RelayChainConfig } from 'lib/remote-config/schema';
import { isRecord } from 'lib/update/guards';

/**
 * The rules of the relay key. The relay key signs only two things, and this module builds the digest of each from
 * the backend's own config and the account:
 * - an EIP-7702 authorization that delegates the relay address to the pinned Calibur contract of the chain;
 * - a Calibur batch of 1 to 8 calls, with the configured executor, the relay nonce key and a near deadline. No call
 *   goes to the relay address itself.
 * The request comes from a less trusted realm, so each field is read as untrusted JSON. The request never gives a
 * digest, a delegate or an executor. This module has no I/O.
 */

/** The stable reason of a refused request. */
export type RelaySignRefusal =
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
  | 'relay-address';

export class RelaySignRuleError extends Error {
  constructor(readonly reason: RelaySignRefusal) {
    super(`Relay signature refused: ${reason}`);
    this.name = 'RelaySignRuleError';
  }
}

/** What the backend knows. No field comes from the request. */
export interface RelaySignContext {
  /** The account's relay address. It is the verifying contract of a batch. */
  relayAddress: string;
  chain: RelayChainConfig;
  /** Unix time in seconds. */
  nowSeconds: number;
}

/** The digest to sign. For an authorization, also the unsigned authorization. */
export type RelaySignPlan = CaliburSignPlan;

/** The longest time from now to a batch deadline. */
export const MAX_RELAY_DEADLINE_SECONDS = 24 * 60 * 60;
/** The most calls in one batch. The relay contract has the same limit. */
export const MAX_RELAY_CALLS = 8;
/** The longest calldata of one call. It bounds the work of a request; a bridge call is far shorter. */
export const MAX_RELAY_CALL_DATA_BYTES = 32 * 1024;

function mapRefusal(code: CaliburSignRefusal): RelaySignRefusal {
  return code === 'evm-address' ? 'relay-address' : code;
}

function refuseRelay(code: CaliburSignRefusal): never {
  throw new RelaySignRuleError(mapRefusal(code));
}

/**
 * The chain ID of a request, read before the caller looks up the chain's config. It is a positive safe integer;
 * `planRelaySignature` checks again that it is the chain of the config.
 */
export function relaySignChainId(request: unknown): number {
  const chainId = isRecord(request) ? request.chainId : undefined;
  if (!positiveSafeInteger(chainId)) throw new RelaySignRuleError('chain-id');
  return chainId;
}

/**
 * The digest that the relay key signs for `request`. Throws `RelaySignRuleError` when a rule refuses the request.
 * The delegate, the executor and the Calibur domain come from `context` only.
 */
export function planRelaySignature(request: unknown, context: RelaySignContext): RelaySignPlan {
  return planCaliburSignature(
    request,
    { evmAddress: context.relayAddress, chain: context.chain, nowSeconds: context.nowSeconds },
    {
      maxCalls: MAX_RELAY_CALLS,
      maxCallDataBytes: MAX_RELAY_CALL_DATA_BYTES,
      maxDeadlineSeconds: MAX_RELAY_DEADLINE_SECONDS,
      allowBigIntUint256: false,
      isAllowedBatchNonce: isRelayNonce,
      refuse: refuseRelay
    }
  );
}
