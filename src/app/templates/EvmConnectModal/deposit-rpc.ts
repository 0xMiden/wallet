import { decodeFunctionResult, encodeFunctionData, isAddress, isHex } from 'viem';

import { withRequestTimeout } from 'lib/remote-json';
import { walletRaised } from 'lib/telemetry/bridge-receive-failure';
import type { BridgeBalanceBranch, BridgeBalanceStage, UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import { ERC20_ALLOWANCE_ABI, ERC20_BALANCE_OF_ABI, type UsdcxSourceChain, XRESERVE_ABI } from 'lib/usdcx/constant';
import { DEFAULT_CHAIN_ID, getChain } from 'lib/walletconnect/config';

// The source chains a USDCx deposit can start from on this network family, as the network drawer lists them.
// Every read, signer call and receipt wait below takes its chain from the chosen `UsdcxSourceChain` entry.
const MOCK_USDC_GET_BALANCE_ABI = [
  {
    type: 'function',
    name: 'getBalance',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }]
  }
] as const;

interface RpcResponse {
  result?: unknown;
  error?: { message?: string };
}

// Continue and the check before the first wallet prompt wait on these reads, so an RPC that never answers has to fail
// them rather than hold the step or the row forever.
const RPC_TIMEOUT_MS = 15_000;

export type BalanceStageObserver = (stage: BridgeBalanceStage) => void;

function recordBalanceStage(observer: BalanceStageObserver | undefined, stage: BridgeBalanceStage): void {
  try {
    observer?.(stage);
  } catch {
    // Observing a read cannot change its result or rejection.
  }
}

export function createBalanceEvidence(branch: BridgeBalanceBranch) {
  let stage: BridgeBalanceStage = 'configuration';
  return {
    observe(next: BridgeBalanceStage) {
      stage = next;
    },
    snapshot(): UiEvidenceInput {
      return { kind: 'bridge_balance_read', bridgeBalanceBranch: branch, bridgeBalanceStage: stage };
    }
  };
}

/**
 * One signal that aborts when `timeout` or `abort` does. `AbortSignal.any` is missing on iOS before 17.4, so the
 * link is made by hand.
 */
function linkedSignal(timeout: AbortSignal, abort: AbortSignal | undefined): AbortSignal {
  if (abort === undefined) return timeout;
  const controller = new AbortController();
  for (const source of [timeout, abort]) {
    if (source.aborted) {
      controller.abort(source.reason);
      break;
    }
    source.addEventListener('abort', () => controller.abort(source.reason), { once: true });
  }
  return controller.signal;
}

async function rpcRequest(
  method: string,
  params: unknown[],
  chainId = DEFAULT_CHAIN_ID,
  observer?: BalanceStageObserver,
  abort?: AbortSignal
): Promise<unknown> {
  recordBalanceStage(observer, 'configuration');
  const chain = getChain(chainId);
  if (!chain) {
    throw walletRaised(new Error(`RPC is not configured for chain ${chainId}`));
  }

  const payload = await withRequestTimeout(RPC_TIMEOUT_MS, async (timeout): Promise<RpcResponse> => {
    recordBalanceStage(observer, 'request_build');
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    recordBalanceStage(observer, 'request');
    const response = await fetch(chain.rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: linkedSignal(timeout, abort)
    });
    recordBalanceStage(observer, 'response_decode');
    return response.json();
  });
  if (payload.error) {
    recordBalanceStage(observer, 'rpc_rejected');
    throw new Error(payload.error.message ?? `RPC ${method} failed`);
  }
  return payload.result;
}

/** Read the source chain's USDC through its 6-decimal ERC-20 interface. */
export async function readCircleUsdcBalance(
  evmAddress: string,
  source: UsdcxSourceChain,
  observer?: BalanceStageObserver
): Promise<bigint> {
  recordBalanceStage(observer, 'input_validation');
  if (!isAddress(evmAddress)) {
    throw walletRaised(new Error(`Invalid EVM address: ${evmAddress}`));
  }
  recordBalanceStage(observer, 'request_build');
  const data = encodeFunctionData({
    abi: ERC20_BALANCE_OF_ABI,
    functionName: 'balanceOf',
    args: [evmAddress]
  });
  const result = await rpcRequest('eth_call', [{ to: source.usdc, data }, 'latest'], source.chain.id, observer);
  recordBalanceStage(observer, 'value_decode');
  if (!isHex(result)) {
    throw new Error('USDC balanceOf returned no data');
  }
  return decodeFunctionResult({ abi: ERC20_BALANCE_OF_ABI, functionName: 'balanceOf', data: result });
}

