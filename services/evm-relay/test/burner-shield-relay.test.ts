/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  hexToBytes,
  isHex,
  type Hex
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  BASE_URL,
  CALIBUR_ADDRESS,
  CALIBUR_PIN,
  FEE_RECIPIENT,
  IMPLEMENTATION_CODE,
  NATIVE,
  TARGET,
  TEST_EXECUTOR,
  USDC,
  bodyOf,
  chainEntry,
  createHarness,
  fakeReceipt,
  quoteState,
  relayConfigOf,
  relayState,
  send
} from './harness';
import { memoryDatabase } from './sqlite';
import {
  CALIBUR_ABI,
  RELAY_NONCE_KEY,
  STANDARD_NONCE_KEY,
  batchNonceOf,
  buildFeeCall,
  encodeExecution,
  type BatchCall
} from '../../../src/lib/evm-relay/batch';
import { OP_STACK_GAS_PRICE_ORACLE, OP_STACK_GAS_PRICE_ORACLE_ABI, createRpcReader } from '../src/chain';
import { signFeeQuote } from '../src/fee-quote-proof';
import { isRecord } from '../src/http';
import { handleRequest } from '../src/index';
import { RelaySender } from '../src/sender';

const DECIMALS_DATA = encodeFunctionData({ abi: erc20Abi, functionName: 'decimals' });

