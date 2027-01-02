/**
 * The calls that each operation runs at the loan address, as one relay batch. A batch succeeds as a whole or changes
 * nothing. The submitter adds the fee call of the relay as the last call, and the relay takes at most 8 calls with it,
 * so a batch here has at most 7. Each batch names the token and the amount of the fee, and leaves that amount at the
 * address. No batch leaves an allowance behind.
 *
 * To price a batch, build it with a provisional `feeUnits`, ask the relay for a quote, and build it again with the
 * quoted fee. Only amounts change between the two. This module reads nothing and signs nothing.
 */
import { type Address, encodeFunctionData, erc20Abi, maxUint256, zeroAddress } from 'viem';

import type { BatchCall } from 'lib/evm-relay/batch';
import type { RelayFeeAsset } from 'lib/evm-relay/quote';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';
import type { UsdcxExecutorSource } from 'lib/usdcx/constant';
import { buildDepositForBurnWithHookAndFeesArgs, type ExecutorBurnPlan } from 'lib/usdcx/executor';
import { TOKEN_MESSENGER_WITH_FEES_ABI } from 'lib/usdcx/protocol';

import { AAVE_POOL_ABI, AAVE_VARIABLE_RATE, SWAP_ROUTER_ABI, WETH_DEPOSIT_ABI } from './abi';
import { BORROW_ETH_DECIMALS, BORROW_USDC_DECIMALS, type BorrowOperationKind } from './types';

/** The most calls of a batch without the fee call. */
export const MAX_BORROW_CALLS = 7;
/** The Uniswap pool that sells the ETH: 0.05%. */
export const SALE_POOL_FEE = 500;

/** The parts of a market that its calls name. */
export type BatchMarket = Pick<BorrowMarketConfig, 'pool' | 'collateral' | 'loan' | 'swapRouter'>;

/** What the batch of an operation leaves at the address for the relay: USDC units, or wei for the zero address. */
export interface BorrowBatchFee extends RelayFeeAsset {
  units: bigint;
}

export interface BorrowBatch {
  /** Without the fee call. */
  calls: BatchCall[];
  fee: BorrowBatchFee;
}

interface BatchInput {
  market: BatchMarket;
  /** The loan address, which runs the batch. */
  address: Address;
  /** The relay fee, in the token of `relayFeeAssetOf`. */
  feeUnits: bigint;
}

type BatchOwner = Pick<BatchInput, 'market' | 'address'>;

/** What the calls of a Circle burn need. */
export interface BurnTerms {
  source: UsdcxExecutorSource;
  plan: ExecutorBurnPlan;
}

/** The Circle burn that sends the borrowed USDC to Miden. The quote lives about two minutes. */
export interface LoanBurn extends BurnTerms {
  /**
   * The end of Circle's quote in unix SECONDS, as the deadline of a batch. A block after this time can refuse the burn,
   * and the relayer then pays for nothing. So the deadline of the batch must not be later.
   */
  expiresAt: number;
}

/**
 * ETH to take out of Aave. With `all`, the batch takes out everything, with the yield up to its block, and `wei` is the
 * collateral of the last read. Aave refuses `all` while there is a debt.
 */
export interface EthToTake {
  wei: bigint;
  all: boolean;
}

/** Aave keeps a scaled balance, so a read and a withdrawal can differ by some wei. */
const ROUNDING_WEI = 10n;

/** All the USDC that a burn takes: the amount that arrives on Miden, and Circle's fee on top of it. */
export const burnTotal = ({ intent, quote }: ExecutorBurnPlan) => intent.value + quote.feeTotalAmount;

const usdcFee = ({ loan }: Pick<BorrowMarketConfig, 'loan'>): RelayFeeAsset => ({
  address: loan.contractAddress,
  decimals: BORROW_USDC_DECIMALS
});

/**
 * The token that pays the relay fee of an operation. A `return` of USDC pays in USDC (`buildReturnUsdcCalls`).
 * - USDC pays when the batch has USDC and no free ETH: `open`, `more`, a part of `sell` and a part of `repay`.
 * - ETH pays when the batch has free ETH at its end: `take`, `add`, `return`, and a `sell` or `repay` that closes the
 *   loan. So these need no extra debt for the fee, and they also work for a loan with no debt.
 */
