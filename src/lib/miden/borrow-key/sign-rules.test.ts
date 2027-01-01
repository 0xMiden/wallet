/**
 * @jest-environment node
 */
import { createLockTag, getAllocatorId, getTokenId } from '@epoch-protocol/epoch-intents-sdk/dist/helpers/chains.js';
import {
  concatHex,
  encodeFunctionData,
  erc20Abi,
  hashTypedData,
  maxUint256,
  numberToHex,
  parseAbi,
  parseEther,
  zeroAddress,
  type Address,
  type Hex
} from 'viem';
import { arc, base } from 'viem/chains';

import { AAVE_POOL_ABI, SWAP_ROUTER_ABI } from 'lib/borrow/abi';
import {
  buildAddCalls,
  buildMoreCalls,
  buildOpenCalls,
  buildRepayCalls,
  buildReturnUsdcCalls,
  buildSellCalls,
  buildTakeCalls,
  buildUnwrapCalls,
  type BorrowBatch,
  type LoanBurn
} from 'lib/borrow/batches';
import { buildEthDeposit, lockCallOf, type EthLock, type LockCall } from 'lib/borrow/eth-return';
import { BORROW_EXIT_MAX_FEE_MICRO_USD } from 'lib/borrow/math';
import { TEST_BRIDGE_CONFIG_SNAPSHOT } from 'lib/epoch/testing/bridge-config';
import {
  batchNonceOf,
  batchTypedData,
  buildFeeCall,
  STANDARD_NONCE_KEY,
  type BatchCall,
  type BatchEnvelope
} from 'lib/evm-relay/batch';
import { RELAY_MIN_DEADLINE_SECONDS } from 'lib/evm-relay/submit';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { BorrowMarketConfig, RelayChainConfig } from 'lib/remote-config/schema';
import type { BorrowEpochClaim, RelaySignRequest } from 'lib/shared/types';
import type { UsdcxExecutorSource } from 'lib/usdcx/constant';
import { addressToBytes32, encodeExecutorHookData } from 'lib/usdcx/executor';
import { TOKEN_MESSENGER_WITH_FEES_ABI } from 'lib/usdcx/protocol';
import { midenAccountRefToXReserveRecipient } from 'lib/usdcx/recipient';

import { BORROW_EPOCH_TYPEHASH, borrowEpochClaimHash, type BorrowEpochTerms } from './epoch-claim';
import {
  BORROW_EXIT_MAX_FEE_WEI,
  BorrowSignRuleError,
  planBorrowSignature,
  type BorrowSignContext,
  type BorrowSignRefusal
} from './sign-rules';

// Only the real ETH deposit builder reads these two.
jest.mock('@miden-sdk/miden-sdk', () => ({
  ...jest.requireActual('@miden-sdk/miden-sdk'),
  AccountId: { fromHex: (value: string) => ({ toString: () => value }) }
}));
let mockSnapshot: BridgeConfigSnapshot;
jest.mock('lib/remote-config/runtime', () =>
  jest
    .requireActual<typeof import('lib/epoch/testing/bridge-config')>('lib/epoch/testing/bridge-config')
    .remoteConfigRuntimeMock(() => mockSnapshot)
);

const LOAN: Address = '0x1111111111111111111111111111111111111111';
const STRANGER: Address = '0x9999999999999999999999999999999999999999';
const ACCOUNT = '0x0123456789abcdef0123456789abcd';
const OTHER_ACCOUNT = '0x0123456789abcdef0123456789abce';
const EXECUTOR: Address = '0x2222222222222222222222222222222222222222';
const FEE_RECIPIENT: Address = '0x2323232323232323232323232323232323232323';
const CALIBUR: Address = '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00';
const COMPACT: Address = '0x00000000000000171ede64904551eeDF3C6C9788';
const MESSENGER: Address = '0x71f54F818671cD0D7ea140Da213e5C8b5C92a408';
const ALLOCATOR: Address = '0xC7a2E29b7ef4543a3e7c50057d83beDfCdE2fb0C';
const ARBITER: Address = '0xff065285a18c4608901004788540bb83a2e29ad8';
const FAUCET = '0xfedcba9876543210fedcba98765432';
const NOW = 1_800_000_000;
const ETH = parseEther('1');
const USDC_UNITS = 1_000_000_000n;

const chainOf = (key: string, chainId: number, maxFeeMicroUsd: number): RelayChainConfig => ({
  key,
  chainId,
  executor: EXECUTOR,
  feeRecipient: FEE_RECIPIENT,
  calibur: {
    address: CALIBUR,
    runtimeHash: '0x7fa1bd2edb51499cb83a324acd9d0f35b31774cf8894e26fc13ac0474f4f57a4',
    domainName: 'Calibur',
    domainVersion: '1.0.0'
  },
  maxFeeMicroUsd
});

const marketOf = (
  id: string,
  chainId: number,
  pool: Address,
  weth: Address,
  usdc: Address,
  swapRouter: Address
): BorrowMarketConfig => ({
  id,
  name: 'Aave V3',
  protocol: 'aave-v3',
  chainId,
  pool,
  collateral: { symbol: 'ETH', contractAddress: weth },
  loan: { symbol: 'USDC', contractAddress: usdc },
  swapRouter,
  borrowEnabled: true
});

const BASE_MARKET = marketOf(
  'aave-base-eth',
  8453,
  '0xa238dd80c259a72e81d7e4664a9801593f98d1c5',
  '0x4200000000000000000000000000000000000006',
  '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  '0x2626664c2603336e57b271c5c0b26f421741e481'
);
const ETHEREUM_MARKET = marketOf(
  'aave-ethereum-eth',
  1,
  '0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2',
  '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45'
);

const circleOf = (domain: number, usdc: Address): UsdcxExecutorSource => ({
  route: 'cctp-executor',
  chain: base,
  usdc,
  domain,
  midenDomain: 10007,
  tokenMessengerWithFees: MESSENGER,
  irisApi: 'https://iris.test',
  target: {
    midenDomain: 10007,
    chain: arc,
    domain: 26,
    executor: '0xFa7be2f04F3Ad4ca969260729c6d45B5625984A7',
    handler: '0x16529813203f77e036576666336554a1210dce4d',
    xReserve: '0x8888888199b2Df864bf678259607d6D5EBb4e3Ce',
    usdc: '0x3600000000000000000000000000000000000000',
    attestationApi: 'https://attestation.test',
    irisApi: 'https://iris.test'
  }
});

