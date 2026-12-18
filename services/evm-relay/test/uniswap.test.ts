/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';
import { decodeFunctionData, encodeFunctionResult, erc20Abi, toFunctionSelector, type Hex } from 'viem';

import { price } from './harness';
import { MAX_PRICE_DEVIATION_BPS } from '../src/admin/contract';
import { deviationBps, passesPriceCheck, priceFloor, quotedMinAmountOut, referenceOut } from '../src/admin/swap-price';
import {
  ADDRESS_THIS,
  FEE_TIERS,
  QUOTER_ABI,
  ROUTER_ABI,
  approveCalldata,
  decodeQuote,
  hasUniswap,
  quoteCalldata,
  swapCalldata,
  uniswapChainIds,
  uniswapDeployment
} from '../src/admin/uniswap';
import { DEFAULT_NATIVE_PRICES, USD_SYMBOL } from '../src/config';

const USDC_BASE: Hex = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const RELAYER: Hex = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';

function baseDeployment() {
  const deployment = uniswapDeployment(8453);
  if (deployment === null) throw new Error('Base has no deployment');
  return deployment;
}

describe('the deployment table', () => {
  it('covers every known chain whose native coin is not a USD coin', () => {
    const expected = [...DEFAULT_NATIVE_PRICES]
      .filter(([, symbol]) => symbol !== USD_SYMBOL)
      .map(([chainId]) => chainId);
    expect(uniswapChainIds().sort((a, b) => a - b)).toEqual(expected.sort((a, b) => a - b));
  });

  it('has no rebalance on Arc, Arc Testnet or an unknown chain', () => {
    expect(hasUniswap(5042)).toBe(false);
    expect(hasUniswap(5042002)).toBe(false);
    expect(hasUniswap(999)).toBe(false);
    expect(uniswapDeployment(999)).toBeNull();
    expect(hasUniswap(8453)).toBe(true);
  });

  it('keeps every address in lower case', () => {
    for (const chainId of uniswapChainIds()) {
      const deployment = uniswapDeployment(chainId);
      if (deployment === null) throw new Error('missing deployment');
      for (const value of Object.values(deployment)) expect(value).toMatch(/^0x[0-9a-f]{40}$/);
    }
  });
});

