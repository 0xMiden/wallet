/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';
import { decodeAbiParameters, parseAbiParameters, type Hex } from 'viem';

import { price } from './harness';
import { MAX_PRICE_DEVIATION_BPS } from '../src/admin/contract';
import { passesPriceCheck, priceFloor, quotedMinAmountOut, referenceOut } from '../src/admin/swap-price';
import { approveCalldata, hasUniswap, quoteCalldata, swapCalldata, uniswapDeployment } from '../src/admin/uniswap';
import { DEFAULT_NATIVE_PRICES, USD_SYMBOL } from '../src/config';

const USDC_BASE: Hex = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const RELAYER: Hex = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';

describe('the deployment table', () => {
  it('covers every known chain whose native coin is not a USD coin', () => {
    const known = [...DEFAULT_NATIVE_PRICES];
    expect(known.map(([chainId]) => [chainId, hasUniswap(chainId)])).toEqual(
      known.map(([chainId, symbol]) => [chainId, symbol !== USD_SYMBOL])
    );
  });
});

describe('the calldata', () => {
  it('uses the selectors of SwapRouter02 and QuoterV2', () => {
    const deployment = uniswapDeployment(8453);
    if (deployment === null) throw new Error('Base has no deployment');
    const swap = swapCalldata(deployment, {
      token: USDC_BASE,
      fee: 500,
      amountIn: 1n,
      minAmountOut: 1n,
      relayer: RELAYER,
      deadline: 1n
    });
    // The selectors of the Uniswap source, checked on Base and Arbitrum with eth_call. The arguments of the multicall
    // decode here with no ABI of the source.
    const [, calls] = decodeAbiParameters(parseAbiParameters('uint256, bytes[]'), `0x${swap.slice(10)}`);
    const quote = quoteCalldata(deployment, USDC_BASE, 1n, 500);
    const approve = approveCalldata(deployment.router, 1n);
    expect([swap, ...calls, quote, approve].map(data => data.slice(0, 10))).toEqual([
      '0x5ae401dc', // multicall(uint256,bytes[])
      '0x04e45aaf', // exactInputSingle, with no deadline field
      '0x49404b7c', // unwrapWETH9(uint256,address)
      '0xc6a5026a', // quoteExactInputSingle
      '0x095ea7b3' // approve(address,uint256)
    ]);
  });
});

describe('the price check', () => {
  it('prices a stable token at 1 USD against the native price', () => {
    // 100 USDC at 2000 USD per coin is 0.05 coin.
    expect(referenceOut(100_000_000n, 6, price('2000'))).toBe(50_000_000_000_000_000n);
    // 5 tokens of 18 decimals at 3456.78 USD: 5 × 10^18 × 100 / 345678 wei, rounded down.
    expect(referenceOut(5n * 10n ** 18n, 18, price('3456.78'))).toBe(1_446_432_807_410_364n);
  });

  it('refuses an output more than the deviation under the reference', () => {
    expect(MAX_PRICE_DEVIATION_BPS).toBe(300n);
    expect(passesPriceCheck(9_700n, 10_000n)).toBe(true);
    expect(passesPriceCheck(9_699n, 10_000n)).toBe(false);
    expect(passesPriceCheck(1n, 0n)).toBe(false);
    // The floor rounds up, so a reference that does not divide never lets one wei under it pass.
    expect(priceFloor(10_001n)).toBe(9_701n);
  });

  it('keeps the quoted minimum at or above the floor', () => {
    expect(quotedMinAmountOut(10_000n, 10_000n)).toBe(9_950n);
    // An output at the floor: 0.5 % less would be under the floor, so the minimum is the floor.
    expect(quotedMinAmountOut(9_700n, 10_000n)).toBe(9_700n);
  });
});
