import { AllowedPrivateData, PrivateDataPermission, SignKind } from '@miden-sdk/miden-wallet-adapter-base';

import type { SimulatedEffectsWire } from 'app/confirm/simulated-wire';
import { GuardianAuthOperation, MidenDAppMetadata } from 'lib/adapter/types';
import type { SerializedSpendingLimitAssessment } from 'lib/miden/spending-limits/types';
import { ReadyWalletState, WalletMessageBase, WalletNetwork, WalletState } from 'lib/shared/types';

export interface MidenState extends WalletState {
  networks: MidenNetwork[];
}

export interface ReadyMidenState extends ReadyWalletState {}

export interface MidenNetwork extends WalletNetwork {}

export enum NoteTypeEnum {
  Public = 'public',
  Private = 'private'
}

export type NoteType = NoteTypeEnum.Public | NoteTypeEnum.Private;

export interface ExportedNote {
  noteId: string;
  noteBytes: Uint8Array;
}

export interface ConsumableNote {
  id: string;
  faucetId: string;
  amount: string;
  senderAddress: string;
  isBeingClaimed: boolean;
  /** When `isBeingClaimed`, the id of the consume or dApp transaction consuming it, for linking to its progress. */
  claimingTxId?: string;
  type: NoteType | 'unknown';
  swapOrder?: SwapOrderNoteMetadata;
  /** Estimated epoch ms when the sender can reclaim this P2IDE note; absent for non-recallable notes. */
  recallableAtMs?: number;
  /** The note is a standard P2ID or P2IDE payment; absent reads as not. */
  standardPayment?: boolean;
  /**
   * The note carries the payback attachment of a PSWAP order that this device did not place (`isPeerSwapPayback`).
   * Only the device that placed an order claims its paybacks unattended, so that two devices of one account do not
   * claim the same payback. The user can still accept the note by hand.
   */
  peerSwapPayback?: boolean;
  /** Assets beyond the listed one; the queue treats absence as unknown full asset knowledge. */
  carriesMoreAssets?: boolean;
  /** Note inclusion time, in Unix seconds. */
  receivedAt?: number;
  /**
   * Set when the entry comes from the persisted last-known list (mobile/desktop
   * cache-first render) and no live read has confirmed it yet. Such an entry is
   * safe to DISPLAY but must never START a claim: the note can already be spent,
   * consumed or recalled. Every claim gate drops entries carrying this flag.
   */
  fromCache?: boolean;
}

export interface SwapOrderNoteMetadata {
  orderId: string;
  depth: number;
  role: 'tip' | 'payback';
  lineageState: 'active' | 'filled' | 'reclaimed';
  expiresAt: number;
  expiryTriggeredAt?: number;
  autoConsume: boolean;
  /**
   * A payback whose order's paybacks do not account for its fill, kept on its order by a read that may not drop it (the
   * claim list's): the list shows it for a manual claim, and settlement may still claim it on its own read of notes and lineages.
   */
  coverageShort?: true;
}

export enum MidenSharedStorageKey {
  DAppEnabled = 'DAppEnabled',
  PasswordAttempts = 'PasswordAttempts',
  TimeLock = 'TimeLock',
  OnboardingCompleted = 'onboarding_completed',
  LastShownChangelogVersion = 'last_shown_changelog_version'
}

export interface MidenDAppSession {
  network: string; // TODO: replace with MidenChainId
  appMeta: MidenDAppMetadata;
  accountId: string;
  privateDataPermission: PrivateDataPermission;
  allowedPrivateData: AllowedPrivateData;
  publicKey: string;
}

export type MidenDAppSessions = Record<string, MidenDAppSession[]>;

/**
 * DApp confirmation payloads
 */

export type DappMetadata = MidenDAppMetadata & {
  icon?: string;
};

export interface MidenDAppPayloadBase {
  type: string;
  origin: string;
  networkRpc: string;
  appMeta: DappMetadata;
  error?: any;
}

