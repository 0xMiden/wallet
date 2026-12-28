import type { NoteFilterTypes } from '@miden-sdk/miden-sdk/lazy';
import {
  AllowedPrivateData,
  Asset,
  InputNoteDetails,
  MidenConsumeTransaction,
  MidenSendTransaction,
  MidenTransaction,
  PrivateDataPermission,
  SignKind,
  WalletAdapterNetwork
} from '@miden-sdk/miden-wallet-adapter-base';

import { TransactionOutput } from 'lib/miden/db/types';
import { AuthScheme, GuardianInfo } from 'lib/shared/types';

// The adapter-base 0.17.0 InputNoteDetails lacks standardPayment; drop this alias once the wallet moves to the adapter that adds it.
export type DAppConsumableNote = InputNoteDetails & { standardPayment: boolean };

export type MidenDAppMessage = MidenDAppRequest | MidenDAppResponse;

export type MidenDAppRequest =
  | MidenDAppGetCurrentPermissionRequest
  | MidenDAppPermissionRequest
  | MidenDAppDisconnectRequest
  | MidenDAppTransactionRequest
  | MidenDAppSendTransactionRequest
  | MidenDAppConsumeRequest
  | MidenDAppPrivateNotesRequest
  | MidenDAppSignRequest
  | MidenDAppAssetsRequest
  | MidenDAppImportPrivateNoteRequest
  | MidenDAppConsumableNotesRequest
  | MidenDAppWaitForTxRequest
  | MidenDAppGuardianInfoRequest
  | MidenDAppLoginKeyRequest
  | MidenDAppLoginSignRequest
  | MidenDAppGuardianAuthRequest
  | MidenDAppMultisigProposalApprovalRequest;

export type MidenDAppResponse =
  | MidenDAppGetCurrentPermissionResponse
  | MidenDAppPermissionResponse
  | MidenDAppDisconnectResponse
  | MidenDAppTransactionResponse
  | MidenDAppSendTransactionResponse
  | MidenDAppConsumeResponse
  | MidenDAppPrivateNotesResponse
  | MidenDAppSignResponse
  | MidenDAppAssetsResponse
  | MidenDAppImportPrivateNoteResponse
  | MidenDAppConsumableNotesResponse
  | MidenDAppWaitForTxResponse
  | MidenDAppGuardianInfoResponse
  | MidenDAppLoginKeyResponse
  | MidenDAppLoginSignResponse
  | MidenDAppGuardianAuthResponse
  | MidenDAppMultisigProposalApprovalResponse;

export interface MidenDAppMessageBase {
  type: MidenDAppMessageType;
}

