/**
 * @jest-environment node
 */
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { initBridgeConfig } from 'lib/remote-config/runtime';
import { getRelayChain, getRelayConfig } from 'lib/remote-config/values';

import { STANDARD_NONCE_KEY, batchDigest, batchNonceOf } from './batch';
import {
  MAX_RELAY_QUOTE_CALLS,
  fetchRelayAccount,
  relayQuoteBody,
  relaySubmissionBody,
  simulateRelayBatch,
  type RelayFetch
} from './client';
import { RelayRefusedError } from './errors';
import { SHIELD_MAX_FEE_MICRO_USD, assertFeeWithinCap, assertShieldFeeWithinCap } from './guards';
import { parseRelayQuote } from './parse';
import { estimateRelayFee, quoteRelayFee, relayQuoteFee } from './quote';
import { MAX_RELAY_BATCH_CALLS, SHIELD_POLL_SCHEDULE_MS, createRelaySubmitter } from './submit';
import {
  CHAIN,
  EXECUTOR,
  FEE_RECIPIENT,
  QUOTE_PROOF,
  SALT,
  USDC,
  USDC_VALUE,
  accountBody,
  estimateBody,
  quoteBody,
  relayConfig,
  stubResponse
} from './testing';

jest.mock('lib/remote-config/runtime', () => ({ initBridgeConfig: jest.fn() }));
jest.mock('lib/remote-config/values', () => ({ getRelayChain: jest.fn(), getRelayConfig: jest.fn() }));

const SIGNER = privateKeyToAccount('0x1772fe91fd5a0e606a5fed77763cffebdf7d0a44f86be481c60319286db10e6f');
const BURNER: Address = `0x${SIGNER.address.slice(2).toLowerCase()}`;
const TARGET: Address = '0x528e26b25a34a4a5d0dbda1d57d318153d2ed582';
const BASE_URL = 'https://relay.example.workers.dev';

beforeEach(() => {
  jest.mocked(initBridgeConfig).mockReset();
  jest.mocked(getRelayChain).mockReset().mockReturnValue(CHAIN);
  jest.mocked(getRelayConfig).mockReset().mockReturnValue(relayConfig(BASE_URL));
});

