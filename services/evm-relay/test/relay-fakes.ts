// Shared helpers of the public route tests: the account of a wallet that signs a batch, the batch, the request bodies
// and the requests. A suite that uses a signed body must set `Date.now` to NOW_MS, because the bodies have a deadline.
import { expect } from '@jest/globals';
import { encodeFunctionData, erc20Abi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  CALIBUR_ADDRESS,
  CALIBUR_PIN,
  FEE_RECIPIENT,
  NATIVE,
  TARGET,
  TEST_EXECUTOR,
  USDC,
  bodyOf,
  send,
  type Harness
} from './harness';
import {
  batchNonceOf,
  batchTypedData,
  buildFeeCall,
  readFeeCall,
  type BatchCall,
  type BatchEnvelope
} from '../../../src/lib/evm-relay/batch';
import type { Hex } from '../src/config';
import { signFeeQuote } from '../src/fee-quote-proof';
import type { SubmitJob } from '../src/sender';

export const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;
export const OPERATOR = 'operator@miden.team';
export const CALLER = { 'CF-Connecting-IP': '203.0.113.7' };

const USER = privateKeyToAccount(`0x${'22'.repeat(32)}`);
/** The address of the wallet that signs the batches. */
export const EVM: Hex = `0x${USER.address.slice(2).toLowerCase()}`;
const SALT: Hex = `0x${'00'.repeat(12)}${CALIBUR_ADDRESS.slice(2)}`;

/** The batch of the tests: an approve of USDC, then a call to the bridge. TEST_TARGETS allows both calls. */
export const CALLS: readonly BatchCall[] = [
  {
    to: USDC,
    value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [TARGET, 2_000_000n] })
  },
  { to: TARGET, value: 0n, data: '0xcafe0001deadbeef' }
];
/** A native fee call. Its `to` is the fee recipient, which no target list names. */
const NATIVE_FEE = buildFeeCall({ token: NATIVE, recipient: FEE_RECIPIENT, amount: 253_000_000_000_000n });

/** A relay as the relay route gives it to the Sender of chain 8453. */
export const SUBMIT_JOB: SubmitJob = {
  id: `0x${'01'.repeat(32)}`,
  chainId: 8453,
  evmAddress: EVM,
  data: '0xdeadbeef',
  gas: 240_000n,
  maxFeePerGas: 2_100_000_000n,
  maxPriorityFeePerGas: 100_000_000n,
  authorization: null,
  deadline: NOW_S + 600,
  chainNonce: 5
};

export const UNSUPPORTED = { error: 'unsupported_chain', message: 'The chain is not supported.' };
export const SERVICE_UNAVAILABLE = { error: 'service_unavailable', message: 'The service is not available.' };

export function wire(calls: readonly BatchCall[]): Record<string, string>[] {
  return calls.map(call => ({ to: call.to, value: call.value.toString(), data: call.data }));
}

/** A relay body with no fee quote, signed over `calls`. */
export async function relayBody(calls: readonly BatchCall[] = CALLS, chainId = 8453): Promise<Record<string, unknown>> {
  const envelope: BatchEnvelope = {
    chainId,
    evmAddress: EVM,
    executor: TEST_EXECUTOR,
    batchNonce: batchNonceOf(7n),
    salt: SALT,
    deadline: BigInt(NOW_S + 600)
  };
  const signature = await USER.signTypedData(batchTypedData(CALIBUR_PIN, envelope, [...calls]));
  return {
    chainId,
    evmAddress: EVM,
    calls: wire(calls),
    batchNonce: envelope.batchNonce.toString(),
    salt: SALT,
    deadline: NOW_S + 600,
    signature
  };
}

/** A deduct relay body for chain 8453: `calls`, a native fee call last, and a quote of that fee that the Worker signed. */
export async function deductBody(
  harness: Harness,
  calls: readonly BatchCall[] = CALLS
): Promise<Record<string, unknown>> {
  const body = await relayBody([...calls, NATIVE_FEE]);
  const fee = readFeeCall(NATIVE_FEE);
  if (fee === null) throw new Error('The batch needs a fee call');
  const gas = 200_000n;
  const validUntil = NOW_S + 120;
  const terms = { chainId: 8453, evmAddress: EVM, batchNonce: batchNonceOf(7n), ...fee, gas, validUntil };
  return {
    ...body,
    quote: { gas: gas.toString(), validUntil, signature: await signFeeQuote(harness.env, terms) }
  };
}

export function quoteBody(chainId = 8453): Record<string, unknown> {
  return { chainId, evmAddress: EVM, calls: wire(CALLS), feeToken: USDC };
}

export function post(harness: Harness, path: string, body: unknown): Promise<Response> {
  return send(harness, path, { method: 'POST', body: JSON.stringify(body), headers: CALLER });
}

export function accountOf(harness: Harness, chainId = 8453): Promise<Response> {
  return send(harness, `/v1/account?chainId=${chainId}&address=${EVM}`, { headers: CALLER });
}

/** Check the status and the full JSON body of a response. */
export async function expectBody(response: Response, status: number, body: Record<string, unknown>): Promise<void> {
  expect(response.status).toBe(status);
  await expect(bodyOf(response)).resolves.toEqual(body);
}
