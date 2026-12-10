/** @jest-environment node */
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  pad,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex
} from 'viem';

import {
  agglayerEstimateBody,
  depositAddressMoneyProblems,
  legSampleIdentities,
  nativeFeeCapAnalysis,
  parseRelayAccountAuthorization,
  parseRelayChains,
  parseRelayEstimate,
  parseRelayHealth,
  planDepositAddressLegs,
  pollRelayedArrivals,
  relayedBatchFacts,
  relayFeeCapMicros,
  relayFeeCheckApplies,
  relayFeeVerdict,
  type RelayLog
} from './mainnet-deposit-address-plan';
import { CALIBUR_ABI, type BatchCall } from '../../../src/lib/evm-relay/batch/calibur';
import { buildFeeCall } from '../../../src/lib/evm-relay/batch/fee';
import { parseBridgeConfig, type BridgeConfig } from '../../../src/lib/remote-config/schema';

const EXECUTOR = '0x1111111111111111111111111111111111111111';
const RECIPIENT = '0x2222222222222222222222222222222222222222';
const RELAY = '0x3333333333333333333333333333333333333333';
const BRIDGE = '0x2a3dd3eb832af982ec71669e178424b10dca2ede';
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const POLYGON_USDC = '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359';
const ARC_USDC = '0x3600000000000000000000000000000000000000';
const ROUTER = '0x4444444444444444444444444444444444444444';