const lockTagOf = (allocator: Address, resetPeriod: bigint): Hex =>
  numberToHex(createLockTag(resetPeriod, 0n, getAllocatorId(allocator)), { size: 12 });
const LOCK_TAG = lockTagOf(ALLOCATOR, 4n);
const LOCK_ID = getTokenId(BigInt(LOCK_TAG), 0n);
const TERMS: BorrowEpochTerms = { arbiter: ARBITER, lockTag: LOCK_TAG, midenFaucetId: FAUCET };
const CLAIM: BorrowEpochClaim = { nonce: '77', expires: String(NOW + 13_800), minTokenOut: '99950000' };

const contextOf = (market: BorrowMarketConfig, chain: RelayChainConfig, circleDomain: number): BorrowSignContext => ({
  loanAddress: LOAN,
  accountPublicKey: ACCOUNT,
  chain,
  markets: [market],
  circle: circleOf(circleDomain, market.loan.contractAddress),
  epoch: { compact: COMPACT, terms: TERMS, lockTags: [LOCK_TAG] },
  nowSeconds: NOW
});

const BASE = contextOf(BASE_MARKET, chainOf('base', 8453, 50_000), 6);
const ETHEREUM = contextOf(ETHEREUM_MARKET, chainOf('ethereum', 1, 1_000_000), 0);

const SALT: Hex = `0x${'00'.repeat(12)}${CALIBUR.slice(2)}`;
const BATCH_NONCE = batchNonceOf(0n);

const requestOf = (calls: readonly BatchCall[], ctx: BorrowSignContext): RelaySignRequest => ({
  op: 'batch',
  chainId: ctx.chain.chainId,
  calls: calls.map(call => ({ to: call.to, value: call.value.toString(), data: call.data })),
  batchNonce: BATCH_NONCE.toString(),
  salt: SALT,
  deadline: NOW + 600
});

const plan = (calls: readonly BatchCall[], ctx: BorrowSignContext = BASE, claim: unknown = undefined) =>
  planBorrowSignature(requestOf(calls, ctx), claim, ctx);

function refusalOf(run: () => unknown): BorrowSignRefusal | 'allowed' {
  try {
    run();
    return 'allowed';
  } catch (error) {
    if (error instanceof BorrowSignRuleError) return error.reason;
    throw error;
  }
}

const refused = (calls: readonly BatchCall[], ctx: BorrowSignContext = BASE, claim: unknown = undefined) =>
  refusalOf(() => plan(calls, ctx, claim));

// One call at a time, with each argument open to change.
const { pool: POOL, swapRouter: ROUTER } = BASE_MARKET;
const WETH = BASE_MARKET.collateral.contractAddress;
const USDC = BASE_MARKET.loan.contractAddress;
const WETH_ABI = parseAbi(['function deposit() payable', 'function withdraw(uint256 amount)']);

const call = (to: Address, data: Hex, value = 0n): BatchCall => ({ to, value, data });
const deposit = (value = ETH) => call(WETH, encodeFunctionData({ abi: WETH_ABI, functionName: 'deposit' }), value);
const approve = (token: Address, spender: Address, units = 1n) =>
  call(token, encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, units] }));
const transfer = (token: Address, to: Address, units = 1n) =>
  call(token, encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, units] }));
const supply = (asset = WETH, onBehalfOf = LOAN, referral = 0) =>
  call(
    POOL,
    encodeFunctionData({ abi: AAVE_POOL_ABI, functionName: 'supply', args: [asset, ETH, onBehalfOf, referral] })
  );
const borrow = (asset = USDC, onBehalfOf = LOAN, rateMode = 2n, referral = 0) =>
  call(
    POOL,
    encodeFunctionData({
      abi: AAVE_POOL_ABI,
      functionName: 'borrow',
      args: [asset, USDC_UNITS, rateMode, referral, onBehalfOf]
    })
  );
const repay = (asset = USDC, onBehalfOf = LOAN, rateMode = 2n) =>
  call(
    POOL,
    encodeFunctionData({ abi: AAVE_POOL_ABI, functionName: 'repay', args: [asset, maxUint256, rateMode, onBehalfOf] })
  );
const withdraw = (to: Address = ROUTER, asset = WETH, amount = ETH) =>
  call(POOL, encodeFunctionData({ abi: AAVE_POOL_ABI, functionName: 'withdraw', args: [asset, amount, to] }));
const swap = (fields: {
  to?: Address;
  tokenIn?: Address;
  tokenOut?: Address;
  fee?: number;
  recipient?: Address;
  amountIn?: bigint;
  amountOutMinimum?: bigint;
  sqrtPriceLimitX96?: bigint;
}) => {
  const { to = ROUTER, ...params } = fields;
  const args = {
    tokenIn: WETH,
    tokenOut: USDC,
    fee: 500,
    recipient: LOAN,
    amountIn: 0n,
    amountOutMinimum: USDC_UNITS,
    sqrtPriceLimitX96: 0n,
    ...params
  };
  return call(to, encodeFunctionData({ abi: SWAP_ROUTER_ABI, functionName: 'exactInputSingle', args: [args] }));
};
const unwrap = (recipient: Address = LOAN, minimum = 1n, to: Address = ROUTER) =>
  call(to, encodeFunctionData({ abi: SWAP_ROUTER_ABI, functionName: 'unwrapWETH9', args: [minimum, recipient] }));

const circleArgsOf = (circle: UsdcxExecutorSource, account = ACCOUNT, recovery = LOAN) => ({
  amount: 100_000_000n,
  domain: circle.target.domain,
  mintRecipient: addressToBytes32(circle.target.executor),
  burnToken: circle.usdc,
  destinationCaller: addressToBytes32(circle.target.executor),
  hookData: encodeExecutorHookData(circle.target, midenAccountRefToXReserveRecipient(account), recovery),
  refundAddress: LOAN
});
const BASE_CIRCLE = circleOf(6, USDC);
const burn = (fields: Partial<ReturnType<typeof circleArgsOf>> = {}) => {
  const args = { ...circleArgsOf(BASE_CIRCLE), ...fields };
  return call(
    MESSENGER,
    encodeFunctionData({
      abi: TOKEN_MESSENGER_WITH_FEES_ABI,
      functionName: 'depositForBurnWithHookAndFees',
      args: [
        args.amount,
        args.domain,
        args.mintRecipient,
        args.burnToken,
        args.destinationCaller,
        args.hookData,
        { signedQuote: '0xabcd', refundAddress: args.refundAddress }
      ]
    })
  );
};

