/**
 * The calls of a relay deposit, as plain data: the calls that the bridge sends, and the calls that the review gives
 * to the relay estimate (`estimateRelayFee`). The estimate needs no funds at the deposit address: the relay simulates
 * the calls as the relayer, which holds only a little of each token. So the estimate calls carry a tiny amount
 * (`RELAY_ESTIMATE_UNITS`). The fee does not change with the amount in a way that matters.
 *
 * Only two routes get an estimate:
 * - Agglayer: `approve(bridge, 1)` and `bridgeAsset` of 1 base unit for an ERC-20, `bridgeAsset` with a value of 1
 *   for the native coin.
 * - A direct Circle xReserve deposit: `approve(xReserve, 1)` and `depositToRemote` of 1 base unit.
 * The Circle executor route has no estimate: its burn must be above Circle's own fee. The Epoch route has no estimate:
 * the Epoch SDK sends two transactions, and the second needs the allowance of the first. These routes keep the fee
 * limit as their reserve.
 */
import { type Address, encodeFunctionData, formatUnits, type Hex } from 'viem';

import { AGGLAYER_BRIDGE_ABI, midenAddrToEvmAddr } from 'lib/agglayer';
import type { BatchCall } from 'lib/evm-relay/batch';
import type { RelayGasMode } from 'lib/evm-relay/types';
import type { AgglayerRecoveryConfig } from 'lib/remote-config/schema';
import { CIRCLE_USDC_DECIMALS, ERC20_APPROVE_ABI, type UsdcxSourceChain, XRESERVE_ABI } from 'lib/usdcx/constant';
import { buildDepositToRemoteArgs, type DepositToRemoteArgs } from 'lib/usdcx/deposit';
import { usdcxRemoteRecipientFor } from 'lib/usdcx/deposit-target';

import type { RelayRoute } from './relay-deposit-record';

const NATIVE_TOKEN_ADDRESS = '0x0000000000000000000000000000000000000000';

/** An approval of `value` base units of a token to `spender`. */
interface UsdcxApproval {
  spender: Address;
  value: bigint;
}

/** The amount of the estimate calls: one base unit of the token. */
export const RELAY_ESTIMATE_UNITS = 1n;

/** An ERC-20 `approve` of `value` base units of `token` to `spender`. */
export function erc20ApproveCall(token: Address, { spender, value }: UsdcxApproval): BatchCall {
  return {
    to: token,
    value: 0n,
    data: encodeFunctionData({ abi: ERC20_APPROVE_ABI, functionName: 'approve', args: [spender, value] })
  };
}

/** What an Agglayer deposit bridges, and to where. */
export interface AgglayerBridgeInput {
  /** The L1 bridge contract of the chain. */
  bridge: Address;
  /** The Miden rollup id that the bridge account reports. */
  rollupId: number;
  /** The EVM form of the Miden recipient (`midenAddrToEvmAddr`). */
  destination: Address;
  /** The token; the zero address for the native coin. */
  token: Address;
  amount: bigint;
  /** The native coin: it goes as the value of `bridgeAsset`, with no approval. */
  native: boolean;
}

/** The arguments of `bridgeAsset`. */
export type AgglayerBridgeArgs = readonly [number, Address, bigint, Address, boolean, Hex];

export function agglayerBridgeArgs({ rollupId, destination, amount, token }: AgglayerBridgeInput): AgglayerBridgeArgs {
  return [rollupId, destination, amount, token, true, '0x'];
}

/**
 * The calls of an Agglayer deposit: the approval of the bridge (only when `approve` is true and the token is not the
 * native coin), and `bridgeAsset`. The native coin goes as the value of `bridgeAsset`.
 */
export function agglayerBridgeCalls(
  input: AgglayerBridgeInput,
  approve: boolean
): { approveCall: BatchCall | null; depositCall: BatchCall } {
  const approveCall =
    approve && !input.native ? erc20ApproveCall(input.token, { spender: input.bridge, value: input.amount }) : null;
  const depositCall: BatchCall = {
    to: input.bridge,
    value: input.native ? input.amount : 0n,
    data: encodeFunctionData({ abi: AGGLAYER_BRIDGE_ABI, functionName: 'bridgeAsset', args: agglayerBridgeArgs(input) })
  };
  return { approveCall, depositCall };
}

