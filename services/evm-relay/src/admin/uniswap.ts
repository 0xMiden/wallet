// The Uniswap v3 deployments that a rebalance uses, and the calldata that the Worker builds for them. The Worker builds
// every call itself from the pinned addresses of this table. It never signs calldata, an address or a route that a
// third-party API gives.
//
// Each address comes from the Uniswap deployments feed (developers.uniswap.org/deployments.json) and was read on the
// chain: the router and the quoter have code, `factory()` of both is the v3 factory of the row, and `WETH9()` of both
// is the wrapped native token of the row. A chain that is not in the table has no rebalance.
import { decodeFunctionResult, encodeFunctionData, erc20Abi, parseAbi } from 'viem';

import type { Hex } from '../parse';

export interface UniswapDeployment {
  /** The Uniswap v3 factory. The table does not call it; it records the deployment that the check read. */
  factory: Hex;
  /** `SwapRouter02`. The relayer approves it and calls it. */
  router: Hex;
  /** `QuoterV2`. The Worker reads quotes from it with `eth_call` only. */
  quoter: Hex;
  /** The wrapped native token: `WETH9()` of the router. The swap sells the stable token for it, then unwraps it. */
  wrappedNative: Hex;
}

/** The deployment of each chain, by chain id. Lower-case addresses, like the rest of the config. */
const DEPLOYMENTS: ReadonlyMap<number, UniswapDeployment> = new Map([
  [
    1, // Ethereum
    {
      factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984',
      router: '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45',
      quoter: '0x61ffe014ba17989e743c5f6cb21bf9697530b21e',
      wrappedNative: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'
    }
  ],
  [
    10, // Optimism
    {
      factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984',
      router: '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45',
      quoter: '0x61ffe014ba17989e743c5f6cb21bf9697530b21e',
      wrappedNative: '0x4200000000000000000000000000000000000006'
    }
  ],
  [
    137, // Polygon: WPOL
    {
      factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984',
      router: '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45',
      quoter: '0x61ffe014ba17989e743c5f6cb21bf9697530b21e',
      wrappedNative: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270'
    }
  ],
  [
    4663, // Robinhood: the WETH of docs.robinhood.com is also `WETH9()` of the router
    {
      factory: '0x1f7d7550b1b028f7571e69a784071f0205fd2efa',
      router: '0xcaf681a66d020601342297493863e78c959e5cb2',
      quoter: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7',
      wrappedNative: '0x0bd7d308f8e1639fab988df18a8011f41eacad73'
    }
  ],
  [
    8453, // Base
    {
      factory: '0x33128a8fc17869897dce68ed026d694621f6fdfd',
      router: '0x2626664c2603336e57b271c5c0b26f421741e481',
      quoter: '0x3d4e44eb1374240ce5f1b871ab261cd16335b76a',
      wrappedNative: '0x4200000000000000000000000000000000000006'
    }
  ],
  [
    42161, // Arbitrum One
    {
      factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984',
      router: '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45',
      quoter: '0x61ffe014ba17989e743c5f6cb21bf9697530b21e',
      wrappedNative: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1'
    }
  ],
  [
    84532, // Base Sepolia
    {
      factory: '0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24',
      router: '0x94cc0aac535ccdb3c01d6787d6413c739ae12bc4',
      quoter: '0xc5290058841028f1614f3a6f0f5816cad0df5e27',
      wrappedNative: '0x4200000000000000000000000000000000000006'
    }
  ],
  [
    421614, // Arbitrum Sepolia
    {
      factory: '0x248ab79bbb9bc29bb72f7cd42f17e054fc40188e',
      router: '0x101f443b4d1b059569d643917553c771e1b9663e',
      quoter: '0x2779a0cc1c3e0e44d2542ec3e79e3864ae93ef0b',
      wrappedNative: '0x980b62da83eff3d4576c647993b0c1d7faf17c73'
    }
  ],
  [
    11155111, // Sepolia
    {
      factory: '0x0227628f3f023bb0b980b67d528571c95c6dac1c',
      router: '0x3bfa4769fb09eefc5a80d6e87c3b9c650f7ae48e',
      quoter: '0xed1f6473345f45b75f8179591dd5ba1888cf2fb3',
      wrappedNative: '0xfff9976782d46cc05630d1f6ebab18b2324d6b14'
    }
  ]
]);