export interface MidenDAppConnectPayload extends MidenDAppPayloadBase {
  type: 'connect';
  // The network the dApp claimed; the request runs on the wallet's own whatever it says.
  network?: string;
  privateDataPermission: PrivateDataPermission;
  existingPermission: boolean;
  allowedPrivateData: AllowedPrivateData;
}

export interface MidenDAppTransactionPayload extends MidenDAppPayloadBase {
  type: 'transaction';
  sourcePublicKey: string;
  preview: any;
  transactionMessages: string[];
  // Custom-transaction decode support. Undefined for the `send` sub-flow, which
  // keeps rendering via `transactionMessages`. For `custom`, the confirm UI
  // decodes `requestBytes` client-side for an instant "declared" view, then
  // requests the verified view via `simulateCustomTransaction`.
  txKind?: 'send' | 'custom';
  requestBytes?: string; // base64 serialized Miden-SDK TransactionRequest
  importNotes?: string[]; // base64 serialized notes carried by the request
  recipientAddress?: string; // dApp-declared recipient (shown as "declared by site")
  spendingLimitAssessment?: SerializedSpendingLimitAssessment;
}

export interface MidenDAppConsumePayload extends MidenDAppPayloadBase {
  type: 'consume';
  sourcePublicKey: string;
  transactionMessages: string[];
  noteId: string;
}

export interface MidenDAppPrivateNotesPayload extends MidenDAppPayloadBase {
  type: 'privateNotes';
  sourcePublicKey: string;
  privateNotes: any[];
  preview: any;
}

export interface MidenDAppSignPayload extends MidenDAppPayloadBase {
  type: 'sign';
  sourcePublicKey: string;
  payload: string;
  preview: any;
  kind: SignKind;
  // The background's one measure of a transaction summary, taken after its fee read. Absent for any other payload;
  // the popup never measures a summary itself.
  signingEffects?: SimulatedEffectsWire;
  // Set only for a Guardian account, which signs just a message of field elements (`DAPP_SIGN_RULE`): the elements, as
  // decimal strings. Absent for a single-key account.
  messageElements?: string[];
}

// A sign-in with `accountId`'s login key for `domain`, the registrable domain read from `origin`.
export interface MidenDAppLoginSignPayload extends MidenDAppPayloadBase {
  type: 'loginSign';
  domain: string;
  accountId: string;
}

export interface MidenDAppAssetsPayload extends MidenDAppPayloadBase {
  type: 'assets';
  sourcePublicKey: string;
  assets: any[];
  preview: any;
}

export interface MidenDAppImportPrivateNotePayload extends MidenDAppPayloadBase {
  type: 'importPrivateNote';
  sourcePublicKey: string;
  note: string;
  preview: any;
}

export interface MidenDAppConsumableNotesPayload extends MidenDAppPayloadBase {
  type: 'consumableNotes';
  sourcePublicKey: string;
  consumableNotes: any[];
  preview: any;
}

// A request that never prompts while unlocked met a locked wallet: the popup only unlocks (#1414).
export interface GuardianRequestPayloadPreview {
  action?: string;
  payloadText: string;
  byteLength: number;
}

export interface MidenDAppGuardianAuthPayload extends MidenDAppPayloadBase {
  type: 'guardianAuth';
  sourcePublicKey: string;
  accountId: string;
  operation: GuardianAuthOperation;
  requestPayloadPreview?: GuardianRequestPayloadPreview;
  digestHex: string;
}

export interface MidenDAppMultisigProposalApprovalPayload extends MidenDAppPayloadBase {
  type: 'multisigProposalApproval';
  sourcePublicKey: string;
  accountId: string;
  multisigAccountId: string;
  proposalCommitmentHex: string;
  guardianEndpoint?: string;
  signingEffects: SimulatedEffectsWire;
}

export interface MidenDAppUnlockPayload extends MidenDAppPayloadBase {
  type: 'unlock';
}