/** The chains of the published mainnet document (version 24) that the job can use. */
function mainnetConfig(): BridgeConfig {
  const usdcxExecutor = (usdc: string, domain: number) => ({
    domain,
    deposit: {
      route: 'executor',
      tokenMessenger: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
      tokenMessengerWithFees: '0x71f54F818671cD0D7ea140Da213e5C8b5C92a408',
      executorChain: 'arc'
    },
    depositEnabled: true,
    withdrawalEnabled: true,
    tokens: { USDC: { contractAddress: usdc } }
  });
  const epochUsdc = (usdc: string) => ({
    depositEnabled: true,
    withdrawalEnabled: true,
    tokens: {
      USDC: { contractAddress: usdc, midenSymbol: 'USDCX' },
      ETH: { contractAddress: zeroAddress }
    }
  });
  const parsed = parseBridgeConfig(
    {
      network: 'mainnet',
      version: 24,
      features: { earn: false, nearIntents: false, fastBridge: true, bridgeIn: true, bridgeOut: true },
      'bridge-providers': {
        epoch: {
          allocatorUrl: 'https://mainnet-api.epochprotocol.xyz',
          positionsUrl: 'https://positions-mainnet.epochprotocol.xyz'
        },
        agglayer: { indexerUrl: 'https://bridge-cedar-miden.eu-north-3.gateway.fm/api' },
        usdcx: {
          midenDomain: 10007,
          attestationUrl: 'https://xreserve-api.circle.com',
          irisUrl: 'https://iris-api.circle.com'
        }
      },
      supportedEvmChains: {
        arc: {
          chainId: 5042,
          bridges: {
            usdcx: {
              domain: 26,
              deposit: { route: 'xreserve', xReserve: '0x8888888199b2Df864bf678259607d6D5EBb4e3Ce' },
              executor: {
                address: '0xFa7be2f04F3Ad4ca969260729c6d45B5625984A7',
                handler: '0x16529813203f77e036576666336554a1210dce4d'
              },
              depositEnabled: true,
              withdrawalEnabled: true,
              tokens: { USDC: { contractAddress: ARC_USDC } }
            }
          }
        },
        ethereum: {
          chainId: 1,
          bridges: {
            epoch: epochUsdc('0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'),
            agglayer: {
              depositEnabled: true,
              withdrawalEnabled: true,
              contractAddress: BRIDGE,
              midenBridgeId: '0x69980662db6f43915a1f4750adabd3'
            },
            usdcx: usdcxExecutor('0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 0)
          }
        },
        base: {
          chainId: 8453,
          bridges: { epoch: epochUsdc(BASE_USDC), usdcx: usdcxExecutor(BASE_USDC, 6) }
        },
        polygon: { chainId: 137, bridges: { epoch: epochUsdc(POLYGON_USDC) } }
      }
    },
    'mainnet'
  );
  if (parsed === null) throw new Error('the test document does not parse');
  return parsed;
}

describe('the relay answers', () => {
  it('reads /healthz and refuses another shape', () => {
    expect(parseRelayHealth({ ok: true, revision: 'abc123' })).toEqual({ revision: 'abc123' });
    expect(() => parseRelayHealth({ ok: false, revision: 'abc' })).toThrow();
    expect(() => parseRelayHealth({ ok: true })).toThrow();
  });

  it('reads /v1/chains with the executor in lower case', () => {
    expect(
      parseRelayChains({ mode: 'deduct', executor: EXECUTOR.toUpperCase().replace('0X', '0x'), chains: [1, 8453] })
    ).toEqual({ mode: 'deduct', executor: EXECUTOR, chains: [1, 8453] });
  });

  it.each([
    ['an unknown mode', { mode: 'free', executor: EXECUTOR, chains: [] }],
    ['a bad executor', { mode: 'sponsor', executor: '0x12', chains: [] }],
    ['a chain that is not an integer', { mode: 'sponsor', executor: EXECUTOR, chains: [1.5] }],
    ['no chain list', { mode: 'sponsor', executor: EXECUTOR }]
  ])('refuses %s', (_name, body) => {
    expect(() => parseRelayChains(body)).toThrow();
  });
});

describe('the relay account and estimate', () => {
  it('reads needsAuthorization', () => {
    expect(parseRelayAccountAuthorization({ needsAuthorization: true, mode: 'deduct' })).toBe(true);
    expect(() => parseRelayAccountAuthorization({ needsAuthorization: 'yes' })).toThrow();
  });

  it('reads the fee and the quote gas of an estimate', () => {
    expect(parseRelayEstimate({ chainId: 1, fee: '448500000000000', gas: '300000', token: zeroAddress })).toEqual({
      fee: 448_500_000_000_000n,
      gas: 300_000n
    });
    expect(() => parseRelayEstimate({ fee: 1, gas: '1' })).toThrow();
    expect(() => parseRelayEstimate({ fee: '0', gas: '1' })).toThrow();
  });

  it('builds the AggLayer batch the way the wallet does', () => {
    const body = agglayerEstimateBody({
      chainId: 1,
      relayAddress: RELAY,
      bridge: BRIDGE,
      rollupId: 30,
      destination: RELAY,
      amount: 1n,
      authorization: true
    });
    expect(body).toMatchObject({ chainId: 1, evmAddress: RELAY, feeToken: zeroAddress, authorization: true });
    const calls = body.calls;
    if (!Array.isArray(calls)) throw new Error('no calls');
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call).toMatchObject({ to: BRIDGE, value: '1' });
    const decoded = decodeFunctionData({
      abi: parseAbi(['function bridgeAsset(uint32,address,uint256,address,bool,bytes) payable']),
      data: Reflect.get(call, 'data')
    });
    expect(decoded.args).toEqual([30, getAddress(RELAY), 1n, zeroAddress, true, '0x']);
  });
});

describe('planDepositAddressLegs', () => {
  it('takes the cheapest served chain of each route, cheapest route first', () => {
    const plan = planDepositAddressLegs(
      mainnetConfig(),
      { mode: 'deduct', executor: EXECUTOR, chains: [1, 137, 5042, 8453] },
      EXECUTOR
    );
    expect(plan.skipped).toEqual([]);
    expect(plan.legs.map(leg => [leg.route, leg.chainId, leg.tokenKey, leg.token.address, leg.feeCapMicros])).toEqual([
      ['usdcx', 5042, 'CIRCLE_USDC', ARC_USDC, 50_000n],
      ['epoch', 8453, 'CIRCLE_USDC', BASE_USDC, 50_000n],
      ['agglayer', 1, 'ETH', zeroAddress, 500_000n]
    ]);
    expect(plan.legs.map(leg => [leg.amountText, leg.amountBaseUnits, leg.token.decimals])).toEqual([
      ['2', 2_000_000n, 6],
      ['2', 2_000_000n, 6],
      ['0.0005', 500_000_000_000_000n, 18]
    ]);
  });

  it('moves to the next chain the relay serves, and names the Epoch-only USDC token', () => {
    const plan = planDepositAddressLegs(
      mainnetConfig(),
      { mode: 'sponsor', executor: EXECUTOR, chains: [137, 8453] },
      EXECUTOR
    );
    expect(plan.legs.map(leg => [leg.route, leg.chainId, leg.tokenKey])).toEqual([
      ['usdcx', 8453, 'CIRCLE_USDC'],
      ['epoch', 8453, 'CIRCLE_USDC']
    ]);
    expect(plan.skipped).toEqual([{ route: 'agglayer', reason: '1: the relay does not serve the chain' }]);
    const polygon = planDepositAddressLegs(
      mainnetConfig(),
      { mode: 'sponsor', executor: EXECUTOR, chains: [137] },
      EXECUTOR
    );
    expect(polygon.legs.map(leg => [leg.route, leg.chainId, leg.tokenKey])).toEqual([['epoch', 137, 'EPOCH_USDC']]);
  });

  it('plans nothing when the relay executor is not the configured one', () => {
    const plan = planDepositAddressLegs(
      mainnetConfig(),
      { mode: 'deduct', executor: RECIPIENT, chains: [1] },
      EXECUTOR
    );
    expect(plan.legs).toEqual([]);
    expect(plan.skipped.map(skip => skip.route)).toEqual(['usdcx', 'epoch', 'agglayer']);
  });
});