/** The fee tiers that the quote reads, in hundredths of a basis point. One pool per tier and pair can exist. */
export const FEE_TIERS: readonly number[] = [100, 500, 3000, 10000];

/**
 * The `ADDRESS_THIS` constant of SwapRouter02 (`Constants.sol`). As the recipient of a swap it means the router
 * itself, so the wrapped native coin stays in the router until `unwrapWETH9` in the same multicall sends it on.
 */
export const ADDRESS_THIS: Hex = '0x0000000000000000000000000000000000000002';

/**
 * The SwapRouter02 functions of a rebalance, as in github.com/Uniswap/swap-router-contracts: `multicall(uint256,bytes[])`
 * of `IMulticallExtended` checks the deadline, `exactInputSingle` of `IV3SwapRouter` has no deadline field, and
 * `unwrapWETH9(uint256,address)` of the v3-periphery `PeripheryPayments` sends the whole WETH9 balance of the router.
 */
export const ROUTER_ABI = parseAbi([
  'function multicall(uint256 deadline, bytes[] data) payable returns (bytes[] results)',
  'struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)',
  'function unwrapWETH9(uint256 amountMinimum, address recipient) payable'
]);

/** `quoteExactInputSingle` of QuoterV2. It is not a view function, so the Worker calls it with `eth_call` only. */
export const QUOTER_ABI = parseAbi([
  'struct QuoteExactInputSingleParams { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }',
  'function quoteExactInputSingle(QuoteExactInputSingleParams params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)'
]);

/** The deployment of the chain, or null when the Worker knows no verified deployment there. */
export function uniswapDeployment(chainId: number): UniswapDeployment | null {
  return DEPLOYMENTS.get(chainId) ?? null;
}

/** True when the Worker knows a verified Uniswap deployment on the chain, so a rebalance is possible there. */
export function hasUniswap(chainId: number): boolean {
  return DEPLOYMENTS.has(chainId);
}

/** The chain ids of the table, in table order. The tests compare them with the chains of the config. */
export function uniswapChainIds(): number[] {
  return [...DEPLOYMENTS.keys()];
}

/** The calldata of `quoteExactInputSingle` on the quoter: sell `amountIn` of the token for the wrapped native coin. */
export function quoteCalldata(deployment: UniswapDeployment, token: Hex, amountIn: bigint, fee: number): Hex {
  return encodeFunctionData({
    abi: QUOTER_ABI,
    functionName: 'quoteExactInputSingle',
    args: [{ tokenIn: token, tokenOut: deployment.wrappedNative, amountIn, fee, sqrtPriceLimitX96: 0n }]
  });
}

/** The output of a quote result. Throws when the result does not decode. */
export function decodeQuote(data: Hex): bigint {
  const [amountOut] = decodeFunctionResult({ abi: QUOTER_ABI, functionName: 'quoteExactInputSingle', data });
  return amountOut;
}

export interface SwapCall {
  token: Hex;
  fee: number;
  amountIn: bigint;
  minAmountOut: bigint;
  /** The only recipient of the native coin. The route always passes the relayer. */
  relayer: Hex;
  /** Unix seconds. The multicall reverts after it. */
  deadline: bigint;
}

/**
 * The calldata of the swap on the router: one multicall with a deadline that sells the token for the wrapped native
 * coin into the router (`ADDRESS_THIS`), then unwraps it to the relayer. Both calls require `minAmountOut`, so the
 * transaction reverts when the pool pays less.
 */
export function swapCalldata(deployment: UniswapDeployment, call: SwapCall): Hex {
  const exactInputSingle = encodeFunctionData({
    abi: ROUTER_ABI,
    functionName: 'exactInputSingle',
    args: [
      {
        tokenIn: call.token,
        tokenOut: deployment.wrappedNative,
        fee: call.fee,
        recipient: ADDRESS_THIS,
        amountIn: call.amountIn,
        amountOutMinimum: call.minAmountOut,
        sqrtPriceLimitX96: 0n
      }
    ]
  });
  const unwrap = encodeFunctionData({
    abi: ROUTER_ABI,
    functionName: 'unwrapWETH9',
    args: [call.minAmountOut, call.relayer]
  });
  return encodeFunctionData({
    abi: ROUTER_ABI,
    functionName: 'multicall',
    args: [call.deadline, [exactInputSingle, unwrap]]
  });
}

/** The calldata of the ERC-20 `approve(spender, amount)`. */
export function approveCalldata(spender: Hex, amount: bigint): Hex {
  return encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] });
}