export type MidenDAppPayload =
  | MidenDAppConnectPayload
  | MidenDAppTransactionPayload
  | MidenDAppConsumePayload
  | MidenDAppPrivateNotesPayload
  | MidenDAppSignPayload
  | MidenDAppLoginSignPayload
  | MidenDAppGuardianAuthPayload
  | MidenDAppMultisigProposalApprovalPayload
  | MidenDAppAssetsPayload
  | MidenDAppImportPrivateNotePayload
  | MidenDAppConsumableNotesPayload
  | MidenDAppUnlockPayload;

/**
 * Messages
 */
export enum MidenMessageType {
  PageRequest = 'MIDEN_PAGE_REQUEST',
  PageResponse = 'MIDEN_PAGE_RESPONSE',
  DAppGetPayloadRequest = 'MIDEN_DAPP_GET_PAYLOAD_REQUEST',
  DAppGetPayloadResponse = 'MIDEN_DAPP_GET_PAYLOAD_RESPONSE',
  DAppPermConfirmationRequest = 'MIDEN_DAPP_PERM_CONFIRMATION_REQUEST',
  DAppPermConfirmationResponse = 'MIDEN_DAPP_PERM_CONFIRMATION_RESPONSE',
  DAppTransactionConfirmationRequest = 'MIDEN_DAPP_TRANSACTION_CONFIRMATION_REQUEST',
  DAppTransactionConfirmationResponse = 'MIDEN_DAPP_TRANSACTION_CONFIRMATION_RESPONSE',
  DAppConsumeConfirmationRequest = 'MIDEN_DAPP_CONSUME_CONFIRMATION_REQUEST',
  DAppConsumeConfirmationResponse = 'MIDEN_DAPP_CONSUME_CONFIRMATION_RESPONSE',
  DAppGetAllSessionsRequest = 'MIDEN_DAPP_GET_ALL_SESSIONS_REQUEST',
  DAppGetAllSessionsResponse = 'MIDEN_DAPP_GET_ALL_SESSIONS_RESPONSE',
  DAppRemoveSessionRequest = 'MIDEN_DAPP_REMOVE_SESSION_REQUEST',
  DAppRemoveSessionResponse = 'MIDEN_DAPP_REMOVE_SESSION_RESPONSE',
  DAppPrivateNotesConfirmationRequest = 'MIDEN_DAPP_PRIVATE_NOTES_CONFIRMATION_REQUEST',
  DAppPrivateNotesConfirmationResponse = 'MIDEN_DAPP_PRIVATE_NOTES_CONFIRMATION_RESPONSE',
  DAppSignConfirmationRequest = 'MIDEN_DAPP_SIGN_CONFIRMATION_REQUEST',
  DAppSignConfirmationResponse = 'MIDEN_DAPP_SIGN_CONFIRMATION_RESPONSE',
  DAppAssetsConfirmationRequest = 'MIDEN_DAPP_ASSETS_CONFIRMATION_REQUEST',
  DAppAssetsConfirmationResponse = 'MIDEN_DAPP_ASSETS_CONFIRMATION_RESPONSE',
  DAppImportPrivateNoteConfirmationRequest = 'MIDEN_DAPP_IMPORT_PRIVATE_NOTE_CONFIRMATION_REQUEST',
  DAppImportPrivateNoteConfirmationResponse = 'MIDEN_DAPP_IMPORT_PRIVATE_NOTE_CONFIRMATION_RESPONSE',
  DAppConsumableNotesConfirmationRequest = 'MIDEN_DAPP_CONSUMABLE_NOTES_CONFIRMATION_REQUEST',
  DAppConsumableNotesConfirmationResponse = 'MIDEN_DAPP_CONSUMABLE_NOTES_CONFIRMATION_RESPONSE',
  DAppSimulateTransactionRequest = 'MIDEN_DAPP_SIMULATE_TRANSACTION_REQUEST',
  DAppSimulateTransactionResponse = 'MIDEN_DAPP_SIMULATE_TRANSACTION_RESPONSE',
  DAppUnlockConfirmationRequest = 'MIDEN_DAPP_UNLOCK_CONFIRMATION_REQUEST',
  DAppUnlockConfirmationResponse = 'MIDEN_DAPP_UNLOCK_CONFIRMATION_RESPONSE',
  ShieldEnabledRequest = 'MIDEN_SHIELD_ENABLED_REQUEST',
  ShieldEnabledResponse = 'MIDEN_SHIELD_ENABLED_RESPONSE'
}

