/**
 * @jest-environment node
 */
import { encodeFunctionResult, erc20Abi, type Address, type Hex } from 'viem';

import { SHIELD_CANONICAL_MULTICALL3, SHIELD_CHAIN_METADATA } from './constants';
import { SHIELD_MULTICALL3_ABI, readMulticallNativeAndTokens } from './multicall';

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const USDC = SHIELD_CHAIN_METADATA[8453]!.usdc;

describe('readMulticallNativeAndTokens', () => {
  it('throws on failed native balance subcall', async () => {
    const encoded = encodeFunctionResult({
      abi: SHIELD_MULTICALL3_ABI,
      functionName: 'aggregate3',
      result: [
        { success: false, returnData: '0x' },
        { success: true, returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 10n }) }
      ]
    });

    await expect(
      readMulticallNativeAndTokens(async () => encoded, [{ account: BURNER, tokens: [USDC] }])
    ).rejects.toThrow(/native balance subcall failed/i);
  });

  it('throws on failed ERC-20 balanceOf subcall', async () => {
    const encoded = encodeFunctionResult({
      abi: SHIELD_MULTICALL3_ABI,
      functionName: 'aggregate3',
      result: [
        {
          success: true,
          returnData: encodeFunctionResult({ abi: SHIELD_MULTICALL3_ABI, functionName: 'getEthBalance', result: 5n })
        },
        { success: false, returnData: '0x' }
      ]
    });

    await expect(
      readMulticallNativeAndTokens(async () => encoded, [{ account: BURNER, tokens: [USDC] }])
    ).rejects.toThrow(/token balanceOf subcall failed/i);
  });

  it('throws on empty 0x returnData or malformed ABI payload', async () => {
    const emptyReturn = encodeFunctionResult({
      abi: SHIELD_MULTICALL3_ABI,
      functionName: 'aggregate3',
      result: [
        {
          success: true,
          returnData: encodeFunctionResult({ abi: SHIELD_MULTICALL3_ABI, functionName: 'getEthBalance', result: 5n })
        },
        { success: true, returnData: '0x' }
      ]
    });

    await expect(
      readMulticallNativeAndTokens(async () => emptyReturn, [{ account: BURNER, tokens: [USDC] }])
    ).rejects.toThrow(/token balanceOf subcall failed/i);

    const malformedReturn = encodeFunctionResult({
      abi: SHIELD_MULTICALL3_ABI,
      functionName: 'aggregate3',
      result: [
        {
          success: true,
          returnData: encodeFunctionResult({ abi: SHIELD_MULTICALL3_ABI, functionName: 'getEthBalance', result: 5n })
        },
        { success: true, returnData: '0x1234' as Hex }
      ]
    });

    await expect(
      readMulticallNativeAndTokens(async () => malformedReturn, [{ account: BURNER, tokens: [USDC] }])
    ).rejects.toThrow();

    const truncated = encodeFunctionResult({
      abi: SHIELD_MULTICALL3_ABI,
      functionName: 'aggregate3',
      result: [
        {
          success: true,
          returnData: encodeFunctionResult({ abi: SHIELD_MULTICALL3_ABI, functionName: 'getEthBalance', result: 5n })
        }
      ]
    });

    await expect(
      readMulticallNativeAndTokens(
        async to => {
          expect(to).toBe(SHIELD_CANONICAL_MULTICALL3);
          return truncated;
        },
        [{ account: BURNER, tokens: [USDC] }]
      )
    ).rejects.toThrow();
  });
});