const COMPACT_ABI = parseAbi([
  'function depositNativeAndRegister(bytes12 lockTag, bytes32 claimHash, bytes32 typehash) payable returns (uint256 id)',
  'function register(bytes32 claimHash, bytes32 typehash) returns (bool)',
  'function enableForcedWithdrawal(uint256 id) returns (uint256)',
  'function disableForcedWithdrawal(uint256 id) returns (bool)',
  'function forcedWithdrawal(uint256 id, address recipient, uint256 amount) returns (bool)'
]);
const epochDeposit = (
  fields: Partial<Parameters<typeof borrowEpochClaimHash>[0]> = {},
  { value = ETH, lockTag = LOCK_TAG, typehash = BORROW_EPOCH_TYPEHASH } = {}
) => {
  const claimHash = borrowEpochClaimHash({
    terms: TERMS,
    claim: CLAIM,
    sponsor: LOAN,
    amount: ETH,
    midenAccountHex: ACCOUNT,
    ...fields
  });
  const data = encodeFunctionData({
    abi: COMPACT_ABI,
    functionName: 'depositNativeAndRegister',
    args: [lockTag, claimHash, typehash]
  });
  return call(COMPACT, data, value);
};
const enable = (id = LOCK_ID, value = 0n) =>
  call(COMPACT, encodeFunctionData({ abi: COMPACT_ABI, functionName: 'enableForcedWithdrawal', args: [id] }), value);
const disable = (id = LOCK_ID, value = 0n) =>
  call(COMPACT, encodeFunctionData({ abi: COMPACT_ABI, functionName: 'disableForcedWithdrawal', args: [id] }), value);
const forced = (id = LOCK_ID, recipient = LOAN, amount = ETH, value = 0n) =>
  call(
    COMPACT,
    encodeFunctionData({ abi: COMPACT_ABI, functionName: 'forcedWithdrawal', args: [id, recipient, amount] }),
    value
  );

const usdcFee = (amount: bigint, recipient = FEE_RECIPIENT, token = USDC) => buildFeeCall({ token, recipient, amount });
const ethFee = (amount: bigint, recipient = FEE_RECIPIENT) => buildFeeCall({ token: zeroAddress, recipient, amount });

describe('the authorization and the envelope', () => {
  const authorization = { op: 'authorization', chainId: 8453, nonce: 3 };

  it('signs the delegation to the pinned Calibur contract only', () => {
    expect(planBorrowSignature(authorization, undefined, BASE)).toMatchObject({
      op: 'authorization',
      authorization: { address: CALIBUR, chainId: 8453, nonce: 3 }
    });
    expect(refusalOf(() => planBorrowSignature({ ...authorization, chainId: 1 }, undefined, BASE))).toBe('chain-id');
    expect(refusalOf(() => planBorrowSignature({ ...authorization, address: STRANGER }, undefined, BASE))).toBe(
      'request'
    );
  });

  it('refuses each request on a chain with no listed market', () => {
    const noMarket = { ...BASE, markets: [] };
    expect(refusalOf(() => planBorrowSignature(authorization, undefined, noMarket))).toBe('market');
    expect(refused([deposit()], noMarket)).toBe('market');
  });

  it('refuses a bad envelope', () => {
    const good = requestOf([deposit()], BASE);
    const withField = (field: object) => refusalOf(() => planBorrowSignature({ ...good, ...field }, undefined, BASE));
    expect(withField({})).toBe('allowed');
    expect(withField({ chainId: 1 })).toBe('chain-id');
    expect(withField({ executor: STRANGER })).toBe('request');
    expect(withField({ batchNonce: batchNonceOf(0n, STANDARD_NONCE_KEY).toString() })).toBe('batch-nonce-key');
    expect(withField({ salt: `0x${'00'.repeat(32)}` })).toBe('salt');
    // A batch with a Circle burn ends with the Circle quote, so its deadline can be short.
    expect(withField({ deadline: NOW + RELAY_MIN_DEADLINE_SECONDS })).toBe('allowed');
    expect(withField({ deadline: NOW + 24 * 60 * 60 })).toBe('allowed');
    expect(withField({ deadline: NOW })).toBe('deadline');
    expect(withField({ deadline: NOW - 1 })).toBe('deadline');
    expect(withField({ deadline: NOW + 24 * 60 * 60 + 1 })).toBe('deadline');
    expect(withField({ calls: [] })).toBe('calls');
    expect(withField({ op: 'digest' })).toBe('op');
  });

  // Condition of the router sequences: one failed call must take back the whole batch.
  it('always signs an atomic batch, and has no field that can change this', () => {
    const calls = [withdraw(), unwrap()];
    const envelope: BatchEnvelope = {
      chainId: 8453,
      evmAddress: LOAN,
      executor: EXECUTOR,
      batchNonce: BATCH_NONCE,
      salt: SALT,
      deadline: BigInt(NOW + 600)
    };
    const typed = batchTypedData(BASE.chain.calibur, envelope, calls);
    const digestWith = (revertOnFailure: boolean) =>
      hashTypedData({
        ...typed,
        message: { ...typed.message, batchedCall: { calls: typed.message.batchedCall.calls, revertOnFailure } }
      });
    const { digest } = plan(calls);
    expect(digest).toBe(digestWith(true));
    expect(digest).not.toBe(digestWith(false));
    const request = { ...requestOf(calls, BASE), revertOnFailure: false };
    expect(refusalOf(() => planBorrowSignature(request, undefined, BASE))).toBe('request');
  });
});

