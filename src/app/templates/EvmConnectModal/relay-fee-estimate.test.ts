import {
  buildCompactDepositCallsFromAllowance,
  createLockTag,
  getAllocatorId
} from '@epoch-protocol/epoch-intents-sdk';
import { type Address, decodeFunctionData, getAddress, type Hex } from 'viem';

import { AGGLAYER_BRIDGE_ABI } from 'lib/agglayer/constant';
import type { CompactLockConfig } from 'lib/epoch/bridge-in-lock-scan';
import type { AgglayerRecoveryConfig } from 'lib/remote-config/schema';
import type { CctpBurnQuote } from 'lib/usdcx/cctp';
import { ERC20_APPROVE_ABI, type UsdcxSourceChain, XRESERVE_ABI } from 'lib/usdcx/constant';
import type { DepositToRemoteArgs } from 'lib/usdcx/deposit';
import { buildDepositForBurnWithHookAndFeesArgs, buildExecutorBurnIntent } from 'lib/usdcx/executor';

import {
  agglayerBridgeArgs,
  agglayerBridgeCalls,
  type AgglayerBridgeInput,
  COMPACT_DEPOSIT_ABI,
  compactLockTagOf,
  erc20ApproveCall,
  ESTIMATE_CLAIM_HASH,
  ESTIMATE_TYPEHASH,
  RELAY_ESTIMATE_UNITS,
  executorDepositCalls,
  relayEstimateCallsOf,
  type RelayEstimateCallsInput,
  xReserveDepositCalls
} from './relay-fee-estimate';

const DESTINATION: Address = '0x00000000000000000000000000000000000000a1';
const RECIPIENT: Hex = `0x${'ab'.repeat(32)}`;
jest.mock('lib/agglayer', () => ({
  ...jest.requireActual('lib/agglayer/constant'),
  midenAddrToEvmAddr: () => '0x00000000000000000000000000000000000000a1'
}));
jest.mock('lib/usdcx/deposit-target', () => ({ usdcxRemoteRecipientFor: () => `0x${'ab'.repeat(32)}` }));

const BRIDGE: Address = '0x00000000000000000000000000000000000000b2';
const TOKEN: Address = '0x00000000000000000000000000000000000000c0';
const NATIVE: Address = '0x0000000000000000000000000000000000000000';
const USDC: Address = '0x00000000000000000000000000000000000000c1';
const X_RESERVE: Address = '0x00000000000000000000000000000000000000d1';

const AGGLAYER: AgglayerRecoveryConfig = {
  chainId: 11155111,
  contractAddress: BRIDGE,
  midenBridgeId: 'bridge',
  indexerUrl: 'https://indexer.test',
  rollupId: 77,
  evmNetworkId: 0
};
const chain = { id: 11155111, name: 'Sepolia', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 } };
const XRESERVE_SOURCE: UsdcxSourceChain = {
  route: 'xreserve',
  chain: { ...chain, rpcUrls: { default: { http: ['https://rpc.test'] } } },
  usdc: USDC,
  domain: 0,
  midenDomain: 10007,
  xReserve: X_RESERVE,
  attestationApi: 'https://attest.test'
};
const EXECUTOR_SOURCE: UsdcxSourceChain = {
  route: 'cctp-executor',
  chain: { ...chain, rpcUrls: { default: { http: ['https://rpc.test'] } } },
  usdc: USDC,
  domain: 0,
  midenDomain: 10007,
  tokenMessengerWithFees: '0x00000000000000000000000000000000000000f1',
  irisApi: 'https://iris.test',
  target: {
    midenDomain: 10007,
    chain: { ...chain, id: 5042002, name: 'Arc Testnet', rpcUrls: { default: { http: ['https://arc.test'] } } },
    domain: 26,
    executor: '0x0000000000000000000000000000000000000a01',
    handler: '0x0000000000000000000000000000000000000a02',
    xReserve: '0x0000000000000000000000000000000000000a03',
    usdc: '0x0000000000000000000000000000000000000a04',
    attestationApi: 'https://attest.test',
    irisApi: 'https://iris.test'
  }
};

const input = (overrides: Partial<RelayEstimateCallsInput> = {}): RelayEstimateCallsInput => ({
  gasMode: 'deduct',
  routes: ['agglayer', 'epoch'],
  token: TOKEN,
  midenAccountId: 'mtst1account',
  agglayer: AGGLAYER,
  usdcxSource: undefined,
  epochLock: undefined,
  ...overrides
});

const COMPACT: Address = '0x00000000000000000000000000000000000000e1';
const EPOCH_LOCK: CompactLockConfig = {
  chainId: 11155111,
  compact: COMPACT,
  allocator: '0x00000000000000000000000000000000000000e2',
  resetPeriod: 3,
  scope: 0
};

