import { decodeFunctionResult, encodeFunctionData, erc20Abi, parseAbi, type Address, type Hex } from 'viem';

import { SHIELD_CANONICAL_MULTICALL3 } from './constants';

export const SHIELD_MULTICALL3_ABI = parseAbi([
  'function getEthBalance(address addr) view returns (uint256 balance)',
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])'
]);

export interface MulticallBalanceQuery {
  account: Address;
  tokens: readonly Address[];
}

export interface MulticallBalanceResult {
  nativeWei: bigint;
  tokenBalances: bigint[];
}

/**
 * Executes a single `Multicall3.aggregate3` read returning native ETH + N ERC-20 `balanceOf` values per account.
 */
export async function readMulticallNativeAndTokens(
  ethCall: (to: Address, data: Hex) => Promise<Hex>,
  queries: readonly MulticallBalanceQuery[]
): Promise<MulticallBalanceResult[]> {
  if (queries.length === 0) return [];
  const calls = queries.flatMap(q => [
    {
      target: SHIELD_CANONICAL_MULTICALL3,
      allowFailure: false,
      callData: encodeFunctionData({
        abi: SHIELD_MULTICALL3_ABI,
        functionName: 'getEthBalance',
        args: [q.account]
      })
    },
    ...q.tokens.map(token => ({
      target: token,
      allowFailure: true,
      callData: encodeFunctionData({
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [q.account]
      })
    }))
  ]);

  const raw = await ethCall(
    SHIELD_CANONICAL_MULTICALL3,
    encodeFunctionData({ abi: SHIELD_MULTICALL3_ABI, functionName: 'aggregate3', args: [calls] })
  );
  const decoded = decodeFunctionResult({
    abi: SHIELD_MULTICALL3_ABI,
    functionName: 'aggregate3',
    data: raw
  });
  if (decoded.length !== calls.length) {
    throw new Error(`Multicall3 returned ${decoded.length} results for ${calls.length} calls`);
  }

  const output: MulticallBalanceResult[] = [];
  let cursor = 0;
  for (const q of queries) {
    const ethRes = decoded[cursor];
    cursor += 1;
    if (!ethRes || !ethRes.success || ethRes.returnData.length <= 2) {
      throw new Error(`Multicall3 native balance subcall failed for ${q.account}`);
    }
    const nativeWei = decodeFunctionResult({
      abi: SHIELD_MULTICALL3_ABI,
      functionName: 'getEthBalance',
      data: ethRes.returnData
    });
    const tokenBalances: bigint[] = [];
    for (let i = 0; i < q.tokens.length; i += 1) {
      const tokRes = decoded[cursor];
      cursor += 1;
      const token = q.tokens[i]!;
      if (!tokRes || !tokRes.success || tokRes.returnData.length <= 2) {
        throw new Error(`Multicall3 token balanceOf subcall failed for ${token} on ${q.account}`);
      }
      const bal = decodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', data: tokRes.returnData });
      tokenBalances.push(bal);
    }
    output.push({ nativeWei, tokenBalances });
  }
  return output;
}
