import { sanitizeClaimMemo } from 'lib/miden/claim-links/payload';
import type {
  ClaimPacketNetwork,
  IClaimPacketRecord,
  IClaimPacketSlotRecord,
  ParsedClaimLinkPayload
} from 'lib/miden/claim-links/types';
import { resolveDisplayMetadata } from 'lib/miden/metadata/resolve';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import type { AssetMetadata } from 'lib/miden/metadata/types';
import { accountRefToSdk, getBech32AddressFromAccountId } from 'lib/miden/sdk/helpers';

const BLOCK_SECONDS = 5;
const utf8Encoder = new TextEncoder();

export interface PacketProgressSummary {
  total: number;
  pending: number;
  unclaimed: number;
  claimed: number;
  reclaimed: number;
  expired: number;
}

export interface ResolvedPacketAmountDisplay {
  amount: bigint;
  decimals: number;
  symbol: string;
}

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

export function expiryBlocksFromHours(hours: number): number {
  const safeHours = Number.isFinite(hours) && hours > 0 ? hours : 24;
  return Math.max(1, Math.round((safeHours * 3600) / BLOCK_SECONDS));
}

export function formatBlocksDuration(blocksRemaining: number): string {
  const safeBlocks = Number.isFinite(blocksRemaining) && blocksRemaining > 0 ? Math.ceil(blocksRemaining) : 0;
  const seconds = safeBlocks * BLOCK_SECONDS;
  if (seconds < 60) return '<1m';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(seconds / 3600);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function summarizePacketProgress(slots: readonly IClaimPacketSlotRecord[]): PacketProgressSummary {
  const summary: PacketProgressSummary = {
    total: slots.length,
    pending: 0,
    unclaimed: 0,
    claimed: 0,
    reclaimed: 0,
    expired: 0
  };
  for (const slot of slots) {
    summary[slot.status] += 1;
  }
  return summary;
}

export function normalizeClaimPacketNetwork(networkId: string): ClaimPacketNetwork | null {
  const normalized = networkId.trim().toLowerCase();
  if (normalized === 'mainnet') return 'mainnet';
  if (normalized === 'testnet') return 'testnet';
  if (normalized === 'devnet') return 'devnet';
  if (normalized === 'local' || normalized === 'localnet' || normalized === 'localhost') return 'local';
  return null;
}

export function isPacketNetworkMismatch(payloadNetwork: ClaimPacketNetwork, walletNetworkId: string): boolean {
  const active = normalizeClaimPacketNetwork(walletNetworkId);
  if (!active) return true;
  return payloadNetwork !== active;
}

function canonicalizeFaucetRefForMetadata(
  faucetRef: string,
  allTokensMetadata?: Record<string, AssetMetadata>,
  nativeFaucetId: string | null = null
): string {
  if (allTokensMetadata?.[faucetRef] || (nativeFaucetId !== null && faucetRef === nativeFaucetId)) {
    return faucetRef;
  }
  try {
    const sdkId = accountRefToSdk(faucetRef);
    const bech32 = getBech32AddressFromAccountId(sdkId);
    if (allTokensMetadata?.[bech32] || (nativeFaucetId !== null && bech32 === nativeFaucetId)) {
      return bech32;
    }
    const hex = sdkId.toString().toLowerCase();
    if (allTokensMetadata?.[hex] || (nativeFaucetId !== null && hex === nativeFaucetId.toLowerCase())) {
      return hex;
    }
    if (faucetRef.startsWith('0x') || faucetRef.startsWith('0X')) {
      return bech32;
    }
  } catch {
    // SDK/WASM unavailable or stubbed faucet ID; keep raw faucetRef.
  }
  return faucetRef;
}

export function resolvePayloadAmountDisplay(
  payload: ParsedClaimLinkPayload,
  allTokensMetadata?: Record<string, AssetMetadata>,
  nativeFaucetId: string | null = null
): ResolvedPacketAmountDisplay | null {
  const amount = payload.amounts.reduce((acc, v) => acc + v, 0n);
  const safeSymbol = sanitizeClaimMemo(payload.previewSymbol);
  if (safeSymbol && payload.previewDecimals !== undefined) {
    return { amount, decimals: payload.previewDecimals, symbol: safeSymbol };
  }
  if (allTokensMetadata) {
    const canonicalFaucetId = canonicalizeFaucetRefForMetadata(payload.faucetIdHex, allTokensMetadata, nativeFaucetId);
    const resolved = resolveDisplayMetadata(canonicalFaucetId, allTokensMetadata, nativeFaucetId);
    if (hasKnownScale(resolved)) {
      return { amount, decimals: resolved.decimals, symbol: safeSymbol ?? resolved.symbol };
    }
  }
  return null;
}

export function resolvePacketRecordAmountDisplay(
  packet: Pick<IClaimPacketRecord, 'faucetId' | 'totalAmount' | 'displaySymbol' | 'displayDecimals'>,
  allTokensMetadata?: Record<string, AssetMetadata>,
  nativeFaucetId: string | null = null
): { amount: bigint; decimals?: number; symbol?: string } {
  const amount = BigInt(packet.totalAmount);
  const safeSymbol = sanitizeClaimMemo(packet.displaySymbol);
  if (packet.displayDecimals !== undefined && safeSymbol) {
    return { amount, decimals: packet.displayDecimals, symbol: safeSymbol };
  }
  const canonicalFaucetId = canonicalizeFaucetRefForMetadata(packet.faucetId, allTokensMetadata, nativeFaucetId);
  const resolved = allTokensMetadata
    ? resolveDisplayMetadata(canonicalFaucetId, allTokensMetadata, nativeFaucetId)
    : undefined;
  if (hasKnownScale(resolved)) {
    return {
      amount,
      decimals: packet.displayDecimals ?? resolved!.decimals,
      symbol: safeSymbol ?? resolved!.symbol
    };
  }
  return { amount, decimals: packet.displayDecimals, symbol: safeSymbol };
}
