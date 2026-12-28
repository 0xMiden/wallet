/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';
import {
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  keccak256,
  parseAbiParameters,
  toHex,
  type Hex
} from 'viem';

import {
  NATIVE,
  ORIGIN,
  TARGET,
  TEST_EXECUTOR,
  TEST_RPC_URL,
  USDC,
  bodyOf,
  chainEntry,
  createHarness,
  relayConfigOf,
  send
} from './harness';
import { createRpcReader, type Fetcher } from '../src/chain';
import { parseRelayConfig } from '../src/config';
import { parseTraceSimulation } from '../src/simulate-trace';

const BURNER: Hex = `0x${'12'.repeat(20)}`;
const SPENDER: Hex = `0x${'34'.repeat(20)}`;
const COLLECTION: Hex = `0x${'77'.repeat(20)}`;
const CALLER = { 'CF-Connecting-IP': '203.0.113.7' };

function topicAddress(addr: Hex): Hex {
  return `0x${'00'.repeat(12)}${addr.slice(2).toLowerCase()}`;
}

function uintWord(value: bigint): Hex {
  return `0x${value.toString(16).padStart(64, '0')}`;
}

describe('parseTraceSimulation', () => {
  it('aggregates ERC-20, native ETH, Permit2, ERC-721, and ERC-1155 deltas while skipping reverted subcalls', () => {
    const transferTopic = keccak256(toHex('Transfer(address,address,uint256)'));
    const approvalTopic = keccak256(toHex('Approval(address,address,uint256)'));
    const approvalAllTopic = keccak256(toHex('ApprovalForAll(address,address,bool)'));
    const permit2Topic = keccak256(toHex('Approval(address,address,address,uint160,uint48)'));
    const singleTopic = keccak256(toHex('TransferSingle(address,address,address,uint256,uint256)'));

    const trace = {
      type: 'CALL',
      from: BURNER,
      to: BURNER,
      gasUsed: '0x30d40',
      logs: [
        {
          address: USDC,
          topics: [approvalTopic, topicAddress(BURNER), topicAddress(SPENDER)],
          data: uintWord((1n << 256n) - 1n)
        },
        {
          address: USDC,
          topics: [transferTopic, topicAddress(BURNER), topicAddress(SPENDER)],
          data: uintWord(1_500_000n)
        },
        {
          address: COLLECTION,
          topics: [transferTopic, topicAddress(SPENDER), topicAddress(BURNER), uintWord(42n)],
          data: '0x'
        },
        {
          address: COLLECTION,
          topics: [approvalAllTopic, topicAddress(BURNER), topicAddress(SPENDER)],
          data: uintWord(1n)
        },
        {
          address: '0x000000000022d473030f116ddee9f6b43ac78ba3',
          topics: [permit2Topic, topicAddress(BURNER), topicAddress(USDC), topicAddress(TARGET)],
          data: encodeAbiParameters(parseAbiParameters('uint160, uint48'), [(1n << 160n) - 1n, 1_900_000_000])
        },
        {
          address: COLLECTION,
          topics: [singleTopic, topicAddress(BURNER), topicAddress(SPENDER), topicAddress(BURNER)],
          data: encodeAbiParameters(parseAbiParameters('uint256, uint256'), [7n, 3n])
        }
      ],
      calls: [
        // Internal WETH unwrap sends 0.05 ETH to burner.
        { type: 'CALL', from: TARGET, to: BURNER, value: '0xb1a2bc2ec50000' },
        // Outgoing 0.02 ETH to dApp target -> net +0.03 ETH in.
        { type: 'CALL', from: BURNER, to: SPENDER, value: '0x470de4df820000' },
        // Reverted child frame must be ignored.
        {
          type: 'CALL',
          from: BURNER,
          to: SPENDER,
          error: 'execution reverted',
          logs: [
            {
              address: USDC,
              topics: [transferTopic, topicAddress(BURNER), topicAddress(SPENDER)],
              data: uintWord(99_000_000n)
            }
          ]
        }
      ]
    };

    const result = parseTraceSimulation(BURNER, trace);
    expect(result).toEqual({
      ok: true,
      gasEstimate: 200_000n,
      limitedSimulation: false,
      assetChanges: [
        { token: USDC, amount: '1500000', direction: 'out', tokenType: 'erc20' },
        { token: COLLECTION, amount: '1', direction: 'in', tokenType: 'erc721', tokenId: '42' },
        { token: COLLECTION, amount: '3', direction: 'in', tokenType: 'erc1155', tokenId: '7' },
        { token: NATIVE, amount: '30000000000000000', direction: 'in', tokenType: 'native' }
      ],
      approvalChanges: [
        { token: USDC, spender: SPENDER, amount: ((1n << 256n) - 1n).toString(), unlimited: true, standard: 'erc20' },
        { token: COLLECTION, spender: SPENDER, amount: '1', unlimited: true, standard: 'nft-all' },
        {
          token: USDC,
          spender: TARGET,
          amount: ((1n << 160n) - 1n).toString(),
          unlimited: true,
          standard: 'permit2'
        }
      ]
    });
  });

  it('reports reverted root trace frames with revertReason', () => {
    const result = parseTraceSimulation(BURNER, {
      error: 'execution reverted',
      revertReason: 'ERC20: transfer amount exceeds balance'
    });
    expect(result).toEqual({
      ok: false,
      gasEstimate: null,
      limitedSimulation: false,
      assetChanges: [],
      approvalChanges: [],
      revertReason: 'ERC20: transfer amount exceeds balance'
    });
  });

  it('records Permit2 approvals only from the canonical Permit2 contract', () => {
    const CANONICAL_PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
    const SPOOF_CONTRACT = '0x9999999999999999999999999999999999999999';
    const PERMIT2_TOPIC = '0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b';
    const OWNER_WORD = `0x${'0'.repeat(24)}${BURNER.slice(2)}`;
    const TOKEN_WORD = `0x${'0'.repeat(24)}${USDC.slice(2)}`;
    const SPENDER_WORD = `0x${'0'.repeat(24)}${SPENDER.slice(2)}`;
    const dataWord = `0x${5_000_000n.toString(16).padStart(64, '0')}${'0'.repeat(64)}`;

    const res = parseTraceSimulation(BURNER, {
      type: 'CALL',
      gasUsed: '0x1000',
      logs: [
        { address: SPOOF_CONTRACT, topics: [PERMIT2_TOPIC, OWNER_WORD, TOKEN_WORD, SPENDER_WORD], data: dataWord },
        { address: CANONICAL_PERMIT2, topics: [PERMIT2_TOPIC, OWNER_WORD, TOKEN_WORD, SPENDER_WORD], data: dataWord }
      ]
    });

    expect(res?.approvalChanges).toEqual([
      {
        token: USDC.toLowerCase(),
        spender: SPENDER.toLowerCase(),
        amount: '5000000',
        unlimited: false,
        standard: 'permit2'
      }
    ]);
  });
});