describe('Burner Shield evm-relay client extensions', () => {
  it('supports up to 15 quote calls / 16 batch calls, nonceKey=0n, and l1Fee propagation', () => {
    expect(MAX_RELAY_QUOTE_CALLS).toBe(15);
    expect(MAX_RELAY_BATCH_CALLS).toBe(16);

    const fifteenCalls = Array.from({ length: 15 }, () => ({ to: TARGET, value: 0n, data: '0xabcdef' as Hex }));
    const quoteReq = relayQuoteBody({
      chainId: 8453,
      evmAddress: BURNER,
      calls: fifteenCalls,
      feeToken: USDC,
      nonceKey: STANDARD_NONCE_KEY
    });
    expect(quoteReq.calls).toHaveLength(15);
    expect(quoteReq.nonceKey).toBe('0');

    const parsedQuote = parseRelayQuote({ ...quoteBody('1200'), l1Fee: '42000' });
    expect(parsedQuote.l1Fee).toBe(42_000n);
    const fee = relayQuoteFee({ ...parsedQuote, tokenValue: USDC_VALUE });
    expect(fee.quote.l1Fee).toBe(42_000n);

    const sub = relaySubmissionBody({
      chainId: 8453,
      evmAddress: BURNER,
      calls: [{ to: TARGET, value: 0n, data: '0x' }],
      batchNonce: batchNonceOf(3n, STANDARD_NONCE_KEY),
      salt: SALT,
      deadline: 1_900_000_000n,
      signature: `0x${'c3'.repeat(65)}`,
      quote: fee.quote
    });
    expect(sub.quote?.l1Fee).toBe('42000');
  });

  it('sends nonceKey=0 in GET /v1/account query and simulates via POST /v1/simulate', async () => {
    const requests: { url: string; method: string; body?: string }[] = [];
    const fetch: RelayFetch = async (url, init) => {
      requests.push({ url, method: init.method, body: init.body });
      if (url.includes('/v1/account')) {
        return stubResponse(200, { ...accountBody(), address: BURNER });
      }
      return stubResponse(200, {
        ok: true,
        gasEstimate: '185000',
        limitedSimulation: false,
        assetChanges: [{ token: USDC, amount: '5000000', direction: 'out', tokenType: 'erc20' }],
        approvalChanges: [
          {
            token: USDC,
            spender: TARGET,
            amount: '5000000',
            unlimited: false,
            standard: 'erc20'
          }
        ]
      });
    };

    await fetchRelayAccount({ chainId: 8453, address: BURNER, nonceKey: STANDARD_NONCE_KEY }, { fetch });
    expect(requests[0]?.url).toBe(`${BASE_URL}/v1/account?chainId=8453&address=${BURNER}&nonceKey=0`);

    const sim = await simulateRelayBatch(
      { chainId: 8453, evmAddress: BURNER, calls: [{ to: TARGET, value: 0n, data: '0xdeadbeef' }] },
      { fetch }
    );
    expect(requests[1]?.url).toBe(`${BASE_URL}/v1/simulate`);
    expect(sim).toEqual({
      ok: true,
      gasEstimate: 185_000n,
      limitedSimulation: false,
      assetChanges: [{ token: USDC, amount: 5_000_000n, direction: 'out', tokenType: 'erc20' }],
      approvalChanges: [{ token: USDC, spender: TARGET, amount: 5_000_000n, unlimited: false, standard: 'erc20' }]
    });
  });

  it('enforces $0.50 Shield fee cap while preserving Chain maxFeeMicroUsd deposit cap', () => {
    expect(SHIELD_MAX_FEE_MICRO_USD).toBe(500_000n);
    expect(() => assertShieldFeeWithinCap(500_000n, USDC_VALUE)).not.toThrow();
    expect(() => assertShieldFeeWithinCap(500_001n, USDC_VALUE)).toThrow(RelayRefusedError);
    // CHAIN has maxFeeMicroUsd: 50_000 ($0.05): deposit guard must stay untouched.
    expect(() => assertFeeWithinCap(CHAIN, 50_001n, USDC_VALUE)).toThrow(RelayRefusedError);
  });

  it('uses nonceKey=0n and exponential 1.5s->2s->3s->5s polling schedule in Burner Shield submitter', async () => {
    const accountQueries: { chainId: number; address: Address; nonceKey?: bigint }[] = [];
    const sleeps: number[] = [];
    let pollCalls = 0;
    const txHash = `0x${'f9'.repeat(32)}` as Hex;
    const clock = 1_800_000_000_000;

    const submitter = createRelaySubmitter({
      chain: CHAIN,
      address: BURNER,
      nonceKey: STANDARD_NONCE_KEY,
      pollScheduleMs: SHIELD_POLL_SCHEDULE_MS,
      now: () => clock,
      sleep: async ms => {
        sleeps.push(ms);
      },
      fetchAccount: async q => {
        accountQueries.push(q);
        return {
          chainId: 8453,
          address: BURNER,
          mode: 'sponsor',
          executor: EXECUTOR,
          feeRecipient: null,
          needsAuthorization: false,
          authorizationNonce: 0,
          salt: SALT,
          sequence: 3n,
          feeTokens: [],
          allowedTargets: null,
          balances: [],
          relayerFunded: true
        };
      },
      sign: async req => {
        if (req.op !== 'batch') throw new Error('unexpected sign op');
        const digest = batchDigest(
          CHAIN.calibur,
          {
            chainId: req.chainId,
            evmAddress: BURNER,
            executor: EXECUTOR,
            batchNonce: BigInt(req.batchNonce),
            salt: req.salt,
            deadline: BigInt(req.deadline)
          },
          req.calls.map(c => ({ to: c.to as Address, value: BigInt(c.value), data: c.data }))
        );
        return { op: 'batch', digest, signature: `0x${'ab'.repeat(65)}` };
      },
      postRelay: async submission => {
        expect(submission.batchNonce).toBe(batchNonceOf(3n, STANDARD_NONCE_KEY));
        return {
          id: batchDigest(
            CHAIN.calibur,
            {
              chainId: submission.chainId,
              evmAddress: BURNER,
              executor: EXECUTOR,
              batchNonce: submission.batchNonce,
              salt: submission.salt,
              deadline: submission.deadline
            },
            submission.calls
          ),
          state: 'pending',
          txHash
        };
      },
      fetchJob: async q => {
        pollCalls += 1;
        return {
          id: q.id,
          state: pollCalls >= 5 ? 'succeeded' : 'pending',
          txHash
        };
      }
    });

    const result = await submitter.submit([{ to: TARGET, value: 0n, data: '0xabcdef' }]);
    expect(result.hash).toBe(txHash);
    expect(accountQueries).toEqual([{ chainId: 8453, address: BURNER, nonceKey: STANDARD_NONCE_KEY }]);
    expect(sleeps).toEqual([1_500, 2_000, 3_000, 5_000, 5_000]);
    expect(QUOTE_PROOF.validUntil).toBeGreaterThan(0);
  });

  it('enforces the $0.50 Shield fee cap across quoteRelayFee, estimateRelayFee, and deduct-mode submitter on L2', async () => {
    const clock = 1_800_000_000_000;
    const nowS = clock / 1000;
    const usdcAsset = { address: USDC, decimals: USDC_VALUE.decimals };
    const calls = [{ to: TARGET, value: 0n, data: '0xabcdef' as Hex }];
    const priceMicroUsd = async () => USDC_VALUE.priceMicroUsd;
    const validUntil = nowS + 120;

    // $0.25 fee on an L2 chain configured with maxFeeMicroUsd: 50_000 ($0.05).
    const quote25 = parseRelayQuote({ ...quoteBody('250000'), validUntil });
    const checkedQuote = await quoteRelayFee(BURNER, 8453, calls, usdcAsset, {
      nonceKey: STANDARD_NONCE_KEY,
      fetchQuote: async () => quote25,
      priceMicroUsd,
      now: () => clock
    });
    expect(checkedQuote.fee).toBe(250_000n);

    const est25 = await estimateRelayFee(BURNER, 8453, calls, usdcAsset, {
      nonceKey: STANDARD_NONCE_KEY,
      fetchEstimate: async () => ({
        chainId: 8453,
        token: USDC,
        recipient: FEE_RECIPIENT,
        fee: 250_000n,
        gas: QUOTE_PROOF.gas
      }),
      priceMicroUsd
    });
    expect(est25.fee).toBe(250_000n);

    const txHash = `0x${'e1'.repeat(32)}` as Hex;
    const submitter = createRelaySubmitter({
      chain: CHAIN,
      address: BURNER,
      nonceKey: STANDARD_NONCE_KEY,
      now: () => clock,
      sleep: async () => undefined,
      fetchAccount: async () => ({
        chainId: 8453,
        address: BURNER,
        mode: 'deduct',
        executor: EXECUTOR,
        feeRecipient: FEE_RECIPIENT,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: SALT,
        sequence: 3n,
        feeTokens: [USDC],
        allowedTargets: null,
        balances: [],
        relayerFunded: null
      }),
      sign: async req => {
        if (req.op !== 'batch') throw new Error('unexpected sign op');
        const digest = batchDigest(
          CHAIN.calibur,
          {
            chainId: req.chainId,
            evmAddress: BURNER,
            executor: EXECUTOR,
            batchNonce: BigInt(req.batchNonce),
            salt: req.salt,
            deadline: BigInt(req.deadline)
          },
          req.calls.map(c => ({ to: c.to as Address, value: BigInt(c.value), data: c.data }))
        );
        return { op: 'batch', digest, signature: `0x${'ab'.repeat(65)}` };
      },
      postRelay: async submission => ({
        id: batchDigest(
          CHAIN.calibur,
          {
            chainId: submission.chainId,
            evmAddress: BURNER,
            executor: EXECUTOR,
            batchNonce: submission.batchNonce,
            salt: submission.salt,
            deadline: submission.deadline
          },
          submission.calls
        ),
        state: 'succeeded',
        txHash
      }),
      fetchJob: async q => ({ id: q.id, state: 'succeeded', txHash })
    });
    const res = await submitter.submit(calls, { fee: relayQuoteFee(checkedQuote) });
    expect(res.hash).toBe(txHash);

    // Above $0.50 (500_001n) must be rejected for Shield, while bridge default rejects above $0.05 (50_001n).
    await expect(
      quoteRelayFee(BURNER, 8453, calls, usdcAsset, {
        nonceKey: STANDARD_NONCE_KEY,
        fetchQuote: async () => parseRelayQuote({ ...quoteBody('500001'), validUntil }),
        priceMicroUsd,
        now: () => clock
      })
    ).rejects.toMatchObject({ name: 'RelayRefusedError', reason: 'fee-not-accepted' });
    await expect(
      estimateRelayFee(BURNER, 8453, calls, usdcAsset, {
        nonceKey: STANDARD_NONCE_KEY,
        fetchEstimate: async () => ({
          chainId: 8453,
          token: USDC,
          recipient: FEE_RECIPIENT,
          fee: 500_001n,
          gas: QUOTE_PROOF.gas
        }),
        priceMicroUsd
      })
    ).rejects.toMatchObject({ name: 'RelayRefusedError', reason: 'fee-not-accepted' });
    await expect(
      submitter.submit(calls, {
        fee: { token: USDC, amount: 500_001n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF }
      })
    ).rejects.toMatchObject({ name: 'RelayRefusedError', reason: 'fee-not-accepted' });
    await expect(
      quoteRelayFee(BURNER, 8453, calls, usdcAsset, {
        fetchQuote: async () => parseRelayQuote({ ...quoteBody('50001'), validUntil }),
        priceMicroUsd,
        now: () => clock
      })
    ).rejects.toMatchObject({ name: 'RelayRefusedError', reason: 'fee-not-accepted' });
    expect(estimateBody('250000').fee).toBe('250000');
  });
});