/** The source chain's USDC allowance `evmAddress` gave `spender`, in base units. */
export async function readCircleUsdcAllowance(
  evmAddress: string,
  spender: `0x${string}`,
  source: UsdcxSourceChain
): Promise<bigint> {
  if (!isAddress(evmAddress)) {
    throw walletRaised(new Error(`Invalid EVM address: ${evmAddress}`));
  }
  const data = encodeFunctionData({
    abi: ERC20_ALLOWANCE_ABI,
    functionName: 'allowance',
    args: [evmAddress, spender]
  });
  const result = await rpcRequest('eth_call', [{ to: source.usdc, data }, 'latest'], source.chain.id);
  if (!isHex(result)) {
    throw new Error('USDC allowance returned no data');
  }
  return decodeFunctionResult({ abi: ERC20_ALLOWANCE_ABI, functionName: 'allowance', data: result });
}

/**
 * Whether Circle registered `remoteDomain` on the xReserve the deposit lands in: the source chain's own, or
 * Arc's on the executor route. A deposit to an unregistered domain reverts.
 */
export async function readRemoteDomainRegistered(
  remoteDomain: number,
  xReserve: `0x${string}`,
  chainId: number
): Promise<boolean> {
  const data = encodeFunctionData({
    abi: XRESERVE_ABI,
    functionName: 'isRemoteDomainRegistered',
    args: [remoteDomain]
  });
  const result = await rpcRequest('eth_call', [{ to: xReserve, data }, 'latest'], chainId);
  if (!isHex(result)) {
    throw new Error('xReserve isRemoteDomainRegistered returned no data');
  }
  return decodeFunctionResult({ abi: XRESERVE_ABI, functionName: 'isRemoteDomainRegistered', data: result });
}

/** Read the bridge's own USDC (the token the config names) on Sepolia: `getBalance`, else `balanceOf`. */
export async function readEpochUsdcBalance(
  evmAddress: string,
  contract: `0x${string}`,
  chainId: number,
  observer?: BalanceStageObserver
): Promise<bigint> {
  recordBalanceStage(observer, 'input_validation');
  if (!isAddress(evmAddress)) {
    throw walletRaised(new Error(`Invalid EVM address: ${evmAddress}`));
  }
  const read = async (abi: typeof MOCK_USDC_GET_BALANCE_ABI | typeof ERC20_BALANCE_OF_ABI): Promise<bigint> => {
    const functionName = abi[0].name;
    recordBalanceStage(observer, 'request_build');
    const data = encodeFunctionData({ abi, functionName, args: [evmAddress] });
    const result = await rpcRequest('eth_call', [{ to: contract, data }, 'latest'], chainId, observer);
    recordBalanceStage(observer, 'value_decode');
    if (!isHex(result)) {
      throw new Error(`USDC ${functionName} returned no data`);
    }
    return decodeFunctionResult({ abi, functionName, data: result });
  };
  try {
    return await read(MOCK_USDC_GET_BALANCE_ABI);
  } catch (err) {
    console.warn('[EvmBridgeDepositScreen] USDC getBalance failed, falling back to balanceOf', err);
    return read(ERC20_BALANCE_OF_ABI);
  }
}

/** A registered ERC-20's balance on the AggLayer chain, through the standard `balanceOf`. */
export async function readErc20Balance(
  evmAddress: string,
  contract: `0x${string}`,
  chainId: number,
  observer?: BalanceStageObserver,
  abort?: AbortSignal
): Promise<bigint> {
  recordBalanceStage(observer, 'input_validation');
  if (!isAddress(evmAddress)) {
    throw walletRaised(new Error(`Invalid EVM address: ${evmAddress}`));
  }
  recordBalanceStage(observer, 'request_build');
  const data = encodeFunctionData({ abi: ERC20_BALANCE_OF_ABI, functionName: 'balanceOf', args: [evmAddress] });
  const result = await rpcRequest('eth_call', [{ to: contract, data }, 'latest'], chainId, observer, abort);
  recordBalanceStage(observer, 'value_decode');
  if (!isHex(result)) {
    throw new Error('ERC-20 balanceOf returned no data');
  }
  return decodeFunctionResult({ abi: ERC20_BALANCE_OF_ABI, functionName: 'balanceOf', data: result });
}

const ERC20_DECIMALS_ABI = [
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint8' }] }
] as const;

/** An ERC-20's decimals as its contract on the AggLayer chain reports them. */
export async function readErc20Decimals(contract: `0x${string}`, chainId: number): Promise<number> {
  const data = encodeFunctionData({ abi: ERC20_DECIMALS_ABI, functionName: 'decimals' });
  const result = await rpcRequest('eth_call', [{ to: contract, data }, 'latest'], chainId);
  if (!isHex(result)) {
    throw new Error('ERC-20 decimals returned no data');
  }
  return decodeFunctionResult({ abi: ERC20_DECIMALS_ABI, functionName: 'decimals', data: result });
}

export async function readEthBalance(
  evmAddress: string,
  chainId: number,
  observer?: BalanceStageObserver
): Promise<bigint> {
  const result = await rpcRequest('eth_getBalance', [evmAddress, 'latest'], chainId, observer);
  recordBalanceStage(observer, 'value_decode');
  // A quantity that is not a hex word ("", " ", "0", a number) is a failed read, not a zero balance.
  if (!isHex(result)) {
    throw new Error('ETH getBalance returned no quantity');
  }
  return BigInt(result);
}