describe('single calls', () => {
  it.each<[string, BatchCall]>([
    ['WETH deposit', deposit()],
    ['WETH approve for the pool', approve(WETH, POOL)],
    ['USDC approve for the pool', approve(USDC, POOL)],
    ['USDC approve for Circle', approve(USDC, MESSENGER)],
    ['supply', supply()],
    ['borrow', borrow()],
    ['repay', repay()],
    ['withdraw to the loan address', withdraw(LOAN)],
    ['Circle burn', burn()]
  ])('allows %s', (_label, allowed) => {
    expect(refused([allowed])).toBe('allowed');
  });

  it.each<[string, BorrowSignRefusal, BatchCall]>([
    ['a contract that is not known', 'target', call(STRANGER, deposit().data)],
    ['the Calibur contract', 'target', call(CALIBUR, '0x12345678')],
    ['the zero address', 'call-to', call(zeroAddress, '0x12345678')],
    ['the loan address itself', 'call-to', call(LOAN, '0x12345678')],
    ['a deposit with no value', 'value', deposit(0n)],
    [
      'WETH withdraw',
      'function',
      call(WETH, encodeFunctionData({ abi: WETH_ABI, functionName: 'withdraw', args: [1n] }))
    ],
    ['WETH approve for another spender', 'spender', approve(WETH, STRANGER)],
    ['WETH approve for the router', 'spender', approve(WETH, ROUTER)],
    ['WETH approve for Circle', 'spender', approve(WETH, MESSENGER)],
    ['WETH transfer to another address', 'recipient', transfer(WETH, STRANGER)],
    ['WETH transfer to the fee recipient', 'recipient', transfer(WETH, FEE_RECIPIENT)],
    ['USDC approve for another spender', 'spender', approve(USDC, STRANGER)],
    ['USDC approve for the router', 'spender', approve(USDC, ROUTER)],
    [
      'USDC transferFrom',
      'function',
      call(USDC, encodeFunctionData({ abi: erc20Abi, functionName: 'transferFrom', args: [LOAN, STRANGER, 1n] }))
    ],
    ['supply of USDC', 'asset', supply(USDC)],
    ['supply for another address', 'recipient', supply(WETH, STRANGER)],
    ['supply with a referral code', 'terms', supply(WETH, LOAN, 7)],
    ['borrow of WETH', 'asset', borrow(WETH)],
    ['borrow for another address', 'recipient', borrow(USDC, STRANGER)],
    ['borrow at the stable rate', 'terms', borrow(USDC, LOAN, 1n)],
    ['borrow with a referral code', 'terms', borrow(USDC, LOAN, 2n, 7)],
    ['repay of WETH', 'asset', repay(WETH)],
    ['repay for another address', 'recipient', repay(USDC, STRANGER)],
    ['repay at the stable rate', 'terms', repay(USDC, LOAN, 1n)],
    ['withdraw to another address', 'recipient', withdraw(STRANGER)],
    ['withdraw to the pool', 'recipient', withdraw(POOL)],
    ['withdraw of USDC', 'asset', withdraw(LOAN, USDC)],
    [
      'another function of the pool',
      'function',
      call(POOL, encodeFunctionData({ abi: AAVE_POOL_ABI, functionName: 'ADDRESSES_PROVIDER' }))
    ],
    [
      'setUserEMode of the pool',
      'function',
      call(
        POOL,
        encodeFunctionData({
          abi: parseAbi(['function setUserEMode(uint8 id)']),
          functionName: 'setUserEMode',
          args: [1]
        })
      )
    ],
    ['empty calldata', 'fee-only', call(POOL, '0x', 1n)]
  ])('refuses %s', (_label, reason, bad) => {
    expect(refused([bad])).toBe(reason);
  });

  it.each<[string, BatchCall]>([
    ['approve of WETH', approve(WETH, POOL)],
    ['approve of USDC', approve(USDC, POOL)],
    ['supply', supply()],
    ['borrow', borrow()],
    ['repay', repay()],
    ['withdraw', withdraw(LOAN)],
    ['Circle burn', burn()]
  ])('refuses a value on %s', (_label, allowed) => {
    expect(refused([{ ...allowed, value: 1n }])).toBe('value');
  });

  it('refuses calldata that is not the one canonical encoding', () => {
    const extra = (allowed: BatchCall): BatchCall => ({ ...allowed, data: concatHex([allowed.data, '0x00']) });
    for (const allowed of [deposit(), approve(USDC, POOL), supply(), repay(), burn()]) {
      expect(refused([extra(allowed)])).toBe('function');
    }
    // Dirty high bytes of an address: viem ignores them when it decodes.
    const { data } = withdraw(LOAN);
    const dirty: Hex = `0x${data.slice(2, 10 + 128)}ff${data.slice(10 + 128 + 2)}`;
    expect(refused([call(POOL, dirty)])).toBe('function');
  });
});

describe('the Circle burn', () => {
  const executor = addressToBytes32(BASE_CIRCLE.target.executor);
  it.each<[string, BorrowSignRefusal, Partial<ReturnType<typeof circleArgsOf>>]>([
    ['another Miden account in the hook data', 'recipient', circleArgsOf(BASE_CIRCLE, OTHER_ACCOUNT)],
    ['another recovery address in the hook data', 'recipient', circleArgsOf(BASE_CIRCLE, ACCOUNT, STRANGER)],
    ['no hook data', 'recipient', { hookData: '0x' }],
    ['another refund address', 'recipient', { refundAddress: STRANGER }],
    ['another mint recipient', 'burn', { mintRecipient: addressToBytes32(STRANGER) }],
    ['another destination caller', 'burn', { destinationCaller: addressToBytes32(STRANGER) }],
    ['another domain', 'burn', { domain: 0, mintRecipient: executor }],
    ['another token', 'asset', { burnToken: WETH }],
    ['an amount of 0', 'amount', { amount: 0n }]
  ])('refuses %s', (_label, reason, fields) => {
    expect(refused([burn(fields)])).toBe(reason);
  });

  it('refuses a burn and its approval on a chain with no executor route', () => {
    const noCircle = { ...BASE, circle: null };
    expect(refused([burn()], noCircle)).toBe('target');
    expect(refused([approve(USDC, MESSENGER)], noCircle)).toBe('spender');
  });
});