describe('createRpcReader.simulateBatch', () => {
  it('falls back to eth_call + eth_estimateGas with limitedSimulation: true when debug_traceCall is unsupported', async () => {
    const methods: string[] = [];
    const fetcher: Fetcher = async (_url, init) => {
      const parsed = JSON.parse(String(init.body)) as { id: number; method: string }[];
      for (const req of parsed) methods.push(req.method);
      return Response.json(
        parsed.map(req => {
          if (req.method === 'debug_traceCall') {
            return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } };
          }
          if (req.method === 'eth_call') {
            return { jsonrpc: '2.0', id: req.id, result: '0x' };
          }
          return { jsonrpc: '2.0', id: req.id, result: '0x27100' };
        })
      );
    };
    const harness = createHarness({ gasMode: 'deduct', chains: [8453] });
    const chain = parseRelayConfig(relayConfigOf({ '8453': chainEntry() }), 'deduct', [8453]).chains.get(8453);
    if (chain === undefined) throw new Error('missing test chain');

    const reader = createRpcReader(harness.env, { fetcher });
    const res = await reader.simulateBatch?.(chain, { evmAddress: BURNER, data: '0x99e1d086' });
    expect(res).toEqual({
      ok: true,
      gasEstimate: 160_000n,
      limitedSimulation: true,
      assetChanges: [],
      approvalChanges: []
    });
    expect(methods).toEqual(['debug_traceCall', 'eth_call', 'eth_estimateGas']);
    expect(TEST_RPC_URL).toContain('https://');
    expect(ORIGIN).toContain('chrome-extension://');
  });
});

