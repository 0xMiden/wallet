// The recovery calls that the relayer pays for in `deduct` mode, with no fee call in the batch.
//
// This is the one file of the Worker that knows a contract other than Calibur: The Compact. When Epoch refuses a
// deposit that the relay sent, the tokens stay in a lock of The Compact, and the sponsor of that lock is the relay
// address. The address then usually holds no token, so it can never pay a fee for the calls that release the lock. A
// general rule cannot find such a batch, because only the call and the lock show that the batch is a recovery.
//
// `checkRecoveryCall` checks the call before any chain read. `recoveryEvidenceData` and `recoveryShown` give the read
// that proves the lock (`readRelay` in chain.ts sends it). The Sender limits the number of these relays (sender.ts).
import {
  decodeFunctionData,
  decodeFunctionResult,
  encodeFunctionData,
  numberToHex,
  parseAbi,
  toFunctionSelector
} from 'viem';

import type { ChainConfig } from './config';
import { ApiError, invalidRequest } from './errors';
import type { Hex } from './parse';
import { isFeeToken } from './pricing';
import { isRelayNonce, type BatchCall } from '../../../src/lib/evm-relay/batch';

/** The Compact. It has the same address on every chain. */
export const THE_COMPACT: Hex = '0x00000000000000171ede64904551eedf3c6c9788';

/** The calls that the relayer pays for. No other function of The Compact is in this list. */
export const RECOVERY_ABI = parseAbi([
  'function register(bytes32 claimHash, bytes32 typehash)',
  'function enableForcedWithdrawal(uint256 id)',
  'function disableForcedWithdrawal(uint256 id)',
  'function forcedWithdrawal(uint256 id, address recipient, uint256 amount)'
]);

const EVIDENCE_ABI = parseAbi([
  'function balanceOf(address owner, uint256 id) view returns (uint256)',
  'function getForcedWithdrawalStatus(address account, uint256 id) view returns (uint8 status, uint256 availableAt)'
]);

/** The low 160 bits of a lock id are the token of the lock. The zero address is the native coin. */
const TOKEN_MASK = (1n << 160n) - 1n;
/** The `ForcedWithdrawalStatus` of a lock with no forced withdrawal. */
const STATUS_DISABLED = 0;

/**
 * What the chain must show before the relayer pays. `balance`: the address has a balance in the lock.
 * `forced_withdrawal`: the forced withdrawal of the lock is on. The balance can be 0 there: the status stays on after a
 * finished withdrawal and stops new deposits, so the user must be able to turn it off.
 */
export type RecoveryEvidence = 'balance' | 'forced_withdrawal';

/** A recovery call that passed the checks of the call. The relayer pays only when the chain shows the evidence. */
export interface RecoveryCheck {
  lockId: bigint;
  evidence: RecoveryEvidence;
}

export const recoveryNotSponsored = (message: string): ApiError => new ApiError(400, 'recovery_not_sponsored', message);

const RECOVERY_SELECTORS: readonly Hex[] = RECOVERY_ABI.map(item => toFunctionSelector(item));

/** True when the target rule and the call rule of the chain let each recovery call pass. */
export function takesRecovery({ allowedTargets, allowedCalls }: ChainConfig): boolean {
  if (allowedTargets !== null && !allowedTargets.includes(THE_COMPACT)) return false;
  if (allowedCalls === null) return true;
  return RECOVERY_SELECTORS.every(selector =>
    allowedCalls.some(rule => rule.selector === selector && rule.targets.includes(THE_COMPACT))
  );
}

function decodedCall(data: Hex) {
  try {
    return decodeFunctionData({ abi: RECOVERY_ABI, data });
  } catch {
    throw recoveryNotSponsored('The call is not a recovery call.');
  }
}

/**
 * The evidence that the calldata needs. The decoder of viem ignores extra bytes and the high bytes of an address, so
 * each call is encoded again from its checked values and must give the same bytes.
 */