describe('the relay fee limit', () => {
  it('is analysed only for an AggLayer leg of a relay that charges a fee', () => {
    // A sponsor-mode relay answers POST /v1/estimate with 400 fee_not_needed, so asking it would skip the leg.
    expect(relayFeeCheckApplies('agglayer', 'deduct')).toBe(true);
    expect(relayFeeCheckApplies('agglayer', 'sponsor')).toBe(false);
    expect(relayFeeCheckApplies('epoch', 'deduct')).toBe(false);
    expect(relayFeeCheckApplies('usdcx', 'sponsor')).toBe(false);
  });

  it('takes 0.50 USD on Ethereum and 0.05 USD elsewhere', () => {
    expect(relayFeeCapMicros(1)).toBe(500_000n);
    expect(relayFeeCapMicros(8453)).toBe(50_000n);
    expect(relayFeeCapMicros(5042)).toBe(50_000n);
  });

  it('sends only below 80 % of the limit', () => {
    const usdc = (fee: bigint) => relayFeeVerdict({ fee, decimals: 6, usdMicros: 1_000_000n, capMicros: 50_000n });
    expect(usdc(40_000n).verdict).toBe('within');
    expect(usdc(40_001n).verdict).toBe('near-cap');
    expect(usdc(50_000n).verdict).toBe('near-cap');
    expect(usdc(50_001n)).toEqual({ feeUsdMicros: 50_001n, capMicros: 50_000n, verdict: 'refused' });
  });

  it('gives the gas price at which the Ethereum limit refuses an AggLayer batch', () => {
    // 300 000 quote gas at 1.3 gwei and 1 610 USD for one ETH: 0.000448 ETH, about 0.72 USD.
    const now = nativeFeeCapAnalysis({
      gas: 300_000n,
      gasPriceWei: 1_300_000_000n,
      nativeUsdMicros: 1_610_000_000n,
      capMicros: 500_000n
    });
    expect(now.feeWei).toBe(448_500_000_000_000n);
    expect(now.feeUsdMicros).toBe(722_085n);
    expect(now.refused).toBe(true);
    // The limit accepts this gas up to about 0.90 gwei.
    expect(now.refusalGasPriceWei).toBe(900_171_032n);
    const atLimit = nativeFeeCapAnalysis({
      gas: 300_000n,
      gasPriceWei: now.refusalGasPriceWei,
      nativeUsdMicros: 1_610_000_000n,
      capMicros: 500_000n
    });
    expect(atLimit.refused).toBe(false);
    expect(
      nativeFeeCapAnalysis({
        gas: 300_000n,
        gasPriceWei: now.refusalGasPriceWei + 1n,
        nativeUsdMicros: 1_610_000_000n,
        capMicros: 500_000n
      }).refused
    ).toBe(true);
  });

  it('refuses input that has no meaning', () => {
    expect(() => nativeFeeCapAnalysis({ gas: 0n, gasPriceWei: 1n, nativeUsdMicros: 1n, capMicros: 1n })).toThrow();
  });
});

