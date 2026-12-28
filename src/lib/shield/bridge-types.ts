import type { Address, Hex } from 'viem';

import type { IShieldBurner, ShieldBurnerMode } from 'lib/miden/db/types';
import { isRecord } from 'lib/update/guards';

export const SHIELD_PAGE_MARKER = true as const;
export const SHIELD_EVENT_MESSAGE_TYPE = 'MIDEN_SHIELD_EVENT' as const;

export const SHIELD_EIP6963_INFO = Object.freeze({
  uuid: '4c4f6b29-5f8d-490b-98c6-16f61f84d692',
  name: 'Bread (Burner Shield)',
  rdns: 'io.miden.bread.shield'
});

export interface ShieldPageRpcPayload {
  __shield: true;
  kind: 'rpc';
  method: string;
  params?: unknown;
}

export interface ShieldTabActivePayload {
  __shield: true;
  kind: 'tab-active';
  title?: string;
  favicon?: string;
  visibilityState?: string;
}

export type ShieldPagePayload = ShieldPageRpcPayload | ShieldTabActivePayload;

export interface ShieldPushEventEnvelope {
  __shieldEvent: true;
  event: 'accountsChanged' | 'chainChanged' | 'connect' | 'disconnect';
  args: unknown[];
}

export interface SerializedSimulationAssetChange {
  token: Address;
  amount: string;
  direction: 'in' | 'out';
  tokenType: 'native' | 'erc20' | 'erc721' | 'erc1155';
  tokenId?: string;
  tokenSymbol?: string;
  tokenDecimals?: number;
}

export interface SerializedSimulationApprovalChange {
  token: Address;
  spender: Address;
  amount: string;
  unlimited: boolean;
  standard: 'erc20' | 'permit2' | 'nft-all';
}

export interface SerializedSimulationResult {
  ok: boolean;
  gasEstimate: string | null;
  limitedSimulation: boolean;
  assetChanges: SerializedSimulationAssetChange[];
  approvalChanges: SerializedSimulationApprovalChange[];
  revertReason?: string;
}

export interface SerializedApprovalIntent {
  callIndex: number;
  standard: 'erc20' | 'permit2' | 'nft-all';
  token: Address;
  spender: Address;
  amount: string;
  isUnlimited: boolean;
  expiration?: number;
  tokenSymbol?: string;
  tokenDecimals?: number;
}

export interface ShieldPendingConfirmView {
  id: string;
  kind: 'tx' | 'personal_sign' | 'typed_data';
  origin: string;
  chainId: number;
  burnerAddress: Address;
  mode: ShieldBurnerMode;
  dirtyApprovals: boolean;
  calls?: Array<{ to: Address; value: string; data: Hex }>;
  simulation?: SerializedSimulationResult;
  detectedApprovals?: SerializedApprovalIntent[];
  message?: string;
  typedData?: unknown;
  feeEstimateUsd?: string;
  createdAt: number;
}

export interface ShieldTabStateSnapshot {
  tabId: number | null;
  origin: string | null;
  title?: string;
  favicon?: string;
  zone: 'private' | 'public';
  chainId: number;
  burner: IShieldBurner | null;
  pendingConfirm: ShieldPendingConfirmView | null;
  connectedOrigins?: string[];
}

const SHIELD_PUSH_EVENTS: readonly ShieldPushEventEnvelope['event'][] = [
  'accountsChanged',
  'chainChanged',
  'connect',
  'disconnect'
];

function isShieldPushEvent(value: unknown): value is ShieldPushEventEnvelope['event'] {
  return typeof value === 'string' && SHIELD_PUSH_EVENTS.some(event => event === value);
}

export function isShieldPagePayload(value: unknown): value is ShieldPagePayload {
  if (!isRecord(value)) return false;
  return value.__shield === true && (value.kind === 'rpc' || value.kind === 'tab-active');
}

export function isShieldPageRpcPayload(value: unknown): value is ShieldPageRpcPayload {
  return isShieldPagePayload(value) && value.kind === 'rpc' && 'method' in value && typeof value.method === 'string';
}

export function isShieldTabActivePayload(value: unknown): value is ShieldTabActivePayload {
  return isShieldPagePayload(value) && value.kind === 'tab-active';
}

export function isShieldPushEventEnvelope(value: unknown): value is ShieldPushEventEnvelope {
  if (!isRecord(value)) return false;
  return value.__shieldEvent === true && isShieldPushEvent(value.event) && Array.isArray(value.args);
}