/** The calls of a direct xReserve deposit: the approval (when `approval` is set), then `depositToRemote`. */
export function xReserveDepositCalls(
  usdc: Address,
  xReserve: Address,
  args: DepositToRemoteArgs,
  approval: UsdcxApproval | null
): BatchCall[] {
  const deposit: BatchCall = {
    to: xReserve,
    value: 0n,
    data: encodeFunctionData({ abi: XRESERVE_ABI, functionName: 'depositToRemote', args })
  };
  return approval === null ? [deposit] : [erc20ApproveCall(usdc, approval), deposit];
}

/** The estimate calls of each route that has an estimate. A route that is not in it keeps the fee limit. */
export type RelayEstimateCalls = Readonly<Partial<Record<RelayRoute, readonly BatchCall[]>>>;

export interface RelayEstimateCallsInput {
  gasMode: RelayGasMode;
  /** The routes that the picked token can take. */
  routes: readonly RelayRoute[];
  /** The source token. The zero address is the native coin. */
  token: string | undefined;
  /** The Miden account that receives the deposit. */
  midenAccountId: string;
  /** The Agglayer route of the chain, or undefined when it has none. */
  agglayer: AgglayerRecoveryConfig | undefined;
  /** Circle's source on the chain, or undefined when it has none. */
  usdcxSource: UsdcxSourceChain | undefined;
}

function isAddressText(value: string | undefined): value is Address {
  return value !== undefined && /^0x[0-9a-fA-F]{40}$/.test(value);
}

function agglayerEstimateCalls(input: RelayEstimateCallsInput, token: Address): BatchCall[] | undefined {
  const { agglayer } = input;
  if (agglayer === undefined) return undefined;
  try {
    const bridge: AgglayerBridgeInput = {
      bridge: agglayer.contractAddress,
      rollupId: agglayer.rollupId,
      destination: midenAddrToEvmAddr(input.midenAccountId),
      token,
      amount: RELAY_ESTIMATE_UNITS,
      native: token.toLowerCase() === NATIVE_TOKEN_ADDRESS
    };
    const { approveCall, depositCall } = agglayerBridgeCalls(bridge, true);
    return approveCall === null ? [depositCall] : [approveCall, depositCall];
  } catch {
    return undefined;
  }
}

function xReserveEstimateCalls(input: RelayEstimateCallsInput): BatchCall[] | undefined {
  const source = input.usdcxSource;
  // The executor route burns more than Circle's fee, so a tiny amount cannot run: no estimate.
  if (source === undefined || source.route !== 'xreserve') return undefined;
  try {
    const amount = formatUnits(RELAY_ESTIMATE_UNITS, CIRCLE_USDC_DECIMALS);
    const recipient = usdcxRemoteRecipientFor(input.midenAccountId);
    const args = buildDepositToRemoteArgs(amount, recipient, source.chain.id, source);
    return xReserveDepositCalls(source.usdc, source.xReserve, args, { spender: source.xReserve, value: args[0] });
  } catch {
    return undefined;
  }
}

/**
 * The estimate calls of the routes of the picked token, in `deduct` mode only (`sponsor` mode asks for no estimate).
 * A route whose calls cannot be built (a config value is missing or does not parse) has no estimate.
 */
export function relayEstimateCallsOf(input: RelayEstimateCallsInput): RelayEstimateCalls {
  const calls: Partial<Record<RelayRoute, readonly BatchCall[]>> = {};
  const { token } = input;
  if (input.gasMode !== 'deduct' || !isAddressText(token)) return calls;
  for (const route of input.routes) {
    switch (route) {
      case 'agglayer': {
        const agglayerCalls = agglayerEstimateCalls(input, token);
        if (agglayerCalls !== undefined) calls.agglayer = agglayerCalls;
        break;
      }
      case 'usdcx': {
        const usdcxCalls = xReserveEstimateCalls(input);
        if (usdcxCalls !== undefined) calls.usdcx = usdcxCalls;
        break;
      }
      case 'epoch':
        break;
    }
  }
  return calls;
}