export type MidenRequest =
  | MidenPageRequest
  | MidenDAppGetPayloadRequest
  | MidenDAppPermConfirmationRequest
  | MidenDAppTransactionConfirmationRequest
  | MidenDAppConsumeConfirmationRequest
  | MidenGetAllDAppSessionsRequest
  | MidenRemoveDAppSessionRequest
  | MidenDAppPrivateNotesConfirmationRequest
  | MidenDAppSignConfirmationRequest
  | MidenDAppAssetsConfirmationRequest
  | MidenDAppImportPrivateNoteConfirmationRequest
  | MidenDAppConsumableNotesConfirmationRequest
  | MidenDAppSimulateTransactionRequest
  | MidenDAppUnlockConfirmationRequest
  | MidenShieldEnabledRequest;

export type MidenResponse =
  | MidenPageResponse
  | MidenDAppGetPayloadResponse
  | MidenDAppPermConfirmationResponse
  | MidenDAppTransactionConfirmationResponse
  | MidenDAppconsumeConfirmationResponse
  | MidenGetAllDAppSessionsResponse
  | MidenRemoveDAppSessionResponse
  | MidenDAppPrivateNotesConfirmationResponse
  | MidenDAppSignConfirmationResponse
  | MidenDAppAssetsConfirmationResponse
  | MidenDAppImportPrivateNoteConfirmationResponse
  | MidenDAppConsumableNotesConfirmationResponse
  | MidenDAppSimulateTransactionResponse
  | MidenDAppUnlockConfirmationResponse
  | MidenShieldEnabledResponse;

export interface MidenShieldEnabledRequest extends WalletMessageBase {
  type: MidenMessageType.ShieldEnabledRequest;
}

export interface MidenShieldEnabledResponse extends WalletMessageBase {
  type: MidenMessageType.ShieldEnabledResponse;
  enabled: boolean;
}

export interface MidenPageRequest extends WalletMessageBase {
  type: MidenMessageType.PageRequest;
  origin: string;
  payload: any;
  beacon?: boolean;
  encrypted?: boolean;
  sessionId?: string;
}

export interface MidenPageResponse extends WalletMessageBase {
  type: MidenMessageType.PageResponse;
  payload: any;
  encrypted?: boolean;
}

export interface MidenDAppGetPayloadRequest extends WalletMessageBase {
  type: MidenMessageType.DAppGetPayloadRequest;
  id: string;
}

export interface MidenDAppGetPayloadResponse extends WalletMessageBase {
  type: MidenMessageType.DAppGetPayloadResponse;
  payload: MidenDAppPayload;
  privateDataPermission: PrivateDataPermission;
}

export interface MidenDAppSimulateTransactionRequest extends WalletMessageBase {
  type: MidenMessageType.DAppSimulateTransactionRequest;
  id: string;
}

export interface MidenDAppSimulateTransactionResponse extends WalletMessageBase {
  type: MidenMessageType.DAppSimulateTransactionResponse;
  effects?: SimulatedEffectsWire;
  error?: string;
}

export interface MidenDAppPermConfirmationRequest extends WalletMessageBase {
  type: MidenMessageType.DAppPermConfirmationRequest;
  id: string;
  confirmed: boolean;
  accountPublicKey: string;
  privateDataPermission: PrivateDataPermission;
  allowedPrivateData: AllowedPrivateData;
}