export function relayFeeAssetOf(
  kind: BorrowOperationKind,
  closes: boolean,
  market: Pick<BorrowMarketConfig, 'loan'>
): RelayFeeAsset {
  const eth: RelayFeeAsset = { address: zeroAddress, decimals: BORROW_ETH_DECIMALS };
  const usdc = usdcFee(market);
  switch (kind) {
    case 'open':
    case 'more':
      return usdc;
    case 'sell':
    case 'repay':
      return closes ? eth : usdc;
    case 'take':
    case 'add':
    case 'return':
      return eth;
  }
}

function assertAmount(amount: bigint, name: string): bigint {
  if (amount <= 0n || amount >= maxUint256) throw new TypeError(`borrow: the ${name} is not valid`);
  return amount;
}

function batchOf(kind: BorrowOperationKind, closes: boolean, input: BatchInput, calls: BatchCall[]): BorrowBatch {
  if (input.feeUnits < 0n) throw new TypeError('borrow: the relay fee is not valid');
  if (calls.length > MAX_BORROW_CALLS) throw new TypeError('borrow: the batch has too many calls');
  return { calls, fee: { ...relayFeeAssetOf(kind, closes, input.market), units: input.feeUnits } };
}

const approveCall = (token: Address, spender: Address, units: bigint): BatchCall => ({
  to: token,
  value: 0n,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, units] })
});

/** Turns ETH into WETH. */
export const wrapCall = ({ market }: Pick<BatchInput, 'market'>, wei: bigint): BatchCall => ({
  to: market.collateral.contractAddress,
  value: assertAmount(wei, 'ETH to lock'),
  data: encodeFunctionData({ abi: WETH_DEPOSIT_ABI, functionName: 'deposit' })
});

function supplyCalls({ market, address }: BatchOwner, amount: bigint): BatchCall[] {
  const wei = assertAmount(amount, 'ETH to lock');
  const weth = market.collateral.contractAddress;
  return [
    wrapCall({ market }, wei),
    approveCall(weth, market.pool, wei),
    {
      to: market.pool,
      value: 0n,
      data: encodeFunctionData({ abi: AAVE_POOL_ABI, functionName: 'supply', args: [weth, wei, address, 0] })
    }
  ];
}

function borrowCall({ market, address }: BatchOwner, units: bigint): BatchCall {
  return {
    to: market.pool,
    value: 0n,
    data: encodeFunctionData({
      abi: AAVE_POOL_ABI,
      functionName: 'borrow',
      args: [market.loan.contractAddress, assertAmount(units, 'USDC to borrow'), AAVE_VARIABLE_RATE, 0, address]
    })
  };
}

/**
 * The approval of Circle's fee entry point for the burn and its fee, and the burn. The burn uses the approval up.
 * `units` is the USDC that the batch has: the burn must leave the relay fee of it.
 */
function burnCalls({ market, address, feeUnits }: BatchInput, { source, plan }: BurnTerms, units: bigint): BatchCall[] {
  const usdc = market.loan.contractAddress;
  if (source.usdc.toLowerCase() !== usdc.toLowerCase()) {
    throw new TypeError('borrow: the Circle route is for another token');
  }
  const total = burnTotal(plan);
  if (total + feeUnits > units) throw new TypeError('borrow: the burn does not leave the relay fee');
  const args = buildDepositForBurnWithHookAndFeesArgs(source, plan.intent, plan.quote, address);
  return [
    approveCall(usdc, source.tokenMessengerWithFees, total),
    {
      to: source.tokenMessengerWithFees,
      value: 0n,
      data: encodeFunctionData({
        abi: TOKEN_MESSENGER_WITH_FEES_ABI,
        functionName: 'depositForBurnWithHookAndFees',
        args
      })
    }
  ];
}

