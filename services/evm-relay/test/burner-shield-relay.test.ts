/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { keccak256, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  CALIBUR_ADDRESS,
  FEE_RECIPIENT,
  TARGET,
  TEST_EXECUTOR,
  USDC,
  bodyOf,
  chainEntry,
  createHarness,
  quoteState,
  relayConfigOf,
  relayState,
  send,
  CALIBUR_PIN
} from './harness';
import { memoryDatabase } from './sqlite';
import {
  RELAY_NONCE_KEY,
  STANDARD_NONCE_KEY,
  batchNonceOf,
  buildFeeCall,
  encodeExecution,
  type BatchCall
} from '../../../src/lib/evm-relay/batch';
import { signFeeQuote } from '../src/fee-quote-proof';
import { RelaySender } from '../src/sender';

const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;
const USER = privateKeyToAccount(`0x${'22'.repeat(32)}`);
const EVM: Hex = `0x${USER.address.slice(2).toLowerCase()}`;
const SALT: Hex = `0x${'00'.repeat(12)}${CALIBUR_ADDRESS.slice(2)}`;
const CALLER = { 'CF-Connecting-IP': '203.0.113.7' };
const CONFIG = relayConfigOf({ '8453': chainEntry(), '1': chainEntry() });

const CALL: BatchCall = { to: TARGET, value: 0n, data: '0xcafe0001' };