/** The calls of the Epoch SDK for the same deposit, with no allowance: the approval and the deposit. */
function sdkDepositCalls(token: Address, tokenType: 'native' | 'erc20') {
  const lockTag = createLockTag(
    BigInt(EPOCH_LOCK.resetPeriod),
    BigInt(EPOCH_LOCK.scope),
    getAllocatorId(EPOCH_LOCK.allocator)
  );
  return buildCompactDepositCallsFromAllowance({
    chainId: EPOCH_LOCK.chainId,
    compactData: {
      arbiter: COMPACT,
      sponsor: COMPACT,
      nonce: 0n,
      expires: 0n,
      id: 0n,
      lockTag,
      token,
      amount: RELAY_ESTIMATE_UNITS
    },
    claimHash: ESTIMATE_CLAIM_HASH,
    typehash: ESTIMATE_TYPEHASH,
    tokenType,
    allowance: 0n,
    compactAddress: COMPACT
  }).map(call => ({ to: call.to.toLowerCase(), value: call.value, data: call.data }));
}

describe('the deposit calls', () => {
  it('encodes an approval', () => {
    const call = erc20ApproveCall(TOKEN, { spender: BRIDGE, value: 5n });
    expect(call).toMatchObject({ to: TOKEN, value: 0n });
    expect(decodeFunctionData({ abi: ERC20_APPROVE_ABI, data: call.data }).args).toEqual([getAddress(BRIDGE), 5n]);
  });

  it('builds the Agglayer approval and bridgeAsset of an ERC-20, and the approval only when it is asked', () => {
    const bridge: AgglayerBridgeInput = {
      bridge: BRIDGE,
      rollupId: 77,
      destination: DESTINATION,
      token: TOKEN,
      amount: 9n,
      native: false
    };
    const { approveCall, depositCall } = agglayerBridgeCalls(bridge, true);

    expect(approveCall).toEqual(erc20ApproveCall(TOKEN, { spender: BRIDGE, value: 9n }));
    expect(depositCall).toMatchObject({ to: BRIDGE, value: 0n });
    expect(decodeFunctionData({ abi: AGGLAYER_BRIDGE_ABI, data: depositCall.data }).args).toEqual([
      77,
      getAddress(DESTINATION),
      9n,
      getAddress(TOKEN),
      true,
      '0x'
    ]);
    expect(agglayerBridgeArgs(bridge)).toEqual([77, DESTINATION, 9n, TOKEN, true, '0x']);
    expect(agglayerBridgeCalls(bridge, false).approveCall).toBeNull();
  });

  it('sends the native coin as the value of bridgeAsset, with no approval', () => {
    const native: AgglayerBridgeInput = {
      bridge: BRIDGE,
      rollupId: 77,
      destination: DESTINATION,
      token: NATIVE,
      amount: 9n,
      native: true
    };
    const { approveCall, depositCall } = agglayerBridgeCalls(native, true);

    expect(approveCall).toBeNull();
    expect(depositCall.value).toBe(9n);
  });

  it('builds the xReserve approval and deposit, and the deposit alone with no approval', () => {
    const args: DepositToRemoteArgs = [7n, 10007, RECIPIENT, USDC, 0n, '0x'];
    const calls = xReserveDepositCalls(USDC, X_RESERVE, args, { spender: X_RESERVE, value: 7n });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(erc20ApproveCall(USDC, { spender: X_RESERVE, value: 7n }));
    expect(decodeFunctionData({ abi: XRESERVE_ABI, data: calls[1]?.data ?? '0x' }).functionName).toBe(
      'depositToRemote'
    );
    expect(xReserveDepositCalls(USDC, X_RESERVE, args, null)).toHaveLength(1);
  });
});