/**
 * Repays `units`. With `all`, it repays the whole debt with at most `units`. Aave takes no more than the debt, so the
 * last call always takes back the rest of the approval.
 */
function repayCalls({ market, address }: BatchOwner, amount: bigint, all: boolean): BatchCall[] {
  const units = assertAmount(amount, 'USDC to repay');
  const usdc = market.loan.contractAddress;
  const repay: BatchCall = {
    to: market.pool,
    value: 0n,
    data: encodeFunctionData({
      abi: AAVE_POOL_ABI,
      functionName: 'repay',
      args: [usdc, all ? maxUint256 : units, AAVE_VARIABLE_RATE, address]
    })
  };
  return [approveCall(usdc, market.pool, units), repay, approveCall(usdc, market.pool, 0n)];
}

const withdrawToRouterCall = ({ market }: BatchOwner, { wei, all }: EthToTake): BatchCall => {
  const amount = assertAmount(wei, 'ETH to take out');
  return {
    to: market.pool,
    value: 0n,
    data: encodeFunctionData({
      abi: AAVE_POOL_ABI,
      functionName: 'withdraw',
      args: [market.collateral.contractAddress, all ? maxUint256 : amount, market.swapRouter]
    })
  };
};

/**
 * Takes ETH out of Aave as the native coin. The yield grows in each block, so the exact amount of `all` is not known
 * before the batch runs. The swap router unwraps all the WETH that it holds, thus nothing stays behind as WETH. The
 * calls run in one transaction, so nobody else can take the WETH from the router.
 */
function takeEthCalls(owner: BatchOwner, take: EthToTake, idleWethWei = 0n): BatchCall[] {
  const minimum = (take.all ? take.wei - ROUNDING_WEI : take.wei) + idleWethWei;
  return [
    withdrawToRouterCall(owner, take),
    ...(idleWethWei > 0n ? [wethToRouterCall(owner, idleWethWei)] : []),
    unwrapCall(owner, minimum)
  ];
}

const wethToRouterCall = ({ market }: BatchOwner, wei: bigint): BatchCall => ({
  to: market.collateral.contractAddress,
  value: 0n,
  data: encodeFunctionData({
    abi: erc20Abi,
    functionName: 'transfer',
    args: [market.swapRouter, assertAmount(wei, 'WETH to unwrap')]
  })
});

/** The router unwraps all its WETH and sends the ETH to the loan address. It reverts below `minimumWei`. */
const unwrapCall = ({ market, address }: BatchOwner, minimumWei: bigint): BatchCall => ({
  to: market.swapRouter,
  value: 0n,
  data: encodeFunctionData({
    abi: SWAP_ROUTER_ABI,
    functionName: 'unwrapWETH9',
    args: [assertAmount(minimumWei, 'smallest ETH to take out'), address]
  })
});

/** Turns WETH at the loan address into ETH there. A `return` batch starts with these calls when the address has WETH. */
export const buildUnwrapCalls = ({ wethWei, ...owner }: BatchOwner & { wethWei: bigint }): BatchCall[] => [
  wethToRouterCall(owner, wethWei),
  unwrapCall(owner, wethWei)
];

/** The first batch of a loan: lock the ETH that arrived, borrow, and send the USDC to Miden. The fee is in USDC. */
export function buildOpenCalls(
  input: BatchInput & { supplyWei: bigint; borrowUnits: bigint; burn: BurnTerms }
): BorrowBatch {
  const { supplyWei, borrowUnits, burn } = input;
  return batchOf('open', false, input, [
    ...supplyCalls(input, supplyWei),
    borrowCall(input, borrowUnits),
    ...burnCalls(input, burn, borrowUnits)
  ]);
}

/** Borrow more against the same ETH, and send the USDC to Miden. The fee is in USDC. */
export function buildMoreCalls(input: BatchInput & { borrowUnits: bigint; burn: BurnTerms }): BorrowBatch {
  const { borrowUnits, burn } = input;
  return batchOf('more', false, input, [borrowCall(input, borrowUnits), ...burnCalls(input, burn, borrowUnits)]);
}