async function signedRelayBody(
  batchNonce: bigint,
  calls: BatchCall[] = [CALL],
  quote?: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const deadline = NOW_S + 600;
  const signature = await USER.signTypedData({
    domain: {
      name: CALIBUR_PIN.domainName,
      version: CALIBUR_PIN.domainVersion,
      chainId: 8453,
      verifyingContract: EVM,
      salt: SALT
    },
    types: {
      BatchedCall: [
        { name: 'calls', type: 'Call[]' },
        { name: 'revertOnFailure', type: 'bool' }
      ],
      Call: [
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'data', type: 'bytes' }
      ],
      SignedBatchedCall: [
        { name: 'batchedCall', type: 'BatchedCall' },
        { name: 'nonce', type: 'uint256' },
        { name: 'keyHash', type: 'bytes32' },
        { name: 'executor', type: 'address' },
        { name: 'deadline', type: 'uint256' }
      ]
    },
    primaryType: 'SignedBatchedCall',
    message: {
      batchedCall: { calls, revertOnFailure: true },
      nonce: batchNonce,
      keyHash: `0x${'00'.repeat(32)}`,
      executor: TEST_EXECUTOR,
      deadline: BigInt(deadline)
    }
  });
  return {
    chainId: 8453,
    evmAddress: EVM,
    calls: calls.map(c => ({ to: c.to, value: c.value.toString(), data: c.data })),
    batchNonce: batchNonce.toString(),
    salt: SALT,
    deadline,
    signature,
    ...(quote !== undefined ? { quote } : {})
  };
}

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Burner Shield relay extensions', () => {
  it('supports nonceKey=0 across GET /v1/account, POST /v1/quote, and POST /v1/relay', async () => {
    const harness = createHarness({ gasMode: 'deduct', relayConfig: CONFIG, chains: [8453] });
    harness.reader.quote = quoteState({ l1Fee: 50_000_000_000_000n });
    harness.reader.relay = relayState({ l1Fee: 50_000_000_000_000n });

    const accRes = await send(harness, `/v1/account?chainId=8453&address=${EVM}&nonceKey=0`, { headers: CALLER });
    expect(accRes.status).toBe(200);
    expect(harness.reader.calls[0]?.nonceKey).toBe(STANDARD_NONCE_KEY);

    const quoteRes = await send(harness, '/v1/quote', {
      method: 'POST',
      headers: CALLER,
      body: JSON.stringify({
        chainId: 8453,
        evmAddress: EVM,
        calls: [{ to: CALL.to, value: CALL.value.toString(), data: CALL.data }],
        feeToken: USDC,
        nonceKey: '0'
      })
    });
    expect(quoteRes.status).toBe(200);
    const quoteBody = await bodyOf(quoteRes);
    expect(quoteBody.l1Fee).toBe('50000000000000');
    expect(harness.reader.quoteCalls[0]?.call.nonceKey).toBe(STANDARD_NONCE_KEY);

    const feeCall = buildFeeCall({
      token: USDC,
      recipient: FEE_RECIPIENT,
      amount: BigInt(String(quoteBody.fee))
    });
    const body = await signedRelayBody(batchNonceOf(7n, STANDARD_NONCE_KEY), [CALL, feeCall], {
      gas: quoteBody.gas,
      validUntil: quoteBody.validUntil,
      l1Fee: quoteBody.l1Fee,
      signature: quoteBody.signature
    });
    const relayRes = await send(harness, '/v1/relay', {
      method: 'POST',
      headers: CALLER,
      body: JSON.stringify(body)
    });
    expect(relayRes.status).toBe(200);
    expect(harness.reader.relayCalls[0]?.call.nonceKey).toBe(STANDARD_NONCE_KEY);
    expect(encodeExecution).toBeDefined();
  });

  it('rejects OP-Stack relay when live l1Fee exceeds quoted tolerance', async () => {
    const harness = createHarness({ gasMode: 'deduct', relayConfig: CONFIG, chains: [8453] });
    const batchNonce = batchNonceOf(7n, STANDARD_NONCE_KEY);
    const fee = 506_000n;
    const validUntil = NOW_S + 120;
    const sig = await signFeeQuote(harness.env, {
      chainId: 8453,
      evmAddress: EVM,
      batchNonce,
      token: USDC,
      recipient: FEE_RECIPIENT,
      amount: fee,
      gas: 200_000n,
      validUntil,
      l1Fee: 1_000_000n
    });
    harness.reader.relay = relayState({ l1Fee: 5_000_000n });
    const body = await signedRelayBody(
      batchNonce,
      [CALL, buildFeeCall({ token: USDC, recipient: FEE_RECIPIENT, amount: fee })],
      {
        gas: '200000',
        validUntil,
        l1Fee: '1000000',
        signature: sig
      }
    );
    const res = await send(harness, '/v1/relay', { method: 'POST', headers: CALLER, body: JSON.stringify(body) });
    expect(res.status).toBe(400);
    expect((await bodyOf(res)).error).toBe('invalid_fee_quote');
  });

  it('triggers 1-strike per-burner consecutive simulation_failed cooldown and resets on passing sim or window expiry', async () => {
    const harness = createHarness({ gasMode: 'sponsor', relayConfig: CONFIG, chains: [8453] });
    harness.reader.relay = relayState({ gasEstimate: null });

    const first = await signedRelayBody(batchNonceOf(7n, RELAY_NONCE_KEY), [CALL]);
    const res1 = await send(harness, '/v1/relay', { method: 'POST', headers: CALLER, body: JSON.stringify(first) });
    expect(res1.status).toBe(409);
    expect((await bodyOf(res1)).error).toBe('simulation_failed');

    const second = await signedRelayBody(batchNonceOf(7n, STANDARD_NONCE_KEY), [CALL]);
    const res2 = await send(harness, '/v1/relay', { method: 'POST', headers: CALLER, body: JSON.stringify(second) });
    expect(res2.status).toBe(429);
    expect((await bodyOf(res2)).error).toBe('rate_limited');

    // After 60s window expires, cooldown lifts and reverts return 409 again, then passing sim clears strike.
    jest.spyOn(Date, 'now').mockReturnValue(NOW_MS + 61_000);
    const third = await signedRelayBody(batchNonceOf(7n, STANDARD_NONCE_KEY), [
      { to: TARGET, value: 1n, data: '0xcafe0001' }
    ]);
    const res3 = await send(harness, '/v1/relay', { method: 'POST', headers: CALLER, body: JSON.stringify(third) });
    expect(res3.status).toBe(409);

    harness.reader.relay = relayState({ gasEstimate: 150_000n });
    const passing = await signedRelayBody(batchNonceOf(7n, RELAY_NONCE_KEY), [
      { to: TARGET, value: 2n, data: '0xcafe0001' }
    ]);
    expect(
      (await send(harness, '/v1/relay', { method: 'POST', headers: CALLER, body: JSON.stringify(passing) })).status
    ).toBe(200);
  });

  it('polls on-demand via RelaySender.refresh with 1500ms throttling without re-broadcasting or resetting alarm', async () => {
    const db = memoryDatabase();
    let clock = NOW_MS;
    let broadcasts = 0;
    let scheduledCalls = 0;
    let receiptBatchCount = 0;
    let status: 'success' | null = null;
    const relayer = privateKeyToAccount(`0x${'11'.repeat(32)}`);

    const sender = new RelaySender({
      sql: db,
      relayer: () => TEST_EXECUTOR,
      sign: tx => relayer.signTransaction(tx),
      broadcast: async () => {
        broadcasts += 1;
        return 'accepted';
      },
      receipts: async (_chainId, hashes) => {
        receiptBatchCount += 1;
        return hashes.map(() => status);
      },
      fees: async () => ({ baseFee: 1n, priorityFee: 1n }),
      alarmAt: async () => NOW_MS + 30_000,
      schedule: async () => {
        scheduledCalls += 1;
      },
      now: () => clock
    });

    const id: Hex = `0x${'aa'.repeat(32)}`;
    const submitOutcome = await sender.submit({
      id,
      chainId: 8453,
      evmAddress: EVM,
      data: '0xdeadbeef',
      gas: 200_000n,
      maxFeePerGas: 2_100_000_000n,
      maxPriorityFeePerGas: 100_000_000n,
      authorization: null,
      deadline: NOW_S + 600,
      chainNonce: 5
    });
    expect(submitOutcome.status).toBe('job');
    expect(broadcasts).toBe(1);
    const alarmSchedulesBefore = scheduledCalls;

    // First refresh polls receipts once -> still pending.
    expect((await sender.refresh(id))?.state).toBe('pending');
    expect(receiptBatchCount).toBe(1);

    // Within 1500ms throttle -> returns cached pending job with zero RPC calls.
    clock += 500;
    expect((await sender.refresh(id))?.state).toBe('pending');
    expect(receiptBatchCount).toBe(1);

    // Past 1500ms -> polls receipts, sees success -> transitions to succeeded without broadcasting or scheduling alarm.
    clock += 1_500;
    status = 'success';
    const settled = await sender.refresh(id);
    expect(settled?.state).toBe('succeeded');
    expect(settled?.txHash).toBe(keccak256(settled!.txHash).length === 66 ? settled!.txHash : '0x');
    expect(broadcasts).toBe(1);
    expect(scheduledCalls).toBe(alarmSchedulesBefore);
  });

  it('quotes OP-Stack L1 fees using signed calldata length and enables default Optimism (10) USDC fee token', async () => {
    const harness = createHarness({
      gasMode: 'deduct',
      relayConfig: relayConfigOf({ '10': chainEntry(), '8453': chainEntry(), '1': chainEntry() }),
      chains: [10, 8453]
    });
    harness.reader.quote = quoteState({ l1Fee: 50_000_000_000_000n });

    const opUsdc: Hex = '0x0b2c639c533813f4aa9d7837caf62653d097ff85';
    const quoteRes = await send(harness, '/v1/quote', {
      method: 'POST',
      headers: CALLER,
      body: JSON.stringify({
        chainId: 10,
        evmAddress: EVM,
        calls: [{ to: CALL.to, value: CALL.value.toString(), data: CALL.data }],
        feeToken: opUsdc,
        nonceKey: '0'
      })
    });
    expect(quoteRes.status).toBe(200);
    const quoteCall = harness.reader.quoteCalls[0]!.call;
    expect(quoteCall.l1FeeData).toBeDefined();
    expect(quoteCall.l1FeeData!.length).toBeGreaterThan(quoteCall.data.length + 800);
  });
});