describe('the router sequences', () => {
  it.each<[string, BatchCall[]]>([
    ['withdraw, unwrap', [withdraw(), unwrap()]],
    ['withdraw, transfer, unwrap', [withdraw(), transfer(WETH, ROUTER), unwrap()]],
    ['transfer, unwrap', [transfer(WETH, ROUTER), unwrap()]],
    ['withdraw, swap', [withdraw(), swap({})]],
    ['a swap sequence, then an unwrap sequence', [withdraw(), swap({}), repay(), withdraw(), unwrap()]],
    ['a closed sequence, then the fee', [withdraw(), unwrap(), ethFee(1n)]]
  ])('allows %s', (_label, calls) => {
    expect(refused(calls)).toBe('allowed');
  });

  it.each<[string, BorrowSignRefusal, BatchCall[]]>([
    ['a withdraw that stays open', 'router-sequence', [withdraw()]],
    ['a transfer that stays open', 'router-sequence', [transfer(WETH, ROUTER)]],
    ['an open sequence before the fee', 'router-sequence', [withdraw(), ethFee(1n)]],
    ['a transfer after the close', 'router-sequence', [withdraw(), unwrap(), transfer(WETH, ROUTER)]],
    ['a swap outside a sequence', 'router-sequence', [swap({})]],
    ['an unwrap outside a sequence', 'router-sequence', [unwrap()]],
    ['a second close', 'router-sequence', [withdraw(), swap({}), unwrap()]],
    ['a repay inside a sequence', 'router-sequence', [withdraw(), repay(), swap({})]],
    ['a USDC approval inside a sequence', 'router-sequence', [withdraw(), approve(USDC, POOL), swap({})]],
    ['a second withdraw inside a sequence', 'router-sequence', [withdraw(), withdraw(), unwrap()]],
    ['a fee call inside a sequence', 'function', [withdraw(), usdcFee(1n), unwrap()]],
    ['two swap sequences', 'router-sequence', [withdraw(), swap({}), withdraw(), swap({})]],
    ['two unwrap sequences', 'router-sequence', [withdraw(), unwrap(), withdraw(), unwrap()]],
    ['unwrap, then swap', 'router-sequence', [withdraw(), unwrap(), withdraw(), swap({})]],
    ['three sequences', 'router-sequence', [withdraw(), swap({}), withdraw(), unwrap(), withdraw(), unwrap()]],
    ['withdraw to a router that is not configured', 'recipient', [withdraw(STRANGER), unwrap()]],
    ['a close at a router that is not configured', 'target', [withdraw(), unwrap(LOAN, 1n, STRANGER)]],
    ['a swap for another recipient', 'recipient', [withdraw(), swap({ recipient: STRANGER })]],
    // The router reads address 1 as its caller and address 2 as itself.
    [
      'a swap that stays at the router',
      'recipient',
      [withdraw(), swap({ recipient: '0x0000000000000000000000000000000000000002' })]
    ],
    ['an unwrap for another recipient', 'recipient', [withdraw(), unwrap(STRANGER)]],
    ['a swap with its own input', 'amount', [withdraw(), swap({ amountIn: ETH })]],
    ['a swap with no minimum', 'amount', [withdraw(), swap({ amountOutMinimum: 0n })]],
    ['an unwrap with no minimum', 'amount', [withdraw(), unwrap(LOAN, 0n)]],
    ['a swap with a price limit', 'terms', [withdraw(), swap({ sqrtPriceLimitX96: 1n })]],
    ['a swap in another Uniswap pool', 'terms', [withdraw(), swap({ fee: 3000 })]],
    ['a swap to another token', 'asset', [withdraw(), swap({ tokenOut: STRANGER })]],
    ['a swap from another token', 'asset', [withdraw(), swap({ tokenIn: USDC })]],
    ['a value on the withdraw', 'value', [{ ...withdraw(), value: 1n }, unwrap()]],
    ['a value on the transfer', 'value', [withdraw(), { ...transfer(WETH, ROUTER), value: 1n }, unwrap()]],
    ['a value on the swap', 'value', [withdraw(), { ...swap({}), value: 1n }]],
    ['a value on the unwrap', 'value', [withdraw(), { ...unwrap(), value: 1n }]]
  ])('refuses %s', (_label, reason, calls) => {
    expect(refused(calls)).toBe(reason);
  });

  it('refuses a close at the router of another market of the chain', () => {
    const otherRouter: Address = '0x5555555555555555555555555555555555555555';
    const two = { ...BASE, markets: [BASE_MARKET, { ...BASE_MARKET, id: 'second', swapRouter: otherRouter }] };
    expect(refused([withdraw(), unwrap(LOAN, 1n, otherRouter)], two)).toBe('router-sequence');
    expect(refused([withdraw(), transfer(WETH, otherRouter), unwrap()], two)).toBe('router-sequence');
    expect(refused([withdraw(otherRouter), unwrap(LOAN, 1n, otherRouter)], two)).toBe('allowed');
  });
});