describe('POST /v1/simulate', () => {
  it('returns trace diffs, enforces target rules, and charges simulate + read-address limits', async () => {
    const harness = createHarness({
      gasMode: 'deduct',
      relayConfig: relayConfigOf({ '8453': chainEntry({ allowedTargets: [USDC, TARGET] }) }),
      chains: [8453]
    });
    harness.reader.simulation = {
      ok: true,
      gasEstimate: 185_000n,
      limitedSimulation: false,
      assetChanges: [{ token: USDC, amount: '5000000', direction: 'out', tokenType: 'erc20' }],
      approvalChanges: []
    };

    const approveData = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [TARGET, 5_000_000n] });
    const response = await send(harness, '/v1/simulate', {
      method: 'POST',
      headers: CALLER,
      body: JSON.stringify({
        chainId: 8453,
        evmAddress: BURNER,
        calls: [{ to: USDC, value: '0', data: approveData }]
      })
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    await expect(bodyOf(response)).resolves.toEqual({
      ok: true,
      gasEstimate: '185000',
      limitedSimulation: false,
      assetChanges: [{ token: USDC, amount: '5000000', direction: 'out', tokenType: 'erc20' }],
      approvalChanges: []
    });
    expect(harness.relayLimit.keys).toEqual(['simulate:203.0.113.7']);
    expect(harness.readLimit.keys).toEqual([`read-address:${BURNER}`]);

    const disallowed = await send(harness, '/v1/simulate', {
      method: 'POST',
      headers: CALLER,
      body: JSON.stringify({
        chainId: 8453,
        evmAddress: BURNER,
        calls: [{ to: SPENDER, value: '0', data: '0x' }]
      })
    });
    expect(disallowed.status).toBe(400);
    expect((await bodyOf(disallowed)).error).toBe('target_not_allowed');
    expect(harness.reader.simulateCalls).toHaveLength(1);
    expect(TEST_EXECUTOR).not.toBe(BURNER);
  });
});

describe('uint256 bounds and 32-byte word checks in parseTraceSimulation', () => {
  const TRANSFER_TOPIC = keccak256(toHex('Transfer(address,address,uint256)'));
  const APPROVAL_TOPIC = keccak256(toHex('Approval(address,address,uint256)'));
  const APPROVAL_FOR_ALL_TOPIC = keccak256(toHex('ApprovalForAll(address,address,bool)'));
  const UINT256_LIMIT = 1n << 256n;
  const UINT256_MAX = UINT256_LIMIT - 1n;

  it('ignores non-32-byte log words, ignores >= 2^256 trace quantities, and clamps summed net deltas below 2^256', () => {
    const overWideWord: Hex = `0x01${'00'.repeat(32)}`;
    const shortWord: Hex = '0x05';
    const halfPlus = (1n << 255n) + 10n;

    const res = parseTraceSimulation(BURNER, {
      from: BURNER,
      to: SPENDER,
      value: overWideWord,
      gasUsed: overWideWord,
      logs: [
        // Malformed >32-byte and <32-byte Transfer / Approval / ApprovalForAll words must be ignored.
        {
          address: USDC,
          topics: [TRANSFER_TOPIC, topicAddress(SPENDER), topicAddress(BURNER)],
          data: overWideWord
        },
        {
          address: USDC,
          topics: [TRANSFER_TOPIC, topicAddress(SPENDER), topicAddress(BURNER)],
          data: shortWord
        },
        {
          address: COLLECTION,
          topics: [TRANSFER_TOPIC, topicAddress(SPENDER), topicAddress(BURNER), shortWord],
          data: '0x'
        },
        {
          address: USDC,
          topics: [APPROVAL_TOPIC, topicAddress(BURNER), topicAddress(SPENDER)],
          data: overWideWord
        },
        {
          address: USDC,
          topics: [APPROVAL_TOPIC, topicAddress(BURNER), topicAddress(SPENDER)],
          data: shortWord
        },
        {
          address: COLLECTION,
          topics: [APPROVAL_FOR_ALL_TOPIC, topicAddress(BURNER), topicAddress(SPENDER)],
          data: `0x${'01'.repeat(33)}`
        },
        {
          address: COLLECTION,
          topics: [APPROVAL_FOR_ALL_TOPIC, topicAddress(BURNER), topicAddress(SPENDER)],
          data: shortWord
        },
        // Two valid 32-byte ERC-20 Transfers summing >= 2^256 must clamp emitted amount at 2^256 - 1.
        {
          address: TARGET,
          topics: [TRANSFER_TOPIC, topicAddress(SPENDER), topicAddress(BURNER)],
          data: uintWord(halfPlus)
        },
        {
          address: TARGET,
          topics: [TRANSFER_TOPIC, topicAddress(SPENDER), topicAddress(BURNER)],
          data: uintWord(halfPlus)
        }
      ]
    });

    expect(res?.ok).toBe(true);
    expect(res?.gasEstimate).toBeNull();
    expect(res?.approvalChanges).toEqual([]);
    expect(res?.assetChanges).toEqual([
      {
        token: TARGET.toLowerCase(),
        amount: UINT256_MAX.toString(),
        direction: 'in',
        tokenType: 'erc20'
      }
    ]);
    expect(BigInt(res!.assetChanges[0]!.amount)).toBeLessThan(UINT256_LIMIT);
  });
});
