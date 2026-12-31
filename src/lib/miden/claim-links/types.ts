import type { SpendingLimitAuthorization } from '../spending-limits/types';

export type ClaimPacketMode = 'group' | 'individual';
export type ClaimPacketDistribution = 'equal' | 'random';
export type ClaimPacketNetwork = 'mainnet' | 'testnet' | 'devnet' | 'local';
export type ClaimPacketSlotStatus = 'pending' | 'unclaimed' | 'claimed' | 'reclaimed' | 'expired';
export type ClaimPacketRole = 'sent' | 'claimed';

export interface IClaimPacketSlotRecord {
  index: number;
  noteId: string;
  /** Lowercased hex word representing this note's nullifier (`note.nullifier().toHex()`). */
  nullifier: string;
  /** 32-byte (4 x u64 BE limbs) hex encoding of the deterministic slot serial word. Non-secret. */
  serialHex: string;
  /** 32-byte hex encoding of Poseidon2(secretWord) stored in note storage. Non-secret. */
  digestHex: string;
  /** Unsigned 32-bit NoteTag committed inside metadata. */
  tag: number;
  /** Decimal base-unit string for main faucet amount. */
  amount: string;
  /** Optional decimal base-unit string for bundled native fee dust. */
  feeDustAmount?: string;
  status: ClaimPacketSlotStatus;
  claimedAt?: number;
  txId?: string;
}

export const isReclaimablePacketSlot = (slot: Pick<IClaimPacketSlotRecord, 'status' | 'txId'>): boolean =>
  slot.status === 'unclaimed' || slot.status === 'expired' || (slot.status === 'pending' && slot.txId === undefined);

export interface IClaimPacketRecord {
  packId: string;
  role: ClaimPacketRole;
  mode: ClaimPacketMode;
  network: ClaimPacketNetwork;
  senderAccountId: string;
  faucetId: string;
  /** Total main-asset base units across all slots. */
  totalAmount: string;
  feeDustFaucetId?: string;
  feeDustPerSlot?: string;
  slotCount: number;
  createdAtBlock: number;
  /** 0 disables expiry/sender-reclaim; > 0 allows sender reclaim at or after this block. */
  reclaimHeight: number;
  createdAt: number;
  updatedAt: number;
  memo?: string;
  displaySymbol?: string;
  displayDecimals?: number;
  txId?: string;
  /** Claimed slot index when `role === 'claimed'`. */
  claimedSlotIndex?: number;
  slots: IClaimPacketSlotRecord[];
}

/**
 * Bounded (<160B serialized) non-secret header stored in `ISendExtraInputs.claimPacket`
 * and synced in history backups. Never contains `$K$`, slot secrets, or `requestBytes`.
 */
export interface IClaimPacketBackupHeader {
  packId: string;
  mode: ClaimPacketMode;
  slotCount: number;
  reclaimHeight: number;
  faucetId: string;
  totalAmount: string;
  feeDustFaucetId?: string;
  feeDustPerSlot?: string;
  memo?: string;
}

/**
 * Non-secret metadata written into `IConsumeExtraInputs.claimPacketClaim` when
 * claiming or reclaiming a Red Packet slot.
 */
export interface IConsumeClaimPacketLink {
  packId: string;
  slotIndex: number;
  noteId: string;
  nullifierHex?: string;
  faucetId: string;
  amount: string;
  feeDustFaucetId?: string;
  feeDustAmount?: string;
  senderAccountId: string;
  serialHex: string;
  digestHex: string;
  tag: number;
  createdAtBlock: number;
  reclaimHeight: number;
  isReclaim?: boolean;
}

export interface ParsedClaimLinkPayload {
  version: 1;
  mode: ClaimPacketMode;
  network: ClaimPacketNetwork;
  equalSplit: boolean;
  slotCount: number;
  slotIndex: number;
  createdAtBlock: number;
  reclaimHeight: number;
  senderAccountIdHex: string;
  faucetIdHex: string;
  feeDustFaucetIdHex?: string;
  feeDustPerSlot?: bigint;
  amounts: bigint[];
  keyBytes: Uint8Array;
  memo?: string;
  previewSymbol?: string;
  previewDecimals?: number;
}

export interface ClaimPacketSecretBundle {
  packId: string;
  mode: ClaimPacketMode;
  network: ClaimPacketNetwork;
  createdAtBlock: number;
  reclaimHeight: number;
  senderAccountIdHex: string;
  faucetIdHex: string;
  feeDustFaucetIdHex?: string;
  feeDustPerSlot?: string;
  amounts: string[];
  /** Length === 1 for 'group' mode; length === slotCount independent CSPRNG keys for 'individual' mode. */
  slotKeysHex: string[];
  memo?: string;
  displaySymbol?: string;
  displayDecimals?: number;
  createdAt: number;
}

export interface DerivedSlotMaterial {
  slotIndex: number;
  /** Four 62-bit Goldilocks felts (< 0xffff_ffff_0000_0001n) serialized as 32 bytes. */
  secretLimbs: [bigint, bigint, bigint, bigint];
  /** Four 62-bit Goldilocks felts for note serial number. */
  serialLimbs: [bigint, bigint, bigint, bigint];
  /** 32-bit unsigned local note tag. */
  tag: number;
}

export interface BuildClaimPacketCreateInput {
  accountId: string;
  faucetId: string;
  /** Decimal base-unit bigint serialized as string for structured IPC boundaries. */
  totalAmount: string;
  slotCount: number;
  distribution: ClaimPacketDistribution;
  mode: ClaimPacketMode;
  network: ClaimPacketNetwork;
  blocksUntilExpiry: number;
  feeDustFaucetId?: string;
  feeDustPerSlot?: string;
  memo?: string;
  displaySymbol?: string;
  displayDecimals?: number;
}

export interface BuiltClaimPacketCreateWireResult {
  requestBytesB64: string;
  approvedOutputNoteIds: string[];
  packetRecord: IClaimPacketRecord;
  secretBundle: ClaimPacketSecretBundle;
  shareUrls: string[];
}

type SerializedCreateAuthorization =
  | Exclude<SpendingLimitAuthorization, { kind: 'usd' }>
  | (Omit<Extract<SpendingLimitAuthorization, { kind: 'usd' }>, 'usdAmount'> & { usdAmount: string });

export interface ClaimPacketCreateOptions {
  txId?: string;
  delegateTransaction?: boolean;
  spendingLimitAuthorization?: SerializedCreateAuthorization;
}

export interface QueuedClaimPacketCreateResult {
  txId: string;
  packetRecord: IClaimPacketRecord;
  shareUrls: string[];
}
