import { formatBigInt } from 'lib/i18n/numbers';
import { sanitizeClaimMemo } from 'lib/miden/claim-links/payload';
import type { ClaimPacketNetwork, IClaimPacketSlotRecord, ParsedClaimLinkPayload } from 'lib/miden/claim-links/types';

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

export function formatPacketBaseUnits(baseUnits: bigint, decimals = 6): string {
  return formatBigInt(baseUnits, decimals);
}

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

export function expiryBlocksFromHours(hours: number): number {
  const safeHours = Number.isFinite(hours) && hours > 0 ? hours : 24;
  return Math.max(1, Math.round((safeHours * 3600) / BLOCK_SECONDS));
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

export function formatPayloadHeadline(payload: ParsedClaimLinkPayload): string | null {
  if (!payload.previewSymbol || payload.previewDecimals === undefined) return null;
  const totalBaseUnits = payload.amounts.reduce((acc, v) => acc + v, 0n);
  return `${formatPacketBaseUnits(totalBaseUnits, payload.previewDecimals)} ${payload.previewSymbol}`;
}

export function formatSanitizedMemo(memo?: string): string | undefined {
  return sanitizeClaimMemo(memo);
}