export enum MidenDAppMessageType {
  GetCurrentPermissionRequest = 'GET_CURRENT_PERMISSION_REQUEST',
  GetCurrentPermissionResponse = 'GET_CURRENT_PERMISSION_RESPONSE',
  PermissionRequest = 'PERMISSION_REQUEST',
  PermissionResponse = 'PERMISSION_RESPONSE',
  DisconnectRequest = 'DISCONNECT_REQUEST',
  DisconnectResponse = 'DISCONNECT_RESPONSE',
  TransactionRequest = 'TRANSACTION_REQUEST',
  TransactionResponse = 'TRANSACTION_RESPONSE',
  SendTransactionRequest = 'SEND_TRANSACTION_REQUEST',
  SendTransactionResponse = 'SEND_TRANSACTION_RESPONSE',
  ConsumeRequest = 'CONSUME_REQUEST',
  ConsumeResponse = 'CONSUME_RESPONSE',
  PrivateNotesRequest = 'PRIVATE_NOTES_REQUEST',
  PrivateNotesResponse = 'PRIVATE_NOTES_RESPONSE',
  SignRequest = 'SIGN_REQUEST',
  SignResponse = 'SIGN_RESPONSE',
  AssetsRequest = 'ASSETS_REQUEST',
  AssetsResponse = 'ASSETS_RESPONSE',
  ImportPrivateNoteRequest = 'IMPORT_PRIVATE_NOTE_REQUEST',
  ImportPrivateNoteResponse = 'IMPORT_PRIVATE_NOTE_RESPONSE',
  ConsumableNotesRequest = 'CONSUMABLE_NOTES_REQUEST',
  ConsumableNotesResponse = 'CONSUMABLE_NOTES_RESPONSE',
  WaitForTransactionRequest = 'WAIT_FOR_TRANSACTION_REQUEST',
  WaitForTransactionResponse = 'WAIT_FOR_TRANSACTION_RESPONSE',
  GuardianInfoRequest = 'GUARDIAN_INFO_REQUEST',
  GuardianInfoResponse = 'GUARDIAN_INFO_RESPONSE',
  LoginKeyRequest = 'LOGIN_KEY_REQUEST',
  LoginKeyResponse = 'LOGIN_KEY_RESPONSE',
  LoginSignRequest = 'LOGIN_SIGN_REQUEST',
  LoginSignResponse = 'LOGIN_SIGN_RESPONSE',
  GuardianAuthRequest = 'GUARDIAN_AUTH_REQUEST',
  GuardianAuthResponse = 'GUARDIAN_AUTH_RESPONSE',
  MultisigProposalApprovalRequest = 'MULTISIG_PROPOSAL_APPROVAL_REQUEST',
  MultisigProposalApprovalResponse = 'MULTISIG_PROPOSAL_APPROVAL_RESPONSE'
}

/**
 * Messages
 */

export interface MidenDAppGetCurrentPermissionRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.GetCurrentPermissionRequest;
}

export interface MidenDAppGetCurrentPermissionResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.GetCurrentPermissionResponse;
  permission: MidenDAppCurrentPermission;
}

export interface MidenDAppPermissionRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.PermissionRequest;
  appMeta: MidenDAppMetadata;
  network: WalletAdapterNetwork;
  force?: boolean;
  privateDataPermission?: PrivateDataPermission;
  allowedPrivateData?: AllowedPrivateData;
}

export interface MidenDAppPermissionResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.PermissionResponse;
  accountId: string;
  network: string;
  privateDataPermission: PrivateDataPermission;
  allowedPrivateData: AllowedPrivateData;
  publicKey: string;
}

export interface MidenDAppDisconnectRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.DisconnectRequest;
}

export interface MidenDAppDisconnectResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.DisconnectResponse;
}

export interface MidenDAppTransactionRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.TransactionRequest;
  sourcePublicKey: string;
  transaction: MidenTransaction;
}

export interface MidenDAppTransactionResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.TransactionResponse;
  transactionId?: string;
}

export interface MidenDAppSendTransactionRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.SendTransactionRequest;
  sourcePublicKey: string;
  transaction: MidenSendTransaction;
}

export interface MidenDAppSendTransactionResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.SendTransactionResponse;
  transactionId?: string;
}

export interface MidenDAppConsumeRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.ConsumeRequest;
  sourcePublicKey: string;
  transaction: MidenConsumeTransaction;
}

export interface MidenDAppConsumeResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.ConsumeResponse;
  transactionId?: string;
}

export interface MidenDAppPrivateNotesRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.PrivateNotesRequest;
  sourcePublicKey: string;
  notefilterType: NoteFilterTypes;
  noteIds?: string[];
}

export interface MidenDAppPrivateNotesResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.PrivateNotesResponse;
  privateNotes: InputNoteDetails[];
}

export interface MidenDAppSignRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.SignRequest;
  sourceAccountId: string;
  sourcePublicKey: string;
  payload: string;
  kind: SignKind;
}

export interface MidenDAppSignResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.SignResponse;
  signature: string;
  // Base64 of the word the key signed. Absent from wallets before domain-separated signing.
  signedCommitment?: string;
}

export interface MidenDAppLoginKeyRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.LoginKeyRequest;
  sourceAccountId: string;
}

export interface MidenDAppLoginKeyResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.LoginKeyResponse;
  // Base64 of the 32-byte commitment to the account's login key for the page's domain.
  loginKey: string;
}

export interface MidenDAppLoginSignRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.LoginSignRequest;
  sourceAccountId: string;
  // Base64 of 32 bytes holding four little-endian u64 field elements, each strictly below 0xffffffff00000001.
  // The login key signs the login message hashed from the word, never the word.
  payload: string;
  kind: 'word';
}

export interface MidenDAppLoginSignResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.LoginSignResponse;
  // Base64 of the 66-byte signature.
  signature: string;
}

export interface GuardianAuthSessionGrantFields {
  signerCommitment: string;
  sessionPublicKey: string;
  /** Caller origin when supplied; validated against the browser-verified origin. */
  origin?: string;
  /** Unix epoch seconds matching Guardian's v1 session grant digest format. */
  issuedAt: number;
  /** Unix epoch seconds matching Guardian's v1 session grant digest format. */
  expiresAt: number;
  guardianCommitment: string;
  network: string;
}

interface GuardianAuthOperationBase {
  version?: 1;
  guardianEndpoint?: string;
  signerCommitment: string;
  /** Optional 32-byte 0x-hex client-computed RPO256 digest checked against WASM recomputation. */
  digest?: string;
}

export type GuardianAuthOperation = GuardianAuthOperationBase &
  (
    | {
        kind: 'accountRequest';
        accountId: string;
        /** Unix epoch milliseconds matching Guardian's AuthDigest timestamp. */
        timestamp: number;
        /** Base64 of canonical request bytes; absent for a request without a body. */
        requestPayload?: string;
      }
    | {
        kind: 'lookup';
        keyCommitment: string;
        /** Unix epoch milliseconds. */
        timestampMs: number;
      }
    | {
        kind: 'sessionGrant';
        grant: GuardianAuthSessionGrantFields;
      }
    | {
        kind: 'sessionRevokeAll';
        /** Unix epoch milliseconds. */
        timestampMs: number;
      }
  );

export type GuardianAuthOperationInput = GuardianAuthOperationBase &
  (
    | {
        kind: 'accountRequest';
        accountId: string;
        /** Unix epoch milliseconds matching Guardian's AuthDigest timestamp. */
        timestamp: number;
        /** Canonical request bytes (Uint8Array or Base64 string); absent for a request without a body. */
        requestPayload?: Uint8Array | string;
      }
    | {
        kind: 'lookup';
        keyCommitment: string;
        /** Unix epoch milliseconds. */
        timestampMs: number;
      }
    | {
        kind: 'sessionGrant';
        grant: GuardianAuthSessionGrantFields;
      }
    | {
        kind: 'sessionRevokeAll';
        /** Unix epoch milliseconds. */
        timestampMs: number;
      }
  );

export interface MultisigProposalApprovalRequestInput {
  version?: 1;
  /** Serialized Miden `TransactionSummary` (raw bytes or Base64 string). */
  txSummary: Uint8Array | string;
  /** Optional 32-byte 0x-hex commitment cross-checked against `TransactionSummary.toCommitment()`. */
  commitment?: string;
  multisigAccountId?: string;
  guardianEndpoint?: string;
  /** Optional 32-byte 0x-hex commitment cross-checked against the connected account key. */
  signerCommitment?: string;
}

export interface MidenDAppGuardianAuthRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.GuardianAuthRequest;
  version: 1;
  sourceAccountId: string;
  sourcePublicKey: string;
  operation: GuardianAuthOperation;
}

export interface MidenDAppGuardianAuthResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.GuardianAuthResponse;
  /** Base64 of the raw signature bytes (65-byte ECDSA r||s||v without scheme tag, or Falcon signature bytes). */
  signature: string;
  scheme: AuthScheme;
  /** Base64 of the 33-byte compressed secp256k1 public key when `scheme === 'ecdsa'`. */
  publicKey?: string;
  /** Base64 of the 32-byte RPO256 digest word that was signed. */
  signedCommitment: string;
}

export interface MidenDAppMultisigProposalApprovalRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.MultisigProposalApprovalRequest;
  version: 1;
  sourceAccountId: string;
  sourcePublicKey: string;
  /** Base64 of the serialized Miden `TransactionSummary`. */
  txSummary: string;
  commitment?: string;
  multisigAccountId?: string;
  guardianEndpoint?: string;
  signerCommitment?: string;
}

export interface MidenDAppMultisigProposalApprovalResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.MultisigProposalApprovalResponse;
  /** Base64 of the raw signature bytes (65-byte ECDSA r||s||v without scheme tag, or Falcon signature bytes). */
  signature: string;
  scheme: AuthScheme;
  /** Base64 of the 33-byte compressed secp256k1 public key when `scheme === 'ecdsa'`. */
  publicKey?: string;
  /** Base64 of the 32-byte `TransactionSummary.toCommitment()` word that was signed. */
  signedCommitment: string;
}

export interface MidenDAppAssetsRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.AssetsRequest;
  sourcePublicKey: string;
}

export interface MidenDAppAssetsResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.AssetsResponse;
  assets: Asset[];
}

export interface MidenDAppGuardianInfoRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.GuardianInfoRequest;
  sourcePublicKey: string;
}

export interface MidenDAppGuardianInfoResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.GuardianInfoResponse;
  guardianInfo: GuardianInfo;
}

export interface MidenDAppImportPrivateNoteRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.ImportPrivateNoteRequest;
  sourcePublicKey: string;
  note: string;
}

export interface MidenDAppImportPrivateNoteResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.ImportPrivateNoteResponse;
  noteId: string;
}

export interface MidenDAppConsumableNotesRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.ConsumableNotesRequest;
  sourcePublicKey: string;
}

export interface MidenDAppConsumableNotesResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.ConsumableNotesResponse;
  consumableNotes: DAppConsumableNote[];
}

export interface MidenDAppWaitForTxRequest extends MidenDAppMessageBase {
  type: MidenDAppMessageType.WaitForTransactionRequest;
  txId: string;
}

export interface MidenDAppWaitForTxResponse extends MidenDAppMessageBase {
  type: MidenDAppMessageType.WaitForTransactionResponse;
  transactionOutput: TransactionOutput;
}

/**
 * Errors
 */
export enum MidenDAppErrorType {
  NotGranted = 'NOT_GRANTED',
  NotFound = 'NOT_FOUND',
  InvalidParams = 'INVALID_PARAMS',
  OutcomeUnknown = 'OUTCOME_UNKNOWN',
  NetworkNotGranted = 'NETWORK_NOT_GRANTED',
  LoginKeyUnavailable = 'LOGIN_KEY_UNAVAILABLE'
}

/**
 * Misc
 */

export type MidenDAppPermission = {
  rpc?: string;
  address: string;
  privateDataPermission: PrivateDataPermission;
  allowedPrivateData: AllowedPrivateData;
} | null;

// The permission GET_CURRENT_PERMISSION_RESPONSE carries: the current account's grant for the
// origin, with that account's public key (base64 of the serialized commitment) when its session
// stored one, so a provider can follow an account switch (#174).
export type MidenDAppCurrentPermission = (NonNullable<MidenDAppPermission> & { publicKey?: string }) | null;

export interface MidenDAppMetadata {
  name: string;
}

export interface MidenPageMessage {
  type: MidenPageMessageType;
  payload: any;
  reqId?: string | number;
}

export enum MidenPageMessageType {
  Request = 'MIDEN_PAGE_REQUEST',
  Response = 'MIDEN_PAGE_RESPONSE',
  ErrorResponse = 'MIDEN_PAGE_ERROR_RESPONSE'
}