function executeInput(calls: BatchCall[]): Hex {
  return encodeFunctionData({
    abi: CALIBUR_ABI,
    functionName: 'execute',
    args: [
      {
        batchedCall: { calls, revertOnFailure: true },
        nonce: 1n,
        keyHash: `0x${'0'.repeat(64)}`,
        executor: EXECUTOR,
        deadline: 2_000_000_000n
      },
      encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], ['0x1234', '0x'])
    ]
  });
}

function transferLog(token: string, from: Address, to: Address, value: bigint): RelayLog {
  const [signature] = encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer' });
  return {
    address: token,
    topics: [signature, pad(from), pad(to)],
    data: encodeAbiParameters([{ type: 'uint256' }], [value])
  };
}

describe('relayedBatchFacts', () => {
  const bridgeCall = (value: bigint): BatchCall => ({ to: BRIDGE, value, data: '0xabcdef' });

  it('reads a native batch: the deposit value and the fee call', () => {
    const fee = buildFeeCall({ token: zeroAddress, recipient: RECIPIENT, amount: 300_000_000_000_000n });
    const facts = relayedBatchFacts({
      input: executeInput([bridgeCall(200_000_000_000_000n), fee]),
      logs: [],
      relayAddress: RELAY,
      token: zeroAddress,
      feeRecipient: RECIPIENT
    });
    expect(facts).toEqual({ calls: 2, fee: 300_000_000_000_000n, bridged: 200_000_000_000_000n });
  });

  it('reads a sponsored native batch with no fee call', () => {
    const facts = relayedBatchFacts({
      input: executeInput([bridgeCall(500n)]),
      logs: [],
      relayAddress: RELAY,
      token: zeroAddress,
      feeRecipient: RECIPIENT
    });
    expect(facts).toEqual({ calls: 1, fee: 0n, bridged: 500n });
  });

  it('reads an ERC-20 batch from its transfers out of the relay address', () => {
    const fee = buildFeeCall({ token: BASE_USDC, recipient: RECIPIENT, amount: 12_345n });
    const approve: BatchCall = {
      to: BASE_USDC,
      value: 0n,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ROUTER, 1_987_655n] })
    };
    const facts = relayedBatchFacts({
      input: executeInput([approve, { to: ROUTER, value: 0n, data: '0x01' }, fee]),
      logs: [
        transferLog(BASE_USDC, RELAY, ROUTER, 1_987_655n),
        transferLog(BASE_USDC, RELAY, RECIPIENT, 12_345n),
        // A transfer of another token and a transfer into the relay address do not count.
        transferLog(POLYGON_USDC, RELAY, ROUTER, 99n),
        transferLog(BASE_USDC, ROUTER, RELAY, 7n)
      ],
      relayAddress: RELAY,
      token: BASE_USDC,
      feeRecipient: RECIPIENT
    });
    expect(facts).toEqual({ calls: 3, fee: 12_345n, bridged: 1_987_655n });
  });

  it('refuses an ERC-20 fee call whose transfer is not in the receipt', () => {
    const fee = buildFeeCall({ token: BASE_USDC, recipient: RECIPIENT, amount: 12_345n });
    expect(() =>
      relayedBatchFacts({
        input: executeInput([{ to: ROUTER, value: 0n, data: '0x01' }, fee]),
        logs: [transferLog(BASE_USDC, RELAY, ROUTER, 1_987_655n)],
        relayAddress: RELAY,
        token: BASE_USDC,
        feeRecipient: RECIPIENT
      })
    ).toThrow();
  });

  it('refuses calldata that is not a Calibur execute', () => {
    expect(() =>
      relayedBatchFacts({
        input: '0x12345678',
        logs: [],
        relayAddress: RELAY,
        token: zeroAddress,
        feeRecipient: RECIPIENT
      })
    ).toThrow();
  });
});

