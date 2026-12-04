/**
 * @jest-environment node
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  defineChain,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  isHex,
  toEventSelector,
  type Hex
} from 'viem';

import { AGGLAYER_BRIDGE_ABI } from '../../../src/lib/agglayer/constant';
import type { AgglayerDeposit } from '../../../src/lib/agglayer/status';
import {
  agglayerNightMarkdown,
  claimPaysExit,
  exitCursor,
  exitStep,
  fetchIndexedDeposits,
  rejectUnreadableClaimHash,
  SELF_CLAIM_GRACE_MS,
  tonightsExit,
  type ClaimReceipt,
  type IndexerResponse
} from './mainnet-agglayer-exit';
import {
  AgglayerClaimNotSentError,
  AgglayerClaimPendingError,
  bridgeEthToMiden,
  claimAgglayerOnEthereum,
  SELF_CLAIM_ATTEMPTS,
  shouldBroadcastClaim
} from './mainnet-bridge-evm';

const mockEstimateContractGas = jest.fn();
const mockWriteContract = jest.fn();
const mockWaitForReceipt = jest.fn();
const mockGetBlock = jest.fn();
const mockGetChainId = jest.fn();
const mockGetTransaction = jest.fn();
const mockGetTransactionCount = jest.fn();
const mockGetTransactionReceipt = jest.fn();

jest.mock('viem', () => {
  const actual = jest.requireActual<typeof import('viem')>('viem');
  return {
    ...actual,
    createPublicClient: () => ({
      estimateContractGas: mockEstimateContractGas,
      getBlock: mockGetBlock,
      getChainId: mockGetChainId,
      getTransaction: mockGetTransaction,
      getTransactionCount: mockGetTransactionCount,
      getTransactionReceipt: mockGetTransactionReceipt,
      waitForTransactionReceipt: mockWaitForReceipt
    }),
    createWalletClient: () => ({ writeContract: mockWriteContract })
  };
});

jest.mock('../../../src/lib/agglayer/contract', () => ({
  midenAddrToEvmAddr: () => '0x0000000000000000000000000000000000000000'
}));

const ME = '0xc3B89CeCb0c5C3442A7DBCbBE379351C6bDfF836';
const BRIDGE = '0x2a3dd3eb832af982ec71669e178424b10dca2ede';
const CLAIM = '0xcd0298563708a7b2da415ea1e0e68c6020e603a5af469d78e57fb36d62283dd3';

function exit(overrides: Partial<AgglayerDeposit> = {}): AgglayerDeposit {
  return {
    leaf_type: 0,
    orig_net: 0,
    orig_addr: '0x0000000000000000000000000000000000000000',
    amount: '1000000000000',
    dest_net: 0,
    dest_addr: ME,
    block_num: '277688',
    deposit_cnt: 6,
    network_id: 30,
    tx_hash: '0x292c183f040d259d022dba08e2dc61b3515d1959292a39d0dce2f31264015618',
    claim_tx_hash: '',
    metadata: '0x',
    ready_for_claim: false,
    global_index: '124554051590',
    ...overrides
  };
}

const target = { rollupId: 30, address: ME };

describe('which AggLayer exit is tonight', () => {
  it('starts after the highest Miden exit to the address, ignoring L1 deposits and other addresses', () => {
    const listed = [
      exit({ deposit_cnt: 5 }),
      exit({ deposit_cnt: 4 }),
      // An L1 deposit into another rollup, filed under the same address.
      exit({ network_id: 0, dest_net: 18, deposit_cnt: 220702 }),
      exit({ dest_addr: '0x9010069375e92c39d2a10a0EdC6C6d365358BE57', deposit_cnt: 9 })
    ];
    expect(exitCursor(listed, target)).toBe(5);
    expect(exitCursor([], target)).toBe(-1);
  });

  it('matches the address without case, and only an exit bound for L1', () => {
    const lower = exit({ dest_addr: ME.toLowerCase(), deposit_cnt: 7 });
    expect(exitCursor([lower, exit({ deposit_cnt: 8, dest_net: 1 })], target)).toBe(7);
  });

  it('takes the first exit above the cursor that carries exactly the bridged wei', () => {
    const tonight = exit({ deposit_cnt: 8, amount: '2000000000000' });
    const listed = [tonight, exit({ deposit_cnt: 7, amount: '1000000000000' }), exit({ deposit_cnt: 6 })];
    expect(tonightsExit(listed, { ...target, afterDepositCnt: 6, wei: 2_000_000_000_000n })).toBe(tonight);
  });

  it("prefers the exit whose tx hash is the row's", () => {
    const lower = exit({
      deposit_cnt: 7,
      amount: '2000000000000',
      tx_hash: '0x1111111111111111111111111111111111111111111111111111111111111111'
    });
    const higher = exit({
      deposit_cnt: 8,
      amount: '2000000000000',
      tx_hash: '0x2222222222222222222222222222222222222222222222222222222222222222'
    });
    const listed = [lower, higher];
    const args = { ...target, afterDepositCnt: 6, wei: 2_000_000_000_000n };
    expect(tonightsExit(listed, { ...args, exitTxHash: higher.tx_hash })).toBe(higher);
    expect(tonightsExit(listed, { ...args, exitTxHash: '0xnot-listed' })).toBe(lower);
    expect(tonightsExit(listed, { ...args, exitTxHash: higher.tx_hash.slice(2).toUpperCase() })).toBe(higher);
    // A hash that names an exit at or below the cursor, or of another amount, is not tonight's.
    const stale = exit({ deposit_cnt: 5, amount: '2000000000000', tx_hash: `0x${'33'.repeat(32)}` });
    expect(tonightsExit([stale, lower], { ...args, exitTxHash: stale.tx_hash })).toBe(lower);
  });

  it('never takes an older exit, even one with the same amount', () => {
    const listed = [exit({ deposit_cnt: 6 }), exit({ deposit_cnt: 5 })];
    expect(tonightsExit(listed, { ...target, afterDepositCnt: 6, wei: 1_000_000_000_000n })).toBeUndefined();
  });

  it("skips a newer exit whose amount is not tonight's", () => {
    const listed = [exit({ deposit_cnt: 7, amount: '1000000000000' })];
    expect(tonightsExit(listed, { ...target, afterDepositCnt: 6, wei: 3_000_000_000_000n })).toBeUndefined();
  });
});

describe('when an AggLayer exit is settled', () => {
  const start = 1_000_000;

  it('waits while the exit is not indexed or not ready', () => {
    expect(exitStep(undefined, undefined, start)).toEqual({ kind: 'wait' });
    expect(exitStep(exit(), undefined, start)).toEqual({ kind: 'wait' });
  });

  it('keeps the ready clock through a lap whose indexer read failed', () => {
    expect(exitStep(undefined, start, start + 60_000)).toEqual({ kind: 'wait', readySince: start });
    expect(exitStep(exit({ ready_for_claim: true }), start, start + SELF_CLAIM_GRACE_MS)).toEqual({
      kind: 'claim',
      readySince: start
    });
  });

  it('settles on a claim by anyone, ready flag or not, and never asks to claim it again', () => {
    expect(exitStep(exit({ ready_for_claim: true, claim_tx_hash: CLAIM }), start - 1, start + 10 * 60_000)).toEqual({
      kind: 'settled',
      claimTxHash: CLAIM
    });
    expect(exitStep(exit({ ready_for_claim: false, claim_tx_hash: CLAIM }), undefined, start)).toEqual({
      kind: 'settled',
      claimTxHash: CLAIM
    });
  });

  it('treats an all-zero claim hash as unclaimed', () => {
    const zero = `0x${'0'.repeat(64)}`;
    expect(exitStep(exit({ ready_for_claim: true, claim_tx_hash: zero }), undefined, start)).toEqual({
      kind: 'wait',
      readySince: start
    });
  });

  it('settles on a claim hash that is not hex, so the caller must refuse it with a failed finality', () => {
    expect(exitStep(exit({ ready_for_claim: true, claim_tx_hash: '0xzzzz' }), undefined, start)).toEqual({
      kind: 'settled',
      claimTxHash: '0xzzzz'
    });
  });

  it('records the failed finality before refusing an unreadable claim hash, and passes a hex one', () => {
    const observed: string[] = [];
    expect(() => rejectUnreadableClaimHash('0xzzzz', 7, reason => observed.push(reason))).toThrow(
      'exit 7 has a claim hash that is not hex'
    );
    expect(observed).toEqual(['exit 7 has a claim hash that is not hex']);
    rejectUnreadableClaimHash(CLAIM, 7, reason => observed.push(reason));
    expect(observed).toHaveLength(1);
  });

  it('guards both settled paths of the loop spec through the helper', () => {
    const spec = readFileSync(join(__dirname, '../tests/mainnet/mainnet-agglayer-loop.spec.ts'), 'utf8');
    expect(spec.split('rejectUnreadableClaimHash(').length - 1).toBe(2);
    expect(spec).not.toContain('claim hash that is not hex');
  });

  it('keeps waiting for the claim hash when the indexer says claimed without one', () => {
    expect(exitStep(exit({ ready_for_claim: true, status: 'claimed' }), start, start + SELF_CLAIM_GRACE_MS)).toEqual({
      kind: 'wait',
      readySince: start
    });
  });

  it('gives the auto-claimer the grace period before claiming a ready exit itself', () => {
    const ready = exit({ ready_for_claim: true });
    expect(exitStep(ready, undefined, start)).toEqual({ kind: 'wait', readySince: start });
    expect(exitStep(ready, start, start + SELF_CLAIM_GRACE_MS - 1)).toEqual({ kind: 'wait', readySince: start });
    expect(exitStep(ready, start, start + SELF_CLAIM_GRACE_MS)).toEqual({ kind: 'claim', readySince: start });
    expect(exitStep(exit({ ready_to_claim: true }), start, start + SELF_CLAIM_GRACE_MS)).toEqual({
      kind: 'claim',
      readySince: start
    });
  });
});

describe('whether a claim paid the exit', () => {
  const settled = exit({ ready_for_claim: true, claim_tx_hash: CLAIM });

  function claimLog(fields: { globalIndex?: bigint; destination?: Hex; amount?: bigint; address?: Hex } = {}) {
    return {
      address: fields.address ?? BRIDGE,
      topics: [toEventSelector('ClaimEvent(uint256,uint32,address,address,uint256)')],
      data: encodeAbiParameters(
        [{ type: 'uint256' }, { type: 'uint32' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }],
        [
          fields.globalIndex ?? 124_554_051_590n,
          0,
          '0x0000000000000000000000000000000000000000',
          fields.destination ?? ME,
          fields.amount ?? 1_000_000_000_000n
        ]
      )
    };
  }

  function receipt(logs: ClaimReceipt['logs'], status: ClaimReceipt['status'] = 'success'): ClaimReceipt {
    return { status, logs };
  }

  it('accepts a succeeded claim whose ClaimEvent pays this exit to the address', () => {
    expect(claimPaysExit(receipt([claimLog()]), settled, { bridge: BRIDGE, destination: ME })).toBeUndefined();
  });

  it('refuses a reverted claim', () => {
    expect(claimPaysExit(receipt([claimLog()], 'reverted'), settled, { bridge: BRIDGE, destination: ME })).toContain(
      'reverted'
    );
  });

  it('refuses a claim of another exit, another address, another amount, or a log from another contract', () => {
    const other = { bridge: BRIDGE, destination: ME };
    expect(claimPaysExit(receipt([claimLog({ globalIndex: 1n })]), settled, other)).toContain('no ClaimEvent');
    expect(
      claimPaysExit(receipt([claimLog({ destination: '0x9010069375e92c39d2a10a0EdC6C6d365358BE57' })]), settled, other)
    ).toContain('no ClaimEvent');
    expect(claimPaysExit(receipt([claimLog({ amount: 1n })]), settled, other)).toContain('no ClaimEvent');
    expect(
      claimPaysExit(receipt([claimLog({ address: '0x0000000000000000000000000000000000000001' })]), settled, other)
    ).toContain('no ClaimEvent');
  });

  it('skips logs that are not ClaimEvents', () => {
    const other: Hex = `0x${'11'.repeat(32)}`;
    const transfer = { address: BRIDGE, topics: [other], data: '0x' as const };
    expect(
      claimPaysExit(receipt([transfer, claimLog()]), settled, { bridge: BRIDGE, destination: ME })
    ).toBeUndefined();
  });
});

describe('the AggLayer job summary', () => {
  it('lists the timings it has, in order, and leaves out the ones it does not', () => {
    const text = agglayerNightMarkdown({
      bridgedText: '0.000002',
      bridgedWei: '2000000000000',
      bridgeOutAt: '2026-10-24T06:03:09.000Z',
      exitMidenBlock: '277688',
      claimTx: CLAIM,
      claimAt: '2026-10-24T06:42:23.000Z',
      claimer: '0xe7ee000000000000000000000000000000000000',
      claimedBy: 'another party'
    });
    expect(text).toContain('### AggLayer loop');
    expect(text).toContain('| Bridged out | 0.000002 ETH (2000000000000 wei) |');
    expect(text).toContain('| Exit Miden block | 277688 |');
    expect(text).toContain('| Claimed by | 0xe7ee000000000000000000000000000000000000 (another party) |');
    expect(text).not.toContain('Ready to claim');
    expect(text.indexOf('Bridge-out at')).toBeLessThan(text.indexOf('Claim at'));
  });
});

describe('reading the indexer', () => {
  function page(deposits: unknown[], total: number): IndexerResponse {
    return { ok: true, status: 200, json: async () => ({ deposits, total_cnt: String(total) }) };
  }

  it('reads every page, since the listing is not ordered by exit number', async () => {
    const first = Array.from({ length: 10 }, (_, index) => exit({ deposit_cnt: index }));
    const urls: string[] = [];
    const read = jest.fn(async (url: string) => {
      urls.push(url);
      return url.endsWith('offset=0')
        ? page(first, 12)
        : page([exit({ deposit_cnt: 10 }), exit({ deposit_cnt: 11 })], 12);
    });
    const found = await fetchIndexedDeposits('https://indexer/api', ME, read);
    expect(found.map(deposit => deposit.deposit_cnt)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(urls).toEqual([
      `https://indexer/api/bridges/${ME}?limit=10&offset=0`,
      `https://indexer/api/bridges/${ME}?limit=10&offset=10`
    ]);
  });

  it('refuses an error status and a body it cannot read, rather than reading no exits', async () => {
    await expect(
      fetchIndexedDeposits('https://indexer/api', ME, async () => ({
        ok: false,
        status: 503,
        json: async () => 'busy'
      }))
    ).rejects.toThrow('503');
    await expect(
      fetchIndexedDeposits('https://indexer/api', ME, async () => page([{ deposit_cnt: 'six' }], 1))
    ).rejects.toThrow('unreadable');
    await expect(
      fetchIndexedDeposits('https://indexer/api', ME, async () => page([{ ...exit(), ready_for_claim: 'false' }], 1))
    ).rejects.toThrow('unreadable');
  });

  it('refuses a listing that ends before its own total', async () => {
    await expect(
      fetchIndexedDeposits('https://indexer/api', ME, async url =>
        url.endsWith('offset=0') ? page([exit()], 3) : page([], 3)
      )
    ).rejects.toThrow('more than 1 read');
    const numeric = (deposits: unknown[]): IndexerResponse => ({
      ok: true,
      status: 200,
      json: async () => ({ deposits, total_cnt: 3 })
    });
    await expect(
      fetchIndexedDeposits('https://indexer/api', ME, async url =>
        url.endsWith('offset=0') ? numeric([exit()]) : numeric([])
      )
    ).rejects.toThrow('more than 1 read');
  });

  it('refuses a page whose total_cnt is missing or not a whole number', async () => {
    const full = Array.from({ length: 10 }, (_, index) => exit({ deposit_cnt: index }));
    const listing = (body: Record<string, unknown>): IndexerResponse => ({
      ok: true,
      status: 200,
      json: async () => body
    });
    await expect(
      fetchIndexedDeposits('https://indexer/api', ME, async () => listing({ deposits: full }))
    ).rejects.toThrow('total_cnt');
    for (const total_cnt of ['nope', '', '   ', -1, '-2', 1.5, '1.5']) {
      await expect(
        fetchIndexedDeposits('https://indexer/api', ME, async () => listing({ deposits: full, total_cnt }))
      ).rejects.toThrow('total_cnt');
    }
  });

  it('reads a numeric total_cnt', async () => {
    const first = Array.from({ length: 10 }, (_, index) => exit({ deposit_cnt: index }));
    const urls: string[] = [];
    const read = jest.fn(async (url: string) => {
      urls.push(url);
      const deposits = url.endsWith('offset=0') ? first : [exit({ deposit_cnt: 10 }), exit({ deposit_cnt: 11 })];
      return { ok: true, status: 200, json: async () => ({ deposits, total_cnt: 12 }) };
    });
    const found = await fetchIndexedDeposits('https://indexer/api', ME, read);
    expect(found.map(deposit => deposit.deposit_cnt)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(urls).toEqual([
      `https://indexer/api/bridges/${ME}?limit=10&offset=0`,
      `https://indexer/api/bridges/${ME}?limit=10&offset=10`
    ]);
    await expect(
      fetchIndexedDeposits('https://indexer/api', ME, async () => ({
        ok: true,
        status: 200,
        json: async () => ({ deposits: [], total_cnt: 0 })
      }))
    ).resolves.toEqual([]);
  });
});

describe('whether a broadcast claim is sent', () => {
  function txHash(body: string): Hex {
    const value = `0x${body}`;
    if (!isHex(value)) throw new Error('fixture hash is not hex');
    return value;
  }

  const pending = txHash('ab'.repeat(32));

  it('a key with a transaction pending sends no claim', () => {
    const args = { pendingClaim: undefined, step: 'claim' as const, attempts: 0, claimed: false };
    expect(shouldBroadcastClaim({ ...args, keyIdle: true })).toBe(true);
    expect(shouldBroadcastClaim({ ...args, keyIdle: false })).toBe(false);
    expect(shouldBroadcastClaim({ ...args, keyIdle: undefined })).toBe(false);
  });

  it('a pending claim is not broadcast again', () => {
    const ready = { pendingClaim: undefined, step: 'claim' as const, attempts: 0, claimed: false, keyIdle: true };
    expect(shouldBroadcastClaim({ ...ready, pendingClaim: pending })).toBe(false);
    expect(shouldBroadcastClaim(ready)).toBe(true);
    expect(shouldBroadcastClaim({ ...ready, attempts: SELF_CLAIM_ATTEMPTS })).toBe(false);
    expect(shouldBroadcastClaim({ ...ready, claimed: true })).toBe(false);
    expect(shouldBroadcastClaim({ ...ready, step: 'wait' })).toBe(false);
    expect(shouldBroadcastClaim({ ...ready, claimed: undefined })).toBe(false);
  });
});

describe('a broadcast claim whose receipt wait rejects', () => {
  function txHash(body: string): Hex {
    const value = `0x${body}`;
    if (!isHex(value)) throw new Error('fixture hash is not hex');
    return value;
  }

  const chain = defineChain({
    id: 1,
    name: 'Ethereum',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: ['http://127.0.0.1:8545'] } }
  });

  function merkleProof(): {
    main_exit_root: string;
    rollup_exit_root: string;
    merkle_proof: string[];
    rollup_merkle_proof: string[];
  } {
    const word = `0x${'22'.repeat(32)}`;
    return { main_exit_root: word, rollup_exit_root: word, merkle_proof: [], rollup_merkle_proof: [] };
  }

  function claim(): Promise<Hex> {
    return claimAgglayerOnEthereum({
      key: txHash('11'.repeat(32)),
      chain,
      rpcUrl: 'http://127.0.0.1:8545',
      bridge: getAddress(BRIDGE),
      indexerUrl: 'https://indexer.example',
      deposit: exit()
    });
  }

  beforeEach(() => {
    mockWriteContract.mockReset();
    mockWaitForReceipt.mockReset();
    jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(JSON.stringify({ proof: merkleProof() }), { status: 200 }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns the hash once the receipt lands', async () => {
    const broadcast = txHash('cd'.repeat(32));
    mockWriteContract.mockResolvedValue(broadcast);
    mockWaitForReceipt.mockResolvedValue({ status: 'success' });
    await expect(claim()).resolves.toBe(broadcast);
  });

  it('a write that never broadcast stays a plain error', async () => {
    mockWriteContract.mockRejectedValue(new Error('replacement underpriced'));
    const error = await claim().then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error('expected an error');
    expect(error).not.toBeInstanceOf(AgglayerClaimPendingError);
    expect(error.message).toBe('replacement underpriced');
    expect(mockWaitForReceipt).not.toHaveBeenCalled();
  });

  it('a receipt wait keeps the broadcast hash', async () => {
    const broadcast = txHash('ab'.repeat(32));
    const waited = new Error('receipt wait rejected');
    mockWriteContract.mockResolvedValue(broadcast);
    mockWaitForReceipt.mockRejectedValue(waited);
    const error = await claim().then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(AgglayerClaimPendingError);
    if (!(error instanceof AgglayerClaimPendingError)) throw new Error('expected AgglayerClaimPendingError');
    expect(error.hash).toBe(broadcast);
    expect(error.message).toBe(waited.message);
    expect(mockWaitForReceipt).toHaveBeenCalledWith({ hash: broadcast });
  });

  it('a proof the indexer refuses is not sent and spends no write', async () => {
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('busy', { status: 503 }));
    await expect(claim()).rejects.toBeInstanceOf(AgglayerClaimNotSentError);
    expect(mockWriteContract).not.toHaveBeenCalled();
  });

  it('a proof body the claim cannot be built from is not sent and spends no write', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => new Response(JSON.stringify({}), { status: 200 }))
      .mockImplementationOnce(
        async () =>
          new Response(JSON.stringify({ proof: { ...merkleProof(), main_exit_root: 'not hex' } }), { status: 200 })
      );
    await expect(claim()).rejects.toBeInstanceOf(AgglayerClaimNotSentError);
    await expect(claim()).rejects.toBeInstanceOf(AgglayerClaimNotSentError);
    expect(mockWriteContract).not.toHaveBeenCalled();
  });
});

describe('AggLayer nightly deposit', () => {
  const zero = '0x0000000000000000000000000000000000000000';
  const sender = '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A';
  const wei = 1_000_000_000_000n;
  const recordMined = jest.fn();
  const recordDeadlineExpired = jest.fn<void, []>();
  const chain = defineChain({
    id: 1,
    name: 'Ethereum',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: ['http://127.0.0.1:8545'] } }
  });

  const deposit = (
    onVerifiedRevert?: ReturnType<typeof jest.fn>,
    verifiedRevertDeadlineAtMs?: number,
    latestDepositAtMs = Date.now() + 60_000
  ) => {
    const options = {
      key: `0x${'11'.repeat(32)}` as const,
      chain,
      rpcUrl: 'http://127.0.0.1:8545',
      bridge: getAddress(BRIDGE),
      rollupId: 30,
      midenAddress: 'fixture',
      wei,
      latestDepositAtMs,
      verifiedRevertDeadlineAtMs,
      onMined: recordMined,
      onDepositDeadlineExpired: recordDeadlineExpired,
      ...(onVerifiedRevert && { onVerifiedRevert })
    };
    return bridgeEthToMiden(options);
  };

  const blockHash = `0x${'12'.repeat(32)}` as const;
  const blockNumber = 22_000_000n;
  const canonicalBlock = { number: blockNumber, hash: blockHash, transactions: [CLAIM] };
  const parentBlock = { number: blockNumber + 1n, hash: `0x${'34'.repeat(32)}` as const, parentHash: blockHash };
  const finalizedBlock = {
    number: blockNumber + 2n,
    hash: `0x${'56'.repeat(32)}` as const,
    parentHash: parentBlock.hash
  };
  const originalDeposit = {
    hash: CLAIM,
    blockHash,
    blockNumber,
    transactionIndex: 0,
    from: sender,
    to: getAddress(BRIDGE),
    chainId: 1,
    nonce: 42,
    type: 'eip1559',
    gas: 236_737n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 100_000_000n,
    value: wei,
    input: encodeFunctionData({
      abi: AGGLAYER_BRIDGE_ABI,
      functionName: 'bridgeAsset',
      args: [30, zero, wei, zero, true, '0x']
    })
  };
  const revertedReceipt = {
    status: 'reverted',
    transactionHash: CLAIM,
    blockHash,
    blockNumber,
    transactionIndex: 0,
    from: sender,
    to: getAddress(BRIDGE),
    gasUsed: 211_000n,
    effectiveGasPrice: 1_000_000_000n,
    logs: []
  };

  function returnedRevert(receipt = revertedReceipt) {
    mockWaitForReceipt.mockResolvedValue(receipt);
    mockGetTransactionReceipt.mockResolvedValue(receipt);
  }

  beforeEach(() => {
    mockEstimateContractGas.mockReset().mockResolvedValue(189_389n);
    mockWriteContract.mockReset().mockResolvedValue(CLAIM);
    mockWaitForReceipt.mockReset().mockResolvedValue({ transactionHash: CLAIM, status: 'success' });
    mockGetChainId.mockReset().mockResolvedValue(1);
    mockGetTransactionCount.mockReset().mockResolvedValue(originalDeposit.nonce);
    mockGetTransaction.mockReset().mockResolvedValue(originalDeposit);
    mockGetTransactionReceipt.mockReset().mockResolvedValue(revertedReceipt);
    mockGetBlock
      .mockReset()
      .mockImplementation(async ({ blockTag, blockHash: requestedHash }) =>
        blockTag === 'finalized' ? finalizedBlock : requestedHash === parentBlock.hash ? parentBlock : canonicalBlock
      );
    recordMined.mockReset();
    recordDeadlineExpired.mockReset();
  });

  it('estimates the exact deposit and sends it with rounded-up gas headroom', async () => {
    const onVerifiedRevert = jest.fn();
    await expect(deposit(onVerifiedRevert)).resolves.toBe(CLAIM);
    expect(mockEstimateContractGas).toHaveBeenCalledTimes(1);
    const request = mockEstimateContractGas.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      account: expect.objectContaining({ address: sender }),
      address: getAddress(BRIDGE),
      functionName: 'bridgeAsset',
      args: [30, zero, wei, zero, true, '0x'],
      value: wei
    });
    expect(mockWriteContract).toHaveBeenCalledTimes(1);
    expect(mockWriteContract).toHaveBeenCalledWith({ ...request, gas: 236_737n });
    expect(mockWaitForReceipt).toHaveBeenCalledWith({ hash: CLAIM });
    expect(recordMined.mock.calls).toEqual([[CLAIM]]);
    expect(onVerifiedRevert).not.toHaveBeenCalled();
  });

  it.each([
    { timing: 'the deadline has already passed', start: 2_001, afterEstimate: 2_001 },
    { timing: 'gas estimation reaches the deadline', start: 1_999, afterEstimate: 2_000 }
  ])('sends no AggLayer deposit when $timing', async ({ start, afterEstimate }) => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    try {
      mockEstimateContractGas.mockImplementationOnce(async () => {
        clock.mockReturnValue(afterEstimate);
        return 189_389n;
      });
      const result = await deposit(undefined, undefined, 2_000).catch((error: unknown) => error);
      expect(mockWriteContract.mock.calls).toHaveLength(0);
      expect(mockWaitForReceipt).not.toHaveBeenCalled();
      expect(recordMined).not.toHaveBeenCalled();
      expect(result).toBeInstanceOf(Error);
      expect(recordDeadlineExpired).toHaveBeenCalledTimes(1);
      expect(mockEstimateContractGas).toHaveBeenCalledTimes(1);
      expect(recordDeadlineExpired.mock.invocationCallOrder[0]).toBeGreaterThan(
        mockEstimateContractGas.mock.invocationCallOrder[0] ?? Infinity
      );
    } finally {
      clock.mockRestore();
    }
  });

  it('sends one AggLayer deposit while the deadline is still open', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1_999);
    try {
      await expect(deposit(undefined, undefined, 2_000)).resolves.toBe(CLAIM);
      expect(mockWriteContract).toHaveBeenCalledTimes(1);
      expect(recordDeadlineExpired).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('does not record an expired deadline when the cutoff itself is invalid', async () => {
    await expect(deposit(undefined, undefined, Number.NaN)).rejects.toThrow();
    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(recordDeadlineExpired).not.toHaveBeenCalled();
  });

  it('accepts a padded gas limit equal to the reserved gas', async () => {
    mockEstimateContractGas.mockResolvedValue(480_000n);
    await expect(deposit()).resolves.toBe(CLAIM);
    expect(mockWriteContract).toHaveBeenCalledWith(expect.objectContaining({ gas: 600_000n }));
  });

  it('refuses a deposit when the padded gas would exceed the reserve', async () => {
    mockEstimateContractGas.mockResolvedValue(480_001n);
    await expect(deposit()).rejects.toThrow('AggLayer deposit gas exceeds the nightly reserve');
    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(mockWaitForReceipt).not.toHaveBeenCalled();
  });

  it('refuses a nonpositive estimate', async () => {
    mockEstimateContractGas.mockResolvedValue(0n);
    await expect(deposit()).rejects.toThrow('AggLayer deposit gas estimate is invalid');
    expect(mockWriteContract).not.toHaveBeenCalled();
  });

  it('refuses a deposit when gas estimation fails and keeps RPC details private', async () => {
    mockEstimateContractGas.mockRejectedValue(new Error('private RPC details'));
    await expect(deposit(undefined, undefined, Date.now() - 1)).rejects.toThrow(
      /^Could not estimate gas for the AggLayer deposit$/
    );
    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(recordDeadlineExpired).not.toHaveBeenCalled();
  });

  it('rejects a mined revert before returning a deposit hash', async () => {
    mockWaitForReceipt.mockResolvedValue({ transactionHash: CLAIM, status: 'reverted' });
    await expect(deposit()).rejects.toThrow(/^AggLayer deposit reverted on Ethereum$/);
    expect(mockWaitForReceipt).toHaveBeenCalledWith({ hash: CLAIM });
  });

  it('keeps RPC details private when the deposit broadcast fails', async () => {
    mockWriteContract.mockRejectedValue(new Error('private RPC details'));
    await expect(deposit()).rejects.toThrow(/^Could not submit the AggLayer deposit$/);
    expect(mockWaitForReceipt).not.toHaveBeenCalled();
    expect(recordDeadlineExpired).not.toHaveBeenCalled();
  });

  it('records the original hash for a mined revert before rejecting', async () => {
    mockWaitForReceipt.mockResolvedValue({ transactionHash: CLAIM, status: 'reverted' });
    await expect(deposit()).rejects.toThrow(/^AggLayer deposit reverted on Ethereum$/);
    expect(recordMined).toHaveBeenCalledTimes(1);
    expect(recordMined).toHaveBeenCalledWith(CLAIM);
    expect(recordMined.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockWaitForReceipt.mock.invocationCallOrder[0] ?? 0
    );
  });

  it('records a finalized original deposit revert exactly once and still rejects', async () => {
    returnedRevert();
    const onVerifiedRevert = jest.fn();

    await expect(deposit(onVerifiedRevert)).rejects.toThrow(/^AggLayer deposit reverted on Ethereum$/);

    expect(onVerifiedRevert).toHaveBeenCalledTimes(1);
    expect(onVerifiedRevert).toHaveBeenCalledWith({
      hash: CLAIM,
      feeWei: revertedReceipt.gasUsed * revertedReceipt.effectiveGasPrice
    });
    expect(mockWriteContract).toHaveBeenCalledTimes(1);
  });

  it('holds a reverted deposit when the finalized head does not descend from its reported block', async () => {
    const otherBlockHash = `0x${'78'.repeat(32)}` as const;
    returnedRevert();
    mockGetBlock.mockImplementation(async ({ blockTag, blockHash: requestedHash }) => {
      if (blockTag === 'finalized') return finalizedBlock;
      if (requestedHash === parentBlock.hash) return { ...parentBlock, parentHash: otherBlockHash };
      if (requestedHash === otherBlockHash) return { ...canonicalBlock, hash: otherBlockHash };
      return canonicalBlock;
    });
    const onVerifiedRevert = jest.fn();

    await expect(deposit(onVerifiedRevert)).rejects.toThrow(/^AggLayer deposit reverted on Ethereum$/);

    expect(onVerifiedRevert).not.toHaveBeenCalled();
    expect(mockWriteContract).toHaveBeenCalledTimes(1);
  });

  it('keeps a revert unresolved when its block exceeds the finalized ancestry search limit', async () => {
    returnedRevert();
    mockGetBlock.mockResolvedValue({ ...finalizedBlock, number: blockNumber + 129n });
    const onVerifiedRevert = jest.fn();

    await expect(deposit(onVerifiedRevert)).rejects.toThrow(/^AggLayer deposit reverted on Ethereum$/);

    expect(mockGetBlock.mock.calls).toEqual([[{ blockTag: 'finalized' }]]);
    expect(onVerifiedRevert).not.toHaveBeenCalled();
    expect(mockWriteContract).toHaveBeenCalledTimes(1);
  });

  it('waits for finality within the proof deadline without another deposit write', async () => {
    jest.useFakeTimers();
    try {
      returnedRevert();
      mockGetBlock.mockResolvedValueOnce({ number: blockNumber - 1n });
      const onVerifiedRevert = jest.fn();
      const failure = expect(deposit(onVerifiedRevert, Date.now() + 30_000)).rejects.toThrow(
        /^AggLayer deposit reverted on Ethereum$/
      );

      await jest.advanceTimersByTimeAsync(1);
      expect(onVerifiedRevert).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(10_000);
      await failure;

      expect(onVerifiedRevert).toHaveBeenCalledTimes(1);
      expect(mockWriteContract).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('retries a failed parent block read from a fresh finalized head without another deposit write', async () => {
    jest.useFakeTimers();
    try {
      returnedRevert();
      mockGetBlock.mockResolvedValueOnce(finalizedBlock).mockRejectedValueOnce(new Error('temporary RPC failure'));
      const onVerifiedRevert = jest.fn();
      const failure = expect(deposit(onVerifiedRevert, Date.now() + 30_000)).rejects.toThrow(
        /^AggLayer deposit reverted on Ethereum$/
      );

      await jest.advanceTimersByTimeAsync(0);
      expect(mockGetBlock.mock.calls).toEqual([[{ blockTag: 'finalized' }], [{ blockHash: parentBlock.hash }]]);
      expect(onVerifiedRevert).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(10_000);
      await failure;

      expect(onVerifiedRevert.mock.calls).toEqual([
        [{ hash: CLAIM, feeWei: revertedReceipt.gasUsed * revertedReceipt.effectiveGasPrice }]
      ]);
      expect(mockGetBlock.mock.calls.slice(2)).toEqual([
        [{ blockTag: 'finalized' }],
        [{ blockHash: parentBlock.hash }],
        [{ blockHash }]
      ]);
      expect(mockWriteContract).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps a deposit revert unresolved when its proof deadline expires', async () => {
    jest.useFakeTimers();
    try {
      returnedRevert();
      mockGetBlock.mockResolvedValue({ number: blockNumber - 1n });
      const onVerifiedRevert = jest.fn();
      const failure = expect(deposit(onVerifiedRevert, Date.now() + 1_000)).rejects.toThrow(
        /^AggLayer deposit reverted on Ethereum$/
      );

      await jest.advanceTimersByTimeAsync(1_000);
      await failure;

      expect(onVerifiedRevert).not.toHaveBeenCalled();
      expect(mockWriteContract).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    [
      'an unfinalized block',
      () =>
        mockGetBlock.mockImplementation(async ({ blockTag }) =>
          blockTag === 'finalized' ? { number: blockNumber - 1n } : canonicalBlock
        )
    ],
    [
      'a noncanonical block',
      () =>
        mockGetBlock.mockImplementation(async ({ blockTag, blockHash: requestedHash }) =>
          blockTag === 'finalized'
            ? finalizedBlock
            : requestedHash === parentBlock.hash
              ? parentBlock
              : { ...canonicalBlock, hash: CLAIM }
        )
    ],
    [
      'a discontinuous finalized block height',
      () =>
        mockGetBlock.mockImplementation(async ({ blockTag, blockHash: requestedHash }) =>
          blockTag === 'finalized'
            ? finalizedBlock
            : requestedHash === parentBlock.hash
              ? { ...parentBlock, number: blockNumber }
              : canonicalBlock
        )
    ],
    ['an Ethereum chain mismatch', () => mockGetChainId.mockResolvedValue(8453)],
    [
      'a wrong sender',
      () => {
        mockGetTransaction.mockResolvedValue({ ...originalDeposit, from: ME });
        returnedRevert({ ...revertedReceipt, from: ME });
      }
    ],
    [
      'a wrong bridge',
      () => {
        mockGetTransaction.mockResolvedValue({ ...originalDeposit, to: ME });
        returnedRevert({ ...revertedReceipt, to: ME });
      }
    ],
    [
      'a wrong recipient in the calldata',
      () =>
        mockGetTransaction.mockResolvedValue({
          ...originalDeposit,
          input: encodeFunctionData({
            abi: AGGLAYER_BRIDGE_ABI,
            functionName: 'bridgeAsset',
            args: [30, ME, wei, zero, true, '0x']
          })
        })
    ],
    ['a wrong value', () => mockGetTransaction.mockResolvedValue({ ...originalDeposit, value: wei + 1n })],
    ['an oversized gas charge', () => returnedRevert({ ...revertedReceipt, gasUsed: originalDeposit.gas + 1n })],
    [
      'a gas price above the cap',
      () => returnedRevert({ ...revertedReceipt, effectiveGasPrice: originalDeposit.maxFeePerGas + 1n })
    ]
  ])('cannot record a verified revert with %s', async (_reason, invalidateEvidence) => {
    returnedRevert();
    invalidateEvidence();
    const onVerifiedRevert = jest.fn();

    await expect(deposit(onVerifiedRevert)).rejects.toThrow();

    expect(onVerifiedRevert).not.toHaveBeenCalled();
    expect(mockWriteContract).toHaveBeenCalledTimes(1);
  });

  it.each(['success', 'reverted'])(
    'rejects a replacement receipt with %s status without recording the submitted hash',
    async status => {
      mockWaitForReceipt.mockResolvedValue({ transactionHash: `0x${'22'.repeat(32)}`, status });
      const onVerifiedRevert = jest.fn();
      await expect(deposit(onVerifiedRevert)).rejects.toThrow(/^Could not confirm the AggLayer deposit on Ethereum$/);
      expect(recordMined).not.toHaveBeenCalled();
      expect(onVerifiedRevert).not.toHaveBeenCalled();
      expect(mockWriteContract).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps RPC details private when the deposit receipt cannot be read', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1_999);
    try {
      mockWaitForReceipt.mockImplementationOnce(async () => {
        clock.mockReturnValue(2_000);
        throw new Error('private RPC details');
      });
      await expect(deposit(undefined, undefined, 2_000)).rejects.toThrow(
        /^Could not confirm the AggLayer deposit on Ethereum$/
      );
      expect(mockWriteContract).toHaveBeenCalledTimes(1);
      expect(recordMined).not.toHaveBeenCalled();
      expect(recordDeadlineExpired).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });
});