function evidenceOf(data: Hex, evmAddress: Hex, lockId: bigint): RecoveryEvidence {
  const call = decodedCall(data);
  let expected: Hex;
  let evidence: RecoveryEvidence;
  switch (call.functionName) {
    case 'register':
      expected = encodeFunctionData({ abi: RECOVERY_ABI, functionName: 'register', args: call.args });
      evidence = 'balance';
      break;
    case 'enableForcedWithdrawal':
      expected = encodeFunctionData({ abi: RECOVERY_ABI, functionName: 'enableForcedWithdrawal', args: [lockId] });
      evidence = 'balance';
      break;
    case 'disableForcedWithdrawal':
      expected = encodeFunctionData({ abi: RECOVERY_ABI, functionName: 'disableForcedWithdrawal', args: [lockId] });
      evidence = 'forced_withdrawal';
      break;
    case 'forcedWithdrawal': {
      const [, , amount] = call.args;
      if (amount === 0n) throw recoveryNotSponsored('The recovery amount must be above 0.');
      expected = encodeFunctionData({
        abi: RECOVERY_ABI,
        functionName: 'forcedWithdrawal',
        args: [lockId, evmAddress, amount]
      });
      evidence = 'balance';
      break;
    }
  }
  if (data.toLowerCase() !== expected.toLowerCase()) {
    throw recoveryNotSponsored('The calldata of the recovery call does not match the lock and evmAddress.');
  }
  return evidence;
}

/** Check a batch that claims to be a recovery of `lockId`. It reads no chain. */
export function checkRecoveryCall(
  chain: ChainConfig,
  batch: { evmAddress: Hex; batchNonce: bigint; calls: readonly BatchCall[]; hasQuote: boolean },
  lockId: bigint
): RecoveryCheck {
  if (batch.hasQuote) throw invalidRequest('A recovery batch must not have a quote.');
  if (!isRelayNonce(batch.batchNonce)) throw invalidRequest('A recovery batch must use the relay nonce key.');
  const [call, ...others] = batch.calls;
  if (call === undefined || others.length > 0) throw recoveryNotSponsored('A recovery batch must have one call.');
  if (call.to.toLowerCase() !== THE_COMPACT || call.value !== 0n) {
    throw recoveryNotSponsored('The call is not a recovery call.');
  }
  const evidence = evidenceOf(call.data, batch.evmAddress, lockId);
  // A lock of a worthless token must not get free gas.
  if (!isFeeToken(chain, numberToHex(lockId & TOKEN_MASK, { size: 20 }))) {
    throw recoveryNotSponsored('The relayer does not pay for a lock of this token.');
  }
  return { lockId, evidence };
}

/** The calldata of the read on The Compact that shows the evidence. */
export function recoveryEvidenceData({ lockId, evidence }: RecoveryCheck, evmAddress: Hex): Hex {
  const args: readonly [Hex, bigint] = [evmAddress, lockId];
  switch (evidence) {
    case 'balance':
      return encodeFunctionData({ abi: EVIDENCE_ABI, functionName: 'balanceOf', args });
    case 'forced_withdrawal':
      return encodeFunctionData({ abi: EVIDENCE_ABI, functionName: 'getForcedWithdrawalStatus', args });
  }
}

/**
 * True when the result of the read shows the evidence. An empty result comes from a chain without The Compact and shows
 * nothing. Throws when the result does not decode.
 */
export function recoveryShown({ evidence }: RecoveryCheck, result: Hex): boolean {
  if (result === '0x') return false;
  switch (evidence) {
    case 'balance':
      return decodeFunctionResult({ abi: EVIDENCE_ABI, functionName: 'balanceOf', data: result }) > 0n;
    case 'forced_withdrawal': {
      const [status] = decodeFunctionResult({
        abi: EVIDENCE_ABI,
        functionName: 'getForcedWithdrawalStatus',
        data: result
      });
      return status !== STATUS_DISABLED;
    }
  }
}