describe('depositAddressMoneyProblems', () => {
  it('accepts the typed amount less the exact fee with nothing left', () => {
    expect(depositAddressMoneyProblems({ mode: 'deduct', typed: 100n, fee: 3n, bridged: 97n, residue: 0n })).toEqual(
      []
    );
    expect(depositAddressMoneyProblems({ mode: 'sponsor', typed: 100n, fee: 0n, bridged: 100n, residue: 0n })).toEqual(
      []
    );
  });

  it('names each fact that is wrong', () => {
    expect(depositAddressMoneyProblems({ mode: 'deduct', typed: 100n, fee: 0n, bridged: 90n, residue: 10n })).toEqual([
      '10 base units stay at the relay address',
      'a deduct-mode batch paid no fee',
      'the bridged amount 90 is not the typed amount 100 less the relay fee 0'
    ]);
    expect(depositAddressMoneyProblems({ mode: 'sponsor', typed: 100n, fee: 1n, bridged: 99n, residue: 0n })).toEqual([
      'a sponsor-mode batch paid a fee of 1'
    ]);
  });
});

describe('pollRelayedArrivals', () => {
  /** A fake clock that only `sleep` moves, and a row reader that answers from a script per row. */
  function effects(
    phases: Record<string, (read: number) => { phase?: string; error?: string }>,
    claims: number[] = []
  ) {
    let clock = 0;
    let claimCalls = 0;
    const reads: Record<string, number> = {};
    return {
      reads,
      effects: {
        now: () => clock,
        sync: async () => undefined,
        claim: async () => {
          claimCalls += 1;
          if (claims.includes(claimCalls)) throw new Error('a pending note did not drain');
        },
        readRow: async (rowId: string) => {
          reads[rowId] = (reads[rowId] ?? 0) + 1;
          const script = phases[rowId];
          if (script === undefined) throw new Error(`No script for the row ${rowId}`);
          return script(reads[rowId]);
        },
        sleep: async (ms: number) => {
          clock += ms;
        }
      }
    };
  }

  it('reads every row on each pass, so a slow first leg does not starve a later one', async () => {
    const { effects: fx } = effects({ slow: () => ({ phase: 'claiming' }), fast: () => ({ phase: 'received' }) });
    const result = await pollRelayedArrivals(['slow', 'fast'], { deadline: 60_000, pollMs: 30_000 }, fx);
    expect(result.get('fast')).toEqual({ status: 'arrived' });
    expect(result.get('slow')).toEqual({ status: 'unobserved' });
  });

  it('reads each row once more after the deadline', async () => {
    const { effects: fx, reads } = effects({ late: read => ({ phase: read >= 3 ? 'received' : 'claiming' }) });
    const result = await pollRelayedArrivals(['late'], { deadline: 60_000, pollMs: 30_000 }, fx);
    expect(result.get('late')).toEqual({ status: 'arrived' });
    expect(reads.late).toBe(3);
  });

  it('takes a claim that throws as no note yet', async () => {
    const { effects: fx } = effects({ row: read => ({ phase: read >= 2 ? 'received' : 'claiming' }) }, [1]);
    const result = await pollRelayedArrivals(['row'], { deadline: 60_000, pollMs: 30_000 }, fx);
    expect(result.get('row')).toEqual({ status: 'arrived' });
  });

  it('ends the wait of a failed row and reads it no more', async () => {
    const { effects: fx, reads } = effects({
      failed: () => ({ phase: 'failed', error: 'the claim was refused' }),
      other: read => ({ phase: read >= 2 ? 'received' : 'claiming' })
    });
    const result = await pollRelayedArrivals(['failed', 'other'], { deadline: 120_000, pollMs: 30_000 }, fx);
    expect(result.get('failed')).toEqual({ status: 'failed', error: 'the claim was refused' });
    expect(result.get('other')).toEqual({ status: 'arrived' });
    expect(reads.failed).toBe(1);
  });
});

describe('legSampleIdentities', () => {
  it('samples the native coin of a chain under one identity, as the token of a leg or as its gas', () => {
    const usdcOnEthereum = { chainId: 1, token: { address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' } };
    const ethOnEthereum = { chainId: 1, token: { address: zeroAddress } };
    expect(legSampleIdentities(usdcOnEthereum)).toEqual([
      'evm:1:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
      'evm:1:native'
    ]);
    expect(legSampleIdentities(ethOnEthereum)).toEqual(['evm:1:native']);
  });

  it('takes no gas sample on Arc, whose native coin is its USDC', () => {
    expect(legSampleIdentities({ chainId: 5042, token: { address: ARC_USDC } })).toEqual([`evm:5042:${ARC_USDC}`]);
  });
});