describe('the Epoch deposit', () => {
  it('signs the deposit that pays this account, with and without the fee', () => {
    expect(refused([epochDeposit()], BASE, CLAIM)).toBe('allowed');
    expect(refused([epochDeposit(), ethFee(1n)], BASE, CLAIM)).toBe('allowed');
  });

  // After a forced sale, WETH can stay at the loan address. The return unwraps it first.
  it('signs a deposit after a closed unwrap of idle WETH', () => {
    const idle = buildUnwrapCalls({ market: BASE_MARKET, address: LOAN, wethWei: 5n });
    expect(refused([...idle, epochDeposit(), ethFee(1n)], BASE, CLAIM)).toBe('allowed');
    expect(refused([transfer(WETH, ROUTER), epochDeposit(), unwrap()], BASE, CLAIM)).toBe('router-sequence');
  });

  const otherTerms = (fields: Partial<BorrowEpochTerms>) => ({ terms: { ...TERMS, ...fields } });
  it.each<[string, BatchCall]>([
    ['another Miden account', epochDeposit({ midenAccountHex: OTHER_ACCOUNT })],
    ['another sponsor', epochDeposit({ sponsor: STRANGER })],
    ['another amount', epochDeposit({ amount: ETH + 1n })],
    ['another arbiter', epochDeposit(otherTerms({ arbiter: STRANGER }))],
    ['another faucet', epochDeposit(otherTerms({ midenFaucetId: OTHER_ACCOUNT }))],
    ['another lock in the hash', epochDeposit(otherTerms({ lockTag: lockTagOf(STRANGER, 4n) }))],
    ['another lock in the call', epochDeposit({}, { lockTag: lockTagOf(STRANGER, 4n) })],
    ['another type', epochDeposit({}, { typehash: `0x${'11'.repeat(32)}` })],
    ['another minimum', epochDeposit({ claim: { ...CLAIM, minTokenOut: '1' } })],
    ['another nonce', epochDeposit({ claim: { ...CLAIM, nonce: '78' } })]
  ])('refuses a claim hash for %s', (_label, bad) => {
    expect(refused([bad], BASE, CLAIM)).toBe('claim');
  });

  it.each<[string, unknown]>([
    ['no claim', undefined],
    ['a claim that is not a record', 'claim'],
    ['a claim that is expired', { ...CLAIM, expires: String(NOW) }],
    ['a claim with no minimum', { ...CLAIM, minTokenOut: '0' }],
    ['a claim with a number', { ...CLAIM, nonce: 77 }],
    ['a claim above uint256', { ...CLAIM, nonce: (1n << 256n).toString() }],
    ['a claim in hex', { ...CLAIM, nonce: '0x4d' }]
  ])('refuses %s', (_label, claim) => {
    expect(refused([epochDeposit()], BASE, claim)).toBe('claim');
  });

  it('refuses a deposit with no value, and one that the allocator cannot confirm now', () => {
    expect(refused([epochDeposit({}, { value: 0n })], BASE, CLAIM)).toBe('value');
    const unavailable = { ...BASE, epoch: { compact: COMPACT, terms: null, lockTags: [LOCK_TAG] } };
    expect(refused([epochDeposit()], unavailable, CLAIM)).toBe('epoch-unavailable');
    expect(refused([epochDeposit()], { ...BASE, epoch: null }, CLAIM)).toBe('target');
  });
});

describe('the recovery calls of The Compact', () => {
  const OLD_TAG = lockTagOf(STRANGER, 5n);

  it.each<[string, BatchCall]>([
    ['enableForcedWithdrawal', enable()],
    ['disableForcedWithdrawal', disable()],
    ['forcedWithdrawal', forced()]
  ])('allows %s alone, also when the allocator does not answer', (_label, allowed) => {
    expect(refused([allowed])).toBe('allowed');
    const offline = { ...BASE, epoch: { compact: COMPACT, terms: null, lockTags: [OLD_TAG, LOCK_TAG] } };
    expect(refused([allowed], offline)).toBe('allowed');
    const neverRead = { ...BASE, epoch: { compact: COMPACT, terms: null, lockTags: [] } };
    expect(refused([allowed], neverRead)).toBe('epoch-unavailable');
  });

  const usdcLock = getTokenId(BigInt(LOCK_TAG), BigInt(USDC));
  const strangerLock = getTokenId(BigInt(OLD_TAG), 0n);
  it.each<[string, BorrowSignRefusal, BatchCall[]]>([
    ['another recipient', 'recipient', [forced(LOCK_ID, STRANGER)]],
    ['an amount of 0', 'amount', [forced(LOCK_ID, LOAN, 0n)]],
    ['a USDC lock', 'lock', [enable(usdcLock)]],
    ['the lock of another allocator', 'lock', [forced(strangerLock)]],
    ['another lock to disable', 'lock', [disable(LOCK_ID + 1n)]],
    ['a value on enable', 'value', [enable(LOCK_ID, 1n)]],
    ['a value on disable', 'value', [disable(LOCK_ID, 1n)]],
    ['a value on forcedWithdrawal', 'value', [forced(LOCK_ID, LOAN, ETH, 1n)]],
    ['two recovery calls', 'recovery-batch', [disable(), enable()]],
    ['a fee call in ETH beside it', 'recovery-batch', [enable(), ethFee(1n)]],
    ['a fee call in USDC beside it', 'recovery-batch', [forced(), usdcFee(1n)]],
    ['another Borrow call beside it', 'recovery-batch', [forced(), deposit()]],
    [
      'register alone',
      'function',
      [
        call(
          COMPACT,
          encodeFunctionData({
            abi: COMPACT_ABI,
            functionName: 'register',
            args: [`0x${'11'.repeat(32)}`, BORROW_EPOCH_TYPEHASH]
          })
        )
      ]
    ]
  ])('refuses %s', (_label, reason, calls) => {
    expect(refused(calls)).toBe(reason);
  });
});