describe('the calldata', () => {
  it('uses the selectors of SwapRouter02 and QuoterV2', () => {
    // The selectors of the Uniswap source, checked on Base and Arbitrum with eth_call.
    expect(toFunctionSelector('multicall(uint256,bytes[])')).toBe('0x5ae401dc');
    expect(toFunctionSelector('exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))')).toBe(
      '0x04e45aaf'
    );
    expect(toFunctionSelector('unwrapWETH9(uint256,address)')).toBe('0x49404b7c');
    expect(toFunctionSelector('quoteExactInputSingle((address,address,uint256,uint24,uint160))')).toBe('0xc6a5026a');
    const data = swapCalldata(baseDeployment(), {
      token: USDC_BASE,
      fee: 500,
      amountIn: 1n,
      minAmountOut: 1n,
      relayer: RELAYER,
      deadline: 1n
    });
    expect(data.slice(0, 10)).toBe('0x5ae401dc');
  });

  it('swaps into the router and unwraps only to the relayer, with the minimum and the deadline', () => {
    const deployment = baseDeployment();
    const data = swapCalldata(deployment, {
      token: USDC_BASE,
      fee: 3000,
      amountIn: 100_000_000n,
      minAmountOut: 49_000_000_000_000_000n,
      relayer: RELAYER,
      deadline: 1_700_000_600n
    });
    const multicall = decodeFunctionData({ abi: ROUTER_ABI, data });
    if (multicall.functionName !== 'multicall') throw new Error('not a multicall');
    const [deadline, calls] = multicall.args;
    expect(deadline).toBe(1_700_000_600n);
    expect(calls).toHaveLength(2);
    const [first, second] = calls;
    if (first === undefined || second === undefined) throw new Error('missing call');
    const swap = decodeFunctionData({ abi: ROUTER_ABI, data: first });
    if (swap.functionName !== 'exactInputSingle') throw new Error('not exactInputSingle');
    expect(swap.args[0]).toEqual({
      tokenIn: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      tokenOut: '0x4200000000000000000000000000000000000006',
      fee: 3000,
      recipient: '0x0000000000000000000000000000000000000002',
      amountIn: 100_000_000n,
      amountOutMinimum: 49_000_000_000_000_000n,
      sqrtPriceLimitX96: 0n
    });
    expect(ADDRESS_THIS).toBe('0x0000000000000000000000000000000000000002');
    const unwrap = decodeFunctionData({ abi: ROUTER_ABI, data: second });
    if (unwrap.functionName !== 'unwrapWETH9') throw new Error('not unwrapWETH9');
    expect(unwrap.args[0]).toBe(49_000_000_000_000_000n);
    expect(unwrap.args[1].toLowerCase()).toBe(RELAYER);
  });

  it('approves the exact amount to the router', () => {
    const deployment = baseDeployment();
    const decoded = decodeFunctionData({ abi: erc20Abi, data: approveCalldata(deployment.router, 123n) });
    if (decoded.functionName !== 'approve') throw new Error('not approve');
    expect(decoded.args[0].toLowerCase()).toBe(deployment.router);
    expect(decoded.args[1]).toBe(123n);
  });

  it('quotes one fee tier and reads its output', () => {
    const deployment = baseDeployment();
    const decoded = decodeFunctionData({ abi: QUOTER_ABI, data: quoteCalldata(deployment, USDC_BASE, 5n, 500) });
    expect(decoded.args[0]).toEqual({
      tokenIn: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      tokenOut: '0x4200000000000000000000000000000000000006',
      amountIn: 5n,
      fee: 500,
      sqrtPriceLimitX96: 0n
    });
    const result = encodeFunctionResult({
      abi: QUOTER_ABI,
      functionName: 'quoteExactInputSingle',
      result: [77n, 1n, 2, 3n]
    });
    expect(decodeQuote(result)).toBe(77n);
    expect(FEE_TIERS).toEqual([100, 500, 3000, 10000]);
  });
});

describe('the price check', () => {
  it('prices a stable token at 1 USD against the native price', () => {
    // 100 USDC at 2000 USD per coin is 0.05 coin.
    expect(referenceOut(100_000_000n, 6, price('2000'))).toBe(50_000_000_000_000_000n);
    // 5 tokens of 18 decimals at 3456.78 USD: 5 × 10^18 × 100 / 345678 wei, rounded down.
    expect(referenceOut(5n * 10n ** 18n, 18, price('3456.78'))).toBe((5n * 10n ** 20n) / 345678n);
    expect(referenceOut(5n * 10n ** 18n, 18, price('3456.78'))).toBe(1_446_432_807_410_364n);
  });

  it('refuses an output more than the deviation under the reference', () => {
    const reference = 10_000n;
    const floor = (reference * (10_000n - MAX_PRICE_DEVIATION_BPS)) / 10_000n;
    expect(priceFloor(reference)).toBe(floor);
    expect(passesPriceCheck(floor, reference)).toBe(true);
    expect(passesPriceCheck(floor - 1n, reference)).toBe(false);
    expect(passesPriceCheck(1n, 0n)).toBe(false);
    // The floor rounds up, so a reference that does not divide never lets one wei under it pass.
    expect(priceFloor(10_001n)).toBe(9_701n);
  });

  it('gives the deviation in basis points', () => {
    expect(deviationBps(9_980n, 10_000n)).toBe(-20);
    expect(deviationBps(10_050n, 10_000n)).toBe(50);
  });

  it('keeps the quoted minimum at or above the floor', () => {
    expect(quotedMinAmountOut(10_000n, 10_000n)).toBe(9_950n);
    // An output at the floor: 0.5 % less would be under the floor, so the minimum is the floor.
    expect(quotedMinAmountOut(9_700n, 10_000n)).toBe(9_700n);
  });
});