export interface MidenDAppPermConfirmationResponse extends WalletMessageBase {
  type: MidenMessageType.DAppPermConfirmationResponse;
  viewKey?: string;
}

export interface MidenDAppTransactionConfirmationRequest extends WalletMessageBase {
  type: MidenMessageType.DAppTransactionConfirmationRequest;
  id: string;
  confirmed: boolean;
  delegate: boolean;
  spendingLimitAuthenticated?: true;
}

export interface MidenDAppTransactionConfirmationResponse extends WalletMessageBase {
  type: MidenMessageType.DAppTransactionConfirmationResponse;
}

export interface MidenDAppConsumeConfirmationRequest extends WalletMessageBase {
  type: MidenMessageType.DAppConsumeConfirmationRequest;
}

export interface MidenDAppconsumeConfirmationResponse extends WalletMessageBase {
  type: MidenMessageType.DAppConsumeConfirmationResponse;
}

export interface MidenGetAllDAppSessionsRequest extends WalletMessageBase {
  type: MidenMessageType.DAppGetAllSessionsRequest;
}

export interface MidenGetAllDAppSessionsResponse extends WalletMessageBase {
  type: MidenMessageType.DAppGetAllSessionsResponse;
  sessions: MidenDAppSessions;
}

export interface MidenRemoveDAppSessionRequest extends WalletMessageBase {
  type: MidenMessageType.DAppRemoveSessionRequest;
  origin: string;
}

export interface MidenRemoveDAppSessionResponse extends WalletMessageBase {
  type: MidenMessageType.DAppRemoveSessionResponse;
  sessions: MidenDAppSessions;
}

export interface MidenDAppPrivateNotesConfirmationRequest extends WalletMessageBase {
  type: MidenMessageType.DAppPrivateNotesConfirmationRequest;
  id: string;
  confirmed: boolean;
}

export interface MidenDAppPrivateNotesConfirmationResponse extends WalletMessageBase {
  type: MidenMessageType.DAppPrivateNotesConfirmationResponse;
}

export interface MidenDAppSignConfirmationRequest extends WalletMessageBase {
  type: MidenMessageType.DAppSignConfirmationRequest;
  id: string;
  confirmed: boolean;
}

export interface MidenDAppSignConfirmationResponse extends WalletMessageBase {
  type: MidenMessageType.DAppSignConfirmationResponse;
  signature: string;
}

export interface MidenDAppAssetsConfirmationRequest extends WalletMessageBase {
  type: MidenMessageType.DAppAssetsConfirmationRequest;
  id: string;
  confirmed: boolean;
}

export interface MidenDAppAssetsConfirmationResponse extends WalletMessageBase {
  type: MidenMessageType.DAppAssetsConfirmationResponse;
}

export interface MidenDAppImportPrivateNoteConfirmationRequest extends WalletMessageBase {
  type: MidenMessageType.DAppImportPrivateNoteConfirmationRequest;
  id: string;
  confirmed: boolean;
}

export interface MidenDAppImportPrivateNoteConfirmationResponse extends WalletMessageBase {
  type: MidenMessageType.DAppImportPrivateNoteConfirmationResponse;
}

export interface MidenDAppConsumableNotesConfirmationRequest extends WalletMessageBase {
  type: MidenMessageType.DAppConsumableNotesConfirmationRequest;
  id: string;
  confirmed: boolean;
}

export interface MidenDAppConsumableNotesConfirmationResponse extends WalletMessageBase {
  type: MidenMessageType.DAppConsumableNotesConfirmationResponse;
}

export interface MidenDAppUnlockConfirmationRequest extends WalletMessageBase {
  type: MidenMessageType.DAppUnlockConfirmationRequest;
  id: string;
}

export interface MidenDAppUnlockConfirmationResponse extends WalletMessageBase {
  type: MidenMessageType.DAppUnlockConfirmationResponse;
}