describe('the relay fee', () => {
  it.each<[string, BorrowSignContext, 'l1' | 'l2', bigint, bigint]>([
    ['Ethereum', ETHEREUM, 'l1', 50_000_000n, parseEther('0.03')],
    ['Base', BASE, 'l2', 1_000_000n, parseEther('0.0006')]
  ])('has a fixed limit on %s for a batch that does not borrow', (_label, ctx, tier, usdLimit, weiLimit) => {
    const { pool, loan } = ctx.markets[0] ?? BASE_MARKET;
    const work = { ...repay(loan.contractAddress), to: pool };
    const usdc = (amount: bigint) => usdcFee(amount, FEE_RECIPIENT, loan.contractAddress);
    expect(BORROW_EXIT_MAX_FEE_MICRO_USD[tier]).toBe(usdLimit);
    expect(BORROW_EXIT_MAX_FEE_WEI[tier]).toBe(weiLimit);
    expect(refused([work, usdc(usdLimit)], ctx)).toBe('allowed');
    expect(refused([work, usdc(usdLimit + 1n)], ctx)).toBe('fee-cap');
    expect(refused([work, ethFee(weiLimit)], ctx)).toBe('allowed');
    expect(refused([work, ethFee(weiLimit + 1n)], ctx)).toBe('fee-cap');
  });

  it.each<[string, BorrowSignContext, bigint]>([
    ['Ethereum', ETHEREUM, 1_000_000n],
    ['Base', BASE, 50_000n]
  ])('keeps the limit of the document on %s for a batch that borrows', (_label, ctx, limit) => {
    const { pool, loan } = ctx.markets[0] ?? BASE_MARKET;
    const work = { ...borrow(loan.contractAddress), to: pool };
    const usdc = (amount: bigint) => usdcFee(amount, FEE_RECIPIENT, loan.contractAddress);
    expect(refused([work, usdc(limit)], ctx)).toBe('allowed');
    expect(refused([work, usdc(limit + 1n)], ctx)).toBe('fee-cap');
    // The place of the borrow in the batch does not matter.
    expect(refused([work, approve(loan.contractAddress, pool), usdc(limit + 1n)], ctx)).toBe('fee-cap');
    expect(refused([work, ethFee(1n)], ctx)).toBe('fee-token');
  });

  it.each<[string, BorrowSignRefusal, BatchCall[]]>([
    ['another recipient in USDC', 'fee-recipient', [repay(), usdcFee(1n, STRANGER)]],
    ['another recipient in ETH', 'fee-recipient', [repay(), ethFee(1n, STRANGER)]],
    ['the executor when the config names a fee recipient', 'fee-recipient', [repay(), usdcFee(1n, EXECUTOR)]],
    ['a fee of 0', 'fee-cap', [repay(), transfer(USDC, FEE_RECIPIENT, 0n)]],
    ['another fee token', 'fee-token', [repay(), usdcFee(1n, FEE_RECIPIENT, STRANGER)]],
    ['a fee in WETH', 'recipient', [repay(), transfer(WETH, FEE_RECIPIENT)]],
    ['a USDC fee that is not the last call', 'function', [usdcFee(1n), repay()]],
    ['an ETH fee that is not the last call', 'target', [ethFee(1n), repay()]],
    ['two fees in USDC', 'function', [repay(), usdcFee(1n), usdcFee(1n)]],
    ['two fees in both tokens', 'target', [repay(), ethFee(1n), usdcFee(1n)]],
    ['a fee with no work in USDC', 'fee-only', [usdcFee(1n)]],
    ['a fee with no work in ETH', 'fee-only', [ethFee(1n)]]
  ])('refuses %s', (_label, reason, calls) => {
    expect(refused(calls)).toBe(reason);
  });

  it('refuses a USDC fee with extra calldata', () => {
    const fee = usdcFee(1n);
    expect(refused([repay(), { ...fee, data: concatHex([fee.data, '0x00']) }])).toBe('function');
  });

  it('pays the executor when the config names no fee recipient', () => {
    const { feeRecipient: _omitted, ...chain } = BASE.chain;
    expect(refused([repay(), usdcFee(1n, EXECUTOR)], { ...BASE, chain })).toBe('allowed');
    expect(refused([repay(), usdcFee(1n, FEE_RECIPIENT)], { ...BASE, chain })).toBe('fee-recipient');
  });
});