describe('relayEstimateCallsOf', () => {
  it('asks for no estimate in sponsor mode', () => {
    expect(relayEstimateCallsOf(input({ gasMode: 'sponsor' }))).toEqual({});
  });

  it('builds the Agglayer calls with one base unit, and gives Epoch no estimate without its lock settings', () => {
    const calls = relayEstimateCallsOf(input());

    expect(Object.keys(calls)).toEqual(['agglayer']);
    const [approve, deposit] = calls.agglayer ?? [];
    expect(decodeFunctionData({ abi: ERC20_APPROVE_ABI, data: approve?.data ?? '0x' }).args).toEqual([
      getAddress(BRIDGE),
      RELAY_ESTIMATE_UNITS
    ]);
    expect(decodeFunctionData({ abi: AGGLAYER_BRIDGE_ABI, data: deposit?.data ?? '0x' }).args?.[2]).toBe(
      RELAY_ESTIMATE_UNITS
    );
  });

  it('builds only bridgeAsset with a value of one for the native coin', () => {
    const calls = relayEstimateCallsOf(input({ token: NATIVE }));

    expect(calls.agglayer).toHaveLength(1);
    expect(calls.agglayer?.[0]).toMatchObject({ to: BRIDGE, value: RELAY_ESTIMATE_UNITS });
  });

  it('builds the direct xReserve calls with one base unit, and gives the executor route no estimate', () => {
    const calls = relayEstimateCallsOf(
      input({ routes: ['usdcx', 'epoch'], token: USDC, usdcxSource: XRESERVE_SOURCE })
    );

    expect(Object.keys(calls)).toEqual(['usdcx']);
    const deposit = decodeFunctionData({ abi: XRESERVE_ABI, data: calls.usdcx?.[1]?.data ?? '0x' });
    expect(deposit.args?.[0]).toBe(RELAY_ESTIMATE_UNITS);
    expect(deposit.args?.[2]).toBe(RECIPIENT);
    expect(relayEstimateCallsOf(input({ routes: ['usdcx'], token: USDC, usdcxSource: EXECUTOR_SOURCE }))).toEqual({});
  });

  it('uses the signed Circle executor estimate calls when they are supplied', () => {
    const recipient: Hex = `0x${'ab'.repeat(32)}`;
    const sender: Address = '0x00000000000000000000000000000000000000f2';
    const intent = buildExecutorBurnIntent('0.001', EXECUTOR_SOURCE, recipient, sender);
    const quote: CctpBurnQuote = { signedQuote: '0x1234', feeTotalAmount: 7n };
    const executorEstimateCalls = executorDepositCalls(
      EXECUTOR_SOURCE,
      buildDepositForBurnWithHookAndFeesArgs(EXECUTOR_SOURCE, intent, quote, sender),
      { spender: EXECUTOR_SOURCE.tokenMessengerWithFees, value: intent.value + quote.feeTotalAmount }
    );

    expect(
      relayEstimateCallsOf(
        input({ routes: ['usdcx'], token: USDC, usdcxSource: EXECUTOR_SOURCE, executorEstimateCalls })
      ).usdcx
    ).toEqual(executorEstimateCalls);
  });

  it('gives no estimate without a route config or a token', () => {
    expect(relayEstimateCallsOf(input({ agglayer: undefined }))).toEqual({});
    expect(relayEstimateCallsOf(input({ token: undefined }))).toEqual({});
    expect(relayEstimateCallsOf(input({ routes: ['usdcx'], usdcxSource: undefined }))).toEqual({});
    expect(relayEstimateCallsOf(input({ routes: ['epoch'], epochLock: undefined }))).toEqual({});
  });

  it('builds the Epoch approval and deposit of one base unit, as the Epoch SDK builds them', () => {
    const calls = relayEstimateCallsOf(input({ routes: ['epoch'], epochLock: EPOCH_LOCK }));

    expect(calls.epoch).toEqual(sdkDepositCalls(TOKEN, 'erc20'));
    const [approve, deposit] = calls.epoch ?? [];
    expect(approve).toEqual(erc20ApproveCall(TOKEN, { spender: COMPACT, value: RELAY_ESTIMATE_UNITS }));
    expect(deposit).toMatchObject({ to: COMPACT, value: 0n });
    expect(decodeFunctionData({ abi: COMPACT_DEPOSIT_ABI, data: deposit?.data ?? '0x' })).toEqual({
      functionName: 'depositERC20AndRegister',
      args: [
        getAddress(TOKEN),
        compactLockTagOf(EPOCH_LOCK),
        RELAY_ESTIMATE_UNITS,
        ESTIMATE_CLAIM_HASH,
        ESTIMATE_TYPEHASH
      ]
    });
  });

  it('builds one Epoch deposit with a value of one for the native coin, as the Epoch SDK builds it', () => {
    const calls = relayEstimateCallsOf(input({ routes: ['epoch'], token: NATIVE, epochLock: EPOCH_LOCK }));

    expect(calls.epoch).toEqual(sdkDepositCalls(NATIVE, 'native'));
    expect(calls.epoch).toHaveLength(1);
    expect(calls.epoch?.[0]).toMatchObject({ to: COMPACT, value: RELAY_ESTIMATE_UNITS });
  });

  it('gives Epoch no estimate when its lock settings do not give the calls', () => {
    const broken: CompactLockConfig = { ...EPOCH_LOCK, compact: '0x1234' };

    expect(relayEstimateCallsOf(input({ routes: ['epoch'], epochLock: broken }))).toEqual({});
  });
});
