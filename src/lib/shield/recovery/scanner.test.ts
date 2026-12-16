/**
 * @jest-environment node
 */
import { encodeFunctionResult, erc20Abi, parseAbi, type Address } from 'viem';

import { scanShieldRecoveryBatch } from './scanner';

const MULTICALL3_ABI = parseAbi([
  'function getEthBalance(address addr) view returns (uint256 balance)',
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])'
]);

const ADDR_0: Address = '0x1111111111111111111111111111111111111111';
const ADDR_1: Address = '0x2222222222222222222222222222222222222222';
const ADDR_2: Address = '0x3333333333333333333333333333333333333333';

describe('Shield Seed Recovery Scanner', () => {
  it('discovers funded or previously active burners across Multicall3 site/epoch gap batch', async () => {
    const response = encodeFunctionResult({
      abi: MULTICALL3_ABI,
      functionName: 'aggregate3',
      result: [
        // ADDR_0: 0 ETH, 0 USDC (but active log hint!)
        {
          success: true,
          returnData: encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: 'getEthBalance', result: 0n })
        },
        { success: true, returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 0n }) },
        // ADDR_1: 0 ETH, 0 USDC, no activity -> skipped
        {
          success: true,
          returnData: encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: 'getEthBalance', result: 0n })
        },
        { success: true, returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 0n }) },
        // ADDR_2: funded 12.5 USDC
        {
          success: true,
          returnData: encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: 'getEthBalance', result: 1_000n })
        },
        {
          success: true,
          returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 12_500_000n })
        }
      ]
    });

    const scan = await scanShieldRecoveryBatch({
      chainId: 8453,
      startSiteIndex: 0,
      siteBatchSize: 10,
      epochsPerSite: 3,
      previewAddresses: async () => [
        { siteIndex: 0, epoch: 0, address: ADDR_0 },
        { siteIndex: 0, epoch: 1, address: ADDR_1 },
        { siteIndex: 1, epoch: 0, address: ADDR_2 }
      ],
      ethCall: async () => response,
      hasTransferOrAuthActivity: async () => new Set([ADDR_0])
    });

    expect(scan).toEqual({
      scannedCount: 3,
      nextSiteIndex: 10,
      discovered: [
        { siteIndex: 0, epoch: 0, address: ADDR_0, nativeWei: 0n, usdcBalance: 0n, hasPastActivity: true },
        { siteIndex: 1, epoch: 0, address: ADDR_2, nativeWei: 1_000n, usdcBalance: 12_500_000n, hasPastActivity: false }
      ]
    });
  });
});