// The builders and the rules have different owners. A change on one side must fail here.
describe.each<[string, BorrowSignContext, BorrowMarketConfig]>([
  ['Base', BASE, BASE_MARKET],
  ['Ethereum', ETHEREUM, ETHEREUM_MARKET]
])('the real batches on %s', (_label, ctx, market) => {
  const input = (feeUnits: bigint) => ({ market, address: LOAN, feeUnits });
  const source = circleOf(ctx.chain.chainId === 1 ? 0 : 6, market.loan.contractAddress);
  const loanBurn: LoanBurn = {
    source,
    plan: {
      intent: {
        value: 900_000_000n,
        destinationCaller: addressToBytes32(source.target.executor),
        hookData: encodeExecutorHookData(source.target, midenAccountRefToXReserveRecipient(ACCOUNT), LOAN)
      },
      quote: { signedQuote: '0xabcd', feeTotalAmount: 200_000n }
    },
    expiresAt: NOW + 120
  };
  const collateralWei = 2n * ETH;
  const usd = 40_000n;
  const wei = parseEther('0.0001');
  const usdcReturn = buildReturnUsdcCalls({ ...input(usd), availableUnits: USDC_UNITS, burn: loanBurn });
  const ethReturn = [...buildUnwrapCalls({ market, address: LOAN, wethWei: 5n }), epochDeposit()];
  const batches: ReadonlyArray<[string, BorrowBatch]> = [
    ['open', buildOpenCalls({ ...input(usd), supplyWei: ETH, borrowUnits: USDC_UNITS, burn: loanBurn })],
    ['more', buildMoreCalls({ ...input(usd), borrowUnits: USDC_UNITS, burn: loanBurn })],
    ['take', buildTakeCalls({ ...input(wei), take: { wei: ETH, all: false } })],
    ['take all', buildTakeCalls({ ...input(wei), take: { wei: ETH, all: true }, idleWethWei: 5n })],
    [
      'sell',
      buildSellCalls({
        ...input(usd),
        sellWei: ETH,
        minimumUsdcUnits: USDC_UNITS,
        collateralWei,
        closes: false
      })
    ],
    [
      'sell that closes',
      buildSellCalls({ ...input(wei), sellWei: ETH, minimumUsdcUnits: USDC_UNITS, collateralWei, closes: true })
    ],
    ['repay', buildRepayCalls({ ...input(usd), availableUnits: USDC_UNITS, collateralWei, closes: false })],
    ['repay that closes', buildRepayCalls({ ...input(wei), availableUnits: USDC_UNITS, collateralWei, closes: true })],
    [
      'repay that closes, with idle WETH',
      buildRepayCalls({
        ...input(wei),
        availableUnits: USDC_UNITS,
        collateralWei,
        closes: true,
        idleWethWei: 5n
      })
    ],
    ['add', buildAddCalls({ ...input(wei), availableWei: ETH })],
    ['return of USDC', usdcReturn],
    [
      'return of ETH, with idle WETH',
      { calls: ethReturn, fee: { address: zeroAddress, decimals: 18, units: parseEther('0.0001') } }
    ]
  ];

  it.each(batches)('allows %s, with the fee call and without it', (_kind, { calls, fee }) => {
    const feeCall = buildFeeCall({ token: fee.address, recipient: FEE_RECIPIENT, amount: fee.units });
    expect(refused([...calls, feeCall], ctx, CLAIM)).toBe('allowed');
    expect(refused(calls, ctx, CLAIM)).toBe('allowed');
  });

  it.each(batches)('refuses %s for another loan address', (_kind, { calls }) => {
    expect(refused(calls, { ...ctx, loanAddress: STRANGER }, CLAIM)).not.toBe('allowed');
  });

  it('has the exit limit for the fee of a USDC return, which does not borrow', () => {
    const limit = BORROW_EXIT_MAX_FEE_MICRO_USD[ctx.chain.chainId === 1 ? 'l1' : 'l2'];
    const withFee = (amount: bigint) => [
      ...usdcReturn.calls,
      usdcFee(amount, FEE_RECIPIENT, market.loan.contractAddress)
    ];
    expect(refused(withFee(limit), ctx)).toBe('allowed');
    expect(refused(withFee(limit + 1n), ctx)).toBe('fee-cap');
  });

  it('refuses a USDC return to another Miden account', () => {
    expect(refused(usdcReturn.calls, { ...ctx, accountPublicKey: OTHER_ACCOUNT })).toBe('recipient');
  });

  it('refuses an ETH return with no claim, or with a value on a call before the deposit', () => {
    expect(refused(ethReturn, ctx)).toBe('claim');
    for (const index of [0, 1]) {
      const withValue = ethReturn.map((item, i) => (i === index ? { ...item, value: 1n } : item));
      expect(refused(withValue, ctx, CLAIM)).toBe('value');
    }
  });

  describe('the real ETH return', () => {
    const { chainId } = ctx.chain;
    const loan = { accountId: ACCOUNT, address: LOAN, chainId };
    const lock: EthLock = {
      config: { chainId, compact: COMPACT, allocator: ALLOCATOR, resetPeriod: 4, scope: 0 },
      id: LOCK_ID,
      balance: ETH,
      withdrawal: { status: 'Disabled' }
    };

    beforeEach(() => {
      mockSnapshot = snapshotWithEth(ctx.chain.key, chainId);
      jest.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
      jest
        .spyOn(global, 'fetch')
        .mockImplementation(async (url, init) => epochAnswer(String(url), init?.body, chainId));
    });
    afterEach(() => jest.restoreAllMocks());

    it('allows the deposit that the builder makes, with the claim of its record only', async () => {
      const { calls: deposits, record } = await buildEthDeposit(loan, lock, ETH);
      const claim = { nonce: record.nonce, expires: record.expires, minTokenOut: record.minimumUnits };
      const ethFeeCall = buildFeeCall({ token: zeroAddress, recipient: FEE_RECIPIENT, amount: wei });
      const unwrap = buildUnwrapCalls({ market, address: LOAN, wethWei: 5n });
      expect(claim).toEqual({ nonce: '77', expires: String(NOW + 13_800), minTokenOut: '99950000' });
      for (const calls of [deposits, [...deposits, ethFeeCall], [...unwrap, ...deposits, ethFeeCall]]) {
        expect(refused(calls, ctx, claim)).toBe('allowed');
      }
      expect(refused(deposits, ctx)).toBe('claim');
      expect(refused(deposits, ctx, { ...claim, minTokenOut: '99949999' })).not.toBe('allowed');
      expect(refused(deposits, { ...ctx, accountPublicKey: OTHER_ACCOUNT }, claim)).not.toBe('allowed');
      expect(refused(deposits, { ...ctx, loanAddress: STRANGER }, claim)).not.toBe('allowed');
    });

    it.each<LockCall>(['enable', 'disable', 'withdraw'])('allows the %s call of the builder, alone', kind => {
      const recovery = lockCallOf(kind, lock, LOAN);
      expect(refused([recovery], ctx)).toBe('allowed');
      expect(refused([recovery, ethFee(1n)], ctx)).toBe('recovery-batch');
      expect(refused([lockCallOf(kind, { ...lock, id: LOCK_ID + 1n }, LOAN)], ctx)).toBe('lock');
    });

    it('refuses a withdrawal to another address', () => {
      expect(refused([lockCallOf('withdraw', lock, STRANGER)], ctx)).not.toBe('allowed');
    });
  });
});

/** The test document with an Epoch route for native ETH on `chainId`. */
function snapshotWithEth(key: string, chainId: number): BridgeConfigSnapshot {
  const copy: BridgeConfigSnapshot = JSON.parse(JSON.stringify(TEST_BRIDGE_CONFIG_SNAPSHOT));
  const reads = copy.derived?.chains[11155111];
  if (!copy.config || !copy.derived || !reads) throw new Error('The test snapshot is missing');
  copy.config.supportedEvmChains[key] = {
    chainId,
    bridges: {
      epoch: {
        depositEnabled: true,
        withdrawalEnabled: true,
        tokens: { ETH: { contractAddress: zeroAddress, outputs: [] } }
      }
    }
  };
  copy.derived.chains[chainId] = {
    ...reads,
    epoch: {
      tokens: {
        ETH: {
          state: 'ok',
          value: { symbol: 'ETH', decimals: 18, midenFaucetId: FAUCET, midenSymbol: 'ETH', midenDecimals: 8 }
        }
      }
    }
  };
  return copy;
}

/** The Epoch service: its settings, a nonce and a quote. All other parts are the code of the SDK and the builders. */
function epochAnswer(url: string, body: BodyInit | null | undefined, chainId: number): Response {
  switch (new URL(url).pathname) {
    case '/health':
      return Response.json({
        status: 'healthy',
        allocatorAddresses: { [chainId]: ALLOCATOR },
        arbiterAddresses: { [chainId]: ARBITER },
        compactAddresses: { [chainId]: COMPACT },
        compactLockResetPeriod: 4,
        compactLockScope: 0,
        compactExpirySeconds: 13_500,
        compactExpiryBufferSeconds: 300,
        midenRecallBufferBlocks: 0,
        midenVirtualChainId: 999_999_999,
        midenTestnetVirtualChainId: 999_999_998,
        midenMainnetVirtualChainId: 999_999_997
      });
    case `/suggested-nonce/${chainId}/${LOAN}`:
      return Response.json({ nonce: '77' });
    case '/checkIfDepositNeeded':
      return Response.json({ tokenIn: JSON.parse(String(body)).compact.amount, tokenOut: '99950000', path: [] });
    default:
      throw new Error(`not a stubbed Epoch path: ${url}`);
  }
}