/**
 * Take ETH out of Aave to the loan address, as the native coin. The fee comes out of that ETH. With `take.all` it is
 * also the clean-up after a forced sale that paid the whole debt. `idleWethWei` is WETH at the address, not in Aave.
 */
export function buildTakeCalls(input: BatchInput & { take: EthToTake; idleWethWei?: bigint }): BorrowBatch {
  const { take, idleWethWei, feeUnits } = input;
  if (take.wei <= feeUnits) throw new TypeError('borrow: the ETH to take out does not pay the relay fee');
  return batchOf('take', false, input, takeEthCalls(input, take, idleWethWei));
}

/**
 * Sell locked ETH on Uniswap and repay with it. The sale reverts below `minimumUsdcUnits`.
 * - Not `closes`: it repays the minimum less the relay fee, which is in USDC.
 * - `closes`: the minimum must cover the whole debt with its interest. The rest of the ETH comes out, and pays the fee.
 *
 * `collateralWei` is the ETH in Aave at the last read.
 */
export function buildSellCalls(
  input: BatchInput & { sellWei: bigint; minimumUsdcUnits: bigint; collateralWei: bigint; closes: boolean }
): BorrowBatch {
  const { market, address, feeUnits, sellWei, minimumUsdcUnits, collateralWei, closes } = input;
  const swap: BatchCall = {
    to: market.swapRouter,
    value: 0n,
    data: encodeFunctionData({
      abi: SWAP_ROUTER_ABI,
      functionName: 'exactInputSingle',
      args: [
        {
          tokenIn: market.collateral.contractAddress,
          tokenOut: market.loan.contractAddress,
          fee: SALE_POOL_FEE,
          recipient: address,
          // 0 tells the router to sell the WETH that it holds: the amount that the first call sent to it.
          amountIn: 0n,
          amountOutMinimum: assertAmount(minimumUsdcUnits, 'smallest USDC of the sale'),
          sqrtPriceLimitX96: 0n
        }
      ]
    })
  };
  return batchOf('sell', closes, input, [
    withdrawToRouterCall(input, { wei: sellWei, all: false }),
    swap,
    ...repayCalls(input, closes ? minimumUsdcUnits : minimumUsdcUnits - feeUnits, closes),
    ...(closes ? takeEthCalls(input, { wei: collateralWei - sellWei, all: true }) : [])
  ]);
}

/**
 * Repay with `availableUnits`, the USDC at the address.
 * - Not `closes`: it repays that amount less the relay fee, which is in USDC.
 * - `closes`: it repays the whole debt with at most that amount, and all the ETH comes out and pays the fee.
 *
 * `collateralWei` is the ETH in Aave at the last read.
 */
export function buildRepayCalls(
  input: BatchInput & { availableUnits: bigint; collateralWei: bigint; closes: boolean; idleWethWei?: bigint }
): BorrowBatch {
  const { feeUnits, availableUnits, collateralWei, closes, idleWethWei } = input;
  return batchOf('repay', closes, input, [
    ...repayCalls(input, closes ? availableUnits : availableUnits - feeUnits, closes),
    ...(closes ? takeEthCalls(input, { wei: collateralWei, all: true }, idleWethWei) : [])
  ]);
}

/** Send `availableUnits`, the USDC at the address, to Miden. The fee is in USDC, so a loan with no ETH can do it. */
export function buildReturnUsdcCalls(input: BatchInput & { availableUnits: bigint; burn: BurnTerms }): BorrowBatch {
  const { market, feeUnits, availableUnits, burn } = input;
  if (feeUnits < 0n) throw new TypeError('borrow: the relay fee is not valid');
  return { calls: burnCalls(input, burn, availableUnits), fee: { ...usdcFee(market), units: feeUnits } };
}

/** Lock `availableWei`, the ETH that arrived, less the relay fee, which is in ETH. */
export function buildAddCalls(input: BatchInput & { availableWei: bigint }): BorrowBatch {
  return batchOf('add', false, input, supplyCalls(input, input.availableWei - input.feeUnits));
}