/** Solady LibZip.flzCompress (OP-Stack Fjord FastLZ byte estimator). */
function flzCompress(input: Uint8Array): Uint8Array {
  const out: number[] = [];
  const htab = new Uint32Array(8192);
  let ip = 0;
  let anchor = 0;
  const copyRun = (end: number): void => {
    let pos = anchor;
    while (pos < end) {
      const chunk = Math.min(32, end - pos);
      out.push(chunk - 1);
      for (let i = 0; i < chunk; i += 1) out.push(input[pos + i]!);
      pos += chunk;
    }
  };
  const hash = (idx: number): number => {
    const seq = (input[idx]! | (input[idx + 1]! << 8) | (input[idx + 2]! << 16)) >>> 0;
    return (seq ^ (seq >>> 12)) & 0x1fff;
  };
  while (ip < input.length - 12) {
    let h = hash(ip);
    let ref = htab[h]!;
    htab[h] = ip;
    let dist = ip - ref;
    if (
      ref >= ip ||
      dist === 0 ||
      dist > 8192 ||
      input[ref] !== input[ip] ||
      input[ref + 1] !== input[ip + 1] ||
      input[ref + 2] !== input[ip + 2]
    ) {
      ip += 1;
      continue;
    }
    if (ip > anchor) copyRun(ip);
    let len = 3;
    const maxMatch = Math.min(264, input.length - ip);
    while (len < maxMatch && input[ref + len] === input[ip + len]) len += 1;
    const d = dist - 1;
    const l = len - 3;
    if (l < 7) {
      out.push((l << 5) | (d >>> 8), d & 0xff);
    } else {
      out.push((7 << 5) | (d >>> 8), l - 7, d & 0xff);
    }
    ip += len;
    anchor = ip;
    if (ip < input.length - 12) {
      htab[hash(ip - 2)] = ip - 2;
      htab[hash(ip - 1)] = ip - 1;
    }
  }
  if (anchor < input.length) copyRun(input.length);
  return Uint8Array.from(out);
}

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
  quote?: Record<string, unknown>,
  signer = USER
): Promise<Record<string, unknown>> {
  const evmAddress: Hex = `0x${signer.address.slice(2).toLowerCase()}`;
  const deadline = NOW_S + 600;
  const signature = await signer.signTypedData({
    domain: {
      name: CALIBUR_PIN.domainName,
      version: CALIBUR_PIN.domainVersion,
      chainId: 8453,
      verifyingContract: evmAddress,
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
    evmAddress,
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

    // The estimate of the dashboard has the L1 data fee, as the cost of a mined OP Stack transaction has.
    const { gasEstimate, baseFee, priorityFee } = harness.reader.relay;
    if (gasEstimate === null) throw new Error('The relay state has no gas estimate');
    const page = await harness.senders.directory(8453).history({ limit: 1, before: null });
    expect(page.pending[0]?.charge?.estimatedCostWei).toBe(
      (gasEstimate * (baseFee + priorityFee) + 50_000_000_000_000n).toString()
    );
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

    harness.reader.relay = relayState({ gasEstimate: null });
    const postPassFail = await signedRelayBody(batchNonceOf(7n, STANDARD_NONCE_KEY), [
      { to: TARGET, value: 3n, data: '0xcafe0001' }
    ]);
    const res4 = await send(harness, '/v1/relay', {
      method: 'POST',
      headers: CALLER,
      body: JSON.stringify(postPassFail)
    });
    expect(res4.status).toBe(409);
    expect((await bodyOf(res4)).error).toBe('simulation_failed');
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
        return hashes.map(() => fakeReceipt(status ?? undefined));
      },
      fees: async () => ({ baseFee: 1n, priorityFee: 1n }),
      simulate: async (_chainId, calls) => calls.map(() => 'succeeds'),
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
      chainNonce: 5,
      sponsoredRecovery: false
    });
    if (submitOutcome.status !== 'job') throw new Error('Expected submitted relay job');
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
    expect(settled?.txHash).toBe(submitOutcome.job.txHash);
    expect(settled?.txHash).toMatch(/^0x[0-9a-f]{64}$/);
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

  it('keeps quoted Fjord FastLZ L1 fees within relay tolerance for undelegated EIP-7702 and delegated native batches', async () => {
    const oracleTxs: Hex[] = [];
    const flzGetL1Fee =
      (accountCode: Hex): typeof fetch =>
      async (_input, init) => {
        const parsed: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        if (!Array.isArray(parsed)) throw new Error('Expected JSON-RPC batch');
        const responses = parsed.map((entry: unknown) => {
          if (!isRecord(entry) || typeof entry.method !== 'string' || !Array.isArray(entry.params)) {
            throw new Error('Malformed JSON-RPC entry');
          }
          const id = typeof entry.id === 'number' ? entry.id : 0;
          const [first] = entry.params;
          switch (entry.method) {
            case 'eth_getCode':
              return { jsonrpc: '2.0', id, result: first === CALIBUR_ADDRESS ? IMPLEMENTATION_CODE : accountCode };
            case 'eth_getTransactionCount':
              return { jsonrpc: '2.0', id, result: '0x0' };
            case 'eth_getBalance':
              return { jsonrpc: '2.0', id, result: '0xde0b6b3a7640000' };
            case 'eth_feeHistory':
              return {
                jsonrpc: '2.0',
                id,
                result: { oldestBlock: '0x10', baseFeePerGas: ['0x3b9aca00', '0x3b9aca00'] }
              };
            case 'eth_maxPriorityFeePerGas':
              return { jsonrpc: '2.0', id, result: '0x5f5e100' };
            case 'eth_estimateGas':
              return { jsonrpc: '2.0', id, result: '0x30d40' };
            case 'eth_simulateV1':
              return { jsonrpc: '2.0', id, result: [] };
            case 'eth_call': {
              if (!isRecord(first) || typeof first.data !== 'string') throw new Error('Bad eth_call');
              if (first.to === OP_STACK_GAS_PRICE_ORACLE) {
                if (!isHex(first.data)) throw new Error('Expected hex calldata');
                const decoded = decodeFunctionData({
                  abi: OP_STACK_GAS_PRICE_ORACLE_ABI,
                  data: first.data
                });
                const serializedTx = decoded.args[0];
                oracleTxs.push(serializedTx);
                const compressedLen = flzCompress(hexToBytes(serializedTx)).length;
                return {
                  jsonrpc: '2.0',
                  id,
                  result: encodeFunctionResult({
                    abi: OP_STACK_GAS_PRICE_ORACLE_ABI,
                    functionName: 'getL1Fee',
                    result: BigInt(compressedLen) * 1_000_000_000n
                  })
                };
              }
              if (first.data === DECIMALS_DATA) {
                return {
                  jsonrpc: '2.0',
                  id,
                  result: encodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', result: 6 })
                };
              }
              if (first.data.startsWith('0x84b0196e')) {
                return {
                  jsonrpc: '2.0',
                  id,
                  result: encodeFunctionResult({
                    abi: CALIBUR_ABI,
                    functionName: 'eip712Domain',
                    result: ['0x1f', CALIBUR_PIN.domainName, CALIBUR_PIN.domainVersion, 8453n, EVM, SALT, []]
                  })
                };
              }
              return {
                jsonrpc: '2.0',
                id,
                result: encodeFunctionResult({ abi: CALIBUR_ABI, functionName: 'getSeq', result: 0n })
              };
            }
            default:
              throw new Error(`Unexpected RPC method ${entry.method}`);
          }
        });
        return Response.json(responses);
      };

    const runQuoteThenRelay = async (accountCode: Hex, feeToken: Hex, authMode: boolean | null): Promise<Response> => {
      oracleTxs.length = 0;
      const withAuth = authMode ?? accountCode === '0x';
      const harness = createHarness({
        gasMode: 'deduct',
        relayConfig: relayConfigOf({ '8453': chainEntry(), '1': chainEntry() }),
        chains: [8453]
      });
      const rpcReader = createRpcReader(harness.env, {
        fetcher: flzGetL1Fee(accountCode)
      });
      const call: BatchCall = { to: TARGET, value: 1n, data: '0x' };
      const quoteRes = await handleRequest(
        new Request(`${BASE_URL}/v1/quote`, {
          method: 'POST',
          headers: CALLER,
          body: JSON.stringify({
            chainId: 8453,
            evmAddress: EVM,
            calls: [{ to: call.to, value: call.value.toString(), data: call.data }],
            feeToken,
            ...(authMode !== null ? { authorization: authMode } : {}),
            nonceKey: STANDARD_NONCE_KEY.toString()
          })
        }),
        harness.env,
        rpcReader,
        harness.senders.directory,
        harness.prices,
        {},
        harness.controls,
        harness.senders.settings,
        harness.senders.alerts
      );
      expect(quoteRes.status).toBe(200);
      const quoteJson = await bodyOf(quoteRes);
      const fee = BigInt(String(quoteJson.fee));
      const nonce = batchNonceOf(BigInt(String(quoteJson.sequence)), STANDARD_NONCE_KEY);
      const calls: BatchCall[] = [call, buildFeeCall({ token: feeToken, recipient: FEE_RECIPIENT, amount: fee })];
      const body = await signedRelayBody(nonce, calls, {
        gas: String(quoteJson.gas),
        validUntil: quoteJson.validUntil,
        signature: String(quoteJson.signature),
        ...(quoteJson.l1Fee !== undefined ? { l1Fee: String(quoteJson.l1Fee) } : {})
      });
      if (withAuth) {
        const auth = await USER.signAuthorization({ contractAddress: CALIBUR_ADDRESS, chainId: 8453, nonce: 0 });
        body.authorization = {
          address: CALIBUR_ADDRESS,
          chainId: 8453,
          nonce: 0,
          r: auth.r,
          s: auth.s,
          yParity: auth.yParity ?? 0
        };
      }
      return handleRequest(
        new Request(`${BASE_URL}/v1/relay`, {
          method: 'POST',
          headers: CALLER,
          body: JSON.stringify(body)
        }),
        harness.env,
        rpcReader,
        harness.senders.directory,
        harness.prices,
        {},
        harness.controls,
        harness.senders.settings,
        harness.senders.alerts
      );
    };

    const relayDelegatedNativeExplicitRes = await runQuoteThenRelay(
      `0xef0100${CALIBUR_ADDRESS.slice(2)}`,
      NATIVE,
      false
    );
    expect(relayDelegatedNativeExplicitRes.status).toBe(200);
    expect(oracleTxs.map(tx => tx.slice(0, 4))).toEqual(['0x02', '0x02']);

    const relayDelegatedNativeAutoRes = await runQuoteThenRelay(`0xef0100${CALIBUR_ADDRESS.slice(2)}`, NATIVE, null);
    expect(relayDelegatedNativeAutoRes.status).toBe(200);
    expect(oracleTxs.map(tx => tx.slice(0, 4))).toEqual(['0x02', '0x04', '0x02']);

    const relayUndelegatedExplicitRes = await runQuoteThenRelay('0x', USDC, true);
    expect(relayUndelegatedExplicitRes.status).toBe(200);
    expect(oracleTxs.map(tx => tx.slice(0, 4))).toEqual(['0x04', '0x04']);

    const relayUndelegatedAutoRes = await runQuoteThenRelay('0x', USDC, null);
    expect(relayUndelegatedAutoRes.status).toBe(200);
    expect(oracleTxs.map(tx => tx.slice(0, 4))).toEqual(['0x02', '0x04', '0x04']);
  });

  it('bounds simFailures and lastRefreshAt maps at 256 active keys by evicting oldest entries', async () => {
    const db = memoryDatabase();
    let clock = NOW_MS;
    let receiptBatchCount = 0;
    const relayer = privateKeyToAccount(`0x${'11'.repeat(32)}`);

    const sender = new RelaySender({
      sql: db,
      relayer: () => TEST_EXECUTOR,
      sign: tx => relayer.signTransaction(tx),
      broadcast: async () => 'accepted',
      receipts: async (_chainId, hashes) => {
        receiptBatchCount += 1;
        return hashes.map(() => null);
      },
      fees: async () => ({ baseFee: 1n, priorityFee: 1n }),
      simulate: async (_chainId, calls) => calls.map(() => 'succeeds'),
      alarmAt: async () => NOW_MS + 30_000,
      schedule: async () => {},
      now: () => clock
    });

    const jobIds: Hex[] = [];
    for (let i = 0; i < 257; i += 1) {
      const id: Hex = `0x${(i + 1).toString(16).padStart(64, '0')}`;
      const evmAddress: Hex = `0x${(i + 1).toString(16).padStart(40, '0')}`;
      jobIds.push(id);
      const outcome = await sender.submit({
        id,
        chainId: 8453,
        evmAddress,
        data: '0xdeadbeef',
        gas: 200_000n,
        maxFeePerGas: 2_100_000_000n,
        maxPriorityFeePerGas: 100_000_000n,
        authorization: null,
        deadline: NOW_S + 600,
        chainNonce: i,
        sponsoredRecovery: false
      });
      expect(outcome.status).toBe('job');
    }

    for (let i = 0; i < 256; i += 1) {
      await sender.refresh(jobIds[i]!);
    }
    expect(receiptBatchCount).toBe(256);

    clock += 200;
    await sender.refresh(jobIds[256]!);
    expect(receiptBatchCount).toBe(257);

    // jobIds[1] must remain throttled while jobIds[0] was evicted as oldest when jobIds[256] capped map at 256.
    await sender.refresh(jobIds[1]!);
    expect(receiptBatchCount).toBe(257);
    await sender.refresh(jobIds[0]!);
    expect(receiptBatchCount).toBe(258);

    // Also verify simFailures bounds at 256 with delete-before-set + oldest eviction.
    const harness = createHarness({ gasMode: 'sponsor', relayConfig: CONFIG, chains: [8453] });
    harness.reader.relay = relayState({ gasEstimate: null });
    const signers = Array.from({ length: 257 }, (_unused, i) =>
      privateKeyToAccount(`0x${(i + 0x1000).toString(16).padStart(64, '0')}`)
    );

    for (let i = 0; i < 256; i += 1) {
      const body = await signedRelayBody(batchNonceOf(7n, STANDARD_NONCE_KEY), [CALL], undefined, signers[i]);
      const res = await send(harness, '/v1/relay', { method: 'POST', headers: CALLER, body: JSON.stringify(body) });
      expect(res.status).toBe(409);
    }

    // Strike 2 on signers[0] triggers cooldown and bumps signers[0] to MRU tail.
    jest.spyOn(Date, 'now').mockReturnValue(NOW_MS + 1_000);
    const hit0 = await signedRelayBody(batchNonceOf(7n, RELAY_NONCE_KEY), [CALL], undefined, signers[0]);
    const hit0Res = await send(harness, '/v1/relay', { method: 'POST', headers: CALLER, body: JSON.stringify(hit0) });
    expect(hit0Res.status).toBe(429);
    expect((await bodyOf(hit0Res)).error).toBe('rate_limited');

    // 257th active burner must evict signers[1] (oldest), not signers[0] (refreshed above).
    jest.spyOn(Date, 'now').mockReturnValue(NOW_MS + 2_000);
    const hit256 = await signedRelayBody(batchNonceOf(7n, STANDARD_NONCE_KEY), [CALL], undefined, signers[256]);
    const hit256Res = await send(harness, '/v1/relay', {
      method: 'POST',
      headers: CALLER,
      body: JSON.stringify(hit256)
    });
    expect(hit256Res.status).toBe(409);
    expect((await bodyOf(hit256Res)).error).toBe('simulation_failed');

    const retry1 = await signedRelayBody(batchNonceOf(7n, RELAY_NONCE_KEY), [CALL], undefined, signers[1]);
    const retry1Res = await send(harness, '/v1/relay', {
      method: 'POST',
      headers: CALLER,
      body: JSON.stringify(retry1)
    });
    expect(retry1Res.status).toBe(409);
    expect((await bodyOf(retry1Res)).error).toBe('simulation_failed');

    const retry0 = await signedRelayBody(
      batchNonceOf(7n, RELAY_NONCE_KEY),
      [{ to: TARGET, value: 1n, data: '0xcafe0001' }],
      undefined,
      signers[0]
    );
    const retry0Res = await send(harness, '/v1/relay', {
      method: 'POST',
      headers: CALLER,
      body: JSON.stringify(retry0)
    });
    expect(retry0Res.status).toBe(429);
    expect((await bodyOf(retry0Res)).error).toBe('rate_limited');
  });
});
